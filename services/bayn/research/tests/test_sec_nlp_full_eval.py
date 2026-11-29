import gzip
import hashlib
import json
from dataclasses import asdict

import numpy as np
import pytest

from bayn_research.models import sec_nlp_finbert_packet as finbert
from bayn_research.models import sec_nlp_full_eval as study
from bayn_research.models import sec_nlp_lazy_prices as sec
from bayn_research.validation.causality import UNIT_ATOL, assert_strict_causality


def test_preclose_replay_keeps_orders_fixed_but_uses_realized_auction_marks_for_pnl_and_cost():
    prices = np.array([[100, 100], [120, 80], [108, 88], [105, 82]], dtype=float)
    dates = ("2023-01-03", "2023-01-04", "2023-01-05", "2023-01-06")
    market = sec.Market(dates, ("AAA", "BBB"), ("A", "A"), np.empty(0), {}, {})
    target = np.array([[[0, 0], [0.25, -0.25], [0.1, -0.1], [0, 0]]])
    review = np.array([[False, True, True, True]])
    replay = study.replay_shares(target, review, market, prices)
    np.testing.assert_equal(replay.orders[0, 1], [250, -250])
    np.testing.assert_allclose(replay.targets[0, 2], [10_000 / 120, -10_000 / 80])
    # No incoming-position P&L on the entry's close. Its fill costs use 120 and 80, not 100.
    assert replay.net[1, 1] == pytest.approx(-5e-4 * (250 * 120 + 250 * 80) / 100_000)
    exact_pnl = 250 * (-12) - 250 * 8
    fee = (abs(replay.orders[0, 2]) @ prices[2]) * 5e-4
    borrow = 250 * 80 * sec.BORROW / 252
    assert replay.net[1, 2] == pytest.approx((exact_pnl - fee - borrow) / 100_000)
    # The next order closes the actual remaining shares; it is not based on the old target notional.
    np.testing.assert_allclose(replay.orders[:, 3], -replay.targets[:, 2])

    assert_strict_causality(
        lambda bars: study.replay_shares(target, review, market, bars[..., 0]).orders.swapaxes(0, 1),
        prices[..., None],
        close_column=0,
        decisions=(1, 2, 3),
    )
    close_shock = prices.copy()
    close_shock[2] = [156, 53]
    future_shock = prices.copy()
    future_shock[3] = [168, 43]
    for changed in (close_shock, future_shock):
        shocked = study.replay_shares(target, review, market, changed)
        np.testing.assert_array_equal(shocked.targets[:, :3], replay.targets[:, :3])
        np.testing.assert_array_equal(shocked.orders[:, :3], replay.orders[:, :3])
        assert not np.array_equal(shocked.net, replay.net)
    # Negative control: share sizing at the auction price would fail the same-bar shock.
    assert np.max(np.abs(10_000 / close_shock[2] - 10_000 / prices[2])) > UNIT_ATOL


def test_preclose_replay_fails_when_an_order_cannot_be_sized_or_filled():
    market = sec.Market(("2023-01-03", "2023-01-04"), ("AAA",), ("A",), np.empty(0), {}, {})
    weights = np.array([[[0.0], [0.1]]])
    review = np.array([[False, True]])
    with pytest.raises(ValueError, match="previous close mark for AAA on 2023-01-04"):
        study.replay_shares(weights, review, market, np.array([[np.nan], [20.0]]))
    with pytest.raises(ValueError, match="execution close mark for AAA on 2023-01-04"):
        study.replay_shares(weights, review, market, np.array([[20.0], [np.nan]]))


def test_lexical_tnic_idf_uses_only_the_current_cross_section_and_only_reciprocal_cross_sector_edges():
    texts = ["chips network power", "chips network", "chips power", "power outside"]
    states = np.tile([1, 2, 3], (70, 1))
    prices = np.cumprod(np.tile([1.01, 1.02, 1.04], (len(states), 1)), axis=0)
    sectors = ("A", "B", "B")
    base, hashes, _ = sec.lexical_tnic_momentum(states, texts[:3], sectors, prices, k=2)
    idf_common = 1.0
    idf_rare = 1.0 + np.log(4 / 3)
    tfidf = np.array([[idf_common, idf_rare, idf_rare], [idf_common, idf_rare, 0], [idf_common, 0, idf_rare]])
    tfidf /= np.linalg.norm(tfidf, axis=1, keepdims=True)
    w = tfidf[0] @ tfidf[1:].T
    expected = w @ (np.array([1.02, 1.04]) ** 21 - 1) / w.sum() - (1.01**21 - 1)
    assert base[21][40, 0] == pytest.approx(expected)
    assert base[21][40, 1] == pytest.approx(1.01**21 - 1.02**21)
    assert base[21][40, 2] == pytest.approx(1.01**21 - 1.04**21)

    states[51:, 1] = 4
    outer_vocabulary = ["alphabetical future power", *texts]
    shifted = np.where(states > 0, states + 1, 0)
    shock, new_hashes, _ = sec.lexical_tnic_momentum(shifted, outer_vocabulary, sectors, prices, k=2)
    assert hashes[:51] == new_hashes[:51] and hashes[51] != new_hashes[51]
    for h in base:
        assert base[h][:51].tobytes() == shock[h][:51].tobytes()


def _filing(n, date, period, accepted=None):
    return sec.Filing("AAA", "0000000001", f"0000000001-23-{n:06d}", "10-Q", date, accepted, period, "primary.htm")


def test_cpu_lazy_prices_ignores_body_only_similarity_and_averages_available_mda_and_risk():
    older = _filing(1, "2023-04-27", "2023-03-31")
    newer = _filing(2, "2023-07-27", "2023-06-30")
    prior = sec.FilingText(older, {"body": "prior"}, {})
    cmp = {"prior": older.accession, "lexical": {"body": (0, 0), "mda": (0.8, 0.6), "risk": (0.6, 0.2)}}
    record = sec.FilingText(newer, {"body": "current"}, {"qoq": cmp})
    aligned = {older.accession: -1, newer.accession: 1}
    t, value = sec._event_features([prior, record], aligned, None)[0]
    assert t == 1
    assert value[:2] == pytest.approx((0.7, 0.4))
    assert np.isnan(value[2:]).all()
    cmp["lexical"] = {"body": (1.0, 1.0)}
    assert np.isnan(sec._event_features([prior, record], aligned, None)[0][1]).all()


def test_finbert_export_has_only_dev_diff_text_and_result_must_cover_all_comparable_filings(tmp_path):
    prior = _filing(1, "2023-04-27", "2023-03-31")
    current = _filing(2, "2023-07-27", "2023-06-30")
    docs = (
        sec.FilingText(prior, {"body": "same", "business": "do not export"}, {}),
        sec.FilingText(
            current, {"body": "different"}, {"qoq": {"prior": prior.accession, "lexical": {"body": (0, 0)}}}
        ),
    )
    cached = tmp_path / "sec"
    cached.mkdir()
    source = cached / "AAA.json.gz"
    raw = {
        "symbol": "AAA",
        "through": sec.CANONICAL_DEV_CUTOFF,
        "ciks": [current.cik],
        "records": [asdict(r) for r in docs],
        "facts": [],
        "discovered": 2,
        "errors": [],
    }
    source.write_bytes(gzip.compress(json.dumps(raw).encode()))
    directory = tmp_path / "text"
    sha = finbert.pack(cached, directory, ["AAA"])
    blob = (directory / "AAA.json.gz").read_bytes()
    assert b"do not export" not in gzip.decompress(blob) and b'"facts"' not in gzip.decompress(blob)
    assert sha == sec._sha({"AAA": hashlib.sha256(gzip.decompress(blob)).hexdigest()})

    data = sec.SecInputs({"AAA": docs}, {}, {})
    output = tmp_path / "result.json.gz"
    payload = {
        "packet_sha256": sha,
        "dense": {current.accession: [0.7, -0.1]},
        "telemetry": {
            "gpu": "NVIDIA L4",
            "model": sec.FINBERT_MODEL,
            "revision": sec.FINBERT_REVISION,
            "filings": 2,
            "issuers": 1,
        },
    }
    output.write_bytes(gzip.compress(json.dumps(payload).encode()))
    expected, _ = finbert.read_finbert_result(output, data)
    assert expected == {current.accession: (0.7, -0.1)}
    payload["dense"].clear()
    output.write_bytes(gzip.compress(json.dumps(payload).encode()))
    with pytest.raises(ValueError, match="Incomplete or unmatched"):
        finbert.read_finbert_result(output, data)

    raw["records"][1]["filing"]["accepted"] = "2024-01-02T19:00:00Z"
    source.write_bytes(gzip.compress(json.dumps(raw).encode()))
    with pytest.raises(ValueError, match="outside its admitted"):
        finbert.pack(cached, tmp_path / "blocked", ["AAA"])
    blob = gzip.compress(json.dumps([[raw["records"][1]["filing"], {"body": "later"}, {}]]).encode())
    with pytest.raises(ValueError, match="Unexpected issuer, date, or section"):
        finbert._decode_batch("AAA", blob)


def test_lift_requires_same_window_improvement_and_strict_fixed_hurdle():
    surface = {"5": {"baseline_sharpe": 1.0, "marginal_sharpe_lift": 0.5}, "10": {"marginal_sharpe_lift": 0.1}}
    assert study._lift_gates(surface) == {"lift_vs_aligned_dev_mix": True, "beat_fixed_5bp_hurdle": False}
    surface["5"] = {"baseline_sharpe": sec.HOLDOUT_BASELINE[5] - 0.25, "marginal_sharpe_lift": 0.25}
    assert not study._lift_gates(surface)["beat_fixed_5bp_hurdle"]
    surface["5"]["marginal_sharpe_lift"] = 0.3
    assert all(study._lift_gates(surface).values())
    surface["10"]["marginal_sharpe_lift"] = 0
    assert not study._lift_gates(surface)["lift_vs_aligned_dev_mix"]


def test_sec_nlp_full_eval_never_self_certifies_without_canonical_evaluate(tmp_path, monkeypatch):
    from types import SimpleNamespace

    market = SimpleNamespace(dates=["2023-12-28", "2023-12-29"], symbols=["AAA", "BBB", "CCC", "DDD"])
    sec_inputs = SimpleNamespace(
        coverage={
            "errors": [],
            "filings_by_form": dict(study.FILINGS_BY_FORM),
            "discovered_filings": sum(study.FILINGS_BY_FORM.values()),
            "facts": study.EXPECTED_FACTS,
        },
        records={s: ["doc"] for s in market.symbols},
        facts={s: ["fact"] for s in market.symbols},
    )
    features = SimpleNamespace(
        text_alignment={"acc-1": 1},
        quality=np.ones((2, 4, 4)),
        tnic_telemetry={"snapshots": 1},
    )
    fake_path = SimpleNamespace(
        net=np.zeros((len(sec.COSTS), 2)),
        turnover=np.zeros((len(sec.COSTS), 2)),
        short=np.zeros((len(sec.COSTS), 2)),
        contribution=np.array([4.0, 3.0, 2.0, 1.0]),
    )
    passing_surface = {
        "5": {"sharpe": 1.5, "baseline_sharpe": 1.9, "marginal_sharpe_lift": 0.2},
        "10": {"sharpe": 1.2, "baseline_sharpe": 1.5, "marginal_sharpe_lift": 0.1},
    }

    monkeypatch.setattr(sec, "load_market", lambda _path: market)
    monkeypatch.setattr(sec, "_data_digest", lambda *_a: "digest-ok")
    monkeypatch.setattr(sec, "load_sec_inputs", lambda *_a: sec_inputs)
    monkeypatch.setattr(sec, "build_features", lambda *_a, **_kw: features)
    monkeypatch.setattr(study, "_replay", lambda *_a, **_kw: (fake_path, {"active": 4}))
    monkeypatch.setattr(study, "audit_shares", lambda *_a, **_kw: {"ok": True})
    monkeypatch.setattr(
        sec,
        "_score_candidates",
        lambda _m, configs, *_a, **_kw: (
            [
                {"id": cfg.id, "cost_surface": {k: dict(v) for k, v in passing_surface.items()}, "gates": {"dev": True}}
                for cfg in configs
            ],
            {"5": 0.05, "10": 0.05},
            None,
        ),
    )
    monkeypatch.setattr(sec, "_metrics", lambda *_a, **_kw: {k: dict(v) for k, v in passing_surface.items()})

    result = study.evaluate(tmp_path / "market.json.gz", tmp_path / "sec", expected_inputs_sha256="digest-ok")
    assert result["concentration_screen_passed"] is True
    assert result["canonical_evaluation_required"] is True
    assert result["dev_qualified"] is False
