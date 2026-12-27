"""Preregister one extra neutrality constraint on the ALPHA-55 book."""

import zipfile

import numpy as np

from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY_INDEX
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.models.alpha42_features import (
    FEATURE_START,
    GROSS_LIMIT,
    MAX_DIAGONAL_SHARE,
    VOL_TARGET,
    WARMUP,
    WIDTH,
)

EXPERIMENT = "ALPHA-58"
CUDA_SCHEMA = "bayn.research.alpha58.cuda.v1"
HYPOTHESIS = (
    "Adding a close-known Macro V3 beta constraint to the ALPHA-55 sector-capped book reduces absolute "
    "Macro V3 return correlation below 0.10 while retaining higher shadow log growth than ALPHA-50."
)
DAILY_SHA256 = "a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b"
PANEL_SHA256 = "d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958"
MACRO_LOOKBACK, MIN_PAIRED = 126, 63
VAR_EPSILON = BASIS_MIN_NORM = 1e-12
FEASIBILITY_STEPS = 48
INNER_SECTOR_NET = 0.148
NEUTRALITY_TOL = 1e-10
WAIT_SECONDS, MAX_WAIT_SECONDS = 75, 3600
RESULT_LIMIT_BYTES = 450_000
MACRO_CORRELATION_TARGET = 0.10
ALPHA50_SHADOW_BP = 9.218
PERFORMANCE_KEYS = ("cagr", "sharpe", "maxDrawdown", "calmar", "totalReturn")
RETURN_MEMBERS = ("pooled_zero_fee", "pooled_primary", "phase_zero_primary")
ETFS = (
    "SPY",
    "QQQ",
    "IWM",
    "SMH",
    "XLK",
    "XLF",
    "XLV",
    "XLY",
    "XLC",
    "XLI",
    "XLP",
    "XLE",
    "XLU",
    "XLRE",
    "XLB",
    "TLT",
    "IEF",
    "SHY",
    "HYG",
    "LQD",
    "GLD",
    "SLV",
    "USO",
)
AUDIT_LIMITS = {
    "max_gross": GROSS_LIMIT + 1e-12,
    "max_forecast_vol": VOL_TARGET + 1e-12,
    "max_diagonal_share": MAX_DIAGONAL_SHARE,
    "max_dollar_error": NEUTRALITY_TOL,
    "max_beta_error": NEUTRALITY_TOL,
    "max_macro_beta_error": NEUTRALITY_TOL,
    "max_sector_net": 0.15,
    "max_unavailable_weight": 0,
}


def probe_pivots(length):
    return tuple(WARMUP + (length - WARMUP) * i // 4 for i in (1, 3))


def compact_returns(net, pooled):
    return {
        "pooled_zero_fee": pooled[:, COSTS.index(0)],
        "pooled_primary": pooled[PRIMARY_INDEX],
        "phase_zero_primary": net[PRIMARY_INDEX, 0],
    }


def write_phases(path, dates, arrays):
    # Group float byte lanes to compress shared exponents/signs without rounding any return.
    members = {"dates": dates, "arms": np.asarray(LABELS), "costs": np.asarray(COSTS)} | arrays
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name, values in members.items():
            if name in RETURN_MEMBERS:
                floats = np.ascontiguousarray(values, dtype="<f8")
                values = np.ascontiguousarray(floats.view("u1").reshape(*floats.shape, 8).swapaxes(-1, -2))
            with archive.open(f"{name}.npy", "w") as output:
                np.lib.format.write_array(output, values, allow_pickle=False)


def read_returns(paths):
    for name in RETURN_MEMBERS:
        lanes = paths[name]
        if lanes.ndim < 2 or lanes.shape[-2] != 8 or lanes.dtype != np.uint8:
            raise ValueError(f"invalid float64 return byte lanes: {name}")
        yield np.ascontiguousarray(lanes.swapaxes(-1, -2)).view("<f8")[..., 0]


def registration() -> dict:
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha58.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends="ALPHA-55",
    )
    protocol["source"].update(
        daily_sha256=DAILY_SHA256,
        equity_accounting_panel_sha256=PANEL_SHA256,
        allowed_us_etfs=list(ETFS),
        etf_references=["SPY", "SHY"],
    )
    protocol["training"].update(hidden_width=WIDTH, unchanged_from="ALPHA-50")
    protocol["book"].update(
        projection="double Gram-Schmidt on dollar, causal SPY beta and causal Macro V3 beta on available stocks",
        macro_beta={
            "lookback_sessions": MACRO_LOOKBACK,
            "minimum_finite_pairs": MIN_PAIRED,
            "first_feature_session_index": FEATURE_START,
            "align": "arithmetic close-to-close stock returns and aligned Macro V3 net returns through review close",
            "estimator": "paired demeaned population covariance / (paired population variance + epsilon)",
            "variance_epsilon": VAR_EPSILON,
            "below_variance_floor_or_missing": 0.0,
        },
        basis_minimum_residual_norm=BASIS_MIN_NORM,
        sector_inner_gross_fraction=INNER_SECTOR_NET,
        alternating_projection_max_iterations=FEASIBILITY_STEPS,
        hard_audit=AUDIT_LIMITS.copy(),
        concentration_repair={
            "method": "ALPHA-35 risk-cone projection, then sector cap repair and nullspace projection",
            "inner_share": REPAIR_LIMIT,
            "max_iterations": REPAIR_STEPS,
            "nonconvergence": "cash when the final hard-constraint audit fails",
        },
    )
    protocol["compute"].update(
        slot_wait_seconds=WAIT_SECONDS,
        maximum_slot_wait_seconds=MAX_WAIT_SECONDS,
        result_zip_bytes_max=RESULT_LIMIT_BYTES,
    )
    protocol["causality"] = {
        "canonical_price_probes": 23,
        "native_probes_per_kind": 23,
        "full_review_probe_fractions": ["1/4", "1/2", "3/4"],
        "each_fold": "midpoint stock and SPY bars, Macro V3 returns, and original filings, independently shocked",
    }
    protocol["comparisons"].update(
        absolute_macro_v3_correlation_target=MACRO_CORRELATION_TARGET,
        annualized_realized_volatility_target=[0.045, 0.05],
        alpha50_registered_shadow_bp_per_year=ALPHA50_SHADOW_BP,
        shadow_lift_target_bp_per_year=[14, 16],
        shadow="matched B0 and Macro V3 control; ALPHA-50 alone, primary alone, and both",
    )
    return protocol
