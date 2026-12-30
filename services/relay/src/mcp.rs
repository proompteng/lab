use crate::{
    connector::{
        Connector, Failure, Normalized, Output, ReconciliationOutcome, ReconciliationSpec,
    },
    credentials::{Authentication, Credentials},
    process::Profile,
    registered::{Operation, Prepared, RegisteredOperation, ResultRecoveryPolicy},
};
use platform_client::{authz::PlatformConnectionScope, relay::ConnectorOperation};
use rmcp::{
    RoleClient, ServiceExt, service::RunningService, transport::async_rw::AsyncRwTransport,
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    process::Stdio,
    time::Duration,
};
use tonic::Status;

const AGENTS_START_OPERATION: &str = "start_run";
const AGENTS_START_ACTION: &str = "agents.runs.start";
const AGENTS_READ_OPERATION: &str = "get_run";
const AGENTS_READ_ACTION: &str = "agents.runs.read";
const AGENTS_TARGET_KIND: &str = "agents.target";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reconciliation {
    AgentsStartRun { tool: String },
}

fn provider_error(error: &(dyn std::error::Error + 'static), message: &'static str) -> Status {
    // The SDK's public errors retain their typed transport error without exposing it through source().
    let transport = error
        .downcast_ref::<rmcp::service::ClientInitializeError>()
        .and_then(|error| match error {
            rmcp::service::ClientInitializeError::TransportError { error, .. } => Some(error),
            _ => None,
        })
        .or_else(|| {
            error
                .downcast_ref::<rmcp::ServiceError>()
                .and_then(|error| match error {
                    rmcp::ServiceError::TransportSend(error) => Some(error),
                    _ => None,
                })
        });
    if let Some(transport) = transport {
        use rmcp::transport::streamable_http_client::StreamableHttpError;
        match transport
            .error
            .downcast_ref::<StreamableHttpError<std::io::Error>>()
        {
            Some(StreamableHttpError::HttpStatus(http)) if http.status == 401 => {
                let mut status =
                    Status::failed_precondition("MCP provider credentials require reconnecting");
                status.metadata_mut().insert(
                    "x-relay-upstream-status",
                    "401".parse().expect("static metadata"),
                );
                return status;
            }
            Some(StreamableHttpError::HttpStatus(http)) if http.status == 403 => {
                let mut status = Status::permission_denied("MCP provider denied this operation");
                status.metadata_mut().insert(
                    "x-relay-upstream-status",
                    "403".parse().expect("static metadata"),
                );
                return status;
            }
            Some(StreamableHttpError::SessionExpired) => {
                return Status::failed_precondition(
                    "MCP provider session expired; the call was not repeated. Check its outcome before retrying",
                );
            }
            _ => {}
        }
    }
    Status::unavailable(message)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Transport {
    Stdio {
        process: Profile,
    },
    Http {
        endpoint: String,
        ca_file: Option<String>,
        authentication: Authentication,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpOperation {
    pub operation: Operation,
    pub tool: String,
    #[serde(default)]
    pub relay_context: bool,
    #[serde(default)]
    pub reconcile: Option<Reconciliation>,
}

struct RegisteredMcpOperation {
    operation: RegisteredOperation,
    tool: String,
    relay_context: bool,
    reconcile: Option<Reconciliation>,
}

pub struct Mcp {
    id: String,
    transport: Transport,
    credentials: Credentials,
    operations: BTreeMap<String, RegisteredMcpOperation>,
}

pub(crate) fn validate(transport: &Transport, operations: &[McpOperation]) -> anyhow::Result<()> {
    match transport {
        Transport::Stdio { process } => process.validate()?,
        Transport::Http {
            endpoint,
            ca_file,
            authentication,
        } => {
            let url = reqwest::Url::parse(endpoint)?;
            anyhow::ensure!(
                url.scheme() == "https"
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && ca_file
                        .as_ref()
                        .is_none_or(|path| std::path::Path::new(path).is_absolute()),
                "invalid upstream MCP endpoint"
            );
            authentication.validate()?;
        }
    }
    anyhow::ensure!(
        !operations.is_empty() && operations.len() <= 64,
        "invalid MCP operation count"
    );
    let mut names = BTreeSet::new();
    let mut tools = BTreeSet::new();
    for entry in operations {
        let operation = RegisteredOperation::new(entry.operation.clone())?;
        anyhow::ensure!(
            operation.read_only() || entry.relay_context,
            "MCP mutations require Relay invocation context"
        );
        anyhow::ensure!(
            !entry.relay_context
                || matches!(transport, Transport::Http { authentication, .. } if !matches!(authentication, Authentication::None)),
            "Relay invocation context requires authenticated HTTPS"
        );
        anyhow::ensure!(
            names.insert(operation.name().to_owned())
                && tools.insert(entry.tool.clone())
                && !entry.tool.is_empty()
                && entry.tool.len() <= 128
                && entry
                    .tool
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
            "invalid or duplicate MCP tool registration"
        );
    }
    for entry in operations {
        if let Some(Reconciliation::AgentsStartRun { tool }) = &entry.reconcile {
            anyhow::ensure!(
                entry.operation.name == AGENTS_START_OPERATION
                    && entry.operation.action == AGENTS_START_ACTION
                    && entry.operation.target.kind == AGENTS_TARGET_KIND
                    && !entry.operation.read_only
                    && entry.relay_context
                    && tool == AGENTS_READ_OPERATION
                    && matches!(
                        transport,
                        Transport::Http { authentication, .. }
                        if !matches!(authentication, Authentication::None)
                    ),
                "invalid narrow Agents start_run reconciliation registration"
            );
            let reader = operations
                .iter()
                .find(|candidate| {
                    candidate.operation.name == AGENTS_READ_OPERATION
                        && candidate.tool == *tool
                        && candidate.operation.read_only
                        && candidate.relay_context
                        && candidate.operation.action == AGENTS_READ_ACTION
                        && candidate.operation.target.kind == entry.operation.target.kind
                        && candidate.operation.target.id == entry.operation.target.id
                })
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "Agents start_run reconciliation requires a matching read-only get_run operation"
                    )
                })?;
            // Ensure the paired get_run schema accepts the exact reconciliation query shape.
            RegisteredOperation::new(reader.operation.clone())?
                .normalize(br#"{"runId":"11111111-1111-4111-8111-111111111111"}"#)
                .map_err(|_| {
                    anyhow::anyhow!("reconciliation readback tool must accept runId UUID")
                })?;
        }
    }
    Ok(())
}

pub(crate) fn classify_agents_start_run_reconciliation(
    operation_id: &str,
    expected_target_id: &str,
    output: Output,
) -> ReconciliationOutcome {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&output.bytes) else {
        return ReconciliationOutcome::Unconfirmed;
    };
    if value
        .pointer("/structuredContent/kind")
        .and_then(|v| v.as_str())
        != Some("agent-run")
        || value
            .pointer("/structuredContent/targetId")
            .and_then(|v| v.as_str())
            != Some(expected_target_id)
        || value
            .pointer("/structuredContent/run/runId")
            .and_then(|v| v.as_str())
            != Some(operation_id)
    {
        return ReconciliationOutcome::Unconfirmed;
    }
    match value
        .pointer("/structuredContent/run/status")
        .and_then(|v| v.as_str())
    {
        Some("Rejected") => ReconciliationOutcome::ConfirmedFailed {
            upstream_status: output.upstream_status,
        },
        Some(
            "Pending"
            | "Queued"
            | "Running"
            | "Accepted"
            | "Succeeded"
            | "Failed"
            | "Cancelled"
            | "NeedsReconciliation"
            | "needs_iteration"
            | "needs_human",
        ) => ReconciliationOutcome::ConfirmedSucceeded(output),
        _ => ReconciliationOutcome::Unconfirmed,
    }
}

impl Mcp {
    pub fn new(
        id: String,
        transport: Transport,
        operations: Vec<McpOperation>,
    ) -> anyhow::Result<Self> {
        validate(&transport, &operations)?;
        let credentials = Credentials::new(match &transport {
            Transport::Http { authentication, .. } => authentication.clone(),
            Transport::Stdio { .. } => Authentication::None,
        })?;
        let mut registered = BTreeMap::new();
        for entry in operations {
            let operation = RegisteredOperation::new(entry.operation)?;
            registered.insert(
                operation.name().into(),
                RegisteredMcpOperation {
                    operation,
                    tool: entry.tool,
                    relay_context: entry.relay_context,
                    reconcile: entry.reconcile,
                },
            );
        }
        Ok(Self {
            id,
            transport,
            credentials,
            operations: registered,
        })
    }

    async fn invoke(
        &self,
        service: &RunningService<RoleClient, ()>,
        prepared: &Prepared,
        invocation: Option<&crate::connector::Invocation>,
    ) -> Result<Output, Status> {
        let entry = self
            .operations
            .get(&prepared.operation)
            .ok_or_else(|| Status::internal("normalized MCP operation missing"))?;
        let operation = &entry.operation;
        let name = &entry.tool;
        let mut cursor = None;
        let mut seen = BTreeSet::new();
        let mut matched = false;
        for _ in 0..16 {
            let page = service
                .peer()
                .list_tools(cursor)
                .await
                .map_err(|error| provider_error(&error, "upstream MCP catalog unavailable"))?;
            if let Some(tool) = page.tools.iter().find(|tool| tool.name.as_ref() == name) {
                if serde_json::Value::Object(tool.input_schema.as_ref().clone())
                    != *operation.input_schema()
                    || tool.annotations.as_ref().is_some_and(|annotations| {
                        operation.read_only()
                            && (annotations.read_only_hint == Some(false)
                                || annotations.destructive_hint == Some(true))
                    })
                    || (!operation.read_only()
                        && tool.annotations.as_ref().and_then(|a| a.read_only_hint) != Some(false))
                {
                    return Err(Status::failed_precondition(
                        "MCP tool changed; review its registration before reconnecting",
                    ));
                }
                matched = true;
                break;
            }
            match page.next_cursor {
                Some(next) if seen.insert(next.clone()) => {
                    cursor = Some(
                        serde_json::from_value(serde_json::json!({"cursor":next}))
                            .map_err(|_| Status::internal("encode MCP catalog cursor"))?,
                    );
                }
                _ => break,
            }
        }
        if !matched {
            return Err(Status::failed_precondition(
                "registered MCP tool is absent from its bounded catalog",
            ));
        }
        let mut call = serde_json::json!({"name":name,"arguments":prepared.arguments});
        if entry.relay_context {
            call["_meta"] = serde_json::json!({"io.proompteng.relay": invocation.ok_or_else(|| Status::internal("authorized invocation required"))?});
        }
        let result = service
            .peer()
            .call_tool(
                serde_json::from_value(call)
                    .map_err(|_| Status::internal("encode upstream MCP call"))?,
            )
            .await
            .map_err(|error| {
                provider_error(
                    &error,
                    "upstream MCP tool response unavailable; the call was not repeated",
                )
            })?;
        if result.is_error == Some(true) {
            return Err(Status::unavailable("upstream MCP tool reported failure"));
        }
        let bytes = serde_json::to_vec(&result)
            .map_err(|_| Status::data_loss("invalid upstream MCP response"))?;
        if bytes.len() > 262_144 {
            return Err(Status::resource_exhausted(
                "MCP response exceeds its byte budget",
            ));
        }
        Ok(Output {
            bytes,
            content_type: "application/json".into(),
            upstream_status: 0,
        })
    }

    async fn run(
        &self,
        prepared: Prepared,
        bearer: Option<&str>,
        invocation: Option<&crate::connector::Invocation>,
    ) -> Result<Output, Status> {
        let mut process = None;
        let service = match &self.transport {
            Transport::Stdio { process: profile } => {
                process = Some(profile.spawn(Stdio::null()).await?);
                let child = &mut process.as_mut().expect("spawned MCP process").child;
                let transport = AsyncRwTransport::new_client(
                    child.stdout.take().expect("piped stdout"),
                    child.stdin.take().expect("piped stdin"),
                )
                .with_max_line_length(262_144);
                ().serve(transport)
                    .await
                    .map_err(|error| provider_error(&error, "upstream MCP initialization failed"))?
            }
            Transport::Http {
                endpoint, ca_file, ..
            } => {
                let client = crate::mcp_http::Client::new(ca_file.as_deref())?;
                let mut config = rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig::with_uri(endpoint.clone())
                    .max_concurrent_requests(1).max_sse_event_size(262_144).reinit_on_expired_session(false);
                config.retry_config = std::sync::Arc::new(
                    rmcp::transport::common::client_side_sse::NeverRetry::default(),
                );
                let config = if let Some(token) = self.credentials.bearer(bearer).await? {
                    config.auth_header(token)
                } else {
                    config
                };
                let transport = rmcp::transport::streamable_http_client::StreamableHttpClientTransport::with_client(client, config);
                ().serve(transport)
                    .await
                    .map_err(|error| provider_error(&error, "upstream MCP initialization failed"))?
            }
        };
        let result = self.invoke(&service, &prepared, invocation).await;
        if service.cancel().await.is_err() {
            eprintln!("upstream MCP session cleanup failed");
        }
        drop(process);
        result
    }
}

#[async_trait::async_trait]
impl Connector for Mcp {
    fn id(&self) -> &str {
        &self.id
    }
    fn provider(&self) -> Option<crate::credentials::Provider<'_>> {
        match &self.transport {
            Transport::Http { endpoint, .. } => self.credentials.provider(endpoint),
            Transport::Stdio { .. } => None,
        }
    }
    fn operations(&self, access: Option<&[PlatformConnectionScope]>) -> Vec<ConnectorOperation> {
        self.operations
            .values()
            .filter_map(|entry| entry.operation.discovery(&self.id, access))
            .collect()
    }
    fn normalize(&self, operation: &str, arguments: &[u8]) -> Result<Normalized, Status> {
        self.operations
            .get(operation)
            .ok_or_else(|| Status::not_found("MCP operation not registered"))?
            .operation
            .normalize(arguments)
    }
    async fn execute(&self, request: &Normalized, bearer: Option<&str>) -> Result<Output, Failure> {
        let prepared = serde_json::from_slice(&request.prepared_request).map_err(|_| Failure {
            status: Status::internal("invalid normalized MCP request"),
            upstream_status: 0,
        })?;
        tokio::time::timeout(
            Duration::from_secs(10),
            self.run(prepared, bearer, request.invocation.as_ref()),
        )
        .await
        .map_err(|_| Failure {
            status: Status::deadline_exceeded("upstream MCP operation timed out"),
            upstream_status: 0,
        })?
        .map_err(Failure::from)
    }
    fn result_recovery(&self, operation: &str) -> Option<ResultRecoveryPolicy> {
        self.operations
            .get(operation)
            .and_then(|entry| entry.operation.result_recovery())
    }
    fn reconciliation_spec(&self, operation: &str) -> Option<ReconciliationSpec> {
        let entry = self.operations.get(operation)?;
        let Some(Reconciliation::AgentsStartRun { tool }) = &entry.reconcile else {
            return None;
        };
        let reader = self.operations.get(tool)?;
        Some(ReconciliationSpec {
            action: reader.operation.action().to_owned(),
        })
    }
    async fn reconcile(
        &self,
        operation: &str,
        operation_id: &str,
        request: &Normalized,
        bearer: Option<&str>,
    ) -> Result<ReconciliationOutcome, Failure> {
        let Some(entry) = self.operations.get(operation) else {
            return Ok(ReconciliationOutcome::Unconfirmed);
        };
        let Some(Reconciliation::AgentsStartRun { tool }) = &entry.reconcile else {
            return Ok(ReconciliationOutcome::Unconfirmed);
        };
        let Some(reader) = self.operations.get(tool) else {
            return Ok(ReconciliationOutcome::Unconfirmed);
        };
        let query = serde_json::to_vec(&serde_json::json!({ "runId": operation_id }))
            .map_err(|_| Status::internal("encode reconciliation query"))?;
        let normalized = reader.operation.normalize(&query)?;
        let prepared: Prepared =
            serde_json::from_slice(&normalized.prepared_request).map_err(|_| Failure {
                status: Status::internal("invalid normalized reconciliation request"),
                upstream_status: 0,
            })?;
        // Read-only reconciliation never repeats the original write and keeps started on any
        // transport, timeout, or ambiguous provider response.
        match tokio::time::timeout(
            Duration::from_secs(10),
            self.run(prepared, bearer, request.invocation.as_ref()),
        )
        .await
        {
            Ok(Ok(output)) => Ok(classify_agents_start_run_reconciliation(
                operation_id,
                &entry.operation.target().id,
                output,
            )),
            Ok(Err(_)) | Err(_) => Ok(ReconciliationOutcome::Unconfirmed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mcp_output(structured: serde_json::Value) -> Output {
        Output {
            bytes: serde_json::to_vec(&json!({
                "content": [{"type": "text", "text": "Lab agents"}],
                "structuredContent": structured,
            }))
            .unwrap(),
            content_type: "application/json".into(),
            upstream_status: 0,
        }
    }

    #[test]
    fn agents_start_run_reconciliation_classifies_only_exact_bound_outcomes() {
        let op = "11111111-1111-4111-8111-111111111111";
        for status in [
            "Pending",
            "Queued",
            "Running",
            "Accepted",
            "Succeeded",
            "Failed",
            "Cancelled",
            "NeedsReconciliation",
            "needs_iteration",
            "needs_human",
        ] {
            let outcome = classify_agents_start_run_reconciliation(
                op,
                "agents/lab",
                mcp_output(json!({
                    "kind": "agent-run",
                    "targetId": "agents/lab",
                    "run": { "runId": op, "status": status },
                })),
            );
            assert!(
                matches!(outcome, ReconciliationOutcome::ConfirmedSucceeded(_)),
                "expected ConfirmedSucceeded for {status}"
            );
        }

        assert!(matches!(
            classify_agents_start_run_reconciliation(
                op,
                "agents/lab",
                mcp_output(json!({
                    "kind": "agent-run",
                    "targetId": "agents/lab",
                    "run": { "runId": op, "status": "Rejected" },
                })),
            ),
            ReconciliationOutcome::ConfirmedFailed { upstream_status: 0 }
        ));

        for ambiguous in [
            json!({"kind": "agent-run", "targetId": "agents/lab", "run": {"runId": op, "status": "Unconfirmed"}}),
            json!({"kind": "agent-run", "targetId": "agents/lab", "run": {"runId": "22222222-2222-4222-8222-222222222222", "status": "Running"}}),
            json!({"kind": "agent-run", "targetId": "agents/other", "run": {"runId": op, "status": "Running"}}),
            json!({"kind": "other", "targetId": "agents/lab", "run": {"runId": op, "status": "Running"}}),
            json!({"kind": "agent-run", "targetId": "agents/lab", "run": {"runId": op, "status": "UnknownStatus"}}),
        ] {
            assert!(matches!(
                classify_agents_start_run_reconciliation(op, "agents/lab", mcp_output(ambiguous)),
                ReconciliationOutcome::Unconfirmed
            ));
        }
    }
}
