"""Fixed ALPHA-44 development protocol. No post-sweep arm or phase selection."""

from dataclasses import dataclass
from itertools import product

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SECTOR_MANIFEST_SHA256, STOCKS

EXPERIMENT = "ALPHA-44"
HYPOTHESIS = (
    "Sector-neutral staggered residual momentum, session tug-of-war and original-vintage quality "
    "can reduce next-open trading drag and add orthogonal net log growth."
)
RES_HORIZONS = (63, 126, 252)
TUG_HORIZONS = (21, 63, 126, 252)
SKIP = 5
BETA_WINDOW = 126
FEATURE_START = BETA_WINDOW + max(RES_HORIZONS) + SKIP
PILLAR_HISTORY = 252
CADENCES = (21, 42, 63)
TRANCHES = 3
# Reserve two full cadences after the longest feature and pillar-vol warmups. Two
# extra sessions let close-t signals' next-open to following-open returns mature.
# A 63-session reserve keeps missing opening quotes out of the 252-observation minimum.
WARMUP = FEATURE_START + PILLAR_HISTORY + 2 + 3 * max(CADENCES)
COSTS = (0, 2, 5, 10, 15)
NAME_CAP, SECTOR_CAP, GROSS_CAP = 0.045, 0.30, 1.0
VOL_WINDOW, VOL_TARGET = 63, 0.095
VOL_RANGE = (0.07, 0.11)
BLOCK_LENGTH, BOOTSTRAP_DRAWS, BOOTSTRAP_SEED = 20, 20_000, 4421
GROUPS, TEST_GROUPS, PURGE, EMBARGO = 6, 3, 20, 5
BORROW = 0.005
FAMILIES = ("res_tug_equal", "res_tug_xbrl_invvol")
SHAPES = ("continuous_sector_beta_neutral", "soft_top30_sector_beta_neutral")
SOFT_TOP_K = 30
DEADBAND_FRACTION = 0.125
FACTORS = ("gross_profit_assets", "roa", "ocf_assets", "negative_sloan_accruals", "seasonal_sue_roa")


@dataclass(frozen=True)
class Arm:
    family: str
    shape: str
    cadence: int

    @property
    def label(self) -> str:
        return f"{self.family}:{self.shape}:R{self.cadence}_3tranche"


ARMS = tuple(Arm(*params) for params in product(FAMILIES, SHAPES, CADENCES))
LABELS = tuple(arm.label for arm in ARMS)
PRIMARY = Arm(FAMILIES[1], SHAPES[0], 42)
NATIVE_BOOKS = sum(arm.cadence for arm in ARMS)


def registration() -> dict:
    return {
        "schema": "bayn.research.alpha44.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "source": {
            "dev": [DEV_START, DEV_END],
            "stock_count": len(STOCKS),
            "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
            "crypto": 0,
            "sealed_looks": 0,
        },
        "authority_state": "OBSERVE",
        "primary": PRIMARY.label,
        "arms": list(LABELS),
        "signals": {
            "residual_horizons": list(RES_HORIZONS),
            "residual": "ALPHA-42 lagged SPY / leave-one-out GICS OLS, 63-session residual vol floor 0.002",
            "market_beta_window": BETA_WINDOW,
            "tug_horizons": list(TUG_HORIZONS),
            "tug": "sum of overnight minus intraday log returns on fully observed windows",
            "skip": SKIP,
            "xbrl": list(FACTORS),
            "filings": "match original 10-Q/10-K by CIK, accession, filed date and period; wait one full session",
            "aggregation": "midrank each component; require all horizons per price pillar and two quality metrics; "
            "average and rerank each pillar; require two observed pillars; missing centered ranks are zero",
            "inverse_vol": "expanding sample vol of dollar-neutral rank-weighted next-open to following-open "
            "pillar returns, at least 252 prior mature observations; omit non-training intervals and missing quotes",
        },
        "portfolio": {
            "tranches": TRANCHES,
            "shapes": list(SHAPES),
            "continuous": "use all eligible blended scores on each cohort date",
            "soft_top30": "multiply continuous scores by an exponential rank taper with half weight at "
            "distance 29 from either cross-sectional tail; no hard cutoff",
            "proximal_deadband_fraction": DEADBAND_FRACTION,
            "proximal_deadband": "soft-threshold the change from the previous settled target by 12.5% of "
            "mean absolute eligible-name target change, then reproject and cap without scaling back up",
            "phase_offsets": "separately initialize offsets 0..R-1 at first review minus 2R plus offset; "
            "refresh one cohort every R/3 sessions; phase zero drives primary and formal receipts",
            "projection": "net equal cohorts, project on the eligible-name nullspace of all 11 GICS sector "
            "indicators and trailing 126-session SPY beta (dollar neutrality is implied); "
            "normalize the aim to unit gross, then scale down for name, sector and volatility caps",
            "max_name": NAME_CAP,
            "max_sector_gross": SECTOR_CAP,
            "max_gross": GROSS_CAP,
            "volatility_window": VOL_WINDOW,
            "volatility": "trailing close-to-close covariance of current unscaled targets; never lever up",
            "volatility_target": VOL_TARGET,
            "realized_volatility_target_range": list(VOL_RANGE),
            "execution": "next-open, defer whole rebalance across missing marks, charge actual full notional",
            "annual_borrow": BORROW,
            "cost_bps": list(COSTS),
            "annual_traded_notional_target": [2, 4],
        },
        "cpcv": {
            "warmup": WARMUP,
            "warmup_quote_reserve": max(CADENCES),
            "groups": GROUPS,
            "test_groups": TEST_GROUPS,
            "splits": 20,
            "purge": PURGE,
            "embargo": EMBARGO,
            "phase_pool": "score every native phase in each split; rank the 12 equal-phase-return arms separately "
            "from the canonical phase-zero result",
        },
        "bootstrap": {
            "draws": BOOTSTRAP_DRAWS,
            "mean_block": BLOCK_LENGTH,
            "seed": BOOTSTRAP_SEED,
            "statistic": "joint stationary resampling of 5 and 10 bp paired daily log-growth: 25% sleeve plus "
            "75% equal B0/Macro V3 compared with the benchmark; White RC and consistent Hansen SPA",
            "scope": "full tape and every CPCV held-out subset; synchronized across 12 phase-pooled "
            "arms and all 504 native phase paths",
        },
        "gates": {
            "sharpe_5bp_min": 1.10,
            "sharpe_10bp_min": 0.90,
            "canonical_10bp_min": 1.00,
            "pbo_max": 0.25,
            "dsr_min": 0.95,
            "absolute_correlation_below": 0.20,
            "require_all_phases_folds_and_stresses": True,
            "require_bitwise_price_and_filing_prefix": True,
            "require_positive_fold_activity": True,
            "require_positive_shadow_log_growth": True,
        },
    }
