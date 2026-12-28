//! Decode recorded, decompressed Alpaca IEX JSON data frames in wire order.
//! One decoder per recording session. The engine owns trading state and book
//! validity. Neither quotes nor price bands grant trading authority.

use crate::{Event, Kind, Quote, SECOND, USD};
use chrono::DateTime;
use serde::{
    Deserialize, Deserializer,
    de::{self, SeqAccess, Visitor},
};
use serde_json::value::RawValue;
use std::{collections::HashMap, fmt};

// 2025-11-03 midnight New York. The dated change supersedes older feed examples.
// https://docs.alpaca.markets/us/changelog/marketdata-bid-and-ask-size-display-change
const SHARES_FROM: u64 = 1_762_146_000 * SECOND;
// The book retains an unusable interval until replacement, even across Trading.
// A generic Gap would forget it on the next resumption.
const BLOCKED_BANDS: Kind = Kind::Bands { lower: 0, upper: 0 };

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecodeError {
    Roster,
    Frame,
    UnknownSymbol,
    Tape,
    Clock,
    Stopped,
}
impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "IEX decode error ({self:?})")
    }
}
impl std::error::Error for DecodeError {}

// Initial availability of bands is not attested by a subscription. Once a
// suspension or an uncertain update is observed, only a fresh band can clear it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Bands {
    Unseen,
    Active(u64),
    Blocked,
}

struct Instrument {
    bands: Bands,
    id: usize,
    lot: Option<u32>,
    tape: Option<char>,
    last_ts: u64,
}

pub struct Decoder {
    symbols: HashMap<String, Instrument>,
    events: Vec<Event>,
    last_received: u64,
    failed: Option<DecodeError>,
}

impl Decoder {
    /// Index zero must be SPY. Supply shares per reported lot from point-in-time
    /// reference data, or None to exclude that symbol's pre-cutover quotes.
    pub fn new(symbols: &[String], lot_sizes: &[Option<u32>]) -> Result<Self, DecodeError> {
        if symbols.first().map(String::as_str) != Some("SPY") || symbols.len() != lot_sizes.len() {
            return Err(DecodeError::Roster);
        }
        let mut index = HashMap::with_capacity(symbols.len());
        for (id, (s, &lot)) in symbols.iter().zip(lot_sizes).enumerate() {
            if lot == Some(0)
                || !(1..=10).contains(&s.len())
                || !s.as_bytes()[0].is_ascii_uppercase()
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b".-".contains(&b))
                || s.ends_with(['.', '-'])
                || s.matches(['.', '-']).count() > 1
                || index
                    .insert(
                        s.clone(),
                        Instrument {
                            id,
                            bands: Bands::Unseen,
                            lot,
                            tape: None,
                            last_ts: 0,
                        },
                    )
                    .is_some()
            {
                return Err(DecodeError::Roster);
            }
        }
        Ok(Self {
            symbols: index,
            events: Vec::with_capacity(16),
            last_received: 0,
            failed: None,
        })
    }

    /// One event per record. A structural error returns no prefix and stops this
    /// decoder. Discard the corresponding engine session on any error.
    pub fn decode_frame(&mut self, input: &[u8], received: u64) -> Result<&[Event], DecodeError> {
        if self.failed.is_some() {
            return Err(DecodeError::Stopped);
        }
        self.events.clear();
        self.failed = Some(DecodeError::Frame);
        if received == 0 || received < self.last_received {
            return Err(DecodeError::Clock);
        }
        self.last_received = received;
        let mut de = serde_json::Deserializer::from_slice(input);
        if de.deserialize_seq(&mut *self).is_err() || de.end().is_err() || self.events.is_empty() {
            return Err(self.failed.unwrap_or(DecodeError::Frame));
        }
        self.failed = None;
        Ok(&self.events)
    }

    fn push(&mut self, wire: Wire<'_>) -> Result<(), DecodeError> {
        let sym = self
            .symbols
            .get_mut(wire.symbol)
            .ok_or(DecodeError::UnknownSymbol)?;
        let ts = timestamp(wire.t).ok_or(DecodeError::Clock)?;
        if ts > self.last_received {
            return Err(DecodeError::Clock);
        }
        if !matches!(wire.z, 'A' | 'B' | 'C') || *sym.tape.get_or_insert(wire.z) != wire.z {
            return Err(DecodeError::Tape);
        }
        let mut kind = wire.kind(if ts < SHARES_FROM { sym.lot } else { Some(1) })?;
        // Never retime late messages. They may revoke, but cannot restore,
        // trading authority or a limit band after a newer observation.
        if ts < sym.last_ts || self.last_received - ts > SECOND {
            kind = match kind {
                Kind::Trading => Kind::Gap,
                Kind::Bands { .. } => BLOCKED_BANDS,
                Kind::Quote(_) => Kind::InvalidQuote,
                Kind::Trade { .. } => Kind::ExcludedTrade,
                other => other,
            };
        }
        // A book gap drops the previous interval. Never weaken a known bound by
        // forgetting it on a correction, cancel, stale grant or unknown status.
        match kind {
            Kind::Bands { lower: 0, .. } => sym.bands = Bands::Blocked,
            Kind::Bands { .. } => sym.bands = Bands::Active(ts),
            Kind::Gap | Kind::Halt
                if wire.tag == 'l'
                    || matches!(wire.sc, Some("P" | "F"))
                    || matches!(wire.rc, Some("M" | "LUDP" | "LUDS")) =>
            {
                sym.bands = Bands::Blocked
            }
            // Older control records cannot erase a newer interval in Book.
            Kind::Gap if matches!(sym.bands, Bands::Active(at) if ts >= at) => {
                sym.bands = Bands::Blocked
            }
            Kind::Quote(_) if sym.bands == Bands::Blocked => kind = Kind::InvalidQuote,
            _ => {}
        }
        sym.last_ts = sym.last_ts.max(ts);
        self.events.push(Event {
            ts,
            received: self.last_received,
            symbol: sym.id,
            kind,
        });
        Ok(())
    }
}

impl<'de> Visitor<'de> for &mut Decoder {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a IEX data array")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut rows: A) -> Result<(), A::Error> {
        while let Some(Record(row)) = rows.next_element()? {
            self.push(row).map_err(|err| {
                self.failed = Some(err);
                de::Error::custom("invalid record")
            })?;
        }
        Ok(())
    }
}

fn timestamp(raw: &str) -> Option<u64> {
    if raw.as_bytes().get(10) != Some(&b'T')
        || raw
            .split_once('.')
            .is_some_and(|(_, p)| p.bytes().take_while(u8::is_ascii_digit).count() > 9)
    {
        return None;
    }
    let t = DateTime::parse_from_rfc3339(raw).ok()?;
    if t.timestamp_subsec_nanos() >= 1_000_000_000 {
        return None;
    }
    u64::try_from(t.timestamp_nanos_opt()?)
        .ok()
        .filter(|&x| x > 0)
}

// Read the decimal token directly. Never round a sub-micro price across a limit.
fn price(token: Option<&RawValue>) -> Option<i64> {
    let s = token?.get();
    let (whole, frac) = s.split_once('.').unwrap_or((s, ""));
    let frac = frac.trim_end_matches('0');
    if frac.len() > 6 || !whole.as_bytes().first()?.is_ascii_digit() {
        return None;
    }
    let mut micros = whole.parse::<i64>().ok()?.checked_mul(USD)?;
    if !frac.is_empty() {
        let units = frac.parse::<i64>().ok()?;
        micros = micros.checked_add(units * 10i64.pow(6 - frac.len() as u32))?;
    }
    (1..=10_000_000 * USD).contains(&micros).then_some(micros)
}

// Force map decoding. A derived struct alone would accept positional arrays.
struct Record<'a>(Wire<'a>);
impl<'de> Deserialize<'de> for Record<'de> {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Object;
        impl<'de> Visitor<'de> for Object {
            type Value = Record<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a IEX object")
            }
            fn visit_map<M: de::MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                Wire::deserialize(de::value::MapAccessDeserializer::new(map)).map(Record)
            }
        }
        de.deserialize_map(Object)
    }
}

#[derive(Deserialize)]
struct Wire<'a> {
    #[serde(rename = "T")]
    tag: char,
    #[serde(rename = "S")]
    symbol: &'a str,
    t: &'a str,
    z: char,
    bp: Option<&'a RawValue>,
    ap: Option<&'a RawValue>,
    bs: Option<u32>,
    #[serde(rename = "as")]
    ask: Option<u32>,
    bx: Option<char>,
    ax: Option<char>,
    c: Option<&'a RawValue>,
    i: Option<&'a RawValue>,
    x: Option<char>,
    p: Option<&'a RawValue>,
    s: Option<u32>,
    sc: Option<&'a str>,
    sm: Option<&'a str>,
    rc: Option<&'a str>,
    rm: Option<&'a str>,
    d: Option<&'a RawValue>,
    u: Option<&'a RawValue>,
    #[serde(flatten)]
    other: HashMap<&'a str, de::IgnoredAny>,
}

impl Wire<'_> {
    fn kind(&self, lot: Option<u32>) -> Result<Kind, DecodeError> {
        // Cancel/error and correction payloads never create new executions.
        if matches!(self.tag, 'c' | 'x') {
            // Revisions are a hard reset. Never allow unexpected fields, in
            // particular an authentication/control object, into a capture.
            if self.other.keys().any(|&key| match self.tag {
                'c' => !matches!(key, "oi" | "op" | "os" | "oc" | "ci" | "cp" | "cs" | "cc"),
                _ => key != "a",
            }) {
                return Err(DecodeError::Frame);
            }
            return Ok(Kind::Gap);
        }
        if !self.other.is_empty()
            || self.tag != 'q'
                && (self.bp.is_some()
                    || self.ap.is_some()
                    || self.bs.is_some()
                    || self.ask.is_some()
                    || self.bx.is_some()
                    || self.ax.is_some())
            || self.tag != 't' && (self.x.is_some() || self.s.is_some() || self.p.is_some())
            || self.tag != 's'
                && (self.sc.is_some()
                    || self.sm.is_some()
                    || self.rc.is_some()
                    || self.rm.is_some())
            || self.tag != 'l' && (self.d.is_some() || self.u.is_some())
            || self.c.is_some() && !matches!(self.tag, 'q' | 't')
            || self.i.is_some() && !matches!(self.tag, 't' | 'l')
        {
            return Err(DecodeError::Frame);
        }
        Ok(match self.tag {
            'q' => self.quote(lot).map_or(Kind::InvalidQuote, Kind::Quote),
            't' => self.trade().unwrap_or(Kind::ExcludedTrade),
            // A standalone CTA short-sale or imbalance notice has no effect
            // on the long-only book. It advances time and cannot grant trading.
            's' if matches!(self.z, 'A' | 'B')
                && self.blank_reason()
                && matches!(
                    (self.sc, self.sm),
                    (Some("E"), Some("Short Sale Restriction"))
                        | (Some("7"), Some("Market Imbalance Buy"))
                        | (Some("8"), Some("Market Imbalance Sell"))
                        | (Some("9"), Some("Market On Close Imbalance Buy"))
                        | (Some("A"), Some("Market On Close Imbalance Sell"))
                        | (Some("C"), Some("No Market Imbalance"))
                        | (Some("D"), Some("No Market On Close Imbalance"))
                ) =>
            {
                Kind::Timer
            }
            's' => match (self.z, self.sc, self.sm) {
                ('A' | 'B', Some("3"), Some("Resume"))
                | ('C', Some("T"), Some("Trading Resumption"))
                    if self.blank_reason() =>
                {
                    Kind::Trading
                }
                ('A' | 'B', Some("2" | "F"), _) | ('C', Some("H" | "Q" | "P"), _) => Kind::Halt,
                _ => Kind::Gap,
            },
            'l' => match (
                self.i
                    .and_then(|v| serde_json::from_str::<char>(v.get()).ok()),
                price(self.d),
                price(self.u),
            ) {
                // C/E are restatement/reopening on UTP. Those letters are
                // ambiguous on CTA and cannot authorize a new band.
                (Some('C' | 'E'), _, _) if self.z != 'C' => Kind::Gap,
                // Outside regular band hours, a static band or its removal
                // cannot authorize regular trading or cancel a trading status.
                (Some('F' | 'G' | 'H'), _, _) if self.z == 'C' => BLOCKED_BANDS,
                (Some('D'), _, _) => Kind::Halt,
                (Some('A' | 'B' | 'C' | 'E'), Some(lower), Some(upper)) if lower < upper => {
                    Kind::Bands { lower, upper }
                }
                (Some('A' | 'B' | 'C' | 'E'), _, _) => BLOCKED_BANDS,
                _ => Kind::Gap,
            },
            _ => return Err(DecodeError::Frame),
        })
    }
    fn blank_reason(&self) -> bool {
        self.rc.is_some_and(|c| c.trim().is_empty()) && self.rm.is_some_and(|m| m.trim().is_empty())
    }
    fn quote(&self, lot: Option<u32>) -> Option<Quote> {
        if self.bx? != 'V'
            || self.ax? != 'V'
            || serde_json::from_str::<[char; 1]>(self.c?.get()).ok()? != ['R']
        {
            return None;
        }
        let q = Quote {
            bid: price(self.bp)?,
            ask: price(self.ap)?,
            bid_size: self.bs?.checked_mul(lot?)?,
            ask_size: self.ask?.checked_mul(lot?)?,
        };
        q.valid().then_some(q)
    }
    fn trade(&self) -> Option<Kind> {
        if self.x? != 'V' {
            return None;
        }
        self.i?.get().parse::<u64>().ok()?;
        let regular = if self.z == 'C' { '@' } else { ' ' };
        let codes = self.c?.get();
        // Keep plain regular sales and regular intermarket sweeps only.
        if codes.contains(',') {
            if serde_json::from_str::<[char; 2]>(codes).ok()? != [regular, 'F'] {
                return None;
            }
        } else if serde_json::from_str::<[char; 1]>(codes).ok()? != [regular] {
            return None;
        }
        Some(Kind::Trade {
            price: price(self.p)?,
            size: self.s.filter(|&s| s > 0)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const OPEN: u64 = 1_762_180_200_123_456_789;
    const T: &str = "2025-11-03T14:30:00.123456789Z";

    fn decoder(lot: Option<u32>) -> Decoder {
        Decoder::new(&["SPY".into(), "XYZ".into()], &[None, lot]).unwrap()
    }
    fn quote() -> Value {
        json!({"T":"q","S":"XYZ","z":"C","t":T,"bx":"V","ax":"V","bp":90.123456,"ap":90.13,"bs":5,"as":20,"c":["R"]})
    }
    fn trade() -> Value {
        json!({"T":"t","S":"XYZ","z":"C","t":T,"x":"V","p":90.1289,"s":11,"i":5,"c":["@"]})
    }
    fn one(msg: Value, lot: Option<u32>) -> Kind {
        let at = timestamp(msg["t"].as_str().unwrap()).unwrap();
        decoder(lot)
            .decode_frame(json!([msg]).to_string().as_bytes(), at + 10)
            .unwrap()[0]
            .kind
    }
    #[test]
    fn nanoseconds_receipt_and_roster() {
        let mut d = decoder(None);
        let mut spy = quote();
        spy["S"] = json!("SPY");
        spy["z"] = json!("B");
        spy["t"] = json!("2025-11-03T09:30:00.123456788-05:00");
        let input = json!([spy, quote()]).to_string();
        let events = d.decode_frame(input.as_bytes(), OPEN + 7).unwrap();
        assert_eq!(events[0].symbol, 0);
        assert_eq!(events[0].ts, OPEN - 1);
        assert_eq!(
            events[1],
            Event {
                ts: OPEN,
                received: OPEN + 7,
                symbol: 1,
                kind: Kind::Quote(Quote {
                    bid: 90_123_456,
                    ask: 90_130_000,
                    bid_size: 5,
                    ask_size: 20
                })
            }
        );
        assert_eq!(
            d.decode_frame(input.as_bytes(), OPEN + 6),
            Err(DecodeError::Clock)
        );
        assert_eq!(
            timestamp("2023-04-06T13:34:45.565004401Z"),
            Some(1_680_788_085_565_004_401)
        );
        assert!(timestamp("2025-11-03T14:30:00.1234567890Z").is_none());
        assert!(timestamp("2025-11-03T14:30:60Z").is_none());
        for (s, lots) in [
            (vec!["XYZ".into()], vec![None]),
            (vec!["SPY".into()], vec![]),
            (vec!["SPY".into(), "SPY".into()], vec![None, None]),
            (vec!["SPY".into()], vec![Some(0)]),
        ] {
            assert!(matches!(Decoder::new(&s, &lots), Err(DecodeError::Roster)));
        }
    }
    #[test]
    fn conversion_uses_venue_time_and_only_quote_sizes() {
        let mut q = quote();
        q["t"] = json!("2025-11-03T04:59:59.999999999Z");
        assert_eq!(one(q.clone(), None), Kind::InvalidQuote);
        assert_eq!(one(q.clone(), Some(u32::MAX)), Kind::InvalidQuote);
        let Kind::Quote(before) = one(q.clone(), Some(40)) else {
            panic!()
        };
        assert_eq!((before.bid_size, before.ask_size), (200, 800));
        q["t"] = json!("2025-11-03T05:00:00Z");
        let Kind::Quote(after) = one(q, Some(40)) else {
            panic!()
        };
        assert_eq!((after.bid_size, after.ask_size), (5, 20));
        let mut t = trade();
        t["t"] = json!("2021-02-22T15:51:44.208Z");
        assert_eq!(
            one(t, Some(40)),
            Kind::Trade {
                price: 90_128_900,
                size: 11
            }
        );
    }
    #[test]
    fn unusable_quote_replaces_previous_book() {
        for (key, value) in [
            ("c", json!(["B"])),
            ("c", json!(["N"])),
            ("c", json!(["R", "X"])),
            ("c", json!([])),
            ("ax", json!(" ")),
            ("bx", json!("Q")),
            ("ax", json!("P")),
            ("as", json!(0)),
            ("bp", json!(90.130001)),
            ("bp", json!(90.1234567)),
            ("ap", json!(0)),
            ("bs", Value::Null),
        ] {
            let mut q = quote();
            q[key] = value;
            assert_eq!(one(q, None), Kind::InvalidQuote);
        }
    }
    #[test]
    fn status_and_limit_bands_never_turn_a_quote_resume_into_trading() {
        let s = |sc: &str, sm: &str, rc: &str| json!({"T":"s","S":"XYZ","z":"C","t":T,"sc":sc,"sm":sm,"rc":rc,"rm":""});
        let b = |i: &str| json!({"T":"l","S":"XYZ","z":"C","t":T,"i":i,"u":98.1,"d":86.5});
        let raw = json!([
            s("P", "Volatility Trading Pause", "LUDP"),
            b("D"),
            s("Q", "Quotation Resumption", ""),
            b("E"),
            quote(),
            s("T", "Trading Resumption", ""),
            quote(),
            s("T", "Trading Resumption", "T1"),
            s("T", "Trading Halt", ""),
            b("?")
        ])
        .to_string();
        let mut d = decoder(None);
        let result = d.decode_frame(raw.as_bytes(), OPEN).unwrap();
        assert_eq!(result.len(), 10);
        let kinds: Vec<_> = result.iter().map(|e| e.kind).collect();
        assert!(matches!(
            kinds.as_slice(),
            [
                Kind::Halt,
                Kind::Halt,
                Kind::Halt,
                Kind::Bands {
                    lower: 86_500_000,
                    upper: 98_100_000
                },
                Kind::Quote(_),
                Kind::Trading,
                Kind::Quote(_),
                Kind::Gap,
                Kind::Gap,
                Kind::Gap
            ]
        ));
        let mut cta = s("3", "Resume", "");
        cta["z"] = json!("A");
        assert_eq!(one(cta, None), Kind::Trading);
        assert_eq!(one(s("3", "Resume", ""), None), Kind::Gap);
        let mut bad = b("B");
        bad["d"] = json!(98.1);
        assert_eq!(one(bad, None), BLOCKED_BANDS);
    }
    #[test]
    fn preserve_prints_exclusions_and_later_corrections() {
        let mut t = trade();
        for c in [
            json!(["@", "I"]),
            json!(["@", "L"]),
            json!(["@", "U"]),
            json!([" "]),
            json!(["?"]),
            json!([]),
        ] {
            t["c"] = c;
            assert_eq!(one(t.clone(), None), Kind::ExcludedTrade);
        }
        let mut alien = trade();
        alien["x"] = json!("Q");
        assert_eq!(one(alien, None), Kind::ExcludedTrade);
        t["z"] = json!("B");
        t["c"] = json!([" ", "F"]);
        assert!(matches!(one(t, None), Kind::Trade { .. }));
        let raw=json!([trade(),
            {"T":"c","S":"XYZ","t":T,"z":"C","x":"V","oi":5,"op":90.1289,"os":11,"oc":["@"],"ci":6,"cp":90.13,"cs":22,"cc":["@"]},
            {"T":"x","S":"XYZ","t":T,"z":"C","x":"V","i":6,"p":90.13,"s":22,"a":"C"}]).to_string();
        let mut d = decoder(None);
        let rows = d.decode_frame(raw.as_bytes(), OPEN + 100).unwrap();
        assert!(matches!(
            rows,
            [
                Event {
                    kind: Kind::Trade { size: 11, .. },
                    ..
                },
                Event {
                    kind: Kind::Gap,
                    ..
                },
                Event {
                    kind: Kind::Gap,
                    ..
                }
            ]
        ));
    }
    #[test]
    fn no_partial_batch_or_continuation_when_identity_or_framing_fails() {
        for bad in [
            "[]",
            "{}",
            "[[1,2]]",
            r#"[{"T":"error","msg":"not relayed"}]"#,
            r#"[{"T":"s","S":"XYZ","z":"C","t":"2025-11-03T14:30:00Z","T":"q"}]"#,
            r#"[{"T":1,"S":"XYZ","z":"C","t":"2025-11-03T14:30:00Z"}]"#,
        ] {
            assert_eq!(
                decoder(None).decode_frame(bad.as_bytes(), OPEN),
                Err(DecodeError::Frame)
            );
        }
        let raw = json!([quote()]).to_string();
        assert_eq!(
            decoder(None).decode_frame(raw.as_bytes(), OPEN - 1),
            Err(DecodeError::Clock)
        );
        for (name, val, err) in [
            ("S", json!("UNKNOWN"), DecodeError::UnknownSymbol),
            ("z", json!("A"), DecodeError::Tape),
            ("t", json!("invalid"), DecodeError::Clock),
            ("T", json!("?"), DecodeError::Frame),
        ] {
            let mut q = quote();
            q[name] = val;
            let mut d = decoder(None);
            let bad = json!([quote(), q]).to_string();
            assert_eq!(d.decode_frame(bad.as_bytes(), OPEN), Err(err));
            assert_eq!(
                d.decode_frame(raw.as_bytes(), OPEN),
                Err(DecodeError::Stopped)
            );
        }
    }

    #[test]
    fn book_requires_fresh_status_then_quote_after_each_revocation() {
        use crate::features::Book;
        let mut d = decoder(None);
        let mut b = Book::default();
        let status = |code: &str| json!({"T":"s","S":"XYZ","z":"C","t":T,"sc":code,"sm":"Trading Resumption","rc":"","rm":""});
        let band = |i: &str, u: f64| json!({"T":"l","S":"XYZ","z":"C","t":T,"i":i,"u":u,"d":80});
        let mut nonfirm = quote();
        nonfirm["c"] = json!(["A"]);
        let mut old = status("T");
        old["t"] = json!("2025-11-03T14:30:00.123456788Z");
        for (row, usable) in [
            (quote(), false),
            (status("T"), false),
            (quote(), true),
            (status("P"), false),
            (status("Q"), false),
            (quote(), false),
            (band("E", 100.), false),
            (quote(), false),
            (old, false),
            (quote(), false),
            (status("T"), false),
            (quote(), true),
            (nonfirm, false),
            (quote(), true),
            (band("B", 89.), false),
            (quote(), false),
            (band("B", 97.), false),
            (quote(), true),
            (band("B", 79.), false),
            (status("T"), false),
            (quote(), false),
            (band("E", 97.), false),
            (quote(), true),
            (band("D", 97.), false),
            (quote(), false),
        ] {
            let event = d
                .decode_frame(json!([row]).to_string().as_bytes(), OPEN + 25)
                .unwrap()[0];
            b.update(event);
            assert_eq!(b.quote(OPEN + 25).is_some(), usable);
        }
        let stale = d
            .decode_frame(
                json!([status("T")]).to_string().as_bytes(),
                OPEN + SECOND + 1,
            )
            .unwrap();
        assert_eq!(stale[0].kind, Kind::Gap);
        let mut mislabeled = trade();
        mislabeled["a"] = json!("C");
        assert_eq!(
            decoder(None).decode_frame(json!([mislabeled]).to_string().as_bytes(), OPEN),
            Err(DecodeError::Frame)
        );
    }

    #[test]
    fn delayed_updates_cannot_reopen_a_book_or_rewrite_flow() {
        let late = json!([quote(), trade(),
            {"T":"l","S":"XYZ","z":"C","t":T,"i":"B","u":100,"d":80},
            {"T":"s","S":"XYZ","z":"C","t":T,"sc":"P","sm":"Volatility Trading Pause","rc":"LUDP","rm":""}]).to_string();
        let mut d = decoder(None);
        let events = d.decode_frame(late.as_bytes(), OPEN + SECOND + 1).unwrap();
        assert_eq!(events.len(), 4);
        for (e, k) in events.iter().zip([
            Kind::InvalidQuote,
            Kind::ExcludedTrade,
            BLOCKED_BANDS,
            Kind::Halt,
        ]) {
            assert_eq!(e.ts, OPEN);
            assert_eq!(e.received, OPEN + SECOND + 1);
            assert_eq!(e.kind, k);
        }
    }
}
