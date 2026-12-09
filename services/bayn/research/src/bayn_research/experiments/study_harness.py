"""Reusable study admission, gate evaluation, and bound-artifact writer for Bayn research.

New studies under ``bayn_research.studies.<study_id>`` should reuse these primitives rather
than duplicating 250+ lines of provenance checks, gate aggregation, and SHA-256 receipt
binding in per-study ``alphaNN_formal.py`` scripts.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import numpy as np

from bayn_research.experiments.layout import (
    EXPERIMENTS_DIR,
    ontology_delta_path,
    preregistration_path,
    receipt_path,
    report_path,
    require_private_directory,
    study_dir,
)
from bayn_research.experiments.ledger import ExperimentRecord, canonical_json_dumps
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.receipt_integrity import check_report_binding, read_receipt, validate_experiments_layout
from bayn_research.validation.portfolio import performance


def read_json(path: Path) -> Any:
    return json.loads(path.read_bytes())


def write_canonical_json(path: Path, payload: Mapping[str, Any]) -> str:
    """Write formatted UTF-8 JSON with trailing newline and return its SHA-256 hex digest."""
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n").encode("utf-8")
    path.write_bytes(raw)
    return hashlib.sha256(raw).hexdigest()


def _is_finite_real(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def verify_colab_transport(
    cuda_dir: Path,
    expected_outputs: Sequence[str],
    *,
    expected_lease_minutes: int = 60,
    expected_chunk_bytes: int = CHUNK_BYTES,
    accelerator_matcher: Any | None = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Verify detached Colab CUDA transport, runtime cleanup, and file SHA-256 readbacks."""
    transport = read_json(cuda_dir / "transport.json")
    gpu = read_json(cuda_dir / "gpu.json")
    canonical = read_json(cuda_dir / "canonical.json")
    spec = transport.get("runtime_spec")
    files = transport.get("files")
    base_dir = cuda_dir.resolve()
    files_ok = isinstance(files, Mapping) and set(files) == set(expected_outputs)
    if files_ok:
        for name, digest in files.items():
            candidate = (cuda_dir / name).resolve()
            if candidate.parent != base_dir or not candidate.is_file() or sha256_file(candidate) != digest:
                files_ok = False
                break
    if (
        not isinstance(spec, Mapping)
        or not files_ok
        or transport.get("lease_minutes") != expected_lease_minutes
        or transport.get("chunk_bytes") != expected_chunk_bytes
        or transport.get("runtimes_after_cleanup") != []
        or spec.get("variant") != "VARIANT_GPU"
        or spec.get("accelerator") not in AUTO_ACCELERATORS
        or spec.get("shape") not in AUTO_SHAPES
        or gpu.get("cuda") is not True
        or (accelerator_matcher is not None and not accelerator_matcher(spec["accelerator"], gpu.get("device", "")))
    ):
        raise ValueError("Colab transport, GPU runtime spec, cleanup, or output digest verification failed")
    return transport, gpu, canonical


def verify_cuda_invariants(
    gpu: Mapping[str, Any],
    canonical: Mapping[str, Any],
    *,
    experiment_id: str,
    hypothesis: str,
    primary: str,
    labels: Sequence[str],
    phases: Sequence[int],
    seeds: Sequence[int],
    universe: Sequence[str],
    dev_end: str,
    schema: str,
    max_parity_error: float = 1e-12,
) -> None:
    """Enforce non-negotiable Bayn research invariants (OBSERVE, zero crypto, zero sealed looks, parity)."""
    parity = gpu.get("replay_parity_max")
    if (
        gpu.get("schema") != schema
        or gpu.get("primary") != primary
        or gpu.get("arms") != list(labels)
        or gpu.get("phases") != list(phases)
        or gpu.get("seeds") != list(seeds)
        or gpu.get("authority_state") != "OBSERVE"
        or gpu.get("crypto_observations") != 0
        or gpu.get("sealed_looks") != 0
        or not isinstance(parity, Mapping)
        or set(parity) != {"returns", "turnover", "short_borrow"}
        or any(not (_is_finite_real(v) and 0 <= v <= max_parity_error) for v in parity.values())
        or canonical.get("experiment_id") != experiment_id
        or canonical.get("hypothesis") != hypothesis
        or canonical.get("pack_kind") != "archive"
        or canonical.get("universe") != list(universe)
        or canonical.get("max_date") != dev_end
    ):
        raise ValueError(f"{experiment_id}: CUDA provenance, parity, zero-crypto, or sealed-look invariant failed")


def evaluate_canonical_gates(
    canonical: Mapping[str, Any],
    pooled: np.ndarray,
    cpcv: Mapping[str, Mapping[str, Any]],
    formal: Mapping[str, Any],
    *,
    labels: Sequence[str],
    primary: str,
    costs: Sequence[int],
    fold_costs: Sequence[int],
    min_sharpe: Sequence[float],
    max_pbo: float,
    min_dsr: float,
    min_positive_fraction: float,
    max_correlation: float,
    cadence: int,
    complete_folds: bool,
    native_prefix_ok: bool,
    all_phases_active: bool,
) -> tuple[dict[str, Any], dict[str, bool], str]:
    """Compute canonical phase-pooled metrics, evaluate all promotion gates, and return verdict."""
    if not fold_costs or len(fold_costs) != len(min_sharpe):
        raise ValueError("fold_costs and min_sharpe must be non-empty and equal length")
    if primary not in labels:
        raise ValueError(f"primary arm {primary!r} not in labels")
    metrics = {
        label: {str(bp): performance(net, 252) for bp, net in zip(costs, series, strict=True)}
        for label, series in zip(labels, pooled, strict=True)
    }
    phase = canonical["stress"]["phase_average"]
    raw_dev_gates = canonical.get("dev_gates")
    gates: dict[str, bool] = (
        {str(k): v is True for k, v in raw_dev_gates.items()}
        if isinstance(raw_dev_gates, Mapping) and raw_dev_gates
        else {"dev_gates_present": False}
    )
    for bp, floor in zip(fold_costs, min_sharpe, strict=True):
        sr = metrics[primary][str(bp)]["sharpe"]
        gates[f"phase_pooled_sharpe_{bp}bp"] = _is_finite_real(sr) and sr >= floor
    required_cpcv_keys = [str(bp) for bp in fold_costs]
    cpcv_rows = [cpcv[key] for key in required_cpcv_keys] if all(key in cpcv for key in required_cpcv_keys) else []
    distinct_cost = 5 if 5 in costs else fold_costs[0]
    marginal_log_growth = formal.get("shadow", {}).get("marginal_log_growth")
    gates.update(
        phase_pooled_pbo=bool(cpcv_rows)
        and all(_is_finite_real(row.get("pbo")) and row["pbo"] <= max_pbo for row in cpcv_rows),
        phase_pooled_dsr=bool(cpcv_rows)
        and all(_is_finite_real(row.get("dsr")) and row["dsr"] >= min_dsr for row in cpcv_rows),
        phase_pooled_positive_folds=bool(cpcv_rows)
        and all(
            _is_finite_real(row.get("positive_test_fraction"))
            and row["positive_test_fraction"] >= min_positive_fraction
            for row in cpcv_rows
        ),
        phase_pooled_orthogonal=all(
            _is_finite_real(rho := phase.get(key)) and abs(rho) < max_correlation for key in ("rho_B0", "rho_MacroV3")
        ),
        distinct_phase_pooled_paths=int(np.unique(pooled[:, costs.index(distinct_cost)], axis=0).shape[0])
        == len(labels),
        native_complete_folds=complete_folds is True,
        native_bitwise_price_and_filing_prefix=native_prefix_ok is True,
        all_phases_executable=bool(
            all_phases_active is True
            and phase.get("phases") == cadence
            and len(phase.get("phase_sharpes_5bp", [])) == cadence
        ),
        positive_shadow_marginal_log_growth=_is_finite_real(marginal_log_growth) and marginal_log_growth > 0,
        prospective_e_bh=formal.get("recursive", {}).get(primary, {}).get("prospectivePromoted") is True,
    )
    verdict = "PROMOTED" if all(gates.values()) else "NO_PROMOTION"
    return metrics, gates, verdict


def write_study_artifacts(
    experiment_id: str,
    *,
    report_markdown: str,
    record_fields: Mapping[str, Any],
    ontology_delta: Mapping[str, Any] | None = None,
    preregistration: Mapping[str, Any] | None = None,
    phase: str | None = None,
    experiments_dir: Path = EXPERIMENTS_DIR,
) -> dict[str, Any]:
    """Write canonical per-study artifacts, bind exact report SHA-256, and verify layout."""
    require_private_directory(experiments_dir)
    target_dir = study_dir(experiment_id, experiments_dir=experiments_dir)
    target_dir.mkdir(parents=True, exist_ok=True)

    written: dict[str, str] = {}
    if preregistration is not None:
        p_path = preregistration_path(experiment_id, experiments_dir=experiments_dir)
        written[p_path.name] = write_canonical_json(p_path, preregistration)

    rep_path = report_path(experiment_id, phase=phase, experiments_dir=experiments_dir)
    rep_bytes = report_markdown.encode("utf-8")
    rep_path.write_bytes(rep_bytes)
    report_sha = hashlib.sha256(rep_bytes).hexdigest()
    written[rep_path.name] = report_sha

    notes = str(record_fields.get("notes", "")).strip()
    if "artifact_sha256 binds the archived Markdown report." not in notes:
        notes = f"{notes} artifact_sha256 binds the archived Markdown report.".strip()
    record = ExperimentRecord.from_dict(
        {
            **record_fields,
            "experiment_id": experiment_id,
            "artifact_sha256": report_sha,
            "notes": notes,
        }
    )
    rec_path = receipt_path(experiment_id, phase=phase, experiments_dir=experiments_dir)
    rec_raw = (json.dumps(record.to_dict(), indent=2, sort_keys=True, allow_nan=False) + "\n").encode("utf-8")
    rec_path.write_bytes(rec_raw)
    written[rec_path.name] = hashlib.sha256(rec_raw).hexdigest()

    if ontology_delta is not None:
        delta_path = ontology_delta_path(experiment_id, phase=phase, experiments_dir=experiments_dir)
        written[delta_path.name] = write_canonical_json(delta_path, ontology_delta)

    # Fail closed immediately if the receipt binding or directory layout is invalid.
    check_report_binding(read_receipt(rec_path.read_bytes()), rep_path)
    validate_experiments_layout(experiments_dir)
    return {
        "study_dir": str(target_dir),
        "report_sha256": report_sha,
        "ledger_line": canonical_json_dumps(record.to_dict()),
        "files": written,
    }
