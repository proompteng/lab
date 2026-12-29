"""Reproducible Xenon v59 entry execution economics study.

Evaluates paired entry-execution policies across:
1. Ex-ante HFT-5s Xenon v59 sessions (2026-11-16..2026-12-18, n=23) with full warmup,
   cost stress (2/3/5/10 bp/side), 17-symbol true LOSO, concentration, and 11-gate V7 tail cert.
2. Live-PG equity ENTRY LIMIT lifecycle (2026-11-11..2026-12-18) adverse selection and PI.
3. Optional diagnostic panels for Dec 21-24 1s quote/trade replay and Dec 28 tick audit.
4. Multi-year Consolidated SIP 1m honesty check (2024-2026, n=729 sessions).
"""

from __future__ import annotations

import argparse
import csv
import dataclasses
import gzip
import json
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from bayn_research.jev import rolling_xenon_economics as rxe
from bayn_research.jev import xenon_execution_parity as xep

BPS = 10_000
COST_STRESS_TIERS_BPS: tuple[int, ...] = (2, 3, 5, 10)
DEFAULT_COMPOUND_VAULT = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_VAULT = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
ET_OFFSET = timezone(timedelta(hours=-5))


@dataclasses.dataclass(frozen=True)
class EntryOffsetVariant:
    name: str
    tight_offset_bps: int
    wide_offset_bps: int
    clamp_tight_to_touch: bool
    ttl_s: int = 10
    latency_s: int = 20


DEFAULT_VARIANTS: tuple[EntryOffsetVariant, ...] = (
    EntryOffsetVariant("LIVE_CLAMP_T0_W10", tight_offset_bps=0, wide_offset_bps=10, clamp_tight_to_touch=True),
    EntryOffsetVariant("UNCLAMP_T10_W10", tight_offset_bps=10, wide_offset_bps=10, clamp_tight_to_touch=False),
    EntryOffsetVariant("UNCLAMP_T10_W15", tight_offset_bps=10, wide_offset_bps=15, clamp_tight_to_touch=False),
    EntryOffsetVariant("UNCLAMP_T10_W20", tight_offset_bps=10, wide_offset_bps=20, clamp_tight_to_touch=False),
    EntryOffsetVariant("UNCLAMP_T10_W25", tight_offset_bps=10, wide_offset_bps=25, clamp_tight_to_touch=False),
)


def is_wide_iex_spread(
    bid_micros: int,
    ask_micros: int,
    baseline_flat_spread_cap_bps: int = 5,
) -> bool:
    if bid_micros <= 0 or ask_micros < bid_micros:
        return False
    return (ask_micros - bid_micros) * 20_000 > baseline_flat_spread_cap_bps * (bid_micros + ask_micros)


def effective_entry_offset_bps(
    bid_micros: int,
    ask_micros: int,
    variant: EntryOffsetVariant,
    baseline_flat_spread_cap_bps: int = 5,
) -> int:
    if is_wide_iex_spread(bid_micros, ask_micros, baseline_flat_spread_cap_bps):
        return variant.wide_offset_bps
    if variant.clamp_tight_to_touch:
        return 0
    return variant.tight_offset_bps


def compute_paired_delta(baseline: Sequence[float], candidate: Sequence[float]) -> dict[str, Any]:
    if len(baseline) != len(candidate):
        raise ValueError(f"Paired series length mismatch: {len(baseline)} vs {len(candidate)}")
    diffs = [float(c) - float(b) for b, c in zip(baseline, candidate, strict=True)]
    n = len(diffs)
    return {
        "nSessions": n,
        "meanDeltaUsdPerDay": round(sum(diffs) / n, 4) if n > 0 else 0.0,
        "totalDeltaUsd": round(sum(diffs), 2),
        "positiveDays": sum(1 for d in diffs if d > 0.0),
        "zeroDays": sum(1 for d in diffs if d == 0.0),
        "negativeDays": sum(1 for d in diffs if d < 0.0),
        "dailyDeltasUsd": [round(d, 4) for d in diffs],
    }


def ex_best_days_mean(daily_pnl: Sequence[float], k: int = 1) -> float:
    if len(daily_pnl) <= k:
        return 0.0
    ordered = sorted(float(x) for x in daily_pnl)
    kept = ordered[: len(ordered) - k]
    return sum(kept) / len(kept)


def make_variant_evaluator(
    orig_eval: Callable[..., xep.TradeAnchoredResult],
    variant: EntryOffsetVariant,
) -> Callable[..., xep.TradeAnchoredResult]:
    def _patched(
        *,
        symbol: str,
        side: str,
        bid_micros: int,
        ask_micros: int,
        bid_size: int,
        ask_size: int,
        quote_age_ms: int,
        fresh_trade_price_micros: int | None,
        fresh_trade_age_ms: int | None,
        bar_close_micros: int,
        prior_1m_volume_shares: int | None,
        trailing_5s_trade_high_micros: int | None,
        trailing_5s_trade_low_micros: int | None,
        trailing_5s_trade_count: int | None,
        stop_price_micros: int,
        take_profit_price_micros: int,
        policy: xep.TradeAnchoredEntryPolicyV2 = xep.DEFAULT_TRADE_ANCHORED_V2_POLICY,
    ) -> xep.TradeAnchoredResult:
        eff_off = effective_entry_offset_bps(bid_micros, ask_micros, variant, policy.baseline_flat_spread_cap_bps)
        pol = dataclasses.replace(policy, maximum_entry_limit_offset_bps=eff_off)
        return orig_eval(
            symbol=symbol,
            side=side,
            bid_micros=bid_micros,
            ask_micros=ask_micros,
            bid_size=bid_size,
            ask_size=ask_size,
            quote_age_ms=quote_age_ms,
            fresh_trade_price_micros=fresh_trade_price_micros,
            fresh_trade_age_ms=fresh_trade_age_ms,
            bar_close_micros=bar_close_micros,
            prior_1m_volume_shares=prior_1m_volume_shares,
            trailing_5s_trade_high_micros=trailing_5s_trade_high_micros,
            trailing_5s_trade_low_micros=trailing_5s_trade_low_micros,
            trailing_5s_trade_count=trailing_5s_trade_count,
            stop_price_micros=stop_price_micros,
            take_profit_price_micros=take_profit_price_micros,
            policy=pol,
        )

    return _patched


def summarize_variant_run(
    variant: EntryOffsetVariant,
    summary: xep.ReplaySummary,
    loso: Mapping[str, Any],
    cert: Mapping[str, Any],
) -> dict[str, Any]:
    d3 = summary.daily_pnl_series[3]
    worst_sym, worst_val = min(loso["perExcludedSymbolDailyUsd"].items(), key=lambda kv: kv[1])
    gates = dict(cert["gates"])
    return {
        "name": variant.name,
        "tightOffsetBps": variant.tight_offset_bps,
        "wideOffsetBps": variant.wide_offset_bps,
        "clampTightToTouch": variant.clamp_tight_to_touch,
        "ttlSeconds": variant.ttl_s,
        "latencySeconds": variant.latency_s,
        "costStressDailyUsd": {
            str(bp): round(summary.cost_stress_bps[str(bp)]["dailyUsd"], 2) for bp in COST_STRESS_TIERS_BPS
        },
        "plannedOrders": summary.planned_orders,
        "filledOrders": summary.filled_orders,
        "fillRate": round(summary.fill_rate, 4),
        "maxDrawdownUsdAt3bp": round(xep._compute_max_dd(d3), 2),
        "sharpeAt3bp": round(xep._compute_sharpe(d3), 4),
        "exBest1dDailyUsdAt3bp": round(ex_best_days_mean(d3, 1), 2),
        "winDaysAt3bp": sum(1 for x in d3 if x > 0.0),
        "lossDaysAt3bp": sum(1 for x in d3 if x < 0.0),
        "flatDaysAt3bp": sum(1 for x in d3 if x == 0.0),
        "minLosoDailyUsd": round(float(worst_val), 2),
        "worstExcludedSymbol": str(worst_sym),
        "v7GatesPassed": sum(1 for passed in gates.values() if passed),
        "v7GatesTotal": len(gates),
        "v7FailedGates": [k for k, v in gates.items() if not v],
        "scoredDates": list(summary.scored_dates),
        "dailyPnlUsdAt3bp": [round(float(x), 4) for x in d3],
    }


def evaluate_hft_5s_matrix(
    compound_vault: Path,
    hft_vault: Path,
    variants: Sequence[EntryOffsetVariant] = DEFAULT_VARIANTS,
) -> dict[str, Any]:
    calendar = xep.load_session_calendar(compound_vault)
    all_sessions = xep.load_iex_sessions(compound_vault, hft_vault, calendar)
    hft_dates = sorted(xep.resolve_ex_ante_hft_dates(all_sessions))
    hft_set = frozenset(hft_dates)
    gap_stats = xep.measure_panel_1m_bar_gaps([s for s in all_sessions if s.date in hft_set])

    by_name = {b.name: b for b in xep.PRE_REGISTERED_ATOMIC_BUNDLES}
    v58_cfg = by_name["LIVE_V58_BASE"]
    v59_cfg = by_name["BUNDLE_L1_L2T10_L3_G2"]
    v58_base = xep.run_xenon_replay(
        all_sessions, v58_cfg, panel_name="v58_hft", use_5s_quotes=True, score_dates=hft_set
    )
    v58_loso = xep.run_true_excluded_symbol_loso(
        all_sessions, v58_cfg, panel_name="v58_hft", use_5s_quotes=True, score_dates=hft_set
    )

    orig_eval = xep.evaluate_trade_anchored_entry_v2
    results: list[dict[str, Any]] = []
    by_variant_name: dict[str, dict[str, Any]] = {}
    for variant in variants:
        xep.evaluate_trade_anchored_entry_v2 = make_variant_evaluator(orig_eval, variant)
        try:
            cfg = dataclasses.replace(v59_cfg, name=variant.name, leg_latency_s=variant.latency_s)
            summary = xep.run_xenon_replay(
                all_sessions, cfg, panel_name=variant.name, use_5s_quotes=True, score_dates=hft_set
            )
            loso = xep.run_true_excluded_symbol_loso(
                all_sessions, cfg, panel_name=variant.name, use_5s_quotes=True, score_dates=hft_set
            )
            cert = xep.evaluate_v7_tail_certification(summary, v58_base, loso, v58_loso, gap_stats)
            row = summarize_variant_run(variant, summary, loso, cert)
            results.append(row)
            by_variant_name[variant.name] = row
        finally:
            xep.evaluate_trade_anchored_entry_v2 = orig_eval

    paired: dict[str, Any] = {}
    if "LIVE_CLAMP_T0_W10" in by_variant_name:
        base_d3 = by_variant_name["LIVE_CLAMP_T0_W10"]["dailyPnlUsdAt3bp"]
        for row in results:
            if row["name"] == "LIVE_CLAMP_T0_W10":
                continue
            paired[f"{row['name']}_vs_LIVE_CLAMP_T0_W10"] = compute_paired_delta(base_d3, row["dailyPnlUsdAt3bp"])
    if "UNCLAMP_T10_W10" in by_variant_name and "UNCLAMP_T10_W20" in by_variant_name:
        paired["UNCLAMP_T10_W20_vs_UNCLAMP_T10_W10"] = compute_paired_delta(
            by_variant_name["UNCLAMP_T10_W10"]["dailyPnlUsdAt3bp"],
            by_variant_name["UNCLAMP_T10_W20"]["dailyPnlUsdAt3bp"],
        )

    return {
        "panel": "EX_ANTE_HFT_5S",
        "nSessions": len(hft_dates),
        "startDate": hft_dates[0] if hft_dates else None,
        "endDate": hft_dates[-1] if hft_dates else None,
        "v58BaseDailyUsdAt3bp": round(v58_base.headline_daily_usd, 2),
        "v58MinLosoDailyUsd": round(float(v58_loso["minDailyUsd"]), 2),
        "variants": results,
        "pairedDeltasAt3bp": paired,
    }


def evaluate_rolling_hft_5s(compound_vault: Path, hft_vault: Path) -> dict[str, Any]:
    iex_1m_path = compound_vault / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    iex_dates = frozenset(
        d.date().isoformat() for d in rxe._get_exchange_calendar().sessions_in_range("2026-08-25", "2026-12-18")
    )
    rth_bars, _pre, _prev_c, _vwap = rxe.load_iex_bars(iex_1m_path)
    close_mins_iex = rxe.resolve_session_close_minutes(sorted(iex_dates))
    iex_sessions = rxe.build_xenon_sessions_from_rth_bars(rth_bars, close_mins_iex)
    hft_scored = frozenset(d for d in iex_dates if d >= "2026-11-16" and d != rxe.HFT_MISSING_QUOTE_DATE)
    q_panels, t_panels = rxe.load_hft_5s_panels_for_dates(hft_vault, rxe.XENON_CANDIDATE_SYMBOLS, hft_scored)

    orig_off = rxe.HFT_ENTRY_LIMIT_OFFSET_BPS
    rows: list[dict[str, Any]] = []
    daily_at_3bp: dict[str, list[float]] = {}
    for label, off in (("ROLLING_CLAMP_T0", 0.0), ("ROLLING_UNCLAMP_T10", 10.0)):
        rxe.HFT_ENTRY_LIMIT_OFFSET_BPS = off
        try:
            out = rxe.replay_arm_1m(
                iex_sessions,
                arm="A3_ALL_DAY",
                scored_dates=hft_scored,
                q_panels=q_panels,
                t_panels=t_panels,
            )
            dts = list(out.dates)

            def _net(bp: int, _out: rxe.ArmReplayOutput = out, _dts: list[str] = dts) -> list[float]:
                return [_out.daily_gross[d] - _out.daily_fees[d] - _out.daily_turnover[d] * bp / 10_000.0 for d in _dts]

            dp_map = {str(bp): _net(bp) for bp in COST_STRESS_TIERS_BPS}
            dp3 = dp_map["3"]
            daily_at_3bp[label] = dp3
            rows.append(
                {
                    "name": label,
                    "offsetBps": off,
                    "nSessions": len(dts),
                    "costStressDailyUsd": {
                        bp: round(sum(vals) / len(vals), 2) if vals else 0.0 for bp, vals in dp_map.items()
                    },
                    "fills": len(out.trades),
                    "maxDrawdownUsdAt3bp": round(rxe.max_drawdown_usd(dp3), 2),
                    "exBest1dDailyUsdAt3bp": round(ex_best_days_mean(dp3, 1), 2),
                    "rejections": dict(out.rejections),
                }
            )
        finally:
            rxe.HFT_ENTRY_LIMIT_OFFSET_BPS = orig_off

    return {
        "panel": "ROLLING_XENON_A3_ALL_DAY_HFT_5S",
        "variants": rows,
        "pairedDeltaAt3bp": compute_paired_delta(daily_at_3bp["ROLLING_CLAMP_T0"], daily_at_3bp["ROLLING_UNCLAMP_T10"]),
    }


def audit_dec28_entries(session_dir: Path) -> dict[str, Any]:
    with (session_dir / "orders.psv").open() as fh:
        entries = [row for row in csv.DictReader(fh, delimiter="|") if row["side"] == "BUY"]
    with (session_dir / "fills.psv").open() as fh:
        fills = list(csv.DictReader(fh, delimiter="|"))

    by_n: dict[tuple[str, str], list[tuple[float, float]]] = {}
    for fl in fills:
        key = (fl["n"], fl["side"])
        by_n.setdefault(key, []).append((float(fl["qty_atoms"]) / 1e9, float(fl["price_atoms"]) / 1e9))

    targets: dict[tuple[str, str], tuple[int, float, str]] = {}
    for o in entries:
        dt = datetime.strptime("2026-12-28 " + o["intent_et"], "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=ET_OFFSET)
        targets[(o["symbol"], o["n"])] = (int(dt.timestamp() * 1e9), float(o["lim"]), o["intent_et"])

    latest_quote: dict[tuple[str, str], tuple[int, float, float]] = {}
    with gzip.open(session_dir / "iex.tsv.gz", "rt") as fh:
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            sym = parts[0]
            ev_ns = int(parts[1])
            bid = int(parts[3]) / 1e6
            ask = int(parts[4]) / 1e6
            for key, (target_ns, _lim, _iet) in targets.items():
                if key[0] == sym and ev_ns <= target_ns:
                    latest_quote[key] = (ev_ns, bid, ask)

    order_rows: list[dict[str, Any]] = []
    total_gross = 0.0
    for o in entries:
        n = o["n"]
        sym = o["symbol"]
        lim = float(o["lim"])
        ef = by_n[(n, "BUY")]
        xf = by_n[(n, "SELL")]
        eq = sum(q for q, _ in ef)
        epx = sum(q * p for q, p in ef) / eq
        xq = sum(q for q, _ in xf)
        xpx = sum(q * p for q, p in xf) / xq
        gross_pnl = eq * (xpx - epx)
        total_gross += gross_pnl
        qrow = latest_quote.get((sym, n))
        spread_bps = None
        lim_vs_ask_bps = None
        if qrow is not None and qrow[1] > 0 and qrow[2] >= qrow[1]:
            spread_bps = round((qrow[2] - qrow[1]) / (0.5 * (qrow[1] + qrow[2])) * BPS, 2)
            lim_vs_ask_bps = round((lim - qrow[2]) / qrow[2] * BPS, 2)
        order_rows.append(
            {
                "n": n,
                "symbol": sym,
                "qty": round(eq, 4),
                "limitUsd": round(lim, 4),
                "entryVwapUsd": round(epx, 4),
                "exitVwapUsd": round(xpx, 4),
                "priceImprovementVsLimitBps": round((lim - epx) / lim * BPS, 2),
                "grossPnlUsd": round(gross_pnl, 2),
                "spreadAtIntentBps": spread_bps,
                "limitMinusAskAtIntentBps": lim_vs_ask_bps,
                "intentEt": o["intent_et"],
                "firstFillLag": o["first_lag"],
            }
        )

    return {
        "panel": "DIAGNOSTIC_DEC28_PAPER",
        "entries": order_rows,
        "totalGrossPnlUsd": round(total_gross, 2),
    }


def render_markdown_summary(payload: Mapping[str, Any]) -> str:
    lines: list[str] = [
        "# Xenon v59 Entry Execution Economics",
        "",
        "## Ex-Ante HFT-5s Paired Matrix (n=" + str(payload["hft5s"]["nSessions"]) + ")",
        "",
        "| Variant | @2bp | @3bp | @5bp | @10bp | Fills | MaxDD | Sharpe | minLOSO | ex-Best-1d | W/L | V7 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for row in payload["hft5s"]["variants"]:
        cs = row["costStressDailyUsd"]
        lines.append(
            f"| {row['name']} | {cs['2']:+.2f} | {cs['3']:+.2f} | {cs['5']:+.2f} | {cs['10']:+.2f} "
            f"| {row['filledOrders']}/{row['plannedOrders']} ({100.0 * row['fillRate']:.1f}%) "
            f"| ${row['maxDrawdownUsdAt3bp']:.1f} | {row['sharpeAt3bp']:+.2f} "
            f"| {row['minLosoDailyUsd']:+.2f} ({row['worstExcludedSymbol']}) | {row['exBest1dDailyUsdAt3bp']:+.2f} "
            f"| {row['winDaysAt3bp']}W/{row['lossDaysAt3bp']}L | {row['v7GatesPassed']}/{row['v7GatesTotal']} |"
        )
    if "rollingHft5s" in payload:
        lines.extend(["", "## Rolling Xenon A3_ALL_DAY HFT-5s Paired Check", ""])
        lines.append("| Variant | @2bp | @3bp | @5bp | @10bp | Fills | MaxDD | ex-Best-1d |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|")
        for row in payload["rollingHft5s"]["variants"]:
            cs = row["costStressDailyUsd"]
            lines.append(
                f"| {row['name']} | {cs['2']:+.2f} | {cs['3']:+.2f} | {cs['5']:+.2f} | {cs['10']:+.2f} "
                f"| {row['fills']} | ${row['maxDrawdownUsdAt3bp']:.1f} | {row['exBest1dDailyUsdAt3bp']:+.2f} |"
            )
    if "dec28Diagnostic" in payload:
        lines.extend(["", "## Dec 28 Diagnostic Paper Entries", ""])
        lines.append("| n | Symbol | Qty | Limit | Entry VWAP | PI (bp) | Spread@Intent | Lim-Ask@Intent | Gross PnL |")
        lines.append("|---:|---|---:|---:|---:|---:|---:|---:|---:|")
        for row in payload["dec28Diagnostic"]["entries"]:
            sp = "n/a" if row["spreadAtIntentBps"] is None else f"{row['spreadAtIntentBps']:.2f}"
            la = "n/a" if row["limitMinusAskAtIntentBps"] is None else f"{row['limitMinusAskAtIntentBps']:+.2f}"
            lines.append(
                f"| {row['n']} | {row['symbol']} | {row['qty']:.0f} | {row['limitUsd']:.2f} "
                f"| {row['entryVwapUsd']:.3f} | {row['priceImprovementVsLimitBps']:+.2f} "
                f"| {sp} | {la} | {row['grossPnlUsd']:+.2f} |"
            )
    return "\n".join(lines) + "\n"


def run_study(
    *,
    compound_vault: Path = DEFAULT_COMPOUND_VAULT,
    hft_vault: Path = DEFAULT_HFT_VAULT,
    bayn_session: Path | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "schemaVersion": "bayn.entry-execution-economics.v1",
        "hft5s": evaluate_hft_5s_matrix(compound_vault, hft_vault),
        "rollingHft5s": evaluate_rolling_hft_5s(compound_vault, hft_vault),
    }
    if bayn_session is not None and (bayn_session / "orders.psv").is_file():
        payload["dec28Diagnostic"] = audit_dec28_entries(bayn_session)
    return payload


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run reproducible Xenon v59 entry execution economics study.")
    parser.add_argument("--compound-vault", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-vault", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--bayn-session", type=Path, default=None)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args(argv)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    payload = run_study(
        compound_vault=args.compound_vault,
        hft_vault=args.hft_vault,
        bayn_session=args.bayn_session,
    )
    (args.out_dir / "entry_execution_economics.json").write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
    (args.out_dir / "entry_execution_economics.md").write_text(render_markdown_summary(payload))

    per_date_path = args.out_dir / "paired_daily_hft5s_3bp.csv"
    variants = payload["hft5s"]["variants"]
    dates = variants[0]["scoredDates"] if variants else []
    with per_date_path.open("w", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(["date", *[v["name"] for v in variants]])
        for idx, dt in enumerate(dates):
            writer.writerow([dt, *[v["dailyPnlUsdAt3bp"][idx] for v in variants]])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
