use std::time::Duration;

use http::{Method, StatusCode, header};
use tonic::Status;

use super::{GuestClient, GuestError, map_guest_error, validate_preview_port};

// Registration is scoped to a single conversation, including on an already
// running guest without the preview MCP server. A registration may also point
// to a content-addressed, self-contained HTML build. It cannot supply a URL,
// a command to execute or an arbitrary workspace path.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    port: u32,
    snapshot: Option<String>,
}

fn registration(bytes: &[u8]) -> Option<(u16, Option<String>)> {
    if bytes.len() > 256 {
        return None;
    }
    let registration: Registration = serde_json::from_slice(bytes).ok()?;
    let port = validate_preview_port(registration.port).ok()?;
    let snapshot = registration
        .snapshot
        .filter(|hash| crate::guest::is_file_revision(hash));
    Some((port, snapshot))
}

pub(super) async fn find(
    guest: &GuestClient,
    registration_id: &str,
    include_dev_servers: bool,
) -> Result<(Vec<u32>, String), Status> {
    if !registration_id.is_empty() {
        let file = format!("/workspace/.tengri-previews/{registration_id}.json");
        let registration = match guest.read_file(&file).await {
            Ok(entry) => registration(&entry.content),
            Err(GuestError::Api {
                status: StatusCode::NOT_FOUND,
                ..
            }) => None,
            Err(error) => return Err(map_guest_error(error)),
        };
        if let Some((port, snapshot)) = registration {
            if serves_html(guest, port).await? {
                return Ok((vec![port.into()], String::new()));
            }
            if let Some(hash) = snapshot {
                match guest.stat_file(&snapshot_file(&hash)).await {
                    Ok(_) => return Ok((vec![port.into()], hash)),
                    Err(GuestError::Api {
                        status: StatusCode::NOT_FOUND,
                        ..
                    }) => {}
                    Err(error) => return Err(map_guest_error(error)),
                }
            }
        }
    }
    // Only consult common launchers on an explicit Preview request, or after
    // a development server has started. A chat restore never probes them.
    if !include_dev_servers {
        return Ok((vec![], String::new()));
    }
    let results = futures::future::try_join_all([5173, 3000, 4173].map(|port| async move {
        Ok::<_, Status>(serves_html(guest, port).await?.then_some(u32::from(port)))
    }))
    .await?;
    Ok((results.into_iter().flatten().collect(), String::new()))
}

pub(crate) fn snapshot_file(hash: &str) -> String {
    format!("/workspace/.tengri-previews/{hash}.html")
}

async fn serves_html(guest: &GuestClient, port: u16) -> Result<bool, Status> {
    let uri = format!("/v1/preview/{port}/");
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
    fn registration_is_only_a_non_reserved_port() {
        assert_eq!(registration(br#"{"port":5173}"#), Some((5173, None)));
        let hash = "e".repeat(64);
        let registered = format!(r#"{{"port":5173,"snapshot":"{hash}"}}"#);
        assert_eq!(
            registration(registered.as_bytes()),
            Some((5173, Some(hash)))
        );
        assert_eq!(
            registration(br#"{"port":5173,"snapshot":"../secret"}"#),
            Some((5173, None))
        );
        for port in [0, 80, 8080, 8443, 13337, 13338, 13339, 65536] {
            assert_eq!(
                registration(format!(r#"{{"port":{port}}}"#).as_bytes()),
                None
            );
        }
        for input in [
            r#"{"port":5173,"path":"/api"}"#,
            r#"{"port":"3000"}"#,
            "null",
        ] {
            assert_eq!(registration(input.as_bytes()), None);
        }
        assert_eq!(
            registration(format!(r#"{{"port":5173}}{}"#, " ".repeat(300)).as_bytes()),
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
