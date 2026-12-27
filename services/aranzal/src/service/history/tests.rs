// No listener or live endpoint. The middleware always terminates requests in memory.
use super::*;
use flate2::read::GzDecoder;
use std::io::Read;
use ureq::{
    Body, SendBody,
    http::{Request, Response},
    middleware::MiddlewareNext,
};

const DAY: &str = "2026-12-23";

fn job(kind: &str) -> Job {
    Job::new(DAY, kind, 1_798_329_600_000_000_000).unwrap()
}

#[test]
fn past_regular_sessions_have_exact_inclusive_bounds() {
    let j = job("quotes");
    assert_eq!(j.start, "2026-12-23T14:30:00Z");
    assert_eq!(j.end, "2026-12-23T20:59:59.999999999Z");
    let now = 1_798_329_600_000_000_000;
    for (date, start, end) in [
        ("2026-12-24", "14:30:00Z", "17:59:59.999999999Z"),
        ("2026-07-06", "13:30:00Z", "19:59:59.999999999Z"),
    ] {
        let j = Job::new(date, "trades", now).unwrap();
        assert_eq!(j.start, format!("{date}T{start}"));
        assert_eq!(j.end, format!("{date}T{end}"));
    }
    for date in [
        "2026-12-25",
        "2026-12-26",
        "2026-12-28",
        "2025-12-23",
        "2026-2-2",
        "2026-12-23?",
    ] {
        assert!(Job::new(date, "quotes", now).is_err());
    }
    for kind in ["sip", "quotes?feed=sip", "latest", "TRADES"] {
        assert!(Job::new(DAY, kind, now).is_err());
    }
    assert!(Job::new(DAY, "trades", j.session.close).is_err());
}

fn keys() -> Credentials {
    Credentials {
        key: "PKsynthetic".into(),
        secret: "secret-fixture".into(),
    }
}

fn fake(answer: impl Fn(&Request<SendBody>) -> (u16, Vec<u8>) + Send + Sync + 'static) -> Agent {
    config()
        .middleware(move |req: Request<SendBody>, _: MiddlewareNext| {
            let (status, bytes) = answer(&req);
            Ok(Response::builder()
                .status(status)
                .body(Body::builder().data(bytes))
                .unwrap())
        })
        .build()
        .new_agent()
}

fn symbol<'a>(r: &'a Request<SendBody>) -> &'a str {
    r.uri()
        .query()
        .unwrap()
        .split('&')
        .find_map(|s| s.strip_prefix("symbols="))
        .unwrap()
}

fn row(kind: &str, t: &str) -> Value {
    match kind {
        "quotes" => {
            json!({"t":t,"bx":"V","ax":"V","ap":100.001001,"bp":99.999999,"as":120,"bs":300,"c":["R"],"z":"C"})
        }
        "trades" => {
            json!({"t":t,"x":"V","p":99.999999,"s":5,"c":[" ","F"],"z":"B","i":9007199254740993u64})
        }
        _ => unreachable!(),
    }
}

fn digest(input: &[u8]) -> String {
    format!("{:x}", Sha256::digest(input))
}

#[test]
fn typed_iex_download_walks_every_cursor_and_seals_compressed_and_raw_hashes() {
    for (kind, n) in [("quotes", 500), ("trades", 1)] {
        let agent = fake(move |r| {
            let name = symbol(r);
            assert!(SYMBOLS.contains(&name));
            assert_eq!(r.method(), "GET");
            assert_eq!(r.uri().scheme_str(), Some("https"));
            assert_eq!(r.uri().authority().unwrap().as_str(), "data.alpaca.markets");
            assert_eq!(r.uri().path(), format!("/v2/stocks/{kind}"));
            assert!(r.headers()["APCA-API-KEY-ID"] == "PKsynthetic");
            assert!(r.headers()["APCA-API-SECRET-KEY"] == "secret-fixture");
            let query = r.uri().query().unwrap();
            let params = query.split('&').collect::<Vec<_>>();
            for expected in [
                "feed=iex",
                "limit=10000",
                "sort=asc",
                "asof=-",
                "start=2026-12-23T14%3A30%3A00Z",
                "end=2026-12-23T20%3A59%3A59.999999999Z",
            ] {
                assert!(params.contains(&expected), "{query}");
            }
            let more = params.len() == 7;
            if !more {
                assert_eq!(params.len(), 8);
                assert!(params.contains(&"page_token=abc%2B%2F%3D%26feed%3Dsip"));
            }
            let t = if more {
                "2026-12-23T14:30:00Z"
            } else {
                "2026-12-23T20:59:59.999999999Z"
            };
            let next = more.then_some("abc+/=&feed=sip");
            let data = json!({kind:{name:vec![row(kind,t);n]},"next_page_token":next});
            (200, data.to_string().into_bytes())
        });
        assert!(agent.config().https_only());
        assert!(agent.config().proxy().is_none());
        assert_eq!(agent.config().max_redirects(), 0);
        let mut zipped = Vec::new();
        let receipt = download(&job(kind), &agent, &keys(), Duration::ZERO, &mut zipped).unwrap();
        assert_eq!(receipt["bytes"], zipped.len());
        assert_eq!(receipt["sha256"], digest(&zipped));
        let mut all = Vec::new();
        GzDecoder::new(zipped.as_slice())
            .read_to_end(&mut all)
            .unwrap();
        assert_eq!(receipt["uncompressed_sha256"], digest(&all));
        assert_eq!(receipt["session"], DAY);
        assert_eq!(receipt["channel"], kind);
        assert_eq!(receipt["feed"], "iex");
        assert_eq!(receipt["rows"], 2 * n * SYMBOLS.len());
        let mut seen = BTreeMap::new();
        let text = std::str::from_utf8(&all).unwrap();
        assert!(text.ends_with('\n'));
        for line in text.lines() {
            let page: BTreeMap<String, Vec<Value>> = serde_json::from_str(line).unwrap();
            assert_eq!(page.len(), 1);
            for (name, records) in page {
                let i = seen.entry(name).or_insert(0);
                let t = ["2026-12-23T14:30:00Z", "2026-12-23T20:59:59.999999999Z"][*i];
                let expected = row(kind, t);
                assert_eq!(records.len(), n);
                assert!(records.iter().all(|r| r == &expected));
                *i += 1;
            }
        }
        for name in SYMBOLS {
            assert_eq!(seen.get(name), Some(&2));
            assert_eq!(receipt["by_symbol"][name], 2 * n);
        }
        for s in ["secret-fixture", "PKsynthetic", "abc+/=", "page_token"] {
            assert!(!text.contains(s) && !receipt.to_string().contains(s));
        }
    }
}

#[test]
fn bad_status_or_oversized_and_malformed_bodies_fail_without_echoing_input() {
    let j = job("trades");
    let trade = row("trades", &j.start);
    let valid = json!({"trades":{"SPY":[trade]},"next_page_token":null}).to_string();
    let mut too_large = valid.clone().into_bytes();
    too_large.resize(BODY_LIMIT as usize + 1, b' ');
    let repeated =
        format!(r#"{{"trades":{{"SPY":[{trade}],"SPY":[{trade}]}},"next_page_token":null}}"#);
    for (code, body) in [
        (301, valid.as_bytes().to_vec()),
        (429, b"secret-fixture".to_vec()),
        (503, b"secret-fixture".to_vec()),
        (200, too_large),
        (200, b"secret-fixture".to_vec()),
        (200, repeated.into_bytes()),
        (
            200,
            json!([null,{"SPY":[trade]},null]).to_string().into_bytes(),
        ),
        (
            200,
            json!({"trades":{"SPY":[trade]}}).to_string().into_bytes(),
        ),
        (
            200,
            json!({"trades":{"SPY":[trade]},"next_page_token":null,"error":"secret-fixture"})
                .to_string()
                .into_bytes(),
        ),
    ] {
        let agent = fake(move |_| (code, body.clone()));
        let err = j.page(&agent, &keys(), "SPY", None).err().unwrap();
        assert!(!err.to_string().contains("secret-fixture"));
        match code {
            429 => assert_eq!(err.to_string(), "history_rate_limit"),
            503 => assert_eq!(err.to_string(), "history_provider_unavailable"),
            _ => assert!(err.to_string().starts_with("history_")),
        }
    }
}

#[test]
fn malformed_or_nonterminating_chains_cannot_receive_a_completion_proof() {
    for case in [
        "loop",
        "blank",
        "other",
        "early",
        "close",
        "regress",
        "no-rows",
        "other-channel",
        "bad-time",
    ] {
        let agent = fake(move |req| {
            let now = "2026-12-23T14:31:00Z";
            let name = symbol(req);
            let second = req.uri().query().unwrap().contains("page_token=");
            let mut doc = json!({"trades":{name:[row("trades",now)]},"next_page_token":"next"});
            if second {
                doc["next_page_token"] = Value::Null;
                match case {
                    "loop" => doc["next_page_token"] = "next".into(),
                    "blank" => doc["next_page_token"] = "".into(),
                    "other" => doc["trades"] = json!({"ZZZ":[row("trades",now)]}),
                    "early" => {
                        doc["trades"][name][0]["t"] = "2026-12-23T14:29:59.999999999Z".into()
                    }
                    "close" => doc["trades"][name][0]["t"] = "2026-12-23T21:00:00Z".into(),
                    "regress" => {
                        doc["trades"][name][0]["t"] = "2026-12-23T14:30:59.999999999Z".into()
                    }
                    "no-rows" => doc["trades"][name] = json!([]),
                    "other-channel" => {
                        doc = json!({"quotes":{name:[row("quotes",now)]},"next_page_token":null})
                    }
                    "bad-time" => {
                        doc["trades"][name][0]["t"] = "2026-12-23T14:31:00.0000000001Z".into()
                    }
                    _ => unreachable!(),
                }
            }
            (200, doc.to_string().into_bytes())
        });
        assert!(
            download(&job("trades"), &agent, &keys(), Duration::ZERO, io::sink()).is_err(),
            "{case}"
        );
    }
}

#[test]
fn insufficient_breadth_and_failed_output_never_seal() {
    let agent = fake(|req| {
        let name = symbol(req);
        let n = if name == "CVX" { 999 } else { 1000 };
        (200,json!({"quotes":{name:vec![row("quotes","2026-12-23T15:00:00Z");n]},"next_page_token":null}).to_string().into_bytes())
    });
    assert!(download(&job("quotes"), &agent, &keys(), Duration::ZERO, io::sink()).is_err());
    let valid = fake(|req| {
        let name = symbol(req);
        (
            200,
            json!({"trades":{name:[row("trades","2026-12-23T15:00:00Z")]},"next_page_token":null})
                .to_string()
                .into_bytes(),
        )
    });
    let mut short = [0u8; 7];
    assert!(
        download(
            &job("trades"),
            &valid,
            &keys(),
            Duration::ZERO,
            &mut short[..]
        )
        .is_err()
    );
}

#[test]
fn request_budget_is_shared_by_all_workers_and_has_no_catch_up_burst() {
    let mut cap = Pace {
        next: Instant::now(),
        left: 2,
    };
    assert!(cap.take(Duration::ZERO).is_ok());
    assert!(cap.take(Duration::ZERO).is_ok());
    assert!(cap.take(Duration::ZERO).is_err());
    let agent = fake(|req| {
        let name = symbol(req);
        (
            200,
            json!({"trades":{name:[row("trades","2026-12-23T15:00:00Z")]},"next_page_token":null})
                .to_string()
                .into_bytes(),
        )
    });
    let gap = Duration::from_millis(8);
    let start = Instant::now();
    let receipt = download(&job("trades"), &agent, &keys(), gap, io::sink()).unwrap();
    assert_eq!(receipt["rows"], 16);
    assert!(start.elapsed() >= gap * 15);
    assert!(GAP * 134 >= Duration::from_secs(60));
}

#[test]
fn history_rejects_foreign_venues_invalid_values_and_positional_rows_before_sealing() {
    let run = |kind: &'static str, changes: Value| {
        let base = row(kind, "2026-12-23T14:35:00Z");
        let mut rows = vec![base; if kind == "quotes" { 1000 } else { 3 }];
        let middle = rows.len() / 2;
        match changes {
            Value::Object(fields) => rows[middle].as_object_mut().unwrap().extend(fields),
            other => rows[middle] = other,
        }
        let records = serde_json::to_string(&rows).unwrap();
        let agent = fake(move |r| {
            let name = symbol(r);
            let body = format!(r#"{{"{kind}":{{"{name}":{records}}},"next_page_token":null}}"#);
            (200, body.into_bytes())
        });
        download(&job(kind), &agent, &keys(), Duration::ZERO, io::sink())
    };
    for (kind, changes) in [
        ("trades", json!({"x":"Q"})),
        ("trades", json!({"p":-1})),
        ("trades", json!({"p":0})),
        ("trades", json!({"s":0})),
        ("trades", json!({"z":"D"})),
        (
            "trades",
            json!(["2026-12-23T14:35:00Z", "V", 100, 1, ["F"], "C", 5]),
        ),
        ("quotes", json!({"bx":"Q"})),
        ("quotes", json!({"ax":"Q","ap":0,"as":0})),
        ("quotes", json!({"ap":-1})),
        ("quotes", json!({"bp":-1})),
        ("quotes", json!({"bx":"","bp":0})),
        ("quotes", json!({"ax":" ","as":0})),
        ("quotes", json!({"z":"D"})),
    ] {
        assert_eq!(
            run(kind, changes.clone()).unwrap_err().to_string(),
            "history_incomplete",
            "{kind} {changes}"
        );
    }
    // Preserve empty sides and zero sizes as observations.
    for changes in [
        json!({"ax":"","ap":0,"as":0,"bx":" ","bp":0,"bs":0}),
        json!({"bp":0,"bs":0}),
        json!({"bp":0,"as":0}),
    ] {
        run("quotes", changes).unwrap();
    }
}
