"""ALPHA-42 protocol, equity-only input boundary and close-known daily features."""

from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, SECTOR_MANIFEST_SHA256, STOCKS, check_sessions

EXPERIMENT = "ALPHA-42"
HYPOTHESIS = (
    "Session tug-of-war and volatility-managed residual momentum can add orthogonal net log-growth "
    "when trained directly through neutral, cost-aware stock allocations."
)
HORIZONS = (5, 21, 63, 126, 252)
SEEDS = (42, 217, 441, 809, 1301)
LOOKBACK = 126
FEATURE_START = 252
WARMUP = 555
PURGE, EMBARGO = 20, 5
CADENCE = 10
REFIT_EVERY = 100
FIT_HISTORY = 504
TRAJECTORY = 5
VOL_WINDOW = 63
VOL_TARGET = 0.10
GROSS_LIMIT = 1.0
MAX_DIAGONAL_SHARE = 0.10
TURNOVER_TARGET = (2, 8)
COSTS = (5, 10)
BORROW = 0.005
BOOTSTRAP_DRAWS = 20_000
BLOCK_LENGTH = 20
BOOTSTRAP_SEED = 4259
WIDTH = 12
LEARNING_RATE = 0.005
WEIGHT_DECAY = 0.001
INITIAL_EPOCHS, REFIT_EPOCHS = 6, 2
PRIMARY = "full"


@dataclass(frozen=True)
class Arm:
    name: str
    tug: bool
    residual: bool
    macro: bool
    initial_tau_bp: int = 25
    extra_cost_penalty: int = 1


ARMS = (
    Arm(PRIMARY, True, True, True),
    Arm("no_tug", False, True, True),
    Arm("no_residual", True, False, True),
    Arm("no_macro", True, True, False),
    Arm("tug_only", True, False, False),
    Arm("residual_only", False, True, False),
    Arm("macro_only", False, False, True),
    Arm("risk_only", False, False, False),
    Arm("full_narrow", True, True, True, initial_tau_bp=10),
    Arm("full_wide", True, True, True, initial_tau_bp=50),
    Arm("full_light", True, True, True, extra_cost_penalty=0),
    Arm("full_heavy", True, True, True, extra_cost_penalty=3),
)
LABELS = tuple(arm.name for arm in ARMS)

RISK_NAMES = ("close_vwap", "garman_klass_21", "rogers_satchell_21", "skew_63", "downside_63", "amihud_21")
TUG_NAMES = tuple(f"{name}_{h}" for h in HORIZONS for name in ("overnight", "intraday", "tug"))
RESIDUAL_NAMES = tuple(f"residual_momentum_{h}" for h in HORIZONS)
ETF_STATES = ("return_5", "return_21", "vol_21")
MEMBERS = {"equity_dates", "equity_symbols", "equity_bars", "stock_mask", "baseline"}


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha42.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "primary": PRIMARY,
        "arms": [asdict(arm) for arm in ARMS],
        "seeds_per_arm": list(SEEDS),
        "multiple_testing": "12 fixed five-seed ensembles; seeds cannot be selected",
        "source": {
            "dev": ["2016-01-04", "2023-12-29"],
            "assets": "138 registered SP100 stocks; all 30 ETFs are conditioning only",
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "crypto": 0,
            "sealed_looks": 0,
        },
        "features": {
            "session_horizons": list(HORIZONS),
            "risk": list(RISK_NAMES),
            "residual_lookback": LOOKBACK,
            "residual": "lagged rolling OLS on SPY and leave-one-out GICS sector returns, skip latest 5 sessions",
            "macro_per_etf": list(ETF_STATES),
        },
        "policy": {
            "hidden_width": WIDTH,
            "cadence": CADENCE,
            "refit_every": REFIT_EVERY,
            "fit_history": FIT_HISTORY,
            "trajectory_decisions": TRAJECTORY,
            "warmup_initial_epochs": INITIAL_EPOCHS,
            "refit_epochs": REFIT_EPOCHS,
            "learning_rate": LEARNING_RATE,
            "weight_decay": WEIGHT_DECAY,
            "volatility_target": VOL_TARGET,
            "volatility_window": VOL_WINDOW,
            "gross_limit": GROSS_LIMIT,
            "max_diagonal_risk_share": MAX_DIAGONAL_SHARE,
            "target_annual_traded_notional": list(TURNOVER_TARGET),
            "loss": "negative mean log wealth increment minus 0.01 * daily Sharpe, plus extra turnover penalty",
            "fees_bp": list(COSTS),
            "quote_gap_policy": "defer the entire rebalance in the canonical next-open replay",
            "annual_short_borrow": BORROW,
        },
        "cpcv": {
            "warmup_sessions": WARMUP,
            "first_training_feature_session_index": FEATURE_START,
            "groups": 6,
            "test_groups": 3,
            "splits": 20,
            "purge_sessions": PURGE,
            "embargo_sessions": EMBARGO,
        },
        "reuse": {
            "draws": BOOTSTRAP_DRAWS,
            "mean_block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "benchmark": "25% sleeve plus 75% equal-weight B0 and Macro V3 vs benchmark alone",
        },
        "gates": {
            "sharpe_5bp_min": 1.1,
            "sharpe_10bp_min": 0.9,
            "pbo_max": 0.25,
            "dsr_min": 0.95,
            "absolute_correlation_below": 0.2,
            "require_canonical_and_formal": True,
            "canonical_stricter_gates_are_retained": True,
            "require_bitwise_prefix": True,
            "require_positive_log_growth": True,
            "require_all_phases": True,
        },
        "authority_state": "OBSERVE",
    }


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    stocks: np.ndarray
    etf_symbols: tuple[str, ...]
    etfs: np.ndarray
    baseline: np.ndarray


def read_panel(path: Path, *, etf_roster: tuple[str, ...] | None = None) -> Panel:
    with np.load(path, allow_pickle=False) as archive:
        if set(archive.files) != MEMBERS or len(archive.files) != len(MEMBERS):
            raise ValueError("ALPHA-42 admits only the daily equity members")
        dates = archive["equity_dates"]
        check_sessions(dates)  # Admit the calendar before decoding prices.
        symbols, mask = archive["equity_symbols"], archive["stock_mask"]
        if (
            symbols.shape != (len(STOCKS) + (30 if etf_roster is None else len(etf_roster)),)
            or symbols.dtype.kind != "U"
            or mask.shape != symbols.shape
            or mask.dtype != np.bool_
            or len(set(symbols)) != len(symbols)
            or tuple(sorted(symbols[mask])) != STOCKS
        ):
            raise ValueError("ALPHA-42 requires the registered stock roster and 30 ETF states")
        etf_symbols = tuple(sorted(symbols[~mask]))
        if etf_roster is not None and etf_symbols != tuple(sorted(etf_roster)):
            raise ValueError("unexpected equity panel ETF roster")
        if not {"SPY", "SHY"}.issubset(etf_symbols):
            raise ValueError("SPY and SHY references are required")
        baseline, bars = archive["baseline"], archive["equity_bars"]
    if (
        baseline.shape != (len(dates), 2)
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or bars.shape != (len(dates), len(symbols), 6)
        or bars.dtype != np.float64
        or np.isinf(bars).any()
        or not np.array_equal(np.isfinite(bars), np.broadcast_to(np.isfinite(bars[..., :1]), bars.shape))
    ):
        raise ValueError("Invalid aligned OHLCV+VWAP or baseline panel")
    quoted = bars[np.isfinite(bars[..., 0])]
    if (
        (quoted[:, [0, 1, 2, 3, 5]] <= 0).any()
        or (quoted[:, 4] < 0).any()
        or (quoted[:, 1] < np.maximum(quoted[:, 0], quoted[:, 3])).any()
        or (quoted[:, 2] > np.minimum(quoted[:, 0], quoted[:, 3])).any()
    ):
        raise ValueError("Invalid OHLCV+VWAP observations")
    index = {symbol: i for i, symbol in enumerate(symbols)}
    return Panel(
        dates, bars[:, [index[s] for s in STOCKS]], etf_symbols, bars[:, [index[s] for s in etf_symbols]], baseline
    )


def lag(x, count: int = 1, *, xp=np):
    output = xp.full_like(x, np.nan)
    output[count:] = x[:-count]
    return output


def rolling_sum(x, window: int, *, xp=np):
    prefix = xp.concatenate((xp.zeros_like(x[:1]), xp.cumsum(x, axis=0)))
    output = prefix[1:].copy() if xp is np else prefix[1:].clone()
    output[window:] -= prefix[1:-window]
    return output


def rolling_mean(x, window: int, *, minimum_fraction: float = 0.8, xp=np):
    valid = xp.isfinite(x)
    count = rolling_sum(valid * 1.0 if xp is np else valid.to(x.dtype), window, xp=xp)
    total = rolling_sum(xp.where(valid, x, 0), window, xp=xp)
    return divide(total, count, count >= np.ceil(minimum_fraction * window), xp=xp)


def divide(value, denominator, valid, *, xp=np):
    if xp is np:
        return np.divide(value, denominator, out=np.full_like(value, np.nan), where=valid)
    return xp.where(valid, value / denominator, np.nan)


def rolling_vol(x, window: int, *, xp=np):
    variance = rolling_mean(x**2, window, xp=xp) - rolling_mean(x, window, xp=xp) ** 2
    return np.sqrt(np.maximum(variance, 0)) if xp is np else xp.sqrt(variance.clamp_min(0))


def loadings(stock, spy, sector, *, xp=np):
    # Align observations per ticker. Regressions used for residual t end at t-1; trading beta
    # estimated through close t is used only for the next open.
    y, x, s = (xp.where(xp.isfinite(stock + spy + sector), arr, np.nan) for arr in (stock, spy, sector))
    mean_y, mean_x, mean_s = (rolling_mean(a, LOOKBACK, xp=xp) for a in (y, x, s))

    def cov(a, b, ma, mb):
        return rolling_mean(a * b, LOOKBACK, xp=xp) - ma * mb

    xx, ss = cov(x, x, mean_x, mean_x), cov(s, s, mean_s, mean_s)
    xs, xy, sy = cov(x, s, mean_x, mean_s), cov(x, y, mean_x, mean_y), cov(s, y, mean_s, mean_y)
    determinant = xx * ss - xs**2
    valid = (xx > 1e-8) & (ss > 1e-8) & (determinant > 1e-4 * xx * ss)
    market = divide(xy * ss - sy * xs, determinant, valid, xp=xp)
    gics = divide(sy * xx - xy * xs, determinant, valid, xp=xp)
    intercept = mean_y - market * mean_x - gics * mean_s
    residual = y - lag(intercept, xp=xp) - x * lag(market, xp=xp) - s * lag(gics, xp=xp)
    beta = divide(xy, xx, xx > 1e-8, xp=xp)
    return residual, beta


def leave_one_out(close_return, *, xp=np):
    sector = xp.full_like(close_return, np.nan)
    for columns in SECTOR_COLUMNS.values():
        roi = close_return[:, columns]
        finite = xp.isfinite(roi)
        values = xp.where(finite, roi, 0)
        counts = finite.sum(axis=1, keepdims=True) - (finite if xp is np else finite.to(xp.int64))
        sector[:, columns] = divide(values.sum(axis=1, keepdims=True) - values, counts, counts > 0, xp=xp)
    return sector


@dataclass(frozen=True)
class Features:
    stocks: np.ndarray
    macro: np.ndarray
    available: np.ndarray
    basis: np.ndarray
    risk_history: np.ndarray
    diagonal_vol: np.ndarray
    spy_beta: np.ndarray


def features(
    stocks: np.ndarray,
    etfs: np.ndarray,
    etf_symbols: tuple[str, ...],
    *,
    include_macro=True,
    basis_dtype=np.float32,
    feature_start=FEATURE_START,
) -> Features:
    open_, high, low, close, volume, vwap = np.moveaxis(stocks, 2, 0)
    log_open, log_high, log_low, log_close = np.log([open_, high, low, close])
    overnight, intraday = log_open - lag(log_close), log_close - log_open
    close_return = log_close - lag(log_close)
    etf_close = np.log(etfs[..., 3])
    etf_return = etf_close - lag(etf_close)
    sector = leave_one_out(close_return)
    spy = etf_return[:, etf_symbols.index("SPY"), None]
    residual, beta = loadings(close_return, spy, sector)
    available = np.isfinite(close_return) & np.isfinite(beta)
    available[:feature_start] = False
    gk = 0.5 * (log_high - log_low) ** 2 - (2 * np.log(2) - 1) * intraday**2
    rs = (log_high - log_open) * (log_high - log_close) + (log_low - log_open) * (log_low - log_close)
    mean = rolling_mean(close_return, 63)
    m2, m3 = (rolling_mean(close_return**p, 63) for p in (2, 3))
    skew = (m3 - 3 * mean * m2 + 2 * mean**3) / np.maximum(m2 - mean**2, 1e-8) ** 1.5
    amihud = np.divide(
        np.abs(np.expm1(close_return)), close * volume, out=np.full_like(close, np.nan), where=volume > 0
    )
    columns = [
        np.log(close / vwap),
        np.sqrt(rolling_mean(np.maximum(gk, 0), 21)),
        np.sqrt(rolling_mean(np.maximum(rs, 0), 21)),
        skew,
        rolling_mean(np.minimum(close_return, 0) ** 2, 63),
        np.log1p(1e8 * rolling_mean(amihud, 21)),
    ]
    for horizon in HORIZONS:
        night, day = (rolling_mean(x, horizon, minimum_fraction=1) * horizon for x in (overnight, intraday))
        columns.extend((night, day, night - day))
    prior_residual = lag(residual, 5)
    residual_risk = np.maximum(rolling_vol(prior_residual, VOL_WINDOW), 0.002)
    columns.extend(np.sqrt(h) * rolling_mean(prior_residual, h) / residual_risk for h in HORIZONS)
    raw = np.stack(columns, axis=-1)

    # Fixed scales, no cross-calendar scaler. The available ETFs may include late starts.
    macro = np.empty((len(stocks), 0), dtype=np.float32)
    if include_macro:
        macro = np.stack(
            (50 * rolling_mean(etf_return, 5), 100 * rolling_mean(etf_return, 21), 20 * rolling_vol(etf_return, 21)),
            axis=-1,
        ).reshape(len(stocks), -1)
        macro = np.nan_to_num(macro).clip(-5, 5).astype(np.float32)

    return build_features(raw, macro, available, beta, close_return, basis_dtype=basis_dtype)


def build_features(raw, macro, available, beta, close_return, *, basis_dtype) -> Features:
    seen = np.isfinite(raw) & available[..., None]
    n = seen.sum(axis=1, keepdims=True).clip(min=1)
    centered = raw - np.where(seen, raw, 0).sum(axis=1, keepdims=True) / n
    centered = np.where(seen, centered, 0)
    scale = np.sqrt((centered**2).sum(axis=1, keepdims=True) / n).clip(min=1e-8)
    x = np.clip(centered / scale, -5, 5).astype(np.float32)

    # Orthonormal rows: one for each disjoint sector, then market beta orthogonal to all sectors.
    basis = np.zeros((len(raw), len(SECTOR_COLUMNS) + 1, len(STOCKS)))
    orth_beta = np.where(available, beta, 0)
    for idx, members in enumerate(SECTOR_COLUMNS.values()):
        eligible = available[:, members]
        count = eligible.sum(axis=1, keepdims=True).clip(min=1)
        basis[:, idx, members] = eligible / np.sqrt(count)
        b = orth_beta[:, members]
        orth_beta[:, members] = np.where(eligible, b - b.sum(axis=1, keepdims=True) / count, 0)
    basis[:, -1] = orth_beta / np.linalg.norm(orth_beta, axis=1, keepdims=True).clip(min=1e-8)
    # Missing historical observations contribute no covariance information, never a fill or a payoff.
    risk = np.nan_to_num(close_return).clip(-0.35, 0.35).astype(np.float32)
    padded = np.pad(risk, ((VOL_WINDOW - 1, 0), (0, 0)))
    history = np.lib.stride_tricks.sliding_window_view(padded, VOL_WINDOW, axis=0).transpose(0, 2, 1)
    diag = np.nan_to_num(rolling_vol(close_return, VOL_WINDOW), nan=0.08).clip(0.002, 0.35).astype(np.float32)
    return Features(x, macro, available, basis.astype(basis_dtype, copy=False), history, diag, beta)


def training_trajectories(
    stocks, available, fit_mask, refit_day, *, cadence=CADENCE, history_sessions=FIT_HISTORY
) -> list[list[int]]:
    """Decision labels end at the next rebalance open; never cross an unmarked date or quote gap."""
    quote = np.isfinite(stocks[..., 0])
    earliest = max(FEATURE_START, refit_day - history_sessions)
    candidates = range(WARMUP % cadence, refit_day - cadence, cadence)
    groups: list[list[int]] = []
    current: list[int] = []
    for decision in candidates:
        end = decision + cadence + 1
        held = available[decision]
        next_decision_known = end <= refit_day
        if (
            decision >= earliest
            and next_decision_known
            and fit_mask[decision : end + 1].all()
            and held.any()
            and quote[decision + 1 : end + 1, held].all()
        ):
            current.append(decision)
            if len(current) == TRAJECTORY:
                groups.append(current)
                current = []
        elif current:
            groups.append(current)
            current = []
    if current:
        groups.append(current)
    return groups
