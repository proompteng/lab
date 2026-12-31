//! All protocol fixtures run over in-memory duplex streams, never the provider.
use super::*;
use std::{cell::Cell, fs, net::SocketAddr};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex},
    net::TcpStream,
    sync::oneshot,
};
use tokio_tungstenite::tungstenite::protocol::Role;

fn directory(name: &str) -> PathBuf {
    env::temp_dir().join(format!(
        "aranzal-{}-{name}-{}",
        std::process::id(),
        now_ns()
    ))
}
fn keypair() -> Credentials {
    Credentials::load(Some("PKfixture".into()), Some("fixture-only".into()))
        .unwrap()
        .unwrap()
}

#[test]
fn only_complete_paper_configuration_is_accepted() {
    assert!(Credentials::load(None, None).unwrap().is_none());
    assert!(Credentials::load(Some("PKfixture".into()), None).is_err());
    for (k, s) in [
        ("AKfixture", "x"),
        ("PKfixture", ""),
        ("PKfixture", "x\n"),
        ("", "x"),
        ("PK", "x"),
    ] {
        assert!(Credentials::load(Some(k.into()), Some(s.into())).is_err());
    }
    assert_eq!(keypair().key, "PKfixture");
}

#[test]
fn dated_session_and_early_close_are_explicit() {
    let short = Session::new("2026-12-24", 13).unwrap();
    let normal = Session::new("2026-12-28", 16).unwrap();
    for session in [short, normal] {
        assert_eq!(calendar(session.open).unwrap().1, Some(session));
        assert!(!in_window(session, session.open - START_EARLY - 1));
        assert!(in_window(session, session.open - START_EARLY));
        assert!(in_window(session, session.close - 1));
        assert!(!in_window(session, session.close));
    }
    for days in [1, 2, 3] {
        assert_eq!(
            calendar(short.open + days * 86400 * SECOND).unwrap().1,
            None
        );
    }
    let beyond = Session::new("2029-01-05", 16).unwrap();
    assert_eq!(calendar(beyond.open), Err(Fault::Calendar));
}

#[test]
fn provider_faults_have_bounded_retry_and_no_payload_echo() {
    for code in [400, 401, 402, 403, 404, 405, 406, 407, 409, 410, 500] {
        let raw = json!([{"T":"error","code":code,"msg":"sensitive fixture"}]).to_string();
        let fault = socket::reported(raw.as_bytes(), Fault::Protocol);
        assert_eq!(fault, Fault::Provider(code));
        assert_eq!(fault.transient(), matches!(code, 406 | 500));
        assert!(!fault.name().contains("fixture"));
    }
    assert_eq!(Fault::Provider(409).name(), "iex_entitlement_required");
    assert!(!Fault::Quota.transient());
    assert!(!Fault::Clock.transient());
    assert!(!Fault::Subscription.transient());
}

#[test]
fn warmth_needs_recent_observations_and_market_authority() {
    let now = 100 * SECOND;
    let mut s = Status {
        phase: "observing",
        last_data: Some(now),
        last_quote: Some(now),
        last_observation: Some(now),
        frames: 10,
        stats: json!({"spy_trading_confirmed":true,"trading_confirmed":10}),
        ..Default::default()
    };
    let live = s.snapshot(now);
    assert_eq!(live["warm"], true);
    assert_eq!(live["capture_ready"], true);
    assert_eq!(live["trading_enabled"], false);
    assert_eq!(live["model_loaded"], false);
    assert_eq!(s.snapshot(now + 16 * SECOND)["feed_ready"], false);
    assert_eq!(s.snapshot(now - 1)["feed_ready"], false);
    s.stats["spy_trading_confirmed"] = json!(false);
    assert_eq!(s.snapshot(now)["warm"], false);
    s.stats["spy_trading_confirmed"] = json!(true);
    s.stats["trading_confirmed"] = json!(9);
    assert_eq!(s.snapshot(now)["warm"], false);
    s.phase = "backoff";
    assert_eq!(s.snapshot(now)["capture_ready"], false);
    assert_eq!(s.snapshot(now)["trading_confirmed"], 0);
}

async fn fetch(address: SocketAddr, request: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(address).await.unwrap();
    let raw = format!("{request} HTTP/1.1\r\nHost: localhost\r\n\r\n");
    stream.write_all(raw.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    let (header, body) = response.split_once("\r\n\r\n").unwrap();
    assert!(header.contains("Cache-Control: no-store"));
    (
        header.split_whitespace().nth(1).unwrap().parse().unwrap(),
        serde_json::from_str(body).unwrap(),
    )
}

#[tokio::test]
async fn localhost_standby_is_idle_and_explicit() {
    for keys in [Ok(None), Err("paper_key_required")] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = listener.local_addr().unwrap();
        let dir = directory("standby");
        let (tx, rx) = oneshot::channel();
        let server = run(listener, keys, dir.clone(), async { rx.await.unwrap() });
        let client = async {
            assert_eq!(fetch(at, "GET /healthz").await.0, 200);
            let (code, state) = fetch(at, "GET /readyz").await;
            assert_eq!(code, 503);
            assert_eq!(state["ready"], false);
            assert_eq!(state["attempts"], 0);
            for flag in [
                "authenticated",
                "subscribed",
                "warm",
                "capture_ready",
                "feed_ready",
                "trading_enabled",
                "orders_enabled",
            ] {
                assert_eq!(state[flag], false);
            }
            assert_eq!(fetch(at, "GET /status").await.1, state);
            assert_eq!(fetch(at, "GET /other").await.0, 404);
            assert_eq!(fetch(at, "POST /status").await.0, 405);
            tx.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(server, client);
        result.unwrap();
        assert!(!dir.exists());
    }
}

type Memory = WebSocketStream<DuplexStream>;
async fn pair() -> (Memory, Memory) {
    let (a, b) = duplex(256 << 10);
    tokio::join!(
        WebSocketStream::from_raw_socket(a, Role::Client, None),
        WebSocketStream::from_raw_socket(b, Role::Server, None)
    )
}
async fn send(ws: &mut Memory, value: Value) {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}
#[tokio::test]
async fn relay_reader_cannot_send_a_key_or_a_subscription() {
    let (mut client, mut peer) = pair().await;
    let read = subscription_ack(&mut client);
    let supply = async {
        assert!(
            timeout(
                Duration::from_millis(10),
                futures_util::StreamExt::next(&mut peer)
            )
            .await
            .is_err()
        );
        send(&mut peer, ack()).await;
    };
    let (reply, ()) = tokio::join!(read, supply);
    assert_eq!(
        serde_json::from_slice::<Value>(&reply.unwrap().into_data()).unwrap(),
        ack()
    );
}

fn ack() -> Value {
    json!([{"T":"subscription","trades":STREAM_SYMBOLS,"quotes":STREAM_SYMBOLS,
        "lulds":STREAM_SYMBOLS,"statuses":STREAM_SYMBOLS,"corrections":STREAM_SYMBOLS,
        "cancelErrors":STREAM_SYMBOLS,"bars":[],"updatedBars":[],"dailyBars":[]}])
}

#[tokio::test]
async fn only_data_is_recorded_and_faults_do_not_publish() {
    let session = Session::new("2026-12-28", 16).unwrap();
    let date = calendar(session.open).unwrap().0;
    let symbols = STREAM_SYMBOLS.map(String::from);
    let id = session.open + 360 * SECOND + 123;
    for (good, diagnostic) in [(true, false), (false, false), (true, true), (false, true)] {
        let clock = Cell::new(id);
        let view = Arc::new(Mutex::new(Status::default()));
        let dir = directory("capture");
        let mut observer = Observer {
            clock: || clock.get(),
            view: view.clone(),
            directory: dir.clone(),
            recorder: None,
        };
        let mut wire = IexWire::new(IEX_RELAY_URL, id, session, &symbols, &LOTS).unwrap();
        let (mut client, mut server) = pair().await;
        let sender = async {
            send(&mut server, if diagnostic { limited_ack() } else { ack() }).await;
            let time = "2026-12-28T14:36:00.000000007Z";
            let frame = json!([
                {"T":"s","S":"SPY","t":time,"z":"B","sc":"3","sm":"Resume","rc":"","rm":""},
                {"T":"q","S":"SPY","t":time,"z":"B","c":["R"],"bx":"V","ax":"V","bp":100,"ap":100.01,"bs":200,"as":100}
            ]);
            let actual = if diagnostic {
                json!([{"T":"q","S":"NVDA","t":time,"z":"C","c":["R"],"bx":"V","ax":"V","bp":100,"ap":100.01,"bs":200,"as":100}])
            } else {
                frame
            };
            send(&mut server, actual).await;
            // WebSocket Ping is answered only after the previous data is processed.
            server.send(Message::Ping(vec![1].into())).await.unwrap();
            assert!(matches!(
                futures_util::StreamExt::next(&mut server).await,
                Some(Ok(Message::Pong(_)))
            ));
            if good {
                clock.set(session.close);
            }
            send(
                &mut server,
                json!([{"T":"error","code":409,"msg":"private provider error"}]),
            )
            .await;
        };
        let receiver = observer.stream(&mut client, &mut wire, id, date, session, &symbols);
        let (r, ()) = tokio::join!(receiver, sender);
        if good {
            r.unwrap();
            observer.seal().await.unwrap();
        } else {
            assert_eq!(
                observer.interrupt(r.unwrap_err()).await,
                Fault::Provider(409)
            );
        }
        let files = dir
            .read_dir()
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 1);
        assert_eq!(
            files[0].extension().unwrap(),
            if good { "jsonl" } else { "partial" }
        );
        let body = fs::read_to_string(&files[0]).unwrap();
        assert!(
            !body.contains("private") && !body.contains("auth") && !body.contains("subscription")
        );
        let lines = body
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["frames"], 1);
        assert_eq!(lines[1]["received_ns"], id);
        assert_eq!(
            lines[1]["frame"][usize::from(!diagnostic)]["t"],
            "2026-12-28T14:36:00.000000007Z"
        );
        if diagnostic {
            assert_eq!(lines[0]["format"], "aranzal-iex-primary-1");
            assert_eq!(lines[0]["replayable"], false);
            let status = observer.status().snapshot(id);
            assert_eq!(status["preflight"], "primary_only");
            assert_eq!(status["preflight_reason"], "limited_coverage");
            assert_eq!(status["observed"], 0);
            for flag in [
                "subscribed",
                "capture_ready",
                "warm",
                "feed_ready",
                "trading_enabled",
                "orders_enabled",
            ] {
                assert_eq!(status[flag], false);
            }
        } else {
            assert_eq!(lines[0]["format"], "aranzal-iex-1");
        }
        fs::remove_file(&files[0]).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}

#[tokio::test]
async fn fixed_relay_endpoint_sends_no_provider_credentials() {
    assert_eq!(
        IEX_RELAY_URL,
        "ws://torghut-ws.bayn.svc.cluster.local:8098/iex"
    );
    let (client, mut peer) = duplex(8192);
    let dial = tokio_tungstenite::client_async(IEX_RELAY_URL, client);
    let inspect = async move {
        let mut request = [0u8; 8192];
        let n = peer.read(&mut request).await.unwrap();
        let text = std::str::from_utf8(&request[..n]).unwrap().to_lowercase();
        assert!(text.starts_with("get /iex http/1.1\r\n"));
        assert!(text.contains("host: torghut-ws.bayn.svc.cluster.local:8098"));
        assert!(
            !text.contains("authorization") && !text.contains("apca") && !text.contains("secret")
        );
    };
    let (result, ()) = tokio::join!(dial, inspect);
    assert!(result.is_err());
}

#[tokio::test]
async fn preflight_verifies_exact_roster_then_closes_without_recording() {
    let mut partial = ack();
    partial[0]["statuses"] = json!([]);
    for (reply, expected) in [
        (ack(), Ok(())),
        (partial, Err(Fault::Subscription)),
        (
            json!([{"T":"error","code":406,"msg":"private"}]),
            Err(Fault::Provider(406)),
        ),
    ] {
        let at = 1_798_324_000_000_000_000;
        let view = Arc::new(Mutex::new(Status {
            configured: true,
            phase: "preflight",
            preflight: "pending",
            ..Default::default()
        }));
        let observer = Observer {
            clock: || at,
            view,
            directory: directory("probe"),
            recorder: None,
        };
        let (mut client, mut peer) = pair().await;
        let sender = async {
            send(&mut peer, reply).await;
            assert!(matches!(
                futures_util::StreamExt::next(&mut peer).await,
                Some(Ok(Message::Close(_)))
            ));
        };
        let (result, ()) = timeout(Duration::from_secs(5), async {
            tokio::join!(observer.probe(&mut client), sender)
        })
        .await
        .unwrap();
        assert_eq!(result, expected);
        let mut status = observer.status();
        status.note_preflight(result, at);
        status.phase = "market_closed";
        let snapshot = status.snapshot(at);
        assert_eq!(snapshot["capture_ready"], false);
        assert_eq!(snapshot["frames"], 0);
        assert_eq!(snapshot["attempts"], 0);
        assert_eq!(snapshot["subscribed"], false);
        assert_eq!(snapshot["preflight_ns"], at);
        assert!(!observer.directory.exists());
        if result.is_ok() {
            assert_eq!(snapshot["preflight"], "passed");
            assert_eq!(
                snapshot["ack_counts"],
                json!({"quotes":14,"trades":14,"statuses":14,"lulds":14,"corrections":14,"cancelErrors":14})
            );
        } else {
            assert_eq!(snapshot["preflight"], "failed");
            assert!(snapshot["ack_counts"].is_null());
            if result == Err(Fault::Provider(406)) {
                assert_eq!(snapshot["preflight_reason"], "connection_limit");
                assert_eq!(snapshot["preflight_provider_code"], 406);
                assert_eq!(snapshot["ready"], true);
                status.note_preflight(Ok(()), at + 1);
                assert_eq!(status.snapshot(at)["preflight"], "failed");
            }
        }
        assert!(!snapshot.to_string().contains("private"));
    }
}

#[test]
fn private_relay_backoff_recovers_quickly_caps_flaps_and_clamps_to_close() {
    let day = Session::new("2026-12-30", 16).unwrap();
    let mid = day.open + 3600 * SECOND;
    let transient = (1..=7)
        .map(|s| retry_delay(Fault::Disconnected, s, day, mid).as_secs())
        .collect::<Vec<_>>();
    assert_eq!(transient, [1, 2, 3, 5, 8, 15, 15]);
    assert_eq!(
        retry_delay(Fault::Connect, 1, day, mid),
        Duration::from_secs(1)
    );
    assert_eq!(
        retry_delay(Fault::Idle, 2, day, mid),
        Duration::from_secs(2)
    );
    let limited = (1..=5)
        .map(|s| retry_delay(Fault::Provider(406), s, day, mid).as_secs())
        .collect::<Vec<_>>();
    assert_eq!(limited, [5, 10, 20, 30, 30]);
    assert_eq!(
        retry_delay(Fault::Disconnected, 6, day, day.close - 4 * SECOND),
        Duration::from_secs(4)
    );
    assert_eq!(
        retry_delay(Fault::Provider(406), 4, day, day.close),
        Duration::ZERO
    );
    assert_eq!(
        retry_delay(Fault::Disconnected, 1, day, day.close + SECOND),
        Duration::ZERO
    );
}

fn rfc3339_ns(ns: u64) -> String {
    DateTime::from_timestamp_nanos(ns as i64).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

fn status_grant_frame(ts_ns: u64) -> Value {
    let t = rfc3339_ns(ts_ns);
    Value::Array(
        STREAM_SYMBOLS
            .iter()
            .map(|&sym| {
                if sym == "SPY" {
                    json!({"T":"s","S":sym,"t":t,"z":"B","sc":"3","sm":"Resume","rc":"","rm":""})
                } else {
                    json!({"T":"s","S":sym,"t":t,"z":"C","sc":"T","sm":"Trading Resumption","rc":"","rm":""})
                }
            })
            .collect(),
    )
}

fn quote_frame(sym: &str, ts_ns: u64) -> Value {
    let z = if sym == "SPY" { "B" } else { "C" };
    json!([{"T":"q","S":sym,"t":rfc3339_ns(ts_ns),"z":z,"c":["R"],"bx":"V","ax":"V","bp":100.0,"ap":100.01,"bs":200,"as":100}])
}

async fn ping_processed(server: &mut Memory) {
    server.send(Message::Ping(vec![7].into())).await.unwrap();
    assert!(matches!(
        timeout(
            Duration::from_secs(5),
            futures_util::StreamExt::next(server)
        )
        .await
        .unwrap(),
        Some(Ok(Message::Pong(_)))
    ));
}

async fn wait_for_checkpoint(view: &View, min_frames: u64) {
    timeout(Duration::from_secs(5), async {
        loop {
            if view.lock().unwrap().frames >= min_frames {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
}

fn replay_segment(path: &std::path::Path) -> (Value, String) {
    let bytes = fs::read(path).unwrap();
    let sha = {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(&bytes))
    };
    let capture = aranzal::iex::Capture::new(bytes.as_slice(), &sha).unwrap();
    let gate = Gate::load("rules", &[], capture.session(), 120).unwrap();
    let params = aranzal::replay::Experiment {
        capital: 100_000 * aranzal::USD,
        delay_ns: 100 * aranzal::MS,
        report_ns: 50 * aranzal::MS,
        stress: false,
    };
    let mut out = Vec::new();
    let report = aranzal::replay::replay(capture, &mut out, params, gate, Arm::Union).unwrap();
    (report, sha)
}

fn dir_files(dir: &std::path::Path) -> Vec<PathBuf> {
    let mut files = dir
        .read_dir()
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect::<Vec<_>>();
    files.sort();
    files
}

fn cleanup(dir: &std::path::Path) {
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn recreate_disconnect_recovers_quickly_seals_interrupted_segment_and_preserves_cold_grants()
{
    use std::os::unix::fs::PermissionsExt;
    use tokio::sync::Notify;

    let session = Session::new("2026-12-30", 16).unwrap();
    // 2026-12-30 20:56:07.964Z = close (21:00:00Z) - (3*60 + 52)s - 36ms
    let disconnect_ns = session.close - 232 * SECOND - 36 * aranzal::MS;
    // torghut-ws Recreate starts listening before full relay ACK at 20:56:24.061Z
    let relay_listening_ns = session.close - 222 * SECOND;
    let relay_ack_ns = session.close - 216 * SECOND + 61 * aranzal::MS;
    let clock = Arc::new(std::sync::atomic::AtomicU64::new(
        session.open - 90 * 60 * SECOND,
    ));
    let clock_get = {
        let c = clock.clone();
        move || c.load(std::sync::atomic::Ordering::SeqCst)
    };
    let view = Arc::new(Mutex::new(Status {
        configured: true,
        phase: "starting",
        preflight: "passed",
        ..Default::default()
    }));
    let dir = directory("recreate-1230");
    let mut observer = Observer {
        clock: clock_get,
        view: view.clone(),
        directory: dir.clone(),
        recorder: None,
    };

    let delays = Arc::new(Mutex::new(Vec::<(u64, Duration)>::new()));
    let dial_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let stop = Arc::new(Notify::new());
    let server_tasks = Arc::new(Mutex::new(Vec::<tokio::task::JoinHandle<()>>::new()));
    let pre_reconnect_status = Arc::new(Mutex::new(None::<Value>));
    let post_grant_status = Arc::new(Mutex::new(None::<Value>));
    let conn1_live_status = Arc::new(Mutex::new(None::<Value>));
    let first_disconnect_delay = Arc::new(Mutex::new(None::<Duration>));
    let first_disconnect_reason = Arc::new(Mutex::new(None::<&'static str>));

    let dial = {
        let clock = clock.clone();
        let view = view.clone();
        let dial_count = dial_count.clone();
        let server_tasks = server_tasks.clone();
        let conn1_live_status = conn1_live_status.clone();
        let pre_reconnect_status = pre_reconnect_status.clone();
        let post_grant_status = post_grant_status.clone();
        move || {
            let n = dial_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            let now = clock.load(std::sync::atomic::Ordering::SeqCst);
            let clock = clock.clone();
            let view = view.clone();
            let server_tasks = server_tasks.clone();
            let conn1_live_status = conn1_live_status.clone();
            let pre_reconnect_status = pre_reconnect_status.clone();
            let post_grant_status = post_grant_status.clone();
            async move {
                // Attempts 1..=4: premarket transient interruptions (13:00Z..13:15Z)
                if n <= 4 {
                    clock.store(
                        session.open - (90 - n as u64 * 3) * 60 * SECOND,
                        std::sync::atomic::Ordering::SeqCst,
                    );
                    let (client, mut server) = pair().await;
                    let task = tokio::spawn(async move {
                        let _ = server
                            .close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Again,
                                reason: "unavailable".into(),
                            }))
                            .await;
                    });
                    server_tasks.lock().unwrap().push(task);
                    return Ok(client);
                }
                // Attempt 5: sustained session from 13:16Z until 20:56:07.964Z Recreate disconnect
                if n == 5 {
                    let start_ns = session.open - 74 * 60 * SECOND;
                    clock.store(start_ns, std::sync::atomic::Ordering::SeqCst);
                    let (client, mut server) = pair().await;
                    let task = tokio::spawn(async move {
                        send(&mut server, ack()).await;
                        send(&mut server, status_grant_frame(start_ns)).await;
                        clock.store(start_ns + 1, std::sync::atomic::Ordering::SeqCst);
                        send(&mut server, quote_frame("SPY", start_ns + 1)).await;
                        ping_processed(&mut server).await;
                        wait_for_checkpoint(&view, 2).await;
                        let snap = view.lock().unwrap().snapshot(start_ns + 1);
                        *conn1_live_status.lock().unwrap() = Some(snap);
                        // Stream continuously (< 90s spacing) from 13:16Z until 20:56:07.964Z
                        // so the sustained session ends via transport Close, not Fault::Idle.
                        let mut t = start_ns + 60 * SECOND;
                        while t < disconnect_ns {
                            clock.store(t, std::sync::atomic::Ordering::SeqCst);
                            send(&mut server, quote_frame("SPY", t)).await;
                            ping_processed(&mut server).await;
                            t += 60 * SECOND;
                        }
                        clock.store(disconnect_ns, std::sync::atomic::Ordering::SeqCst);
                        send(&mut server, quote_frame("SPY", disconnect_ns - SECOND)).await;
                        ping_processed(&mut server).await;
                        // Abrupt TCP EOF without a Close handshake mirrors IexRelay.stop()
                        // (tungstenite reports ResetWithoutClosingHandshake).
                        drop(server);
                    });
                    server_tasks.lock().unwrap().push(task);
                    return Ok(client);
                }
                // Between 20:56:07.964Z and 20:56:18Z: relay pod is down (Connect failure)
                if now < relay_listening_ns {
                    return Err(Fault::Connect);
                }
                // Between 20:56:18Z and 20:56:24.061Z: relay returns TRY_AGAIN_LATER
                if now < relay_ack_ns {
                    let (client, mut server) = pair().await;
                    let task = tokio::spawn(async move {
                        let _ = server
                            .close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Again,
                                reason: "unavailable".into(),
                            }))
                            .await;
                    });
                    server_tasks.lock().unwrap().push(task);
                    return Ok(client);
                }
                // At/after 20:56:24.061Z: new relay serves full ACK and cold stream until close
                let (client, mut server) = pair().await;
                let task = tokio::spawn(async move {
                    send(&mut server, ack()).await;
                    // Quote-only frame before any status grant on conn2: grants must stay cold
                    send(&mut server, quote_frame("SPY", now)).await;
                    ping_processed(&mut server).await;
                    wait_for_checkpoint(&view, 1).await;
                    *pre_reconnect_status.lock().unwrap() =
                        Some(view.lock().unwrap().snapshot(now));
                    // Now send fresh explicit status grants + quote frame
                    let grant_ns = now + SECOND;
                    clock.store(grant_ns, std::sync::atomic::Ordering::SeqCst);
                    send(&mut server, status_grant_frame(grant_ns)).await;
                    clock.store(grant_ns + 1, std::sync::atomic::Ordering::SeqCst);
                    send(&mut server, quote_frame("SPY", grant_ns + 1)).await;
                    ping_processed(&mut server).await;
                    wait_for_checkpoint(&view, 3).await;
                    *post_grant_status.lock().unwrap() =
                        Some(view.lock().unwrap().snapshot(grant_ns + 1));
                    // Advance to regular close (21:00:00Z)
                    clock.store(session.close, std::sync::atomic::Ordering::SeqCst);
                    send(&mut server, quote_frame("SPY", session.close - 1)).await;
                });
                server_tasks.lock().unwrap().push(task);
                Ok(client)
            }
        }
    };

    let wait = {
        let clock = clock.clone();
        let view = view.clone();
        let delays = delays.clone();
        let stop = stop.clone();
        let first_disconnect_delay = first_disconnect_delay.clone();
        let first_disconnect_reason = first_disconnect_reason.clone();
        move |delay: Duration| {
            let clock = clock.clone();
            let view = view.clone();
            let delays = delays.clone();
            let stop = stop.clone();
            let first_disconnect_delay = first_disconnect_delay.clone();
            let first_disconnect_reason = first_disconnect_reason.clone();
            async move {
                let now = clock.load(std::sync::atomic::Ordering::SeqCst);
                let (phase, reason) = {
                    let s = view.lock().unwrap();
                    (s.phase, s.reason)
                };
                if phase == "market_closed" {
                    stop.notify_one();
                    future::pending::<()>().await;
                }
                if now >= disconnect_ns {
                    let mut first = first_disconnect_delay.lock().unwrap();
                    if first.is_none() {
                        *first = Some(delay);
                        *first_disconnect_reason.lock().unwrap() = reason;
                    }
                }
                delays.lock().unwrap().push((now, delay));
                clock.store(
                    now + delay.as_nanos() as u64,
                    std::sync::atomic::Ordering::SeqCst,
                );
            }
        }
    };

    let run_result = timeout(Duration::from_secs(15), async {
        tokio::select! {
            r = observer.monitor_with(dial, wait) => Err(format!("monitor exited early: {r:?}")),
            _ = stop.notified() => Ok(()),
        }
    })
    .await
    .unwrap();
    run_result.unwrap();

    let tasks: Vec<_> = server_tasks.lock().unwrap().drain(..).collect();
    for task in tasks {
        task.await.unwrap();
    }

    // Disconnect must be a clean transport closure (not Fault::Idle) and reset backoff to 1s.
    assert_eq!(
        *first_disconnect_reason.lock().unwrap(),
        Some("disconnected")
    );
    assert_eq!(
        *first_disconnect_delay.lock().unwrap(),
        Some(Duration::from_secs(1))
    );
    let post_disconnect_delays: Vec<u64> = delays
        .lock()
        .unwrap()
        .iter()
        .filter(|(t, _)| *t >= disconnect_ns)
        .map(|(_, d)| d.as_secs())
        .collect();
    assert_eq!(post_disconnect_delays, [1, 2, 3, 5, 8]);
    assert_eq!(post_disconnect_delays.iter().sum::<u64>(), 19);

    // Verify conn1 was live with explicit grants and no trading/order authority.
    let c1 = conn1_live_status.lock().unwrap().clone().unwrap();
    assert_eq!(c1["subscribed"], true);
    assert_eq!(c1["capture_ready"], true);
    assert_eq!(c1["spy_trading_confirmed"], true);
    assert_eq!(c1["trading_confirmed"], 14);
    assert_eq!(c1["trading_enabled"], false);
    assert_eq!(c1["orders_enabled"], false);

    // Verify conn2 started cold without carrying over conn1's status grants.
    let pre = pre_reconnect_status.lock().unwrap().clone().unwrap();
    assert_eq!(pre["subscribed"], true);
    assert_eq!(pre["capture_ready"], true);
    assert_eq!(pre["spy_trading_confirmed"], false);
    assert_eq!(pre["trading_confirmed"], 0);
    assert_eq!(pre["warm"], false);
    assert_eq!(pre["trading_enabled"], false);
    assert_eq!(pre["orders_enabled"], false);

    // Verify conn2 regained grants only after fresh explicit status messages.
    let post = post_grant_status.lock().unwrap().clone().unwrap();
    assert_eq!(post["spy_trading_confirmed"], true);
    assert_eq!(post["trading_confirmed"], 14);
    assert_eq!(post["trading_enabled"], false);
    assert_eq!(post["orders_enabled"], false);

    // Final observer status: 2 separate sealed segments (1 interrupted), 0 partial.
    let final_snap = view.lock().unwrap().snapshot(session.close);
    assert_eq!(final_snap["phase"], "market_closed");
    assert_eq!(final_snap["sealed_segments"], 2);
    assert_eq!(final_snap["interrupted_segments"], 1);
    assert_eq!(final_snap["partial_segments"], 0);
    assert_eq!(final_snap["trading_enabled"], false);
    assert_eq!(final_snap["orders_enabled"], false);

    // Verify directory/file permissions and separate honest incomplete replays.
    assert_eq!(
        fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    let files = dir_files(&dir);
    assert_eq!(files.len(), 2);
    for file in &files {
        assert_eq!(file.extension().unwrap(), "jsonl");
        assert_eq!(
            fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let (report, _) = replay_segment(file);
        assert_eq!(report["capture"]["complete"], false);
        assert_eq!(report["complete"], false);
        assert!(report["pnl_micros"].is_null());
        assert!(report["spy_session_bps"].is_null());
    }
    cleanup(&dir);
}

#[tokio::test]
async fn premarket_disconnect_recovers_before_open_for_complete_regular_session() {
    use tokio::sync::Notify;

    let session = Session::new("2026-12-30", 16).unwrap();
    let clock = Arc::new(std::sync::atomic::AtomicU64::new(
        session.open - 75 * 60 * SECOND,
    ));
    let clock_get = {
        let c = clock.clone();
        move || c.load(std::sync::atomic::Ordering::SeqCst)
    };
    let view = Arc::new(Mutex::new(Status {
        configured: true,
        phase: "starting",
        preflight: "passed",
        ..Default::default()
    }));
    let dir = directory("premarket-recover");
    let mut observer = Observer {
        clock: clock_get,
        view: view.clone(),
        directory: dir.clone(),
        recorder: None,
    };
    let dial_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let stop = Arc::new(Notify::new());
    let server_tasks = Arc::new(Mutex::new(Vec::<tokio::task::JoinHandle<()>>::new()));

    let dial = {
        let clock = clock.clone();
        let dial_count = dial_count.clone();
        let server_tasks = server_tasks.clone();
        move || {
            let n = dial_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            let clock = clock.clone();
            let server_tasks = server_tasks.clone();
            async move {
                let (client, mut server) = pair().await;
                let now = clock.load(std::sync::atomic::Ordering::SeqCst);
                let task = tokio::spawn(async move {
                    send(&mut server, ack()).await;
                    if n == 1 {
                        send(&mut server, quote_frame("SPY", now)).await;
                        ping_processed(&mut server).await;
                        let _ = server.close(None).await;
                    } else {
                        // Feed frames spaced <= 60s (< 90s idle limit) from pre-open to final second of RTH
                        let end = session.close - 500 * aranzal::MS;
                        let mut t = now;
                        while t < end {
                            clock.store(t, std::sync::atomic::Ordering::SeqCst);
                            send(&mut server, quote_frame("SPY", t)).await;
                            ping_processed(&mut server).await;
                            t += 60 * SECOND;
                        }
                        clock.store(end, std::sync::atomic::Ordering::SeqCst);
                        send(&mut server, quote_frame("SPY", end)).await;
                        ping_processed(&mut server).await;
                        clock.store(session.close, std::sync::atomic::Ordering::SeqCst);
                        send(&mut server, quote_frame("SPY", session.close - 1)).await;
                    }
                });
                server_tasks.lock().unwrap().push(task);
                Ok(client)
            }
        }
    };

    let wait = {
        let clock = clock.clone();
        let view = view.clone();
        let stop = stop.clone();
        move |delay: Duration| {
            let clock = clock.clone();
            let view = view.clone();
            let stop = stop.clone();
            async move {
                if view.lock().unwrap().phase == "market_closed" {
                    stop.notify_one();
                    future::pending::<()>().await;
                }
                let now = clock.load(std::sync::atomic::Ordering::SeqCst);
                clock.store(
                    now + delay.as_nanos() as u64,
                    std::sync::atomic::Ordering::SeqCst,
                );
            }
        }
    };

    timeout(Duration::from_secs(15), async {
        tokio::select! {
            r = observer.monitor_with(dial, wait) => panic!("monitor exited early: {r:?}"),
            _ = stop.notified() => {}
        }
    })
    .await
    .unwrap();
    let tasks: Vec<_> = server_tasks.lock().unwrap().drain(..).collect();
    for task in tasks {
        task.await.unwrap();
    }

    let files = dir_files(&dir);
    assert_eq!(files.len(), 2);
    let (seg1, _) = replay_segment(&files[0]);
    let (seg2, _) = replay_segment(&files[1]);
    assert_eq!(seg1["capture"]["complete"], false);
    assert_eq!(seg2["capture"]["complete"], true);
    assert_eq!(
        view.lock().unwrap().snapshot(session.close)["sealed_segments"],
        2
    );
    assert_eq!(
        view.lock().unwrap().snapshot(session.close)["interrupted_segments"],
        1
    );
    assert_eq!(
        view.lock().unwrap().snapshot(session.close)["partial_segments"],
        0
    );
    cleanup(&dir);
}

#[tokio::test]
async fn idle_timeout_seals_prior_prefix_without_gap_and_flaps_stay_bounded() {
    use tokio::sync::Notify;

    let session = Session::new("2026-12-30", 16).unwrap();
    let clock = Arc::new(std::sync::atomic::AtomicU64::new(
        session.open + 60 * SECOND,
    ));
    let clock_get = {
        let c = clock.clone();
        move || c.load(std::sync::atomic::Ordering::SeqCst)
    };
    let view = Arc::new(Mutex::new(Status {
        configured: true,
        phase: "starting",
        preflight: "passed",
        ..Default::default()
    }));
    let dir = directory("idle-and-flaps");
    let mut observer = Observer {
        clock: clock_get,
        view: view.clone(),
        directory: dir.clone(),
        recorder: None,
    };
    let dial_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let delays = Arc::new(Mutex::new(Vec::<u64>::new()));
    let stop = Arc::new(Notify::new());
    let server_tasks = Arc::new(Mutex::new(Vec::<tokio::task::JoinHandle<()>>::new()));

    let dial = {
        let clock = clock.clone();
        let dial_count = dial_count.clone();
        let server_tasks = server_tasks.clone();
        move || {
            let n = dial_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            let clock = clock.clone();
            let server_tasks = server_tasks.clone();
            async move {
                let (client, mut server) = pair().await;
                let now = clock.load(std::sync::atomic::Ordering::SeqCst);
                let task = tokio::spawn(async move {
                    send(&mut server, ack()).await;
                    send(&mut server, quote_frame("SPY", now)).await;
                    ping_processed(&mut server).await;
                    if n == 1 {
                        // Advance clock by 90s before sending next frame to trigger Fault::Idle
                        let gap_ns = now + aranzal::session::MAX_IDLE_NS;
                        clock.store(gap_ns, std::sync::atomic::Ordering::SeqCst);
                        send(&mut server, quote_frame("SPY", gap_ns)).await;
                    } else {
                        let _ = server.close(None).await;
                    }
                });
                server_tasks.lock().unwrap().push(task);
                Ok(client)
            }
        }
    };

    let wait = {
        let clock = clock.clone();
        let delays = delays.clone();
        let stop = stop.clone();
        move |delay: Duration| {
            let clock = clock.clone();
            let delays = delays.clone();
            let stop = stop.clone();
            async move {
                let done = {
                    let mut list = delays.lock().unwrap();
                    list.push(delay.as_secs());
                    list.len() == 8
                };
                if done {
                    stop.notify_one();
                    future::pending::<()>().await;
                }
                let now = clock.load(std::sync::atomic::Ordering::SeqCst);
                clock.store(
                    now + delay.as_nanos() as u64,
                    std::sync::atomic::Ordering::SeqCst,
                );
            }
        }
    };

    timeout(Duration::from_secs(10), async {
        tokio::select! {
            r = observer.monitor_with(dial, wait) => panic!("monitor exited early: {r:?}"),
            _ = stop.notified() => {}
        }
    })
    .await
    .unwrap();
    let tasks: Vec<_> = server_tasks.lock().unwrap().drain(..).collect();
    for task in tasks {
        task.await.unwrap();
    }

    // Repeated short disconnects escalate smoothly and cap at 15s without exhaustion.
    assert_eq!(*delays.lock().unwrap(), [1, 2, 3, 5, 8, 15, 15, 15]);
    assert_eq!(dial_count.load(std::sync::atomic::Ordering::SeqCst), 8);

    // Every segment sealed only the pre-gap frame (1 frame each, never bridging the 90s gap).
    let files = dir_files(&dir);
    assert_eq!(files.len(), 8);
    let (seg1, _) = replay_segment(&files[0]);
    assert_eq!(seg1["capture"]["frames"], 1);
    assert_eq!(seg1["capture"]["complete"], false);
    assert_eq!(view.lock().unwrap().sealed, 8);
    assert_eq!(view.lock().unwrap().interrupted, 8);
    assert_eq!(view.lock().unwrap().partial, 0);
    cleanup(&dir);
}

#[tokio::test]
async fn non_clean_fault_and_primary_only_disconnect_preserve_boundaries() {
    // 1. Provider 409 error leaves .iex.partial, never seals, blocks monitor.
    {
        let session = Session::new("2026-12-30", 16).unwrap();
        let start = session.open + 60 * SECOND;
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(start));
        let view = Arc::new(Mutex::new(Status {
            configured: true,
            phase: "starting",
            preflight: "passed",
            ..Default::default()
        }));
        let dir = directory("fault-409");
        let mut observer = Observer {
            clock: {
                let c = clock.clone();
                move || c.load(std::sync::atomic::Ordering::SeqCst)
            },
            view: view.clone(),
            directory: dir.clone(),
            recorder: None,
        };
        let (client, mut server) = pair().await;
        let task = tokio::spawn(async move {
            send(&mut server, ack()).await;
            send(&mut server, quote_frame("SPY", start)).await;
            ping_processed(&mut server).await;
            send(
                &mut server,
                json!([{"T":"error","code":409,"msg":"entitlement"}]),
            )
            .await;
        });
        let mut client_opt = Some(client);
        let result = observer
            .monitor_with(
                || {
                    let ws = client_opt.take().unwrap();
                    async move { Ok(ws) }
                },
                |_| future::pending(),
            )
            .await;
        task.await.unwrap();
        assert_eq!(result, Err(Fault::Provider(409)));
        let snap = view.lock().unwrap().snapshot(start);
        assert_eq!(snap["sealed_segments"], 0);
        assert_eq!(snap["interrupted_segments"], 0);
        assert_eq!(snap["partial_segments"], 1);
        let files = dir_files(&dir);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].extension().unwrap(), "partial");
        cleanup(&dir);
    }

    // 2. Clean disconnect during primary_only seals .iex-primary.jsonl (never replayable).
    {
        use sha2::{Digest, Sha256};
        use tokio::sync::Notify;

        let session = Session::new("2026-12-30", 16).unwrap();
        let start = session.open + 60 * SECOND;
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(start));
        let view = Arc::new(Mutex::new(Status {
            configured: true,
            phase: "starting",
            preflight: "primary_only",
            ..Default::default()
        }));
        let dir = directory("primary-disconnect");
        let mut observer = Observer {
            clock: {
                let c = clock.clone();
                move || c.load(std::sync::atomic::Ordering::SeqCst)
            },
            view: view.clone(),
            directory: dir.clone(),
            recorder: None,
        };
        let (client, mut server) = pair().await;
        let task = tokio::spawn(async move {
            send(&mut server, limited_ack()).await;
            send(&mut server, quote_frame("NVDA", start)).await;
            ping_processed(&mut server).await;
            let _ = server.close(None).await;
        });
        let mut client_opt = Some(client);
        let stop = Arc::new(Notify::new());
        timeout(Duration::from_secs(10), async {
            tokio::select! {
                r = observer.monitor_with(
                    || {
                        let ws = client_opt.take().unwrap();
                        async move { Ok(ws) }
                    },
                    |_| {
                        let s = stop.clone();
                        async move {
                            s.notify_one();
                            future::pending::<()>().await;
                        }
                    },
                ) => panic!("monitor exited early: {r:?}"),
                _ = stop.notified() => {}
            }
        })
        .await
        .unwrap();
        task.await.unwrap();
        let snap = view.lock().unwrap().snapshot(start);
        assert_eq!(snap["sealed_segments"], 1);
        assert_eq!(snap["interrupted_segments"], 1);
        assert_eq!(snap["partial_segments"], 0);
        assert_eq!(snap["subscribed"], false);
        assert_eq!(snap["capture_ready"], false);
        let files = dir_files(&dir);
        assert_eq!(files.len(), 1);
        assert!(
            files[0]
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .ends_with(".iex-primary.jsonl")
        );
        let data = fs::read(&files[0]).unwrap();
        let header: Value =
            serde_json::from_slice(data.split(|&b| b == b'\n').next().unwrap()).unwrap();
        assert_eq!(header["format"], "aranzal-iex-primary-1");
        assert_eq!(header["replayable"], false);
        let hash = format!("{:x}", Sha256::digest(&data));
        assert!(aranzal::iex::Capture::new(data.as_slice(), &hash).is_err());
        cleanup(&dir);
    }

    // 3. WebSocket protocol / UTF-8 / capacity failures stay Fault::Protocol and leave .iex.partial.
    {
        use tokio_tungstenite::tungstenite::{
            Error as WsError,
            error::{CapacityError, ProtocolError},
        };
        assert_eq!(
            socket::receive_error(WsError::Protocol(
                ProtocolError::ResetWithoutClosingHandshake
            )),
            Fault::Disconnected
        );
        assert_eq!(
            socket::receive_error(WsError::Protocol(ProtocolError::InvalidOpcode(3))),
            Fault::Protocol
        );
        assert_eq!(
            socket::receive_error(WsError::Capacity(CapacityError::MessageTooLong {
                size: 3 << 20,
                max_size: 2 << 20,
            })),
            Fault::Protocol
        );
        assert_eq!(
            socket::receive_error(WsError::ConnectionClosed),
            Fault::Disconnected
        );
        assert_eq!(
            socket::receive_error(WsError::AlreadyClosed),
            Fault::Disconnected
        );

        let session = Session::new("2026-12-30", 16).unwrap();
        let start = session.open + 60 * SECOND;
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(start));
        let view = Arc::new(Mutex::new(Status {
            configured: true,
            phase: "starting",
            preflight: "passed",
            ..Default::default()
        }));
        let dir = directory("ws-protocol-fault");
        let mut observer = Observer {
            clock: {
                let c = clock.clone();
                move || c.load(std::sync::atomic::Ordering::SeqCst)
            },
            view: view.clone(),
            directory: dir.clone(),
            recorder: None,
        };
        let (raw_client, raw_server) = duplex(256 << 10);
        let client = WebSocketStream::from_raw_socket(
            raw_client,
            Role::Client,
            Some(
                tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
                    .max_message_size(Some(2 << 20))
                    .max_frame_size(Some(2 << 20)),
            ),
        )
        .await;
        let task = tokio::spawn(async move {
            let mut server = WebSocketStream::from_raw_socket(raw_server, Role::Server, None).await;
            send(&mut server, ack()).await;
            send(&mut server, quote_frame("SPY", start)).await;
            ping_processed(&mut server).await;
            let mut raw_server = server.into_inner();
            // Invalid unmasked server frame with reserved opcode 0x3 triggers Error::Protocol.
            raw_server.write_all(&[0x83, 0x00]).await.unwrap();
        });
        let mut client_opt = Some(client);
        let result = observer
            .monitor_with(
                || {
                    let ws = client_opt.take().unwrap();
                    async move { Ok(ws) }
                },
                |_| future::pending(),
            )
            .await;
        task.await.unwrap();
        assert_eq!(result, Err(Fault::Protocol));
        let snap = view.lock().unwrap().snapshot(start);
        assert_eq!(snap["sealed_segments"], 0);
        assert_eq!(snap["interrupted_segments"], 0);
        assert_eq!(snap["partial_segments"], 1);
        let files = dir_files(&dir);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].extension().unwrap(), "partial");
        cleanup(&dir);
    }
}

#[test]
fn closed_probe_failure_can_recover_on_real_relay_ack() {
    let mut s = Status::default();
    s.begin_probe();
    s.note_preflight(Err(Fault::Connect), 1);
    assert_eq!(s.preflight_reason, Some("iex_relay_connect_failed"));
    s.begin_probe();
    s.acknowledged(&serde_json::to_vec(&ack()).unwrap(), 3)
        .unwrap();
    assert_eq!(s.preflight, "passed");
    assert_eq!(s.preflight_ns, Some(3));
    assert_eq!(s.preflight_reason, None);
    assert_eq!(s.preflight_code, None);
    assert_eq!(s.snapshot(3)["feed_ready"], false);
    assert_eq!(s.snapshot(3)["transport"], "shared_iex");
}

fn limited_ack() -> Value {
    json!([{
        "T":"subscription", "quotes":["TSLA","GOOGL","META","AMZN","AAPL","MSFT","NVDA"],
        "trades":["NVDA"],"statuses":[],"lulds":[],"corrections":["NVDA"],"cancelErrors":["NVDA"],
        "bars":["AAPL","AMD","AMZN","AVGO","COHR","CRDO","GOOGL","INTC","IWM","LITE","META",
                "MRVL","MSFT","MU","NFLX","NVDA","QQQ","SMH","SNDK","SPY","TSLA","WDC"]
    }])
}

#[tokio::test]
async fn restricted_preflight_and_capture_never_report_full_coverage() {
    let at = 1_798_324_000_000_000_000;
    let observer = Observer {
        clock: || at,
        view: Arc::new(Mutex::new(Status::default())),
        directory: directory("restricted"),
        recorder: None,
    };
    let (mut client, mut server) = pair().await;
    observer.status().begin_probe();
    send(&mut server, limited_ack()).await;
    observer.probe(&mut client).await.unwrap();
    let mut state = observer.status();
    assert_eq!(state.snapshot(at)["preflight"], "primary_only");
    assert_eq!(state.snapshot(at)["ack_counts"]["quotes"], 7);
    assert!(!observer.directory.exists());
    state.phase = "observing";
    state.last_data = Some(at);
    state.frames = 1;
    let live = state.snapshot(at);
    assert_eq!(live["diagnostic_capture_ready"], true);
    assert_eq!(live["capture_ready"], false);
    assert_eq!(live["subscribed"], false);
    assert_eq!(
        state.snapshot(at + 16 * SECOND)["diagnostic_capture_ready"],
        false
    );
    state.reset_segment();
    state
        .acknowledged(&serde_json::to_vec(&ack()).unwrap(), at + 1)
        .unwrap();
    assert_eq!(state.snapshot(at + 1)["preflight"], "passed");
    assert_eq!(state.snapshot(at + 1)["primary_only"], false);
}
