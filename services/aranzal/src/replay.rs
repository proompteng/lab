//! Offline simulation over the same ordered inputs as the feature recorder.
//! A strategy never sees the next message while advancing a due timer.
use crate::{
    Event, Kind, Quote, SECOND,
    iex::{Capture, Decision, Evidence, FrameEngine},
    ledger::{Arrival, Fill, Ledger, Miss, Order, Side},
    model::{Arm, Choice, Gate},
    session::Session,
};
use serde::Serialize;
use std::io::{self, Read, Write};

#[derive(Clone, Copy, Serialize)]
pub struct Experiment {
    pub capital: i64,
    pub delay_ns: u64,
    pub report_ns: u64,
    pub stress: bool,
}

#[derive(Default, Serialize)]
struct Stats {
    buy_orders: u64,
    sell_orders: u64,
    limit_misses: u64,
    depth_misses: u64,
    missing_arrival_book: u64,
    partial: u64,
    entries: u64,
    exits: u64,
    sales: u64,
    unmarked_sales: u64,
    bought_micros: i64,
    sold_micros: i64,
    fees_micros: i64,
    friction_micros: i64,
    matched_spy_micros: f64,
    matched_pnl_micros: f64,
    matched_principal_micros: i64,
    equity_peak_micros: i64,
    max_observed_drawdown: f64,
    missing_mark_events: u64,
    max_occupied: usize,
}

#[derive(Clone, Copy)]
struct Basis {
    choice: Choice,
    purchase: Fill,
    spy_mid: Option<f64>,
}

#[derive(Clone, Copy)]
struct VenueSnapshot {
    book: Option<Quote>,
    spy: Option<f64>,
}

#[derive(Clone, Copy, Default)]
struct State {
    venue: Option<VenueSnapshot>,
    basis: Option<Basis>,
    signal: Option<Decision>,
}

#[derive(Serialize)]
struct Receipt {
    order: Order,
    choice: Choice,
    signal: Option<Decision>,
    fill: Option<Fill>,
    miss: Option<Miss>,
    spy_mid: Option<f64>,
    quote: Option<Quote>,
}

struct Simulation<'a, W> {
    params: Experiment,
    session: Session,
    hold: u64,
    arm: Arm,
    engine: FrameEngine,
    states: Vec<State>,
    ledger: Ledger,
    stats: Stats,
    open_spy: Option<f64>,
    next_wake: u64,
    out: &'a mut W,
}

impl<'a, W: Write> Simulation<'a, W> {
    fn new(
        n: usize,
        session: Session,
        params: Experiment,
        policy: Gate,
        arm: Arm,
        out: &'a mut W,
    ) -> io::Result<Self> {
        if !(1..=5 * SECOND).contains(&params.delay_ns)
            || params.report_ns > 5 * SECOND
            || !(crate::ledger::SLOT..=100_000_000 * crate::USD).contains(&params.capital)
        {
            return Err(io::Error::other("invalid simulation parameters"));
        }
        Ok(Self {
            params,
            session,
            hold: policy.hold,
            arm,
            engine: FrameEngine::new(session, n, policy, arm)?,
            states: vec![State::default(); n],
            ledger: Ledger::new(n, session, params.capital, params.stress)
                .with_report_delay(params.report_ns),
            stats: Stats {
                equity_peak_micros: params.capital,
                ..Stats::default()
            },
            open_spy: None,
            next_wake: u64::MAX,
            out,
        })
    }

    fn observe_fill(&mut self, fill: Fill, choice: Choice, spy: Option<f64>) -> io::Result<()> {
        let state = &mut self.states[fill.symbol];
        let stats = &mut self.stats;
        let n = i64::from(fill.delta.unsigned_abs());
        stats.fees_micros += fill.costs.regulatory;
        stats.friction_micros += fill.costs.friction;
        if fill.delta > 0 {
            if state.basis.is_some() {
                return Err(io::Error::other("duplicate entry"));
            }
            stats.entries += 1;
            stats.bought_micros += n * fill.price;
            state.basis = Some(Basis {
                choice,
                purchase: fill,
                spy_mid: spy,
            });
        } else {
            let b = state
                .basis
                .ok_or_else(|| io::Error::other("unowned sale"))?;
            stats.sales += 1;
            stats.sold_micros += n * fill.price;
            if let Some((initial, last)) = b.spy_mid.zip(spy) {
                let dollars = n * b.purchase.price;
                stats.matched_principal_micros += dollars;
                stats.matched_spy_micros += dollars as f64 * (last / initial - 1.);
                let allocated =
                    b.purchase.costs.total() as f64 * n as f64 / f64::from(b.purchase.delta);
                stats.matched_pnl_micros +=
                    (n * fill.price - dollars - fill.costs.total()) as f64 - allocated;
            } else {
                stats.unmarked_sales += 1;
            }
            if fill.holdings_after == 0 {
                stats.exits += 1;
                *state = State::default();
            }
        }
        Ok(())
    }

    fn report(&mut self, order: Order) -> io::Result<()> {
        let now = order.reported;
        let s = order.symbol;
        let VenueSnapshot { book, spy } = self.states[s]
            .venue
            .take()
            .ok_or_else(|| io::Error::other("report without venue observation"))?;
        let (choice, signal) = match order.side {
            Side::Buy => {
                let signal = self.states[s]
                    .signal
                    .take()
                    .ok_or_else(|| io::Error::other("missing decision"))?;
                (
                    signal
                        .choice
                        .ok_or_else(|| io::Error::other("abstention on buy"))?,
                    Some(signal),
                )
            }
            Side::Sell => (
                self.states[s]
                    .basis
                    .ok_or_else(|| io::Error::other("missing purchase"))?
                    .choice,
                None,
            ),
        };
        let outcome = self.ledger.arrive(s, now, book).map_err(io::Error::other)?;
        let (fill, miss) = match outcome {
            Arrival::Executed(f) => {
                self.stats.partial += u64::from(f.delta.unsigned_abs() < order.qty);
                book.ok_or_else(|| io::Error::other("unquoted fill"))?;
                self.observe_fill(f, choice, spy)?;
                (Some(f), None)
            }
            Arrival::Missed(reason) => {
                match reason {
                    Miss::NoBook => self.stats.missing_arrival_book += 1,
                    Miss::Limit => self.stats.limit_misses += 1,
                    Miss::Depth => self.stats.depth_misses += 1,
                    Miss::Cutoff => return Err(io::Error::other("order crossed cutoff")),
                }
                (None, Some(reason))
            }
        };
        serde_json::to_writer(
            &mut *self.out,
            &Receipt {
                order,
                choice,
                signal,
                fill,
                miss,
                spy_mid: spy,
                quote: book,
            },
        )?;
        self.out.write_all(b"\n")
    }

    fn mark(&mut self, now: u64) {
        let Some(e) = self.ledger.mark(|s| self.engine.market.quote(s, now)) else {
            self.stats.missing_mark_events += 1;
            return;
        };
        let stats = &mut self.stats;
        stats.equity_peak_micros = stats.equity_peak_micros.max(e);
        stats.max_observed_drawdown = stats
            .max_observed_drawdown
            .max(1. - e as f64 / stats.equity_peak_micros as f64);
    }

    /// Risk exits before admissions. A quiet symbol with no executable bid
    /// remains open. A later real quote will wake it, without polling or IO.
    fn exits(&mut self, now: u64) {
        let mut next = u64::MAX;
        for s in 1..self.states.len() {
            let p = self.ledger.positions()[s];
            if let Some(o) = p.pending {
                next = next.min(if self.states[s].venue.is_some() {
                    o.reported
                } else {
                    o.arrival
                });
                continue;
            }
            if p.qty == 0 || p.waiting_bid {
                continue;
            }
            let due = if self.ledger.locked() {
                now
            } else {
                (p.opened + self.hold * SECOND).min(self.session.close - 300 * SECOND)
            };
            let due = due.max(p.retry_at);
            if due > now {
                next = next.min(due);
                continue;
            }
            if let Some(q) = self.engine.market.quote(s, now) {
                if let Some(sale) = self
                    .ledger
                    .issue(s, Side::Sell, q, now, self.params.delay_ns)
                {
                    self.stats.sell_orders += 1;
                    next = next.min(sale.arrival);
                } else if q.bid_size >= 10 && now + self.params.delay_ns < self.session.close {
                    // Attempt budget or displayed room exhausted.
                    next = next.min(now + SECOND);
                }
            }
        }
        self.next_wake = next;
    }

    fn advance(&mut self, to: u64) -> io::Result<()> {
        while self.next_wake <= to {
            let now = self.next_wake;
            for s in 1..self.states.len() {
                if let Some(o) = self.ledger.positions()[s].pending {
                    // Capture even a missing book. Only the report can expose an outcome.
                    if o.arrival == now {
                        self.states[s].venue = Some(VenueSnapshot {
                            book: self.engine.market.quote(s, now),
                            spy: self.engine.market.quote(0, now).map(Quote::mid),
                        });
                    }
                    if o.reported == now {
                        self.report(o)?;
                    }
                }
            }
            self.mark(now);
            self.exits(now);
            if self.next_wake <= now {
                return Err(io::Error::other("timer did not progress"));
            }
        }
        Ok(())
    }

    fn step(&mut self, seq: u64, now: u64, events: &[Event]) -> io::Result<()> {
        // Timers expiring at this receive instant can only see older deliveries.
        self.advance(now)?;
        let mut quoted = 0u64;
        let mut held = 0u64;
        let mut before = [None; 64];
        for e in events {
            let s = e.symbol;
            if self.ledger.positions()[s].qty > 0 {
                held |= 1 << s;
                before[s] = self.engine.market.last_bid(s);
            }
            if matches!(e.kind, Kind::Quote(_)) {
                quoted |= 1 << s;
            }
        }
        let count = self.engine.push(seq, now, events)?.len();
        if now < self.session.open {
            return Ok(());
        }
        if quoted & 1 != 0 && self.open_spy.is_none() && now <= self.session.open + SECOND {
            self.open_spy = self.engine.market.quote(0, now).map(Quote::mid);
        }
        if held != 0 {
            self.mark(now);
            let mut updated = held & quoted;
            while updated != 0 {
                let id = updated.trailing_zeros() as usize;
                updated &= updated - 1;
                if let Some(q) = self.engine.market.quote(id, now) {
                    self.ledger.observe_bid(id, now, before[id], q);
                }
            }
            self.exits(now);
        }
        for i in 0..count {
            let signal = self.engine.decisions()[i];
            if signal.choice.is_none() {
                continue;
            }
            let id = signal.symbol;
            let pos = self.ledger.positions()[id];
            if pos.occupied() || now < pos.retry_at || self.ledger.locked() {
                continue;
            }
            self.mark(now);
            if self.ledger.locked() {
                self.exits(now);
                break;
            }
            if let Some(o) =
                self.ledger
                    .issue(id, Side::Buy, signal.quote, now, self.params.delay_ns)
            {
                self.stats.buy_orders += 1;
                self.states[id].signal = Some(signal);
                self.next_wake = self.next_wake.min(o.arrival);
                self.stats.max_occupied = self.stats.max_occupied.max(
                    self.ledger
                        .positions()
                        .iter()
                        .filter(|p| p.occupied())
                        .count(),
                );
            }
        }
        Ok(())
    }

    fn finish(mut self, header: &Evidence) -> io::Result<serde_json::Value> {
        // No synthetic final quote or clock step past the last physical delivery.
        self.mark(header.last_received_ns);
        let stats = &self.stats;
        let flat = self.ledger.flat();
        let complete = header.complete && flat;
        let pnl = self.ledger.cash() - self.params.capital;
        if pnl
            != stats.sold_micros - stats.bought_micros - stats.fees_micros - stats.friction_micros
            || (flat && stats.entries != stats.exits)
        {
            return Err(io::Error::other("conservation failure"));
        }
        let spy = self
            .open_spy
            .zip(self.engine.market.quote(0, header.last_received_ns))
            .map(|(a, b)| (b.mid() / a - 1.) * 10_000.);
        let residuals: Vec<_> = self
            .ledger
            .positions()
            .iter()
            .enumerate()
            .filter(|(_, p)| p.occupied())
            .map(|(i, p)| (i, p.qty, p.pending))
            .collect();
        Ok(serde_json::json!({
            "format":"aranzal-iex-replay-1","capture":header,
            "decisions":self.engine.stats(),"names":crate::model::NAMES.as_slice(),"params":self.params,"arm":self.arm,"hold":self.hold,"events":self.engine.market.counts,"stats":stats,
            "locked":self.ledger.locked(),"flat":flat,"complete":complete,
            "cash_micros":self.ledger.cash(),"reserved_micros":self.ledger.reserved(),
            "pnl_micros":complete.then_some(pnl),"residuals":residuals,"spy_session_bps":spy.filter(|_|header.complete),
        }))
    }
}

pub fn replay<R: Read, W: Write>(
    capture: Capture<R>,
    out: &mut W,
    params: Experiment,
    policy: Gate,
    arm: Arm,
) -> io::Result<serde_json::Value> {
    let mut simulation = Simulation::new(
        capture.symbols(),
        capture.session(),
        params,
        policy,
        arm,
        out,
    )?;
    let header = capture.play(|seq, now, events| simulation.step(seq, now, events))?;
    simulation.finish(&header)
}
