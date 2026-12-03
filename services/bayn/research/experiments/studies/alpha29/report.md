# ALPHA-29: residual PCA and sector mean reversion

**No promotion.** Across the registered development sample, the primary was nearly uncorrelated with both
incumbents but lost money at 5 and 10 bp per side. The formal shadow replay lost 41.81 log basis points when it
admitted ALPHA-29. The sealed holdout was not opened. This experiment grants no execution or capital authority.

The [preregistration](alpha29-preregistration.md) and strategy were committed at
`99eb4e2d83c336c035b3e189215287211e57a50e` before any scores were inspected. The 12 trials used all 138 stocks and
2,012 sessions from 2016-01-04 through 2023-12-29 in dev pack
`523598dfa38663efa28848b904503e7c91275646fd04b0620f63837c5ae30536`. All 138 names reached a valid fit and received
a nonzero target in at least one trial. The panel obeys the equity entry boundary in
[`TradingScope.lean`](../../../formal/Bayn/TradingScope.lean). No crypto or ETF prices entered the model or left Galactic
for Colab.
The retrospective roster and fixed sector map are not point-in-time membership or industry histories.

## Development replay

The primary was `w60-k3-sector_plus_pca-e125`. The rolling OU half-life screen tests a short-lived stationary
spread model; it is not a full-sample cointegration significance test. The decision and execution clocks,
target limits, and charge schedule are those in the preregistration.

| One-way cost | Annualized Sharpe |   CAGR | Max drawdown |
| -----------: | ----------------: | -----: | -----------: |
|         0 bp |             0.653 |  1.89% |        5.40% |
|         2 bp |             0.132 |  0.35% |        6.23% |
|         5 bp |            -0.648 | -1.93% |       17.54% |
|        10 bp |            -1.938 | -5.61% |       37.20% |
|        15 bp |            -3.206 | -9.15% |       53.54% |

At 5 bp, the primary's `rho_B0` was +0.01183 and `rho_MacroV3` was -0.00386. The 25% static mix reduced the
incumbent portfolio's Sharpe by 0.145. Forced neutralization exits bypassed the entry deadband: actual one-way
turnover reached 38.23 times NAV per year despite five-session scheduled reviews. The 0 bp row still includes
short borrow. Neither decorrelation nor positive 0 bp Sharpe made this a viable sleeve.

All 20 CPCV splits were evaluated at 5 and 10 bp. Seven preregistered arms held cash and made canonical family
PBO undefined at both costs. One other arm had just one nonzero target row. Six distinct target paths remained
among the 12 registered arms. Primary DSR was 0.03434 at 5 bp and 3.56e-8 at 10 bp; none of its test splits had
positive Sharpe at either cost. No trials were dropped or substituted.

| Canonical stress                                    | 5 bp Sharpe | 10 bp Sharpe |
| --------------------------------------------------- | ----------: | -----------: |
| `ex_top_1` (KLAC)                                   |      -0.618 |       -1.904 |
| `inverse_vol_20`                                    |      -0.736 |       -2.102 |
| `one_day_execution_lag`                             |      -0.718 |       -2.004 |
| `phase_average` (one registered median-gap phase)   |      -0.648 |       -1.938 |
| Supplemental `phase_average` (five cadence offsets) |      -0.602 |       -1.891 |

The registered median gap was one session because of exits. The supplemental five-offset replay changes only the
phase test to the fixed scheduling cadence. It reproduces all 12 canonical target hashes, costs and CPCV results.

All 23 canonical prefix probes passed. Across every trial, maximum target weight was 10.00%, maximum diagonal
variance share was 9.99991%, and dollar, sector and beta net exposures were below `1e-10` in target-weight units.
These are target constraints, not claims about a drifted book. The pack records RTX as unquoted on
2020-03-31 through 2020-04-03. No primary position was stale on those dates. The held-RTX regression test confirms
that a missing opening quote defers the whole rebalance and that the gap is realized only on the returning quote.

## Colab and parity

L4 returned `FAILED_PRECONDITION` during allocation. The live fallback was a Tesla T4 with PyTorch
`2.14.1+cu130`. Its float64 fit/transfer/input pass took a median 3.20 s versus 17.73 s on the same worker's
two-thread CPU (5.55x). Including portfolio sizing, the medians were 5.70 s and 19.91 s (3.49x). These are
wall-clock ratios for the complete registered family, not isolated eigensolver timing or L4 estimates.

All 12 trials passed at `atol=1e-9` and `rtol=1e-7`. Eligibility and rebalance masks matched exactly. The
largest absolute errors were `5.21e-13` for the s-score and `8.33e-17` for the weight. A shock beginning
2020-01-02 changed later T4 weights but not the bitwise prefix through that date. The five fitted GPU checkpoints
also matched the canonical Galactic CPU primary at the registered tolerances.

Colab rejected standalone 4.18 MB and 2.52 MB Python cells with “The service is currently unavailable,” even
though a small readiness cell executed. The successful transfer losslessly packed the same float64 panel into
three fragments. The bridge retained its configured `MAX_CHUNK_BYTES` of 3,133,440; the actual largest fragment
was 628,937 raw bytes. Three upload cells and one launcher cell ran. The bridge verified deletion of the owned
session and runtime and returned `runtimes_after_cleanup: []`.

## Formal results

Recursive Discovery returned `REJECT_CAPACITY`. Its separate retrospective registry did not use the shared
prospective lifetime budget. The 20-split formal PBO was 0 under the runner's rank rule, but median out-of-sample
daily Sharpe was -0.264, DSR and HAC DSR were 0, matrix marginal growth was 0, and modeled capacity was $0.
Formal PBO is computed on the runner's cost-adjusted family and is not a substitute for the undefined
canonical PBO. No prospective series or e-value was supplied.

The shadow comparison fed the same dated, 5 bp net B0, Macro V3, and candidate returns into both replays.
Only the treatment replay admitted the candidate as a simulated micro sleeve. It received a nonzero weight on
1,704 sessions, never exceeded 2.5%, and ended retired. The exact terminal wealth ratio was
`118384556625/118880607471`; its natural log is `-0.004181410875414513259284597398388137773753`. Relative to
static 50/50 B0 + Macro V3, log-growth differences were -0.000481 without and -0.004662 with the candidate.
The two incumbent IDs represent research accounting streams, not disjoint physical ETF holdings.

## Evidence and reproduction

The [checked-in receipt](../receipts/alpha29-gpu-statarb-residual-pca.json) binds this report. The private objects
below were read back and matched their full SHA-256 keys; anonymous HEAD requests were denied. The research
writer tool was not advertised by the Agents memory gateway. The [ontology delta](alpha29-ontology-delta.json)
is a review proposal, not a live catalog write.

| Artifact                                           | Private S3 object                                                                                                                  |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Canonical playground evaluation                    | `s3://agents-artifacts/bayn-research-results/ALPHA-29/b5fab6f57178721035fad472553e433764f94d2c2ae81c862a9fdb5e487a1a7c.json`       |
| Supplemental phase evaluation                      | `s3://agents-artifacts/bayn-research-experiments/alpha29/3b0e065dd8cde48f15d12c69aa2252e24c36b8bf8388b39f628dbab043cf8b5f.json`    |
| Formal Recursive Discovery                         | `s3://agents-artifacts/bayn-research-experiments/alpha29/4b5b05469c2ec2292206e7e9fde0a670104ddec950f4e51824bd0cba3ad1516e.json`    |
| Shadow with ALPHA-29                               | `s3://agents-artifacts/bayn-research-experiments/alpha29/9a29b0124d7a940f1d9fe4f26e274c482baf1540eecd9c52514f3d49d33da1b3.json.gz` |
| Shadow without ALPHA-29                            | `s3://agents-artifacts/bayn-research-experiments/alpha29/5da3be78ad8168e6d9a0beae9a8374cec69b7fabfc0ae161a19b77c0972f9945.json.gz` |
| Per-trial risk and replay diagnostics              | `s3://agents-artifacts/bayn-research-experiments/alpha29/f73b3613e02412583a4f253aefddffba6536caec1956c4f40e32d4a6fb7938b5.json`    |
| CUDA timing, parity, transport and cleanup receipt | `s3://agents-artifacts/bayn-research-experiments/alpha29/4f20addd4e17b9b6df6e2e639625b424727ec3d9833b327d616812b177d52aa2.json`    |
| T4 fitted checkpoint                               | `s3://agents-artifacts/bayn-research-experiments/alpha29/e14f61eba46e800cb5bc396d2b84156568b6fa59248569a4382d40253c6fcf5b.npz`     |

From the repo root, use the registered pack and an owned Galactic CPU environment with PyTorch. This run used
`2.10.0+cpu` on Galactic. To reproduce the original bitwise canonical receipt, use the recorded strategy commit
and matching toolchain; different libraries may change weight bits without changing parity. The formal adapter
requires the strategy bytes from the canonical commit. Colab must already be authorized. Only after confirming
that L4 create_runtime rejected allocation and cleanup completed, pass
`--l4-allocation-rejection FAILED_PRECONDITION` to the Colab command.

```bash
R="$PWD/services/bayn/research"
W="$(mktemp -d)"
export PACK=/private/cache/objects/523598dfa38663efa28848b904503e7c91275646fd04b0620f63837c5ae30536
research() { uv run --directory "$R" "$@"; }
research python -m bayn_research.experiments.run_alpha29 prepare "$PACK" "$W/panel.npz"
research python -m bayn_research.experiments.run_alpha29 colab "$W/panel.npz" "$W/gpu"
read -r -a syms <<< "$(research python -c 'from bayn_research.experiments.alpha29_statarb import SYMBOLS; print(" ".join(SYMBOLS))')"
hypothesis="$(research python -c 'from bayn_research.experiments.alpha29_statarb import HYPOTHESIS; print(HYPOTHESIS)')"
research bayn-playground evaluate --pack "$PACK" --strategy "$R/scripts/alpha29-strategy.py" \
  --selected w60-k3-sector_plus_pca-e125 --symbols "${syms[@]}" --experiment-id ALPHA-29 \
  --hypothesis "$hypothesis" --cpcv-test-groups 3 --defer-unquoted --output "$W/canonical.json"
research python -m bayn_research.experiments.alpha29_formal "$PACK" "$W/canonical.json" "$W/formal"
```
