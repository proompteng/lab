"""Execute every preregistered ALPHA-48 book, split, phase and shock on one Colab GPU."""

import hashlib
import math
import time
from functools import partial
from pathlib import Path

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import filing_pivot
from bayn_research.data.alpha48 import load_inputs
from bayn_research.experiments.alpha42_eval import calendar_view, write_json
from bayn_research.experiments.alpha45_gpu import finite_list, sharpe
from bayn_research.experiments.alpha48_protocol import (
    BOOTSTRAP_SEED,
    COSTS,
    EXPERIMENT,
    FIT_COSTS,
    HYPOTHESIS,
    LABELS,
    MIXES,
    PHASES,
    PRIMARY,
)
from bayn_research.kernels.alpha39_ops import stationary_indices
from bayn_research.models.alpha42_cuda import risk_share
from bayn_research.models.alpha42_features import BLOCK_LENGTH, BOOTSTRAP_DRAWS, BORROW, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha45_cuda import Signals
from bayn_research.models.alpha48_cuda import POLICIES, PriceExperts, net_aims, order_path
from bayn_research.models.alpha48_pillars import constrained, encode_and_shock, fundamental_score
from bayn_research.playground.evaluate import evaluate
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

SELECTED = LABELS.index(PRIMARY)
FEE_COLUMNS = tuple(COSTS.index(bp) for bp in FIT_COSTS)


def bootstrap(net, incumbent):
    """White RC and consistent Hansen SPA on shared stationary draws, arms and fee tiers."""
    n = len(net)
    if net.device.type != "cuda" or incumbent.device != net.device or net.shape != (n, len(LABELS), len(FIT_COSTS)):
        raise ValueError("ALPHA-48 bootstrap requires all arm-cost paths on one CUDA device")
    base = incumbent[:, None, None]
    differential = (0.75 * base + 0.25 * net).log1p() - base.log1p()
    gen = torch.Generator(device=net.device).manual_seed(BOOTSTRAP_SEED)
    means = []
    for start in range(0, BOOTSTRAP_DRAWS, 128):
        idx = stationary_indices(n, min(128, BOOTSTRAP_DRAWS - start), BLOCK_LENGTH, gen)
        means.append(differential[idx].mean(dim=1))
    draws = torch.cat(means, dim=0)
    mean, sd = differential.mean(dim=0), draws.std(dim=0)
    if not (sd.isfinite() & (sd > 0)).all():
        raise ValueError("degenerate stationary bootstrap differential")
    centered = draws - mean
    t = mean / sd
    recenter = torch.where(t < -math.sqrt(2 * math.log(math.log(n))), mean, 0)
    rc = centered.amax(dim=1) >= mean.amax(dim=0)
    spa = ((centered + recenter) / sd).amax(dim=1).clamp_min(0) >= t.amax(dim=0).clamp_min(0)
    return {
        "draws": BOOTSTRAP_DRAWS,
        "mean_block": BLOCK_LENGTH,
        "seed": BOOTSTRAP_SEED,
        "costs": FIT_COSTS,
        "synchronized_arms": LABELS,
        "white_reality_check_p": ((rc.sum(dim=0) + 1) / (BOOTSTRAP_DRAWS + 1)).tolist(),
        "hansen_spa_p": ((spa.sum(dim=0) + 1) / (BOOTSTRAP_DRAWS + 1)).tolist(),
        "primary_annualized_marginal_log_growth_interval": (draws[:, SELECTED] * 252)
        .quantile(net.new_tensor([0.025, 0.5, 0.975]), dim=0)
        .tolist(),
    }


def bits(path, end, arms=None):
    arms = slice(None) if arms is None else arms
    raw = (
        path.shadow[:end, arms],
        path.review[:end, arms],
        path.orders[path.rows < end][:, arms],
        path.active[path.rows < end][:, arms],
    )
    sha = hashlib.sha256()
    for item in raw:
        sha.update(item.contiguous().cpu().numpy().tobytes())
    return sha.hexdigest()


def native_replay(tape, path, costs):
    """Send the independent offset books to the unchanged Triton next-open kernel."""
    from bayn_research.kernels.opening_batch import replay_cuda

    sessions, arms, assets = path.shadow.shape
    targets = path.orders.new_zeros((len(PHASES), arms, sessions, assets))
    masks = path.active.new_zeros((len(PHASES), arms, sessions))
    for phase in PHASES:
        days = path.rows[:, phase]
        valid = days < sessions
        targets[phase, :, days[valid]] = path.orders[valid, phase].transpose(0, 1)
        masks[phase, :, days[valid]] = path.active[valid, phase].T
    values = replay_cuda(
        targets.flatten(0, 1),
        masks.flatten(0, 1),
        *(torch.as_tensor(x, device=targets.device) for x in (tape.overnight, tape.intraday, tape.quoted, tape.days)),
        costs,
    )
    return tuple(v.reshape(len(PHASES), arms, len(costs), sessions).permute(3, 0, 1, 2) for v in values[:2])


def _corr(y, x):
    stacked = torch.cat((y[:, None], x), dim=1)
    return finite_list(torch.corrcoef(stacked.T)[0, 1:])


class Study:
    def __init__(self, panel, device, secs):
        self.panel, self.device, self.secs = panel, device, secs
        self.dates = panel.dates[WARMUP:]
        self.signals = self.read_signals(panel.stocks)
        self.experts = PriceExperts(self.signals)
        self.tape = OpeningReplay(self.dates, panel.stocks[WARMUP:])
        self.folds = generate_cpcv_splits(
            len(self.dates), k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO
        )
        self.cache = {}
        self.price_checks = []
        self.canonical_bars = None
        self.pivots = (filing_pivot(len(panel.dates)) + 2 - WARMUP, secs[2])

    def read_signals(self, stocks):
        return Signals(stocks, self.panel.spy[:, None, :], self.panel.dates, self.device)

    def static(self, signals, xbrl, sec):
        ranks = fundamental_score(signals.tensor(xbrl)[WARMUP:], signals.available[WARMUP:])
        return constrained(signals, ranks), constrained(signals, sec)

    def plan(self, signals, prices, xbrl, sec):
        return order_path(signals, *net_aims(*prices, *self.static(signals, xbrl, sec)))

    def _filing_checks(self, reference, prices):
        xbrl, sec = self.panel.quality, self.secs[0]
        checks = {}
        for key, factors, text, pivot, informative in (
            ("xbrl", self.panel.shocked_quality, sec, self.pivots[0], (2, 3)),
            ("sec", xbrl, self.secs[1], self.pivots[1], (3,)),
        ):
            other = self.plan(self.signals, prices, factors, text)
            changed = [i for i in range(len(LABELS)) if i % len(MIXES) in informative]
            unaffected = [i for i in range(len(LABELS)) if i not in changed]
            checks[key] = {
                "first_usable": str(self.dates[pivot]),
                "bitwise_equal_prefix": bits(reference, pivot) == bits(other, pivot),
                "unexposed_arms_bitwise_equal": bits(reference, len(self.dates), unaffected)
                == bits(other, len(self.dates), unaffected),
                "exposed_arms_changed": bits(reference, len(self.dates), changed)
                != bits(other, len(self.dates), changed),
            }
        return checks

    def score(self, fit, fold=None):
        full = fold is None
        aims, speeds, refits = self.experts.path(fit)
        prices = aims, speeds
        plan = self.plan(self.signals, prices, self.panel.quality, self.secs[0])
        costs = COSTS if full else FIT_COSTS
        native, turnover = native_replay(self.tape, plan, costs)
        average = native.mean(dim=1)
        pivots = (
            tuple(len(self.dates) * i // 4 for i in (1, 2, 3))
            if full
            else (int(fold.test_indices[len(fold.test_indices) // 2]),)
        )
        self.cache[fit.tobytes()] = (
            plan.shadow.cpu().numpy(),
            plan.review.cpu().numpy(),
            {i: bits(plan, i) for i in pivots},
        )
        rows = plan.rows.clip(max=len(self.dates) - 1).ravel() + WARMUP
        orders = plan.orders.float().flatten(0, 1)
        basis = self.signals.basis[rows]
        constraints = {
            "max_dollar_residual": orders.sum(dim=-1).abs().amax().item(),
            "max_sector_or_beta_residual": (orders @ basis.transpose(-1, -2)).abs().amax().item(),
            "max_diagonal_share": risk_share(orders, self.signals.diag[rows]).amax().item(),
            "max_gross": plan.orders.abs().sum(dim=-1).amax().item(),
        }
        checks = {
            "constraints": constraints,
            "fit_decisions_by_refit": refits,
            "filing_prefix": self._filing_checks(plan, prices),
        }
        trade = turnover[..., costs.index(5)] > 0
        if full:
            min_executions = trade.sum(dim=0).amin(dim=0)
            checks.update(
                {
                    "final_policy_speeds": speeds[-1].tolist(),
                    "min_executions_by_arm": min_executions.tolist(),
                    "phase_sharpe": finite_list(sharpe(native)),
                    "phase_average_sharpe": finite_list(sharpe(average)),
                    "phase_average_volatility": (average.std(dim=0) * math.sqrt(252)).tolist(),
                    "phase_average_annual_traded_notional_5bp": (
                        turnover[..., costs.index(5)].mean(dim=(0, 1)) * 252
                    ).tolist(),
                    "phase_average_primary_5bp_correlations": _corr(
                        average[:, SELECTED, costs.index(5)], self.signals.tensor(self.panel.baseline[WARMUP:])
                    ),
                }
            )
            return checks, average, turnover[..., costs.index(0)].mean(dim=1), native[:, 0], self.experts.checkpoint()
        sums = [trade[indices].sum(dim=0) for indices in (fold.train_indices, fold.test_indices)]
        checks.update(
            {
                "split": fold.split_id,
                "test_groups": fold.test_groups,
                "min_train_executions_by_arm": sums[0].amin(dim=0).tolist(),
                "min_test_executions_by_arm": sums[1].amin(dim=0).tolist(),
            }
        )
        return checks, sharpe(average[fold.train_indices]), sharpe(average[fold.test_indices])

    def build(self, arm, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.dates):
            raise ValueError("canonical evaluation must use the admitted review calendar and equities")
        if self.canonical_bars is None:
            if self.panel.stocks[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical stock tape differs from CUDA tape")
            self.canonical_bars = bars
        w, m, digests = self.cache[fit.tobytes()]
        if self.canonical_bars is bars:
            return w[:, arm], m[:, arm]
        different = (bars != self.canonical_bars) & ~(np.isnan(bars) & np.isnan(self.canonical_bars))
        pivot = int(np.flatnonzero(different.any(axis=(1, 2)))[0])
        signals = self.read_signals(np.concatenate((self.panel.stocks[:WARMUP], bars)))
        aims, speeds, _ = PriceExperts(signals).path(fit)
        fresh = self.plan(signals, (aims, speeds), self.panel.quality, self.secs[0])
        self.price_checks.append(
            {
                "first_shocked": str(dates[pivot]),
                "all_arms_and_phases_bitwise_equal": bits(fresh, pivot) == digests[pivot],
            }
        )
        return fresh.shadow[:, arm].cpu().numpy(), fresh.review[:, arm].cpu().numpy()


def native_folds(train, test, average, folds):
    active = all(
        min(row[k]) > 0 for row in folds for k in ("min_train_executions_by_arm", "min_test_executions_by_arm")
    )
    stats = {}
    for i, (bp, cost) in enumerate(zip(FIT_COSTS, FEE_COLUMNS, strict=True)):
        complete = active and bool(train[..., i].isfinite().all() and test[..., i].isfinite().all())
        pbo = compute_pbo(train[..., i].cpu().numpy(), test[..., i].cpu().numpy(), LABELS) if complete else None
        daily_sharpe = sharpe(average[..., cost]) / math.sqrt(252)
        dsr, hurdle = deflated_sharpe_ratio(
            average[:, SELECTED, cost].cpu().numpy(),
            len(LABELS),
            daily_sharpe.std().item() if daily_sharpe.isfinite().all() else 0.0,
        )
        stats[str(bp)] = {
            "complete_folds": complete,
            "pbo": pbo.pbo if pbo else None,
            "dsr": dsr,
            "dsr_hurdle": hurdle,
            "selected_test_sharpe": finite_list(test[:, SELECTED, i]),
        }
    return stats


def run(work: Path, binding: dict, precision: str):
    if torch.version.cuda is None or not torch.cuda.is_available() or torch.version.hip:
        raise RuntimeError("ALPHA-48 requires live NVIDIA Colab CUDA; no CPU fallback")
    if precision == "bfloat16" and not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("native BF16 was not available on the assigned GPU")
    torch.use_deterministic_algorithms(True)
    torch.set_float32_matmul_precision("highest")
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.set_num_threads(2)
    device = torch.device("cuda", 0)
    start = time.monotonic()
    panel, filing = load_inputs(work, binding)
    print(f"Encoding {len(filing.docs)} filings on {torch.cuda.get_device_name(0)} in {precision}", flush=True)
    sec, shocked, pivot, encoding = encode_and_shock(filing, device, precision)
    print("Finished both frozen encoders and the future-text parity probe", flush=True)
    study = Study(panel, device, (sec, shocked, pivot))
    full_fit = np.ones(len(study.dates), dtype=bool)
    full, averaged, traded, nominal, checkpoint = study.score(full_fit)
    print(f"Completed {len(LABELS)} five-seed arms on all {len(PHASES)} native phases", flush=True)
    folds, train, test = [], [], []
    for fold in study.folds:
        fit = np.zeros_like(full_fit)
        fit[fold.train_indices] = True
        checks, insample, outsample = study.score(fit, fold)
        folds.append(checks)
        train.append(insample)
        test.append(outsample)
        print(f"Completed CUDA split {len(folds)}/{len(study.folds)}", flush=True)
    train, test = torch.stack(train), torch.stack(test)
    stats = native_folds(train, test, averaged, folds)
    incumbent = study.signals.tensor(panel.baseline[WARMUP:].mean(axis=1))
    print("Running synchronized 20,000-draw CUDA stationary bootstrap", flush=True)
    inference = bootstrap(averaged[..., FEE_COLUMNS], incumbent)
    view = calendar_view(panel, work / "review", binding["pack_sha256"], experiment="alpha48")
    weights, mask, _ = study.cache[full_fit.tobytes()]
    expected = weights[:, SELECTED], mask[:, SELECTED]
    print("Running unchanged canonical evaluator with defer_unquoted=True and fresh price probes", flush=True)
    canonical = evaluate(
        view,
        {label: partial(study.build, i) for i, label in enumerate(LABELS)},
        selected=PRIMARY,
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        git_commit=binding["source_commit"],
        strategy_sha256=binding["worker_sha256"],
        expected=expected,
        symbols=STOCKS,
        phase_period=len(PHASES),
        cpcv_test_groups=3,
        defer_unquoted=True,
    )
    truth = study.tape.run(
        expected[0], COSTS, annual_borrow=BORROW, long_only=None, rebalance_mask=expected[1], defer_unquoted=True
    )
    error = float(np.max(np.abs(nominal[:, SELECTED].T.cpu().numpy() - truth.returns)))
    if error > 1e-11:
        raise ValueError(f"CUDA opening replay disagrees with the canonical next-open path: {error}")
    canonical["eligible_to_request_sealed"] = False
    canonical["source_archive_manifest_sha256"] = binding["pack_sha256"]
    canonical["calendar_view"] = view.manifest
    torch.cuda.synchronize()
    write_json(work / "canonical.json", canonical)
    write_json(
        work / "gpu.json",
        {
            "schema": "bayn.research.alpha48.cuda.v1",
            "binding": binding,
            "authority_state": "OBSERVE",
            "device": torch.cuda.get_device_name(0),
            "capability": torch.cuda.get_device_capability(0),
            "torch": str(torch.__version__),
            "cuda": torch.version.cuda,
            "workload_seconds": time.monotonic() - start,
            "review_sessions": len(study.dates),
            "warmup_sessions": WARMUP,
            "sealed_looks": 0,
            "crypto_observations": 0,
            "macro_inputs": 0,
            "risk_inputs": True,
            "arms": LABELS,
            "seeds": SEEDS,
            "policies": POLICIES,
            "phases": PHASES,
            "costs": COSTS,
            "encoding": encoding,
            "native": full,
            "folds": folds,
            "native_cpcv": stats,
            "price_prefix": study.price_checks,
            "canonical_phase0_max_daily_difference": error,
            "bootstrap": inference,
        },
    )
    np.savez_compressed(work / "checkpoint.npz", **checkpoint)
    family = averaged[..., [COSTS.index(0), COSTS.index(5)]].permute(1, 2, 0).cpu().numpy()
    np.savez_compressed(
        work / "returns.npz",
        dates=study.dates,
        arms=LABELS,
        costs=(0, 5),
        family=family,
        daily_turnover=traded.T.cpu().numpy(),
    )
    print("Verified next-open comparison; wrote canonical and CUDA receipts", flush=True)
