"""Frozen development-only ALPHA-62 design."""

import json

from bayn_research.experiments.alpha32_protocol import BORROW, FEES, FIRST, LAST, SESSIONS, SLOTS, STOCKS

EXPERIMENT = "ALPHA-62"
HYPOTHESIS = (
    "Five-minute equity SIP paths carry persistent flow and liquidity information that survives 5-15 bp costs "
    "in a 10-session staggered, four-tranche book and adds shadow growth alongside B0, Macro V3, ALPHA-50 and ALPHA-58."
)
ARMS = ("sip_hier_transformer_k4", "sip_decomp_overnight_vpin_k4", "sip_ensemble_alpha58_ortho_k4")
PRIMARY = ARMS[0]
SEEDS = (42, 217, 441, 809, 1301, 1709, 2003, 2801)
BARS = 5_323_191
WARMUP, HISTORY, STAGGER, TRANCHES = 555, 20, 10, 4
PURGE, EMBARGO, REFIT, LABEL = 20, 5, 126, 20
PRETRAIN_ENDS = (252, 378, WARMUP - PURGE)
GROSS, CAP, INNER_CAP = 0.8, 0.12, 0.118
BETA_WINDOW, MIN_PAIRS = 126, 63
TARGET_CUDA_SECONDS = 1_500
RESULT_LIMIT = 450_000
WAIT_SECONDS, WAIT_LIMIT = 90, 45 * 60
ARCHIVE_SHA = "d0d9c0a988e18516d9dee757cbbc7e720d6a8825c05beb3b90a4138d11fff1b3"
ALPHA58_INDEX_SHA = "7fe03c0514e8e543afbdf111e1672e328c117cc4c5a4e64180bfbd30d6ce2ebd"
REPEAT = "ALPHA-62-CUDA-GRAPH"
ORIGINAL_INDEX_SHA = "4bdc1a2ba5e7ce142e35f8817a362b07fc1b5aff8c1bdc7b946d19b51d7d4c36"
INPUT_HASHES = {
    "companions.npz": "f40d2d7f59577c0ac9abf8fa83e9bdf5874fe0687ded2ac7e3f8781fdda3faef",
    "equity.npz": "d17c82a1a34a0353c7593af8826043e685373e3612abf0380bd36948a6292d01",
}
MAX_WINDOW_UPDATES, CAPTURE_GROUP = 32_768, 32
MIN_BUSY_SAMPLES, BUSY_THRESHOLD = 1200, 90
ACTIVATION_REPEAT = "ALPHA-62-ACTIVATION-PROFILE"
FUSION_REPEAT = "ALPHA-62-PORTFOLIO-FUSION"
ENCODER_REPEAT = "ALPHA-62-ENCODER-LAYOUT"
PROFILE_HZ, PROFILE_WINDOW_SECONDS = 20, 8
PROFILE_MODES = ("checkpointed", "retained", "packed")
PROFILE_PLAN = (
    (ARMS[0], PROFILE_MODES),
    (ARMS[1], PROFILE_MODES[:1]),
    (ARMS[2], PROFILE_MODES[::-1]),
)
FUSION_PLAN = (
    (ARMS[0], ("retained", "fused")),
    (ARMS[1], ("fused", "retained")),
    (ARMS[2], ("retained", "fused")),
)
ENCODER_PLAN = (
    (ARMS[0], ("fused", "nhwc")),
    (ARMS[1], ("nhwc", "fused")),
    (ARMS[2], ("fused", "nhwc")),
)

# Fixed issuer groups for exclusion stress, not historical GICS inputs or portfolio constraints.
SECTOR_GROUPS = {
    "semiconductors_hardware": (
        "ALAB AMAT AMD ARM ASML AVGO COHR CRDO INTC KLAC LITE LRCX MRVL MU NVDA SNDK SMCI TSM WDC"
    ),
    "software_networking": "ANET APP CRWD MSFT NET NOW ORCL PANW PLTR SNOW",
    "digital_media": "GOOGL META NFLX SPOT",
    "consumer_transport": "AAPL AMZN SHOP TSLA UBER",
    "financial_services": "COIN HOOD MSTR SOFI",
    "power_industrials": "CEG GEV VRT VST",
}
assert sorted(stock for names in SECTOR_GROUPS.values() for stock in names.split()) == sorted(STOCKS)


def registration():
    return {
        "schema": "bayn.research.alpha62.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "authority_state": "OBSERVE",
        "source": {
            "dev": [FIRST, LAST],
            "sessions": SESSIONS,
            "padded_slots": SLOTS,
            "admitted_bars": BARS,
            "stocks": list(STOCKS),
            "archive_sha256": ARCHIVE_SHA,
            "baseline": ["B0", "Macro V3"],
            "etf_references": ["SPY", "SHY"],
            "crypto_observations": 0,
            "sealed_looks": 0,
        },
        "arms": {
            ARMS[0]: "Width 128 parallel Conv1D 3/6/12, 3 four-head slot blocks and attention pool, "
            "width 160 three causal dilated convs and two four-head stock blocks.",
            ARMS[1]: "Width 192 decomposed-flow daily inputs, four causal residual temporal convs, "
            "four stock blocks and close-known macro-volatility gating.",
            ARMS[2]: "Hierarchical encoder with loss penalties on 5d reversal, 21d momentum and "
            "Macro V3 net P&L correlation.",
        },
        "primary": PRIMARY,
        "training": {
            "seeds": list(SEEDS),
            "history": HISTORY,
            "burn_in_train_ends_exclusive": list(PRETRAIN_ENDS),
            "review_start_index": WARMUP,
            "loss": "K4 next-open signed NAV log growth, Sharpe and turnover with exact 5 bp fees and 50 bp borrow.",
            "optimizer": "AdamW, 10% cosine warmup, EMA 0.97; no checkpoint selection by review outcomes.",
            "review_refits": "Freeze each burn-in encoder. Refit per-seed causal score calibration on each expanding "
            "train-only prefix, including the common burn-in. Calibrate using 20-session next-open labels "
            "and require every session in a label wholly admitted and matured before the 20-session gap.",
            "refit_every": REFIT,
            "label_sessions": LABEL,
        },
        "book": {
            "cadence": STAGGER,
            "tranches": TRANCHES,
            "cycle": STAGGER * TRANCHES,
            "phases": list(range(STAGGER)),
            "max_gross": GROSS,
            "max_single_name_gross_share": CAP,
            "max_single_name_diagonal_variance_share": CAP,
            "neutrality": ["dollar", "SPY beta", "Macro V3 beta"],
            "beta_window": BETA_WINDOW,
            "beta_minimum_pairs": MIN_PAIRS,
            "execution": "Next-open; defer the whole order across unquoted opens. Charge all trading legs and borrow.",
            "cost_bps": list(FEES),
            "annual_short_borrow": BORROW,
        },
        "gates": {
            "canonical": "Unchanged bayn-playground 14 development gates, all trials and all 10 phases.",
            "cpcv": {"groups": 6, "test_groups": 3, "splits": 20, "purge": PURGE, "embargo": EMBARGO},
            "additional": "All issuer-group exclusion stresses, paired stationary White RC/Hansen SPA (20,000 draws), "
            "recursive discovery and matched MetaAllocator control, candidate, peers and candidate with both peers.",
            "absolute_peer_correlation_target": 0.30,
            "sectors": {key: value.split() for key, value in SECTOR_GROUPS.items()},
        },
        "compute": {
            "target": "Google Colab CUDA",
            "target_cuda_training_seconds": TARGET_CUDA_SECONDS,
            "training_seconds_range": [1_200, 2_400],
            "H100_G4_A100_L4": "native bfloat16",
            "T4": "float16",
            "cpu_fallback": False,
            "lease_minutes": 60,
            "chunk_bytes": 180 * 1024,
            "poll_seconds": 60,
            "slot_retry_seconds": WAIT_SECONDS,
            "maximum_slot_wait_seconds": WAIT_LIMIT,
            "result_bytes_max": RESULT_LIMIT,
        },
    }


def compute_registration():
    return {
        "schema": "bayn.research.alpha62.compute-replication.v1",
        "replication": REPEAT,
        "original_artifact_index_sha256": ORIGINAL_INDEX_SHA,
        "input_sha256": INPUT_HASHES,
        "protocol": "Retain the parent ALPHA-62 preregistration, primary, arms, sample, loss, and all review gates.",
        "change": "Capture one real AdamW update per causal window in a CUDA Graph. Consume CUDA-resident "
        "episode indices, fixed by each registered seed, from a device cursor. Retain all attempted and "
        "actual updates; fixed training duration allows different update counts from the original run.",
        "budget": {
            "target_replayed_cuda_event_seconds": TARGET_CUDA_SECONDS,
            "window_updates_max": MAX_WINDOW_UPDATES,
            "queued_replays_max": CAPTURE_GROUP,
            "warmup_updates": 3,
            "timed_eager_updates_per_window": 4,
        },
        "hardware_evidence": {
            "collect_training_only": True,
            "sample_period_seconds": 1,
            "busy_threshold_percent": BUSY_THRESHOLD,
            "minimum_samples_above_threshold": MIN_BUSY_SAMPLES,
            "tensor_counter": "NVML_GPM_METRIC_ANY_TENSOR_UTIL",
            "on_missing_counter": "unverified, never infer saturation from kernel names or GPU-busy samples",
        },
        "disposition": "One compute replicate; retain both outcomes, never select an economic result by a rerun.",
        "sealed_looks": 0,
        "authority_state": "OBSERVE",
    }


def activation_registration():
    return {
        "schema": "bayn.research.alpha62.activation-profile.v1",
        "replication": ACTIVATION_REPEAT,
        "input_sha256": INPUT_HASHES,
        "graph_repeat_index_sha256": "0f6f9e0c87f1204888ca626827e9eada53ac41a7e89057e60c715f6c8bbf09df",
        "modes": {
            "checkpointed": "Exact CUDA Graph repeat optimizer, 10-day checkpointed slot encoder batches.",
            "retained": "Keep the same 10-day batches, saving the slot activations instead of recomputing them.",
            "packed": "Keep the saved activations and encode the same 50 real days in one batch.",
        },
        "plan": [[arm, list(modes)] for arm, modes in PROFILE_PLAN],
        "seed": SEEDS[0],
        "ends": list(PRETRAIN_ENDS),
        "window_cuda_event_seconds": PROFILE_WINDOW_SECONDS,
        "comparison": "Paired GPU-event seconds per actual optimizer update in the same arm and window. "
        "No predictions, review labels, promotion, or strategy selection.",
        "parity": {"maximum_absolute_loss_difference": 2e-5, "maximum_relative_l2_gradient_difference": 0.05},
        "hardware": {
            "source": "Nsight Systems device Tensor Active (not SM activity or Turing FP16+Tensor).",
            "measured_region": "NVTX range around timed CUDA Graph replays; no warmup/inference/profiler workload.",
            "frequency_hz": PROFILE_HZ,
            "minimum_samples_per_complete_second": PROFILE_HZ * 4 // 5,
            "qualification": "A variant warrants a long saturation qualification only if numerical parity holds "
            "and at least 90% of complete sampled seconds in each arm/window meet the direct Tensor Active threshold.",
            "tensor_active_threshold_percent": BUSY_THRESHOLD,
            "final_minimum_seconds": MIN_BUSY_SAMPLES,
        },
        "sealed_looks": 0,
        "authority_state": "OBSERVE",
    }


def fusion_registration():
    return {
        "schema": "bayn.research.alpha62.portfolio-fusion.v1",
        "replication": FUSION_REPEAT,
        "input_sha256": INPUT_HASHES,
        "activation_profile_index_sha256": "6064ca570e364dec2d760110ca7f825348cb4449afb6a1ecfc8d38c017c540c5",
        "change": "Compile only the unchanged score-to-loss portfolio region with TorchInductor fullgraph, "
        "with static shapes and no inner CUDA Graph. Use the same 10-day retained activation encoder in both "
        "arms of this comparison, the same causal draws, and the unchanged CUDA Graph AdamW step.",
        "plan": [[arm, list(modes)] for arm, modes in FUSION_PLAN],
        "seed": SEEDS[0],
        "ends": list(PRETRAIN_ENDS),
        "window_cuda_event_seconds": PROFILE_WINDOW_SECONDS,
        "parity": {
            "maximum_absolute_loss_difference": 2e-6,
            "maximum_relative_l2_gradient_difference": 0.01,
        },
        "hardware": {
            **activation_registration()["hardware"],
            "accepted_accelerators": ["H100", "G4", "A100", "L4"],
            "attribution": "External CUDA events inside the optimizer graph separately time score-to-loss "
            "and loss-to-score-gradient. Report cold compilation separately. NVTX whole-replay ranges "
            "still determine direct Tensor Active qualification.",
        },
        "disposition": "No new economic fit selection. Do not start a long repeat unless all three arms "
        "qualify under the unchanged direct Tensor Active rule.",
        "sealed_looks": 0,
        "authority_state": "OBSERVE",
    }


def encoder_registration():
    fusion = fusion_registration()
    return {
        "schema": "bayn.research.alpha62.encoder-layout.v1",
        "replication": ENCODER_REPEAT,
        "input_sha256": INPUT_HASHES,
        "portfolio_fusion_index_sha256": "f5c481840621b3cdd3f2cbae02eda7f1c8b1aa162b8b8ca3be75455fb73c9d73",
        "change": "Keep the same Conv1D filters, bias, zero padding, dilation and model parameters. "
        "Represent each convolution as singleton-height Conv2D with channels-last activations and filters. "
        "Both variants use retained 10-day activations and the same compiled portfolio loss.",
        "plan": [[arm, list(modes)] for arm, modes in ENCODER_PLAN],
        "seed": SEEDS[0],
        "ends": list(PRETRAIN_ENDS),
        "window_cuda_event_seconds": PROFILE_WINDOW_SECONDS,
        "parity": fusion["parity"],
        "hardware": {
            **fusion["hardware"],
            "attribution": "External CUDA events time feature-to-scores and score-gradient-to-parameter-gradient. "
            "Compare paired whole AdamW replays separately; use the direct Tensor Active counter over those replays, "
            "not over selected convolution kernels. Any missing complete second precludes qualification.",
        },
        "disposition": fusion["disposition"],
        "sealed_looks": 0,
        "authority_state": "OBSERVE",
    }


def registration_document():
    return {
        "study": registration(),
        "execution_annexes": {
            REPEAT: compute_registration(),
            ACTIVATION_REPEAT: activation_registration(),
            FUSION_REPEAT: fusion_registration(),
            ENCODER_REPEAT: encoder_registration(),
        },
    }


def registration_bytes(value):
    # The on-wire documents predate the study layout. Preserve their exact bytes through formatter and path changes.
    return (json.dumps(value, sort_keys=True, indent=2) + "\n").encode()
