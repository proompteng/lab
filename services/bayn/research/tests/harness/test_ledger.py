import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import psycopg
import pytest
from pydantic import ValidationError

from bayn_research.experiments.ledger import (
    LedgerValidationError,
    development_cost_notes,
)
from bayn_research.experiments.store import SELECT_RESEARCH_EXPERIMENTS_SQL
from bayn_research.harness.catalog import CATALOG
from bayn_research.harness.ledger import (
    SEED,
    ExperimentRecord,
    PriorOutcome,
    append_record,
    load_ledger,
    main,
    query_prior_falsifications,
    query_prior_outcomes,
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
    assert not w20.capacity_at_nav and not w21.capacity_at_nav
    assert w20.parent_ids == ("BAYN-W10-1-4SLEEVE-ORTHOGONAL-INTRADAY-20261212",)
    assert w21.parent_ids == ()
    assert w20.dev_metrics["cost_convention"] == "2bp_round_trip"
    assert w21.dev_metrics["cost_convention"] == "3bp_per_side_all_legs"
    assert w20.dev_metrics["gates_failed"] == 13 and w20.dev_metrics["gates_evaluated"] == 21
    assert w20.dev_metrics["delta_a_minus_w10_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["delta_a_minus_p_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["delta_a_minus_idle_sharpe_2bp_rt"] < 0
    assert w20.dev_metrics["adjusted_lower_a_minus_w10_sharpe_2bp_rt"] < 0
    assert w21.dev_metrics["gates_failed"] == 15 and w21.dev_metrics["gates_evaluated"] == 24
    assert w21.dev_metrics["gross_pnl_usd"] > 0 and w21.dev_metrics["event_net_pnl_usd_3bp_per_side"] < 0
    assert (
        w21.dev_metrics["sharpe_3bp_per_side"] < 0 and w21.dev_metrics["adjusted_lower_event_pnl_usd_3bp_per_side"] < 0
    )
    assert any(
        "proposed sales" in msg and "do not prove sale, borrow, or dissemination" in msg for msg in w21.failure_modes
    )
    ledger_path = tmp_path / "l.jsonl"
    w20_hits = {
        r.experiment_id
        for r in query_prior_falsifications("cot-crowding", ("cftc", "2bp-round-trip"), path=ledger_path)
    }
    w21_hits = {
        r.experiment_id
        for r in query_prior_falsifications("form144-flow", ("sec", "form-144", "3bp-per-side"), path=ledger_path)
    }
    assert "BAYN-W20-COT-CROWD-IMPACT-20261213" in w20_hits
    assert "BAYN-W21-FORM144-FLOW-20261213" in w21_hits
    assert w20_hits.isdisjoint(w21_hits)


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


class _SyntheticRegistryConnection:
    """Read-only DB-API double matching `SELECT_RESEARCH_EXPERIMENTS_SQL` without a live database."""

    def __init__(self, rows: list[dict[str, Any]], *, error: Exception | None = None) -> None:
        self.rows = rows
        self.error = error
        self.read_only = False
        self.read_only_at_execute: list[bool] = []
        self.executed_sql: list[str] = []

    def cursor(self) -> "_SyntheticRegistryCursor":
        return _SyntheticRegistryCursor(self)

    def __enter__(self) -> "_SyntheticRegistryConnection":
        return self

    def __exit__(self, *args: object) -> None:
        return None


class _SyntheticRegistryCursor:
    def __init__(self, conn: _SyntheticRegistryConnection) -> None:
        self._conn = conn
        self._fetched: list[tuple[Any, ...]] = []

    def execute(self, sql: str, params: tuple[Any, ...] | None = None) -> None:
        assert params is None
        assert sql == SELECT_RESEARCH_EXPERIMENTS_SQL
        self._conn.executed_sql.append(sql)
        self._conn.read_only_at_execute.append(self._conn.read_only)
        if self._conn.error is not None:
            raise self._conn.error
        self._fetched = [
            (
                row["experiment_id"],
                row["experiment_date"],
                row["git_commit"],
                row["compute_target"],
                row["hypothesis"],
                row["universe"],
                row["dev_cpcv_pbo"],
                row["dev_dsr"],
                row["holdout_cost_surface"],
                row["corr_vs_b0"],
                row["corr_vs_macro_v3"],
                row["verdict"],
                row["artifact_sha256"],
                row["notes"],
            )
            for row in self._conn.rows
            if row["verdict"] in ("PROMOTED", "NO_PROMOTION")
        ]

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._fetched)

    def __enter__(self) -> "_SyntheticRegistryCursor":
        return self

    def __exit__(self, *args: object) -> None:
        return None


def _registry_row(
    experiment_id: str,
    *,
    verdict: str = "NO_PROMOTION",
    hypothesis: str = "Synthetic registry hypothesis.",
    artifact_sha256: str = "1" * 64,
    date: str = "2026-12-13",
    holdout_cost_surface: dict[str, Any] | None = None,
    notes: str | None = None,
    universe: list[str] | None = None,
) -> dict[str, Any]:
    if holdout_cost_surface is None:
        holdout_cost_surface = {"5bp": {"sharpe": -0.25}}
    return {
        "experiment_id": experiment_id,
        "experiment_date": date,
        "git_commit": "e" * 40,
        "compute_target": "synthetic-cpu",
        "hypothesis": hypothesis,
        "universe": universe or ["SPY", "QQQ"],
        "dev_cpcv_pbo": 0.42,
        "dev_dsr": 0.15,
        "holdout_cost_surface": holdout_cost_surface,
        "corr_vs_b0": 0.02,
        "corr_vs_macro_v3": -0.01,
        "verdict": verdict,
        "artifact_sha256": artifact_sha256,
        "notes": notes,
    }


def test_offline_mode_preserves_behavior_and_never_touches_registry(tmp_path, monkeypatch):
    monkeypatch.setenv("BAYN_AUDIT_DATABASE_URL", "postgresql://audit:secret@127.0.0.1:1/bayn")
    monkeypatch.setenv("BAYN_RESEARCH_DATABASE_URL", "postgresql://writer:secret@127.0.0.1:1/bayn")

    def fail_if_called(*_args, **_kwargs):
        raise AssertionError("offline query must never call load_experiments")

    monkeypatch.setattr("bayn_research.experiments.store.load_experiments", fail_if_called)

    path = tmp_path / "ledger.jsonl"
    overlay_entry = record(
        experiment_id="SYNTH-OVERLAY-OFFLINE",
        status="NO_PROMOTION",
        hypothesis="Offline overlay smoke record.",
        s3_artifacts={
            "s3://agents-artifacts/bayn-research/test/a.json": "b" * 64,
            "s3://agents-artifacts/bayn-research/test/b.json": "a" * 64,
        },
    )
    append_record(overlay_entry, path)

    offline_records = query_prior_falsifications(path=path)
    seed_negatives = [
        r for r in load_ledger(tmp_path / "absent.jsonl").values() if r.status in ("NO_PROMOTION", "FALSIFIED")
    ]
    assert len(seed_negatives) == 46
    assert len(offline_records) == len(seed_negatives) + 1
    assert [r.experiment_id for r in offline_records] == sorted(r.experiment_id for r in offline_records)
    assert [r.experiment_id for r in query_prior_falsifications(text="Form 144", path=path)] == [
        "BAYN-W21-FORM144-FLOW-20261213"
    ]

    compact = query_prior_outcomes(path=path, include_registry=False)
    by_id = {item.experiment_id: item for item in compact}
    assert len(compact) == len(offline_records)
    assert by_id["ALPHA-15"].source == "harness_seed"
    assert by_id["SYNTH-OVERLAY-OFFLINE"].source == "harness_overlay"
    assert by_id["SYNTH-OVERLAY-OFFLINE"].evidence_digests == ("a" * 64, "b" * 64)
    assert len(by_id["BAYN-W19-PAIRED-DEVELOPMENT-SCREEN-20261213"].evidence_digests) == 7
    assert all(not item.other_source_outcomes for item in compact)

    env = {
        **os.environ,
        "BAYN_AUDIT_DATABASE_URL": "postgresql://audit:secret@127.0.0.1:1/bayn",
        "BAYN_RESEARCH_DATABASE_URL": "postgresql://writer:secret@127.0.0.1:1/bayn",
    }
    output = subprocess.check_output(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                "from bayn_research.harness.ledger import main; "
                "main(['--ledger', sys.argv[1], '--text', 'Item 2.02']); "
                "assert 'psycopg' not in sys.modules; "
                "assert 'bayn_research.experiments.store' not in sys.modules"
            ),
            str(path),
        ],
        env=env,
        text=True,
    )
    parsed = json.loads(output)
    assert parsed["experiment_id"] == "ALPHA-15"
    assert parsed["family"] == "earnings-drift"


def test_registry_opt_in_provenance_duplicates_differing_verdicts_and_selection(tmp_path):
    path = tmp_path / "ledger.jsonl"
    append_record(
        record(
            experiment_id="OVERLAY-NEG-ONLY",
            status="NO_PROMOTION",
            hypothesis="Overlay-only negative study with two artifacts.",
            s3_artifacts={
                "s3://agents-artifacts/bayn-research/test/second.json": "9" * 64,
                "s3://agents-artifacts/bayn-research/test/first.json": "2" * 64,
            },
        ),
        path,
    )
    append_record(
        record(
            experiment_id="OVERLAY-FALSIFIED-DUP",
            status="FALSIFIED",
            hypothesis="Overlay falsified hypothesis also stored as NO_PROMOTION in PG.",
            s3_artifacts={"s3://agents-artifacts/bayn-research/test/falsified.json": "3" * 64},
        ),
        path,
    )
    append_record(
        record(
            experiment_id="OVERLAY-CONFLICT-PROMOTED",
            status="NO_PROMOTION",
            hypothesis="Overlay no-promotion whose ID is PROMOTED in PG.",
            s3_artifacts={"s3://agents-artifacts/bayn-research/test/conflict-a.json": "4" * 64},
        ),
        path,
    )
    append_record(
        record(
            experiment_id="OVERLAY-PROMOTED-VS-PG-NEG",
            status="PROMOTED",
            hypothesis="Overlay promoted whose ID is NO_PROMOTION in PG.",
            s3_artifacts={"s3://agents-artifacts/bayn-research/test/conflict-b.json": "5" * 64},
        ),
        path,
    )
    append_record(
        record(
            experiment_id="OVERLAY-CANDIDATE-VS-PG-NEG",
            status="CANDIDATE",
            hypothesis="Overlay candidate whose ID is NO_PROMOTION in PG.",
            s3_artifacts={"s3://agents-artifacts/bayn-research/test/conflict-c.json": "6" * 64},
        ),
        path,
    )
    append_record(
        record(
            experiment_id="OVERLAY-BOTH-PROMOTED",
            status="PROMOTED",
            hypothesis="Promoted in both overlay and PG.",
            s3_artifacts={"s3://agents-artifacts/bayn-research/test/promoted.json": "7" * 64},
        ),
        path,
    )
    # Manually append an identical retry of a seed entry to verify no local duplication or seed misattribution.
    seed_alpha15 = load_ledger(tmp_path / "absent.jsonl")["ALPHA-15"]
    path.write_bytes(path.read_bytes() + seed_alpha15.model_dump_json().encode() + b"\n")

    dev_notes = development_cost_notes(
        {"2": {"sharpe": -0.35}},
        {"cost_gate": False},
        "Synthetic development-only failure from liquidity impact.",
    )
    pg_rows = [
        _registry_row(
            "PG-DEV-NO-PROMO",
            verdict="NO_PROMOTION",
            hypothesis="Today synthetic development screen without holdout.",
            artifact_sha256="a0" * 32,
            holdout_cost_surface={},
            notes=dev_notes,
        ),
        _registry_row(
            "PG-HOLDOUT-NO-PROMO",
            verdict="NO_PROMOTION",
            hypothesis="Synthetic holdout no-promotion study.",
            artifact_sha256="b1" * 32,
            notes="Holdout missed 10bp Sharpe threshold.",
        ),
        _registry_row("PG-ONLY-PROMOTED", verdict="PROMOTED", artifact_sha256="c2" * 32),
        _registry_row("PG-ONLY-RUNNING", verdict="RUNNING", artifact_sha256="d3" * 32),
        _registry_row(
            "ALPHA-15",
            verdict="NO_PROMOTION",
            hypothesis="Registry copy of ALPHA-15 Item 2.02 cost failure.",
            artifact_sha256="e4" * 32,
        ),
        _registry_row(
            "BAYN-W10-FAILED-BREAKOUT-20261212",
            verdict="NO_PROMOTION",
            hypothesis="Registry NO_PROMOTION entry for seed FALSIFIED breakout study.",
            artifact_sha256="f5" * 32,
        ),
        _registry_row(
            "BAYN-W6A-COMPOSER-20261212",
            verdict="NO_PROMOTION",
            hypothesis="Registry NO_PROMOTION entry for seed REPLICATED bootstrap audit.",
            artifact_sha256="06" * 32,
        ),
        _registry_row(
            "OVERLAY-FALSIFIED-DUP",
            verdict="NO_PROMOTION",
            hypothesis="Registry NO_PROMOTION counterpart of overlay FALSIFIED record.",
            artifact_sha256="17" * 32,
        ),
        _registry_row(
            "OVERLAY-CONFLICT-PROMOTED",
            verdict="PROMOTED",
            hypothesis="Registry PROMOTED counterpart of overlay NO_PROMOTION record.",
            artifact_sha256="28" * 32,
        ),
        _registry_row(
            "OVERLAY-PROMOTED-VS-PG-NEG",
            verdict="NO_PROMOTION",
            hypothesis="Registry NO_PROMOTION counterpart of overlay PROMOTED record.",
            artifact_sha256="39" * 32,
        ),
        _registry_row(
            "OVERLAY-CANDIDATE-VS-PG-NEG",
            verdict="NO_PROMOTION",
            hypothesis="Registry NO_PROMOTION counterpart of overlay CANDIDATE record.",
            artifact_sha256="4a" * 32,
        ),
        _registry_row(
            "OVERLAY-BOTH-PROMOTED",
            verdict="PROMOTED",
            hypothesis="Registry PROMOTED counterpart of overlay PROMOTED record.",
            artifact_sha256="5b" * 32,
        ),
    ]

    conn_forward = _SyntheticRegistryConnection(pg_rows)
    conn_reverse = _SyntheticRegistryConnection(list(reversed(pg_rows)))
    results = query_prior_outcomes(path=path, include_registry=True, registry_connection=conn_forward)
    reversed_results = query_prior_outcomes(path=path, include_registry=True, registry_connection=conn_reverse)
    assert results == reversed_results
    assert conn_forward.executed_sql == [SELECT_RESEARCH_EXPERIMENTS_SQL]

    # Exact count: 46 seed negatives + 3 overlay negatives + 8 registry NO_PROMOTION rows = 57.
    assert len(results) == 46 + 3 + 8
    by_key = {(item.experiment_id, item.source): item for item in results}
    assert len(by_key) == len(results)

    # Non-negative-only and RUNNING rows are excluded.
    returned_ids = {item.experiment_id for item in results}
    assert "PG-ONLY-PROMOTED" not in returned_ids
    assert "PG-ONLY-RUNNING" not in returned_ids
    assert "OVERLAY-BOTH-PROMOTED" not in returned_ids
    assert "W13-1" not in returned_ids

    # Exact provenance + multi-artifact digests with no silent omission.
    assert by_key[("OVERLAY-NEG-ONLY", "harness_overlay")].evidence_digests == ("2" * 64, "9" * 64)
    assert by_key[("PG-DEV-NO-PROMO", "public.research_experiments")] == PriorOutcome(
        source="public.research_experiments",
        experiment_id="PG-DEV-NO-PROMO",
        outcome="NO_PROMOTION",
        hypothesis="Today synthetic development screen without holdout.",
        evidence_digests=("a0" * 32,),
    )

    # Duplicate ID with same verdict (ALPHA-15): both sources kept adjacent, distinct digests, no conflict map.
    alpha15_rows = [item for item in results if item.experiment_id == "ALPHA-15"]
    assert [item.source for item in alpha15_rows] == ["harness_seed", "public.research_experiments"]
    assert alpha15_rows[0].outcome == "NO_PROMOTION" and alpha15_rows[1].outcome == "NO_PROMOTION"
    assert alpha15_rows[0].evidence_digests != alpha15_rows[1].evidence_digests
    assert alpha15_rows[0].other_source_outcomes == {} and alpha15_rows[1].other_source_outcomes == {}

    # Duplicate ID with FALSIFIED vs NO_PROMOTION: never conflated, both kept with mutual differing-outcome note.
    breakout_rows = [item for item in results if item.experiment_id == "BAYN-W10-FAILED-BREAKOUT-20261212"]
    assert [(r.source, r.outcome) for r in breakout_rows] == [
        ("harness_seed", "FALSIFIED"),
        ("public.research_experiments", "NO_PROMOTION"),
    ]
    assert breakout_rows[0].other_source_outcomes == {"public.research_experiments": "NO_PROMOTION"}
    assert breakout_rows[1].other_source_outcomes == {"harness_seed": "FALSIFIED"}

    overlay_dup = [item for item in results if item.experiment_id == "OVERLAY-FALSIFIED-DUP"]
    assert [(r.source, r.outcome) for r in overlay_dup] == [
        ("harness_overlay", "FALSIFIED"),
        ("public.research_experiments", "NO_PROMOTION"),
    ]
    assert overlay_dup[0].other_source_outcomes == {"public.research_experiments": "NO_PROMOTION"}
    assert overlay_dup[1].other_source_outcomes == {"harness_overlay": "FALSIFIED"}

    # Differing polarity across sources: negative record is NEVER erased, differing status/verdict is surfaced.
    assert by_key[("OVERLAY-CONFLICT-PROMOTED", "harness_overlay")].other_source_outcomes == {
        "public.research_experiments": "PROMOTED"
    }
    assert ("OVERLAY-CONFLICT-PROMOTED", "public.research_experiments") not in by_key
    assert by_key[("BAYN-W6A-COMPOSER-20261212", "public.research_experiments")].other_source_outcomes == {
        "harness_seed": "REPLICATED"
    }
    assert by_key[("OVERLAY-PROMOTED-VS-PG-NEG", "public.research_experiments")].other_source_outcomes == {
        "harness_overlay": "PROMOTED"
    }
    assert by_key[("OVERLAY-CANDIDATE-VS-PG-NEG", "public.research_experiments")].other_source_outcomes == {
        "harness_overlay": "CANDIDATE"
    }

    # Text filter across available fields (notes, digest prefix, shared ID, outcome label).
    note_hits = query_prior_outcomes(
        text="liquidity impact",
        path=path,
        include_registry=True,
        registry_connection=_SyntheticRegistryConnection(pg_rows),
    )
    assert [(h.experiment_id, h.source) for h in note_hits] == [("PG-DEV-NO-PROMO", "public.research_experiments")]

    digest_hits = query_prior_outcomes(
        text="b1b1b1b1", path=path, include_registry=True, registry_connection=_SyntheticRegistryConnection(pg_rows)
    )
    assert [(h.experiment_id, h.source) for h in digest_hits] == [
        ("PG-HOLDOUT-NO-PROMO", "public.research_experiments")
    ]

    alpha15_hits = query_prior_outcomes(
        text="ALPHA-15", path=path, include_registry=True, registry_connection=_SyntheticRegistryConnection(pg_rows)
    )
    assert [(h.experiment_id, h.source) for h in alpha15_hits] == [
        ("ALPHA-15", "harness_seed"),
        ("ALPHA-15", "public.research_experiments"),
    ]

    falsified_hits = query_prior_outcomes(
        text="FALSIFIED", path=path, include_registry=True, registry_connection=_SyntheticRegistryConnection(pg_rows)
    )
    assert ("PG-DEV-NO-PROMO", "public.research_experiments") not in {
        (h.experiment_id, h.source) for h in falsified_hits
    }
    assert ("BAYN-W10-FAILED-BREAKOUT-20261212", "harness_seed") in {
        (h.experiment_id, h.source) for h in falsified_hits
    }
    assert ("OVERLAY-FALSIFIED-DUP", "harness_overlay") in {(h.experiment_id, h.source) for h in falsified_hits}

    # Narrow text filter matching only one source still surfaces differing verdict from the other source.
    pg_only_text_hit = query_prior_outcomes(
        text="counterpart of overlay FALSIFIED",
        path=path,
        include_registry=True,
        registry_connection=_SyntheticRegistryConnection(pg_rows),
    )
    assert [(h.experiment_id, h.source, h.outcome, h.other_source_outcomes) for h in pg_only_text_hit] == [
        ("OVERLAY-FALSIFIED-DUP", "public.research_experiments", "NO_PROMOTION", {"harness_overlay": "FALSIFIED"})
    ]
    local_only_text_hit = query_prior_outcomes(
        text="Overlay no-promotion whose ID is PROMOTED",
        path=path,
        include_registry=True,
        registry_connection=_SyntheticRegistryConnection(pg_rows),
    )
    assert [(h.experiment_id, h.source, h.outcome, h.other_source_outcomes) for h in local_only_text_hit] == [
        (
            "OVERLAY-CONFLICT-PROMOTED",
            "harness_overlay",
            "NO_PROMOTION",
            {"public.research_experiments": "PROMOTED"},
        )
    ]

    assert (
        query_prior_outcomes(
            text="definitely-no-such-match-xyz",
            path=path,
            include_registry=True,
            registry_connection=_SyntheticRegistryConnection(pg_rows),
        )
        == []
    )

    # Empty registry still returns all local negative records cleanly.
    empty_registry_hits = query_prior_outcomes(
        path=path, include_registry=True, registry_connection=_SyntheticRegistryConnection([])
    )
    assert len(empty_registry_hits) == 46 + 3

    # Conflicting local overlay fails before touching the registry.
    bad_overlay = tmp_path / "conflict.jsonl"
    bad_overlay.write_bytes(record(experiment_id="ALPHA-15", status="FALSIFIED").model_dump_json().encode() + b"\n")
    untouched = _SyntheticRegistryConnection(pg_rows)
    with pytest.raises(ValueError, match="conflicting experiment ID: ALPHA-15"):
        query_prior_outcomes(path=bad_overlay, include_registry=True, registry_connection=untouched)
    assert untouched.executed_sql == []


def test_registry_incompatible_filters_and_invalid_inputs_rejected(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("BAYN_AUDIT_DATABASE_URL", raising=False)
    monkeypatch.delenv("BAYN_RESEARCH_DATABASE_URL", raising=False)

    def fail_if_called(*_args, **_kwargs):
        raise AssertionError("incompatible filter must fail before reading registry")

    monkeypatch.setattr("bayn_research.experiments.store.load_experiments", fail_if_called)

    path = tmp_path / "ledger.jsonl"
    with pytest.raises(ValueError, match=r"--family cannot be used with --include-registry"):
        query_prior_outcomes(family="drift", path=path, include_registry=True)
    with pytest.raises(ValueError, match=r"--tag cannot be used with --include-registry"):
        query_prior_outcomes(tags=("sec",), path=path, include_registry=True)
    with pytest.raises(ValueError, match=r"--family and --tag cannot be used with --include-registry"):
        query_prior_outcomes(family="drift", tags=("sec",), path=path, include_registry=True)
    with pytest.raises(ValueError, match="text filter must be non-empty"):
        query_prior_outcomes(text="   ", path=path, include_registry=True)
    with pytest.raises(ValueError, match="text filter must be non-empty"):
        query_prior_falsifications(text="", path=path)
    with pytest.raises(ValueError, match="include_registry=True"):
        query_prior_outcomes(path=path, include_registry=False, registry_connection=_SyntheticRegistryConnection([]))
    with pytest.raises(ValueError, match="sequence"):
        query_prior_outcomes(tags="sec", path=path)

    for argv, expected_fragment in (
        (["--ledger", str(path), "--include-registry", "--family", "drift"], "--family cannot be used"),
        (["--ledger", str(path), "--include-registry", "--tag", "sec"], "--tag cannot be used"),
        (["--ledger", str(path), "--include-registry", "--family", "", "--tag", ""], "--family and --tag"),
        (["--ledger", str(path), "--database-url", "postgresql://example/bayn"], "unrecognized arguments"),
    ):
        with pytest.raises(SystemExit) as exc:
            main(argv)
        assert exc.value.code == 2
        assert expected_fragment in capsys.readouterr().err

    with pytest.raises(SystemExit) as exc:
        main(["--ledger", str(path), "--include-registry", "--text", "   "])
    assert exc.value.code == 1
    assert "text filter must be non-empty" in capsys.readouterr().err

    with pytest.raises(ValidationError):
        PriorOutcome(
            source="harness_seed",
            experiment_id="E1",
            outcome="NO_PROMOTION",
            hypothesis="Dup digests rejected.",
            evidence_digests=("a" * 64, "a" * 64),
        )
    with pytest.raises(ValidationError):
        PriorOutcome(
            source="harness_seed",
            experiment_id="E1",
            outcome="NO_PROMOTION",
            hypothesis="Self source rejected.",
            evidence_digests=("a" * 64,),
            other_source_outcomes={"harness_seed": "PROMOTED"},
        )
    with pytest.raises(ValidationError):
        PriorOutcome(
            source="harness_seed",
            experiment_id="E1",
            outcome="NO_PROMOTION",
            hypothesis="Same outcome rejected.",
            evidence_digests=("a" * 64,),
            other_source_outcomes={"public.research_experiments": "NO_PROMOTION"},
        )


def test_registry_destination_resolution_read_only_and_error_propagation(tmp_path, monkeypatch, capsys):
    path = tmp_path / "ledger.jsonl"
    monkeypatch.delenv("BAYN_AUDIT_DATABASE_URL", raising=False)
    monkeypatch.delenv("BAYN_RESEARCH_DATABASE_URL", raising=False)

    # Missing configuration fails loudly in API and CLI without emitting local partial output.
    with pytest.raises(ValueError, match="BAYN_AUDIT_DATABASE_URL or BAYN_RESEARCH_DATABASE_URL"):
        query_prior_outcomes(path=path, include_registry=True)
    with pytest.raises(SystemExit) as exc:
        main(["--ledger", str(path), "--include-registry"])
    assert exc.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "BAYN_AUDIT_DATABASE_URL or BAYN_RESEARCH_DATABASE_URL" in captured.err

    # When only BAYN_RESEARCH_DATABASE_URL is configured (or audit URL is blank), uses it in read-only mode.
    connect_calls: list[tuple[str, dict[str, Any]]] = []
    pg_rows = [
        _registry_row("PG-CLI-NO-PROMO", hypothesis="CLI synthetic no-promotion entry.", artifact_sha256="c" * 64),
        _registry_row(
            "BAYN-W10-FAILED-BREAKOUT-20261212", hypothesis="Registry breakout entry.", artifact_sha256="d" * 64
        ),
    ]
    created_connections: list[_SyntheticRegistryConnection] = []

    def fake_connect(url: str, **kwargs: Any) -> _SyntheticRegistryConnection:
        connect_calls.append((url, kwargs))
        conn = _SyntheticRegistryConnection(pg_rows)
        created_connections.append(conn)
        return conn

    monkeypatch.setattr(psycopg, "connect", fake_connect)
    monkeypatch.setenv("BAYN_AUDIT_DATABASE_URL", "   ")
    monkeypatch.setenv("BAYN_RESEARCH_DATABASE_URL", "postgresql://research-ro@standby:5432/bayn")

    main(["--ledger", str(path), "--include-registry", "--text", "CLI synthetic"])
    captured = capsys.readouterr()
    assert captured.err == ""
    lines = [json.loads(line) for line in captured.out.splitlines()]
    assert lines == [
        {
            "source": "public.research_experiments",
            "experiment_id": "PG-CLI-NO-PROMO",
            "outcome": "NO_PROMOTION",
            "hypothesis": "CLI synthetic no-promotion entry.",
            "evidence_digests": ["c" * 64],
        }
    ]
    assert "other_source_outcomes" not in lines[0]
    assert PriorOutcome.model_validate_json(captured.out.strip()).other_source_outcomes == {}
    assert connect_calls[-1][0] == "postgresql://research-ro@standby:5432/bayn"
    assert "default_transaction_read_only=on" in connect_calls[-1][1]["options"]
    assert "statement_timeout=4000" in connect_calls[-1][1]["options"]
    assert connect_calls[-1][1]["connect_timeout"] == 4
    assert created_connections[-1].read_only_at_execute == [True]

    # When both env vars are set, BAYN_AUDIT_DATABASE_URL is preferred and differing verdict renders in CLI JSONL.
    monkeypatch.setenv("BAYN_AUDIT_DATABASE_URL", "postgresql://audit-ro@standby:5432/bayn")
    main(["--ledger", str(path), "--include-registry", "--text", "BAYN-W10-FAILED-BREAKOUT-20261212"])
    captured = capsys.readouterr()
    assert connect_calls[-1][0] == "postgresql://audit-ro@standby:5432/bayn"
    conflict_lines = [json.loads(line) for line in captured.out.splitlines()]
    assert len(conflict_lines) == 2
    assert conflict_lines[0]["source"] == "harness_seed"
    assert conflict_lines[0]["outcome"] == "FALSIFIED"
    assert conflict_lines[0]["other_source_outcomes"] == {"public.research_experiments": "NO_PROMOTION"}
    assert conflict_lines[1]["source"] == "public.research_experiments"
    assert conflict_lines[1]["outcome"] == "NO_PROMOTION"
    assert conflict_lines[1]["other_source_outcomes"] == {"harness_seed": "FALSIFIED"}

    # Connection error on BAYN_AUDIT_DATABASE_URL propagates sanitized error and never falls back to writer URL.
    attempts: list[str] = []

    def fail_connect(url: str, **_kwargs: Any):
        attempts.append(url)
        raise psycopg.OperationalError("connection failed for postgresql://audit-ro:super-secret-pw@db/bayn")

    monkeypatch.setattr(psycopg, "connect", fail_connect)
    with pytest.raises(
        RuntimeError, match=r"read-only registry query failed \(connection\).*BAYN_AUDIT_DATABASE_URL"
    ) as err:
        query_prior_outcomes(path=path, include_registry=True)
    assert "super-secret-pw" not in str(err.value)
    assert attempts == ["postgresql://audit-ro@standby:5432/bayn"]

    # SQLSTATE error propagates with sqlstate and redacts raw DB details.
    class _PermissionDenied(psycopg.ProgrammingError):
        @property
        def sqlstate(self) -> str:
            return "42501"

    err_conn = _SyntheticRegistryConnection([], error=_PermissionDenied("secret-host-detail"))
    with pytest.raises(RuntimeError, match=r"read-only registry query failed \(42501\)") as perm_err:
        query_prior_outcomes(path=path, include_registry=True, registry_connection=err_conn)
    assert "secret-host-detail" not in str(perm_err.value)

    # Malformed DB rows propagate LedgerValidationError without silent omission.
    bad_row = _registry_row("PG-BAD-SHA", artifact_sha256="not-a-sha")
    with pytest.raises(LedgerValidationError):
        query_prior_outcomes(
            path=path, include_registry=True, registry_connection=_SyntheticRegistryConnection([bad_row])
        )

    # Identical duplicate DB row deduplicates; conflicting duplicate DB row raises ValueError.
    dup_row = _registry_row("PG-DUP", artifact_sha256="e" * 64)
    deduped = query_prior_outcomes(
        text="PG-DUP",
        path=path,
        include_registry=True,
        registry_connection=_SyntheticRegistryConnection([dup_row, dict(dup_row)]),
    )
    assert len(deduped) == 1

    conflicting_dup = _registry_row("PG-DUP", verdict="PROMOTED", artifact_sha256="e" * 64)
    with pytest.raises(ValueError, match=r"conflicting experiment ID in public\.research_experiments: PG-DUP"):
        query_prior_outcomes(
            path=path,
            include_registry=True,
            registry_connection=_SyntheticRegistryConnection([dup_row, conflicting_dup]),
        )
