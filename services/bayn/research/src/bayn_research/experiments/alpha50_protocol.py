"""Preregister six distinct signal hypotheses crossed with two holding horizons."""

from itertools import product

from bayn_research.experiments.alpha49_protocol import registration as alpha49_registration

EXPERIMENT = "ALPHA-50"
CUDA_SCHEMA = "bayn.research.alpha50.cuda.v1"
HYPOTHESIS = (
    "Replacing near-twin variants with structural residual, tug and original-vintage XBRL ablations can reduce "
    "selection instability while a squared-conviction four-tranche primary retains low-turnover net log growth."
)
MIXES = {
    "res_only": (1.0, 0.0, 0.0),
    "tug_only": (0.0, 1.0, 0.0),
    "xbrl_only": (0.0, 0.0, 1.0),
    "res_tug": (0.60, 0.40, 0.0),
    "res_xbrl": (0.60, 0.0, 0.40),
    "res_tug_xbrl": (0.45, 0.25, 0.30),
}
POWER = 2.0
DEPTHS = (1, 4)
ARMS = tuple(product(MIXES, DEPTHS))
LABELS = tuple(f"{mix}:K{depth}" for mix, depth in ARMS)
PRICE_ONLY_INDICES = tuple(i for i, (mix, _) in enumerate(ARMS) if MIXES[mix][2] == 0)
PRIMARY = "res_tug_xbrl:K4"
PRIMARY_INDEX = LABELS.index(PRIMARY)
MIN_POSITIVE_FRACTION = 0.80


def registration() -> dict:
    protocol = alpha49_registration()
    protocol.update(
        schema="bayn.research.alpha50.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends="ALPHA-49",
        arms=list(LABELS),
        primary=PRIMARY,
    )
    book = protocol["book"]
    del book["powers"]
    book.update(
        mixes_residual_tug_xbrl={name: list(mix) for name, mix in MIXES.items()},
        conviction_exponent=POWER,
        tranche_depths=list(DEPTHS),
    )
    protocol["compute"].update(allocation="all eligible NVIDIA GPU tiers, highest first", slot_wait_seconds=150)
    protocol["gates"].update(
        canonical_pbo_strictly_below=0.25,
        positive_test_fraction_min=MIN_POSITIVE_FRACTION,
    )
    protocol["comparisons"] = {"full_traded_nav_per_year_target": [2, 8], "alpha49_shadow_bp_per_year": 8.850}
    return protocol
