"""Executable common profitability control benchmark for Bayn Jev/Xenon v59 PAPER.

Provides deterministic, reproducible multi-panel baseline evaluation, paired candidate-vs-control
comparison, effective-dated 2026/2027 regulatory fee accounting, cost-stress grids, concentration
metrics, and optional SHA-256-verified diagnostic summaries of private PAPER captures.

Enforces two core anti-cheat invariants in code:
  1. Never compute a multiple (e.g. 3x) on a nonpositive baseline (`None` is returned).
  2. Paired comparison requires identical date calendars including idle/loss sessions.

Research-only module: never modifies live protocol hashes, order routing, risk ceilings, or
cluster state. Outputs stay strictly outside the checkout and omit raw tapes and account IDs.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from bayn_research.jev.exchange_sessions import _get_exchange_calendar
from bayn_research.jev.jev_metalabel_calibration import calculate_effective_regulatory_fees, load_iex_bars
from bayn_research.jev.rolling_xenon_economics import (
    BOOTSTRAP_BLOCK_LEN,
    DEFAULT_COMPOUND_VAULT,
    DEFAULT_HFT_VAULT,
    HFT_MISSING_QUOTE_DATE,
    WARMUP_SESSIONS,
    XENON_CANDIDATE_SYMBOLS,
    ArmReplayOutput,
    TradeRecord,
    build_xenon_sessions_from_rth_bars,
    circular_block_bootstrap_ci,
    load_hft_5s_panels_for_dates,
    load_sip_1m_sessions_range,
    load_sip_5m_dev_sessions,
    max_drawdown_usd,
    paired_block_sign_flip_p,
    replay_5m_standalone,
    replay_arm_1m,
    resolve_session_close_minutes,
    verify_vaults,
)
from bayn_research.jev.xenon_unseen_regime import load_sip_1m_pre2026_sessions

DEPLOYED_BASELINE_REVISION = "c6311bfd4cdbdae04622a73b1ecff29f27ebbfe2"
CURRENT_V59_PROTOCOL_HASH = "f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452"
CURRENT_V59_PARAMETER_HASH = "e43431d317651d08b12cca7eea5b574910208163f952bc5584f98cb70dfdae72"
CURRENT_V59_BEHAVIOR_HASH = "76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67"
DEC28_OPENING_EQUITY_USD = 93_005.28
DEC29_PREOPEN_EQUITY_USD = 93_514.66
JEV_INPUT_USD_PER_MILLION_TOKENS = 0.042
TAF_RESUMED_STRESS_DATE = "2027-01-04"
COST_GRID_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
BENCHMARK_BOOTSTRAP_DRAWS = 5_000
BENCHMARK_BOOTSTRAP_SEED = 20261229

V59_CONTROL_IDENTITY: dict[str, Any] = {
    "deployedRevision": DEPLOYED_BASELINE_REVISION,
    "strategyName": "jev",
    "schemaVersion": "bayn.jev.protocol.v59",
    "admissionMode": "RECONCILED_BASKET_VETO_ONLY",
    "strategyProtocolHash": CURRENT_V59_PROTOCOL_HASH,
    "strategyParameterHash": CURRENT_V59_PARAMETER_HASH,
    "strategyBehaviorHash": CURRENT_V59_BEHAVIOR_HASH,
    "riskPolicy": "bayn.execution-risk-policy.v7",
    "riskEnvelope": {
        "maxGrossExposureUsd": 232_264,
        "maxNetExposureUsd": 154_873,
        "maxOrderAndSymbolUsd": 139_358,
        "maxDailyLossUsd": 4_000,
        "maxDrawdownUsd": 10_000,
        "maxPositions": 4,
    },
    "inferenceFloorUsdPerMillionInputTokens": JEV_INPUT_USD_PER_MILLION_TOKENS,
    "tafResumedStressDate": TAF_RESUMED_STRESS_DATE,
}

PER_DATE_CSV_COLUMNS: tuple[str, ...] = (
    "panel",
    "mode",
    "date",
    "complete",
    "trades",
    "grossUsd",
    "feesEffectiveUsd",
    "fees2027TafStressUsd",
    "turnoverUsd",
    "net0bpUsd",
    "net2bpUsd",
    "net3bpUsd",
    "net5bpUsd",
    "net10bpUsd",
    "net3bp2027TafUsd",
)


@dataclass(frozen=True)
class PerDateRow:
    panel: str
    mode: str
    date: str
    complete: bool
    trades: int
    gross_usd: float
    fees_effective_usd: float
    fees_2027_taf_stress_usd: float
    turnover_usd: float
    net_0bp_usd: float
    net_2bp_usd: float
    net_3bp_usd: float
    net_5bp_usd: float
    net_10bp_usd: float
    net_3bp_2027_taf_usd: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "panel": self.panel,
            "mode": self.mode,
            "date": self.date,
            "complete": self.complete,
            "trades": self.trades,
            "grossUsd": round(self.gross_usd, 6),
            "feesEffectiveUsd": round(self.fees_effective_usd, 6),
            "fees2027TafStressUsd": round(self.fees_2027_taf_stress_usd, 6),
            "turnoverUsd": round(self.turnover_usd, 6),
            "net0bpUsd": round(self.net_0bp_usd, 6),
            "net2bpUsd": round(self.net_2bp_usd, 6),
            "net3bpUsd": round(self.net_3bp_usd, 6),
            "net5bpUsd": round(self.net_5bp_usd, 6),
            "net10bpUsd": round(self.net_10bp_usd, 6),
            "net3bp2027TafUsd": round(self.net_3bp_2027_taf_usd, 6),
        }


def compute_triple_target(mean_net_usd: float | None) -> float | None:
    """Return 3x target strictly for finite positive baselines; None otherwise."""
    if mean_net_usd is None or not math.isfinite(mean_net_usd) or mean_net_usd <= 0.0:
        return None
    return round(3.0 * mean_net_usd, 6)


def compute_multiple_vs_control(candidate_mean_usd: float, control_mean_usd: float) -> float | None:
    """Return candidate/control ratio strictly when control mean is finite and positive."""
    if not math.isfinite(candidate_mean_usd) or not math.isfinite(control_mean_usd) or control_mean_usd <= 0.0:
        return None
    return round(candidate_mean_usd / control_mean_usd, 6)


def trade_2027_taf_stress_fee(trade: TradeRecord) -> float:
    """Re-price a simulated round trip using the 2027 resumed FINRA TAF schedule."""
    direction = 1 if trade.side == "LONG" else -1
    entry_notional = trade.entry_price * trade.shares
    exit_notional = trade.exit_price * trade.shares
    return calculate_effective_regulatory_fees(
        trade.shares,
        entry_notional,
        exit_notional,
        direction,
        TAF_RESUMED_STRESS_DATE,
    )


def build_per_date_rows(panel: str, mode: str, out: ArmReplayOutput) -> list[PerDateRow]:
    incomplete_set = set(out.incomplete_sessions)
    trades_by_date: dict[str, list[TradeRecord]] = defaultdict(list)
    for tr in out.trades:
        trades_by_date[tr.session_date].append(tr)

    rows: list[PerDateRow] = []
    for d in out.dates:
        complete = d not in incomplete_set
        if not complete:
            rows.append(
                PerDateRow(
                    panel=panel,
                    mode=mode,
                    date=d,
                    complete=False,
                    trades=0,
                    gross_usd=0.0,
                    fees_effective_usd=0.0,
                    fees_2027_taf_stress_usd=0.0,
                    turnover_usd=0.0,
                    net_0bp_usd=0.0,
                    net_2bp_usd=0.0,
                    net_3bp_usd=0.0,
                    net_5bp_usd=0.0,
                    net_10bp_usd=0.0,
                    net_3bp_2027_taf_usd=0.0,
                )
            )
            continue
        day_trades = trades_by_date.get(d, ())
        gross = float(out.daily_gross.get(d, 0.0))
        fees_eff = float(out.daily_fees.get(d, 0.0))
        fees_2027 = sum(trade_2027_taf_stress_fee(tr) for tr in day_trades)
        turnover = float(out.daily_turnover.get(d, 0.0))
        rows.append(
            PerDateRow(
                panel=panel,
                mode=mode,
                date=d,
                complete=True,
                trades=len(day_trades),
                gross_usd=gross,
                fees_effective_usd=fees_eff,
                fees_2027_taf_stress_usd=fees_2027,
                turnover_usd=turnover,
                net_0bp_usd=gross - fees_eff,
                net_2bp_usd=gross - fees_eff - turnover * 2.0 / 10_000.0,
                net_3bp_usd=gross - fees_eff - turnover * 3.0 / 10_000.0,
                net_5bp_usd=gross - fees_eff - turnover * 5.0 / 10_000.0,
                net_10bp_usd=gross - fees_eff - turnover * 10.0 / 10_000.0,
                net_3bp_2027_taf_usd=gross - fees_2027 - turnover * 3.0 / 10_000.0,
            )
        )
    return rows


def _concentration_from_trades(trades: Sequence[TradeRecord]) -> dict[str, Any]:
    by_symbol: dict[str, float] = defaultdict(float)
    for tr in trades:
        by_symbol[tr.symbol] += tr.gross_pnl_usd
    if not by_symbol:
        return {
            "symbolsTraded": 0,
            "topSymbol": None,
            "topSymbolGrossUsd": None,
            "grossExTopSymbolUsd": 0.0,
        }
    top_sym, top_gross = max(by_symbol.items(), key=lambda kv: (kv[1], kv[0]))
    total_gross = sum(by_symbol.values())
    return {
        "symbolsTraded": len(by_symbol),
        "topSymbol": top_sym,
        "topSymbolGrossUsd": round(top_gross, 4),
        "grossExTopSymbolUsd": round(total_gross - top_gross, 4),
    }


def summarize_per_date_rows(
    rows: Sequence[PerDateRow],
    trades: Sequence[TradeRecord],
    *,
    block_len: int = BOOTSTRAP_BLOCK_LEN,
    n_draws: int = BENCHMARK_BOOTSTRAP_DRAWS,
    seed: int = BENCHMARK_BOOTSTRAP_SEED,
) -> dict[str, Any]:
    complete_rows = [r for r in rows if r.complete]
    complete_dates = {r.date for r in complete_rows}
    scored_trades = [tr for tr in trades if tr.session_date in complete_dates]
    n_sched = len(rows)
    n_comp = len(complete_rows)
    n_inc = n_sched - n_comp
    series_map = {
        "0bp": [r.net_0bp_usd for r in complete_rows],
        "2bp": [r.net_2bp_usd for r in complete_rows],
        "3bp": [r.net_3bp_usd for r in complete_rows],
        "5bp": [r.net_5bp_usd for r in complete_rows],
        "10bp": [r.net_10bp_usd for r in complete_rows],
        "3bp2027Taf": [r.net_3bp_2027_taf_usd for r in complete_rows],
    }

    cost_grid: dict[str, Any] = {}
    for label, vals in series_map.items():
        if not vals:
            cost_grid[label] = {
                "meanNetUsd": None,
                "totalNetUsd": None,
                "winRate": None,
                "maxDrawdownUsd": None,
                "worstSessionUsd": None,
                "bestSessionUsd": None,
                "netExTopDayMeanUsd": None,
                "blockBootstrapCi95Usd": None,
                "tripleTargetUsd": None,
            }
            continue
        tot = sum(vals)
        mean = tot / len(vals)
        best = max(vals)
        worst = min(vals)
        ex_top_mean = (tot - best) / (len(vals) - 1) if len(vals) > 1 else None
        ci = circular_block_bootstrap_ci(vals, block_len=block_len, n_draws=n_draws, seed=seed)
        cost_grid[label] = {
            "meanNetUsd": round(mean, 4),
            "totalNetUsd": round(tot, 4),
            "winRate": round(sum(v > 0.0 for v in vals) / len(vals), 4),
            "maxDrawdownUsd": round(max_drawdown_usd(vals), 4),
            "worstSessionUsd": round(worst, 4),
            "bestSessionUsd": round(best, 4),
            "netExTopDayMeanUsd": round(ex_top_mean, 4) if ex_top_mean is not None else None,
            "blockBootstrapCi95Usd": (
                {"low": round(ci["ci95Low"], 4), "high": round(ci["ci95High"], 4)} if ci is not None else None
            ),
            "tripleTargetUsd": compute_triple_target(mean),
        }

    return {
        "scheduledSessions": n_sched,
        "completeSessions": n_comp,
        "incompleteSessions": n_inc,
        "trades": sum(r.trades for r in complete_rows),
        "grossUsd": round(sum(r.gross_usd for r in complete_rows), 4),
        "feesEffectiveUsd": round(sum(r.fees_effective_usd for r in complete_rows), 4),
        "fees2027TafStressUsd": round(sum(r.fees_2027_taf_stress_usd for r in complete_rows), 4),
        "turnoverUsd": round(sum(r.turnover_usd for r in complete_rows), 4),
        "concentration": _concentration_from_trades(scored_trades),
        "costGrid": cost_grid,
    }


def compare_candidate_to_control(
    control_rows: Sequence[Mapping[str, Any]],
    candidate_rows: Sequence[Mapping[str, Any]],
    *,
    cost_key: str = "net3bpUsd",
    block_len: int = BOOTSTRAP_BLOCK_LEN,
    n_draws: int = BENCHMARK_BOOTSTRAP_DRAWS,
    seed: int = BENCHMARK_BOOTSTRAP_SEED,
) -> dict[str, Any]:
    """Compare candidate vs control on identical date calendars including idle/loss sessions."""
    ctrl_by_date: dict[str, Mapping[str, Any]] = {}
    for row in control_rows:
        d = str(row["date"])
        if d in ctrl_by_date:
            raise ValueError(f"Duplicate control session date: {d}")
        ctrl_by_date[d] = row

    cand_by_date: dict[str, Mapping[str, Any]] = {}
    for row in candidate_rows:
        d = str(row["date"])
        if d in cand_by_date:
            raise ValueError(f"Duplicate candidate session date: {d}")
        cand_by_date[d] = row

    if set(ctrl_by_date.keys()) != set(cand_by_date.keys()):
        only_ctrl = sorted(set(ctrl_by_date.keys()) - set(cand_by_date.keys()))
        only_cand = sorted(set(cand_by_date.keys()) - set(ctrl_by_date.keys()))
        raise ValueError(f"Mismatched date calendars: onlyControl={only_ctrl[:5]} onlyCandidate={only_cand[:5]}")

    dates = sorted(ctrl_by_date.keys())
    paired_dates = [d for d in dates if bool(ctrl_by_date[d]["complete"]) and bool(cand_by_date[d]["complete"])]
    if not paired_dates:
        return {
            "costKey": cost_key,
            "scheduledSessions": len(dates),
            "pairedCompleteSessions": 0,
            "controlMeanUsd": None,
            "candidateMeanUsd": None,
            "deltaMeanUsd": None,
            "deltaTotalUsd": None,
            "multipleVsControl": None,
            "pairedCi95Usd": None,
            "pairedBlockSignFlipP": None,
            "maxDrawdownDeltaUsd": None,
        }

    ctrl_vals = [float(ctrl_by_date[d][cost_key]) for d in paired_dates]
    cand_vals = [float(cand_by_date[d][cost_key]) for d in paired_dates]
    diffs = [c - b for c, b in zip(cand_vals, ctrl_vals, strict=True)]
    ctrl_mean = sum(ctrl_vals) / len(ctrl_vals)
    cand_mean = sum(cand_vals) / len(cand_vals)
    delta_total = sum(diffs)
    delta_mean = delta_total / len(diffs)
    ci = circular_block_bootstrap_ci(diffs, block_len=block_len, n_draws=n_draws, seed=seed)
    p_val = paired_block_sign_flip_p(diffs, block_len=block_len, n_draws=n_draws, seed=seed)
    ctrl_dd = max_drawdown_usd(ctrl_vals)
    cand_dd = max_drawdown_usd(cand_vals)
    return {
        "costKey": cost_key,
        "scheduledSessions": len(dates),
        "pairedCompleteSessions": len(paired_dates),
        "controlMeanUsd": round(ctrl_mean, 4),
        "candidateMeanUsd": round(cand_mean, 4),
        "deltaMeanUsd": round(delta_mean, 4),
        "deltaTotalUsd": round(delta_total, 4),
        "multipleVsControl": compute_multiple_vs_control(cand_mean, ctrl_mean),
        "pairedCi95Usd": {"low": round(ci["low"], 4), "high": round(ci["high"], 4)} if ci is not None else None,
        "pairedBlockSignFlipP": round(p_val, 6),
        "maxDrawdownDeltaUsd": round(cand_dd - ctrl_dd, 4),
    }


def _verify_private_dir(directory: Path) -> str:
    """Verify READY and SHA256SUMS inside a private diagnostic bundle without leaking paths/IDs."""
    sums_path = directory / "SHA256SUMS"
    if not sums_path.is_file():
        raise ValueError(f"Missing SHA256SUMS in {directory.name}")
    sums_bytes = sums_path.read_bytes()
    sums_sha = hashlib.sha256(sums_bytes).hexdigest()
    ready_path = directory / "READY"
    if ready_path.is_file():
        ready_text = ready_path.read_text("utf-8").strip().split()
        if ready_text and ready_text[0] != sums_sha:
            raise ValueError(f"READY digest mismatch in {directory.name}")
    for line in sums_bytes.decode("utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        expected, rel = line.split(None, 1)
        target = directory / rel.lstrip("*")
        actual = hashlib.sha256(target.read_bytes()).hexdigest()
        if actual != expected:
            raise ValueError(f"SHA-256 mismatch for {rel} in {directory.name}")
    return sums_sha


def summarize_dec21_24_diagnostic(current_dir: Path) -> dict[str, Any]:
    sums_sha = _verify_private_dir(current_dir)
    inv: dict[str, float] = defaultdict(float)
    open_rt: dict[str, dict[str, Any]] = {}
    day_gross: dict[str, float] = defaultdict(float)
    sym_gross: dict[str, float] = defaultdict(float)
    day_rts: Counter[str] = Counter()
    with (current_dir / "paper.csv").open(encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            sym = row["symbol"]
            day = row["fill_utc"][:10]
            qty = float(row["shares"])
            px = float(row["price_usd"])
            signed = qty if row["side"] == "BUY" else -qty
            prev = inv[sym]
            nxt = round(prev + signed, 6)
            if prev == 0.0:
                open_rt[sym] = {"day": day, "side": "LONG" if signed > 0 else "SHORT", "cost": qty * px, "exit": 0.0}
            elif (prev > 0) == (signed > 0):
                open_rt[sym]["cost"] += qty * px
            else:
                open_rt[sym]["exit"] += qty * px
                if nxt == 0.0:
                    rt = open_rt.pop(sym)
                    sign = 1.0 if rt["side"] == "LONG" else -1.0
                    g = sign * (rt["exit"] - rt["cost"])
                    day_gross[rt["day"]] += g
                    sym_gross[sym] += g
                    day_rts[rt["day"]] += 1
            inv[sym] = nxt
    dates = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]
    return {
        "basis": "HISTORICAL_PAPER_DIAGNOSTIC_MIXED_V59",
        "sha256SumsDigest": sums_sha,
        "dates": [{"date": d, "roundTrips": int(day_rts[d]), "grossUsd": round(day_gross[d], 2)} for d in dates],
        "totalGrossUsd": round(sum(day_gross.values()), 2),
        "grossBySymbolUsd": {k: round(v, 2) for k, v in sorted(sym_gross.items())},
    }


def summarize_dec28_diagnostic(session_dir: Path) -> dict[str, Any]:
    sums_sha = _verify_private_dir(session_dir)
    trades: dict[int, dict[str, Any]] = defaultdict(
        lambda: {"symbol": "", "buy_micros": 0, "sell_micros": 0, "fills": 0}
    )
    with (session_dir / "fills.psv").open(encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="|"):
            n = int(row["n"])
            qty = int(row["qty_atoms"])
            px = int(row["price_atoms"])
            notional_micros = (qty * px) // 1_000_000_000_000
            trades[n]["symbol"] = row["symbol"]
            trades[n]["fills"] += 1
            if row["side"] == "BUY":
                trades[n]["buy_micros"] += notional_micros
            else:
                trades[n]["sell_micros"] += notional_micros
    per_trade = []
    tot_micros = 0
    for n in sorted(trades):
        t = trades[n]
        g_micros = t["sell_micros"] - t["buy_micros"]
        tot_micros += g_micros
        per_trade.append(
            {
                "tradeNumber": n,
                "symbol": t["symbol"],
                "fills": t["fills"],
                "grossUsd": round(g_micros / 1_000_000.0, 2),
            }
        )
    return {
        "basis": "HISTORICAL_PAPER_DIAGNOSTIC_CURRENT_V59",
        "sha256SumsDigest": sums_sha,
        "date": "2026-12-28",
        "roundTrips": len(per_trade),
        "fills": sum(t["fills"] for t in trades.values()),
        "totalGrossUsd": round(tot_micros / 1_000_000.0, 2),
        "trades": per_trade,
        "note": "Gross before posted broker fees and Jev tariff; broker observation outage affected wave-1 exits.",
    }


def evaluate_v59_control_panels(
    *,
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = DEFAULT_HFT_VAULT,
    equity_usd: float = DEC29_PREOPEN_EQUITY_USD,
    current_dir: Path | None = None,
    session_dir: Path | None = None,
    include_5m_dev: bool = True,
) -> tuple[dict[str, Any], list[PerDateRow]]:
    digests = verify_vaults(bundle_dir, hft_dir)
    sip_5m_path = bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_1623_path = bundle_dir / "sip-multiyear/calendar_2016_2023.json"
    sip_1m_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"

    s_dev_1m = load_sip_1m_pre2026_sessions(sip_1m_path, cal_2426_path, end_date_exclusive="2026-01-01")
    s_test_raw = load_sip_1m_sessions_range(
        sip_1m_path, cal_2426_path, start_date_inclusive="2026-01-01", end_date_exclusive="2027-01-01"
    )
    iex_dates = frozenset(
        d.date().isoformat() for d in _get_exchange_calendar().sessions_in_range("2026-08-25", "2026-12-18")
    )
    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(iex_1m_path)
    close_mins_iex = resolve_session_close_minutes(sorted(iex_dates))
    iex_sessions = build_xenon_sessions_from_rth_bars(rth_bars, close_mins_iex)
    hft_scored = frozenset(d for d in iex_dates if d >= "2026-11-16" and d != HFT_MISSING_QUOTE_DATE)
    q_panels, t_panels = load_hft_5s_panels_for_dates(hft_dir, XENON_CANDIDATE_SYMBOLS, hft_scored)

    panel_specs = [
        ("DEV_SIP_1M_2024_2025", "SIMULATION_DEVELOPMENT", s_dev_1m, None, None, None),
        (
            "CHRON_TEST_SIP_1M_2026",
            "SIMULATION_CHRONOLOGICAL_TEST_NOT_UNSEEN",
            [*s_dev_1m[-WARMUP_SESSIONS:], *s_test_raw],
            frozenset(s.date for s in s_test_raw),
            None,
            None,
        ),
        ("CHRON_TEST_IEX_1M_2026", "SIMULATION_DIAGNOSTIC_INCOMPLETE", iex_sessions, iex_dates, None, None),
        ("CHRON_TEST_HFT_5S_2026", "SIMULATION_DIAGNOSTIC_INCOMPLETE", iex_sessions, hft_scored, q_panels, t_panels),
    ]

    all_rows: list[PerDateRow] = []
    panels: dict[str, Any] = {}
    for panel_name, basis, sessions, scored_dates, qp, tp in panel_specs:
        modes: dict[str, Any] = {}
        for mode_label, single_flag in (("mleg", False), ("1ord", True)):
            out = replay_arm_1m(
                sessions,
                "A2_ROLLING_CURRENT",
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=single_flag,
                q_panels=qp,
                t_panels=tp,
            )
            p_rows = build_per_date_rows(panel_name, mode_label, out)
            all_rows.extend(p_rows)
            modes[mode_label] = summarize_per_date_rows(p_rows, out.trades)
            modes[mode_label]["rejections"] = dict(sorted(out.rejections.items()))
        panels[panel_name] = {"basis": basis, "modes": modes}

    dev_5m: dict[str, Any] | None = None
    if include_5m_dev:
        s_5m = load_sip_5m_dev_sessions(sip_5m_path, cal_1623_path)
        dev_5m = {
            "basis": "SIMULATION_DEVELOPMENT_STANDALONE_5M",
            "rolling3bp": replay_5m_standalone(s_5m, variant="rolling", equity_usd=equity_usd),
        }

    report: dict[str, Any] = {
        "schemaVersion": "bayn.v59-control-benchmark.v1",
        "controlIdentity": V59_CONTROL_IDENTITY,
        "equityUsd": equity_usd,
        "vaultDigests": digests,
        "panels": panels,
        "dev5mStandalone2016_2023": dev_5m,
        "diagnostics": {},
        "limitations": [
            "Simulation panels run deterministic A2_ROLLING_CURRENT without matched historical jev-1.16.0 vetoes.",
            "CHRON_TEST_SIP_1M_2026 is not globally unseen; prior studies inspected 2026 dates.",
            (
                "CHRON_TEST_IEX_1M_2026 and CHRON_TEST_HFT_5S_2026 have high incomplete-session counts; "
                "do not use complete-only means as unbiased headline estimates."
            ),
            "Never compute a 3x multiple on a nonpositive baseline; report paired delta USD per eligible session.",
            (
                "External DATA, INFRASTRUCTURE, RESEARCH, and actual invoiced INFERENCE bills "
                "are not imported in Bayn Postgres."
            ),
        ],
    }
    if current_dir is not None and current_dir.is_dir():
        report["diagnostics"]["dec21To24MixedPaper"] = summarize_dec21_24_diagnostic(current_dir)
    if session_dir is not None and session_dir.is_dir():
        report["diagnostics"]["dec28CurrentPaper"] = summarize_dec28_diagnostic(session_dir)
    return report, all_rows


def write_per_date_csv(rows: Sequence[PerDateRow], csv_path: Path) -> None:
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=PER_DATE_CSV_COLUMNS)
        writer.writeheader()
        for row in rows:
            writer.writerow(row.to_dict())


def render_markdown_summary(report: Mapping[str, Any]) -> str:
    lines = [
        "# Bayn Jev/Xenon v59 Common Control Benchmark",
        "",
        f"- Deployed revision: `{report['controlIdentity']['deployedRevision']}`",
        f"- Strategy protocol hash: `{report['controlIdentity']['strategyProtocolHash']}`",
        f"- Reference equity: `${report['equityUsd']:,.2f}`",
        "",
        (
            "| Panel | Mode | Basis | Complete / Scheduled | Trades | 0 bp/d | 2 bp/d | 3 bp/d | "
            "5 bp/d | 10 bp/d | 3 bp + 2027 TAF/d | Max DD (3 bp) | 3x Target (3 bp) |"
        ),
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]

    def _fmt(v: float | None) -> str:
        return "N/A" if v is None else f"${v:+,.2f}"

    for panel_name, panel in report["panels"].items():
        for mode_label, m in panel["modes"].items():
            cg = m["costGrid"]
            t3 = cg["3bp"]["tripleTargetUsd"]
            dd3 = cg["3bp"]["maxDrawdownUsd"]
            dd3_str = "N/A" if dd3 is None else f"${dd3:,.2f}"
            lines.append(
                f"| `{panel_name}` | `{mode_label}` | `{panel['basis']}` | "
                f"{m['completeSessions']}/{m['scheduledSessions']} | {m['trades']} | "
                f"{_fmt(cg['0bp']['meanNetUsd'])} | {_fmt(cg['2bp']['meanNetUsd'])} | "
                f"{_fmt(cg['3bp']['meanNetUsd'])} | {_fmt(cg['5bp']['meanNetUsd'])} | "
                f"{_fmt(cg['10bp']['meanNetUsd'])} | {_fmt(cg['3bp2027Taf']['meanNetUsd'])} | "
                f"{dd3_str} | "
                f"{_fmt(t3)} |"
            )
    return "\n".join(lines) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Bayn Jev/Xenon v59 common profitability control benchmark.")
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--equity-usd", type=float, default=DEC29_PREOPEN_EQUITY_USD)
    parser.add_argument("--current-dir", type=Path, default=None)
    parser.add_argument("--session-dir", type=Path, default=None)
    parser.add_argument("--skip-5m-dev", action="store_true")
    parser.add_argument("--json-out", type=Path, required=True)
    parser.add_argument("--csv-out", type=Path, required=True)
    parser.add_argument("--md-out", type=Path, default=None)
    args = parser.parse_args(argv)

    report, rows = evaluate_v59_control_panels(
        bundle_dir=args.bundle_dir,
        hft_dir=args.hft_dir,
        equity_usd=args.equity_usd,
        current_dir=args.current_dir,
        session_dir=args.session_dir,
        include_5m_dev=not args.skip_5m_dev,
    )
    args.json_out.parent.mkdir(parents=True, exist_ok=True)
    args.json_out.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    write_per_date_csv(rows, args.csv_out)
    if args.md_out is not None:
        args.md_out.parent.mkdir(parents=True, exist_ok=True)
        args.md_out.write_text(render_markdown_summary(report), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
