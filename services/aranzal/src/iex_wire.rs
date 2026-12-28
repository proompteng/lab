//! One segment of the private IEX relay. Check the actual upstream
//! subscription before accepting its ordered, roster-filtered deliveries.
//! A gap or disconnect invalidates the segment.
use crate::{Event, SECOND, alpaca::Decoder, session::Session};
use serde::Deserialize;
use std::{fmt, io::Write};

pub const IEX_RELAY_URL: &str = "ws://torghut-ws.bayn.svc.cluster.local:8098/iex";
const MAX_LINE: usize = 2 << 20;
const FIXED: usize = b"{\"seq\":,\"received_ns\":,\"frame\":}\n".len();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireError {
    Source,
    Roster,
    Clock,
    Subscription,
    Frame,
    Recorder,
    Stopped,
}
impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "IEX wire: {self:?}")
    }
}
impl std::error::Error for WireError {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Ack<'a> {
    #[serde(rename = "T", borrow)]
    tag: &'a str,
    quotes: Vec<&'a str>,
    trades: Vec<&'a str>,
    statuses: Vec<&'a str>,
    lulds: Vec<&'a str>,
    corrections: Vec<&'a str>,
    cancel_errors: Vec<&'a str>,
    #[serde(default, rename = "bars")]
    bars: Vec<&'a str>,
    #[serde(default, rename = "dailyBars")]
    _daily: [(); 0],
    #[serde(default, rename = "updatedBars")]
    _updated: [(); 0],
    #[serde(default, rename = "imbalances")]
    _imbalances: [(); 0],
}
/// Accept the primary IEX bar coverage while requiring the full observer
/// roster on each of its six channels. No wildcard, duplicate or over-limit ACK.
pub fn subscribed(bytes: &[u8], symbols: &[String]) -> bool {
    if bytes.len() > MAX_LINE || !(10..=64).contains(&symbols.len()) || symbols[0] != "SPY" {
        return false;
    }
    // A derived struct would also accept a positional array.
    if !bytes
        .iter()
        .copied()
        .filter(|c| !c.is_ascii_whitespace())
        .take(2)
        .eq(*b"[{")
    {
        return false;
    }
    let Ok([a]) = serde_json::from_slice::<[Ack; 1]>(bytes) else {
        return false;
    };
    let mut expected: Vec<_> = symbols.iter().map(String::as_str).collect();
    expected.sort_unstable();
    let channels = [
        a.quotes,
        a.trades,
        a.statuses,
        a.lulds,
        a.corrections,
        a.cancel_errors,
    ];
    let mut union = std::collections::BTreeSet::new();
    if a.tag != "subscription"
        || expected.contains(&"*")
        || expected.windows(2).any(|w| w[0] == w[1])
    {
        return false;
    }
    for names in channels.iter().chain(std::iter::once(&a.bars)) {
        let unique: std::collections::BTreeSet<_> = names.iter().copied().collect();
        if unique.len() != names.len()
            || names.iter().any(|s| {
                s.is_empty()
                    || s.len() > 16
                    || !s.bytes().all(|c| c.is_ascii_uppercase() || c == b'.')
            })
        {
            return false;
        }
        union.extend(unique);
    }
    union.len() <= 30
        && channels
            .iter()
            .all(|v| expected.iter().all(|s| v.contains(s)))
}

pub(crate) const PRIMARY_QUOTES: [&str; 6] = ["AAPL", "AMZN", "GOOGL", "META", "MSFT", "NVDA"];
const PRIMARY_BARS: [&str; 22] = [
    "AAPL", "AMD", "AMZN", "AVGO", "COHR", "CRDO", "GOOGL", "INTC", "IWM", "LITE", "META", "MRVL",
    "MSFT", "MU", "NFLX", "NVDA", "QQQ", "SMH", "SNDK", "SPY", "TSLA", "WDC",
];

/// The shared upstream subscription. TSLA and all bars are absent from the relay payload.
pub fn primary_only(raw: &[u8]) -> bool {
    if raw.len() > MAX_LINE
        || !raw
            .iter()
            .copied()
            .filter(|c| !c.is_ascii_whitespace())
            .take(2)
            .eq(*b"[{")
    {
        return false;
    }
    let Ok([mut ack]) = serde_json::from_slice::<[Ack; 1]>(raw) else {
        return false;
    };
    ack.quotes.sort_unstable();
    ack.bars.sort_unstable();
    ack.tag == "subscription"
        && ack.quotes.strip_suffix(&["TSLA"]) == Some(PRIMARY_QUOTES.as_slice())
        && ack.trades == ["NVDA"]
        && ack.corrections == ["NVDA"]
        && ack.cancel_errors == ["NVDA"]
        && ack.statuses.is_empty()
        && ack.lulds.is_empty()
        && ack.bars == PRIMARY_BARS
}

// Check the original tag. Both a correction and an unknown status can decode to Gap.
#[derive(Deserialize)]
struct Route<'a> {
    #[serde(rename = "T")]
    channel: char,
    #[serde(rename = "S")]
    symbol: &'a str,
}
fn primary_data(raw: &[u8]) -> bool {
    serde_json::from_slice::<Vec<Route<'_>>>(raw).is_ok_and(|rows| {
        rows.iter().all(|r| match r.channel {
            'q' => PRIMARY_QUOTES.contains(&r.symbol),
            't' | 'c' | 'x' => r.symbol == "NVDA",
            _ => false,
        })
    })
}

enum Phase {
    Ack,
    Data,
    Stopped,
}
#[derive(PartialEq, Eq)]
pub(crate) struct Source {
    pub connection: u64,
    pub primary: bool,
    session: Session,
    symbols: Vec<String>,
    lots: Vec<Option<u32>>,
}
impl Source {
    pub fn new(
        connection: u64,
        session: Session,
        symbols: &[String],
        lots: &[Option<u32>],
    ) -> Self {
        Self {
            connection,
            primary: false,
            session,
            symbols: symbols.to_vec(),
            lots: lots.to_vec(),
        }
    }
}
pub struct IexWire {
    source: Source,
    midnight: u64,
    decoder: Decoder,
    phase: Phase,
    last: u64,
    seq: u64,
}
impl IexWire {
    pub fn new(
        endpoint: &str,
        connection_id: u64,
        session: Session,
        symbols: &[String],
        lot_sizes: &[Option<u32>],
    ) -> Result<Self, WireError> {
        if endpoint != IEX_RELAY_URL {
            return Err(WireError::Source);
        }
        if !(10..=64).contains(&symbols.len()) {
            return Err(WireError::Roster);
        }
        let midnight = session
            .open
            .checked_sub(34_200 * SECOND)
            .ok_or(WireError::Clock)?;
        if session.open >= session.close {
            return Err(WireError::Clock);
        }
        let decoder = Decoder::new(symbols, lot_sizes).map_err(|_| WireError::Roster)?;
        Ok(Self {
            source: Source::new(connection_id, session, symbols, lot_sizes),
            midnight,
            decoder,
            phase: Phase::Ack,
            last: 0,
            seq: 0,
        })
    }
    /// Call on any gap, disconnect, overflow or change in connection or session.
    pub fn disconnect(&mut self) {
        self.phase = Phase::Stopped;
    }
    /// One explicit diagnostic handshake on a fresh wire. A failed attempt is terminal.
    pub fn primary_ack(&mut self, connection: u64, at: u64, raw: &[u8]) -> Result<(), WireError> {
        if matches!(self.phase, Phase::Stopped) {
            return Err(WireError::Stopped);
        }
        if !matches!(self.phase, Phase::Ack) {
            self.disconnect();
            return Err(WireError::Subscription);
        }
        if self.source.symbols != crate::session::STREAM_SYMBOLS {
            self.disconnect();
            return Err(WireError::Roster);
        }
        self.source.primary = true;
        self.push(connection, at, raw).map(|_| ())
    }

    /// None is the sole successful subscription acknowledgement. No partial frame escapes.
    pub fn push<'a>(
        &'a mut self,
        connection_id: u64,
        received_ns: u64,
        bytes: &'a [u8],
    ) -> Result<Option<Frame<'a>>, WireError> {
        let phase = std::mem::replace(&mut self.phase, Phase::Stopped);
        if matches!(phase, Phase::Stopped) {
            return Err(WireError::Stopped);
        }
        if self.source.connection != connection_id {
            return Err(WireError::Source);
        }
        if received_ns < self.last
            || !(self.midnight..self.source.session.close).contains(&received_ns)
        {
            return Err(WireError::Clock);
        }
        self.last = received_ns;
        if bytes.len() > MAX_LINE {
            return Err(WireError::Frame);
        }
        if matches!(phase, Phase::Ack) {
            let verified = if self.source.primary {
                primary_only(bytes)
            } else {
                subscribed(bytes, &self.source.symbols)
            };
            if !verified {
                return Err(WireError::Subscription);
            }
            self.phase = Phase::Data;
            return Ok(None);
        }
        let seq = self.seq.checked_add(1).ok_or(WireError::Frame)?;
        let digits = |x: u64| x.checked_ilog10().unwrap_or(0) as usize + 1;
        let line_len = bytes.len() + FIXED + digits(seq) + digits(received_ns);
        if line_len > MAX_LINE || bytes.contains(&b'\n') {
            return Err(WireError::Frame);
        }
        if self.source.primary && !primary_data(bytes) {
            return Err(WireError::Frame);
        }
        let events = self
            .decoder
            .decode_frame(bytes, received_ns)
            .map_err(|_| WireError::Frame)?;
        if events.iter().any(|e| e.ts < self.midnight) {
            return Err(WireError::Clock);
        }
        self.seq = seq;
        self.phase = Phase::Data;
        Ok(Some(Frame {
            seq,
            received_ns,
            raw: bytes,
            source: &self.source,
            line_len,
            identity: (&self.seq, &self.last),
            events,
            phase: &mut self.phase,
        }))
    }
}

/// One borrowed data delivery. Keep the complete event slice together when scoring.
pub struct Frame<'a> {
    pub seq: u64,
    pub received_ns: u64,
    raw: &'a [u8],
    pub(crate) source: &'a Source,
    pub(crate) line_len: usize,
    identity: (&'a u64, &'a u64),
    pub events: &'a [Event],
    phase: &'a mut Phase,
}
impl Frame<'_> {
    pub fn raw(&self) -> &[u8] {
        self.raw
    }
    /// Optional JSONL body. Discard a partial recording on write or flush failure.
    pub fn write_line(self, out: &mut impl Write) -> Result<(), WireError> {
        self.write_to(out).map_err(|_| {
            *self.phase = Phase::Stopped;
            WireError::Recorder
        })
    }
    pub(crate) fn write_to(&self, out: &mut impl Write) -> std::io::Result<()> {
        if (*self.identity.0, *self.identity.1) != (self.seq, self.received_ns) {
            return Err(std::io::Error::other("IEX delivery metadata changed"));
        }
        write!(
            out,
            "{{\"seq\":{},\"received_ns\":{},\"frame\":",
            self.seq, self.received_ns
        )
        .and_then(|_| out.write_all(self.raw))
        .and_then(|_| out.write_all(b"}\n"))
    }
}

#[cfg(test)]
pub(crate) const PRIMARY_FIXTURE: &[u8] = br#"[{"trades":["NVDA"],"quotes":["AAPL","AMZN","GOOGL","META","MSFT","NVDA","TSLA"],"bars":["AAPL","AMD","AMZN","AVGO","COHR","CRDO","GOOGL","INTC","IWM","LITE","META","MRVL","MSFT","MU","NFLX","NVDA","QQQ","SMH","SNDK","SPY","TSLA","WDC"],"T":"subscription","statuses":[],"lulds":[],"corrections":["NVDA"],"cancelErrors":["NVDA"]}]"#;

#[cfg(test)]
mod tests {
    use crate::{
        Kind, SECOND,
        iex_wire::{IEX_RELAY_URL, IexWire, WireError},
        session::Session,
    };
    use serde_json::{Value, json};
    use std::io;
    const ID: u64 = 17;
    const OPEN: u64 = 1_762_180_200 * SECOND;
    const CLOSE: u64 = OPEN + 23_400 * SECOND;
    const RX: u64 = OPEN + 123_456_789;
    const Q: &str = r#"{"T":"q","S":"XYZ","z":"C","t":"2025-11-03T14:30:00.123456788Z","bx":"V","ax":"V","bp":90.123450,"ap":90.13,"bs":5,"as":20,"c":["R"]}"#;
    const DATA: &str = r#"[{"T":"s","S":"XYZ","z":"C","t":"2025-11-03T14:30:00.123456788Z","sc":"T","sm":"Trading Resumption","rc":"","rm":""}]"#;
    fn names() -> Vec<String> {
        [
            "SPY", "XYZ", "AAPL", "GOOG", "MSFT", "NVDA", "IBM", "AMD", "GE", "INTC",
        ]
        .map(String::from)
        .to_vec()
    }
    fn build(url: &str, symbols: &[String]) -> Result<IexWire, WireError> {
        IexWire::new(
            url,
            ID,
            Session {
                open: OPEN,
                close: CLOSE,
            },
            symbols,
            &vec![None; symbols.len()],
        )
    }
    fn ack() -> Value {
        let mut list = names();
        list.reverse();
        json!([{"T":"subscription","quotes":names(),"trades":list,"statuses":names(),"lulds":names(),"corrections":names(),"cancelErrors":names(),"bars":[],"dailyBars":[],"updatedBars":[]}])
    }
    fn ready() -> IexWire {
        let mut s = build(IEX_RELAY_URL, &names()).unwrap();
        assert!(
            s.push(ID, OPEN, ack().to_string().as_bytes())
                .unwrap()
                .is_none()
        );
        s
    }
    fn reject(mut w: IexWire, id: u64, t: u64, bytes: &[u8], expected: WireError) {
        assert_eq!(w.push(id, t, bytes).err(), Some(expected));
        assert_eq!(
            w.push(ID, RX, DATA.as_bytes()).err(),
            Some(WireError::Stopped)
        );
    }
    #[test]
    fn only_exact_iex_origin_and_canonical_roster() {
        for url in [
            "wss://stream.data.alpaca.markets/v2/sip",
            "wss://stream.data.alpaca.markets/v2/delayed_sip",
            "ws://stream.data.alpaca.markets/v2/iex",
            "wss://stream.data.alpaca.markets/v2/iex?other=1",
            "wss://stream.data.alpaca.markets.example/v2/iex",
        ] {
            assert_eq!(build(url, &names()).err(), Some(WireError::Source));
        }
        let mut n = names();
        n.swap(0, 1);
        assert_eq!(build(IEX_RELAY_URL, &n).err(), Some(WireError::Roster));
        n.swap(0, 1);
        n[9] = n[8].clone();
        assert_eq!(build(IEX_RELAY_URL, &n).err(), Some(WireError::Roster));
        assert_eq!(build(IEX_RELAY_URL, &n[..9]).err(), Some(WireError::Roster));
        n.truncate(1);
        n.extend((1..65).map(|i| format!("A{i}")));
        assert!(build(IEX_RELAY_URL, &n[..64]).is_ok());
        assert_eq!(build(IEX_RELAY_URL, &n).err(), Some(WireError::Roster));
    }
    #[test]
    fn shared_ack_requires_full_roster_without_accepting_wildcards_or_duplicates() {
        let roster = names();
        let mut union = ack();
        union[0]["bars"] = json!(["SPY", "IWM", "TSLA"]);
        union[0]["quotes"]
            .as_array_mut()
            .unwrap()
            .push(json!("TSLA"));
        assert!(super::subscribed(union.to_string().as_bytes(), &roster));
        for bad in [
            json!(["*"]),
            json!(["SPY", "SPY"]),
            json!([""]),
            json!(["x"]),
        ] {
            union[0]["bars"] = bad;
            assert!(!super::subscribed(union.to_string().as_bytes(), &roster));
        }
        union[0]["bars"] = json!(
            (b'A'..=b'Z')
                .map(|i| format!("MORE{}", char::from(i)))
                .collect::<Vec<_>>()
        );
        assert!(!super::subscribed(union.to_string().as_bytes(), &roster));
    }

    #[test]
    fn preflight_uses_the_same_contract_without_opening_a_session() {
        let roster = names();
        let reply = ack().to_string();
        assert!(super::subscribed(reply.as_bytes(), &roster));
        assert!(!super::subscribed(reply.as_bytes(), &[]));
        let mut empty = ack();
        empty[0]["imbalances"] = json!([]);
        assert!(super::subscribed(empty.to_string().as_bytes(), &roster));
        let mut partial = ack();
        partial[0]["lulds"] = json!([]);
        assert!(!super::subscribed(partial.to_string().as_bytes(), &roster));
        assert!(!super::subscribed(
            br#"[{"T":"error","code":406,"msg":"busy"}]"#,
            &roster
        ));
    }
    #[test]
    fn require_one_complete_ack_on_every_channel() {
        let bad = |a: Value| {
            reject(
                build(IEX_RELAY_URL, &names()).unwrap(),
                ID,
                OPEN,
                a.to_string().as_bytes(),
                WireError::Subscription,
            )
        };
        for channel in [
            "quotes",
            "trades",
            "statuses",
            "lulds",
            "corrections",
            "cancelErrors",
        ] {
            let mut a = ack();
            a[0].as_object_mut().unwrap().remove(channel);
            bad(a);
            for replacement in ["*", "SPY", "OTHER"] {
                let mut a = ack();
                a[0][channel][1] = replacement.into();
                bad(a);
            }
        }
        for channel in ["updatedBars", "dailyBars", "imbalances", "news"] {
            let mut a = ack();
            a[0][channel] = json!(["SPY"]);
            bad(a);
        }
        bad(json!([ack()[0], ack()[0]]));
        bad(json!([[
            "subscription",
            names(),
            names(),
            names(),
            names(),
            names(),
            names()
        ]]));
        bad(json!([{"T":"success","msg":"authenticated"}]));
        reject(
            build(IEX_RELAY_URL, &names()).unwrap(),
            ID,
            RX,
            DATA.as_bytes(),
            WireError::Subscription,
        );
        reject(
            ready(),
            ID,
            RX,
            ack().to_string().as_bytes(),
            WireError::Frame,
        );
    }
    #[test]
    fn retain_complete_original_delivery_and_tied_order() {
        let mut w = ready();
        let mut body = Vec::new();
        let input = format!("[ {},  {Q} ]", &DATA[1..DATA.len() - 1]);
        let frame = w.push(ID, RX, input.as_bytes()).unwrap().unwrap();
        assert_eq!(
            (frame.seq, frame.received_ns, frame.events.len()),
            (1, RX, 2)
        );
        assert!(
            frame
                .events
                .iter()
                .all(|e| e.ts == RX - 1 && e.received == RX && e.symbol == 1)
        );
        assert_eq!(frame.events[0].kind, Kind::Trading);
        assert!(
            matches!(frame.events[1].kind,Kind::Quote(q) if q.bid==90_123_450 && q.bid_size==5)
        );
        frame.write_line(&mut body).unwrap();
        let frame = w.push(ID, RX, DATA.as_bytes()).unwrap().unwrap();
        assert_eq!(frame.seq, 2);
        frame.write_line(&mut body).unwrap();
        assert_eq!(
            String::from_utf8(body).unwrap(),
            format!(
                "{{\"seq\":1,\"received_ns\":{RX},\"frame\":{input}}}\n{{\"seq\":2,\"received_ns\":{RX},\"frame\":{DATA}}}\n"
            )
        );
    }
    #[test]
    fn control_or_data_failure_never_exposes_a_prefix() {
        for bad in [
            "[]",
            "[1]",
            "[{\"T\":\"success\",\"msg\":\"PRIVATE\"}]",
            "[{\"T\":\"error\",\"code\":405,\"msg\":\"PRIVATE\"}]",
            &format!("[{Q},{{\"T\":\"error\",\"msg\":\"PRIVATE\"}}]"),
            &format!("[{Q},{{\"T\":\"subscription\"}}]"),
            &format!("[{Q}][]"),
            &format!("[{Q}\n]"),
            &format!("[{}]", Q.replace("XYZ", "UNKNOWN")),
        ] {
            let mut w = ready();
            let err = w.push(ID, RX, bad.as_bytes()).err().unwrap();
            assert_eq!(err, WireError::Frame);
            assert!(!format!("{err} {err:?}").contains("PRIVATE"));
            assert_eq!(
                w.push(ID, RX, DATA.as_bytes()).err(),
                Some(WireError::Stopped)
            );
        }
    }
    #[test]
    fn connection_time_and_segment_discontinuities_are_terminal() {
        reject(ready(), ID + 1, RX, DATA.as_bytes(), WireError::Source);
        reject(ready(), ID, OPEN - 1, DATA.as_bytes(), WireError::Clock);
        reject(ready(), ID, CLOSE, DATA.as_bytes(), WireError::Clock);
        reject(ready(), ID, RX - 2, DATA.as_bytes(), WireError::Frame);
        reject(
            ready(),
            ID,
            RX,
            DATA.replace("2025-11-03", "2025-11-02").as_bytes(),
            WireError::Clock,
        );
        let mut w = ready();
        assert!(w.push(ID, RX, DATA.as_bytes()).unwrap().is_some());
        reject(w, ID, RX - 1, DATA.as_bytes(), WireError::Clock);
        let mut w = ready();
        w.disconnect();
        reject(w, ID, RX, DATA.as_bytes(), WireError::Stopped)
    }
    #[test]
    fn exact_byte_cap_includes_sequence_digits_receipt_and_lf() {
        let mut w = ready();
        for _ in 1..9 {
            assert!(w.push(ID, RX, DATA.as_bytes()).unwrap().is_some());
        }
        let max = 2 << 20;
        let len = max - format!("{{\"seq\":9,\"received_ns\":{RX},\"frame\":}}\n").len();
        let mut input = DATA.to_string();
        input.push_str(&" ".repeat(len - input.len()));
        let frame = w.push(ID, RX, input.as_bytes()).unwrap().unwrap();
        let mut line = Vec::new();
        frame.write_line(&mut line).unwrap();
        assert_eq!(line.len(), max);
        reject(w, ID, RX, input.as_bytes(), WireError::Frame);
    }
    #[test]
    fn recorder_rejects_changed_delivery_metadata() {
        let mut w = ready();
        let mut f = w.push(ID, RX, DATA.as_bytes()).unwrap().unwrap();
        f.received_ns += 1;
        let mut dst = Vec::new();
        assert_eq!(f.write_line(&mut dst), Err(WireError::Recorder));
        assert!(dst.is_empty());
        reject(w, ID, RX, DATA.as_bytes(), WireError::Stopped);
    }
    #[test]
    fn failed_write_ends_the_segment_without_leaking_io_text() {
        let mut w = ready();
        let f = w.push(ID, RX, DATA.as_bytes()).unwrap().unwrap();
        let mut short = io::Cursor::new([0u8; 8]);
        assert_eq!(f.write_line(&mut short), Err(WireError::Recorder));
        reject(w, ID, RX, DATA.as_bytes(), WireError::Stopped)
    }
    fn primary_wire() -> IexWire {
        let mut wire = build(
            IEX_RELAY_URL,
            &crate::session::STREAM_SYMBOLS.map(String::from),
        )
        .unwrap();
        wire.primary_ack(ID, OPEN, super::PRIMARY_FIXTURE).unwrap();
        wire
    }

    #[test]
    fn primary_ack_is_exact_and_requires_an_explicit_new_stream() {
        let names = crate::session::STREAM_SYMBOLS.map(String::from);
        let raw = super::PRIMARY_FIXTURE;
        assert!(super::primary_only(raw));
        assert!(!super::subscribed(raw, &names));
        let mut ack: Value = serde_json::from_slice(raw).unwrap();
        ack[0]["bars"].as_array_mut().unwrap().reverse();
        assert!(super::primary_only(ack.to_string().as_bytes()));
        for field in [
            "quotes",
            "trades",
            "corrections",
            "cancelErrors",
            "statuses",
            "lulds",
            "bars",
        ] {
            let mut bad = ack.clone();
            bad[0].as_object_mut().unwrap().remove(field);
            assert!(!super::primary_only(bad.to_string().as_bytes()));
            for extra in ["NVDA", "*"] {
                let mut bad = ack.clone();
                bad[0][field].as_array_mut().unwrap().push(json!(extra));
                assert!(!super::primary_only(bad.to_string().as_bytes()));
            }
        }
        let mut wire = build(IEX_RELAY_URL, &names).unwrap();
        assert_eq!(
            wire.push(ID, OPEN, raw).err(),
            Some(WireError::Subscription)
        );
        assert_eq!(wire.primary_ack(ID, OPEN, raw), Err(WireError::Stopped));
        let mut inverted = names.clone();
        inverted.swap(1, 2);
        assert_eq!(
            build(IEX_RELAY_URL, &inverted)
                .unwrap()
                .primary_ack(ID, OPEN, raw),
            Err(WireError::Roster)
        );
        assert_eq!(
            build(IEX_RELAY_URL, &names)
                .unwrap()
                .primary_ack(ID + 1, OPEN, raw),
            Err(WireError::Source)
        );
        assert_eq!(
            build(IEX_RELAY_URL, &names)
                .unwrap()
                .primary_ack(ID, CLOSE, raw),
            Err(WireError::Clock)
        );
        assert_eq!(
            primary_wire().primary_ack(ID, OPEN, raw),
            Err(WireError::Subscription)
        );
    }

    #[test]
    fn primary_enforces_the_original_tag_of_every_delivery_member() {
        let mut batch = super::PRIMARY_QUOTES
            .iter()
            .map(|s| Q.replace("XYZ", s))
            .collect::<Vec<_>>();
        for tag in ["t", "c", "x"] {
            batch.push(
                json!({"T":tag,"S":"NVDA","z":"C","t":"2025-11-03T14:30:00.123456788Z",
                "x":"V","p":90.12,"s":50,"i":1,"c":["@"]})
                .to_string(),
            );
        }
        let bytes = format!("[{}]", batch.join(","));
        let mut wire = primary_wire();
        let frame = wire.push(ID, RX, bytes.as_bytes()).unwrap().unwrap();
        assert_eq!(frame.events.len(), 9);
        assert_eq!(frame.seq, 1);
        assert_eq!(frame.raw(), bytes.as_bytes());
        for (symbol, tag) in [
            ("TSLA", "q"),
            ("SPY", "q"),
            ("AVGO", "q"),
            ("AAPL", "t"),
            ("META", "c"),
            ("AMZN", "x"),
            ("NVDA", "s"),
            ("NVDA", "l"),
            ("NVDA", "b"),
        ] {
            let last = json!({"T":tag,"S":symbol,"z":"C","t":"2025-11-03T14:30:00.123456788Z"});
            let bad = format!("[{},{last}]", batch[0]);
            let mut wire = primary_wire();
            assert_eq!(
                wire.push(ID, RX, bad.as_bytes()).err(),
                Some(WireError::Frame)
            );
            assert_eq!(
                wire.push(ID, RX, bytes.as_bytes()).err(),
                Some(WireError::Stopped)
            );
        }
    }
}
