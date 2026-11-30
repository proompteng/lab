"""Causal PyTorch kernels for ALPHA-30 filing impulses, risk sizing and opening fills."""

from __future__ import annotations

from dataclasses import dataclass

from bayn_research.kernels.gpu_ops import garman_klass_vol

VARIANCE_CAP = 0.10
GK_WINDOW = 20
SIGNALS = ("sue_surge", "sue_surge_cash", "filing_confirmed_pead")
HORIZONS = (21, 42, 63)
BORROW = 0.005
FEES = (0, 2, 5, 10, 15)


@dataclass(frozen=True)
class Trial:
    signal: str
    horizon: int
    weighting: str

    @property
    def name(self) -> str:
        return f"{self.signal}-{self.horizon}-{self.weighting}"


# Freeze the nine horizon comparisons and the three sizing controls before evaluating any result.
TRIALS = tuple(
    [Trial(signal, horizon, "inv_vol") for signal in SIGNALS for horizon in HORIZONS]
    + [Trial(signal, 42, "equal_sector") for signal in SIGNALS]
)
PRIMARY = Trial("filing_confirmed_pead", 42, "inv_vol")


def filing_impulses(bars, events, event_codes):
    """Return three signed impulses on the publication close. CAR_0 never uses the next open or close."""
    import torch

    sue, surge, margin, cash = events.unbind(-1)
    base = (sue.tanh() + surge.tanh()) / 2
    direction = sue.sign()
    agrees = (base.sign() == direction) & (direction != 0)
    backed = agrees & (margin.sign() == direction) & (cash.sign() == direction)
    close = bars[..., 3]
    car = torch.full_like(close, torch.nan)
    car[1:] = close[1:] / close[:-1] - 1
    confirmed = agrees & (direction * car.sign() > 0) & (event_codes == 2)
    return torch.stack(
        (
            base.where(base.isfinite() & (event_codes != 0), 0),
            ((2 * base + cash.tanh()) / 3).where(backed & margin.isfinite() & (event_codes != 0), 0),
            base.where(confirmed & car.isfinite(), 0),
        ),
    )


def decay_events(pulses, horizon: int):
    """Sum overlapping linear impulses over exactly H trading-session decisions, including publication close."""
    import torch
    import torch.nn.functional as F

    lane = pulses.transpose(-2, -1)
    # Unfold along time. Every sum has a fixed reduction order and reads only [t-H+1,t].
    trailing = F.pad(lane, (horizon - 1, 0)).unfold(-1, horizon, 1)
    taper = torch.arange(1, horizon + 1, device=lane.device, dtype=lane.dtype) / horizon
    return (trailing * taper).sum(-1).transpose(-2, -1).contiguous()


def _neutralize(w, members, equal_sectors=None):
    longs, shorts = w.clamp_min(0), (-w).clamp_min(0)
    gross_long, gross_short = longs @ members, shorts @ members
    matched = gross_long.minimum(gross_short)
    if equal_sectors is not None:
        positive = matched > 0
        smallest = matched.masked_fill(~positive, float("inf")).amin(-1, keepdim=True)
        matched = matched.minimum(smallest).where(positive & equal_sectors, matched)
    return longs * ((matched / gross_long.clamp_min(1e-30)) @ members.T) - shorts * (
        (matched / gross_short.clamp_min(1e-30)) @ members.T
    )


def risk_weights(decayed, sigma, members, equal_sectors):
    """Match sides inside each sector, then reduce offending diagonal-risk exposures or hold cash."""
    import torch

    valid = sigma.isfinite() & (sigma > 0)
    risk = sigma.where(valid, 0)
    inverse = 0.20 / risk.clamp_min(0.01)
    # Use a fixed per-name starting budget so scaling does not undo the decay of the whole book.
    w = (decayed * torch.where(equal_sectors, 1.0, inverse) * (4 / sigma.shape[1])).where(valid, 0)
    w = _neutralize(w, members, equal_sectors)
    # Feasible boundary with interior slack to avoid borderline machine-precision differences.
    # Clip against the remaining variance and restore neutrality. The final gate is authoritative.
    limit = 0.099 / (1 - 0.099)
    for _ in range(24):
        squared = (w * risk).square()
        cap = ((squared.sum(-1, keepdim=True) - squared).clamp_min(0) * limit).sqrt() / risk.clamp_min(1e-30)
        # Re-equalizing sector budgets here would shrink unaffected sectors too, undoing
        # the reduction in relative concentration. Hard risk constraints take priority.
        w = _neutralize(w.sign() * w.abs().minimum(cap), members)
    gross = w.abs().sum(-1, keepdim=True)
    w = w / gross.clamp_min(1)
    squared = (w * risk).square()
    safe = squared.amax(-1, keepdim=True) <= VARIANCE_CAP * squared.sum(-1, keepdim=True)
    return w.where(safe & (gross > 1e-10), 0)


def portfolio_targets(bars, events, event_codes, members, trials=TRIALS):
    import torch

    sigma = garman_klass_vol(*bars.unbind(-1), GK_WINDOW)
    pulses = filing_impulses(bars, events, event_codes)
    decays = {
        (trial.signal, trial.horizon): decay_events(pulses[SIGNALS.index(trial.signal)], trial.horizon)
        for trial in dict.fromkeys(Trial(t.signal, t.horizon, "inv_vol") for t in trials)
    }
    decayed = torch.stack([decays[trial.signal, trial.horizon] for trial in trials])
    equal = torch.tensor(
        [trial.weighting == "equal_sector" for trial in trials], dtype=torch.bool, device=bars.device
    ).view(-1, 1, 1)
    return risk_weights(decayed, sigma, members, equal), pulses, sigma, decayed, equal


def target_changes(targets):
    import torch

    prior = torch.cat((torch.zeros_like(targets[:, :1]), targets[:, :-1]), dim=1)
    # Ignore only rounding noise, including different reduction order on CPU and CUDA.
    return ((targets - prior).abs() > 1e-12).any(-1)


@dataclass(frozen=True)
class Replay:
    returns: object  # (trial, cost, session)
    turnover: object
    borrow: object
    filled: object  # (trial, session)
    deferred: object
    order_units: object | None  # (trial, cost, session, name), optional


def opening_batch(
    targets,
    mask,
    quoted,
    overnight,
    intraday,
    day_gaps,
    *,
    costs=FEES,
    opens=None,
) -> Replay:
    """Same whole-book deferral convention as OpeningReplay, batched across trials and cost tiers."""
    import torch

    trials, sessions, names = targets.shape
    device, dtype = targets.device, targets.dtype
    fees = torch.tensor(costs, device=device, dtype=dtype) / 10_000
    borrow_rates = day_gaps * (BORROW / 365)
    values = targets.new_zeros((trials, len(costs), names))
    cash = targets.new_ones((trials, len(costs)))
    nav = cash.clone()
    pending = targets.new_zeros((trials, names))
    pending_live = mask.new_zeros(trials)
    returns = targets.new_zeros((trials, len(costs), sessions))
    turnover, borrow = torch.zeros_like(returns), torch.zeros_like(returns)
    filled, deferred = torch.zeros_like(mask), torch.zeros_like(mask)
    units = None if opens is None else targets.new_zeros((trials, len(costs), sessions, names))
    valid_nav = mask.new_ones(())
    for t in range(1, sessions):
        charge = (-values.clamp_max(0)).sum(-1) * borrow_rates[t - 1]
        cash -= charge
        current = values * overnight[t]
        open_nav = cash + current.sum(-1)
        pending = torch.where(mask[:, t - 1, None], targets[:, t - 1], pending)
        pending_live = pending_live | mask[:, t - 1]
        required = (current != 0).any(1) | (pending != 0)
        blocked = (required & ~quoted[t]).any(-1)
        trade = pending_live & ~blocked
        filled[:, t], deferred[:, t] = trade, pending_live & blocked
        delta = (open_nav[..., None] * pending[:, None, :] - current).where(trade[:, None, None], 0)
        traded = delta.abs().sum(-1)
        if units is not None:
            units[:, :, t] = delta / opens[t].where(quoted[t], 1)
        cash -= delta.sum(-1) + fees * traded
        turnover[:, :, t] = traded / open_nav
        borrow[:, :, t] = charge / nav
        values = (current + delta) * intraday[t]
        new_nav = cash + values.sum(-1)
        valid_nav &= ((open_nav > 0) & (new_nav > 0) & new_nav.isfinite()).all()
        returns[:, :, t] = new_nav / nav - 1
        nav = new_nav
        pending_live &= ~trade
    if not bool(valid_nav):
        raise ValueError("ALPHA-30 replay encountered non-positive or invalid NAV")
    return Replay(returns, turnover, borrow, filled, deferred, units)
