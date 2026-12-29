//! The venue response may arrive after quotes and unrelated opportunities.
pub mod common;
use aranzal::{
    MS, Quote, SECOND, USD,
    ledger::{
        Arrival, Ledger,
        Side::{Buy, Sell},
    },
    session::Session,
};
use common::{DATE, DELAY as D, Fixture, SPY, START, STOCK, quote, status};
use serde_json::{Value, json};

const R: u64 = 197 * MS;
const Q: Quote = Quote {
    bid: 24_990_000,
    ask: 25 * USD,
    bid_size: 4000,
    ask_size: 4000,
};
fn session() -> Session {
    Session::new(DATE, 16).unwrap()
}
#[test]
fn no_slot_or_sell_capacity_until_report_and_no_free_cancellation_at_cutoff() {
    let mut l = Ledger::new(6, session(), 100_000 * USD, false).with_report_delay(R);
    let t = session().close - 300 * SECOND - D - 1;
    let buy = l.issue(1, Buy, Q, t, D).unwrap();
    assert!(l.arrive(1, buy.arrival, Some(Q)).is_err());
    assert_eq!(l.reserved(), buy.reserved);
    assert_eq!(l.positions()[1].qty, 0);
    assert!(l.issue(1, Sell, Q, buy.reported - 1, D).is_none());
    let Arrival::Executed(f) = l.arrive(1, buy.reported, Some(Q)).unwrap() else {
        panic!()
    };
    assert_eq!(f.arrival, buy.arrival);
    assert_eq!(l.positions()[1].opened, buy.arrival);
    let exit = l.issue(1, Sell, Q, buy.reported, D).unwrap();
    assert!(l.arrive(1, exit.arrival, Some(Q)).is_err());
    assert_eq!(l.positions()[1].qty, 200);
    assert!(!l.flat());
    l.arrive(1, exit.reported, Some(Q)).unwrap();
    assert!(l.flat());
}

#[test]
fn outstanding_miss_still_owns_one_of_four_slots() {
    let mut l = Ledger::new(6, session(), 100_000 * USD, false).with_report_delay(R);
    for s in 1..=4 {
        l.issue(s, Buy, Q, START, D).unwrap();
    }
    let ack = START + D + R;
    assert!(l.issue(5, Buy, Q, ack - 1, D).is_none());
    for s in 1..=4 {
        l.arrive(s, ack, None).unwrap();
    }
    assert!(l.issue(5, Buy, Q, ack, D).is_some());
}

fn capture_case(missing: bool, truncate: bool) -> (Value, Vec<Value>) {
    let at = START + D;
    let mut fixture = Fixture::warm(START);
    fixture.signal(START);
    if missing {
        let mut withdrawn = quote(STOCK, at - 1, Q);
        withdrawn["c"] = json!(["N"]);
        fixture.frame(at - 1, vec![withdrawn]);
    }
    // Even a frame timestamped exactly at arrival follows the venue timer.
    let spy = Quote {
        bid: SPY.bid + 10 * USD,
        ask: SPY.ask + 10 * USD,
        ..SPY
    };
    fixture.frame(at, vec![quote("SPY", at, spy)]);
    let crash = Quote {
        bid: 18 * USD,
        ask: 26 * USD,
        ..Q
    };
    fixture.frame(at + 1, vec![quote(STOCK, at + 1, crash)]);
    let end = at + R + if truncate { 0 } else { 2 * SECOND };
    fixture.simulate(end, R)
}

#[test]
fn entry_and_spy_use_the_arrival_quote_but_risk_exit_waits_for_receipt() {
    let (s, r) = capture_case(false, false);
    assert_eq!(r.len(), 2);
    assert_eq!(r[0]["fill"]["price"], 25 * USD);
    assert_eq!(r[0]["fill"]["arrival"], START + D);
    assert_eq!(r[0]["spy_mid"], 300_000_000.);
    assert_eq!(r[1]["order"]["issued"], START + D + R);
    assert_eq!(r[1]["fill"]["delta"], -200);
    assert_eq!(s["locked"], true);
    assert_eq!(s["flat"], true);
}

#[test]
fn only_the_final_frame_state_can_reserve_or_size_an_order() {
    for halt in [false, true] {
        let mut fixture = Fixture::warm(START);
        fixture.signal(START);
        let frame = fixture.lines.last_mut().unwrap()["frame"]
            .as_array_mut()
            .unwrap();
        frame.push(quote(
            STOCK,
            START,
            Quote {
                ask_size: 1200,
                ..Q
            },
        ));
        if halt {
            frame.push(status(STOCK, "H", START));
        }
        let report = START + D + R;
        let (summary, receipts) = fixture.simulate(report + 1, R);
        assert_eq!(summary["capture"]["last_received_ns"], report);
        assert_eq!(summary["reserved_micros"], 0);
        if halt {
            assert_eq!(summary["decisions"]["vetoed_names"], 1);
            assert_eq!(summary["stats"]["buy_orders"], 0);
            assert!(receipts.is_empty());
        } else {
            assert_eq!(summary["decisions"]["accepted"], 1);
            assert_eq!(receipts.len(), 1);
            assert_eq!(receipts[0]["signal"]["peers"], 8);
            assert_eq!(receipts[0]["order"]["qty"], 120);
            assert_eq!(receipts[0]["fill"]["delta"], 120);
        }
    }
}

#[test]
fn no_repair_of_missing_arrival_book_and_no_early_report_at_end() {
    let (m, miss) = capture_case(true, false);
    assert_eq!(miss.len(), 1);
    assert_eq!(miss[0]["miss"], "NoBook");
    assert_eq!(m["flat"], true);
    for missing in [true, false] {
        let (s, r) = capture_case(missing, true);
        assert!(r.is_empty());
        assert_eq!(s["flat"], false);
        assert_eq!(s["cash_micros"], 100_000 * USD);
        assert!(s["reserved_micros"].as_i64().unwrap() > 0);
        assert_eq!(s["stats"]["entries"], 0);
        assert_eq!(s["pnl_micros"], Value::Null);
    }
}

#[test]
#[should_panic]
fn reject_unbounded_report_delay() {
    let day = Session::new("2019-03-27", 16).unwrap();
    let _ = aranzal::ledger::Ledger::new(2, day, 100_000 * aranzal::USD, false)
        .with_report_delay(u64::MAX);
}
