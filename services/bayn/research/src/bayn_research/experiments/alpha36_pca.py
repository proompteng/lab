"""ALPHA-36's registered equity panel, causal residual forecast and target construction."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import NamedTuple

import numpy as np
import torch
from torch import Tensor

from bayn_research.kernels.cost_aware_mpc import GAMMA, HORIZON, IMPACT, TRADE_EPS, VOL_UNIT, Step, control

DEV_FIRST = "2016-01-04"
DEV_END = "2023-12-29"
SESSIONS = 2012
PCA_WINDOW = 252
OU_WINDOWS = (60, 126)
RTOL, ATOL = 2e-5, 2e-7
HYPOTHESIS = (
    "Causal equity residual mean reversion with an explicit multi-period cost penalty can reduce turnover and "
    "improve executable net performance and marginal log growth alongside B0 and Macro V3."
)

# The same fixed sector map and SIP SP100 roster as ALPHA-29. Sector ETF
# identifiers are labels only; ETF prices are not inputs or eligible positions.
SECTORS = {
    "XLB": "APD ECL FCX LIN NEM NUE SHW",
    "XLC": "CMCSA DIS GOOGL META NFLX T TMUS VZ",
    "XLE": "COP CVX EOG MPC OXY PSX SLB VLO XOM",
    "XLF": "AXP BAC BLK C CB CME GS ICE JPM MMC MS PGR PNC SCHW SPGI USB WFC",
    "XLI": "BA CAT CSX DE EMR ETN GD GE HON ITW LMT NOC RTX UNP UPS WM",
    "XLK": (
        "AAPL ACN ADBE ADI AMAT AMD ANET AVGO CDNS CRM CSCO IBM INTC INTU KLAC LRCX MSFT MU NOW NVDA ORCL QCOM SNPS TXN"
    ),
    "XLP": "CL COST KO MDLZ MO PEP PG PM TGT WMT",
    "XLRE": "AMT EQIX O PLD PSA SPG",
    "XLU": "AEP D DUK EXC NEE SO SRE",
    "XLV": "ABBV ABT AMGN BMY BSX CI CVS DHR GILD ISRG JNJ LLY MDT MRK PFE REGN SYK TMO UNH VRTX",
    "XLY": "AMZN BKNG CMG F GM HD LOW MAR MCD NKE ORLY SBUX TJX TSLA",
}
SYMBOLS = tuple(sorted(symbol for names in SECTORS.values() for symbol in names.split()))


@dataclass(frozen=True)
class Trial:
    factors: int
    controller: str
    cadence: int

    @property
    def label(self) -> str:
        return f"k{self.factors}-{self.controller}-r{self.cadence}"

    @property
    def cost(self) -> float:
        return 0.002 if self.controller == "l1_admm_kappa20bp" else 0.001

    @property
    def gp(self) -> bool:
        return self.controller == "gp_aim_deadband"


GRID = tuple(
    Trial(k, controller, cadence)
    for k in (3, 5)
    for controller in ("l1_admm_kappa10bp", "l1_admm_kappa20bp", "gp_aim_deadband")
    for cadence in (1, 5)
)
PRIMARY = Trial(3, "l1_admm_kappa10bp", 5)


def check_calendar(dates: np.ndarray, *, full: bool) -> None:
    if (
        dates.ndim != 1
        or dates.dtype.kind != "U"
        or not len(dates)
        or any(date.fromisoformat(day).isoformat() != day for day in dates)
        or (dates[1:] <= dates[:-1]).any()
        or dates[-1] > DEV_END
    ):
        raise ValueError("ALPHA-36 requires an ordered dev-only calendar ending no later than 2023-12-29")
    if full and (len(dates), dates[0], dates[-1]) != (SESSIONS, DEV_FIRST, DEV_END):
        raise ValueError("ALPHA-36 requires all 2,012 registered development sessions")


def check_marks(bars: np.ndarray, sessions: int, assets: int) -> None:
    if bars.shape != (sessions, assets, 2) or bars.dtype != np.float64:
        raise ValueError("expected aligned float64 open/close pairs")
    quoted = np.isfinite(bars)
    if np.isinf(bars).any() or (quoted[..., 0] != quoted[..., 1]).any() or (bars[quoted] <= 0).any():
        raise ValueError("partial or invalid open/close quote")


class Risk(NamedTuple):
    returns: Tensor
    valid: Tensor
    scale: Tensor
    factors: Tensor
    beta: Tensor
    active: Tensor


class Forecast(NamedTuple):
    persistence: Tensor
    gap: Tensor


def risk_inputs(marks: Tensor) -> Risk:
    """At t fit a PSD correlation matrix to the trailing 252 returns ending at t-1."""
    close = marks[..., 1]
    quoted = close.isfinite()
    consecutive = quoted & torch.cat((torch.zeros_like(quoted[:1]), quoted[:-1]))
    logs = close.nan_to_num(nan=1.0).log()
    returns = torch.where(consecutive, logs - torch.cat((logs[:1], logs[:-1])), 0.0)
    market = returns.sum(1) / consecutive.sum(1).clamp_min(1)
    t, assets = close.shape
    scale = torch.ones_like(close)
    factors = close.new_zeros((t, assets, min(10, assets)))
    beta = torch.zeros_like(close)
    active = torch.zeros_like(quoted)
    if t <= PCA_WINDOW + 1:
        return Risk(returns, consecutive, scale, factors, beta, active)
    r = returns.unfold(0, PCA_WINDOW, 1)[1:-1].transpose(1, 2)
    valid = consecutive.unfold(0, PCA_WINDOW, 1)[1:-1].transpose(1, 2)
    market_window = market.unfold(0, PCA_WINDOW, 1)[1:-1]
    for start in range(0, len(r), 24):
        end = min(start + 24, len(r))
        rows, obs, m = r[start:end], valid[start:end], market_window[start:end, :, None]
        n = obs.sum(dim=1)
        centered = torch.where(obs, rows - rows.sum(dim=1, keepdim=True) / n.clamp_min(1)[:, None], 0.0)
        sigma = (centered.square().sum(dim=1) / (n - 1).clamp_min(1)).sqrt().clamp(0.004, 0.20)
        eligible = n >= 126
        normalized = centered / (sigma[:, None] * (n - 1).clamp_min(1).sqrt()[:, None])
        normalized = normalized * eligible[:, None]
        correlation = normalized.mT @ normalized
        # A deterministic tie-breaker only affects numerically degenerate eigenvalues.
        tie = torch.arange(assets, device=close.device, dtype=close.dtype) * 1e-12
        vectors = torch.linalg.eigh(correlation + tie.diag())[1].flip(-1)[..., : factors.shape[-1]]
        m = torch.where(obs, m - (m * obs).sum(1, keepdim=True) / n.clamp_min(1)[:, None], 0.0)
        market_beta = (centered * m).sum(1) / m.square().sum(1).clamp_min(1e-12)
        sl = slice(PCA_WINDOW + 1 + start, PCA_WINDOW + 1 + end)
        scale[sl], factors[sl], beta[sl] = sigma / VOL_UNIT, vectors, market_beta
        active[sl] = eligible & quoted[sl]
    return Risk(returns, consecutive, scale, factors, beta, active)


def risk_basis(risk: Risk, k: int) -> Tensor:
    """Orthonormal constraint rows in volatility units, including missing-name exclusion."""
    scaled = torch.cat((torch.ones_like(risk.beta)[..., None], risk.beta[..., None]), dim=-1) / risk.scale[..., None]
    rows = torch.cat((scaled, risk.factors[..., :k]), dim=-1) * risk.active[..., None]
    columns = []
    for col in rows.unbind(-1):
        for old in columns:
            col = col - (col * old).sum(-1, keepdim=True) * old
        norm = torch.linalg.vector_norm(col, dim=-1, keepdim=True)
        columns.append(torch.where(norm > 1e-9, col / norm.clamp_min(1e-9), 0.0))
    return torch.stack(columns, dim=-1)


def _lagged_sum(x: Tensor, window: int) -> Tensor:
    prefix = torch.cat((torch.zeros_like(x[:1]), x.cumsum(0)), dim=0)
    indices = torch.arange(len(x), device=x.device)
    return prefix[:-1] - prefix[(indices - window).clamp_min(0)]


def ou_forecast(risk: Risk, k: int, train: Tensor) -> Forecast:
    """Fit exact conditional AR(1) OLS with both lagged observations marked for training."""
    factors = risk.factors[..., :k]
    r = risk.returns / risk.scale
    residual = (r - ((r[:, None] @ factors) @ factors.mT)[:, 0]) * risk.scale
    valid = risk.valid & risk.active
    residual = torch.where(valid, residual, 0.0)
    state = residual.cumsum(0)
    lag = torch.cat((state[:1], state[:-1]))
    paired = valid & torch.cat((torch.zeros_like(valid[:1]), valid[:-1]))
    selected = train & torch.cat((torch.zeros_like(train[:1]), train[:-1]))
    use = paired[:, None] & selected[..., None]
    xx, yy = lag[:, None], state[:, None]
    stats = torch.stack(torch.broadcast_tensors(use, xx * use, yy * use, xx.square() * use, xx * yy * use), -1)
    h = (state - torch.cat((torch.zeros_like(state[:3]), state[:-3]))).unsqueeze(1)
    shock = risk.returns.abs() > 3.5 * VOL_UNIT * risk.scale
    persistence, gaps = [], []
    for window in OU_WINDOWS:
        count, sx, sy, sxx, sxy = _lagged_sum(stats, window).unbind(-1)
        n = count.clamp_min(1)
        mean_x, mean_y = sx / n, sy / n
        ss = sxx - sx * mean_x
        phi = (sxy - sx * mean_y) / ss.clamp_min(1e-15)
        speed = -phi.clamp(1e-6, 1.0 - 1e-9).log()
        half_life = np.log(2.0) / speed
        equilibrium = (mean_y - phi * mean_x) / (1.0 - phi).clamp_min(1e-9)
        gap = equilibrium - yy
        eligible = (
            valid[:, None]
            & (count >= int(np.ceil(window * 0.70)))
            & (ss > 1e-12)
            & (half_life >= 5.0)
            & (half_life <= 42.0)
        )
        gap = gap * torch.where(shock[:, None], 0.25, 1.0) * torch.where(h * gap < 0, 0.5, 1.0)
        persistence.append(torch.where(eligible, phi, 0.0))
        gaps.append(torch.where(eligible, gap, 0.0))
    return Forecast(torch.stack(persistence, dim=-1), torch.stack(gaps, dim=-1))


class Paths(NamedTuple):
    weights: Tensor  # session, registered path, asset
    events: Tensor
    diagnostics: Tensor  # hard constraints, solver quality, submissions, certified deadbands


def fill_pending(previous: Tensor, pending: Tensor, waiting: Tensor, quoted: Tensor) -> tuple[Tensor, Tensor]:
    """The whole pending order fills only when held and intended names are quoted."""
    blocked = (((previous != 0) | (pending != 0)) & ~quoted).any(dim=-1)
    return torch.where((waiting & ~blocked)[:, None], pending, previous), waiting & blocked


def _control_day(
    gap: Tensor,
    persistence: Tensor,
    scale: Tensor,
    active: Tensor,
    basis: Tensor,
    previous: Tensor,
    cadence: Tensor,
    cost: Tensor,
    gp: bool,
    warm: Tensor,
) -> Step:
    window_trade = gap.abs() > 2 * cost[:, None, None]
    gap = torch.where(window_trade, gap, 0.0)
    phi = persistence ** cadence[:, None, None]
    periods = torch.arange(HORIZON, device=gap.device, dtype=gap.dtype)
    alpha = (gap[:, None] * (1.0 - phi[:, None]) * phi[:, None] ** periods[None, :, None, None]).mean(-1)
    risk = GAMMA * VOL_UNIT**2 * cadence
    rate = None
    if gp:
        hazard = ((1.0 - phi) * window_trade).sum((1, 2)) / window_trade.sum((1, 2)).clamp_min(1)
        effective_impact = IMPACT + cost / (0.10 * hazard.clamp_min(0.05))
        rate = 2.0 * risk / (risk + (risk.square() + 4.0 * risk * effective_impact).sqrt())
    return control(alpha, previous, basis, active, scale, risk, cost, rate, warm=warm)


def solve_paths(
    marks: Tensor,
    risk: Risk,
    forecasts: dict[int, Forecast],
    trials: tuple[Trial, ...],
    fold_indices: tuple[int, ...],
    *,
    end: int | None = None,
    graph: bool = True,
    start_seeds: tuple[int | None, ...] = (),
) -> Paths:
    """Rebuild every path from cash; a CV fold may use only its own OU fit pairs."""
    total = len(marks) if end is None else end
    batch, assets = len(trials), marks.shape[1]
    weights = marks.new_zeros((total, batch, assets))
    events = torch.zeros((total, batch), dtype=torch.bool, device=marks.device)
    events[0] = True
    diagnostics = marks.new_zeros((batch, 11))
    if total <= PCA_WINDOW + 1:
        return Paths(weights, events, diagnostics)
    groups = {gp: [i for i, trial in enumerate(trials) if trial.gp == gp] for gp in (False, True)}
    basis_for = {k: risk_basis(risk, k) for k in sorted({tr.factors for tr in trials})}
    max_columns = 7
    basis_for = {k: torch.nn.functional.pad(q, (0, max_columns - q.shape[-1])) for k, q in basis_for.items()}

    for gp, indices in groups.items():
        if not indices:
            continue
        count = len(indices)
        subset = [trials[i] for i in indices]
        folds = [fold_indices[i] for i in indices]
        ix = torch.as_tensor(indices, device=marks.device)
        cadence = marks.new_tensor([tr.cadence for tr in subset])
        cost = marks.new_tensor([tr.cost for tr in subset])
        previous = marks.new_zeros((count, assets))
        pending = torch.zeros_like(previous)
        waiting = torch.zeros(count, dtype=torch.bool, device=marks.device)
        by_k = {
            k: (
                [j for j, tr in enumerate(subset) if tr.factors == k],
                torch.as_tensor([folds[j] for j, tr in enumerate(subset) if tr.factors == k], device=marks.device),
            )
            for k in basis_for
            if any(tr.factors == k for tr in subset)
        }
        gap = marks.new_zeros((count, assets, len(OU_WINDOWS)))
        persistence = torch.zeros_like(gap)
        scale = torch.ones_like(previous)
        active = torch.ones_like(previous, dtype=torch.bool)
        basis = marks.new_zeros((count, assets, max_columns))
        warm = marks.new_zeros((count, HORIZON, assets))
        for col, trial_index in enumerate(indices):
            if start_seeds and (seed := start_seeds[trial_index]) is not None:
                rng = torch.Generator(device=marks.device).manual_seed(seed + fold_indices[trial_index])
                warm[col].normal_(std=0.002, generator=rng)
        cg = None
        if marks.is_cuda and graph:
            stream = torch.cuda.Stream(device=marks.device)
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream):
                _control_day(gap, persistence, scale, active, basis, previous, cadence, cost, gp, warm)
                _control_day(gap, persistence, scale, active, basis, previous, cadence, cost, gp, warm)
            torch.cuda.current_stream().wait_stream(stream)
            cg = torch.cuda.CUDAGraph()
            with torch.cuda.graph(cg):
                result = _control_day(gap, persistence, scale, active, basis, previous, cadence, cost, gp, warm)

        for t in range(PCA_WINDOW + 1, total):
            filled, waiting = fill_pending(previous, pending, waiting, marks[t, :, 0].isfinite())
            previous.copy_(filled)
            for k, (cols, f) in by_k.items():
                gap[cols] = forecasts[k].gap[t, f]
                persistence[cols] = forecasts[k].persistence[t, f]
                basis[cols] = basis_for[k][t]
            scale.copy_(risk.scale[t].expand_as(scale))
            active.copy_(risk.active[t].expand_as(active))
            if cg is not None:
                cg.replay()
            else:
                result = _control_day(gap, persistence, scale, active, basis, previous, cadence, cost, gp, warm)
            w, primal, dual, polish, gap_bound, keep = result
            same_target = (w - torch.where(waiting[:, None], pending, previous)).abs().sum(-1) <= TRADE_EPS
            event = (~same_target) & ((t - PCA_WINDOW - 1) % cadence == 0)
            pending = torch.where(event[:, None], w, pending)
            waiting = waiting | event
            weights[t, ix], events[t, ix] = w, event
            v = w * scale
            share = v.square().amax(1) / v.square().sum(1).clamp_min(1e-30)
            exposure = (v[:, None] @ basis)[:, 0].abs().amax(1)
            bounds = torch.stack(
                (
                    w.sum(1).abs(),
                    (w * risk.beta[t]).sum(1).abs(),
                    exposure,
                    w.abs().sum(1),
                    share,
                    primal,
                    dual,
                    polish,
                    gap_bound,
                ),
                dim=-1,
            )
            diagnostics[ix, :9] = torch.maximum(diagnostics[ix, :9], bounds)
            diagnostics[ix, 9:] += torch.stack((event, keep), dim=-1)
    return Paths(weights, events, diagnostics)
