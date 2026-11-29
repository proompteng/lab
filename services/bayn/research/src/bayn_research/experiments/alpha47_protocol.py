"""ALPHA-47's fixed training, execution and evaluation contract."""

from itertools import product

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.experiments.alpha44_protocol import COSTS, FACTORS, GROUPS, TEST_GROUPS
from bayn_research.models.alpha42_features import (
    ARMS,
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
    TUG_NAMES,
    VOL_TARGET,
    WARMUP,
)

EXPERIMENT = "ALPHA-47"
HYPOTHESIS = (
    "Post-training linear partial adjustment of a netted residual, tug and original-vintage XBRL aim "
    "can reduce turnover without starving ALPHA-42's R10 differentiable training objective."
)
EXPERTS = tuple(next(arm for arm in ARMS if arm.name == name) for name in ("residual_only", "tug_only"))
MIXES = {
    "res_only": (1.00, 0.00, 0.00),
    "res_tug": (0.60, 0.40, 0.00),
    "res_tug_xbrl": (0.45, 0.25, 0.30),
}
SPEEDS = {"lam100_tau25": None, "lam065": 0.65, "lam045": 0.45, "lam030": 0.30}
TRIALS = tuple(product(MIXES, SPEEDS))
LABELS = tuple(f"{mix}/{rule}" for mix, rule in TRIALS)
PRIMARY = "res_tug_xbrl/lam045"
CONTROL = "res_only/lam100_tau25"
CONTROL_SHARPE = {0: 1.116, 5: 0.893, 10: 0.670}
CONTROL_TOLERANCE = 0.002
FOLD_COSTS = (5, 10)
BOOTSTRAP_SEED = 4759
STUDY_SCHEMA = "bayn.research.alpha47.cuda.v1"
COHORT = "alpha47-dev-retrospective"
MEMBERS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha47.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "development": [DEV_START, DEV_END],
        "stocks": list(STOCKS),
        "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
        "crypto_assets": 0,
        "sealed_looks": 0,
        "authority_state": "OBSERVE",
        "primary": PRIMARY,
        "control": {
            "arm": CONTROL,
            "phase": 0,
            "alpha42_commit": "4d04146f49fa8f078c9b4e0b7b0efbfb87da36ee",
            "reference_sharpe": {str(bp): sr for bp, sr in CONTROL_SHARPE.items()},
            "absolute_tolerance": CONTROL_TOLERANCE,
        },
        "experts": {
            "residual": list(RESIDUAL_NAMES + RISK_NAMES),
            "tug": list(TUG_NAMES + RISK_NAMES),
            "xbrl": {
                "factors": list(FACTORS),
                "fitted_parameters": 0,
                "availability": "ALPHA-44 original accession, filing and period match; wait one full following session",
                "score": "Standardize ALPHA-44 quality pillar midranks with at least two components",
                "aim": "divide by ALPHA-42 diagonal volatility; apply ALPHA-42 aim; missing scores are zero",
            },
        },
        "training": {
            "policies_per_fit": len(EXPERTS) * len(SEEDS),
            "seeds": list(SEEDS),
            "cadence": CADENCE,
            "macro_mask": False,
            "include_risk": True,
            "macro_rng": "retain ALPHA-42's 90 masked inputs in the initialization stream; no ETF macro predictor",
            "initial_tau_bp": EXPERTS[0].initial_tau_bp,
            "extra_cost_penalty": EXPERTS[0].extra_cost_penalty,
            "objective": "unchanged ALPHA-42 CudaBook",
            "cost_bps": list(FOLD_COSTS),
            "initial_epochs": INITIAL_EPOCHS,
            "refit_epochs": REFIT_EPOCHS,
            "refit_every_sessions": REFIT_EVERY,
            "fit_history_sessions": FIT_HISTORY,
            "clock": "one phase-zero training clock per fit, shared by every execution offset",
        },
        "mixes": {name: list(weights) for name, weights in MIXES.items()},
        "speeds": SPEEDS,
        "trials": list(LABELS),
        "execution": {
            "anchor": "prior requested seed target projected on current eligibility and sector plus SPY beta basis",
            "netting": "blend expert aims within seed before applying the execution rule",
            "lam100_tau25": "unchanged ALPHA-42 target; average neural bands relative to the neural mix only",
            "linear": "project(lambda * (blended_aim - anchor)); same lambda on first entry from zero",
            "risk": "gross_cap(anchor + trade), then downscale to volatility target and apply diagonal risk gate",
            "vol_target": VOL_TARGET,
            "max_diagonal_share": MAX_DIAGONAL_SHARE,
            "seeds": "average five constrained seed proposals before one physical next-open ensemble trade",
            "phases": list(range(CADENCE)),
            "phase_aggregation": "equal average of the ten independently replayed daily net return paths per arm",
            "canonical_reference": "unchanged CLI on phase zero, all twelve arms; shifted-mask stresses are separate",
            "fees_bps": list(COSTS),
            "borrow_annual": BORROW,
            "missing_quote_policy": "defer the whole rebalance to the next fully quoted open",
        },
        "cpcv": {"warmup": WARMUP, "groups": GROUPS, "test_groups": TEST_GROUPS, "purge": PURGE, "embargo": EMBARGO},
        "causality": "bitwise weights and masks before separate future price/SPY and filing shocks, all splits",
        "bootstrap": {
            "draws": BOOTSTRAP_DRAWS,
            "mean_block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "tests": ["White Reality Check", "Hansen SPA"],
            "basis": "25% sleeve vs aligned 50/50 B0 and Macro V3; shared draws across pooled arms, phases and costs",
            "scope": "full review and each held-out split; blocks wrap only within contiguous segments",
        },
        "gates": {
            "sharpe_5bp_min": 1.10,
            "sharpe_10bp_min": 0.90,
            "canonical_sharpe_10bp_min": 1.00,
            "pbo_max": 0.25,
            "dsr_min": 0.95,
            "absolute_benchmark_correlation_lt": 0.20,
            "complete_folds": True,
            "native_and_canonical_phase_coverage": 1.0,
            "positive_shadow_marginal_log_growth": True,
        },
        "compute": {"provider": "Google Colab", "cuda_only": True, "lease_minutes": 60, "chunk_bytes": 180 * 1024},
    }
