use std::time::Duration;

use http::{Method, StatusCode, header};
use tonic::Status;

use super::{
    GuestClient, GuestError, map_guest_error, proto::PreviewApps, validate_preview_path,
    validate_preview_port,
};

// Registration is scoped to a single conversation, including on an already
// running guest without the preview MCP server. A registration may also point
// to a content-addressed, self-contained HTML build. It cannot supply a URL,
// a command to execute or an arbitrary workspace path.
#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Registration {
    pub(super) port: u16,
    pub(super) snapshot: Option<String>,
    pub(super) build: Option<String>,
    #[serde(default)]
    pub(super) path: String,
}

fn registration(bytes: &[u8]) -> Option<Registration> {
    // The manifest can contain a JSON-escaped 4096-byte path.
    if bytes.len() > 4096 * 6 + 256 {
        return None;
    }
    let registration: Registration = serde_json::from_slice(bytes).ok()?;
    let port = validate_preview_port(registration.port.into()).ok()?;
    let snapshot = registration
        .snapshot
        .filter(|hash| crate::guest::is_file_revision(hash));
    let path = validate_preview_path(&registration.path).ok()?;
    if path.contains('?')
        || path.starts_with("/.tengri-previews/")
        || (!registration.path.is_empty() && registration.path != path)
    {
        return None;
    }
    let build = registration
        .build
        .filter(|hash| crate::guest::is_file_revision(hash));
    Some(Registration {
        port,
        path,
        snapshot,
        build,
    })
}

pub(super) async fn read_registration(
    guest: &GuestClient,
    id: &str,
) -> Result<Option<Registration>, Status> {
    Ok(read_manifest(guest, id).await?.map(|(app, _)| app))
}

async fn read_manifest(
    guest: &GuestClient,
    id: &str,
) -> Result<Option<(Registration, String)>, Status> {
    super::validate_codex_id(id)?;
    let file = format!("/workspace/.tengri-previews/{id}.json");
    match guest.read_file(&file).await {
        Ok(entry) => {
            let app = registration(&entry.content);
            if let Some((revision, _)) = id.split_once('-')
                && crate::guest::is_file_revision(revision)
                && (revision != entry.revision
                    || app
                        .as_ref()
                        .is_none_or(|app| id != format!("{revision}-{}", app.port)))
            {
                return Ok(None);
            }
            Ok(app.map(|app| (app, entry.revision)))
        }
        Err(GuestError::Api {
            status: StatusCode::NOT_FOUND,
            ..
        }) => Ok(None),
        Err(error) => Err(map_guest_error(error)),
    }
}

pub(crate) async fn find(
    guest: &GuestClient,
    registration_id: &str,
    include_dev_servers: bool,
) -> Result<PreviewApps, Status> {
    if !registration_id.is_empty()
        && let Some((
            Registration {
                port,
                path,
                snapshot,
                ..
            },
            revision,
        )) = read_manifest(guest, registration_id).await?
    {
        // A CLI command atomically replaces the thread pointer. Prefer the
        // same manifest's stable registration when the guest has saved it.
        let key = format!("{revision}-{port}");
        let registration_id =
            if registration_id == key || read_registration(guest, &key).await?.is_some() {
                key
            } else {
                registration_id.to_owned()
            };
        if serves_html(guest, port, &path).await? {
            return Ok(PreviewApps {
                ports: vec![port.into()],
                path,
                registration_id,
                snapshot: String::new(),
            });
        }
        if let Some(hash) = snapshot {
            match guest.stat_file(&snapshot_file(&hash)).await {
                Ok(_) => {
                    return Ok(PreviewApps {
                        ports: vec![port.into()],
                        path,
                        snapshot: hash,
                        registration_id,
                    });
                }
                Err(GuestError::Api {
                    status: StatusCode::NOT_FOUND,
                    ..
                }) => {}
                Err(error) => return Err(map_guest_error(error)),
            }
        }
    }
    // Only consult common launchers on an explicit Preview request, or after
    // a development server has started. A chat restore never probes them.
    if !include_dev_servers {
        return Ok(PreviewApps::default());
    }
    let results =
        futures::future::try_join_all([5173, 5174, 5175, 3000, 4173].map(|port| async move {
            Ok::<_, Status>(
                serves_html(guest, port, "/")
                    .await?
                    .then_some(u32::from(port)),
            )
        }))
        .await?;
    Ok(PreviewApps {
        ports: results.into_iter().flatten().collect(),
        path: "/".to_string(),
        registration_id: String::new(),
        snapshot: String::new(),
    })
}

pub(crate) fn snapshot_file(hash: &str) -> String {
    format!("/workspace/.tengri-previews/{hash}.html")
}

async fn serves_html(guest: &GuestClient, port: u16, path: &str) -> Result<bool, Status> {
    let uri = format!("/v1/preview/{port}{path}");
    let proof = guest.rpc.preview_headers(&Method::GET, &uri, &[]).await?;
    // The same signed guest transport as the gateway. No user cookies,
    // redirects, response bodies, or desktop credentials enter the app.
    let result = guest
        .http
        .get(format!("{}{uri}", guest.base_url()))
        .bearer_auth(guest.token())
        .headers(proof)
        .header(header::ACCEPT, "text/html")
        .timeout(Duration::from_secs(3))
        .send()
        .await;
    let response = match result {
        Ok(value) => value,
        Err(error) if error.is_timeout() => return Ok(false),
        Err(_) => return Err(Status::unavailable("preview discovery is unavailable")),
    };
    if response
        .headers()
        .contains_key(crate::gateway::NANOAGENT_AUTH_FAILURE_HEADER)
    {
        return Err(Status::permission_denied(
            "workspace preview is unavailable",
        ));
    }
    Ok(is_html(response.status(), response.headers()))
}

fn is_html(status: StatusCode, headers: &http::HeaderMap) -> bool {
    status == StatusCode::OK
        && !headers.contains_key(header::CONTENT_DISPOSITION)
        && headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|media| media.trim().eq_ignore_ascii_case("text/html"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registration_requires_a_non_reserved_port_and_local_path() {
        assert_eq!(
            registration(br#"{"port":5173}"#),
            Some(Registration {
                port: 5173,
                path: "/".into(),
                snapshot: None,
                build: None
            })
        );
        let hash = "e".repeat(64);
        let prepared = format!(r#"{{"port":5173,"build":"{hash}"}}"#);
        assert_eq!(
            registration(prepared.as_bytes()).unwrap().build,
            Some(hash.clone())
        );
        assert!(
            registration(br#"{"port":5173,"build":"../private"}"#)
                .unwrap()
                .build
                .is_none()
        );
        let registered = format!(r#"{{"port":5173,"snapshot":"{hash}"}}"#);
        assert_eq!(
            registration(registered.as_bytes()),
            Some(Registration {
                port: 5173,
                path: "/".into(),
                snapshot: Some(hash),
                build: None
            })
        );
        assert_eq!(
            registration(br#"{"port":5173,"snapshot":"../secret"}"#),
            Some(Registration {
                port: 5173,
                path: "/".into(),
                snapshot: None,
                build: None
            })
        );
        for port in [0, 80, 8080, 8443, 13337, 13338, 13339, 65536] {
            assert_eq!(
                registration(format!(r#"{{"port":{port}}}"#).as_bytes()),
                None
            );
        }
        assert_eq!(
            registration(br#"{"port":5173,"path":"/menu/hot"}"#),
            Some(Registration {
                port: 5173,
                path: "/menu/hot".into(),
                snapshot: None,
                build: None
            })
        );
        for input in [
            r#"{"port":5173,"path":"/api?secret"}"#,
            r#"{"port":5173,"path":"/_tengri/status"}"#,
            r#"{"port":5173,"path":"http://outside"}"#,
            r#"{"port":5173,"path":"//elsewhere/"}"#,
            r#"{"port":5173,"path":"/a/../b"}"#,
            r#"{"port":5173,"path":"/#foo"}"#,
            r#"{"port":5173,"unknown":"/api"}"#,
            r#"{"port":"3000"}"#,
            "null",
        ] {
            assert_eq!(registration(input.as_bytes()), None);
        }
        assert_eq!(
            registration(format!(r#"{{"port":5173}}{}"#, " ".repeat(25_000)).as_bytes()),
            None
        );
    }

    #[test]
    fn discovery_excludes_unavailable_pages_attachments_redirects_and_apis() {
        let mut headers = http::HeaderMap::new();
        assert!(!is_html(StatusCode::OK, &headers));
        headers.insert(
            header::CONTENT_TYPE,
            "text/HTML; charset=utf-8".parse().unwrap(),
        );
        assert!(is_html(StatusCode::OK, &headers));
        for status in [
            StatusCode::BAD_GATEWAY,
            StatusCode::NO_CONTENT,
            StatusCode::FOUND,
            StatusCode::UNAUTHORIZED,
        ] {
            assert!(!is_html(status, &headers));
        }
        headers.insert(header::CONTENT_DISPOSITION, "attachment".parse().unwrap());
        assert!(!is_html(StatusCode::OK, &headers));
        headers.remove(header::CONTENT_DISPOSITION);
        headers.insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
        assert!(!is_html(StatusCode::OK, &headers));
    }
}
