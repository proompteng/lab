"""ALPHA-45's fixed development protocol, independent of Torch or Colab."""

from dataclasses import asdict, dataclass

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.models.alpha42_features import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BORROW,
    EMBARGO,
    FIT_HISTORY,
    INITIAL_EPOCHS,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EPOCHS,
    REFIT_EVERY,
    RESIDUAL_NAMES,
    SEEDS,
    TRAJECTORY,
    TUG_NAMES,
    VOL_TARGET,
    WARMUP,
)

EXPERIMENT = "ALPHA-45"
HYPOTHESIS = (
    "Netting independently trained residual momentum and tug-of-war aims with original-vintage XBRL quality "
    "before one low-turnover proximal execution step improves orthogonal net log-growth."
)
MIXES = {
    "res_only": (1.0, 0.0, 0.0),
    "res_tug": (0.60, 0.40, 0.0),
    "res_tug_xbrl": (0.45, 0.25, 0.30),
    "equal_3expert": (1 / 3, 1 / 3, 1 / 3),
}


@dataclass(frozen=True)
class Schedule:
    period: int
    tranches: int
    deadband_bp: int

    @property
    def name(self) -> str:
        tranche = "_2tranche" if self.tranches == 2 else ""
        return f"R{self.period}{tranche}_deadband_{self.deadband_bp}bp"

    @property
    def offsets(self) -> tuple[int, ...]:
        return (0, self.period // 2) if self.tranches == 2 else (0,)


SCHEDULES = (Schedule(21, 1, 25), Schedule(21, 2, 20), Schedule(42, 2, 15))
LABELS = tuple(f"{mix}/{schedule.name}" for schedule in SCHEDULES for mix in MIXES)
PRIMARY = "res_tug_xbrl/R21_2tranche_deadband_20bp"
EXTRA_COST = 2
COSTS = (0, 2, 5, 10, 15)
FIT_COSTS = (5, 10)
BOOTSTRAP_SEED = 4559
TURNOVER = (2, 5)


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha45.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "crypto_assets": 0,
        "development": [DEV_START, DEV_END],
        "stocks": list(STOCKS),
        "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
        "reference_etfs": {"SPY": "structural risk hedge only", "SHY": "allocator carry only"},
        "experts": {
            "residual": list(RESIDUAL_NAMES),
            "tug": list(TUG_NAMES),
            "xbrl": ["GP/A", "ROA", "OCF/A", "negative Sloan accruals", "seasonal SUE_ROA"],
        },
        "etf_macro_inputs": 0,
        "risk_feature_inputs": 0,
        "xbrl": {
            "fitted_parameters": 0,
            "availability": "original CIK, accession, filing date and report end; after one full following session",
            "scoring": "equal mean of available centered within-sector percentile ranks, minimum two factors",
            "filing_shock": "multiply original flow facts filed or accepted at or after each review quartile by -2",
        },
        "mixes": MIXES,
        "schedules": {s.name: asdict(s) | {"offsets": s.offsets, "phases": s.period} for s in SCHEDULES},
        "trials": LABELS,
        "primary": PRIMARY,
        "seed_aggregation": "average expert aims before convex fusion, then execute once",
        "seeds": SEEDS,
        "training": {
            "independent_policy_banks": "two independent experts per schedule; disjoint features and parameters",
            "initial_epochs": INITIAL_EPOCHS,
            "refit_epochs": REFIT_EPOCHS,
            "refit_every_sessions": REFIT_EVERY,
            "fit_history_sessions": FIT_HISTORY,
            "trajectory_intervals": TRAJECTORY,
            "loss": "negative daily log growth minus 0.01 daily Sharpe plus 2x actual notional fees",
            "extra_cost_penalty": EXTRA_COST,
            "training_deadband": "registered schedule's initial bp, learned independently per policy in training only",
            "cost_bps": FIT_COSTS,
        },
        "cpcv": {"warmup": WARMUP, "groups": 6, "test_groups": 3, "splits": 20, "purge": PURGE, "embargo": EMBARGO},
        "execution": {
            "borrow_annual": BORROW,
            "cost_bps": COSTS,
            "volatility_target": VOL_TARGET,
            "gross_cap": 1.0,
            "diagonal_variance_share_cap": MAX_DIAGONAL_SHARE,
            "annual_traded_notional_target": TURNOVER,
            "timing": "close-known target, next open, whole-book deferral for unquoted held or intended names",
            "turnover_control": "average live tranche aims before one fixed shared deadband anchored on prior intent",
            "phase_average": "independently build and execute every offset, average daily net returns (not Sharpes)",
        },
        "bootstrap": {
            "draws": BOOTSTRAP_DRAWS,
            "block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "tests": ("White Reality Check", "Hansen SPA"),
            "basis": "same draws across all phase-averaged arms; 25% allocation paired with 50/50 B0 and Macro V3",
        },
        "gates": {
            "sharpe_5bp": 1.10,
            "sharpe_10bp": 0.90,
            "canonical_sharpe_10bp": 1.00,
            "pbo_max": 0.25,
            "dsr_min": 0.95,
            "incumbent_abs_rho_lt": 0.20,
            "phase_execution_fraction": 1.0,
            "shadow_marginal_log_growth_gt": 0.0,
        },
        "compute": {"provider": "google-colab", "cuda_only": True, "lease_minutes": 60, "chunk_kib": 180},
    }
