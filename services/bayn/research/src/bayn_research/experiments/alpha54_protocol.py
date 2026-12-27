"""Fixed Sleeve #4 features, CUDA execution and matched compounding comparisons."""

import zipfile
from itertools import product

import numpy as np

from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha50_protocol import DEPTHS
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.models.alpha42_features import WARMUP as REVIEW_START
from bayn_research.models.alpha54_sleeve4 import ANCHOR_NAMES, DELTA_NAMES, TAIL_NAMES

EXPERIMENT = "ALPHA-54"
CUDA_SCHEMA = "bayn.research.alpha54.cuda.v1"
HYPOTHESIS = (
    "Higher-moment lottery and liquidity shocks, skip-month anchor/FIP momentum and original-vintage YoY "
    "accounting deltas may diversify ALPHA-50 and add net log growth inside its fixed four-tranche engine."
)
MIXES = {
    "tail_only": (1.0, 0.0, 0.0),
    "anchor_only": (0.0, 1.0, 0.0),
    "xbrl_delta_only": (0.0, 0.0, 1.0),
    "tail_anchor": (0.60, 0.40, 0.0),
    "tail_xbrl_delta": (0.60, 0.0, 0.40),
    "tail_anchor_xbrl_delta": (0.45, 0.25, 0.30),
}
ARMS = tuple(product(MIXES, DEPTHS))
LABELS = tuple(f"{mix}:K{depth}" for mix, depth in ARMS)
PRICE_ONLY = tuple(i for i, (mix, _) in enumerate(ARMS) if MIXES[mix][2] == 0)
PRIMARY = "tail_anchor_xbrl_delta:K4"
PRIMARY_INDEX = LABELS.index(PRIMARY)
SEEDS = tuple(range(5))
WIDTH = 16
TAU_BP = 15
ETFS = tuple(
    [
        "SPY",
        "QQQ",
        "IWM",
        "SMH",
        "XLK",
        "XLF",
        "XLV",
        "XLY",
        "XLC",
        "XLI",
        "XLP",
        "XLE",
        "XLU",
        "XLRE",
        "XLB",
        "TLT",
        "IEF",
        "SHY",
        "HYG",
        "LQD",
        "GLD",
        "SLV",
        "USO",
    ]
)
WAIT_SECONDS = 75
MAX_WAIT_SECONDS = 3600
RESULT_BYTES = 500_000
ALPHA50_INDEX_SHA256 = "9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2"
ALPHA50_PREFIX = "bayn-research-results/ALPHA-50"
COMPACT_COSTS = (0, 5)
RETURN_MEMBERS = ("phase_pooled_family", "primary_phase_zero", "primary_pooled_extra")


def extra_pivots(length):
    return tuple(REVIEW_START + (length - REVIEW_START) * i // 3 for i in (1, 2))


def registration() -> dict:
    protocol = alpha50_registration()
    protocol.update(
        schema="bayn.research.alpha54.preregistration.v1",
        experiment=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        extends="ALPHA-50",
        arms=list(LABELS),
        primary=PRIMARY,
    )
    protocol["source"].update(
        us_listed_etfs=list(ETFS), etf_role="SPY risk reference; SHY cash carry; no ETF positions"
    )
    book = protocol["book"]
    del book["mixes_residual_tug_xbrl"]
    book["mixes_tail_anchor_xbrl_delta"] = {name: list(mix) for name, mix in MIXES.items()}
    protocol["training"].update(
        include_risk=False,
        architecture="ALPHA-42 attention-gated MLP",
        hidden_width=WIDTH,
        seeds=list(SEEDS),
        experts={
            name: {"features": list(names), "macro_mask": False, "tau0_bp": TAU_BP, "extra_cost_penalty": 0}
            for name, names in (("TailLotteryExpert", TAIL_NAMES), ("AnchorFipExpert", ANCHOR_NAMES))
        },
    )
    protocol["xbrl"].update(
        factors=list(DELTA_NAMES),
        score="equal mean of available daily population z-scores; missing composite neutral after scaling",
        sue_scale="sample standard deviation of all finite prior original-vintage YoY ROA surprises, at least four",
    )
    protocol["compute"].update(
        slot_wait_seconds=WAIT_SECONDS, maximum_slot_wait_seconds=MAX_WAIT_SECONDS, result_zip_bytes_lt=RESULT_BYTES
    )
    protocol["gates"].update(require_alpha50_orthogonality=True, require_positive_joint_incremental_log_growth=True)
    protocol["causality"] = {
        "full_review_probe_fractions": ["1/3", "1/2", "2/3"],
        "each_fold": "midpoint price/SPY shock and future original filing shock",
        "canonical_price_probes": 23,
        "native_price_and_filing_probes_per_kind": 23,
    }
    protocol["comparisons"] = {
        "full_traded_nav_per_year_target": [2, 8],
        "alpha50_index": f"s3://agents-artifacts/{ALPHA50_PREFIX}/{ALPHA50_INDEX_SHA256}.artifact-index.json",
        "correlation": "Pearson on exact overlapping 5 bp phase-pooled daily returns",
        "allocator": "same calendar and carry; baseline, ALPHA-54, ALPHA-50, and both; 2.5% per research sleeve",
    }
    return protocol


def compact_arrays(arrays):
    # All 120 path summaries and fold matrices, but no daily positions.
    # Preserve exact daily returns for recursive discovery (0 bp), allocation (5 bp), and the primary at all fees.
    pooled = arrays["phase_pooled_family"]
    compact = [COSTS.index(bp) for bp in COMPACT_COSTS]
    return {
        **{key: arr for key, arr in arrays.items() if key not in {"family", "phase_pooled_family"}},
        "phase_pooled_family": pooled[:, compact],
        "primary_phase_zero": arrays["family"][PRIMARY_INDEX],
        "primary_pooled_extra": pooled[PRIMARY_INDEX, [i for i in range(len(COSTS)) if i not in compact]],
    }


def write_phases(destination, dates, arrays):
    """Keep exact float64 bits; group byte lanes so LZMA can compress repeated signs and exponents."""
    members = {"dates": dates, "arms": np.asarray(LABELS), "costs": np.asarray(COMPACT_COSTS)} | compact_arrays(arrays)
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name, values in members.items():
            if name in RETURN_MEMBERS:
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
