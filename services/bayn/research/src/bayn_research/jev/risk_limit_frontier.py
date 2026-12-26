"""Causal 5-second liquidity-bounded risk-limit frontier study for Bayn Jev.

Evaluates whether raising or reallocating existing risk limits improves real Jev
economics at fixed Account #1 capital (``$93,005.28``) after realistic latency,
5-second displayed depth, spreads, fees, slippage, correlated stop-outs, adverse
gaps, and honest calendar denominators (including 3 confirmed idle days and the
unknown/missing-custody ``2026-12-04`` session).

Key invariants:
- Strictly offline research only: zero live settings, account changes, production
  limit changes, migrations, or paid model calls.
- Legacy vault (``jev-1.13.0`` / ``jev-1.14.0`` through ``2026-12-18``) is
  development-only; current ``jev-1.16`` data is NOT present in the mounted vault.
- Decision sizing freezes ``planned_shares`` causally at ``jev_completed_at_ms``
  using only strictly completed prior 5s quotes and 1m bars.
- Post-decision execution starts at ``b0 = ceil((t_dec + latency_ms) / 5000) * 5000``
  (never peeking into the bucket containing ``t_dec``) and clamps every slice with
  exact ``Decimal`` arithmetic so within-order cumulative risk, notional, and BP
  never overspend (``risk_overspend_violations == 0``).
- Never represents modeled fills as actual fills.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal

import exchange_calendars as xcals
import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    CompoundReplayConfig,
    _build_ladder_configs,
    _make_model_multiplier,
    _quantize_penny,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    replay_compound_portfolio,
    resolve_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HftOfiGateDecision,
    HftOfiGatePolicy,
    _extract_window_lists,
    _parse_utc_ms,
    _session_open_utc_ms,
    evaluate_hft_ofi_gate,
    evaluate_overlay_multiplier,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    CHOP_BULL_SPLIT_DATE,
    DEFAULT_SHORT_COLLATERAL_RATIO,
    EXCLUDED_BREAKDOWN_SETUPS,
    JevProposalRecord,
    MinuteBar,
    SimulatedTrade,
    _dec,
    _floor_div_shares,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)
from bayn_research.jev.regt_scaling_stress import (
    compute_10day_bootstrap_drawdown,
    compute_causal_intraday_realized_vol,
    compute_intraday_book_peaks,
    compute_margin_metrics,
    compute_risk_ratios,
    compute_vol_target_scalar,
    load_targeted_hft_5s_panels,
)

FIXED_CAPITAL_USD = 93_005.28
REG_T_BP_MULTIPLIER = 4.0
DEFAULT_ENTRY_LATENCY_MS = 1_000
DEFAULT_ENTRY_COLLAR_BPS = 10.0
DEFAULT_EXTRA_SLIPPAGE_BPS = 2.0
DEFAULT_MAX_QUOTE_AGE_MS = 15_000
BUCKET_MS = 5_000
EXPECTED_WAVE7_LEDGER_SHA256 = "678f42577f659abd49f297b8f5e2ed9460065af9e2bc49a0c6a2a60f1dffafb0"
KNOWN_IDLE_DATES: frozenset[str] = frozenset({"2026-11-27", "2026-11-30", "2026-12-01"})
KNOWN_UNKNOWN_DATES: frozenset[str] = frozenset({"2026-12-04"})

DepthMode = Literal["displayed_touch", "touch_and_5s_vol"]
CohortName = Literal["BROAD_CONF70", "V55_FILTERED"]
ExitMode = Literal["unchoked_session", "v54_be20_45m"]


@dataclass(frozen=True)
class Quote5s:
    """Compact 5-second top-of-book quote bucket."""

    first_bid: float
    first_ask: float
    last_bid: float
    last_ask: float
    last_bid_sz: int
    last_ask_sz: int
    avg_bid_sz: float
    avg_ask_sz: float
    med_spread_bps: float

    def is_valid(self) -> bool:
        return (
            self.first_bid > 0.0
            and self.first_ask >= self.first_bid
            and self.last_bid > 0.0
            and self.last_ask >= self.last_bid
            and (self.last_bid_sz > 0 or self.last_ask_sz > 0)
        )

    def half_spread_bps(self) -> float:
        if not self.is_valid():
            return 0.0
        return max(0.0, self.med_spread_bps * 0.5)


@dataclass(frozen=True)
class Trade5s:
    """Compact 5-second trade aggregate bucket."""

    open_px: float
    high_px: float
    low_px: float
    close_px: float
    volume: int
    vwap: float


@dataclass(frozen=True)
class HonestSessionCalendar:
    """Explicit partition of NYSE calendar dates into active, confirmed idle, and unknown."""

    start_date: str
    end_date: str
    all_nyse_dates: tuple[str, ...]
    active_dates: tuple[str, ...]
    idle_dates: tuple[str, ...]
    known_dates: tuple[str, ...]
    unknown_dates: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "startDate": self.start_date,
            "endDate": self.end_date,
            "nyseSessionCount": len(self.all_nyse_dates),
            "activeCount": len(self.active_dates),
            "idleCount": len(self.idle_dates),
            "knownCount": len(self.known_dates),
            "unknownCount": len(self.unknown_dates),
            "idleDates": list(self.idle_dates),
            "unknownDates": list(self.unknown_dates),
        }


@dataclass(frozen=True)
class FrontierArmSpec:
    """Pre-registered risk-limit arm definition at fixed capital."""

    name: str
    group: Literal["CONTROL", "ABLATION", "REALLOCATION"]
    description: str
    max_concurrent_positions: int
    max_gross_weight: float
    max_net_weight: float
    max_position_weight: float
    risk_budget_bps: float
    max_open_risk_bps: float
    max_same_dir_per_cluster: int
    hard_halt_drawdown_bps: float
    buying_power_multiplier: float | None = REG_T_BP_MULTIPLIER
    max_order_notional_usd: float | None = None
    max_symbol_exposure_usd: float | None = None
    max_gross_exposure_usd: float | None = None
    max_net_exposure_usd: float | None = None
    max_daily_loss_usd: float | None = None
    max_daily_traded_notional_usd: float | None = None
    vol_targeted: bool = False
    target_ann_vol: float = 0.25

    def to_replay_config(
        self,
        *,
        equity_usd: float = FIXED_CAPITAL_USD,
        slippage_bps_per_side: float = DEFAULT_EXTRA_SLIPPAGE_BPS,
        exit_mode: ExitMode = "unchoked_session",
        max_participation_rate: float = 0.25,
    ) -> CompoundReplayConfig:
        return CompoundReplayConfig(
            starting_equity_usd=equity_usd,
            slippage_bps_per_side=slippage_bps_per_side,
            entry_delay_bars=0,
            max_participation_rate=max_participation_rate,
            target_extension_multiplier=1.5,
            exit_mode=exit_mode,
            max_holding_minutes=385 if exit_mode == "unchoked_session" else 45,
            flatten_minute=385,
            max_concurrent_positions=self.max_concurrent_positions,
            max_gross_weight=self.max_gross_weight,
            max_net_weight=self.max_net_weight,
            max_position_weight=self.max_position_weight,
            max_open_risk_bps=self.max_open_risk_bps,
            max_same_dir_per_cluster=self.max_same_dir_per_cluster,
            risk_budget_bps=self.risk_budget_bps,
            hard_halt_drawdown_bps=self.hard_halt_drawdown_bps,
            post_stop_cooldown_minutes=15.0,
            min_plan_stop_bps=15.0,
            min_effective_stop_bps=15.0,
            short_collateral_ratio=DEFAULT_SHORT_COLLATERAL_RATIO,
            buying_power_multiplier=self.buying_power_multiplier,
            max_order_notional_usd=self.max_order_notional_usd,
            max_symbol_exposure_usd=self.max_symbol_exposure_usd,
            max_gross_exposure_usd=self.max_gross_exposure_usd,
            max_net_exposure_usd=self.max_net_exposure_usd,
            max_daily_loss_usd=self.max_daily_loss_usd,
            max_daily_traded_notional_usd=self.max_daily_traded_notional_usd,
        )

    def effective_open_risk_usd(self, equity_usd: float = FIXED_CAPITAL_USD) -> float:
        return equity_usd * (self.max_open_risk_bps / BPS_SCALE)

    def effective_gross_cap_usd(self, equity_usd: float = FIXED_CAPITAL_USD) -> float:
        rel = equity_usd * self.max_gross_weight
        return min(rel, self.max_gross_exposure_usd) if self.max_gross_exposure_usd is not None else rel

    def effective_halt_loss_usd(self, equity_usd: float = FIXED_CAPITAL_USD) -> float:
        rel = equity_usd * (self.hard_halt_drawdown_bps / BPS_SCALE)
        return min(rel, self.max_daily_loss_usd) if self.max_daily_loss_usd is not None else rel


@dataclass(frozen=True)
class FrontierReplayResult:
    """Outputs of a single causal 5-second liquidity-bounded risk frontier replay."""

    arm_name: str
    known_dates: tuple[str, ...]
    daily_pnl: dict[str, float]
    trades: tuple[SimulatedTrade, ...]
    skip_counts: dict[str, int]
    decision_bottlenecks: dict[str, int]
    execution_bottlenecks: dict[str, int]
    orders_submitted: int
    orders_filled: int
    orders_partial: int
    orders_zero_fill: int
    planned_shares_total: int
    filled_shares_total: int
    liquidity_clipped_shares: int
    liquidity_clipped_notional_usd: float
    risk_overspend_violations: int
    max_simultaneous_stop_count: int
    max_same_minute_stop_loss_usd: float
    same_cluster_concurrent_stop_count: int
    total_stop_count: int
    stop_gaps_bps: tuple[float, ...] = field(default_factory=tuple)
    mean_entry_spread_cost_bps: float = 0.0
    mean_exit_spread_cost_bps: float = 0.0
    total_fees_usd: float = 0.0
    peak_gross_usd: float = 0.0
    peak_bp_used_usd: float = 0.0
    peak_open_risk_usd: float = 0.0
    peak_concurrent_positions: int = 0


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_frontier_vaults(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify immutable SHA-256 manifests and referenced data files."""
    c_manifest_path = bundle_dir / "MANIFEST.json"
    h_manifest_path = hft_dir / "MANIFEST.json"
    w7_ledger_path = bundle_dir / "wave7-compounding-ledger.json"

    c_sha = _sha256_file(c_manifest_path)
    h_sha = _sha256_file(h_manifest_path)
    w7_sha = _sha256_file(w7_ledger_path)

    if c_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if h_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")
    if w7_sha != EXPECTED_WAVE7_LEDGER_SHA256:
        raise ValueError(f"wave7 ledger mismatch: {w7_sha} != {EXPECTED_WAVE7_LEDGER_SHA256}")

    c_expected = {e["path"]: e["sha256"] for e in json.loads(c_manifest_path.read_text(encoding="utf-8"))["files"]}
    for rel in (
        "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
        "live-pg/jev_completed_receipts.tsv.gz",
        "live-pg/jev_cycles.tsv.gz",
    ):
        actual = _sha256_file(bundle_dir / rel)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {c_expected.get(rel)}")

    h_expected = {e["path"]: e["sha256"] for e in json.loads(h_manifest_path.read_text(encoding="utf-8"))["files"]}
    for rel in (
        "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
        "hft_5s_trades_20261111_20261218.tsv.gz",
    ):
        actual = _sha256_file(hft_dir / rel)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {h_expected.get(rel)}")

    return {
        "compoundManifestSha256": c_sha,
        "hftManifestSha256": h_sha,
        "wave7LedgerSha256": w7_sha,
    }


def load_cycle_dates(cycles_path: Path) -> set[str]:
    """Return all execution session dates observed in ``jev_cycles.tsv.gz``."""
    dates: set[str] = set()
    opener = gzip.open if cycles_path.suffix == ".gz" else open
    with opener(cycles_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            d = (row.get("execution_session_date") or "").strip()
            if d:
                dates.add(d)
    return dates


def build_honest_session_calendar(
    start_date: str,
    end_date: str,
    active_receipt_dates: Sequence[str],
    observed_cycle_dates: set[str],
    *,
    calendar_name: str = "XNYS",
) -> HonestSessionCalendar:
    """Partition NYSE sessions into active, confirmed-idle (0 receipts), and unknown/missing-custody."""
    cal = xcals.get_calendar(calendar_name)
    all_nyse = tuple(d.strftime("%Y-%m-%d") for d in cal.sessions_in_range(start_date, end_date))
    active_set = set(active_receipt_dates)
    active = tuple(d for d in all_nyse if d in active_set)
    idle = tuple(d for d in all_nyse if d not in active_set and d in observed_cycle_dates)
    known = tuple(sorted(set(active) | set(idle)))
    unknown = tuple(d for d in all_nyse if d not in active_set and d not in observed_cycle_dates)
    return HonestSessionCalendar(
        start_date=start_date,
        end_date=end_date,
        all_nyse_dates=all_nyse,
        active_dates=active,
        idle_dates=idle,
        known_dates=known,
        unknown_dates=unknown,
    )


def compute_honest_denominators(
    daily_pnl: Mapping[str, float],
    calendar: HonestSessionCalendar,
    *,
    halt_loss_usd: float,
) -> dict[str, Any]:
    """Report active, known (incl. idle), and unknown-session sensitivity daily means."""
    active_vals = [float(daily_pnl.get(d, 0.0)) for d in calendar.active_dates]
    known_vals = [float(daily_pnl.get(d, 0.0)) for d in calendar.known_dates]
    total_pnl = float(sum(known_vals))
    worst_day = float(min(known_vals)) if known_vals else 0.0
    n_cal = len(calendar.all_nyse_dates)
    n_unk = len(calendar.unknown_dates)
    return {
        "totalPnlUsd": round(total_pnl, 2),
        "activeDays": len(calendar.active_dates),
        "idleDays": len(calendar.idle_dates),
        "knownDays": len(calendar.known_dates),
        "unknownDays": n_unk,
        "calendarDays": n_cal,
        "activeMeanDailyUsd": round(total_pnl / len(active_vals), 2) if active_vals else 0.0,
        "knownMeanDailyUsd": round(total_pnl / len(known_vals), 2) if known_vals else 0.0,
        "calMeanUnknownZeroUsd": round(total_pnl / n_cal, 2) if n_cal else 0.0,
        "calMeanUnknownWorstDayUsd": round((total_pnl + n_unk * worst_day) / n_cal, 2) if n_cal else 0.0,
        "calMeanUnknownHaltLossUsd": round((total_pnl - n_unk * abs(halt_loss_usd)) / n_cal, 2) if n_cal else 0.0,
        "worstKnownDayUsd": round(worst_day, 2),
    }


def build_risk_frontier_arms() -> list[FrontierArmSpec]:
    """Pre-registered risk-limit controls, single-bottleneck ablations, and reallocations."""
    # Exact live bayn.jev.protocol.v56-v59 + bayn.execution-risk-policy.v7 at $93,005.28.
    v7 = dict(
        max_concurrent_positions=4,
        max_gross_weight=2.50,
        max_net_weight=1.667,
        max_position_weight=1.50,
        risk_budget_bps=167.0,
        max_open_risk_bps=375.0,
        max_same_dir_per_cluster=2,
        hard_halt_drawdown_bps=400.0,
        buying_power_multiplier=REG_T_BP_MULTIPLIER,
        max_order_notional_usd=139_358.0,
        max_symbol_exposure_usd=139_358.0,
        max_gross_exposure_usd=232_264.0,
        max_net_exposure_usd=154_873.0,
        max_daily_loss_usd=4_000.0,
        max_daily_traded_notional_usd=None,
    )
    return [
        # --- Controls (3) ---
        FrontierArmSpec(
            name="CONTROL_V7_CURRENT",
            group="CONTROL",
            description="Exact live v56-v59 + execution-risk-policy.v7 (V7_2.5X_CAPPED) paired control",
            **v7,
        ),
        FrontierArmSpec(
            name="CONTROL_V6_PAPER",
            group="CONTROL",
            description="Historical Paper v6 (1.8x gross, $180k gross, $100k net, $117k sym, 400bp open risk)",
            max_concurrent_positions=4,
            max_gross_weight=1.80,
            max_net_weight=1.00,
            max_position_weight=1.00,
            risk_budget_bps=100.0,
            max_open_risk_bps=400.0,
            max_same_dir_per_cluster=2,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=None,
            max_order_notional_usd=117_000.0,
            max_symbol_exposure_usd=117_000.0,
            max_gross_exposure_usd=180_000.0,
            max_net_exposure_usd=100_000.0,
            max_daily_loss_usd=5_000.0,
        ),
        FrontierArmSpec(
            name="CONTROL_V4_LIVE",
            group="CONTROL",
            description="Conservative live v4 caps ($40k order/sym, $100k gross/net, $200k daily turnover)",
            max_concurrent_positions=4,
            max_gross_weight=1.00,
            max_net_weight=1.00,
            max_position_weight=0.50,
            risk_budget_bps=18.0,
            max_open_risk_bps=72.0,
            max_same_dir_per_cluster=1,
            hard_halt_drawdown_bps=100.0,
            buying_power_multiplier=REG_T_BP_MULTIPLIER,
            max_order_notional_usd=40_000.0,
            max_symbol_exposure_usd=40_000.0,
            max_gross_exposure_usd=100_000.0,
            max_net_exposure_usd=100_000.0,
            max_daily_loss_usd=5_000.0,
            max_daily_traded_notional_usd=200_000.0,
        ),
        # --- Single-bottleneck ablations from CONTROL_V7_CURRENT (20) ---
        FrontierArmSpec(
            name="ABL_NO_ABS_CAPS",
            group="ABLATION",
            description="Remove absolute dollar execution caps (weights & Reg-T 4x BP remain)",
            **{
                **v7,
                "max_order_notional_usd": None,
                "max_symbol_exposure_usd": None,
                "max_gross_exposure_usd": None,
                "max_net_exposure_usd": None,
                "max_daily_loss_usd": None,
            },
        ),
        FrontierArmSpec(
            name="ABL_STOP_RISK_50BP",
            group="ABLATION",
            description="Tighten per-trade stop-risk budget to 50bp ($465)",
            **{**v7, "risk_budget_bps": 50.0},
        ),
        FrontierArmSpec(
            name="ABL_STOP_RISK_100BP",
            group="ABLATION",
            description="Tighten per-trade stop-risk budget to 100bp ($930)",
            **{**v7, "risk_budget_bps": 100.0},
        ),
        FrontierArmSpec(
            name="ABL_STOP_RISK_250BP",
            group="ABLATION",
            description="Raise per-trade stop-risk budget to 250bp ($2,325)",
            **{**v7, "risk_budget_bps": 250.0},
        ),
        FrontierArmSpec(
            name="ABL_STOP_RISK_375BP",
            group="ABLATION",
            description="Raise per-trade stop-risk budget to 375bp (full aggregate budget per trade)",
            **{**v7, "risk_budget_bps": 375.0},
        ),
        FrontierArmSpec(
            name="ABL_OPEN_RISK_200BP",
            group="ABLATION",
            description="Tighten aggregate open risk cap to 200bp ($1,860)",
            **{**v7, "max_open_risk_bps": 200.0},
        ),
        FrontierArmSpec(
            name="ABL_OPEN_RISK_500BP",
            group="ABLATION",
            description="Raise aggregate open risk cap to 500bp ($4,650)",
            **{**v7, "max_open_risk_bps": 500.0},
        ),
        FrontierArmSpec(
            name="ABL_OPEN_RISK_750BP",
            group="ABLATION",
            description="Raise aggregate open risk cap to 750bp ($6,975)",
            **{**v7, "max_open_risk_bps": 750.0},
        ),
        FrontierArmSpec(
            name="ABL_POS_CAP_50PCT",
            group="ABLATION",
            description="Lower per-position weight cap to 50% ($46,503)",
            **{
                **v7,
                "max_position_weight": 0.50,
                "max_order_notional_usd": None,
                "max_symbol_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="ABL_POS_CAP_100PCT",
            group="ABLATION",
            description="Lower per-position weight cap to 100% ($93,005)",
            **{
                **v7,
                "max_position_weight": 1.00,
                "max_order_notional_usd": None,
                "max_symbol_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="ABL_GROSS_3.0X_NET_2.0X",
            group="ABLATION",
            description="Raise gross to 3.0x ($279k) and net to 2.0x ($186k) inside 4x Reg-T BP",
            **{
                **v7,
                "max_gross_weight": 3.00,
                "max_net_weight": 2.00,
                "max_gross_exposure_usd": None,
                "max_net_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="ABL_GROSS_3.5X_NET_2.5X",
            group="ABLATION",
            description="Raise gross to 3.5x ($325k) and net to 2.5x ($232k) inside 4x Reg-T BP",
            **{
                **v7,
                "max_gross_weight": 3.50,
                "max_net_weight": 2.50,
                "max_gross_exposure_usd": None,
                "max_net_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="ABL_SLOTS_2",
            group="ABLATION",
            description="Restrict concurrent slots to 2",
            **{**v7, "max_concurrent_positions": 2},
        ),
        FrontierArmSpec(
            name="ABL_SLOTS_6",
            group="ABLATION",
            description="Expand concurrent slots to 6 (same risk/gross caps)",
            **{**v7, "max_concurrent_positions": 6},
        ),
        FrontierArmSpec(
            name="ABL_SLOTS_8",
            group="ABLATION",
            description="Expand concurrent slots to 8 (same risk/gross caps)",
            **{**v7, "max_concurrent_positions": 8},
        ),
        FrontierArmSpec(
            name="ABL_CLUSTER_1",
            group="ABLATION",
            description="Tighten same-direction cluster cap to 1",
            **{**v7, "max_same_dir_per_cluster": 1},
        ),
        FrontierArmSpec(
            name="ABL_CLUSTER_4",
            group="ABLATION",
            description="Relax same-direction cluster cap to 4",
            **{**v7, "max_same_dir_per_cluster": 4},
        ),
        FrontierArmSpec(
            name="ABL_HALT_200BP",
            group="ABLATION",
            description="Tighten intraday drawdown halt to 200bp ($1,860)",
            **{**v7, "hard_halt_drawdown_bps": 200.0, "max_daily_loss_usd": None},
        ),
        FrontierArmSpec(
            name="ABL_HALT_600BP",
            group="ABLATION",
            description="Relax intraday drawdown halt to 600bp ($5,580)",
            **{**v7, "hard_halt_drawdown_bps": 600.0, "max_daily_loss_usd": None},
        ),
        FrontierArmSpec(
            name="ABL_HALT_NONE",
            group="ABLATION",
            description="Effectively disable intraday drawdown halt (5,000bp)",
            **{**v7, "hard_halt_drawdown_bps": 5_000.0, "max_daily_loss_usd": None},
        ),
        # --- Same-budget reallocation arms (5) ---
        FrontierArmSpec(
            name="REALLOC_DIVERSIFIED_8SLOTS",
            group="REALLOCATION",
            description="Same 375bp open risk & 2.5x gross spread across 8 slots (75bp/trade, 50% pos cap, 3/cluster)",
            **{
                **v7,
                "max_concurrent_positions": 8,
                "max_position_weight": 0.50,
                "risk_budget_bps": 75.0,
                "max_same_dir_per_cluster": 3,
                "max_order_notional_usd": None,
                "max_symbol_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="REALLOC_LIQ_MATCHED_6SLOTS",
            group="REALLOCATION",
            description=(
                "Same 375bp open risk & 2.5x gross across 6 slots (95bp/trade, 65% pos cap ~$60k touch-matched)"
            ),
            **{
                **v7,
                "max_concurrent_positions": 6,
                "max_position_weight": 0.65,
                "risk_budget_bps": 95.0,
                "max_same_dir_per_cluster": 2,
                "max_order_notional_usd": None,
                "max_symbol_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="REALLOC_CLUSTER_STRICT_6SLOTS",
            group="REALLOCATION",
            description="Same 375bp open risk & 2.5x gross across 6 slots (95bp/trade, 65% pos cap, 1/cluster)",
            **{
                **v7,
                "max_concurrent_positions": 6,
                "max_position_weight": 0.65,
                "risk_budget_bps": 95.0,
                "max_same_dir_per_cluster": 1,
                "max_order_notional_usd": None,
                "max_symbol_exposure_usd": None,
            },
        ),
        FrontierArmSpec(
            name="REALLOC_CONCENTRATED_2SLOTS",
            group="REALLOCATION",
            description="Same 375bp open risk & 2.5x gross concentrated into 2 slots (250bp/trade, 150% pos cap)",
            **{
                **v7,
                "max_concurrent_positions": 2,
                "risk_budget_bps": 250.0,
            },
        ),
        FrontierArmSpec(
            name="REALLOC_VOL_TARGET",
            group="REALLOCATION",
            description="Live V7 limits with causal 20m QQQ realized-vol scaling (0.25 ann, [0.50, 1.25])",
            **{**v7, "vol_targeted": True, "target_ann_vol": 0.25},
        ),
    ]


def load_full_session_5s_panels(
    hft_dir: Path,
    target_dates: set[str],
    target_symbols: set[str],
) -> tuple[dict[tuple[str, str], dict[int, Quote5s]], dict[tuple[str, str], dict[int, Trade5s]]]:
    """Stream 5s quote and trade archives for ``target_dates`` and ``target_symbols``."""
    quotes: dict[tuple[str, str], dict[int, Quote5s]] = defaultdict(dict)
    trades: dict[tuple[str, str], dict[int, Trade5s]] = defaultdict(dict)

    q_path = hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    with gzip.open(q_path, "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_fb = idx["first_bid"]
        i_fa = idx["first_ask"]
        i_lb = idx["last_bid"]
        i_la = idx["last_ask"]
        i_bsz = idx["last_bid_sz"]
        i_asz = idx["last_ask_sz"]
        i_absz = idx["avg_bid_sz"]
        i_aasz = idx["avg_ask_sz"]
        i_sp = idx["med_spread_bps"]
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[i_sym]
            if sym not in target_symbols:
                continue
            ts = c[i_ts]
            d = ts[:10]
            if d not in target_dates:
                continue
            ms = _parse_utc_ms(ts)
            quotes[(sym, d)][ms] = Quote5s(
                first_bid=float(c[i_fb]),
                first_ask=float(c[i_fa]),
                last_bid=float(c[i_lb]),
                last_ask=float(c[i_la]),
                last_bid_sz=int(float(c[i_bsz])),
                last_ask_sz=int(float(c[i_asz])),
                avg_bid_sz=float(c[i_absz]),
                avg_ask_sz=float(c[i_aasz]),
                med_spread_bps=float(c[i_sp]),
            )

    t_path = hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz"
    with gzip.open(t_path, "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_op = idx["open_px"]
        i_hi = idx["high_px"]
        i_lo = idx["low_px"]
        i_cl = idx["close_px"]
        i_vol = idx["volume"]
        i_vwap = idx["vwap"]
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[i_sym]
            if sym not in target_symbols:
                continue
            ts = c[i_ts]
            d = ts[:10]
            if d not in target_dates:
                continue
            ms = _parse_utc_ms(ts)
            trades[(sym, d)][ms] = Trade5s(
                open_px=float(c[i_op]),
                high_px=float(c[i_hi]),
                low_px=float(c[i_lo]),
                close_px=float(c[i_cl]),
                volume=int(float(c[i_vol])),
                vwap=float(c[i_vwap]),
            )

    return quotes, trades


def build_broad_conf70_proposals(
    all_proposals: Mapping[str, Sequence[JevProposalRecord]],
    dates: Sequence[str],
    *,
    confirmation_floor: float = 0.70,
    min_stop_bps: float = 15.0,
) -> dict[str, list[JevProposalRecord]]:
    """Broadest supportable real Jev equity approvals (no DZ20/wideStop90 or morning pruning)."""
    out: dict[str, list[JevProposalRecord]] = {}
    for d in dates:
        out[d] = [
            p
            for p in all_proposals.get(d, ())
            if p.passes_v53_confirmation(confirmation_floor)
            and p.setup not in EXCLUDED_BREAKDOWN_SETUPS
            and p.stop_bps >= min_stop_bps
            and p.target_bps > 0.0
            and p.entry_proxy_usd > 0.0
        ]
    return out


def invert_proposal_directions(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    dates: Sequence[str],
) -> dict[str, list[JevProposalRecord]]:
    """Symmetric inverted-direction placebo control (``+1 <-> -1``)."""
    out: dict[str, list[JevProposalRecord]] = {}
    for d in dates:
        inv: list[JevProposalRecord] = []
        for p in proposals_by_date.get(d, ()):
            new_dir = -p.direction
            stop_dist = abs(p.entry_proxy_usd - p.stop_price_usd)
            tgt_dist = abs(p.target_price_usd - p.entry_proxy_usd)
            new_stop = p.entry_proxy_usd - new_dir * stop_dist
            new_tgt = p.entry_proxy_usd + new_dir * tgt_dist
            if new_stop <= 0.0 or new_tgt <= 0.0:
                continue
            inv.append(
                replace(
                    p,
                    direction=new_dir,
                    stop_price_usd=new_stop,
                    target_price_usd=new_tgt,
                    proposal_id=f"INV_{p.proposal_id}",
                )
            )
        out[d] = inv
    return out


def _latest_completed_quote_5s(
    q_map: Mapping[int, Quote5s] | None,
    decision_ms: int,
    *,
    max_age_ms: int = DEFAULT_MAX_QUOTE_AGE_MS,
) -> Quote5s | None:
    """Return latest strictly completed 5s quote with ``bucket_start + 5000 <= decision_ms``."""
    if not q_map:
        return None
    last_b = ((decision_ms - BUCKET_MS) // BUCKET_MS) * BUCKET_MS
    steps = max(1, max_age_ms // BUCKET_MS + 1)
    for k in range(steps):
        b_ms = last_b - k * BUCKET_MS
        q = q_map.get(b_ms)
        if q is None:
            continue
        if b_ms + BUCKET_MS > decision_ms:
            continue
        if decision_ms - (b_ms + BUCKET_MS) > max_age_ms:
            return None
        if q.is_valid():
            return q
    return None


def _conservative_displayed_cap(q: Quote5s, direction: int) -> int:
    if direction == 1:
        last_sz = q.last_ask_sz
        avg_sz = q.avg_ask_sz
    else:
        last_sz = q.last_bid_sz
        avg_sz = q.avg_bid_sz
    if last_sz <= 0:
        return 0
    if avg_sz > 0.0:
        return max(0, min(last_sz, math.floor(avg_sz)))
    return last_sz


@dataclass
class _HftOpenPos:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    bp_usd: float
    exit_complete_ms: int
    trade: SimulatedTrade


@dataclass
class _HftActiveOrder:
    proposal: JevProposalRecord
    decision_ms: int
    decision_minute: float
    b0_ms: int
    next_slice_idx: int
    limit_px: float
    plan_stop_dec: Decimal
    planned_shares: int
    trade_risk_budget: float
    notional_cap: float
    bp_cap_usd: float
    multiplier: float
    decision_bottleneck: str
    anchor_mid_usd: float
    cum_shares: int = 0
    cum_notional_usd: float = 0.0
    cum_risk_usd: float = 0.0
    cum_bp_usd: float = 0.0
    entry_spread_cost_sum: float = 0.0
    last_fill_bucket_ms: int = 0
    clip_reason: str = "NONE"

    def rem_notional_est(self) -> float:
        rem = max(0, self.planned_shares - self.cum_shares)
        return rem * max(self.proposal.entry_proxy_usd, self.limit_px)

    def rem_risk_est(self) -> float:
        rem = max(0, self.planned_shares - self.cum_shares)
        return rem * float(self.plan_stop_dec)

    def rem_bp_est(self, short_collateral_ratio: float) -> float:
        factor = 1.0 if self.proposal.direction == 1 else short_collateral_ratio
        return self.rem_notional_est() * factor

    def next_slice_ms(self) -> int:
        return self.b0_ms + self.next_slice_idx * BUCKET_MS


@dataclass(frozen=True)
class _HeadroomPosAdapter:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float


def _simulate_exit_from_entry(
    proposal: JevProposalRecord,
    fill_vwap: float,
    fill_shares: int,
    last_entry_bucket_ms: int,
    session_open_ms: int,
    bars: Mapping[int, MinuteBar] | None,
    q_map: Mapping[int, Quote5s] | None,
    t_map: Mapping[int, Trade5s] | None,
    *,
    session_close_minute: int,
    exit_mode: ExitMode,
    extra_slippage_bps: float,
    flatten_minute: int = 385,
    max_holding_minutes: int = 45,
    target_extension_multiplier: float = 1.5,
    be_trigger_bps: float = 20.0,
    be_buffer_bps: float = 5.0,
) -> tuple[float, int, int, str, bool, float, float]:
    """Causal exit: intra-minute post-entry 5s stop guard, then 1m OHLCV bar replay.

    Returns ``(exit_px, exit_minute, exit_complete_ms, reason, is_stop, gap_bps, exit_half_spread_bps)``.
    """
    d_sign = proposal.direction
    cur_stop = proposal.stop_price_usd
    effective_flatten = min(flatten_minute, session_close_minute - 5)
    m_ent = max(0, (last_entry_bucket_ms - session_open_ms) // 60_000)

    def _exit_half_spread_bps(at_ms: int) -> float:
        q_ex = _latest_completed_quote_5s(q_map, at_ms, max_age_ms=30_000)
        if q_ex is not None:
            return min(50.0, max(0.5, q_ex.half_spread_bps()))
        return min(50.0, max(0.5, proposal.spread_bps * 0.5))

    def _apply_exit_cost(raw_px: float, half_sp_bps: float) -> float:
        total_bps = max(0.0, half_sp_bps + extra_slippage_bps)
        return raw_px * (1.0 - d_sign * total_bps / BPS_SCALE)

    # 1) Intra-minute post-entry 5s stop guard (strictly b_ms > last_entry_bucket_ms).
    if t_map:
        m_end_ms = session_open_ms + (m_ent + 1) * 60_000
        b_scan = last_entry_bucket_ms + BUCKET_MS
        while b_scan < m_end_ms:
            tb = t_map.get(b_scan)
            if tb is not None and tb.volume > 0:
                hit_gap = (d_sign == 1 and tb.open_px <= cur_stop) or (d_sign == -1 and tb.open_px >= cur_stop)
                hit_intrabar = (d_sign == 1 and tb.low_px <= cur_stop) or (d_sign == -1 and tb.high_px >= cur_stop)
                if hit_gap or hit_intrabar:
                    raw_px = tb.open_px if hit_gap else cur_stop
                    gap_bps = max(0.0, d_sign * (cur_stop - raw_px) / cur_stop * BPS_SCALE)
                    hs = _exit_half_spread_bps(b_scan)
                    ex_px = _apply_exit_cost(raw_px, hs)
                    reason = "STOP_GAP" if hit_gap else "STOP"
                    return ex_px, m_ent, b_scan + BUCKET_MS, reason, True, gap_bps, hs
            b_scan += BUCKET_MS

    # Compute 1.5x extended target identically to compound_stack_w2.py.
    tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * target_extension_multiplier
    raw_ext = proposal.entry_proxy_usd + d_sign * tgt_dist
    quant_ext = _quantize_penny(raw_ext, "DOWN" if d_sign == 1 else "UP")
    if d_sign == 1:
        ext_tgt = quant_ext if quant_ext > proposal.target_price_usd else proposal.target_price_usd
    else:
        ext_tgt = quant_ext if (0.0 < quant_ext < proposal.target_price_usd) else proposal.target_price_usd
    tgt_tick = 0.01

    if not bars:
        hs = min(50.0, max(0.5, proposal.spread_bps * 0.5))
        return (
            _apply_exit_cost(fill_vwap, hs),
            m_ent,
            last_entry_bucket_ms + BUCKET_MS,
            "MISSING_EXIT_BARS",
            False,
            0.0,
            hs,
        )

    max_hold = max_holding_minutes if exit_mode == "v54_be20_45m" else effective_flatten
    end_min = min(m_ent + max_hold, effective_flatten)
    ratcheted = False
    peak_fav = fill_vwap

    for m in range(m_ent + 1, end_min + 1):
        bar = bars.get(m)
        if bar is None or bar.volume <= 0.0:
            continue
        m_open_ms = session_open_ms + m * 60_000
        m_close_ms = m_open_ms + 60_000

        # Stop gap at open.
        if (d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop):
            gap_bps = max(0.0, d_sign * (cur_stop - bar.open) / cur_stop * BPS_SCALE)
            hs = _exit_half_spread_bps(m_open_ms)
            ex_px = _apply_exit_cost(bar.open, hs)
            reason = "BE_STOP_GAP" if ratcheted else "STOP_GAP"
            return ex_px, m, m_open_ms + BUCKET_MS, reason, True, gap_bps, hs

        # Scheduled flatten / max-hold exit at open.
        if m == end_min:
            hs = _exit_half_spread_bps(m_open_ms)
            ex_px = _apply_exit_cost(bar.open, hs)
            return ex_px, m, m_open_ms + BUCKET_MS, "TIME", False, 0.0, hs

        # Target gap at open (strict penny trade-through).
        if (d_sign == 1 and bar.open >= ext_tgt + tgt_tick - 1e-12) or (
            d_sign == -1 and bar.open <= ext_tgt - tgt_tick + 1e-12
        ):
            ex_px = ext_tgt * (1.0 - d_sign * extra_slippage_bps / BPS_SCALE)
            return ex_px, m, m_open_ms + BUCKET_MS, "TARGET_GAP", False, 0.0, 0.0

        # Intrabar stop strictly before target.
        if (d_sign == 1 and bar.low <= cur_stop) or (d_sign == -1 and bar.high >= cur_stop):
            hs = _exit_half_spread_bps(m_close_ms)
            ex_px = _apply_exit_cost(cur_stop, hs)
            reason = "BE_STOP" if ratcheted else "STOP"
            return ex_px, m, m_close_ms, reason, True, 0.0, hs

        # Intrabar resting target fill (strict penny trade-through; maker limit = 0 half-spread).
        if (d_sign == 1 and bar.high >= ext_tgt + tgt_tick - 1e-12) or (
            d_sign == -1 and bar.low <= ext_tgt - tgt_tick + 1e-12
        ):
            ex_px = ext_tgt * (1.0 - d_sign * extra_slippage_bps / BPS_SCALE)
            return ex_px, m, m_close_ms, "TARGET", False, 0.0, 0.0

        # Causal end-of-bar BE20 ratchet update.
        if exit_mode == "v54_be20_45m" and not ratcheted:
            fav = bar.high if d_sign == 1 else bar.low
            if (d_sign == 1 and fav > peak_fav) or (d_sign == -1 and fav < peak_fav):
                peak_fav = fav
            fav_bps = d_sign * (peak_fav - fill_vwap) / fill_vwap * BPS_SCALE
            if fav_bps >= be_trigger_bps:
                be_stop = _quantize_penny(
                    fill_vwap * (1.0 + d_sign * be_buffer_bps / BPS_SCALE),
                    "UP" if d_sign == 1 else "DOWN",
                )
                cand = max(cur_stop, be_stop) if d_sign == 1 else min(cur_stop, be_stop)
                if d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                    cur_stop = cand
                    ratcheted = True

    # Non-backdated forward scan through session close.
    for fm in range(end_min + 1, session_close_minute):
        bar = bars.get(fm)
        if bar is None or bar.volume <= 0.0:
            continue
        m_open_ms = session_open_ms + fm * 60_000
        if (d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop):
            gap_bps = max(0.0, d_sign * (cur_stop - bar.open) / cur_stop * BPS_SCALE)
            hs = _exit_half_spread_bps(m_open_ms)
            ex_px = _apply_exit_cost(bar.open, hs)
            return ex_px, fm, m_open_ms + BUCKET_MS, "STOP_GAP", True, gap_bps, hs
        hs = _exit_half_spread_bps(m_open_ms)
        return _apply_exit_cost(bar.open, hs), fm, m_open_ms + BUCKET_MS, "TIME_DELAYED", False, 0.0, hs

    # Fallback: last observed nonzero bar close at or after entry minute.
    for fm in range(session_close_minute - 1, m_ent - 1, -1):
        bar = bars.get(fm)
        if bar is not None and bar.volume > 0.0:
            m_close_ms = session_open_ms + (fm + 1) * 60_000
            hs = _exit_half_spread_bps(m_close_ms)
            return _apply_exit_cost(bar.close, hs), fm, m_close_ms, "EOD_FALLBACK", False, 0.0, hs

    hs = min(50.0, max(0.5, proposal.spread_bps * 0.5))
    return _apply_exit_cost(fill_vwap, hs), m_ent, last_entry_bucket_ms + BUCKET_MS, "EOD_FALLBACK", False, 0.0, hs


def replay_hft_5s_risk_frontier(
    spec: FrontierArmSpec,
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_ts_map: Mapping[tuple[str, str], tuple[int, str]],
    known_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    quotes_5s: Mapping[tuple[str, str], Mapping[int, Quote5s]],
    trades_5s: Mapping[tuple[str, str], Mapping[int, Trade5s]],
    *,
    close_minutes_by_date: Mapping[str, int] | None = None,
    equity_usd: float = FIXED_CAPITAL_USD,
    latency_ms: int = DEFAULT_ENTRY_LATENCY_MS,
    max_entry_slices: int = 1,
    entry_limit_collar_bps: float = DEFAULT_ENTRY_COLLAR_BPS,
    extra_slippage_bps: float = DEFAULT_EXTRA_SLIPPAGE_BPS,
    depth_mode: DepthMode = "displayed_touch",
    exit_mode: ExitMode = "unchoked_session",
    multiplier_fn: Callable[[str, JevProposalRecord], float] | None = None,
    flow_exhaustion_admitted: Mapping[tuple[str, str], bool] | None = None,
    breadth_by_date_minute: Mapping[tuple[str, int], Any] | None = None,
    require_breadth: bool = False,
) -> FrontierReplayResult:
    """Strictly causal 5-second liquidity-bounded replay with zero within-order overspend."""
    if max_entry_slices < 1:
        raise ValueError("max_entry_slices must be >= 1")
    cfg = spec.to_replay_config(
        equity_usd=equity_usd,
        slippage_bps_per_side=extra_slippage_bps,
        exit_mode=exit_mode,
    )
    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedTrade] = []
    skip_counts: Counter[str] = Counter()
    decision_bottlenecks: Counter[str] = Counter()
    execution_bottlenecks: Counter[str] = Counter()
    stop_gaps: list[float] = []

    orders_submitted = 0
    orders_filled = 0
    orders_partial = 0
    orders_zero_fill = 0
    planned_shares_total = 0
    filled_shares_total = 0
    liquidity_clipped_shares = 0
    liquidity_clipped_notional = 0.0
    risk_overspend_violations = 0
    entry_spread_cost_sum = 0.0
    exit_spread_cost_sum = 0.0
    total_fees = 0.0
    peak_gross = 0.0
    peak_bp = 0.0
    peak_open_risk = 0.0
    peak_conc = 0
    max_sim_stop_cnt = 0
    max_same_min_stop_loss = 0.0
    same_cluster_conc_stops = 0
    total_stop_cnt = 0

    def _run_session(session_date: str) -> None:
        nonlocal orders_submitted, orders_filled, orders_partial, orders_zero_fill
        nonlocal planned_shares_total, filled_shares_total
        nonlocal liquidity_clipped_shares, liquidity_clipped_notional
        nonlocal entry_spread_cost_sum, exit_spread_cost_sum, total_fees
        nonlocal peak_gross, peak_bp, peak_open_risk, peak_conc
        nonlocal max_sim_stop_cnt, max_same_min_stop_loss, same_cluster_conc_stops
        nonlocal total_stop_cnt, risk_overspend_violations

        day_props = proposals_by_date.get(session_date, ())
        if not day_props:
            daily_pnl[session_date] = 0.0
            return

        sess_open_ms = _session_open_utc_ms(session_date)
        sess_close_min = close_minutes_by_date.get(session_date, 390) if close_minutes_by_date else 390
        eq = equity_usd
        cash = equity_usd
        day_peak = equity_usd
        day_net = 0.0
        daily_traded_notional = 0.0
        halted = False
        open_positions: list[_HftOpenPos] = []
        active_orders: list[_HftActiveOrder] = []
        last_stop_ms: dict[tuple[str, int], int] = {}
        day_stops: list[SimulatedTrade] = []

        by_ms: dict[int, list[JevProposalRecord]] = defaultdict(list)
        for p in day_props:
            ts_info = eval_ts_map.get((session_date, p.proposal_id))
            if ts_info is None:
                skip_counts["MISSING_DECISION_TS"] += 1
                continue
            by_ms[ts_info[0]].append(p)

        def _settle_up_to(up_to_ms: int) -> None:
            nonlocal open_positions, eq, cash, day_peak, day_net, daily_traded_notional, halted
            closing = [pos for pos in open_positions if pos.exit_complete_ms <= up_to_ms]
            open_positions = [pos for pos in open_positions if pos.exit_complete_ms > up_to_ms]
            for pos in sorted(closing, key=lambda x: x.exit_complete_ms):
                tr = pos.trade
                if tr.direction == 1:
                    cash += tr.notional_usd + tr.net_pnl_usd
                else:
                    cash += -tr.notional_usd + tr.net_pnl_usd
                eq += tr.net_pnl_usd
                day_net += tr.net_pnl_usd
                daily_traded_notional += tr.shares * tr.exit_price_usd
                if eq > day_peak:
                    day_peak = eq
                if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= cfg.hard_halt_drawdown_bps:
                    halted = True
                if cfg.max_daily_loss_usd is not None and day_net <= -cfg.max_daily_loss_usd + 1e-9:
                    halted = True
                if tr.is_stop:
                    last_stop_ms[(tr.symbol, tr.direction)] = pos.exit_complete_ms

        def _finalize_order(order: _HftActiveOrder) -> None:
            nonlocal orders_filled, orders_partial, orders_zero_fill, cash, daily_traded_notional
            nonlocal liquidity_clipped_shares, liquidity_clipped_notional
            nonlocal entry_spread_cost_sum, exit_spread_cost_sum, total_fees
            nonlocal filled_shares_total, peak_gross, peak_bp, peak_open_risk, peak_conc
            nonlocal total_stop_cnt, risk_overspend_violations

            p = order.proposal
            clipped = max(0, order.planned_shares - order.cum_shares)
            if clipped > 0:
                liquidity_clipped_shares += clipped
                liquidity_clipped_notional += clipped * p.entry_proxy_usd

            if order.cum_shares <= 0:
                orders_zero_fill += 1
                execution_bottlenecks[order.clip_reason if order.clip_reason != "NONE" else "ZERO_FILL"] += 1
                return

            if order.cum_shares < order.planned_shares:
                orders_partial += 1
                execution_bottlenecks[order.clip_reason if order.clip_reason != "NONE" else "LIQUIDITY_DEPTH_CLIP"] += 1
            else:
                orders_filled += 1
                execution_bottlenecks[order.decision_bottleneck] += 1

            # Strict invariant: zero within-order overspend.
            if (
                order.cum_shares > order.planned_shares
                or order.cum_risk_usd > order.trade_risk_budget + 1e-5
                or order.cum_notional_usd > order.notional_cap + 1e-5
                or order.cum_bp_usd > order.bp_cap_usd + 1e-5
            ):
                risk_overspend_violations += 1

            filled_shares_total += order.cum_shares
            fill_vwap = order.cum_notional_usd / order.cum_shares
            entry_spread_cost_sum += order.entry_spread_cost_sum

            ex_px, ex_min, ex_done_ms, ex_reason, is_stop, gap_bps, ex_hs = _simulate_exit_from_entry(
                p,
                fill_vwap,
                order.cum_shares,
                order.last_fill_bucket_ms,
                sess_open_ms,
                rth_bars.get((p.symbol, session_date)),
                quotes_5s.get((p.symbol, session_date)),
                trades_5s.get((p.symbol, session_date)),
                session_close_minute=sess_close_min,
                exit_mode=exit_mode,
                extra_slippage_bps=extra_slippage_bps,
                flatten_minute=cfg.flatten_minute,
                max_holding_minutes=cfg.max_holding_minutes,
            )
            notional_in = order.cum_notional_usd
            notional_out = order.cum_shares * ex_px
            gross_pnl = p.direction * (ex_px - fill_vwap) * order.cum_shares
            fees = calculate_effective_regulatory_fees(
                order.cum_shares, notional_in, notional_out, p.direction, session_date
            )
            net_pnl = gross_pnl - fees
            total_fees += fees
            exit_spread_cost_sum += ex_hs * notional_out / BPS_SCALE
            cash += -notional_in if p.direction == 1 else notional_in
            daily_traded_notional += notional_in

            m_ent = max(0, (order.last_fill_bucket_ms - sess_open_ms) // 60_000)
            tr = SimulatedTrade(
                session_date=session_date,
                decision_minute=order.decision_minute,
                entry_minute=m_ent,
                exit_minute=ex_min,
                symbol=p.symbol,
                direction=p.direction,
                cluster=p.cluster,
                setup=p.setup,
                shares=order.cum_shares,
                fill_price_usd=fill_vwap,
                exit_price_usd=ex_px,
                notional_usd=notional_in,
                risk_usd=order.cum_risk_usd,
                gross_pnl_usd=gross_pnl,
                fees_usd=fees,
                net_pnl_usd=net_pnl,
                multiplier=order.multiplier,
                exit_reason=ex_reason,
                is_stop=is_stop,
                interior_missing_bars=0,
            )
            if is_stop:
                total_stop_cnt += 1
                stop_gaps.append(gap_bps)
                day_stops.append(tr)

            open_positions.append(
                _HftOpenPos(
                    symbol=p.symbol,
                    direction=p.direction,
                    cluster=p.cluster,
                    notional_usd=notional_in,
                    risk_usd=order.cum_risk_usd,
                    bp_usd=order.cum_bp_usd,
                    exit_complete_ms=ex_done_ms,
                    trade=tr,
                )
            )
            all_trades.append(tr)

            cur_gross = sum(pos.notional_usd for pos in open_positions)
            cur_bp = sum(pos.bp_usd for pos in open_positions)
            cur_risk = sum(pos.risk_usd for pos in open_positions)
            if cur_gross > peak_gross:
                peak_gross = cur_gross
            if cur_bp > peak_bp:
                peak_bp = cur_bp
            if cur_risk > peak_open_risk:
                peak_open_risk = cur_risk
            if len(open_positions) > peak_conc:
                peak_conc = len(open_positions)

        def _process_due_slices(up_to_ms: int) -> None:
            nonlocal active_orders
            while active_orders:
                next_ms = min(o.next_slice_ms() for o in active_orders)
                if next_ms + BUCKET_MS > up_to_ms:
                    break
                _settle_up_to(next_ms)
                due = [o for o in active_orders if o.next_slice_ms() == next_ms]
                still_waiting = [o for o in active_orders if o.next_slice_ms() != next_ms]
                next_waiting: list[_HftActiveOrder] = []
                for order in due:
                    p = order.proposal
                    q_map = quotes_5s.get((p.symbol, session_date))
                    t_map = trades_5s.get((p.symbol, session_date))
                    q_exec = q_map.get(next_ms) if q_map else None
                    t_exec = t_map.get(next_ms) if t_map else None
                    order.next_slice_idx += 1

                    # Check if stop already hit before slice 2+.
                    if (
                        order.cum_shares > 0
                        and t_exec is not None
                        and t_exec.volume > 0
                        and (
                            (p.direction == 1 and t_exec.low_px <= p.stop_price_usd)
                            or (p.direction == -1 and t_exec.high_px >= p.stop_price_usd)
                        )
                    ):
                        order.clip_reason = "STOP_BEFORE_SLICE"
                        _finalize_order(order)
                        continue

                    done = False
                    if halted:
                        order.clip_reason = "HALTED_BEFORE_SLICE"
                        done = True
                    elif q_exec is None or not q_exec.is_valid():
                        order.clip_reason = "LIQUIDITY_NO_QUOTE"
                    else:
                        disp_cap = _conservative_displayed_cap(q_exec, p.direction)
                        if depth_mode == "touch_and_5s_vol":
                            t_vol = t_exec.volume if (t_exec is not None and t_exec.volume > 0) else 0
                            liq_cap = min(disp_cap, math.floor(0.50 * t_vol))
                        else:
                            liq_cap = disp_cap
                        raw_touch = (
                            max(q_exec.first_ask, q_exec.last_ask)
                            if p.direction == 1
                            else min(q_exec.first_bid, q_exec.last_bid)
                        )
                        slice_px = raw_touch * (1.0 + p.direction * extra_slippage_bps / BPS_SCALE)
                        if (p.direction == 1 and slice_px > order.limit_px + 1e-9) or (
                            p.direction == -1 and slice_px < order.limit_px - 1e-9
                        ):
                            order.clip_reason = "LIQUIDITY_COLLAR_REJECT"
                        elif liq_cap <= 0:
                            order.clip_reason = "LIQUIDITY_DEPTH_CLIP"
                        else:
                            # Mandatory exact-Decimal slice-by-slice risk, notional & BP clamping.
                            slice_stop_dec = max(order.plan_stop_dec, abs(_dec(slice_px) - _dec(p.stop_price_usd)))
                            rem_planned = order.planned_shares - order.cum_shares
                            rem_risk = max(0.0, order.trade_risk_budget - order.cum_risk_usd)
                            rem_not = max(0.0, order.notional_cap - order.cum_notional_usd)
                            rem_bp = max(0.0, order.bp_cap_usd - order.cum_bp_usd)
                            bp_factor = 1.0 if p.direction == 1 else cfg.short_collateral_ratio
                            risk_sh = _floor_div_shares(rem_risk, slice_stop_dec)
                            not_sh = _floor_div_shares(rem_not, slice_px)
                            bp_sh = _floor_div_shares(rem_bp, slice_px * bp_factor)
                            take = min(rem_planned, liq_cap, risk_sh, not_sh, bp_sh)
                            if take > 0:
                                order.cum_shares += take
                                order.cum_notional_usd += take * slice_px
                                order.cum_risk_usd += take * float(slice_stop_dec)
                                order.cum_bp_usd += take * slice_px * bp_factor
                                order.last_fill_bucket_ms = next_ms
                                mid_ref = (
                                    order.anchor_mid_usd
                                    if order.anchor_mid_usd > 0.0
                                    else (q_exec.last_bid + q_exec.last_ask) * 0.5
                                )
                                order.entry_spread_cost_sum += p.direction * (raw_touch - mid_ref) * take
                                if take < rem_planned:
                                    if take == liq_cap:
                                        order.clip_reason = "LIQUIDITY_DEPTH_CLIP"
                                    elif take == risk_sh:
                                        order.clip_reason = "EXEC_RISK_CLAMP"
                                    else:
                                        order.clip_reason = "EXEC_NOTIONAL_CLAMP"
                            else:
                                if liq_cap < rem_planned and risk_sh > 0 and not_sh > 0 and bp_sh > 0:
                                    order.clip_reason = "LIQUIDITY_DEPTH_CLIP"
                                elif risk_sh <= 0:
                                    order.clip_reason = "EXEC_RISK_CLAMP"
                                else:
                                    order.clip_reason = "EXEC_NOTIONAL_CLAMP"

                    if done or order.cum_shares >= order.planned_shares or order.next_slice_idx >= max_entry_slices:
                        _finalize_order(order)
                    else:
                        next_waiting.append(order)
                active_orders = still_waiting + next_waiting

        for cur_ms in sorted(by_ms.keys()):
            _process_due_slices(cur_ms)
            _settle_up_to(cur_ms)
            if halted:
                skip_counts["DAY_HALTED"] += len(by_ms[cur_ms])
                continue
            if len(open_positions) + len(active_orders) >= cfg.max_concurrent_positions:
                skip_counts["MAX_CONCURRENT_POSITIONS"] += len(by_ms[cur_ms])
                continue

            ranked: list[tuple[tuple[float, float, float, float, str, str], float, JevProposalRecord]] = []
            for p in by_ms[cur_ms]:
                if p.stop_bps < cfg.min_plan_stop_bps:
                    skip_counts["PLAN_STOP_FLOOR"] += 1
                    continue
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    o.proposal.symbol == p.symbol for o in active_orders
                ):
                    skip_counts["SYMBOL_ALREADY_HELD"] += 1
                    continue
                cluster_cnt = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(
                    1 for o in active_orders if o.proposal.cluster == p.cluster and o.proposal.direction == p.direction
                )
                if cluster_cnt >= cfg.max_same_dir_per_cluster:
                    skip_counts["CLUSTER_DIRECTION_CAP"] += 1
                    continue
                ls_ms = last_stop_ms.get((p.symbol, p.direction))
                if ls_ms is not None and (cur_ms - ls_ms) < cfg.post_stop_cooldown_minutes * 60_000:
                    skip_counts["POST_STOP_COOLDOWN"] += 1
                    continue
                cur_min_from_open = (cur_ms - sess_open_ms) / 60_000.0
                if cur_min_from_open >= min(cfg.flatten_minute, sess_close_min - 5) - 1.0:
                    skip_counts["PAST_FLATTEN_CUTOFF"] += 1
                    continue
                if flow_exhaustion_admitted is not None and not flow_exhaustion_admitted.get(
                    (session_date, p.proposal_id), False
                ):
                    skip_counts["FLOW_EXHAUSTION_VETO"] += 1
                    continue
                if require_breadth and breadth_by_date_minute is not None:
                    last_m = math.floor(p.decision_minute) - 1
                    snap = breadth_by_date_minute.get((session_date, last_m))
                    if snap is None or not snap.sufficient:
                        skip_counts["BREADTH_INSUFFICIENT"] += 1
                        continue
                    aligned = snap.aligned_bps(p.direction)
                    if aligned is None or aligned < cfg.breadth_entry_min_bps:
                        skip_counts["BREADTH_ADVERSE"] += 1
                        continue

                mult = multiplier_fn(session_date, p) if multiplier_fn is not None else 1.0
                if spec.vol_targeted:
                    rv = compute_causal_intraday_realized_vol(rth_bars, session_date, p.decision_minute)
                    mult *= compute_vol_target_scalar(rv, target_ann_vol=spec.target_ann_vol)
                if not math.isfinite(mult) or mult <= 0.0:
                    skip_counts["MULTIPLIER_VETO"] += 1
                    continue

                if p.composite_rank is not None:
                    rr_term = min(2.0, p.modeled_rr if p.modeled_rr is not None else p.raw_rr)
                    base_score = p.composite_rank * rr_term
                else:
                    base_score = p.p_min2 * min(2.0, p.raw_rr)
                score = mult * base_score
                key = (-score, -(p.composite_rank or 0.0), -p.p_min2, p.stop_bps, p.symbol, p.proposal_id)
                ranked.append((key, mult, p))

            ranked.sort(key=lambda item: item[0])
            for _, mult, p in ranked:
                if len(open_positions) + len(active_orders) >= cfg.max_concurrent_positions:
                    break
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    o.proposal.symbol == p.symbol for o in active_orders
                ):
                    continue
                cluster_cnt = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(
                    1 for o in active_orders if o.proposal.cluster == p.cluster and o.proposal.direction == p.direction
                )
                if cluster_cnt >= cfg.max_same_dir_per_cluster:
                    continue

                # Build causal headroom reservation views (already-filled + remaining pending).
                open_adapters = [
                    _HeadroomPosAdapter(pos.symbol, pos.direction, pos.cluster, pos.notional_usd, pos.risk_usd)
                    for pos in open_positions
                ]
                for o in active_orders:
                    if o.cum_shares > 0:
                        open_adapters.append(
                            _HeadroomPosAdapter(
                                o.proposal.symbol,
                                o.proposal.direction,
                                o.proposal.cluster,
                                o.cum_notional_usd,
                                o.cum_risk_usd,
                            )
                        )
                pending_adapters = [
                    _HeadroomPosAdapter(
                        o.proposal.symbol,
                        o.proposal.direction,
                        o.proposal.cluster,
                        o.rem_notional_est(),
                        o.rem_risk_est(),
                    )
                    for o in active_orders
                ]
                detail = _compute_compound_headroom_detail_generic(
                    p.direction,
                    open_adapters,
                    pending_adapters,
                    eq,
                    cash,
                    day_peak,
                    cfg,
                    risk_multiplier=mult,
                    daily_traded_notional_usd=daily_traded_notional,
                )
                if detail.trade_risk_budget <= 0.0 or detail.notional_cap <= 0.0:
                    skip_counts["NO_HEADROOM"] += 1
                    continue

                # Strictly causal completed prior 5s quote for limit anchor.
                q_prev = _latest_completed_quote_5s(quotes_5s.get((p.symbol, session_date)), cur_ms)
                if q_prev is not None:
                    anchor_px = q_prev.last_ask if p.direction == 1 else q_prev.last_bid
                    anchor_mid = (q_prev.last_bid + q_prev.last_ask) * 0.5
                else:
                    anchor_px = p.entry_proxy_usd
                    anchor_mid = p.entry_proxy_usd
                raw_lim = anchor_px * (1.0 + p.direction * entry_limit_collar_bps / BPS_SCALE)
                limit_px = _quantize_penny(raw_lim, "DOWN" if p.direction == 1 else "UP")
                if limit_px <= 0.0:
                    skip_counts["INVALID_LIMIT_PRICE"] += 1
                    continue

                worst_px = max(p.entry_proxy_usd, limit_px)
                plan_stop_dec = max(
                    abs(_dec(p.entry_proxy_usd) - _dec(p.stop_price_usd)),
                    abs(_dec(limit_px) - _dec(p.stop_price_usd)),
                )
                if plan_stop_dec <= 0:
                    skip_counts["INVALID_STOP_GEOMETRY"] += 1
                    continue
                # Require effective worst-case stop floor against plan.
                eff_stop_bps = float(plan_stop_dec * 10_000 / _dec(worst_px))
                if eff_stop_bps < cfg.min_effective_stop_bps:
                    skip_counts["EFFECTIVE_STOP_FLOOR"] += 1
                    continue

                max_part_shares = math.floor(p.prior_bar_volume * cfg.max_participation_rate)
                planned_shares, d_bneck = _identify_binding_bottleneck_generic(
                    detail, plan_stop_dec, worst_px, max_part_shares
                )
                if planned_shares < 1:
                    skip_counts["PLANNED_SHARES_ZERO"] += 1
                    continue

                bp_factor = 1.0 if p.direction == 1 else cfg.short_collateral_ratio
                bp_cap_usd = detail.funding_notional * bp_factor
                b0_ms = ((cur_ms + latency_ms + BUCKET_MS - 1) // BUCKET_MS) * BUCKET_MS

                orders_submitted += 1
                planned_shares_total += planned_shares
                decision_bottlenecks[d_bneck] += 1
                active_orders.append(
                    _HftActiveOrder(
                        proposal=p,
                        decision_ms=cur_ms,
                        decision_minute=p.decision_minute,
                        b0_ms=b0_ms,
                        next_slice_idx=0,
                        limit_px=limit_px,
                        plan_stop_dec=plan_stop_dec,
                        planned_shares=planned_shares,
                        trade_risk_budget=detail.trade_risk_budget,
                        notional_cap=detail.notional_cap,
                        bp_cap_usd=bp_cap_usd,
                        multiplier=mult,
                        decision_bottleneck=d_bneck,
                        anchor_mid_usd=anchor_mid,
                    )
                )

        # Drain all remaining scheduled entry slices and settle session.
        _process_due_slices(10**18)
        _settle_up_to(10**18)
        daily_pnl[session_date] = day_net

        # Correlated stop-out diagnostics for this session.
        stops_by_min: dict[int, list[SimulatedTrade]] = defaultdict(list)
        for tr in day_stops:
            stops_by_min[tr.exit_minute].append(tr)
        for st_list in stops_by_min.values():
            loss_sum = sum(max(0.0, -t.net_pnl_usd) for t in st_list)
            if len(st_list) > max_sim_stop_cnt:
                max_sim_stop_cnt = len(st_list)
            if loss_sum > max_same_min_stop_loss:
                max_same_min_stop_loss = loss_sum
            if len(st_list) >= 2:
                cl_counts = Counter(t.cluster for t in st_list)
                if max(cl_counts.values()) >= 2:
                    same_cluster_conc_stops += len(st_list)

    for _sd in known_dates:
        _run_session(_sd)

    tot_not = sum(t.notional_usd for t in all_trades)
    mean_ent_sp = (entry_spread_cost_sum / tot_not * BPS_SCALE) if tot_not > 0.0 else 0.0
    mean_ex_sp = (exit_spread_cost_sum / tot_not * BPS_SCALE) if tot_not > 0.0 else 0.0
    return FrontierReplayResult(
        arm_name=spec.name,
        known_dates=tuple(known_dates),
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        skip_counts=dict(skip_counts),
        decision_bottlenecks=dict(decision_bottlenecks),
        execution_bottlenecks=dict(execution_bottlenecks),
        orders_submitted=orders_submitted,
        orders_filled=orders_filled,
        orders_partial=orders_partial,
        orders_zero_fill=orders_zero_fill,
        planned_shares_total=planned_shares_total,
        filled_shares_total=filled_shares_total,
        liquidity_clipped_shares=liquidity_clipped_shares,
        liquidity_clipped_notional_usd=liquidity_clipped_notional,
        risk_overspend_violations=risk_overspend_violations,
        max_simultaneous_stop_count=max_sim_stop_cnt,
        max_same_minute_stop_loss_usd=max_same_min_stop_loss,
        same_cluster_concurrent_stop_count=same_cluster_conc_stops,
        total_stop_count=total_stop_cnt,
        stop_gaps_bps=tuple(stop_gaps),
        mean_entry_spread_cost_bps=mean_ent_sp,
        mean_exit_spread_cost_bps=mean_ex_sp,
        total_fees_usd=total_fees,
        peak_gross_usd=peak_gross,
        peak_bp_used_usd=peak_bp,
        peak_open_risk_usd=peak_open_risk,
        peak_concurrent_positions=peak_conc,
    )


def _compute_compound_headroom_detail_generic(
    direction: int,
    open_positions: Sequence[_HeadroomPosAdapter],
    pending_entries: Sequence[_HeadroomPosAdapter],
    eq: float,
    cash: float,
    day_peak: float,
    cfg: CompoundReplayConfig,
    *,
    risk_multiplier: float = 1.0,
    daily_traded_notional_usd: float = 0.0,
):
    from bayn_research.jev.compound_stack_w2 import _compute_compound_headroom_detail

    return _compute_compound_headroom_detail(
        direction,
        open_positions,  # type: ignore[arg-type]
        pending_entries,  # type: ignore[arg-type]
        eq,
        cash,
        day_peak,
        cfg,
        risk_multiplier=risk_multiplier,
        daily_traded_notional_usd=daily_traded_notional_usd,
    )


def _identify_binding_bottleneck_generic(
    detail: Any,
    unit_stop: Decimal,
    unit_price: float,
    max_part_shares: int,
) -> tuple[int, str]:
    from bayn_research.jev.compound_stack_w2 import _identify_binding_bottleneck

    return _identify_binding_bottleneck(detail, unit_stop, unit_price, max_part_shares)


def paired_sign_flip_p(deltas: Sequence[float], *, n_draws: int = 10_000, seed: int = 42) -> float:
    """Two-sided exact-style Monte Carlo paired sign-flip p-value."""
    arr = np.asarray(deltas, dtype=float)
    if arr.size == 0 or np.allclose(arr, 0.0):
        return 1.0
    obs = abs(float(np.mean(arr)))
    rng = np.random.default_rng(seed)
    signs = rng.choice((-1.0, 1.0), size=(n_draws, arr.size))
    null_means = np.abs(np.mean(signs * arr[None, :], axis=1))
    return float((np.sum(null_means >= obs - 1e-12) + 1.0) / (n_draws + 1.0))


def _summarize_arm_metrics(
    spec: FrontierArmSpec,
    res: FrontierReplayResult,
    ctrl_res: FrontierReplayResult,
    calendar: HonestSessionCalendar,
    *,
    equity_usd: float = FIXED_CAPITAL_USD,
    bp_multiplier: float = REG_T_BP_MULTIPLIER,
) -> dict[str, Any]:
    dates = calendar.known_dates
    vals = [float(res.daily_pnl.get(d, 0.0)) for d in dates]
    c_vals = [float(ctrl_res.daily_pnl.get(d, 0.0)) for d in dates]
    deltas = [a - b for a, b in zip(vals, c_vals, strict=True)]

    curve = np.insert(np.cumsum(vals), 0, 0.0)
    max_dd = float(np.max(np.maximum.accumulate(curve) - curve)) if len(curve) else 0.0
    ratios = compute_risk_ratios(vals, max_dd, equity_usd)
    cvar = compute_10day_bootstrap_drawdown(vals, equity_usd, block_len=3, n_draws=10_000, seed=42)
    peaks = compute_intraday_book_peaks(
        res.trades, dates, equity_usd, short_collateral_ratio=DEFAULT_SHORT_COLLATERAL_RATIO
    )
    denoms = compute_honest_denominators(
        res.daily_pnl, calendar, halt_loss_usd=spec.effective_halt_loss_usd(equity_usd)
    )
    ctrl_mean = float(np.mean(c_vals)) if c_vals else 0.0
    cand_mean = float(np.mean(vals)) if vals else 0.0
    delta_mean = cand_mean - ctrl_mean

    c_curve = np.insert(np.cumsum(c_vals), 0, 0.0)
    c_max_dd = float(np.max(np.maximum.accumulate(c_curve) - c_curve)) if len(c_curve) else 0.0
    c_cvar = compute_10day_bootstrap_drawdown(c_vals, equity_usd, block_len=3, n_draws=10_000, seed=42)["cvar99Usd"]

    # Symbol concentration & ex-best-day.
    sym_pnl: dict[str, float] = defaultdict(float)
    for t in res.trades:
        sym_pnl[t.symbol] += t.net_pnl_usd
    total_pnl = float(sum(vals))
    top1_sym, top1_usd = max(sym_pnl.items(), key=lambda kv: kv[1], default=(None, 0.0))
    top1_share = (top1_usd / total_pnl) if total_pnl > 0.0 else None
    best_day = float(max(vals)) if vals else 0.0
    ex_best_daily = (total_pnl - best_day) / (len(vals) - 1) if len(vals) > 1 else 0.0

    # Chronological early/late OOT split on known dates.
    mid = len(dates) // 2
    early_mean = float(np.mean(vals[:mid])) if mid > 0 else 0.0
    late_mean = float(np.mean(vals[mid:])) if mid < len(vals) else 0.0

    # Marginal return per extra unit of risk vs CONTROL_V7_CURRENT.
    ctrl_open_risk_usd = build_risk_frontier_arms()[0].effective_open_risk_usd(equity_usd)
    ctrl_gross_usd = build_risk_frontier_arms()[0].effective_gross_cap_usd(equity_usd)
    d_open_risk = spec.effective_open_risk_usd(equity_usd) - ctrl_open_risk_usd
    d_gross = spec.effective_gross_cap_usd(equity_usd) - ctrl_gross_usd
    d_dd = max_dd - c_max_dd
    d_cvar = cvar["cvar99Usd"] - c_cvar

    # Tail gap shock & FINRA margin on observed peak book.
    p99_gap = float(np.percentile(res.stop_gaps_bps, 99)) if res.stop_gaps_bps else 0.0
    max_gap = float(max(res.stop_gaps_bps)) if res.stop_gaps_bps else 0.0
    shock_4slot_20bp = peaks.peak_open_risk_usd + peaks.peak_gross_usd * 20.0 / BPS_SCALE
    margin_obs = compute_margin_metrics(
        equity_usd,
        peaks.peak_long_at_peak_bp_usd,
        peaks.peak_short_at_peak_bp_usd,
        shock_4slot_20bp,
        buying_power_multiplier=bp_multiplier,
    )

    ci_lo, ci_hi = (0.0, 0.0)
    p_val = 1.0
    if spec.name != ctrl_res.arm_name and deltas:
        boot = run_block_bootstrap(vals, c_vals, n_draws=5_000, seed=42)
        ci_lo = float(boot["ci95LowUsd"])
        ci_hi = float(boot["ci95HighUsd"])
        p_val = paired_sign_flip_p(deltas, n_draws=5_000, seed=42)

    fill_rate = (res.filled_shares_total / res.planned_shares_total) if res.planned_shares_total > 0 else 0.0
    win_rate = float(np.mean([t.net_pnl_usd > 0.0 for t in res.trades])) if res.trades else 0.0

    return {
        "arm": spec.name,
        "group": spec.group,
        "description": spec.description,
        "denominators": denoms,
        "deltaVsV7KnownDailyUsd": round(delta_mean, 2),
        "pairedCi95Usd": [round(ci_lo, 2), round(ci_hi, 2)],
        "pairedSignFlipP": round(p_val, 4),
        "sharpe": ratios["sharpe"],
        "sortino": ratios["sortino"],
        "calmar": ratios["calmar"],
        "maxDrawdownUsd": round(max_dd, 2),
        "maxDrawdownPct": ratios["maxDrawdownPct"],
        "cvar99_10dUsd": cvar["cvar99Usd"],
        "cvar99_10dPctEquity": cvar["cvar99PctEquity"],
        "tradeCount": len(res.trades),
        "winRate": round(win_rate, 4),
        "ordersSubmitted": res.orders_submitted,
        "ordersFilled": res.orders_filled,
        "ordersPartial": res.orders_partial,
        "ordersZeroFill": res.orders_zero_fill,
        "shareFillRate": round(fill_rate, 4),
        "liquidityClippedShares": res.liquidity_clipped_shares,
        "liquidityClippedNotionalUsd": round(res.liquidity_clipped_notional_usd, 2),
        "riskOverspendViolations": res.risk_overspend_violations,
        "meanEntrySpreadCostBps": round(res.mean_entry_spread_cost_bps, 2),
        "meanExitSpreadCostBps": round(res.mean_exit_spread_cost_bps, 2),
        "totalFeesUsd": round(res.total_fees_usd, 2),
        "decisionBottlenecks": res.decision_bottlenecks,
        "executionBottlenecks": res.execution_bottlenecks,
        "skipCounts": res.skip_counts,
        "peakGrossUsd": round(peaks.peak_gross_usd, 2),
        "peakNetUsd": round(peaks.peak_net_usd, 2),
        "peakBpUsedUsd": round(peaks.peak_bp_used_usd, 2),
        "peakBpUtilPct": round(peaks.peak_bp_utilization_pct, 2),
        "peakOpenRiskUsd": round(peaks.peak_open_risk_usd, 2),
        "peakConcurrentPositions": peaks.peak_concurrent_positions,
        "top1Symbol": top1_sym,
        "top1SymbolPnlUsd": round(top1_usd, 2),
        "top1SymbolPnlShare": round(top1_share, 4) if top1_share is not None else None,
        "exBestDayKnownDailyUsd": round(ex_best_daily, 2),
        "earlyHalfMeanDailyUsd": round(early_mean, 2),
        "lateHalfMeanDailyUsd": round(late_mean, 2),
        "correlatedStops": {
            "totalStops": res.total_stop_count,
            "maxSimultaneousStopCount": res.max_simultaneous_stop_count,
            "maxSameMinuteStopLossUsd": round(res.max_same_minute_stop_loss_usd, 2),
            "sameClusterConcurrentStopCount": res.same_cluster_concurrent_stop_count,
            "p99StopGapBps": round(p99_gap, 2),
            "maxStopGapBps": round(max_gap, 2),
        },
        "marginalReturn": {
            "per100UsdOpenRisk": round(delta_mean / (d_open_risk / 100.0), 4) if abs(d_open_risk) > 1e-6 else None,
            "per10kGrossCap": round(delta_mean / (d_gross / 10_000.0), 4) if abs(d_gross) > 1e-6 else None,
            "per100UsdMaxDd": round(delta_mean / (d_dd / 100.0), 4) if abs(d_dd) > 1e-6 else None,
            "per100UsdCvar99": round(delta_mean / (d_cvar / 100.0), 4) if abs(d_cvar) > 1e-6 else None,
        },
        "finraMarginObsPeak": {
            "observed4Slot20bpShockUsd": round(shock_4slot_20bp, 2),
            "regMaintExcessPostUsd": margin_obs["regMaintExcessPostUsd"],
            "houseMaintExcessPostUsd": margin_obs["houseMaintExcessPostUsd"],
            "severeShortExcessPostUsd": margin_obs["severeShortExcessPostUsd"],
            "pdtCushionPostShockUsd": margin_obs["pdtCushionPostShockUsd"],
        },
    }


def run_causality_perturbation_check(
    spec: FrontierArmSpec,
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_ts_map: Mapping[tuple[str, str], tuple[int, str]],
    active_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    quotes_5s: Mapping[tuple[str, str], Mapping[int, Quote5s]],
    trades_5s: Mapping[tuple[str, str], Mapping[int, Trade5s]],
    close_mins: Mapping[str, int],
    *,
    cutoff_minute: int = 120,
) -> dict[str, Any]:
    """Corrupt all 5s quotes/trades and 1m bars at/after ``cutoff_minute`` and assert 0 morning diffs."""
    # Pick first 5 active dates for fast deterministic verification.
    test_dates = list(active_dates[:5])
    base = replay_hft_5s_risk_frontier(
        spec,
        proposals_by_date,
        eval_ts_map,
        test_dates,
        rth_bars,
        quotes_5s,
        trades_5s,
        close_minutes_by_date=close_mins,
    )
    p_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {}
    for (sym, d), bm in rth_bars.items():
        if d not in test_dates:
            continue
        p_bars[(sym, d)] = {
            m: (MinuteBar(9999.0, 10000.0, 0.01, 5000.0, 1e9, 5000.0) if m >= cutoff_minute else b)
            for m, b in bm.items()
        }
    p_quotes: dict[tuple[str, str], dict[int, Quote5s]] = {}
    p_trades: dict[tuple[str, str], dict[int, Trade5s]] = {}
    for d in test_dates:
        cut_ms = _session_open_utc_ms(d) + cutoff_minute * 60_000
        for (sym, dd), qm in quotes_5s.items():
            if dd != d:
                continue
            p_quotes[(sym, dd)] = {
                ms: (Quote5s(0.01, 9999.0, 0.01, 9999.0, 1, 1, 1.0, 1.0, 99999.0) if ms >= cut_ms else q)
                for ms, q in qm.items()
            }
        for (sym, dd), tm in trades_5s.items():
            if dd != d:
                continue
            p_trades[(sym, dd)] = {
                ms: (Trade5s(9999.0, 10000.0, 0.01, 5000.0, 1_000_000, 5000.0) if ms >= cut_ms else t)
                for ms, t in tm.items()
            }

    pert = replay_hft_5s_risk_frontier(
        spec,
        proposals_by_date,
        eval_ts_map,
        test_dates,
        p_bars,
        p_quotes,
        p_trades,
        close_minutes_by_date=close_mins,
    )

    def _sig(res: FrontierReplayResult) -> list[tuple[str, str, int, float, float, int]]:
        return [
            (t.session_date, t.symbol, t.shares, round(t.fill_price_usd, 6), round(t.net_pnl_usd, 6), t.exit_minute)
            for t in res.trades
            if t.decision_minute < cutoff_minute - 1 and t.exit_minute < cutoff_minute
        ]

    base_morning = _sig(base)
    pert_morning = _sig(pert)
    diffs = len(set(base_morning) ^ set(pert_morning))
    total_diffs = len(
        set((t.session_date, t.symbol, round(t.net_pnl_usd, 4)) for t in base.trades)
        ^ set((t.session_date, t.symbol, round(t.net_pnl_usd, 4)) for t in pert.trades)
    )
    return {
        "datesChecked": test_dates,
        "cutoffMinute": cutoff_minute,
        "morningTradesChecked": len(base_morning),
        "morningDiffs": diffs,
        "negativeControlTotalDiffs": total_diffs,
        "passed": diffs == 0 and total_diffs > 0,
    }


def _compute_frontier_cscv_pbo(
    results: Mapping[str, FrontierReplayResult],
    dates: Sequence[str],
) -> dict[str, Any]:
    names = sorted(results.keys())
    if len(names) < 2 or len(dates) < 4:
        return {"pbo": None, "arms": len(names), "days": len(dates)}
    arm_series = {n: [results[n].daily_pnl.get(d, 0.0) for d in dates] for n in names}
    n_groups = 8 if len(dates) >= 16 else 4
    pbo_res = compute_cscv_pbo(arm_series, groups=n_groups)
    return {
        "pbo": pbo_res.get("pbo"),
        "arms": len(names),
        "days": len(dates),
        "groups": n_groups,
        "splits": pbo_res.get("splits"),
    }


def run_risk_limit_frontier_study(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = FIXED_CAPITAL_USD,
    warmup_sessions: int = 5,
) -> dict[str, Any]:
    """Run the full causal risk-limit frontier study across honest legacy denominators."""
    digests = verify_frontier_vaults(bundle_dir, hft_dir)
    bars_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    cycles_path = bundle_dir / "live-pg/jev_cycles.tsv.gz"

    rth_bars, pre_bars, prev_close, qqq_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_close, qqq_vwap)
    eval_ts_map = load_proposal_evaluated_at_ms(receipts_path)
    cycle_dates = load_cycle_dates(cycles_path)

    # Honest calendars.
    cal_hft = build_honest_session_calendar("2026-11-16", "2026-12-18", sorted(all_proposals), cycle_dates)
    cal_full = build_honest_session_calendar("2026-10-26", "2026-12-18", sorted(all_proposals), cycle_dates)
    close_mins = resolve_session_close_minutes(sorted(set(cal_full.known_dates) | set(all_proposals.keys())))

    # Broad primary cohort (all real Jev conf>=0.70 approvals, stop>=15bp, pure binary mult=1.0).
    broad_hft = build_broad_conf70_proposals(all_proposals, cal_hft.active_dates)
    broad_full = build_broad_conf70_proposals(all_proposals, cal_full.active_dates)
    broad_symbols = sorted({p.symbol for d in cal_hft.active_dates for p in broad_hft[d]})

    # Secondary cohort: live v55/v56 structural + walk-forward cal_only + flow + breadth + HFT-OFI.
    all_dates = sorted({d for (_s, d) in rth_bars if min(all_proposals) <= d <= max(all_proposals)})
    v54_proposals = filter_v54_proposals(all_proposals, all_dates, confirmation_floor=0.70)
    cal_only_fit = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_dates,
        warmup_sessions=warmup_sessions,
        feature_set="cal_only",
        c_reg=0.05,
        calibrator="l2_logistic",
        train_morning_only=True,
    )
    base_cal_mfn = _make_model_multiplier(cal_only_fit.models_by_date)
    flow_adm = precompute_flow_exhaustion(v54_proposals, rth_bars, cal_hft.active_dates)
    breadth_map = precompute_causal_breadth(rth_bars, cal_hft.active_dates)

    needed_eval_ms: dict[tuple[str, str], list[int]] = defaultdict(list)
    for d in cal_hft.active_dates:
        for p in v54_proposals.get(d, ()):
            ti = eval_ts_map.get((d, p.proposal_id))
            if ti is not None:
                needed_eval_ms[(p.symbol, d)].append(ti[0])
    ofi_q, ofi_t, _ = load_targeted_hft_5s_panels(hft_dir, needed_eval_ms)
    policy_neutral = HftOfiGatePolicy(
        bucket_duration_ms=5_000,
        lookback_buckets=2,
        minimum_quote_buckets=1,
        maximum_quote_age_ms=15_000,
        missing_data_behavior="neutral_passthrough",
    )
    dec_cache: dict[tuple[str, str], HftOfiGateDecision | None] = {}
    for d in cal_hft.active_dates:
        for p in v54_proposals.get(d, ()):
            ti = eval_ts_map.get((d, p.proposal_id))
            if ti is None:
                dec_cache[(d, p.proposal_id)] = None
                continue
            ql, tl = _extract_window_lists(
                p.symbol, d, ti[0], ofi_q.get((p.symbol, d), {}), ofi_t.get((p.symbol, d), {}), lookback_buckets=2
            )
            dec_cache[(d, p.proposal_id)] = evaluate_hft_ofi_gate(p.symbol, p.direction, ti[0], ql, tl, policy_neutral)

    def _v55_ofi_mfn(d: str, p: JevProposalRecord) -> float:
        return evaluate_overlay_multiplier(
            base_cal_mfn(d, p), p.direction, dec_cache.get((d, p.proposal_id)), "ALL3_ANYNEG"
        )

    # Stream full-session 5s panels for the 20 active HFT dates and 17 candidate symbols.
    quotes_5s, trades_5s = load_full_session_5s_panels(
        hft_dir, set(cal_hft.active_dates), set(V54_CANDIDATE_SYMBOLS) | set(broad_symbols)
    )

    arms = build_risk_frontier_arms()
    # 1) Primary HFT_5S_IOC frontier on BROAD_CONF70.
    broad_results: dict[str, FrontierReplayResult] = {}
    for spec in arms:
        broad_results[spec.name] = replay_hft_5s_risk_frontier(
            spec,
            broad_hft,
            eval_ts_map,
            cal_hft.known_dates,
            rth_bars,
            quotes_5s,
            trades_5s,
            close_minutes_by_date=close_mins,
            equity_usd=equity_usd,
            latency_ms=DEFAULT_ENTRY_LATENCY_MS,
            max_entry_slices=1,
            entry_limit_collar_bps=DEFAULT_ENTRY_COLLAR_BPS,
            extra_slippage_bps=DEFAULT_EXTRA_SLIPPAGE_BPS,
            depth_mode="displayed_touch",
            exit_mode="unchoked_session",
        )
    ctrl_broad = broad_results["CONTROL_V7_CURRENT"]
    broad_summary = [
        _summarize_arm_metrics(spec, broad_results[spec.name], ctrl_broad, cal_hft, equity_usd=equity_usd)
        for spec in arms
    ]

    # 2) Secondary HFT_5S_IOC frontier on V55_FILTERED (key representative arms).
    v55_key_names = (
        "CONTROL_V7_CURRENT",
        "CONTROL_V6_PAPER",
        "ABL_NO_ABS_CAPS",
        "ABL_STOP_RISK_100BP",
        "ABL_STOP_RISK_250BP",
        "ABL_STOP_RISK_375BP",
        "ABL_OPEN_RISK_200BP",
        "ABL_OPEN_RISK_500BP",
        "ABL_POS_CAP_50PCT",
        "ABL_GROSS_3.0X_NET_2.0X",
        "ABL_SLOTS_2",
        "ABL_SLOTS_8",
        "ABL_CLUSTER_1",
        "ABL_HALT_200BP",
        "REALLOC_DIVERSIFIED_8SLOTS",
        "REALLOC_LIQ_MATCHED_6SLOTS",
        "REALLOC_CONCENTRATED_2SLOTS",
        "REALLOC_VOL_TARGET",
    )
    v55_specs = [s for s in arms if s.name in v55_key_names]
    v55_results: dict[str, FrontierReplayResult] = {}
    for spec in v55_specs:
        v55_results[spec.name] = replay_hft_5s_risk_frontier(
            spec,
            v54_proposals,
            eval_ts_map,
            cal_hft.known_dates,
            rth_bars,
            quotes_5s,
            trades_5s,
            close_minutes_by_date=close_mins,
            equity_usd=equity_usd,
            latency_ms=DEFAULT_ENTRY_LATENCY_MS,
            max_entry_slices=1,
            entry_limit_collar_bps=DEFAULT_ENTRY_COLLAR_BPS,
            extra_slippage_bps=DEFAULT_EXTRA_SLIPPAGE_BPS,
            depth_mode="displayed_touch",
            exit_mode="unchoked_session",
            multiplier_fn=_v55_ofi_mfn,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            require_breadth=True,
        )
    ctrl_v55 = v55_results["CONTROL_V7_CURRENT"]
    v55_summary = [
        _summarize_arm_metrics(spec, v55_results[spec.name], ctrl_v55, cal_hft, equity_usd=equity_usd)
        for spec in v55_specs
    ]

    # 3) Execution-tier gap check (exact same BROAD_CONF70 Nov16-Dec18 23 known days).
    tier_specs = [s for s in arms if s.name in ("CONTROL_V7_CURRENT", "ABL_OPEN_RISK_500BP", "ABL_GROSS_3.0X_NET_2.0X")]
    exec_tiers: dict[str, list[dict[str, Any]]] = {}
    for tier_label, kwargs in (
        ("HFT_5S_IOC_10BP", dict(max_entry_slices=1, entry_limit_collar_bps=10.0, depth_mode="displayed_touch")),
        ("HFT_5S_IOC_25BP", dict(max_entry_slices=1, entry_limit_collar_bps=25.0, depth_mode="displayed_touch")),
        ("HFT_5S_3SLICE_10BP", dict(max_entry_slices=3, entry_limit_collar_bps=10.0, depth_mode="displayed_touch")),
        (
            "HFT_5S_TOUCH_AND_VOL_10BP",
            dict(max_entry_slices=1, entry_limit_collar_bps=10.0, depth_mode="touch_and_5s_vol"),
        ),
        (
            "HFT_5S_IOC_LAT5S",
            dict(max_entry_slices=1, entry_limit_collar_bps=10.0, latency_ms=5_000, depth_mode="displayed_touch"),
        ),
        (
            "HFT_5S_IOC_BE20_45M",
            dict(
                max_entry_slices=1,
                entry_limit_collar_bps=10.0,
                depth_mode="displayed_touch",
                exit_mode="v54_be20_45m",
            ),
        ),
    ):
        rows = []
        ctrl_t = replay_hft_5s_risk_frontier(
            tier_specs[0],
            broad_hft,
            eval_ts_map,
            cal_hft.known_dates,
            rth_bars,
            quotes_5s,
            trades_5s,
            close_minutes_by_date=close_mins,
            equity_usd=equity_usd,
            extra_slippage_bps=DEFAULT_EXTRA_SLIPPAGE_BPS,
            **kwargs,  # type: ignore[arg-type]
        )
        for sp in tier_specs:
            r_t = (
                ctrl_t
                if sp.name == tier_specs[0].name
                else replay_hft_5s_risk_frontier(
                    sp,
                    broad_hft,
                    eval_ts_map,
                    cal_hft.known_dates,
                    rth_bars,
                    quotes_5s,
                    trades_5s,
                    close_minutes_by_date=close_mins,
                    equity_usd=equity_usd,
                    extra_slippage_bps=DEFAULT_EXTRA_SLIPPAGE_BPS,
                    **kwargs,  # type: ignore[arg-type]
                )
            )
            s_t = _summarize_arm_metrics(sp, r_t, ctrl_t, cal_hft, equity_usd=equity_usd)
            rows.append(
                {
                    "arm": sp.name,
                    "knownMeanDailyUsd": s_t["denominators"]["knownMeanDailyUsd"],
                    "deltaVsV7KnownDailyUsd": s_t["deltaVsV7KnownDailyUsd"],
                    "maxDrawdownUsd": s_t["maxDrawdownUsd"],
                    "shareFillRate": s_t["shareFillRate"],
                    "riskOverspendViolations": s_t["riskOverspendViolations"],
                }
            )
        exec_tiers[tier_label] = rows

    # Bar-1m replay comparison on exact same BROAD_CONF70 Nov16-Dec18 23 known days AND full 38 known days.
    bar_cmp_hft: list[dict[str, Any]] = []
    bar_cmp_full: list[dict[str, Any]] = []
    for sp in tier_specs + [s for s in arms if s.name in ("ABL_NO_ABS_CAPS", "REALLOC_LIQ_MATCHED_6SLOTS")]:
        cfg_bar = sp.to_replay_config(equity_usd=equity_usd, slippage_bps_per_side=2.0, exit_mode="unchoked_session")
        res_b_hft = replay_compound_portfolio(
            broad_hft,
            cal_hft.known_dates,
            rth_bars,
            lambda *_: 1.0,
            cfg_bar,
            session_close_minutes_by_date=close_mins,
        )
        res_b_full = replay_compound_portfolio(
            broad_full,
            cal_full.known_dates,
            rth_bars,
            lambda *_: 1.0,
            cfg_bar,
            session_close_minutes_by_date=close_mins,
        )
        d_hft = compute_honest_denominators(
            res_b_hft.replay.daily_pnl, cal_hft, halt_loss_usd=sp.effective_halt_loss_usd(equity_usd)
        )
        d_full = compute_honest_denominators(
            res_b_full.replay.daily_pnl, cal_full, halt_loss_usd=sp.effective_halt_loss_usd(equity_usd)
        )
        bar_cmp_hft.append(
            {
                "arm": sp.name,
                "knownMeanDailyUsd": d_hft["knownMeanDailyUsd"],
                "maxDrawdownUsd": round(res_b_hft.replay.max_drawdown_usd, 2),
                "tradeCount": res_b_hft.replay.trade_count,
                "bindingBottlenecks": res_b_hft.binding_bottleneck_counts,
            }
        )
        chop_vals = [res_b_full.replay.daily_pnl[d] for d in cal_full.known_dates if d < CHOP_BULL_SPLIT_DATE]
        bull_vals = [res_b_full.replay.daily_pnl[d] for d in cal_full.known_dates if d >= CHOP_BULL_SPLIT_DATE]
        bar_cmp_full.append(
            {
                "arm": sp.name,
                "knownMeanDailyUsd": d_full["knownMeanDailyUsd"],
                "calMeanUnknownWorstDayUsd": d_full["calMeanUnknownWorstDayUsd"],
                "chopMeanDailyUsd": round(float(np.mean(chop_vals)), 2) if chop_vals else 0.0,
                "bullMeanDailyUsd": round(float(np.mean(bull_vals)), 2) if bull_vals else 0.0,
                "maxDrawdownUsd": round(res_b_full.replay.max_drawdown_usd, 2),
                "tradeCount": res_b_full.replay.trade_count,
                "bindingBottlenecks": res_b_full.binding_bottleneck_counts,
            }
        )

    # 4) Cost-stress grid (0, 2, 3, 5 bps/side extra slippage on top of realized 5s touch spreads).
    cost_stress: dict[str, list[dict[str, Any]]] = {}
    for bps in (0.0, 2.0, 3.0, 5.0):
        c_rows = []
        for sp in tier_specs:
            r_c = replay_hft_5s_risk_frontier(
                sp,
                broad_hft,
                eval_ts_map,
                cal_hft.known_dates,
                rth_bars,
                quotes_5s,
                trades_5s,
                close_minutes_by_date=close_mins,
                equity_usd=equity_usd,
                extra_slippage_bps=bps,
            )
            d_c = compute_honest_denominators(
                r_c.daily_pnl, cal_hft, halt_loss_usd=sp.effective_halt_loss_usd(equity_usd)
            )
            c_rows.append({"arm": sp.name, "knownMeanDailyUsd": d_c["knownMeanDailyUsd"], "trades": len(r_c.trades)})
        cost_stress[f"{int(bps)}bp"] = c_rows

    # 5) Independent falsification checks.
    causality_check = run_causality_perturbation_check(
        arms[0], broad_hft, eval_ts_map, cal_hft.active_dates, rth_bars, quotes_5s, trades_5s, close_mins
    )
    inv_eval_ts_map = {(d, f"INV_{pid}"): ts for (d, pid), ts in eval_ts_map.items()}
    inv_props = invert_proposal_directions(broad_hft, cal_hft.active_dates)
    placebo_v7 = replay_hft_5s_risk_frontier(
        arms[0],
        inv_props,
        inv_eval_ts_map,
        cal_hft.known_dates,
        rth_bars,
        quotes_5s,
        trades_5s,
        close_minutes_by_date=close_mins,
        equity_usd=equity_usd,
    )
    placebo_denoms = compute_honest_denominators(
        placebo_v7.daily_pnl, cal_hft, halt_loss_usd=arms[0].effective_halt_loss_usd(equity_usd)
    )
    inv_v54 = invert_proposal_directions(v54_proposals, cal_hft.active_dates)
    inv_flow_adm = precompute_flow_exhaustion(inv_v54, rth_bars, cal_hft.active_dates)
    placebo_v55 = replay_hft_5s_risk_frontier(
        arms[0],
        inv_v54,
        inv_eval_ts_map,
        cal_hft.known_dates,
        rth_bars,
        quotes_5s,
        trades_5s,
        close_minutes_by_date=close_mins,
        equity_usd=equity_usd,
        flow_exhaustion_admitted=inv_flow_adm,
        breadth_by_date_minute=breadth_map,
        require_breadth=True,
    )
    placebo_v55_denoms = compute_honest_denominators(
        placebo_v55.daily_pnl, cal_hft, halt_loss_usd=arms[0].effective_halt_loss_usd(equity_usd)
    )
    total_overspend = sum(r.risk_overspend_violations for r in broad_results.values()) + sum(
        r.risk_overspend_violations for r in v55_results.values()
    )
    cscv_broad = _compute_frontier_cscv_pbo(broad_results, cal_hft.known_dates)
    cscv_v55 = _compute_frontier_cscv_pbo(v55_results, cal_hft.known_dates)

    # Sanity check Wave 4 bar-replay baseline count.
    base_s4 = _build_ladder_configs(
        equity_usd=equity_usd, slippage_bps=2.0, best_exit_mode="unchoked_session", best_exit_max_hold=385
    )["S4"][0]

    return {
        "schemaVersion": "bayn.jev-risk-limit-frontier.v1",
        "modeledOnlyDisclosure": (
            "All results are offline modeled simulations on DEVELOPMENT-ONLY legacy Jev receipts "
            "(jev-1.13.0/jev-1.14.0 through 2026-12-18). Current jev-1.16 data is NOT in the mounted vault. "
            "Never represent modeled fills as actual fills."
        ),
        "fixedCapitalUsd": equity_usd,
        "regTBuyingPowerUsd": round(equity_usd * REG_T_BP_MULTIPLIER, 2),
        "vaultDigests": digests,
        "calendars": {
            "hftNov16Dec18": cal_hft.to_dict(),
            "fullOct26Dec18": cal_full.to_dict(),
        },
        "cohortCounts": {
            "broadConf70HftProposals": sum(len(v) for v in broad_hft.values()),
            "broadConf70FullProposals": sum(len(v) for v in broad_full.values()),
            "v55FilteredHftProposals": sum(len(v54_proposals.get(d, ())) for d in cal_hft.active_dates),
            "broadConf70Symbols": broad_symbols,
            "wave4S4ReferenceRiskBps": base_s4.risk_budget_bps,
        },
        "broadConf70Hft5sIocFrontier": broad_summary,
        "v55FilteredHft5sIocFrontier": v55_summary,
        "executionTierComparisonNov16Dec18": exec_tiers,
        "bar1mComparisonNov16Dec18": bar_cmp_hft,
        "bar1mComparisonFullOct26Dec18": bar_cmp_full,
        "costStressExtraSlippage": cost_stress,
        "falsification": {
            "causalityPerturbation": causality_check,
            "invertedDirectionPlaceboV7": {
                "knownMeanDailyUsd": placebo_denoms["knownMeanDailyUsd"],
                "totalPnlUsd": placebo_denoms["totalPnlUsd"],
                "tradeCount": len(placebo_v7.trades),
                "riskOverspendViolations": placebo_v7.risk_overspend_violations,
            },
            "invertedDirectionPlaceboV55": {
                "knownMeanDailyUsd": placebo_v55_denoms["knownMeanDailyUsd"],
                "totalPnlUsd": placebo_v55_denoms["totalPnlUsd"],
                "tradeCount": len(placebo_v55.trades),
                "riskOverspendViolations": placebo_v55.risk_overspend_violations,
            },
            "totalRiskOverspendViolations": total_overspend,
            "cscvPboBroadFrontier": cscv_broad,
            "cscvPboV55Frontier": cscv_v55,
        },
    }


def render_summary_markdown(report: Mapping[str, Any]) -> str:
    """Render a compact, decision-oriented Markdown summary of the frontier report."""
    lines: list[str] = [
        "# Bayn Jev Risk-Limit Frontier Study (`$93,005.28` Fixed Capital)",
        "",
        f"> **Disclosure**: {report['modeledOnlyDisclosure']}",
        "",
        "## Honest Session Denominators",
        f"- **Nov 16-Dec 18 (HFT 5s vault)**: {report['calendars']['hftNov16Dec18']['activeCount']} active + "
        f"{report['calendars']['hftNov16Dec18']['idleCount']} confirmed idle "
        f"(`2026-11-27`, `2026-11-30`, `2026-12-01`) "
        f"= **{report['calendars']['hftNov16Dec18']['knownCount']} known** (+ 1 unknown: `2026-12-04`).",
        f"- **Oct 26-Dec 18 (full legacy 1m vault)**: {report['calendars']['fullOct26Dec18']['activeCount']} active + "
        f"{report['calendars']['fullOct26Dec18']['idleCount']} idle "
        f"= **{report['calendars']['fullOct26Dec18']['knownCount']} known** (+ 1 unknown: `2026-12-04`).",
        f"- **Proposals**: `BROAD_CONF70` = {report['cohortCounts']['broadConf70HftProposals']} (Nov 16-Dec 18) / "
        f"{report['cohortCounts']['broadConf70FullProposals']} (Oct 26-Dec 18); "
        f"`V55_FILTERED` = {report['cohortCounts']['v55FilteredHftProposals']} (Nov 16-Dec 18).",
        "",
        "## Primary Frontier: `BROAD_CONF70` under Causal 5s Liquidity-Bounded IOC (23 Known Days)",
        "",
        (
            "| Arm | Group | Known 23d $/d | Delta vs V7 $/d | 24d (Dec4=Worst) | MaxDD $ | CVaR99 $ | "
            "Fill% | Trades | Sh | Early/Late $/d | p |"
        ),
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|",
    ]
    for r in report["broadConf70Hft5sIocFrontier"]:
        d = r["denominators"]
        lines.append(
            f"| `{r['arm']}` | {r['group']} | ${d['knownMeanDailyUsd']:,.2f} | "
            f"${r['deltaVsV7KnownDailyUsd']:+,.2f} | ${d['calMeanUnknownWorstDayUsd']:,.2f} | "
            f"${r['maxDrawdownUsd']:,.0f} | ${r['cvar99_10dUsd']:,.0f} | "
            f"{100 * r['shareFillRate']:.1f}% | {r['tradeCount']} | {r['sharpe']:.2f} | "
            f"${r['earlyHalfMeanDailyUsd']:,.0f}/${r['lateHalfMeanDailyUsd']:,.0f} | {r['pairedSignFlipP']:.3f} |"
        )

    ctrl = next(r for r in report["broadConf70Hft5sIocFrontier"] if r["arm"] == "CONTROL_V7_CURRENT")
    lines.extend(
        [
            "",
            "## `CONTROL_V7_CURRENT` Bottlenecks (`BROAD_CONF70`)",
            f"- **Decision bottlenecks**: `{json.dumps(ctrl['decisionBottlenecks'], sort_keys=True)}`",
            f"- **Execution bottlenecks**: `{json.dumps(ctrl['executionBottlenecks'], sort_keys=True)}`",
            f"- **Skip counts**: `{json.dumps(ctrl['skipCounts'], sort_keys=True)}`",
            "",
            "## Secondary Frontier: `V55_FILTERED` under Causal 5s IOC (23 Known Days)",
            "",
            (
                "| Arm | Known 23d $/d | Delta vs V7 $/d | 24d (Dec4=Worst) | MaxDD $ | "
                "Fill% | Trades | Sh | Top1 (Share) | Early/Late $/d | p |"
            ),
            "|---|---:|---:|---:|---:|---:|---:|---:|---|---|---:|",
        ]
    )
    for r in report["v55FilteredHft5sIocFrontier"]:
        d = r["denominators"]
        sh_str = f"{100 * r['top1SymbolPnlShare']:.0f}%" if r["top1SymbolPnlShare"] is not None else "n/a"
        lines.append(
            f"| `{r['arm']}` | ${d['knownMeanDailyUsd']:,.2f} | ${r['deltaVsV7KnownDailyUsd']:+,.2f} | "
            f"${d['calMeanUnknownWorstDayUsd']:,.2f} | ${r['maxDrawdownUsd']:,.0f} | "
            f"{100 * r['shareFillRate']:.1f}% | {r['tradeCount']} | {r['sharpe']:.2f} | "
            f"{r['top1Symbol']} ({sh_str}) | ${r['earlyHalfMeanDailyUsd']:,.0f}/${r['lateHalfMeanDailyUsd']:,.0f} | "
            f"{r['pairedSignFlipP']:.3f} |"
        )

    lines.extend(
        [
            "",
            "## Falsification & Invariants",
            f"- Causality perturbation check: `{json.dumps(report['falsification']['causalityPerturbation'])}`",
            f"- Inverted-direction placebo (`CONTROL_V7_CURRENT`, `BROAD_CONF70`): "
            f"`{json.dumps(report['falsification']['invertedDirectionPlaceboV7'])}`",
            f"- Inverted-direction placebo (`CONTROL_V7_CURRENT`, `V55_FILTERED`): "
            f"`{json.dumps(report['falsification']['invertedDirectionPlaceboV55'])}`",
            f"- Total within-order risk overspend violations: "
            f"`{report['falsification']['totalRiskOverspendViolations']}`",
            f"- CSCV PBO (broad frontier): `{json.dumps(report['falsification']['cscvPboBroadFrontier'])}`",
            f"- CSCV PBO (V55 frontier): `{json.dumps(report['falsification']['cscvPboV55Frontier'])}`",
            "",
        ]
    )
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Bayn Jev causal 5s risk-limit frontier study.")
    parser.add_argument("--bundle-dir", type=Path, default=Path("/var/cache/agents-shared/bayn/jev-compound-v1"))
    parser.add_argument("--hft-dir", type=Path, default=Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1"))
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--equity-usd", type=float, default=FIXED_CAPITAL_USD)
    args = parser.parse_args(argv)

    report = run_risk_limit_frontier_study(args.bundle_dir, args.hft_dir, equity_usd=args.equity_usd)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    report_path = args.out_dir / "risk_frontier_report.json"
    summary_path = args.out_dir / "risk_frontier_summary.md"
    report_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    summary_path.write_text(render_summary_markdown(report), encoding="utf-8")
    print(f"WROTE {report_path} sha256={_sha256_file(report_path)}")
    print(f"WROTE {summary_path} sha256={_sha256_file(summary_path)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
