# ALPHA-24: Volatility-managed ETF carry and trend

**NO_PROMOTION.** None of the six ETF rules cleared the development gates. The direct Macro V3 overlay
reduced turnover but lowered both standalone and combined Sharpe at 5 and 10 bp. The sealed holdout
stayed untouched (zero looks).

## Questions and pre-registration

1. Can a long-only ETF sleeve add a distinct return stream to B0 and Macro V3 after trading costs?
2. Can the same inverse-variance idea and a 15% drift band improve the exact Macro V3 replay and its paired B0 book?

[ALPHA-23](alpha23-crypto-funding-carry.md) found +1.5745 / +1.5192 Sharpe at 15 / 25 bp on extended
Binance, with 19/20 positive splits. PBO was 0.65, and exact Alpaca peaked at +0.5471 / +0.4860 and
PBO 0.70. Its band was 1.5% of NAV per asset, not the 15% portfolio drift threshold tested here.
ALPHA-24 tests a fixed six-rule grid on the complete daily ETF development calendar. A smaller search
does not guarantee lower PBO. Unlike the broad directional ETF rotation in ALPHA-6, this grid buys
the stronger side of matched ETF pairs, uses an explicit Treasury carry hurdle, and tests correlation
against the two exact books.

[Moskowitz, Ooi and Pedersen (2012)](https://doi.org/10.1016/j.jfineco.2011.11.003) motivate two-horizon
trend confirmation. [Koijen et al. (2018)](https://doi.org/10.1016/j.jfineco.2017.11.002) distinguish
carry from expected price appreciation. The registered SIP tape has total-return marks, not forward
curves or point-in-time distribution yields. This study uses SHY's trailing 126-session log total
return, floored at zero and divided by 126, as a short-Treasury yield proxy and opportunity-cost hurdle.
It includes duration gains and losses, is not the fund's yield to maturity, and does not identify any
individual ETF's dividend or futures roll carry. Cash earns zero. No synthetic carry is credited.

Each rule gives three separate pair decisions one third of capital each. A side wins only if it
outperforms its partner over **both** 21 and 63 sessions and its own return over each horizon exceeds
the SHY hurdle scaled to that horizon. Otherwise, that budget stays in cash or SHY as registered.
The UUP/SHY block uses SHY as the relative hurdle; failure to select UUP follows the rule's idle policy.
These are long-only spread **signals**, not dollar-neutral spread positions. The second and third rules
test commodity, dollar, and rates without an equity leg. Ticker overlap with Macro V3 is possible, so
orthogonality is tested on net returns, not assumed from the pair design.

| Trial                     | Fixed pair decisions      | Idle budget |
| ------------------------- | ------------------------- | ----------- |
| `duration-credit-global`  | TLT/IEF, HYG/LQD, EEM/EFA | Cash        |
| `metal-dollar-inflation`  | SLV/GLD, UUP/SHY, TIP/IEF | Cash        |
| `energy-dollar-duration`  | USO/DBC, UUP/SHY, TLT/IEF | Cash        |
| `inflation-credit-metals` | TIP/IEF, HYG/LQD, SLV/GLD | SHY         |
| `energy-credit-global`    | USO/DBC, HYG/LQD, EEM/EFA | SHY         |
| `metals-dollar-global`    | SLV/GLD, UUP/SHY, EEM/EFA | SHY         |

[Moreira and Muir (2017)](https://doi.org/10.1111/jofi.12513) motivate multiplying the seed by
`min(1, 0.10² / annualized_variance)`. The variance is 252 times the mean squared simple return of the
**current seed** projected onto the last 20 completed close-to-close observations. This is a
long-only inverse-variance cap anchored at 10%, not an inverse-volatility constant-risk target or a
bound on realized volatility. [Baltas and Kosowski (2020)](https://doi.org/10.1002/9781119599364.ch3)
motivate testing trading frequency and turnover. The review grid starts at the first session and repeats
every five sessions. A review must move at least 15% of prior NAV on the larger of the buy and sell
sides. There is one 126-session warm-up and no fitted parameter, volatility floor, or searched threshold.

The ETF replay starts at $60,000 in cash. It sizes whole share equivalents from the prior close and NAV,
leaves a 1% cash buffer in target weights, and prices both sides at the next archived open. Sales execute
first. An opening gap that makes the buy basket unaffordable cancels those buys without resizing them.
Fees apply to every executed dollar. One-way turnover is half the absolute traded notional divided
by prior close NAV, annualized by 252 sessions. There is no leverage or short borrow. This assumes
sale proceeds can fund the same opening rotation. It does not simulate settlement restrictions, market
impact, or fill priority. Adjusted prices are research marks, not historical raw order prices or a
guarantee an eligible Alpaca account could obtain those fills.

## Tests and decision rules

Use exactly the registered 2,012 XNYS sessions from 2016-01-04 through 2023-12-29 from the Galactic SIP
development pack. Keep all six rules. The 5 and 10 bp per-side paths use chronological replay and a
six-group, three-test-group CPCV with 20-session purge and 5-session embargo. Each split scores the
continuous portfolio path on its own dates. No estimator refits on train or test membership. PBO ranks
each train winner against all six test results; any unrankable fold vetoes PBO. DSR uses the six-rule
daily Sharpe dispersion, not a cross-study or serial-dependence adjustment.

Required at both costs: Sharpe at least 1.00 / 0.85 respectively, PBO below 0.25, positive DSR, at least
16/20 splits positive at both fees, absolute correlations strictly below 0.20 with **each** benchmark,
and one-way turnover at most 8× per year. The 37.5/37.5/25 B0/Macro V3/candidate mix must improve
on the same-date 50/50 book at both costs. Both books pay the stated fee on the full L1 sleeve
transfers for daily resets. Also require the mix's dev Sharpe to exceed the published +1.924 at 5 bp.
That figure is a separate historical replay reference, not a contemporaneous dev control or evidence
of realized live performance. Ex-top-1 and ex-top-3 remove the largest realized gross contribution
volatility at 5 bp, retain the signals, and send the removed target budgets to cash. Each stress must
retain the economic gates. The registered promotion gates remain separate and unchanged.

The structural audit measures submitted whole-unit deltas over the full prefix through a nonzero order
day. It flips the direction of every subsequent nonflat OHLC candle while changing its price level, then
independently changes just the execution session close. Both shocks must stay below `1e-12` units. The
unmodified playground evaluator also scores all six builders with `metal-dollar-inflation` as the fixed
diagnostic selection and a 63-session phase window. Its canonical 15-fold replay uses open-sized
fractions and 5 bp decision events. It is a separate robustness screen, not the fixed-unit result.

For the direct diagnostic, reuse the registered F4 and O1 targets, original 7% cap, review calendars,
whole-share execution, and next-session buy after a sell. Change only the drift band from 12% to
15% and multiply non-SHY targets by the same 10%-anchored inverse-variance cap. The overlay projects
the joint Macro V3 target onto 20 completed returns at each review and parks the difference in SHY.
Both cost tiers must improve Macro V3 Sharpe, reduce max drawdown and turnover, and not reduce
Sharpe or CAGR or increase drawdown for the 50/50 B0 book. This diagnostic is not one of the six
Sleeve #3 trials and cannot authorize a strategy change.

This registration does not authorize opening the holdout. There is no sealed scorer in this change.

## Development coverage

The registered [development pack](../../README.md#use-the-archive-and-evaluate-a-candidate) supplied all
2,012 sessions for each of the 13 ETFs. The smallest median daily close × volume proxy was $24.5 million
for UUP. These are Alpaca SIP daily marks with split and dividend adjustment. No substitute prices or
provider data entered the replay. The archive reader filtered by date before decoding market fields;
it did not open the separate sealed B0 tape. The scoring and shock code never admitted post-cutoff dates.

The [Alpaca Assets API](https://docs.alpaca.markets/us/reference/get-v2-assets-symbol_or_asset_id)
returned all 13 tickers as active, tradable US securities. The run used only cash-funded long positions
and exits, so no shortability, locate, options, or margin assumption entered the candidate.
DBC and UUP carry the `ptp_with_exception` attribute. This is a security-level asset check, not
verification of an account's jurisdiction, eligibility, or actual fills. The roster is retrospective.

The [dev benchmark export](../../scripts/alpha14-inputs.ts) verified B0's registered train and validation
receipts and called the registered Macro V3 replay for both cost tiers. The exact-date 5 bp-per-side
B0 and Macro V3 paths matched the pack bit for bit. With both sleeves charged 5 / 10 bp per side,
the paired dev book scored **+0.4852 / −0.6505**. This is lower than the earlier reported dev reference
because that comparison uses B0 at 5 bp **round trip** at both Macro fee tiers. The direct diagnostic
below checks both conventions. Neither uses sealed or live market data.

## Sleeve #3 development results

| Trial                     |  Sharpe 5 / 10 bp | Positive splits | ρ B0 / Macro at 10 bp | One-way TO at 10 bp | Paired Sharpe lift 5 / 10 bp |
| ------------------------- | ----------------: | --------------: | --------------------: | ------------------: | ---------------------------: |
| `duration-credit-global`  | −0.0202 / −0.1583 |            7/20 |       +0.001 / +0.282 |               6.16× |            −0.0478 / +0.0050 |
| `metal-dollar-inflation`  | −0.4106 / −0.5346 |            0/20 |       −0.018 / +0.318 |               5.40× |            −0.1575 / −0.1026 |
| `energy-dollar-duration`  | +0.4749 / +0.3907 |           16/20 |       +0.007 / +0.237 |               4.62× |            +0.1133 / +0.2029 |
| `inflation-credit-metals` | −0.5371 / −0.7802 |            0/20 |       −0.021 / +0.457 |              11.66× |            −0.2162 / −0.1689 |
| `energy-credit-global`    | +0.5702 / +0.3747 |           17/20 |       −0.008 / +0.465 |              11.47× |            +0.1329 / +0.2253 |
| `metals-dollar-global`    | −0.1749 / −0.3747 |            3/20 |       −0.013 / +0.433 |               9.26× |            −0.1041 / −0.0469 |

All 20 splits ranked. PBO was **0.10 / 0.05** at 5 / 10 bp. The best 10 bp rule,
`energy-dollar-duration`, had DSR **0.3702 / 0.2534** and failed the return and Macro V3 correlation
floors at both fees. The three SHY rotations all exceeded 8× one-way turnover. Every trial missed
both Sharpe floors and the Macro V3 correlation threshold, and no dev mix scored above +1.924
at 5 bp. Small-grid PBO and near-zero B0 correlation did not imply a distinct source of net returns.

No configuration survived both concentration stresses. The table lists 10 bp Sharpe after removing
holdings by 5 bp contribution volatility. The removed symbols remain signal inputs, not holdings.

| Trial                     | Ex top 1 | 10 bp SR | Ex top 3      | 10 bp SR |
| ------------------------- | -------- | -------: | ------------- | -------: |
| `duration-credit-global`  | TLT      |  +0.0184 | TLT, EEM, EFA |  −0.3623 |
| `metal-dollar-inflation`  | SLV      |  −0.3186 | SLV, GLD, UUP |  −0.2071 |
| `energy-dollar-duration`  | USO      |  −0.2057 | USO, TLT, UUP |  −0.4560 |
| `inflation-credit-metals` | SLV      |  −0.6553 | SLV, GLD, LQD |  −0.6909 |
| `energy-credit-global`    | USO      |  −0.1252 | USO, EEM, EFA |  −0.4886 |
| `metals-dollar-global`    | SLV      |  −0.0076 | SLV, EEM, GLD |  +0.2786 |

The separate canonical run ranked all 15 folds at both fees, with PBO **0.1333 / 0.1333**.
The preselected `metal-dollar-inflation` scored **−0.4066 / −0.5310**. It failed the canonical
return, Macro V3 correlation, DSR, positive-fold, paired-lift and stress checks. Its 18 causality
probes passed. Neither evaluation was eligible to request sealed scoring.

## Direct Macro V3 diagnostic

The only changes are the inverse-variance cap and the 15% review band. The review schedule, cash and
share accounting, frozen source of F4 and O1 and original 7% cap are unchanged. MaxDD is a positive
depth; lower is better.

| Fee per side | Macro Sharpe (base → overlay) |   Macro MaxDD | Macro one-way TO |      50/50 Sharpe |     50/50 MaxDD |
| -----------: | ----------------------------: | ------------: | ---------------: | ----------------: | --------------: |
|         5 bp |             +1.0687 → +1.0586 | 9.09% → 9.03% |  1.105× → 1.077× | +0.4852 → +0.4784 |   6.28% → 6.28% |
|        10 bp |             +1.0463 → +1.0148 | 9.05% → 9.59% |  1.105× → 1.059× | −0.6505 → −0.6642 | 25.05% → 25.40% |

The [published-reference fee convention](alpha17-vrp-cross-asset-carry.md#development-inputs-and-baseline-parity)
fixes B0 at 5 bp round trip, funds the book at the first close, and applies 5 / 10 bp to Macro
and sleeve transfers. This reproduced the registered dev 50/50 Sharpe **+1.042334 / +1.025108**.
The overlay lowered it to **+1.035936 / +1.010435** and lowered CAGR from **4.86% / 4.78%** to
**4.83% / 4.71%**, with unchanged MaxDD at **4.79% / 4.84%**. The proposed Macro V3 changes
do not improve the exact paired book under either fee convention.

## Causality and evidence

All six dev paths at both fees had **zero** change in submitted or filled whole units through the
shocked session, for both the future OHLC reversal and same-bar close shocks.
The [pytest suite](../../tests/test_vol_managed_carry_trend.py) also verifies that these perturbations
change valuations. In negative controls, using the execution close for sizing changed two submitted
units, and reading the day after execution changed 147. The [Macro V3 replay test](../../../tools/multi-account-daily-sleeves/walk-forward-v3.test.ts)
checks opening holdings under both shocks and tests that the overlay reacts to a completed return shock.

The six rules were registered before the first archive scoring in
[the registration commit](https://github.com/proompteng/lab/commit/b7297ae2a8832e2f247893bc5d240e4c824da0e2).
In the canonical evaluator the untouched archive view and its shocked copy originally had different array
strides. That changed reduction rounding in nine pre-shock weight entries by at most `5.55e-17` at the
midpoint, without changing the review events. The scored revision
[`8c965a4be2ca6e28f77447022d6c52a0d9361c85`](https://github.com/proompteng/lab/commit/8c965a4be2ca6e28f77447022d6c52a0d9361c85)
normalizes price arrays before computing weights and replaying. It changed no gate decision or rank.
The largest absolute difference anywhere in the fixed-share numeric development receipt was
`2.06e-14`, on a fold Sharpe. Two runs at the scored revision produced byte-identical fixed-share receipts.

Compute was local CPU, Python 3.12.12, NumPy 2.5.5. No Colab runtime or GPU was needed. Auto Ontology
returned a ready Bayn catalog and execution-slippage metadata but no mapped research-experiment relation.
The [ontology delta](alpha24-ontology-delta.json) proposes rules only and applies no catalog changes.
No approved research database writer was configured, so there was no database upsert. The shared
ledger, frozen receipts and capital authority were not changed.

| Artifact                         | SHA-256                                                            |
| -------------------------------- | ------------------------------------------------------------------ |
| Dev pack manifest                | `ba8ce22924168bde634b9a9daa72850c1fa45b192bfeacf8de9968f511a73aa8` |
| Dev daily tensor                 | `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b` |
| Benchmark sidecar                | `1ce27d6391ceb20251ecb0102c1bde153b93427f2a58976f01b3c214e9f1f4fa` |
| Scored strategy                  | `be070060fefa7a01fd23587afbe0a3afa983898ebc748592b524421504a0efea` |
| Canonical evaluator registration | `3243cc499584efb058eea8a9e45766e679b1e22a476779d7267d01196d57f613` |

All trial and fold aggregates, both Macro diagnostics and the asset-status check are in the private
receipt at `s3://agents-artifacts/bayn-research-experiments/alpha24/a264000593c3d65b4870276e29f6fe8f93e883efc8e606d88dd692eee7d41dbb.json.gz`.
The signed readback matched the content hash. Anonymous GET returned HTTP 403. Raw data and weights
are not in the receipt or in Git. The [ExperimentRecord](../receipts/alpha24-vol-managed-carry-trend.json)
binds this formatted report.

## Reproduce

From the scored revision with the existing Galactic archive identity:

```sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
pack=$(uv run --directory services/bayn/research --extra dev bayn-playground dev-pack --cache-dir "$work/cache" | jq -er .path)
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha24 "$work/benchmarks.json.gz")
uv run --directory services/bayn/research --extra dev python -m bayn_research.models.vol_managed_carry_trend \
  "$pack" "$work/benchmarks.json.gz" "$work/development.json"
uv run --directory services/bayn/research --extra dev bayn-playground evaluate --pack "$pack" \
  --strategy "$PWD/services/bayn/research/src/bayn_research/models/vol_managed_carry_trend.py" \
  --selected metal-dollar-inflation --phase-period 63 \
  --symbols DBC EEM EFA GLD HYG IEF LQD SHY SLV TIP TLT USO UUP \
  --experiment-id ALPHA-24 \
  --hypothesis "Long-only paired ETF trend with a short Treasury carry hurdle, 10% inverse variance overlay and 15% drift band." \
  --output "$work/canonical.json"
```

To reproduce the published-reference Macro comparison without another archive access, read the exact
B0 10 and 20 bp round-trip return vectors from the sidecar. The registered `netAt` function is affine
in round-trip bp, so the 5 bp vector is `r10 + (r10 - r20) / 2`. For each Macro fee and mode, apply
ALPHA-17's [first-close blend](../../src/bayn_research/models/vrp_cross_asset_carry.py#L380-L386) to
the repriced B0 return vector and the Macro return column, with weights `(0.5, 0.5)`.
