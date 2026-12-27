"""The fixed ALPHA-35 grid, CUDA portfolio replay and development-only statistics."""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from itertools import product
from pathlib import Path

import numpy as np
import torch
from torch import Tensor

from bayn_research.kernels import alpha35_cuda as kernels
from bayn_research.models.alpha35_inputs import FUNDAMENTALS, NLP, validate_calendar
from bayn_research.models.sec_nlp_lazy_prices import ROSTER_SHA256, _sha
from bayn_research.validation.cpcv import generate_cpcv_splits

MIXES = ("xbrl_sue_roa", "xbrl_4factor", "xbrl_4factor_plus_filing_nlp")
OPTIMIZERS = ("sector_beta_neutral_rank", "lw_cov_l1_admm")
CADENCES = (63, 126)
TRIALS = tuple(product(MIXES, OPTIMIZERS, CADENCES))
LABELS = tuple(f"{mix}:{optimizer}:R{cadence}" for mix, optimizer, cadence in TRIALS)
TRIAL_INDICES = tuple(range(len(TRIALS)))
PRIMARY = "xbrl_4factor_plus_filing_nlp:lw_cov_l1_admm:R63"
COSTS = (0, 2, 5, 10, 15)
BORROW = 0.005
PHASES = 42
DRAWS, BLOCK, SEED = 20_000, 21, 35
WF_SEEDS = (35, 350, 3500)
PURGE, EMBARGO = 20, 5
HYPOTHESIS = "First-reported earnings, cash profitability and filing changes improve a beta-neutral XBRL sleeve."


def protocol() -> dict:
    return {
        "schema": "bayn.alpha35.preregistration.v1",
        "development": ["2016-01-04", "2023-12-29"],
        "sessions": 2012,
        "scope": "138 registered US equities; SPY risk reference and SHY cash reference only",
        "hypothesis": HYPOTHESIS,
        "trials": LABELS,
        "primary": PRIMARY,
        "warmup": kernels.WINDOW,
        "covariance": "Ledoit-Wolf scaled identity; center on observed dates, zero centered residual on missing rows",
        "min_quotes": kernels.MIN_QUOTES,
        "signal_clock": "Original SEC filed date plus one complete following session, next-open execution",
        "signal_mix": (
            "Equal centered midranks; GP/A and margin trend share one vote; FinBERT cosine and delta share one"
        ),
        "alpha_scale": kernels.ALPHA_SCALE,
        "gamma": kernels.GAMMA,
        "l1_turnover": kernels.TURNOVER_PENALTY,
        "admm": {
            "rho": kernels.RHO,
            "convex_steps": kernels.ADMM_STEPS,
            "binding_share_steps": kernels.CONCENTRATED_STEPS,
            "ridge": kernels.RIDGE,
            "certificate": "relaxed convex dual upper bound minus feasible primal objective",
        },
        "max_diagonal_share": kernels.MAX_VARIANCE_SHARE,
        "annual_volatility_target": kernels.VOL_TARGET,
        "gross_limit": 1,
        "costs_bps": COSTS,
        "borrow_annual": BORROW,
        "quote_policy": "defer the whole pending rebalance when any held or targeted name is unquoted",
        "cpcv": {"groups": 6, "test_groups": 3, "purge": PURGE, "embargo": EMBARGO},
        "walk_forward": {"seeds": WF_SEEDS, "folds": 4, "test_sessions": 252, "purge": PURGE, "embargo": EMBARGO},
        "phase_offsets": PHASES,
        "leave_one_sector_out": True,
        "bootstrap": {
            "draws": DRAWS,
            "expected_block": BLOCK,
            "seed": SEED,
            "cost_bp": 5,
            "benchmark": "50/50 daily B0 and Macro V3",
            "tests": ["White reality check", "Hansen consistent SPA"],
        },
    }


def registration_bytes() -> bytes:
    return (json.dumps(protocol(), sort_keys=True, indent=2) + "\n").encode()


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: tuple[str, ...]
    sectors: tuple[str, ...]
    sector_ids: np.ndarray
    opens: np.ndarray
    closes: np.ndarray
    market: np.ndarray
    shy: np.ndarray
    baseline: np.ndarray
    factors: np.ndarray


def load_panel(path: Path, expected_sha256: str) -> Panel:
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected_sha256:
        raise ValueError("ALPHA-35 equity panel SHA-256 mismatch")
    keys = {"dates", "symbols", "sectors", "sector_ids", "opens", "closes", "market", "shy", "baseline", "factors"}
    with np.load(path, allow_pickle=False) as raw:
        if len(raw.files) != len(keys) or set(raw.files) != keys:
            raise ValueError("ALPHA-35 requires an equity-only panel")
        dates = validate_calendar(raw["dates"])
        if len(dates) != 2012 or dates[0] != "2016-01-04" or dates[-1] != "2023-12-29":
            raise ValueError("Unexpected development calendar")
        data = dict(raw)
    symbols, sectors = tuple(data.pop("symbols").tolist()), tuple(data.pop("sectors").tolist())
    if (
        len(symbols) != 138
        or symbols != tuple(sorted(set(symbols)))
        or not all(isinstance(s, str) and s.isascii() and s.isalpha() and s.isupper() for s in symbols)
        or len(sectors) != 11
        or sectors != tuple(sorted(set(sectors)))
        or data["sector_ids"].shape != (138,)
        or data["sector_ids"].dtype.kind not in "iu"
        or set(data["sector_ids"].tolist()) != set(range(len(sectors)))
    ):
        raise ValueError("Unexpected sector or US equity roster")
    if _sha(dict(zip(symbols, (sectors[i] for i in data["sector_ids"]), strict=True))) != ROSTER_SHA256:
        raise ValueError("ALPHA-35 sector map differs from the registered SP100 roster")
    shape = (len(dates), len(symbols))
    opens, closes = data["opens"], data["closes"]
    quoted = np.isfinite(opens)
    if (
        opens.shape != shape
        or closes.shape != shape
        or np.isinf(opens).any()
        or np.isinf(closes).any()
        or not np.array_equal(np.isfinite(closes), quoted)
        or (opens[quoted] <= 0).any()
        or (closes[quoted] <= 0).any()
        or data["factors"].shape != (*shape, len(FUNDAMENTALS))
        or np.isinf(data["factors"]).any()
        or not np.isfinite(data["factors"]).any(axis=(0, 2)).all()
        or data["baseline"].shape != (len(dates), 2)
        or not np.isfinite(data["baseline"]).all()
        or (data["baseline"] <= -1).any()
        or any(
            data[ticker].shape != (len(dates), 2) or not np.isfinite(data[ticker]).all() or (data[ticker] <= 0).any()
            for ticker in ("market", "shy")
        )
    ):
        raise ValueError("Malformed prices, accounting features or baseline")
    return Panel(symbols=symbols, sectors=sectors, **data)


def _scores(factors: Tensor, eligible: Tensor) -> Tensor:
    sue, roa, profit, margin, accrual, sim, sentiment = kernels.rank(factors.mT, eligible[:, None, :]).unbind(dim=-2)
    base = sue + roa
    quad = base + (profit + margin) / 2 + accrual
    return torch.stack((base / 2, quad / 4, (quad + (sim + sentiment) / 2) / 5), dim=-2)


def review_mask(length: int, cadence: int) -> np.ndarray:
    t = np.arange(length)
    return (t >= kernels.WINDOW) & ((t - kernels.WINDOW) % cadence == 0)


def build_targets(
    closes: Tensor,
    market: Tensor,
    factors: Tensor,
    groups: Tensor,
    trials=TRIAL_INDICES,
    *,
    primary_schedule_only: bool = False,
    evidence: bool = False,
) -> tuple[Tensor, dict]:
    """Each offset has its own prior target, including the first zero-inventory review."""
    length, assets = closes.shape
    out = closes.new_zeros((len(trials), length, assets))
    diagnostics = {LABELS[i]: [] for i in trials}
    has_signal = torch.isfinite(factors[..., : len(FUNDAMENTALS)]).any(dim=-1)
    for cadence in CADENCES:
        active = [(i, idx) for i, idx in enumerate(trials) if TRIALS[idx][2] == cadence]
        if not active:
            continue
        offsets = 1 if primary_schedule_only else cadence
        for start in range(kernels.WINDOW, length, cadence):
            stop = min(start + offsets, length)
            for t0 in range(start, stop, 32):
                t1 = min(t0 + 32, stop)
                days = torch.arange(t0, t1, device=closes.device)
                risk = kernels.market_risk(closes, market, days, groups, has_signal[days])
                scores = _scores(factors[days], risk.eligible)
                for strategy in OPTIMIZERS:
                    arms = [(pos, idx) for pos, idx in active if TRIALS[idx][1] == strategy]
                    if not arms:
                        continue
                    picks = [pos for pos, _ in arms]
                    bets = scores[:, [MIXES.index(TRIALS[idx][0]) for _, idx in arms], :]
                    if strategy == OPTIMIZERS[0]:
                        w = kernels.rank_control(bets, risk)
                        errors = binds = None
                    else:
                        prev = out[picks, t0 - cadence : t1 - cadence].transpose(0, 1)
                        if start == kernels.WINDOW:
                            prev = torch.zeros_like(bets)
                        w, errors, binds = kernels.optimize(bets, prev, risk)
                    out[picks, t0:t1] = w.transpose(0, 1)
                    if not evidence:
                        continue
                    dollars = w.sum(dim=-1)
                    sector = (w @ groups).abs().amax(dim=-1)
                    beta = (w * risk.beta[:, None, :]).sum(dim=-1)
                    gross = w.abs().sum(dim=-1)
                    vol = ((w @ risk.covariance) * w).sum(dim=-1).clamp_min(0).sqrt()
                    share = kernels.variance_share(w, risk.covariance.diagonal(dim1=-2, dim2=-1))
                    fields = (dollars.abs(), sector, beta.abs(), gross, vol, share)
                    for j, (_, idx) in enumerate(arms):
                        rows = torch.stack([f[:, j] for f in fields], dim=-1)
                        if errors is not None:
                            rows = torch.cat((rows, errors[:, j : j + 1], binds[:, j : j + 1]), dim=-1)
                        diagnostics[LABELS[idx]].append(rows)
    if not evidence:
        return out, {}
    result = {}
    for label, batches in diagnostics.items():
        rows = torch.cat(batches)
        peaks = rows.amax(dim=0).tolist()
        if (
            not torch.isfinite(rows).all()
            or max(peaks[:3]) >= 1e-12
            or peaks[3] > 1 + 1e-12
            or peaks[4] > kernels.VOL_TARGET + 1e-12
            or peaks[5] > kernels.MAX_VARIANCE_SHARE + 1e-10
        ):
            raise ValueError(f"ALPHA-35 infeasible target {label}: {peaks}")
        result[label] = {
            "targets": len(rows),
            "max_dollar": peaks[0],
            "max_sector": peaks[1],
            "max_beta": peaks[2],
            "max_gross": peaks[3],
            "max_forecast_volatility": peaks[4],
            "median_forecast_volatility": float(rows[:, 4].median()),
            "max_diagonal_variance_share": peaks[5],
            "max_objective_upper_gap": peaks[6] if len(peaks) > 6 else None,
            "concentration_binding": int(rows[:, 7].sum()) if len(peaks) > 7 else None,
        }
    return out, result


def opening_replay(
    dates: np.ndarray,
    opens: Tensor,
    closes: Tensor,
    weights: Tensor,
    trial: Tensor,
    review: Tensor,
    bp: Tensor,
    *,
    shy: Tensor | None = None,
) -> tuple[Tensor, Tensor, Tensor]:
    """Batched exact next-open fractional-share replay; all scenarios stay on the device."""
    days = np.diff(dates.astype("datetime64[D]")).astype(int)
    quoted = torch.isfinite(opens) & torch.isfinite(closes)
    indices = torch.arange(len(opens), device=opens.device)[:, None]
    last = torch.cummax(torch.where(quoted, indices, 0), dim=0).values
    marks = closes.gather(0, last)
    overnight = torch.where(quoted[1:] & torch.isfinite(marks[:-1]), opens[1:] / marks[:-1], 1.0)
    intraday = torch.where(quoted, closes / opens, 1.0)
    fees = bp[:, None] / 10_000
    value = opens.new_zeros((len(trial), opens.shape[1]))
    cash = nav = opens.new_ones((len(trial), 1))
    pending_target = torch.zeros_like(value)
    pending = torch.zeros_like(cash, dtype=torch.bool)
    out = opens.new_zeros((len(opens), len(trial)))
    deferred, turnover, low = torch.zeros_like(out), torch.zeros_like(out), torch.ones_like(cash)
    for t, days_elapsed in enumerate(days, start=1):
        borrow = -value.clamp_max(0).sum(dim=-1, keepdim=True) * (BORROW * days_elapsed / 365)
        cash = cash - borrow
        if shy is not None:
            available = (nav - value.abs().sum(dim=-1, keepdim=True)).clamp_min(0)
            cash = cash + available * (shy[t, 0] / shy[t - 1, 1] - 1)
        opening = value * overnight[t - 1]
        open_nav = cash + opening.sum(dim=-1, keepdim=True)
        event = review[:, t - 1 : t]
        pending_target = torch.where(event, weights[trial, t - 1], pending_target)
        pending = pending | event
        blocked = (((opening != 0) | (pending_target != 0)) & ~quoted[t]).any(dim=-1, keepdim=True)
        trade = pending & ~blocked
        delta = torch.where(trade, open_nav * pending_target - opening, 0.0)
        traded = delta.abs().sum(dim=-1, keepdim=True)
        cash = cash - delta.sum(dim=-1, keepdim=True) - fees * traded
        opening = opening + delta
        if shy is not None:
            available = (open_nav - fees * traded - opening.abs().sum(dim=-1, keepdim=True)).clamp_min(0)
            cash = cash + available * (shy[t, 1] / shy[t, 0] - 1)
        value = opening * intraday[t]
        closing = cash + value.sum(dim=-1, keepdim=True)
        low = torch.minimum(low, torch.minimum(open_nav, closing))
        out[t] = (closing / nav - 1).squeeze(-1)
        turnover[t] = (traded / open_nav).squeeze(-1)
        deferred[t] = (pending & blocked).squeeze(-1)
        pending = pending & ~trade
        nav = closing
    if not torch.isfinite(out).all() or bool((low <= 0).any()):
        raise ValueError("Non-positive or invalid replay NAV")
    return out, turnover, deferred


def _folds(net: Tensor) -> dict:
    folds = generate_cpcv_splits(len(net), n_groups=6, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    modes = {}
    for name, sets in (("train", [f.train_indices for f in folds]), ("test", [f.test_indices for f in folds])):
        modes[name] = torch.stack([kernels.annualized_sharpe(net[ix], dim=0) for ix in sets])
    return {name: values.tolist() for name, values in modes.items()}


def _walk_forward(net: Tensor) -> list[dict]:
    result = []
    for seed in WF_SEEDS:
        start = 2 * kernels.WINDOW + PURGE + EMBARGO + int(np.random.default_rng(seed).integers(0, 63))
        for index in range(4):
            first = start + index * (252 + EMBARGO)
            last = first + 252
            train_end = first - PURGE - EMBARGO
            train = kernels.annualized_sharpe(net[:train_end], dim=0)
            test = kernels.annualized_sharpe(net[first:last], dim=0)
            best = int(train.argmax())
            result.append(
                {
                    "seed": seed,
                    "train_end_exclusive": train_end,
                    "test": [first, last],
                    "train_sharpe": train.tolist(),
                    "test_sharpe": test.tolist(),
                    "train_selected": LABELS[best],
                }
            )
    return result


def on_device(panel: Panel, filing: np.ndarray, device: str) -> tuple[Tensor, ...]:
    if filing.shape != (*panel.closes.shape, len(NLP)) or np.isinf(filing).any():
        raise ValueError("Unexpected PIT filing score shape")

    def tensor(array):
        return torch.as_tensor(array.copy(), dtype=torch.float64, device=device)

    groups = torch.nn.functional.one_hot(torch.as_tensor(panel.sector_ids, device=device), len(panel.sectors))
    return (
        tensor(panel.opens),
        tensor(panel.closes),
        tensor(panel.market[:, 1]),
        tensor(panel.shy),
        tensor(panel.baseline),
        tensor(np.concatenate((panel.factors, filing), axis=-1)),
        groups.to(torch.float64),
    )


def evaluate_cuda(panel: Panel, filing: np.ndarray) -> tuple[dict, dict[str, np.ndarray]]:
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-35 requires a live CUDA device")
    o, c, market, shy, base, factors, groups = on_device(panel, filing, "cuda")
    weights, diagnostics = build_targets(c, market, factors, groups, evidence=True)
    length = len(panel.dates)
    labels = len(TRIALS)
    device = c.device
    mask = torch.as_tensor(np.stack([review_mask(length, cadence) for _, _, cadence in TRIALS]), device=device)
    trial = torch.arange(labels, device=device)
    cost = c.new_tensor(COSTS)
    args = (panel.dates, o, c)
    returns, turnover, deferred = opening_replay(
        *args,
        weights,
        trial.repeat_interleave(len(COSTS)),
        mask.repeat_interleave(len(COSTS), dim=0),
        cost.repeat(labels),
    )
    cost_path = returns.reshape(length, labels, len(COSTS))
    net = cost_path[..., COSTS.index(5)]
    carry, _, _ = opening_replay(*args, weights, trial, mask, c.new_full((labels,), 5.0), shy=shy)
    phase = torch.cat(
        [mask if offset == 0 else torch.nn.functional.pad(mask[:, :-offset], (offset, 0)) for offset in range(PHASES)]
    )
    phase_net, _, phase_deferred = opening_replay(
        *args,
        weights,
        trial.repeat(PHASES).repeat_interleave(2),
        phase.repeat_interleave(2, dim=0),
        c.new_tensor((5, 10)).repeat(labels * PHASES),
    )
    phase_net = phase_net.reshape(length, PHASES, labels, 2)
    stripped = []
    sector_diagnostics = []
    for sector_id in range(len(panel.sectors)):
        selected = groups[:, sector_id] == 0
        excluded, binding = build_targets(
            c[:, selected], market, factors[:, selected], groups[selected], primary_schedule_only=True, evidence=True
        )
        sector_path, _, _ = opening_replay(
            panel.dates, o[:, selected], c[:, selected], excluded, trial, mask, c.new_full((labels,), 5.0)
        )
        stripped.append(kernels.annualized_sharpe(sector_path, dim=0).tolist())
        sector_diagnostics.append({label: row["max_objective_upper_gap"] for label, row in binding.items()})
    boot = kernels.bootstrap(net, base.mean(dim=-1), draws=DRAWS, block=BLOCK, seed=SEED)
    rtx_gap = int(np.searchsorted(panel.dates, "2020-03-31"))
    primary = LABELS.index(PRIMARY)
    compared_mask = mask[:, :-1].cpu().numpy()
    gpu = {
        "trials": LABELS,
        "feasibility": diagnostics,
        "sessions": length,
        "sharpe_by_cost": kernels.annualized_sharpe(cost_path, dim=0).tolist(),
        "realized_volatility_5bp": (net.std(dim=0, correction=1) * math.sqrt(252)).tolist(),
        "turnover_5bp": (turnover.reshape_as(cost_path)[..., COSTS.index(5)].mean(dim=0) * 252).tolist(),
        "shy_carry_sharpe_5bp": kernels.annualized_sharpe(carry, dim=0).tolist(),
        "cpcv": _folds(cost_path[..., [COSTS.index(5), COSTS.index(10)]]),
        "walk_forward": _walk_forward(net),
        "phase_sharpe_5bp": kernels.annualized_sharpe(phase_net[..., 0], dim=0).tolist(),
        "phase_sharpe_10bp": kernels.annualized_sharpe(phase_net[..., 1], dim=0).tolist(),
        "phase_average_sharpe_5bp": kernels.annualized_sharpe(phase_net[..., 0].mean(dim=1), dim=0).tolist(),
        "phase_average_sharpe_10bp": kernels.annualized_sharpe(phase_net[..., 1].mean(dim=1), dim=0).tolist(),
        "leave_sector_out_sharpe_5bp": dict(zip(panel.sectors, stripped, strict=True)),
        "leave_sector_out_objective_gap": dict(zip(panel.sectors, sector_diagnostics, strict=True)),
        "rtx_gap_base_deferrals": int(deferred[rtx_gap].sum()),
        "rtx_gap_phase_deferrals": int(phase_deferred[rtx_gap, ::2].sum()),
        "bootstrap": {key: value.tolist() for key, value in boot.items()},
    }
    checkpoint = {
        "dates": panel.dates,
        "symbols": np.asarray(panel.symbols),
        "base_returns": cost_path.cpu().numpy(),
        "daily_turnover": turnover.reshape_as(cost_path)[..., COSTS.index(0)].T.contiguous().cpu().numpy(),
        "shy_carry_returns": carry.cpu().numpy(),
        "review": mask.cpu().numpy(),
        "review_targets": weights[:, :-1][compared_mask].cpu().numpy(),
        "primary_phase_average": phase_net.mean(dim=1)[:, primary].cpu().numpy(),
    }
    return gpu, checkpoint
