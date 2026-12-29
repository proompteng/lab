"""Offline 5s ETF shock diffusion test on jev-hft-pack-v1.

Both sides of QQQ and SMH must reprice beyond their previous 15s drift.
Trade the larger remaining gap in INTC or NVDA only if signed volume and
the last print agree and the gap covers the spread and 2bp round trip.
If a minute-old ETF shock works as well, this may just be a stock reversal.

Submit at the signal touch. Leave one full 5s bucket for latency, then
sample the next bucket's last price and size together. Start liquidating
30s later. Missing liquidity delays liquidation, never cancels a position.
Sessions are independent trials. Any residual at cutoff invalidates the
arm's period P&L, even when the other days are profitable.
This is an exchange-time simulation, not evidence of arrival or broker fills.
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path
from statistics import fmean
from typing import Any, Literal

from bayn_research.jev.additive_frontier import (
    BPS_SCALE,
    FLATTEN_BEFORE_CLOSE_MINUTES,
    MICROS_PER_DOLLAR,
    calculate_session_fees_micros,
    stress_cost_micros,
    verify_file_sha256,
)
from bayn_research.jev.exchange_sessions import _get_exchange_calendar, resolve_session_close_minute
from bayn_research.jev.features import DEVELOPMENT_CUTOFF
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_HFT_MANIFEST_SHA256,
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _session_open_utc_ms,
)
from bayn_research.jev.rolling_xenon_economics import REQUIRED_HFT_FILES, load_hft_5s_panels_for_dates

LEADERS = ("QQQ", "SMH")
LAGGARDS = ("INTC", "NVDA")
BUCKET_MS = 5_000
ENTRY_OFFSET_MS = 2 * BUCKET_MS
WINDOW_MS = 15_000
HOLD_MS = 30_000
CONTROL_DELAY_MS = 60_000
BASE_COST_BPS = 1
COSTS = (BASE_COST_BPS, 2, 3)
ORDER_BUDGET = 10_000 * MICROS_PER_DOLLAR
MAX_SPREAD_BPS = 5


@dataclass(frozen=True)
class Tape:
    quotes: dict[int, HftQuoteBucket5s]
    trades: dict[int, HftTradeBucket5s]

    def book(self, end: int) -> HftQuoteBucket5s | None:
        q = self.quotes.get(end - BUCKET_MS)
        if q is None or q.bucket_start_ms != end - BUCKET_MS or not 0 < q.last_bid_micros < q.last_ask_micros:
            return None
        return q if min(q.last_bid_size, q.last_ask_size) > 0 else None

    def prints(self, end: int) -> HftTradeBucket5s | None:
        t = self.trades.get(end - BUCKET_MS)
        return t if t and t.bucket_start_ms == end - BUCKET_MS and t.volume_shares > 0 and t.close_micros > 0 else None


@dataclass(frozen=True)
class Order:
    decision_ms: int
    symbol: str
    shares: int
    limit_micros: int


@dataclass(frozen=True)
class Fill:
    at_ms: int
    shares: int
    price_micros: int
    spread_micros: int


@dataclass(frozen=True)
class Attempt:
    order: Order
    fills: tuple[Fill, ...]
    missed: Literal["liquidity", "limit"] | None = None
    unpriced_shares: int = 0


class UnpricedExit(ValueError):
    def __init__(self, day: str, attempts: list[Attempt]):
        self.attempts = attempts
        last = attempts[-1]
        super().__init__(f"{day} {last.order.symbol}: {last.unpriced_shares} shares unpriced at flatten cutoff")


def _mid(q: HftQuoteBucket5s) -> float:
    return (q.last_bid_micros + q.last_ask_micros) / 2


def _spread(q: HftQuoteBucket5s) -> float:
    return (q.last_ask_micros - q.last_bid_micros) * BPS_SCALE / _mid(q)


def _touch(q: HftQuoteBucket5s, side: int) -> tuple[int, int]:
    return (q.last_ask_micros, q.last_ask_size) if side > 0 else (q.last_bid_micros, q.last_bid_size)


def _innovation(tape: Tape, end: int, side: int) -> float:
    now, prev, base = (tape.book(end - k * WINDOW_MS) for k in range(3))
    if not now or not prev or not base:
        return 0
    shift = min(
        side * (now.last_bid_micros - prev.last_bid_micros), side * (now.last_ask_micros - prev.last_ask_micros)
    )
    drift = side * (_mid(prev) - _mid(base)) / _mid(base)
    return BPS_SCALE * (shift / _mid(prev) - max(0, drift))


def _propose(tapes: dict[str, Tape], now: int, delayed: bool) -> Order | None:
    end = now - CONTROL_DELAY_MS if delayed else now
    best = None
    best_margin = 0.0
    for side in (1, -1):
        shock = min(_innovation(tapes[s], end, side) for s in LEADERS)
        if shock < 2 * BASE_COST_BPS:
            continue
        for symbol in LAGGARDS:
            tape = tapes[symbol]
            q, start, t = tape.book(now), tape.book(now - WINDOW_MS), tape.prints(now)
            if not q or not start or not t or max(_spread(q), _spread(start)) > MAX_SPREAD_BPS:
                continue
            if side * (t.uptick_shares - t.downtick_shares) <= 0 or side * (t.close_micros - _mid(q)) < 0:
                continue
            move = side * (_mid(q) - _mid(start)) * BPS_SCALE / _mid(start)
            margin = shock - move - _spread(q) - 2 * BASE_COST_BPS
            price, depth = _touch(q, side)
            shares = min(ORDER_BUDGET // price, t.volume_shares // 10, depth)
            if shares and margin > best_margin:
                best = Order(now, symbol, side * shares, price)
                best_margin = margin
    return best


def _fill(tape: Tape, end: int, shares: int) -> Fill | None:
    """Cap each execution by displayed shares and 10% of both prior and realized volume."""
    q, prior, actual = tape.book(end), tape.prints(end - BUCKET_MS), tape.prints(end)
    if not q or not prior or not actual:
        return None
    price, depth = _touch(q, shares)
    size = min(abs(shares), depth, prior.volume_shares // 10, actual.volume_shares // 10)
    if not size:
        return None
    return Fill(end, size if shares > 0 else -size, price, q.last_ask_micros - q.last_bid_micros)


def replay(day: str, tapes: dict[str, Tape], *, delayed: bool = False) -> list[Attempt]:
    """Reserve one slot through the last liquidation fill, including any missing buckets."""
    opening = _session_open_utc_ms(day)
    cutoff = opening + (resolve_session_close_minute(day) - FLATTEN_BEFORE_CLOSE_MINUTES) * 60_000
    first_book = opening + BUCKET_MS
    now = first_book + CONTROL_DELAY_MS + 2 * WINDOW_MS
    attempts = []
    while now + ENTRY_OFFSET_MS + HOLD_MS <= cutoff:
        order = _propose(tapes, now, delayed)
        if not order:
            now += BUCKET_MS
            continue
        tape = tapes[order.symbol]
        now += ENTRY_OFFSET_MS
        entry = _fill(tape, now, order.shares)
        if not entry or order.shares * (entry.price_micros - order.limit_micros) > 0:
            attempts.append(Attempt(order, (), "limit" if entry else "liquidity"))
            now += BUCKET_MS
            continue
        fills = [entry]
        position = entry.shares
        now += HOLD_MS
        while position:
            if now > cutoff:
                attempts.append(Attempt(order, tuple(fills), unpriced_shares=position))
                raise UnpricedExit(day, attempts)
            exit_fill = _fill(tape, now, -position)
            if exit_fill:
                fills.append(exit_fill)
                position += exit_fill.shares
            now += BUCKET_MS
        attempts.append(Attempt(order, tuple(fills)))
    return attempts


def economics(day: str, attempts: list[Attempt]) -> dict[str, Any]:
    """Attribute midpoint movement on the same filled shares. Only crossed prices enter cash flows."""
    unpriced = None
    for index, attempt in enumerate(attempts):
        shares = sum(f.shares for f in attempt.fills)
        if shares != attempt.unpriced_shares or (shares and index != len(attempts) - 1):
            raise ValueError(f"{day}: cannot score open inventory")
        if shares:
            unpriced = {
                "symbol": attempt.order.symbol,
                "shares": shares,
                "entry_ms": attempt.fills[0].at_ms,
                "entry_shares": attempt.fills[0].shares,
                "last_fill_ms": attempt.fills[-1].at_ms,
            }
    fills = [f for a in attempts for f in a.fills]
    sells = [f for f in fills if f.shares < 0]
    sold = sum(-f.shares * f.price_micros for f in sells)
    bought = sum(f.shares * f.price_micros for f in fills if f.shares > 0)
    turnover = sold + bought
    crossing = sum(abs(f.shares) * f.spread_micros for f in fills) / 2
    fees = calculate_session_fees_micros(
        session_date=day,
        sell_notional_micros=sold,
        sell_order_shares=[-f.shares for f in sells],
        total_shares_both_sides=sum(abs(f.shares) for f in fills),
    )["total_micros"]
    holds = [a.fills[-1].at_ms - a.fills[0].at_ms for a in attempts if a.fills and not a.unpriced_shares]
    net = None
    if not unpriced:
        net = {b: (sold - bought - fees - stress_cost_micros(turnover, b)) / MICROS_PER_DOLLAR for b in COSTS}
    return {
        "orders": len(attempts),
        "round_trips": len(holds),
        "unpriced": unpriced,
        "liquidity_misses": sum(a.missed == "liquidity" for a in attempts),
        "limit_misses": sum(a.missed == "limit" for a in attempts),
        "delayed_exits": sum(h > HOLD_MS for h in holds),
        "max_hold_seconds": max(holds, default=0) // 1000,
        "turnover_usd": turnover / MICROS_PER_DOLLAR,
        "mid_move_usd": None if unpriced else (sold - bought + crossing) / MICROS_PER_DOLLAR,
        "spread_paid_usd": crossing / MICROS_PER_DOLLAR,
        "gross_usd": None if unpriced else (sold - bought) / MICROS_PER_DOLLAR,
        "fees_usd": fees / MICROS_PER_DOLLAR,
        "net_usd_by_bps_per_side": net,
    }


def _summary(sessions: dict[str, list[Attempt]]) -> dict[str, Any]:
    daily = {day: economics(day, attempts) for day, attempts in sessions.items()}
    unpriced = [day for day, row in daily.items() if row["unpriced"]]
    means = {}
    for key in ("turnover_usd", "mid_move_usd", "spread_paid_usd", "gross_usd", "fees_usd"):
        values = [row[key] for row in daily.values()]
        means[f"mean_{key}"] = None if None in values else fmean(values)
    net = break_even = None
    if not unpriced:
        net = {b: fmean(row["net_usd_by_bps_per_side"][b] for row in daily.values()) for b in COSTS}
        if turnover := means["mean_turnover_usd"]:
            break_even = (means["mean_gross_usd"] - means["mean_fees_usd"]) * BPS_SCALE / turnover
    return {
        **means,
        "daily": daily,
        "unpriced_dates": unpriced,
        "orders": sum(row["orders"] for row in daily.values()),
        "round_trips": sum(row["round_trips"] for row in daily.values()),
        "break_even_bps_per_side": break_even,
        "mean_net_usd_by_bps_per_side": net,
    }


def compare(fresh: dict[str, list[Attempt]], delayed: dict[str, list[Attempt]]) -> dict[str, Any]:
    """Report the first failed economic hurdle. Surviving this diagnostic never grants trading authority."""
    if not fresh or fresh.keys() != delayed.keys():
        raise ValueError("Need matched, nonempty session calendars")
    signal, control = _summary(fresh), _summary(delayed)
    if signal["unpriced_dates"] or control["unpriced_dates"]:
        return {"screen": "REJECT_UNPRICED", "fresh": signal, "delayed_60s": control}
    stress = max(COSTS)
    net = signal["mean_net_usd_by_bps_per_side"][stress]
    if not signal["round_trips"]:
        result = "INCONCLUSIVE_NO_FILLS"
    elif signal["mean_mid_move_usd"] <= 0:
        result = "REJECT_DIRECTION"
    elif signal["mean_gross_usd"] <= 0:
        result = "REJECT_SPREAD"
    elif signal["mean_gross_usd"] <= signal["mean_fees_usd"]:
        result = "REJECT_FEES"
    elif net <= 0:
        result = "REJECT_FRICTION"
    elif not control["round_trips"]:
        result = "INCONCLUSIVE_NO_CONTROL"
    elif (
        net <= control["mean_net_usd_by_bps_per_side"][stress]
        or signal["break_even_bps_per_side"] <= control["break_even_bps_per_side"]
    ):
        result = "REJECT_DELAYED_LEADERS"
    else:
        result = "NOT_FALSIFIED"
    return {"screen": result, "fresh": signal, "delayed_60s": control}


def _opening_coverage(day: str, tapes: dict[str, Tape]) -> bool:
    """Fix the session denominator in the first minute, before either arm can submit."""
    opening = _session_open_utc_ms(day)
    ends = range(opening + BUCKET_MS, opening + 60_000 + 1, BUCKET_MS)
    return all(
        any(tape.book(t) and (symbol in LEADERS or tape.prints(t)) for t in ends) for symbol, tape in tapes.items()
    )


def evaluate(hft_dir: Path, *, include_holdout: bool = False) -> dict[str, Any]:
    manifest = hft_dir / "MANIFEST.json"
    digest = verify_file_sha256(manifest, EXPECTED_HFT_MANIFEST_SHA256, manifest.name)
    hashes = {file["path"]: file["sha256"] for file in json.loads(manifest.read_bytes())["files"]}
    for name in REQUIRED_HFT_FILES:
        verify_file_sha256(hft_dir / name, hashes[name], name)

    sessions = _get_exchange_calendar().sessions_in_range("2026-11-11", "2026-12-18").strftime("%Y-%m-%d")
    periods = {"development": [d for d in sessions if d < DEVELOPMENT_CUTOFF]}
    if include_holdout:
        periods["holdout"] = [d for d in sessions if d >= DEVELOPMENT_CUTOFF]
    dates = frozenset(d for period in periods.values() for d in period)
    symbols = LEADERS + LAGGARDS
    quotes, trades = load_hft_5s_panels_for_dates(hft_dir, symbols, dates)
    report: dict[str, Any] = {"manifest_sha256": digest, "verdict": "INCONCLUSIVE", "unavailable_dates": []}
    for split, days in periods.items():
        fresh, control = {}, {}
        for day in days:
            tapes = {s: Tape(quotes.get((s, day), {}), trades.get((s, day), {})) for s in symbols}
            if not _opening_coverage(day, tapes):
                report["unavailable_dates"].append(day)
                continue
            for results, delayed in ((fresh, False), (control, True)):
                try:
                    results[day] = replay(day, tapes, delayed=delayed)
                except UnpricedExit as error:
                    results[day] = error.attempts
        report[split] = compare(fresh, control)
    screens = {report[split]["screen"] for split in periods}
    if any(s.startswith("REJECT_") for s in screens):
        report["verdict"] = "REJECT"
    elif include_holdout and screens == {"NOT_FALSIFIED"}:
        report["verdict"] = "NOT_FALSIFIED"
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hft-dir", type=Path, required=True, help="Local jev-hft-pack-v1 directory")
    parser.add_argument(
        "--include-holdout", action="store_true", help=f"Also evaluate sessions from {DEVELOPMENT_CUTOFF}"
    )
    args = parser.parse_args()
    print(json.dumps(evaluate(args.hft_dir, include_holdout=args.include_holdout), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
