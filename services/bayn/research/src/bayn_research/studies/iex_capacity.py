"""Offline CUDA audit. No order, live subscription, or Jev configuration path."""

from hashlib import sha256
from itertools import combinations
from pathlib import Path

import numpy as np
import torch

from bayn_research.studies.iex_panel import DEV, LEGACY, POOL, SYMBOLS

SLEEVES = ("noise", "vwap", "dispersion")
COSTS = (1, 5)
NAMES = len(POOL)
REFERENCES = 3  # SPY, QQQ, IWM bars for the dispersion signal
SLOTS = 10  # one bar, quote and trade subscription per actionable name
HISTORY = 14
DRAWS = 10_000
SEED = 20261212


def load(path: Path, digest: str, *, frozen: bool):
    if sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError("Input digest mismatch")
    with np.load(path, allow_pickle=False) as packed:
        dates = packed["dates"].tolist()
        expected = (30, "2026-10-30", "2026-12-11") if frozen else (DEV, "2026-07-16", "2026-10-29")
        if (
            packed["symbols"].tolist() != SYMBOLS
            or (len(dates), dates[0], dates[-1]) != expected
            or sorted(set(dates)) != dates
        ):
            raise ValueError("Wrong period or symbol order")
        return {
            k: torch.as_tensor(packed[k], dtype=torch.float64, device="cuda")
            for k in packed.files
            if k not in {"dates", "symbols"}
        }


def correlation(returns):
    # Pairwise-complete Pearson. Each covariance uses the same intersection as its two variances.
    r = returns.transpose(1, 2).flatten(0, 1)
    present = r.isfinite().double()
    values = r.nan_to_num()
    n = present.T @ present
    totals = values.T @ present
    ss = values.square().T @ present - totals.square() / n
    corr = (values.T @ values - totals * totals.T / n) / (ss * ss.T).sqrt()
    if (n < 2).any() or not corr.isfinite().all():
        raise ValueError("Insufficient overlap for correlation")
    return corr, n


def market(panel, groups):
    bid, ask = panel["samples"].unbind(-1)
    spread = (20_000 * (ask - bid) / (ask + bid)).transpose(1, 2).flatten(0, 1)
    minutes, volume, dollars, squares, pairs, tr, intervals = panel["stats"].unbind(-1)
    iex, consolidated = panel["volumes"].sum(-1)
    median, tail = [torch.nanquantile(spread, q, dim=0) for q in (0.5, 0.9)]
    rv = squares.sqrt().mean(0)
    metrics = {
        "median_bps": median,
        "p90_bps": tail,
        "snapshots": spread.isfinite().sum(0),
        "session_count": bid.isfinite().any(-1).sum(0),
        "minutes": minutes.sum(0),
        "return_pairs": pairs.sum(0),
        "iex_share_pct": 100 * iex / consolidated,
        "adv": volume.mean(0),
        "dollars": dollars.mean(0),
        "atr5_bps": tr.sum(0) / intervals.sum(0),
        "rv1_bps": rv,
        "snr": rv / median,
        "entries_5bp": (spread[2::6] <= 5).sum(0),
        "delayed_exits": panel["delayed"].sum(0),
    }
    corr, n = correlation(panel["returns"])
    effective = {}
    for label, ids in groups.items():
        if ids:
            effective[label] = (len(ids) ** 2 / corr[ids][:, ids].square().sum()).item()
    return {
        "symbols": SYMBOLS,
        "metrics": {k: v.tolist() for k, v in metrics.items()},
        "correlation": corr.tolist(),
        "pair_counts": n.tolist(),
        "effective_bets": effective,
    }


def signals(morning, prior=None, peers=None):
    opening, price, vwap = morning.unbind(-1)
    move = price / opening - 1
    history = torch.full_like(move[:HISTORY], torch.nan) if prior is None else prior
    past = torch.cat((history, move))[:-1].unfold(0, HISTORY, 1)
    band = past.abs().mean(-1)
    noise = torch.where(move.abs() > band, move.sign(), 0)
    gap = price / vwap - 1
    revert = torch.where(gap.abs() > band / 2, -gap.sign(), 0)
    anchors = move[:, :REFERENCES] if peers is None else move[:, peers]
    count = anchors.isfinite().sum(1, keepdim=True)
    center = anchors.nanmean(1, keepdim=True)
    sigma = ((anchors - center).square().nansum(1, keepdim=True) / (count - 1)).sqrt()
    residual = move - center
    disperse = torch.where((count >= REFERENCES) & (residual.abs() > sigma), -residual.sign(), 0)
    return torch.stack((noise, revert, disperse), dim=1), move[-HISTORY:]


def replay(panel, prior=None, peers=None):
    positions, history = signals(panel["morning"], prior, peers)
    (bid, ask, bid_size, ask_size), (sell, cover, sell_size, cover_size) = [
        book.unbind(-1) for book in panel["books"].unbind(2)
    ]
    if not torch.isfinite(panel["books"][:, :, 1]).all():
        raise ValueError("Unpriced exit")
    mid = (bid + ask) / 2
    valid = (ask > bid) & (bid > 0) & (bid_size > 0) & (ask_size > 0) & ((ask - bid) * 10_000 <= 5 * mid)
    positions = torch.where(valid[:, None], positions, 0)
    # Returns per dollar of entry midpoint notional. Pay the two adverse touches, then both per-side costs.
    change = ((sell + cover) / 2 / mid - 1) * 10_000
    gross = positions * torch.where(valid, change, 0)[:, None]
    crossing = (ask - bid + cover - sell) / (2 * mid) * 10_000
    legs = 1 + (sell + cover) / (2 * mid)
    net = {cost: gross - positions.abs() * torch.where(valid, crossing + cost * legs, 0)[:, None] for cost in COSTS}
    size = torch.where(
        positions > 0, torch.minimum(ask_size, sell_size)[:, None], torch.minimum(bid_size, cover_size)[:, None]
    )
    depth = torch.where(positions != 0, size * mid[:, None], 0)
    return gross, net, depth, history


def utility(net):
    """One-standard-error haircut per slot, with no credit for diversification."""
    return net.mean(1) - net.std(1) / net.size(1) ** 0.5


def allocate(scores, *, full=False):
    """Exact maximum additive utility. Input [batch, sleeve, name]; one sleeve per name.

    Without dispersion any ten triples fit. With dispersion any nine fit, but ten
    fit only if all three reference bars are already in those ten triples.
    """
    if scores.shape[1:] != (len(SLEEVES), NAMES):
        raise ValueError("Wrong sleeve or asset axis")

    def best(values, slots, *, required=0):
        gain, sleeve = values.max(1)
        rank = gain[:, required:].argsort(dim=1, descending=True, stable=True)
        selected = torch.zeros_like(gain, dtype=torch.bool)
        selected[:, :required] = True
        selected.scatter_(1, rank[:, : slots - required] + required, True)
        if not full:
            selected &= gain > 1e-10
        return torch.zeros_like(scores).scatter_(1, sleeve[:, None], selected[:, None].to(scores.dtype))

    choices = [best(scores[:, :2], SLOTS), best(scores, SLOTS, required=REFERENCES)]
    if full:
        # Exactly 30 also admits nine non-index triples and three bar-only indices.
        # Force each possible dispersion name in turn, then take the eight best other names.
        candidates = scores[:, :, REFERENCES:]
        count = candidates.size(2)
        forced = torch.eye(count, dtype=torch.bool, device=scores.device)
        gains, sleeves = candidates.max(1)
        ranked = gains[:, None].masked_fill(forced, -torch.inf).argsort(dim=2, descending=True, stable=True)
        others = ranked[:, :, : SLOTS - 2]
        total = candidates[:, 2] + gains[:, None].expand(-1, count, -1).gather(2, others).sum(2)
        winner = total.argmax(1)
        batch = torch.arange(len(scores), device=scores.device)
        index = others[batch, winner]
        extra = torch.zeros_like(scores)
        extra[batch[:, None], sleeves.gather(1, index), index + REFERENCES] = 1
        extra[batch, 2, winner + REFERENCES] = 1
        choices.append(extra)
    else:
        choices.append(best(scores, SLOTS - 1))
    plans = torch.stack(choices, dim=1)
    total = (plans * scores[:, None]).sum((2, 3))
    index = total.argmax(1)
    return plans[torch.arange(len(index), device=index.device), index]


def subscriptions(weights):
    selected = weights.nonzero().tolist()
    assignment = {POOL[i]: SLEEVES[s] for s, i in selected}
    bars = set(assignment)
    if "dispersion" in assignment.values():
        bars.update(POOL[:REFERENCES])
    units = len(bars) + 2 * len(assignment)
    if len(assignment) != len(selected) or units > 30:
        raise ValueError("Infeasible plan")
    return dict(
        bars=sorted(bars), quotes=sorted(assignment), trades=sorted(assignment), units=units, sleeves=assignment
    )


def portfolios(device, optimum, full):
    books = {}
    for label, group in (("expanded", POOL), ("legacy", LEGACY)):
        base = torch.zeros((len(SLEEVES), len(SYMBOLS)), dtype=torch.float64, device=device)
        base[:, [SYMBOLS.index(s) for s in group]] = 1 / len(group)
        for i, name in enumerate(SLEEVES):
            one = torch.zeros_like(base)
            one[i] = base[i]
            books[f"{label}_{name}"] = one
        books[label] = base / len(SLEEVES)
    for label, plan in (("optimal", optimum), ("full", full)):
        books[label] = torch.nn.functional.pad(plan, (0, len(SYMBOLS) - NAMES)) / SLOTS
    return books


def sharpe(x):
    return 252**0.5 * x.mean(-1) / x.std(-1)


def summarize(gross, net, depth, books):
    result = {}
    for name, weights in books.items():
        series = (net * weights).sum((1, 2))
        active = (depth > 0) & (weights > 0)
        available = depth[active]
        sr = sharpe(series)
        result[name] = {
            "gross_bps": (gross * weights).sum().item(),
            "pnl_bps": series.sum().item(),
            "sharpe": sr.item() if sr.isfinite() else None,
            "trades": len(available),
            "active_days": active.any((1, 2)).sum().item(),
            "depth_p10_usd": torch.quantile(available, 0.1).item() if len(available) else None,
            "depth_shortfalls_at_10k": (active & (depth < weights * 10_000)).sum().item(),
            "daily_bps": series.tolist(),
        }
    return result


def outcomes(panel, gross, net, depth, books, prior=None):
    surface = {k: summarize(gross, v, depth, books) for k, v in net.items()}
    # Also measure true within-basket dispersion. This counterfactual needs every member's
    # bars; it cannot be an input to the live-budget optimizer or its permutation null.
    for label, basket in (("expanded", POOL), ("legacy", LEGACY)):
        ids = [SYMBOLS.index(s) for s in basket]
        peer_gross, peer_net, peer_depth, _ = replay(panel, prior, ids)
        peer_book = {f"{label}_within": books[f"{label}_dispersion"]}
        for cost in COSTS:
            surface[cost].update(summarize(peer_gross, peer_net[cost], peer_depth, peer_book))
    return {
        "surface": surface,
        "trades_by_sleeve_symbol": (depth > 0).sum(0).tolist(),
        "pnl_bps_by_sleeve_symbol": {k: v.sum(0).tolist() for k, v in net.items()},
    }


def cscv(net):
    """All 20 symmetric 3/3 splits. Refit on each in-sample half, never on its complement."""
    device = net[5].device
    blocks = torch.tensor_split(torch.arange(DEV, device=device), 6)
    halves = [torch.cat([blocks[i] for i in ids]) for ids in combinations(range(6), 3)]
    ranks = []
    for train, test in zip(halves, reversed(halves), strict=True):
        fit = net[5][train, :, :NAMES][None]
        score = utility(fit)
        portfolios_is = [allocate(score), allocate(score, full=True)]
        for i in range(len(SLEEVES)):
            single = torch.zeros_like(score)
            single[:, i] = score[:, i]
            portfolios_is.append(allocate(single))
        weights = torch.cat(portfolios_is) / SLOTS
        daily = net[5][:, :, :NAMES]
        expanded = daily.mean(2)
        policies = torch.cat(
            (expanded, expanded.mean(1, keepdim=True), torch.einsum("tsa,ksa->tk", daily, weights)), dim=1
        )

        def rankable(indices, returns=policies):
            sr = sharpe(returns[indices].T)
            return torch.where(sr.isfinite(), sr, -torch.inf)

        inside, outside = rankable(train), rankable(test)
        winner = outside[inside.argmax()]
        rank = (outside < winner).sum() + ((outside == winner).sum() + 1) / 2
        ranks.append(torch.where(winner.isfinite(), rank / (len(outside) + 1), 0))
    relative = torch.stack(ranks)
    return {"pbo": (relative < 0.5).double().mean().item(), "oos_relative_ranks": relative.tolist()}


def resample(gross, net, books):
    """Paired circular session blocks and synchronized block sign permutations, preserving all costs."""
    rng = torch.Generator(device=gross.device).manual_seed(SEED)
    blocks = (DRAWS, DEV // 5)
    starts = torch.randint(DEV, blocks, device=gross.device, generator=rng)
    indices = ((starts[..., None] + torch.arange(5, device=gross.device)) % DEV).view(DRAWS, DEV)
    signs = torch.randint(2, blocks, device=gross.device, generator=rng).repeat_interleave(5, dim=1) * 2 - 1
    null = gross[None, :, :, :NAMES] * (signs[:, :, None, None] - 1)
    # Allocate under each null at the same stressed cost used for the observed selection.
    permuted = net[5][None, :, :, :NAMES] + null
    selected = allocate(utility(permuted))
    result = {}
    for cost, daily in net.items():
        simulated = (daily[None, :, :, :NAMES] + null).mean(1)
        baseline = (daily * books["legacy"]).sum((1, 2))
        result[cost] = {}
        for label in ("expanded", "optimal"):
            observed = (daily * books[label]).sum((1, 2))
            sample = observed[indices].mean(1)
            placebo = simulated.mean((1, 2)) if label == "expanded" else (simulated * selected).sum((1, 2)) / SLOTS
            result[cost][label] = {
                "bootstrap_positive": (sample > 0).double().mean().item(),
                "bootstrap_lift": (sample > baseline[indices].mean(1)).double().mean().item(),
                "permutation_p": ((placebo >= observed.mean()).sum().item() + 1) / (DRAWS + 1),
            }
    return result


def develop(path: Path, digest: str):
    panel = load(path, digest, frozen=False)
    gross, net, depth, history = replay(panel)
    scores = utility(net[5][None, :, :, :NAMES])
    best, full = allocate(scores)[0], allocate(scores, full=True)[0]
    books = portfolios(gross.device, best, full)
    groups = {"legacy": [SYMBOLS.index(s) for s in LEGACY], "expanded": list(range(NAMES))}
    for name, plan in (("optimal", best), ("full", full)):
        groups[name] = plan.sum(0).nonzero().flatten().tolist()
    result = {
        "dev_sha256": digest,
        "gpu": torch.cuda.get_device_name(0),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "market": market(panel, groups),
        "scores": scores[0].tolist(),
        "optimal": subscriptions(best),
        "full": subscriptions(full),
        **outcomes(panel, gross, net, depth, books),
        "cscv": cscv(net),
        "resampling": resample(gross, net, books),
    }
    return result, books, history


def evaluate(path: Path, digest: str, books, history):
    """Use only the frozen weights and the last 14 observable morning returns."""
    panel = load(path, digest, frozen=True)
    gross, net, depth, _ = replay(panel, history)
    return {"oos_sha256": digest, **outcomes(panel, gross, net, depth, books, history)}


def gates(dev, frozen):
    """Both the unconstrained expansion and the feasible selection must clear both costs."""
    checks = {"pbo": dev["cscv"]["pbo"] < 0.15}
    for cost in COSTS:
        reference = frozen["surface"][cost]["legacy"]
        for name in ("expanded", "optimal"):
            tests = dev["resampling"][cost][name]
            candidate = frozen["surface"][cost][name]
            prefix = f"{name}_{cost}bp"
            checks[f"{prefix}_bootstrap"] = tests["bootstrap_positive"] >= 0.95
            checks[f"{prefix}_lift"] = tests["bootstrap_lift"] >= 0.95
            checks[f"{prefix}_permutation"] = tests["permutation_p"] < 0.05
            checks[f"{prefix}_net"] = candidate["pnl_bps"] > reference["pnl_bps"]
            checks[f"{prefix}_sharpe"] = (
                candidate["sharpe"] is not None
                and reference["sharpe"] is not None
                and candidate["sharpe"] > reference["sharpe"]
            )
    return checks
