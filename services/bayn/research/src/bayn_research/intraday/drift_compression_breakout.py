"""Precommitted Drift-Compression Breakout continuation candidate on the shared one-slot replay engine.

Addresses documented failures in W7-2, W8-2, W8-3, W9-1, and DEV core-5m-2019-2022 diagnostics:
- Exhaustion spikes & wick reversals -> close-location filter (>=0.70) + RVOL climax cap (<=6.0)
- Excessive turnover & 1-5bp cost bleed -> >=30m warmup, 15m volatility compression base, 2.5R targets
- Short-sleeve drag -> LONG-only primary (opt-in ``--allow-shorts`` control for ablation)
- Headwind chasing -> market tape (SPY/QQQ or eligible cross-section) tailwind + >=20bp relative strength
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

from .one_slot_replay import (
    OneSlotReplayConfig,
    SessionView,
    SignalProposal,
    load_compact_panel,
    run_one_slot_replay,
    verify_one_slot_causality,
)


@dataclass(frozen=True)
class DriftCompressionBreakoutRules:
    schema_version: str = "bayn.intraday.drift-compression-breakout.v1"
    allow_shorts: bool = False
    opening_range_minutes: int = 15
    min_opening_range_width_bps: float = 25.0
    max_opening_range_width_bps: float = 250.0
    min_elapsed_minutes: int = 30
    base_window_minutes: int = 15
    max_compression_ratio: float = 0.70
    max_pre_break_extension_ratio: float = 0.50
    min_close_location: float = 0.70
    min_breakout_progress: float = 0.05
    max_breakout_progress: float = 1.00
    max_vwap_extension_bps: float = 150.0
    rvol_window_minutes: int = 30
    min_rvol: float = 1.50
    max_rvol: float = 6.00
    rvol_score_cap: float = 4.00
    min_bar_dollar_volume_usd: float = 500_000.0
    min_relative_strength_bps: float = 20.0
    min_stop_bps: float = 30.0
    max_stop_bps: float = 120.0
    target_rr: float = 2.5

    def canonical_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(payload).hexdigest()


def _causal_session_vwap(vwap: np.ndarray, volume: np.ndarray) -> np.ndarray:
    """Cumulative volume-weighted average price over the provided causal slice ``(N, b + 1)``."""
    valid = np.isfinite(vwap) & np.isfinite(volume) & (volume > 0.0)
    pv = np.where(valid, vwap * volume, 0.0).sum(axis=1)
    vv = np.where(valid, volume, 0.0).sum(axis=1)
    out = np.full(vwap.shape[0], np.nan, dtype=np.float64)
    has_vol = vv > 0.0
    out[has_vol] = pv[has_vol] / vv[has_vol]
    return out


def _market_tape_state(
    view: SessionView,
    session_vwap: np.ndarray,
) -> tuple[float, float] | None:
    """Return ``(tape_return_from_open, tape_vwap_gap)`` using SPY/QQQ if present else eligible cross-section."""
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


def make_drift_compression_signal(rules: DriftCompressionBreakoutRules | None = None):
    """Build a strictly causal signal function implementing ``rules``."""
    r = rules if rules is not None else DriftCompressionBreakoutRules()

    def signal_fn(view: SessionView) -> list[SignalProposal]:
        b = view.bar_index
        bar_min = view.bar_minutes
        or_bars = max(1, r.opening_range_minutes // bar_min)
        min_bar = max(or_bars, r.min_elapsed_minutes // bar_min)
        base_bars = max(2, r.base_window_minutes // bar_min)
        rvol_bars = max(2, r.rvol_window_minutes // bar_min)
        min_rvol_valid = max(3, rvol_bars // 2)

        if b < min_bar or b < base_bars or b < or_bars:
            return []

        session_vwap = _causal_session_vwap(view.vwap, view.volume)
        tape = _market_tape_state(view, session_vwap)
        if tape is None:
            return []
        tape_ret, tape_vwap_gap = tape

        proposals: list[SignalProposal] = []
        for idx in view.tradable_indices:
            opx = float(view.open_px[idx])
            if not (math.isfinite(opx) and opx > 0.0):
                continue

            # Breakout bar validity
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

            # Opening range [0 .. or_bars - 1]
            or_h_slice = view.high[idx, :or_bars]
            or_l_slice = view.low[idx, :or_bars]
            or_v_slice = view.volume[idx, :or_bars]
            if not (
                np.all(np.isfinite(or_h_slice))
                and np.all(np.isfinite(or_l_slice))
                and np.all(np.isfinite(or_v_slice))
                and np.all(or_v_slice > 0.0)
            ):
                continue
            or_high = float(or_h_slice.max())
            or_low = float(or_l_slice.min())
            or_width = or_high - or_low
            or_mid = 0.5 * (or_high + or_low)
            if or_width <= 0.0 or or_mid <= 0.0:
                continue
            or_width_bps = (or_width / or_mid) * 10_000.0
            if not (r.min_opening_range_width_bps <= or_width_bps <= r.max_opening_range_width_bps):
                continue

            # Pre-break constructive base [b - base_bars .. b - 1]
            base_start = b - base_bars
            base_h = view.high[idx, base_start:b]
            base_l = view.low[idx, base_start:b]
            base_c = view.close[idx, base_start:b]
            base_v = view.volume[idx, base_start:b]
            if not (
                np.all(np.isfinite(base_h))
                and np.all(np.isfinite(base_l))
                and np.all(np.isfinite(base_c))
                and np.all(np.isfinite(base_v))
                and np.all(base_v > 0.0)
            ):
                continue
            compression_ratio = float(np.mean(base_h - base_l)) / or_width
            if compression_ratio > r.max_compression_ratio:
                continue

            # Causal VWAP at b-1 (strictly prior to breakout bar) and at b
            prev_vwap_arr = _causal_session_vwap(view.vwap[idx : idx + 1, :b], view.volume[idx : idx + 1, :b])
            prev_vwap = float(prev_vwap_arr[0])
            curr_vwap = float(session_vwap[idx])
            if not (math.isfinite(prev_vwap) and prev_vwap > 0.0 and math.isfinite(curr_vwap) and curr_vwap > 0.0):
                continue

            # Strictly earlier RVOL baseline: [max(0, b - rvol_bars) .. b - 1]
            rvol_start = max(0, b - rvol_bars)
            earlier_v = view.volume[idx, rvol_start:b]
            valid_v = earlier_v[np.isfinite(earlier_v) & (earlier_v > 0.0)]
            if valid_v.size < min_rvol_valid:
                continue
            baseline_vol = float(np.median(valid_v))
            if baseline_vol <= 0.0:
                continue
            rvol = bvol / baseline_vol
            if not (r.min_rvol <= rvol <= r.max_rvol):
                continue

            stock_ret = bc / opx - 1.0
            rs_bps = (stock_ret - tape_ret) * 10_000.0
            prev_close = float(base_c[-1])

            # Check LONG candidate
            is_long = (
                tape_ret > 0.0
                and tape_vwap_gap > 0.0
                and rs_bps >= r.min_relative_strength_bps
                and float(base_h.max()) <= or_high + r.max_pre_break_extension_ratio * or_width
                and float(base_c.min()) >= or_mid
                and prev_close >= prev_vwap
                and bc > or_high
                and bc > curr_vwap
                and ((bc - bl) / bar_range) >= r.min_close_location
            )
            if is_long:
                progress = (bc - or_high) / or_width
                vwap_ext_bps = (bc / curr_vwap - 1.0) * 10_000.0
                if (
                    r.min_breakout_progress <= progress <= r.max_breakout_progress
                    and vwap_ext_bps <= r.max_vwap_extension_bps
                ):
                    raw_stop_dist = bc - float(base_l.min())
                    min_stop = bc * (r.min_stop_bps / 10_000.0)
                    max_stop = bc * (r.max_stop_bps / 10_000.0)
                    stop_dist = min(max(raw_stop_dist, min_stop), max_stop)
                    stop_price = bc - stop_dist
                    target_price = bc + r.target_rr * stop_dist
                    if stop_price > 0.0 and stop_price < bc < target_price:
                        score = min(rvol, r.rvol_score_cap) * (1.0 + rs_bps / 100.0) / (0.25 + compression_ratio)
                        proposals.append(
                            SignalProposal(
                                symbol_index=idx,
                                side=1,
                                stop_price=stop_price,
                                target_price=target_price,
                                score=score,
                                tie_breaker=rs_bps,
                                dollar_volume=dollar_vol,
                                tag=f"dcb_long:comp={compression_ratio:.2f}:rvol={rvol:.2f}:rs={rs_bps:.1f}",
                            )
                        )
                continue

            if not r.allow_shorts:
                continue

            # Optional symmetric SHORT ablation control
            short_rs_bps = -rs_bps
            is_short = (
                tape_ret < 0.0
                and tape_vwap_gap < 0.0
                and short_rs_bps >= r.min_relative_strength_bps
                and float(base_l.min()) >= or_low - r.max_pre_break_extension_ratio * or_width
                and float(base_c.max()) <= or_mid
                and prev_close <= prev_vwap
                and bc < or_low
                and bc < curr_vwap
                and ((bh - bc) / bar_range) >= r.min_close_location
            )
            if is_short:
                progress = (or_low - bc) / or_width
                vwap_ext_bps = (1.0 - bc / curr_vwap) * 10_000.0
                if (
                    r.min_breakout_progress <= progress <= r.max_breakout_progress
                    and vwap_ext_bps <= r.max_vwap_extension_bps
                ):
                    raw_stop_dist = float(base_h.max()) - bc
                    min_stop = bc * (r.min_stop_bps / 10_000.0)
                    max_stop = bc * (r.max_stop_bps / 10_000.0)
                    stop_dist = min(max(raw_stop_dist, min_stop), max_stop)
                    stop_price = bc + stop_dist
                    target_price = bc - r.target_rr * stop_dist
                    if target_price > 0.0 and target_price < bc < stop_price:
                        score = min(rvol, r.rvol_score_cap) * (1.0 + short_rs_bps / 100.0) / (0.25 + compression_ratio)
                        proposals.append(
                            SignalProposal(
                                symbol_index=idx,
                                side=-1,
                                stop_price=stop_price,
                                target_price=target_price,
                                score=score,
                                tie_breaker=short_rs_bps,
                                dollar_volume=dollar_vol,
                                tag=f"dcb_short:comp={compression_ratio:.2f}:rvol={rvol:.2f}:rs={short_rs_bps:.1f}",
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
    parser.add_argument("--allow-shorts", action="store_true", help="enable symmetric short ablation control")
    parser.add_argument("--include-trades", action="store_true", help="include per-trade audit records in JSON output")
    parser.add_argument("--verify-causality", action="store_true", help="run future-perturbation causality audit")
    parser.add_argument(
        "--strict-unpriced-exit",
        action="store_true",
        help="raise on missing flatten bar instead of recording UNPRICED_MISSING_EXIT",
    )
    args = parser.parse_args(argv)

    rules = DriftCompressionBreakoutRules(allow_shorts=args.allow_shorts)
    config = OneSlotReplayConfig(
        max_notional_usd=args.max_notional_usd,
        max_stop_risk_usd=args.max_stop_risk_usd,
        strict_unpriced_exit=args.strict_unpriced_exit,
    )
    panel = load_compact_panel(
        args.dataset,
        args.sha256,
        bar_minutes=args.bar_minutes,
    )
    signal_fn = make_drift_compression_signal(rules)
    report = run_one_slot_replay(
        panel,
        signal_fn,
        config,
        strategy_name=rules.schema_version,
        rules_hash=rules.canonical_hash(),
        include_trades=args.include_trades,
    )
    report["rules"] = asdict(rules)
    if args.verify_causality:
        report["causality_check"] = verify_one_slot_causality(panel, signal_fn, config)
    print(json.dumps(report, allow_nan=False, sort_keys=True))


if __name__ == "__main__":
    main()
