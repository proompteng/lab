"""ALPHA-53 changes only ensemble capacity and the longer structural horizon."""

from itertools import product

from bayn_research.experiments.alpha49_protocol import EXPERTS
from bayn_research.experiments.alpha50_protocol import MIXES
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.models.alpha42_features import RESIDUAL_NAMES, RISK_NAMES, TUG_NAMES

EXPERIMENT = "ALPHA-53"
CUDA_SCHEMA = "bayn.research.alpha53.cuda.v1"
HYPOTHESIS = (
    "A wider ten-seed score ensemble with six overlapping R10 tranches can retain ALPHA-50's "
    "net log growth and low selection instability while reducing traded notional and fee drag."
)
ALPHA50_COMMIT = "b17034651ee00f247984b26eabf72ef89d5687d7"
DAILY_SHA256 = "a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b"
PANEL_SHA256 = "d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958"
WIDTH = 24
SEEDS = (42, 217, 441, 809, 1301, 1777, 2311, 2903, 3571, 4219)
POLICIES = len(EXPERTS) * len(SEEDS)
FEATURE_COUNT = len(RISK_NAMES + TUG_NAMES + RESIDUAL_NAMES)
DEPTHS = (1, 6)
ARMS = tuple(product(MIXES, DEPTHS))
LABELS = tuple(f"{mix}:K{depth}" for mix, depth in ARMS)
PRICE_ONLY_INDICES = tuple(i for i, (mix, _) in enumerate(ARMS) if MIXES[mix][2] == 0)
PRIMARY = "res_tug_xbrl:K6"
PRIMARY_INDEX = LABELS.index(PRIMARY)
COHORT = "alpha53-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))


def registration() -> dict:
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha53.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends="ALPHA-50",
        arms=list(LABELS),
        primary=PRIMARY,
    )
    protocol["book"]["tranche_depths"] = list(DEPTHS)
    protocol["training"].update(width=WIDTH, seeds=list(SEEDS), policies_per_fit=POLICIES)
    protocol["source"].update(parent_commit=ALPHA50_COMMIT, daily_sha256=DAILY_SHA256, panel_sha256=PANEL_SHA256)
    protocol["formal_cohort"] = {"id": COHORT, "members": list(MEMBER_IDS), "mode": "retrospective-only"}
    protocol["comparisons"] = {
        "full_traded_nav_per_year_target": [4.5, 5.0],
        "sharpe_drag_per_5bp_below": 0.08,
        "phase_pooled_pbo_target_max": 0.05,
        "reference": "ALPHA-50 res_tug_xbrl:K4",
    }
    return protocol
