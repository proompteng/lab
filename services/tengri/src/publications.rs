//! The public reader never opens a guest, uses a session or forwards HTTP.
//! Replacing the small, immutable set of static files is one database commit.
use chrono::DateTime;
use tokio_postgres::{Row, Transaction, error::SqlState};
use tonic::Status;
use uuid::Uuid;

use crate::{
    authz::WorkspaceAccess,
    control::{Database, sql_error},
    gateway::PreviewOrigin,
    grpc::proto::{AppPublication, PreparedApp},
    guest::is_file_revision,
};

mod public;
pub(crate) use public::{media_type, serve};

pub(crate) struct Asset {
    pub path: String,
    pub revision: String,
    pub content: Vec<u8>,
}
pub(crate) struct StaticSite {
    pub summary: PreparedApp,
    pub assets: Vec<Asset>,
}

fn workspace(id: &str) -> Result<Uuid, Status> {
    Uuid::parse_str(id).map_err(|_| Status::invalid_argument("workspace UID required"))
}

fn publication(row: &Row, origin: &PreviewOrigin) -> Result<AppPublication, Status> {
    let ms: i64 = row.get("published_at_ms");
    let published_at = DateTime::from_timestamp_millis(ms)
        .ok_or_else(|| Status::internal("invalid publication time"))?
        .to_rfc3339();
    Ok(AppPublication {
        app_key: row.get("app_key"),
        name: row.get("name"),
        revision: row.get("revision"),
        url: origin.app_origin(row.get("slug")),
        version: row.get::<_, Uuid>("version").to_string(),
        file_count: row.get::<_, i32>("file_count") as u32,
        size_bytes: row.get::<_, i32>("size_bytes") as u32,
        published_at,
    })
}

pub(crate) async fn list(
    db: &Database,
    origin: &PreviewOrigin,
    uid: &str,
) -> Result<Vec<AppPublication>, Status> {
    let client = db.connection().await?;
    client.query("SELECT * FROM tengri.published_apps WHERE workspace_uid=$1 ORDER BY published_at_ms DESC,slug", &[&workspace(uid)?])
        .await.map_err(sql_error)?.iter().map(|row|publication(row,origin)).collect()
}

// Serialize quota checks, first publication, updates, unpublishing and deletion
// for one workspace, including between replicas. A waiting publisher rechecks
// the active owner under the lock before writing anything.
async fn lock(tx: &Transaction<'_>, uid: Uuid) -> Result<(), Status> {
    tx.query_one(
        "SELECT pg_advisory_xact_lock(hashtextextended('tengri/site/' || $1::uuid::text, 0))",
        &[&uid],
    )
    .await
    .map_err(sql_error)?;
    Ok(())
}

fn stale() -> Status {
    Status::aborted("The live site changed. Refresh before updating it.")
}

#[tracing::instrument(name = "db.publication.replace_files", skip_all, fields(files = assets.len()))]
async fn replace_files(tx: &Transaction<'_>, slug: &str, assets: &[Asset]) -> Result<(), Status> {
    // A build can contain 12 MiB. Give the bulk transfer its own budget,
    // once per build rather than once per file. SET LOCAL cannot escape
    // this transaction and leaves the workspace lock timeout unchanged.
    tx.execute("DELETE FROM tengri.published_files WHERE slug=$1", &[&slug])
        .await
        .map_err(sql_error)?;
    tx.batch_execute("SET LOCAL statement_timeout = '15s'")
        .await
        .map_err(sql_error)?;
    let paths: Vec<_> = assets.iter().map(|file| file.path.as_str()).collect();
    let revisions: Vec<_> = assets.iter().map(|file| file.revision.as_str()).collect();
    let contents: Vec<_> = assets.iter().map(|file| file.content.as_slice()).collect();
    tx.execute(
        "INSERT INTO tengri.published_files(slug,path,revision,content)
         SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bytea[])",
        &[&slug, &paths, &revisions, &contents],
    )
    .await
    .map_err(|error| {
        if error.code() == Some(&SqlState::QUERY_CANCELED) {
            tracing::warn!("publication file transfer cancelled");
            Status::deadline_exceeded("Publication file transfer cancelled")
        } else {
            sql_error(error)
        }
    })?;
    Ok(())
}

pub(crate) async fn publish(
    db: &Database,
    origin: &PreviewOrigin,
    uid: &str,
    access: &WorkspaceAccess,
    site: StaticSite,
    expected: &str,
) -> Result<AppPublication, Status> {
    let uid = workspace(uid)?;
    let mut client = db.connection().await?;
    let tx = client.transaction().await.map_err(sql_error)?;
    lock(&tx, uid).await?;
    access.require().await?;
    let build = site.summary;
    let existing = tx
        .query_opt(
            "SELECT slug, version FROM tengri.published_apps WHERE workspace_uid=$1 AND app_key=$2",
            &[&uid, &build.app_key],
        )
        .await
        .map_err(sql_error)?;
    let slug: String = match existing {
        Some(row) if row.get::<_, Uuid>("version").to_string() == expected => row.get("slug"),
        None if expected.is_empty() => {
            let count: i64 = tx
                .query_one(
                    "SELECT count(*) FROM tengri.published_apps WHERE workspace_uid=$1",
                    &[&uid],
                )
                .await
                .map_err(sql_error)?
                .get(0);
            if count >= 12 {
                return Err(Status::resource_exhausted(
                    "Unpublish a site before adding another. Each workspace can host 12 apps.",
                ));
            }
            Uuid::new_v4().simple().to_string()[..24].to_owned()
        }
        _ => return Err(stale()),
    };
    let version = Uuid::new_v4();
    let row=tx.query_one(
        "INSERT INTO tengri.published_apps (workspace_uid, app_key, slug, name, revision, version, file_count, size_bytes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (workspace_uid,app_key) DO UPDATE SET
            name=EXCLUDED.name, revision=EXCLUDED.revision, version=EXCLUDED.version,
            file_count=EXCLUDED.file_count, size_bytes=EXCLUDED.size_bytes, published_at_ms=tengri.now_ms()
         RETURNING *",
        &[&uid,&build.app_key,&slug,&build.name,&build.revision,&version,&(site.assets.len() as i32),&(build.size_bytes as i32)]
    ).await.map_err(sql_error)?;
    replace_files(&tx, &slug, &site.assets).await?;
    let result = publication(&row, origin)?;
    access.require().await?;
    tx.commit().await.map_err(sql_error)?;
    Ok(result)
}

pub(crate) async fn unpublish(
    db: &Database,
    uid: &str,
    access: &WorkspaceAccess,
    key: &str,
    expected: &str,
) -> Result<(), Status> {
    let uid = workspace(uid)?;
    let version = Uuid::parse_str(expected).map_err(|_| stale())?;
    if !is_file_revision(key) {
        return Err(stale());
    }
    let mut client = db.connection().await?;
    let tx = client.transaction().await.map_err(sql_error)?;
    lock(&tx, uid).await?;
    access.require().await?;
    if tx.execute("DELETE FROM tengri.published_apps WHERE workspace_uid=$1 AND app_key=$2 AND version=$3",&[&uid,&key,&version]).await.map_err(sql_error)?!=1 {
        return Err(stale());
    }
    tx.commit().await.map_err(sql_error)?;
    Ok(())
}

pub(crate) async fn remove_workspace(db: &Database, uid: &str) -> Result<(), Status> {
    let uid = workspace(uid)?;
    let mut client = db.connection().await?;
    let tx = client.transaction().await.map_err(sql_error)?;
    lock(&tx, uid).await?;
    tx.execute(
        "DELETE FROM tengri.published_apps WHERE workspace_uid=$1",
        &[&uid],
    )
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;
    Ok(())
}
