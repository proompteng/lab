from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import numpy as np
import pytest

from .calibration import CORE, Episode, Fold, cscv, evaluate, metrics, predict, split_sessions
from .discovery import Edit, discover, gepa_revision, improves
from .features import Bar, quant_features, semantic_state
from .questions import BANK, MODEL
from .replay import Context


def evidence():
    examples = []
    for day in (2, 3, 4, 5, 6, 9, 10, 11, 12):
        for i in range(6):
            t = datetime(2026, 11, day, 15, i * 10, tzinfo=UTC)
            examples.append(
                Episode(
                    key=f"{day}.{i}",
                    symbol="AAPL",
                    decision=t,
                    filled=t + timedelta(seconds=10),
                    closed=t + timedelta(minutes=8),
                    session_close=t.replace(hour=21, minute=0),
                    gain=2,
                    loss=1,
                    jev={
                        **dict.fromkeys(CORE, 0.83),
                        "support_region.confidence": 0.92,
                        "target_obstructed.noul": 0.14,
                    },
                    quant={"depth": float(i), "tlt": None},
                    net_return=0.0001 * day if i % 2 == 0 else -0.002,
                )
            )
    return examples


def test_purged_disjoint_checks_and_retrospective_loso():
    rows = evidence()
    splits = split_sessions(rows, folds=2, embargo=timedelta(hours=24))
    assert [len(f.check) for f in splits] == [18, 18]
    assert not set(r.key for r in splits[0].check) & set(r.key for r in splits[1].check)
    for f in splits:
        assert f.train[-1].closed + timedelta(hours=24) < f.check[0].decision
    assert len(splits[0].train) == 12
    loso = split_sessions(rows, folds=2, loso=True)
    assert len(loso) == 9
    for f in loso:
        assert len(f.check) == 6
        assert not {r.session for r in f.train} & {r.session for r in f.check}
    with pytest.raises(ValueError, match="distinct"):
        split_sessions([*rows, rows[-1]], folds=3)
    with pytest.raises(ValueError, match="non-overlapping"):
        split_sessions([replace(rows[0], closed=rows[1].closed), *rows[1:]], folds=3)
    with pytest.raises(ValueError, match="non-overlapping"):
        split_sessions([replace(rows[0], closed=rows[1].decision + timedelta(seconds=1)), *rows[1:]], folds=3)
    with pytest.raises(ValueError, match="classes"):
        split_sessions([replace(r, net_return=0.1) for r in rows], folds=3)


def test_no_overnight_crypto_oos_or_invalid_probability():
    r = evidence()[0]
    for kwargs in [
        {"symbol": "BTC/USD"},
        {"symbol": "ETH"},
        {"decision": r.decision.replace(tzinfo=None)},
        {"closed": r.closed + timedelta(days=1), "session_close": r.session_close + timedelta(days=1)},
        {"jev": r.jev | {"setup.noul": 1.2}},
        {"net_return": float("nan")},
        {k: getattr(r, k) + timedelta(days=35) for k in ("decision", "filled", "closed", "session_close")},
    ]:
        with pytest.raises(ValueError):
            replace(r, **kwargs)


def test_native_support_and_rank_are_distinct():
    r = evidence()[0]
    assert r.support == 0.83
    assert r.rank(r.support) == pytest.approx(1.49)
    assert replace(r, jev=r.jev | {"target_obstructed.noul": 0.31}).support == pytest.approx(0.69)
    assert r.rank(0.3333) < 0 < r.rank(0.33335)
    scores = metrics([r], np.array([0.5]))
    assert scores["brier"] == 0.25 and scores["auc"] is scores["sharpe"] is scores["calmar"] is None
    assert scores["kept"] == 1
    with pytest.raises(ValueError, match="OOF"):
        metrics([r], np.array([np.nan]))


@pytest.mark.parametrize("model", ["linear", "logistic", "catboost"])
def test_weights_imputation_and_scores_do_not_see_check_outcomes(model):
    rows = evidence()
    rows = [
        replace(
            row,
            jev=row.jev | {"indicator": float(i % 2), "ar.region.confidence": None if i % 3 == 0 else 0.75},
        )
        for i, row in enumerate(rows)
    ]
    fold = split_sessions(rows, folds=2)[0]
    p, fit = predict(fold, model)
    assert "tlt" not in str(fit)
    flipped, other = predict(Fold(fold.train, [replace(r, net_return=-r.net_return) for r in fold.check]), model)
    np.testing.assert_array_equal(p, flipped)
    assert fit == other
    if model != "catboost":
        assert ("depth" in fit["weights"]) == (model == "logistic")
        assert fit["medians"]["indicator"] == 0.5
        assert fit["medians"]["ar.region.confidence"] == 0.75


def test_symmetric_diagnostic_needs_matching_paths_and_enough_blocks():
    assert cscv({"a": {"day": 0}, "b": {"day": 0.01}})["pbo"] is None
    with pytest.raises(ValueError, match="identical"):
        cscv({"a": {"day": 0}, "b": {"other": 0.01}})
    path = dict.fromkeys("abcd", 0.0)
    assert cscv({"a": path, "b": path})["pbo"] == 1
    scores = evaluate(evidence(), folds=2)
    assert scores["cscv"]["splits"] == 6
    assert scores["halfSessionCscv"]["splits"] == 20
    assert all(v["n"] == 36 for v in scores["scores"].values())
    assert len(scores["oof"]) == 36


def test_features_require_asof_endpoints_not_future_or_self_leaders():
    def flat(price):
        return Bar(price, price, price, price, 100, price)

    base = {i: flat(100) for i in range(1, 21)}
    tape = {s: base.copy() for s in ["SPY", "QQQ", "SMH", "NVDA", "TLT", "AAPL", "MSFT", "INTC"]}
    for symbol, end in [("SPY", 101), ("SMH", 102), ("NVDA", 104), ("TLT", 98), ("QQQ", 101)]:
        tape[symbol][20] = flat(end)
    tape["AAPL"][20] = replace(flat(101), volume=200)
    args = dict(
        symbol="AAPL",
        side="LONG",
        minute=20,
        bid_depth=0.4,
        gain=30,
        loss=10,
        entry=10000,
        target=10030,
        obstruction="UNKNOWN",
    )
    q = quant_features(tape, **args)
    assert q["spy_5m"] == pytest.approx(100)
    assert q["smh_nvda_gap"] == pytest.approx(200)
    assert q["tlt_qqq_gap"] == pytest.approx(-200)
    assert q["vwap_bps"] == pytest.approx((101 * 21 / 2102 - 1) * 10000)
    assert q["rvol"] == 2 and q["obstruction"] is None and q["be30_room"] == 1
    assert q["orb_bps"] == pytest.approx(100) and q["dispersion_bps"] == 0
    assert semantic_state("LONG", "BASE_BREAKOUT", q)["displayed_bid"] == "thin"
    for bars in tape.values():
        bars[21] = flat(1000)
    assert q == quant_features(tape, **args)
    short = quant_features(tape, **(args | {"side": "SHORT", "target": 9999}))
    assert short["spy_5m"] == -q["spy_5m"] and not short["be30_room"]
    assert quant_features(tape, **(args | {"symbol": "NVDA"}))["smh_nvda_gap"] is None
    del tape["TLT"]
    del tape["SPY"][15]
    sparse = quant_features(tape, **args)
    assert sparse["spy_5m"] is None and sparse["tlt_qqq_gap"] is None
    assert semantic_state("LONG", "BASE_BREAKOUT", sparse)["duration_growth_gap"] == "unavailable"


def test_every_edit_needs_strict_improvement_on_all_three_metrics():
    before = dict(sharpe=1, logLoss=0.7, brier=0.25)
    better = dict(sharpe=2, logLoss=0.6, brier=0.21)
    assert improves(before, better)
    for key in better:
        for x in (None, float("nan"), before[key]):
            assert not improves(before, better | {key: x})
    q = BANK[0]
    for edit in (Edit("drop", "missing"), Edit("add", q.name, q), Edit("revise", q.name, q)):
        with pytest.raises(ValueError):
            edit.apply((q,))


def test_proposer_sees_training_only_and_cannot_reuse_a_check():
    rows = evidence()
    contexts = {r.key: Context({"shape": "round" if i % 2 == 0 else "square"}) for i, r in enumerate(rows)}
    feature = BANK[6]
    seen = []

    def propose(current, feedback):
        assert "daily" not in feedback["training"]
        seen.append(feedback["training"]["n"])
        return Edit("drop", feature.name) if current else Edit("add", feature.name, feature)

    def answer(body):
        request = json.loads(body)
        value = float(request["state"]["shape"] == "round")
        return {
            "model": MODEL,
            "usage": {"input_tokens": 20, "output_tokens": 0},
            "answers": {feature.name: {"type": "noul", "noul": value}},
        }

    bank, journal = discover(rows, contexts, initial=(), propose=propose, answer=answer, folds=2, model="linear")
    assert bank == (feature,)
    assert seen == [18, 36]
    assert [step["accepted"] for step in journal] == [True, False]
    assert set(journal[0]["candidate"]["daily"]).isdisjoint(journal[1]["candidate"]["daily"])
    with pytest.raises(ValueError, match="two sessions"):
        discover(rows, contexts, initial=(), propose=propose, answer=answer, folds=8)


def test_gepa_envelope_cannot_silently_replace_banks_or_thresholds():
    name = BANK[0].name

    def reply(candidate, feedback, components):
        assert components == ["current_candidate"]
        assert json.loads(candidate["current_candidate"]) == {"entry": BANK[0].question}
        assert feedback == {"training": {}}
        return {"current_candidate": json.dumps({"entry": "How visible is the wick?"})}

    edit = gepa_revision(name, reply)(BANK, {"training": {}})
    assert edit.apply(BANK)[1:] == BANK[1:]
    assert edit.apply(BANK)[0] == replace(BANK[0], question="How visible is the wick?")
    with pytest.raises(ValueError, match="entry"):
        gepa_revision(name, lambda *_: {"current_candidate": '{"threshold":0.1}'})(BANK, {})
