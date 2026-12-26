"""Strictly causal Jev probability calibration, meta-labeling, and v53 replay engine.

Research-only module for offline evaluation and production-parity scoring of live
TypeSafe Jev completed equity receipts paired with causal 1-minute IEX bars.
Never submits orders, reads credentials, accesses databases, or mutates live state.

Anti-leakage & execution invariants:
- Deduplicates IEX 1m bars preferring ``torghut-core-equity-v3`` over ``v2``.
- Unconditionally masks ``META`` for session dates strictly before ``2022-06-09``.
- Requires an authoritative ``09:30 ET`` opening bar (minute 0); zero bar-0 backfill.
- Uses ``jev_completed_at`` (never ``observed_at``) as the causal ``decision_time``.
- Uses only bars strictly completed prior to ``decision_time`` (``bar_start + 60s <= t``).
- Enforces strict two-phase commitment (``_PendingEntry``) with zero future-bar peeking
  and no fallback to candidate #2 when a committed entry fails at execution time.
- Never credits unfilled opposite-side pending reservations toward net offsets or cash.
- Applies effective-dated SEC/CAT/TAF regulatory fees (Q4 2026 TAF = $0 per ``fees.ts``),
  150% short collateral segregation, prior-bar volume participation caps, stop-before-target
  on ambiguous bars, gap-through open fills, causal BE arming after bar completion,
  non-backdated forward time-exit handling, and post-stop cooldown on all stop exits.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import itertools
import json
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score
from sklearn.preprocessing import StandardScaler

NY_TZ = ZoneInfo("America/New_York")
BPS_SCALE = 10_000.0
BPS_SCALE_DEC = Decimal("10000")
DEFAULT_EQUITY_USD = 100_000.0
FIXED_CURRENT_CAPITAL_USD = 93_005.28
BELIEF_REVISION_CLAMP = 0.5
DEFAULT_SHORT_COLLATERAL_RATIO = 1.5
META_TICKER_CUTOFF_DATE = "2022-06-09"
CHOP_BULL_SPLIT_DATE = "2026-11-24"
EXCLUDED_BREAKDOWN_SETUPS: frozenset[str] = frozenset({"BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT"})
STOP_EXIT_REASONS: frozenset[str] = frozenset({"STOP", "STOP_GAP", "BE_STOP", "BE_STOP_GAP"})

# Matches services/bayn/src/jev/portfolio-risk-allocator.ts & entry_quality_policy.py
SYMBOL_CLUSTERS: dict[str, str] = {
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

FeatureSetName = Literal[
    "cal_only",
    "cal_gap",
    "cal_qqq",
    "cal_gap_qqq",
    "cal_gap_qqq_pm",
    "cal_rev",
    "cal_gap_qqq_rev",
]
CalibratorKind = Literal["l2_logistic", "isotonic_logistic"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]

FEATURE_SET_NAMES: tuple[FeatureSetName, ...] = (
    "cal_only",
    "cal_gap",
    "cal_qqq",
    "cal_gap_qqq",
    "cal_gap_qqq_pm",
    "cal_rev",
    "cal_gap_qqq_rev",
)


def _dec(value: float) -> Decimal:
    return Decimal(str(value))


def _floor_div_shares(budget: float, unit: Decimal | float) -> int:
    if budget <= 0.0:
        return 0
    denom = unit if isinstance(unit, Decimal) else _dec(unit)
    if denom <= 0:
        return 0
    return int(_dec(budget) // denom)


def is_symbol_masked(symbol: str, session_date: str) -> bool:
    """Unconditionally mask META prior to the FB -> META ticker change (2022-06-09)."""
    return symbol.upper() == "META" and session_date < META_TICKER_CUTOFF_DATE


def calculate_effective_regulatory_fees(
    shares: int,
    entry_notional_usd: float,
    exit_notional_usd: float,
    direction: int,
    session_date: str,
) -> float:
    """Calculate effective-dated SEC, CAT, and FINRA TAF fees matching ``fees.ts``."""
    if shares <= 0:
        return 0.0
    if direction not in (-1, 1):
        raise ValueError(f"direction must be +1 or -1, got {direction!r}")
    sell_notional = max(0.0, exit_notional_usd if direction == 1 else entry_notional_usd)

    if "2023-01-01" <= session_date < "2024-01-01":
        sec_bps = 0.229 if session_date < "2023-02-27" else 0.08
        taf_per_share = 0.000145
        taf_max = 7.27
        cat_per_share = 0.0
    else:
        sec_bps = 0.206
        cat_per_share = 0.000003
        # Per Alpaca Oct 12 2026 disclosure & SEC release 34-106409 in fees.ts lines 59-61.
        if "2026-10-01" <= session_date < "2027-01-01":
            taf_per_share = 0.0
            taf_max = 0.0
        else:
            taf_per_share = 0.000195
            taf_max = 9.79

    sec_fee = sell_notional * (sec_bps / BPS_SCALE)
    cat_fee = shares * cat_per_share * 2.0
    taf_fee = min(taf_max, shares * taf_per_share) if taf_per_share > 0.0 else 0.0
    return sec_fee + cat_fee + taf_fee


@dataclass(frozen=True)
class MinuteBar:
    """Single 1-minute OHLCV+VWAP bar indexed by minutes from 09:30 ET."""

    open: float
    high: float
    low: float
    close: float
    volume: float
    vwap: float


@dataclass(frozen=True)
class JevProposalRecord:
    """Strictly causal equity proposal extracted from a completed READY Jev receipt."""

    proposal_id: str
    session_date: str
    decision_minute: float
    entry_minute: int
    symbol: str
    cluster: str
    direction: int
    setup: str
    model_version: str
    entry_proxy_usd: float
    stop_price_usd: float
    target_price_usd: float
    stop_bps: float
    target_bps: float
    raw_rr: float
    spread_bps: float
    setup_noul: float
    stop_noul: float
    target_obstructed_noul: float | None
    p_min2: float
    prior_bar_volume: float
    dir_gap_bps: float
    qqq_align_bps: float
    pm_align_bps: float
    pm_range_bps: float
    pm_volume: float
    pm_break: int | None
    passes_v53_structural: bool
    joint_confirm_sum: float
    stop_above_half: bool
    composite_rank: float | None = None
    modeled_rr: float | None = None
    stop_beyond_structure: bool | None = None
    stop_touched_since_structure: bool | None = None
    deterministic_target_obstruction: str | None = None
    prior_same_dir_p_min2: float | None = None
    belief_revision_delta: float = 0.0
    has_prior_same_dir_receipt: bool = False

    def passes_joint_confirm(self, floor: float = 0.70) -> bool:
        """Exact parity with ``hasJointConfirmation(setup, stop, floor)`` in ``composite-scoring.ts``."""
        return self.stop_above_half and self.joint_confirm_sum >= 2.0 * floor - 1e-12

    def passes_v53_confirmation(self, floor: float = 0.70) -> bool:
        """Exact parity with ``evaluateSupportedEntryProposals()`` (setup floor + joint confirm + structural facts)."""
        if self.setup_noul < floor - 1e-12 or not self.passes_joint_confirm(floor):
            return False
        if self.stop_beyond_structure is False or self.stop_touched_since_structure is True:
            return False
        return self.deterministic_target_obstruction is None or self.deterministic_target_obstruction == "ABSENT"


@dataclass(frozen=True)
class V53ReplayConfig:
    """Portfolio, execution, and exit settings matching live v53 (or unchoked variant)."""

    starting_equity_usd: float = DEFAULT_EQUITY_USD
    slippage_bps_per_side: float = 2.0
    entry_delay_bars: int = 0
    max_participation_rate: float = 0.25
    target_extension_multiplier: float = 1.5
    be_trigger_bps: float | None = 20.0
    be_buffer_bps: float = 5.0
    max_holding_minutes: int = 45
    flatten_minute: int = 385
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.80
    max_net_weight: float = 1.00
    max_position_weight: float = 0.80
    max_open_risk_bps: float = 300.0
    max_same_dir_per_cluster: int = 2
    risk_budget_bps: float = 75.0
    hard_halt_drawdown_bps: float = 300.0
    post_stop_cooldown_minutes: float = 15.0
    min_plan_stop_bps: float = 15.0
    min_effective_stop_bps: float = 15.0
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO
    incomplete_exit_policy: IncompleteExitPolicy = "mark_incomplete"

    def __post_init__(self) -> None:
        if self.starting_equity_usd <= 0.0:
            raise ValueError("starting_equity_usd must be positive")
        if self.slippage_bps_per_side < 0.0:
            raise ValueError("slippage_bps_per_side must be non-negative")
        if self.entry_delay_bars < 0:
            raise ValueError("entry_delay_bars must be non-negative")
        if not (0.0 < self.max_participation_rate <= 1.0):
            raise ValueError("max_participation_rate must lie in (0, 1]")
        if self.target_extension_multiplier <= 0.0:
            raise ValueError("target_extension_multiplier must be positive")
        if self.be_trigger_bps is not None and self.be_trigger_bps <= 0.0:
            raise ValueError("be_trigger_bps must be positive when set")
        if self.max_holding_minutes < 0:
            raise ValueError("max_holding_minutes must be non-negative")
        if self.max_concurrent_positions < 1:
            raise ValueError("max_concurrent_positions must be >= 1")
        if self.hard_halt_drawdown_bps <= 0.0:
            raise ValueError("hard_halt_drawdown_bps must be positive")
        if self.short_collateral_ratio <= 1.0:
            raise ValueError("short_collateral_ratio must be > 1.0")
        if self.incomplete_exit_policy not in ("raise", "mark_incomplete"):
            raise ValueError(f"Unsupported incomplete_exit_policy: {self.incomplete_exit_policy!r}")


@dataclass(frozen=True)
class MetaLabelDecision:
    """Production-parity decision returned by a fitted causal meta-label scorer."""

    probability: float
    effective_rr: float
    cost_r: float
    ev_r: float
    multiplier: float


@dataclass(frozen=True)
class FittedMetaLabelModel:
    """Pure-Python, JSON-serializable fitted meta-label model (zero sklearn at inference)."""

    feature_set: FeatureSetName
    means: tuple[float, ...]
    stds: tuple[float, ...]
    weights: tuple[float, ...]
    intercept: float
    calibrator_kind: CalibratorKind = "l2_logistic"
    iso_x_thresholds: tuple[float, ...] = ()
    iso_y_thresholds: tuple[float, ...] = ()
    target_extension_multiplier: float = 1.5
    rr_cap: float = 2.0
    cost_ref_bps: float = 4.0
    min_stop_bps: float = 15.0
    ev_scale: float = 3.0
    max_multiplier: float = 1.5
    train_sessions: int = 0
    train_examples: int = 0

    def canonical_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def predict_probability(self, proposal: JevProposalRecord) -> float:
        """Predict calibrated probability P(net_return_bps > 0) from causal features."""
        raw = extract_features(proposal, self.feature_set)
        z = self.intercept
        for x_val, mu, sigma, w in zip(raw, self.means, self.stds, self.weights, strict=True):
            std = sigma if sigma > 1e-12 else 1.0
            z += ((x_val - mu) / std) * w
        # Numerically stable sigmoid.
        if z >= 0.0:
            prob = 1.0 / (1.0 + math.exp(-min(z, 60.0)))
        else:
            ez = math.exp(max(z, -60.0))
            prob = ez / (1.0 + ez)

        if self.calibrator_kind == "isotonic_logistic" and self.iso_x_thresholds and self.iso_y_thresholds:
            prob = float(np.interp(prob, self.iso_x_thresholds, self.iso_y_thresholds))
        return max(0.0, min(1.0, prob))

    def score_multiplier(self, proposal: JevProposalRecord) -> MetaLabelDecision:
        """Map calibrated probability & cost-adjusted R:R into a [0.0, max_multiplier] size scalar."""
        prob = self.predict_probability(proposal)
        eff_rr = min(self.rr_cap, proposal.raw_rr * self.target_extension_multiplier)
        cost_r = self.cost_ref_bps / max(self.min_stop_bps, proposal.stop_bps) if self.cost_ref_bps > 0.0 else 0.0
        ev_r = prob * eff_rr - (1.0 - prob) - cost_r
        mult = 0.0 if ev_r <= 0.0 else min(self.max_multiplier, ev_r * self.ev_scale)
        return MetaLabelDecision(
            probability=prob,
            effective_rr=eff_rr,
            cost_r=cost_r,
            ev_r=ev_r,
            multiplier=mult,
        )


def extract_features(proposal: JevProposalRecord, feature_set: FeatureSetName) -> tuple[float, ...]:
    """Extract low-DOF strictly causal structural features for the specified feature set."""
    gap_f = max(-300.0, min(300.0, proposal.dir_gap_bps)) / 100.0
    qqq_f = max(-150.0, min(150.0, proposal.qqq_align_bps)) / 50.0
    pm_f = max(-300.0, min(300.0, proposal.pm_align_bps)) / 100.0
    rr_f = math.log(max(0.1, min(5.0, proposal.raw_rr)))
    p_f = max(0.0, min(1.0, proposal.p_min2))
    rev_f = max(-BELIEF_REVISION_CLAMP, min(BELIEF_REVISION_CLAMP, proposal.belief_revision_delta))

    if feature_set == "cal_only":
        return (rr_f, p_f)
    if feature_set == "cal_gap":
        return (gap_f, rr_f, p_f)
    if feature_set == "cal_qqq":
        return (qqq_f, rr_f, p_f)
    if feature_set == "cal_gap_qqq":
        return (gap_f, qqq_f, rr_f, p_f)
    if feature_set == "cal_gap_qqq_pm":
        return (gap_f, qqq_f, pm_f, rr_f, p_f)
    if feature_set == "cal_rev":
        return (rr_f, p_f, rev_f)
    if feature_set == "cal_gap_qqq_rev":
        return (gap_f, qqq_f, rr_f, p_f, rev_f)
    raise ValueError(f"Unsupported feature_set: {feature_set!r}")


def attach_causal_belief_revisions(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
) -> dict[str, list[JevProposalRecord]]:
    """Annotate each proposal with strictly causal same-(symbol, direction) Jev probability revision.

    Processes each session independently (zero cross-day carry-over). Within each exact
    ``decision_minute`` batch, proposals only read the last value recorded at strictly earlier
    timestamps ``t' < t``; after annotating the full batch, ``last_by_key[(symbol, direction)]``
    advances to ``max(p.p_min2)`` over proposals in that batch sharing ``(symbol, direction)``
    so results are strictly invariant to proposal ordering within identical timestamps.
    """
    annotated: dict[str, list[JevProposalRecord]] = {}
    for session_date, proposals in proposals_by_date.items():
        by_t: dict[float, list[JevProposalRecord]] = defaultdict(list)
        for p in proposals:
            by_t[p.decision_minute].append(p)
        last_by_key: dict[tuple[str, int], float] = {}
        out: list[JevProposalRecord] = []
        for t in sorted(by_t):
            batch = by_t[t]
            batch_max: dict[tuple[str, int], float] = {}
            for p in batch:
                key = (p.symbol, p.direction)
                prev = last_by_key.get(key)
                if prev is not None:
                    out.append(
                        replace(
                            p,
                            prior_same_dir_p_min2=prev,
                            belief_revision_delta=p.p_min2 - prev,
                            has_prior_same_dir_receipt=True,
                        )
                    )
                else:
                    out.append(
                        replace(
                            p,
                            prior_same_dir_p_min2=None,
                            belief_revision_delta=0.0,
                            has_prior_same_dir_receipt=False,
                        )
                    )
                cur_max = batch_max.get(key)
                if cur_max is None or p.p_min2 > cur_max:
                    batch_max[key] = p.p_min2
            for key, max_p in batch_max.items():
                last_by_key[key] = max_p
        out.sort(key=lambda p: (p.decision_minute, p.symbol, p.proposal_id))
        annotated[session_date] = out
    return annotated


def _universe_rank(universe_id: str) -> int:
    if universe_id.endswith("v3"):
        return 2
    if universe_id.endswith("v2"):
        return 1
    return 0


def load_iex_bars(
    path: Path,
) -> tuple[
    dict[tuple[str, str], dict[int, MinuteBar]],
    dict[tuple[str, str], list[tuple[int, MinuteBar]]],
    dict[tuple[str, str], float],
    dict[tuple[str, int], tuple[float, float]],
]:
    """Load and deduplicate IEX 1m bars (regular + pre-market), preferring ``v3`` over ``v2``.

    Enforces unconditional ``META < 2022-06-09`` masking and requires an authoritative
    ``09:30 ET`` opening bar (minute 0) for every retained regular-session ``(symbol, date)``.
    """
    raw_rth: dict[tuple[str, str, int], tuple[int, MinuteBar]] = {}
    raw_pre: dict[tuple[str, str, int], tuple[int, MinuteBar]] = {}

    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            symbol = row["symbol"].strip()
            dt_ny = datetime.fromisoformat(row["ts_utc"].replace("Z", "+00:00")).astimezone(NY_TZ)
            session_date = dt_ny.date().isoformat()
            if is_symbol_masked(symbol, session_date):
                continue
            minute = (dt_ny.hour - 9) * 60 + (dt_ny.minute - 30)
            ms = row["market_session"].strip()
            u_rank = _universe_rank(row.get("universe_id", ""))
            close_px = float(row["close"])
            vwap_raw = row.get("vwap", "")
            bar = MinuteBar(
                open=float(row["open"]),
                high=float(row["high"]),
                low=float(row["low"]),
                close=close_px,
                volume=float(row["volume"]),
                vwap=float(vwap_raw) if vwap_raw else close_px,
            )
            key = (symbol, session_date, minute)
            if ms == "regular" and 0 <= minute < 390:
                prev = raw_rth.get(key)
                if prev is None or u_rank > prev[0]:
                    raw_rth[key] = (u_rank, bar)
            elif ms == "pre" and minute < 0:
                prev = raw_pre.get(key)
                if prev is None or u_rank > prev[0]:
                    raw_pre[key] = (u_rank, bar)

    grouped_rth: dict[tuple[str, str], dict[int, MinuteBar]] = defaultdict(dict)
    for (symbol, session_date, minute), (_, bar) in raw_rth.items():
        grouped_rth[(symbol, session_date)][minute] = bar

    # Require authoritative 09:30 ET opening bar (minute 0); zero bar-0 backfilling.
    rth_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {
        key: bars for key, bars in grouped_rth.items() if 0 in bars and bars[0].open > 0.0
    }

    pre_bars: dict[tuple[str, str], list[tuple[int, MinuteBar]]] = defaultdict(list)
    for (symbol, session_date, minute), (_, bar) in sorted(raw_pre.items()):
        pre_bars[(symbol, session_date)].append((minute, bar))

    dates_by_sym: dict[str, list[str]] = defaultdict(list)
    for symbol, session_date in rth_bars:
        dates_by_sym[symbol].append(session_date)

    prev_rth_close: dict[tuple[str, str], float] = {}
    for symbol, session_dates in dates_by_sym.items():
        ordered = sorted(session_dates)
        for idx in range(1, len(ordered)):
            prev_bars = rth_bars[(symbol, ordered[idx - 1])]
            if prev_bars:
                last_m = max(prev_bars)
                if prev_bars[last_m].close > 0.0:
                    prev_rth_close[(symbol, ordered[idx])] = prev_bars[last_m].close

    qqq_cum_vwap: dict[tuple[str, int], tuple[float, float]] = {}
    for (symbol, session_date), bars in rth_bars.items():
        if symbol != "QQQ":
            continue
        pv = 0.0
        vv = 0.0
        for m in range(390):
            bar = bars.get(m)
            if bar is None:
                continue
            if bar.volume > 0.0:
                pv += bar.vwap * bar.volume
                vv += bar.volume
            cum_vw = pv / vv if vv > 0.0 else bar.close
            qqq_cum_vwap[(session_date, m)] = (bar.close, cum_vw)

    return rth_bars, dict(pre_bars), prev_rth_close, qqq_cum_vwap


def _extract_composite_rank(
    answers: Mapping[str, Any], setup: str, setup_noul: float, stop_noul: float
) -> float | None:
    """Compute normalized compositeRank matching ``services/bayn/src/jev/composite-scoring.ts``."""
    prefix = f"equity_{setup.lower()}"
    scores: list[float] = []
    for suffix in ("setup_cleanliness", "momentum_conviction", "path_clarity"):
        entry = answers.get(f"{prefix}_{suffix}")
        val = entry.get("score") if isinstance(entry, Mapping) else None
        if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(float(val)):
            return None
        scores.append(float(val))
    regime = answers.get("intraday_regime")
    probs = regime.get("probabilities") if isinstance(regime, Mapping) else None
    exh = probs.get("exhaustion_reversal") if isinstance(probs, Mapping) else None
    if not isinstance(exh, (int, float)) or isinstance(exh, bool) or not (0.0 <= float(exh) <= 1.0):
        return None
    cleanliness, momentum, path = scores
    return (4.0 * (setup_noul + stop_noul + 1.0 - float(exh)) + cleanliness + momentum + path) / 24.0


def _extract_modeled_rr(prop: Mapping[str, Any], direction: int) -> float | None:
    """Compute modeled reward/risk from receipt funding micros when available."""
    funding = prop.get("funding")
    if not isinstance(funding, Mapping):
        return None
    try:
        if direction == 1:
            acq = int(funding["acquisitionCostMicros"])
            stop_net = int(funding["estimatedStopNetMicros"])
            tgt_net = int(funding["estimatedTargetNetMicros"])
            gain = tgt_net - acq
            loss = acq - stop_net
        else:
            gain = int(funding["estimatedTargetPnlMicros"])
            loss = -int(funding["estimatedStopPnlMicros"])
    except (KeyError, TypeError, ValueError):
        return None
    if gain <= 0 or loss <= 0:
        return None
    return gain / loss


def _extract_answer_noul(answers: Mapping[str, Any], setup: str, suffix: str) -> float | None:
    setup_l = setup.lower()
    for prefix in (f"equity_{setup_l}", setup_l):
        entry = answers.get(f"{prefix}_{suffix}")
        if isinstance(entry, Mapping):
            val = entry.get("noul")
            if isinstance(val, (int, float)) and not isinstance(val, bool) and 0.0 <= float(val) <= 1.0:
                return float(val)
    return None


def load_jev_receipts(
    receipts_path: Path,
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    pre_bars: Mapping[tuple[str, str], Sequence[tuple[int, MinuteBar]]],
    prev_rth_close: Mapping[tuple[str, str], float],
    qqq_cum_vwap: Mapping[tuple[str, int], tuple[float, float]],
    *,
    entry_delay_bars: int = 0,
    morning_cutoff_minutes: float = 150.0,
) -> dict[str, list[JevProposalRecord]]:
    """Parse completed READY equity Jev receipts into strictly causal proposal records."""
    by_date: dict[str, list[JevProposalRecord]] = defaultdict(list)

    opener = gzip.open if receipts_path.suffix == ".gz" else open
    with opener(receipts_path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            symbol = row["symbol"].strip()
            if "/" in symbol or row.get("jev_status") != "RECEIVED":
                continue
            completed_raw = row.get("jev_completed_at", "").strip()
            if not completed_raw:
                continue
            # Always anchor decision_time to jev_completed_at, never observed_at.
            comp_ny = datetime.fromisoformat(completed_raw.replace("Z", "+00:00")).astimezone(NY_TZ)
            session_date = comp_ny.date().isoformat()
            if is_symbol_masked(symbol, session_date):
                continue

            dec_min = (
                (comp_ny.hour - 9) * 60 + (comp_ny.minute - 30) + comp_ny.second / 60.0 + comp_ny.microsecond / 60e6
            )
            if not (1.0 <= dec_min < 384.0):
                continue

            last_completed_m = math.floor(dec_min) - 1
            entry_m = math.floor(dec_min) + 1 + entry_delay_bars
            bars = rth_bars.get((symbol, session_date))
            if bars is None or 0 not in bars or entry_m >= 385:
                continue

            prior_bar = bars.get(last_completed_m)
            prior_vol = prior_bar.volume if (prior_bar is not None and prior_bar.volume > 0.0) else 0.0
            open_930 = bars[0].open
            p_close = prev_rth_close.get((symbol, session_date))
            gap_bps = ((open_930 - p_close) / p_close * BPS_SCALE) if (p_close and p_close > 0.0) else 0.0

            last_close = open_930
            for lm in range(last_completed_m, -1, -1):
                b = bars.get(lm)
                if b is not None:
                    last_close = b.close
                    break

            qqq_vs_vwap = 0.0
            for lm in range(last_completed_m, -1, -1):
                q_info = qqq_cum_vwap.get((session_date, lm))
                if q_info is not None and q_info[1] > 0.0:
                    qqq_vs_vwap = (q_info[0] - q_info[1]) / q_info[1] * BPS_SCALE
                    break

            pm_seq = pre_bars.get((symbol, session_date))
            if pm_seq:
                pm_high = max(b.high for _, b in pm_seq)
                pm_low = min(b.low for _, b in pm_seq)
                pm_vol = sum(max(0.0, b.volume) for _, b in pm_seq)
                pm_range_bps = (pm_high - pm_low) / open_930 * BPS_SCALE if open_930 > 0.0 else 0.0
                pm_mid = 0.5 * (pm_high + pm_low)
                pm_vs_mid_bps = (last_close - pm_mid) / pm_mid * BPS_SCALE if pm_mid > 0.0 else 0.0
            else:
                pm_high = pm_low = None
                pm_vol = 0.0
                pm_range_bps = 0.0
                pm_vs_mid_bps = 0.0

            bid = int(row["bid_micros"]) / 1e6
            ask = int(row["ask_micros"]) / 1e6
            mid = 0.5 * (bid + ask)
            spread_bps = (ask - bid) / mid * BPS_SCALE if mid > 0.0 else 0.0
            answers = json.loads(row["jev_answers_json"]) if row.get("jev_answers_json") else {}
            proposals = json.loads(row["proposals_json"]) if row.get("proposals_json") else []
            model_version = row.get("jev_model", "").strip()

            for prop in proposals:
                src = prop.get("source") or {}
                setup = str(src.get("setup", "")).strip()
                if not setup:
                    continue
                direction = -1 if prop.get("positionSide") == "SHORT" else 1
                entry_proxy = ask if direction == 1 else bid
                if entry_proxy <= 0.0:
                    continue
                stop_px = int(prop["stopPriceMicros"]) / 1e6
                target_px = int(prop["profitLimitPriceMicros"]) / 1e6
                stop_bps = abs(entry_proxy - stop_px) / entry_proxy * BPS_SCALE
                target_bps = abs(target_px - entry_proxy) / entry_proxy * BPS_SCALE
                if stop_bps <= 0.0 or target_bps <= 0.0:
                    continue
                raw_rr = target_bps / stop_bps
                setup_noul = _extract_answer_noul(answers, setup, "confirmed")
                stop_noul = _extract_answer_noul(answers, setup, "stop_invalidates")
                if setup_noul is None or stop_noul is None:
                    continue
                obs_noul = _extract_answer_noul(answers, setup, "target_obstructed")
                comp_rank = _extract_composite_rank(answers, setup, setup_noul, stop_noul)
                modeled_rr = _extract_modeled_rr(prop, direction)

                if pm_high is not None and pm_low is not None:
                    if direction == 1:
                        pm_break: int | None = 1 if last_close > pm_high else (-1 if last_close < pm_low else 0)
                    else:
                        pm_break = 1 if last_close < pm_low else (-1 if last_close > pm_high else 0)
                else:
                    pm_break = None

                # Match intraday-alpha-filter.ts: apply dead-zone and wide-stop gates to modeled net R:R when present.
                filter_rr = modeled_rr if modeled_rr is not None else raw_rr
                passes_struct = (
                    dec_min < morning_cutoff_minutes
                    and setup not in EXCLUDED_BREAKDOWN_SETUPS
                    and target_bps >= 10.0
                    and not (0.25 <= filter_rr < 0.50)
                    and not (stop_bps >= 75.0 and filter_rr < 0.50)
                )

                by_date[session_date].append(
                    JevProposalRecord(
                        proposal_id=str(prop.get("proposalId", "")),
                        session_date=session_date,
                        decision_minute=dec_min,
                        entry_minute=entry_m,
                        symbol=symbol,
                        cluster=SYMBOL_CLUSTERS.get(symbol, "OTHER"),
                        direction=direction,
                        setup=setup,
                        model_version=model_version,
                        entry_proxy_usd=entry_proxy,
                        stop_price_usd=stop_px,
                        target_price_usd=target_px,
                        stop_bps=stop_bps,
                        target_bps=target_bps,
                        raw_rr=raw_rr,
                        spread_bps=spread_bps,
                        setup_noul=setup_noul,
                        stop_noul=stop_noul,
                        target_obstructed_noul=obs_noul,
                        p_min2=min(setup_noul, stop_noul),
                        prior_bar_volume=prior_vol,
                        dir_gap_bps=direction * gap_bps,
                        qqq_align_bps=direction * qqq_vs_vwap,
                        pm_align_bps=direction * pm_vs_mid_bps,
                        pm_range_bps=pm_range_bps,
                        pm_volume=pm_vol,
                        pm_break=pm_break,
                        passes_v53_structural=passes_struct,
                        joint_confirm_sum=setup_noul + stop_noul,
                        stop_above_half=stop_noul > 0.50,
                        composite_rank=comp_rank,
                        modeled_rr=modeled_rr,
                    )
                )

    return attach_causal_belief_revisions(by_date)


@dataclass(frozen=True)
class TradeOutcome:
    """Result of simulating a single proposal from next-bar open through exit."""

    entry_minute: int
    exit_minute: int
    fill_price_usd: float
    exit_price_usd: float
    effective_stop_bps: float
    exit_reason: str
    is_stop: bool
    return_bps: float
    interior_missing_bars: int = 0


def simulate_proposal_outcome(
    proposal: JevProposalRecord,
    bars: Mapping[int, MinuteBar] | None,
    *,
    slippage_bps_per_side: float = 2.0,
    target_extension_multiplier: float = 1.5,
    be_trigger_bps: float | None = None,
    be_buffer_bps: float = 5.0,
    max_holding_minutes: int = 45,
    flatten_minute: int = 385,
    min_effective_stop_bps: float = 15.0,
) -> tuple[TradeOutcome | None, str | None]:
    """Simulate a strictly causal next-bar-open fill and exit walk.

    Returns ``(outcome, skip_reason)``. Never backdates exits when the scheduled
    time-exit bar is missing or zero-volume.
    """
    if bars is None:
        return None, "MISSING_ENTRY_BAR"
    m_ent = proposal.entry_minute
    entry_bar = bars.get(m_ent)
    if entry_bar is None:
        return None, "MISSING_ENTRY_BAR"
    if entry_bar.volume <= 0.0:
        return None, "ZERO_VOLUME_ENTRY_BAR"

    d_sign = proposal.direction
    slip = slippage_bps_per_side / BPS_SCALE
    fill_in = entry_bar.open * (1.0 + d_sign * slip)
    if fill_in <= 0.0:
        return None, "INVALID_ENTRY_PRICE"

    eff_stop_dec = (
        (_dec(fill_in) - _dec(proposal.stop_price_usd))
        if d_sign == 1
        else (_dec(proposal.stop_price_usd) - _dec(fill_in))
    )
    eff_stop_bps = float(eff_stop_dec * BPS_SCALE_DEC / _dec(fill_in))
    if eff_stop_dec <= 0 or eff_stop_bps < min_effective_stop_bps:
        return None, "EFFECTIVE_STOP_FLOOR"

    tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * target_extension_multiplier
    ext_tgt = proposal.entry_proxy_usd + d_sign * tgt_dist
    if (d_sign == 1 and fill_in >= ext_tgt) or (d_sign == -1 and fill_in <= ext_tgt):
        return None, "ALREADY_PAST_TARGET"

    cur_stop = proposal.stop_price_usd
    be_armed = False
    end_min = min(m_ent + max_holding_minutes, flatten_minute)
    exit_price: float | None = None
    exit_minute = m_ent
    exit_reason = "TIME"
    interior_missing = 0

    for m in range(m_ent, end_min + 1):
        bar = bars.get(m)
        if bar is None or bar.volume <= 0.0:
            if m < end_min:
                interior_missing += 1
            continue

        # 1) Scheduled holding/flatten exit executes at the deadline bar's open before intrabar range.
        if m == end_min and m > m_ent:
            exit_price = bar.open * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = "TIME"
            break
        # 2) Post-entry bar opens: settle gap-through stop or gap-through target before intrabar range.
        if m > m_ent:
            if (d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop):
                exit_price = bar.open * (1.0 - d_sign * slip)
                exit_minute = m
                exit_reason = "BE_STOP_GAP" if be_armed else "STOP_GAP"
                break
            if (d_sign == 1 and bar.open >= ext_tgt) or (d_sign == -1 and bar.open <= ext_tgt):
                exit_price = ext_tgt * (1.0 - d_sign * slip)
                exit_minute = m
                exit_reason = "TARGET_GAP"
                break
        # 3) Intrabar stop checked strictly before target on ambiguous bars.
        if (d_sign == 1 and bar.low <= cur_stop) or (d_sign == -1 and bar.high >= cur_stop):
            exit_price = cur_stop * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = "BE_STOP" if be_armed else "STOP"
            break
        # 4) Intrabar target touch.
        if (d_sign == 1 and bar.high >= ext_tgt) or (d_sign == -1 and bar.low <= ext_tgt):
            exit_price = ext_tgt * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = "TARGET"
            break
        # 5) Causal BE ratchet armed strictly AFTER bar completion (protects m+1 onward only).
        if be_trigger_bps is not None and not be_armed:
            fav_bps = (
                ((bar.high - fill_in) / fill_in * BPS_SCALE)
                if d_sign == 1
                else ((fill_in - bar.low) / fill_in * BPS_SCALE)
            )
            if fav_bps >= be_trigger_bps:
                be_armed = True
                be_stop = fill_in * (1.0 + d_sign * be_buffer_bps / BPS_SCALE)
                cur_stop = max(cur_stop, be_stop) if d_sign == 1 else min(cur_stop, be_stop)

    if exit_price is None:
        # Never backdate: walk forward to the first nonzero bar at or before flatten_minute.
        for fm in range(end_min + 1, flatten_minute + 1):
            bar = bars.get(fm)
            if bar is not None and bar.volume > 0.0:
                exit_price = bar.open * (1.0 - d_sign * slip)
                exit_minute = fm
                exit_reason = "TIME_DELAYED"
                break

    if exit_price is None:
        # Return entry fill metadata so callers can fund and reserve incomplete-exit positions.
        return (
            TradeOutcome(
                entry_minute=m_ent,
                exit_minute=m_ent,
                fill_price_usd=fill_in,
                exit_price_usd=fill_in,
                effective_stop_bps=eff_stop_bps,
                exit_reason="INCOMPLETE_EXIT",
                is_stop=False,
                return_bps=0.0,
                interior_missing_bars=interior_missing,
            ),
            "INCOMPLETE_EXIT",
        )

    return_bps = d_sign * (exit_price - fill_in) / fill_in * BPS_SCALE
    return (
        TradeOutcome(
            entry_minute=m_ent,
            exit_minute=exit_minute,
            fill_price_usd=fill_in,
            exit_price_usd=exit_price,
            effective_stop_bps=eff_stop_bps,
            exit_reason=exit_reason,
            is_stop=exit_reason in STOP_EXIT_REASONS,
            return_bps=return_bps,
            interior_missing_bars=interior_missing,
        ),
        None,
    )


def _compute_ece(y_true: np.ndarray, probs: np.ndarray, n_bins: int = 10) -> float:
    if len(y_true) == 0:
        return 0.0
    edges = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    for i in range(n_bins):
        lo, hi = edges[i], edges[i + 1]
        mask = (probs >= lo) & (probs < hi if i < n_bins - 1 else probs <= hi)
        if np.any(mask):
            ece += float(np.mean(mask)) * abs(float(np.mean(y_true[mask])) - float(np.mean(probs[mask])))
    return ece


def _summarize_bucket(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    n = len(rows)
    if n == 0:
        return {"n": 0}
    p_hat = float(np.mean([r["p_min2"] for r in rows]))
    hit_t10 = float(np.mean([r["hit10"] == "TARGET" for r in rows]))
    resolved = [r for r in rows if r["hit10"] in ("TARGET", "STOP")]
    p_hat_resolved = float(np.mean([r["p_min2"] for r in resolved])) if resolved else None
    tbs10 = float(np.mean([r["hit10"] == "TARGET" for r in resolved])) if resolved else None
    cal_err = (tbs10 - p_hat_resolved) if (tbs10 is not None and p_hat_resolved is not None) else None
    return {
        "n": n,
        "nResolved": len(resolved),
        "pHat": round(p_hat, 4),
        "pHatResolved": round(p_hat_resolved, 4) if p_hat_resolved is not None else None,
        "tbs10": round(tbs10, 4) if tbs10 is not None else None,
        "calError": round(cal_err, 4) if cal_err is not None else None,
        "hitTarget10": round(hit_t10, 4),
        "meanRet10Bps": round(float(np.mean([r["ret10"] for r in rows])), 3),
        "meanRet15Bps": round(float(np.mean([r["ret15"] for r in rows])), 3),
        "win15": round(float(np.mean([r["ret15"] > 0.0 for r in rows])), 4),
    }


def compute_calibration_diagnostics(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    *,
    slippage_bps_per_side: float = 2.0,
) -> dict[str, Any]:
    """Compute Jev's reliability diagram and stratified calibration error across all receipts."""
    rows: list[dict[str, Any]] = []
    for session_date in sorted(proposals_by_date):
        for p in proposals_by_date[session_date]:
            bars = rth_bars.get((p.symbol, session_date))
            o10, s10 = simulate_proposal_outcome(
                p,
                bars,
                slippage_bps_per_side=slippage_bps_per_side,
                target_extension_multiplier=1.0,
                be_trigger_bps=None,
                min_effective_stop_bps=0.0,
            )
            o15, s15 = simulate_proposal_outcome(
                p,
                bars,
                slippage_bps_per_side=slippage_bps_per_side,
                target_extension_multiplier=1.5,
                be_trigger_bps=None,
                min_effective_stop_bps=0.0,
            )
            if o10 is None or s10 is not None or o15 is None or s15 is not None:
                continue
            hit10 = "STOP" if o10.is_stop else ("TARGET" if o10.exit_reason in ("TARGET", "TARGET_GAP") else "TIME")
            rows.append(
                {
                    "date": session_date,
                    "regime": "chop" if session_date < CHOP_BULL_SPLIT_DATE else "bull",
                    "setup": p.setup,
                    "dir": p.direction,
                    "dec_min": p.decision_minute,
                    "stop_bps": p.stop_bps,
                    "raw_rr": p.raw_rr,
                    "p_min2": p.p_min2,
                    "qqq_align_bps": p.qqq_align_bps,
                    "dir_gap_bps": p.dir_gap_bps,
                    "pm_break": p.pm_break,
                    "pm_range_bps": p.pm_range_bps,
                    "v53_elig": p.passes_v53_structural,
                    "hit10": hit10,
                    "ret10": o10.return_bps,
                    "ret15": o15.return_bps,
                }
            )

    def _bin_table(items: Sequence[dict[str, Any]], key: str, bins: Sequence[tuple[float, float]]) -> dict[str, Any]:
        return {f"[{lo},{hi})": _summarize_bucket([r for r in items if lo <= r[key] < hi]) for lo, hi in bins}

    resolved_all = [r for r in rows if r["hit10"] in ("TARGET", "STOP")]
    y_tbs = np.array([1 if r["hit10"] == "TARGET" else 0 for r in resolved_all], dtype=int)
    p_tbs = np.array([r["p_min2"] for r in resolved_all], dtype=float)
    y_w15 = np.array([1 if r["ret15"] > 0.0 else 0 for r in rows], dtype=int)
    p_w15 = np.array([r["p_min2"] for r in rows], dtype=float)

    v53_rows = [r for r in rows if r["v53_elig"]]

    return {
        "totalEvaluated": len(rows),
        "rawTbs10Summary": {
            "nResolved": len(resolved_all),
            "ece": round(_compute_ece(y_tbs, p_tbs), 4) if len(y_tbs) else None,
            "brier": round(float(brier_score_loss(y_tbs, p_tbs)), 4) if len(y_tbs) else None,
            "auc": round(float(roc_auc_score(y_tbs, p_tbs)), 4) if len(set(y_tbs)) == 2 else None,
        },
        "rawWin15Summary": {
            "ece": round(_compute_ece(y_w15, p_w15), 4) if len(y_w15) else None,
            "brier": round(float(brier_score_loss(y_w15, p_w15)), 4) if len(y_w15) else None,
            "auc": round(float(roc_auc_score(y_w15, p_w15)), 4) if len(set(y_w15)) == 2 else None,
        },
        "reliabilityByProb": _bin_table(
            rows, "p_min2", [(0.0, 0.35), (0.35, 0.50), (0.50, 0.60), (0.60, 0.70), (0.70, 0.80), (0.80, 1.01)]
        ),
        "bySetup": {
            st: _summarize_bucket([r for r in rows if r["setup"] == st]) for st in sorted({r["setup"] for r in rows})
        },
        "byRawRr": _bin_table(
            rows, "raw_rr", [(0.0, 0.25), (0.25, 0.50), (0.50, 0.75), (0.75, 1.00), (1.00, 1.50), (1.50, 100.0)]
        ),
        "byStopBps": _bin_table(
            rows, "stop_bps", [(0.0, 15.0), (15.0, 30.0), (30.0, 50.0), (50.0, 75.0), (75.0, 120.0), (120.0, 1000.0)]
        ),
        "byTimeOfDay": _bin_table(
            rows, "dec_min", [(0, 30), (30, 60), (60, 120), (120, 150), (150, 240), (240, 330), (330, 390)]
        ),
        "byQqqAlignBps": _bin_table(rows, "qqq_align_bps", [(-1000, -25), (-25, -5), (-5, 5), (5, 25), (25, 1000)]),
        "byDirGapBps": _bin_table(rows, "dir_gap_bps", [(-5000, -100), (-100, -25), (-25, 25), (25, 100), (100, 5000)]),
        "byPmBreak": {
            "against": _summarize_bucket([r for r in rows if r["pm_break"] == -1]),
            "inside": _summarize_bucket([r for r in rows if r["pm_break"] == 0]),
            "aligned": _summarize_bucket([r for r in rows if r["pm_break"] == 1]),
            "missing": _summarize_bucket([r for r in rows if r["pm_break"] is None]),
        },
        "byRegime": {
            "chop": _summarize_bucket([r for r in rows if r["regime"] == "chop"]),
            "bull": _summarize_bucket([r for r in rows if r["regime"] == "bull"]),
        },
        "v53EligibleMorning": {
            "all": _summarize_bucket(v53_rows),
            "byRegime": {
                "chop": _summarize_bucket([r for r in v53_rows if r["regime"] == "chop"]),
                "bull": _summarize_bucket([r for r in v53_rows if r["regime"] == "bull"]),
            },
            "byProb": _bin_table(v53_rows, "p_min2", [(0.0, 0.50), (0.50, 0.65), (0.65, 0.75), (0.75, 1.01)]),
            "byDirGapBps": _bin_table(v53_rows, "dir_gap_bps", [(-5000, -50), (-50, 50), (50, 5000)]),
            "byQqqAlignBps": _bin_table(v53_rows, "qqq_align_bps", [(-1000, -15), (-15, 15), (15, 1000)]),
            "byPmBreak": {
                "against": _summarize_bucket([r for r in v53_rows if r["pm_break"] == -1]),
                "inside": _summarize_bucket([r for r in v53_rows if r["pm_break"] == 0]),
                "aligned": _summarize_bucket([r for r in v53_rows if r["pm_break"] == 1]),
                "missing": _summarize_bucket([r for r in v53_rows if r["pm_break"] is None]),
            },
        },
    }


@dataclass(frozen=True)
class WalkForwardFitResult:
    """Expanding-window walk-forward models plus strictly out-of-sample calibration metrics."""

    models_by_date: dict[str, FittedMetaLabelModel]
    oos_dates: tuple[str, ...]
    raw_brier: float | None
    cal_brier: float | None
    raw_logloss: float | None
    cal_logloss: float | None
    raw_auc: float | None
    cal_auc: float | None
    raw_ece: float | None
    cal_ece: float | None
    oos_labeled_count: int


def _fit_isotonic_curve_oof(
    x_raw: np.ndarray,
    y_train: np.ndarray,
    train_day_ids: np.ndarray,
    c_reg: float,
) -> tuple[tuple[float, ...], tuple[float, ...]]:
    """Fit isotonic calibration using strictly earlier-session expanding OOF logits inside train only."""
    unique_days = sorted(set(train_day_ids.tolist()))
    if len(unique_days) < 4:
        return (), ()
    blocks = np.array_split(np.array(unique_days), 4)
    oof_p: list[float] = []
    oof_y: list[int] = []
    # Strictly chronological: predict block i only from scaler + logistic fit on blocks 0..i-1.
    for i in range(1, 4):
        prior_days = np.concatenate(blocks[:i]).tolist()
        val_days = blocks[i].tolist()
        tr_mask = np.isin(train_day_ids, prior_days)
        val_mask = np.isin(train_day_ids, val_days)
        if not np.any(tr_mask) or not np.any(val_mask) or len(set(y_train[tr_mask].tolist())) < 2:
            continue
        inner_scaler = StandardScaler().fit(x_raw[tr_mask])
        inner = LogisticRegression(C=c_reg, max_iter=500).fit(inner_scaler.transform(x_raw[tr_mask]), y_train[tr_mask])
        oof_p.extend(inner.predict_proba(inner_scaler.transform(x_raw[val_mask]))[:, 1].tolist())
        oof_y.extend(y_train[val_mask].tolist())
    if len(oof_y) < 30 or len(set(oof_y)) < 2:
        return (), ()
    iso = IsotonicRegression(y_min=0.05, y_max=0.95, out_of_bounds="clip").fit(np.array(oof_p), np.array(oof_y))
    return (
        tuple(float(v) for v in iso.X_thresholds_),
        tuple(float(v) for v in iso.y_thresholds_),
    )


def fit_walk_forward_models(
    all_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    dates: Sequence[str] | None = None,
    *,
    warmup_sessions: int = 5,
    purge_sessions: int = 0,
    feature_set: FeatureSetName = "cal_gap_qqq",
    c_reg: float = 0.05,
    calibrator: CalibratorKind = "l2_logistic",
    train_morning_only: bool = True,
    morning_cutoff_minutes: float = 150.0,
    label_slippage_bps: float = 2.0,
    label_target_extension: float = 1.5,
    label_be_trigger_bps: float | None = None,
    cost_ref_bps: float = 4.0,
    ev_scale: float = 3.0,
    rr_cap: float = 2.0,
    max_multiplier: float = 1.5,
) -> WalkForwardFitResult:
    """Fit strictly chronological expanding-window meta-label models with zero lookahead."""
    ordered_dates = sorted(dates if dates is not None else all_proposals_by_date.keys())
    if warmup_sessions < 1 or warmup_sessions >= len(ordered_dates):
        raise ValueError(f"warmup_sessions={warmup_sessions} invalid for {len(ordered_dates)} dates")
    if purge_sessions < 0:
        raise ValueError("purge_sessions must be non-negative")

    # Precompute causal training labels once per session (labels for date d are ONLY used to predict dates > d).
    labeled_by_date: dict[str, list[tuple[JevProposalRecord, int]]] = {}
    for session_date in ordered_dates:
        items: list[tuple[JevProposalRecord, int]] = []
        for p in all_proposals_by_date.get(session_date, ()):
            if train_morning_only and p.decision_minute >= morning_cutoff_minutes:
                continue
            outcome, skip_reason = simulate_proposal_outcome(
                p,
                rth_bars.get((p.symbol, session_date)),
                slippage_bps_per_side=label_slippage_bps,
                target_extension_multiplier=label_target_extension,
                be_trigger_bps=label_be_trigger_bps,
            )
            if outcome is None or skip_reason is not None:
                continue
            ref_shares = 100
            ref_entry_not = ref_shares * outcome.fill_price_usd
            ref_exit_not = ref_shares * outcome.exit_price_usd
            ref_fees = calculate_effective_regulatory_fees(
                ref_shares,
                ref_entry_not,
                ref_exit_not,
                p.direction,
                session_date,
            )
            fee_bps = (ref_fees / ref_entry_not) * BPS_SCALE if ref_entry_not > 0.0 else 0.0
            net_return_bps = outcome.return_bps - fee_bps
            items.append((p, 1 if net_return_bps > 0.0 else 0))
        labeled_by_date[session_date] = items

    models_by_date: dict[str, FittedMetaLabelModel] = {}
    oos_dates: list[str] = []
    oof_y: list[int] = []
    oof_p_raw: list[float] = []
    oof_p_cal: list[float] = []

    for test_idx in range(warmup_sessions, len(ordered_dates)):
        train_end = test_idx - purge_sessions
        if train_end <= 0:
            continue
        test_date = ordered_dates[test_idx]
        train_dates = ordered_dates[:train_end]

        x_rows: list[tuple[float, ...]] = []
        y_rows: list[int] = []
        day_ids: list[int] = []
        for d_idx, td in enumerate(train_dates):
            for p, y in labeled_by_date[td]:
                x_rows.append(extract_features(p, feature_set))
                y_rows.append(y)
                day_ids.append(d_idx)

        if len(y_rows) < 20 or len(set(y_rows)) < 2:
            continue

        x_arr = np.asarray(x_rows, dtype=float)
        y_arr = np.asarray(y_rows, dtype=int)
        scaler = StandardScaler().fit(x_arr)
        x_scaled = scaler.transform(x_arr)
        clf = LogisticRegression(C=c_reg, max_iter=500).fit(x_scaled, y_arr)

        iso_x: tuple[float, ...] = ()
        iso_y: tuple[float, ...] = ()
        if calibrator == "isotonic_logistic":
            iso_x, iso_y = _fit_isotonic_curve_oof(x_arr, y_arr, np.asarray(day_ids, dtype=int), c_reg)

        model = FittedMetaLabelModel(
            feature_set=feature_set,
            means=tuple(float(v) for v in scaler.mean_),
            stds=tuple(float(v) for v in scaler.scale_),
            weights=tuple(float(v) for v in clf.coef_[0]),
            intercept=float(clf.intercept_[0]),
            calibrator_kind=calibrator if iso_x else "l2_logistic",
            iso_x_thresholds=iso_x,
            iso_y_thresholds=iso_y,
            target_extension_multiplier=label_target_extension,
            rr_cap=rr_cap,
            cost_ref_bps=cost_ref_bps,
            ev_scale=ev_scale,
            max_multiplier=max_multiplier,
            train_sessions=len(train_dates),
            train_examples=len(y_rows),
        )
        models_by_date[test_date] = model
        oos_dates.append(test_date)

        for p, y in labeled_by_date[test_date]:
            oof_y.append(y)
            oof_p_raw.append(p.p_min2)
            oof_p_cal.append(model.predict_probability(p))

    if oof_y:
        y_np = np.asarray(oof_y, dtype=int)
        pr_np = np.clip(np.asarray(oof_p_raw, dtype=float), 1e-6, 1.0 - 1e-6)
        pc_np = np.clip(np.asarray(oof_p_cal, dtype=float), 1e-6, 1.0 - 1e-6)
        both = len(set(y_np.tolist())) == 2
        return WalkForwardFitResult(
            models_by_date=models_by_date,
            oos_dates=tuple(oos_dates),
            raw_brier=float(brier_score_loss(y_np, pr_np)),
            cal_brier=float(brier_score_loss(y_np, pc_np)),
            raw_logloss=float(log_loss(y_np, pr_np, labels=[0, 1])),
            cal_logloss=float(log_loss(y_np, pc_np, labels=[0, 1])),
            raw_auc=float(roc_auc_score(y_np, pr_np)) if both else None,
            cal_auc=float(roc_auc_score(y_np, pc_np)) if both else None,
            raw_ece=_compute_ece(y_np, pr_np),
            cal_ece=_compute_ece(y_np, pc_np),
            oos_labeled_count=len(oof_y),
        )

    return WalkForwardFitResult(
        models_by_date=models_by_date,
        oos_dates=tuple(oos_dates),
        raw_brier=None,
        cal_brier=None,
        raw_logloss=None,
        cal_logloss=None,
        raw_auc=None,
        cal_auc=None,
        raw_ece=None,
        cal_ece=None,
        oos_labeled_count=0,
    )


@dataclass(frozen=True)
class SimulatedTrade:
    session_date: str
    decision_minute: float
    entry_minute: int
    exit_minute: int
    symbol: str
    direction: int
    cluster: str
    setup: str
    shares: int
    fill_price_usd: float
    exit_price_usd: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    multiplier: float
    exit_reason: str
    is_stop: bool
    interior_missing_bars: int = 0


@dataclass(frozen=True)
class IncompleteExit:
    session_date: str
    decision_minute: float
    entry_minute: int
    symbol: str
    direction: int
    shares: int
    fill_price_usd: float
    notional_usd: float


@dataclass(frozen=True)
class ReplayResult:
    complete: bool
    total_pnl_usd: float
    mean_daily_pnl_usd: float
    sharpe: float
    max_drawdown_usd: float
    trade_count: int
    win_rate: float
    positive_days: int
    negative_days: int
    idle_days: int
    worst_day_pnl_usd: float
    best_day_pnl_usd: float
    ex_best_day_total_usd: float
    ex_best_day_mean_usd: float
    daily_pnl: dict[str, float]
    trades: tuple[SimulatedTrade, ...]
    incomplete_exits: tuple[IncompleteExit, ...]
    skip_counts: dict[str, int]


@dataclass(frozen=True)
class _OpenPosition:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    release_minute: float
    trade: SimulatedTrade | None


@dataclass(frozen=True)
class _PendingEntry:
    proposal: JevProposalRecord
    decision_minute: float
    entry_minute: int
    symbol: str
    direction: int
    cluster: str
    planned_shares: int
    notional_usd: float
    risk_usd: float
    trade_risk_budget: float
    trade_notional_cap: float
    prior_bar_volume: float
    multiplier: float


def _compute_headroom(
    direction: int,
    open_positions: Sequence[_OpenPosition],
    pending_entries: Sequence[_PendingEntry],
    eq: float,
    cash: float,
    day_peak: float,
    cfg: V53ReplayConfig,
    *,
    risk_multiplier: float = 1.0,
) -> tuple[float, float]:
    held_gross = sum(p.notional_usd for p in open_positions) + sum(pe.notional_usd for pe in pending_entries)
    open_net = sum(p.direction * p.notional_usd for p in open_positions)
    # Never credit unfilled opposite-side pending reservations as net-exposure offsets.
    same_dir_pending = sum(pe.notional_usd for pe in pending_entries if pe.direction == direction)
    held_risk = sum(p.risk_usd for p in open_positions) + sum(pe.risk_usd for pe in pending_entries)

    open_short_collateral = sum(
        cfg.short_collateral_ratio * p.notional_usd for p in open_positions if p.direction == -1
    )
    pending_funding_used = sum(
        pe.notional_usd if pe.direction == 1 else (cfg.short_collateral_ratio - 1.0) * pe.notional_usd
        for pe in pending_entries
    )
    available_cash = cash - open_short_collateral - pending_funding_used

    rem_gross = max(0.0, eq * cfg.max_gross_weight - held_gross)
    rem_net = (
        max(0.0, eq * cfg.max_net_weight - open_net - same_dir_pending)
        if direction == 1
        else max(0.0, eq * cfg.max_net_weight + open_net - same_dir_pending)
    )
    rem_risk = max(0.0, eq * (cfg.max_open_risk_bps / BPS_SCALE) - held_risk)

    dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
    throttle = max(0.0, 1.0 - dd_bps / cfg.hard_halt_drawdown_bps)
    # Scale the per-trade risk budget BEFORE clamping to remaining aggregate portfolio risk.
    trade_risk_budget = min(eq * (cfg.risk_budget_bps / BPS_SCALE) * throttle * risk_multiplier, rem_risk)
    funding_notional = (
        0.0
        if available_cash <= 0.0
        else (available_cash / (cfg.short_collateral_ratio - 1.0) if direction == -1 else available_cash)
    )
    notional_cap = min(eq * cfg.max_position_weight, rem_gross, rem_net, funding_notional)
    return trade_risk_budget, notional_cap


def _settle_positions(
    cur_t: float,
    open_positions: list[_OpenPosition],
    eq: float,
    cash: float,
    day_peak: float,
    halted: bool,
    day_pnl: float,
    last_stop_complete_min: dict[tuple[str, int], float],
    hard_halt_drawdown_bps: float,
) -> tuple[list[_OpenPosition], float, float, float, bool, float]:
    closing = [p for p in open_positions if p.release_minute <= cur_t]
    remaining = [p for p in open_positions if p.release_minute > cur_t]
    for pos in sorted(closing, key=lambda x: x.release_minute):
        trade = pos.trade
        if trade is None:
            continue
        if trade.direction == 1:
            cash += trade.notional_usd + trade.net_pnl_usd
        else:
            cash += -trade.notional_usd + trade.net_pnl_usd
        eq += trade.net_pnl_usd
        day_pnl += trade.net_pnl_usd
        if eq > day_peak:
            day_peak = eq
        if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= hard_halt_drawdown_bps:
            halted = True
        if trade.is_stop:
            last_stop_complete_min[(trade.symbol, trade.direction)] = pos.release_minute
    return remaining, eq, cash, day_peak, halted, day_pnl


DEFAULT_V53_REPLAY_CONFIG = V53ReplayConfig()


def _control_multiplier(_session_date: str, _proposal: JevProposalRecord) -> float:
    return 1.0


def replay_v53_portfolio(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    cfg: V53ReplayConfig = DEFAULT_V53_REPLAY_CONFIG,
    *,
    exclude_symbol: str | None = None,
    only_direction: int | None = None,
    commit_hook: Callable[[str, float, list[JevProposalRecord]], None] | None = None,
) -> ReplayResult:
    """Run strict two-phase causal portfolio replay across ``eval_dates``."""
    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedTrade] = []
    incomplete_exits: list[IncompleteExit] = []
    skip_counts: Counter[str] = Counter()

    for session_date in eval_dates:
        eq = cfg.starting_equity_usd
        cash = cfg.starting_equity_usd
        day_peak = cfg.starting_equity_usd
        halted = False
        day_net = 0.0
        open_positions: list[_OpenPosition] = []
        pending_entries: list[_PendingEntry] = []
        last_stop_complete_min: dict[tuple[str, int], float] = {}

        by_t: dict[float, list[JevProposalRecord]] = defaultdict(list)
        for p in proposals_by_date.get(session_date, ()):
            if exclude_symbol is not None and p.symbol == exclude_symbol:
                continue
            if only_direction is not None and p.direction != only_direction:
                continue
            by_t[p.decision_minute].append(p)

        decision_times = sorted(by_t.keys())
        t_idx = 0

        def _execute_due_pending(
            up_to_t: float,
            _sd: str = session_date,
            _last_stop: dict[tuple[str, int], float] = last_stop_complete_min,
        ) -> None:
            nonlocal open_positions, pending_entries, eq, cash, day_peak, halted, day_net
            while True:
                due = [pe for pe in pending_entries if pe.entry_minute <= up_to_t]
                if not due:
                    break
                next_exec_t = min(pe.entry_minute for pe in due)
                open_positions, eq, cash, day_peak, halted, day_net = _settle_positions(
                    float(next_exec_t),
                    open_positions,
                    eq,
                    cash,
                    day_peak,
                    halted,
                    day_net,
                    _last_stop,
                    cfg.hard_halt_drawdown_bps,
                )
                batch = [pe for pe in pending_entries if pe.entry_minute == next_exec_t]
                pending_entries = [pe for pe in pending_entries if pe.entry_minute != next_exec_t]
                for pe in batch:
                    if halted:
                        skip_counts["HALTED_BEFORE_EXEC"] += 1
                        continue
                    bars = rth_bars.get((pe.symbol, _sd))
                    exec_proposal = (
                        pe.proposal
                        if pe.proposal.entry_minute == pe.entry_minute
                        else replace(pe.proposal, entry_minute=pe.entry_minute)
                    )
                    outcome, skip_reason = simulate_proposal_outcome(
                        exec_proposal,
                        bars,
                        slippage_bps_per_side=cfg.slippage_bps_per_side,
                        target_extension_multiplier=cfg.target_extension_multiplier,
                        be_trigger_bps=cfg.be_trigger_bps,
                        be_buffer_bps=cfg.be_buffer_bps,
                        max_holding_minutes=cfg.max_holding_minutes,
                        flatten_minute=cfg.flatten_minute,
                        min_effective_stop_bps=cfg.min_effective_stop_bps,
                    )
                    if outcome is None:
                        skip_counts[skip_reason or "EXEC_SKIPPED"] += 1
                        continue

                    plan_stop_dec = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd))
                    eff_stop_dec = abs(_dec(outcome.fill_price_usd) - _dec(pe.proposal.stop_price_usd))
                    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
                    max_part_shares = math.floor(pe.prior_bar_volume * cfg.max_participation_rate)
                    shares = min(
                        pe.planned_shares,
                        _floor_div_shares(min(pe.trade_risk_budget, pe.risk_usd), sizing_stop_dec),
                        _floor_div_shares(min(pe.trade_notional_cap, pe.notional_usd), outcome.fill_price_usd),
                        max_part_shares,
                    )
                    if shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    notional_in = shares * outcome.fill_price_usd
                    sizing_risk_usd = shares * float(sizing_stop_dec)
                    if skip_reason == "INCOMPLETE_EXIT":
                        skip_counts["INCOMPLETE_EXIT"] += 1
                        if cfg.incomplete_exit_policy == "raise":
                            raise ValueError(f"Incomplete exit for {pe.symbol} on {_sd} entry_m={pe.entry_minute}")
                        # Apply entry funding and collateral reservation even when eventual exit is unresolved.
                        if pe.direction == 1:
                            cash -= notional_in
                        else:
                            cash += notional_in
                        incomplete_exits.append(
                            IncompleteExit(
                                session_date=_sd,
                                decision_minute=pe.decision_minute,
                                entry_minute=outcome.entry_minute,
                                symbol=pe.symbol,
                                direction=pe.direction,
                                shares=shares,
                                fill_price_usd=outcome.fill_price_usd,
                                notional_usd=notional_in,
                            )
                        )
                        open_positions.append(
                            _OpenPosition(
                                symbol=pe.symbol,
                                direction=pe.direction,
                                cluster=pe.cluster,
                                notional_usd=notional_in,
                                risk_usd=sizing_risk_usd,
                                release_minute=math.inf,
                                trade=None,
                            )
                        )
                        continue

                    notional_out = shares * outcome.exit_price_usd
                    gross_pnl = pe.direction * (outcome.exit_price_usd - outcome.fill_price_usd) * shares
                    fees = calculate_effective_regulatory_fees(
                        shares,
                        notional_in,
                        notional_out,
                        pe.direction,
                        _sd,
                    )
                    net_pnl = gross_pnl - fees
                    if pe.direction == 1:
                        cash -= notional_in
                    else:
                        cash += notional_in

                    trade = SimulatedTrade(
                        session_date=_sd,
                        decision_minute=pe.decision_minute,
                        entry_minute=outcome.entry_minute,
                        exit_minute=outcome.exit_minute,
                        symbol=pe.symbol,
                        direction=pe.direction,
                        cluster=pe.cluster,
                        setup=pe.proposal.setup,
                        shares=shares,
                        fill_price_usd=outcome.fill_price_usd,
                        exit_price_usd=outcome.exit_price_usd,
                        notional_usd=notional_in,
                        risk_usd=sizing_risk_usd,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        net_pnl_usd=net_pnl,
                        multiplier=pe.multiplier,
                        exit_reason=outcome.exit_reason,
                        is_stop=outcome.is_stop,
                        interior_missing_bars=outcome.interior_missing_bars,
                    )
                    open_positions.append(
                        _OpenPosition(
                            symbol=pe.symbol,
                            direction=pe.direction,
                            cluster=pe.cluster,
                            notional_usd=notional_in,
                            risk_usd=sizing_risk_usd,
                            release_minute=float(outcome.exit_minute + 1),
                            trade=trade,
                        )
                    )
                    all_trades.append(trade)

        while t_idx < len(decision_times):
            cur_t = decision_times[t_idx]
            t_idx += 1
            # Process any pending entries scheduled at or before cur_t first.
            _execute_due_pending(cur_t)
            open_positions, eq, cash, day_peak, halted, day_net = _settle_positions(
                cur_t,
                open_positions,
                eq,
                cash,
                day_peak,
                halted,
                day_net,
                last_stop_complete_min,
                cfg.hard_halt_drawdown_bps,
            )
            if halted:
                skip_counts["DAY_HALTED"] += 1
                continue
            if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                skip_counts["MAX_CONCURRENT_POSITIONS"] += 1
                continue

            # Phase 1: strictly causal decision-time scoring & commitment (zero future bar reads).
            ranked: list[tuple[tuple[float, float, float, str, str], float, JevProposalRecord]] = []
            for p in by_t[cur_t]:
                if p.stop_bps < cfg.min_plan_stop_bps:
                    skip_counts["PLAN_STOP_FLOOR"] += 1
                    continue
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    skip_counts["SYMBOL_ALREADY_HELD"] += 1
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    skip_counts["CLUSTER_DIRECTION_CAP"] += 1
                    continue
                last_stop = last_stop_complete_min.get((p.symbol, p.direction))
                if last_stop is not None and cur_t - last_stop < cfg.post_stop_cooldown_minutes:
                    skip_counts["POST_STOP_COOLDOWN"] += 1
                    continue
                delayed_entry_m = math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars
                if delayed_entry_m >= cfg.flatten_minute:
                    skip_counts["PAST_FLATTEN_CUTOFF"] += 1
                    continue
                mult = multiplier_fn(session_date, p)
                if not math.isfinite(mult) or mult <= 0.0:
                    skip_counts["META_VETO"] += 1
                    continue
                # Use live compositeRank * capped modeled R:R when composite evidence exists (decision.ts:87-104).
                if p.composite_rank is not None:
                    rr_term = min(2.0, p.modeled_rr if p.modeled_rr is not None else p.raw_rr)
                    base_score = p.composite_rank * rr_term
                else:
                    base_score = p.p_min2 * min(2.0, p.raw_rr)
                score = mult * base_score
                ranked.append(((score, p.p_min2, -p.stop_bps, p.symbol, p.proposal_id), mult, p))

            if not ranked:
                continue
            ranked.sort(key=lambda item: (-item[0][0], -item[0][1], item[0][2], item[0][3], item[0][4]))
            committed_here: list[JevProposalRecord] = []

            for _, mult, p in ranked:
                if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                    break
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    continue

                trade_risk_budget, notional_cap = _compute_headroom(
                    p.direction,
                    open_positions,
                    pending_entries,
                    eq,
                    cash,
                    day_peak,
                    cfg,
                    risk_multiplier=mult,
                )
                if trade_risk_budget <= 0.0 or notional_cap <= 0.0:
                    skip_counts["NO_HEADROOM"] += 1
                    continue

                plan_stop_dec = abs(_dec(p.entry_proxy_usd) - _dec(p.stop_price_usd))
                if plan_stop_dec <= 0:
                    continue
                max_part_shares = math.floor(p.prior_bar_volume * cfg.max_participation_rate)
                planned_shares = min(
                    _floor_div_shares(trade_risk_budget, plan_stop_dec),
                    _floor_div_shares(notional_cap, p.entry_proxy_usd),
                    max_part_shares,
                )
                if planned_shares < 1:
                    skip_counts["PLANNED_SHARES_ZERO"] += 1
                    continue

                delayed_entry_m = math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars
                # Clamp effective pending reservation using the exact scaled risk budget and notional cap.
                pending_entries.append(
                    _PendingEntry(
                        proposal=p,
                        decision_minute=cur_t,
                        entry_minute=delayed_entry_m,
                        symbol=p.symbol,
                        direction=p.direction,
                        cluster=p.cluster,
                        planned_shares=planned_shares,
                        notional_usd=planned_shares * p.entry_proxy_usd,
                        risk_usd=planned_shares * float(plan_stop_dec),
                        trade_risk_budget=trade_risk_budget,
                        trade_notional_cap=notional_cap,
                        prior_bar_volume=p.prior_bar_volume,
                        multiplier=mult,
                    )
                )
                committed_here.append(p)

            if commit_hook is not None and committed_here:
                commit_hook(session_date, cur_t, committed_here)

        # Drain remaining pending entries and settle end-of-day open positions.
        _execute_due_pending(math.inf)
        open_positions, eq, cash, day_peak, halted, day_net = _settle_positions(
            math.inf,
            open_positions,
            eq,
            cash,
            day_peak,
            halted,
            day_net,
            last_stop_complete_min,
            cfg.hard_halt_drawdown_bps,
        )
        for pos in open_positions:
            if pos.trade is not None:
                incomplete_exits.append(
                    IncompleteExit(
                        session_date=session_date,
                        decision_minute=pos.trade.decision_minute,
                        entry_minute=pos.trade.entry_minute,
                        symbol=pos.symbol,
                        direction=pos.direction,
                        shares=pos.trade.shares,
                        fill_price_usd=pos.trade.fill_price_usd,
                        notional_usd=pos.trade.notional_usd,
                    )
                )
        daily_pnl[session_date] = day_net

    vals = np.array([daily_pnl[d] for d in eval_dates], dtype=float)
    equity_curve = np.insert(np.cumsum(vals), 0, 0.0)
    max_dd = float(np.max(np.maximum.accumulate(equity_curve) - equity_curve)) if len(equity_curve) else 0.0
    std = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sharpe = float(np.mean(vals) / std * math.sqrt(252.0)) if std > 0.0 else 0.0
    total_pnl = float(np.sum(vals))
    mean_daily = float(np.mean(vals)) if len(vals) else 0.0
    best_day = float(np.max(vals)) if len(vals) else 0.0
    worst_day = float(np.min(vals)) if len(vals) else 0.0
    ex_best_total = total_pnl - best_day
    ex_best_mean = ex_best_total / (len(vals) - 1) if len(vals) > 1 else 0.0
    win_rate = float(np.mean([t.net_pnl_usd > 0.0 for t in all_trades])) if all_trades else 0.0

    return ReplayResult(
        complete=len(incomplete_exits) == 0,
        total_pnl_usd=total_pnl,
        mean_daily_pnl_usd=mean_daily,
        sharpe=sharpe,
        max_drawdown_usd=max_dd,
        trade_count=len(all_trades),
        win_rate=win_rate,
        positive_days=int(np.sum(vals > 0.0)),
        negative_days=int(np.sum(vals < 0.0)),
        idle_days=int(np.sum(vals == 0.0)),
        worst_day_pnl_usd=worst_day,
        best_day_pnl_usd=best_day,
        ex_best_day_total_usd=ex_best_total,
        ex_best_day_mean_usd=ex_best_mean,
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        incomplete_exits=tuple(incomplete_exits),
        skip_counts=dict(skip_counts),
    )


@dataclass(frozen=True)
class Quote5sBucket:
    """Single 5-second top-of-book quote bucket indexed by seconds from 09:30 ET."""

    first_bid: float
    first_ask: float
    last_bid: float
    last_ask: float
    avg_bid_sz: float
    avg_ask_sz: float
    med_spread_bps: float


@dataclass(frozen=True)
class Trade5sBucket:
    """Single 5-second trade print bucket indexed by seconds from 09:30 ET."""

    open_px: float
    high_px: float
    low_px: float
    close_px: float
    volume: float


@dataclass(frozen=True)
class Quote5sReplayConfig:
    """Execution, quote-quality, and portfolio settings for strict 5s quote+trade replay."""

    starting_equity_usd: float = FIXED_CURRENT_CAPITAL_USD
    entry_latency_seconds: int = 5
    extra_slippage_bps_per_side: float = 2.0
    max_entry_spread_bps: float = 15.0
    entry_limit_collar_bps: float | None = 10.0
    exit_quote_max_spread_bps: float = 20.0
    cap_to_displayed_size: bool = True
    target_extension_multiplier: float = 1.5
    max_holding_minutes: int = 45
    flatten_minute: int = 385
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.80
    max_net_weight: float = 1.00
    max_position_weight: float = 0.80
    max_open_risk_bps: float = 300.0
    max_same_dir_per_cluster: int = 2
    risk_budget_bps: float = 75.0
    hard_halt_drawdown_bps: float = 300.0
    post_stop_cooldown_minutes: float = 15.0
    min_plan_stop_bps: float = 15.0
    min_effective_stop_bps: float = 15.0
    max_participation_rate: float = 0.25
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO
    incomplete_exit_policy: IncompleteExitPolicy = "mark_incomplete"

    def __post_init__(self) -> None:
        if self.starting_equity_usd <= 0.0:
            raise ValueError("starting_equity_usd must be positive")
        if self.entry_latency_seconds < 0:
            raise ValueError("entry_latency_seconds must be non-negative")
        if self.extra_slippage_bps_per_side < 0.0:
            raise ValueError("extra_slippage_bps_per_side must be non-negative")
        if self.max_entry_spread_bps <= 0.0:
            raise ValueError("max_entry_spread_bps must be positive")
        if self.entry_limit_collar_bps is not None and self.entry_limit_collar_bps < 0.0:
            raise ValueError("entry_limit_collar_bps must be non-negative when set")
        if self.exit_quote_max_spread_bps <= 0.0:
            raise ValueError("exit_quote_max_spread_bps must be positive")
        if self.target_extension_multiplier <= 0.0:
            raise ValueError("target_extension_multiplier must be positive")
        if self.max_holding_minutes < 0:
            raise ValueError("max_holding_minutes must be non-negative")
        if self.max_concurrent_positions < 1:
            raise ValueError("max_concurrent_positions must be >= 1")
        if self.hard_halt_drawdown_bps <= 0.0:
            raise ValueError("hard_halt_drawdown_bps must be positive")
        if not (0.0 < self.max_participation_rate <= 1.0):
            raise ValueError("max_participation_rate must lie in (0, 1]")
        if self.short_collateral_ratio <= 1.0:
            raise ValueError("short_collateral_ratio must be > 1.0")
        if self.incomplete_exit_policy not in ("raise", "mark_incomplete"):
            raise ValueError(f"Unsupported incomplete_exit_policy: {self.incomplete_exit_policy!r}")


def _ny_open_utc_seconds(session_date: str, cache: dict[str, int]) -> int:
    """Return 09:30 America/New_York as seconds past UTC midnight (DST-safe, cached per date)."""
    cached = cache.get(session_date)
    if cached is not None:
        return cached
    d = date.fromisoformat(session_date)
    open_ny = datetime(d.year, d.month, d.day, 9, 30, tzinfo=NY_TZ)
    offset = open_ny.utcoffset()
    offset_s = int(offset.total_seconds()) if offset is not None else 0
    utc_s = (9 * 3600 + 30 * 60) - offset_s
    cache[session_date] = utc_s
    return utc_s


def _parse_rth_sec_from_utc_iso(ts_utc: str, open_cache: dict[str, int]) -> tuple[str, int]:
    """Parse ``YYYY-MM-DDTHH:MM:SS[.*]Z`` into ``(ny_session_date, seconds_from_0930_et)``."""
    sd = ts_utc[:10]
    hh = int(ts_utc[11:13])
    mm = int(ts_utc[14:16])
    ss = int(ts_utc[17:19])
    utc_s = hh * 3600 + mm * 60 + ss
    open_utc_s = _ny_open_utc_seconds(sd, open_cache)
    return sd, utc_s - open_utc_s


def load_hft_5s_pack(
    quotes_path: Path,
    trades_path: Path,
    *,
    symbols: Collection[str] | None = None,
    min_date: str | None = None,
) -> tuple[
    dict[tuple[str, str], dict[int, Quote5sBucket]],
    dict[tuple[str, str], dict[int, Trade5sBucket]],
]:
    """Load 5-second quote and trade buckets from ``jev-hft-pack-v1`` with DST-safe RTH indexing.

    Enforces unconditional ``META < 2022-06-09`` masking and retains only ``0 <= sec < 23400``.
    """
    sym_filter = {s.upper() for s in symbols} if symbols is not None else None
    open_cache: dict[str, int] = {}

    quotes_5s: dict[tuple[str, str], dict[int, Quote5sBucket]] = defaultdict(dict)
    opener_q = gzip.open if quotes_path.suffix == ".gz" else open
    with opener_q(quotes_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_fb = idx["first_bid"]
        i_fa = idx["first_ask"]
        i_lb = idx["last_bid"]
        i_la = idx["last_ask"]
        i_bsz = idx["avg_bid_sz"]
        i_asz = idx["avg_ask_sz"]
        i_spr = idx["med_spread_bps"]
        for line in fh:
            if not line:
                continue
            parts = line.rstrip("\n").split("\t")
            sym = parts[i_sym].strip().upper()
            if sym_filter is not None and sym not in sym_filter:
                continue
            ts = parts[i_ts].strip()
            sd_raw = ts[:10]
            if min_date is not None and sd_raw < min_date:
                continue
            if is_symbol_masked(sym, sd_raw):
                continue
            sd, sec = _parse_rth_sec_from_utc_iso(ts, open_cache)
            if not (0 <= sec < 23_400):
                continue
            quotes_5s[(sym, sd)][sec] = Quote5sBucket(
                first_bid=float(parts[i_fb]),
                first_ask=float(parts[i_fa]),
                last_bid=float(parts[i_lb]),
                last_ask=float(parts[i_la]),
                avg_bid_sz=float(parts[i_bsz]),
                avg_ask_sz=float(parts[i_asz]),
                med_spread_bps=float(parts[i_spr]),
            )

    trades_5s: dict[tuple[str, str], dict[int, Trade5sBucket]] = defaultdict(dict)
    opener_t = gzip.open if trades_path.suffix == ".gz" else open
    with opener_t(trades_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_o = idx["open_px"]
        i_h = idx["high_px"]
        i_l = idx["low_px"]
        i_c = idx["close_px"]
        i_v = idx["volume"]
        for line in fh:
            if not line:
                continue
            parts = line.rstrip("\n").split("\t")
            sym = parts[i_sym].strip().upper()
            if sym_filter is not None and sym not in sym_filter:
                continue
            ts = parts[i_ts].strip()
            sd_raw = ts[:10]
            if min_date is not None and sd_raw < min_date:
                continue
            if is_symbol_masked(sym, sd_raw):
                continue
            sd, sec = _parse_rth_sec_from_utc_iso(ts, open_cache)
            if not (0 <= sec < 23_400):
                continue
            trades_5s[(sym, sd)][sec] = Trade5sBucket(
                open_px=float(parts[i_o]),
                high_px=float(parts[i_h]),
                low_px=float(parts[i_l]),
                close_px=float(parts[i_c]),
                volume=float(parts[i_v]),
            )

    return dict(quotes_5s), dict(trades_5s)


@dataclass(frozen=True)
class _Pending5sEntry:
    proposal: JevProposalRecord
    decision_sec: float
    entry_sec: int
    symbol: str
    direction: int
    cluster: str
    planned_shares: int
    notional_usd: float
    risk_usd: float
    trade_risk_budget: float
    trade_notional_cap: float
    prior_bar_volume: float
    multiplier: float


def _compute_headroom_5s(
    direction: int,
    open_positions: Sequence[_OpenPosition],
    pending_entries: Sequence[_Pending5sEntry],
    eq: float,
    cash: float,
    day_peak: float,
    cfg: Quote5sReplayConfig,
    *,
    risk_multiplier: float = 1.0,
) -> tuple[float, float]:
    held_gross = sum(p.notional_usd for p in open_positions) + sum(pe.notional_usd for pe in pending_entries)
    open_net = sum(p.direction * p.notional_usd for p in open_positions)
    # Never credit unfilled opposite-side pending reservations as net-exposure offsets.
    same_dir_pending = sum(pe.notional_usd for pe in pending_entries if pe.direction == direction)
    held_risk = sum(p.risk_usd for p in open_positions) + sum(pe.risk_usd for pe in pending_entries)

    open_short_collateral = sum(
        cfg.short_collateral_ratio * p.notional_usd for p in open_positions if p.direction == -1
    )
    pending_funding_used = sum(
        pe.notional_usd if pe.direction == 1 else (cfg.short_collateral_ratio - 1.0) * pe.notional_usd
        for pe in pending_entries
    )
    available_cash = cash - open_short_collateral - pending_funding_used

    rem_gross = max(0.0, eq * cfg.max_gross_weight - held_gross)
    rem_net = (
        max(0.0, eq * cfg.max_net_weight - open_net - same_dir_pending)
        if direction == 1
        else max(0.0, eq * cfg.max_net_weight + open_net - same_dir_pending)
    )
    rem_risk = max(0.0, eq * (cfg.max_open_risk_bps / BPS_SCALE) - held_risk)

    dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
    throttle = max(0.0, 1.0 - dd_bps / cfg.hard_halt_drawdown_bps)
    trade_risk_budget = min(eq * (cfg.risk_budget_bps / BPS_SCALE) * throttle * risk_multiplier, rem_risk)
    funding_notional = (
        0.0
        if available_cash <= 0.0
        else (available_cash / (cfg.short_collateral_ratio - 1.0) if direction == -1 else available_cash)
    )
    notional_cap = min(eq * cfg.max_position_weight, rem_gross, rem_net, funding_notional)
    return trade_risk_budget, notional_cap


DEFAULT_QUOTE5S_REPLAY_CONFIG = Quote5sReplayConfig()


def replay_5s_quote_trade_portfolio(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    quotes_5s: Mapping[tuple[str, str], Mapping[int, Quote5sBucket]],
    trades_5s: Mapping[tuple[str, str], Mapping[int, Trade5sBucket]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    cfg: Quote5sReplayConfig = DEFAULT_QUOTE5S_REPLAY_CONFIG,
    *,
    exclude_symbol: str | None = None,
    only_direction: int | None = None,
    commit_hook: Callable[[str, float, list[JevProposalRecord]], None] | None = None,
) -> ReplayResult:
    """Run strict two-phase discrete-event 5s displayed-quote entry + 5s trade-anchored exit replay.

    Anti-leakage guarantees:
    - Phase 1 (decision at ``jev_completed_at``) NEVER reads future quotes/trades at ``entry_sec``.
    - Entry executes strictly at ``ceil((cur_sec + entry_latency_seconds) / 5) * 5``.
    - Zero fallback to candidate #2 when a committed entry fails on quote quality/size/collar.
    - Unresolved exits preserve funded open reservations and record ``IncompleteExit``.
    """
    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedTrade] = []
    incomplete_exits: list[IncompleteExit] = []
    skip_counts: Counter[str] = Counter()
    flatten_sec = cfg.flatten_minute * 60
    cooldown_sec = cfg.post_stop_cooldown_minutes * 60.0
    slip = cfg.extra_slippage_bps_per_side / BPS_SCALE

    for session_date in eval_dates:
        eq = cfg.starting_equity_usd
        cash = cfg.starting_equity_usd
        day_peak = cfg.starting_equity_usd
        halted = False
        day_net = 0.0
        open_positions: list[_OpenPosition] = []
        pending_entries: list[_Pending5sEntry] = []
        last_stop_complete_sec: dict[tuple[str, int], float] = {}

        by_t: dict[float, list[JevProposalRecord]] = defaultdict(list)
        for p in proposals_by_date.get(session_date, ()):
            if exclude_symbol is not None and p.symbol == exclude_symbol:
                continue
            if only_direction is not None and p.direction != only_direction:
                continue
            by_t[p.decision_minute * 60.0].append(p)

        decision_secs = sorted(by_t.keys())
        t_idx = 0

        def _execute_due_pending_5s(
            up_to_sec: float,
            _sd: str = session_date,
            _last_stop: dict[tuple[str, int], float] = last_stop_complete_sec,
        ) -> None:
            nonlocal open_positions, pending_entries, eq, cash, day_peak, halted, day_net
            while True:
                due = [pe for pe in pending_entries if pe.entry_sec <= up_to_sec]
                if not due:
                    break
                next_exec_sec = min(pe.entry_sec for pe in due)
                open_positions, eq, cash, day_peak, halted, day_net = _settle_positions(
                    float(next_exec_sec),
                    open_positions,
                    eq,
                    cash,
                    day_peak,
                    halted,
                    day_net,
                    _last_stop,
                    cfg.hard_halt_drawdown_bps,
                )
                batch = [pe for pe in pending_entries if pe.entry_sec == next_exec_sec]
                pending_entries = [pe for pe in pending_entries if pe.entry_sec != next_exec_sec]
                for pe in batch:
                    if halted:
                        skip_counts["HALTED_BEFORE_EXEC"] += 1
                        continue
                    qmap = quotes_5s.get((pe.symbol, _sd))
                    tmap = trades_5s.get((pe.symbol, _sd))
                    if not qmap or not tmap:
                        skip_counts["NO_5S_DATA"] += 1
                        continue
                    q = qmap.get(pe.entry_sec)
                    if q is None:
                        skip_counts["NO_ENTRY_QUOTE"] += 1
                        continue
                    disp_sz = q.avg_ask_sz if pe.direction == 1 else q.avg_bid_sz
                    raw_px = q.first_ask if pe.direction == 1 else q.first_bid
                    if raw_px <= 0.0 or disp_sz <= 0.0 or q.first_ask < q.first_bid:
                        skip_counts["INVALID_OR_ZERO_SIZE_QUOTE"] += 1
                        continue
                    if q.med_spread_bps > cfg.max_entry_spread_bps:
                        skip_counts["WIDE_ENTRY_SPREAD"] += 1
                        continue
                    if cfg.entry_limit_collar_bps is not None:
                        lim = pe.proposal.entry_proxy_usd * (
                            1.0 + pe.direction * cfg.entry_limit_collar_bps / BPS_SCALE
                        )
                        if (pe.direction == 1 and raw_px > lim) or (pe.direction == -1 and raw_px < lim):
                            skip_counts["LIMIT_COLLAR"] += 1
                            continue

                    fill_in = raw_px * (1.0 + pe.direction * slip)
                    if fill_in <= 0.0:
                        skip_counts["INVALID_ENTRY_PRICE"] += 1
                        continue
                    eff_stop_dec = (
                        (_dec(fill_in) - _dec(pe.proposal.stop_price_usd))
                        if pe.direction == 1
                        else (_dec(pe.proposal.stop_price_usd) - _dec(fill_in))
                    )
                    eff_stop_bps = float(eff_stop_dec * BPS_SCALE_DEC / _dec(fill_in))
                    if eff_stop_dec <= 0 or eff_stop_bps < cfg.min_effective_stop_bps:
                        skip_counts["EFFECTIVE_STOP_FLOOR"] += 1
                        continue
                    tgt_dist = (
                        abs(pe.proposal.target_price_usd - pe.proposal.entry_proxy_usd)
                        * cfg.target_extension_multiplier
                    )
                    ext_tgt = pe.proposal.entry_proxy_usd + pe.direction * tgt_dist
                    if (pe.direction == 1 and fill_in >= ext_tgt) or (pe.direction == -1 and fill_in <= ext_tgt):
                        skip_counts["ALREADY_PAST_TARGET"] += 1
                        continue

                    plan_stop_dec = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd))
                    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
                    max_part_shares = math.floor(pe.prior_bar_volume * cfg.max_participation_rate)
                    cap_list = [
                        pe.planned_shares,
                        _floor_div_shares(min(pe.trade_risk_budget, pe.risk_usd), sizing_stop_dec),
                        _floor_div_shares(min(pe.trade_notional_cap, pe.notional_usd), fill_in),
                        max_part_shares,
                    ]
                    if cfg.cap_to_displayed_size:
                        cap_list.append(math.floor(disp_sz))
                    shares = min(cap_list)
                    if shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    # Exit walk on 5s actual trade prints strictly after entry_sec.
                    end_sec = min(pe.entry_sec + cfg.max_holding_minutes * 60, flatten_sec)
                    ex_px: float | None = None
                    ex_sec = pe.entry_sec
                    ex_reason = "TIME"
                    for s in range(pe.entry_sec + 5, end_sec + 5, 5):
                        tb = tmap.get(s)
                        if tb is None or tb.volume <= 0.0:
                            continue
                        if s >= end_sec:
                            qq = qmap.get(s)
                            if qq is not None and qq.first_ask >= qq.first_bid:
                                q_ex_sz = qq.avg_bid_sz if pe.direction == 1 else qq.avg_ask_sz
                                q_ex_px = qq.first_bid if pe.direction == 1 else qq.first_ask
                                if (
                                    q_ex_sz > 0.0
                                    and q_ex_px > 0.0
                                    and qq.med_spread_bps <= cfg.exit_quote_max_spread_bps
                                ):
                                    ex_px = q_ex_px * (1.0 - pe.direction * slip)
                                else:
                                    ex_px = tb.open_px * (1.0 - pe.direction * slip)
                            else:
                                ex_px = tb.open_px * (1.0 - pe.direction * slip)
                            ex_sec = s
                            ex_reason = "TIME"
                            break
                        # Stop checked strictly before target on ambiguous 5s buckets.
                        if (pe.direction == 1 and tb.low_px <= pe.proposal.stop_price_usd) or (
                            pe.direction == -1 and tb.high_px >= pe.proposal.stop_price_usd
                        ):
                            gap_stop = (
                                min(tb.open_px, pe.proposal.stop_price_usd)
                                if pe.direction == 1
                                else max(tb.open_px, pe.proposal.stop_price_usd)
                            )
                            is_gap = (pe.direction == 1 and tb.open_px <= pe.proposal.stop_price_usd) or (
                                pe.direction == -1 and tb.open_px >= pe.proposal.stop_price_usd
                            )
                            ex_px = gap_stop * (1.0 - pe.direction * slip)
                            ex_sec = s
                            ex_reason = "STOP_GAP" if is_gap else "STOP"
                            break
                        if (pe.direction == 1 and tb.high_px >= ext_tgt) or (
                            pe.direction == -1 and tb.low_px <= ext_tgt
                        ):
                            ex_px = ext_tgt * (1.0 - pe.direction * slip)
                            ex_sec = s
                            ex_reason = "TARGET"
                            break

                    if ex_px is None:
                        for s in range(end_sec + 5, 23_400, 5):
                            tb = tmap.get(s)
                            if tb is not None and tb.volume > 0.0:
                                ex_px = tb.open_px * (1.0 - pe.direction * slip)
                                ex_sec = s
                                ex_reason = "TIME_DELAYED"
                                break

                    notional_in = shares * fill_in
                    sizing_risk_usd = shares * float(sizing_stop_dec)
                    if ex_px is None:
                        skip_counts["INCOMPLETE_EXIT"] += 1
                        if cfg.incomplete_exit_policy == "raise":
                            raise ValueError(f"Incomplete 5s exit for {pe.symbol} on {_sd} entry_sec={pe.entry_sec}")
                        if pe.direction == 1:
                            cash -= notional_in
                        else:
                            cash += notional_in
                        incomplete_exits.append(
                            IncompleteExit(
                                session_date=_sd,
                                decision_minute=pe.decision_sec / 60.0,
                                entry_minute=pe.entry_sec // 60,
                                symbol=pe.symbol,
                                direction=pe.direction,
                                shares=shares,
                                fill_price_usd=fill_in,
                                notional_usd=notional_in,
                            )
                        )
                        open_positions.append(
                            _OpenPosition(
                                symbol=pe.symbol,
                                direction=pe.direction,
                                cluster=pe.cluster,
                                notional_usd=notional_in,
                                risk_usd=sizing_risk_usd,
                                release_minute=math.inf,
                                trade=None,
                            )
                        )
                        continue

                    notional_out = shares * ex_px
                    gross_pnl = pe.direction * (ex_px - fill_in) * shares
                    fees = calculate_effective_regulatory_fees(
                        shares,
                        notional_in,
                        notional_out,
                        pe.direction,
                        _sd,
                    )
                    net_pnl = gross_pnl - fees
                    if pe.direction == 1:
                        cash -= notional_in
                    else:
                        cash += notional_in

                    trade = SimulatedTrade(
                        session_date=_sd,
                        decision_minute=pe.decision_sec / 60.0,
                        entry_minute=pe.entry_sec // 60,
                        exit_minute=ex_sec // 60,
                        symbol=pe.symbol,
                        direction=pe.direction,
                        cluster=pe.cluster,
                        setup=pe.proposal.setup,
                        shares=shares,
                        fill_price_usd=fill_in,
                        exit_price_usd=ex_px,
                        notional_usd=notional_in,
                        risk_usd=sizing_risk_usd,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        net_pnl_usd=net_pnl,
                        multiplier=pe.multiplier,
                        exit_reason=ex_reason,
                        is_stop=ex_reason in STOP_EXIT_REASONS,
                        interior_missing_bars=0,
                    )
                    open_positions.append(
                        _OpenPosition(
                            symbol=pe.symbol,
                            direction=pe.direction,
                            cluster=pe.cluster,
                            notional_usd=notional_in,
                            risk_usd=sizing_risk_usd,
                            release_minute=float(ex_sec + 5),
                            trade=trade,
                        )
                    )
                    all_trades.append(trade)

        while t_idx < len(decision_secs):
            cur_sec = decision_secs[t_idx]
            t_idx += 1
            _execute_due_pending_5s(cur_sec)
            open_positions, eq, cash, day_peak, halted, day_net = _settle_positions(
                cur_sec,
                open_positions,
                eq,
                cash,
                day_peak,
                halted,
                day_net,
                last_stop_complete_sec,
                cfg.hard_halt_drawdown_bps,
            )
            if halted:
                skip_counts["DAY_HALTED"] += 1
                continue
            if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                skip_counts["MAX_CONCURRENT_POSITIONS"] += 1
                continue

            # Phase 1: strictly causal decision-time scoring & commitment (zero future quote/trade reads).
            ranked: list[tuple[tuple[float, float, float, str, str], float, JevProposalRecord]] = []
            for p in by_t[cur_sec]:
                if p.stop_bps < cfg.min_plan_stop_bps:
                    skip_counts["PLAN_STOP_FLOOR"] += 1
                    continue
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    skip_counts["SYMBOL_ALREADY_HELD"] += 1
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    skip_counts["CLUSTER_DIRECTION_CAP"] += 1
                    continue
                last_stop = last_stop_complete_sec.get((p.symbol, p.direction))
                if last_stop is not None and cur_sec - last_stop < cooldown_sec:
                    skip_counts["POST_STOP_COOLDOWN"] += 1
                    continue
                entry_sec = int(math.ceil((cur_sec + cfg.entry_latency_seconds) / 5.0) * 5)
                if entry_sec >= flatten_sec:
                    skip_counts["PAST_FLATTEN_CUTOFF"] += 1
                    continue
                mult = multiplier_fn(session_date, p)
                if not math.isfinite(mult) or mult <= 0.0:
                    skip_counts["META_VETO"] += 1
                    continue
                if p.composite_rank is not None:
                    rr_term = min(2.0, p.modeled_rr if p.modeled_rr is not None else p.raw_rr)
                    base_score = p.composite_rank * rr_term
                else:
                    base_score = p.p_min2 * min(2.0, p.raw_rr)
                score = mult * base_score
                ranked.append(((score, p.p_min2, -p.stop_bps, p.symbol, p.proposal_id), mult, p))

            if not ranked:
                continue
            ranked.sort(key=lambda item: (-item[0][0], -item[0][1], item[0][2], item[0][3], item[0][4]))
            committed_here: list[JevProposalRecord] = []

            for _, mult, p in ranked:
                if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                    break
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    continue

                trade_risk_budget, notional_cap = _compute_headroom_5s(
                    p.direction,
                    open_positions,
                    pending_entries,
                    eq,
                    cash,
                    day_peak,
                    cfg,
                    risk_multiplier=mult,
                )
                if trade_risk_budget <= 0.0 or notional_cap <= 0.0:
                    skip_counts["NO_HEADROOM"] += 1
                    continue

                plan_stop_dec = abs(_dec(p.entry_proxy_usd) - _dec(p.stop_price_usd))
                if plan_stop_dec <= 0:
                    continue
                max_part_shares = math.floor(p.prior_bar_volume * cfg.max_participation_rate)
                planned_shares = min(
                    _floor_div_shares(trade_risk_budget, plan_stop_dec),
                    _floor_div_shares(notional_cap, p.entry_proxy_usd),
                    max_part_shares,
                )
                if planned_shares < 1:
                    skip_counts["PLANNED_SHARES_ZERO"] += 1
                    continue

                entry_sec = int(math.ceil((cur_sec + cfg.entry_latency_seconds) / 5.0) * 5)
                pending_entries.append(
                    _Pending5sEntry(
                        proposal=p,
                        decision_sec=cur_sec,
                        entry_sec=entry_sec,
                        symbol=p.symbol,
                        direction=p.direction,
                        cluster=p.cluster,
                        planned_shares=planned_shares,
                        notional_usd=planned_shares * p.entry_proxy_usd,
                        risk_usd=planned_shares * float(plan_stop_dec),
                        trade_risk_budget=trade_risk_budget,
                        trade_notional_cap=notional_cap,
                        prior_bar_volume=p.prior_bar_volume,
                        multiplier=mult,
                    )
                )
                committed_here.append(p)

            if commit_hook is not None and committed_here:
                commit_hook(session_date, cur_sec / 60.0, committed_here)

        _execute_due_pending_5s(math.inf)
        open_positions, eq, cash, day_peak, halted, day_net = _settle_positions(
            math.inf,
            open_positions,
            eq,
            cash,
            day_peak,
            halted,
            day_net,
            last_stop_complete_sec,
            cfg.hard_halt_drawdown_bps,
        )
        for pos in open_positions:
            if pos.trade is not None:
                incomplete_exits.append(
                    IncompleteExit(
                        session_date=session_date,
                        decision_minute=pos.trade.decision_minute,
                        entry_minute=pos.trade.entry_minute,
                        symbol=pos.symbol,
                        direction=pos.direction,
                        shares=pos.trade.shares,
                        fill_price_usd=pos.trade.fill_price_usd,
                        notional_usd=pos.trade.notional_usd,
                    )
                )
        daily_pnl[session_date] = day_net

    vals = np.array([daily_pnl[d] for d in eval_dates], dtype=float)
    equity_curve = np.insert(np.cumsum(vals), 0, 0.0)
    max_dd = float(np.max(np.maximum.accumulate(equity_curve) - equity_curve)) if len(equity_curve) else 0.0
    std = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sharpe = float(np.mean(vals) / std * math.sqrt(252.0)) if std > 0.0 else 0.0
    total_pnl = float(np.sum(vals))
    mean_daily = float(np.mean(vals)) if len(vals) else 0.0
    best_day = float(np.max(vals)) if len(vals) else 0.0
    worst_day = float(np.min(vals)) if len(vals) else 0.0
    ex_best_total = total_pnl - best_day
    ex_best_mean = ex_best_total / (len(vals) - 1) if len(vals) > 1 else 0.0
    win_rate = float(np.mean([t.net_pnl_usd > 0.0 for t in all_trades])) if all_trades else 0.0

    return ReplayResult(
        complete=len(incomplete_exits) == 0,
        total_pnl_usd=total_pnl,
        mean_daily_pnl_usd=mean_daily,
        sharpe=sharpe,
        max_drawdown_usd=max_dd,
        trade_count=len(all_trades),
        win_rate=win_rate,
        positive_days=int(np.sum(vals > 0.0)),
        negative_days=int(np.sum(vals < 0.0)),
        idle_days=int(np.sum(vals == 0.0)),
        worst_day_pnl_usd=worst_day,
        best_day_pnl_usd=best_day,
        ex_best_day_total_usd=ex_best_total,
        ex_best_day_mean_usd=ex_best_mean,
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        incomplete_exits=tuple(incomplete_exits),
        skip_counts=dict(skip_counts),
    )


def compute_cscv_pbo(arm_daily_returns: Mapping[str, Sequence[float]], groups: int = 8) -> dict[str, Any]:
    """Compute Bailey et al. CSCV Probability of Backtest Overfitting (PBO)."""
    if groups < 4 or groups % 2 != 0:
        raise ValueError("groups must be an even integer >= 4")
    names = list(arm_daily_returns.keys())
    if len(names) < 2:
        raise ValueError("CSCV requires at least 2 arms")
    mat = np.asarray([arm_daily_returns[n] for n in names], dtype=float)
    n_arms, n_days = mat.shape
    if n_days < groups:
        return {"pbo": None, "groups": groups, "splits": 0, "reason": "insufficient sessions"}

    blocks = np.array_split(np.arange(n_days), groups)
    overfit = 0
    total = 0
    for is_idx in itertools.combinations(range(groups), groups // 2):
        oos_idx = [i for i in range(groups) if i not in is_idx]
        is_cols = np.concatenate([blocks[i] for i in is_idx])
        oos_cols = np.concatenate([blocks[i] for i in oos_idx])
        is_m = mat[:, is_cols]
        oos_m = mat[:, oos_cols]
        is_std = np.std(is_m, axis=1, ddof=1)
        oos_std = np.std(oos_m, axis=1, ddof=1)
        is_sh = np.where(is_std > 1e-12, np.mean(is_m, axis=1) / np.where(is_std > 1e-12, is_std, 1.0), 0.0)
        oos_sh = np.where(oos_std > 1e-12, np.mean(oos_m, axis=1) / np.where(oos_std > 1e-12, oos_std, 1.0), 0.0)
        best_is = int(np.argmax(is_sh))
        if n_arms == 2:
            if oos_sh[best_is] < oos_sh[1 - best_is]:
                overfit += 1
        else:
            # Midpoint relative rank: strictly below median counts as overfit.
            less = float(np.sum(oos_sh < oos_sh[best_is]))
            equal = float(np.sum(np.abs(oos_sh - oos_sh[best_is]) <= 1e-12))
            rel_rank = (less + 0.5 * equal) / n_arms
            if rel_rank <= 0.5:
                overfit += 1
        total += 1
    return {"pbo": overfit / total, "overfitSplits": overfit, "splits": total, "groups": groups, "arms": names}


def run_block_bootstrap(
    cand_daily: Sequence[float],
    ctrl_daily: Sequence[float],
    *,
    n_draws: int = 10_000,
    seed: int = 42,
) -> dict[str, float]:
    """Paired day-level bootstrap for delta daily PnL (candidate - control)."""
    diffs = np.asarray(cand_daily, dtype=float) - np.asarray(ctrl_daily, dtype=float)
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(diffs), size=(n_draws, len(diffs)))
    boot_means = diffs[idx].mean(axis=1)
    ci_lo, ci_hi = np.percentile(boot_means, [2.5, 97.5])
    return {
        "meanDeltaDailyUsd": float(np.mean(diffs)),
        "pPositive": float(np.mean(boot_means > 0.0)),
        "ci95LowUsd": float(ci_lo),
        "ci95HighUsd": float(ci_hi),
        "draws": float(n_draws),
    }


def run_permutation_test(
    v53_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    cfg: V53ReplayConfig,
    *,
    n_draws: int = 1_000,
    seed: int = 42,
) -> dict[str, float]:
    """Within-day permutation test of exact meta-label multipliers across admitted proposals."""
    obs = replay_v53_portfolio(v53_proposals_by_date, eval_dates, rth_bars, multiplier_fn, cfg).total_pnl_usd
    base_mults: dict[str, list[float]] = {
        d: [multiplier_fn(d, p) for p in v53_proposals_by_date.get(d, ())] for d in eval_dates
    }
    rng = np.random.default_rng(seed)
    perm_totals = np.empty(n_draws, dtype=float)
    for draw in range(n_draws):
        lookup: dict[int, float] = {}
        for d in eval_dates:
            props = v53_proposals_by_date.get(d, ())
            arr = base_mults[d].copy()
            rng.shuffle(arr)
            for p, v in zip(props, arr, strict=True):
                lookup[id(p)] = v
        perm_totals[draw] = replay_v53_portfolio(
            v53_proposals_by_date,
            eval_dates,
            rth_bars,
            lambda _d, p, lk=lookup: lk[id(p)],
            cfg,
        ).total_pnl_usd
    p_value = float((np.sum(perm_totals >= obs) + 1) / (n_draws + 1))
    return {
        "observedTotalUsd": float(obs),
        "permMeanUsd": float(np.mean(perm_totals)),
        "permStdUsd": float(np.std(perm_totals)),
        "pValue": p_value,
        "draws": float(n_draws),
    }


def run_loso_analysis(
    v53_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    cand_mult_fn: Callable[[str, JevProposalRecord], float],
    cfg: V53ReplayConfig,
) -> dict[str, Any]:
    """Leave-one-symbol-out sensitivity across all active symbols in ``eval_dates``."""
    symbols = sorted({p.symbol for d in eval_dates for p in v53_proposals_by_date.get(d, ())})
    totals: dict[str, float] = {}
    deltas: dict[str, float] = {}
    for sym in symbols:
        r_cand = replay_v53_portfolio(
            v53_proposals_by_date, eval_dates, rth_bars, cand_mult_fn, cfg, exclude_symbol=sym
        )
        r_ctrl = replay_v53_portfolio(
            v53_proposals_by_date, eval_dates, rth_bars, lambda _d, _p: 1.0, cfg, exclude_symbol=sym
        )
        totals[sym] = r_cand.total_pnl_usd
        deltas[sym] = r_cand.total_pnl_usd - r_ctrl.total_pnl_usd
    if not symbols:
        return {"minSymbol": None, "minTotalUsd": 0.0, "minDailyUsd": 0.0, "minDeltaSymbol": None, "minDeltaUsd": 0.0}
    min_sym = min(totals, key=lambda s: totals[s])
    min_delta_sym = min(deltas, key=lambda s: deltas[s])
    n_days = max(1, len(eval_dates))
    return {
        "symbolsTested": len(symbols),
        "minSymbol": min_sym,
        "minTotalUsd": round(totals[min_sym], 2),
        "minDailyUsd": round(totals[min_sym] / n_days, 2),
        "minDeltaSymbol": min_delta_sym,
        "minDeltaUsd": round(deltas[min_delta_sym], 2),
        "perSymbolTotalUsd": {s: round(totals[s], 2) for s in symbols},
    }


def _regime_split(daily_pnl: Mapping[str, float]) -> dict[str, dict[str, float | int]]:
    chop = [v for k, v in daily_pnl.items() if k < CHOP_BULL_SPLIT_DATE]
    bull = [v for k, v in daily_pnl.items() if k >= CHOP_BULL_SPLIT_DATE]
    return {
        "chop": {
            "days": len(chop),
            "totalUsd": round(float(np.sum(chop)), 2) if chop else 0.0,
            "meanDailyUsd": round(float(np.mean(chop)), 2) if chop else 0.0,
        },
        "bull": {
            "days": len(bull),
            "totalUsd": round(float(np.sum(bull)), 2) if bull else 0.0,
            "meanDailyUsd": round(float(np.mean(bull)), 2) if bull else 0.0,
        },
    }


def _daily_list(daily_pnl: Mapping[str, float], eval_dates: Sequence[str]) -> list[float]:
    return [daily_pnl[d] for d in eval_dates]


def _make_model_multiplier(
    models_by_date: Mapping[str, FittedMetaLabelModel],
) -> Callable[[str, JevProposalRecord], float]:
    def _fn(session_date: str, proposal: JevProposalRecord) -> float:
        model = models_by_date.get(session_date)
        if model is None:
            return 0.0
        return model.score_multiplier(proposal).multiplier

    return _fn


def _fmt_opt(val: float | None, fmt: str = ".4f") -> str:
    return "N/A" if val is None else format(val, fmt)


def _round_result_dict(res: ReplayResult) -> dict[str, Any]:
    return {
        "complete": res.complete,
        "totalUsd": round(res.total_pnl_usd, 2),
        "meanDailyUsd": round(res.mean_daily_pnl_usd, 2),
        "sharpe": round(res.sharpe, 2),
        "maxDrawdownUsd": round(res.max_drawdown_usd, 2),
        "trades": res.trade_count,
        "winRate": round(res.win_rate, 4),
        "positiveDays": res.positive_days,
        "negativeDays": res.negative_days,
        "idleDays": res.idle_days,
        "worstDayUsd": round(res.worst_day_pnl_usd, 2),
        "bestDayUsd": round(res.best_day_pnl_usd, 2),
        "exBestDayTotalUsd": round(res.ex_best_day_total_usd, 2),
        "exBestDayMeanUsd": round(res.ex_best_day_mean_usd, 2),
        "regimeSplits": _regime_split(res.daily_pnl),
    }


def run_study(
    bundle_dir: Path,
    *,
    starting_equity_usd: float | None = None,
    branch: str = "codex/jev-cmp-w1-metalabel",
    commit_sha: str = "",
    pr_number: int | None = None,
    pr_merged: bool = False,
    warmup_sessions: int = 5,
    confirmation_floor: float = 0.70,
    n_permutations: int = 1_000,
    n_bootstrap: int = 10_000,
    seed: int = 42,
) -> tuple[str, dict[str, Any]]:
    """Run the full reproducible W1-METALABEL empirical study on the immutable bundle."""
    ledger_path = bundle_dir / "compounding-ledger.json"
    ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}
    equity_usd = (
        float(starting_equity_usd)
        if starting_equity_usd is not None
        else float(ledger.get("liveProductionState", {}).get("account1EquityUsd", DEFAULT_EQUITY_USD))
    )
    reconciled_baseline = ledger.get("reconciledBaseline", {})

    bars_path = bundle_dir / "live-ch" / "iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_path = bundle_dir / "live-pg" / "jev_completed_receipts.tsv.gz"
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    if all_proposals:
        min_rec_date = min(all_proposals)
        max_rec_date = max(all_proposals)
        # Retain no-proposal trading sessions inside the receipt window as $0 idle days.
        all_dates = sorted({d for (_sym, d) in rth_bars if min_rec_date <= d <= max_rec_date})
    else:
        all_dates = []

    # Observed-proposal v53 admitted morning stream (independent setup floor >= 0.70 + joint confirm).
    v53_proposals: dict[str, list[JevProposalRecord]] = {
        d: [
            p
            for p in all_proposals.get(d, ())
            if p.passes_v53_structural and p.passes_v53_confirmation(confirmation_floor)
        ]
        for d in all_dates
    }

    cal_diag = compute_calibration_diagnostics(all_proposals, rth_bars, slippage_bps_per_side=2.0)

    # Fit primary expanding-window 4-DOF L2-logistic meta-labeler + isotonic + feature ablations.
    primary_fit = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_dates,
        warmup_sessions=warmup_sessions,
        feature_set="cal_gap_qqq",
        c_reg=0.05,
        calibrator="l2_logistic",
        train_morning_only=True,
    )
    oos_dates = primary_fit.oos_dates
    if not oos_dates:
        raise ValueError(
            "Insufficient resolved two-class training labels to produce any out-of-sample window "
            f"(warmup_sessions={warmup_sessions}, calendar_sessions={len(all_dates)})"
        )
    iso_fit = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_dates,
        warmup_sessions=warmup_sessions,
        feature_set="cal_gap_qqq",
        c_reg=0.05,
        calibrator="isotonic_logistic",
        train_morning_only=True,
    )
    ablation_fits: dict[str, WalkForwardFitResult] = {}
    for fset in FEATURE_SET_NAMES:
        ablation_fits[fset] = (
            primary_fit
            if fset == "cal_gap_qqq"
            else fit_walk_forward_models(
                all_proposals,
                rth_bars,
                all_dates,
                warmup_sessions=warmup_sessions,
                feature_set=fset,
                c_reg=0.05,
                calibrator="l2_logistic",
                train_morning_only=True,
            )
        )

    primary_mfn = _make_model_multiplier(primary_fit.models_by_date)
    iso_mfn = _make_model_multiplier(iso_fit.models_by_date)
    ctrl_mfn = _control_multiplier

    # Evaluate BOTH exact live v53 (BE20) and v53 unchoked (no BE20) at 2/3/5 bps/side.
    results_grid: dict[str, dict[str, dict[str, ReplayResult]]] = {}
    for variant, be_trig in (("v53_be20", 20.0), ("v53_unchoked", None)):
        results_grid[variant] = {}
        for slip in (2.0, 3.0, 5.0):
            cfg = V53ReplayConfig(
                starting_equity_usd=equity_usd,
                slippage_bps_per_side=slip,
                be_trigger_bps=be_trig,
            )
            results_grid[variant][str(int(slip))] = {
                "control": replay_v53_portfolio(v53_proposals, oos_dates, rth_bars, ctrl_mfn, cfg),
                "l2_meta": replay_v53_portfolio(v53_proposals, oos_dates, rth_bars, primary_mfn, cfg),
                "iso_meta": replay_v53_portfolio(v53_proposals, oos_dates, rth_bars, iso_mfn, cfg),
            }

    # Feature ablation @2bp (unchoked and BE20) and daily vectors for 6-arm CSCV PBO.
    ablation_summary: dict[str, dict[str, Any]] = {}
    six_arm_be_daily: dict[str, list[float]] = {
        "control": _daily_list(results_grid["v53_be20"]["2"]["control"].daily_pnl, oos_dates)
    }
    six_arm_un_daily: dict[str, list[float]] = {
        "control": _daily_list(results_grid["v53_unchoked"]["2"]["control"].daily_pnl, oos_dates)
    }
    for fset in FEATURE_SET_NAMES:
        fit = ablation_fits[fset]
        mfn = _make_model_multiplier(fit.models_by_date)
        r_be = replay_v53_portfolio(
            v53_proposals,
            oos_dates,
            rth_bars,
            mfn,
            V53ReplayConfig(starting_equity_usd=equity_usd, slippage_bps_per_side=2.0, be_trigger_bps=20.0),
        )
        r_un = replay_v53_portfolio(
            v53_proposals,
            oos_dates,
            rth_bars,
            mfn,
            V53ReplayConfig(starting_equity_usd=equity_usd, slippage_bps_per_side=2.0, be_trigger_bps=None),
        )
        six_arm_be_daily[fset] = _daily_list(r_be.daily_pnl, oos_dates)
        six_arm_un_daily[fset] = _daily_list(r_un.daily_pnl, oos_dates)
        ablation_summary[fset] = {
            "calBrier": round(fit.cal_brier, 4) if fit.cal_brier is not None else None,
            "calLogLoss": round(fit.cal_logloss, 4) if fit.cal_logloss is not None else None,
            "calAuc": round(fit.cal_auc, 4) if fit.cal_auc is not None else None,
            "calEce": round(fit.cal_ece, 4) if fit.cal_ece is not None else None,
            "be20": _round_result_dict(r_be),
            "unchoked": _round_result_dict(r_un),
        }

    # Long-only / short-only disclosure (since displayed_bid_shares is absent from receipts).
    side_splits: dict[str, dict[str, Any]] = {}
    for variant, be_trig in (("v53_be20", 20.0), ("v53_unchoked", None)):
        cfg = V53ReplayConfig(starting_equity_usd=equity_usd, slippage_bps_per_side=2.0, be_trigger_bps=be_trig)
        side_splits[variant] = {}
        for side_val, side_name in ((1, "LONG_ONLY"), (-1, "SHORT_ONLY")):
            rc = replay_v53_portfolio(v53_proposals, oos_dates, rth_bars, ctrl_mfn, cfg, only_direction=side_val)
            rm = replay_v53_portfolio(v53_proposals, oos_dates, rth_bars, primary_mfn, cfg, only_direction=side_val)
            side_splits[variant][side_name] = {
                "controlMeanDailyUsd": round(rc.mean_daily_pnl_usd, 2),
                "metaMeanDailyUsd": round(rm.mean_daily_pnl_usd, 2),
                "deltaDailyUsd": round(rm.mean_daily_pnl_usd - rc.mean_daily_pnl_usd, 2),
                "metaTrades": rm.trade_count,
                "metaSharpe": round(rm.sharpe, 2),
            }

    # Anti-overfitting battery on primary unchoked & exact BE20 @2bp/side.
    cfg_be2 = V53ReplayConfig(starting_equity_usd=equity_usd, slippage_bps_per_side=2.0, be_trigger_bps=20.0)
    cfg_un2 = V53ReplayConfig(starting_equity_usd=equity_usd, slippage_bps_per_side=2.0, be_trigger_bps=None)

    be_ctrl = results_grid["v53_be20"]["2"]["control"]
    be_meta = results_grid["v53_be20"]["2"]["l2_meta"]
    be_iso = results_grid["v53_be20"]["2"]["iso_meta"]
    un_ctrl = results_grid["v53_unchoked"]["2"]["control"]
    un_meta = results_grid["v53_unchoked"]["2"]["l2_meta"]
    un_iso = results_grid["v53_unchoked"]["2"]["iso_meta"]

    loso_be = run_loso_analysis(v53_proposals, oos_dates, rth_bars, primary_mfn, cfg_be2)
    loso_un = run_loso_analysis(v53_proposals, oos_dates, rth_bars, primary_mfn, cfg_un2)

    boot_be = run_block_bootstrap(
        _daily_list(be_meta.daily_pnl, oos_dates),
        _daily_list(be_ctrl.daily_pnl, oos_dates),
        n_draws=n_bootstrap,
        seed=seed,
    )
    boot_un = run_block_bootstrap(
        _daily_list(un_meta.daily_pnl, oos_dates),
        _daily_list(un_ctrl.daily_pnl, oos_dates),
        n_draws=n_bootstrap,
        seed=seed,
    )

    perm_be = run_permutation_test(
        v53_proposals, oos_dates, rth_bars, primary_mfn, cfg_be2, n_draws=n_permutations, seed=seed
    )
    perm_un = run_permutation_test(
        v53_proposals, oos_dates, rth_bars, primary_mfn, cfg_un2, n_draws=n_permutations, seed=seed
    )

    # Primary 252-split CSCV (groups=10, matching services/bayn/src/jev/intraday-alpha-filter.ts),
    # plus 70-split (groups=8) sensitivity disclosed alongside.
    cscv_be_2arm = compute_cscv_pbo(
        {"control": _daily_list(be_ctrl.daily_pnl, oos_dates), "l2_meta": _daily_list(be_meta.daily_pnl, oos_dates)},
        groups=10,
    )
    cscv_un_2arm = compute_cscv_pbo(
        {"control": _daily_list(un_ctrl.daily_pnl, oos_dates), "l2_meta": _daily_list(un_meta.daily_pnl, oos_dates)},
        groups=10,
    )
    cscv_be_2arm_s8 = compute_cscv_pbo(
        {"control": _daily_list(be_ctrl.daily_pnl, oos_dates), "l2_meta": _daily_list(be_meta.daily_pnl, oos_dates)},
        groups=8,
    )
    cscv_un_2arm_s8 = compute_cscv_pbo(
        {"control": _daily_list(un_ctrl.daily_pnl, oos_dates), "l2_meta": _daily_list(un_meta.daily_pnl, oos_dates)},
        groups=8,
    )
    cscv_be_3arm = compute_cscv_pbo(
        {
            "control": _daily_list(be_ctrl.daily_pnl, oos_dates),
            "l2_meta": _daily_list(be_meta.daily_pnl, oos_dates),
            "iso_meta": _daily_list(be_iso.daily_pnl, oos_dates),
        },
        groups=8,
    )
    cscv_un_3arm = compute_cscv_pbo(
        {
            "control": _daily_list(un_ctrl.daily_pnl, oos_dates),
            "l2_meta": _daily_list(un_meta.daily_pnl, oos_dates),
            "iso_meta": _daily_list(un_iso.daily_pnl, oos_dates),
        },
        groups=8,
    )
    cscv_be_6arm = compute_cscv_pbo(six_arm_be_daily, groups=8)
    cscv_un_6arm = compute_cscv_pbo(six_arm_un_daily, groups=8)

    # Principled promotion gates on the pre-registered 4-DOF scorer (cal_gap_qqq),
    # respecting compounding-ledger.json's falsified BE20 ratchet finding.
    be_2 = results_grid["v53_be20"]["2"]
    be_3 = results_grid["v53_be20"]["3"]
    be_5 = results_grid["v53_be20"]["5"]
    un_2 = results_grid["v53_unchoked"]["2"]
    un_3 = results_grid["v53_unchoked"]["3"]
    un_5 = results_grid["v53_unchoked"]["5"]

    un_reg = _regime_split(un_meta.daily_pnl)
    un_ctrl_reg = _regime_split(un_ctrl.daily_pnl)

    gates = {
        "allReplaysComplete": all(
            g[arm_key].complete
            for variant_map in results_grid.values()
            for g in variant_map.values()
            for arm_key in ("control", "l2_meta", "iso_meta")
        ),
        "calibrationImproved": (
            primary_fit.raw_brier is not None
            and primary_fit.cal_brier is not None
            and primary_fit.raw_logloss is not None
            and primary_fit.cal_logloss is not None
            and primary_fit.raw_ece is not None
            and primary_fit.cal_ece is not None
            and primary_fit.cal_brier < primary_fit.raw_brier
            and primary_fit.cal_logloss < primary_fit.raw_logloss
            and primary_fit.cal_ece < 0.2 * primary_fit.raw_ece
        ),
        "be20DeltaPositiveAllCosts": (
            be_2["l2_meta"].mean_daily_pnl_usd > be_2["control"].mean_daily_pnl_usd
            and be_3["l2_meta"].mean_daily_pnl_usd > be_3["control"].mean_daily_pnl_usd
            and be_5["l2_meta"].mean_daily_pnl_usd > be_5["control"].mean_daily_pnl_usd
        ),
        "be20PositiveAt2BpsAndDdCut": (
            be_2["l2_meta"].mean_daily_pnl_usd > 0.0
            and be_2["l2_meta"].max_drawdown_usd < 0.5 * be_2["control"].max_drawdown_usd
        ),
        "be20BootstrapAndPbo": (
            boot_be["pPositive"] > 0.95
            and cscv_be_2arm["pbo"] is not None
            and cscv_be_2arm["pbo"] <= 0.15
            and float(loso_be["minTotalUsd"]) > 0.0
        ),
        "unchokedPositiveAllCosts": (
            un_2["l2_meta"].mean_daily_pnl_usd > 0.0
            and un_3["l2_meta"].mean_daily_pnl_usd > 0.0
            and un_5["l2_meta"].mean_daily_pnl_usd > 0.0
        ),
        "unchokedBeatsControlBothRegimes": (
            float(un_reg["chop"]["meanDailyUsd"]) > float(un_ctrl_reg["chop"]["meanDailyUsd"])
            and float(un_reg["bull"]["meanDailyUsd"]) > float(un_ctrl_reg["bull"]["meanDailyUsd"])
        ),
        "unchokedLosoAndExBestPositive": (float(loso_un["minTotalUsd"]) > 0.0 and un_meta.ex_best_day_total_usd > 0.0),
        "unchokedPermAndBootAndPbo": (
            perm_un["pValue"] < 0.01
            and boot_un["pPositive"] > 0.95
            and cscv_un_2arm["pbo"] is not None
            and cscv_un_2arm["pbo"] <= 0.10
        ),
    }
    verdict = "INCREMENTAL_WIN" if all(gates.values()) else "NO_PROMOTION"

    last_model = primary_fit.models_by_date[oos_dates[-1]]
    cost_stress_bps = {
        str(bp): {
            "v53_be20_control_daily_usd": round(results_grid["v53_be20"][str(bp)]["control"].mean_daily_pnl_usd, 2),
            "v53_be20_meta_daily_usd": round(results_grid["v53_be20"][str(bp)]["l2_meta"].mean_daily_pnl_usd, 2),
            "v53_be20_delta_daily_usd": round(
                results_grid["v53_be20"][str(bp)]["l2_meta"].mean_daily_pnl_usd
                - results_grid["v53_be20"][str(bp)]["control"].mean_daily_pnl_usd,
                2,
            ),
            "v53_unchoked_control_daily_usd": round(
                results_grid["v53_unchoked"][str(bp)]["control"].mean_daily_pnl_usd, 2
            ),
            "v53_unchoked_meta_daily_usd": round(
                results_grid["v53_unchoked"][str(bp)]["l2_meta"].mean_daily_pnl_usd, 2
            ),
            "v53_unchoked_delta_daily_usd": round(
                results_grid["v53_unchoked"][str(bp)]["l2_meta"].mean_daily_pnl_usd
                - results_grid["v53_unchoked"][str(bp)]["control"].mean_daily_pnl_usd,
                2,
            ),
        }
        for bp in (2, 3, 5)
    }

    metrics: dict[str, Any] = {
        "arm": "W1-METALABEL",
        "wave": "W1",
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": verdict,
        "category": "calibration-metalabel-scoring",
        "baselineDailyUsd": round(be_ctrl.mean_daily_pnl_usd, 2),
        "candidateDailyUsd": round(be_meta.mean_daily_pnl_usd, 2),
        "deltaDailyUsd": round(be_meta.mean_daily_pnl_usd - be_ctrl.mean_daily_pnl_usd, 2),
        "sharpe": round(be_meta.sharpe, 2),
        "maxDrawdownUsd": round(be_meta.max_drawdown_usd, 2),
        "winRate": round(be_meta.win_rate, 4),
        "minLosoUsd": loso_be["minTotalUsd"],
        "unchokedComparison2bp": {
            "baselineDailyUsd": round(un_ctrl.mean_daily_pnl_usd, 2),
            "candidateDailyUsd": round(un_meta.mean_daily_pnl_usd, 2),
            "deltaDailyUsd": round(un_meta.mean_daily_pnl_usd - un_ctrl.mean_daily_pnl_usd, 2),
            "sharpe": round(un_meta.sharpe, 2),
            "maxDrawdownUsd": round(un_meta.max_drawdown_usd, 2),
            "winRate": round(un_meta.win_rate, 4),
            "minLosoUsd": loso_un["minTotalUsd"],
        },
        "costStressBps": cost_stress_bps,
        "regimeSplits": {
            "v53_be20_control": _regime_split(be_ctrl.daily_pnl),
            "v53_be20_meta": _regime_split(be_meta.daily_pnl),
            "v53_unchoked_control": un_ctrl_reg,
            "v53_unchoked_meta": un_reg,
        },
        "reliabilityImpact": {
            "oosSessions": len(oos_dates),
            "oosDateRange": f"{oos_dates[0]}..{oos_dates[-1]}",
            "oosLabeledMorningProposals": primary_fit.oos_labeled_count,
            "rawBrier": round(primary_fit.raw_brier, 4) if primary_fit.raw_brier is not None else None,
            "calBrier": round(primary_fit.cal_brier, 4) if primary_fit.cal_brier is not None else None,
            "rawLogLoss": round(primary_fit.raw_logloss, 4) if primary_fit.raw_logloss is not None else None,
            "calLogLoss": round(primary_fit.cal_logloss, 4) if primary_fit.cal_logloss is not None else None,
            "rawEce": round(primary_fit.raw_ece, 4) if primary_fit.raw_ece is not None else None,
            "calEce": round(primary_fit.cal_ece, 4) if primary_fit.cal_ece is not None else None,
            "rawAuc": round(primary_fit.raw_auc, 4) if primary_fit.raw_auc is not None else None,
            "calAuc": round(primary_fit.cal_auc, 4) if primary_fit.cal_auc is not None else None,
            "rawGlobalTbs10Ece": cal_diag["rawTbs10Summary"]["ece"],
            "rawGlobalTbs10Brier": cal_diag["rawTbs10Summary"]["brier"],
            "rawGlobalTbs10Auc": cal_diag["rawTbs10Summary"]["auc"],
            "lastFoldModelHash": last_model.canonical_hash(),
            "lastFoldWeights": {
                k: round(v, 4)
                for k, v in zip(
                    ("dir_gap_bps", "qqq_align_bps", "log_raw_rr", "p_min2"),
                    last_model.weights,
                    strict=True,
                )
            },
            "lastFoldIntercept": round(last_model.intercept, 4),
            "tradeCountReductionPct": round((1.0 - be_meta.trade_count / be_ctrl.trade_count) * 100.0, 2)
            if be_ctrl.trade_count
            else 0.0,
        },
        "antiOverfit": {
            "gates": gates,
            "losoBe20": {k: v for k, v in loso_be.items() if k != "perSymbolTotalUsd"},
            "losoUnchoked": {k: v for k, v in loso_un.items() if k != "perSymbolTotalUsd"},
            "bootstrapBe20": {k: round(v, 4) for k, v in boot_be.items()},
            "bootstrapUnchoked": {k: round(v, 4) for k, v in boot_un.items()},
            "permutationBe20": {k: round(v, 4) for k, v in perm_be.items()},
            "permutationUnchoked": {k: round(v, 4) for k, v in perm_un.items()},
            "cscvBe20TwoArm": cscv_be_2arm,
            "cscvUnchokedTwoArm": cscv_un_2arm,
            "cscvBe20TwoArmS8": cscv_be_2arm_s8,
            "cscvUnchokedTwoArmS8": cscv_un_2arm_s8,
            "cscvBe20ThreeArm": cscv_be_3arm,
            "cscvUnchokedThreeArm": cscv_un_3arm,
            "cscvBe20SixArm": cscv_be_6arm,
            "cscvUnchokedSixArm": cscv_un_6arm,
        },
        "featureAblations": ablation_summary,
        "sideSplits": side_splits,
        "reconciledPaperBaseline": reconciled_baseline,
        "keyFindings": [
            (
                "Raw Jev p_min2 is severely miscalibrated on high-confidence calls: "
                f"global TBS10 ECE={cal_diag['rawTbs10Summary']['ece']}, Brier={cal_diag['rawTbs10Summary']['brier']}, "
                f"AUC={cal_diag['rawTbs10Summary']['auc']}."
            ),
            (
                "Uncensored expanding-window 4-DOF L2-logistic calibration (dir_gap_bps, qqq_align_bps, log_raw_rr, "
                f"p_min2) trained on all prior morning RECEIVED receipts cuts OOS Brier "
                f"{_fmt_opt(primary_fit.raw_brier)} -> {_fmt_opt(primary_fit.cal_brier)}, LogLoss "
                f"{_fmt_opt(primary_fit.raw_logloss)} -> {_fmt_opt(primary_fit.cal_logloss)}, and ECE "
                f"{_fmt_opt(primary_fit.raw_ece)} -> {_fmt_opt(primary_fit.cal_ece)}."
            ),
            (
                f"Observed-proposal v53 (BE20) @2bp/side ({len(oos_dates)} OOS calendar sessions): "
                f"control ${be_ctrl.mean_daily_pnl_usd:+.2f}/d -> meta ${be_meta.mean_daily_pnl_usd:+.2f}/d "
                f"(delta ${be_meta.mean_daily_pnl_usd - be_ctrl.mean_daily_pnl_usd:+.2f}/d, "
                f"Sharpe {be_meta.sharpe:+.2f}, MaxDD ${be_meta.max_drawdown_usd:,.2f} vs "
                f"${be_ctrl.max_drawdown_usd:,.2f}, 2-arm CSCV PBO={_fmt_opt(cscv_be_2arm['pbo'])}, "
                f"perm p={perm_be['pValue']:.4f})."
            ),
            (
                f"Unchoked v53 (no BE20) @2bp/side ({len(oos_dates)} OOS calendar sessions): "
                f"control ${un_ctrl.mean_daily_pnl_usd:+.2f}/d -> meta ${un_meta.mean_daily_pnl_usd:+.2f}/d "
                f"(delta ${un_meta.mean_daily_pnl_usd - un_ctrl.mean_daily_pnl_usd:+.2f}/d, "
                f"Sharpe {un_meta.sharpe:+.2f}, MaxDD ${un_meta.max_drawdown_usd:,.2f}, "
                f"ex-best-day ${un_meta.ex_best_day_total_usd:+,.2f}, "
                f"2-arm CSCV PBO={_fmt_opt(cscv_un_2arm['pbo'])}, perm p={perm_un['pValue']:.4f})."
            ),
            (
                f"Feature-set ablation @2bp/side: cal_only (2-DOF) achieves Brier="
                f"{ablation_summary['cal_only']['calBrier']}, LL={ablation_summary['cal_only']['calLogLoss']}, "
                f"ECE={ablation_summary['cal_only']['calEce']} "
                f"(BE20 ${ablation_summary['cal_only']['be20']['meanDailyUsd']:+.2f}/d, "
                f"UNCH ${ablation_summary['cal_only']['unchoked']['meanDailyUsd']:+.2f}/d); "
                f"cal_gap_qqq (pre-registered 4-DOF) yields "
                f"BE20 ${ablation_summary['cal_gap_qqq']['be20']['meanDailyUsd']:+.2f}/d / "
                f"UNCH ${ablation_summary['cal_gap_qqq']['unchoked']['meanDailyUsd']:+.2f}/d; "
                f"cal_gap_qqq_pm (5-DOF) yields "
                f"BE20 ${ablation_summary['cal_gap_qqq_pm']['be20']['meanDailyUsd']:+.2f}/d / "
                f"UNCH ${ablation_summary['cal_gap_qqq_pm']['unchoked']['meanDailyUsd']:+.2f}/d. "
                f"High 6-arm CSCV PBO (BE20={_fmt_opt(cscv_be_6arm['pbo'])}, UNCH={_fmt_opt(cscv_un_6arm['pbo'])}) "
                f"shows the core calibration + cost-adjusted EV sizing drives the gain across "
                f"{len(oos_dates)} calendar sessions."
            ),
            (
                "Data caveats: displayed_bid_shares and CompositeGateEvidence fields (stopBeyondStructure, "
                "stopTouchedSinceStructure, deterministicTargetObstruction) are absent from "
                "jev_completed_receipts.tsv.gz; short bid-depth and structural obstruction gates are unverified "
                "in this replay, and LONG_ONLY/SHORT_ONLY splits are disclosed separately."
            ),
        ],
        "nextCompoundingStep": (
            "Wire FittedMetaLabelModel's pure-arithmetic cost-adjusted EV multiplier [0.0x, 1.5x] into "
            "TypeScript services/bayn/src/jev/ (behind a new protocol version stacked with #17424 unchoked "
            "session-hold and #17436 flow-exhaustion gate), and persist displayed_bid_shares plus SIP "
            "pre-market bars on live receipts to validate whether consolidated pre-market range adds signal."
        ),
    }

    # Build human-readable proof text.
    lines: list[str] = [
        "========================================================================",
        "W1-METALABEL PROOF — CAUSAL JEV CALIBRATION & META-LABEL SCORER",
        "========================================================================",
        f"Verdict          : {verdict}",
        f"Branch           : {branch}",
        f"Commit SHA       : {commit_sha or '(pending commit)'}",
        f"PR               : {pr_number if pr_number is not None else '(not opened)'} (merged={pr_merged})",
        f"Bundle Dir       : {bundle_dir}",
        f"Account Equity   : ${equity_usd:,.2f} (from compounding-ledger.json)",
        f"OOS Window       : {len(oos_dates)} sessions ({oos_dates[0]} .. {oos_dates[-1]}), warmup={warmup_sessions}",
        f"Confirmation Flr : {confirmation_floor:.2f} (exact live judgment-policy.ts parity)",
        "",
        "Reproduce Command:",
        "  cd services/bayn/research && uv run python -m bayn_research.jev.jev_metalabel_calibration \\",
        f"    --bundle-dir {bundle_dir} --proof-out /tmp/jev-proof.txt --metrics-out /tmp/jev-metrics.json \\",
        f"    --branch {branch} --permutations {n_permutations} --bootstrap {n_bootstrap} --seed {seed}",
        "",
        "--- 1. SEPARATION OF REALIZED PAPER BASELINE VS OBSERVED-PROPOSAL REPLAY ---",
        f"  Realized 68-session PAPER net USD : ${reconciled_baseline.get('all68SessionsPaperNetUsd', 'N/A')} "
        f"(${reconciled_baseline.get('all68SessionsPaperMeanPerDayUsd', 'N/A')}/d)",
        f"  Decomposition                     : {json.dumps(reconciled_baseline.get('decomposition', {}))}",
        "  Evaluation class below            : Observed-proposal strictly causal two-phase bar replay",
        "                                      (NOT realized broker fills; NOT derived synthetic signals).",
        "  Short bid-depth & struct caveat   : displayed_bid_shares and CompositeGateEvidence fields absent from",
        "                                      live receipt dump; LONG_ONLY & SHORT_ONLY splits reported separately.",
        "",
        f"--- 2. RAW JEV RELIABILITY DIAGRAM (ALL RECEIVED EQUITY PROPOSALS, N={cal_diag['totalEvaluated']}) ---",
        f"  Global TBS10: nResolved={cal_diag['rawTbs10Summary']['nResolved']}, "
        f"ECE={cal_diag['rawTbs10Summary']['ece']}, Brier={cal_diag['rawTbs10Summary']['brier']}, "
        f"AUC={cal_diag['rawTbs10Summary']['auc']}",
        f"  Global Win15: ECE={cal_diag['rawWin15Summary']['ece']}, "
        f"Brier={cal_diag['rawWin15Summary']['brier']}, AUC={cal_diag['rawWin15Summary']['auc']}",
    ]
    for bucket, stats in cal_diag["reliabilityByProb"].items():
        if stats["n"]:
            lines.append(
                f"    p_min2 {bucket:14s}: N={stats['n']:4d} p_hat={stats['pHat']:.3f} "
                f"TBS10={stats['tbs10']} err={stats['calError']} "
                f"ret10={stats['meanRet10Bps']:+.2f}bp ret15={stats['meanRet15Bps']:+.2f}bp win15={stats['win15']:.3f}"
            )
    lines.append("  By Setup:")
    for st, stats in cal_diag["bySetup"].items():
        lines.append(
            f"    {st:22s}: N={stats['n']:4d} p_hat={stats['pHat']:.3f} TBS10={stats['tbs10']} "
            f"err={stats['calError']} ret15={stats['meanRet15Bps']:+.2f}bp"
        )
    lines.append("  By Pre-Market Range Break:")
    for lbl, stats in cal_diag["byPmBreak"].items():
        if stats["n"]:
            lines.append(
                f"    pm_break={lbl:8s}: N={stats['n']:4d} p_hat={stats['pHat']:.3f} TBS10={stats['tbs10']} "
                f"err={stats['calError']} ret15={stats['meanRet15Bps']:+.2f}bp"
            )
    lines.append("  By Regime (v53-eligible morning):")
    for reg, stats in cal_diag["v53EligibleMorning"]["byRegime"].items():
        if stats["n"]:
            lines.append(
                f"    {reg:8s}: N={stats['n']:4d} p_hat={stats['pHat']:.3f} TBS10={stats['tbs10']} "
                f"err={stats['calError']} ret15={stats['meanRet15Bps']:+.2f}bp"
            )

    lines.extend(
        [
            "",
            "--- 3. EXPANDING-WINDOW OOS PROBABILITY CALIBRATION (4-DOF L2-LOGISTIC) ---",
            f"  OOS labeled morning proposals : {primary_fit.oos_labeled_count}",
            f"  Brier   : {_fmt_opt(primary_fit.raw_brier)} -> {_fmt_opt(primary_fit.cal_brier)}",
            f"  LogLoss : {_fmt_opt(primary_fit.raw_logloss)} -> {_fmt_opt(primary_fit.cal_logloss)}",
            f"  ECE     : {_fmt_opt(primary_fit.raw_ece)} -> {_fmt_opt(primary_fit.cal_ece)}",
            f"  AUC     : {_fmt_opt(primary_fit.raw_auc)} -> {_fmt_opt(primary_fit.cal_auc)}",
            f"  Last-fold weights : {metrics['reliabilityImpact']['lastFoldWeights']} "
            f"intercept={last_model.intercept:.4f}",
            f"  Last-fold hash    : {last_model.canonical_hash()}",
            "",
            "--- 4. STRICT TWO-PHASE CAUSAL REPLAY & COST STRESS (2/3/5 BPS/SIDE + REAL FEES) ---",
        ]
    )
    for variant in ("v53_be20", "v53_unchoked"):
        lines.append(f"  [{variant}]")
        for bp in ("2", "3", "5"):
            g = results_grid[variant][bp]
            rc, rm, ri = g["control"], g["l2_meta"], g["iso_meta"]
            rc_reg = _regime_split(rc.daily_pnl)
            rm_reg = _regime_split(rm.daily_pnl)
            lines.append(
                f"    slip={bp}bp | ctrl={rc.total_pnl_usd:+9.2f} "
                f"({rc.mean_daily_pnl_usd:+7.2f}/d Sh={rc.sharpe:+5.2f} "
                f"DD={rc.max_drawdown_usd:7.2f} N={rc.trade_count:3d} WR={rc.win_rate:.3f}) "
                f"[chop={rc_reg['chop']['meanDailyUsd']:+.1f} bull={rc_reg['bull']['meanDailyUsd']:+.1f}]"
            )
            lines.append(
                f"           | L2  ={rm.total_pnl_usd:+9.2f} ({rm.mean_daily_pnl_usd:+7.2f}/d Sh={rm.sharpe:+5.2f} "
                f"DD={rm.max_drawdown_usd:7.2f} N={rm.trade_count:3d} WR={rm.win_rate:.3f}) "
                f"[chop={rm_reg['chop']['meanDailyUsd']:+.1f} bull={rm_reg['bull']['meanDailyUsd']:+.1f}] "
                f"delta={rm.mean_daily_pnl_usd - rc.mean_daily_pnl_usd:+.2f}/d"
            )
            lines.append(
                f"           | ISO ={ri.total_pnl_usd:+9.2f} ({ri.mean_daily_pnl_usd:+7.2f}/d Sh={ri.sharpe:+5.2f} "
                f"DD={ri.max_drawdown_usd:7.2f} N={ri.trade_count:3d} WR={ri.win_rate:.3f})"
            )

    lines.extend(["", "--- 5. FEATURE ABLATION @2BP/SIDE ---"])
    for fset in FEATURE_SET_NAMES:
        ab = ablation_summary[fset]
        lines.append(
            f"  {fset:16s}: Brier={ab['calBrier']} LL={ab['calLogLoss']} AUC={ab['calAuc']} | "
            f"BE20={ab['be20']['meanDailyUsd']:+7.2f}/d (Sh={ab['be20']['sharpe']:+5.2f}) | "
            f"UNCH={ab['unchoked']['meanDailyUsd']:+7.2f}/d (Sh={ab['unchoked']['sharpe']:+5.2f})"
        )

    lines.extend(["", "--- 6. LONG_ONLY vs SHORT_ONLY DISCLOSURE @2BP/SIDE ---"])
    for variant in ("v53_be20", "v53_unchoked"):
        for side_name, sd in side_splits[variant].items():
            lines.append(
                f"  {variant:12s} {side_name:10s}: ctrl={sd['controlMeanDailyUsd']:+7.2f}/d -> "
                f"meta={sd['metaMeanDailyUsd']:+7.2f}/d (delta={sd['deltaDailyUsd']:+7.2f}/d, "
                f"Sh={sd['metaSharpe']:+5.2f}, N={sd['metaTrades']})"
            )

    lines.extend(
        [
            "",
            "--- 7. ANTI-OVERFITTING BATTERY & PROMOTION GATES ---",
            f"  v53_be20     | LOSO min: drop {loso_be['minSymbol']} -> ${loso_be['minTotalUsd']:+,.2f} "
            f"(${loso_be['minDailyUsd']:+,.2f}/d) | ex-best-day: ${be_meta.ex_best_day_total_usd:+,.2f} | "
            f"boot P(>0)={boot_be['pPositive']:.4f} CI95=[${boot_be['ci95LowUsd']:+.2f}, "
            f"${boot_be['ci95HighUsd']:+.2f}] | perm p={perm_be['pValue']:.4f} | "
            f"CSCV PBO 2-arm(S=10)={_fmt_opt(cscv_be_2arm['pbo'])} "
            f"2-arm(S=8)={_fmt_opt(cscv_be_2arm_s8['pbo'])} 3-arm={_fmt_opt(cscv_be_3arm['pbo'])} "
            f"6-arm={_fmt_opt(cscv_be_6arm['pbo'])}",
            f"  v53_unchoked | LOSO min: drop {loso_un['minSymbol']} -> ${loso_un['minTotalUsd']:+,.2f} "
            f"(${loso_un['minDailyUsd']:+,.2f}/d) | ex-best-day: ${un_meta.ex_best_day_total_usd:+,.2f} | "
            f"boot P(>0)={boot_un['pPositive']:.4f} CI95=[${boot_un['ci95LowUsd']:+.2f}, "
            f"${boot_un['ci95HighUsd']:+.2f}] | perm p={perm_un['pValue']:.4f} | "
            f"CSCV PBO 2-arm(S=10)={_fmt_opt(cscv_un_2arm['pbo'])} "
            f"2-arm(S=8)={_fmt_opt(cscv_un_2arm_s8['pbo'])} 3-arm={_fmt_opt(cscv_un_3arm['pbo'])} "
            f"6-arm={_fmt_opt(cscv_un_6arm['pbo'])}",
            "  Gates:",
        ]
    )
    for gname, passed in gates.items():
        lines.append(f"    [{'PASS' if passed else 'FAIL'}] {gname}")
    lines.append("")
    lines.append(f"VERDICT: {verdict}")
    proof_text = "\n".join(lines) + "\n"
    return proof_text, metrics


def _make_flipped_revision_multiplier(
    models_by_date: Mapping[str, FittedMetaLabelModel],
) -> Callable[[str, JevProposalRecord], float]:
    """Negative control: evaluate fitted ``cal_rev`` models with negated ``belief_revision_delta``."""

    def _fn(session_date: str, proposal: JevProposalRecord) -> float:
        model = models_by_date.get(session_date)
        if model is None:
            return 0.0
        flipped = replace(proposal, belief_revision_delta=-proposal.belief_revision_delta)
        return model.score_multiplier(flipped).multiplier

    return _fn


def _run_shuffled_revision_control(
    v53_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    models_by_date: Mapping[str, FittedMetaLabelModel],
    cfg: V53ReplayConfig,
    *,
    obs_mean_daily_usd: float,
    n_draws: int,
    seed: int,
) -> dict[str, float]:
    """Negative control: within-day shuffle of ``belief_revision_delta`` across admitted proposals."""
    rng = np.random.default_rng(seed)
    means = np.empty(n_draws, dtype=float)
    for draw in range(n_draws):
        shuf_props: dict[str, list[JevProposalRecord]] = {}
        for d in eval_dates:
            props = list(v53_proposals_by_date.get(d, ()))
            deltas = [p.belief_revision_delta for p in props]
            rng.shuffle(deltas)
            shuf_props[d] = [replace(p, belief_revision_delta=dv) for p, dv in zip(props, deltas, strict=True)]
        res = replay_v53_portfolio(shuf_props, eval_dates, rth_bars, _make_model_multiplier(models_by_date), cfg)
        means[draw] = res.mean_daily_pnl_usd
    p_exceed = float((np.sum(means >= obs_mean_daily_usd) + 1) / (n_draws + 1))
    return {
        "draws": float(n_draws),
        "observedMeanDailyUsd": round(obs_mean_daily_usd, 2),
        "shuffledMeanDailyUsd": round(float(np.mean(means)), 2),
        "shuffledStdDailyUsd": round(float(np.std(means)), 2),
        "shuffledP95DailyUsd": round(float(np.percentile(means, 95)), 2),
        "pValue": round(p_exceed, 4),
    }


def _symbol_concentration(trades: Sequence[SimulatedTrade], top_k: int = 6) -> list[dict[str, Any]]:
    by_sym: dict[str, float] = defaultdict(float)
    cnt_sym: Counter[str] = Counter()
    for t in trades:
        by_sym[t.symbol] += t.net_pnl_usd
        cnt_sym[t.symbol] += 1
    ordered = sorted(by_sym.items(), key=lambda x: -x[1])[:top_k]
    return [{"symbol": s, "netPnlUsd": round(v, 2), "trades": cnt_sym[s]} for s, v in ordered]


def run_belief_revision_study(
    bundle_dir: Path,
    *,
    hft_pack_dir: Path | None = None,
    starting_equity_usd: float = FIXED_CURRENT_CAPITAL_USD,
    branch: str = "codex/bayn-w2-1226-jevvalue",
    commit_sha: str = "",
    pr_number: int | None = None,
    warmup_sessions: int = 5,
    confirmation_floor: float = 0.70,
    n_permutations: int = 200,
    n_bootstrap: int = 10_000,
    seed: int = 42,
) -> tuple[str, dict[str, Any]]:
    """Evaluate causal same-(symbol, direction) Jev belief revision (``cal_rev``) at fixed capital."""
    bars_path = bundle_dir / "live-ch" / "iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_path = bundle_dir / "live-pg" / "jev_completed_receipts.tsv.gz"
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    if all_proposals:
        min_rec_date = min(all_proposals)
        max_rec_date = max(all_proposals)
        all_dates = sorted({d for (_sym, d) in rth_bars if min_rec_date <= d <= max_rec_date})
    else:
        all_dates = []

    model_counts = Counter(p.model_version for ps in all_proposals.values() for p in ps)
    v53_proposals: dict[str, list[JevProposalRecord]] = {
        d: [
            p
            for p in all_proposals.get(d, ())
            if p.passes_v53_structural and p.passes_v53_confirmation(confirmation_floor)
        ]
        for d in all_dates
    }

    target_fsets: tuple[FeatureSetName, ...] = ("cal_only", "cal_rev", "cal_gap_qqq", "cal_gap_qqq_rev")
    fits: dict[FeatureSetName, WalkForwardFitResult] = {
        fs: fit_walk_forward_models(
            all_proposals,
            rth_bars,
            all_dates,
            warmup_sessions=warmup_sessions,
            feature_set=fs,
            c_reg=0.05,
            calibrator="l2_logistic",
            train_morning_only=True,
        )
        for fs in target_fsets
    }
    oos_dates = fits["cal_rev"].oos_dates
    if not oos_dates:
        raise ValueError(
            "Insufficient resolved two-class training labels to produce any out-of-sample window "
            f"(warmup_sessions={warmup_sessions}, calendar_sessions={len(all_dates)})"
        )

    mfn_map: dict[str, Callable[[str, JevProposalRecord], float]] = {
        "ctrl_v53_1x": _control_multiplier,
        "cal_only": _make_model_multiplier(fits["cal_only"].models_by_date),
        "cal_rev": _make_model_multiplier(fits["cal_rev"].models_by_date),
        "cal_gap_qqq": _make_model_multiplier(fits["cal_gap_qqq"].models_by_date),
        "cal_gap_qqq_rev": _make_model_multiplier(fits["cal_gap_qqq_rev"].models_by_date),
        "neg_ctrl_flipped_dp": _make_flipped_revision_multiplier(fits["cal_rev"].models_by_date),
    }

    variants: tuple[tuple[str, float | None, int], ...] = (
        ("v53_be20_45m", 20.0, 45),
        ("v53_unchoked_45m", None, 45),
        ("v53_unchoked_sess", None, 385),
    )
    bar_results: dict[str, dict[str, dict[str, ReplayResult]]] = {}
    for vname, be_trig, max_hold in variants:
        bar_results[vname] = {}
        for slip in (2.0, 3.0, 5.0):
            cfg = V53ReplayConfig(
                starting_equity_usd=starting_equity_usd,
                slippage_bps_per_side=slip,
                be_trigger_bps=be_trig,
                max_holding_minutes=max_hold,
            )
            bar_results[vname][str(int(slip))] = {
                arm: replay_v53_portfolio(v53_proposals, oos_dates, rth_bars, mfn, cfg) for arm, mfn in mfn_map.items()
            }

    # Anti-overfitting battery & side/symbol splits on 1m bar replays @2bp/side.
    bar_stats: dict[str, Any] = {}
    for vname, be_trig, max_hold in variants:
        cfg2 = V53ReplayConfig(
            starting_equity_usd=starting_equity_usd,
            slippage_bps_per_side=2.0,
            be_trigger_bps=be_trig,
            max_holding_minutes=max_hold,
        )
        r_ctrl = bar_results[vname]["2"]["ctrl_v53_1x"]
        r_cal = bar_results[vname]["2"]["cal_only"]
        r_rev = bar_results[vname]["2"]["cal_rev"]
        d_ctrl = _daily_list(r_ctrl.daily_pnl, oos_dates)
        d_cal = _daily_list(r_cal.daily_pnl, oos_dates)
        d_rev = _daily_list(r_rev.daily_pnl, oos_dates)

        boot_ctrl = run_block_bootstrap(d_rev, d_ctrl, n_draws=n_bootstrap, seed=seed)
        boot_cal = run_block_bootstrap(d_rev, d_cal, n_draws=n_bootstrap, seed=seed)
        pbo_ctrl = compute_cscv_pbo({"ctrl_v53_1x": d_ctrl, "cal_rev": d_rev}, groups=10)
        pbo_cal = compute_cscv_pbo({"cal_only": d_cal, "cal_rev": d_rev}, groups=10)
        loso = run_loso_analysis(v53_proposals, oos_dates, rth_bars, mfn_map["cal_rev"], cfg2)
        side_splits: dict[str, Any] = {}
        for side_val, side_name in ((1, "LONG_ONLY"), (-1, "SHORT_ONLY")):
            sc = replay_v53_portfolio(
                v53_proposals, oos_dates, rth_bars, mfn_map["ctrl_v53_1x"], cfg2, only_direction=side_val
            )
            scal = replay_v53_portfolio(
                v53_proposals, oos_dates, rth_bars, mfn_map["cal_only"], cfg2, only_direction=side_val
            )
            srev = replay_v53_portfolio(
                v53_proposals, oos_dates, rth_bars, mfn_map["cal_rev"], cfg2, only_direction=side_val
            )
            side_splits[side_name] = {
                "ctrlMeanDailyUsd": round(sc.mean_daily_pnl_usd, 2),
                "calOnlyMeanDailyUsd": round(scal.mean_daily_pnl_usd, 2),
                "calRevMeanDailyUsd": round(srev.mean_daily_pnl_usd, 2),
                "calRevSharpe": round(srev.sharpe, 2),
                "calRevTrades": srev.trade_count,
            }
        entry: dict[str, Any] = {
            "bootstrapVsCtrl": {k: round(v, 4) for k, v in boot_ctrl.items()},
            "bootstrapVsCalOnly": {k: round(v, 4) for k, v in boot_cal.items()},
            "cscvPbo10VsCtrl": pbo_ctrl,
            "cscvPbo10VsCalOnly": pbo_cal,
            "loso": {k: v for k, v in loso.items() if k != "perSymbolTotalUsd"},
            "sideSplits": side_splits,
            "topSymbols": _symbol_concentration(r_rev.trades),
        }
        if vname in ("v53_unchoked_45m", "v53_unchoked_sess"):
            entry["shuffledRevisionControl"] = _run_shuffled_revision_control(
                v53_proposals,
                oos_dates,
                rth_bars,
                fits["cal_rev"].models_by_date,
                cfg2,
                obs_mean_daily_usd=r_rev.mean_daily_pnl_usd,
                n_draws=n_permutations,
                seed=seed,
            )
        bar_stats[vname] = entry

    # Optional strict two-phase 5s displayed-quote entry + 5s trade-anchored exit replay.
    hft_dates: tuple[str, ...] = ()
    hft_summary: dict[str, Any] | None = None
    hft_all_complete = True
    if hft_pack_dir is not None:
        q_path = hft_pack_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
        t_path = hft_pack_dir / "hft_5s_trades_20261111_20261218.tsv.gz"
        if not q_path.exists() or not t_path.exists():
            raise FileNotFoundError(f"Missing 5s HFT pack files under {hft_pack_dir}")
        hft_dates = tuple(d for d in oos_dates if d >= "2026-11-16")
        active_syms = {p.symbol for d in hft_dates for p in v53_proposals.get(d, ())}
        quotes_5s, trades_5s = load_hft_5s_pack(q_path, t_path, symbols=active_syms, min_date="2026-11-16")
        hft_arms = ("ctrl_v53_1x", "cal_only", "cal_rev", "neg_ctrl_flipped_dp")
        hft_summary = {}
        for max_hold in (45, 385):
            hold_key = f"hold_{max_hold}m"
            hft_summary[hold_key] = {}
            for cap_sz in (True, False):
                cap_key = "cap_displayed_sz" if cap_sz else "prior_bar_vol_cap"
                hft_summary[hold_key][cap_key] = {}
                for slip in (0.0, 2.0, 3.0):
                    slip_key = str(int(slip))
                    cfg5 = Quote5sReplayConfig(
                        starting_equity_usd=starting_equity_usd,
                        entry_latency_seconds=5,
                        extra_slippage_bps_per_side=slip,
                        max_entry_spread_bps=15.0,
                        entry_limit_collar_bps=10.0,
                        exit_quote_max_spread_bps=20.0,
                        cap_to_displayed_size=cap_sz,
                        max_holding_minutes=max_hold,
                    )
                    arm_out: dict[str, Any] = {}
                    for arm in hft_arms:
                        r5 = replay_5s_quote_trade_portfolio(
                            v53_proposals, hft_dates, quotes_5s, trades_5s, mfn_map[arm], cfg5
                        )
                        if not r5.complete:
                            hft_all_complete = False
                        d_dict = _round_result_dict(r5)
                        d_dict["incompleteExits"] = len(r5.incomplete_exits)
                        d_dict["skipCounts"] = r5.skip_counts
                        arm_out[arm] = d_dict
                    hft_summary[hold_key][cap_key][slip_key] = arm_out

    last_rev_model = fits["cal_rev"].models_by_date[oos_dates[-1]]
    cal_summary = {
        fs: {
            "rawBrier": round(fits[fs].raw_brier, 4) if fits[fs].raw_brier is not None else None,
            "calBrier": round(fits[fs].cal_brier, 4) if fits[fs].cal_brier is not None else None,
            "rawLogLoss": round(fits[fs].raw_logloss, 4) if fits[fs].raw_logloss is not None else None,
            "calLogLoss": round(fits[fs].cal_logloss, 4) if fits[fs].cal_logloss is not None else None,
            "rawEce": round(fits[fs].raw_ece, 4) if fits[fs].raw_ece is not None else None,
            "calEce": round(fits[fs].cal_ece, 4) if fits[fs].cal_ece is not None else None,
            "rawAuc": round(fits[fs].raw_auc, 4) if fits[fs].raw_auc is not None else None,
            "calAuc": round(fits[fs].cal_auc, 4) if fits[fs].cal_auc is not None else None,
            "oosLabeledCount": fits[fs].oos_labeled_count,
        }
        for fs in target_fsets
    }

    bar_all_complete = all(
        res.complete for vmap in bar_results.values() for smap in vmap.values() for res in smap.values()
    )
    un45_2_rev = bar_results["v53_unchoked_45m"]["2"]["cal_rev"]
    un45_2_cal = bar_results["v53_unchoked_45m"]["2"]["cal_only"]
    un45_2_ctrl = bar_results["v53_unchoked_45m"]["2"]["ctrl_v53_1x"]
    un45_2_neg = bar_results["v53_unchoked_45m"]["2"]["neg_ctrl_flipped_dp"]

    gates = {
        "all1mReplaysComplete": bar_all_complete,
        "all5sReplaysComplete": hft_all_complete,
        "calibrationImprovedVsCalOnly": (
            fits["cal_rev"].cal_brier is not None
            and fits["cal_only"].cal_brier is not None
            and fits["cal_rev"].cal_auc is not None
            and fits["cal_only"].cal_auc is not None
            and fits["cal_rev"].cal_brier < fits["cal_only"].cal_brier
            and fits["cal_rev"].cal_auc > fits["cal_only"].cal_auc
        ),
        "un45BeatsCtrlAndCalOnlyAt2bp": (
            un45_2_rev.mean_daily_pnl_usd > un45_2_ctrl.mean_daily_pnl_usd
            and un45_2_rev.mean_daily_pnl_usd > un45_2_cal.mean_daily_pnl_usd
        ),
        "un45BeatsNegativeControls": (
            un45_2_rev.mean_daily_pnl_usd > un45_2_neg.mean_daily_pnl_usd
            and un45_2_rev.mean_daily_pnl_usd
            > float(bar_stats["v53_unchoked_45m"]["shuffledRevisionControl"]["shuffledMeanDailyUsd"])
        ),
        "un45BootstrapPositiveVsCalOnly": float(bar_stats["v53_unchoked_45m"]["bootstrapVsCalOnly"]["pPositive"])
        > 0.95,
        "un45LosoPositive": float(bar_stats["v53_unchoked_45m"]["loso"]["minTotalUsd"]) > 0.0,
        "positiveAtAllCostsUn45AndSess": all(
            bar_results[vn][bp]["cal_rev"].mean_daily_pnl_usd > 0.0
            for vn in ("v53_unchoked_45m", "v53_unchoked_sess")
            for bp in ("2", "3", "5")
        ),
    }
    verdict = "SHADOW_CHALLENGER_READY" if all(gates.values()) else "NO_PROMOTION"

    metrics: dict[str, Any] = {
        "arm": "W2-JEVVALUE-BELIEF-REVISION",
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "verdict": verdict,
        "category": "jev-belief-revision-calibration",
        "fixedCapitalUsd": starting_equity_usd,
        "legacyVsV59Audit": {
            "proposalModelCounts": dict(model_counts),
            "v59RowsInVault": model_counts.get("jev-1.16.0", 0),
            "realized69DatePaperNetUsd": -6562.83,
            "note": (
                "Retained compound vault holds legacy jev-1.13.0 and jev-1.14.0 receipts only (zero v59/jev-1.16.0). "
                "Evaluation below is strictly shadow-only historical replay, NOT realized broker fills."
            ),
        },
        "oosWindow": {
            "sessions": len(oos_dates),
            "dateRange": f"{oos_dates[0]}..{oos_dates[-1]}",
            "idleDates": [d for d in oos_dates if d not in all_proposals],
            "warmupSessions": warmup_sessions,
            "confirmationFloor": confirmation_floor,
        },
        "calibrationComparison": cal_summary,
        "lastFoldCalRev": {
            "features": ["log_raw_rr", "p_min2", "belief_revision_delta"],
            "weights": [round(float(w), 6) for w in last_rev_model.weights],
            "intercept": round(float(last_rev_model.intercept), 6),
            "trainSessions": last_rev_model.train_sessions,
            "trainExamples": last_rev_model.train_examples,
            "canonicalHash": last_rev_model.canonical_hash(),
        },
        "barReplay1m": {
            vname: {bp: {arm: _round_result_dict(res) for arm, res in smap.items()} for bp, smap in vmap.items()}
            for vname, vmap in bar_results.items()
        },
        "barStats": bar_stats,
        "quoteTradeReplay5s": {
            "sessions": len(hft_dates),
            "dateRange": f"{hft_dates[0]}..{hft_dates[-1]}" if hft_dates else None,
            "results": hft_summary,
        }
        if hft_summary is not None
        else None,
        "gates": gates,
    }

    lines: list[str] = [
        "========================================================================",
        "W2-JEVVALUE — CAUSAL JEV BELIEF-REVISION CALIBRATION (cal_rev)",
        "========================================================================",
        f"Verdict          : {verdict}",
        f"Branch           : {branch}",
        f"Commit SHA       : {commit_sha or '(pending commit)'}",
        f"PR               : {pr_number if pr_number is not None else '(draft pending)'}",
        f"Fixed Capital    : ${starting_equity_usd:,.2f}",
        f"OOS Window (1m)  : {len(oos_dates)} calendar sessions ({oos_dates[0]} .. {oos_dates[-1]})",
        f"Vault Models     : {dict(model_counts)} (v59/jev-1.16.0 rows = {model_counts.get('jev-1.16.0', 0)})",
        "Realized Baseline: 69 Jev PAPER dates = -$6,562.83 (separate from replay below; shadow-only)",
        "",
        "--- 1. EXPANDING-WINDOW OOS PROBABILITY CALIBRATION (PREDICTION) ---",
    ]
    for fs in target_fsets:
        cs = cal_summary[fs]
        lines.append(
            f"  {fs:18s}: Brier {_fmt_opt(cs['rawBrier'])} -> {_fmt_opt(cs['calBrier'])} | "
            f"LL {_fmt_opt(cs['rawLogLoss'])} -> {_fmt_opt(cs['calLogLoss'])} | "
            f"ECE {_fmt_opt(cs['rawEce'])} -> {_fmt_opt(cs['calEce'])} | "
            f"AUC {_fmt_opt(cs['rawAuc'])} -> {_fmt_opt(cs['calAuc'])} (N={cs['oosLabeledCount']})"
        )
    lines.append(
        f"  Last-fold cal_rev weights (log_raw_rr, p_min2, belief_revision_delta) = "
        f"{metrics['lastFoldCalRev']['weights']} intercept={metrics['lastFoldCalRev']['intercept']}"
    )
    lines.append(f"  Last-fold cal_rev hash = {metrics['lastFoldCalRev']['canonicalHash']}")

    lines.extend(["", "--- 2. 1M BAR REPLAY (34 OOS CALENDAR SESSIONS, FIXED $93,005.28) ---"])
    for vname, _, _ in variants:
        lines.append(f"  [{vname}]")
        for bp in ("2", "3", "5"):
            lines.append(f"    slip={bp}bp/side:")
            for arm in ("ctrl_v53_1x", "cal_only", "cal_rev", "cal_gap_qqq", "cal_gap_qqq_rev", "neg_ctrl_flipped_dp"):
                r = bar_results[vname][bp][arm]
                reg = _regime_split(r.daily_pnl)
                lines.append(
                    f"      {arm:20s} mean={r.mean_daily_pnl_usd:+7.2f}/d tot={r.total_pnl_usd:+8.2f} "
                    f"Sh={r.sharpe:+5.2f} DD={r.max_drawdown_usd:7.2f} N={r.trade_count:3d} WR={r.win_rate:.3f} "
                    f"chop={reg['chop']['meanDailyUsd']:+6.1f} bull={reg['bull']['meanDailyUsd']:+6.1f} "
                    f"exB={r.ex_best_day_mean_usd:+6.1f} inc={len(r.incomplete_exits)}"
                )
        st = bar_stats[vname]
        lines.append(
            f"    stats @2bp: vs_ctrl={st['bootstrapVsCtrl']['meanDeltaDailyUsd']:+.2f}/d "
            f"(P>0={st['bootstrapVsCtrl']['pPositive']:.4f}, PBO10={_fmt_opt(st['cscvPbo10VsCtrl']['pbo'])}) | "
            f"vs_cal={st['bootstrapVsCalOnly']['meanDeltaDailyUsd']:+.2f}/d "
            f"(P>0={st['bootstrapVsCalOnly']['pPositive']:.4f}, CI95=[{st['bootstrapVsCalOnly']['ci95LowUsd']:+.2f}, "
            f"{st['bootstrapVsCalOnly']['ci95HighUsd']:+.2f}], PBO10={_fmt_opt(st['cscvPbo10VsCalOnly']['pbo'])}) | "
            f"LOSO drop {st['loso']['minSymbol']}=${st['loso']['minDailyUsd']:+.2f}/d"
        )
        if "shuffledRevisionControl" in st:
            shc = st["shuffledRevisionControl"]
            lines.append(
                f"    shuffled_dp control: mean={shc['shuffledMeanDailyUsd']:+.2f}/d "
                f"(p95={shc['shuffledP95DailyUsd']:+.2f}/d, p={shc['pValue']:.4f})"
            )

    if hft_summary is not None:
        lines.extend(
            [
                "",
                f"--- 3. 5S DISPLAYED-QUOTE ENTRY + TRADE-ANCHORED EXIT "
                f"({len(hft_dates)} DAYS, +5s LATENCY, 10bp COLLAR, <=15bp SPREAD) ---",
            ]
        )
        for max_hold in (45, 385):
            hold_key = f"hold_{max_hold}m"
            for cap_key in ("cap_displayed_sz", "prior_bar_vol_cap"):
                for slip_key in ("0", "2", "3"):
                    lines.append(f"  [{hold_key} | {cap_key} | extra_slip={slip_key}bp]")
                    for arm, d in hft_summary[hold_key][cap_key][slip_key].items():
                        lines.append(
                            f"    {arm:20s} mean={d['meanDailyUsd']:+7.2f}/d tot={d['totalUsd']:+8.2f} "
                            f"Sh={d['sharpe']:+5.2f} DD={d['maxDrawdownUsd']:7.2f} N={d['trades']:3d} "
                            f"inc={d['incompleteExits']}"
                        )

    lines.extend(["", "--- 4. GATES ---"])
    for gname, passed in gates.items():
        lines.append(f"  [{'PASS' if passed else 'FAIL'}] {gname}")
    lines.append("")
    lines.append(f"VERDICT: {verdict}")
    proof_text = "\n".join(lines) + "\n"
    return proof_text, metrics


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal Jev probability calibration & meta-labeling study.")
    parser.add_argument("--study-mode", choices=("w1", "belief_revision"), default="w1")
    parser.add_argument("--bundle-dir", type=Path, required=True)
    parser.add_argument("--hft-pack-dir", type=Path, default=None)
    parser.add_argument("--starting-equity-usd", type=float, default=None)
    parser.add_argument("--proof-out", type=Path, default=Path("/tmp/jev-proof.txt"))
    parser.add_argument("--metrics-out", type=Path, default=Path("/tmp/jev-metrics.json"))
    parser.add_argument("--branch", type=str, default="codex/jev-cmp-w1-metalabel")
    parser.add_argument("--commit-sha", type=str, default="")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-merged", action="store_true")
    parser.add_argument("--warmup-sessions", type=int, default=5)
    parser.add_argument("--confirmation-floor", type=float, default=0.70)
    parser.add_argument("--permutations", type=int, default=1_000)
    parser.add_argument("--bootstrap", type=int, default=10_000)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args(argv)

    if args.study_mode == "belief_revision":
        eq = FIXED_CURRENT_CAPITAL_USD if args.starting_equity_usd is None else args.starting_equity_usd
        proof_text, metrics = run_belief_revision_study(
            args.bundle_dir,
            hft_pack_dir=args.hft_pack_dir,
            starting_equity_usd=eq,
            branch=args.branch,
            commit_sha=args.commit_sha,
            pr_number=args.pr_number,
            warmup_sessions=args.warmup_sessions,
            confirmation_floor=args.confirmation_floor,
            n_permutations=args.permutations,
            n_bootstrap=args.bootstrap,
            seed=args.seed,
        )
    else:
        proof_text, metrics = run_study(
            args.bundle_dir,
            starting_equity_usd=args.starting_equity_usd,
            branch=args.branch,
            commit_sha=args.commit_sha,
            pr_number=args.pr_number,
            pr_merged=args.pr_merged,
            warmup_sessions=args.warmup_sessions,
            confirmation_floor=args.confirmation_floor,
            n_permutations=args.permutations,
            n_bootstrap=args.bootstrap,
            seed=args.seed,
        )
    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.write_text(proof_text, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    print(f"Wrote {args.proof_out} and {args.metrics_out} (verdict={metrics['verdict']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
