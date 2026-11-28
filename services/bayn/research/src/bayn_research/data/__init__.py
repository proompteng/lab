"""Fail-closed dev-cube loaders and strict holdout-barrier guards."""

from bayn_research.data.dev_cube import (
    CANONICAL_DEV_CUTOFF,
    CANONICAL_HOLDOUT_START,
    COLAB_BASELINE_KEYS,
    KNOWN_BASELINE_KEYS,
    OHLCV_VWAP_CHANNELS,
    SCHEMA_VERSION_CUBE,
    CubeIntegrityError,
    DevCubeData,
    HoldoutLeakageError,
    assert_not_holdout,
    build_ohlcv_vwap_tensor,
    verify_and_load_dev_cube,
)

__all__ = [
    "CANONICAL_DEV_CUTOFF",
    "CANONICAL_HOLDOUT_START",
    "COLAB_BASELINE_KEYS",
    "KNOWN_BASELINE_KEYS",
    "OHLCV_VWAP_CHANNELS",
    "SCHEMA_VERSION_CUBE",
    "CubeIntegrityError",
    "DevCubeData",
    "HoldoutLeakageError",
    "assert_not_holdout",
    "build_ohlcv_vwap_tensor",
    "verify_and_load_dev_cube",
]
