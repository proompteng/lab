"""Vectorized PyTorch GPU / Triton / CPU fallback quant alpha kernels."""

from bayn_research.kernels.gpu_ops import (
    ANNUAL_SESSIONS,
    TRITON_KERNEL_REGISTRY,
    VwapImbalanceFeatures,
    garleanu_pedersen_rebalance,
    garman_klass_vol,
    has_cuda,
    has_torch,
    has_triton,
    neutralize_weights,
    parkinson_vol,
    resolve_device,
    rolling_pca_residuals,
    vwap_imbalance_features,
)
from bayn_research.kernels.regime_ops import (
    DEFAULT_ALPHA13_BORROW_RATE,
    BatchedCpcvResult,
    StockDispersionRegime,
    batched_cpcv_portfolio_eval,
    stock_dispersion_regime,
)

__all__ = [
    "ANNUAL_SESSIONS",
    "DEFAULT_ALPHA13_BORROW_RATE",
    "TRITON_KERNEL_REGISTRY",
    "BatchedCpcvResult",
    "StockDispersionRegime",
    "VwapImbalanceFeatures",
    "batched_cpcv_portfolio_eval",
    "garleanu_pedersen_rebalance",
    "garman_klass_vol",
    "has_cuda",
    "has_torch",
    "has_triton",
    "neutralize_weights",
    "parkinson_vol",
    "resolve_device",
    "rolling_pca_residuals",
    "stock_dispersion_regime",
    "vwap_imbalance_features",
]
