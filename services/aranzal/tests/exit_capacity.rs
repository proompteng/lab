//! Synthetic book clocks exercising public ledger calls only.
use aranzal::{
    MS, Quote, SECOND, USD,
    ledger::{
        Arrival, HOLD, Ledger, Miss,
        Side::{Buy, Sell},
    },
    session::Session,
};
const D: u64 = 394 * MS;
const A: Quote = Quote {
    bid: 24_990_000,
    ask: 25 * USD,
    bid_size: 100,
    ask_size: 4000,
};
const B: Quote = Quote {
    bid: 24_980_000,
    ..A
};

fn held(n: usize) -> (Ledger, u64) {
    let day = Session::new("2019-01-30", 16).unwrap();
    let t = day.open + 360 * SECOND;
    let mut l = Ledger::new(5, day, 100_000 * USD, false);
    for s in 1..=n {
        l.issue(s, Buy, A, t, D).unwrap();
    }
    for s in 1..=n {
        l.arrive(s, t + D, Some(A)).unwrap();
        assert_eq!(l.positions()[s].qty, 200);
    }
    (l, t + D + HOLD)
}

#[test]
fn consumed_bids_survive_cancellations_price_changes_and_arrival_repricing() {
    let (mut l, t) = held(1);
    let first = l.issue(1, Sell, A, t, D).unwrap();
    assert_eq!(first.qty, 10);
    l.arrive(1, first.arrival, Some(A)).unwrap();
    l.observe_bid(1, first.arrival, Some(A.bid_level()), A);
    assert!(l.positions()[1].waiting_bid);
    let mut now = first.arrival + 1;
    for bid_size in (88..100).rev() {
        l.observe_bid(
            1,
            now,
            Some(
                Quote {
                    bid_size: bid_size + 1,
                    ..A
                }
                .bid_level(),
            ),
            Quote { bid_size, ..A },
        );
        assert!(l.issue(1, Sell, Quote { bid_size, ..A }, now, D).is_none());
        now += 1;
    }
    assert_eq!(l.positions()[1].qty, 190);
    let shown = Quote { bid_size: 120, ..A };
    let thin = Quote { bid_size: 110, ..A };
    l.observe_bid(1, now, Some(Quote { bid_size: 88, ..A }.bid_level()), shown);
    let sell = l.issue(1, Sell, shown, now, D).unwrap();
    assert_eq!(sell.qty, 2);
    l.arrive(1, sell.arrival, Some(thin)).unwrap();
    assert_eq!(l.positions()[1].qty, 189);
    now = sell.arrival + 1;
    l.observe_bid(1, now, Some(thin.bid_level()), B);
    let repriced = l.issue(1, Sell, B, now, D).unwrap();
    assert!(matches!(
        l.arrive(1, repriced.arrival, Some(thin)),
        Ok(Arrival::Missed(Miss::Depth))
    ));
    let other = l.issue(1, Sell, B, repriced.arrival + SECOND, D).unwrap();
    l.arrive(1, other.arrival, Some(B)).unwrap();
    now = other.arrival + 1;
    l.observe_bid(1, now, Some(B.bid_level()), shown);
    assert_eq!(l.issue(1, Sell, shown, now, D).unwrap().qty, 1);
}

#[test]
fn a_new_bid_shortens_a_missed_exit_cooldown_only_for_forced_liquidation() {
    for locked in [false, true] {
        let (mut l, t) = held(1);
        if locked {
            l.mark(|_| {
                Some(Quote {
                    bid: 18 * USD,
                    ask: 18_010_000,
                    ..A
                })
            })
            .unwrap();
            assert!(l.locked());
        }
        let m = l.issue(1, Sell, A, t, D).unwrap().arrival;
        assert!(matches!(
            l.arrive(1, m, Some(B)),
            Ok(Arrival::Missed(Miss::Limit))
        ));
        l.observe_bid(1, m, Some(B.bid_level()), B);
        assert!(l.issue(1, Sell, A, m + 1, D).is_none());
        l.observe_bid(1, m + 2, Some(B.bid_level()), A);
        assert_eq!(l.issue(1, Sell, A, m + 2, D).is_some(), locked);
        if !locked {
            assert!(l.issue(1, Sell, A, m + SECOND, D).is_some());
        }
    }
}

#[test]
fn buys_leave_four_exit_attempts_and_sales_respect_the_full_rolling_cap() {
    for prior in [115_usize, 116, 120] {
        let (mut l, t) = held(3);
        for k in 0..prior.div_ceil(3) {
            let now = t + k as u64 * (D + SECOND);
            let n = (prior - 3 * k).min(3);
            for s in 1..=n {
                l.issue(s, Sell, A, now, D).unwrap();
            }
            for s in 1..=n {
                assert!(matches!(
                    l.arrive(s, now + D, Some(B)),
                    Ok(Arrival::Missed(Miss::Limit))
                ));
            }
        }
        l.mark(|_| Some(A)).unwrap();
        let now = t + 40 * (D + SECOND);
        assert_eq!(l.issue(4, Buy, A, now, D).is_some(), prior == 115);
        if prior == 116 {
            assert!(l.issue(1, Sell, A, now, D).is_some());
        }
        if prior == 120 {
            let expires = t + 60 * SECOND;
            assert!(l.issue(1, Sell, A, expires - 1, D).is_none());
            assert!(l.issue(1, Sell, A, expires, D).is_some());
        }
    }
}
