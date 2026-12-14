"""Fixed development study design, shared by the launcher, trainer and verifier."""

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.experiments.alpha58_protocol import AUDIT_LIMITS, ETFS
from bayn_research.models.alpha42_features import CADENCE, FEATURE_START, WARMUP
from bayn_research.playground.context import PROMOTION_GATES
from bayn_research.playground.evaluate import ANTI_OVERFIT, COSTS, EMBARGO, PURGE

EXPERIMENT = "ALPHA-63"
CUDA_SCHEMA = "bayn.research.alpha63.cuda.v1"
HYPOTHESIS = (
    "Nine return quantiles and a causal, bounded K4 decay policy improve development net log-growth "
    "over equal K4, with a separate peer-orthogonal arm for incremental MetaAllocator lift."
)
LABELS = ("dist_q9_cvar_k4", "dist_q9_dyn_decay_k4", "dist_q9_sleeve4_ortho_k4")
PRIMARY = LABELS[1]
SEEDS = (42, 217, 441, 809, 1301, 2017, 3023, 4001, 5003, 6011)
TAUS = (0.05, 0.10, 0.20, 0.35, 0.50, 0.65, 0.80, 0.90, 0.95)
HORIZONS = (1, 5, 10, 21, 63, 126, 252)
WARMUP_SESSIONS, FIRST_FEATURE = WARMUP, FEATURE_START
REFIT_SESSIONS, MIN_MATURITY_GAP = 365, 20
TRANCHES, TRAJECTORY, BATCH = 4, 6, 2
WIDTH, HEADS, DROPOUT = 256, 8, 0.15
LEARNING_RATE, WEIGHT_DECAY, EMA_DECAY, GRADIENT_CLIP = 3e-4, 0.01, 0.98, 1.0
TARGET_SECONDS, MIN_SECONDS, MAX_SECONDS = 1550, 1200, 1920
MAX_RESULT_BYTES = 450_000
EXECUTION_PLAN = {
    "schema": "bayn.research.alpha63.cuda-engineering.v1",
    "training_batches": [96, 48, 16, BATCH],
    "minimum_steps_per_fit": 8,
    "maximum_warmup_vram_fraction": 0.80,
    "selection": "Largest batch with a finite timed optimizer fit inside the preregistered duration and memory.",
    "projection": "Device-resident FP64 repair checked against the ALPHA-58 sizing reference before fitting.",
    "tensor_saturation": "Twenty consecutive full minutes at >=90% exclusive Tensor Active, sampled at 10 Hz.",
}
MARKET_SHA256 = "2f49f1527c07171fb9c250273cae74cad6b25edfb581f0a832614f8fb2a30def"
PEER58_INDEX = "7fe03c0514e8e543afbdf111e1672e328c117cc4c5a4e64180bfbd30d6ce2ebd"
COHORT = "alpha63-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i}" for i in ("A", "B", "C"))
GATE_NAMES = frozenset(
    (
        "sharpe_5bp",
        "sharpe_10bp",
        "rho_B0",
        "rho_MacroV3",
        "distinct_trials",
        "pbo",
        "dsr",
        "positive_folds",
        "marginal_sharpe_lift",
        "causality",
        "ex_top_1",
        "inverse_vol_20",
        "one_day_execution_lag",
        "phase_average",
    )
)


def registration():
    return {
        "schema": "bayn.research.alpha63.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "arms": list(LABELS),
        "primary": PRIMARY,
        "authority_state": "OBSERVE",
        "source": {
            "dev": [DEV_START, DEV_END],
            "sealed_looks": 0,
            "crypto_observations": 0,
            "stock_count": len(STOCKS),
            "conditioning_etfs": list(ETFS),
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "alpha54_market_export_sha256": MARKET_SHA256,
            "sec": "Original filing accession, filed date and period, available after one full exchange session.",
        },
        "features": {
            "return_horizons": list(HORIZONS),
            "stock": "Returns, summed log overnight and intraday returns, VWAP pressure, upside/downside semivol, "
            "Amihud, SPY beta and residual vol, Macro V3 beta, and original quarterly levels and YoY growth.",
            "macro": "23 ETF returns and volatility, SPY realized vol, and daily/trailing cross-sectional dispersion.",
            "normalization": "Same-close stock cross-section, fixed macro scales, explicit missingness.",
        },
        "model": {
            "width": WIDTH,
            "grn_layers": 4,
            "attention_layers": 2,
            "heads": HEADS,
            "dropout": DROPOUT,
            "architecture": "Scalar variable embeddings gated by stock-local VSN, pre-LN SiLU GRNs, "
            "FiLM macro conditioning and masked cross-stock attention.",
            "quantiles": list(TAUS),
            "parameters": [2_000_000, 2_800_000],
            "head": "Median-centered cumulative positive softplus steps; FP32 monotonic output.",
        },
        "training": {
            "seeds": list(SEEDS),
            "combination": "Equal mean of all ten quantile surfaces and tranche gates before sizing each arm. "
            "The primary and the complete three-arm family are fixed; seeds are not selectable.",
            "walk_forward": "Cold, deterministic expanding-window refits; reuse an identical admitted fit population "
            "without using later labels. Labels and the entire portfolio trajectory must lie inside one admitted span.",
            "warmup_sessions": WARMUP,
            "first_feature_index": FIRST_FEATURE,
            "refit_interval_sessions": REFIT_SESSIONS,
            "minimum_label_maturity_gap_sessions": MIN_MATURITY_GAP,
            "consecutive_decisions": TRAJECTORY,
            "trajectory_batch": BATCH,
            "learning_rate": LEARNING_RATE,
            "adamw_weight_decay": WEIGHT_DECAY,
            "ema_decay": EMA_DECAY,
            "max_gradient_norm": GRADIENT_CLIP,
            "objective": "Pinball + 9-node quadrature CRPS, minus net next-open log wealth at 5 bp plus empirical "
            "CVaR-5% on daily portfolio loss. Warm up 10% then cosine decay. Fit sizing is exact forward with "
            "a continuous nullspace-sizing derivative. Arm C adds past ALPHA-50/58 rank decorrelation.",
        },
        "book": {
            "cadence_sessions": CADENCE,
            "phase_offsets": list(range(CADENCE)),
            "tranches": TRANCHES,
            "execution": "Next open, defer the whole rebalance if any required open is missing, calendar-day borrow.",
            "certainty_equivalent": "Q50 + 0.25 * (Q90 + Q10 - 2*Q50) - 0.25 * (Q50 - Q05).",
            "dynamic_gate": "Four staggered tranches, conditioned on SPY volatility and dispersion only.",
            "tranche_weight_bounds": [0.10, 0.45],
            "freshest_weight_bounds": [0.15, 0.45],
            "projection": "ALPHA-58 causal FP64 {1, beta_SPY, beta_MacroV3}, sector net <= 0.15, "
            "10% cap on diagonal risk share and 10% annualized forecast vol, before and after overlap.",
            "audit_limits": AUDIT_LIMITS,
        },
        "compute": {
            "target": "Google Colab NVIDIA CUDA",
            "accelerator_order": ["H100", "G4", "A100 HIGHMEM", "A100", "L4", "T4 HIGHMEM", "T4"],
            "precision": "Native BF16 where supported; FP16 with loss scaling on T4; no CPU training fallback.",
            "step_budget": "Measured warmup throughput, calculated once before scoring.",
            "training_target_seconds": TARGET_SECONDS,
            "training_bounds_seconds": [MIN_SECONDS, MAX_SECONDS],
            "lease_minutes": 60,
            "slot_retry_seconds": 90,
            "slot_budget_seconds": 3000,
            "poll_seconds": 60,
            "chunk_kib": 180,
            "result_zip_bytes_exclusive": MAX_RESULT_BYTES,
        },
        "review": {
            "canonical_gate_names": sorted(GATE_NAMES),
            "canonical_thresholds": PROMOTION_GATES | ANTI_OVERFIT,
            "costs_bp": list(COSTS),
            "cpcv": {"groups": 6, "test_groups": 3, "splits": 20, "purge": PURGE, "embargo": EMBARGO},
            "prefix_probes": "3 quartiles and all 20 held-out midpoints; canonical stock perturbation plus "
            "independent SPY/ETF, Macro V3 and original filing perturbations.",
            "bootstrap": {"draws": 20_000, "mean_block": 20, "seed": 6363},
            "shadow": [
                "B0+MacroV3",
                "primary alone",
                "primary + ALPHA-50",
                "primary + ALPHA-58",
                "primary + ALPHA-50 + ALPHA-58",
            ],
            "rho_alpha50_abs_max": 0.35,
            "rho_macro_v3_abs_max": 0.20,
            "turnover_target_multiple": [6, 9],
        },
    }
