"""ALPHA-18B: full Galactic CPU CPCV and fixed-share dev-only execution."""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path

import numpy as np

from bayn_research.models import sec_nlp_lazy_prices as sec_nlp
from bayn_research.validation.causality import UNIT_ATOL
from bayn_research.validation.cpcv import ANNUAL_SESSIONS

EXPERIMENT = "ALPHA-18B"
FILINGS_BY_FORM = {"10-K": 1488, "10-Q": 4467}
EXPECTED_FACTS = 113_803
CPU_CANDIDATES = tuple(
    replace(c, pillars=tuple("lexical" if pillar == "A" else pillar for pillar in c.pillars))
    for c in sec_nlp.CANDIDATES
    if c.pillars not in (("A",), ("dense",))
)
DENSE_CANDIDATES = tuple(c for c in sec_nlp.CANDIDATES if c.pillars == ("dense",))
REPLAY_CAPITAL = 100_000.0


@dataclass(frozen=True)
class ShareReplay:
    targets: np.ndarray
    orders: np.ndarray
    net: np.ndarray
    turnover: np.ndarray
    short: np.ndarray
    contribution: np.ndarray


def replay_shares(targets: np.ndarray, reviews: np.ndarray, market: sec_nlp.Market, closes: np.ndarray) -> ShareReplay:
    """Submit fixed fractional shares using prior-close marks and gross equity; then mark and fill."""
    if (
        targets.ndim != 3
        or reviews.shape != targets.shape[:2]
        or targets.shape[1:] != closes.shape
        or closes.shape != (len(market.dates), len(market.symbols))
        or not len(market.dates)
        or not np.isfinite(targets).all()
    ):
        raise ValueError("Invalid execution target, review, or market grid")
    planned = np.zeros_like(targets)
    orders = np.zeros_like(targets)
    pnl = np.zeros_like(targets)
    traded = np.zeros(targets.shape[:2])
    borrow_base = np.zeros_like(traded)
    shares = np.zeros_like(targets[:, 0])
    equity = np.full(len(shares), REPLAY_CAPITAL)
    previous = np.full(len(market.symbols), np.nan)

    def require_marks(required: np.ndarray, marks: np.ndarray, date: str, kind: str) -> None:
        bad = required & ~(np.isfinite(marks) & (marks > 0))
        if bad.any():
            _, asset = np.argwhere(bad)[0]
            raise ValueError(f"Missing {kind} mark for {market.symbols[asset]} on {date}")

    for t, date in enumerate(market.dates):
        reviewing = reviews[:, t, None]
        entry = reviewing & (targets[:, t] != 0)
        require_marks(entry | (shares != 0), previous, date, "previous close")
        sized = np.divide(targets[:, t] * equity[:, None], previous, out=np.zeros_like(shares), where=entry)
        planned[:, t] = np.where(reviewing, sized, shares)
        orders[:, t] = planned[:, t] - shares

        # The order is final before reading the fill mark or updating NAV for session t.
        close = closes[t]
        held, filled = shares != 0, orders[:, t] != 0
        require_marks(held | filled, close, date, "execution close")
        borrow_base[:, t] = -np.sum(np.minimum(shares, 0) * np.where(held, previous, 0), axis=1) / equity
        pnl[:, t] = shares * np.where(held, close - previous, 0) / equity[:, None]
        traded[:, t] = np.sum(np.abs(orders[:, t]) * np.where(filled, close, 0), axis=1) / equity
        equity *= 1 + pnl[:, t].sum(axis=1)
        if not (np.isfinite(equity) & (equity > 0)).all():
            raise ValueError(f"Invalid gross equity on {date}")
        shares = planned[:, t]
        previous = close

    rates = np.array(sec_nlp.COSTS) / 10_000
    net = pnl.sum(axis=2)[:, None, :] - rates[None, :, None] * traded[:, None, :]
    net -= (sec_nlp.BORROW / ANNUAL_SESSIONS) * borrow_base[:, None, :]
    return ShareReplay(
        planned, orders, net.mean(axis=0), traded.mean(axis=0) / 2, borrow_base.mean(axis=0), (pnl**2).mean(axis=(0, 1))
    )


def _replay(market: sec_nlp.Market, inputs: sec_nlp.Features, candidate: sec_nlp.Candidate) -> tuple[ShareReplay, dict]:
    targets, reviews, scored = sec_nlp._candidate_targets(market, inputs, candidate)
    path = replay_shares(targets, reviews, market, inputs.closes)
    return path, {
        "stock_days_with_signal": int(scored.sum()),
        "stocks_with_signal": int(np.count_nonzero(scored.any(axis=0))),
        "stocks_traded": int(np.count_nonzero(path.orders.any(axis=(0, 1)))),
    }


def _future_filings(sec: sec_nlp.SecInputs, aligned: Mapping[str, int], cut: int, date: str) -> sec_nlp.SecInputs:
    return replace(
        sec,
        records={
            symbol: tuple(
                replace(
                    r,
                    text=r.text
                    | ({"business": "unrelated shocked product vocabulary"} if "business" in r.text else {}),
                    comparisons={
                        mode: cmp | {"lexical": {k: (1 - a, 1 - b) for k, (a, b) in cmp["lexical"].items()}}
                        for mode, cmp in r.comparisons.items()
                    },
                )
                if aligned.get(r.filing.accession, -1) > cut
                else r
                for r in rows
            )
            for symbol, rows in sec.records.items()
        },
        facts={
            symbol: tuple(replace(f, value=2 * f.value) if f.filed >= date else f for f in rows)
            for symbol, rows in sec.facts.items()
        },
    )


def audit_shares(
    market: sec_nlp.Market,
    sec: sec_nlp.SecInputs,
    inputs: sec_nlp.Features,
    candidates: Sequence[sec_nlp.Candidate],
    runs: Sequence[ShareReplay],
    dense: Mapping[str, tuple[float, float]] | None,
) -> dict:
    # Choose a real execution day with a nonzero order for every candidate, not an idle prefix.
    trading = np.logical_and.reduce([r.orders.any(axis=(0, 2)) for r in runs])
    possible = np.flatnonzero(trading[1:-1]) + 1
    if not len(possible):
        raise ValueError("No common nonzero execution date for the share shock audit")
    t = int(possible[np.argmin(np.abs(possible - len(market.dates) // 2))])
    date = market.dates[t]
    end = t + 1
    future = market.ohlc.copy()
    future[end:, ::2] *= 1.1 + (np.arange(len(future) - end) % 7)[:, None, None] / 20
    shocked_sec = _future_filings(sec, inputs.text_alignment, t, date)
    shocked_dense = (
        None
        if dense is None
        else {k: (-v[0], -v[1]) if inputs.text_alignment.get(k, -1) > t else v for k, v in dense.items()}
    )
    suffix = replace(market, ohlc=future)
    future_inputs = sec_nlp.build_features(suffix, shocked_sec, None, dense_diffs=shocked_dense)
    if any(
        np.asarray([(i, *values) for i, values in before if i <= t]).tobytes()
        != np.asarray([(i, *values) for i, values in after if i <= t]).tobytes()
        for before, after in zip(inputs.events, future_inputs.events, strict=True)
    ):
        raise ValueError("Future shock changed the filing signal prefix")
    if future_inputs.graph_hashes[:end] != inputs.graph_hashes[:end] or any(
        a[:end].tobytes() != b[:end].tobytes()
        for a, b in (
            (inputs.quality, future_inputs.quality),
            (inputs.gk20, future_inputs.gk20),
            (inputs.loadings, future_inputs.loadings),
            *((inputs.tnic[h], future_inputs.tnic[h]) for h in inputs.tnic),
        )
    ):
        raise ValueError("Future shock changed the feature prefix")

    same = market.ohlc.copy()
    hi, lo, close = same[t, :, 1:].T
    same[t, :, 3] = np.where(hi - close > close - lo, hi, lo)
    same_bar = replace(market, ohlc=same)
    same_inputs = sec_nlp.build_features(same_bar, sec, None, dense_diffs=dense)
    evidence = {}
    for label, shocked_market, shocked_inputs in (
        ("future_bar", suffix, future_inputs),
        ("same_bar_close", same_bar, same_inputs),
    ):
        target_error = order_error = fill_effect = 0.0
        for candidate, original in zip(candidates, runs, strict=True):
            shocked, _ = _replay(shocked_market, shocked_inputs, candidate)
            target_error = max(
                target_error, float(np.max(np.abs(shocked.targets[:, :end] - original.targets[:, :end])))
            )
            order_error = max(order_error, float(np.max(np.abs(shocked.orders[:, :end] - original.orders[:, :end]))))
            affected = slice(end, None) if label == "future_bar" else t
            fill_effect = max(fill_effect, float(np.max(np.abs(shocked.net[:, affected] - original.net[:, affected]))))
        if not max(target_error, order_error) < UNIT_ATOL or fill_effect <= 0.0:
            raise ValueError(f"{label} failed the share shock audit")
        evidence[label] = {
            "max_target_share_delta": target_error,
            "max_order_share_delta": order_error,
            "max_affected_net_return_delta": fill_effect,
        }
    return {
        "date": date,
        "prefix_sessions": end,
        "candidates": len(candidates),
        "min_nonzero_orders_on_date": min(int(np.count_nonzero(r.orders[:, t])) for r in runs),
        "future_price_sessions": len(market.dates) - end,
        "future_fact_vintages_shocked": sum(f.filed >= date for rows in sec.facts.values() for f in rows),
        "future_filings_shocked": sum(i > t for i in inputs.text_alignment.values()),
        "future_feature_prefix_bitwise": True,
        **evidence,
    }


def _lift_gates(surface: Mapping) -> dict[str, bool]:
    hurdle = sec_nlp.HOLDOUT_BASELINE[5]  # A fixed scalar hurdle, not a read of sealed returns.
    first = surface["5"]
    base, lift = first["baseline_sharpe"], first["marginal_sharpe_lift"]
    return {
        "lift_vs_aligned_dev_mix": all((surface[str(bp)]["marginal_sharpe_lift"] or 0) > 0 for bp in sec_nlp.DEV_MIN),
        "beat_fixed_5bp_hurdle": base is not None and lift is not None and base + lift > hurdle,
    }


def _registered_protocol() -> dict:
    return sec_nlp.protocol() | {
        "version": "bayn.alpha18b.v1",
        "candidates": [asdict(c) for c in CPU_CANDIDATES],
        "optional_finbert_candidates": [asdict(c) for c in DENSE_CANDIDATES],
        "lexical_sections": ["mda", "risk"],
        "tnic": "snapshot TF-IDF of current compact Item 1; reciprocal cross-GICS top 8; similarity-weighted minus own",
        "execution": "prior-close prices and gross equity size fixed shares; only fills use the execution close",
        "gross_capital": REPLAY_CAPITAL,
        "share_shock_tolerance": UNIT_ATOL,
        "lift": "positive vs aligned dev mix at 5/10bp and blend SR@5bp strictly above fixed 1.924",
        "ex_top_3": "same both-cost Sharpe floors as ex_top_1",
        "holdout": "no reader or freeze output in this development runner",
    }


def evaluate(
    market_path: Path,
    sec_dir: Path,
    *,
    expected_inputs_sha256: str,
    finbert_path: Path | None = None,
) -> dict:
    from bayn_research.models.sec_nlp_finbert_packet import read_finbert_result

    start = time.perf_counter()
    market = sec_nlp.load_market(market_path)
    if sec_nlp._data_digest(market_path, sec_dir, market.symbols) != expected_inputs_sha256:
        raise ValueError("Market/SEC cache identity does not match the verified Galactic packet")
    sec = sec_nlp.load_sec_inputs(sec_dir, market.symbols)
    coverage = sec.coverage
    if (
        coverage["errors"]
        or coverage["filings_by_form"] != FILINGS_BY_FORM
        or coverage["discovered_filings"] != sum(FILINGS_BY_FORM.values())
        or coverage["facts"] != EXPECTED_FACTS
        or any(not sec.records[s] or not sec.facts[s] for s in market.symbols)
    ):
        raise ValueError("ALPHA-18B requires the complete 138-stock, 5,955-filing, 113,803-fact Galactic packet")

    dense, gpu = read_finbert_result(finbert_path, sec) if finbert_path is not None else (None, None)
    candidates = CPU_CANDIDATES + (DENSE_CANDIDATES if dense is not None else ())
    inputs = sec_nlp.build_features(market, sec, None, dense_diffs=dense)
    replays, signal_coverage = zip(*(_replay(market, inputs, config) for config in candidates), strict=True)
    audit = audit_shares(market, sec, inputs, candidates, replays, dense)
    payoffs = [(p.net, p.turnover, p.short) for p in replays]
    rows, pbo, _ = sec_nlp._score_candidates(
        market, CPU_CANDIDATES, payoffs[: len(CPU_CANDIDATES)], device="cpu", complete_inputs=True
    )
    finbert = {"status": "not_scored"}
    if dense is not None:
        joint, joint_pbo, _ = sec_nlp._score_candidates(market, candidates, payoffs, device="cpu", complete_inputs=True)
        # Do not let the optional arm change the registered CPU selection or qualify a candidate.
        finbert = {
            "status": "scored",
            "telemetry": gpu,
            "joint_family_pbo": joint_pbo,
            "candidates": joint[len(CPU_CANDIDATES) :],
        }
    for row, counts in zip(rows + finbert.get("candidates", []), signal_coverage, strict=True):
        row["coverage"] = counts
        row["gates"].update(_lift_gates(row["cost_surface"]))
    eligible = [i for i, row in enumerate(rows) if all(row["gates"].values())]
    finalist = min(eligible or range(len(rows)), key=lambda i: sec_nlp._sharpe_order(rows[i]))
    top = [market.symbols[i] for i in np.argsort(-replays[finalist].contribution, kind="stable")[:3]]
    stress = {}
    for n in (1, 3):
        excluded = top[:n]
        stressed = sec_nlp.build_features(market, sec, None, excluded=excluded)
        path, _ = _replay(market, stressed, CPU_CANDIDATES[finalist])
        surface = sec_nlp._metrics(path.net, path.turnover, path.short, market)
        stress[f"ex_top_{n}"] = {
            "excluded": excluded,
            "cost_surface": surface,
            "survives": all(
                sec_nlp._at_least(surface[str(bp)]["sharpe"], floor) for bp, floor in sec_nlp.DEV_MIN.items()
            ),
        }
    protocol = _registered_protocol()
    return {
        "experiment_id": EXPERIMENT,
        "max_date": market.dates[-1],
        "sessions": len(market.dates),
        "symbols": market.symbols,
        "input_sha256": expected_inputs_sha256,
        "protocol": protocol,
        "protocol_sha256": sec_nlp._sha(protocol),
        "study_code_sha256": {
            p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (Path(__file__), Path(sec_nlp.__file__))
        },
        "coverage": coverage
        | {
            "aligned_dev_filings": sum(i >= 0 for i in inputs.text_alignment.values()),
            "pre_sample_filings": sum(i < 0 for i in inputs.text_alignment.values()),
            "xbrl_stock_days": np.isfinite(inputs.quality).sum(axis=(0, 1)).tolist(),
            "tnic": inputs.tnic_telemetry,
        },
        "causality_audit": audit,
        "candidates": rows,
        "pbo": pbo,
        "diagnostic_leader_id": rows[finalist]["id"],
        "stress": stress,
        "concentration_screen_passed": finalist in eligible and all(result["survives"] for result in stress.values()),
        "canonical_evaluation_required": True,
        # Qualification must come from bayn_research.playground.evaluate, which checks inverse-vol,
        # execution-lag, and phase stresses in addition to ex-top concentration.
        "dev_qualified": False,
        "finbert": finbert,
        "sealed_holdout": {"status": "untouched", "looks_consumed": 0},
        "elapsed_seconds": time.perf_counter() - start,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("market", type=Path)
    parser.add_argument("sec_dir", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--expected-inputs-sha256", required=True)
    parser.add_argument("--finbert", type=Path)
    args = parser.parse_args()
    result = evaluate(
        args.market, args.sec_dir, expected_inputs_sha256=args.expected_inputs_sha256, finbert_path=args.finbert
    )
    with args.out.open("x", encoding="utf-8") as handle:
        json.dump(result, handle, allow_nan=False, indent=2, sort_keys=True)
        handle.write("\n")


if __name__ == "__main__":
    main()
