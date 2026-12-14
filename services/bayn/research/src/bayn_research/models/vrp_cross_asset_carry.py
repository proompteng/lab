"""ALPHA-17 offline study. Close-t signals first trade at close t+1."""

from __future__ import annotations

import hashlib
import json
import math
import os
from collections.abc import Callable
from dataclasses import asdict, dataclass
from itertools import product
from pathlib import Path
from time import perf_counter
from typing import Any, Literal

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.kernels.regime_ops import BatchedCpcvResult, batched_cpcv_portfolio_eval
from bayn_research.validation.cpcv import CpcvSplit, annualized_sharpe, generate_cpcv_splits

DEV = ("2016-01-04", "2023-12-29", 2012)
SEALED = ("2024-01-02", "2026-11-25", 729)
SYMBOLS = (
    "VIXM",
    "VIXY",
    "SVXY",
    "SHY",
    "IEF",
    "TLT",
    "TIP",
    "HYG",
    "LQD",
    "GLD",
    "SLV",
    "DBC",
    "USO",
    "UUP",
    "FXE",
    "FXY",
    "SPY",
    "QQQ",
    "IWM",
    "EFA",
    "EEM",
    "VNQ",
)
CBOE = ("VIX", "VIX9D", "VIX3M", "SKEW")
FRED = ("T10Y2Y", "T10Y3M", "BAA10Y", "DTB3")
INDEX = {symbol: i for i, symbol in enumerate(SYMBOLS)}
COSTS = (2, 5, 10, 15, 25)
CPCV = dict(n_groups=6, k_test_groups=3, purge_sessions=20, embargo_sessions=5)
CRISES = {"volmageddon": ("2018-02-01", "2018-02-28"), "covid": ("2020-02-19", "2020-03-31")}
SVXY_HALF_INVERSE = np.datetime64("2018-02-27")
RISK_WINDOW = 63
OLS_WINDOW = 126
BLEND_WEIGHT = 0.25
SEALED_LOCK = Path(__file__).resolve().parents[3] / ".work" / "alpha17-sealed.lock"


@dataclass(frozen=True)
class Config:
    family: Literal["calendar", "inverse", "cross_asset", "blended"]
    cadence: int
    backwardation: float
    safe_haven: Literal["SHY", "TLT", "GLD"]
    sizing_power: Literal[1, 2]

    @property
    def sha256(self) -> str:
        return hashlib.sha256(canonical_json_dumps(asdict(self)).encode()).hexdigest()


# The complete search family, including invalid/losing candidates, counts toward DSR and PBO.
GRID = (
    *(
        Config("calendar", cadence, threshold, haven, power)
        for cadence, threshold, haven, power in product((10, 21), (1.0, 1.05), ("SHY", "TLT", "GLD"), (1, 2))
    ),
    *(
        Config("inverse", cadence, threshold, haven, power)
        for cadence, threshold, haven, power in product((10, 21), (1.0, 1.05), ("SHY", "TLT"), (1, 2))
    ),
    *(Config("cross_asset", cadence, 1.0, "SHY", power) for cadence, power in product((10, 21), (1, 2))),
    *(
        Config("blended", cadence, threshold, haven, power)
        for cadence, threshold, haven, power in product((10, 21), (1.0, 1.05), ("SHY", "GLD"), (1, 2))
    ),
)


@dataclass(frozen=True)
class Tape:
    dates: np.ndarray
    closes: np.ndarray  # adjusted, ordered by SYMBOLS
    cboe: np.ndarray  # closing index levels, ordered by CBOE
    fred: np.ndarray  # observations on session date, ordered by FRED; NaN is unpublished
    baseline: np.ndarray  # (session, cost 5/10, B0/Macro V3), exact replay returns

    @classmethod
    def load(cls, path: Path) -> Tape:
        with np.load(path, allow_pickle=False) as data:
            return cls(**{name: data[name] for name in cls.__dataclass_fields__})

    def __post_init__(self) -> None:
        n = len(self.dates)
        if (
            self.dates.dtype != np.dtype("datetime64[D]")
            or self.dates.shape != (n,)
            or n == 0
            or np.isnat(self.dates).any()
            or (np.diff(self.dates) <= np.timedelta64(0, "D")).any()
        ):
            raise ValueError("Session dates must be unique, strictly increasing datetime64[D]")
        for name, panel, shape in (
            ("adjusted ETF closes", self.closes, (n, len(SYMBOLS))),
            ("Cboe", self.cboe, (n, len(CBOE))),
            ("FRED", self.fred, (n, len(FRED))),
            ("baseline", self.baseline, (n, 2, 2)),
        ):
            if panel.shape != shape or not np.issubdtype(panel.dtype, np.floating):
                raise ValueError(f"{name}: expected a floating-point panel of shape {shape}")
            if np.isinf(panel).any() or (name != "FRED" and np.isnan(panel).any()):
                raise ValueError(f"{name}: unexpected non-finite value")
        if (self.closes <= 0).any() or (self.cboe <= 0).any() or (self.baseline <= -1).any():
            raise ValueError("ETF closes and Cboe levels must be positive and baseline returns must exceed -100%")

    def asset_returns(self) -> np.ndarray:
        return np.vstack((np.zeros(len(SYMBOLS)), self.closes[1:] / self.closes[:-1] - 1))

    @property
    def sha256(self) -> str:
        digest = hashlib.sha256(self.dates.astype("<i8").tobytes())
        for panel in (self.closes, self.cboe, self.fred, self.baseline):
            digest.update(panel.astype("<f8").tobytes())
        return digest.hexdigest()


def require_dev(tape: Tape) -> None:
    if tape.dates[-1] > np.datetime64(DEV[1]):
        raise ValueError(f"Post-dev date refused before device transfer: {tape.dates[-1]}")
    _require_boundary(tape, DEV)
    if round(annualized_sharpe(_blend(tape.baseline[:, 0], (0.5, 0.5), 5)) or 0.0, 3) != 1.042:
        raise ValueError("Development 50/50 B0 + Macro V3 did not reproduce the registered 5 bp Sharpe")


def _require_boundary(tape: Tape, expected: tuple[str, str, int]) -> None:
    observed = (str(tape.dates[0]), str(tape.dates[-1]), len(tape.dates))
    if observed != expected:
        raise ValueError(f"Unexpected evaluation calendar {observed}; expected {expected}")


def vol_features(spy_closes: np.ndarray, cboe: np.ndarray, *, device: Literal["cpu", "cuda"] = "cpu") -> np.ndarray:
    """Trailing SPY RV and the option-implied curve. Same equations on NumPy and PyTorch/CUDA."""
    if len(spy_closes) < 22:
        raise ValueError("VRP needs at least 22 SPY closes")
    if device == "cuda":
        import torch

        x = torch.as_tensor(spy_closes.copy(), device="cuda", dtype=torch.float64)
        vix, vix9d, vix3m, skew = torch.as_tensor(cboe, device="cuda", dtype=torch.float64).T
        windows = torch.diff(torch.log(x)).unfold(0, 21, 1)
        rv = torch.cat((x.new_full((21,), math.nan), (252 * windows.square().mean(dim=1)).sqrt() * 100))
        return torch.stack(((vix3m - vix) / vix, (vix - vix9d) / vix, vix - rv, skew, vix / vix3m), dim=1).cpu().numpy()
    vix, vix9d, vix3m, skew = cboe.T
    windows = sliding_window_view(np.diff(np.log(spy_closes)), 21)
    rv = np.r_[np.full(21, np.nan), np.sqrt(252 * (windows**2).mean(axis=1)) * 100]
    return np.column_stack(((vix3m - vix) / vix, (vix - vix9d) / vix, vix - rv, skew, vix / vix3m))


def _lag_fred(fred: np.ndarray) -> np.ndarray:
    # Use the last finite observation at least one trading session old. Expired data disables
    # the rates/credit/FX component instead of fabricating a zero yield or using the next print.
    indexes = np.arange(len(fred))[:, None]
    last = np.maximum.accumulate(np.where(np.isfinite(fred), indexes, -1), axis=0)
    lagged = np.full_like(fred, np.nan)
    lagged[1:] = np.where(
        (last[:-1] >= 0) & (indexes[1:] - last[:-1] <= 5),
        np.take_along_axis(fred, last[:-1].clip(min=0), axis=0),
        np.nan,
    )
    return lagged


def _basket(**legs: float) -> np.ndarray:
    result = np.zeros(len(SYMBOLS))
    for symbol, coefficient in legs.items():
        result[INDEX[symbol]] = coefficient
    return result


def _risk_scale(vol: np.ndarray, target: float, power: int) -> np.ndarray:
    return np.minimum(1.0, (target / np.maximum(vol, target)) ** power)


def _factor_hedge(positions: np.ndarray, exposures: np.ndarray) -> np.ndarray:
    """Cancel estimated factor betas with actual SPY, IEF and GLD positions."""
    anchors = [INDEX[s] for s in ("SPY", "IEF", "GLD")]
    matrix = exposures[:, anchors]
    if np.linalg.cond(matrix) > 30:
        return np.zeros_like(positions)
    adjusted = positions.copy()
    adjusted[anchors] -= np.linalg.pinv(matrix, rcond=1e-10) @ (exposures @ positions)
    return adjusted


def _cross_asset(tape: Tape, returns: np.ndarray) -> dict[int, np.ndarray]:
    rates = _lag_fred(tape.fred)
    baskets = np.stack(
        (
            _basket(TLT=1, IEF=-0.5, SHY=-0.5),
            _basket(TIP=1, IEF=-1),
            _basket(HYG=0.5, LQD=0.5),  # The IEF hedge ratio below is fitted before trading.
            _basket(GLD=0.5, SLV=-0.5, DBC=0.5, USO=-0.5),
            _basket(UUP=1, FXE=-0.5, FXY=-0.5),
            _basket(EFA=0.5, EEM=0.5, SPY=-1),
            _basket(IWM=0.5, VNQ=0.5, QQQ=-1),
        )
    )
    outputs = {power: np.zeros_like(returns) for power in (1, 2)}
    for t in range(OLS_WINDOW, len(returns)):
        history = returns[t - OLS_WINDOW + 1 : t + 1]
        factors = np.column_stack((history[:, INDEX["SPY"]], tape.baseline[t - OLS_WINDOW + 1 : t + 1, 0, 1]))
        factors -= factors.mean(axis=0)
        scale = factors.std(axis=0)
        if (scale < 1e-8).any():
            continue
        factors /= scale
        exposures, _, rank, _ = np.linalg.lstsq(factors, history - history.mean(axis=0), rcond=1e-10)
        if rank != 2:
            continue
        recent = history[-RISK_WINDOW:]
        treasury = recent[:, INDEX["IEF"]].copy()
        treasury -= treasury.mean()
        credit = recent @ baskets[2]
        denominator = treasury @ treasury
        if denominator <= 1e-12:
            continue
        legs = baskets.copy()
        legs[2, INDEX["IEF"]] = -np.clip(treasury @ (credit - credit.mean()) / denominator, 0, 2)
        ten_two, ten_three_month, baa, bill = rates[t]
        scores = np.array(
            [
                (ten_two + ten_three_month) / 3,
                (ten_three_month - ten_two) / 0.75,
                baa / 4,
                1,
                bill / 4,
                1,
                1,
            ]
        )
        scores = np.clip(np.where(np.isfinite(scores), scores, 0.0), -1, 1)
        forecast = (recent @ legs.T).std(axis=0, ddof=1) * math.sqrt(252)
        for power, out in outputs.items():
            raw = (scores * _risk_scale(forecast, 0.04, power)) @ legs / len(legs)
            hedged = _factor_hedge(raw, exposures)
            # A common scalar retains the ex-ante hedge without creating a new exposure.
            out[t] = hedged * min(1.0, 0.70 / max(0.70, np.abs(hedged).sum()))
    return outputs


def _vol_targets(
    tape: Tape, returns: np.ndarray, features: np.ndarray, config: Config
) -> tuple[np.ndarray, np.ndarray]:
    far, near, gap, skew, inversion = features.T
    backward = inversion > config.backwardation
    carry = (far > 0) & (near > 0) & (gap > 0) & ~backward
    state = np.select((backward, carry), (-1, 1), default=0)
    strength = np.clip(
        0.45 * far / 0.12 + 0.30 * near / 0.15 + 0.25 * np.nan_to_num(gap) / 8,
        0,
        1,
    ) * (1 - 0.5 * np.clip((skew - 120) / 35, 0, 1))
    # Front-month volatility is the sizing reference for both implementations.
    window = sliding_window_view(returns[1:, INDEX["VIXY"]], 21)
    risk = np.r_[np.zeros(21), _risk_scale(window.std(axis=1, ddof=1) * math.sqrt(252), 0.40, config.sizing_power)]
    risk_off = (0.04 + 0.08 * np.clip((inversion - config.backwardation) / 0.20, 0, 1)) * risk
    weights = np.zeros_like(returns)
    weights[:, INDEX[config.safe_haven]] = np.where(np.arange(len(returns)) >= 21, 0.40, 0)
    if config.family == "inverse":
        # SVXY was -1x through the Feb 27 close. Cap shares of NAV at half the
        # post-change allowance before that close; always retain actual ETF returns.
        exposure = np.where(tape.dates < SVXY_HALF_INVERSE, 0.5, 1.0)
        weights[:, INDEX["SVXY"]] = np.where(carry, 0.20 * strength * risk * exposure, 0)
        weights[:, INDEX["VIXM"]] = np.where(backward, risk_off, 0)
    else:
        weights[:, INDEX["VIXY"]] = np.where(backward, risk_off, np.where(carry, -0.12 * strength * risk, 0))
        weights[:, INDEX["VIXM"]] = np.where(carry, 0.16 * strength * risk, 0)
    return weights, state


def _execution(
    tape: Tape,
    returns: np.ndarray,
    features: np.ndarray,
    cross: dict[int, np.ndarray],
    configs: tuple[Config, ...],
    *,
    extra_lag: int = 0,
    midpoint: bool = False,
) -> tuple[np.ndarray, np.ndarray]:
    targets, orders = [], []
    for config in configs:
        phase = config.cadence // 2 if midpoint else 0
        periodic = np.arange(len(returns)) % config.cadence == phase
        if config.family == "cross_asset":
            desired, schedule = cross[config.sizing_power], periodic
        else:
            vol, state = _vol_targets(tape, returns, features, config)
            change = np.r_[False, state[1:] != state[:-1]]
            schedule = periodic | (change & (state <= 0))
            desired = (vol + cross[config.sizing_power]) * 0.5 if config.family == "blended" else vol
        lag = 1 + extra_lag  # Close-t observations cannot trade at close t.
        targets.append(np.pad(desired[:-lag], ((lag, 0), (0, 0))))
        orders.append(np.r_[np.zeros(lag, dtype=bool), schedule[:-lag]])
    return np.stack(targets), np.stack(orders)


def _evaluate(
    targets: np.ndarray,
    orders: np.ndarray,
    returns: np.ndarray,
    configs: tuple[Config, ...],
    borrow: float,
    device: Literal["cpu", "cuda"],
) -> BatchedCpcvResult:
    if np.abs(targets).sum(axis=-1).max() > 1 + 1e-12:
        raise ValueError("Portfolio exceeds gross exposure cap")
    return batched_cpcv_portfolio_eval(
        targets,
        returns,
        rebalance_mask=orders,
        cost_bps=COSTS,
        short_borrow_annual_rate=borrow,
        candidate_ids=tuple(config.sha256 for config in configs),
        device=device,
        **CPCV,
    )


def _drawdown(returns: np.ndarray) -> float:
    wealth = np.r_[1.0, np.cumprod(1 + returns)]
    return float(np.max(1 - wealth / np.maximum.accumulate(wealth)))


def _corr(x: np.ndarray, y: np.ndarray) -> float | None:
    if x.std() == 0 or y.std() == 0:
        return None
    return float(np.clip(np.corrcoef(x, y)[0, 1], -1, 1))


def _cost_metrics(tape: Tape, result: BatchedCpcvResult, candidate: int) -> dict[str, Any]:
    net = result.net_returns
    if net is None or (net[candidate] <= -1).any():
        raise ValueError("Missing or insolvent portfolio path")
    return {
        str(cost): {
            "sharpe": annualized_sharpe(net[candidate, j]),
            "cagr": float(result.cagr[candidate, j]),
            "max_drawdown": float(result.max_drawdown[candidate, j]),
            "dsr": _finite(result.dsr[candidate, j]),
            "oos_median_sharpe": _finite(result.cpcv_median_oos_sharpe[candidate, j]),
            "oos_min_sharpe": _finite(result.cpcv_min_oos_sharpe[candidate, j]),
            **(
                _paired_metrics(net[candidate, j], tape.baseline[:, (5, 10).index(cost)], cost)
                if cost in (5, 10)
                else {}
            ),
        }
        for j, cost in enumerate(COSTS)
    }


def _finite(value: float) -> float | None:
    return float(value) if math.isfinite(value) else None


def _blend(returns: np.ndarray, weights: tuple[float, ...], cost: int) -> np.ndarray:
    allocation = np.asarray(weights)
    gross = returns @ allocation
    drift = allocation * (1 + returns) / (1 + gross[:, None])
    net = gross - np.abs(drift - allocation).sum(axis=1) * cost / 10_000
    net[0] = -cost / 10_000  # Fund the portfolio at the first close, with no prior holdings.
    return net


def _paired_metrics(net: np.ndarray, baseline: np.ndarray, cost: int) -> dict[str, float | None]:
    base = _blend(baseline, (0.5, 0.5), cost)
    base_sr = annualized_sharpe(base)
    base_weight = (1 - BLEND_WEIGHT) / 2
    mixed_sr = annualized_sharpe(
        _blend(np.column_stack((baseline, net)), (base_weight, base_weight, BLEND_WEIGHT), cost)
    )
    return {
        "corr_vs_b0": _corr(net, baseline[:, 0]),
        "corr_vs_macro_v3": _corr(net, baseline[:, 1]),
        "baseline_sharpe": base_sr,
        "blend_sharpe": mixed_sr,
        "marginal_sharpe": None if base_sr is None or mixed_sr is None else mixed_sr - base_sr,
    }


def _split_passes(returns: np.ndarray, splits: list[CpcvSplit]) -> int:
    return sum(
        all(
            (annualized_sharpe(returns[COSTS.index(cost), split.test_indices]) or -math.inf) >= floor
            for cost, floor in ((5, 1.0), (10, 0.85))
        )
        for split in splits
    )


def _periods(tape: Tape, net: np.ndarray, periods: dict[str, tuple[str, str]]) -> dict[str, Any]:
    return {
        name: {
            "return": float(np.prod(1 + section) - 1),
            "sharpe": annualized_sharpe(section),
            "max_drawdown": _drawdown(section),
        }
        for name, (first, last) in periods.items()
        if (section := net[(tape.dates >= np.datetime64(first)) & (tape.dates <= np.datetime64(last))]).size
    }


def _passes(surface: dict[str, Any], floors: tuple[float, float], *, lift: bool = False) -> bool:
    for cost, floor in zip(("5", "10"), floors, strict=True):
        metric = surface[cost]
        if metric["sharpe"] is None or metric["sharpe"] < floor:
            return False
        if any(metric[name] is None or abs(metric[name]) >= 0.20 for name in ("corr_vs_b0", "corr_vs_macro_v3")):
            return False
        if lift and (metric["marginal_sharpe"] is None or metric["marginal_sharpe"] <= 0):
            return False
    return True


def _select(candidates: list[dict[str, Any]]) -> dict[str, Any] | None:
    return min(
        (c for c in candidates if not c["failures"]),
        key=lambda c: (-c["scenarios"]["borrow_500bp_lag_1"]["cost_surface"]["10"]["sharpe"], c["config_sha256"]),
        default=None,
    )


def develop(tape: Tape, *, device: Literal["cpu", "cuda"] = "cuda") -> dict[str, Any]:
    """Evaluate the entire frozen development search, then admit at most one configuration."""
    require_dev(tape)
    if device not in ("cpu", "cuda"):
        raise ValueError("Device must be cpu or cuda")
    if device == "cuda":
        import torch

        if not torch.cuda.is_available() or "NVIDIA L4" not in torch.cuda.get_device_name():
            raise ValueError("Qualification requires an NVIDIA L4")
    returns = tape.asset_returns()
    spy = tape.closes[:, INDEX["SPY"]]
    features = vol_features(spy, tape.cboe, device=device)
    cross = _cross_asset(tape, returns)
    targets, orders = _execution(tape, returns, features, cross, GRID)
    stress_targets, stress_orders = _execution(tape, returns, features, cross, GRID, extra_lag=1)
    phase_targets, phase_orders = _execution(tape, returns, features, cross, GRID, midpoint=True)
    evaluations = {
        "borrow_200bp": _evaluate(targets, orders, returns, GRID, 0.02, device),
        "borrow_500bp": _evaluate(targets, orders, returns, GRID, 0.05, device),
        "borrow_500bp_lag_1": _evaluate(stress_targets, stress_orders, returns, GRID, 0.05, device),
        "borrow_500bp_midpoint": _evaluate(phase_targets, phase_orders, returns, GRID, 0.05, device),
    }
    splits = generate_cpcv_splits(n_sessions=len(returns), **CPCV)
    candidates = []
    for i, config in enumerate(GRID):
        scenarios = {}
        failures = []
        for name, result in evaluations.items():
            surface = _cost_metrics(tape, result, i)
            net = result.net_returns
            assert net is not None  # _cost_metrics rejects absent paths.
            crisis = _periods(tape, net[i, COSTS.index(10)], CRISES)
            scenarios[name] = {
                "cost_surface": surface,
                "crises_at_10bp": crisis,
                "split_passes": _split_passes(net[i], splits),
                "annual_one_way_turnover": float(result.annual_turnover[i]),
                "annual_short_borrow_drag": float(result.annual_short_borrow_drag[i]),
            }
            if name == "borrow_500bp_midpoint":
                continue  # Phase sensitivity is reported, not used to tune or select phase.
            if not _passes(surface, (1.0, 0.85)):
                failures.append(f"{name}:sharpe_or_correlation")
            if result.annual_turnover[i] > 8:
                failures.append(f"{name}:turnover")
            if len(crisis) != len(CRISES) or any(x["max_drawdown"] >= 0.15 for x in crisis.values()):
                failures.append(f"{name}:crisis_drawdown")
            if name == "borrow_200bp":
                if scenarios[name]["split_passes"] < 16:
                    failures.append("split_consistency")
                if any(pbo is None or pbo >= 0.25 for pbo in (result.pbo_selection, result.pbo_stress)):
                    failures.append("pbo")
                if any(surface[str(cost)]["dsr"] is None or surface[str(cost)]["dsr"] <= 0 for cost in (5, 10)):
                    failures.append("dsr")
        candidates.append(
            {
                "config": asdict(config),
                "config_sha256": config.sha256,
                "scenarios": scenarios,
                "failures": failures,
            }
        )
    selected = _select(candidates)
    base = evaluations["borrow_200bp"]
    assert base.net_returns is not None
    return {
        "compute_target": "colab-nvidia-l4" if device == "cuda" else "numpy-cpu-diagnostic",
        "calendar": list(DEV),
        "dev_tape_sha256": tape.sha256,
        "grid_sha256": hashlib.sha256(canonical_json_dumps({"grid": [asdict(c) for c in GRID]}).encode()).hexdigest(),
        "pbo_by_scenario": {name: result.pbo_by_cost for name, result in evaluations.items()},
        "candidates": candidates,
        "qualified_count": sum(not c["failures"] for c in candidates),
        "selected_config_sha256": None if selected is None or device != "cuda" else selected["config_sha256"],
        "sealed_holdout": {"status": "untouched", "looks_consumed": 0},
        "yearly_at_5bp": {
            config.sha256: _periods(
                tape,
                base.net_returns[i, COSTS.index(5)],
                {str(y): (f"{y}-01-01", f"{y}-12-31") for y in range(2016, 2024)},
            )
            for i, config in enumerate(GRID)
        },
    }


def benchmark(tape: Tape) -> dict[str, Any]:
    """Warm CPU and L4, then compare identical real feature and portfolio inputs."""
    require_dev(tape)
    import torch

    if not torch.cuda.is_available() or "NVIDIA L4" not in torch.cuda.get_device_name():
        raise ValueError("Benchmark requires an NVIDIA L4")
    spy = tape.closes[:, INDEX["SPY"]]
    returns = tape.asset_returns()
    features = vol_features(spy, tape.cboe)
    targets, orders = _execution(tape, returns, features, _cross_asset(tape, returns), GRID)

    def measure(fn: Callable[[], Any], repeats: int) -> tuple[Any, float]:
        fn()
        times = []
        for _ in range(repeats):
            start = perf_counter()
            result = fn()
            torch.cuda.synchronize()
            times.append(perf_counter() - start)
        return result, float(np.median(times)) * 1000

    cpu_features, cpu_feature_ms = measure(lambda: vol_features(spy, tape.cboe), 30)
    gpu_features, gpu_feature_ms = measure(lambda: vol_features(spy, tape.cboe, device="cuda"), 30)
    cpu, cpu_eval_ms = measure(lambda: _evaluate(targets, orders, returns, GRID, 0.02, "cpu"), 3)
    gpu, gpu_eval_ms = measure(lambda: _evaluate(targets, orders, returns, GRID, 0.02, "cuda"), 3)
    np.testing.assert_allclose(cpu_features, gpu_features, atol=1e-10, rtol=0, equal_nan=True)
    np.testing.assert_allclose(cpu.net_returns, gpu.net_returns, atol=1e-10, rtol=0)
    np.testing.assert_allclose(cpu.sharpe, gpu.sharpe, atol=1e-10, rtol=0)
    np.testing.assert_allclose(cpu.annual_turnover, gpu.annual_turnover, atol=1e-10, rtol=0)
    if cpu.pbo_by_cost != gpu.pbo_by_cost:
        raise ValueError("CPU/L4 PBO disagrees")
    return {
        "device": torch.cuda.get_device_name(),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "feature": {
            "cpu_ms": cpu_feature_ms,
            "gpu_ms": gpu_feature_ms,
            "speedup": cpu_feature_ms / gpu_feature_ms,
            "max_abs_difference": float(np.nanmax(np.abs(cpu_features - gpu_features))),
        },
        "portfolio_cpcv": {
            "cpu_ms": cpu_eval_ms,
            "gpu_ms": gpu_eval_ms,
            "speedup": cpu_eval_ms / gpu_eval_ms,
            "max_abs_net_return_difference": float(np.max(np.abs(cpu.net_returns - gpu.net_returns))),
            "max_abs_sharpe_difference": float(np.max(np.abs(cpu.sharpe - gpu.sharpe))),
            "pbo_exact_match": True,
        },
    }


def score_sealed(
    dev: Tape,
    receipt: dict[str, Any],
    load_sealed: Callable[[], Tape],
) -> dict[str, Any]:
    """Score a CUDA-qualified frozen candidate once, on Galactic, with an exclusive local lock."""
    require_dev(dev)
    digest = receipt["selected_config_sha256"]
    if receipt["compute_target"] != "colab-nvidia-l4" or not digest:
        raise ValueError("No L4-qualified frozen candidate; sealed inputs must stay unopened")
    if not os.environ.get("KUBERNETES_SERVICE_HOST") or os.environ.get("COLAB_RELEASE_TAG"):
        raise ValueError("Sealed scoring is restricted to the Galactic runner")
    if receipt["dev_tape_sha256"] != dev.sha256:
        raise ValueError("Development tape changed after registration")
    config = next((c for c in GRID if c.sha256 == digest), None)
    if config is None or not any(
        c["config_sha256"] == digest and c["config"] == asdict(config) and c["failures"] == []
        for c in receipt["candidates"]
    ):
        raise ValueError("Frozen configuration does not match the gated development receipt")
    replay = develop(dev, device="cpu")
    selected = _select(replay["candidates"])
    if receipt["grid_sha256"] != replay["grid_sha256"] or selected is None or selected["config_sha256"] != digest:
        raise ValueError("Frozen candidate did not clear the independent development replay")
    # Claim before the loader touches data. A failed or interrupted read also spends the look.
    SEALED_LOCK.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with SEALED_LOCK.open("x", encoding="utf-8") as handle:
        json.dump({"config_sha256": digest, "looks_consumed": 1}, handle)
        handle.flush()
        os.fsync(handle.fileno())
    sealed = load_sealed()
    _require_boundary(sealed, SEALED)
    for cost_index, expected in enumerate((1.924, 1.471)):
        bps = (5, 10)[cost_index]
        sharpe = annualized_sharpe(_blend(sealed.baseline[:, cost_index], (0.5, 0.5), bps))
        if sharpe is None or round(sharpe, 3) != expected:
            raise ValueError(f"Sealed 50/50 replay failed parity at {bps} bp")
    tape = Tape(*(np.concatenate((getattr(dev, name), getattr(sealed, name))) for name in Tape.__dataclass_fields__))
    returns = tape.asset_returns()
    features = vol_features(tape.closes[:, INDEX["SPY"]], tape.cboe)
    targets, orders = _execution(tape, returns, features, _cross_asset(tape, returns), (config,))
    # Preserve positions and warm-up through the seam; attribute only sealed daily returns.
    result = _evaluate(targets, orders, returns, (config,), 0.05, "cpu")
    assert result.net_returns is not None
    surface = {}
    for j, cost in enumerate(COSTS):
        net = result.net_returns[0, j, -SEALED[2] :]
        if (net <= -1).any():
            raise ValueError("Insolvent sealed path")
        surface[str(cost)] = {"sharpe": annualized_sharpe(net), "max_drawdown": _drawdown(net)}
        if cost in (5, 10):
            surface[str(cost)].update(_paired_metrics(net, sealed.baseline[:, (5, 10).index(cost)], cost))
    return {
        "config_sha256": digest,
        "sealed_holdout": {"status": "scored", "looks_consumed": 1},
        "holdout_cost_surface": surface,
        "verdict": "PROMOTED" if _passes(surface, (1.10, 1.00), lift=True) else "NO_PROMOTION",
    }
