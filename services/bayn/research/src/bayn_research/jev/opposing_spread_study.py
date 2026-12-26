"""Strictly causal evaluation & falsification of opposing Jev-approved relative-value spreads.

Tests whether pairing independently Jev-approved opposing opportunities (LONG sym A vs SHORT sym B)
isolates high-value cross-sectional dispersion and reduces common-bet concentration at fixed capital
($93,005.28), compared against matched directional baselines, ETF hedges (QQQ), coupled spread exits,
same-side approved-vs-rejected spreads, and inverted/permuted negative controls.

All quotes pair ONLY `last_bid`/`last_ask` with `last_bid_sz`/`last_ask_sz` (never mixing first prices
with last sizes). Liquidity (`last_*_sz` and 25% of previous completed 1m bar volume) is strictly
decremented on every fill and unwind and never reused. Cash and slots are released only at `ex_ts <= now_ts`.
Sequential asynchronous leg-2 failure triggers an emergency unwind of the already-filled leg 1 rather
than retroactively canceling leg 1.

Research-only, stdlib-only, zero live authority or production mutations.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import gzip
import hashlib
import json
import math
import random
from collections import defaultdict
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

# Canonical 24 trading dates Nov 16 - Dec 18, 2026.
# 2026-12-04 has no 5s quote data and is kept in the 24-day denominator flagged UNKNOWN_NO_QUOTE_DATA.
# Zero-receipt dates (2026-11-27, 2026-11-30, 2026-12-01) remain in the denominator as $0.00 idle days.
ALL_24_DATES: tuple[str, ...] = (
    "2026-11-16",
    "2026-11-17",
    "2026-11-18",
    "2026-11-19",
    "2026-11-20",
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-27",
    "2026-11-30",
    "2026-12-01",
    "2026-12-02",
    "2026-12-03",
    "2026-12-04",
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
    "2026-12-10",
    "2026-12-11",
    "2026-12-14",
    "2026-12-15",
    "2026-12-16",
    "2026-12-17",
    "2026-12-18",
)
UNKNOWN_QUOTE_DATES: frozenset[str] = frozenset({"2026-12-04"})
IDLE_ZERO_RECEIPT_DATES: frozenset[str] = frozenset({"2026-11-27", "2026-11-30", "2026-12-01"})

# Canonical cluster taxonomy matching services/bayn/src/jev/portfolio-risk-allocator.ts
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

SETUP_MAP: dict[str, tuple[str, str]] = {
    "SUPPORT_RECOVERY": ("LONG", "equity_support_recovery"),
    "BASE_BREAKOUT": ("LONG", "equity_base_breakout"),
    "RESISTANCE_REJECTION": ("SHORT", "equity_resistance_rejection"),
    "BASE_BREAKDOWN": ("SHORT", "equity_base_breakdown"),
}

# Frozen last-fold cal_only params from wave7-compounding-ledger.json (v55 blueprint)
CAL_ONLY_MEANS = (-0.6252381242358033, 0.6028867187499958)
CAL_ONLY_STDS = (0.8433121692942309, 0.1966647360798532)
CAL_ONLY_WEIGHTS = (-0.2146899447943046, -0.05246809586600546)
CAL_ONLY_INTERCEPT = -0.025253637122430287

VALID_MODELS: frozenset[str] = frozenset({"jev-1.13.0", "jev-1.14.0"})

TAF_PER_SHARE_USD = 0.000166
TAF_MAX_USD = 8.30
CAT_PER_SHARE_USD = 0.000035
SECONDS_PER_TRADING_YEAR = 252.0 * 6.5 * 3600.0


@dataclass(frozen=True)
class SpreadStudyConfig:
    """Risk, liquidity, and cost configuration matching Bayn research standards."""

    capital_usd: float = 93_005.28
    short_reserve_mult: float = 1.5
    name_cap_usd: float = 36_000.0
    risk_budget_bps: float = 70.0
    max_prev_1m_vol_frac: float = 0.25
    max_concurrent_positions: int = 4
    max_same_dir_per_cluster: int = 2
    intraday_cutoff_hhmm_utc: str = "20:55:00"
    min_stop_bps: float = 15.0
    max_spread_bps: float = 10.0
    quote_max_wait_s: int = 15
    exit_quote_max_wait_s: int = 60
    extra_bp_per_side: float = 2.0
    borrow_annual_bps: float = 100.0
    inference_cost_per_call_usd: float = 0.002
    post_stop_cooldown_min: int = 15

    @property
    def risk_cap_usd(self) -> float:
        return self.capital_usd * (self.risk_budget_bps / 10_000.0)


DEFAULT_CONFIG = SpreadStudyConfig()


@dataclass(frozen=True)
class Quote5s:
    """Top-of-book 5s snapshot strictly pairing last prices with last sizes."""

    ts_s: int
    last_bid: float
    last_ask: float
    last_bid_sz: float
    last_ask_sz: float

    @property
    def mid(self) -> float:
        return 0.5 * (self.last_bid + self.last_ask)

    @property
    def spread_bps(self) -> float:
        m = self.mid
        return ((self.last_ask - self.last_bid) / m * 10_000.0) if m > 0.0 else math.inf


@dataclass(frozen=True)
class Bar1m:
    """Regular-session 1-minute OHLCV bar."""

    ts_s: int
    open: float
    high: float
    low: float
    close: float
    volume: float


@dataclass(frozen=True)
class ProposalRecord:
    """Parsed genuine Jev-evaluated equity entry proposal."""

    date: str
    symbol: str
    cluster: str
    side: str
    setup: str
    model: str
    p_conf: float
    p_stop: float
    p_obs: float | None
    comp_score: float | None
    cal_only_ev: float
    strict_da: bool
    joint_da: bool
    rejected_low: bool
    v54_struct_ok: bool
    ts_src: int
    ts_comp: int
    mins_open: int
    entry_px: float
    stop_px: float
    target_px: float
    stop_bps: float
    target_bps: float
    raw_rr: float


@dataclass(frozen=True)
class FillEvent:
    """Immutable fill record used by future-mutation causality checks."""

    date: str
    symbol: str
    side: str
    kind: str  # "ENTRY" or "UNWIND"
    ts_fill: int
    px_fill: float
    shares: int


@dataclass
class QuoteBook:
    """Indexed 5-second quote table."""

    by_key: dict[tuple[str, str], list[Quote5s]]
    ts_by_key: dict[tuple[str, str], list[int]]

    @classmethod
    def from_records(cls, records: dict[tuple[str, str], list[Quote5s]]) -> QuoteBook:
        sorted_by_key: dict[tuple[str, str], list[Quote5s]] = {}
        ts_by_key: dict[tuple[str, str], list[int]] = {}
        for key, items in records.items():
            s_items = sorted(items, key=lambda q: q.ts_s)
            sorted_by_key[key] = s_items
            ts_by_key[key] = [q.ts_s for q in s_items]
        return cls(by_key=sorted_by_key, ts_by_key=ts_by_key)


@dataclass
class BarBook:
    """Indexed 1-minute bar table."""

    by_key: dict[tuple[str, str], list[Bar1m]]
    ts_by_key: dict[tuple[str, str], list[int]]
    by_ts_map: dict[tuple[str, str], dict[int, Bar1m]]

    @classmethod
    def from_records(cls, records: dict[tuple[str, str], list[Bar1m]]) -> BarBook:
        sorted_by_key: dict[tuple[str, str], list[Bar1m]] = {}
        ts_by_key: dict[tuple[str, str], list[int]] = {}
        by_ts_map: dict[tuple[str, str], dict[int, Bar1m]] = {}
        for key, items in records.items():
            s_items = sorted(items, key=lambda b: b.ts_s)
            sorted_by_key[key] = s_items
            ts_by_key[key] = [b.ts_s for b in s_items]
            by_ts_map[key] = {b.ts_s: b for b in s_items}
        return cls(by_key=sorted_by_key, ts_by_key=ts_by_key, by_ts_map=by_ts_map)


@dataclass(frozen=True)
class ArmResult:
    """Full risk, cost, concentration, and causality metrics for one evaluated arm."""

    arm: str
    mode: str
    exit_mode: str
    extra_bp_per_side: float
    borrow_annual_bps: float
    mean_24d_usd: float
    mean_23d_known_usd: float
    nov_10d_mean_usd: float
    dec_14d_mean_usd: float
    ex_top3_24d_usd: float
    min_loso_24d_usd: float
    min_loso_symbol: str
    sharpe_24d: float
    max_drawdown_usd: float
    corr_qqq: float
    pos_days: int
    neg_days: int
    idle_or_unknown_days: int
    pairs_filled: int
    legs_committed: int
    async_unwinds: int
    async_unwind_rate: float
    async_unwind_pnl_usd: float
    total_fees_usd: float
    total_borrow_usd: float
    total_inference_usd: float
    peak_gross_usd: float
    daily_pnl_usd: dict[str, float]
    symbol_pnl_usd: dict[str, float]
    rejection_counts: dict[str, int]


def parse_iso_utc_s(raw: str) -> int:
    """Parse an ISO-8601 UTC timestamp string into integer epoch seconds."""
    return int(datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp())


def cutoff_epoch_s(date: str, hhmm_utc: str = "20:55:00") -> int:
    """Return UTC epoch seconds for the intraday flatten cutoff on `date`."""
    return int(datetime.fromisoformat(f"{date}T{hhmm_utc}+00:00").timestamp())


def sha256_file(path: Path) -> str:
    """Compute SHA-256 hex digest of a file in streaming chunks."""
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def verify_vault_digests(vault_root: Path) -> dict[str, str]:
    """Verify SHA-256 digests of every vault file read against both MANIFEST.json files."""
    checks: list[tuple[Path, str]] = [
        (vault_root / "jev-compound-v1", "live-pg/jev_completed_receipts.tsv.gz"),
        (vault_root / "jev-compound-v1", "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"),
        (vault_root / "jev-hft-pack-v1", "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"),
    ]
    verified: dict[str, str] = {}
    manifests: dict[Path, dict[str, str]] = {}
    for pack_dir, rel_path in checks:
        if pack_dir not in manifests:
            manifest_path = pack_dir / "MANIFEST.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifests[pack_dir] = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
            verified[f"{pack_dir.name}/MANIFEST.json"] = sha256_file(manifest_path)
        expected = manifests[pack_dir].get(rel_path)
        if expected is None:
            raise ValueError(f"Missing manifest entry for {pack_dir.name}/{rel_path}")
        actual = sha256_file(pack_dir / rel_path)
        if actual != expected:
            raise ValueError(f"SHA-256 mismatch for {pack_dir.name}/{rel_path}: expected {expected}, got {actual}")
        verified[f"{pack_dir.name}/{rel_path}"] = actual

    ledger_path = vault_root / "jev-compound-v1" / "wave7-compounding-ledger.json"
    if ledger_path.exists():
        verified["jev-compound-v1/wave7-compounding-ledger.json"] = sha256_file(ledger_path)
    return verified


def parse_quotes_5s_rows(rows: Any, min_date: str = "2026-11-16") -> QuoteBook:
    """Parse 5s quote TSV rows into a QuoteBook using ONLY last_bid/last_ask and last_bid_sz/last_ask_sz."""
    records: dict[tuple[str, str], list[Quote5s]] = defaultdict(list)
    for row in rows:
        date = row["bucket_5s_utc"][:10]
        if date < min_date:
            continue
        last_bid = float(row["last_bid"])
        last_ask = float(row["last_ask"])
        if last_bid <= 0.0 or last_ask <= 0.0 or last_ask < last_bid:
            continue
        quote = Quote5s(
            ts_s=parse_iso_utc_s(row["bucket_5s_utc"]),
            last_bid=last_bid,
            last_ask=last_ask,
            last_bid_sz=float(row["last_bid_sz"]),
            last_ask_sz=float(row["last_ask_sz"]),
        )
        records[(row["symbol"], date)].append(quote)
    return QuoteBook.from_records(records)


def load_quotes_5s(path: Path, min_date: str = "2026-11-16") -> QuoteBook:
    """Load gzipped 5s quotes TSV strictly pairing last prices with last sizes."""
    with gzip.open(path, "rt", encoding="utf-8") as fh:
        return parse_quotes_5s_rows(csv.DictReader(fh, delimiter="\t"), min_date=min_date)


def load_bars_1m(path: Path, min_date: str = "2026-11-16") -> BarBook:
    """Load gzipped regular-session 1m IEX bars."""
    records: dict[tuple[str, str], list[Bar1m]] = defaultdict(list)
    with gzip.open(path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            if row["market_session"] != "regular":
                continue
            date = row["ts_utc"][:10]
            if date < min_date:
                continue
            records[(row["symbol"], date)].append(
                Bar1m(
                    ts_s=parse_iso_utc_s(row["ts_utc"]),
                    open=float(row["open"]),
                    high=float(row["high"]),
                    low=float(row["low"]),
                    close=float(row["close"]),
                    volume=float(row["volume"]),
                )
            )
    return BarBook.from_records(records)


def compute_cal_only_ev(raw_rr: float, p_min2: float) -> float:
    """Compute frozen v55 cal_only 2-DOF expected value in R units."""
    if raw_rr <= 0.0:
        return -1.0
    x0 = (math.log(raw_rr) - CAL_ONLY_MEANS[0]) / CAL_ONLY_STDS[0]
    x1 = (p_min2 - CAL_ONLY_MEANS[1]) / CAL_ONLY_STDS[1]
    z = CAL_ONLY_INTERCEPT + CAL_ONLY_WEIGHTS[0] * x0 + CAL_ONLY_WEIGHTS[1] * x1
    p_win = 1.0 / (1.0 + math.exp(-z))
    eff_rr = min(2.0, raw_rr * 1.5)
    return p_win * eff_rr - (1.0 - p_win)


def load_proposals(path: Path, min_date: str = "2026-11-16") -> list[ProposalRecord]:
    """Load genuine jev-1.13.0 / jev-1.14.0 RECEIVED equity entry proposals."""
    proposals: list[ProposalRecord] = []
    with gzip.open(path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            sym = row["symbol"]
            if "/" in sym or row["jev_status"] != "RECEIVED" or row["jev_model"] not in VALID_MODELS:
                continue
            date = row["observed_at"][:10]
            if date < min_date:
                continue
            ans = json.loads(row["jev_answers_json"]) if row["jev_answers_json"] else {}
            props = json.loads(row["proposals_json"]) if row["proposals_json"] else []
            regime = ans.get("intraday_regime")
            exh_prob = (
                (regime.get("probabilities") or {}).get("exhaustion_reversal") if isinstance(regime, dict) else None
            )
            ts_comp = parse_iso_utc_s(row["jev_completed_at"])

            for prop in props:
                setup = prop.get("source", {}).get("setup")
                if setup not in SETUP_MAP:
                    continue
                side, pref = SETUP_MAP[setup]
                nc = (ans.get(f"{pref}_confirmed") or {}).get("noul")
                ns = (ans.get(f"{pref}_stop_invalidates") or {}).get("noul")
                if nc is None or ns is None:
                    continue
                nobs = (ans.get(f"{pref}_target_obstructed") or {}).get("noul")
                pc = (ans.get(f"{pref}_path_clarity") or {}).get("score")
                sc = (ans.get(f"{pref}_setup_cleanliness") or {}).get("score")
                mc = (ans.get(f"{pref}_momentum_conviction") or {}).get("score")
                comp_score: float | None = None
                if None not in (pc, sc, mc, exh_prob):
                    comp_score = (4.0 * (nc + ns + (1.0 - float(exh_prob))) + float(pc) + float(sc) + float(mc)) / 24.0

                entry_micros = int(prop.get("maximumEntryPriceMicros") or prop.get("minimumEntryPriceMicros") or 0)
                entry_px = entry_micros / 1e6
                stop_px = int(prop.get("stopPriceMicros") or 0) / 1e6
                target_px = int(prop.get("profitLimitPriceMicros") or 0) / 1e6
                stop_bps = abs(entry_px - stop_px) / entry_px * 10_000.0 if entry_px > 0.0 else 0.0
                target_bps = abs(target_px - entry_px) / entry_px * 10_000.0 if entry_px > 0.0 else 0.0
                raw_rr = target_bps / stop_bps if stop_bps > 0.0 else 0.0
                ts_src = parse_iso_utc_s(prop["sourceEndAt"])
                dt_src = datetime.fromtimestamp(ts_src, tz=UTC)
                mins_open = (dt_src.hour * 60 + dt_src.minute) - (14 * 60 + 30)
                v54_struct_ok = (
                    mins_open <= 150
                    and target_bps >= 10.0
                    and not (0.2 <= raw_rr <= 0.5)
                    and not (stop_bps >= 90.0 and raw_rr < 0.5)
                )
                proposals.append(
                    ProposalRecord(
                        date=date,
                        symbol=sym,
                        cluster=CLUSTER_BY_SYMBOL.get(sym, "OTHER"),
                        side=side,
                        setup=setup,
                        model=row["jev_model"],
                        p_conf=float(nc),
                        p_stop=float(ns),
                        p_obs=None if nobs is None else float(nobs),
                        comp_score=comp_score,
                        cal_only_ev=compute_cal_only_ev(raw_rr, min(float(nc), float(ns))),
                        strict_da=(nc >= 0.70 and ns >= 0.70),
                        joint_da=(nc >= 0.70 and ns > 0.50 and (nc + ns) >= 1.40 - 1e-9),
                        rejected_low=(nc <= 0.30),
                        v54_struct_ok=v54_struct_ok,
                        ts_src=ts_src,
                        ts_comp=ts_comp,
                        mins_open=mins_open,
                        entry_px=entry_px,
                        stop_px=stop_px,
                        target_px=target_px,
                        stop_bps=stop_bps,
                        target_bps=target_bps,
                        raw_rr=raw_rr,
                    )
                )
    return proposals


def lookup_causal_quote(quotes: QuoteBook, sym: str, date: str, ts_after: int, max_wait_s: int = 15) -> Quote5s | None:
    """Return the first 5s bucket starting strictly after `ts_after` within `max_wait_s`."""
    key = (sym, date)
    qlist = quotes.by_key.get(key)
    if not qlist:
        return None
    t_req = ((ts_after // 5) + 1) * 5
    idx = bisect.bisect_left(quotes.ts_by_key[key], t_req)
    if idx >= len(qlist):
        return None
    quote = qlist[idx]
    if quote.ts_s - t_req > max_wait_s:
        return None
    return quote


def lookup_prev_completed_1m_vol(bars: BarBook, sym: str, date: str, ts_now: int) -> tuple[int, float]:
    """Return `(bar_ts_s, volume)` for the previous completed 1m bar before `ts_now`."""
    key = (sym, date)
    blist = bars.by_key.get(key)
    t_prev = (ts_now // 60) * 60 - 60
    if not blist:
        return t_prev, 0.0
    idx = bisect.bisect_right(bars.ts_by_key[key], t_prev) - 1
    if idx < 0 or t_prev - blist[idx].ts_s > 60:
        return t_prev, 0.0
    return blist[idx].ts_s, blist[idx].volume


def compute_leg_fees_usd(shares: int, entry_px: float, side: str, hold_s: int, cfg: SpreadStudyConfig) -> float:
    """Compute effective-dated TAF (sell leg), CAT (both legs), and intraday short carry."""
    taf = min(TAF_MAX_USD, shares * TAF_PER_SHARE_USD)
    cat = 2.0 * shares * CAT_PER_SHARE_USD
    carry = (
        shares * entry_px * (cfg.borrow_annual_bps / 10_000.0) * (max(0, hold_s) / SECONDS_PER_TRADING_YEAR)
        if side == "SHORT"
        else 0.0
    )
    return taf + cat + carry


def compute_leg_borrow_usd(shares: int, entry_px: float, side: str, hold_s: int, cfg: SpreadStudyConfig) -> float:
    """Return standalone intraday short borrow carry in USD."""
    if side != "SHORT":
        return 0.0
    return shares * entry_px * (cfg.borrow_annual_bps / 10_000.0) * (max(0, hold_s) / SECONDS_PER_TRADING_YEAR)


def _forward_bar_return_bps(
    bars: BarBook, sym: str, date: str, ts_comp: int, side: str, horizon: int | str
) -> float | None:
    key = (sym, date)
    blist = bars.by_key.get(key)
    if not blist:
        return None
    t_enter = ((ts_comp // 60) + 1) * 60
    idx = bisect.bisect_left(bars.ts_by_key[key], t_enter)
    if idx >= len(blist):
        return None
    px0 = blist[idx].open
    if px0 <= 0.0:
        return None
    if horizon == "EOD":
        ex_idx = max(idx, len(blist) - 6)
        px1 = blist[ex_idx].close
    else:
        t_exit = blist[idx].ts_s + int(horizon) * 60
        ex_idx = bisect.bisect_left(bars.ts_by_key[key], t_exit)
        if ex_idx >= len(blist):
            ex_idx = len(blist) - 1
        px1 = blist[ex_idx].open
    sgn = 1.0 if side == "LONG" else -1.0
    return sgn * (px1 - px0) / px0 * 10_000.0


def compute_coverage_and_alignment(
    proposals: list[ProposalRecord], dates: tuple[str, ...] = ALL_24_DATES
) -> dict[str, Any]:
    """Compute opposing-side coverage, dual-approval conflicts, and cross-symbol time alignment."""
    strict_da = [p for p in proposals if p.strict_da]
    joint_da = [p for p in proposals if p.joint_da]
    v55_da = [p for p in proposals if p.strict_da and p.v54_struct_ok and p.cal_only_ev > 0.0]

    # Count same-symbol simultaneous LONG+SHORT double approvals (keyed by date, symbol, ts_src)
    row_sides: dict[tuple[str, str, int], set[str]] = defaultdict(set)
    for p in strict_da:
        row_sides[(p.date, p.symbol, p.ts_src)].add(p.side)
    same_sym_conflicts = sum(1 for s in row_sides.values() if len(s) == 2)

    def alignment_for(subset: list[ProposalRecord]) -> dict[str, dict[str, int]]:
        by_d: dict[str, list[ProposalRecord]] = defaultdict(list)
        for p in subset:
            by_d[p.date].append(p)
        out: dict[str, dict[str, int]] = {}
        for label, win_s in (
            ("0s", 0),
            ("60s", 60),
            ("300s", 300),
            ("900s", 900),
            ("1800s", 1800),
            ("same_day", 86_400),
        ):
            days_hit = 0
            pair_cnt = 0
            for d in dates:
                items = by_d.get(d, [])
                ls = [x for x in items if x.side == "LONG"]
                ss = [x for x in items if x.side == "SHORT"]
                c = sum(1 for lg in ls for sh in ss if lg.symbol != sh.symbol and abs(lg.ts_src - sh.ts_src) <= win_s)
                if c > 0:
                    days_hit += 1
                pair_cnt += c
            out[label] = {"days": days_hit, "denominator_days": len(dates), "pairs": pair_cnt}
        return out

    return {
        "strict_da_count": len(strict_da),
        "strict_da_long": sum(1 for p in strict_da if p.side == "LONG"),
        "strict_da_short": sum(1 for p in strict_da if p.side == "SHORT"),
        "strict_da_unique_symbols": len({p.symbol for p in strict_da}),
        "strict_da_symbols": sorted({p.symbol for p in strict_da}),
        "strict_da_same_symbol_dual_conflicts": same_sym_conflicts,
        "joint_da_count": len(joint_da),
        "v55_filter_count": len(v55_da),
        "v55_filter_long": sum(1 for p in v55_da if p.side == "LONG"),
        "v55_filter_short": sum(1 for p in v55_da if p.side == "SHORT"),
        "dec14_18_strict_da_count": sum(1 for p in strict_da if p.date >= "2026-12-14"),
        "alignment_strict_da": alignment_for(strict_da),
        "alignment_joint_da": alignment_for(joint_da),
        "alignment_v55_filtered": alignment_for(v55_da),
    }


def compute_beta_attribution(proposals: list[ProposalRecord], bars: BarBook) -> dict[str, dict[str, Any]]:
    """Compare raw single-leg causal markouts against QQQ-hedged alpha."""
    buckets = [
        ("STRICT_LONG", lambda p: p.strict_da and p.side == "LONG"),
        ("STRICT_SHORT", lambda p: p.strict_da and p.side == "SHORT"),
        ("BAND_70_80_LONG", lambda p: p.strict_da and p.side == "LONG" and 0.70 <= p.p_conf < 0.80),
        ("BAND_70_80_SHORT", lambda p: p.strict_da and p.side == "SHORT" and 0.70 <= p.p_conf < 0.80),
        ("CONF_GE_80_LONG", lambda p: p.strict_da and p.side == "LONG" and p.p_conf >= 0.80),
        ("CONF_GE_80_SHORT", lambda p: p.strict_da and p.side == "SHORT" and p.p_conf >= 0.80),
    ]
    out: dict[str, dict[str, Any]] = {}
    for label, pred in buckets:
        sub = [p for p in proposals if pred(p)]
        row: dict[str, Any] = {}
        for h in (15, 30, 60, "EOD"):
            raw_vals: list[float] = []
            vs_qqq_vals: list[float] = []
            for p in sub:
                r_sym = _forward_bar_return_bps(bars, p.symbol, p.date, p.ts_comp, p.side, h)
                if r_sym is None:
                    continue
                raw_vals.append(r_sym)
                r_qqq_opp = _forward_bar_return_bps(
                    bars, "QQQ", p.date, p.ts_comp, "SHORT" if p.side == "LONG" else "LONG", h
                )
                if r_qqq_opp is not None:
                    vs_qqq_vals.append(0.5 * (r_sym + r_qqq_opp))
            row[str(h)] = {
                "n": len(raw_vals),
                "raw_bps": round(sum(raw_vals) / len(raw_vals), 2) if raw_vals else None,
                "vs_qqq_half_gross_bps": round(sum(vs_qqq_vals) / len(vs_qqq_vals), 2) if vs_qqq_vals else None,
            }
        out[label] = row
    return out


def compute_ex_post_dispersion_envelope(
    proposals: list[ProposalRecord],
    quotes: QuoteBook,
    bars: BarBook,
    dates: tuple[str, ...] = ALL_24_DATES,
    cfg: SpreadStudyConfig = DEFAULT_CONFIG,
) -> dict[str, Any]:
    """Compute constrained 1-pair/day hindsight ceiling ($36k/leg, disp size, 25% 1m vol)."""
    by_d: dict[str, list[ProposalRecord]] = defaultdict(list)
    for p in proposals:
        by_d[p.date].append(p)

    results: dict[str, Any] = {}
    for label, use_joint in (("strict_da", False), ("joint_da", True)):
        b0_mid: list[float] = []
        b5_mid: list[float] = []
        b5_net: list[float] = []
        days_0s = 0
        days_5m = 0
        for d in dates:
            if d in UNKNOWN_QUOTE_DATES:
                b0_mid.append(0.0)
                b5_mid.append(0.0)
                b5_net.append(0.0)
                continue
            items = [x for x in by_d.get(d, []) if (x.joint_da if use_joint else x.strict_da)]
            ls = [x for x in items if x.side == "LONG"]
            ss = [x for x in items if x.side == "SHORT"]
            best_0m = 0.0
            best_5m = 0.0
            best_5n = 0.0
            has0 = False
            has5 = False
            t_cut = cutoff_epoch_s(d, cfg.intraday_cutoff_hhmm_utc)
            for lg in ls:
                for sh in ss:
                    if lg.symbol == sh.symbol:
                        continue
                    dt = abs(lg.ts_src - sh.ts_src)
                    if dt > 300:
                        continue
                    has5 = True
                    if dt == 0:
                        has0 = True
                    t_dec = max(lg.ts_comp, sh.ts_comp)
                    ql0 = lookup_causal_quote(quotes, lg.symbol, d, t_dec, cfg.quote_max_wait_s)
                    qs0 = lookup_causal_quote(quotes, sh.symbol, d, t_dec, cfg.quote_max_wait_s)
                    ql1 = lookup_causal_quote(quotes, lg.symbol, d, t_cut, cfg.exit_quote_max_wait_s)
                    qs1 = lookup_causal_quote(quotes, sh.symbol, d, t_cut, cfg.exit_quote_max_wait_s)
                    if None in (ql0, qs0, ql1, qs1):
                        continue
                    assert ql0 is not None and qs0 is not None and ql1 is not None and qs1 is not None
                    _, pv_l = lookup_prev_completed_1m_vol(bars, lg.symbol, d, ql0.ts_s)
                    _, pv_s = lookup_prev_completed_1m_vol(bars, sh.symbol, d, qs0.ts_s)
                    max_not = min(
                        cfg.name_cap_usd,
                        ql0.last_ask_sz * ql0.last_ask,
                        qs0.last_bid_sz * qs0.last_bid,
                        cfg.max_prev_1m_vol_frac * pv_l * ql0.mid,
                        cfg.max_prev_1m_vol_frac * pv_s * qs0.mid,
                    )
                    if max_not <= 0.0:
                        continue
                    slip = cfg.extra_bp_per_side / 10_000.0
                    r_mid = (ql1.mid - ql0.mid) / ql0.mid + (qs0.mid - qs1.mid) / qs0.mid
                    rl_net = (ql1.last_bid * (1.0 - slip) - ql0.last_ask * (1.0 + slip)) / (ql0.last_ask * (1.0 + slip))
                    rs_net = (qs0.last_bid * (1.0 - slip) - qs1.last_ask * (1.0 + slip)) / (qs0.last_bid * (1.0 - slip))
                    p_mid = max_not * r_mid
                    p_net = max_not * (rl_net + rs_net)
                    if dt == 0 and p_mid > best_0m:
                        best_0m = p_mid
                    if p_mid > best_5m:
                        best_5m = p_mid
                    if p_net > best_5n:
                        best_5n = p_net
            if has0:
                days_0s += 1
            if has5:
                days_5m += 1
            b0_mid.append(best_0m)
            b5_mid.append(best_5m)
            b5_net.append(best_5n)
        denom = float(len(dates))
        results[label] = {
            "days_with_0s": days_0s,
            "days_with_5m": days_5m,
            "denominator_days": len(dates),
            "best_1pair_0s_mid_usd_per_day": round(sum(b0_mid) / denom, 2),
            "best_1pair_5m_mid_usd_per_day": round(sum(b5_mid) / denom, 2),
            "best_1pair_5m_net_usd_per_day": round(sum(b5_net) / denom, 2),
        }
    return results


def _simulate_leg_exit(
    quotes: QuoteBook,
    bars: BarBook,
    sym: str,
    date: str,
    side: str,
    t_ent: int,
    px_ent: float,
    stop_px: float,
    target_px: float,
    exit_mode: str,
    cfg: SpreadStudyConfig,
) -> tuple[int, float, str]:
    t_cut = cutoff_epoch_s(date, cfg.intraday_cutoff_hhmm_utc)
    blist = bars.by_key.get((sym, date))
    if not blist:
        return t_cut, px_ent, "NO_BAR"
    t_start = ((t_ent // 60) + 1) * 60
    idx = bisect.bisect_left(bars.ts_by_key[(sym, date)], t_start)
    tp: float | None = None
    if exit_mode == "TARGET_1X":
        tp = target_px
    elif exit_mode == "RUNNER_1_5X":
        tp = (
            px_ent + 1.5 * max(0.0, target_px - px_ent)
            if side == "LONG"
            else px_ent - 1.5 * max(0.0, px_ent - target_px)
        )

    ex_ts = t_cut
    ex_reason = "EOD"
    ex_px_ref: float | None = None
    for i in range(idx, len(blist)):
        bar = blist[i]
        if bar.ts_s >= t_cut:
            ex_ts = bar.ts_s
            ex_reason = "EOD"
            break
        if exit_mode != "EOD":
            if side == "LONG":
                if bar.low <= stop_px:
                    ex_ts = bar.ts_s + 60
                    ex_reason = "STOP"
                    ex_px_ref = min(bar.open, stop_px)
                    break
                if tp is not None and bar.high >= tp:
                    ex_ts = bar.ts_s + 60
                    ex_reason = "TARGET"
                    ex_px_ref = max(bar.open, tp)
                    break
            else:
                if bar.high >= stop_px:
                    ex_ts = bar.ts_s + 60
                    ex_reason = "STOP"
                    ex_px_ref = max(bar.open, stop_px)
                    break
                if tp is not None and bar.low <= tp:
                    ex_ts = bar.ts_s + 60
                    ex_reason = "TARGET"
                    ex_px_ref = min(bar.open, tp)
                    break

    q_ex = lookup_causal_quote(quotes, sym, date, ex_ts, cfg.exit_quote_max_wait_s)
    if q_ex is None:
        qlist = quotes.by_key.get((sym, date))
        if not qlist:
            return ex_ts, px_ent, "NO_Q"
        q_ex = qlist[-1]
    ex_ts = q_ex.ts_s
    slip = cfg.extra_bp_per_side / 10_000.0
    if ex_reason == "STOP" and ex_px_ref is not None:
        px_ex = (
            min(ex_px_ref, q_ex.last_bid) * (1.0 - slip)
            if side == "LONG"
            else max(ex_px_ref, q_ex.last_ask) * (1.0 + slip)
        )
    elif ex_reason == "TARGET" and tp is not None:
        px_ex = tp * (1.0 - slip) if side == "LONG" else tp * (1.0 + slip)
    else:
        px_ex = q_ex.last_bid * (1.0 - slip) if side == "LONG" else q_ex.last_ask * (1.0 + slip)
    return ex_ts, px_ex, ex_reason


class _SessionRunner:
    """Per-session strictly causal portfolio state & execution helpers."""

    def __init__(
        self,
        date: str,
        quotes: QuoteBook,
        bars: BarBook,
        cfg: SpreadStudyConfig,
        record_fills: list[FillEvent] | None = None,
    ) -> None:
        self.date = date
        self.quotes = quotes
        self.bars = bars
        self.cfg = cfg
        self.slip = cfg.extra_bp_per_side / 10_000.0
        self.short_cash_mult = cfg.short_reserve_mult - 1.0  # 150% reserve - 100% proceeds = 0.5x net free cash
        self.free_cash = cfg.capital_usd
        self.open_pos: list[dict[str, Any]] = []
        self.used_bucket_sz: dict[tuple[str, int, str], float] = defaultdict(float)
        self.used_min_vol: dict[tuple[str, int], float] = defaultdict(float)
        self.stop_cd: dict[tuple[str, str], int] = {}
        self.day_pnl = 0.0
        self.symbol_pnl: dict[str, float] = defaultdict(float)
        self.legs_committed = 0
        self.async_unwinds = 0
        self.async_unwind_pnl = 0.0
        self.total_fees = 0.0
        self.total_borrow = 0.0
        self.total_inference = 0.0
        self.peak_gross = 0.0
        self.record_fills = record_fills

    def release_closed(self, now_ts: int) -> None:
        still: list[dict[str, Any]] = []
        for pos in self.open_pos:
            if pos["ex_ts"] <= now_ts:
                self.free_cash += pos["cash_used"] + pos["pnl"]
                if pos["ex_reason"] == "STOP" and self.cfg.post_stop_cooldown_min > 0:
                    k = (pos["symbol"], pos["side"])
                    self.stop_cd[k] = max(self.stop_cd.get(k, 0), pos["ex_ts"] + self.cfg.post_stop_cooldown_min * 60)
            else:
                still.append(pos)
        self.open_pos = still

    def quote_fit(
        self,
        sym: str,
        side: str,
        cluster: str,
        t_now: int,
        stop_px: float,
        risk_usd: float,
        max_not: float | None = None,
        use_fixed_stop: bool = False,
    ) -> tuple[dict[str, Any] | None, str]:
        cap = self.cfg.name_cap_usd if max_not is None else max_not
        if len(self.open_pos) >= self.cfg.max_concurrent_positions:
            return None, "SLOTS"
        if any(pos["symbol"] == sym for pos in self.open_pos):
            return None, "DUP"
        same_cluster = sum(1 for pos in self.open_pos if pos["cluster"] == cluster and pos["side"] == side)
        if same_cluster >= self.cfg.max_same_dir_per_cluster:
            return None, "CLUSTER"
        if self.stop_cd.get((sym, side), 0) > t_now:
            return None, "COOLDOWN"
        q = lookup_causal_quote(self.quotes, sym, self.date, t_now, self.cfg.quote_max_wait_s)
        if q is None:
            return None, "NO_QUOTE"
        if q.spread_bps > self.cfg.max_spread_bps:
            return None, "WIDE_SPREAD"
        disp_raw = q.last_ask_sz if side == "LONG" else q.last_bid_sz
        disp_rem = disp_raw - self.used_bucket_sz[(sym, q.ts_s, side)]
        if disp_rem < 1.0:
            return None, "NO_DISP_SIZE"
        min_ts, pv = lookup_prev_completed_1m_vol(self.bars, sym, self.date, q.ts_s)
        vol_rem = math.floor(self.cfg.max_prev_1m_vol_frac * pv) - self.used_min_vol[(sym, min_ts)]
        if vol_rem < 1.0:
            return None, "NO_1M_VOL"
        px_ent = q.last_ask * (1.0 + self.slip) if side == "LONG" else q.last_bid * (1.0 - self.slip)
        if use_fixed_stop:
            stop_dist = px_ent * 0.0050
            eff_stop = px_ent * (1.0 - 0.0050) if side == "LONG" else px_ent * (1.0 + 0.0050)
        else:
            eff_stop = stop_px
            stop_dist = (px_ent - eff_stop) if side == "LONG" else (eff_stop - px_ent)
            if stop_dist <= 0.0 or (stop_dist / px_ent * 10_000.0) < self.cfg.min_stop_bps:
                return None, "BAD_STOP"
        cm = 1.0 if side == "LONG" else self.short_cash_mult
        shares = min(
            math.floor(risk_usd / stop_dist),
            math.floor(cap / px_ent),
            math.floor(max(0.0, self.free_cash) / (px_ent * cm)),
            math.floor(disp_rem),
            math.floor(vol_rem),
        )
        if shares < 1:
            return None, "ZERO_SHARES"
        return {"qts": q.ts_s, "mts": min_ts, "px_e": px_ent, "stop_px": eff_stop, "shares": shares, "cm": cm}, "OK"

    def commit_leg(
        self,
        sym: str,
        side: str,
        cluster: str,
        target_px: float,
        fit: dict[str, Any],
        em: str,
        forced_exit: tuple[int, float, str] | None = None,
    ) -> None:
        shares = int(fit["shares"])
        px_e = float(fit["px_e"])
        qts = int(fit["qts"])
        self.used_bucket_sz[(sym, qts, side)] += shares
        self.used_min_vol[(sym, int(fit["mts"]))] += shares
        notional = shares * px_e
        cash_used = notional * float(fit["cm"])
        self.free_cash -= cash_used
        if forced_exit is not None:
            ex_ts, px_ex, ex_reason = forced_exit
        else:
            ex_ts, px_ex, ex_reason = _simulate_leg_exit(
                self.quotes, self.bars, sym, self.date, side, qts, px_e, float(fit["stop_px"]), target_px, em, self.cfg
            )
        hold_s = max(0, ex_ts - qts)
        borrow = compute_leg_borrow_usd(shares, px_e, side, hold_s, self.cfg)
        fees = compute_leg_fees_usd(shares, px_e, side, hold_s, self.cfg)
        inf = self.cfg.inference_cost_per_call_usd
        gross_pnl = shares * ((px_ex - px_e) if side == "LONG" else (px_e - px_ex))
        net_pnl = gross_pnl - fees - inf
        self.open_pos.append(
            {
                "symbol": sym,
                "side": side,
                "cluster": cluster,
                "shares": shares,
                "notional": notional,
                "cash_used": cash_used,
                "ex_ts": ex_ts,
                "ex_reason": ex_reason,
                "pnl": net_pnl,
            }
        )
        cur_gross = sum(float(p["notional"]) for p in self.open_pos)
        if cur_gross > self.peak_gross:
            self.peak_gross = cur_gross
        self.day_pnl += net_pnl
        self.symbol_pnl[sym] += net_pnl
        self.total_fees += fees - borrow
        self.total_borrow += borrow
        self.total_inference += inf
        self.legs_committed += 1
        if self.record_fills is not None:
            self.record_fills.append(
                FillEvent(date=self.date, symbol=sym, side=side, kind="ENTRY", ts_fill=qts, px_fill=px_e, shares=shares)
            )

    def unwind_leg1(self, sym: str, side: str, fit1: dict[str, Any], t_unwind: int) -> None:
        sh = int(fit1["shares"])
        px_e = float(fit1["px_e"])
        qts = int(fit1["qts"])
        self.used_bucket_sz[(sym, qts, side)] += sh
        self.used_min_vol[(sym, int(fit1["mts"]))] += sh
        qu = lookup_causal_quote(self.quotes, sym, self.date, t_unwind, 30)
        if qu is None:
            qlist = self.quotes.by_key.get((sym, self.date))
            if not qlist:
                px_u = px_e
            elif side == "LONG":
                px_u = qlist[-1].last_bid * (1.0 - self.slip)
            else:
                px_u = qlist[-1].last_ask * (1.0 + self.slip)
            u_ts = t_unwind
        else:
            px_u = qu.last_bid * (1.0 - self.slip) if side == "LONG" else qu.last_ask * (1.0 + self.slip)
            u_ts = qu.ts_s
        hold_s = max(0, u_ts - qts)
        borrow = compute_leg_borrow_usd(sh, px_e, side, hold_s, self.cfg)
        fees = compute_leg_fees_usd(sh, px_e, side, hold_s, self.cfg)
        inf = 2.0 * self.cfg.inference_cost_per_call_usd
        u_pnl = sh * ((px_u - px_e) if side == "LONG" else (px_e - px_u)) - fees - inf
        self.day_pnl += u_pnl
        self.symbol_pnl[sym] += u_pnl
        self.free_cash += u_pnl
        self.async_unwinds += 1
        self.async_unwind_pnl += u_pnl
        self.total_fees += fees - borrow
        self.total_borrow += borrow
        self.total_inference += inf
        if self.record_fills is not None:
            self.record_fills.append(
                FillEvent(date=self.date, symbol=sym, side=side, kind="UNWIND", ts_fill=qts, px_fill=px_e, shares=sh)
            )

    def coupled_spread_exit(
        self,
        sym_l: str,
        sym_s: str,
        t_start_base: int,
        px_l0: float,
        px_s0: float,
        coupled_stop_bps: float | None,
        coupled_tp_bps: float | None,
    ) -> tuple[tuple[int, float, str], tuple[int, float, str]] | None:
        t_cut = cutoff_epoch_s(self.date, self.cfg.intraday_cutoff_hhmm_utc)
        t_start = ((t_start_base // 60) + 1) * 60
        ml = self.bars.by_ts_map.get((sym_l, self.date), {})
        ms = self.bars.by_ts_map.get((sym_s, self.date), {})
        ex_ts = t_cut
        ex_reason = "EOD"
        for t in range(t_start, t_cut + 60, 60):
            if t >= t_cut:
                ex_ts = t_cut
                break
            b1 = ml.get(t)
            b2 = ms.get(t)
            if b1 is not None and b2 is not None:
                sp_bp = ((b1.close - px_l0) / px_l0 + (px_s0 - b2.close) / px_s0) * 10_000.0
                if coupled_stop_bps is not None and sp_bp <= -coupled_stop_bps:
                    ex_ts = t + 60
                    ex_reason = "COUPLED_STOP"
                    break
                if coupled_tp_bps is not None and sp_bp >= coupled_tp_bps:
                    ex_ts = t + 60
                    ex_reason = "COUPLED_TP"
                    break
        ql1 = lookup_causal_quote(self.quotes, sym_l, self.date, ex_ts, self.cfg.exit_quote_max_wait_s)
        qs1 = lookup_causal_quote(self.quotes, sym_s, self.date, ex_ts, self.cfg.exit_quote_max_wait_s)
        if ql1 is None or qs1 is None:
            return None
        return (
            (ql1.ts_s, ql1.last_bid * (1.0 - self.slip), ex_reason),
            (qs1.ts_s, qs1.last_ask * (1.0 + self.slip), ex_reason),
        )


def simulate_portfolio_arm(
    arm: str,
    proposals: list[ProposalRecord],
    quotes: QuoteBook,
    bars: BarBook,
    *,
    mode: str,
    exit_mode: str = "EOD",
    cfg: SpreadStudyConfig = DEFAULT_CONFIG,
    dates: tuple[str, ...] = ALL_24_DATES,
    pair_win_s: int = 300,
    async_lag_s: int = 5,
    band: str | None = None,
    use_joint: bool = False,
    v54_struct: bool = False,
    morning_cutoff: int | None = None,
    same_cluster_only: bool = False,
    etf_sym: str = "QQQ",
    swap_sides: bool = False,
    coupled_stop_bps: float | None = None,
    coupled_tp_bps: float | None = None,
    permute_partner_seed: int | None = None,
    record_fills: list[FillEvent] | None = None,
    stop_after_entry_ts: int | None = None,
) -> ArmResult:
    """Run a strictly causal portfolio replay across `dates` under fixed Bayn risk limits."""
    by_d: dict[str, list[ProposalRecord]] = defaultdict(list)
    for p in proposals:
        by_d[p.date].append(p)

    rng = random.Random(permute_partner_seed) if permute_partner_seed is not None else None
    daily_pnl: dict[str, float] = {d: 0.0 for d in dates}
    symbol_pnl: dict[str, float] = defaultdict(float)
    rejection_counts: dict[str, int] = defaultdict(int)
    qqq_day_ret: dict[str, float] = {}
    pairs_filled = 0
    legs_committed = 0
    async_unwinds = 0
    async_unwind_pnl = 0.0
    total_fees = 0.0
    total_borrow = 0.0
    total_inference = 0.0
    peak_gross = 0.0

    for d in dates:
        bl_q = bars.by_key.get(("QQQ", d))
        if bl_q and bl_q[0].open > 0.0:
            qqq_day_ret[d] = (bl_q[-1].close - bl_q[0].open) / bl_q[0].open
        if d in UNKNOWN_QUOTE_DATES:
            continue

        day_all = by_d.get(d, [])
        if not day_all:
            continue

        items = [x for x in day_all if (x.joint_da if use_joint else x.strict_da)]
        if band == "70_80":
            items = [x for x in items if 0.70 <= x.p_conf < 0.80]
        if morning_cutoff is not None:
            items = [x for x in items if x.mins_open <= morning_cutoff]
        if v54_struct:
            items = [x for x in items if x.v54_struct_ok]
        items.sort(key=lambda x: (x.ts_comp, x.symbol, x.side, x.setup))

        runner = _SessionRunner(d, quotes, bars, cfg, record_fills=record_fills)
        seen: list[ProposalRecord] = []
        short_rej_pool = [x for x in day_all if x.rejected_low and x.side == "SHORT"]

        for x in items:
            t_now = x.ts_comp
            if stop_after_entry_ts is not None and t_now > stop_after_entry_ts:
                break
            runner.release_closed(t_now)

            if mode == "DIRECTIONAL":
                s1 = ("SHORT" if x.side == "LONG" else "LONG") if swap_sides else x.side
                f1, r1 = runner.quote_fit(
                    x.symbol, s1, x.cluster, t_now, x.stop_px, cfg.risk_cap_usd, use_fixed_stop=swap_sides
                )
                if f1 is None:
                    rejection_counts[r1] += 1
                    continue
                runner.commit_leg(x.symbol, s1, x.cluster, x.target_px, f1, exit_mode)

            elif mode == "ETF_HEDGE":
                if len(runner.open_pos) > cfg.max_concurrent_positions - 2:
                    rejection_counts["SLOTS"] += 1
                    continue
                s1 = x.side
                s2 = "SHORT" if s1 == "LONG" else "LONG"
                f1, r1 = runner.quote_fit(x.symbol, s1, x.cluster, t_now, x.stop_px, cfg.risk_cap_usd * 0.5)
                if f1 is None:
                    rejection_counts[r1] += 1
                    continue
                etf_cluster = CLUSTER_BY_SYMBOL.get(etf_sym, "BROAD_INDEX")
                f2_pre, r2_pre = runner.quote_fit(
                    etf_sym,
                    s2,
                    etf_cluster,
                    t_now,
                    0.0,
                    cfg.risk_cap_usd * 0.5,
                    max_not=f1["shares"] * f1["px_e"],
                    use_fixed_stop=True,
                )
                if f2_pre is None:
                    rejection_counts[f"LEG2_PRE_{r2_pre}"] += 1
                    continue
                m_not = min(f1["shares"] * f1["px_e"], f2_pre["shares"] * f2_pre["px_e"])
                f1["shares"] = math.floor(m_not / f1["px_e"])
                if f1["shares"] < 1:
                    rejection_counts["ZERO_SHARES"] += 1
                    continue
                t2 = int(f1["qts"]) + async_lag_s
                if async_lag_s == 0:
                    f2, r2 = f2_pre, "OK"
                else:
                    f2, r2 = runner.quote_fit(
                        etf_sym,
                        s2,
                        etf_cluster,
                        t2,
                        0.0,
                        cfg.risk_cap_usd * 0.5,
                        max_not=f1["shares"] * f1["px_e"],
                        use_fixed_stop=True,
                    )
                if f2 is None:
                    rejection_counts[f"LEG2_ASYNC_{r2}"] += 1
                    runner.unwind_leg1(x.symbol, s1, f1, t2)
                    continue
                f2["shares"] = min(f2["shares"], math.floor((f1["shares"] * f1["px_e"]) / f2["px_e"]))
                if f2["shares"] < 1:
                    rejection_counts["LEG2_ASYNC_ZERO_SHARES"] += 1
                    runner.unwind_leg1(x.symbol, s1, f1, t2)
                    continue
                runner.commit_leg(x.symbol, s1, x.cluster, x.target_px, f1, exit_mode)
                runner.commit_leg(etf_sym, s2, etf_cluster, f2["px_e"], f2, "EOD")
                pairs_filled += 1

            elif mode in ("OPPOSING_PAIR", "COUPLED_SPREAD"):
                cands = [
                    p
                    for p in seen
                    if p.side != x.side
                    and p.symbol != x.symbol
                    and abs(x.ts_src - p.ts_src) <= pair_win_s
                    and (not same_cluster_only or p.cluster == x.cluster)
                ]
                seen.append(x)
                if not cands:
                    continue
                if len(runner.open_pos) > cfg.max_concurrent_positions - 2:
                    rejection_counts["SLOTS"] += 1
                    continue
                if rng is not None:
                    partner = rng.choice(cands)
                else:
                    partner = max(cands, key=lambda p: (-abs(x.ts_src - p.ts_src), min(p.p_conf, x.p_conf)))
                l1, l2 = (x, partner) if x.side == "LONG" else (partner, x)
                s1 = "SHORT" if swap_sides else "LONG"
                s2 = "LONG" if swap_sides else "SHORT"
                fixed_st = swap_sides or mode == "COUPLED_SPREAD"
                f1, r1 = runner.quote_fit(
                    l1.symbol, s1, l1.cluster, t_now, l1.stop_px, cfg.risk_cap_usd * 0.5, use_fixed_stop=fixed_st
                )
                if f1 is None:
                    rejection_counts[r1] += 1
                    continue
                f2_pre, r2_pre = runner.quote_fit(
                    l2.symbol, s2, l2.cluster, t_now, l2.stop_px, cfg.risk_cap_usd * 0.5, use_fixed_stop=fixed_st
                )
                if f2_pre is None:
                    rejection_counts[f"LEG2_PRE_{r2_pre}"] += 1
                    continue
                m_not = min(f1["shares"] * f1["px_e"], f2_pre["shares"] * f2_pre["px_e"])
                f1["shares"] = math.floor(m_not / f1["px_e"])
                if f1["shares"] < 1:
                    rejection_counts["ZERO_SHARES"] += 1
                    continue
                t2 = int(f1["qts"]) + async_lag_s
                if async_lag_s == 0:
                    f2, r2 = f2_pre, "OK"
                else:
                    f2, r2 = runner.quote_fit(
                        l2.symbol,
                        s2,
                        l2.cluster,
                        t2,
                        l2.stop_px,
                        cfg.risk_cap_usd * 0.5,
                        max_not=f1["shares"] * f1["px_e"],
                        use_fixed_stop=fixed_st,
                    )
                if f2 is None:
                    rejection_counts[f"LEG2_ASYNC_{r2}"] += 1
                    runner.unwind_leg1(l1.symbol, s1, f1, t2)
                    continue
                f2["shares"] = min(f2["shares"], math.floor((f1["shares"] * f1["px_e"]) / f2["px_e"]))
                if f2["shares"] < 1:
                    rejection_counts["LEG2_ASYNC_ZERO_SHARES"] += 1
                    runner.unwind_leg1(l1.symbol, s1, f1, t2)
                    continue
                forced1: tuple[int, float, str] | None = None
                forced2: tuple[int, float, str] | None = None
                if mode == "COUPLED_SPREAD":
                    ex_pair = runner.coupled_spread_exit(
                        l1.symbol,
                        l2.symbol,
                        max(int(f1["qts"]), int(f2["qts"])),
                        float(f1["px_e"]),
                        float(f2["px_e"]),
                        coupled_stop_bps,
                        coupled_tp_bps,
                    )
                    if ex_pair is None:
                        rejection_counts["NO_COUPLED_EXIT"] += 1
                        runner.unwind_leg1(l1.symbol, s1, f1, t2)
                        continue
                    forced1, forced2 = ex_pair
                runner.commit_leg(l1.symbol, s1, l1.cluster, l1.target_px, f1, exit_mode, forced_exit=forced1)
                runner.commit_leg(l2.symbol, s2, l2.cluster, l2.target_px, f2, exit_mode, forced_exit=forced2)
                pairs_filled += 1

            elif mode == "SHORT_APP_VS_REJ":
                if x.side != "SHORT":
                    continue
                if len(runner.open_pos) > cfg.max_concurrent_positions - 2:
                    rejection_counts["SLOTS"] += 1
                    continue
                cands_r = [
                    r for r in short_rej_pool if r.symbol != x.symbol and r.ts_src == x.ts_src and r.ts_comp <= t_now
                ]
                if not cands_r:
                    continue
                rej_leg = min(cands_r, key=lambda c: c.p_conf)
                f1, r1 = runner.quote_fit(
                    x.symbol, "SHORT", x.cluster, t_now, x.stop_px, cfg.risk_cap_usd * 0.5, use_fixed_stop=True
                )
                if f1 is None:
                    rejection_counts[r1] += 1
                    continue
                f2_pre, r2_pre = runner.quote_fit(
                    rej_leg.symbol,
                    "LONG",
                    rej_leg.cluster,
                    t_now,
                    rej_leg.stop_px,
                    cfg.risk_cap_usd * 0.5,
                    use_fixed_stop=True,
                )
                if f2_pre is None:
                    rejection_counts[f"LEG2_PRE_{r2_pre}"] += 1
                    continue
                m_not = min(f1["shares"] * f1["px_e"], f2_pre["shares"] * f2_pre["px_e"])
                f1["shares"] = math.floor(m_not / f1["px_e"])
                if f1["shares"] < 1:
                    rejection_counts["ZERO_SHARES"] += 1
                    continue
                t2 = int(f1["qts"]) + async_lag_s
                if async_lag_s == 0:
                    f2, r2 = f2_pre, "OK"
                else:
                    f2, r2 = runner.quote_fit(
                        rej_leg.symbol,
                        "LONG",
                        rej_leg.cluster,
                        t2,
                        rej_leg.stop_px,
                        cfg.risk_cap_usd * 0.5,
                        max_not=f1["shares"] * f1["px_e"],
                        use_fixed_stop=True,
                    )
                if f2 is None:
                    rejection_counts[f"LEG2_ASYNC_{r2}"] += 1
                    runner.unwind_leg1(x.symbol, "SHORT", f1, t2)
                    continue
                f2["shares"] = min(f2["shares"], math.floor((f1["shares"] * f1["px_e"]) / f2["px_e"]))
                if f2["shares"] < 1:
                    rejection_counts["LEG2_ASYNC_ZERO_SHARES"] += 1
                    runner.unwind_leg1(x.symbol, "SHORT", f1, t2)
                    continue
                runner.commit_leg(x.symbol, "SHORT", x.cluster, x.target_px, f1, "EOD")
                runner.commit_leg(rej_leg.symbol, "LONG", rej_leg.cluster, rej_leg.target_px, f2, "EOD")
                pairs_filled += 1
            else:
                raise ValueError(f"Unknown mode: {mode}")

        daily_pnl[d] = runner.day_pnl
        for sym, val in runner.symbol_pnl.items():
            symbol_pnl[sym] += val
        legs_committed += runner.legs_committed
        async_unwinds += runner.async_unwinds
        async_unwind_pnl += runner.async_unwind_pnl
        total_fees += runner.total_fees
        total_borrow += runner.total_borrow
        total_inference += runner.total_inference
        peak_gross = max(peak_gross, runner.peak_gross)

    vals = [daily_pnl[d] for d in dates]
    n_days = len(dates)
    known_vals = [daily_pnl[d] for d in dates if d not in UNKNOWN_QUOTE_DATES]
    mean_24 = sum(vals) / n_days if n_days else 0.0
    mean_23 = sum(known_vals) / len(known_vals) if known_vals else 0.0
    nov_dates = [d for d in dates if d < "2026-12-01"]
    dec_dates = [d for d in dates if d >= "2026-12-01"]
    nov_mean = sum(daily_pnl[d] for d in nov_dates) / len(nov_dates) if nov_dates else 0.0
    dec_mean = sum(daily_pnl[d] for d in dec_dates) / len(dec_dates) if dec_dates else 0.0
    std_24 = math.sqrt(sum((v - mean_24) ** 2 for v in vals) / (n_days - 1)) if n_days > 1 else 0.0
    sharpe = (mean_24 / std_24 * math.sqrt(252.0)) if std_24 > 0.0 else 0.0

    eq = 0.0
    peak = 0.0
    max_dd = 0.0
    for v in vals:
        eq += v
        peak = max(peak, eq)
        max_dd = max(max_dd, peak - eq)

    top3 = sum(sorted(vals, reverse=True)[:3])
    ex_top3 = (sum(vals) - top3) / n_days if n_days else 0.0

    if symbol_pnl:
        tot_sum = sum(vals)
        min_sym, min_val = max(symbol_pnl.items(), key=lambda kv: kv[1])
        min_loso = (tot_sum - min_val) / n_days if n_days else 0.0
    else:
        min_sym, min_loso = "", 0.0

    xs = [daily_pnl[d] for d in dates if d in qqq_day_ret and d not in UNKNOWN_QUOTE_DATES]
    ys = [qqq_day_ret[d] for d in dates if d in qqq_day_ret and d not in UNKNOWN_QUOTE_DATES]
    corr_qqq = 0.0
    if len(xs) >= 2:
        mx = sum(xs) / len(xs)
        my = sum(ys) / len(ys)
        cov = sum((a - mx) * (b - my) for a, b in zip(xs, ys, strict=True))
        vx = math.sqrt(sum((a - mx) ** 2 for a in xs))
        vy = math.sqrt(sum((b - my) ** 2 for b in ys))
        corr_qqq = cov / (vx * vy) if vx > 0.0 and vy > 0.0 else 0.0

    attempts = pairs_filled + async_unwinds
    unwind_rate = (async_unwinds / attempts) if attempts > 0 else 0.0
    pos_days = sum(1 for v in vals if v > 0.0)
    neg_days = sum(1 for v in vals if v < 0.0)

    return ArmResult(
        arm=arm,
        mode=mode,
        exit_mode=exit_mode,
        extra_bp_per_side=cfg.extra_bp_per_side,
        borrow_annual_bps=cfg.borrow_annual_bps,
        mean_24d_usd=round(mean_24, 2),
        mean_23d_known_usd=round(mean_23, 2),
        nov_10d_mean_usd=round(nov_mean, 2),
        dec_14d_mean_usd=round(dec_mean, 2),
        ex_top3_24d_usd=round(ex_top3, 2),
        min_loso_24d_usd=round(min_loso, 2),
        min_loso_symbol=min_sym,
        sharpe_24d=round(sharpe, 2),
        max_drawdown_usd=round(max_dd, 2),
        corr_qqq=round(corr_qqq, 3),
        pos_days=pos_days,
        neg_days=neg_days,
        idle_or_unknown_days=n_days - pos_days - neg_days,
        pairs_filled=pairs_filled,
        legs_committed=legs_committed,
        async_unwinds=async_unwinds,
        async_unwind_rate=round(unwind_rate, 4),
        async_unwind_pnl_usd=round(async_unwind_pnl, 2),
        total_fees_usd=round(total_fees, 2),
        total_borrow_usd=round(total_borrow, 2),
        total_inference_usd=round(total_inference, 2),
        peak_gross_usd=round(peak_gross, 2),
        daily_pnl_usd={d: round(v, 2) for d, v in daily_pnl.items()},
        symbol_pnl_usd={k: round(v, 2) for k, v in sorted(symbol_pnl.items())},
        rejection_counts=dict(sorted(rejection_counts.items())),
    )


def verify_future_mutation_causality(
    proposals: list[ProposalRecord],
    quotes: QuoteBook,
    bars: BarBook,
    cutoff_ts_s: int,
    *,
    mode: str = "OPPOSING_PAIR",
    pair_win_s: int = 300,
    async_lag_s: int = 5,
    cfg: SpreadStudyConfig = DEFAULT_CONFIG,
    dates: tuple[str, ...] = ALL_24_DATES,
) -> bool:
    """Mutate all quotes & bars strictly after `cutoff_ts_s` and verify earlier fills are identical."""
    fills_orig: list[FillEvent] = []
    simulate_portfolio_arm(
        "CAUSALITY_ORIG",
        proposals,
        quotes,
        bars,
        mode=mode,
        pair_win_s=pair_win_s,
        async_lag_s=async_lag_s,
        cfg=cfg,
        dates=dates,
        record_fills=fills_orig,
        stop_after_entry_ts=cutoff_ts_s,
    )

    mut_quotes_raw: dict[tuple[str, str], list[Quote5s]] = {}
    for k, qlist in quotes.by_key.items():
        mut_quotes_raw[k] = [
            q
            if q.ts_s <= cutoff_ts_s
            else Quote5s(
                ts_s=q.ts_s, last_bid=q.last_bid * 3.0, last_ask=q.last_ask * 3.0, last_bid_sz=0.0, last_ask_sz=0.0
            )
            for q in qlist
        ]
    mut_bars_raw: dict[tuple[str, str], list[Bar1m]] = {}
    for k, blist in bars.by_key.items():
        mut_bars_raw[k] = [
            b
            if b.ts_s + 60 <= cutoff_ts_s
            else Bar1m(
                ts_s=b.ts_s, open=b.open * 3.0, high=b.high * 3.0, low=b.low * 0.2, close=b.close * 3.0, volume=0.0
            )
            for b in blist
        ]

    fills_mut: list[FillEvent] = []
    simulate_portfolio_arm(
        "CAUSALITY_MUT",
        proposals,
        QuoteBook.from_records(mut_quotes_raw),
        BarBook.from_records(mut_bars_raw),
        mode=mode,
        pair_win_s=pair_win_s,
        async_lag_s=async_lag_s,
        cfg=cfg,
        dates=dates,
        record_fills=fills_mut,
        stop_after_entry_ts=cutoff_ts_s,
    )
    return fills_orig == fills_mut


def _format_proof_txt(payload: dict[str, Any]) -> str:
    unk = sorted(UNKNOWN_QUOTE_DATES)
    idle = sorted(IDLE_ZERO_RECEIPT_DATES)
    lines = [
        "BAYN JEV WAVE 2 — OPPOSING RELATIVE-VALUE SPREADS PROOF",
        f"VERDICT: {payload['verdict']}",
        f"CAPITAL_USD: {payload['config']['capital_usd']:.2f}",
        f"DATES: {payload['denominator_days']} ({payload['known_quote_days']} quote-covered, "
        f"{unk} unknown, {idle} idle)",
        f"FUTURE_MUTATION_CAUSALITY_OK: {payload['causality_check']['future_mutation_invariant']}",
        "",
        "=== VAULT SHA-256 DIGESTS ===",
    ]
    for k, v in sorted(payload["vault_digests"].items()):
        lines.append(f"  {k}: {v}")
    cov = payload["coverage_and_alignment"]
    env = payload["ex_post_dispersion_envelope"]
    s_env = env["strict_da"]
    j_env = env["joint_da"]
    a_s = cov["alignment_strict_da"]
    a_v = cov["alignment_v55_filtered"]
    lines.extend(
        [
            "",
            "=== COVERAGE & ALIGNMENT ===",
            f"  Strict DA (>=0.70 both): {cov['strict_da_count']} "
            f"(L={cov['strict_da_long']}, S={cov['strict_da_short']}, "
            f"{cov['strict_da_unique_symbols']} syms, "
            f"{cov['strict_da_same_symbol_dual_conflicts']} same-sym conflicts)",
            f"  Strict DA 0s pairs: {a_s['0s']['pairs']} across {a_s['0s']['days']}/24 dates",
            f"  Strict DA <=5m pairs: {a_s['300s']['pairs']} across {a_s['300s']['days']}/24 dates",
            f"  v55 filtered 0s pairs: {a_v['0s']['pairs']} across {a_v['0s']['days']}/24 dates",
            f"  v55 filtered <=5m pairs: {a_v['300s']['pairs']} across {a_v['300s']['days']}/24 dates",
            "",
            "=== EX-POST 1-PAIR/DAY DISPERSION CEILING ($36k/leg, disp+25% 1m vol) ===",
            f"  Strict DA: 0s_mid=${s_env['best_1pair_0s_mid_usd_per_day']:.2f}/d | "
            f"5m_mid=${s_env['best_1pair_5m_mid_usd_per_day']:.2f}/d | "
            f"5m_net=${s_env['best_1pair_5m_net_usd_per_day']:.2f}/d",
            f"  Joint DA : 0s_mid=${j_env['best_1pair_0s_mid_usd_per_day']:.2f}/d | "
            f"5m_mid=${j_env['best_1pair_5m_mid_usd_per_day']:.2f}/d | "
            f"5m_net=${j_env['best_1pair_5m_net_usd_per_day']:.2f}/d",
            "",
            "=== ARMS (24-DAY DENOMINATOR, FIXED $93,005.28) ===",
        ]
    )
    for r in payload["arms"]:
        unw_pct = r["async_unwind_rate"] * 100
        lines.append(
            f"  {r['arm']:38s} | 24d:${r['mean_24d_usd']:+7.2f}/d "
            f"(Nov:${r['nov_10d_mean_usd']:+6.2f}, Dec:${r['dec_14d_mean_usd']:+6.2f}) "
            f"| exT3:${r['ex_top3_24d_usd']:+7.2f} "
            f"| LOSO:${r['min_loso_24d_usd']:+7.2f}({r['min_loso_symbol']}) "
            f"| SR:{r['sharpe_24d']:+5.2f} | DD:${r['max_drawdown_usd']:6.2f} "
            f"| p:{r['pairs_filled']:3d} unw:{r['async_unwinds']:2d}({unw_pct:4.1f}%)"
        )
    return "\n".join(lines) + "\n"


def run_full_study(vault_root: Path, out_dir: Path, cfg: SpreadStudyConfig = DEFAULT_CONFIG) -> dict[str, Any]:
    """Execute the complete opposing Jev spread evaluation and write reproducible outputs."""
    vault_digests = verify_vault_digests(vault_root)
    proposals = load_proposals(vault_root / "jev-compound-v1" / "live-pg" / "jev_completed_receipts.tsv.gz")
    bars = load_bars_1m(vault_root / "jev-compound-v1" / "live-ch" / "iex_1m_bars_20260824_20261218.tsv.gz")
    quotes = load_quotes_5s(vault_root / "jev-hft-pack-v1" / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz")

    coverage = compute_coverage_and_alignment(proposals, ALL_24_DATES)
    beta_attr = compute_beta_attribution(proposals, bars)
    envelope = compute_ex_post_dispersion_envelope(proposals, quotes, bars, ALL_24_DATES, cfg)

    cfg_3bp = SpreadStudyConfig(**{**asdict(cfg), "extra_bp_per_side": 3.0})
    cfg_5bp = SpreadStudyConfig(**{**asdict(cfg), "extra_bp_per_side": 5.0})
    cfg_borrow300 = SpreadStudyConfig(**{**asdict(cfg), "borrow_annual_bps": 300.0})

    arms: list[ArmResult] = [
        # Matched baselines & ETF hedge contrast
        simulate_portfolio_arm(
            "DIR_ALL_DA_V54_RUNNER_2BP",
            proposals,
            quotes,
            bars,
            mode="DIRECTIONAL",
            exit_mode="RUNNER_1_5X",
            v54_struct=True,
            morning_cutoff=150,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "DIR_BAND7080_V54_RUNNER_2BP",
            proposals,
            quotes,
            bars,
            mode="DIRECTIONAL",
            exit_mode="RUNNER_1_5X",
            band="70_80",
            v54_struct=True,
            morning_cutoff=150,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "ETF_QQQ_ALL_DA_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="ETF_HEDGE",
            exit_mode="EOD",
            async_lag_s=5,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "ETF_QQQ_BAND7080_RUNNER_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="ETF_HEDGE",
            exit_mode="RUNNER_1_5X",
            band="70_80",
            async_lag_s=5,
            cfg=cfg,
        ),
        # Core opposing Jev-approved pair arms
        simulate_portfolio_arm(
            "PAIR_ALL_DA_0S_EOD_SYNC0S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=0,
            async_lag_s=0,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_ALL_DA_0S_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=0,
            async_lag_s=5,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_ALL_DA_5M_EOD_SYNC0S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=0,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_ALL_DA_5M_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_ALL_DA_5M_EOD_ASYNC60S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=60,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_ALL_DA_5M_SAMECLUST_EOD_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            same_cluster_only=True,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_ALL_DA_5M_V54_RUNNER_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="RUNNER_1_5X",
            pair_win_s=300,
            async_lag_s=5,
            v54_struct=True,
            morning_cutoff=150,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_BAND7080_5M_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            band="70_80",
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_BAND7080_5M_RUNNER_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="RUNNER_1_5X",
            pair_win_s=300,
            async_lag_s=5,
            band="70_80",
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "PAIR_JOINT_5M_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            use_joint=True,
            cfg=cfg,
        ),
        # Pivots tested and falsified
        simulate_portfolio_arm(
            "COUPLED_ALL_DA_5M_S50_T100_2BP",
            proposals,
            quotes,
            bars,
            mode="COUPLED_SPREAD",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            coupled_stop_bps=50.0,
            coupled_tp_bps=100.0,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "COUPLED_BAND7080_5M_S50_NOTP_2BP",
            proposals,
            quotes,
            bars,
            mode="COUPLED_SPREAD",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            band="70_80",
            coupled_stop_bps=50.0,
            coupled_tp_bps=None,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "SHORT_APP_VS_REJ_0S_EOD_2BP",
            proposals,
            quotes,
            bars,
            mode="SHORT_APP_VS_REJ",
            exit_mode="EOD",
            async_lag_s=5,
            cfg=cfg,
        ),
        # Negative controls
        simulate_portfolio_arm(
            "NEG_SWAP_SIDES_0S_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=0,
            async_lag_s=5,
            swap_sides=True,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "NEG_SWAP_SIDES_5M_EOD_ASYNC5S_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            swap_sides=True,
            cfg=cfg,
        ),
        simulate_portfolio_arm(
            "NEG_PERM_PARTNER_5M_EOD_2BP",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            permute_partner_seed=42,
            cfg=cfg,
        ),
        # Cost & borrow stress tests
        simulate_portfolio_arm(
            "STRESS_3BP_PAIR_ALL_DA_5M_EOD",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            cfg=cfg_3bp,
        ),
        simulate_portfolio_arm(
            "STRESS_5BP_PAIR_ALL_DA_5M_EOD",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            cfg=cfg_5bp,
        ),
        simulate_portfolio_arm(
            "STRESS_BORROW300_PAIR_ALL_DA_5M_EOD",
            proposals,
            quotes,
            bars,
            mode="OPPOSING_PAIR",
            exit_mode="EOD",
            pair_win_s=300,
            async_lag_s=5,
            cfg=cfg_borrow300,
        ),
        simulate_portfolio_arm(
            "STRESS_3BP_SHORT_APP_VS_REJ_0S",
            proposals,
            quotes,
            bars,
            mode="SHORT_APP_VS_REJ",
            exit_mode="EOD",
            async_lag_s=5,
            cfg=cfg_3bp,
        ),
        simulate_portfolio_arm(
            "STRESS_5BP_SHORT_APP_VS_REJ_0S",
            proposals,
            quotes,
            bars,
            mode="SHORT_APP_VS_REJ",
            exit_mode="EOD",
            async_lag_s=5,
            cfg=cfg_5bp,
        ),
    ]

    arm_map = {a.arm: a for a in arms}
    causality_cutoff = parse_iso_utc_s("2026-11-18T16:30:00Z")
    causality_ok = verify_future_mutation_causality(
        proposals,
        quotes,
        bars,
        causality_cutoff,
        mode="OPPOSING_PAIR",
        pair_win_s=300,
        async_lag_s=5,
        cfg=cfg,
        dates=ALL_24_DATES,
    )
    if not causality_ok:
        raise RuntimeError("Future-mutation causality invariant FAILED")

    paired_deltas = {
        "pair_0s_async5s_minus_neg_swap_0s_usd_per_day": round(
            arm_map["PAIR_ALL_DA_0S_EOD_ASYNC5S_2BP"].mean_24d_usd
            - arm_map["NEG_SWAP_SIDES_0S_EOD_ASYNC5S_2BP"].mean_24d_usd,
            2,
        ),
        "pair_5m_async5s_minus_dir_all_v54_usd_per_day": round(
            arm_map["PAIR_ALL_DA_5M_EOD_ASYNC5S_2BP"].mean_24d_usd - arm_map["DIR_ALL_DA_V54_RUNNER_2BP"].mean_24d_usd,
            2,
        ),
        "pair_band7080_minus_dir_band7080_usd_per_day": round(
            arm_map["PAIR_BAND7080_5M_RUNNER_ASYNC5S_2BP"].mean_24d_usd
            - arm_map["DIR_BAND7080_V54_RUNNER_2BP"].mean_24d_usd,
            2,
        ),
        "pair_5m_async5s_minus_etf_qqq_usd_per_day": round(
            arm_map["PAIR_ALL_DA_5M_EOD_ASYNC5S_2BP"].mean_24d_usd
            - arm_map["ETF_QQQ_ALL_DA_EOD_ASYNC5S_2BP"].mean_24d_usd,
            2,
        ),
    }

    payload: dict[str, Any] = {
        "schema_version": "bayn.jev-opposing-spread-study.v1",
        "verdict": "NO_PROMOTION",
        "development_data_only": True,
        "config": asdict(cfg),
        "denominator_days": len(ALL_24_DATES),
        "known_quote_days": len(ALL_24_DATES) - len(UNKNOWN_QUOTE_DATES),
        "unknown_quote_dates": sorted(UNKNOWN_QUOTE_DATES),
        "idle_zero_receipt_dates": sorted(IDLE_ZERO_RECEIPT_DATES),
        "vault_digests": vault_digests,
        "coverage_and_alignment": coverage,
        "beta_attribution": beta_attr,
        "ex_post_dispersion_envelope": envelope,
        "paired_deltas": paired_deltas,
        "causality_check": {
            "cutoff_utc": "2026-11-18T16:30:00Z",
            "future_mutation_invariant": causality_ok,
        },
        "arms": [asdict(a) for a in arms],
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    results_json = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    (out_dir / "study_results.json").write_text(results_json, encoding="utf-8")
    (out_dir / "jev-proof.txt").write_text(_format_proof_txt(payload), encoding="utf-8")

    base_arm = arm_map["DIR_ALL_DA_V54_RUNNER_2BP"]
    cand_arm = arm_map["PAIR_ALL_DA_5M_EOD_ASYNC5S_2BP"]
    metrics = {
        "arm": "jevspread",
        "branch": "codex/bayn-w2-1226-jevspread",
        "commitSha": None,
        "prNumber": None,
        "verdict": "NO_PROMOTION",
        "category": "relative-value-opposing-jev-spreads",
        "baselineDailyUsd": base_arm.mean_24d_usd,
        "candidateDailyUsd": cand_arm.mean_24d_usd,
        "deltaDailyUsd": round(cand_arm.mean_24d_usd - base_arm.mean_24d_usd, 2),
        "sharpe": cand_arm.sharpe_24d,
        "maxDrawdownUsd": cand_arm.max_drawdown_usd,
        "winRate": round(cand_arm.pos_days / len(ALL_24_DATES), 4),
        "minLosoUsd": cand_arm.min_loso_24d_usd,
        "costStressBps": {
            "2": cand_arm.mean_24d_usd,
            "3": arm_map["STRESS_3BP_PAIR_ALL_DA_5M_EOD"].mean_24d_usd,
            "5": arm_map["STRESS_5BP_PAIR_ALL_DA_5M_EOD"].mean_24d_usd,
        },
        "regimeSplits": {
            "nov10dUsdPerDay": cand_arm.nov_10d_mean_usd,
            "dec14dUsdPerDay": cand_arm.dec_14d_mean_usd,
            "exTop3UsdPerDay": cand_arm.ex_top3_24d_usd,
        },
        "reliabilityImpact": "none (research-only falsification; zero production changes)",
        "nextCompoundingStep": (
            "Do NOT pair opposing single-stock Jev proposals on IEX; unlock SIP/NBBO live quotes "
            "and richer independent catalyst inputs to pursue >$1,000/day."
        ),
    }
    (out_dir / "jev-metrics.json").write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return payload


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal opposing Jev relative-value spread evaluator.")
    parser.add_argument("--vault-root", type=Path, required=True, help="Path to /var/cache/agents-shared/bayn")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory outside checkout")
    args = parser.parse_args(argv)
    payload = run_full_study(args.vault_root, args.out_dir)
    ok = payload["causality_check"]["future_mutation_invariant"]
    print(f"VERDICT={payload['verdict']} CAUSALITY_OK={ok} ARMS={len(payload['arms'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
