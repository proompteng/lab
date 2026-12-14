"""Preregister concentration as the only signal sizing change to the ALPHA-50 grid."""

from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration

EXPERIMENT = "ALPHA-52"
CUDA_SCHEMA = "bayn.research.alpha52.cuda.v1"
HYPOTHESIS = (
    "Soft-thresholding the fixed ALPHA-50 three-pillar score can concentrate gross in higher-conviction names, "
    "raising phase-pooled realized volatility and portfolio log growth without sacrificing the development gates."
)
THRESHOLDS = (0.85, 0.65, 0.45, 0.25, 0.0)
POWER = 1.5
MIN_NAMES = 16


def registration() -> dict:
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha52.preregistration.v1",
        experiment=EXPERIMENT,
        extends="ALPHA-50",
        hypothesis=HYPOTHESIS,
    )
    protocol["book"].update(
        conviction="z-score the expert blend, then sign(z) * max(abs(z) - c, 0)^p",
        conviction_exponent=POWER,
        conviction_thresholds=list(THRESHOLDS),
        minimum_names_above_threshold=MIN_NAMES,
        projection="restrict the 11 GICS sector and SPY beta nullspace to the nonzero available conviction support",
        overlap=(
            "average up to K feasible K1 tranches 10 sessions apart, then reproject on their still-available "
            "support and resize. If infeasible, retry the current contribution at lower thresholds; "
            "earlier K1 tranche contributions are not changed"
        ),
        backoff="take the first feasible threshold independently per date and mix; no threshold selection by returns",
    )
    protocol["book"]["concentration_repair"]["nonconvergence"] = "back off; fail closed if the final threshold fails"
    protocol["compute"].update(concurrent_runtime_cap=2, detached_worker=True)
    protocol["comparisons"] = {
        "full_traded_nav_per_year_target": [2, 8],
        "phase_pooled_realized_vol_target": [0.05, 0.065],
        "alpha50_phase_pooled_vol_5bp": 0.0327,
        "alpha50_phase_pooled_pbo_5_10bp": [0.0, 0.0],
        "alpha50_shadow_bp_per_year": 9.218,
        "bootstrap_significance": 0.05,
    }
    return protocol
