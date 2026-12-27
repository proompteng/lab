"""The fixed ALPHA-46 family. All fitting and scoring consume this registration."""

from dataclasses import asdict, dataclass

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS
from bayn_research.experiments.alpha44_protocol import COSTS, FACTORS
from bayn_research.models.alpha42_features import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    RESIDUAL_NAMES,
    RISK_NAMES,
    SEEDS,
    TUG_NAMES,
)
from bayn_research.models.alpha42_features import (
    registration as alpha42_registration,
)

EXPERIMENT = "ALPHA-46"
HYPOTHESIS = (
    "Independently trained R10/R15 residual and session-spread Kelly experts can retain short-horizon "
    "alpha with wide proximal bands, stronger cost penalties and pre-trade netting with original-vintage quality."
)
PRIMARY = "res_tug_xbrl:R10_tau60_pen3"
BOOTSTRAP_SEED = 4621
TURNOVER_TARGET = (2.5, 5.0)


@dataclass(frozen=True)
class Regime:
    cadence: int
    tau_bp: int
    penalty: float

    @property
    def name(self) -> str:
        return f"R{self.cadence}_tau{self.tau_bp}_pen{self.penalty:g}"


REGIMES = (Regime(10, 35, 2.0), Regime(10, 60, 3.0), Regime(10, 90, 4.0), Regime(15, 50, 3.0))
MIXES = {
    "res_only": (1.00, 0.00, 0.00),
    "res_tug": (0.60, 0.40, 0.00),
    "res_tug_xbrl": (0.45, 0.25, 0.30),
}


@dataclass(frozen=True)
class Arm:
    label: str
    regime: Regime
    mix: tuple[float, float, float]


ARMS = tuple(Arm(f"{name}:{regime.name}", regime, mix) for regime in REGIMES for name, mix in MIXES.items())
LABELS = tuple(arm.label for arm in ARMS)
PRIMARY_INDEX = LABELS.index(PRIMARY)
PHASE_BOOKS = tuple((i, offset) for i, arm in enumerate(ARMS) for offset in range(arm.regime.cadence))
XBRL_BOOKS = tuple(i for i, (arm, _) in enumerate(PHASE_BOOKS) if ARMS[arm].mix[-1] > 0)


def registration() -> dict:
    inherited = alpha42_registration()
    return {
        "schema": "bayn.research.alpha46.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "primary": PRIMARY,
        "arms": list(LABELS),
        "mixes_residual_tug_xbrl": {name: list(mix) for name, mix in MIXES.items()},
        "execution_regimes": {regime.name: asdict(regime) for regime in REGIMES},
        "seeds": list(SEEDS),
        "experts": {
            "residual": list(RISK_NAMES + RESIDUAL_NAMES),
            "tug": list(RISK_NAMES + TUG_NAMES),
            "macro_mask": False,
            "xbrl": {
                "factors": list(FACTORS),
                "parameters": 0,
                "admission": "original 10-Q/10-K CIK, accession, filed date and period; wait one full session",
                "rank": "centered midrank of the available component midranks; require at least two metrics",
            },
        },
        "policy": {
            **{key: value for key, value in inherited["policy"].items() if key not in ("cadence",)},
            "target_annual_traded_notional": list(TURNOVER_TARGET),
            "fill_cost_bps": list(COSTS),
            "training": "two independent PolicyBanks per regime; ALPHA-42 drift-aware Kelly + daily Sharpe",
            "fit_clock": (
                "review-phase-zero labels; independent masked refits; same models scored at every native phase"
            ),
            "netting": "convex blend of projected, vol-scaled aims before a single proximal update",
            "tau": "price-mix-weighted mean of learned residual/tug bands, renormalized over price experts only",
            "ensemble": (
                "as in ALPHA-42, average the five constrained seed target proposals before one fill; "
                "retain and score every individual seed path"
            ),
            "position_anchor": "previous requested target, as in ALPHA-42; replay retains old holdings while unquoted",
            "phases": "start in cash; independent next-open portfolios on offsets 0 through cadence minus one",
            "neutrality": (
                "all 11 GICS sector indicators and trailing SPY beta on eligible names; continuous 138 columns"
            ),
        },
        "cpcv": inherited["cpcv"],
        "bootstrap": {
            "draws": BOOTSTRAP_DRAWS,
            "mean_block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "method": "synchronized CUDA stationary White RC and consistent Hansen SPA, paired 5 and 10 bp log growth",
            "scope": (
                "full review and each held-out split; phase-pooled arms, all native phases and seed-phase sensitivity"
            ),
            "benchmark": inherited["reuse"]["benchmark"],
        },
        "source": {
            "dev": [DEV_START, DEV_END],
            "stock_count": len(STOCKS),
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "benchmarks": ["SPY beta", "B0", "Macro V3", "SHY carry (shadow only)"],
            "crypto": 0,
            "sealed_looks": 0,
        },
        "gates": inherited["gates"]
        | {"canonical_10bp_min": 1.0, "require_active_native_folds": True, "require_filing_prefix": True},
        "authority_state": "OBSERVE",
    }
