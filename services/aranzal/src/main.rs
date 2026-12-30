#![forbid(unsafe_code)]
mod export;
mod service;
use aranzal::{
    MS, USD,
    iex::Capture,
    model::{Arm, Gate},
    replay::{Experiment, replay},
};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{File, OpenOptions},
    io::{self, BufWriter, Write},
    path::Path,
};

fn publish(
    dest: &str,
    run: impl FnOnce(&mut BufWriter<File>) -> io::Result<serde_json::Value>,
) -> io::Result<()> {
    let target = Path::new(dest);
    let mut temp = target.as_os_str().to_owned();
    temp.push(".partial");
    let temp = std::path::PathBuf::from(temp);
    use std::os::unix::fs::OpenOptionsExt;
    if target.exists() {
        return Err(io::Error::other("output exists"));
    }
    let mut out = BufWriter::new(
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)?,
    );
    let result = run(&mut out).and_then(|v| {
        out.flush()?;
        out.get_ref().sync_all()?;
        Ok(v)
    });
    drop(out);
    let mut value = match result {
        Ok(v) => v,
        Err(e) => {
            std::fs::remove_file(&temp)?;
            return Err(e);
        }
    };
    let mut hash = Sha256::new();
    std::io::copy(&mut File::open(&temp)?, &mut hash)?;
    value["output_sha256"] = format!("{:x}", hash.finalize()).into();
    std::fs::hard_link(&temp, target)?;
    std::fs::remove_file(temp)?;
    println!("{value}");
    Ok(())
}

fn number<T: std::str::FromStr>(s: &str) -> io::Result<T> {
    s.parse().map_err(|_| io::Error::other("invalid argument"))
}

fn state_dir() -> std::path::PathBuf {
    env::var_os("ARANZAL_STATE_DIR")
        .unwrap_or_else(|| "/var/lib/aranzal".into())
        .into()
}

fn main() -> io::Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    if args.first().is_some_and(|x| x == "capture") {
        return export::run(&args[1..]);
    }
    if args == ["serve"] {
        return service::serve();
    }
    if let [command, date, kind] = args.as_slice()
        && command == "history"
    {
        return service::history::run(date, kind);
    }
    let usage = "aranzal serve | history YYYY-MM-DD quotes|trades | capture DATE [CONNECTION] | iex CAPTURE SHA256 OUT ARM HOLD rules|fitted|grid [MODEL] | replay CAPTURE SHA256 OUT USD DELAY_MS REPORT_MS 1|2 ARM HOLD rules|fitted|grid [MODEL]";
    let [cmd, input, digest, out, tail @ ..] = args.as_slice() else {
        return Err(io::Error::other(usage));
    };
    let (params, config) = match (cmd.as_str(), tail) {
        ("iex", config) => (None, config),
        ("replay", [capital, delay, report, cost, config @ ..]) => {
            let millis = |s: &str| {
                number::<u64>(s)?
                    .checked_mul(MS)
                    .ok_or_else(|| io::Error::other("delay"))
            };
            let params = Experiment {
                capital: number::<i64>(capital)?
                    .checked_mul(USD)
                    .ok_or_else(|| io::Error::other("capital"))?,
                delay_ns: millis(delay)?,
                report_ns: millis(report)?,
                stress: match cost.as_str() {
                    "1" => false,
                    "2" => true,
                    _ => return Err(io::Error::other("cost multiplier")),
                },
            };
            (Some(params), config)
        }
        _ => return Err(io::Error::other(usage)),
    };
    let [arm, hold, mode, files @ ..] = config else {
        return Err(io::Error::other(usage));
    };
    let arm = match arm.as_str() {
        "union" => Arm::Union,
        "all" => Arm::All,
        "absorption" => Arm::Absorption,
        "continuation" => Arm::Continuation,
        "catch_up" => Arm::CatchUp,
        _ => {
            return Err(io::Error::other(
                "expected union, all, absorption, continuation or catch_up",
            ));
        }
    };
    let capture = Capture::new(File::open(input)?, digest)?;
    let (bytes, hash) = match (mode.as_str(), files) {
        ("rules", []) => (Vec::new(), None),
        ("fitted" | "grid", [path]) => {
            let bytes = std::fs::read(path)?;
            let hash = format!("{:x}", Sha256::digest(&bytes));
            (bytes, Some(hash))
        }
        _ => return Err(io::Error::other(usage)),
    };
    let gate =
        Gate::load(mode, &bytes, capture.session(), number(hold)?).map_err(io::Error::other)?;
    publish(out, |sink| {
        let mut result = match params {
            Some(p) => replay(capture, sink, p, gate, arm)?,
            None => capture.decisions(sink, gate, arm)?,
        };
        result["policy"] = mode.to_string().into();
        result["model_sha256"] = hash.into();
        Ok(result)
    })
}
