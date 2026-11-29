"""Fit independent CUDA seeds on matched causal origins and replay their target paths."""

import hashlib
import math
from dataclasses import dataclass, replace

import numpy as np
import torch

from bayn_research.data.alpha44 import Panel
from bayn_research.experiments.alpha49_worker import price_shock
from bayn_research.experiments.alpha50_protocol import MIXES, PRIMARY
from bayn_research.experiments.alpha58_worker import macro_shock
from bayn_research.experiments.alpha65_protocol import (
    CLIP,
    INITIAL_EPOCHS,
    LR,
    REFIT_EPOCHS,
    REGIME_WINDOW,
    TRAIN_WARMUP,
    WEIGHT_DECAY,
)
from bayn_research.models.alpha42_features import (
    CADENCE,
    FIT_HISTORY,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    WARMUP,
    features,
    lag,
    rolling_mean,
    rolling_vol,
    training_trajectories,
)
from bayn_research.models.alpha44_book import pillar, sector_matrix
from bayn_research.models.alpha49_tranches import overlap, standardize
from bayn_research.models.alpha50_structure import conviction
from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalExperts, MacroOrthogonalRisk, macro_beta
from bayn_research.models.alpha65_holding import OpeningTape, core_windows, holding_loss
from bayn_research.models.alpha65_scaling import Scorer

INFERENCE_BATCH = 40
SUFFIX = 40


def exact(left, right):
    return torch.equal(left.contiguous().view(torch.uint8), right.contiguous().view(torch.uint8))


def model_digest(network):
    digest = hashlib.sha256()
    for key, value in network.state_dict().items():
        digest.update(key.encode() + b"\0" + value.detach().cpu().contiguous().numpy().tobytes())
    return digest.hexdigest()


def macro_features(panel, etfs):
    closes = np.log(np.column_stack((panel.spy[:, 3], etfs)))
    daily = closes - lag(closes)
    spy, tlt, shy, hyg, ief = daily.T
    macro = np.log1p(panel.baseline[:, 1])
    result = np.column_stack(
        (
            100 * rolling_mean(spy, REGIME_WINDOW),
            20 * rolling_vol(spy, REGIME_WINDOW),
            100 * rolling_mean(tlt - shy, REGIME_WINDOW),
            100 * rolling_mean(hyg - ief, REGIME_WINDOW),
            100 * rolling_mean(macro, REGIME_WINDOW),
            20 * rolling_vol(macro, REGIME_WINDOW),
        )
    )
    return np.nan_to_num(result).clip(-5, 5).astype(np.float32)


@dataclass
class Inputs:
    panel: Panel
    tape: OpeningTape
    stock: torch.Tensor
    regime: torch.Tensor
    sector: torch.Tensor
    risk: MacroOrthogonalRisk

    @classmethod
    def build(cls, panel, etfs, device):
        data = features(panel.stocks, panel.spy[:, None], ("SPY",), include_macro=False, basis_dtype=np.float64)

        def crystal(x):
            return torch.as_tensor(np.ascontiguousarray(x), device=device)

        sectors = sector_matrix(device)
        available = crystal(data.available)
        factor = crystal(panel.quality)
        observed = factor.isfinite() & available[..., None]
        # Normalize original-vintage factors only among observed names at the review close.
        z = standardize(factor.transpose(1, 2), available[:, None]).transpose(1, 2)
        stock = torch.cat((crystal(data.stocks), z.clamp(-5, 5).float(), observed.float()), dim=-1)
        risk = MacroOrthogonalRisk(
            available,
            crystal(data.spy_beta),
            crystal(macro_beta(panel.stocks[..., 3], panel.baseline[:, 1], data.available)),
            crystal(data.risk_history),
            crystal(data.diagonal_vol),
            sectors,
        )
        return cls(
            panel,
            OpeningTape(panel.dates, panel.stocks, data.available),
            stock,
            crystal(macro_features(panel, etfs)),
            sectors.argmax(dim=1),
            risk,
        )

    def __getitem__(self, index):
        return self.stock[index], self.regime[index], self.sector, self.risk.available[index]

    def risk_at(self, index):
        r = self.risk
        return MacroOrthogonalRisk(
            r.available[index], r.spy[index], r.macro[index], r.history[index], r.diagonal[index], r.sectors
        )


@dataclass
class Probe:
    key: str
    pivot: int
    inputs: Inputs

    @classmethod
    def build(cls, original, etfs, pivot, filings, device):
        base = original.panel
        shock = price_shock(base, pivot)
        cases = (
            ("stock_prices", pivot, replace(base, stocks=shock.stocks)),
            ("spy", pivot, replace(base, spy=shock.spy)),
            ("macro_v3", pivot, macro_shock(base, pivot)),
            ("original_xbrl", pivot + 2, replace(base, quality=filings)),
        )
        for key, cut, changed in cases:
            altered = Inputs.build(changed, etfs, device)
            for name in ("stocks", "spy", "baseline", "quality"):
                if getattr(base, name)[:cut].tobytes() != getattr(changed, name)[:cut].tobytes():
                    raise ValueError(f"{key}: modified raw inputs before the registered probe")
            pairs = [(original.stock, altered.stock), (original.regime, altered.regime)]
            pairs.extend(
                (getattr(original.risk, k), getattr(altered.risk, k))
                for k in ("available", "spy", "macro", "history", "diagonal", "basis")
            )
            if not all(exact(a[:cut], b[:cut]) for a, b in pairs) or all(
                exact(a[cut : cut + SUFFIX], b[cut : cut + SUFFIX]) for a, b in pairs
            ):
                raise ValueError(f"{key}: feature/risk probe was invalid")
            yield cls(key, cut, altered)

    @property
    def end(self):
        return min(len(self.inputs.stock), self.pivot + SUFFIX)


def history(data, mask, origin):
    return [
        day
        for group in training_trajectories(
            data.panel.stocks, data.tape.available, mask, origin, history_sessions=FIT_HISTORY + TRAIN_WARMUP * CADENCE
        )
        for day in group
    ]


def plans(data, fit, probes):
    mask = np.r_[np.ones(WARMUP - PURGE, dtype=bool), np.zeros(PURGE, dtype=bool), fit]
    last = None
    result = []
    for day in range(WARMUP, len(mask), REFIT_EVERY):
        eligible = history(data, mask, day)
        for probe in probes:
            if day >= probe.pivot:
                continue
            # The verified raw prefix includes every input through the last
            # realization consumed by this refit, including next-open drift.
            if eligible != history(probe.inputs, mask, day) or (eligible and eligible[-1] + CADENCE + 1 >= probe.pivot):
                raise ValueError(f"{probe.key}: prefix checkpoints do not share an identical causal fit")
        context = [date for date in eligible if date < day - FIT_HISTORY]
        days = eligible[len(context) :]
        updates = days if days and (last is None or days[-1] > last) else []
        if updates:
            last = days[-1]
        result.append((day, min(day + REFIT_EVERY, len(mask)), updates, context if updates else []))
    if not result[0][2]:
        raise ValueError("ALPHA-65 has no eligible initial fit")
    return result


class TrainWindow:
    def __init__(self, data, days, context):
        rows, active = core_windows(days, context)
        self.indices = rows.ravel()
        _, self.width = rows.shape
        device = data.stock.device
        self.active = torch.as_tensor(active, device=device)
        self.inputs = data[self.indices]
        self.marks, _, _ = data.tape.intervals(rows + 1, rows + 1 + CADENCE, CADENCE, device)
        self.risk = data.risk_at(self.indices)
        self.count = len(days) * CADENCE

    def size(self, w):
        return self.risk.size(w.flatten(0, 1)).unflatten(0, (-1, self.width))

    def loss(self, scores):
        tranches = self.size(scores.double().tanh().unflatten(0, (-1, self.width))[..., None, :])
        core = holding_loss(tranches, self.active, self.marks, warmup=TRAIN_WARMUP, size=self.size).losses
        return torch.where(self.active[:, TRAIN_WARMUP:], core.squeeze(-1), 0.0).sum() / self.count


class Trainer:
    def __init__(self, data, arm, seed):
        torch.manual_seed(seed)
        self.network = Scorer(data.stock.shape[-1], data.regime.shape[-1], data.risk.sectors.shape[-1], arm).to("cuda")
        self.reset_optimizer()

    def reset_optimizer(self):
        self.optimizer = torch.optim.AdamW(self.network.parameters(), lr=LR, weight_decay=WEIGHT_DECAY, fused=True)

    def fit(self, window, epochs):
        self.network.train()
        for step in range(epochs):
            self.optimizer.param_groups[0]["lr"] = LR * (1 + math.cos(math.pi * step / epochs)) / 2
            self.optimizer.zero_grad(set_to_none=True)
            with torch.autocast("cuda", dtype=torch.bfloat16):
                scores = self.network(*window.inputs)
            if scores.dtype != torch.bfloat16:
                raise RuntimeError("training forward did not produce native BF16 scores")
            loss = window.loss(scores)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(self.network.parameters(), CLIP, error_if_nonfinite=True, foreach=True)
            self.optimizer.step()
        if not bool(loss.isfinite()):
            raise ValueError("nonfinite ALPHA-65 holding objective")
        return loss.item()

    @torch.inference_mode()
    def predict(self, data, start, end):
        self.network.eval()
        rows = []
        with torch.autocast("cuda", dtype=torch.bfloat16):
            for left in range(start, end, INFERENCE_BATCH):
                rows.append(self.network(*data[slice(left, min(left + INFERENCE_BATCH, end))]))
        return torch.cat(rows)


def neural_paths(data, fit, probes, initial, *, diagnostic=False):
    schedule = plans(data, fit, probes)
    models = [[Trainer(data, arm, seed) for seed in SEEDS] for arm in range(3)]
    evidence, base, variants = [], [], {id(p): [] for p in probes}
    for step, (start, end, days, context) in enumerate(schedule):
        window = TrainWindow(data, days, context) if days and (step or initial is None) else None
        epoch_count = INITIAL_EPOCHS if step == 0 else REFIT_EPOCHS
        losses, scores = [], [base, *(variants[id(p)] for p in probes if start < p.end)]
        consumers = [data, *(p.inputs for p in probes if start < p.end)]
        stage = [[] for _ in consumers]
        for ai, bank in enumerate(models):
            by_seed = [[] for _ in consumers]
            for si, model in enumerate(bank):
                if step == 0 and initial is not None:
                    model.network.load_state_dict(initial[ai][si])
                if window is not None:
                    losses.append(model.fit(window, epoch_count))
                if step == 0:
                    model.reset_optimizer()
                for observer, xs in zip(by_seed, consumers, strict=True):
                    observer.append(model.predict(xs, start, end))
            for observer, seed_scores in zip(stage, by_seed, strict=True):
                observer.append(torch.stack(seed_scores, dim=1))
        if step == 0 and initial is None:
            initial = [
                [{k: v.detach().clone() for k, v in model.network.state_dict().items()} for model in bank]
                for bank in models
            ]
        for path, result in zip(scores, stage, strict=True):
            path.append(torch.stack(result, dim=1))
        evidence.append(
            {
                "origin": str(data.panel.dates[start]),
                "labels": len(days),
                "admissible_rolling_context": len(context),
                "last_label": days[-1] if days else None,
                "optimizer_steps": epoch_count if (days and (step or window is not None)) else 0,
                "mean_final_loss": float(np.mean(losses)) if losses else None,
            }
        )
        if diagnostic:
            print(f"ALPHA-65 full origin {start} labels={len(days)}", flush=True)

    def cat(path):
        return torch.cat(path, dim=0).double().tanh()

    return (
        cat(base),
        {id(p): cat(variants[id(p)])[: p.end - WARMUP] for p in probes},
        initial,
        evidence,
        [[model_digest(model.network) for model in bank] for bank in models],
        [sum(p.numel() for p in bank[0].network.parameters()) for bank in models],
    )


def control_paths(experts: MacroOrthogonalExperts, fit, probes):
    bank = experts.bank
    base, variants = [], {id(p): [] for p in probes}
    for start, end, _ in bank.evaluation_segments(fit):
        with torch.no_grad():
            base.append(bank.model(bank.stock[start:end], bank.macro[start:end], bank.available[start:end]))
            for p in probes:
                if start < p.end:
                    stock, _, _, quoted = p.inputs[slice(start, end)]
                    variants[id(p)].append(
                        bank.model(stock[..., : bank.stock.shape[-1]], bank.macro[start:end], quoted)
                    )

    def cat(parts):
        return torch.cat(parts, dim=0).unflatten(1, (2, len(SEEDS))).double()

    return cat(base), {id(p): cat(variants[id(p)])[: p.end - WARMUP] for p in probes}


@torch.no_grad()
def targets(data, control, neural, *, seed_paths=False):
    days = slice(WARMUP, WARMUP + len(neural))
    risk = data.risk_at(days)
    snapshots = torch.as_tensor(data.panel.quality[days], device=control.device)
    fundamental = pillar(snapshots.transpose(1, 2), risk.available, 2)
    mix = (MIXES[PRIMARY.split(":")[0]],)
    control_raw = conviction(control, fundamental, risk.available, mixes=mix)
    neural_seed = standardize(neural, risk.available[:, None, None])
    raw = torch.cat((control_raw, neural_seed.mean(dim=2)), dim=1)
    pooled = risk.size(overlap(risk.size(raw), 4))
    if seed_paths:
        frozen_by_seed = torch.cat(
            [conviction(control[:, :, i : i + 1], fundamental, risk.available, mixes=mix) for i in range(len(SEEDS))],
            dim=1,
        )
        seed_raw = torch.cat((frozen_by_seed, neural_seed.flatten(1, 2)), dim=1)
        seed = risk.size(overlap(risk.size(seed_raw), 4)).unflatten(1, (4, len(SEEDS)))
        return pooled, seed, risk.audit(pooled)
    return pooled
