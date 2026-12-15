"""Score the complete ALPHA-45 family and canonical replay inside the detached CUDA worker."""

from __future__ import annotations

import hashlib
import math
import time
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha45 import Panel, probe_days, read_panel
from bayn_research.experiments.alpha42_eval import calendar_view, write_json
from bayn_research.experiments.alpha45_protocol import (
    BOOTSTRAP_SEED,
    COSTS,
    EXPERIMENT,
    FIT_COSTS,
    HYPOTHESIS,
    LABELS,
    MIXES,
    PRIMARY,
    SCHEDULES,
)
from bayn_research.models.alpha42_features import BLOCK_LENGTH, BOOTSTRAP_DRAWS, BORROW, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.playground.evaluate import evaluate
from bayn_research.validation.cpcv import compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay


def sharpe(x):
    return x.mean(dim=0) / x.std(dim=0, correction=1) * math.sqrt(252)


def finite_list(tensor):
    def clean(value):
        if isinstance(value, list):
            return [clean(v) for v in value]
        return value if math.isfinite(value) else None

    return clean(tensor.tolist())


def prefix_digest(weights, mask, end):
    sha = hashlib.sha256()
    for col in (weights, mask):
        sha.update(col[:end].contiguous().cpu().numpy().tobytes())
    return sha.hexdigest()


def bootstrap(net, incumbent, *, draws=BOOTSTRAP_DRAWS, seed=BOOTSTRAP_SEED):
    """One circular stationary index matrix for every candidate and both fee tiers."""
    import torch

    if net.device.type != "cuda" or incumbent.device != net.device:
        raise ValueError("ALPHA-45 stationary bootstrap requires CUDA")
    if net.shape != (len(incumbent), len(LABELS), len(FIT_COSTS)) or len(net) < BLOCK_LENGTH:
        raise ValueError("bootstrap needs every preregistered arm and both cost tiers")
    device, n = net.device, len(net)
    rng = torch.Generator(device=device).manual_seed(seed)
    positions = torch.arange(n, device=device)
    base = incumbent[:, None, None]
    paired = (0.75 * base + 0.25 * net).log1p() - base.log1p()
    primary = net[:, LABELS.index(PRIMARY)]
    means, srs = [], []
    for offset in range(0, draws, 128):
        size = (min(128, draws - offset), n)
        restart = torch.rand(size, generator=rng, device=device) < 1 / BLOCK_LENGTH
        restart[:, 0] = True
        last = torch.where(restart, positions, 0).cummax(dim=1).values
        start = torch.randint(n, size, generator=rng, device=device)
        index = (start.gather(1, last) + positions - last) % n
        means.append(paired[index].mean(dim=1))
        srs.append(sharpe(primary[index].transpose(0, 1)))
    samples, sr_samples = torch.cat(means), torch.cat(srs)
    mean, scale = paired.mean(dim=0), samples.std(dim=0)
    if not (torch.isfinite(scale) & (scale > 0)).all():
        raise ValueError("degenerate registered bootstrap differential")
    centered = samples - mean
    t = mean / scale
    recenter = torch.where(t < -math.sqrt(2 * math.log(math.log(n))), mean, 0)
    reality_null = centered.amax(dim=1).clamp(min=0)
    spa_null = ((centered + recenter) / scale).amax(dim=1).clamp(min=0)
    observed_rc = mean.amax(dim=0).clamp(min=0)
    observed_spa = t.amax(dim=0).clamp(min=0)
    rc = ((reality_null >= observed_rc).sum(dim=0) + 1) / (draws + 1)
    spa = ((spa_null >= observed_spa).sum(dim=0) + 1) / (draws + 1)
    quantiles = net.new_tensor([0.025, 0.5, 0.975])
    lift = samples[:, LABELS.index(PRIMARY)] * 252
    return {
        "draws": draws,
        "seed": seed,
        "mean_block": BLOCK_LENGTH,
        "costs": FIT_COSTS,
        "synchronized_arms": LABELS,
        "white_reality_check_p": rc.tolist(),
        "hansen_spa_p": spa.tolist(),
        "primary_sharpe_interval": sr_samples.quantile(quantiles, dim=0).tolist(),
        "primary_annualized_marginal_log_growth_interval": lift.quantile(quantiles, dim=0).tolist(),
        "family_paired_log_growth": paired.sum(dim=0).tolist(),
    }


class Study:
    def __init__(self, panel: Panel, device):
        from bayn_research.models.alpha45_cuda import PriceExperts, Signals

        self.panel, self.device = panel, device
        self.dates = panel.dates[WARMUP:]
        self.signals = Signals(panel.stocks, panel.spy, panel.dates, device)
        self.experts = [PriceExperts(self.signals, schedule) for schedule in SCHEDULES]
        self.tape = OpeningReplay(self.dates, panel.stocks[WARMUP:])
        self.folds = generate_cpcv_splits(
            len(self.dates), k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO
        )
        self.pivots = tuple(p - WARMUP for p in probe_days(len(panel.dates)))
        self.reference, self.price_checks = {}, {}
        self.canonical_bars = None

    def score(self, fit, fold=None):
        import torch

        from bayn_research.models.alpha42_cuda import risk_share
        from bayn_research.models.alpha45_cuda import fuse, next_open_cuda, order_path

        full = fold is None
        costs = COSTS if full else FIT_COSTS
        quality = self.signals.xbrl_aim(self.panel.quality)
        probes = range(len(self.pivots)) if full else (1,)
        shocks = {i: self.signals.xbrl_aim(self.panel.filing_shocks[i]) for i in probes}
        price_pivots = self.pivots if full else (int(fold.test_indices[len(fold.test_indices) // 2]),)
        ensemble_weights, ensemble_masks, phase_net, nominal_net = [], [], [], []
        nominal_turnover = []
        price_digests = {p: [] for p in price_pivots}
        details, checkpoint, train_sr, test_sr = {}, {}, [], []
        for expert, schedule in zip(self.experts, SCHEDULES, strict=True):
            aims, fit_detail = expert.path(fit, detail=full)
            netted = fuse(aims, quality)
            weights, mask = order_path(self.signals, netted, schedule, native=False)
            ensemble_weights.append(weights[:, :, -1].cpu().numpy())
            ensemble_masks.append(mask[:, :, -1].cpu().numpy())
            for pivot in price_pivots:
                price_digests[pivot].append(prefix_digest(weights, mask, pivot))
            filing = {}
            for i, alt in shocks.items():
                p = self.pivots[i]
                alt_weights, alt_mask = order_path(self.signals, fuse(aims, alt), schedule, native=False)
                filing[str(self.dates[p])] = {
                    "equal_prefix": (
                        torch.equal(weights[:p].view(torch.int64), alt_weights[:p].view(torch.int64))
                        and torch.equal(mask[:p], alt_mask[:p])
                    ),
                    "accounting_book_changed": not torch.equal(weights[p:, 2:], alt_weights[p:, 2:]),
                    "price_only_books_unchanged": torch.equal(weights[:, :2], alt_weights[:, :2])
                    and torch.equal(mask[:, :2], alt_mask[:, :2]),
                }
            rows, orders, active = order_path(self.signals, netted, schedule, native=True)
            native, turnover = next_open_cuda(self.tape, (rows, orders, active), costs, self.device)
            avg = native.mean(dim=1)
            review = slice(None) if full else fold.test_indices
            counts = (turnover[review, ..., costs.index(5)] > 0).sum(dim=0)
            all_active = bool((counts > 0).all())
            detail = {
                "phases": schedule.period,
                "min_test_executions_per_phase_by_mix_member": counts.amin(dim=0).tolist(),
                "all_test_phases_active": all_active,
                "filing_prefix": filing,
            }
            del turnover
            # Verify the actual submitted targets, including native offsets and each individual seed.
            op = orders.float().flatten(0, 1).flatten(1, -2)
            calendar = rows.clip(max=len(self.dates) - 1).ravel() + WARMUP
            basis = self.signals.basis[calendar]
            risk = self.signals.diag[calendar]
            detail["constraints"] = {
                "max_dollar_residual": op.sum(dim=-1).abs().amax().item(),
                "max_sector_or_beta_residual": (op @ basis.transpose(-1, -2)).abs().amax().item(),
                "max_diagonal_share": risk_share(op, risk).amax().item(),
                "max_gross": orders.abs().sum(dim=-1).amax().item(),
            }
            if full:
                # Compare this exact nominal replay with the canonical next-open accounting later.
                first_col = rows[:, :1]
                slots = first_col[:, 0] < len(self.dates)
                days = first_col[slots, 0]
                nominal, traded = next_open_cuda(
                    self.tape, (first_col[slots], weights[days, None], mask[days, None]), costs, self.device
                )
                nominal_net.append(nominal[:, 0, :, -1, :])
                nominal_turnover.append(traded[:, 0, :, -1, costs.index(0)])
                phase_net.append(avg[:, :, -1])
                detail.update(
                    {
                        "fit": fit_detail,
                        "nominal_sharpe_by_mix_member_cost": finite_list(sharpe(nominal[:, 0])),
                        "nominal_annual_turnover_by_mix_member_5bp": (
                            traded[:, 0, ..., costs.index(5)].mean(dim=0) * 252
                        ).tolist(),
                        "phase_average_sharpe_by_mix_member_cost": finite_list(sharpe(avg)),
                        "individual_phase_sharpe_by_mix_member_cost": finite_list(sharpe(native)),
                        "phase0_max_daily_return_difference": (native[:, :1] - nominal).abs().amax().item(),
                    }
                )
                for name, value in expert.bank.named_parameters():
                    checkpoint[f"{schedule.name}/{name}"] = value.detach().cpu().numpy()
            else:
                train_sr.append(sharpe(avg[fold.train_indices, :, -1]))
                test_sr.append(sharpe(avg[fold.test_indices, :, -1]))
            details[schedule.name] = detail
            del native, avg, orders, op
        nominal = np.concatenate(ensemble_weights, axis=1), np.concatenate(ensemble_masks, axis=1), price_digests
        self.reference[fit.tobytes()] = nominal
        if full:
            return (
                details,
                torch.cat(nominal_net, dim=1),
                torch.cat(nominal_turnover, dim=1),
                torch.cat(phase_net, dim=1),
                checkpoint,
            )
        return details, torch.cat(train_sr).cpu().numpy(), torch.cat(test_sr).cpu().numpy()

    def build(self, idx, dates, symbols, bars, fit):
        from bayn_research.models.alpha45_cuda import PriceExperts, Signals, fuse, order_path

        if symbols != STOCKS or not np.array_equal(self.dates, dates):
            raise ValueError("canonical replay must receive the admitted stock review calendar")
        if self.canonical_bars is None:
            if self.panel.stocks[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical stock tape differs from CUDA input")
            self.canonical_bars = bars
        key = fit.tobytes()
        ref_weights, ref_mask, digests = self.reference[key]
        if self.canonical_bars is bars:
            return ref_weights[:, idx], ref_mask[:, idx]
        different = (bars != self.canonical_bars) & ~(np.isnan(bars) & np.isnan(self.canonical_bars))
        pivot = int(np.flatnonzero(different.any(axis=(1, 2)))[0])
        if pivot not in digests:
            raise ValueError("canonical price shock does not match a registered prefix")
        signals = Signals(
            np.concatenate((self.panel.stocks[:WARMUP], bars)), self.panel.spy, self.panel.dates, self.device
        )
        quality = signals.xbrl_aim(self.panel.quality)
        check = self.price_checks.setdefault(key, {})
        result = None
        for i, schedule in enumerate(SCHEDULES):
            expert = PriceExperts(signals, schedule)
            aims, _ = expert.path(fit)
            w, m = order_path(signals, fuse(aims, quality), schedule, native=False)
            check.setdefault(str(dates[pivot]), {})[schedule.name] = prefix_digest(w, m, pivot) == digests[pivot][i]
            if idx // len(MIXES) == i:
                result = w[:, idx % len(MIXES), -1].cpu().numpy(), m[:, idx % len(MIXES), -1].cpu().numpy()
        return result


def run(directory: Path, binding: dict) -> None:
    import os

    os.environ["CUBLAS_WORKSPACE_CONFIG"] = ":4096:8"
    import torch

    if torch.version.cuda is None or not torch.cuda.is_available() or torch.version.hip:
        raise RuntimeError("ALPHA-45 requires NVIDIA Colab CUDA; no CPU fallback")
    torch.use_deterministic_algorithms(True)
    torch.set_float32_matmul_precision("highest")
    device = torch.device("cuda", 0)
    panel = read_panel(directory / "panel.npz", binding["panel_sha256"])
    started = time.monotonic()
    print(f"Scoring the registered CUDA study on {torch.cuda.get_device_name(0)}", flush=True)
    study = Study(panel, device)
    full_fit = np.ones(len(study.dates), dtype=bool)
    detail, nominal, traded, averaged, checkpoint = study.score(full_fit)
    print("Completed full-review native phases across all 12 arms and 5 seeds", flush=True)
    folds, train, test = [], [], []
    for fold in study.folds:
        fit = np.zeros_like(full_fit)
        fit[fold.train_indices] = True
        checks, pre, out = study.score(fit, fold)
        folds.append({"fold": fold.split_id, "test_groups": fold.test_groups, "schedules": checks})
        train.append(pre)
        test.append(out)
        print(f"Completed CUDA CPCV split {len(folds)}/{len(study.folds)}", flush=True)
    train, test = np.stack(train), np.stack(test)
    native_cpcv = {}
    for i, cost in enumerate(FIT_COSTS):
        active = all(s["all_test_phases_active"] for f in folds for s in f["schedules"].values())
        complete = active and bool(np.isfinite(train[:, :, i]).all() and np.isfinite(test[:, :, i]).all())
        pbo = compute_pbo(train[:, :, i], test[:, :, i], LABELS) if complete else None
        native_cpcv[str(cost)] = {"complete_folds": complete, "pbo": pbo.pbo if pbo is not None else None}

    returns_by_cost = averaged[..., [COSTS.index(bp) for bp in FIT_COSTS]]
    print("Running 20,000 synchronized CUDA stationary bootstrap draws", flush=True)
    inference = bootstrap(returns_by_cost, study.signals.tensor(panel.baseline[WARMUP:].mean(axis=1)))
    # This is the same evaluator used by bayn-playground evaluate --defer-unquoted.
    # The in-process view excludes warmup from the review calendar and never transfers the unused archive tape.
    view = calendar_view(panel, directory / "review", binding["pack_sha256"], experiment="alpha45")
    weights, mask, _ = study.reference[full_fit.tobytes()]
    chosen = LABELS.index(PRIMARY)
    print("Running canonical next-open replay and fresh price-prefix probes", flush=True)
    canonical = evaluate(
        view,
        {label: partial(study.build, i) for i, label in enumerate(LABELS)},
        selected=PRIMARY,
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        git_commit=binding["source_commit"],
        strategy_sha256=binding["source_bundle_sha256"],
        expected=(weights[:, chosen], mask[:, chosen]),
        symbols=STOCKS,
        phase_period=SCHEDULES[1].period,
        cpcv_test_groups=3,
        defer_unquoted=True,
    )
    truth = study.tape.run(
        weights[:, chosen],
        COSTS,
        annual_borrow=BORROW,
        long_only=None,
        rebalance_mask=mask[:, chosen],
        defer_unquoted=True,
    )
    np.testing.assert_allclose(traded[:, chosen].cpu().numpy(), truth.turnover[COSTS.index(0)], rtol=0, atol=1e-11)
    error = float(np.max(np.abs(nominal[:, chosen].T.cpu().numpy() - truth.returns)))
    if error > 1e-11:
        raise ValueError(f"CUDA next-open replay disagrees with canonical accounting: {error}")
    canonical["compute_target"] = f"google-colab-cuda: {torch.cuda.get_device_name(0)}"
    canonical["eligible_to_request_sealed"] = False
    canonical["source_archive_manifest_sha256"] = binding["pack_sha256"]
    canonical["calendar_view"] = view.manifest
    torch.cuda.synchronize()
    receipt = {
        "schema": "bayn.research.alpha45.cuda.v1",
        "binding": binding,
        "device": torch.cuda.get_device_name(0),
        "device_capability": torch.cuda.get_device_capability(0),
        "torch": str(torch.__version__),
        "cuda": torch.version.cuda,
        "workload_seconds": round(time.monotonic() - started, 2),
        "review_sessions": len(study.dates),
        "warmup_sessions": WARMUP,
        "sealed_looks": 0,
        "crypto_observations": 0,
        "macro_inputs": 0,
        "risk_feature_inputs": 0,
        "arms": LABELS,
        "mixes": list(MIXES),
        "members": (*SEEDS, "ensemble"),
        "costs": COSTS,
        "phase_replay": detail,
        "folds": folds,
        "native_cpcv": native_cpcv,
        "price_prefix": list(study.price_checks.values()),
        "canonical_max_return_difference": error,
        "bootstrap": inference,
    }
    write_json(directory / "canonical.json", canonical)
    write_json(directory / "gpu.json", receipt)
    np.savez_compressed(directory / "checkpoint.npz", **checkpoint)
    # Only the two nominal fee tiers consumed by the formal CLIs need a daily readback.
    formal_costs = (0, 5)
    family = nominal[..., [COSTS.index(bp) for bp in formal_costs]].permute(1, 2, 0).cpu().numpy()
    np.savez_compressed(
        directory / "returns.npz",
        dates=study.dates,
        arms=LABELS,
        costs=formal_costs,
        family=family,
        daily_turnover=traded.T.cpu().numpy(),
    )
    print("Canonical, native CUDA and checkpoint receipts written", flush=True)
