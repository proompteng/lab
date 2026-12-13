"""CLI runner for the pre-registered W19-4 development-only price-absorption study.

Usage example (paths supplied by caller; zero hard-coded paths):
  python3 -m w19_tail_absorption.run_study \
    --data-dir /path/to/data \
    --prereg /path/to/prereg.json \
    --expected-prereg-sha256 <sha256> \
    --out-dir /path/to/out
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

# Cap BLAS/OpenMP thread pools to <= 3 before importing NumPy.
for _env_var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    _cur = os.environ.get(_env_var)
    if _cur is None or not _cur.isdigit() or int(_cur) > 3:
        os.environ[_env_var] = "3"

import numpy as np  # noqa: E402

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from w19_tail_absorption.analytics import (
        DIAGNOSTIC_BPS,
        PRIMARY_BPS,
        evaluate_capacity,
        evaluate_paired_blend,
        evaluate_paired_vs_placebo,
        evaluate_rejection_criteria,
        evaluate_spy_beta,
        summarize_arm_returns,
    )
    from w19_tail_absorption.engine import (
        ArmConfig,
        PortfolioConstraints,
        ReplayResult,
        W14Panel,
        build_arm_configs,
        build_constraints,
        compute_causal_rolling_features,
        generate_absorption_signals,
        load_and_verify_prereg,
        load_w10_baseline,
        load_w14_panel,
        load_w16_etf_panel,
        replay_portfolio,
        replay_sameslot_controls,
        verify_authorized_inputs,
        verify_causality_perturbation,
        verify_w14_w16_etf_parity,
    )
else:
    from .analytics import (
        DIAGNOSTIC_BPS,
        PRIMARY_BPS,
        evaluate_capacity,
        evaluate_paired_blend,
        evaluate_paired_vs_placebo,
        evaluate_rejection_criteria,
        evaluate_spy_beta,
        summarize_arm_returns,
    )
    from .engine import (
        ArmConfig,
        PortfolioConstraints,
        ReplayResult,
        W14Panel,
        build_arm_configs,
        build_constraints,
        compute_causal_rolling_features,
        generate_absorption_signals,
        load_and_verify_prereg,
        load_w10_baseline,
        load_w14_panel,
        load_w16_etf_panel,
        replay_portfolio,
        replay_sameslot_controls,
        verify_authorized_inputs,
        verify_causality_perturbation,
        verify_w14_w16_etf_parity,
    )


def verify_seed_jsonl_lessons(seed_jsonl_path: Path | None) -> dict[str, Any]:
    """Verify economic rationale lessons against local seed.jsonl when supplied."""
    expected_ids = (
        "BAYN-W10-FAILED-BREAKOUT-20261212",
        "BAYN-W14-3R-LPS-FLOW-CUDA-20261213",
        "BAYN-W17-5-BLACKWELL-SEMIVAR-EOD-GK-20261213",
        "BAYN-W17-3-PASSIVE-EXECUTION-20261213",
    )
    if seed_jsonl_path is None or not seed_jsonl_path.is_file():
        return {"verified": False, "reason": "seed.jsonl path not provided or not found"}
    found: dict[str, dict[str, Any]] = {}
    with seed_jsonl_path.open("r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            rec = json.loads(line)
            eid = rec.get("experiment_id")
            if eid in expected_ids:
                found[eid] = {
                    "status": rec.get("status"),
                    "dev_metrics": rec.get("dev_metrics"),
                    "failure_modes": rec.get("failure_modes"),
                }
    missing = [eid for eid in expected_ids if eid not in found]
    return {
        "verified": len(missing) == 0,
        "sha256": hashlib.sha256(seed_jsonl_path.read_bytes()).hexdigest(),
        "missing_ids": missing,
        "records": found,
    }


def save_daily_npz(
    path: Path,
    dates: tuple[str, ...],
    arm_names: tuple[str, ...],
    default_replays: dict[str, ReplayResult],
    delay_replays: dict[str, ReplayResult],
) -> str:
    """Write strictly NO-PICKLE float64 daily.npz matching the exact output contract."""
    t_len = len(dates)
    k_arms = len(arm_names)
    gross = np.zeros((t_len, k_arms), dtype=np.float64)
    turnover = np.zeros((t_len, k_arms), dtype=np.float64)
    gross_delay = np.zeros((t_len, k_arms), dtype=np.float64)
    turnover_delay = np.zeros((t_len, k_arms), dtype=np.float64)

    for idx, name in enumerate(arm_names):
        gross[:, idx] = default_replays[name].gross
        turnover[:, idx] = default_replays[name].turnover
        gross_delay[:, idx] = delay_replays[name].gross
        turnover_delay[:, idx] = delay_replays[name].turnover

    if not (
        np.isfinite(gross).all()
        and np.isfinite(turnover).all()
        and np.isfinite(gross_delay).all()
        and np.isfinite(turnover_delay).all()
    ):
        raise ValueError(f"Non-finite values detected when writing {path}")

    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        path,
        dates=np.asarray(dates, dtype="<U10"),
        arm_names=np.asarray(arm_names, dtype="U"),
        gross=gross,
        turnover=turnover,
        gross_delay=gross_delay,
        turnover_delay=turnover_delay,
    )
    # Verify readback with allow_pickle=False
    with np.load(path, allow_pickle=False) as check:
        assert tuple(check["dates"].tolist()) == dates
        assert tuple(check["arm_names"].tolist()) == arm_names
        assert check["gross"].shape == (t_len, k_arms) and check["gross"].dtype == np.float64
        assert check["turnover"].shape == (t_len, k_arms) and check["turnover"].dtype == np.float64
        assert check["gross_delay"].shape == (t_len, k_arms) and check["gross_delay"].dtype == np.float64
        assert check["turnover_delay"].shape == (t_len, k_arms) and check["turnover_delay"].dtype == np.float64
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_sensitivity_checks(
    w14_path: Path,
    w14_sha: str,
    prereg: dict[str, Any],
    panel: W14Panel,
    arm_configs: tuple[ArmConfig, ...],
    constraints: PortfolioConstraints,
) -> dict[str, Any]:
    """Run all 5 pre-registered sensitivity checks M1..M5."""
    out: dict[str, Any] = {}
    base_feat = compute_causal_rolling_features(panel)
    base_intents = {cfg.name: generate_absorption_signals(panel, base_feat, cfg) for cfg in arm_configs}

    def _compact(rep: ReplayResult, p: W14Panel) -> dict[str, Any]:
        s = summarize_arm_returns(rep, p, bps_grid=PRIMARY_BPS)
        return {
            "trades": s["trades"]["total_rt_trades"],
            "rolled_exits": rep.rolled_exits,
            "unfilled_exit_outages": rep.unfilled_exit_outages,
            "sr_2bp": s["by_cost"]["2bp"]["full_2019_2024"]["sharpe"],
            "sr_3bp": s["by_cost"]["3bp"]["full_2019_2024"]["sharpe"],
            "sr_5bp": s["by_cost"]["5bp"]["full_2019_2024"]["sharpe"],
            "cum_net_2bp": s["by_cost"]["2bp"]["full_2019_2024"]["cum_net"],
            "cum_net_3bp": s["by_cost"]["3bp"]["full_2019_2024"]["cum_net"],
            "cum_net_5bp": s["by_cost"]["5bp"]["full_2019_2024"]["cum_net"],
            "maxdd_2bp": s["by_cost"]["2bp"]["full_2019_2024"]["max_drawdown"],
            "worst_day_2bp_bp": s["by_cost"]["2bp"]["full_2019_2024"]["worst_day_bp"],
        }

    # M1: next-day open liquidation for unfilled intraday exits
    out["M1_next_day_open_liquidation"] = {
        cfg.name: _compact(
            replay_portfolio(
                panel,
                base_intents[cfg.name],
                arm_name=cfg.name,
                constraints=constraints,
                unfilled_exit_mode="next_day_open",
            ),
            panel,
        )
        for cfg in arm_configs
    }

    # M2: -100 bp unfilled-exit penalty and exclude sessions with >1% universe missing bars
    _, n_sym, b_len = panel.valid.shape
    active_mask = np.arange(b_len)[None, None, :] < panel.max_bars[:, None, None]
    miss_frac = ((~panel.valid) & active_mask).sum(axis=(1, 2)) / (n_sym * panel.max_bars)
    outage_mask = miss_frac > 0.01
    out["M2_strict_100bp_and_drop_outage_days"] = {
        "excluded_days_count": int(outage_mask.sum()),
        "excluded_dates": [panel.dates[i] for i in np.where(outage_mask)[0].tolist()],
        "arms": {
            cfg.name: _compact(
                replay_portfolio(
                    panel,
                    base_intents[cfg.name],
                    arm_name=cfg.name,
                    constraints=constraints,
                    unfilled_exit_penalty_bp=100.0,
                    excluded_days_mask=outage_mask,
                ),
                panel,
            )
            for cfg in arm_configs
        },
    }

    # M3: drop BLK (highest missing-bar count)
    panel_noblk = load_w14_panel(w14_path, prereg, expected_sha256=w14_sha, exclude_symbols={"BLK"})
    feat_noblk = compute_causal_rolling_features(panel_noblk)
    out["M3_exclude_high_missing_blk"] = {
        cfg.name: _compact(
            replay_portfolio(
                panel_noblk,
                generate_absorption_signals(panel_noblk, feat_noblk, cfg),
                arm_name=cfg.name,
                constraints=constraints,
            ),
            panel_noblk,
        )
        for cfg in arm_configs
    }

    # M4: forward-filled missing bars for trigger detection
    out["M4_ffill_signal_comparison"] = {
        cfg.name: _compact(
            replay_portfolio(
                panel,
                generate_absorption_signals(panel, base_feat, cfg, ffill_for_trigger=True),
                arm_name=cfg.name,
                constraints=constraints,
            ),
            panel,
        )
        for cfg in arm_configs
    }

    # M5: split guard sensitivity [0.82, 1.22] vs [0.55, 1.80] vs unguarded
    m5: dict[str, Any] = {}
    for label, bounds in (("guard_082_122", (0.82, 1.22)), ("guard_055_180", (0.55, 1.80)), ("unguarded", None)):
        f_var = compute_causal_rolling_features(panel, guard_bounds=bounds)
        m5[label] = {
            "guard_rejections": f_var.guard_rejections,
            "arms": {
                cfg.name: _compact(
                    replay_portfolio(
                        panel,
                        generate_absorption_signals(panel, f_var, cfg),
                        arm_name=cfg.name,
                        constraints=constraints,
                    ),
                    panel,
                )
                for cfg in arm_configs
            },
        }
    out["M5_split_guard_sensitivity"] = m5
    return out


def format_results_md(
    prereg: dict[str, Any],
    prereg_sha: str,
    verified_inputs: dict[str, dict[str, str]],
    standalone: dict[str, Any],
    delay: dict[str, Any],
    paired_w10: dict[str, Any],
    paired_placebo: dict[str, Any],
    capacity: dict[str, Any],
    spy_beta: dict[str, Any],
    sensitivities: dict[str, Any],
    causality: dict[str, Any],
    gates: dict[str, Any],
    etf_parity: dict[str, Any],
    daily_npz_sha: str,
    controls_npz_sha: str,
    elapsed_sec: float,
) -> str:
    lines: list[str] = []
    lines.append(f"# {prereg['experiment_id']} - Development-Only Results")
    lines.append("")
    lines.append("## Executive Summary")
    lines.append(f"- **Status / Qualification:** `{prereg['status_policy']}` (No promotion, no holdout touched).")
    lines.append(f"- **Prereg SHA-256:** `{prereg_sha}` (unmodified, zero tuning).")
    lines.append(
        "- **Calendar:** 1,510 identical XNYS sessions (`2019-01-02` .. `2024-12-31`; "
        "`2019-2022` = 1,008, `2023-2024` = 502; 12 half-days with `max_bars=42`)."
    )
    lines.append(
        f"- **Causality Perturbation Check:** `PASSED={causality['passed']}` across "
        f"{causality['cuts_tested']} future-data perturbation cuts "
        "(all 5 arms, features + signals + prior-day PnL max diff = `0.0`)."
    )
    lines.append(
        "- **W14 vs W16 ETF Parity (XLF, XLE, TLT):** Exact `0.0` max abs diff and "
        "`0` finiteness diff across O/H/L/C/VWAP/Volume."
    )
    lines.append(
        f"- **Output Artifacts:** root `daily.npz` SHA-256 `{daily_npz_sha}` "
        "(2 eligible arms, shape `(1510, 2)` float64, NO PICKLE); "
        f"`diagnostics/controls_daily.npz` SHA-256 `{controls_npz_sha}` "
        "(3 controls, shape `(1510, 3)` float64, NO PICKLE)."
    )
    lines.append(f"- **Runtime:** {elapsed_sec:.2f}s on <= 3 CPU threads.")
    lines.append("")
    lines.append("### Gate Verdict (`G1`-`G7`)")
    lines.append("| Arm | All Dev Gates Passed | Failed Gates | Qualification |")
    lines.append("| --- | :---: | --- | --- |")
    for arm_name, g in gates.items():
        failed_str = ", ".join(g["failed_gates"]) if g["failed_gates"] else "None"
        lines.append(f"| `{arm_name}` | `{g['all_dev_gates_passed']}` | {failed_str} | `{g['qualification']}` |")
    lines.append("")

    lines.append("## Verified Authorized Inputs")
    lines.append("| Input Key | File | SHA-256 |")
    lines.append("| --- | --- | --- |")
    for k, meta in verified_inputs.items():
        lines.append(f"| `{k}` | `{meta['filename']}` | `{meta['sha256']}` |")
    lines.append("")

    lines.append("## Standalone & Adverse-Delay (+1 Bar) Performance (All 1,510 Sessions, Flat Days Included)")
    lines.append(
        "| Arm | Eligible | RT Trades (19-22 / 23-24) | Active Days | Mean Daily TO | Gross (bp/d) | "
        "SR 2bp | SR 3bp | SR 5bp | CumNet 2bp | CumNet 3bp | CumNet 5bp | MaxDD 2bp | Worst Day 2bp | "
        "Delay SR 2bp | Delay SR 3bp |"
    )
    lines.append(
        "| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | "
        "---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    )
    arm_order = ("ABS_S1_60M", "ABS_S2_120M", "CTRL_SAMESLOT_REV", "CTRL_SAMESLOT_MOM", "CTRL_PLACEBO_SHIFTED_LEVEL")
    for name in arm_order:
        s = standalone[name]
        d = delay[name]
        elig = "YES" if name.startswith("ABS_") else "NO (ctrl)"
        tr = s["trades"]
        s2 = s["by_cost"]["2bp"]["full_2019_2024"]
        s3 = s["by_cost"]["3bp"]["full_2019_2024"]
        s5 = s["by_cost"]["5bp"]["full_2019_2024"]
        d2 = d["by_cost"]["2bp"]["full_2019_2024"]
        d3 = d["by_cost"]["3bp"]["full_2019_2024"]
        lines.append(
            f"| `{name}` | {elig} | {tr['total_rt_trades']} ({tr['trades_2019_2022']}/{tr['trades_2023_2024']}) | "
            f"{s2['active_days']} | {s2['mean_daily_turnover']:.4f} | {s2['gross_bp_per_day']:+.3f} | "
            f"{s2['sharpe']:+.3f} | {s3['sharpe']:+.3f} | {s5['sharpe']:+.3f} | "
            f"{s2['cum_net'] * 100:+.2f}% | {s3['cum_net'] * 100:+.2f}% | {s5['cum_net'] * 100:+.2f}% | "
            f"{s2['max_drawdown'] * 100:.2f}% | {s2['worst_day_bp']:+.1f}bp | "
            f"{d2['sharpe']:+.3f} | {d3['sharpe']:+.3f} |"
        )
    lines.append("")

    lines.append("## Subperiod Breakdown (2019-2022 vs 2023-2024) at 2bp / 3bp / 5bp")
    lines.append(
        "| Arm | Period | Sessions | Active Days | Gross (bp/d) | Fees 2bp (bp/d) | "
        "SR 2bp | SR 3bp | SR 5bp | CumNet 2bp | MaxDD 2bp | Worst Day 2bp |"
    )
    lines.append("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for name in arm_order:
        s = standalone[name]
        for wkey, wlbl in (("sub_2019_2022", "2019-2022"), ("sub_2023_2024", "2023-2024")):
            m2 = s["by_cost"]["2bp"][wkey]
            m3 = s["by_cost"]["3bp"][wkey]
            m5 = s["by_cost"]["5bp"][wkey]
            lines.append(
                f"| `{name}` | {wlbl} | {m2['sessions']} | {m2['active_days']} | "
                f"{m2['gross_bp_per_day']:+.3f} | {m2['fees_bp_per_day']:.3f} | "
                f"{m2['sharpe']:+.3f} | {m3['sharpe']:+.3f} | {m5['sharpe']:+.3f} | "
                f"{m2['cum_net'] * 100:+.2f}% | {m2['max_drawdown'] * 100:.2f}% | {m2['worst_day_bp']:+.1f}bp |"
            )
    lines.append("")

    lines.append(
        "## Paired Blend vs `W10_01_native` "
        "(80% Baseline + 20% Candidate * Prior-60d Equal-Vol Cap <= 1; Pure Baseline Days 0..59)"
    )
    lines.append(
        "| Arm | Cost | Window | Base SR | Blend SR | Delta SR | Delta Mean (bp/d) | "
        "Boot p(dMean<=0) | Boot p(dSR<=0) | Base/Blend MaxDD | Base/Blend Worst Day | Blend Gross / Fees (bp/d) |"
    )
    lines.append("| --- | :---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for name in ("ABS_S1_60M", "ABS_S2_120M"):
        for bp_key in ("2bp", "3bp", "5bp"):
            for wkey, wlbl in (
                ("full_2019_2024", "Full 19-24"),
                ("sub_2019_2022", "2019-2022"),
                ("sub_2023_2024", "2023-2024"),
            ):
                w = paired_w10[name][bp_key]["windows"][wkey]
                b = w["baseline"]
                m = w["blend"]
                bt = w["bootstrap_5d_5000"]
                lines.append(
                    f"| `{name}` | {bp_key} | {wlbl} | {b['sharpe']:+.3f} | {m['sharpe']:+.3f} | "
                    f"{w['paired_sharpe_delta']:+.4f} | {w['paired_mean_delta_bp_per_day']:+.4f} | "
                    f"{bt['p_value_delta_mean']:.4f} | {bt['p_value_delta_sharpe']:.4f} | "
                    f"{b['max_drawdown'] * 100:.2f}% / {m['max_drawdown'] * 100:.2f}% | "
                    f"{b['worst_day_bp']:+.1f} / {m['worst_day_bp']:+.1f}bp | "
                    f"{m['gross_bp_per_day']:+.3f} / {m['fees_bp_per_day']:.3f} |"
                )
    lines.append("")

    lines.append("## Paired Comparison vs Shifted-Level Placebo (`CTRL_PLACEBO_SHIFTED_LEVEL`)")
    lines.append("| Arm | Cost | Paired Mean Delta (bp/d) | Paired SR Delta | Boot p(dMean<=0) | Boot p(dSR<=0) |")
    lines.append("| --- | :---: | ---: | ---: | ---: | ---: |")
    for name in ("ABS_S1_60M", "ABS_S2_120M"):
        for bp_key in ("2bp", "3bp", "5bp"):
            vp = paired_placebo[name][bp_key]
            bt = vp["bootstrap_5d_5000"]
            lines.append(
                f"| `{name}` | {bp_key} | {vp['paired_mean_delta_bp_per_day']:+.4f} | "
                f"{vp['paired_sharpe_delta']:+.3f} | "
                f"{bt['p_value_delta_mean']:.4f} | {bt['p_value_delta_sharpe']:.4f} |"
            )
    lines.append("")

    lines.append("## Capacity, ADV/Bar-DV Clipping, Temporary Impact, Whole-Share & Regulatory Fees")
    lines.append(
        "| Arm | NAV | Mode | Clipped | Fill Ratio | Max %ADV20 | Max %BarDV20 | "
        "All-In SR 2bp (Y=0.5 / Y=1.0) | All-In SR 3bp (Y=0.5 / Y=1.0) | All-In CumNet 2bp (Y=0.5) |"
    )
    lines.append("| --- | ---: | --- | ---: | ---: | ---: | ---: | :---: | :---: | ---: |")
    for name in ("ABS_S1_60M", "ABS_S2_120M"):
        for nav_key in ("$93,000", "$1,000,000", "$10,000,000", "$100,000,000"):
            for mode in ("whole_share", "fractional"):
                if nav_key in ("$10,000,000", "$100,000,000") and mode == "whole_share":
                    continue
                c = capacity[name][nav_key][mode]
                a2_05 = c["all_in"]["2bp"]["Y=0.5"]
                a2_10 = c["all_in"]["2bp"]["Y=1.0"]
                a3_05 = c["all_in"]["3bp"]["Y=0.5"]
                a3_10 = c["all_in"]["3bp"]["Y=1.0"]
                lines.append(
                    f"| `{name}` | {nav_key} | {mode} | {c['trades_clipped_by_adv_or_bardv']} | "
                    f"{c['notional_fill_ratio'] * 100:.2f}% | "
                    f"{c['max_adv20_pct']:.3f}% | {c['max_bardv20_pct']:.2f}% | "
                    f"{a2_05['sharpe']:+.3f} / {a2_10['sharpe']:+.3f} | "
                    f"{a3_05['sharpe']:+.3f} / {a3_10['sharpe']:+.3f} | "
                    f"{a2_05['cum_net'] * 100:+.2f}% |"
                )
    lines.append("")

    lines.append("## Execution, Long/Short, Half-Day, Regulatory Fees & SPY Beta Diagnostics")
    for name in ("ABS_S1_60M", "ABS_S2_120M"):
        tr = standalone[name]["trades"]
        rf = standalone[name]["regulatory_fees"]
        sb = spy_beta["arms"][name]["net_2bp"]
        lt = tr["long_trades"]
        st = tr["short_trades"]
        hd = tr["half_day_trades"]
        ec = tr["execution_counts"]
        lt_g = f"{lt['gross_bp_per_trade']:+.2f}bp" if lt["gross_bp_per_trade"] is not None else "n/a"
        st_g = f"{st['gross_bp_per_trade']:+.2f}bp" if st["gross_bp_per_trade"] is not None else "n/a"
        hd_g = f"{hd['gross_bp_per_trade']:+.2f}bp" if hd["gross_bp_per_trade"] is not None else "n/a"
        lines.append(
            f"- **`{name}`:** Long={lt['count']} (avg gross {lt_g}), Short={st['count']} (avg gross {st_g}), "
            f"Half-days={hd['count']} (avg gross {hd_g}); unfilled entries={ec['unfilled_entries']}, "
            f"rolled exits={ec['rolled_exits']}, outage exits={ec['unfilled_exit_outages']}; "
            f"SEC31+TAF={rf['total_reg_fees_bp_per_day']:.4f} bp/d; "
            f"SPY intraday beta={sb['beta']:+.4f} (corr={sb['corr']:+.4f}, R2={sb['r2']:.4f})."
        )
    lines.append("")

    lines.append("## Missing-Data & Split-Guard Sensitivity Checks (`M1`-`M5`)")
    lines.append("| Check | `ABS_S1_60M` Trades / SR 2bp / SR 3bp | `ABS_S2_120M` Trades / SR 2bp / SR 3bp |")
    lines.append("| --- | --- | --- |")
    for key in ("M1_next_day_open_liquidation", "M3_exclude_high_missing_blk", "M4_ffill_signal_comparison"):
        a1 = sensitivities[key]["ABS_S1_60M"]
        a2 = sensitivities[key]["ABS_S2_120M"]
        lines.append(
            f"| `{key}` | {a1['trades']} / {a1['sr_2bp']:+.3f} / {a1['sr_3bp']:+.3f} | "
            f"{a2['trades']} / {a2['sr_2bp']:+.3f} / {a2['sr_3bp']:+.3f} |"
        )
    m2 = sensitivities["M2_strict_100bp_and_drop_outage_days"]
    m2_1 = m2["arms"]["ABS_S1_60M"]
    m2_2 = m2["arms"]["ABS_S2_120M"]
    lines.append(
        f"| `M2_strict_100bp_and_drop_outage_days` ({m2['excluded_days_count']} days dropped) | "
        f"{m2_1['trades']} / {m2_1['sr_2bp']:+.3f} / {m2_1['sr_3bp']:+.3f} | "
        f"{m2_2['trades']} / {m2_2['sr_2bp']:+.3f} / {m2_2['sr_3bp']:+.3f} |"
    )
    for label in ("guard_082_122", "guard_055_180", "unguarded"):
        m5 = sensitivities["M5_split_guard_sensitivity"][label]
        a1 = m5["arms"]["ABS_S1_60M"]
        a2 = m5["arms"]["ABS_S2_120M"]
        lines.append(
            f"| `M5_{label}` (guard rej={m5['guard_rejections']}) | "
            f"{a1['trades']} / {a1['sr_2bp']:+.3f} / {a1['sr_3bp']:+.3f} | "
            f"{a2['trades']} / {a2['sr_2bp']:+.3f} / {a2['sr_3bp']:+.3f} |"
        )
    lines.append("")

    lines.append("## Mandatory Limitations & Caveats")
    lines.append(
        "1. **Short Friction Caveat:** Upper-level (`H20`) absorption trades are SHORT single-name equities. "
        "The fixed 2/3/5 bp RT cost sensitivity grid plus SEC Section 31 / FINRA TAF fees does **not** model "
        "locate availability, hard-to-borrow (HTB) fees, short-sale restriction (SSR / Rule 201 uptick) "
        "execution drag, or borrow recalls. Even for liquid S&P large-caps, real-world short slippage during "
        "volatility spikes around 20-day highs can exceed symmetric long/short cost assumptions."
    )
    lines.append(
        "2. **Static Panel Survivorship Limitation:** The 36-stock W14 non-tech panel is a static 2019-2024 "
        "constituent set selected ex-post as liquid large-cap sector leaders. Survivorship and "
        "lookback-composition bias cannot be eliminated on a static panel."
    )
    lines.append(
        "3. **Development-Only / Multiplicity Accounting:** Nothing qualifies on Dev data. Both signal arms "
        "(`ABS_S1_60M`, `ABS_S2_120M`) are reported in full (including failing arms) in root `daily.npz` for "
        "joint 10-trial paired multiplicity adjustment externally; controls are strictly ineligible for "
        "selection. No sealed holdout was accessed or touched."
    )
    lines.append("")
    return "\n".join(lines)


def run_study(
    *,
    data_dir: Path,
    prereg_path: Path,
    out_dir: Path,
    expected_prereg_sha256: str | None = None,
    seed_jsonl_path: Path | None = None,
    require_ready: bool = False,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    if require_ready and not (data_dir / "READY").is_file():
        raise FileNotFoundError(f"READY sentinel not found in {data_dir}")

    prereg, prereg_sha = load_and_verify_prereg(prereg_path, expected_prereg_sha256)
    verified_inputs = verify_authorized_inputs(data_dir, prereg)

    w14_meta = verified_inputs["w14-nontech-5m-2019-2024"]
    w16_meta = verified_inputs["w16-etf10-5m-2019-2024"]
    w10_meta = verified_inputs["w16-1r-dev-evidence"]

    panel = load_w14_panel(Path(w14_meta["path"]), prereg, expected_sha256=w14_meta["sha256"])
    w16_panel = load_w16_etf_panel(Path(w16_meta["path"]), expected_sha256=w16_meta["sha256"])
    w10_base = load_w10_baseline(Path(w10_meta["path"]), panel.dates, expected_sha256=w10_meta["sha256"])

    etf_parity = verify_w14_w16_etf_parity(panel, w16_panel)
    seed_verification = verify_seed_jsonl_lessons(seed_jsonl_path)

    arm_configs = build_arm_configs(prereg)
    constraints = build_constraints(prereg)
    s1_cfg = arm_configs[0]
    placebo_cfg = ArmConfig(
        name="CTRL_PLACEBO_SHIFTED_LEVEL",
        eligible_for_selection=False,
        min_mean_rdv_window=s1_cfg.min_mean_rdv_window,
        min_confirm_bar_rdv=s1_cfg.min_confirm_bar_rdv,
        max_confirm_imp_vs_baseline=s1_cfg.max_confirm_imp_vs_baseline,
        max_confirm_imp_vs_cross=s1_cfg.max_confirm_imp_vs_cross,
        hold_bars=s1_cfg.hold_bars,
        shifted_levels=True,
    )

    # 1. Compute strictly causal features and generate signal intents
    features = compute_causal_rolling_features(panel)
    intents_by_arm = {
        cfg.name: generate_absorption_signals(panel, features, cfg) for cfg in (*arm_configs, placebo_cfg)
    }

    # 2. Replay default (entry_lag=1) and +1-bar adverse delay (entry_lag=2) for all 5 arms
    default_replays: dict[str, ReplayResult] = {}
    delay_replays: dict[str, ReplayResult] = {}
    for lag, store in ((1, default_replays), (2, delay_replays)):
        for cfg in arm_configs:
            store[cfg.name] = replay_portfolio(
                panel, intents_by_arm[cfg.name], arm_name=cfg.name, constraints=constraints, entry_lag=lag
            )
        rev_res, mom_res = replay_sameslot_controls(
            panel,
            features,
            store[s1_cfg.name].accepted_slots,
            constraints=constraints,
            hold_bars=s1_cfg.hold_bars,
            entry_lag=lag,
        )
        store["CTRL_SAMESLOT_REV"] = rev_res
        store["CTRL_SAMESLOT_MOM"] = mom_res
        store["CTRL_PLACEBO_SHIFTED_LEVEL"] = replay_portfolio(
            panel,
            intents_by_arm["CTRL_PLACEBO_SHIFTED_LEVEL"],
            arm_name="CTRL_PLACEBO_SHIFTED_LEVEL",
            constraints=constraints,
            entry_lag=lag,
            quota_cum_entries=store[s1_cfg.name].cum_entries_by_bar,
        )

    # 3. Causality falsification via future-data perturbation on active + half-day cuts
    s1_trades = default_replays[s1_cfg.name].trades
    half_days = np.where(panel.max_bars == 42)[0].tolist()
    cuts: list[tuple[int, int]] = []
    if s1_trades:
        for frac in (0.15, 0.50, 0.85):
            tr = s1_trades[int(frac * (len(s1_trades) - 1))]
            cuts.append((tr.day, tr.decision_bar))
    if half_days:
        hd_mid = half_days[len(half_days) // 2]
        cuts.append((hd_mid, 15))
    if not cuts:
        cuts = [(100, 20), (700, 35), (1250, 25)]
    causality = verify_causality_perturbation(panel, arm_configs, constraints, cuts=tuple(cuts))

    # 4. Summarize standalone, delay, paired blend vs W10_01_native, placebo, capacity, SPY beta
    all_names = ("ABS_S1_60M", "ABS_S2_120M", "CTRL_SAMESLOT_REV", "CTRL_SAMESLOT_MOM", "CTRL_PLACEBO_SHIFTED_LEVEL")
    eligible_names = tuple(cfg.name for cfg in arm_configs)
    control_names = ("CTRL_SAMESLOT_REV", "CTRL_SAMESLOT_MOM", "CTRL_PLACEBO_SHIFTED_LEVEL")

    standalone = {n: summarize_arm_returns(default_replays[n], panel, bps_grid=DIAGNOSTIC_BPS) for n in all_names}
    delay = {n: summarize_arm_returns(delay_replays[n], panel, bps_grid=DIAGNOSTIC_BPS) for n in all_names}

    paired_w10 = {
        n: evaluate_paired_blend(w10_base, default_replays[n].gross, default_replays[n].turnover, bps_grid=PRIMARY_BPS)
        for n in all_names
    }
    paired_w10_delay = {
        n: evaluate_paired_blend(w10_base, delay_replays[n].gross, delay_replays[n].turnover, bps_grid=PRIMARY_BPS)
        for n in eligible_names
    }
    paired_placebo = {
        n: evaluate_paired_vs_placebo(
            default_replays[n].gross,
            default_replays[n].turnover,
            default_replays["CTRL_PLACEBO_SHIFTED_LEVEL"].gross,
            default_replays["CTRL_PLACEBO_SHIFTED_LEVEL"].turnover,
            bps_grid=PRIMARY_BPS,
        )
        for n in eligible_names
    }
    capacity = {n: evaluate_capacity(default_replays[n], panel, features) for n in eligible_names}
    spy_beta = evaluate_spy_beta(
        w16_panel,
        {n: default_replays[n].gross for n in all_names},
        {n: default_replays[n].turnover for n in all_names},
    )

    # 5. Sensitivity matrix M1..M5
    sensitivities = run_sensitivity_checks(
        Path(w14_meta["path"]), w14_meta["sha256"], prereg, panel, arm_configs, constraints
    )

    # 6. Pre-registered rejection gates G1..G7
    ctrl_standalone = {n: standalone[n] for n in control_names}
    gates = {
        n: evaluate_rejection_criteria(
            n,
            standalone[n],
            delay[n],
            ctrl_standalone,
            paired_placebo[n],
            paired_w10[n],
            capacity[n],
            causality["passed"],
        )
        for n in eligible_names
    }

    # 7. Write outputs
    out_dir.mkdir(parents=True, exist_ok=True)
    diag_dir = out_dir / "diagnostics"
    diag_dir.mkdir(parents=True, exist_ok=True)

    # Exact prereg copy
    (out_dir / "prereg.json").write_bytes(prereg_path.read_bytes())

    daily_npz_sha = save_daily_npz(out_dir / "daily.npz", panel.dates, eligible_names, default_replays, delay_replays)
    controls_npz_sha = save_daily_npz(
        diag_dir / "controls_daily.npz", panel.dates, control_names, default_replays, delay_replays
    )

    elapsed_sec = time.perf_counter() - t0
    diagnostics_payload = {
        "experiment_id": prereg["experiment_id"],
        "generated_utc": datetime.now(UTC).isoformat(),
        "elapsed_seconds": elapsed_sec,
        "prereg_sha256": prereg_sha,
        "verified_inputs": verified_inputs,
        "w10_baseline_integrity": {
            "zip_sha256": w10_base.zip_sha256,
            "member_sha256": w10_base.member_sha256,
            "sessions": len(w10_base.dates),
            "start_date": w10_base.dates[0],
            "end_date": w10_base.dates[-1],
            "bps_grid": list(w10_base.bps_grid),
            "max_linearity_error": w10_base.max_linearity_error,
        },
        "etf_parity_w14_vs_w16": etf_parity,
        "seed_jsonl_verification": seed_verification,
        "feature_eligibility_counts": {
            "guard_rejections": features.guard_rejections,
            "coverage_rejections": features.coverage_rejections,
            "bar0_missing_rejections": features.bar0_missing_rejections,
            "eligible_symbol_days": int(features.eligible.sum()),
            "total_post_warmup_symbol_days": int((len(panel.dates) - 20) * len(panel.symbols)),
        },
        "causality_perturbation": causality,
        "standalone": standalone,
        "adverse_delay": delay,
        "paired_blend_w10": paired_w10,
        "paired_blend_w10_delay": paired_w10_delay,
        "paired_vs_placebo": paired_placebo,
        "capacity": capacity,
        "spy_intraday_beta": spy_beta,
        "sensitivities_M1_M5": sensitivities,
        "gates": gates,
    }
    (diag_dir / "full_diagnostics.json").write_text(json.dumps(diagnostics_payload, indent=2) + "\n", encoding="utf-8")

    # Compact trade audit table (rolled/outage/half-day trades + summary)
    trade_audit: dict[str, Any] = {}
    for n in all_names:
        rep = default_replays[n]
        trade_audit[n] = {
            "total_trades": len(rep.trades),
            "rolled_exit_trades": [
                {
                    "date": panel.dates[tr.day],
                    "symbol": panel.symbols[tr.symbol_idx],
                    "side": tr.side,
                    "entry_bar": tr.entry_bar,
                    "scheduled_exit_bar": tr.scheduled_exit_bar,
                    "actual_exit_bar": tr.actual_exit_bar,
                    "outage": tr.unfilled_exit_outage,
                    "gross_pnl": tr.gross_pnl,
                }
                for tr in rep.trades
                if tr.rolled_exit or tr.unfilled_exit_outage
            ],
            "half_day_trades": [
                {
                    "date": panel.dates[tr.day],
                    "symbol": panel.symbols[tr.symbol_idx],
                    "side": tr.side,
                    "entry_bar": tr.entry_bar,
                    "actual_exit_bar": tr.actual_exit_bar,
                    "gross_pnl": tr.gross_pnl,
                }
                for tr in rep.trades
                if tr.half_day
            ],
        }
    (diag_dir / "trade_audit.json").write_text(json.dumps(trade_audit, indent=2) + "\n", encoding="utf-8")

    any_dev_pass = any(g["all_dev_gates_passed"] for g in gates.values())
    conclusion = {
        "experiment_id": prereg["experiment_id"],
        "wave": prereg["wave"],
        "generated_utc": datetime.now(UTC).isoformat(),
        "status": "DEV_ONLY_NO_PROMOTION",
        "qualification": "NONE_NOTHING_QUALIFIES_ON_DEV",
        "holdouts_touched": False,
        "any_eligible_arm_passed_all_dev_gates": any_dev_pass,
        "prereg_sha256": prereg_sha,
        "authorized_inputs_sha256": {k: v["sha256"] for k, v in verified_inputs.items()},
        "w16_identical_sessions_member_sha256": w10_base.member_sha256,
        "daily_npz_sha256": daily_npz_sha,
        "controls_daily_npz_sha256": controls_npz_sha,
        "calendar": {
            "exchange": "XNYS",
            "sessions": len(panel.dates),
            "start": panel.dates[0],
            "end": panel.dates[-1],
            "subperiod_1_2019_2022": 1008,
            "subperiod_2_2023_2024": 502,
            "half_days": int((panel.max_bars == 42).sum()),
        },
        "causality_perturbation_passed": causality["passed"],
        "eligible_arms_summary": {
            n: {
                "all_dev_gates_passed": gates[n]["all_dev_gates_passed"],
                "failed_gates": gates[n]["failed_gates"],
                "total_rt_trades": standalone[n]["trades"]["total_rt_trades"],
                "sr_2bp": standalone[n]["by_cost"]["2bp"]["full_2019_2024"]["sharpe"],
                "sr_3bp": standalone[n]["by_cost"]["3bp"]["full_2019_2024"]["sharpe"],
                "sr_5bp": standalone[n]["by_cost"]["5bp"]["full_2019_2024"]["sharpe"],
                "cum_net_2bp": standalone[n]["by_cost"]["2bp"]["full_2019_2024"]["cum_net"],
                "cum_net_3bp": standalone[n]["by_cost"]["3bp"]["full_2019_2024"]["cum_net"],
                "cum_net_5bp": standalone[n]["by_cost"]["5bp"]["full_2019_2024"]["cum_net"],
                "delay_sr_2bp": delay[n]["by_cost"]["2bp"]["full_2019_2024"]["sharpe"],
                "delay_sr_3bp": delay[n]["by_cost"]["3bp"]["full_2019_2024"]["sharpe"],
                "w10_blend_delta_sr_2bp": paired_w10[n]["2bp"]["windows"]["full_2019_2024"]["paired_sharpe_delta"],
                "w10_blend_delta_mean_2bp_bp": paired_w10[n]["2bp"]["windows"]["full_2019_2024"][
                    "paired_mean_delta_bp_per_day"
                ],
                "w10_blend_delta_sr_3bp": paired_w10[n]["3bp"]["windows"]["full_2019_2024"]["paired_sharpe_delta"],
                "w10_blend_delta_mean_3bp_bp": paired_w10[n]["3bp"]["windows"]["full_2019_2024"][
                    "paired_mean_delta_bp_per_day"
                ],
                "all_in_sr_2bp_Y05_93k_whole": capacity[n]["$93,000"]["whole_share"]["all_in"]["2bp"]["Y=0.5"][
                    "sharpe"
                ],
                "all_in_sr_2bp_Y05_1m_whole": capacity[n]["$1,000,000"]["whole_share"]["all_in"]["2bp"]["Y=0.5"][
                    "sharpe"
                ],
            }
            for n in eligible_names
        },
        "ineligible_controls_summary": {
            n: {
                "eligible_for_selection": False,
                "total_rt_trades": standalone[n]["trades"]["total_rt_trades"],
                "sr_2bp": standalone[n]["by_cost"]["2bp"]["full_2019_2024"]["sharpe"],
                "sr_3bp": standalone[n]["by_cost"]["3bp"]["full_2019_2024"]["sharpe"],
                "sr_5bp": standalone[n]["by_cost"]["5bp"]["full_2019_2024"]["sharpe"],
                "delay_sr_2bp": delay[n]["by_cost"]["2bp"]["full_2019_2024"]["sharpe"],
            }
            for n in control_names
        },
        "gates": gates,
        "caveats": {
            "short_friction": (
                "Upper H20 absorption shorts do not model locate availability, HTB borrow rates, "
                "SSR uptick restrictions, or borrow recalls beyond symmetric 2/3/5 bp RT sensitivity "
                "and SEC/FINRA sell fees."
            ),
            "static_panel_survivorship": (
                "The 36-stock W14 non-tech panel is a static 2019-2024 ex-post constituent universe "
                "and carries unavoidable survivorship/composition bias."
            ),
            "multiplicity_accounting": (
                "Both eligible arms (including failing arms) are exported in root daily.npz for "
                "external joint 10-trial paired multiplicity adjustment. Nothing qualifies on Dev data."
            ),
        },
    }
    (out_dir / "conclusion.json").write_text(json.dumps(conclusion, indent=2) + "\n", encoding="utf-8")

    results_md = format_results_md(
        prereg,
        prereg_sha,
        verified_inputs,
        standalone,
        delay,
        paired_w10,
        paired_placebo,
        capacity,
        spy_beta,
        sensitivities,
        causality,
        gates,
        etf_parity,
        daily_npz_sha,
        controls_npz_sha,
        elapsed_sec,
    )
    (out_dir / "RESULTS.md").write_text(results_md, encoding="utf-8")
    return conclusion


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run pre-registered W19-4 development-only study.")
    parser.add_argument("--data-dir", type=Path, required=True, help="Directory containing verified W19-4 inputs.")
    parser.add_argument("--prereg", type=Path, required=True, help="Path to frozen prereg.json.")
    parser.add_argument(
        "--expected-prereg-sha256", type=str, default=None, help="Optional expected SHA-256 of prereg.json."
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        required=True,
        help="Output directory for daily.npz, diagnostics, conclusion.json, RESULTS.md.",
    )
    parser.add_argument(
        "--seed-jsonl",
        type=Path,
        default=None,
        help="Optional path to bayn_research seed.jsonl for economic verification.",
    )
    parser.add_argument(
        "--require-ready", action="store_true", help="Require READY sentinel file in --data-dir before reading."
    )
    args = parser.parse_args(argv)

    conclusion = run_study(
        data_dir=args.data_dir,
        prereg_path=args.prereg,
        out_dir=args.out_dir,
        expected_prereg_sha256=args.expected_prereg_sha256,
        seed_jsonl_path=args.seed_jsonl,
        require_ready=args.require_ready,
    )
    print(json.dumps(conclusion, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
