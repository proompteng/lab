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

__all__ = [
    "ANNUAL_SESSIONS",
    "TRITON_KERNEL_REGISTRY",
    "VwapImbalanceFeatures",
    "garleanu_pedersen_rebalance",
    "garman_klass_vol",
    "has_cuda",
    "has_torch",
    "has_triton",
    "neutralize_weights",
    "parkinson_vol",
    "resolve_device",
    "rolling_pca_residuals",
    "vwap_imbalance_features",
]
