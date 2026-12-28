//! Synthetic IEX deliveries only. Prices and sizes exercise the historical lot convention.
pub mod common;

use aranzal::{
    Event, Kind, MS, Quote, SECOND,
    iex::{Capture, FrameEngine},
    model::{Arm, Gate, NAMES},
    session::Session,
};
use common::{DATE, Fixture, OFFER, OPEN, SPY, START, STOCK, at, digest, quote, status, trade};
use serde_json::{Value, json};
use std::io;

const NOW: u64 = START + 23_456_789;
const LATENCY: u64 = 567_123;
const STEP: Quote = Quote {
    bid: 25_000_001,
    ask: 25_010_001,
    bid_size: 112,
    ask_size: 1,
};

fn continuation() -> Fixture {
    let mut f = Fixture::warm(NOW);
    f.lines[0]["lot_sizes"][1] = json!(100);
    let t = NOW - LATENCY;
    f.frame(
        NOW,
        vec![
            trade(STOCK, t - 2, OFFER.ask, 100),
            trade(STOCK, t - 1, OFFER.ask, 100),
            quote("SPY", t, SPY),
            quote(STOCK, t, STEP),
        ],
    );
    f
}

fn last_events(f: &mut Fixture) -> &mut Vec<Value> {
    f.lines.last_mut().unwrap()["frame"].as_array_mut().unwrap()
}

fn run(f: &Fixture, arm: Arm) -> io::Result<(Value, Vec<Value>)> {
    let input = f.bytes();
    let sha = digest(&input);
    let capture = Capture::new(input.as_slice(), &sha)?;
    let gate = Gate::load("rules", &[], capture.session(), 120).unwrap();
    let mut out = Vec::new();
    let summary = capture.decisions(&mut out, gate, arm)?;
    let rows: Vec<Value> = serde_json::Deserializer::from_slice(&out)
        .into_iter()
        .collect::<serde_json::Result<_>>()?;
    assert_eq!(summary["eligible"], rows.len());
    assert_eq!(summary["input_sha256"], sha);
    Ok((summary, rows))
}

#[test]
fn one_decision_uses_the_last_quote_in_this_delivery_only() {
    let mut f = continuation();
    let (stats, mut rows) = run(&f, Arm::Union).unwrap();
    assert_eq!(stats["format"], "aranzal-iex-decisions-2");
    assert_eq!(stats["names"], json!(NAMES.as_slice()));
    assert_eq!(stats["complete"], false);
    assert_eq!(stats["accepted"], 1);
    assert_eq!(stats["trading_confirmed"], 10);
    let vector = rows[0].as_object_mut().unwrap().remove("vector").unwrap();
    assert_eq!(vector.as_array().unwrap().len(), 64);
    assert!(vector[3].as_f64().unwrap() > 0.);
    assert_eq!(vector[4], 1.);
    assert_eq!(vector[16], 200.);
    assert_eq!(vector[17], LATENCY as f64);
    assert_eq!(vector[18], 11_200.);
    assert_eq!(vector[19], 100.);
    assert_eq!(
        rows,
        vec![json!({
            "frame":f.lines.len()-1,"symbol":1,"decision_ns":NOW,"mask":1,"peers":8,
            "quote":{"bid":25_000_001,"ask":25_010_001,"bid_size":11200,"ask_size":100},
            "quote_ns":NOW-LATENCY,"heads":null,
            "choice":{"sleeve":"continuation","edge_bps":null}
        })]
    );
    let updated = Quote {
        bid_size: 120,
        ..STEP
    };
    let revised = quote(STOCK, NOW - 123, updated);
    last_events(&mut f).push(revised);
    let (_, revised) = run(&f, Arm::Continuation).unwrap();
    assert_eq!(revised.len(), 1);
    assert_eq!(revised[0]["quote_ns"], NOW - 123);
    assert_eq!(revised[0]["quote"]["bid_size"], 12_000);
    f.frame(NOW + MS, vec![status(STOCK, "H", NOW + 1)]);
    assert_eq!(run(&f, Arm::Continuation).unwrap().1, revised);
}

#[test]
fn overlapping_setups_keep_their_full_mask_but_only_select_within_the_arm() {
    // SPY advanced 30s ago. The stock lagged, then absorbed two sales at the bid.
    let mut f = Fixture::warm(START);
    let up = Quote {
        bid: SPY.bid + 300_000,
        ask: SPY.ask + 300_000,
        ..SPY
    };
    for row in &mut f.lines[2..] {
        let t = row["received_ns"].as_u64().unwrap();
        if t >= START - 30 * SECOND {
            row["frame"][0] = quote("SPY", t, up);
        }
    }
    let size = |bid_size| Quote { bid_size, ..OFFER };
    f.frame(
        START,
        vec![
            trade(STOCK, START - 3, OFFER.bid, 100),
            trade(STOCK, START - 2, OFFER.bid, 100),
            quote(STOCK, START - 1, size(1_000)),
            quote(STOCK, START, size(6_000)),
            quote("SPY", START, up),
        ],
    );
    for (arm, sleeve) in [
        (Arm::Union, "absorption"),
        (Arm::Absorption, "absorption"),
        (Arm::CatchUp, "catch_up"),
    ] {
        let (stats, rows) = run(&f, arm).unwrap();
        assert_eq!(stats["accepted"], 1);
        assert_eq!(rows[0]["mask"], 6);
        assert_eq!(rows[0]["choice"]["sleeve"], sleeve);
    }
    let (stats, rows) = run(&f, Arm::Continuation).unwrap();
    assert!(rows.is_empty());
    assert_eq!(stats["outside_arm"], 1);
    assert_eq!(stats["abstentions"], 0);
}

#[test]
fn trailing_pause_or_revocation_vetoes_the_whole_delivery_before_scoring() {
    let mut f = continuation();
    let t = NOW - 5;
    let mut nonfirm = quote(STOCK, t, STEP);
    nonfirm["c"] = json!(["N"]);
    for event in [
        status(STOCK, "H", t),
        status("SPY", "2", t),
        status(STOCK, "Q", t),
        nonfirm,
        json!({"T":"l","S":STOCK,"t":at(t),"z":"C","i":"D","d":0,"u":0}),
        json!({"T":"x","S":STOCK,"t":at(t),"z":"C","a":"C","x":"V","i":7,"s":100,"p":25}),
    ] {
        last_events(&mut f).push(event);
        let (stats, rows) = run(&f, Arm::All).unwrap();
        assert!(rows.is_empty());
        assert_eq!(stats["vetoed_names"], 1);
        assert_eq!(stats["observed"], 0);
        assert_eq!(stats["abstentions"], 0);
        last_events(&mut f).pop();
    }
}

#[test]
fn missing_authority_stale_reference_or_no_new_stock_quote_block_a_decision() {
    let base = continuation();
    let last = base.lines.len() - 1;
    for (line, index) in [(1, 0), (1, 1), (last, 3), (last, 1)] {
        let mut f = continuation();
        f.lines[line]["frame"].as_array_mut().unwrap().remove(index);
        assert!(run(&f, Arm::All).unwrap().1.is_empty(), "{line}/{index}");
    }
    let mut stale = continuation();
    for line in &mut stale.lines[last - 2..] {
        line["frame"]
            .as_array_mut()
            .unwrap()
            .retain(|v| v["S"] != "SPY");
    }
    assert!(run(&stale, Arm::All).unwrap().1.is_empty());
    let mut no_lot = base;
    no_lot.lines[0]["lot_sizes"][1] = Value::Null;
    assert!(run(&no_lot, Arm::All).unwrap().1.is_empty());
}

#[test]
fn dropped_duplicate_future_and_uncertain_records_cannot_finish() {
    let mut f = Fixture::new();
    f.frame(OPEN, vec![status("SPY", "3", OPEN)]);
    f.frame(OPEN + MS, vec![status(STOCK, "T", OPEN + MS)]);
    assert!(run(&f, Arm::All).is_ok());
    for (line, key, val) in [
        (0, "feed", json!("sip")),
        (0, "channels", json!(["quotes"])),
        (0, "frames", json!(1)),
        (0, "frames", json!(3)),
        (2, "seq", json!(3)),
        (2, "seq", json!(1)),
        (2, "received_ns", json!(OPEN + MS - 1)),
        (2, "received_ns", json!(OPEN - MS)),
        (2, "frame", json!([{"T":"error","code":407}])),
        (2, "frame", json!([])),
    ] {
        let old = f.lines[line][key].take();
        f.lines[line][key] = val;
        assert!(run(&f, Arm::All).is_err(), "{key}");
        f.lines[line][key] = old;
    }
}

#[test]
fn failed_delivery_permanently_stops_the_stream_even_after_a_valid_retry() {
    let day = Session::new(DATE, 16).unwrap();
    let trading = |ts, received, symbol| Event {
        ts,
        received,
        symbol,
        kind: Kind::Trading,
    };
    let event = trading(OPEN, OPEN, 1);
    for (seq, now, bad) in [
        (3, OPEN, event),
        (2, OPEN + 1, event),
        (2, OPEN, trading(OPEN + 1, OPEN, 1)),
        (2, OPEN, trading(OPEN, OPEN, 10)),
        (2, OPEN - 1, trading(OPEN - 1, OPEN - 1, 1)),
        (2, day.close, trading(day.close, day.close, 1)),
        (2, OPEN, trading(OPEN - 34_200 * SECOND - 1, OPEN, 1)),
    ] {
        let gate = Gate::load("rules", &[], day, 120).unwrap();
        let mut engine = FrameEngine::new(day, 10, gate, Arm::All).unwrap();
        assert!(
            engine
                .push(1, OPEN, &[trading(OPEN, OPEN, 0)])
                .unwrap()
                .is_empty()
        );
        assert!(engine.push(seq, now, &[bad]).is_err());
        assert!(engine.push(2, OPEN, &[event]).is_err());
        assert_eq!(engine.stats()["frames"], 1);
        assert_eq!(engine.stats()["stopped"], true);
    }
}
