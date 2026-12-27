pub mod common;
use aranzal::{MS, Quote, SECOND, session::Session};
use common::{DATE, DELAY as D, Fixture, HOLD, OFFER, SPY, STOCK, quote};
use serde_json::Value;

#[derive(Debug, Copy, Clone)]
enum Trace {
    Crash,
    Drain,
    Partial { during: bool },
    Rebound,
    SameTimeLock,
    NearClose { changed: bool },
}

fn run(trace: Trace) -> (Value, Vec<Value>, u64) {
    run_with_report(trace, 0)
}

fn run_with_report(trace: Trace, report_ns: u64) -> (Value, Vec<Value>, u64) {
    let day = Session::new(DATE, 16).unwrap();
    let t = match trace {
        Trace::NearClose { .. } => day.close - 301 * SECOND - D - HOLD,
        _ => day.open + 360 * SECOND,
    };
    let mut fixture = Fixture::warm(t);
    fixture.signal(t);
    let send = t + D + HOLD;
    let due = send + D;
    let bid = |at, price, size| {
        quote(
            STOCK,
            at,
            Quote {
                bid: price,
                bid_size: size,
                ..OFFER
            },
        )
    };
    let size = if matches!(trace, Trace::Drain | Trace::Partial { .. }) {
        100
    } else {
        4000
    };
    let refresh = send - 10 * MS;
    fixture.frame(
        refresh,
        vec![quote("SPY", refresh, SPY), bid(refresh, OFFER.bid, size)],
    );
    let mut update = |at, price, size| fixture.frame(at, vec![bid(at, price, size)]);
    match trace {
        Trace::NearClose { changed } => {
            update(send + 20 * MS, 24_980_000, 4000); // original limit misses
            update(send + 500 * MS, 24_970_000, 4000); // retry still cooling down
            let at = send + SECOND;
            let mut last = bid(at, if changed { 24_960_000 } else { 24_970_000 }, 4000);
            last["as"] = 4050.into();
            fixture.frame(at, vec![last]);
        }
        Trace::Partial { during: true } => {
            update(send + 20 * MS, OFFER.bid, 300);
            update(due + 50 * MS, OFFER.bid, 200);
            update(due + report_ns + 50 * MS, OFFER.bid, 300);
        }
        Trace::Partial { during: false } => {
            update(due + report_ns, 24_995_000, 5000);
        }
        Trace::SameTimeLock | Trace::Rebound | Trace::Crash => {
            update(send + 20 * MS, 24_980_000, 4000);
            let drop_at = if matches!(trace, Trace::SameTimeLock) {
                due + report_ns
            } else {
                due + 50 * MS
            };
            update(drop_at, 18_000_000, 4000);
            if matches!(trace, Trace::Rebound) {
                update(due + report_ns + 50 * MS, 24_980_000, 4000);
            }
        }
        Trace::Drain => {
            for k in 1..=12 {
                update(due + u64::from(k) * 500 * MS, OFFER.bid, 100 - k);
            }
            let at = due + 7 * SECOND;
            fixture.frame(at, vec![quote("SPY", at, SPY), bid(at, OFFER.bid, 2000)]);
        }
    }
    let (summary, receipts) = fixture.simulate(due + 10 * SECOND, report_ns);
    assert_eq!(summary["stats"]["entries"], 1);
    assert_eq!(summary["complete"], false);
    assert_eq!(summary["pnl_micros"], Value::Null);
    (summary, receipts, due)
}
#[test]
fn same_fresh_bid_which_triggers_lock_must_allow_immediate_retry() {
    let (summary, r, due) = run(Trace::Crash);
    assert_eq!(summary["locked"], true);
    assert_eq!(r[1]["miss"], "Limit");
    assert_eq!(r[2]["order"]["issued"], due + 50 * MS);
    assert_eq!(summary["flat"], true);
}
#[test]
fn cancellation_spiral_only_sells_on_confirmed_replenishment() {
    let (summary, r, due) = run(Trace::Drain);
    assert_eq!(r[1]["fill"]["delta"], -10);
    assert_eq!(r[2]["order"]["issued"], due + 7 * SECOND);
    assert_eq!(r[2]["fill"]["delta"], -190);
    assert_eq!(summary["flat"], true);
    assert_eq!(summary["stats"]["sales"], 2);
}

#[test]
fn crossing_the_close_buffer_requires_a_new_bid_to_shorten_retry() {
    for changed in [true, false] {
        let (summary, r, due) = run(Trace::NearClose { changed });
        assert_eq!(r[1]["miss"], "Limit");
        let expected = if changed {
            due - D + SECOND
        } else {
            due + SECOND
        };
        assert_eq!(r[2]["order"]["issued"], expected);
        assert_eq!(summary["flat"], true);
    }
}

#[test]
fn ask_only_change_never_reactivates_a_bid_seen_before_the_report() {
    let (_, r, due) = run_with_report(Trace::NearClose { changed: false }, 197 * MS);
    assert_eq!(r[1]["miss"], "Limit");
    assert_eq!(r[2]["order"]["issued"], due + 197 * MS + SECOND);
}

#[test]
fn a_rebound_to_the_arrival_price_is_a_new_bid_after_a_report() {
    let (s, r, due) = run_with_report(Trace::Rebound, 197 * MS);
    assert_eq!(s["locked"], true);
    assert_eq!(r[1]["miss"], "Limit");
    assert_eq!(r[2]["order"]["issued"], due + 247 * MS);
    assert_eq!(s["flat"], true);
}

#[test]
fn a_replenished_bid_after_a_partial_is_measured_from_the_latest_market() {
    let (_, r, due) = run_with_report(Trace::Partial { during: true }, 197 * MS);
    assert_eq!(r[1]["fill"]["delta"], -10);
    assert_eq!(
        r.get(2).map(|v| v["order"]["issued"].as_u64()),
        Some(Some(due + 247 * MS))
    );
    assert_eq!(r[2]["fill"]["delta"], -20);
}

#[test]
fn a_fresh_packet_at_the_report_timestamp_can_close_a_partial() {
    for lag in [0, 197 * MS] {
        let (s, r, due) = run_with_report(Trace::Partial { during: false }, lag);
        assert_eq!(r[1]["fill"]["delta"], -10);
        assert_eq!(s["flat"], true);
        assert_eq!(r[2]["order"]["issued"], due + lag);
        assert_eq!(r[2]["fill"]["delta"], -190);
    }
}

#[test]
fn an_equal_timestamp_crash_can_force_a_retry_after_a_miss() {
    for lag in [0, 197 * MS] {
        let (s, r, due) = run_with_report(Trace::SameTimeLock, lag);
        assert_eq!(s["locked"], true);
        assert_eq!(r[1]["miss"], "Limit");
        assert_eq!(r[2]["order"]["issued"], due + lag);
        assert_eq!(s["flat"], true);
    }
}
