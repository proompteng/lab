"""Shadow-only Jev challenger with event-time causality, limits, and v59 binding.

Offline research module in ``bayn_research.jev``. Never submits orders, activates
a trading policy, raises risk or authority, reads credentials, accesses databases,
or fabricates missing Jev answers.

Key invariants:
- Fixed current capital (``$93,005.28``) and ``SHADOW_ONLY`` authority guard.
- Duplicate session dates fail closed with ``ValueError``.
- Version-bound approvals:
  - Legacy receipts (``jev-1.13.0``, ``jev-1.14.0``) require ``jev_status == "RECEIVED"``,
    recorded answers, binary joint confirmation, and structural facts; v59 payloads are
    rejected on legacy receipts.
  - v59 receipts (``jev-1.16.0``) require a recorded ``(request, raw_response)`` pair
    whose request ``symbol``, ``direction``, and ``tag`` match the proposal exactly.
    Supports ``CONVICTION`` and ``VETO_ONLY`` modes matching ``v59-xenon-filter.ts``.
  - ``no_approval_control`` admits ALL ``READY`` proposals (including ``NOT_DISPATCHED``,
    ``FAILED``, and missing-answer rows) so Jev's selection and latency effects are measured
    against the true unfiltered stream.
- Causal non-Jev sizing (``log(raw_rr)``, ``log(stop_bps)``) trained strictly on prior
  sessions with ``sizing_cost_slippage_bps_per_side`` decoupled from evaluation slippage.
- True chronological discrete-event replay engine:
  - Pending orders retain slot, symbol, cluster, gross/net, cash/collateral, and risk
    reservations until their execution outcome is observable on the decision clock.
  - Fills honor optional entry limit collars and are bounded by committed dollar notional,
    committed dollar risk, and live free cash/short collateral at executable prices.
  - ``accum_30s_vol_capped`` interleaves exit monitoring from the first fill bucket and
    cancels any remaining working entry immediately when an exit triggers.
  - Confirmed fills whose exit data is missing are preserved as unresolved funded positions
    (``complete=False``), never discarded as unexecuted entries.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

from bayn_research.jev.compound_stack_w2 import (
    BreadthSnapshot,
    passes_v54_structural,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    resolve_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    DEFAULT_SHORT_COLLATERAL_RATIO,
    EXCLUDED_BREAKDOWN_SETUPS,
    SYMBOL_CLUSTERS,
    JevProposalRecord,
    MinuteBar,
    _extract_answer_noul,
    _extract_composite_rank,
    _extract_modeled_rr,
    _floor_div_shares,
    calculate_effective_regulatory_fees,
    is_symbol_masked,
    load_iex_bars,
    simulate_proposal_outcome,
)
from bayn_research.jev.xenon_jev_filter_study import (
    RED_FLAG_NOUL_KEYS,
    SCALE,
    V59_JEV_MODEL,
    V59_POLICY,
    V59_QUESTION_NAMES,
    ConvictionTier,
    V59CandidateDecision,
    V59ContractError,
    _band_for_noul_micros,
    _compute_regime_quality_micros,
    _compute_vwap_quality_micros,
    _to_micros,
    decode_v59_jev_response,
    evaluate_v59_xenon_candidate,
    map_xenon_tag_to_semantics,
    shrink_score_to_micros,
)

NY_TZ = ZoneInfo("America/New_York")
EPOCH_UTC = datetime(1970, 1, 1, tzinfo=UTC)

CURRENT_CAPITAL_USD = 93_005.28
SHADOW_ONLY_AUTHORITY = "SHADOW_ONLY"
SHADOW_VERDICT = "SHADOW_ONLY_PENDING_LIVE_COHORT"

LEGACY_MODEL_VERSIONS: frozenset[str] = frozenset({"jev-1.13.0", "jev-1.14.0"})
V59_MODEL_VERSION = V59_JEV_MODEL  # "jev-1.16.0"

DEFAULT_COMPOUND_DIR = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_DIR = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
DEFAULT_OUTPUT_DIR = Path("/tmp/shadow-challenger-eval")

ApprovalMode = Literal["version_bound", "no_approval_control"]
V59AdmissionMode = Literal["CONVICTION", "VETO_ONLY"]
SizingMode = Literal["legacy_rr_only", "causal_rr_stop", "cold_start_unit"]
FillMode = Literal["one_shot_quote", "accum_30s_vol_capped", "bar_1m_spread"]
DecisionClock = Literal["completed_at", "observed_at"]
IncompleteExitPolicy = Literal["mark_incomplete", "raise"]


# ---------------------------------------------------------------------------
# 1. Config & validation helpers
# ---------------------------------------------------------------------------


def _validate_unique_dates(dates: Sequence[str]) -> tuple[str, ...]:
    ordered = tuple(dates)
    counts = Counter(ordered)
    dups = sorted(d for d, n in counts.items() if n > 1)
    if dups:
        raise ValueError(f"Duplicate session dates are not allowed: {dups}")
    return ordered


def _session_open_utc_ms(session_date: str) -> int:
    y, m, d = int(session_date[0:4]), int(session_date[5:7]), int(session_date[8:10])
    return int((datetime(y, m, d, 9, 30, 0, tzinfo=NY_TZ).astimezone(UTC) - EPOCH_UTC).total_seconds() * 1000)


def _parse_iso_ms(ts: str) -> int:
    return int((datetime.fromisoformat(ts.replace("Z", "+00:00")) - EPOCH_UTC).total_seconds() * 1000)


def _fast_parse_iso_ms(ts: str) -> int:
    dt = datetime(int(ts[0:4]), int(ts[5:7]), int(ts[8:10]), int(ts[11:13]), int(ts[14:16]), int(ts[17:19]), tzinfo=UTC)
    return int((dt - EPOCH_UTC).total_seconds() * 1000)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_vault_manifests(compound_dir: Path, hft_dir: Path) -> dict[str, str]:
    c_manifest = _sha256_file(compound_dir / "MANIFEST.json")
    if c_manifest != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_manifest} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    h_manifest = _sha256_file(hft_dir / "MANIFEST.json")
    if h_manifest != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_manifest} != {EXPECTED_HFT_MANIFEST_SHA256}")
    return {"compoundManifestSha256": c_manifest, "hftManifestSha256": h_manifest}


def _find_repo_root() -> Path:
    here = Path(__file__).resolve()
    for parent in (here, *here.parents):
        if (parent / ".git").exists():
            return parent
    raise RuntimeError(f"Could not locate git repository root above {here}")


def _ensure_external_output_dir(output_dir: Path) -> None:
    resolved = output_dir.resolve()
    repo_root = _find_repo_root().resolve()
    if resolved == repo_root or repo_root in resolved.parents:
        raise ValueError(f"Output directory must live outside the repository checkout: {resolved}")
    output_dir.mkdir(parents=True, exist_ok=True)


@dataclass(frozen=True)
class ShadowChallengerConfig:
    """Configuration for the shadow Jev challenger and paired controls."""

    name: str = "CHALLENGER_SHADOW"
    authority: str = SHADOW_ONLY_AUTHORITY
    starting_equity_usd: float = CURRENT_CAPITAL_USD
    approval_mode: ApprovalMode = "version_bound"
    v59_admission_mode: V59AdmissionMode = "CONVICTION"
    legacy_confirmation_floor: float = 0.70
    decision_clock: DecisionClock = "completed_at"
    sizing_mode: SizingMode = "causal_rr_stop"
    spread_deducted_labels: bool = True
    spread_aware_cost_r: bool = True
    sizing_cost_slippage_bps_per_side: float = 2.0
    fill_mode: FillMode = "one_shot_quote"
    entry_limit_slippage_bps: float | None = 10.0
    accumulation_buckets: int = 6
    accumulation_vol_cap_rate: float = 0.25
    entry_delay_ms: int = 0
    extra_slippage_bps_per_side: float = 2.0
    max_entry_spread_bps: float = 20.0
    charge_exit_quote_spread: bool = True
    incomplete_exit_policy: IncompleteExitPolicy = "mark_incomplete"
    target_extension_multiplier: float = 1.5
    rr_cap: float = 2.0
    ev_scale: float = 3.0
    max_multiplier: float = 1.5
    warmup_sessions: int = 5
    c_reg: float = 0.05
    morning_cutoff_minutes: float = 150.0
    min_decision_minute: float = 30.0
    min_stop_bps: float = 40.0
    max_spread_to_stop_ratio: float = 0.10
    enable_flow_exhaustion_gate: bool = True
    max_relative_flow_extension_bps: float = 25.0
    enable_breadth_gate: bool = True
    breadth_entry_min_bps: int = 3_000
    enable_breadth_flip_exit: bool = True
    breadth_flip_exit_bps: int = 2_500
    enable_ofi_gate: bool = True
    max_concurrent_positions: int = 4
    max_same_dir_per_cluster: int = 2
    max_gross_weight: float = 1.80
    max_net_weight: float = 1.00
    max_position_weight: float = 1.00
    max_open_risk_bps: float = 400.0
    risk_budget_bps: float = 100.0
    hard_halt_drawdown_bps: float = 400.0
    post_stop_cooldown_minutes: float = 15.0
    prior_bar_participation_rate: float = 0.25
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO
    max_symbol_daily_risk_bps: float = 125.0
    max_session_risk_bps: float = 250.0
    max_symbol_trades_per_day: int = 99
    flatten_minute: int = 385
    min_effective_stop_bps: float = 15.0

    def __post_init__(self) -> None:
        if self.authority != SHADOW_ONLY_AUTHORITY:
            raise ValueError(f"Only {SHADOW_ONLY_AUTHORITY!r} authority is permitted, got {self.authority!r}")
        if self.starting_equity_usd <= 0.0:
            raise ValueError("starting_equity_usd must be positive")
        if self.approval_mode not in ("version_bound", "no_approval_control"):
            raise ValueError(f"Unsupported approval_mode: {self.approval_mode!r}")
        if self.v59_admission_mode not in ("CONVICTION", "VETO_ONLY"):
            raise ValueError(f"Unsupported v59_admission_mode: {self.v59_admission_mode!r}")
        if self.decision_clock not in ("completed_at", "observed_at"):
            raise ValueError(f"Unsupported decision_clock: {self.decision_clock!r}")
        if self.sizing_mode not in ("legacy_rr_only", "causal_rr_stop", "cold_start_unit"):
            raise ValueError(f"Unsupported sizing_mode: {self.sizing_mode!r}")
        if self.fill_mode not in ("one_shot_quote", "accum_30s_vol_capped", "bar_1m_spread"):
            raise ValueError(f"Unsupported fill_mode: {self.fill_mode!r}")
        if self.incomplete_exit_policy not in ("mark_incomplete", "raise"):
            raise ValueError(f"Unsupported incomplete_exit_policy: {self.incomplete_exit_policy!r}")
        if not (0.50 <= self.legacy_confirmation_floor <= 1.0):
            raise ValueError("legacy_confirmation_floor must lie in [0.50, 1.0]")
        if self.sizing_cost_slippage_bps_per_side < 0.0:
            raise ValueError("sizing_cost_slippage_bps_per_side must be non-negative")
        if self.entry_limit_slippage_bps is not None and self.entry_limit_slippage_bps < 0.0:
            raise ValueError("entry_limit_slippage_bps must be non-negative when set")
        if self.entry_delay_ms < 0:
            raise ValueError("entry_delay_ms must be non-negative")
        if self.extra_slippage_bps_per_side < 0.0:
            raise ValueError("extra_slippage_bps_per_side must be non-negative")
        if self.max_entry_spread_bps <= 0.0:
            raise ValueError("max_entry_spread_bps must be positive")
        if self.accumulation_buckets < 1:
            raise ValueError("accumulation_buckets must be >= 1")
        if not (0.0 < self.accumulation_vol_cap_rate <= 1.0):
            raise ValueError("accumulation_vol_cap_rate must lie in (0, 1]")
        if not (0.0 < self.prior_bar_participation_rate <= 1.0):
            raise ValueError("prior_bar_participation_rate must lie in (0, 1]")
        if self.short_collateral_ratio <= 1.0:
            raise ValueError("short_collateral_ratio must be > 1.0")
        if self.max_concurrent_positions < 1:
            raise ValueError("max_concurrent_positions must be >= 1")
        if self.max_symbol_daily_risk_bps <= 0.0 or self.max_session_risk_bps <= 0.0:
            raise ValueError("concentration risk caps must be positive")
        if self.hard_halt_drawdown_bps <= 0.0:
            raise ValueError("hard_halt_drawdown_bps must be positive")
        if self.min_stop_bps < 15.0:
            raise ValueError("min_stop_bps must be >= 15.0")
        if self.max_spread_to_stop_ratio <= 0.0:
            raise ValueError("max_spread_to_stop_ratio must be positive")
        if self.warmup_sessions < 1:
            raise ValueError("warmup_sessions must be >= 1")


LEGACY_BASELINE_CONFIG = ShadowChallengerConfig(
    name="LEGACY_BASELINE",
    sizing_mode="legacy_rr_only",
    spread_deducted_labels=False,
    spread_aware_cost_r=False,
    min_decision_minute=0.0,
    min_stop_bps=15.0,
    max_spread_to_stop_ratio=99.0,
    max_symbol_daily_risk_bps=9_999.0,
    max_session_risk_bps=9_999.0,
)
SHADOW_CHALLENGER_CONFIG = ShadowChallengerConfig(name="SHADOW_CHALLENGER")
NO_APPROVAL_CONTROL_CONFIG = replace(
    SHADOW_CHALLENGER_CONFIG, name="NO_APPROVAL_CONTROL", approval_mode="no_approval_control"
)
NO_JEV_FAST_CONFIG = replace(
    SHADOW_CHALLENGER_CONFIG,
    name="NO_JEV_FAST",
    approval_mode="no_approval_control",
    decision_clock="observed_at",
)
COLD_START_CONTROL_CONFIG = replace(SHADOW_CHALLENGER_CONFIG, name="COLD_START_CONTROL", sizing_mode="cold_start_unit")


# ---------------------------------------------------------------------------
# 2. Version-bound approvals & strict v59 request binding (zero fabrication)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ProposalReceiptMeta:
    """Receipt metadata carried for fail-closed version-bound approval checks."""

    jev_status: str
    has_legacy_answers: bool
    observed_at_ms: int | None
    completed_at_ms: int | None


@dataclass(frozen=True)
class V59RecordedPayload:
    """Recorded v59 request/response pair bound to a proposal (never fabricated)."""

    request: Mapping[str, Any]
    raw_response: Mapping[str, Any]
    tag: str


@dataclass(frozen=True)
class ApprovalVerdict:
    admitted: bool
    protocol_family: Literal["LEGACY", "V59", "NO_APPROVAL_CONTROL", "UNSUPPORTED"]
    model_version: str
    rejection_reason: str | None
    v59_tier: ConvictionTier | None = None
    v59_composite_quality_micros: int | None = None
    legacy_setup_noul: float | None = None
    legacy_stop_noul: float | None = None
    legacy_joint_sum: float | None = None


def has_opposing_score_peaks(probabilities: Mapping[str, float]) -> bool:
    """Exact integer-micros parity with ``hasOpposingScorePeaks`` in ``v59-xenon-filter.ts``."""
    a = _to_micros(float(probabilities.get("0", 0.0)))
    b = _to_micros(float(probabilities.get("1", 0.0)))
    middle = _to_micros(float(probabilities.get("2", 0.0)))
    c = _to_micros(float(probabilities.get("3", 0.0)))
    d = _to_micros(float(probabilities.get("4", 0.0)))
    limit = V59_POLICY["bimodalLowerTailP0P1RejectAtLeastMicros"]
    return a + b >= limit and c + d >= limit and middle < max(a, b) and middle < max(c, d)


def _v59_reject(
    symbol: str,
    tag: str,
    side: Literal["LONG", "SHORT"],
    reason: str,
) -> V59CandidateDecision:
    return V59CandidateDecision(
        symbol=symbol,
        tag=tag,
        side=side,
        admitted=False,
        rejection_reason=reason,
        tier=None,
        catalyst_band=None,
        excursion_band=None,
        red_flag_band=None,
        max_red_flag_micros=SCALE,
        max_score_lower_tail_micros=SCALE,
        composite_quality_micros=0,
    )


def _verify_v59_request_binding(
    request: Any,
    *,
    symbol: str,
    tag: str,
    side: Literal["LONG", "SHORT"],
) -> str | None:
    if not isinstance(request, Mapping):
        return "FAIL_CLOSED_API_ERROR"
    state = request.get("state")
    if not isinstance(state, Mapping):
        return "FAIL_CLOSED_API_ERROR"
    cand = state.get("candidate")
    if not isinstance(cand, Mapping):
        return "FAIL_CLOSED_API_ERROR"
    if state.get("symbol") != symbol:
        return "V59_REQUEST_SYMBOL_MISMATCH"
    if cand.get("direction") != side:
        return "V59_REQUEST_DIRECTION_MISMATCH"
    try:
        sleeve_family, basket_role, session_window = map_xenon_tag_to_semantics(tag)
    except ValueError:
        return "V59_REQUEST_TAG_MISMATCH"
    if (
        cand.get("sleeveFamily") != sleeve_family
        or cand.get("basketRole") != basket_role
        or cand.get("sessionWindow") != session_window
    ):
        return "V59_REQUEST_TAG_MISMATCH"
    return None


def evaluate_v59_approval(
    request: Mapping[str, Any],
    raw_response: Any,
    *,
    symbol: str,
    tag: str,
    side: Literal["LONG", "SHORT"],
    admission_mode: V59AdmissionMode = "CONVICTION",
) -> V59CandidateDecision:
    """Fail-closed v59 approval evaluator with strict symbol/side/tag request binding."""
    if admission_mode not in ("CONVICTION", "VETO_ONLY"):
        raise ValueError(f"Unsupported v59 admission_mode: {admission_mode!r}")

    binding_err = _verify_v59_request_binding(request, symbol=symbol, tag=tag, side=side)
    if binding_err is not None:
        return _v59_reject(symbol, tag, side, binding_err)

    if admission_mode == "CONVICTION":
        return evaluate_v59_xenon_candidate(request, raw_response, symbol=symbol, tag=tag, side=side)

    try:
        resp = decode_v59_jev_response(request, raw_response)
    except V59ContractError:
        return _v59_reject(symbol, tag, side, "FAIL_CLOSED_API_ERROR")

    ans = resp["answers"]
    cat_m = _to_micros(ans[V59_QUESTION_NAMES["catalyst_confirmed"]]["noul"])
    exc_m = _to_micros(ans[V59_QUESTION_NAMES["favorable_excursion"]]["noul"])
    max_rf_m = max(_to_micros(ans[k]["noul"]) for k in RED_FLAG_NOUL_KEYS)
    chart_id_m = _to_micros(ans[V59_QUESTION_NAMES["chart_identifiable"]]["noul"])
    vwap_id_m = _to_micros(ans[V59_QUESTION_NAMES["vwap_identifiable"]]["noul"])
    regime_probs = ans[V59_QUESTION_NAMES["tape_regime"]]["probabilities"]
    vwap_probs = ans[V59_QUESTION_NAMES["vwap_posture"]]["probabilities"]
    exhaust_m = _to_micros(regime_probs["climactic_exhaustion"])

    conv_a = ans[V59_QUESTION_NAMES["directional_conviction"]]
    corr_a = ans[V59_QUESTION_NAMES["corridor_clarity"]]
    tape_a = ans[V59_QUESTION_NAMES["tape_quality"]]
    score_answers = (conv_a, corr_a, tape_a)
    max_lower_tail_m = max(
        _to_micros(a["probabilities"]["0"]) + _to_micros(a["probabilities"]["1"]) for a in score_answers
    )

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

    if max_rf_m >= V59_POLICY["redFlagVetoAtLeastMicros"]:
        reason: str | None = "RED_FLAG_VETO"
    elif chart_id_m <= V59_POLICY["chartUnreadableAtMostMicros"]:
        reason = "UNREADABLE_CHART"
    elif (
        chart_id_m >= V59_POLICY["regimeIdentifiableAtLeastMicros"]
        and exhaust_m >= V59_POLICY["regimeExhaustionRejectAtLeastMicros"]
    ):
        reason = "REGIME_EXHAUSTION"
    elif any(has_opposing_score_peaks(a["probabilities"]) for a in score_answers):
        reason = "BIMODAL_SCORE_RISK"
    else:
        reason = None

    return V59CandidateDecision(
        symbol=symbol,
        tag=tag,
        side=side,
        admitted=reason is None,
        rejection_reason=reason,
        tier=None,
        catalyst_band=cat_band,
        excursion_band=exc_band,
        red_flag_band=rf_band,
        max_red_flag_micros=max_rf_m,
        max_score_lower_tail_micros=max_lower_tail_m,
        composite_quality_micros=composite_m,
    )


def evaluate_version_bound_approval(
    proposal: JevProposalRecord,
    *,
    approval_mode: ApprovalMode = "version_bound",
    legacy_confirmation_floor: float = 0.70,
    v59_payload: V59RecordedPayload | None = None,
    v59_admission_mode: V59AdmissionMode = "CONVICTION",
    receipt_meta: ProposalReceiptMeta | None = None,
) -> ApprovalVerdict:
    """Evaluate recorded Jev approval strictly bound to ``proposal.model_version``."""
    model_ver = proposal.model_version.strip()
    if approval_mode == "no_approval_control":
        return ApprovalVerdict(
            admitted=True,
            protocol_family="NO_APPROVAL_CONTROL",
            model_version=model_ver,
            rejection_reason=None,
            legacy_setup_noul=None if math.isnan(proposal.setup_noul) else proposal.setup_noul,
            legacy_stop_noul=None if math.isnan(proposal.stop_noul) else proposal.stop_noul,
            legacy_joint_sum=None if math.isnan(proposal.joint_confirm_sum) else proposal.joint_confirm_sum,
        )

    if proposal.direction not in (1, -1):
        return ApprovalVerdict(
            admitted=False,
            protocol_family="UNSUPPORTED",
            model_version=model_ver,
            rejection_reason="INVALID_DIRECTION",
        )

    if receipt_meta is not None and receipt_meta.jev_status != "RECEIVED":
        return ApprovalVerdict(
            admitted=False,
            protocol_family="UNSUPPORTED",
            model_version=model_ver,
            rejection_reason="JEV_NOT_RECEIVED",
        )

    if model_ver in LEGACY_MODEL_VERSIONS:
        if v59_payload is not None:
            return ApprovalVerdict(
                admitted=False,
                protocol_family="LEGACY",
                model_version=model_ver,
                rejection_reason="VERSION_MISMATCH_LEGACY_WITH_V59_PAYLOAD",
            )
        missing_ans = (
            (receipt_meta is not None and not receipt_meta.has_legacy_answers)
            or math.isnan(proposal.setup_noul)
            or math.isnan(proposal.stop_noul)
        )
        if missing_ans:
            return ApprovalVerdict(
                admitted=False,
                protocol_family="LEGACY",
                model_version=model_ver,
                rejection_reason="MISSING_LEGACY_ANSWERS",
            )
        if proposal.setup_noul < legacy_confirmation_floor - 1e-12:
            reason: str | None = "SETUP_BELOW_FLOOR"
        elif not proposal.stop_above_half:
            reason = "STOP_NOT_ABOVE_HALF"
        elif proposal.joint_confirm_sum < 2.0 * legacy_confirmation_floor - 1e-12:
            reason = "JOINT_SUM_BELOW_FLOOR"
        elif proposal.stop_beyond_structure is False:
            reason = "STOP_NOT_BEYOND_STRUCTURE"
        elif proposal.stop_touched_since_structure is True:
            reason = "STOP_TOUCHED_SINCE_STRUCTURE"
        elif proposal.deterministic_target_obstruction not in (None, "ABSENT"):
            reason = "TARGET_OBSTRUCTED_DETERMINISTIC"
        else:
            reason = None
        return ApprovalVerdict(
            admitted=reason is None,
            protocol_family="LEGACY",
            model_version=model_ver,
            rejection_reason=reason,
            legacy_setup_noul=proposal.setup_noul,
            legacy_stop_noul=proposal.stop_noul,
            legacy_joint_sum=proposal.joint_confirm_sum,
        )

    if model_ver == V59_MODEL_VERSION:
        if v59_payload is None:
            return ApprovalVerdict(
                admitted=False,
                protocol_family="V59",
                model_version=model_ver,
                rejection_reason="MISSING_V59_RECORDED_PAYLOAD",
            )
        side: Literal["LONG", "SHORT"] = "LONG" if proposal.direction == 1 else "SHORT"
        dec = evaluate_v59_approval(
            v59_payload.request,
            v59_payload.raw_response,
            symbol=proposal.symbol,
            tag=v59_payload.tag,
            side=side,
            admission_mode=v59_admission_mode,
        )
        return ApprovalVerdict(
            admitted=dec.admitted,
            protocol_family="V59",
            model_version=model_ver,
            rejection_reason=dec.rejection_reason,
            v59_tier=dec.tier,
            v59_composite_quality_micros=dec.composite_quality_micros,
        )

    return ApprovalVerdict(
        admitted=False,
        protocol_family="UNSUPPORTED",
        model_version=model_ver,
        rejection_reason="UNSUPPORTED_MODEL_VERSION",
    )


def audit_receipt_versions(receipts_path: Path) -> dict[str, Any]:
    opener = gzip.open if receipts_path.suffix == ".gz" else open
    model_counts: Counter[str] = Counter()
    status_counts: Counter[str] = Counter()
    equity_models: Counter[str] = Counter()
    crypto_models: Counter[str] = Counter()
    equity_dates: set[str] = set()
    total_rows = 0

    with opener(receipts_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            total_rows += 1
            model = (row.get("jev_model") or "").strip() or "<EMPTY>"
            symbol = (row.get("symbol") or "").strip()
            status = (row.get("jev_status") or "").strip() or "<EMPTY>"
            model_counts[model] += 1
            if "/" in symbol:
                crypto_models[model] += 1
            else:
                equity_models[model] += 1
                status_counts[status] += 1
                ts_raw = (row.get("jev_completed_at") or row.get("observed_at") or "").strip()
                if ts_raw:
                    dt_ny = datetime.fromisoformat(ts_raw.replace("Z", "+00:00")).astimezone(NY_TZ)
                    equity_dates.add(dt_ny.date().isoformat())

    v59_count = model_counts.get(V59_MODEL_VERSION, 0)
    return {
        "totalRows": total_rows,
        "byModel": dict(sorted(model_counts.items())),
        "equityByModel": dict(sorted(equity_models.items())),
        "equityByStatus": dict(sorted(status_counts.items())),
        "cryptoByModel": dict(sorted(crypto_models.items())),
        "equityDateCount": len(equity_dates),
        "v59Count": v59_count,
        "v59Present": v59_count > 0,
    }


def load_ready_proposals(
    receipts_path: Path,
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    pre_bars: Mapping[tuple[str, str], Sequence[tuple[int, MinuteBar]]],
    prev_rth_close: Mapping[tuple[str, str], float],
    qqq_cum_vwap: Mapping[tuple[str, int], tuple[float, float]],
    *,
    decision_clock: DecisionClock = "completed_at",
    morning_cutoff_minutes: float = 150.0,
) -> tuple[
    dict[str, list[JevProposalRecord]],
    dict[tuple[str, str], tuple[int, str]],
    dict[tuple[str, str], ProposalReceiptMeta],
]:
    """Load ALL ``disposition_status == "READY"`` equity proposals (including non-RECEIVED rows).

    Derives ``session_date`` strictly in ``America/New_York`` from the chosen anchor timestamp.
    """
    if decision_clock not in ("completed_at", "observed_at"):
        raise ValueError(f"Unsupported decision_clock: {decision_clock!r}")

    by_date: dict[str, list[JevProposalRecord]] = defaultdict(list)
    eval_ts_map: dict[tuple[str, str], tuple[int, str]] = {}
    meta_map: dict[tuple[str, str], ProposalReceiptMeta] = {}
    opener = gzip.open if receipts_path.suffix == ".gz" else open

    with opener(receipts_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            symbol = (row.get("symbol") or "").strip()
            if "/" in symbol or (row.get("disposition_status") or "").strip() != "READY":
                continue
            obs_raw = (row.get("observed_at") or "").strip()
            comp_raw = (row.get("jev_completed_at") or "").strip()
            jev_status = (row.get("jev_status") or "").strip()
            obs_ms = _parse_iso_ms(obs_raw) if obs_raw else None
            comp_ms = _parse_iso_ms(comp_raw) if comp_raw else None

            if decision_clock == "observed_at":
                anchor_raw, anchor_ms = obs_raw, obs_ms
            else:
                if jev_status == "RECEIVED" and comp_ms is not None:
                    anchor_raw, anchor_ms = comp_raw, comp_ms
                else:
                    anchor_raw, anchor_ms = obs_raw, obs_ms
            if not anchor_raw or anchor_ms is None:
                continue

            anchor_ny = datetime.fromisoformat(anchor_raw.replace("Z", "+00:00")).astimezone(NY_TZ)
            session_date = anchor_ny.date().isoformat()
            if is_symbol_masked(symbol, session_date):
                continue

            dec_min = (anchor_ms - _session_open_utc_ms(session_date)) / 60_000.0
            if not (1.0 <= dec_min < 384.0):
                continue
            last_completed_m = math.floor(dec_min) - 1
            entry_m = math.floor(dec_min) + 1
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
                pm_vol = pm_range_bps = pm_vs_mid_bps = 0.0

            bid = int(row["bid_micros"]) / 1e6
            ask = int(row["ask_micros"]) / 1e6
            mid = 0.5 * (bid + ask)
            spread_bps = (ask - bid) / mid * BPS_SCALE if mid > 0.0 else 0.0
            answers = json.loads(row["jev_answers_json"]) if row.get("jev_answers_json") else {}
            proposals = json.loads(row["proposals_json"]) if row.get("proposals_json") else []
            model_version = (row.get("jev_model") or "").strip()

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
                s_noul = _extract_answer_noul(answers, setup, "confirmed")
                st_noul = _extract_answer_noul(answers, setup, "stop_invalidates")
                has_ans = s_noul is not None and st_noul is not None
                obs_noul = _extract_answer_noul(answers, setup, "target_obstructed")
                comp_rank = _extract_composite_rank(answers, setup, s_noul, st_noul) if has_ans else None
                modeled_rr = _extract_modeled_rr(prop, direction)

                if pm_high is not None and pm_low is not None:
                    if direction == 1:
                        pm_break: int | None = 1 if last_close > pm_high else (-1 if last_close < pm_low else 0)
                    else:
                        pm_break = 1 if last_close < pm_low else (-1 if last_close > pm_high else 0)
                else:
                    pm_break = None

                filter_rr = modeled_rr if modeled_rr is not None else raw_rr
                passes_struct = (
                    dec_min < morning_cutoff_minutes
                    and setup not in EXCLUDED_BREAKDOWN_SETUPS
                    and target_bps >= 10.0
                    and not (0.25 <= filter_rr < 0.50)
                    and not (stop_bps >= 75.0 and filter_rr < 0.50)
                )
                pid = str(prop.get("proposalId", ""))
                setup_val = float(s_noul) if s_noul is not None else math.nan
                stop_val = float(st_noul) if st_noul is not None else math.nan
                rec = JevProposalRecord(
                    proposal_id=pid,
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
                    setup_noul=setup_val,
                    stop_noul=stop_val,
                    target_obstructed_noul=obs_noul,
                    p_min2=min(setup_val, stop_val) if has_ans else math.nan,
                    prior_bar_volume=prior_vol,
                    dir_gap_bps=direction * gap_bps,
                    qqq_align_bps=direction * qqq_vs_vwap,
                    pm_align_bps=direction * pm_vs_mid_bps,
                    pm_range_bps=pm_range_bps,
                    pm_volume=pm_vol,
                    pm_break=pm_break,
                    passes_v53_structural=passes_struct,
                    joint_confirm_sum=(setup_val + stop_val) if has_ans else math.nan,
                    stop_above_half=(stop_val > 0.50) if has_ans else False,
                    composite_rank=comp_rank,
                    modeled_rr=modeled_rr,
                )
                by_date[session_date].append(rec)
                if pid:
                    eval_ts_map[(session_date, pid)] = (anchor_ms, anchor_raw)
                    meta_map[(session_date, pid)] = ProposalReceiptMeta(
                        jev_status=jev_status,
                        has_legacy_answers=has_ans,
                        observed_at_ms=obs_ms,
                        completed_at_ms=comp_ms,
                    )

    for d in by_date:
        by_date[d].sort(key=lambda p: (p.decision_minute, p.symbol, p.proposal_id))
    return dict(by_date), eval_ts_map, meta_map


# ---------------------------------------------------------------------------
# 3. Causal non-Jev sizing (cost_r decoupled from evaluation slippage)
# ---------------------------------------------------------------------------


def extract_independent_features(proposal: JevProposalRecord, sizing_mode: SizingMode) -> tuple[float, ...]:
    log_rr = math.log(max(0.1, min(5.0, proposal.raw_rr)))
    if sizing_mode == "legacy_rr_only":
        return (log_rr,)
    if sizing_mode == "causal_rr_stop":
        return (log_rr, math.log(max(15.0, min(250.0, proposal.stop_bps))))
    raise ValueError(f"sizing_mode={sizing_mode!r} does not define parametric features")


@dataclass(frozen=True)
class SizingDecision:
    probability: float | None
    effective_rr: float
    cost_bps_used: float
    cost_r: float
    ev_r: float | None
    multiplier: float


@dataclass(frozen=True)
class CausalSizingModel:
    sizing_mode: SizingMode
    means: tuple[float, ...]
    stds: tuple[float, ...]
    weights: tuple[float, ...]
    intercept: float
    target_extension_multiplier: float = 1.5
    rr_cap: float = 2.0
    ev_scale: float = 3.0
    max_multiplier: float = 1.5
    min_stop_bps: float = 15.0
    spread_deducted_labels: bool = True
    train_sessions: int = 0
    train_examples: int = 0
    max_train_date: str = ""

    def canonical_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def predict_probability(self, proposal: JevProposalRecord) -> float:
        raw = extract_independent_features(proposal, self.sizing_mode)
        z = self.intercept
        for x_val, mu, sigma, w in zip(raw, self.means, self.stds, self.weights, strict=True):
            z += ((x_val - mu) / (sigma if sigma > 1e-12 else 1.0)) * w
        if z >= 0.0:
            return 1.0 / (1.0 + math.exp(-min(z, 60.0)))
        ez = math.exp(max(z, -60.0))
        return ez / (1.0 + ez)

    def score_multiplier(
        self,
        proposal: JevProposalRecord,
        *,
        pre_spread_bps: float,
        sizing_cost_slippage_bps_per_side: float = 2.0,
        spread_aware_cost_r: bool = True,
    ) -> SizingDecision:
        prob = self.predict_probability(proposal)
        eff_rr = min(self.rr_cap, proposal.raw_rr * self.target_extension_multiplier)
        round_trip_slip = 2.0 * sizing_cost_slippage_bps_per_side
        cost_bps = (max(0.0, min(50.0, pre_spread_bps)) + round_trip_slip) if spread_aware_cost_r else round_trip_slip
        cost_r = cost_bps / max(self.min_stop_bps, proposal.stop_bps)
        ev_r = prob * eff_rr - (1.0 - prob) - cost_r
        mult = 0.0 if ev_r <= 0.0 else min(self.max_multiplier, ev_r * self.ev_scale)
        return SizingDecision(prob, eff_rr, cost_bps, cost_r, ev_r, mult)


def fit_causal_sizing_models(
    all_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    ordered_dates: Sequence[str],
    *,
    sizing_mode: SizingMode = "causal_rr_stop",
    warmup_sessions: int = 5,
    c_reg: float = 0.05,
    spread_deducted_labels: bool = True,
    label_slippage_bps: float = 2.0,
    target_extension_multiplier: float = 1.5,
    morning_cutoff_minutes: float = 150.0,
    rr_cap: float = 2.0,
    ev_scale: float = 3.0,
    max_multiplier: float = 1.5,
) -> dict[str, CausalSizingModel]:
    if sizing_mode == "cold_start_unit":
        return {}
    dates = sorted(_validate_unique_dates(ordered_dates))
    if warmup_sessions < 1:
        raise ValueError("warmup_sessions must be >= 1")

    labeled_by_date: dict[str, list[tuple[tuple[float, ...], int]]] = {}
    for session_date in dates:
        items: list[tuple[tuple[float, ...], int]] = []
        for p in all_proposals_by_date.get(session_date, ()):
            if p.decision_minute >= morning_cutoff_minutes:
                continue
            out, skip = simulate_proposal_outcome(
                p,
                rth_bars.get((p.symbol, session_date)),
                slippage_bps_per_side=label_slippage_bps,
                target_extension_multiplier=target_extension_multiplier,
                be_trigger_bps=None,
                max_holding_minutes=385,
            )
            if out is None or skip is not None:
                continue
            ref_shares = 100
            entry_notl = ref_shares * out.fill_price_usd
            exit_notl = ref_shares * out.exit_price_usd
            fees = calculate_effective_regulatory_fees(ref_shares, entry_notl, exit_notl, p.direction, session_date)
            fee_bps = (fees / entry_notl * BPS_SCALE) if entry_notl > 0.0 else 0.0
            spread_ded = min(30.0, max(0.0, p.spread_bps)) if spread_deducted_labels else 0.0
            net_bps = out.return_bps - fee_bps - spread_ded
            items.append((extract_independent_features(p, sizing_mode), 1 if net_bps > 0.0 else 0))
        labeled_by_date[session_date] = items

    models: dict[str, CausalSizingModel] = {}
    for test_idx in range(warmup_sessions, len(dates)):
        test_date = dates[test_idx]
        train_dates = dates[:test_idx]
        x_rows = [feat for td in train_dates for feat, _ in labeled_by_date[td]]
        y_rows = [y for td in train_dates for _, y in labeled_by_date[td]]
        if len(y_rows) < 20 or len(set(y_rows)) < 2:
            continue
        x_arr = np.asarray(x_rows, dtype=float)
        y_arr = np.asarray(y_rows, dtype=int)
        scaler = StandardScaler().fit(x_arr)
        clf = LogisticRegression(C=c_reg, max_iter=500).fit(scaler.transform(x_arr), y_arr)
        models[test_date] = CausalSizingModel(
            sizing_mode=sizing_mode,
            means=tuple(float(v) for v in scaler.mean_),
            stds=tuple(float(v) for v in scaler.scale_),
            weights=tuple(float(v) for v in clf.coef_[0]),
            intercept=float(clf.intercept_[0]),
            target_extension_multiplier=target_extension_multiplier,
            rr_cap=rr_cap,
            ev_scale=ev_scale,
            max_multiplier=max_multiplier,
            spread_deducted_labels=spread_deducted_labels,
            train_sessions=len(train_dates),
            train_examples=len(y_rows),
            max_train_date=train_dates[-1],
        )
    return models


def score_proposal_sizing(
    session_date: str,
    proposal: JevProposalRecord,
    *,
    models_by_date: Mapping[str, CausalSizingModel],
    cfg: ShadowChallengerConfig,
    pre_spread_bps: float,
) -> SizingDecision:
    eff_rr = min(cfg.rr_cap, proposal.raw_rr * cfg.target_extension_multiplier)
    round_trip_slip = 2.0 * cfg.sizing_cost_slippage_bps_per_side
    cost_bps = (max(0.0, min(50.0, pre_spread_bps)) + round_trip_slip) if cfg.spread_aware_cost_r else round_trip_slip
    cost_r = cost_bps / max(cfg.min_effective_stop_bps, proposal.stop_bps)

    if cfg.sizing_mode == "cold_start_unit":
        return SizingDecision(None, eff_rr, cost_bps, cost_r, None, 1.0)
    model = models_by_date.get(session_date)
    if model is None:
        return SizingDecision(None, eff_rr, cost_bps, cost_r, None, 0.0)
    return model.score_multiplier(
        proposal,
        pre_spread_bps=pre_spread_bps,
        sizing_cost_slippage_bps_per_side=cfg.sizing_cost_slippage_bps_per_side,
        spread_aware_cost_r=cfg.spread_aware_cost_r,
    )


# ---------------------------------------------------------------------------
# 4. 5-second HFT panels & strictly completed pre-decision microstructure
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class QuoteBucket5sFast:
    bid_micros: int
    ask_micros: int
    bid_size: int
    ask_size: int
    med_spread_bps: float
    cks_ofi_shares: int


@dataclass(frozen=True)
class TradeBucket5sFast:
    open_micros: int
    high_micros: int
    low_micros: int
    close_micros: int
    volume_shares: int
    uptick_shares: int
    downtick_shares: int


@dataclass(frozen=True)
class PreDecisionMicrostructure:
    pre_spread_bps: float
    pre_displayed_size: int
    anchor_price_usd: float | None
    ofi_admitted: bool
    quote_buckets_used: int


def load_hft_5s_panels_fast(
    hft_dir: Path,
    symbols: frozenset[str] | set[str],
    *,
    max_minute_from_open: int = 395,
) -> tuple[
    dict[tuple[str, str], dict[int, QuoteBucket5sFast]],
    dict[tuple[str, str], dict[int, TradeBucket5sFast]],
    list[str],
]:
    open_cache: dict[str, int] = {}

    def _open_ms(session_date: str) -> int:
        val = open_cache.get(session_date)
        if val is None:
            val = _session_open_utc_ms(session_date)
            open_cache[session_date] = val
        return val

    max_off = max_minute_from_open * 60_000
    quotes: dict[tuple[str, str], dict[int, QuoteBucket5sFast]] = defaultdict(dict)
    trades: dict[tuple[str, str], dict[int, TradeBucket5sFast]] = defaultdict(dict)
    q_dates: set[str] = set()

    with gzip.open(hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        fh.readline()
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            sym = parts[0]
            if sym not in symbols:
                continue
            d = parts[1][:10]
            ms = _fast_parse_iso_ms(parts[1])
            if -300_000 <= ms - _open_ms(d) < max_off:
                q_dates.add(d)
                quotes[(sym, d)][ms] = QuoteBucket5sFast(
                    bid_micros=round(float(parts[5]) * 1_000_000),
                    ask_micros=round(float(parts[6]) * 1_000_000),
                    bid_size=int(float(parts[7])),
                    ask_size=int(float(parts[8])),
                    med_spread_bps=float(parts[12]),
                    cks_ofi_shares=int(float(parts[14])),
                )

    with gzip.open(hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        fh.readline()
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            sym = parts[0]
            if sym not in symbols:
                continue
            d = parts[1][:10]
            ms = _fast_parse_iso_ms(parts[1])
            if -300_000 <= ms - _open_ms(d) < max_off:
                trades[(sym, d)][ms] = TradeBucket5sFast(
                    open_micros=round(float(parts[3]) * 1_000_000),
                    high_micros=round(float(parts[4]) * 1_000_000),
                    low_micros=round(float(parts[5]) * 1_000_000),
                    close_micros=round(float(parts[6]) * 1_000_000),
                    volume_shares=int(float(parts[7])),
                    uptick_shares=int(float(parts[10])),
                    downtick_shares=int(float(parts[11])),
                )

    return dict(quotes), dict(trades), sorted(q_dates)


def extract_pre_decision_microstructure(
    direction: int,
    eval_ms: int | None,
    q_map: Mapping[int, QuoteBucket5sFast],
    t_map: Mapping[int, TradeBucket5sFast],
    *,
    fallback_spread_bps: float,
    bucket_duration_ms: int = 5_000,
) -> PreDecisionMicrostructure:
    if eval_ms is None or not q_map:
        return PreDecisionMicrostructure(fallback_spread_bps, 0, None, True, 0)
    max_s = ((eval_ms - bucket_duration_ms) // bucket_duration_ms) * bucket_duration_ms
    q_win = [q_map[s] for s in (max_s - bucket_duration_ms, max_s) if s in q_map and s + bucket_duration_ms <= eval_ms]
    if not q_win:
        return PreDecisionMicrostructure(fallback_spread_bps, 0, None, True, 0)
    t_win = [t_map[s] for s in (max_s - bucket_duration_ms, max_s) if s in t_map and s + bucket_duration_ms <= eval_ms]
    last_q = q_win[-1]
    if last_q.bid_micros > 0 and last_q.ask_micros > last_q.bid_micros:
        mid = 0.5 * (last_q.bid_micros + last_q.ask_micros)
        pre_sp = (last_q.ask_micros - last_q.bid_micros) / mid * BPS_SCALE
        skew = direction * (last_q.bid_size - last_q.ask_size)
        anchor_px: float | None = (last_q.ask_micros if direction == 1 else last_q.bid_micros) / 1_000_000.0
    else:
        pre_sp = fallback_spread_bps
        skew = 0
        anchor_px = None
    disp_sz = last_q.ask_size if direction == 1 else last_q.bid_size
    ofi = direction * sum(q.cks_ofi_shares for q in q_win)
    sigs = [ofi, skew]
    if t_win:
        sigs.append(direction * sum(t.uptick_shares - t.downtick_shares for t in t_win))
    ofi_admitted = not (all(s <= 0 for s in sigs) and any(s < 0 for s in sigs))
    return PreDecisionMicrostructure(pre_sp, disp_sz, anchor_px, ofi_admitted, len(q_win))


# ---------------------------------------------------------------------------
# 5. Chronological discrete-event replay engine
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AdmissionCommitment:
    session_date: str
    decision_minute: float
    eval_ms: int
    proposal: JevProposalRecord
    planned_shares: int
    anchor_price_usd: float
    limit_price_usd: float | None
    committed_notional_usd: float
    committed_risk_usd: float
    multiplier: float
    pre_spread_bps: float
    approval_verdict: ApprovalVerdict
    sizing_decision: SizingDecision


@dataclass(frozen=True)
class ShadowTradeRecord:
    session_date: str
    decision_minute: float
    symbol: str
    direction: int
    setup: str
    model_version: str
    planned_shares: int
    filled_shares: int
    fill_price_usd: float
    exit_price_usd: float
    exit_reason: str
    is_stop: bool
    notional_usd: float
    risk_usd: float
    fees_usd: float
    net_pnl_usd: float
    multiplier: float
    pre_spread_bps: float
    effective_stop_bps: float


@dataclass(frozen=True)
class IncompleteExitRecord:
    session_date: str
    decision_minute: float
    symbol: str
    direction: int
    filled_shares: int
    avg_fill_price_usd: float
    notional_usd: float


@dataclass(frozen=True)
class ShadowReplayResult:
    config: ShadowChallengerConfig
    dates: tuple[str, ...]
    daily_pnl: dict[str, float]
    trades: tuple[ShadowTradeRecord, ...]
    commitments: tuple[AdmissionCommitment, ...]
    incomplete_exits: tuple[IncompleteExitRecord, ...]
    complete: bool
    skip_counts: dict[str, int]
    peak_gross_usd: float
    peak_bp_used_usd: float
    peak_short_collateral_usd: float
    min_free_cash_usd: float
    summary: dict[str, Any]


@dataclass
class _ActiveOrder:
    commitment: AdmissionCommitment
    ext_tgt: float
    eff_end_ms: int
    flip_ms: int | None
    first_entry_bms: int
    last_entry_bms: int
    next_event_ms: int | None
    committed_notl: float
    committed_risk: float
    reserved_risk: float
    filled_shares: int = 0
    filled_notl: float = 0.0
    filled_risk: float = 0.0
    first_fill_bms: int = -1
    working: bool = True
    done: bool = False
    pending_1m_entry: bool = False
    pending_exit: tuple[float, int, str, bool] | None = None
    last_entry_skip: str = "NO_EXECUTABLE_QUOTE_FILL"


def _compute_breadth_flip_minute(
    session_date: str,
    decision_minute: float,
    direction: int,
    end_min: int,
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    cfg: ShadowChallengerConfig,
) -> int | None:
    if not (cfg.enable_breadth_gate and cfg.enable_breadth_flip_exit):
        return None
    for bm in range(math.floor(decision_minute) + 1, end_min):
        snap = breadth_map.get((session_date, bm))
        if snap is not None and snap.sufficient:
            aligned = snap.aligned_bps(direction)
            if aligned is not None and aligned < cfg.breadth_flip_exit_bps:
                return bm + 1
    return None


def _exposure_snapshot(
    active: Sequence[_ActiveOrder],
    cash: float,
    short_collateral_ratio: float,
) -> tuple[float, float, float, float]:
    """Return ``(gross_usd, equity_funding_usd, short_collateral_usd, free_cash_usd)``."""
    cur_long = sum(a.filled_notl for a in active if not a.done and a.commitment.proposal.direction == 1)
    cur_short = sum(a.filled_notl for a in active if not a.done and a.commitment.proposal.direction == -1)
    short_collat = short_collateral_ratio * cur_short
    pending_funding = sum(
        (
            max(0.0, a.committed_notl - a.filled_notl)
            if a.commitment.proposal.direction == 1
            else (short_collateral_ratio - 1.0) * max(0.0, a.committed_notl - a.filled_notl)
        )
        for a in active
        if not a.done and a.working
    )
    free_cash = cash - short_collat - pending_funding
    eq_funding = cur_long + (short_collateral_ratio - 1.0) * cur_short
    return cur_long + cur_short, eq_funding, short_collat, free_cash


def _check_5s_exit(
    p: JevProposalRecord,
    bms: int,
    qb: QuoteBucket5sFast | None,
    tb: TradeBucket5sFast | None,
    ext_tgt: float,
    eff_end_ms: int,
    flip_ms: int | None,
    cfg: ShadowChallengerConfig,
) -> tuple[float, int, str, bool] | None:
    d_sign = p.direction
    slip = cfg.extra_slippage_bps_per_side / BPS_SCALE
    stop_hit = False
    stop_ref = p.stop_price_usd
    from_quote = False
    if tb is not None:
        lo = tb.low_micros / 1_000_000.0
        hi = tb.high_micros / 1_000_000.0
        op = tb.open_micros / 1_000_000.0
        if (d_sign == 1 and lo <= p.stop_price_usd) or (d_sign == -1 and hi >= p.stop_price_usd):
            stop_hit = True
            if (d_sign == 1 and op <= p.stop_price_usd) or (d_sign == -1 and op >= p.stop_price_usd):
                stop_ref = op
    if not stop_hit and qb is not None and qb.bid_micros > 0 and qb.ask_micros > qb.bid_micros:
        q_exit = (qb.bid_micros if d_sign == 1 else qb.ask_micros) / 1_000_000.0
        if (d_sign == 1 and q_exit <= p.stop_price_usd) or (d_sign == -1 and q_exit >= p.stop_price_usd):
            stop_hit = True
            stop_ref = q_exit
            from_quote = True
    if stop_hit:
        half_sp = (
            (0.5 * min(50.0, max(0.0, qb.med_spread_bps)) / BPS_SCALE)
            if (cfg.charge_exit_quote_spread and qb is not None and not from_quote)
            else 0.0
        )
        return stop_ref * (1.0 - d_sign * (slip + half_sp)), bms + 5_000, "STOP", True

    if bms >= eff_end_ms:
        reason = "FLIP" if (flip_ms is not None and eff_end_ms == flip_ms) else "TIME"
        if qb is not None and qb.bid_micros > 0 and qb.ask_micros > qb.bid_micros and qb.med_spread_bps <= 50.0:
            q_exit = (qb.bid_micros if d_sign == 1 else qb.ask_micros) / 1_000_000.0
            return q_exit * (1.0 - d_sign * slip), bms + 5_000, reason, False
        if tb is not None:
            return (tb.open_micros / 1_000_000.0) * (1.0 - d_sign * slip), bms + 5_000, reason, False
        return None

    if tb is not None:
        lo = tb.low_micros / 1_000_000.0
        hi = tb.high_micros / 1_000_000.0
        if (d_sign == 1 and hi >= ext_tgt) or (d_sign == -1 and lo <= ext_tgt):
            return ext_tgt * (1.0 - d_sign * slip), bms + 5_000, "TARGET", False
    return None


def _admit_batch(
    session_date: str,
    cur_ms: int,
    candidates: Sequence[JevProposalRecord],
    *,
    active: Sequence[_ActiveOrder],
    eq: float,
    cash: float,
    day_peak: float,
    halted: bool,
    sym_daily_risk: Mapping[str, float],
    session_risk_used: float,
    sym_daily_trades: Mapping[str, int],
    last_stop_complete_ms: Mapping[tuple[str, int], int],
    models_by_date: Mapping[str, CausalSizingModel],
    flow_admitted: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    eval_ts_map: Mapping[tuple[str, str], tuple[int, str]],
    receipt_meta_map: Mapping[tuple[str, str], ProposalReceiptMeta] | None,
    q_panels: Mapping[tuple[str, str], Mapping[int, QuoteBucket5sFast]],
    t_panels: Mapping[tuple[str, str], Mapping[int, TradeBucket5sFast]],
    v59_payloads: Mapping[tuple[str, str], V59RecordedPayload] | None,
    open_ms: int,
    cfg: ShadowChallengerConfig,
) -> tuple[list[AdmissionCommitment], Counter[str]]:
    skips: Counter[str] = Counter()
    if halted:
        skips["DAY_HALTED"] += len(candidates)
        return [], skips
    live_active = [a for a in active if not a.done]
    slots_avail = cfg.max_concurrent_positions - len(live_active)
    if slots_avail <= 0:
        skips["MAX_CONCURRENT_POSITIONS"] += len(candidates)
        return [], skips

    cur_min = (cur_ms - open_ms) / 60_000.0
    scored: list[
        tuple[tuple[float, str, str], ApprovalVerdict, SizingDecision, PreDecisionMicrostructure, JevProposalRecord]
    ] = []

    for p in candidates:
        if not passes_v54_structural(p, morning_cutoff_minutes=cfg.morning_cutoff_minutes):
            skips["STRUCTURAL_FILTER"] += 1
            continue
        if p.decision_minute < cfg.min_decision_minute:
            skips["OPENING_WINDOW_FILTER"] += 1
            continue
        if p.stop_bps < cfg.min_stop_bps:
            skips["MIN_STOP_FILTER"] += 1
            continue
        if sym_daily_trades.get(p.symbol, 0) >= cfg.max_symbol_trades_per_day:
            skips["SYMBOL_DAILY_TRADE_CAP"] += 1
            continue
        if any(a.commitment.proposal.symbol == p.symbol for a in live_active):
            skips["SYMBOL_ALREADY_HELD"] += 1
            continue
        if sum(
            1
            for a in live_active
            if a.commitment.proposal.cluster == p.cluster and a.commitment.proposal.direction == p.direction
        ) >= (cfg.max_same_dir_per_cluster):
            skips["CLUSTER_DIR_CAP"] += 1
            continue
        last_stop = last_stop_complete_ms.get((p.symbol, p.direction))
        if last_stop is not None and (cur_ms - last_stop) < cfg.post_stop_cooldown_minutes * 60_000.0:
            skips["POST_STOP_COOLDOWN"] += 1
            continue

        v59_rec = v59_payloads.get((session_date, p.proposal_id)) if v59_payloads is not None else None
        rmeta = receipt_meta_map.get((session_date, p.proposal_id)) if receipt_meta_map is not None else None
        verdict = evaluate_version_bound_approval(
            p,
            approval_mode=cfg.approval_mode,
            legacy_confirmation_floor=cfg.legacy_confirmation_floor,
            v59_payload=v59_rec,
            v59_admission_mode=cfg.v59_admission_mode,
            receipt_meta=rmeta,
        )
        if not verdict.admitted:
            skips[f"APPROVAL_{verdict.rejection_reason or 'REJECTED'}"] += 1
            continue

        if cfg.enable_flow_exhaustion_gate and not flow_admitted.get((session_date, p.proposal_id), False):
            skips["FLOW_EXHAUSTION_VETO"] += 1
            continue

        if cfg.enable_breadth_gate:
            snap = breadth_map.get((session_date, math.floor(cur_min) - 1))
            if snap is None or not snap.sufficient:
                skips["BREADTH_UNAVAILABLE"] += 1
                continue
            aligned = snap.aligned_bps(p.direction)
            if aligned is None or aligned < cfg.breadth_entry_min_bps:
                skips["BREADTH_VETO"] += 1
                continue

        ts_info = eval_ts_map.get((session_date, p.proposal_id))
        eval_ms = ts_info[0] if ts_info is not None else None
        if cfg.fill_mode != "bar_1m_spread" and eval_ms is None:
            skips["MISSING_EVAL_TIMESTAMP"] += 1
            continue

        micro = extract_pre_decision_microstructure(
            p.direction,
            eval_ms,
            q_panels.get((p.symbol, session_date), {}),
            t_panels.get((p.symbol, session_date), {}),
            fallback_spread_bps=p.spread_bps,
        )
        if cfg.enable_ofi_gate and not micro.ofi_admitted:
            skips["OFI_UNANIMOUS_ADVERSE"] += 1
            continue
        if micro.pre_spread_bps / max(1.0, p.stop_bps) > cfg.max_spread_to_stop_ratio:
            skips["SPREAD_TO_STOP_RATIO"] += 1
            continue

        sizing = score_proposal_sizing(
            session_date, p, models_by_date=models_by_date, cfg=cfg, pre_spread_bps=micro.pre_spread_bps
        )
        if not math.isfinite(sizing.multiplier) or sizing.multiplier <= 0.0:
            skips["SIZING_VETO"] += 1
            continue

        rank_score = sizing.multiplier * min(cfg.rr_cap, p.raw_rr)
        scored.append(((-rank_score, p.symbol, p.proposal_id), verdict, sizing, micro, p))

    scored.sort(key=lambda item: item[0])

    committed: list[AdmissionCommitment] = []
    used_syms = {a.commitment.proposal.symbol for a in live_active}
    held_gross = sum(a.committed_notl for a in live_active)
    open_net = sum(a.commitment.proposal.direction * a.filled_notl for a in live_active)
    pending_same_dir: dict[int, float] = {
        1: sum(
            max(0.0, a.committed_notl - a.filled_notl)
            for a in live_active
            if a.working and a.commitment.proposal.direction == 1
        ),
        -1: sum(
            max(0.0, a.committed_notl - a.filled_notl)
            for a in live_active
            if a.working and a.commitment.proposal.direction == -1
        ),
    }
    held_risk = sum(a.reserved_risk for a in live_active)
    short_collat = sum(
        cfg.short_collateral_ratio * a.filled_notl for a in live_active if a.commitment.proposal.direction == -1
    )
    pending_funding = sum(
        (
            max(0.0, a.committed_notl - a.filled_notl)
            if a.commitment.proposal.direction == 1
            else (cfg.short_collateral_ratio - 1.0) * max(0.0, a.committed_notl - a.filled_notl)
        )
        for a in live_active
        if a.working
    )
    pending_sym_risk: Counter[str] = Counter()
    pending_session_risk = 0.0

    for _, verdict, sizing, micro, p in scored:
        if len(committed) >= slots_avail:
            skips["MAX_CONCURRENT_POSITIONS"] += 1
            continue
        if p.symbol in used_syms:
            skips["SYMBOL_ALREADY_HELD"] += 1
            continue
        c_cnt = sum(
            1
            for a in live_active
            if a.commitment.proposal.cluster == p.cluster and a.commitment.proposal.direction == p.direction
        ) + sum(1 for c in committed if c.proposal.cluster == p.cluster and c.proposal.direction == p.direction)
        if c_cnt >= cfg.max_same_dir_per_cluster:
            skips["CLUSTER_DIR_CAP"] += 1
            continue

        avail_cash = cash - short_collat - pending_funding
        funding_notl = (
            0.0
            if avail_cash <= 0.0
            else (avail_cash / (cfg.short_collateral_ratio - 1.0) if p.direction == -1 else avail_cash)
        )
        rem_gross = max(0.0, eq * cfg.max_gross_weight - held_gross)
        rem_net = (
            max(0.0, eq * cfg.max_net_weight - open_net - pending_same_dir[1])
            if p.direction == 1
            else max(0.0, eq * cfg.max_net_weight + open_net - pending_same_dir[-1])
        )
        rem_open_risk = max(0.0, eq * (cfg.max_open_risk_bps / BPS_SCALE) - held_risk)
        rem_sym_risk = max(
            0.0,
            eq * (cfg.max_symbol_daily_risk_bps / BPS_SCALE)
            - sym_daily_risk.get(p.symbol, 0.0)
            - pending_sym_risk[p.symbol],
        )
        rem_session_risk = max(
            0.0, eq * (cfg.max_session_risk_bps / BPS_SCALE) - session_risk_used - pending_session_risk
        )
        dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
        throttle = max(0.0, 1.0 - dd_bps / cfg.hard_halt_drawdown_bps)
        risk_budget = min(
            eq * (cfg.risk_budget_bps / BPS_SCALE) * throttle * sizing.multiplier,
            rem_open_risk,
            rem_sym_risk,
            rem_session_risk,
        )
        notional_cap = min(eq * cfg.max_position_weight, rem_gross, rem_net, funding_notl)
        if risk_budget <= 0.0 or notional_cap <= 0.0:
            skips["NO_HEADROOM"] += 1
            continue

        anchor_px = micro.anchor_price_usd if micro.anchor_price_usd is not None else p.entry_proxy_usd
        if anchor_px <= 0.0:
            skips["INVALID_STOP_GEOMETRY"] += 1
            continue
        limit_px = (
            anchor_px * (1.0 + p.direction * cfg.entry_limit_slippage_bps / BPS_SCALE)
            if cfg.entry_limit_slippage_bps is not None
            else None
        )
        size_px = max(anchor_px, limit_px) if (limit_px is not None and p.direction == 1) else anchor_px
        stop_dist = (
            max(abs(anchor_px - p.stop_price_usd), abs(limit_px - p.stop_price_usd))
            if limit_px is not None
            else abs(anchor_px - p.stop_price_usd)
        )
        if stop_dist <= 0.0 or size_px <= 0.0:
            skips["INVALID_STOP_GEOMETRY"] += 1
            continue

        planned_shares = min(
            _floor_div_shares(risk_budget, stop_dist),
            _floor_div_shares(notional_cap, size_px),
            int(p.prior_bar_volume * cfg.prior_bar_participation_rate),
        )
        if planned_shares < 1:
            skips["PLANNED_SHARES_ZERO"] += 1
            continue

        comm_notl = planned_shares * size_px
        comm_risk = planned_shares * stop_dist
        held_gross += comm_notl
        held_risk += comm_risk
        pending_same_dir[p.direction] += comm_notl
        pending_funding += comm_notl if p.direction == 1 else (cfg.short_collateral_ratio - 1.0) * comm_notl
        pending_sym_risk[p.symbol] += comm_risk
        pending_session_risk += comm_risk
        used_syms.add(p.symbol)
        committed.append(
            AdmissionCommitment(
                session_date=session_date,
                decision_minute=p.decision_minute,
                eval_ms=cur_ms,
                proposal=p,
                planned_shares=planned_shares,
                anchor_price_usd=anchor_px,
                limit_price_usd=limit_px,
                committed_notional_usd=comm_notl,
                committed_risk_usd=comm_risk,
                multiplier=sizing.multiplier,
                pre_spread_bps=micro.pre_spread_bps,
                approval_verdict=verdict,
                sizing_decision=sizing,
            )
        )

    return committed, skips


def _replay_single_session(
    session_date: str,
    proposals: Sequence[JevProposalRecord],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    models_by_date: Mapping[str, CausalSizingModel],
    cfg: ShadowChallengerConfig,
    *,
    flow_admitted: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    eval_ts_map: Mapping[tuple[str, str], tuple[int, str]],
    q_panels: Mapping[tuple[str, str], Mapping[int, QuoteBucket5sFast]],
    t_panels: Mapping[tuple[str, str], Mapping[int, TradeBucket5sFast]],
    receipt_meta_map: Mapping[tuple[str, str], ProposalReceiptMeta] | None,
    sorted_keys: Mapping[tuple[str, str], Sequence[int]],
    close_min: int,
    v59_payloads: Mapping[tuple[str, str], V59RecordedPayload] | None,
) -> tuple[
    float,
    list[ShadowTradeRecord],
    list[AdmissionCommitment],
    list[IncompleteExitRecord],
    Counter[str],
    float,
    float,
    float,
    float,
]:
    eq = cfg.starting_equity_usd
    cash = cfg.starting_equity_usd
    day_peak = cfg.starting_equity_usd
    halted = False
    day_pnl = 0.0
    active: list[_ActiveOrder] = []
    sym_daily_risk: Counter[str] = Counter()
    sym_daily_trades: Counter[str] = Counter()
    session_risk_used = 0.0
    last_stop_complete_ms: dict[tuple[str, int], int] = {}
    end_min = min(cfg.flatten_minute, close_min - 5)
    open_ms = _session_open_utc_ms(session_date)
    end_ms = open_ms + end_min * 60_000
    slip = cfg.extra_slippage_bps_per_side / BPS_SCALE

    trades: list[ShadowTradeRecord] = []
    commitments: list[AdmissionCommitment] = []
    incomplete_exits: list[IncompleteExitRecord] = []
    skip_totals: Counter[str] = Counter()
    peak_gross = 0.0
    peak_bp = 0.0
    peak_short_collat = 0.0
    min_free_cash = cfg.starting_equity_usd

    def _record_exposure() -> None:
        nonlocal peak_gross, peak_bp, peak_short_collat, min_free_cash
        g, eqf, sc, fc = _exposure_snapshot(active, cash, cfg.short_collateral_ratio)
        peak_gross = max(peak_gross, g)
        peak_bp = max(peak_bp, eqf)
        peak_short_collat = max(peak_short_collat, sc)
        min_free_cash = min(min_free_cash, fc)

    def _settle_order(ao: _ActiveOrder, ex_px: float, ex_ms: int, ex_reason: str, is_stop: bool) -> None:
        nonlocal eq, cash, day_peak, halted, day_pnl, session_risk_used
        p = ao.commitment.proposal
        sh = ao.filled_shares
        avg_fill = ao.filled_notl / sh
        ex_notl = sh * ex_px
        fees = calculate_effective_regulatory_fees(sh, ao.filled_notl, ex_notl, p.direction, session_date)
        net_pnl = p.direction * (ex_px - avg_fill) * sh - fees
        eff_stop_bps = p.direction * (avg_fill - p.stop_price_usd) / avg_fill * BPS_SCALE
        sym_daily_risk[p.symbol] += ao.filled_risk - ao.reserved_risk
        session_risk_used += ao.filled_risk - ao.reserved_risk
        ao.reserved_risk = ao.filled_risk
        ao.working = False
        ao.done = True
        cash += (ao.filled_notl + net_pnl) if p.direction == 1 else (-ao.filled_notl + net_pnl)
        eq += net_pnl
        day_pnl += net_pnl
        if eq > day_peak:
            day_peak = eq
        if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= cfg.hard_halt_drawdown_bps:
            halted = True
        if is_stop:
            last_stop_complete_ms[(p.symbol, p.direction)] = ex_ms
        trades.append(
            ShadowTradeRecord(
                session_date=session_date,
                decision_minute=ao.commitment.decision_minute,
                symbol=p.symbol,
                direction=p.direction,
                setup=p.setup,
                model_version=p.model_version,
                planned_shares=ao.commitment.planned_shares,
                filled_shares=sh,
                fill_price_usd=avg_fill,
                exit_price_usd=ex_px,
                exit_reason=ex_reason,
                is_stop=is_stop,
                notional_usd=ao.filled_notl,
                risk_usd=ao.filled_risk,
                fees_usd=fees,
                net_pnl_usd=net_pnl,
                multiplier=ao.commitment.multiplier,
                pre_spread_bps=ao.commitment.pre_spread_bps,
                effective_stop_bps=eff_stop_bps,
            )
        )
        _record_exposure()

    def _release_unfilled(ao: _ActiveOrder, skip_reason: str) -> None:
        nonlocal session_risk_used
        p = ao.commitment.proposal
        sym_daily_risk[p.symbol] -= ao.reserved_risk
        session_risk_used -= ao.reserved_risk
        ao.reserved_risk = 0.0
        ao.working = False
        ao.done = True
        skip_totals[skip_reason] += 1

    def _live_notl_cap(ao: _ActiveOrder) -> float:
        d_sign = ao.commitment.proposal.direction
        other_short_collat = sum(
            cfg.short_collateral_ratio * x.filled_notl
            for x in active
            if not x.done and x is not ao and x.commitment.proposal.direction == -1
        )
        other_pend_fund = sum(
            (
                max(0.0, x.committed_notl - x.filled_notl)
                if x.commitment.proposal.direction == 1
                else (cfg.short_collateral_ratio - 1.0) * max(0.0, x.committed_notl - x.filled_notl)
            )
            for x in active
            if not x.done and x is not ao and x.working
        )
        own_short_collat = cfg.short_collateral_ratio * ao.filled_notl if d_sign == -1 else 0.0
        free_cash = max(0.0, cash - other_short_collat - own_short_collat - other_pend_fund)
        return free_cash if d_sign == 1 else free_cash / (cfg.short_collateral_ratio - 1.0)

    def _advance_to(target_ms: int) -> None:
        nonlocal cash, session_risk_used
        while True:
            next_ms: int | None = None
            for ao in active:
                if (
                    not ao.done
                    and ao.next_event_ms is not None
                    and ao.next_event_ms <= target_ms
                    and (next_ms is None or ao.next_event_ms < next_ms)
                ):
                    next_ms = ao.next_event_ms
            if next_ms is None:
                break

            if cfg.fill_mode == "bar_1m_spread":
                due = [a for a in active if not a.done and a.next_event_ms == next_ms]
                for ao in due:
                    if ao.pending_exit is not None:
                        ex_px, ex_ms, ex_reason, is_stop = ao.pending_exit
                        ao.pending_exit = None
                        ao.next_event_ms = None
                        _settle_order(ao, ex_px, ex_ms, ex_reason, is_stop)
                        continue
                    if not ao.pending_1m_entry:
                        ao.next_event_ms = None
                        continue
                    ao.pending_1m_entry = False
                    p = ao.commitment.proposal
                    if halted:
                        _release_unfilled(ao, "HALTED_BEFORE_EXEC")
                        continue
                    bars = rth_bars.get((p.symbol, session_date), {})
                    eb = bars.get(p.entry_minute)
                    if eb is None or eb.volume <= 0.0:
                        _release_unfilled(ao, "MISSING_ENTRY_BAR")
                        continue
                    half_sp_bps = 0.5 * min(50.0, max(0.0, p.spread_bps))
                    raw_open = eb.open
                    if ao.commitment.limit_price_usd is not None:
                        lim = ao.commitment.limit_price_usd
                        if (p.direction == 1 and raw_open > lim + 1e-9) or (
                            p.direction == -1 and raw_open < lim - 1e-9
                        ):
                            _release_unfilled(ao, "MISSED_LIMIT")
                            continue
                    tot_slip = cfg.extra_slippage_bps_per_side + half_sp_bps
                    flip_min = _compute_breadth_flip_minute(
                        session_date, p.decision_minute, p.direction, end_min, breadth_map, cfg
                    )
                    eff_flat = min(end_min, flip_min) if flip_min is not None else end_min
                    out, skip_r = simulate_proposal_outcome(
                        p,
                        bars,
                        slippage_bps_per_side=tot_slip,
                        target_extension_multiplier=cfg.target_extension_multiplier,
                        be_trigger_bps=None,
                        max_holding_minutes=385,
                        flatten_minute=eff_flat,
                        min_effective_stop_bps=cfg.min_effective_stop_bps,
                    )
                    if out is None:
                        _release_unfilled(ao, skip_r or "MISSING_ENTRY_BAR")
                        continue
                    unit_risk = abs(out.fill_price_usd - p.stop_price_usd)
                    live_notl = _live_notl_cap(ao)
                    take = min(
                        ao.commitment.planned_shares,
                        _floor_div_shares(min(ao.committed_notl, live_notl), out.fill_price_usd),
                        _floor_div_shares(ao.committed_risk, unit_risk),
                    )
                    if take < 1:
                        _release_unfilled(ao, "HEADROOM_EXCEEDED_AT_FILL")
                        continue
                    ao.filled_shares = take
                    ao.filled_notl = take * out.fill_price_usd
                    ao.filled_risk = take * unit_risk
                    ao.working = False
                    sym_daily_risk[p.symbol] += ao.filled_risk - ao.reserved_risk
                    session_risk_used += ao.filled_risk - ao.reserved_risk
                    ao.reserved_risk = ao.filled_risk
                    ao.committed_notl = ao.filled_notl
                    sym_daily_trades[p.symbol] += 1
                    cash += -ao.filled_notl if p.direction == 1 else ao.filled_notl
                    _record_exposure()
                    if skip_r == "INCOMPLETE_EXIT":
                        ao.next_event_ms = None
                        continue
                    ex_reason = "FLIP" if (flip_min is not None and out.exit_minute == flip_min) else out.exit_reason
                    ex_ms = open_ms + (out.exit_minute + 1) * 60_000
                    ao.pending_exit = (out.exit_price_usd, ex_ms, ex_reason, out.is_stop)
                    ao.next_event_ms = ex_ms
                active[:] = [a for a in active if not a.done]
                continue

            bms = next_ms - 5_000
            due = [a for a in active if not a.done and a.next_event_ms == next_ms]
            for ao in due:
                p = ao.commitment.proposal
                d_sign = p.direction
                qm = q_panels.get((p.symbol, session_date), {})
                tm = t_panels.get((p.symbol, session_date), {})
                qb = qm.get(bms)
                tb = tm.get(bms)

                if ao.filled_shares > 0 and bms > ao.first_fill_bms:
                    ex = _check_5s_exit(p, bms, qb, tb, ao.ext_tgt, ao.eff_end_ms, ao.flip_ms, cfg)
                    if ex is not None:
                        _settle_order(ao, ex[0], ex[1], ex[2], ex[3])
                        continue

                if ao.working and bms <= ao.last_entry_bms:
                    stop_breached = False
                    if tb is not None and (
                        (d_sign == 1 and tb.low_micros / 1_000_000.0 <= p.stop_price_usd)
                        or (d_sign == -1 and tb.high_micros / 1_000_000.0 >= p.stop_price_usd)
                    ):
                        stop_breached = True
                    if qb is not None and qb.bid_micros > 0 and qb.ask_micros > qb.bid_micros:
                        q_exit = (qb.bid_micros if d_sign == 1 else qb.ask_micros) / 1_000_000.0
                        if (d_sign == 1 and q_exit <= p.stop_price_usd) or (
                            d_sign == -1 and q_exit >= p.stop_price_usd
                        ):
                            stop_breached = True
                    if stop_breached:
                        ao.working = False
                        ao.last_entry_skip = "STOP_BREACHED_BEFORE_FILL"
                    elif qb is not None and qb.bid_micros > 0 and qb.ask_micros > qb.bid_micros:
                        mid = 0.5 * (qb.bid_micros + qb.ask_micros)
                        sp_bps = (qb.ask_micros - qb.bid_micros) / mid * BPS_SCALE
                        disp = qb.ask_size if d_sign == 1 else qb.bid_size
                        k = (bms - ao.first_entry_bms) // 5_000
                        if cfg.fill_mode == "accum_30s_vol_capped" and k > 0:
                            vol_cap = int(tb.volume_shares * cfg.accumulation_vol_cap_rate) if tb is not None else 0
                            avail = min(disp, vol_cap)
                        else:
                            avail = disp
                        if sp_bps <= cfg.max_entry_spread_bps and avail > 0:
                            raw_px = (qb.ask_micros if d_sign == 1 else qb.bid_micros) / 1_000_000.0
                            lim = ao.commitment.limit_price_usd
                            within_limit = (
                                True if lim is None else (raw_px <= lim + 1e-9 if d_sign == 1 else raw_px >= lim - 1e-9)
                            )
                            if not within_limit:
                                ao.last_entry_skip = "MISSED_LIMIT"
                            else:
                                fill_px = raw_px * (1.0 + d_sign * slip)
                                eff_stop_bps = d_sign * (fill_px - p.stop_price_usd) / fill_px * BPS_SCALE
                                past_tgt = (d_sign == 1 and fill_px >= ao.ext_tgt) or (
                                    d_sign == -1 and fill_px <= ao.ext_tgt
                                )
                                if eff_stop_bps < cfg.min_effective_stop_bps:
                                    ao.last_entry_skip = "EFFECTIVE_STOP_FLOOR"
                                elif past_tgt:
                                    ao.last_entry_skip = "ALREADY_PAST_TARGET"
                                else:
                                    rem_notl = max(0.0, ao.committed_notl - ao.filled_notl)
                                    rem_risk = max(0.0, ao.committed_risk - ao.filled_risk)
                                    unit_risk = abs(fill_px - p.stop_price_usd)
                                    live_notl = _live_notl_cap(ao)
                                    take = min(
                                        ao.commitment.planned_shares - ao.filled_shares,
                                        avail,
                                        _floor_div_shares(min(rem_notl, live_notl), fill_px),
                                        _floor_div_shares(rem_risk, unit_risk),
                                    )
                                    if take > 0:
                                        if ao.filled_shares == 0:
                                            ao.first_fill_bms = bms
                                            sym_daily_trades[p.symbol] += 1
                                        slice_notl = take * fill_px
                                        slice_risk = take * unit_risk
                                        ao.filled_shares += take
                                        ao.filled_notl += slice_notl
                                        ao.filled_risk += slice_risk
                                        cash += -slice_notl if d_sign == 1 else slice_notl
                                        _record_exposure()
                                    else:
                                        ao.last_entry_skip = "HEADROOM_EXCEEDED_AT_FILL"
                                    if ao.filled_shares >= ao.commitment.planned_shares:
                                        ao.working = False

                    if bms >= ao.last_entry_bms:
                        ao.working = False
                    if not ao.working:
                        if ao.filled_shares == 0:
                            _release_unfilled(ao, ao.last_entry_skip)
                            continue
                        sym_daily_risk[p.symbol] += ao.filled_risk - ao.reserved_risk
                        session_risk_used += ao.filled_risk - ao.reserved_risk
                        ao.reserved_risk = ao.filled_risk
                        ao.committed_notl = ao.filled_notl

                if ao.working:
                    ao.next_event_ms = (bms + 5_000) + 5_000
                else:
                    sk = sorted_keys.get((p.symbol, session_date), ())
                    ix = bisect.bisect_right(sk, bms)
                    if ix < len(sk) and sk[ix] <= ao.eff_end_ms + 60_000:
                        ao.next_event_ms = sk[ix] + 5_000
                    else:
                        ao.next_event_ms = None
            active[:] = [a for a in active if not a.done]

    by_ms: dict[int, list[JevProposalRecord]] = defaultdict(list)
    for p in sorted(proposals, key=lambda x: (x.decision_minute, x.symbol, x.proposal_id)):
        if cfg.fill_mode == "bar_1m_spread":
            c_ms = open_ms + round(p.decision_minute * 60_000.0)
        else:
            ts_info = eval_ts_map.get((session_date, p.proposal_id))
            c_ms = ts_info[0] if ts_info is not None else open_ms + round(p.decision_minute * 60_000.0)
        by_ms[c_ms].append(p)

    for cur_ms in sorted(by_ms.keys()):
        _advance_to(cur_ms)
        committed, skips = _admit_batch(
            session_date,
            cur_ms,
            by_ms[cur_ms],
            active=active,
            eq=eq,
            cash=cash,
            day_peak=day_peak,
            halted=halted,
            sym_daily_risk=sym_daily_risk,
            session_risk_used=session_risk_used,
            sym_daily_trades=sym_daily_trades,
            last_stop_complete_ms=last_stop_complete_ms,
            models_by_date=models_by_date,
            flow_admitted=flow_admitted,
            breadth_map=breadth_map,
            eval_ts_map=eval_ts_map,
            receipt_meta_map=receipt_meta_map,
            q_panels=q_panels,
            t_panels=t_panels,
            v59_payloads=v59_payloads,
            open_ms=open_ms,
            cfg=cfg,
        )
        skip_totals.update(skips)
        commitments.extend(committed)
        for comm in committed:
            p = comm.proposal
            sym_daily_risk[p.symbol] += comm.committed_risk_usd
            session_risk_used += comm.committed_risk_usd
            ext_tgt = p.entry_proxy_usd + p.direction * abs(p.target_price_usd - p.entry_proxy_usd) * (
                cfg.target_extension_multiplier
            )
            if cfg.fill_mode == "bar_1m_spread":
                active.append(
                    _ActiveOrder(
                        commitment=comm,
                        ext_tgt=ext_tgt,
                        eff_end_ms=end_ms,
                        flip_ms=None,
                        first_entry_bms=0,
                        last_entry_bms=0,
                        next_event_ms=open_ms + p.entry_minute * 60_000,
                        committed_notl=comm.committed_notional_usd,
                        committed_risk=comm.committed_risk_usd,
                        reserved_risk=comm.committed_risk_usd,
                        pending_1m_entry=True,
                    )
                )
            else:
                eff_ms = cur_ms + cfg.entry_delay_ms
                first_b = ((eff_ms // 5_000) + 1) * 5_000
                n_buckets = 1 if cfg.fill_mode == "one_shot_quote" else cfg.accumulation_buckets
                flip_min = _compute_breadth_flip_minute(
                    session_date, p.decision_minute, p.direction, end_min, breadth_map, cfg
                )
                flip_ms = (open_ms + flip_min * 60_000) if flip_min is not None else None
                eff_end = min(end_ms, flip_ms) if flip_ms is not None else end_ms
                active.append(
                    _ActiveOrder(
                        commitment=comm,
                        ext_tgt=ext_tgt,
                        eff_end_ms=eff_end,
                        flip_ms=flip_ms,
                        first_entry_bms=first_b,
                        last_entry_bms=first_b + (n_buckets - 1) * 5_000,
                        next_event_ms=first_b + 5_000,
                        committed_notl=comm.committed_notional_usd,
                        committed_risk=comm.committed_risk_usd,
                        reserved_risk=comm.committed_risk_usd,
                    )
                )

    _advance_to(end_ms + 120_000 if cfg.fill_mode != "bar_1m_spread" else open_ms + close_min * 60_000 + 60_000)
    for ao in active:
        if ao.done:
            continue
        p = ao.commitment.proposal
        if ao.filled_shares == 0:
            _release_unfilled(ao, ao.last_entry_skip)
            continue
        if cfg.fill_mode != "bar_1m_spread":
            bars = rth_bars.get((p.symbol, session_date), {})
            for fm in range(end_min, close_min):
                fb = bars.get(fm)
                if fb is not None and fb.volume > 0.0:
                    ex_px = fb.open * (1.0 - p.direction * slip)
                    _settle_order(ao, ex_px, open_ms + (fm + 1) * 60_000, "TIME_1M", False)
                    break
        if not ao.done:
            skip_totals["INCOMPLETE_EXIT"] += 1
            incomplete_exits.append(
                IncompleteExitRecord(
                    session_date=session_date,
                    decision_minute=ao.commitment.decision_minute,
                    symbol=p.symbol,
                    direction=p.direction,
                    filled_shares=ao.filled_shares,
                    avg_fill_price_usd=ao.filled_notl / ao.filled_shares,
                    notional_usd=ao.filled_notl,
                )
            )
    return (
        day_pnl,
        trades,
        commitments,
        incomplete_exits,
        skip_totals,
        peak_gross,
        peak_bp,
        peak_short_collat,
        min_free_cash,
    )


def replay_shadow_challenger(
    all_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    models_by_date: Mapping[str, CausalSizingModel],
    cfg: ShadowChallengerConfig,
    *,
    flow_admitted: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    eval_ts_map: Mapping[tuple[str, str], tuple[int, str]],
    q_panels: Mapping[tuple[str, str], Mapping[int, QuoteBucket5sFast]],
    t_panels: Mapping[tuple[str, str], Mapping[int, TradeBucket5sFast]],
    receipt_meta_map: Mapping[tuple[str, str], ProposalReceiptMeta] | None = None,
    sorted_bucket_ms_by_key: Mapping[tuple[str, str], Sequence[int]] | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
    v59_payloads: Mapping[tuple[str, str], V59RecordedPayload] | None = None,
) -> ShadowReplayResult:
    """Run strictly causal chronological discrete-event replay at fixed capital."""
    ordered_dates = _validate_unique_dates(dates)
    if sorted_bucket_ms_by_key is None and cfg.fill_mode != "bar_1m_spread":
        all_keys = set(q_panels.keys()) | set(t_panels.keys())
        sorted_keys: Mapping[tuple[str, str], Sequence[int]] = {
            k: sorted(set(q_panels.get(k, {}).keys()) | set(t_panels.get(k, {}).keys())) for k in all_keys
        }
    else:
        sorted_keys = sorted_bucket_ms_by_key or {}

    daily_pnl: dict[str, float] = {}
    trades: list[ShadowTradeRecord] = []
    all_commitments: list[AdmissionCommitment] = []
    incomplete_exits: list[IncompleteExitRecord] = []
    skip_totals: Counter[str] = Counter()
    peak_gross = 0.0
    peak_bp = 0.0
    peak_short_collat = 0.0
    min_free_cash = cfg.starting_equity_usd

    for session_date in ordered_dates:
        close_min = session_close_minutes_by_date.get(session_date, 390) if session_close_minutes_by_date else 390
        d_pnl, d_trades, d_comms, d_inc, d_skips, pg, pbp, psc, mfc = _replay_single_session(
            session_date,
            all_proposals_by_date.get(session_date, ()),
            rth_bars,
            models_by_date,
            cfg,
            flow_admitted=flow_admitted,
            breadth_map=breadth_map,
            eval_ts_map=eval_ts_map,
            q_panels=q_panels,
            t_panels=t_panels,
            receipt_meta_map=receipt_meta_map,
            sorted_keys=sorted_keys,
            close_min=close_min,
            v59_payloads=v59_payloads,
        )
        daily_pnl[session_date] = d_pnl
        trades.extend(d_trades)
        all_commitments.extend(d_comms)
        incomplete_exits.extend(d_inc)
        skip_totals.update(d_skips)
        peak_gross = max(peak_gross, pg)
        peak_bp = max(peak_bp, pbp)
        peak_short_collat = max(peak_short_collat, psc)
        min_free_cash = min(min_free_cash, mfc)

    complete = len(incomplete_exits) == 0
    if not complete and cfg.incomplete_exit_policy == "raise":
        raise RuntimeError(f"Incomplete exits encountered ({len(incomplete_exits)}): {incomplete_exits[:3]}")

    summary = compute_replay_summary(
        daily_pnl,
        ordered_dates,
        trades,
        cfg.starting_equity_usd,
        incomplete_exit_count=len(incomplete_exits),
        min_free_cash_usd=min_free_cash,
        peak_bp_used_usd=peak_bp,
        peak_short_collateral_usd=peak_short_collat,
    )
    return ShadowReplayResult(
        config=cfg,
        dates=ordered_dates,
        daily_pnl=daily_pnl,
        trades=tuple(trades),
        commitments=tuple(all_commitments),
        incomplete_exits=tuple(incomplete_exits),
        complete=complete,
        skip_counts=dict(skip_totals),
        peak_gross_usd=peak_gross,
        peak_bp_used_usd=peak_bp,
        peak_short_collateral_usd=peak_short_collat,
        min_free_cash_usd=min_free_cash,
        summary=summary,
    )


# ---------------------------------------------------------------------------
# 6. Summary statistics, paired bootstrap & portfolio causality verifier
# ---------------------------------------------------------------------------


def compute_replay_summary(
    daily_pnl: Mapping[str, float],
    dates: Sequence[str],
    trades: Sequence[ShadowTradeRecord],
    starting_equity_usd: float,
    *,
    incomplete_exit_count: int = 0,
    min_free_cash_usd: float | None = None,
    peak_bp_used_usd: float | None = None,
    peak_short_collateral_usd: float | None = None,
) -> dict[str, Any]:
    ordered = _validate_unique_dates(dates)
    vals = [float(daily_pnl.get(d, 0.0)) for d in ordered]
    total = float(sum(vals))
    mean_d = float(np.mean(vals)) if vals else 0.0
    std_d = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sharpe = (mean_d / (std_d + 1e-12)) * math.sqrt(252.0) if len(vals) > 1 else 0.0
    eq_curve = np.cumsum([0.0, *vals])
    max_dd = float(np.max(np.maximum.accumulate(eq_curve) - eq_curve)) if len(eq_curve) else 0.0
    calmar = (mean_d * 252.0 / max_dd) if max_dd > 1e-9 else 0.0

    nov16_23 = [float(daily_pnl.get(d, 0.0)) for d in ordered if "2026-11-16" <= d <= "2026-11-23"]
    nov24_25 = sum(float(daily_pnl.get(d, 0.0)) for d in ordered if d in ("2026-11-24", "2026-11-25"))
    dec_vals = [float(daily_pnl.get(d, 0.0)) for d in ordered if d >= "2026-12-01"]

    ranked_days = sorted(vals, reverse=True)
    top1 = ranked_days[0] if ranked_days else 0.0
    top3 = sum(ranked_days[:3])
    minus_top3 = (total - top3) / max(1, len(vals) - 3)
    pos_sum = sum(v for v in vals if v > 0.0)
    daily_hhi = (sum((v / pos_sum) ** 2 for v in vals if v > 0.0)) if pos_sum > 0.0 else 0.0

    sym_pnl: Counter[str] = Counter()
    for t in trades:
        sym_pnl[t.symbol] += t.net_pnl_usd
    top_sym, top_sym_pnl = sym_pnl.most_common(1)[0] if sym_pnl else ("NONE", 0.0)
    wins = sum(1 for t in trades if t.net_pnl_usd > 0.0)

    out: dict[str, Any] = {
        "complete": incomplete_exit_count == 0,
        "incompleteExitCount": incomplete_exit_count,
        "sessionCount": len(ordered),
        "startingEquityUsd": round(starting_equity_usd, 2),
        "totalPnlUsd": round(total, 2),
        "meanDailyUsd": round(mean_d, 2),
        "nov16To23MeanDailyUsd": round(float(np.mean(nov16_23)), 2) if nov16_23 else None,
        "nov24To25TotalUsd": round(nov24_25, 2),
        "nov24To25SharePct": round((nov24_25 / total) * 100.0, 2) if abs(total) > 1e-9 else None,
        "decMeanDailyUsd": round(float(np.mean(dec_vals)), 2) if dec_vals else None,
        "top1DayUsd": round(top1, 2),
        "top1DaySharePct": round((top1 / total) * 100.0, 2) if abs(total) > 1e-9 else None,
        "top3DaysUsd": round(top3, 2),
        "top3DaysSharePct": round((top3 / total) * 100.0, 2) if abs(total) > 1e-9 else None,
        "minusTop3DailyUsd": round(minus_top3, 2),
        "dailyPositiveHhi": round(daily_hhi, 4),
        "topSymbol": top_sym,
        "topSymbolPnlUsd": round(float(top_sym_pnl), 2),
        "topSymbolSharePct": round((float(top_sym_pnl) / total) * 100.0, 2) if abs(total) > 1e-9 else None,
        "maxDrawdownUsd": round(max_dd, 2),
        "sharpeAnnualized": round(sharpe, 2),
        "calmarAnnualized": round(calmar, 2),
        "tradeCount": len(trades),
        "winRate": round(wins / len(trades), 4) if trades else 0.0,
        "positiveDays": sum(1 for v in vals if v > 0.0),
        "activeDays": sum(1 for v in vals if abs(v) > 1e-9),
    }
    if min_free_cash_usd is not None:
        out["minFreeCashUsd"] = round(min_free_cash_usd, 2)
    if peak_bp_used_usd is not None:
        out["peakBpUsedUsd"] = round(peak_bp_used_usd, 2)
    if peak_short_collateral_usd is not None:
        out["peakShortCollateralUsd"] = round(peak_short_collateral_usd, 2)
    return out


def compute_paired_comparison(
    challenger_daily: Mapping[str, float],
    control_daily: Mapping[str, float],
    dates: Sequence[str],
    *,
    block_length: int = 3,
    n_bootstrap: int = 2_000,
    seed: int = 42,
) -> dict[str, Any]:
    ordered = _validate_unique_dates(dates)
    diffs = np.asarray([float(challenger_daily.get(d, 0.0)) - float(control_daily.get(d, 0.0)) for d in ordered])
    n = len(diffs)
    if n == 0:
        return {"nDates": 0, "meanDeltaUsd": 0.0, "pairedT": 0.0, "ci95LowUsd": 0.0, "ci95HighUsd": 0.0}
    mean_delta = float(np.mean(diffs))
    std_delta = float(np.std(diffs, ddof=1)) if n > 1 else 0.0
    paired_t = (mean_delta / (std_delta / math.sqrt(n))) if std_delta > 1e-12 else 0.0

    rng = np.random.default_rng(seed)
    blen = max(1, min(block_length, n))
    n_blocks = math.ceil(n / blen)
    boot_means = np.empty(n_bootstrap, dtype=float)
    for i in range(n_bootstrap):
        starts = rng.integers(0, n, size=n_blocks)
        idx = np.concatenate([(s + np.arange(blen)) % n for s in starts])[:n]
        boot_means[i] = float(np.mean(diffs[idx]))
    lo, hi = np.percentile(boot_means, [2.5, 97.5])
    return {
        "nDates": n,
        "meanDeltaUsd": round(mean_delta, 2),
        "pairedT": round(paired_t, 2),
        "ci95LowUsd": round(float(lo), 2),
        "ci95HighUsd": round(float(hi), 2),
    }


def _perturb_q(b: QuoteBucket5sFast) -> QuoteBucket5sFast:
    return QuoteBucket5sFast(
        bid_micros=b.bid_micros * 10,
        ask_micros=b.ask_micros * 10 + 5_000_000,
        bid_size=0,
        ask_size=0,
        med_spread_bps=999.0,
        cks_ofi_shares=-b.cks_ofi_shares - 1_000_000,
    )


def _perturb_t(b: TradeBucket5sFast) -> TradeBucket5sFast:
    return TradeBucket5sFast(
        open_micros=b.open_micros * 10,
        high_micros=b.high_micros * 10,
        low_micros=b.low_micros * 10,
        close_micros=b.close_micros * 10,
        volume_shares=0,
        uptick_shares=b.downtick_shares,
        downtick_shares=b.uptick_shares + 1_000_000,
    )


def _commitment_sig(comms: Sequence[AdmissionCommitment], cutoff_ms: int) -> list[tuple[Any, ...]]:
    return [
        (
            c.proposal.proposal_id,
            round(c.decision_minute, 9),
            c.planned_shares,
            round(c.committed_notional_usd, 6),
            round(c.committed_risk_usd, 6),
            round(c.multiplier, 12),
        )
        for c in comms
        if c.eval_ms <= cutoff_ms
    ]


def verify_portfolio_causality_perturbation(
    all_proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    models_by_date: Mapping[str, CausalSizingModel],
    cfg: ShadowChallengerConfig,
    *,
    flow_admitted: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    eval_ts_map: Mapping[tuple[str, str], tuple[int, str]],
    q_panels: Mapping[tuple[str, str], Mapping[int, QuoteBucket5sFast]],
    t_panels: Mapping[tuple[str, str], Mapping[int, TradeBucket5sFast]],
    receipt_meta_map: Mapping[tuple[str, str], ProposalReceiptMeta] | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
    v59_payloads: Mapping[tuple[str, str], V59RecordedPayload] | None = None,
    max_cutoffs: int = 40,
) -> dict[str, Any]:
    """Full-portfolio multi-cutoff causality check (perturbation + deletion of future data)."""
    ordered = _validate_unique_dates(dates)
    test_cfg = replace(cfg, incomplete_exit_policy="mark_incomplete")
    clean = replay_shadow_challenger(
        all_proposals_by_date,
        ordered,
        rth_bars,
        models_by_date,
        test_cfg,
        flow_admitted=flow_admitted,
        breadth_map=breadth_map,
        eval_ts_map=eval_ts_map,
        q_panels=q_panels,
        t_panels=t_panels,
        receipt_meta_map=receipt_meta_map,
        session_close_minutes_by_date=session_close_minutes_by_date,
        v59_payloads=v59_payloads,
    )

    cutoffs: list[tuple[str, int]] = []
    for d in ordered:
        d_comms = [c.eval_ms for c in clean.commitments if c.session_date == d]
        if d_comms:
            cutoffs.append((d, d_comms[0]))
        ts_list = sorted(
            eval_ts_map[(d, p.proposal_id)][0]
            for p in all_proposals_by_date.get(d, ())
            if (d, p.proposal_id) in eval_ts_map
        )
        for i in range(1, len(ts_list)):
            if 0 < ts_list[i] - ts_list[i - 1] <= 30_000:
                cutoffs.append((d, ts_list[i]))
                break
        if len(cutoffs) >= max_cutoffs:
            break
    cutoffs = cutoffs[:max_cutoffs]

    flipped = 0
    verified_comms = 0
    for d, cutoff_ms in cutoffs:
        o_ms = _session_open_utc_ms(d)
        clean_d = [c for c in clean.commitments if c.session_date == d]
        expected_sig = _commitment_sig(clean_d, cutoff_ms)
        verified_comms += len(expected_sig)

        d_syms = {p.symbol for p in all_proposals_by_date.get(d, ())}
        for mode in ("perturb", "delete"):
            qp_mod: dict[tuple[str, str], dict[int, QuoteBucket5sFast]] = {}
            tp_mod: dict[tuple[str, str], dict[int, TradeBucket5sFast]] = {}
            bars_mod: dict[tuple[str, str], dict[int, MinuteBar]] = {}
            for sym in d_syms:
                k = (sym, d)
                qm_base = q_panels.get(k, {})
                tm_base = t_panels.get(k, {})
                bm_base = rth_bars.get(k, {})
                if mode == "perturb":
                    qp_mod[k] = {b: (_perturb_q(v) if b + 5_000 > cutoff_ms else v) for b, v in qm_base.items()}
                    tp_mod[k] = {b: (_perturb_t(v) if b + 5_000 > cutoff_ms else v) for b, v in tm_base.items()}
                    bars_mod[k] = {m: v for m, v in bm_base.items() if o_ms + (m + 1) * 60_000 <= cutoff_ms}
                else:
                    qp_mod[k] = {b: v for b, v in qm_base.items() if b + 5_000 <= cutoff_ms}
                    tp_mod[k] = {b: v for b, v in tm_base.items() if b + 5_000 <= cutoff_ms}
                    bars_mod[k] = {m: v for m, v in bm_base.items() if o_ms + (m + 1) * 60_000 <= cutoff_ms}
            breadth_mod = {
                (sd, m): v for (sd, m), v in breadth_map.items() if sd != d or o_ms + (m + 1) * 60_000 <= cutoff_ms
            }
            res_mod = replay_shadow_challenger(
                {d: all_proposals_by_date.get(d, ())},
                [d],
                bars_mod,
                models_by_date,
                test_cfg,
                flow_admitted=flow_admitted,
                breadth_map=breadth_mod,
                eval_ts_map=eval_ts_map,
                q_panels=qp_mod,
                t_panels=tp_mod,
                receipt_meta_map=receipt_meta_map,
                session_close_minutes_by_date=session_close_minutes_by_date,
                v59_payloads=v59_payloads,
            )
            if _commitment_sig(res_mod.commitments, cutoff_ms) != expected_sig:
                flipped += 1
                break

    return {
        "cutoffsChecked": len(cutoffs),
        "commitmentsVerified": verified_comms,
        "flippedCutoffs": flipped,
        "passed": flipped == 0,
    }


# ---------------------------------------------------------------------------
# 7. Vault evaluation & CLI
# ---------------------------------------------------------------------------


def run_shadow_evaluation(
    compound_dir: Path = DEFAULT_COMPOUND_DIR,
    hft_dir: Path = DEFAULT_HFT_DIR,
) -> dict[str, Any]:
    manifests = verify_vault_manifests(compound_dir, hft_dir)
    receipts_path = compound_dir / "live-pg/jev_completed_receipts.tsv.gz"
    receipt_audit = audit_receipt_versions(receipts_path)

    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(
        compound_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    )
    comp_props, comp_eval_ts, comp_meta = load_ready_proposals(
        receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap, decision_clock="completed_at"
    )
    obs_props, obs_eval_ts, obs_meta = load_ready_proposals(
        receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap, decision_clock="observed_at"
    )
    min_d = min(min(comp_props), min(obs_props))
    max_d = max(max(comp_props), max(obs_props))
    all_dates = sorted({d for (_s, d) in rth_bars if min_d <= d <= max_d})
    close_mins = resolve_session_close_minutes(all_dates)

    keep_syms = {p.symbol for ps in obs_props.values() for p in ps} | {
        p.symbol for ps in comp_props.values() for p in ps
    }
    q_panels, t_panels, q_dates = load_hft_5s_panels_fast(hft_dir, keep_syms)
    sorted_keys = {
        k: sorted(set(q_panels.get(k, {}).keys()) | set(t_panels.get(k, {}).keys()))
        for k in set(q_panels.keys()) | set(t_panels.keys())
    }

    flow_comp = precompute_flow_exhaustion(comp_props, rth_bars, all_dates)
    flow_obs = precompute_flow_exhaustion(obs_props, rth_bars, all_dates)
    breadth_map = precompute_causal_breadth(rth_bars, all_dates)

    models_legacy = fit_causal_sizing_models(
        comp_props, rth_bars, all_dates, sizing_mode="legacy_rr_only", spread_deducted_labels=False
    )
    models_comp = fit_causal_sizing_models(
        comp_props, rth_bars, all_dates, sizing_mode="causal_rr_stop", spread_deducted_labels=True
    )
    models_obs = fit_causal_sizing_models(
        obs_props, rth_bars, all_dates, sizing_mode="causal_rr_stop", spread_deducted_labels=True
    )
    oos_dates = sorted(models_legacy.keys())

    def _run(
        cfg: ShadowChallengerConfig,
        dates: Sequence[str],
        models: Mapping[str, CausalSizingModel],
        *,
        use_obs: bool = False,
    ) -> ShadowReplayResult:
        return replay_shadow_challenger(
            obs_props if use_obs else comp_props,
            dates,
            rth_bars,
            models,
            cfg,
            flow_admitted=flow_obs if use_obs else flow_comp,
            breadth_map=breadth_map,
            eval_ts_map=obs_eval_ts if use_obs else comp_eval_ts,
            receipt_meta_map=obs_meta if use_obs else comp_meta,
            q_panels=q_panels,
            t_panels=t_panels,
            sorted_bucket_ms_by_key=sorted_keys,
            session_close_minutes_by_date=close_mins,
        )

    arms_5s: list[tuple[str, ShadowChallengerConfig, Mapping[str, CausalSizingModel], bool]] = [
        ("LEGACY_1SHOT_2BP", LEGACY_BASELINE_CONFIG, models_legacy, False),
        ("CHALLENGER_JEV_1SHOT_2BP", SHADOW_CHALLENGER_CONFIG, models_comp, False),
        (
            "CHALLENGER_JEV_30S_2BP",
            replace(SHADOW_CHALLENGER_CONFIG, fill_mode="accum_30s_vol_capped"),
            models_comp,
            False,
        ),
        ("NO_JEV_FAST_1SHOT_2BP", NO_JEV_FAST_CONFIG, models_obs, True),
        ("NO_JEV_FAST_30S_2BP", replace(NO_JEV_FAST_CONFIG, fill_mode="accum_30s_vol_capped"), models_obs, True),
        ("NO_APPROVAL_MATCHED_CLOCK_1SHOT_2BP", NO_APPROVAL_CONTROL_CONFIG, models_comp, False),
        ("COLD_START_UNIT_1SHOT_2BP", COLD_START_CONTROL_CONFIG, {}, False),
        (
            "CHALLENGER_JEV_1SHOT_3BP",
            replace(SHADOW_CHALLENGER_CONFIG, extra_slippage_bps_per_side=3.0),
            models_comp,
            False,
        ),
        (
            "CHALLENGER_JEV_1SHOT_5BP",
            replace(SHADOW_CHALLENGER_CONFIG, extra_slippage_bps_per_side=5.0),
            models_comp,
            False,
        ),
        ("CHALLENGER_JEV_1SHOT_5S_DELAY", replace(SHADOW_CHALLENGER_CONFIG, entry_delay_ms=5_000), models_comp, False),
        ("NO_JEV_FAST_1SHOT_3BP", replace(NO_JEV_FAST_CONFIG, extra_slippage_bps_per_side=3.0), models_obs, True),
        ("NO_JEV_FAST_1SHOT_5BP", replace(NO_JEV_FAST_CONFIG, extra_slippage_bps_per_side=5.0), models_obs, True),
        ("NO_JEV_FAST_1SHOT_5S_DELAY", replace(NO_JEV_FAST_CONFIG, entry_delay_ms=5_000), models_obs, True),
    ]
    results_5s: dict[str, ShadowReplayResult] = {}
    summary_5s: dict[str, Any] = {}
    for label, cfg, models, use_obs in arms_5s:
        res = _run(cfg, q_dates, models, use_obs=use_obs)
        results_5s[label] = res
        summary_5s[label] = res.summary

    arms_1m: list[tuple[str, ShadowChallengerConfig, Mapping[str, CausalSizingModel], bool]] = [
        ("LEGACY_34D_1M", replace(LEGACY_BASELINE_CONFIG, fill_mode="bar_1m_spread"), models_legacy, False),
        ("CHALLENGER_JEV_34D_1M", replace(SHADOW_CHALLENGER_CONFIG, fill_mode="bar_1m_spread"), models_comp, False),
        ("NO_JEV_FAST_34D_1M", replace(NO_JEV_FAST_CONFIG, fill_mode="bar_1m_spread"), models_obs, True),
        (
            "NO_APPROVAL_MATCHED_34D_1M",
            replace(NO_APPROVAL_CONTROL_CONFIG, fill_mode="bar_1m_spread"),
            models_comp,
            False,
        ),
        ("COLD_START_34D_1M", replace(COLD_START_CONTROL_CONFIG, fill_mode="bar_1m_spread"), {}, False),
    ]
    results_1m: dict[str, ShadowReplayResult] = {}
    summary_1m: dict[str, Any] = {}
    for label, cfg, models, use_obs in arms_1m:
        res = _run(cfg, oos_dates, models, use_obs=use_obs)
        results_1m[label] = res
        summary_1m[label] = res.summary

    paired = {
        "noJevFastVsLegacy_23d": compute_paired_comparison(
            results_5s["NO_JEV_FAST_1SHOT_2BP"].daily_pnl, results_5s["LEGACY_1SHOT_2BP"].daily_pnl, q_dates
        ),
        "challengerJevVsLegacy_23d": compute_paired_comparison(
            results_5s["CHALLENGER_JEV_1SHOT_2BP"].daily_pnl, results_5s["LEGACY_1SHOT_2BP"].daily_pnl, q_dates
        ),
        "challengerJevVsNoApprovalMatched_23d": compute_paired_comparison(
            results_5s["CHALLENGER_JEV_1SHOT_2BP"].daily_pnl,
            results_5s["NO_APPROVAL_MATCHED_CLOCK_1SHOT_2BP"].daily_pnl,
            q_dates,
        ),
        "noJevFastVsChallengerJev_23d": compute_paired_comparison(
            results_5s["NO_JEV_FAST_1SHOT_2BP"].daily_pnl, results_5s["CHALLENGER_JEV_1SHOT_2BP"].daily_pnl, q_dates
        ),
        "noJevFastVsLegacy_34d": compute_paired_comparison(
            results_1m["NO_JEV_FAST_34D_1M"].daily_pnl, results_1m["LEGACY_34D_1M"].daily_pnl, oos_dates
        ),
        "challengerJevVsLegacy_34d": compute_paired_comparison(
            results_1m["CHALLENGER_JEV_34D_1M"].daily_pnl, results_1m["LEGACY_34D_1M"].daily_pnl, oos_dates
        ),
    }

    causality_jev = verify_portfolio_causality_perturbation(
        comp_props,
        q_dates,
        rth_bars,
        models_comp,
        SHADOW_CHALLENGER_CONFIG,
        flow_admitted=flow_comp,
        breadth_map=breadth_map,
        eval_ts_map=comp_eval_ts,
        receipt_meta_map=comp_meta,
        q_panels=q_panels,
        t_panels=t_panels,
        session_close_minutes_by_date=close_mins,
    )
    causality_fast = verify_portfolio_causality_perturbation(
        obs_props,
        q_dates,
        rth_bars,
        models_obs,
        NO_JEV_FAST_CONFIG,
        flow_admitted=flow_obs,
        breadth_map=breadth_map,
        eval_ts_map=obs_eval_ts,
        receipt_meta_map=obs_meta,
        q_panels=q_panels,
        t_panels=t_panels,
        session_close_minutes_by_date=close_mins,
    )

    return {
        "schemaVersion": "bayn.jev.shadow-challenger-eval.v2",
        "authority": SHADOW_ONLY_AUTHORITY,
        "verdict": SHADOW_VERDICT,
        "capitalUsd": CURRENT_CAPITAL_USD,
        "manifests": manifests,
        "receiptAudit": receipt_audit,
        "quoteDatesCount": len(q_dates),
        "oosDatesCount": len(oos_dates),
        "causalityPerturbation": {
            "challengerJev": causality_jev,
            "noJevFast": causality_fast,
            "passed": causality_jev["passed"] and causality_fast["passed"],
        },
        "truth5sArms": summary_5s,
        "fullOos1mSpreadArms": summary_1m,
        "pairedComparisons": paired,
    }


def format_evaluation_markdown(report: Mapping[str, Any]) -> str:
    lines = [
        "# Bayn Jev Shadow Challenger Evaluation (v2 Corrected)",
        "",
        f"- **Authority:** `{report['authority']}`",
        f"- **Verdict:** `{report['verdict']}`",
        f"- **Fixed Capital:** `${report['capitalUsd']:,.2f}`",
        f"- **v59 (`jev-1.16.0`) Receipts in Vault:** `{report['receiptAudit']['v59Count']}`",
        f"- **Equity Receipt Statuses:** `{report['receiptAudit']['equityByStatus']}`",
        f"- **Portfolio Causality Perturbation:** `{report['causalityPerturbation']}`",
        "",
        "## 23 Quote Dates -- Full 5s Discrete-Event Replay (10bp Limit Collar)",
        "",
        "| Arm | Mean/d | Nov16-23/d | Nov24-25 | Share % | Dec/d | -Top3/d | DD | SR | Tr | WR | Inc | MinCash |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for name, s in report["truth5sArms"].items():
        sh = f"{s['nov24To25SharePct']:.1f}%" if s["nov24To25SharePct"] is not None else "n/a"
        mc = f"${s['minFreeCashUsd']:.0f}" if "minFreeCashUsd" in s else "n/a"
        lines.append(
            f"| {name} | ${s['meanDailyUsd']:+.2f} | ${s['nov16To23MeanDailyUsd']:+.2f} | "
            f"${s['nov24To25TotalUsd']:+.0f} | {sh} | ${s['decMeanDailyUsd']:+.2f} | "
            f"${s['minusTop3DailyUsd']:+.2f} | ${s['maxDrawdownUsd']:.0f} | {s['sharpeAnnualized']:+.2f} | "
            f"{s['tradeCount']} | {s['winRate']:.3f} | {s['incompleteExitCount']} | {mc} |"
        )
    lines.extend(
        [
            "",
            "## 34 OOS Dates -- 1m Bar + Spread + Causal Breadth-Flip Exit",
            "",
            "| Arm | Mean/d | Nov24-25 | Share % | Dec/d | -Top3/d | MaxDD | Trades | WR | TopSym | Inc |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ]
    )
    for name, s in report["fullOos1mSpreadArms"].items():
        sh = f"{s['nov24To25SharePct']:.1f}%" if s["nov24To25SharePct"] is not None else "n/a"
        ts_pct = f"{s['topSymbolSharePct']:.0f}%" if s["topSymbolSharePct"] is not None else "n/a"
        lines.append(
            f"| {name} | ${s['meanDailyUsd']:+.2f} | ${s['nov24To25TotalUsd']:+.0f} | {sh} | "
            f"${s['decMeanDailyUsd']:+.2f} | ${s['minusTop3DailyUsd']:+.2f} | ${s['maxDrawdownUsd']:.0f} | "
            f"{s['tradeCount']} | {s['winRate']:.3f} | {s['topSymbol']}({ts_pct}) | {s['incompleteExitCount']} |"
        )
    lines.extend(["", "## Paired Comparisons (Block Bootstrap 95% CI)", ""])
    for k, v in report["pairedComparisons"].items():
        lines.append(
            f"- `{k}`: delta `${v['meanDeltaUsd']:+.2f}/d`, t=`{v['pairedT']:+.2f}`, "
            f"CI95 `[${v['ci95LowUsd']:+.2f}, ${v['ci95HighUsd']:+.2f}]` (n={v['nDates']})"
        )
    lines.append("")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compound-dir", type=Path, default=DEFAULT_COMPOUND_DIR)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_DIR)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    args = parser.parse_args(argv)

    _ensure_external_output_dir(args.output_dir)
    report = run_shadow_evaluation(args.compound_dir, args.hft_dir)
    (args.output_dir / "eval_summary.json").write_text(
        json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    md = format_evaluation_markdown(report)
    (args.output_dir / "eval_summary.md").write_text(md, encoding="utf-8")
    print(md)
    if not report["causalityPerturbation"]["passed"]:
        raise RuntimeError(f"Causality perturbation check failed: {report['causalityPerturbation']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
