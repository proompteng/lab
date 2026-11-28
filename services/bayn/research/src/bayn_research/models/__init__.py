"""Quantitative alpha models built on causal Bayn research kernels."""

from bayn_research.models.edgar_pead import (
    DEFAULT_BORROW_RATE,
    DEFAULT_CLOSE_CUTOFF_ET,
    CausalEapWindows,
    EdgarAlignedPanel,
    PcaShockFeatures,
    PeadConfig,
    align_edgar_filings_to_sessions,
    blend_and_rebalance_weights,
    build_eap_weights,
    build_pead_weights,
    compute_causal_eap_windows,
    compute_pca_shock_features,
    parse_edgar_acceptance_et,
    rolling_pca_residuals_fast,
)

__all__ = [
    "DEFAULT_BORROW_RATE",
    "DEFAULT_CLOSE_CUTOFF_ET",
    "CausalEapWindows",
    "EdgarAlignedPanel",
    "PcaShockFeatures",
    "PeadConfig",
    "align_edgar_filings_to_sessions",
    "blend_and_rebalance_weights",
    "build_eap_weights",
    "build_pead_weights",
    "compute_causal_eap_windows",
    "compute_pca_shock_features",
    "parse_edgar_acceptance_et",
    "rolling_pca_residuals_fast",
]
