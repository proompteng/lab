use super::*;
use chrono::Utc;
use http::{Request, Response};
use kube::{Client, ResourceExt, client::Body};
use std::{
    net::TcpListener,
    process::{Child, Command, Stdio},
};

fn fixture() -> ControlPlane {
    let mut agent = crate::grpc::tests::provisional_terminal_test_agent(Utc::now());
    agent.spec.desired_state = crate::crd::MicroVMDesiredState::Sleeping;
    agent.status = Some(crate::crd::MicroVMStatus {
        phase: crate::crd::MicroVMPhase::Sleeping,
        ..Default::default()
    });
    fixture_with_agent(agent)
}

fn fixture_with_agent(mut agent: crate::crd::MicroVM) -> ControlPlane {
    let (service, mut handle) = tower_test::mock::pair::<Request<Body>, Response<Body>>();
    tokio::spawn(async move {
        agent.metadata.resource_version = Some("1".into());
        let mut version = 1;
        while let Some((request, response)) = handle.next_request().await {
            if request.method() == http::Method::PATCH {
                let patch: serde_json::Value =
                    serde_json::from_slice(&request.into_body().collect_bytes().await.unwrap())
                        .unwrap();
                assert_eq!(patch["metadata"]["uid"], agent.uid().unwrap());
                assert_eq!(
                    patch["metadata"]["resourceVersion"],
                    agent.resource_version().unwrap()
                );
                let annotations = patch["metadata"]["annotations"].as_object().expect(
                    "only the run fence and agent work timestamp can mutate in this fixture",
                );
                assert!(
                    annotations.keys().all(|key| {
                        key == crate::activity::ACTIVE_RUN_ANNOTATION
                            || key == crate::activity::LAST_AGENT_WORK_ANNOTATION
                    }),
                    "unexpected annotation keys: {annotations:?}"
                );
                let value = annotations
                    .get(crate::activity::ACTIVE_RUN_ANNOTATION)
                    .unwrap();
                if let Some(value) = value.as_str() {
                    agent
                        .annotations_mut()
                        .insert(crate::activity::ACTIVE_RUN_ANNOTATION.into(), value.into());
                } else {
                    assert!(value.is_null());
                    agent
                        .annotations_mut()
                        .remove(crate::activity::ACTIVE_RUN_ANNOTATION);
                }
                if let Some(work_at) = annotations
                    .get(crate::activity::LAST_AGENT_WORK_ANNOTATION)
                    .and_then(serde_json::Value::as_str)
                {
                    agent.annotations_mut().insert(
                        crate::activity::LAST_AGENT_WORK_ANNOTATION.into(),
                        work_at.into(),
                    );
                }
                version += 1;
                agent.metadata.resource_version = Some(version.to_string());
            } else {
                assert_eq!(
                    request.method(),
                    http::Method::GET,
                    "the sleeping fixture cannot dispatch guest effects"
                );
            }
            response.send_response(
                Response::builder()
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&agent).unwrap()))
                    .unwrap(),
            );
        }
    });
    crate::grpc::tests::test_control_plane(Client::new(service, "tengri"))
}

fn input() -> Input {
    Input {
        id: Uuid::new_v4().to_string(),
        agent_id: "agent-current".into(),
        thread_id: "thread-fixture".into(),
        text: "fixture".into(),
        model: "fixture".into(),
        reasoning_effort: "low".into(),
        fast_mode: None,
        images: vec![],
    }
}

fn principal() -> Principal {
    let agent = crate::grpc::tests::provisional_terminal_test_agent(Utc::now());
    Principal::fixture(
        &agent.spec.owner_hash,
        &agent.uid().unwrap(),
        crate::ofz::proto::Action::CodexControl,
    )
}

#[tokio::test]
async fn status_reads_accept_delayed_authorized_responses() {
    let connections = Arc::new(std::sync::Mutex::new(BTreeSet::new()));
    let observed_connections = connections.clone();
    let router = axum::Router::new().route(
        "/{handler}",
        axum::routing::post({
            let connections = observed_connections.clone();
            move |axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<
                std::net::SocketAddr,
            >,
                  axum::extract::Path(handler): axum::extract::Path<String>,
                  axum::Json(query): axum::Json<Query>| {
                connections.lock().unwrap().insert(peer);
                async move {
                    let key = query.run_id.clone();
                    let now = crate::ofz::now_ms().unwrap();
                    assert!(query.expires_at_ms > now && query.expires_at_ms <= now + 2000);
                    assert_eq!(query.owner_hash, principal().owner_hash);
                    assert_eq!(query.workspace_uid, principal().context.workspace_uid);
                    let value = if handler == "active" {
                        serde_json::json!([])
                    } else {
                        assert_eq!(key, query.run_id);
                        serde_json::to_value(Snapshot {
                            run_id: key,
                            agent_id: "agent-current".into(),
                            thread_id: "thread-fixture".into(),
                            owner_hash: query.owner_hash,
                            workspace_uid: query.workspace_uid,
                            digest: "fixture".into(),
                            state: State::Succeeded {
                                turn_id: "turn-fixture".into(),
                            },
                        })
                        .unwrap()
                    };
                    tokio::time::sleep(Duration::from_secs(6)).await;
                    ([("x-restate-id", "inv_delayed-read")], axum::Json(value))
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap()
    });
    let output = tokio::time::timeout(
        Duration::from_secs(15),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .kill_on_drop(true)
            .args([
                "--exact",
                "runs::tests::delayed_status_read_child",
                "--ignored",
                "--nocapture",
            ])
            .env("TENGRI_RUN_READER", format!("http://{address}"))
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    server.abort();
    assert_eq!(
        connections.lock().unwrap().len(),
        1,
        "run reads must reuse the existing ingress connection"
    );
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
#[ignore = "child process for the isolated status response deadline test"]
async fn delayed_status_read_child() {
    assert!(active(&principal(), "").await.unwrap().is_empty());
    let id = Uuid::new_v4().to_string();
    let snapshot = read(&principal(), &id, None).await.unwrap();
    assert_eq!(snapshot.run_id, id);
    assert!(matches!(snapshot.state, State::Succeeded { .. }));
}

#[test]
fn active_run_request_preserves_existing_wire_shape_without_a_filter() {
    use prost::Message;
    let previous = crate::grpc::proto::GetAgentRequest {
        id: "agent-current".into(),
    }
    .encode_to_vec();
    let request =
        crate::grpc::proto::GetActiveCodexRunsRequest::decode(previous.as_slice()).unwrap();
    assert_eq!(request.id, "agent-current");
    assert!(request.thread_id.is_empty());
    assert_eq!(request.encode_to_vec(), previous);
}

#[tokio::test]
async fn active_recovery_isolates_conversations_without_hiding_selected_failures() {
    let router = axum::Router::new().route(
        "/{handler}",
        axum::routing::post({
            move |axum::extract::Path(handler): axum::extract::Path<String>,
                  axum::Json(query): axum::Json<Query>| {
                async move {
                    let key = query.run_id.clone();
                    let (status, value) = if handler == "active" {
                        (
                            200,
                            serde_json::json!([
                                Claim {
                                    workspace_uid: query.workspace_uid.clone(),
                                    owner_hash: query.owner_hash.clone(),
                                    thread_id: "thread-working".into(),
                                    run_id: "run-working".into(),
                                },
                                Claim {
                                    workspace_uid: query.workspace_uid.clone(),
                                    owner_hash: query.owner_hash.clone(),
                                    thread_id: "thread-unavailable".into(),
                                    run_id: "run-unavailable".into(),
                                },
                                Claim {
                                    workspace_uid: query.workspace_uid.clone(),
                                    owner_hash: "b".repeat(64),
                                    thread_id: "collaborator-thread".into(),
                                    run_id: "foreign-run".into(),
                                },
                            ]),
                        )
                    } else if key == "run-working" {
                        (
                            200,
                            serde_json::to_value(Snapshot {
                                run_id: key,
                                agent_id: "agent-current".into(),
                                thread_id: "thread-working".into(),
                                owner_hash: query.owner_hash,
                                workspace_uid: query.workspace_uid,
                                digest: "fixture".into(),
                                state: State::Running {
                                    turn_id: "turn-working".into(),
                                },
                            })
                            .unwrap(),
                        )
                    } else {
                        assert_eq!(key, "run-unavailable", "foreign runs must not be read");
                        (
                            404,
                            serde_json::json!({"code":404,"message":"snapshot unavailable"}),
                        )
                    };
                    (
                        http::StatusCode::from_u16(status).unwrap(),
                        [("x-restate-id", "inv_scoped-read")],
                        axum::Json(value),
                    )
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let output = tokio::time::timeout(
        Duration::from_secs(15),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .kill_on_drop(true)
            .args([
                "--exact",
                "runs::tests::scoped_status_read_child",
                "--ignored",
                "--nocapture",
            ])
            .env("TENGRI_RUN_READER", format!("http://{address}"))
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    server.abort();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
#[ignore = "child process for isolated conversation status reads"]
async fn scoped_status_read_child() {
    let principal = principal();
    let snapshots = active(&principal, "thread-working").await.unwrap();
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0].run_id, "run-working");
    assert!(matches!(snapshots[0].state, State::Running { .. }));
    assert!(
        thread_active(&principal, "collaborator-thread")
            .await
            .unwrap()
    );
    assert!(
        active(&principal, "collaborator-thread")
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        active(&principal, "thread-with-no-claim")
            .await
            .unwrap()
            .is_empty()
    );
    for thread_id in ["thread-unavailable", ""] {
        assert_eq!(
            active(&principal, thread_id).await.unwrap_err().code(),
            tonic::Code::NotFound,
            "an unreadable claimed run must not become an empty active list"
        );
    }
}

#[tokio::test]
async fn active_recovery_renews_expired_queries_and_retries_only_transient_failures() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let active_calls = Arc::new(AtomicUsize::new(0));
    let status_calls = Arc::new(AtomicUsize::new(0));
    let router = axum::Router::new().route(
        "/{handler}",
        axum::routing::post({
            let active_calls = active_calls.clone();
            let status_calls = status_calls.clone();
            move |axum::extract::Path(handler): axum::extract::Path<String>,
                  axum::Json(query): axum::Json<Query>| {
                let active_calls = active_calls.clone();
                let status_calls = status_calls.clone();
                async move {
                    let key = query.run_id.clone();
                    let now = crate::ofz::now_ms().unwrap();
                    assert!(query.expires_at_ms > now && query.expires_at_ms <= now + 2000);
                    let (status, body) = if handler == "active" {
                        if active_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                            tokio::time::sleep(Duration::from_millis(2100)).await;
                            assert!(query.expires_at_ms < crate::ofz::now_ms().unwrap());
                            (
                                408,
                                serde_json::json!({"code":408,"message":"run query expired"}),
                            )
                        } else {
                            (
                                200,
                                serde_json::json!([
                                    Claim {
                                        workspace_uid: query.workspace_uid.clone(),
                                        owner_hash: query.owner_hash.clone(),
                                        thread_id: "thread-fixture".into(),
                                        run_id: "run-current".into()
                                    },
                                    Claim {
                                        workspace_uid: query.workspace_uid.clone(),
                                        owner_hash: "b".repeat(64),
                                        thread_id: "foreign-thread".into(),
                                        run_id: "foreign-run".into()
                                    }
                                ]),
                            )
                        }
                    } else if key == "run-current"
                        && status_calls.fetch_add(1, Ordering::SeqCst) == 0
                    {
                        (
                            503,
                            serde_json::json!({"code":503,"message":"temporarily unavailable"}),
                        )
                    } else if key == "run-current" {
                        (
                            200,
                            serde_json::to_value(Snapshot {
                                run_id: key,
                                agent_id: "agent-current".into(),
                                thread_id: "thread-fixture".into(),
                                owner_hash: query.owner_hash,
                                workspace_uid: query.workspace_uid,
                                digest: "fixture".into(),
                                state: State::Running {
                                    turn_id: "turn-current".into(),
                                },
                            })
                            .unwrap(),
                        )
                    } else {
                        let status: u16 = key.parse().unwrap();
                        (
                            status,
                            serde_json::json!({"code":status,"message":"denied"}),
                        )
                    };
                    (
                        http::StatusCode::from_u16(status).unwrap(),
                        [("x-restate-id", "inv_read-recovery")],
                        axum::Json(body),
                    )
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let output = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .kill_on_drop(true)
            .args([
                "--exact",
                "runs::tests::recovering_status_read_child",
                "--ignored",
                "--nocapture",
            ])
            .env("TENGRI_RUN_READER", format!("http://{address}"))
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    server.abort();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(active_calls.load(Ordering::SeqCst), 4);
    assert_eq!(status_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
#[ignore = "child process for isolated read recovery tests"]
async fn recovering_status_read_child() {
    let mut snapshots = active(&principal(), "").await.unwrap();
    assert_eq!(snapshots.len(), 1, "foreign runs must not poison recovery");
    let snapshot = snapshots.remove(0);
    assert!(
        thread_active(&principal(), "foreign-thread").await.unwrap(),
        "archiving still protects other principals' active conversations"
    );
    assert!(!thread_active(&principal(), "missing-thread").await.unwrap());
    assert_eq!(
        snapshot.state,
        State::Running {
            turn_id: "turn-current".into()
        }
    );
    for (status, code) in [
        (401, tonic::Code::Unauthenticated),
        (403, tonic::Code::PermissionDenied),
        (404, tonic::Code::NotFound),
        (409, tonic::Code::AlreadyExists),
        (422, tonic::Code::FailedPrecondition),
    ] {
        assert_eq!(
            read(&principal(), &status.to_string(), None)
                .await
                .unwrap_err()
                .code(),
            code
        );
    }
}

#[tokio::test(start_paused = true)]
async fn read_recovery_keeps_a_pending_response_within_its_total_budget() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let attempts = AtomicUsize::new(0);
    let started = tokio::time::Instant::now();
    let result = recover_status("status", || {
        attempts.fetch_add(1, Ordering::SeqCst);
        async {
            tokio::time::sleep(Duration::from_secs(6)).await;
            Ok("confirmed")
        }
    })
    .await
    .unwrap();
    assert_eq!(result, "confirmed");
    assert_eq!(started.elapsed(), Duration::from_secs(6));
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn admission_survives_a_status_timeout_before_the_queued_run_is_visible() {
    let started = tokio::time::Instant::now();
    let reads = std::cell::Cell::new(0);
    let result = confirm_admission(
        async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok(())
        },
        || {
            let attempt = reads.get();
            reads.set(attempt + 1);
            async move {
                if attempt == 0 {
                    tokio::time::sleep(STATUS_RECOVERY_TIMEOUT).await;
                    Err(Status::unavailable("run admission is still queued"))
                } else {
                    Ok("committed snapshot")
                }
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(result, "committed snapshot");
    assert_eq!(started.elapsed(), Duration::from_secs(30));
    assert_eq!(reads.get(), 2);
}

#[tokio::test(start_paused = true)]
async fn admission_recovery_accepts_only_committed_status_and_retains_its_total_budget() {
    let started = tokio::time::Instant::now();
    let result = confirm_admission(std::future::pending(), || async {
        Ok("committed snapshot")
    })
    .await
    .unwrap();
    assert_eq!(result, "committed snapshot");
    assert_eq!(started.elapsed(), Duration::from_secs(10));

    let denied = confirm_admission::<(), _, _, _>(std::future::pending(), || async {
        Err(Status::permission_denied("session revoked"))
    })
    .await
    .unwrap_err();
    assert_eq!(denied.code(), tonic::Code::PermissionDenied);

    let started = tokio::time::Instant::now();
    let unavailable = confirm_admission::<(), _, _, _>(std::future::pending(), || async {
        Err(Status::unavailable("status unavailable"))
    })
    .await
    .unwrap_err();
    assert_eq!(unavailable.code(), tonic::Code::Unavailable);
    assert_eq!(started.elapsed(), ADMISSION_RECOVERY_TIMEOUT);
}

#[tokio::test(start_paused = true)]
async fn read_recovery_stops_at_its_total_budget_and_does_not_retry_invalid_responses() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let attempts = AtomicUsize::new(0);
    let started = tokio::time::Instant::now();
    let error = recover_status::<(), _, _>("status", || {
        attempts.fetch_add(1, Ordering::SeqCst);
        std::future::pending()
    })
    .await
    .unwrap_err();
    assert_eq!(error.code(), tonic::Code::Unavailable);
    assert_eq!(started.elapsed(), STATUS_RECOVERY_TIMEOUT);
    assert_eq!(attempts.load(Ordering::SeqCst), 1);

    let error = Status::internal("invalid run state response");
    assert_eq!(error.code(), tonic::Code::Internal);
    let attempts = AtomicUsize::new(0);
    let denied = recover_status::<(), _, _>("status", || {
        attempts.fetch_add(1, Ordering::SeqCst);
        std::future::ready(Err(error.clone()))
    })
    .await
    .unwrap_err();
    assert_eq!(denied.code(), tonic::Code::Internal);
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn admission_reconciles_pending_and_missing_snapshots_while_keeping_backend_outages_distinct()
{
    use std::sync::atomic::{AtomicUsize, Ordering};

    // 1. Delayed first snapshot publication after durable send: Pending -> Pending -> Ready.
    let attempts = AtomicUsize::new(0);
    let snapshot = confirm_admission(async { Ok(()) }, || {
        recover_status_outcome("admission_status", || {
            let attempt = attempts.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt < 2 {
                    Ok(StatusOutcome::Pending)
                } else {
                    Ok(StatusOutcome::Ready("delayed-snapshot"))
                }
            }
        })
    })
    .await
    .unwrap();
    assert_eq!(snapshot, "delayed-snapshot");
    assert_eq!(attempts.load(Ordering::SeqCst), 3);

    // 2. Dropped ingress response after commit reconciles the same run UUID via Pending -> Ready.
    let attempts = AtomicUsize::new(0);
    let recovered = confirm_admission(
        async { Err(Status::unavailable("ingress response dropped after commit")) },
        || {
            recover_status_outcome("admission_status", || {
                let attempt = attempts.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt == 0 {
                        Ok(StatusOutcome::Pending)
                    } else {
                        Ok(StatusOutcome::Ready("recovered-snapshot"))
                    }
                }
            })
        },
    )
    .await
    .unwrap();
    assert_eq!(recovered, "recovered-snapshot");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);

    // 3. Conflicting digest (409) and wrong workspace/owner (403) fail immediately without retrying.
    for code in [
        Status::already_exists("operation ID already has different input"),
        Status::permission_denied("run unavailable"),
    ] {
        let attempts = Arc::new(AtomicUsize::new(0));
        let error = confirm_admission::<&str, _, _, _>(async { Ok(()) }, || {
            let code = code.clone();
            let attempts = attempts.clone();
            recover_status_outcome("admission_status", move || {
                attempts.fetch_add(1, Ordering::SeqCst);
                let code = code.clone();
                async move { Err(code) }
            })
        })
        .await
        .unwrap_err();
        assert_eq!(error.code(), code.code());
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    }

    // 4. Pending admission timeout stays distinct from a Restate /query outage timeout.
    let pending_timeout = recover_status_outcome::<&str, _, _>("admission_status", || async {
        Ok(StatusOutcome::Pending)
    })
    .await
    .unwrap_err();
    assert_eq!(pending_timeout.code(), tonic::Code::Unavailable);
    assert!(pending_timeout.message().contains("still pending"));

    let outage_timeout = recover_status_outcome::<&str, _, _>("admission_status", || async {
        Err(Status::unavailable("run state reader unavailable"))
    })
    .await
    .unwrap_err();
    assert_eq!(outage_timeout.code(), tonic::Code::Unavailable);
    assert!(outage_timeout.message().contains("reader unavailable"));
}

#[tokio::test]
async fn image_preflight_proceeds_immediately_on_verified_miss_and_fails_closed_on_outage() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let calls = Arc::new(AtomicUsize::new(0));
    let call_count = calls.clone();
    let mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
    let current_mode = mode.clone();
    let app = axum::Router::new().route(
        "/query",
        axum::routing::post(move |axum::Json(body): axum::Json<serde_json::Value>| {
            call_count.fetch_add(1, Ordering::SeqCst);
            let mode = current_mode.load(Ordering::SeqCst);
            async move {
                if mode == 1 {
                    return (
                        http::StatusCode::SERVICE_UNAVAILABLE,
                        axum::Json(serde_json::json!({"error": "restate query down"})),
                    );
                }
                let sql = body["query"].as_str().unwrap();
                if mode == 2 && sql.contains("TengriWorkspaceRuns") {
                    let claim = Claim {
                        workspace_uid: principal().context.workspace_uid,
                        owner_hash: principal().owner_hash,
                        thread_id: "thread-fixture".into(),
                        run_id: "55555555-5555-4555-8555-555555555555".into(),
                    };
                    let map = BTreeMap::from([(claim.thread_id.clone(), claim)]);
                    return (
                        http::StatusCode::OK,
                        axum::Json(serde_json::json!({
                            "rows": [{"value_utf8": serde_json::to_string(&map).unwrap()}]
                        })),
                    );
                }
                (
                    http::StatusCode::OK,
                    axum::Json(serde_json::json!({"rows": []})),
                )
            }
        }),
    );
    let query_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let query_url = format!("http://{}", query_listener.local_addr().unwrap());
    let query_server = tokio::spawn(async move { axum::serve(query_listener, app).await.unwrap() });

    let reader_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reader_url = format!("http://{}", reader_listener.local_addr().unwrap());
    let backend = reader::Backend::new(&query_url).unwrap();
    let reader_server = tokio::spawn(async move {
        axum::serve(reader_listener, reader::router(backend))
            .await
            .unwrap()
    });

    let client = reader::Client::new(&reader_url).unwrap();
    let query = Query {
        run_id: "55555555-5555-4555-8555-555555555555".into(),
        owner_hash: principal().owner_hash,
        workspace_uid: principal().context.workspace_uid,
        digest: Some("fresh-image-digest".into()),
        expires_at_ms: crate::ofz::now_ms().unwrap() + 2000,
    };

    // Fresh image preflight: single lookup, verified NotFound immediately with zero retry delay.
    let started = std::time::Instant::now();
    assert!(matches!(
        client.status_lookup(&query).await.unwrap(),
        reader::SnapshotLookup::NotFound
    ));
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(calls.load(Ordering::SeqCst), 2); // 1 snapshot query + 1 active claims query

    // Active claim present without snapshot yet: explicit Pending (HTTP 202).
    mode.store(2, Ordering::SeqCst);
    assert!(matches!(
        client.status_lookup(&query).await.unwrap(),
        reader::SnapshotLookup::Pending
    ));

    // Restate /query unavailable: fails closed with Unavailable (503), never masquerading as NotFound.
    mode.store(1, Ordering::SeqCst);
    assert_eq!(
        client.status_lookup(&query).await.unwrap_err().code(),
        tonic::Code::Unavailable
    );

    reader_server.abort();
    query_server.abort();
}

#[tokio::test]
async fn preflight_read_bounds_stalled_reader_responses() {
    let stalled_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stalled_url = format!("http://{}", stalled_listener.local_addr().unwrap());
    let stalled_router = axum::Router::new().route(
        "/status",
        axum::routing::post(|| async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            axum::http::StatusCode::OK
        }),
    );
    let stalled_server = tokio::spawn(async move {
        axum::serve(stalled_listener, stalled_router).await.unwrap();
    });

    let client = reader::Client::new(&stalled_url).unwrap();
    let started = std::time::Instant::now();
    let error = preflight_read_with_client(
        &client,
        &principal(),
        "55555555-5555-4555-8555-555555555555",
        "stalled-digest".into(),
        Duration::from_millis(75),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), tonic::Code::Unavailable);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "stalled preflight read must fail at the status deadline instead of hanging"
    );

    stalled_server.abort();
}

#[tokio::test]
async fn run_admission_is_bound_to_payload_and_domain() {
    let service = fixture();
    let mut envelope = seal(&service, "control", &input()).await.unwrap();
    assert!(
        open::<Input>(&service, "admission", &envelope)
            .await
            .is_err()
    );
    assert!(open::<Input>(&service, "control", &envelope).await.is_ok());
    envelope.payload.push(' ');
    assert!(open::<Input>(&service, "control", &envelope).await.is_err());
}

#[test]
fn history_requires_the_exact_accepted_turn_and_an_explicit_outcome() {
    let value = serde_json::json!({"thread":{"turns":[{"id":"other","status":"completed"},{"id":"accepted","status":"inProgress"}]}});
    assert!(matches!(
        observed_turn(&value, "missing"),
        State::NeedsReconciliation { .. }
    ));
    assert_eq!(
        observed_turn(&value, "accepted"),
        State::Running {
            turn_id: "accepted".into()
        }
    );
    assert_eq!(
        observed_turn(&value, "other"),
        State::Succeeded {
            turn_id: "other".into()
        }
    );
}

#[test]
fn interrupted_history_cannot_release_the_run_without_command_cleanup() {
    let value = serde_json::json!({"thread":{"turns":[{"id":"accepted","status":"interrupted"}]}});
    assert!(matches!(
        observed_turn(&value, "accepted"),
        State::Cancelling { turn_id: Some(id), .. } if id == "accepted"
    ));
}

#[test]
fn durable_runs_preserve_omitted_and_explicit_speed_choices() {
    let mut run = input();
    let old = serde_json::to_string(&run).unwrap();
    assert!(!old.contains("fastMode"));
    let restored: Input = serde_json::from_str(&old).unwrap();
    assert_eq!(serde_json::to_string(&restored).unwrap(), old);
    run.fast_mode = Some(false);
    let standard = input_digest(&run).unwrap();
    assert_ne!(standard, input_digest(&restored).unwrap());
    run.fast_mode = Some(true);
    let fast: Input = serde_json::from_value(serde_json::to_value(&run).unwrap()).unwrap();
    assert_eq!(fast.fast_mode, Some(true));
    assert_ne!(standard, input_digest(&fast).unwrap());
}

#[test]
fn changed_input_changes_the_durable_identity_digest() {
    let first = input();
    let mut changed = first.clone();
    assert_eq!(
        input_digest(&first).unwrap(),
        input_digest(&changed).unwrap()
    );
    changed.text.push('!');
    assert_ne!(
        input_digest(&first).unwrap(),
        input_digest(&changed).unwrap()
    );
}

#[tokio::test]
async fn snapshot_sleep_keeps_stop_pending_until_the_preserved_turn_is_interrupted() {
    let service = fixture();
    let input = input();
    let control = Control {
        id: Uuid::new_v4().to_string(),
        run_id: input.id.clone(),
        agent_id: input.agent_id.clone(),
        principal: principal(),
        method: "turn/interrupt".into(),
        params: serde_json::json!({}),
    };
    let result = service
        .stop_durable_run(
            &control,
            &input,
            &State::Running {
                turn_id: "preserved-turn".into(),
            },
        )
        .await;
    assert!(!result.terminal());
    assert!(matches!(result,State::Cancelling{turn_id:Some(id),..} if id=="preserved-turn"));
    assert!(
        service
            .stop_durable_run(
                &control,
                &input,
                &State::WaitingForGuest {
                    reason: "not dispatched".into()
                }
            )
            .await
            .terminal()
    );
}

#[tokio::test]
async fn stop_keeps_denied_authority_visible_without_losing_the_accepted_turn() {
    let service = fixture();
    let input = input();
    let mut denied = principal();
    denied.context.workspace_uid = Uuid::new_v4().to_string();
    let control = Control {
        id: Uuid::new_v4().to_string(),
        run_id: input.id.clone(),
        agent_id: input.agent_id.clone(),
        principal: denied,
        method: "turn/interrupt".into(),
        params: serde_json::json!({}),
    };
    for known in [None, Some("preserved-turn".to_owned())] {
        let result = service
            .stop_durable_run(
                &control,
                &input,
                &State::NeedsReconciliation {
                    turn_id: known.clone(),
                    reason: "outcome unknown".into(),
                },
            )
            .await;
        assert!(matches!(result, State::AuthorizationRequired { turn_id, .. } if turn_id == known));
    }
}

#[tokio::test]
async fn stop_reconciles_an_unreachable_guest_including_after_renewed_authorization() {
    let service = fixture_with_agent(crate::grpc::tests::provisional_terminal_test_agent(
        Utc::now(),
    ));
    let input = input();
    let control = Control {
        id: Uuid::new_v4().to_string(),
        run_id: input.id.clone(),
        agent_id: input.agent_id.clone(),
        principal: principal(),
        method: "turn/interrupt".into(),
        params: serde_json::json!({}),
    };
    for state in [
        State::Running {
            turn_id: "preserved-turn".into(),
        },
        State::Cancelling {
            turn_id: Some("preserved-turn".into()),
            reason: "Stop was recorded".into(),
        },
        State::AuthorizationRequired {
            turn_id: Some("preserved-turn".into()),
            reason: "old session expired".into(),
        },
    ] {
        let observed = service.stop_durable_run(&control, &input, &state).await;
        assert!(
            matches!(&observed, State::NeedsReconciliation { turn_id: Some(id), .. } if id == "preserved-turn"),
            "Stop lost contact with the guest in {state:?} and returned {observed:?}"
        );
    }
}

#[derive(Serialize, Deserialize)]
struct StopAuthorityProofInput {
    claim: Claim,
    prepared: Admission,
    old: Control,
    fresh: Control,
}

struct StopAuthorityProof {
    service: Arc<ControlPlane>,
}
#[workflow]
impl StopAuthorityProof {
    #[handler(inactivity_timeout = "0s")]
    async fn run(
        &self,
        ctx: WorkflowContext<'_>,
        input: Json<StopAuthorityProofInput>,
    ) -> HandlerResult<Json<Option<Control>>> {
        // Reproduce a timer winning, then Reconnect resolving the old key
        // before the resumed worker retires it. Exercise real journal replay.
        let key = "recovery/1";
        ctx.set("recovery_key", key.to_owned());
        restate_sdk::select! {
            _ = ctx.promise::<Json<Principal>>(key) => panic!("unexpected early reconnect"),
            elapsed = ctx.sleep(Duration::from_millis(100)) => { elapsed?; },
        }
        ctx.resolve_promise(key, Json(input.0.fresh.principal.clone()));
        let refreshed = finish_recovery_wait(&ctx, key, None).await?;
        assert_eq!(
            refreshed.unwrap().context.session_id,
            input.0.fresh.principal.context.session_id
        );
        assert!(ctx.get::<String>("recovery_key").await?.is_none());
        assert!(
            finish_recovery_wait(&ctx, "recovery/2", None)
                .await?
                .is_none()
        );
        let workspace =
            ctx.object_client::<TengriWorkspaceRunsClient>(&input.0.claim.workspace_uid);
        workspace.claim(Json(input.0.claim.clone())).call().await?;
        workspace
            .store_stop(Json(input.0.old.clone()))
            .call()
            .await?;
        workspace.store_stop(Json(input.0.fresh)).call().await?;
        workspace.store_stop(Json(input.0.old)).call().await?;
        let state = TengriAgentRun {
            service: self.service.clone(),
        }
        .dispatch_prepared(&ctx, &input.0.prepared)
        .await?;
        if !matches!(state, State::Cancelled { .. }) {
            return Err(TerminalError::new_with_code(
                500,
                "recorded Stop was not checked before native dispatch",
            )
            .into());
        }
        workspace
            .claim(Json(input.0.claim))
            .call()
            .await
            .map_err(Into::into)
    }
    #[handler]
    async fn inspect(
        &self,
        ctx: SharedWorkflowContext<'_>,
        claim: Json<Claim>,
    ) -> HandlerResult<Json<Option<Control>>> {
        ctx.object_client::<TengriWorkspaceRunsClient>(&claim.0.workspace_uid)
            .latest_stop(Json(StopQuery {
                claim: claim.0,
                known_id: String::new(),
            }))
            .call()
            .await
            .map_err(Into::into)
    }
    #[handler]
    async fn release(
        &self,
        ctx: SharedWorkflowContext<'_>,
        claim: Json<Claim>,
    ) -> HandlerResult<()> {
        ctx.object_client::<TengriWorkspaceRunsClient>(&claim.0.workspace_uid)
            .release(claim)
            .call()
            .await
            .map_err(Into::into)
    }
}

#[tokio::test]
#[ignore = "child process for the disposable Restate recovery test"]
async fn fixture_worker() {
    let port = env::var("TENGRI_FIXTURE_PORT").expect("fixture child only");
    let mut service = fixture();
    service.auth = crate::auth::Authenticator::new(
        std::path::Path::new(&env::var("TENGRI_FIXTURE_KEY_FILE").unwrap()),
        "https://proompteng.ai".into(),
    )
    .unwrap();
    let service = Arc::new(service);
    let endpoint = Endpoint::builder()
        .bind(TengriAgentRun {
            service: service.clone(),
        })
        .bind(TengriRunControl)
        .bind(TengriWorkspaceRuns {
            service: service.clone(),
        })
        .bind(StopAuthorityProof { service })
        .build();
    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{port}"))
        .await
        .unwrap();
    HttpServer::new(endpoint).serve(listener).await;
}

struct Worker(Child);
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn worker(port: u16, key_file: &std::path::Path, previous: bool) -> Worker {
    let executable = previous
        .then(|| env::var_os("TENGRI_RESTATE_PREVIOUS_WORKER"))
        .flatten()
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| env::current_exe().unwrap());
    Worker(
        Command::new(executable)
            .args([
                "--ignored",
                "--exact",
                "runs::tests::fixture_worker",
                "--nocapture",
            ])
            .env("TENGRI_FIXTURE_PORT", port.to_string())
            .env("TENGRI_FIXTURE_KEY_FILE", key_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    )
}

async fn invocation_row(http: &reqwest::Client, admin: &str, run: &str) -> serde_json::Value {
    let response: serde_json::Value = http
        .post(format!("{admin}/query"))
        .header("accept", "application/json")
        .json(&serde_json::json!({"query": format!(
            "SELECT id,status,pinned_deployment_id,journal_size,last_failure FROM sys_invocation WHERE target_service_name='TengriAgentRun' AND target_service_key='{run}'"
        )}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    response["rows"][0].clone()
}

async fn register(
    http: &reqwest::Client,
    admin: &str,
    port: u16,
    deadline: tokio::time::Instant,
) -> String {
    loop {
        if let Ok(response) = http
            .post(format!("{admin}/deployments"))
            .json(&serde_json::json!({"uri":format!("http://host.docker.internal:{port}")}))
            .send()
            .await
            && response.status().is_success()
        {
            let value: serde_json::Value = response.json().await.unwrap();
            return value["id"].as_str().expect("deployment identity").into();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "fixture deployment did not register"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}
struct Engine(String);
impl Drop for Engine {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "--force", &self.0])
            .output();
    }
}
fn engine_port(engine: &Engine, port: &str) -> u16 {
    let output = Command::new("docker")
        .args(["inspect", &engine.0])
        .output()
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    json[0]["NetworkSettings"]["Ports"][port][0]["HostPort"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

async fn admission(service: &ControlPlane, input: Input) -> Envelope {
    let principal = principal();
    let claim = Claim {
        workspace_uid: principal.context.workspace_uid.clone(),
        owner_hash: principal.owner_hash.clone(),
        thread_id: input.thread_id.clone(),
        run_id: input.id.clone(),
    };
    seal(
        service,
        "admission",
        &Admission {
            digest: input_digest(&input).unwrap(),
            input,
            principal,
            claim,
        },
    )
    .await
    .unwrap()
}
async fn status(client: &reader::Client, input: &Input, owner: &str) -> Result<Snapshot, Status> {
    client
        .status(&Query {
            run_id: input.id.clone(),
            owner_hash: owner.into(),
            workspace_uid: principal().context.workspace_uid,
            digest: Some(input_digest(input).unwrap()),
            expires_at_ms: crate::ofz::now_ms().unwrap() + 2000,
        })
        .await
}

#[tokio::test]
#[ignore = "child process for the disposable Restate lost-acknowledgement test"]
async fn lost_admission_ack_child() {
    let key = env::var("TENGRI_FIXTURE_KEY_FILE").unwrap();
    let mut service = fixture();
    service.auth =
        crate::auth::Authenticator::new(std::path::Path::new(&key), "https://proompteng.ai".into())
            .unwrap();
    let input: Input = serde_json::from_str(&env::var("TENGRI_FIXTURE_INPUT").unwrap()).unwrap();
    let snapshot = submit(&service, principal(), input.clone()).await.unwrap();
    assert_eq!(snapshot.run_id, input.id);
    assert_eq!(snapshot.digest, input_digest(&input).unwrap());
    assert!(matches!(snapshot.state, State::WaitingForGuest { .. }));
}

#[tokio::test]
#[ignore = "requires Docker; starts an isolated Restate 1.7.9 and kills an actual worker process"]
async fn restate_preserves_acceptance_exclusion_and_stop_across_worker_sigkill() {
    let key_file = env::temp_dir().join(format!("tengri-restate-key-{}", Uuid::new_v4()));
    std::fs::write(&key_file, "68".repeat(32)).unwrap();
    let image = "docker.restate.dev/restatedev/restate:1.7.9@sha256:329e32e12059610b681e165161bcd0722d193325b6c893bc46bfec72cd54b595";
    let mut command = Command::new("docker");
    command.args([
        "run",
        "--detach",
        "--publish",
        "127.0.0.1::8080",
        "--publish",
        "127.0.0.1::9070",
        "--tmpfs",
        "/restate-data",
    ]);
    if cfg!(target_os = "linux") {
        command.args(["--add-host", "host.docker.internal:host-gateway"]);
    }
    let output = command.arg(image).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let engine = Engine(String::from_utf8(output.stdout).unwrap().trim().into());
    let ingress = ReqwestClient::connect(
        format!("http://127.0.0.1:{}", engine_port(&engine, "8080/tcp"))
            .parse::<http::Uri>()
            .unwrap(),
    )
    .unwrap();
    let admin = format!("http://127.0.0.1:{}", engine_port(&engine, "9070/tcp"));
    let reader_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reader_url = format!("http://{}", reader_listener.local_addr().unwrap());
    let read_client = reader::Client::new(&reader_url).unwrap();
    let reader_backend = reader::Backend::new(&admin).unwrap();
    let read_task = tokio::spawn(async move {
        axum::serve(reader_listener, reader::router(reader_backend))
            .await
            .unwrap()
    });

    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = socket.local_addr().unwrap().port();
    drop(socket);
    let mut process = worker(port, &key_file, true);
    let http = reqwest::Client::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    let original_deployment = register(&http, &admin, port, deadline).await;
    let mut service = fixture();
    service.auth =
        crate::auth::Authenticator::new(&key_file, "https://proompteng.ai".into()).unwrap();
    let workspace = TengriWorkspaceRunsIngressClient::from_client(
        ingress.clone(),
        principal().context.workspace_uid,
    );
    let proof_run = Uuid::new_v4().to_string();
    let proof_claim = Claim {
        workspace_uid: Uuid::new_v4().to_string(),
        owner_hash: principal().owner_hash,
        thread_id: "proof-thread".into(),
        run_id: proof_run.clone(),
    };
    let mut old_stop = Control {
        id: Uuid::new_v4().to_string(),
        run_id: proof_run,
        agent_id: "proof-agent".into(),
        principal: principal(),
        method: "turn/interrupt".into(),
        params: serde_json::json!({}),
    };
    old_stop.principal.context.workspace_uid = proof_claim.workspace_uid.clone();
    old_stop.principal.context.session_id = Uuid::new_v4().to_string();
    old_stop.principal.context.deadline_unix_ms = crate::ofz::now_ms()
        .unwrap()
        .saturating_sub(8 * 60 * 60 * 1000);
    let mut fresh_stop = old_stop.clone();
    fresh_stop.principal.context.session_id = Uuid::new_v4().to_string();
    fresh_stop.principal.context.deadline_unix_ms = crate::ofz::now_ms().unwrap() + 25000;
    fresh_stop.id = Uuid::new_v4().to_string();
    let proof_client =
        StopAuthorityProofIngressClient::from_client(ingress.clone(), Uuid::new_v4().to_string());
    let prepared_input = Input {
        id: proof_claim.run_id.clone(),
        agent_id: fresh_stop.agent_id.clone(),
        thread_id: proof_claim.thread_id.clone(),
        ..input()
    };
    proof_client
        .run(Json(StopAuthorityProofInput {
            claim: proof_claim.clone(),
            prepared: Admission {
                digest: input_digest(&prepared_input).unwrap(),
                input: prepared_input,
                principal: fresh_stop.principal.clone(),
                claim: proof_claim.clone(),
            },
            old: old_stop.clone(),
            fresh: fresh_stop.clone(),
        }))
        .send()
        .await
        .unwrap();
    let latest = proof_client
        .handle()
        .await
        .unwrap()
        .attach()
        .await
        .unwrap()
        .into_body()
        .into_inner()
        .unwrap();
    assert_eq!(
        latest.id, fresh_stop.id,
        "an older delayed Stop cannot replace refreshed authority"
    );
    let input = input();
    let client = TengriAgentRunIngressClient::from_client(ingress.clone(), input.id.clone());
    let envelope = admission(&service, input.clone()).await;
    let typed: Admission = open(&service, "admission", &envelope).await.unwrap();
    assert!(
        client.run(Json(typed)).send().await.is_err(),
        "the durable run can only be created through authenticated admission"
    );
    // Deliver the admission once, then withhold its acknowledgement beyond submit's deadline.
    // The controller must observe that same durable run without another admission or dispatch.
    let admissions = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let captured = admissions.clone();
    let ingress_url = format!("http://127.0.0.1:{}", engine_port(&engine, "8080/tcp"));
    let proxy = axum::Router::new().route(
        "/{*path}",
        axum::routing::post(move |request: axum::extract::Request| {
            let captured = captured.clone();
            let url = format!("{ingress_url}{}", request.uri());
            async move {
                captured.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let bytes = axum::body::to_bytes(request.into_body(), 65536)
                    .await
                    .unwrap();
                let response = reqwest::Client::new()
                    .post(url)
                    .header("content-type", "application/json")
                    .body(bytes)
                    .send()
                    .await
                    .unwrap();
                let status = response.status();
                let body = response.bytes().await.unwrap();
                tokio::time::sleep(Duration::from_secs(11)).await;
                (status, [("content-type", "application/json")], body)
            }
        }),
    );
    let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_url = format!("http://{}", proxy_listener.local_addr().unwrap());
    let proxy_task = tokio::spawn(async move { axum::serve(proxy_listener, proxy).await.unwrap() });
    let output = tokio::time::timeout(
        Duration::from_secs(30),
        tokio::process::Command::new(env::current_exe().unwrap())
            .kill_on_drop(true)
            .args([
                "--exact",
                "runs::tests::lost_admission_ack_child",
                "--ignored",
                "--nocapture",
            ])
            .env("TENGRI_FIXTURE_KEY_FILE", &key_file)
            .env(
                "TENGRI_FIXTURE_INPUT",
                serde_json::to_string(&input).unwrap(),
            )
            .env("TENGRI_RESTATE_INGRESS", proxy_url)
            .env("TENGRI_RUN_READER", reader_url)
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    proxy_task.abort();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(admissions.load(std::sync::atomic::Ordering::SeqCst), 1);
    let journal = http
        .post(format!("{admin}/query"))
        .header("accept", "application/json")
        .json(&serde_json::json!({"query":format!(
            "SELECT entry_type FROM sys_journal WHERE id=(SELECT id FROM sys_invocation WHERE target_service_name='TengriAgentRun' AND target_service_key='{}') AND entry_type IN ('Command: SetState','Command: Call') ORDER BY index LIMIT 1", input.id
        )}))
        .send().await.unwrap();
    assert!(journal.status().is_success());
    let journal: serde_json::Value = journal.json().await.unwrap();
    assert_eq!(
        journal["rows"][0]["entry_type"], "Command: SetState",
        "accepted state must be durable before waiting on the workspace claim"
    );
    let owner = principal().owner_hash;
    loop {
        if let Ok(snapshot) = status(&read_client, &input, &owner).await
            && matches!(snapshot.state, State::WaitingForGuest { .. })
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "accepted run did not reach guest wait"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let journal = http
        .post(format!("{admin}/query"))
        .header("accept", "application/json")
        .json(&serde_json::json!({"query": format!(
            "SELECT index,entry_type,name FROM sys_journal WHERE id=(SELECT id FROM sys_invocation WHERE target_service_name='TengriAgentRun' AND target_service_key='{}') ORDER BY index LIMIT 8", input.id
        )}))
        .send().await.unwrap();
    assert!(journal.status().is_success());
    let journal: serde_json::Value = journal.json().await.unwrap();
    let entries = journal["rows"].as_array().unwrap();
    let prepared = entries
        .iter()
        .position(|entry| entry["name"] == "prepare_codex_dispatch")
        .unwrap();
    let claimed = entries
        .iter()
        .position(|entry| entry["entry_type"] == "Notification: Call")
        .unwrap();
    assert!(
        prepared < claimed,
        "guest preparation must start while the conversation claim is pending"
    );
    let parallel = Input {
        id: Uuid::new_v4().to_string(),
        thread_id: "parallel-thread".into(),
        ..input.clone()
    };
    workspace
        .admit(Json(admission(&service, parallel.clone()).await))
        .call()
        .await
        .unwrap()
        .into_body()
        .unwrap();
    loop {
        if let Ok(snapshot) = status(&read_client, &parallel, &owner).await
            && matches!(snapshot.state, State::WaitingForGuest { .. })
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "independent conversation was blocked"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for (method, params) in [
        (
            "turn/steer",
            serde_json::json!({"threadId":input.thread_id,"expectedTurnId":"not-started"}),
        ),
        ("tengri/recoverRun", serde_json::json!({})),
    ] {
        let control = Control {
            id: Uuid::new_v4().to_string(),
            run_id: input.id.clone(),
            agent_id: input.agent_id.clone(),
            principal: principal(),
            method: method.into(),
            params,
        };
        let control_client =
            TengriRunControlIngressClient::from_client(ingress.clone(), control.id.clone());
        let error = match control_receipt(
            &workspace,
            &control_client,
            seal(&service, "control", &control).await.unwrap(),
        )
        .await
        {
            Ok(_) => panic!("an unready run cannot receive this control"),
            Err(error) => error,
        };
        let rejected_status = client_error(error);
        assert_eq!(
            rejected_status.code(),
            tonic::Code::FailedPrecondition,
            "{method} must pass signed admission and reach the run handler"
        );
        assert_eq!(
            rejected_status.message(),
            "Codex control was not dispatched"
        );
    }
    let query = Query {
        run_id: String::new(),
        owner_hash: owner.clone(),
        workspace_uid: principal().context.workspace_uid,
        digest: None,
        expires_at_ms: crate::ofz::now_ms().unwrap() + 2000,
    };
    let active = read_client.active(&query).await.unwrap();
    assert_eq!(
        active
            .into_iter()
            .map(|claim| claim.run_id)
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([input.id.clone(), parallel.id.clone()])
    );
    let expired = Query {
        run_id: input.id.clone(),
        expires_at_ms: crate::ofz::now_ms().unwrap().saturating_sub(1),
        owner_hash: query.owner_hash.clone(),
        workspace_uid: query.workspace_uid.clone(),
        digest: query.digest.clone(),
    };
    assert_eq!(
        read_client.status(&expired).await.err().unwrap().code(),
        tonic::Code::DeadlineExceeded
    );
    assert_eq!(
        read_client.active(&expired).await.err().unwrap().code(),
        tonic::Code::DeadlineExceeded
    );
    let claim = Claim {
        workspace_uid: query.workspace_uid,
        owner_hash: principal().owner_hash,
        thread_id: input.thread_id.clone(),
        run_id: input.id.clone(),
    };
    assert!(
        workspace.claim(Json(claim)).call().await.is_err(),
        "claim handler must be private to service calls"
    );
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let next_port = socket.local_addr().unwrap().port();
    drop(socket);
    let mut next_version = worker(next_port, &key_file, false);
    let next_deployment = register(&http, &admin, next_port, deadline).await;
    assert_ne!(
        original_deployment, next_deployment,
        "version registration must retain the original pinned endpoint"
    );
    let original = invocation_row(&http, &admin, &parallel.id).await;
    let invocation_id = original["id"].as_str().unwrap();
    assert_eq!(original["pinned_deployment_id"], original_deployment);
    let paused = loop {
        let current = invocation_row(&http, &admin, &parallel.id).await;
        if matches!(current["status"].as_str(), Some("paused" | "suspended")) {
            break current;
        }
        let pause = http
            .patch(format!("{admin}/invocations/{invocation_id}/pause"))
            .send()
            .await
            .unwrap();
        assert!(pause.status().is_success() || pause.status() == reqwest::StatusCode::CONFLICT);
        assert!(
            tokio::time::Instant::now() < deadline,
            "run could not be paused before migration"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    http.patch(format!("{admin}/invocations/{invocation_id}/resume"))
        .query(&[("deployment", &next_deployment)])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    loop {
        let current = invocation_row(&http, &admin, &parallel.id).await;
        assert_eq!(current["id"], invocation_id);
        assert_eq!(current["last_failure"], serde_json::Value::Null);
        if current["pinned_deployment_id"] == next_deployment
            && current["journal_size"].as_u64().unwrap() > paused["journal_size"].as_u64().unwrap()
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "run did not replay on the replacement worker"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(matches!(
        status(&read_client, &parallel, &owner).await.unwrap().state,
        State::WaitingForGuest { .. }
    ));
    // Repeated input is the same workflow, and a changed payload is rejected by readback.
    workspace
        .admit(Json(admission(&service, input.clone()).await))
        .call()
        .await
        .unwrap()
        .into_body()
        .unwrap();
    let mut changed = input.clone();
    changed.text.push('!');
    assert_eq!(
        status(&read_client, &changed, &owner)
            .await
            .unwrap_err()
            .code(),
        tonic::Code::AlreadyExists
    );
    assert_eq!(
        status(&read_client, &input, &"b".repeat(64))
            .await
            .unwrap_err()
            .code(),
        tonic::Code::PermissionDenied
    );
    let mut other = input.clone();
    other.id = Uuid::new_v4().to_string();
    workspace
        .admit(Json(admission(&service, other.clone()).await))
        .call()
        .await
        .unwrap()
        .into_body()
        .unwrap();
    loop {
        if let Ok(snapshot) = status(&read_client, &other, &owner).await
            && matches!(snapshot.state, State::Rejected { .. })
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "same-conversation exclusion did not settle"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let mut queued_input = input.clone();
    queued_input.id = Uuid::new_v4().to_string();
    let queued_envelope = admission(&service, queued_input.clone()).await;
    let queued_stop = Control {
        id: Uuid::new_v4().to_string(),
        run_id: input.id.clone(),
        agent_id: input.agent_id.clone(),
        principal: principal(),
        method: "turn/interrupt".into(),
        params: serde_json::json!({}),
    };
    let queued_control_envelope = seal(&service, "control", &queued_stop).await.unwrap();
    process.0.kill().unwrap();
    process.0.wait().unwrap();
    next_version.0.kill().unwrap();
    next_version.0.wait().unwrap();
    let queued_admission = workspace
        .admit(Json(queued_envelope.clone()))
        .send()
        .await
        .unwrap()
        .invocation_handle();
    let queued_control = workspace
        .admit_control(Json(queued_control_envelope))
        .send()
        .await
        .unwrap()
        .invocation_handle();
    let queued_admission = tokio::spawn(async move { queued_admission.attach().await });
    let queued_control = tokio::spawn(async move { queued_control.attach().await });
    std::fs::write(&key_file, "69".repeat(32)).unwrap();
    assert!(
        service
            .auth
            .verify_run(
                "admission",
                queued_envelope.payload.as_bytes(),
                &queued_envelope.signature
            )
            .await
            .is_err(),
        "the mounted key must actually rotate before admission readback"
    );
    // These are independent OS processes. Listener cancellation alone would leave HTTP/2 tasks alive.
    process = worker(port, &key_file, true);
    next_version = worker(next_port, &key_file, false);
    let latest = proof_client
        .inspect(Json(proof_claim.clone()))
        .call()
        .await
        .unwrap()
        .into_body()
        .unwrap()
        .into_inner()
        .unwrap();
    assert_eq!(
        latest.id, fresh_stop.id,
        "the refreshed Stop authority survives actual worker replacement"
    );
    assert_eq!(
        latest.principal.context.session_id,
        fresh_stop.principal.context.session_id
    );
    let mut changed_claim = proof_claim.clone();
    changed_claim.run_id = Uuid::new_v4().to_string();
    assert_eq!(
        proof_client
            .inspect(Json(changed_claim))
            .call()
            .await
            .and_then(|response| response.into_body())
            .err()
            .expect("a changed claim must be rejected")
            .response()
            .unwrap()
            .status(),
        403,
        "rotation cannot allow a changed claim to access the stored Stop"
    );
    proof_client
        .release(Json(proof_claim.clone()))
        .call()
        .await
        .unwrap()
        .into_body()
        .unwrap();
    assert_eq!(
        proof_client
            .inspect(Json(proof_claim))
            .call()
            .await
            .and_then(|response| response.into_body())
            .err()
            .expect("the completed claim must be released after key rotation")
            .response()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        queued_admission
            .await
            .unwrap()
            .err()
            .unwrap()
            .response()
            .unwrap()
            .status(),
        503
    );
    assert_eq!(
        queued_control
            .await
            .unwrap()
            .err()
            .unwrap()
            .response()
            .unwrap()
            .status(),
        503
    );
    let stop = queued_stop;
    let stop_client = TengriRunControlIngressClient::from_client(ingress.clone(), stop.id.clone());
    assert!(
        stop_client.run(Json(stop.clone())).send().await.is_err(),
        "the durable control can only be created through authenticated admission"
    );
    let envelope = seal(&service, "control", &stop).await.unwrap();
    let receipt = control_receipt(&workspace, &stop_client, envelope)
        .await
        .unwrap();
    assert_eq!(receipt.digest, control_digest(&stop).unwrap());
    assert!(receipt.result.delivered);
    let repeated = control_receipt(
        &workspace,
        &stop_client,
        seal(&service, "control", &stop).await.unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(repeated.digest, receipt.digest);
    let mut changed_stop = stop.clone();
    changed_stop.method = "turn/steer".into();
    let duplicate = control_receipt(
        &workspace,
        &stop_client,
        seal(&service, "control", &changed_stop).await.unwrap(),
    )
    .await
    .unwrap();
    assert_ne!(
        duplicate.digest,
        control_digest(&changed_stop).unwrap(),
        "changed control input cannot reuse a committed result"
    );
    loop {
        if let Ok(snapshot) = status(&read_client, &input, &owner).await
            && matches!(snapshot.state, State::Cancelled { .. })
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "durable Stop did not settle after worker replacement"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        matches!(
            status(&read_client, &parallel, &owner).await.unwrap().state,
            State::WaitingForGuest { .. }
        ),
        "Stop for one conversation cancelled its sibling"
    );
    workspace
        .admit(Json(admission(&service, queued_input.clone()).await))
        .call()
        .await
        .unwrap()
        .into_body()
        .unwrap();
    loop {
        if let Ok(snapshot) = status(&read_client, &queued_input, &owner).await
            && matches!(snapshot.state, State::WaitingForGuest { .. })
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "a freshly signed retry must recover the same queued run UUID"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    read_task.abort();
    drop(process);
    drop(next_version);
    std::fs::remove_file(key_file).unwrap();
}

#[tokio::test]
async fn completing_one_conversation_keeps_the_other_run_pinned() {
    let service = fixture();
    let first = input();
    let second = Input {
        thread_id: "second-thread".into(),
        ..input()
    };
    assert!(
        service
            .pinned_start_guest(&principal(), &first)
            .await
            .is_err()
    );
    assert!(
        service
            .pinned_start_guest(&principal(), &second)
            .await
            .is_err()
    );
    service.release_run_pin(&principal(), &first).await.unwrap();
    let agents: kube::Api<crate::crd::MicroVM> =
        kube::Api::namespaced(service.client.clone(), "tengri");
    let after_first = agents.get(&first.agent_id).await.unwrap();
    let first_work_stamp = after_first
        .annotations()
        .get(crate::activity::LAST_AGENT_WORK_ANNOTATION)
        .cloned()
        .expect("releasing a run pin must stamp last-agent-work-at");
    // Retrying release after removal must not rewrite last-agent-work-at.
    tokio::time::sleep(Duration::from_millis(5)).await;
    service.release_run_pin(&principal(), &first).await.unwrap();
    let agent = agents.get(&first.agent_id).await.unwrap();
    assert_eq!(
        agent
            .annotations()
            .get(crate::activity::LAST_AGENT_WORK_ANNOTATION),
        Some(&first_work_stamp)
    );
    let pins: BTreeSet<String> =
        serde_json::from_str(&agent.annotations()[crate::activity::ACTIVE_RUN_ANNOTATION]).unwrap();
    assert_eq!(pins, BTreeSet::from([second.id.clone()]));
    service
        .release_run_pin(&principal(), &second)
        .await
        .unwrap();
    let released = agents.get(&first.agent_id).await.unwrap();
    assert!(
        !released
            .annotations()
            .contains_key(crate::activity::ACTIVE_RUN_ANNOTATION)
    );
    assert!(
        released
            .annotations()
            .contains_key(crate::activity::LAST_AGENT_WORK_ANNOTATION),
        "clearing the final pin must leave a fresh last-agent-work-at timestamp"
    );
    assert!(!crate::activity::has_active_run_pin(&released));
}

#[tokio::test]
async fn an_accepted_run_is_pinned_before_guest_availability_is_required() {
    let service = fixture();
    let input = input();
    // Text-only preparation skips guest I/O before claim acquisition and latest_stop.
    assert_eq!(
        service.prepare_durable_run(&principal(), &input).await,
        State::Accepted
    );
    let agents: kube::Api<crate::crd::MicroVM> =
        kube::Api::namespaced(service.client.clone(), "tengri");
    assert!(
        !agents
            .get(&input.agent_id)
            .await
            .unwrap()
            .annotations()
            .contains_key(crate::activity::ACTIVE_RUN_ANNOTATION)
    );
    // The pre-dispatch readiness gate pins the run before checking guest readiness.
    let err = match service.pin_durable_run(&principal(), &input).await {
        Ok(_) => panic!("sleeping fixture cannot supply a ready guest"),
        Err(state) => state,
    };
    assert!(matches!(err, State::WaitingForGuest { .. }));
    let agent = agents.get(&input.agent_id).await.unwrap();
    assert_eq!(
        agent
            .annotations()
            .get(crate::activity::ACTIVE_RUN_ANNOTATION),
        Some(&serde_json::to_string(&vec![input.id.clone()]).unwrap())
    );
    assert_eq!(
        agent.spec.desired_state,
        crate::crd::MicroVMDesiredState::Sleeping
    );
    // Revoked authority before dispatch is rejected cleanly without entering dispatch_codex_turn.
    let mut denied = principal();
    denied.context.workspace_uid = Uuid::new_v4().to_string();
    let rejected = match service.pin_durable_run(&denied, &input).await {
        Ok(_) => panic!("wrong workspace UID cannot acquire a guest"),
        Err(state) => state,
    };
    assert!(matches!(rejected, State::Rejected { .. }));
    service.release_run_pin(&principal(), &input).await.unwrap();
    assert!(
        !agents
            .get(&input.agent_id)
            .await
            .unwrap()
            .annotations()
            .contains_key(crate::activity::ACTIVE_RUN_ANNOTATION)
    );
}

#[tokio::test]
async fn a_dispatch_retry_cannot_report_no_effects_from_unavailable_authority() {
    let service = fixture();
    let input = input();
    assert!(matches!(
        service.dispatch_durable_run(&principal(), &input).await,
        State::NeedsReconciliation { .. }
    ));
}

#[tokio::test]
async fn snapshot_resume_rebinds_the_run_pin_to_current_authority() {
    let service = fixture();
    let input = input();
    let mut admitted = principal();
    admitted.context.runtime_epoch = "55555555-5555-4555-8555-555555555555".into();

    assert!(service.pinned_start_guest(&admitted, &input).await.is_err());

    let agents: kube::Api<crate::crd::MicroVM> =
        kube::Api::namespaced(service.client.clone(), "tengri");
    let agent = agents.get(&input.agent_id).await.unwrap();
    assert_eq!(
        agent
            .annotations()
            .get(crate::activity::ACTIVE_RUN_ANNOTATION),
        Some(&serde_json::to_string(&vec![input.id.clone()]).unwrap())
    );
    assert_ne!(agent.spec.runtime_epoch, admitted.context.runtime_epoch);
}

#[tokio::test]
async fn snapshot_resume_rechecks_authority_without_losing_the_accepted_turn() {
    for replaced_workspace in [false, true] {
        let service = fixture();
        let mut admitted = principal();
        admitted.context.runtime_epoch = "55555555-5555-4555-8555-555555555555".into();
        if replaced_workspace {
            admitted.context.workspace_uid = "66666666-6666-4666-8666-666666666666".into();
        }
        let observed = service
            .observe_durable_run(
                &admitted,
                &input(),
                &State::Running {
                    turn_id: "preserved-turn".into(),
                },
            )
            .await;
        if replaced_workspace {
            assert!(matches!(observed, State::AuthorizationRequired { .. }));
            assert_eq!(
                turn_id(&observed),
                Some("preserved-turn"),
                "an authorization failure must not erase the accepted turn identity"
            );
        } else {
            assert_eq!(
                observed,
                State::Recovering {
                    turn_id: "preserved-turn".into(),
                    reason: "waiting for the authorized guest".into(),
                }
            );
        }
        assert_eq!(
            admitted.context.runtime_epoch,
            "55555555-5555-4555-8555-555555555555"
        );
    }
}

#[tokio::test]
async fn refreshed_run_context_still_requires_current_ofz_authority() {
    let mut admitted = principal();
    admitted.context.grant_id = Uuid::new_v4().to_string();
    let original = admitted.clone();
    admitted.refresh_run_context().unwrap();
    assert_eq!(admitted.context.actor, original.context.actor);
    assert_eq!(admitted.context.session_id, original.context.session_id);
    assert_eq!(admitted.context.grant_id, original.context.grant_id);
    assert_eq!(
        admitted.context.workspace_uid,
        original.context.workspace_uid
    );
    assert_eq!(admitted.recovery_generation, original.recovery_generation);

    let authorization = crate::authz::tests::OfzFixture::new().await;
    authorization
        .mode
        .store(1, std::sync::atomic::Ordering::SeqCst);
    let access = authorization
        .authorization
        .access(
            &admitted,
            &admitted.context.workspace_uid,
            "55555555-5555-4555-8555-555555555555",
            "accepted-run",
        )
        .unwrap();
    assert_eq!(
        access.require().await.unwrap_err().code(),
        tonic::Code::PermissionDenied
    );
}

#[test]
fn identifying_an_old_turn_does_not_revive_its_dead_process() {
    let history = serde_json::json!({"thread":{"turns":[{"id":"accepted","status":"inProgress"}]}});
    let live = observed_turn(&history, "accepted");
    let recovered = bind_native_generation(live.clone(), false, false, "accepted");
    assert!(matches!(recovered, State::NeedsReconciliation { .. }));
    assert_eq!(turn_id(&recovered), Some("accepted"));
    assert!(!recovered.terminal());

    let fenced = bind_native_generation(live.clone(), false, true, "accepted");
    assert!(fenced.terminal());
    assert!(matches!(fenced, State::Unconfirmed { turn_id: Some(id), .. } if id == "accepted"));

    let completed = State::Succeeded {
        turn_id: "accepted".into(),
    };
    assert_eq!(
        bind_native_generation(completed.clone(), false, true, "accepted"),
        completed
    );
    assert_eq!(
        bind_native_generation(live.clone(), true, false, "accepted"),
        live
    );
}

#[tokio::test]
async fn text_only_ready_dispatch_acquires_guest_once_validates_images_and_reconciles_crash_replay()
{
    use crate::guest::rpc::{
        proto,
        test_server::{TestServer, TestService},
    };
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    let turn_starts = Arc::new(AtomicUsize::new(0));
    let reconciles = Arc::new(AtomicUsize::new(0));
    let interrupts = Arc::new(Mutex::new(Vec::new()));
    let file_reads = Arc::new(AtomicUsize::new(0));
    let image_bytes = Arc::new(Mutex::new(b"original-image".to_vec()));
    let starts = turn_starts.clone();
    let reconcile_calls = reconciles.clone();
    let interrupt_calls = interrupts.clone();
    let reads = file_reads.clone();
    let stored_image = image_bytes.clone();
    let server = TestServer::start(TestService {
        get_info: Some(Arc::new(|_| {
            Ok(proto::GuestInfo {
                microvm_id: "55555555-5555-4555-8555-555555555555".into(),
                protocol_version: tengri::GUEST_API_PROTOCOL_VERSION,
                ..Default::default()
            })
        })),
        read_file: Some(Arc::new(move |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            let content = stored_image.lock().unwrap().clone();
            Ok(proto::FileContent {
                download: None,
                revision: format!("{:x}", Sha256::digest(&content)),
                content_type: "image/png".into(),
                content,
            })
        })),
        codex_call: Some(Arc::new(move |request| {
            let call = request.into_inner();
            match call.method.as_str() {
                "turn/start" => {
                    let params: serde_json::Value =
                        serde_json::from_slice(&call.params_json).unwrap();
                    assert_eq!(params["serviceTier"], "priority");
                    assert_eq!(params["effort"], "low");
                    starts.fetch_add(1, Ordering::SeqCst);
                    Ok(proto::CodexResult {
                        result_json: serde_json::json!({"turn": {"id": "turn-native-1"}})
                            .to_string()
                            .into_bytes(),
                        event_sequence: 1,
                    })
                }
                "tengri/reconcileOperation" => {
                    reconcile_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(proto::CodexResult {
                        result_json: serde_json::json!({"turn": {"id": "turn-native-1"}})
                            .to_string()
                            .into_bytes(),
                        event_sequence: 1,
                    })
                }
                "turn/interrupt" => {
                    let params: serde_json::Value =
                        serde_json::from_slice(&call.params_json).unwrap();
                    interrupt_calls.lock().unwrap().push(params);
                    Err(Status::failed_precondition("turn already completed"))
                }
                "tengri/operation" => Ok(proto::CodexResult {
                    result_json: serde_json::json!({"terminalStatus": "completed"})
                        .to_string()
                        .into_bytes(),
                    event_sequence: 2,
                }),
                other => Err(Status::invalid_argument(format!(
                    "unexpected codex method {other}"
                ))),
            }
        })),
        ..Default::default()
    })
    .await;

    let port = server
        .guest
        .base_url()
        .strip_prefix("http://")
        .unwrap()
        .parse::<std::net::SocketAddr>()
        .unwrap()
        .port();

    let mut ready_agent = crate::grpc::tests::provisional_terminal_test_agent(Utc::now());
    ready_agent.metadata.resource_version = Some("1".into());
    ready_agent.metadata.generation = Some(2);
    ready_agent.spec.desired_state = crate::crd::MicroVMDesiredState::Running;
    ready_agent.spec.slot = Some(crate::crd::MicroVMSlot {
        name: "slot-current".into(),
        pod_uid: "55555555-5555-4555-8555-555555555555".into(),
        pvc_name: "pvc-current".into(),
        pvc_uid: "66666666-6666-4666-8666-666666666666".into(),
        epoch: 1,
    });
    ready_agent.status = Some(crate::crd::MicroVMStatus {
        phase: crate::crd::MicroVMPhase::Ready,
        pod_uid: Some("55555555-5555-4555-8555-555555555555".into()),
        pod_ip: Some("127.0.0.1".into()),
        guest_ready: true,
        observed_generation: 2,
        ..Default::default()
    });

    let agent_state = Arc::new(Mutex::new((ready_agent.clone(), 1_u64)));
    let runtime_only = Arc::new(AtomicBool::new(false));
    let runtime_response = runtime_only.clone();
    let agent_gets = Arc::new(AtomicUsize::new(0));
    let agent_patches = Arc::new(AtomicUsize::new(0));
    let fail_agent = Arc::new(AtomicBool::new(false));
    let state_handle = agent_state.clone();
    let get_counter = agent_gets.clone();
    let patch_counter = agent_patches.clone();
    let fail_flag = fail_agent.clone();

    let kube_service = tower::service_fn(move |request: Request<Body>| {
        let state_handle = state_handle.clone();
        let get_counter = get_counter.clone();
        let patch_counter = patch_counter.clone();
        let fail_flag = fail_flag.clone();
        let runtime_only = runtime_response.load(Ordering::SeqCst);
        async move {
            let path = request.uri().path().to_owned();
            if path.contains("/secrets/") {
                let body = serde_json::json!({
                    "apiVersion": "v1",
                    "kind": "Secret",
                    "immutable": true,
                    "data": {"token": "Zml4dHVyZS10b2tlbg=="}
                });
                return Ok::<_, std::convert::Infallible>(
                    Response::builder()
                        .header("content-type", "application/json")
                        .body(Body::from(body.to_string().into_bytes()))
                        .unwrap(),
                );
            }
            if fail_flag.load(Ordering::SeqCst) {
                return Ok(Response::builder()
                    .status(503)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({"apiVersion":"v1","kind":"Status","status":"Failure","message":"unavailable","code":503})
                            .to_string()
                            .into_bytes(),
                    ))
                    .unwrap());
            }
            if request.method() == http::Method::PATCH {
                patch_counter.fetch_add(1, Ordering::SeqCst);
                let patch: serde_json::Value =
                    serde_json::from_slice(&request.into_body().collect_bytes().await.unwrap())
                        .unwrap();
                let mut guard = state_handle.lock().unwrap();
                if let Some(annotations) = patch["metadata"]["annotations"].as_object() {
                    for (key, value) in annotations {
                        if let Some(text) = value.as_str() {
                            guard
                                .0
                                .annotations_mut()
                                .insert(key.clone(), text.to_owned());
                        } else if value.is_null() {
                            guard.0.annotations_mut().remove(key);
                        }
                    }
                }
                guard.1 += 1;
                guard.0.metadata.resource_version = Some(guard.1.to_string());
            } else {
                get_counter.fetch_add(1, Ordering::SeqCst);
            }
            let mut agent = serde_json::to_value(&state_handle.lock().unwrap().0).unwrap();
            if runtime_only {
                agent["spec"].as_object_mut().unwrap().retain(|key, _| {
                    matches!(key.as_str(), "desiredState" | "runtimeEpoch" | "slot")
                });
                agent["spec"]["slot"]
                    .as_object_mut()
                    .unwrap()
                    .retain(|key, _| matches!(key.as_str(), "name" | "epoch" | "podUid"));
            }
            let body = serde_json::to_vec(&agent).unwrap();
            Ok(Response::builder()
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap())
        }
    });

    let kube_client = Client::new(kube_service, "tengri");
    let control = ControlPlane::new(
        kube_client.clone(),
        crate::grpc::ControlPlaneConfig {
            identity: crate::identity::WorkloadIdentity::Fixture(port),
            authorization: crate::authz::WorkspaceAuthorization::Fixture,
            guest_authority: crate::guest::authorization::GuestAuthority::fixture(),
            namespace: "tengri".into(),
            default_image: format!("registry.example/nanoagent@sha256:{}", "b".repeat(64)),
            architecture: crate::crd::MicroVMArchitecture::Amd64,
            database: Arc::new(crate::control::Database::unconnected_fixture()),
            auth: crate::auth::Authenticator::fixture("https://proompteng.ai".into()),
            public_url: "https://tengri.example.test".into(),
            preview_origin: crate::gateway::PreviewOrigin::parse(
                "https://tengri-{session}.example.test".into(),
                "https://tengri.example.test".into(),
            )
            .unwrap(),
        },
        crate::activity::ActivityTracker::new(kube_client, "tengri".into()),
    )
    .unwrap();

    let mut principal = principal();
    principal.context.workspace_uid = ready_agent.uid().unwrap();
    principal.context.runtime_epoch = ready_agent.spec.runtime_epoch.clone();
    let text_input = Input {
        fast_mode: Some(true),
        ..input()
    };

    // 1. Text-only preparation does ZERO Kube/guest I/O.
    assert_eq!(
        control.prepare_durable_run(&principal, &text_input).await,
        State::Accepted
    );
    assert_eq!(agent_gets.load(Ordering::SeqCst), 0);
    assert_eq!(agent_patches.load(Ordering::SeqCst), 0);
    assert_eq!(turn_starts.load(Ordering::SeqCst), 0);

    // 2. Single pinned guest acquisition + handoff dispatches turn/start with 1 pinned_start_guest
    // (1 GET + 1 pin PATCH) and 1 control admission on turn/start (1 GET + 1 activity PATCH).
    let guest = control
        .pin_durable_run(&principal, &text_input)
        .await
        .unwrap();
    assert_eq!(agent_gets.load(Ordering::SeqCst), 1);
    assert_eq!(agent_patches.load(Ordering::SeqCst), 1);
    let running = control
        .dispatch_durable_run_with_guest(&principal, &text_input, Some(guest))
        .await;
    assert_eq!(
        running,
        State::Running {
            turn_id: "turn-native-1".into()
        }
    );
    assert_eq!(agent_gets.load(Ordering::SeqCst), 2);
    assert_eq!(agent_patches.load(Ordering::SeqCst), 2);
    assert_eq!(turn_starts.load(Ordering::SeqCst), 1);
    assert_eq!(
        agent_state
            .lock()
            .unwrap()
            .0
            .annotations()
            .get(crate::activity::ACTIVE_RUN_ANNOTATION),
        Some(&serde_json::to_string(&vec![text_input.id.clone()]).unwrap())
    );

    // 3. Simulated crash replay (cached guest absent) with unavailable guest enters NeedsReconciliation
    // with ZERO duplicate turn/start calls, then reconciles by native receipt once available.
    fail_agent.store(true, Ordering::SeqCst);
    let uncertain = control
        .dispatch_durable_run_with_guest(&principal, &text_input, None)
        .await;
    assert!(matches!(
        uncertain,
        State::NeedsReconciliation { turn_id: None, .. }
    ));
    assert_eq!(turn_starts.load(Ordering::SeqCst), 1);

    fail_agent.store(false, Ordering::SeqCst);
    let reconciled = control
        .reconcile_durable_run(&principal, &text_input, &uncertain)
        .await;
    assert_eq!(
        reconciled,
        State::Succeeded {
            turn_id: "turn-native-1".into()
        }
    );
    assert_eq!(reconciles.load(Ordering::SeqCst), 1);
    assert_eq!(turn_starts.load(Ordering::SeqCst), 1);

    runtime_only.store(true, Ordering::SeqCst);
    let stop = Control {
        id: Uuid::new_v4().to_string(),
        run_id: text_input.id.clone(),
        agent_id: text_input.agent_id.clone(),
        principal: principal.clone(),
        method: "turn/interrupt".into(),
        params: serde_json::json!({}),
    };
    assert_eq!(
        control
            .observe_durable_run(&principal, &text_input, &running)
            .await,
        reconciled
    );
    assert_eq!(
        control.stop_durable_run(&stop, &text_input, &running).await,
        reconciled
    );
    assert_eq!(
        *interrupts.lock().unwrap(),
        [serde_json::json!({
            "threadId": text_input.thread_id,
            "turnId": "turn-native-1",
            "clientUserMessageId": stop.id,
        })]
    );
    control
        .release_run_pin(&principal, &text_input)
        .await
        .unwrap();
    assert!(
        !agent_state
            .lock()
            .unwrap()
            .0
            .annotations()
            .contains_key(crate::activity::ACTIVE_RUN_ANNOTATION)
    );
    assert_eq!(turn_starts.load(Ordering::SeqCst), 1);

    // 4. Image-bearing preparation still validates attachment revisions and rejects changed images.
    let good_revision = format!("{:x}", Sha256::digest(b"original-image"));
    let image_input = Input {
        images: vec![Image {
            path: "/workspace/.tengri-attachments/pic.png".into(),
            revision: good_revision,
        }],
        ..input()
    };
    assert_eq!(
        control.prepare_durable_run(&principal, &image_input).await,
        State::Accepted
    );
    assert_eq!(file_reads.load(Ordering::SeqCst), 1);

    *image_bytes.lock().unwrap() = b"tampered-image".to_vec();
    assert_eq!(
        control.prepare_durable_run(&principal, &image_input).await,
        State::Rejected {
            reason: "an accepted image is missing or changed".into()
        }
    );
    assert_eq!(file_reads.load(Ordering::SeqCst), 2);

    agent_state.lock().unwrap().0.annotations_mut().insert(
        crate::activity::ACTIVE_RUN_ANNOTATION.into(),
        "invalid pin set".into(),
    );
    let blocked_input = input();
    let blocked = match control.pin_durable_run(&principal, &blocked_input).await {
        Ok(_) => panic!("a new run must not overwrite unreadable pins"),
        Err(state) => state,
    };
    assert!(matches!(blocked, State::WaitingForGuest { .. }));
    assert_eq!(turn_starts.load(Ordering::SeqCst), 1);
}
