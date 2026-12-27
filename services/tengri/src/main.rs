mod activity;
mod auth;
mod authz;
mod control;
mod controller;
mod crd;
mod gateway;
mod grpc;
mod guest;
mod identity;
mod leadership;
mod metrics;
mod ofz;
mod pod;
mod publications;
mod runs;
#[cfg(test)]
mod runtime_state_test;
mod slot;
mod telemetry;
mod tickets;

use std::{env, future::Future, net::SocketAddr, path::PathBuf, time::Duration};

use activity::ActivityTracker;
use anyhow::Context as _;
use crd::MicroVMArchitecture;
use gateway::{GatewayState, PreviewOrigin};
use grpc::{
    ControlPlane, ControlPlaneConfig,
    proto::micro_vm_control_plane_server::MicroVmControlPlaneServer,
};
use kube::{Client, ResourceExt};
use tokio::{
    net::TcpListener,
    signal,
    sync::watch,
    time::{sleep, timeout},
};
use tonic::transport::Server;
use tracing::{info, warn};

const DEFAULT_NAMESPACE: &str = "tengri";
const DEFAULT_LISTEN_ADDRESS: &str = "0.0.0.0:50051";
const DEFAULT_GATEWAY_ADDRESS: &str = "0.0.0.0:8080";
const DEFAULT_PREVIEW_ADDRESS: &str = "0.0.0.0:8081";
const DEFAULT_ARCHITECTURE: &str = "amd64";
const MAX_GRPC_MESSAGE_BYTES: usize = 16 << 20;
const STARTUP_KUBERNETES_RETRY_ATTEMPTS: usize = 8;
const STARTUP_KUBERNETES_INITIAL_RETRY_DELAY: Duration = Duration::from_millis(250);
const STARTUP_KUBERNETES_MAX_RETRY_DELAY: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    install_rustls_crypto_provider()?;

    let role = match env::args().nth(1).as_deref() {
        Some("slot-runner") => "tengri-slot-runner",
        Some("slot-supervisor") => "tengri-slot-supervisor",
        Some("run-worker") => "tengri-run-worker",
        Some("run-reader") => "tengri-run-reader",
        _ => "tengri",
    };
    let _telemetry = telemetry::init(role)?;

    match env::args().nth(1).as_deref() {
        Some("telemetry-check") => {
            println!("{}", _telemetry.verify()?);
            return Ok(());
        }
        Some("slot-runner") => return slot::runner::run().await,
        Some("slot-supervisor") => return slot::supervisor::run().await,
        Some("run-reader") => return runs::reader::serve().await,
        Some("run-worker") => {}
        Some(argument) => anyhow::bail!("unknown Tengri command {argument}"),
        None => {}
    }

    let database = control::Database::from_environment("tengri_controller").await?;
    let database = std::sync::Arc::new(if env::args().nth(1).as_deref() == Some("run-worker") {
        database.into_run_worker()
    } else {
        database
    });
    database.verify_schema().await?;
    let namespace = env_value("TENGRI_NAMESPACE").unwrap_or_else(|| DEFAULT_NAMESPACE.to_owned());
    let listen_address = env_value("TENGRI_LISTEN_ADDRESS")
        .unwrap_or_else(|| DEFAULT_LISTEN_ADDRESS.to_owned())
        .parse::<SocketAddr>()
        .context("parse TENGRI_LISTEN_ADDRESS")?;
    let gateway_address = env_value("TENGRI_GATEWAY_ADDRESS")
        .unwrap_or_else(|| DEFAULT_GATEWAY_ADDRESS.to_owned())
        .parse::<SocketAddr>()
        .context("parse TENGRI_GATEWAY_ADDRESS")?;
    let preview_address = env_value("TENGRI_PREVIEW_ADDRESS")
        .unwrap_or_else(|| DEFAULT_PREVIEW_ADDRESS.to_owned())
        .parse::<SocketAddr>()
        .context("parse TENGRI_PREVIEW_ADDRESS")?;
    let architecture = parse_architecture(
        &env_value("TENGRI_GUEST_ARCHITECTURE").unwrap_or_else(|| DEFAULT_ARCHITECTURE.to_owned()),
    )?;
    let default_image = required_env("TENGRI_DEFAULT_IMAGE")?;
    let controller_guest_image = default_image.clone();
    let public_url = required_env("TENGRI_PUBLIC_URL")?;
    let preview_url_template = required_env("TENGRI_PREVIEW_URL_TEMPLATE")?;
    let desktop_origin = required_env("TENGRI_DESKTOP_ORIGIN")?;
    let preview_origin = PreviewOrigin::parse(preview_url_template, desktop_origin.clone())?;
    let client = Client::try_default()
        .await
        .context("create Kubernetes client")?;
    let own_pod_name = required_env("TENGRI_POD_NAME")?;
    let own_pods =
        kube::Api::<k8s_openapi::api::core::v1::Pod>::namespaced(client.clone(), &namespace);
    let own_pod = retry_kubernetes_startup_operation(
        || own_pods.get(&own_pod_name),
        STARTUP_KUBERNETES_RETRY_ATTEMPTS,
        STARTUP_KUBERNETES_INITIAL_RETRY_DELAY,
        STARTUP_KUBERNETES_MAX_RETRY_DELAY,
    )
    .await
    .context("read controller image for slot supervisor")?;
    let runtime_image = own_pod
        .spec
        .as_ref()
        .and_then(|spec| spec.containers.iter().find(|c| c.name == "tengri"))
        .and_then(|container| container.image.clone())
        .context("controller Pod has no Tengri image")?;
    let workload_identity = identity::WorkloadIdentity::from_environment(&namespace).await?;
    let authorization = authz::WorkspaceAuthorization::new(ofz::Client::new(
        &required_env("OFZ_GRPC_ENDPOINT")?,
        &workload_identity,
    )?);
    authorization
        .ready()
        .await
        .context("Ofz authority is unavailable")?;
    let auth = auth::Authenticator::new(
        &PathBuf::from(required_env("TENGRI_INTERNAL_HMAC_KEY_FILE")?),
        desktop_origin,
    )?;
    let grpc_tls = workload_identity.server_tls()?;
    let guest_authority = guest::authorization::GuestAuthority::new(
        &PathBuf::from(required_env("TENGRI_GUEST_SIGNING_KEY_FILE")?),
        tengri::guest_authorization::recovery_generation_from_file(&PathBuf::from(required_env(
            "TENGRI_GUEST_RECOVERY_GENERATION_FILE",
        )?))?,
        database.clone(),
        authorization.clone(),
    )?;
    let activity = ActivityTracker::new(client.clone(), namespace.clone());
    let service = ControlPlane::new(
        client.clone(),
        ControlPlaneConfig {
            identity: workload_identity.clone(),
            authorization: authorization.clone(),
            guest_authority: guest_authority.clone(),
            namespace: namespace.clone(),
            default_image,
            architecture,
            database: database.clone(),
            auth,
            public_url,
            preview_origin: preview_origin.clone(),
        },
        activity.clone(),
    )?;
    if env::args().nth(1).as_deref() == Some("run-worker") {
        return runs::serve(service).await;
    }
    let grpc_listener = TcpListener::bind(listen_address)
        .await
        .context("bind SPIFFE gRPC control plane")?;
    retry_kubernetes_startup_operation(
        || service.recover_provisional_terminal_leases(),
        STARTUP_KUBERNETES_RETRY_ATTEMPTS,
        STARTUP_KUBERNETES_INITIAL_RETRY_DELAY,
        STARTUP_KUBERNETES_MAX_RETRY_DELAY,
    )
    .await
    .context("recover provisional terminal leases")?;
    let tickets = service.tickets();
    let gateway_state = GatewayState::new(
        client.clone(),
        namespace.clone(),
        tickets.clone(),
        activity.clone(),
        preview_origin,
        service.guest_pool(),
        guest_authority.clone(),
    )?;
    let gateway_listener = TcpListener::bind(gateway_address)
        .await
        .with_context(|| format!("bind HTTP gateway on {gateway_address}"))?;
    let preview_listener = TcpListener::bind(preview_address)
        .await
        .with_context(|| format!("bind preview gateway on {preview_address}"))?;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let controller_client = client.clone();
    let controller_namespace = namespace.clone();
    let election = leadership::Election::new(
        own_pod
            .uid()
            .context("controller Pod UID required")?
            .parse()?,
        database.clone(),
    )?;
    let agent_work =
        activity::AgentWorkMonitor::new(service.guest_pool(), guest_authority, activity);
    let mut controller_task = tokio::spawn(async move {
        election
            .run(controller::ControllerContext {
                client: controller_client,
                namespace: controller_namespace,
                tickets,
                guest_image: controller_guest_image.into(),
                runtime_image: runtime_image.into(),
                architecture,
                identity: workload_identity,
                authorization,
                leadership: None,
                agent_work,
            })
            .await;
        Ok::<(), anyhow::Error>(())
    });

    let grpc_shutdown = shutdown_rx.clone();
    let mut grpc_task = tokio::spawn(async move {
        Server::builder()
            .layer(
                tower_http::trace::TraceLayer::new_for_grpc()
                    .make_span_with(telemetry::RequestSpan)
                    .on_failure(telemetry::grpc_failure),
            )
            .add_service(
                MicroVmControlPlaneServer::new(service)
                    .max_decoding_message_size(MAX_GRPC_MESSAGE_BYTES)
                    .max_encoding_message_size(MAX_GRPC_MESSAGE_BYTES),
            )
            .serve_with_incoming_shutdown(
                identity::tls_incoming(grpc_listener, grpc_tls),
                wait_for_shutdown(grpc_shutdown),
            )
            .await
            .context("serve gRPC control plane")
    });

    let gateway_shutdown = shutdown_rx.clone();
    let preview_state = gateway_state.clone();
    let mut gateway_task = tokio::spawn(async move {
        axum::serve(gateway_listener, gateway::control_router(gateway_state))
            .with_graceful_shutdown(wait_for_shutdown(gateway_shutdown))
            .await
            .context("serve HTTP and WebSocket gateway")
    });

    let preview_shutdown = shutdown_rx;
    let mut preview_task = tokio::spawn(async move {
        axum::serve(preview_listener, gateway::preview_router(preview_state))
            .with_graceful_shutdown(wait_for_shutdown(preview_shutdown))
            .await
            .context("serve preview gateway")
    });

    info!(%listen_address, %gateway_address, %preview_address, %namespace, ?architecture, "Tengri control plane ready");
    let result = tokio::select! {
        () = shutdown_signal() => Ok(()),
        result = &mut controller_task => task_result("controller", result),
        result = &mut grpc_task => task_result("gRPC server", result),
        result = &mut gateway_task => task_result("HTTP gateway", result),
        result = &mut preview_task => task_result("preview gateway", result),
    };

    let _ = shutdown_tx.send(true);
    controller_task.abort();
    let _ = timeout(Duration::from_secs(5), async {
        if !grpc_task.is_finished() {
            let _ = grpc_task.await;
        }
        if !gateway_task.is_finished() {
            let _ = gateway_task.await;
        }
        if !preview_task.is_finished() {
            let _ = preview_task.await;
        }
    })
    .await;
    result
}

async fn retry_kubernetes_startup_operation<F, Fut, T>(
    mut operation: F,
    max_attempts: usize,
    initial_delay: Duration,
    max_delay: Duration,
) -> Result<T, kube::Error>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, kube::Error>>,
{
    debug_assert!(max_attempts > 0);

    let mut retry_delay = initial_delay;
    for attempt in 1..=max_attempts {
        match operation().await {
            Ok(value) => return Ok(value),
            Err(error) if attempt < max_attempts && retryable_startup_kubernetes_error(&error) => {
                warn!(
                    attempt,
                    max_attempts,
                    retry_delay_ms = retry_delay.as_millis(),
                    %error,
                    "Kubernetes startup operation failed; retrying"
                );
                sleep(retry_delay).await;
                retry_delay = retry_delay.saturating_mul(2).min(max_delay);
            }
            Err(error) => return Err(error),
        }
    }

    unreachable!("positive startup retry budget always returns from the loop")
}

fn retryable_startup_kubernetes_error(error: &kube::Error) -> bool {
    match error {
        kube::Error::Api(response) => {
            response.code == 408 || response.code == 429 || response.code >= 500
        }
        kube::Error::HyperError(_) | kube::Error::Service(_) | kube::Error::ReadEvents(_) => true,
        _ => false,
    }
}

fn install_rustls_crypto_provider() -> anyhow::Result<()> {
    if rustls::crypto::CryptoProvider::get_default().is_some() {
        return Ok(());
    }

    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .map_err(|_| anyhow::anyhow!("install the process-level rustls AWS-LC crypto provider"))
}

fn task_result(
    name: &str,
    result: Result<anyhow::Result<()>, tokio::task::JoinError>,
) -> anyhow::Result<()> {
    match result {
        Ok(Ok(())) => Err(anyhow::anyhow!("{name} stopped unexpectedly")),
        Ok(Err(error)) => Err(error).with_context(|| format!("{name} failed")),
        Err(error) => Err(anyhow::Error::new(error)).with_context(|| format!("{name} task failed")),
    }
}

async fn wait_for_shutdown(mut receiver: watch::Receiver<bool>) {
    while !*receiver.borrow_and_update() {
        if receiver.changed().await.is_err() {
            return;
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        signal::ctrl_c().await.expect("install Ctrl-C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    warn!("shutdown signal received");
}

fn env_value(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn required_env(name: &str) -> anyhow::Result<String> {
    env_value(name).ok_or_else(|| anyhow::anyhow!("{name} is required"))
}

fn parse_architecture(value: &str) -> anyhow::Result<MicroVMArchitecture> {
    match value {
        "amd64" => Ok(MicroVMArchitecture::Amd64),
        "arm64" => Ok(MicroVMArchitecture::Arm64),
        _ => Err(anyhow::anyhow!(
            "TENGRI_GUEST_ARCHITECTURE must be amd64 or arm64"
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        io::ErrorKind,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use super::{
        install_rustls_crypto_provider, retry_kubernetes_startup_operation,
        retryable_startup_kubernetes_error,
    };

    #[test]
    fn installs_process_level_rustls_crypto_provider() {
        install_rustls_crypto_provider().expect("install rustls provider");
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }

    #[tokio::test]
    async fn retries_transient_kubernetes_startup_failure_without_process_restart() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = attempts.clone();

        retry_kubernetes_startup_operation(
            move || {
                let attempt = operation_attempts.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt == 0 {
                        Err(connection_refused_error())
                    } else {
                        Ok(())
                    }
                }
            },
            3,
            Duration::ZERO,
            Duration::ZERO,
        )
        .await
        .expect("transient Kubernetes failure should recover");

        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn fails_fast_on_non_retryable_kubernetes_startup_failure() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = attempts.clone();

        let error = retry_kubernetes_startup_operation(
            move || {
                operation_attempts.fetch_add(1, Ordering::SeqCst);
                async {
                    Err::<(), _>(kube::Error::Api(
                        kube::core::Status::failure("forbidden", "Forbidden")
                            .with_code(403)
                            .boxed(),
                    ))
                }
            },
            3,
            Duration::ZERO,
            Duration::ZERO,
        )
        .await
        .expect_err("forbidden Kubernetes response must fail fast");

        assert!(matches!(error, kube::Error::Api(response) if response.code == 403));
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stops_after_bounded_kubernetes_startup_retries() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = attempts.clone();

        let error = retry_kubernetes_startup_operation(
            move || {
                operation_attempts.fetch_add(1, Ordering::SeqCst);
                async { Err::<(), _>(connection_refused_error()) }
            },
            3,
            Duration::ZERO,
            Duration::ZERO,
        )
        .await
        .expect_err("retry budget must remain bounded");

        assert!(matches!(error, kube::Error::Service(_)));
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn retries_only_transient_kubernetes_startup_errors() {
        assert!(retryable_startup_kubernetes_error(
            &connection_refused_error()
        ));
        assert!(retryable_startup_kubernetes_error(&kube::Error::Api(
            kube::core::Status::failure("busy", "TooManyRequests")
                .with_code(429)
                .boxed(),
        )));
        assert!(!retryable_startup_kubernetes_error(&kube::Error::Api(
            kube::core::Status::failure("forbidden", "Forbidden")
                .with_code(403)
                .boxed(),
        )));
    }

    fn connection_refused_error() -> kube::Error {
        kube::Error::Service(std::io::Error::from(ErrorKind::ConnectionRefused).into())
    }
}
