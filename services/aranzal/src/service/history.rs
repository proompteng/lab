//! One closed session of venue-time IEX history. A successful exit and an
//! independently verified stderr manifest are both required before publication.
use super::{Credentials, now_ns};
use aranzal::session::{SYMBOLS, Session, regular};
use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use chrono_tz::America::New_York;
use flate2::{Compression, write::GzEncoder};
use serde::{
    Deserialize, Serialize,
    de::{self, Deserializer, MapAccess, Visitor},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, Write},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use ureq::{Agent, tls::TlsConfig};

#[cfg(test)]
mod tests;

const GAP: Duration = Duration::from_millis(450);
const DEADLINE: Duration = Duration::from_secs(20 * 60);
const MAX_PAGES: usize = 1800;
const BODY_LIMIT: u64 = 12 << 20;

fn failed() -> io::Error {
    io::Error::other("history_incomplete")
}

// Never format the request, URL, token, provider response or error payload.
fn network(error: ureq::Error) -> io::Error {
    use ureq::Error::*;
    io::Error::other(match error {
        Timeout(_) => "history_network_timeout",
        ConnectionFailed | HostNotFound | Io(_) => "history_network",
        Tls(_) | Rustls(_) => "history_tls",
        BodyExceedsLimit(_) => "history_body_limit",
        StatusCode(401 | 403) => "history_access_denied",
        StatusCode(429) => "history_rate_limit",
        StatusCode(500..=599) => "history_provider_unavailable",
        _ => "history_response_rejected",
    })
}

struct Job {
    date: String,
    kind: &'static str,
    session: Session,
    start: String,
    end: String,
}

impl Job {
    fn new(date: &str, kind: &str, now: u64) -> io::Result<Self> {
        let kind = match kind {
            "quotes" => "quotes",
            "trades" => "trades",
            _ => return Err(failed()),
        };
        let day = NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| failed())?;
        let session = regular(day)?.ok_or_else(failed)?;
        let today = DateTime::<Utc>::from_timestamp_nanos(now.try_into().map_err(|_| failed())?)
            .with_timezone(&New_York)
            .date_naive();
        if day.to_string() != date || day >= today {
            return Err(failed());
        }
        // The REST API includes both endpoints. The exchange close is exclusive.
        let utc = |ns| {
            DateTime::<Utc>::from_timestamp_nanos(ns).to_rfc3339_opts(SecondsFormat::AutoSi, true)
        };
        Ok(Self {
            date: date.into(),
            kind,
            session,
            start: utc(session.open as i64),
            end: utc((session.close - 1) as i64),
        })
    }

    fn page(
        &self,
        agent: &Agent,
        keys: &Credentials,
        symbol: &str,
        token: Option<&str>,
    ) -> io::Result<Page> {
        let mut request = agent
            .get(format!(
                "https://data.alpaca.markets/v2/stocks/{}",
                self.kind
            ))
            .header("APCA-API-KEY-ID", keys.key.as_str())
            .header("APCA-API-SECRET-KEY", keys.secret.as_str())
            .header("Accept", "application/json")
            .query("symbols", symbol)
            .query("feed", "iex")
            .query("limit", "10000")
            .query("sort", "asc")
            .query("asof", "-")
            .query("start", &self.start)
            .query("end", &self.end);
        if let Some(t) = token {
            request = request.query("page_token", t);
        }
        let mut res = request.call().map_err(network)?;
        if res.status() != 200 {
            return Err(network(ureq::Error::StatusCode(res.status().as_u16())));
        }
        let bytes = res
            .body_mut()
            .with_config()
            .limit(BODY_LIMIT)
            .read_to_vec()
            .map_err(network)?;
        serde_json::from_slice::<Object<Page>>(&bytes)
            .map(|Object(page)| page)
            .map_err(|_| failed())
    }
}

fn config() -> ureq::config::ConfigBuilder<ureq::typestate::AgentScope> {
    #[expect(
        deprecated,
        reason = "Use the same single ring provider as our locked WebSocket client"
    )]
    let provider = rustls::crypto::ring::default_provider();
    let tls = TlsConfig::builder()
        .unversioned_rustls_crypto_provider(provider.into())
        .build();
    Agent::config_builder()
        .tls_config(tls)
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(20)))
        .max_response_header_size(32 << 10)
}

// Explicit projections prevent transport fields and opaque IDs from entering
// the stream. A trade's optional exchange ID remains available for deduplication.
#[derive(Deserialize, Serialize)]
struct Quote {
    t: String,
    bx: String,
    bp: f64,
    bs: u64,
    ax: String,
    ap: f64,
    r#as: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    c: Option<Vec<char>>,
    z: char,
}

impl Quote {
    fn checked_iex_time(&self) -> Option<&str> {
        // Preserve zero-sided updates without treating them as executable depth.
        let side = |venue: &str, price: f64, size: u64| match venue {
            "V" => price.is_finite() && price >= 0.0,
            "" | " " => price == 0.0 && size == 0,
            _ => false,
        };
        (matches!(self.z, 'A'..='C')
            && side(&self.bx, self.bp, self.bs)
            && side(&self.ax, self.ap, self.r#as))
        .then_some(&self.t)
    }
}

#[derive(Deserialize, Serialize)]
struct Trade {
    t: String,
    x: char,
    p: f64,
    s: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    c: Option<Vec<char>>,
    z: char,
    #[serde(skip_serializing_if = "Option::is_none")]
    i: Option<u64>,
}

impl Trade {
    fn checked_iex_time(&self) -> Option<&str> {
        (matches!(self.z, 'A'..='C')
            && self.x == 'V'
            && self.p.is_finite()
            && self.p > 0.0
            && self.s > 0)
            .then_some(&self.t)
    }
}

// Derived structs also accept positional arrays. Require named fields on pages and rows.
#[derive(Serialize)]
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Fields<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Fields<T> {
            type Value = Object<T>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                T::deserialize(de::value::MapAccessDeserializer::new(map)).map(Object)
            }
        }
        deserializer.deserialize_map(Fields(std::marker::PhantomData))
    }
}

// A normal map would silently replace a duplicated symbol key.
struct Records<T>(String, Vec<Object<T>>);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Records<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct One<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for One<T> {
            type Value = Records<T>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("one requested symbol")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let (symbol, rows) = map
                    .next_entry()?
                    .ok_or_else(|| de::Error::custom("empty response"))?;
                if map.next_key::<de::IgnoredAny>()?.is_some() {
                    return Err(de::Error::custom("multiple symbols"));
                }
                Ok(Records(symbol, rows))
            }
        }
        deserializer.deserialize_map(One(std::marker::PhantomData))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    quotes: Option<Records<Quote>>,
    trades: Option<Records<Trade>>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    next_page_token: Option<String>,
}

struct Chunk {
    symbol: &'static str,
    count: usize,
    data: Vec<u8>,
}

fn checked<T: Serialize>(
    rows: Records<T>,
    symbol: &'static str,
    job: &Job,
    last: &mut u64,
    stamp: impl Fn(&T) -> Option<&str>,
) -> io::Result<Chunk> {
    let Records(name, records) = rows;
    if name != symbol || !(1..=10000).contains(&records.len()) {
        return Err(failed());
    }
    for Object(row) in &records {
        let t = stamp(row).ok_or_else(failed)?;
        let at = DateTime::parse_from_rfc3339(t).map_err(|_| failed())?;
        let ns = at.timestamp_nanos_opt().ok_or_else(failed)? as u64;
        if !(20..=30).contains(&t.len())
            || !t.ends_with('Z')
            || t.as_bytes().get(10) != Some(&b'T')
            || at.timestamp_subsec_nanos() >= 1_000_000_000
            || !(job.session.open..job.session.close).contains(&ns)
            || ns < *last
        {
            return Err(failed());
        }
        *last = ns;
    }
    let mut data =
        serde_json::to_vec(&BTreeMap::from([(symbol, &records)])).map_err(|_| failed())?;
    data.push(b'\n');
    Ok(Chunk {
        symbol,
        count: records.len(),
        data,
    })
}

struct Pace {
    next: Instant,
    left: usize,
}

impl Pace {
    fn take(&mut self, gap: Duration) -> io::Result<()> {
        if self.left == 0 {
            return Err(failed());
        }
        thread::sleep(self.next.saturating_duration_since(Instant::now()));
        self.next = Instant::now() + gap;
        self.left -= 1;
        Ok(())
    }
}

fn download(
    job: &Job,
    agent: &Agent,
    keys: &Credentials,
    gap: Duration,
    out: impl Write,
) -> io::Result<Value> {
    let pace = Mutex::new(Pace {
        next: Instant::now(),
        left: MAX_PAGES,
    });
    let symbol_id = AtomicUsize::new(0);
    let worker = |tx: &mpsc::SyncSender<io::Result<Chunk>>| -> io::Result<()> {
        while let Some(&symbol) = SYMBOLS.get(symbol_id.fetch_add(1, Ordering::Relaxed)) {
            let mut token = None;
            let mut seen = HashSet::new();
            let mut last = 0;
            loop {
                pace.lock().map_err(|_| failed())?.take(gap)?;
                let page = job.page(agent, keys, symbol, token.as_deref())?;
                let chunk = match (job.kind, page.quotes, page.trades) {
                    ("quotes", Some(rows), None) => {
                        checked(rows, symbol, job, &mut last, Quote::checked_iex_time)?
                    }
                    ("trades", None, Some(rows)) => {
                        checked(rows, symbol, job, &mut last, Trade::checked_iex_time)?
                    }
                    _ => return Err(failed()),
                };
                tx.send(Ok(chunk)).map_err(|_| failed())?;
                let Some(next) = page.next_page_token else {
                    break;
                };
                if !(1..=1024).contains(&next.len())
                    || !next.bytes().all(|b| b.is_ascii_graphic())
                    || !seen.insert(next.clone())
                {
                    return Err(failed());
                }
                token = Some(next);
            }
        }
        Ok(())
    };
    thread::scope(|scope| {
        let (tx, rx) = mpsc::sync_channel(2);
        for _ in 0..4 {
            let tx = tx.clone();
            let pace = &pace;
            let worker = &worker;
            scope.spawn(move || {
                if let Err(error) = worker(&tx) {
                    let _ = tx.send(Err(error));
                    if let Ok(mut guard) = pace.lock() {
                        guard.left = 0;
                    }
                }
            });
        }
        drop(tx);
        publish(job, rx, out)
    })
}

struct Meter<W> {
    out: W,
    hash: Sha256,
    bytes: u64,
}
impl<W: Write> Write for Meter<W> {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        let n = self.out.write(b)?;
        self.hash.update(&b[..n]);
        self.bytes += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.out.flush()
    }
}

fn publish(job: &Job, rx: mpsc::Receiver<io::Result<Chunk>>, out: impl Write) -> io::Result<Value> {
    let sink = Meter {
        out,
        hash: Sha256::new(),
        bytes: 0,
    };
    let mut gzip = GzEncoder::new(sink, Compression::fast());
    let mut digest = Sha256::new();
    let mut counts = BTreeMap::new();
    for piece in rx {
        let Chunk {
            symbol,
            data,
            count,
        } = piece?;
        gzip.write_all(&data)?;
        digest.update(&data);
        *counts.entry(symbol).or_insert(0_usize) += count;
    }
    let minimum = if job.kind == "quotes" { 1000 } else { 1 };
    if SYMBOLS
        .iter()
        .any(|s| counts.get(s).copied().unwrap_or(0) < minimum)
    {
        return Err(failed());
    }
    let mut meter = gzip.finish()?;
    meter.flush()?;
    Ok(
        json!({"session":job.date,"feed":"iex","channel":job.kind,"rows":counts.values().sum::<usize>(),
        "by_symbol":counts,"uncompressed_sha256":format!("{:x}",digest.finalize()),
        "bytes":meter.bytes,"sha256":format!("{:x}",meter.hash.finalize())}),
    )
}

pub fn run(date: &str, kind: &str) -> io::Result<()> {
    let job = Job::new(date, kind, now_ns())?;
    let keys = Credentials::from_env()
        .ok()
        .flatten()
        .ok_or_else(|| io::Error::other("history_configuration"))?;
    let (tx, rx) = mpsc::sync_channel(1);
    // This one-shot process also bounds a blocked destination, not just HTTP.
    thread::spawn(move || {
        let agent = config().build().new_agent();
        let _ = tx.send(download(&job, &agent, &keys, GAP, io::stdout()));
    });
    let proof = rx
        .recv_timeout(DEADLINE)
        .map_err(|_| io::Error::other("history_deadline"))??;
    writeln!(io::stderr(), "{proof}")
}
