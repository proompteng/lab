"""Fixed ALPHA-51 design. Neither the primary nor the family is selected on returns."""

from itertools import product

from bayn_research.experiments.alpha49_protocol import registration as alpha49_registration

EXPERIMENT = "ALPHA-51"
CUDA_SCHEMA = "bayn.research.alpha51.cuda.v1"
HYPOTHESIS = (
    "Soft-sparse conviction raises feasible volatility and a parameter-free SEC text pillar improves "
    "net log growth of a four-tranche stock book relative to three-pillar and standalone controls."
)
DAILY_SHA256 = "a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b"
SEC_SHA256 = "57df950d4f4eb1bd81c982d9fec3cdd485a9c3d4ef07e32a820e0dc32a9da82e"
MIXES = {
    "res_only": (1.0, 0.0, 0.0, 0.0),
    "tug_only": (0.0, 1.0, 0.0, 0.0),
    "xbrl_only": (0.0, 0.0, 1.0, 0.0),
    "nlp_only": (0.0, 0.0, 0.0, 1.0),
    "three_pillar": (0.45, 0.25, 0.30, 0.0),
    "four_pillar": (0.38, 0.20, 0.24, 0.18),
}
CONVICTION = {"broad": ((0.0,), 2.0), "conc": ((0.9, 0.6, 0.3, 0.0), 1.5)}
ARMS = tuple(product(MIXES, CONVICTION))
LABELS = tuple(f"{mix}:{level}" for mix, level in ARMS)
PRIMARY = "four_pillar:conc"
PRIMARY_INDEX = LABELS.index(PRIMARY)
DEPTH = 4
MIN_NAMES = 12
SEC_FORMS = ("10-K", "10-Q")
SEC_SHOCKS = {form: f"future_sec_{form}_text" for form in SEC_FORMS}
SHOCK_ISSUER, SHOCK_FROM = "AAPL", "2020-01-01"
POLL_SECONDS, COURTESY_SECONDS = 60, 150


def registration() -> dict:
    prior = alpha49_registration()
    book = {key: value for key, value in prior["book"].items() if key not in {"powers", "mixes_residual_tug_xbrl"}}
    return prior | {
        "schema": "bayn.research.alpha51.preregistration.v1",
        "experiment": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "source": prior["source"] | {"daily_sha256": DAILY_SHA256, "sec_pack_sha256": SEC_SHA256},
        "compute": prior["compute"]
        | {
            "poll_seconds": POLL_SECONDS,
            "slot_courtesy_seconds": COURTESY_SECONDS,
            "accelerator": "auto (H100, G4, A100, L4, T4; high-memory shape before standard)",
        },
        "sec_nlp": {
            "admission": "ALPHA-39 compact development corpus, first post-filing/acceptance session plus one session",
            "coverage": {"10-K": 1488, "10-Q": 4467},
            "encoders": "ALPHA-39 pinned ModernBERT and FinBERT, native BF16 or deterministic CUDA float32",
            "score": (
                "ALPHA-43 YoY/QoQ cosine similarity and change in FinBERT mood for MD&A and risk only, "
                "63-session section state; ALPHA-44 equal-weight cross-sectional component midranks, "
                "minimum two components; missing scores are neutral after standardization"
            ),
            "fitted_parameters": 0,
            "causality": (
                f"real text replacement for the first comparable {SHOCK_ISSUER} filing of each form from {SHOCK_FROM}"
            ),
        },
        "book": book
        | {
            "mixes_residual_tug_xbrl_sec_nlp": {name: list(mix) for name, mix in MIXES.items()},
            "tranche_depths": [DEPTH],
            "conviction": "z-score the blend, then sign(z) * max(abs(z) - c, 0)^p before projection",
            "concentration": {
                name: {"thresholds_in_order": list(thresholds), "power": power}
                for name, (thresholds, power) in CONVICTION.items()
            },
            "positive_threshold_min_names": MIN_NAMES,
            "concentration_repair": book["concentration_repair"]
            | {
                "nonconvergence": (
                    "lower the threshold for that row only; reject unprojectable zero-threshold or overlapping books"
                )
            },
        },
        "arms": list(LABELS),
        "primary": PRIMARY,
        "gates": {
            **{k: v for k, v in prior["gates"].items() if k != "require_bitwise_price_and_filing_prefix"},
            "canonical_pbo_strictly_below": 0.25,
            "require_bitwise_price_spy_xbrl_and_both_sec_text_prefixes": True,
            "positive_split_fraction_min": 0.8,
            "require_no_cash_targets_or_duplicate_phase_zero_arms": True,
        },
        "volatility_hypothesis_band": [0.05, 0.065],
    }
