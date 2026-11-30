# ALPHA-62: Five-minute SIP microstructure swing sleeve

**6/14 canonical development gates passed. NO_PROMOTION.** Arm A's phase-pooled Sharpe was +0.6937 at 5 bp and
+0.6558 at 10 bp. It changed shadow log-growth by +5.8726 bp/year alone and -3.4425 bp/year above the incumbent
ALPHA-50 plus ALPHA-58 stack. Authority stayed **OBSERVE**. Sealed looks: **0**.

## Preregistered design

The [protocol](preregistration.json) fixes Arm A as the primary. The study reports the three
eight-seed ensembles without switching the primary after replay.

- **A, hierarchical:** three parallel 15/30/60-minute convolutions, three four-head slot-attention blocks and an
  attention pool feed three causal day convolutions and two stock-attention blocks.
- **B, decomposed:** a width-192 residual network uses overnight versus intraday flow, a signed-volume VPIN proxy,
  Amihud impact, jump variation, and a trailing Macro V3 volatility gate.
- **C, orthogonalized:** the hierarchical architecture penalizes exposure to close-known five-session reversal and
  21-session momentum, and penalizes realized correlation with Macro V3 within admitted training episodes.

The admitted ALPHA-32 tape contains 5,323,191 prints across 2,012 sessions from 2016-01-04 through 2023-12-29.
The model keeps 78 slots per session, masks unquoted slots and the unused slots on 15 early closes, and uses the
46 registered common-stock columns. ALAB, GEV, and SNDK have no observed prices in this development archive. The
loader excludes 27,918 pre-admission SNOW records and 5,049 pre-merger VRT records. No ETF is eligible for the stock
book. SPY provides a reference beta; SHY provides residual carry in the allocator. There are no crypto observations.

ALPHA-32's compact tape stores only the last seven VWAP-pressure observations per session. The companion computes
signed-log VWAP versus close at every observed slot, checks duplicate-free RTH coverage, and matches those seven
registered slot bytes. Intraday drift, signed volume, and jump features use decoded price and dollar-volume bins.
Order-flow and auction quantities are bar-based proxies, not observed auction orders or classified trade imbalance.
The encoding does not invent prices for missing slots. Opening fills and daily marks use the unquantized SIP prices.

All 24 deep trajectories update on expanding burn-in windows, then freeze before the shared 2018-03-19 review
calendar. In-sample training differentiates through signed next-open NAV, 5 bp per traded leg and 50 bp/year
calendar-day short borrow. Review refits calibrate each frozen neural score on expanding, fold-admitted prefixes.
A 20-session outcome must lie wholly within the training mask and mature before the 20-session information gap.

Each phase enters at the next quoted open every ten sessions. At each target close the book averages the latest
four tranches, then reprojects on dollar, trailing SPY beta, and trailing Macro V3 beta. A name may account for at
most 12% of gross or diagonal variance at target formation. These are target constraints, not guarantees about
drifted positions between fills. The replay defers the whole order when a held or targeted name is unquoted.

## Live Colab validation

Colab supplied `NVIDIA RTX PRO 6000 Blackwell Server Edition` with `torch.bfloat16`, PyTorch `2.14.1+cu130`, and
CUDA `13.0`. The worker recorded **1503.6 CUDA-event training seconds (25.06 minutes)** across all 24 models.
Training wall time was 1507.2s; peak PyTorch allocation was 1.32 GiB. Arm A/B/C parameter counts were 1,866,434,
2,006,977, and 1,866,434.

The NVIDIA sampler recorded 1507 one-second readings during training. Median GPU busy was 54.0% (10th percentile
34.0%); 0 readings were at least 90% busy. The run did not meet the saturation target. The readings measure
device-wide activity, not Tensor Core occupancy. Per-arm tensor-operation profiler evidence: 3/3 profiled arms.

The exact 18,290,089-byte upload passed SHA-256 verification across 100 180 KiB chunks. The LZMA result was
50,709 bytes and downloaded in 10.40s. The transport recorded successful `delete_session` and `delete_runtime`
calls and an empty subsequent owned-runtime listing.

The original client raised a missing summary-field error after writing the archive and deleting the runtime. The
worker now emits that field, and the focused test exercises the shared reader. The original artifact bytes and
measured run remain unchanged.

## Development results

The canonical evaluator ran all 14 gates. Failed: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`,
`pbo`, `phase_average`, `sharpe_10bp`, `sharpe_5bp`. Phase zero is the fixed registered phase; the pooled result
averages independently replayed daily net returns across all ten phases. Fees are bp per traded leg. The
zero-fee path still pays short borrow.

| Path                    | 0 bp Sharpe |    2 bp |    5 bp |   10 bp |   15 bp |
| ----------------------- | ----------: | ------: | ------: | ------: | ------: |
| A, canonical phase zero |     +0.7126 | +0.6977 | +0.6753 | +0.6379 | +0.6004 |
| A, phase pooled         |     +0.7315 | +0.7164 | +0.6937 | +0.6558 | +0.6179 |
| B, phase pooled         |     +0.0572 | +0.0245 | -0.0246 | -0.1066 | -0.1887 |
| C, phase pooled         |     +0.7194 | +0.6995 | +0.6696 | +0.6198 | +0.5699 |

At 5 bp, Arm A's phase-pooled turnover was 4.064x/year (full traded notional). Correlations on the same
net-return path were -0.0054 with B0 and +0.1187 with Macro V3. The table retains C's peer results even though A
is the preregistered primary.

| Arm | 5 bp turnover (x/year) | 5 bp rho ALPHA-50 | 5 bp rho ALPHA-58 |
| --- | ---------------------: | ----------------: | ----------------: |
| A   |                  4.064 |           +0.1599 |           +0.1314 |
| B   |                  4.787 |           -0.0850 |           -0.0852 |
| C   |                  4.473 |           +0.1579 |           +0.1285 |

| CPCV view    | Fee (bp) |    PBO |      DSR | Positive test splits |
| ------------ | -------: | -----: | -------: | -------------------: |
| Canonical    |        5 | 0.4500 | 0.860931 |                17/20 |
| Canonical    |       10 | 0.4500 | 0.833086 |                17/20 |
| Phase pooled |        5 | 0.3000 | 0.798137 |                17/20 |
| Phase pooled |       10 | 0.2500 | 0.757276 |                17/20 |

The worker scored all 20 purged and embargoed splits, all three arms, and all ten phases. Each arm-phase
recorded a trade in the full review and on both sides of every fold. Canonical price prefixes were 23/23 bitwise
equal. The independently bound probes kept prefixes equal and changed at least one arm-phase in 23/23 canonical
shocks and 23/23 joint SIP/SPY/Macro V3 shocks. The maximum canonical/CUDA primary replay errors were 5.8e-13 in
returns, 1.91e-11 in turnover, and 4.55e-13 in borrow. Turnover missed the supplemental 1e-12 strict parity
tolerance. The unchanged canonical evaluation uses the reference replay. A Triton interpreter probe reproduced
the integer-span borrow rounding and eliminated it with float64 elapsed days. The PR applies that precision to
future CUDA runs; the change was not rerun on Colab.

| Canonical stress        | 5 bp Sharpe | 10 bp Sharpe | Gate |
| ----------------------- | ----------: | -----------: | ---- |
| `ex_top_1` (MSTR)       |     +0.5618 |      +0.5240 | fail |
| `inverse_vol_20`        |     +0.5238 |      +0.4778 | fail |
| `one_day_execution_lag` |     +0.7045 |      +0.6665 | fail |
| `phase_average`         |     +0.6937 |      +0.6558 | fail |

| Issuer-group exclusion  | 5 bp Sharpe | 10 bp Sharpe |
| ----------------------- | ----------: | -----------: |
| consumer transport      |     +0.3472 |      +0.3099 |
| digital media           |     +0.6434 |      +0.6057 |
| financial services      |     +0.5474 |      +0.5082 |
| power industrials       |     +0.7394 |      +0.7030 |
| semiconductors hardware |     +0.4659 |      +0.4227 |
| software networking     |     +0.5818 |      +0.5416 |

The full-review 20,000-draw stationary block bootstrap (mean block 20) returned 5/10 bp White Reality Check
p-values 0.58502, 0.62392 and Hansen SPA p-values 0.59807, 0.63152 across pooled arms. The private evidence
includes all native phase and test-split bootstrap results.

## Formal discovery and allocator

The unchanged recursive discovery CLI scored the registered three-member cohort in retrospective-only mode. The
dev tape cannot supply a prospective e-BH e-value or confer capital authority. Arm A: `REJECT_CAPACITY`. Arm B:
`REJECT_CAPACITY`. Arm C: `REJECT_CAPACITY`.

The unchanged shadow allocator used the same B0, Macro V3, and SHY paths in each run. The SHA-256 verified
ALPHA-50 and ALPHA-58 paths match all 1,457 review sessions. The comparison holds the existing 5% aggregate
experiment cap fixed. The increment is relative to the two-peer stack, not the B0 + Macro V3 control.

| Shadow replay   | Terminal USD micros | Lift vs control (bp/year) |
| --------------- | ------------------: | ------------------------: |
| control         |     125,952,800,434 |                 +0.000000 |
| ALPHA-50        |     126,625,864,271 |                 +9.217892 |
| ALPHA-58        |     126,897,202,348 |                +12.920130 |
| incumbent stack |     127,574,916,505 |                +22.132649 |
| ALPHA-62 alone  |     126,381,186,607 |                 +5.872609 |
| All three       |     127,321,249,622 |                +18.690167 |

ALPHA-62's increment over both peer sleeves was **-3.442481 bp/year**.

## Receipts

The fit and worker source bind Git commit `3fc6189d37cc6f3bacb55bd2932a69baf4a67c6e`. A Git bundle in the
private index preserves that exact object. The review branch's [rebased
source](https://github.com/proompteng/lab/commit/e46902dad4cbf028006185a75abbcf8a7b156b5a) carries matching
model, worker, and preregistration bytes.

The private artifact index is
`s3://agents-artifacts/bayn-research-results/ALPHA-62/4bdc1a2ba5e7ce142e35f8817a362b07fc1b5aff8c1bdc7b946d19b51d7d4c36.artifact-index.json`.
The publisher read back each object and verified its SHA-256, including the canonical receipt, compressed
result, formal inputs/outputs, and training progress. The compact archive retains the calibration parameters and
full EMA checkpoint digests, not the full 24 sets of deep model weights.

The [ontology delta](ontology-delta.json) is a schema-validated review proposal. Auto Ontology reported
a ready Bayn catalog but timed out on the read-only experiment question. The AgentRun gateway did not advertise
the research-database writer. The Git experiment ledger contains the result; no live catalog, account, or
capital authority changed.

## Reproduce

Run on Galactic with the existing dev archive and Colab identities. The current runner uses the registered CUDA
Graph repeat and requires a real Colab GPU for every optimizer update. The manifest, input hashes, and Git bundle
identify the original run independently of the PR rebase.

```sh
umask 077
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
bun run --cwd services/bayn research/scripts/alpha32-artifacts.ts stage "$work"
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha24 "$work/benchmarks.json.gz")
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha43 "$work/references.json.gz")
bayn62() { uv run --directory services/bayn/research --locked --extra dev python -m "bayn_research.$1" "${@:2}"; }
bayn62 data.alpha32_sip "$work"
bayn62 studies.alpha62.alpha62_colab prepare "$work"
bayn62 studies.alpha62.alpha62_formal register "$work"
bayn62 studies.alpha62.alpha62_colab run "$work"
bayn62 studies.alpha62.alpha62_formal evaluate "$work"
bayn62 studies.alpha62.alpha62_formal publish "$work"
```
