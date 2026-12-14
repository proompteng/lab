pub(crate) mod saved;

use std::collections::HashSet;

use futures::{StreamExt, TryStreamExt, stream};
use serde::Deserialize;
use tonic::Status;

use super::{GuestClient, map_guest_error, preview_apps, proto::PreparedApp};
use crate::{
    guest::is_file_revision,
    publications::{Asset, StaticSite, media_type},
};

// Treat even a correctly hashed guest manifest as untrusted. Only read
// content-addressed files in the preview registry. Public paths never
// determine which path to open in the workspace.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    key: String,
    name: String,
    files: Vec<ManifestFile>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestFile {
    path: String,
    revision: String,
    size: u32,
}

pub(crate) struct Build {
    pub(crate) summary: PreparedApp,
    files: Vec<ManifestFile>,
}

fn invalid_build() -> Status {
    Status::failed_precondition(
        "Prepare a new static build with index.html and public assets only.",
    )
}

fn validate(bytes: &[u8], revision: String, snapshot: Option<&str>) -> Result<Build, Status> {
    if bytes.len() > 80 * 1024 {
        return Err(invalid_build());
    }
    let Manifest { key, name, files } =
        serde_json::from_slice(bytes).map_err(|_| invalid_build())?;
    if !is_file_revision(&key)
        || name.trim().is_empty()
        || name.len() > 100
        || name.chars().any(char::is_control)
        || files.len() > 128
    {
        return Err(invalid_build());
    }
    let mut paths = HashSet::new();
    let mut size_bytes = 0;
    for file in &files {
        if !paths.insert(file.path.as_str())
            || !is_file_revision(&file.revision)
            || media_type(&file.path).is_none()
            || file.size > 4 * 1024 * 1024
        {
            return Err(invalid_build());
        }
        size_bytes += file.size;
        if size_bytes > 12 * 1024 * 1024 {
            return Err(invalid_build());
        }
    }
    let entry = files
        .iter()
        .find(|file| file.path == "index.html")
        .ok_or_else(invalid_build)?;
    if entry.size == 0 || snapshot.is_some_and(|hash| files.len() != 1 || entry.revision != hash) {
        return Err(invalid_build());
    }
    Ok(Build {
        summary: PreparedApp {
            app_key: key,
            name,
            revision,
            size_bytes,
            files: files.iter().map(|f| f.path.clone()).collect(),
        },
        files,
    })
}

pub(crate) async fn prepared(
    guest: &GuestClient,
    id: &str,
    port: u16,
) -> Result<Option<Build>, Status> {
    let Some(app) = preview_apps::read_registration(guest, id)
        .await?
        .filter(|app| app.port == port)
    else {
        return Ok(None);
    };
    registered_build(guest, &app).await
}

async fn registered_build(
    guest: &GuestClient,
    app: &preview_apps::Registration,
) -> Result<Option<Build>, Status> {
    let Some(revision) = &app.build else {
        return Ok(None);
    };
    let file = guest
        .read_file(&format!(
            "/workspace/.tengri-previews/{revision}.build.json"
        ))
        .await
        .map_err(map_guest_error)?;
    // GuestClient verifies the SHA-256 of every read against its returned revision.
    if file.revision != *revision {
        return Err(invalid_build());
    }
    validate(&file.content, revision.clone(), app.snapshot.as_deref()).map(Some)
}

impl Build {
    pub(crate) async fn load(self, guest: &GuestClient) -> Result<StaticSite, Status> {
        let assets = stream::iter(self.files.into_iter().map(|file| async move {
            let entry = file.path == "index.html";
            let suffix = if entry { "html" } else { "asset" };
            let path = format!("/workspace/.tengri-previews/{}.{suffix}", file.revision);
            let data = guest.read_file(&path).await.map_err(map_guest_error)?;
            if data.revision != file.revision
                || data.content.len() != file.size as usize
                || (entry && std::str::from_utf8(&data.content).is_err())
            {
                return Err(invalid_build());
            }
            Ok(Asset {
                path: file.path,
                revision: file.revision,
                content: data.content,
            })
        }))
        .buffered(4)
        .try_collect()
        .await?;
        Ok(StaticSite {
            summary: self.summary,
            assets,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_bounded_verified_static_artifacts_can_be_published() {
        let hash = "a".repeat(64);
        let file = json!({"path":"index.html","revision":hash,"size":18});
        let input = json!({"key":hash,"name":"Beacon Bay","files":[file]});
        let check = |v: &serde_json::Value, snapshot: Option<&str>| {
            validate(&serde_json::to_vec(v).unwrap(), hash.clone(), snapshot)
        };
        assert_eq!(check(&input, Some(&hash)).unwrap().summary.size_bytes, 18);
        assert!(check(&input, Some(&"b".repeat(64))).is_err());
        for bad in [
            json!([]),
            json!([file, file]),
            json!([{"path":"a.js","revision":hash,"size":1}]),
            json!([{"path":"index.html","revision":"../../config","size":1}]),
            json!([file,{"path":".env","revision":hash,"size":1}]),
            json!([file,{"path":"app.js","revision":hash,"size":4194305}]),
        ] {
            let mut invalid = input.clone();
            invalid["files"] = bad;
            assert!(check(&invalid, None).is_err());
        }
        let mut multi = input.clone();
        let assets = multi["files"].as_array_mut().unwrap();
        for i in 0..3 {
            assets.push(json!({"path":format!("a{i}.js"),"revision":hash,"size":4194304}));
        }
        assert!(check(&multi, None).is_err());
        multi["files"].as_array_mut().unwrap().pop();
        assert!(check(&multi, None).is_ok());
        assert!(check(&multi, Some(&hash)).is_err());
    }
}
