"""Preregister a matched ALPHA-50 comparison with sector caps instead of sector zeros."""

from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET, WIDTH

EXPERIMENT = "ALPHA-55"
CUDA_SCHEMA = "bayn.research.alpha55.cuda.v1"
HYPOTHESIS = (
    "Replacing exact GICS sector neutrality with capped sector net weights while retaining dollar and causal "
    "SPY-beta neutrality can increase realized volatility and marginal shadow log growth at the same gross ceiling."
)
DAILY_SHA256 = "a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b"
PANEL_SHA256 = "d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958"
BASELINE_INDEX_SHA256 = "9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2"
BASELINE_INDEX_URI = f"s3://agents-artifacts/bayn-research-results/ALPHA-50/{BASELINE_INDEX_SHA256}.artifact-index.json"
BASELINE_SHADOW_BP = 9.218
SECTOR_NET_CAP = 0.15
INNER_SECTOR_NET = 0.148
FEASIBILITY_STEPS = 48
NEUTRALITY_TOL = 1e-10
POLL_SECONDS = 60
SLOT_WAIT_SECONDS = 75
LEASE_WAIT_MINUTES = 60
RESULT_LIMIT_BYTES = 450_000
PERFORMANCE_KEYS = ("cagr", "sharpe", "maxDrawdown", "calmar", "totalReturn")
AUDIT_LIMITS = {
    "max_gross": GROSS_LIMIT + 1e-12,
    "max_forecast_vol": VOL_TARGET + 1e-12,
    "max_diagonal_share": MAX_DIAGONAL_SHARE,
    "max_dollar_error": NEUTRALITY_TOL,
    "max_beta_error": NEUTRALITY_TOL,
    "max_sector_net": SECTOR_NET_CAP,
    "max_unavailable_weight": 0,
}


def registration() -> dict:
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha55.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends="ALPHA-50",
    )
    protocol["source"].update(
        daily_sha256=DAILY_SHA256,
        equity_accounting_panel_sha256=PANEL_SHA256,
        etf_references=["SPY", "SHY"],
    )
    protocol["training"].update(hidden_width=WIDTH, unchanged_from="merged ALPHA-50")
    protocol["book"].update(
        projection="float64 dollar and causal SPY beta on available stocks, with capped GICS sector nets",
        neutrality_tolerance=NEUTRALITY_TOL,
        sector_net_cap=SECTOR_NET_CAP,
        sector_inner_gross_fraction=INNER_SECTOR_NET,
        alternating_projection_max_iterations=FEASIBILITY_STEPS,
        concentration_repair={
            "method": "ALPHA-35 projection in diagonal risk units, then sector repair and dollar/beta projection",
            "inner_share": REPAIR_LIMIT,
            "max_iterations": REPAIR_STEPS,
            "nonconvergence": "cash when the final hard-constraint audit fails",
        },
    )
    protocol["compute"].update(
        slot_wait_seconds=SLOT_WAIT_SECONDS,
        lease_wait_minutes=LEASE_WAIT_MINUTES,
        poll_seconds=POLL_SECONDS,
        result_zip_exclusive_max_bytes=RESULT_LIMIT_BYTES,
    )
    protocol["comparisons"] = {
        "full_traded_nav_per_year_target": [2, 8],
        "alpha50_index_sha256": BASELINE_INDEX_SHA256,
        "alpha50_registered_shadow_bp_per_year": BASELINE_SHADOW_BP,
        "realized_volatility_target": [0.045, 0.065],
        "shadow_lift_target_bp_per_year": [15, 25],
    }
    return protocol
