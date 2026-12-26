"""Run the fixed ALPHA-25 grid on the admitted equity-only development payload."""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch

from bayn_research.experiments.alpha25_data import ENTRY, HEDGE, STOCKS, load_payload, load_ranges
from bayn_research.experiments.alpha25_replay import FEES, Marks, replay
from bayn_research.kernels.intraday_loggrowth_ops import cost_aware_log_growth, session_features
from bayn_research.kernels.microstructure_ops import _levy_area_np, _levy_area_torch
from bayn_research.models.intraday_deep_loggrowth import (
    ANNUAL_BORROW,
    COST,
    EXCLUSIONS,
    HOLD,
    TRIAL_GRID,
    Design,
    fit_walk_forward,
    gk20,
    lag,
    predict_path,
    standardize,
    trail_mean,
)
from bayn_research.validation.cpcv import annualized_sharpe, compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

PURGE, EMBARGO = 20, 5


def folds_for(sessions):
    folds = generate_cpcv_splits(sessions, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    masks = np.ones((len(folds) + 1, sessions), dtype=bool)
    for mask, fold in zip(masks[1:], folds, strict=True):
        mask[:] = False
        mask[fold.train_indices] = True
    return folds, masks


def lead_lag(intraday: torch.Tensor) -> torch.Tensor:
    """60-session peer diffusion with lag-one edges and no self-edge."""
    valid = intraday.isfinite()
    residual = intraday - intraday.where(valid, 0).sum(1, keepdim=True) / valid.sum(1, keepdim=True).clamp_min(1)
    residual = residual.where(valid, torch.nan)
    pad = residual.new_full((59, residual.shape[1]), torch.nan)
    history = torch.cat((pad, residual)).unfold(0, 60, 1)
    count = history.isfinite().sum(-1, keepdim=True)
    centered = (history - history.nansum(-1, keepdim=True) / count.clamp_min(1)).nan_to_num()
    z = centered / centered.square().sum(-1, keepdim=True).clamp_min(1e-10).sqrt()
    edges = z[..., :-1] @ z[..., 1:].transpose(-1, -2)
    edges = edges.masked_fill(torch.eye(edges.shape[-1], device=edges.device, dtype=torch.bool), 0)
    ready = count.squeeze(-1) >= 45
    edges = edges.where(ready[..., :, None] & ready[..., None, :], 0)
    return (z[..., -1, None] * edges).sum(-2) / edges.abs().sum(-2).clamp_min(1)


def _ratio(left: torch.Tensor, right: torch.Tensor) -> torch.Tensor:
    return (left / right - 1).where(left.isfinite() & right.isfinite(), torch.nan)


def make_designs(data, high, low, *, device: str, fused: bool, shape: torch.Tensor | None = None):
    def tensor(v):
        return torch.as_tensor(v, device=device)

    q = [list(data["symbols"]).index(s) for s in (*STOCKS, HEDGE)]
    prices = tensor(data["close"][:, q].copy())
    opens = tensor(data["open"][:, q].copy())
    slots = tensor(data["slots"])
    final = prices.gather(2, (slots[:, None, None] - 1).expand(len(prices), len(q), 1)).squeeze(2)
    if shape is None:
        shape = session_features(
            prices, tensor(data["volume"][:, q].copy()), tensor(data["vwap"][:, q].copy()), slots, fused=fused
        )
    else:
        shape = shape[:, q]
    daily_members = data["daily_stock_mask"] & ~np.isin(data["daily_symbols"], sorted(EXCLUSIONS["ex-top3"]))
    daily = tensor(data["daily_bars"][:, daily_members, 3].copy())
    daily_return = _ratio(daily, lag(daily))
    breadth = lag((daily_return > 0).sum(-1) / daily_return.isfinite().sum(-1).clamp_min(1))
    entry = prices[..., ENTRY]
    pre = prices[..., ENTRY - 1]
    intraday, overnight = _ratio(final, opens), _ratio(opens, lag(final))
    opening = _ratio(pre, opens)
    risk = gk20(opens.double(), tensor(high), tensor(low), final.double()).float()
    active = pre.isfinite() & risk.isfinite() & (lag(final).isfinite())
    spy = intraday[..., -1:]
    # Lag the entire rolling estimator. A missing stock return contributes to neither numerator nor denominator.
    valid_pair = intraday.isfinite() & spy.isfinite()
    y = spy.expand_as(intraday).where(valid_pair, torch.nan)
    xr, yr = trail_mean(intraday.where(valid_pair, torch.nan), 63, 45), trail_mean(y, 63, 45)
    covariance = trail_mean(intraday * y, 63, 45) - xr * yr
    beta = lag(covariance / (trail_mean(y.square(), 63, 45) - yr.square()).clamp_min(1e-7)).nan_to_num().clamp(-3, 3)

    shape = shape.float()
    common = [shape[..., 4], opening]
    prev_shape = lag(trail_mean(shape[..., [0, 2, 5, 6, 7, 8]], 20, 15))
    features_a = [
        *common,
        *prev_shape.unbind(-1),
        opening * (2 * breadth[:, None] - 1),
    ]
    ov, intra = lag(trail_mean(overnight, 126, 90)), lag(trail_mean(intraday, 126, 90))
    features_b = [*common, ov, intra, ov - intra, opening * ov, opening * (2 * breadth[:, None] - 1)]
    return (
        {"A": torch.stack(features_a, -1), "B": torch.stack(features_b, -1)},
        risk,
        beta,
        active,
        _ratio(torch.roll(entry, -HOLD, dims=0), entry).nan_to_num(),
        _ratio(final, entry).nan_to_num(),
        intraday,
    )


def subset_design(panels, track: str, subset: str, *, available: torch.Tensor | None = None) -> Design:
    features, risk, beta, active, _, _, intraday = panels
    keep = torch.tensor([s not in EXCLUSIONS[subset] for s in (*STOCKS, HEDGE)], device=risk.device)
    if available is not None:
        keep &= available
    active = active & keep
    # Require a matured LPS estimate on B; missing it does not turn into zero evidence for entry.
    if track == "B":
        active = active & features[track][..., 4].isfinite()
    # The hedge is not a stock observation for cross-sectional standardization or attention.
    stocks = active.clone()
    stocks[..., -1] = False
    x = features[track]
    if track == "A":
        graph = lag(
            lead_lag(intraday.where(keep & (torch.arange(len(keep), device=keep.device) < len(STOCKS)), torch.nan))
        )
        x = torch.cat((x, graph[..., None]), dim=-1)
    return Design(standardize(x, stocks), risk, beta, active)


def benchmark(data, tensors, shape: torch.Tensor) -> dict:
    from triton.testing import do_bench

    cpu = [data[name].astype(np.float64) for name in ("close", "volume", "vwap")]
    slots = data["slots"]
    for _ in range(2):
        expected = np.stack(_levy_area_np(*cpu, slots, 12, 1e-12), -1)
    cpu_ms = []
    for _ in range(5):
        start = time.perf_counter()
        _levy_area_np(*cpu, slots, 12, 1e-12)
        cpu_ms.append((time.perf_counter() - start) * 1000)
    np.testing.assert_allclose(shape[..., :4].cpu().numpy(), expected, rtol=1e-10, atol=1e-12)
    # Compare legacy and new CUDA kernels with identical f64 device-resident inputs and stream synchronization.
    legacy = tuple(x.double() for x in tensors[:3])

    def old():
        return _levy_area_torch(*legacy, tensors[-1], 12, 1e-12)

    def new():
        return session_features(*legacy, tensors[-1], fused=True)

    got = new().cpu().numpy()
    reference = session_features(*tensors, fused=False).cpu().numpy()
    np.testing.assert_allclose(got, reference, rtol=1e-9, atol=1e-12)
    legacy_out = torch.stack(old(), dim=-1).cpu().numpy()
    # Some Triton versions use an approximate f64 log on the old path. Measure rather than hide it.
    return {
        "shape": list(data["close"].shape),
        "numpy_median_ms": float(np.median(cpu_ms)),
        "legacy_triton_median_ms": do_bench(old, return_mode="median"),
        "fused_triton_median_ms": do_bench(new, return_mode="median"),
        "levy_numpy_max_abs_diff": float(np.nanmax(np.abs(got[..., :4] - expected))),
        "shape_torch_max_abs_diff": float(np.nanmax(np.abs(got - reference))),
        "legacy_max_abs_diff": float(np.nanmax(np.abs(legacy_out - expected))),
    }


def loss_parity(targets: torch.Tensor, labels: torch.Tensor, borrow: torch.Tensor) -> dict:
    """Check the fused forward and backward against Torch on actual fitted weights and labels."""
    # The terminal, incomplete hold has no matured forward label.
    rows = slice(0, -HOLD, HOLD)
    realized = labels[rows].double()
    funded = targets[:, rows].double().detach().requires_grad_()
    previous = torch.cat((torch.zeros_like(funded[:, :1]), funded[:, :-1].detach()), dim=1)
    a = cost_aware_log_growth(funded, previous, realized, cost=COST, borrow=borrow[rows], fused=True)
    b = cost_aware_log_growth(funded, previous, realized, cost=COST, borrow=borrow[rows], fused=False)
    da, db = (torch.autograd.grad(result.sum(), funded)[0] for result in (a, b))
    torch.testing.assert_close(a, b, rtol=0, atol=1e-12)
    torch.testing.assert_close(da, db, rtol=0, atol=1e-12)
    return {
        "log_growth_value_max_abs_diff": (a - b).abs().max().item(),
        "log_growth_gradient_max_abs_diff": (da - db).abs().max().item(),
    }


def run(payload: Path, ranges: Path, output: Path, *, device: str = "cuda") -> None:
    fused = device == "cuda"
    if fused:
        import triton

        if not torch.cuda.is_available():
            raise RuntimeError("ALPHA-25 training requires CUDA")
    data = load_payload(payload)
    high, low = load_ranges(ranges, data["dates"])
    torch.set_float32_matmul_precision("highest")
    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    shape, metrics = None, None
    if fused:
        tensors = [torch.as_tensor(data[name], device=device) for name in ("close", "volume", "vwap", "slots")]
        shape = session_features(*tensors, fused=True)
        metrics = benchmark(data, tensors, shape)
        del tensors
    dates = data["dates"]
    panels = make_designs(data, high, low, device=device, fused=fused, shape=shape)
    folds, masks = folds_for(len(dates))
    entries = np.arange(len(dates)) % HOLD == 0
    entries[-1] = False
    q = [list(data["symbols"]).index(s) for s in (*STOCKS, HEDGE)]
    marks = Marks.from_cube(data["close"][:, q], data["slots"])
    a_borrow = (np.roll(dates.astype("datetime64[D]"), -HOLD) - dates.astype("datetime64[D]")).astype(np.int64).clip(
        min=0
    ) * (ANNUAL_BORROW / 365)
    borrow_a = torch.as_tensor(a_borrow, dtype=torch.float32, device=device)
    borrow_b = torch.full_like(borrow_a, ANNUAL_BORROW / 252)
    results, checkpoints = {}, {}
    gross, traded = [], []
    train_sr, test_sr = [], []
    start = time.perf_counter()
    for name, (track, architecture, subset) in TRIAL_GRID.items():
        intraday = track == "B"
        design = subset_design(panels, track, subset)
        fits = fit_walk_forward(
            design,
            panels[5 if intraday else 4],
            borrow_b if intraday else borrow_a,
            masks,
            architecture,
            hedged=intraday,
        )
        target_tensor = predict_path(design, fits, architecture, hedged=intraday)
        if metrics is not None and name == "25A-linear-all":
            metrics.update(loss_parity(target_tensor, panels[4], borrow_a))
        targets = target_tensor.cpu().numpy()
        path = replay(dates, marks, targets, entries, intraday=intraday)
        checkpoints[name] = fits.cpu().numpy()
        gross.append(path["returns"][0, FEES.index(0)])
        traded.append(path["turnover"][0, FEES.index(0)])
        train_sr.append(
            [
                [
                    annualized_sharpe(path["returns"][i + 1, FEES.index(bp), fold.train_indices])
                    for i, fold in enumerate(folds)
                ]
                for bp in (5, 10)
            ]
        )
        test_sr.append(
            [
                [
                    annualized_sharpe(path["returns"][i + 1, FEES.index(bp), fold.test_indices])
                    for i, fold in enumerate(folds)
                ]
                for bp in (5, 10)
            ]
        )
        results[name] = {
            "costs": {str(bp): performance(row, 252) for bp, row in zip(FEES, path["returns"][0], strict=True)},
            "turnover_5bp": float(path["turnover"][0, FEES.index(5)].mean() * 252),
            "unfilled_5bp": int(path["unfilled_orders_5bp"][0]),
            "max_asset_diagonal_realized_variance_share": float(
                (v := path["gross_contributions_5bp"][0].var(axis=0)).max() / max(1e-30, v.sum())
            ),
            "positive_folds_5bp": sum(sr is not None and sr > 0 for sr in test_sr[-1][0]),
        }
        print(name, results[name]["costs"]["5"]["sharpe"], flush=True)
    selector = {
        name: stats["costs"]["5"]["sharpe"]
        for name, stats in results.items()
        if stats["costs"]["5"]["sharpe"] is not None
    }
    finalists = {
        track: max((n for n in selector if TRIAL_GRID[n][0] == track), key=selector.__getitem__) for track in ("A", "B")
    }
    selected = max(finalists.values(), key=selector.__getitem__)
    causality = [
        causality_probe(data, high, low, panels, marks, masks, entries, finalists, which, borrow_a, borrow_b)
        for which in ("future", "same_close")
    ]
    tr, te = np.asarray(train_sr, dtype=float), np.asarray(test_sr, dtype=float)
    pbo = {}
    for idx, bp in enumerate((5, 10)):
        valid = np.isfinite(tr[:, idx]).all(axis=0) & np.isfinite(te[:, idx]).all(axis=0)
        result = compute_pbo(tr[:, idx].T[valid], te[:, idx].T[valid], tuple(TRIAL_GRID))
        pbo[str(bp)] = {
            "pbo": result.pbo if valid.all() else None,
            "rankable_folds": int(valid.sum()),
            "conditional_rankable_pbo": result.pbo,
        }
    (output / "study.json").write_text(
        json.dumps(
            {
                "device": torch.cuda.get_device_name() if fused else "CPU diagnostic",
                "torch": torch.__version__,
                "cuda": torch.version.cuda if fused else None,
                "triton": triton.__version__ if fused else None,
                "benchmark": metrics,
                "trials": results,
                "selected": selected,
                "track_finalists": finalists,
                "native_cpcv": pbo,
                "causality": causality,
                "fit_and_replay_seconds": time.perf_counter() - start,
                "peak_cuda_bytes": torch.cuda.max_memory_allocated() if fused else None,
            },
            indent=2,
            allow_nan=False,
        )
        + "\n"
    )
    np.savez_compressed(output / "models.npz", **checkpoints)
    np.savez_compressed(
        output / "folds.npz",
        dates=dates,
        names=list(TRIAL_GRID),
        gross=gross,
        daily_turnover=traded,
        train_sr=tr,
        test_sr=te,
    )


def causality_probe(data, high, low, panels, marks, masks, entries, finalists, shock, borrow_a, borrow_b):
    dates = data["dates"]
    device = str(panels[1].device)
    q = [list(data["symbols"]).index(s) for s in (*STOCKS, HEDGE)]
    # Pivots are in the interior. Probe an actual nonzero fixed-share order on each clock.
    full = {}
    for name in finalists.values():
        track, architecture, subset = TRIAL_GRID[name]
        hedged = track == "B"
        original = subset_design(panels, track, subset)
        borrow = borrow_b if hedged else borrow_a
        labels = panels[5 if hedged else 4]
        fitted = fit_walk_forward(original, labels, borrow, masks[:1], architecture, hedged=hedged)
        targets = predict_path(original, fitted, architecture, hedged=hedged).cpu().numpy()
        candidates = np.flatnonzero(entries & (np.abs(targets[0]).sum(-1) > 0))
        pivot = int(candidates[np.argmin(np.abs(candidates - len(dates) // 2))])
        full[name] = (targets, pivot)
    out = []
    for name, (a, pivot) in full.items():
        track, architecture, subset = TRIAL_GRID[name]
        hedged = track == "B"
        altered = {**data, "close": data["close"].copy()}
        hi, lo = high, low
        scale = np.linspace(0.91, 1.11, len(data["symbols"]), dtype=np.float32)
        if shock == "future":
            altered["close"][pivot + 1 :] *= scale[None, :, None]
            altered["close"][pivot, :, ENTRY + 1 :] *= scale[:, None]
            for field in ("vwap", "volume", "open", "daily_bars"):
                altered[field] = data[field].copy()
            altered["vwap"][pivot + 1 :] *= scale[None, :, None]
            altered["vwap"][pivot, :, ENTRY + 1 :] *= scale[:, None]
            altered["open"][pivot + 1 :] *= scale[None, :]
            volume = altered["volume"][pivot:, :, :]
            perturb = (volume >= 0) & (
                (np.arange(volume.shape[-1]) > ENTRY)[None, None, :] | (np.arange(len(volume)) > 0)[:, None, None]
            )
            volume[perturb] = volume[perturb] // 2
            altered["daily_bars"][pivot + 1 :, ::2, (0, 1, 2, 3, 5)] *= 1.02
            hi = high.copy()
            lo = low.copy()
            hi[pivot + 1 :] *= scale[q]
            lo[pivot + 1 :] *= scale[q]
        elif shock == "same_close":
            altered["close"][pivot, :, ENTRY] *= scale
        else:
            raise ValueError("unknown causality shock")
        changed = make_designs(altered, hi, lo, device=device, fused=device.startswith("cuda"))
        changed_marks = Marks.from_cube(altered["close"][:, q], data["slots"])
        new = subset_design(changed, track, subset)
        new_fit = fit_walk_forward(
            new,
            changed[5 if hedged else 4],
            borrow_b if hedged else borrow_a,
            masks[:1],
            architecture,
            hedged=hedged,
        )
        b = predict_path(new, new_fit, architecture, hedged=hedged).cpu().numpy()
        base = replay(dates, marks, a, entries, intraday=hedged, probe=pivot)
        changed_path = replay(dates, changed_marks, b, entries, intraday=hedged, probe=pivot)
        units = base["probe_orders"]
        delta = max(
            float(np.max(np.abs(base[field] - changed_path[field]))) for field in ("probe_orders", "probe_targets")
        )
        target_equal = (
            a[:, : pivot + 1].tobytes() == b[:, : pivot + 1].tobytes()
            and base["probe_targets"].tobytes() == changed_path["probe_targets"].tobytes()
        )
        orders_equal = units.tobytes() == changed_path["probe_orders"].tobytes()
        pnl_changed = bool(np.any(base["returns"][..., pivot:] != changed_path["returns"][..., pivot:]))
        if not np.array_equal(base["returns"][..., :pivot], changed_path["returns"][..., :pivot]):
            raise RuntimeError(f"historical P&L changed before {name} {shock}")
        if not (target_equal and orders_equal and np.any(units != 0) and pnl_changed):
            raise RuntimeError(f"causality {name} {shock}: targets_equal={target_equal}, unit_delta={delta}")
        out.append(
            {"trial": name, "date": str(dates[pivot]), "bitwise": True, "unit_delta": delta, "pnl_changed": True}
        )
    return {"shock": shock, "tracks": out}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run a separate CPU reproducibility diagnostic, never a CUDA receipt.")
    parser.add_argument("equity", type=Path)
    parser.add_argument("ranges", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(mode=0o700)
    run(args.equity, args.ranges, args.output, device="cpu")
