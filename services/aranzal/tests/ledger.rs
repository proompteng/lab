use aranzal::{
    MS, Quote, SECOND, USD,
    ledger::{
        Arrival, Ledger,
        Side::{Buy, Sell},
    },
    session::Session,
};

const LATENCY: u64 = 394 * MS;
const Q: Quote = Quote {
    bid: 24_990_000,
    ask: 25 * USD,
    bid_size: 4000,
    ask_size: 4000,
};
fn setup() -> (Ledger, u64) {
    let session = Session::new("2019-01-30", 16).unwrap();
    (
        Ledger::new(6, session, 100_000 * USD, false),
        session.open + 360 * SECOND,
    )
}
fn long() -> (Ledger, u64) {
    let (mut l, t) = setup();
    let buy = l.issue(1, Buy, Q, t, LATENCY).unwrap();
    assert!(matches!(
        l.arrive(1, buy.arrival, Some(Q)),
        Ok(Arrival::Executed(_))
    ));
    assert_eq!(l.positions()[1].qty, 200);
    (l, buy.arrival)
}

#[test]
fn filled_entry_must_not_disable_immediate_risk_exit() {
    let (mut l, t) = long();
    let loss = Quote {
        bid: 19_900_000,
        ask: 19_910_000,
        ..Q
    };
    let marked = l.mark(|_| Some(loss)).unwrap();
    assert!(marked < 99_000 * USD && l.locked());
    let exit = l
        .issue(1, Sell, loss, t + MS, LATENCY)
        .expect("risk exit after completed buy");
    assert!(matches!(
        l.arrive(1, exit.arrival, Some(loss)),
        Ok(Arrival::Executed(_))
    ));
    assert!(l.flat() && l.locked());
    assert_eq!(l.cash(), marked);
    assert!(l.issue(2, Buy, Q, exit.arrival + SECOND, LATENCY).is_none());
}

#[test]
fn missing_held_book_blocks_new_risk_until_revalued() {
    let (mut l, t) = long();
    assert_eq!(l.mark(|_| None), None);
    assert!(l.issue(2, Buy, Q, t + MS, LATENCY).is_none());
    assert_eq!(l.reserved(), 0);
    assert!(l.mark(|_| Some(Q)).is_some());
    assert!(l.issue(2, Buy, Q, t + 2 * MS, LATENCY).is_some());
}

#[test]
fn issue_cannot_strand_older_pending_order() {
    let (mut l, t) = setup();
    let first = l.issue(1, Buy, Q, t, LATENCY).unwrap();
    assert!(l.issue(2, Buy, Q, first.arrival + 1, LATENCY).is_none());
    assert_eq!(l.reserved(), first.reserved);
    assert!(matches!(
        l.arrive(1, first.arrival, None),
        Ok(Arrival::Missed(_))
    ));
    assert!(l.flat());
}

#[test]
fn later_completion_cannot_strand_older_pending_order() {
    let (mut l, t) = setup();
    let first = l.issue(1, Buy, Q, t, LATENCY).unwrap();
    let second = l.issue(2, Buy, Q, t + 1, LATENCY).unwrap();
    assert!(l.arrive(2, second.arrival, None).is_err());
    assert_eq!(l.reserved(), first.reserved + second.reserved);
    assert!(matches!(
        l.arrive(1, first.arrival, None),
        Ok(Arrival::Missed(_))
    ));
    assert!(matches!(
        l.arrive(2, second.arrival, None),
        Ok(Arrival::Missed(_))
    ));
    assert!(l.flat());
}

#[test]
fn in_flight_commitment_survives_a_new_loss_lock_and_can_be_liquidated() {
    let (mut l, t) = long();
    assert!(l.mark(|_| Some(Q)).is_some());
    let pending = l.issue(2, Buy, Q, t + MS, LATENCY).unwrap();
    let loss = Quote {
        bid: 19_900_000,
        ask: 19_910_000,
        ..Q
    };
    assert!(l.mark(|_| Some(loss)).unwrap() < 99_000 * USD);
    assert!(l.locked());
    assert!(matches!(
        l.arrive(2, pending.arrival, Some(Q)),
        Ok(Arrival::Executed(_))
    ));
    assert_eq!(l.reserved(), 0);
    assert!(l.issue(3, Buy, Q, pending.arrival, LATENCY).is_none());
    let a = l.issue(1, Sell, loss, pending.arrival, LATENCY).unwrap();
    let b = l.issue(2, Sell, Q, pending.arrival, LATENCY).unwrap();
    assert!(matches!(
        l.arrive(1, a.arrival, Some(loss)),
        Ok(Arrival::Executed(_))
    ));
    assert!(matches!(
        l.arrive(2, b.arrival, Some(Q)),
        Ok(Arrival::Executed(_))
    ));
    assert!(l.flat() && l.locked());
}

#[test]
fn cannot_retract_a_buy_when_the_bid_falls_during_transit() {
    for stress in [false, true] {
        let s = Session::new("2019-01-30", 16).unwrap();
        let mut l = Ledger::new(6, s, 100_000 * USD, stress);
        let o = l.issue(1, Buy, Q, s.open + 360 * SECOND, LATENCY).unwrap();
        let widened = Quote { bid: USD, ..Q };
        let result = l.arrive(1, o.arrival, Some(widened)).unwrap();
        let Arrival::Executed(f) = result else {
            panic!("marketable limit was ignored")
        };
        assert_eq!(f.delta, 200);
        assert_eq!(l.reserved(), 0);
        assert!(l.mark(|_| Some(widened)).unwrap() < 99_000 * USD && l.locked());
    }
}

#[test]
fn impossible_stress_liquidation_cannot_silently_clear_a_position() {
    let s = Session::new("2019-01-30", 16).unwrap();
    let mut l = Ledger::new(6, s, 100_000 * USD, true);
    let q = Quote {
        bid: 5 * USD,
        ask: 5 * USD + 1,
        ask_size: 10000,
        bid_size: 10000,
    };
    let a = l.issue(1, Buy, q, s.open + 360 * SECOND, 788 * MS).unwrap();
    l.arrive(1, a.arrival, Some(q)).unwrap();
    let cash = l.cash();
    let bad = Quote {
        ask: 1000 * USD,
        ..q
    };
    let o = l
        .issue(1, Sell, bad, a.arrival + 30 * SECOND, 788 * MS)
        .unwrap();
    assert!(l.arrive(1, o.arrival, Some(bad)).is_err());
    assert_eq!(cash, l.cash());
    assert!(!l.flat());
    assert_eq!(l.positions()[1].qty, 999);
}
