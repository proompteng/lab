from __future__ import annotations

import json
import subprocess
from pathlib import Path

from bayn_research.jev.paired_twap_strategy import (
    CASH_COLLATERAL_PAIRED_TWAP_POLICY,
    MICROS,
    V53_PAIRED_TWAP_POLICY,
    calculate_paired_twap_fees_micros,
    paired_twap_policy_hash,
    simulate_paired_twap_session,
)

EQ0 = 92_905_770_000


def _make_bar(price: float, volume: int = 100_000, low: float | None = None) -> tuple[int, int, int, int, int]:
    px = round(price * MICROS)
    lo = px if low is None else round(low * MICROS)
    return (px, px, lo, px, volume)


def _build_synthetic_universe(minutes: int = 390):
    symbols = ["NVDA", "AMD", "AAPL", "MSFT"]
    prior_close = {s: 100 * MICROS for s in symbols}
    prices = {
        "NVDA": (105.0, 108.0, 108.0, 106.0),
        "AMD": (102.0, 103.0, 103.0, 101.0),
        "AAPL": (99.0, 97.0, 97.0, 99.0),
        "MSFT": (96.0, 94.0, 94.0, 96.0),
    }
    bars: dict[str, dict[int, tuple[int, int, int, int, int]]] = {}
    for sym in symbols:
        am_sig, am_exit, pm_sig, pm_exit = prices[sym]
        m_map = {m: _make_bar(am_sig) for m in range(minutes)}
        for m in range(118, minutes):
            m_map[m] = _make_bar(am_exit)
        for m in range(334, min(383, minutes)):
            m_map[m] = _make_bar(pm_sig)
        for m in range(383, minutes):
            m_map[m] = _make_bar(pm_exit)
        bars[sym] = m_map
    return symbols, prior_close, bars


def test_ts_python_hash_parity_on_shared_synthetic_fixture() -> None:
    symbols, prior_close, bars = _build_synthetic_universe(390)
    py_res = simulate_paired_twap_session(
        date="2026-10-15",
        opening_equity_micros=EQ0,
        session_length_minutes=390,
        symbols=symbols,
        prior_close_by_symbol_micros=prior_close,
        trigger_bars_by_symbol=bars,
        execution_bars_by_symbol=bars,
        policy=V53_PAIRED_TWAP_POLICY,
    )

    bayn_dir = Path(__file__).resolve().parents[2]
    ts_script = """
import { Result } from 'effect'
import {
  cashCollateralPairedTwapPolicy,
  pairedTwapPolicyHash,
  simulatePairedTwapSession,
  v53PairedTwapPolicy,
} from './src/jev/paired-twap-policy.ts'
const M = 1_000_000n
const mk = (p) => {
  const x = BigInt(Math.round(p * 1_000_000)).toString()
  return { openMicros: x, highMicros: x, lowMicros: x, closeMicros: x, volume: '100000' }
}
const symbols = ['NVDA', 'AMD', 'AAPL', 'MSFT']
const priorClose = new Map(symbols.map((s) => [s, 100n * M]))
const prices = {
  NVDA: [105, 108, 108, 106],
  AMD: [102, 103, 103, 101],
  AAPL: [99, 97, 97, 99],
  MSFT: [96, 94, 94, 96],
}
const bars = new Map()
for (const s of symbols) {
  const [amS, amE, pmS, pmE] = prices[s]
  const map = new Map()
  for (let m = 0; m < 390; m += 1) map.set(m, mk(amS))
  for (let m = 118; m < 390; m += 1) map.set(m, mk(amE))
  for (let m = 334; m < 383; m += 1) map.set(m, mk(pmS))
  for (let m = 383; m < 390; m += 1) map.set(m, mk(pmE))
  bars.set(s, map)
}
const out = Result.getOrThrow(simulatePairedTwapSession({
  date: '2026-10-15',
  openingEquityMicros: 92_905_770_000n,
  sessionLengthMinutes: 390,
  symbols,
  priorCloseBySymbolMicros: priorClose,
  triggerBarsBySymbol: bars,
  executionBarsBySymbol: bars,
  policy: v53PairedTwapPolicy,
}))
console.log(JSON.stringify({
  h180: Result.getOrThrow(pairedTwapPolicyHash(v53PairedTwapPolicy)),
  h133: Result.getOrThrow(pairedTwapPolicyHash(cashCollateralPairedTwapPolicy)),
  receipt: out.receipt,
}))
"""
    proc = subprocess.run(
        ["bun", "-e", ts_script],
        cwd=bayn_dir,
        check=True,
        capture_output=True,
        text=True,
    )
    ts_data = json.loads(proc.stdout)
    assert paired_twap_policy_hash(V53_PAIRED_TWAP_POLICY) == ts_data["h180"]
    assert paired_twap_policy_hash(CASH_COLLATERAL_PAIRED_TWAP_POLICY) == ts_data["h133"]
    assert py_res["receipt"] == ts_data["receipt"]


def test_causality_and_half_day_skip() -> None:
    symbols, prior_close, bars = _build_synthetic_universe(390)
    mutated = {
        s: {m: (_make_bar(500.0, 999_999) if m > 14 else b) for m, b in m_map.items()} for s, m_map in bars.items()
    }
    base = simulate_paired_twap_session(
        date="2026-10-15",
        opening_equity_micros=EQ0,
        session_length_minutes=390,
        symbols=symbols,
        prior_close_by_symbol_micros=prior_close,
        trigger_bars_by_symbol=bars,
        execution_bars_by_symbol=bars,
    )
    mut = simulate_paired_twap_session(
        date="2026-10-15",
        opening_equity_micros=EQ0,
        session_length_minutes=390,
        symbols=symbols,
        prior_close_by_symbol_micros=prior_close,
        trigger_bars_by_symbol=mutated,
        execution_bars_by_symbol=mutated,
    )
    base_am = [(t["symbol"], t["side"], t["shares"], t["entryPriceMicros"]) for t in base["trades"][:4]]
    mut_am = [(t["symbol"], t["side"], t["shares"], t["entryPriceMicros"]) for t in mut["trades"][:4]]
    assert base_am == mut_am

    hd_symbols, hd_pc, hd_bars = _build_synthetic_universe(210)
    hd = simulate_paired_twap_session(
        date="2026-11-27",
        opening_equity_micros=EQ0,
        session_length_minutes=210,
        symbols=hd_symbols,
        prior_close_by_symbol_micros=hd_pc,
        trigger_bars_by_symbol=hd_bars,
        execution_bars_by_symbol=hd_bars,
    )
    assert any(t["sleeve"] == "MORNING_GAP_CONTINUATION" for t in hd["trades"])
    assert not any(t["sleeve"] == "FINAL_HOUR_REVERSION" for t in hd["trades"])


def test_paired_volume_cap_and_leg_stop_halt() -> None:
    symbols, prior_close, bars = _build_synthetic_universe(390)
    for m in range(20):
        bars["NVDA"][m] = _make_bar(105.0, volume=100)
    res = simulate_paired_twap_session(
        date="2026-10-15",
        opening_equity_micros=EQ0,
        session_length_minutes=390,
        symbols=symbols,
        prior_close_by_symbol_micros=prior_close,
        trigger_bars_by_symbol=bars,
        execution_bars_by_symbol=bars,
    )
    pair0 = [t for t in res["trades"] if t["sleeve"] == "MORNING_GAP_CONTINUATION" and t["pairIndex"] == 0]
    long_leg = next(t for t in pair0 if t["side"] == "LONG")
    assert int(long_leg["shares"]) == 30

    symbols2, pc2, bars2 = _build_synthetic_universe(390)
    bars2["NVDA"][25] = _make_bar(105.0, low=98.0)
    for m in range(26, 130):
        bars2["NVDA"][m] = _make_bar(98.0)
    halted = simulate_paired_twap_session(
        date="2026-10-15",
        opening_equity_micros=EQ0,
        session_length_minutes=390,
        symbols=symbols2,
        prior_close_by_symbol_micros=pc2,
        trigger_bars_by_symbol=bars2,
        execution_bars_by_symbol=bars2,
    )
    assert halted["receipt"]["legStops"] >= 1
    assert halted["receipt"]["halts"] == 1
    assert not any(t["sleeve"] == "FINAL_HOUR_REVERSION" for t in halted["trades"])


def test_effective_dated_q3_vs_q4_fees() -> None:
    q3 = calculate_paired_twap_fees_micros(
        date="2026-09-30",
        sell_notional_micros=50_000_000_000,
        sell_order_shares=[1_000],
        total_shares=2_000,
    )
    q4 = calculate_paired_twap_fees_micros(
        date="2026-10-01",
        sell_notional_micros=50_000_000_000,
        sell_order_shares=[1_000],
        total_shares=2_000,
    )
    assert q3["tafMicros"] == 200_000
    assert q4["tafMicros"] == 0
    assert q3["totalMicros"] - q4["totalMicros"] == 200_000
