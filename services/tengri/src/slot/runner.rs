use std::{
    env,
    future::Future,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    process::Command,
    sync::Mutex,
    time::timeout,
};

use super::{Claim, FIRECRACKER_VERSION, Slot, SlotConfig, SlotIdentity, SlotState};

pub(super) const COMMAND_TIMEOUT: Duration = Duration::from_secs(300);
pub(super) const FENCING_TIMEOUT: Duration = Duration::from_secs(5);
pub(super) const PACKAGED_GUEST_AGENT: &str = "/usr/share/tengri/nanoagent";
pub(super) const PACKAGED_CODEX_BOOTSTRAP: &str = "/usr/share/tengri/bootstrap-codex";
const GUEST_AGENT: &str = "/usr/local/bin/nanoagent";
const GUEST_CODEX_BOOTSTRAP: &str = "/usr/local/bin/bootstrap-codex";
const GUEST_COLD_REFRESH: &str = "/etc/tengri-agent-replaced";
#[cfg(target_os = "linux")]
const CGROUP_MEMORY_CURRENT: &str = "/sys/fs/cgroup/memory.current";
#[cfg(target_os = "linux")]
const HOME_CACHE_PRESSURE_BYTES: u64 = 10 << 30;
#[cfg(target_os = "linux")]
const HOME_CACHE_CHECK_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, thiserror::Error)]
pub(super) enum CommandWithdrawn {
    #[error("slot lifecycle authority withdrawn")]
    Authority,
    #[error("slot lifecycle command deadline expired")]
    Deadline,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum CommandRequest {
    Status,
    Restore { claim: Claim },
    Sleep { claim: Claim },
    Stop { claim: Claim },
    Fence { claim: Claim },
}

impl CommandRequest {
    pub(super) fn claim(&self) -> Option<&Claim> {
        match self {
            Self::Status => None,
            Self::Restore { claim }
            | Self::Sleep { claim }
            | Self::Stop { claim }
            | Self::Fence { claim } => Some(claim),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotStatus {
    pub identity: SlotIdentity,
    pub state: SlotState,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandResponse {
    pub status: SlotStatus,
    pub error: Option<String>,
}

pub fn sockets_directory() -> PathBuf {
    PathBuf::from("/run/tengri/slot")
}

pub(super) async fn command_at(
    socket: &std::path::Path,
    request: &CommandRequest,
) -> anyhow::Result<SlotStatus> {
    command_at_until(socket, request, std::future::pending()).await
}

pub(super) async fn command_at_until(
    socket: &std::path::Path,
    request: &CommandRequest,
    authority_lost: impl Future<Output = ()>,
) -> anyhow::Result<SlotStatus> {
    let stream = UnixStream::connect(socket).await?;
    timeout(COMMAND_TIMEOUT, async {
        let (reader, mut writer) = stream.into_split();
        let mut bytes = serde_json::to_vec(request)?;
        bytes.push(b'\n');
        writer.write_all(&bytes).await?;
        let mut reader = BufReader::new(reader).take(16385);
        let read = async {
            let mut response = String::new();
            reader.read_line(&mut response).await?;
            anyhow::Ok(response)
        };
        tokio::pin!(read);
        let response = tokio::select! {
            biased;
            _ = authority_lost => {
                writer.shutdown().await?;
                let _ = timeout(FENCING_TIMEOUT, read).await;
                anyhow::bail!(CommandWithdrawn::Authority);
            }
            response = &mut read => response?,
        };
        ensure!(
            response.len() <= 16384 && response.ends_with('\n'),
            "invalid runner response"
        );
        let response: CommandResponse = serde_json::from_str(&response)?;
        ensure!(
            response.error.is_none(),
            "slot lifecycle: {}",
            response.error.unwrap_or_default()
        );
        Ok(response.status)
    })
    .await
    .map_err(|_| anyhow::Error::new(CommandWithdrawn::Deadline))?
}

pub async fn run() -> anyhow::Result<()> {
    prepare_private_home_device()?;
    let config = configuration().await?;
    serve(config).await
}

#[cfg(target_os = "linux")]
struct HomeCacheGuardConfig {
    memory_current: PathBuf,
    threshold_bytes: u64,
    interval: Duration,
}

#[cfg(target_os = "linux")]
struct HomeCacheGuard {
    task: tokio::task::JoinHandle<()>,
}

#[cfg(target_os = "linux")]
impl Drop for HomeCacheGuard {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HomeCacheAction {
    BelowThreshold { usage_bytes: u64 },
    ShedCleanPages { usage_bytes: u64 },
}

#[cfg(target_os = "linux")]
fn read_cgroup_memory_current(path: &Path) -> anyhow::Result<u64> {
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("read cgroup memory usage from {}", path.display()))?;
    raw.trim()
        .parse::<u64>()
        .with_context(|| format!("parse cgroup memory usage from {}", path.display()))
}

#[cfg(target_os = "linux")]
fn guard_home_cache_once(
    memory_current: &Path,
    home_disk: &Path,
    threshold_bytes: u64,
) -> anyhow::Result<HomeCacheAction> {
    let usage_bytes = read_cgroup_memory_current(memory_current)?;
    if usage_bytes < threshold_bytes {
        return Ok(HomeCacheAction::BelowThreshold { usage_bytes });
    }
    super::vmm::shed_clean_pages(home_disk)?;
    Ok(HomeCacheAction::ShedCleanPages { usage_bytes })
}

#[cfg(target_os = "linux")]
fn spawn_guard_loop<F>(interval: Duration, step: F) -> HomeCacheGuard
where
    F: Fn() + Send + Sync + 'static,
{
    let step = Arc::new(step);
    let task = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let step = step.clone();
            if let Err(error) = tokio::task::spawn_blocking(move || step()).await {
                tracing::error!(error = %error, "home device cache guard worker stopped");
            }
        }
    });
    HomeCacheGuard { task }
}

#[cfg(target_os = "linux")]
fn spawn_home_cache_guard(
    memory_current: PathBuf,
    home_disk: PathBuf,
    threshold_bytes: u64,
    interval: Duration,
) -> HomeCacheGuard {
    spawn_guard_loop(interval, move || {
        match guard_home_cache_once(&memory_current, &home_disk, threshold_bytes) {
            Ok(HomeCacheAction::BelowThreshold { .. }) => {}
            Ok(HomeCacheAction::ShedCleanPages { usage_bytes }) => {
                tracing::info!(
                    usage_bytes,
                    threshold_bytes,
                    home_disk = %home_disk.display(),
                    "advised kernel to shed clean home device page cache"
                );
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    home_disk = %home_disk.display(),
                    "home device cache guard failed"
                );
            }
        }
    })
}

pub(super) async fn serve(config: SlotConfig) -> anyhow::Result<()> {
    serve_with_guard(
        config,
        #[cfg(target_os = "linux")]
        HomeCacheGuardConfig {
            memory_current: PathBuf::from(CGROUP_MEMORY_CURRENT),
            threshold_bytes: HOME_CACHE_PRESSURE_BYTES,
            interval: HOME_CACHE_CHECK_INTERVAL,
        },
    )
    .await
}

async fn serve_with_guard(
    config: SlotConfig,
    #[cfg(target_os = "linux")] guard: HomeCacheGuardConfig,
) -> anyhow::Result<()> {
    let identity = config.identity.clone();
    let slot = Slot::open(config.clone()).await?;
    let state = slot.subscribe();
    let slot = Arc::new(Mutex::new(slot));
    let socket = config.sockets.join("control.sock");
    if fs::try_exists(&socket).await? {
        fs::remove_file(&socket).await?;
    }
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).await?;
    #[cfg(target_os = "linux")]
    let _home_cache_guard = spawn_home_cache_guard(
        guard.memory_current,
        config.home_disk.clone(),
        guard.threshold_bytes,
        guard.interval,
    );
    let preparation = slot.clone();
    tokio::spawn(async move {
        let mut slot = preparation.lock().await;
        if matches!(slot.state(), SlotState::Preparing)
            && let Err(error) = slot.prepare().await
        {
            tracing::error!(error = %error, "slot preparation failed");
        }
    });
    let mut health = tokio::time::interval(Duration::from_secs(1));
    loop {
        let (stream, _) = tokio::select! {
            accepted = listener.accept() => accepted?,
            _ = health.tick() => {
                if let Ok(mut slot) = slot.try_lock() {
                    slot.refresh_liveness().await;
                }
                continue;
            }
        };
        let slot = slot.clone();
        let state = state.clone();
        let identity = identity.clone();
        tokio::spawn(serve_connection(stream, slot, state, identity));
    }
}

pub(super) async fn serve_connection(
    stream: UnixStream,
    slot: Arc<Mutex<Slot>>,
    state: tokio::sync::watch::Receiver<SlotState>,
    identity: SlotIdentity,
) {
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader).take(4097);
    let mut line = String::new();
    let read = timeout(Duration::from_secs(5), reader.read_line(&mut line)).await;
    if !matches!(read, Ok(Ok(_))) || line.len() > 4096 || !line.ends_with('\n') {
        return;
    }
    let request = match serde_json::from_str::<CommandRequest>(&line) {
        Ok(request) => request,
        Err(_) => return,
    };
    let error = match request {
        CommandRequest::Status => {
            if let Ok(mut slot) = slot.try_lock() {
                slot.refresh_liveness().await;
            }
            None
        }
        request => match slot.try_lock() {
            Ok(mut slot) => {
                if let CommandRequest::Fence { claim } = &request {
                    slot.fence_execution(claim).await.err()
                } else {
                    let result = {
                        let operation = async {
                            match &request {
                                CommandRequest::Restore { claim } => {
                                    slot.restore(claim.clone()).await
                                }
                                CommandRequest::Sleep { claim } => slot.sleep(claim).await,
                                CommandRequest::Stop { claim } => slot.stop(claim).await,
                                CommandRequest::Status | CommandRequest::Fence { .. } => {
                                    unreachable!()
                                }
                            }
                        };
                        tokio::select! {
                            biased;
                            _ = reader.read_u8() => None,
                            _ = tokio::time::sleep(COMMAND_TIMEOUT) => None,
                            result = operation => Some(result),
                        }
                    };
                    match result {
                        Some(result) => result.err(),
                        None => {
                            let error = anyhow::anyhow!(
                                "slot lifecycle caller disconnected or command deadline expired"
                            );
                            if let Some(claim) = request.claim()
                                && slot.state().claim() == Some(claim)
                                && let Err(fencing) = slot.fence_execution(claim).await
                            {
                                tracing::error!(error = %fencing, "cancelled lifecycle could not fence the VMM");
                            }
                            Some(error)
                        }
                    }
                }
            }
            Err(_) => {
                let expected = match &request {
                    CommandRequest::Restore { claim } | CommandRequest::Sleep { claim } => {
                        Some(claim)
                    }
                    _ => None,
                };
                let same_operation = matches!((&request, &*state.borrow()),
                            (CommandRequest::Restore { claim }, SlotState::Restoring { claim: owner, .. })
                            | (CommandRequest::Restore { claim }, SlotState::ColdBooting { claim: owner })
                            | (CommandRequest::Sleep { claim }, SlotState::Saving { claim: owner }) if claim == owner);
                if same_operation {
                    let mut updates = state.clone();
                    match timeout(
                        COMMAND_TIMEOUT,
                        updates.wait_for(|s| {
                            !matches!(
                                s,
                                SlotState::Restoring { .. }
                                    | SlotState::ColdBooting { .. }
                                    | SlotState::Saving { .. }
                            )
                        }),
                    )
                    .await
                    {
                        Ok(Ok(done))
                            if done.claim() == expected
                                && matches!(
                                    (&request, &*done),
                                    (CommandRequest::Restore { .. }, SlotState::Awake { .. })
                                        | (
                                            CommandRequest::Sleep { .. },
                                            SlotState::Sleeping { .. }
                                        )
                                ) =>
                        {
                            None
                        }
                        _ => Some(anyhow::anyhow!(
                            "concurrent slot lifecycle did not complete"
                        )),
                    }
                } else {
                    Some(anyhow::anyhow!("slot lifecycle is busy"))
                }
            }
        },
    };
    let response = CommandResponse {
        status: SlotStatus {
            identity,
            state: state.borrow().clone(),
        },
        error: error.map(|e| e.to_string()),
    };
    if let Ok(mut bytes) = serde_json::to_vec(&response) {
        bytes.push(b'\n');
        let _ = writer.write_all(&bytes).await;
    }
}

pub(super) async fn stage_root_disk(
    config: &SlotConfig,
    root_image: &std::path::Path,
    token_file: &std::path::Path,
    initialize_home: bool,
) -> anyhow::Result<()> {
    ensure!(
        fs::try_exists(config.directory.join("journal.json")).await?,
        "root staging requires a preparation journal"
    );
    let directory = &config.directory;
    let root_disk = &config.root_disk;
    let identity = &config.identity;
    fs::copy(root_image, root_disk)
        .await
        .context("stage guest root disk")?;
    let token = fs::read_to_string(token_file)
        .await
        .context("read guest bootstrap token")?;
    let verification_key_path = env::var("TENGRI_GUEST_VERIFICATION_KEY_FILE")
        .context("TENGRI_GUEST_VERIFICATION_KEY_FILE is required")?;
    let verification_key = tengri::guest_authorization::GuestVerifier::from_file(
        std::path::Path::new(&verification_key_path),
    )?;
    let recovery_generation =
        tengri::guest_authorization::recovery_generation_from_file(std::path::Path::new(
            &env::var("TENGRI_GUEST_RECOVERY_GENERATION_FILE")
                .context("TENGRI_GUEST_RECOVERY_GENERATION_FILE is required")?,
        ))?;
    let config_file = directory.join("guest-config.json");
    fs::write(
        &config_file,
        serde_json::to_vec(&json!({
            "podUid": identity.pod_uid, "token": token,
            "initializeHome": initialize_home,
            "verificationKey": STANDARD.encode(verification_key.public_key()),
            "recoveryGeneration": recovery_generation,
            "errorDsn": env::var("NANOAGENT_SENTRY_DSN").unwrap_or_default(),
            "traceEndpoint": env::var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").unwrap_or_default(),
            "sourceRevision": env::var("APP_SOURCE_REVISION").unwrap_or_else(|_| "development".into())
        }))?,
    )
    .await?;
    for (source, destination) in [
        (&config_file, "/etc/tengri-slot.json"),
        (&PathBuf::from("/etc/resolv.conf"), "/etc/resolv.conf"),
    ] {
        let output = Command::new("debugfs")
            .args(["-w", "-R"])
            .arg(format!("write {} {destination}", source.display()))
            .arg(root_disk)
            .output()
            .await?;
        ensure!(
            output.status.success()
                && !String::from_utf8_lossy(&output.stderr).contains("Could not allocate"),
            "write guest boot configuration failed"
        );
        let readback = Command::new("debugfs")
            .args(["-R"])
            .arg(format!("cat {destination}"))
            .arg(root_disk)
            .output()
            .await?;
        ensure!(
            readback.status.success() && readback.stdout == fs::read(source).await?,
            "guest boot configuration readback failed"
        );
    }
    let output = Command::new("debugfs")
        .args([
            "-w",
            "-R",
            "set_inode_field /etc/tengri-slot.json mode 0100600",
        ])
        .arg(root_disk)
        .output()
        .await?;
    ensure!(
        output.status.success(),
        "set private guest configuration mode failed"
    );
    fs::remove_file(config_file).await?;
    Ok(())
}

#[tracing::instrument(name = "guest.update_runtime", skip_all)]
pub(super) async fn update_guest_runtime(
    root: &Path,
    agent: &Path,
    codex_bootstrap: &Path,
) -> anyhow::Result<()> {
    let files = [
        (
            GUEST_AGENT,
            agent,
            fs::read(agent).await.context("read packaged Nanoagent")?,
        ),
        (
            GUEST_CODEX_BOOTSTRAP,
            codex_bootstrap,
            fs::read(codex_bootstrap)
                .await
                .context("read packaged Codex bootstrap")?,
        ),
    ];
    let mut current = true;
    for (target, _, expected) in &files {
        ensure!(
            !expected.is_empty(),
            "packaged guest file is empty: {target}"
        );
        current &= read_guest_file(root, target).await? == *expected;
    }
    if current {
        return Ok(());
    }

    // The runner owns the stopped VMM's private root. Repair and update a copy
    // so interruption or an ext4 error cannot damage the only retained root.
    let staged = root.with_extension("ext4.next");
    match fs::remove_file(&staged).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("remove interrupted root update"),
    }
    let result = async {
        let copied = Command::new("cp")
            .kill_on_drop(true)
            .args(["--reflink=auto", "--sparse=always", "--"])
            .args([root, &staged])
            .output()
            .await?;
        ensure!(copied.status.success(), "stage retained guest root");
        let checked = Command::new("e2fsck")
            .kill_on_drop(true)
            .arg("-fp")
            .arg(&staged)
            .output()
            .await?;
        ensure!(
            matches!(checked.status.code(), Some(0 | 1)),
            "retained guest root needs filesystem repair"
        );
        let updates = files.iter().flat_map(|(target, source, _)| {
            [
                format!("rm {target}"),
                format!("write {} {target}", source.display()),
                format!("set_inode_field {target} mode 0100755"),
            ]
        });
        for request in updates.chain([
            format!("rm {GUEST_COLD_REFRESH}"),
            format!("write /dev/null {GUEST_COLD_REFRESH}"),
            format!("set_inode_field {GUEST_COLD_REFRESH} mode 0100444"),
        ]) {
            let written = Command::new("debugfs")
                .kill_on_drop(true)
                .args(["-w", "-R", &request])
                .arg(&staged)
                .output()
                .await?;
            ensure!(written.status.success(), "update retained guest runtime");
        }
        let checked = Command::new("e2fsck")
            .kill_on_drop(true)
            .arg("-fn")
            .arg(&staged)
            .output()
            .await?;
        ensure!(
            checked.status.success(),
            "updated guest root failed filesystem validation"
        );
        for (target, _, expected) in &files {
            ensure!(
                read_guest_file(&staged, target).await? == *expected,
                "updated guest file failed readback: {target}"
            );
            verify_guest_file_mode(&staged, target, "0755").await?;
        }
        verify_guest_file_mode(&staged, GUEST_COLD_REFRESH, "0444").await?;
        fs::File::open(&staged).await?.sync_all().await?;
        fs::rename(&staged, root).await?;
        fs::File::open(root.parent().context("guest root must have a parent")?)
            .await?
            .sync_all()
            .await?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(&staged).await;
    }
    result
}

async fn read_guest_file(root: &Path, path: &str) -> anyhow::Result<Vec<u8>> {
    let output = Command::new("debugfs")
        .kill_on_drop(true)
        .args(["-R", &format!("cat {path}")])
        .arg(root)
        .output()
        .await?;
    ensure!(output.status.success(), "read retained guest file: {path}");
    Ok(output.stdout)
}

async fn verify_guest_file_mode(root: &Path, path: &str, mode: &str) -> anyhow::Result<()> {
    let metadata = Command::new("debugfs")
        .kill_on_drop(true)
        .env("LC_ALL", "C")
        .args(["-R", &format!("stat {path}")])
        .arg(root)
        .output()
        .await?;
    let stdout = String::from_utf8_lossy(&metadata.stdout);
    ensure!(
        metadata.status.success()
            && stdout.contains("Type: regular")
            && stdout
                .split_once("User:")
                .and_then(|(_, suffix)| suffix.split_whitespace().next())
                == Some("0")
            && stdout
                .split_once("Mode:")
                .and_then(|(_, suffix)| suffix.split_whitespace().next())
                == Some(mode),
        "invalid retained guest file mode for {path}"
    );
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod home_cache_tests {
    use std::{
        io::Write,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use super::*;

    fn write_atomic(path: &Path, contents: &str) {
        let temporary = path.with_extension("next");
        std::fs::write(&temporary, contents).unwrap();
        std::fs::rename(&temporary, path).unwrap();
    }

    fn write_synced_test_disk(path: &Path) -> Vec<u8> {
        let expected: Vec<u8> = (0..65_536_usize).map(|i| (i % 251) as u8).collect();
        let mut file = std::fs::File::create(path).unwrap();
        file.write_all(&expected).unwrap();
        file.sync_all().unwrap();
        expected
    }

    #[test]
    fn home_cache_guard_sheds_clean_pages_under_pressure_and_preserves_bytes() {
        const LOW_PRESSURE_BYTES: u64 = 8_589_934_592;
        const HIGH_PRESSURE_BYTES: u64 = 12_582_892 * 1024;

        let dir = super::super::vmm::CacheTestDir::new("tengri-home-cache").unwrap();
        let disk = dir.path().join("home.raw");
        let memory_current = dir.path().join("memory.current");
        let expected = write_synced_test_disk(&disk);

        assert!(
            super::super::vmm::resident_bytes_at(&disk).unwrap() > 0,
            "synced test disk must begin with clean resident pages"
        );

        write_atomic(&memory_current, &format!("{LOW_PRESSURE_BYTES}\n"));
        assert_eq!(
            guard_home_cache_once(&memory_current, &disk, HOME_CACHE_PRESSURE_BYTES).unwrap(),
            HomeCacheAction::BelowThreshold {
                usage_bytes: LOW_PRESSURE_BYTES,
            }
        );
        assert!(
            super::super::vmm::resident_bytes_at(&disk).unwrap() > 0,
            "low pressure must not evict clean home pages"
        );

        let just_below = HOME_CACHE_PRESSURE_BYTES - 1;
        write_atomic(&memory_current, &format!("{just_below}\n"));
        assert_eq!(
            guard_home_cache_once(&memory_current, &disk, HOME_CACHE_PRESSURE_BYTES).unwrap(),
            HomeCacheAction::BelowThreshold {
                usage_bytes: just_below,
            }
        );
        assert!(
            super::super::vmm::resident_bytes_at(&disk).unwrap() > 0,
            "usage below the 10 GiB threshold must leave clean pages cached"
        );

        write_atomic(&memory_current, &format!("{HIGH_PRESSURE_BYTES}\n"));
        assert_eq!(
            guard_home_cache_once(&memory_current, &disk, HOME_CACHE_PRESSURE_BYTES).unwrap(),
            HomeCacheAction::ShedCleanPages {
                usage_bytes: HIGH_PRESSURE_BYTES,
            }
        );
        assert_eq!(
            super::super::vmm::resident_bytes_at(&disk).unwrap(),
            0,
            "high cgroup pressure must release clean home pages from the page cache"
        );
        assert_eq!(
            std::fs::read(&disk).unwrap(),
            expected,
            "cache shedding must not modify disk bytes"
        );

        // Unsynced dirty writes must remain intact when clean pages are shed.
        let updated: Vec<u8> = (0..65_536_usize)
            .map(|i| ((i * 7 + 3) % 251) as u8)
            .collect();
        {
            let mut dirty_writer = std::fs::OpenOptions::new().write(true).open(&disk).unwrap();
            dirty_writer.write_all(&updated).unwrap();
            assert_eq!(
                guard_home_cache_once(&memory_current, &disk, HOME_CACHE_PRESSURE_BYTES).unwrap(),
                HomeCacheAction::ShedCleanPages {
                    usage_bytes: HIGH_PRESSURE_BYTES,
                }
            );
            assert_eq!(
                std::fs::read(&disk).unwrap(),
                updated,
                "cache shedding must preserve unsynced dirty data"
            );
            dirty_writer.sync_all().unwrap();
        }
        assert_eq!(
            guard_home_cache_once(&memory_current, &disk, HOME_CACHE_PRESSURE_BYTES).unwrap(),
            HomeCacheAction::ShedCleanPages {
                usage_bytes: HIGH_PRESSURE_BYTES,
            }
        );
        assert_eq!(
            super::super::vmm::resident_bytes_at(&disk).unwrap(),
            0,
            "newly synced pages must be shed on the next pressure pass"
        );
        assert_eq!(std::fs::read(&disk).unwrap(), updated);

        // Errors must never be suppressed.
        write_atomic(&memory_current, "invalid\n");
        assert!(guard_home_cache_once(&memory_current, &disk, HOME_CACHE_PRESSURE_BYTES).is_err());

        write_atomic(&memory_current, &format!("{HIGH_PRESSURE_BYTES}\n"));
        assert!(
            guard_home_cache_once(
                &memory_current,
                &dir.path().join("missing-home.raw"),
                HOME_CACHE_PRESSURE_BYTES,
            )
            .is_err()
        );

        assert!(
            guard_home_cache_once(
                &dir.path().join("missing-memory.current"),
                &disk,
                HOME_CACHE_PRESSURE_BYTES,
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn runner_home_cache_guard_does_not_overlap_and_binds_to_runner_lifetime() {
        const LOW_PRESSURE_BYTES: u64 = 8_589_934_592;
        const HIGH_PRESSURE_BYTES: u64 = 12_582_892 * 1024;

        // Verify sequential non-overlapping blocking ticks and prompt stop on drop.
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let guard = spawn_guard_loop(Duration::from_millis(5), {
            let active = active.clone();
            let max_active = max_active.clone();
            let calls = calls.clone();
            move || {
                let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_active.fetch_max(current, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(30));
                active.fetch_sub(1, Ordering::SeqCst);
                calls.fetch_add(1, Ordering::SeqCst);
            }
        });
        timeout(Duration::from_secs(5), async {
            while calls.load(Ordering::SeqCst) < 3 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("guard loop must execute blocking steps");
        assert_eq!(
            max_active.load(Ordering::SeqCst),
            1,
            "guard blocking work must never overlap"
        );
        drop(guard);
        timeout(Duration::from_secs(5), async {
            while active.load(Ordering::SeqCst) > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("in-flight blocking step must finish");
        let calls_after_drop = calls.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            calls_after_drop,
            "dropped guard must not schedule further ticks"
        );

        // Exercise serve_with_guard end-to-end with a real synced disk and control.sock status.
        let dir = super::super::vmm::CacheTestDir::new("tengri-runner-cache").unwrap();
        let slot_dir = dir.path().join("slot");
        let sockets = env::temp_dir().join(format!(
            "tg-cache-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir_all(&slot_dir).unwrap();
        std::fs::create_dir_all(&sockets).unwrap();
        let home_disk = dir.path().join("home.raw");
        let expected = write_synced_test_disk(&home_disk);
        let memory_current = dir.path().join("memory.current");
        write_atomic(&memory_current, &format!("{LOW_PRESSURE_BYTES}\n"));

        let identity = SlotIdentity {
            pod_uid: "pod-uid".into(),
            pvc_uid: "pvc-uid".into(),
            image: "guest-image".into(),
            kernel_sha256: "kernel".into(),
            firecracker_version: FIRECRACKER_VERSION.into(),
            cpu: "cpu".into(),
        };
        std::fs::write(
            slot_dir.join("journal.json"),
            serde_json::to_vec(&json!({
                "identity": identity,
                "nextGeneration": 2,
                "state": { "phase": "vacant", "snapshot": { "generation": 1 } }
            }))
            .unwrap(),
        )
        .unwrap();

        let config = SlotConfig {
            identity,
            directory: slot_dir,
            sockets: sockets.clone(),
            firecracker: "/not-started".into(),
            kernel: "/not-started".into(),
            root_disk: dir.path().join("root.ext4"),
            home_disk: home_disk.clone(),
            tap: "tengri0".into(),
            memory_mib: 8192,
            vcpus: 4,
        };
        let control_socket = sockets.join("control.sock");
        let runner_task = tokio::spawn(serve_with_guard(
            config,
            HomeCacheGuardConfig {
                memory_current: memory_current.clone(),
                threshold_bytes: HOME_CACHE_PRESSURE_BYTES,
                interval: Duration::from_millis(20),
            },
        ));

        let status = timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(status) = command_at(&control_socket, &CommandRequest::Status).await {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("runner status socket must become ready");
        assert!(matches!(status.state, SlotState::Vacant { .. }));

        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(
            super::super::vmm::resident_bytes_at(&home_disk).unwrap() > 0,
            "low pressure inside runner must retain clean home pages"
        );

        write_atomic(&memory_current, &format!("{HIGH_PRESSURE_BYTES}\n"));
        timeout(Duration::from_secs(5), async {
            while super::super::vmm::resident_bytes_at(&home_disk).unwrap() > 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("runner cache guard must release clean home pages under high pressure");

        let status = command_at(&control_socket, &CommandRequest::Status)
            .await
            .expect("status path must remain responsive during cache shedding");
        assert!(matches!(status.state, SlotState::Vacant { .. }));
        assert_eq!(
            std::fs::read(&home_disk).unwrap(),
            expected,
            "runner cache guard must leave disk bytes unchanged"
        );

        runner_task.abort();
        let _ = runner_task.await;
        // Let any single in-flight blocking step finish before re-populating the page cache;
        // after aborting the runner its guard must not schedule any further shedding ticks.
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(std::fs::read(&home_disk).unwrap(), expected);
        assert!(super::super::vmm::resident_bytes_at(&home_disk).unwrap() > 0);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            super::super::vmm::resident_bytes_at(&home_disk).unwrap() > 0,
            "aborted runner must stop shedding home device pages"
        );
        let _ = std::fs::remove_dir_all(&sockets);
    }
}

#[cfg(all(test, target_os = "linux"))]
#[tokio::test]
async fn retained_root_update_preserves_files_and_never_commits_an_incomplete_copy() {
    let directory = env::temp_dir().join(format!("tengri-root-update-{}", uuid::Uuid::new_v4()));
    let template = directory.join("template");
    let root = directory.join("root.ext4");
    let packaged = directory.join("nanoagent");
    let bootstrap = directory.join("bootstrap-codex");
    fs::create_dir_all(template.join("usr/local/bin"))
        .await
        .unwrap();
    let result: anyhow::Result<()> = async {
        fs::create_dir_all(template.join("etc")).await?;
        fs::write(template.join("usr/local/bin/nanoagent"), b"old agent").await?;
        fs::write(
            template.join("usr/local/bin/bootstrap-codex"),
            b"old bootstrap",
        )
        .await?;
        fs::write(template.join("retained"), b"keep this file").await?;
        fs::File::create(&root).await?.set_len(8 << 20).await?;
        let created = Command::new("mkfs.ext4")
            .args(["-q", "-F", "-d"])
            .arg(&template)
            .arg(&root)
            .status()
            .await?;
        ensure!(created.success(), "create fixture root");
        let before = fs::read(&root).await?;
        fs::write(&packaged, b"updated agent").await?;
        fs::write(&bootstrap, vec![7; 10 << 20]).await?;
        ensure!(
            update_guest_runtime(&root, &packaged, &bootstrap)
                .await
                .is_err(),
            "an incomplete runtime pair committed"
        );
        ensure!(
            fs::read(&root).await? == before,
            "failed update modified the retained root"
        );

        fs::write(&bootstrap, b"updated bootstrap").await?;
        update_guest_runtime(&root, &packaged, &bootstrap).await?;
        verify_guest_file_mode(&root, GUEST_COLD_REFRESH, "0444").await?;
        ensure!(
            read_guest_file(&root, GUEST_AGENT).await? == b"updated agent",
            "agent update missing"
        );
        ensure!(
            read_guest_file(&root, GUEST_CODEX_BOOTSTRAP).await? == b"updated bootstrap",
            "Codex bootstrap update missing"
        );
        let retained = Command::new("debugfs")
            .args(["-R", "cat /retained"])
            .arg(&root)
            .output()
            .await?;
        ensure!(
            retained.stdout == b"keep this file",
            "unrelated root file changed"
        );
        let after = fs::read(&root).await?;
        update_guest_runtime(&root, &packaged, &bootstrap).await?;
        ensure!(
            fs::read(&root).await? == after,
            "retry rewrote a committed root"
        );
        Ok(())
    }
    .await;
    fs::remove_dir_all(directory).await.unwrap();
    result.unwrap();
}

async fn configuration() -> anyhow::Result<SlotConfig> {
    let directory = PathBuf::from("/var/lib/tengri/slot");
    let root_disk = directory.join("rootfs.ext4");
    let sockets = sockets_directory();
    fs::create_dir_all(&directory).await?;
    fs::create_dir_all(&sockets).await?;
    fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).await?;
    fs::set_permissions(&sockets, std::fs::Permissions::from_mode(0o700)).await?;
    let kernel = PathBuf::from("/guest/vmlinux");
    let kernel_bytes = fs::read(&kernel).await?;
    let identity = SlotIdentity {
        pod_uid: env::var("TENGRI_POD_UID").context("TENGRI_POD_UID is required")?,
        pvc_uid: env::var("TENGRI_PVC_UID").context("TENGRI_PVC_UID is required")?,
        image: env::var("TENGRI_GUEST_IMAGE").context("TENGRI_GUEST_IMAGE is required")?,
        kernel_sha256: format!("{:x}", Sha256::digest(kernel_bytes)),
        firecracker_version: FIRECRACKER_VERSION.into(),
        cpu: cpu_identity().await?,
    };
    if !fs::try_exists(directory.join("journal.json")).await? {
        ensure!(
            !fs::try_exists(&root_disk).await?,
            "uncommitted root disk exists; require explicit cleanup"
        );
    }
    Ok(SlotConfig {
        identity,
        directory,
        sockets,
        firecracker: PathBuf::from("/usr/local/bin/firecracker"),
        kernel,
        root_disk,
        home_disk: PathBuf::from("/dev/tengri-private-home"),
        tap: "tengri0".into(),
        memory_mib: 8192,
        vcpus: 4,
    })
}

#[cfg(target_os = "linux")]
fn prepare_private_home_device() -> anyhow::Result<()> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    ensure!(
        unsafe { libc::geteuid() } == 0,
        "runner device setup requires its startup UID"
    );
    let source = std::fs::symlink_metadata("/dev/tengri-home")?;
    ensure!(
        source.file_type().is_block_device(),
        "home is not an allocated raw block device"
    );
    let path = c"/dev/tengri-private-home";
    // Create an inode in this container's /dev. Never chmod the node's RBD inode.
    if unsafe { libc::mknod(path.as_ptr(), libc::S_IFBLK | 0o600, source.rdev()) } != 0 {
        return Err(std::io::Error::last_os_error()).context("create private home device inode");
    }
    std::fs::set_permissions(
        "/dev/tengri-private-home",
        std::fs::Permissions::from_mode(0o666),
    )?;
    let kvm_group = std::fs::metadata("/dev/kvm")?.gid();
    let groups = [65532, kvm_group];
    unsafe {
        if libc::setgroups(groups.len(), groups.as_ptr()) != 0
            || libc::setresgid(65532, 65532, 65532) != 0
            || libc::setresuid(65532, 65532, 65532) != 0
            || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
        {
            return Err(std::io::Error::last_os_error()).context("drop runner startup privileges");
        }
    }
    ensure!(
        unsafe { libc::geteuid() } == 65532,
        "runner UID was not dropped"
    );
    let status = std::fs::read_to_string("/proc/self/status")?;
    for capability in ["CapInh", "CapPrm", "CapEff", "CapAmb"] {
        ensure!(
            status
                .lines()
                .any(|line| line == format!("{capability}:\t0000000000000000")),
            "runner retained {capability}"
        );
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn prepare_private_home_device() -> anyhow::Result<()> {
    anyhow::bail!("runner device setup requires Linux")
}

async fn cpu_identity() -> anyhow::Result<String> {
    let cpu = fs::read_to_string("/proc/cpuinfo").await?;
    let first = cpu
        .split("\n\n")
        .next()
        .context("CPU identity is unavailable")?;
    let stable: String = first
        .lines()
        .filter(|line| {
            [
                "vendor_id",
                "cpu family",
                "model\t",
                "stepping",
                "flags",
                "Features",
                "CPU implementer",
                "CPU architecture",
                "CPU variant",
                "CPU part",
                "CPU revision",
            ]
            .iter()
            .any(|prefix| line.starts_with(prefix))
        })
        .collect::<Vec<_>>()
        .join("\n");
    ensure!(!stable.is_empty(), "CPU identity is unavailable");
    Ok(format!("{:x}", Sha256::digest(stable.as_bytes())))
}
