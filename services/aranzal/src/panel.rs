//! Equal-name panel. Ingest every packet, including SPY, warmup and halts.
//! Consume the full delivery before sampling any stock.
//! One Panel per market/session. No heap allocation after construction.
use crate::{
    Event, Kind, Quote, SECOND,
    ledger::entry_size,
    market::{Market, Signal},
};
use serde::Serialize;
use std::{cmp::Ordering, collections::VecDeque};
const SLOW: u64 = 4;
const BLOCK: u64 = SECOND / SLOW;
const LONG: usize = (300 * SLOW + 2) as usize;

const TICKS: u64 = 100;
const STEP: u64 = SECOND / TICKS;
const PRICES: usize = (60 * TICKS + 2) as usize;
const FLOWS: usize = (TICKS + 2) as usize;
const MAX: usize = 64;
const CAP: f64 = 500.;

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Cross {
    /// Fresh stock quote and short-window measurements.
    pub signal: Signal,
    /// Distinct other stocks with fresh endpoints and measurable flow.
    pub peers: u8,
    /// Mean sign of 10s peer returns. An unchanged price contributes zero.
    pub breadth_10s: f64,
    /// Equal-weight mean of normalized 1s L1 OFI across the same peers.
    pub peer_ofi: f64,
    /// Median 10s peer midpoint return, clipped per name to +/-500 bp.
    pub peer_10s_bps: f64,
    /// Median 60s peer midpoint return, same names and cap.
    pub peer_60s_bps: f64,
    /// Stock 10s return on the panel clock, clipped to +/-500 bp.
    pub stock_10s_bps: f64,
    /// SPY 10s return on the panel clock, clipped to +/-500 bp.
    pub spy_10s_bps: f64,
    /// Stock 60s midpoint return, clipped to +/-500 bp.
    pub stock_60s_bps: f64,
    /// SPY 60s midpoint return, clipped to +/-500 bp.
    pub spy_60s_bps: f64,
    /// Half SPY plus half peer median, less stock return over 10s, in bp.
    pub lag_10s_bps: f64,
    /// Same signed lag over 60s. A positive number means the stock trails.
    pub lag_60s_bps: f64,
    /// Recent lag less one sixth of the 60s lag, in bp per 10s.
    pub acceleration_bps: f64,
    /// Return of the candidate over five minutes, clipped to +/-500 bp.
    pub stock_300s_bps: f64,
    /// Return of SPY over five minutes on the same clock, same cap.
    pub spy_300s_bps: f64,
    /// Median return of other eligible names over five minutes in bp.
    pub peer_300s_bps: f64,
    /// Half market plus half peer median less candidate over five minutes, bp.
    pub lag_300s_bps: f64,
    /// Mean sign of the same five-minute peer returns.
    pub breadth_300s: f64,
    /// Raw median absolute deviation around peer median, in bp.
    pub peer_mad_300s_bps: f64,
    /// Stock minus peer median, scaled by max(1 bp, 1.4826 MAD), capped at +/-8.
    pub relative_300s_z: f64,
    /// Latest minute's share count / mean minute in trailing five, in [0,5].
    pub volume_ratio_60s: f64,
    /// Current midpoint versus 60s displayed-venue print VWAP, capped at +/-500 bp.
    pub vs_vwap_60s_bps: f64,
    /// Current midpoint versus 300s print VWAP with the same cap.
    pub vs_vwap_300s_bps: f64,
    /// Buyer minus seller / classified shares, each print signed before quote update.
    pub trade_pressure_60s: f64,
    /// Mean product of adjacent classified signs wholly within one minute, [-1,1].
    pub sign_persistence_60s: f64,
    /// Reported shares over 60s, including midpoint and unsigned prints.
    pub shares_60s: u64,
    /// Reported shares over 300s on the same clock.
    pub shares_300s: u64,
    /// Number of classified prints in the last minute, at least two.
    pub directional_prints_60s: u64,
}

#[derive(Clone, Copy, Default)]
struct Price {
    published: u64,
    mid2: i64,
}
#[derive(Clone, Copy, Default)]
struct Flow {
    signed: i128,
    depth: u128,
}

impl Flow {
    fn update(&mut self, old: Quote, q: Quote) {
        let delta = |ord, new: u32, prior: u32| match ord {
            Ordering::Greater => i64::from(new),
            Ordering::Equal => i64::from(new) - i64::from(prior),
            Ordering::Less => -i64::from(prior),
        };
        let buy = delta(q.bid.cmp(&old.bid), q.bid_size, old.bid_size);
        let sell = delta(old.ask.cmp(&q.ask), q.ask_size, old.ask_size);
        self.signed += i128::from(buy - sell);
        self.depth +=
            u128::from(q.bid_size.max(old.bid_size)) + u128::from(q.ask_size.max(old.ask_size));
    }
}

// Prefix values at the last received print in each right-closed 250ms bucket.
// Keep one point preceding the window. A sparse tape requires no zero inserts.
#[derive(Clone, Copy, Default)]
struct Amount {
    bucket: u64,
    shares: u64,
    cash: u128,
}
#[derive(Clone, Copy, Default)]
struct Signed {
    bucket: u64,
    buy: u64,
    sell: u64,
    count: u64,
    flips: u64,
    first: i8,
    last: i8,
}
struct Prints {
    amounts: VecDeque<Amount>,
    signs: VecDeque<Signed>,
}
struct Activity {
    volume_ratio_60s: f64,
    vs_vwap_60s_bps: f64,
    vs_vwap_300s_bps: f64,
    shares_60s: u64,
    shares_300s: u64,
    directional_prints_60s: u64,
    trade_pressure_60s: f64,
    sign_persistence_60s: f64,
}
impl Default for Prints {
    fn default() -> Self {
        Self {
            amounts: VecDeque::with_capacity(LONG),
            signs: VecDeque::with_capacity((60 * SLOW + 2) as usize),
        }
    }
}
impl Prints {
    fn clear(&mut self) {
        self.amounts.clear();
        self.signs.clear();
    }
    fn record(&mut self, now: u64, px: i64, n: u32, prior: Option<Quote>) -> bool {
        let bucket = now.div_ceil(BLOCK);
        let cut = now / BLOCK;
        let n = u64::from(n);
        let mut a = self.amounts.back().copied().unwrap_or_default();
        let Some(total) = a.shares.checked_add(n) else {
            return false;
        };
        if a.bucket != bucket || self.amounts.is_empty() {
            while self
                .amounts
                .get(1)
                .is_some_and(|b| b.bucket <= cut.saturating_sub(300 * SLOW))
            {
                self.amounts.pop_front();
            }
            a.bucket = bucket;
            self.amounts.push_back(a);
        }
        let a = self.amounts.back_mut().unwrap();
        a.shares = total;
        a.cash += u128::from(n) * px as u128;
        let Some(q) = prior else { return true };
        let sign = match (2 * px).cmp(&(q.bid + q.ask)) {
            Ordering::Greater => 1,
            Ordering::Less => -1,
            Ordering::Equal => return true,
        };
        let mut d = self.signs.back().copied().unwrap_or_default();
        if d.bucket != bucket || self.signs.is_empty() {
            while self
                .signs
                .get(1)
                .is_some_and(|b| b.bucket <= cut.saturating_sub(60 * SLOW))
            {
                self.signs.pop_front();
            }
            d.bucket = bucket;
            d.first = sign;
            self.signs.push_back(d);
        }
        let d = self.signs.back_mut().unwrap();
        if sign > 0 {
            d.buy += n;
        } else {
            d.sell += n;
        }
        d.flips += u64::from(d.last != 0 && d.last != sign);
        d.count += 1;
        d.last = sign;
        true
    }
    fn measure(&self, now: u64, q: Quote) -> Option<Activity> {
        let cut = now / BLOCK;
        let recent = cut.checked_sub(60 * SLOW)?;
        let prior = cut.checked_sub(300 * SLOW)?;
        let v = *self.amounts.back()?;
        let amount = |left: u64| {
            let j = self.amounts.partition_point(|b| b.bucket <= left);
            let old = if j > 0 {
                self.amounts[j - 1]
            } else {
                Amount::default()
            };
            let shares = v.shares - old.shares;
            let cash = v.cash - old.cash;
            if shares == 0 || cash == 0 {
                return None;
            }
            let bps = ((q.mid() * shares as f64 / cash as f64 - 1.) * 10_000.).clamp(-CAP, CAP);
            Some((shares, bps))
        };
        let (v60, vwap60) = amount(recent)?;
        let (v300, vwap300) = amount(prior)?;
        let d = *self.signs.back()?;
        let k = self.signs.partition_point(|b| b.bucket <= recent);
        let prev = if k > 0 {
            self.signs[k - 1]
        } else {
            Signed::default()
        };
        let count = d.count - prev.count;
        if count < 2 {
            return None;
        }
        // Remove the sole transition crossing into the measured minute.
        let boundary = prev.last != 0 && prev.last != self.signs[k].first;
        let flips = d.flips - prev.flips - u64::from(boundary);
        let buys = d.buy - prev.buy;
        let sells = d.sell - prev.sell;
        Some(Activity {
            shares_60s: v60,
            shares_300s: v300,
            directional_prints_60s: count,
            volume_ratio_60s: 5. * v60 as f64 / v300 as f64,
            vs_vwap_60s_bps: vwap60,
            vs_vwap_300s_bps: vwap300,
            trade_pressure_60s: (buys as f64 - sells as f64) / (buys + sells) as f64,
            sign_persistence_60s: 1. - 2. * flips as f64 / (count - 1) as f64,
        })
    }
}

struct History {
    long: [Price; LONG],
    slow: u64,
    published: u64,
    prints: Prints,
    prices: [Price; PRICES],
    flow: [Flow; FLOWS],
    last: Option<Quote>,
    first: u64,
    bucket: u64,
}
impl Default for History {
    fn default() -> Self {
        Self {
            prices: [Price::default(); PRICES],
            long: [Price::default(); LONG],
            slow: 0,
            published: 0,
            prints: Prints::default(),
            flow: [Flow::default(); FLOWS],
            last: None,
            first: 0,
            bucket: 0,
        }
    }
}
fn index<const N: usize>(k: u64) -> usize {
    (k % N as u64) as usize
}

impl History {
    // Five-minute anchors use a separate compact clock. A prior quote may
    // cover at most one second of later endpoints. Never fill a stale gap.
    fn write_long(&mut self, now: u64, published: u64, q: Quote) {
        let k = now.div_ceil(BLOCK);
        if self.last.is_some() {
            let old = self.long[index::<LONG>(self.slow)];
            for j in self.slow + 1..=k.min(self.slow + SLOW) {
                self.long[index::<LONG>(j)] = old;
            }
        }
        self.long[index::<LONG>(k)] = Price {
            published,
            mid2: q.bid + q.ask,
        };
        self.slow = k;
    }
    fn mid_300(&self, now: u64) -> Option<i64> {
        let stamp = now.checked_sub(300 * SECOND)?;
        let k = stamp / BLOCK;
        if self.first > k * BLOCK || k > self.slow {
            return None;
        }
        let p = self.long[index::<LONG>(k)];
        (p.mid2 > 0 && stamp.checked_sub(p.published)? <= SECOND).then_some(p.mid2)
    }
    fn clear(&mut self) {
        self.last = None;
        self.prints.clear();
    }
    fn observe(&mut self, first: Event, visible: Option<Quote>) {
        let now = first.received;
        if matches!(first.kind, Kind::Timer | Kind::ExcludedTrade) {
            return;
        }
        if matches!(
            first.kind,
            Kind::Gap | Kind::Halt | Kind::Trading | Kind::InvalidQuote
        ) || first.ts > now
            || now - first.ts > SECOND
            || first.ts < self.published
        {
            self.clear();
            self.published = self.published.max(first.ts.min(now));
            return;
        }
        self.published = first.ts;
        if let Kind::Trade { price, size } = first.kind {
            let known = self
                .last
                .filter(|_| now - self.prices[index::<PRICES>(self.bucket)].published <= SECOND);
            // A trade during otherwise quiet conditions is valid
            // volume. Without a preceding fresh book it has no attributed side.
            if size == 0
                || !(1..=10_000_000 * crate::USD).contains(&price)
                || (known.is_some() && visible.is_none())
                || (self.last.is_some() && !self.prints.record(now, price, size, known))
            {
                self.clear();
                return;
            }
        }
        if let Kind::Quote(q) = first.kind {
            if visible == Some(q) {
                self.write(now, first.ts, q);
            } else {
                self.clear();
            }
        } else if matches!(first.kind, Kind::Bands { .. }) && visible.is_none() {
            self.clear();
        }
    }

    fn write(&mut self, now: u64, published: u64, q: Quote) {
        self.write_long(now, published, q);
        let next = now.div_ceil(STEP);
        let mut flow = Flow::default();
        if let Some(old) = self.last {
            let prev = self.prices[index::<PRICES>(self.bucket)];
            flow = self.flow[index::<FLOWS>(self.bucket)];
            // A quiet interval can support at most one second of fresh endpoints.
            // Anything later is rejected by absolute publication time.
            for k in self.bucket + 1..=next.min(self.bucket + TICKS) {
                self.prices[index::<PRICES>(k)] = prev;
                self.flow[index::<FLOWS>(k)] = flow;
            }
            if now - prev.published <= SECOND {
                flow.update(old, q);
            }
        } else {
            self.first = now;
        }
        self.prices[index::<PRICES>(next)] = Price {
            published,
            mid2: q.bid + q.ask,
        };
        self.flow[index::<FLOWS>(next)] = flow;
        self.bucket = next;
        self.last = Some(q);
    }
    // The right-closed bucket at floor((receipt-lag)/10ms) can contain
    // no receipt after that anchor. Check age against the exact anchor.
    fn anchor(&self, stamp: u64) -> Option<i64> {
        let k = stamp / STEP;
        if self.first > k * STEP || k > self.bucket {
            return None;
        }
        let p = self.prices[index::<PRICES>(k)];
        (p.mid2 > 0 && stamp.checked_sub(p.published)? <= SECOND).then_some(p.mid2)
    }
    fn change(&self, now: u64) -> Option<(f64, f64, f64)> {
        self.last?;
        let p = self.prices[index::<PRICES>(self.bucket)];
        if now.checked_sub(p.published)? > SECOND {
            return None;
        }
        let change = |old: i64| (10_000. * (p.mid2 - old) as f64 / old as f64).clamp(-CAP, CAP);
        Some((
            change(self.anchor(now.checked_sub(10 * SECOND)?)?),
            change(self.anchor(now.checked_sub(60 * SECOND)?)?),
            change(self.mid_300(now)?),
        ))
    }
    fn ofi(&self, now: u64) -> Option<f64> {
        let stamp = now.checked_sub(SECOND)?;
        self.anchor(stamp)?;
        let a = self.flow[index::<FLOWS>(stamp / STEP)];
        let b = self.flow[index::<FLOWS>(self.bucket)];
        let depth = b.depth.checked_sub(a.depth)?;
        (depth > 0).then(|| (b.signed - a.signed) as f64 / depth as f64)
    }
}
fn median(x: &mut [f64]) -> f64 {
    let n = x.len();
    let (left, pivot, _) = x.select_nth_unstable_by(n / 2, f64::total_cmp);
    if n % 2 == 1 {
        *pivot
    } else {
        (*pivot + left.iter().copied().fold(f64::NEG_INFINITY, f64::max)) * 0.5
    }
}
fn sign(a: f64) -> f64 {
    if a == 0. { 0. } else { a.signum() }
}

#[derive(Clone, Copy, Default)]
struct Peer {
    until: u64,
    quote: Option<[f64; 4]>,
}
impl Peer {
    // A peer's values can change only on its next packet, a 10ms boundary
    // (250ms is a multiple) or expiry of its earliest contributing quote.
    // Invalidate on every packet and use the earliest remaining deadline.
    fn refresh(&mut self, h: &History, now: u64) {
        self.until = now.saturating_add(STEP - now % STEP);
        self.quote = None;
        let Some((a, b, c)) = h.change(now) else {
            return;
        };
        let Some(ofi) = h.ofi(now) else {
            return;
        };
        let expiry = |p: Price, horizon: u64| p.published.saturating_add(horizon + SECOND + 1);
        let deadline = |delay: u64| expiry(h.prices[index::<PRICES>((now - delay) / STEP)], delay);
        self.until = self
            .until
            .min(expiry(h.prices[index::<PRICES>(h.bucket)], 0))
            .min(deadline(SECOND))
            .min(deadline(10 * SECOND))
            .min(deadline(60 * SECOND))
            .min(expiry(
                h.long[index::<LONG>((now - 300 * SECOND) / BLOCK)],
                300 * SECOND,
            ));
        self.quote = Some([a, b, c, ofi]);
    }
}

pub struct Panel {
    cached: [Peer; MAX],
    names: Vec<History>,
}
impl Panel {
    /// Allocate ring storage before the first update.
    pub fn new(n: usize) -> Self {
        assert!((2..=MAX).contains(&n));
        Self {
            cached: [Peer::default(); MAX],
            names: (0..n).map(|_| History::default()).collect(),
        }
    }
    /// Apply exactly once after the corresponding market update, including vetoes.
    pub fn observe(&mut self, p: Event, market: &Market) {
        let id = p.symbol;
        if let Some(stock) = self.names.get_mut(id) {
            stock.observe(p, market.quote(id, p.received));
            self.cached[id].until = 0;
        }
    }

    /// Sample the current receipt clock. Does not ingest or re-sign any event.
    pub fn snapshot(&mut self, id: usize, now: u64, market: &Market) -> Option<Cross> {
        if id == 0 {
            return None;
        }
        let stock = self.names.get(id)?;
        let q = market.quote(id, now)?;
        if entry_size(q) == 0 {
            return None;
        }
        let features = market.features(id, now)?;
        let (st10, st60, st300) = stock.change(now)?;
        let activity = stock.prints.measure(now, q)?;
        let (sp10, sp60, sp300) = self.names[0].change(now)?;
        let (mut fast, mut slow, mut long) = ([0.; MAX], [0.; MAX], [0.; MAX]);
        let (mut count, mut breadth, mut breadth300, mut flow) = (0, 0., 0., 0.);
        for (i, peer) in self.names.iter().enumerate().skip(1) {
            if i == id {
                continue;
            }
            let memo = &mut self.cached[i];
            if now >= memo.until {
                memo.refresh(peer, now);
            }
            let Some([a, b, c, ofi]) = memo.quote else {
                continue;
            };
            fast[count] = a;
            slow[count] = b;
            long[count] = c;
            breadth += sign(a);
            breadth300 += sign(c);
            flow += ofi;
            count += 1;
        }
        if count < 8 {
            return None;
        }
        let m10 = median(&mut fast[..count]);
        let m60 = median(&mut slow[..count]);
        let m300 = median(&mut long[..count]);
        for x in &mut long[..count] {
            *x = (*x - m300).abs();
        }
        let mad = median(&mut long[..count]);
        let lag10 = 0.5 * (sp10 + m10) - st10;
        let lag60 = 0.5 * (sp60 + m60) - st60;
        Some(Cross {
            signal: Signal {
                symbol: id,
                decision_ns: now,
                quote: q,
                features,
            },
            peers: count as u8,
            breadth_10s: breadth / count as f64,
            peer_ofi: flow / count as f64,
            peer_10s_bps: m10,
            peer_60s_bps: m60,
            stock_10s_bps: st10,
            spy_10s_bps: sp10,
            stock_60s_bps: st60,
            spy_60s_bps: sp60,
            lag_10s_bps: lag10,
            lag_60s_bps: lag60,
            acceleration_bps: lag10 - lag60 / 6.,
            stock_300s_bps: st300,
            spy_300s_bps: sp300,
            peer_300s_bps: m300,
            lag_300s_bps: 0.5 * (sp300 + m300) - st300,
            breadth_300s: breadth300 / count as f64,
            peer_mad_300s_bps: mad,
            relative_300s_z: ((st300 - m300) / (1.4826 * mad).max(1.)).clamp(-8., 8.),
            volume_ratio_60s: activity.volume_ratio_60s,
            vs_vwap_60s_bps: activity.vs_vwap_60s_bps,
            vs_vwap_300s_bps: activity.vs_vwap_300s_bps,
            trade_pressure_60s: activity.trade_pressure_60s,
            sign_persistence_60s: activity.sign_persistence_60s,
            shares_60s: activity.shares_60s,
            shares_300s: activity.shares_300s,
            directional_prints_60s: activity.directional_prints_60s,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Event, USD, session::Session};
    const T: u64 = 700 * SECOND;
    fn price(bp: i64) -> Quote {
        let mid = 100 * USD + bp * 10_000;
        Quote {
            bid: mid - 5000,
            ask: mid + 5000,
            bid_size: 100,
            ask_size: 100,
        }
    }
    fn event(t: u64, id: usize, kind: Kind) -> Event {
        Event {
            ts: t,
            received: t,
            symbol: id,
            kind,
        }
    }
    fn print(t: u64, px: i64, n: u32) -> Event {
        event(t, 1, Kind::Trade { price: px, size: n })
    }
    struct Feed {
        market: Market,
        panel: Panel,
    }
    impl Feed {
        fn send(&mut self, symbol: usize, t: u64, kind: Kind) -> Option<Cross> {
            let p = event(t, symbol, kind);
            self.market.ingest(p).unwrap();
            self.panel.observe(p, &self.market);
            if matches!(kind, Kind::Quote(_)) {
                self.panel.snapshot(symbol, t, &self.market)
            } else {
                None
            }
        }
        fn warm(n: usize, active: usize) -> Self {
            let mut f = Self {
                market: Market::new(
                    n,
                    Session {
                        open: 0,
                        close: 3000 * SECOND,
                    },
                ),
                panel: Panel::new(n),
            };
            let start = T - 300 * SECOND;
            for i in 0..active {
                f.send(i, start, Kind::Trading);
            }
            for k in 0..600 {
                let t = start + k * (SECOND / 2);
                for i in 0..active {
                    assert!(f.send(i, t, Kind::Quote(price(0))).is_none());
                }
            }
            for t in [T - 2, T - 1] {
                assert!(
                    f.send(
                        1,
                        t,
                        Kind::Trade {
                            price: price(0).ask,
                            size: 5
                        }
                    )
                    .is_none()
                );
            }
            f
        }
        fn stock(&mut self) -> Option<Cross> {
            self.send(1, T, Kind::Quote(price(0)))
        }
    }
    #[test]
    fn wide_quorum_is_eight_excluding_self_and_spy() {
        let mut f = Feed::warm(64, 10);
        let x = f.stock().unwrap();
        assert_eq!((x.peers, crate::model::vector(&x).unwrap().mask), (8, 0));
        assert_eq!(x.peer_mad_300s_bps, 0.);
        assert_eq!(x.relative_300s_z, 0.);
        assert_eq!(
            (x.shares_60s, x.shares_300s, x.directional_prints_60s),
            (10, 10, 2)
        );
        for _ in 0..100 {
            f.send(2, T, Kind::Quote(price(1)));
        }
        let y = f.stock().unwrap();
        assert_eq!(y.peers, 8);
        assert_eq!(y.breadth_300s, 1. / 8.);
        f.send(9, T, Kind::InvalidQuote);
        assert!(f.stock().is_none());
        f.send(9, T, Kind::Quote(price(1)));
        assert!(f.stock().is_none());
        f.send(10, T, Kind::Trading);
        f.send(10, T, Kind::Quote(price(2)));
        assert!(f.stock().is_none());
    }
    #[test]
    fn robust_medians_and_tied_packets_do_not_read_a_later_quote() {
        let mut f = Feed::warm(10, 10);
        f.send(0, T, Kind::Quote(price(6)));
        for (i, v) in [1, 3, 900, -900, 1, 3, 900, -900].into_iter().enumerate() {
            f.send(i + 2, T, Kind::Quote(price(v)));
        }
        let x = f.stock().unwrap();
        assert_eq!(
            (x.peer_10s_bps, x.peer_60s_bps, x.peer_300s_bps),
            (2., 2., 2.)
        );
        assert_eq!(x.peer_mad_300s_bps, 249.5);
        assert_eq!(x.lag_300s_bps, 4.);
        assert_eq!(x.relative_300s_z, -2. / (1.4826 * 249.5));
        f.send(3, T, Kind::Quote(price(-9)));
        f.send(7, T, Kind::Quote(price(-9)));
        assert_eq!(f.stock().unwrap().peer_300s_bps, -4.);
        assert_eq!(x.peer_300s_bps, 2.);
        let mut g = Feed::warm(10, 10);
        let clipped = g.send(1, T, Kind::Quote(price(800))).unwrap();
        assert_eq!(
            (clipped.stock_300s_bps, clipped.relative_300s_z),
            (500., 8.)
        );
    }
    #[test]
    fn timed_interrupts_revoke_anchors_and_prints() {
        for cause in [
            Kind::Gap,
            Kind::Halt,
            Kind::Trading,
            Kind::InvalidQuote,
            Kind::Bands { lower: 0, upper: 0 },
        ] {
            let mut f = Feed::warm(10, 10);
            assert!(f.stock().is_some());
            f.send(1, T, cause);
            assert!(f.panel.names[1].prints.amounts.is_empty());
            f.send(1, T, Kind::Trading);
            assert!(f.stock().is_none());
        }
        let mut f = Feed::warm(10, 10);
        f.send(0, T, Kind::InvalidQuote);
        assert!(f.stock().is_none());
    }
    #[test]
    fn sign_products_exclude_transition_from_the_expired_minute() {
        let mut v = Prints::default();
        let q = price(0);
        for (t, px, n) in [
            (T - 300 * SECOND, q.ask, 50),
            (T - 300 * SECOND + 1, q.ask, 20),
            (T - 60 * SECOND, q.bid, 20),
            (T - 60 * SECOND + 1, q.ask, 4),
            (T - 2, q.ask, 6),
            (T - 1, 100 * USD, 7),
            (T, q.bid, 2),
        ] {
            assert!(v.record(t, px, n, Some(q)));
        }
        let a = v.measure(T, q).unwrap();
        assert_eq!(
            (a.shares_60s, a.shares_300s, a.directional_prints_60s),
            (19, 59, 3)
        );
        assert_eq!(a.volume_ratio_60s, 95. / 59.);
        assert_eq!(a.trade_pressure_60s, 8. / 12.);
        assert_eq!(a.sign_persistence_60s, 0.);
        let amount = q.ask * 10 + 100 * USD * 7 + q.bid * 2;
        assert_eq!(
            a.vs_vwap_60s_bps,
            (q.mid() * 19. / amount as f64 - 1.) * 10_000.
        );
        assert!(v.measure(T + 60 * SECOND + BLOCK, q).is_none());
    }
    #[test]
    fn stale_trades_supply_volume_only_and_current_packet_does_not_resign_print() {
        let mut h = History::default();
        let q = price(0);
        h.write(T - 2 * SECOND, T - 2 * SECOND, q);
        h.observe(print(T - 50, q.ask, 125), None);
        h.write(T - 40, T - 40, q);
        h.observe(print(T - 30, q.bid, 5), Some(q));
        assert!(h.prints.measure(T - 30, q).is_none());
        let new = price(10);
        h.observe(print(T, q.ask, 5), Some(q));
        h.observe(event(T, 1, Kind::Quote(new)), Some(new));
        let a = h.prints.measure(T, new).unwrap();
        assert_eq!((a.shares_300s, a.directional_prints_60s), (135, 2));
        assert_eq!(a.trade_pressure_60s, 0.);
        assert_eq!(a.sign_persistence_60s, -1.);
    }
    #[test]
    fn cache_expires_between_bucket_boundaries_and_anchors_never_look_ahead() {
        let mut h = History::default();
        let left = T - 300 * SECOND;
        h.write(left, left - 5, price(0));
        h.write(left + 1, left - 2, price(2));
        assert_eq!(h.mid_300(T), Some(200 * USD));
        assert_eq!(h.mid_300(T + BLOCK - 1), Some(200 * USD));
        assert_eq!(h.mid_300(T + BLOCK), Some(200 * USD + 40_000));
        for t in [
            T - 60 * SECOND,
            T - 10 * SECOND,
            T - SECOND,
            T - SECOND + 500,
        ] {
            h.write(t, t, price(1));
        }
        let mut c = Peer::default();
        c.refresh(&h, T);
        assert!(c.quote.is_some());
        assert_eq!(c.until, T + 501);
        c.refresh(&h, T + 501);
        assert!(c.quote.is_none());
        let mut slow = History::default();
        slow.write(left, left - SECOND, price(0));
        assert!(slow.mid_300(T).is_some());
        assert!(slow.mid_300(T + 1).is_none());
    }
    #[test]
    fn rolling_storage_stays_bounded_across_multiple_wraps() {
        let mut h = History::default();
        let q = price(0);
        let vc = h.prints.amounts.capacity();
        let sc = h.prints.signs.capacity();
        for i in 0..=5000 {
            let t = T + i * BLOCK;
            h.write(t, t, q);
            assert!(h.prints.record(t, q.ask, u32::MAX, Some(q)));
        }
        let now = T + 5000 * BLOCK;
        assert_eq!(h.change(now), Some((0., 0., 0.)));
        assert_eq!(h.ofi(now), Some(0.));
        let a = h.prints.measure(now, q).unwrap();
        assert_eq!(a.shares_300s, 1200 * u64::from(u32::MAX));
        assert_eq!((a.volume_ratio_60s, a.sign_persistence_60s), (1., 1.));
        assert_eq!(vc, h.prints.amounts.capacity());
        assert_eq!(sc, h.prints.signs.capacity());
        let bytes = size_of::<History>() + vc * size_of::<Amount>() + sc * size_of::<Signed>();
        println!(
            "history_bytes={bytes} panel64_bytes={}",
            size_of::<Panel>() + 64 * bytes
        );
        assert!(bytes < 180_000);
        h.write(now + 600 * SECOND, now + 600 * SECOND, q);
        assert!(h.change(now + 600 * SECOND).is_none());
    }
}
