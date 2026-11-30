"""Frozen development-only ALPHA-62 design."""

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
