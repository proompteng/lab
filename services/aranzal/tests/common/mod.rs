//! Synthetic IEX deliveries. Each JSON array is decoded as one raw frame by Capture.
use aranzal::{
    MS, Quote, SECOND, USD,
    iex::Capture,
    model::{Arm, Gate},
    replay::{Experiment, replay},
};
use chrono::{DateTime, SecondsFormat};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const DATE: &str = "2019-03-28";
pub const OPEN: u64 = 1_553_779_800 * SECOND;
pub const START: u64 = OPEN + 360 * SECOND;
pub const STOCK: &str = "XYZ";
pub const SYMBOLS: [&str; 10] = ["SPY", STOCK, "AA", "BB", "CC", "DD", "EE", "FF", "GG", "HH"];
pub const DELAY: u64 = 394 * MS;
pub const HOLD: u64 = 120 * SECOND;
pub const OFFER: Quote = Quote {
    bid: 24_990_000,
    ask: 25 * USD,
    bid_size: 5000,
    ask_size: 4000,
};
pub const SPY: Quote = Quote {
    bid: 299_990_000,
    ask: 300_010_000,
    bid_size: 1000,
    ask_size: 1000,
};

pub fn at(ns: u64) -> String {
    DateTime::from_timestamp_nanos(ns as i64).to_rfc3339_opts(SecondsFormat::Nanos, true)
}

fn tape(name: &str) -> &'static str {
    if name == "SPY" { "B" } else { "C" }
}

pub fn status(name: &str, code: &str, ns: u64) -> Value {
    let message = match code {
        "3" => "Resume",
        "T" => "Trading Resumption",
        "Q" => "Quotation Resumption",
        "C" => "No Market Imbalance",
        _ => "Trading Halt",
    };
    json!({"T":"s","S":name,"z":tape(name),"t":at(ns),"sc":code,"sm":message,"rc":"","rm":""})
}

pub fn quote(name: &str, ns: u64, q: Quote) -> Value {
    json!({"T":"q","S":name,"z":tape(name),"t":at(ns),"bx":"V","ax":"V",
        "bp":q.bid as f64 / USD as f64,"ap":q.ask as f64 / USD as f64,
        "bs":q.bid_size,"as":q.ask_size,"c":["R"]})
}

pub fn trade(name: &str, ns: u64, price: i64, size: u32) -> Value {
    json!({"T":"t","S":name,"z":tape(name),"t":at(ns),"i":ns,"p":price as f64 / USD as f64,
        "s":size,"x":"V","c":[if name=="SPY" {" "} else {"@"}]})
}

pub fn bytes(lines: &[Value]) -> Vec<u8> {
    let mut buf = Vec::new();
    for line in lines {
        serde_json::to_writer(&mut buf, line).unwrap();
        buf.push(b'\n');
    }
    buf
}

pub fn digest(input: &[u8]) -> String {
    format!("{:x}", Sha256::digest(input))
}

pub struct Fixture {
    pub lines: Vec<Value>,
}

impl Fixture {
    pub fn new() -> Self {
        // One-share test lots allow the risk cases to exercise single-share depth changes.
        Self {
            lines: vec![
                json!({"format":"aranzal-iex-1","feed":"iex","date":DATE,"close_hour":16,
                "symbols":SYMBOLS,"lot_sizes":vec![1; SYMBOLS.len()],
                "channels":["quotes","trades","statuses","lulds","corrections","cancelErrors"],"frames":0}),
            ],
        }
    }

    pub fn frame(&mut self, ns: u64, events: Vec<Value>) {
        let seq = self.lines.len();
        self.lines
            .push(json!({"seq":seq,"received_ns":ns,"frame":events}));
        self.lines[0]["frames"] = json!(seq);
    }

    pub fn bytes(&self) -> Vec<u8> {
        bytes(&self.lines)
    }

    /// Keep SPY, the stock and eight peers continuously quoted for five minutes.
    pub fn warm(t: u64) -> Self {
        let mut fixture = Self::new();
        let start = t - 300 * SECOND;
        // Supply a complete 250 ms anchor even when the decision falls between buckets.
        let first = start - start % (250 * MS);
        fixture.frame(
            first - MS,
            SYMBOLS
                .iter()
                .map(|s| status(s, if *s == "SPY" { "3" } else { "T" }, first - MS))
                .collect(),
        );
        for i in 0..600 {
            let ts = if i == 0 { first } else { start + i * 500 * MS };
            fixture.frame(
                ts,
                SYMBOLS
                    .iter()
                    .map(|s| quote(s, ts, if *s == "SPY" { SPY } else { OFFER }))
                    .collect(),
            );
        }
        fixture
    }

    pub fn signal(&mut self, t: u64) {
        self.frame(
            t,
            vec![
                trade(STOCK, t - 2, OFFER.ask, 25),
                trade(STOCK, t - 1, OFFER.ask, 25),
                quote("SPY", t, SPY),
                quote(
                    STOCK,
                    t,
                    Quote {
                        bid_size: 6000,
                        ..OFFER
                    },
                ),
            ],
        );
    }

    pub fn simulate(mut self, end_exclusive: u64, report_ns: u64) -> (Value, Vec<Value>) {
        // The last administrative message advances pending timers without adding a quote.
        let last = end_exclusive - 1;
        self.frame(last, vec![status("SPY", "C", last)]);
        let input = self.bytes();
        let capture = Capture::new(input.as_slice(), &digest(&input)).unwrap();
        let gate = Gate::load("rules", &[], capture.session(), HOLD / SECOND).unwrap();
        let params = Experiment {
            capital: 100_000 * USD,
            delay_ns: DELAY,
            report_ns,
            stress: false,
        };
        let mut out = Vec::new();
        let summary = replay(capture, &mut out, params, gate, Arm::All).unwrap();
        let receipts = serde_json::Deserializer::from_slice(&out)
            .into_iter()
            .collect::<serde_json::Result<_>>()
            .unwrap();
        (summary, receipts)
    }
}

impl Default for Fixture {
    fn default() -> Self {
        Self::new()
    }
}
