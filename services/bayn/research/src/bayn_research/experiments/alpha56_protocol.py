"""Fixed ALPHA-56 study design and lossless compact Colab result format."""

import zipfile
from itertools import product

import numpy as np

from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha50_protocol import DEPTHS
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.models.alpha42_features import WARMUP as REVIEW_START
from bayn_research.models.alpha56_sleeve5 import FACTOR_LEGS, LEAD_LAG_NAMES, MACRO_BETA_NAMES, QMJ_NAMES, WARMUP

EXPERIMENT = "ALPHA-56"
CUDA_SCHEMA = "bayn.research.alpha56.cuda.v1"
HYPOTHESIS = (
    "Peer lead-lag and volume flow, cross-sectional macro-ETF repricing, and original-vintage quality and asset growth "
    "can diversify ALPHA-50 and improve development MetaAllocator log growth in the same four-tranche book."
)
MIXES = {
    "leadlag_only": (1.0, 0.0, 0.0),
    "macro_beta_only": (0.0, 1.0, 0.0),
    "qmj_only": (0.0, 0.0, 1.0),
    "leadlag_macro": (0.60, 0.40, 0.0),
    "leadlag_qmj": (0.60, 0.0, 0.40),
    "leadlag_macro_qmj": (0.45, 0.25, 0.30),
}
ARMS = tuple(product(MIXES, DEPTHS))
LABELS = tuple(f"{mix}:K{depth}" for mix, depth in ARMS)
PRICE_ONLY = tuple(i for i, (mix, _) in enumerate(ARMS) if MIXES[mix][2] == 0)
PRIMARY = "leadlag_macro_qmj:K4"
PRIMARY_INDEX = LABELS.index(PRIMARY)
PRICE_PROBE = "future_prices_and_etfs"
SEEDS = tuple(range(5))
WIDTH, TAU_BP = 16, 15
NEURAL_FEATURES = {"PeerLeadLagFlowExpert": LEAD_LAG_NAMES, "MacroFactorBetaExpert": MACRO_BETA_NAMES}
ETFS = (
    "DIA",
    "GLD",
    "HYG",
    "IEF",
    "IWM",
    "LQD",
    "QQQ",
    "SHY",
    "SPY",
    "TLT",
    "USO",
    "UUP",
    "XLB",
    "XLC",
    "XLE",
    "XLF",
    "XLI",
    "XLK",
    "XLP",
    "XLRE",
    "XLU",
    "XLV",
    "XLY",
)
WAIT_SECONDS, MAX_WAIT_SECONDS = 75, 3600
RESULT_BYTES = 450_000
ALPHA50_PREFIX = "bayn-research-results/ALPHA-50"
ALPHA50_INDEX_SHA256 = "9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2"
RETURN_MEMBERS = ("discovery_family", "primary_phase_zero", "primary_pooled")


def extra_pivots(length):
    return tuple(REVIEW_START + (length - REVIEW_START) * i // 4 for i in (1, 3))


def registration():
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha56.preregistration.v1",
        experiment=EXPERIMENT,
        extends="ALPHA-50",
        hypothesis=HYPOTHESIS,
        primary=PRIMARY,
        arms=list(LABELS),
    )
    protocol["source"].update(
        us_listed_etfs=list(ETFS), etf_role="factor inputs and risk/carry references; never traded"
    )
    protocol["book"].pop("mixes_residual_tug_xbrl")
    protocol["book"]["mixes_leadlag_macro_beta_qmj"] = {name: list(mix) for name, mix in MIXES.items()}
    protocol["training"].update(
        include_risk=False,
        architecture="ALPHA-42 attention-gated MLP",
        hidden_width=WIDTH,
        seeds=list(SEEDS),
        experts={
            name: dict(features=list(names), macro_mask=False, tau0_bp=TAU_BP, extra_cost_penalty=0)
            for name, names in NEURAL_FEATURES.items()
        },
    )
    protocol["features"] = {
        "warmup_sessions": WARMUP,
        "peer_leaders": "re-rank same-GICS peers excluding self; ceiling quartile, ticker tie-break",
        "dollar_volume": "trailing mean of close times reported share volume",
        "macro_factor_legs": [list(legs) for legs in FACTOR_LEGS],
        "macro_beta": "univariate ETF or ETF-spread beta on ALPHA-42 lagged SPY/GICS residuals",
        "macro_implied_drift": "lag 63-session betas by 21 sessions; sum predicted returns minus realized return",
        "macro_r2": "intercept plus joint OLS on TLT, HYG-IEF, QQQ-DIA, IWM-SPY",
        "rolling_windows": "complete finite windows; undefined feature is neutral after cross-sectional scaling",
    }
    protocol["xbrl"].update(
        expert="QmjQualityGrowthExpert",
        factors=list(QMJ_NAMES),
        score="equal mean of available daily component population z-scores; no fitted parameters",
        stability="negative population standard deviation of latest eight quarters with at least four finite ratios",
    )
    protocol["compute"].update(
        slot_wait_seconds=WAIT_SECONDS, maximum_slot_wait_seconds=MAX_WAIT_SECONDS, result_zip_max_bytes=RESULT_BYTES
    )
    protocol["compute"]["return_readback"] = (
        "full 0 bp family, fixed primary at every fee, and all phase/fold statistics"
    )
    protocol["causality"] = {
        "canonical_price_probes": 23,
        "native_price_and_filing_probes_per_kind": 23,
        "full_review_probe_fractions": ["1/4", "1/2", "3/4"],
        "each_fold": "midpoint stock and ETF shock; independent midpoint original-filing shock",
    }
    protocol["gates"].update(require_alpha50_orthogonality=True, require_positive_joint_incremental_log_growth=True)
    protocol["comparisons"] = {
        "full_traded_nav_per_year_target": [2, 8],
        "alpha50_index": f"s3://agents-artifacts/{ALPHA50_PREFIX}/{ALPHA50_INDEX_SHA256}.artifact-index.json",
        "correlation": "Pearson on exact-date phase-pooled 5 bp net daily returns",
        "allocator": "matched B0, Macro V3, SHY and calendar; control, ALPHA-56, ALPHA-50, both with 2.5% per overlay",
    }
    return protocol


def write_phases(destination, dates, arrays):
    """Keep the exact discovery family, all primary fee paths, and all CPCV/phase statistics."""
    pooled = arrays["phase_pooled_family"]
    members = {key: arr for key, arr in arrays.items() if key not in {"family", "phase_pooled_family"}}
    members.update(
        dates=dates,
        arms=np.asarray(LABELS),
        costs=np.asarray(COSTS),
        discovery_family=pooled[:, COSTS.index(0)],
        primary_phase_zero=arrays["family"][PRIMARY_INDEX],
        primary_pooled=pooled[PRIMARY_INDEX],
    )
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name, values in members.items():
            if name in RETURN_MEMBERS:
                # Stream byte lanes independently; signs/exponents compress well without rounding returns.
                floats = np.ascontiguousarray(values, dtype="<f8")
                values = np.ascontiguousarray(floats.view("u1").reshape(*floats.shape, 8).swapaxes(-1, -2))
            with archive.open(f"{name}.npy", "w") as stream:
                np.lib.format.write_array(stream, values, allow_pickle=False)


def read_phase_returns(paths):
    for name in RETURN_MEMBERS:
        lanes = paths[name]
        if lanes.ndim < 2 or lanes.shape[-2] != 8 or lanes.dtype != np.uint8:
            raise ValueError(f"invalid float64 byte lanes: {name}")
        yield np.ascontiguousarray(lanes.swapaxes(-1, -2)).view("<f8")[..., 0]
