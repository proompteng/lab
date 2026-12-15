from __future__ import annotations

import copy
import hashlib
import json
import subprocess
import sys
import threading
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

import numpy as np
import pytest

from bayn_research.playground.dev_pack import load_daily
from bayn_research.playground.evaluate import evaluate
from bayn_research.playground.formal_gate import COHORT_REGISTRY, REPOSITORY, RUNNER, formal_evaluate
from bayn_research.playground.store import upload_receipt


def _dates(first: str, length: int) -> list[str]:
    start = date.fromisoformat(first)
    return [(start + timedelta(days=i)).isoformat() for i in range(length)]


def _returns(seed: int, mean: float, amplitude: float) -> list[float]:
    rows = []
    for _ in range(240):
        seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
        rows.append(mean + amplitude * (2 * seed / 0xFFFFFFFF - 1))
    return rows


@pytest.fixture(scope="module")
def _evidence_template():
    registry = json.loads(COHORT_REGISTRY.read_bytes())
    registered = registry["records"][0]
    cohort = registered["cohort"]
    assert cohort["memberIds"] == ["ALPHA-18B-XBRL-C-R126", "ALPHA-25", "ALPHA-26", "ALPHA-27"]
    assert (cohort["alphaNumerator"], cohort["alphaDenominator"]) == (1, 40)
    assert (registry["lifetimeAlphaNumerator"], registry["lifetimeAlphaDenominator"]) == (1, 40)
    b0, macro = _returns(11, 0.0012, 0.007), _returns(22, 0.001, 0.006)
    candidate = _returns(777, 0.0038, 0.008)
    return {
        "manifest": {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": "ALPHA-18B-XBRL-C-R126",
            "cohortId": cohort["cohortId"],
            "cohortDigest": registered["cohortDigest"],
            "generation": 1,
            "family": "cross-sectional-carry",
            "universe": ["QQQ", "SMH"],
            "parameters": {
                "lookbackSessions": 126,
                "bandMultiplierBps": 12000,
                "rebalanceDeadbandBps": 500,
                "stopAtrMultipleBps": 15000,
                "collarFloorBps": 50,
                "collarCapBps": 150,
                "volTargetBps": 1500,
            },
            "oneWaySlippageBps": 3,
            "impactCoeffBps": 10,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": 500_000_000,
            "cohortAlphaNumerator": 1,
            "cohortAlphaDenominator": 40,
            "bornAt": registered["committedAt"],
        },
        "developmentDates": _dates("2023-01-01", len(candidate)),
        "candidateReturns": candidate,
        "candidateDailyTurnover": [1.0] * len(candidate),
        "familyDailyTurnoverMatrix": [[1.0] * len(candidate), [0.6] * len(candidate)],
        "familyReturnMatrix": [candidate, _returns(888, 0, 0.009)],
        "incumbentSleeveReturns": [b0, macro],
        "incumbentPortfolioReturns": [(a + b) / 2 for a, b in zip(b0, macro, strict=True)],
        "totalTrialsEvaluated": 6,
    }, cohort


@pytest.fixture
def evidence(_evidence_template):
    return copy.deepcopy(_evidence_template)


def _write(path, payload):
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_formal_cli_matches_exact_typescript_output_and_preserves_dev_only_witness(tmp_path, evidence):
    payload, cohort = evidence
    direct = payload.copy()
    direct.pop("developmentDates")
    direct["registeredCohort"] = cohort
    expected = subprocess.check_output(
        [
            "bun",
            "--no-install",
            str(RUNNER),
            str(_write(tmp_path / "ts.json", direct)),
            "--registry",
            str(COHORT_REGISTRY),
        ],
        cwd=REPOSITORY,
    )
    path = _write(tmp_path / "py.json", payload)
    output = tmp_path / "result.json"
    subprocess.run(
        [sys.executable, "-m", "bayn_research.playground.cli", "formal-eval", str(path), "--output", str(output)],
        cwd=tmp_path,
        check=True,
    )
    assert output.read_bytes() == expected == formal_evaluate(path)
    result = json.loads(expected)
    assert result["candidateId"] == "ALPHA-18B-XBRL-C-R126"
    assert result["verdict"] == "PROMOTE_TO_AUTHORIZED_MICRO"  # TypeScript label, not a grant.
    assert result["grantsLiveCapitalAuthority"] is False
    assert result["cpcvPbo"]["splitCount"] == 15
    assert result["cpcvPbo"]["pbo"] == 0
    assert result["dsr"]["totalTrialsEvaluated"] == 6
    assert result["dsr"]["hacDeflatedProbability"] > 0.85
    assert result["logGrowth"]["scalarOrthogonalityPassed"] is True
    assert result["logGrowth"]["netExpectedReturnAtTargetAum"] > 0
    assert result["logGrowth"]["turnoverWeightedCosts"] is True
    assert result["logGrowth"]["annualizedTurnover"] == pytest.approx(252)
    assert result["gates"]["capacityPassed"] is True
    assert result["prospectiveSelectorEValue"] is None
    assert result["prospectivePromoted"] is False

    # Turnover-weighted round-trip through formal_gate -> run-recursive-discovery.ts
    low_turnover = [0.5 if i % 21 == 0 else 0.0 for i in range(len(payload["developmentDates"]))]
    weighted_payload = payload | {
        "candidateDailyTurnover": low_turnover,
        "familyDailyTurnoverMatrix": [low_turnover for _ in payload["familyReturnMatrix"]],
    }
    weighted = json.loads(formal_evaluate(_write(tmp_path / "weighted.json", weighted_payload)))
    assert weighted["logGrowth"]["turnoverWeightedCosts"] is True
    assert weighted["logGrowth"]["annualizedTurnover"] < 10.0
    assert weighted["gates"]["capacityPassed"] is True


@pytest.mark.parametrize("with_dates", [False, True])
def test_file_inputs_cannot_qualify_an_unattested_candidate(tmp_path, evidence, with_dates):
    payload, cohort = evidence
    birth = date.fromisoformat(payload["manifest"]["bornAt"][:10])
    start = (birth + timedelta(days=1)).isoformat()
    payload["prospectiveReturnDiffsMicros"] = ["7500" if i % 2 == 0 else "-1500" for i in range(280)]
    if with_dates:
        payload["prospectiveDates"] = _dates(start, 280)
    original = payload["manifest"]
    changed = original | {"parameters": original["parameters"] | {"lookbackSessions": 63}}
    for manifest in (original, changed):
        attempted = payload | {"manifest": manifest}
        with pytest.raises(ValueError, match="independently committed source"):
            formal_evaluate(_write(tmp_path / "formal.json", attempted))
        direct = attempted | {"registeredCohort": cohort}
        direct.pop("developmentDates")
        result = subprocess.run(
            [
                "bun",
                "--no-install",
                str(RUNNER),
                str(_write(tmp_path / "direct.json", direct)),
                "--registry",
                str(COHORT_REGISTRY),
            ],
            cwd=REPOSITORY,
            capture_output=True,
            check=False,
        )
        assert result.returncode != 0
        assert b"independently committed source" in result.stdout + result.stderr
        assert b"QUALIFIED_FOR_AUTHORITY_REVIEW" not in result.stdout


@pytest.mark.parametrize("missing", ["both", "candidate", "family", "swapped"])
def test_direct_discovery_refuses_missing_or_mismatched_turnover(tmp_path, evidence, missing):
    request, cohort = evidence
    request.pop("developmentDates")
    request["registeredCohort"] = cohort
    if missing == "swapped":
        request["familyDailyTurnoverMatrix"].reverse()
    if missing in ("candidate", "both"):
        request.pop("candidateDailyTurnover")
    if missing in ("family", "both"):
        request.pop("familyDailyTurnoverMatrix")
    path = _write(tmp_path / "direct.json", request)
    result = subprocess.run(
        ["bun", "--no-install", str(RUNNER), str(path), "--registry", str(COHORT_REGISTRY)],
        cwd=REPOSITORY,
        capture_output=True,
        check=False,
    )
    assert result.returncode != 0
    assert b"turnover" in (result.stderr + result.stdout).lower()
    assert b'"verdict"' not in result.stdout


def test_evaluate_exports_zero_fee_paths_into_formal_eval(tmp_path, evidence, synthetic_pack):
    from bayn_research.playground import demo
    from bayn_research.validation.portfolio import OpeningReplay

    payload, _ = evidence
    data = load_daily(synthetic_pack)
    dates, symbols, bars = (data["equity_" + key] for key in ("dates", "symbols", "bars"))
    manifest = payload["manifest"] | {"universe": symbols.tolist()}
    birth = _write(tmp_path / "birth.json", {"manifest": manifest, "totalTrialsEvaluated": 6})
    request, receipt = tmp_path / "discovery.json", tmp_path / "receipt.json"
    cmd = [
        sys.executable,
        "-m",
        "bayn_research.playground.cli",
        "evaluate",
        "--pack",
        str(synthetic_pack.path),
        "--experiment-id",
        manifest["candidateId"],
        "--selected",
        "reversal",
        "--output",
        str(receipt),
        "--formal-input",
        str(birth),
        str(request),
    ]
    subprocess.run(cmd, cwd=tmp_path, check=True)
    report, daily = json.loads(receipt.read_bytes()), json.loads(request.read_bytes())
    assert report["formal_input_sha256"] == hashlib.sha256(request.read_bytes()).hexdigest()
    assert "familyDailyTurnoverMatrix" not in report
    assert daily["developmentDates"] == dates.tolist()
    assert daily["incumbentSleeveReturns"] == data["baseline"].T.tolist()
    assert daily["incumbentPortfolioReturns"] == data["baseline"].mean(axis=1).tolist()
    assert daily["totalTrialsEvaluated"] == 6
    replay = OpeningReplay(dates, bars)
    for i, label in enumerate(sorted(demo.TRIALS)):
        weights, mask = demo.TRIALS[label](dates, symbols, bars, np.ones(len(dates), dtype=bool))
        path = replay.run(weights, (0,), annual_borrow=0.005, long_only=None, rebalance_mask=mask)
        np.testing.assert_allclose(daily["familyReturnMatrix"][i], path.returns[0], rtol=0, atol=1e-14)
        np.testing.assert_allclose(daily["familyDailyTurnoverMatrix"][i], path.turnover[0], rtol=0, atol=1e-14)
    assert daily["candidateReturns"] == daily["familyReturnMatrix"][1]
    assert daily["candidateDailyTurnover"] == daily["familyDailyTurnoverMatrix"][1]
    assert daily["candidateDailyTurnover"][0] == 0
    result = json.loads(formal_evaluate(request))
    assert result["logGrowth"]["annualizedTurnover"] == pytest.approx(
        report["cost_surface"]["0"]["annual_turnover_traded_notional"]
    )
    assert result["grantsLiveCapitalAuthority"] is False


@pytest.mark.parametrize(
    ("change", "match"),
    [
        ({"totalTrialsEvaluated": 1}, "smaller than the family"),
        ({"candidateReturns": []}, "requires only"),
        ({"manifest": {"candidateId": "other"}}, "experiment ID"),
        ({"manifest": {"universe": ["SPY"]}}, "ordered symbols"),
        ({"manifest": {"parameters": {"packSha256": "a" * 64}}}, "pack and strategy"),
        ({"manifest": {"parameters": {"strategySourceSha256": "c" * 64}}}, "pack and strategy"),
    ],
)
def test_formal_export_refuses_mismatched_birth_before_simulation(synthetic_pack, change, match):
    from bayn_research.playground import demo

    manifest = {
        "candidateId": "TEST",
        "universe": load_daily(synthetic_pack)["equity_symbols"].tolist(),
        "parameters": {},
    } | change.get("manifest", {})
    with pytest.raises(ValueError, match=match):
        evaluate(
            synthetic_pack,
            demo.TRIALS,
            selected="momentum",
            experiment_id="TEST",
            hypothesis="Synthetic export",
            git_commit="a" * 40,
            strategy_sha256="b" * 64,
            formal={"totalTrialsEvaluated": 6, **change, "manifest": manifest},
        )


def test_formal_cli_uses_capacity_and_rejects_manifest_mismatches(tmp_path, evidence):
    payload, _ = evidence
    path = tmp_path / "formal.json"
    payload["manifest"]["targetAumUsd"] = 50_000_000_000
    result = json.loads(formal_evaluate(_write(path, payload)))
    assert result["verdict"] == "REJECT_CAPACITY"
    assert result["logGrowth"]["netExpectedReturnAtTargetAum"] < 0
    for field, value, error in [
        ("cohortDigest", "0" * 64, "disagrees with manifest.cohortDigest"),
        ("candidateId", "ALPHA-UNCATALOGUED", "not registered in cohort"),
        ("cohortAlphaDenominator", 20, "does not match manifest alpha"),
        ("bornAt", "2023-12-29T00:00:00.000Z", "after candidate birth"),
    ]:
        with pytest.raises(RuntimeError, match=error):
            formal_evaluate(_write(path, payload | {"manifest": payload["manifest"] | {field: value}}))


@pytest.mark.parametrize(
    ("modify", "error"),
    [
        (lambda p: p["developmentDates"].__setitem__(-1, "2023-12-30"), "exceeds devCutoff"),
        (lambda p: p["developmentDates"].reverse(), "unique, increasing"),
        (lambda p: p["incumbentSleeveReturns"][1].pop(), "one value per development session"),
        (lambda p: p["familyReturnMatrix"].pop(0), "include the selected candidate"),
        (lambda p: p.update(totalTrialsEvaluated=1), "count cannot be smaller"),
        (lambda p: p.update(prospectiveDates=p["developmentDates"]), "independently committed source"),
        (lambda p: p.pop("candidateDailyTurnover"), "daily turnover"),
        (lambda p: p.pop("familyDailyTurnoverMatrix"), "daily turnover"),
        (lambda p: (p.pop("candidateDailyTurnover"), p.pop("familyDailyTurnoverMatrix")), "daily turnover"),
        (lambda p: p["familyDailyTurnoverMatrix"][1].pop(), "one value per development session"),
        (
            lambda p: p.update(
                candidateDailyTurnover=[-0.01] * len(p["developmentDates"]),
                familyDailyTurnoverMatrix=[[0.05] * len(p["developmentDates"]) for _ in p["familyReturnMatrix"]],
            ),
            "non-negative",
        ),
        (
            lambda p: p.update(
                candidateDailyTurnover=[0.01] * len(p["developmentDates"]),
                familyDailyTurnoverMatrix=[[1.0] * len(p["developmentDates"]) for _ in p["familyReturnMatrix"]],
            ),
            "matching both candidateReturns and candidateDailyTurnover",
        ),
        (lambda p: p.update(cohortPeerSelectorEValues=[]), "external e-values"),
        (lambda p: p.update(thresholds={}), "threshold overrides"),
    ],
)
def test_formal_refuses_unaligned_or_unauthorized_evidence(tmp_path, evidence, modify, error):
    payload, _ = evidence
    modify(payload)
    with pytest.raises(ValueError, match=error):
        formal_evaluate(_write(tmp_path / "bad.json", payload))


def test_upload_checks_exact_bytes_and_readback_after_create_or_same_key(tmp_path, monkeypatch):
    requests = []
    objects = {}

    class S3(BaseHTTPRequestHandler):
        def do_PUT(self):
            key = urlsplit(self.path).path
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            requests.append(("PUT", key, self.headers["If-None-Match"], raw))
            status = 412 if key in objects else 200
            objects.setdefault(key, raw)
            self.send_response(status)
            self.end_headers()

        def do_GET(self):
            key = urlsplit(self.path).path
            requests.append(("GET", key))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(objects[key])

        def log_message(self, *_):
            pass

    with HTTPServer(("127.0.0.1", 0), S3) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        try:
            monkeypatch.setenv("AGENTS_ARTIFACTS_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
            monkeypatch.setenv("S3_ACCESS_KEY_ID", "test-key")
            monkeypatch.setenv("S3_SECRET_ACCESS_KEY", "test-secret")
            path = tmp_path / "receipt.json"
            content = b'{ "verdict" : "NO_PROMOTION" }\n'
            path.write_bytes(content)
            uri = f"s3://agents-artifacts/bayn-research-results/ALPHA-18B-FORMAL/{hashlib.sha256(content).hexdigest()}.json"
            key = uri.removeprefix("s3:/")
            assert upload_receipt(path, "ALPHA-18B-FORMAL") == uri
            assert upload_receipt(path, "ALPHA-18B-FORMAL") == uri
            assert requests == [("PUT", key, "*", content), ("GET", key)] * 2
            objects[key] = content.replace(b"NO_PROMOTION", b"go now!!!!!!")
            with pytest.raises(RuntimeError, match="readback SHA-256 mismatch"):
                upload_receipt(path, "ALPHA-18B-FORMAL")
            with pytest.raises(ValueError, match="invalid artifact experiment ID"):
                upload_receipt(path, "../escape")
        finally:
            server.shutdown()
            thread.join()


def test_canonical_receipt_fails_unexecutable_phase_without_averaging_survivors(synthetic_pack, monkeypatch):
    pack = synthetic_pack
    daily = load_daily(pack)
    missing = 125
    daily["equity_bars"][missing, 0] = np.nan
    monkeypatch.setattr("bayn_research.playground.evaluate.load_daily", lambda _: daily)

    def trial(sign):
        def build(dates, symbols, bars, train_mask):
            weights = np.zeros(bars.shape[:2])
            weights[:, 0] = 0.5 * sign
            weights[:, 1] = -0.5 * sign
            # Known exclusion: close at the open before the unquoted day.
            weights[missing - 2 : missing] = 0
            mask = np.arange(len(dates)) % 4 == 0
            mask[missing - 2] = True
            return weights, mask

        return build

    report = evaluate(
        pack,
        {"primary": trial(1), "reverse": trial(-1)},
        selected="primary",
        experiment_id="STRESS",
        hypothesis="Every required phase must be executable",
        git_commit="a" * 40,
        strategy_sha256="b" * 64,
        phase_period=4,
    )
    result = report["stress"]["phase_average"]
    assert result["status"] == "unexecutable"
    assert result["phases"] == 4
    assert [row["offset_sessions"] for row in result["failed_offsets"]] == [1, 2]
    assert all("no quote at execution row 125" in row["error"] for row in result["failed_offsets"])
    assert "cost_surface" not in result
    assert report["dev_gates"]["phase_average"] is False
    assert report["stress"]["one_day_execution_lag"]["status"] == "unexecutable"
    assert report["dev_gates"]["one_day_execution_lag"] is False
    assert report["dev_gates"]["causality"] is True
    assert report["verdict"] == "NO_PROMOTION"
    assert not report["eligible_to_request_sealed"]
    assert report["cost_surface"]["5"]["sharpe"] is not None


def test_formal_gate_rejects_a_mismatched_archive_pin(monkeypatch, tmp_path):
    monkeypatch.setenv("BAYN_RESEARCH_COHORT_REGISTRY_SHA256", "0" * 64)
    with pytest.raises(ValueError, match="configured archive SHA-256"):
        formal_evaluate(tmp_path / "unopened-request.json")
