"""Preregistered, dev-only ALPHA-48 study; importable without Torch or Colab."""

from dataclasses import asdict, dataclass

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.data.alpha39 import COUNT
from bayn_research.models.alpha42_features import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BORROW,
    CADENCE,
    EMBARGO,
    FIT_HISTORY,
    INITIAL_EPOCHS,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EPOCHS,
    REFIT_EVERY,
    RESIDUAL_NAMES,
    RISK_NAMES,
    SEEDS,
    TRAJECTORY,
    TUG_NAMES,
    VOL_TARGET,
    WARMUP,
)

EXPERIMENT = "ALPHA-48"
HYPOTHESIS = (
    "End-to-end smooth partial adjustment with quadratic turnover regularization and pre-trade netting of "
    "residual, tug, XBRL and SEC displacement aims preserves orthogonal net equity log growth."
)
MIXES = {
    "res_only": (1.00, 0.00, 0.00, 0.00),
    "res_tug": (0.60, 0.40, 0.00, 0.00),
    "res_tug_xbrl": (0.40, 0.25, 0.35, 0.00),
    "four_pillar": (0.35, 0.20, 0.25, 0.20),
}


@dataclass(frozen=True)
class Regime:
    name: str
    lambda0: float
    pen_l1: float
    c2: float


REGIMES = (
    Regime("gp_lam055_l2_02", 0.55, 1.0, 0.2),
    Regime("gp_lam040_l2_05", 0.40, 1.5, 0.5),
    Regime("gp_lam030_l2_10", 0.30, 2.0, 1.0),
)
LABELS = tuple(f"{mix}/{regime.name}" for regime in REGIMES for mix in MIXES)
PRIMARY = "four_pillar/gp_lam040_l2_05"
PHASES = tuple(range(CADENCE))
COSTS = (0, 2, 5, 10, 15)
FIT_COSTS = (5, 10)
SEC_REFRESH = 126
SEC_PACK_SHA256 = "57df950d4f4eb1bd81c982d9fec3cdd485a9c3d4ef07e32a820e0dc32a9da82e"
BOOTSTRAP_SEED = 4859
COHORT = "alpha48-dev-retrospective"
MEMBERS = tuple(f"ALPHA-48-{i:02d}" for i in range(1, len(LABELS) + 1))
GATES = {
    "sharpe_5bp": 1.10,
    "sharpe_10bp": 0.90,
    "canonical_sharpe_10bp": 1.00,
    "pbo_max": 0.25,
    "dsr_min": 0.95,
    "incumbent_abs_rho_lt": 0.20,
    "phase_execution_fraction": 1.0,
    "shadow_marginal_log_growth_gt": 0.0,
}


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha48.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "crypto_assets": 0,
        "development": [DEV_START, DEV_END],
        "stocks": STOCKS,
        "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
        "reference_etfs": {"SPY": "structural risk hedge only", "SHY": "allocator carry only"},
        "experts": {
            "residual": RESIDUAL_NAMES + RISK_NAMES,
            "tug": TUG_NAMES + RISK_NAMES,
            "xbrl": {
                "fitted_parameters": 0,
                "source": "ALPHA-44 original accession-matched quarterly GP/A, ROA, OCF/A, accruals, SUE_ROA",
                "score": "ALPHA-44 equal centered point-in-time midranks, at least two observed factors",
            },
            "sec": {
                "fitted_parameters": 0,
                "pack_sha256": SEC_PACK_SHA256,
                "filings": COUNT,
                "encoders": ("pinned ALPHA-39 ModernBERT-base", "pinned ALPHA-39 FinBERT"),
                "score": "equal centered ranks of negative YOY/QOQ cosine distance and positive FinBERT change "
                "in paired Risk Factors and MD&A; refresh every 126 sessions from end of warmup",
                "release": "after one full session strictly after the later of filed and accepted day",
            },
        },
        "trials": LABELS,
        "primary": PRIMARY,
        "mixes": MIXES,
        "training": {
            "macro_mask": False,
            "include_risk": True,
            "seeds": SEEDS,
            "policies": 2 * len(REGIMES) * len(SEEDS),
            "regimes": [asdict(r) for r in REGIMES],
            "speed": "per-policy 0.20 + 0.70 * sigmoid(logit), initialized at lambda0",
            "objective": "mean over 5/10 bp of -mean daily log wealth -0.01 daily Sharpe plus "
            "pen_l1 times daily drift-aware linear fee drag plus c2 times mean squared intent changes "
            "summed across assets and averaged across admitted decisions",
            "trajectories": TRAJECTORY,
            "fit_history": FIT_HISTORY,
            "refit_every": REFIT_EVERY,
            "epochs": [INITIAL_EPOCHS, REFIT_EPOCHS],
            "fit_cost_bps": FIT_COSTS,
        },
        "cpcv": {"warmup": WARMUP, "groups": 6, "test_groups": 3, "splits": 20, "purge": PURGE, "embargo": EMBARGO},
        "execution": {
            "cadence": CADENCE,
            "phases": PHASES,
            "cost_bps": COSTS,
            "annual_borrow": BORROW,
            "volatility_target": VOL_TARGET,
            "gross_cap": 1.0,
            "diagonal_variance_share_cap": MAX_DIAGONAL_SHARE,
            "timing": "close-known target, next open, defer entire pending book when a held or intended "
            "name is unquoted",
            "netting": "mean the five aims and speeds within each price expert; convex mix all four aims, "
            "then apply one smooth projected trade with speed weighted by the mix's price shares normalized to one",
            "phase_average": "offsets independently initialized from cash; average daily net returns after paying "
            "each offset's own costs; canonical phase-zero shifted-mask stress is separate",
        },
        "bootstrap": {
            "draws": BOOTSTRAP_DRAWS,
            "block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "tests": ("White Reality Check", "Hansen SPA"),
            "basis": "synchronized draws at 5/10 bp across 12 phase-averaged arms; 25% sleeve with 75% 50/50 incumbent",
        },
        "falsification": (
            "fresh price, original-vintage XBRL and re-encoded SEC text shocks; compare actual weights and masks "
            "bitwise before each shock, and verify the filing-sensitive arms respond after release",
            "nonzero smooth Jacobian on feasible directions is not a guarantee against risk-rejected books, "
            "zero portfolio gradients, or degenerate folds",
        ),
        "formal_cohort": {"id": COHORT, "members": MEMBERS, "mode": "retrospective-only"},
        "gates": GATES,
        "compute": {
            "provider": "google-colab",
            "cuda_only": True,
            "encoder_precision": "native BF16 or deterministic CUDA float32; never CPU or FP16",
            "lease_minutes": 60,
            "chunk_kib": 180,
            "poll_seconds": 60,
        },
    }
