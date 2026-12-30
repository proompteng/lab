"""Wave 3 HFT Order Flow Imbalance (CKS OFI + Stoikov Microprice + Trade Aggression).

Evaluates two strictly causal microstructure hypotheses on the immutable ``jev-hft-pack-v1``
(3.48M 5s/1s quote & trade rows, 2026-11-11..2026-12-18) joined to ``jev-compound-v1``:

1. **Overlay on frozen ``v55`` (``S4``) Jev proposals:** A 1-DOF, zero-threshold causal veto
   over strictly completed 5-second buckets in the trailing 10-second window
   (``bucket_start + 5_000ms <= evaluated_at``) using three exact-integer directional signals:
     - ``aligned_cks_ofi = side * sum(cks_ofi_5s)``
     - ``aligned_depth_skew = side * (last_bid_sz - last_ask_sz)`` when ``ask > bid``
       (exact algebraic identity for Stoikov microprice tilt, avoiding float tie drift)
     - ``aligned_trade_imbalance = side * sum(uptick_vol - downtick_vol)``
   Rejects iff all three fail to confirm (``<= 0``) AND at least one is strictly adverse (``< 0``).

2. **Standalone HFT OFI / microprice / signed trade burst sleeve (15s-300s):** Tests
   aggressive continuation/reversal (net of displayed half-spread + 1-2bp slip + Q4 2026
   SEC/CAT/TAF fees + 10% prior-bucket volume participation cap), passive resting limit
   orders with strict trade-through and explicit adverse selection, cross-sectional bursts,
   and 1-second open/close (09:30-10:15 / 15:45-16:00 ET) ticks.

Research-only module: never submits orders, reads credentials, accesses databases,
or mutates live state or pinned protocol hashes.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import itertools
import json
import math
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    _build_ladder_configs,
    _make_model_multiplier,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    replay_compound_portfolio,
    resolve_session_close_minutes,
    simulate_compound_outcome,
    validate_session_close_minutes,
)
from bayn_research.jev.jev_metalabel_calibration import (
    CHOP_BULL_SPLIT_DATE,
    DEFAULT_EQUITY_USD,
    JevProposalRecord,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)

NY_TZ = ZoneInfo("America/New_York")

EXPECTED_COMPOUND_MANIFEST_SHA256 = "e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17"
EXPECTED_WAVE3_LEDGER_SHA256 = "ebc760a98983ed1999e91e3dfaeab457ac08b52a94659f72d6fa7b7201369780"
EXPECTED_HFT_MANIFEST_SHA256 = "28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee"

BPS_SCALE = 10_000
BPS_MICROS_SCALE = 10_000_000_000

TIGHT_7_SYMBOLS: frozenset[str] = frozenset({"IWM", "SPY", "QQQ", "NFLX", "AAPL", "INTC", "NVDA"})
LIQUID_12_SYMBOLS: frozenset[str] = frozenset(
    {"QQQ", "SPY", "IWM", "NVDA", "AAPL", "MSFT", "AMD", "INTC", "NFLX", "AMZN", "META", "TSLA"}
)

MissingDataBehavior = Literal["fail_closed", "neutral_passthrough"]

INVALID_POLICY = "INVALID_HFT_OFI_POLICY"
INVALID_CANDIDATE = "INVALID_HFT_OFI_CANDIDATE"
INVALID_QUOTE_SERIES = "INVALID_QUOTE_BUCKET_SERIES"
INVALID_TRADE_SERIES = "INVALID_TRADE_BUCKET_SERIES"
INSUFFICIENT_QUOTES = "INSUFFICIENT_QUOTE_HISTORY"
STALE_QUOTES = "STALE_QUOTE_BUCKETS"
UNANIMOUS_ADVERSE = "UNANIMOUS_ADVERSE_MICROSTRUCTURE"


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _trunc_div(num: int, den: int) -> int:
    """Exact integer division truncating toward zero (exact parity with JS BigInt `/`)."""
    if den == 0:
        raise ZeroDivisionError("division by zero")
    q = abs(num) // abs(den)
    return -q if (num < 0) ^ (den < 0) else q


def _parse_utc_ms(ts: str) -> int:
    """Parse canonical UTC ISO-8601 timestamp into integer epoch milliseconds."""
    norm = ts[:-1] + "+00:00" if ts.endswith("Z") else ts
    dt = datetime.fromisoformat(norm)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    delta = dt.astimezone(UTC) - epoch
    return delta.days * 86_400_000 + delta.seconds * 1_000 + delta.microseconds // 1_000


def _to_price_micros(raw: str) -> int:
    """Convert decimal price string to exact integer micros (1e6 scale)."""
    return int((Decimal(raw) * Decimal(1_000_000)).to_integral_value())


def _to_exact_int(raw: str) -> int:
    """Parse an exact integer share count or OFI delta."""
    val = Decimal(raw)
    if val != val.to_integral_value():
        raise ValueError(f"Expected integer share value, got {raw!r}")
    return int(val)


def _session_open_utc_ms(session_date: str) -> int:
    """Return authoritative 09:30 ET session open epoch milliseconds (DST-safe)."""
    y, m, d = (int(x) for x in session_date.split("-"))
    open_et = datetime(y, m, d, 9, 30, 0, tzinfo=NY_TZ)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    delta = open_et.astimezone(UTC) - epoch
    return delta.days * 86_400_000 + delta.seconds * 1_000 + delta.microseconds // 1_000


@dataclass(frozen=True)
class HftQuoteBucket5s:
    symbol: str
    bucket_start_ms: int
    last_bid_micros: int
    last_ask_micros: int
    last_bid_size: int
    last_ask_size: int
    med_spread_bps: float
    cks_ofi_shares: int
    bucket_start_iso: str = ""
    first_bid_micros: int = 0
    first_ask_micros: int = 0


@dataclass(frozen=True)
class HftTradeBucket5s:
    symbol: str
    bucket_start_ms: int
    open_micros: int
    high_micros: int
    low_micros: int
    close_micros: int
    volume_shares: int
    uptick_shares: int
    downtick_shares: int
    bucket_start_iso: str = ""


@dataclass(frozen=True)
class HftOfiGatePolicy:
    bucket_duration_ms: int = 5_000
    lookback_buckets: int = 2
    minimum_quote_buckets: int = 1
    maximum_quote_age_ms: int = 15_000
    missing_data_behavior: MissingDataBehavior = "fail_closed"

    def is_valid(self) -> bool:
        return (
            0 < self.bucket_duration_ms <= 60_000
            and 0 < self.lookback_buckets <= 120
            and 1 <= self.minimum_quote_buckets <= self.lookback_buckets
            and 0 <= self.maximum_quote_age_ms <= 300_000
            and self.missing_data_behavior in ("fail_closed", "neutral_passthrough")
        )


@dataclass(frozen=True)
class HftOfiGateDecision:
    symbol: str
    direction: int
    admitted: bool
    neutral_passthrough: bool
    rejection_reasons: tuple[str, ...]
    quote_window_bucket_count: int
    trade_window_bucket_count: int
    aligned_cks_ofi_shares: int | None
    aligned_depth_skew_shares: int | None
    aligned_trade_imbalance_shares: int | None
    aligned_microprice_tilt_bps_micros: int | None
    aligned_ofi_normalized_bps: int | None
    aligned_trade_aggression_bps: int | None
    confirming_signal_count: int
    adverse_signal_count: int


def _select_causal_buckets(
    buckets: Sequence[Any],
    expected_symbol: str,
    evaluated_at_ms: int,
    policy: HftOfiGatePolicy,
) -> tuple[bool, list[Any], int | None]:
    window_start_ms = evaluated_at_ms - policy.lookback_buckets * policy.bucket_duration_ms
    selected: list[Any] = []
    prev_start: int | None = None
    last_completed_end: int | None = None

    for b in buckets:
        if b.symbol != expected_symbol:
            return False, [], None
        if prev_start is not None and b.bucket_start_ms <= prev_start:
            return False, [], None
        prev_start = b.bucket_start_ms

        b_end = b.bucket_start_ms + policy.bucket_duration_ms
        if b_end <= evaluated_at_ms:
            last_completed_end = b_end
            if b_end > window_start_ms:
                selected.append(b)

    return True, selected, last_completed_end


DEFAULT_HFT_OFI_GATE_POLICY = HftOfiGatePolicy()


def evaluate_hft_ofi_gate(
    symbol: str,
    direction: int,
    evaluated_at_ms: int,
    quote_buckets: Sequence[HftQuoteBucket5s],
    trade_buckets: Sequence[HftTradeBucket5s],
    policy: HftOfiGatePolicy = DEFAULT_HFT_OFI_GATE_POLICY,
) -> HftOfiGateDecision:
    """Exact-integer causal evaluation matching ``services/bayn/src/jev/hft-ofi-gate.ts``."""
    if not policy.is_valid():
        return HftOfiGateDecision(
            symbol, direction, False, False, (INVALID_POLICY,), 0, 0, None, None, None, None, None, None, 0, 0
        )
    if not symbol or direction not in (-1, 1):
        return HftOfiGateDecision(
            symbol, direction, False, False, (INVALID_CANDIDATE,), 0, 0, None, None, None, None, None, None, 0, 0
        )

    q_ok, q_win, q_last_end = _select_causal_buckets(quote_buckets, symbol, evaluated_at_ms, policy)
    t_ok, t_win, _t_last_end = _select_causal_buckets(trade_buckets, symbol, evaluated_at_ms, policy)

    invalid_reasons: list[str] = []
    if not q_ok:
        invalid_reasons.append(INVALID_QUOTE_SERIES)
    if not t_ok:
        invalid_reasons.append(INVALID_TRADE_SERIES)
    if invalid_reasons:
        return HftOfiGateDecision(
            symbol,
            direction,
            False,
            False,
            tuple(invalid_reasons),
            len(q_win) if q_ok else 0,
            len(t_win) if t_ok else 0,
            None,
            None,
            None,
            None,
            None,
            None,
            0,
            0,
        )

    missing_reasons: list[str] = []
    if q_last_end is None:
        missing_reasons.append(INSUFFICIENT_QUOTES)
    elif evaluated_at_ms - q_last_end > policy.maximum_quote_age_ms:
        missing_reasons.append(STALE_QUOTES)
    elif len(q_win) < policy.minimum_quote_buckets:
        missing_reasons.append(INSUFFICIENT_QUOTES)

    if missing_reasons:
        passthrough = policy.missing_data_behavior == "neutral_passthrough"
        return HftOfiGateDecision(
            symbol,
            direction,
            passthrough,
            passthrough,
            tuple(missing_reasons),
            len(q_win),
            len(t_win),
            None,
            None,
            None,
            None,
            None,
            None,
            0,
            0,
        )

    for qb in q_win:
        if (
            qb.last_bid_micros <= 0
            or qb.last_ask_micros < qb.last_bid_micros
            or qb.last_bid_size < 0
            or qb.last_ask_size < 0
            or (qb.last_bid_size + qb.last_ask_size) <= 0
        ):
            return HftOfiGateDecision(
                symbol,
                direction,
                False,
                False,
                (INVALID_QUOTE_SERIES,),
                len(q_win),
                len(t_win),
                None,
                None,
                None,
                None,
                None,
                None,
                0,
                0,
            )
    for tb in t_win:
        if (
            tb.volume_shares < 0
            or tb.uptick_shares < 0
            or tb.downtick_shares < 0
            or (tb.uptick_shares + tb.downtick_shares) > tb.volume_shares
        ):
            return HftOfiGateDecision(
                symbol,
                direction,
                False,
                False,
                (INVALID_TRADE_SERIES,),
                len(q_win),
                len(t_win),
                None,
                None,
                None,
                None,
                None,
                None,
                0,
                0,
            )

    ofi_sum = sum(q.cks_ofi_shares for q in q_win)
    displayed_size_sum = sum(q.last_bid_size + q.last_ask_size for q in q_win)
    last_q = q_win[-1]
    spread = last_q.last_ask_micros - last_q.last_bid_micros
    depth_skew_raw = last_q.last_bid_size - last_q.last_ask_size
    depth_sum = last_q.last_bid_size + last_q.last_ask_size

    trade_imb_sum = sum(t.uptick_shares - t.downtick_shares for t in t_win)
    trade_vol_sum = sum(t.volume_shares for t in t_win)

    aligned_ofi = direction * ofi_sum
    # Exact algebraic identity for Stoikov microprice tilt sign (zero float tie-breaking artifacts).
    aligned_depth_skew = direction * depth_skew_raw if spread > 0 else 0
    aligned_trade_imb = direction * trade_imb_sum

    micro_tilt_bps_micros = (
        _trunc_div(
            direction * spread * depth_skew_raw * BPS_MICROS_SCALE,
            (last_q.last_bid_micros + last_q.last_ask_micros) * depth_sum,
        )
        if spread > 0 and depth_sum > 0
        else 0
    )
    ofi_norm_bps = _trunc_div(aligned_ofi * BPS_SCALE, displayed_size_sum) if displayed_size_sum > 0 else 0
    trade_agg_bps = _trunc_div(aligned_trade_imb * BPS_SCALE, trade_vol_sum) if trade_vol_sum > 0 else 0

    signals = (aligned_ofi, aligned_depth_skew, aligned_trade_imb)
    confirming = sum(1 for s in signals if s > 0)
    adverse = sum(1 for s in signals if s < 0)
    reasons = (UNANIMOUS_ADVERSE,) if (confirming == 0 and adverse > 0) else ()

    return HftOfiGateDecision(
        symbol=symbol,
        direction=direction,
        admitted=(len(reasons) == 0),
        neutral_passthrough=False,
        rejection_reasons=reasons,
        quote_window_bucket_count=len(q_win),
        trade_window_bucket_count=len(t_win),
        aligned_cks_ofi_shares=aligned_ofi,
        aligned_depth_skew_shares=aligned_depth_skew,
        aligned_trade_imbalance_shares=aligned_trade_imb,
        aligned_microprice_tilt_bps_micros=micro_tilt_bps_micros,
        aligned_ofi_normalized_bps=ofi_norm_bps,
        aligned_trade_aggression_bps=trade_agg_bps,
        confirming_signal_count=confirming,
        adverse_signal_count=adverse,
    )


def verify_vault_manifests(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests for both immutable vaults and every referenced data file."""
    c_manifest_path = bundle_dir / "MANIFEST.json"
    c_ledger_path = bundle_dir / "wave3-compounding-ledger.json"
    h_manifest_path = hft_dir / "MANIFEST.json"

    c_manifest_sha = _sha256_file(c_manifest_path)
    c_ledger_sha = _sha256_file(c_ledger_path)
    h_manifest_sha = _sha256_file(h_manifest_path)

    if c_manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if c_ledger_sha != EXPECTED_WAVE3_LEDGER_SHA256:
        raise ValueError(f"wave3 ledger mismatch: {c_ledger_sha} != {EXPECTED_WAVE3_LEDGER_SHA256}")
    if h_manifest_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_manifest_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_expected = {e["path"]: e["sha256"] for e in c_manifest.get("files", ())}
    for rel in ("live-ch/iex_1m_bars_20260824_20261218.tsv.gz", "live-pg/jev_completed_receipts.tsv.gz"):
        actual = _sha256_file(bundle_dir / rel)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {c_expected.get(rel)}")

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_expected = {e["path"]: e["sha256"] for e in h_manifest.get("files", ())}
    for rel in (
        "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
        "hft_5s_trades_20261111_20261218.tsv.gz",
        "hft_1s_quotes_open_close_20261124_20261218.tsv.gz",
        "hft_1s_trades_open_close_20261124_20261218.tsv.gz",
    ):
        actual = _sha256_file(hft_dir / rel)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {h_expected.get(rel)}")

    return {
        "compoundManifestSha256": c_manifest_sha,
        "wave3LedgerSha256": c_ledger_sha,
        "hftManifestSha256": h_manifest_sha,
    }


def load_proposal_evaluated_at_ms(receipts_path: Path) -> dict[tuple[str, str], tuple[int, str]]:
    """Map ``(session_date, proposal_id) -> (jev_completed_at_ms, jev_completed_at_iso)``."""
    out: dict[tuple[str, str], tuple[int, str]] = {}
    with gzip.open(receipts_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            if row.get("jev_status") != "RECEIVED" or row.get("disposition_status") != "READY":
                continue
            comp_iso = row.get("jev_completed_at") or ""
            raw_props = row.get("proposals_json") or ""
            if not comp_iso or not raw_props:
                continue
            comp_ms = _parse_utc_ms(comp_iso)
            session_date = comp_iso[:10]
            try:
                props = json.loads(raw_props)
            except json.JSONDecodeError:
                continue
            for p in props:
                pid = p.get("proposalId")
                if pid:
                    out[(session_date, pid)] = (comp_ms, comp_iso)
    return out


def load_hft_5s_morning_panels(
    hft_dir: Path,
    *,
    max_minute_from_open: int = 155,
) -> tuple[
    dict[tuple[str, str], dict[int, HftQuoteBucket5s]], dict[tuple[str, str], dict[int, HftTradeBucket5s]], set[str]
]:
    """Load 5s quote & trade buckets covering morning Jev decision windows."""
    open_ms_cache: dict[str, int] = {}

    def _open_ms(d: str) -> int:
        v = open_ms_cache.get(d)
        if v is None:
            v = _session_open_utc_ms(d)
            open_ms_cache[d] = v
        return v

    min_off = -300_000
    max_off = max_minute_from_open * 60_000

    quotes: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = defaultdict(dict)
    q_dates: set[str] = set()
    with gzip.open(hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            ts = row["bucket_5s_utc"]
            d = ts[:10]
            ms = _parse_utc_ms(ts)
            off = ms - _open_ms(d)
            if min_off <= off < max_off:
                sym = row["symbol"]
                q_dates.add(d)
                quotes[(sym, d)][ms] = HftQuoteBucket5s(
                    symbol=sym,
                    bucket_start_ms=ms,
                    last_bid_micros=_to_price_micros(row["last_bid"]),
                    last_ask_micros=_to_price_micros(row["last_ask"]),
                    last_bid_size=_to_exact_int(row["last_bid_sz"]),
                    last_ask_size=_to_exact_int(row["last_ask_sz"]),
                    med_spread_bps=float(row["med_spread_bps"]),
                    cks_ofi_shares=_to_exact_int(row["cks_ofi_5s"]),
                    bucket_start_iso=ts,
                    first_bid_micros=_to_price_micros(row["first_bid"]),
                    first_ask_micros=_to_price_micros(row["first_ask"]),
                )

    trades: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = defaultdict(dict)
    with gzip.open(hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            ts = row["bucket_5s_utc"]
            d = ts[:10]
            ms = _parse_utc_ms(ts)
            off = ms - _open_ms(d)
            if min_off <= off < max_off:
                sym = row["symbol"]
                trades[(sym, d)][ms] = HftTradeBucket5s(
                    symbol=sym,
                    bucket_start_ms=ms,
                    open_micros=_to_price_micros(row["open_px"]),
                    high_micros=_to_price_micros(row["high_px"]),
                    low_micros=_to_price_micros(row["low_px"]),
                    close_micros=_to_price_micros(row["close_px"]),
                    volume_shares=_to_exact_int(row["volume"]),
                    uptick_shares=_to_exact_int(row["uptick_vol"]),
                    downtick_shares=_to_exact_int(row["downtick_vol"]),
                    bucket_start_iso=ts,
                )

    return quotes, trades, q_dates


def _compute_cscv_pbo_metric(
    arm_daily_returns: Mapping[str, Sequence[float]],
    metric: Literal["mean", "sortino"],
    groups: int = 8,
) -> float | None:
    names = list(arm_daily_returns.keys())
    if len(names) < 2:
        raise ValueError("CSCV requires at least 2 arms")
    mat = np.asarray([arm_daily_returns[n] for n in names], dtype=float)
    n_arms, n_days = mat.shape
    if n_days < groups:
        return None
    blocks = np.array_split(np.arange(n_days), groups)
    overfit = 0
    total = 0

    def _score(x: np.ndarray) -> float:
        if metric == "mean":
            return float(np.mean(x))
        down = np.minimum(0.0, x)
        dd = math.sqrt(float(np.mean(down * down))) + 1e-6
        return float(np.mean(x)) / dd

    for is_idx in itertools.combinations(range(groups), groups // 2):
        oos_idx = [i for i in range(groups) if i not in is_idx]
        is_cols = np.concatenate([blocks[i] for i in is_idx])
        oos_cols = np.concatenate([blocks[i] for i in oos_idx])
        is_sc = np.array([_score(mat[a, is_cols]) for a in range(n_arms)])
        oos_sc = np.array([_score(mat[a, oos_cols]) for a in range(n_arms)])
        best = int(np.argmax(is_sc))
        if n_arms == 2:
            if oos_sc[best] < oos_sc[1 - best]:
                overfit += 1
        else:
            less = float(np.sum(oos_sc < oos_sc[best]))
            eq = float(np.sum(np.abs(oos_sc - oos_sc[best]) <= 1e-12))
            if (less + 0.5 * eq) / n_arms <= 0.5:
                overfit += 1
        total += 1
    return overfit / total if total > 0 else None


def _paired_sign_flip_p(diffs: Sequence[float], *, n_draws: int = 10_000, seed: int = 42) -> float:
    arr = np.asarray(diffs, dtype=float)
    obs = float(np.mean(arr))
    rng = np.random.default_rng(seed)
    signs = rng.choice([-1.0, 1.0], size=(n_draws, len(arr)))
    perm_means = (signs * arr[None, :]).mean(axis=1)
    return float((np.sum(perm_means >= obs) + 1) / (n_draws + 1))


def evaluate_overlay_multiplier(
    base_multiplier: float,
    direction: int,
    decision: HftOfiGateDecision | None,
    mode: str,
) -> float:
    """Apply an HFT OFI overlay decision to ``base_multiplier``, preserving fail-closed semantics.

    Only missing/stale decisions explicitly marked ``neutral_passthrough=True`` (or ``None`` when
    no timestamp record exists) bypass the gate. Invalid/malformed decisions with
    ``admitted=False`` and null signals fail closed (return ``0.0``).
    """
    if base_multiplier <= 0.0 or mode == "BASE":
        return base_multiplier
    if decision is None or decision.neutral_passthrough:
        return base_multiplier
    if decision.aligned_cks_ofi_shares is None:
        return 0.0 if not decision.admitted else base_multiplier
    ofi = decision.aligned_cks_ofi_shares
    skew = decision.aligned_depth_skew_shares or 0
    timb = decision.aligned_trade_imbalance_shares or 0
    if mode == "ALL3_ANYNEG":
        return base_multiplier if decision.admitted else 0.0
    if mode == "ALL3_STRICT_NEG":
        return 0.0 if (ofi < 0 and skew < 0 and timb < 0) else base_multiplier
    if mode == "OFI_AND_MICRO":
        return 0.0 if (ofi <= 0 and skew <= 0) else base_multiplier
    if mode == "MICRO_ONLY":
        return base_multiplier if skew >= 0 else 0.0
    if mode == "OFI_ONLY":
        return base_multiplier if ofi >= 0 else 0.0
    if mode == "TAGG_ONLY":
        return base_multiplier if timb >= 0 else 0.0
    if mode == "VETO_2OF3":
        return base_multiplier if decision.confirming_signal_count >= 2 else 0.0
    if mode == "LONG_ALL3":
        return base_multiplier if (direction == -1 or decision.admitted) else 0.0
    if mode == "SIZE_MOD_0.5":
        ofi_f = (decision.aligned_ofi_normalized_bps or 0) / BPS_SCALE
        tagg_f = (decision.aligned_trade_aggression_bps or 0) / BPS_SCALE
        skew_f = 1.0 if skew > 0 else (-1.0 if skew < 0 else 0.0)
        return min(1.5, max(0.0, base_multiplier * (1.0 + 0.5 * (ofi_f + skew_f + tagg_f) / 3.0)))
    return base_multiplier


def _next_post_decision_bucket_ms(eval_ms: int, bucket_ms: int = 5_000) -> int:
    """Return the first bucket start strictly after ``eval_ms`` (zero in-progress leakage)."""
    return ((eval_ms // bucket_ms) + 1) * bucket_ms


def _welch_t(a: Sequence[float], b: Sequence[float]) -> float:
    if len(a) < 3 or len(b) < 3:
        return 0.0
    aa = np.asarray(a, dtype=float)
    bb = np.asarray(b, dtype=float)
    denom = math.sqrt(float(np.var(aa, ddof=1)) / len(aa) + float(np.var(bb, ddof=1)) / len(bb) + 1e-12)
    return float((np.mean(aa) - np.mean(bb)) / denom)


def _extract_window_lists(
    sym: str,
    session_date: str,
    eval_ms: int,
    q_map: Mapping[int, HftQuoteBucket5s],
    t_map: Mapping[int, HftTradeBucket5s],
    lookback_buckets: int = 2,
    bucket_ms: int = 5_000,
    extra_lag_ms: int = 0,
) -> tuple[list[HftQuoteBucket5s], list[HftTradeBucket5s]]:
    eff_ms = eval_ms - extra_lag_ms
    max_s = ((eff_ms - bucket_ms) // bucket_ms) * bucket_ms
    min_s = max_s - (lookback_buckets - 1) * bucket_ms
    q_list = [q_map[s] for s in range(min_s, max_s + 1, bucket_ms) if s in q_map]
    t_list = [t_map[s] for s in range(min_s, max_s + 1, bucket_ms) if s in t_map]
    return q_list, t_list


def run_v55_s4_overlay_study(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_EQUITY_USD,
    warmup_sessions: int = 5,
    confirmation_floor: float = 0.70,
    parity_export_path: Path | None = None,
) -> dict[str, Any]:
    """Run Hypothesis 1: causal 10s unanimous-adverse OFI/microprice/trade-agg overlay on v55 S4."""
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(
        bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    )
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    eval_ts_map = load_proposal_evaluated_at_ms(receipts_path)

    min_d, max_d = min(all_proposals), max(all_proposals)
    all_dates = sorted({d for (_s, d) in rth_bars if min_d <= d <= max_d})
    v54_proposals = filter_v54_proposals(all_proposals, all_dates, confirmation_floor=confirmation_floor)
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
    oos_dates = cal_only_fit.oos_dates
    mfn = _make_model_multiplier(cal_only_fit.models_by_date)
    flow_adm = precompute_flow_exhaustion(v54_proposals, rth_bars, oos_dates)
    breadth_map = precompute_causal_breadth(rth_bars, oos_dates)
    close_mins = resolve_session_close_minutes(oos_dates)

    q_panels, t_panels, q_dates = load_hft_5s_morning_panels(hft_dir)
    overlap_q_dates = [d for d in oos_dates if d in q_dates]

    policy_neutral = HftOfiGatePolicy(
        bucket_duration_ms=5_000,
        lookback_buckets=2,
        minimum_quote_buckets=1,
        maximum_quote_age_ms=15_000,
        missing_data_behavior="neutral_passthrough",
    )

    def _eval_prop(d: str, p: JevProposalRecord, lookback: int = 2, extra_lag_ms: int = 0) -> HftOfiGateDecision | None:
        ts_info = eval_ts_map.get((d, p.proposal_id))
        if ts_info is None:
            return None
        eval_ms, _ = ts_info
        q_map = q_panels.get((p.symbol, d), {})
        t_map = t_panels.get((p.symbol, d), {})
        ql, tl = _extract_window_lists(
            p.symbol, d, eval_ms, q_map, t_map, lookback_buckets=lookback, extra_lag_ms=extra_lag_ms
        )
        pol = replace(policy_neutral, lookback_buckets=lookback)
        return evaluate_hft_ofi_gate(p.symbol, p.direction, eval_ms - extra_lag_ms, ql, tl, pol)

    # Cache exact decisions for all v54 proposals across windows.
    dec_cache: dict[tuple[str, str, int, int], HftOfiGateDecision | None] = {}
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            for lb in (1, 2, 3, 6, 12):
                dec_cache[(d, p.proposal_id, lb, 0)] = _eval_prop(d, p, lookback=lb, extra_lag_ms=0)
            for lag_ms in (5_000, 10_000):
                dec_cache[(d, p.proposal_id, 2, lag_ms)] = _eval_prop(d, p, lookback=2, extra_lag_ms=lag_ms)

    # Optional parity export for exact Python <-> TypeScript comparison on all v54 proposals on quote dates.
    parity_count = 0
    if parity_export_path is not None:
        export_records: list[dict[str, Any]] = []
        for d in overlap_q_dates:
            for p in v54_proposals.get(d, ()):
                ts_info = eval_ts_map.get((d, p.proposal_id))
                if ts_info is None:
                    continue
                eval_ms, eval_iso = ts_info
                q_map = q_panels.get((p.symbol, d), {})
                t_map = t_panels.get((p.symbol, d), {})
                # Include one extra future bucket (if present) so TS also proves strict causality!
                ql_all = sorted(
                    (b for s, b in q_map.items() if eval_ms - 25_000 <= s <= eval_ms + 5_000),
                    key=lambda b: b.bucket_start_ms,
                )
                tl_all = sorted(
                    (b for s, b in t_map.items() if eval_ms - 25_000 <= s <= eval_ms + 5_000),
                    key=lambda b: b.bucket_start_ms,
                )
                py_dec = evaluate_hft_ofi_gate(p.symbol, p.direction, eval_ms, ql_all, tl_all, policy_neutral)
                export_records.append(
                    {
                        "sessionDate": d,
                        "proposalId": p.proposal_id,
                        "input": {
                            "symbol": p.symbol,
                            "side": "LONG" if p.direction == 1 else "SHORT",
                            "evaluatedAt": eval_iso,
                            "quoteBuckets": [
                                {
                                    "symbol": b.symbol,
                                    "bucketStartAt": b.bucket_start_iso,
                                    "lastBidPriceMicros": str(b.last_bid_micros),
                                    "lastAskPriceMicros": str(b.last_ask_micros),
                                    "lastBidSizeAtoms": str(b.last_bid_size),
                                    "lastAskSizeAtoms": str(b.last_ask_size),
                                    "cksOfiAtoms": str(b.cks_ofi_shares),
                                }
                                for b in ql_all
                            ],
                            "tradeBuckets": [
                                {
                                    "symbol": b.symbol,
                                    "bucketStartAt": b.bucket_start_iso,
                                    "volumeAtoms": str(b.volume_shares),
                                    "uptickVolumeAtoms": str(b.uptick_shares),
                                    "downtickVolumeAtoms": str(b.downtick_shares),
                                }
                                for b in tl_all
                            ],
                        },
                        "expected": {
                            "admitted": py_dec.admitted,
                            "neutralPassthrough": py_dec.neutral_passthrough,
                            "rejectionReasons": list(py_dec.rejection_reasons),
                            "quoteWindowBucketCount": py_dec.quote_window_bucket_count,
                            "tradeWindowBucketCount": py_dec.trade_window_bucket_count,
                            "alignedCksOfiAtoms": None
                            if py_dec.aligned_cks_ofi_shares is None
                            else str(py_dec.aligned_cks_ofi_shares),
                            "alignedDepthSkewAtoms": None
                            if py_dec.aligned_depth_skew_shares is None
                            else str(py_dec.aligned_depth_skew_shares),
                            "alignedTradeImbalanceAtoms": None
                            if py_dec.aligned_trade_imbalance_shares is None
                            else str(py_dec.aligned_trade_imbalance_shares),
                            "alignedMicropriceTiltBpsMicros": None
                            if py_dec.aligned_microprice_tilt_bps_micros is None
                            else str(py_dec.aligned_microprice_tilt_bps_micros),
                            "alignedOfiNormalizedBps": None
                            if py_dec.aligned_ofi_normalized_bps is None
                            else str(py_dec.aligned_ofi_normalized_bps),
                            "alignedTradeAggressionBps": None
                            if py_dec.aligned_trade_aggression_bps is None
                            else str(py_dec.aligned_trade_aggression_bps),
                            "confirmingSignalCount": py_dec.confirming_signal_count,
                            "adverseSignalCount": py_dec.adverse_signal_count,
                        },
                    }
                )
        parity_export_path.write_text(json.dumps(export_records), encoding="utf-8")
        parity_count = len(export_records)

    def _make_overlay_mfn(mode: str, lookback: int = 2, lag_ms: int = 0) -> Callable[[str, JevProposalRecord], float]:
        def _wrapped(d: str, p: JevProposalRecord) -> float:
            bm = mfn(d, p)
            dec = dec_cache.get((d, p.proposal_id, lookback, lag_ms))
            return evaluate_overlay_multiplier(bm, p.direction, dec, mode)

        return _wrapped

    def _run_window_eval(dates: Sequence[str], groups_2arm: int) -> dict[str, Any]:
        cf2 = _build_ladder_configs(
            equity_usd=equity_usd, slippage_bps=2.0, best_exit_mode="unchoked_session", best_exit_max_hold=385
        )["S4"][0]
        ladder_specs = [
            ("BASE", 2, 0),
            ("ALL3_ANYNEG", 1, 0),
            ("ALL3_ANYNEG", 2, 0),
            ("ALL3_ANYNEG", 3, 0),
            ("ALL3_ANYNEG", 6, 0),
            ("ALL3_ANYNEG", 12, 0),
            ("ALL3_STRICT_NEG", 2, 0),
            ("OFI_AND_MICRO", 2, 0),
            ("MICRO_ONLY", 2, 0),
            ("OFI_ONLY", 2, 0),
            ("TAGG_ONLY", 2, 0),
            ("VETO_2OF3", 2, 0),
            ("LONG_ALL3", 2, 0),
            ("SIZE_MOD_0.5", 2, 0),
        ]
        ladder_res: dict[str, Any] = {}
        ladder_summary: dict[str, Any] = {}
        for mode, lb, lag in ladder_specs:
            key = f"{mode}_{lb * 5}s"
            r = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                _make_overlay_mfn(mode, lb, lag),
                cf2,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
            ).replay
            ladder_res[key] = r
            ladder_summary[key] = {
                "dailyUsd": round(r.mean_daily_pnl_usd, 2),
                "sharpe": round(r.sharpe, 2),
                "maxDrawdownUsd": round(r.max_drawdown_usd, 2),
                "winRate": round(r.win_rate, 4),
                "trades": len(r.trades),
            }

        base_r = ladder_res["BASE_10s"]
        cand_r = ladder_res["ALL3_ANYNEG_10s"]

        # Cost stress 2/3/5 bps
        cost_stress: dict[str, Any] = {}
        for bp in (2.0, 3.0, 5.0):
            cf_bp = replace(cf2, slippage_bps_per_side=bp)
            rb_bp = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                _make_overlay_mfn("BASE"),
                cf_bp,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
            ).replay
            rc_bp = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                _make_overlay_mfn("ALL3_ANYNEG"),
                cf_bp,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
            ).replay
            cost_stress[f"{int(bp)}bp"] = {
                "baseDailyUsd": round(rb_bp.mean_daily_pnl_usd, 2),
                "baseSharpe": round(rb_bp.sharpe, 2),
                "baseMaxDrawdownUsd": round(rb_bp.max_drawdown_usd, 2),
                "candDailyUsd": round(rc_bp.mean_daily_pnl_usd, 2),
                "candSharpe": round(rc_bp.sharpe, 2),
                "candMaxDrawdownUsd": round(rc_bp.max_drawdown_usd, 2),
                "deltaDailyUsd": round(rc_bp.mean_daily_pnl_usd - rb_bp.mean_daily_pnl_usd, 2),
            }

        # 3x Reg-T @ 2bp
        sr3 = 3.0 / 1.80
        cf_3x = replace(
            cf2,
            max_gross_weight=3.0,
            max_net_weight=round(min(2.0, 1.0 * sr3), 3),
            max_position_weight=round(min(1.5, 1.0 * sr3), 3),
            risk_budget_bps=round(100.0 * sr3, 2),
            max_open_risk_bps=round(400.0 * sr3, 2),
            hard_halt_drawdown_bps=round(400.0 * sr3, 2),
            buying_power_multiplier=4.0,
        )
        rb_3x = replay_compound_portfolio(
            v54_proposals,
            dates,
            rth_bars,
            _make_overlay_mfn("BASE"),
            cf_3x,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            session_close_minutes_by_date=close_mins,
        )
        rc_3x = replay_compound_portfolio(
            v54_proposals,
            dates,
            rth_bars,
            _make_overlay_mfn("ALL3_ANYNEG"),
            cf_3x,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            session_close_minutes_by_date=close_mins,
        )

        # Lag sensitivity (0/5/10s)
        lag_sens: dict[str, Any] = {}
        for lag_ms in (0, 5_000, 10_000):
            rl = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                _make_overlay_mfn("ALL3_ANYNEG", 2, lag_ms),
                cf2,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
            ).replay
            lag_sens[f"{lag_ms // 1000}s"] = {
                "dailyUsd": round(rl.mean_daily_pnl_usd, 2),
                "deltaUsd": round(rl.mean_daily_pnl_usd - base_r.mean_daily_pnl_usd, 2),
                "sharpe": round(rl.sharpe, 2),
                "maxDrawdownUsd": round(rl.max_drawdown_usd, 2),
            }

        # Anti-overfit statistics
        b_list = [base_r.daily_pnl[d] for d in dates]
        c_list = [cand_r.daily_pnl[d] for d in dates]
        diffs = [c - b for c, b in zip(c_list, b_list, strict=True)]
        pbo_2_sh = compute_cscv_pbo({"BASE": b_list, "ALL3_10s": c_list}, groups=groups_2arm)["pbo"]
        pbo_2_mean = _compute_cscv_pbo_metric({"BASE": b_list, "ALL3_10s": c_list}, "mean", groups=groups_2arm)
        pbo_2_sort = _compute_cscv_pbo_metric({"BASE": b_list, "ALL3_10s": c_list}, "sortino", groups=groups_2arm)
        pbo_full_sh = compute_cscv_pbo({k: [ladder_res[k].daily_pnl[d] for d in dates] for k in ladder_res}, groups=8)[
            "pbo"
        ]
        boot = run_block_bootstrap(c_list, b_list, n_draws=10_000, seed=42)
        perm_p_c = _paired_sign_flip_p(c_list, n_draws=10_000, seed=42)
        perm_p_d = _paired_sign_flip_p(diffs, n_draws=10_000, seed=42)

        ex1_c = (sum(c_list) - max(c_list)) / (len(c_list) - 1) if len(c_list) > 1 else 0.0
        ex1_d = (sum(diffs) - max(diffs)) / (len(diffs) - 1) if len(diffs) > 1 else 0.0

        # Regime & standalone side splits
        chop_b = float(np.mean([base_r.daily_pnl[d] for d in dates if d < CHOP_BULL_SPLIT_DATE]))
        chop_c = float(np.mean([cand_r.daily_pnl[d] for d in dates if d < CHOP_BULL_SPLIT_DATE]))
        bull_b = float(np.mean([base_r.daily_pnl[d] for d in dates if d >= CHOP_BULL_SPLIT_DATE]))
        bull_c = float(np.mean([cand_r.daily_pnl[d] for d in dates if d >= CHOP_BULL_SPLIT_DATE]))

        rb_long = replay_compound_portfolio(
            v54_proposals,
            dates,
            rth_bars,
            _make_overlay_mfn("BASE"),
            cf2,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            session_close_minutes_by_date=close_mins,
            only_direction=1,
        ).replay
        rc_long = replay_compound_portfolio(
            v54_proposals,
            dates,
            rth_bars,
            _make_overlay_mfn("ALL3_ANYNEG"),
            cf2,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            session_close_minutes_by_date=close_mins,
            only_direction=1,
        ).replay
        rb_short = replay_compound_portfolio(
            v54_proposals,
            dates,
            rth_bars,
            _make_overlay_mfn("BASE"),
            cf2,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            session_close_minutes_by_date=close_mins,
            only_direction=-1,
        ).replay
        rc_short = replay_compound_portfolio(
            v54_proposals,
            dates,
            rth_bars,
            _make_overlay_mfn("ALL3_ANYNEG"),
            cf2,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            session_close_minutes_by_date=close_mins,
            only_direction=-1,
        ).replay

        # 17-symbol LOSO
        loso_c: list[tuple[float, str]] = []
        loso_d: list[tuple[float, str]] = []
        for sym in sorted(V54_CANDIDATE_SYMBOLS):
            rb_s = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                _make_overlay_mfn("BASE"),
                cf2,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
                exclude_symbol=sym,
            ).replay
            rc_s = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                _make_overlay_mfn("ALL3_ANYNEG"),
                cf2,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
                exclude_symbol=sym,
            ).replay
            loso_c.append((rc_s.mean_daily_pnl_usd, sym))
            loso_d.append((rc_s.mean_daily_pnl_usd - rb_s.mean_daily_pnl_usd, sym))
        min_c, min_c_sym = min(loso_c)
        min_d_val, min_d_sym = min(loso_d)

        return {
            "sessions": len(dates),
            "startDate": dates[0],
            "endDate": dates[-1],
            "baseline": ladder_summary["BASE_10s"],
            "candidate": ladder_summary["ALL3_ANYNEG_10s"],
            "deltaDailyUsd": round(cand_r.mean_daily_pnl_usd - base_r.mean_daily_pnl_usd, 2),
            "costStress": cost_stress,
            "regT3x": {
                "baseDailyUsd": round(rb_3x.replay.mean_daily_pnl_usd, 2),
                "baseSharpe": round(rb_3x.replay.sharpe, 2),
                "baseMaxDrawdownUsd": round(rb_3x.replay.max_drawdown_usd, 2),
                "candDailyUsd": round(rc_3x.replay.mean_daily_pnl_usd, 2),
                "candSharpe": round(rc_3x.replay.sharpe, 2),
                "candMaxDrawdownUsd": round(rc_3x.replay.max_drawdown_usd, 2),
                "candPeakBpPct": round(rc_3x.peak_bp_utilization_pct, 2),
            },
            "lagSensitivity": lag_sens,
            "cscvPbo": {
                "twoArmSharpe": round(pbo_2_sh, 4) if pbo_2_sh is not None else None,
                "twoArmMean": round(pbo_2_mean, 4) if pbo_2_mean is not None else None,
                "twoArmSortino": round(pbo_2_sort, 4) if pbo_2_sort is not None else None,
                "full14ArmSharpe": round(pbo_full_sh, 4) if pbo_full_sh is not None else None,
            },
            "bootstrap": boot,
            "permPCand": round(perm_p_c, 4),
            "permPDelta": round(perm_p_d, 4),
            "exBestDayCandUsd": round(ex1_c, 2),
            "exBestDayDeltaUsd": round(ex1_d, 2),
            "regimeSplits": {
                "chopBaseDailyUsd": round(chop_b, 2),
                "chopCandDailyUsd": round(chop_c, 2),
                "bullBaseDailyUsd": round(bull_b, 2),
                "bullCandDailyUsd": round(bull_c, 2),
            },
            "sideSplits": {
                "longBaseDailyUsd": round(rb_long.mean_daily_pnl_usd, 2),
                "longCandDailyUsd": round(rc_long.mean_daily_pnl_usd, 2),
                "shortBaseDailyUsd": round(rb_short.mean_daily_pnl_usd, 2),
                "shortCandDailyUsd": round(rc_short.mean_daily_pnl_usd, 2),
            },
            "loso": {
                "minCandDailyUsd": round(min_c, 2),
                "minCandDroppedSymbol": min_c_sym,
                "minDeltaDailyUsd": round(min_d_val, 2),
                "minDeltaDroppedSymbol": min_d_sym,
                "allPositiveDeltas": all(x > 0.0 for x, _ in loso_d),
                "count": len(loso_d),
            },
            "ladder": ladder_summary,
        }

    # Direct un-displaced v54 proposal separation test (eliminates portfolio slot-displacement noise)
    cf_direct = _build_ladder_configs(
        equity_usd=equity_usd, slippage_bps=2.0, best_exit_mode="unchoked_session", best_exit_max_hold=385
    )["S4"][0]
    direct_all_keep: list[float] = []
    direct_all_veto: list[float] = []
    direct_lt5_keep: list[float] = []
    direct_lt5_veto: list[float] = []
    direct_ge5_keep: list[float] = []
    direct_ge5_veto: list[float] = []
    direct_imm_lt5_keep: list[float] = []
    direct_imm_lt5_veto: list[float] = []
    direct_imm_ge5_keep: list[float] = []
    direct_imm_ge5_veto: list[float] = []
    resolved_close_mins = validate_session_close_minutes(overlap_q_dates, close_mins)
    for d in overlap_q_dates:
        for p in v54_proposals.get(d, ()):
            if p.session_date != d:
                raise ValueError(f"Proposal {p.proposal_id!r} has session_date={p.session_date!r} inside bucket {d!r}")
            out, skip = simulate_compound_outcome(
                p,
                rth_bars.get((p.symbol, d)),
                cf_direct,
                breadth_by_date_minute=breadth_map,
                session_close_minute=resolved_close_mins[d],
            )
            if out is None or skip is not None:
                continue
            dec = dec_cache.get((d, p.proposal_id, 2, 0))
            ts_info = eval_ts_map.get((d, p.proposal_id))
            if dec is None or dec.neutral_passthrough or ts_info is None:
                continue
            eval_ms, _ = ts_info
            in_first_5s = (eval_ms % 60_000) < 5_000
            if dec.admitted:
                direct_all_keep.append(out.return_bps)
                (direct_lt5_keep if in_first_5s else direct_ge5_keep).append(out.return_bps)
            else:
                direct_all_veto.append(out.return_bps)
                (direct_lt5_veto if in_first_5s else direct_ge5_veto).append(out.return_bps)

            next_b_ms = _next_post_decision_bucket_ms(eval_ms, 5_000)
            q_next = q_panels.get((p.symbol, d), {}).get(next_b_ms)
            if (
                q_next is not None
                and q_next.first_bid_micros > 0
                and q_next.first_ask_micros >= q_next.first_bid_micros
            ):
                imm_px = (q_next.first_ask_micros if p.direction == 1 else q_next.first_bid_micros) / 1_000_000.0
                imm_ret = p.direction * (out.exit_price_usd - imm_px) / imm_px * BPS_SCALE
                if dec.admitted:
                    (direct_imm_lt5_keep if in_first_5s else direct_imm_ge5_keep).append(imm_ret)
                else:
                    (direct_imm_lt5_veto if in_first_5s else direct_imm_ge5_veto).append(imm_ret)

    direct_audit = {
        "allV54": {
            "keepN": len(direct_all_keep),
            "keepMeanBps": round(float(np.mean(direct_all_keep)), 2) if direct_all_keep else 0.0,
            "vetoN": len(direct_all_veto),
            "vetoMeanBps": round(float(np.mean(direct_all_veto)), 2) if direct_all_veto else 0.0,
            "welchT": round(_welch_t(direct_all_keep, direct_all_veto), 2),
        },
        "fracLt5s": {
            "keepN": len(direct_lt5_keep),
            "keepMeanBps": round(float(np.mean(direct_lt5_keep)), 2) if direct_lt5_keep else 0.0,
            "vetoN": len(direct_lt5_veto),
            "vetoMeanBps": round(float(np.mean(direct_lt5_veto)), 2) if direct_lt5_veto else 0.0,
            "welchT": round(_welch_t(direct_lt5_keep, direct_lt5_veto), 2),
            "immWelchT": round(_welch_t(direct_imm_lt5_keep, direct_imm_lt5_veto), 2),
        },
        "fracGe5s": {
            "keepN": len(direct_ge5_keep),
            "keepMeanBps": round(float(np.mean(direct_ge5_keep)), 2) if direct_ge5_keep else 0.0,
            "vetoN": len(direct_ge5_veto),
            "vetoMeanBps": round(float(np.mean(direct_ge5_veto)), 2) if direct_ge5_veto else 0.0,
            "welchT": round(_welch_t(direct_ge5_keep, direct_ge5_veto), 2),
            "immWelchT": round(_welch_t(direct_imm_ge5_keep, direct_imm_ge5_veto), 2),
        },
    }

    return {
        "parityExportRecords": parity_count,
        "quoteOverlap23": _run_window_eval(overlap_q_dates, groups_2arm=8),
        "fullOos34": _run_window_eval(oos_dates, groups_2arm=10),
        "directUndisplacedAudit": direct_audit,
    }


def _net_bps_after_fees_and_slip(
    raw_return_bps: float,
    entry_px: float,
    exit_px: float,
    direction: int,
    session_date: str,
    prior_vol: float,
    extra_slip_bps_per_side: float,
    *,
    notional_usd: float = 10_000.0,
    participation_cap: float = 0.10,
) -> float | None:
    if entry_px <= 0.0 or exit_px <= 0.0 or prior_vol <= 0.0:
        return None
    max_shares = math.floor(prior_vol * participation_cap)
    target_shares = math.floor(notional_usd / entry_px)
    shares = min(target_shares, max_shares)
    if shares < 1:
        return None
    in_not = shares * entry_px
    out_not = shares * exit_px
    fees = calculate_effective_regulatory_fees(shares, in_not, out_not, direction, session_date)
    fee_bps = fees / in_not * BPS_SCALE
    return raw_return_bps - 2.0 * extra_slip_bps_per_side - fee_bps


def run_standalone_hft_study(
    hft_dir: Path,
    *,
    symbols: frozenset[str] = TIGHT_7_SYMBOLS,
    window_buckets: int = 6,
    horizons_buckets: Sequence[int] = (3, 6, 12, 36, 60),
    extra_slip_bps_per_side: float = 1.0,
    participation_cap: float = 0.10,
) -> dict[str, Any]:
    """Run Hypothesis 2: standalone 5s OFI+SV burst, passive strict trade-through, and 1s open/close audit."""
    n_buckets = 4_680  # 6.5h RTH in 5s buckets
    open_ms_cache: dict[str, int] = {}

    def _open_ms(d: str) -> int:
        v = open_ms_cache.get(d)
        if v is None:
            v = _session_open_utc_ms(d)
            open_ms_cache[d] = v
        return v

    quotes: dict[tuple[str, str], np.ndarray] = {}
    trades: dict[tuple[str, str], np.ndarray] = {}
    dates_set: set[str] = set()

    with gzip.open(hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            sym = row["symbol"]
            if sym not in symbols:
                continue
            ts = row["bucket_5s_utc"]
            d = ts[:10]
            off = _parse_utc_ms(ts) - _open_ms(d)
            if not (0 <= off < 23_400_000):
                continue
            dates_set.add(d)
            arr = quotes.get((sym, d))
            if arr is None:
                arr = np.zeros((n_buckets, 9), dtype=np.float64)
                quotes[(sym, d)] = arr
            b = off // 5_000
            arr[b] = [
                float(row["first_bid"]),
                float(row["first_ask"]),
                float(row["last_bid"]),
                float(row["last_ask"]),
                float(row["last_bid_sz"]),
                float(row["last_ask_sz"]),
                float(row["med_spread_bps"]),
                float(row["cks_ofi_5s"]),
                1.0,
            ]

    with gzip.open(hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            sym = row["symbol"]
            if sym not in symbols:
                continue
            ts = row["bucket_5s_utc"]
            d = ts[:10]
            if d not in dates_set:
                continue
            off = _parse_utc_ms(ts) - _open_ms(d)
            if not (0 <= off < 23_400_000):
                continue
            arr = trades.get((sym, d))
            if arr is None:
                arr = np.zeros((n_buckets, 9), dtype=np.float64)
                trades[(sym, d)] = arr
            b = off // 5_000
            arr[b] = [
                float(row["open_px"]),
                float(row["high_px"]),
                float(row["low_px"]),
                float(row["close_px"]),
                float(row["volume"]),
                float(row["vwap"]),
                float(row["uptick_vol"]),
                float(row["downtick_vol"]),
                1.0,
            ]

    dates = sorted(dates_set)
    horizon_results: dict[str, Any] = {}
    w_std = 60

    for h_b in horizons_buckets:
        mid_cont: list[float] = []
        agg_cont_sp: list[float] = []
        agg_cont_allin: list[float] = []
        agg_rev_sp: list[float] = []
        pass_attempts = 0
        pass_filled_sp: list[float] = []
        pass_filled_allin: list[float] = []
        pass_unfilled_mid: list[float] = []

        for d in dates:
            for sym in sorted(symbols):
                q = quotes.get((sym, d))
                t = trades.get((sym, d))
                if q is None or t is None:
                    continue
                valid = q[:, 8] > 0.5
                tvalid = t[:, 8] > 0.5
                ofi_c = np.cumsum(np.where(valid, q[:, 7], 0.0))
                up_c = np.cumsum(np.where(tvalid, t[:, 6], 0.0))
                dn_c = np.cumsum(np.where(tvalid, t[:, 7], 0.0))

                ofi_w = np.zeros(n_buckets)
                ofi_w[window_buckets:] = ofi_c[window_buckets:] - ofi_c[:-window_buckets]
                sv_w = np.zeros(n_buckets)
                sv_w[window_buckets:] = (up_c[window_buckets:] - dn_c[window_buckets:]) - (
                    up_c[:-window_buckets] - dn_c[:-window_buckets]
                )

                c1 = np.cumsum(ofi_w)
                c2 = np.cumsum(ofi_w * ofi_w)
                mean_o = np.zeros(n_buckets)
                std_o = np.ones(n_buckets)
                mean_o[w_std:] = (c1[w_std:] - c1[:-w_std]) / w_std
                var_o = np.maximum(1e-9, (c2[w_std:] - c2[:-w_std]) / w_std - mean_o[w_std:] ** 2)
                std_o[w_std:] = np.sqrt(var_o)
                z_ofi = np.where(std_o > 1e-6, (ofi_w - mean_o) / std_o, 0.0)

                tc1 = np.cumsum(sv_w)
                tc2 = np.cumsum(sv_w * sv_w)
                mean_t = np.zeros(n_buckets)
                std_t = np.ones(n_buckets)
                mean_t[w_std:] = (tc1[w_std:] - tc1[:-w_std]) / w_std
                var_t = np.maximum(1e-9, (tc2[w_std:] - tc2[:-w_std]) / w_std - mean_t[w_std:] ** 2)
                std_t[w_std:] = np.sqrt(var_t)
                z_sv = np.where(std_t > 1e-6, (sv_w - mean_t) / std_t, 0.0)

                z_combo = 0.5 * (z_ofi + z_sv)
                idx = np.arange(w_std + window_buckets, n_buckets - h_b - 3, max(h_b, 6))
                ok = valid[idx] & valid[idx + 1] & valid[idx + 1 + h_b] & (q[idx, 6] <= 5.0)
                idx = idx[ok]
                if len(idx) == 0:
                    continue
                zc = z_combo[idx]
                for side, mask in ((1, zc > 2.0), (-1, zc < -2.0)):
                    for k_i in idx[mask]:
                        en_b, en_a = q[k_i + 1, 0], q[k_i + 1, 1]
                        ex_b, ex_a = q[k_i + 1 + h_b, 0], q[k_i + 1 + h_b, 1]
                        if en_b <= 0 or en_a < en_b or ex_b <= 0 or ex_a < ex_b:
                            continue
                        en_m = 0.5 * (en_b + en_a)
                        ex_m = 0.5 * (ex_b + ex_a)
                        mid_cont.append(side * (ex_m - en_m) / en_m * BPS_SCALE)

                        en_px = en_a if side == 1 else en_b
                        ex_px = ex_b if side == 1 else ex_a
                        r_agg = side * (ex_px - en_px) / en_px * BPS_SCALE
                        agg_cont_sp.append(r_agg)

                        rev_en = en_b if side == 1 else en_a
                        rev_ex = ex_a if side == 1 else ex_b
                        agg_rev_sp.append(-side * (rev_ex - rev_en) / rev_en * BPS_SCALE)

                        prior_vol = float(t[k_i, 4]) if t[k_i, 8] > 0.5 else 0.0
                        allin = _net_bps_after_fees_and_slip(
                            r_agg,
                            en_px,
                            ex_px,
                            side,
                            d,
                            prior_vol,
                            extra_slip_bps_per_side,
                            participation_cap=participation_cap,
                        )
                        if allin is not None:
                            agg_cont_allin.append(allin)

                        # Passive entry with STRICT trade-through in k_i+1..k_i+2
                        pass_attempts += 1
                        lim = en_b if side == 1 else en_a
                        filled = False
                        for kb in (k_i + 1, k_i + 2):
                            if (
                                t[kb, 8] > 0.5
                                and t[kb, 4] > 0.0
                                and ((side == 1 and t[kb, 2] < lim - 1e-9) or (side == -1 and t[kb, 1] > lim + 1e-9))
                            ):
                                filled = True
                                break
                        if filled:
                            rp = side * (ex_px - lim) / lim * BPS_SCALE
                            pass_filled_sp.append(rp)
                            p_allin = _net_bps_after_fees_and_slip(
                                rp,
                                lim,
                                ex_px,
                                side,
                                d,
                                prior_vol,
                                extra_slip_bps_per_side,
                                participation_cap=participation_cap,
                            )
                            if p_allin is not None:
                                pass_filled_allin.append(p_allin)
                        else:
                            pass_unfilled_mid.append(side * (ex_m - en_m) / en_m * BPS_SCALE)

        horizon_results[f"{h_b * 5}s"] = {
            "events": len(mid_cont),
            "midContBps": round(float(np.mean(mid_cont)), 3) if mid_cont else 0.0,
            "aggContSpreadOnlyBps": round(float(np.mean(agg_cont_sp)), 3) if agg_cont_sp else 0.0,
            "aggContAllInBps": round(float(np.mean(agg_cont_allin)), 3) if agg_cont_allin else 0.0,
            "aggContAllInEvents": len(agg_cont_allin),
            "aggRevSpreadOnlyBps": round(float(np.mean(agg_rev_sp)), 3) if agg_rev_sp else 0.0,
            "passiveFillRate": round(len(pass_filled_sp) / max(1, pass_attempts), 4),
            "passiveFilledSpreadOnlyBps": round(float(np.mean(pass_filled_sp)), 3) if pass_filled_sp else 0.0,
            "passiveFilledAllInBps": round(float(np.mean(pass_filled_allin)), 3) if pass_filled_allin else 0.0,
            "passiveUnfilledMidBps": round(float(np.mean(pass_unfilled_mid)), 3) if pass_unfilled_mid else 0.0,
        }

    # 1-second open/close audit (09:30-10:15 ET & 15:45-16:00 ET)
    one_sec_audit: dict[str, Any] = {}
    q1_path = hft_dir / "hft_1s_quotes_open_close_20261124_20261218.tsv.gz"
    if q1_path.exists():
        q1: dict[tuple[str, str], dict[int, tuple[float, float, float, float, float]]] = {}
        with gzip.open(q1_path, "rt", encoding="utf-8") as fh:
            for row in csv.DictReader(fh, delimiter="\t"):
                sym = row["symbol"]
                if sym not in symbols:
                    continue
                ts = row["sec_utc"]
                d = ts[:10]
                s = (_parse_utc_ms(ts) - _open_ms(d)) // 1_000
                q1.setdefault((sym, d), {})[s] = (
                    float(row["last_bid"]),
                    float(row["last_ask"]),
                    float(row["last_bid_sz"]),
                    float(row["last_ask_sz"]),
                    float(row["cks_ofi_1s"]),
                )
        for h_s in (5, 15, 30, 60):
            mr: list[float] = []
            ar: list[float] = []
            for (_sym, _d), m in q1.items():
                for s, (b, a, bs, asz, ofi) in m.items():
                    if b <= 0 or a <= b or (bs + asz) <= 0 or (a - b) / (0.5 * (a + b)) * BPS_SCALE > 5.0:
                        continue
                    ofi_n = ofi / (bs + asz)
                    if abs(ofi_n) < 1.0:
                        continue
                    qe = m.get(s + 1)
                    qx = m.get(s + 1 + h_s)
                    if qe is None or qx is None or qe[0] <= 0 or qe[1] <= qe[0] or qx[0] <= 0 or qx[1] <= qx[0]:
                        continue
                    side = 1 if ofi_n > 0 else -1
                    em = 0.5 * (qe[0] + qe[1])
                    xm = 0.5 * (qx[0] + qx[1])
                    mr.append(side * (xm - em) / em * BPS_SCALE)
                    ar.append(((qx[0] - qe[1]) / qe[1] if side == 1 else (qe[0] - qx[1]) / qe[0]) * BPS_SCALE)
            one_sec_audit[f"{h_s}s"] = {
                "events": len(mr),
                "midBps": round(float(np.mean(mr)), 3) if mr else 0.0,
                "spreadOnlyNetBps": round(float(np.mean(ar)), 3) if ar else 0.0,
            }

    return {
        "symbols": sorted(symbols),
        "sessions": len(dates),
        "horizons5s": horizon_results,
        "oneSecOpenCloseAudit": one_sec_audit,
        "verdict": "NO_PROMOTION",
    }


def format_proof_and_metrics(
    overlay: dict[str, Any],
    standalone: dict[str, Any],
    digests: dict[str, str],
    *,
    branch: str,
    commit_sha: str,
    pr_number: int | None,
    pr_merged: bool,
) -> tuple[str, dict[str, Any]]:
    """Build ``/tmp/jev-proof.txt`` and ``/tmp/jev-metrics.json`` payloads."""
    o23 = overlay["quoteOverlap23"]
    o34 = overlay["fullOos34"]
    da = overlay["directUndisplacedAudit"]

    overlay_passes = (
        float(o34["deltaDailyUsd"]) > 0.0
        and float(o23["deltaDailyUsd"]) > 0.0
        and bool(o34["loso"]["allPositiveDeltas"])
        and bool(o23["loso"]["allPositiveDeltas"])
        and float(o34["exBestDayDeltaUsd"]) > 0.0
        and float(o34["bootstrap"]["pPositive"]) >= 0.95
    )
    verdict = "INCREMENTAL_WIN" if overlay_passes else "NO_PROMOTION"

    h5_items = list(standalone.get("horizons5s", {}).values())
    h1_items = list(standalone.get("oneSecOpenCloseAudit", {}).values())
    standalone_all_neg = bool(h5_items) and all(float(hv["aggContAllInBps"]) <= 0.0 for hv in h5_items)
    standalone_1s_neg = bool(h1_items) and all(float(hv["spreadOnlyNetBps"]) <= 0.0 for hv in h1_items)
    standalone_verdict = str(standalone.get("verdict", "NO_PROMOTION"))
    loso_n34 = o34["loso"].get("count", "N/A")
    loso_n23 = o23["loso"].get("count", "N/A")
    loso_summary = (
        f"all positive (34d n={loso_n34}, 23d n={loso_n23})"
        if (bool(o34["loso"]["allPositiveDeltas"]) and bool(o23["loso"]["allPositiveDeltas"]))
        else (
            f"MIXED/FAILED (34d allPositive={o34['loso']['allPositiveDeltas']}, "
            f"23d allPositive={o23['loso']['allPositiveDeltas']})"
        )
    )
    if standalone_verdict == "NO_PROMOTION" and standalone_all_neg:
        h2_finding = (
            "Hypothesis 2 (standalone 5s/1s HFT OFI+microprice sleeve) is FALSIFIED (NO_PROMOTION): "
            "all evaluated 5s horizons are nonpositive after spread + fees + participation cap"
            + (" and all 1s open/close horizons are nonpositive net of spread." if standalone_1s_neg else ".")
        )
    else:
        h2_finding = f"Hypothesis 2 (standalone HFT sleeve) verdict={standalone_verdict} (check horizon metrics)."
    next_step = (
        "Wire bayn.jev-hft-ofi-gate-policy.v1 (neutralFallbackHftOfiGatePolicy during 5s quote warmup) "
        "behind v55+ live cutover shadow telemetry to validate forward out-of-sample stability over 60+ sessions "
        "before making it fail-closed; do NOT allocate capital to standalone 5s/1s OFI chasing."
        if overlay_passes and standalone_verdict == "NO_PROMOTION"
        else "Do NOT promote the HFT OFI overlay until delta, LOSO, ex-best-day, and bootstrap gates pass."
    )
    metrics: dict[str, Any] = {
        "arm": "W3-HFT-OFI",
        "wave": 3,
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": verdict,
        "category": "ALPHA_AND_MICROSTRUCTURE_GATE",
        "baselineDailyUsd": o34["baseline"]["dailyUsd"],
        "candidateDailyUsd": o34["candidate"]["dailyUsd"],
        "deltaDailyUsd": o34["deltaDailyUsd"],
        "sharpe": o34["candidate"]["sharpe"],
        "maxDrawdownUsd": o34["candidate"]["maxDrawdownUsd"],
        "winRate": o34["candidate"]["winRate"],
        "minLosoUsd": o34["loso"]["minCandDailyUsd"],
        "costStressBps": {
            "2": o34["costStress"]["2bp"]["candDailyUsd"],
            "3": o34["costStress"]["3bp"]["candDailyUsd"],
            "5": o34["costStress"]["5bp"]["candDailyUsd"],
            "quoteOverlap23": {
                "2": o23["costStress"]["2bp"]["candDailyUsd"],
                "3": o23["costStress"]["3bp"]["candDailyUsd"],
                "5": o23["costStress"]["5bp"]["candDailyUsd"],
            },
        },
        "regimeSplits": {
            "fullOos34": o34["regimeSplits"],
            "quoteOverlap23": o23["regimeSplits"],
            "sideSplits34": o34["sideSplits"],
            "sideSplits23": o23["sideSplits"],
        },
        "reliabilityImpact": (
            "Standalone zero-float exact-BigInt Effect-Schema gate (bayn.jev-hft-ofi-gate-policy.v1) "
            "with opt-in neutral passthrough when 5s tick history is missing/stale; leaves pinned "
            "v47/v51/v52/v53/v54 protocol hashes untouched."
        ),
        "keyFindings": [
            (
                f"Hypothesis 1 (v55 S4 overlay, 1-DOF 10s unanimous-adverse veto) on 23 quote-covered sessions "
                f"({o23['startDate']}..{o23['endDate']}): "
                f"${o23['baseline']['dailyUsd']:+.2f}/d -> ${o23['candidate']['dailyUsd']:+.2f}/d "
                f"(delta ${o23['deltaDailyUsd']:+.2f}/d, SR {o23['baseline']['sharpe']:+.2f} -> "
                f"{o23['candidate']['sharpe']:+.2f}, MaxDD ${o23['baseline']['maxDrawdownUsd']:.2f} -> "
                f"${o23['candidate']['maxDrawdownUsd']:.2f}, WR {o23['candidate']['winRate']:.4f})."
            ),
            (
                f"Full 34-session OOS ({o34['startDate']}..{o34['endDate']}, "
                "neutral passthrough on 11 pre-quote dates): "
                f"${o34['baseline']['dailyUsd']:+.2f}/d -> ${o34['candidate']['dailyUsd']:+.2f}/d "
                f"(delta ${o34['deltaDailyUsd']:+.2f}/d, SR {o34['candidate']['sharpe']:+.2f}, "
                f"MaxDD ${o34['candidate']['maxDrawdownUsd']:.2f}, 3x Reg-T ${o34['regT3x']['candDailyUsd']:+.2f}/d)."
            ),
            (
                f"Direct un-displaced v54 proposal separation (zero slot displacement): "
                f"keep ({da['allV54']['keepMeanBps']:+.2f}bp, n={da['allV54']['keepN']}) vs "
                f"veto ({da['allV54']['vetoMeanBps']:+.2f}bp, n={da['allV54']['vetoN']}), "
                f"Welch t={da['allV54']['welchT']:+.2f}; clock halves "
                f"(frac<5s t={da['fracLt5s']['welchT']:+.2f}, frac>=5s t={da['fracGe5s']['welchT']:+.2f})."
            ),
            (
                f"Anti-overfit: LOSO deltas {loso_summary} "
                f"(min delta 34d=${o34['loso']['minDeltaDailyUsd']:+.2f}/d, "
                f"23d=${o23['loso']['minDeltaDailyUsd']:+.2f}/d), bootstrap P(delta>0)="
                f"{o34['bootstrap']['pPositive']:.4f} (34d) / {o23['bootstrap']['pPositive']:.4f} (23d), "
                f"perm p={o34['permPDelta']:.4f} (34d) / {o23['permPDelta']:.4f} (23d), "
                f"ex-best-day delta=${o34['exBestDayDeltaUsd']:+.2f}/d (34d) / "
                f"${o23['exBestDayDeltaUsd']:+.2f}/d (23d)."
            ),
            (
                f"CSCV PBO disclosure: Mean P&L PBO={o23['cscvPbo']['twoArmMean']:.4f} (23d) / "
                f"{o34['cscvPbo']['twoArmMean']:.4f} (34d) and Sortino PBO="
                f"{o23['cscvPbo']['twoArmSortino']:.4f} (23d) / "
                f"{o34['cscvPbo']['twoArmSortino']:.4f} (34d), whereas standard Sharpe PBO="
                f"{o23['cscvPbo']['twoArmSharpe']:.4f} (23d) / {o34['cscvPbo']['twoArmSharpe']:.4f} (34d)."
            ),
            h2_finding,
        ],
        "nextCompoundingStep": next_step,
        "details": {
            "digests": digests,
            "overlay": overlay,
            "standalone": standalone,
        },
    }

    def _fmt_window(title: str, w: dict[str, Any], pbo_lbl: str) -> list[str]:
        b = w["baseline"]
        c = w["candidate"]
        cs = w["costStress"]
        rt = w["regT3x"]
        rs = w["regimeSplits"]
        ss = w["sideSplits"]
        lo = w["loso"]
        bt = w["bootstrap"]
        pb = w["cscvPbo"]
        return [
            f"{title} ({w['startDate']}..{w['endDate']}):",
            f"  @2bp: BASE ${b['dailyUsd']:+.2f}/d (SR {b['sharpe']:+.2f}, DD ${b['maxDrawdownUsd']:.2f}, "
            f"WR {b['winRate']:.4f}, n={b['trades']}) -> CAND ${c['dailyUsd']:+.2f}/d "
            f"(SR {c['sharpe']:+.2f}, DD ${c['maxDrawdownUsd']:.2f}, WR {c['winRate']:.4f}, "
            f"n={c['trades']}, delta ${w['deltaDailyUsd']:+.2f}/d)",
            f"  @3bp: BASE ${cs['3bp']['baseDailyUsd']:+.2f}/d -> CAND ${cs['3bp']['candDailyUsd']:+.2f}/d "
            f"(delta ${cs['3bp']['deltaDailyUsd']:+.2f}/d)",
            f"  @5bp: BASE ${cs['5bp']['baseDailyUsd']:+.2f}/d -> CAND ${cs['5bp']['candDailyUsd']:+.2f}/d "
            f"(delta ${cs['5bp']['deltaDailyUsd']:+.2f}/d)",
            f"  3x Reg-T @2bp: BASE ${rt['baseDailyUsd']:+.2f}/d -> CAND ${rt['candDailyUsd']:+.2f}/d "
            f"(SR {rt['candSharpe']:+.2f}, DD ${rt['candMaxDrawdownUsd']:.2f}, BP {rt['candPeakBpPct']:.1f}%)",
            f"  Regimes: chop ${rs['chopBaseDailyUsd']:+.2f} -> ${rs['chopCandDailyUsd']:+.2f} | "
            f"bull ${rs['bullBaseDailyUsd']:+.2f} -> ${rs['bullCandDailyUsd']:+.2f}",
            f"  Side-only: LONG ${ss['longBaseDailyUsd']:+.2f} -> ${ss['longCandDailyUsd']:+.2f} | "
            f"SHORT ${ss['shortBaseDailyUsd']:+.2f} -> ${ss['shortCandDailyUsd']:+.2f}",
            f"  LOSO ({lo.get('count', 'N/A')} syms): min CAND ${lo['minCandDailyUsd']:+.2f}/d "
            f"(drop {lo['minCandDroppedSymbol']}) | "
            f"min DELTA ${lo['minDeltaDailyUsd']:+.2f}/d (all>0={lo['allPositiveDeltas']})",
            f"  Bootstrap P(delta>0)={bt['pPositive']:.4f} "
            f"CI95=[${bt['ci95LowUsd']:+.2f}, ${bt['ci95HighUsd']:+.2f}] | perm_p_delta={w['permPDelta']:.4f}",
            f"  Ex-best-day: CAND ${w['exBestDayCandUsd']:+.2f}/d | DELTA ${w['exBestDayDeltaUsd']:+.2f}/d",
            f"  CSCV PBO {pbo_lbl}: Sharpe={pb['twoArmSharpe']} | Mean={pb['twoArmMean']} | "
            f"Sortino={pb['twoArmSortino']} | 14-arm(S=8) Sharpe={pb['full14ArmSharpe']}",
        ]

    lines = [
        "=== W3-HFT-OFI PROOF REPORT ===",
        f"Verdict: {verdict} (H1 v55 S4 overlay = {verdict} | H2 standalone HFT = {standalone_verdict})",
        f"Branch: {branch}",
        f"Commit: {commit_sha or 'PENDING'}",
        f"PR: {pr_number if pr_number is not None else 'PENDING'} (merged={pr_merged})",
        "Command: PYTHONPATH=services/bayn/research/src python3 -m bayn_research.jev.hft_ofi_microstructure "
        "--bundle-dir /var/cache/agents-shared/bayn/jev-compound-v1 "
        "--hft-dir /var/cache/agents-shared/bayn/jev-hft-pack-v1 "
        "--proof-out /tmp/jev-proof.txt --metrics-out /tmp/jev-metrics.json",
        f"Vault digests: {json.dumps(digests)}",
        "",
        "--- HYPOTHESIS 1: 1-DOF 10s UNANIMOUS-ADVERSE MICROSTRUCTURE VETO ON v55 S4 ---",
        *_fmt_window("23 quote-covered sessions", o23, "(S=8)"),
        f"  Lag sensitivity: {json.dumps(o23['lagSensitivity'])}",
        "",
        *_fmt_window("34 full OOS sessions (neutral passthrough on 11 pre-quote dates)", o34, "2-arm(S=10)"),
        "",
        "--- DIRECT UN-DISPLACED v54 PROPOSAL SEPARATION ---",
        f"  All v54 (n={da['allV54']['keepN'] + da['allV54']['vetoN']}): "
        f"keep={da['allV54']['keepMeanBps']:+.2f}bp (n={da['allV54']['keepN']}) vs "
        f"veto={da['allV54']['vetoMeanBps']:+.2f}bp (n={da['allV54']['vetoN']}) "
        f"Welch t={da['allV54']['welchT']:+.2f}",
        f"  frac<5s: keep={da['fracLt5s']['keepMeanBps']:+.2f}bp (n={da['fracLt5s']['keepN']}) vs "
        f"veto={da['fracLt5s']['vetoMeanBps']:+.2f}bp (n={da['fracLt5s']['vetoN']}) "
        f"t={da['fracLt5s']['welchT']:+.2f} | imm+5s t={da['fracLt5s']['immWelchT']:+.2f}",
        f"  frac>=5s: keep={da['fracGe5s']['keepMeanBps']:+.2f}bp (n={da['fracGe5s']['keepN']}) vs "
        f"veto={da['fracGe5s']['vetoMeanBps']:+.2f}bp (n={da['fracGe5s']['vetoN']}) "
        f"t={da['fracGe5s']['welchT']:+.2f} | imm+5s t={da['fracGe5s']['immWelchT']:+.2f}",
        "",
        f"--- HYPOTHESIS 2: STANDALONE 5s & 1s HFT OFI/MICROPRICE ({standalone_verdict}) ---",
    ]
    for h_key, hv in standalone["horizons5s"].items():
        lines.append(
            f"  5s H={h_key:4s} n={hv['events']:5d} | mid={hv['midContBps']:+.3f}bp | "
            f"agg_sp={hv['aggContSpreadOnlyBps']:+.3f}bp agg_allin={hv['aggContAllInBps']:+.3f}bp "
            f"(n={hv['aggContAllInEvents']}) | rev_sp={hv['aggRevSpreadOnlyBps']:+.3f}bp | "
            f"pass_fill={hv['passiveFillRate']:.2%} fill_sp={hv['passiveFilledSpreadOnlyBps']:+.3f}bp "
            f"fill_allin={hv['passiveFilledAllInBps']:+.3f}bp unfilled_mid={hv['passiveUnfilledMidBps']:+.3f}bp"
        )
    for h_key, hv in standalone["oneSecOpenCloseAudit"].items():
        lines.append(
            f"  1s open/close H={h_key:3s} n={hv['events']:6d} | "
            f"mid={hv['midBps']:+.3f}bp | net_sp={hv['spreadOnlyNetBps']:+.3f}bp"
        )
    lines.extend(["", "Parity export records:", f"  {overlay['parityExportRecords']}"])
    return "\n".join(lines) + "\n", metrics


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="W3-HFT-OFI research & verification runner")
    parser.add_argument("--bundle-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--proof-out", type=Path, default=Path("/tmp/jev-proof.txt"))
    parser.add_argument("--metrics-out", type=Path, default=Path("/tmp/jev-metrics.json"))
    parser.add_argument("--parity-export", type=Path, default=None)
    parser.add_argument("--branch", type=str, default="codex/jev-cmp-w3-hft-ofi")
    parser.add_argument("--commit-sha", type=str, default="")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-merged", action="store_true")
    parser.add_argument("--skip-manifest-verify", action="store_true")
    args = parser.parse_args(argv)

    digests = (
        {"verified": "skipped"} if args.skip_manifest_verify else verify_vault_manifests(args.bundle_dir, args.hft_dir)
    )
    ledger_path = args.bundle_dir / "wave3-compounding-ledger.json"
    equity_usd = DEFAULT_EQUITY_USD
    if ledger_path.exists():
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        equity_usd = float(ledger.get("liveProductionState", {}).get("account1EquityUsd", DEFAULT_EQUITY_USD))

    overlay = run_v55_s4_overlay_study(
        args.bundle_dir,
        args.hft_dir,
        equity_usd=equity_usd,
        parity_export_path=args.parity_export,
    )
    standalone = run_standalone_hft_study(args.hft_dir)
    proof_txt, metrics = format_proof_and_metrics(
        overlay,
        standalone,
        digests,
        branch=args.branch,
        commit_sha=args.commit_sha,
        pr_number=args.pr_number,
        pr_merged=args.pr_merged,
    )
    args.proof_out.write_text(proof_txt, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    print(proof_txt)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
