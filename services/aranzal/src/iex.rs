//! Recorded IEX data frames, one complete delivery per line. Shared streaming and replay state.
//! Venue nanoseconds and local receipt nanoseconds are independent inputs.
use crate::{
    Event, Kind, Quote, SECOND,
    alpaca::Decoder,
    market::Market,
    model::Choice,
    model::{Arm, Gate, vector},
    panel::Panel,
    session::Session,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, BufReader, Read, Write};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    format: String,
    feed: String,
    date: String,
    close_hour: u32,
    symbols: Vec<String>,
    lot_sizes: Vec<Option<u32>>,
    channels: Vec<String>,
    frames: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delivery<'a> {
    seq: u64,
    received_ns: u64,
    #[serde(borrow)]
    frame: &'a RawValue,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Decision {
    pub frame: u64,
    pub symbol: usize,
    pub decision_ns: u64,
    pub quote_ns: u64,
    pub quote: Quote,
    pub peers: u8,
    pub mask: u8,
    #[serde(serialize_with = "write_vector")]
    pub vector: [f64; crate::model::DIM],
    pub heads: Option<[f64; 2]>,
    pub choice: Option<Choice>,
}
fn write_vector<S: serde::Serializer>(
    v: &[f64; crate::model::DIM],
    s: S,
) -> Result<S::Ok, S::Error> {
    v.as_slice().serialize(s)
}
#[derive(Default)]
struct Counts {
    frames: u64,
    last: u64,
    quoted: u64,
    vetoes: u64,
    observed: u64,
    eligible: u64,
    accepted: u64,
}

/// One writer, one complete Alpaca message at a time. The borrowed rows remain
/// valid until the next push. A failed push permanently closes the session.
pub struct FrameEngine {
    pub(crate) market: Market,
    panel: Panel,
    gate: Gate,
    arm: Arm,
    session: Session,
    symbols: usize,
    stats: Counts,
    rows: Vec<Decision>,
    failed: bool,
}
impl FrameEngine {
    pub fn new(session: Session, symbols: usize, gate: Gate, arm: Arm) -> io::Result<Self> {
        if !(10..=64).contains(&symbols)
            || !gate.valid_for(session)
            || session.open < 34_200 * SECOND
            || session.close <= session.open
        {
            return Err(bad("invalid IEX roster, model chronology or horizon"));
        }
        Ok(Self {
            market: Market::new(symbols, session),
            panel: Panel::new(symbols),
            gate,
            arm,
            session,
            symbols,
            stats: Counts::default(),
            rows: Vec::with_capacity(symbols - 1),
            failed: false,
        })
    }
    pub fn push(&mut self, seq: u64, now: u64, events: &[Event]) -> io::Result<&[Decision]> {
        let midnight = self.session.open - 34_200 * SECOND;
        self.rows.clear();
        if std::mem::replace(&mut self.failed, true)
            || self.stats.frames.checked_add(1) != Some(seq)
            || events.is_empty()
            || now < self.stats.last
            || !(midnight..self.session.close).contains(&now)
            || events.iter().any(|e| {
                e.received != now || !(midnight..=now).contains(&e.ts) || e.symbol >= self.symbols
            })
        {
            return Err(bad("invalid IEX sequence, session or clock"));
        }
        let (mut quotes, mut veto) = (0u64, 0u64);
        for &event in events {
            self.market.ingest(event).map_err(io::Error::other)?;
            self.panel.observe(event, &self.market);
            let bit = 1u64 << event.symbol;
            match event.kind {
                Kind::Quote(_) => quotes |= bit,
                Kind::Halt | Kind::Gap | Kind::InvalidQuote | Kind::Bands { lower: 0, .. } => {
                    veto |= bit
                }
                _ => {}
            }
        }
        // A later record in this delivery can revoke an earlier quote. SPY is
        // the reference for every candidate, never itself a candidate.
        quotes &= !1;
        self.stats.quoted += u64::from(quotes.count_ones());
        let mut ready = if veto & 1 != 0 { 0 } else { quotes & !veto };
        self.stats.vetoes += u64::from((quotes ^ ready).count_ones());
        while ready != 0 {
            let symbol = ready.trailing_zeros() as usize;
            ready &= ready - 1;
            let Some(state) = self.panel.snapshot(symbol, now, &self.market) else {
                continue;
            };
            let input = vector(&state).ok_or_else(|| bad("invalid IEX measurements"))?;
            self.stats.observed += 1;
            let Some(result) = self.gate.assess(&input, self.arm) else {
                continue;
            };
            if result
                .heads
                .is_some_and(|v| v.iter().any(|x| !x.is_finite()))
                || result.heads.is_none() && result.choice.is_none()
            {
                return Err(bad("invalid IEX prediction"));
            }
            self.stats.eligible += 1;
            self.stats.accepted += u64::from(result.choice.is_some());
            self.rows.push(Decision {
                frame: seq,
                symbol,
                decision_ns: now,
                quote_ns: now - state.signal.features.quote_age_ns,
                quote: state.signal.quote,
                peers: state.peers,
                mask: input.mask,
                vector: input.x,
                heads: result.heads,
                choice: result.choice,
            });
        }
        self.stats.frames = seq;
        self.stats.last = now;
        self.failed = false;
        Ok(&self.rows)
    }
    pub(crate) fn decisions(&self) -> &[Decision] {
        &self.rows
    }
    pub fn observed(&self) -> u64 {
        self.stats.observed
    }
    pub fn stats(&self) -> serde_json::Value {
        let s = &self.stats;
        json!({"arm":self.arm,"hold":self.gate.hold,"frames":s.frames,
            "messages":self.market.counts.messages,"quote_events":self.market.counts.ticks,
            "prints":self.market.counts.prints,"quoted_names":s.quoted,"vetoed_names":s.vetoes,
            "unobserved":s.quoted-s.vetoes-s.observed,"observed":s.observed,"outside_arm":s.observed-s.eligible,
            "eligible":s.eligible,"abstentions":s.eligible-s.accepted,"accepted":s.accepted,
            "spy_trading_confirmed":self.market.trading(0),
            "trading_confirmed":(0..self.symbols).filter(|&i|self.market.trading(i)).count(),
            "stopped":self.failed})
    }
}
#[derive(Serialize)]
pub(crate) struct Evidence {
    feed: String,
    date: String,
    symbols: Vec<String>,
    input_sha256: String,
    frames: u64,
    first_received_ns: u64,
    pub last_received_ns: u64,
    open_ns: u64,
    close_ns: u64,
    pub complete: bool,
}

pub struct Capture<R: Read> {
    reader: BufReader<R>,
    header: Header,
    session: Session,
    decoder: Decoder,
    digest: Sha256,
    expected: String,
}

fn bad(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn line<'a, T: Deserialize<'a>>(
    reader: &mut impl BufRead,
    digest: &mut Sha256,
    buf: &'a mut Vec<u8>,
) -> io::Result<T> {
    const MAX: usize = 2 << 20;
    buf.clear();
    reader.take((MAX + 1) as u64).read_until(b'\n', buf)?;
    if buf.len() > MAX || buf.first() != Some(&b'{') || buf.last() != Some(&b'\n') {
        return Err(bad("missing, oversized or incomplete IEX line"));
    }
    digest.update(&*buf);
    serde_json::from_slice(buf).map_err(|_| bad("invalid IEX envelope"))
}

impl<R: Read> Capture<R> {
    pub fn new(input: R, expected_sha256: &str) -> io::Result<Self> {
        const REQUIRED: [&str; 6] = [
            "quotes",
            "trades",
            "statuses",
            "lulds",
            "corrections",
            "cancelErrors",
        ];
        let mut reader = BufReader::new(input);
        let mut digest = Sha256::new();
        let header: Header = line(&mut reader, &mut digest, &mut Vec::new())?;
        if header.format != "aranzal-iex-1"
            || header.feed != "iex"
            || header.frames == 0
            || !(10..=64).contains(&header.symbols.len())
            || header.channels.len() != REQUIRED.len()
            || !REQUIRED
                .iter()
                .all(|k| header.channels.iter().any(|v| v == k))
            || expected_sha256.len() != 64
            || !expected_sha256.bytes().all(|v| v.is_ascii_hexdigit())
        {
            return Err(bad("invalid IEX capture contract"));
        }
        let session = Session::new(&header.date, header.close_hour)?;
        if header.date.as_str() >= "2026-01-01" {
            let date = chrono::NaiveDate::parse_from_str(&header.date, "%Y-%m-%d")
                .map_err(|_| bad("invalid date"))?;
            if crate::session::regular(date)? != Some(session) {
                return Err(bad("wrong exchange session"));
            }
        }
        let decoder = Decoder::new(&header.symbols, &header.lot_sizes).map_err(io::Error::other)?;
        Ok(Self {
            reader,
            header,
            session,
            decoder,
            digest,
            expected: expected_sha256.to_ascii_lowercase(),
        })
    }

    pub fn session(&self) -> Session {
        self.session
    }

    pub(crate) fn symbols(&self) -> usize {
        self.header.symbols.len()
    }

    pub(crate) fn play(
        mut self,
        mut consume: impl FnMut(u64, u64, &[Event]) -> io::Result<()>,
    ) -> io::Result<Evidence> {
        let mut buf = Vec::new();
        let mut first = 0;
        let mut last = 0;
        let mut continuous = true;
        for seq in 1..=self.header.frames {
            let r: Delivery = line(&mut self.reader, &mut self.digest, &mut buf)?;
            if seq != r.seq
                || !(self.session.open - 34_200 * SECOND..self.session.close)
                    .contains(&r.received_ns)
            {
                return Err(bad("unexpected IEX sequence or date"));
            }
            if seq == 1 {
                first = r.received_ns;
            } else if r.received_ns.saturating_sub(last) >= crate::session::MAX_IDLE_NS {
                // Preserve the partial observation for diagnostics, never certify
                // a recording the live watchdog would have disconnected.
                continuous = false;
            }
            last = r.received_ns;
            let events = self
                .decoder
                .decode_frame(r.frame.get().as_bytes(), last)
                .map_err(io::Error::other)?;
            consume(seq, last, events)?;
        }
        if !self.reader.fill_buf()?.is_empty()
            || format!("{:x}", self.digest.finalize()) != self.expected
        {
            return Err(bad("trailing or unverified IEX capture"));
        }
        Ok(Evidence {
            feed: self.header.feed,
            date: self.header.date,
            symbols: self.header.symbols,
            input_sha256: self.expected,
            frames: self.header.frames,
            first_received_ns: first,
            last_received_ns: last,
            open_ns: self.session.open,
            close_ns: self.session.close,
            complete: continuous
                && first <= self.session.open
                && last >= self.session.close - SECOND,
        })
    }
    /// Stage privately until final length and digest verification succeeds.
    pub fn decisions(
        self,
        out: &mut impl Write,
        gate: Gate,
        arm: Arm,
    ) -> io::Result<serde_json::Value> {
        let mut engine = FrameEngine::new(self.session, self.symbols(), gate, arm)?;
        let evidence = self.play(|seq, now, events| {
            for row in engine.push(seq, now, events)? {
                serde_json::to_writer(&mut *out, row)?;
                out.write_all(b"\n")?;
            }
            Ok(())
        })?;
        let mut report = engine.stats();
        report["format"] = "aranzal-iex-decisions-2".into();
        report["names"] = json!(crate::model::NAMES.as_slice());
        report
            .as_object_mut()
            .unwrap()
            .extend(serde_json::to_value(evidence)?.as_object().unwrap().clone());
        Ok(report)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn raw_tokens_survive_capture_envelope() {
        let s=br#"{"seq":7,"received_ns":1548858960023456789,"frame":[{"bp":1.230000,"t":"2019-01-30T14:36:00.022889666Z"}]}
"#;
        let mut buf = Vec::new();
        let r: Delivery = line(&mut s.as_slice(), &mut Sha256::new(), &mut buf).unwrap();
        assert_eq!(r.received_ns, 1_548_858_960_023_456_789);
        assert_eq!(
            r.frame.get(),
            r#"[{"bp":1.230000,"t":"2019-01-30T14:36:00.022889666Z"}]"#
        );
    }

    #[test]
    fn reject_positional_duplicate_truncated_and_oversized_envelopes() {
        for raw in [
            "[1,1,[]]\n",
            "{\"seq\":1,\"seq\":1,\"received_ns\":1,\"frame\":[]}\n",
            "{\"seq\":1,\"received_ns\":1,\"frame\":[]}",
        ] {
            assert!(
                line::<Delivery>(&mut raw.as_bytes(), &mut Sha256::new(), &mut Vec::new()).is_err()
            );
        }
        let oversized = vec![b' '; (2 << 20) + 2];
        let mut buf = Vec::new();
        assert!(line::<Delivery>(&mut oversized.as_slice(), &mut Sha256::new(), &mut buf).is_err());
        assert_eq!(buf.len(), (2 << 20) + 1);
    }
    use crate::{MS, model::NAMES};
    use serde_json::Value;
    const T: u64 = 1_548_858_960_000_000_000;
    const LAG: u64 = 17 * MS + 115;
    const SYMBOLS: [&str; 10] = ["SPY", "AA", "AB", "AC", "AD", "AE", "AF", "AG", "AH", "AI"];
    fn stamp(now: u64) -> String {
        chrono::DateTime::from_timestamp_nanos(now as i64)
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
    }
    fn quote(symbol: &str, at: u64, step: bool) -> Value {
        let (bid, ask) = if step {
            (100.005, 100.015)
        } else {
            (99.995, 100.005)
        };
        json!({"T":"q","S":symbol,"t":stamp(at),"z":"C","c":["R"],"bx":"V","ax":"V","bp":bid,"ap":ask,"bs":1,"as":1})
    }
    fn print(at: u64) -> Value {
        json!({"T":"t","S":"AA","t":stamp(at),"z":"C","c":["@"],"i":1,"x":"V","p":100.005,"s":5})
    }
    fn halt(symbol: &str) -> Value {
        json!({"T":"s","S":symbol,"t":stamp(T-LAG),"z":"C","sc":"H"})
    }
    fn fixture(frames: Vec<(u64, Vec<Value>)>) -> Vec<u8> {
        fn add(out: &mut Vec<u8>, value: Value) {
            serde_json::to_writer(&mut *out, &value).unwrap();
            out.push(b'\n');
        }
        let mut data = Vec::new();
        add(
            &mut data,
            json!({"format":"aranzal-iex-1","feed":"iex","date":"2019-01-30","close_hour":16,
            "symbols":SYMBOLS,"lot_sizes":vec![100;10],"frames":600+frames.len(),
            "channels":["quotes","trades","statuses","lulds","corrections","cancelErrors"]}),
        );
        for i in 0..600 {
            let now = T - 300 * SECOND + i * SECOND / 2;
            let mut batch = Vec::new();
            for symbol in SYMBOLS {
                if i == 0 {
                    batch.push(json!({"T":"s","S":symbol,"t":stamp(now-LAG),"z":"C","sc":"T","sm":"Trading Resumption","rc":"","rm":""}));
                }
                batch.push(quote(symbol, now - LAG, false));
            }
            add(
                &mut data,
                json!({"seq":i+1,"received_ns":now,"frame":batch}),
            );
        }
        for (k, (now, batch)) in frames.into_iter().enumerate() {
            add(
                &mut data,
                json!({"seq":601+k,"received_ns":now,"frame":batch}),
            );
        }
        data
    }
    fn base() -> Vec<Value> {
        let mut a = print(T - LAG);
        a["i"] = json!(2);
        vec![print(T - LAG), a, quote("AA", T - LAG, true)]
    }
    fn capture(bytes: &[u8]) -> Capture<&[u8]> {
        Capture::new(bytes, &format!("{:x}", Sha256::digest(bytes))).unwrap()
    }
    fn fitted(day: Session, second: f64) -> Gate {
        let mut weights = [0.; 64];
        weights[18] = 1.;
        let mut scale = [1.; 64];
        scale[18] = 100.;
        let head = |b| {
            json!({"kind":"linear","count":1000,"intercept":b,"center":vec![0.;64],
            "scale":scale.as_slice(),"weights":weights.as_slice()})
        };
        let g = json!({"version":"aranzal-iex-pressure-1","names":NAMES.as_slice(),"n":1000,"hold":120,
            "through":1_546_290_000_000_000_000u64,"heads":[head(0.),head(second)]});
        Gate::load("fitted", &serde_json::to_vec(&g).unwrap(), day, 120).unwrap()
    }
    fn run(data: &[u8], arm: Arm, intercept: Option<f64>) -> (Value, Vec<Value>) {
        let c = capture(data);
        let day = c.session();
        let gate = intercept
            .map(|b| fitted(day, b))
            .unwrap_or_else(|| Gate::load("rules", &[], day, 120).unwrap());
        let mut out = Vec::new();
        let stats = c.decisions(&mut out, gate, arm).unwrap();
        let decisions = serde_json::Deserializer::from_slice(&out)
            .into_iter()
            .map(Result::unwrap)
            .collect::<Vec<Value>>();
        assert_eq!(stats["eligible"], decisions.len());
        (stats, decisions)
    }
    #[test]
    fn coverage_requires_more_than_endpoint_quotes() {
        let session = Session::new("2019-01-30", 16).unwrap();
        let check_span = |gap: u64| {
            let mut data = vec![];
            let mut at = session.open;
            let mut batches = vec![];
            while at < session.close {
                let seq = batches.len() + 1;
                batches.push(json!({"seq":seq,"received_ns":at,"frame":[quote("SPY",at,false)]}));
                at += gap;
            }
            let end = session.close - 1;
            batches.push(
                json!({"seq":batches.len()+1,"received_ns":end,"frame":[quote("SPY",end,false)]}),
            );
            let header = json!({"format":"aranzal-iex-1","feed":"iex","date":"2019-01-30","close_hour":16,
                "symbols":SYMBOLS,"lot_sizes":vec![100;10],"frames":batches.len(),
                "channels":["quotes","trades","statuses","lulds","corrections","cancelErrors"]});
            for row in std::iter::once(header).chain(batches) {
                serde_json::to_writer(&mut data, &row).unwrap();
                data.push(b'\n');
            }
            capture(&data).play(|_, _, _| Ok(())).unwrap().complete
        };
        assert!(check_span(90 * SECOND - 1));
        assert!(!check_span(90 * SECOND));
        assert!(!check_span(session.close - session.open));
    }
    #[test]
    fn final_frame_only_one_quote_and_one_pair_of_scores() {
        let mut f = base();
        let mut last = quote("AA", T - LAG, true);
        last["bs"] = json!(3);
        f.extend([last, quote("SPY", T - LAG, true)]);
        let data = fixture(vec![
            (T, f.clone()),
            (T, vec![print(T - LAG)]),
            (T + 1, vec![halt("AA")]),
        ]);
        let (s, v) = run(&data, Arm::All, Some(0.5));
        assert_eq!(v.len(), 1);
        let row = &v[0];
        assert_eq!(row["frame"], 601);
        assert_eq!(row["quote_ns"], T - LAG);
        assert_eq!(row["decision_ns"], T);
        assert_eq!(row["peers"], 8);
        assert_eq!(row["vector"].as_array().unwrap().len(), 64);
        assert_eq!(row["vector"][17], LAG as f64);
        assert_eq!(row["vector"][18], 300.);
        assert_eq!(row["vector"][7], 1.);
        assert_eq!(row["quote"]["bid_size"], 300);
        assert_eq!(row["heads"], json!([3., 3.5]));
        assert_eq!(row["choice"]["edge_bps"], 3.);
        assert_eq!(s["accepted"], 1);
        let (_, prefix) = run(&fixture(vec![(T, f)]), Arm::All, Some(0.5));
        assert_eq!(prefix, v);
    }
    #[test]
    fn nonpositive_head_is_an_audited_abstention() {
        let data = fixture(vec![(T, base())]);
        let (s, v) = run(&data, Arm::All, Some(-1.));
        assert_eq!(s["abstentions"], 1);
        assert_eq!(v[0]["heads"], json!([1., 0.]));
        assert!(v[0]["choice"].is_null());
        assert_eq!(v[0]["mask"], 1);
        let (stats, v) = run(&data, Arm::Absorption, None);
        assert!(v.is_empty());
        assert_eq!(stats["outside_arm"], 1);
        let (_, v) = run(&data, Arm::Continuation, None);
        assert!(v[0]["heads"].is_null());
        assert!(v[0]["choice"].is_object());
    }
    #[test]
    fn batch_veto_and_missing_peer_are_not_model_rejections() {
        let mut invalid = quote("AA", T - LAG, true);
        invalid["c"] = json!(["N"]);
        let correction = json!({"T":"c","S":"AA","z":"C","t":stamp(T-LAG)});
        let bands = json!({"T":"l","S":"AA","z":"C","i":"A","d":91.,"u":99.,"t":stamp(T-LAG)});
        for event in [
            halt("AA"),
            halt("SPY"),
            halt("AI"),
            quote("AA", T - SECOND - 1, true),
            invalid,
            bands,
            correction,
        ] {
            let mut f = base();
            f.push(event);
            let (s, v) = run(&fixture(vec![(T, f)]), Arm::All, None);
            assert!(v.is_empty());
            assert_eq!(s["observed"], 0);
            assert_eq!(s["abstentions"], 0);
        }
        let (s, v) = run(
            &fixture(vec![(
                T + SECOND,
                base()
                    .into_iter()
                    .map(|mut r| {
                        r["t"] = json!(stamp(T + SECOND));
                        r
                    })
                    .collect(),
            )]),
            Arm::All,
            None,
        );
        assert!(v.is_empty());
        assert_eq!(s["observed"], 0);
    }
    #[test]
    fn malformed_late_record_and_wrong_gate_cannot_release_a_partial_frame() {
        let mut batch = base();
        batch.push(quote("AA", T + 1, true));
        let data = fixture(vec![(T, batch)]);
        let c = capture(&data);
        let day = c.session();
        let mut out = Vec::new();
        assert!(c.decisions(&mut out, fitted(day, 0.), Arm::All).is_err());
        assert!(out.is_empty());
        let data = fixture(vec![(T, base())]);
        let mut c = capture(&data);
        c.session.open = 1_546_290_000_000_000_000;
        assert!(c.decisions(&mut out, fitted(day, 0.), Arm::All).is_err());
        let mut g = fitted(day, 0.);
        g.hold = 30;
        assert!(capture(&data).decisions(&mut out, g, Arm::All).is_err());
        assert!(out.is_empty());
    }
    // Synthetic deliveries only. Never substitute these for a captured stream.
    fn trial(records: Vec<Value>, mutate: impl FnOnce(&mut Vec<Value>)) -> (Value, Vec<Value>) {
        let bytes = fixture(vec![(T, records)]);
        // The stock and peers remain UTP. SPY uses a synthetic CTA-B path.
        let mut mutate = Some(mutate);
        let mut revised = vec![];
        for (i, line) in bytes.split_inclusive(|&b| b == b'\n').enumerate() {
            let mut d: Value = serde_json::from_slice(line).unwrap();
            if i == 1 {
                mutate.take().unwrap()(d["frame"].as_array_mut().unwrap());
            }
            if i != 0 {
                for v in d["frame"].as_array_mut().unwrap() {
                    if v["S"] == "SPY" {
                        v["z"] = json!("B");
                        if v["sc"] == "T" {
                            v["sc"] = json!("3");
                            v["sm"] = json!("Resume");
                        }
                    }
                }
            }
            serde_json::to_writer(&mut revised, &d).unwrap();
            revised.push(b'\n');
        }
        run(&revised, Arm::All, Some(1.))
    }
    fn band(code: &str, upper: u64) -> Value {
        json!({"T":"l","S":"AA","z":"C","i":code,"d":if upper == 0 {0} else {90},"u":upper,"t":stamp(T-LAG-300*SECOND)})
    }
    fn with_suffix(row: Value) -> Vec<Value> {
        let mut v = base();
        v.push(row);
        v
    }
    fn revoke(tag: &str, action: &str) -> Value {
        let time = stamp(T - LAG - 300 * SECOND);
        if tag == "c" {
            json!({"T":"c","S":"AA","z":"C","x":"V","oi":17,"op":99.99,"os":100,"oc":["@"],"ci":18,"cp":99.98,"cs":100,"cc":["@"],"t":time})
        } else {
            json!({"T":"x","S":"AA","z":"C","x":"V","i":19,"p":99.99,"s":100,"a":action,"t":time})
        }
    }
    #[test]
    fn fidelity_cold_and_peer_veto() {
        let (warm, rows) = trial(base(), |_| {});
        assert_eq!((warm["accepted"].as_u64(), rows.len()), (Some(1), 1));
        assert_eq!(rows[0]["peers"], 8);
        assert_eq!(rows[0]["decision_ns"], T);
        assert_eq!(rows[0]["quote_ns"], T - LAG);
        for lost in ["*", "SPY", "AA", "AI"] {
            let (s, rows) = trial(base(), |frame| {
                frame.retain(|r| r["T"] != "s" || (lost != "*" && r["S"] != lost))
            });
            assert_eq!(s["quote_events"], 6001);
            assert_eq!(s["observed"], 0);
            assert!(rows.is_empty());
        }
        for symbol in ["SPY", "AA", "AI"] {
            let mut q = quote(symbol, T - LAG, true);
            q["c"] = json!(["N"]);
            let (_, r) = trial(with_suffix(q), |_| {});
            assert!(r.is_empty());
        }
    }
    #[test]
    fn fidelity_known_band_cannot_be_erased_by_a_revision() {
        for row in [revoke("c", ""), revoke("x", "C"), revoke("x", "E")] {
            let (_, r) = trial(base(), |frame| {
                frame.splice(0..0, [band("A", 99), row]).for_each(drop)
            });
            assert!(
                r.is_empty(),
                "a correction/cancel enabled quote above a known upper band"
            );
        }
    }
    #[test]
    fn fidelity_suspended_or_unknown_band_needs_replacement() {
        for code in ["D", "F", "X", "?"] {
            let (_, r) = trial(base(), |frame| frame.insert(0, band(code, 0)));
            assert!(r.is_empty(), "{code} followed by resume and no replacement");
            let (_, r) = trial(base(), |frame| {
                frame
                    .splice(0..0, [band(code, 0), band("E", 110)])
                    .for_each(drop)
            });
            assert_eq!(r.len(), 1);
        }
    }
    #[test]
    fn fidelity_administrative_cta_update_is_not_a_halt_or_a_grant() {
        for (sc, sm) in [
            ("E", "Short Sale Restriction"),
            ("C", "No Market Imbalance"),
        ] {
            let admin =
                json!({"T":"s","S":"SPY","z":"B","t":stamp(T-LAG),"sc":sc,"sm":sm,"rc":"","rm":""});
            let (_, r) = trial(with_suffix(admin.clone()), |_| {});
            assert_eq!(
                r.len(),
                1,
                "CTA administrative {sc} revoked an already active benchmark"
            );
            let (_, r) = trial(base(), |frame| {
                let mut initial = admin;
                initial["t"] = json!(stamp(T - LAG - 300 * SECOND));
                frame[0] = initial;
            });
            assert!(r.is_empty());
        }
    }
    #[test]
    fn fidelity_explicit_quotation_resume_cannot_trade() {
        for (sc, sm, rc, rm) in [
            ("Q", "Quotation Resumption", "R", "Issue Available"),
            (
                "T",
                "Trading Resumption",
                "T7",
                "Single Stock Trading Pause/Quotation-Only Period",
            ),
            ("T", "Trading Resumption", "T1", "News Pending"),
        ] {
            let (_, r) = trial(
                base(),
                |frame| frame[2] = json!({"T":"s","S":"AA","z":"C","t":stamp(T-LAG-300*SECOND),"sc":sc,"sm":sm,"rc":rc,"rm":rm}),
            );
            assert!(r.is_empty());
        }
    }
    #[test]
    fn fidelity_disallow_ambiguous_cta_luld_entry() {
        for code in ["C", "E"] {
            let risk = json!({"T":"l","S":"SPY","z":"B","i":code,"d":90,"u":110,"t":stamp(T-LAG)});
            let (_, r) = trial(with_suffix(risk), |_| {});
            assert!(r.is_empty(), "CTA {code} treated as UTP");
        }
    }
    #[test]
    fn fidelity_cancel_correction_or_suspension_veto_entire_candidate() {
        for mut row in [
            revoke("x", "C"),
            revoke("x", "E"),
            revoke("c", ""),
            band("D", 0),
        ] {
            row["t"] = json!(stamp(T - LAG));
            let (s, r) = trial(with_suffix(row), |_| {});
            assert_eq!(s["observed"], 0);
            assert!(r.is_empty());
        }
    }

    #[test]
    fn fidelity_stale_band_or_control_never_clears_restriction() {
        use crate::features::Book;
        for z in ["A", "B", "C"] {
            for reason in ["D", "?", "P", "LUDP", "LUDS", "M", "F"] {
                let mut decoder =
                    Decoder::new(&["SPY".into(), "AA".into()], &[None, Some(100)]).unwrap();
                let mut book = Book::default();
                let mut feed = |mut row: Value, ts: u64| {
                    row["t"] = json!(stamp(ts));
                    row["z"] = json!(z);
                    let e = decoder
                        .decode_frame(&serde_json::to_vec(&[row]).unwrap(), T)
                        .unwrap()[0];
                    book.update(e);
                    book.quote(T).is_some()
                };
                let trading = if z == "C" {
                    ("T", "Trading Resumption")
                } else {
                    ("3", "Resume")
                };
                let resume =
                    json!({"T":"s","S":"AA","sc":trading.0,"sm":trading.1,"rc":"","rm":""});
                let q = quote("AA", T, true);
                let event = match (z, reason) {
                    (_, "D" | "?") => band(reason, 0),
                    ("C", "P") | ("A" | "B", "F") => json!({"T":"s","S":"AA","sc":reason}),
                    ("C", "LUDP" | "LUDS") => json!({"T":"s","S":"AA","sc":"H","rc":reason}),
                    ("A" | "B", "M") => json!({"T":"s","S":"AA","sc":"2","rc":reason}),
                    _ => continue,
                };
                assert!(!feed(event, T - 10));
                assert!(!feed(revoke("x", "E"), T - 9));
                assert!(!feed(resume.clone(), T - 8));
                assert!(!feed(q.clone(), T - 7), "reopened {z} {reason}");
                assert!(!feed(band("A", 110), T - SECOND - 1));
                assert!(!feed(resume, T - 6));
                assert!(!feed(q.clone(), T - 5));
                assert!(!feed(band("A", 110), T - 4));
                assert!(feed(q, T - 3));
            }
        }
    }

    #[test]
    fn fidelity_utp_off_hours_never_grants_or_destroys_status() {
        use crate::features::Book;
        for code in ["F", "G", "H"] {
            for authorized in [false, true] {
                let mut decoder =
                    Decoder::new(&["SPY".into(), "AA".into()], &[None, Some(100)]).unwrap();
                let mut book = Book::default();
                let mut batch = Vec::new();
                let at = T - LAG - 300 * SECOND;
                if authorized {
                    batch.push(json!({"T":"s","S":"AA","t":stamp(at),"z":"C","sc":"T","sm":"Trading Resumption","rc":"","rm":""}));
                }
                batch.extend([
                    band(code, if code == "G" { 110 } else { 0 }),
                    quote("AA", at, false),
                    band("A", 110),
                    quote("AA", at, false),
                ]);
                let raw = serde_json::to_vec(&batch).unwrap();
                for (i, &event) in decoder.decode_frame(&raw, at).unwrap().iter().enumerate() {
                    book.update(event);
                    assert_eq!(
                        book.quote(at).is_some(),
                        authorized && i == batch.len() - 1,
                        "{code} at {i}"
                    );
                }
            }
        }
    }

    #[test]
    fn fidelity_clock_and_control_boundaries() {
        let raw = serde_json::to_vec(&[quote("AA", T - LAG, true)]).unwrap();
        let make = || Decoder::new(&["SPY".into(), "AA".into()], &[None, Some(100)]).unwrap();
        let mut d = make();
        let e = d.decode_frame(&raw, T).unwrap()[0];
        assert_eq!((e.received, e.ts), (T, T - LAG));
        assert!(d.decode_frame(&raw, T - 1).is_err());
        assert!(make().decode_frame(&raw, T - LAG - 1).is_err());
        let late = make().decode_frame(&raw, T - LAG + SECOND + 1).unwrap()[0];
        assert_eq!(late.kind, Kind::InvalidQuote);
        for control in ["success", "subscription", "error"] {
            let raw = serde_json::to_vec(&[json!({"T":control})]).unwrap();
            assert!(make().decode_frame(&raw, T).is_err());
        }
        let day = Session::new("2019-01-30", 16).unwrap();
        assert!(!day.permits(T - 1));
        assert!(day.permits(T));
        assert!(!day.permits(day.close - 300 * SECOND));
        let early = Session::new("2019-01-30", 13).unwrap();
        assert_eq!(day.close - early.close, 10800 * SECOND);
        for when in [day.open - 34200 * SECOND - 1, day.close] {
            let raw = fixture(vec![(when, base())]);
            let capture = capture(&raw);
            let mut out = vec![];
            assert!(
                capture
                    .decisions(&mut out, fitted(day, 0.), Arm::All)
                    .is_err()
            );
            assert!(out.is_empty());
        }
    }

    #[test]
    fn fidelity_only_exact_cta_administrative_codes_are_clock_only() {
        for (sc, sm) in [
            ("7", "Market Imbalance Buy"),
            ("8", "Market Imbalance Sell"),
            ("9", "Market On Close Imbalance Buy"),
            ("A", "Market On Close Imbalance Sell"),
            ("C", "No Market Imbalance"),
            ("D", "No Market On Close Imbalance"),
            ("E", "Short Sale Restriction"),
        ] {
            for (z, text, reason, expected) in [
                ("A", sm, "", Kind::Timer),
                ("B", sm, " ", Kind::Timer),
                ("B", sm, "P", Kind::Gap),
                ("A", "Trading Halt", "", Kind::Gap),
                ("C", sm, "", Kind::Gap),
            ] {
                let mut decoder =
                    Decoder::new(&["SPY".into(), "AA".into()], &[None, Some(100)]).unwrap();
                let row = json!({"T":"s","S":"AA","t":stamp(T),"z":z,"sc":sc,"sm":text,"rc":reason,"rm":""});
                let e = decoder
                    .decode_frame(&serde_json::to_vec(&[row]).unwrap(), T)
                    .unwrap()[0];
                assert_eq!(e.kind, expected, "{z} {sc} {text} {reason}");
            }
        }
    }
}
