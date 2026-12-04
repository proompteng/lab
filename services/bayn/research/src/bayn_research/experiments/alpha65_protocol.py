"""Frozen design for the ALPHA-65 matched-control development ladder."""

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.experiments.alpha44_protocol import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    COSTS,
    GROUPS,
    TEST_GROUPS,
)
from bayn_research.experiments.alpha58_protocol import AUDIT_LIMITS, DAILY_SHA256, PANEL_SHA256
from bayn_research.models.alpha42_features import (
    BORROW,
    CADENCE,
    EMBARGO,
    FEATURE_START,
    FIT_HISTORY,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    WARMUP,
)

EXPERIMENT = "ALPHA-65"
HYPOTHESIS = (
    "Training larger cross-sectional encoders on the exact K=4 net log-growth objective, without resetting "
    "portfolio state at minibatch boundaries, improves out-of-sample lift over the matched frozen ALPHA-58."
)
LABELS = ("ctrl_alpha58_frozen", "scale_small_mlp_k4", "scale_med_film_resnet_k4", "scale_large_xattn_k4")
COHORT = "alpha65-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))
SCHEMA = "bayn.research.alpha65.cuda.v1"
CONTROL_INDEX = "7fe03c0514e8e543afbdf111e1672e328c117cc4c5a4e64180bfbd30d6ce2ebd"
ORIGINAL_INPUTS = "43e02709a651b3171a8d35c9d2caeb52da5ededb91a0b20e033b537bd9dc14fd"
ORIGINAL_INPUT_KEY = f"bayn-research-experiments/alpha63/{ORIGINAL_INPUTS}.cuda-inputs.zip"
EXACT_DAILY_MANIFEST = "6db82cecc69585e2503c126855529944a9dad5baddd2970cdc18c2fcd8bc2f0c"
GPU_SPECS = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
)
MACRO_ETFS = ("TLT", "SHY", "HYG", "IEF")
ARCHITECTURES = ((128, 96, 2, 0, 0), (224, 224, 4, 24, 0), (256, 416, 4, 24, 8))
REGIME_WINDOW = 21
K = TRAIN_WARMUP = 4
CORE = 16
INITIAL_EPOCHS = 12
REFIT_EPOCHS = 4
LR, WEIGHT_DECAY, CLIP = 0.0003, 0.01, 1.0
IMPACT = 0.001
CONTROL_TOLERANCE = 2e-5  # Per-day net return; the reference was fit with FP32 on a T4.


def registration():
    return {
        "schema": "bayn.research.alpha65.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "authority_state": "OBSERVE",
        "arms": list(LABELS),
        "scaling_architectures": dict(zip(LABELS[1:], map(list, ARCHITECTURES), strict=True)),
        "architecture_columns": ["width", "swiglu_width", "blocks", "macro_embedding_width", "attention_heads"],
        "source": {
            "dev": [DEV_START, DEV_END],
            "stocks": len(STOCKS),
            "daily_sha256": DAILY_SHA256,
            "panel_sha256": PANEL_SHA256,
            "pack_sha256": EXACT_DAILY_MANIFEST,
            "alpha58_artifact_index_sha256": CONTROL_INDEX,
            "original_vintage_inputs_sha256": ORIGINAL_INPUTS,
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "conditioning_etfs": ["SPY", *MACRO_ETFS],
            "crypto": 0,
            "sealed_looks": 0,
        },
        "control": {
            "policy": "ALPHA-58 res_tug_xbrl:K4, unmodified expert recipe and seed aggregation",
            "reference_path_daily_tolerance": CONTROL_TOLERANCE,
        },
        "training": {
            "seeds": list(SEEDS),
            "warmup_decisions": TRAIN_WARMUP,
            "core_decisions": CORE,
            "warmup_gradient": "detached; pre-roll outside the rolling fit crop; reset only at a true gap",
            "tail": "mask beyond the last admitted label; no trade or loss for padded core slots",
            "fit_history_sessions": FIT_HISTORY,
            "refit_every_sessions": REFIT_EVERY,
            "first_training_feature_session_index": FEATURE_START,
            "first_review_session_index": WARMUP,
            "fit_phase": 0,
            "epochs": {"initial": INITIAL_EPOCHS, "refit_with_new_labels": REFIT_EPOCHS},
            "optimizer": "AdamW with per-origin cosine decay and global gradient clipping",
            "learning_rate": LR,
            "weight_decay": WEIGHT_DECAY,
            "gradient_clip": CLIP,
            "objective": "negative daily log growth, scored on core only",
            "fee_bp": 5,
            "stock_features": "ALPHA-42 26 close-known features + 5 original-vintage XBRL ranks + 5 availability flags",
            "macro_features": [
                "SPY trailing log return and realized vol",
                "TLT minus SHY trailing log return",
                "HYG minus IEF trailing log return",
                "Macro V3 trailing log return and realized vol",
            ],
            "macro_window_sessions": REGIME_WINDOW,
        },
        "replay": {
            "tranches": K,
            "cadence": CADENCE,
            "phases": list(range(CADENCE)),
            "pool": "equal mean of independent daily replays, not average Sharpe",
            "sizing": "exact ALPHA-58 float64 risk projection on each tranche and after blending",
            "risk_limits": AUDIT_LIMITS,
            "daily_marking": "next open; defer whole book using the common available-name support, carry stale marks",
            "impact_coefficient": IMPACT,
            "impact_formula": "coefficient times sum of squared per-name traded fractions of pre-cost NAV",
            "execution_cost_basis": "actual trades to post-cost target weights",
            "fees_bp": list(COSTS),
            "zero_fee_formal_input": "borrow only; no fee or impact to avoid double charging",
            "annual_short_borrow": BORROW,
        },
        "cpcv": {"groups": GROUPS, "test_groups": TEST_GROUPS, "folds": 20, "purge": PURGE, "embargo": EMBARGO},
        "causality": {
            "probes": ["stock prices", "SPY", "Macro V3", "original XBRL filings"],
            "cuts": "three full-development review quartiles and each fold at the review midpoint",
            "prefix": "bitwise; fitting inputs and realized label windows verified before reusing prefix checkpoints",
        },
        "bootstrap": {"draws": BOOTSTRAP_DRAWS, "mean_block": BLOCK_LENGTH, "seed": BOOTSTRAP_SEED},
        "selection": "highest 5 bp phase-pooled Sharpe among the three seed ensembles; ties follow arm order",
        "shadow": "B0 + Macro V3 against leader, frozen ALPHA-58, and both; paired stationary intervals",
        "compute": {
            "accelerators": [list(spec) for spec in GPU_SPECS],
            "training": "NVIDIA CUDA with native BF16; no CPU fallback",
            "replay": "NVIDIA CUDA FP64",
            "slot_wait_seconds": 90,
            "minimum_fallback_pause_seconds": 15,
            "lease_minutes": 60,
        },
    }
