"""Fixed ALPHA-59 protocol and the extra development input contracts."""

from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import check_sessions
from bayn_research.experiments.alpha55_protocol import (
    BASELINE_INDEX_SHA256,
    BASELINE_SHADOW_BP,
    FEASIBILITY_STEPS,
    NEUTRALITY_TOL,
    PANEL_SHA256,
    RESULT_LIMIT_BYTES,
)
from bayn_research.experiments.alpha55_protocol import registration as alpha55_registration
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET, WARMUP
from bayn_research.playground.dev_pack import sha256_file

EXPERIMENT = "ALPHA-59"
CUDA_SCHEMA = "bayn.research.alpha59.cuda.v1"
HYPOTHESIS = (
    "Close-known public SIP ETF beta neutrality and 10% sector net caps can reduce Macro V3 return correlation "
    "while retaining higher realized volatility and marginal shadow log growth than ALPHA-50."
)
MARKET_SHA256 = "d601ebca102e0651a4c19e462e661f7f21433fa172aa95f508ea9d66db425a0c"
ETF_LEGS = ("SPY", "TLT", "HYG", "IEF")
BETA_FACTORS = ("SPY", "TLT", "HYG_IEF")
BETA_WINDOW, MIN_PAIRED = 126, 63
SECTOR_NET_CAP, INNER_SECTOR_NET = 0.10, 0.098
ALPHA55_SHADOW_BP = 15.569
PRICE_PROBE = "future_stock_and_etf_prices"
AUDIT_LIMITS = {
    "max_gross": GROSS_LIMIT,
    "max_forecast_vol": VOL_TARGET + 1e-12,
    "max_diagonal_share": MAX_DIAGONAL_SHARE,
    "max_dollar_error": NEUTRALITY_TOL,
    **{f"max_beta_{factor}_error": NEUTRALITY_TOL for factor in BETA_FACTORS},
    "max_sector_net": SECTOR_NET_CAP,
    "max_unavailable_weight": 0,
}
EXTRA_INPUTS = (("etf-closes.npz", "etf_closes_sha256"), ("filing-probes.npz", "filing_probes_sha256"))


def extra_pivots(length: int) -> tuple[int, int]:
    return tuple(WARMUP + (length - WARMUP) * q // 4 for q in (1, 3))


def registration() -> dict:
    protocol = alpha55_registration()
    protocol.update(
        schema="bayn.research.alpha59.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends=["ALPHA-50", "ALPHA-55"],
    )
    source = protocol["source"]
    del source["daily_sha256"]
    source.update(
        market_export="authenticated ALPHA-56 dev export projected locally to 138 stocks and five reference ETFs",
        market_export_sha256=MARKET_SHA256,
        etf_references=[*ETF_LEGS, "SHY"],
        equity_accounting_panel_sha256=PANEL_SHA256,
        macro_v3_usage="evaluation comparator only; never used for features, betas, training, or target formation",
    )
    protocol["book"].update(
        projection="float64 nullspace of the available intercept, SPY beta, TLT beta, and HYG minus IEF beta",
        betas={
            "factors": list(BETA_FACTORS),
            "estimator": "separate intercept OLS on finite paired stock and ETF close-to-close returns",
            "window_sessions_inclusive": BETA_WINDOW,
            "min_paired_returns": MIN_PAIRED,
            "insufficient_or_constant": 0.0,
        },
        sector_net_cap=SECTOR_NET_CAP,
        sector_inner_gross_fraction=INNER_SECTOR_NET,
        alternating_projection_max_iterations=FEASIBILITY_STEPS,
    )
    protocol["book"]["concentration_repair"]["method"] = (
        "ALPHA-35 projection in diagonal risk units, then sector-cap repair and four-row nullspace projection"
    )
    compute = protocol["compute"]
    del compute["result_zip_exclusive_max_bytes"]
    compute["result_zip_max_bytes"] = RESULT_LIMIT_BYTES
    protocol["causality"] = {
        "paired_stock_etf_and_original_filing_probes": 23,
        "panels": "three full-review cuts and all 20 purged CPCV fits",
    }
    protocol["comparisons"] = {
        "full_traded_nav_per_year_target": [2, 8],
        "alpha50_index_sha256": BASELINE_INDEX_SHA256,
        "alpha50_registered_shadow_bp_per_year": BASELINE_SHADOW_BP,
        "alpha55_registered_shadow_bp_per_year": ALPHA55_SHADOW_BP,
        "absolute_macro_correlation_hypothesis_below": 0.15,
        "realized_volatility_hypothesis": [0.042, 0.048],
        "shadow_lift_hypothesis_bp_per_year": [13, 15],
        "four_sleeve_shadow": "B0 + Macro V3 + ALPHA-50 + ALPHA-59, also compared with ALPHA-50 alone",
    }
    return protocol


def load_extras(root: Path, binding: dict, panel):
    """Admit the same ordered dev dates, SPY closes, and raw-event XBRL shocks on both sides."""
    for name, field in EXTRA_INPUTS:
        if sha256_file(root / name) != binding[field]:
            raise ValueError(f"ALPHA-59 input digest mismatch: {name}")
    with np.load(root / "etf-closes.npz", allow_pickle=False) as archive:
        if archive.files != ["dates", "symbols", "closes"]:
            raise ValueError("unexpected ETF input members")
        dates = archive["dates"]
        check_sessions(dates)
        if not np.array_equal(dates, panel.dates) or archive["symbols"].tolist() != list(ETF_LEGS):
            raise ValueError("ETF beta legs must match the ALPHA-50 calendar and use the registered ETF roster")
        closes = archive["closes"]
    if (
        closes.shape != (len(dates), len(ETF_LEGS))
        or closes.dtype != np.float64
        or not (np.isfinite(closes) & (closes > 0)).all()
        or closes[:, 0].tobytes() != panel.spy[:, 3].tobytes()
    ):
        raise ValueError("invalid ETF closes or a different SPY signal tape")
    offsets = extra_pivots(len(dates))
    with np.load(root / "filing-probes.npz", allow_pickle=False) as archive:
        if archive.files != list(map(str, offsets)):
            raise ValueError("unexpected extra original-vintage filing pivots")
        shocks = tuple((i, archive[str(i)]) for i in offsets)
    for i, quality in shocks:
        if (
            quality.shape != panel.quality.shape
            or quality.dtype != np.float64
            or np.isinf(quality).any()
            or quality[: i + 2].tobytes() != panel.quality[: i + 2].tobytes()
            or np.array_equal(quality, panel.quality, equal_nan=True)
        ):
            raise ValueError("original-vintage filing shock must change only after a full subsequent session")
    return closes, shocks
