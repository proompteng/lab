"""Pure-stdlib exact-integer microdollar mirror of `services/bayn/src/jev/paired-twap-policy.ts`.

Produces bit-for-bit identical canonical JSON SHA-256 `policy_hash` and `receipt_hash`
values for the dual-phase paired-TWAP intraday strategy (`bayn.jev-paired-twap-policy.v1`).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import statistics
from collections import defaultdict
from dataclasses import dataclass
from functools import cmp_to_key
from pathlib import Path
from typing import Any

MICROS = 1_000_000
BPS = 10_000
CENT_MICROS = 10_000
SEC_SELL_NUMERATOR = 206
SEC_SELL_DENOMINATOR = 10_000_000 * CENT_MICROS
TAF_SELL_PER_SHARE_MICROS = 195
TAF_MAX_PER_ORDER_MICROS = 9_790_000
CAT_PER_SHARE_MICROS = 3
FEE_SCHEDULE_MIN_DATE = "2026-07-01"
FEE_SCHEDULE_MAX_DATE_EXCLUSIVE = "2029-01-01"
Q4_2026_START = "2026-10-01"
Q4_2026_END_EXCLUSIVE = "2027-01-01"

CLUSTER_BY_SYMBOL: dict[str, str] = {
    "AMD": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "CRDO": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "LITE": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "NVDA": "SEMICONDUCTORS",
    "SMH": "SEMICONDUCTORS",
    "SNDK": "SEMICONDUCTORS",
    "WDC": "SEMICONDUCTORS",
    "AAPL": "MEGACAP_TECH",
    "AMZN": "MEGACAP_TECH",
    "GOOGL": "MEGACAP_TECH",
    "META": "MEGACAP_TECH",
    "MSFT": "MEGACAP_TECH",
    "NFLX": "MEGACAP_TECH",
    "TSLA": "MEGACAP_TECH",
    "IWM": "BROAD_INDEX",
    "QQQ": "BROAD_INDEX",
    "SPY": "BROAD_INDEX",
}


def ceil_div(numerator: int, denominator: int) -> int:
    if numerator <= 0:
        return 0
    return (numerator + denominator - 1) // denominator


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def canonical_hash_v1(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def apply_adverse_slippage(price_micros: int, action: str, slip_bps: int) -> int:
    if slip_bps == 0:
        return price_micros
    if action == "BUY":
        return ceil_div(price_micros * (BPS + slip_bps), BPS)
    return (price_micros * (BPS - slip_bps)) // BPS


def calculate_paired_twap_fees_micros(
    *,
    date: str,
    sell_notional_micros: int,
    sell_order_shares: list[int],
    total_shares: int,
) -> dict[str, int]:
    if date < FEE_SCHEDULE_MIN_DATE or date >= FEE_SCHEDULE_MAX_DATE_EXCLUSIVE:
        raise ValueError(
            f"Unsupported equity fee schedule date {date}; "
            f"supported range is [{FEE_SCHEDULE_MIN_DATE}, {FEE_SCHEDULE_MAX_DATE_EXCLUSIVE})"
        )
    sec_micros = ceil_div(sell_notional_micros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR) * CENT_MICROS
    is_zero_taf_q4 = Q4_2026_START <= date < Q4_2026_END_EXCLUSIVE
    if is_zero_taf_q4:
        taf_micros = 0
    else:
        taf_raw = sum(min(sh * TAF_SELL_PER_SHARE_MICROS, TAF_MAX_PER_ORDER_MICROS) for sh in sell_order_shares)
        taf_micros = ceil_div(taf_raw, CENT_MICROS) * CENT_MICROS
    cat_micros = ceil_div(total_shares * CAT_PER_SHARE_MICROS, CENT_MICROS) * CENT_MICROS
    return {
        "secMicros": sec_micros,
        "tafMicros": taf_micros,
        "catMicros": cat_micros,
        "totalMicros": sec_micros + taf_micros + cat_micros,
    }


@dataclass(frozen=True)
class PairedTwapSleevePolicy:
    enabled: bool
    direction: str  # "CONTINUATION" | "REVERSION"
    signal_minute: int
    entry_start_minute: int
    exit_end_minute: int
    skip_half_day: bool

    def to_wire(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "direction": self.direction,
            "signalMinute": self.signal_minute,
            "entryStartMinute": self.entry_start_minute,
            "exitEndMinute": self.exit_end_minute,
            "skipHalfDay": self.skip_half_day,
        }


@dataclass(frozen=True)
class JevPairedTwapPolicy:
    max_gross_weight_bps: int = 18_000
    max_per_position_weight_bps: int = 8_000
    max_absolute_gross_micros: int = 180_000_000_000
    max_absolute_single_micros: int = 117_000_000_000
    pairs_per_side: int = 2
    max_same_direction_per_cluster: int = 2
    slice_count: int = 3
    prior_5m_vol_cap_bps: int = 1_000
    slippage_bps_per_side: int = 2
    stop_slippage_bps: int = 5
    pair_stop_bps: int = 250
    catastrophic_leg_stop_bps: int = 500
    session_drawdown_halt_bps: int = 300
    morning_sleeve: PairedTwapSleevePolicy = PairedTwapSleevePolicy(
        enabled=True,
        direction="CONTINUATION",
        signal_minute=11,
        entry_start_minute=12,
        exit_end_minute=120,
        skip_half_day=False,
    )
    afternoon_sleeve: PairedTwapSleevePolicy = PairedTwapSleevePolicy(
        enabled=True,
        direction="REVERSION",
        signal_minute=334,
        entry_start_minute=335,
        exit_end_minute=385,
        skip_half_day=True,
    )
    schema_version: str = "bayn.jev-paired-twap-policy.v1"

    def to_wire(self) -> dict[str, Any]:
        return {
            "schemaVersion": self.schema_version,
            "maxGrossWeightBps": self.max_gross_weight_bps,
            "maxPerPositionWeightBps": self.max_per_position_weight_bps,
            "maxAbsoluteGrossMicros": str(self.max_absolute_gross_micros),
            "maxAbsoluteSingleMicros": str(self.max_absolute_single_micros),
            "pairsPerSide": self.pairs_per_side,
            "maxSameDirectionPerCluster": self.max_same_direction_per_cluster,
            "sliceCount": self.slice_count,
            "prior5mVolCapBps": self.prior_5m_vol_cap_bps,
            "slippageBpsPerSide": self.slippage_bps_per_side,
            "stopSlippageBps": self.stop_slippage_bps,
            "pairStopBps": self.pair_stop_bps,
            "catastrophicLegStopBps": self.catastrophic_leg_stop_bps,
            "sessionDrawdownHaltBps": self.session_drawdown_halt_bps,
            "morningSleeve": self.morning_sleeve.to_wire(),
            "afternoonSleeve": self.afternoon_sleeve.to_wire(),
        }


V53_PAIRED_TWAP_POLICY = JevPairedTwapPolicy()
CASH_COLLATERAL_PAIRED_TWAP_POLICY = JevPairedTwapPolicy(max_gross_weight_bps=13_333)


def paired_twap_policy_hash(policy: JevPairedTwapPolicy = V53_PAIRED_TWAP_POLICY) -> str:
    return canonical_hash_v1(policy.to_wire())


def _sort_scored(items: list[tuple[int, int, str]], descending: bool) -> list[tuple[int, int, str]]:
    def cmp(a: tuple[int, int, str], b: tuple[int, int, str]) -> int:
        lhs = a[0] * b[1]
        rhs = b[0] * a[1]
        if lhs != rhs:
            if descending:
                return -1 if lhs > rhs else 1
            return -1 if lhs < rhs else 1
        return -1 if a[2] < b[2] else (1 if a[2] > b[2] else 0)

    return sorted(items, key=cmp_to_key(cmp))


def _pick_with_cluster_cap(
    pool: list[tuple[int, int, str]],
    forbidden: set[str],
    count: int,
    max_same_direction_per_cluster: int,
) -> list[str]:
    out: list[str] = []
    cluster_counts: dict[str, int] = defaultdict(int)
    for _, _, sym in pool:
        if sym in forbidden:
            continue
        cluster = CLUSTER_BY_SYMBOL.get(sym, "OTHER")
        if cluster_counts[cluster] >= max_same_direction_per_cluster:
            continue
        out.append(sym)
        cluster_counts[cluster] += 1
        if len(out) == count:
            break
    return out


def simulate_paired_twap_session(
    *,
    date: str,
    opening_equity_micros: int,
    session_length_minutes: int,
    symbols: list[str],
    prior_close_by_symbol_micros: dict[str, int],
    trigger_bars_by_symbol: dict[str, dict[int, tuple[int, int, int, int, int]]],
    execution_bars_by_symbol: dict[str, dict[int, tuple[int, int, int, int, int]]],
    policy: JevPairedTwapPolicy = V53_PAIRED_TWAP_POLICY,
    extra_delay_minutes: int = 0,
    intrabar_pair_stress: bool = False,
) -> dict[str, Any]:
    """Simulate a single equity session identically to `simulatePairedTwapSession` in TypeScript.

    Each bar tuple is `(open_micros, high_micros, low_micros, close_micros, volume)`.
    """
    if date < FEE_SCHEDULE_MIN_DATE or date >= FEE_SCHEDULE_MAX_DATE_EXCLUSIVE:
        raise ValueError(
            f"Unsupported equity fee schedule date {date}; "
            f"supported range is [{FEE_SCHEDULE_MIN_DATE}, {FEE_SCHEDULE_MAX_DATE_EXCLUSIVE})"
        )
    if opening_equity_micros <= 0:
        raise ValueError("opening_equity_micros must be positive")
    if session_length_minutes <= 0:
        raise ValueError("session_length_minutes must be positive")
    if extra_delay_minutes < 0:
        raise ValueError("extra_delay_minutes must be non-negative")

    policy_hash = paired_twap_policy_hash(policy)
    sorted_symbols = sorted(set(symbols))

    realized_gross_micros = 0
    peak_eq_micros = opening_equity_micros
    halted = False
    sell_notional_micros = 0
    sell_order_shares: list[int] = []
    total_shares = 0
    max_gross_micros = 0
    max_net_micros = 0
    max_sym_micros = 0
    pair_stops = 0
    leg_stops = 0
    halts = 0
    trades: list[dict[str, Any]] = []

    sleeves = [
        ("MORNING_GAP_CONTINUATION", policy.morning_sleeve),
        ("FINAL_HOUR_REVERSION", policy.afternoon_sleeve),
    ]

    for sleeve_name, cfg in sleeves:
        if not cfg.enabled or halted:
            continue
        if cfg.skip_half_day and session_length_minutes < 390:
            continue
        if not prior_close_by_symbol_micros:
            continue

        em0 = cfg.entry_start_minute + extra_delay_minutes
        eff_xm = min(cfg.exit_end_minute, session_length_minutes - 5)
        if em0 + policy.slice_count - 1 >= eff_xm:
            continue

        scored: list[tuple[int, int, str]] = []
        for sym in sorted_symbols:
            pc = prior_close_by_symbol_micros.get(sym)
            sig_bar = trigger_bars_by_symbol.get(sym, {}).get(cfg.signal_minute)
            if pc is None or pc <= 0 or sig_bar is None:
                continue
            exec_map = execution_bars_by_symbol.get(sym, {})
            pv_sum = 0
            pv_cnt = 0
            for m in range(max(0, cfg.signal_minute - 4), cfg.signal_minute + 1):
                bar = exec_map.get(m)
                if bar is not None:
                    pv_sum += bar[4]
                    pv_cnt += 1
            if pv_cnt == 0 or pv_sum <= 0:
                continue
            scored.append((sig_bar[3] - pc, pc, sym))

        if len(scored) < 2 * policy.pairs_per_side:
            continue

        continuation = cfg.direction == "CONTINUATION"
        long_pool = _sort_scored(scored, descending=continuation)
        short_pool = _sort_scored(scored, descending=not continuation)
        longs = _pick_with_cluster_cap(long_pool, set(), policy.pairs_per_side, policy.max_same_direction_per_cluster)
        shorts = _pick_with_cluster_cap(
            short_pool,
            set(longs),
            policy.pairs_per_side,
            policy.max_same_direction_per_cluster,
        )
        n_pairs = min(len(longs), len(shorts))
        if n_pairs == 0:
            continue

        base_eq_micros = min(opening_equity_micros, opening_equity_micros + realized_gross_micros)
        if base_eq_micros <= 0:
            continue
        gross_cap_micros = min(
            policy.max_absolute_gross_micros,
            (base_eq_micros * policy.max_gross_weight_bps) // BPS,
        )
        sym_cap_micros = min(
            policy.max_absolute_single_micros,
            (base_eq_micros * policy.max_per_position_weight_bps) // BPS,
        )
        leg_target_micros = min(sym_cap_micros, gross_cap_micros // (2 * n_pairs))
        slice_target_micros = leg_target_micros // policy.slice_count

        pairs: list[dict[str, Any]] = [
            {
                "sleeve": sleeve_name,
                "pairIndex": pair_idx,
                "longSymbol": longs[pair_idx],
                "shortSymbol": shorts[pair_idx],
                "entryMinute": None,
                "totalLongShares": 0,
                "totalShortShares": 0,
                "totalLongCostMicros": 0,
                "totalShortProceedsMicros": 0,
                "remLongShares": 0,
                "remShortShares": 0,
                "remLongCostMicros": 0,
                "remShortProceedsMicros": 0,
                "cumLongExitProceedsMicros": 0,
                "cumShortExitCostMicros": 0,
                "cumLongExitShares": 0,
                "cumShortExitShares": 0,
                "entrySlices": 0,
                "stopped": False,
                "pendingExit": None,
                "lastExitReason": "TWAP_EXIT",
                "done": False,
            }
            for pair_idx in range(n_pairs)
        ]

        def emit_pair_trades(p: dict[str, Any], exit_minute: int) -> None:
            entry_minute = exit_minute if p["entryMinute"] is None else p["entryMinute"]
            entry_l = ceil_div(p["totalLongCostMicros"], p["totalLongShares"])
            entry_s = p["totalShortProceedsMicros"] // p["totalShortShares"]
            exit_l = p["cumLongExitProceedsMicros"] // p["cumLongExitShares"]
            exit_s = ceil_div(p["cumShortExitCostMicros"], p["cumShortExitShares"])
            pnl_l = p["cumLongExitProceedsMicros"] - p["totalLongCostMicros"]
            pnl_s = p["totalShortProceedsMicros"] - p["cumShortExitCostMicros"]
            trades.append(
                {
                    "sleeve": p["sleeve"],
                    "pairIndex": p["pairIndex"],
                    "symbol": p["longSymbol"],
                    "side": "LONG",
                    "entryMinute": entry_minute,
                    "exitMinute": exit_minute,
                    "shares": str(p["totalLongShares"]),
                    "entryPriceMicros": str(entry_l),
                    "exitPriceMicros": str(exit_l),
                    "exitReason": p["lastExitReason"],
                    "grossPnlMicros": str(pnl_l),
                    "sliceCount": p["entrySlices"],
                }
            )
            trades.append(
                {
                    "sleeve": p["sleeve"],
                    "pairIndex": p["pairIndex"],
                    "symbol": p["shortSymbol"],
                    "side": "SHORT",
                    "entryMinute": entry_minute,
                    "exitMinute": exit_minute,
                    "shares": str(p["totalShortShares"]),
                    "entryPriceMicros": str(entry_s),
                    "exitPriceMicros": str(exit_s),
                    "exitReason": p["lastExitReason"],
                    "grossPnlMicros": str(pnl_s),
                    "sliceCount": p["entrySlices"],
                }
            )
            p["done"] = True

        def execute_pair_exit_slice(
            p: dict[str, Any],
            ex_l: int,
            ex_s: int,
            xp_l: int,
            xp_s: int,
            minute: int,
            reason: str,
        ) -> None:
            nonlocal realized_gross_micros, sell_notional_micros, total_shares
            basis_l = (
                0
                if ex_l == 0
                else (
                    p["remLongCostMicros"]
                    if ex_l == p["remLongShares"]
                    else (p["remLongCostMicros"] * ex_l) // p["remLongShares"]
                )
            )
            basis_s = (
                0
                if ex_s == 0
                else (
                    p["remShortProceedsMicros"]
                    if ex_s == p["remShortShares"]
                    else (p["remShortProceedsMicros"] * ex_s) // p["remShortShares"]
                )
            )
            proceeds_l = ex_l * xp_l
            cost_s = ex_s * xp_s
            realized_gross_micros += proceeds_l - basis_l + (basis_s - cost_s)
            sell_notional_micros += proceeds_l + basis_s
            if ex_l > 0:
                sell_order_shares.append(ex_l)
            total_shares += ex_l + ex_s

            p["remLongShares"] -= ex_l
            p["remLongCostMicros"] -= basis_l
            p["remShortShares"] -= ex_s
            p["remShortProceedsMicros"] -= basis_s
            p["cumLongExitProceedsMicros"] += proceeds_l
            p["cumShortExitCostMicros"] += cost_s
            p["cumLongExitShares"] += ex_l
            p["cumShortExitShares"] += ex_s
            p["lastExitReason"] = reason

            if p["remLongShares"] == 0 and p["remShortShares"] == 0:
                p["pendingExit"] = None
                emit_pair_trades(p, minute)

        def record_active_exposure(active_list: list[dict[str, Any]]) -> None:
            nonlocal max_gross_micros, max_net_micros
            active_gross = sum(
                p["remLongCostMicros"] + p["remShortProceedsMicros"]
                for p in active_list
                if not p["done"] and (p["remLongShares"] > 0 or p["remShortShares"] > 0)
            )
            active_net_abs = abs(
                sum(
                    p["remLongCostMicros"] - p["remShortProceedsMicros"]
                    for p in active_list
                    if not p["done"] and (p["remLongShares"] > 0 or p["remShortShares"] > 0)
                )
            )
            max_gross_micros = max(max_gross_micros, active_gross)
            max_net_micros = max(max_net_micros, active_net_abs)

        exit_start = eff_xm - policy.slice_count + 1
        entry_end_exclusive = em0 + policy.slice_count

        # Single strictly chronological minute loop covering entry slicing, holding, exit slicing,
        # and any queued post-eff_xm stop liquidation through session close.
        for m in range(em0, session_length_minutes):
            if m >= entry_end_exclusive and all(
                p["done"] or (p["remLongShares"] == 0 and p["remShortShares"] == 0) for p in pairs
            ):
                break

            # 1. Execute queued stop/halt exits from minute m-1 at bar m open.
            for p in pairs:
                if p["done"] or p["pendingExit"] is None or (p["remLongShares"] <= 0 and p["remShortShares"] <= 0):
                    continue
                bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m) if p["remLongShares"] > 0 else None
                bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m) if p["remShortShares"] > 0 else None
                if (p["remLongShares"] > 0 and bl is None) or (p["remShortShares"] > 0 and bs is None):
                    continue
                xp_l = apply_adverse_slippage(bl[0], "SELL", policy.stop_slippage_bps) if bl is not None else 0
                xp_s = apply_adverse_slippage(bs[0], "BUY", policy.stop_slippage_bps) if bs is not None else 0
                execute_pair_exit_slice(p, p["remLongShares"], p["remShortShares"], xp_l, xp_s, m, p["pendingExit"])
            record_active_exposure(pairs)

            # 2. Entry slicing during [em0, em0 + slice_count) while session is active.
            if not halted and em0 <= m < entry_end_exclusive:
                for p in pairs:
                    if p["done"] or p["stopped"]:
                        continue
                    l_map = execution_bars_by_symbol.get(p["longSymbol"], {})
                    s_map = execution_bars_by_symbol.get(p["shortSymbol"], {})
                    bl = l_map.get(m)
                    bs = s_map.get(m)
                    if bl is None or bs is None:
                        continue
                    ep_l = apply_adverse_slippage(bl[0], "BUY", policy.slippage_bps_per_side)
                    ep_s = apply_adverse_slippage(bs[0], "SELL", policy.slippage_bps_per_side)
                    if ep_l <= 0 or ep_s <= 0:
                        continue
                    pv_sum_l = 0
                    pv_cnt_l = 0
                    pv_sum_s = 0
                    pv_cnt_s = 0
                    for k in range(max(0, m - 5), m):
                        pbl = l_map.get(k)
                        if pbl is not None:
                            pv_sum_l += pbl[4]
                            pv_cnt_l += 1
                        pbs = s_map.get(k)
                        if pbs is not None:
                            pv_sum_s += pbs[4]
                            pv_cnt_s += 1
                    if pv_cnt_l == 0 or pv_cnt_s == 0:
                        continue
                    cap_sh_l = (pv_sum_l * policy.prior_5m_vol_cap_bps) // (pv_cnt_l * BPS)
                    cap_sh_s = (pv_sum_s * policy.prior_5m_vol_cap_bps) // (pv_cnt_s * BPS)
                    sl_l = min(slice_target_micros // ep_l, cap_sh_l)
                    sl_s = min(slice_target_micros // ep_s, cap_sh_s)
                    paired_notional = min(sl_l * ep_l, sl_s * ep_s)
                    sl_l = paired_notional // ep_l
                    sl_s = paired_notional // ep_s
                    if sl_l > 0 and sl_s > 0:
                        add_cost_l = sl_l * ep_l
                        add_proc_s = sl_s * ep_s
                        if p["entryMinute"] is None:
                            p["entryMinute"] = m
                        p["totalLongShares"] += sl_l
                        p["totalShortShares"] += sl_s
                        p["totalLongCostMicros"] += add_cost_l
                        p["totalShortProceedsMicros"] += add_proc_s
                        p["remLongShares"] += sl_l
                        p["remShortShares"] += sl_s
                        p["remLongCostMicros"] += add_cost_l
                        p["remShortProceedsMicros"] += add_proc_s
                        p["entrySlices"] += 1
                        sell_order_shares.append(sl_s)
                        total_shares += sl_l + sl_s
                        max_sym_micros = max(max_sym_micros, p["remLongCostMicros"], p["remShortProceedsMicros"])

                record_active_exposure(pairs)

            # 3. Scheduled TWAP exit slicing from exit_start onward for non-stopped pairs.
            if m >= exit_start:
                rem_slices = max(1, eff_xm - m + 1)
                for p in pairs:
                    if (
                        p["done"]
                        or p["pendingExit"] is not None
                        or (p["remLongShares"] <= 0 and p["remShortShares"] <= 0)
                    ):
                        continue
                    bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m) if p["remLongShares"] > 0 else None
                    bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m) if p["remShortShares"] > 0 else None
                    if (p["remLongShares"] > 0 and bl is None) or (p["remShortShares"] > 0 and bs is None):
                        continue
                    ex_l = (
                        0
                        if p["remLongShares"] == 0
                        else (p["remLongShares"] if rem_slices == 1 else ceil_div(p["remLongShares"], rem_slices))
                    )
                    ex_s = (
                        0
                        if p["remShortShares"] == 0
                        else (p["remShortShares"] if rem_slices == 1 else ceil_div(p["remShortShares"], rem_slices))
                    )
                    xp_l = apply_adverse_slippage(bl[0], "SELL", policy.slippage_bps_per_side) if bl is not None else 0
                    xp_s = apply_adverse_slippage(bs[0], "BUY", policy.slippage_bps_per_side) if bs is not None else 0
                    execute_pair_exit_slice(p, ex_l, ex_s, xp_l, xp_s, m, "TWAP_EXIT")
                record_active_exposure(pairs)

            # 4. End of minute m: compute synchronized MTM equity strictly from bar m data FIRST,
            # before queuing any next-minute (m+1) stop or session-halt exits.
            # Fail closed on incomplete risk marks rather than substituting zero unrealized P&L.
            active_pairs = [p for p in pairs if not p["done"] and (p["remLongShares"] > 0 or p["remShortShares"] > 0)]
            open_mtm_micros = 0
            for p in active_pairs:
                bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m) if p["remLongShares"] > 0 else None
                bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m) if p["remShortShares"] > 0 else None
                if (p["remLongShares"] > 0 and bl is None) or (p["remShortShares"] > 0 and bs is None):
                    raise RuntimeError(
                        f"Incomplete risk mark for open pair {p['longSymbol']}/{p['shortSymbol']} "
                        f"at minute {m} on {date}"
                    )
                if bl is not None:
                    open_mtm_micros += p["remLongShares"] * bl[3] - p["remLongCostMicros"]
                if bs is not None:
                    open_mtm_micros += p["remShortProceedsMicros"] - p["remShortShares"] * bs[3]

            cur_eq_micros = opening_equity_micros + realized_gross_micros + open_mtm_micros
            if cur_eq_micros > peak_eq_micros:
                peak_eq_micros = cur_eq_micros
            if (
                not halted
                and (peak_eq_micros - cur_eq_micros) * BPS >= policy.session_drawdown_halt_bps * peak_eq_micros
            ):
                halted = True
                halts += 1
                for p in active_pairs:
                    p["stopped"] = True
                    if p["pendingExit"] is None:
                        p["pendingExit"] = "SESSION_HALT"
                continue

            if not active_pairs:
                continue

            for p in active_pairs:
                if p["pendingExit"] is not None:
                    continue
                bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m) if p["remLongShares"] > 0 else None
                bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m) if p["remShortShares"] > 0 else None
                leg_hit = False
                mtm_check = 0
                if bl is not None:
                    entry_l = ceil_div(p["remLongCostMicros"], p["remLongShares"])
                    l_stop_px = (entry_l * (BPS - policy.catastrophic_leg_stop_bps)) // BPS
                    if bl[2] <= l_stop_px:
                        leg_hit = True
                    mtm_check += (
                        p["remLongShares"] * (bl[2] if intrabar_pair_stress else bl[3]) - p["remLongCostMicros"]
                    )
                if bs is not None:
                    entry_s = p["remShortProceedsMicros"] // p["remShortShares"]
                    s_stop_px = ceil_div(entry_s * (BPS + policy.catastrophic_leg_stop_bps), BPS)
                    if bs[1] >= s_stop_px:
                        leg_hit = True
                    mtm_check += p["remShortProceedsMicros"] - p["remShortShares"] * (
                        bs[1] if intrabar_pair_stress else bs[3]
                    )
                pair_notional = p["remLongCostMicros"] + p["remShortProceedsMicros"]
                pair_hit = -mtm_check * BPS >= policy.pair_stop_bps * pair_notional

                if leg_hit:
                    p["pendingExit"] = "LEG_STOP"
                    p["stopped"] = True
                    leg_stops += 1
                elif pair_hit:
                    p["pendingExit"] = "PAIR_STOP"
                    p["stopped"] = True
                    pair_stops += 1

        # Fail closed if any entered position remains unclosed at session end (never backdate exits).
        for p in pairs:
            if not p["done"] and (p["remLongShares"] > 0 or p["remShortShares"] > 0):
                raise RuntimeError(
                    f"Session {date} ended with unclosed pair {p['longSymbol']}/{p['shortSymbol']} in {sleeve_name}"
                )

    fees = calculate_paired_twap_fees_micros(
        date=date,
        sell_notional_micros=sell_notional_micros,
        sell_order_shares=sell_order_shares,
        total_shares=total_shares,
    )
    net_micros = realized_gross_micros - fees["totalMicros"]
    closing_eq_micros = opening_equity_micros + net_micros

    material = {
        "schemaVersion": "bayn.jev-paired-twap-session-receipt.v1",
        "date": date,
        "policyHash": policy_hash,
        "openingEquityMicros": str(opening_equity_micros),
        "closingEquityMicros": str(closing_eq_micros),
        "grossPnlMicros": str(realized_gross_micros),
        "feeMicros": str(fees["totalMicros"]),
        "netPnlMicros": str(net_micros),
        "secFeeMicros": str(fees["secMicros"]),
        "tafFeeMicros": str(fees["tafMicros"]),
        "catFeeMicros": str(fees["catMicros"]),
        "maxGrossMicros": str(max_gross_micros),
        "maxNetMicros": str(max_net_micros),
        "maxSymMicros": str(max_sym_micros),
        "pairStops": pair_stops,
        "legStops": leg_stops,
        "halts": halts,
        "tradeCount": len(trades),
    }
    receipt_hash = canonical_hash_v1({**material, "trades": trades})
    return {"receipt": {**material, "receiptHash": receipt_hash}, "trades": trades}


def _parse_bars(raw: dict[str, list[float]]) -> dict[int, tuple[int, int, int, int, int]]:
    return {
        int(k): (
            round(v[0] * MICROS),
            round(v[1] * MICROS),
            round(v[2] * MICROS),
            round(v[3] * MICROS),
            max(0, int(v[4])),
        )
        for k, v in raw.items()
    }


def build_next_prior_close(
    iex_bars: dict[str, dict[int, tuple[int, int, int, int, int]]],
    symbols: list[str],
) -> dict[str, int]:
    """Rebuild prior-session close strictly from the immediately preceding session (never carry stale closes)."""
    return {s: iex_bars[s][max(iex_bars[s])][3] for s in symbols if iex_bars.get(s)}


def resolve_session_dates(data_dir: Path) -> list[str]:
    """Require identical IEX and SIP session files (fail closed on missing feed dates)."""
    iex_dir = data_dir / "iex"
    sip_dir = data_dir / "sip"
    iex_dates = {p.stem for p in iex_dir.glob("*.json")}
    sip_dates = {p.stem for p in sip_dir.glob("*.json")}
    if iex_dates != sip_dates:
        only_iex = sorted(iex_dates - sip_dates)
        only_sip = sorted(sip_dates - iex_dates)
        raise ValueError(f"Unmatched session files: only_iex={only_iex}, only_sip={only_sip}")
    return sorted(iex_dates)


def resolve_session_length_minutes(
    date: str,
    session_lengths: dict[str, int] | None = None,
) -> int:
    """Resolve regular vs early-close session length from explicit metadata or NYSE calendar (never bar truncation)."""
    if session_lengths is not None:
        if date not in session_lengths:
            raise ValueError(f"Missing explicit session length metadata for {date}")
        return session_lengths[date]
    known_early_closes = {
        "2026-11-27",
        "2026-12-24",
        "2027-11-26",
        "2028-07-03",
        "2028-11-24",
    }
    return 210 if date in known_early_closes else 390


def main() -> int:
    parser = argparse.ArgumentParser(description="Run paired-TWAP Jev strategy on an iex/sip bar bundle")
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--equity-usd", type=float, default=92_905.77)
    parser.add_argument("--gross-bps", type=int, default=18_000)
    parser.add_argument("--session-lengths-json", type=Path, required=False)
    args = parser.parse_args()

    iex_dir = args.data_dir / "iex"
    sip_dir = args.data_dir / "sip"
    dates = resolve_session_dates(args.data_dir)
    session_lengths = (
        {k: int(v) for k, v in json.loads(args.session_lengths_json.read_text()).items()}
        if args.session_lengths_json is not None
        else None
    )
    policy = JevPairedTwapPolicy(max_gross_weight_bps=args.gross_bps)
    eq_micros = round(args.equity_usd * MICROS)
    prev_close: dict[str, int] = {}
    daily_net: dict[str, float] = {}

    for d in dates:
        raw_iex = json.loads((iex_dir / f"{d}.json").read_text())
        raw_sip = json.loads((sip_dir / f"{d}.json").read_text())
        symbols = sorted(set(raw_iex) & set(raw_sip))
        iex_bars = {s: _parse_bars(raw_iex[s]) for s in symbols}
        sip_bars = {s: _parse_bars(raw_sip[s]) for s in symbols}
        sess_len = resolve_session_length_minutes(d, session_lengths)
        res = simulate_paired_twap_session(
            date=d,
            opening_equity_micros=eq_micros,
            session_length_minutes=sess_len,
            symbols=symbols,
            prior_close_by_symbol_micros=prev_close,
            trigger_bars_by_symbol=iex_bars,
            execution_bars_by_symbol=sip_bars,
            policy=policy,
        )
        daily_net[d] = int(res["receipt"]["netPnlMicros"]) / MICROS
        prev_close = build_next_prior_close(iex_bars, symbols)

    vals = list(daily_net.values())
    mean = sum(vals) / len(vals) if vals else 0.0
    sd = statistics.stdev(vals) if len(vals) > 1 else 0.0
    sharpe = (mean / sd) * math.sqrt(252.0) if sd > 0 else 0.0
    print(
        json.dumps(
            {
                "policyHash": paired_twap_policy_hash(policy),
                "days": len(vals),
                "totalNetUsd": round(sum(vals), 2),
                "dailyMeanNetUsd": round(mean, 2),
                "annualizedSharpe": round(sharpe, 2),
                "dailyNet": daily_net,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
