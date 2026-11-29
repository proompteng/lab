"""Preregister the causal precision and 40-session objective intervention."""

from bayn_research.experiments.alpha50_protocol import LABELS
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.experiments.alpha54_protocol import ETFS

EXPERIMENT = "ALPHA-57"
CUDA_SCHEMA = "bayn.research.alpha57.cuda.v1"
HYPOTHESIS = (
    "Causal shrinkage precision and a 40-session training objective can improve ALPHA-50's cost-adjusted "
    "Sharpe while reducing drawdown, cluster concentration and turnover without weakening development gates."
)
WARMUP = 252
COVARIANCE_SESSIONS = 126
DELTA, VOL_FLOOR, RIDGE = 0.35, 0.05, 1e-6
HORIZON, WIDTH, SEEDS = 40, 16, tuple(range(5))
POLL_SECONDS, RETRY_SECONDS = 60, 75
MAX_RESULT_BYTES = 450_000
ALPHA50_COMMIT = "b17034651ee00f247984b26eabf72ef89d5687d7"
ALPHA50_INDEX_SHA256 = "9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2"
ALPHA50_INDEX = f"s3://agents-artifacts/bayn-research-results/ALPHA-50/{ALPHA50_INDEX_SHA256}.artifact-index.json"
ALPHA50_CLUSTER_MAX_RETURN_ERROR = 1e-6
COHORT = "alpha57-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))
CLUSTERS = {
    "semiconductors": ("AMD", "AVGO", "NVDA"),
    "integrated_oil": ("CVX", "XOM"),
    "large_banks": ("BAC", "GS", "JPM"),
    "beverages": ("KO", "PEP"),
}


def extra_pivots(length):
    return tuple(WARMUP + (length - WARMUP) * i // 4 for i in (1, 3))


def registration() -> dict:
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha57.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends="ALPHA-50",
    )
    protocol["source"].update(
        parent_commit=ALPHA50_COMMIT,
        us_listed_etfs=list(ETFS),
        etf_role="SPY risk reference and SHY carry; no ETF positions",
    )
    protocol["compute"].update(
        slot_wait_seconds=RETRY_SECONDS, max_slot_wait_minutes=60, result_zip_max_bytes=MAX_RESULT_BYTES
    )
    protocol["formal_cohort"] = {"id": COHORT, "members": list(MEMBER_IDS), "mode": "retrospective-only"}
    protocol["causality"] = {
        "full_review_probe_fractions": ["1/4", "1/2", "3/4"],
        "canonical_price_probes": 23,
        "native_price_and_filing_probes_per_kind": 23,
    }
    protocol["cpcv"].update(warmup_sessions=WARMUP, first_training_feature_session_index=COVARIANCE_SESSIONS)
    protocol["training"].update(
        width=WIDTH,
        seeds=list(SEEDS),
        horizon_sessions=HORIZON,
        label="next open to the fortieth close; every session in [t, t+40] must be fit-admitted",
        objective=(
            "Independently funded overlapping H40 tranches: ALPHA-42 net-of-fees and borrow differentiable "
            "log growth plus the registered Sharpe term, with one opening charge per tranche"
        ),
    )
    protocol["book"]["precision"] = {
        "sessions": COVARIANCE_SESSIONS,
        "returns": "daily simple close-to-close through t inclusive; nonfinite observations contribute zero",
        "sample": "demeaned with divisor 125 on available names",
        "diagonal_shrinkage": DELTA,
        "annual_variance_floor_vol": VOL_FLOOR,
        "ridge": RIDGE,
        "order": "Cholesky solve before ALPHA-50 neutralization, risk repair and sizing",
    }
    protocol["comparisons"] = {
        "reference": "ALPHA-50 res_tug_xbrl:K4; compare on the exact registered ALPHA-50 review calendar",
        "reference_index": ALPHA50_INDEX,
        "full_traded_nav_per_year_below": 6.95,
        "cluster_share": {name: list(symbols) for name, symbols in CLUSTERS.items()},
        "cluster_measure": "mean target gross share on matched dates; rebuild ALPHA-50 on the same GPU",
        "alpha50_rebuild_max_daily_return_error": ALPHA50_CLUSTER_MAX_RETURN_ERROR,
    }
    return protocol
