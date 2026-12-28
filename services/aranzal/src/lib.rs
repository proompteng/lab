//! Deterministic, single-writer intraday research engine. Exchange clocks use
//! integer nanoseconds, prices use microdollars and displayed sizes use shares.
#![forbid(unsafe_code)]

pub const MS: u64 = 1_000_000;
pub const SECOND: u64 = 1_000 * MS;
pub const USD: i64 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Event {
    /// Venue publication time, not inferred local arrival.
    pub ts: u64,
    /// Nondecreasing local receipt time for the complete WebSocket message.
    pub received: u64,
    /// Stable index. Zero is always SPY, the comparator, never a traded symbol.
    pub symbol: usize,
    pub kind: Kind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Quote(Quote),
    /// Use the prevailing quote to classify aggressors where no flag is available.
    Trade {
        price: i64,
        size: u32,
    },
    /// A print outside the price-forming set. It can advance the clock only.
    ExcludedTrade,
    InvalidQuote,
    Bands {
        lower: i64,
        upper: i64,
    },
    Trading,
    Halt,
    /// Market state lost, reestablish status and book before another decision.
    Gap,
    /// Local timer advances risk and exit logic in a quiet market.
    Timer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Quote {
    pub bid: i64,
    pub ask: i64,
    pub bid_size: u32,
    pub ask_size: u32,
}

impl Quote {
    pub fn valid(self) -> bool {
        self.bid > 0
            && self.bid < self.ask
            && self.ask <= 10_000_000 * USD
            && self.bid_size > 0
            && self.ask_size > 0
    }

    pub fn bid_level(self) -> (i64, u32) {
        (self.bid, self.bid_size)
    }

    pub fn mid(self) -> f64 {
        (self.bid as f64 + self.ask as f64) * 0.5
    }
}

pub mod alpaca;
pub mod features;
mod grid;
pub mod iex;
pub mod iex_wire;
pub mod ledger;
mod market;
pub mod model;
mod panel;
pub mod record;
pub mod replay;
pub mod session;
