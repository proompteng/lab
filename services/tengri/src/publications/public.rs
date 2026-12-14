use axum::{
    body::Body,
    http::{Method, Request, Response, StatusCode, header},
    response::IntoResponse,
};
use sha2::{Digest, Sha256};
use tonic::Status;

use crate::control::{Database, sql_error};

// Keep the same positive list as the guest packager. No content type or
// header from the local HTTP server or guest manifest is ever forwarded.
pub(crate) fn media_type(path: &str) -> Option<&'static str> {
    if path.is_empty()
        || path.len() > 320
        || path.split('/').count() > 12
        || matches!(path.split('/').next()?, "api" | "_tengri" | "v1")
        || !path.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with(['.', '+'])
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_@.~+-".contains(&b))
        })
    {
        return None;
    }
    let name = path.rsplit('/').next()?.to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "package.json"
            | "package-lock.json"
            | "tsconfig.json"
            | "credentials.json"
            | "secrets.json"
    ) {
        return None;
    }
    Some(match name.rsplit_once('.')?.1 {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "glb" => "model/gltf-binary",
        "gltf" => "model/gltf+json",
        "bin" => "application/octet-stream",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => return None,
    })
}

fn requested_path(request: &Request<Body>) -> Option<&str> {
    let path = request.uri().path().strip_prefix('/')?;
    if path.is_empty() {
        return Some("index.html");
    }
    if media_type(path).is_some() {
        return Some(path);
    }
    // Client-side routes may use index.html, but a missing file, private
    // endpoint or malformed path must never be mistaken for an app page.
    let route = path.strip_suffix('/').unwrap_or(path);
    if !route.contains('.')
        && media_type(&format!("{route}/index.html")).is_some()
        && request
            .headers()
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.split(',').any(|t| t.trim() == "text/html"))
    {
        return Some("index.html");
    }
    None
}

fn security_policy(origin: &str) -> String {
    // The CSP sandbox makes public HTML an opaque origin. An explicit
    // origin and anonymous CORS let local modules and fonts keep working.
    format!(
        "sandbox allow-scripts; default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'unsafe-inline' {origin}; style-src 'unsafe-inline' {origin}; img-src {origin} data: blob:; font-src {origin} data:; media-src {origin} data: blob:; connect-src {origin}; manifest-src {origin}"
    )
}

async fn read_site(
    db: &Database,
    origin: &str,
    slug: &str,
    req: Request<Body>,
) -> Result<Response<Body>, Status> {
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return Ok((
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, HEAD")],
        )
            .into_response());
    }
    let Some(path) = requested_path(&req) else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    let Some(media) = media_type(path) else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    let head = req.method() == Method::HEAD;
    let path = path.to_owned();
    drop(req);
    let client = db.connection().await?;
    let Some(row) = client
        .query_opt(
            "SELECT revision,content FROM tengri.published_files WHERE slug=$1 AND path=$2",
            &[&slug, &path],
        )
        .await
        .map_err(sql_error)?
    else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    let content: &[u8] = row.get("content");
    if format!("{:x}", Sha256::digest(content)) != row.get::<_, &str>("revision") {
        return Err(Status::data_loss("published asset checksum mismatch"));
    }
    Response::builder()
        .header(header::CONTENT_TYPE, media)
        .header(header::CONTENT_LENGTH, content.len())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CONTENT_SECURITY_POLICY, security_policy(origin))
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header("cross-origin-opener-policy", "same-origin")
        .header(
            "permissions-policy",
            "camera=(), microphone=(), geolocation=(), payment=()",
        )
        .body(if head {
            Body::empty()
        } else {
            Body::from(content.to_vec())
        })
        .map_err(|_| Status::internal("invalid published response"))
}

pub(crate) async fn serve(
    db: &Database,
    origin: &str,
    slug: &str,
    request: Request<Body>,
) -> Response<Body> {
    let mut response = match read_site(db, origin, slug, request).await {
        Ok(response) => response,
        Err(err) => {
            tracing::warn!(code=?err.code(),"published site unavailable");
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_paths_are_not_workspace_routes_or_arbitrary_files() {
        for path in [
            "api/settings",
            "v1/preview/open",
            "_tengri/bridge.js",
            ".env",
            "assets/a.js.map",
            "secrets.json",
            ".git/config",
            "src/../index.html",
            "a\\b.js",
            "a//b.js",
            "a%2fb.js",
            "https://somewhere/a.css",
            "node_modules/.x/foo.png",
        ] {
            let request = Request::builder()
                .uri(format!("/{path}"))
                .header(header::ACCEPT, "text/html")
                .body(Body::empty())
                .unwrap();
            assert_eq!(requested_path(&request), None, "{path}");
        }
        for (path, result) in [
            ("/", "index.html"),
            ("/settings/page", "index.html"),
            ("/assets/a-A8.mjs", "assets/a-A8.mjs"),
            ("/fonts/text.woff2", "fonts/text.woff2"),
        ] {
            let request = Request::builder()
                .uri(path)
                .header(header::ACCEPT, "text/html,application/json")
                .body(Body::empty())
                .unwrap();
            assert_eq!(requested_path(&request), Some(result));
        }
        assert_eq!(
            requested_path(
                &Request::builder()
                    .uri("/missing")
                    .body(Body::empty())
                    .unwrap()
            ),
            None
        );
    }
}
