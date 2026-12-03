# ALPHA-32: Equity intraday liquidity

**Galactic development verdict: `NO_PROMOTION`.** The six preregistered candidates failed at 5 bp per traded leg.
The formal shadow allocator ended with less wealth when allowed to allocate to the selected candidate. This is
CPU diagnostic evidence. A live Colab study and GPU checkpoint are not verified. Sealed looks: **0**.

## Sample and execution

The pinned 2016-01-04 through 2023-12-29 SIP archive contributes 5,323,191 RTH bars on 2,012 sessions, including 15
early closes. The study retains all 46 registered common-stock columns and uses no ETF or crypto positions.
The canonical pack's required companion slot contains only an unquoted sentinel and no crypto observations.
ALAB, GEV, and SNDK have no dev observations. They have no weights or fills. Snowflake and post-merger Vertiv first
became eligible on 2020-12-10 and 2020-05-06. The loader excludes 27,918 prior `SNOW` rows and 5,049 pre-merger
`VRT` rows using the boundaries in the [preregistration](alpha32-preregistration.md). This is causal admission within
the fixed archive roster, not a claim that the roster represents every stock that traded historically.

The native replay fixes share counts at the last completed observation, then fills only against later observed SIP
prices. It charges both traded legs and short borrow. Twelve nonzero-order shocks, two per trial, preserved the
order and target prefix byte for byte. The full closing signal cannot earn the gap into the first tradable open.
The previous-close to next-open diagnostic averaged +3.95 bp per session of signed target response across 1,922
matched sessions. The actual overnight trial removes the final bar from the decision and enters at that bar's open.

Missing quotes matter. The 10:00-to-close trial recorded ten unfilled closing legs in the last half hour, across
two sessions. No missing exit was booked as a fill. The held name stayed in the book. This archive cannot
establish a zero-overnight version at the specified exit clock. The delivery retains that exception rather than
using later coverage to screen entries. The 12% cap holds at target formation: the largest diagonal variance
share across the main and exclusion books was 9.63%. It did **not** hold at every realized mark. The selected
book reached 12.46%; the two ensemble books each had a 100% maximum measured share after partial execution.
These observations disqualify a claim of execution-level concentration control.

## Native Galactic results

Cost grid is per side. Exclusions rebuild eligibility, relative ranks and fits independently. They cannot select
a winner. Turnover is annualized traded notional divided by NAV, including both sides.

| Trial                | Sharpe 0 bp |   2 bp |       5 bp |  10 bp |   15 bp | 5 bp turnover | Ex-MSTR 5 bp | Ex-top-1 5 bp |
| -------------------- | ----------: | -----: | ---------: | -----: | ------: | ------------: | -----------: | ------------- |
| 32A next open        |       0.248 | -1.273 |     -3.550 | -7.327 | -11.064 |       391.22x |       -3.515 | NVDA: -3.518  |
| 32A overnight        |       1.489 | -0.491 |     -3.421 | -8.110 | -12.369 |       391.08x |       -3.322 | PANW: -3.575  |
| 32B opening          |      -0.401 | -2.110 |     -4.668 | -8.901 | -13.074 |       390.24x |       -4.691 | SHOP: -4.658  |
| **32B hysteresis**   |       0.125 | -0.106 | **-0.451** | -1.021 |  -1.580 |        70.53x |       -0.377 | TSM: -0.570   |
| 32C equal-risk ranks |      -0.208 | -0.497 |     -0.931 | -1.649 |  -2.352 |        92.31x |       -0.968 | TSM: -1.000   |
| 32C shrinkage        |      -0.088 | -0.375 |     -0.806 | -1.520 |  -2.221 |        92.48x |       -0.702 | TSM: -0.875   |

The registered 5 bp cumulative log-growth rule selected 32B hysteresis. Lower turnover did not preserve the
edge: only one of its 20 CPCV test folds had positive 5 bp Sharpe. Native 5 bp PBO was 0 and DSR was about
3.2e-15. The opening and volume-clock rank pillars had correlation +0.45. They were not empirically orthogonal.
Feature transport uses signed-log price and dollar-volume bins; exact prices for sizing and fills never go through
that codec. Against the unquantized Galactic calculation, the 95th-percentile absolute VPIN difference was 0.0495
at the open and 0.0385 at the close. Transport error is not a GPU/CPU parity measurement.

Across four stationary-bootstrap seeds, the selected trial's 20-session mean-block 95% Sharpe
interval was [-1.145, 0.253] at 5 bp; 9.6% of resamples compounded positively.
Four seeded shrinkage fits had 5 bp Sharpe between -0.806 and -0.627.
The attached evidence also retains the five-session block and 10 bp results. These are Galactic CPU
robustness checks, not live CUDA findings, and did not affect selection.

## Canonical and formal results

- `bayn-playground evaluate` built all six daily projections from the evaluator's actual OHLCV on every call,
  including all CPCV folds. It used no native features or fit checkpoint. This next-open projection cannot express
  native five-minute clocks. All 23 canonical pre-perturbation prefix checks passed. The selected 5/10 bp Sharpes
  were -0.239/-0.649. A 25% allocation reduced Sharpe by 0.166. The canonical result is not eligible for a sealed
  evaluation.
- `run-recursive-discovery.ts` admitted all six preregistered manifests, evaluated the complete 20-split family,
  and returned `REJECT_CAPACITY` for every candidate. For the selected candidate, the capacity ceiling was zero
  at a $100,000 target. The dev run supplied no prospective evidence and none of the receipts grants capital
  authority.
- `run-meta-allocator-shadow.ts` replayed the same daily net B0 and Macro V3 paths with and without the selected
  candidate. Both runs used $100,000 starting wealth and zero added costs or cash carry. Sleeve owner labels are
  accounting identities for the aggregate paths, not a claim that the incumbents' ETF holdings do not overlap.
  The candidate received at most 2.5% of opening wealth. Terminal wealth was 119,782,445,729 USD micros without
  the candidate and 118,609,468,210 with it. The exact wealth difference was **-1,172,977,519 USD micros** and
  the marginal cumulative log-growth was **-0.00984083**.

## Colab limitation

The bridge attempted L4 first and T4 only after a verified allocation rejection. Earlier live kernels
answered readiness requests but rejected multi-megabyte uploads with `The service is currently unavailable.`
After [#16665](https://github.com/proompteng/lab/pull/16665), the study uses 184,320-byte chunks, pauses five
seconds every six chunks, and retains the bridge's 429 backoff. The revised upload, seeded fit, and stationary
bootstrap are ready to run, but Colab rejected the subsequent L4 and T4 allocations with `FAILED_PRECONDITION`
and returned HTTP 429 on some retries. Both T4 shapes were rejected. The empty owned-runtime list was verified.
No GPU timings, parity result, or checkpoint is claimed. The remaining unblocker is an available Colab L4 or
T4 allocation on the existing gateway identity.

## Receipts and reproduction

The [Git receipt](../receipts/alpha32-46eq-intraday-liquidity.json) covers the reviewed Galactic run. Signed
S3 readbacks matched the SHA-256 in each object name. Anonymous HEAD returned HTTP 403 for all three.
The weights, return paths, detailed shadow receipts, and
checkpoint stay in private S3.

| Artifact                                       | Verified private object                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical receipt                              | `s3://agents-artifacts/bayn-research-results/ALPHA-32/c45f8e775986f43b4661a547346f52b71985c32ee6a22fc45ca44925b380d15b.json`                      |
| Formal discovery, shadow and native aggregates | `s3://agents-artifacts/bayn-research-experiments/alpha32/cpu-diagnostic/865f03db1ea1e00674771e8aeea87e506430a7f6b7717c59baf27b821e0bc085.json.gz` |
| CPU diagnostic checkpoint                      | `s3://agents-artifacts/bayn-research-experiments/alpha32/cpu-diagnostic/6804ab3b059a9a20cd7c5e9ba5d0f79d7dcfa111795b48e9bd9a024051ebc8ca.npz`     |

The [ontology delta](alpha32-ontology-delta.json) is a proposal, not a live catalog write. Auto Ontology reported a
ready catalog; its research aggregate query timed out. The AgentRun memory gateway did not advertise the research
audit writer.

Run from the repository root on Galactic with the Bayn dependencies, a local PyTorch environment and the
existing archive and Colab identities. Replace `--no-sync` with your configured environment setup if needed.

```sh
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
bun run --cwd services/bayn research/scripts/alpha32-artifacts.ts stage "$work"
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha24 "$work/benchmarks.json.gz")
research() { uv run --directory services/bayn/research --no-sync python -m "$@"; }
research bayn_research.experiments.alpha32_evaluate register "$work"
research bayn_research.data.alpha32_sip "$work" > "$work/staging.json"
research bayn_research.experiments.alpha32_colab "$work"
OMP_NUM_THREADS=4 OPENBLAS_NUM_THREADS=1 research bayn_research.experiments.alpha32_evaluate evaluate "$work"
bun run --cwd services/bayn research/scripts/alpha32-artifacts.ts publish "$work"
```

For the separately labeled Galactic CPU diagnostic, use `research bayn_research.experiments.alpha32_evaluate cpu-diagnostic "$work"`
instead of the Colab and GPU-scoring commands. Publish only from `"$work/galactic-cpu-diagnostic"`. The CPU
diagnostic cannot satisfy live GPU verification.
