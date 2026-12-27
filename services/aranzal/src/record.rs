//! One private JSONL capture per acknowledged IEX connection. Only an
//! explicitly finished segment is published. Never append across reconnects.
use crate::{
    iex_wire::{Frame, Source},
    session::Session,
};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Write},
    os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::mpsc,
};

const PREFIX: &str = "{\"frames\":";
fn budget(available: u64, bytes: u64) -> io::Result<u64> {
    available
        .checked_sub(bytes)
        .ok_or_else(|| io::Error::new(io::ErrorKind::StorageFull, "IEX capture budget exhausted"))
}

pub struct Recorder {
    source: Source,
    out: BufWriter<File>,
    directory: File,
    partial: PathBuf,
    final_path: PathBuf,
    remaining: u64,
    frames: u64,
    durable: u64,
    pending: Option<mpsc::Receiver<io::Result<u64>>>,
    failed: bool,
}

impl Recorder {
    /// max_bytes covers all regular files in this dedicated single-writer directory.
    pub fn create(
        directory: &Path,
        date: &str,
        close_hour: u32,
        symbols: &[String],
        lot_sizes: &[Option<u32>],
        connection_id: u64,
        max_bytes: u64,
    ) -> io::Result<Self> {
        Self::segment::<false>(
            directory,
            date,
            close_hour,
            symbols,
            lot_sizes,
            connection_id,
            max_bytes,
        )
    }

    /// Only accepts the diagnostic subset and cannot produce a replayable recording.
    pub fn create_primary(
        directory: &Path,
        date: &str,
        close_hour: u32,
        symbols: &[String],
        lot_sizes: &[Option<u32>],
        connection_id: u64,
        max_bytes: u64,
    ) -> io::Result<Self> {
        Self::segment::<true>(
            directory,
            date,
            close_hour,
            symbols,
            lot_sizes,
            connection_id,
            max_bytes,
        )
    }

    fn segment<const PRIMARY: bool>(
        directory: &Path,
        date: &str,
        close_hour: u32,
        symbols: &[String],
        lot_sizes: &[Option<u32>],
        connection_id: u64,
        max_bytes: u64,
    ) -> io::Result<Self> {
        let session = Session::new(date, close_hour)?;
        if (PRIMARY && symbols != crate::session::STREAM_SYMBOLS)
            || date.len() != 10
            || !(10..=64).contains(&symbols.len())
            || symbols.len() != lot_sizes.len()
            || symbols.iter().any(|s| s.len() > 10)
        {
            return Err(io::Error::other("invalid capture metadata"));
        }
        let mut source = Source::new(connection_id, session, symbols, lot_sizes);
        source.primary = PRIMARY;
        let metadata = if PRIMARY {
            serde_json::json!({
                "format":"aranzal-iex-primary-1", "feed":"iex", "replayable":false,
                "date":date,"close_hour":close_hour,"symbols": crate::iex_wire::PRIMARY_QUOTES,
                "channels": {
                    "quotes":crate::iex_wire::PRIMARY_QUOTES,
                    "trades":["NVDA"],"corrections":["NVDA"],"cancelErrors":["NVDA"]
                }
            })
        } else {
            serde_json::json!({
                "format": "aranzal-iex-1",
                "feed": "iex",
                "date": date,
                "close_hour": close_hour,
                "symbols": symbols,
                "lot_sizes": lot_sizes,
                "channels": ["quotes","trades","statuses","lulds","corrections","cancelErrors"]
            })
        }
        .to_string();
        // Padded decimal count can be replaced without moving any frame, including its LF.
        let header = format!("{PREFIX}{:20},{}\n", 0, &metadata[1..]);
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)?;
        let lock = File::open(directory)?;
        lock.try_lock()
            .map_err(|_| io::Error::other("cannot lock IEX capture directory"))?;
        let mut remaining = budget(max_bytes, header.len() as u64)?;
        for entry in directory.read_dir()? {
            let meta = entry?.metadata()?;
            if meta.is_file() {
                remaining = budget(remaining, meta.len())?;
            }
        }
        let suffix = if PRIMARY { "iex-primary" } else { "iex" };
        let final_path = directory.join(format!("{date}-{connection_id}.{suffix}.jsonl"));
        let partial = final_path.with_extension("partial");
        if final_path.try_exists()? {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "IEX capture already exists",
            ));
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&partial)?;
        file.write_all(header.as_bytes())?;
        file.sync_all()?;
        lock.sync_all()?;
        Ok(Self {
            source,
            out: BufWriter::new(file),
            directory: lock,
            partial,
            final_path,
            remaining,
            frames: 0,
            durable: 0,
            pending: None,
            failed: false,
        })
    }

    /// Append only complete validated data deliveries. Errors permanently poison the segment.
    pub fn append(&mut self, frame: &Frame<'_>) -> io::Result<()> {
        self.begin()?;
        if self.frames.checked_add(1) != Some(frame.seq)
            || frame.source.connection != self.source.connection
            || frame.source.primary != self.source.primary
            || (self.frames == 0 && *frame.source != self.source)
        {
            return Err(io::Error::other("IEX capture discontinuity"));
        }
        self.remaining = budget(self.remaining, frame.line_len as u64)?;
        frame.write_to(&mut self.out)?;
        self.frames = frame.seq;
        self.failed = false;
        Ok(())
    }
    fn begin(&mut self) -> io::Result<()> {
        if std::mem::replace(&mut self.failed, true) {
            return Err(io::Error::other("stopped IEX recorder"));
        }
        self.settle(false)
    }

    fn settle(&mut self, wait: bool) -> io::Result<()> {
        if let Some(done) = &self.pending {
            let result = if wait {
                done.recv().map_err(|_| mpsc::TryRecvError::Disconnected)
            } else {
                done.try_recv()
            };
            match result {
                Ok(durable) => self.durable = durable?,
                Err(mpsc::TryRecvError::Empty) => return Ok(()),
                Err(_) => return Err(io::Error::other("IEX checkpoint stopped")),
            }
            self.pending = None;
        }
        Ok(())
    }

    pub fn dirty(&self) -> bool {
        self.frames != self.durable
    }

    /// Freeze the prefix. The appender retains the cursor, quota and frame sequence.
    /// The task signals completion. Its result remains here even if the service is cancelled.
    pub fn start_checkpoint(&mut self) -> io::Result<tokio::task::JoinHandle<()>> {
        self.begin()?;
        if self.pending.is_some() {
            return Err(io::Error::other("overlapping IEX checkpoints"));
        }
        let pool = tokio::runtime::Handle::try_current().map_err(io::Error::other)?;
        self.out.flush()?;
        let file = self.out.get_ref().try_clone()?;
        let frames = self.frames;
        // A one-slot result survives cancellation of the task handle. Finalization
        // can drain it synchronously without running the socket event loop.
        let (tx, rx) = mpsc::sync_channel(1);
        let task = pool.spawn_blocking(move || {
            let _ = tx.send(sync_prefix(&file, frames));
        });
        self.pending = Some(rx);
        self.failed = false;
        Ok(task)
    }

    pub fn complete_checkpoint(&mut self) -> io::Result<()> {
        self.begin()?;
        self.settle(true)?;
        self.failed = false;
        Ok(())
    }

    /// A synchronous checkpoint or shutdown first drains any outstanding prefix.
    pub fn checkpoint(&mut self) -> io::Result<()> {
        self.begin()?;
        self.settle(true)?;
        if self.dirty() {
            self.out.flush()?;
            self.durable = sync_prefix(self.out.get_ref(), self.frames)?;
        }
        self.failed = false;
        Ok(())
    }

    /// Publish without overwriting any prior recording, even if another process created the name.
    pub fn finish(mut self) -> io::Result<PathBuf> {
        if self.frames == 0 {
            return Err(io::Error::other("empty IEX capture"));
        }
        self.checkpoint()?;
        fs::hard_link(&self.partial, &self.final_path)?;
        self.directory.sync_all()?;
        fs::remove_file(&self.partial)?;
        self.directory.sync_all()?;
        Ok(std::mem::take(&mut self.final_path))
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        // Wait for outstanding I/O before releasing the single-writer directory lock.
        let _ = self.settle(true);
    }
}

fn sync_prefix(file: &File, frames: u64) -> io::Result<u64> {
    // Newer body bytes can also reach disk. Only name the already flushed prefix.
    file.sync_data()?;
    let mut count = [0; 20];
    write!(&mut count[..], "{frames:20}")?;
    file.write_all_at(&count, PREFIX.len() as u64)?;
    file.sync_data()?;
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        iex_wire::{IEX_RELAY_URL, IexWire},
        session::SYMBOLS,
    };
    use serde_json::{Value, json};
    use std::{
        os::unix::fs::PermissionsExt,
        sync::atomic::{AtomicU64, Ordering},
        time::SystemTime,
    };

    const DATE: &str = "2025-11-03";
    const T: u64 = 1_762_180_200_123_456_789;
    const DATA:&[u8]=br#"[{"T":"q","S":"SPY","t":"2025-11-03T14:30:00.123456789Z","z":"B","bp":502.345600,"ap":502.35,"bx":"V","ax":"V","bs":10,"as":20,"c":["R"]}]"#;
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let serial = NEXT.fetch_add(1, Ordering::Relaxed);
            let suffix = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "iex-record-{}-{suffix}-{serial}",
                std::process::id()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn writer(&self, id: u64, max: u64) -> io::Result<Recorder> {
            Recorder::create(
                &self.0,
                DATE,
                16,
                &SYMBOLS.map(String::from),
                &[None; SYMBOLS.len()],
                id,
                max,
            )
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn ready(id: u64) -> IexWire {
        let names = SYMBOLS.map(String::from);
        let mut w = IexWire::new(
            IEX_RELAY_URL,
            id,
            Session::new(DATE, 16).unwrap(),
            &names,
            &[None; SYMBOLS.len()],
        )
        .unwrap();
        let ack = json!([{"T":"subscription","quotes":names,"trades":names,"statuses":names,"lulds":names,"corrections":names,"cancelErrors":names}]);
        assert!(w.push(id, T, ack.to_string().as_bytes()).unwrap().is_none());
        w
    }
    fn append(out: &mut Recorder, wire: &mut IexWire, id: u64) -> io::Result<()> {
        let frame = wire.push(id, T, DATA).unwrap().unwrap();
        out.append(&frame)
    }
    #[test]
    fn checkpoint_then_publish_complete_data_without_control_messages() {
        let dir = Temp::new();
        let mut out = dir.writer(1, 1 << 20).unwrap();
        assert!(dir.writer(2, 1 << 20).is_err());
        let mut wire = ready(1);
        append(&mut out, &mut wire, 1).unwrap();
        out.checkpoint().unwrap();
        let p = out.partial.clone();
        assert!(!out.final_path.exists());
        let text = fs::read_to_string(&p).unwrap();
        assert!(text.contains("\"frames\":                   1,"));
        for _ in 1..10 {
            append(&mut out, &mut wire, 1).unwrap();
        }
        let path = out.finish().unwrap();
        assert_eq!(path, dir.0.join(format!("{DATE}-1.iex.jsonl")));
        assert!(!p.exists());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let text = fs::read_to_string(&path).unwrap();
        let mut lines = text.lines();
        let head: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(head["format"], "aranzal-iex-1");
        assert_eq!(head["feed"], "iex");
        assert_eq!(head["frames"], 10);
        assert_eq!(head["symbols"], json!(SYMBOLS));
        assert_eq!(head["channels"].as_array().unwrap().len(), 6);
        assert_eq!(lines.clone().count(), 10);
        for (i, line) in lines.enumerate() {
            assert_eq!(
                line,
                format!(
                    "{{\"seq\":{},\"received_ns\":{T},\"frame\":{}}}",
                    i + 1,
                    std::str::from_utf8(DATA).unwrap()
                )
            );
        }
        assert!(dir.writer(1, 1 << 20).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
    }
    #[test]
    fn quota_includes_existing_file_and_errors_prohibit_publication() {
        let dir = Temp::new();
        let mut a = dir.writer(1, 1 << 20).unwrap();
        append(&mut a, &mut ready(1), 1).unwrap();
        let size = fs::metadata(a.finish().unwrap()).unwrap().len();
        let mut b = dir.writer(2, 2 * size - 1).unwrap();
        let path = b.final_path.clone();
        assert_eq!(
            append(&mut b, &mut ready(2), 2).unwrap_err().kind(),
            io::ErrorKind::StorageFull
        );
        assert!(b.checkpoint().is_err());
        assert!(b.finish().is_err() && !path.exists());
        assert!(dir.writer(3, 2 * size - 1).is_err());
    }
    #[test]
    fn deny_replayed_or_discontinuous_connections_and_partial_reuse() {
        let dir = Temp::new();
        let mut out = dir.writer(1, 1 << 20).unwrap();
        append(&mut out, &mut ready(1), 1).unwrap();
        let p = out.partial.clone();
        assert!(append(&mut out, &mut ready(1), 1).is_err());
        assert!(out.finish().is_err() && p.exists());
        assert!(dir.writer(1, 1 << 20).is_err());
        let mut second = dir.writer(2, 1 << 20).unwrap();
        assert!(append(&mut second, &mut ready(3), 3).is_err());
        assert!(second.finish().is_err());
    }
    #[test]
    fn first_frame_must_match_the_entire_header() {
        let dir = Temp::new();
        let mut out = Recorder::create(
            &dir.0,
            DATE,
            13,
            &SYMBOLS.map(String::from),
            &[None; SYMBOLS.len()],
            1,
            1 << 20,
        )
        .unwrap();
        assert!(append(&mut out, &mut ready(1), 1).is_err());
        assert!(out.finish().is_err());
        let mut names = SYMBOLS.map(String::from);
        names.swap(1, 2);
        let mut mismatch =
            Recorder::create(&dir.0, DATE, 16, &names, &[None; SYMBOLS.len()], 2, 1 << 20).unwrap();
        assert!(append(&mut mismatch, &mut ready(2), 2).is_err());
    }
    #[test]
    fn publish_race_cannot_replace_an_existing_capture() {
        let dir = Temp::new();
        let mut out = dir.writer(1, 1 << 20).unwrap();
        append(&mut out, &mut ready(1), 1).unwrap();
        let path = out.final_path.clone();
        fs::write(&path, b"existing").unwrap();
        assert!(out.finish().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"existing");
    }

    #[tokio::test]
    async fn deferred_count_never_advertises_concurrent_appends_and_finish_drains() {
        let dir = Temp::new();
        let mut out = dir.writer(1, 1 << 20).unwrap();
        let mut wire = ready(1);
        append(&mut out, &mut wire, 1).unwrap();
        let ready = out.start_checkpoint().unwrap();
        // Spill many more buffers while the worker owns only the first count.
        for _ in 1..512 {
            append(&mut out, &mut wire, 1).unwrap();
        }
        ready.await.unwrap();
        out.complete_checkpoint().unwrap();
        let partial = fs::read_to_string(&out.partial).unwrap();
        assert!(partial.starts_with(&format!("{PREFIX}{:20},", 1)));
        assert!(partial.lines().count() > 2);
        // Session cancellation can drop the notification before the worker completes.
        drop(out.start_checkpoint().unwrap());
        append(&mut out, &mut wire, 1).unwrap();
        let body = fs::read_to_string(out.finish().unwrap()).unwrap();
        assert!(body.starts_with(&format!("{PREFIX}{:20},", 513)));
        assert_eq!(body.lines().count(), 514);
        for (n, line) in body.lines().skip(1).enumerate() {
            let value: Value = serde_json::from_str(line).unwrap();
            assert_eq!(value["seq"], n + 1);
            assert_eq!(value["received_ns"], T);
        }
    }

    #[tokio::test]
    async fn failed_deferred_count_write_poisoning_survives_notification_loss() {
        for cancel in [false, true] {
            let dir = Temp::new();
            let mut out = dir.writer(1, 1 << 20).unwrap();
            let mut wire = ready(1);
            append(&mut out, &mut wire, 1).unwrap();
            out.out.flush().unwrap();
            // A read-only descriptor cannot publish the count.
            out.out = BufWriter::new(File::open(&out.partial).unwrap());
            let (partial, published) = (out.partial.clone(), out.final_path.clone());
            let done = out.start_checkpoint().unwrap();
            if cancel {
                drop(done);
            } else {
                done.await.unwrap();
                assert!(out.complete_checkpoint().is_err());
                assert!(append(&mut out, &mut wire, 1).is_err());
            }
            assert!(out.finish().is_err());
            assert!(!published.exists());
            assert!(
                fs::read_to_string(partial)
                    .unwrap()
                    .starts_with(&format!("{PREFIX}{:20},", 0))
            );
        }
    }
    #[test]
    fn primary_is_not_replayable_and_cannot_cross_a_recorder_boundary() {
        use crate::iex_wire::PRIMARY_FIXTURE;
        use sha2::{Digest, Sha256};
        let names = crate::session::STREAM_SYMBOLS.map(String::from);
        let lots = [None; crate::session::STREAM_SYMBOLS.len()];
        let quote = std::str::from_utf8(DATA)
            .unwrap()
            .replace("SPY", "AAPL")
            .replace(r#""B""#, r#""C""#);
        let wire = |primary: bool| {
            let mut w = IexWire::new(
                IEX_RELAY_URL,
                1,
                Session::new(DATE, 16).unwrap(),
                &names,
                &lots,
            )
            .unwrap();
            if primary {
                w.primary_ack(1, T, PRIMARY_FIXTURE).unwrap();
            } else {
                let full = json!([{"T":"subscription","quotes":names,"trades":names,"statuses":names,"lulds":names,"corrections":names,"cancelErrors":names}]);
                assert!(w.push(1, T, full.to_string().as_bytes()).unwrap().is_none());
            }
            w
        };
        let dir = Temp::new();
        let mut out =
            Recorder::create_primary(&dir.0, DATE, 16, &names, &lots, 1, 1 << 20).unwrap();
        let mut diag = wire(true);
        out.append(&diag.push(1, T, quote.as_bytes()).unwrap().unwrap())
            .unwrap();
        let path = out.finish().unwrap();
        assert_eq!(path, dir.0.join(format!("{DATE}-1.iex-primary.jsonl")));
        let data = fs::read(path).unwrap();
        let head: Value =
            serde_json::from_slice(data.split(|&b| b == b'\n').next().unwrap()).unwrap();
        assert_eq!(head["format"], "aranzal-iex-primary-1");
        assert_eq!(head["replayable"], false);
        assert_eq!(head["channels"]["trades"], json!(["NVDA"]));
        assert_eq!(
            head["channels"]["quotes"],
            json!(crate::iex_wire::PRIMARY_QUOTES)
        );
        let hash = format!("{:x}", Sha256::digest(&data));
        assert!(crate::iex::Capture::new(data.as_slice(), &hash).is_err());
        for primary in [true, false] {
            for late in [false, true] {
                let dir = Temp::new();
                let create = if primary {
                    Recorder::create_primary
                } else {
                    Recorder::create
                };
                let mut out = create(&dir.0, DATE, 16, &names, &lots, 1, 1 << 20).unwrap();
                let mut wrong = wire(!primary);
                if late {
                    let mut right = wire(primary);
                    out.append(&right.push(1, T, quote.as_bytes()).unwrap().unwrap())
                        .unwrap();
                    assert!(wrong.push(1, T, quote.as_bytes()).unwrap().is_some());
                }
                let bad = wrong.push(1, T, quote.as_bytes()).unwrap().unwrap();
                assert!(out.append(&bad).is_err());
                assert!(out.finish().is_err());
            }
        }
    }
}
