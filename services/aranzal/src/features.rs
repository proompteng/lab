//! Receipt-clock L1 state. Buckets are right-closed and only commit messages
//! already seen by this single writer. At time t the h-second anchor is the last
//! book known by floor(t / 100 ms) * 100 ms - h. Windows therefore include at
//! most 99,999,999 extra ns. Endpoints always use the actual current book.

use crate::{Event, Kind, Quote, SECOND, USD};
use serde::Serialize;
use std::cmp::Ordering;

const STEP: u64 = SECOND / 10;
const SLOTS: usize = 102; // 100 intervals, left endpoint, partial current interval
const BP: f64 = 10_000.0;
const MAX_PRICE: i64 = 10_000_000 * USD;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Features {
    /// Full displayed spread in basis points of midpoint.
    pub spread_bps: f64,
    /// (Bid shares - ask shares) / total displayed shares.
    pub queue_imbalance: f64,
    /// Opposite-size-weighted touch price minus midpoint, in midpoint bp.
    /// Algebraically equal to half-spread bp times queue imbalance.
    pub microprice_bps: f64,
    /// Signed 1 s best-level flow divided by total compared depth, in [-1, 1].
    pub ofi: f64,
    /// Buyer minus seller shares over directional shares in 10 s, in [-1, 1].
    pub trade_pressure: f64,
    /// Stock midpoint return from the 1 s anchor, in bp.
    pub ret_1s_bps: f64,
    /// Stock midpoint return from the 10 s anchor, in bp.
    pub ret_10s_bps: f64,
    /// SPY midpoint return from the same 1 s anchor, in bp.
    pub spy_1s_bps: f64,
    /// SPY midpoint return from the same 10 s anchor, in bp.
    pub spy_10s_bps: f64,
    /// Stock minus SPY 1 s return in bp, without beta adjustment.
    pub residual_1s_bps: f64,
    /// Stock minus SPY 10 s return in bp, without beta adjustment.
    pub residual_10s_bps: f64,
    /// Root sum of squared midpoint changes over 10 s, in bp of the anchor.
    pub volatility_bps: f64,
    /// 1 s bid shares restored after same-price depletion / compared bid depth.
    pub bid_replenishment: f64,
    /// Current midpoint relative to 10 s trade VWAP in bp.
    pub vs_vwap_bps: f64,
    /// 10 s midpoint high minus low in bp of the anchor.
    pub range_bps: f64,
    /// Accepted quotes and price-forming prints in the 1 s interval.
    pub messages_1s: u32,
    /// Price-forming shares in 10 s, including prints exactly at midpoint.
    pub trade_shares_10s: u64,
    /// Nanoseconds since the latest quote's venue timestamp.
    pub quote_age_ns: u64,
    /// Current displayed share counts.
    pub bid_size: u32,
    pub ask_size: u32,
}

// Prefix sums let a snapshot subtract the two anchored states. A checked u32
// event count bounds shares below 2^64 and sum of squares below 2^121 even
// at maximum quote size and price. Store twice the midpoint to keep half-ticks.
#[derive(Clone, Copy, Default)]
struct Mark {
    flow: i128,
    depth: u128,
    value: u128,
    squared: u128,
    quote_ts: u64,
    mid2: i64,
    bid_depth: u64,
    refilled: u64,
    shares: u64,
    buys: u64,
    sells: u64,
    events: u32,
}

impl Mark {
    fn quote(&mut self, ts: u64, q: Quote, old: Quote, peak: &mut u32) {
        // A better price adds the new queue. A worse price removes the old one.
        let delta = |cmp, new: u32, prev: u32| match cmp {
            Ordering::Greater => i64::from(new),
            Ordering::Equal => i64::from(new) - i64::from(prev),
            Ordering::Less => -i64::from(prev),
        };
        let bid = delta(q.bid.cmp(&old.bid), q.bid_size, old.bid_size);
        let ask = delta(old.ask.cmp(&q.ask), q.ask_size, old.ask_size);
        let depth = u64::from(q.bid_size.max(old.bid_size));
        self.flow += i128::from(bid - ask);
        self.depth += u128::from(depth + u64::from(q.ask_size.max(old.ask_size)));
        self.bid_depth += depth;
        if q.bid == old.bid {
            self.refilled += u64::from(q.bid_size.min(*peak).saturating_sub(old.bid_size));
            *peak = (*peak).max(q.bid_size);
        } else {
            *peak = q.bid_size;
        }
        let mid = q.bid + q.ask;
        self.squared += i128::from(mid - self.mid2).unsigned_abs().pow(2);
        self.mid2 = mid;
        self.quote_ts = ts;
    }

    fn trade(&mut self, price: i64, size: u32) {
        self.shares += u64::from(size);
        self.value += price as u128 * u128::from(size);
        // Only the book preceding this print in sequence may supply its sign.
        match (price * 2).cmp(&self.mid2) {
            Ordering::Greater => self.buys += u64::from(size),
            Ordering::Less => self.sells += u64::from(size),
            Ordering::Equal => {}
        }
    }
}

#[derive(Default)]
struct State {
    symbol: Option<usize>,
    trading: bool,
    bands: Option<(i64, i64)>,
    quote: Option<Quote>,
    received: u64,
    published: u64,
    first: u64,
    range_time: u64,
    range: (i64, i64),
    bucket: u64,
    bid_peak: u32,
}

/// One book per stable symbol index. Timers never manufacture market activity.
pub struct Book {
    state: State,
    marks: [Mark; SLOTS],
    extrema: [(i64, i64); SLOTS],
}

impl Default for Book {
    fn default() -> Self {
        Self {
            state: State::default(),
            marks: [Mark::default(); SLOTS],
            extrema: [(0, 0); SLOTS],
        }
    }
}

fn index(bucket: u64) -> usize {
    (bucket % SLOTS as u64) as usize
}

fn within(bands: Option<(i64, i64)>, low: i64, high: i64) -> bool {
    bands.is_none_or(|(lo, hi)| 0 < lo && lo < hi && hi <= MAX_PRICE && lo <= low && high <= hi)
}

impl Book {
    // For change detection only. Even a stale previous quote distinguishes
    // an ask refresh from new bid liquidity. Never expose it as a fill price.
    pub(crate) fn trading(&self) -> bool {
        self.state.trading
    }
    pub(crate) fn last_bid(&self) -> Option<(i64, u32)> {
        self.state.quote.map(Quote::bid_level)
    }

    /// Revoke all authority. A new quote seeds a fresh prefix. No old mark is
    /// reachable before the full warmup has overwritten its ring position.
    pub fn clear(&mut self) {
        self.state = State::default();
    }

    /// Consume in the caller's stable event order. No sorting or equal-time batching.
    pub fn update(&mut self, event: Event) {
        let Event {
            ts,
            received,
            symbol,
            kind,
        } = event;
        if matches!(kind, Kind::Timer | Kind::ExcludedTrade) {
            return;
        }
        let s = &mut self.state;
        let regressed = ts > received || received < s.received || ts < s.published;
        s.published = s.published.max(ts.min(received));
        s.received = s.received.max(received);
        if regressed || s.symbol.is_some_and(|v| v != symbol) {
            s.quote = None;
            s.trading = false;
            if matches!(kind, Kind::Bands { .. }) {
                s.bands = Some((0, 0));
            }
            return;
        }
        s.symbol = Some(symbol);
        match kind {
            Kind::Gap => {
                s.bands = None;
                s.trading = false;
                s.quote = None;
            }
            Kind::Trading | Kind::Halt => {
                s.trading = kind == Kind::Trading && received - ts <= SECOND;
                s.quote = None;
            }
            Kind::InvalidQuote => s.quote = None,
            Kind::Bands { lower, upper } => {
                // Retain malformed bands as a blocker until they are replaced.
                s.bands = Some(if received - ts <= SECOND {
                    (lower, upper)
                } else {
                    (0, 0)
                });
                s.quote = s.quote.filter(|q| within(s.bands, q.bid, q.ask));
            }
            Kind::Quote(q)
                if s.trading
                    && q.valid()
                    && within(s.bands, q.bid, q.ask)
                    && received - ts <= SECOND =>
            {
                let bucket = received.div_ceil(STEP);
                let previous = self.marks[index(s.bucket)].quote_ts;
                if let Some(old) = s.quote.filter(|_| received - previous <= SECOND) {
                    if !self.advance(bucket) {
                        self.state.quote = None;
                        return;
                    }
                    let i = index(bucket);
                    self.marks[i].quote(ts, q, old, &mut self.state.bid_peak);
                    let mid = self.marks[i].mid2;
                    let (lo, hi) = self.extrema[i];
                    self.extrema[i] = (lo.min(mid), hi.max(mid));
                    let (low, high) = self.state.range;
                    self.state.range = (low.min(mid), high.max(mid));
                } else {
                    let mid2 = q.bid + q.ask;
                    s.first = received;
                    s.bucket = bucket;
                    s.range_time = received / STEP;
                    s.range = (mid2, mid2);
                    s.bid_peak = q.bid_size;
                    self.marks[index(bucket)] = Mark {
                        quote_ts: ts,
                        mid2,
                        events: 1,
                        ..Mark::default()
                    };
                    self.extrema[index(bucket)] = (mid2, mid2);
                }
                self.state.quote = Some(q);
            }
            Kind::Trade { price, size } if s.quote.is_some() => {
                if size == 0 || !(1..=MAX_PRICE).contains(&price) || !within(s.bands, price, price)
                {
                    s.quote = None;
                    return;
                }
                // An expired quote remains a bid reference, never an execution price.
                // No stale print may reset the bid or contribute to the next window.
                if received - self.marks[index(s.bucket)].quote_ts > SECOND {
                    return;
                }
                let bucket = received.div_ceil(STEP);
                if !self.advance(bucket) {
                    self.state.quote = None;
                    return;
                }
                self.marks[index(bucket)].trade(price, size);
            }
            Kind::Quote(_) => s.quote = None,
            Kind::Trade { .. } | Kind::Timer | Kind::ExcludedTrade => {}
        }
    }

    // Freshness bounds each advance to at most ten slots, regardless of uptime.
    fn advance(&mut self, bucket: u64) -> bool {
        let prior = self.marks[index(self.state.bucket)];
        let Some(events) = prior.events.checked_add(1) else {
            return false;
        };
        for k in self.state.bucket + 1..=bucket {
            self.marks[index(k)] = prior;
            self.extrema[index(k)] = (prior.mid2, prior.mid2);
        }
        self.state.bucket = bucket;
        self.marks[index(bucket)].events = events;
        // An anchor expires only at a 100 ms boundary. Between boundaries a
        // quote can extend the range, but can never shrink it.
        let floor = self.state.received / STEP;
        if self.state.range_time != floor {
            self.state.range_time = floor;
            if let Some(left) = floor.checked_sub(100)
                && self.state.first <= left * STEP
            {
                self.state.range = self.span(left);
            }
        }
        true
    }

    fn span(&self, left: u64) -> (i64, i64) {
        let mut low = self.marks[index(left)].mid2;
        let mut high = low;
        for k in left + 1..=self.state.bucket {
            let (lo, hi) = self.extrema[index(k)];
            low = low.min(lo);
            high = high.max(hi);
        }
        (low, high)
    }

    /// Firm quote only after affirmative trading status, with no intervening
    /// invalidation. Age includes transport delay as well as time since receipt.
    pub fn quote(&self, now: u64) -> Option<Quote> {
        let s = &self.state;
        let q = s.quote?;
        let age = now.checked_sub(self.marks[index(s.bucket)].quote_ts)?;
        (s.trading && s.received <= now && age <= SECOND).then_some(q)
    }

    fn anchor(&self, bucket: u64) -> Option<&Mark> {
        let stamp = bucket * STEP;
        if self.state.first > stamp
            || bucket > self.state.bucket
            || self.state.bucket - bucket >= SLOTS as u64
        {
            return None;
        }
        let m = &self.marks[index(bucket)];
        (stamp.checked_sub(m.quote_ts)? <= SECOND).then_some(m)
    }

    /// Require two fresh complete quote histories, a recent stock queue
    /// comparison and directional stock prints. SPY need not have traded.
    pub fn snapshot(&self, spy: &Book, now: u64) -> Option<Features> {
        let q = self.quote(now)?;
        spy.quote(now)?;
        if self.state.symbol == Some(0) || spy.state.symbol != Some(0) {
            return None;
        }
        let ten = (now / STEP).checked_sub(100)?;
        let one = ten + 90;
        let a = self.anchor(one)?;
        let b = self.anchor(ten)?;
        let c = &self.marks[index(self.state.bucket)];
        let benchmark = &spy.marks[index(spy.state.bucket)];
        let depth = c.depth - a.depth;
        let buys = c.buys - b.buys;
        let sells = c.sells - b.sells;
        if depth == 0 || buys + sells == 0 {
            return None;
        }
        let ret = |new: &Mark, old: &Mark| BP * (new.mid2 - old.mid2) as f64 / old.mid2 as f64;
        let r1 = ret(c, a);
        let r10 = ret(c, b);
        let s1 = ret(benchmark, spy.anchor(one)?);
        let s10 = ret(benchmark, spy.anchor(ten)?);
        let (low, high) = if now / STEP == self.state.range_time {
            self.state.range
        } else {
            self.span(ten) // A quiet symbol observed later, with no new event.
        };
        let spread = 2. * BP * (q.ask - q.bid) as f64 / c.mid2 as f64;
        let (bid, ask) = (f64::from(q.bid_size), f64::from(q.ask_size));
        let imbalance = (bid - ask) / (bid + ask);
        let shares = c.shares - b.shares;
        let value = c.value - b.value;
        Some(Features {
            spread_bps: spread,
            queue_imbalance: imbalance,
            microprice_bps: spread * 0.5 * imbalance,
            ofi: (c.flow - a.flow) as f64 / depth as f64,
            trade_pressure: (buys as f64 - sells as f64) / (buys + sells) as f64,
            ret_1s_bps: r1,
            ret_10s_bps: r10,
            spy_1s_bps: s1,
            spy_10s_bps: s10,
            residual_1s_bps: r1 - s1,
            residual_10s_bps: r10 - s10,
            volatility_bps: BP * ((c.squared - b.squared) as f64).sqrt() / b.mid2 as f64,
            bid_replenishment: (c.refilled - a.refilled) as f64
                / (c.bid_depth - a.bid_depth) as f64,
            vs_vwap_bps: BP * ((c.mid2 as f64 * shares as f64) / (2. * value as f64) - 1.),
            range_bps: BP * (high - low) as f64 / b.mid2 as f64,
            messages_1s: c.events - a.events,
            trade_shares_10s: shares,
            quote_age_ns: now - c.quote_ts,
            bid_size: q.bid_size,
            ask_size: q.ask_size,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Kind::*;

    fn level(mid: i64, bid_size: u32, ask_size: u32) -> crate::Quote {
        crate::Quote {
            bid: (mid - 1) * USD,
            ask: (mid + 1) * USD,
            bid_size,
            ask_size,
        }
    }

    fn push(book: &mut Book, symbol: usize, t: u64, kind: Kind) {
        book.update(Event {
            ts: t,
            received: t,
            symbol,
            kind,
        });
    }

    fn warm(symbol: usize, seconds: u64) -> Book {
        let mut b = Book::default();
        push(&mut b, symbol, 0, Trading);
        for i in 0..=seconds {
            push(
                &mut b,
                symbol,
                i * SECOND,
                Quote(level(if symbol == 0 { 200 } else { 100 }, 100, 100)),
            );
        }
        b
    }

    fn near(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9, "{a} != {b}");
    }

    #[test]
    fn quote_needs_affirmative_state_and_fresh_publication() {
        let mut b = Book::default();
        let q = level(100, 1, 2);
        push(&mut b, 1, 0, Quote(q));
        push(&mut b, 1, 1, Trading);
        assert_eq!(b.quote(1), None);
        b.update(Event {
            ts: 2,
            received: 500,
            symbol: 1,
            kind: Quote(q),
        });
        assert_eq!(b.quote(499), None);
        assert_eq!(b.quote(SECOND + 2), Some(q));
        assert_eq!(b.quote(SECOND + 3), None);
        push(&mut b, 1, 2 * SECOND, Halt);
        push(&mut b, 1, 2 * SECOND, Quote(q));
        assert_eq!(b.quote(2 * SECOND), None);
        push(&mut b, 1, 2 * SECOND, Trading);
        push(&mut b, 1, 2 * SECOND, Quote(q));
        assert_eq!(b.quote(2 * SECOND), Some(q));
        push(&mut b, 1, 2 * SECOND, Gap);
        push(&mut b, 1, 2 * SECOND, Quote(q));
        assert_eq!(b.quote(2 * SECOND), None);
    }

    #[test]
    fn price_bands_and_invalid_quote_are_distinct_from_feed_loss() {
        let mut b = warm(1, 0);
        let q = level(100, 100, 100);
        let bands = Bands {
            lower: q.bid,
            upper: q.ask,
        };
        push(&mut b, 1, 1, bands);
        assert_eq!(b.quote(1), Some(q));
        push(&mut b, 1, 2, InvalidQuote);
        assert_eq!(b.quote(2), None);
        push(&mut b, 1, 3, Quote(level(101, 5, 2)));
        assert_eq!(b.quote(3), None);
        push(&mut b, 1, 4, Quote(q));
        assert_eq!(b.quote(4), Some(q));
        push(
            &mut b,
            1,
            5,
            Bands {
                lower: q.ask,
                upper: q.bid,
            },
        );
        push(&mut b, 1, 6, Quote(q));
        assert_eq!(b.quote(6), None);
        push(&mut b, 1, 7, bands);
        assert_eq!(b.quote(7), None);
        push(&mut b, 1, 8, Quote(q));
        push(
            &mut b,
            1,
            9,
            Trade {
                price: q.ask + 1,
                size: 1,
            },
        );
        assert_eq!(b.quote(9), None);
        push(&mut b, 1, 10, Gap);
        push(&mut b, 1, 10, Trading);
        push(&mut b, 1, 10, Quote(level(103, 5, 2)));
        assert!(b.quote(10).is_some());
    }

    #[test]
    fn raw_depth_changes_replenishment_and_midpoint_trade_accounting() {
        let mut b = warm(1, 9);
        let mut spy = warm(0, 9);
        let t = 10 * SECOND;
        assert!(b.snapshot(&spy, t - 1).is_none());
        push(&mut b, 1, t - STEP, Quote(level(100, 40, 100)));
        push(&mut b, 1, t - STEP / 2, Quote(level(100, 80, 100)));
        push(&mut b, 1, t, Quote(level(102, 150, 50)));
        push(&mut spy, 0, t, Quote(level(201, 100, 100)));
        push(
            &mut b,
            1,
            t,
            Trade {
                price: 103 * USD,
                size: 3,
            },
        );
        push(
            &mut b,
            1,
            t,
            Trade {
                price: 101 * USD,
                size: 1,
            },
        );
        push(
            &mut b,
            1,
            t,
            Trade {
                price: 102 * USD,
                size: 2,
            },
        );
        let f = b.snapshot(&spy, t).unwrap();
        near(f.ofi, 230. / 630.);
        near(f.bid_replenishment, 40. / 330.);
        near(f.trade_pressure, 0.5);
        near(f.queue_imbalance, 0.5);
        near(f.spread_bps, 2. * BP / 102.);
        near(f.microprice_bps, 0.5 * BP / 102.);
        near(f.vs_vwap_bps, BP * (102. * 6. / 614. - 1.));
        assert_eq!(
            (f.bid_size, f.ask_size, f.messages_1s, f.trade_shares_10s),
            (150, 50, 6, 6)
        );
        for v in [f.ret_1s_bps, f.ret_10s_bps, f.volatility_bps, f.range_bps] {
            near(v, 200.);
        }
        near(f.spy_1s_bps, 50.);
        near(f.spy_10s_bps, 50.);
        near(f.residual_1s_bps, 150.);
        near(f.residual_10s_bps, 150.);
        assert_eq!(f.quote_age_ns, 0);
    }

    #[test]
    fn same_time_sequence_cannot_classify_a_print_using_a_later_quote() {
        let spy = warm(0, 10);
        let t = 10 * SECOND;
        let print = Trade {
            price: 101 * USD,
            size: 1,
        };
        let repriced = Quote(level(102, 100, 100));
        for (first, second, expected) in [(print, repriced, 1.), (repriced, print, -1.)] {
            let mut b = warm(1, 9);
            push(&mut b, 1, t, first);
            push(&mut b, 1, t, second);
            let f = b.snapshot(&spy, t).unwrap();
            near(f.trade_pressure, expected);
            push(&mut b, 1, t, ExcludedTrade);
            push(&mut b, 1, t, Timer);
            assert_eq!(b.snapshot(&spy, t), Some(f));
        }
    }

    #[test]
    fn no_direction_is_missing_and_balanced_flow_is_observed_zero() {
        let t = 10 * SECOND;
        let spy = warm(0, 10);
        let mut b = warm(1, 10);
        push(
            &mut b,
            1,
            t,
            Trade {
                price: 100 * USD,
                size: 42,
            },
        );
        assert_eq!(b.snapshot(&spy, t), None);
        for price in [99 * USD, 101 * USD] {
            push(&mut b, 1, t, Trade { price, size: 1 });
        }
        let f = b.snapshot(&spy, t).unwrap();
        assert_eq!((f.trade_pressure, f.ofi, f.vs_vwap_bps), (0., 0., 0.));
        assert!(b.snapshot(&b, t).is_none());
        assert!(b.snapshot(&warm(0, 8), t).is_none());
        assert!(b.snapshot(&spy, t + SECOND).is_none()); // no recent depth change observation
        assert!(b.snapshot(&spy, t - 1).is_none());
    }

    #[test]
    fn wraparound_staleness_and_reset_have_no_old_flow() {
        let mut b = warm(1, 0);
        let mut spy = warm(0, 0);
        for n in 1..=420 {
            let t = n * STEP;
            push(&mut b, 1, t, Quote(level(100, 10, 10)));
            push(&mut spy, 0, t, Quote(level(200, 10, 10)));
            push(
                &mut b,
                1,
                t,
                Trade {
                    price: 101 * USD,
                    size: n as u32,
                },
            );
            if n >= 100 {
                let f = b.snapshot(&spy, t).unwrap();
                assert_eq!(f.trade_shares_10s, (n - 99..=n).sum::<u64>());
                assert_eq!(f.messages_1s, 20);
            }
        }
        let t = 420 * STEP;
        push(&mut b, 1, t, InvalidQuote);
        push(&mut b, 1, t, Quote(level(100, 10, 10)));
        push(
            &mut b,
            1,
            t,
            Trade {
                price: 101 * USD,
                size: 1,
            },
        );
        assert!(b.snapshot(&spy, t).is_none());
        for i in 1..=10 {
            let now = t + i * SECOND;
            push(&mut b, 1, now, Quote(level(100, 10, 10)));
            push(&mut spy, 0, now, Quote(level(200, 10, 10)));
        }
        let now = t + 10 * SECOND;
        assert!(b.snapshot(&spy, now).is_none()); // left endpoint print expired
        push(
            &mut b,
            1,
            now,
            Trade {
                price: 99 * USD,
                size: 4,
            },
        );
        assert_eq!(b.snapshot(&spy, now).unwrap().trade_shares_10s, 4);
        b.clear();
        assert!(b.quote(now).is_none());
    }

    #[test]
    fn status_is_not_a_price_and_permission_cannot_move_backwards() {
        let mut b = warm(1, 1);
        push(&mut b, 1, SECOND, Trading);
        assert!(b.quote(SECOND).is_none());
        for (ts, received) in [
            (SECOND - 1, SECOND + 1), // older publication
            (SECOND, SECOND - 1),     // earlier receipt
            (SECOND + 2, SECOND + 1), // future publication
            (SECOND, SECOND * 2 + 1), // stale grant
        ] {
            let mut b = warm(1, 1);
            b.update(Event {
                ts,
                received,
                symbol: 1,
                kind: Trading,
            });
            push(&mut b, 1, 3 * SECOND, Quote(level(100, 1, 1)));
            assert!(b.quote(3 * SECOND).is_none());
        }
        push(&mut b, 1, 2 * SECOND, Quote(level(100, 1, 1)));
        b.update(Event {
            ts: 2 * SECOND,
            received: 3 * SECOND + 1,
            symbol: 1,
            kind: Bands {
                lower: 90 * USD,
                upper: 110 * USD,
            },
        });
        push(&mut b, 1, 4 * SECOND, Quote(level(100, 1, 1)));
        assert!(b.quote(4 * SECOND).is_none());
    }

    #[test]
    fn receipt_cutoff_and_quiet_queries_use_only_committed_prices() {
        let mut b = warm(1, 1);
        let mut spy = warm(0, 1);
        // Published at exactly the old endpoint, but received one ns too late.
        b.update(Event {
            ts: SECOND,
            received: SECOND + 1,
            symbol: 1,
            kind: Quote(level(110, 100, 100)),
        });
        for i in 2..=11 {
            push(&mut b, 1, i * SECOND, Quote(level(101, 100, 100)));
            push(&mut spy, 0, i * SECOND, Quote(level(200, 100, 100)));
        }
        let now = 11 * SECOND;
        push(
            &mut b,
            1,
            now,
            Trade {
                price: 102 * USD,
                size: 1,
            },
        );
        let f = b.snapshot(&spy, now + STEP - 1).unwrap();
        near(f.ret_10s_bps, 100.);
        near(f.range_bps, 1000.);
        let later = b.snapshot(&spy, now + STEP).unwrap();
        near(later.ret_10s_bps, -9. * BP / 110.);
        near(later.range_bps, 9. * BP / 110.);
        // An old top-of-book cannot become a new return anchor after a silent interval.
        push(&mut b, 1, now + SECOND + 1, Quote(level(100, 1, 1)));
        push(&mut spy, 0, now + SECOND, Quote(level(200, 1, 1)));
        assert!(b.snapshot(&spy, now + SECOND + 1).is_none());
    }

    #[test]
    fn extreme_sizes_and_prices_do_not_overflow_or_fabricate_a_vote() {
        let mut b = warm(1, 10);
        let spy = warm(0, 10);
        let t = 10 * SECOND;
        let mut q = level(100, u32::MAX, u32::MAX);
        q.ask = MAX_PRICE;
        for _ in 0..10 {
            push(&mut b, 1, t, Quote(q));
            push(
                &mut b,
                1,
                t,
                Trade {
                    price: MAX_PRICE,
                    size: u32::MAX,
                },
            );
        }
        let f = b.snapshot(&spy, t).unwrap();
        assert_eq!(f.trade_shares_10s, 10 * u64::from(u32::MAX));
        assert!(f.volatility_bps.is_finite() && f.vs_vwap_bps.is_finite());
        q.ask = i64::MAX;
        push(&mut b, 1, t, Quote(q));
        assert!(b.quote(t).is_none());
        push(&mut b, 1, t, Quote(level(100, 1, 1)));
        push(
            &mut b,
            1,
            t,
            Trade {
                price: i64::MIN,
                size: 1,
            },
        );
        assert!(b.quote(t).is_none());
    }

    #[test]
    fn stale_print_preserves_bid_identity_but_never_liquidity() {
        let mut b = Book::default();
        let old = level(100, 1500, 2570);
        push(&mut b, 1, 0, Trading);
        push(&mut b, 1, 0, Quote(old));
        let trade = Trade {
            price: 100 * USD,
            size: 5,
        };
        push(&mut b, 1, SECOND + 1, trade);
        push(&mut b, 1, 3 * SECOND, trade);
        assert_eq!(b.last_bid(), Some(old.bid_level()));
        assert_eq!(b.quote(3 * SECOND), None);
        assert_eq!(b.quote(0), None);
        assert_eq!(b.marks[0].shares, 0);
        let ask_only = level(100, 1500, 2470);
        push(&mut b, 1, 4 * SECOND, Quote(ask_only));
        assert_eq!(b.last_bid(), Some(old.bid_level()));
        assert_eq!(b.quote(4 * SECOND), Some(ask_only));
        assert_eq!(b.state.first, 4 * SECOND);
        assert_eq!(b.marks[index(b.state.bucket)].shares, 0);
        push(&mut b, 1, 4 * SECOND + 1, Quote(level(100, 1600, 2470)));
        assert_ne!(b.last_bid(), Some(old.bid_level()));
    }

    #[test]
    fn stale_bid_identity_is_revoked_on_invalidation() {
        for revoke in [
            Halt,
            Trading,
            Gap,
            InvalidQuote,
            Trade { price: 0, size: 1 },
            Trade {
                price: USD,
                size: 0,
            },
            Bands {
                lower: 1,
                upper: USD,
            },
        ] {
            let mut b = Book::default();
            push(&mut b, 1, 0, Trading);
            push(&mut b, 1, 0, Quote(level(100, 1500, 2570)));
            push(&mut b, 1, SECOND + 2, revoke);
            assert_eq!(b.last_bid(), None);
        }
    }
}
