"""Fixed ALPHA-60 dev-only protocol."""

from itertools import product

from bayn_research.experiments.alpha44_protocol import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    COSTS,
    FACTORS,
    GROUPS,
    TEST_GROUPS,
)
from bayn_research.experiments.alpha49_protocol import PHASES, REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha50_protocol import DEPTHS
from bayn_research.experiments.alpha56_protocol import ETFS
from bayn_research.models.alpha42_features import BORROW, CADENCE, EMBARGO, PURGE, VOL_TARGET

EXPERIMENT = "ALPHA-60"
CUDA_SCHEMA = "bayn.research.alpha60.cuda.v1"
HYPOTHESIS = (
    "Causal spatial-temporal factor-graph attention, ETF FiLM and original-vintage XBRL trained through "
    "net log growth can improve on ALPHA-50 or add independent compounding to its MetaAllocator book."
)
MODELS = ("temporal_only", "graph_only", "st_no_macro", "st_no_xbrl", "st_full")
BLEND = "st_plus_xbrl_blend"
ARMS = tuple(product((*MODELS, BLEND), DEPTHS))
LABELS = tuple(f"{name}:K{depth}" for name, depth in ARMS)
PRIMARY = f"{BLEND}:K4"
PRIMARY_INDEX = LABELS.index(PRIMARY)
SEEDS = (42, 217, 441, 809, 1301)
WARMUP, WINDOW, STRIDE = 252, 60, 2
CORRELATION, MACRO_BETA, REFIT = 63, 126, 220
WIDTH, HEADS, LAYERS, HIDDEN = 128, 8, 4, 256
DROPOUT, DROP_PATH = 0.15, 0.10
EPOCH_MIN, EPOCH_TARGET, EPOCH_MAX = 35, 40, 45
EPOCH_HEADROOM = 1.15
FIT_DECISIONS = 24
LR, WEIGHT_DECAY, L2, CLIP, FEE = 3e-4, 1e-2, 1e-4, 1.0, 5e-4
SECTOR_CAP, NEUTRALITY_TOL = 0.15, 1e-10
LEASE_MINUTES, SAFETY_MINUTES, POLL_SECONDS, RETRY_SECONDS = 60, 10, 60, 75
# This ceiling includes inference, replay and canonical evaluation, not just CUDA optimization.
# The transport further bounds the worker by the wall time actually left after upload.
WORKER_SECONDS = (LEASE_MINUTES - SAFETY_MINUTES - 5) * 60
RESULT_BYTES = 450_000
MIN_TRAINING_SECONDS = 900
PRICE_ONLY = tuple(i for i, (name, _) in enumerate(ARMS) if name == "st_no_xbrl")
FOLD_FEES = (5, 10)
REPORT_COSTS = (0, 5, 10)
ALPHA50_INDEX = (
    "s3://agents-artifacts/bayn-research-results/ALPHA-50/"
    "9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2.artifact-index.json"
)
COHORT = "alpha60-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))
RISK_CHANNELS = (
    "beta_spy_63",
    "beta_macro_v3_126",
    "close_vwap",
    "garman_klass_21",
    "rogers_satchell_21",
    "skew_63",
    "downside_63",
    "amihud_21",
    "dvol_shock_21_126",
)
MOMENTUM = (5, 20, 60, 126)
PRICE_CHANNELS = (
    *(f"residual_momentum_{h}" for h in MOMENTUM),
    "overnight_1",
    "intraday_1",
    "tug_1",
    *(f"{name}_{h}" for h in (5, 20, 60) for name in ("overnight", "intraday", "tug")),
    *RISK_CHANNELS,
)
MACRO_CHANNELS = ("trend_21", "trend_63", "realized_vol_21")


def registration():
    return {
        "schema": "bayn.research.alpha60.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "primary": PRIMARY,
        "arms": list(LABELS),
        "authority_state": "OBSERVE",
        "source": {
            "development": ["2016-01-04", "2023-12-29"],
            "stocks": 138,
            "condition_only_etfs": list(ETFS),
            "crypto": 0,
            "sealed_looks": 0,
            "filing_availability": "original accession and period; after one full session following filing",
        },
        "model": {
            "width": WIDTH,
            "heads": HEADS,
            "blocks": LAYERS,
            "ff_width": HIDDEN,
            "price_channels": list(PRICE_CHANNELS),
            "filing_channels": list(FACTORS),
            "scaling": "per-date and per-channel stock population z-score, clipped to ±4; undefined is neutral",
            "window": WINDOW,
            "stride": STRIDE,
            "temporal_tokens": "right-aligned means of two available sessions, with sinusoidal positions",
            "graph": "current date, 138 stocks, quote mask, 11-sector edges and trailing 63-session correlation",
            "macro": {
                "token_channels": list(MACRO_CHANNELS),
                "context": ["HYG minus IEF 21d trend", "TLT 63d trend", "equity return dispersion"],
                "modulation": "attention pooling across 23 ETF tokens and four block-specific FiLM layers",
            },
            "dropout": DROPOUT,
            "maximum_stochastic_depth": DROP_PATH,
            "conviction": "alpha * sigmoid(-logvar)^0.5",
            "ensemble": {"st_full": 0.7, "parameter_free_xbrl": 0.3},
        },
        "cpcv": {
            "groups": GROUPS,
            "test_groups": TEST_GROUPS,
            "splits": 20,
            "purge": PURGE,
            "embargo": EMBARGO,
            "native_phases": list(PHASES),
            "warmup": WARMUP,
            "fit_interval": "[t-59, t+10] entirely fit-admitted; no observation after the refit close",
            "warmup_fit": "pre-review history is eligible except the pre-test extension of the first purge",
        },
        "training": {
            "seeds": list(SEEDS),
            "epochs_per_fold_seed_model": [EPOCH_MIN, EPOCH_TARGET, EPOCH_MAX],
            "refit_sessions": REFIT,
            "cadence_sessions": CADENCE,
            "batch": FIT_DECISIONS,
            "recent_decisions_per_epoch": FIT_DECISIONS,
            "equivalent_fit_states": "share only identical seeds, optimizer ancestry and mature training inputs",
            "optimizer": "AdamW, cosine learning rate and clipped gradient norm",
            "lr": LR,
            "weight_decay": WEIGHT_DECAY,
            "gradient_clip": CLIP,
            "objective": "-Sharpe - 0.5*mean(log1p(net_return)) + L2 * mean(parameter^2)",
            "projection_gradient": "exact K4 forward repair; straight-through derivative of the neutral aim",
            "l2": L2,
            "traded_notional_fee": FEE,
            "annual_short_borrow": BORROW,
            "label": "next open through tenth close; stale/missing legs excluded from the training label only",
        },
        "book": {
            "nullspace": ["dollar", "SPY beta 63d", "Macro V3 beta 126d"],
            "neutrality_tolerance": NEUTRALITY_TOL,
            "sector_net_cap": SECTOR_CAP,
            "risk_repair_limit": REPAIR_LIMIT,
            "risk_repair_steps": REPAIR_STEPS,
            "gross_ceiling": 1.0,
            "volatility_ceiling": VOL_TARGET,
            "costs_bp": list(COSTS),
            "depths": list(DEPTHS),
            "missing_open_policy": "whole-book next-quoted open deferral",
        },
        "causality": {"canonical_stock_probes": 23, "joint_price_etf_probes": 23, "original_filing_probes": 23},
        "bootstrap": {"draws": BOOTSTRAP_DRAWS, "mean_block": BLOCK_LENGTH, "seed": BOOTSTRAP_SEED},
        "compute": {
            "accelerators": ["H100", "G4", "A100 HIGHMEM", "A100", "L4", "T4 HIGHMEM", "T4"],
            "lease_minutes": LEASE_MINUTES,
            "safety_minutes": SAFETY_MINUTES,
            "slot_retry_seconds": RETRY_SECONDS,
            "poll_seconds": POLL_SECONDS,
            "chunk_kib": 180,
            "cpu_fallback": False,
            "worker_seconds_limit": WORKER_SECONDS,
            "epoch_forecast_headroom": EPOCH_HEADROOM,
            "minimum_training_seconds": MIN_TRAINING_SECONDS,
            "precision": "native BF16 on Ampere and newer; FP16 plus GradScaler on Turing",
            "result_zip_max_bytes": RESULT_BYTES,
        },
        "comparisons": {
            "alpha50_index": ALPHA50_INDEX,
            "absolute_alpha50_correlation_below": 0.65,
            "canonical_gates_unchanged": True,
            "pooled_sharpe_min_5_10bp": [1.65, 1.55],
            "realized_vol": [0.045, 0.060],
            "shadow_min_annual_bp": 15,
            "shadow_books": ["B0 + Macro V3 + ALPHA-60", "B0 + Macro V3 + ALPHA-50 + ALPHA-60"],
        },
    }
