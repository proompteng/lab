use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message as AxumMessage, rejection::WebSocketUpgradeRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use futures::{SinkExt, StreamExt};
use kube::{Api, Client, api::ListParams};
use rand::distr::{Alphanumeric, SampleString};
use serde::Deserialize;
use tokio::net::TcpStream;
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, connect_async_tls_with_config,
    tungstenite::{
        Message as TungsteniteMessage, client::IntoClientRequest, protocol::WebSocketConfig,
    },
};
use tracing::Instrument;

use crate::{
    activity::ActivityTracker,
    crd::MicroVM,
    guest::GuestClient,
    metrics,
    tickets::{PreviewSessionRecord, TicketScope, TicketStore},
};

const MAX_PROXY_BODY: usize = 32 << 20;
const MAX_BOOTSTRAP_BODY: usize = 4 << 10;
const MAX_WEBSOCKET_FRAME: usize = 2 << 20;
const MAX_WEBSOCKET_MESSAGE: usize = 8 << 20;
const MAX_WEBSOCKET_WRITE_BUFFER: usize = 16 << 20;
const PREVIEW_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(20);
const READINESS_TIMEOUT: Duration = Duration::from_secs(2);
const PREVIEW_COOKIE: &str = "__Host-tengri_preview";
pub(crate) const NANOAGENT_AUTH_FAILURE_HEADER: &str = "x-tengri-nanoagent-auth-failure";
const PREVIEW_SESSION_LABEL_LENGTH: usize = 24;
const PREVIEW_SESSION_MARKER: &str = "{session}";
const TERMINAL_TICKET_PROTOCOL_PREFIX: &str = "tengri.ticket.";
type UpstreamWebSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

mod terminal_rpc;

const PREVIEW_BOOTSTRAP_SCRIPT: &str = include_str!("preview_bootstrap.js");
const OPEN_PREVIEW_BOOTSTRAP_SCRIPT: &str = include_str!("open_preview_bootstrap.js");
const PREVIEW_DESKTOP_ORIGIN_MARKER: &str = "__TENGRI_DESKTOP_ORIGIN_JSON__";
const PREVIEW_BRIDGE_SCRIPT_TEMPLATE: &str = include_str!("preview_bridge.js");

#[derive(Clone)]
pub struct GatewayState {
    pub client: Client,
    pub namespace: String,
    pub tickets: TicketStore,
    authorization: crate::authz::WorkspaceAuthorization,
    guest_authority: crate::guest::authorization::GuestAuthority,
    activity: ActivityTracker,
    guests: crate::guest::GuestPool,
    preview_origin: PreviewOrigin,
}

#[derive(Clone)]
pub(crate) struct PreviewOrigin {
    desktop_origin: Arc<str>,
    domain: Arc<str>,
    template: Arc<str>,
}

#[derive(Deserialize)]
struct TerminalQuery {
    #[serde(flatten)]
    terminal: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewBootstrapRequest {
    token: String,
}

impl GatewayState {
    pub(crate) fn new(
        client: Client,
        namespace: String,
        tickets: TicketStore,
        activity: ActivityTracker,
        preview_origin: PreviewOrigin,
        guests: crate::guest::GuestPool,
        guest_authority: crate::guest::authorization::GuestAuthority,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            client,
            namespace,
            tickets,
            authorization: guest_authority.authorization.clone(),
            guest_authority,
            activity,
            guests,
            preview_origin,
        })
    }

    async fn preview_access(
        &self,
        session: &PreviewSessionRecord,
        target: &str,
        scope: crate::ofz::AuditScope,
    ) -> Result<crate::authz::WorkspaceAccess, tonic::Status> {
        let mut principal = session.principal.clone();
        principal.action = crate::ofz::proto::Action::PreviewAccess;
        principal.audit_scope = scope;
        let access = self.authorization.access(
            &principal,
            &session.incarnation,
            &session.principal.context.runtime_epoch,
            target,
        )?;
        access.require().await?;
        Ok(access)
    }

    #[tracing::instrument(name = "preview.authority.watch", skip_all, fields(otel.status_code = tracing::field::Empty))]
    pub(crate) async fn wait_for_preview_revocation(
        &self,
        session: &PreviewSessionRecord,
        access: &crate::authz::WorkspaceAccess,
    ) {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            interval.tick().await;
            let valid = async {
                tokio::try_join!(
                    self.tickets.require_preview_lease(session),
                    access.require(),
                )
            };
            match tokio::time::timeout(Duration::from_secs(2), valid).await {
                Ok(Ok(_)) => {}
                result => {
                    let code = match result {
                        Ok(Err(error)) => error.code(),
                        _ => tonic::Code::DeadlineExceeded,
                    };
                    tracing::Span::current().record("otel.status_code", "ERROR");
                    tracing::warn!(?code, "preview authority recheck closed the connection");
                    return;
                }
            }
        }
    }
}

impl PreviewOrigin {
    pub(crate) fn parse(template: String, desktop_origin: String) -> anyhow::Result<Self> {
        let template = template.trim().trim_end_matches('/');
        anyhow::ensure!(
            template.matches(PREVIEW_SESSION_MARKER).count() == 1,
            "TENGRI_PREVIEW_URL_TEMPLATE must contain {PREVIEW_SESSION_MARKER} exactly once"
        );
        let sample = template.replace(PREVIEW_SESSION_MARKER, "sample");
        let sample_url = reqwest::Url::parse(&sample)?;
        let sample_host = sample_url
            .host_str()
            .ok_or_else(|| anyhow::anyhow!("TENGRI_PREVIEW_URL_TEMPLATE must contain a host"))?;
        let domain = sample_host
            .strip_prefix("tengri-sample.")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "TENGRI_PREVIEW_URL_TEMPLATE host must be tengri-{PREVIEW_SESSION_MARKER}.<domain>"
                )
            })?;
        anyhow::ensure!(
            sample_url.scheme() == "https"
                || (sample_url.scheme() == "http"
                    && (domain == "localhost" || domain.ends_with(".localhost"))),
            "TENGRI_PREVIEW_URL_TEMPLATE must use HTTPS outside localhost"
        );
        anyhow::ensure!(
            sample_url.path() == "/"
                && sample_url.query().is_none()
                && sample_url.fragment().is_none()
                && sample_url.username().is_empty()
                && sample_url.password().is_none(),
            "TENGRI_PREVIEW_URL_TEMPLATE must be an origin without credentials, path, query, or fragment"
        );

        let desktop_origin = desktop_origin.trim().trim_end_matches('/');
        let desktop_url = reqwest::Url::parse(desktop_origin)?;
        let desktop_host = desktop_url
            .host_str()
            .ok_or_else(|| anyhow::anyhow!("TENGRI_DESKTOP_ORIGIN must contain a host"))?;
        anyhow::ensure!(
            desktop_url.scheme() == "https"
                || (desktop_url.scheme() == "http"
                    && (desktop_host == "localhost" || desktop_host.ends_with(".localhost"))),
            "TENGRI_DESKTOP_ORIGIN must use HTTPS outside localhost"
        );
        anyhow::ensure!(
            desktop_url.path() == "/"
                && desktop_url.query().is_none()
                && desktop_url.fragment().is_none()
                && desktop_url.username().is_empty()
                && desktop_url.password().is_none(),
            "TENGRI_DESKTOP_ORIGIN must be an origin without credentials, path, query, or fragment"
        );

        Ok(Self {
            desktop_origin: Arc::from(desktop_origin.to_owned()),
            domain: Arc::from(domain.to_owned()),
            template: Arc::from(template.to_owned()),
        })
    }

    pub(crate) fn origin(&self, session_id: &str) -> String {
        self.template.replace(PREVIEW_SESSION_MARKER, session_id)
    }

    pub(crate) fn app_origin(&self, slug: &str) -> String {
        self.origin(slug).replacen("://tengri-", "://app-", 1)
    }

    fn publication_slug<'a>(&self, authority: &'a str) -> Option<&'a str> {
        let slug = authority.strip_prefix("app-")?.split_once('.')?.0;
        if slug.len() != 24 || !slug.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')) {
            return None;
        }
        let origin = self.app_origin(slug);
        (origin.split_once("://")?.1 == authority).then_some(slug)
    }

    fn session_id(&self, authority: &str) -> Option<String> {
        let url = reqwest::Url::parse(&format!("http://{authority}")).ok()?;
        let host = url.host_str()?;
        let label = host
            .strip_suffix(self.domain.as_ref())?
            .strip_suffix('.')?
            .strip_prefix("tengri-")?;
        (label.len() == PREVIEW_SESSION_LABEL_LENGTH
            && label
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()))
        .then(|| label.to_owned())
    }
}

pub fn control_router(state: GatewayState) -> Router {
    Router::new()
        .route("/livez", get(|| async { StatusCode::NO_CONTENT }))
        .route("/readyz", get(readiness))
        .route("/healthz", get(readiness))
        .route("/metrics", get(export_metrics))
        .route("/v1/terminal/ws", get(terminal_websocket))
        .route(
            "/v1/preview/open",
            get(open_preview_bootstrap).post(open_preview),
        )
        .route(
            "/_tengri/open-preview.js",
            get(serve_open_preview_bootstrap_script),
        )
        .with_state(state)
        .layer(axum::middleware::from_fn(
            crate::telemetry::response_trace_id,
        ))
        .layer(
            tower_http::trace::TraceLayer::new_for_http()
                .make_span_with(crate::telemetry::RequestSpan)
                .on_failure(crate::telemetry::http_failure),
        )
}

pub fn preview_router(state: GatewayState) -> Router {
    Router::new()
        .route("/_tengri/bootstrap", post(preview_bootstrap))
        .route("/_tengri/bootstrap.js", get(serve_preview_bootstrap_script))
        .route("/_tengri/bridge.js", get(serve_preview_bridge_script))
        .route("/_tengri/vscode.js", get(serve_vscode_bridge_script))
        .route("/_tengri/preview/open", get(open_preview_session_bootstrap))
        .fallback(preview_host_proxy)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            published_app,
        ))
        .with_state(state)
        .layer(axum::middleware::from_fn(
            crate::telemetry::response_trace_id,
        ))
        .layer(
            tower_http::trace::TraceLayer::new_for_http()
                .make_span_with(crate::telemetry::RequestSpan)
                .on_failure(crate::telemetry::http_failure),
        )
}

// Apply this host check before every private route, including bootstrap,
// bridge scripts and the fallback. Public hosts never reach a guest.
async fn published_app(
    State(state): State<GatewayState>,
    request: Request<Body>,
    next: axum::middleware::Next,
) -> Response<Body> {
    if let Some(authority) = request_authority(&request)
        && let Some(slug) = state.preview_origin.publication_slug(&authority)
    {
        let origin = state.preview_origin.app_origin(slug);
        return crate::publications::serve(state.tickets.database(), &origin, slug, request).await;
    }
    next.run(request).await
}

async fn readiness(State(state): State<GatewayState>) -> StatusCode {
    let agents: Api<MicroVM> = Api::namespaced(state.client.clone(), &state.namespace);
    let parameters = ListParams::default();
    let (authorization, tickets, agents) = tokio::join!(
        readiness_dependency(
            metrics::Dependency::Authorization,
            state.authorization.ready()
        ),
        readiness_dependency(metrics::Dependency::Database, state.tickets.stats()),
        readiness_dependency(metrics::Dependency::Kubernetes, agents.list(&parameters)),
    );
    match (authorization, tickets, agents) {
        (Ok(()), Ok(tickets), Ok(agents)) => {
            metrics::global().update_inventory(&agents.items, tickets);
            StatusCode::NO_CONTENT
        }
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

async fn readiness_dependency<T, E>(
    dependency: metrics::Dependency,
    check: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, ()> {
    match tokio::time::timeout(READINESS_TIMEOUT, check).await {
        Ok(Ok(value)) => Ok(value),
        failure => {
            let timed_out = failure.is_err();
            metrics::global().readiness_failed(dependency, timed_out);
            tracing::warn!(
                dependency = dependency.name(),
                timed_out,
                "readiness dependency failed"
            );
            Err(())
        }
    }
}

async fn export_metrics() -> impl IntoResponse {
    (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        metrics::global().render(),
    )
        .into_response()
}

async fn terminal_websocket(
    State(state): State<GatewayState>,
    Query(query): Query<TerminalQuery>,
    headers: HeaderMap,
    websocket: WebSocketUpgrade,
) -> impl IntoResponse {
    let Some((protocol, token)) = terminal_ticket_protocol(&headers) else {
        return (StatusCode::UNAUTHORIZED, "terminal ticket is required").into_response();
    };
    let ticket = match state.tickets.consume(&token).await {
        Ok(ticket) => ticket,
        Err(error) => return status_response(error.code(), error.message()),
    };
    let TicketScope::Terminal { terminal_id } = ticket.scope else {
        return status_response(
            tonic::Code::PermissionDenied,
            "ticket is not scoped to a terminal",
        );
    };
    let access = match state.authorization.access(
        &ticket.principal,
        &ticket.principal.context.workspace_uid,
        &ticket.principal.context.runtime_epoch,
        &terminal_id,
    ) {
        Ok(access) => access,
        Err(error) => return status_response(error.code(), error.message()),
    };
    if let Err(error) = access.require().await {
        return status_response(error.code(), error.message());
    }
    let guest = match state
        .guests
        .for_agent(
            &ticket.agent_id,
            None,
            state.guest_authority.user(access.clone()),
        )
        .await
    {
        Ok(guest) => guest,
        Err(error) => return (StatusCode::SERVICE_UNAVAILABLE, error.to_string()).into_response(),
    };
    let terminal_query = query
        .terminal
        .into_iter()
        .filter(|(name, _)| matches!(name.as_str(), "reconnect" | "since" | "cols" | "rows"))
        .collect::<Vec<_>>();
    let attachment = terminal_rpc::attachment(&terminal_id, &terminal_query);
    let rpc = guest.rpc.clone();
    let claim = rpc.claim().clone();
    let activity = state.activity;
    let bridge_access = access.clone();
    websocket
        .max_frame_size(MAX_WEBSOCKET_FRAME)
        .max_message_size(MAX_WEBSOCKET_MESSAGE)
        .max_write_buffer_size(MAX_WEBSOCKET_WRITE_BUFFER)
        .protocols([protocol])
        .on_upgrade(move |socket| async move {
            tokio::select! {
                _ = terminal_rpc::bridge(socket, rpc, attachment, activity, claim, bridge_access) => {},
                _ = access.revoked() => {},
            }
        })
        .into_response()
}

async fn open_preview(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> impl IntoResponse {
    let body = match to_bytes(request.into_body(), MAX_BOOTSTRAP_BODY).await {
        Ok(body) => body,
        Err(_) => return (StatusCode::BAD_REQUEST, "invalid preview ticket").into_response(),
    };
    let input: PreviewBootstrapRequest = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) => return (StatusCode::BAD_REQUEST, "invalid preview ticket").into_response(),
    };
    let session = match state.tickets.consume_preview(&input.token).await {
        Ok(session) => session,
        Err(error) => return status_response(error.code(), error.message()),
    };
    if let Err(error) = state
        .preview_access(&session, "", crate::ofz::AuditScope::Observation)
        .await
    {
        return status_response(error.code(), error.message());
    }
    let location = preview_launch_location(&state.preview_origin, &session.id, &session.token);
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (
                HeaderName::from_static("referrer-policy"),
                "no-referrer".to_owned(),
            ),
        ],
        serde_json::json!({"location": location}).to_string(),
    )
        .into_response()
}

async fn open_preview_bootstrap(State(state): State<GatewayState>) -> axum::response::Response {
    preview_script_document(
        &state.preview_origin.desktop_origin,
        "/_tengri/open-preview.js",
        "Tengri Preview",
    )
}

async fn serve_open_preview_bootstrap_script() -> axum::response::Response {
    script_response(OPEN_PREVIEW_BOOTSTRAP_SCRIPT)
}

fn terminal_ticket_protocol(headers: &HeaderMap) -> Option<(String, String)> {
    headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)?
        .to_str()
        .ok()?
        .split(',')
        .map(str::trim)
        .find_map(|protocol| {
            let token = protocol.strip_prefix(TERMINAL_TICKET_PROTOCOL_PREFIX)?;
            (!token.is_empty()).then(|| (protocol.to_owned(), token.to_owned()))
        })
}

async fn preview_bootstrap(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> impl IntoResponse {
    let Some(authority) = request_authority(&request) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(session_id) = state.preview_origin.session_id(&authority) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let body = match to_bytes(request.into_body(), MAX_BOOTSTRAP_BODY).await {
        Ok(body) => body,
        Err(_) => return (StatusCode::BAD_REQUEST, "invalid preview bootstrap").into_response(),
    };
    let input: PreviewBootstrapRequest = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) => return (StatusCode::BAD_REQUEST, "invalid preview bootstrap").into_response(),
    };
    let session = match state
        .tickets
        .preview_session(&session_id, &input.token)
        .await
    {
        Ok(session) => session,
        Err(error) => return status_response(error.code(), error.message()),
    };
    if let Err(error) = state
        .preview_access(&session, "", crate::ofz::AuditScope::Observation)
        .await
    {
        return status_response(error.code(), error.message());
    }
    let remaining = session
        .expires_at
        .duration_since(std::time::SystemTime::now())
        .unwrap_or_default()
        .min(Duration::from_secs(30 * 60));
    let lifetime = remaining.as_secs();
    let cookie = format!(
        "{PREVIEW_COOKIE}={}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={lifetime}",
        session.token,
    );
    (
        StatusCode::OK,
        [
            (header::SET_COOKIE, cookie),
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (
                HeaderName::from_static("referrer-policy"),
                "no-referrer".to_owned(),
            ),
        ],
        serde_json::json!({
            "leaseId": session.lease_id,
            "path": session.initial_path,
            "fragment": session.initial_fragment,
            "expiresAt": chrono::DateTime::<chrono::Utc>::from(session.expires_at).to_rfc3339(),
            "expiresInMs": remaining.as_millis(),
        })
        .to_string(),
    )
        .into_response()
}

async fn serve_preview_bootstrap_script(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> axum::response::Response {
    let Some(authority) = request_authority(&request) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if state.preview_origin.session_id(&authority).is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    script_response(
        PREVIEW_BOOTSTRAP_SCRIPT.replace(
            PREVIEW_DESKTOP_ORIGIN_MARKER,
            &serde_json::to_string(state.preview_origin.desktop_origin.as_ref())
                .expect("desktop origin JSON"),
        ),
    )
}

async fn serve_preview_bridge_script(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> axum::response::Response {
    let Some(authority) = request_authority(&request) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if state.preview_origin.session_id(&authority).is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    script_response(preview_bridge_script(&state.preview_origin.desktop_origin))
}

async fn open_preview_session_bootstrap(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> axum::response::Response {
    if request_authority(&request)
        .and_then(|authority| state.preview_origin.session_id(&authority))
        .is_none()
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    preview_bootstrap_document(&state.preview_origin.desktop_origin)
}

async fn serve_vscode_bridge_script(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> axum::response::Response {
    if request_authority(&request)
        .and_then(|authority| state.preview_origin.session_id(&authority))
        .is_none()
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    script_response(
        include_str!("vscode_bridge.js").replace(
            "__TENGRI_DESKTOP_ORIGIN__",
            &serde_json::to_string(state.preview_origin.desktop_origin.as_ref())
                .expect("desktop origin JSON"),
        ),
    )
}

fn preview_bridge_script(desktop_origin: &str) -> String {
    let desktop_origin =
        serde_json::to_string(desktop_origin).expect("string serialization cannot fail");
    PREVIEW_BRIDGE_SCRIPT_TEMPLATE.replace(PREVIEW_DESKTOP_ORIGIN_MARKER, &desktop_origin)
}

fn script_response(script: impl Into<String>) -> axum::response::Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .body(Body::from(script.into()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn preview_host_proxy(
    State(state): State<GatewayState>,
    websocket: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    request: Request<Body>,
) -> axum::response::Response {
    let Some(authority) = request_authority(&request) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(session_id) = state.preview_origin.session_id(&authority) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let websocket = websocket.ok();
    let cookie = request
        .headers()
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| cookie_value(value, PREVIEW_COOKIE))
        .unwrap_or_default();
    if cookie.is_empty() {
        if request.method() == http::Method::GET && websocket.is_none() {
            return preview_bootstrap_document(&state.preview_origin.desktop_origin);
        }
        return (
            StatusCode::UNAUTHORIZED,
            "preview session is not initialized",
        )
            .into_response();
    }
    let session = match state.tickets.preview_session(&session_id, &cookie).await {
        Ok(session) => session,
        Err(error) => return status_response(error.code(), error.message()),
    };
    let guest_uri = match reqwest::Url::parse(&format!(
        "http://nanoagent/v1/preview/{}{}{}",
        session.port,
        request.uri().path(),
        request
            .uri()
            .query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default()
    )) {
        Ok(uri) => format!(
            "{}{}",
            uri.path(),
            uri.query()
                .map(|query| format!("?{query}"))
                .unwrap_or_default()
        ),
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    let access = match state
        .preview_access(
            &session,
            &guest_uri,
            preview_request_audit_scope(request.method()),
        )
        .await
    {
        Ok(access) => access,
        Err(error) => return status_response(error.code(), error.message()),
    };
    let guest = match state
        .guests
        .for_agent(
            &session.agent_id,
            Some(&session.incarnation),
            state.guest_authority.user(access.clone()),
        )
        .await
    {
        Ok(guest) => guest,
        Err(error) => {
            return (StatusCode::SERVICE_UNAVAILABLE, error.to_string()).into_response();
        }
    };
    let path = request.uri().path();
    if let Some(name) = path.strip_prefix("/.tengri-previews/") {
        let Some(hash) = name
            .strip_suffix(".html")
            .filter(|s| crate::guest::is_file_revision(s))
        else {
            return StatusCode::NOT_FOUND.into_response();
        };
        if request.method() != Method::GET
            || websocket.is_some()
            || request.uri().query().is_some()
            || crate::grpc::validate_preview_port(session.port.into()).is_err()
        {
            return StatusCode::NOT_FOUND.into_response();
        }
        // ReadFile has its own Ofz decision. Guest RPC validates the revision
        // against the received bytes before we match it against the URL here.
        let path = crate::grpc::preview_apps::snapshot_file(hash);
        let file = match guest.read_file(&path).await {
            Ok(file) if file.revision == hash => file,
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        if let Err(error) = access.require().await {
            return status_response(error.code(), error.message());
        }
        return saved_preview(
            &file.content,
            &state.preview_origin.desktop_origin,
            &state.preview_origin.origin(&session.id),
        );
    }
    if session.port == crate::guest::EDITOR_PORT
        && path == "/_tengri/editor-bridge"
        && request.uri().query() != Some(format!("session={}", session.id).as_str())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let target = format!("{}{guest_uri}", guest.base_url());
    if let Some(websocket) = websocket {
        let websocket_target = target
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let token = guest.token().to_owned();
        let activity = state.activity.clone();
        let claim = guest.rpc.claim().clone();
        let mut admission_headers = guest.claim_headers.clone();
        let proof = match guest
            .rpc
            .preview_headers(&http::Method::GET, &guest_uri, b"")
            .await
        {
            Ok(proof) => proof,
            Err(error) => return status_response(error.code(), error.message()),
        };
        admission_headers.extend(proof);
        let (upstream, selected_protocol) = match connect_upstream_websocket(
            &websocket_target,
            &token,
            Some(request.headers()),
            guest.preview_tls.clone(),
            &admission_headers,
        )
        .await
        {
            Ok(connection) => connection,
            Err(()) => return StatusCode::BAD_GATEWAY.into_response(),
        };
        if let Err(error) = access.require().await {
            return status_response(error.code(), error.message());
        }
        let websocket = websocket
            .max_frame_size(MAX_WEBSOCKET_FRAME)
            .max_message_size(MAX_WEBSOCKET_MESSAGE)
            .max_write_buffer_size(MAX_WEBSOCKET_WRITE_BUFFER);
        let websocket = if let Some(protocol) = selected_protocol {
            websocket.protocols([protocol])
        } else {
            websocket
        };
        let connection_span = tracing::Span::current();
        let preview_path = path.to_owned();
        let session_port = session.port;
        return websocket
            .on_upgrade(move |socket| {
                async move {
                    let renewal_access = access.clone();
                    let revoked = state.wait_for_preview_revocation(&session, &access);
                    tokio::select! {
                        _ = bridge_open_websocket(
                            socket,
                            upstream,
                            activity,
                            claim,
                            Some((renewal_access, session_port, preview_path)),
                        ) => {},
                        _ = revoked => {},
                    }
                }
                .instrument(connection_span)
            })
            .into_response();
    }
    proxy_http(state, session, guest, target, request, access).await
}

fn preview_request_audit_scope(method: &http::Method) -> crate::ofz::AuditScope {
    // Passive read-only fetches (and WebSocket GET handshakes) stay observational
    // so background asset polling and lease reconnects do not silently extend
    // interactive human sessions; HTTP writes retain distinct durable audits.
    if matches!(
        *method,
        http::Method::GET | http::Method::HEAD | http::Method::OPTIONS
    ) {
        crate::ofz::AuditScope::Observation
    } else {
        crate::ofz::AuditScope::Submission
    }
}

fn preview_bootstrap_document(desktop_origin: &str) -> axum::response::Response {
    preview_script_document(desktop_origin, "/_tengri/bootstrap.js", "Tengri Preview")
}

// Saved previews never proxy assets to the local development server. Only
// the gateway bridge is external to the self-contained document.
fn saved_preview(content: &[u8], desktop: &str, origin: &str) -> axum::response::Response {
    let Some((body, _)) = inject_preview_script(content, "/_tengri/bridge.js") else {
        return StatusCode::UNPROCESSABLE_ENTITY.into_response();
    };
    let policy = format!(
        "default-src 'none'; script-src 'unsafe-inline' {origin}/_tengri/bridge.js; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors {desktop}"
    );
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, policy)
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn preview_script_document(
    desktop_origin: &str,
    script_path: &str,
    title: &str,
) -> axum::response::Response {
    let policy = format!(
        "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors {desktop_origin}"
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("Content-Security-Policy", policy)
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .body(Body::from(format!(
            "<!doctype html><meta charset=\"utf-8\"><title>{title}</title><script src=\"{script_path}\" defer></script>",
        )))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn request_authority(request: &Request<Body>) -> Option<String> {
    request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

fn preview_launch_location(
    preview_origin: &PreviewOrigin,
    session_id: &str,
    token: &str,
) -> String {
    format!(
        "{}/_tengri/preview/open#{token}",
        preview_origin.origin(session_id)
    )
}

async fn proxy_http(
    state: GatewayState,
    session: PreviewSessionRecord,
    guest: GuestClient,
    target: String,
    request: Request<Body>,
    access: crate::authz::WorkspaceAccess,
) -> axum::response::Response {
    let (parts, body) = request.into_parts();
    let request_method = parts.method.clone();
    let browser_mcp = session.port == crate::guest::BROWSER_PORT && parts.uri.path() == "/mcp";
    let editor_asset =
        session.port == crate::guest::EDITOR_PORT && is_editor_asset(parts.uri.path());
    let body = match to_bytes(body, MAX_PROXY_BODY).await {
        Ok(body) => body,
        Err(_) => {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                "preview request body is too large",
            )
                .into_response();
        }
    };
    let target_url = match reqwest::Url::parse(&target) {
        Ok(url) => url,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    let guest_uri = format!(
        "{}{}",
        target_url.path(),
        target_url
            .query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default()
    );
    let proof = match guest
        .rpc
        .preview_headers(&parts.method, &guest_uri, &body)
        .await
    {
        Ok(proof) => proof,
        Err(error) => return status_response(error.code(), error.message()),
    };
    let mut upstream = guest
        .http
        .request(parts.method, target)
        .bearer_auth(guest.token())
        .headers(proof)
        .headers(crate::telemetry::headers());
    for (name, value) in &parts.headers {
        if forward_request_header(name) || (editor_asset && name == header::ACCEPT_ENCODING) {
            if name == header::COOKIE {
                if let Ok(value) = value.to_str() {
                    let cookies = strip_cookie(value, PREVIEW_COOKIE);
                    if !cookies.is_empty() {
                        upstream = upstream.header(name, cookies);
                    }
                }
            } else {
                upstream = upstream.header(name, value);
            }
        }
    }
    if !body.is_empty() {
        upstream = upstream.body(body);
    }
    if let Err(error) = access.require().await {
        return status_response(error.code(), error.message());
    }
    let send = upstream.send();
    let upstream = if browser_mcp {
        tokio::select! {
            biased;
            _ = state.wait_for_preview_revocation(&session, &access) => {
                return (StatusCode::FORBIDDEN, "browser preview authorization ended").into_response();
            }
            result = send => result,
        }
    } else {
        send.await
    };
    let upstream = match upstream {
        Ok(response) => response,
        Err(_) => {
            return (
                StatusCode::BAD_GATEWAY,
                "preview application is unavailable",
            )
                .into_response();
        }
    };
    let status = upstream.status();
    let headers = upstream.headers().clone();
    let is_editor = session.port == crate::guest::EDITOR_PORT;
    let browser_client = session.port == crate::guest::BROWSER_PORT
        && parts.uri.path() == "/browser.js"
        && request_method == Method::GET
        && status == StatusCode::OK
        && !headers.contains_key(header::CONTENT_ENCODING)
        && headers.get(header::CONTENT_TYPE).is_some_and(|value| {
            value
                .to_str()
                .is_ok_and(|mime| mime.split(';').next() == Some("text/javascript"))
        });
    let inject_bridge = session.port != crate::guest::BROWSER_PORT
        && should_inject_preview_bridge(&request_method, status, &headers);
    if let Err(error) = access.require().await {
        return status_response(error.code(), error.message());
    }
    let tickets = state.tickets.clone();
    let body_session = session.clone();
    let upstream_body = access.guard_stream(upstream.bytes_stream().then(move |chunk| {
        let tickets = tickets.clone();
        let session = body_session.clone();
        async move {
            if browser_mcp {
                tickets.require_preview_lease(&session).await?;
            }
            chunk.map_err(|error| {
                tonic::Status::unavailable(format!("preview stream failed: {error}"))
            })
        }
    }));
    let bridge_path = if is_editor {
        "/_tengri/vscode.js"
    } else {
        "/_tengri/bridge.js"
    };
    let (body, bridge_nonce) = if inject_bridge || browser_client {
        let bytes = match to_bytes(Body::from_stream(upstream_body), MAX_PROXY_BODY).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return (
                    StatusCode::BAD_GATEWAY,
                    "preview response body could not be read",
                )
                    .into_response();
            }
        };
        if browser_client {
            let mut script = bytes.to_vec();
            script.push(b'\n');
            script.extend_from_slice(
                include_str!("browser_navigation.js")
                    .replace(
                        "__TENGRI_DESKTOP_ORIGIN_JSON__",
                        &serde_json::to_string(state.preview_origin.desktop_origin.as_ref())
                            .expect("desktop origin"),
                    )
                    .as_bytes(),
            );
            (Body::from(script), None)
        } else {
            match inject_preview_script(&bytes, bridge_path) {
                Some((bytes, nonce)) => (Body::from(bytes), Some(nonce)),
                None => (Body::from(bytes), None),
            }
        }
    } else {
        (Body::from_stream(upstream_body), None)
    };
    let preview_origin = state.preview_origin.origin(&session.id);
    let frame_ancestors = if is_editor {
        format!("'self' {}", state.preview_origin.desktop_origin)
    } else {
        state.preview_origin.desktop_origin.to_string()
    };
    let default_frame_policy = default_preview_frame_policy(&headers, &frame_ancestors);
    let mut response = Response::builder().status(status);
    for (name, value) in &headers {
        if forward_response_header(name)
            && name != header::CACHE_CONTROL
            && !((browser_client || bridge_nonce.is_some()) && stale_after_bridge_injection(name))
        {
            if name == header::SET_COOKIE {
                if let Ok(value) = value.to_str()
                    && let Some(rewritten) = rewrite_guest_cookie(value)
                    && let Ok(value) = HeaderValue::from_str(&rewritten)
                {
                    response = response.header(name, value);
                }
            } else if name == header::LOCATION {
                if let Ok(value) = value.to_str() {
                    let rewritten = rewrite_preview_location(value, session.port, &preview_origin);
                    if let Ok(value) = HeaderValue::from_str(&rewritten) {
                        response = response.header(name, value);
                    }
                }
            } else if name == HeaderName::from_static("content-security-policy") {
                if let Ok(value) = value.to_str() {
                    let rewritten = bridge_nonce.as_deref().map_or_else(
                        || rewrite_frame_ancestors(value, &frame_ancestors),
                        |nonce| {
                            rewrite_preview_content_security_policy(
                                value,
                                &frame_ancestors,
                                nonce,
                                &format!("{preview_origin}{bridge_path}"),
                            )
                        },
                    );
                    if let Ok(value) = HeaderValue::from_str(&rewritten) {
                        response = response.header(name, value);
                    }
                }
            } else {
                response = response.header(name, value);
            }
        }
    }
    if let Some(policy) = default_frame_policy {
        response = response.header(header::CONTENT_SECURITY_POLICY, policy);
    }
    response = response.header(
        header::CACHE_CONTROL,
        if editor_asset && status.is_success() && !is_html_response(&headers) {
            "private, max-age=31536000, immutable"
        } else {
            "no-store"
        },
    );
    response
        .body(body)
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

async fn connect_upstream_websocket(
    target: &str,
    token: &str,
    forwarded_headers: Option<&HeaderMap>,
    tls: Option<Arc<rustls::ClientConfig>>,
    claim_headers: &HeaderMap,
) -> Result<(UpstreamWebSocket, Option<String>), ()> {
    let mut request =
        upstream_websocket_request(target, token, forwarded_headers).map_err(|_| ())?;
    request.headers_mut().extend(claim_headers.clone());
    let requested_protocols = websocket_protocols(request.headers()).map_err(|_| ())?;
    let config = WebSocketConfig::default()
        .max_frame_size(Some(MAX_WEBSOCKET_FRAME))
        .max_message_size(Some(MAX_WEBSOCKET_MESSAGE))
        .max_write_buffer_size(MAX_WEBSOCKET_WRITE_BUFFER);
    let (upstream, response) =
        connect_async_tls_with_config(request, Some(config), false, tls.map(Connector::Rustls))
            .await
            .map_err(|_| ())?;
    let selected_protocol =
        selected_websocket_protocol(response.headers(), &requested_protocols).map_err(|_| ())?;
    Ok((upstream, selected_protocol))
}

const PREVIEW_SESSION_RENEW_INTERVAL: Duration = Duration::from_secs(30);

fn preview_websocket_message_is_human_input(
    port: u16,
    path: &str,
    message: &TungsteniteMessage,
) -> bool {
    if port == crate::guest::BROWSER_PORT && path == "/websockify" {
        let TungsteniteMessage::Binary(bytes) = message else {
            return false;
        };
        // RFB client-to-server input messages: KeyEvent (4, 8B), PointerEvent (5, 6B),
        // ClientCutText (6, >=8B), and QEMU Extended Key Event (255, submessage 0, 12B).
        // Excludes passive FramebufferUpdateRequest (3), handshake, and keepalives.
        return match bytes.first().copied() {
            Some(4) => bytes.len() == 8,
            Some(5) => bytes.len() == 6,
            Some(6) => bytes.len() >= 8,
            Some(255) => bytes.len() == 12 && bytes.get(1).copied() == Some(0),
            _ => false,
        };
    }
    if port == crate::guest::EDITOR_PORT && path == "/_tengri/editor-bridge" {
        let TungsteniteMessage::Text(text) = message else {
            return false;
        };
        return serde_json::from_str::<serde_json::Value>(text)
            .ok()
            .and_then(|value| {
                value
                    .get("type")
                    .and_then(serde_json::Value::as_str)
                    .map(|kind| matches!(kind, "open" | "close" | "activity"))
            })
            .unwrap_or(false);
    }
    false
}

fn preview_websocket_message_is_gateway_only(
    port: u16,
    path: &str,
    message: &TungsteniteMessage,
) -> bool {
    if port != crate::guest::EDITOR_PORT || path != "/_tengri/editor-bridge" {
        return false;
    }
    let TungsteniteMessage::Text(text) = message else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|value| {
            value
                .get("type")
                .and_then(serde_json::Value::as_str)
                .map(|kind| kind == "activity")
        })
        .unwrap_or(false)
}

async fn bridge_open_websocket(
    mut browser: axum::extract::ws::WebSocket,
    upstream: UpstreamWebSocket,
    activity: ActivityTracker,
    claim: crate::slot::Claim,
    session_renewal: Option<(crate::authz::WorkspaceAccess, u16, String)>,
) {
    type PendingSessionRenewal =
        std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), tonic::Status>> + Send>>;

    let (mut upstream_write, mut upstream_read) = upstream.split();
    let mut last_vm_activity = None;
    let mut last_session_renewal: Option<std::time::Instant> = None;
    let mut pending_session_renewal: Option<PendingSessionRenewal> = None;
    let mut keepalive = tokio::time::interval_at(
        tokio::time::Instant::now() + PREVIEW_KEEPALIVE_INTERVAL,
        PREVIEW_KEEPALIVE_INTERVAL,
    );
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            result = async {
                pending_session_renewal
                    .as_mut()
                    .expect("guarded by pending_session_renewal.is_some()")
                    .await
            }, if pending_session_renewal.is_some() => {
                pending_session_renewal = None;
                match result {
                    Ok(()) => last_session_renewal = Some(std::time::Instant::now()),
                    Err(error)
                        if matches!(
                            error.code(),
                            tonic::Code::Unauthenticated | tonic::Code::PermissionDenied
                        ) =>
                    {
                        break;
                    }
                    Err(_) => {}
                }
            }
            _ = keepalive.tick() => {
                if browser.send(AxumMessage::Ping(Default::default())).await.is_err()
                    || upstream_write.send(TungsteniteMessage::Ping(Default::default())).await.is_err() {
                    break;
                }
            }
            browser_message = browser.recv() => {
                let Some(Ok(message)) = browser_message else { break };
                let message = match message {
                    AxumMessage::Text(value) => TungsteniteMessage::Text(value.to_string().into()),
                    AxumMessage::Binary(value) => TungsteniteMessage::Binary(value),
                    AxumMessage::Ping(value) => TungsteniteMessage::Ping(value),
                    AxumMessage::Pong(value) => TungsteniteMessage::Pong(value),
                    AxumMessage::Close(_) => TungsteniteMessage::Close(None),
                };
                let mut gateway_only = false;
                if let Some((access, port, path)) = session_renewal.as_ref() {
                    gateway_only = preview_websocket_message_is_gateway_only(*port, path, &message);
                    if pending_session_renewal.is_none()
                        && preview_websocket_message_is_human_input(*port, path, &message)
                        && last_session_renewal
                            .is_none_or(|at| at.elapsed() >= PREVIEW_SESSION_RENEW_INTERVAL)
                    {
                        let renew_access = access.clone();
                        pending_session_renewal =
                            Some(Box::pin(async move { renew_access.renew_session().await }));
                    }
                }
                if matches!(&message, TungsteniteMessage::Text(_) | TungsteniteMessage::Binary(_))
                    && let Err(error) = activity
                        .record_stream_activity(&claim, &mut last_vm_activity)
                        .await
                    && error.code() == tonic::Code::FailedPrecondition
                {
                    break;
                }
                if gateway_only {
                    continue;
                }
                if upstream_write.send(message).await.is_err() { break; }
            }
            upstream_message = upstream_read.next() => {
                let Some(Ok(message)) = upstream_message else { break };
                let message = match message {
                    TungsteniteMessage::Text(value) => AxumMessage::Text(value.to_string().into()),
                    TungsteniteMessage::Binary(value) => AxumMessage::Binary(value),
                    TungsteniteMessage::Ping(value) => AxumMessage::Ping(value),
                    TungsteniteMessage::Pong(value) => AxumMessage::Pong(value),
                    TungsteniteMessage::Close(_) => AxumMessage::Close(None),
                    TungsteniteMessage::Frame(_) => continue,
                };
                if matches!(&message, AxumMessage::Text(_) | AxumMessage::Binary(_))
                    && let Err(error) = activity
                        .record_stream_activity(&claim, &mut last_vm_activity)
                        .await
                    && error.code() == tonic::Code::FailedPrecondition
                {
                    break;
                }
                if browser.send(message).await.is_err() { break; }
            }
        }
    }
}

fn upstream_websocket_request(
    target: &str,
    token: &str,
    forwarded_headers: Option<&HeaderMap>,
) -> Result<http::Request<()>, ()> {
    let mut request = target.into_client_request().map_err(|_| ())?;
    let authorization = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| ())?;
    request
        .headers_mut()
        .insert(header::AUTHORIZATION, authorization);
    if let Some(headers) = forwarded_headers {
        if let Some(origin) = headers.get(header::ORIGIN) {
            request.headers_mut().insert(header::ORIGIN, origin.clone());
        }
        if let Some(cookies) = headers
            .get(header::COOKIE)
            .and_then(|value| value.to_str().ok())
        {
            let cookies = strip_cookie(cookies, PREVIEW_COOKIE);
            if !cookies.is_empty() {
                request.headers_mut().insert(
                    header::COOKIE,
                    HeaderValue::from_str(&cookies).map_err(|_| ())?,
                );
            }
        }
        let protocols = websocket_protocols(headers)?;
        if !protocols.is_empty() {
            request.headers_mut().insert(
                header::SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_str(&protocols.join(", ")).map_err(|_| ())?,
            );
        }
    }
    Ok(request)
}

fn websocket_protocols(headers: &HeaderMap) -> Result<Vec<String>, ()> {
    let mut protocols = Vec::new();
    for value in headers.get_all(header::SEC_WEBSOCKET_PROTOCOL) {
        for protocol in value.to_str().map_err(|_| ())?.split(',').map(str::trim) {
            if protocol.is_empty()
                || protocol.len() > 128
                || !protocol
                    .bytes()
                    .all(|byte| byte.is_ascii_graphic() && byte != b',')
            {
                return Err(());
            }
            protocols.push(protocol.to_owned());
        }
    }
    Ok(protocols)
}

fn selected_websocket_protocol(
    headers: &HeaderMap,
    requested_protocols: &[String],
) -> Result<Option<String>, ()> {
    let Some(selected) = headers.get(header::SEC_WEBSOCKET_PROTOCOL) else {
        return Ok(None);
    };
    let selected = selected.to_str().map_err(|_| ())?.trim();
    requested_protocols
        .iter()
        .any(|protocol| protocol == selected)
        .then(|| selected.to_owned())
        .map(Some)
        .ok_or(())
}

fn status_response(code: tonic::Code, message: &str) -> axum::response::Response {
    let status = match code {
        tonic::Code::Unauthenticated => StatusCode::UNAUTHORIZED,
        tonic::Code::PermissionDenied => StatusCode::FORBIDDEN,
        tonic::Code::NotFound => StatusCode::NOT_FOUND,
        tonic::Code::ResourceExhausted => StatusCode::TOO_MANY_REQUESTS,
        tonic::Code::Unavailable | tonic::Code::DeadlineExceeded => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, message.to_owned()).into_response()
}

fn cookie_value(cookies: &str, name: &str) -> Option<String> {
    cookies.split(';').find_map(|cookie| {
        let (key, value) = cookie.trim().split_once('=')?;
        (key == name).then(|| value.to_owned())
    })
}

fn strip_cookie(cookies: &str, name: &str) -> String {
    cookies
        .split(';')
        .filter(|cookie| {
            cookie
                .trim()
                .split_once('=')
                .is_none_or(|(key, _)| key != name)
        })
        .map(str::trim)
        .collect::<Vec<_>>()
        .join("; ")
}

fn rewrite_guest_cookie(cookie: &str) -> Option<String> {
    let parts = cookie
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let cookie_name = parts.first()?.split_once('=')?.0.trim();
    if cookie_name.eq_ignore_ascii_case(PREVIEW_COOKIE) {
        return None;
    }
    Some(
        parts
            .into_iter()
            .filter(|part| !part.to_ascii_lowercase().starts_with("domain="))
            .collect::<Vec<_>>()
            .join("; "),
    )
}

fn rewrite_preview_location(location: &str, port: u16, preview_origin: &str) -> String {
    let absolute_location = location
        .strip_prefix("//")
        .map(|location| format!("http://{location}"));
    let location_to_parse = absolute_location.as_deref().unwrap_or(location);
    let Ok(upstream) = reqwest::Url::parse(location_to_parse) else {
        return location.to_owned();
    };
    let loopback = matches!(upstream.host_str(), Some("localhost" | "127.0.0.1" | "::1"));
    if !loopback || upstream.port_or_known_default() != Some(port) {
        return location.to_owned();
    }
    let Ok(mut rewritten) = reqwest::Url::parse(preview_origin) else {
        return location.to_owned();
    };
    rewritten.set_path(upstream.path());
    rewritten.set_query(upstream.query());
    rewritten.set_fragment(upstream.fragment());
    rewritten.to_string()
}

fn rewrite_frame_ancestors(policy: &str, desktop_origin: &str) -> String {
    let mut directives = policy
        .split(';')
        .map(str::trim)
        .filter(|directive| {
            !directive.is_empty()
                && !directive
                    .to_ascii_lowercase()
                    .starts_with("frame-ancestors")
        })
        .map(str::to_owned)
        .collect::<Vec<_>>();
    directives.push(format!("frame-ancestors {desktop_origin}"));
    directives.join("; ")
}

fn rewrite_preview_content_security_policy(
    policy: &str,
    desktop_origin: &str,
    nonce: &str,
    bridge_url: &str,
) -> String {
    let allow_bridge = |sources: &mut Vec<String>| {
        // CSP ignores 'unsafe-inline' once a nonce is present. Introducing
        // one into an inline-enabled policy breaks framework hydration and
        // event handlers. Preserve the policy and allow just our script URL
        // if the current origin is not already allowed.
        let has = |keyword: &str| sources.iter().any(|s| s.eq_ignore_ascii_case(keyword));
        let inline = has("'unsafe-inline'")
            && !has("'strict-dynamic'")
            && !sources.iter().any(|s| {
                let lower = s.to_ascii_lowercase();
                ["'nonce-", "'sha256-", "'sha384-", "'sha512-"]
                    .iter()
                    .any(|prefix| lower.starts_with(prefix))
            });
        if inline && has("'self'") {
            return;
        }
        let allowed = if inline {
            bridge_url.to_owned()
        } else {
            format!("'nonce-{nonce}'")
        };
        if !sources.contains(&allowed) {
            sources.push(allowed);
        }
    };
    let mut directives = policy
        .split(';')
        .map(str::trim)
        .filter(|directive| {
            !directive.is_empty()
                && !directive
                    .to_ascii_lowercase()
                    .starts_with("frame-ancestors")
        })
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let default_sources = directives.iter().find_map(|directive| {
        let mut parts = directive.split_whitespace();
        parts
            .next()
            .is_some_and(|name| name.eq_ignore_ascii_case("default-src"))
            .then(|| parts.map(str::to_owned).collect::<Vec<_>>())
    });
    let mut has_script_policy = false;
    for directive in &mut directives {
        let mut parts = directive.split_whitespace();
        let Some(name) = parts.next() else { continue };
        if !name.eq_ignore_ascii_case("script-src") && !name.eq_ignore_ascii_case("script-src-elem")
        {
            continue;
        }
        has_script_policy = true;
        let mut sources = parts
            .filter(|source| !source.eq_ignore_ascii_case("'none'"))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        allow_bridge(&mut sources);
        *directive = format!("{name} {}", sources.join(" "));
    }
    if !has_script_policy && let Some(default_sources) = default_sources {
        let mut sources = default_sources
            .into_iter()
            .filter(|source| !source.eq_ignore_ascii_case("'none'"))
            .collect::<Vec<_>>();
        allow_bridge(&mut sources);
        directives.push(format!("script-src {}", sources.join(" ")));
    }
    directives.push(format!("frame-ancestors {desktop_origin}"));
    directives.join("; ")
}

fn is_html_response(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/html"))
}

fn should_inject_preview_bridge(method: &Method, status: StatusCode, headers: &HeaderMap) -> bool {
    method != Method::HEAD
        && !status.is_informational()
        && !matches!(
            status,
            StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
        )
        && is_html_response(headers)
        && !headers.contains_key(header::CONTENT_ENCODING)
}

#[cfg(test)]
fn inject_preview_bridge(body: &[u8]) -> Option<(Vec<u8>, String)> {
    inject_preview_script(body, "/_tengri/bridge.js")
}

fn inject_preview_script(body: &[u8], script: &str) -> Option<(Vec<u8>, String)> {
    let html = std::str::from_utf8(body).ok()?;
    if script == "/_tengri/vscode.js" && !html.contains("id=\"vscode-workbench-web-configuration\"")
    {
        return None;
    }
    let nonce = Alphanumeric.sample_string(&mut rand::rng(), 32);
    let tag =
        format!("<script nonce=\"{nonce}\" src=\"{script}\" data-tengri-preview-bridge></script>");
    let lower = html.to_ascii_lowercase();
    let insertion = lower
        .find("</head>")
        .or_else(|| lower.find("</body>"))
        .unwrap_or(html.len());
    let mut injected = String::with_capacity(html.len() + tag.len());
    injected.push_str(&html[..insertion]);
    injected.push_str(&tag);
    injected.push_str(&html[insertion..]);
    Some((injected.into_bytes(), nonce))
}

fn stale_after_bridge_injection(name: &HeaderName) -> bool {
    matches!(
        name.as_str().to_ascii_lowercase().as_str(),
        "accept-ranges"
            | "content-digest"
            | "content-length"
            | "content-md5"
            | "digest"
            | "etag"
            | "last-modified"
    )
}

fn default_preview_frame_policy(headers: &HeaderMap, desktop_origin: &str) -> Option<String> {
    (!headers.contains_key(header::CONTENT_SECURITY_POLICY))
        .then(|| format!("frame-ancestors {desktop_origin}"))
}

fn is_editor_asset(path: &str) -> bool {
    let Some((revision, asset)) = path
        .strip_prefix("/stable-")
        .and_then(|path| path.split_once("/static/"))
    else {
        return false;
    };
    revision.len() == 40
        && revision.bytes().all(|byte| byte.is_ascii_hexdigit())
        && ["out/", "node_modules/", "extensions/"]
            .iter()
            .any(|prefix| asset.starts_with(prefix))
        && !asset.contains(['%', '\\'])
        && !asset
            .split('/')
            .any(|segment| segment == ".." || segment == ".")
}

fn forward_request_header(name: &HeaderName) -> bool {
    !name.as_str().starts_with("x-tengri-")
        && !matches!(
            name.as_str(),
            "authorization"
                | "accept-encoding"
                | "connection"
                | "host"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "x-forwarded-for"
                | "x-forwarded-host"
                | "x-forwarded-proto"
        )
}

fn forward_response_header(name: &HeaderName) -> bool {
    !matches!(
        name.as_str().to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | NANOAGENT_AUTH_FAILURE_HEADER
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "x-frame-options"
    )
}

#[cfg(test)]
mod editor_browser_fixture;
#[cfg(test)]
mod preview_transport_test;
#[cfg(test)]
mod publication_test;

#[cfg(test)]
mod tests {
    use super::*;
    use kube::client::Body as KubeBody;
    use tower::ServiceExt as _;

    #[test]
    fn preview_does_not_forward_caller_authority_headers() {
        for name in [
            "x-tengri-microvm-uid",
            "x-tengri-claim-epoch",
            "x-tengri-runtime-epoch",
            "x-tengri-guest-authorization",
            "x-tengri-guest-signature",
            "x-tengri-unknown-authority",
        ] {
            assert!(
                !forward_request_header(&HeaderName::from_static(name)),
                "caller header {name} is reserved for trusted authority"
            );
        }
        assert!(forward_request_header(&header::CONTENT_TYPE));
        assert!(forward_request_header(&header::IF_NONE_MATCH));
    }
    fn test_gateway_state(client: Client) -> GatewayState {
        let tickets = TicketStore::new(
            "https://tengri.proompteng.ai".to_owned(),
            Arc::new(crate::control::Database::unconnected_fixture()),
        )
        .expect("ticket store");
        GatewayState::new(
            client.clone(),
            "tengri".to_owned(),
            tickets,
            ActivityTracker::new(client.clone(), "tengri".to_owned()),
            PreviewOrigin::parse(
                "https://tengri-{session}.proompteng.ai".to_owned(),
                "https://proompteng.ai".to_owned(),
            )
            .expect("preview origin"),
            crate::guest::GuestPool::new(
                client,
                "tengri",
                crate::identity::WorkloadIdentity::Fixture(8080),
            ),
            crate::guest::authorization::GuestAuthority::fixture(),
        )
        .expect("gateway state")
    }

    pub(super) async fn shared_gateway_state(client: Client) -> GatewayState {
        let mut state = test_gateway_state(client);
        state.tickets = TicketStore::new(
            "https://tengri.proompteng.ai".into(),
            Arc::new(crate::control::Database::shared_fixture().await),
        )
        .unwrap();
        state
    }

    #[test]
    fn preview_websocket_message_classification_distinguishes_human_input_from_passive_frames() {
        let browser = crate::guest::BROWSER_PORT;
        let editor = crate::guest::EDITOR_PORT;

        // Genuine RFB human inputs renew sessions.
        assert!(preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Binary(vec![4, 1, 0, 0, 0, 0, 0, b'a'].into()),
        ));
        assert!(preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Binary(vec![5, 1, 0, 10, 0, 20].into()),
        ));
        assert!(preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Binary(vec![6, 0, 0, 0, 0, 0, 0, 1, b'x'].into()),
        ));
        assert!(preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Binary(vec![255, 0, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30].into()),
        ));

        // Passive RFB polling, handshake, keepalive, and malformed frames never renew sessions.
        assert!(!preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Binary(vec![3, 1, 0, 0, 0, 0, 4, 0, 3, 0].into()),
        ));
        assert!(!preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Binary(b"RFB 003.008\n".to_vec().into()),
        ));
        assert!(!preview_websocket_message_is_human_input(
            browser,
            "/websockify",
            &TungsteniteMessage::Ping(Default::default()),
        ));

        // Editor bridge open/close/activity renew; passive state/check polls do not.
        // Activity signals stay gateway-only and are not forwarded to the guest extension.
        let editor_open =
            TungsteniteMessage::Text(r#"{"type":"open","id":"1","path":"/workspace/a.rs"}"#.into());
        assert!(preview_websocket_message_is_human_input(
            editor,
            "/_tengri/editor-bridge",
            &editor_open,
        ));
        assert!(!preview_websocket_message_is_gateway_only(
            editor,
            "/_tengri/editor-bridge",
            &editor_open,
        ));
        assert!(preview_websocket_message_is_human_input(
            editor,
            "/_tengri/editor-bridge",
            &TungsteniteMessage::Text(r#"{"type":"close","id":"1"}"#.into()),
        ));
        let editor_activity = TungsteniteMessage::Text(r#"{"type":"activity"}"#.into());
        assert!(preview_websocket_message_is_human_input(
            editor,
            "/_tengri/editor-bridge",
            &editor_activity,
        ));
        assert!(preview_websocket_message_is_gateway_only(
            editor,
            "/_tengri/editor-bridge",
            &editor_activity,
        ));
        assert!(!preview_websocket_message_is_human_input(
            editor,
            "/_tengri/editor-bridge",
            &TungsteniteMessage::Text(r#"{"type":"state"}"#.into()),
        ));
        assert!(!preview_websocket_message_is_human_input(
            editor,
            "/_tengri/editor-bridge",
            &TungsteniteMessage::Text(r#"{"type":"check","id":"1"}"#.into()),
        ));
    }

    #[test]
    fn preview_request_audit_scope_keeps_http_writes_as_submissions() {
        for method in [http::Method::GET, http::Method::HEAD, http::Method::OPTIONS] {
            assert_eq!(
                preview_request_audit_scope(&method),
                crate::ofz::AuditScope::Observation,
                "{method}"
            );
        }
        for method in [
            http::Method::POST,
            http::Method::PUT,
            http::Method::PATCH,
            http::Method::DELETE,
        ] {
            assert_eq!(
                preview_request_audit_scope(&method),
                crate::ofz::AuditScope::Submission,
                "{method}"
            );
        }
    }

    fn preview_principal() -> crate::auth::Principal {
        crate::auth::Principal::fixture(
            &"a".repeat(64),
            "33333333-3333-4333-8333-333333333333",
            crate::ofz::proto::Action::PreviewAccess,
        )
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_preview_renewal_preserves_streams_but_not_revoked_authority() {
        for revocation in ["lease", "policy", "expiry"] {
            let (service, _handle) =
                tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
            let mut state = shared_gateway_state(Client::new(service, "tengri")).await;
            if revocation == "expiry" {
                state.tickets = state.tickets.with_preview_lifetime(3_000);
            }
            let fixture = crate::authz::tests::OfzFixture::new().await;
            state.authorization = fixture.authorization;
            let mut owner = preview_principal();
            owner.action = crate::ofz::proto::Action::BrowserControl;
            let first = state
                .tickets
                .issue_browser(&owner, "agent", "desktop-connection-01")
                .await
                .unwrap();
            let session = state.tickets.consume_preview(&first.token).await.unwrap();
            let access = state
                .preview_access(&session, "", crate::ofz::AuditScope::Observation)
                .await
                .unwrap();
            let next = state
                .tickets
                .issue_browser(&owner, "agent", "desktop-connection-01")
                .await
                .unwrap();
            state.tickets.consume_preview(&next.token).await.unwrap();
            assert!(
                state
                    .tickets
                    .preview_session(&session.id, &session.token)
                    .await
                    .is_err()
            );
            let mut watch = Box::pin(state.wait_for_preview_revocation(&session, &access));
            assert!(
                tokio::time::timeout(Duration::from_millis(1_200), &mut watch)
                    .await
                    .is_err()
            );
            if revocation == "policy" {
                fixture.mode.store(1, std::sync::atomic::Ordering::SeqCst);
            } else if revocation == "lease" {
                state
                    .tickets
                    .revoke_preview_lease(&owner, "agent", &session.id, &next.token)
                    .await
                    .unwrap();
            }
            tokio::time::timeout(Duration::from_secs(3), watch)
                .await
                .expect("revoked authority must close an established connection");
            state
                .tickets
                .revoke_preview_lease(&owner, "agent", &session.id, &next.token)
                .await
                .unwrap();
        }
    }

    pub(super) async fn router_response(router: Router, path: &str, host: &str) -> Response<Body> {
        router
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, host)
                    .body(Body::empty())
                    .expect("gateway request"),
            )
            .await
            .expect("gateway response")
    }

    #[tokio::test]
    async fn metrics_scrape_does_not_wait_for_kubernetes_or_database() {
        let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let state = test_gateway_state(Client::new(service, "tengri"));
        let response = tokio::time::timeout(
            Duration::from_millis(100),
            router_response(control_router(state), "/metrics", "tengri.proompteng.ai"),
        )
        .await
        .expect("metrics must not query unavailable dependencies");
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let text = std::str::from_utf8(&body).unwrap();
        assert!(text.contains("tengri_guest_failures_total"));
        assert!(text.contains("tengri_readiness_failures_total"));
    }

    #[tokio::test(start_paused = true)]
    async fn readiness_dependencies_keep_the_existing_deadline_and_fail_closed() {
        assert!(
            readiness_dependency(metrics::Dependency::Database, async { Ok::<_, ()>(()) })
                .await
                .is_ok()
        );
        assert!(
            readiness_dependency(metrics::Dependency::Authorization, async {
                Err::<(), _>(())
            })
            .await
            .is_err()
        );
        let started = tokio::time::Instant::now();
        assert!(
            readiness_dependency(
                metrics::Dependency::Kubernetes,
                std::future::pending::<Result<(), ()>>()
            )
            .await
            .is_err()
        );
        assert_eq!(started.elapsed(), READINESS_TIMEOUT);
    }

    #[tokio::test]
    async fn control_and_preview_listeners_do_not_share_reserved_routes() {
        let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let state = test_gateway_state(Client::new(service, "tengri"));
        let preview_host = "tengri-a1b2c3d4e5f6a1b2c3d4e5f6.proompteng.ai";

        let control_liveness = router_response(
            control_router(state.clone()),
            "/livez",
            "tengri.proompteng.ai",
        )
        .await;
        assert_eq!(control_liveness.status(), StatusCode::NO_CONTENT);

        for control_path in [
            "/livez",
            "/readyz",
            "/healthz",
            "/metrics",
            "/v1/terminal/ws",
            "/v1/preview/open",
            "/_tengri/open-preview.js",
        ] {
            let response =
                router_response(preview_router(state.clone()), control_path, preview_host).await;
            assert_eq!(response.status(), StatusCode::OK, "{control_path}");
            assert_eq!(
                response.headers().get(header::CONTENT_TYPE),
                Some(&HeaderValue::from_static("text/html; charset=utf-8")),
                "{control_path}",
            );
        }

        let control_preview_script = router_response(
            control_router(state.clone()),
            "/_tengri/bootstrap.js",
            "tengri.proompteng.ai",
        )
        .await;
        assert_eq!(control_preview_script.status(), StatusCode::NOT_FOUND);

        let preview_script = router_response(
            preview_router(state.clone()),
            "/_tengri/bootstrap.js",
            preview_host,
        )
        .await;
        assert_eq!(preview_script.status(), StatusCode::OK);
        assert_eq!(
            preview_script.headers().get(header::CONTENT_TYPE),
            Some(&HeaderValue::from_static("text/javascript; charset=utf-8"))
        );

        let preview_bridge = router_response(
            preview_router(state.clone()),
            "/_tengri/bridge.js",
            preview_host,
        )
        .await;
        assert_eq!(preview_bridge.status(), StatusCode::OK);
        let bridge_body = to_bytes(preview_bridge.into_body(), 16 * 1024)
            .await
            .expect("preview bridge body");
        let bridge = std::str::from_utf8(&bridge_body).expect("UTF-8 preview bridge");
        assert!(bridge.contains("const desktopOrigin = \"https://proompteng.ai\""));

        let bridge_on_control_host = router_response(
            preview_router(state),
            "/_tengri/bridge.js",
            "tengri.proompteng.ai",
        )
        .await;
        assert_eq!(bridge_on_control_host.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_preview_bootstrap_returns_the_fragment_for_normal_guest_navigation()
     {
        let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let state = shared_gateway_state(Client::new(service, "tengri")).await;
        let ticket = state
            .tickets
            .issue_preview(
                &preview_principal(),
                "agent",
                4321,
                "/app?mode=dev",
                "#editor",
                "app-preview-window",
            )
            .await
            .expect("preview ticket");
        let session = state
            .tickets
            .consume_preview(&ticket.token)
            .await
            .expect("preview session");
        let request = Request::builder()
            .method(Method::POST)
            .uri("/_tengri/bootstrap")
            .header(header::HOST, format!("tengri-{}.proompteng.ai", session.id))
            .body(Body::from(
                serde_json::json!({"token": session.token}).to_string(),
            ))
            .expect("preview bootstrap request");

        let response = preview_bootstrap(State(state), request)
            .await
            .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(header::CONTENT_TYPE),
            Some(&HeaderValue::from_static("application/json")),
        );
        assert!(response.headers().contains_key(header::SET_COOKIE));
        let body = to_bytes(response.into_body(), 1_024)
            .await
            .expect("preview bootstrap body");
        let mut payload =
            serde_json::from_slice::<serde_json::Value>(&body).expect("preview bootstrap JSON");
        let remaining = payload
            .as_object_mut()
            .expect("bootstrap object")
            .remove("expiresInMs")
            .expect("relative lease lifetime")
            .as_u64()
            .expect("integer lifetime");
        assert!((1..=30 * 60_000).contains(&remaining));
        assert_eq!(
            payload,
            serde_json::json!({
                "leaseId": session.lease_id,
                "path": "/app?mode=dev", "fragment": "#editor",
                "expiresAt": chrono::DateTime::<chrono::Utc>::from(session.expires_at).to_rfc3339(),
            }),
        );
    }

    async fn readiness_for_kubernetes_response(agent_response: (StatusCode, &str)) -> StatusCode {
        let (service, mut handle) =
            tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let state = shared_gateway_state(Client::new(service, "tengri")).await;
        let readiness = tokio::spawn(readiness(State(state)));
        let (request, response) = handle.next_request().await.expect("readiness request");
        assert_eq!(
            request.uri().path(),
            "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms"
        );
        response.send_response(
            Response::builder()
                .status(agent_response.0)
                .header(header::CONTENT_TYPE, "application/json")
                .body(KubeBody::from(agent_response.1.as_bytes().to_vec()))
                .unwrap(),
        );
        readiness.await.unwrap()
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_readiness_checks_dependencies_concurrently_with_one_deadline() {
        for release_authority in [true, false] {
            let (service, mut handle) =
                tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
            let mut state = shared_gateway_state(Client::new(service, "tengri")).await;
            let barrier = Arc::new(tokio::sync::Barrier::new(2));
            state.authorization =
                crate::authz::WorkspaceAuthorization::SynchronizedFixture(barrier.clone());
            let checking = tokio::spawn(readiness(State(state)));
            let (_, response) = tokio::time::timeout(READINESS_TIMEOUT, handle.next_request())
                .await
                .expect("Kubernetes check must start while Ofz is still pending")
                .unwrap();
            response.send_response(Response::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(KubeBody::from(r#"{"apiVersion":"runtime.proompteng.ai/v1alpha1","kind":"MicroVMList","metadata":{},"items":[]}"#.as_bytes().to_vec())).unwrap());
            if release_authority {
                barrier.wait().await;
            }
            let result = tokio::time::timeout(READINESS_TIMEOUT + Duration::from_secs(1), checking)
                .await
                .expect("one stalled dependency must not outlive the readiness deadline")
                .unwrap();
            assert_eq!(
                result,
                if release_authority {
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                }
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_readiness_requires_kubernetes() {
        assert_eq!(readiness_for_kubernetes_response((StatusCode::OK,
            r#"{"apiVersion":"runtime.proompteng.ai/v1alpha1","kind":"MicroVMList","metadata":{},"items":[]}"#)).await, StatusCode::NO_CONTENT);
        assert_eq!(readiness_for_kubernetes_response((StatusCode::INTERNAL_SERVER_ERROR,
            r#"{"apiVersion":"v1","kind":"Status","status":"Failure","message":"unavailable","reason":"InternalError","code":500}"#)).await, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn readiness_fails_closed_when_shared_state_is_unavailable() {
        let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        assert_eq!(
            readiness(State(test_gateway_state(Client::new(service, "tengri")))).await,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_readiness_and_preview_fail_closed_when_ofz_is_unavailable() {
        let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let fixture = crate::authz::tests::OfzFixture::new().await;
        let mut state = shared_gateway_state(Client::new(service, "tengri")).await;
        state.authorization = fixture.authorization.clone();
        fixture.mode.store(4, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            readiness(State(state.clone())).await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        for (mode, expected) in [
            (1, StatusCode::FORBIDDEN),
            (4, StatusCode::SERVICE_UNAVAILABLE),
        ] {
            fixture
                .mode
                .store(mode, std::sync::atomic::Ordering::SeqCst);
            let ticket = state
                .tickets
                .issue_preview(
                    &preview_principal(),
                    "agent-fixture",
                    3000,
                    "/",
                    "",
                    "app-preview-window",
                )
                .await
                .unwrap();
            let session = state.tickets.consume_preview(&ticket.token).await.unwrap();
            let response = preview_router(state.clone())
                .oneshot(
                    Request::builder()
                        .method(http::Method::POST)
                        .uri("/_tengri/bootstrap")
                        .header(header::HOST, format!("tengri-{}.proompteng.ai", session.id))
                        .body(Body::from(
                            serde_json::json!({"token": session.token}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            let status = response.status();
            let body = to_bytes(response.into_body(), MAX_BOOTSTRAP_BODY)
                .await
                .unwrap();
            assert_eq!(status, expected, "{}", String::from_utf8_lossy(&body));
        }
    }

    #[tokio::test]
    async fn editor_launch_bootstraps_over_an_expired_cookie_without_serving_guest_content() {
        let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let state = test_gateway_state(Client::new(service, "tengri"));
        let response = preview_router(state)
            .oneshot(
                Request::builder()
                    .uri("/_tengri/preview/open")
                    .header(
                        header::HOST,
                        format!("tengri-{}.proompteng.ai", "a".repeat(24)),
                    )
                    .header(header::COOKIE, format!("{PREVIEW_COOKIE}=expired-cookie"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = to_bytes(response.into_body(), MAX_BOOTSTRAP_BODY)
            .await
            .unwrap();
        assert!(
            String::from_utf8(body.to_vec())
                .unwrap()
                .contains("/_tengri/bootstrap.js")
        );
    }

    #[test]
    fn caches_only_versioned_workbench_assets_and_leaves_webviews_unmodified() {
        let asset = format!(
            "/stable-{}/static/out/vs/code/browser/workbench/workbench.js",
            "a".repeat(40)
        );
        assert!(is_editor_asset(&asset));
        for path in [
            "/vscode-remote-resource?path=/workspace/private.ts",
            "/stable-no/static/out/main.js",
            "/static/out/main.js",
            &asset.replace("out/vs", "out/../vs"),
            &asset.replace("out/vs", "out/%2e%2e/vs"),
        ] {
            assert!(!is_editor_asset(path), "cached {path}");
        }
        assert!(
            inject_preview_script(
                b"<html><head></head><body>Markdown webview</body></html>",
                "/_tengri/vscode.js"
            )
            .is_none()
        );
        let (injected, _) = inject_preview_script(
            b"<html><head><meta id=\"vscode-workbench-web-configuration\"></head></html>",
            "/_tengri/vscode.js",
        )
        .unwrap();
        assert!(
            String::from_utf8(injected)
                .unwrap()
                .contains("src=\"/_tengri/vscode.js\"")
        );
        let policy = rewrite_frame_ancestors(
            "default-src 'self'; frame-ancestors 'none'",
            "'self' https://desktop.example",
        );
        assert!(policy.contains("frame-ancestors 'self' https://desktop.example"));
    }

    #[test]
    fn preview_cookie_is_not_forwarded_to_guest_app() {
        let cookies = format!("theme=dark; {PREVIEW_COOKIE}=secret; app=value");
        assert_eq!(
            strip_cookie(&cookies, PREVIEW_COOKIE),
            "theme=dark; app=value"
        );
    }

    #[test]
    fn terminal_ticket_uses_websocket_protocol_instead_of_request_target() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("other, tengri.ticket.nonce.signature"),
        );
        assert_eq!(
            terminal_ticket_protocol(&headers),
            Some((
                "tengri.ticket.nonce.signature".to_owned(),
                "nonce.signature".to_owned(),
            ))
        );
    }

    #[test]
    fn guest_websocket_request_contains_a_complete_client_handshake() {
        let request =
            upstream_websocket_request("ws://127.0.0.1:8080/terminal", "guest-token", None)
                .expect("websocket request");

        assert_eq!(
            request.headers().get(header::HOST).unwrap(),
            "127.0.0.1:8080"
        );
        assert_eq!(request.headers().get(header::UPGRADE).unwrap(), "websocket");
        assert_eq!(
            request.headers().get(header::CONNECTION).unwrap(),
            "Upgrade"
        );
        assert_eq!(
            request
                .headers()
                .get(header::SEC_WEBSOCKET_VERSION)
                .unwrap(),
            "13"
        );
        assert!(request.headers().contains_key(header::SEC_WEBSOCKET_KEY));
        assert_eq!(
            request.headers().get(header::AUTHORIZATION).unwrap(),
            "Bearer guest-token"
        );
    }

    #[test]
    fn preview_websocket_preserves_sanitized_application_handshake_headers() {
        let mut browser_headers = HeaderMap::new();
        browser_headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://tengri-session.proompteng.ai"),
        );
        browser_headers.insert(
            header::COOKIE,
            HeaderValue::from_static("app=session; __Host-tengri_preview=secret"),
        );
        browser_headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("vite-hmr, app-v1"),
        );

        let request = upstream_websocket_request(
            "ws://127.0.0.1:8080/v1/preview/3000/ws",
            "guest-token",
            Some(&browser_headers),
        )
        .expect("websocket request");

        assert_eq!(
            request.headers().get(header::ORIGIN).unwrap(),
            "https://tengri-session.proompteng.ai"
        );
        assert_eq!(
            request.headers().get(header::COOKIE).unwrap(),
            "app=session"
        );
        assert_eq!(
            request
                .headers()
                .get(header::SEC_WEBSOCKET_PROTOCOL)
                .unwrap(),
            "vite-hmr, app-v1"
        );
        assert_eq!(
            request.headers().get(header::AUTHORIZATION).unwrap(),
            "Bearer guest-token"
        );

        let mut response_headers = HeaderMap::new();
        response_headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("app-v1"),
        );
        assert_eq!(
            selected_websocket_protocol(
                &response_headers,
                &["vite-hmr".to_owned(), "app-v1".to_owned()],
            ),
            Ok(Some("app-v1".to_owned()))
        );
        assert!(selected_websocket_protocol(&response_headers, &["other".to_owned()]).is_err());
    }

    #[test]
    fn guest_cookie_is_host_only_and_cannot_replace_preview_session() {
        assert_eq!(
            rewrite_guest_cookie("session=abc; Domain=.proompteng.ai; Path=/app; HttpOnly"),
            Some("session=abc; Path=/app; HttpOnly".to_owned())
        );
        assert_eq!(
            rewrite_guest_cookie(&format!("{PREVIEW_COOKIE}=attacker; Path=/")),
            None
        );
    }

    #[test]
    fn preview_origins_preserve_root_relative_assets_and_hide_tokens_in_fragments() {
        let origin = PreviewOrigin::parse(
            "https://tengri-{session}.proompteng.ai".to_owned(),
            "https://proompteng.ai".to_owned(),
        )
        .expect("preview origin");
        let session_id = "a1b2c3d4e5f6a1b2c3d4e5f6";
        assert_eq!(
            origin.session_id(&format!("tengri-{session_id}.proompteng.ai:443")),
            Some(session_id.to_owned())
        );
        let launch = preview_launch_location(&origin, session_id, "secret.ticket");
        let parsed = reqwest::Url::parse(&launch).expect("launch URL");
        assert_eq!(
            parsed.origin().ascii_serialization(),
            origin.origin(session_id)
        );
        assert_eq!(parsed.path(), "/_tengri/preview/open");
        assert_eq!(parsed.query(), None);
        assert_eq!(parsed.fragment(), Some("secret.ticket"));
    }

    #[test]
    fn preview_rewrites_loopback_redirects_and_frame_ancestors() {
        assert_eq!(
            rewrite_preview_location(
                "http://localhost:3000/dashboard?mode=dev#ready",
                3000,
                "https://tengri-session.proompteng.ai",
            ),
            "https://tengri-session.proompteng.ai/dashboard?mode=dev#ready"
        );
        assert_eq!(
            rewrite_preview_location(
                "//127.0.0.1:3000/assets",
                3000,
                "https://tengri-session.proompteng.ai",
            ),
            "https://tengri-session.proompteng.ai/assets"
        );
        assert_eq!(
            rewrite_frame_ancestors(
                "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
                "https://proompteng.ai",
            ),
            "default-src 'self'; script-src 'self'; frame-ancestors https://proompteng.ai"
        );
    }

    #[test]
    fn preview_bridge_is_injected_with_a_nonce_and_relay_contract() {
        let (body, nonce) = inject_preview_bridge(
            b"<!doctype html><html><head><title>App</title></head><body></body></html>",
        )
        .expect("inject preview bridge");
        let html = String::from_utf8(body).expect("UTF-8 HTML");
        assert!(html.contains(&format!("nonce=\"{nonce}\"")));
        assert!(html.contains("src=\"/_tengri/bridge.js\""));
        assert!(
            html.find("/_tengri/bridge.js").expect("bridge script")
                < html.find("</head>").expect("head close")
        );
        let bridge = preview_bridge_script("https://proompteng.ai");
        assert!(bridge.contains("tengri-preview-v1"));
        assert!(bridge.contains("pushState"));
        assert!(bridge.contains("stopImmediatePropagation"));
        assert!(bridge.contains("postMessage({ channel, sessionId, ...message }, desktopOrigin)"));
        assert!(!bridge.contains("postMessage({ channel, sessionId, ...message }, '*')"));
        assert!(!bridge.contains("restore-fragment"));
        assert!(!bridge.contains(PREVIEW_DESKTOP_ORIGIN_MARKER));
    }

    #[tokio::test]
    async fn saved_previews_keep_the_bridge_but_require_a_self_contained_document() {
        let response = saved_preview(
            b"<!doctype html><html><head></head><body><script>render()</script></body></html>",
            "https://desktop.example",
            "https://app.example",
        );
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap();
        assert!(policy.contains("frame-ancestors https://desktop.example"));
        assert!(policy.contains("default-src 'none'"));
        assert!(policy.contains("https://app.example/_tengri/bridge.js"));
        assert!(!policy.contains("'self'"));
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert!(
            std::str::from_utf8(&bytes)
                .unwrap()
                .contains("data-tengri-preview-bridge")
        );
        assert_eq!(
            saved_preview(&[255], "https://desktop.example", "https://app.example").status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }

    #[test]
    fn preview_bridge_preserves_inline_bootstrap_without_loosening_restricted_policies() {
        let bridge = "https://preview.example/_tengri/bridge.js";
        let rewrite = |policy: &str| {
            rewrite_preview_content_security_policy(
                policy,
                "https://desktop.example",
                "abc",
                bridge,
            )
        };
        assert_eq!(
            rewrite("script-src 'self' 'unsafe-inline'; frame-ancestors 'none'"),
            "script-src 'self' 'unsafe-inline'; frame-ancestors https://desktop.example"
        );
        assert_eq!(
            rewrite("default-src 'unsafe-inline'"),
            "default-src 'unsafe-inline'; script-src 'unsafe-inline' https://preview.example/_tengri/bridge.js; frame-ancestors https://desktop.example"
        );
        for source in ["'nonce-existing'", "'sha256-Zm9v'", "'strict-dynamic'"] {
            assert_eq!(
                rewrite(&format!("script-src-elem 'unsafe-inline' {source}")),
                format!(
                    "script-src-elem 'unsafe-inline' {source} 'nonce-abc'; frame-ancestors https://desktop.example"
                )
            );
        }
    }

    #[test]
    fn preview_bridge_nonce_preserves_script_policy_and_frame_isolation() {
        assert_eq!(
            rewrite_preview_content_security_policy(
                "default-src 'none'; script-src 'none'; script-src-elem https://cdn.example; frame-ancestors 'none'",
                "https://proompteng.ai",
                "nonce123",
                "https://preview.example/_tengri/bridge.js",
            ),
            "default-src 'none'; script-src 'nonce-nonce123'; script-src-elem https://cdn.example 'nonce-nonce123'; frame-ancestors https://proompteng.ai",
        );
        assert_eq!(
            rewrite_preview_content_security_policy(
                "default-src 'self'",
                "https://proompteng.ai",
                "nonce456",
                "https://preview.example/_tengri/bridge.js",
            ),
            "default-src 'self'; script-src 'self' 'nonce-nonce456'; frame-ancestors https://proompteng.ai",
        );
        assert!(!forward_request_header(&header::ACCEPT_ENCODING));
        assert!(stale_after_bridge_injection(&header::CONTENT_LENGTH));
    }

    #[test]
    fn preview_bridge_is_not_injected_into_responses_that_cannot_carry_a_body() {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html"));
        assert!(should_inject_preview_bridge(
            &Method::GET,
            StatusCode::OK,
            &headers
        ));
        assert!(!should_inject_preview_bridge(
            &Method::HEAD,
            StatusCode::OK,
            &headers
        ));
        for status in [
            StatusCode::CONTINUE,
            StatusCode::NO_CONTENT,
            StatusCode::RESET_CONTENT,
            StatusCode::NOT_MODIFIED,
        ] {
            assert!(!should_inject_preview_bridge(
                &Method::GET,
                status,
                &headers
            ));
        }
    }

    #[test]
    fn preview_frame_policy_is_safe_when_guest_has_no_policy() {
        let mut headers = HeaderMap::new();
        assert_eq!(
            default_preview_frame_policy(&headers, "https://proompteng.ai"),
            Some("frame-ancestors https://proompteng.ai".to_owned()),
        );
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'self'"),
        );
        assert_eq!(
            default_preview_frame_policy(&headers, "https://proompteng.ai"),
            None,
        );
    }
}
