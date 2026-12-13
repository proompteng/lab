"""Next-open fractional-share research replay, independent of production capital authority."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from bayn_research.validation.cpcv import annualized_sharpe


@dataclass(frozen=True)
class PortfolioPath:
    returns: np.ndarray  # cost, session
    turnover: np.ndarray  # total notional traded / pre-cost NAV (all legs; no division by two)
    borrow: np.ndarray  # fraction of prior close NAV
    stale_holding_days: np.ndarray  # one per cost scenario, aggregated at report time
    gross_contributions: np.ndarray | None = None  # (session, asset), for a selected fee tier
    order_units: np.ndarray | None = None  # cost, session, asset; signed before the closing mark


class OpeningReplay:
    """Immutable execution tape; dates are the session dates for both open and close marks."""

    def __init__(self, dates: np.ndarray, bars: np.ndarray) -> None:
        if (
            dates.ndim != 1
            or bars.ndim != 3
            or (bars.shape[0] != len(dates) or bars.shape[-1] not in (4, 6) or bars.shape[1] == 0)
            or len(dates) < 2
        ):
            raise ValueError("expected aligned OHLC or OHLCV+VWAP bars")
        opens, closes = bars[..., 0], bars[..., 3]
        self.quoted = np.isfinite(opens) & np.isfinite(closes)
        if (
            np.any(np.isinf(opens) | np.isinf(closes))
            or np.any(np.isfinite(opens) != np.isfinite(closes))
            or np.any(self.quoted & ((opens <= 0) | (closes <= 0)))
        ):
            raise ValueError("open and close marks must be positive or both missing")
        self.days = np.diff(dates.astype("datetime64[D]")).astype(int)
        if (self.days <= 0).any():
            raise ValueError("execution dates must be strictly increasing")
        # A currently unquoted holding cannot trade. Carry its last mark, then realize the
        # full gap when a quote actually returns; never fill across the gap with synthetic bars.
        indices = np.arange(len(dates))[:, None]
        last = np.maximum.accumulate(np.where(self.quoted, indices, 0), axis=0)
        marks = np.take_along_axis(closes, last, axis=0)
        self.overnight = np.ones_like(opens)
        np.divide(opens[1:], marks[:-1], out=self.overnight[1:], where=self.quoted[1:] & np.isfinite(marks[:-1]))
        self.intraday = np.ones_like(opens)
        np.divide(closes, opens, out=self.intraday, where=self.quoted)
        self.opens = opens.copy()

    def run(
        self,
        aims: np.ndarray,
        fees_bps: tuple[int, ...],
        *,
        annual_borrow: float,
        long_only: bool | None,
        annual_turnover_limit: float | None = None,
        rebalance_mask: np.ndarray | None = None,
        contribution_fee: int | None = None,
        record_order_units: bool = False,
        defer_unquoted: bool = False,
    ) -> PortfolioPath:
        if (
            aims.shape != self.quoted.shape
            or not np.isfinite(aims).all()
            or not fees_bps
            or not all(0 <= bp <= 100 for bp in fees_bps)
            or not 0 <= annual_borrow < 1
            or (annual_turnover_limit is not None and not 0 < annual_turnover_limit <= 365)
            or np.any(np.abs(aims).sum(axis=1) > 1 + 1e-12)
            or (long_only and (np.any(aims < 0) or annual_borrow != 0))
            or (long_only is False and np.any(np.abs(aims.sum(axis=1)) > 1e-12))
            or (long_only is None and rebalance_mask is None)
            or (defer_unquoted and (long_only is not None or rebalance_mask is None))
            or (
                rebalance_mask is not None
                and (rebalance_mask.shape != (len(aims),) or rebalance_mask.dtype != np.bool_)
            )
            or (contribution_fee is not None and contribution_fee not in fees_bps)
        ):
            raise ValueError("invalid fees, limits or portfolio aims")

        fees = np.asarray(fees_bps) / 10_000
        cash = np.ones_like(fees)
        qty_value = np.zeros((len(fees), aims.shape[1]))
        nav = cash.copy()
        net = np.zeros((len(fees), len(aims)))
        turnover, borrow, stale = np.zeros_like(net), np.zeros_like(net), np.zeros_like(net, dtype=bool)
        order_units = np.zeros((len(fees), *aims.shape)) if record_order_units else None
        applied_target = np.zeros((len(fees), aims.shape[1]))
        applied_any = np.zeros(len(fees), dtype=bool)
        contribution_index = None if contribution_fee is None else fees_bps.index(contribution_fee)
        contributions = None if contribution_index is None else np.zeros_like(aims)
        pending = None
        for t, days in enumerate(self.days, start=1):
            borrow_usd = -np.minimum(qty_value, 0).sum(axis=1) * (annual_borrow * days / 365)
            cash -= borrow_usd
            open_value = qty_value * self.overnight[t]
            open_nav = cash + open_value.sum(axis=1)
            if np.any(open_nav <= 0):
                raise ValueError("non-positive opening NAV")
            held_stale = np.any((open_value != 0) & ~self.quoted[t], axis=1)
            stale[:, t] = held_stale
            if contributions is not None:
                contributions[t] = (open_value[contribution_index] - qty_value[contribution_index]) / nav[
                    contribution_index
                ]
            # Compute today's quote-filtered target first; stock books trade whenever it differs from
            # the last applied target (retrying both held-stale deferrals and quote-filtered entries
            # without drift-rebalancing while quotes remain unchanged). Crypto allows daily partial fills.
            target = np.where(self.quoted[t], aims[t - 1], 0)
            if long_only is False:
                longs, shorts = target.clip(min=0), -target.clip(max=0)
                matched = min(longs.sum(), shorts.sum())
                target = (
                    longs * (matched / longs.sum()) - shorts * (matched / shorts.sum())
                    if matched > 0
                    else np.zeros_like(target)
                )
            target_pending = (~applied_any) | np.any(applied_target != target[None, :], axis=1)
            should_trade = np.ones(len(fees), dtype=bool) if long_only else (target_pending & ~held_stale)
            if rebalance_mask is not None:
                event = bool(rebalance_mask[t - 1])
                if defer_unquoted:
                    # Keep the whole book unchanged until both held and intended names have an
                    # opening quote. Partial or retroactive fills can turn a neutral book directional.
                    if event:
                        pending = aims[t - 1]
                    available = pending is not None and not (
                        held_stale.any() or np.any((pending != 0) & ~self.quoted[t])
                    )
                    should_trade = np.full(len(fees), available)
                    if available:
                        target, pending = pending, None
                else:
                    if held_stale.any() or (event and np.any((aims[t - 1] != 0) & ~self.quoted[t])):
                        raise ValueError(f"held or targeted asset has no quote at execution row {t}")
                    should_trade = np.full(len(fees), event)
            if np.any(should_trade):
                delta = np.where((should_trade & ~held_stale)[:, None], open_nav[:, None] * target - open_value, 0.0)
                traded = np.abs(delta).sum(axis=1)
                if annual_turnover_limit is not None:
                    # Daily caps imply the 365-day cap without peeking at future NAV or blocking a full year.
                    cap = open_nav * (annual_turnover_limit / 365)
                    delta *= (cap / np.maximum(traded, cap))[:, None]
                if long_only or (long_only is None and np.all(target >= 0) and np.all(open_value >= 0)):
                    # Buying power includes simultaneous sales but must reserve every fee.
                    buys = delta.clip(min=0).sum(axis=1)
                    sells = (-delta.clip(max=0)).sum(axis=1)
                    available = (cash + sells * (1 - fees)) / (1 + fees)
                    scale = available / np.maximum(np.maximum(buys, available), 1e-15)
                    delta = np.where(delta > 0, delta * scale[:, None], delta)
                traded = np.abs(delta).sum(axis=1)
                if order_units is not None:
                    np.divide(delta, self.opens[t], out=order_units[:, t], where=self.quoted[t])
                cash -= delta.sum(axis=1) + fees * traded
                open_value += delta
                turnover[:, t] = traded / open_nav
                executed = should_trade & ~held_stale
                applied_target[executed] = target
                applied_any |= executed

            qty_value = open_value * self.intraday[t]
            if contributions is not None:
                contributions[t] += (qty_value[contribution_index] - open_value[contribution_index]) / nav[
                    contribution_index
                ]
            nav_next = cash + qty_value.sum(axis=1)
            if np.any(~np.isfinite(nav_next) | (nav_next <= 0)):
                raise ValueError("non-positive or invalid closing NAV")
            net[:, t] = nav_next / nav - 1
            borrow[:, t] = borrow_usd / nav
            nav = nav_next
        return PortfolioPath(net, turnover, borrow, stale, gross_contributions=contributions, order_units=order_units)


def performance(returns: np.ndarray, sessions_per_year: int) -> dict[str, float | None]:
    if len(returns) < 2 or not np.isfinite(returns).all() or (returns <= -1).any():
        raise ValueError("invalid return path")
    cumulative = np.cumprod(np.r_[1.0, 1 + returns])
    drawdown = float(np.max(1 - cumulative / np.maximum.accumulate(cumulative)))
    cagr = math.pow(float(cumulative[-1]), sessions_per_year / len(returns)) - 1
    return {
        "cagr": cagr,
        "sharpe": annualized_sharpe(returns, annual_sessions=sessions_per_year),
        "maxDrawdown": drawdown,
        "calmar": cagr / drawdown if drawdown else None,
        "totalReturn": float(cumulative[-1] - 1),
    }


def compound_to_sessions(dates: np.ndarray, returns: np.ndarray, sessions: np.ndarray) -> np.ndarray:
    """Compound every intervening UTC crypto day into the matching equity date, including weekends."""
    indices = np.searchsorted(dates, sessions)
    if (
        len(dates) != len(returns)
        or (np.diff(dates.astype("datetime64[D]")).astype(int) != 1).any()
        or np.any(indices == len(dates))
        or np.any(dates[indices] != sessions)
        or np.any(np.diff(indices) <= 0)
    ):
        raise ValueError("cannot align complete daily returns with the session calendar")
    prev = np.r_[-1, indices[:-1]]
    log_nav = np.r_[0.0, np.cumsum(np.log1p(returns))]
    return np.expm1(log_nav[indices + 1] - log_nav[prev + 1])
