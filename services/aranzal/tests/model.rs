pub mod common;

use aranzal::{
    iex::Capture,
    model::{Arm, DIM, Gate, NAMES},
    session::Session,
};
use common::{DATE, Fixture, START, digest};
use serde_json::{Value, json};
use std::{fs, process::Command};

fn cutoff() -> u64 {
    Session::new("2019-03-27", 16).unwrap().close
}

fn linear() -> Value {
    let head = |intercept: f64| {
        json!({
            "kind":"linear","count":1000,"center":vec![0.;64],"scale":vec![1.;64],
            "weights":vec![0.;64],"intercept":intercept,
        })
    };
    json!({"version":"aranzal-iex-pressure-1","through":cutoff(),"names":NAMES.as_slice(),
        "n":1000,"hold":120,"heads":[head(1.25),head(0.625)]})
}

fn grid() -> Value {
    json!({"version":"aranzal-iex-grid-1","through_ns":cutoff(),
        "names":["cost_bps","relative_300s_z","lag_60s_bps","peer_ofi","ofi","burst"],
        "edges":[[-3,-2,-1],[-2,-1,0],[0,1,2],[-1,0,1],[-2,-1,1],[3,4,5]],
        "values":vec![[-1.,-1.];4096]})
}

fn load(kind: &str, doc: &Value) -> Result<Gate, &'static str> {
    Gate::load(
        kind,
        &serde_json::to_vec(doc).unwrap(),
        Session::new(DATE, 16).unwrap(),
        120,
    )
}

fn signal() -> Vec<u8> {
    let mut feed = Fixture::warm(START);
    feed.signal(START);
    feed.bytes()
}

fn score(input: &[u8], gate: Gate) -> Value {
    let mut out = Vec::new();
    let report = Capture::new(input, &digest(input))
        .unwrap()
        .decisions(&mut out, gate, Arm::All)
        .unwrap();
    let row: Value = serde_json::from_slice(&out).unwrap();
    let accepted = !row.get("choice").unwrap().is_null();
    assert_eq!(report["eligible"], 1);
    assert_eq!(report["accepted"], u8::from(accepted));
    assert_eq!(report["abstentions"], u8::from(!accepted));
    row
}

#[test]
fn linear_clips_inputs_and_requires_both_heads_to_be_profitable() {
    let input = signal();
    let mut doc = linear();
    assert_eq!(DIM, 64);
    assert_eq!(NAMES[20], "peers");
    doc["heads"][0]["weights"][20] = json!(0.25);
    let row = score(&input, load("fitted", &doc).unwrap());
    assert_eq!(row["vector"][20], 8.);
    assert_eq!(row["mask"], 0);
    assert_eq!(row["choice"]["sleeve"], "unfiltered");
    assert_eq!(row["heads"], json!([2.5, 0.625]));
    assert_eq!(row["choice"]["edge_bps"], 0.625);
    for (i, bias) in [(0, -1.25), (1, -0.01)] {
        let mut bad = doc.clone();
        bad["heads"][i]["intercept"] = json!(bias);
        let row = score(&input, load("fitted", &bad).unwrap());
        assert!(row["heads"][i].as_f64().unwrap() <= 0.);
        assert!(row["choice"].is_null());
    }
}

#[test]
fn grid_scores_the_paired_cell_and_places_ties_in_the_lower_bin() {
    let input = signal();
    let mut doc = grid();
    // Positive costs, zero relative move and lag, flat peers, rising bid size, two buyer prints.
    let key = 0b11_10_00_01_10_10;
    doc["values"][key] = json!([0.75, 1.5]);
    let row = score(&input, load("grid", &doc).unwrap());
    assert_eq!(row["heads"], json!([0.75, 1.5]));
    assert_eq!(row["choice"]["edge_bps"], 0.75);
    doc["values"][key] = json!([0.75, 0.]);
    let row = score(&input, load("grid", &doc).unwrap());
    assert_eq!(row["heads"], json!([0.75, 0.]));
    assert!(row["choice"].is_null());
}

#[test]
fn model_chronology_schema_and_horizon_must_match_the_session() {
    let day = Session::new(DATE, 16).unwrap();
    for (kind, time, model) in [
        ("fitted", "through", linear()),
        ("grid", "through_ns", grid()),
    ] {
        let bytes = serde_json::to_vec(&model).unwrap();
        assert!(Gate::load(kind, &bytes, day, 120).is_ok());
        for open in [cutoff() - 1, cutoff()] {
            assert!(Gate::load(kind, &bytes, Session { open, ..day }, 120).is_err());
        }
        for hold in [0, 30, 119, 300] {
            assert!(Gate::load(kind, &bytes, day, hold).is_err());
        }
        for (field, value) in [
            (time, json!(cutoff() - 1)),
            (time, json!(day.close)),
            ("version", json!("invalid")),
            ("names", json!(["price"])),
            ("in_sample", json!(true)),
        ] {
            let mut bad = model.clone();
            bad[field] = value;
            assert!(load(kind, &bad).is_err(), "{kind} {field}");
        }
    }
    for hold in [30, 120, 300] {
        assert!(Gate::load("rules", &[], day, hold).is_ok());
    }
    assert!(Gate::load("rules", b"{}", day, 120).is_err());
    assert!(Gate::load("rules", &[], day, 60).is_err());
}

#[test]
fn malformed_heads_and_cell_tables_fail_closed() {
    for (path, value) in [
        ("/n", json!(999)),
        ("/heads/0/count", json!(999)),
        ("/heads/0/scale/63", json!(0)),
        ("/heads/1/weights", json!(vec![0.; 63])),
        ("/heads/1/center", json!(vec![0.; 65])),
        ("/names/63", json!("wrong")),
    ] {
        let mut doc = linear();
        *doc.pointer_mut(path).unwrap() = value;
        assert!(load("fitted", &doc).is_err(), "{path}");
    }
    for (path, value) in [
        ("/values", json!(vec![[1., 1.]; 4095])),
        ("/values", json!(vec![[1., 1.]; 4097])),
        ("/values/4095", json!([1.])),
        ("/values/0", json!(1.)),
        ("/edges/5", json!([0., 2., 1.])),
    ] {
        let mut doc = grid();
        *doc.pointer_mut(path).unwrap() = value;
        assert!(load("grid", &doc).is_err(), "{path}");
    }
}

#[test]
fn boosted_heads_validate_forward_tree_edges_and_take_left_on_equality() {
    let leaf = |value: f64| json!({"feature":-1,"left":0,"right":0,"value":value});
    let tree =
        json!({"nodes":[{"feature":20,"left":1,"right":2,"value":8.},leaf(0.125),leaf(-0.125)]});
    let head = json!({"kind":"boosted","trees":vec![tree;64]});
    let mut doc = linear();
    doc["heads"][0] = head.clone();
    assert!(load("fitted", &doc).is_err());
    doc["heads"][1] = head;
    let row = score(&signal(), load("fitted", &doc).unwrap());
    assert_eq!(row["heads"], json!([8., 8.]));
    for (k, value) in [("left", 0), ("right", 1), ("feature", 64)] {
        let mut bad = doc.clone();
        bad["heads"][1]["trees"][63]["nodes"][0][k] = value.into();
        assert!(load("fitted", &bad).is_err());
    }
    doc["heads"][0]["trees"].as_array_mut().unwrap().pop();
    assert!(load("fitted", &doc).is_err());
}

#[test]
fn cli_checks_model_causality_and_capture_digest_before_publishing() {
    let root = std::env::temp_dir().join(format!("aranzal-iex-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let input = signal();
    let sha = digest(&input);
    fs::write(root.join("input"), input).unwrap();
    let run = |hash: &str, args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aranzal"))
            .current_dir(&root)
            .args(["iex", "input", hash, "out.jsonl"])
            .args(args)
            .output()
            .unwrap()
    };
    let fitted = &["all", "120", "fitted", "model"];
    let reject = |hash: &str| {
        assert!(!run(hash, fitted).status.success());
        assert!(!root.join("out.jsonl").exists());
        assert!(!root.join("out.jsonl.partial").exists());
    };
    let mut future = linear();
    future["through"] = json!(Session::new(DATE, 16).unwrap().close);
    fs::write(root.join("model"), future.to_string()).unwrap();
    reject(&sha);
    let good = serde_json::to_vec(&linear()).unwrap();
    fs::write(root.join("model"), &good).unwrap();
    reject(&"0".repeat(64));
    let output = run(&sha, fitted);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let data = fs::read(root.join("out.jsonl")).unwrap();
    let row: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(row["choice"]["edge_bps"], 0.625);
    let summary: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(summary["input_sha256"], sha);
    assert_eq!(summary["output_sha256"], digest(&data));
    assert_eq!(summary["model_sha256"], digest(&good));
    assert_eq!(summary["eligible"], 1);
    assert_eq!(summary["accepted"], 1);
    assert_eq!(summary["policy"], "fitted");
    assert!(!run(&sha, fitted).status.success());
    assert_eq!(fs::read(root.join("out.jsonl")).unwrap(), data);
    fs::remove_file(root.join("out.jsonl")).unwrap();

    let table = serde_json::to_vec(&grid()).unwrap();
    fs::write(root.join("model"), &table).unwrap();
    let output = run(&sha, &["all", "120", "grid", "model"]);
    assert!(output.status.success());
    let summary: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(summary["model_sha256"], digest(&table));
    assert_eq!(summary["policy"], "grid");
    assert_eq!(summary["abstentions"], 1);
    let data = fs::read(root.join("out.jsonl")).unwrap();
    let row: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(row["heads"], json!([-1., -1.]));
    assert_eq!(row.get("choice"), Some(&Value::Null));
    fs::remove_file(root.join("out.jsonl")).unwrap();

    let output = run(&sha, &["catch_up", "30", "rules"]);
    assert!(output.status.success());
    let summary: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(summary["policy"], "rules");
    assert_eq!(summary.get("model_sha256"), Some(&Value::Null));
    assert_eq!(summary["outside_arm"], 1);
    assert_eq!(summary["output_sha256"], digest(&[]));
    assert!(fs::read(root.join("out.jsonl")).unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}
