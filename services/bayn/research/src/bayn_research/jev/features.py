"""As-of transforms. The tape is one IEX regular session, keyed by completed minute since open."""

from __future__ import annotations

import math
from dataclasses import dataclass
from statistics import fmean, pstdev

BPS = 10_000
UNKNOWN = "unavailable"
DEVELOPMENT_CUTOFF = "2026-12-07"


def is_equity(symbol: str) -> bool:
    """Restrict the research profile to plain tickers; native preflight binds the actual universe."""
    return (
        isinstance(symbol, str)
        and 1 <= len(symbol) <= 5
        and symbol.isascii()
        and symbol.isalpha()
        and symbol.isupper()
        and symbol not in {"BTC", "ETH", "SOL"}
    )


@dataclass(frozen=True)
class Bar:
    open: float
    high: float
    low: float
    close: float
    volume: float
    vwap: float | None

    def __post_init__(self):
        if not (
            0 < self.low <= self.open <= self.high
            and self.low <= self.close <= self.high
            and math.isfinite(self.high)
            and 0 < self.volume < math.inf
            and (self.vwap is None or 0 < self.vwap < math.inf)
        ):
            raise ValueError("Invalid OHLCVW bar")


Tape = dict[str, dict[int, Bar]]
Features = dict[str, float | None]


def _move(tape: Tape, symbol: str, end: int, span: int) -> float | None:
    bars = tape.get(symbol, {})
    if end <= span or end not in bars or end - span not in bars:
        return None
    return BPS * (bars[end].close / bars[end - span].close - 1)


def _vwap_distance(bars: dict[int, Bar], end: int) -> float | None:
    if end not in bars:
        return None
    observed = [bar for i, bar in bars.items() if 0 < i <= end]
    if any(b.vwap is None for b in observed):
        return None
    vwap = sum(b.vwap * b.volume for b in observed if b.vwap is not None) / sum(b.volume for b in observed)
    return BPS * (bars[end].close / vwap - 1)


def _opening_dispersion(tape: Tape, end: int) -> float | None:
    if end < 15:
        return None
    moves = [
        BPS * (bars[15].close / bars[1].open - 1)
        for symbol, bars in tape.items()
        if symbol not in {"SPY", "SMH", "QQQ", "TLT", "IWM"} and 1 in bars and 15 in bars
    ]
    return pstdev(moves) if len(moves) >= 4 else None


def quant_features(
    tape: Tape,
    *,
    symbol: str,
    side: str,
    minute: int,
    bid_depth: float,
    gain: int,
    loss: int,
    entry: int,
    target: int,
    obstruction: str,
) -> Features:
    if (
        not is_equity(symbol)
        or side not in {"LONG", "SHORT"}
        or not 1 <= minute <= 390
        or not 0 <= bid_depth < math.inf
        or min(gain, loss, entry, target) <= 0
    ):
        raise ValueError("Invalid intraday proposal")
    sign = 1 if side == "LONG" else -1
    if sign * (target - entry) <= 0:
        raise ValueError("Target is on the wrong side")
    own = tape.get(symbol, {})
    latest = own.get(minute)
    prior = [own[i].volume for i in range(max(1, minute - 5), minute) if i in own]
    opening = [own[i] for i in range(1, 6) if i <= minute and i in own]
    edge = None
    if len(opening) == 5 and latest is not None and minute > 5:
        boundary = max(b.high for b in opening) if sign > 0 else min(b.low for b in opening)
        edge = sign * BPS * (latest.close / boundary - 1)

    def aligned(value: float | None) -> float | None:
        return None if value is None else sign * value

    def gap(leaders: tuple[str, ...]) -> float | None:
        follower = _move(tape, symbol, minute, 15)
        moves = [_move(tape, leader, minute, 15) for leader in leaders]
        if symbol in leaders or follower is None or None in moves:
            return None
        return sign * (fmean(moves) - follower)

    return {
        "obstruction": {"PRESENT": 1.0, "ABSENT": 0.0, "UNKNOWN": None}[obstruction],
        "spy_5m": aligned(_move(tape, "SPY", minute, 5)),
        "smh_nvda_gap": gap(("SMH", "NVDA")),
        "tlt_qqq_gap": gap(("TLT", "TLT", "QQQ")),
        "rvol": latest.volume / fmean(prior) if latest is not None and len(prior) == 5 else None,
        "vwap_bps": aligned(_vwap_distance(own, minute)),
        "prior_vwap_bps": aligned(_vwap_distance(own, minute - 5)),
        "orb_bps": edge,
        "dispersion_bps": _opening_dispersion(tape, minute),
        "g1": bid_depth,
        "modeled_rr": gain / loss,
        # A realized favorable excursion (or activation) would leak the future into the entry decision.
        "be30_room": float(abs(target - entry) * BPS >= 30 * entry),
    }


def _bucket(value: float | None, low: float, high: float, labels: tuple[str, str, str]) -> str:
    if value is None:
        return UNKNOWN
    return labels[0] if value < low else labels[2] if value > high else labels[1]


def semantic_state(side: str, setup: str, q: Features) -> dict[str, str]:
    direction = ("opposes", "neutral", "supports")
    gap = ("stock ahead", "in line", "stock lagging")
    vwap = ("adverse side", "near value", "favorable side")
    return {
        "layout": "Completed candles run left to right. Volume is underneath.",
        "side": side.lower(),
        "setup": setup.replace("_", " ").lower(),
        "market_wind": _bucket(q["spy_5m"], -5, 5, direction),
        "semiconductor_gap": _bucket(q["smh_nvda_gap"], -15, 15, gap),
        "duration_growth_gap": _bucket(q["tlt_qqq_gap"], -15, 15, gap),
        "relative_volume": _bucket(q["rvol"], 0.8, 1.2, ("quiet", "typical", "surging")),
        "prior_vwap": _bucket(q["prior_vwap_bps"], -5, 5, vwap),
        "current_vwap": _bucket(q["vwap_bps"], -5, 5, vwap),
        "opening_range_edge": _bucket(q["orb_bps"], -5, 5, ("inside or opposite", "testing", "outside")),
        "opening_dispersion": _bucket(q["dispersion_bps"], 30, 100, ("tight", "moderate", "wide")),
        "displayed_bid": _bucket(q["g1"], 0.9, 2, ("thin", "covered", "deep")),
        "payoff": _bucket(q["modeled_rr"], 0.5, 1, ("small", "moderate", "large")),
    }
