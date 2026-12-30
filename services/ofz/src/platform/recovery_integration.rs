use std::{
    collections::BTreeMap,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use platform_client::{
    ExecutionLookup, ExecutionPayload, ExecutionResultLookup, ExecutionResultRecovery,
    RecoveredExecution, ReplayIdentity, WriterFence, authz as sdk, canonical_input_digest_hex,
    is_valid_result_reference, logical_operation_id, recover_execution,
    recover_execution_with_subject, relay as wire,
};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tonic::{Code, Request};
use uuid::Uuid;

use super::{
    executions,
    mutations::{self, Command},
    result_store::ResultStore,
};
use crate::{
    control_integration::acknowledge_fixture_archive,
    native::{Native, Relationship, Update},
    policy, proto as p,
    store::Database,
};

const ADMIN: &str = "spiffe://proompteng.ai/ns/proompteng/sa/platform-admin";
const RELAY: &str = "spiffe://proompteng.ai/ns/relay/sa/relay";
const FIXTURE_FIRST: &str = "spiffe://proompteng.ai/ns/fixture/sa/first";
const FIXTURE_SECOND: &str = "spiffe://proompteng.ai/ns/fixture/sa/second";
const AGENTS_TARGET_ID: &str = "agents/lab";
const SENTINEL: &str = "PRIVATE_RECOVERY_BODY_SENTINEL_7f3c9a";
const AGENTS_TOKEN: &str = "isolated-agents-relay-token";

#[derive(Clone, Copy)]
enum AgentsMode {
    Normal,
    DropAfterAccept,
    DropAfterReject,
    DropUnconfirmed,
}

struct AgentsFixture {
    mode: Mutex<AgentsMode>,
    start_calls: AtomicUsize,
    get_calls: AtomicUsize,
    runs: Mutex<BTreeMap<String, &'static str>>,
}

impl AgentsFixture {
    fn set_mode(&self, mode: AgentsMode) {
        *self.mode.lock().unwrap() = mode;
    }

    fn starts(&self) -> usize {
        self.start_calls.load(Ordering::SeqCst)
    }

    fn gets(&self) -> usize {
        self.get_calls.load(Ordering::SeqCst)
    }
}

fn start_run_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["agentName", "prompt"],
        "properties": {
            "agentName": { "type": "string" },
            "prompt": { "type": "string" }
        }
    })
}

fn get_run_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["runId"],
        "properties": {
            "runId": { "type": "string" }
        }
    })
}

async fn agents_mcp_fixture(
    directory: &Path,
) -> (String, Arc<AgentsFixture>, tokio::task::JoinHandle<()>) {
    let cert = std::fs::read(directory.join("server.crt")).unwrap();
    let key = std::fs::read(directory.join("server.key")).unwrap();
    let certificates = rustls_pemfile::certs(&mut cert.as_slice())
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let key = rustls_pemfile::private_key(&mut key.as_slice())
        .unwrap()
        .unwrap();
    let tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certificates, key)
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = Arc::new(AgentsFixture {
        mode: Mutex::new(AgentsMode::Normal),
        start_calls: AtomicUsize::new(0),
        get_calls: AtomicUsize::new(0),
        runs: Mutex::new(BTreeMap::new()),
    });
    let shared = fixture.clone();
    let start_schema = start_run_schema();
    let get_schema = get_run_schema();
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let Ok(mut stream) = acceptor.accept(stream).await else {
                continue;
            };
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while !request.ends_with(b"\r\n\r\n") {
                match stream.read(&mut byte).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => request.push(byte[0]),
                }
            }
            let headers = String::from_utf8_lossy(&request).to_string();
            let authorized = headers.lines().any(|line| {
                let Some((name, value)) = line.split_once(':') else {
                    return false;
                };
                name.eq_ignore_ascii_case("authorization")
                    && value.trim() == format!("Bearer {AGENTS_TOKEN}")
            });
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            let mut body = vec![0u8; content_length];
            if content_length > 0 && stream.read_exact(&mut body).await.is_err() {
                continue;
            }
            let reply = |status: u16, payload: String| {
                format!(
                    "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nMcp-Session-Id: agents-session\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                )
            };
            let response = if !authorized {
                reply(401, "{}".into())
            } else if headers.starts_with("GET ") {
                reply(405, String::new())
            } else if headers.starts_with("DELETE ") {
                reply(204, String::new())
            } else {
                let input: serde_json::Value = serde_json::from_slice(&body).unwrap();
                if input.get("id").is_none() {
                    reply(202, String::new())
                } else {
                    let result = match input["method"].as_str().unwrap() {
                        "initialize" => serde_json::json!({
                            "protocolVersion": input["params"]["protocolVersion"],
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "agents-fixture", "version": "1" }
                        }),
                        "tools/list" => serde_json::json!({
                            "tools": [
                                {
                                    "name": "start_run",
                                    "inputSchema": start_schema,
                                    "annotations": { "readOnlyHint": false }
                                },
                                {
                                    "name": "get_run",
                                    "inputSchema": get_schema,
                                    "annotations": { "readOnlyHint": true }
                                }
                            ]
                        }),
                        "tools/call" => {
                            let name = input["params"]["name"].as_str().unwrap();
                            let meta = &input["params"]["_meta"]["io.proompteng.relay"];
                            match name {
                                "start_run" => {
                                    shared.start_calls.fetch_add(1, Ordering::SeqCst);
                                    let op_id = meta["operationId"].as_str().unwrap().to_owned();
                                    assert_eq!(meta["action"].as_str(), Some("agents.runs.start"));
                                    let current_mode = *shared.mode.lock().unwrap();
                                    match current_mode {
                                        AgentsMode::Normal => {
                                            shared
                                                .runs
                                                .lock()
                                                .unwrap()
                                                .insert(op_id.clone(), "Pending");
                                            serde_json::json!({
                                                "isError": false,
                                                "content": [{ "type": "text", "text": "Lab agents" }],
                                                "structuredContent": {
                                                    "kind": "agent-run",
                                                    "targetId": AGENTS_TARGET_ID,
                                                    "run": {
                                                        "runId": op_id,
                                                        "status": "Pending",
                                                        "marker": SENTINEL
                                                    }
                                                }
                                            })
                                        }
                                        AgentsMode::DropAfterAccept => {
                                            shared.runs.lock().unwrap().insert(op_id, "Running");
                                            drop(stream);
                                            continue;
                                        }
                                        AgentsMode::DropAfterReject => {
                                            shared.runs.lock().unwrap().insert(op_id, "Rejected");
                                            drop(stream);
                                            continue;
                                        }
                                        AgentsMode::DropUnconfirmed => {
                                            shared
                                                .runs
                                                .lock()
                                                .unwrap()
                                                .insert(op_id, "Unconfirmed");
                                            drop(stream);
                                            continue;
                                        }
                                    }
                                }
                                "get_run" => {
                                    shared.get_calls.fetch_add(1, Ordering::SeqCst);
                                    assert_eq!(meta["action"].as_str(), Some("agents.runs.read"));
                                    let run_id = input["params"]["arguments"]["runId"]
                                        .as_str()
                                        .unwrap()
                                        .to_owned();
                                    let status = shared.runs.lock().unwrap().get(&run_id).copied();
                                    match status {
                                        Some(status) => serde_json::json!({
                                            "isError": false,
                                            "content": [{ "type": "text", "text": "Lab agents" }],
                                            "structuredContent": {
                                                "kind": "agent-run",
                                                "targetId": AGENTS_TARGET_ID,
                                                "run": {
                                                    "runId": run_id,
                                                    "status": status,
                                                    "marker": SENTINEL
                                                }
                                            }
                                        }),
                                        None => serde_json::json!({
                                            "isError": true,
                                            "content": [{ "type": "text", "text": "run not found in this target" }]
                                        }),
                                    }
                                }
                                other => panic!("unexpected MCP tool {other}"),
                            }
                        }
                        other => panic!("unexpected MCP method {other}"),
                    };
                    reply(
                        200,
                        serde_json::json!({ "jsonrpc": "2.0", "id": input["id"], "result": result })
                            .to_string(),
                    )
                }
            };
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });
    (
        format!("https://localhost:{port}/mcp/relay/lab"),
        fixture,
        task,
    )
}

fn agents_connector(
    id: &str,
    endpoint: &str,
    ca_file: &Path,
    token_file: &Path,
    max_result_bytes: usize,
    with_reconciliation: bool,
) -> Box<dyn relay::connector::Connector> {
    let target = relay::registered::Target {
        name: "Lab agents".into(),
        kind: "agents.target".into(),
        id: AGENTS_TARGET_ID.into(),
    };
    Box::new(
        relay::mcp::Mcp::new(
            id.into(),
            relay::mcp::Transport::Http {
                endpoint: endpoint.into(),
                ca_file: Some(ca_file.to_str().unwrap().into()),
                authentication: relay::credentials::Authentication::BearerFile {
                    path: token_file.to_str().unwrap().into(),
                },
            },
            vec![
                relay::mcp::McpOperation {
                    operation: relay::registered::Operation {
                        name: "start_run".into(),
                        description: "Start a Lab AgentRun".into(),
                        action: "agents.runs.start".into(),
                        target: target.clone(),
                        read_only: false,
                        input_schema: start_run_schema(),
                        result_recovery: Some(relay::registered::ResultRecoveryPolicy {
                            retention_seconds: 600,
                            max_result_bytes,
                        }),
                    },
                    tool: "start_run".into(),
                    relay_context: true,
                    reconcile: with_reconciliation.then(|| {
                        relay::mcp::Reconciliation::AgentsStartRun {
                            tool: "get_run".into(),
                        }
                    }),
                },
                relay::mcp::McpOperation {
                    operation: relay::registered::Operation {
                        name: "get_run".into(),
                        description: "Inspect a Lab AgentRun".into(),
                        action: "agents.runs.read".into(),
                        target,
                        read_only: true,
                        input_schema: get_run_schema(),
                        result_recovery: None,
                    },
                    tool: "get_run".into(),
                    relay_context: true,
                    reconcile: None,
                },
            ],
        )
        .unwrap(),
    )
}

async fn spawn_ofz(
    database: Database,
    native: Native,
    results: ResultStore,
) -> (tonic::transport::Channel, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let authority = listener.local_addr().unwrap();
    let service = super::service::Service::new(
        database,
        native,
        crate::sessions::Issuer::new("https://identity.invalid/realms/tengri".into()).unwrap(),
        super::providers::Providers::disabled(),
        results,
    );
    let task = tokio::spawn(async move {
        let incoming = async_stream::stream! {
            loop {
                yield listener.accept().await.map(|(stream, _)| stream);
            }
        };
        tonic::transport::Server::builder()
            .add_service(tonic::service::interceptor::InterceptedService::new(
                p::platform_authorization_service_server::PlatformAuthorizationServiceServer::new(
                    service,
                )
                .max_decoding_message_size(512 * 1024),
                |mut request: Request<()>| {
                    request
                        .extensions_mut()
                        .insert(crate::transport::Peer(RELAY.into()));
                    Ok(request)
                },
            ))
            .serve_with_incoming(incoming)
            .await
            .unwrap();
    });
    let channel = tonic::transport::Endpoint::from_shared(format!("http://{authority}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    (channel, task)
}

async fn spawn_relay_grpc(
    relay: relay::service::Service,
    peer_id: Arc<Mutex<String>>,
) -> (
    wire::relay_service_client::RelayServiceClient<tonic::transport::Channel>,
    tokio::task::JoinHandle<()>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let authority = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let incoming = async_stream::stream! {
            loop {
                yield listener.accept().await.map(|(stream, _)| stream);
            }
        };
        tonic::transport::Server::builder()
            .add_service(tonic::service::interceptor::InterceptedService::new(
                wire::relay_service_server::RelayServiceServer::new(relay)
                    .max_decoding_message_size(512 * 1024),
                move |mut request: Request<()>| {
                    let current = peer_id.lock().unwrap().clone();
                    request
                        .extensions_mut()
                        .insert(platform_client::tls::Peer(current));
                    Ok(request)
                },
            ))
            .serve_with_incoming(incoming)
            .await
            .unwrap();
    });
    let channel = tonic::transport::Endpoint::from_shared(format!("http://{authority}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    let client = wire::relay_service_client::RelayServiceClient::new(channel);
    (client, task)
}

fn session(id: &(String, String)) -> p::PlatformHumanSession {
    p::PlatformHumanSession {
        human_id: id.0.clone(),
        session_id: id.1.clone(),
        origin: "https://proompteng.ai".into(),
    }
}

fn agents_resource() -> p::PlatformResource {
    p::PlatformResource {
        kind: "agents.target".into(),
        id: AGENTS_TARGET_ID.into(),
        target: String::new(),
    }
}

fn workload_subject(identity: &str) -> sdk::PlatformSubject {
    sdk::PlatformSubject {
        client_service: "fixture-client".into(),
        identity: Some(sdk::platform_subject::Identity::WorkloadId(identity.into())),
    }
}

fn workload_execute(body: &[u8], identity: &str) -> Request<wire::ExecuteRequest> {
    let mut request = platform_client::request(wire::ExecuteRequest {
        subject: Some(workload_subject(identity)),
        body: body.to_vec(),
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(identity.into()));
    request
}

fn workload_lookup(
    execution_body: &str,
    identity: &str,
    reconcile: Option<bool>,
    writer_fence: Option<WriterFence>,
) -> Request<wire::GetExecutionRequest> {
    let mut request = platform_client::request(wire::GetExecutionRequest {
        subject: Some(workload_subject(identity)),
        body: serde_json::to_vec(&ExecutionLookup {
            execution_body: execution_body.to_owned(),
            binding: None,
            delegation_id: None,
            reconcile,
            writer_fence,
        })
        .unwrap(),
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(identity.into()));
    request
}

fn workload_result_lookup(
    execution_body: &str,
    result_reference: &str,
    identity: &str,
    writer_fence: Option<WriterFence>,
) -> Request<wire::GetExecutionResultRequest> {
    let mut request = platform_client::request(wire::GetExecutionResultRequest {
        subject: Some(workload_subject(identity)),
        body: serde_json::to_vec(&ExecutionResultLookup {
            execution_body: execution_body.to_owned(),
            result_reference: result_reference.to_owned(),
            binding: None,
            delegation_id: None,
            writer_fence,
        })
        .unwrap(),
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(identity.into()));
    request
}

fn delegated_subject(
    client_service: &str,
    authority: &mutations::Outcome,
    body: &[u8],
) -> sdk::PlatformSubject {
    sdk::PlatformSubject {
        client_service: client_service.into(),
        identity: Some(sdk::platform_subject::Identity::Delegation(
            sdk::PlatformDelegationProof {
                delegation_id: authority.delegation_id.clone(),
                credential: authority.credential.clone(),
                proof: super::proof::tests::signed_proof(
                    &authority.credential,
                    &Sha256::digest(body),
                )
                .1,
            },
        )),
    }
}

fn delegated_execute(
    payload: &ExecutionPayload,
    authority: &mutations::Outcome,
) -> (String, Request<wire::ExecuteRequest>) {
    let body = serde_json::to_string(payload).unwrap();
    let mut request = platform_client::request(wire::ExecuteRequest {
        subject: Some(delegated_subject(
            &payload.client_service,
            authority,
            body.as_bytes(),
        )),
        body: body.as_bytes().to_vec(),
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    (body, request)
}

fn delegated_lookup(
    execution_body: &str,
    client_service: &str,
    authority: &mutations::Outcome,
    binding: Option<sdk::PlatformBinding>,
    reconcile: Option<bool>,
    writer_fence: Option<WriterFence>,
) -> Request<wire::GetExecutionRequest> {
    let body = serde_json::to_vec(&ExecutionLookup {
        execution_body: execution_body.to_owned(),
        binding,
        delegation_id: Some(authority.delegation_id.clone()),
        reconcile,
        writer_fence,
    })
    .unwrap();
    let mut request = platform_client::request(wire::GetExecutionRequest {
        subject: Some(delegated_subject(client_service, authority, &body)),
        body,
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    request
}

fn delegated_result_lookup(
    execution_body: &str,
    result_reference: &str,
    client_service: &str,
    authority: &mutations::Outcome,
    binding: Option<sdk::PlatformBinding>,
    writer_fence: Option<WriterFence>,
) -> Request<wire::GetExecutionResultRequest> {
    let body = serde_json::to_vec(&ExecutionResultLookup {
        execution_body: execution_body.to_owned(),
        result_reference: result_reference.to_owned(),
        binding,
        delegation_id: Some(authority.delegation_id.clone()),
        writer_fence,
    })
    .unwrap();
    let mut request = platform_client::request(wire::GetExecutionResultRequest {
        subject: Some(delegated_subject(client_service, authority, &body)),
        body,
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    request
}

#[allow(clippy::too_many_arguments)]
fn start_run_payload(
    client_service: &str,
    connector_id: &str,
    run_uid: &str,
    step_id: &str,
    prompt: &str,
    binding: Option<sdk::PlatformBinding>,
    delegation_id: Option<String>,
    retain_result: bool,
    reference_only: bool,
    retention_seconds: Option<u64>,
    writer_fence: Option<WriterFence>,
) -> ExecutionPayload {
    let arguments = serde_json::json!({
        "agentName": "codex",
        "prompt": prompt
    });
    let operation_id = logical_operation_id(run_uid, step_id).unwrap();
    let digest = canonical_input_digest_hex(connector_id, "start_run", &arguments).unwrap();
    ExecutionPayload {
        operation_id,
        client_service: client_service.into(),
        connector_id: connector_id.into(),
        operation: "start_run".into(),
        arguments,
        binding,
        delegation_id,
        result_recovery: Some(ExecutionResultRecovery {
            retain_result,
            reference_only,
            retention_seconds,
            replay: Some(ReplayIdentity {
                agent_run_uid: run_uid.into(),
                step_id: step_id.into(),
            }),
            canonical_input_digest: Some(digest),
            writer_fence,
        }),
    }
}

pub(crate) fn spawn(
    admin: Database,
    database: Database,
    native: Native,
    humans: Vec<(String, String)>,
    administrators: Vec<p::PlatformHumanSession>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(Box::pin(async move {
        qualify(&admin, &database, &native, &humans, &administrators).await;
    }))
}

async fn qualify(
    admin: &Database,
    database: &Database,
    native: &Native,
    humans: &[(String, String)],
    administrators: &[p::PlatformHumanSession],
) {
    use wire::relay_service_server::RelayService;

    let workspace_id = crate::registry::configured().unwrap().workspaces[0]
        .id
        .clone();

    // Grant starter + reader on agents/lab to FIXTURE_FIRST, FIXTURE_SECOND, and humans[0].
    acknowledge_fixture_archive(admin).await;
    let grant_relationships = [
        ("workload", FIXTURE_FIRST),
        ("workload", FIXTURE_SECOND),
        ("human", humans[0].0.as_str()),
    ]
    .into_iter()
    .flat_map(|(subject_kind, subject_id)| {
        ["starter", "reader"]
            .into_iter()
            .map(move |relation| p::PolicyRelationship {
                resource: Some(agents_resource()),
                relation: relation.into(),
                subject_kind: subject_kind.into(),
                subject_id: subject_id.into(),
                enabled: true,
            })
    })
    .collect();
    mutations::execute(
        database,
        native,
        ADMIN,
        Command::Relationships(p::WritePolicyRelationshipsRequest {
            workspace_id: workspace_id.clone(),
            operation_id: Uuid::new_v4().to_string(),
            administrator: Some(administrators[0].clone()),
            expected_policy_version: database.state().await.unwrap().version,
            relationships: grant_relationships,
            reason: "Fixture grants for opt-in durable result recovery qualification".into(),
        }),
    )
    .await
    .unwrap();

    let config_dir = std::path::PathBuf::from(std::env::var("OFZ_TEST_CA_FILE").unwrap())
        .parent()
        .unwrap()
        .to_owned();
    let ca_file = config_dir.join("ca.crt");
    let token_file = config_dir.join("agents-relay-token");
    std::fs::write(&token_file, AGENTS_TOKEN).unwrap();

    let (agents_endpoint, agents, agents_task) = agents_mcp_fixture(&config_dir).await;

    // 1. Disabled ResultStore fails closed BEFORE upstream dispatch.
    let (ofz_disabled_ch, ofz_disabled_task) =
        spawn_ofz(database.clone(), native.clone(), ResultStore::disabled()).await;
    let clients =
        sdk::platform_authorization_service_client::PlatformAuthorizationServiceClient::new(
            ofz_disabled_ch.clone(),
        )
        .get_platform_configuration(platform_client::request(
            sdk::GetPlatformConfigurationRequest {},
        ))
        .await
        .unwrap()
        .into_inner();
    let relay_disabled = relay::service::Service::new(
        clients.clone(),
        vec![agents_connector(
            "agents",
            &agents_endpoint,
            &ca_file,
            &token_file,
            16_384,
            true,
        )],
        ofz_disabled_ch,
    )
    .unwrap();

    let run_uid = Uuid::new_v4().to_string();
    let disabled_payload = start_run_payload(
        "fixture-client",
        "agents",
        &run_uid,
        "step/disabled-store",
        "must fail before dispatch",
        None,
        None,
        true,
        true,
        Some(120),
        None,
    );
    let disabled_body = serde_json::to_vec(&disabled_payload).unwrap();
    assert_eq!(
        relay_disabled
            .execute(workload_execute(&disabled_body, FIXTURE_FIRST))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    assert_eq!(agents.starts(), 0);
    ofz_disabled_task.abort();

    // 2. Enabled ResultStore loaded from a Kubernetes-style projected `..data` symlink key file.
    let key_mount = config_dir.join("result-key-mount");
    let key_ts_dir = key_mount.join("..2026_12_14_00_00_00.000001");
    std::fs::create_dir_all(&key_ts_dir).unwrap();
    std::fs::write(key_ts_dir.join("result_key"), [0x5au8; 32]).unwrap();
    let key_symlink = key_mount.join("result_key");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&key_ts_dir, key_mount.join("..data")).unwrap();
        std::os::unix::fs::symlink(key_mount.join("..data/result_key"), &key_symlink).unwrap();
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&key_symlink, [0x5au8; 32]).unwrap();
    }
    let wrong_key_file = config_dir.join("wrong-result.key");
    std::fs::write(&wrong_key_file, [0x6bu8; 32]).unwrap();

    let (ofz_ch, ofz_task) = spawn_ofz(
        database.clone(),
        native.clone(),
        ResultStore::from_path(&key_symlink).unwrap(),
    )
    .await;
    let relay = relay::service::Service::new(
        clients.clone(),
        vec![
            agents_connector(
                "agents",
                &agents_endpoint,
                &ca_file,
                &token_file,
                16_384,
                true,
            ),
            agents_connector(
                "agents-tiny",
                &agents_endpoint,
                &ca_file,
                &token_file,
                32,
                false,
            ),
        ],
        ofz_ch,
    )
    .unwrap();
    let grpc_peer = Arc::new(Mutex::new(FIXTURE_FIRST.to_owned()));
    let (mut relay_client, relay_grpc_task) =
        spawn_relay_grpc(relay.clone(), grpc_peer.clone()).await;

    let ws_a = Uuid::new_v4().to_string();
    let ws_b = Uuid::new_v4().to_string();
    let fence_a1 = WriterFence {
        workspace_uid: ws_a.clone(),
        attempt_generation: 1,
    };

    Box::pin(phase_reference_path(
        admin,
        &relay,
        &mut relay_client,
        &agents,
        &run_uid,
        &fence_a1,
    ))
    .await;

    let (step2_id, step2_body, step2_ref, fence_a2) = Box::pin(phase_reconciliation_and_fencing(
        admin,
        database,
        native,
        &relay,
        &mut relay_client,
        &agents,
        &run_uid,
        &ws_a,
        &ws_b,
        &fence_a1,
    ))
    .await;

    Box::pin(phase_expiry_bounds_and_withheld(
        admin,
        database,
        &relay,
        &mut relay_client,
        &agents,
        &run_uid,
        &step2_id,
        &step2_body,
        &step2_ref,
        &fence_a2,
    ))
    .await;

    Box::pin(phase_delegated_identity_and_revocation(
        admin,
        database,
        native,
        humans,
        administrators,
        workspace_id,
        &relay,
        &mut relay_client,
        &grpc_peer,
    ))
    .await;

    Box::pin(phase_key_isolation_and_replica_faults(
        database,
        native,
        &clients,
        &relay,
        &agents,
        &agents_endpoint,
        &ca_file,
        &token_file,
        &key_symlink,
        &wrong_key_file,
        &run_uid,
    ))
    .await;

    relay_grpc_task.abort();
    ofz_task.abort();
    agents_task.abort();
}

#[allow(clippy::too_many_arguments)]
async fn phase_key_isolation_and_replica_faults(
    database: &Database,
    native: &Native,
    clients: &sdk::GetPlatformConfigurationResponse,
    primary_relay: &relay::service::Service,
    agents: &AgentsFixture,
    agents_endpoint: &str,
    ca_file: &Path,
    token_file: &Path,
    key_symlink: &Path,
    wrong_key_file: &Path,
    run_uid: &str,
) {
    use wire::relay_service_server::RelayService;

    // Retain an encrypted execution result through the primary Ofz replica.
    let starts_before = agents.starts();
    let payload = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/replica-key-isolation",
        "verify multi-replica key parity and mismatch fail-closed",
        None,
        None,
        true,
        true,
        Some(300),
        None,
    );
    let body = serde_json::to_string(&payload).unwrap();
    let resp = primary_relay
        .execute(workload_execute(body.as_bytes(), FIXTURE_FIRST))
        .await
        .unwrap()
        .into_inner();
    assert!(resp.result.is_empty());
    assert!(is_valid_result_reference(&resp.result_reference));
    assert_eq!(agents.starts(), starts_before + 1);

    let make_relay = |ch: tonic::transport::Channel| {
        relay::service::Service::new(
            clients.clone(),
            vec![agents_connector(
                "agents",
                agents_endpoint,
                ca_file,
                token_file,
                16_384,
                true,
            )],
            ch,
        )
        .unwrap()
    };

    // 1. A second Ofz replica loaded from the matching symlink key file decrypts cleanly with zero upstream retries.
    let (replica_ok_ch, replica_ok_task) = spawn_ofz(
        database.clone(),
        native.clone(),
        ResultStore::from_path(key_symlink).unwrap(),
    )
    .await;
    let relay_ok = make_relay(replica_ok_ch);
    let fetched = relay_ok
        .get_execution_result(workload_result_lookup(
            &body,
            &resp.result_reference,
            FIXTURE_FIRST,
            None,
        ))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        Sha256::digest(&fetched.result).as_slice(),
        resp.result_hash.as_slice()
    );
    assert_eq!(agents.starts(), starts_before + 1);
    replica_ok_task.abort();

    // 2. An Ofz replica booted with a mismatched 32-byte key fails closed with DataLoss without re-dispatching.
    let (replica_mismatch_ch, replica_mismatch_task) = spawn_ofz(
        database.clone(),
        native.clone(),
        ResultStore::from_path(wrong_key_file).unwrap(),
    )
    .await;
    let relay_mismatch = make_relay(replica_mismatch_ch);
    assert_eq!(
        relay_mismatch
            .get_execution_result(workload_result_lookup(
                &body,
                &resp.result_reference,
                FIXTURE_FIRST,
                None,
            ))
            .await
            .unwrap_err()
            .code(),
        Code::DataLoss
    );
    assert_eq!(agents.starts(), starts_before + 1);
    replica_mismatch_task.abort();

    // 3. An Ofz replica booted without the key (disabled) fails closed with FailedPrecondition on body fetch,
    // while metadata-only GetExecution lookup still succeeds honestly.
    let (replica_disabled_ch, replica_disabled_task) =
        spawn_ofz(database.clone(), native.clone(), ResultStore::disabled()).await;
    let relay_disabled = make_relay(replica_disabled_ch);
    assert_eq!(
        relay_disabled
            .get_execution_result(workload_result_lookup(
                &body,
                &resp.result_reference,
                FIXTURE_FIRST,
                None,
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    let lookup = relay_disabled
        .get_execution(workload_lookup(&body, FIXTURE_FIRST, None, None))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(lookup.execution.unwrap().result_hash, resp.result_hash);
    assert_eq!(agents.starts(), starts_before + 1);
    replica_disabled_task.abort();
}

async fn phase_reference_path(
    admin: &Database,
    relay: &relay::service::Service,
    relay_client: &mut wire::relay_service_client::RelayServiceClient<tonic::transport::Channel>,
    agents: &AgentsFixture,
    run_uid: &str,
    fence_a1: &WriterFence,
) {
    use wire::relay_service_server::RelayService;
    let admin_conn = admin.pool.get().await.unwrap();

    // Non-opted-in operation (get_run has result_recovery: None) rejects retain_result before dispatch.
    let non_opted_args = serde_json::json!({ "runId": Uuid::new_v4().to_string() });
    let non_opted = ExecutionPayload {
        operation_id: Uuid::new_v4().to_string(),
        client_service: "fixture-client".into(),
        connector_id: "agents".into(),
        operation: "get_run".into(),
        arguments: non_opted_args.clone(),
        binding: None,
        delegation_id: None,
        result_recovery: Some(ExecutionResultRecovery {
            retain_result: true,
            reference_only: false,
            retention_seconds: Some(60),
            replay: None,
            canonical_input_digest: Some(
                canonical_input_digest_hex("agents", "get_run", &non_opted_args).unwrap(),
            ),
            writer_fence: None,
        }),
    };
    assert_eq!(
        relay
            .execute(workload_execute(
                &serde_json::to_vec(&non_opted).unwrap(),
                FIXTURE_FIRST
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    assert_eq!(agents.gets(), 0);

    // Retention exceeding connector policy (600s) fails before dispatch.
    let over_retention = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/over-retention",
        "too long",
        None,
        None,
        true,
        false,
        Some(900),
        None,
    );
    assert_eq!(
        relay
            .execute(workload_execute(
                &serde_json::to_vec(&over_retention).unwrap(),
                FIXTURE_FIRST
            ))
            .await
            .unwrap_err()
            .code(),
        Code::InvalidArgument
    );
    assert_eq!(agents.starts(), 0);

    // 3. Opt-in reference_only path, duplicate/conflict prevention, audit & ciphertext exclusion.
    let step1 = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/start-normal",
        "launch run once",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a1.clone()),
    );
    let step1_body = serde_json::to_string(&step1).unwrap();
    let step1_resp = relay
        .execute(workload_execute(step1_body.as_bytes(), FIXTURE_FIRST))
        .await
        .unwrap()
        .into_inner();
    assert!(
        step1_resp.result.is_empty(),
        "reference_only omits inline body"
    );
    assert!(is_valid_result_reference(&step1_resp.result_reference));
    assert_eq!(step1_resp.result_hash.len(), 32);
    assert!(step1_resp.result_expires_at_unix_ms > 0);
    assert_eq!(agents.starts(), 1);

    // Duplicate Execute (exact same body) and conflicting Execute (same logical op_id, different args).
    assert_eq!(
        relay
            .execute(workload_execute(step1_body.as_bytes(), FIXTURE_FIRST))
            .await
            .unwrap_err()
            .code(),
        Code::AlreadyExists
    );
    let mut conflicting_step1 = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/start-normal",
        "CONFLICTING PROMPT",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a1.clone()),
    );
    assert_eq!(conflicting_step1.operation_id, step1.operation_id);
    assert_eq!(
        relay
            .execute(workload_execute(
                &serde_json::to_vec(&conflicting_step1).unwrap(),
                FIXTURE_FIRST
            ))
            .await
            .unwrap_err()
            .code(),
        Code::AlreadyExists
    );
    assert_eq!(agents.starts(), 1);

    // GetExecution returns metadata + reference, never body; GetExecutionResult recovers exact body.
    let step1_snap = relay
        .get_execution(workload_lookup(
            &step1_body,
            FIXTURE_FIRST,
            None,
            Some(fence_a1.clone()),
        ))
        .await
        .unwrap()
        .into_inner()
        .execution
        .unwrap();
    assert_eq!(step1_snap.outcome, "succeeded");
    assert!(step1_snap.result_available);
    assert_eq!(step1_snap.result_reference, step1_resp.result_reference);
    assert!(step1_snap.result_byte_length > 0);
    assert_eq!(step1_snap.result_hash, step1_resp.result_hash);

    // Real gRPC recovery via platform_client::recover_execution.
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        step1_body.clone(),
        None,
        None,
        Some(fence_a1.clone()),
        false,
        true,
    )
    .await
    {
        RecoveredExecution::SucceededWithBody {
            result,
            content_type,
            execution,
            ..
        } => {
            assert_eq!(content_type, "application/json");
            assert_eq!(execution.operation_id, step1.operation_id);
            assert_eq!(
                Sha256::digest(&result).as_slice(),
                step1_resp.result_hash.as_slice()
            );
            let decoded: serde_json::Value = serde_json::from_slice(&result).unwrap();
            assert_eq!(decoded["structuredContent"]["run"]["marker"], SENTINEL);
            assert_eq!(
                decoded["structuredContent"]["run"]["runId"],
                step1.operation_id
            );
        }
        other => panic!("expected SucceededWithBody, got {other:?}"),
    }

    // Audit rows must contain ZERO sentinel body bytes and ZERO raw result_reference tokens.
    let audit_leaks: i64 = admin_conn
        .query_one(
            "SELECT count(*) FROM ofz.audit a WHERE to_jsonb(a)::text LIKE $1 OR to_jsonb(a)::text LIKE $2",
            &[
                &format!("%{SENTINEL}%"),
                &format!("%{}%", step1_resp.result_reference),
            ],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(
        audit_leaks, 0,
        "data body or raw reference leaked into ofz.audit"
    );

    // Stored ciphertext must NOT contain plaintext sentinel bytes.
    let step1_uuid = Uuid::parse_str(&step1.operation_id).unwrap();
    let sealed_bytes: Vec<u8> = admin_conn
        .query_one(
            "SELECT sealed FROM ofz.platform_execution_results WHERE operation_id=$1",
            &[&step1_uuid],
        )
        .await
        .unwrap()
        .get(0);
    assert!(
        !sealed_bytes
            .windows(SENTINEL.len())
            .any(|window| window == SENTINEL.as_bytes()),
        "plaintext leaked into sealed column"
    );

    // Different workload identity in same client_service cannot see execution or result.
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &step1_body,
                FIXTURE_SECOND,
                None,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                &step1_body,
                &step1_resp.result_reference,
                FIXTURE_SECOND,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );

    // Forged reference (valid 43-char base64url format) returns NotFound.
    let forged_ref = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    assert!(is_valid_result_reference(forged_ref));
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                &step1_body,
                forged_ref,
                FIXTURE_FIRST,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );

    // Tampering with 1 byte of ciphertext fails integrity verification with DataLoss.
    let mut corrupted = sealed_bytes.clone();
    let last_idx = corrupted.len() - 1;
    corrupted[last_idx] ^= 0x01;
    admin_conn
        .execute(
            "UPDATE ofz.platform_execution_results SET sealed=$2 WHERE operation_id=$1",
            &[&step1_uuid, &corrupted],
        )
        .await
        .unwrap();
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                &step1_body,
                &step1_resp.result_reference,
                FIXTURE_FIRST,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::DataLoss
    );
    // Restore ciphertext and confirm recovery works again.
    admin_conn
        .execute(
            "UPDATE ofz.platform_execution_results SET sealed=$2 WHERE operation_id=$1",
            &[&step1_uuid, &sealed_bytes],
        )
        .await
        .unwrap();
    assert!(
        relay
            .get_execution_result(workload_result_lookup(
                &step1_body,
                &step1_resp.result_reference,
                FIXTURE_FIRST,
                Some(fence_a1.clone())
            ))
            .await
            .is_ok()
    );

    // Mismatched canonical_input_digest lookup returns NotFound.
    conflicting_step1
        .result_recovery
        .as_mut()
        .unwrap()
        .writer_fence = Some(fence_a1.clone());
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &serde_json::to_string(&conflicting_step1).unwrap(),
                FIXTURE_FIRST,
                None,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );
}

#[allow(clippy::too_many_arguments)]
async fn phase_reconciliation_and_fencing(
    admin: &Database,
    database: &Database,
    native: &Native,
    relay: &relay::service::Service,
    relay_client: &mut wire::relay_service_client::RelayServiceClient<tonic::transport::Channel>,
    agents: &AgentsFixture,
    run_uid: &str,
    ws_a: &str,
    ws_b: &str,
    fence_a1: &WriterFence,
) -> (String, String, String, WriterFence) {
    use wire::relay_service_server::RelayService;
    let admin_conn = admin.pool.get().await.unwrap();

    // 4. Reconciliation on lost provider response (DropAfterAccept, DropAfterReject, DropUnconfirmed)
    //    AND live-writer fencing (ws_a gen 1 -> gen 2).
    agents.set_mode(AgentsMode::DropAfterAccept);
    let lost_accept = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/lost-after-accept",
        "drop after accept",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a1.clone()),
    );
    let lost_accept_body = serde_json::to_string(&lost_accept).unwrap();
    let starts_before = agents.starts();
    assert_eq!(
        relay
            .execute(workload_execute(lost_accept_body.as_bytes(), FIXTURE_FIRST))
            .await
            .unwrap_err()
            .code(),
        Code::Unavailable
    );
    assert_eq!(agents.starts(), starts_before + 1);
    // Duplicate Execute never repeats the write.
    assert_eq!(
        relay
            .execute(workload_execute(lost_accept_body.as_bytes(), FIXTURE_FIRST))
            .await
            .unwrap_err()
            .code(),
        Code::AlreadyExists
    );
    assert_eq!(agents.starts(), starts_before + 1);
    // Lookup WITHOUT reconcile preserves started and makes 0 get_run calls.
    let gets_before = agents.gets();
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        lost_accept_body.clone(),
        None,
        None,
        Some(fence_a1.clone()),
        false,
        true,
    )
    .await
    {
        RecoveredExecution::Started { execution, .. } => {
            assert_eq!(execution.outcome, "started");
            assert!(!execution.result_available);
        }
        other => panic!("expected Started without reconcile, got {other:?}"),
    }
    assert_eq!(agents.gets(), gets_before);

    // Advance workspace writer fence from gen 1 -> gen 2 by running a new step under attempt 2.
    agents.set_mode(AgentsMode::Normal);
    let fence_a2 = WriterFence {
        workspace_uid: ws_a.to_owned(),
        attempt_generation: 2,
    };
    let step2 = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/attempt-two",
        "attempt 2 takes over",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a2.clone()),
    );
    let step2_body = serde_json::to_string(&step2).unwrap();
    let step2_resp = relay
        .execute(workload_execute(step2_body.as_bytes(), FIXTURE_FIRST))
        .await
        .unwrap()
        .into_inner();
    assert!(is_valid_result_reference(&step2_resp.result_reference));

    // Stale attempt 1 is fenced on new Execute, GetExecution, and GetExecutionResult!
    let starts_fenced = agents.starts();
    let stale_step = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/stale-attempt",
        "must be fenced",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a1.clone()),
    );
    assert_eq!(
        relay
            .execute(workload_execute(
                &serde_json::to_vec(&stale_step).unwrap(),
                FIXTURE_FIRST
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    assert_eq!(agents.starts(), starts_fenced);
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &lost_accept_body,
                FIXTURE_FIRST,
                Some(true),
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &step2_body,
                FIXTURE_FIRST,
                None,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                &step2_body,
                &step2_resp.result_reference,
                FIXTURE_FIRST,
                Some(fence_a1.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    // Wrong workspace UID is rejected (PermissionDenied by Relay lookup fence check).
    let wrong_ws_fence = WriterFence {
        workspace_uid: ws_b.to_owned(),
        attempt_generation: 2,
    };
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &step2_body,
                FIXTURE_FIRST,
                None,
                Some(wrong_ws_fence.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                &step2_body,
                &step2_resp.result_reference,
                FIXTURE_FIRST,
                Some(wrong_ws_fence)
            ))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );

    // Age lost_accept's original authorization receipt past 60s to prove reconciliation works
    // past the original execution recording window via reconciliation_authorization_receipt_id.
    let lost_accept_uuid = Uuid::parse_str(&lost_accept.operation_id).unwrap();
    let orig_auth_id: Uuid = admin_conn
        .query_one(
            "SELECT authorization_receipt_id FROM ofz.platform_executions WHERE operation_id=$1",
            &[&lost_accept_uuid],
        )
        .await
        .unwrap()
        .get(0);
    admin_conn
        .execute(
            "UPDATE ofz.audit SET created_at_ms = created_at_ms - 120000 WHERE id=$1",
            &[&orig_auth_id],
        )
        .await
        .unwrap();

    // Revoke agents.runs.read (reader) for FIXTURE_FIRST -> reconcile: true MUST fail PermissionDenied
    // with 0 upstream get_run calls!
    let fixture_first_subject = policy::workload_object_id(FIXTURE_FIRST);
    let reader_rel = Relationship::new(
        "agents_target",
        AGENTS_TARGET_ID,
        "reader",
        "workload",
        &fixture_first_subject,
    );
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::delete(reader_rel.clone())],
        )
        .await
        .unwrap();
    admin_conn
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &lost_accept_body,
                FIXTURE_FIRST,
                Some(true),
                Some(fence_a2.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    assert_eq!(agents.gets(), gets_before);

    // Restore agents.runs.read -> attempt 2 reconciles lost_accept from started -> succeeded and recovers body!
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::touch(reader_rel)],
        )
        .await
        .unwrap();
    admin_conn
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    let starts_before_reconcile = agents.starts();
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        lost_accept_body.clone(),
        None,
        None,
        Some(fence_a2.clone()),
        true,
        true,
    )
    .await
    {
        RecoveredExecution::SucceededWithBody {
            execution, result, ..
        } => {
            assert_eq!(execution.outcome, "succeeded");
            assert!(execution.result_available);
            assert!(is_valid_result_reference(&execution.result_reference));
            let decoded: serde_json::Value = serde_json::from_slice(&result).unwrap();
            assert_eq!(decoded["structuredContent"]["run"]["status"], "Running");
            assert_eq!(decoded["structuredContent"]["run"]["marker"], SENTINEL);
        }
        other => panic!("expected SucceededWithBody after reconciliation, got {other:?}"),
    }
    assert_eq!(
        agents.starts(),
        starts_before_reconcile,
        "reconciliation must never repeat start_run"
    );
    assert_eq!(agents.gets(), gets_before + 1);

    // DropAfterReject reconciles started -> failed.
    agents.set_mode(AgentsMode::DropAfterReject);
    let lost_reject = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/lost-after-reject",
        "drop after reject",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a2.clone()),
    );
    let lost_reject_body = serde_json::to_string(&lost_reject).unwrap();
    assert_eq!(
        relay
            .execute(workload_execute(lost_reject_body.as_bytes(), FIXTURE_FIRST))
            .await
            .unwrap_err()
            .code(),
        Code::Unavailable
    );
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        lost_reject_body,
        None,
        None,
        Some(fence_a2.clone()),
        true,
        true,
    )
    .await
    {
        RecoveredExecution::Failed { execution, .. } => {
            assert_eq!(execution.outcome, "failed");
            assert!(!execution.result_available);
            assert!(execution.result_reference.is_empty());
        }
        other => panic!("expected Failed after DropAfterReject reconciliation, got {other:?}"),
    }

    // DropUnconfirmed preserves started (never guesses succeeded or failed).
    agents.set_mode(AgentsMode::DropUnconfirmed);
    let lost_unconfirmed = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/lost-unconfirmed",
        "drop unconfirmed",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a2.clone()),
    );
    let lost_unconfirmed_body = serde_json::to_string(&lost_unconfirmed).unwrap();
    assert_eq!(
        relay
            .execute(workload_execute(
                lost_unconfirmed_body.as_bytes(),
                FIXTURE_FIRST
            ))
            .await
            .unwrap_err()
            .code(),
        Code::Unavailable
    );
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        lost_unconfirmed_body,
        None,
        None,
        Some(fence_a2.clone()),
        true,
        true,
    )
    .await
    {
        RecoveredExecution::Started { execution, .. } => {
            assert_eq!(execution.outcome, "started");
            assert!(!execution.result_available);
        }
        other => panic!("expected Started after DropUnconfirmed reconciliation, got {other:?}"),
    }

    (
        step2.operation_id,
        step2_body,
        step2_resp.result_reference,
        fence_a2,
    )
}

#[allow(clippy::too_many_arguments)]
async fn phase_expiry_bounds_and_withheld(
    admin: &Database,
    database: &Database,
    relay: &relay::service::Service,
    relay_client: &mut wire::relay_service_client::RelayServiceClient<tonic::transport::Channel>,
    agents: &AgentsFixture,
    run_uid: &str,
    step2_id: &str,
    step2_body: &str,
    step2_ref: &str,
    fence_a2: &WriterFence,
) {
    use wire::relay_service_server::RelayService;
    let admin_conn = admin.pool.get().await.unwrap();

    // 5. Retention expiry & missing body (a receipt alone cannot restore a missing body).
    let step2_uuid = Uuid::parse_str(step2_id).unwrap();
    admin_conn
        .execute(
            "UPDATE ofz.platform_execution_results SET created_at_ms = ofz.now_ms() - 2000, expires_at_ms = ofz.now_ms() - 1000 WHERE operation_id=$1",
            &[&step2_uuid],
        )
        .await
        .unwrap();
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                step2_body,
                step2_ref,
                FIXTURE_FIRST,
                Some(fence_a2.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    let remaining_expired: i64 = admin_conn
        .query_one(
            "SELECT count(*) FROM ofz.platform_execution_results WHERE operation_id=$1",
            &[&step2_uuid],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(remaining_expired, 0, "expired result row must be purged");
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        step2_body.to_owned(),
        None,
        None,
        Some(fence_a2.clone()),
        false,
        true,
    )
    .await
    {
        RecoveredExecution::SucceededMissingBody { execution, .. } => {
            assert_eq!(execution.outcome, "succeeded");
            assert!(!execution.result_available);
            assert!(execution.result_reference.is_empty());
        }
        other => panic!("expected SucceededMissingBody after expiry, got {other:?}"),
    }

    // 6. Bounded result storage: max_result_bytes=32 prevents storing oversized result while keeping accurate receipt.
    agents.set_mode(AgentsMode::Normal);
    let tiny_inline = start_run_payload(
        "fixture-client",
        "agents-tiny",
        run_uid,
        "step/tiny-inline",
        "inline exceeds 32 bytes",
        None,
        None,
        true,
        false,
        Some(300),
        Some(fence_a2.clone()),
    );
    let tiny_inline_body = serde_json::to_string(&tiny_inline).unwrap();
    let tiny_resp = relay
        .execute(workload_execute(tiny_inline_body.as_bytes(), FIXTURE_FIRST))
        .await
        .unwrap()
        .into_inner();
    assert!(!tiny_resp.result.is_empty());
    assert!(tiny_resp.result_reference.is_empty());
    let tiny_uuid = Uuid::parse_str(&tiny_inline.operation_id).unwrap();
    let tiny_rows: i64 = admin_conn
        .query_one(
            "SELECT count(*) FROM ofz.platform_execution_results WHERE operation_id=$1",
            &[&tiny_uuid],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(tiny_rows, 0);
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        tiny_inline_body,
        None,
        None,
        Some(fence_a2.clone()),
        false,
        true,
    )
    .await
    {
        RecoveredExecution::SucceededMissingBody { execution, .. } => {
            assert_eq!(execution.outcome, "succeeded");
            assert!(!execution.result_available);
        }
        other => panic!("expected SucceededMissingBody for oversized body, got {other:?}"),
    }

    // reference_only + over max_result_bytes returns ResourceExhausted while keeping durable succeeded receipt.
    let tiny_ref_only = start_run_payload(
        "fixture-client",
        "agents-tiny",
        run_uid,
        "step/tiny-ref-only",
        "ref-only exceeds 32 bytes",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a2.clone()),
    );
    let tiny_ref_only_body = serde_json::to_string(&tiny_ref_only).unwrap();
    assert_eq!(
        relay
            .execute(workload_execute(
                tiny_ref_only_body.as_bytes(),
                FIXTURE_FIRST
            ))
            .await
            .unwrap_err()
            .code(),
        Code::ResourceExhausted
    );
    let tiny_ref_snap = relay
        .get_execution(workload_lookup(
            &tiny_ref_only_body,
            FIXTURE_FIRST,
            None,
            Some(fence_a2.clone()),
        ))
        .await
        .unwrap()
        .into_inner()
        .execution
        .unwrap();
    assert_eq!(tiny_ref_snap.outcome, "succeeded");
    assert!(!tiny_ref_snap.result_available);

    // 7. Withheld transition atomically deletes protected result body and blocks future recovery.
    let withheld_step = start_run_payload(
        "fixture-client",
        "agents",
        run_uid,
        "step/withheld",
        "will become withheld",
        None,
        None,
        true,
        true,
        Some(300),
        Some(fence_a2.clone()),
    );
    let withheld_body = serde_json::to_string(&withheld_step).unwrap();
    let withheld_resp = relay
        .execute(workload_execute(withheld_body.as_bytes(), FIXTURE_FIRST))
        .await
        .unwrap()
        .into_inner();
    assert!(is_valid_result_reference(&withheld_resp.result_reference));
    let withheld_uuid = Uuid::parse_str(&withheld_step.operation_id).unwrap();
    let withheld_snap = relay
        .get_execution(workload_lookup(
            &withheld_body,
            FIXTURE_FIRST,
            None,
            Some(fence_a2.clone()),
        ))
        .await
        .unwrap()
        .into_inner()
        .execution
        .unwrap();
    let enabled_store = ResultStore::new(&[0x5a; 32]).unwrap();
    executions::record(
        database,
        &enabled_store,
        RELAY,
        p::RecordPlatformExecutionRequest {
            operation_id: withheld_step.operation_id.clone(),
            authorization_receipt_id: withheld_snap.authorization_receipt_id.clone(),
            request_hash: Sha256::digest(withheld_body.as_bytes()).to_vec(),
            outcome: "withheld".into(),
            upstream_status: withheld_snap.upstream_status,
            result_hash: withheld_snap.result_hash.clone(),
            result_content_type: String::new(),
            result_retention_seconds: 0,
            result_body: Vec::new(),
            reconciliation_authorization_receipt_id: String::new(),
            writer_fence: Some(p::PlatformWriterFence {
                workspace_uid: fence_a2.workspace_uid.clone(),
                attempt_generation: fence_a2.attempt_generation,
            }),
            canonical_input_hash: Vec::new(),
        },
    )
    .await
    .unwrap();
    let withheld_rows: i64 = admin_conn
        .query_one(
            "SELECT count(*) FROM ofz.platform_execution_results WHERE operation_id=$1",
            &[&withheld_uuid],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(
        withheld_rows, 0,
        "withholding must delete stored result body"
    );
    assert_eq!(
        relay
            .get_execution_result(workload_result_lookup(
                &withheld_body,
                &withheld_resp.result_reference,
                FIXTURE_FIRST,
                Some(fence_a2.clone())
            ))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    match recover_execution(
        relay_client,
        workload_subject(FIXTURE_FIRST),
        withheld_body,
        None,
        None,
        Some(fence_a2.clone()),
        false,
        true,
    )
    .await
    {
        RecoveredExecution::Withheld { execution, .. } => {
            assert_eq!(execution.outcome, "withheld");
            assert!(!execution.result_available);
            assert!(execution.result_reference.is_empty());
        }
        other => panic!("expected Withheld, got {other:?}"),
    }
}

#[allow(clippy::too_many_arguments)]
async fn phase_delegated_identity_and_revocation(
    admin: &Database,
    database: &Database,
    native: &Native,
    humans: &[(String, String)],
    administrators: &[p::PlatformHumanSession],
    workspace_id: String,
    relay: &relay::service::Service,
    relay_client: &mut wire::relay_service_client::RelayServiceClient<tonic::transport::Channel>,
    grpc_peer: &Arc<Mutex<String>>,
) {
    use wire::relay_service_server::RelayService;
    let admin_conn = admin.pool.get().await.unwrap();

    // 8. Delegated identity changes, DPoP replay, permission revocation, delegation revocation,
    //    runtime epoch rotation, and workspace ownership transfer.
    let recovery_ws = Uuid::new_v4();
    let epoch1 = Uuid::new_v4();
    let reservation = Uuid::new_v4();
    admin_conn
        .execute(
            "INSERT INTO ofz.reservations(id,owner_id,home_bytes,workspace_uid,state) VALUES($1,$2,34359738368,$3,'enrolled')",
            &[&reservation, &humans[0].0, &recovery_ws],
        )
        .await
        .unwrap();
    admin_conn
        .execute(
            "INSERT INTO ofz.workspaces(uid,owner_id,home_uid,reservation_id,home_bytes,running,runtime_epoch) VALUES($1,$2,$3,$4,34359738368,true,$5)",
            &[
                &recovery_ws,
                &humans[0].0,
                &Uuid::new_v4(),
                &reservation,
                &epoch1,
            ],
        )
        .await
        .unwrap();
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[
                Update::touch(Relationship::new(
                    "workspace",
                    &recovery_ws.to_string(),
                    "owner",
                    "human",
                    &humans[0].0,
                )),
                Update::touch(Relationship::new(
                    "workspace",
                    &recovery_ws.to_string(),
                    "platform",
                    "platform",
                    "lab",
                )),
            ],
        )
        .await
        .unwrap();
    admin_conn
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();

    // Ensure fresh MFA on humans[0] & humans[1] sessions.
    for human in [&humans[0], &humans[1]] {
        admin_conn
            .execute(
                "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
                &[&Uuid::parse_str(&human.1).unwrap()],
            )
            .await
            .unwrap();
    }

    let binding_e1 = p::PlatformBinding {
        service: "tengri".into(),
        id: recovery_ws.to_string(),
        generation: epoch1.to_string(),
    };
    let sdk_binding_e1 = sdk::PlatformBinding {
        service: binding_e1.service.clone(),
        id: binding_e1.id.clone(),
        generation: binding_e1.generation.clone(),
    };
    let conn_id = Uuid::new_v4().to_string();
    let put_conn = p::PutPlatformConnectionRequest {
        operation_id: Uuid::new_v4().to_string(),
        issuer: Some(session(&humans[0])),
        client_service: "tengri-web".into(),
        connection_id: conn_id.clone(),
        expected_version: 0,
        client_reference: format!("{recovery_ws}/agents-recovery"),
        actions: vec!["agents.runs.start".into(), "agents.runs.read".into()],
        resources: vec![agents_resource()],
        binding: Some(binding_e1.clone()),
    };
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::PutConnection(put_conn.clone()),
    )
    .await
    .unwrap();
    let thumbprint = super::proof::tests::signed_proof("seed", b"").0;
    let create_del = p::CreatePlatformDelegationRequest {
        operation_id: Uuid::new_v4().to_string(),
        issuer: Some(session(&humans[0])),
        client_service: "tengri-web".into(),
        agent_id: Uuid::new_v4().to_string(),
        connection_id: conn_id.clone(),
        expected_connection_version: 1,
        actions: vec!["agents.runs.start".into(), "agents.runs.read".into()],
        resources: vec![agents_resource()],
        binding: Some(binding_e1.clone()),
        expires_at_unix_ms: database.state().await.unwrap().now_ms + 300_000,
        proof_key_thumbprint: thumbprint.clone(),
    };
    let del1 = mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Create(create_del.clone()),
    )
    .await
    .unwrap();
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[0])),
            delegation_id: del1.delegation_id.clone(),
            proof_key_thumbprint: thumbprint.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;

    let del_run_uid = Uuid::new_v4().to_string();
    let del_fence = WriterFence {
        workspace_uid: recovery_ws.to_string(),
        attempt_generation: 1,
    };
    let del_payload = start_run_payload(
        "tengri-web",
        "agents",
        &del_run_uid,
        "step/delegated",
        "delegated run",
        Some(sdk_binding_e1.clone()),
        Some(del1.delegation_id.clone()),
        true,
        true,
        Some(300),
        Some(del_fence.clone()),
    );
    let (del_body, del_exec_req) = delegated_execute(&del_payload, &del1);
    let del_resp = relay.execute(del_exec_req).await.unwrap().into_inner();
    assert!(del_resp.result.is_empty());
    assert!(is_valid_result_reference(&del_resp.result_reference));

    // Recover delegated result over real gRPC using fresh per-RPC DPoP proofs.
    *grpc_peer.lock().unwrap() = policy::BFF_ID.to_owned();
    let del1_clone = del1.clone();
    match recover_execution_with_subject(
        relay_client,
        move |body| Ok(delegated_subject("tengri-web", &del1_clone, body)),
        del_body.clone(),
        Some(sdk_binding_e1.clone()),
        Some(del1.delegation_id.clone()),
        Some(del_fence.clone()),
        false,
        true,
    )
    .await
    {
        RecoveredExecution::SucceededWithBody { result, .. } => {
            let decoded: serde_json::Value = serde_json::from_slice(&result).unwrap();
            assert_eq!(decoded["structuredContent"]["run"]["marker"], SENTINEL);
        }
        other => panic!("expected delegated SucceededWithBody, got {other:?}"),
    }

    // Replayed DPoP proof on GetExecutionResult is rejected Unauthenticated.
    let del_result_req = delegated_result_lookup(
        &del_body,
        &del_resp.result_reference,
        "tengri-web",
        &del1,
        Some(sdk_binding_e1.clone()),
        Some(del_fence.clone()),
    );
    let replayed_wire = del_result_req.get_ref().clone();
    assert!(relay.get_execution_result(del_result_req).await.is_ok());
    let mut replay_req = platform_client::request(replayed_wire);
    replay_req
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    assert_eq!(
        relay
            .get_execution_result(replay_req)
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );

    // Cross-purpose DPoP proof (signed for GetExecution body, submitted to GetExecutionResult) rejected.
    let mut wrong_purpose = delegated_result_lookup(
        &del_body,
        &del_resp.result_reference,
        "tengri-web",
        &del1,
        Some(sdk_binding_e1.clone()),
        Some(del_fence.clone()),
    );
    wrong_purpose.get_mut().subject = delegated_lookup(
        &del_body,
        "tengri-web",
        &del1,
        Some(sdk_binding_e1.clone()),
        None,
        Some(del_fence.clone()),
    )
    .into_inner()
    .subject;
    assert_eq!(
        relay
            .get_execution_result(wrong_purpose)
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );

    // SpiceDB permission revocation denies GetExecution & GetExecutionResult; recover_execution returns Unknown.
    let human_starter = Relationship::new(
        "agents_target",
        AGENTS_TARGET_ID,
        "starter",
        "human",
        &humans[0].0,
    );
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::delete(human_starter.clone())],
        )
        .await
        .unwrap();
    admin_conn
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    assert_eq!(
        relay
            .get_execution_result(delegated_result_lookup(
                &del_body,
                &del_resp.result_reference,
                "tengri-web",
                &del1,
                Some(sdk_binding_e1.clone()),
                Some(del_fence.clone()),
            ))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let del1_revoked_perm = del1.clone();
    assert!(matches!(
        recover_execution_with_subject(
            relay_client,
            move |body| Ok(delegated_subject("tengri-web", &del1_revoked_perm, body)),
            del_body.clone(),
            Some(sdk_binding_e1.clone()),
            Some(del1.delegation_id.clone()),
            Some(del_fence.clone()),
            false,
            true,
        )
        .await,
        RecoveredExecution::Unknown { .. }
    ));
    // Restore permission -> recovery succeeds again.
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::touch(human_starter)],
        )
        .await
        .unwrap();
    admin_conn
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    assert!(
        relay
            .get_execution_result(delegated_result_lookup(
                &del_body,
                &del_resp.result_reference,
                "tengri-web",
                &del1,
                Some(sdk_binding_e1.clone()),
                Some(del_fence.clone()),
            ))
            .await
            .is_ok()
    );

    // Delegation revocation immediately blocks GetExecution & GetExecutionResult.
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Revoke(p::RevokePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[0])),
            delegation_id: del1.delegation_id.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;
    assert_eq!(
        relay
            .get_execution_result(delegated_result_lookup(
                &del_body,
                &del_resp.result_reference,
                "tengri-web",
                &del1,
                Some(sdk_binding_e1.clone()),
                Some(del_fence.clone()),
            ))
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );

    // Runtime epoch rotation (epoch1 -> epoch2): renewed delegation on epoch2 can recover humans[0]'s result,
    // while stale epoch1 binding is denied.
    let epoch2 = Uuid::new_v4();
    admin_conn
        .execute(
            "UPDATE ofz.workspaces SET runtime_epoch=$2 WHERE uid=$1",
            &[&recovery_ws, &epoch2],
        )
        .await
        .unwrap();
    let binding_e2 = p::PlatformBinding {
        service: "tengri".into(),
        id: recovery_ws.to_string(),
        generation: epoch2.to_string(),
    };
    let sdk_binding_e2 = sdk::PlatformBinding {
        service: binding_e2.service.clone(),
        id: binding_e2.id.clone(),
        generation: binding_e2.generation.clone(),
    };
    let mut put_conn_e2 = put_conn.clone();
    put_conn_e2.operation_id = Uuid::new_v4().to_string();
    put_conn_e2.expected_version = 1;
    put_conn_e2.binding = Some(binding_e2.clone());
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::PutConnection(put_conn_e2.clone()),
    )
    .await
    .unwrap();
    let mut create_del2 = create_del.clone();
    create_del2.operation_id = Uuid::new_v4().to_string();
    create_del2.expected_connection_version = 2;
    create_del2.binding = Some(binding_e2.clone());
    create_del2.expires_at_unix_ms = database.state().await.unwrap().now_ms + 300_000;
    let del2 = mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Create(create_del2.clone()),
    )
    .await
    .unwrap();
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[0])),
            delegation_id: del2.delegation_id.clone(),
            proof_key_thumbprint: thumbprint.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;

    assert_eq!(
        relay
            .get_execution_result(delegated_result_lookup(
                &del_body,
                &del_resp.result_reference,
                "tengri-web",
                &del2,
                Some(sdk_binding_e1.clone()),
                Some(del_fence.clone()),
            ))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let recovered_e2 = relay
        .get_execution_result(delegated_result_lookup(
            &del_body,
            &del_resp.result_reference,
            "tengri-web",
            &del2,
            Some(sdk_binding_e2.clone()),
            Some(del_fence.clone()),
        ))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        Sha256::digest(&recovered_e2.result).as_slice(),
        del_resp.result_hash.as_slice()
    );

    // Workspace ownership transfer (humans[0] -> humans[1]): even with full agents grants on the same
    // workspace & epoch2, humans[1] CANNOT read humans[0]'s execution or protected result body (NotFound).
    acknowledge_fixture_archive(admin).await;
    mutations::execute(
        database,
        native,
        ADMIN,
        Command::Relationships(p::WritePolicyRelationshipsRequest {
            workspace_id,
            operation_id: Uuid::new_v4().to_string(),
            administrator: Some(administrators[1].clone()),
            expected_policy_version: database.state().await.unwrap().version,
            relationships: ["starter", "reader"]
                .into_iter()
                .map(|relation| p::PolicyRelationship {
                    resource: Some(agents_resource()),
                    relation: relation.into(),
                    subject_kind: "human".into(),
                    subject_id: humans[1].0.clone(),
                    enabled: true,
                })
                .collect(),
            reason: "Fixture grants for recovery ownership transfer".into(),
        }),
    )
    .await
    .unwrap();
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[
                Update::delete(Relationship::new(
                    "workspace",
                    &recovery_ws.to_string(),
                    "owner",
                    "human",
                    &humans[0].0,
                )),
                Update::touch(Relationship::new(
                    "workspace",
                    &recovery_ws.to_string(),
                    "owner",
                    "human",
                    &humans[1].0,
                )),
            ],
        )
        .await
        .unwrap();
    admin_conn
        .execute(
            "UPDATE ofz.workspaces SET owner_id=$2 WHERE uid=$1",
            &[&recovery_ws, &humans[1].0],
        )
        .await
        .unwrap();
    admin_conn
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();

    let other_conn_id = Uuid::new_v4().to_string();
    let mut other_put = put_conn_e2;
    other_put.operation_id = Uuid::new_v4().to_string();
    other_put.issuer = Some(session(&humans[1]));
    other_put.connection_id = other_conn_id.clone();
    other_put.expected_version = 0;
    other_put.client_reference = format!("{recovery_ws}/agents-recovery-other");
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::PutConnection(other_put),
    )
    .await
    .unwrap();
    let mut other_create = create_del2;
    other_create.operation_id = Uuid::new_v4().to_string();
    other_create.agent_id = Uuid::new_v4().to_string();
    other_create.issuer = Some(session(&humans[1]));
    other_create.connection_id = other_conn_id;
    other_create.expected_connection_version = 1;
    let other_del = mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Create(other_create),
    )
    .await
    .unwrap();
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[1])),
            delegation_id: other_del.delegation_id.clone(),
            proof_key_thumbprint: thumbprint,
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;

    assert_eq!(
        relay
            .get_execution(delegated_lookup(
                &del_body,
                "tengri-web",
                &other_del,
                Some(sdk_binding_e2.clone()),
                None,
                Some(del_fence.clone()),
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );
    assert_eq!(
        relay
            .get_execution_result(delegated_result_lookup(
                &del_body,
                &del_resp.result_reference,
                "tengri-web",
                &other_del,
                Some(sdk_binding_e2),
                Some(del_fence),
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );
}
