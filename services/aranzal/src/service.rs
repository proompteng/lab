//! Receive-only IEX observer. Each connection starts cold and owns one segment.
//! A signal is a research observation. This binary has no order transport.
pub mod history;
mod http;
mod socket;
#[cfg(test)]
mod tests;

use aranzal::{
    Kind, SECOND,
    iex::FrameEngine,
    iex_wire::{IEX_RELAY_URL, IexWire, WireError, primary_only, subscribed},
    model::{Arm, Gate},
    record::Recorder,
    session::{STREAM_SYMBOLS, Session, regular},
};
use chrono::{DateTime, NaiveDate, Timelike};
use chrono_tz::America::New_York;
#[cfg(test)]
use futures_util::SinkExt;
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsString,
    future, io,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    time::{Instant, MissedTickBehavior, interval, sleep, timeout},
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

const CAPTURE_BYTES: u64 = 52 << 30;
const LOTS: [Option<u32>; STREAM_SYMBOLS.len()] = [None; STREAM_SYMBOLS.len()];
const STABLE_STREAM: u64 = 30 * SECOND;
const RETRY_DELAYS_SECS: [u64; 6] = [1, 2, 3, 5, 8, 15];
const PROVIDER_LIMIT_DELAYS_SECS: [u64; 4] = [5, 10, 20, 30];
// Join just before 08:00 Eastern to record premarket status changes if
// Alpaca forwards them. No grant is inferred just because the feed is quiet.
const START_EARLY: u64 = 91 * 60 * SECOND;
const IDLE: Duration = Duration::from_nanos(aranzal::session::MAX_IDLE_NS);

fn now_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_nanos()).ok())
        .unwrap_or(0)
}

// The named paper secret is the source of authority. The prefix is an extra
// rejection check. Do not derive Debug or serialize these credentials to status.
struct Credentials {
    key: String,
    secret: String,
}

impl Credentials {
    fn from_env() -> Result<Option<Self>, &'static str> {
        Self::load(
            env::var_os("APCA_API_KEY_ID"),
            env::var_os("APCA_API_SECRET_KEY"),
        )
    }

    fn load(key: Option<OsString>, secret: Option<OsString>) -> Result<Option<Self>, &'static str> {
        let (key, secret) = match (key, secret) {
            (None, None) => return Ok(None),
            (Some(k), Some(s)) => (k, s),
            _ => return Err("incomplete_credentials"),
        };
        let clean = |s: OsString| {
            s.into_string()
                .ok()
                .filter(|v| (1..=256).contains(&v.len()) && v.bytes().all(|c| c.is_ascii_graphic()))
                .ok_or("invalid_credentials")
        };
        let key = clean(key)?;
        if !key.starts_with("PK") || key.len() <= 2 {
            return Err("paper_key_required");
        }
        Ok(Some(Self {
            key,
            secret: clean(secret)?,
        }))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    Connect,
    SubscriptionTimeout,
    Disconnected,
    Idle,
    Provider(u16),
    Subscription,
    Protocol,
    Calendar,
    Clock,
    Engine,
    Storage,
    Quota,
}
impl Fault {
    fn name(self) -> &'static str {
        match self {
            Self::Connect => "iex_relay_connect_failed",
            Self::SubscriptionTimeout => "subscription_timeout",
            Self::Disconnected => "disconnected",
            Self::Idle => "no_data_timeout",
            Self::Provider(401..=404) => "auth_rejected",
            Self::Provider(405) => "symbol_limit",
            Self::Provider(406) => "connection_limit",
            Self::Provider(407) => "slow_client",
            Self::Provider(409) => "iex_entitlement_required",
            Self::Provider(410) => "unsupported_iex_subscription",
            Self::Provider(_) => "provider_error",
            Self::Subscription => "subscription_unverified",
            Self::Protocol => "invalid_iex_frame",
            Self::Calendar => "unsupported_calendar",
            Self::Clock => "clock_error",
            Self::Engine => "engine_error",
            Self::Storage => "recorder_error",
            Self::Quota => "capture_quota_reached",
        }
    }
    fn transient(self) -> bool {
        matches!(
            self,
            Self::Connect
                | Self::Disconnected
                | Self::Idle
                | Self::SubscriptionTimeout
                | Self::Provider(406 | 500)
        )
    }
    fn sealable_interruption(self) -> bool {
        matches!(self, Self::Disconnected | Self::Idle)
    }
    fn storage(e: io::Error) -> Self {
        if e.kind() == io::ErrorKind::StorageFull {
            Self::Quota
        } else {
            Self::Storage
        }
    }
}
impl From<WireError> for Fault {
    fn from(e: WireError) -> Self {
        match e {
            WireError::Clock => Self::Clock,
            WireError::Subscription => Self::Subscription,
            WireError::Recorder => Self::Storage,
            _ => Self::Protocol,
        }
    }
}

type View = Arc<Mutex<Status>>;

#[derive(Default)]
struct Status {
    phase: &'static str,
    reason: Option<&'static str>,
    configured: bool,
    preflight: &'static str,
    preflight_ns: Option<u64>,
    preflight_reason: Option<&'static str>,
    preflight_code: Option<u16>,
    ack_counts: Value,
    primary_only: bool,
    ack_ns: Option<u64>,
    day: String,
    session: Option<Session>,
    attempts: u64,
    connection: Option<u64>,
    frames: u64,
    last_data: Option<u64>,
    last_quote: Option<u64>,
    last_observation: Option<u64>,
    stats: Value,
    sealed: u64,
    interrupted: u64,
    partial: u64,
}
impl Status {
    fn ready(&self) -> bool {
        self.configured && self.phase != "blocked"
    }
    fn begin_probe(&mut self) {
        self.phase = "preflight";
        self.preflight = "pending";
        self.preflight_ns = None;
        self.preflight_reason = None;
        self.preflight_code = None;
    }

    fn note_preflight(&mut self, result: Result<(), Fault>, now: u64) {
        if self.preflight != "pending" {
            return;
        }
        self.preflight_ns = Some(now);
        self.preflight = if result.is_ok() { "passed" } else { "failed" };
        if let Err(error) = result {
            self.preflight_reason = Some(error.name());
            if let Fault::Provider(code) = error {
                self.preflight_code = Some(code);
            }
        }
    }
    // Keep whitelisted lengths only. No provider response bodies are published.
    fn acknowledged(&mut self, raw: &[u8], now: u64) -> Result<(), Fault> {
        let [ack]: [Value; 1] = serde_json::from_slice(raw).map_err(|_| Fault::Subscription)?;
        let mut counts = serde_json::Map::new();
        for field in [
            "quotes",
            "trades",
            "statuses",
            "lulds",
            "corrections",
            "cancelErrors",
        ] {
            let entries = ack[field].as_array().ok_or(Fault::Subscription)?;
            counts.insert(field.to_string(), Value::from(entries.len()));
        }
        self.primary_only = primary_only(raw);
        self.ack_counts = Value::Object(counts);
        self.ack_ns = Some(now);
        self.preflight_ns = Some(now);
        self.preflight_code = None;
        self.preflight = if self.primary_only {
            "primary_only"
        } else {
            "passed"
        };
        self.preflight_reason = self.primary_only.then_some("limited_coverage");
        Ok(())
    }
    fn reset_segment(&mut self) {
        self.connection = None;
        self.frames = 0;
        self.last_data = None;
        self.last_quote = None;
        self.last_observation = None;
        self.stats = Value::Null;
    }
    fn snapshot(&self, now: u64) -> Value {
        let live = self.phase == "observing" && !self.primary_only;
        let recent = |at: Option<u64>| {
            self.phase == "observing"
                && at
                    .and_then(|ts| now.checked_sub(ts))
                    .is_some_and(|age| age <= 15 * SECOND)
        };
        let feed_ready = live && recent(self.last_data);
        let stats = &self.stats;
        let spy_confirmed = live && stats["spy_trading_confirmed"] == true;
        let confirmed = if live {
            stats["trading_confirmed"].as_u64().unwrap_or(0)
        } else {
            0
        };
        let mut status = json!({
            "service":"aranzal", "mode":"paper_observer",
            "revision":option_env!("LAB_GIT_SHA").unwrap_or("unknown"),
            "ready":self.ready(), "phase":self.phase, "reason":self.reason,
            "credentials_configured":self.configured, "feed":"iex","coverage":"single_venue",
            "transport":"shared_iex", "authenticated":false, "relay_connected":matches!(self.phase,"subscribing"|"subscribed"|"observing"),
            "subscribed":!self.primary_only && matches!(self.phase,"subscribed"|"observing"),
            "primary_only":self.primary_only,
            "feed_ready":feed_ready, "capture_ready":feed_ready && self.frames>0,
            "spy_trading_confirmed":spy_confirmed, "trading_confirmed":confirmed,
            "warm":feed_ready && recent(self.last_quote) && recent(self.last_observation) && spy_confirmed && confirmed>=10,
            "model":"untrained_rules", "model_loaded":false,
            "trading_enabled":false, "orders_enabled":false,
            "session_date":self.day, "session_open_ns":self.session.map(|s|s.open),
            "session_close_ns":self.session.map(|s|s.close),
            "connection_ns":self.connection, "late_start":self.connection.zip(self.session).is_some_and(|(t,s)|t>=s.open),
            "symbols":STREAM_SYMBOLS.len(), "attempts":self.attempts, "frames":self.frames,
            "last_frame_ns":self.last_data, "last_quote_ns":self.last_quote,
            "last_observation_ns":self.last_observation, "capture_limit_bytes":CAPTURE_BYTES,
            "sealed_segments":self.sealed, "interrupted_segments":self.interrupted,
            "partial_segments":self.partial,
            "messages":stats["messages"].as_u64().unwrap_or(0), "observed":stats["observed"].as_u64().unwrap_or(0),
            "eligible":stats["eligible"].as_u64().unwrap_or(0),
        });
        status["diagnostic_capture_ready"] =
            (self.primary_only && self.frames > 0 && recent(self.last_data)).into();
        status["preflight"] = self.preflight.into();
        status["preflight_ns"] = self.preflight_ns.into();
        status["preflight_reason"] = self.preflight_reason.into();
        status["preflight_provider_code"] = self.preflight_code.into();
        status["ack_counts"] = self.ack_counts.clone();
        status["ack_ns"] = self.ack_ns.into();
        status
    }
}

// Status must describe only the durable prefix, even while appends continue.
struct Checkpoint {
    task: tokio::task::JoinHandle<()>,
    stats: Value,
    frames: u64,
    last_data: Option<u64>,
    last_quote: Option<u64>,
    last_observation: Option<u64>,
}

struct Observer<C> {
    clock: C,
    view: View,
    directory: PathBuf,
    recorder: Option<Recorder>,
}
impl<C: Fn() -> u64> Observer<C> {
    fn status(&self) -> std::sync::MutexGuard<'_, Status> {
        self.view.lock().unwrap_or_else(|e| e.into_inner())
    }

    async fn seal(&mut self) -> Result<(), Fault> {
        self.finish_segment(false).await
    }

    async fn seal_interrupted(&mut self) -> Result<(), Fault> {
        self.finish_segment(true).await
    }

    async fn finish_segment(&mut self, interrupted: bool) -> Result<(), Fault> {
        if let Some(record) = self.recorder.take() {
            let outcome = tokio::task::spawn_blocking(move || record.finish())
                .await
                .map_err(|_| {
                    self.status().partial += 1;
                    Fault::Storage
                })?;
            match outcome {
                Ok(_) => {
                    let mut view = self.status();
                    view.sealed += 1;
                    if interrupted {
                        view.interrupted += 1;
                    }
                }
                Err(e) => {
                    self.status().partial += 1;
                    return Err(Fault::storage(e));
                }
            }
        }
        Ok(())
    }

    // A failure never publishes the affected file. A new segment must receive
    // fresh upstream subscription, trading status, quotes and history.
    async fn interrupt(&mut self, reason: Fault) -> Fault {
        if let Some(mut record) = self.recorder.take() {
            self.status().partial += 1;
            if !matches!(reason, Fault::Quota | Fault::Storage) {
                match tokio::task::spawn_blocking(move || record.checkpoint()).await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => return Fault::storage(e),
                    Err(_) => return Fault::Storage,
                }
            }
        }
        reason
    }

    async fn monitor(&mut self) -> Result<(), Fault> {
        self.monitor_with(socket::connect, sleep).await
    }

    async fn monitor_with<S, D, DFut, W, WFut>(
        &mut self,
        mut dial: D,
        mut wait: W,
    ) -> Result<(), Fault>
    where
        S: AsyncRead + AsyncWrite + Unpin,
        D: FnMut() -> DFut,
        DFut: Future<Output = Result<WebSocketStream<S>, Fault>>,
        W: FnMut(Duration) -> WFut,
        WFut: Future<Output = ()>,
    {
        let mut previous = 0;
        let mut streak = 0_u32;
        loop {
            let now = (self.clock)();
            if now == 0 || now < previous {
                return Err(Fault::Clock);
            }
            previous = now;
            let (date, session) = calendar(now)?;
            {
                let mut view = self.status();
                let day = date.to_string();
                if view.day != day {
                    view.day = day;
                    view.attempts = 0;
                    view.reason = None;
                    view.session = session;
                    view.reset_segment();
                    streak = 0;
                }
            }
            let current = session.filter(|s| in_window(*s, now));
            if current.is_none() && !matches!(self.status().preflight, "passed" | "primary_only") {
                self.status().begin_probe();
                let result = match dial().await {
                    Ok(mut ws) => self.probe(&mut ws).await,
                    Err(e) => Err(e),
                };
                self.status().note_preflight(result, (self.clock)());
                if let Err(fault) = result
                    && !fault.transient()
                {
                    return Err(fault);
                }
                // The reader and its relay may be promoted in either order. This
                // private probe never takes an extra Alpaca connection.
                if result.is_err() {
                    self.status().phase = "market_closed";
                    let next = (self.clock)();
                    let delay = session
                        .filter(|s| next < s.close)
                        .map_or(60 * SECOND, |s| (s.open - START_EARLY).saturating_sub(next));
                    wait(Duration::from_nanos(delay.min(60 * SECOND))).await;
                }
                // The session may have opened during the probe. Never run two
                // connections at once.
                continue;
            }
            let Some(session) = current else {
                self.status().phase = "market_closed";
                // After the startup check, wait for the next capture window.
                // Recheck the calendar after a wall-clock correction.
                let delay = session.map_or(3600 * SECOND, |s| {
                    (s.open - START_EARLY)
                        .checked_sub(now)
                        .unwrap_or(3600 * SECOND)
                });
                wait(Duration::from_nanos(delay.min(3600 * SECOND))).await;
                continue;
            };
            {
                let mut view = self.status();
                view.attempts = view.attempts.saturating_add(1);
                view.phase = "connecting";
                view.reason = None;
                view.reset_segment();
            }
            let (result, sustained) = self.connect_with(&mut dial, date, session).await;
            let Err(err) = result else {
                self.seal().await?;
                streak = 0;
                continue;
            };
            self.status().note_preflight(Err(err), (self.clock)());
            let fault = if err.sealable_interruption() {
                {
                    let mut s = self.status();
                    s.phase = "sealing";
                    s.reason = Some(err.name());
                }
                self.seal_interrupted().await?;
                err
            } else {
                self.interrupt(err).await
            };
            if !fault.transient() {
                return Err(fault);
            }
            streak = if sustained {
                1
            } else {
                streak.saturating_add(1)
            };
            self.status().reason = Some(fault.name());
            let delay = retry_delay(fault, streak, session, (self.clock)());
            if !delay.is_zero() {
                self.status().phase = "backoff";
                wait(delay).await;
            }
        }
    }

    // Closed-market startup checks the real shared subscription but creates
    // neither a trading session nor a recorder and never reads a data batch.
    async fn probe<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        ws: &mut WebSocketStream<S>,
    ) -> Result<(), Fault> {
        let names = STREAM_SYMBOLS.map(String::from);
        let result = async {
            let response = subscription_ack(ws).await?;
            let at = (self.clock)();
            let raw = response.into_data();
            if !subscribed(&raw, &names) && !primary_only(&raw) {
                return Err(socket::reported(&raw, Fault::Subscription));
            }
            self.status().acknowledged(&raw, at)
        }
        .await;
        let _ = timeout(Duration::from_secs(2), ws.close(None)).await;
        result
    }

    async fn connect_with<S, D, DFut>(
        &mut self,
        dial: &mut D,
        date: NaiveDate,
        session: Session,
    ) -> (Result<(), Fault>, bool)
    where
        S: AsyncRead + AsyncWrite + Unpin,
        D: FnMut() -> DFut,
        DFut: Future<Output = Result<WebSocketStream<S>, Fault>>,
    {
        let mut ws = match dial().await {
            Ok(ws) => ws,
            Err(e) => return (Err(e), false),
        };
        let connection = (self.clock)();
        if connection >= session.close {
            return (Ok(()), false);
        }
        if connection < session.open - START_EARLY {
            return (Err(Fault::Clock), false);
        }
        {
            let mut s = self.status();
            s.phase = "subscribing";
            s.connection = Some(connection);
        }
        let symbols = STREAM_SYMBOLS.map(String::from);
        let mut wire = match IexWire::new(IEX_RELAY_URL, connection, session, &symbols, &LOTS) {
            Ok(wire) => wire,
            Err(e) => return (Err(e.into()), false),
        };
        let result = self
            .stream(&mut ws, &mut wire, connection, date, session, &symbols)
            .await;
        wire.disconnect();
        let sustained =
            self.recorder.is_some() && (self.clock)().saturating_sub(connection) >= STABLE_STREAM;
        (result, sustained)
    }

    async fn stream<S: AsyncRead + AsyncWrite + Unpin>(
        &mut self,
        ws: &mut WebSocketStream<S>,
        wire: &mut IexWire,
        connection: u64,
        date: NaiveDate,
        session: Session,
        symbols: &[String],
    ) -> Result<(), Fault> {
        let raw = subscription_ack(ws).await?;
        let ack = (self.clock)();
        if ack < connection {
            return Err(Fault::Clock);
        }
        if ack >= session.close {
            return Ok(());
        }
        let bytes = raw.into_data();
        let diagnostic = primary_only(&bytes);
        if diagnostic {
            wire.primary_ack(connection, ack, &bytes)?;
        } else if wire
            .push(connection, ack, &bytes)
            .map_err(|e| socket::reported(&bytes, e.into()))?
            .is_some()
        {
            return Err(Fault::Subscription);
        }
        self.status().acknowledged(&bytes, ack)?;
        self.status().phase = "subscribed";
        // Partial coverage is an isolated recorder. It never constructs a decision engine.
        let mut engine = if diagnostic {
            None
        } else {
            let gate = Gate::load("rules", &[], session, 120).map_err(|_| Fault::Engine)?;
            Some(
                FrameEngine::new(session, symbols.len(), gate, Arm::Union)
                    .map_err(|_| Fault::Engine)?,
            )
        };
        let mut messages = 0_u64;
        let mut watchdog = interval(Duration::from_secs(1));
        watchdog.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut last = Instant::now();
        let mut frames = 0;
        let mut last_data = None;
        let mut last_quote = None;
        let mut last_observation = None;
        let mut pending = None::<Checkpoint>;
        let mut paused = false;
        loop {
            let received = tokio::select! {
                biased;
                result = async {
                    match &mut pending {
                        Some(cp) => (&mut cp.task).await,
                        None => future::pending().await,
                    }
                } => {
                    result.map_err(|_| Fault::Storage)?;
                    self.recorder.as_mut().ok_or(Fault::Storage)?
                        .complete_checkpoint().map_err(Fault::storage)?;
                    let cp = pending.take().ok_or(Fault::Storage)?;
                    paused = false;
                    let mut state = self.status();
                    state.stats = cp.stats;
                    state.frames = cp.frames;
                    state.last_data = cp.last_data;
                    state.last_quote = cp.last_quote;
                    state.last_observation = cp.last_observation;
                    state.phase = "observing";
                    continue;
                }
                _=watchdog.tick()=>None,
                frame=socket::receive(ws), if !paused =>Some(frame),
            };
            // Stamp the completed message before decoding, file work or scoring.
            let at = (self.clock)();
            if at < last_data.unwrap_or(connection) {
                return Err(Fault::Clock);
            }
            if at >= session.close {
                return Ok(());
            }
            // Test deliveries too. A packet between watchdog ticks cannot
            // bridge an idle gap that would invalidate replay coverage.
            if last.elapsed() >= IDLE
                || last_data.is_some_and(|t| at - t >= aranzal::session::MAX_IDLE_NS)
            {
                return Err(Fault::Idle);
            }
            let Some(received) = received else {
                if pending.is_some() {
                    // Slow storage gets at most one interval of additional appends.
                    paused = true;
                } else if let Some(record) = self.recorder.as_mut()
                    && record.dirty()
                {
                    pending = Some(Checkpoint {
                        task: record.start_checkpoint().map_err(Fault::storage)?,
                        stats: engine
                            .as_ref()
                            .map_or_else(|| json!({"messages":messages}), |e| e.stats()),
                        frames,
                        last_data,
                        last_quote,
                        last_observation,
                    });
                }
                continue;
            };
            let bytes = received?.into_data();
            let frame = wire
                .push(connection, at, &bytes)
                .map_err(|e| socket::reported(&bytes, e.into()))?
                .ok_or(Fault::Subscription)?;
            if self.recorder.is_none() {
                let hour = DateTime::from_timestamp_nanos(session.close as i64)
                    .with_timezone(&New_York)
                    .hour();
                let create = if diagnostic {
                    Recorder::create_primary
                } else {
                    Recorder::create
                };
                self.recorder = Some(
                    create(
                        &self.directory,
                        &date.to_string(),
                        hour,
                        symbols,
                        &LOTS,
                        connection,
                        CAPTURE_BYTES,
                    )
                    .map_err(Fault::storage)?,
                );
            }
            self.recorder
                .as_mut()
                .ok_or(Fault::Storage)?
                .append(&frame)
                .map_err(Fault::storage)?;
            if let Some(engine) = &mut engine {
                let observed = engine.observed();
                engine
                    .push(frame.seq, at, frame.events)
                    .map_err(|_| Fault::Engine)?;
                if engine.observed() > observed {
                    last_observation = Some(at);
                }
            } else {
                messages += frame.events.len() as u64;
            }
            last = Instant::now();
            frames = frame.seq;
            last_data = Some(at);
            if frame
                .events
                .iter()
                .any(|e| matches!(e.kind, Kind::Quote(_)))
            {
                last_quote = Some(at);
            }
            if frames % 64 == 0 {
                tokio::task::yield_now().await;
            }
        }
    }
}

async fn subscription_ack<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<Message, Fault> {
    timeout(Duration::from_secs(10), socket::receive(ws))
        .await
        .map_err(|_| Fault::SubscriptionTimeout)?
}

// Private-relay reconnects never open a new upstream Alpaca connection.
// Recover quickly across relay restarts, cap sustained flaps, and never sleep past close.
fn retry_delay(fault: Fault, streak: u32, session: Session, now: u64) -> Duration {
    let idx = usize::try_from(streak.saturating_sub(1)).unwrap_or(usize::MAX);
    let secs = if fault == Fault::Provider(406) {
        PROVIDER_LIMIT_DELAYS_SECS[idx.min(PROVIDER_LIMIT_DELAYS_SECS.len() - 1)]
    } else {
        RETRY_DELAYS_SECS[idx.min(RETRY_DELAYS_SECS.len() - 1)]
    };
    Duration::from_secs(secs).min(Duration::from_nanos(session.close.saturating_sub(now)))
}
fn in_window(session: Session, now: u64) -> bool {
    (session.open - START_EARLY..session.close).contains(&now)
}
fn calendar(now: u64) -> Result<(NaiveDate, Option<Session>), Fault> {
    let at = i64::try_from(now).map_err(|_| Fault::Clock)?;
    let date = DateTime::from_timestamp_nanos(at)
        .with_timezone(&New_York)
        .date_naive();
    Ok((date, regular(date).map_err(|_| Fault::Calendar)?))
}

async fn run(
    listener: TcpListener,
    credentials: Result<Option<Credentials>, &'static str>,
    root: PathBuf,
    stop: impl Future<Output = ()>,
) -> io::Result<()> {
    let mut status = Status::default();
    let active = match credentials {
        Ok(Some(keys)) => {
            status.configured = true;
            status.phase = "starting";
            status.preflight = "pending";
            drop(keys);
            true
        }
        Ok(None) => {
            status.phase = "unconfigured";
            status.preflight = "unconfigured";
            status.reason = Some("missing_paper_credentials");
            false
        }
        Err(reason) => {
            status.phase = "blocked";
            status.preflight = "unconfigured";
            status.reason = Some(reason);
            false
        }
    };
    let view = Arc::new(Mutex::new(status));
    let mut observer = Observer {
        clock: now_ns,
        view: view.clone(),
        directory: root.join("captures"),
        recorder: None,
    };
    let result = tokio::select! {
        _=stop=>Ok(()),
        r=http::listen(listener,view)=>r,
        _=async {
            if active && let Err(fault)=observer.monitor().await {
                let mut s=observer.status();
                s.phase="blocked";
                s.reason=Some(fault.name());
            }
            future::pending::<()>().await
        }=>unreachable!(),
    };
    observer
        .seal()
        .await
        .map_err(|_| io::Error::other("capture finalization failed"))?;
    result
}

pub fn serve() -> io::Result<()> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut terminate = signal(SignalKind::terminate())?;
            let mut interrupt = signal(SignalKind::interrupt())?;
            let stop = async move {
                tokio::select! { _=terminate.recv()=>{}, _=interrupt.recv()=>{} }
            };
            let keys = Credentials::from_env();
            let listener = TcpListener::bind(("0.0.0.0", 8080)).await?;
            run(listener, keys, super::state_dir(), stop).await
        })
}
