"""Fixed ALPHA-49 protocol, shared by registration, scoring and formal replay."""

from dataclasses import dataclass
from itertools import product

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.experiments.alpha44_protocol import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    COSTS,
    FACTORS,
    GROUPS,
    TEST_GROUPS,
)
from bayn_research.models.alpha42_features import (
    BORROW,
    CADENCE,
    EMBARGO,
    FEATURE_START,
    FIT_HISTORY,
    GROSS_LIMIT,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    RESIDUAL_NAMES,
    RISK_NAMES,
    SEEDS,
    TUG_NAMES,
    VOL_TARGET,
    WARMUP,
)
from bayn_research.models.alpha42_features import (
    Arm as Expert,
)

EXPERIMENT = "ALPHA-49"
CUDA_SCHEMA = "bayn.research.alpha49.cuda.v1"
HYPOTHESIS = (
    "Single-charge differentiable Kelly, score-space conviction and overlapping R10 tranches can lift "
    "net log growth by restoring feasible gross and reducing turnover without an execution deadband."
)
EXPERTS = (
    Expert("residual", tug=False, residual=True, macro=False, initial_tau_bp=15, extra_cost_penalty=0),
    Expert("tug", tug=True, residual=False, macro=False, initial_tau_bp=15, extra_cost_penalty=0),
)
MIXES = {"res_only": (1.0, 0.0, 0.0), "res_tug_xbrl": (0.45, 0.25, 0.30)}
POWERS = {"p10": 1.0, "p18": 1.8}
DEPTHS = (1, 2, 4)
PHASES = tuple(range(CADENCE))
REPAIR_LIMIT, REPAIR_STEPS = 0.098, 32


@dataclass(frozen=True)
class Arm:
    mix: str
    power: str
    depth: int

    @property
    def label(self) -> str:
        return f"{self.mix}:{self.power}:K{self.depth}"


TRANCHES = tuple(product(MIXES, POWERS))
ARMS = tuple(Arm(mix, power, depth) for (mix, power), depth in product(TRANCHES, DEPTHS))
LABELS = tuple(arm.label for arm in ARMS)
PRIMARY = Arm("res_tug_xbrl", "p18", 2).label
PRIMARY_INDEX = LABELS.index(PRIMARY)
BOOTSTRAP_FAMILIES = {
    "phase_pooled_arms": slice(0, len(ARMS)),
    "all_native_phases": slice(len(ARMS), None),
}
MIN_SHARPE = (1.10, 0.90)
MAX_PBO, MIN_DSR, MAX_CORRELATION = 0.25, 0.95, 0.20


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha49.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "source": {
            "dev": [DEV_START, DEV_END],
            "stocks": len(STOCKS),
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "crypto": 0,
            "sealed_looks": 0,
        },
        "authority_state": "OBSERVE",
        "compute": {
            "target": "Google Colab NVIDIA CUDA",
            "cpu_fallback": False,
            "lease_minutes": 60,
            "chunk_kib": 180,
            "poll_seconds": 60,
        },
        "training": {
            "experts": {
                expert.name: {
                    "features": list(RISK_NAMES + names),
                    "macro_mask": expert.macro,
                    "tau0_bp": expert.initial_tau_bp,
                    "extra_cost_penalty": expert.extra_cost_penalty,
                }
                for expert, names in zip(EXPERTS, (RESIDUAL_NAMES, TUG_NAMES), strict=True)
            },
            "include_risk": True,
            "seeds": list(SEEDS),
            "policies_per_fit": len(EXPERTS) * len(SEEDS),
            "cadence_sessions": CADENCE,
            "fit_history_sessions": FIT_HISTORY,
            "refit_every_sessions": REFIT_EVERY,
            "objective": "ALPHA-42 net-of-fees and borrow differentiable log growth plus the registered Sharpe term",
            "fees_bp": [5, 10],
        },
        "xbrl": {
            "parameters": 0,
            "factors": list(FACTORS),
            "admission": "ALPHA-44 original CIK, accession, filed date and period; wait one full session",
            "score": "ALPHA-18B component midranks, minimum two metrics; missing composite is neutral after scaling",
        },
        "book": {
            "mixes_residual_tug_xbrl": {name: list(mix) for name, mix in MIXES.items()},
            "powers": POWERS,
            "tranche_depths": list(DEPTHS),
            "native_phases": list(PHASES),
            "standardization": "population z-score per eligible seed, then average and z-score per expert",
            "conviction": "z-score the expert blend, then sign(z) * abs(z)^p",
            "projection": "11 GICS sector indicators and SPY beta on available stocks",
            "sizing": "project, repair risk concentration if needed, then size to minimum of unit gross and vol cap",
            "gross_cap": GROSS_LIMIT,
            "annualized_forecast_vol_cap": VOL_TARGET,
            "diagonal_share_cap": MAX_DIAGONAL_SHARE,
            "concentration_repair": {
                "method": "alternate ALPHA-35 risk-cone and sector/beta projection when above cap",
                "inner_share": REPAIR_LIMIT,
                "max_iterations": REPAIR_STEPS,
                "nonconvergence": "fail closed",
            },
            "overlap": "average up to K available tranches 10 sessions apart, then reproject and resize",
            "execution": "R10 next-open decisions; defer whole rebalances across gaps; no execution deadband",
            "replay_fees_bp": list(COSTS),
            "annual_short_borrow": BORROW,
        },
        "arms": list(LABELS),
        "primary": PRIMARY,
        "primary_aggregation": "equal average of independently replayed daily net returns over all 10 native offsets",
        "cpcv": {
            "warmup_sessions": WARMUP,
            "first_training_feature_session_index": FEATURE_START,
            "groups": GROUPS,
            "test_groups": TEST_GROUPS,
            "splits": 20,
            "purge_sessions": PURGE,
            "embargo_sessions": EMBARGO,
        },
        "bootstrap": {
            "draws": BOOTSTRAP_DRAWS,
            "mean_block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "method": "synchronized CUDA stationary White RC and consistent Hansen SPA at 5 and 10 bp",
            "benchmark": "25% sleeve plus 75% equal-weight B0 and Macro V3 vs benchmark alone, daily log growth",
            "scope": "phase-pooled arms and all native phases on the full review and in every test split",
        },
        "gates": {
            "sharpe_5bp_min": MIN_SHARPE[0],
            "sharpe_10bp_min": MIN_SHARPE[1],
            "canonical_10bp_min": 1.0,
            "pbo_max": MAX_PBO,
            "dsr_min": MIN_DSR,
            "absolute_correlation_below": MAX_CORRELATION,
            "stresses": ["ex_top_1", "inverse_vol_20", "one_day_execution_lag", "phase_average"],
            "require_all_native_folds_and_phases": True,
            "require_bitwise_price_and_filing_prefix": True,
            "require_positive_shadow_log_growth": True,
            "canonical_and_formal_gates_unchanged": True,
        },
    }
