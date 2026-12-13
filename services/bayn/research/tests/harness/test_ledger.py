import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from pydantic import ValidationError

from bayn_research.harness.catalog import CATALOG
from bayn_research.harness.ledger import (
    SEED,
    ExperimentRecord,
    append_record,
    load_ledger,
    query_prior_falsifications,
)


def record(**changes):
    attrs = dict(
        experiment_id="test-1",
        wave="test",
        family="drift",
        hypothesis="Compare drift after costs.",
        economic_rationale=None,
        parent_ids=(),
        status="FALSIFIED",
        dev_metrics={"pbo": 0.5},
        holdout_metrics={},
        capacity_at_nav={},
        all_in_cost_usd=None,
        s3_artifacts={"s3://agents-artifacts/bayn-research/test/receipt.json": "a" * 64},
        failure_modes=("spread",),
        next_bets=(),
        tags=("drift", "costs"),
    )
    return ExperimentRecord(**{**attrs, **changes})


def test_historical_seed_ids_pins_and_unknowns(tmp_path):
    entries = load_ledger(tmp_path / "ledger.jsonl")
    assert len(entries) == len(SEED.read_bytes().splitlines())
    unknown_memory_ids = {
        "BAYN-W20-COT-CROWD-IMPACT-20261213",
        "BAYN-W21-FORM144-FLOW-20261213",
    }
    assert all(set(r.parent_ids) <= set(entries) for r in entries.values())
    assert all(
        (r.source_memory_id is None) if exp_id in unknown_memory_ids else (r.source_memory_id is not None)
        for exp_id, r in entries.items()
    )
    for wave in range(4, 15):
        assert any(r.wave.split("-")[0].rstrip("A") == f"W{wave}" for r in entries.values())
    last = entries["BAYN-W14-2-VOL-SCALING-REGIME-CUDA-20261212"]
    assert str(last.source_memory_id) == "a5b4477a-fda3-42e4-b822-e3901c7aea9a"
    assert last.status == "NO_PROMOTION"
    assert last.dev_metrics["pbo_failures"] == 105 and last.dev_metrics["pbo_splits"] == 252
    proof = CATALOG["w14-2-proof"]
    assert last.s3_artifacts[proof.uri] == proof.sha256
    assert last.all_in_cost_usd is None and not last.capacity_at_nav
    assert not entries["BAYN-W7-4-5M-LEADLAG-CROSSIMPACT-20261212"].holdout_metrics
    sec = entries["ALPHA-15"]
    assert "Item 2.02" in sec.hypothesis
    assert sec.holdout_metrics == {"5bp": {"sharpe": 0.119}, "10bp": {"sharpe": -0.088}}
    assert sec.status == "NO_PROMOTION"
    for exp_id in (
        "BAYN-W14-3R-LPS-FLOW-CUDA-20261213",
        "BAYN-W16-1R-ETF-INTRADAY-CUDA-20261213",
        "BAYN-W17-5-BLACKWELL-SEMIVAR-EOD-GK-20261213",
        "BAYN-W17-3-PASSIVE-EXECUTION-20261213",
    ):
        assert entries[exp_id].status == "NO_PROMOTION"
    assert not entries["BAYN-W16-1R-ETF-INTRADAY-CUDA-20261213"].holdout_metrics
    assert not entries["BAYN-W17-5-BLACKWELL-SEMIVAR-EOD-GK-20261213"].holdout_metrics
    assert not entries["BAYN-W17-3-PASSIVE-EXECUTION-20261213"].holdout_metrics


def test_w17_to_w21_negative_research_pins_scope_and_verdicts(tmp_path):
    entries = load_ledger(tmp_path / "ledger.jsonl")
    expected = {
        "BAYN-W17-1-NONTECH-PODS-COMPLETION-20261213": (
            "c4df522a-d41a-4c1a-be82-9ecea1687cf9",
            "s3://agents-artifacts/bayn-research/2026-12-13/wave17/w17-1-nontech-pods/receipt.json",
            "e08a86f8e8abdd390534e28ee4617d0c4504f4e2d66f134468b5b19e2d94451d",
            4,
        ),
        "BAYN-W17-2-BROAD-MULTISECTOR-STATARB-TWAP-CUDA-20261213": (
            "3c91fcc9-cb42-4081-8135-abe94dc1a721",
            "s3://agents-artifacts/bayn-research/2026-12-13/wave17/w17-2-broad-statarb/receipt.json",
            "0c6d1db7a7dd8cbe6548e8a17a8d9cfb34af1f0799c797e1ed1ebdb72f448098",
            5,
        ),
        "BAYN-W17-6-BLACKWELL-LEADLAG-BVC-HKS30M-20261213": (
            "8e2f5b54-a2a0-456b-844e-5668dba71474",
            "s3://agents-artifacts/bayn-research/2026-12-13/w17-6-blackwell-leadlag-bvc-hks30m/receipt.json",
            "fa0a5641f4be510a1cdae6c9a56bc3f80ab4008c175c8e7609dcd4789da7da9b",
            4,
        ),
        "BAYN-W17-4R-BLACKWELL-MACRO-DIFFUSION-META-20261213": (
            "e82b7c44-f24e-48a3-8a9e-753a133f0010",
            "s3://agents-artifacts/bayn-research/2026-12-13/w174r-completion/receipt.json",
            "958e9c3a9d9b1644f6ec211355226505258e1d834b9becd9e5d7325ca397dec0",
            3,
        ),
        "BAYN-W18-1-TAIL-EOD-CONVEXITY-REV-20261213": (
            "70fc7530-2820-4b26-9cda-13b7b84a9aab",
            "s3://agents-artifacts/bayn-research/2026-12-13/w18-1-tail-eod-convexity-rev/receipt.json",
            "ca91a685f0eec07a47d79338b27d931eafa400fc40a009a1a31521ef3c93853b",
            4,
        ),
        "BAYN-W18-2-SPARSE-LIQUIDATION-SHOCK-20261213": (
            "672618a8-400b-4021-8bfd-149b97d9e0d2",
            "s3://agents-artifacts/bayn-research/2026-12-13/w18-2-sparse-liquidation-shock/receipt.json",
            "b590cf64d16245b83e898b58e52fc82e08f24331c4c009df1cb4da744baeb85d",
            4,
        ),
        "BAYN-INCREMENTAL-W18-AUDIT-20261213": (
            "778b615a-c084-490e-8ac5-5817e0f3040c",
            "s3://agents-artifacts/bayn-research/2026-12-13/incremental-w18-audit/conclusion.json",
            "5868df0479d602e618212b74660bd71ea2c1f0398d60e1513dd995d0b9e8b428",
            4,
        ),
        "BAYN-W18-CAUSAL-REPAIR-AND-W10-AUDIT-20261213": (
            "e06d4ef8-6920-411c-87ef-16b916dd8f09",
            "s3://agents-artifacts/bayn-research/2026-12-13/w18-causal-repair/conclusion.json",
            "8f7dec40e4d6fb98dcd51f543098f52fbc46a3b9b85304ba008239f2a634ee96",
            4,
        ),
        "BAYN-W19-PAIRED-DEVELOPMENT-SCREEN-20261213": (
            "9b47059d-418f-461f-b791-2e1a611162c4",
            "s3://agents-artifacts/bayn-research-results/BAYN-INTRADAY-EXECUTION-20261212/"
            "a8c200745490f747ac2f72d9a26ed7910c5c17a2ff0c25b93db8f71bdb9e14e3.zip",
            "a8c200745490f747ac2f72d9a26ed7910c5c17a2ff0c25b93db8f71bdb9e14e3",
            7,
        ),
        "BAYN-W20-COT-CROWD-IMPACT-20261213": (
            None,
            "s3://agents-artifacts/bayn-research-results/BAYN-INTRADAY-EXECUTION-20261212/"
            "f60e61f3491527ed55dff4041c39558855d7542849c562a78d7e95769b0e7581.zip",
            "f60e61f3491527ed55dff4041c39558855d7542849c562a78d7e95769b0e7581",
            1,
        ),
        "BAYN-W21-FORM144-FLOW-20261213": (
            None,
            "s3://agents-artifacts/bayn-research-results/BAYN-INTRADAY-EXECUTION-20261212/"
            "df8df5e8f897f569aec484111c0d6b4284d12dfd0b0318f8cd77670ba52540f9.zip",
            "df8df5e8f897f569aec484111c0d6b4284d12dfd0b0318f8cd77670ba52540f9",
            1,
        ),
    }

    pinned_uris: set[str] = set()
    for exp_id, (mem_id, receipt_uri, receipt_sha, pin_count) in expected.items():
        entry = entries[exp_id]
        assert entry.status == "NO_PROMOTION"
        assert entry.holdout_metrics == {}
        assert entry.all_in_cost_usd is None
        if mem_id is None:
            assert entry.source_memory_id is None
        else:
            assert str(entry.source_memory_id) == mem_id
        assert entry.s3_artifacts[receipt_uri] == receipt_sha
        assert len(entry.s3_artifacts) == pin_count
        assert entry.failure_modes
        assert any(isinstance(v, (int, float)) for v in entry.dev_metrics.values())
        pinned_uris.update(entry.s3_artifacts)
    assert len(pinned_uris) == 41

    w17_1 = entries["BAYN-W17-1-NONTECH-PODS-COMPLETION-20261213"]
    assert str(w17_1.source_memory_id) != "cfde1532-653e-41a1-9421-a5cd977e6775"

    w17_4r = entries["BAYN-W17-4R-BLACKWELL-MACRO-DIFFUSION-META-20261213"]
    assert any("prereg repo base" in msg and "proof.zip" in msg for msg in w17_4r.failure_modes)

    repair_id = "BAYN-W18-CAUSAL-REPAIR-AND-W10-AUDIT-20261213"
    for contaminated_id in (
        "BAYN-W18-1-TAIL-EOD-CONVEXITY-REV-20261213",
        "BAYN-W18-2-SPARSE-LIQUIDATION-SHOCK-20261213",
    ):
        contaminated = entries[contaminated_id]
        assert "contaminated" in contaminated.tags
        assert any("CONTAMINATED ORIGINAL" in msg and repair_id in msg for msg in contaminated.failure_modes)
    assert {r.experiment_id for r in query_prior_falsifications(tags=("contaminated",), path=tmp_path / "l.jsonl")} == {
        "BAYN-W18-1-TAIL-EOD-CONVEXITY-REV-20261213",
        "BAYN-W18-2-SPARSE-LIQUIDATION-SHOCK-20261213",
    }

    w18_paired = entries["BAYN-INCREMENTAL-W18-AUDIT-20261213"]
    assert w18_paired.dev_metrics["source_bugs_found"] == 6
    assert any("MISSING_W10_01_DAILY_SERIES" in msg for msg in w18_paired.failure_modes)

    w18_repair = entries[repair_id]
    assert set(w18_repair.parent_ids) == {
        "BAYN-W18-1-TAIL-EOD-CONVEXITY-REV-20261213",
        "BAYN-W18-2-SPARSE-LIQUIDATION-SHOCK-20261213",
        "BAYN-INCREMENTAL-W18-AUDIT-20261213",
        "BAYN-W10-1-4SLEEVE-ORTHOGONAL-INTRADAY-20261212",
    }
    assert w18_repair.dev_metrics["w18_1_delay0_changed_trades"] == 0
    assert w18_repair.dev_metrics["w18_2_backward_exit_fallbacks"] == 0
    assert w18_repair.dev_metrics["repaired_c1_fw24_p_2bp"] > 0.05

    w19 = entries["BAYN-W19-PAIRED-DEVELOPMENT-SCREEN-20261213"]
    assert w19.dev_metrics["passed_dev"] == 0
    assert w19.dev_metrics["min_bonferroni_adj_p_2bp"] == 1.0
    assert w19.dev_metrics["best_paired_family_max_p_2bp"] > 0.05
    assert w19.dev_metrics["best_paired_delta_sr_2023_2024_2bp"] < 0
    assert any("Post hoc diagnostic only" in msg for msg in w19.failure_modes)
    assert any("orchestrator lab baseline only" in msg for msg in w19.failure_modes)

    payload = w19.ontology_record(
        date="2026-12-13",
        git_commit="8ce267709a14f9f0fb41e7788a1799a23f9f778d",
        compute_target="CPU Python",
        universe=["SPY", "TLT"],
        artifact_uri=expected["BAYN-W19-PAIRED-DEVELOPMENT-SCREEN-20261213"][1],
    )
    assert payload["verdict"] == "NO_PROMOTION"
    assert payload["holdout_cost_surface"] == {}
    assert json.loads(payload["notes"])["evidence_scope"] == "development"

    w20 = entries["BAYN-W20-COT-CROWD-IMPACT-20261213"]
    w21 = entries["BAYN-W21-FORM144-FLOW-20261213"]
    assert w20.capacity_at_nav == {}
    assert w21.capacity_at_nav == {}
    assert w20.parent_ids == ("BAYN-W10-1-4SLEEVE-ORTHOGONAL-INTRADAY-20261212",)
    assert w21.parent_ids == ()
    assert w20.dev_metrics["cost_convention"] == "2bp_round_trip"
    assert w20.dev_metrics["cost_bp_round_trip"] == 2
    assert w21.dev_metrics["cost_convention"] == "3bp_per_side_all_legs"
    assert w21.dev_metrics["cost_bp_per_side_all_legs"] == 3
    assert w20.dev_metrics["cost_convention"] != w21.dev_metrics["cost_convention"]
    assert not any("3bp_per_side" in k for k in w20.dev_metrics)
    assert not any("2bp_rt" in k for k in w21.dev_metrics)
    assert w20.dev_metrics["gates_failed"] == 13 and w20.dev_metrics["gates_evaluated"] == 21
    assert w20.dev_metrics["delta_a_minus_w10_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["delta_a_minus_p_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["delta_a_minus_idle_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["adjusted_lower_a_minus_w10_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["adjusted_lower_a_minus_p_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["adjusted_lower_a_minus_idle_sharpe_2bp_rt"] < 0
    assert w21.dev_metrics["gates_failed"] == 15 and w21.dev_metrics["gates_evaluated"] == 24
    assert w21.dev_metrics["gross_pnl_usd"] > 0
    assert w21.dev_metrics["event_net_pnl_usd_3bp_per_side"] < 0
    assert w21.dev_metrics["sharpe_3bp_per_side"] < 0
    assert w21.dev_metrics["adjusted_lower_event_pnl_usd_3bp_per_side"] < 0
    assert w21.dev_metrics["adjusted_lower_event_less_lag20_pnl_usd_3bp_per_side"] < 0
    assert w21.dev_metrics["adjusted_lower_event_less_lag5_pnl_usd_3bp_per_side"] < 0
    assert w21.dev_metrics["unresolved_delayed_controls"] == 2
    assert any(
        "proposed sales" in msg and "do not prove sale, borrow, or dissemination" in msg for msg in w21.failure_modes
    )
    ledger_path = tmp_path / "l.jsonl"
    assert [
        r.experiment_id
        for r in query_prior_falsifications("cot-crowding", ("cftc", "2bp-round-trip"), path=ledger_path)
    ] == ["BAYN-W20-COT-CROWD-IMPACT-20261213"]
    assert [
        r.experiment_id
        for r in query_prior_falsifications("form144-flow", ("sec", "form-144", "3bp-per-side"), path=ledger_path)
    ] == ["BAYN-W21-FORM144-FLOW-20261213"]
    assert {r.experiment_id for r in query_prior_falsifications(tags=("2bp-round-trip",), path=ledger_path)} == {
        "BAYN-W20-COT-CROWD-IMPACT-20261213"
    }
    assert {r.experiment_id for r in query_prior_falsifications(tags=("3bp-per-side",), path=ledger_path)} == {
        "BAYN-W21-FORM144-FLOW-20261213"
    }


@pytest.mark.parametrize(
    "changes",
    [
        {"wave": " "},
        {"status": "WINNER"},
        {"parent_ids": ("test-1",)},
        {"dev_metrics": {"pbo": 1.1}},
        {"dev_metrics": {"sharpe": float("nan")}},
        {"all_in_cost_usd": -1},
        {"all_in_cost_usd": float("inf")},
        {"capacity_at_nav": {"unknown": {"fill_ratio": 1.0}}},
        {"s3_artifacts": {"s3://agents-artifacts/object": "a" * 63}},
        {"s3_artifacts": {"https://example.com/receipt": "a" * 64}},
        {"s3_artifacts": {"s3://agents-artifacts/../bucket/key": "a" * 64}},
    ],
)
def test_malformed_ledger_record_rejected(changes):
    with pytest.raises(ValidationError):
        record(**changes)


def test_concurrent_retry_conflicts_and_seed_collision(tmp_path):
    path = tmp_path / "new" / "ledger.jsonl"
    r = record()
    with ThreadPoolExecutor(max_workers=6) as pool:
        assert sum(pool.map(lambda _: append_record(r, path), range(18))) == 1
    before = path.read_bytes()
    assert ExperimentRecord.model_validate_json(before) == r
    with pytest.raises(ValueError, match="conflicting"):
        append_record(record(status="CANDIDATE"), path)
    seed = load_ledger(path)["ALPHA-15"]
    assert not append_record(seed, path)
    with pytest.raises(ValueError, match="conflicting"):
        append_record(record(experiment_id=seed.experiment_id), path)
    assert path.read_bytes() == before
    path.write_bytes(before + record(status="CANDIDATE").model_dump_json().encode())
    with pytest.raises(ValueError, match="conflicting"):
        load_ledger(path)


def test_all_tags_private_overlay_and_cli(tmp_path):
    path = tmp_path / "ledger.jsonl"
    r = record()
    append_record(r, path)
    for status in ("CANDIDATE", "REPLICATED", "PROMOTED"):
        append_record(record(experiment_id=status, status=status), path)
    assert query_prior_falsifications("Drift", ["COSTS", "drift"], path=path) == [r]
    assert query_prior_falsifications("drift", ["costs", "gap"], path=path) == []
    output = subprocess.check_output(
        [
            sys.executable,
            "-m",
            "bayn_research.harness.ledger",
            "--ledger",
            str(path),
            "--family",
            "earnings-drift",
            "--tag",
            "SEC",
            "--tag",
            "costs",
        ],
        text=True,
    )
    assert json.loads(output)["experiment_id"] == "ALPHA-15"
    with pytest.raises(ValueError, match="outside"):
        append_record(r, Path(__file__).with_suffix(".jsonl"))


def test_ontology_bridge_obeys_existing_verdict_and_pin_contract():
    uri = next(iter(record().s3_artifacts))
    kwargs = dict(date="2026-12-12", git_commit="c" * 40, compute_target="test-cpu", universe=["SPY"], artifact_uri=uri)
    with pytest.raises(ValueError):
        record().ontology_record(**kwargs)
    terminal = record(status="NO_PROMOTION", holdout_metrics={"2bp": {"sharpe": 0}})
    payload = terminal.ontology_record(**kwargs)
    assert payload["dev_cpcv_pbo"] == 0.5 and payload["dev_dsr"] is None
    assert payload["artifact_s3_uri"] == uri and payload["artifact_sha256"] == "a" * 64
    assert payload["verdict"] == "NO_PROMOTION"
    assert payload["holdout_cost_surface"] == terminal.holdout_metrics
    with pytest.raises(ValueError):
        terminal.ontology_record(**{**kwargs, "artifact_uri": uri + ".other"})


def test_development_rejection_exports_the_measurements_without_a_holdout():
    rejection = record(status="NO_PROMOTION", dev_metrics={"net_5bp_usd": -10.25, "attempts": 5, "dsr": None})
    payload = rejection.ontology_record(
        date="2026-12-12",
        git_commit="c" * 40,
        compute_target="test-cpu",
        universe=["SPY"],
        artifact_uri=next(iter(rejection.s3_artifacts)),
    )
    assert payload["holdout_cost_surface"] == {}
    evidence = json.loads(payload["notes"])
    assert evidence["evidence_scope"] == "development"
    assert evidence["dev_metrics"] == rejection.dev_metrics
    assert evidence["failure_modes"] == ["spread"]
    assert evidence["family"] == rejection.family
