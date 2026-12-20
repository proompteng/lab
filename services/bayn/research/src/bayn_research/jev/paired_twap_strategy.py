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
    sec_micros = ceil_div(sell_notional_micros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR) * CENT_MICROS
    if date >= "2026-10-01":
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

        open_pairs: list[dict[str, Any]] = []
        for pair_idx in range(n_pairs):
            ls = longs[pair_idx]
            ss = shorts[pair_idx]
            l_map = execution_bars_by_symbol.get(ls, {})
            s_map = execution_bars_by_symbol.get(ss, {})

            sh_l = 0
            cost_l = 0
            sh_s = 0
            cost_s = 0
            filled_slices = 0

            for sl in range(policy.slice_count):
                m_sl = em0 + sl
                bl = l_map.get(m_sl)
                bs = s_map.get(m_sl)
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
                for m in range(max(0, m_sl - 5), m_sl):
                    pbl = l_map.get(m)
                    if pbl is not None:
                        pv_sum_l += pbl[4]
                        pv_cnt_l += 1
                    pbs = s_map.get(m)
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
                    sh_l += sl_l
                    cost_l += sl_l * ep_l
                    sh_s += sl_s
                    cost_s += sl_s * ep_s
                    filled_slices += 1

            if sh_l <= 0 or sh_s <= 0:
                continue
            max_sym_micros = max(max_sym_micros, cost_l, cost_s)
            open_pairs.append(
                {
                    "sleeve": sleeve_name,
                    "pairIndex": pair_idx,
                    "longSymbol": ls,
                    "shortSymbol": ss,
                    "longShares": sh_l,
                    "shortShares": sh_s,
                    "longEntryMicros": ceil_div(cost_l, sh_l),
                    "shortEntryMicros": cost_s // sh_s,
                    "longCostMicros": cost_l,
                    "shortCostMicros": cost_s,
                    "notionalMicros": cost_l + cost_s,
                    "entryMinute": em0,
                    "sliceCount": filled_slices,
                    "closed": False,
                }
            )

        if not open_pairs:
            continue

        sleeve_gross = sum(p["notionalMicros"] for p in open_pairs)
        sleeve_net_abs = abs(sum(p["longCostMicros"] - p["shortCostMicros"] for p in open_pairs))
        max_gross_micros = max(max_gross_micros, sleeve_gross)
        max_net_micros = max(max_net_micros, sleeve_net_abs)

        def close_pair(pair: dict[str, Any], xp_l: int, xp_s: int, exit_m: int, reason: str) -> None:
            nonlocal realized_gross_micros, sell_notional_micros, total_shares
            pnl_l = pair["longShares"] * (xp_l - pair["longEntryMicros"])
            pnl_s = pair["shortShares"] * (pair["shortEntryMicros"] - xp_s)
            realized_gross_micros += pnl_l + pnl_s
            sell_notional_micros += pair["longShares"] * xp_l + pair["shortShares"] * pair["shortEntryMicros"]
            sell_order_shares.extend([pair["longShares"], pair["shortShares"]])
            total_shares += 2 * pair["longShares"] + 2 * pair["shortShares"]
            pair["closed"] = True
            trades.append(
                {
                    "sleeve": pair["sleeve"],
                    "pairIndex": pair["pairIndex"],
                    "symbol": pair["longSymbol"],
                    "side": "LONG",
                    "entryMinute": pair["entryMinute"],
                    "exitMinute": exit_m,
                    "shares": str(pair["longShares"]),
                    "entryPriceMicros": str(pair["longEntryMicros"]),
                    "exitPriceMicros": str(xp_l),
                    "exitReason": reason,
                    "grossPnlMicros": str(pnl_l),
                    "sliceCount": pair["sliceCount"],
                }
            )
            trades.append(
                {
                    "sleeve": pair["sleeve"],
                    "pairIndex": pair["pairIndex"],
                    "symbol": pair["shortSymbol"],
                    "side": "SHORT",
                    "entryMinute": pair["entryMinute"],
                    "exitMinute": exit_m,
                    "shares": str(pair["shortShares"]),
                    "entryPriceMicros": str(pair["shortEntryMicros"]),
                    "exitPriceMicros": str(xp_s),
                    "exitReason": reason,
                    "grossPnlMicros": str(pnl_s),
                    "sliceCount": pair["sliceCount"],
                }
            )

        exit_start = eff_xm - policy.slice_count + 1
        for m in range(em0 + policy.slice_count - 1, exit_start):
            if all(p["closed"] for p in open_pairs):
                break
            open_mtm_micros = 0
            for p in open_pairs:
                if p["closed"]:
                    continue
                bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m)
                bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m)
                if bl is None or bs is None:
                    continue
                l_stop_px = (p["longEntryMicros"] * (BPS - policy.catastrophic_leg_stop_bps)) // BPS
                s_stop_px = ceil_div(p["shortEntryMicros"] * (BPS + policy.catastrophic_leg_stop_bps), BPS)
                leg_hit = bl[2] <= l_stop_px or bs[1] >= s_stop_px

                if intrabar_pair_stress:
                    mtm_check = p["longShares"] * (bl[2] - p["longEntryMicros"]) + p["shortShares"] * (
                        p["shortEntryMicros"] - bs[1]
                    )
                else:
                    mtm_check = p["longShares"] * (bl[3] - p["longEntryMicros"]) + p["shortShares"] * (
                        p["shortEntryMicros"] - bs[3]
                    )
                pair_hit = -mtm_check * BPS >= policy.pair_stop_bps * p["notionalMicros"]

                if leg_hit or pair_hit:
                    xm = min(m + 1, eff_xm)
                    bxl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(xm)
                    bxs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(xm)
                    base_xl = bxl[0] if bxl is not None else bl[3]
                    base_xs = bxs[0] if bxs is not None else bs[3]
                    close_pair(
                        p,
                        apply_adverse_slippage(base_xl, "SELL", policy.stop_slippage_bps),
                        apply_adverse_slippage(base_xs, "BUY", policy.stop_slippage_bps),
                        xm,
                        "LEG_STOP" if leg_hit else "PAIR_STOP",
                    )
                    if leg_hit:
                        leg_stops += 1
                    else:
                        pair_stops += 1
                else:
                    open_mtm_micros += p["longShares"] * (bl[3] - p["longEntryMicros"]) + p["shortShares"] * (
                        p["shortEntryMicros"] - bs[3]
                    )

            cur_eq_micros = opening_equity_micros + realized_gross_micros + open_mtm_micros
            if cur_eq_micros > peak_eq_micros:
                peak_eq_micros = cur_eq_micros
            if (peak_eq_micros - cur_eq_micros) * BPS >= policy.session_drawdown_halt_bps * peak_eq_micros:
                halted = True
                halts += 1
                xm = min(m + 1, eff_xm)
                for p in open_pairs:
                    if p["closed"]:
                        continue
                    bxl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(xm)
                    bxs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(xm)
                    bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m)
                    bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m)
                    base_xl = bxl[0] if bxl is not None else (bl[3] if bl is not None else p["longEntryMicros"])
                    base_xs = bxs[0] if bxs is not None else (bs[3] if bs is not None else p["shortEntryMicros"])
                    close_pair(
                        p,
                        apply_adverse_slippage(base_xl, "SELL", policy.stop_slippage_bps),
                        apply_adverse_slippage(base_xs, "BUY", policy.stop_slippage_bps),
                        xm,
                        "SESSION_HALT",
                    )
                break

        for p in open_pairs:
            if p["closed"]:
                continue
            xl_sum = 0
            xs_sum = 0
            xc = 0
            for sl in range(policy.slice_count):
                m_sl = exit_start + sl
                bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m_sl)
                bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m_sl)
                if bl is not None and bs is not None:
                    xl_sum += apply_adverse_slippage(bl[0], "SELL", policy.slippage_bps_per_side)
                    xs_sum += apply_adverse_slippage(bs[0], "BUY", policy.slippage_bps_per_side)
                    xc += 1
            if xc > 0:
                close_pair(p, xl_sum // xc, ceil_div(xs_sum, xc), eff_xm, "TWAP_EXIT")
            else:
                found = False
                for m in range(eff_xm, em0 - 1, -1):
                    bl = execution_bars_by_symbol.get(p["longSymbol"], {}).get(m)
                    bs = execution_bars_by_symbol.get(p["shortSymbol"], {}).get(m)
                    if bl is not None and bs is not None:
                        close_pair(
                            p,
                            apply_adverse_slippage(bl[3], "SELL", policy.slippage_bps_per_side),
                            apply_adverse_slippage(bs[3], "BUY", policy.slippage_bps_per_side),
                            m,
                            "FALLBACK_EXIT",
                        )
                        found = True
                        break
                if not found:
                    raise RuntimeError(f"Session {date} ended with unclosed pair {p['longSymbol']}/{p['shortSymbol']}")

        post_eq = opening_equity_micros + realized_gross_micros
        if post_eq > peak_eq_micros:
            peak_eq_micros = post_eq
        if not halted and (peak_eq_micros - post_eq) * BPS >= policy.session_drawdown_halt_bps * peak_eq_micros:
            halted = True
            halts += 1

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


def main() -> int:
    parser = argparse.ArgumentParser(description="Run paired-TWAP Jev strategy on an iex/sip bar bundle")
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--equity-usd", type=float, default=92_905.77)
    parser.add_argument("--gross-bps", type=int, default=18_000)
    args = parser.parse_args()

    iex_dir = args.data_dir / "iex"
    sip_dir = args.data_dir / "sip"
    dates = sorted({p.stem for p in iex_dir.glob("*.json")} & {p.stem for p in sip_dir.glob("*.json")})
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
        max_m = max((max(b) for b in sip_bars.values() if b), default=0)
        sess_len = 210 if max_m < 250 else 390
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
        for s in symbols:
            if iex_bars[s]:
                prev_close[s] = iex_bars[s][max(iex_bars[s])][3]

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
