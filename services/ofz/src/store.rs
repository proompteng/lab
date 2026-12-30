use std::{env, sync::Arc, time::Duration};

use anyhow::{Context, bail};
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use rustls::{ClientConfig, RootCertStore};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
};
use tokio_postgres::{Client, Config, GenericClient, config::SslMode};
use tokio_postgres_rustls::MakeRustlsConnect;
use tonic::Status;
use uuid::Uuid;

use crate::{
    policy,
    proto::{Action, AuditReceipt, RequestContext, actor::Identity},
};

pub(crate) const CONNECTION_OPTIONS: &str = "-c statement_timeout=2000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=5000 -c search_path=ofz,pg_catalog";

mod audit;

const PLATFORM_MIGRATIONS: &[(i32, &str)] = &[
    (1, include_str!("../migrations/0002_platform.sql")),
    (2, include_str!("../migrations/0003_connections.sql")),
    (
        3,
        include_str!("../migrations/0004_session_credentials.sql"),
    ),
    (4, include_str!("../migrations/0005_session_gateways.sql")),
    (5, include_str!("../migrations/0006_sign_in_attempts.sql")),
    (
        6,
        include_str!("../migrations/0007_workspace_onboarding.sql"),
    ),
    (7, include_str!("../migrations/0008_access_requests.sql")),
    (
        8,
        include_str!("../migrations/0009_provider_connections.sql"),
    ),
    (
        9,
        include_str!("../migrations/0010_execution_result_recovery.sql"),
    ),
    (
        10,
        include_str!("../migrations/0011_agent_provider_authz.sql"),
    ),
    (
        11,
        include_str!("../migrations/0012_archive_gap_cursor.sql"),
    ),
    (12, include_str!("../migrations/0013_workspace_removal.sql")),
];

fn known_platform_migrations(rows: &[tokio_postgres::Row]) -> bool {
    !rows.is_empty()
        && rows.len() <= PLATFORM_MIGRATIONS.len()
        && rows
            .iter()
            .zip(PLATFORM_MIGRATIONS)
            .all(|(row, (version, body))| {
                row.get::<_, i32>(0) == *version
                    && row.get::<_, Vec<u8>>(1) == Sha256::digest(body.as_bytes()).to_vec()
            })
}

#[derive(Clone)]
pub struct Database {
    pub pool: Pool,
    config: Config,
    tls: MakeRustlsConnect,
    command_slots: Arc<Semaphore>,
    audit_writer: Arc<audit::AuditWriter>,
    #[cfg(test)]
    migration_barrier: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
}

pub struct CommandConnection {
    pub client: Client,
    task: JoinHandle<()>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for CommandConnection {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn sql_error(error: tokio_postgres::Error) -> Status {
    tracing::warn!(
        sqlstate = error.code().map(|c| c.code()),
        "control database operation failed"
    );
    Status::unavailable("authorization control database unavailable")
}

impl Database {
    pub async fn from_environment() -> anyhow::Result<Self> {
        let mut config: Config = env::var("OFZ_DATABASE_DSN")
            .context("OFZ_DATABASE_DSN required")?
            .parse()?;
        if config.get_ssl_mode() != SslMode::Require {
            bail!("database TLS is required");
        }
        if config.get_password().is_some() {
            bail!("database password must use the mounted credential file");
        }
        let password = tokio::fs::read_to_string(env::var("OFZ_DATABASE_PASSWORD_FILE")?).await?;
        config.password(password.trim_end());
        config
            .application_name("ofz-api")
            .connect_timeout(Duration::from_secs(2));
        config.options(CONNECTION_OPTIONS);
        let mut roots = RootCertStore::empty();
        let bytes = tokio::fs::read(env::var("OFZ_DATABASE_CA_FILE")?).await?;
        for cert in rustls_pemfile::certs(&mut bytes.as_slice()) {
            roots.add(cert?)?;
        }
        if roots.is_empty() {
            bail!("database CA is empty");
        }
        // MakeRustlsConnect validates the configured database DNS name against this CA.
        let tls = MakeRustlsConnect::new(
            ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        );
        Self::new(config, tls)
    }

    pub fn new(config: Config, tls: MakeRustlsConnect) -> anyhow::Result<Self> {
        let manager = Manager::from_config(
            config.clone(),
            tls.clone(),
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(manager)
            .max_size(12)
            .wait_timeout(Some(Duration::from_millis(500)))
            .create_timeout(Some(Duration::from_secs(2)))
            .recycle_timeout(Some(Duration::from_secs(2)))
            .runtime(deadpool_postgres::Runtime::Tokio1)
            .build()?;
        Ok(Self {
            audit_writer: Arc::new(audit::AuditWriter::new(pool.clone())),
            pool,
            config,
            tls,
            command_slots: Arc::new(Semaphore::new(2)),
            #[cfg(test)]
            migration_barrier: None,
        })
    }

    pub async fn verify_schema(&self) -> Result<(), Status> {
        let client = self
            .pool
            .get()
            .await
            .map_err(|_| Status::unavailable("control database pool unavailable"))?;
        let row = client
            .query_one("SELECT version,checksum FROM ofz.schema_version", &[])
            .await
            .map_err(sql_error)?;
        if row.get::<_, i32>(0) != 1
            || row.get::<_, Option<Vec<u8>>>(1).as_deref() != Some(migration_checksum().as_slice())
        {
            return Err(Status::failed_precondition(
                "control database schema mismatch",
            ));
        }
        let rows = client
            .query(
                "SELECT version,checksum FROM ofz.platform_schema_version ORDER BY version",
                &[],
            )
            .await
            .map_err(sql_error)?;
        if rows.len() != PLATFORM_MIGRATIONS.len() || !known_platform_migrations(&rows) {
            return Err(Status::failed_precondition(
                "platform database schema mismatch",
            ));
        }
        Ok(())
    }

    pub async fn migrate(&self) -> Result<(), Status> {
        let mut connection = self.command_connection().await?;
        let tx = connection.client.transaction().await.map_err(sql_error)?;
        let exists: bool = tx
            .query_one("SELECT to_regclass('ofz.schema_version') IS NOT NULL", &[])
            .await
            .map_err(sql_error)?
            .get(0);
        if !exists {
            tx.batch_execute(include_str!("../migrations/0001_control.sql"))
                .await
                .map_err(sql_error)?;
            #[cfg(test)]
            if let Some((created, resume)) = &self.migration_barrier {
                created.notify_one();
                resume.notified().await;
            }
            tx.execute(
                "INSERT INTO ofz.schema_version(version,checksum) VALUES(1,$1)",
                &[&migration_checksum()],
            )
            .await
            .map_err(sql_error)?;
        }
        let row = tx
            .query_opt("SELECT version,checksum FROM ofz.schema_version", &[])
            .await
            .map_err(sql_error)?
            .ok_or_else(|| {
                Status::failed_precondition("control schema migration checksum missing")
            })?;
        let checksum: Option<Vec<u8>> = row.get(1);
        if row.get::<_, i32>(0) != 1
            || checksum
                .as_ref()
                .is_none_or(|value| *value != migration_checksum())
        {
            return Err(Status::failed_precondition(
                "control schema migration checksum mismatch",
            ));
        }
        let platform_exists: bool = tx
            .query_one(
                "SELECT to_regclass('ofz.platform_schema_version') IS NOT NULL",
                &[],
            )
            .await
            .map_err(sql_error)?
            .get(0);
        if !platform_exists {
            tx.batch_execute(include_str!("../migrations/0002_platform.sql"))
                .await
                .map_err(sql_error)?;
            tx.execute(
                "INSERT INTO ofz.platform_schema_version(version,checksum) VALUES(1,$1)",
                &[&Sha256::digest(PLATFORM_MIGRATIONS[0].1.as_bytes()).to_vec()],
            )
            .await
            .map_err(sql_error)?;
        }
        let rows = tx
            .query(
                "SELECT version,checksum FROM ofz.platform_schema_version ORDER BY version",
                &[],
            )
            .await
            .map_err(sql_error)?;
        if !known_platform_migrations(&rows) {
            return Err(Status::failed_precondition(
                "platform migration checksum mismatch",
            ));
        }
        for (version, body) in &PLATFORM_MIGRATIONS[rows.len()..] {
            tx.batch_execute(body).await.map_err(sql_error)?;
            tx.execute(
                "INSERT INTO ofz.platform_schema_version(version,checksum) VALUES($1,$2)",
                &[version, &Sha256::digest(body.as_bytes()).to_vec()],
            )
            .await
            .map_err(sql_error)?;
        }
        tx.commit().await.map_err(sql_error)?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn with_migration_barrier(
        mut self,
        created: Arc<tokio::sync::Notify>,
        resume: Arc<tokio::sync::Notify>,
    ) -> Self {
        self.migration_barrier = Some((created, resume));
        self
    }

    pub async fn migrate_runtime(&self) -> Result<(), Status> {
        const MIGRATIONS: &[(i32, &str)] = &[
            (1, include_str!("../../tengri/migrations/0001_control.sql")),
            (
                2,
                include_str!("../../tengri/migrations/0002_replay_buckets.sql"),
            ),
            (
                3,
                include_str!("../../tengri/migrations/0003_replay_slots.sql"),
            ),
            (
                4,
                include_str!("../../tengri/migrations/0004_leadership_window.sql"),
            ),
            (
                5,
                include_str!("../../tengri/migrations/0005_capability_slots.sql"),
            ),
            (
                6,
                include_str!("../../tengri/migrations/0006_preview_lease_identity.sql"),
            ),
            (
                7,
                include_str!("../../tengri/migrations/0007_ephemeral_oauth.sql"),
            ),
            (
                8,
                include_str!("../../tengri/migrations/0008_platform_sign_in.sql"),
            ),
            (
                9,
                include_str!("../../tengri/migrations/0009_published_apps.sql"),
            ),
        ];
        let mut client = self
            .pool
            .get()
            .await
            .map_err(|_| Status::unavailable("migration database pool unavailable"))?;
        let tx = client.transaction().await.map_err(sql_error)?;
        let identity = tx
            .query_one("SELECT current_database(),current_user", &[])
            .await
            .map_err(sql_error)?;
        if identity.get::<_, String>(0) != "tengri_control"
            || identity.get::<_, String>(1) != "tengri_migrator"
        {
            return Err(Status::failed_precondition(
                "Tengri migration owner and database required",
            ));
        }
        tx.query_one("SELECT pg_advisory_xact_lock(726635522921)", &[])
            .await
            .map_err(sql_error)?;
        let exists: bool = tx
            .query_one(
                "SELECT to_regclass('tengri.schema_version') IS NOT NULL",
                &[],
            )
            .await
            .map_err(sql_error)?
            .get(0);
        if !exists {
            let body = MIGRATIONS[0]
                .1
                .trim()
                .strip_prefix("BEGIN;")
                .and_then(|body| body.strip_suffix("COMMIT;"))
                .ok_or_else(|| Status::internal("invalid packaged runtime migration"))?;
            tx.batch_execute(body).await.map_err(sql_error)?;
            tx.execute(
                "INSERT INTO tengri.schema_version(version,checksum) VALUES(1,$1)",
                &[&Sha256::digest(MIGRATIONS[0].1.as_bytes()).to_vec()],
            )
            .await
            .map_err(sql_error)?;
        }
        let rows = tx
            .query(
                "SELECT version,checksum FROM tengri.schema_version ORDER BY version",
                &[],
            )
            .await
            .map_err(sql_error)?;
        if rows.is_empty()
            || rows.len() > MIGRATIONS.len()
            || rows
                .iter()
                .zip(MIGRATIONS)
                .any(|(row, (version, migration))| {
                    row.get::<_, i32>(0) != *version
                        || row.get::<_, Vec<u8>>(1)
                            != Sha256::digest(migration.as_bytes()).as_slice()
                })
        {
            return Err(Status::failed_precondition(
                "runtime migration checksum mismatch",
            ));
        }
        for (version, migration) in &MIGRATIONS[rows.len()..] {
            let body = migration
                .trim()
                .strip_prefix("BEGIN;")
                .and_then(|body| body.strip_suffix("COMMIT;"))
                .ok_or_else(|| Status::internal("invalid packaged runtime migration"))?;
            tx.batch_execute(body).await.map_err(sql_error)?;
            tx.execute(
                "INSERT INTO tengri.schema_version(version,checksum) VALUES($1,$2)",
                &[version, &Sha256::digest(migration.as_bytes()).to_vec()],
            )
            .await
            .map_err(sql_error)?;
        }
        tx.commit().await.map_err(sql_error)?;
        Ok(())
    }

    #[tracing::instrument(name = "db.command_connection", skip_all, fields(db.system.name = "postgresql"))]
    pub async fn command_connection(&self) -> Result<CommandConnection, Status> {
        self.locked_connection(None).await
    }

    pub(crate) async fn provider_connection(&self, id: Uuid) -> Result<CommandConnection, Status> {
        self.locked_connection(Some(id)).await
    }

    async fn locked_connection(&self, provider: Option<Uuid>) -> Result<CommandConnection, Status> {
        let permit = self
            .command_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| Status::resource_exhausted("policy command queue full"))?;
        let (client, connection) = self
            .config
            .connect(self.tls.clone())
            .await
            .map_err(sql_error)?;
        let task = tokio::spawn(async move {
            if connection.await.is_err() {
                tracing::warn!("command database connection closed");
            }
        });
        let connection = CommandConnection {
            client,
            task,
            _permit: permit,
        };
        let start = tokio::time::Instant::now();
        loop {
            let row = if let Some(id) = provider {
                connection
                    .client
                    .query_one(
                        "SELECT pg_try_advisory_lock(726635,hashtext($1))",
                        &[&id.to_string()],
                    )
                    .await
            } else {
                connection
                    .client
                    .query_one("SELECT pg_try_advisory_lock(726635522918)", &[])
                    .await
            }
            .map_err(sql_error)?;
            if row.get::<_, bool>(0) {
                return Ok(connection);
            }
            if start.elapsed() >= Duration::from_secs(2) {
                return Err(Status::resource_exhausted("policy command queue full"));
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tracing::instrument(name = "db.policy.read", skip_all, fields(db.system.name = "postgresql"))]
    pub async fn state(&self) -> Result<State, Status> {
        let client = self
            .pool
            .get()
            .await
            .map_err(|_| Status::unavailable("control database pool unavailable"))?;
        state(&**client).await
    }

    #[tracing::instrument(name = "db.audit", skip_all, fields(db.system.name = "postgresql"))]
    pub async fn audit(&self, receipt: &AuditReceipt, target: &str) -> Result<String, Status> {
        self.audit_writer.record(receipt, target).await
    }

    #[tracing::instrument(name = "db.audit.binding", skip_all, fields(db.system.name = "postgresql"))]
    pub async fn observation_audit(
        &self,
        expected: &AuditReceipt,
        target: &str,
        receipt_id: &str,
        renew_session: bool,
    ) -> Result<AuditReceipt, Status> {
        if receipt_id.is_empty() {
            self.audit_writer
                .record_with_activity(expected, target, renew_session)
                .await?;
            return Ok(expected.clone());
        }
        if !policy::canonical_uuid(receipt_id) {
            return Err(Status::invalid_argument("invalid audit receipt ID"));
        }
        let id = Uuid::parse_str(receipt_id)
            .map_err(|_| Status::invalid_argument("invalid audit receipt ID"))?;
        let client = self
            .pool
            .get()
            .await
            .map_err(|_| Status::unavailable("control database pool unavailable"))?;
        let actor = encode(&expected.actor)?;
        let resource = encode(&expected.resource)?;
        let target_hash = Sha256::digest(target.as_bytes()).to_vec();
        let bound = client.query_opt("SELECT receipt FROM ofz.audit WHERE id=$1 AND receipt->'actor'=$2 AND receipt->'resource'=$3 AND (receipt->>'action')::integer=$4 AND receipt->>'workload_id'=$5 AND receipt->>'allowed'='true' AND target_hash=$6 AND created_at_ms>ofz.now_ms()-28800000", &[&id,&actor,&resource,&expected.action,&expected.workload_id,&target_hash]).await.map_err(sql_error)?;
        let bound =
            bound.ok_or_else(|| Status::permission_denied("stream receipt binding mismatch"))?;
        let receipt: AuditReceipt = decode(bound.get(0))?;
        if receipt.id != receipt_id
            || receipt.revision.is_empty()
            || receipt.session_id != expected.session_id
            || receipt.grant_id != expected.grant_id
            || receipt.workspace_uid != expected.workspace_uid
            || receipt.runtime_epoch != expected.runtime_epoch
            || receipt.origin != expected.origin
            || receipt.recovery_generation != expected.recovery_generation
        {
            return Err(Status::permission_denied("stream receipt binding mismatch"));
        }
        Ok(receipt)
    }
}

#[tracing::instrument(name = "db.record_activity", skip_all, fields(db.system.name = "postgresql"))]
pub async fn record_activity<C: GenericClient + Sync>(
    client: &C,
    receipt: &AuditReceipt,
) -> Result<bool, Status> {
    let action =
        Action::try_from(receipt.action).map_err(|_| Status::internal("invalid audit action"))?;
    let Some(Identity::HumanId(human)) = receipt
        .actor
        .as_ref()
        .and_then(|actor| actor.identity.as_ref())
    else {
        return Ok(true);
    };
    if !receipt.allowed || !policy::renews_session(action) {
        return Ok(true);
    }
    let id =
        Uuid::parse_str(&receipt.session_id).map_err(|_| Status::internal("invalid session ID"))?;
    let idle_timeout_ms = crate::sessions::SESSION_IDLE_TIMEOUT_MS as i64;
    let idle_refresh_threshold_ms = (crate::sessions::SESSION_IDLE_TIMEOUT_MS
        - crate::sessions::SESSION_IDLE_REFRESH_STEP_MS) as i64;
    let touched = client
        .execute(
            r#"
        WITH refresh AS (
          SELECT id FROM ofz.sessions
          WHERE id=$1 AND human_id=$2 AND NOT revoked
            AND expires_at_ms>ofz.now_ms() AND idle_deadline_ms>ofz.now_ms()
            AND recovery_generation=(SELECT recovery_generation FROM ofz.platform_state)
            AND idle_deadline_ms<LEAST(expires_at_ms,ofz.now_ms()+$3)
          FOR UPDATE SKIP LOCKED
        )
        UPDATE ofz.sessions SET idle_deadline_ms=LEAST(expires_at_ms,ofz.now_ms()+$4)
        WHERE id IN (SELECT id FROM refresh)
    "#,
            &[&id, human, &idle_refresh_threshold_ms, &idle_timeout_ms],
        )
        .await
        .map_err(sql_error)?;
    if touched == 1 {
        return Ok(true);
    }
    Ok(client
        .query_one(
            r#"
        SELECT EXISTS(SELECT 1 FROM ofz.sessions
          WHERE id=$1 AND human_id=$2 AND NOT revoked
            AND expires_at_ms>ofz.now_ms() AND idle_deadline_ms>ofz.now_ms()
            AND recovery_generation=(SELECT recovery_generation FROM ofz.platform_state))
    "#,
            &[&id, human],
        )
        .await
        .map_err(sql_error)?
        .get(0))
}

#[derive(Clone, Debug)]
pub struct State {
    pub version: u64,
    pub recovery_generation: u64,
    pub fenced: bool,
    pub now_ms: u64,
    pub archive_healthy: bool,
}

pub(crate) const STATE_QUERY: &str = r#"
        SELECT p.version,p.recovery_generation,p.fenced,ofz.now_ms(),
            a.acknowledged_at_ms BETWEEN ofz.now_ms()-60000 AND ofz.now_ms()
            AND NOT EXISTS (
                SELECT 1 FROM ofz.audit oldest WHERE oldest.created_at_ms < ofz.now_ms()-60000
                AND oldest.sequence=LEAST(
                    (SELECT min(audit_sequence) FROM ofz.audit_outbox WHERE acknowledged_at_ms IS NULL),
                    (SELECT min(sequence) FROM ofz.audit WHERE sequence>a.acknowledged_sequence)
                )
            )
        FROM ofz.platform_state p CROSS JOIN ofz.archive_state a
    "#;

#[tracing::instrument(name = "db.state", skip_all, fields(db.system.name = "postgresql"))]
pub async fn state<C: GenericClient + Sync>(client: &C) -> Result<State, Status> {
    let row = client
        .query_one(STATE_QUERY, &[])
        .await
        .map_err(sql_error)?;
    Ok(State {
        version: row.get::<_, i64>(0) as u64,
        recovery_generation: row.get::<_, i64>(1) as u64,
        fenced: row.get(2),
        now_ms: row.get::<_, i64>(3) as u64,
        archive_healthy: row.get(4),
    })
}

#[tracing::instrument(name = "db.record_audit", skip_all, fields(db.system.name = "postgresql"))]
pub async fn record_audit<C: GenericClient + Sync>(
    client: &C,
    receipt: &AuditReceipt,
    target: &str,
) -> Result<(), Status> {
    let id =
        Uuid::parse_str(&receipt.id).map_err(|_| Status::internal("invalid audit identifier"))?;
    let value =
        serde_json::to_value(receipt).map_err(|_| Status::internal("encode audit receipt"))?;
    let target_hash = Sha256::digest(target.as_bytes()).to_vec();
    let row = client
        .query_one(
            "INSERT INTO ofz.audit(id,receipt,target_hash) SELECT $1,jsonb_set($2,'{recovery_generation}',to_jsonb(recovery_generation)),$3 FROM ofz.platform_state RETURNING sequence",
            &[&id, &value, &target_hash],
        )
        .await
        .map_err(sql_error)?;
    let sequence: i64 = row.get(0);
    client
        .execute(
            "INSERT INTO ofz.audit_outbox(audit_sequence) VALUES($1)",
            &[&sequence],
        )
        .await
        .map_err(sql_error)?;
    Ok(())
}

pub fn receipt(
    context: &RequestContext,
    peer: &str,
    resource: crate::proto::Resource,
    action: crate::proto::Action,
    allowed: bool,
    operation_id: &str,
    reason: &str,
) -> AuditReceipt {
    AuditReceipt {
        id: Uuid::new_v4().to_string(),
        sequence: 0,
        created_at_unix_ms: 0,
        actor: context.actor.clone(),
        workload_id: peer.into(),
        resource: Some(resource),
        action: action.into(),
        allowed,
        operation_id: operation_id.into(),
        trace_id: context.trace_id.clone(),
        reason: reason.into(),
        session_id: context.session_id.clone(),
        grant_id: context.grant_id.clone(),
        workspace_uid: context.workspace_uid.clone(),
        runtime_epoch: context.runtime_epoch.clone(),
        origin: context.origin.clone(),
        recovery_generation: 0,
        policy_command: None,
        revision: String::new(),
        platform_action: String::new(),
        platform_resources: Vec::new(),
        platform_client: String::new(),
        platform_request_hash: Vec::new(),
        platform_workspace_id: String::new(),
    }
}

pub fn encode<T: serde::Serialize>(value: &T) -> Result<Value, Status> {
    serde_json::to_value(value).map_err(|_| Status::internal("encode control record"))
}

pub fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, Status> {
    serde_json::from_value(value).map_err(|_| Status::unavailable("invalid control record"))
}

fn migration_checksum() -> Vec<u8> {
    Sha256::digest(include_bytes!("../migrations/0001_control.sql")).to_vec()
}
