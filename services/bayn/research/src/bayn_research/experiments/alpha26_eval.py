"""ALPHA-26 development scoring, shared by the local and Colab runners."""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass, replace
from pathlib import Path

import numpy as np
from scipy.stats import rankdata

from bayn_research.kernels.xbrl_factor_ops import FACTORS, blend, iso, portfolio_weights, sector_ranks
from bayn_research.models.xbrl_multifactor_gpu import (
    BORROW,
    EMBARGO,
    FEES,
    MODELS,
    PRIMARY,
    PURGE,
    REBALANCE,
    TRIAL_NAMES,
    Multifactor,
    calibration_schedule,
)
from bayn_research.validation.cpcv import (
    ANNUAL_SESSIONS,
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import OpeningReplay, performance

FIELDS = {"dates", "symbols", "sector", "bars", "baseline", "factors"}
SESSION_COUNT = 2012
STOCK_COUNT = 138
CPCV_TEST_GROUPS = 3


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: np.ndarray
    sector: np.ndarray
    bars: np.ndarray
    baseline: np.ndarray
    factors: np.ndarray

    def engine(self, device: str) -> Multifactor:
        return Multifactor(self.dates, self.bars, self.factors, self.sector, self.baseline, device=device)

    def without(self, excluded: np.ndarray) -> Panel:
        keep = ~np.isin(np.arange(len(self.symbols)), excluded)
        return replace(
            self,
            symbols=self.symbols[keep],
            sector=self.sector[keep],
            bars=self.bars[:, keep],
            factors=self.factors[:, keep],
        )


def load_panel(path: Path, digest: str, cutoff: str) -> Panel:
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("ALPHA-26 development packet SHA-256 mismatch")
        stream.seek(0)
        with np.load(stream, allow_pickle=False) as archive:
            if len(archive.files) != len(FIELDS) or set(archive.files) != FIELDS:
                raise ValueError("Unexpected ALPHA-26 packet members")
            dates = archive["dates"]
            if (
                dates.shape != (SESSION_COUNT,)
                or dates.dtype.kind != "U"
                or dates[0] != "2016-01-04"
                or dates[-1] != cutoff
                or any(iso(day) > iso(cutoff) for day in dates)
                or np.any(dates[1:] <= dates[:-1])
            ):
                raise ValueError("ALPHA-26 requires the complete, ordered development calendar")
            panel = Panel(**dict(archive))
    symbols, sectors = panel.symbols, panel.sector
    if (
        symbols.shape != (STOCK_COUNT,)
        or symbols.dtype.kind != "U"
        or np.any(symbols[1:] <= symbols[:-1])
        or sectors.shape != symbols.shape
        or sectors.dtype.kind != "U"
        or len(set(sectors)) != 11
        or panel.bars.shape != (SESSION_COUNT, STOCK_COUNT, 4)
        or panel.factors.shape != (SESSION_COUNT, STOCK_COUNT, len(FACTORS))
        or panel.baseline.shape != (SESSION_COUNT, 2)
        or any(
            array.dtype != np.float64 or np.isinf(array).any() for array in (panel.bars, panel.factors, panel.baseline)
        )
        or not np.isfinite(panel.baseline).all()
        or (panel.baseline <= -1).any()
        or not np.any(np.isfinite(panel.factors), axis=(0, 2)).all()
    ):
        raise ValueError("ALPHA-26 requires 138 uniquely ordered stocks, 11 sectors and valid price and feature arrays")
    return panel


def replay(panel: Panel, weights, events, *, details=False, costs=FEES):
    return OpeningReplay(panel.dates, panel.bars).run(
        weights,
        costs,
        annual_borrow=BORROW,
        long_only=None,
        rebalance_mask=events,
        defer_unquoted=True,
        contribution_fee=5 if details else None,
        record_order_units=details,
    )


def cost_metrics(path, baseline) -> dict:
    return {
        str(fee): {
            **performance(r, ANNUAL_SESSIONS),
            "rho_b0": pearson_corr(r, baseline[:, 0]),
            "rho_macro_v3": pearson_corr(r, baseline[:, 1]),
            "annual_log_lift": float(
                ANNUAL_SESSIONS * np.mean(np.log1p(blend(r, baseline.mean(axis=1))) - np.log1p(baseline.mean(axis=1)))
            ),
            "annual_one_way_turnover": float(path.turnover[i].mean() * ANNUAL_SESSIONS / 2),
            "annual_borrow_drag": float(path.borrow[i].mean() * ANNUAL_SESSIONS),
            "stale_holding_days": int(path.stale_holding_days[i].sum()),
        }
        for i, (fee, r) in enumerate(zip(FEES, path.returns, strict=True))
    }


def audit_orders(panel: Panel, full: dict, device: str) -> list[dict]:
    fee_index = FEES.index(5)
    orders = (np.any(path.order_units[fee_index] != 0, axis=1) for _, _, path in full.values())
    all_trade = np.flatnonzero(np.logical_and.reduce(list(orders)))
    if not len(all_trade):
        raise ValueError("Causality audit needs an actual order from each trial on the audit session")
    pivot = int(min(all_trade, key=lambda t: abs(t - len(panel.dates) // 2)))
    rng = np.random.default_rng(26)
    future = panel.bars.copy()
    tail = future[pivot + 1 :]
    scale = rng.uniform(0.55, 1.60, tail.shape[:2])
    tail *= scale[..., None]
    tail[..., 3] *= rng.uniform(0.83, 1.17, scale.shape)
    tail[..., 1] = np.maximum(tail[..., 1], tail[..., 3])
    tail[..., 2] = np.minimum(tail[..., 2], tail[..., 3])
    delayed = panel.factors.copy()
    delayed[pivot + 1 :] *= -1
    base = panel.baseline.copy()
    base[pivot + 1 :] *= 0.5
    close = panel.bars.copy()
    _, high, low, mark = close[pivot].T
    close[pivot, :, 3] = np.where(high - mark > mark - low, high, low)
    probes = (
        ("future-bars-facts-and-baseline", replace(panel, bars=future, factors=delayed, baseline=base), pivot + 1),
        ("same-bar-close", replace(panel, bars=close), pivot),
    )
    results = []
    train = np.ones(len(panel.dates), dtype=bool)
    for label, altered, targets_through in probes:
        engine = altered.engine(device)
        for name, (reference, events, path) in full.items():
            w, m = engine.build(name, train)
            p = replay(altered, w, m, details=True)
            prior_orders, new_orders = path.order_units[:, : pivot + 1], p.order_units[:, : pivot + 1]
            share_error = float(np.max(np.abs(prior_orders - new_orders)))
            target_error = float(np.abs(reference[:targets_through] - w[:targets_through]).max())
            return_move = float(np.abs(path.returns - p.returns).max())
            if (
                prior_orders.tobytes() != new_orders.tobytes()
                or reference[:targets_through].tobytes() != w[:targets_through].tobytes()
                or events[:targets_through].tobytes() != m[:targets_through].tobytes()
                or share_error >= 1e-12
                or return_move <= 1e-12
            ):
                raise ValueError(
                    f"{name}: failed {label} audit at {panel.dates[pivot]} (shares {share_error}, "
                    f"weights {target_error}, replay {return_move})"
                )
            results.append(
                {
                    "trial": name,
                    "shock": label,
                    "execution_date": str(panel.dates[pivot]),
                    "max_order_error": share_error,
                    "max_target_error": target_error,
                    "max_return_change": return_move,
                    "bitwise_equal": True,
                }
            )
    return results


def factor_diagnostics(panel: Panel, engine: Multifactor, train) -> dict:
    signal = calibration_schedule(train).signal
    opening = panel.bars[..., 0]
    entry, exit_price = opening[signal + 1], opening[signal + REBALANCE + 1]
    label = np.divide(exit_price, entry, out=np.full_like(entry, np.nan), where=np.isfinite(entry)) - 1
    ranked = sector_ranks(panel.factors, panel.sector)
    outcome = sector_ranks(label[..., None], panel.sector)[..., 0]
    results = {}
    for j, name in enumerate(FACTORS):
        rank = ranked[..., j]
        ic = []
        for x, y in zip(rank[signal], outcome, strict=True):
            valid = np.isfinite(x) & np.isfinite(y)
            if valid.sum() >= 10:
                u, v = rankdata(x[valid]), rankdata(y[valid])
                if u.std() > 0 and v.std() > 0:
                    ic.append(pearson_corr(u, v))
        w = portfolio_weights(engine.tensor(rank), engine.inv_vol, engine.membership).cpu().numpy()
        path = replay(panel, w, engine.events, costs=(5,))
        results[name] = {
            "observations": int(np.isfinite(panel.factors[..., j]).sum()),
            "names": int(np.any(np.isfinite(panel.factors[..., j]), axis=0).sum()),
            "rank_ic": float(np.mean(ic)) if ic else None,
            "rank_ic_sessions": len(ic),
            "sharpe_5bp": annualized_sharpe(path.returns[0]),
        }
    return results


def score(panel: Panel, device: str) -> tuple[dict, dict]:
    import torch

    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("ALPHA-26 requires a real CUDA GPU for the registered run")
    if device not in {"cpu", "cuda"}:
        raise ValueError("expected cpu or cuda")
    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()
    started = time.perf_counter()
    fit_seconds = 0.0
    engine = panel.engine(device)
    train = np.ones(len(panel.dates), dtype=bool)
    windows = generate_cpcv_splits(
        len(train), k_test_groups=CPCV_TEST_GROUPS, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )
    metrics, checkpoints, full = {}, {}, {}
    train_sharpes = np.full((len(FEES), len(windows), len(TRIAL_NAMES)), np.nan)
    test_sharpes = np.full_like(train_sharpes, np.nan)
    full_sharpes = np.full((len(FEES), len(TRIAL_NAMES)), np.nan)

    def build(model, instance, mask):
        nonlocal fit_seconds
        begin = time.perf_counter()
        ref = instance.build(model, mask, keep_parameters=True)
        # build copies the weights and parameters to host, so timing ends after CUDA work.
        if model in MODELS:
            fit_seconds += time.perf_counter() - begin
        return ref

    for t, trial in enumerate(TRIAL_NAMES):
        w, m, fit = build(trial, engine, train)
        reference = replay(panel, w, m, details=True)
        full[trial] = (w, m, reference)
        full_surface = cost_metrics(reference, panel.baseline)
        full_sharpes[:, t] = [full_surface[str(bp)]["sharpe"] for bp in FEES]
        trials_fold = []
        if fit is not None:
            checkpoints[trial] = {"full": fit, "folds": {}}
        for i, fold in enumerate(windows):
            mask = np.zeros_like(train)
            mask[fold.train_indices] = True
            if fit is None:
                path = reference
            else:
                wf, mf, cf = build(trial, engine, mask)
                checkpoints[trial]["folds"][str(fold.split_id)] = cf
                path = replay(panel, wf, mf)
            values = {}
            for c, (bp, series) in enumerate(zip(FEES, path.returns, strict=True)):
                train_sharpes[c, i, t] = annualized_sharpe(series[fold.train_indices])
                test_sharpes[c, i, t] = annualized_sharpe(series[fold.test_indices])
                # Keep all split estimates and the exact ex-incumbent lift, not just the winner.
                ds = fold.test_indices
                incumbent = panel.baseline[ds].mean(axis=1)
                values[str(bp)] = {
                    "train_sharpe": float(train_sharpes[c, i, t]),
                    "test_sharpe": float(test_sharpes[c, i, t]),
                    "test_annual_log_lift": float(
                        ANNUAL_SESSIONS * (np.log1p(blend(series[ds], incumbent)) - np.log1p(incumbent)).mean()
                    ),
                }
            trials_fold.append({"split_id": fold.split_id, "test_groups": list(fold.test_groups), "costs": values})
        top = np.argsort(-(reference.gross_contributions**2).mean(axis=0), kind="stable")[:3]
        stress = {}
        for k in (1, 3):
            drop = top[:k]
            reduced = panel.without(drop)
            stress_engine = reduced.engine(device)
            ws, ms, _ = build(trial, stress_engine, train)
            stress[f"ex_top_{k}"] = {
                "excluded": panel.symbols[drop].tolist(),
                "cost_surface": cost_metrics(replay(reduced, ws, ms), panel.baseline),
            }
        metrics[trial] = {
            "cost_surface": full_surface,
            "folds": trials_fold,
            "stress": stress,
            "returns_0bp_after_borrow": reference.returns[FEES.index(0)].tolist(),
            "turnover_0bp": reference.turnover[FEES.index(0)].tolist(),
            "returns_5bp_net": reference.returns[FEES.index(5)].tolist(),
            "ever_targeted": int(np.any(w != 0, axis=0).sum()),
        }

    if not all(np.isfinite(a).all() for a in (train_sharpes, test_sharpes, full_sharpes)):
        raise ValueError("Every trial/split/cost needs a finite Sharpe; do not drop unsuccessful rows")
    pbo = {}
    for c, fee in enumerate(FEES):
        winner = compute_pbo(train_sharpes[c], test_sharpes[c], TRIAL_NAMES)
        pbo[str(fee)] = winner.pbo
        var_scale = float(np.std(full_sharpes[c] / np.sqrt(ANNUAL_SESSIONS), ddof=1))
        for t, trial in enumerate(TRIAL_NAMES):
            dsr, _ = deflated_sharpe_ratio(full[trial][2].returns[c], len(TRIAL_NAMES), var_scale)
            metrics[trial].setdefault("cpcv", {})[str(fee)] = {
                "positive_splits": int((test_sharpes[c, :, t] > 0).sum()),
                "median_test_sharpe": float(np.median(test_sharpes[c, :, t])),
                "dsr": dsr,
            }
    causality = audit_orders(panel, full, device)
    diagnostics = factor_diagnostics(panel, engine, train)
    report = {
        "schema": "bayn.alpha26.gpu-evaluation.v1",
        "dates": [str(panel.dates[0]), str(panel.dates[-1])],
        "sessions": len(panel.dates),
        "symbols": panel.symbols.tolist(),
        "registered_primary": PRIMARY,
        "training": {
            "rebalance": REBALANCE,
            "purge": PURGE,
            "embargo": EMBARGO,
            "test_groups": CPCV_TEST_GROUPS,
            "splits": len(windows),
        },
        "pbo": pbo,
        "trials": metrics,
        "causality": causality,
        "factor_diagnostics": diagnostics,
        "compute": {
            "accelerator": torch.cuda.get_device_name() if device == "cuda" else "CPU",
            "torch": torch.__version__,
            "device": device,
            "cuda": torch.version.cuda if device == "cuda" else None,
            "fit_and_predict_seconds": fit_seconds,
            "elapsed_seconds": time.perf_counter() - started,
            "peak_cuda_allocated_bytes": torch.cuda.max_memory_allocated() if device == "cuda" else None,
        },
        "sealed_looks": 0,
    }
    return report, {"checkpoints": checkpoints, "feature_summary": diagnostics}
