"""ALPHA-34's frozen trial grid and canonical, stateless strategy builders."""

from itertools import product
from pathlib import Path
from time import perf_counter

import numpy as np
import torch

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS, SYMBOLS, Panel, check_sessions
from bayn_research.kernels.bab_semibeta_ops import (
    FEATURE_NAMES,
    FIRST_SIGNAL,
    MAX_VARIANCE_SHARE,
    Features,
    portfolio_aims,
    risk_shares,
    rolling_features,
)
from bayn_research.validation.cpcv import (
    ANNUAL_SESSIONS,
    compute_pbo,
    generate_cpcv_splits,
)
from bayn_research.validation.portfolio import OpeningReplay, performance

SIGNALS = ("bab_fp", "semibeta_asym", "bab_semibeta_skew")
CADENCES = (21, 63)
NEUTRALITIES = ("beta_only", "sector_and_beta")
GRID = {
    f"{signal}-R{cadence}-{neutrality}": (signal, cadence, neutrality)
    for signal, cadence, neutrality in product(SIGNALS, CADENCES, NEUTRALITIES)
}
PRIMARY = "bab_semibeta_skew-R63-sector_and_beta"
HYPOTHESIS = "Low-beta, downside-vs-upside semibeta and anti-lottery equity ranks add net log growth to B0 + Macro V3."
COSTS = (0, 2, 5, 10, 15)
BORROW = 0.005
TEST_GROUPS, PURGE, EMBARGO = 3, 20, 5


def period_mask(size: int, cadence: int) -> np.ndarray:
    rows = np.arange(size) - FIRST_SIGNAL
    return (rows >= 0) & (rows % cadence == 0)


def device_aims(features: Features) -> dict[str, torch.Tensor]:
    return {
        "beta_only": portfolio_aims(features),
        "sector_and_beta": portfolio_aims(features, sector_columns=tuple(SECTOR_COLUMNS.values())),
    }


def target(aims: dict, label: str):
    signal, _, neutrality = GRID[label]
    return aims[neutrality][..., SIGNALS.index(signal)]


def _builders() -> dict:
    reference = None
    reference_aims = None

    def strategy(label):
        def build(dates, symbols, bars, _train_mask):
            nonlocal reference, reference_aims
            if tuple(symbols) != SYMBOLS:
                raise ValueError("ALPHA-34 requires the exact equity-only stock, SPY and SHY columns")
            if bars is not reference:
                check_sessions(dates)
                torch.set_num_threads(2)
                closes = torch.from_numpy(np.array(bars[..., 3], copy=True, order="C"))
                aims = {name: w.numpy() for name, w in device_aims(rolling_features(closes)).items()}
                if reference is None and not bars.flags.writeable and not dates.flags.writeable:
                    reference, reference_aims = bars, aims
            else:
                aims = reference_aims
            # No fitted parameters or labels. A perturbed panel never hits the read-only reference cache.
            return target(aims, label), period_mask(len(dates), GRID[label][1])

        return build

    return {label: strategy(label) for label in GRID}


TRIALS = _builders()


def replay(tape: OpeningReplay, weights: np.ndarray, mask: np.ndarray, costs=COSTS, *, orders=False):
    return tape.run(
        weights,
        costs,
        annual_borrow=BORROW,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=orders,
    )


def fold_sharpes(returns: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """Score all fixed paths on the same twenty chronological purged/embargoed splits."""
    splits = generate_cpcv_splits(
        returns.shape[-1], k_test_groups=TEST_GROUPS, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )

    def scores(field: str):
        out = []
        for split in splits:
            indices = torch.as_tensor(getattr(split, field), device=returns.device)
            rows = returns.index_select(-1, indices)
            out.append((ANNUAL_SESSIONS**0.5) * rows.mean(-1) / rows.std(-1, correction=1))
        return torch.stack(out, dim=1)

    return scores("train_indices"), scores("test_indices")


def _constraints(features: Features, aims: dict[str, torch.Tensor]) -> dict:
    beta = features.values[..., 0].nan_to_num(nan=0, posinf=0, neginf=0)[..., None]
    net_beta = max(float((w[:, :-2] * beta).sum(1).abs().amax()) for w in aims.values())
    gross = max(float(w.abs().sum(1).amax()) for w in aims.values())
    variance = max(float(risk_shares(w, features).amax()) for w in aims.values())
    sector_net = max(
        float(aims["sector_and_beta"][:, list(columns)].sum(1).abs().amax()) for columns in SECTOR_COLUMNS.values()
    )
    if net_beta >= 1e-12 or gross > 1 + 1e-12 or variance > MAX_VARIANCE_SHARE or sector_net >= 1e-12:
        raise ValueError("ALPHA-34 target violates beta, gross, concentration or sector bounds")
    if any(w[:, -2].count_nonzero().item() for w in aims.values()):
        raise ValueError("SPY is a reference, not a tradable position")
    used = torch.stack([w[:, :-2].ne(0).any(dim=(0, 2)) for w in aims.values()]).any(0)
    return {
        "maximum_abs_target_beta": net_beta,
        "maximum_target_gross": gross,
        "maximum_diagonal_variance_share": variance,
        "maximum_abs_sector_net": sector_net,
        "stocks_ever_targeted": int(used.sum()),
    }


def _timed_kernels(close: torch.Tensor) -> tuple[Features, dict, float]:
    def calculate():
        features = rolling_features(close)
        return features, device_aims(features)

    def synchronize():
        if close.is_cuda:
            torch.cuda.synchronize(close.device)

    calculate()  # Exclude cold CUDA setup and warm both implementations on the same panel.
    synchronize()
    start = perf_counter()
    features, aims = calculate()
    synchronize()
    return features, aims, perf_counter() - start


def _compare(first: np.ndarray, second: np.ndarray, *, atol: float) -> float:
    if first.shape != second.shape or not np.array_equal(np.isfinite(first), np.isfinite(second)):
        raise ValueError("CPU/CUDA missing masks or shapes differ")
    finite = np.isfinite(first)
    np.testing.assert_allclose(first[finite], second[finite], atol=atol, rtol=0)
    return float(np.max(np.abs(first[finite] - second[finite]), initial=0))


def evaluate_cuda(panel: Panel, checkpoint: Path) -> dict:
    """Run the real dev panel on CUDA and compare every target and split with PyTorch CPU."""
    if not torch.cuda.is_available():
        raise ValueError("ALPHA-34 requires a live Colab CUDA runtime")
    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    cpu_input = torch.from_numpy(np.ascontiguousarray(panel.marks[..., 1]))
    tape = OpeningReplay(panel.dates, panel.opening_replay_bars())
    gpu_features, gpu_aims, gpu_seconds = _timed_kernels(cpu_input.cuda())
    cpu_features, cpu_aims, cpu_seconds = _timed_kernels(cpu_input)
    features_delta = {
        key: _compare(gpu_features.values[..., i].cpu().numpy(), cpu_features.values[..., i].numpy(), atol=1e-9)
        for i, key in enumerate(FEATURE_NAMES)
    }
    features_delta["cash_volatility"] = _compare(
        gpu_features.cash_volatility.cpu().numpy(), cpu_features.cash_volatility.numpy(), atol=1e-12
    )
    gpu_diagnostics = _constraints(gpu_features, gpu_aims)
    if gpu_diagnostics["stocks_ever_targeted"] != len(STOCKS):
        raise ValueError("not all 138 stocks participated in the tested universe")
    gpu = {name: w.cpu().numpy() for name, w in gpu_aims.items()}
    cpu = {name: w.numpy() for name, w in cpu_aims.items()}
    weight_delta = max(_compare(gpu[name], cpu[name], atol=1e-11) for name in gpu)
    labels = sorted(GRID)
    masks = {label: period_mask(len(panel.dates), GRID[label][1]) for label in labels}
    paths = [replay(tape, target(gpu, label), masks[label]) for label in labels]
    reference = [replay(tape, target(cpu, label), masks[label]) for label in labels]
    returns = np.stack([path.returns for path in paths], axis=1)
    cpu_returns = np.stack([path.returns for path in reference], axis=1)
    fee_indices = [COSTS.index(bp) for bp in (5, 10)]
    train, test = (v.cpu().numpy() for v in fold_sharpes(torch.as_tensor(returns[fee_indices], device="cuda")))
    cpu_train, cpu_test = (v.numpy() for v in fold_sharpes(torch.from_numpy(cpu_returns[fee_indices])))
    parity = {
        "max_feature_abs_error": features_delta,
        "max_weight_abs_error": weight_delta,
        "max_daily_return_abs_error": _compare(returns, cpu_returns, atol=1e-11),
        "max_fold_sharpe_abs_error": max(_compare(train, cpu_train, atol=1e-9), _compare(test, cpu_test, atol=1e-9)),
    }

    def summary(path):
        return {
            "sharpe": {
                str(bp): performance(row, ANNUAL_SESSIONS)["sharpe"]
                for bp, row in zip(COSTS, path.returns, strict=True)
            },
            "one_way_turnover_5bp": float(path.turnover[COSTS.index(5)].mean() * ANNUAL_SESSIONS / 2),
            "stale_holding_sessions_5bp": int(path.stale_holding_days[COSTS.index(5)].sum()),
        }

    sectors = tuple(SECTOR_COLUMNS.values())
    signal, cadence, _ = GRID[PRIMARY]
    signal_idx = SIGNALS.index(signal)
    held_out = {}
    for name, columns in SECTOR_COLUMNS.items():
        perturb = portfolio_aims(gpu_features, sector_columns=sectors, exclude=columns)[:, :, signal_idx]
        check = portfolio_aims(cpu_features, sector_columns=sectors, exclude=columns)[:, :, signal_idx].numpy()
        weights = perturb.cpu().numpy()
        if np.count_nonzero(weights[:, list(columns)]):
            raise ValueError(f"left-out sector {name} appears in the shadow targets")
        _compare(weights, check, atol=1e-11)
        held_out[name] = summary(replay(tape, weights, masks[PRIMARY]))

    rows = np.flatnonzero(masks[PRIMARY][:-1])
    samples = rows[[0, len(rows) // 2, -1]]
    selected = labels.index(PRIMARY)
    with checkpoint.open("xb") as handle:
        np.savez_compressed(
            handle,
            dates=panel.dates,
            symbols=np.asarray(SYMBOLS),
            trade_signal_rows=rows,
            target_weights=target(gpu, PRIMARY)[rows],
            signal_sample_rows=samples,
            signal_features=gpu_features.values[samples].cpu().numpy(),
            primary_returns_5bp=returns[COSTS.index(5), selected],
            trial_train_sharpes=train,
            trial_test_sharpes=test,
            trial_ids=np.asarray(labels),
        )
    return {
        "device": torch.cuda.get_device_name(),
        "torch": str(torch.__version__),
        "cuda": torch.version.cuda,
        "cpu_threads": torch.get_num_threads(),
        "sessions": len(panel.dates),
        "max_date": str(panel.dates[-1]),
        "primary": PRIMARY,
        "phase_period": cadence,
        "timing": {"cuda_seconds": gpu_seconds, "cpu_seconds": cpu_seconds, "speedup": cpu_seconds / gpu_seconds},
        "parity": parity,
        "constraints": gpu_diagnostics,
        "trials": dict(zip(labels, (summary(path) for path in paths), strict=True)),
        "cpcv": {
            str(bp): {
                "folds": train.shape[1],
                "pbo": compute_pbo(train[c], test[c], labels).pbo,
                "selected_test_sharpe": test[c, :, selected].tolist(),
            }
            for c, bp in enumerate((5, 10))
        },
        "leave_one_sector_out": held_out,
        "sealed_looks": 0,
    }
