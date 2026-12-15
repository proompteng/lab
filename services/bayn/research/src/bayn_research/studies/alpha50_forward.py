"""Frozen ALPHA-50 primary. One next-open decision at a time, with no trading interface."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from pathlib import Path

import exchange_calendars as xc
import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha44_protocol import COSTS, FACTORS
from bayn_research.experiments.alpha49_protocol import EXPERTS
from bayn_research.experiments.alpha50_protocol import DEPTHS, MIXES, PRIMARY
from bayn_research.models.alpha42_cuda import FrozenPolicyBank
from bayn_research.models.alpha42_features import BORROW, CADENCE, features
from bayn_research.models.alpha44_book import pillar
from bayn_research.models.alpha49_tranches import Risk, constraint_audit
from bayn_research.models.alpha50_structure import targets
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.portfolio import OpeningReplay

CHECKPOINT = "cad6214c2cd00e7a4a4e3a44eb53013792b3f986f00429e801937fcb057eb7b9"
HISTORY = 440


def _session(as_of: str, at: dt.datetime) -> str:
    calendar = xc.get_calendar("XNYS")
    following = calendar.next_session(as_of)
    if at.tzinfo is None or not calendar.session_close(as_of) <= at < calendar.session_open(following):
        raise ValueError("Decision outside the closed session to next open interval")
    return following.date().isoformat()


def _calendar(dates) -> None:
    expected = xc.get_calendar("XNYS").sessions_in_range(dates[0], dates[-1]).strftime("%Y-%m-%d")
    if tuple(expected) != tuple(dates):
        raise ValueError("Incomplete XNYS calendar")


@dataclass(frozen=True)
class ForwardPlan:
    decision: dict
    shadow_input: dict


def _nullable(row: np.ndarray) -> list[float | None]:
    return [None if np.isnan(value) else float(value) for value in row]


@torch.no_grad()
def decide(panel: Path, digest: str, checkpoint: Path, at: dt.datetime) -> ForwardPlan:
    """Use only pre-open inputs. The caller retains the output independently before the next session."""
    if sha256_file(panel) != digest:
        raise ValueError("Forward panel digest mismatch")
    with np.load(panel, allow_pickle=False) as source:
        dates = source["dates"].tolist()
        if len(dates) != HISTORY or tuple(source["symbols"]) != (*STOCKS, "SPY"):
            raise ValueError("Invalid ALPHA-50 calendar length or universe")
        _calendar(dates)
        session = _session(dates[-1], at)
        bars, quality = source["bars"], source["quality"]
    if (
        bars.shape != (HISTORY, len(STOCKS) + 1, 6)
        or quality.shape != (HISTORY, len(STOCKS), len(FACTORS))
        or np.isinf(quality).any()
        or not np.isfinite(quality[-1]).any()
        or np.isinf(bars).any()
        or not np.isfinite(bars[:, -1]).all()
        or (bars <= 0).any()
        or (bars[..., 2] > np.minimum(bars[..., 0], bars[..., 3])).any()
        or (bars[..., 1] < np.maximum(bars[..., 0], bars[..., 3])).any()
        or not (np.isnan(bars).all(-1) | np.isfinite(bars).all(-1)).all()
    ):
        raise ValueError("Invalid OHLCV, VWAP or filing panel")
    data = features(bars[:, :-1], bars[:, -1:], ("SPY",), include_macro=False, basis_dtype=np.float64)
    bank = FrozenPolicyBank(checkpoint, CHECKPOINT, torch.device("cpu"), arms=EXPERTS)
    # Four same-phase signals inform today's target. Earlier positions never enter the forward book.
    start = HISTORY - 1 - (DEPTHS[-1] - 1) * CADENCE
    available = torch.as_tensor(data.available[start:])
    risk = Risk(
        available,
        torch.as_tensor(data.basis[start:]),
        torch.as_tensor(np.ascontiguousarray(data.risk_history[start:])).double(),
        torch.as_tensor(data.diagonal_vol[start:]).double(),
    )
    price = bank(torch.as_tensor(data.stocks[start:]), torch.as_tensor(data.macro[start:]), available)
    filings = pillar(torch.as_tensor(quality[start:]).transpose(1, 2), available, 2)
    if not filings[-1].isfinite().any():
        raise ValueError("No eligible filing scores")
    seeds = price.double().unflatten(1, (len(EXPERTS), -1))
    daily = targets(seeds, filings, risk, mixes=(MIXES["res_tug_xbrl"],))
    selected = daily[:, -1:]
    audit = constraint_audit(selected, risk)
    decision = {
        "arm": PRIMARY,
        "checkpoint": CHECKPOINT,
        "input_sha256": digest,
        "as_of": dates[-1],
        "session": session,
        "at": at.isoformat(),
        "available": int(available[-1].sum()),
        "filing_scores": int(filings[-1].isfinite().sum()),
        "audit": audit,
        "weights": dict(zip(STOCKS, selected[-1, 0].tolist(), strict=True)),
    }
    shadow_input = {
        "sessionDate": session,
        "symbols": list(STOCKS),
        "residualSeedScores": seeds[-1, 0].tolist(),
        "tugSeedScores": seeds[-1, 1].tolist(),
        "xbrlQualityScores": _nullable(filings[-1].numpy()),
        # The inference window starts three cadences ago. Send only the older K1 books.
        # The runner projects today's seeds and blends the four tranches itself.
        "priorSamePhaseTranches": daily[:-1:CADENCE, 0].tolist(),
        "marksUsd": _nullable(bars[-1, :-1, 3]),
        "risk": {
            "available": available[-1].tolist(),
            "spyBeta": _nullable(data.spy_beta[-1]),
            "returnHistory": risk.history[-1].tolist(),
            "diagonalVol": _nullable(data.diagonal_vol[-1]),
        },
    }
    return ForwardPlan(decision, shadow_input)


def mark(decisions: list[dict], dates: tuple[str, ...], symbols: tuple[str, ...], bars: np.ndarray) -> dict:
    """Replay independently retained decisions from inception. Return the latest day on all ten slots."""
    if (
        not decisions
        or len(dates) != len(decisions) + 1
        or symbols != STOCKS
        or bars.shape[:2] != (len(dates), len(STOCKS))
    ):
        raise ValueError("Expected every decision, the preceding close and the original stock roster")
    _calendar(dates)
    weights = np.zeros((len(dates), len(STOCKS)))
    for i, decision in enumerate(decisions):
        if (
            decision["as_of"] != dates[i]
            or decision["session"] != dates[i + 1]
            or decision["session"] != _session(dates[i], dt.datetime.fromisoformat(decision["at"]))
            or decision["checkpoint"] != CHECKPOINT
            or decision["arm"] != PRIMARY
            or set(decision["weights"]) != set(STOCKS)
        ):
            raise ValueError("Unbound forward decision")
        weights[i] = [decision["weights"][s] for s in STOCKS]
    tape = OpeningReplay(np.asarray(dates), bars)
    paths = [
        tape.run(
            weights,
            COSTS,
            annual_borrow=BORROW,
            long_only=None,
            rebalance_mask=np.arange(len(dates)) % CADENCE == phase,
            defer_unquoted=True,
        )
        for phase in range(CADENCE)
    ]
    if any(p.stale_holding_days[:, -1].any() for p in paths):
        raise ValueError("Missing close on an existing holding")
    returns = np.mean([p.returns[:, -1] for p in paths], axis=0)
    zero = COSTS.index(0)
    borrow_bps = float(10000 * np.mean([p.borrow[zero, -1] for p in paths]))
    return {
        "session": dates[-1],
        "new_signal_deferred": bool(np.any((weights[-2] != 0) & ~tape.quoted[-1])),
        "traded_nav": float(np.mean([p.turnover[zero, -1] for p in paths])),
        "borrow_bps": borrow_bps,
        "gross_bps": 10000 * float(returns[zero]) + borrow_bps,
        "net_bps": {bp: 10000 * float(r) for bp, r in zip(COSTS, returns, strict=True) if bp},
    }
