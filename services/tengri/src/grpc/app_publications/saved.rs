//! Inventory immutable build registrations only. Thread pointers are mutable,
//! and an asset or an abandoned manifest by itself isn't a saved application.
use futures::{StreamExt, TryStreamExt, stream};
use tonic::{Code, Status};

use super::{preview_apps, registered_build};
use crate::{
    grpc::{
        map_guest_error,
        proto::{SavedApp, SavedAppPage},
        validate_preview_port,
    },
    guest::{GuestClient, GuestError, is_file_revision},
};

const PAGE_SIZE: usize = 16;
const REGISTRY: &str = "/workspace/.tengri-previews";

fn registration_id(id: &str) -> bool {
    let Some((digest, port)) = id.split_once('-') else {
        return false;
    };
    is_file_revision(digest)
        && port
            .parse()
            .ok()
            .and_then(|p| validate_preview_port(p).ok())
            .is_some_and(|n| n.to_string() == port)
}

async fn lookup(
    guest: &GuestClient,
    id: String,
    modified_at: String,
) -> Result<Option<SavedApp>, Status> {
    let Some(app) = preview_apps::read_registration(guest, &id).await? else {
        return Ok(None);
    };
    let build = match registered_build(guest, &app).await {
        Ok(Some(b)) => b.summary,
        Ok(None) => return Ok(None),
        // One stale or invalid entry must not hide the rest of the library.
        Err(status) if matches!(status.code(), Code::NotFound | Code::FailedPrecondition) => {
            return Ok(None);
        }
        Err(status) => return Err(status),
    };
    Ok(Some(SavedApp {
        build: Some(build),
        registration_id: id,
        port: app.port.into(),
        path: app.path,
        snapshot: app.snapshot.unwrap_or_default(),
        modified_at,
    }))
}

pub(crate) async fn page(guest: &GuestClient, cursor: &str) -> Result<SavedAppPage, Status> {
    if !cursor.is_empty() && !registration_id(cursor) {
        return Err(Status::invalid_argument("Invalid saved app cursor."));
    }
    let listing = match guest.list_files(REGISTRY).await {
        Ok(listing) => listing,
        Err(GuestError::Api {
            status: http::StatusCode::NOT_FOUND,
            ..
        }) => return Ok(SavedAppPage::default()),
        Err(error) => return Err(map_guest_error(error)),
    };

    let mut ids: Vec<_> = listing
        .entries
        .into_iter()
        .filter_map(|file| {
            let id = file.name.strip_suffix(".json")?;
            (!file.directory && id > cursor && registration_id(id))
                .then(|| (id.to_owned(), file.modified_at))
        })
        .collect();
    // Continue by immutable ID even if earlier versions have since been removed.
    ids.sort_unstable();
    ids.dedup_by(|left, right| left.0 == right.0);
    let mut result = SavedAppPage::default();
    if ids.len() > PAGE_SIZE {
        ids.truncate(PAGE_SIZE);
        result.next_cursor = ids[PAGE_SIZE - 1].0.clone();
    }
    let mut builds =
        stream::iter(ids.into_iter().map(|(id, time)| lookup(guest, id, time))).buffered(4);
    while let Some(entry) = builds.try_next().await? {
        if let Some(app) = entry {
            result.entries.push(app);
        } else {
            result.unavailable_count += 1;
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guest::rpc::{
        proto,
        test_server::{TestServer, TestService},
    };
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::sync::Arc;

    fn entry(name: &str) -> proto::FileEntry {
        proto::FileEntry {
            name: name.into(),
            modified_at: "2026-01-01T01:02:03Z".into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn only_resolves_hash_bound_registrations_and_counts_stale_entries() {
        let key = "e".repeat(64);
        let snapshot = "a".repeat(64);
        let build = json!({"name":"Garden","key":key,"files":[{"path":"index.html","size":100,"revision":snapshot}]}).to_string();
        let revision = format!("{:x}", Sha256::digest(&build));
        let app =
            json!({"path":"/gallery","port":5174,"build":revision,"snapshot":snapshot}).to_string();
        let digest = format!("{:x}", Sha256::digest(&app));
        let id = format!("{digest}-5174");
        let files = vec![
            entry(&format!("{id}.json")),
            entry(&format!("{digest}-5175.json")),
            entry(&format!("{revision}.build.json")),
            entry("thread.json"),
            entry(&format!("{digest}-8443.json")),
            entry(&format!("{digest}-05174.json")),
            entry(&format!("../{digest}-5174.json")),
        ];
        let server = TestServer::start(TestService {
            list_files: Some(Arc::new(move |request| {
                assert_eq!(request.get_ref().path, REGISTRY);
                Ok(proto::FileList {
                    path: REGISTRY.into(),
                    entries: files.clone(),
                })
            })),
            read_file: Some(Arc::new(move |request| {
                let path = &request.get_ref().path;
                let data = if path == &format!("{REGISTRY}/{revision}.build.json") {
                    &build
                } else if path == &format!("{REGISTRY}/{digest}-5174.json")
                    || path == &format!("{REGISTRY}/{digest}-5175.json")
                {
                    &app
                } else {
                    panic!("unexpected file read: {path}")
                };
                Ok(proto::FileContent {
                    content: data.as_bytes().to_vec(),
                    revision: format!("{:x}", Sha256::digest(data)),
                    ..Default::default()
                })
            })),
            ..Default::default()
        })
        .await;
        let result = page(&server.guest, "").await.unwrap();
        assert!(result.next_cursor.is_empty());
        assert_eq!(result.unavailable_count, 1);
        assert_eq!(result.entries.len(), 1);
        let found = &result.entries[0];
        assert_eq!(found.registration_id, id);
        assert_eq!(found.snapshot, snapshot);
        assert_eq!(found.path, "/gallery");
        assert_eq!(found.modified_at, "2026-01-01T01:02:03Z");
        assert_eq!(found.build.as_ref().unwrap().app_key, key);
        assert_eq!(found.build.as_ref().unwrap().size_bytes, 100);
    }

    #[tokio::test]
    async fn continues_past_missing_registrations_without_skipping_or_repeating() {
        let id = |i: usize| format!("{i:064x}-5173");
        let server = TestServer::start(TestService {
            list_files: Some(Arc::new(move |_| {
                Ok(proto::FileList {
                    path: REGISTRY.into(),
                    entries: (0..PAGE_SIZE + 2)
                        .rev()
                        .map(|i| entry(&format!("{}.json", id(i))))
                        .collect(),
                })
            })),
            read_file: Some(Arc::new(|_| Err(Status::not_found("removed")))),
            ..Default::default()
        })
        .await;
        let first = page(&server.guest, "").await.unwrap();
        assert_eq!(first.next_cursor, id(PAGE_SIZE - 1));
        assert_eq!(first.unavailable_count as usize, PAGE_SIZE);
        let last = page(&server.guest, &first.next_cursor).await.unwrap();
        assert!(last.next_cursor.is_empty());
        assert_eq!(last.unavailable_count, 2);
        assert_eq!(
            page(&server.guest, "../").await.unwrap_err().code(),
            Code::InvalidArgument
        );
    }

    #[tokio::test]
    async fn only_treats_an_absent_registry_as_empty() {
        for code in [Code::NotFound, Code::PermissionDenied] {
            let server = TestServer::start(TestService {
                list_files: Some(Arc::new(move |_| Err(Status::new(code, "no registry")))),
                ..Default::default()
            })
            .await;
            let result = page(&server.guest, "").await;
            if code == Code::NotFound {
                assert_eq!(result.unwrap(), SavedAppPage::default());
            } else {
                assert_eq!(result.unwrap_err().code(), code);
            }
        }
    }
}
