"""Reusable causal friction, v50 protective mechanics, and 1m cross-resolution falsification suite.

Operates on any signal module conforming to ``bayn_research.intraday.one_slot_replay``.
Reuses the single shared replay engine and its exact entry/exit/BE30/collar primitives
with zero duplicate simulators and zero parameter retuning.

External pending-PR signal modules can be loaded dynamically via ``--signal-file``
without copying them into the repository. All outputs are written strictly outside
the Git checkout and verified by SHA-256 readback. Development diagnostics only.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import importlib.util
import json
import math
import sys
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict
from pathlib import Path
from typing import Any

import numpy as np

from .one_slot_replay import (
    JEV_EQUITY_SYMBOLS,
    CompactPanel,
    OneSlotReplayConfig,
    SessionView,
    SignalGenerator,
    SignalProposal,
    _annualized_sharpe,
    _evaluate_exit_on_bar,
    _is_valid_bar,
    _make_session_view,
    _max_drawdown,
    _OpenPosition,
    _resolve_entry_fill,
    _tighten_stop_causally,
    load_compact_panel,
    run_one_slot_replay,
    v50_protective_replay_config,
    verify_one_slot_causality,
)

DEFAULT_STRESS_BPS: tuple[float, ...] = (0.0, 1.0, 2.0, 3.0, 5.0, 7.5, 10.0, 15.0, 20.0)
HOLD_TIME_SWEEP_MINUTES: tuple[int | None, ...] = (15, 30, 45, 60, 90, None)
DISCOVERY_END_DATE = "2021-06-30"
VALIDATION_START_DATE = "2021-07-01"
DEFAULT_BOOTSTRAP_DRAWS = 2_000
DEFAULT_BOOTSTRAP_BLOCK = 5
DEFAULT_BOOTSTRAP_SEED = 20_261_220
_TRADING_DAYS_PER_YEAR = 252
_ROUND_EPS = 1e-12

_ANALYTICS_SCENARIOS: tuple[str, ...] = (
    "baseline_5m_v50_sizing",
    "causal_sizing_5m",
    "v50_be30_hold",
    "v50_be30_retrace_close",
    "v50_entry_limit_5bp",
    "v50_full_protective",
    "v50_full_retrace_close",
    "v50_full_latency_plus_1bar_5m",
)

_KEY_RARE_DAY_SCENARIOS: tuple[str, ...] = (
    "baseline_5m_v50_sizing",
    "causal_sizing_5m",
    "v50_be30_hold",
    "v50_be30_retrace_close",
    "v50_entry_limit_5bp",
    "v50_full_protective",
    "v50_full_retrace_close",
    "adverse_fill_mid_v50_full",
    "latency_plus_1bar_5m_legacy_sizing",
    "latency_plus_1bar_5m_causal",
    "v50_full_latency_plus_1bar_5m",
)


def _canonical_json(obj: Any) -> bytes:
    return (json.dumps(obj, sort_keys=True, indent=2, allow_nan=False) + "\n").encode("utf-8")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _round_or_none(value: float | None, digits: int = 6) -> float | None:
    if value is None or not math.isfinite(value):
        return None
    return round(float(value), digits)


def _find_git_root(path: Path) -> Path | None:
    resolved = path.resolve()
    candidates = (resolved, *resolved.parents)
    for candidate in candidates:
        if (candidate / ".git").exists():
            return candidate
    return None


def _write_verified_outputs(output_dir: Path, files: Mapping[str, bytes]) -> dict[str, str]:
    """Write artifacts outside any Git checkout and verify SHA-256 on disk readback."""
    resolved_dir = output_dir.resolve()
    git_root = _find_git_root(resolved_dir)
    if git_root is not None:
        raise PermissionError(
            f"refusing to write run outputs inside Git checkout {git_root}; choose a private path outside the repo"
        )
    resolved_dir.mkdir(parents=True, exist_ok=True)
    digests: dict[str, str] = {}
    for name, payload in sorted(files.items()):
        target = resolved_dir / name
        expected = _sha256_bytes(payload)
        target.write_bytes(payload)
        actual = _sha256_bytes(target.read_bytes())
        if actual != expected:
            raise RuntimeError(f"SHA-256 readback mismatch for {target}: expected {expected}, got {actual}")
        digests[name] = actual

    sums_lines = [f"{digests[name]}  {name}" for name in sorted(digests)]
    sums_bytes = ("\n".join(sums_lines) + "\n").encode("utf-8")
    sums_path = resolved_dir / "SHA256SUMS.txt"
    expected_sums = _sha256_bytes(sums_bytes)
    sums_path.write_bytes(sums_bytes)
    actual_sums = _sha256_bytes(sums_path.read_bytes())
    if actual_sums != expected_sums:
        raise RuntimeError(f"SHA-256 readback mismatch for {sums_path}")
    digests["SHA256SUMS.txt"] = actual_sums
    return digests


def _load_signal_spec(
    *,
    signal_module: str | None,
    signal_file: str | None,
    signal_factory: str,
) -> tuple[Callable[[], SignalGenerator], dict[str, Any]]:
    """Dynamically load a signal factory from an installed module or an external file (never copied into repo)."""
    if (signal_module is None) == (signal_file is None):
        raise ValueError("pass exactly one of --signal-module or --signal-file")

    if signal_file is not None:
        path = Path(signal_file).resolve()
        if not path.is_file():
            raise FileNotFoundError(f"signal file not found: {path}")
        source_sha = _sha256_bytes(path.read_bytes())
        mod_name = f"bayn_research.intraday._overlay_{path.stem}"
        spec = importlib.util.spec_from_file_location(mod_name, path)
        if spec is None or spec.loader is None:
            raise ImportError(f"could not create module spec for {path}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = module
        spec.loader.exec_module(module)
        source_meta: dict[str, Any] = {
            "source_kind": "external_file_overlay",
            "signal_file_name": path.name,
            "signal_file_sha256": source_sha,
            "signal_factory": signal_factory,
        }
    else:
        assert signal_module is not None
        module = importlib.import_module(signal_module)
        source_meta = {
            "source_kind": "module",
            "signal_module": signal_module,
            "signal_factory": signal_factory,
        }

    factory = getattr(module, signal_factory, None)
    if not callable(factory):
        raise AttributeError(f"signal factory {signal_factory!r} not found or not callable")

    default_cfg = getattr(module, "DEFAULT_CONFIG", None)
    rules_hash_val = getattr(module, "RULES_HASH", None)
    strategy_name = getattr(default_cfg, "schema_version", source_meta.get("signal_module", signal_factory))
    rules_hash = (
        str(rules_hash_val)
        if isinstance(rules_hash_val, str)
        else _sha256_bytes(json.dumps(source_meta, sort_keys=True).encode("utf-8"))
    )
    source_meta["strategy_name"] = str(strategy_name)
    source_meta["rules_hash"] = rules_hash
    if default_cfg is not None and hasattr(default_cfg, "__dataclass_fields__"):
        source_meta["rules"] = asdict(default_cfg)

    def build() -> SignalGenerator:
        if default_cfg is not None:
            try:
                return factory(config=default_cfg)
            except TypeError:
                pass
        return factory()

    return build, source_meta


def _build_proposal_cache(
    panel: CompactPanel, signal_fn: SignalGenerator
) -> Callable[[SessionView], list[SignalProposal]]:
    """Cache stateless signal outputs by ``(day_index, bar_index, tradable_indices)`` across scenario runs."""
    cache: dict[tuple[int, int, tuple[int, ...]], tuple[SignalProposal, ...]] = {}

    def cached(view: SessionView) -> list[SignalProposal]:
        key = (view.day_index, view.bar_index, view.tradable_indices)
        hit = cache.get(key)
        if hit is None:
            hit = tuple(signal_fn(view))
            cache[key] = hit
        return list(hit)

    return cached


def _breakeven_bps_per_side(gross: float, fees: float, turnover: float) -> float | None:
    if turnover <= 0.0:
        return None
    return round(10_000.0 * (gross - fees) / turnover, 4)


def _hhi(weights: Sequence[float]) -> float | None:
    total = sum(abs(w) for w in weights)
    if total <= 0.0:
        return None
    return round(sum((abs(w) / total) ** 2 for w in weights), 6)


def _circular_block_bootstrap(
    daily_pnls: Sequence[float],
    *,
    n_boot: int = DEFAULT_BOOTSTRAP_DRAWS,
    block_size: int = DEFAULT_BOOTSTRAP_BLOCK,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
) -> dict[str, Any]:
    """Deterministic circular block bootstrap for daily net P&L uncertainty and rare-day frequency."""
    arr = np.asarray(daily_pnls, dtype=np.float64)
    n = int(arr.size)
    if n == 0:
        return {
            "n_sessions": 0,
            "n_boot": n_boot,
            "block_size": block_size,
            "seed": seed,
            "mean_daily_ci95_usd": None,
            "p_mean_gt_zero": None,
            "prob_ge_500_session_per_year_emp": None,
            "prob_ge_500_session_per_year_boot_mean": None,
        }
    eff_block = max(1, min(block_size, n))
    rng = np.random.default_rng(seed)
    n_blocks = math.ceil(n / eff_block)
    offsets = np.arange(eff_block, dtype=np.int64)[None, :]
    means = np.empty(n_boot, dtype=np.float64)
    ge500_annual = np.empty(n_boot, dtype=np.float64)
    ge500_flag = (arr >= 500.0).astype(np.float64)

    for i in range(n_boot):
        starts = rng.integers(0, n, size=n_blocks, dtype=np.int64)[:, None]
        idx = ((starts + offsets) % n).ravel()[:n]
        sample = arr[idx]
        means[i] = float(sample.mean())
        p_day = float(ge500_flag[idx].mean())
        ge500_annual[i] = 1.0 - (1.0 - p_day) ** _TRADING_DAYS_PER_YEAR

    emp_p_day = float(ge500_flag.mean())
    emp_annual = 1.0 - (1.0 - emp_p_day) ** _TRADING_DAYS_PER_YEAR
    return {
        "n_sessions": n,
        "n_boot": n_boot,
        "block_size": eff_block,
        "seed": seed,
        "mean_daily_ci95_usd": [
            round(float(np.percentile(means, 2.5)), 6),
            round(float(np.percentile(means, 97.5)), 6),
        ],
        "p_mean_gt_zero": round(float((means > 0.0).mean()), 4),
        "prob_ge_500_session_per_year_emp": round(emp_annual, 4),
        "prob_ge_500_session_per_year_boot_mean": round(float(ge500_annual.mean()), 4),
    }


def _subset_metrics(sessions: Sequence[Mapping[str, Any]], stress_keys: Sequence[str]) -> dict[str, Any]:
    if not sessions:
        return {"evaluated_sessions": 0, "complete_net_available": True, "trades": 0}
    if any(not s["complete_net_available"] for s in sessions):
        return {
            "evaluated_sessions": len(sessions),
            "complete_net_available": False,
            "trades": sum(int(s["priced_trades_count"]) for s in sessions),
        }
    gross = sum(float(s["gross_usd"]) for s in sessions)
    fees = sum(float(s["explicit_fees_usd"]) for s in sessions)
    turn = sum(float(s["turnover_usd"]) for s in sessions)
    net_by = {k: round(sum(float(s["net_by_stress_bps"][k]) for s in sessions), 6) for k in stress_keys}
    d1 = [float(s["net_by_stress_bps"]["1"]) for s in sessions if "1" in s["net_by_stress_bps"]]
    return {
        "evaluated_sessions": len(sessions),
        "complete_net_available": True,
        "trades": sum(int(s["priced_trades_count"]) for s in sessions),
        "gross_usd": round(gross, 6),
        "explicit_fees_usd": round(fees, 6),
        "turnover_usd": round(turn, 6),
        "breakeven_bps_per_side": _breakeven_bps_per_side(gross, fees, turn),
        "net_by_stress_bps": {k: net_by[k] for k in ("0", "1", "2", "5") if k in net_by},
        "sharpe_1bp": _round_or_none(_annualized_sharpe(d1), 4) if d1 else None,
        "max_dd_1bp_usd": round(_max_drawdown(d1), 6) if d1 else None,
        "sessions_ge_500_1bp": sum(1 for v in d1 if v >= 500.0) if d1 else None,
    }


def _compute_scenario_analytics(
    report: Mapping[str, Any],
    *,
    n_boot: int,
    block_size: int,
    seed: int,
) -> dict[str, Any]:
    totals = report["totals"]
    sessions = report["sessions"]
    bar_min = int(report["bar_minutes"])
    if not totals["complete_net_available"]:
        return {"complete_net_available": False}

    stress_keys = sorted(totals["net_by_stress_bps"].keys(), key=float)
    d1 = [float(s["net_by_stress_bps"]["1"]) for s in sessions]
    dates = [str(s["session"]) for s in sessions]
    n_sess = len(sessions)

    # Cost curve summary across full stress grid
    cost_curve = {}
    for k in stress_keys:
        series = [float(s["net_by_stress_bps"][k]) for s in sessions]
        cost_curve[k] = {
            "total_net_usd": round(sum(series), 6),
            "mean_daily_usd": round(sum(series) / n_sess, 6) if n_sess else None,
            "sharpe": _round_or_none(_annualized_sharpe(series), 4),
            "max_dd_usd": round(_max_drawdown(series), 6),
            "sessions_ge_500": sum(1 for v in series if v >= 500.0),
        }

    # Concentration: top-k / ex-top-k
    order_desc = sorted(range(n_sess), key=lambda i: d1[i], reverse=True)
    top_k = {}
    for k in (1, 2, 5, 10):
        kk = min(k, n_sess)
        top_idx = set(order_desc[:kk])
        rem_idx = [i for i in range(n_sess) if i not in top_idx]
        top_sum_1 = sum(d1[i] for i in top_idx)
        rem_1 = [d1[i] for i in rem_idx]
        rem_2 = [float(sessions[i]["net_by_stress_bps"]["2"]) for i in rem_idx]
        rem_5 = [float(sessions[i]["net_by_stress_bps"]["5"]) for i in rem_idx]
        top_k[f"top_{k}"] = {
            "dates": [dates[i] for i in order_desc[:kk]],
            "top_net_1bp_usd": round(top_sum_1, 6),
            "ex_top_net_1bp_usd": round(sum(rem_1), 6),
            "ex_top_net_2bp_usd": round(sum(rem_2), 6),
            "ex_top_net_5bp_usd": round(sum(rem_5), 6),
            "ex_top_sharpe_1bp": _round_or_none(_annualized_sharpe(rem_1), 4),
        }

    # Leave-one-session-out (LOSO)
    total_1 = sum(d1)
    loso_totals = [total_1 - v for v in d1]
    loso_min_idx = min(range(n_sess), key=lambda i: loso_totals[i]) if n_sess else 0
    loso_max_idx = max(range(n_sess), key=lambda i: loso_totals[i]) if n_sess else 0
    loso_sharpes = [_annualized_sharpe([d1[j] for j in range(n_sess) if j != i]) for i in range(n_sess)]
    loso_sharpes_finite = [v for v in loso_sharpes if v is not None]

    # Temporal / symbol ablations
    disc_sess = [s for s in sessions if str(s["session"]) <= DISCOVERY_END_DATE]
    val_sess = [s for s in sessions if str(s["session"]) >= VALIDATION_START_DATE]
    ex_mar20 = [s for s in sessions if not str(s["session"]).startswith("2020-03")]
    ex_2020 = [s for s in sessions if not str(s["session"]).startswith("2020-")]
    by_year = {
        yr: _subset_metrics([s for s in sessions if str(s["session"]).startswith(yr)], stress_keys)
        for yr in sorted({str(s["session"])[:4] for s in sessions})
    }

    all_trades = [t for s in sessions for t in s.get("trades", []) if t.get("gross_usd") is not None]
    sym_gross = Counter[str]()
    sym_turn = Counter[str]()
    for tr in all_trades:
        sym = str(tr["symbol"])
        sym_gross[sym] += float(tr["gross_usd"])
        sym_turn[sym] += float(tr["turnover_usd"])

    total_gross = float(totals["gross_usd"])
    total_turn = float(totals["turnover_usd"])
    total_fees = float(totals["explicit_fees_usd"])
    hold_mins = sorted(int(t["hold_bars"]) * bar_min for t in all_trades if t.get("hold_bars") is not None)
    hold_dist = (
        {
            "count": len(hold_mins),
            "min": hold_mins[0],
            "p10": round(float(np.percentile(hold_mins, 10)), 2),
            "p25": round(float(np.percentile(hold_mins, 25)), 2),
            "median": round(float(np.percentile(hold_mins, 50)), 2),
            "p75": round(float(np.percentile(hold_mins, 75)), 2),
            "p90": round(float(np.percentile(hold_mins, 90)), 2),
            "max": hold_mins[-1],
            "mean": round(sum(hold_mins) / len(hold_mins), 2),
        }
        if hold_mins
        else {"count": 0}
    )

    ex_symbol = {}
    for sym in ("TSLA", "NFLX"):
        if sym in sym_turn:
            rem_g = total_gross - sym_gross[sym]
            rem_t = total_turn - sym_turn[sym]
            ex_symbol[f"ex_{sym}"] = {
                "removed_gross_usd": round(sym_gross[sym], 6),
                "removed_turnover_usd": round(sym_turn[sym], 6),
                "remaining_gross_usd": round(rem_g, 6),
                "remaining_net_1bp_approx_usd": round(rem_g - total_fees - rem_t * 1e-4, 6),
                "remaining_net_2bp_approx_usd": round(rem_g - total_fees - rem_t * 2e-4, 6),
                "remaining_net_5bp_approx_usd": round(rem_g - total_fees - rem_t * 5e-4, 6),
            }

    return {
        "complete_net_available": True,
        "breakeven_bps_per_side": _breakeven_bps_per_side(total_gross, total_fees, total_turn),
        "cost_curve": cost_curve,
        "top_k_concentration": top_k,
        "loso": {
            "min_total_net_1bp_usd": round(loso_totals[loso_min_idx], 6) if n_sess else None,
            "min_omitted_session": dates[loso_min_idx] if n_sess else None,
            "max_total_net_1bp_usd": round(loso_totals[loso_max_idx], 6) if n_sess else None,
            "max_omitted_session": dates[loso_max_idx] if n_sess else None,
            "min_sharpe_1bp": round(min(loso_sharpes_finite), 4) if loso_sharpes_finite else None,
            "max_sharpe_1bp": round(max(loso_sharpes_finite), 4) if loso_sharpes_finite else None,
        },
        "splits": {
            "discovery_le_2021_06_30": _subset_metrics(disc_sess, stress_keys),
            "validation_ge_2021_07_01": _subset_metrics(val_sess, stress_keys),
            "ex_2020_03": _subset_metrics(ex_mar20, stress_keys),
            "ex_2020": _subset_metrics(ex_2020, stress_keys),
        },
        "by_year": by_year,
        "symbol_concentration": {
            "gross_abs_hhi": _hhi(list(sym_gross.values())),
            "turnover_hhi": _hhi(list(sym_turn.values())),
            **ex_symbol,
        },
        "bootstrap_1bp": _circular_block_bootstrap(d1, n_boot=n_boot, block_size=block_size, seed=seed),
        "bootstrap_2bp": _circular_block_bootstrap(
            [float(s["net_by_stress_bps"]["2"]) for s in sessions], n_boot=n_boot, block_size=block_size, seed=seed
        ),
        "bootstrap_5bp": _circular_block_bootstrap(
            [float(s["net_by_stress_bps"]["5"]) for s in sessions], n_boot=n_boot, block_size=block_size, seed=seed
        ),
        "hold_time_minutes": hold_dist,
    }


def _compact_scenario_summary(report: Mapping[str, Any]) -> dict[str, Any]:
    tot = report["totals"]
    complete = bool(tot["complete_net_available"])
    net_by = tot["net_by_stress_bps"]
    sr_by = tot["annualized_sharpe_by_stress_bps"]
    dd_by = tot["max_drawdown_by_stress_bps"]
    ge500_by = tot["sessions_ge_500_by_stress_bps"]
    ge1000_by = tot["sessions_ge_1000_by_stress_bps"]
    best_by = tot["best_session_net_by_stress_bps"]
    worst_by = tot["worst_session_net_by_stress_bps"]
    return {
        "evaluated_sessions": tot["evaluated_sessions"],
        "active_sessions": tot["active_sessions"],
        "zero_trade_sessions": tot["zero_trade_sessions"],
        "skipped_early_close_sessions": tot["skipped_early_close_sessions"],
        "complete_net_available": complete,
        "priced_trades_count": tot["priced_trades_count"],
        "unpriced_exits_count": tot["unpriced_exits_count"],
        "gross_usd": tot["gross_usd"],
        "turnover_usd": tot["turnover_usd"],
        "gross_bps_per_rt": tot["gross_bps_per_rt"],
        "explicit_fees_usd": tot["explicit_fees_usd"],
        "breakeven_bps_per_side": (
            _breakeven_bps_per_side(
                float(tot["gross_usd"]), float(tot["explicit_fees_usd"]), float(tot["turnover_usd"])
            )
            if complete
            else None
        ),
        "net_0_1_2_5_bps": (
            {k: net_by[k] for k in ("0", "1", "2", "5") if k in net_by} if complete and net_by is not None else None
        ),
        "sharpe_1_2_5_bps": (
            {k: _round_or_none(sr_by[k], 4) for k in ("1", "2", "5") if k in sr_by}
            if complete and sr_by is not None
            else None
        ),
        "max_dd_1_2_5_bps": (
            {k: dd_by[k] for k in ("1", "2", "5") if k in dd_by} if complete and dd_by is not None else None
        ),
        "sessions_ge_500_1_2_5_bps": (
            {k: ge500_by[k] for k in ("1", "2", "5") if k in ge500_by} if complete and ge500_by is not None else None
        ),
        "sessions_ge_1000_1bp": ge1000_by.get("1") if complete and ge1000_by is not None else None,
        "best_session_1bp": best_by.get("1") if complete and best_by is not None else None,
        "worst_session_1bp": worst_by.get("1") if complete and worst_by is not None else None,
        "max_entry_notional_usd": tot["max_entry_notional_usd"],
        "max_planned_stop_risk_usd": tot["max_planned_stop_risk_usd"],
        "by_exit_reason": {k: v["count"] for k, v in tot["by_exit_reason"].items()},
        "reason_counts": tot["reason_counts"],
    }


def _map_hold_bars_to_1m(max_hold_bars_5m: int | None, bar_min_5: int) -> int | None:
    """Convert a proposal's holding limit from source-panel bars into 1m bars, preserving ``None``."""
    return None if max_hold_bars_5m is None else max_hold_bars_5m * bar_min_5


def _replay_single_trade_on_1m(
    p1: CompactPanel,
    day_idx: int,
    sym_idx: int,
    proposal: SignalProposal,
    decision_close: float,
    entry_minute: int,
    cfg_1m: OneSlotReplayConfig,
) -> dict[str, Any]:
    """Replay one 5m trade's exact causal bracket on ``open-1m`` reusing shared engine primitives."""
    target_entry_min = entry_minute + cfg_1m.entry_delay_bars
    mb = int(p1.max_bars[day_idx])
    if target_entry_min >= mb:
        return {"status": "UNSUPPORTED_POST_WINDOW_ENTRY", "gross_usd": None, "turnover_usd": None, "exit_reason": None}

    day_ohlcvw = p1.ohlcvw[day_idx]
    day_vol = p1.volume[day_idx]
    o0, h0, l0, c0 = (float(day_ohlcvw[sym_idx, target_entry_min, k]) for k in range(4))
    v0 = float(day_vol[sym_idx, target_entry_min])
    if not _is_valid_bar(o0, h0, l0, c0, v0):
        return {
            "status": "UNPRICED_1M_DATA_GAP",
            "gross_usd": None,
            "turnover_usd": None,
            "exit_reason": "MISSING_ENTRY_BAR",
        }

    resolved = _resolve_entry_fill(proposal, decision_close, o0, h0, l0, cfg_1m)
    if isinstance(resolved, str):
        return {
            "status": "REJECTED_1M_ENTRY_FRICTION",
            "gross_usd": None,
            "turnover_usd": None,
            "exit_reason": resolved,
        }

    fill_p, shares, eff_stop, planned_risk = resolved
    if cfg_1m.override_proposal_max_hold:
        hold_bars = cfg_1m.max_hold_minutes
    elif cfg_1m.max_hold_minutes is None:
        hold_bars = proposal.max_hold_bars
    else:
        hold_bars = (
            cfg_1m.max_hold_minutes
            if proposal.max_hold_bars is None
            else min(cfg_1m.max_hold_minutes, proposal.max_hold_bars)
        )
    unclamped_deadline: int | None = None if hold_bars is None else target_entry_min + hold_bars
    deadline_bar = mb - 1 if unclamped_deadline is None else min(unclamped_deadline, mb - 1)
    pos = _OpenPosition(
        proposal=proposal,
        symbol=p1.symbols[sym_idx],
        entry_bar=target_entry_min,
        entry_price=fill_p,
        shares=shares,
        effective_stop_dist=eff_stop,
        planned_stop_risk_usd=planned_risk,
        deadline_bar=deadline_bar,
        active_stop_price=proposal.stop_price,
        peak_favorable_price=fill_p,
        decision_bar=max(0, entry_minute - 1),
        decision_close=decision_close,
        unclamped_deadline_bar=unclamped_deadline,
    )
    reasons: Counter[str] = Counter()

    # Conservative entry minute: stop can hit; favorable target cannot.
    entry_stop_hit = l0 <= proposal.stop_price if proposal.side == 1 else h0 >= proposal.stop_price
    if entry_stop_hit:
        gross = proposal.side * shares * (proposal.stop_price - fill_p)
        turnover = shares * (fill_p + proposal.stop_price)
        return {
            "status": "RESOLVED_1M",
            "gross_usd": round(gross, 6),
            "turnover_usd": round(turnover, 6),
            "entry_minute": target_entry_min,
            "exit_minute": target_entry_min,
            "entry_price": round(fill_p, 6),
            "exit_price": round(proposal.stop_price, 6),
            "shares": shares,
            "exit_reason": "EXIT_STOP_ENTRY_BAR",
            "be30_armed": False,
            "collar_breach": False,
        }

    _tighten_stop_causally(pos, h0, l0, c0, cfg_1m, reasons)
    loop_end = mb if unclamped_deadline is None else min(mb, unclamped_deadline + 1)
    for m in range(target_entry_min + 1, loop_end):
        o, h, low_p, c = (float(day_ohlcvw[sym_idx, m, k]) for k in range(4))
        v = float(day_vol[sym_idx, m])
        if not _is_valid_bar(o, h, low_p, c, v):
            return {
                "status": "UNPRICED_1M_DATA_GAP",
                "gross_usd": None,
                "turnover_usd": None,
                "exit_minute": m,
                "exit_reason": "HOLD_MISSING_BAR_GAP",
                "be30_armed": pos.be30_armed,
                "collar_breach": reasons["STOP_LIMIT_GAP_COLLAR_BREACH"] > 0,
            }
        closed = _evaluate_exit_on_bar(
            p1.dates[day_idx],
            pos,
            m,
            mb,
            o,
            h,
            low_p,
            close_p=c,
            cfg=cfg_1m,
            reasons=reasons,
        )
        if closed is not None:
            return {
                "status": "RESOLVED_1M",
                "gross_usd": closed["gross_usd"],
                "turnover_usd": closed["turnover_usd"],
                "entry_minute": target_entry_min,
                "exit_minute": m,
                "entry_price": closed["entry_price"],
                "exit_price": closed["exit_price"],
                "shares": closed["shares"],
                "exit_reason": closed["exit_reason"],
                "be30_armed": pos.be30_armed,
                "collar_breach": reasons["STOP_LIMIT_GAP_COLLAR_BREACH"] > 0,
            }
        _tighten_stop_causally(pos, h, low_p, c, cfg_1m, reasons)

    return {
        "status": "TRUNCATED_1M_COVERAGE_AT_120M",
        "gross_usd": None,
        "turnover_usd": None,
        "exit_minute": mb,
        "exit_reason": "UNPRICED_TRUNCATED_PANEL_COVERAGE",
        "be30_armed": pos.be30_armed,
        "collar_breach": reasons["STOP_LIMIT_GAP_COLLAR_BREACH"] > 0,
    }


def _build_1m_validation(
    p5: CompactPanel,
    p1: CompactPanel,
    baseline_report: Mapping[str, Any],
    cached_5m_signal: Callable[[SessionView], list[SignalProposal]],
    early_close_dates: tuple[str, ...],
    *,
    max_notional_usd: float,
    max_stop_risk_usd: float,
    max_hold_minutes: int,
    stress_bps: tuple[float, ...],
) -> dict[str, Any]:
    """Cross-validate 5m replay against finer ``open-1m`` panel with explicit gap/coverage accounting."""
    p5_dates = {d: i for i, d in enumerate(p5.dates)}
    p5_syms = {s: i for i, s in enumerate(p5.symbols)}
    p1_dates = {d: i for i, d in enumerate(p1.dates)}
    p1_syms = {s: i for i, s in enumerate(p1.symbols)}
    overlap_syms = tuple(s for s in JEV_EQUITY_SYMBOLS if s in p1_syms and s in p5_syms)
    missing_jev_syms = tuple(s for s in JEV_EQUITY_SYMBOLS if s not in p1_syms)
    bar_min_5 = p5.bar_minutes

    # 1) Mutually exclusive coverage classification of 100% of baseline 5m trades
    base_trades = [t for s in baseline_report["sessions"] for t in s.get("trades", [])]
    allowed_base = set(baseline_report.get("config", {}).get("allowed_symbols", JEV_EQUITY_SYMBOLS))
    tradable_all_5 = {
        dt: tuple(i for i, sym in enumerate(p5.symbols) if sym in allowed_base and bool(p5.eligible_mask[ti, i]))
        for ti, dt in enumerate(p5.dates)
    }
    bucket_counts: Counter[str] = Counter()
    bucket_unpriced: Counter[str] = Counter()
    bucket_gross: Counter[str] = Counter()
    bucket_turnover: Counter[str] = Counter()
    missing_symbol_counts: Counter[str] = Counter()
    trade_coverage: list[dict[str, Any]] = []

    for tr in base_trades:
        dt = str(tr["session"])
        sym = str(tr["symbol"])
        eb5 = int(tr["entry_bar"])
        side_int = 1 if tr["side"] == "LONG" else -1
        entry_m = eb5 * bar_min_5
        ti5 = p5_dates[dt]
        si5 = p5_syms[sym]
        dec_bar_5 = eb5 - 1
        dec_close = float(p5.ohlcvw[ti5, si5, dec_bar_5, 3])
        # Preserve the originating 5m proposal's max_hold_bars (or None) when mapping to 1m.
        orig_max_hold_bars: int | None = None
        orig_props = cached_5m_signal(_make_session_view(p5, ti5, dec_bar_5, tradable_all_5[dt]))
        for op in orig_props:
            if op.symbol_index == si5 and op.side == side_int:
                orig_max_hold_bars = op.max_hold_bars
                break
        mapped_hold_1m = _map_hold_bars_to_1m(orig_max_hold_bars, bar_min_5)
        eff_hold_1m = max_hold_minutes if mapped_hold_1m is None else min(max_hold_minutes, mapped_hold_1m)

        is_priced = tr["gross_usd"] is not None and tr["turnover_usd"] is not None
        g5 = float(tr["gross_usd"]) if is_priced else 0.0
        t5 = float(tr["turnover_usd"]) if is_priced else 0.0
        if sym not in p1_syms:
            bucket = "UNSUPPORTED_SYMBOL"
            missing_symbol_counts[sym] += 1
        elif dt not in p1_dates:
            bucket = "UNSUPPORTED_DATE"
        else:
            ti1 = p1_dates[dt]
            si1 = p1_syms[sym]
            mb1 = int(p1.max_bars[ti1])
            if entry_m >= mb1:
                bucket = "UNSUPPORTED_POST_WINDOW_ENTRY"
            else:
                end_m = min(mb1, entry_m + eff_hold_1m + 1)
                has_gap = False
                for m in range(entry_m, end_m):
                    o, h, low_p, c = (float(p1.ohlcvw[ti1, si1, m, k]) for k in range(4))
                    v = float(p1.volume[ti1, si1, m])
                    if not _is_valid_bar(o, h, low_p, c, v):
                        has_gap = True
                        break
                if has_gap:
                    bucket = "UNPRICED_1M_DATA_GAP"
                elif orig_max_hold_bars is not None and entry_m + eff_hold_1m < mb1:
                    bucket = "COVERED_FULL_45M"
                else:
                    bucket = "COVERED_PARTIAL_WINDOW"

        bucket_counts[bucket] += 1
        if is_priced:
            bucket_gross[bucket] += g5
            bucket_turnover[bucket] += t5
        else:
            bucket_unpriced[bucket] += 1
        trade_coverage.append(
            {
                "trade": tr,
                "bucket": bucket,
                "entry_minute": entry_m,
                "decision_close": dec_close,
                "mapped_max_hold_bars_1m": mapped_hold_1m,
            }
        )

    coverage_buckets = {
        k: {
            "count": bucket_counts[k],
            "unpriced_baseline_count": bucket_unpriced[k],
            "baseline_5m_gross_usd": round(bucket_gross[k], 6) if bucket_unpriced[k] == 0 else None,
            "baseline_5m_turnover_usd": round(bucket_turnover[k], 6) if bucket_unpriced[k] == 0 else None,
            "priced_only_baseline_5m_gross_usd": round(bucket_gross[k], 6),
            "priced_only_baseline_5m_turnover_usd": round(bucket_turnover[k], 6),
        }
        for k in sorted(bucket_counts)
    }

    # 2) Paired 5m-vs-1m trade-level micro-audit on overlapping entries
    paired_specs: tuple[tuple[str, OneSlotReplayConfig], ...] = (
        (
            "1m_base_0m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                sizing_basis="entry_open",
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_be30_hold_0m",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_limit_slippage_bps=None,
                min_effective_stop_bps=None,
                protective_stop_limit_collar_bps=None,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_be30_retrace_close_0m",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                breakeven_on_retrace="immediate_exit_next_open",
                entry_limit_slippage_bps=None,
                min_effective_stop_bps=None,
                protective_stop_limit_collar_bps=None,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_entry_limit_5bp_0m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                sizing_basis="causal_decision_conservative",
                entry_limit_slippage_bps=5.0,
                min_effective_stop_bps=15.0,
                price_tick_size_usd=0.01,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_v50_full_0m",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_delay_1m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=1,
                sizing_basis="causal_decision_conservative",
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_delay_1m_v50_full",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=1,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_delay_2m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=2,
                sizing_basis="causal_decision_conservative",
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_delay_2m_v50_full",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=2,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_delay_5m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=5,
                sizing_basis="causal_decision_conservative",
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "1m_delay_5m_v50_full",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=5,
                truncated_window_panel=True,
                stress_bps_per_side=stress_bps,
            ),
        ),
    )

    paired_results: dict[str, Any] = {}
    per_trade_1m: dict[tuple[str, str, int], dict[str, dict[str, Any]]] = {}

    for label, cfg_1m in paired_specs:
        status_counts: Counter[str] = Counter()
        exit_counts: Counter[str] = Counter()
        g1_sum = 0.0
        g5_same_sum = 0.0
        t1_sum = 0.0
        n_resolved = 0
        unpriced_5m_baseline_count = 0
        be30_armed_count = 0
        collar_breach_count = 0
        target_killed_count = 0

        for item in trade_coverage:
            tr = item["trade"]
            dt = str(tr["session"])
            sym = str(tr["symbol"])
            eb5 = int(tr["entry_bar"])
            key = (dt, sym, eb5)
            if sym not in p1_syms:
                status_counts["UNSUPPORTED_SYMBOL"] += 1
                continue
            if dt not in p1_dates:
                status_counts["UNSUPPORTED_DATE"] += 1
                continue
            ti1 = p1_dates[dt]
            si1 = p1_syms[sym]
            prop = SignalProposal(
                symbol_index=si1,
                side=1 if tr["side"] == "LONG" else -1,
                stop_price=float(tr["stop_price"]),
                target_price=float(tr["target_price"]),
                score=float(tr["score"]),
                max_hold_bars=item["mapped_max_hold_bars_1m"],
                tag=str(tr["tag"]),
            )
            out = _replay_single_trade_on_1m(p1, ti1, si1, prop, item["decision_close"], item["entry_minute"], cfg_1m)
            per_trade_1m.setdefault(key, {})[label] = out
            status_counts[out["status"]] += 1
            if out["exit_reason"] is not None:
                exit_counts[str(out["exit_reason"])] += 1
            if out.get("be30_armed"):
                be30_armed_count += 1
            if out.get("collar_breach"):
                collar_breach_count += 1
            if out["status"] == "RESOLVED_1M" and out["gross_usd"] is not None:
                n_resolved += 1
                g1_sum += float(out["gross_usd"])
                t1_sum += float(out["turnover_usd"])
                if tr["gross_usd"] is not None:
                    g5_same_sum += float(tr["gross_usd"])
                    if tr["exit_reason"] == "EXIT_TAKE_PROFIT" and out["exit_reason"] != "EXIT_TAKE_PROFIT":
                        target_killed_count += 1
                else:
                    unpriced_5m_baseline_count += 1

        paired_5m_complete = unpriced_5m_baseline_count == 0
        paired_results[label] = {
            "resolved_trades": n_resolved,
            "paired_5m_complete": paired_5m_complete,
            "unpriced_5m_baseline_count": unpriced_5m_baseline_count,
            "gross_1m_usd": round(g1_sum, 6),
            "gross_5m_same_trades_usd": round(g5_same_sum, 6) if paired_5m_complete else None,
            "delta_1m_minus_5m_usd": round(g1_sum - g5_same_sum, 6) if paired_5m_complete else None,
            "priced_only_gross_5m_same_trades_usd": round(g5_same_sum, 6),
            "turnover_1m_usd": round(t1_sum, 6),
            "approx_net_1bp_1m_usd": round(g1_sum - t1_sum * 1e-4, 6),
            "approx_net_2bp_1m_usd": round(g1_sum - t1_sum * 2e-4, 6),
            "approx_net_5bp_1m_usd": round(g1_sum - t1_sum * 5e-4, 6),
            "be30_armed_count": be30_armed_count,
            "collar_breach_count": collar_breach_count,
            "target_killed_vs_5m_count": target_killed_count,
            "status_counts": dict(sorted(status_counts.items())),
            "exit_reason_counts": dict(sorted(exit_counts.items())),
        }

    # 3) Complete-coverage 1-slot chronological replay head-to-head on exact shared universe & window
    #    Match 5m entry_bar <= 14 (09:30..10:40 ET, 5m decision bars <= 13) on BOTH panels:
    #      5m: max_bars=78, cutoff_bars=315//5=63 -> no_new_entry_from=15 -> entry_bar <= 14
    #      1m: max_bars=120, cutoff_bars=49 -> no_new_entry_from=71 -> entry_minute <= 70
    full_bars_5 = p5.full_bars
    full_bars_1 = p1.full_bars
    overlap_cutoff_5m_min = max(bar_min_5, (full_bars_5 - 15) * bar_min_5) if full_bars_5 > 15 else bar_min_5
    overlap_cutoff_1m_min = max(1, full_bars_1 - 71) if full_bars_1 > 71 else 1
    tradable_5_overlap = {
        dt: tuple(i for i, sym in enumerate(p5.symbols) if sym in overlap_syms and bool(p5.eligible_mask[ti, i]))
        for ti, dt in enumerate(p5.dates)
    }

    # Precompute 5m proposals mapped to 1m symbol indices strictly at minute = 5 * b5 + 4
    mapped_1m_props: dict[tuple[str, int], list[SignalProposal]] = {}
    for ti5, dt in enumerate(p5.dates):
        if dt in early_close_dates or dt not in p1_dates:
            continue
        mb5 = int(p5.max_bars[ti5])
        t_idx_5 = tradable_5_overlap[dt]
        if not t_idx_5:
            continue
        for b5 in range(min(mb5 - 1, 14)):
            view5 = _make_session_view(p5, ti5, b5, t_idx_5)
            props5 = cached_5m_signal(view5)
            if not props5:
                continue
            mapped = [
                SignalProposal(
                    symbol_index=p1_syms[p5.symbols[p.symbol_index]],
                    side=p.side,
                    stop_price=p.stop_price,
                    target_price=p.target_price,
                    score=p.score,
                    tie_breaker=p.tie_breaker,
                    dollar_volume=p.dollar_volume,
                    max_hold_bars=_map_hold_bars_to_1m(p.max_hold_bars, bar_min_5),
                    tag=p.tag,
                )
                for p in props5
                if p5.symbols[p.symbol_index] in p1_syms
            ]
            if mapped:
                mapped_1m_props[(dt, (b5 + 1) * bar_min_5 - 1)] = mapped

    def signal_on_1m(view: SessionView) -> list[SignalProposal]:
        return mapped_1m_props.get((view.session_date, view.bar_index), [])

    overlap_head_to_head: dict[str, Any] = {}
    if overlap_syms:
        h2h_specs: tuple[tuple[str, OneSlotReplayConfig, OneSlotReplayConfig], ...] = (
            (
                "overlap_base_0m",
                OneSlotReplayConfig(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    allowed_symbols=overlap_syms,
                    no_new_entry_last_minutes=overlap_cutoff_5m_min,
                    stress_bps_per_side=stress_bps,
                ),
                OneSlotReplayConfig(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    allowed_symbols=overlap_syms,
                    exclude_sessions=early_close_dates,
                    no_new_entry_last_minutes=overlap_cutoff_1m_min,
                    truncated_window_panel=True,
                    stress_bps_per_side=stress_bps,
                ),
            ),
            (
                "overlap_v50_be30_hold_0m",
                v50_protective_replay_config(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    entry_limit_slippage_bps=None,
                    min_effective_stop_bps=None,
                    protective_stop_limit_collar_bps=None,
                    allowed_symbols=overlap_syms,
                    no_new_entry_last_minutes=overlap_cutoff_5m_min,
                    stress_bps_per_side=stress_bps,
                ),
                v50_protective_replay_config(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    entry_limit_slippage_bps=None,
                    min_effective_stop_bps=None,
                    protective_stop_limit_collar_bps=None,
                    allowed_symbols=overlap_syms,
                    exclude_sessions=early_close_dates,
                    no_new_entry_last_minutes=overlap_cutoff_1m_min,
                    truncated_window_panel=True,
                    stress_bps_per_side=stress_bps,
                ),
            ),
            (
                "overlap_v50_entry_limit_5bp_0m",
                OneSlotReplayConfig(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    sizing_basis="causal_decision_conservative",
                    entry_limit_slippage_bps=5.0,
                    min_effective_stop_bps=15.0,
                    price_tick_size_usd=0.01,
                    allowed_symbols=overlap_syms,
                    no_new_entry_last_minutes=overlap_cutoff_5m_min,
                    stress_bps_per_side=stress_bps,
                ),
                OneSlotReplayConfig(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    sizing_basis="causal_decision_conservative",
                    entry_limit_slippage_bps=5.0,
                    min_effective_stop_bps=15.0,
                    price_tick_size_usd=0.01,
                    allowed_symbols=overlap_syms,
                    exclude_sessions=early_close_dates,
                    no_new_entry_last_minutes=overlap_cutoff_1m_min,
                    truncated_window_panel=True,
                    stress_bps_per_side=stress_bps,
                ),
            ),
            (
                "overlap_v50_full_0m",
                v50_protective_replay_config(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    allowed_symbols=overlap_syms,
                    no_new_entry_last_minutes=overlap_cutoff_5m_min,
                    stress_bps_per_side=stress_bps,
                ),
                v50_protective_replay_config(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    allowed_symbols=overlap_syms,
                    exclude_sessions=early_close_dates,
                    no_new_entry_last_minutes=overlap_cutoff_1m_min,
                    truncated_window_panel=True,
                    stress_bps_per_side=stress_bps,
                ),
            ),
            (
                "overlap_v50_full_delay_1m_vs_0m",
                v50_protective_replay_config(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    allowed_symbols=overlap_syms,
                    no_new_entry_last_minutes=overlap_cutoff_5m_min,
                    stress_bps_per_side=stress_bps,
                ),
                v50_protective_replay_config(
                    max_notional_usd=max_notional_usd,
                    max_stop_risk_usd=max_stop_risk_usd,
                    max_hold_minutes=max_hold_minutes,
                    entry_delay_bars=1,
                    allowed_symbols=overlap_syms,
                    exclude_sessions=early_close_dates,
                    no_new_entry_last_minutes=max(1, overlap_cutoff_1m_min - 1),
                    truncated_window_panel=True,
                    stress_bps_per_side=stress_bps,
                ),
            ),
        )
        for label, cfg5, cfg1 in h2h_specs:
            r5 = run_one_slot_replay(
                p5, cached_5m_signal, cfg5, strategy_name=label, rules_hash=baseline_report["rules_hash"]
            )
            r1 = run_one_slot_replay(
                p1, signal_on_1m, cfg1, strategy_name=label, rules_hash=baseline_report["rules_hash"]
            )
            overlap_head_to_head[label] = {
                "core_5m": _compact_scenario_summary(r5),
                "open_1m": _compact_scenario_summary(r1),
            }

        # Truncated-window guard verification (allows entries near 120m end -> must fail closed!)
        trunc_cfg = OneSlotReplayConfig(
            max_notional_usd=max_notional_usd,
            max_stop_risk_usd=max_stop_risk_usd,
            max_hold_minutes=max_hold_minutes,
            allowed_symbols=overlap_syms,
            exclude_sessions=early_close_dates,
            no_new_entry_last_minutes=5,
            truncated_window_panel=True,
            stress_bps_per_side=stress_bps,
        )
        # Map late signals too just for the truncated-window check
        late_props: dict[tuple[str, int], list[SignalProposal]] = {}
        for ti5, dt in enumerate(p5.dates):
            if dt in early_close_dates or dt not in p1_dates:
                continue
            mb5 = int(p5.max_bars[ti5])
            t_idx_5 = tradable_5_overlap[dt]
            if not t_idx_5:
                continue
            for b5 in range(min(mb5 - 1, max(1, (int(p1.max_bars[p1_dates[dt]]) - 5) // bar_min_5))):
                props5 = cached_5m_signal(_make_session_view(p5, ti5, b5, t_idx_5))
                mapped = [
                    SignalProposal(
                        symbol_index=p1_syms[p5.symbols[p.symbol_index]],
                        side=p.side,
                        stop_price=p.stop_price,
                        target_price=p.target_price,
                        score=p.score,
                        tie_breaker=p.tie_breaker,
                        dollar_volume=p.dollar_volume,
                        max_hold_bars=_map_hold_bars_to_1m(p.max_hold_bars, bar_min_5),
                        tag=p.tag,
                    )
                    for p in props5
                    if p5.symbols[p.symbol_index] in p1_syms
                ]
                if mapped:
                    late_props[(dt, (b5 + 1) * bar_min_5 - 1)] = mapped
        trunc_rep = run_one_slot_replay(
            p1,
            lambda v: late_props.get((v.session_date, v.bar_index), []),
            trunc_cfg,
            strategy_name="truncated_window_guard_check",
            rules_hash=baseline_report["rules_hash"],
        )
        truncated_check = _compact_scenario_summary(trunc_rep)
    else:
        truncated_check = None

    return {
        "open_1m_sha256": p1.sha256,
        "open_1m_catalog_name": p1.catalog_name,
        "open_1m_max_bars_per_session": p1.full_bars,
        "excluded_early_close_sessions": list(early_close_dates),
        "overlap_jev_symbols": list(overlap_syms),
        "missing_jev_symbols": list(missing_jev_syms),
        "baseline_trade_coverage_buckets": coverage_buckets,
        "missing_symbol_trade_counts": dict(sorted(missing_symbol_counts.items())),
        "paired_trade_audit": paired_results,
        "overlap_head_to_head": overlap_head_to_head,
        "truncated_window_guard_check": truncated_check,
        "_per_trade_1m": per_trade_1m,
        "_trade_coverage": trade_coverage,
    }


def _build_rare_session_forensics(
    scenario_reports: Mapping[str, Mapping[str, Any]],
    validation_1m: Mapping[str, Any] | None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    base_rep = scenario_reports["baseline_5m_v50_sizing"]
    base_sessions = {str(s["session"]): s for s in base_rep["sessions"]}
    complete_dates = [
        dt
        for dt, s in base_sessions.items()
        if s["complete_net_available"] and s["net_by_stress_bps"] is not None and "1" in s["net_by_stress_bps"]
    ]
    incomplete_sessions = [
        {
            "session": dt,
            "unpriced_exits_count": int(s["unpriced_exits_count"]),
            "priced_trades_count": int(s["priced_trades_count"]),
            "priced_only_gross_usd": s["priced_only_gross_usd"],
            "reason_counts": s["reason_counts"],
            "trades": s.get("trades", []),
        }
        for dt, s in sorted(base_sessions.items())
        if not (s["complete_net_available"] and s["net_by_stress_bps"] is not None and "1" in s["net_by_stress_bps"])
    ]
    sorted_dates = sorted(
        complete_dates,
        key=lambda dt: float(base_sessions[dt]["net_by_stress_bps"]["1"]),
        reverse=True,
    )
    rare_dates = [dt for dt in sorted_dates if float(base_sessions[dt]["net_by_stress_bps"]["1"]) >= 500.0]
    for dt in sorted_dates[:5]:
        if dt not in rare_dates:
            rare_dates.append(dt)

    per_trade_1m = validation_1m.get("_per_trade_1m", {}) if validation_1m is not None else {}
    trade_cov_map = (
        {
            (str(item["trade"]["session"]), str(item["trade"]["symbol"]), int(item["trade"]["entry_bar"])): item
            for item in validation_1m.get("_trade_coverage", [])
        }
        if validation_1m is not None
        else {}
    )

    out: dict[str, Any] = {}
    for dt in rare_dates:
        by_scen: dict[str, Any] = {}
        for s_name in _KEY_RARE_DAY_SCENARIOS:
            if s_name not in scenario_reports:
                continue
            sess_map = {str(s["session"]): s for s in scenario_reports[s_name]["sessions"]}
            row = sess_map.get(dt)
            if row is None:
                continue
            by_scen[s_name] = {
                "complete_net_available": row["complete_net_available"],
                "trades": row["priced_trades_count"],
                "net_1_2_5_bps": (
                    {k: row["net_by_stress_bps"][k] for k in ("1", "2", "5")} if row["complete_net_available"] else None
                ),
            }

        trade_rows: list[dict[str, Any]] = []
        mixed_be30_gross = 0.0
        mixed_v50_gross = 0.0
        mixed_delay1m_gross = 0.0
        covered_1m_count = 0
        total_trades_dt = len(base_sessions[dt].get("trades", []))

        for tr in base_sessions[dt].get("trades", []):
            sym = str(tr["symbol"])
            eb5 = int(tr["entry_bar"])
            g5 = float(tr["gross_usd"]) if tr["gross_usd"] is not None else 0.0
            key = (dt, sym, eb5)
            cov_item = trade_cov_map.get(key)
            dec_close = cov_item["decision_close"] if cov_item is not None else None
            entry_drift_bps = (
                round((float(tr["entry_price"]) / dec_close - 1.0) * 10_000.0, 2)
                if dec_close is not None and dec_close > 0.0
                else None
            )
            t1 = per_trade_1m.get(key, {})
            if cov_item is not None and cov_item["bucket"] in ("COVERED_FULL_45M", "COVERED_PARTIAL_WINDOW"):
                covered_1m_count += 1

            def _pick_gross(label: str, fallback: float, _t1: dict[str, dict[str, Any]] = t1) -> float:
                res = _t1.get(label)
                if res is None:
                    return fallback
                if res["status"] == "RESOLVED_1M" and res["gross_usd"] is not None:
                    return float(res["gross_usd"])
                if res["status"] == "REJECTED_1M_ENTRY_FRICTION":
                    return 0.0
                return fallback

            mixed_be30_gross += _pick_gross("1m_be30_hold_0m", g5)
            mixed_v50_gross += _pick_gross("1m_v50_full_0m", g5)
            mixed_delay1m_gross += _pick_gross("1m_delay_1m_v50_full", g5)

            trade_rows.append(
                {
                    "symbol": sym,
                    "entry_bar_5m": eb5,
                    "entry_minute": eb5 * int(base_rep["bar_minutes"]),
                    "decision_close": round(dec_close, 6) if dec_close is not None else None,
                    "entry_price_5m": tr["entry_price"],
                    "entry_drift_bps": entry_drift_bps,
                    "exit_reason_5m": tr["exit_reason"],
                    "gross_5m_usd": tr["gross_usd"],
                    "coverage_1m_bucket": cov_item["bucket"] if cov_item is not None else "NO_1M_PANEL",
                    "outcomes_1m": {
                        lbl: {
                            "status": t1[lbl]["status"],
                            "exit_reason": t1[lbl]["exit_reason"],
                            "gross_usd": t1[lbl]["gross_usd"],
                        }
                        for lbl in ("1m_base_0m", "1m_be30_hold_0m", "1m_v50_full_0m", "1m_delay_1m_v50_full")
                        if lbl in t1
                    },
                }
            )

        out[dt] = {
            "baseline_net_1bp_usd": base_sessions[dt]["net_by_stress_bps"]["1"],
            "baseline_ge_500": float(base_sessions[dt]["net_by_stress_bps"]["1"]) >= 500.0,
            "scenario_net": by_scen,
            "trades": trade_rows,
            **(
                {
                    "mixed_resolution_diagnostic": {
                        "label": "MIXED_RESOLUTION_DIAGNOSTIC",
                        "covered_1m_trades": covered_1m_count,
                        "total_baseline_trades": total_trades_dt,
                        "gross_be30_hold_usd": round(mixed_be30_gross, 6),
                        "gross_v50_full_usd": round(mixed_v50_gross, 6),
                        "gross_delay_1m_v50_full_usd": round(mixed_delay1m_gross, 6),
                    }
                }
                if validation_1m is not None
                else {}
            ),
        }
    return out, incomplete_sessions


def _fmt_usd(value: float | None) -> str:
    return "n/a" if value is None else f"${value:,.2f}"


def _fmt_signed_usd(value: float | None) -> str:
    return "n/a" if value is None else f"${value:+,.2f}"


def _render_markdown_summary(report: Mapping[str, Any]) -> str:
    lines: list[str] = []
    meta = report["signal_source"]
    lines.append(f"# Shockproof Falsification Report: `{meta['strategy_name']}`")
    lines.append("")
    lines.append(
        "> **Research-only historical DEV diagnostic (`execution_authority: none`). No claims of earned P&L.**"
    )
    lines.append("")
    lines.append(f"- **Core 5m dataset**: `{report['dataset']['catalog_name']}` (`{report['dataset']['sha256']}`)")
    if report.get("open_1m_validation") is not None:
        v1 = report["open_1m_validation"]
        lines.append(f"- **Open 1m dataset**: `{v1['open_1m_catalog_name']}` (`{v1['open_1m_sha256']}`)")
        lines.append(
            f"- **1m overlap Jev symbols**: `{', '.join(v1['overlap_jev_symbols'])}` "
            f"| **Unsupported**: `{', '.join(v1['missing_jev_symbols'])}`"
        )
    lines.append(f"- **Signal source**: `{meta['source_kind']}` | `rules_hash`: `{meta['rules_hash']}`")
    if "signal_file_sha256" in meta:
        lines.append(f"- **Signal file SHA-256**: `{meta['signal_file_sha256']}`")
    lim = report["limits"]
    lines.append(
        f"- **Limits**: `${lim['max_notional_usd']:,.2f}` notional cap, "
        f"`${lim['max_stop_risk_usd']:,.2f}` stop risk, `{lim['max_hold_minutes']}m` max hold, 1 slot."
    )
    lines.append(f"- **Causality checks**: `{json.dumps(report['causality_checks'], sort_keys=True)}`")
    lines.append("")

    lines.append("## 1. 5m Scenario Matrix (Zero Retuning)")
    lines.append("")
    lines.append(
        "| Scenario | Trades | Gross | Net @1bp | Net @2bp | Net @5bp | BE (bp/s) "
        "| SR @1bp | DD @1bp | `>=$500` | Best @1bp |"
    )
    lines.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for name, s in report["scenarios"].items():
        net = s["net_0_1_2_5_bps"] or {}
        sr = s["sharpe_1_2_5_bps"] or {}
        dd = s["max_dd_1_2_5_bps"] or {}
        ge = s["sessions_ge_500_1_2_5_bps"] or {}
        lines.append(
            f"| `{name}` | {s['priced_trades_count']} | {_fmt_usd(s['gross_usd'])} | "
            f"{_fmt_usd(net.get('1'))} | {_fmt_usd(net.get('2'))} | {_fmt_usd(net.get('5'))} | "
            f"{s['breakeven_bps_per_side']} | {sr.get('1')} | {_fmt_usd(dd.get('1'))} | "
            f"{ge.get('1')} | {_fmt_usd(s['best_session_1bp'])} |"
        )
    lines.append("")

    lines.append("## 2. Hold-Time Sweep (`override_proposal_max_hold=True`)")
    lines.append("")
    lines.append(
        "| Max Hold | Causal Sizing Net @1bp | Causal SR @1bp | Causal `>=$500` "
        "| v50 Full Net @1bp | v50 Full SR @1bp | v50 Full `>=$500` |"
    )
    lines.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for h_key, row in report["hold_time_sweep"].items():
        c = row["causal_sizing"]
        v = row["v50_full_protective"]
        c_net = c["net_0_1_2_5_bps"] or {}
        c_sr = c["sharpe_1_2_5_bps"] or {}
        c_ge = c["sessions_ge_500_1_2_5_bps"] or {}
        v_net = v["net_0_1_2_5_bps"] or {}
        v_sr = v["sharpe_1_2_5_bps"] or {}
        v_ge = v["sessions_ge_500_1_2_5_bps"] or {}
        lines.append(
            f"| `{h_key}` | {_fmt_usd(c_net.get('1'))} | {c_sr.get('1')} | "
            f"{c_ge.get('1')} | {_fmt_usd(v_net.get('1'))} | "
            f"{v_sr.get('1')} | {v_ge.get('1')} |"
        )
    lines.append("")

    lines.append("## 3. Concentration, Splits & Bootstrap (Key Scenarios)")
    lines.append("")
    for name in (
        "baseline_5m_v50_sizing",
        "v50_full_protective",
        "v50_full_retrace_close",
        "v50_full_latency_plus_1bar_5m",
    ):
        a = report["analytics"].get(name)
        if not a or not a["complete_net_available"]:
            continue
        b1 = a["bootstrap_1bp"]
        tk2 = a["top_k_concentration"]["top_2"]
        sp = a["splits"]
        lines.append(f"### `{name}`")
        lines.append(
            f"- Breakeven: `{a['breakeven_bps_per_side']} bp/side` | "
            f"Ex-top-2 @1bp: `${tk2['ex_top_net_1bp_usd']:,.2f}` (`SR {tk2['ex_top_sharpe_1bp']}`) | "
            f"Ex-2020-03 @1bp: `${sp['ex_2020_03']['net_by_stress_bps']['1']:,.2f}` | "
            f"Ex-2020 @1bp: `${sp['ex_2020']['net_by_stress_bps']['1']:,.2f}`"
        )
        val = sp["validation_ge_2021_07_01"]
        lines.append(
            f"- Validation `2021-07..2022-12`: `${val['net_by_stress_bps']['1']:,.2f}` @1bp "
            f"(`{val['trades']}` trades, BE `{val['breakeven_bps_per_side']} bp/s`)"
        )
        lines.append(
            f"- Bootstrap @1bp (`n={b1['n_boot']}`, block={b1['block_size']}): "
            f"CI95 `${b1['mean_daily_ci95_usd'][0]:,.2f}..${b1['mean_daily_ci95_usd'][1]:,.2f}`/d, "
            f"`P(mean>0)={b1['p_mean_gt_zero']}`, "
            f"`P(>=1 $500d/yr)={b1['prob_ge_500_session_per_year_emp']}` "
            f"(boot `{b1['prob_ge_500_session_per_year_boot_mean']}`)"
        )
        lines.append("")

    if report.get("open_1m_validation") is not None:
        v1 = report["open_1m_validation"]
        lines.append("## 4. Open-1m Cross-Resolution Validation")
        lines.append("")
        lines.append("| Coverage Bucket | Trades | Baseline 5m Gross | Baseline 5m Turnover |")
        lines.append("| --- | ---: | ---: | ---: |")
        for k, b in v1["baseline_trade_coverage_buckets"].items():
            lines.append(
                f"| `{k}` | {b['count']} | {_fmt_usd(b['baseline_5m_gross_usd'])} "
                f"| {_fmt_usd(b['baseline_5m_turnover_usd'])} |"
            )
        lines.append("")
        lines.append(
            "| Paired 1m Audit | Resolved | 1m Gross | Same 5m Gross | Delta (1m-5m) "
            "| Approx Net @1bp | BE30 Arms | Target Killed |"
        )
        lines.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for lbl, r in v1["paired_trade_audit"].items():
            lines.append(
                f"| `{lbl}` | {r['resolved_trades']} | {_fmt_usd(r['gross_1m_usd'])} | "
                f"{_fmt_usd(r['gross_5m_same_trades_usd'])} | {_fmt_signed_usd(r['delta_1m_minus_5m_usd'])} | "
                f"{_fmt_usd(r['approx_net_1bp_1m_usd'])} | {r['be30_armed_count']} | {r['target_killed_vs_5m_count']} |"
            )
        lines.append("")

    incomplete_base = report.get("incomplete_baseline_sessions") or []
    if incomplete_base:
        lines.append("## 4b. Incomplete Baseline Sessions (Excluded From Rare-Day Ranking)")
        lines.append("")
        lines.append("| Session | Unpriced Exits | Priced Trades | Priced-Only Gross |")
        lines.append("| --- | ---: | ---: | ---: |")
        for inc in incomplete_base:
            lines.append(
                f"| `{inc['session']}` | {inc['unpriced_exits_count']} | {inc['priced_trades_count']} "
                f"| {_fmt_usd(inc['priced_only_gross_usd'])} |"
            )
        lines.append("")

    lines.append("## 5. Rare `$500+` & Top-5 Baseline Session Forensics")
    lines.append("")
    lines.append(
        "| Session | Baseline @1bp | v50 Full @1bp | Retrace-Close @1bp | +1bar Causal @1bp | v50 Full +1bar @1bp |"
    )
    lines.append("| --- | ---: | ---: | ---: | ---: | ---: |")
    for dt, row in report["rare_session_forensics"].items():
        sn = row["scenario_net"]

        def _sc(name: str, _sn: Mapping[str, Any] = sn) -> str:
            entry = _sn.get(name)
            if not entry or not entry["complete_net_available"] or entry["net_1_2_5_bps"] is None:
                return "n/a"
            return _fmt_usd(entry["net_1_2_5_bps"].get("1"))

        lines.append(
            f"| `{dt}` | {_sc('baseline_5m_v50_sizing')} | {_sc('v50_full_protective')} | "
            f"{_sc('v50_full_retrace_close')} | {_sc('latency_plus_1bar_5m_causal')} | "
            f"{_sc('v50_full_latency_plus_1bar_5m')} |"
        )
    lines.append("")
    return "\n".join(lines)


def run_falsification_study(
    panel_5m: CompactPanel,
    signal_builder: Callable[[], SignalGenerator],
    *,
    signal_source: dict[str, Any],
    open_1m_panel: CompactPanel | None = None,
    max_notional_usd: float = 18_554.68,
    max_stop_risk_usd: float = 166.99,
    max_hold_minutes: int = 45,
    stress_bps: tuple[float, ...] = DEFAULT_STRESS_BPS,
    n_boot: int = DEFAULT_BOOTSTRAP_DRAWS,
    block_size: int = DEFAULT_BOOTSTRAP_BLOCK,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
    verify_causality: bool = True,
) -> dict[str, Any]:
    """Run the complete causal friction, v50 protective, hold-time, and 1m cross-resolution falsification."""
    strategy_name = str(signal_source["strategy_name"])
    rules_hash = str(signal_source["rules_hash"])
    uncached_fn = signal_builder()
    cached_fn = _build_proposal_cache(panel_5m, uncached_fn)

    scenario_configs: list[tuple[str, OneSlotReplayConfig]] = [
        (
            "baseline_5m_v50_sizing",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "causal_sizing_5m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                sizing_basis="causal_decision_conservative",
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_be30_hold",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_limit_slippage_bps=None,
                min_effective_stop_bps=None,
                protective_stop_limit_collar_bps=None,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_be30_retrace_close",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                breakeven_on_retrace="immediate_exit_next_open",
                entry_limit_slippage_bps=None,
                min_effective_stop_bps=None,
                protective_stop_limit_collar_bps=None,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_entry_limit_5bp",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                sizing_basis="causal_decision_conservative",
                entry_limit_slippage_bps=5.0,
                min_effective_stop_bps=15.0,
                price_tick_size_usd=0.01,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_entry_drift_and_limit_5bp",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                sizing_basis="causal_decision_conservative",
                entry_limit_slippage_bps=5.0,
                entry_quote_drift_cap_bps=5.0,
                min_effective_stop_bps=15.0,
                price_tick_size_usd=0.01,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_full_protective",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_full_retrace_close",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                breakeven_on_retrace="immediate_exit_next_open",
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_full_plus_trailing_50_30",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                trailing_arm_bps=50.0,
                trailing_offset_bps=30.0,
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "adverse_fill_mid_5m",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                sizing_basis="causal_decision_conservative",
                entry_fill_mode="adverse_bar_mid",
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "adverse_fill_mid_v50_full",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_fill_mode="adverse_bar_mid",
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "latency_plus_1bar_5m_legacy_sizing",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=1,
                sizing_basis="entry_open",
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "latency_plus_1bar_5m_causal",
            OneSlotReplayConfig(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=1,
                sizing_basis="causal_decision_conservative",
                stress_bps_per_side=stress_bps,
            ),
        ),
        (
            "v50_full_latency_plus_1bar_5m",
            v50_protective_replay_config(
                max_notional_usd=max_notional_usd,
                max_stop_risk_usd=max_stop_risk_usd,
                max_hold_minutes=max_hold_minutes,
                entry_delay_bars=1,
                stress_bps_per_side=stress_bps,
            ),
        ),
    ]

    scenario_reports: dict[str, dict[str, Any]] = {}
    scenario_summaries: dict[str, dict[str, Any]] = {}
    analytics: dict[str, dict[str, Any]] = {}

    for label, cfg in scenario_configs:
        rep = run_one_slot_replay(
            panel_5m,
            cached_fn,
            cfg,
            strategy_name=strategy_name,
            rules_hash=rules_hash,
            include_trades=(label in _ANALYTICS_SCENARIOS or label in _KEY_RARE_DAY_SCENARIOS),
        )
        scenario_reports[label] = rep
        scenario_summaries[label] = _compact_scenario_summary(rep)
        if label in _ANALYTICS_SCENARIOS:
            analytics[label] = _compute_scenario_analytics(rep, n_boot=n_boot, block_size=block_size, seed=seed)

    # Hold-time sensitivity sweep (override_proposal_max_hold=True)
    hold_time_sweep: dict[str, dict[str, Any]] = {}
    for hm in HOLD_TIME_SWEEP_MINUTES:
        key = "EOD" if hm is None else f"{hm}m"
        c_cfg = OneSlotReplayConfig(
            max_notional_usd=max_notional_usd,
            max_stop_risk_usd=max_stop_risk_usd,
            max_hold_minutes=hm,
            override_proposal_max_hold=True,
            sizing_basis="causal_decision_conservative",
            stress_bps_per_side=stress_bps,
        )
        v_cfg = v50_protective_replay_config(
            max_notional_usd=max_notional_usd,
            max_stop_risk_usd=max_stop_risk_usd,
            max_hold_minutes=hm,
            override_proposal_max_hold=True,
            stress_bps_per_side=stress_bps,
        )
        hold_time_sweep[key] = {
            "causal_sizing": _compact_scenario_summary(
                run_one_slot_replay(panel_5m, cached_fn, c_cfg, strategy_name=strategy_name, rules_hash=rules_hash)
            ),
            "v50_full_protective": _compact_scenario_summary(
                run_one_slot_replay(panel_5m, cached_fn, v_cfg, strategy_name=strategy_name, rules_hash=rules_hash)
            ),
        }

    # Optional 1m cross-resolution validation
    early_close_dates = tuple(str(s["session"]) for s in scenario_reports["baseline_5m_v50_sizing"]["skipped_sessions"])
    validation_1m_raw: dict[str, Any] | None = None
    validation_1m_public: dict[str, Any] | None = None
    if open_1m_panel is not None:
        validation_1m_raw = _build_1m_validation(
            panel_5m,
            open_1m_panel,
            scenario_reports["baseline_5m_v50_sizing"],
            cached_fn,
            early_close_dates,
            max_notional_usd=max_notional_usd,
            max_stop_risk_usd=max_stop_risk_usd,
            max_hold_minutes=max_hold_minutes,
            stress_bps=stress_bps,
        )
        validation_1m_public = {k: v for k, v in validation_1m_raw.items() if not k.startswith("_")}

    rare_forensics, incomplete_baseline_sessions = _build_rare_session_forensics(scenario_reports, validation_1m_raw)

    causality_checks: dict[str, Any] = {}
    if verify_causality:
        base_cfg = dict(scenario_configs)["baseline_5m_v50_sizing"]
        lat_cfg = dict(scenario_configs)["v50_full_latency_plus_1bar_5m"]
        causality_checks["baseline_5m_v50_sizing"] = verify_one_slot_causality(panel_5m, uncached_fn, base_cfg)
        causality_checks["v50_full_latency_plus_1bar_5m"] = verify_one_slot_causality(panel_5m, uncached_fn, lat_cfg)

    return {
        "schema": "bayn.intraday.one-slot-falsification.v1",
        "research_only": True,
        "development_proxy": True,
        "execution_authority": "none",
        "signal_source": signal_source,
        "dataset": {
            "catalog_name": panel_5m.catalog_name,
            "sha256": panel_5m.sha256,
            "bar_minutes": panel_5m.bar_minutes,
            "sessions_total": len(panel_5m.dates),
            "symbols_total": len(panel_5m.symbols),
            "early_close_dates_skipped": list(early_close_dates),
        },
        "limits": {
            "max_notional_usd": max_notional_usd,
            "max_stop_risk_usd": max_stop_risk_usd,
            "max_hold_minutes": max_hold_minutes,
            "stress_bps_per_side": list(stress_bps),
        },
        "causality_checks": causality_checks,
        "scenarios": scenario_summaries,
        "hold_time_sweep": hold_time_sweep,
        "analytics": analytics,
        "open_1m_validation": validation_1m_public,
        "incomplete_baseline_sessions": incomplete_baseline_sessions,
        "rare_session_forensics": rare_forensics,
    }


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=str, help="locally staged DEV core-5m compact .npz path")
    parser.add_argument("--sha256", required=True, help="catalog-pinned SHA-256 of the core-5m DEV panel")
    parser.add_argument("--open-1m", type=str, default=None, help="optional locally staged open-1m compact .npz path")
    parser.add_argument("--open-1m-sha256", type=str, default=None, help="catalog-pinned SHA-256 of open-1m panel")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--signal-module", type=str, help="importable bayn_research.intraday.* signal module")
    group.add_argument("--signal-file", type=str, help="external signal .py path (overlay testing; never copied)")
    parser.add_argument(
        "--signal-factory",
        type=str,
        default="make_residual_reversion_signal",
        help="callable factory name inside signal module/file",
    )
    parser.add_argument("--max-notional-usd", type=float, default=18_554.68)
    parser.add_argument("--max-stop-risk-usd", type=float, default=166.99)
    parser.add_argument("--max-hold-minutes", type=int, default=45)
    parser.add_argument("--no-verify-causality", action="store_true", help="skip causality perturbation audit")
    parser.add_argument("--output-dir", required=True, type=str, help="private output directory outside Git checkout")
    args = parser.parse_args(argv)

    if (args.open_1m is None) != (args.open_1m_sha256 is None):
        parser.error("--open-1m and --open-1m-sha256 must be provided together")

    panel_5m = load_compact_panel(args.dataset, args.sha256)
    open_1m = load_compact_panel(args.open_1m, args.open_1m_sha256) if args.open_1m is not None else None
    signal_builder, signal_source = _load_signal_spec(
        signal_module=args.signal_module,
        signal_file=args.signal_file,
        signal_factory=args.signal_factory,
    )
    report = run_falsification_study(
        panel_5m,
        signal_builder,
        signal_source=signal_source,
        open_1m_panel=open_1m,
        max_notional_usd=args.max_notional_usd,
        max_stop_risk_usd=args.max_stop_risk_usd,
        max_hold_minutes=args.max_hold_minutes,
        verify_causality=not args.no_verify_causality,
    )
    summary_md = _render_markdown_summary(report)
    digests = _write_verified_outputs(
        Path(args.output_dir),
        {
            "shockproof-falsification-report.json": _canonical_json(report),
            "shockproof-falsification-summary.md": (summary_md.rstrip() + "\n").encode("utf-8"),
        },
    )
    print(
        json.dumps(
            {
                "output_dir": str(Path(args.output_dir).resolve()),
                "sha256": digests,
                "causality_checks": report["causality_checks"],
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
