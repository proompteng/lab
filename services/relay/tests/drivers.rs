use platform_client::authz::{PlatformConnectionScope, PlatformResource};
use relay::{
    cli::{Cli, CliOperation},
    connector::{Connector, Failure},
    http::{Http, HttpOperation},
    registered::{Operation, RegisteredOperation},
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
use serde_json::json;
use std::{
    fs::{File, TryLockError},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tonic::Code;

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("relay-drivers-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn file(&self, name: &str, value: &str) -> String {
        let path = self.0.join(name);
        std::fs::write(&path, value).unwrap();
        path.to_str().unwrap().to_owned()
    }
    fn child_lock(&self) -> File {
        File::options()
            .read(true)
            .write(true)
            .create_new(true)
            .open(self.0.join("child.lock"))
            .unwrap()
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
fn operation_json() -> serde_json::Value {
    json!({
        "name":"read", "description":"Read fixture records", "action":"fixture.status.read",
        "target":{"name":"Fixture account", "kind":"fixture.account", "id":"fixture/account-one"},
        "read_only":true, "input_schema":{"type":"object", "properties":{"query":{"type":"string", "maxLength":128}}, "required":["query"], "additionalProperties":false}
    })
}
fn operation() -> Operation {
    serde_json::from_value(operation_json()).unwrap()
}
fn failure<T>(result: Result<T, Failure>) -> Failure {
    match result {
        Err(error) => error,
        Ok(_) => panic!("expected driver failure"),
    }
}

async fn assert_descendant_cancelled<T>(
    directory: &Directory,
    child_lock: File,
    task: tokio::task::JoinHandle<T>,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !directory.0.join("started").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("descendant did not report holding the lock");
    assert!(matches!(
        child_lock.try_lock(),
        Err(TryLockError::WouldBlock)
    ));

    task.abort();
    assert!(matches!(task.await, Err(error) if error.is_cancelled()));
    tokio::time::timeout(Duration::from_millis(1200), async {
        loop {
            match child_lock.try_lock() {
                Ok(()) => break,
                Err(TryLockError::WouldBlock) => {
                    tokio::time::sleep(Duration::from_millis(10)).await
                }
                Err(TryLockError::Error(error)) => {
                    panic!("cannot check the descendant lock: {error}")
                }
            }
        }
    })
    .await
    .expect("cancelled process left its descendant holding the lock");
}

fn python() -> String {
    let result = std::process::Command::new("python3")
        .args(["-c", "import sys; print(sys.executable)"])
        .output()
        .unwrap();
    assert!(result.status.success());
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}
fn cli(directory: &Directory, script: &str) -> Cli {
    let script = directory.file("fixture.py", script);
    Cli::new(
        "fixture".into(),
        vec![CliOperation {
            operation: operation(),
            process: relay::process::Profile {
                program: python(),
                arguments: vec![script],
                directory: directory.0.to_str().unwrap().into(),
                environment: Default::default(),
                secret_files: Default::default(),
            },
        }],
    )
    .unwrap()
}

fn mcp(directory: &Directory, mode: &str) -> relay::mcp::Mcp {
    let script = directory.file("mcp.py", include_str!("fixtures/mcp.py"));
    let schema = directory.file(
        "schema.json",
        &serde_json::to_string(&operation().input_schema).unwrap(),
    );
    relay::mcp::Mcp::new(
        "fixture".into(),
        relay::mcp::Transport::Stdio {
            process: relay::process::Profile {
                program: python(),
                arguments: vec![
                    script,
                    schema,
                    mode.into(),
                    directory.0.join("calls.jsonl").to_str().unwrap().into(),
                ],
                directory: directory.0.to_str().unwrap().into(),
                environment: Default::default(),
                secret_files: Default::default(),
            },
        },
        vec![relay::mcp::McpOperation {
            relay_context: false,
            operation: operation(),
            tool: "fixture_read".into(),
            reconcile: None,
        }],
    )
    .unwrap()
}

#[tokio::test]
async fn upstream_mcp_stdio_uses_only_registered_metadata_and_preserves_the_exact_arguments() {
    for mode in ["normal", "unannotated"] {
        let directory = Directory::new();
        let adapter = mcp(&directory, mode);
        assert!(adapter.operations(Some(&[])).is_empty());
        let operations = adapter.operations(None);
        assert_eq!(operations.len(), 1);
        assert_eq!(operations[0].description, "Read fixture records");
        let request = adapter
            .normalize("read", br#"{"query":"literal; $(no shell)"}"#)
            .unwrap();
        let result = adapter
            .execute(&request, None)
            .await
            .unwrap_or_else(|f| panic!("{}", f.status));
        let body: serde_json::Value = serde_json::from_slice(&result.bytes).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body["content"][0]["text"].as_str().unwrap())
                .unwrap(),
            json!({"query":"literal; $(no shell)"})
        );
        assert_eq!(
            std::fs::read_to_string(directory.0.join("calls.jsonl"))
                .unwrap()
                .lines()
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn upstream_mcp_rejects_tool_changes_before_dispatch_and_never_repeats_a_lost_call() {
    for mode in [
        "changed",
        "effectful",
        "destructive",
        "lost",
        "error",
        "oversized",
    ] {
        let directory = Directory::new();
        let adapter = mcp(&directory, mode);
        let result = failure(
            adapter
                .execute(
                    &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                    None,
                )
                .await,
        );
        assert!(!result.status.message().contains("PRIVATE_PROVIDER_TOKEN"));
        let calls = std::fs::read_to_string(directory.0.join("calls.jsonl")).unwrap_or_default();
        if matches!(mode, "changed" | "effectful" | "destructive") {
            assert_eq!(result.status.code(), Code::FailedPrecondition);
            assert!(calls.is_empty());
        } else {
            assert_eq!(calls.lines().count(), 1, "{mode}");
        }
    }
}

#[tokio::test]
async fn upstream_mcp_cancellation_terminates_the_server_and_its_children() {
    let directory = Directory::new();
    let child_lock = directory.child_lock();
    let adapter = mcp(&directory, "hang");
    let task = tokio::spawn(async move {
        adapter
            .execute(
                &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                None,
            )
            .await
    });
    assert_descendant_cancelled(&directory, child_lock, task).await;
}

async fn mcp_http_fixture(
    mode: &'static str,
) -> (HttpFixture, Arc<std::sync::atomic::AtomicUsize>) {
    let effects = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls = effects.clone();
    let fixture=HttpFixture::serve(move |raw| {
        let response=|status:u16,content_type:&str,body:String,session:bool,known_length:bool| {
            let length=if known_length { format!("Content-Length: {}\r\n",body.len()) } else {String::new()};
            let session=if session {"Mcp-Session-Id: fixture-session\r\n"} else {""};
            format!("HTTP/1.1 {status} Fixture\r\nContent-Type: {content_type}\r\n{length}{session}Connection: close\r\n\r\n{body}")
        };
        if raw.starts_with("GET ") { return response(405,"application/json",String::new(),false,true); }
        if raw.starts_with("DELETE ") { return response(204,"application/json",String::new(),false,true); }
        if mode=="auth-expired" { return response(401,"application/json","{}".into(),false,true); }
        if mode=="provider-denied" { return response(403,"application/json","{}".into(),false,true); }
        let input:serde_json::Value=serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
        if input.get("id").is_none() { return response(202,"application/json",String::new(),false,true); }
        let method=input["method"].as_str().unwrap();
        let result=match method {
            "initialize"=>json!({"protocolVersion":input["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}),
            "tools/list"=>{
                let mut schema=operation().input_schema;
                if mode=="changed" { schema["additionalProperties"]=json!(true); }
                let mut tool=json!({"name":"fixture_read","inputSchema":schema,"annotations":{"readOnlyHint":!mode.starts_with("write")}});
                if mode=="write-missing" { tool.as_object_mut().unwrap().remove("annotations"); }
                json!({"tools":[tool]})
            },
            "tools/call"=>{
                calls.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
                if mode=="lost" { return String::new(); }
                if mode=="expired" { return response(404,"application/json","{}".into(),false,true); }
                json!({"isError":false,"content":[{"type":"text","text":if mode.starts_with("oversized") { "x".repeat(262145) } else {input["params"]["arguments"].to_string()}}]})
            },
            _=>panic!("unexpected MCP method {method}"),
        };
        let message=json!({"jsonrpc":"2.0","id":input["id"],"result":result}).to_string();
        let sse=mode=="sse"||mode=="oversized-sse";
        let body=if sse {format!("event: message\ndata: {message}\n\n")} else {message};
        response(200,if sse {"text/event-stream"} else {"application/json"},body,true,mode!="oversized-stream")
    }).await;
    (fixture, effects)
}

fn mcp_http(fixture: &HttpFixture, token: Option<String>) -> relay::mcp::Mcp {
    mcp_http_operation(fixture, token, false)
}
fn mcp_http_operation(
    fixture: &HttpFixture,
    token: Option<String>,
    write: bool,
) -> relay::mcp::Mcp {
    relay::mcp::Mcp::new(
        "fixture".into(),
        relay::mcp::Transport::Http {
            endpoint: fixture.endpoint.clone(),
            ca_file: Some(
                fixture
                    .directory
                    .0
                    .join("cert.pem")
                    .to_str()
                    .unwrap()
                    .into(),
            ),
            authentication: token
                .map(|path| relay::credentials::Authentication::BearerFile { path })
                .unwrap_or(relay::credentials::Authentication::None),
        },
        vec![relay::mcp::McpOperation {
            relay_context: write,
            operation: Operation {
                read_only: !write,
                ..operation()
            },
            tool: "fixture_read".into(),
            reconcile: None,
        }],
    )
    .unwrap()
}

#[tokio::test]
async fn upstream_mcp_http_handles_json_and_sse_and_rotates_projected_credentials() {
    for mode in ["normal", "sse"] {
        let (fixture, effects) = mcp_http_fixture(mode).await;
        let token = fixture.directory.file("token", "first");
        let adapter = mcp_http(&fixture, Some(token.clone()));
        for value in ["first", "second"] {
            std::fs::write(&token, value).unwrap();
            let output = adapter
                .execute(
                    &adapter
                        .normalize(
                            "read",
                            br#"{"query":"literal&url=https://attacker.invalid/"}"#,
                        )
                        .unwrap(),
                    None,
                )
                .await
                .unwrap_or_else(|f| panic!("{mode}: {}", f.status));
            let body: serde_json::Value = serde_json::from_slice(&output.bytes).unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(
                    body["content"][0]["text"].as_str().unwrap()
                )
                .unwrap()["query"],
                "literal&url=https://attacker.invalid/"
            );
        }
        assert_eq!(effects.load(std::sync::atomic::Ordering::SeqCst), 2);
        let requests = fixture.requests.lock().unwrap().clone();
        assert!(
            requests
                .iter()
                .any(|request| request.contains("authorization: Bearer first"))
        );
        assert!(
            requests
                .iter()
                .any(|request| request.contains("authorization: Bearer second"))
        );
    }
}

#[tokio::test]
async fn upstream_mcp_http_bounds_json_and_sse_and_never_replays_expired_or_lost_calls() {
    for mode in [
        "changed",
        "expired",
        "lost",
        "oversized",
        "oversized-stream",
        "oversized-sse",
    ] {
        let (fixture, effects) = mcp_http_fixture(mode).await;
        let adapter = mcp_http(&fixture, None);
        let error = failure(
            adapter
                .execute(
                    &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                    None,
                )
                .await,
        );
        if mode == "changed" {
            assert_eq!(error.status.code(), Code::FailedPrecondition);
        }
        assert_eq!(
            effects.load(std::sync::atomic::Ordering::SeqCst),
            usize::from(mode != "changed"),
            "{mode}"
        );
    }
}

#[tokio::test]
async fn upstream_mcp_provider_authentication_and_permission_failures_remain_distinct() {
    for (mode, code) in [
        ("auth-expired", Code::FailedPrecondition),
        ("provider-denied", Code::PermissionDenied),
    ] {
        let (fixture, effects) = mcp_http_fixture(mode).await;
        let adapter = mcp_http(&fixture, None);
        let error = failure(
            adapter
                .execute(
                    &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                    None,
                )
                .await,
        );
        assert_eq!(error.status.code(), code, "{mode}: {}", error.status);
        assert_eq!(effects.load(std::sync::atomic::Ordering::SeqCst), 0);
    }
}

#[test]
fn registration_and_discovery_are_bound_to_declared_policy_and_local_schemas() {
    let definition = operation();
    let registered = RegisteredOperation::new(definition.clone()).unwrap();
    assert!(registered.discovery("fixture", Some(&[])).is_none());
    let mut scope = PlatformConnectionScope {
        actions: vec![definition.action.clone()],
        resource: Some(PlatformResource {
            kind: definition.target.kind.clone(),
            id: "fixture/account-two".into(),
            target: String::new(),
        }),
        ..Default::default()
    };
    assert!(
        registered
            .discovery("fixture", Some(&[scope.clone()]))
            .is_none()
    );
    scope.resource.as_mut().unwrap().id = definition.target.id.clone();
    assert_eq!(
        registered
            .discovery("fixture", Some(&[scope]))
            .unwrap()
            .targets[0]
            .name,
        "Fixture account"
    );
    assert_eq!(
        registered
            .normalize(br#"{"query":"ok","endpoint":"https://attacker.invalid/"}"#)
            .unwrap_err()
            .code(),
        Code::InvalidArgument
    );
    assert_eq!(
        registered.normalize(br#"{"query":42}"#).unwrap_err().code(),
        Code::InvalidArgument
    );
    let mut external = definition;
    external.input_schema = json!({"type":"object","additionalProperties":false,"properties":{"query":{"$ref":"file:///etc/passwd"}}});
    assert!(RegisteredOperation::new(external).is_err());
    for path in [
        "//attacker.invalid/path",
        "https://attacker.invalid/path",
        "/read?token=secret",
        "/read#fragment",
    ] {
        let config = json!({"version":1,"connectors":[{"type":"http","id":"fixture","endpoint":"https://example.test/","operations":[{"operation":operation_json(),"method":"GET","path":path}]}]});
        assert!(relay::config::Config::parse(&serde_json::to_vec(&config).unwrap()).is_err());
    }
}

#[tokio::test]
async fn cli_treats_arguments_as_json_and_clears_ambient_credentials() {
    let directory = Directory::new();
    let adapter = cli(
        &directory,
        "import json,os,sys\nvalue=json.load(sys.stdin)\nprint(json.dumps({'query':value['query'],'environment':dict(os.environ)}))\n",
    );
    let query = "$(touch /tmp/relay-injected); --endpoint=https://attacker.invalid/";
    let request = adapter
        .normalize(
            "read",
            &serde_json::to_vec(&json!({"query":query})).unwrap(),
        )
        .unwrap();
    let result = adapter
        .execute(&request, None)
        .await
        .unwrap_or_else(|f| panic!("{}", f.status));
    let value: serde_json::Value = serde_json::from_slice(&result.bytes).unwrap();
    assert_eq!(value["query"], query);
    let keys: Vec<_> = value["environment"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    // Python and macOS may add locale metadata after exec; ambient service credentials stay absent.
    assert!(
        keys.iter().all(|key| *key == "LC_CTYPE"
            || (cfg!(target_os = "macos") && *key == "__CF_USER_TEXT_ENCODING")),
        "{keys:?}"
    );
    assert_eq!(request.resources[0].id, "fixture/account-one");
}

#[tokio::test]
async fn cli_preserves_process_failures_and_rejects_unbounded_or_invalid_output() {
    for (script, code) in [
        ("import sys\nsys.exit(7)\n", Code::Unavailable),
        ("print('not json')\n", Code::DataLoss),
        ("print('x'*262145)\n", Code::ResourceExhausted),
        (
            "import sys\nsys.stderr.write('x'*262145)\n",
            Code::ResourceExhausted,
        ),
    ] {
        let directory = Directory::new();
        let adapter = cli(&directory, script);
        let request = adapter.normalize("read", br#"{"query":"ok"}"#).unwrap();
        assert_eq!(
            failure(adapter.execute(&request, None).await).status.code(),
            code
        );
    }
}

#[tokio::test]
async fn cli_cancellation_terminates_descendants() {
    let directory = Directory::new();
    let child_lock = directory.child_lock();
    let adapter = cli(
        &directory,
        r#"import fcntl, os, time
if os.fork() == 0:
    with open('child.lock', 'r+') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        open('started', 'w').close()
        time.sleep(6)
else:
    time.sleep(30)
"#,
    );
    let request = adapter.normalize("read", br#"{"query":"ok"}"#).unwrap();
    let task = tokio::spawn(async move { adapter.execute(&request, None).await });
    assert_descendant_cancelled(&directory, child_lock, task).await;
}

#[tokio::test]
async fn cli_rotates_projected_credentials_without_changing_operation_identity() {
    let directory = Directory::new();
    let token = directory.file("token", "first");
    let script = directory.file("fixture.py", "import json,os,sys\njson.load(sys.stdin)\nprint(json.dumps({'token':os.environ['FIXTURE_TOKEN']}))\n");
    let adapter = Cli::new(
        "fixture".into(),
        vec![CliOperation {
            operation: operation(),
            process: relay::process::Profile {
                program: python(),
                arguments: vec![script],
                directory: directory.0.to_str().unwrap().into(),
                environment: Default::default(),
                secret_files: std::collections::BTreeMap::from([(
                    "FIXTURE_TOKEN".into(),
                    token.clone(),
                )]),
            },
        }],
    )
    .unwrap();
    for value in ["first", "second"] {
        std::fs::write(&token, value).unwrap();
        let result = adapter
            .execute(
                &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                None,
            )
            .await
            .unwrap_or_else(|f| panic!("{}", f.status));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&result.bytes).unwrap()["token"],
            value
        );
    }
}

struct HttpFixture {
    directory: Directory,
    endpoint: String,
    requests: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for HttpFixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl HttpFixture {
    async fn new(status: u16, body: String, headers: &str, known_length: bool) -> Self {
        let length = if known_length {
            format!("Content-Length: {}\r\n", body.len())
        } else {
            String::new()
        };
        let response = format!(
            "HTTP/1.1 {status} Fixture\r\n{length}Content-Type: application/json\r\nConnection: close\r\n{headers}\r\n{body}"
        );
        Self::serve(move |_| response.clone()).await
    }
    async fn serve(respond: impl Fn(&str) -> String + Send + 'static) -> Self {
        let directory = Directory::new();
        let cert = directory.0.join("cert.pem");
        let key = directory.0.join("key.pem");
        let output = std::process::Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
                "-addext",
                "subjectAltName=DNS:localhost",
                "-addext",
                "basicConstraints=critical,CA:FALSE",
                "-addext",
                "extendedKeyUsage=serverAuth",
                "-keyout",
            ])
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .output()
            .unwrap();
        assert!(output.status.success());
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let config = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from_pem_slice(&std::fs::read(&cert).unwrap()).unwrap()],
                PrivateKeyDer::from_pem_slice(&std::fs::read(&key).unwrap()).unwrap(),
            )
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!(
            "https://localhost:{}/",
            listener.local_addr().unwrap().port()
        );
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = requests.clone();
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let mut socket = acceptor.accept(socket).await.unwrap();
                let mut request = Vec::new();
                loop {
                    let mut byte = [0];
                    if socket.read(&mut byte).await.unwrap() == 0 {
                        break;
                    }
                    request.push(byte[0]);
                    if request.ends_with(b"\r\n\r\n") {
                        break;
                    }
                }
                let content_length = String::from_utf8_lossy(&request)
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or_default();
                assert!(content_length <= 16_384);
                let mut body = vec![0; content_length];
                socket.read_exact(&mut body).await.unwrap();
                request.extend(body);
                let request = String::from_utf8(request).unwrap();
                captured.lock().unwrap().push(request.clone());
                let response = respond(&request);
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        Self {
            directory,
            endpoint,
            requests,
            task,
        }
    }
    fn adapter(&self, token: Option<String>) -> Http {
        Http::new(
            "fixture".into(),
            &self.endpoint,
            Some(self.directory.0.join("cert.pem").to_str().unwrap()),
            token
                .map(|path| relay::credentials::Authentication::BearerFile { path })
                .unwrap_or(relay::credentials::Authentication::None),
            vec![HttpOperation {
                operation: operation(),
                method: relay::http::Method::Get,
                path: "/records".into(),
            }],
        )
        .unwrap()
    }
}

#[tokio::test]
async fn http_encodes_query_values_rotates_credentials_and_never_follows_redirects() {
    let fixture = HttpFixture::new(200, "{\"items\":[]}".into(), "", true).await;
    let token = fixture.directory.file("token", "first");
    let adapter = fixture.adapter(Some(token.clone()));
    for value in ["first", "second"] {
        std::fs::write(&token, value).unwrap();
        let result = adapter
            .execute(
                &adapter
                    .normalize("read", br#"{"query":"a&url=https://attacker.invalid/"}"#)
                    .unwrap(),
                None,
            )
            .await
            .unwrap_or_else(|f| panic!("{}", f.status));
        assert_eq!(result.upstream_status, 200);
    }
    let requests = fixture.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].starts_with(
        "GET /records?query=a%26url%3Dhttps%3A%2F%2Fattacker.invalid%2F HTTP/1.1\r\n"
    ));
    assert!(requests[0].contains("authorization: Bearer first\r\n"));
    assert!(requests[1].contains("authorization: Bearer second\r\n"));
    let redirect =
        HttpFixture::new(302, "{}".into(), "Location: /another-endpoint\r\n", true).await;
    let adapter = redirect.adapter(None);
    assert_eq!(
        failure(
            adapter
                .execute(
                    &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                    None
                )
                .await
        )
        .upstream_status,
        302
    );
    assert_eq!(redirect.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn http_preserves_upstream_failures_and_enforces_output_budget() {
    for (status, body, code) in [
        (401, "{}".into(), Code::FailedPrecondition),
        (403, "{}".into(), Code::PermissionDenied),
        (503, "{}".into(), Code::Unavailable),
        (200, "x".repeat(262145), Code::ResourceExhausted),
    ] {
        let fixture = HttpFixture::new(status, body, "", true).await;
        let adapter = fixture.adapter(None);
        let error = failure(
            adapter
                .execute(
                    &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                    None,
                )
                .await,
        );
        assert_eq!(error.status.code(), code);
        assert_eq!(error.upstream_status, u32::from(status));
        assert_eq!(fixture.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn http_sends_validated_json_to_the_fixed_post_operation_and_bounds_streamed_bodies() {
    let fixture = HttpFixture::new(200, "{}".into(), "", false).await;
    let adapter = Http::new(
        "fixture".into(),
        &fixture.endpoint,
        Some(fixture.directory.0.join("cert.pem").to_str().unwrap()),
        relay::credentials::Authentication::None,
        vec![HttpOperation {
            operation: operation(),
            method: relay::http::Method::Post,
            path: "/search".into(),
        }],
    )
    .unwrap();
    adapter
        .execute(
            &adapter
                .normalize("read", br#"{"query":"url=https://attacker.invalid/"}"#)
                .unwrap(),
            None,
        )
        .await
        .unwrap_or_else(|f| panic!("{}", f.status));
    let request = fixture.requests.lock().unwrap()[0].clone();
    assert!(request.starts_with("POST /search HTTP/1.1\r\n"));
    assert!(request.ends_with("{\"query\":\"url=https://attacker.invalid/\"}"));
    let oversized = HttpFixture::new(200, "x".repeat(262145), "", false).await;
    let adapter = oversized.adapter(None);
    assert_eq!(
        failure(
            adapter
                .execute(
                    &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
                    None
                )
                .await
        )
        .status
        .code(),
        Code::ResourceExhausted
    );
}

#[tokio::test]
async fn cli_deadline_terminates_a_silent_process() {
    let directory = Directory::new();
    let adapter = cli(&directory, "import time\ntime.sleep(30)\n");
    let started = std::time::Instant::now();
    let result = adapter
        .execute(
            &adapter.normalize("read", br#"{"query":"ok"}"#).unwrap(),
            None,
        )
        .await;
    assert_eq!(failure(result).status.code(), Code::DeadlineExceeded);
    assert!(started.elapsed() < Duration::from_secs(15));
}

#[tokio::test]
async fn oauth_connector_startup_requires_its_exact_ofz_profile_and_destination() {
    use platform_client::authz::{GetPlatformConfigurationResponse, RegisteredProviderProfile};
    let profile = RegisteredProviderProfile {
        id: "inventory".into(),
        connector_id: "fixture".into(),
        destination: "https://provider.example/".into(),
    };
    for (profiles, allowed) in [
        (Vec::new(), false),
        (
            vec![RegisteredProviderProfile {
                connector_id: "other".into(),
                ..profile.clone()
            }],
            false,
        ),
        (
            vec![RegisteredProviderProfile {
                destination: "https://other.example/".into(),
                ..profile.clone()
            }],
            false,
        ),
        (vec![profile], true),
    ] {
        let connector = Http::new(
            "fixture".into(),
            "https://provider.example/",
            None,
            relay::credentials::Authentication::Oauth2 {
                profile: "inventory".into(),
            },
            vec![HttpOperation {
                operation: operation(),
                method: relay::http::Method::Get,
                path: "/records".into(),
            }],
        )
        .unwrap();
        let result = relay::service::Service::new(
            GetPlatformConfigurationResponse {
                provider_profiles: profiles,
                ..Default::default()
            },
            vec![Box::new(connector)],
            tonic::transport::Endpoint::from_static("http://localhost:1").connect_lazy(),
        );
        assert_eq!(result.is_ok(), allowed);
    }
}

#[tokio::test]
async fn mutations_require_declared_write_semantics_and_authenticated_invocation_context() {
    for mode in ["write", "write-missing", "normal"] {
        let (fixture, effects) = mcp_http_fixture(mode).await;
        let token = fixture.directory.file("token", "fixture-token");
        let adapter = mcp_http_operation(&fixture, Some(token), true);
        assert!(!adapter.operations(None)[0].read_only);
        let mut request = adapter.normalize("read", br#"{"query":"task"}"#).unwrap();
        request.invocation = Some(relay::connector::Invocation {
            operation_id: uuid::Uuid::new_v4().to_string(),
            client_service: "opencode".into(),
            actor: "workload:fixture".into(),
            authorization_receipt_id: uuid::Uuid::new_v4().to_string(),
            action: request.action.clone(),
            resources: request.resources.clone(),
        });
        let result = adapter.execute(&request, None).await;
        if mode == "write" {
            result.unwrap_or_else(|f| panic!("{}", f.status));
            assert_eq!(effects.load(std::sync::atomic::Ordering::SeqCst), 1);
            let requests = fixture.requests.lock().unwrap();
            let body: serde_json::Value = requests
                .iter()
                .filter_map(|raw| {
                    let value: serde_json::Value =
                        serde_json::from_str(raw.split_once("\r\n\r\n")?.1).ok()?;
                    (value["method"] == "tools/call").then_some(value)
                })
                .next()
                .unwrap();
            assert_eq!(
                body["params"]["_meta"]["io.proompteng.relay"],
                serde_json::to_value(&request.invocation).unwrap()
            );
        } else {
            assert_eq!(failure(result).status.code(), Code::FailedPrecondition);
            assert_eq!(effects.load(std::sync::atomic::Ordering::SeqCst), 0);
        }
    }
}

fn agents_start_and_get_operations(
    retention_seconds: u64,
    reconcile: Option<relay::mcp::Reconciliation>,
) -> Vec<relay::mcp::McpOperation> {
    let target = relay::registered::Target {
        name: "Lab agents".into(),
        kind: "agents.target".into(),
        id: "agents/lab".into(),
    };
    vec![
        relay::mcp::McpOperation {
            operation: Operation {
                name: "start_run".into(),
                description: "Start one AgentRun".into(),
                action: "agents.runs.start".into(),
                target: target.clone(),
                read_only: false,
                input_schema: json!({
                    "type": "object",
                    "properties": { "task": { "type": "string", "minLength": 1 } },
                    "required": ["task"],
                    "additionalProperties": false
                }),
                result_recovery: Some(relay::registered::ResultRecoveryPolicy {
                    retention_seconds,
                    max_result_bytes: platform_client::MAX_PROTECTED_RESULT_BYTES,
                }),
            },
            tool: "start_run".into(),
            relay_context: true,
            reconcile,
        },
        relay::mcp::McpOperation {
            operation: Operation {
                name: "get_run".into(),
                description: "Read AgentRun state".into(),
                action: "agents.runs.read".into(),
                target,
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": { "runId": { "type": "string" } },
                    "required": ["runId"],
                    "additionalProperties": false
                }),
                result_recovery: None,
            },
            tool: "get_run".into(),
            relay_context: true,
            reconcile: None,
        },
    ]
}

#[test]
fn opt_in_result_recovery_and_narrow_reconciliation_reject_unsafe_registrations() {
    for invalid_policy in [
        relay::registered::ResultRecoveryPolicy {
            retention_seconds: 0,
            max_result_bytes: 1024,
        },
        relay::registered::ResultRecoveryPolicy {
            retention_seconds: platform_client::MAX_RESULT_RETENTION_SECS + 1,
            max_result_bytes: 1024,
        },
        relay::registered::ResultRecoveryPolicy {
            retention_seconds: 60,
            max_result_bytes: 0,
        },
        relay::registered::ResultRecoveryPolicy {
            retention_seconds: 60,
            max_result_bytes: platform_client::MAX_PROTECTED_RESULT_BYTES + 1,
        },
    ] {
        let mut def = operation();
        def.result_recovery = Some(invalid_policy);
        assert!(RegisteredOperation::new(def).is_err());
    }

    let transport = relay::mcp::Transport::Http {
        endpoint: "https://agents.example.test/mcp/relay/lab".into(),
        ca_file: None,
        authentication: relay::credentials::Authentication::BearerFile {
            path: "/var/run/relay/token".into(),
        },
    };
    let valid_ops = agents_start_and_get_operations(
        300,
        Some(relay::mcp::Reconciliation::AgentsStartRun {
            tool: "get_run".into(),
        }),
    );
    let adapter = relay::mcp::Mcp::new("agents".into(), transport.clone(), valid_ops.clone())
        .expect("narrowly typed agents start_run reconciliation should validate");
    assert_eq!(
        adapter.reconciliation_spec("start_run"),
        Some(relay::connector::ReconciliationSpec {
            action: "agents.runs.read".into()
        })
    );
    assert_eq!(adapter.reconciliation_spec("get_run"), None);
    assert!(adapter.result_recovery("start_run").is_some());
    assert!(adapter.result_recovery("get_run").is_none());

    // Wrong readback tool name fails closed.
    let wrong_tool = agents_start_and_get_operations(
        300,
        Some(relay::mcp::Reconciliation::AgentsStartRun {
            tool: "list_runs".into(),
        }),
    );
    assert!(relay::mcp::Mcp::new("agents".into(), transport.clone(), wrong_tool).is_err());

    // Missing paired read-only get_run operation fails closed.
    let missing_reader = vec![valid_ops[0].clone()];
    assert!(relay::mcp::Mcp::new("agents".into(), transport.clone(), missing_reader).is_err());

    // Effectful readback tool fails closed.
    let mut non_readonly_reader = valid_ops.clone();
    non_readonly_reader[1].operation.read_only = false;
    assert!(relay::mcp::Mcp::new("agents".into(), transport.clone(), non_readonly_reader).is_err());

    // Mismatched target ID fails closed.
    let mut wrong_target = valid_ops.clone();
    wrong_target[1].operation.target.id = "agents/other".into();
    assert!(relay::mcp::Mcp::new("agents".into(), transport.clone(), wrong_target).is_err());

    // Wrong operation name fails closed.
    let mut wrong_name = valid_ops;
    wrong_name[0].operation.name = "cancel_run".into();
    assert!(relay::mcp::Mcp::new("agents".into(), transport, wrong_name).is_err());
}

#[tokio::test]
async fn upstream_mcp_agents_start_run_reconciliation_observes_without_repeating_write() {
    let start_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let get_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mode = Arc::new(Mutex::new("running"));
    let expected_op = "11111111-1111-4111-8111-111111111111";
    let start_schema = agents_start_and_get_operations(300, None)[0]
        .operation
        .input_schema
        .clone();
    let get_schema = agents_start_and_get_operations(300, None)[1]
        .operation
        .input_schema
        .clone();

    let start_counter = start_calls.clone();
    let get_counter = get_calls.clone();
    let shared_mode = mode.clone();
    let fixture = HttpFixture::serve(move |raw| {
        let response = |status: u16, body: String| {
            format!(
                "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nMcp-Session-Id: fixture-session\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
        };
        if raw.starts_with("GET ") {
            return response(405, String::new());
        }
        if raw.starts_with("DELETE ") {
            return response(204, String::new());
        }
        let input: serde_json::Value =
            serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
        if input.get("id").is_none() {
            return response(202, String::new());
        }
        let result = match input["method"].as_str().unwrap() {
            "initialize" => json!({
                "protocolVersion": input["params"]["protocolVersion"],
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "agents-fixture", "version": "1" }
            }),
            "tools/list" => json!({
                "tools": [
                    { "name": "start_run", "inputSchema": start_schema, "annotations": { "readOnlyHint": false } },
                    { "name": "get_run", "inputSchema": get_schema, "annotations": { "readOnlyHint": true } }
                ]
            }),
            "tools/call" => match input["params"]["name"].as_str().unwrap() {
                "start_run" => {
                    start_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    return String::new();
                }
                "get_run" => {
                    get_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let current = *shared_mode.lock().unwrap();
                    if current == "lost" {
                        return String::new();
                    }
                    if current == "error" {
                        json!({ "isError": true, "content": [{ "type": "text", "text": "run not found" }] })
                    } else {
                        let (run_id, status) = match current {
                            "running" => (expected_op, "Running"),
                            "rejected" => (expected_op, "Rejected"),
                            "unconfirmed" => (expected_op, "Unconfirmed"),
                            "wrong-run" => ("22222222-2222-4222-8222-222222222222", "Running"),
                            _ => unreachable!(),
                        };
                        json!({
                            "isError": false,
                            "content": [{ "type": "text", "text": "Lab agents" }],
                            "structuredContent": {
                                "kind": "agent-run",
                                "targetId": "agents/lab",
                                "run": { "runId": run_id, "status": status }
                            }
                        })
                    }
                }
                other => panic!("unexpected MCP tool {other}"),
            },
            other => panic!("unexpected MCP method {other}"),
        };
        response(
            200,
            json!({ "jsonrpc": "2.0", "id": input["id"], "result": result }).to_string(),
        )
    })
    .await;

    let token = fixture.directory.file("token", "fixture-spiffe-jwt");
    let adapter = relay::mcp::Mcp::new(
        "agents".into(),
        relay::mcp::Transport::Http {
            endpoint: fixture.endpoint.clone(),
            ca_file: Some(
                fixture
                    .directory
                    .0
                    .join("cert.pem")
                    .to_str()
                    .unwrap()
                    .into(),
            ),
            authentication: relay::credentials::Authentication::BearerFile { path: token },
        },
        agents_start_and_get_operations(
            300,
            Some(relay::mcp::Reconciliation::AgentsStartRun {
                tool: "get_run".into(),
            }),
        ),
    )
    .unwrap();

    let mut normalized = adapter
        .normalize("start_run", br#"{"task":"durable test"}"#)
        .unwrap();
    normalized.invocation = Some(relay::connector::Invocation {
        operation_id: uuid::Uuid::new_v4().to_string(),
        client_service: "opencode".into(),
        actor: "workload:fixture".into(),
        authorization_receipt_id: uuid::Uuid::new_v4().to_string(),
        action: "agents.runs.read".into(),
        resources: normalized.resources.clone(),
    });

    for (case, expect_kind) in [
        ("running", "succeeded"),
        ("rejected", "failed"),
        ("unconfirmed", "unconfirmed"),
        ("wrong-run", "unconfirmed"),
        ("error", "unconfirmed"),
        ("lost", "unconfirmed"),
    ] {
        *mode.lock().unwrap() = case;
        let outcome = adapter
            .reconcile("start_run", expected_op, &normalized, None)
            .await
            .unwrap_or_else(|err| panic!("{case}: {}", err.status));
        match (expect_kind, outcome) {
            ("succeeded", relay::connector::ReconciliationOutcome::ConfirmedSucceeded(out)) => {
                let parsed: serde_json::Value = serde_json::from_slice(&out.bytes).unwrap();
                assert_eq!(parsed["structuredContent"]["run"]["runId"], expected_op);
                assert_eq!(parsed["structuredContent"]["run"]["status"], "Running");
            }
            (
                "failed",
                relay::connector::ReconciliationOutcome::ConfirmedFailed { upstream_status: 0 },
            ) => {}
            ("unconfirmed", relay::connector::ReconciliationOutcome::Unconfirmed) => {}
            _ => panic!("unexpected reconciliation classification for {case}"),
        }
    }
    assert_eq!(start_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(get_calls.load(std::sync::atomic::Ordering::SeqCst), 6);
}
