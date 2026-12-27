"""ALPHA-33: sector bellwethers and an off-diagonal rolling ridge on development equities."""

from __future__ import annotations

from datetime import date
from functools import partial
from itertools import product
from typing import NamedTuple

import numpy as np

# Source: the checksum-registered SIP SP100 daily manifest's sectorMap, including historical MMC.
SECTOR_MANIFEST_SHA = "ffaa9d30d69d38307f69ec77f07c12cdd82c7407131a110bc3b88421b0f1676e"
SECTORS = {
    "XLB": "LIN SHW FCX NEM APD ECL NUE",
    "XLC": "GOOGL META NFLX DIS CMCSA T VZ TMUS",
    "XLE": "XOM CVX COP EOG SLB MPC PSX VLO OXY",
    "XLF": "JPM BAC WFC GS MS C BLK SCHW AXP SPGI CB MMC PGR CME ICE USB PNC",
    "XLI": "GE CAT RTX HON UNP UPS BA LMT DE ETN ITW EMR GD NOC CSX WM",
    "XLK": (
        "AAPL MSFT NVDA AVGO AMD ORCL CRM ADBE CSCO ACN INTC TXN QCOM AMAT LRCX KLAC MU ADI INTU IBM NOW ANET SNPS CDNS"
    ),
    "XLP": "WMT PG COST KO PEP PM MO MDLZ CL TGT",
    "XLRE": "PLD AMT EQIX SPG PSA O",
    "XLU": "NEE SO DUK AEP SRE D EXC",
    "XLV": "LLY UNH JNJ ABBV MRK TMO ABT DHR PFE AMGN BMY GILD VRTX REGN ISRG BSX MDT SYK CI CVS",
    "XLY": "AMZN TSLA HD MCD NKE LOW SBUX TJX BKNG CMG ORLY MAR GM F",
}
SECTOR_BY_SYMBOL = {symbol: sector for sector, names in SECTORS.items() for symbol in names.split()}
SYMBOLS = tuple(sorted(SECTOR_BY_SYMBOL))
FIRST, LAST, SESSIONS = "2016-01-04", "2023-12-29", 2012
MOMENTUM, LIQUIDITY, GK_WINDOW, FIT_WINDOW = 5, 60, 20, 252
WARMUP = FIT_WINDOW + MOMENTUM + 1  # First complete fit labels are rows 6..257; row 258 uses neither bar 258 nor 259.
MIN_FIT, RIDGE, EDGES = 60, 0.25, 8
VARIANCE_CAP, TURNOVER_BAND = 0.10, 0.10
PRIMARY = "combined-R21-sector_beta"
HYPOTHESIS = "Lagged sector-bellwether and off-diagonal cross-firm returns predict net US equity spillover."
GRID = {
    f"{signal}-R{cadence}-{neutrality}": (signal, cadence, neutrality)
    for signal, cadence, neutrality in product(
        ("leader_follower", "sparse_cross_graph", "combined"), (10, 21), ("dollar_beta", "sector_beta")
    )
}


class Panel(NamedTuple):
    returns: np.ndarray
    momentum: np.ndarray
    leaders: np.ndarray
    follower_score: np.ndarray
    sigma: np.ndarray
    beta: np.ndarray


class Graph(NamedTuple):
    anchors: np.ndarray
    weights: np.ndarray  # (anchor, source, destination)
    centers: np.ndarray
    scales: np.ndarray
    eligible: np.ndarray  # Fit availability at each destination.
    pairs: np.ndarray  # Count of fully train-admitted row pairs per anchor, before per-name quote filtering.


def admit_dates(dates: np.ndarray) -> str:
    if dates.ndim != 1 or dates.dtype.kind != "U" or not len(dates):
        raise ValueError("expected a nonempty ISO development calendar")
    for day in dates:
        if date.fromisoformat(day).isoformat() != day or day > LAST:
            raise ValueError("ALPHA-33 development cutoff or ISO date violated")
    if (dates[1:] <= dates[:-1]).any():
        raise ValueError("development calendar must be strictly increasing")
    return str(dates[-1])


def admit_panel(dates: np.ndarray, symbols: tuple[str, ...], bars: np.ndarray, *, registered: bool = True) -> None:
    end = admit_dates(dates)
    if (
        not symbols
        or tuple(sorted(set(symbols))) != symbols
        or not set(symbols) <= SECTOR_BY_SYMBOL.keys()
        or bars.shape not in ((len(dates), len(symbols), 5), (len(dates), len(symbols), 6))
        or bars.dtype != np.float64
        or np.isinf(bars).any()
    ):
        raise ValueError("expected ordered, registered US equities with float64 OHLCV bars")
    if registered and (symbols != SYMBOLS or len(dates) != SESSIONS or (dates[0], end) != (FIRST, LAST)):
        raise ValueError("expected all 138 SP100 equities on the registered 2,012 development sessions")
    quoted = np.isfinite(bars[..., :1])
    if not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted, bars.shape)):
        raise ValueError("partial OHLCV bars")
    marks = bars[quoted[..., 0]]
    if (
        np.any(marks[:, :4] <= 0)
        or np.any(marks[:, 4] < 0)
        or np.any(marks[:, 1] < np.maximum(marks[:, 0], marks[:, 3]))
        or np.any(marks[:, 2] > np.minimum(marks[:, 0], marks[:, 3]))
    ):
        raise ValueError("invalid OHLCV candle")


def _sum_window(values: np.ndarray, length: int) -> np.ndarray:
    """Causal rolling sums ending at the current row; a missing input invalidates the window."""
    if len(values) < length:
        return np.full_like(values, np.nan)
    known = np.isfinite(values)
    sums = np.cumsum(np.vstack((np.zeros_like(values[:1]), np.where(known, values, 0.0))), axis=0)
    counts = np.cumsum(np.vstack((np.zeros_like(known[:1]), known)), axis=0)
    out = np.full_like(values, np.nan)
    out[length - 1 :] = np.where(counts[length:] - counts[:-length] == length, sums[length:] - sums[:-length], np.nan)
    return out


def _lag(values: np.ndarray) -> np.ndarray:
    return np.vstack((np.full_like(values[:1], np.nan), values[:-1]))


def _divide(numerator: np.ndarray, denominator: np.ndarray, *, default: float = 0.0) -> np.ndarray:
    return np.divide(numerator, denominator, out=np.full_like(numerator, default), where=denominator > 0)


def sector_columns(symbols: tuple[str, ...]) -> dict[str, np.ndarray]:
    sectors = np.array([SECTOR_BY_SYMBOL[symbol] for symbol in symbols])
    return {sector: np.flatnonzero(sectors == sector) for sector in SECTORS if sector in sectors}


def features(bars: np.ndarray, groups: dict[str, np.ndarray]) -> Panel:
    # Mixed-column pack slices must give reductions the same layout as the CUDA input.
    opened, high, low, close, volume = np.ascontiguousarray(bars[..., :5]).transpose(2, 0, 1)
    returns = np.diff(np.log(close), axis=0, prepend=np.full_like(close[:1], np.nan))
    momentum = _sum_window(returns, MOMENTUM)
    known = np.isfinite(returns)
    market = _divide(np.nansum(returns, axis=1, keepdims=True), known.sum(axis=1, keepdims=True), default=np.nan)
    sx = _sum_window(market, LIQUIDITY)
    sy = _sum_window(returns, LIQUIDITY)
    covariance = _sum_window(market * returns, LIQUIDITY) - sx * sy / LIQUIDITY
    market_ss = _sum_window(market**2, LIQUIDITY) - sx**2 / LIQUIDITY
    beta = _lag(_divide(covariance, market_ss, default=np.nan))
    gk = 0.5 * np.log(high / low) ** 2 - (2 * np.log(2) - 1) * np.log(close / opened) ** 2
    sigma = np.sqrt(_lag(_sum_window(np.maximum(gk, 0), GK_WINDOW)) / GK_WINDOW)
    sigma[sigma < 1e-6] = np.nan

    strength = _lag(momentum)
    volume60 = _lag(_sum_window(close * volume, LIQUIDITY))
    leaders = np.zeros_like(strength, dtype=bool)
    follower = np.full_like(strength, np.nan)
    for columns in groups.values():
        usable = np.isfinite(strength[:, columns]) & (volume60[:, columns] > 0)
        # Sorted symbol order breaks equal-dollar-volume ties without looking at performance.
        rank = np.argsort(-np.where(usable, volume60[:, columns], -np.inf), axis=1, kind="stable")
        rank = np.argsort(rank, axis=1, kind="stable")
        lead = usable & (rank < (usable.sum(axis=1, keepdims=True) + 2) // 3)
        basket = _divide(
            np.where(lead, strength[:, columns], 0).sum(axis=1, keepdims=True), lead.sum(axis=1, keepdims=True)
        )
        followers = usable & ~lead & lead.any(axis=1, keepdims=True)
        leaders[:, columns] = lead
        follower[:, columns] = np.where(followers, basket - strength[:, columns], np.nan)
    return Panel(returns, momentum, leaders, follower, sigma, beta)


def _positive_definite_solve(gram, rhs, torch):
    # Some Colab T4 Torch builds do not ship a cuSOLVER kernel for their CUDA capability.
    try:
        return torch.linalg.solve(gram, rhs)
    except RuntimeError as exc:
        if gram.device.type != "cuda" or not any(
            word in str(exc).lower() for word in ("not supported", "not_supported", "no kernel image")
        ):
            raise
    # Batched LDL elimination, followed by triangular back-substitution. The ridge gives positive pivots.
    gram, rhs = gram.clone(), rhs.clone()
    for i in range(gram.shape[-1]):
        lower = gram[:, i + 1 :, i] / gram[:, i : i + 1, i]
        gram[:, i + 1 :, i + 1 :] -= lower[..., None] * gram[:, None, i, i + 1 :]
        rhs[:, i + 1 :, :] -= lower[..., None] * rhs[:, None, i, :]
    result = torch.empty_like(rhs)
    for i in range(gram.shape[-1] - 1, -1, -1):
        tail = (gram[:, i, i + 1 :, None] * result[:, i + 1 :, :]).sum(dim=1)
        result[:, i, :] = (rhs[:, i, :] - tail) / gram[:, i : i + 1, i]
    return result


def fit_graph(panel: Panel, train: np.ndarray, cadence: int, device: str) -> Graph:
    """Use only fully admitted pairs: bars [label-6, label], including the next-session label."""
    import torch

    if train.shape != (len(panel.returns),) or train.dtype != np.bool_ or cadence not in (10, 21):
        raise ValueError("expected an aligned boolean train mask and R10 or R21")
    anchors = np.arange(WARMUP, len(train), cadence)
    n = panel.returns.shape[1]
    coef = np.zeros((len(anchors), n, n))
    center = np.zeros((len(anchors), n))
    scale = np.ones_like(center)
    eligible = np.zeros_like(center, dtype=bool)
    counts = np.zeros(len(anchors), dtype=np.int64)
    if not len(anchors):
        return Graph(anchors, coef, center, scale, eligible, counts)

    labels = anchors[:, None] + np.arange(-FIT_WINDOW, 0)
    admitted = np.lib.stride_tricks.sliding_window_view(train, MOMENTUM + 2).all(axis=1)
    usable = admitted[labels - MOMENTUM - 1]
    counts[:] = usable.sum(axis=1)
    active = np.flatnonzero(counts >= MIN_FIT)
    returns = torch.as_tensor(panel.returns, device=device)
    momentum = torch.as_tensor(panel.momentum, device=device)
    identity = torch.eye(n, dtype=torch.float64, device=device)
    for selected in np.array_split(active, max(1, (len(active) + 15) // 16)):
        if not len(selected):
            continue
        label = torch.as_tensor(labels[selected], device=device)
        fit = torch.as_tensor(usable[selected, :, None], device=device)
        x, y = momentum[label - 1], returns[label]
        known_x, known_y = fit & x.isfinite(), fit & y.isfinite()
        nx, ny = known_x.sum(dim=1), known_y.sum(dim=1)
        cx = x.masked_fill(~known_x, 0.0).sum(dim=1) / nx.clamp_min(1)
        cy = y.masked_fill(~known_y, 0.0).sum(dim=1) / ny.clamp_min(1)
        x = (x - cx[:, None, :]).masked_fill(~known_x, 0.0)
        y = (y - cy[:, None, :]).masked_fill(~known_y, 0.0)
        sx = ((x.square().sum(dim=1) / nx.clamp_min(1)).sqrt()).clamp_min(1e-10)
        src, dest = (nx >= MIN_FIT) & (sx > 1e-10), ny >= MIN_FIT
        x = (x / sx[:, None, :]).masked_fill(~src[:, None, :], 0.0)
        y = y.masked_fill(~dest[:, None, :], 0.0)
        xt = x.transpose(-1, -2)
        ridge = RIDGE * fit.sum(dim=1, keepdim=True) * identity
        w = _positive_definite_solve(xt @ x + ridge, xt @ y, torch)
        w.diagonal(dim1=-2, dim2=-1).zero_()
        order = torch.argsort(w.abs(), dim=1, descending=True, stable=True)[:, :EDGES, :]
        sparse = torch.zeros_like(w).scatter_(1, order, w.gather(1, order))
        coef[selected], center[selected], scale[selected], eligible[selected] = (
            sparse.cpu().numpy(),
            cx.cpu().numpy(),
            sx.cpu().numpy(),
            dest.cpu().numpy(),
        )
    return Graph(anchors, coef, center, scale, eligible, counts)


def graph_scores(momentum: np.ndarray, graph: Graph) -> np.ndarray:
    scores = np.full_like(momentum, np.nan)
    ends = np.r_[graph.anchors[1:], len(momentum)]
    for i, (start, end) in enumerate(zip(graph.anchors, ends, strict=True)):
        features = (momentum[start - 1 : end - 1] - graph.centers[i]) / graph.scales[i]
        features = np.where(np.isfinite(features), features, 0.0)
        scores[start:end] = np.where(graph.eligible[i], features @ graph.weights[i], np.nan)
    return scores


def _standardize(scores: np.ndarray) -> np.ndarray:
    active = np.isfinite(scores)
    values = np.where(active, scores, 0.0)
    centered = np.where(
        active, values - _divide(values.sum(axis=1, keepdims=True), active.sum(axis=1, keepdims=True)), 0.0
    )
    ss = _divide((centered**2).sum(axis=1, keepdims=True), active.sum(axis=1, keepdims=True))
    return _divide(centered, np.sqrt(ss)).clip(-3, 3)


def risk_weights(
    signal: np.ndarray,
    sigma: np.ndarray,
    beta: np.ndarray,
    eligible: np.ndarray,
    groups: tuple[np.ndarray, ...],
    *,
    full_gross: bool,
) -> np.ndarray:
    """Project in risk units, then enforce the diagonal share cap without relaxing neutrality."""
    inv = np.divide(1.0, sigma, out=np.zeros_like(sigma), where=eligible)
    group_norms = [(inv[:, cols], (inv[:, cols] ** 2).sum(axis=1, keepdims=True)) for cols in groups]

    def dollar_neutral(z: np.ndarray) -> np.ndarray:
        out = z.copy()
        for cols, (u, norm) in zip(groups, group_norms, strict=True):
            out[:, cols] -= u * _divide((z[:, cols] * u).sum(axis=1, keepdims=True), norm)
        return out

    b = dollar_neutral(np.where(eligible, beta, 0.0) * inv)
    beta_ss = (b**2).sum(axis=1, keepdims=True)
    beta_ss[beta_ss < 1e-12] = 0

    def neutral(z: np.ndarray) -> np.ndarray:
        z = dollar_neutral(np.where(eligible, z, 0.0))
        return z - b * _divide((z * b).sum(axis=1, keepdims=True), beta_ss)

    def max_risk(z: np.ndarray) -> np.ndarray:
        return np.sqrt(VARIANCE_CAP * (z**2).sum(axis=1, keepdims=True))

    z = neutral(signal)
    for _ in range(24):
        cap = max_risk(z)
        violating = (np.abs(z) > cap).any(axis=1)
        if not violating.any():
            break
        # Do not reproject a feasible row because a later session needs another pass.
        z[violating] = neutral(np.clip(z, -0.98 * cap, 0.98 * cap))[violating]
    bad = (np.abs(z) > max_risk(z)).any(axis=1)
    z[bad] = 0  # A book with no feasible result does not get a looser cap.
    weights = z * inv
    gross = np.abs(weights).sum(axis=1, keepdims=True)
    gross[gross < 1e-12] = 0
    return _divide(weights, gross if full_gross else np.where(gross > 0, np.maximum(1, gross), 0))


def positions(
    panel: Panel,
    graph_score: np.ndarray | None,
    groups: dict[str, np.ndarray],
    signal: str,
    cadence: int,
    neutrality: str,
) -> tuple[np.ndarray, np.ndarray]:
    leader = panel.follower_score
    raw = _standardize(leader) if signal != "sparse_cross_graph" else np.zeros_like(leader)
    available = np.isfinite(leader) if signal != "sparse_cross_graph" else np.zeros_like(leader, dtype=bool)
    if signal != "leader_follower":
        if graph_score is None:
            raise ValueError("graph trial requires its rolling forecasts")
        raw += _standardize(graph_score)
        available |= np.isfinite(graph_score)
    if signal == "combined":
        raw *= 0.5
    eligible = available & np.isfinite(panel.beta) & np.isfinite(panel.sigma)
    eligible[:WARMUP] = False
    exposures = tuple(groups.values()) if neutrality == "sector_beta" else (np.arange(leader.shape[1]),)
    aims = risk_weights(raw, panel.sigma, panel.beta, eligible, exposures, full_gross=True)
    targeted = np.zeros_like(aims)
    rebalance = np.zeros(len(aims), dtype=bool)
    prior = np.zeros_like(aims[0])
    for start in range(WARMUP, len(aims), cadence):
        interval = slice(start, start + cadence)
        new = aims[interval]
        change = new - prior
        distance = np.abs(change).sum(axis=1, keepdims=True)
        fraction = _divide((distance - TURNOVER_BAND).clip(min=0), distance)
        # Shrink the desired trade, not the mark-to-market drift. Reproject in today's risk space.
        blended = prior + fraction * change
        vol = panel.sigma[interval]
        targeted[interval] = risk_weights(
            np.where(eligible[interval], blended * vol, 0.0),
            vol,
            panel.beta[interval],
            eligible[interval],
            exposures,
            full_gross=False,
        )
        rebalance[start] = True
        prior = targeted[start]
    return targeted, rebalance


def build_trial(
    dates: np.ndarray,
    symbols: tuple[str, ...],
    bars: np.ndarray,
    train: np.ndarray,
    *,
    trial: str,
) -> tuple[np.ndarray, np.ndarray]:
    admit_panel(dates, symbols, bars)
    signal, cadence, neutrality = GRID[trial]
    groups = sector_columns(symbols)
    panel = features(bars, groups)
    score = (
        None if signal == "leader_follower" else graph_scores(panel.momentum, fit_graph(panel, train, cadence, "cpu"))
    )
    return positions(panel, score, groups, signal, cadence, neutrality)


TRIALS = {trial: partial(build_trial, trial=trial) for trial in GRID}
