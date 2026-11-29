# ALPHA-18B XBRL quality: canonical and formal development evaluation

**NO_PROMOTION.** Bayn evaluated `ALPHA-18B-XBRL-C-R126` on Galactic through both development paths. The
canonical evaluator did not qualify it to request sealed scoring. The TypeScript recursive evaluator returned
`REJECT_CAPACITY`. This run consumed **zero sealed holdout looks** and granted no paper or live authority.

## Inputs and execution

- The archive pack covers 2,012 equity sessions from 2016-01-04 through 2023-12-29. The ordered 138-stock SIP
  roster, B0, and Macro V3 have the same daily session dates. The pack SHA-256 is `748db57846091a41ae99930acf159acb52c02763437eb1976584f7b0a7ba0339`.
- The rebuilt market and compact SEC packet matched the original SHA-256
  `02c75899004bc4062b1fec570cf6302a66e47cc75efed62a67d5d91e049d037d`. It admitted 5,955 periodic filings
  and 113,803 filed-date XBRL facts with no ingestion errors. XBRL facts become usable on the session after filing.
  The replay reproduced the [original study's](alpha18b-sec-nlp-full-scoring.md) 5 bp Sharpe of 0.6400612790654657.
  That study's verified receipt recorded 1.2439229129501117 one-way turnover per year, with signed 5 bp correlations
  of 0.03405894290373843 to B0 and 0.027224749654540702 to Macro V3.
- Both evaluations retain all 13 registered CPU trials, including the losing arms. FinBERT was a separate optional
  diagnostic and is not part of that registered CPU family. C R126 was selected before this replay.
- Auto Ontology was ready for `agents` and `bayn`. Its Intraday Alpha Baseline Preparation term describes a
  preparation record, not the historical market or filing tape. The semantic coverage query timed out. The archive and
  SEC digest, not catalog search coverage, establish the input data. No catalog or research database write was made.

## Canonical next-open evaluation

The adapter rebuilds the original signals with the canonical pack's OHLC bars. It averages the three equal-weight
phase targets into one book, with the union of their review dates. Each selected phase still reviews every 126 sessions;
the pooled schedule has a 42-session phase spacing. Signal-day targets use only admitted information through that
day. The fixed causal recipe has no supervised fit. The canonical evaluator fills at the next open, charges each
traded leg plus calendar-day short borrow, and checks all 42 phase shifts, the other three stresses, and 15 purged
folds. This is a different execution protocol from the original independent fixed-share closing books.

| Measure                     |                5 bp |                10 bp |
| --------------------------- | ------------------: | -------------------: |
| Full-path annualized Sharpe |  0.7105494121646151 |   0.6382002059451709 |
| CPCV PBO                    | 0.13333333333333333 |                  0.0 |
| Deflated Sharpe probability |  0.1797100881943655 | 0.014346300307072679 |
| Positive test fraction      |                 0.8 |                  0.8 |

One-way turnover was 1.2081728285671876 per year at 5 bp. Signed correlations at 5 bp were
0.03702503054113269 with B0 and 0.0004522459146527734 with Macro V3. The aligned
50/50 baseline Sharpe was 0.4901879748503121; a 25% candidate allocation changed it by
0.0789908417571516.

| Stress                  |     Sharpe at 5 bp |    Sharpe at 10 bp |
| ----------------------- | -----------------: | -----------------: |
| `ex_top_1`              | 0.7013244993272957 | 0.6282885725585753 |
| `inverse_vol_20`        | 0.5646052993468679 | 0.4776739568035208 |
| `one_day_execution_lag` |       Unexecutable |       Unexecutable |
| `phase_average`         |       Unexecutable |       Unexecutable |

The archive has no RTX quote on 2020-03-31 (execution row 1067). The one-day execution lag was unexecutable.
Of the 42 attempted phase offsets, 39 were unexecutable at the same row and failed the phase gate. The
receipt lists each failed offset. It does not average only the three surviving phases or fill the missing quote.

| Dev gate                | Result |
| ----------------------- | ------ |
| `sharpe_5bp`            | Fail   |
| `sharpe_10bp`           | Fail   |
| `rho_B0`                | Pass   |
| `rho_MacroV3`           | Pass   |
| `distinct_trials`       | Pass   |
| `pbo`                   | Pass   |
| `dsr`                   | Fail   |
| `positive_folds`        | Pass   |
| `marginal_sharpe_lift`  | Pass   |
| `causality`             | Pass   |
| `ex_top_1`              | Fail   |
| `inverse_vol_20`        | Fail   |
| `one_day_execution_lag` | Fail   |
| `phase_average`         | Fail   |

Canonical result: `NO_PROMOTION`. `eligible_to_request_sealed` was `false`.

## Formal recursive evaluation

The bridge passed the original fixed-share returns at 0 bp execution fees, with booked short borrow, for every trial.
It passed the pack's unrounded 5 bp B0 and Macro V3 columns and their 50/50 daily mix without resampling. The pack
charges B0 5 bp per side; the original study used the B0 round-trip fee field.

The TypeScript evaluator applied its own **daily** linear slippage and square-root impact model. The manifest uses the
recursive generator's 5 bp slippage and 15 bp impact coefficient, the original replay AUM of USD 100,000, and a
reference ADV of USD 43,820,173.011199996. The ADV is the minimum prior-20-session VWAP times volume ADV across
the candidate's actual traded name/session pairs.
The v1 `cross-sectional-carry` family and required band, stop, collar, and volatility fields are manifest metadata,
not instructions to the closing replay.

The cohort was committed before this formal manifest's birth, not before the historical ALPHA-18B study. It names
four members at alpha `1/40`. This registry also opts into a `1/40` lifetime budget, stricter than the TypeScript
default of `1/20`. These are retrospective development returns. No post-birth micro-return evidence was supplied;
the emitted e-value is `null` and prospective selection is `false`.

| TypeScript diagnostic                                 |                                      Value |
| ----------------------------------------------------- | -----------------------------------------: |
| CPCV split count / PBO                                |                                     15 / 0 |
| CPCV median daily out-of-sample Sharpe                |                       -0.37134053572515907 |
| Daily sample Sharpe / expected null Sharpe            | -0.48863897007533963 / 0.25020188749969263 |
| DSR / HAC-DSR                                         |                                      0 / 0 |
| HAC Sharpe standard error                             |                        0.03422813740328741 |
| Incremental daily log growth                          |                     -0.0006104517286754722 |
| Marginal alpha / matrix log growth                    |                 -0.0005230574953410095 / 0 |
| `scalarOrthogonalityPassed`                           |                                    `false` |
| Capacity-adjusted expected daily return at target AUM |                     -0.0005235376698584439 |
| Capacity ceiling (USD)                                |                                          0 |

The historical 0.640 Sharpe and small correlations to **individual** sleeves do not establish the formal scalar
gate. `hasPositiveMarginalLogGrowth` tests cost-adjusted daily inputs against the actual paired portfolio. The
`capacityAdjustedNetReturnMicros` cross-check uses the same modeled costs. The unchanged CLI reported:

- CPCV/PBO failed (pbo=0.000, medianOosSharpe=-0.3713)
- DSR/HAC failed (dsr=0.000, hacDsr=0.000, trials=13)
- Incremental log-growth below hurdle (-0.000610 < 0.00005)
- Insufficient marginal portfolio log-growth (deltaG=0.00e+0, ortho=false)
- Capacity exhausted at targetAumUsd=100000 (ceiling=0)

## Receipt identities

| Item                              | Value                                                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Evaluation source commit          | `52417c9c6425239280c2da66480774796169f51c`                                                                                           |
| Canonical preregistration SHA-256 | `6c0a50b649cd413617e387cdd31c6e678a180942b59f23b8c46107297ed7909e`                                                                   |
| Adapter source SHA-256            | `05d20be4a0038bfc9085d66b43520ba79a662b97ce0199f1c88a6f5e93481280`                                                                   |
| Dated formal input SHA-256        | `248c30db332033752340b0b67143e9f5ffabee815418fd4ed4ad1508966c2479`                                                                   |
| Formal manifest hash              | `ae7273f6ac3cb6e383fdb9cc8122bed3309bdb0783203988d3f44b2f01455bdf`                                                                   |
| Committed cohort digest           | `143439a46e052750fd0ed910e27631131d1c404a70e1d3bbfa17151bcb3531a2`                                                                   |
| Formal birth (UTC)                | `2026-11-29T04:41:01.695Z`                                                                                                           |
| Exact canonical receipt           | `s3://agents-artifacts/bayn-research-results/ALPHA-18B-FORMAL/f6f4df0ac0f4d22e8bb9b1f6c5e4eef6cc4a6ec875578a3f5b03240029a746b8.json` |
| Exact TypeScript evaluation       | `s3://agents-artifacts/bayn-research-results/ALPHA-18B-FORMAL/71a4e4ef22e2e0f3869a7b7e410c180646f80c156de1f4c3045a05a2782b8420.json` |

Both private S3 objects were read back and checked by SHA-256. Git stores only this report, the
[aggregate ExperimentRecord](../receipts/alpha18b-formal-evaluation.json), and the
[ontology proposal](alpha18b-ontology-delta.json). No return arrays, filing packets, or market data are checked in.

## Reproduce

On Galactic, build the verified pack with `bayn-playground dev-pack` and reconstruct the market and SEC files
as in the [ALPHA-18 instructions](alpha18-sec-nlp-lazy-prices-tnic.md#reproduce). Save the Python block below as
`alpha18b_strategy.py` beside `market.json.gz` and `sec/`. It refuses any packet whose bytes differ. The canonical
preregistration hash includes the evaluation source commit. Set `PACK` to the verified pack and `WORK` to the
private directory with the adapter, then run:

```bash
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
bayn() { uv run --directory services/bayn/research bayn-playground "$@"; }
mapfile -t symbols < <(jq -r '.universe[]' \
  services/bayn/research/experiments/receipts/alpha18b-sec-nlp-full-scoring.json)
bayn evaluate --pack "$PACK" --strategy "$WORK/alpha18b_strategy.py" --selected C:R126:H63:M63 \
  --symbols "${symbols[@]}" --phase-period 42 --experiment-id ALPHA-18B-FORMAL \
  --hypothesis "Point-in-time XBRL quality at a 126-session review cadence can add decorrelated net returns." \
  --output "$WORK/canonical.json"
uv run --directory services/bayn/research python "$WORK/alpha18b_strategy.py" "$PACK" \
  2026-11-29T04:41:01.695Z "$WORK/formal-input.json"
bayn formal-eval "$WORK/formal-input.json" --output "$WORK/formal.json"
```

For other studies, use the `evidence` object in the reproduction adapter as the formal input contract. Date rows
align each daily return
series by index. The command reads the cohort roster from the registry committed at `HEAD`. For an actual
post-birth test, supply increasing `prospectiveDates` together with one signed integer micro-return string per
date in `prospectiveReturnDiffsMicros`. Omit both when no such evidence exists. The bridge does not accept
caller-supplied thresholds or peer e-values.

<details>
<summary>ALPHA-18B reproduction adapter</summary>

```python
"""Replay the complete ALPHA-18B CPU family, with separate next-open and fixed-share execution."""

import argparse
import hashlib
import json
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import numpy as np

from bayn_research.models import sec_nlp_full_eval as original
from bayn_research.models import sec_nlp_lazy_prices as model
from bayn_research.playground.dev_pack import load_daily, open_pack
from bayn_research.playground.formal_gate import COHORT_REGISTRY
from bayn_research.validation.cpcv import annualized_sharpe

ROOT = Path(__file__).parent
MARKET = ROOT / "market.json.gz"
SEC = ROOT / "sec"
EXPECTED = "02c75899004bc4062b1fec570cf6302a66e47cc75efed62a67d5d91e049d037d"
SELECTED = "C:R126:H63:M63"
market = model.load_market(MARKET)
if model._data_digest(MARKET, SEC, market.symbols) != EXPECTED:
    raise ValueError("not the ALPHA-18B registered market/SEC packet")
sec = model.load_sec_inputs(SEC, market.symbols)


def canonical_builder(config):
    def build(dates, symbols, bars, _train_mask):
        if tuple(dates) != market.dates or symbols != market.symbols:
            raise ValueError("canonical pack does not match the ALPHA-18B calendar and roster")
        # The fixed recipe has no supervised fit. Time-varying features only read admitted past data.
        local = replace(market, ohlc=bars[..., :4])
        features = canonical_features(bars, local)
        targets, reviews, _ = model._candidate_targets(local, features, config)
        # The model stores signal-t targets at t+1. Canonical evaluate takes signal-t weights
        # at t and fills at the next open. Merge equal-weight sleeves into one next-open book.
        weights, mask = np.zeros_like(targets[0]), np.zeros_like(reviews[0])
        weights[:-1] = targets[:, 1:].mean(axis=0)
        mask[:-1] = reviews[:, 1:].any(axis=0)
        return weights, mask

    return build


_unshocked = None


def canonical_features(bars, local):
    global _unshocked
    if _unshocked is not None and bars is _unshocked[0]:
        return _unshocked[1]
    features = model.build_features(local, sec, None)
    # The evaluator reuses one read-only bar tape across folds. Perturbations have a different tape.
    if _unshocked is None and not bars.flags.writeable:
        _unshocked = bars, features
    return features


TRIALS = {config.id: canonical_builder(config) for config in original.CPU_CANDIDATES}


def export_formal(pack_path, born_at, output):
    pack = open_pack(pack_path, pack_path.name)
    daily = load_daily(pack)
    stock_bars = daily["equity_bars"][:, daily["stock_mask"]]
    if (
        tuple(daily["equity_dates"]) != market.dates
        or tuple(daily["equity_symbols"][daily["stock_mask"]]) != market.symbols
    ):
        raise ValueError("formal pack does not match the ALPHA-18B calendar and roster")

    inputs = model.build_features(market, sec, None)
    matrix = {}
    costs = (0, *model.COSTS)
    # Add an accounting output only. Reuse the original replay's gross sizing and borrow.
    with patch.object(model, "COSTS", costs):
        for config in original.CPU_CANDIDATES:
            path, _ = original._replay(market, inputs, config)
            matrix[config.id] = path.net[0].tolist()
            if config.id == SELECTED:
                selected = path

    orders = selected.orders.any(axis=0)
    # Conservative development-only liquidity reference: minimum prior-20-session VWAP times
    # volume ADV among actual traded name/session pairs. Never impute missing ADV.
    trailing = np.lib.stride_tricks.sliding_window_view(stock_bars[..., 4] * stock_bars[..., 5], 20, axis=0)
    adv = trailing[:-1].mean(axis=-1)[orders[20:]]
    if orders[:20].any() or not len(adv) or not np.isfinite(adv).all() or np.any(adv <= 0):
        raise ValueError("missing verified trailing ADV for a selected execution")
    record = json.loads(COHORT_REGISTRY.read_bytes())["records"][0]
    cohort = record["cohort"]
    basis = daily["baseline"]
    manifest = {
        "schemaVersion": "bayn.recursive-candidate-manifest.v1",
        "candidateId": "ALPHA-18B-XBRL-C-R126",
        "cohortId": cohort["cohortId"],
        "cohortDigest": record["cohortDigest"],
        "generation": 1,
        "family": "cross-sectional-carry",
        "universe": market.symbols,
        # v1 envelope metadata. The fixed-share replay does not run stops, bands, or collars.
        "parameters": {
            "lookbackSessions": 126,
            "bandMultiplierBps": 10_000,
            "rebalanceDeadbandBps": 500,
            "stopAtrMultipleBps": 15_000,
            "collarFloorBps": 50,
            "collarCapBps": 150,
            "volTargetBps": 1_500,
        },
        "oneWaySlippageBps": 5,
        "impactCoeffBps": 15,
        "targetAumUsd": original.REPLAY_CAPITAL,
        "referenceAdvUsd": float(adv.min()),
        "cohortAlphaNumerator": cohort["alphaNumerator"],
        "cohortAlphaDenominator": cohort["alphaDenominator"],
        "bornAt": born_at,
    }
    evidence = {
        "manifest": manifest,
        "developmentDates": market.dates,
        "candidateReturns": matrix[SELECTED],
        "familyReturnMatrix": list(matrix.values()),
        "incumbentSleeveReturns": basis.T.tolist(),
        "incumbentPortfolioReturns": basis.mean(axis=1).tolist(),
        "totalTrialsEvaluated": len(matrix),
    }
    with output.open("x", encoding="utf-8") as handle:
        json.dump(evidence, handle, allow_nan=False, separators=(",", ":"))
        handle.write("\n")
    print("formal-input-sha256", hashlib.sha256(output.read_bytes()).hexdigest())
    print("referenceAdvUsd", manifest["referenceAdvUsd"])
    print("historical 5 bp Sharpe", annualized_sharpe(selected.net[costs.index(5)]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path)
    parser.add_argument("born_at")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    export_formal(args.pack, args.born_at, args.output)
```

</details>
