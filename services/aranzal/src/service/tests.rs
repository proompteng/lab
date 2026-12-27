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
            observer.seal().unwrap();
        } else {
            assert_eq!(observer.interrupt(r.unwrap_err()), Fault::Provider(409));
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
fn occupied_preopen_stream_reserves_regular_hours_without_more_connections() {
    let day = Session::new("2026-12-28", 16).unwrap();
    let start = day.open - START_EARLY;
    for first in [Fault::Provider(406), Fault::Disconnected] {
        let mut at = start;
        let mut minutes = vec![0];
        for attempt in 1..MAX_ATTEMPTS {
            let delay = retry_delay(first, attempt, day, at);
            at += delay.as_nanos() as u64;
            minutes.push((at - start) / (60 * SECOND));
        }
        assert_eq!(at, day.open + 60 * SECOND);
        if first == Fault::Provider(406) {
            assert_eq!(minutes, [0, 1, 3, 7, 90, 92]);
        }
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
