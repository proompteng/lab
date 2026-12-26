from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import io
import json
import os
import subprocess
import sys
from dataclasses import replace
from types import SimpleNamespace
from zipfile import ZipFile

import numpy as np
import pytest

from bayn_research.experiments.alpha41_formal import warmup_reference_adv
from bayn_research.experiments.alpha41_spec import (
    DRAWS,
    LABELS,
    PRIMARY,
    RISK_MINIMUM,
    SEEDS,
    WARMUP,
    fit_mask,
    folds,
    registration_bytes,
    training_origins,
)
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.experiments.run_alpha41 import (
    ACCELERATORS,
    PACKAGE,
    REMOTE_SRC,
    SOURCES,
    accept_readback,
    allocate,
    gpu_specs,
)
from bayn_research.kernels.xbrl_factor_ops import XbrlFact
from bayn_research.models.alpha41_edgar import (
    EARNINGS_CATALOG_SCHEMA,
    Filing,
    Trade,
    collect_earnings_catalog,
    load_earnings_catalog,
    opportunistic,
    parse_ownership,
    submission_rows,
)
from bayn_research.models.alpha41_panel import decision_row, event_features, insider_features, original_quality
from bayn_research.playground.colab_runner import ColabFailure

CIK = "0000320193"
A, B, C = "0000000001", "0000000002", "0000000003"


def filing(day, row, *, form="4", hour="16:00:00", period="", items=()):
    return Filing(CIK, f"{CIK}-{day[2:4]}-{row:06}", form, day, f"{day}T{hour}Z", period, "owner.xml", items)


def ownership(checkbox, footnote="", owner=A):
    return f"""
    <ownershipDocument>
      <documentType>4</documentType><issuer><issuerCik>{CIK}</issuerCik></issuer>
      <aff10b5One>{checkbox}</aff10b5One>
      <reportingOwner>
        <reportingOwnerId><rptOwnerCik>{owner}</rptOwnerCik></reportingOwnerId>
        <reportingOwnerRelationship>
          <isOfficer>1</isOfficer><officerTitle>SVP and CFO</officerTitle>
        </reportingOwnerRelationship>
      </reportingOwner>
      <nonDerivativeTable>
        <nonDerivativeTransaction>
           <transactionDate><value>2023-07-03-04:00</value></transactionDate>
           <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
           <transactionAmounts>
             <transactionShares><value>125</value></transactionShares>
             <transactionPricePerShare><value>81.2</value></transactionPricePerShare>
             <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
           </transactionAmounts>
        </nonDerivativeTransaction>
        <nonDerivativeTransaction><transactionCoding><transactionCode>F</transactionCode></transactionCoding></nonDerivativeTransaction>
      </nonDerivativeTable>
      <footnotes><footnote id="F1">{footnote}</footnote></footnotes>
    </ownershipDocument>
    """.encode()


def test_form_4_uses_priced_market_trades_only_and_excludes_both_plan_disclosures():
    record = filing("2023-07-03", 1)
    assert parse_ownership(ownership("0"), record) == ("eligible", (Trade(A, "2023-07-03", -10_150.0, 2),))
    assert parse_ownership(ownership("true"), record) == ("plan", ())
    assert parse_ownership(ownership("", "Pursuant to Rule 10b5\u20131"), record) == ("plan", ())
    wrong_issuer = replace(record, cik="0000000042")
    assert parse_ownership(ownership("0"), wrong_issuer) == ("reporter_not_issuer", ())


def test_opportunistic_history_uses_three_completed_visible_calendar_years():
    rows = []
    i = 0

    def disclose(owner, trade_day, day=None):
        nonlocal i
        i += 1
        rows.append((filing(day or trade_day, i), (Trade(owner, trade_day, 100.0, 1.5),)))

    for year, varied in zip((2013, 2014, 2015), ("01-05", "05-05", "03-05"), strict=True):
        disclose(A, f"{year}-{varied}")
        disclose(B, f"{year}-01-05")  # Always January: routine in 2016.
    disclose(C, "2013-04-05")
    disclose(C, "2014-05-05")
    disclose(C, "2015-06-05", "2016-01-08")  # Accepted after the January classification freeze.
    disclose(A, "2016-03-10")
    disclose(B, "2016-03-10")
    disclose(C, "2016-03-10")
    observed = opportunistic(rows)
    assert len(observed) == 1 and next(iter(observed.values()))[0].owner == A
    disclose(A, "2015-01-11", "2016-09-01")
    appended = opportunistic(rows)
    assert {key: appended[key] for key in observed} == observed


def test_submission_items_obey_exact_cutoff_and_early_close():
    dates = np.asarray(["2023-07-03", "2023-07-05", "2023-07-06"])
    first = filing("2023-07-03", 3, form="8-K", hour="16:59:59", items=("2.02", "8.01"))
    at_close = filing("2023-07-03", 4, form="8-K", hour="17:00:00", items=("4.02",))
    assert decision_row(dates, first) == 0
    assert decision_row(dates, at_close) == 1
    np.testing.assert_array_equal(
        event_features(dates, [first, first, at_close]),
        [
            [1, 0, 0, 0, 0, 1],
            [0, 0, 0, 1, 0, 0],
            [0, 0, 0, 0, 0, 0],
        ],
    )
    page = {
        "form": ["8-K", "8-K"],
        "accessionNumber": [first.accession, at_close.accession],
        "filingDate": ["2023-12-29"] * 2,
        "acceptanceDateTime": ["2023-12-30T01:59:59.000Z", "2023-12-30T05:00:00.000Z"],
        "reportDate": [""] * 2,
        "primaryDocument": ["doc.htm"] * 2,
        "items": ["2.02,5.02,9.01", "1.01"],
    }
    (accepted,) = submission_rows(CIK, page)
    assert accepted.items == ("2.02", "5.02")
    with pytest.raises(ValueError, match="exact time and offset"):
        list(submission_rows(CIK, page | {"acceptanceDateTime": ["2023-12-29", "2023-12-29"]}))


def test_clusters_count_distinct_ceos_and_directors_and_keep_signed_flow():
    dates = np.arange(np.datetime64("2023-01-04"), np.datetime64("2023-01-12")).astype("U10")
    rows = [
        (filing(dates[0], 1), [Trade(A, dates[0], 100.0, 2.0)]),
        (filing(dates[1], 2), [Trade(A, dates[1], 100.0, 2.0), Trade(C, dates[1], 100.0, 0.5)]),
        (filing(dates[2], 3), [Trade(B, dates[2], 100.0, 1.0), Trade(C, dates[2], -80.0, 0.5)]),
    ]
    result = insider_features(dates, rows)
    np.testing.assert_array_equal(result[:3, 0], [0, 0, 2])
    np.testing.assert_array_equal(result[:3, -1], [200, 250, 60])
    assert result[6, 0] == 0 and result[6, 1] == 2
    changed = [*rows, (filing(dates[-1], 4), [Trade(C, dates[-1], 1_000.0, 1.0)])]
    assert result[:-1].tobytes() == insider_features(dates, changed)[:-1].tobytes()


def test_xbrl_original_accession_and_full_next_session_before_activation():
    dates = np.asarray(["2021-11-03", "2021-11-04", "2021-11-05", "2021-11-08", "2021-11-09", "2021-11-10"])
    first = filing("2020-11-04", 1, form="10-Q", period="2020-09-30")
    second = filing("2021-11-04", 2, form="10-Q", period="2021-09-30")
    amended = filing("2021-11-05", 3, form="10-Q/A", period="2021-09-30")
    comparative = filing("2021-11-04", 4, form="10-Q", period="2021-09-30")

    def assets(value, source, period=None):
        return XbrlFact(
            "assets",
            None,
            dt.date.fromisoformat(period or source.period),
            dt.date.fromisoformat(source.filed),
            source.accession,
            0,
            value,
        )

    originals = [assets(100, first), assets(120, second)]
    later = [*originals, assets(220, amended), assets(70, comparative, period="2020-09-30")]
    underlying = original_quality(dates, {CIK: originals}, [first, second])
    with_revisions = original_quality(dates, {CIK: later}, [first, second, amended, comparative])
    assert underlying.tobytes() == with_revisions.tobytes()
    assert np.isnan(underlying[:3, -1]).all()
    np.testing.assert_allclose(underlying[3:, -1], 0.2)


def test_cpcv_has_fixed_training_warmup_and_excludes_every_unmatured_or_cut_label():
    design = folds(2012)
    assert len(design) == 20 and len(LABELS) == 12 and len(set(LABELS)) == 12 and PRIMARY in LABELS
    for fold in design:
        tail = np.zeros(2012 - WARMUP, dtype=bool)
        tail[fold.train_indices] = True
        mask = fit_mask(tail)
        assert WARMUP >= 252 and mask[:WARMUP].all()
        assert not mask[WARMUP + fold.test_indices].any()
        initial = training_origins(mask, WARMUP, 21)
        assert len(initial) >= 252
        assert initial[0] == RISK_MINIMUM and initial[-1] + 22 < WARMUP
        for row in training_origins(mask, 1500, 21, periods=3):
            assert row + 64 < 1500 and mask[row : row + 65].all()
        # Appending a different future membership cannot change past label admission.
        changed = mask.copy()
        changed[1500:] = ~changed[1500:]
        assert training_origins(mask, 1500, 21).tobytes() == training_origins(changed, 1500, 21).tobytes()


def test_formal_liquidity_does_not_use_pre_ipo_missing_volume():
    bars = np.full((3, 3, 6), np.nan)
    bars[:, :2, 3] = 10
    bars[:, :2, 4] = [[100, 210], [150, 230], [200, 250]]
    assert warmup_reference_adv(bars) == (1580.0, 2)
    with pytest.raises(ValueError, match="No warmup observations"):
        warmup_reference_adv(bars[:, 2:])


def test_preregistration_and_gpu_selection_are_exact():
    file = EXPERIMENTS_DIR / "studies/alpha41/preregistration.json"
    assert json.loads(file.read_bytes()) == json.loads(registration_bytes())
    specs = [
        {"eligible": True, "key": {"accelerator": gpu, "shape": shape, "variant": "VARIANT_GPU"}}
        for gpu, shape in reversed(ACCELERATORS)
    ] + [
        {"eligible": True, "key": {"accelerator": "NONE", "shape": "SHAPE_STANDARD", "variant": "VARIANT_CPU"}},
        {"eligible": False, "key": {"accelerator": "B200", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
    ]
    assert [(row["accelerator"], row["shape"]) for row in gpu_specs({"runtimeSpecs": specs})] == list(ACCELERATORS)
    premium_only = [
        {"eligible": True, "key": {"accelerator": "G4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "H100", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
    ]
    assert [(row["accelerator"], row["shape"]) for row in gpu_specs({"runtimeSpecs": premium_only})] == [
        ("H100", "SHAPE_HIGHMEM"),
        ("G4", "SHAPE_STANDARD"),
    ]


def test_detached_colab_package_imports_the_unmodified_canonical_evaluator(tmp_path):
    # Match the detached launcher's cwd and import path, not the editable local installation.
    root = tmp_path / "lease"
    package = root / REMOTE_SRC / "bayn_research"
    for relative in SOURCES:
        path = package / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((PACKAGE / relative).read_bytes())
    command = (
        "import sys; from pathlib import Path; from bayn_research.playground import evaluate; "
        "from bayn_research.experiments.ontology_bridge import DEFAULT_SCHEMA; "
        "assert Path(evaluate.__file__).is_relative_to(sys.argv[1]); assert callable(evaluate.evaluate); "
        "assert DEFAULT_SCHEMA == Path(sys.argv[1]) / 'docs/bayn/ontology/knowledge-delta.schema.json'"
    )
    subprocess.run(
        [sys.executable, "-c", command, str(root)],
        cwd=root,
        env=dict(os.environ, PYTHONPATH=str(root / REMOTE_SRC)),
        check=True,
    )


def test_digest_bound_causality_failure_retains_diagnostics_and_still_fails_closed(tmp_path):
    manifest = {"pack_sha256": "a" * 64}
    sweep = {
        "input_manifest": manifest,
        "arms": LABELS,
        "primary": PRIMARY,
        "seeds": SEEDS,
        "sessions": 2012,
        "warmup_sessions": WARMUP,
        "split_membership": list(range(20)),
        "sealed_looks": 0,
        "authority": "OBSERVE",
        "stationary_bootstrap": {"draws_per_cost": DRAWS},
        "cpcv": {"5": {"complete_folds": True}, "10": {"complete_folds": True}},
        "compute": {"cuda": "13.0", "device": "Tesla T4", "cpu_training_or_sweep_fallback": False},
        "causality": {
            "by_arm": {
                label: {
                    "bitwise_equal_prefix": label != PRIMARY,
                    "signed_share_prefix_equal": True,
                    "changed_tail": True,
                }
                for label in LABELS
            }
        },
    }
    canonical = {
        "preregistration": manifest,
        "eligible_to_request_sealed": False,
        "causality": [{"bitwise_equal_prefix": True}],
    }
    packet = io.BytesIO()
    with ZipFile(packet, "w") as out:
        out.writestr("sweep.json", json.dumps(sweep))
        out.writestr("canonical.json", json.dumps(canonical))
        out.writestr("paths.npz", b"synthetic checkpoint")
    raw = packet.getvalue()
    transport = {
        "result_sha256": hashlib.sha256(raw).hexdigest(),
        "runtimes_after_cleanup": [],
        "runtime_spec": {"accelerator": "T4"},
    }
    directory = tmp_path / "failed"
    with pytest.raises(ColabFailure, match="colab_causality_failed"):
        accept_readback(raw, manifest, transport, directory)
    saved = json.loads((directory / "sweep.json").read_bytes())
    assert saved["transport"] == transport
    assert not saved["causality"]["by_arm"][PRIMARY]["bitwise_equal_prefix"]
    assert (directory / "paths.npz").read_bytes() == b"synthetic checkpoint"


def test_risk_repair_reapplies_dollar_gross_after_redistribution():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.alpha41_cuda import feasible_target, sized_vol

    # Capping two high-risk names redistributes risk into lower-vol names, which
    # can increase dollar gross even if the input book was exactly at its limit.
    side = torch.tensor([0.30, *([0.20 / 9] * 9)], dtype=torch.float64)
    w = torch.cat((side, -side))[None, None]
    sigma = torch.tensor([2.0, *([0.3] * 9)] * 2, dtype=w.dtype)[None, None]
    cov = torch.diag_embed(sigma[:, 0].square())
    mask = torch.ones_like(w, dtype=torch.bool)
    sectors = torch.ones((w.shape[-1], 1), dtype=w.dtype)
    result, blocked = feasible_target(w, mask, torch.zeros_like(w), sectors, cov, sigma, 0.12)
    contribution = (result * sigma).square()
    assert not bool(blocked.any())
    assert 0.99 < float(result.abs().sum()) <= 1.000000000001
    assert abs(float(result.sum())) < 1e-12
    assert 0 < float(sized_vol(result, cov)) <= 0.120000000001
    assert float(contribution.max() / contribution.sum()) <= 0.100000001


def test_fold_prefix_rebuild_preserves_original_batched_cuda_lane(monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments import alpha41_worker

    def arm(_market, _trial):
        return SimpleNamespace(scores=lambda fits: torch.zeros((2, len(fits), 3), dtype=torch.float64))

    def controller(_arm, scores):
        # A lane-specific floating-point sentinel models a CUDA alignment-sensitive reduction.
        lanes = torch.arange(scores.shape[1], dtype=torch.float64)
        return scores.transpose(0, 1).contiguous() + lanes[:, None, None] * 1e-16, None, {}

    monkeypatch.setattr(alpha41_worker, "Arm", arm)
    monkeypatch.setattr(alpha41_worker, "target_weights", controller)
    masks = [np.ones(3, dtype=bool)] * 4
    original, _, _ = alpha41_worker.fitted(None, 0, masks, 4)
    rebuilt, _, _ = alpha41_worker.fitted(None, 0, [masks[3]], 4, lane=3)
    assert original[3:4].numpy().tobytes() == rebuilt.numpy().tobytes()
    assert original[0:1].numpy().tobytes() != rebuilt.numpy().tobytes()


def test_colab_retries_all_shapes_and_proves_owned_delete_before_return():
    clock, waits, creates, same_id = [0.0], [], [], []
    runtimes = {}
    events = []
    session_requests = []

    async def sleep(seconds):
        waits.append(seconds)
        clock[0] += seconds

    async def call(name, payload):
        events.append(name)
        if name == "list_runtimes":
            return {"runtimes": list(runtimes.values())}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {"eligible": True, "key": {"variant": "VARIANT_GPU", "accelerator": a, "shape": s}}
                    for a, s in ACCELERATORS
                ]
            }
        if name == "create_runtime":
            key = payload["runtime"]["runtimeSpec"]
            creates.append((key["accelerator"], key["shape"]))
            if len(creates) < 2 * len(ACCELERATORS):
                raise ColabFailure("FAILED_PRECONDITION")
            value = {"name": "runtimes/" + payload["runtimeId"]}
            runtimes[value["name"]] = value
            return value
        if name == "create_session":
            session_requests.append(payload.copy())
            if len(session_requests) == 1:
                raise ColabFailure("colab_tool_error")
            return {"name": payload["parent"] + "/sessions/" + payload["sessionId"]}
        if name == "execute_code":
            same_id.append(payload["executionId"])
            if len(same_id) == 1:
                raise ColabFailure("DEADLINE_EXCEEDED")
            return {"stdout": "confirmed"}
        if name == "delete_session":
            return {}
        if name == "delete_runtime":
            del runtimes[payload["name"]]
            return {}
        raise AssertionError(name)

    async def work(execute):
        return await execute("print('confirmed')")

    result = asyncio.run(allocate(work, call, sleep=sleep, now=lambda: clock[0]))
    assert creates == list(ACCELERATORS) * 2
    assert 150 in waits and same_id[0] == same_id[1]
    assert session_requests[0] == session_requests[1]
    assert result["stdout"] == "confirmed" and result["runtimes_after_cleanup"] == []
    assert result["lease_minutes"] == 60 and events[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_submission_rows_accepts_list_items_and_custom_cutoff():
    page = {
        "form": ["8-K", "8-K/A", "4", "10-Q"],
        "accessionNumber": [
            "0000320193-25-000001",
            "0000320193-25-000002",
            "0000320193-25-000003",
            "0000320193-26-000004",
        ],
        "filingDate": ["2025-05-01", "2025-05-02", "2025-05-03", "2026-12-26"],
        "acceptanceDateTime": [
            "2025-05-01T20:30:00.000Z",
            "2025-05-02T20:30:00.000Z",
            "2025-05-03T20:30:00.000Z",
            "2026-12-26T20:30:00.000Z",
        ],
        "reportDate": ["2025-03-31"] * 4,
        "primaryDocument": ["doc.htm"] * 4,
        "items": [["2.02", "9.01"], "2.02; 5.02", "", []],
    }
    rows = list(
        submission_rows(
            CIK,
            page,
            forms=("8-K", "8-K/A", "10-Q", "10-K"),
            start_date="2025-01-01",
            cutoff_date="2026-12-24",
        )
    )
    assert [(r.form, r.accession, r.items) for r in rows] == [
        ("8-K", "0000320193-25-000001", ("2.02",)),
        ("8-K/A", "0000320193-25-000002", ("2.02", "5.02")),
    ]


def test_collect_and_load_earnings_catalog_verifies_digests_and_cutoff(tmp_path):
    recent_payload = {
        "filings": {
            "recent": {
                "form": ["8-K", "8-K", "8-K/A", "4", "10-Q", "10-K", "8-K"],
                "accessionNumber": [
                    "0000320193-23-000001",
                    "0000320193-23-000002",
                    "0000320193-24-000003",
                    "0000320193-24-000004",
                    "0000320193-24-000005",
                    "0000320193-25-000006",
                    "0000320193-26-000007",
                ],
                "filingDate": [
                    "2023-11-02",
                    "2023-11-10",
                    "2024-02-02",
                    "2024-02-05",
                    "2024-05-03",
                    "2025-11-01",
                    "2026-12-24",
                ],
                "acceptanceDateTime": [
                    "2023-11-02T20:30:00.000Z",
                    "2023-11-10T15:00:00.000Z",
                    "2024-02-02T21:30:00.000Z",
                    "2024-02-05T21:30:00.000Z",
                    "2024-05-03T12:00:00.000Z",
                    "2025-11-01T14:00:00.000Z",
                    "2026-12-25T05:30:00.000Z",  # 2026-12-25 in ET -> exceeds 2026-12-24 cutoff
                ],
                "reportDate": ["", "", "", "", "2024-03-31", "2025-09-30", ""],
                "primaryDocument": ["doc.htm"] * 7,
                "items": ["2.02,9.01", "5.02", "2.02", "", "", "", "2.02"],
            },
            "files": [],
        }
    }
    raw_bytes = json.dumps(recent_payload, sort_keys=True).encode()

    class StubClient:
        def read(self, url: str) -> bytes:
            assert url == f"https://data.sec.gov/submissions/CIK{CIK}.json"
            return raw_bytes

        def json(self, url: str) -> dict:
            return json.loads(self.read(url))

    out = tmp_path / "catalog.json.gz"
    meta = collect_earnings_catalog(
        ["AAPL"],
        out,
        start_date="2020-01-01",
        cutoff_date="2026-12-24",
        client=StubClient(),
        ciks_by_symbol={"AAPL": (CIK,)},
    )
    assert meta["source_digests"][f"CIK{CIK}.json"] == hashlib.sha256(raw_bytes).hexdigest()
    assert meta["coverage"]["filings_total"] == 4
    assert meta["coverage"]["form_counts"] == {"10-K": 1, "10-Q": 1, "8-K/A_2.02": 1, "8-K_2.02": 1}

    loaded = load_earnings_catalog(out, expected_sha256=meta["catalog_sha256"], cutoff_date="2026-12-24")
    assert loaded["schema_version"] == EARNINGS_CATALOG_SCHEMA
    assert [r["accession"] for r in loaded["filings_by_symbol"]["AAPL"]] == [
        "0000320193-23-000001",
        "0000320193-24-000003",
        "0000320193-24-000005",
        "0000320193-25-000006",
    ]

    with pytest.raises(ValueError, match="exceeds cutoff"):
        load_earnings_catalog(out, cutoff_date="2023-12-29", strict_cutoff=True)

    sliced = load_earnings_catalog(out, cutoff_date="2023-12-29", strict_cutoff=False)
    assert [r["accession"] for r in sliced["filings_by_symbol"]["AAPL"]] == ["0000320193-23-000001"]

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_earnings_catalog(out, expected_sha256="0" * 64)
