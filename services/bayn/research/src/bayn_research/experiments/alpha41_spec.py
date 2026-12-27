"""The preregistered ALPHA-41 cohort and the evaluated calendar."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from itertools import product

import numpy as np

from bayn_research.validation.cpcv import generate_cpcv_splits

WARMUP = 546
RISK_MINIMUM = 252
REFIT = 126
SEEDS = (41, 410, 4100)
TRAIN_STEPS, BATCH_WINDOWS, HIDDEN = 12, 8, 12
COSTS, FOLD_COSTS = (0, 2, 5, 10, 15), (5, 10)
BORROW = 0.005
PURGE, EMBARGO = 20, 5
DRAWS, BLOCK = 20_000, 21
MIXES = ("form4", "form4-8k", "form4-8k-xbrl")
MODELS = ("ridge", "kelly-mlp")
HYPOTHESIS = (
    "Causally disclosed opportunistic insider clusters add low-turnover, volatility-targeted "
    "equity residual alpha when fused with 8-K risk events and first-reported XBRL quality."
)


@dataclass(frozen=True, slots=True)
class Control:
    cadence: int
    speed: float
    deadband: float
    annual_vol: float


CONTROLS = (Control(10, 0.45, 0.0006, 0.08), Control(21, 0.72, 0.0016, 0.12))
TARGET_TURNOVER = (2.0, 6.0)
TARGET_VOL = (0.08, 0.12)
AIM_TURNOVER_BUDGET = 4.5
DIAGONAL_RISK_LIMIT = 0.10


@dataclass(frozen=True, slots=True)
class Trial:
    mix: str
    model: str
    control: Control

    @property
    def name(self) -> str:
        return f"{self.mix}:{self.model}:R{self.control.cadence}"


TRIALS = tuple(Trial(*row) for row in product(MIXES, MODELS, CONTROLS))
LABELS = tuple(trial.name for trial in TRIALS)
PRIMARY = "form4-8k-xbrl:kelly-mlp:R21"


def folds(sessions: int):
    return generate_cpcv_splits(
        sessions - WARMUP, n_groups=6, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )


def fit_mask(tail: np.ndarray) -> np.ndarray:
    if tail.dtype != np.bool_ or tail.ndim != 1:
        raise ValueError("Expected the evaluated session membership vector")
    return np.r_[np.ones(WARMUP, dtype=bool), tail]


def training_origins(mask: np.ndarray, cutoff: int, cadence: int, periods: int = 1) -> np.ndarray:
    """An observation uses signal through exit-open; the exit must precede this fit's decision."""
    span = periods * cadence + 1
    rows = np.arange(RISK_MINIMUM, cutoff - span)
    excluded = np.r_[0, np.cumsum(~mask[:cutoff])]
    return rows[excluded[rows + span + 1] == excluded[rows]]


def protocol() -> dict:
    return {
        "schema": "bayn.alpha41.preregistration.v1",
        "experiment_id": "ALPHA-41",
        "hypothesis": HYPOTHESIS,
        "development": ["2016-01-04", "2023-12-29"],
        "sealed_looks_allowed": 0,
        "authority": "OBSERVE",
        "scope": "138 registered U.S. SP100 equities; SPY risk and SHY cash references; no crypto",
        "primary": PRIMARY,
        "trials": [asdict(t) | {"name": t.name} for t in TRIALS],
        "signals": {
            "form4": {
                "history": (
                    "Issuer/owner open-market non-derivative P/S disclosed before each year; "
                    "all three prior trade years required"
                ),
                "routine": "Any common calendar month across the three prior years; classify anew each January",
                "exclusions": (
                    "As-filed amendments, indicated/mentioned plans, joint or ambiguous owners, "
                    "non-officer/director, unpriced or swap trades"
                ),
                "source": (
                    "SEC XML bulk extracts for routine history; original XML for every scoring accession "
                    "and submissions originals missing from the bulk"
                ),
                "clusters": "5/20/60 trading-session distinct C-suite/director buyers; zero below two",
                "rank_weights": {"ceo_or_cfo": 2, "other_c_suite": 1.5, "director": 1, "other_officer": 0.5},
                "flow": "Signed rank-weighted dollars / trailing 20d dollar volume at release; 60d/126d half lives",
                "interactions": ["distance from trailing 252d high", "trailing market-residual volatility"],
            },
            "8k": {
                "items": ["2.02", "1.01", "5.02", "4.02", "7.01", "8.01"],
                "intensity_half_life": 20,
                "restatement_risk_gate_sessions": 20,
            },
            "xbrl": {
                "features": [
                    "ttm_gp_a",
                    "ttm_roa",
                    "quarterly_seasonal_sue_roa",
                    "negative_ttm_operating_accruals",
                    "yoy_asset_growth",
                ],
                "availability": "Exact original 10-K/10-Q period and accession; full next session before use",
                "missing": "Cross-sectional neutral value, not a fabricated Company Fact",
            },
        },
        "timing": {
            "signals": "ET close, early-close aware; after-close signals wait for next eligible close",
            "fills": "Next open; defer whole pending book for a missing held or targeted quote",
            "training_warmup_sessions": WARMUP,
            "minimum_risk_sessions": RISK_MINIMUM,
            "refit_sessions": REFIT,
            "label": (
                "Next-open to next-open, horizon equals the arm's review interval; "
                "every covered session in training mask"
            ),
            "label_observable": "Exit open strictly before refit session",
        },
        "controls": {
            "gross_limit": 1.0,
            "diagonal_risk_share_limit": DIAGONAL_RISK_LIMIT,
            "neutrality": ["dollar", "sector", "SPY beta"],
            "aim_change_annual_traded_notional_budget": AIM_TURNOVER_BUDGET,
            "realized_target_annual_traded_notional": TARGET_TURNOVER,
            "realized_target_annual_vol": TARGET_VOL,
        },
        "fit": {
            "seeds": SEEDS,
            "ridge": "Seeded positive day reweights and fixed shrinkage 0.025",
            "mlp": {
                "hidden": HIDDEN,
                "updates": TRAIN_STEPS,
                "sampled_three_review_windows": BATCH_WINDOWS,
                "objective": (
                    "Net-of-5bp L1 trade and 50bp/year calendar-day short borrow + matched "
                    "next-open returns; log-growth"
                ),
            },
        },
        "validation": {
            "cpcv": [6, 3, PURGE, EMBARGO],
            "cost_bps": COSTS,
            "borrow_annual": BORROW,
            "bootstrap": {"draws_per_cost": DRAWS, "mean_block_sessions": BLOCK, "seed": SEEDS[0]},
            "cuda_only": True,
            "cutoff_prefix": "Bitwise causal weight and schedule rebuilds",
            "colab": {"lease_minutes": 60, "chunk_kib": 180},
            "formal": ["recursive-discovery e-BH", "MetaAllocator marginal log-growth"],
        },
        "promotion_gates": {
            "sharpe_at_5bp": 1.10,
            "sharpe_at_10bp": 0.90,
            "max_pbo": 0.25,
            "min_dsr": 0.95,
            "max_abs_baseline_correlation_exclusive": 0.20,
            "stresses": ["ex_top_1", "inverse_vol_20", "one_day_execution_lag", "all_phases"],
            "complete_folds": True,
            "bitwise_causal_prefix": True,
            "positive_allocator_log_growth": True,
        },
    }


def registration_bytes() -> bytes:
    return json.dumps(protocol(), sort_keys=True, indent=2, allow_nan=False).encode() + b"\n"
