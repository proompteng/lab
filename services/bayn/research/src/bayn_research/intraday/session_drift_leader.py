"""Precommitted Session-Drift Leader (v2) catalyst trend candidate on the shared one-slot replay engine.

Motivated directly by #45 negative evidence on ``drift_compression_breakout.v1`` (931 trades,
+$1,915.62 gross / +1.61 bp RT, -$0.71/day at 1 bp, -$10.19/day at 5 bp):
- Hard 45m max hold amputated multi-hour trend-day drift -> hold to stop, trailing stop, 4R target, or EOD flat.
- Same-day 30m volume fired on routine noise days -> lag-1 20-session same-clock cumulative OR30 RVOL >= 1.75x.
- Low per-trade edge vs 1-5 bp/side costs -> require +60..400 bp OR30 drive, >=+50 bp RS vs tape, 1 trade/session.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from .history import trailing_history_windows
from .one_slot_replay import (
    CompactPanel,
    OneSlotReplayConfig,
    SessionView,
    SignalProposal,
    load_compact_panel,
    run_one_slot_replay,
    verify_one_slot_causality,
)


@dataclass(frozen=True)
class SessionDriftLeaderRules:
    schema_version: str = "bayn.intraday.session-drift-leader.v2"
    opening_window_minutes: int = 30
    rvol_lookback_sessions: int = 20
    rvol_min_prior_sessions: int = 10
    min_or30_rvol: float = 1.75
    min_or30_return_bps: float = 60.0
    max_or30_return_bps: float = 400.0
    entry_start_minutes: int = 30
    entry_end_minutes: int = 120
    min_close_location: float = 0.65
    max_vwap_extension_bps: float = 250.0
    min_bar_dollar_volume_usd: float = 500_000.0
    min_relative_strength_bps: float = 50.0
    min_stop_bps: float = 50.0
    max_stop_bps: float = 180.0
    target_rr: float = 4.0
    rvol_score_cap: float = 5.0

    def canonical_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(payload).hexdigest()


def default_session_drift_config(
    *,
    max_hold_minutes: int | None = 45,
    max_notional_usd: float = 18_000.0,
    max_stop_risk_usd: float = 65.0,
    strict_unpriced_exit: bool = False,
) -> OneSlotReplayConfig:
    """Default replay controls for v2: comparable 45m max hold, 1 trade/session, causal breakeven & trailing stop."""
    return OneSlotReplayConfig(
        max_notional_usd=max_notional_usd,
        max_stop_risk_usd=max_stop_risk_usd,
        max_hold_minutes=max_hold_minutes,
        max_trades_per_session=1,
        max_trades_per_symbol_per_session=1,
        breakeven_r_multiple=1.0,
        trailing_arm_r_multiple=1.5,
        trailing_offset_r_multiple=1.25,
        strict_unpriced_exit=strict_unpriced_exit,
    )


def _causal_session_vwap(vwap: np.ndarray, volume: np.ndarray) -> np.ndarray:
    valid = np.isfinite(vwap) & np.isfinite(volume) & (volume > 0.0)
    pv = np.where(valid, vwap * volume, 0.0).sum(axis=1)
    vv = np.where(valid, volume, 0.0).sum(axis=1)
    out = np.full(vwap.shape[0], np.nan, dtype=np.float64)
    has_vol = vv > 0.0
    out[has_vol] = pv[has_vol] / vv[has_vol]
    return out


def build_or30_volume_baselines(panel: CompactPanel, rules: SessionDriftLeaderRules | None = None) -> np.ndarray:
    """Compute strictly lag-1 trailing median cumulative OR30 volume of shape ``(T, N)``."""
    r = rules if rules is not None else SessionDriftLeaderRules()
    or30_bars = max(1, r.opening_window_minutes // panel.bar_minutes)
    t_len, n_len = len(panel.dates), len(panel.symbols)

    or30_vol = np.full((t_len, n_len), np.nan, dtype=np.float64)
    if or30_bars <= panel.full_bars:
        window = panel.volume[:, :, :or30_bars]
        valid = np.all(np.isfinite(window) & (window > 0.0), axis=2) & panel.eligible_mask
        sums = np.where(valid, np.sum(np.where(np.isfinite(window), window, 0.0), axis=2), np.nan)
        or30_vol = np.where(valid & (sums > 0.0), sums, np.nan)

    baselines = np.full((t_len, n_len), np.nan, dtype=np.float64)
    for n_idx in range(n_len):
        win = trailing_history_windows(
            panel.dates,
            panel.dates,
            window=r.rvol_lookback_sessions,
            lag=1,
            eligible=panel.eligible_mask[:, n_idx],
        )
        prior_vals = or30_vol[win.indices, n_idx]
        valid_mask = win.valid & np.isfinite(prior_vals) & (prior_vals > 0.0)
        for t_idx in range(t_len):
            vals = prior_vals[t_idx, valid_mask[t_idx]]
            if vals.size >= r.rvol_min_prior_sessions:
                baselines[t_idx, n_idx] = float(np.median(vals))
    return baselines


def _market_tape_state(view: SessionView, session_vwap: np.ndarray) -> tuple[float, float] | None:
    b = view.bar_index
    benchmark_indices = [i for i, sym in enumerate(view.symbols) if sym in ("SPY", "QQQ") and view.eligible_mask[i]]
    if benchmark_indices:
        indices = benchmark_indices
        min_required = 1
    else:
        indices = [i for i in range(len(view.symbols)) if view.eligible_mask[i]]
        min_required = 3

    rets: list[float] = []
    vwap_gaps: list[float] = []
    for i in indices:
        opx = float(view.open_px[i])
        cl = float(view.close[i, b])
        vw = float(session_vwap[i])
        vol = float(view.volume[i, b])
        if (
            math.isfinite(opx)
            and opx > 0.0
            and math.isfinite(cl)
            and cl > 0.0
            and math.isfinite(vw)
            and vw > 0.0
            and math.isfinite(vol)
            and vol > 0.0
        ):
            rets.append(cl / opx - 1.0)
            vwap_gaps.append(cl / vw - 1.0)

    if len(rets) < min_required:
        return None
    return (sum(rets) / len(rets), sum(vwap_gaps) / len(vwap_gaps))


def make_session_drift_leader_signal(
    panel: CompactPanel,
    rules: SessionDriftLeaderRules | None = None,
):
    """Build a strictly causal signal callable bound to ``panel``'s lag-1 OR30 volume baselines."""
    r = rules if rules is not None else SessionDriftLeaderRules()
    baselines = build_or30_volume_baselines(panel, r)

    def signal_fn(view: SessionView) -> list[SignalProposal]:
        b = view.bar_index
        bar_min = view.bar_minutes
        or30_bars = max(1, r.opening_window_minutes // bar_min)
        start_bar = max(or30_bars, r.entry_start_minutes // bar_min)
        end_bar = max(start_bar, r.entry_end_minutes // bar_min)
        if b < start_bar or b > end_bar:
            return []

        session_vwap = _causal_session_vwap(view.vwap, view.volume)
        tape = _market_tape_state(view, session_vwap)
        if tape is None:
            return []
        tape_ret, tape_vwap_gap = tape
        if tape_vwap_gap < 0.0:
            return []

        or30_vwap = _causal_session_vwap(view.vwap[:, :or30_bars], view.volume[:, :or30_bars])

        proposals: list[SignalProposal] = []
        for idx in view.tradable_indices:
            base_vol = float(baselines[view.day_index, idx])
            if not (math.isfinite(base_vol) and base_vol > 0.0):
                continue

            opx = float(view.open_px[idx])
            if not (math.isfinite(opx) and opx > 0.0):
                continue

            # Opening 30m catalyst window [0 .. or30_bars - 1]
            or_h = view.high[idx, :or30_bars]
            or_l = view.low[idx, :or30_bars]
            or_c = view.close[idx, or30_bars - 1]
            or_v = view.volume[idx, :or30_bars]
            if not (
                np.all(np.isfinite(or_h))
                and np.all(np.isfinite(or_l))
                and np.all(np.isfinite(or_v))
                and np.all(or_v > 0.0)
                and math.isfinite(float(or_c))
            ):
                continue

            or30_volume = float(or_v.sum())
            or30_rvol = or30_volume / base_vol
            if or30_rvol < r.min_or30_rvol:
                continue

            or30_high = float(or_h.max())
            or30_low = float(or_l.min())
            or30_mid = 0.5 * (or30_high + or30_low)
            or30_close = float(or_c)
            or30_ret_bps = (or30_close / opx - 1.0) * 10_000.0
            or30_vw = float(or30_vwap[idx])
            if not (
                r.min_or30_return_bps <= or30_ret_bps <= r.max_or30_return_bps
                and math.isfinite(or30_vw)
                and or30_close > or30_vw
            ):
                continue

            # Pullback hold since OR30 close
            post_lows = view.low[idx, or30_bars : b + 1]
            if not np.all(np.isfinite(post_lows)) or float(post_lows.min()) < or30_mid:
                continue

            # Decision bar b validity & fresh session high breakout
            bo = float(view.open[idx, b])
            bh = float(view.high[idx, b])
            bl = float(view.low[idx, b])
            bc = float(view.close[idx, b])
            bvol = float(view.volume[idx, b])
            if not all(math.isfinite(x) and x > 0.0 for x in (bo, bh, bl, bc, bvol)):
                continue
            bar_range = bh - bl
            if bar_range <= 0.0:
                continue
            dollar_vol = bc * bvol
            if dollar_vol < r.min_bar_dollar_volume_usd:
                continue

            prior_highs = view.high[idx, :b]
            if not np.any(np.isfinite(prior_highs)):
                continue
            if bc <= float(np.nanmax(prior_highs)):
                continue

            curr_vwap = float(session_vwap[idx])
            if not (math.isfinite(curr_vwap) and curr_vwap > 0.0) or bc <= curr_vwap:
                continue

            vwap_ext_bps = (bc / curr_vwap - 1.0) * 10_000.0
            if vwap_ext_bps > r.max_vwap_extension_bps:
                continue
            if ((bc - bl) / bar_range) < r.min_close_location:
                continue

            stock_ret = bc / opx - 1.0
            rs_bps = (stock_ret - tape_ret) * 10_000.0
            if rs_bps < r.min_relative_strength_bps:
                continue

            raw_stop_dist = bc - or30_low
            min_stop = bc * (r.min_stop_bps / 10_000.0)
            max_stop = bc * (r.max_stop_bps / 10_000.0)
            stop_dist = min(max(raw_stop_dist, min_stop), max_stop)
            stop_price = bc - stop_dist
            target_price = bc + r.target_rr * stop_dist
            if stop_price > 0.0 and stop_price < bc < target_price:
                score = min(or30_rvol, r.rvol_score_cap) * rs_bps
                proposals.append(
                    SignalProposal(
                        symbol_index=idx,
                        side=1,
                        stop_price=stop_price,
                        target_price=target_price,
                        score=score,
                        tie_breaker=or30_rvol,
                        dollar_volume=dollar_vol,
                        tag=f"sdl_v2:or30_rvol={or30_rvol:.2f}:rs={rs_bps:.1f}",
                    )
                )

        return proposals

    return signal_fn


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path, help="compact .npz panel path (e.g. DEV core-5m-2019-2022)")
    parser.add_argument("--sha256", required=True, help="pinned lowercase 64-hex catalog dataset SHA-256 digest")
    parser.add_argument("--bar-minutes", type=int, help="override inferred bar duration in minutes")
    parser.add_argument("--max-notional-usd", type=float, default=18_000.0, help="per-trade notional cap in USD")
    parser.add_argument("--max-stop-risk-usd", type=float, default=65.0, help="per-trade planned stop risk cap in USD")
    parser.add_argument(
        "--eod-diagnostic",
        action="store_true",
        help="diagnostic only: disable the comparable 45m max hold and flatten at EOD",
    )
    parser.add_argument("--include-trades", action="store_true", help="include per-trade audit records in JSON output")
    parser.add_argument("--verify-causality", action="store_true", help="run future-perturbation causality audit")
    parser.add_argument(
        "--strict-unpriced-exit",
        action="store_true",
        help="raise on missing flatten bar instead of recording UNPRICED_MISSING_EXIT",
    )
    args = parser.parse_args(argv)

    rules = SessionDriftLeaderRules()
    max_hold_minutes = None if args.eod_diagnostic else 45
    config = default_session_drift_config(
        max_hold_minutes=max_hold_minutes,
        max_notional_usd=args.max_notional_usd,
        max_stop_risk_usd=args.max_stop_risk_usd,
        strict_unpriced_exit=args.strict_unpriced_exit,
    )
    panel = load_compact_panel(
        args.dataset,
        args.sha256,
        bar_minutes=args.bar_minutes,
    )
    signal_fn = make_session_drift_leader_signal(panel, rules)
    report = run_one_slot_replay(
        panel,
        signal_fn,
        config,
        strategy_name=rules.schema_version,
        rules_hash=rules.canonical_hash(),
        include_trades=args.include_trades,
    )
    report["hold_mode"] = "EOD_DIAGNOSTIC_ONLY" if args.eod_diagnostic else "PAPER_COMPARABLE_45M"
    report["rules"] = asdict(rules)
    if args.verify_causality:
        report["causality_check"] = verify_one_slot_causality(
            panel,
            config=config,
            signal_factory=lambda p: make_session_drift_leader_signal(p, rules),
        )
    print(json.dumps(report, allow_nan=False, sort_keys=True))


if __name__ == "__main__":
    main()
