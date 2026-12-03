"""The frozen ALPHA-61 design. No execution or sealed-evaluation authority."""

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.experiments.alpha54_protocol import ETFS
from bayn_research.playground.evaluate import COSTS, EMBARGO, PURGE

EXPERIMENT = "ALPHA-61"
HYPOTHESIS = (
    "A deep CA5-style asset-pricing autoencoder and exact-cost four-tranche control can improve "
    "development shadow log-growth without taking B0 or Macro V3 exposure. A separate arm penalizes "
    "trailing ALPHA-50 exposure to test incremental diversification."
)
LABELS = ("ca5_conv_control_k8", "ca5_macro_film_k12", "ca5_orthogonal_complement")
MEMBER_IDS = tuple(f"{EXPERIMENT}-GRAPH-{i:02d}" for i in range(1, len(LABELS) + 1))
COHORT = "alpha61-dev-cuda-graph-repeat"
SEEDS = (61, 217, 441, 809, 1301, 2027, 3559, 5147, 7537, 10103)
LATENT = (8, 12, 8)
HISTORY, WINDOW = 60, 40
FIRST_FIT, WARMUP, REFIT = 126, 555, 365
HORIZONS = (1, 3, 5, 10, 20, 60, 126, 252)
RECONSTRUCTION = (1, 5, 10, 20, 40)
CADENCE, TRANCHES, GAP = 10, 4, 20
BETA_WINDOW, BETA_PAIRS = 126, 63
SECTOR_CAP, GROSS_LIMIT = 0.15, 1.0
# Four ETF arrays (daily/5d/20d returns and vol) precede the named macro aggregates.
REGIME_INPUTS = (*range(3 * len(ETFS), 4 * len(ETFS)), 4 * len(ETFS) + 3, 4 * len(ETFS) + 7)
LEARNING_RATE, WEIGHT_DECAY, EMA_DECAY = 0.0008, 0.01, 0.995
FEE, BORROW = 0.0005, 0.005
MIN_PARAMETERS, MAX_PARAMETERS = 1_800_000, 2_600_000
TARGET_SECONDS, MIN_SECONDS, MAX_SECONDS = 1620, 1200, 2400
SLOT_SECONDS, SLOT_DEADLINE = 90, 35 * 60
RESULT_BYTES = 450_000
UTIL_MEDIAN, UTIL_P10, UTIL_MIN_SAMPLES = 90, 70, 90
REFERENCE_SOURCE = "eee83bfff15eaed01fbbd0d672d20dfd46889042"
GPU_SPECS = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)
BASELINE_INDEX = "9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2"
QUALITY = ("gross_profit_to_assets", "roa", "cash_flow_to_assets", "cash_accrual_quality", "sue_roa", "asset_growth")


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha61.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "authority_state": "OBSERVE",
        "compute_repeat": {
            "reference_source": REFERENCE_SOURCE,
            "reason": "The first run met the duration requirement but sampled 22% median GPU utilization.",
            "selection": "Keep the first run as the primary economic observation. Repeats test throughput and "
            "causal device execution; their diagnostics are retained and cannot replace the first observation.",
            "inference_rule": "Use a frozen CUDA predictor for every seed and one causal dot product per output date. "
            "A frozen live prefix probe must pass before starting the long repeat.",
        },
        "sealed_looks": 0,
        "source": {
            "development": [DEV_START, DEV_END],
            "stocks": list(STOCKS),
            "conditioning_etfs": list(ETFS),
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "market": "authenticated alpha14-inputs.ts alpha54 export",
            "filings": "original-period Company Facts from ALPHA-57 fetch-facts; usable after a complete next session",
            "alpha50_phase_index_sha256": BASELINE_INDEX,
            "crypto_observations": 0,
        },
        "features": {
            "session_horizons": HORIZONS,
            "prices": "OHLCV+VWAP, momentum, overnight/intraday, realized and downside vol, range/location, "
            "volume surprise, Amihud, causal SPY residual beta and idiosyncratic volatility",
            "filings": QUALITY,
            "macro": "all 23 ETF states, term and credit spread proxies, sector breadth/dispersion, trailing Macro V3",
            "normalization": "close-known daily stock cross-sectional centered ranks and z-scores; "
            "ETF/macro trailing 126-session z-score; explicit missing-value indicators",
        },
        "arms": [
            {"id": label, "latent_factors": k, **extra}
            for label, k, extra in zip(
                LABELS,
                LATENT,
                (
                    {},
                    {
                        "stock_transformer": [2, 192, 6],
                        "macro_gross_multiplier": [0.75, 1.0],
                        "macro_gross_features": "causal ETF and Macro V3 volatilities and sector dispersion only",
                    },
                    {"penalty": "squared target exposure to rolling close-known ALPHA-50 beta", "abs_rho_lt": 0.35},
                ),
                strict=True,
            )
        ],
        "architecture": {
            "temporal": "160-wide four Pre-LN/SiLU residual Conv1D blocks, causal kernels 3/7/21, "
            "dilations 1/2/3, 40-day recent receptive field plus a 21-tap older branch covering days 40 to 60",
            "stock": "cross-sectional attention pooling plus stock betas and idiosyncratic alpha",
            "factor": "256-wide four FiLM residual blocks; realized characteristic-managed portfolios "
            "used only in training; causal trailing characteristic-managed portfolios for prediction",
            "reconstruction_horizons": RECONSTRUCTION,
            "parameters": [MIN_PARAMETERS, MAX_PARAMETERS],
            "portfolio": "smooth signed softmax, four same-phase 10-session tranches, reproject the aggregate",
            "projection": {
                "factors": ["1", "beta_SPY", "beta_MacroV3"],
                "beta_window": BETA_WINDOW,
                "min_paired": BETA_PAIRS,
                "absolute_sector_net_max": SECTOR_CAP,
                "gross_max": GROSS_LIMIT,
            },
        },
        "training": {
            "seeds": SEEDS,
            "first_training_signal_index": FIRST_FIT,
            "first_review_index": WARMUP,
            "refit_sessions": REFIT,
            "minimum_gap_after_last_label": GAP,
            "cpcv": {"groups": 6, "test_groups": 3, "splits": 20, "purge": PURGE, "embargo": EMBARGO},
            "optimizer": {"name": "AdamW", "lr": LEARNING_RATE, "weight_decay": WEIGHT_DECAY, "clip_norm": 1.0},
            "schedule": "CUDA warmup_benchmark, fixed steps per arm, 10% warmup and cosine, "
            "chronological EMA warm start and expanding eligible trajectory pool",
            "ema": EMA_DECAY,
            "loss": "5-bp full traded-notional costs, calendar borrow, mean negative log wealth and "
            "Sharpe, worst 5% empirical CVaR, smooth L1 turnover, multi-horizon return MSE "
            "and latent correlation penalty",
        },
        "compute": {
            "provider": "Google Colab CUDA only",
            "scheduling": "Reusable CUDA graphs for the same per-seed optimizer, with independent state resets",
            "sustained_utilization_evidence": {
                "minimum_timed_training_samples": UTIL_MIN_SAMPLES,
                "median_whole_gpu_utilization_at_least": UTIL_MEDIAN,
                "tenth_percentile_whole_gpu_utilization_at_least": UTIL_P10,
                "also_require_sampled_tensor_core_kernels": True,
                "individual_tensor_pipeline_hardware_counter": "not inferred from whole-GPU utilization",
            },
            "gpu_order": GPU_SPECS,
            "precision": {"T4": "float16", "others": "bfloat16"},
            "training_seconds": [MIN_SECONDS, TARGET_SECONDS, MAX_SECONDS],
            "lease_minutes": 60,
            "upload_chunk_bytes": 180 * 1024,
            "poll_seconds": 60,
            "capacity_retry_seconds": SLOT_SECONDS,
            "capacity_timeout_seconds": SLOT_DEADLINE,
            "result_zip_lzma_upper_bytes": RESULT_BYTES,
        },
        "evaluation": {
            "selection": "highest 5 bp phase-pooled Sharpe among causal, Macro-V3-eligible arms; "
            "tie by total log growth then arm order; no eligible arm means no qualifying selection "
            "(report highest Sharpe only as a diagnostic)",
            "cost_bps": COSTS,
            "canonical_gates": 14,
            "phase_pooled_cpcv": True,
            "worst_ex_sector": "all 11 sector removals, scores and fixed canonical economic gates",
            "recursive": "preregistered three-arm retrospective cohort, no prospective credit",
            "allocator": "matched B0+MacroV3, ALPHA-50 alone, ALPHA-61 alone, and both",
        },
    }
