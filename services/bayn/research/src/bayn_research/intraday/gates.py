"""Causal RTH replay and full-family Wave 7 diagnostics, in float64 on CPU or CUDA."""

from __future__ import annotations

import itertools
import math
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, replace

import torch

from .dataset import Panel

COST_BPS = (1, 2, 3, 5)
SESSIONS = 252
DRAWS = 10_000
BLOCK = 5
MAX_ACTIVE = 10
MAX_CHANNELS = 30


@dataclass(frozen=True)
class Evaluation:
    sha256: str
    dates: tuple[str, ...]
    net_returns: dict[int, torch.Tensor]
    metrics: dict[int, dict[str, float | None]]
    daily_turnover: torch.Tensor
    total_round_trips: int
    max_active_symbols: int
    nonzero_close_targets: int

    @property
    def rt_per_year(self) -> float:
        return self.total_round_trips * SESSIONS / len(self.dates)

    def summary(self) -> dict:
        return {
            "sha256": self.sha256,
            "start": self.dates[0],
            "end": self.dates[-1],
            "sessions": len(self.dates),
            "metrics": self.metrics,
            "total_round_trips": self.total_round_trips,
            "rt_per_year": self.rt_per_year,
            "mean_daily_turnover": self.daily_turnover.mean().item(),
            "max_active_symbols": self.max_active_symbols,
            "max_ws_channels": 3 * self.max_active_symbols,
            "nonzero_close_targets": self.nonzero_close_targets,
            "flat_overnight": self.nonzero_close_targets == 0,
        }


def _metrics(net: torch.Tensor) -> dict[int, dict[str, float | None]]:
    if not torch.isfinite(net).all() or (net <= -1).any():
        raise ValueError("invalid or insolvent session return")
    # Include starting NAV in the peak so a loss in the first session counts.
    nav = torch.cat((net.new_ones(len(net), 1), (1 + net).cumprod(1)), dim=1)
    if not nav.isfinite().all():
        raise ValueError("nonfinite portfolio NAV")
    drawdown = (1 - nav / nav.cummax(1).values).amax(1)
    cagr = nav[:, -1].pow(SESSIONS / net.size(1)) - 1
    mean = net.mean(1) * math.sqrt(SESSIONS)
    downside = net.clamp_max(0).square().mean(1).sqrt()
    std = net.std(dim=1, correction=1) if net.size(1) > 1 else torch.zeros_like(mean)
    std.masked_fill_(net.amax(1) == net.amin(1), 0)
    values = {
        "net": nav[:, -1] - 1,
        "sharpe": mean / std,
        "sortino": mean / downside,
        "maxdd": drawdown,
        "calmar": cagr / drawdown,
        "win_rate": (net > 0).double().mean(1),
    }
    rows = torch.stack(list(values.values()), dim=1).tolist()
    return {
        bp: {key: x if math.isfinite(x) else None for key, x in zip(values, row, strict=True)}
        for bp, row in zip(COST_BPS, rows, strict=True)
    }


@torch.no_grad()
def evaluate(panel: Panel, weights: torch.Tensor) -> Evaluation:
    """Fill close-b targets at open b+1. Liquidate at the last scheduled close, never tomorrow's open.

    Compound within-session portfolio returns. The RT grid charges half the quoted rate per
    unit of absolute target change, in start-of-session NAV units, including final liquidation.
    """
    w = torch.as_tensor(weights, device=panel.open.device, dtype=torch.float64)
    if w.shape != panel.open.shape or not w.isfinite().all():
        raise ValueError("expected finite weights (T, N, B)")
    bar = torch.arange(w.size(-1), device=w.device)
    last = panel.max_bars[:, None, None] - 1
    nonzero_close_targets = int(((w != 0) & (bar >= last)).sum())
    if nonzero_close_targets:
        raise ValueError("not flat overnight: weights must be zero from max_bars - 1 onward")
    active = int((w != 0).sum(1).amax())
    if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
        raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")

    # The last column is always flat. Shift marks within each session, never across dates.
    held = w[..., :-1]
    entry = panel.open[..., 1:].double()
    next_open = torch.nn.functional.pad(entry[..., 1:], (0, 1), value=torch.nan)
    exit_px = torch.where(bar[1:] == last, panel.close[..., 1:], next_open)
    if ((held != 0) & (~entry.isfinite() | ~exit_px.isfinite())).any():
        raise ValueError("missing execution mark for nonzero exposure")
    pnl = torch.where(held != 0, held * (exit_px / entry - 1), 0.0).sum(1)
    if (pnl <= -1).any():
        raise ValueError("insolvent intraday portfolio")
    gross = (1 + pnl).prod(1) - 1
    previous = torch.nn.functional.pad(held, (1, 0))
    turnover = (w - previous).abs().sum((1, 2))
    # A resize is turnover, not another completed trade. A reversal opens a new trade.
    trips = int(((w != 0) & (w.sign() != previous.sign())).sum())
    costs = w.new_tensor(COST_BPS)[:, None] * turnover / 20_000
    net = gross - costs
    return Evaluation(
        panel.sha256,
        panel.dates,
        dict(zip(COST_BPS, net, strict=True)),
        _metrics(net),
        turnover,
        trips,
        active,
        nonzero_close_targets,
    )


@torch.no_grad()
def verify_signal_causality(
    signal_fn: Callable[[Panel], torch.Tensor],
    panel: Panel,
    *,
    cuts: Iterable[tuple[int, int]] | None = None,
) -> None:
    """Perturb only the chronological future. By default probe every decision on the supplied panel."""

    def signal(data: Panel) -> torch.Tensor:
        result = signal_fn(data)
        if result.shape != panel.open.shape or not result.isfinite().all():
            raise ValueError("expected finite signal (T, N, B)")
        return result.double()

    original = signal(panel).clone()
    lengths = panel.max_bars.tolist()
    if cuts is None:
        cuts = ((d, b) for d, length in enumerate(lengths) for b in range(length - 1))
    days = torch.arange(len(lengths), device=original.device)
    bars = torch.arange(panel.open.size(-1), device=original.device)
    # Vary across bars and symbols so ratios and cross-sectional ranks can change too.
    scale = torch.rand(panel.open.shape, generator=torch.Generator().manual_seed(7), device="cpu").to(panel.open) + 0.5
    prices = panel.ohlcvw * scale[..., None] * panel.open.new_tensor([1.2, 1.6, 0.5, 0.8, 1.1])
    for d, b in cuts:
        if not (0 <= d < len(lengths) and 0 <= b < lengths[d]):
            raise ValueError("causality cut outside the session")
        later = days > d
        future = later[:, None, None] | ((days == d)[:, None, None] & (bars > b))
        changed = replace(
            panel,
            open_px=torch.where(later[:, None], panel.open_px * scale[..., 0] * 1.2, panel.open_px),
            ohlcvw=torch.where(future[..., None], prices, panel.ohlcvw),
            volume=torch.where(future, scale * panel.volume + 1, panel.volume),
        )
        if ((signal(changed)[d, :, b] - original[d, :, b]).abs() > 1e-12).any():
            raise AssertionError(f"lookahead at {panel.dates[d]} bar {b}")


def _returns(values: torch.Tensor, *, family: bool) -> torch.Tensor:
    if values.ndim != (2 if family else 1) or values.size(-1) < 2 or (family and len(values) < 2):
        raise ValueError("expected at least two sessions and, for family tests, at least two arms")
    if not values.isfinite().all():
        raise ValueError("nonfinite returns")
    return values.double()


def _sharpe(total: torch.Tensor, squares: torch.Tensor, n: torch.Tensor | int) -> torch.Tensor:
    # Sufficient statistics avoid materializing a (draws, arms, sessions) tensor.
    centered = squares - total.square() / n
    std = (centered.clamp_min(0) / (n - 1)).sqrt()
    # A constant sample is not positive Sharpe evidence.
    return torch.where(centered > squares * 1e-14, total / n / std * math.sqrt(SESSIONS), 0.0)


def cscv_pbo(family: torch.Tensor, *, groups: int = 10, purge: int = 5, embargo: int = 5) -> float:
    """All symmetric half splits of contiguous blocks. Remove train days before/after each test interval."""
    r = _returns(family, family=True)
    t = r.size(1)
    if not 2 <= groups <= t or groups % 2 or min(purge, embargo) < 0:
        raise ValueError("CSCV needs an even number of groups and nonnegative gaps")
    halves = list(itertools.combinations(range(groups), groups // 2))
    test_groups = torch.zeros((len(halves), groups), dtype=torch.bool, device=r.device)
    test_groups.scatter_(1, torch.tensor(halves, device=r.device), True)
    day = torch.arange(t, device=r.device)
    sizes = t // groups + (torch.arange(groups, device=r.device) < t % groups).long()
    test = test_groups[:, torch.repeat_interleave(sizes, output_size=t)]
    # Train day i is eligible iff [i - embargo, i + purge] contains no test days.
    prefix = torch.nn.functional.pad(test.cumsum(1), (1, 0))
    train = prefix[:, (day + purge + 1).clamp_max(t)] == prefix[:, (day - embargo).clamp_min(0)]
    masks = torch.stack((train, test)).double()
    counts = masks.sum(2, keepdim=True)
    if (counts < 2).any():
        raise ValueError("CSCV split has fewer than two observations after purging")
    ins, out = _sharpe(masks @ r.T, masks @ r.square().T, counts)
    winner = ins.argmax(1, keepdim=True)
    score = out.gather(1, winner)
    # Count a tied median as a failure, not a successful out-of-sample selection.
    return ((out > score).sum(1) >= (out < score).sum(1)).double().mean().item()


def _draws(draws: int, block: int, seed: int, t: int) -> torch.Generator:
    if draws < 1 or not 1 <= block <= t:
        raise ValueError("require positive draws and block in [1, sessions]")
    # Share the exact same random stream across CPU and CUDA. Only integer indices cross devices.
    return torch.Generator(device="cpu").manual_seed(seed)


def circular_bootstrap(returns: torch.Tensor, *, draws: int = DRAWS, block: int = BLOCK, seed: int = 0) -> dict:
    """Circular moving-block bootstrap of the selected arm, truncated to exactly T observations."""
    r = _returns(returns, family=False)
    t = len(r)
    rng = _draws(draws, block, seed, t)
    full, tail = divmod(t, block)
    starts = torch.randint(t, (draws, full + bool(tail)), generator=rng, device="cpu").to(r.device)

    def totals(x: torch.Tensor) -> torch.Tensor:
        windows = torch.cat((x, x[: block - 1])).unfold(0, block, 1)
        sums = windows.sum(1)[starts[:, :full]].sum(1)
        if tail:
            sums += windows[:, :tail].sum(1)[starts[:, -1]]
        return sums

    sharpe = _sharpe(totals(r), totals(r.square()), t)
    ci = torch.quantile(sharpe, r.new_tensor([0.05, 0.50, 0.95]))
    return {"boot_p": (sharpe > 0).double().mean().item(), "sharpe_ci": ci.tolist()}


def family_max_pvalues(family: torch.Tensor, *, draws: int = DRAWS, block: int = BLOCK, seed: int = 0) -> torch.Tensor:
    """Compare each observed Sharpe to the joint null maximum using one shared set of block signs."""
    r = _returns(family, family=True)
    t = r.size(1)
    rng = _draws(draws, block, seed, t)
    sums = torch.nn.functional.pad(r, (0, -t % block)).reshape(len(r), -1, block).sum(2)
    signs = torch.randint(2, (draws, sums.size(1)), generator=rng, device="cpu").to(r)
    signs.mul_(2).sub_(1)
    squares = r.square().sum(1)
    observed = _sharpe(r.sum(1), squares, t)
    null = _sharpe(signs @ sums.T, squares, t).amax(1, keepdim=True)
    exceed = (null >= observed) | torch.isclose(null, observed, rtol=1e-12, atol=1e-12)
    # Transfer one count per arm and divide on CPU so the same counts serialize identically on CUDA and CPU.
    return (1 + exceed.sum(dim=0)).cpu().double() / (draws + 1)


def dev_statistics(
    family: Sequence[Evaluation], selected: int, *, groups: int = 10, purge: int = 5, embargo: int = 5, seed: int = 0
) -> dict:
    """Use all Dev candidates, including rejected arms. Do not refit or reselect on OOS."""
    if (
        type(selected) is not int
        or not 0 <= selected < len(family)
        or any(x.sha256 != family[0].sha256 for x in family)
    ):
        raise ValueError("expected a selected arm and a single shared Dev dataset")
    dates = family[0].dates
    if tuple(sorted(set(dates))) != dates or any(
        arm.dates != dates or any(arm.net_returns[bp].shape != (len(dates),) for bp in (2, 3)) for arm in family
    ):
        raise ValueError("expected aligned returns on one increasing Dev calendar")
    stats = {}
    for bp in (2, 3):
        r = torch.stack([arm.net_returns[bp] for arm in family])
        stats[bp] = {
            **circular_bootstrap(r[selected], seed=seed),
            "perm_p": family_max_pvalues(r, seed=seed)[selected].item(),
        }
        if bp == 2:
            stats[bp]["dev_pbo"] = cscv_pbo(r, groups=groups, purge=purge, embargo=embargo)
    return stats


def wave7_gates(dev: dict[int, dict], oos: Evaluation) -> dict[str, bool]:
    """All criteria must pass. Undefined risk ratios fail closed."""
    checks = {
        "dev_pbo_2bp": 0 <= dev[2]["dev_pbo"] < 0.15,
        "rt_per_year": oos.rt_per_year >= 250,
        "max_active_symbols": oos.max_active_symbols <= MAX_ACTIVE,
    }
    for bp, perm_limit, min_sharpe in ((2, 0.05, 1.5), (3, 0.10, 1.0)):
        m = oos.metrics[bp]
        checks[f"boot_p_{bp}bp"] = 0.95 <= dev[bp]["boot_p"] <= 1
        checks[f"perm_p_{bp}bp"] = 0 <= dev[bp]["perm_p"] < perm_limit
        checks[f"oos_net_{bp}bp"] = m["net"] > 0
        checks[f"oos_sharpe_{bp}bp"] = m["sharpe"] is not None and m["sharpe"] >= min_sharpe
        checks[f"oos_maxdd_{bp}bp"] = m["maxdd"] < 0.12
    return checks
