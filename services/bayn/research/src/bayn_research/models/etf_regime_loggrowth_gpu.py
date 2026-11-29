"""ALPHA-27: weekly signed ETF sleeves and walk-forward exponentiated-gradient mixing."""

from __future__ import annotations

import time
from typing import NamedTuple

import numpy as np
import torch

from bayn_research.data.etf_regime import ETFS, INTRADAY, SECTORS, DevTensor
from bayn_research.kernels.etf_regime_ops import realized_components, realized_regime
from bayn_research.validation.cpcv import annualized_sharpe, generate_cpcv_splits, pearson_corr
from bayn_research.validation.portfolio import OpeningReplay, performance

HYPOTHESIS = (
    "Causal sector dispersion and signed intraday variation improve net ETF log growth over SHY "
    "without meaningful overlap with B0 or Macro V3."
)
REVIEW, REFIT, MIN_FIT, PURGE, EMBARGO = 5, 125, 120, 20, 5
LOOKBACK, GROSS_CAP, DEAD_BAND = 63, 0.65, 0.15
FEE, BORROW = 0.0005, 0.005
ARMS = ("sector-daily", "sector-protected", "cross-daily", "cross-jump", "cash")
LEARNED = {
    "eg-full": (tuple(range(5)), 0.002),
    "eg-no-orthogonality": (tuple(range(5)), 0.0),
    "eg-daily": ((0, 2, 4), 0.002),
}
TRIAL_IDS = (*ARMS[:-1], *LEARNED)
SELECTED = "eg-full"
ALLOC_STEPS, LEARNING_RATE = 64, 400.0


def _pad(values: torch.Tensor, rows: int) -> torch.Tensor:
    return torch.cat((values.new_zeros((rows, *values.shape[1:])), values))


def _weighted_residual(signal, beta, precision):
    """Inverse-volatility sizing subject to dollar and SPY-beta neutrality."""
    mass = precision.sum(-1, keepdim=True).clamp_min(1e-15)
    centered_beta = beta - (precision * beta).sum(-1, keepdim=True) / mass
    centered_signal = signal - (precision * signal).sum(-1, keepdim=True) / mass
    denom = (precision * centered_beta.square()).sum(-1, keepdim=True)
    slope = (precision * centered_beta * centered_signal).sum(-1, keepdim=True) / denom.clamp_min(1e-12)
    return torch.where(denom > 1e-12, precision * (centered_signal - slope * centered_beta), 0.0)


def _scale(weights: torch.Tensor, gross: torch.Tensor) -> torch.Tensor:
    # A vanishing signal must not be amplified into a full-risk book.
    return weights * (gross[:, None] / weights.abs().sum(-1, keepdim=True).clamp_min(1.0))


class IntradayControls(NamedTuple):
    pressure: torch.Tensor
    protection: torch.Tensor


def intraday_controls(intraday: torch.Tensor, *, fused: bool, exclude: str | None = None) -> IntradayControls:
    observed = tuple(name for name in INTRADAY if name != exclude)
    realized = realized_regime(intraday[:, [INTRADAY.index(name) for name in observed]], fused=fused)
    variance = realized.semivariance_up + realized.semivariance_down
    signed = realized.signed_jump / variance.clamp_min(1e-15)
    pressure = signed.unfold(0, 10, 1).mean(-1)
    pressure = _pad(torch.nan_to_num(pressure, nan=0.0), 9)
    jump = (-signed).clamp_min(0) * (1 - realized.bipower / variance.clamp_min(1e-15)).clamp(0, 1)
    downside = torch.nanmean(jump, dim=1)
    relative_vov = torch.nanmean(realized.vol_of_vol / variance.clamp_min(1e-15).sqrt(), dim=1)
    n = len(observed)
    mean_corr = (realized.correlation.sum((1, 2)) - n) / (n * (n - 1))
    concentration = ((realized.absorption - 3 / n) / (1 - 3 / n)).clamp(0, 1)
    protection = 1 / (1 + 2 * downside + relative_vov + mean_corr.clamp_min(0) + concentration)
    protection = torch.nan_to_num(protection, nan=0.0)
    direct = torch.stack(
        [pressure[:, observed.index(name)] if name in observed else torch.zeros_like(protection) for name in ETFS],
        dim=-1,
    )
    return IntradayControls(direct, protection)


def signal_arms(close: torch.Tensor, controls: IntradayControls, *, exclude: str | None = None) -> torch.Tensor:
    """All observations through row t may set aims for the open of row t+1."""
    close = close.contiguous()
    if close.shape[0] <= LOOKBACK:
        raise ValueError("need more than 63 completed sessions")
    daily = (close[1:] / close[:-1]).log().unfold(0, LOOKBACK, 1)
    valid = daily.isfinite().all(-1)
    vol = daily.std(dim=-1, correction=1)
    sigma = torch.where(valid, vol.clamp_min(0.0025), 1.0)
    active = valid & torch.tensor([s != exclude for s in ETFS], device=close.device)
    precision = torch.where(active, 0.01 / sigma, 0.0)
    market = daily[:, ETFS.index("SPY")]
    centered_market = market - market.mean(-1, keepdim=True)
    denom = centered_market.square().sum(-1, keepdim=True).clamp_min(1e-12)
    beta = ((daily * centered_market[:, None, :]).sum(-1) / denom).masked_fill(~valid, 0.0)
    trend = daily[..., -21:].sum(-1) / (21**0.5 * sigma)
    trend = trend.masked_fill(~valid, 0.0)
    sectors = torch.tensor([s in SECTORS for s in ETFS], device=close.device)
    sector = _weighted_residual(trend.tanh(), beta, precision * sectors)

    # Use the last 21 realized SHY log returns as the trend hurdle. Cash itself earns zero.
    hurdle = daily[:, ETFS.index("SHY"), -21:].sum(-1, keepdim=True) / (21**0.5 * sigma)
    cross = trend - hurdle
    cap = torch.full_like(controls.protection[LOOKBACK:], GROSS_CAP)
    protected_cap = cap * controls.protection[LOOKBACK:]
    return _pad(
        torch.stack(
            (
                _scale(sector, cap),
                _scale(sector, protected_cap),
                _scale(precision * cross.tanh(), cap),
                _scale(precision * (cross + controls.pressure[LOOKBACK:]).tanh(), protected_cap),
                torch.zeros_like(sector),
            ),
            dim=1,
        ),
        LOOKBACK,
    )


class WeeklyTape(NamedTuple):
    # All price and borrow multipliers are in units of that block's execution open.
    closes: torch.Tensor
    next_open: torch.Tensor
    borrow_to_close: torch.Tensor
    borrow_to_next_open: torch.Tensor
    valid: torch.Tensor
    quoted: torch.Tensor


def weekly_tape(dates: np.ndarray, bars: np.ndarray, device: torch.device | str) -> WeeklyTape:
    tape = OpeningReplay(dates, bars)
    count = len(dates) - 1
    rows = np.arange(1, count + 1)
    starts = rows[::REVIEW]
    members = starts[:, None] + np.arange(REVIEW)
    valid = members <= count
    safe = members.clip(max=count)
    overnight, intraday = tape.overnight[safe], tape.intraday[safe]
    factors = np.where(valid[..., None], overnight * intraday, 1.0)
    factors[:, 0] = intraday[:, 0]
    closes = np.cumprod(factors, axis=1)
    is_quote = tape.quoted[safe] | ~valid[..., None]
    day_fraction = tape.days[safe - 1] * (BORROW / 365)
    borrow_inside = np.where(valid[:, 1:, None], closes[:, :-1] * day_fraction[:, 1:, None], 0.0)
    borrow_close = np.concatenate((np.zeros_like(closes[:, :1]), np.cumsum(borrow_inside, axis=1)), axis=1)
    next_open, borrow_open = closes[:, -1].copy(), borrow_close[:, -1].copy()
    next_open[:-1] *= tape.overnight[starts[1:]]
    borrow_open[:-1] += closes[:-1, -1] * (tape.days[starts[1:] - 1, None] * BORROW / 365)
    return WeeklyTape(
        *(
            torch.from_numpy(np.ascontiguousarray(x)).to(device)
            for x in (closes, next_open, borrow_close, borrow_open, valid, is_quote)
        )
    )


class NetReplay(NamedTuple):
    daily_returns: torch.Tensor
    turnover: torch.Tensor
    fee_residual: torch.Tensor
    valid: torch.Tensor


def net_replay(tape: WeeklyTape, weights: torch.Tensor, admit: torch.Tensor, *, fee: float = FEE) -> NetReplay:
    """Differentiable weekly review with the canonical next-open cash/borrow recurrence.

    Each review targets fractions of *pre-cost* NAV. Review k's fee therefore
    depends on review k-1's fee through its drifted pre-trade weights. Parallel
    substitution solves that triangular recurrence, with an explicit residual
    check. A gap in a training mask liquidates the simulated training segment:
    the next admitted block starts flat, not with P&L from excluded labels.
    """
    weights = torch.where(admit[..., None], weights, 0.0)
    short = weights.clamp_max(0)
    close_free = 1 + torch.einsum("bka,kja->bkj", weights, tape.closes - 1)
    close_free = close_free + torch.einsum("bka,kja->bkj", short, tape.borrow_to_close)
    open_free = 1 + (weights * (tape.next_open - 1) + short * tape.borrow_to_next_open).sum(-1)
    carry = weights[:, :-1] * tape.next_open[:-1]
    continue_trade = admit[:, :-1] & admit[:, 1:]
    first = weights[:, :1].abs().sum(-1)

    def traded(last_fee):
        ratio = torch.where(continue_trade, open_free[:, :-1] - last_fee[:, :-1], 1.0)
        held = torch.where(continue_trade[..., None], carry / ratio[..., None], 0.0)
        return torch.cat((first, (weights[:, 1:] - held).abs().sum(-1)), dim=1)

    fee_paid = torch.zeros_like(admit, dtype=weights.dtype)
    for _ in range(8):
        fee_paid = fee * traded(fee_paid)
    turnover = traded(fee_paid)
    residual = (fee_paid - fee * turnover).abs()
    open_net, close_net = open_free - fee_paid, close_free - fee_paid[..., None]
    first_close = torch.cat(
        (
            close_net[:, :1, 0],
            close_net[:, 1:, 0] * torch.where(continue_trade, open_net[:, :-1] / close_net[:, :-1, -1], 1.0),
        ),
        dim=1,
    )
    ratios = torch.cat((first_close[..., None], close_net[:, :, 1:] / close_net[:, :, :-1]), dim=-1)
    valid = (close_net > 0).all(-1) & ((weights == 0) | tape.quoted.all(1)).all(-1)
    # At the next review a held ETF must also have an opening quote to exit.
    continuing_ok = (open_net[:, :-1] > 0) & ((carry == 0) | tape.quoted[1:, 0]).all(-1)
    valid = valid & torch.cat((~continue_trade | continuing_ok, torch.ones_like(valid[:, :1])), dim=1)
    return NetReplay(ratios - 1, turnover, residual, valid)


def loss_per_fit(replay: NetReplay, weights, admit, labels, orthogonality) -> torch.Tensor:
    net = replay.daily_returns
    date_mask = admit[..., None]
    count = (admit.sum(1) * REVIEW).clamp_min(1)
    log = torch.log1p(net)
    hurdle = torch.log1p(labels[..., 0])
    growth = torch.where(date_mask, log - hurdle, 0.0).sum((1, 2)) / count
    excess_turnover = (replay.turnover - DEAD_BAND).clamp_min(0).sum(1) / count

    # Soft CPPI cost-reserved exposure penalty, not a drawdown guarantee.
    log_wealth = torch.where(date_mask, log, 0.0).flatten(1).cumsum(1)
    prefix = torch.cat((torch.zeros_like(log_wealth[:, :1]), log_wealth[:, :-1]), dim=1)
    prior, peak = prefix[:, ::REVIEW], prefix.cummax(dim=1).values[:, ::REVIEW]
    cushion = (1 - 0.90 * (peak - prior).exp() - 0.002).clamp_min(0)
    allowed = (cushion / 0.15).clamp_max(GROSS_CAP)
    drawdown = (weights.abs().sum(-1) - allowed).clamp_min(0).square()
    cppi = torch.where(admit, drawdown, 0.0).sum(1) * REVIEW / count

    def center(values):
        average = torch.where(date_mask[..., None], values, 0.0).sum((1, 2)) / count[:, None]
        return torch.where(date_mask[..., None], values - average[:, None, None], 0.0)

    y, x = center(net[..., None]), center(labels[None, ..., 1:])
    denom = (y.square().sum((1, 2)) * x.square().sum((1, 2))).clamp_min(1e-20)
    rho2 = (y * x).sum((1, 2)).square() / denom
    return -growth + FEE * excess_turnover + 0.002 * cppi + orthogonality * rho2.sum(-1)


def training_worlds(n: int) -> tuple[np.ndarray, np.ndarray]:
    """Full walk-forward and the canonical CPCV memberships in their registered order."""
    folds = generate_cpcv_splits(n, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    fits = np.zeros((len(folds) + 1, n), dtype=bool)
    fits[0] = True
    for i, fold in enumerate(folds, 1):
        fits[i, fold.train_indices] = True
    starts = np.arange(0, n, REFIT)
    return fits, starts


def training_blocks(fits: np.ndarray, starts: np.ndarray) -> np.ndarray:
    """Only whole review blocks whose labels completed before each refit are admitted."""
    n = fits.shape[1]
    members = np.arange(1, n, REVIEW)[:, None] + np.arange(REVIEW)
    all_train = (fits[:, members.clip(max=n - 1)] & (members < n)).all(-1)
    finished = members[:, -1] < starts[:, None] - EMBARGO
    admit = all_train[:, None, :] & finished
    return admit & (admit.sum(-1, keepdims=True) * REVIEW >= MIN_FIT)


def fit_mixtures(
    tape: WeeklyTape,
    arms: torch.Tensor,
    labels: torch.Tensor,
    fits: np.ndarray,
    starts: np.ndarray,
    mode: str = SELECTED,
    *,
    steps: int = ALLOC_STEPS,
) -> torch.Tensor:
    """Fit all refits/folds in parallel. No feature normalization uses a fit or test future."""
    choices, ortho = LEARNED[mode]
    blocks = training_blocks(fits, starts)
    active = torch.from_numpy(blocks.reshape(-1, blocks.shape[-1])).to(arms.device)
    scheduled = arms[:-1:REVIEW, choices, :].contiguous()
    mix = arms.new_full((active.shape[0], len(choices)), 1.0 / len(choices))
    labels = torch.cat((labels[1:], labels.new_zeros(((-len(labels) + 1) % REVIEW, 3)))).reshape(-1, REVIEW, 3)
    valid = True
    for _ in range(steps):
        mix.requires_grad_()
        weights = torch.einsum("bm,kma->bka", mix, scheduled)
        path = net_replay(tape, weights, active)
        loss = loss_per_fit(path, weights, active, labels, ortho)
        (grad,) = torch.autograd.grad(loss.sum(), mix)
        # Mirror descent on the simplex. Mix a fixed exploration floor into each update.
        mix = (mix.log() - LEARNING_RATE * grad).softmax(-1).detach() * 0.999 + 0.001 / len(choices)
        valid = valid & path.valid.all() & (path.fee_residual.amax() < 1e-13)
    if not (valid and mix.isfinite().all()):
        raise ValueError("invalid NAV, missing execution quote, or unconverged fee recurrence in training")
    expanded = arms.new_zeros((*blocks.shape[:2], len(ARMS)))
    expanded[..., list(choices)] = mix.reshape(*blocks.shape[:2], len(choices))
    return expanded


def targets(arms: torch.Tensor, mix: torch.Tensor) -> torch.Tensor:
    """Apply frozen vintages; a change to future observations cannot rewrite an old fit."""
    vintage = torch.arange(len(arms), device=arms.device) // REFIT
    return (arms * mix[vintage, :, None]).sum(dim=1)


def review_mask(n: int) -> np.ndarray:
    return np.arange(n) % REVIEW == 0


def _benchmark(returns: torch.Tensor) -> dict:
    ref = realized_components(returns, fused=False)
    fused = realized_components(returns, fused=True)
    torch.testing.assert_close(fused, ref, rtol=1e-12, atol=1e-14)
    samples = {"torch_ms": [], "triton_ms": []}
    for i in range(10):
        order = [False, True] if i % 2 == 0 else [True, False]
        for use_triton in order:
            start, end = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
            start.record()
            for _ in range(20):
                result = realized_components(returns, fused=use_triton)
            end.record()
            end.synchronize()
            samples["triton_ms" if use_triton else "torch_ms"].append(start.elapsed_time(end) / 20)
            torch.testing.assert_close(result, ref, rtol=1e-12, atol=1e-14)
    return {**samples, "max_error": (fused - ref).abs().max().item(), "shape": list(returns.shape)}


def _readout(path, turnover, labels):
    return {
        **performance(path, 252),
        "mean_log_growth_over_shy": float((np.log1p(path) - np.log1p(labels[:, 0])).mean()),
        "rho_B0": pearson_corr(path, labels[:, 1]),
        "rho_MacroV3": pearson_corr(path, labels[:, 2]),
        "one_way_turnover_annual": float(turnover.mean() * 252 / 2),
    }


def _score_paths(tape, cpu, paths, labels, fit_sets):
    weights = paths[:, :-1:REVIEW]
    admitted = torch.ones(weights.shape[:2], device=weights.device, dtype=torch.bool)
    reference = cpu.run(
        paths[0].cpu().numpy(), (5, 10), annual_borrow=BORROW, long_only=None, rebalance_mask=review_mask(len(labels))
    )
    summary, errors = {}, []
    folds = generate_cpcv_splits(len(labels), purge_sessions=PURGE, embargo_sessions=EMBARGO) if fit_sets else []
    for i, bp in enumerate((5, 10)):
        net = net_replay(tape, weights, admitted, fee=bp / 10_000)
        if not net.valid.all() or net.fee_residual.amax().item() >= 1e-13:
            raise ValueError("invalid weekly replay")
        returns = np.pad(net.daily_returns[:, tape.valid].cpu().numpy(), ((0, 0), (1, 0)))
        turnover = np.zeros(len(labels))
        turnover[1::REVIEW] = net.turnover[0].cpu().numpy()
        errors.append(
            max(np.abs(returns[0] - reference.returns[i]).max(), np.abs(turnover - reference.turnover[i]).max())
        )
        summary[str(bp)] = {
            **_readout(returns[0], turnover, labels),
            "train_sharpe": [
                annualized_sharpe(row[fold.train_indices]) for row, fold in zip(returns[1:], folds, strict=True)
            ],
            "test_sharpe": [
                annualized_sharpe(row[fold.test_indices]) for row, fold in zip(returns[1:], folds, strict=True)
            ],
        }
    if max(errors) >= 1e-12:
        raise ValueError(f"weekly replay disagrees with OpeningReplay: {max(errors):.3g}")
    return summary, float(max(errors))


def _causal_audit(data, arms, mixes, device):
    n = len(data.dates)
    pivots = [1 + (n * p // 4 - 1) // REVIEW * REVIEW for p in (1, 2, 3)]
    fit_sets, starts = training_worlds(n)
    full_fit = fit_sets[:1]
    reference = {key: arms[:, ARMS.index(key)] if key in ARMS else targets(arms, mixes[key][0]) for key in TRIAL_IDS}
    evidence = []
    for pivot in pivots:
        for kind in ("future", "same_close"):
            bars, intra = data.bars.copy(), data.intraday.copy()
            if kind == "future":
                tail = bars[pivot + 1 :]
                tail[..., (0, 3)] = tail[..., (3, 0)] * 1.17
                intra[pivot + 1 :] *= -1.25
                prefix = pivot + 1
            else:
                bars[pivot, :, 3] *= np.linspace(0.92, 1.18, len(ETFS))
                for series in intra[pivot]:
                    observed = np.flatnonzero(np.isfinite(series))
                    if len(observed):
                        series[observed[-1]] -= 0.07
                prefix = pivot
            changed_arms = signal_arms(
                torch.from_numpy(bars[..., 3]).to(device),
                intraday_controls(torch.from_numpy(intra).to(device), fused=device.type == "cuda"),
            )
            changed_tape = weekly_tape(data.dates, bars, device)
            changed_shy = bars[:, ETFS.index("SHY"), 3]
            changed_labels = torch.from_numpy(
                np.column_stack((np.r_[0.0, changed_shy[1:] / changed_shy[:-1] - 1], data.baseline))
            ).to(device)
            changed_mixes = {
                mode: fit_mixtures(changed_tape, changed_arms, changed_labels, full_fit, starts, mode)[0]
                for mode in LEARNED
            }
            original_replay = OpeningReplay(data.dates[: pivot + 1], data.bars[: pivot + 1])
            altered_replay = OpeningReplay(data.dates[: pivot + 1], bars[: pivot + 1])
            kwargs = dict(
                annual_borrow=BORROW, long_only=None, rebalance_mask=review_mask(pivot + 1), record_order_units=True
            )
            max_delta = 0.0
            changed_marks = False
            for key, before in reference.items():
                after = changed_arms[:, ARMS.index(key)] if key in ARMS else targets(changed_arms, changed_mixes[key])
                if before[:prefix].cpu().numpy().tobytes() != after[:prefix].cpu().numpy().tobytes():
                    raise ValueError(f"{kind} shock changed {key} target prefix at row {pivot}")
                original = original_replay.run(before[: pivot + 1].cpu().numpy(), (5, 10), **kwargs)
                shocked = altered_replay.run(after[: pivot + 1].cpu().numpy(), (5, 10), **kwargs)
                max_delta = max(max_delta, float(np.abs(original.order_units - shocked.order_units).max()))
                if (
                    original.order_units.tobytes() != shocked.order_units.tobytes()
                    or not original.order_units[:, -1].any()
                ):
                    raise ValueError(f"{kind} shock changed {key} orders or audit lacks nonzero trades")
                changed_marks |= not np.array_equal(original.returns, shocked.returns)
            if kind == "same_close" and not changed_marks:
                raise ValueError("same-close shock did not change any realized returns")
            evidence.append({"date": str(data.dates[pivot]), "shock": kind, "max_order_delta": max_delta})
    return evidence


def development_sweep(data: DevTensor, device: torch.device) -> dict:
    """Run the prespecified development grid, including 30 refitted leave-outs."""
    fused = device.type == "cuda"
    begin = time.monotonic()
    close = torch.from_numpy(data.bars[..., 3].copy()).to(device)
    intra = torch.from_numpy(data.intraday).to(device)
    benchmark = _benchmark(intra) if fused else None
    arms = signal_arms(close, intraday_controls(intra, fused=fused))
    tape, cpu = weekly_tape(data.dates, data.bars, device), OpeningReplay(data.dates, data.bars)
    shy = data.bars[:, ETFS.index("SHY"), 3]
    labels = np.column_stack((np.r_[0.0, shy[1:] / shy[:-1] - 1], data.baseline))
    label_tensor = torch.from_numpy(labels).to(device)
    fit_sets, starts = training_worlds(len(data.dates))
    checkpoints = {mode: fit_mixtures(tape, arms, label_tensor, fit_sets, starts, mode) for mode in LEARNED}
    fit_seconds = time.monotonic() - begin
    results, leave_one, leave_one_checkpoints, errors = {}, {}, {}, []
    for key in TRIAL_IDS:
        paths = (
            arms[:, ARMS.index(key)][None].expand(len(fit_sets), -1, -1)
            if key in ARMS
            else torch.stack([targets(arms, mix) for mix in checkpoints[key]])
        )
        results[key], error = _score_paths(tape, cpu, paths, labels, True)
        errors.append(error)
    probes = _causal_audit(data, arms, checkpoints, device)
    for symbol in ETFS:
        excluded = signal_arms(close, intraday_controls(intra, fused=fused, exclude=symbol), exclude=symbol)
        mix = fit_mixtures(tape, excluded, label_tensor, fit_sets[:1], starts)[0]
        path = targets(excluded, mix)
        if path[:, ETFS.index(symbol)].count_nonzero():
            raise ValueError(f"{symbol} is still held in its leave-one-out path")
        leave_one[symbol], error = _score_paths(tape, cpu, path[None], labels, False)
        leave_one_checkpoints[symbol] = mix.cpu().tolist()
        errors.append(error)
    return {
        "device": torch.cuda.get_device_name(device) if fused else "local-cpu",
        "cuda": torch.version.cuda if fused else None,
        "torch": str(torch.__version__),
        "triton": __import__("triton").__version__ if fused else None,
        "max_date": str(data.dates[-1]),
        "sessions": len(data.dates),
        "fit_seconds_including_features": fit_seconds,
        "sweep_seconds": time.monotonic() - begin,
        "benchmark": benchmark,
        "max_replay_error": max(errors),
        "causality": probes,
        "trials": results,
        "leave_one_etf_out": leave_one,
        "checkpoints": {name: values.cpu().tolist() for name, values in checkpoints.items()},
        "leave_one_etf_out_checkpoints": leave_one_checkpoints,
    }


def develop(data: DevTensor) -> dict:
    """The Colab route never substitutes a CPU score for GPU evidence."""
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-27 Colab scoring requires a CUDA device")
    return development_sweep(data, torch.device("cuda"))
