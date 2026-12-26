"""Independent Quantitative Investigation of Rolling Xenon Economic Value.

Evaluates whether Rolling Xenon (bayn.jev.protocol.v59 P2_MID rolling 15m schedule)
adds durable, executable, cost-adjusted economic edge over retiring it (v2c_prenoon)
or replacing it with a simpler 1-DOF Noise-Area Breakout challenger.

Data panels (NOT globally unseen out-of-sample data):
  1. DEV_SIP_5M_2016_2023    (2016-01-04..2023-12-29, 2,012 sessions, standalone; development)
  2. DEV_SIP_1M_2024_2025    (2024-01-02..2025-12-31, 502 sessions, stacked + standalone; development)
  3. CHRON_TEST_SIP_1M_2026  (2026-01-02..2026-11-25, 227 sessions, causal warmup from 2025)
  4. CHRON_TEST_IEX_1M_2026  (2026-08-24..2026-12-18, 82 scored sessions, ClickHouse IEX 1m)
  5. CHRON_TEST_HFT_5S_2026  (2026-11-16..2026-12-18, 23 HFT-covered sessions excl. 2026-12-04)

Today's earlier study already examined Jan 2 to Dec 18, 2026, and Dec 21 workers studied
overlapping SIP, IEX, and quote panels. Those 2026 dates serve strictly as a chronological
test split within this experiment and cannot be described as globally unseen.

Note on deployed PAPER behavior: PRs #17572 and #17576 submit active Rolling PAPER orders;
`rolling-xenon-cost-shadow` (`services/bayn/src/jev/rolling-xenon-cost-shadow.ts`, read by
`tools/reports/scorecard/rolling-xenon-cost-shadow.ts`) is a reporting diagnostic only,
NOT a live execution gate.

Research-only module: never modifies live TypeScript, protocol hashes, migrations,
Argo CD manifests, Nix configs, credentials, or trading authority.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import zlib
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

import numpy as np
from scipy.stats import norm

from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _parse_utc_ms,
    _session_open_utc_ms,
    _sha256_file,
    _to_exact_int,
    _to_price_micros,
)
from bayn_research.jev.iex_starvation_recovery import (
    DEFAULT_CONSOLIDATED_ADV_USD_M,
    ShortLiquidityGateV2Observation,
    evaluate_short_liquidity_gate_v2,
)
from bayn_research.jev.jev_metalabel_calibration import (
    MinuteBar,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    load_iex_bars,
)
from bayn_research.jev.xenon_unseen_regime import (
    DEFAULT_XENON_V2D_POLICY,
    PRENOON_XENON_V2C_POLICY,
    XENON_CANDIDATE_SYMBOLS,
    XENON_SYMBOL_META,
    XenonBarInput,
    XenonIntradayCorePlanner,
    XenonOpenPosition,
    XenonPlannedEnterOrder,
    XenonPlannedExitOrder,
    XenonSessionData,
    XenonSessionStartInput,
    XenonSymbolMeta,
    _compute_session_end,
    _load_calendar_map,
    build_xenon_sessions_from_rth_bars,
    load_sip_1m_pre2026_sessions,
)

DEFAULT_COMPOUND_VAULT = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_VAULT = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
DEFAULT_PROOF_OUT = Path("/tmp/rolling-xenon-proof.txt")
DEFAULT_METRICS_OUT = Path("/tmp/rolling-xenon-metrics.json")

DEFAULT_EQUITY_USD = 92_905.77
CURRENT_EQUITY_USD = 93_005.28
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
HEADLINE_COST_BPS = 3.0
BOOTSTRAP_DRAWS = 10_000
BOOTSTRAP_BLOCK_LEN = 5
BOOTSTRAP_SEED = 20261224
DEC23_PAPER_CONTRIBUTION_USD = 395.10
DEC24_SAME_WINDOW_GROSS_LOSS_USD = -567.89
GRACE_MINUTES_V59 = 2
GRACE_ANTI_CHASE_MAX_DRIFT_BPS = 25.0
WARMUP_SESSIONS = 25
HFT_LATENCY_MS = 20_000
HFT_ANCHOR_DELAY_MS = 2_000
HFT_MAX_SPREAD_BPS = 5.0
HFT_ENTRY_LIMIT_OFFSET_BPS = 10.0
HFT_MISSING_QUOTE_DATE = "2026-12-04"

# Joint 2x2 omission design (Rolling x 10:00 QQQ W1B) & late-execution stress grids
JOINT_OMISSION_CELLS: tuple[str, ...] = (
    "J00_KEEP_ROLLING_KEEP_W1B",
    "J01_KEEP_ROLLING_OMIT_W1B",
    "J10_OMIT_ROLLING_KEEP_W1B",
    "J11_OMIT_ROLLING_OMIT_W1B",
)
JOINT_OMISSION_CONTROLS: tuple[str, ...] = (
    "CTRL_CASH_FLAT",
    "CTRL_ROLLING_ONLY",
    "CTRL_W1B_ONLY",
    "CTRL_BUY_HOLD_QQQ_INTRADAY",
)
LATE_EXECUTION_DELAYS_MINUTES: tuple[int, ...] = (0, 1, 2)
HFT_LATENCY_GRID_MS: tuple[int, ...] = (20_000, 45_000, 60_000)
EARLY_ROLLING_BEFORE_MINUTE = 120

# Exact rollingXenonSchedule constants from services/bayn/src/strategy/xenon-intraday-core/policy.ts
ROLLING_FIRST_MINUTE = 45
ROLLING_INTERVAL_MINUTES = 15
ROLLING_LOOKBACK_MINUTES = 30
ROLLING_MIN_MINUTES_BEFORE_FLATTEN = 30
P2_MID_EXIT_MINUTE = 329
HARD_FLAT_BEFORE_CLOSE_MINUTES = 5

# Noise-Area challenger constants (frozen strictly from DEV 2024-2025)
NOISE_AREA_LOOKBACK_SESSIONS = 20
NOISE_AREA_K_MULT = 1.5
NOISE_AREA_FIRST_MINUTE = 120
NOISE_AREA_LAST_MINUTE = 300
NOISE_AREA_STEP_MINUTES = 15
NOISE_AREA_STOP_BPS = 150.0

# Pruned strong-signal Rolling constants (2-DOF DEV-motivated comparator)
STRONG_MIN_RQ_BPS = 30.0
STRONG_ATR_MULT = 0.25
STRONG_MAX_MINUTE = 240

LOSO_SYMBOLS: tuple[str, ...] = ("NVDA", "SMH", "INTC", "AVGO", "QQQ")

ARM_NAMES: tuple[str, ...] = (
    "A0_RETIRE_OFF",
    "A1_FIXED_P2_M180",
    "A2_ROLLING_CURRENT",
    "A3_ROLLING_COST_GATED",
    "A4_ROLLING_STRONG_1X",
    "A5_NOISE_AREA_QQQ_K15",
    "A6_NOISE_AREA_QQQ_SMH_K15",
)
ArmName = Literal[
    "A0_RETIRE_OFF",
    "A1_FIXED_P2_M180",
    "A2_ROLLING_CURRENT",
    "A3_ROLLING_COST_GATED",
    "A4_ROLLING_STRONG_1X",
    "A5_NOISE_AREA_QQQ_K15",
    "A6_NOISE_AREA_QQQ_SMH_K15",
]

REQUIRED_COMPOUND_FILES: tuple[str, ...] = (
    "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz",
    "sip-multiyear/calendar_2016_2023.json",
    "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
    "sip-multiyear/calendar_2024_2026.json",
    "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
)
REQUIRED_HFT_FILES: tuple[str, ...] = (
    "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
    "hft_5s_trades_20261111_20261218.tsv.gz",
)


PRODUCTION_VS_MODEL_CONTRAST: dict[str, dict[str, str]] = {
    "allocationAndCadence": {
        "production": (
            "v59EquityPolicy (xenon-basket.ts:48-165, xenon-signals.ts:87-113,252-347, v47-equity-policy.ts:159-169) "
            "submits at most 1 funded order per decision minute with graceMinutes=2 and 25bp anti-chase "
            "(RECONCILE_ORIGIN_AND_TERMINAL_FILLS_V1) across m, m+1, m+2 under v56PortfolioRiskPolicy "
            "(maxPortfolioGrossWeightBps=25000, maxPortfolioNetDirectionalWeightBps=16670, "
            "maxAggregateOpenRiskBps=375, maxSameDirectionPerCluster=2, riskBudgetBps=167, "
            "hardHaltDrawdownBps=400, maxPerPositionWeightBps=15000). Real Dec 24 v59 PAPER admitted 3 "
            "overlapping Rolling legs from the SAME 10:16 ET opportunity across distinct cycles "
            "(10:16:01 NVDA, 10:16:31 SMH, 10:17:11 QQQ), overlapping to 12:44+ and losing -$567.89 gross."
        ),
        "model": (
            "Separates three distinct cadence models: (1) actual_v59_seq_grace (sequential 1-order/tick with "
            "graceMinutes=2, 25bp anti-chase, F3 imbalance/lastTick guard, F1 hedge-first guard, and Rolling "
            "multi-cycle fill up to 3 overlapping legs anchored to originating_minute), (2) single_order_proxy "
            "(grace_minutes=0, max 1 leg per window — control proxy only, NOT actual v59 behavior), and "
            "(3) multileg_simultaneous (simultaneous full-basket upper bound)."
        ),
        "impact": (
            "Single-order proxy understates real v59 same-window sequential multi-leg overlap risk (e.g., Dec 24 "
            "3-leg -$567.89 gross loss). Always evaluate policy survival on actual_v59_seq_grace separately from "
            "single_order_proxy."
        ),
    },
    "turnover": {
        "production": (
            "Bounded by sequential 1-order/min grace fills (with 25bp XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS), "
            "Jev VETO_ONLY rejections, trade-anchored/short-liquidity rejections, session-long post-stop cooldown "
            "(session-stop-cooldown.ts), and v56PortfolioRiskPolicy caps."
        ),
        "model": (
            "1m panels enforce session-long post-stop cooldown but omit Jev vetoes, quote/spread/short-liquidity "
            "rejections, and portfolio risk halts (upper bound on turnover). HFT 5s enforces spread/limit/depth/"
            "short-liquidity rejections (fillRate=0.24), reducing absolute fills."
        ),
        "impact": (
            "Modeled 1m turnover multiplier (~2.1-2.4x vs A0) measures uncapped signal turnover; realized PAPER "
            "turnover can be materially lower when live filters reject entries."
        ),
    },
    "jevAdmission": {
        "production": (
            "protocol-schema.ts:164-190 and xenon-basket.ts:65,92-101 require READY/RECEIVED jev-1.16.0 responses "
            "under admission='VETO_ONLY' (RED_FLAG_VETO, UNREADABLE_CHART, REGIME_EXHAUSTION, TWO_PEAKS) plus "
            "STRICT_HEDGE_PRESERVING basket reconciliation."
        ),
        "model": (
            "Runs deterministically WITHOUT matched jev-1.16.0 Rolling replies (none exist in local NVMe vaults). "
            "Reports break-even veto-lift hurdles instead."
        ),
        "impact": (
            "Losses here cannot be directly attributed to deployed v59 + jev-1.16.0 PAPER trading without matched "
            "Jev receipts; Jev would need to isolate strongly negative-gross trades to clear 6bp round-trip costs."
        ),
    },
    "fillsAndPricing": {
        "production": (
            "xenon-orders.ts:292-450 uses v59_bundle_l1_l2t10_l3_g2: trade-anchored entry limit (10bp offset) "
            "with wide-IEX-spread recovery when a fresh trade exists, or tight fresh quote fallback; 25bp grace "
            "anti-chase; evaluateShortLiquidityGateV2 + equityShortIsEligible; protective stop-limit + 1500bp "
            "safety take-profit."
        ),
        "model": (
            "1m panels use next-bar open / preserved planner o.stop_price / bar-close exits with flat "
            "0/2/3/5/10 bp/side friction. HFT 5s panel uses completed 5s quote crossing at +20s latency, 5bp max "
            "spread, 10bp collar, displayed IEX depth cap, and evaluate_short_liquidity_gate_v2, still omitting "
            "wide-IEX-spread trade-anchored recovery, graceMinutes=2 retries, equityShortIsEligible, and "
            "stop-limit partial/non-fills."
        ),
        "impact": (
            "Flat 3bp/side is an analytic benchmark; HFT 5s omits recovery paths and stop-limit non-fills, so "
            "realized PAPER slippage and fill rates will differ."
        ),
    },
    "attributionScope": {
        "production": (
            "PRs #17572 and #17576 submit active Rolling PAPER orders. rolling-xenon-cost-shadow is a reporting "
            "diagnostic only (scorecard tool), NOT a live execution gate."
        ),
        "model": (
            "A3_ROLLING_COST_GATED is an offline counterfactual evaluating what would happen if that diagnostic "
            "were enforced as a live admission gate."
        ),
        "impact": (
            "Results establish negative cost-adjusted expectancy for the deterministic Rolling signal + static "
            "rankSemis basket without Jev vetoes across both multi-leg and single-order bounds. Attributing "
            "realized PAPER losses to deployed v59 requires matched jev-1.16.0 Rolling receipts."
        ),
    },
}


# ---------------------------------------------------------------------------
# Fail-closed vault integrity verification
# ---------------------------------------------------------------------------


def verify_vaults(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests of both NVMe vault manifests and all 7 required files."""
    c_manifest_path = bundle_dir / "MANIFEST.json"
    h_manifest_path = hft_dir / "MANIFEST.json"
    if not c_manifest_path.is_file():
        raise ValueError(f"Missing compound MANIFEST.json: {c_manifest_path}")
    if not h_manifest_path.is_file():
        raise ValueError(f"Missing hft MANIFEST.json: {h_manifest_path}")

    c_sha = _sha256_file(c_manifest_path)
    h_sha = _sha256_file(h_manifest_path)
    if c_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"Compound MANIFEST SHA-256 mismatch: {c_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if h_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"HFT MANIFEST SHA-256 mismatch: {h_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    digests: dict[str, str] = {
        "jev-compound-v1/MANIFEST.json": c_sha,
        "jev-hft-pack-v1/MANIFEST.json": h_sha,
    }
    c_expected = {e["path"]: e["sha256"] for e in json.loads(c_manifest_path.read_text("utf-8")).get("files", ())}
    for rel in REQUIRED_COMPOUND_FILES:
        fpath = bundle_dir / rel
        if not fpath.is_file():
            raise ValueError(f"Missing required compound file: {fpath}")
        actual = _sha256_file(fpath)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {c_expected.get(rel)}")
        digests[rel] = actual

    h_expected = {e["path"]: e["sha256"] for e in json.loads(h_manifest_path.read_text("utf-8")).get("files", ())}
    for rel in REQUIRED_HFT_FILES:
        fpath = hft_dir / rel
        if not fpath.is_file():
            raise ValueError(f"Missing required HFT file: {fpath}")
        actual = _sha256_file(fpath)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {h_expected.get(rel)}")
        digests[rel] = actual

    return digests


# ---------------------------------------------------------------------------
# Exact parity helpers matching production TypeScript
# ---------------------------------------------------------------------------


def max_rolling_xenon_minute_exclusive(total_minutes: int | None = None) -> int:
    """Exact parity with services/bayn/src/strategy/xenon-intraday-core/policy.ts."""
    if total_minutes is None:
        return P2_MID_EXIT_MINUTE
    return min(
        P2_MID_EXIT_MINUTE,
        total_minutes - HARD_FLAT_BEFORE_CLOSE_MINUTES - ROLLING_MIN_MINUTES_BEFORE_FLATTEN,
    )


def is_rolling_xenon_minute(minute: int, total_minutes: int | None = None) -> bool:
    """Exact parity with services/bayn/src/strategy/xenon-intraday-core/policy.ts."""
    return (
        minute >= ROLLING_FIRST_MINUTE
        and minute < max_rolling_xenon_minute_exclusive(total_minutes)
        and minute % ROLLING_INTERVAL_MINUTES == 0
    )


@dataclass(frozen=True)
class RollingXenonSessionReturn:
    session_date: str
    gross_bps: float
    fee_bps: float


def _is_valid_iso_date(date_str: str) -> bool:
    if len(date_str) != 10 or date_str[4] != "-" or date_str[7] != "-":
        return False
    try:
        datetime.strptime(date_str, "%Y-%m-%d")
    except ValueError:
        return False
    return True


def estimate_rolling_xenon_edge(
    history: Sequence[RollingXenonSessionReturn],
    session_date: str,
) -> dict[str, float | int | None]:
    """Exact parity with estimateRollingXenonEdge in rolling-xenon-cost-shadow.ts."""
    if not _is_valid_iso_date(session_date):
        raise ValueError(f"Invalid Rolling Xenon observation date: {session_date}")
    seen: set[str] = set()
    gross_edge_bps = 0.0
    fee_bps = 0.0
    m2 = 0.0
    for row in history:
        if not _is_valid_iso_date(row.session_date):
            raise ValueError(f"Invalid Rolling Xenon history date: {row.session_date}")
        if row.session_date >= session_date:
            continue
        if (
            row.session_date in seen
            or not math.isfinite(row.gross_bps)
            or not math.isfinite(row.fee_bps)
            or row.fee_bps < 0.0
        ):
            raise ValueError(f"Invalid or duplicate Rolling Xenon session return: {row.session_date}")
        seen.add(row.session_date)
        delta = row.gross_bps - gross_edge_bps
        gross_edge_bps += delta / len(seen)
        m2 += delta * (row.gross_bps - gross_edge_bps)
        fee_bps += (row.fee_bps - fee_bps) / len(seen)
    sample_size = len(seen)
    if sample_size < 20:
        return {"sampleSize": sample_size, "grossEdgeBps": None, "uncertaintyBps": None, "feeBps": None}
    uncertainty_bps = 1.96 * math.sqrt(m2 / (sample_size - 1) / sample_size)
    return {
        "sampleSize": sample_size,
        "grossEdgeBps": gross_edge_bps,
        "uncertaintyBps": uncertainty_bps,
        "feeBps": fee_bps,
    }


def evaluate_rolling_xenon_cost_shadow(
    *,
    gross_edge_bps: float | None,
    uncertainty_bps: float | None,
    spread_bps: float | None,
    delay_cost_bps: float | None,
    fee_bps: float | None,
    slippage_bps: float | None,
) -> dict[str, Any]:
    """Exact parity with evaluateRollingXenonCostShadow in rolling-xenon-cost-shadow.ts."""
    missing: list[str] = []
    if gross_edge_bps is None or not math.isfinite(gross_edge_bps):
        missing.append("grossEdgeBps")
    hurdle_bps = 0.0
    cost_fields: tuple[tuple[str, float | None], ...] = (
        ("uncertaintyBps", uncertainty_bps),
        ("spreadBps", spread_bps),
        ("delayCostBps", delay_cost_bps),
        ("feeBps", fee_bps),
        ("slippageBps", slippage_bps),
    )
    for key, val in cost_fields:
        if val is None or not math.isfinite(val) or val < 0.0:
            missing.append(key)
        else:
            hurdle_bps += val
    if gross_edge_bps is None or missing:
        return {"status": "INSUFFICIENT_EVIDENCE", "hurdleBps": None, "netEdgeBps": None, "missing": missing}
    net_edge_bps = gross_edge_bps - hurdle_bps
    return {
        "status": "ADMIT" if net_edge_bps > 0.0 else "REJECT",
        "hurdleBps": hurdle_bps,
        "netEdgeBps": net_edge_bps,
        "missing": missing,
    }


# ---------------------------------------------------------------------------
# Data loaders (bounded gzip member for 5m SIP, strict ET alignment for 1m)
# ---------------------------------------------------------------------------


def load_sip_5m_dev_sessions(
    sip_5m_path: Path,
    calendar_path: Path,
    *,
    symbols: Sequence[str] = XENON_CANDIDATE_SYMBOLS,
) -> list[XenonSessionData]:
    """Load 2016-2023 5m SIP sessions using bounded first gzip member; masks META < 2022-06-09."""
    sym_set = frozenset(symbols)
    open_utc, close_mins, ep0 = _load_calendar_map(calendar_path)
    by_date: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))

    decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
    buf = b""
    header_skipped = False

    def _ingest_5m_line(raw: bytes) -> None:
        if not raw:
            return
        cols = raw.decode("ascii").split("\t")
        if len(cols) < 9:
            return
        sym = cols[0]
        if sym not in sym_set:
            return
        ts = cols[1]
        dt = ts[:10]
        if sym == "META" and dt < "2022-06-09":
            return
        os_ = open_utc.get(dt)
        cm = close_mins.get(dt)
        if os_ is None or cm is None:
            return
        m = (ep0[dt] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - os_) // 60
        if 0 <= m < cm:
            by_date[dt][sym][m] = MinuteBar(
                open=float(cols[2]),
                high=float(cols[3]),
                low=float(cols[4]),
                close=float(cols[5]),
                volume=float(cols[6]),
                vwap=float(cols[8]),
            )

    with sip_5m_path.open("rb") as fh:
        while not decomp.eof:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            buf += decomp.decompress(chunk)
            lines = buf.split(b"\n")
            buf = lines.pop()
            for raw in lines:
                if not header_skipped:
                    header_skipped = True
                    continue
                _ingest_5m_line(raw)
    if buf and header_skipped:
        _ingest_5m_line(buf)
    return [
        XenonSessionData(date=dt, total_minutes=close_mins[dt], bars_by_sym=dict(by_date[dt])) for dt in sorted(by_date)
    ]


def load_sip_1m_sessions_range(
    sip_path: Path,
    calendar_path: Path,
    *,
    symbols: Sequence[str] = XENON_CANDIDATE_SYMBOLS,
    start_date_inclusive: str = "2024-01-01",
    end_date_exclusive: str = "2027-01-01",
) -> list[XenonSessionData]:
    """Load headerless 1m Consolidated SIP bars aligned to ET 09:30 open within [start, end)."""
    sym_set = frozenset(symbols)
    open_utc, close_mins, ep0 = _load_calendar_map(calendar_path)
    by_date: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))

    with gzip.open(sip_path, "rt", encoding="utf-8") as fh:
        for line in fh:
            cols = line.rstrip("\n").split("\t")
            sym = cols[0]
            if sym not in sym_set:
                continue
            ts = cols[1]
            d = ts[:10]
            if d < start_date_inclusive or d >= end_date_exclusive:
                continue
            os_ = open_utc.get(d)
            cm = close_mins.get(d)
            if os_ is None or cm is None:
                continue
            m = (ep0[d] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - os_) // 60
            if m < 0 or m >= cm:
                continue
            by_date[d][sym][m] = MinuteBar(
                open=float(cols[2]),
                high=float(cols[3]),
                low=float(cols[4]),
                close=float(cols[5]),
                volume=float(cols[6]),
                vwap=float(cols[7]),
            )
    return [
        XenonSessionData(date=d, total_minutes=close_mins[d], bars_by_sym=dict(by_date[d])) for d in sorted(by_date)
    ]


def _bar_closes_volumes(
    sess: XenonSessionData, sym_names: Sequence[str], minute: int
) -> tuple[list[float | None], list[float | None], list[bool]]:
    cm = [
        sess.bars_by_sym.get(s, {}).get(minute).close if minute in sess.bars_by_sym.get(s, {}) else None
        for s in sym_names
    ]
    vm = [
        sess.bars_by_sym.get(s, {}).get(minute).volume if minute in sess.bars_by_sym.get(s, {}) else None
        for s in sym_names
    ]
    return cm, vm, [c is not None for c in cm]


# ---------------------------------------------------------------------------
# Data structures for replay results
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TradeRecord:
    session_date: str
    symbol: str
    tag: str
    side: Literal["LONG", "SHORT"]
    sleeve: Literal["OPENING", "P2_ROLLING", "NOISE_AREA"]
    signal_minute: int
    entry_minute: int
    exit_minute: int
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    turnover_usd: float
    gross_pnl_usd: float
    fees_usd: float
    exit_reason: str
    rq_bps: float | None
    atr_bps: float
    macro_bps: float | None
    basket_idx: int
    spread_bps: float | None = None
    delay_drift_bps: float | None = None
    quote_filled: bool = False
    originating_minute: int | None = None


def calculate_historical_regulatory_fees(
    shares: int,
    entry_notional_usd: float,
    exit_notional_usd: float,
    direction: int,
    session_date: str,
) -> float:
    """Effective-dated SEC Section 31 + FINRA TAF fees for 2016-2023 (zero pre-2024 CAT).

    CAT industry-member billing began in 2024 per services/bayn/src/strategy/execution-model/fees.ts.
    For dates >= 2024-01-01 delegates to ``calculate_effective_regulatory_fees``.
    """
    if shares <= 0:
        return 0.0
    if direction not in (-1, 1):
        raise ValueError(f"direction must be +1 or -1, got {direction!r}")
    if session_date < "2016-01-01":
        raise ValueError(f"Unsupported historical fee date before 2016-01-01: {session_date}")
    if session_date >= "2024-01-01":
        return calculate_effective_regulatory_fees(
            shares, entry_notional_usd, exit_notional_usd, direction, session_date
        )

    sell_notional = max(0.0, exit_notional_usd if direction == 1 else entry_notional_usd)
    if session_date < "2016-02-16":
        sec_bps = 0.184
    elif session_date < "2017-07-04":
        sec_bps = 0.218
    elif session_date < "2018-05-22":
        sec_bps = 0.231
    elif session_date < "2019-04-16":
        sec_bps = 0.130
    elif session_date < "2020-02-18":
        sec_bps = 0.207
    elif session_date < "2021-02-25":
        sec_bps = 0.221
    elif session_date < "2022-05-14":
        sec_bps = 0.051
    elif session_date < "2023-02-27":
        sec_bps = 0.229
    else:
        sec_bps = 0.080

    if session_date < "2022-01-01":
        taf_per_share = 0.000119
        taf_max = 5.95
    elif session_date < "2023-01-01":
        taf_per_share = 0.000130
        taf_max = 6.49
    else:
        taf_per_share = 0.000145
        taf_max = 7.27

    sec_fee = sell_notional * (sec_bps / 10_000.0)
    taf_fee = min(taf_max, shares * taf_per_share)
    return sec_fee + taf_fee


@dataclass(frozen=True)
class ArmReplayOutput:
    arm: str
    dates: tuple[str, ...]
    daily_gross: dict[str, float]
    daily_turnover: dict[str, float]
    daily_fees: dict[str, float]
    trades: tuple[TradeRecord, ...]
    leader_counts: dict[str, int]
    cost_gate_counts: dict[str, int]
    rejections: dict[str, int]
    hft_entry_quote_hits: int = 0
    hft_entry_attempts: int = 0
    hft_exit_quote_hits: int = 0
    hft_unpriced_exits: int = 0
    hft_spreads_bps: tuple[float, ...] = ()
    hft_drifts_bps: tuple[float, ...] = ()
    p2_session_returns: dict[str, RollingXenonSessionReturn] | None = None
    incomplete_sessions: tuple[str, ...] = ()
    max_coexisting_positions: int = 0
    sessions_with_coexisting_positions: int = 0
    early_rolling_entries: int = 0
    early_rolling_sessions: int = 0
    w1b_entries: int = 0
    w1b_drops: int = 0
    rolling_windows_started: int = 0
    rolling_multi_leg_windows: int = 0
    rolling_three_leg_windows: int = 0
    rolling_max_window_legs: int = 0
    rolling_worst_window_gross_usd: float = 0.0
    rolling_p05_window_gross_usd: float = 0.0
    rolling_windows_le_dec24_loss: int = 0
    rolling_grace_anti_chase_rejections: int = 0

    def daily_net(self, cost_bps_per_side: float) -> list[float]:
        return [
            self.daily_gross[d] - self.daily_fees[d] - self.daily_turnover[d] * (cost_bps_per_side / 10_000.0)
            for d in self.dates
        ]


# ---------------------------------------------------------------------------
# Core strictly causal replay engine (1m bars + optional HFT 5s quote crossing)
# ---------------------------------------------------------------------------


def load_hft_5s_panels_for_dates(
    hft_dir: Path,
    symbols: Sequence[str],
    target_dates: frozenset[str],
) -> tuple[
    dict[tuple[str, str], dict[int, HftQuoteBucket5s]],
    dict[tuple[str, str], dict[int, HftTradeBucket5s]],
    set[str],
]:
    """Stream 5s quote and trade archives once, loading every bucket for ``symbols`` on ``target_dates``."""
    sym_set = frozenset(symbols)
    q_panels: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = defaultdict(dict)
    t_panels: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = defaultdict(dict)
    q_dates: set[str] = set()

    q_path = hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    with gzip.open(q_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_fb = idx["first_bid"]
        i_fa = idx["first_ask"]
        i_lb = idx["last_bid"]
        i_la = idx["last_ask"]
        i_bsz = idx["last_bid_sz"]
        i_asz = idx["last_ask_sz"]
        i_sp = idx["med_spread_bps"]
        i_ofi = idx["cks_ofi_5s"]
        for line in fh:
            cols = line.rstrip("\n").split("\t")
            ts = cols[i_ts]
            d = ts[:10]
            q_dates.add(d)
            if d not in target_dates:
                continue
            sym = cols[i_sym]
            if sym not in sym_set:
                continue
            ms = _parse_utc_ms(ts)
            q_panels[(sym, d)][ms] = HftQuoteBucket5s(
                symbol=sym,
                bucket_start_ms=ms,
                last_bid_micros=_to_price_micros(cols[i_lb]),
                last_ask_micros=_to_price_micros(cols[i_la]),
                last_bid_size=_to_exact_int(cols[i_bsz]),
                last_ask_size=_to_exact_int(cols[i_asz]),
                med_spread_bps=float(cols[i_sp]),
                cks_ofi_shares=_to_exact_int(cols[i_ofi]),
                bucket_start_iso=ts,
                first_bid_micros=_to_price_micros(cols[i_fb]),
                first_ask_micros=_to_price_micros(cols[i_fa]),
            )

    t_path = hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz"
    with gzip.open(t_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_op = idx["open_px"]
        i_hi = idx["high_px"]
        i_lo = idx["low_px"]
        i_cl = idx["close_px"]
        i_vol = idx["volume"]
        i_up = idx["uptick_vol"]
        i_dn = idx["downtick_vol"]
        for line in fh:
            cols = line.rstrip("\n").split("\t")
            ts = cols[i_ts]
            d = ts[:10]
            if d not in target_dates:
                continue
            sym = cols[i_sym]
            if sym not in sym_set:
                continue
            ms = _parse_utc_ms(ts)
            t_panels[(sym, d)][ms] = HftTradeBucket5s(
                symbol=sym,
                bucket_start_ms=ms,
                open_micros=_to_price_micros(cols[i_op]),
                high_micros=_to_price_micros(cols[i_hi]),
                low_micros=_to_price_micros(cols[i_lo]),
                close_micros=_to_price_micros(cols[i_cl]),
                volume_shares=_to_exact_int(cols[i_vol]),
                uptick_shares=_to_exact_int(cols[i_up]),
                downtick_shares=_to_exact_int(cols[i_dn]),
                bucket_start_iso=ts,
            )

    return q_panels, t_panels, q_dates


def _select_hft_quote(
    panel: Mapping[int, HftQuoteBucket5s] | None,
    target_ms: int,
    max_stale_ms: int = 30_000,
) -> HftQuoteBucket5s | None:
    """Return latest completed 5s quote bucket (bucket_start_ms + 5_000 <= target_ms) within max_stale_ms."""
    if not panel:
        return None
    latest_start = ((target_ms - 5_000) // 5_000) * 5_000
    for off in range(0, max_stale_ms + 1, 5_000):
        b_ms = latest_start - off
        if target_ms - (b_ms + 5_000) > max_stale_ms:
            break
        q = panel.get(b_ms)
        if q is not None and q.last_bid_micros > 0 and q.last_ask_micros >= q.last_bid_micros:
            return q
    return None


def _select_hft_trade(
    panel: Mapping[int, HftTradeBucket5s] | None,
    target_ms: int,
    max_stale_ms: int = 30_000,
) -> HftTradeBucket5s | None:
    """Return latest completed 5s trade bucket (bucket_start_ms + 5_000 <= target_ms) within max_stale_ms."""
    if not panel:
        return None
    latest_start = ((target_ms - 5_000) // 5_000) * 5_000
    for off in range(0, max_stale_ms + 1, 5_000):
        b_ms = latest_start - off
        if target_ms - (b_ms + 5_000) > max_stale_ms:
            break
        t = panel.get(b_ms)
        if t is not None and t.close_micros > 0:
            return t
    return None


def _compute_noise_area_signal(
    sess: XenonSessionData,
    minute: int,
    qbars: Mapping[int, MinuteBar],
    o0_q: float,
    hist_abs_ret: Mapping[int, Sequence[float]],
    k_mult: float,
    pv_sum: float,
    v_sum: float,
) -> int:
    """Return +1 (LONG), -1 (SHORT), or 0 using strictly causal trailing 20d noise band + session VWAP."""
    if v_sum <= 0.0 or o0_q <= 0.0:
        return 0
    hist = hist_abs_ret.get(minute)
    if not hist or len(hist) < NOISE_AREA_LOOKBACK_SESSIONS:
        return 0
    bm = qbars.get(minute)
    if bm is None:
        return 0
    band = k_mult * (sum(hist[-NOISE_AREA_LOOKBACK_SESSIONS:]) / float(NOISE_AREA_LOOKBACK_SESSIONS))
    day_ret = bm.close / o0_q - 1.0
    if abs(day_ret) <= band:
        return 0
    vwap_m = pv_sum / v_sum
    if day_ret > band and bm.close > vwap_m:
        return 1
    if day_ret < -band and bm.close < vwap_m:
        return -1
    return 0


def _check_hft_pre_submission_anchor(
    *,
    sym: str,
    side: Literal["LONG", "SHORT"],
    sig_minute: int,
    notional_usd: float,
    sess_date: str,
    open_ms: int,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]],
) -> tuple[float, int] | str:
    """Validate strictly pre-submission anchor quote at decision + HFT_ANCHOR_DELAY_MS."""
    decision_end_ms = open_ms + (sig_minute + 1) * 60_000
    anchor_ms = decision_end_ms + HFT_ANCHOR_DELAY_MS
    qp = q_panels.get((sym, sess_date))
    anchor_q = _select_hft_quote(qp, anchor_ms, max_stale_ms=10_000)
    if anchor_q is None:
        return "hft-missing-anchor-quote"

    a_bid = anchor_q.last_bid_micros / 1_000_000.0
    a_ask = anchor_q.last_ask_micros / 1_000_000.0
    a_mid = 0.5 * (a_bid + a_ask)
    if a_mid <= 0.0:
        return "hft-invalid-anchor"
    a_spread_bps = ((a_ask - a_bid) / a_mid) * 10_000.0
    if a_spread_bps > HFT_MAX_SPREAD_BPS:
        return "hft-wide-spread"

    is_long = side == "LONG"
    anchor_px = a_ask if is_long else a_bid
    offset = HFT_ENTRY_LIMIT_OFFSET_BPS / 10_000.0
    limit_px = anchor_px * (1.0 + offset) if is_long else anchor_px * (1.0 - offset)
    requested = int(notional_usd // limit_px)
    if requested < 1:
        return "hft-below-1-share"
    return (limit_px, requested)


def _execute_hft_submitted_order(
    *,
    sym: str,
    side: Literal["LONG", "SHORT"],
    sig_minute: int,
    signal_close: float,
    prior_1m_vol: float,
    limit_px: float,
    requested: int,
    sess_date: str,
    open_ms: int,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]],
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]],
    enforce_short_gate: bool,
    latency_ms: int = HFT_LATENCY_MS,
    entry_delay_minutes: int = 0,
) -> tuple[int, float, float | None, float | None] | str:
    """Execute an already-submitted HFT order at decision + entry_delay_minutes + latency_ms."""
    decision_end_ms = open_ms + (sig_minute + 1) * 60_000
    exec_ms = decision_end_ms + entry_delay_minutes * 60_000 + latency_ms
    qp = q_panels.get((sym, sess_date))
    tp = t_panels.get((sym, sess_date))
    exec_q = _select_hft_quote(qp, exec_ms, max_stale_ms=15_000)
    if exec_q is None:
        return "hft-missing-exec-quote"

    is_long = side == "LONG"
    e_bid = exec_q.last_bid_micros / 1_000_000.0
    e_ask = exec_q.last_ask_micros / 1_000_000.0
    e_mid = 0.5 * (e_bid + e_ask)
    exec_px = e_ask if is_long else e_bid
    exec_spread_bps = ((e_ask - e_bid) / e_mid) * 10_000.0 if e_mid > 0.0 else None
    drift_bps = ((1.0 if is_long else -1.0) * (exec_px - signal_close) / signal_close) * 10_000.0
    if is_long and exec_px > limit_px:
        return "hft-missed-limit"
    if (not is_long) and exec_px < limit_px:
        return "hft-missed-limit"

    disp_depth = exec_q.last_ask_size if is_long else exec_q.last_bid_size
    if disp_depth < 1:
        return "hft-zero-depth"

    if (not is_long) and enforce_short_gate:
        last_t = _select_hft_trade(tp, exec_ms, max_stale_ms=30_000)
        if last_t is None:
            return "hft-short-gate:MISSING_RECENT_TRADE"
        trade_px_micros = last_t.close_micros
        trade_age_ms = max(0, exec_ms - (last_t.bucket_start_ms + 5_000))
        adv_usd_m = DEFAULT_CONSOLIDATED_ADV_USD_M.get(sym, 0.0)
        gate_dec = evaluate_short_liquidity_gate_v2(
            ShortLiquidityGateV2Observation(
                symbol=sym,
                side="SHORT",
                planned_shares=requested,
                planned_notional_micros=round(requested * limit_px * 1_000_000),
                displayed_iex_bid_shares=exec_q.last_bid_size,
                prior_1m_volume_shares=max(0, int(prior_1m_vol)),
                consolidated_adv_usd_micros=round(adv_usd_m * 1_000_000 * 1_000_000),
                trade_price_micros=trade_px_micros,
                trade_age_ms=trade_age_ms,
                completed_bar_close_micros=round(signal_close * 1_000_000),
            )
        )
        if not gate_dec.admitted:
            return f"hft-short-gate:{gate_dec.rejection_reason}"

    shares = min(requested, int(disp_depth))
    return (shares, exec_px, exec_spread_bps, drift_bps)


def _try_hft_entry(
    *,
    sym: str,
    side: Literal["LONG", "SHORT"],
    sig_minute: int,
    signal_close: float,
    prior_1m_vol: float,
    notional_usd: float,
    sess_date: str,
    open_ms: int,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]],
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]],
    enforce_short_gate: bool,
    latency_ms: int = HFT_LATENCY_MS,
    entry_delay_minutes: int = 0,
) -> tuple[int, float, float | None, float | None] | str:
    """Attempt executable 5s quote-crossing entry at decision + entry_delay_minutes + latency_ms."""
    if latency_ms < HFT_ANCHOR_DELAY_MS:
        raise ValueError(f"latency_ms must be >= {HFT_ANCHOR_DELAY_MS}, got {latency_ms}")
    if entry_delay_minutes < 0:
        raise ValueError(f"entry_delay_minutes must be >= 0, got {entry_delay_minutes}")
    anchor_res = _check_hft_pre_submission_anchor(
        sym=sym,
        side=side,
        sig_minute=sig_minute,
        notional_usd=notional_usd,
        sess_date=sess_date,
        open_ms=open_ms,
        q_panels=q_panels,
    )
    if isinstance(anchor_res, str):
        return anchor_res
    limit_px, requested = anchor_res
    return _execute_hft_submitted_order(
        sym=sym,
        side=side,
        sig_minute=sig_minute,
        signal_close=signal_close,
        prior_1m_vol=prior_1m_vol,
        limit_px=limit_px,
        requested=requested,
        sess_date=sess_date,
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        enforce_short_gate=enforce_short_gate,
        latency_ms=latency_ms,
        entry_delay_minutes=entry_delay_minutes,
    )


def replay_arm_1m(
    sessions: Sequence[XenonSessionData],
    arm: ArmName,
    *,
    scored_dates: frozenset[str] | None = None,
    include_opening: bool = True,
    include_w1b: bool = True,
    execute_opening_m1: bool = True,
    single_order_per_decision: bool = False,
    grace_minutes: int = 0,
    grace_anti_chase_max_drift_bps: float = GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
    entry_delay_minutes: int = 0,
    hft_latency_ms: int = HFT_LATENCY_MS,
    equity_usd: float = DEFAULT_EQUITY_USD,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    counterfactual_p2_returns: Mapping[str, RollingXenonSessionReturn] | None = None,
) -> ArmReplayOutput:
    """Strictly causal 1m replay (with optional 5s HFT quote-crossing) for one frozen arm."""
    if entry_delay_minutes < 0:
        raise ValueError(f"entry_delay_minutes must be >= 0, got {entry_delay_minutes}")
    if hft_latency_ms < HFT_ANCHOR_DELAY_MS:
        raise ValueError(f"hft_latency_ms must be >= {HFT_ANCHOR_DELAY_MS}, got {hft_latency_ms}")
    if grace_minutes < 0:
        raise ValueError(f"grace_minutes must be >= 0, got {grace_minutes}")
    if grace_anti_chase_max_drift_bps < 0.0:
        raise ValueError(f"grace_anti_chase_max_drift_bps must be >= 0, got {grace_anti_chase_max_drift_bps}")
    if grace_minutes > 0 and not single_order_per_decision:
        raise ValueError(
            "grace_minutes > 0 models sequential 1-order/tick admission and requires single_order_per_decision=True"
        )
    if arm == "A3_ROLLING_COST_GATED" and counterfactual_p2_returns is None:
        cf_out = replay_arm_1m(
            sessions,
            "A2_ROLLING_CURRENT",
            scored_dates=scored_dates,
            include_opening=include_opening,
            include_w1b=include_w1b,
            execute_opening_m1=execute_opening_m1,
            single_order_per_decision=single_order_per_decision,
            grace_minutes=grace_minutes,
            grace_anti_chase_max_drift_bps=grace_anti_chase_max_drift_bps,
            entry_delay_minutes=entry_delay_minutes,
            hft_latency_ms=hft_latency_ms,
            equity_usd=equity_usd,
            meta_list=meta_list,
            q_panels=q_panels,
            t_panels=t_panels,
        )
        counterfactual_p2_returns = cf_out.p2_session_returns or {}

    pol = PRENOON_XENON_V2C_POLICY if arm == "A0_RETIRE_OFF" else DEFAULT_XENON_V2D_POLICY
    planner = XenonIntradayCorePlanner(pol)
    sym_names = [m.symbol for m in meta_list]
    sym_idx = {s: i for i, s in enumerate(sym_names)}
    q_idx = sym_idx.get("QQQ")
    scored_set = scored_dates if scored_dates is not None else frozenset(s.date for s in sessions)

    prev_day = None
    trades: list[TradeRecord] = []
    daily_gross: dict[str, float] = {}
    daily_turnover: dict[str, float] = {}
    daily_fees: dict[str, float] = {}
    leader_counts: Counter[str] = Counter()
    cost_gate_counts: Counter[str] = Counter()
    rejections: Counter[str] = Counter()
    noise_hist: dict[int, list[float]] = defaultdict(list)
    edge_history: list[RollingXenonSessionReturn] = []
    p2_session_returns: dict[str, RollingXenonSessionReturn] = {}
    scored_order: list[str] = []
    incomplete_sessions: list[str] = []

    hft_entry_hits = 0
    hft_entry_attempts = 0
    hft_exit_hits = 0
    hft_unpriced_exits = 0
    hft_spreads: list[float] = []
    hft_drifts: list[float] = []
    max_coexisting_positions = 0
    sessions_with_coexisting_positions = 0
    rolling_grace_anti_chase_rejections = 0

    use_hft = q_panels is not None and t_panels is not None
    open_minutes = (0, 1, 29) if include_w1b else (0, 1)

    for sess in sessions:
        is_scored = sess.date in scored_set
        open_ms = _session_open_utc_ms(sess.date) if use_hft else 0
        total_m = sess.total_minutes
        flatten_m = max(1, total_m - pol.hard_flat_before_close_minutes)
        phase_close = min(pol.p2_mid_exit_minute, flatten_m - 5)

        planner.on_session_start(
            XenonSessionStartInput(
                date=sess.date,
                equity_usd=equity_usd,
                total_minutes=total_m,
                flatten_before_close_minutes=pol.hard_flat_before_close_minutes,
                symbols=meta_list,
                has_prev_day=(prev_day is not None),
                prev_day=prev_day,
            )
        )

        # Causal decision for A3_ROLLING_COST_GATED strictly before session opens.
        a3_admit = False
        if arm == "A3_ROLLING_COST_GATED":
            est = estimate_rolling_xenon_edge(edge_history, sess.date)
            dec = evaluate_rolling_xenon_cost_shadow(
                gross_edge_bps=est["grossEdgeBps"] if isinstance(est["grossEdgeBps"], float) else None,
                uncertainty_bps=est["uncertaintyBps"] if isinstance(est["uncertaintyBps"], float) else None,
                spread_bps=6.0,
                delay_cost_bps=0.0,
                fee_bps=est["feeBps"] if isinstance(est["feeBps"], float) else None,
                slippage_bps=6.0,
            )
            a3_admit = dec["status"] == "ADMIT"
            if is_scored:
                cost_gate_counts[dec["status"]] += 1

        open_pos: dict[str, dict[str, Any]] = {}
        stopped_sides: set[tuple[str, str]] = set()
        session_incomplete = False
        day_g = 0.0
        day_t = 0.0
        day_f = 0.0
        p2_g = 0.0
        p2_n = 0.0
        p2_f = 0.0
        p2_complete = True
        rolling_baskets = 0
        noise_entered = False
        sess_max_coexist = 0
        active_grace: dict[str, Any] | None = None
        mac_today = planner._ens235_cum_med_bps()
        atr_today = planner._atr10_bps(len(sym_names))

        o0 = [sess.bars_by_sym.get(s, {}).get(0).open if 0 in sess.bars_by_sym.get(s, {}) else None for s in sym_names]
        c0 = [sess.bars_by_sym.get(s, {}).get(0).close if 0 in sess.bars_by_sym.get(s, {}) else None for s in sym_names]
        val0 = [o is not None and c is not None for o, c in zip(o0, c0, strict=True)]

        qbars = sess.bars_by_sym.get("QQQ", {})
        o0_q = qbars[0].open if 0 in qbars else 0.0
        pv_sum = 0.0
        v_sum = 0.0

        for m in range(total_m):
            bq = qbars.get(m)
            if bq is not None and bq.volume > 0:
                pv_sum += bq.vwap * bq.volume
                v_sum += bq.volume

            # 1. Process exits on open positions.
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if m < pos["entry_min"]:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(m)
                if b is None:
                    continue
                side_s = 1 if pos["side"] == "LONG" else -1
                exit_px: float | None = None
                exit_reason: str | None = None
                stop_trigger_ms: int | None = None
                if use_hft and is_scored and m == pos["entry_min"]:
                    # Entry minute in HFT fills at +20s: only check completed 5s trade buckets
                    # strictly after entry_exec_ms to eliminate pre-fill minute high/low lookahead.
                    if pos["pending_exit"] is not None:
                        exit_px = b.open
                        exit_reason = str(pos["pending_exit"])
                    else:
                        tp = t_panels.get((sym, sess.date)) if t_panels is not None else None
                        if tp:
                            min_end_ms = open_ms + (m + 1) * 60_000
                            start_scan = ((int(pos["entry_exec_ms"]) + 4_999) // 5_000) * 5_000
                            for b_ms in range(start_scan, min_end_ms, 5_000):
                                tb = tp.get(b_ms)
                                if tb is None:
                                    continue
                                if (side_s == 1 and tb.low_micros / 1_000_000.0 <= pos["stop"]) or (
                                    side_s == -1 and tb.high_micros / 1_000_000.0 >= pos["stop"]
                                ):
                                    exit_px = pos["stop"]
                                    exit_reason = "STOP"
                                    stop_trigger_ms = b_ms + 5_000
                                    break
                        if exit_px is None and (m >= pos["max_exit"] or m >= flatten_m):
                            exit_px = b.close
                            exit_reason = "TIME" if m < flatten_m else "FLATTEN"
                elif pos["pending_exit"] is not None:
                    exit_px = b.open
                    exit_reason = str(pos["pending_exit"])
                elif side_s == 1 and b.low <= pos["stop"]:
                    exit_px = min(b.open, pos["stop"])
                    exit_reason = "STOP"
                elif side_s == -1 and b.high >= pos["stop"]:
                    exit_px = max(b.open, pos["stop"])
                    exit_reason = "STOP"
                elif m >= pos["max_exit"] or m >= flatten_m:
                    exit_px = b.close
                    exit_reason = "TIME" if m < flatten_m else "FLATTEN"

                if exit_px is not None and exit_reason is not None:
                    if exit_reason == "STOP":
                        stopped_sides.add((sym, str(pos["side"])))
                    if use_hft and is_scored:
                        if stop_trigger_ms is not None:
                            ex_ms = stop_trigger_ms + hft_latency_ms
                        elif exit_reason in ("STOP", "TIME", "FLATTEN"):
                            ex_ms = open_ms + (m + 1) * 60_000 + hft_latency_ms
                        else:
                            ex_ms = open_ms + m * 60_000 + hft_latency_ms
                        eq = _select_hft_quote(q_panels.get((sym, sess.date)), ex_ms, max_stale_ms=30_000)
                        if eq is not None:
                            q_ex = (eq.last_bid_micros if side_s == 1 else eq.last_ask_micros) / 1_000_000.0
                            exit_px = q_ex
                            hft_exit_hits += 1
                        else:
                            hft_unpriced_exits += 1
                            session_incomplete = True
                            p2_complete = False
                            rejections["hft-unpriced-exit"] += 1
                            del open_pos[sym]
                            continue
                    sh = int(pos["shares"])
                    ent_n = pos["entry_px"] * sh
                    ext_n = exit_px * sh
                    g = side_s * (exit_px - pos["entry_px"]) * sh
                    turn = ent_n + ext_n
                    fees = calculate_effective_regulatory_fees(sh, ent_n, ext_n, side_s, sess.date)
                    day_g += g
                    day_t += turn
                    day_f += fees
                    if pos["sleeve"] == "P2_ROLLING":
                        p2_g += g
                        p2_n += ent_n
                        p2_f += fees
                    if is_scored:
                        trades.append(
                            TradeRecord(
                                session_date=sess.date,
                                symbol=sym,
                                tag=pos["tag"],
                                side=pos["side"],
                                sleeve=pos["sleeve"],
                                signal_minute=pos["sig_m"],
                                entry_minute=pos["entry_min"],
                                exit_minute=m,
                                shares=sh,
                                entry_price=pos["entry_px"],
                                exit_price=exit_px,
                                notional_usd=ent_n,
                                turnover_usd=turn,
                                gross_pnl_usd=g,
                                fees_usd=fees,
                                exit_reason=exit_reason,
                                rq_bps=pos["rq_bps"],
                                atr_bps=pos["atr_bps"],
                                macro_bps=mac_today,
                                basket_idx=pos["basket_idx"],
                                spread_bps=pos["spread_bps"],
                                delay_drift_bps=pos["delay_drift_bps"],
                                quote_filled=pos["quote_filled"],
                                originating_minute=pos["orig_m"],
                            )
                        )
                    del open_pos[sym]

            # 2. Check phase-close exit latch.
            if m == phase_close and open_pos:
                for pos in open_pos.values():
                    if pos["sleeve"] == "P2_ROLLING":
                        pos["pending_exit"] = "P2_EXIT"

            # 3. Determine if any planner, grace continuation, or challenger action fires at minute m.
            if active_grace is not None and m > active_grace["last_tick"]:
                active_grace = None
            is_grace_cont = active_grace is not None and m > active_grace["originating_minute"]
            is_open_m = include_opening and m in open_minutes
            is_roll_window = is_rolling_xenon_minute(m, total_m)
            wants_p2 = False
            if not open_pos and active_grace is None:
                if (arm == "A1_FIXED_P2_M180" and m == 180) or (arm == "A2_ROLLING_CURRENT" and is_roll_window):
                    wants_p2 = True
                elif arm == "A3_ROLLING_COST_GATED" and is_roll_window:
                    # Offline counterfactual: enforce rolling-xenon-cost-shadow diagnostic as an admission gate.
                    wants_p2 = a3_admit
                elif (
                    arm == "A4_ROLLING_STRONG_1X" and is_roll_window and m <= STRONG_MAX_MINUTE and rolling_baskets < 1
                ):
                    wants_p2 = True

            wants_noise = (
                arm in ("A5_NOISE_AREA_QQQ_K15", "A6_NOISE_AREA_QQQ_SMH_K15")
                and not open_pos
                and active_grace is None
                and not noise_entered
                and NOISE_AREA_FIRST_MINUTE <= m <= min(NOISE_AREA_LAST_MINUTE, flatten_m - 30)
                and m % NOISE_AREA_STEP_MINUTES == 0
            )

            if not (is_grace_cont or is_open_m or wants_p2 or wants_noise):
                continue

            planned: list[XenonPlannedEnterOrder | XenonPlannedExitOrder] = []
            rq_val: float | None = None
            sleeve_tag: Literal["OPENING", "P2_ROLLING", "NOISE_AREA"] = "OPENING"
            orig_m = m

            if is_grace_cont and active_grace is not None:
                full_orders: list[XenonPlannedEnterOrder] = active_grace["full_orders"]
                filled_syms: set[str] = active_grace["filled_symbols"]
                orig_m = int(active_grace["originating_minute"])
                sleeve_tag = active_grace["sleeve"]
                rq_val = active_grace["rq_bps"]
                remaining: list[XenonPlannedEnterOrder] = [
                    o for o in full_orders if o.symbol not in filled_syms and o.symbol not in open_pos
                ]
                # Exact v59 basket reconciliation rules from services/bayn/src/jev/xenon-signals.ts:283-305.
                if orig_m == 1:
                    last_tick = m == active_grace["last_tick"]
                    if any(o.tag.startswith("F3_W1A_") for o in full_orders):
                        imbalance = sum(
                            1 if open_pos[s]["side"] == "LONG" else -1 for s in filled_syms if s in open_pos
                        )
                        if imbalance != 0:
                            missing_side = "SHORT" if imbalance > 0 else "LONG"
                            remaining = [o for o in remaining if o.side == missing_side]
                        elif last_tick:
                            remaining = []
                    elif any(o.tag.startswith("F1_") for o in full_orders):
                        hedge_sym = next((o.symbol for o in full_orders if o.tag == "F1_MEGA_HEDGE"), None)
                        hedge_held = hedge_sym is not None and hedge_sym in open_pos
                        dir_held = any(o.symbol in open_pos for o in full_orders if o.tag != "F1_MEGA_HEDGE")
                        if not open_pos and last_tick:
                            remaining = []
                        elif dir_held and not hedge_held:
                            remaining = [o for o in remaining if o.tag == "F1_MEGA_HEDGE"]
                planned = list(remaining)
            elif is_open_m:
                cm, vm, val_m = _bar_closes_volumes(sess, sym_names, m)
                pos_list = [
                    XenonOpenPosition(s, p["side"], p["shares"], cm[sym_idx[s]] or p["entry_px"])
                    for s, p in open_pos.items()
                ]
                if m in (0, 1):
                    planned = planner.on_bar(
                        m,
                        XenonBarInput(
                            total_minutes=total_m,
                            positions=pos_list,
                            o0=o0,
                            c0=c0,
                            cm=cm,
                            vm=vm,
                            val0=val0,
                            val_m=val_m,
                        ),
                    )
                    if m == 1 and not execute_opening_m1:
                        planned = []
                else:
                    c029: list[list[float | None]] = []
                    for s in sym_names:
                        bmap = sess.bars_by_sym.get(s, {})
                        prev: float | None = None
                        row: list[float | None] = []
                        for k in range(30):
                            if k in bmap:
                                prev = bmap[k].close
                            row.append(prev)
                        c029.append(row)
                    planned = planner.on_bar(
                        29,
                        XenonBarInput(
                            total_minutes=total_m,
                            positions=pos_list,
                            o0=o0,
                            cm=cm,
                            vm=vm,
                            closes0to29=c029,
                            val0=val0,
                            val_m=val_m,
                        ),
                    )
                sleeve_tag = "OPENING"
            elif wants_p2:
                cm, vm, val_m = _bar_closes_volumes(sess, sym_names, m)
                lb = m - ROLLING_LOOKBACK_MINUTES
                c_lb, _v_lb, val_lb = _bar_closes_volumes(sess, sym_names, lb)
                if q_idx is not None and c_lb[q_idx] is not None and cm[q_idx] is not None and c_lb[q_idx] > 0:
                    rq_val = (cm[q_idx] / c_lb[q_idx] - 1.0) * 10_000.0
                if arm == "A4_ROLLING_STRONG_1X":
                    q_atr = atr_today[q_idx] if q_idx is not None else 240.0
                    min_rq = max(STRONG_MIN_RQ_BPS, STRONG_ATR_MULT * q_atr)
                    if rq_val is None or abs(rq_val) < min_rq:
                        if is_scored:
                            rejections["strong-rq-filter"] += 1
                        continue
                if arm != "A1_FIXED_P2_M180":
                    planner._p2_done = False
                    tmp_pol = type(pol)(**{**pol.__dict__, "p2_mid_entry_minute": m})
                    object.__setattr__(planner, "policy", tmp_pol)
                planned = planner.on_bar(
                    m,
                    XenonBarInput(
                        total_minutes=total_m,
                        positions=[],
                        cm=cm,
                        vm=vm,
                        c150=c_lb,
                        val_m=val_m,
                        val150=val_lb,
                    ),
                )
                if arm != "A1_FIXED_P2_M180":
                    object.__setattr__(planner, "policy", pol)
                sleeve_tag = "P2_ROLLING"
                enters = [o for o in planned if isinstance(o, XenonPlannedEnterOrder)]
                if enters:
                    rolling_baskets += 1
                    if is_scored:
                        leader_counts[enters[0].symbol] += 1
            elif wants_noise:
                side_n = _compute_noise_area_signal(sess, m, qbars, o0_q, noise_hist, NOISE_AREA_K_MULT, pv_sum, v_sum)
                if side_n == 0:
                    continue
                noise_entered = True
                sleeve_tag = "NOISE_AREA"
                target_syms = ("QQQ",) if arm == "A5_NOISE_AREA_QQQ_K15" else ("QQQ", "SMH")
                per_leg = (0.96 * equity_usd) / float(len(target_syms))
                side_lit: Literal["LONG", "SHORT"] = "LONG" if side_n > 0 else "SHORT"
                for ts_sym in target_syms:
                    tb = sess.bars_by_sym.get(ts_sym, {}).get(m)
                    if tb is None or tb.close <= 0:
                        continue
                    stop_px = round(tb.close * (1.0 - side_n * NOISE_AREA_STOP_BPS / 10_000.0), 4)
                    planned.append(
                        XenonPlannedEnterOrder(
                            symbol=ts_sym,
                            side=side_lit,
                            notional_usd=per_leg,
                            stop_price=stop_px,
                            max_hold_minutes=flatten_m - m,
                            tag=f"NA_{ts_sym}",
                        )
                    )
                if planned and is_scored:
                    leader_counts[target_syms[0]] += 1

            # Initialize sequential grace state on originating tick when grace_minutes > 0.
            if (not is_grace_cont) and grace_minutes > 0:
                init_enters = [o for o in planned if isinstance(o, XenonPlannedEnterOrder)]
                if init_enters and m + 1 < flatten_m:
                    orig_closes: dict[str, float] = {}
                    for eo in init_enters:
                        ob = sess.bars_by_sym.get(eo.symbol, {}).get(m)
                        if ob is not None and ob.close > 0.0:
                            orig_closes[eo.symbol] = ob.close
                    active_grace = {
                        "originating_minute": m,
                        "last_tick": min(m + grace_minutes, flatten_m - 2),
                        "sleeve": sleeve_tag,
                        "basket_idx": rolling_baskets if sleeve_tag == "P2_ROLLING" else 0,
                        "rq_bps": rq_val,
                        "full_orders": init_enters,
                        "originating_close": orig_closes,
                        "filled_symbols": set(),
                    }

            # 4. Execute planned orders (next-bar open in 1m mode, or 5s quote crossing in HFT mode).
            # In single_order_per_decision mode, consume the submission slot strictly after causal
            # pre-submission checks and BEFORE reading any future fill bar or execution quote so a
            # future miss/non-fill can never trigger a hindsight fallback to another leg at minute m.
            submitted_this_decision = 0
            for o in planned:
                if isinstance(o, XenonPlannedExitOrder):
                    if o.symbol in open_pos:
                        open_pos[o.symbol]["pending_exit"] = o.tag
                    continue
                if single_order_per_decision and submitted_this_decision >= 1:
                    continue
                if (o.symbol, o.side) in stopped_sides:
                    if is_scored:
                        rejections["post-stop-cooldown"] += 1
                    continue
                if o.symbol in open_pos or m + 1 >= flatten_m:
                    continue
                # 25bp grace anti-chase guard (xenon-orders.ts:154-163) on continuation ticks.
                if is_grace_cont and active_grace is not None:
                    orig_c = active_grace["originating_close"].get(o.symbol)
                    ref_px: float | None = None
                    if use_hft and is_scored:
                        anchor_ms = open_ms + (m + 1) * 60_000 + HFT_ANCHOR_DELAY_MS
                        aq = _select_hft_quote(q_panels.get((o.symbol, sess.date)), anchor_ms, max_stale_ms=10_000)
                        if aq is not None:
                            ref_px = (aq.last_ask_micros if o.side == "LONG" else aq.last_bid_micros) / 1_000_000.0
                    else:
                        cb = sess.bars_by_sym.get(o.symbol, {}).get(m)
                        if cb is not None and cb.close > 0.0:
                            ref_px = cb.close
                    if orig_c is None or orig_c <= 0.0:
                        if is_scored:
                            rejections["grace-missing-originating-close"] += 1
                        continue
                    if ref_px is not None and ref_px > 0.0:
                        adv_bps = (
                            ((ref_px - orig_c) / orig_c * 10_000.0)
                            if o.side == "LONG"
                            else ((orig_c - ref_px) / orig_c * 10_000.0)
                        )
                        if adv_bps > grace_anti_chase_max_drift_bps:
                            if is_scored:
                                rejections["grace-anti-chase"] += 1
                                if sleeve_tag == "P2_ROLLING":
                                    rolling_grace_anti_chase_rejections += 1
                            continue
                    elif not (use_hft and is_scored):
                        if is_scored:
                            rejections["grace-missing-originating-close"] += 1
                        continue
                # Planned exit clock stays strictly anchored to originating minute + 1 (holding-time invariance).
                if sleeve_tag == "NOISE_AREA":
                    max_ex = flatten_m
                elif sleeve_tag == "P2_ROLLING":
                    max_ex = min(orig_m + 1 + o.max_hold_minutes, phase_close)
                else:
                    max_ex = min(orig_m + 1 + o.max_hold_minutes, flatten_m)
                sig_b = sess.bars_by_sym.get(o.symbol, {}).get(m)
                spread_bps: float | None = None
                drift_bps: float | None = None
                quote_filled = False
                if use_hft and is_scored:
                    entry_exec_ms = open_ms + (m + 1 + entry_delay_minutes) * 60_000 + hft_latency_ms
                    entry_min = (entry_exec_ms - open_ms) // 60_000
                    if entry_min >= flatten_m or entry_min >= max_ex:
                        if sleeve_tag == "P2_ROLLING":
                            p2_complete = False
                        rejections["delayed-past-exit"] += 1
                        continue
                    # Pre-submission anchor check uses ONLY anchor_ms quote (no future exec_ms lookahead).
                    hft_entry_attempts += 1
                    anchor_res = _check_hft_pre_submission_anchor(
                        sym=o.symbol,
                        side=o.side,
                        sig_minute=m,
                        notional_usd=o.notional_usd,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                    )
                    if isinstance(anchor_res, str):
                        rejections[anchor_res] += 1
                        if sleeve_tag == "P2_ROLLING":
                            p2_complete = False
                        continue
                    # Order is now submitted: consume the single-order slot before reading future execution state.
                    submitted_this_decision += 1
                    limit_px, requested = anchor_res
                    nb = sess.bars_by_sym.get(o.symbol, {}).get(entry_min)
                    if nb is None or nb.open <= 0:
                        if sleeve_tag == "P2_ROLLING":
                            p2_complete = False
                        rejections["missing-next-open"] += 1
                        continue
                    res = _execute_hft_submitted_order(
                        sym=o.symbol,
                        side=o.side,
                        sig_minute=m,
                        signal_close=sig_b.close if sig_b is not None else nb.open,
                        prior_1m_vol=sig_b.volume if sig_b is not None else 0.0,
                        limit_px=limit_px,
                        requested=requested,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                        t_panels=t_panels,
                        enforce_short_gate=True,
                        latency_ms=hft_latency_ms,
                        entry_delay_minutes=entry_delay_minutes,
                    )
                    if isinstance(res, str):
                        rejections[res] += 1
                        if sleeve_tag == "P2_ROLLING":
                            p2_complete = False
                        continue
                    sh, ent_px, spread_bps, drift_bps = res
                    hft_entry_hits += 1
                    quote_filled = True
                    if spread_bps is not None:
                        hft_spreads.append(spread_bps)
                    if drift_bps is not None:
                        hft_drifts.append(drift_bps)
                else:
                    entry_exec_ms = 0
                    entry_min = m + 1 + entry_delay_minutes
                    if entry_min >= flatten_m or entry_min >= max_ex:
                        if sleeve_tag == "P2_ROLLING":
                            p2_complete = False
                        if is_scored:
                            rejections["delayed-past-exit"] += 1
                        continue
                    # Order is now submitted: consume the single-order slot before reading future entry bar.
                    submitted_this_decision += 1
                    nb = sess.bars_by_sym.get(o.symbol, {}).get(entry_min)
                    if nb is None or nb.open <= 0:
                        if sleeve_tag == "P2_ROLLING":
                            p2_complete = False
                        if is_scored:
                            rejections["missing-next-open"] += 1
                        continue
                    ent_px = nb.open
                    sh = int(o.notional_usd // ent_px)
                    if sh < 1:
                        continue

                stop_px = o.stop_price
                if (o.side == "LONG" and ent_px <= stop_px) or (o.side == "SHORT" and ent_px >= stop_px):
                    if sleeve_tag == "P2_ROLLING":
                        p2_complete = False
                    if is_scored:
                        rejections["invalid-bracket"] += 1
                    continue
                open_pos[o.symbol] = {
                    "tag": o.tag,
                    "side": o.side,
                    "sleeve": sleeve_tag,
                    "shares": sh,
                    "entry_min": entry_min,
                    "entry_exec_ms": entry_exec_ms,
                    "sig_m": m,
                    "orig_m": orig_m,
                    "entry_px": ent_px,
                    "stop": stop_px,
                    "max_exit": max_ex,
                    "pending_exit": None,
                    "rq_bps": rq_val,
                    "atr_bps": atr_today[sym_idx[o.symbol]] if o.symbol in sym_idx else 240.0,
                    "basket_idx": (
                        int(active_grace["basket_idx"])
                        if active_grace is not None
                        else (rolling_baskets if sleeve_tag == "P2_ROLLING" else 0)
                    ),
                    "spread_bps": spread_bps,
                    "delay_drift_bps": drift_bps,
                    "quote_filled": quote_filled,
                }
                if active_grace is not None:
                    active_grace["filled_symbols"].add(o.symbol)
                    if all(fo.symbol in active_grace["filled_symbols"] for fo in active_grace["full_orders"]):
                        active_grace = None
            if is_scored and len(open_pos) > sess_max_coexist:
                sess_max_coexist = len(open_pos)

        if is_scored:
            if sess_max_coexist > max_coexisting_positions:
                max_coexisting_positions = sess_max_coexist
            if sess_max_coexist >= 2:
                sessions_with_coexisting_positions += 1

        if open_pos:
            session_incomplete = True
            p2_complete = False
            if is_scored:
                rejections["unclosed-position-at-session-end"] += len(open_pos)

        if session_incomplete and is_scored:
            incomplete_sessions.append(sess.date)

        # Update causal noise-area history after session closes.
        if o0_q > 0.0:
            for nm in range(
                NOISE_AREA_FIRST_MINUTE, min(NOISE_AREA_LAST_MINUTE + 1, flatten_m), NOISE_AREA_STEP_MINUTES
            ):
                bm = qbars.get(nm)
                if bm is not None:
                    noise_hist[nm].append(abs(bm.close / o0_q - 1.0))

        # Record completed P2 session returns (used causally on future sessions by A3).
        if arm == "A2_ROLLING_CURRENT" and (not session_incomplete) and p2_complete and p2_n > 0.0:
            p2_session_returns[sess.date] = RollingXenonSessionReturn(
                session_date=sess.date,
                gross_bps=10_000.0 * p2_g / p2_n,
                fee_bps=10_000.0 * p2_f / p2_n,
            )

        # Update causal A3 edge history from counterfactual prior A2 returns (matching rolling-xenon.ts).
        if arm == "A3_ROLLING_COST_GATED" and counterfactual_p2_returns is not None:
            cf_ret = counterfactual_p2_returns.get(sess.date)
            if cf_ret is not None:
                edge_history.append(cf_ret)

        if is_scored:
            scored_order.append(sess.date)
            daily_gross[sess.date] = day_g
            daily_turnover[sess.date] = day_t
            daily_fees[sess.date] = day_f

        end_in, prev_day = _compute_session_end(sess, meta_list)
        planner.on_session_end(end_in)

    early_rolling = [
        t
        for t in trades
        if t.sleeve == "P2_ROLLING"
        and (t.originating_minute if t.originating_minute is not None else t.signal_minute)
        < EARLY_ROLLING_BEFORE_MINUTE
    ]
    early_rolling_sessions = len({t.session_date for t in early_rolling})
    w1b_entries = sum(1 for t in trades if t.tag == "F3_W1B_ETF")
    w1b_drops = sum(1 for t in trades if t.exit_reason == "F3_W1B_DROP")

    # Same-window sequential Rolling overlap telemetry (anchored to originating_minute).
    roll_windows: dict[tuple[str, int], list[TradeRecord]] = defaultdict(list)
    for t in trades:
        if t.sleeve == "P2_ROLLING":
            win_m = t.originating_minute if t.originating_minute is not None else t.signal_minute
            roll_windows[(t.session_date, win_m)].append(t)
    win_leg_counts = [len(rows) for rows in roll_windows.values()]
    win_gross_vals = [sum(x.gross_pnl_usd for x in rows) for rows in roll_windows.values()]
    rolling_multi_leg_windows = sum(1 for c in win_leg_counts if c >= 2)
    rolling_three_leg_windows = sum(1 for c in win_leg_counts if c >= 3)
    rolling_max_window_legs = max(win_leg_counts) if win_leg_counts else 0
    rolling_worst_window_gross_usd = min(win_gross_vals) if win_gross_vals else 0.0
    rolling_p05_window_gross_usd = float(np.percentile(win_gross_vals, 5)) if win_gross_vals else 0.0
    rolling_windows_le_dec24_loss = sum(1 for g in win_gross_vals if g <= DEC24_SAME_WINDOW_GROSS_LOSS_USD)

    return ArmReplayOutput(
        arm=arm,
        dates=tuple(scored_order),
        daily_gross=daily_gross,
        daily_turnover=daily_turnover,
        daily_fees=daily_fees,
        trades=tuple(trades),
        leader_counts=dict(leader_counts),
        cost_gate_counts=dict(cost_gate_counts),
        rejections=dict(rejections),
        hft_entry_quote_hits=hft_entry_hits,
        hft_entry_attempts=hft_entry_attempts,
        hft_exit_quote_hits=hft_exit_hits,
        hft_unpriced_exits=hft_unpriced_exits,
        hft_spreads_bps=tuple(hft_spreads),
        hft_drifts_bps=tuple(hft_drifts),
        p2_session_returns=p2_session_returns if arm == "A2_ROLLING_CURRENT" else None,
        incomplete_sessions=tuple(incomplete_sessions),
        max_coexisting_positions=max_coexisting_positions,
        sessions_with_coexisting_positions=sessions_with_coexisting_positions,
        early_rolling_entries=len(early_rolling),
        early_rolling_sessions=early_rolling_sessions,
        w1b_entries=w1b_entries,
        w1b_drops=w1b_drops,
        rolling_windows_started=len(roll_windows),
        rolling_multi_leg_windows=rolling_multi_leg_windows,
        rolling_three_leg_windows=rolling_three_leg_windows,
        rolling_max_window_legs=rolling_max_window_legs,
        rolling_worst_window_gross_usd=rolling_worst_window_gross_usd,
        rolling_p05_window_gross_usd=rolling_p05_window_gross_usd,
        rolling_windows_le_dec24_loss=rolling_windows_le_dec24_loss,
        rolling_grace_anti_chase_rejections=rolling_grace_anti_chase_rejections,
    )


def replay_intraday_etf_benchmark(
    sessions: Sequence[XenonSessionData],
    *,
    symbol: str = "QQQ",
    scored_dates: frozenset[str] | None = None,
    equity_usd: float = CURRENT_EQUITY_USD,
    entry_delay_minutes: int = 0,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    hft_latency_ms: int = HFT_LATENCY_MS,
) -> ArmReplayOutput:
    """Passive intraday long ETF benchmark (flat overnight) under identical cost/latency rules."""
    if entry_delay_minutes < 0:
        raise ValueError(f"entry_delay_minutes must be >= 0, got {entry_delay_minutes}")
    if hft_latency_ms < HFT_ANCHOR_DELAY_MS:
        raise ValueError(f"hft_latency_ms must be >= {HFT_ANCHOR_DELAY_MS}, got {hft_latency_ms}")
    scored_set = scored_dates if scored_dates is not None else frozenset(s.date for s in sessions)
    use_hft = q_panels is not None and t_panels is not None

    trades: list[TradeRecord] = []
    daily_gross: dict[str, float] = {}
    daily_turnover: dict[str, float] = {}
    daily_fees: dict[str, float] = {}
    rejections: Counter[str] = Counter()
    leader_counts: Counter[str] = Counter()
    scored_order: list[str] = []
    incomplete_sessions: list[str] = []
    hft_entry_hits = 0
    hft_entry_attempts = 0
    hft_exit_hits = 0
    hft_unpriced_exits = 0
    hft_spreads: list[float] = []
    hft_drifts: list[float] = []

    for sess in sessions:
        if sess.date not in scored_set:
            continue
        scored_order.append(sess.date)
        total_m = sess.total_minutes
        flatten_m = max(1, total_m - HARD_FLAT_BEFORE_CLOSE_MINUTES)
        bmap = sess.bars_by_sym.get(symbol, {})
        open_ms = _session_open_utc_ms(sess.date) if use_hft else 0
        sig_m = 0
        day_g = 0.0
        day_t = 0.0
        day_f = 0.0
        spread_bps: float | None = None
        drift_bps: float | None = None
        quote_filled = False

        if use_hft:
            entry_exec_ms = open_ms + (sig_m + 1 + entry_delay_minutes) * 60_000 + hft_latency_ms
            entry_min = (entry_exec_ms - open_ms) // 60_000
        else:
            entry_min = sig_m + 1 + entry_delay_minutes

        if entry_min >= flatten_m:
            rejections["delayed-past-exit"] += 1
        else:
            sig_b = bmap.get(sig_m)
            ent_b = bmap.get(entry_min)
            ex_b = bmap.get(flatten_m)
            if ent_b is None or ent_b.open <= 0.0:
                rejections["missing-next-open"] += 1
            elif ex_b is None or ex_b.close <= 0.0:
                incomplete_sessions.append(sess.date)
                rejections["unclosed-position-at-session-end"] += 1
            else:
                notional_target = 0.96 * equity_usd
                sh = 0
                ent_px = ent_b.open
                ok_entry = True
                if use_hft:
                    hft_entry_attempts += 1
                    res = _try_hft_entry(
                        sym=symbol,
                        side="LONG",
                        sig_minute=sig_m,
                        signal_close=sig_b.close if sig_b is not None else ent_b.open,
                        prior_1m_vol=sig_b.volume if sig_b is not None else 0.0,
                        notional_usd=notional_target,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                        t_panels=t_panels,
                        enforce_short_gate=False,
                        latency_ms=hft_latency_ms,
                        entry_delay_minutes=entry_delay_minutes,
                    )
                    if isinstance(res, str):
                        rejections[res] += 1
                        ok_entry = False
                    else:
                        sh, ent_px, spread_bps, drift_bps = res
                        hft_entry_hits += 1
                        quote_filled = True
                        if spread_bps is not None:
                            hft_spreads.append(spread_bps)
                        if drift_bps is not None:
                            hft_drifts.append(drift_bps)
                else:
                    sh = int(notional_target // ent_px)
                    ok_entry = sh >= 1

                if ok_entry:
                    exit_px = ex_b.close
                    ok_exit = True
                    if use_hft:
                        ex_ms = open_ms + (flatten_m + 1) * 60_000 + hft_latency_ms
                        eq = _select_hft_quote(q_panels.get((symbol, sess.date)), ex_ms, max_stale_ms=30_000)
                        if eq is not None:
                            exit_px = eq.last_bid_micros / 1_000_000.0
                            hft_exit_hits += 1
                        else:
                            hft_unpriced_exits += 1
                            incomplete_sessions.append(sess.date)
                            rejections["hft-unpriced-exit"] += 1
                            ok_exit = False
                    if ok_exit:
                        ent_n = ent_px * sh
                        ext_n = exit_px * sh
                        g = (exit_px - ent_px) * sh
                        turn = ent_n + ext_n
                        fees = calculate_effective_regulatory_fees(sh, ent_n, ext_n, 1, sess.date)
                        day_g = g
                        day_t = turn
                        day_f = fees
                        leader_counts[symbol] += 1
                        trades.append(
                            TradeRecord(
                                session_date=sess.date,
                                symbol=symbol,
                                tag=f"BH_INTRA_{symbol}",
                                side="LONG",
                                sleeve="OPENING",
                                signal_minute=sig_m,
                                entry_minute=entry_min,
                                exit_minute=flatten_m,
                                shares=sh,
                                entry_price=ent_px,
                                exit_price=exit_px,
                                notional_usd=ent_n,
                                turnover_usd=turn,
                                gross_pnl_usd=g,
                                fees_usd=fees,
                                exit_reason="FLATTEN",
                                rq_bps=None,
                                atr_bps=0.0,
                                macro_bps=None,
                                basket_idx=0,
                                spread_bps=spread_bps,
                                delay_drift_bps=drift_bps,
                                quote_filled=quote_filled,
                            )
                        )

        daily_gross[sess.date] = day_g
        daily_turnover[sess.date] = day_t
        daily_fees[sess.date] = day_f

    return ArmReplayOutput(
        arm="CTRL_BUY_HOLD_QQQ_INTRADAY",
        dates=tuple(scored_order),
        daily_gross=daily_gross,
        daily_turnover=daily_turnover,
        daily_fees=daily_fees,
        trades=tuple(trades),
        leader_counts=dict(leader_counts),
        cost_gate_counts={},
        rejections=dict(rejections),
        hft_entry_quote_hits=hft_entry_hits,
        hft_entry_attempts=hft_entry_attempts,
        hft_exit_quote_hits=hft_exit_hits,
        hft_unpriced_exits=hft_unpriced_exits,
        hft_spreads_bps=tuple(hft_spreads),
        hft_drifts_bps=tuple(hft_drifts),
        incomplete_sessions=tuple(incomplete_sessions),
        max_coexisting_positions=1 if trades else 0,
    )


def replay_5m_standalone(
    sessions: Sequence[XenonSessionData],
    *,
    variant: Literal["rolling", "fixed", "rolling_fade", "noise_area_qqq", "noise_area_qqq_smh"],
    cost_bps_per_side: float = HEADLINE_COST_BPS,
    equity_usd: float = CURRENT_EQUITY_USD,
) -> dict[str, Any]:
    """Standalone afternoon sleeve replay on 2016-2023 5m SIP DEV panel."""
    pol = DEFAULT_XENON_V2D_POLICY
    planner = XenonIntradayCorePlanner(pol)
    meta_list = XENON_SYMBOL_META
    sym_names = [m.symbol for m in meta_list]
    sym_idx = {s: i for i, s in enumerate(sym_names)}
    q_idx = sym_idx["QQQ"]
    prev_day = None
    noise_hist: dict[int, list[float]] = defaultdict(list)
    daily_g: list[float] = []
    daily_n: list[float] = []
    daily_t: list[float] = []
    yearly: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0])
    leaders: Counter[str] = Counter()
    incomplete_sessions: list[str] = []
    n_trades = 0

    for sess in sessions:
        total_m = sess.total_minutes
        flatten_m = max(5, total_m - 5)
        phase_close = min(325, flatten_m - 5)
        planner.on_session_start(
            XenonSessionStartInput(
                date=sess.date,
                equity_usd=equity_usd,
                total_minutes=total_m,
                flatten_before_close_minutes=5,
                symbols=meta_list,
                has_prev_day=(prev_day is not None),
                prev_day=prev_day,
            )
        )
        open_pos: dict[str, dict[str, Any]] = {}
        stopped_sides: set[tuple[str, int]] = set()
        day_g = 0.0
        day_n = 0.0
        day_t = 0.0
        entered_na = False
        qbars = sess.bars_by_sym.get("QQQ", {})
        o0_q = qbars[0].open if 0 in qbars else 0.0
        pv_sum = 0.0
        v_sum = 0.0

        for m in range(0, total_m, 5):
            bq = qbars.get(m)
            if bq is not None and bq.volume > 0:
                pv_sum += bq.vwap * bq.volume
                v_sum += bq.volume
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if m < pos["entry_m"]:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(m)
                if b is None:
                    continue
                s = int(pos["dir"])
                ex: float | None = None
                hit_stop = False
                if s == 1 and b.low <= pos["stop"]:
                    ex = min(b.open, pos["stop"])
                    hit_stop = True
                elif s == -1 and b.high >= pos["stop"]:
                    ex = max(b.open, pos["stop"])
                    hit_stop = True
                elif m >= pos["max_ex"]:
                    ex = b.close
                if ex is not None:
                    if hit_stop:
                        stopped_sides.add((sym, s))
                    sh = int(pos["shares"])
                    g = s * (ex - pos["ent_px"]) * sh
                    tu = (pos["ent_px"] + ex) * sh
                    fees = calculate_historical_regulatory_fees(sh, pos["ent_px"] * sh, ex * sh, s, sess.date)
                    n_p = g - tu * (cost_bps_per_side / 10_000.0) - fees
                    day_g += g
                    day_n += n_p
                    day_t += tu
                    n_trades += 1
                    yr = yearly[sess.date[:4]]
                    yr[0] += g
                    yr[1] += n_p
                    yr[2] += tu
                    yr[3] += 1.0
                    del open_pos[sym]

            sig_end = m + 5
            if variant in ("noise_area_qqq", "noise_area_qqq_smh"):
                if (
                    not open_pos
                    and not entered_na
                    and NOISE_AREA_FIRST_MINUTE <= sig_end <= min(NOISE_AREA_LAST_MINUTE, flatten_m - 30)
                    and sig_end % NOISE_AREA_STEP_MINUTES == 0
                    and o0_q > 0.0
                    and len(noise_hist[sig_end]) >= NOISE_AREA_LOOKBACK_SESSIONS
                    and v_sum > 0.0
                ):
                    bm = qbars.get(m)
                    if bm is not None:
                        band = NOISE_AREA_K_MULT * (sum(noise_hist[sig_end][-NOISE_AREA_LOOKBACK_SESSIONS:]) / 20.0)
                        day_ret = bm.close / o0_q - 1.0
                        vwap_m = pv_sum / v_sum
                        side = (
                            1
                            if (day_ret > band and bm.close > vwap_m)
                            else (-1 if (day_ret < -band and bm.close < vwap_m) else 0)
                        )
                        if side != 0:
                            entered_na = True
                            tsyms = ("QQQ",) if variant == "noise_area_qqq" else ("QQQ", "SMH")
                            leaders[tsyms[0]] += 1
                            cap = 0.96 * equity_usd / float(len(tsyms))
                            for sym in tsyms:
                                if (sym, side) in stopped_sides:
                                    continue
                                nb = sess.bars_by_sym.get(sym, {}).get(sig_end)
                                if nb is None or nb.open <= 0:
                                    continue
                                sh = int(cap // nb.open)
                                if sh < 1:
                                    continue
                                open_pos[sym] = {
                                    "dir": side,
                                    "shares": sh,
                                    "ent_px": nb.open,
                                    "entry_m": sig_end,
                                    "stop": nb.open * (1.0 - side * 0.015),
                                    "max_ex": flatten_m - 5,
                                }
            else:
                is_win = (
                    (sig_end == 180 and sig_end < flatten_m - 30)
                    if variant == "fixed"
                    else (sig_end >= 45 and sig_end < min(330, flatten_m - 30) and sig_end % 15 == 0)
                )
                lb = m - 30
                if is_win and not open_pos and lb >= 0:
                    cm, vm, val_m = _bar_closes_volumes(sess, sym_names, m)
                    clb, _vlb, _val_lb = _bar_closes_volumes(sess, sym_names, lb)
                    if val_m[q_idx] and clb[q_idx] is not None and clb[q_idx] > 0:
                        rq = (cm[q_idx] / clb[q_idx] - 1.0) * 10_000.0
                        if abs(rq) >= 3.0:
                            atr = planner._atr10_bps(len(sym_names))
                            vsc = planner._vol_scale(atr)
                            semis = planner._rank_semis([c if c is not None else float("nan") for c in cm], val_m, atr)
                            etfs = planner._rank_etfs(
                                [c if c is not None else float("nan") for c in cm],
                                [v if v is not None else 0.0 for v in vm],
                                val_m,
                                planner._dvol10(len(sym_names)),
                            )
                            sign = -1 if variant == "rolling_fade" else 1
                            side = (1 if rq > 0 else -1) * sign
                            cands = [(x[1], min(36_000.0 * vsc, 0.96 * equity_usd)) for x in semis[:2]]
                            if etfs:
                                # Live signals.ts:1180 scales etfCapUsd * vsc.
                                cands.append((etfs[0][1], 45_000.0 * vsc))
                            if cands:
                                leaders[cands[0][0]] += 1
                                budget = 0.96 * equity_usd
                                used = 0.0
                                for sym, cap in cands:
                                    if (sym, side) in stopped_sides:
                                        continue
                                    n_u = min(cap, budget - used)
                                    if n_u < 3_000.0:
                                        continue
                                    nb = sess.bars_by_sym.get(sym, {}).get(sig_end)
                                    if nb is None or nb.open <= 0:
                                        continue
                                    sh = int(n_u // nb.open)
                                    if sh < 1:
                                        continue
                                    used += sh * nb.open
                                    open_pos[sym] = {
                                        "dir": side,
                                        "shares": sh,
                                        "ent_px": nb.open,
                                        "entry_m": sig_end,
                                        "stop": nb.open * (1.0 - side * 0.015),
                                        "max_ex": min(sig_end + 150, phase_close),
                                    }

        if open_pos:
            incomplete_sessions.append(sess.date)

        if o0_q > 0.0:
            for sig_end in range(
                NOISE_AREA_FIRST_MINUTE, min(NOISE_AREA_LAST_MINUTE + 1, flatten_m), NOISE_AREA_STEP_MINUTES
            ):
                bm = qbars.get(sig_end - 5)
                if bm is not None:
                    noise_hist[sig_end].append(abs(bm.close / o0_q - 1.0))

        daily_g.append(day_g)
        daily_n.append(day_n)
        daily_t.append(day_t)
        end_in, prev_day = _compute_session_end(sess, meta_list)
        planner.on_session_end(end_in)

    ag = np.asarray(daily_g, dtype=float)
    an = np.asarray(daily_n, dtype=float)
    at = np.asarray(daily_t, dtype=float)
    sr_g = float((ag.mean() / ag.std(ddof=1)) * math.sqrt(252)) if len(ag) > 1 and ag.std(ddof=1) > 0 else 0.0
    sr_n = float((an.mean() / an.std(ddof=1)) * math.sqrt(252)) if len(an) > 1 and an.std(ddof=1) > 0 else 0.0
    pos_yrs = sum(1 for v in yearly.values() if v[1] > 0)
    tot_t = float(at.sum())
    return {
        "variant": variant,
        "sessions": len(sessions),
        "incompleteSessionsCount": len(incomplete_sessions),
        "incompleteSessions": incomplete_sessions,
        "trades": n_trades,
        "grossUsd": round(float(ag.sum()), 2),
        "netUsdAt3bp": round(float(an.sum()), 2),
        "grossBps": round(10_000.0 * float(ag.sum()) / (tot_t / 2.0), 2) if tot_t > 0 else 0.0,
        "netBpsAt3bp": round(10_000.0 * float(an.sum()) / (tot_t / 2.0), 2) if tot_t > 0 else 0.0,
        "grossSharpe": round(sr_g, 3),
        "netSharpeAt3bp": round(sr_n, 3),
        "turnoverUsd": round(tot_t, 2),
        "positiveYears": f"{pos_yrs}/{len(yearly)}",
        "leaders": dict(leaders.most_common(5)),
        "byYear": {
            y: {
                "trades": int(v[3]),
                "grossUsd": round(v[0], 2),
                "netUsdAt3bp": round(v[1], 2),
                "netBpsAt3bp": round(10_000.0 * v[1] / (v[2] / 2.0), 2) if v[2] > 0 else 0.0,
            }
            for y, v in sorted(yearly.items())
        },
    }


# ---------------------------------------------------------------------------
# Statistical rigor, concentration, signal IC, Dec 23 power & Jev break-even
# ---------------------------------------------------------------------------


def circular_block_bootstrap_ci(
    diffs: Sequence[float],
    *,
    block_len: int = BOOTSTRAP_BLOCK_LEN,
    n_draws: int = BOOTSTRAP_DRAWS,
    seed: int = BOOTSTRAP_SEED,
) -> dict[str, float]:
    """10,000-draw circular moving-block bootstrap 95% CI on mean daily PnL difference."""
    arr = np.asarray(diffs, dtype=float)
    n = len(arr)
    if n == 0:
        return {"mean": 0.0, "ci95Low": 0.0, "ci95High": 0.0, "pPositive": 0.0}
    eff_bl = min(block_len, n)
    n_blocks = math.ceil(n / eff_bl)
    rng = np.random.default_rng(seed)
    starts = rng.integers(0, n, size=(n_draws, n_blocks))
    offsets = np.arange(eff_bl)[None, None, :]
    idx = (starts[:, :, None] + offsets) % n
    idx_flat = idx.reshape(n_draws, n_blocks * eff_bl)[:, :n]
    means = arr[idx_flat].mean(axis=1)
    lo, hi = np.percentile(means, [2.5, 97.5])
    return {
        "mean": float(arr.mean()),
        "ci95Low": float(lo),
        "ci95High": float(hi),
        "pPositive": float(np.mean(means > 0.0)),
    }


def paired_block_sign_flip_p(
    diffs: Sequence[float],
    *,
    block_len: int = BOOTSTRAP_BLOCK_LEN,
    n_draws: int = BOOTSTRAP_DRAWS,
    seed: int = BOOTSTRAP_SEED,
) -> float:
    """Two-sided paired block sign-flip permutation p-value (exact H0: E[diff]=0)."""
    arr = np.asarray(diffs, dtype=float)
    n = len(arr)
    if n == 0 or float(np.std(arr)) == 0.0:
        return 1.0
    obs = abs(float(arr.mean()))
    eff_bl = min(block_len, n)
    n_blocks = math.ceil(n / eff_bl)
    block_sums = np.array([arr[i * eff_bl : (i + 1) * eff_bl].sum() for i in range(n_blocks)], dtype=float)
    rng = np.random.default_rng(seed)
    signs = rng.choice((-1.0, 1.0), size=(n_draws, n_blocks))
    perm_means = np.abs((signs * block_sums[None, :]).sum(axis=1) / float(n))
    return float((np.sum(perm_means >= obs) + 1) / (n_draws + 1))


def deflated_sharpe_ratio(daily_returns: Sequence[float], *, n_trials: int = 7) -> float:
    """Bailey & Lopez de Prado Deflated Sharpe Ratio (DSR) in [0, 1]."""
    arr = np.asarray(daily_returns, dtype=float)
    n = len(arr)
    if n < 5:
        return 0.0
    sd = float(arr.std(ddof=1))
    if sd <= 0.0:
        return 0.0
    sr_daily = float(arr.mean() / sd)
    centered = (arr - arr.mean()) / sd
    skew = float(np.mean(centered**3))
    kurt = float(np.mean(centered**4))
    euler_gamma = 0.5772156649015329
    sr_var = max(1.0 / (n - 1), 1e-12)
    z1 = norm.ppf(1.0 - 1.0 / max(n_trials, 2))
    z2 = norm.ppf(1.0 - 1.0 / (max(n_trials, 2) * math.e))
    sr_star = math.sqrt(sr_var) * ((1.0 - euler_gamma) * z1 + euler_gamma * z2)
    denom_sq = 1.0 - skew * sr_daily + ((kurt - 1.0) / 4.0) * (sr_daily**2)
    denom = math.sqrt(max(denom_sq, 1e-9))
    z = (sr_daily - sr_star) * math.sqrt(n - 1) / denom
    return float(norm.cdf(z))


def max_drawdown_usd(daily_pnl: Sequence[float]) -> float:
    if not daily_pnl:
        return 0.0
    eq = np.cumsum(np.asarray(daily_pnl, dtype=float))
    peaks = np.maximum.accumulate(np.concatenate(([0.0], eq)))[1:]
    return float(np.max(peaks - eq)) if len(eq) else 0.0


def ex_top_k_usd(daily_pnl: Sequence[float], k: int = 5) -> float:
    if len(daily_pnl) <= k:
        return 0.0
    return float(np.sum(np.sort(np.asarray(daily_pnl, dtype=float))[:-k]))


def compute_concentration(trades: Sequence[TradeRecord], leader_counts: Mapping[str, int]) -> dict[str, Any]:
    by_sym: dict[str, float] = defaultdict(float)
    total = 0.0
    for t in trades:
        by_sym[t.symbol] += t.notional_usd
        total += t.notional_usd
    shares = {s: v / total for s, v in by_sym.items()} if total > 0 else {}
    ordered = sorted(shares.items(), key=lambda x: -x[1])
    hhi = sum(w * w for w in shares.values())
    tot_leaders = sum(leader_counts.values())
    nvda_leader_share = leader_counts.get("NVDA", 0) / tot_leaders if tot_leaders > 0 else 0.0
    return {
        "symbolNotionalHhi": round(hhi, 4),
        "top1Symbol": ordered[0][0] if ordered else None,
        "top1Share": round(ordered[0][1], 4) if ordered else 0.0,
        "top3Share": round(sum(w for _, w in ordered[:3]), 4) if ordered else 0.0,
        "nvdaLeaderWindows": leader_counts.get("NVDA", 0),
        "totalLeaderWindows": tot_leaders,
        "nvdaLeaderShare": round(nvda_leader_share, 4),
        "symbolShares": {s: round(w, 4) for s, w in ordered},
    }


def _time_bucket(t: TradeRecord) -> str:
    if t.signal_minute <= 105:
        return "01_m45-105"
    if t.signal_minute <= 165:
        return "02_m120-165"
    if t.signal_minute <= 240:
        return "03_m180-240"
    return "04_m255-315"


def _rq_bucket(t: TradeRecord) -> str:
    arq = abs(t.rq_bps or 0.0)
    if arq < 10:
        return "01_3-10bp"
    if arq < 25:
        return "02_10-25bp"
    if arq < 50:
        return "03_25-50bp"
    if arq < 100:
        return "04_50-100bp"
    return "05_100bp+"


def _macro_align(t: TradeRecord) -> str:
    if t.macro_bps is None:
        return "NA"
    return "ALIGNED" if (t.macro_bps > 0) == (t.side == "LONG") else "COUNTER"


def compute_signal_ic(sessions: Sequence[XenonSessionData]) -> list[dict[str, Any]]:
    """Measure predictive IC & overlap-aware session-clustered tStat of 30m QQQ return."""
    rows: list[dict[str, Any]] = []
    for target_sym in ("NVDA", "SMH", "QQQ"):
        for horiz in (15, 30, 60, 149):
            rqs: list[float] = []
            fwds: list[float] = []
            signed_fwds: list[float] = []
            session_means: list[float] = []
            for sess in sessions:
                qbars = sess.bars_by_sym.get("QQQ", {})
                tbars = sess.bars_by_sym.get(target_sym, {})
                flatten = sess.total_minutes - 5
                phase_close = min(P2_MID_EXIT_MINUTE, flatten - 5)
                sess_signed: list[float] = []
                for m in range(ROLLING_FIRST_MINUTE, max_rolling_xenon_minute_exclusive(sess.total_minutes), 15):
                    b0 = qbars.get(m - 30)
                    bm = qbars.get(m)
                    be = tbars.get(m + 1)
                    bx = tbars.get(min(m + 1 + horiz - 1, phase_close))
                    if not (b0 and bm and be and bx and b0.close > 0 and be.open > 0):
                        continue
                    rq = (bm.close / b0.close - 1.0) * 10_000.0
                    if abs(rq) < 3.0:
                        continue
                    fwd = (bx.close / be.open - 1.0) * 10_000.0
                    signed = fwd if rq > 0 else -fwd
                    rqs.append(rq)
                    fwds.append(fwd)
                    signed_fwds.append(signed)
                    sess_signed.append(signed)
                if sess_signed:
                    session_means.append(float(np.mean(sess_signed)))
            if len(signed_fwds) < 5:
                continue
            rqa = np.asarray(rqs, dtype=float)
            fa = np.asarray(fwds, dtype=float)
            sfa = np.asarray(signed_fwds, dtype=float)
            sm = np.asarray(session_means, dtype=float)
            ic = float(np.corrcoef(rqa, fa)[0, 1]) if rqa.std() > 0 and fa.std() > 0 else 0.0
            tstat = (
                float(sm.mean() / (sm.std(ddof=1) / math.sqrt(len(sm)))) if len(sm) > 1 and sm.std(ddof=1) > 0 else 0.0
            )
            rows.append(
                {
                    "target": target_sym,
                    "horizonMinutes": horiz,
                    "n": len(sfa),
                    "nSessions": len(session_means),
                    "corrRqFwd": round(ic, 4),
                    "meanSignedBps": round(float(sfa.mean()), 2),
                    "tStat": round(tstat, 2),
                    "sessionClusteredTStat": round(tstat, 2),
                    "uncondLongBps": round(float(fa.mean()), 2),
                }
            )
    return rows


def compute_rolling_decomposition(trades: Sequence[TradeRecord], cost_bps_per_side: float = 3.0) -> dict[str, Any]:
    p2_trades = [t for t in trades if t.sleeve == "P2_ROLLING"]

    def _agg(key_fn: Any) -> dict[str, dict[str, Any]]:
        grp: dict[str, list[TradeRecord]] = defaultdict(list)
        for t in p2_trades:
            grp[str(key_fn(t))].append(t)
        out: dict[str, dict[str, Any]] = {}
        for k in sorted(grp):
            rows = grp[k]
            g = sum(x.gross_pnl_usd for x in rows)
            tu = sum(x.turnover_usd for x in rows)
            fe = sum(x.fees_usd for x in rows)
            n_p = g - fe - tu * (cost_bps_per_side / 10_000.0)
            wr = 100.0 * sum(1 for x in rows if x.gross_pnl_usd > 0) / len(rows)
            out[k] = {
                "n": len(rows),
                "grossUsd": round(g, 2),
                "netUsdAt3bp": round(n_p, 2),
                "grossBps": round(10_000.0 * g / (tu / 2.0), 2) if tu > 0 else 0.0,
                "netBpsAt3bp": round(10_000.0 * n_p / (tu / 2.0), 2) if tu > 0 else 0.0,
                "winRatePct": round(wr, 1),
            }
        return out

    return {
        "tradeCount": len(p2_trades),
        "byYear": _agg(lambda t: t.session_date[:4]),
        "bySymbol": _agg(lambda t: t.symbol),
        "bySide": _agg(lambda t: t.side),
        "byExitReason": _agg(lambda t: t.exit_reason),
        "byBasketIndex": _agg(lambda t: f"{min(t.basket_idx, 4)}{'+' if t.basket_idx >= 4 else ''}"),
        "byTimeBucket": _agg(_time_bucket),
        "byRqBucket": _agg(_rq_bucket),
        "byMacroAlign": _agg(_macro_align),
    }


def compute_rank_semis_leader_audit(
    sessions: Sequence[XenonSessionData],
    *,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
    equity_usd: float = CURRENT_EQUITY_USD,
) -> dict[str, Any]:
    """Count #1 rankSemis leader across every active rolling window in the panel."""
    pol = DEFAULT_XENON_V2D_POLICY
    planner = XenonIntradayCorePlanner(pol)
    sym_names = [m.symbol for m in meta_list]
    prev_day = None
    leader_counts: Counter[str] = Counter()
    total_windows = 0
    for sess in sessions:
        planner.on_session_start(
            XenonSessionStartInput(
                date=sess.date,
                equity_usd=equity_usd,
                total_minutes=sess.total_minutes,
                flatten_before_close_minutes=pol.hard_flat_before_close_minutes,
                symbols=meta_list,
                has_prev_day=(prev_day is not None),
                prev_day=prev_day,
            )
        )
        atr = planner._atr10_bps(len(sym_names))
        for m in range(ROLLING_FIRST_MINUTE, max_rolling_xenon_minute_exclusive(sess.total_minutes), 15):
            cm = [
                sess.bars_by_sym.get(s, {}).get(m).close if m in sess.bars_by_sym.get(s, {}) else float("nan")
                for s in sym_names
            ]
            val_m = [math.isfinite(c) for c in cm]
            semis = planner._rank_semis(cm, val_m, atr)
            if semis:
                leader_counts[semis[0][1]] += 1
                total_windows += 1
        end_in, prev_day = _compute_session_end(sess, meta_list)
        planner.on_session_end(end_in)
    return {
        "sessions": len(sessions),
        "totalActiveWindows": total_windows,
        "leaderCounts": dict(leader_counts),
        "nvdaShare": round(leader_counts.get("NVDA", 0) / total_windows, 6) if total_windows > 0 else 0.0,
    }


def compute_dec23_and_jev_breakeven(
    inc_daily_pnl: Sequence[float],
    gross_bps: float,
    round_trip_cost_bps: float = 6.0,
    observed_usd: float = DEC23_PAPER_CONTRIBUTION_USD,
) -> dict[str, Any]:
    """Quantify statistical power of Dec 23 +$395.10 and break-even lift needed from Jev VETO_ONLY."""
    arr = np.asarray(inc_daily_pnl, dtype=float)
    mean_d = float(arr.mean()) if len(arr) else 0.0
    sd_d = float(arr.std(ddof=1)) if len(arr) > 1 else 0.0
    z_obs = (observed_usd - mean_d) / sd_d if sd_d > 0 else 0.0
    emp_prob = float(np.mean(arr >= observed_usd)) if len(arr) else 0.0
    # Min sessions N for 80% power at two-sided alpha=0.05 to detect |mean_d| from 0
    min_n_80pct = math.ceil(((1.96 + 0.8416) * sd_d / abs(mean_d)) ** 2) if abs(mean_d) > 0 and sd_d > 0 else None
    breakeven: dict[str, dict[str, float]] = {}
    for r in (0.05, 0.10, 0.20, 0.30):
        # (1-r)*g_adm + r*g_rej = g, and require g_adm = c -> g_rej = (g - (1-r)*c) / r
        g_rej = (gross_bps - (1.0 - r) * round_trip_cost_bps) / r
        breakeven[f"veto_{int(r * 100)}pct"] = {
            "rejectRate": r,
            "requiredRejectedMeanGrossBps": round(g_rej, 2),
            "requiredLiftVsMeanBps": round(gross_bps - g_rej, 2),
        }
    return {
        "observedDec23Usd": observed_usd,
        "empiricalMeanDailyUsd": round(mean_d, 2),
        "empiricalStdDailyUsd": round(sd_d, 2),
        "zScoreOfDec23": round(z_obs, 2),
        "empiricalProbGeDec23": round(emp_prob, 4),
        "minSessionsFor80PctPower": min_n_80pct,
        "observedGrossBps": round(gross_bps, 2),
        "roundTripCostBps": round(round_trip_cost_bps, 2),
        "jevVetoBreakEven": breakeven,
    }


def summarize_panel(
    panel_name: str,
    sessions: Sequence[XenonSessionData],
    *,
    scored_dates: frozenset[str] | None = None,
    equity_usd: float = CURRENT_EQUITY_USD,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    run_loso: bool = False,
) -> dict[str, Any]:
    """Evaluate all 7 frozen arms (stacked + standalone) on one study panel."""
    outputs: dict[str, ArmReplayOutput] = {}
    outputs["A2_ROLLING_CURRENT"] = replay_arm_1m(
        sessions,
        "A2_ROLLING_CURRENT",
        scored_dates=scored_dates,
        include_opening=True,
        equity_usd=equity_usd,
        meta_list=meta_list,
        q_panels=q_panels,
        t_panels=t_panels,
    )
    cf_p2 = outputs["A2_ROLLING_CURRENT"].p2_session_returns or {}
    for arm in ARM_NAMES:
        if arm == "A2_ROLLING_CURRENT":
            continue
        outputs[arm] = replay_arm_1m(
            sessions,
            arm,
            scored_dates=scored_dates,
            include_opening=True,
            equity_usd=equity_usd,
            meta_list=meta_list,
            q_panels=q_panels,
            t_panels=t_panels,
            counterfactual_p2_returns=cf_p2 if arm == "A3_ROLLING_COST_GATED" else None,
        )

    a0 = outputs["A0_RETIRE_OFF"]
    a0_net3 = a0.daily_net(HEADLINE_COST_BPS)
    a0_inc_set = frozenset(a0.incomplete_sessions)
    a0_turn = sum(a0.daily_turnover.values())
    a2 = outputs["A2_ROLLING_CURRENT"]
    a2_net3 = a2.daily_net(HEADLINE_COST_BPS)
    a2_inc_set = frozenset(a2.incomplete_sessions)
    a2_inc3 = [a2_net3[i] - a0_net3[i] for i, d in enumerate(a0.dates) if d not in a0_inc_set and d not in a2_inc_set]

    arms_summary: dict[str, Any] = {}
    cscv_inputs: dict[str, list[float]] = {}
    for arm in ARM_NAMES:
        out = outputs[arm]
        out_inc_set = frozenset(out.incomplete_sessions)
        cost_surface: dict[str, dict[str, float]] = {}
        for bps in COST_TIERS_BPS:
            dn = out.daily_net(bps)
            arr = np.asarray(dn, dtype=float)
            sr = float((arr.mean() / arr.std(ddof=1)) * math.sqrt(252)) if len(arr) > 1 and arr.std(ddof=1) > 0 else 0.0
            cost_surface[f"{int(bps)}bp"] = {
                "netUsd": round(float(arr.sum()), 2),
                "dailyMeanUsd": round(float(arr.mean()), 2) if len(arr) else 0.0,
                "sharpe": round(sr, 3),
                "maxDdUsd": round(max_drawdown_usd(dn), 2),
                "exTop5Usd": round(ex_top_k_usd(dn, 5), 2),
            }
        dn3 = out.daily_net(HEADLINE_COST_BPS)
        inc3 = [dn3[i] - a0_net3[i] for i, d in enumerate(a0.dates) if d not in a0_inc_set and d not in out_inc_set]
        inc_vs_a2 = [
            dn3[i] - a2_net3[i] for i, d in enumerate(a0.dates) if d not in a2_inc_set and d not in out_inc_set
        ]
        boot = circular_block_bootstrap_ci(inc3)
        p_vs_a0 = paired_block_sign_flip_p(inc3) if arm != "A0_RETIRE_OFF" else 1.0
        p_vs_a2 = paired_block_sign_flip_p(inc_vs_a2) if arm != "A2_ROLLING_CURRENT" else 1.0
        turn_tot = sum(out.daily_turnover.values())
        gross_tot = sum(out.daily_gross.values())
        if arm != "A0_RETIRE_OFF":
            cscv_inputs[arm] = dn3

        entry: dict[str, Any] = {
            "sessions": len(out.dates),
            "incompleteSessionsCount": len(out.incomplete_sessions),
            "incompleteSessions": list(out.incomplete_sessions),
            "trades": len(out.trades),
            "grossUsd": round(gross_tot, 2),
            "feesUsd": round(sum(out.daily_fees.values()), 2),
            "turnoverUsd": round(turn_tot, 2),
            "turnoverMultVsA0": round(turn_tot / a0_turn, 3) if a0_turn > 0 else 0.0,
            "costSurface": cost_surface,
            "incrementalVsA0At3bp": {
                "completePairedSessions": len(inc3),
                "totalUsd": round(float(sum(inc3)), 2),
                "meanDailyUsd": round(boot["mean"], 2),
                "ci95LowUsd": round(boot["ci95Low"], 2),
                "ci95HighUsd": round(boot["ci95High"], 2),
                "pPositive": round(boot["pPositive"], 4),
                "pairedBlockSignFlipP": round(p_vs_a0, 4),
            },
            "pairedVsA2BlockSignFlipP": round(p_vs_a2, 4),
            "dsrAt3bp": round(deflated_sharpe_ratio(dn3, n_trials=len(ARM_NAMES)), 4),
            "concentration": compute_concentration(out.trades, out.leader_counts),
            "costGateCounts": out.cost_gate_counts,
            "rejections": out.rejections,
        }
        if q_panels is not None:
            entry["hftExecution"] = {
                "entryAttempts": out.hft_entry_attempts,
                "entryQuoteHits": out.hft_entry_quote_hits,
                "fillRate": round(out.hft_entry_quote_hits / out.hft_entry_attempts, 4)
                if out.hft_entry_attempts > 0
                else 0.0,
                "exitQuoteHits": out.hft_exit_quote_hits,
                "unpricedExits": out.hft_unpriced_exits,
                "medianSpreadBps": round(float(np.median(out.hft_spreads_bps)), 2) if out.hft_spreads_bps else None,
                "p95SpreadBps": round(float(np.percentile(out.hft_spreads_bps, 95)), 2)
                if out.hft_spreads_bps
                else None,
                "meanDelayDriftBps": round(float(np.mean(out.hft_drifts_bps)), 2) if out.hft_drifts_bps else None,
            }
        arms_summary[arm] = entry

    # Matched one-order-per-decision comparison (matching deployed selectFundedXenonBasket cadence).
    single_order_outputs: dict[str, ArmReplayOutput] = {}
    for s_arm in ("A0_RETIRE_OFF", "A2_ROLLING_CURRENT", "A5_NOISE_AREA_QQQ_K15"):
        single_order_outputs[s_arm] = replay_arm_1m(
            sessions,
            s_arm,
            scored_dates=scored_dates,
            include_opening=True,
            single_order_per_decision=True,
            equity_usd=equity_usd,
            meta_list=meta_list,
            q_panels=q_panels,
            t_panels=t_panels,
        )
    s_a0 = single_order_outputs["A0_RETIRE_OFF"]
    s_a0_net3 = s_a0.daily_net(HEADLINE_COST_BPS)
    s_a0_inc_set = frozenset(s_a0.incomplete_sessions)
    s_a0_turn = sum(s_a0.daily_turnover.values())
    single_order_cmp: dict[str, Any] = {}
    for s_arm, s_out in single_order_outputs.items():
        s_dn3 = s_out.daily_net(HEADLINE_COST_BPS)
        s_dn5 = s_out.daily_net(5.0)
        s_inc_set = frozenset(s_out.incomplete_sessions)
        s_inc3 = [
            s_dn3[i] - s_a0_net3[i] for i, d in enumerate(s_a0.dates) if d not in s_a0_inc_set and d not in s_inc_set
        ]
        s_turn = sum(s_out.daily_turnover.values())
        s_boot = circular_block_bootstrap_ci(s_inc3)
        s_p = paired_block_sign_flip_p(s_inc3) if s_arm != "A0_RETIRE_OFF" else 1.0
        single_order_cmp[s_arm] = {
            "trades": len(s_out.trades),
            "incompleteSessionsCount": len(s_out.incomplete_sessions),
            "grossUsd": round(sum(s_out.daily_gross.values()), 2),
            "netUsdAt3bp": round(float(sum(s_dn3)), 2),
            "netUsdAt5bp": round(float(sum(s_dn5)), 2),
            "turnoverUsd": round(s_turn, 2),
            "turnoverMultVsA0": round(s_turn / s_a0_turn, 3) if s_a0_turn > 0 else 0.0,
            "incrementalVsA0At3bp": {
                "completePairedSessions": len(s_inc3),
                "totalUsd": round(float(sum(s_inc3)), 2),
                "ci95LowUsd": round(s_boot["ci95Low"], 2),
                "ci95HighUsd": round(s_boot["ci95High"], 2),
                "pairedBlockSignFlipP": round(s_p, 4),
            },
            "concentration": compute_concentration(s_out.trades, s_out.leader_counts),
        }

    # Standalone afternoon sleeves (without Opening Xenon).
    standalone: dict[str, Any] = {}
    for arm in (
        "A1_FIXED_P2_M180",
        "A2_ROLLING_CURRENT",
        "A4_ROLLING_STRONG_1X",
        "A5_NOISE_AREA_QQQ_K15",
        "A6_NOISE_AREA_QQQ_SMH_K15",
    ):
        st = replay_arm_1m(
            sessions,
            arm,
            scored_dates=scored_dates,
            include_opening=False,
            equity_usd=equity_usd,
            meta_list=meta_list,
            q_panels=q_panels,
            t_panels=t_panels,
        )
        dn3 = st.daily_net(HEADLINE_COST_BPS)
        arr = np.asarray(dn3, dtype=float)
        tu = sum(st.daily_turnover.values())
        g = sum(st.daily_gross.values())
        sr = float((arr.mean() / arr.std(ddof=1)) * math.sqrt(252)) if len(arr) > 1 and arr.std(ddof=1) > 0 else 0.0
        standalone[arm] = {
            "trades": len(st.trades),
            "incompleteSessionsCount": len(st.incomplete_sessions),
            "grossUsd": round(g, 2),
            "grossBps": round(10_000.0 * g / (tu / 2.0), 2) if tu > 0 else 0.0,
            "netUsdAt3bp": round(float(arr.sum()), 2),
            "netBpsAt3bp": round(10_000.0 * float(arr.sum()) / (tu / 2.0), 2) if tu > 0 else 0.0,
            "netUsdAt5bp": round(float(sum(st.daily_net(5.0))), 2),
            "sharpeAt3bp": round(sr, 3),
            "turnoverUsd": round(tu, 2),
            "concentration": compute_concentration(st.trades, st.leader_counts),
        }

    # CSCV PBO across non-null arms A1..A6.
    pbo_res = compute_cscv_pbo(cscv_inputs, groups=8) if len(a0.dates) >= 16 else {"pbo": None, "splits": 0}

    # True excluded-symbol LOSO on A2_ROLLING_CURRENT (incremental vs A0) and A5_NOISE_AREA_QQQ_K15.
    loso: dict[str, dict[str, Any]] = {}
    if run_loso:
        for ex_sym in LOSO_SYMBOLS:
            sub_meta = tuple(m for m in meta_list if m.symbol != ex_sym)
            o0 = replay_arm_1m(
                sessions, "A0_RETIRE_OFF", scored_dates=scored_dates, equity_usd=equity_usd, meta_list=sub_meta
            )
            o2 = replay_arm_1m(
                sessions, "A2_ROLLING_CURRENT", scored_dates=scored_dates, equity_usd=equity_usd, meta_list=sub_meta
            )
            inc_tot = sum(o2.daily_net(HEADLINE_COST_BPS)) - sum(o0.daily_net(HEADLINE_COST_BPS))
            loso[ex_sym] = {
                "a2NetUsdAt3bp": round(sum(o2.daily_net(HEADLINE_COST_BPS)), 2),
                "a0NetUsdAt3bp": round(sum(o0.daily_net(HEADLINE_COST_BPS)), 2),
                "a2IncrementalUsdAt3bp": round(inc_tot, 2),
                "a2GrossUsd": round(sum(o2.daily_gross.values()), 2),
            }

    # Dec 23 power & Jev veto break-even using standalone A2 gross bps.
    a2_st_gbps = standalone["A2_ROLLING_CURRENT"]["grossBps"]
    dec23 = compute_dec23_and_jev_breakeven(a2_inc3, gross_bps=a2_st_gbps, round_trip_cost_bps=6.0)

    scored_sessions = [s for s in sessions if scored_dates is None or s.date in scored_dates]
    return {
        "panel": panel_name,
        "sessions": len(a0.dates),
        "startDate": a0.dates[0] if a0.dates else None,
        "endDate": a0.dates[-1] if a0.dates else None,
        "arms": arms_summary,
        "singleOrderPerDecisionComparison": single_order_cmp,
        "standaloneAfternoon": standalone,
        "cscvPbo": pbo_res.get("pbo"),
        "rollingDecomposition": compute_rolling_decomposition(a2.trades, HEADLINE_COST_BPS),
        "signalIc": compute_signal_ic(scored_sessions),
        "dec23AndJevBreakEven": dec23,
        "losoExcludingSymbol": loso,
    }


def evaluate_challenger_gates(metrics: Mapping[str, Any]) -> tuple[str, dict[str, bool]]:
    """Evaluate pre-registered pass gates for A5_NOISE_AREA_QQQ_K15 across study panels."""
    panels = metrics["panels"]
    dev1 = panels["DEV_SIP_1M_2024_2025"]["arms"]["A5_NOISE_AREA_QQQ_K15"]
    test1 = panels["CHRON_TEST_SIP_1M_2026"]["arms"]["A5_NOISE_AREA_QQQ_K15"]
    iex1 = panels["CHRON_TEST_IEX_1M_2026"]["arms"]["A5_NOISE_AREA_QQQ_K15"]
    hft5 = panels["CHRON_TEST_HFT_5S_2026"]["arms"]["A5_NOISE_AREA_QQQ_K15"]

    zero_incomplete = all(
        panels[pname]["arms"][arm]["incompleteSessionsCount"] == 0
        for pname in (
            "DEV_SIP_1M_2024_2025",
            "CHRON_TEST_SIP_1M_2026",
            "CHRON_TEST_IEX_1M_2026",
            "CHRON_TEST_HFT_5S_2026",
        )
        for arm in ("A0_RETIRE_OFF", "A5_NOISE_AREA_QQQ_K15")
    )

    gates = {
        "zero_incomplete_sessions": zero_incomplete,
        "dev_inc_pos_3bp": dev1["incrementalVsA0At3bp"]["totalUsd"] > 0.0,
        "dev_inc_pos_5bp": dev1["costSurface"]["5bp"]["netUsd"]
        > panels["DEV_SIP_1M_2024_2025"]["arms"]["A0_RETIRE_OFF"]["costSurface"]["5bp"]["netUsd"],
        "test_sip_inc_pos_3bp": test1["incrementalVsA0At3bp"]["totalUsd"] > 0.0,
        "test_sip_inc_pos_5bp": test1["costSurface"]["5bp"]["netUsd"]
        > panels["CHRON_TEST_SIP_1M_2026"]["arms"]["A0_RETIRE_OFF"]["costSurface"]["5bp"]["netUsd"],
        "test_sip_boot_ci_low_gt_0": test1["incrementalVsA0At3bp"]["ci95LowUsd"] > 0.0,
        "test_sip_p_le_005": test1["incrementalVsA0At3bp"]["pairedBlockSignFlipP"] <= 0.05,
        "test_sip_dsr_ge_095": test1["dsrAt3bp"] >= 0.95,
        "test_sip_ex_top5_gt_a0": test1["costSurface"]["3bp"]["exTop5Usd"]
        > panels["CHRON_TEST_SIP_1M_2026"]["arms"]["A0_RETIRE_OFF"]["costSurface"]["3bp"]["exTop5Usd"],
        "test_iex_inc_pos_3bp": iex1["incrementalVsA0At3bp"]["totalUsd"] > 0.0,
        "hft_5s_inc_pos_0bp": hft5["costSurface"]["0bp"]["netUsd"]
        > panels["CHRON_TEST_HFT_5S_2026"]["arms"]["A0_RETIRE_OFF"]["costSurface"]["0bp"]["netUsd"],
        "hft_5s_inc_pos_3bp": hft5["incrementalVsA0At3bp"]["totalUsd"] > 0.0,
    }
    verdict = "PROMOTE_CANDIDATE_RESEARCH" if all(gates.values()) else "NO_PROMOTION"
    return verdict, gates


# ---------------------------------------------------------------------------
# Joint 2x2 omission experiment: Rolling x 10:00 QQQ W1B
# ---------------------------------------------------------------------------


def _compute_paired_delta_stats(diffs: Sequence[float]) -> dict[str, Any]:
    boot = circular_block_bootstrap_ci(diffs)
    p_val = paired_block_sign_flip_p(diffs)
    n = len(diffs)
    return {
        "completePairedSessions": n,
        "totalUsd": round(float(sum(diffs)), 2),
        "meanDailyUsd": round(boot["mean"], 2) if n else 0.0,
        "ci95LowUsd": round(boot["ci95Low"], 2),
        "ci95HighUsd": round(boot["ci95High"], 2),
        "pPositive": round(boot["pPositive"], 4),
        "pairedBlockSignFlipP": round(p_val, 4),
    }


def _summarize_single_replay(
    out: ArmReplayOutput,
    *,
    base_turnover: float,
    n_trials: int,
    is_hft: bool,
) -> dict[str, Any]:
    inc_set = frozenset(out.incomplete_sessions)
    cost_surface: dict[str, dict[str, float]] = {}
    for bps in COST_TIERS_BPS:
        dn = out.daily_net(bps)
        arr = np.asarray(dn, dtype=float)
        sr = float((arr.mean() / arr.std(ddof=1)) * math.sqrt(252)) if len(arr) > 1 and arr.std(ddof=1) > 0 else 0.0
        pos_pct = float(100.0 * np.mean(arr > 0.0)) if len(arr) else 0.0
        cost_surface[f"{int(bps)}bp"] = {
            "netUsd": round(float(arr.sum()), 2),
            "dailyMeanUsd": round(float(arr.mean()), 2) if len(arr) else 0.0,
            "sharpe": round(sr, 3),
            "maxDdUsd": round(max_drawdown_usd(dn), 2),
            "exTop5Usd": round(ex_top_k_usd(dn, 5), 2),
            "positiveSessionsPct": round(pos_pct, 2),
        }

    dn3 = out.daily_net(HEADLINE_COST_BPS)
    dn5 = out.daily_net(5.0)
    by_year_dates: dict[str, list[int]] = defaultdict(list)
    for i, d in enumerate(out.dates):
        by_year_dates[d[:4]].append(i)
    by_year_trades: Counter[str] = Counter(t.session_date[:4] for t in out.trades)
    by_year: dict[str, dict[str, Any]] = {}
    for yr in sorted(by_year_dates):
        idxs = by_year_dates[yr]
        g_yr = sum(out.daily_gross[out.dates[i]] for i in idxs)
        n3_yr = sum(dn3[i] for i in idxs)
        n5_yr = sum(dn5[i] for i in idxs)
        by_year[yr] = {
            "sessions": len(idxs),
            "trades": by_year_trades.get(yr, 0),
            "grossUsd": round(g_yr, 2),
            "netUsdAt3bp": round(n3_yr, 2),
            "dailyMeanUsdAt3bp": round(n3_yr / len(idxs), 2) if idxs else 0.0,
            "netUsdAt5bp": round(n5_yr, 2),
        }

    turn_tot = sum(out.daily_turnover.values())
    gross_tot = sum(out.daily_gross.values())
    fees_tot = sum(out.daily_fees.values())
    be_bps = round(10_000.0 * (gross_tot - fees_tot) / turn_tot, 2) if turn_tot > 0 else None

    row: dict[str, Any] = {
        "sessions": len(out.dates),
        "completeSessions": len(out.dates) - len(inc_set),
        "incompleteSessionsCount": len(out.incomplete_sessions),
        "incompleteSessions": list(out.incomplete_sessions),
        "trades": len(out.trades),
        "w1bEntries": out.w1b_entries,
        "w1bDrops": out.w1b_drops,
        "earlyRollingEntries": out.early_rolling_entries,
        "earlyRollingSessions": out.early_rolling_sessions,
        "maxCoexistingPositions": out.max_coexisting_positions,
        "sessionsWithCoexistingPositions": out.sessions_with_coexisting_positions,
        "sameWindowRollingOverlap": {
            "windowsStarted": out.rolling_windows_started,
            "multiLegWindows": out.rolling_multi_leg_windows,
            "threeLegWindows": out.rolling_three_leg_windows,
            "maxWindowLegs": out.rolling_max_window_legs,
            "worstWindowGrossUsd": round(out.rolling_worst_window_gross_usd, 2),
            "p05WindowGrossUsd": round(out.rolling_p05_window_gross_usd, 2),
            "windowsLeDec24Loss": out.rolling_windows_le_dec24_loss,
            "graceAntiChaseRejections": out.rolling_grace_anti_chase_rejections,
        },
        "grossUsd": round(gross_tot, 2),
        "feesUsd": round(fees_tot, 2),
        "turnoverUsd": round(turn_tot, 2),
        "turnoverMultVsBaseline": round(turn_tot / base_turnover, 3) if base_turnover > 0 else 0.0,
        "breakEvenCostBpsPerSide": be_bps,
        "costSurface": cost_surface,
        "byYear": by_year,
        "dsrAt3bp": round(deflated_sharpe_ratio(dn3, n_trials=n_trials), 4),
        "concentration": compute_concentration(out.trades, out.leader_counts),
        "rejections": out.rejections,
    }
    if is_hft:
        row["hftExecution"] = {
            "entryAttempts": out.hft_entry_attempts,
            "entryQuoteHits": out.hft_entry_quote_hits,
            "fillRate": round(out.hft_entry_quote_hits / out.hft_entry_attempts, 4)
            if out.hft_entry_attempts > 0
            else 0.0,
            "exitQuoteHits": out.hft_exit_quote_hits,
            "unpricedExits": out.hft_unpriced_exits,
            "medianSpreadBps": round(float(np.median(out.hft_spreads_bps)), 2) if out.hft_spreads_bps else None,
            "p95SpreadBps": round(float(np.percentile(out.hft_spreads_bps, 95)), 2) if out.hft_spreads_bps else None,
            "meanDelayDriftBps": round(float(np.mean(out.hft_drifts_bps)), 2) if out.hft_drifts_bps else None,
        }
    return row


def _run_joint_omission_regime(
    sessions: Sequence[XenonSessionData],
    *,
    regime_name: str,
    scored_dates: frozenset[str] | None,
    equity_usd: float,
    single_order_per_decision: bool,
    grace_minutes: int = 0,
    cadence_label: str = "single_order_proxy",
    entry_delay_minutes: int,
    meta_list: Sequence[XenonSymbolMeta],
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None,
    hft_latency_ms: int,
) -> dict[str, Any]:
    """Run the 2x2 Rolling x W1B omission matrix plus matched controls on identical sessions."""
    common_kw: dict[str, Any] = {
        "scored_dates": scored_dates,
        "single_order_per_decision": single_order_per_decision,
        "grace_minutes": grace_minutes,
        "entry_delay_minutes": entry_delay_minutes,
        "hft_latency_ms": hft_latency_ms,
        "equity_usd": equity_usd,
        "meta_list": meta_list,
        "q_panels": q_panels,
        "t_panels": t_panels,
    }
    cells: dict[str, ArmReplayOutput] = {
        "J00_KEEP_ROLLING_KEEP_W1B": replay_arm_1m(
            sessions, "A2_ROLLING_CURRENT", include_opening=True, include_w1b=True, **common_kw
        ),
        "J01_KEEP_ROLLING_OMIT_W1B": replay_arm_1m(
            sessions, "A2_ROLLING_CURRENT", include_opening=True, include_w1b=False, **common_kw
        ),
        "J10_OMIT_ROLLING_KEEP_W1B": replay_arm_1m(
            sessions, "A0_RETIRE_OFF", include_opening=True, include_w1b=True, **common_kw
        ),
        "J11_OMIT_ROLLING_OMIT_W1B": replay_arm_1m(
            sessions, "A0_RETIRE_OFF", include_opening=True, include_w1b=False, **common_kw
        ),
    }

    dates = cells["J00_KEEP_ROLLING_KEEP_W1B"].dates
    zeros = {d: 0.0 for d in dates}
    controls: dict[str, ArmReplayOutput] = {
        "CTRL_CASH_FLAT": ArmReplayOutput(
            arm="CTRL_CASH_FLAT",
            dates=dates,
            daily_gross=dict(zeros),
            daily_turnover=dict(zeros),
            daily_fees=dict(zeros),
            trades=(),
            leader_counts={},
            cost_gate_counts={},
            rejections={},
        ),
        "CTRL_ROLLING_ONLY": replay_arm_1m(
            sessions, "A2_ROLLING_CURRENT", include_opening=False, include_w1b=False, **common_kw
        ),
        "CTRL_W1B_ONLY": replay_arm_1m(
            sessions,
            "A0_RETIRE_OFF",
            include_opening=True,
            include_w1b=True,
            execute_opening_m1=False,
            **common_kw,
        ),
        "CTRL_BUY_HOLD_QQQ_INTRADAY": replay_intraday_etf_benchmark(
            sessions,
            symbol="QQQ",
            scored_dates=scored_dates,
            equity_usd=equity_usd,
            entry_delay_minutes=entry_delay_minutes,
            q_panels=q_panels,
            t_panels=t_panels,
            hft_latency_ms=hft_latency_ms,
        ),
    }

    for name, out in (*cells.items(), *controls.items()):
        if out.dates != dates:
            raise ValueError(f"Date alignment mismatch in joint omission regime {regime_name}: {name}")

    is_hft = q_panels is not None and t_panels is not None
    base_turnover = sum(cells["J00_KEEP_ROLLING_KEEP_W1B"].daily_turnover.values())
    n_trials = len(JOINT_OMISSION_CELLS)

    cell_inc_union = frozenset().union(*(frozenset(o.incomplete_sessions) for o in cells.values()))
    paired_idx = [i for i, d in enumerate(dates) if d not in cell_inc_union]
    qqq_inc = frozenset(controls["CTRL_BUY_HOLD_QQQ_INTRADAY"].incomplete_sessions)
    paired_qqq_idx = [i for i in paired_idx if dates[i] not in qqq_inc]

    paired_by_cost: dict[str, dict[str, Any]] = {}
    for bps in COST_TIERS_BPS:
        j00 = cells["J00_KEEP_ROLLING_KEEP_W1B"].daily_net(bps)
        j01 = cells["J01_KEEP_ROLLING_OMIT_W1B"].daily_net(bps)
        j10 = cells["J10_OMIT_ROLLING_KEEP_W1B"].daily_net(bps)
        j11 = cells["J11_OMIT_ROLLING_OMIT_W1B"].daily_net(bps)
        bh = controls["CTRL_BUY_HOLD_QQQ_INTRADAY"].daily_net(bps)

        omit_roll = [j10[i] - j00[i] for i in paired_idx]
        omit_w1b = [j01[i] - j00[i] for i in paired_idx]
        omit_w1b_given_no_roll = [j11[i] - j10[i] for i in paired_idx]
        omit_roll_given_no_w1b = [j11[i] - j01[i] for i in paired_idx]
        joint = [j11[i] - j00[i] for i in paired_idx]
        sum_separate = [omit_roll[k] + omit_w1b[k] for k in range(len(paired_idx))]
        interaction = [joint[k] - sum_separate[k] for k in range(len(paired_idx))]
        j11_vs_qqq = [j11[i] - bh[i] for i in paired_qqq_idx]
        cell_vs_cash = {
            cell: _compute_paired_delta_stats([cells[cell].daily_net(bps)[i] for i in paired_idx])
            for cell in JOINT_OMISSION_CELLS
        }

        paired_by_cost[f"{int(bps)}bp"] = {
            "omitRollingOnly": _compute_paired_delta_stats(omit_roll),
            "omitW1bOnly": _compute_paired_delta_stats(omit_w1b),
            "omitW1bGivenNoRolling": _compute_paired_delta_stats(omit_w1b_given_no_roll),
            "omitRollingGivenNoW1b": _compute_paired_delta_stats(omit_roll_given_no_w1b),
            "jointOmission": _compute_paired_delta_stats(joint),
            "sumOfSeparateOmissions": _compute_paired_delta_stats(sum_separate),
            "interaction": _compute_paired_delta_stats(interaction),
            "cellVsCash": cell_vs_cash,
            "j11VsCash": cell_vs_cash["J11_OMIT_ROLLING_OMIT_W1B"],
            "j11VsQqqIntraday": _compute_paired_delta_stats(j11_vs_qqq),
        }

    p2_j00 = sum(1 for t in cells["J00_KEEP_ROLLING_KEEP_W1B"].trades if t.sleeve == "P2_ROLLING")
    p2_j01 = sum(1 for t in cells["J01_KEEP_ROLLING_OMIT_W1B"].trades if t.sleeve == "P2_ROLLING")
    slot_reuse = {
        "extraEarlyRollingTradesOnW1bOmission": (
            cells["J01_KEEP_ROLLING_OMIT_W1B"].early_rolling_entries
            - cells["J00_KEEP_ROLLING_KEEP_W1B"].early_rolling_entries
        ),
        "extraEarlyRollingSessionsOnW1bOmission": (
            cells["J01_KEEP_ROLLING_OMIT_W1B"].early_rolling_sessions
            - cells["J00_KEEP_ROLLING_KEEP_W1B"].early_rolling_sessions
        ),
        "extraTotalRollingTradesOnW1bOmission": p2_j01 - p2_j00,
        "w1bTradesRemovedInJ01": (
            cells["J00_KEEP_ROLLING_KEEP_W1B"].w1b_entries - cells["J01_KEEP_ROLLING_OMIT_W1B"].w1b_entries
        ),
        "w1bTradesRemovedInJ11": (
            cells["J10_OMIT_ROLLING_KEEP_W1B"].w1b_entries - cells["J11_OMIT_ROLLING_OMIT_W1B"].w1b_entries
        ),
        "coexistingSessionsByCell": {k: o.sessions_with_coexisting_positions for k, o in cells.items()},
        "maxCoexistingByCell": {k: o.max_coexisting_positions for k, o in cells.items()},
        "rollingThreeLegWindowsJ00": cells["J00_KEEP_ROLLING_KEEP_W1B"].rolling_three_leg_windows,
        "rollingThreeLegWindowsJ01": cells["J01_KEEP_ROLLING_OMIT_W1B"].rolling_three_leg_windows,
        "worstRollingWindowGrossJ00": round(cells["J00_KEEP_ROLLING_KEEP_W1B"].rolling_worst_window_gross_usd, 2),
        "windowsLeDec24LossJ00": cells["J00_KEEP_ROLLING_KEEP_W1B"].rolling_windows_le_dec24_loss,
    }

    return {
        "regime": regime_name,
        "cadenceModel": cadence_label,
        "graceMinutes": grace_minutes,
        "singleOrderPerDecision": single_order_per_decision,
        "entryDelayMinutes": entry_delay_minutes,
        "hftLatencyMs": hft_latency_ms if is_hft else None,
        "completePairedSessions": len(paired_idx),
        "incompleteUnionSessions": len(cell_inc_union),
        "cells": {
            k: _summarize_single_replay(o, base_turnover=base_turnover, n_trials=n_trials, is_hft=is_hft)
            for k, o in cells.items()
        },
        "controls": {
            k: _summarize_single_replay(o, base_turnover=base_turnover, n_trials=n_trials, is_hft=is_hft)
            for k, o in controls.items()
        },
        "pairedContrasts": paired_by_cost,
        "slotReuseDiagnostics": slot_reuse,
    }


def summarize_joint_omission_panel(
    panel_name: str,
    sessions: Sequence[XenonSessionData],
    *,
    scored_dates: frozenset[str] | None = None,
    equity_usd: float = CURRENT_EQUITY_USD,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    run_loso: bool = False,
) -> dict[str, Any]:
    """Run the 2x2 Rolling x W1B omission matrix across cadence and late-execution regimes."""
    is_hft = q_panels is not None and t_panels is not None
    regimes: dict[str, Any] = {}
    if is_hft:
        for lat_ms in HFT_LATENCY_GRID_MS:
            rname = f"v59_seq_grace_hft_{lat_ms // 1000}s"
            regimes[rname] = _run_joint_omission_regime(
                sessions,
                regime_name=rname,
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=True,
                grace_minutes=GRACE_MINUTES_V59,
                cadence_label="actual_v59_seq_grace",
                entry_delay_minutes=0,
                meta_list=meta_list,
                q_panels=q_panels,
                t_panels=t_panels,
                hft_latency_ms=lat_ms,
            )
        for lat_ms in HFT_LATENCY_GRID_MS:
            rname = f"single_hft_{lat_ms // 1000}s"
            regimes[rname] = _run_joint_omission_regime(
                sessions,
                regime_name=rname,
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=True,
                grace_minutes=0,
                cadence_label="single_order_proxy",
                entry_delay_minutes=0,
                meta_list=meta_list,
                q_panels=q_panels,
                t_panels=t_panels,
                hft_latency_ms=lat_ms,
            )
        for lat_ms in HFT_LATENCY_GRID_MS[:2]:
            rname = f"multileg_hft_{lat_ms // 1000}s"
            regimes[rname] = _run_joint_omission_regime(
                sessions,
                regime_name=rname,
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=False,
                grace_minutes=0,
                cadence_label="multileg_simultaneous",
                entry_delay_minutes=0,
                meta_list=meta_list,
                q_panels=q_panels,
                t_panels=t_panels,
                hft_latency_ms=lat_ms,
            )
    else:
        for delay_m in LATE_EXECUTION_DELAYS_MINUTES:
            rname = f"v59_seq_grace_delay_{delay_m}m"
            regimes[rname] = _run_joint_omission_regime(
                sessions,
                regime_name=rname,
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=True,
                grace_minutes=GRACE_MINUTES_V59,
                cadence_label="actual_v59_seq_grace",
                entry_delay_minutes=delay_m,
                meta_list=meta_list,
                q_panels=None,
                t_panels=None,
                hft_latency_ms=HFT_LATENCY_MS,
            )
        for delay_m in LATE_EXECUTION_DELAYS_MINUTES:
            rname = f"single_delay_{delay_m}m"
            regimes[rname] = _run_joint_omission_regime(
                sessions,
                regime_name=rname,
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=True,
                grace_minutes=0,
                cadence_label="single_order_proxy",
                entry_delay_minutes=delay_m,
                meta_list=meta_list,
                q_panels=None,
                t_panels=None,
                hft_latency_ms=HFT_LATENCY_MS,
            )
        for delay_m in LATE_EXECUTION_DELAYS_MINUTES[:2]:
            rname = f"multileg_delay_{delay_m}m"
            regimes[rname] = _run_joint_omission_regime(
                sessions,
                regime_name=rname,
                scored_dates=scored_dates,
                equity_usd=equity_usd,
                single_order_per_decision=False,
                grace_minutes=0,
                cadence_label="multileg_simultaneous",
                entry_delay_minutes=delay_m,
                meta_list=meta_list,
                q_panels=None,
                t_panels=None,
                hft_latency_ms=HFT_LATENCY_MS,
            )

    loso_single: dict[str, dict[str, Any]] = {}
    loso_grace: dict[str, dict[str, Any]] = {}
    if run_loso and not is_hft:
        for ex_sym in LOSO_SYMBOLS:
            sub_meta = tuple(m for m in meta_list if m.symbol != ex_sym)
            row_s: dict[str, Any] = {}
            row_g: dict[str, Any] = {}
            for delay_m in (0, 1):
                for target_row, g_min in ((row_s, 0), (row_g, GRACE_MINUTES_V59)):
                    o_j00 = replay_arm_1m(
                        sessions,
                        "A2_ROLLING_CURRENT",
                        scored_dates=scored_dates,
                        include_opening=True,
                        include_w1b=True,
                        single_order_per_decision=True,
                        grace_minutes=g_min,
                        entry_delay_minutes=delay_m,
                        equity_usd=equity_usd,
                        meta_list=sub_meta,
                    )
                    o_j11 = replay_arm_1m(
                        sessions,
                        "A0_RETIRE_OFF",
                        scored_dates=scored_dates,
                        include_opening=True,
                        include_w1b=False,
                        single_order_per_decision=True,
                        grace_minutes=g_min,
                        entry_delay_minutes=delay_m,
                        equity_usd=equity_usd,
                        meta_list=sub_meta,
                    )
                    j00_3 = sum(o_j00.daily_net(HEADLINE_COST_BPS))
                    j11_3 = sum(o_j11.daily_net(HEADLINE_COST_BPS))
                    target_row[f"delay_{delay_m}m"] = {
                        "j00NetUsdAt3bp": round(j00_3, 2),
                        "j11NetUsdAt3bp": round(j11_3, 2),
                        "jointOmissionDeltaUsdAt3bp": round(j11_3 - j00_3, 2),
                    }
            loso_single[ex_sym] = row_s
            loso_grace[ex_sym] = row_g

    first_regime = next(iter(regimes.values()))
    sample_dates = sessions[0].date if sessions else None
    end_date = sessions[-1].date if sessions else None
    if scored_dates is not None:
        ordered_scored = sorted(scored_dates)
        sample_dates = ordered_scored[0] if ordered_scored else None
        end_date = ordered_scored[-1] if ordered_scored else None
    return {
        "panel": panel_name,
        "equityUsd": equity_usd,
        "sessions": first_regime["cells"]["J00_KEEP_ROLLING_KEEP_W1B"]["sessions"],
        "startDate": sample_dates,
        "endDate": end_date,
        "regimes": regimes,
        "losoExcludingSymbolV59SeqGrace": loso_grace,
        "losoExcludingSymbolSingleOrder": loso_single,
    }


def _evaluate_survival_for_cadence(
    joint_panels: Mapping[str, Any],
    *,
    d0_key: str,
    d1_key: str,
    hft20_key: str,
    hft45_key: str,
) -> dict[str, Any]:
    """Evaluate 2x2 policy survival gates under one explicit cadence model."""
    dev = joint_panels["DEV_SIP_1M_2024_2025"]["regimes"]
    test = joint_panels["CHRON_TEST_SIP_1M_2026"]["regimes"]
    pair = joint_panels["PAIRED_SIP_1M_2024_2026"]["regimes"]
    iex = joint_panels["CHRON_TEST_IEX_1M_2026"]["regimes"]
    hft = joint_panels["CHRON_TEST_HFT_5S_2026"]["regimes"]

    per_policy_gates: dict[str, dict[str, bool]] = {}
    surviving: list[str] = []

    for cell in JOINT_OMISSION_CELLS:
        zero_inc = all(
            [
                dev[d0_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                dev[d1_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                test[d0_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                test[d1_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                pair[d0_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                pair[d1_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                iex[d1_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                hft[hft20_key]["cells"][cell]["incompleteSessionsCount"] == 0,
                hft[hft45_key]["cells"][cell]["incompleteSessionsCount"] == 0,
            ]
        )
        c_net3_pair_d1 = pair[d1_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"]
        qqq_net3_pair_d1 = pair[d1_key]["controls"]["CTRL_BUY_HOLD_QQQ_INTRADAY"]["costSurface"]["3bp"]["netUsd"]
        beats_cash_ci = pair[d1_key]["pairedContrasts"]["3bp"]["cellVsCash"][cell]["ci95LowUsd"] > 0.0
        gates = {
            "zero_incomplete_sessions": zero_inc,
            "beats_j00_dev_delay0_3bp": (
                dev[d0_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"]
                >= dev[d0_key]["cells"]["J00_KEEP_ROLLING_KEEP_W1B"]["costSurface"]["3bp"]["netUsd"]
            ),
            "beats_j00_dev_delay1_3bp": (
                dev[d1_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"]
                >= dev[d1_key]["cells"]["J00_KEEP_ROLLING_KEEP_W1B"]["costSurface"]["3bp"]["netUsd"]
            ),
            "beats_j00_test_sip_delay0_3bp": (
                test[d0_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"]
                >= test[d0_key]["cells"]["J00_KEEP_ROLLING_KEEP_W1B"]["costSurface"]["3bp"]["netUsd"]
            ),
            "beats_j00_test_sip_delay1_3bp": (
                test[d1_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"]
                >= test[d1_key]["cells"]["J00_KEEP_ROLLING_KEEP_W1B"]["costSurface"]["3bp"]["netUsd"]
            ),
            "positive_dev_delay0_3bp": dev[d0_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"] > 0.0,
            "positive_dev_delay1_3bp": dev[d1_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"] > 0.0,
            "positive_test_sip_delay0_3bp": test[d0_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"] > 0.0,
            "positive_test_sip_delay1_3bp": test[d1_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"] > 0.0,
            "positive_paired_729_delay1_5bp": pair[d1_key]["cells"][cell]["costSurface"]["5bp"]["netUsd"] > 0.0,
            "positive_iex_delay1_3bp": iex[d1_key]["cells"][cell]["costSurface"]["3bp"]["netUsd"] > 0.0,
            "positive_hft_20s_0bp": hft[hft20_key]["cells"][cell]["costSurface"]["0bp"]["netUsd"] > 0.0,
            "positive_hft_45s_0bp": hft[hft45_key]["cells"][cell]["costSurface"]["0bp"]["netUsd"] > 0.0,
            "beats_cash_729_delay1_3bp_ci_low_gt_0": beats_cash_ci,
            "beats_qqq_intraday_729_delay1_3bp": c_net3_pair_d1 > qqq_net3_pair_d1,
        }
        per_policy_gates[cell] = gates
        if all(gates.values()):
            surviving.append(cell)

    best_d1 = max(
        JOINT_OMISSION_CELLS,
        key=lambda c: pair[d1_key]["cells"][c]["costSurface"]["3bp"]["netUsd"],
    )
    best_hft45 = max(
        JOINT_OMISSION_CELLS,
        key=lambda c: hft[hft45_key]["cells"][c]["costSurface"]["0bp"]["netUsd"],
    )
    j11_gates = per_policy_gates["J11_OMIT_ROLLING_OMIT_W1B"]
    best_surviving = (
        max(surviving, key=lambda c: pair[d1_key]["cells"][c]["costSurface"]["3bp"]["netUsd"]) if surviving else None
    )
    if best_surviving == "J11_OMIT_ROLLING_OMIT_W1B":
        verdict = "JOINT_OMISSION_SURVIVES_LATE_COSTED"
    elif best_surviving is not None:
        verdict = f"{best_surviving}_SURVIVES_LATE_COSTED"
    elif (
        best_d1 == "J11_OMIT_ROLLING_OMIT_W1B"
        and j11_gates["beats_j00_dev_delay0_3bp"]
        and j11_gates["beats_j00_dev_delay1_3bp"]
        and j11_gates["beats_j00_test_sip_delay0_3bp"]
        and j11_gates["beats_j00_test_sip_delay1_3bp"]
    ):
        verdict = "JOINT_OMISSION_DOMINATES_BASELINE_BUT_FAILS_STANDALONE_SURVIVAL"
    else:
        verdict = "NO_POLICY_SURVIVES"

    return {
        "verdict": verdict,
        "survivingStandalonePolicies": surviving,
        "bestSurvivingPolicy": best_surviving,
        "bestPolicyAtDelay1m3bp729d": best_d1,
        "bestPolicyAtHft45s0bp": best_hft45,
        "perPolicyGates": per_policy_gates,
    }


def evaluate_joint_omission_survival(joint_panels: Mapping[str, Any]) -> dict[str, Any]:
    """Evaluate 2x2 policy survival separately for actual v59 sequential grace vs single-order proxy."""
    actual = _evaluate_survival_for_cadence(
        joint_panels,
        d0_key="v59_seq_grace_delay_0m",
        d1_key="v59_seq_grace_delay_1m",
        hft20_key="v59_seq_grace_hft_20s",
        hft45_key="v59_seq_grace_hft_45s",
    )
    proxy = _evaluate_survival_for_cadence(
        joint_panels,
        d0_key="single_delay_0m",
        d1_key="single_delay_1m",
        hft20_key="single_hft_20s",
        hft45_key="single_hft_45s",
    )
    return {
        **actual,
        "actualBehaviorV59SeqGrace": actual,
        "singleOrderControlProxy": proxy,
    }


def _render_joint_omission_lines(joint_data: Mapping[str, Any]) -> list[str]:
    surv = joint_data["survival"]
    actual_s = surv.get("actualBehaviorV59SeqGrace", surv)
    proxy_s = surv.get("singleOrderControlProxy", surv)
    lines: list[str] = [
        "",
        f"=== JOINT 2X2 OMISSION EXPERIMENT (Rolling x 10:00 QQQ W1B) | equity=${joint_data['equityUsd']:,.2f} ===",
        f"JOINT_VERDICT (ACTUAL_V59_SEQ_GRACE): {actual_s['verdict']}",
        f"  ACTUAL_V59_SEQ_GRACE SURVIVING={actual_s['survivingStandalonePolicies']}"
        f" | BEST_729D_D1_3BP={actual_s['bestPolicyAtDelay1m3bp729d']}"
        f" | BEST_HFT45S_0BP={actual_s['bestPolicyAtHft45s0bp']}",
        f"  SINGLE_ORDER_PROXY   SURVIVING={proxy_s['survivingStandalonePolicies']}"
        f" | BEST_729D_D1_3BP={proxy_s['bestPolicyAtDelay1m3bp729d']}"
        f" | BEST_HFT45S_0BP={proxy_s['bestPolicyAtHft45s0bp']}",
    ]
    for pname, panel in joint_data["panels"].items():
        lines.append("")
        span = f"{panel['startDate']}..{panel['endDate']}"
        lines.append(f"--- JOINT PANEL: {pname} ({panel['sessions']} sessions, {span}) ---")
        for rname, reg in panel["regimes"].items():
            pc3 = reg["pairedContrasts"]["3bp"]
            sr = reg["slotReuseDiagnostics"]
            cadence_tag = str(reg.get("cadenceModel", "single_order_proxy")).upper()
            lines.append(
                f"  [{rname} | {cadence_tag} g={reg.get('graceMinutes', 0)}]"
                f" paired={reg['completePairedSessions']} incUnion={reg['incompleteUnionSessions']}"
                f" | slotReuse(+earlyRoll={sr['extraEarlyRollingTradesOnW1bOmission']} tr /"
                f" {sr['extraEarlyRollingSessionsOnW1bOmission']} d,"
                f" +totRoll={sr['extraTotalRollingTradesOnW1bOmission']})"
                f" | 3legWin(J00={sr.get('rollingThreeLegWindowsJ00', 0)},"
                f" J01={sr.get('rollingThreeLegWindowsJ01', 0)},"
                f" worstJ00=${sr.get('worstRollingWindowGrossJ00', 0.0):+,.2f},"
                f" <=dec24={sr.get('windowsLeDec24LossJ00', 0)})"
            )
            for cell in JOINT_OMISSION_CELLS:
                row = reg["cells"][cell]
                c0 = row["costSurface"]["0bp"]
                c3 = row["costSurface"]["3bp"]
                c5 = row["costSurface"]["5bp"]
                c3_s = f"3bp=${c3['netUsd']:+10,.2f} ({c3['dailyMeanUsd']:+6.2f}/d, SR={c3['sharpe']:+.2f})"
                lines.append(
                    f"    {cell:26s} | tr={row['trades']:4d} w1b={row['w1bEntries']:3d}"
                    f" eRoll={row['earlyRollingEntries']:3d}"
                    f" coex={row['sessionsWithCoexistingPositions']:3d}d(max={row['maxCoexistingPositions']})"
                    f" | 0bp=${c0['netUsd']:+10,.2f} | {c3_s}"
                    f" | 5bp=${c5['netUsd']:+10,.2f} | BE={row['breakEvenCostBpsPerSide']}bp"
                )
            for ctrl in JOINT_OMISSION_CONTROLS:
                row = reg["controls"][ctrl]
                c0 = row["costSurface"]["0bp"]
                c3 = row["costSurface"]["3bp"]
                c5 = row["costSurface"]["5bp"]
                c3_s = f"3bp=${c3['netUsd']:+10,.2f} ({c3['dailyMeanUsd']:+6.2f}/d, SR={c3['sharpe']:+.2f})"
                lines.append(
                    f"    {ctrl:26s} | tr={row['trades']:4d}"
                    f" | 0bp=${c0['netUsd']:+10,.2f} | {c3_s}"
                    f" | 5bp=${c5['netUsd']:+10,.2f} | BE={row['breakEvenCostBpsPerSide']}bp"
                )
            om_r = pc3["omitRollingOnly"]
            om_w = pc3["omitW1bOnly"]
            j_om = pc3["jointOmission"]
            s_om = pc3["sumOfSeparateOmissions"]
            inter = pc3["interaction"]
            inter_s = f"interaction={inter['meanDailyUsd']:+.2f}/d ({inter['totalUsd']:+.2f})"
            lines.append(
                f"    DELTA@3bp: omitRoll={om_r['meanDailyUsd']:+.2f}/d (p={om_r['pairedBlockSignFlipP']:.4f})"
                f" | omitW1b={om_w['meanDailyUsd']:+.2f}/d (p={om_w['pairedBlockSignFlipP']:.4f})"
                f" | joint={j_om['meanDailyUsd']:+.2f}/d (p={j_om['pairedBlockSignFlipP']:.4f})"
                f" | sum={s_om['meanDailyUsd']:+.2f}/d"
                f" | {inter_s} p={inter['pairedBlockSignFlipP']:.4f}"
            )
    return lines


def run_joint_omission_study(
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = DEFAULT_HFT_VAULT,
    *,
    equity_usd: float = CURRENT_EQUITY_USD,
) -> tuple[dict[str, Any], str]:
    """Run only the 2x2 Rolling x W1B joint omission study across all 5 NVMe vault panels."""
    digests = verify_vaults(bundle_dir, hft_dir)
    sip_1m_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"

    s_dev_1m = load_sip_1m_pre2026_sessions(sip_1m_path, cal_2426_path, end_date_exclusive="2026-01-01")
    s_test_1m_raw = load_sip_1m_sessions_range(
        sip_1m_path, cal_2426_path, start_date_inclusive="2026-01-01", end_date_exclusive="2027-01-01"
    )
    warmup_2025 = s_dev_1m[-WARMUP_SESSIONS:]
    test_dates = frozenset(s.date for s in s_test_1m_raw)
    s_paired_729 = [*s_dev_1m, *s_test_1m_raw]

    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(iex_1m_path)
    all_iex_dates = sorted({d for (_s, d) in rth_bars})
    close_mins_iex = resolve_session_close_minutes(all_iex_dates)
    iex_sessions = build_xenon_sessions_from_rth_bars(rth_bars, close_mins_iex)

    hft_candidate_dates = [d for d in all_iex_dates if d >= "2026-11-16" and d != HFT_MISSING_QUOTE_DATE]
    q_panels, t_panels, q_dates = load_hft_5s_panels_for_dates(
        hft_dir, XENON_CANDIDATE_SYMBOLS, frozenset(hft_candidate_dates)
    )
    hft_active_dates = frozenset(d for d in hft_candidate_dates if d in q_dates)

    joint_panels = {
        "DEV_SIP_1M_2024_2025": summarize_joint_omission_panel(
            "DEV_SIP_1M_2024_2025", s_dev_1m, equity_usd=equity_usd, run_loso=True
        ),
        "CHRON_TEST_SIP_1M_2026": summarize_joint_omission_panel(
            "CHRON_TEST_SIP_1M_2026",
            [*warmup_2025, *s_test_1m_raw],
            scored_dates=test_dates,
            equity_usd=equity_usd,
            run_loso=True,
        ),
        "PAIRED_SIP_1M_2024_2026": summarize_joint_omission_panel(
            "PAIRED_SIP_1M_2024_2026", s_paired_729, equity_usd=equity_usd, run_loso=False
        ),
        "CHRON_TEST_IEX_1M_2026": summarize_joint_omission_panel(
            "CHRON_TEST_IEX_1M_2026", iex_sessions, equity_usd=equity_usd, run_loso=False
        ),
        "CHRON_TEST_HFT_5S_2026": summarize_joint_omission_panel(
            "CHRON_TEST_HFT_5S_2026",
            iex_sessions,
            scored_dates=hft_active_dates,
            equity_usd=equity_usd,
            q_panels=q_panels,
            t_panels=t_panels,
            run_loso=False,
        ),
    }
    joint_data = {
        "equityUsd": equity_usd,
        "panels": joint_panels,
        "survival": evaluate_joint_omission_survival(joint_panels),
    }
    metrics = {
        "schemaVersion": "bayn.rolling-xenon-joint-omission.v1",
        "studyDate": "2026-12-26",
        "vaultDigests": digests,
        "equityUsd": equity_usd,
        "jointOmission2x2": joint_data,
    }
    proof = "\n".join(_render_joint_omission_lines(joint_data)).lstrip("\n") + "\n"
    return metrics, proof


def run_full_study(
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = DEFAULT_HFT_VAULT,
    *,
    equity_usd: float = CURRENT_EQUITY_USD,
) -> tuple[dict[str, Any], str]:
    """Run the deterministic Rolling Xenon economic study across all 5 study panels."""
    digests = verify_vaults(bundle_dir, hft_dir)

    sip_5m_path = bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_1623_path = bundle_dir / "sip-multiyear/calendar_2016_2023.json"
    sip_1m_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"

    # Panel 1: DEV 2016-2023 5m SIP (standalone afternoon sleeves)
    s_5m = load_sip_5m_dev_sessions(sip_5m_path, cal_1623_path)
    dev_5m_results = {
        v: replay_5m_standalone(s_5m, variant=v, equity_usd=equity_usd)
        for v in ("rolling", "fixed", "rolling_fade", "noise_area_qqq", "noise_area_qqq_smh")
    }

    # Panel 2: DEV 2024-2025 1m SIP (strictly < 2026-01-01; reuses xenon_unseen_regime loader)
    s_dev_1m = load_sip_1m_pre2026_sessions(sip_1m_path, cal_2426_path, end_date_exclusive="2026-01-01")
    dev_1m_panel = summarize_panel("DEV_SIP_1M_2024_2025", s_dev_1m, equity_usd=equity_usd, run_loso=True)

    # Panel 3: Chronological test split 2026 1m SIP (>= 2026-01-01; causal warmup from 2025)
    s_test_1m_raw = load_sip_1m_sessions_range(
        sip_1m_path, cal_2426_path, start_date_inclusive="2026-01-01", end_date_exclusive="2027-01-01"
    )
    warmup_2025 = s_dev_1m[-WARMUP_SESSIONS:]
    test_dates = frozenset(s.date for s in s_test_1m_raw)
    test_1m_panel = summarize_panel(
        "CHRON_TEST_SIP_1M_2026",
        [*warmup_2025, *s_test_1m_raw],
        scored_dates=test_dates,
        equity_usd=equity_usd,
        run_loso=True,
    )

    # Panel 4: Chronological test split 2026 IEX 1m (ClickHouse)
    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(iex_1m_path)
    all_iex_dates = sorted({d for (_s, d) in rth_bars})
    close_mins_iex = resolve_session_close_minutes(all_iex_dates)
    iex_sessions = build_xenon_sessions_from_rth_bars(rth_bars, close_mins_iex)
    iex_1m_panel = summarize_panel("CHRON_TEST_IEX_1M_2026", iex_sessions, equity_usd=equity_usd, run_loso=False)
    iex_leader_audit = compute_rank_semis_leader_audit(iex_sessions, equity_usd=equity_usd)

    # Panel 5: Chronological test split 2026 HFT 5s quote-crossing (23 sessions excl. 2026-12-04)
    hft_candidate_dates = [d for d in all_iex_dates if d >= "2026-11-16" and d != HFT_MISSING_QUOTE_DATE]
    hft_scored = frozenset(hft_candidate_dates)
    q_panels, t_panels, q_dates = load_hft_5s_panels_for_dates(hft_dir, XENON_CANDIDATE_SYMBOLS, hft_scored)
    hft_active_dates = frozenset(d for d in hft_candidate_dates if d in q_dates)
    hft_5s_panel = summarize_panel(
        "CHRON_TEST_HFT_5S_2026",
        iex_sessions,
        scored_dates=hft_active_dates,
        equity_usd=equity_usd,
        q_panels=q_panels,
        t_panels=t_panels,
        run_loso=False,
    )

    # Joint 2x2 omission experiment (Rolling x 10:00 QQQ W1B) across all 5 panels.
    s_paired_729 = [*s_dev_1m, *s_test_1m_raw]
    joint_panels = {
        "DEV_SIP_1M_2024_2025": summarize_joint_omission_panel(
            "DEV_SIP_1M_2024_2025", s_dev_1m, equity_usd=equity_usd, run_loso=True
        ),
        "CHRON_TEST_SIP_1M_2026": summarize_joint_omission_panel(
            "CHRON_TEST_SIP_1M_2026",
            [*warmup_2025, *s_test_1m_raw],
            scored_dates=test_dates,
            equity_usd=equity_usd,
            run_loso=True,
        ),
        "PAIRED_SIP_1M_2024_2026": summarize_joint_omission_panel(
            "PAIRED_SIP_1M_2024_2026", s_paired_729, equity_usd=equity_usd, run_loso=False
        ),
        "CHRON_TEST_IEX_1M_2026": summarize_joint_omission_panel(
            "CHRON_TEST_IEX_1M_2026", iex_sessions, equity_usd=equity_usd, run_loso=False
        ),
        "CHRON_TEST_HFT_5S_2026": summarize_joint_omission_panel(
            "CHRON_TEST_HFT_5S_2026",
            iex_sessions,
            scored_dates=hft_active_dates,
            equity_usd=equity_usd,
            q_panels=q_panels,
            t_panels=t_panels,
            run_loso=False,
        ),
    }
    joint_data = {
        "equityUsd": equity_usd,
        "panels": joint_panels,
        "survival": evaluate_joint_omission_survival(joint_panels),
    }

    metrics: dict[str, Any] = {
        "schemaVersion": "bayn.rolling-xenon-economics.v4",
        "studyDate": "2026-12-26",
        "vaultDigests": digests,
        "dataSplitDisclosure": (
            "Today's earlier study already examined Jan 2 to Dec 18, 2026, and Dec 21 workers studied "
            "overlapping SIP, IEX, and quote panels. The 2026 panels are a chronological test split within "
            "this experiment, NOT globally unseen out-of-sample data."
        ),
        "deployedPaperBehavior": (
            "PRs #17572 and #17576 submit active Rolling PAPER orders; rolling-xenon-cost-shadow is a "
            "reporting diagnostic only (scorecard tool), NOT a live execution gate."
        ),
        "productionVsModelContrast": PRODUCTION_VS_MODEL_CONTRAST,
        "optionalDec23S3Accessible": False,
        "optionalDec23S3Disclosure": (
            "No AWS/S3 credentials mounted in pod (NoCredentialsError); Dec 23 S3 archives were not read."
        ),
        "matchedJevV116RollingReceiptsAvailable": False,
        "equityUsd": equity_usd,
        "dev5mStandalone2016_2023": dev_5m_results,
        "iexRankSemisLeaderAudit": iex_leader_audit,
        "panels": {
            "DEV_SIP_1M_2024_2025": dev_1m_panel,
            "CHRON_TEST_SIP_1M_2026": test_1m_panel,
            "CHRON_TEST_IEX_1M_2026": iex_1m_panel,
            "CHRON_TEST_HFT_5S_2026": hft_5s_panel,
        },
        "jointOmission2x2": joint_data,
        "continuationConditions": [
            (
                "Require >= 20 live PAPER sessions with matched jev-1.16.0 Rolling receipts "
                "and ZERO unpriced/incomplete marks."
            ),
            "Require positive net incremental PnL vs A0_RETIRE_OFF at both 3 bp and 5 bp/side after SEC/CAT/TAF fees.",
            (
                "Require circular 5-session block bootstrap 95% CI lower bound > $0/day "
                "and paired block sign-flip p <= 0.05."
            ),
            (
                "Require mean realized spread + 20s adverse drift strictly below gross edge bps "
                "with >= 80% executable fill rate."
            ),
            (
                "Replace static rankSemis constants (NVDA 0.85/45k) with live quote-measured spread/depth "
                "before any re-enablement."
            ),
        ],
    }

    challenger_verdict, challenger_gates = evaluate_challenger_gates(metrics)
    metrics["challengerVerdict"] = challenger_verdict
    metrics["challengerGates"] = challenger_gates
    dev_a2_inc = dev_1m_panel["arms"]["A2_ROLLING_CURRENT"]["incrementalVsA0At3bp"]["totalUsd"]
    test_a2_inc = test_1m_panel["arms"]["A2_ROLLING_CURRENT"]["incrementalVsA0At3bp"]["totalUsd"]
    metrics["verdict"] = "RETIRE_ROLLING_RECOMMENDED" if (dev_a2_inc <= 0.0 and test_a2_inc <= 0.0) else "NO_PROMOTION"

    proof = _render_proof(metrics)
    return metrics, proof


def _render_proof(metrics: Mapping[str, Any]) -> str:
    lines: list[str] = [
        "=== ROLLING XENON INDEPENDENT ECONOMIC INVESTIGATION ===",
        f"VERDICT: {metrics['verdict']} | CHALLENGER_VERDICT: {metrics['challengerVerdict']}",
        f"MATCHED_JEV_V116_ROLLING_RECEIPTS: {metrics['matchedJevV116RollingReceiptsAvailable']}",
        f"OPTIONAL_DEC23_S3_ACCESSIBLE: {metrics['optionalDec23S3Accessible']}",
        f"DATA_SPLIT: {metrics['dataSplitDisclosure']}",
        f"DEPLOYED_PAPER: {metrics['deployedPaperBehavior']}",
        "",
        "--- PRODUCTION VS MODEL CONTRAST ---",
    ]
    for k, row in metrics["productionVsModelContrast"].items():
        lines.append(f"  {k}: {row['impact']}")
    lines.extend(
        [
            "",
            "--- IEX 2026 RANKSEMIS LEADER AUDIT ---",
            json.dumps(metrics["iexRankSemisLeaderAudit"], sort_keys=True),
            "",
            "--- DEV 5M SIP 2016-2023 STANDALONE (2,012 sessions) ---",
        ]
    )
    for v, row in metrics["dev5mStandalone2016_2023"].items():
        g_part = f"gross=${row['grossUsd']:+10,.2f} ({row['grossBps']:+5.1f}bp, SR={row['grossSharpe']:+.2f})"
        n_part = (
            f"net@3bp=${row['netUsdAt3bp']:+10,.2f} ({row['netBpsAt3bp']:+5.1f}bp, SR={row['netSharpeAt3bp']:+.2f})"
        )
        lines.append(f"  {v:20s} | tr={row['trades']:5d} | {g_part} | {n_part} | posYrs={row['positiveYears']}")
    for pname, panel in metrics["panels"].items():
        lines.append("")
        span = f"{panel['startDate']}..{panel['endDate']}"
        lines.append(f"--- PANEL: {pname} ({panel['sessions']} sessions, {span}) | CSCV_PBO={panel['cscvPbo']} ---")
        for arm, row in panel["arms"].items():
            c0 = row["costSurface"]["0bp"]
            c3 = row["costSurface"]["3bp"]
            c5 = row["costSurface"]["5bp"]
            inc = row["incrementalVsA0At3bp"]
            hft_str = ""
            if "hftExecution" in row:
                he = row["hftExecution"]
                hft_str = (
                    f" | fill={he['fillRate']:.2f} unpriced={he['unpricedExits']}"
                    f" medSpd={he['medianSpreadBps']}bp drift={he['meanDelayDriftBps']}bp"
                )
            inc_sess_str = f" incSess={row['incompleteSessionsCount']}" if row["incompleteSessionsCount"] else ""
            ci_str = f"CI=[{inc['ci95LowUsd']:+.1f},{inc['ci95HighUsd']:+.1f}] p={inc['pairedBlockSignFlipP']:.4f}"
            lines.append(
                f"  {arm:26s} | tr={row['trades']:4d} | g=${row['grossUsd']:+9,.2f} | 0bp=${c0['netUsd']:+9,.2f}"
                f" | 3bp=${c3['netUsd']:+9,.2f} (SR={c3['sharpe']:+.2f}) | 5bp=${c5['netUsd']:+9,.2f}"
                f" | inc=${inc['totalUsd']:+9,.2f} {ci_str}"
                f" | DSR={row['dsrAt3bp']:.3f} | T={row['turnoverMultVsA0']:.2f}x{inc_sess_str}{hft_str}"
            )
        lines.append("  [single-order-per-decision matched comparison]")
        for s_arm, s_row in panel["singleOrderPerDecisionComparison"].items():
            s_inc = s_row["incrementalVsA0At3bp"]
            lines.append(
                f"    {s_arm:24s} | tr={s_row['trades']:4d} | g=${s_row['grossUsd']:+9,.2f}"
                f" | 3bp=${s_row['netUsdAt3bp']:+9,.2f} | 5bp=${s_row['netUsdAt5bp']:+9,.2f}"
                f" | inc=${s_inc['totalUsd']:+9,.2f} CI=[{s_inc['ci95LowUsd']:+.1f},{s_inc['ci95HighUsd']:+.1f}]"
                f" p={s_inc['pairedBlockSignFlipP']:.4f} | T={s_row['turnoverMultVsA0']:.2f}x"
                f" | incSess={s_row['incompleteSessionsCount']}"
            )
    if "jointOmission2x2" in metrics:
        lines.extend(_render_joint_omission_lines(metrics["jointOmission2x2"]))
    lines.append("")
    lines.append("--- CHALLENGER GATES (A5_NOISE_AREA_QQQ_K15) ---")
    lines.append(json.dumps(metrics["challengerGates"], indent=2, sort_keys=True))
    return "\n".join(lines) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Rolling Xenon independent economic investigation")
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--proof-out", type=Path, default=DEFAULT_PROOF_OUT)
    parser.add_argument("--metrics-out", type=Path, default=DEFAULT_METRICS_OUT)
    parser.add_argument("--equity-usd", type=float, default=CURRENT_EQUITY_USD)
    parser.add_argument("--joint-only", action="store_true")
    args = parser.parse_args(argv)

    if args.joint_only:
        metrics, proof = run_joint_omission_study(args.bundle_dir, args.hft_dir, equity_usd=args.equity_usd)
    else:
        metrics, proof = run_full_study(args.bundle_dir, args.hft_dir, equity_usd=args.equity_usd)
    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.write_text(proof, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(proof)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
