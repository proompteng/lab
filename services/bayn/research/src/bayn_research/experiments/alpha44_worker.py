"""Execute the fixed ALPHA-44 book family and the unmodified canonical CLI on Colab."""

from __future__ import annotations

import hashlib
import json
import math
import shutil
import subprocess
import sys
import time
from functools import partial
from itertools import pairwise
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import Panel, filing_pivot, load_panel
from bayn_research.experiments.alpha44_protocol import (
    ARMS,
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    BORROW,
    COSTS,
    EMBARGO,
    EXPERIMENT,
    GROUPS,
    HYPOTHESIS,
    LABELS,
    NAME_CAP,
    NATIVE_BOOKS,
    PRIMARY,
    PURGE,
    SECTOR_CAP,
    TEST_GROUPS,
    WARMUP,
    registration,
)
from bayn_research.models.alpha44_book import Schedule, Signals, sector_matrix, targets
from bayn_research.playground import cli
from bayn_research.playground.dev_pack import ROOT, SCHEMA, sha256_file
from bayn_research.validation.cpcv import compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

STRATEGY = """\
from bayn_research.experiments.alpha44_worker import canonical_trials
TRIALS = canonical_trials()
"""
PRIMARY_INDEX = ARMS.index(PRIMARY)
FOLD_FEES = tuple(COSTS.index(cost) for cost in (5, 10))
_builders = None


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def same_bits(a, b) -> bool:
    return torch.equal(a.view(torch.int64), b.view(torch.int64))


def sharpe(net):
    return math.sqrt(252) * net.mean(dim=-1) / net.std(dim=-1, correction=1)


def bootstrap(
    paired, sessions, *, draws=BOOTSTRAP_DRAWS, seed=BOOTSTRAP_SEED, primary=PRIMARY_INDEX, families=None
) -> dict:
    """Joint CUDA stationary blocks for WRC and consistent, studentized Hansen SPA."""
    if families is None:
        if paired.shape[-1] != len(ARMS) + NATIVE_BOOKS:
            raise ValueError("ALPHA-44 bootstrap requires all registered phase paths")
        families = {
            "phase_pooled_arms": slice(0, len(ARMS)),
            "all_native_phases": slice(len(ARMS), None),
        }
    if not paired.is_cuda or paired.shape[:2] != (len(sessions), 2):
        raise ValueError("stationary bootstrap requires both paired cost panels on CUDA")
    n = len(sessions)
    start = np.r_[0, np.flatnonzero(np.diff(sessions) != 1) + 1]
    end = np.r_[start[1:], n]
    left = torch.tensor(np.repeat(start, end - start), device=paired.device)
    width = torch.tensor(np.repeat(end - start, end - start), device=paired.device)
    position = torch.arange(n, device=paired.device)
    starts = torch.tensor(start, device=paired.device)
    generator = torch.Generator(device=paired.device).manual_seed(seed)
    samples = []
    numeric = paired.flatten(start_dim=1).float()
    for low in range(0, draws, 256):
        batch = min(draws - low, 256)
        jumps = torch.rand((batch, n), device=paired.device, generator=generator) < 1 / BLOCK_LENGTH
        jumps[:, starts] = True
        anchor = torch.where(jumps, position, 0).cummax(dim=1).values
        source = torch.randint(n, (batch, n), device=paired.device, generator=generator).gather(1, anchor)
        base = left[source]
        # A source block wraps within its own contiguous held-out segment, not across a purge gap.
        index = base + (source - base + position - anchor) % width[source]
        # A histogram avoids materializing 504 phase paths for every draw. Float32
        # counts are exact integers and TF32 is disabled by the CUDA worker.
        counts = numeric.new_zeros((batch, n)).scatter_add_(1, index, numeric.new_ones(index.shape))
        samples.append(((counts @ numeric) / n).view(batch, 2, -1))
    means = torch.cat(samples).double()
    observed = paired.mean(dim=0)
    se = means.std(dim=0, correction=1)
    if not bool((se.isfinite() & (se > 0)).all()):
        raise ValueError("degenerate stationary-bootstrap book")

    def pvalues(mean, deviation, resampled):
        centered = resampled - mean
        t = mean / deviation
        recenter = torch.where(t < -math.sqrt(2 * math.log(math.log(n))), mean, 0.0)
        white = centered.amax(dim=-1) >= mean.amax(dim=-1)
        spa = ((centered + recenter) / deviation).amax(dim=-1).clamp_min(0) >= t.amax(dim=-1).clamp_min(0)
        return {
            "white_rc_p_5_10": ((white.sum(dim=0).double() + 1) / (draws + 1)).tolist(),
            "hansen_spa_p_5_10": ((spa.sum(dim=0).double() + 1) / (draws + 1)).tolist(),
        }

    return {
        "sessions": n,
        "draws": draws,
        "mean_block": BLOCK_LENGTH,
        "seed": seed,
        **{name: pvalues(observed[:, cols], se[:, cols], means[..., cols]) for name, cols in families.items()},
        "primary_phase_pooled_annual_log_lift_ci_5_10": (means[..., primary] * 252)
        .quantile(paired.new_tensor([0.025, 0.975]), dim=0)
        .T.tolist(),
    }


def paired_growth(family, baseline):
    candidate = family.permute(2, 1, 0)
    reference = baseline.mean(dim=1)[:, None, None]
    return (0.75 * reference + 0.25 * candidate).log1p() - reference.log1p()


def panel_view(root: Path, panel: Panel, binding: dict, *, warmup=WARMUP) -> Path:
    """Build a verified review slice for the stock-only CLI, without a crypto or intraday price."""
    scratch = root / "review"
    scratch.mkdir()
    dates = panel.dates[warmup:]
    np.savez_compressed(
        scratch / "daily.npz",
        equity_dates=dates,
        equity_symbols=STOCKS,
        equity_bars=panel.stocks[warmup:],
        stock_mask=np.ones(len(STOCKS), dtype=bool),
        baseline=panel.baseline[warmup:],
        max_date=dates[-1],
        crypto_dates=dates[-1:],
        crypto_symbols=["EXCLUDED"],
        crypto_bars=np.full((1, 1, 6), np.nan),
    )
    witness = root / "calendar.parquet"
    if sha256_file(witness) != binding["calendar_sha256"]:
        raise ValueError("archive calendar witness digest mismatch")
    shutil.copyfile(witness, scratch / "intraday.parquet")
    manifest = scratch / "manifest.json"
    write_json(
        manifest,
        {
            "schema": SCHEMA,
            "kind": "archive",
            "min_date": str(dates[0]),
            "max_date": str(dates[-1]),
            "source_pack_sha256": binding["pack_sha256"],
            "warmup_sessions_excluded": warmup,
            "coverage": {"stock_count": len(STOCKS), "intraday_prices": 0, "crypto_prices": 0},
            "files": {name: sha256_file(scratch / name) for name in ("daily.npz", "intraday.parquet")},
        },
    )
    path = scratch.with_name(sha256_file(manifest))
    scratch.rename(path)
    return path


class Builders:
    def __init__(self, panel, device):
        self.panel = panel
        self.device = device
        self.groups = sector_matrix(device)
        self.spy = self.tensor(panel.spy[:, 3])
        self.quality = self.tensor(panel.quality)
        self.signals = self.features(panel.stocks[WARMUP:])
        self.schedule = Schedule(len(panel.dates), device, native=False)
        self.cache = {}
        self.bars = None

    def tensor(self, values):
        return torch.tensor(values, device=self.device)

    def features(self, bars):
        combined = np.concatenate((self.panel.stocks[:WARMUP], bars))
        return Signals.from_bars(self.tensor(combined), self.spy, self.quality)

    def fit(self, fit):
        return self.tensor(np.r_[np.ones(WARMUP, dtype=bool), fit])

    def build(self, arm, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[WARMUP:]):
            raise ValueError("canonical evaluation must use the authenticated review slice")
        if self.bars is None and np.array_equal(bars, self.panel.stocks[WARMUP:], equal_nan=True):
            self.bars = bars
        if bars is not self.bars:
            signals = self.features(bars)
            blend, _ = signals.blends(self.fit(fit))
            w, m, _ = targets(signals, blend, self.schedule, self.groups)
            return w[arm].cpu().numpy(), m[arm].cpu().numpy()
        key = fit.tobytes()
        if key not in self.cache:
            blend, _ = self.signals.blends(self.fit(fit))
            w, m, _ = targets(self.signals, blend, self.schedule, self.groups)
            self.cache[key] = w.cpu().numpy(), m.cpu().numpy()
        w, m = self.cache[key]
        return w[arm], m[arm]


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical trial builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def canonical_cli(root, panel, binding, *, warmup, strategy_source, selected, experiment, hypothesis, cadence):
    path = panel_view(root, panel, binding, warmup=warmup)
    # Supply the actual committed object to the CLI's existing git provenance check.
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    sha = subprocess.check_output(
        ["git", "-C", str(root), "hash-object", "-t", "commit", "-w", str(root / "source.commit")],
        text=True,
    ).strip()
    if sha != binding["source_commit"]:
        raise ValueError("canonical source commit witness mismatch")
    (root / ".git" / "HEAD").write_text(sha + "\n", encoding="ascii")
    if root not in ROOT.parents:
        raise ValueError("canonical CLI root must be located inside the isolated worker")

    strategy = root / "strategy.py"
    strategy.write_text(strategy_source, encoding="ascii")
    with patch.object(
        sys,
        "argv",
        [
            "bayn-playground",
            "evaluate",
            "--pack",
            str(path),
            "--strategy",
            str(strategy),
            "--selected",
            selected,
            "--experiment-id",
            experiment,
            "--hypothesis",
            hypothesis,
            "--cpcv-test-groups",
            str(TEST_GROUPS),
            "--phase-period",
            str(cadence),
            "--defer-unquoted",
            "--output",
            str(root / "canonical.json"),
            "--symbols",
            *STOCKS,
        ],
    ):
        cli.main()


def canonical(root, panel, device, binding):
    global _builders
    _builders = Builders(panel, device)
    try:
        canonical_cli(
            root,
            panel,
            binding,
            warmup=WARMUP,
            strategy_source=STRATEGY,
            selected=PRIMARY.label,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=PRIMARY.cadence,
        )
        full = np.ones(len(panel.dates) - WARMUP, dtype=bool).tobytes()
        weights, reviews = _builders.cache[full]
        return weights[PRIMARY_INDEX], reviews[PRIMARY_INDEX]
    finally:
        _builders = None


def constraint_metrics(w, schedule, signals, groups):
    executed = w[schedule.rows, schedule.days]
    beta = signals.beta[WARMUP + schedule.days].nan_to_num()
    gross = executed.abs().sum(dim=-1)
    values = {
        "dollar_error": executed.sum(dim=-1).abs().max().item(),
        "beta_error": (executed * beta).sum(dim=-1).abs().max().item(),
        "sector_error": (executed @ groups).abs().max().item(),
        "max_gross": gross.max().item(),
        "max_name": executed.abs().max().item(),
        "max_sector_gross": (executed.abs() @ groups).max().item(),
        "mean_event_gross": gross.mean().item(),
    }
    if (
        max(values["dollar_error"], values["beta_error"], values["sector_error"]) > 1e-11
        or values["max_gross"] > 1 + 1e-12
        or values["max_name"] > NAME_CAP + 1e-12
        or values["max_sector_gross"] > SECTOR_CAP + 1e-12
    ):
        raise ValueError(f"CUDA projected target violated the registered constraints: {values}")
    return values


def perturb(panel, device):
    pivot = filing_pivot(len(panel.dates))
    bars, spy = panel.stocks.copy(), panel.spy[:, 3].copy()
    rng = np.random.default_rng(441)
    bars[pivot:, :, :4] *= rng.uniform(0.7, 1.3, (*bars[pivot:].shape[:2], 1))
    spy[pivot:] *= rng.uniform(0.8, 1.2, len(spy) - pivot)

    def signals(price, reference, quality):
        return Signals.from_bars(*(torch.tensor(x, device=device) for x in (price, reference, quality)))

    return pivot, {
        "future_prices_and_spy": signals(bars, spy, panel.quality),
        "future_original_filings": signals(panel.stocks, panel.spy[:, 3], panel.shocked_quality),
    }


def opening_inputs(tape, device):
    # With integer day counts Triton evaluates 0.005 * days / 365 as float32
    # before applying the loan to the float64 position. Match the canonical
    # calendar factor at float64 precision without changing the fee or borrow model.
    return (
        torch.tensor(tape.overnight, device=device),
        torch.tensor(tape.intraday, device=device),
        torch.tensor(tape.quoted, device=device),
        torch.tensor(tape.days, dtype=torch.float64, device=device),
    )


def replay_match(tape, phase, paths, stale):
    target, mask = phase
    reference = tape.run(target, COSTS, annual_borrow=BORROW, long_only=None, rebalance_mask=mask, defer_unquoted=True)
    errors = {
        label: float(np.max(np.abs(a.cpu().numpy() - b)))
        for label, a, b in zip(
            ("returns", "turnover", "short_borrow"),
            paths,
            (reference.returns, reference.turnover, reference.borrow),
            strict=True,
        )
    }
    if max(errors.values()) > 1e-12 or not np.array_equal(
        stale.cpu().numpy(), reference.stale_holding_days.sum(axis=-1)
    ):
        raise ValueError(f"Fixed-target CUDA/canonical next-open replay discrepancy: {errors}")
    return errors


def cuda_study(panel, device):
    from bayn_research.kernels.opening_batch import replay_cuda

    dates = panel.dates[WARMUP:]
    bars = panel.stocks[WARMUP:]
    baseline = torch.tensor(panel.baseline[WARMUP:], device=device)
    tape = OpeningReplay(dates, bars)
    replay_inputs = opening_inputs(tape, device)
    schedule = Schedule(len(panel.dates), device, native=True)
    groups = sector_matrix(device)
    signals = Signals.from_bars(
        *(torch.tensor(np.ascontiguousarray(x), device=device) for x in (panel.stocks, panel.spy[:, 3], panel.quality))
    )
    pivot, shocks = perturb(panel, device)
    prefix = pivot - WARMUP
    phase_ranges = np.r_[0, np.cumsum([arm.cadence for arm in ARMS])]
    anchor_rows = phase_ranges[:-1].tolist()
    folds = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    phase_evidence, fold_rows, pbo_train, pbo_test = {}, [], [], []
    metrics, bootstrap_full, base_evidence, anchor, replay_parity = None, None, None, None, None
    for fold in [None, *folds]:
        fit = np.ones(len(panel.dates), dtype=bool)
        if fold is not None:
            fit[WARMUP:] = False
            fit[WARMUP + fold.train_indices] = True
        fit = torch.tensor(fit, device=device)
        blend, vol = signals.blends(fit)
        if not bool(vol[schedule.first :].isfinite().all()):
            raise ValueError("warmup does not contain 252 mature observations per pillar")
        w, mask, forecast = targets(signals, blend, schedule, groups)
        audit = constraint_metrics(w, schedule, signals, groups)
        causal = {}
        for name, altered in shocks.items():
            alt_blend, alt_vol = altered.blends(fit)
            alt, alt_mask, _ = targets(altered, alt_blend, schedule, groups)
            alt_prefix = (
                same_bits(signals.ranks[:pivot], altered.ranks[:pivot])
                and same_bits(vol[:pivot], alt_vol[:pivot])
                and same_bits(blend[:, :pivot], alt_blend[:, :pivot])
                and same_bits(w[:, :prefix], alt[:, :prefix])
                and torch.equal(mask[:, :prefix], alt_mask[:, :prefix])
            )
            # The accounting shock should not move the equal-price family at any date.
            first_xbrl = phase_ranges[len(ARMS) // 2]
            effect = (~torch.eq(w[:, prefix:], alt[:, prefix:])).any(dim=-1).any(dim=-1)
            causal[name] = {
                "bitwise_prefix": alt_prefix,
                "paths_changed_after_pivot": int(effect.sum().item()),
                "equal_price_family_unchanged": not bool(effect[:first_xbrl].any()),
            }
            del alt

        fees = COSTS if fold is None else (5, 10)
        net, turnover, borrow, stale = replay_cuda(w, mask, *replay_inputs, fees)
        if fold is None:
            selected = anchor_rows[PRIMARY_INDEX]
            anchor = w[selected].cpu().numpy(), mask[selected].cpu().numpy()
            replay_parity = replay_match(
                tape, anchor, (net[selected], turnover[selected], borrow[selected]), stale[selected]
            )
            print(f"CUDA/canonical next-open path parity: {replay_parity}", flush=True)
        del w
        pool = torch.stack([net[a:b].mean(dim=0) for a, b in pairwise(phase_ranges)])
        if fold is None:
            metrics = audit | {
                "mean_pre_scale_volatility": forecast.mean().item(),
                "raw_phase_zero_turnover_5bp": (turnover[anchor_rows, COSTS.index(5)].mean(dim=-1) * 252).tolist(),
                "mean_annual_borrow_5bp": (borrow[anchor_rows, COSTS.index(5)].mean(dim=-1) * 252).tolist(),
                "maximum_stale_sessions": int(stale.max().item()),
            }
            bootstrap_full = bootstrap(
                paired_growth(torch.cat((pool, net))[:, FOLD_FEES], baseline), np.arange(len(dates))
            )
            phase_evidence["phase_full_sharpe"] = sharpe(net).cpu().numpy()
            phase_evidence["phase_full_executions"] = (turnover > 0).sum(dim=-1).cpu().numpy()
            phase_evidence["daily_turnover"] = turnover[anchor_rows, COSTS.index(0)].cpu().numpy()
            phase_evidence["family"] = net[anchor_rows].cpu().numpy()
            phase_evidence["phase_pooled_family"] = pool.cpu().numpy()
            base_evidence = causal
        else:
            test, train = fold.test_indices, fold.train_indices
            test_sr, train_sr = sharpe(net[:, :, test]), sharpe(net[:, :, train])
            trades = (turnover[:, :, test] > 0).sum(dim=-1)
            train_trades = (turnover[:, :, train] > 0).sum(dim=-1)
            # Each fold returns to the full review tape, never stitches its holdings across test segments.
            complete = bool(
                test_sr.isfinite().all() & train_sr.isfinite().all() & (trades > 0).all() & (train_trades > 0).all()
            )
            phase_evidence[f"fold_{fold.split_id}_test"] = test_sr.cpu().numpy()
            phase_evidence[f"fold_{fold.split_id}_train"] = train_sr.cpu().numpy()
            phase_evidence[f"fold_{fold.split_id}_trades"] = trades.cpu().numpy()
            pbo_train.append(sharpe(pool[:, :, train]).T.cpu().numpy())
            pbo_test.append(sharpe(pool[:, :, test]).T.cpu().numpy())
            paired = paired_growth(torch.cat((pool, net))[:, :, test], baseline[test])
            fold_rows.append(
                {
                    "split": fold.split_id,
                    "test_groups": fold.test_groups,
                    "min_test_executions": int(trades.min().item()),
                    "min_train_executions": int(train_trades.min().item()),
                    "complete": complete,
                    "causality": causal,
                    "constraints": audit,
                    "bootstrap": bootstrap(paired, test),
                }
            )
        completed = "full tape" if fold is None else f"fold {fold.split_id + 1}/{len(folds)}"
        print(f"CUDA {completed}: {len(schedule.books)} books", flush=True)
    pbo = {
        str(bp): compute_pbo(np.stack(pbo_train)[:, c], np.stack(pbo_test)[:, c], LABELS).pbo
        for c, bp in enumerate((5, 10))
    }
    return (
        phase_evidence,
        anchor,
        {
            "phase_books": schedule.books,
            "review": [str(dates[0]), str(dates[-1])],
            "warmup": [str(panel.dates[0]), str(panel.dates[WARMUP - 1])],
            "causal_pivot": str(panel.dates[pivot]),
            "causality": base_evidence,
            "constraints": metrics,
            "replay_parity": replay_parity,
            "bootstrap": bootstrap_full,
            "folds": fold_rows,
            "phase_pooled_pbo": pbo,
            "complete_folds": all(fold["complete"] for fold in fold_rows),
        },
    )


def run(root: Path, binding: dict):
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-44 requires NVIDIA CUDA; no CPU or ROCm fallback")
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("worker preregistration mismatch")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"])
    started = time.monotonic()
    print(f"ALPHA-44 on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    evidence, anchor, study = cuda_study(panel, device)
    print("Running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
    dense, reviews = canonical(root, panel, device, binding)
    planned, events = anchor
    maximum = float(np.max(np.abs(planned[events] - dense[events])))
    if not np.array_equal(events, reviews) or maximum > 1e-11:
        raise ValueError(f"Phase-zero CUDA/canonical target mismatch: max {maximum:.3g}")
    study["phase_zero_target_max_abs_error"] = maximum
    raw = (root / "canonical.json").read_bytes()
    primary = json.loads(raw)
    paths = evidence["family"][PRIMARY_INDEX]
    for bp, path in zip(COSTS, paths, strict=True):
        got = performance(path, 252)
        expected = primary["cost_surface"][str(bp)]
        if any(
            got[k] != expected[k]
            and (
                got[k] is None
                or expected[k] is None
                or not math.isclose(got[k], expected[k], rel_tol=1e-9, abs_tol=1e-11)
            )
            for k in got
        ):
            raise ValueError(f"CUDA/canonical {bp} bp mismatch: CUDA={got!r}; canonical={expected!r}")
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COSTS, **evidence)
    write_json(
        root / "gpu.json",
        study
        | {
            "schema": "bayn.research.alpha44.cuda.v1",
            "binding": binding,
            "device": torch.cuda.get_device_name(0),
            "capability": torch.cuda.get_device_capability(0),
            "cuda": torch.version.cuda,
            "torch": torch.__version__,
            "workload_seconds": round(time.monotonic() - started, 3),
            "git_preregistration_before_score": binding["source_commit"],
            "canonical_sha256": hashlib.sha256(raw).hexdigest(),
            "arms": LABELS,
            "primary": PRIMARY.label,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )
