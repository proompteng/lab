// Compiled next to the service in an isolated temporary source copy.
use aranzal::ledger::{
    Arrival, Ledger, Order,
    Side::{Buy, Sell},
};
use aranzal::{MS, Quote, SECOND, USD, session::Session};
use serde_json::{Value, json};

const START: i64 = 100_000 * USD;

fn emit(ledger: &Ledger, fills: &[Value], lag: u64, horizon: u64) -> Value {
    let positions = ledger
        .positions()
        .iter()
        .map(|p| json!({"qty":p.qty,"pending":p.pending.is_some()}))
        .collect::<Vec<_>>();
    json!({"initial":START, "lag":lag, "horizon":horizon, "fills":fills, "positions":positions,
        "finalCash":ledger.cash(), "reserved":ledger.reserved(), "flat":ledger.flat()})
}

fn record(l: &mut Ledger, o: Order, delay: u64, q: Quote, rows: &mut Vec<Value>) {
    let Arrival::Executed(f) = l.arrive(o.symbol, o.reported, Some(q)).unwrap() else {
        panic!("expected execution")
    };
    assert_eq!(f.cash_after, l.cash());
    assert_eq!(f.holdings_after, l.positions()[o.symbol].qty);
    rows.push(json!({
        "symbol":f.symbol, "buy":f.delta>0, "lots":f.delta.unsigned_abs(),
        "price":f.price, "fee":f.costs.total(), "otherReserved":l.reserved(),
        "signal":f.issued, "delay":delay, "atNs":f.arrival, "reported":o.reported, "limit":f.limit,
        "requested":o.qty, "signalDepth":f.send_depth, "arrivalDepth":f.arrival_depth
    }));
}

fn main() {
    let mut cases = vec![];
    let q = Quote {
        bid: 49_999_000,
        ask: 50 * USD,
        bid_size: 1000,
        ask_size: 1000,
    };
    for hour in [13, 16] {
        let s = Session::new(
            if hour == 13 {
                "2019-11-29"
            } else {
                "2019-01-30"
            },
            hour,
        )
        .unwrap();
        let t = s.open + 360 * SECOND;
        for (stress, lag) in [(false, 0), (true, 0), (false, 197 * MS), (true, 394 * MS)] {
            let d = if stress { 788 * MS } else { 394 * MS };
            let mut l = Ledger::new(7, s, START, stress).with_report_delay(lag);
            let mut fills = vec![];
            assert!(l.issue(1, Buy, q, t - 1, d).is_none());
            let a = l.issue(1, Buy, q, t, d).unwrap();
            assert_eq!(a.reported, a.arrival + lag);
            assert!(!l.flat());
            cases.push(emit(&l, &fills, lag, t));
            assert!(l.arrive(1, t + d - 1, Some(q)).is_err());
            if lag > 0 {
                assert!(l.issue(1, Sell, q, a.arrival, d).is_none());
                assert!(l.arrive(1, a.reported - 1, Some(q)).is_err());
                cases.push(emit(&l, &fills, lag, a.reported - 1));
                assert_eq!(
                    (l.cash(), l.reserved(), l.positions()[1].pending),
                    (START, a.reserved, Some(a))
                );
            }
            // This new arrival bid fails the original entry screen but the buy is in flight.
            record(&mut l, a, d, Quote { bid: USD, ..q }, &mut fills);
            assert_eq!(l.positions()[1].opened, a.arrival);
            let exit = l.issue(1, Sell, q, t + d + 30 * SECOND, d).unwrap();
            record(&mut l, exit, d, Quote { bid_size: 499, ..q }, &mut fills);
            assert_eq!(l.positions()[1].qty, 51);
            cases.push(emit(&l, &fills, lag, exit.reported));
            let next = exit.reported + 1;
            assert!(l.issue(1, Sell, q, next, d).is_none());
            // Cancellations do not replenish the 49 shares already taken.
            let thinner = Quote { bid_size: 498, ..q };
            l.observe_bid(1, next, Some((q.bid,499)), thinner);
            assert!(l.issue(1, Sell, thinner, next, d).is_none());
            let larger = Quote { bid_size: 519, ..q };
            let second = l.issue(1, Sell, larger, next + 1, d).unwrap();
            assert_eq!(second.qty, 2);
            record(&mut l, second, d, Quote { bid_size: 509, ..q }, &mut fills);
            assert_eq!(l.positions()[1].qty, 50);
            cases.push(emit(&l, &fills, lag, second.reported));
            let next = second.reported + 1;
            let fresh = Quote {
                bid: 49_999_100,
                ..q
            };
            l.observe_bid(1, next, Some((q.bid,509)), fresh);
            let rest = l.issue(1, Sell, fresh, next, d).unwrap();
            record(&mut l, rest, d, fresh, &mut fills);
            assert!(l.flat());
            cases.push(emit(&l, &fills, lag, rest.reported));
            assert!(l.issue(2, Buy, q, s.close - 300 * SECOND - d, d).is_none());

            let mut m = Ledger::new(7, s, START, stress).with_report_delay(lag);
            let mut tied = vec![];
            let orders = (1..=4)
                .map(|i| m.issue(i, Buy, q, t, d).unwrap())
                .collect::<Vec<_>>();
            assert!(m.issue(5, Buy, q, t, d).is_none());
            if lag > 0 {
                // Every call is past venue time but all four slots are still pending.
                assert!(m.issue(5, Buy, q, t + d + lag - 1, d).is_none());
                assert_eq!(m.reserved(), orders.iter().map(|o| o.reserved).sum::<i64>());
            }
            for o in orders {
                record(&mut m, o, d, q, &mut tied);
                cases.push(emit(&m, &tied, lag, o.reported));
            }
            let miss = m.issue(1, Sell, q, t + d + 30 * SECOND, d).unwrap();
            assert!(matches!(
                m.arrive(1, miss.reported, None),
                Ok(Arrival::Missed(_))
            ));
            assert_eq!(m.positions()[1].retry_at, miss.reported + SECOND);
            assert!(!m.flat());
            cases.push(emit(&m, &tied, lag, miss.reported));
            if lag > 0 {
                let last = m.issue(1, Sell, q, s.close - d - 1, d).unwrap();
                assert!(last.arrival < s.close && last.reported >= s.close);
                assert!(m.arrive(1, s.close - 1, Some(q)).is_err());
                assert_eq!(m.positions()[1].pending, Some(last));
                assert!(!m.flat());
                cases.push(emit(&m, &tied, lag, s.close - 1));
            }
        }
    }
    println!("{}", json!(cases));
}
