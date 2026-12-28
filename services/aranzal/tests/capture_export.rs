//! Exercise the installed command boundary without a shell, network or an active writer.
use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::symlink, process::Command};

#[test]
fn exports_only_an_exact_finalized_connection_and_checks_bytes() {
    let root = std::env::temp_dir().join(format!("aranzal-export-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let dir = root.join("captures");
    fs::create_dir(&dir).unwrap();
    let body = b"{\"date\":\"2026-12-07\",\"frames\":1,\"format\":\"aranzal-iex-1\",\"feed\":\"iex\"}\n{}\n";
    let original = dir.join("2026-12-07-123.iex.jsonl");
    fs::write(&original, body).unwrap();
    fs::write(dir.join("2026-12-07-122.iex.partial"), body).unwrap();
    symlink(&original, dir.join("2026-12-07-456.iex.jsonl")).unwrap();
    fs::write(dir.join("2026-12-08-789.iex.jsonl"), body).unwrap();
    let call = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aranzal"))
            .env_clear()
            .env("ARANZAL_STATE_DIR", &root)
            .arg("capture")
            .args(args)
            .output()
            .unwrap()
    };
    let list = call(&["2026-12-07"]);
    assert!(list.status.success());
    let listing: serde_json::Value = serde_json::from_slice(&list.stdout).unwrap();
    assert_eq!(listing["connection"], "123");
    let read = call(&["2026-12-07", "123"]);
    assert!(read.status.success());
    assert_eq!(read.stdout, body);
    let proof: serde_json::Value = serde_json::from_slice(&read.stderr).unwrap();
    assert_eq!(proof["sha256"], format!("{:x}", Sha256::digest(body)));
    assert_eq!(proof["bytes"], body.len());
    for args in [
        ["2026-12-07", "0123"],
        ["2026-12-07", "122"],
        ["2026-12-07", "456"],
        ["2026-12-07", "../123"],
        ["2026-12-08", "789"],
        ["../2026-12-07", "123"],
    ] {
        let bad = call(&args);
        assert!(!bad.status.success() && bad.stdout.is_empty());
    }
    fs::remove_dir_all(root).unwrap();
}
