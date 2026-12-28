//! Bounded integer accounting for the delayed, displayed-liquidity experiment.
//! No network, buying power multiplier, resting queue or synthetic closing fill.
use crate::{Quote, SECOND, USD, session::Session};
use serde::Serialize;
use std::collections::VecDeque;

pub const SLOTS: usize = 4;
pub const SLOT: i64 = 5_000 * USD;
pub const HOLD: u64 = 30 * SECOND;
pub const LIMIT_PER_MIN: usize = 120;
const BUY_LIMIT: usize = 40;
const CENT: i128 = 10_000;

pub fn entry_size(q: Quote) -> u32 {
    if !q.valid()
        || q.bid < 5 * USD
        || i128::from(q.ask - q.bid) * 20_000 > 5 * i128::from(q.ask + q.bid)
    {
        return 0;
    }
    (q.ask_size / 10).min((SLOT / q.ask) as u32)
}

fn ceil(n: i128, d: i128) -> i128 {
    (n + d - 1) / d
}
fn cents(n: i128) -> i128 {
    ceil(n, CENT) * CENT
}

#[derive(Debug, Clone, Copy, Default, Eq, PartialEq, Serialize)]
pub struct Costs {
    pub regulatory: i64,
    pub friction: i64,
}

impl Costs {
    pub fn total(self) -> i64 {
        self.regulatory + self.friction
    }
}

/// Fixed research assumptions, not a broker invoice. Round each fee upward.
pub fn costs(q: Quote, delta: i32, stress: bool) -> Costs {
    debug_assert!(q.valid() && delta != 0 && delta.unsigned_abs() <= 1000);
    let n = i128::from(delta.unsigned_abs());
    let principal = n * i128::from(if delta > 0 { q.ask } else { q.bid });
    let cat = cents(n * 3);
    let sale = if delta < 0 {
        cents(ceil(principal * 206, 10_000_000)) + cents((n * 195).min(9_790_000))
    } else {
        0
    };
    let scale = if stress { 2 } else { 1 };
    let wider = if stress {
        ceil(n * i128::from(q.ask - q.bid), 2)
    } else {
        0
    };
    Costs {
        regulatory: ((sale + cat) * scale) as i64,
        friction: (ceil(principal, 20_000) * scale + wider) as i64,
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Buy,
    Sell,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Order {
    pub symbol: usize,
    pub issued: u64,
    pub arrival: u64,
    pub reported: u64,
    pub side: Side,
    pub qty: u32,
    pub limit: i64,
    pub reserved: i64,
    pub send_depth: u32,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Fill {
    pub symbol: usize,
    pub issued: u64,
    pub arrival: u64,
    pub limit: i64,
    pub price: i64,
    pub delta: i32,
    pub costs: Costs,
    pub send_depth: u32,
    pub arrival_depth: u32,
    pub cash_after: i64,
    pub holdings_after: u32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Position {
    pub qty: u32,
    pub opened: u64,
    pub pending: Option<Order>,
    pub retry_at: u64,
    pub waiting_bid: bool,
}

impl Position {
    pub fn occupied(&self) -> bool {
        self.qty > 0 || self.pending.is_some()
    }
}

pub struct Ledger {
    positions: Vec<Position>,
    // One entry per distinct sale price until flat. At most 1,000 shares per holding.
    spent_bids: Vec<Vec<(i64, u32)>>,
    recent: VecDeque<(u64, Side)>,
    session: Session,
    report_ns: u64,
    stress: bool,
    start: i64,
    cash: i64,
    reserved: i64,
    locked: bool,
    marked: bool,
    last: u64,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Miss {
    NoBook,
    Limit,
    Depth,
    Cutoff,
}

#[derive(Clone, Copy, Debug)]
pub enum Arrival {
    Executed(Fill),
    Missed(Miss),
}

impl Ledger {
    pub fn new(symbols: usize, session: Session, capital: i64, stress: bool) -> Self {
        assert!((2..=64).contains(&symbols) && (SLOT..=100_000_000 * USD).contains(&capital));
        Self {
            positions: vec![Position::default(); symbols],
            spent_bids: (0..symbols).map(|_| Vec::with_capacity(1_000)).collect(),
            recent: VecDeque::with_capacity(LIMIT_PER_MIN),
            session,
            report_ns: 0,
            stress,
            start: capital,
            cash: capital,
            reserved: 0,
            locked: false,
            marked: true,
            last: 0,
        }
    }
    /// Outbound execution and inbound report latencies are independent.
    pub fn with_report_delay(mut self, report_ns: u64) -> Self {
        assert!(self.last == 0 && report_ns <= 5 * SECOND);
        self.report_ns = report_ns;
        self
    }
    pub fn cash(&self) -> i64 {
        self.cash
    }
    pub fn reserved(&self) -> i64 {
        self.reserved
    }
    pub fn locked(&self) -> bool {
        self.locked
    }
    pub fn positions(&self) -> &[Position] {
        &self.positions
    }
    pub fn flat(&self) -> bool {
        self.reserved == 0 && self.positions.iter().all(|p| !p.occupied())
    }

    /// Liquidation mark after sell costs. Missing books block additional risk.
    pub fn mark(&mut self, mut quote: impl FnMut(usize) -> Option<Quote>) -> Option<i64> {
        self.marked = false;
        let mut equity = i128::from(self.cash);
        for (s, p) in self.positions.iter().enumerate().filter(|(_, p)| p.qty > 0) {
            let q = quote(s).filter(|q| q.valid())?;
            equity += i128::from(q.bid) * i128::from(p.qty)
                - i128::from(costs(q, -(p.qty as i32), self.stress).total());
        }
        self.locked |= 100 * equity <= 99 * i128::from(self.start);
        let total = i64::try_from(equity).ok()?;
        self.marked = true;
        Some(total)
    }

    // A quote update can remove liquidity. Never count a consumed share twice.
    fn bid_room(&self, symbol: usize, q: Quote) -> u32 {
        let spent = self.spent_bids[symbol]
            .iter()
            .find(|(price, _)| *price == q.bid)
            .map_or(0, |&(_, n)| n);
        (q.bid_size / 10).saturating_sub(spent)
    }

    /// Called only for a market packet processed after any due reports.
    /// Packet order resolves ties at the same nanosecond. A delayed report
    /// is never itself evidence that the displayed bid has changed.
    pub fn observe_bid(
        &mut self,
        symbol: usize,
        now: u64,
        previous: Option<(i64, u32)>,
        current: Quote,
    ) {
        if !current.valid() || previous == Some(current.bid_level()) || now < self.last {
            return;
        }
        let Some(p) = self.positions.get_mut(symbol) else {
            return;
        };
        if p.pending.is_some() || p.qty == 0 {
            return;
        }
        let forced = self.locked || !self.session.permits(now);
        if p.waiting_bid || (forced && now < p.retry_at) {
            p.waiting_bid = false;
            p.retry_at = now;
        }
    }

    /// Only this function can reserve a slot. Other obligations have first call
    /// on cash. Order timestamps use the effective clock, never local wall time.
    pub fn issue(
        &mut self,
        symbol: usize,
        side: Side,
        q: Quote,
        now: u64,
        delay: u64,
    ) -> Option<Order> {
        let arrival = now.checked_add(delay)?;
        let reported = arrival.checked_add(self.report_ns)?;
        if symbol == 0
            || now < self.last
            || !q.valid()
            || now < self.session.open
            || delay == 0
            || arrival >= self.session.close
            || self
                .positions
                .iter()
                .any(|p| p.pending.is_some_and(|o| o.reported <= now))
        {
            return None;
        }
        self.last = now;
        let p = *self.positions.get(symbol)?;
        if p.pending.is_some() || p.waiting_bid || now < p.retry_at {
            return None;
        }
        while self
            .recent
            .front()
            .is_some_and(|(t, _)| now - *t >= 60 * SECOND)
        {
            self.recent.pop_front();
        }
        if self.recent.len() >= LIMIT_PER_MIN {
            return None;
        }
        let (qty, limit, reserved, send_depth) = match side {
            Side::Buy => {
                if !self.marked
                    || self.locked
                    || p.qty > 0
                    || !self.session.permits(now)
                    || !self.session.permits(arrival)
                    || self.positions.iter().filter(|p| p.occupied()).count() >= SLOTS
                    // An additional buy may never consume the last four exit attempts.
                    || self.recent.len() >= LIMIT_PER_MIN - SLOTS
                    || self.recent.iter().filter(|(_, s)| *s == Side::Buy).count() >= BUY_LIMIT
                {
                    return None;
                }
                let qty = entry_size(q);
                if qty == 0 {
                    return None;
                }
                let principal = i64::from(qty) * q.ask;
                // The arrival spread can widen with the same limit. Reserve
                // half the full notional. A positive bid bounds the half spread.
                let fee = costs(q, qty as i32, false).total();
                let budget = if self.stress {
                    principal + 2 * fee + (principal + 1) / 2
                } else {
                    principal + fee
                };
                if budget > self.cash - self.reserved {
                    return None;
                }
                (qty, q.ask, budget, q.ask_size)
            }
            Side::Sell => {
                let qty = p.qty.min(self.bid_room(symbol, q));
                if qty == 0 {
                    return None;
                }
                (qty, q.bid, 0, q.bid_size)
            }
        };
        let o = Order {
            symbol,
            issued: now,
            arrival,
            reported,
            side,
            qty,
            limit,
            reserved,
            send_depth,
        };
        self.positions[symbol].pending = Some(o);
        self.reserved += reserved;
        self.recent.push_back((now, side));
        Some(o)
    }

    /// Apply one received IOC report using the book frozen at venue arrival.
    /// Until receipt, neither shares, cash nor a slot can be reused.
    pub fn arrive(
        &mut self,
        symbol: usize,
        now: u64,
        book: Option<Quote>,
    ) -> Result<Arrival, &'static str> {
        let p = *self.positions.get(symbol).ok_or("unknown symbol")?;
        let o = p.pending.ok_or("no pending order")?;
        if now != o.reported
            || self.last > now
            || self
                .positions
                .iter()
                .any(|p| p.pending.is_some_and(|o| o.reported < now))
        {
            return Err("out of sequence arrival");
        }
        let remaining = self
            .reserved
            .checked_sub(o.reserved)
            .filter(|n| *n >= 0)
            .ok_or("reservation")?;
        let mut next = p;
        next.pending = None;
        next.retry_at = now + SECOND;
        let attempt = match book.filter(|q| q.valid()) {
            _ if o.side == Side::Buy && !self.session.permits(o.arrival) => Err(Miss::Cutoff),
            None => Err(Miss::NoBook),
            Some(q) => match o.side {
                Side::Buy if q.ask > o.limit => Err(Miss::Limit),
                Side::Sell if q.bid < o.limit => Err(Miss::Limit),
                Side::Buy => Ok((q, o.qty.min(q.ask_size / 10), q.ask, q.ask_size)),
                Side::Sell => Ok((q, o.qty.min(self.bid_room(symbol, q)), q.bid, q.bid_size)),
            },
        };
        let outcome = match attempt {
            Err(reason) => Arrival::Missed(reason),
            Ok((_, 0, ..)) => Arrival::Missed(Miss::Depth),
            Ok((q, n, price, arrival_depth)) => {
                let d = if o.side == Side::Buy {
                    n as i32
                } else {
                    -(n as i32)
                };
                let c = costs(q, d, self.stress);
                let next_cash = i128::from(self.cash)
                    - i128::from(d) * i128::from(price)
                    - i128::from(c.total());
                let cash_after = i64::try_from(next_cash).map_err(|_| "cash overflow")?;
                let qty = p.qty.checked_add_signed(d).ok_or("inventory")?;
                if cash_after < remaining || (d > 0 && self.cash - cash_after > o.reserved) {
                    return Err("cash outside reservation");
                }
                next.qty = qty;
                if d > 0 {
                    next.opened = o.arrival;
                    next.retry_at = now;
                } else if qty > 0 {
                    // Never reuse the arrival bid, even after a timeout.
                    let levels = &mut self.spent_bids[symbol];
                    if let Some((_, used)) = levels.iter_mut().find(|(px, _)| *px == price) {
                        *used += n;
                    } else {
                        levels.push((price, n));
                    }
                    next.waiting_bid = true;
                    next.retry_at = now;
                }
                if qty == 0 {
                    self.spent_bids[symbol].clear();
                    next.opened = 0;
                }
                self.marked = false;
                self.cash = cash_after;
                Arrival::Executed(Fill {
                    symbol,
                    issued: o.issued,
                    arrival: o.arrival,
                    limit: o.limit,
                    price,
                    delta: d,
                    costs: c,
                    send_depth: o.send_depth,
                    arrival_depth,
                    cash_after,
                    holdings_after: qty,
                })
            }
        };
        self.last = now;
        self.reserved = remaining;
        self.positions[symbol] = next;
        Ok(outcome)
    }
}
