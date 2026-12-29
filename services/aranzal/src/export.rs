//! Local file export only. No credential access, observer startup or provider call.
use aranzal::session::regular;
use chrono::NaiveDate;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::fs::MetadataExt,
    time::{SystemTime, UNIX_EPOCH},
};

fn bad() -> io::Error {
    io::Error::other("invalid or unavailable sealed IEX segment")
}

pub fn run(args: &[String]) -> io::Result<()> {
    let [day, rest @ ..] = args else {
        return Err(bad());
    };
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").map_err(|_| bad())?;
    let session = regular(date)?.ok_or_else(bad)?;
    if *day != date.to_string()
        || SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| bad())?
            .as_nanos()
            < u128::from(session.close)
    {
        return Err(bad());
    }
    let dir = super::state_dir().join("captures");
    if !dir.symlink_metadata()?.is_dir() {
        return Err(bad());
    }
    let prefix = format!("{day}-");
    let suffix = ".iex.jsonl";
    let id = |s: &str| {
        s.parse::<u64>()
            .ok()
            .filter(|v| *v > 0 && v.to_string() == s)
    };
    let [conn] = rest else {
        if !rest.is_empty() {
            return Err(bad());
        }
        let mut found = Vec::new();
        for e in fs::read_dir(dir)? {
            let e = e?;
            let name = e.file_name();
            let Some(n) = name
                .to_str()
                .and_then(|s| s.strip_prefix(&prefix))
                .and_then(|s| s.strip_suffix(suffix))
                .and_then(id)
            else {
                continue;
            };
            let m = e.metadata()?;
            if m.is_file() && m.nlink() == 1 && m.len() > 0 {
                found.push((n, m.len()));
            }
        }
        found.sort_unstable();
        for (n, bytes) in found {
            println!(
                "{}",
                json!({"date":day,"connection":n.to_string(),"bytes":bytes})
            );
        }
        return Ok(());
    };
    let name = format!("{prefix}{}{suffix}", id(conn).ok_or_else(bad)?);
    let file = dir.join(&name);
    let m = file.symlink_metadata()?;
    if !m.is_file() || m.nlink() != 1 || m.len() == 0 {
        return Err(bad());
    }
    let mut f = BufReader::new(File::open(&file)?);
    let opened = f.get_ref().metadata()?;
    if (opened.dev(), opened.ino()) != (m.dev(), m.ino()) {
        return Err(bad());
    }
    let mut header = Vec::new();
    (&mut f).take(8192).read_until(b'\n', &mut header)?;
    let parsed: serde_json::Value = serde_json::from_slice(&header).map_err(|_| bad())?;
    if header.last() != Some(&b'\n')
        || parsed["date"] != *day
        || parsed["feed"] != "iex"
        || parsed["format"] != "aranzal-iex-1"
        || parsed["frames"].as_u64().unwrap_or_default() == 0
    {
        return Err(bad());
    }
    let mut output = io::stdout().lock();
    let mut hasher = Sha256::new();
    let mut bytes = 0;
    let remaining = m.len().checked_sub(header.len() as u64).ok_or_else(bad)?;
    let mut body = (&mut f).take(remaining);
    let mut chunk = header.as_slice();
    let mut buf = vec![0; 256 * 1024];
    while !chunk.is_empty() {
        output.write_all(chunk)?;
        hasher.update(chunk);
        bytes += chunk.len() as u64;
        let n = body.read(&mut buf)?;
        chunk = &buf[..n];
    }
    output.flush()?;
    let end = f.get_ref().metadata()?;
    if end.nlink() != 1
        || bytes != m.len()
        || bytes != end.len()
        || m.modified()? != end.modified()?
    {
        return Err(bad());
    }
    writeln!(
        io::stderr().lock(),
        "{}",
        json!({"date":day,"connection":conn,"bytes":bytes,"sha256":format!("{:x}",hasher.finalize())})
    )
}
