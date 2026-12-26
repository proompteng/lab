"""Wave 3 Xenon -> Jev System One (``jev-1.16.0``) Final Filter Design & Empirical Study.

Two deliverables in one deterministic, research-only module:

1. **Empirical audit on real vault receipts** (``jev-compound-v1`` + ``jev-hft-pack-v1``,
   zero API spend, zero fabrication):
   - Verifies both immutable vault ``MANIFEST.json`` SHA-256 digests and required members.
   - Audits the exact composition of ``live-pg/jev_completed_receipts.tsv.gz`` (explicitly
     documenting row counts, model versions, and the absence of ``jev-1.16.0`` receipts).
   - Cross-joins real completed prior Jev receipts against Xenon v2d candidates across
     the 34d (``2026-11-02..2026-12-18``) and 23d HFT-5s (``2026-11-16..2026-12-18`` excl.
     ``2026-12-04``) tapes under both ``THEORETICAL_V2D`` and ``BUNDLE_L1_L2T10_L3_G2``.
   - Quantifies coverage, discrimination (``v53_pass``, ``cal_only`` EV logit, individual
     Noul probabilities, ``target_obstructed``, ``intraday_regime``), and basket-hedge
     policy trade-offs (``INDEPENDENT_PER_LEG`` vs ``STRICT_HEDGE_PRESERVING`` vs
     ``NET_CAPPED_HEDGE_PRESERVING``).

2. **Implementation-ready ``bayn.jev.protocol.v59`` System One filter blueprint**:
   - Categorical ``XenonJevCandidateState`` bucketing (zero raw numbers, hashes,
     timestamps, prose instructions, or unrelated macro noise).
   - Exact 12-question single-stage question bank (``noul | choice | score`` only, zero
     ``box``) validated programmatically against ``jaggedness.json`` with 0 violations,
     pairing every Choice with a companion presence/identifiability Noul and enforcing
     option-order neutrality checks.
   - Fail-closed decoder + exact integer-micros (TypeScript BigInt parity) deterministic
     27-cell truth table with ``max`` red-flag aggregation, bimodal Score lower-tail guard
     (``P(0) + P(1) >= 0.35``), and hedge-preserving basket policy.

Research-only module: never modifies live TypeScript, migrations, Argo CD manifests,
Nix config, or credentials, and never places orders or spends API budget.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import random
import re
import subprocess
from collections import Counter, defaultdict
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.jev_metalabel_calibration import (
    JevProposalRecord,
    compute_calibration_diagnostics,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
)
from bayn_research.jev.xenon_execution_parity import (
    CLUSTER_BY_SYMBOL,
    DEFAULT_COMPOUND_VAULT,
    DEFAULT_EQUITY_USD,
    DEFAULT_HFT_VAULT,
    DEFAULT_XENON_POLICY,
    DIAGNOSTICS_KIND,
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HEADLINE_COST_BPS,
    MEGA_CAP_ADV_TIER_SYMBOLS,
    V52_CANDIDATE_SYMBOLS,
    ExecConfig,
    LegExecutionResult,
    SessionData,
    XenonIntradayCorePlanner,
    XenonOpenPos,
    XenonPlannedOrder,
    _build_minute_arrays,
    _causal_open_positions_at,
    _compute_max_dd,
    _compute_net_pnl,
    _compute_sharpe,
    _evaluate_leg_execution,
    _PendingBasketLeg,
    _session_summary,
    _simulate_position_exit,
    _simulate_scheduled_flatten_exit,
    load_iex_sessions,
    load_session_calendar,
    resolve_ex_ante_hft_dates,
    verify_vault_manifest,
)

NY_TZ = ZoneInfo("America/New_York")

ARM_NAME = "XENON_W3_JEV_FILTER_STUDY"
WAVE_NAME = "W3"
BRANCH_NAME = "codex/xenon-w3-jev-filter-study"
VERDICT_SHADOW_REQUIRED = "SHADOW_VALIDATION_REQUIRED"

V59_JEV_MODEL = "jev-1.16.0"
V59_STATE_SCHEMA_VERSION = "bayn.xenon-jev-single-stage-state.v1"
V59_POLICY_SCHEMA_VERSION = "bayn.xenon-jev-single-stage-policy.v1"

SCALE = 1_000_000
HALF_SCALE = 500_000
MAX_SCORE_LEVEL = 4
REPORTING_HALF_STEP = 0.005

DEFAULT_PROOF_OUT = Path("/tmp/xenon-proof.txt")
DEFAULT_METRICS_OUT = Path("/tmp/xenon-metrics.json")

V59_CHART_ASSET_KEY = "chart_xenon_candidate"
V59_SCORE_LEVEL_KEYS: tuple[str, ...] = ("0", "1", "2", "3", "4")

EXPECTED_METRICS_KEYS: tuple[str, ...] = (
    "arm",
    "wave",
    "branch",
    "commitSha",
    "prNumber",
    "prMerged",
    "verdict",
    "receiptOverlapCount",
    "receiptTotalXenonCandidates",
    "jevAdmittedWinRate",
    "jevRejectedWinRate",
    "jevAdmittedMeanBps",
    "jevRejectedMeanBps",
    "jaggednessViolations",
    "questionCount",
    "primitivesUsed",
    "estimatedLatencyMsPerWindow",
    "basketHedgeRule",
    "v59JevFilterBlueprint",
    "keyFindings",
)

# Synchronized with services/bayn/src/jev/single-stage-kernel.ts (SINGLE_STAGE_FORBIDDEN_STATE_KEYS).
FORBIDDEN_STATE_KEYS: frozenset[str] = frozenset(
    {
        "instructions",
        "macroLeadLagRegime",
        "macro",
        "spy_5m",
        "smh_nvda_gap",
        "tlt_qqq_gap",
        "duration_growth_gap",
        "breadth",
        "fomc",
        "fred",
        "bls",
    }
)

JAGGEDNESS_RULES: dict[str, Any] = json.loads(Path(__file__).with_name("jaggedness.json").read_text(encoding="utf-8"))

_HASH_RE = re.compile(JAGGEDNESS_RULES["hash"], re.I)
_INJECTION_RE = re.compile(JAGGEDNESS_RULES["injection"], re.I)
_NUMERIC_RE = re.compile(JAGGEDNESS_RULES["numeric"], re.I)
_QUESTION_RULES: dict[str, re.Pattern[str]] = {
    code: re.compile(pattern, re.I) for code, pattern in JAGGEDNESS_RULES["questions"].items()
}
_QUESTION_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_OPTION_NAME_RE = re.compile(r"^[a-z][a-z_]{0,63}$")
_PNG_B64_RE = re.compile(r"^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$")
_BAD_NOUL_TRUE_RE = re.compile(r"^(?:no|false)\b", re.I)
_BAD_NOUL_FALSE_RE = re.compile(r"^(?:yes|true|not)\b", re.I)

# Exact integer-micros policy thresholds (TypeScript BigInt parity, 1_000_000 == 1.0).
V59_POLICY: dict[str, Any] = {
    "schemaVersion": V59_POLICY_SCHEMA_VERSION,
    "model": V59_JEV_MODEL,
    "stateSchemaVersion": V59_STATE_SCHEMA_VERSION,
    "scale": SCALE,
    "noulNoAtMostMicros": 300_000,
    "noulYesAtLeastMicros": 700_000,
    "redFlagVetoAtLeastMicros": 700_000,
    "chartUnreadableAtMostMicros": 300_000,
    "regimeIdentifiableAtLeastMicros": 700_000,
    "regimeExhaustionRejectAtLeastMicros": 650_000,
    "bimodalLowerTailP0P1RejectAtLeastMicros": 350_000,
    "compositeHighConvictionAtLeastMicros": 650_000,
    "compositeStandardAtLeastMicros": 680_000,
    "compositeCautiousStandardAtLeastMicros": 720_000,
    "choiceOrderDriftMaxAllowed": 0.10,
    "weights": {
        "catalystConfirmed": 25,
        "favorableExcursion": 25,
        "directionalConviction": 15,
        "corridorClarity": 10,
        "tapeQuality": 10,
        "regimeQuality": 10,
        "vwapQuality": 5,
    },
    "netCappedUnhedgedF1MaxEquityFraction": 0.50,
}

V59_CHART_LEGEND: dict[str, str] = {
    "blue_dashed_line": "proposed entry reference price",
    "amber_solid_line": "intraday session VWAP curve",
    "crimson_dashed_line": "exact protective stop invalidation level",
    "emerald_dashed_line": "bounded favorable excursion reference level",
    "blue_shaded_band": "causal signal lookback candle span",
    "directional_arrow": "right margin arrow showing intended trade direction",
}

V59_QUESTION_NAMES: dict[str, str] = {
    "chart_identifiable": "xenon_chart_structure_identifiable",
    "tape_regime": "xenon_tape_regime",
    "vwap_identifiable": "xenon_vwap_context_identifiable",
    "vwap_posture": "xenon_vwap_posture",
    "catalyst_confirmed": "xenon_catalyst_confirmed",
    "favorable_excursion": "xenon_favorable_excursion_likely",
    "exhaustion_chase": "xenon_exhaustion_chase_flag",
    "adverse_reversal": "xenon_adverse_reversal_flag",
    "broken_tape": "xenon_broken_tape_flag",
    "directional_conviction": "xenon_directional_conviction",
    "corridor_clarity": "xenon_corridor_clarity",
    "tape_quality": "xenon_tape_quality",
}

# Every Choice question MUST declare a companion presence/identifiability Noul in the same request.
CHOICE_COMPANION_NOULS: dict[str, str] = {
    V59_QUESTION_NAMES["tape_regime"]: V59_QUESTION_NAMES["chart_identifiable"],
    V59_QUESTION_NAMES["vwap_posture"]: V59_QUESTION_NAMES["vwap_identifiable"],
}

RED_FLAG_NOUL_KEYS: tuple[str, ...] = (
    V59_QUESTION_NAMES["exhaustion_chase"],
    V59_QUESTION_NAMES["adverse_reversal"],
    V59_QUESTION_NAMES["broken_tape"],
)

SCORE_QUESTION_KEYS: tuple[str, ...] = (
    V59_QUESTION_NAMES["directional_conviction"],
    V59_QUESTION_NAMES["corridor_clarity"],
    V59_QUESTION_NAMES["tape_quality"],
)

SleeveFamily = Literal[
    "OPENING_TREND_BASKET",
    "OPENING_MEAN_REVERSION_PAIR",
    "MORNING_EFFICIENCY_OVERLAY",
    "MIDDAY_CONTINUATION_BASKET",
]
BasketRole = Literal["DIRECTIONAL_CORE", "INDEX_ANCHOR", "COUNTER_HEDGE", "NEUTRAL_PAIR_LEG"]
SessionWindow = Literal["MARKET_OPEN", "MORNING_SETTLE", "MIDDAY_SESSION"]
NoulBand = Literal["NO", "UNCERTAIN", "YES"]
BasketHedgeMode = Literal["INDEPENDENT_PER_LEG", "STRICT_HEDGE_PRESERVING", "NET_CAPPED_HEDGE_PRESERVING"]
ConvictionTier = Literal["HIGH_CONVICTION", "STANDARD_CONVICTION", "CAUTIOUS_STANDARD"]


# ---------------------------------------------------------------------------
# 1A. Canonical JSON Hashing, Categorical Bucketing & Request Construction
# ---------------------------------------------------------------------------


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def canonical_hash(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def wire_json(value: Any) -> str:
    # Preserve insertion order so forward vs reversed Choice option probes never collide.
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def wire_order_hash(value: Any) -> str:
    return hashlib.sha256(wire_json({"wireBody": wire_json(value)}).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class XenonFeatureInputs:
    """Numeric Xenon features converted to pure categorical words before calling Jev."""

    symbol: str
    tag: str
    side: Literal["LONG", "SHORT"]
    raw_signal_value: float
    atr10_bps: float
    vol_scale: float
    dvol10_usd: float
    tob_usd: float
    spread_bps: float
    wide_recovered: bool
    stop_bps: int


@dataclass(frozen=True)
class PreparedV59Request:
    request: dict[str, Any]
    canonical_hash: str
    wire_body: str
    wire_order_hash: str
    question_count: int


@dataclass(frozen=True)
class JaggednessIssue:
    code: str
    path: str
    detail: str


def map_xenon_tag_to_semantics(tag: str) -> tuple[SleeveFamily, BasketRole, SessionWindow]:
    mapping: dict[str, tuple[SleeveFamily, BasketRole, SessionWindow]] = {
        "F1_DIR_SEMI": ("OPENING_TREND_BASKET", "DIRECTIONAL_CORE", "MARKET_OPEN"),
        "F1_DIR_ETF": ("OPENING_TREND_BASKET", "INDEX_ANCHOR", "MARKET_OPEN"),
        "F1_MEGA_HEDGE": ("OPENING_TREND_BASKET", "COUNTER_HEDGE", "MARKET_OPEN"),
        "F3_W1A_L": ("OPENING_MEAN_REVERSION_PAIR", "NEUTRAL_PAIR_LEG", "MARKET_OPEN"),
        "F3_W1A_S": ("OPENING_MEAN_REVERSION_PAIR", "NEUTRAL_PAIR_LEG", "MARKET_OPEN"),
        "F3_W1B_ETF": ("MORNING_EFFICIENCY_OVERLAY", "INDEX_ANCHOR", "MORNING_SETTLE"),
        "P2_MID_SEMI": ("MIDDAY_CONTINUATION_BASKET", "DIRECTIONAL_CORE", "MIDDAY_SESSION"),
        "P2_MID_ETF": ("MIDDAY_CONTINUATION_BASKET", "INDEX_ANCHOR", "MIDDAY_SESSION"),
    }
    if tag not in mapping:
        raise ValueError(f"Unknown Xenon order tag: {tag!r}")
    return mapping[tag]


def bucket_signal_strength(sleeve_family: SleeveFamily, raw_signal_value: float) -> str:
    mag = abs(raw_signal_value)
    if sleeve_family == "OPENING_TREND_BASKET":
        return "MODEST" if mag < 20.0 else "MODERATE" if mag < 40.0 else "STRONG" if mag < 80.0 else "EXTREME"
    if sleeve_family == "OPENING_MEAN_REVERSION_PAIR":
        return "MODEST" if mag < 0.35 else "MODERATE" if mag < 0.60 else "STRONG" if mag < 0.85 else "EXTREME"
    if sleeve_family == "MORNING_EFFICIENCY_OVERLAY":
        return "MODEST" if mag < 0.10 else "MODERATE" if mag < 0.25 else "STRONG" if mag < 0.45 else "EXTREME"
    return "MODEST" if mag < 8.0 else "MODERATE" if mag < 20.0 else "STRONG" if mag < 45.0 else "EXTREME"


def bucket_volatility_regime(atr10_bps: float, vol_scale: float) -> str:
    if atr10_bps < 180.0 and vol_scale >= 0.95:
        return "CALM"
    if atr10_bps < 280.0:
        return "NORMAL"
    if atr10_bps < 400.0:
        return "ELEVATED"
    return "STRETCHED"


def bucket_liquidity_tier(symbol: str, dvol10_usd: float, tob_usd: float) -> str:
    if symbol in MEGA_CAP_ADV_TIER_SYMBOLS and dvol10_usd >= 200_000_000.0 and tob_usd >= 30_000.0:
        return "DEEP_MEGA_CAP"
    if symbol in MEGA_CAP_ADV_TIER_SYMBOLS and tob_usd >= 15_000.0:
        return "STANDARD_LIQUID"
    return "THIN_SPARSE"


def bucket_spread_condition(spread_bps: float, wide_recovered: bool) -> str:
    if wide_recovered or spread_bps > 5.0:
        return "WIDE_RECOVERED"
    if spread_bps <= 1.5:
        return "TIGHT"
    return "NORMAL"


def bucket_stop_width(stop_bps: int) -> str:
    return "MODERATE" if stop_bps <= 175 else "WIDE"


def build_xenon_candidate_state(inp: XenonFeatureInputs) -> dict[str, Any]:
    sleeve_family, basket_role, session_window = map_xenon_tag_to_semantics(inp.tag)
    cluster = CLUSTER_BY_SYMBOL.get(inp.symbol, "OTHER")
    return {
        "symbol": inp.symbol,
        "legend": dict(V59_CHART_LEGEND),
        "chart": V59_CHART_ASSET_KEY,
        "candidate": {
            "direction": inp.side,
            "sectorCluster": cluster,
            "sleeveFamily": sleeve_family,
            "basketRole": basket_role,
            "sessionWindow": session_window,
            "signalStrengthBucket": bucket_signal_strength(sleeve_family, inp.raw_signal_value),
            "volatilityRegime": bucket_volatility_regime(inp.atr10_bps, inp.vol_scale),
            "liquidityTier": bucket_liquidity_tier(inp.symbol, inp.dvol10_usd, inp.tob_usd),
            "spreadCondition": bucket_spread_condition(inp.spread_bps, inp.wide_recovered),
            "stopWidthBucket": bucket_stop_width(inp.stop_bps),
        },
    }


def _build_v59_questions(side: Literal["LONG", "SHORT"], *, reverse_choice: bool) -> dict[str, Any]:
    chart_ref = "`chart`"
    cand_ref = "`candidate`"
    dir_phrase = "upward long" if side == "LONG" else "downward short"
    regime_criteria: dict[str, dict[str, Any]] = {
        "orderly_directional": {
            "what": "Steady directional candle bodies stepping cleanly with shallow pullbacks",
            "not_for": "Sideways overlapping bars trapped inside a narrow horizontal shelf",
            "examples": ["Series of crisp green bodies stepping steadily upward with mild dips"],
        },
        "tight_compression": {
            "what": "Narrow compact candle bodies clustering tightly around a flat equilibrium zone",
            "not_for": "Wide vertical bars accelerating strongly away from recent range bounds",
            "examples": ["Row of small overlapping bodies hugging a flat central band"],
        },
        "erratic_whipsaw": {
            "what": "Alternating opposing candle bodies with tall shadows crossing back repeatedly",
            "not_for": "Smooth directional progression holding firmly on one side of VWAP",
            "examples": ["Tall green bar followed immediately by tall red engulfing wick"],
        },
        "climactic_exhaustion": {
            "what": "Steep extended thrust stalling on oversized climactic volume with rejection wicks",
            "not_for": "Early calm expansion with modest balanced candle bodies",
            "examples": ["Oversized vertical spike printing a long opposing rejection tail"],
        },
    }
    vwap_criteria: dict[str, dict[str, Any]] = {
        "aligned_favorable": {
            "what": "Recent candles hold steadily on the favorable side of the amber VWAP curve",
            "not_for": "Candles slicing repeatedly across the amber VWAP curve in both directions",
            "examples": ["Pullbacks find defense along the amber curve while closes stay aligned"],
        },
        "aligned_adverse": {
            "what": "Recent candles hold steadily on the adverse side of the amber VWAP curve",
            "not_for": "Candles reclaiming the favorable side with sustained directional closes",
            "examples": ["Counter moves stall at the amber curve away from the intended arrow"],
        },
        "pinned_neutral": {
            "what": "Small compact candle bodies hug directly along the amber VWAP curve",
            "not_for": "Wide erratic swings stretching sharply far from the amber curve",
            "examples": ["Flat cluster of narrow candles resting straight across the amber line"],
        },
        "slicing_whipsaw": {
            "what": "Large alternating candles whip aggressively across the amber VWAP curve",
            "not_for": "Clean single-side separation respecting the amber VWAP curve",
            "examples": ["Wide opposing bars crossing the amber line without holding ground"],
        },
    }

    if reverse_choice:
        regime_criteria = dict(reversed(list(regime_criteria.items())))
        vwap_criteria = dict(reversed(list(vwap_criteria.items())))

    return {
        V59_QUESTION_NAMES["chart_identifiable"]: {
            "type": "noul",
            "instructions": {
                "question": f"Does {chart_ref} show a clear readable candle structure across recent bars?",
                "inspect": [chart_ref],
            },
            "criteria": {
                "true": "Recent bars show distinct readable bodies with coherent volume participation",
                "false": "Flat single-tick dashes with erratic gap prints obscure the candle structure",
            },
        },
        V59_QUESTION_NAMES["tape_regime"]: {
            "type": "choice",
            "instructions": {
                "question": f"Which tape regime best fits the latest completed candles in {chart_ref}?",
                "inspect": [chart_ref],
            },
            "criteria": regime_criteria,
        },
        V59_QUESTION_NAMES["vwap_identifiable"]: {
            "type": "noul",
            "instructions": {
                "question": f"Is the amber VWAP curve clearly visible relative to candles in {chart_ref}?",
                "inspect": [chart_ref],
            },
            "criteria": {
                "true": "The solid amber line appears cleanly with readable separation from nearby bars",
                "false": "The amber line is clipped, missing, buried inside flat zero-range ticks",
            },
        },
        V59_QUESTION_NAMES["vwap_posture"]: {
            "type": "choice",
            "instructions": {
                "question": (
                    f"Which VWAP posture best fits the latest candles relative to the amber curve in {chart_ref}?"
                ),
                "inspect": [chart_ref, cand_ref],
            },
            "criteria": vwap_criteria,
        },
        V59_QUESTION_NAMES["catalyst_confirmed"]: {
            "type": "noul",
            "instructions": {
                "question": (
                    f"In {chart_ref}, do the latest completed candles confirm the {dir_phrase} sleeve thesis in "
                    f"{cand_ref}?"
                ),
                "inspect": [chart_ref, cand_ref],
            },
            "criteria": {
                "true": (
                    f"Completed candles show clear directional follow-through matching the {dir_phrase} arrow with "
                    "intact structure"
                ),
                "false": (
                    "Completed candles stall sideways, print adverse rejection wicks, push toward the crimson "
                    "dashed line"
                ),
            },
        },
        V59_QUESTION_NAMES["favorable_excursion"]: {
            "type": "noul",
            "instructions": {
                "question": (
                    f"In {chart_ref}, is price likely to touch the emerald dashed line ahead of the crimson "
                    "dashed line?"
                ),
                "inspect": [chart_ref, cand_ref],
                "focus": (
                    f"Judge whether visible {dir_phrase} pressure favors hitting the emerald dashed line ahead of "
                    "the crimson line."
                ),
            },
            "criteria": {
                "true": (
                    f"Active {dir_phrase} momentum with clean visual corridor favors reaching the emerald dashed line "
                    "ahead of the crimson line"
                ),
                "false": (
                    "The crimson dashed line sits inside ordinary candle chop while heavy opposing bars block the "
                    "emerald line"
                ),
            },
        },
        V59_QUESTION_NAMES["exhaustion_chase"]: {
            "type": "noul",
            "instructions": {
                "question": f"In {chart_ref}, is this {dir_phrase} entry chasing an exhausted vertical spike?",
                "inspect": [chart_ref],
            },
            "criteria": {
                "true": (
                    "Latest candle displays an oversized climactic vertical thrust with stalling wicks near "
                    "opposing highs"
                ),
                "false": "Entry sits calmly inside an orderly swing with controlled bodies leaving open space ahead",
            },
        },
        V59_QUESTION_NAMES["adverse_reversal"]: {
            "type": "noul",
            "instructions": {
                "question": (
                    f"In {chart_ref}, do recent candles display forceful opposing rejection against the "
                    f"{dir_phrase} arrow?"
                ),
                "inspect": [chart_ref],
            },
            "criteria": {
                "true": (
                    "Prominent long opposing wicks with engulfing counter bodies push firmly against the intended arrow"
                ),
                "false": "Candles hold calm balanced shadows progressing cleanly along the intended arrow direction",
            },
        },
        V59_QUESTION_NAMES["broken_tape"]: {
            "type": "noul",
            "instructions": {
                "question": f"In {chart_ref}, does the tape show severe thin-print gaps across recent candles?",
                "inspect": [chart_ref],
            },
            "criteria": {
                "true": "Repeated missing bars, flat tick dashes, isolated vertical jump prints dominate the window",
                "false": "Continuous liquid candle bars with steady active volume histogram fill the window",
            },
        },
        V59_QUESTION_NAMES["directional_conviction"]: {
            "type": "score",
            "instructions": {
                "question": (
                    f"In {chart_ref}, how decisive is recent candle follow-through along the {dir_phrase} arrow?"
                ),
                "inspect": [chart_ref],
            },
            "criteria": [
                {
                    "what": "Forceful counter-directional candle driving sharply toward the crimson dashed line",
                    "examples": ["Full opposing body engulfing the blue shaded span"],
                },
                {
                    "what": "Stalled tiny doji bodies with long adverse wicks showing weak direction",
                    "examples": ["Spinning top candles pinned flat beside the blue dashed line"],
                },
                {
                    "what": "Tentative modest single bar nudging along the arrow inside overlapping shadows",
                    "examples": ["Small directional body sitting inside the neighboring wick range"],
                },
                {
                    "what": "Steady consecutive directional closes pressing smoothly toward the emerald line",
                    "examples": ["Back-to-back clean bodies stepping away from the shaded span"],
                },
                {
                    "what": "Decisive full-body directional expansion accelerating cleanly on firm volume",
                    "examples": ["Strong marubozu-style bars expanding sharply toward the emerald line"],
                },
            ],
        },
        V59_QUESTION_NAMES["corridor_clarity"]: {
            "type": "score",
            "instructions": {
                "question": f"In {chart_ref}, how unobstructed is the chart corridor toward the emerald dashed line?",
                "inspect": [chart_ref],
            },
            "criteria": [
                {
                    "what": "Dense wall of prior candle bodies sitting immediately beside the blue dashed line",
                    "examples": ["Heavy congestion block occupying the entire visible corridor"],
                },
                {
                    "what": "Prominent opposing swing ledge blocking the nearer stretch toward the emerald line",
                    "examples": ["Tall rejection cluster sitting directly in front of the entry line"],
                },
                {
                    "what": "Single moderate pause shelf sitting midway along the path to the emerald line",
                    "examples": ["Brief sideways cluster visible partway toward the emerald line"],
                },
                {
                    "what": "Mostly open visual corridor interrupted only by isolated thin wicks",
                    "examples": ["Clean vertical space with a stray single wick tip"],
                },
                {
                    "what": "Completely open air with zero opposing bodies visible along the corridor",
                    "examples": ["Uncontested whitespace spanning cleanly toward the emerald dashed line"],
                },
            ],
        },
        V59_QUESTION_NAMES["tape_quality"]: {
            "type": "score",
            "instructions": {
                "question": f"In {chart_ref}, how liquid is the candle tape readability across the visible window?",
                "inspect": [chart_ref],
            },
            "criteria": [
                {
                    "what": "Broken sparse tape with severe print gaps alongside flat tick dashes",
                    "examples": ["Isolated horizontal dashes separated by sudden vertical jumps"],
                },
                {
                    "what": "Thin choppy tape dominated by wide erratic shadows obscuring bodies",
                    "examples": ["Tiny bodies buried inside wildly swinging opposing wicks"],
                },
                {
                    "what": "Readable intraday tape showing occasional noisy wick spikes",
                    "examples": ["Mostly continuous candles with sporadic wide shadows"],
                },
                {
                    "what": "Smooth liquid candles displaying clean body progression with balanced wicks",
                    "examples": ["Continuous overlapping bodies forming orderly swing pivots"],
                },
                {
                    "what": "Institutional liquid tape with razor-sharp bodies alongside steady confirming volume",
                    "examples": ["Uniformly filled candles with persistent active volume bars"],
                },
            ],
        },
    }


def build_v59_xenon_jev_request(
    inp: XenonFeatureInputs,
    *,
    png_base64: str,
    reverse_choice_options: bool = False,
) -> PreparedV59Request:
    request: dict[str, Any] = {
        "model": V59_JEV_MODEL,
        "state": build_xenon_candidate_state(inp),
        "questions": _build_v59_questions(inp.side, reverse_choice=reverse_choice_options),
        "assets": {
            V59_CHART_ASSET_KEY: {
                "type": "image",
                "format": "png",
                "data_base64": png_base64,
            }
        },
    }
    issues = lint_v59_xenon_jev_request(request)
    if issues:
        raise ValueError(f"v59 Xenon Jev request failed jaggedness lint: {issues}")
    return PreparedV59Request(
        request=request,
        canonical_hash=canonical_hash(request),
        wire_body=wire_json(request),
        wire_order_hash=wire_order_hash(request),
        question_count=len(request["questions"]),
    )


def reverse_v59_choice_options(request: Mapping[str, Any]) -> PreparedV59Request:
    questions: dict[str, Any] = {}
    for qname, qdef in request["questions"].items():
        if isinstance(qdef, Mapping) and qdef.get("type") == "choice":
            questions[qname] = {
                "type": "choice",
                "instructions": qdef["instructions"],
                "criteria": dict(reversed(list(qdef["criteria"].items()))),
            }
        else:
            questions[qname] = qdef
    next_req: dict[str, Any] = {
        "model": request["model"],
        "state": request["state"],
        "questions": questions,
        "assets": request["assets"],
    }
    issues = lint_v59_xenon_jev_request(next_req)
    if issues:
        raise ValueError(f"Reversed v59 request failed jaggedness lint: {issues}")
    return PreparedV59Request(
        request=next_req,
        canonical_hash=canonical_hash(next_req),
        wire_body=wire_json(next_req),
        wire_order_hash=wire_order_hash(next_req),
        question_count=len(next_req["questions"]),
    )


def _check_state_value(value: Any, path: str, issues: list[JaggednessIssue], state_strings: set[str]) -> None:
    if isinstance(value, list):
        if len(value) > 12:
            issues.append(JaggednessIssue("state_size", path, "State array length exceeds 12"))
        for idx, child in enumerate(value):
            _check_state_value(child, f"{path}[{idx}]", issues, state_strings)
        return
    if isinstance(value, dict):
        for k, child in value.items():
            if not isinstance(k, str):
                issues.append(JaggednessIssue("state", path, "Non-string state key"))
                continue
            if k in FORBIDDEN_STATE_KEYS:
                issues.append(JaggednessIssue("forbidden_state_key", f"{path}.{k}", f"Forbidden state key: {k}"))
            if _HASH_RE.search(k):
                issues.append(JaggednessIssue("hash", f"{path}.{k}", "Hash-like token in state key"))
            if _NUMERIC_RE.search(k):
                issues.append(JaggednessIssue("numeric_state", f"{path}.{k}", "Numeric token in state key"))
            _check_state_value(child, f"{path}.{k}", issues, state_strings)
        return
    if isinstance(value, str):
        if not value.strip():
            issues.append(JaggednessIssue("state", path, "Empty string in state"))
            return
        state_strings.add(value)
        if _HASH_RE.search(value):
            issues.append(JaggednessIssue("hash", path, f"Hash-like string in state: {value}"))
        if _INJECTION_RE.search(value):
            issues.append(JaggednessIssue("injection", path, "Injection-like string in state"))
        if _NUMERIC_RE.search(value):
            issues.append(JaggednessIssue("numeric_state", path, f"Numeric literal in state: {value}"))
        return
    if not isinstance(value, bool):
        issues.append(JaggednessIssue("numeric_state", path, f"Non-semantic primitive type: {type(value).__name__}"))


def _check_question_text(text: str, path: str, *, check_compound: bool, issues: list[JaggednessIssue]) -> None:
    if _HASH_RE.search(text):
        issues.append(JaggednessIssue("hash", path, f"Hash-like token in text: {text}"))
    if _INJECTION_RE.search(text):
        issues.append(JaggednessIssue("injection", path, "Injection pattern detected"))
    if check_compound and _QUESTION_RULES["compound"].search(text):
        issues.append(JaggednessIssue("compound", path, f"Compound phrasing: {text}"))
    for code in ("arithmetic", "time", "indirection", "generation", "choice_order"):
        if _QUESTION_RULES[code].search(text):
            issues.append(JaggednessIssue(code, path, f"Matched {code} rule: {text}"))


def lint_v59_xenon_jev_request(request: Any) -> list[JaggednessIssue]:
    """Full Python parity port of ``lintV55JevRequest`` + companion presence Noul enforcement."""
    issues: list[JaggednessIssue] = []
    if not isinstance(request, Mapping):
        return [JaggednessIssue("request", "$", "Request must be a JSON object")]
    if request.get("model") != V59_JEV_MODEL:
        issues.append(JaggednessIssue("model", "$.model", f"Expected pinned model {V59_JEV_MODEL}"))
    extra_keys = set(request.keys()) - {"model", "state", "questions", "assets"}
    if extra_keys:
        issues.append(JaggednessIssue("request", "$", f"Unexpected top-level keys: {sorted(extra_keys)}"))
    if len(wire_json(request).encode("utf-8")) > 128_000:
        issues.append(JaggednessIssue("payload", "$", "Payload exceeds 128000 bytes"))

    state = request.get("state")
    state_strings: set[str] = set()
    if not isinstance(state, dict) or not state:
        issues.append(JaggednessIssue("state", "$.state", "State must be a non-empty object"))
    else:
        if len(wire_json(state).encode("utf-8")) > 4096:
            issues.append(JaggednessIssue("state_size", "$.state", "State exceeds 4096 bytes"))
        _check_state_value(state, "$.state", issues, state_strings)

    assets = request.get("assets")
    if not isinstance(assets, dict) or len(assets) != 1:
        issues.append(JaggednessIssue("assets", "$.assets", "v59 requires exactly 1 referenced PNG asset"))
    else:
        for asset_key, asset_val in assets.items():
            if asset_key not in state_strings:
                issues.append(JaggednessIssue("assets", f"$.assets.{asset_key}", "Asset key not referenced in state"))
            if (
                not isinstance(asset_val, Mapping)
                or asset_val.get("type") != "image"
                or asset_val.get("format") != "png"
                or not isinstance(asset_val.get("data_base64"), str)
                or not _PNG_B64_RE.fullmatch(asset_val["data_base64"])
                or len(asset_val["data_base64"]) % 4 != 0
            ):
                issues.append(JaggednessIssue("assets", f"$.assets.{asset_key}", "Invalid PNG base64 asset"))

    questions = request.get("questions")
    if not isinstance(questions, Mapping) or not (1 <= len(questions) <= 32):
        issues.append(JaggednessIssue("question_count", "$.questions", "Question count must be in 1..32"))
        return issues

    seen_prompts: set[str] = set()
    noul_names: set[str] = set()
    choice_names: list[str] = []

    for name, raw_q in questions.items():
        q_path = f"$.questions.{name}"
        if not isinstance(name, str) or not _QUESTION_NAME_RE.fullmatch(name):
            issues.append(JaggednessIssue("question", q_path, f"Invalid question name: {name!r}"))
        if not isinstance(raw_q, Mapping):
            issues.append(JaggednessIssue("question", q_path, "Question must be an object"))
            continue
        kind = raw_q.get("type")
        if kind == "box":
            issues.append(JaggednessIssue("box_forbidden", q_path, "v59 forbids Box questions"))
            continue

        inst = raw_q.get("instructions")
        prompt_text = ""
        if isinstance(inst, str):
            prompt_text = inst.strip()
            _check_question_text(prompt_text, f"{q_path}.instructions", check_compound=True, issues=issues)
        elif isinstance(inst, Mapping):
            q_text = inst.get("question", "")
            if not isinstance(q_text, str) or not q_text.strip():
                issues.append(JaggednessIssue("literal", f"{q_path}.instructions.question", "Missing question text"))
            else:
                prompt_text = q_text.strip()
                _check_question_text(prompt_text, f"{q_path}.instructions.question", check_compound=True, issues=issues)
            focus = inst.get("focus")
            if isinstance(focus, str):
                _check_question_text(focus, f"{q_path}.instructions.focus", check_compound=True, issues=issues)
        else:
            issues.append(JaggednessIssue("literal", f"{q_path}.instructions", "Invalid instructions"))

        if not prompt_text or len(prompt_text) > 240:
            issues.append(JaggednessIssue("literal", f"{q_path}.instructions", "Prompt empty or > 240 chars"))
        norm_p = prompt_text.lower()
        if norm_p in seen_prompts:
            issues.append(JaggednessIssue("literal", f"{q_path}.instructions", "Duplicate question prompt"))
        seen_prompts.add(norm_p)

        criteria = raw_q.get("criteria")
        if kind == "noul":
            noul_names.add(name)
            if not isinstance(criteria, Mapping) or set(criteria.keys()) != {"true", "false"}:
                issues.append(JaggednessIssue("polarity", f"{q_path}.criteria", "Noul requires {true, false}"))
                continue
            t_val = str(criteria["true"]).strip() if isinstance(criteria["true"], str) else ""
            f_val = str(criteria["false"]).strip() if isinstance(criteria["false"], str) else ""
            if not t_val or not f_val or _BAD_NOUL_TRUE_RE.match(t_val) or _BAD_NOUL_FALSE_RE.match(f_val):
                issues.append(JaggednessIssue("polarity", f"{q_path}.criteria", "Invalid or bare-negation Noul"))
            _check_question_text(t_val, f"{q_path}.criteria.true", check_compound=False, issues=issues)
            _check_question_text(f_val, f"{q_path}.criteria.false", check_compound=False, issues=issues)
        elif kind == "choice":
            choice_names.append(name)
            if not isinstance(criteria, Mapping) or not (2 <= len(criteria) <= 8):
                issues.append(JaggednessIssue("choice_order", f"{q_path}.criteria", "Choice requires 2..8 options"))
                continue
            seen_whats: set[str] = set()
            for opt_key, opt_val in criteria.items():
                if (
                    not isinstance(opt_key, str)
                    or not _OPTION_NAME_RE.fullmatch(opt_key)
                    or opt_key in {"first", "second", "last"}
                ):
                    issues.append(
                        JaggednessIssue("choice_order", f"{q_path}.criteria.{opt_key}", f"Invalid option {opt_key!r}")
                    )
                if not isinstance(opt_val, Mapping):
                    issues.append(JaggednessIssue("criteria", f"{q_path}.criteria.{opt_key}", "Need {what, not_for}"))
                    continue
                what = str(opt_val.get("what", "")).strip()
                not_for = str(opt_val.get("not_for", "")).strip()
                if not what or not not_for:
                    issues.append(JaggednessIssue("criteria", f"{q_path}.criteria.{opt_key}", "Missing what/not_for"))
                _check_question_text(what, f"{q_path}.criteria.{opt_key}.what", check_compound=False, issues=issues)
                _check_question_text(
                    not_for, f"{q_path}.criteria.{opt_key}.not_for", check_compound=False, issues=issues
                )
                seen_whats.add(what.lower())
                exs = opt_val.get("examples")
                if isinstance(exs, list):
                    for idx, ex in enumerate(exs):
                        if isinstance(ex, str):
                            _check_question_text(
                                ex,
                                f"{q_path}.criteria.{opt_key}.examples[{idx}]",
                                check_compound=False,
                                issues=issues,
                            )
            if len(seen_whats) != len(criteria):
                issues.append(JaggednessIssue("criteria", f"{q_path}.criteria", "Duplicate choice descriptions"))
        elif kind == "score":
            if not isinstance(criteria, list) or len(criteria) != 5:
                issues.append(JaggednessIssue("score_levels", f"{q_path}.criteria", "Score requires 5 levels"))
                continue
            seen_levels: set[str] = set()
            for idx, item in enumerate(criteria):
                if not isinstance(item, Mapping):
                    issues.append(JaggednessIssue("criteria", f"{q_path}.criteria[{idx}]", "Need {what, examples}"))
                    continue
                what = str(item.get("what", "")).strip()
                if not what:
                    issues.append(JaggednessIssue("criteria", f"{q_path}.criteria[{idx}].what", "Missing level what"))
                _check_question_text(what, f"{q_path}.criteria[{idx}].what", check_compound=False, issues=issues)
                seen_levels.add(what.lower())
                exs = item.get("examples")
                if not isinstance(exs, list) or len(exs) == 0:
                    issues.append(JaggednessIssue("criteria", f"{q_path}.criteria[{idx}].examples", "Need examples"))
                else:
                    for j, ex in enumerate(exs):
                        if isinstance(ex, str):
                            _check_question_text(
                                ex, f"{q_path}.criteria[{idx}].examples[{j}]", check_compound=False, issues=issues
                            )
            if len(seen_levels) != 5:
                issues.append(JaggednessIssue("criteria", f"{q_path}.criteria", "Duplicate score level descriptions"))
        else:
            issues.append(JaggednessIssue("kind", f"{q_path}.type", f"Unsupported question type: {kind!r}"))

    # Enforce companion presence/identifiability Noul for every Choice question.
    for cname in choice_names:
        companion = CHOICE_COMPANION_NOULS.get(cname)
        if companion is None or companion not in noul_names:
            issues.append(
                JaggednessIssue(
                    "missing_companion_noul",
                    f"$.questions.{cname}",
                    f"Choice {cname} lacks companion presence/identifiability Noul in same request",
                )
            )
    return issues


# ---------------------------------------------------------------------------
# 1B. Fail-Closed Decoder, Exact Integer Truth Table & Hedge-Preserving Policy
# ---------------------------------------------------------------------------


class V59ContractError(ValueError):
    """Fail-closed contract violation on a Jev response or payload."""


def _is_unit_prob(value: Any) -> bool:
    return (
        isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and 0.0 <= value <= 1.0
    )


def probabilities_match_unit_mass(probs: Sequence[float]) -> bool:
    if not probs:
        return False
    lower = 0.0
    upper = 0.0
    for p in probs:
        if not _is_unit_prob(p):
            return False
        lower += max(0.0, p - REPORTING_HALF_STEP)
        upper += min(1.0, p + REPORTING_HALF_STEP)
    return lower <= 1.0 + 1e-9 and upper >= 1.0 - 1e-9


def choice_matches_argmax(choice: str, probs: Mapping[str, float]) -> bool:
    if not probs or choice not in probs or not _is_unit_prob(probs[choice]):
        return False
    mx = max(probs.values())
    return mx - probs[choice] <= 1e-12


def score_matches_probabilities(score: float, probs: Mapping[str, float]) -> bool:
    if not (
        isinstance(score, (int, float))
        and not isinstance(score, bool)
        and math.isfinite(score)
        and 0.0 <= float(score) <= 4.0
    ):
        return False
    if set(probs.keys()) != set(V59_SCORE_LEVEL_KEYS):
        return False
    if not all(_is_unit_prob(probs[k]) for k in V59_SCORE_LEVEL_KEYS):
        return False
    levels = [
        (int(k), max(0.0, probs[k] - REPORTING_HALF_STEP), min(1.0, probs[k] + REPORTING_HALF_STEP))
        for k in V59_SCORE_LEVEL_KEYS
    ]
    lower_mass = sum(lo for _, lo, _ in levels)
    lower_mean = sum(lv * lo for lv, lo, _ in levels)

    def _bound(ordered: Sequence[tuple[int, float, float]]) -> float:
        rem = 1.0 - lower_mass
        mean = lower_mean
        for lv, lo, hi in ordered:
            mass = min(rem, hi - lo)
            mean += lv * mass
            rem -= mass
        return mean

    return (
        _bound(levels) - REPORTING_HALF_STEP - 1e-9
        <= score
        <= _bound(list(reversed(levels))) + REPORTING_HALF_STEP + 1e-9
    )


def decode_v59_jev_response(request: Mapping[str, Any], raw_response: Any) -> Mapping[str, Any]:
    """Request-aware fail-closed decoder matching ``decodeV55JevResponse`` invariants."""
    if not isinstance(raw_response, Mapping):
        raise V59ContractError("Response must be a JSON object")
    if raw_response.get("model") != request.get("model") or raw_response.get("model") != V59_JEV_MODEL:
        raise V59ContractError(f"Model mismatch: expected {V59_JEV_MODEL}")
    usage = raw_response.get("usage")
    if (
        not isinstance(usage, Mapping)
        or not isinstance(usage.get("input_tokens"), int)
        or isinstance(usage.get("input_tokens"), bool)
        or usage["input_tokens"] < 0
        or not isinstance(usage.get("output_tokens"), int)
        or isinstance(usage.get("output_tokens"), bool)
        or usage["output_tokens"] < 0
    ):
        raise V59ContractError("Invalid usage metadata")

    answers = raw_response.get("answers")
    if not isinstance(answers, Mapping):
        raise V59ContractError("Missing answers map")
    req_qs = request["questions"]
    if set(answers.keys()) != set(req_qs.keys()):
        raise V59ContractError("Answer keys differ from request questions")

    for qname, qdef in req_qs.items():
        ans = answers[qname]
        if not isinstance(ans, Mapping) or ans.get("type") != qdef["type"]:
            raise V59ContractError(f"Answer type mismatch for {qname}")
        kind = qdef["type"]
        if kind == "noul":
            if not _is_unit_prob(ans.get("noul")):
                raise V59ContractError(f"Invalid noul probability for {qname}")
        elif kind == "choice":
            probs = ans.get("probabilities")
            choice = ans.get("choice")
            if (
                not isinstance(probs, Mapping)
                or set(probs.keys()) != set(qdef["criteria"].keys())
                or not _is_unit_prob(ans.get("confidence"))
                or not probabilities_match_unit_mass(list(probs.values()))
                or not isinstance(choice, str)
                or not choice_matches_argmax(choice, probs)
            ):
                raise V59ContractError(f"Invalid choice answer for {qname}")
        elif kind == "score":
            probs = ans.get("probabilities")
            score = ans.get("score")
            if (
                not isinstance(probs, Mapping)
                or set(probs.keys()) != set(V59_SCORE_LEVEL_KEYS)
                or not _is_unit_prob(ans.get("confidence"))
                or not probabilities_match_unit_mass(list(probs.values()))
                or not score_matches_probabilities(score, probs)
            ):
                raise V59ContractError(f"Invalid score answer for {qname}")
        else:
            raise V59ContractError(f"Forbidden question type {kind}")
    return raw_response


def evaluate_all_choice_order_invariance(
    request: Mapping[str, Any],
    forward_response: Mapping[str, Any],
    reversed_response: Mapping[str, Any],
    max_allowed_drift: float = 0.10,
) -> dict[str, Any]:
    choice_names = [name for name, q in request["questions"].items() if q["type"] == "choice"]
    if not choice_names:
        raise V59ContractError("No choice questions in request")
    per_q: list[dict[str, Any]] = []
    overall_max = 0.0
    for name in choice_names:
        fwd = forward_response["answers"][name]
        rev = reversed_response["answers"][name]
        opts = sorted(fwd["probabilities"].keys())
        drifts = {opt: round(abs(fwd["probabilities"][opt] - rev["probabilities"][opt]), 6) for opt in opts}
        mx = max(drifts.values())
        overall_max = max(overall_max, mx)
        per_q.append(
            {
                "questionName": name,
                "forwardChoice": fwd["choice"],
                "reversedChoice": rev["choice"],
                "choiceAgreed": fwd["choice"] == rev["choice"],
                "maxAbsDrift": mx,
                "passed": mx <= max_allowed_drift + 1e-12,
            }
        )
    return {
        "questionCount": len(per_q),
        "maxAbsDrift": round(overall_max, 6),
        "maxAllowedDrift": max_allowed_drift,
        "allPassed": all(row["passed"] for row in per_q),
        "perQuestion": per_q,
    }


def _to_micros(prob: float) -> int:
    # Match TypeScript Math.round(clamped * 1_000_000) half-up semantics (not Python ties-to-even round()).
    clamped = max(0.0, min(1.0, prob))
    return math.floor(clamped * SCALE + 0.5)


def _div_round_signed(num: int, den: int) -> int:
    if num >= 0:
        return (num + den // 2) // den
    return -((-num + den // 2) // den)


def shrink_score_to_micros(score: float, confidence: float, max_level: int = MAX_SCORE_LEVEL) -> int:
    norm_m = _to_micros(score / max_level)
    conf_m = _to_micros(confidence)
    shrunk = HALF_SCALE + _div_round_signed(conf_m * (norm_m - HALF_SCALE), SCALE)
    return max(0, min(SCALE, shrunk))


def _band_for_noul_micros(value_micros: int) -> NoulBand:
    if value_micros <= V59_POLICY["noulNoAtMostMicros"]:
        return "NO"
    if value_micros >= V59_POLICY["noulYesAtLeastMicros"]:
        return "YES"
    return "UNCERTAIN"


def _compute_regime_quality_micros(identifiable_m: int, probs: Mapping[str, float]) -> int:
    r_raw = min(
        SCALE,
        _to_micros(probs["orderly_directional"])
        + _to_micros(probs["tight_compression"])
        + _div_round_signed(_to_micros(probs["erratic_whipsaw"]) * 350_000, SCALE),
    )
    shrunk = HALF_SCALE + _div_round_signed(identifiable_m * (r_raw - HALF_SCALE), SCALE)
    return max(0, min(SCALE, shrunk))


def _compute_vwap_quality_micros(identifiable_m: int, probs: Mapping[str, float]) -> int:
    v_raw = min(
        SCALE,
        _to_micros(probs["aligned_favorable"])
        + _div_round_signed(_to_micros(probs["pinned_neutral"]) * 500_000, SCALE),
    )
    shrunk = HALF_SCALE + _div_round_signed(identifiable_m * (v_raw - HALF_SCALE), SCALE)
    return max(0, min(SCALE, shrunk))


@dataclass(frozen=True)
class V59CandidateDecision:
    symbol: str
    tag: str
    side: Literal["LONG", "SHORT"]
    admitted: bool
    rejection_reason: str | None
    tier: ConvictionTier | None
    catalyst_band: NoulBand | None
    excursion_band: NoulBand | None
    red_flag_band: NoulBand | None
    max_red_flag_micros: int
    max_score_lower_tail_micros: int
    composite_quality_micros: int


def evaluate_v59_xenon_candidate(
    request: Mapping[str, Any],
    raw_response: Any,
    *,
    symbol: str,
    tag: str,
    side: Literal["LONG", "SHORT"],
) -> V59CandidateDecision:
    """Fail-closed exact integer-micros truth-table evaluator for ``bayn.jev.protocol.v59``."""
    try:
        resp = decode_v59_jev_response(request, raw_response)
    except V59ContractError:
        return V59CandidateDecision(
            symbol=symbol,
            tag=tag,
            side=side,
            admitted=False,
            rejection_reason="FAIL_CLOSED_API_ERROR",
            tier=None,
            catalyst_band=None,
            excursion_band=None,
            red_flag_band=None,
            max_red_flag_micros=SCALE,
            max_score_lower_tail_micros=SCALE,
            composite_quality_micros=0,
        )

    ans = resp["answers"]
    cat_m = _to_micros(ans[V59_QUESTION_NAMES["catalyst_confirmed"]]["noul"])
    exc_m = _to_micros(ans[V59_QUESTION_NAMES["favorable_excursion"]]["noul"])
    red_flags = [_to_micros(ans[k]["noul"]) for k in RED_FLAG_NOUL_KEYS]
    # Red flags combine with max — NEVER average away a severe flag.
    max_rf_m = max(red_flags)

    chart_id_m = _to_micros(ans[V59_QUESTION_NAMES["chart_identifiable"]]["noul"])
    vwap_id_m = _to_micros(ans[V59_QUESTION_NAMES["vwap_identifiable"]]["noul"])
    regime_probs = ans[V59_QUESTION_NAMES["tape_regime"]]["probabilities"]
    vwap_probs = ans[V59_QUESTION_NAMES["vwap_posture"]]["probabilities"]
    exhaust_m = _to_micros(regime_probs["climactic_exhaustion"])

    conv_a = ans[V59_QUESTION_NAMES["directional_conviction"]]
    corr_a = ans[V59_QUESTION_NAMES["corridor_clarity"]]
    tape_a = ans[V59_QUESTION_NAMES["tape_quality"]]
    lower_tails = [
        _to_micros(a["probabilities"]["0"]) + _to_micros(a["probabilities"]["1"]) for a in (conv_a, corr_a, tape_a)
    ]
    max_lower_tail_m = max(lower_tails)

    conv_m = shrink_score_to_micros(conv_a["score"], conv_a["confidence"])
    corr_m = shrink_score_to_micros(corr_a["score"], corr_a["confidence"])
    tape_m = shrink_score_to_micros(tape_a["score"], tape_a["confidence"])
    regime_q_m = _compute_regime_quality_micros(chart_id_m, regime_probs)
    vwap_q_m = _compute_vwap_quality_micros(vwap_id_m, vwap_probs)

    w = V59_POLICY["weights"]
    composite_m = (
        w["catalystConfirmed"] * cat_m
        + w["favorableExcursion"] * exc_m
        + w["directionalConviction"] * conv_m
        + w["corridorClarity"] * corr_m
        + w["tapeQuality"] * tape_m
        + w["regimeQuality"] * regime_q_m
        + w["vwapQuality"] * vwap_q_m
    ) // 100

    cat_band = _band_for_noul_micros(cat_m)
    exc_band = _band_for_noul_micros(exc_m)
    rf_band = _band_for_noul_micros(max_rf_m)

    def _reject(reason: str) -> V59CandidateDecision:
        return V59CandidateDecision(
            symbol=symbol,
            tag=tag,
            side=side,
            admitted=False,
            rejection_reason=reason,
            tier=None,
            catalyst_band=cat_band,
            excursion_band=exc_band,
            red_flag_band=rf_band,
            max_red_flag_micros=max_rf_m,
            max_score_lower_tail_micros=max_lower_tail_m,
            composite_quality_micros=composite_m,
        )

    # Gate 1: max red-flag veto (>= 0.70)
    if max_rf_m >= V59_POLICY["redFlagVetoAtLeastMicros"]:
        return _reject("RED_FLAG_VETO")
    # Gate 2: companion-gated chart readability & exhaustion
    if chart_id_m <= V59_POLICY["chartUnreadableAtMostMicros"]:
        return _reject("UNREADABLE_CHART")
    if (
        chart_id_m >= V59_POLICY["regimeIdentifiableAtLeastMicros"]
        and exhaust_m >= V59_POLICY["regimeExhaustionRejectAtLeastMicros"]
    ):
        return _reject("REGIME_EXHAUSTION")
    # Gate 3: bimodal Score lower-tail guard (P(0)+P(1) >= 0.35)
    if max_lower_tail_m >= V59_POLICY["bimodalLowerTailP0P1RejectAtLeastMicros"]:
        return _reject("BIMODAL_SCORE_RISK")
    # Gate 4: exhaustive 27-cell truth table over (catalyst, excursion, max_red_flag)
    if cat_band == "NO" or exc_band == "NO":
        return _reject("THESIS_UNSUPPORTED")
    if cat_band == "UNCERTAIN" and exc_band == "UNCERTAIN":
        return _reject("BOTH_CORE_UNCERTAIN")

    tier: ConvictionTier
    if cat_band == "YES" and exc_band == "YES" and rf_band == "NO":
        if composite_m < V59_POLICY["compositeHighConvictionAtLeastMicros"]:
            return _reject("COMPOSITE_BELOW_FLOOR")
        tier = "HIGH_CONVICTION"
    elif cat_band == "YES" and exc_band == "YES" and rf_band == "UNCERTAIN":
        if composite_m < V59_POLICY["compositeCautiousStandardAtLeastMicros"]:
            return _reject("MIDDLE_BAND_UNCERTAIN")
        tier = "CAUTIOUS_STANDARD"
    elif (cat_band == "YES" and exc_band == "UNCERTAIN" and rf_band == "NO") or (
        cat_band == "UNCERTAIN" and exc_band == "YES" and rf_band == "NO"
    ):
        if composite_m < V59_POLICY["compositeStandardAtLeastMicros"]:
            return _reject("MIDDLE_BAND_UNCERTAIN")
        tier = "STANDARD_CONVICTION"
    else:
        return _reject("MIDDLE_BAND_UNCERTAIN")

    return V59CandidateDecision(
        symbol=symbol,
        tag=tag,
        side=side,
        admitted=True,
        rejection_reason=None,
        tier=tier,
        catalyst_band=cat_band,
        excursion_band=exc_band,
        red_flag_band=rf_band,
        max_red_flag_micros=max_rf_m,
        max_score_lower_tail_micros=max_lower_tail_m,
        composite_quality_micros=composite_m,
    )


@dataclass(frozen=True)
class BasketFilterResult:
    admitted_orders: list[XenonPlannedOrder]
    dropped_reasons: dict[str, str]
    orphan_hedge_dropped: bool
    unhedged_emitted: bool


def apply_basket_hedge_policy(
    orders: Sequence[XenonPlannedOrder],
    decisions_by_symbol: Mapping[str, V59CandidateDecision],
    *,
    mode: BasketHedgeMode,
    equity_usd: float = DEFAULT_EQUITY_USD,
) -> BasketFilterResult:
    """Apply deterministic basket-hedge policy after per-candidate Jev decisions."""
    enters = [o for o in orders if o.action == "ENTER"]
    if not enters:
        return BasketFilterResult([], {}, False, False)

    tags = {o.tag for o in enters}
    is_f1 = any(t.startswith("F1_") for t in tags)
    is_f3_w1a = any(t.startswith("F3_W1A_") for t in tags)

    dropped: dict[str, str] = {}
    raw_admitted: list[XenonPlannedOrder] = []
    for o in enters:
        dec = decisions_by_symbol.get(o.symbol)
        if dec is None:
            dropped[o.symbol] = "FAIL_CLOSED_MISSING_DECISION"
        elif not dec.admitted:
            dropped[o.symbol] = dec.rejection_reason or "JEV_REJECTED"
        else:
            raw_admitted.append(o)

    if mode == "INDEPENDENT_PER_LEG":
        planned_l = sum(1 for o in enters if o.side == "LONG")
        planned_s = sum(1 for o in enters if o.side == "SHORT")
        adm_l = sum(1 for o in raw_admitted if o.side == "LONG")
        adm_s = sum(1 for o in raw_admitted if o.side == "SHORT")
        unhedged = planned_l > 0 and planned_s > 0 and len(raw_admitted) > 0 and (adm_l == 0 or adm_s == 0)
        return BasketFilterResult(raw_admitted, dropped, False, unhedged)

    if is_f1:
        planned_hedge = [o for o in enters if o.tag == "F1_MEGA_HEDGE"]
        planned_dir = [o for o in enters if o.tag != "F1_MEGA_HEDGE"]
        adm_hedge = [o for o in raw_admitted if o.tag == "F1_MEGA_HEDGE"]
        adm_dir = [o for o in raw_admitted if o.tag != "F1_MEGA_HEDGE"]

        if not adm_dir:
            for ho in adm_hedge:
                dropped[ho.symbol] = "VETO_ORPHAN_HEDGE"
            return BasketFilterResult([], dropped, bool(adm_hedge), False)

        if planned_hedge and not adm_hedge:
            if mode == "STRICT_HEDGE_PRESERVING":
                for do in adm_dir:
                    dropped[do.symbol] = "VETO_MISSING_HEDGE"
                return BasketFilterResult([], dropped, False, False)
            # NET_CAPPED_HEDGE_PRESERVING: allow directional legs capped at 0.50 * equity.
            cap_usd = V59_POLICY["netCappedUnhedgedF1MaxEquityFraction"] * equity_usd
            dir_sum = sum(o.notional_usd for o in adm_dir)
            if dir_sum > cap_usd and dir_sum > 0.0:
                scale = cap_usd / dir_sum
                scaled = [
                    XenonPlannedOrder(
                        action=o.action,
                        symbol=o.symbol,
                        tag=o.tag,
                        side=o.side,
                        notional_usd=round(o.notional_usd * scale, 2),
                        stop_price=o.stop_price,
                        max_hold_minutes=o.max_hold_minutes,
                        ref_price=o.ref_price,
                        stop_bps=o.stop_bps,
                        bracket=o.bracket,
                    )
                    for o in adm_dir
                    if o.notional_usd * scale >= DEFAULT_XENON_POLICY.min_order_notional_usd
                ]
                return BasketFilterResult(scaled, dropped, False, bool(scaled))
            return BasketFilterResult(adm_dir, dropped, False, True)

        out: list[XenonPlannedOrder] = []
        if adm_hedge:
            orig_dir_notional = sum(o.notional_usd for o in planned_dir)
            adm_dir_notional = sum(o.notional_usd for o in adm_dir)
            ratio = min(1.0, adm_dir_notional / orig_dir_notional) if orig_dir_notional > 0.0 else 0.0
            for ho in adm_hedge:
                new_not = round(ho.notional_usd * ratio, 2)
                if new_not >= DEFAULT_XENON_POLICY.min_order_notional_usd:
                    out.append(
                        XenonPlannedOrder(
                            action=ho.action,
                            symbol=ho.symbol,
                            tag=ho.tag,
                            side=ho.side,
                            notional_usd=new_not,
                            stop_price=ho.stop_price,
                            max_hold_minutes=ho.max_hold_minutes,
                            ref_price=ho.ref_price,
                            stop_bps=ho.stop_bps,
                            bracket=ho.bracket,
                        )
                    )
                else:
                    dropped[ho.symbol] = "HEDGE_SCALED_BELOW_MIN_NOTIONAL"
        if planned_hedge and not out:
            if mode == "STRICT_HEDGE_PRESERVING":
                for do in adm_dir:
                    dropped[do.symbol] = "VETO_MISSING_HEDGE"
                return BasketFilterResult([], dropped, False, False)
            return BasketFilterResult(adm_dir, dropped, False, True)
        out.extend(adm_dir)
        adm_l = sum(1 for o in out if o.side == "LONG")
        adm_s = sum(1 for o in out if o.side == "SHORT")
        planned_l = sum(1 for o in enters if o.side == "LONG")
        planned_s = sum(1 for o in enters if o.side == "SHORT")
        unhedged = planned_l > 0 and planned_s > 0 and len(out) > 0 and (adm_l == 0 or adm_s == 0)
        return BasketFilterResult(out, dropped, False, unhedged)

    if is_f3_w1a:
        adm_l_list = sorted(
            [o for o in raw_admitted if o.side == "LONG"],
            key=lambda o: (-decisions_by_symbol[o.symbol].composite_quality_micros, o.symbol),
        )
        adm_s_list = sorted(
            [o for o in raw_admitted if o.side == "SHORT"],
            key=lambda o: (-decisions_by_symbol[o.symbol].composite_quality_micros, o.symbol),
        )
        k = min(len(adm_l_list), len(adm_s_list))
        if k == 0:
            for o in raw_admitted:
                dropped[o.symbol] = "VETO_UNPAIRED_F3_BASKET"
            return BasketFilterResult([], dropped, False, False)
        for o in adm_l_list[k:]:
            dropped[o.symbol] = "VETO_UNPAIRED_F3_EXCESS_LONG"
        for o in adm_s_list[k:]:
            dropped[o.symbol] = "VETO_UNPAIRED_F3_EXCESS_SHORT"
        return BasketFilterResult(adm_l_list[:k] + adm_s_list[:k], dropped, False, False)

    # F3_W1B and P2_MID are inherently single-sided directional sleeves.
    return BasketFilterResult(raw_admitted, dropped, False, False)


# ---------------------------------------------------------------------------
# 1C. Empirical Receipt Audit, Cross-Join & Basket-Hedge Policy Evaluation
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class XenonCandidateEvent:
    date: str
    decision_minute: int
    basket_id: str
    order: XenonPlannedOrder
    is_hft_date: bool
    theo_filled: bool
    theo_ret_bps: float | None
    theo_pnl_usd: float | None
    bundle_filled: bool
    bundle_ret_bps: float | None
    bundle_pnl_usd: float | None
    proxy_admitted: bool
    theo_full_hold_pnl_usd: float | None = None
    bundle_full_hold_pnl_usd: float | None = None
    theo_m29_pnl_usd: float | None = None
    bundle_m29_pnl_usd: float | None = None
    theo_exit_minute: int | None = 385
    bundle_exit_minute: int | None = 385
    w1a_score: float = 0.0
    w1b_d_am: int | None = None
    theo_filled_shares: int = 0
    bundle_filled_shares: int = 0
    theo_valuation_missing: bool = False
    bundle_valuation_missing: bool = False


@dataclass(frozen=True)
class MatchedReceiptJoin:
    candidate: XenonCandidateEvent
    proposal: JevProposalRecord
    lag_minutes: float
    cal_ev_r: float | None
    v53_pass: bool
    target_obstructed: float | None
    intraday_regime: str | None


def audit_raw_receipts_tsv(receipts_path: Path) -> dict[str, Any]:
    """Audit exact composition of ``live-pg/jev_completed_receipts.tsv.gz``."""
    by_model: Counter[str] = Counter()
    by_disp_status: Counter[str] = Counter()
    by_asset_class: Counter[str] = Counter()
    eq_received_by_model: Counter[str] = Counter()
    eq_dates_by_model: dict[str, set[str]] = defaultdict(set)
    early_minute_counts: Counter[int] = Counter()
    total_rows = 0

    opener = gzip.open if receipts_path.suffix == ".gz" else open
    with opener(receipts_path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            total_rows += 1
            sym = row["symbol"].strip()
            mod = row["jev_model"].strip() or "<empty>"
            disp = row["disposition_status"].strip()
            jstat = row["jev_status"].strip()
            by_model[mod] += 1
            by_disp_status[f"{disp}:{jstat}"] += 1
            asset = "crypto" if "/" in sym else "equity"
            by_asset_class[asset] += 1
            if asset == "equity" and jstat == "RECEIVED" and row["jev_completed_at"].strip():
                eq_received_by_model[mod] += 1
                dt = datetime.fromisoformat(row["jev_completed_at"].strip().replace("Z", "+00:00")).astimezone(NY_TZ)
                eq_dates_by_model[mod].add(dt.date().isoformat())
                m_idx = (dt.hour - 9) * 60 + (dt.minute - 30)
                if 0 <= m_idx <= 5:
                    early_minute_counts[m_idx] += 1

    return {
        "totalRows": total_rows,
        "byModel": dict(sorted(by_model.items())),
        "byDispositionAndStatus": dict(sorted(by_disp_status.items())),
        "byAssetClass": dict(sorted(by_asset_class.items())),
        "equityReceivedByModel": dict(sorted(eq_received_by_model.items())),
        "equityDateRangeByModel": {
            mod: {"nDates": len(ds), "minDate": min(ds), "maxDate": max(ds)}
            for mod, ds in sorted(eq_dates_by_model.items())
        },
        "jev116ReceiptCount": int(by_model.get("jev-1.16.0", 0)),
        "equityReceivedMinutes0To5": {str(m): int(early_minute_counts.get(m, 0)) for m in range(6)},
    }


def _load_receipt_extras(receipts_path: Path) -> dict[str, tuple[float | None, str | None]]:
    """Map proposalId -> (target_obstructed_noul, intraday_regime_choice) from raw receipts."""
    extras: dict[str, tuple[float | None, str | None]] = {}
    opener = gzip.open if receipts_path.suffix == ".gz" else open
    with opener(receipts_path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            if "/" in row["symbol"] or row["jev_status"] != "RECEIVED":
                continue
            ans = json.loads(row["jev_answers_json"]) if row.get("jev_answers_json") else {}
            props = json.loads(row["proposals_json"]) if row.get("proposals_json") else []
            reg_obj = ans.get("intraday_regime")
            regime_choice = reg_obj.get("choice") if isinstance(reg_obj, Mapping) else None
            for p in props:
                pid = str(p.get("proposalId", ""))
                setup = str((p.get("source") or {}).get("setup", "")).lower()
                obs_obj = ans.get(f"equity_{setup}_target_obstructed") or ans.get(f"{setup}_target_obstructed")
                obs_val = obs_obj.get("noul") if isinstance(obs_obj, Mapping) else None
                if pid:
                    extras[pid] = (
                        float(obs_val) if isinstance(obs_val, (int, float)) else None,
                        str(regime_choice) if isinstance(regime_choice, str) else None,
                    )
    return extras


def _causal_proxy_admit(sess: SessionData, order: XenonPlannedOrder, decision_minute: int) -> bool:
    """Strictly causal bar-only proxy filter (~25-35% veto rate) for hedge-policy stress tests.

    NOTE: This is NOT a Jev receipt. Used strictly to test basket-hedge policies across
    all 34d / 23d HFT baskets where real historical ``m=1`` Jev receipts do not exist.
    """
    bar = sess.bars.get(order.symbol, {}).get(decision_minute)
    if bar is None or bar.high <= bar.low:
        return True
    rng = bar.high - bar.low
    if order.side == "LONG":
        upper_wick_frac = (bar.high - max(bar.open, bar.close)) / rng
        return upper_wick_frac < 0.55
    lower_wick_frac = (min(bar.open, bar.close) - bar.low) / rng
    return lower_wick_frac < 0.55


def _bundle_exec_config() -> ExecConfig:
    return ExecConfig(
        name="BUNDLE_L1_L2T10_L3_G2",
        short_gate="v57_liq_v2",
        collar_mode="v57_trade10",
        grace_minutes=2,
        leg_latency_s=20,
        ofi_mode="off",
    )


def generate_xenon_candidate_events(
    iex_sessions: Sequence[SessionData],
    *,
    start_date: str,
    end_date: str,
    hft_dates: frozenset[str],
    equity_usd: float = DEFAULT_EQUITY_USD,
) -> tuple[list[XenonCandidateEvent], list[str]]:
    """Generate Xenon v2d ENTER candidates paired with theoretical and BUNDLE_L1_L2T10_L3_G2 outcomes."""
    warmup = [s for s in iex_sessions if s.date < start_date][-20:]
    active = [s for s in iex_sessions if start_date <= s.date <= end_date]
    bundle_cfg = _bundle_exec_config()

    planner = XenonIntradayCorePlanner(DEFAULT_XENON_POLICY)
    for ws in warmup:
        c, r, v = _session_summary(ws)
        planner.on_session_end(closes=c, range_bps=r, volumes=v)

    events: list[XenonCandidateEvent] = []
    dates: list[str] = []

    for sess in active:
        dates.append(sess.date)
        first_event = len(events)
        planner.on_session_start(equity_usd=equity_usd, total_minutes=sess.total_minutes)
        o0, c0, _, val0 = _build_minute_arrays(sess, 0)
        planner.on_bar(0, o0=o0, c0=c0, val0=val0)

        is_hft = sess.date in hft_dates
        open_pos_theo: list[XenonOpenPos] = []
        open_pos_for_bundle: list[XenonOpenPos] = []
        m1_theo_meta: dict[str, tuple[int, float, int, int | None]] = {}
        m1_bundle_meta: dict[str, tuple[int, float, int, int | None]] = {}

        def _prune_exited_positions(
            positions: list[XenonOpenPos],
            meta_map: dict[str, tuple[int, float, int, int | None]],
            *,
            minute: int = 29,
        ) -> None:
            exited_syms = {
                sym
                for sym, (_idx, _ent, _sh, orig_exit_m) in meta_map.items()
                if orig_exit_m is not None and orig_exit_m <= minute
            }
            if not exited_syms:
                return
            positions[:] = [p for p in positions if p.symbol not in exited_syms]
            for sym in exited_syms:
                meta_map.pop(sym, None)

        def _compute_w1b_d_am(
            closes_0_to_29: Sequence[Sequence[float]],
            val0_arr: Sequence[bool],
            val29_arr: Sequence[bool],
            o0_arr: Sequence[float],
        ) -> int | None:
            ers: list[float] = []
            for i in range(len(V52_CANDIDATE_SYMBOLS)):
                row = closes_0_to_29[i]
                if len(row) < 30:
                    continue
                if (
                    val0_arr[i]
                    and val29_arr[i]
                    and math.isfinite(o0_arr[i])
                    and o0_arr[i] > 0.0
                    and all(math.isfinite(v) for v in row[:30])
                ):
                    path = abs(row[0] - o0_arr[i]) + 1e-6
                    for t in range(1, 30):
                        path += abs(row[t] - row[t - 1])
                    ers.append((row[29] - o0_arr[i]) / path)
            if not ers:
                return None
            mkt_er = sum(ers) / len(ers)
            if math.isfinite(mkt_er) and abs(mkt_er) > 1e-6:
                return -1 if mkt_er > 0.0 else 1
            return None

        def _mark_positions(
            positions: Sequence[XenonOpenPos],
            minute: int,
            _sess: SessionData = sess,
        ) -> list[XenonOpenPos]:
            marked: list[XenonOpenPos] = []
            for pos in positions:
                bar_m = _sess.bars.get(pos.symbol, {}).get(minute)
                mark_px = bar_m.close if bar_m is not None else pos.mark_price
                marked.append(XenonOpenPos(pos.symbol, pos.side, pos.shares, mark_px))
            return marked

        def _settle_w1b_exits(
            exits: Sequence[XenonPlannedOrder],
            meta_map: dict[str, tuple[int, float, int, int | None]],
            *,
            is_bundle: bool,
            minute: int = 29,
            _sess: SessionData = sess,
        ) -> None:
            for ex in exits:
                if ex.action != "EXIT":
                    continue
                info = meta_map.pop(ex.symbol, None)
                if info is None:
                    continue
                ev_idx, ent_px, shares, orig_exit_m = info
                # Only override if the opening leg had not already stopped out by the m=29 close.
                if orig_exit_m is not None and orig_exit_m <= minute:
                    continue
                ex_px, ex_m_actual = _simulate_scheduled_flatten_exit(
                    _sess,
                    symbol=ex.symbol,
                    start_minute=minute,
                    shares=shares,
                )
                ev = events[ev_idx]
                assert ev.order.side is not None
                if ex_px is None or ex_m_actual is None:
                    if is_bundle:
                        events[ev_idx] = replace(
                            ev,
                            bundle_ret_bps=None,
                            bundle_pnl_usd=None,
                            bundle_exit_minute=None,
                            bundle_valuation_missing=True,
                        )
                    else:
                        events[ev_idx] = replace(
                            ev,
                            theo_ret_bps=None,
                            theo_pnl_usd=None,
                            theo_exit_minute=None,
                            theo_valuation_missing=True,
                        )
                    continue
                dsign = 1 if ev.order.side == "LONG" else -1
                pnl = _compute_net_pnl(
                    side=ev.order.side,
                    shares=shares,
                    entry_price=ent_px,
                    exit_price=ex_px,
                    cost_bps_per_side=HEADLINE_COST_BPS,
                    session_date=_sess.date,
                )
                ret_bps = (dsign * (ex_px / ent_px - 1.0) * 1e4 - 2.0 * HEADLINE_COST_BPS) if ent_px > 0 else 0.0
                if is_bundle:
                    events[ev_idx] = replace(
                        ev,
                        bundle_ret_bps=ret_bps,
                        bundle_pnl_usd=pnl,
                        bundle_exit_minute=ex_m_actual,
                        bundle_valuation_missing=False,
                    )
                else:
                    events[ev_idx] = replace(
                        ev,
                        theo_ret_bps=ret_bps,
                        theo_pnl_usd=pnl,
                        theo_exit_minute=ex_m_actual,
                        theo_valuation_missing=False,
                    )

        def _eval_batch(
            m: int,
            planned: Sequence[XenonPlannedOrder],
            *,
            bundle_planned: Sequence[XenonPlannedOrder] | None = None,
            theo_flat: bool = True,
            _sess: SessionData = sess,
            _is_hft: bool = is_hft,
            _open_pos_theo: list[XenonOpenPos] = open_pos_theo,
            _open_pos: list[XenonOpenPos] = open_pos_for_bundle,
            _m1_theo_meta: dict[str, tuple[int, float, int, int | None]] = m1_theo_meta,
            _m1_bundle_meta: dict[str, tuple[int, float, int, int | None]] = m1_bundle_meta,
        ) -> None:
            enters = [o for o in planned if o.action == "ENTER"]
            if not enters:
                return
            bundle_by_sym = (
                {o.symbol: o for o in bundle_planned if o.action == "ENTER"} if bundle_planned is not None else None
            )
            basket_id = f"{_sess.date}:m{m}"
            # Feed mode is strictly exogenous (never consult full-day future quote presence).
            has_5s = _is_hft
            theo_cfg = ExecConfig(name="THEORETICAL_V2D", collar_mode="theoretical", grace_minutes=3)
            pending_theo_legs: list[_PendingBasketLeg] = []
            basket_theo_filled: list[XenonOpenPos] = []
            pending_bundle_legs: list[_PendingBasketLeg] = []
            basket_filled_pos: list[XenonOpenPos] = []
            for idx, order in enumerate(enters):
                assert order.side is not None and order.bracket is not None
                dsign = 1 if order.side == "LONG" else -1
                exit_override = (
                    DEFAULT_XENON_POLICY.p2_mid_exit_minute if m == DEFAULT_XENON_POLICY.p2_mid_entry_minute else None
                )
                stop_px = order.bracket.stop_price_micros / 1e6
                stop_lim_px = order.bracket.stop_limit_price_micros / 1e6

                # Theoretical v2d fill at m+1 open, sized from decision-time reference via shared contract.
                t_leg = _evaluate_leg_execution(
                    _sess,
                    order,
                    decision_minute=m,
                    arrival_offset_s=0,
                    config=theo_cfg,
                    has_5s_quotes=False,
                    open_positions=_open_pos_theo,
                    pending_legs=pending_theo_legs,
                    equity_usd=equity_usd,
                )
                t_filled_sh = (
                    t_leg.filled_shares
                    if (theo_flat and t_leg.admitted and t_leg.filled and t_leg.filled_shares > 0)
                    else 0
                )
                if t_leg.admitted and t_leg.entry_limit_price_micros is not None and t_leg.planned_shares > 0:
                    pending_theo_legs.append(
                        _PendingBasketLeg(
                            symbol=order.symbol,
                            side=order.side,
                            planned_shares=t_leg.planned_shares,
                            limit_price_usd=t_leg.entry_limit_price_micros / 1e6,
                            filled=t_leg.filled,
                            fill_price_usd=(
                                t_leg.fill_price_micros / 1e6
                                if (t_leg.filled and t_leg.fill_price_micros is not None)
                                else None
                            ),
                            fill_time_s=t_leg.fill_time_s if t_leg.filled else None,
                            expire_s=t_leg.expire_s,
                            fill_bucket_duration_s=t_leg.fill_bucket_duration_s,
                            filled_shares=t_filled_sh,
                        )
                    )
                t_filled = bool(
                    t_leg.admitted and t_leg.filled and t_leg.fill_price_micros is not None and t_filled_sh > 0
                )
                t_val_missing = False
                t_pnl: float | None = 0.0
                t_ret_bps: float | None = 0.0
                t_ex_m: int | None = m
                if t_filled and t_leg.fill_price_micros is not None:
                    t_ent = t_leg.fill_price_micros / 1e6
                    t_sh = t_filled_sh
                    t_ex, _, t_ex_m = _simulate_position_exit(
                        _sess,
                        symbol=order.symbol,
                        side=order.side,
                        entry_minute=t_leg.entry_minute,
                        entry_price=t_ent,
                        stop_price=stop_px,
                        stop_limit_price=stop_lim_px,
                        safety_tp_price=None,
                        max_hold_minutes=order.max_hold_minutes,
                        exit_override_minute=exit_override,
                        shares=t_sh,
                    )
                    if t_ex is None or t_ex_m is None:
                        t_pnl = None
                        t_ret_bps = None
                        t_val_missing = True
                    else:
                        t_pnl = _compute_net_pnl(
                            side=order.side,
                            shares=t_sh,
                            entry_price=t_ent,
                            exit_price=t_ex,
                            cost_bps_per_side=HEADLINE_COST_BPS,
                            session_date=_sess.date,
                        )
                        t_ret_bps = (dsign * (t_ex / t_ent - 1.0) * 1e4 - 2.0 * HEADLINE_COST_BPS) if t_ent > 0 else 0.0
                    basket_theo_filled.append(XenonOpenPos(order.symbol, order.side, t_sh, t_ent))
                else:
                    t_ent = 0.0
                    t_sh = 0

                # BUNDLE_L1_L2T10_L3_G2 execution (uses bundle_planned order when m=29 diverges)
                b_order = order if bundle_by_sym is None else bundle_by_sym.get(order.symbol)
                b_filled = False
                b_val_missing = False
                b_pnl: float | None = 0.0
                b_ret_bps: float | None = 0.0
                b_ent = 0.0
                b_allowed = 0
                b_ex_m: int | None = m
                if b_order is not None and b_order.side is not None and b_order.bracket is not None:
                    b_stop_px = b_order.bracket.stop_price_micros / 1e6
                    b_stop_lim_px = b_order.bracket.stop_limit_price_micros / 1e6
                    arr_offset_s = 1 + idx * bundle_cfg.leg_latency_s
                    leg = _evaluate_leg_execution(
                        _sess,
                        b_order,
                        decision_minute=m,
                        arrival_offset_s=arr_offset_s,
                        config=bundle_cfg,
                        has_5s_quotes=has_5s,
                        open_positions=_open_pos,
                        pending_legs=pending_bundle_legs,
                        equity_usd=equity_usd,
                    )
                    b_filled_sh = leg.filled_shares if (leg.admitted and leg.filled and leg.filled_shares > 0) else 0
                    if leg.admitted and leg.entry_limit_price_micros is not None and leg.planned_shares > 0:
                        pending_bundle_legs.append(
                            _PendingBasketLeg(
                                symbol=b_order.symbol,
                                side=b_order.side,
                                planned_shares=leg.planned_shares,
                                limit_price_usd=leg.entry_limit_price_micros / 1e6,
                                filled=leg.filled,
                                fill_price_usd=(
                                    leg.fill_price_micros / 1e6
                                    if (leg.filled and leg.fill_price_micros is not None)
                                    else None
                                ),
                                fill_time_s=leg.fill_time_s if leg.filled else None,
                                expire_s=leg.expire_s,
                                fill_bucket_duration_s=leg.fill_bucket_duration_s,
                                filled_shares=b_filled_sh,
                            )
                        )
                    if leg.admitted and leg.filled and leg.fill_price_micros is not None and b_filled_sh > 0:
                        b_ent = leg.fill_price_micros / 1e6
                        b_filled = True
                        b_allowed = b_filled_sh
                        b_ex, _, b_ex_m = _simulate_position_exit(
                            _sess,
                            symbol=b_order.symbol,
                            side=b_order.side,
                            entry_minute=leg.entry_minute,
                            entry_price=b_ent,
                            stop_price=b_stop_px,
                            stop_limit_price=b_stop_lim_px,
                            safety_tp_price=(
                                b_order.bracket.safety_take_profit_price_micros / 1e6
                                if b_order.bracket.safety_take_profit_price_micros is not None
                                else None
                            ),
                            max_hold_minutes=b_order.max_hold_minutes,
                            exit_override_minute=exit_override,
                            shares=b_allowed,
                        )
                        if b_ex is None or b_ex_m is None:
                            b_pnl = None
                            b_ret_bps = None
                            b_val_missing = True
                        else:
                            b_pnl = _compute_net_pnl(
                                side=b_order.side,
                                shares=b_allowed,
                                entry_price=b_ent,
                                exit_price=b_ex,
                                cost_bps_per_side=HEADLINE_COST_BPS,
                                session_date=_sess.date,
                            )
                            b_ret_bps = dsign * (b_ex / b_ent - 1.0) * 1e4 - 2.0 * HEADLINE_COST_BPS
                        basket_filled_pos.append(XenonOpenPos(b_order.symbol, b_order.side, b_allowed, b_ent))

                t_m29_pnl: float | None = None
                b_m29_pnl: float | None = None
                if m == 1 and not planner.f1_fired:
                    if t_sh > 0:
                        t_m29_px, t_m29_m = _simulate_scheduled_flatten_exit(
                            _sess, symbol=order.symbol, start_minute=29, shares=t_sh
                        )
                        if t_m29_px is not None and t_m29_m is not None:
                            t_m29_pnl = _compute_net_pnl(
                                side=order.side,
                                shares=t_sh,
                                entry_price=t_ent,
                                exit_price=t_m29_px,
                                cost_bps_per_side=HEADLINE_COST_BPS,
                                session_date=_sess.date,
                            )
                    if b_filled:
                        b_m29_px, b_m29_m = _simulate_scheduled_flatten_exit(
                            _sess, symbol=order.symbol, start_minute=29, shares=b_allowed
                        )
                        if b_m29_px is not None and b_m29_m is not None:
                            b_m29_pnl = _compute_net_pnl(
                                side=order.side,
                                shares=b_allowed,
                                entry_price=b_ent,
                                exit_price=b_m29_px,
                                cost_bps_per_side=HEADLINE_COST_BPS,
                                session_date=_sess.date,
                            )

                ev_idx = len(events)
                events.append(
                    XenonCandidateEvent(
                        date=_sess.date,
                        decision_minute=m,
                        basket_id=basket_id,
                        order=order,
                        is_hft_date=_is_hft,
                        theo_filled=t_sh > 0,
                        theo_ret_bps=t_ret_bps,
                        theo_pnl_usd=t_pnl,
                        bundle_filled=b_filled,
                        bundle_ret_bps=b_ret_bps,
                        bundle_pnl_usd=b_pnl,
                        proxy_admitted=_causal_proxy_admit(_sess, order, m),
                        theo_full_hold_pnl_usd=t_pnl if m == 1 and not planner.f1_fired else None,
                        bundle_full_hold_pnl_usd=b_pnl if m == 1 and not planner.f1_fired else None,
                        theo_m29_pnl_usd=t_m29_pnl,
                        bundle_m29_pnl_usd=b_m29_pnl,
                        theo_exit_minute=t_ex_m,
                        bundle_exit_minute=b_ex_m,
                        w1a_score=planner.w1a_scores.get(order.symbol, 0.0) if m == 1 and not planner.f1_fired else 0.0,
                        theo_filled_shares=t_sh,
                        bundle_filled_shares=b_allowed,
                        theo_valuation_missing=t_val_missing,
                        bundle_valuation_missing=b_val_missing,
                    )
                )
                if m == 1 and not planner.f1_fired:
                    if t_filled:
                        _m1_theo_meta[order.symbol] = (ev_idx, t_ent, t_sh, t_ex_m)
                    if b_filled:
                        _m1_bundle_meta[order.symbol] = (ev_idx, b_ent, b_allowed, b_ex_m)
            _open_pos_theo.extend(basket_theo_filled)
            _open_pos.extend(basket_filled_pos)

        _, c1, v1, val1 = _build_minute_arrays(sess, 1)
        orders_m1 = planner.on_bar(1, positions=[], o0=o0, cm=c1, vm=v1, val0=val0, val_m=val1)
        _eval_batch(1, orders_m1)

        if not planner.f1_fired:
            closes_0_to_29: list[list[float]] = []
            for sym in V52_CANDIDATE_SYMBOLS:
                sb = sess.bars.get(sym, {})
                prev = math.nan
                row: list[float] = []
                for mm in range(30):
                    b = sb.get(mm)
                    if b is not None and math.isfinite(b.close) and b.close > 0.0:
                        prev = b.close
                    row.append(prev)
                closes_0_to_29.append(row)
            _, _, v29, val29 = _build_minute_arrays(sess, 29)
            d_am_m29 = _compute_w1b_d_am(closes_0_to_29, val0, val29, o0)
            for idx_ev in range(len(events) - 1, -1, -1):
                if events[idx_ev].date != sess.date:
                    break
                if events[idx_ev].decision_minute == 1 and events[idx_ev].order.tag.startswith("F3_W1A_"):
                    events[idx_ev] = replace(events[idx_ev], w1b_d_am=d_am_m29)

            # Prune opening positions that stopped out by the m=29 close BEFORE planning m=29.
            _prune_exited_positions(open_pos_theo, m1_theo_meta, minute=29)
            orders_m29_theo = planner.on_bar(
                29,
                positions=_mark_positions(open_pos_theo, 29),
                o0=o0,
                closes_0_to_29=closes_0_to_29,
                vm=v29,
                val0=val0,
                val_m=val29,
            )
            _settle_w1b_exits(orders_m29_theo, m1_theo_meta, is_bundle=False)

            _prune_exited_positions(open_pos_for_bundle, m1_bundle_meta, minute=29)
            planner.w1b_done = False
            orders_m29_bundle = planner.on_bar(
                29,
                positions=_mark_positions(open_pos_for_bundle, 29),
                o0=o0,
                closes_0_to_29=closes_0_to_29,
                vm=v29,
                val0=val0,
                val_m=val29,
            )
            _settle_w1b_exits(orders_m29_bundle, m1_bundle_meta, is_bundle=True)
            _eval_batch(29, orders_m29_theo, bundle_planned=orders_m29_bundle)

        open_pos_theo.clear()
        open_pos_for_bundle.clear()
        m1_theo_meta.clear()
        m1_bundle_meta.clear()
        _, c150, _, val150 = _build_minute_arrays(sess, 150)
        _, c180, v180, val180 = _build_minute_arrays(sess, DEFAULT_XENON_POLICY.p2_mid_entry_minute)
        orders_m180 = planner.on_bar(
            DEFAULT_XENON_POLICY.p2_mid_entry_minute,
            positions=[],
            cm=c180,
            vm=v180,
            c150=c150,
            val_m=val180,
            val150=val150,
        )
        # Retain candidates for policies that filtered the morning trades. Each baseline can
        # enter the midday phase only if its own earlier positions have all settled by now.
        mid = DEFAULT_XENON_POLICY.p2_mid_entry_minute
        morning = events[first_event:]
        theo_flat = all(
            not e.theo_filled or (e.theo_exit_minute is not None and e.theo_exit_minute <= mid) for e in morning
        )
        bundle_flat = all(
            not e.bundle_filled or (e.bundle_exit_minute is not None and e.bundle_exit_minute <= mid) for e in morning
        )
        _eval_batch(mid, orders_m180, theo_flat=theo_flat, bundle_planned=None if bundle_flat else ())

        sc, sr, sv = _session_summary(sess)
        planner.on_session_end(closes=sc, range_bps=sr, volumes=sv)

    return events, dates


def _group_stats(
    rows: Sequence[tuple[float, float, str]],
    all_dates: Sequence[str],
) -> dict[str, Any]:
    """Summarize (ret_bps, pnl_usd, date) tuples."""
    n = len(rows)
    if n == 0:
        return {
            "n": 0,
            "winRate": None,
            "meanBps": None,
            "totalUsd": 0.0,
            "dailyUsd": 0.0,
            "sharpe": 0.0,
            "maxDdUsd": 0.0,
        }
    rets = [r[0] for r in rows]
    pnls = [r[1] for r in rows]
    by_day: dict[str, float] = {d: 0.0 for d in all_dates}
    for _, pnl, d in rows:
        if d in by_day:
            by_day[d] += pnl
    series = [by_day[d] for d in all_dates]
    tot = sum(pnls)
    n_days = max(1, len(all_dates))
    return {
        "n": n,
        "winRate": round(sum(1 for x in rets if x > 0.0) / n, 4),
        "meanBps": round(float(np.mean(rets)), 2),
        "totalUsd": round(tot, 2),
        "dailyUsd": round(tot / n_days, 2),
        "sharpe": round(_compute_sharpe(series), 3),
        "maxDdUsd": round(_compute_max_dd(series), 2),
    }


def _evaluate_basket_policy_panel(
    events: Sequence[XenonCandidateEvent],
    dates: Sequence[str],
    admit_fn: Any,
    *,
    mode: BasketHedgeMode,
    use_bundle_pnl: bool,
    equity_usd: float = DEFAULT_EQUITY_USD,
    sessions_by_date: Mapping[str, SessionData] | None = None,
    hft_dates: frozenset[str] = frozenset(),
    bundle_cfg: ExecConfig | None = None,
    _exec_cache: dict[tuple[Any, ...], LegExecutionResult] | None = None,
    _exit_cache: dict[tuple[Any, ...], tuple[float | None, int | None]] | None = None,
) -> dict[str, Any]:
    """Evaluate a basket-hedge policy across events using a given boolean admission predicate."""
    baskets: dict[str, list[XenonCandidateEvent]] = defaultdict(list)
    for ev in events:
        baskets[ev.basket_id].append(ev)

    cfg = bundle_cfg if bundle_cfg is not None else _bundle_exec_config()
    exec_cache = _exec_cache if _exec_cache is not None else {}
    exit_cache = _exit_cache if _exit_cache is not None else {}
    open_pos_by_date: dict[str, list[tuple[XenonOpenPos, int | None]]] = defaultdict(list)

    by_day: dict[str, float] = {d: 0.0 for d in dates}
    planned_orders = len(events)
    admitted_orders = 0
    filled_orders = 0
    missing_valuation_orders = 0
    two_sided_planned = 0
    two_sided_admitted_active = 0
    admitted_unhedged_count = 0
    admitted_orphan_hedge_count = 0
    two_sided_filled_active = 0
    filled_unhedged_count = 0
    filled_orphan_hedge_count = 0

    ordered_bids = sorted(
        baskets.keys(),
        key=lambda b: (baskets[b][0].date, baskets[b][0].decision_minute, b),
    )
    for bid in ordered_bids:
        b_events = baskets[bid]
        b_date = b_events[0].date
        b_minute = b_events[0].decision_minute
        orders = [e.order for e in b_events]
        ev_by_sym = {e.order.symbol: e for e in b_events}
        decs: dict[str, V59CandidateDecision] = {}
        for e in b_events:
            adm = bool(admit_fn(e))
            assert e.order.side is not None
            decs[e.order.symbol] = V59CandidateDecision(
                symbol=e.order.symbol,
                tag=e.order.tag,
                side=e.order.side,
                admitted=adm,
                rejection_reason=None if adm else "POLICY_VETO",
                tier="STANDARD_CONVICTION" if adm else None,
                catalyst_band="YES" if adm else "NO",
                excursion_band="YES" if adm else "NO",
                red_flag_band="NO",
                max_red_flag_micros=0,
                max_score_lower_tail_micros=0,
                composite_quality_micros=750_000 if adm else 250_000,
            )

        res = apply_basket_hedge_policy(orders, decs, mode=mode, equity_usd=equity_usd)
        reexec_results: dict[str, tuple[float | None, float | None, int | None]] = {}
        drop_exit_minutes: dict[str, int | None] = {}

        if use_bundle_pnl and sessions_by_date is not None and b_date in sessions_by_date:
            sess = sessions_by_date[b_date]
            # Feed mode is strictly exogenous (never consult full-day future quote presence).
            has_5s = b_date in hft_dates
            open_pos_by_date[b_date] = [
                (p, ex_m) for p, ex_m in open_pos_by_date[b_date] if ex_m is None or ex_m > b_minute
            ]
            open_pos = open_pos_by_date[b_date]
            if b_minute == DEFAULT_XENON_POLICY.p2_mid_entry_minute and open_pos:
                planned_orders -= len(orders)
                continue
            exit_override = (
                DEFAULT_XENON_POLICY.p2_mid_exit_minute
                if b_minute == DEFAULT_XENON_POLICY.p2_mid_entry_minute
                else None
            )

            executed: list[XenonPlannedOrder] = []
            pending_legs: list[_PendingBasketLeg] = []
            basket_new_open: list[tuple[XenonOpenPos, int | None]] = []
            for idx, o in enumerate(res.admitted_orders):
                assert o.side is not None and o.bracket is not None
                b_stop_px = o.bracket.stop_price_micros / 1e6
                b_stop_lim_px = o.bracket.stop_limit_price_micros / 1e6
                b_tp_px = (
                    o.bracket.safety_take_profit_price_micros / 1e6
                    if o.bracket.safety_take_profit_price_micros is not None
                    else None
                )
                arr_offset_s = 1 + idx * cfg.leg_latency_s
                if cfg.ofi_mode != "off":
                    leg = _evaluate_leg_execution(
                        sess,
                        o,
                        decision_minute=b_minute,
                        arrival_offset_s=arr_offset_s,
                        config=cfg,
                        has_5s_quotes=has_5s,
                        open_positions=[p for p, _ in open_pos],
                        pending_legs=pending_legs,
                        equity_usd=equity_usd,
                    )
                else:
                    at_s = (
                        (b_minute + 1) * 60 if cfg.collar_mode == "theoretical" else (b_minute + 1) * 60 + arr_offset_s
                    )
                    causal_open = _causal_open_positions_at([p for p, _ in open_pos], pending_legs, at_s)
                    open_key = tuple((p.symbol, p.side, p.shares, round(p.mark_price, 6)) for p in causal_open)
                    ckey = (
                        b_date,
                        b_minute,
                        idx,
                        o.symbol,
                        round(o.notional_usd, 2),
                        o.stop_bps,
                        o.side,
                        round(equity_usd, 2),
                        open_key,
                    )
                    leg_cached = exec_cache.get(ckey)
                    if leg_cached is None:
                        leg_cached = _evaluate_leg_execution(
                            sess,
                            o,
                            decision_minute=b_minute,
                            arrival_offset_s=arr_offset_s,
                            config=cfg,
                            has_5s_quotes=has_5s,
                            open_positions=causal_open,
                            equity_usd=equity_usd,
                        )
                        exec_cache[ckey] = leg_cached
                    leg = leg_cached
                filled_sh = leg.filled_shares if (leg.admitted and leg.filled and leg.filled_shares > 0) else 0
                if leg.admitted and leg.entry_limit_price_micros is not None and leg.planned_shares > 0:
                    pending_legs.append(
                        _PendingBasketLeg(
                            symbol=o.symbol,
                            side=o.side,
                            planned_shares=leg.planned_shares,
                            limit_price_usd=leg.entry_limit_price_micros / 1e6,
                            filled=leg.filled,
                            fill_price_usd=(
                                leg.fill_price_micros / 1e6
                                if (leg.filled and leg.fill_price_micros is not None)
                                else None
                            ),
                            fill_time_s=leg.fill_time_s if leg.filled else None,
                            expire_s=leg.expire_s,
                            fill_bucket_duration_s=leg.fill_bucket_duration_s,
                            filled_shares=filled_sh,
                        )
                    )
                if not (leg.admitted and leg.filled and leg.fill_price_micros is not None and filled_sh > 0):
                    continue
                fill_px_m = leg.fill_price_micros
                ent_m = leg.entry_minute
                allowed = filled_sh
                b_ent = fill_px_m / 1e6
                xkey = (
                    b_date,
                    b_minute,
                    o.symbol,
                    o.side,
                    ent_m,
                    fill_px_m,
                    allowed,
                    o.bracket.stop_price_micros,
                    o.bracket.stop_limit_price_micros,
                    o.bracket.safety_take_profit_price_micros,
                    o.max_hold_minutes,
                    exit_override,
                )
                cached_exit = exit_cache.get(xkey)
                if cached_exit is None:
                    b_ex, _, b_ex_m = _simulate_position_exit(
                        sess,
                        symbol=o.symbol,
                        side=o.side,
                        entry_minute=ent_m,
                        entry_price=b_ent,
                        stop_price=b_stop_px,
                        stop_limit_price=b_stop_lim_px,
                        safety_tp_price=b_tp_px,
                        max_hold_minutes=o.max_hold_minutes,
                        exit_override_minute=exit_override,
                        shares=allowed,
                    )
                    cached_exit = (b_ex, b_ex_m)
                    exit_cache[xkey] = cached_exit
                b_ex, b_ex_m = cached_exit
                full_pnl: float | None = None
                if b_ex is not None and b_ex_m is not None:
                    full_pnl = _compute_net_pnl(
                        side=o.side,
                        shares=allowed,
                        entry_price=b_ent,
                        exit_price=b_ex,
                        cost_bps_per_side=HEADLINE_COST_BPS,
                        session_date=b_date,
                    )
                m29_pnl: float | None = None
                if b_minute == 1 and o.tag.startswith("F3_W1A_"):
                    m29_px, m29_m = _simulate_scheduled_flatten_exit(
                        sess, symbol=o.symbol, start_minute=29, shares=allowed
                    )
                    drop_exit_minutes[o.symbol] = m29_m
                    if m29_px is not None and m29_m is not None:
                        m29_pnl = _compute_net_pnl(
                            side=o.side,
                            shares=allowed,
                            entry_price=b_ent,
                            exit_price=m29_px,
                            cost_bps_per_side=HEADLINE_COST_BPS,
                            session_date=b_date,
                        )
                executed.append(o)
                reexec_results[o.symbol] = (full_pnl, m29_pnl, b_ex_m)
                basket_new_open.append((XenonOpenPos(o.symbol, o.side, allowed, b_ent), b_ex_m))
            open_pos.extend(basket_new_open)
        else:
            executed = [
                o
                for o in res.admitted_orders
                if (ev_by_sym[o.symbol].bundle_filled if use_bundle_pnl else ev_by_sym[o.symbol].theo_filled)
            ]

        p_l = sum(1 for o in orders if o.side == "LONG")
        p_s = sum(1 for o in orders if o.side == "SHORT")
        if p_l > 0 and p_s > 0:
            two_sided_planned += 1
            if res.admitted_orders:
                two_sided_admitted_active += 1
                if res.unhedged_emitted:
                    admitted_unhedged_count += 1
            if executed:
                two_sided_filled_active += 1
                ex_l = sum(1 for o in executed if o.side == "LONG")
                ex_s = sum(1 for o in executed if o.side == "SHORT")
                if ex_l == 0 or ex_s == 0:
                    filled_unhedged_count += 1

        if any(o.tag == "F1_MEGA_HEDGE" for o in res.admitted_orders) and not any(
            o.tag != "F1_MEGA_HEDGE" for o in res.admitted_orders
        ):
            admitted_orphan_hedge_count += 1
        if any(o.tag == "F1_MEGA_HEDGE" for o in executed) and not any(o.tag != "F1_MEGA_HEDGE" for o in executed):
            filled_orphan_hedge_count += 1

        # Recompute counterfactual F3_W1B_DROP selection against ONLY executed legs still open at m=29.
        w1b_drop_sym: str | None = None
        f3_exec = [ev_by_sym[o.symbol] for o in executed if o.tag.startswith("F3_W1A_")]
        d_am_vals = [e.w1b_d_am for e in f3_exec if e.w1b_d_am is not None]
        if d_am_vals:
            d_am = d_am_vals[0]
            opp_open = [
                e
                for e in f3_exec
                if (-1 if e.order.side == "SHORT" else 1) == -d_am
                and (
                    (
                        ex_m_chk := (
                            reexec_results[e.order.symbol][2]
                            if e.order.symbol in reexec_results
                            else (e.bundle_exit_minute if use_bundle_pnl else e.theo_exit_minute)
                        )
                    )
                    is None
                    or ex_m_chk > 29
                )
            ]
            if len(opp_open) >= 2:
                opp_open.sort(key=lambda e: -(-d_am * e.w1a_score))
                w1b_drop_sym = opp_open[-1].order.symbol
                if use_bundle_pnl and sessions_by_date is not None and b_date in open_pos_by_date:
                    open_pos_by_date[b_date] = [
                        (p, drop_exit_minutes[p.symbol] if p.symbol == w1b_drop_sym else ex_m)
                        for p, ex_m in open_pos_by_date[b_date]
                    ]

        admitted_orders += len(res.admitted_orders)
        for o in executed:
            e = ev_by_sym[o.symbol]
            filled_orders += 1
            if o.symbol in reexec_results:
                full_pnl, m29_pnl, _ = reexec_results[o.symbol]
                if e.order.tag.startswith("F3_W1A_") and e.w1b_d_am is not None and o.symbol == w1b_drop_sym:
                    pnl = m29_pnl
                else:
                    pnl = full_pnl
                if pnl is None:
                    missing_valuation_orders += 1
                else:
                    by_day[e.date] += pnl
            else:
                orig_not = e.order.notional_usd
                scale = (o.notional_usd / orig_not) if orig_not > 0.0 else 0.0
                if e.order.tag.startswith("F3_W1A_") and e.w1b_d_am is not None:
                    if o.symbol == w1b_drop_sym:
                        base_pnl = e.bundle_m29_pnl_usd if use_bundle_pnl else e.theo_m29_pnl_usd
                    else:
                        base_pnl = e.bundle_full_hold_pnl_usd if use_bundle_pnl else e.theo_full_hold_pnl_usd
                else:
                    base_pnl = e.bundle_pnl_usd if use_bundle_pnl else e.theo_pnl_usd
                if base_pnl is None:
                    missing_valuation_orders += 1
                else:
                    by_day[e.date] += base_pnl * scale

    series = [by_day[d] for d in dates]
    tot = sum(series)
    n_days = max(1, len(dates))
    admitted_unhedged_rate = (
        round(admitted_unhedged_count / max(1, two_sided_admitted_active), 4) if two_sided_admitted_active else 0.0
    )
    filled_unhedged_rate = (
        round(filled_unhedged_count / max(1, two_sided_filled_active), 4) if two_sided_filled_active else 0.0
    )
    return {
        "mode": mode,
        "plannedOrders": planned_orders,
        "admittedOrders": admitted_orders,
        "admitRate": round(admitted_orders / max(1, planned_orders), 4),
        "filledOrders": filled_orders,
        "fillRate": round(filled_orders / max(1, planned_orders), 4),
        "missingValuationOrders": missing_valuation_orders,
        "equityReferenceUsd": round(equity_usd, 2),
        "twoSidedPlanned": two_sided_planned,
        "twoSidedAdmittedActive": two_sided_admitted_active,
        "admittedUnhedgedBaskets": admitted_unhedged_count,
        "admittedUnhedgedRate": admitted_unhedged_rate,
        "admittedOrphanHedges": admitted_orphan_hedge_count,
        "twoSidedFilledActive": two_sided_filled_active,
        "filledUnhedgedBaskets": filled_unhedged_count,
        "filledUnhedgedRate": filled_unhedged_rate,
        "filledOrphanHedges": filled_orphan_hedge_count,
        # Top-level hedge metrics always reflect executed (filled) positions when use_bundle_pnl=True.
        "twoSidedActive": two_sided_filled_active,
        "unhedgedBaskets": filled_unhedged_count,
        "unhedgedRate": filled_unhedged_rate,
        "orphanHedgesEmitted": filled_orphan_hedge_count,
        "dailyUsd": round(tot / n_days, 2),
        "totalUsd": round(tot, 2),
        "sharpe": round(_compute_sharpe(series), 3),
        "maxDdUsd": round(_compute_max_dd(series), 2),
    }


def _monte_carlo_hedge_sweep(
    events: Sequence[XenonCandidateEvent],
    dates: Sequence[str],
    *,
    veto_rates: Sequence[float] = (0.15, 0.30, 0.50),
    n_trials: int = 200,
    seed: int = 20261221,
    sessions_by_date: Mapping[str, SessionData] | None = None,
    hft_dates: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Deterministic counterfactual Monte Carlo veto sweep (NOT real Jev receipts)."""
    out: dict[str, Any] = {}
    bundle_cfg = _bundle_exec_config()
    exec_cache: dict[tuple[Any, ...], LegExecutionResult] = {}
    exit_cache: dict[tuple[Any, ...], tuple[float | None, int | None]] = {}
    for vr in veto_rates:
        label = f"veto_{round(vr * 100)}pct"
        out[label] = {}
        for mode in ("INDEPENDENT_PER_LEG", "STRICT_HEDGE_PRESERVING", "NET_CAPPED_HEDGE_PRESERVING"):
            rng = random.Random(seed + round(vr * 1000))
            daily_list: list[float] = []
            sr_list: list[float] = []
            dd_list: list[float] = []
            adm_unhdg_list: list[float] = []
            exec_unhdg_list: list[float] = []
            adm_orphan_list: list[float] = []
            exec_orphan_list: list[float] = []
            miss_val_list: list[float] = []
            for _ in range(n_trials):
                mask = {f"{e.basket_id}:{e.order.symbol}": (rng.random() >= vr) for e in events}
                r = _evaluate_basket_policy_panel(
                    events,
                    dates,
                    lambda ev, _m=mask: _m[f"{ev.basket_id}:{ev.order.symbol}"],
                    mode=mode,  # type: ignore[arg-type]
                    use_bundle_pnl=True,
                    sessions_by_date=sessions_by_date,
                    hft_dates=hft_dates,
                    bundle_cfg=bundle_cfg,
                    _exec_cache=exec_cache,
                    _exit_cache=exit_cache,
                )
                daily_list.append(r["dailyUsd"])
                sr_list.append(r["sharpe"])
                dd_list.append(r["maxDdUsd"])
                adm_unhdg_list.append(r["admittedUnhedgedRate"])
                exec_unhdg_list.append(r["filledUnhedgedRate"])
                adm_orphan_list.append(float(r["admittedOrphanHedges"]))
                exec_orphan_list.append(float(r["filledOrphanHedges"]))
                miss_val_list.append(float(r["missingValuationOrders"]))
            out[label][mode] = {
                "meanDailyUsd": round(float(np.mean(daily_list)), 2),
                "meanSharpe": round(float(np.mean(sr_list)), 3),
                "meanMaxDdUsd": round(float(np.mean(dd_list)), 2),
                "meanAdmittedUnhedgedRate": round(float(np.mean(adm_unhdg_list)), 4),
                "meanExecutedUnhedgedRate": round(float(np.mean(exec_unhdg_list)), 4),
                "meanAdmittedOrphanHedges": round(float(np.mean(adm_orphan_list)), 2),
                "meanExecutedOrphanHedges": round(float(np.mean(exec_orphan_list)), 2),
                "meanMissingValuationOrders": round(float(np.mean(miss_val_list)), 2),
            }
    return out


def build_v59_jev_filter_blueprint() -> dict[str, Any]:
    return {
        "schemaVersion": "bayn.jev.protocol.v59-jev-filter-blueprint.v1",
        "baseProtocol": "bayn.jev.protocol.v58",
        "model": V59_JEV_MODEL,
        "stateSchemaVersion": V59_STATE_SCHEMA_VERSION,
        "policySchemaVersion": V59_POLICY_SCHEMA_VERSION,
        "questionCount": 12,
        "primitivesUsed": ["choice", "noul", "score"],
        "boxQuestions": 0,
        "choiceCompanionNoulPairs": dict(sorted(CHOICE_COMPANION_NOULS.items())),
        "redFlagAggregation": (
            "max(xenon_exhaustion_chase_flag, xenon_adverse_reversal_flag, xenon_broken_tape_flag) >= 0.70 -> REJECT"
        ),
        "bimodalScoreGuard": "max(P('0') + P('1')) >= 0.35 -> REJECT",
        "errorHandling": (
            "FAIL_CLOSED_API_ERROR (timeout/HTTP/schema/unit-mass/argmax/score mismatch never admits or bypasses)"
        ),
        "basketHedgeRule": "STRICT_HEDGE_PRESERVING",
        "executionBundle": {
            "name": "BUNDLE_L1_L2T10_L3_G2",
            "shortGate": (
                "evaluateShortLiquidityGateV2 (defaultShortLiquidityGatePolicyV2 for 16 mega-caps, "
                "90% IEX bid-depth for COHR)"
            ),
            "entryAnchor": "TradeAnchoredEntryPolicyV2 (freshTrade +/- 10bp, <=250bp wide-IEX bypass)",
            "graceContinuation": (
                "2m bounded continuation anchored to decision minute with <=25bp anti-chase guard + "
                "readXenonWindow SQL interval '30 minutes' fix for m=29"
            ),
        },
        "latencyBudget": {
            "candidatesPerWindow": "1..4",
            "requestsPerCandidate": 1,
            "parallelDispatch": True,
            "p50MsPerRequest": 98,
            "estimatedLatencyMsPerWindow": 240,
            "hardDeadlineMs": 1000,
            "estimatedCallsPerSession": 7,
            "legacyCallsPerSession": "200..400",
        },
        "postgresPersistence": {
            "requestTable": "jev_evaluation_requests",
            "receiptTable": "jev_evaluation_receipts",
            "resolutionTable": "jev_evaluation_resolutions",
            "batchPlanTable": "jev_batch_plans",
            "requestSchemaVersion": "bayn.jev-evaluation-request.v3",
            "receiptSchemaVersion": "bayn.jev-evaluation-receipt.v3",
        },
        "wave4TypeScriptFiles": [
            (
                "services/bayn/src/jev/v59-xenon-jev-questions.ts "
                "(new: port build_v59_xenon_jev_request, lint, reverse, truth table, applyBasketHedgePolicy)"
            ),
            (
                "services/bayn/src/jev/annotated-chart-renderer.ts "
                "(add XENON_CANDIDATE overlay mode with bounded favorable excursion emerald line)"
            ),
            (
                "services/bayn/src/jev/entry-inference-batch.ts "
                "(parallelize 1..4 Xenon candidate calls inside existing settle-all Effect.forEach)"
            ),
            (
                "services/bayn/src/jev/batch.ts "
                "(register JevBatchPlanVersion.V59Xenon allowing 1..4 candidates per decision window)"
            ),
            (
                "services/bayn/src/jev/decision.ts "
                "(remove v58 zero-inference guard for v59; call applyBasketHedgePolicy before fundXenonEntry)"
            ),
            "services/bayn/src/jev/xenon-orders.ts (wire BUNDLE_L1_L2T10_L3_G2 funding & L1/L2 execution parity)",
            (
                "services/bayn/src/jev/xenon-signals.ts "
                "(emit XenonFeatureInputs metadata alongside XenonPlannedEnterOrder)"
            ),
            (
                "services/bayn/src/jev/protocol.ts & protocol-features.ts & v47-equity-policy.ts "
                "(register bayn.jev.protocol.v59)"
            ),
            (
                "services/bayn/src/db/candidate-observation-postgres.ts "
                "(add interval '30 minutes' to readXenonWindow for m=29)"
            ),
        ],
        "shadowCutoverGate": {
            "initialMode": "OBSERVE_SHADOW",
            "minSessions": 20,
            "minRealJev116Receipts": 120,
            "maxChoiceOrderDrift": 0.10,
            "requirePositiveAdmittedMinusRejectedBps": True,
            "requireZeroUnhedgedBaskets": True,
        },
    }


def _git_head_sha() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return "0" * 40


def run_full_study(
    *,
    iex_sessions: Sequence[SessionData],
    receipt_audit: Mapping[str, Any],
    props_by_date: Mapping[str, Sequence[JevProposalRecord]],
    receipt_extras: Mapping[str, tuple[float | None, str | None]],
    cal_diagnostics: Mapping[str, Any] | None,
    cal_models_by_date: Mapping[str, Any],
    manifest_digests: Mapping[str, Mapping[str, str]],
    commit_sha: str,
    pr_number: int | None,
    pr_merged: bool,
    hft_dates: Collection[str] | None = None,
) -> tuple[dict[str, Any], str]:
    """Run the complete Wave 3 empirical audit + v59 System One blueprint check."""
    # Verify 0 jaggedness violations across all 8 Xenon order tags x both directions
    dummy_png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    all_lint_issues: list[str] = []
    sample_req: PreparedV59Request | None = None
    for tag in (
        "F1_DIR_SEMI",
        "F1_DIR_ETF",
        "F1_MEGA_HEDGE",
        "F3_W1A_L",
        "F3_W1A_S",
        "F3_W1B_ETF",
        "P2_MID_SEMI",
        "P2_MID_ETF",
    ):
        for side in ("LONG", "SHORT"):
            inp = XenonFeatureInputs(
                symbol="NVDA",
                tag=tag,
                side=side,  # type: ignore[arg-type]
                raw_signal_value=25.0 if "F1" in tag or "P2" in tag else 0.5,
                atr10_bps=240.0,
                vol_scale=1.0,
                dvol10_usd=1_000_000_000.0,
                tob_usd=45_000.0,
                spread_bps=1.2,
                wide_recovered=False,
                stop_bps=300 if "F3_W1A" in tag else 150,
            )
            built = build_v59_xenon_jev_request(inp, png_base64=dummy_png)
            if sample_req is None:
                sample_req = built
            issues = lint_v59_xenon_jev_request(built.request)
            all_lint_issues.extend(f"{tag}:{side}:{i.code}:{i.path}" for i in issues)

    assert sample_req is not None
    primitives_used = sorted({q["type"] for q in sample_req.request["questions"].values()})
    question_count = sample_req.question_count

    resolved_hft_dates = resolve_ex_ante_hft_dates(iex_sessions, hft_dates)
    events_34d, dates_34d = generate_xenon_candidate_events(
        iex_sessions,
        start_date="2026-11-02",
        end_date="2026-12-18",
        hft_dates=resolved_hft_dates,
    )
    events_23d = [e for e in events_34d if e.is_hft_date]
    dates_23d = [d for d in dates_34d if d in resolved_hft_dates]

    # Causal overlap sweep
    def _join(events: Sequence[XenonCandidateEvent], max_lag_m: float, *, same_dir: bool) -> list[MatchedReceiptJoin]:
        joins: list[MatchedReceiptJoin] = []
        for ev in events:
            xenon_t = float(ev.decision_minute + 1)
            dsign = 1 if ev.order.side == "LONG" else -1
            cands = [
                p
                for p in props_by_date.get(ev.date, ())
                if p.symbol == ev.order.symbol
                and (not same_dir or p.direction == dsign)
                and 0.0 <= (xenon_t - p.decision_minute) <= max_lag_m
            ]
            if not cands:
                continue
            best = max(cands, key=lambda p: (p.decision_minute, p.p_min2))
            model = cal_models_by_date.get(ev.date)
            ev_r = model.score_multiplier(best).ev_r if model is not None else None
            obs_v, reg_v = receipt_extras.get(best.proposal_id, (None, None))
            joins.append(
                MatchedReceiptJoin(
                    candidate=ev,
                    proposal=best,
                    lag_minutes=round(xenon_t - best.decision_minute, 3),
                    cal_ev_r=ev_r,
                    v53_pass=best.passes_v53_confirmation(),
                    target_obstructed=obs_v,
                    intraday_regime=reg_v,
                )
            )
        return joins

    overlap_table: dict[str, dict[str, Any]] = {}
    for label, lag_m, sdir in (
        ("exact_min_same_dir_1m", 1.0, True),
        ("causal_5m_same_dir", 5.0, True),
        ("causal_5m_any_dir", 5.0, False),
        ("causal_15m_same_dir", 15.0, True),
        ("causal_30m_same_dir", 30.0, True),
        ("causal_same_day_same_dir", 390.0, True),
    ):
        j34 = _join(events_34d, lag_m, same_dir=sdir)
        j23 = _join(events_23d, lag_m, same_dir=sdir)
        overlap_table[label] = {
            "34dCount": len(j34),
            "34dTotal": len(events_34d),
            "34dRate": round(len(j34) / max(1, len(events_34d)), 4),
            "34dByMinute": dict(sorted(Counter(str(x.candidate.decision_minute) for x in j34).items())),
            "23dCount": len(j23),
            "23dTotal": len(events_23d),
            "23dRate": round(len(j23) / max(1, len(events_23d)), 4),
        }

    primary_joins = _join(events_34d, 5.0, same_dir=True)
    primary_joins_23d = _join(events_23d, 5.0, same_dir=True)

    def _split_metrics(
        joins: Sequence[MatchedReceiptJoin],
        pred: Any,
        dates: Sequence[str],
        *,
        use_bundle: bool,
    ) -> dict[str, Any]:
        adm: list[tuple[float, float, str]] = []
        rej: list[tuple[float, float, str]] = []
        missing_val = 0
        for j in joins:
            if use_bundle:
                if not j.candidate.bundle_filled:
                    continue
                if j.candidate.bundle_valuation_missing:
                    missing_val += 1
                    continue
                ret_v = j.candidate.bundle_ret_bps
                pnl_v = j.candidate.bundle_pnl_usd
            else:
                if not j.candidate.theo_filled:
                    continue
                if j.candidate.theo_valuation_missing:
                    missing_val += 1
                    continue
                ret_v = j.candidate.theo_ret_bps
                pnl_v = j.candidate.theo_pnl_usd
            if ret_v is None or pnl_v is None:
                missing_val += 1
                continue
            (adm if pred(j) else rej).append((ret_v, pnl_v, j.candidate.date))
        return {
            "admitted": _group_stats(adm, dates),
            "rejected": _group_stats(rej, dates),
            "missingValuation": missing_val,
        }

    ev_vals = [j.cal_ev_r for j in primary_joins if j.cal_ev_r is not None]
    ev_median = float(np.median(ev_vals)) if ev_vals else 0.0

    discrimination_34d_theo = {
        "v53_pass": _split_metrics(primary_joins, lambda j: j.v53_pass, dates_34d, use_bundle=False),
        "setup_confirmed_ge_070": _split_metrics(
            primary_joins, lambda j: j.proposal.setup_noul >= 0.70, dates_34d, use_bundle=False
        ),
        "stop_invalidates_ge_070": _split_metrics(
            primary_joins, lambda j: j.proposal.stop_noul >= 0.70, dates_34d, use_bundle=False
        ),
        "p_min2_ge_070": _split_metrics(
            primary_joins, lambda j: j.proposal.p_min2 >= 0.70, dates_34d, use_bundle=False
        ),
        "cal_only_ev_gt_0": _split_metrics(
            primary_joins, lambda j: j.cal_ev_r is not None and j.cal_ev_r > 0.0, dates_34d, use_bundle=False
        ),
        "cal_only_ev_ge_median": _split_metrics(
            primary_joins, lambda j: j.cal_ev_r is not None and j.cal_ev_r >= ev_median, dates_34d, use_bundle=False
        ),
        "target_obstructed_le_030": _split_metrics(
            [j for j in primary_joins if j.target_obstructed is not None],
            lambda j: j.target_obstructed is not None and j.target_obstructed <= 0.30,
            dates_34d,
            use_bundle=False,
        ),
    }
    discrimination_34d_bundle = {
        "v53_pass": _split_metrics(primary_joins, lambda j: j.v53_pass, dates_34d, use_bundle=True),
        "p_min2_ge_070": _split_metrics(primary_joins, lambda j: j.proposal.p_min2 >= 0.70, dates_34d, use_bundle=True),
    }
    discrimination_23d_bundle = {
        "v53_pass": _split_metrics(primary_joins_23d, lambda j: j.v53_pass, dates_23d, use_bundle=True),
    }

    # Sensitivity check: wider causal <= 30m same-dir window
    joins_30m = _join(events_34d, 30.0, same_dir=True)
    disc_30m_theo = {
        "v53_pass": _split_metrics(joins_30m, lambda j: j.v53_pass, dates_34d, use_bundle=False),
        "p_min2_ge_070": _split_metrics(joins_30m, lambda j: j.proposal.p_min2 >= 0.70, dates_34d, use_bundle=False),
    }

    # Basket-hedge policy comparison (re-executes admitted/resized baskets with BUNDLE_L1_L2T10_L3_G2):
    sessions_by_date = {s.date: s for s in iex_sessions}
    panel_cfg = _bundle_exec_config()
    shared_exec_cache: dict[tuple[Any, ...], LegExecutionResult] = {}
    shared_exit_cache: dict[tuple[Any, ...], tuple[float | None, int | None]] = {}

    # (1) Real matched receipts (pass-through when unmatched vs fail-closed when unmatched)
    matched_pass_map = {f"{j.candidate.basket_id}:{j.candidate.order.symbol}": j.v53_pass for j in primary_joins}
    hedge_real_passthrough = {
        mode: _evaluate_basket_policy_panel(
            events_34d,
            dates_34d,
            lambda ev: matched_pass_map.get(f"{ev.basket_id}:{ev.order.symbol}", True),
            mode=mode,  # type: ignore[arg-type]
            use_bundle_pnl=True,
            sessions_by_date=sessions_by_date,
            hft_dates=resolved_hft_dates,
            bundle_cfg=panel_cfg,
            _exec_cache=shared_exec_cache,
            _exit_cache=shared_exit_cache,
        )
        for mode in ("INDEPENDENT_PER_LEG", "STRICT_HEDGE_PRESERVING", "NET_CAPPED_HEDGE_PRESERVING")
    }
    hedge_real_failclosed = {
        mode: _evaluate_basket_policy_panel(
            events_34d,
            dates_34d,
            lambda ev: matched_pass_map.get(f"{ev.basket_id}:{ev.order.symbol}", False),
            mode=mode,  # type: ignore[arg-type]
            use_bundle_pnl=True,
            sessions_by_date=sessions_by_date,
            hft_dates=resolved_hft_dates,
            bundle_cfg=panel_cfg,
            _exec_cache=shared_exec_cache,
            _exit_cache=shared_exit_cache,
        )
        for mode in ("INDEPENDENT_PER_LEG", "STRICT_HEDGE_PRESERVING", "NET_CAPPED_HEDGE_PRESERVING")
    }

    # (2) Counterfactual deterministic causal proxy filter over all 34d & 23d HFT baskets
    hedge_proxy_34d_bundle = {
        mode: _evaluate_basket_policy_panel(
            events_34d,
            dates_34d,
            lambda ev: ev.proxy_admitted,
            mode=mode,  # type: ignore[arg-type]
            use_bundle_pnl=True,
            sessions_by_date=sessions_by_date,
            hft_dates=resolved_hft_dates,
            bundle_cfg=panel_cfg,
            _exec_cache=shared_exec_cache,
            _exit_cache=shared_exit_cache,
        )
        for mode in ("INDEPENDENT_PER_LEG", "STRICT_HEDGE_PRESERVING", "NET_CAPPED_HEDGE_PRESERVING")
    }
    hedge_proxy_23d_bundle = {
        mode: _evaluate_basket_policy_panel(
            events_23d,
            dates_23d,
            lambda ev: ev.proxy_admitted,
            mode=mode,  # type: ignore[arg-type]
            use_bundle_pnl=True,
            sessions_by_date=sessions_by_date,
            hft_dates=resolved_hft_dates,
            bundle_cfg=panel_cfg,
            _exec_cache=shared_exec_cache,
            _exit_cache=shared_exit_cache,
        )
        for mode in ("INDEPENDENT_PER_LEG", "STRICT_HEDGE_PRESERVING", "NET_CAPPED_HEDGE_PRESERVING")
    }

    # (3) Counterfactual Monte Carlo veto sweep (200 trials, fixed seed) on 34d BUNDLE_L1_L2T10_L3_G2
    mc_sweep_34d = _monte_carlo_hedge_sweep(
        events_34d,
        dates_34d,
        sessions_by_date=sessions_by_date,
        hft_dates=resolved_hft_dates,
    )

    # Full-tape unfiltered baselines (valued fills only; missing valuations counted separately)
    base_34d_theo = _group_stats(
        [
            (e.theo_ret_bps, e.theo_pnl_usd, e.date)
            for e in events_34d
            if e.theo_filled
            and not e.theo_valuation_missing
            and e.theo_ret_bps is not None
            and e.theo_pnl_usd is not None
        ],
        dates_34d,
    )
    base_34d_bundle = _group_stats(
        [
            (e.bundle_ret_bps, e.bundle_pnl_usd, e.date)
            for e in events_34d
            if e.bundle_filled
            and not e.bundle_valuation_missing
            and e.bundle_ret_bps is not None
            and e.bundle_pnl_usd is not None
        ],
        dates_34d,
    )
    base_23d_bundle = _group_stats(
        [
            (e.bundle_ret_bps, e.bundle_pnl_usd, e.date)
            for e in events_23d
            if e.bundle_filled
            and not e.bundle_valuation_missing
            and e.bundle_ret_bps is not None
            and e.bundle_pnl_usd is not None
        ],
        dates_23d,
    )
    missing_val_counts = {
        "34dTheoMissing": sum(1 for e in events_34d if e.theo_filled and e.theo_valuation_missing),
        "34dBundleMissing": sum(1 for e in events_34d if e.bundle_filled and e.bundle_valuation_missing),
        "23dBundleMissing": sum(1 for e in events_23d if e.bundle_filled and e.bundle_valuation_missing),
    }

    v53_adm = discrimination_34d_theo["v53_pass"]["admitted"]
    v53_rej = discrimination_34d_theo["v53_pass"]["rejected"]
    blueprint = build_v59_jev_filter_blueprint()

    key_findings = [
        (
            f"Vault premise audit: live-pg/jev_completed_receipts.tsv.gz contains {receipt_audit['totalRows']} "
            f"READY rows (not 49,539) and {receipt_audit['jev116ReceiptCount']} jev-1.16.0 rows "
            f"(equity RECEIVED: {receipt_audit['equityReceivedByModel']}); "
            "jev-1.16.0 cutover occurred after the 2026-12-18 vault freeze."
        ),
        (
            f"Causal receipt overlap on 34d Xenon v2d ({len(events_34d)} ENTER candidates): "
            f"exact-1m={overlap_table['exact_min_same_dir_1m']['34dCount']}/{len(events_34d)} "
            f"({overlap_table['exact_min_same_dir_1m']['34dRate'] * 100:.2f}%), "
            f"<=5m same-dir={len(primary_joins)}/{len(events_34d)} "
            f"({len(primary_joins) / max(1, len(events_34d)) * 100:.2f}%, ALL at m=180 P2_MID_SEMI; "
            f"0/136 at m=1 because 0 legacy receipts completed before m=2)."
        ),
        (
            f"Discrimination on the {len(primary_joins)} real <=5m matched jev-1.14.0 P2_MID_SEMI receipts "
            f"(THEO 3bp/side): v53_pass=True n={v53_adm['n']} WR={v53_adm['winRate']} mean={v53_adm['meanBps']}bps "
            f"vs v53_pass=False n={v53_rej['n']} WR={v53_rej['winRate']} mean={v53_rej['meanBps']}bps; "
            "all 9 had negative legacy cal_only EV because cal_only was fit to tight-stop structural-recovery prompts."
        ),
        (
            "Hedge-preserving basket policy "
            f"(counterfactual 34d proxy veto "
            f"{(1.0 - hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['admitRate']) * 100:.1f}% rate, "
            "BUNDLE_L1_L2T10_L3_G2): "
            "INDEPENDENT "
            f"adm_unhedged={hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['admittedUnhedgedRate'] * 100:.1f}% "
            f"exec_unhedged={hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['filledUnhedgedRate'] * 100:.1f}% "
            f"exec_orphan={hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['filledOrphanHedges']} "
            f"daily=${hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['dailyUsd']:+.2f} "
            f"SR={hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['sharpe']:+.3f} "
            f"DD=${hedge_proxy_34d_bundle['INDEPENDENT_PER_LEG']['maxDdUsd']:.2f} vs "
            "STRICT_HEDGE_PRESERVING "
            f"adm_unhedged={hedge_proxy_34d_bundle['STRICT_HEDGE_PRESERVING']['admittedUnhedgedRate'] * 100:.1f}% "
            f"exec_unhedged={hedge_proxy_34d_bundle['STRICT_HEDGE_PRESERVING']['filledUnhedgedRate'] * 100:.1f}% "
            f"exec_orphan={hedge_proxy_34d_bundle['STRICT_HEDGE_PRESERVING']['filledOrphanHedges']} "
            f"daily=${hedge_proxy_34d_bundle['STRICT_HEDGE_PRESERVING']['dailyUsd']:+.2f} "
            f"SR={hedge_proxy_34d_bundle['STRICT_HEDGE_PRESERVING']['sharpe']:+.3f} "
            f"DD=${hedge_proxy_34d_bundle['STRICT_HEDGE_PRESERVING']['maxDdUsd']:.2f}."
        ),
        (
            f"v59 System One blueprint ready: {question_count} single-stage questions ({primitives_used}, 0 box), "
            f"{len(all_lint_issues)} jaggedness.json violations across all 8 tags x 2 directions, "
            "27-cell exact integer truth table, max red-flag veto >=0.70, bimodal Score P(0)+P(1)>=0.35 guard, "
            "fail-closed API errors, ~240ms parallel latency/window (~7 calls/session)."
        ),
    ]

    metrics: dict[str, Any] = {
        "arm": ARM_NAME,
        "wave": WAVE_NAME,
        "branch": BRANCH_NAME,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": VERDICT_SHADOW_REQUIRED,
        "diagnosticsKind": DIAGNOSTICS_KIND,
        "hftFeedSelection": "EX_ANTE",
        "hftDatesCount": len(resolved_hft_dates),
        "equityReferenceUsd": round(DEFAULT_EQUITY_USD, 2),
        "missingValuationCounts": missing_val_counts,
        "receiptOverlapCount": len(primary_joins),
        "receiptTotalXenonCandidates": len(events_34d),
        "jevAdmittedWinRate": v53_adm["winRate"],
        "jevRejectedWinRate": v53_rej["winRate"],
        "jevAdmittedMeanBps": v53_adm["meanBps"],
        "jevRejectedMeanBps": v53_rej["meanBps"],
        "jaggednessViolations": len(all_lint_issues),
        "questionCount": question_count,
        "primitivesUsed": primitives_used,
        "estimatedLatencyMsPerWindow": blueprint["latencyBudget"]["estimatedLatencyMsPerWindow"],
        "basketHedgeRule": blueprint["basketHedgeRule"],
        "v59JevFilterBlueprint": blueprint,
        "keyFindings": key_findings,
    }

    lines: list[str] = []
    lines.append("=" * 96)
    lines.append("BAYN WAVE 3 — XENON -> JEV SYSTEM ONE (jev-1.16.0) FINAL FILTER DESIGN & EMPIRICAL STUDY")
    lines.append("=" * 96)
    lines.append(f"Branch:          {BRANCH_NAME}")
    lines.append(f"Commit SHA:      {commit_sha}")
    lines.append(f"PR Number:       {pr_number if pr_number is not None else 'PENDING'}")
    lines.append(f"PR Merged:       {pr_merged}")
    lines.append(f"Verdict:         {VERDICT_SHADOW_REQUIRED}")
    lines.append(f"Diagnostics:     {DIAGNOSTICS_KIND}")
    lines.append(f"HFT Feed Select: EX_ANTE (n={len(resolved_hft_dates)})")
    lines.append(f"Equity Basis:    ${DEFAULT_EQUITY_USD:,.2f} fixed/session (3bp/side + SEC/CAT/TAF fees)")
    lines.append(f"Missing ValCnt:  {json.dumps(missing_val_counts, sort_keys=True)}")
    lines.append("")
    lines.append("1. VERIFIED IMMUTABLE VAULT SHA-256 DIGESTS")
    lines.append("-" * 96)
    for vname, dmap in sorted(manifest_digests.items()):
        lines.append(f"[{vname}]")
        for rel, dig in sorted(dmap.items()):
            lines.append(f"  {dig}  {rel}")
    lines.append("")
    lines.append("2. PREMISE AUDIT — REAL VAULT RECEIPT INVENTORY (live-pg/jev_completed_receipts.tsv.gz)")
    lines.append("-" * 96)
    lines.append(f"  {json.dumps(dict(sorted(receipt_audit.items())), sort_keys=True)}")
    if cal_diagnostics is not None:
        lines.append(f"  Full-corpus calibration diagnostics summary: {json.dumps(cal_diagnostics, sort_keys=True)}")
    lines.append("")
    lines.append("3. UNFILTERED XENON v2d BASELINES (34D & 23D HFT-5S, 3bp/side)")
    lines.append("-" * 96)
    lines.append(f"  34D THEORETICAL_V2D:       {json.dumps(base_34d_theo, sort_keys=True)}")
    lines.append(f"  34D BUNDLE_L1_L2T10_L3_G2: {json.dumps(base_34d_bundle, sort_keys=True)}")
    lines.append(f"  23D BUNDLE_L1_L2T10_L3_G2: {json.dumps(base_23d_bundle, sort_keys=True)}")
    lines.append("")
    lines.append("4. CAUSAL RECEIPT OVERLAP ACROSS XENON v2d CANDIDATES (jev_completed_at <= bar_close)")
    lines.append("-" * 96)
    for k, v in overlap_table.items():
        lines.append(f"  {k:<28} {json.dumps(v, sort_keys=True)}")
    lines.append("")
    lines.append("5. EXACT <=5M SAME-DIR MATCHED RECEIPTS (34D)")
    lines.append("-" * 96)
    for j in primary_joins:
        ev_s = f"{j.cal_ev_r:+.4f}" if j.cal_ev_r is not None else "None"
        obs_s = f"{j.target_obstructed:.2f}" if j.target_obstructed is not None else "None"
        theo_s = f"{j.candidate.theo_ret_bps:+.1f}" if j.candidate.theo_ret_bps is not None else "MISSING"
        bndl_s = f"{j.candidate.bundle_ret_bps:+.1f}" if j.candidate.bundle_ret_bps is not None else "MISSING"
        lines.append(
            f"  {j.candidate.date} m={j.candidate.decision_minute:<3} {j.candidate.order.symbol:<5} "
            f"{j.candidate.order.side:<5} {j.candidate.order.tag:<12} lag={j.lag_minutes:.2f}m "
            f"model={j.proposal.model_version} setup={j.proposal.setup_noul:.2f} stop={j.proposal.stop_noul:.2f} "
            f"p_min2={j.proposal.p_min2:.2f} obs={obs_s} reg={j.intraday_regime} v53={j.v53_pass} "
            f"cal_ev={ev_s} theo_bps={theo_s} bndl_bps={bndl_s}"
        )
    lines.append("")
    lines.append("6. DISCRIMINATION METRICS ON MATCHED REAL RECEIPTS")
    lines.append("-" * 96)
    lines.append(f"  34D <=5m THEO:   {json.dumps(discrimination_34d_theo, sort_keys=True)}")
    lines.append(f"  34D <=5m BUNDLE: {json.dumps(discrimination_34d_bundle, sort_keys=True)}")
    lines.append(f"  23D <=5m BUNDLE: {json.dumps(discrimination_23d_bundle, sort_keys=True)}")
    lines.append(f"  34D <=30m THEO:  {json.dumps(disc_30m_theo, sort_keys=True)}")
    lines.append("")
    lines.append("7. BASKET-HEDGE POLICY COMPARISON")
    lines.append("-" * 96)
    lines.append("  [A] Real <=5m matched receipts (pass-through when unmatched, 34D BUNDLE):")
    for m, r in hedge_real_passthrough.items():
        lines.append(f"    {m:<28} {json.dumps(r, sort_keys=True)}")
    lines.append("  [B] Real <=5m matched receipts (fail-closed when unmatched, 34D BUNDLE):")
    for m, r in hedge_real_failclosed.items():
        lines.append(f"    {m:<28} {json.dumps(r, sort_keys=True)}")
    lines.append("  [C] COUNTERFACTUAL causal candle-proxy filter (NOT real Jev receipts, 34D BUNDLE):")
    for m, r in hedge_proxy_34d_bundle.items():
        lines.append(f"    {m:<28} {json.dumps(r, sort_keys=True)}")
    lines.append("  [D] COUNTERFACTUAL causal candle-proxy filter (NOT real Jev receipts, 23D HFT BUNDLE):")
    for m, r in hedge_proxy_23d_bundle.items():
        lines.append(f"    {m:<28} {json.dumps(r, sort_keys=True)}")
    lines.append("  [E] COUNTERFACTUAL Monte Carlo veto sweep (200 trials, seed=20261221, 34D BUNDLE):")
    for vr_k, vmap in sorted(mc_sweep_34d.items()):
        lines.append(f"    {vr_k}: {json.dumps(vmap, sort_keys=True)}")
    lines.append("")
    lines.append("8. v59 SYSTEM ONE QUESTION BANK & JAGGEDNESS VERIFICATION")
    lines.append("-" * 96)
    lines.append(f"  Model:                {V59_JEV_MODEL}")
    lines.append(f"  Question count:       {question_count}")
    lines.append(f"  Primitives used:      {primitives_used}")
    lines.append(f"  Jaggedness issues:    {len(all_lint_issues)} {all_lint_issues}")
    lines.append(f"  Choice companions:    {json.dumps(dict(sorted(CHOICE_COMPANION_NOULS.items())), sort_keys=True)}")
    lines.append(f"  Sample canonicalHash: {sample_req.canonical_hash}")
    lines.append(f"  Sample wireOrderHash: {sample_req.wire_order_hash}")
    for qname, qdef in sample_req.request["questions"].items():
        lines.append(f"  - [{qdef['type']}] {qname}: {qdef['instructions']['question']}")
    lines.append("")
    lines.append("9. WAVE 4 bayn.jev.protocol.v59 BLUEPRINT")
    lines.append("-" * 96)
    lines.append(json.dumps(blueprint, indent=2, sort_keys=True))
    lines.append("")
    return metrics, "\n".join(lines) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Wave 3 Xenon -> Jev System One filter study")
    parser.add_argument("--compound-vault", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-vault", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--proof-out", type=Path, default=DEFAULT_PROOF_OUT)
    parser.add_argument("--metrics-out", type=Path, default=DEFAULT_METRICS_OUT)
    parser.add_argument("--commit-sha", type=str, default="")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-merged", action="store_true")
    args = parser.parse_args(argv)

    cmp_required = (
        "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
        "live-pg/jev_completed_receipts.tsv.gz",
        "sip-multiyear/calendar_2024_2026.json",
    )
    hft_required = (
        "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
        "hft_5s_trades_20261111_20261218.tsv.gz",
    )
    cmp_digests = verify_vault_manifest(args.compound_vault, EXPECTED_COMPOUND_MANIFEST_SHA256, cmp_required)
    hft_digests = verify_vault_manifest(args.hft_vault, EXPECTED_HFT_MANIFEST_SHA256, hft_required)

    calendar = load_session_calendar(args.compound_vault)
    iex_sessions = load_iex_sessions(args.compound_vault, args.hft_vault, calendar)
    receipts_path = args.compound_vault / "live-pg/jev_completed_receipts.tsv.gz"
    receipt_audit = audit_raw_receipts_tsv(receipts_path)

    rth_bars, pre_bars, prev_close, qqq_vwap = load_iex_bars(
        args.compound_vault / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    )
    props_by_date = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_close, qqq_vwap)
    receipt_extras = _load_receipt_extras(receipts_path)
    cal_fit = fit_walk_forward_models(props_by_date, rth_bars, feature_set="cal_only")
    cal_diag_full = compute_calibration_diagnostics(props_by_date, rth_bars)
    cal_diag_summary = {
        "totalEvaluated": cal_diag_full.get("totalEvaluated"),
        "rawTbs10Summary": cal_diag_full.get("rawTbs10Summary"),
        "rawWin15Summary": cal_diag_full.get("rawWin15Summary"),
        "calOnlyOosAuc": round(cal_fit.cal_auc, 4) if cal_fit.cal_auc is not None else None,
        "calOnlyOosBrier": round(cal_fit.cal_brier, 4) if cal_fit.cal_brier is not None else None,
        "calOnlyOosDates": len(cal_fit.oos_dates),
    }

    commit_sha = args.commit_sha.strip() or _git_head_sha()
    metrics, proof_text = run_full_study(
        iex_sessions=iex_sessions,
        receipt_audit=receipt_audit,
        props_by_date=props_by_date,
        receipt_extras=receipt_extras,
        cal_diagnostics=cal_diag_summary,
        cal_models_by_date=cal_fit.models_by_date,
        manifest_digests={"jev-compound-v1": cmp_digests, "jev-hft-pack-v1": hft_digests},
        commit_sha=commit_sha,
        pr_number=args.pr_number,
        pr_merged=bool(args.pr_merged),
    )

    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.write_text(proof_text, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
