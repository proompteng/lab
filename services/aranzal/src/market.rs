//! Shared causal observation state. Sampling for research is downstream of
//! this state. A strategy sees every available event, not a thinned tape.
use crate::{
    Event, Kind, Quote,
    features::{Book, Features},
    session::Session,
};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Signal {
    pub symbol: usize,
    pub decision_ns: u64,
    pub quote: Quote,
    pub features: Features,
}

#[derive(Default, Debug, Serialize)]
pub struct Counts {
    pub messages: u64,
    pub ticks: u64,
    pub prints: u64,
}

pub struct Market {
    books: Vec<Book>,
    session: Session,
    last: u64,
    pub counts: Counts,
}

impl Market {
    pub fn new(n: usize, session: Session) -> Self {
        assert!((2..=64).contains(&n));
        Self {
            books: (0..n).map(|_| Book::default()).collect(),
            session,
            last: 0,
            counts: Counts::default(),
        }
    }
    pub(crate) fn trading(&self, symbol: usize) -> bool {
        self.books[symbol].trading()
    }
    pub(crate) fn last_bid(&self, symbol: usize) -> Option<(i64, u32)> {
        self.books.get(symbol)?.last_bid()
    }

    pub fn quote(&self, symbol: usize, now: u64) -> Option<Quote> {
        if now < self.last {
            return None;
        }
        self.books.get(symbol)?.quote(now)
    }
    /// A cross-sectional query is only valid at the current event boundary.
    pub fn features(&self, symbol: usize, now: u64) -> Option<Features> {
        if !self.session.permits(now) || now != self.last || symbol == 0 {
            return None;
        }
        self.books.get(symbol)?.snapshot(&self.books[0], now)
    }

    pub fn ingest(&mut self, e: Event) -> Result<(), &'static str> {
        if e.received < self.last || e.symbol >= self.books.len() || e.ts > e.received {
            return Err("invalid ordered market observation");
        }
        self.last = e.received;
        self.counts.messages += 1;
        match e.kind {
            Kind::Trade { .. } => self.counts.prints += 1,
            Kind::Quote(_) => self.counts.ticks += 1,
            _ => {}
        }
        self.books[e.symbol].update(e);
        Ok(())
    }
}
