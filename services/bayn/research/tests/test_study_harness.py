"""Tests for reusable study admission, canonical gate evaluation, and bound-artifact writer."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from bayn_research.experiments.study_harness import (
    evaluate_canonical_gates,
    verify_colab_transport,
    verify_cuda_invariants,
    write_canonical_json,
    write_study_artifacts,
)
from bayn_research.playground.colab_runner import CHUNK_BYTES


def _sample_record_fields() -> dict[str, object]:
    return {
        "date": "2026-11-29",
        "git_commit": "a" * 40,
        "compute_target": "google-colab-cuda: NVIDIA A100-SXM4-80GB",
        "hypothesis": "Reusable study harness test hypothesis.",
        "universe": ["AAPL", "MSFT"],
        "dev_cpcv_pbo": 0.10,
        "dev_dsr": 0.98,
        "holdout_cost_surface": {"sealed_holdout": {"looks_consumed": 0, "status": "untouched"}},
        "corr_vs_b0": 0.03,
        "corr_vs_macro_v3": 0.05,
        "verdict": "NO_PROMOTION",
        "notes": "Retrospective test.",
    }


def test_verify_colab_transport_and_cuda_invariants_pass_and_fail_closed(tmp_path: Path) -> None:
    gpu = {
        "cuda": True,
        "device": "NVIDIA A100-SXM4-80GB",
        "schema": "bayn.research.alpha99.cuda.v1",
        "primary": "arm_a",
        "arms": ["arm_a", "arm_b"],
        "phases": [0, 1],
        "seeds": [7, 11],
        "authority_state": "OBSERVE",
        "crypto_observations": 0,
        "sealed_looks": 0,
        "replay_parity_max": {"returns": 1e-15, "turnover": 0.0, "short_borrow": 0.0},
    }
    canonical = {
        "experiment_id": "ALPHA-99",
        "hypothesis": "Test",
        "pack_kind": "archive",
        "universe": ["AAPL", "MSFT"],
        "max_date": "2023-12-29",
    }
    gpu_sha = write_canonical_json(tmp_path / "gpu.json", gpu)
    can_sha = write_canonical_json(tmp_path / "canonical.json", canonical)
    write_canonical_json(
        tmp_path / "transport.json",
        {
            "lease_minutes": 60,
            "chunk_bytes": CHUNK_BYTES,
            "runtimes_after_cleanup": [],
            "runtime_spec": {"variant": "VARIANT_GPU", "accelerator": "A100", "shape": "SHAPE_HIGHMEM"},
            "files": {"gpu.json": gpu_sha, "canonical.json": can_sha},
        },
    )

    _, parsed_gpu, parsed_canonical = verify_colab_transport(tmp_path, ("gpu.json", "canonical.json"))
    verify_cuda_invariants(
        parsed_gpu,
        parsed_canonical,
        experiment_id="ALPHA-99",
        hypothesis="Test",
        primary="arm_a",
        labels=("arm_a", "arm_b"),
        phases=(0, 1),
        seeds=(7, 11),
        universe=("AAPL", "MSFT"),
        dev_end="2023-12-29",
        schema="bayn.research.alpha99.cuda.v1",
    )

    # Leaked runtime fails closed
    bad_transport = json.loads((tmp_path / "transport.json").read_bytes())
    bad_transport["runtimes_after_cleanup"] = ["runtimes/leaked"]
    write_canonical_json(tmp_path / "transport.json", bad_transport)
    with pytest.raises(ValueError, match="Colab transport"):
        verify_colab_transport(tmp_path, ("gpu.json", "canonical.json"))

    # Sealed look violation fails closed
    with pytest.raises(ValueError, match="invariant failed"):
        verify_cuda_invariants(
            {**parsed_gpu, "sealed_looks": 1},
            parsed_canonical,
            experiment_id="ALPHA-99",
            hypothesis="Test",
            primary="arm_a",
            labels=("arm_a", "arm_b"),
            phases=(0, 1),
            seeds=(7, 11),
            universe=("AAPL", "MSFT"),
            dev_end="2023-12-29",
            schema="bayn.research.alpha99.cuda.v1",
        )

    # Bool parity value fails closed
    with pytest.raises(ValueError, match="invariant failed"):
        verify_cuda_invariants(
            {**parsed_gpu, "replay_parity_max": {"returns": False, "turnover": 0.0, "short_borrow": 0.0}},
            parsed_canonical,
            experiment_id="ALPHA-99",
            hypothesis="Test",
            primary="arm_a",
            labels=("arm_a", "arm_b"),
            phases=(0, 1),
            seeds=(7, 11),
            universe=("AAPL", "MSFT"),
            dev_end="2023-12-29",
            schema="bayn.research.alpha99.cuda.v1",
        )


def test_evaluate_canonical_gates_requires_all_gates_for_promotion() -> None:
    rng = np.random.default_rng(7)
    base = 0.0012 + rng.normal(0.0, 0.004, size=252)
    pooled = np.stack(
        [
            np.stack([base + 0.0001, base, base - 0.00005]),
            np.stack([base * 0.5 + 0.0001, base * 0.5, base * 0.5 - 0.00005]),
        ]
    )
    canonical = {
        "dev_gates": {"causality": True},
        "stress": {
            "phase_average": {"rho_B0": 0.04, "rho_MacroV3": 0.08, "phases": 2, "phase_sharpes_5bp": [1.3, 1.4]}
        },
    }
    cpcv = {
        "5": {"pbo": 0.05, "dsr": 0.99, "positive_test_fraction": 1.0},
        "10": {"pbo": 0.10, "dsr": 0.97, "positive_test_fraction": 0.95},
    }
    formal = {"shadow": {"marginal_log_growth": 0.0012}, "recursive": {"arm_a": {"prospectivePromoted": True}}}

    _, gates, verdict = evaluate_canonical_gates(
        canonical,
        pooled,
        cpcv,
        formal,
        labels=("arm_a", "arm_b"),
        primary="arm_a",
        costs=(0, 5, 10),
        fold_costs=(5, 10),
        min_sharpe=(1.1, 0.9),
        max_pbo=0.25,
        min_dsr=0.95,
        min_positive_fraction=0.80,
        max_correlation=0.20,
        cadence=2,
        complete_folds=True,
        native_prefix_ok=True,
        all_phases_active=True,
    )
    assert verdict == "PROMOTED"
    assert all(gates.values())

    _, gates_no_ebh, verdict_no_ebh = evaluate_canonical_gates(
        canonical,
        pooled,
        cpcv,
        {"shadow": {"marginal_log_growth": 0.0012}, "recursive": {"arm_a": {"prospectivePromoted": False}}},
        labels=("arm_a", "arm_b"),
        primary="arm_a",
        costs=(0, 5, 10),
        fold_costs=(5, 10),
        min_sharpe=(1.1, 0.9),
        max_pbo=0.25,
        min_dsr=0.95,
        min_positive_fraction=0.80,
        max_correlation=0.20,
        cadence=2,
        complete_folds=True,
        native_prefix_ok=True,
        all_phases_active=True,
    )
    assert verdict_no_ebh == "NO_PROMOTION"
    assert gates_no_ebh["prospective_e_bh"] is False

    # Missing CPCV rows must fail closed rather than passing vacuously.
    _, gates_empty_cpcv, verdict_empty_cpcv = evaluate_canonical_gates(
        canonical,
        pooled,
        {},
        formal,
        labels=("arm_a", "arm_b"),
        primary="arm_a",
        costs=(0, 5, 10),
        fold_costs=(5, 10),
        min_sharpe=(1.1, 0.9),
        max_pbo=0.25,
        min_dsr=0.95,
        min_positive_fraction=0.80,
        max_correlation=0.20,
        cadence=2,
        complete_folds=True,
        native_prefix_ok=True,
        all_phases_active=True,
    )
    assert verdict_empty_cpcv == "NO_PROMOTION"
    assert gates_empty_cpcv["phase_pooled_pbo"] is False
    assert gates_empty_cpcv["phase_pooled_dsr"] is False
    assert gates_empty_cpcv["phase_pooled_positive_folds"] is False


def test_write_study_artifacts_binds_exact_report_sha256_and_passes_layout_guard(tmp_path: Path) -> None:
    experiments = tmp_path / "experiments"
    experiments.mkdir()
    (experiments / "ledger.jsonl").write_text("", encoding="utf-8")
    (experiments / "cohort-registry.json").write_text("{}\n", encoding="utf-8")

    result = write_study_artifacts(
        "ALPHA-99",
        report_markdown="# ALPHA-99\n\nVerified study report.\n",
        record_fields=_sample_record_fields(),
        ontology_delta={"schemaVersion": "bayn.ontology.delta.v1", "experimentId": "ALPHA-99"},
        preregistration={"experiment_id": "ALPHA-99", "arms": ["arm_a"]},
        experiments_dir=experiments,
    )
    study_root = experiments / "studies" / "alpha99"
    assert (study_root / "preregistration.json").is_file()
    assert (study_root / "receipt.json").is_file()
    assert (study_root / "report.md").is_file()
    assert (study_root / "ontology-delta.json").is_file()
    expected_sha = hashlib.sha256((study_root / "report.md").read_bytes()).hexdigest()
    assert result["report_sha256"] == expected_sha
    receipt = json.loads((study_root / "receipt.json").read_bytes())
    assert receipt["artifact_sha256"] == expected_sha
    assert "artifact_sha256 binds the checked-in Markdown report." in receipt["notes"]
