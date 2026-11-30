# ALPHA-34: Betting against beta, semibeta, and residual skew

**Decision: NO_PROMOTION.** The preregistered quarterly sector-and-beta-neutral composite had Sharpe **0.142 at 5 bp**
and **0.086 at 10 bp**. It cleared the incumbent correlation limits but did not clear the standalone Sharpe, PBO,
DSR, or portfolio stress gates. Recursive Discovery rejected it on capacity, among other gates. The paired shadow
allocator lost **1.62 annualized bp of log growth** versus the allocator with B0 and Macro V3 alone. No sealed looks,
orders, promotion, or capital authority.

## Inputs and execution

The [preregistration](alpha34-protocol.md) was committed before scoring at
`50e87833cdc9f5eebed826b0f0b4b354a775d27f`. The registered SIP development pack covers **138 stocks, 11 sectors,
and 2,012 sessions**, 2016-01-04 through 2023-12-29. All 138 stocks received nonzero targets on at least one primary
rebalance. LIN has 713 unquoted sessions in the archive and RTX has four. We did not backfill either. Colab received
only the equity open/close panel, SPY as a reference, SHY as a cash position, and aligned incumbent return series.
There were no crypto signals, positions, or uploads. [TradingScope.lean](../../../formal/Bayn/TradingScope.lean)
permits the equity market class; this replay does not evaluate short availability or grant authority.

Colab returned a definite `FAILED_PRECONDITION` on L4 allocation. The permitted fallback ran on a **Tesla T4** with
PyTorch 2.14.1+cu130. No A100 was requested. The runner used `run_workload_on_bridge` and
`chunk_bytes=MAX_CHUNK_BYTES` (3,133,440 bytes). Google rejected the first 1,745,601-byte archive write with an
unavailable response. Three digest-addressed shards succeeded in the same session: four upload calls including
the rejected call, plus the launcher. The launcher verified the reassembled SHA-256 before admitting dates or
loading Torch. The bridge deleted its session and runtime in its finalizer; the receipt and a separate scoped
`list_runtimes` both returned `[]`.

## GPU and causality checks

| Check                                                               | Observed |
| ------------------------------------------------------------------- | -------: |
| Warmed rolling kernels and sizing, two-thread Colab CPU             | 8.3600 s |
| Same kernels and sizing, synchronized T4                            | 0.3095 s |
| CPU / CUDA elapsed time                                             |   27.01× |
| Maximum CPU/CUDA feature difference                                 | 1.60e-14 |
| Maximum CPU/CUDA target difference                                  | 6.73e-16 |
| Maximum CPU/CUDA daily return difference, all trials and costs      | 4.44e-16 |
| Maximum CPU/CUDA fold Sharpe difference, all 20 splits at both fees | 4.93e-14 |
| Maximum absolute ex-ante beta, all daily targets                    | 2.50e-16 |
| Maximum absolute sector net, sector-neutral targets                 | 1.10e-15 |
| Maximum per-name diagonal variance share, including SHY             |  9.9921% |
| Maximum target gross, to float64 rounding                           |      1.0 |

Timing is one warmed, synchronized wall-clock comparison on the same panel. It excludes data transfer, cold
initialization, CPU execution accounting, and fold scoring. CUDA computed the rolling signals, sizing and fold
statistics. The shared next-open replay simulated executions and charged fees on that host CPU, so the same RTX
and cash rules apply on Colab and Galactic. Galactic independently checked all 28 GPU primary rebalance targets,
three feature snapshots, all 2,012 primary 5 bp returns, each trial's full cost surface, and CPCV against the
canonical rebuild.

SHY is the financing numeraire for estimated SPY beta, not an assertion of zero raw beta. The realized raw SPY
beta was **−0.0080** at 5 bp. The target constraints do not bound drift between rebalances. The primary had
1.148× annual one-way turnover, 2.295× full traded notional, and 15.46 bp of annual modeled short borrow drag.
The quote-deferred RTX probe held the old book from 2020-03-31 through the four unquoted sessions and resumed on
2020-04-06. No leg partially filled. Changing the reopening day's close changed P&L but left order units through
that open bitwise equal. All 23 fresh canonical future-bar prefix probes passed.

## Development results

Every trial is listed below. Fees are per side on traded notional and include 50 bp/year short borrow at every
tier. The 21-session semibeta sector arm led the grid, but it was not substituted for the fixed primary.

| Signal        | Period  | Neutrality        | Sharpe 0 bp |      2 bp |      5 bp |     10 bp |     15 bp | Annual one-way turnover, 5 bp |
| ------------- | ------- | ----------------- | ----------: | --------: | --------: | --------: | --------: | ----------------------------: |
| BAB           | R21     | Beta              |       0.054 |     0.047 |     0.036 |     0.017 |    −0.001 |                        0.994× |
| BAB           | R21     | Sector + beta     |      −0.925 |    −0.990 |    −1.087 |    −1.244 |    −1.394 |                        2.582× |
| BAB           | R63     | Beta              |       0.081 |     0.076 |     0.068 |     0.056 |     0.044 |                        0.675× |
| BAB           | R63     | Sector + beta     |      −0.697 |    −0.731 |    −0.780 |    −0.862 |    −0.941 |                        1.360× |
| Semibeta      | R21     | Beta              |       0.115 |     0.098 |     0.073 |     0.031 |    −0.010 |                        1.756× |
| Semibeta      | R21     | Sector + beta     |       0.399 |     0.367 |     0.317 |     0.234 |     0.152 |                        1.928× |
| Semibeta      | R63     | Beta              |      −0.013 |    −0.023 |    −0.039 |    −0.064 |    −0.090 |                        1.052× |
| Semibeta      | R63     | Sector + beta     |       0.188 |     0.168 |     0.139 |     0.090 |     0.041 |                        1.099× |
| Composite     | R21     | Beta              |       0.194 |     0.177 |     0.152 |     0.110 |     0.068 |                        1.497× |
| Composite     | R21     | Sector + beta     |       0.214 |     0.179 |     0.125 |     0.035 |    −0.054 |                        1.938× |
| Composite     | R63     | Beta              |       0.182 |     0.171 |     0.155 |     0.129 |     0.102 |                        0.947× |
| **Composite** | **R63** | **Sector + beta** |   **0.197** | **0.175** | **0.142** | **0.086** | **0.031** |                    **1.148×** |

The primary's 5 bp correlations were **+0.0576** to B0 and **−0.0921** to Macro V3. Among the twenty CPCV splits,
14 were positive at 5 bp and 11 at 10 bp. PBO was **0.80** at both fees; DSR was **0.0562 / 0.0301**. A fixed
25% candidate blend improved the canonical incumbent Sharpe by 0.0152 but reduced CAGR by 46.0 bp. That blend
is not the shadow allocator.

| Canonical stress                            | Sharpe 5 bp | Sharpe 10 bp |
| ------------------------------------------- | ----------: | -----------: |
| Remove top contributor (SHY, not a stock)   |       0.789 |        0.758 |
| Inverse volatility, 20 sessions             |      −0.815 |       −0.830 |
| One more session of execution lag           |       0.103 |        0.048 |
| Average portfolio over all 63 phase offsets |       0.046 |       −0.010 |

All eleven leave-one-sector-out primary replays finished. The 5 bp range was **0.002 to 0.331** and the 10 bp range
was **−0.053 to 0.277**. Health care (XLV) was the weakest omission and financials (XLF) the strongest. The fixed
retrospective stock roster and vendor prices do not resolve survivorship, point-in-time sector changes, or
corporate-action and borrow economics. Passing quote admission does not establish an investable total-return history.

## Formal results

Recursive Discovery ran the unchanged numerical gates in the shared, manifest-bound retrospective-only mode. It verified the committed
cohort digest without enrolling ALPHA-34 or consuming prospective alpha. All twelve arms entered the cost and
overfitting calculations. At the registered hypothetical $250,000 AUM, the minimum stock median dollar ADV was
$116.38 million and the modeled capacity ceiling was zero. Formal PBO was 0 and median out-of-sample Sharpe was
−0.148; the cost model charges per-period impact and slippage, not canonical realized rebalance fees. DSR/HAC was
0; incremental log growth was negative. The verdict was `REJECT_CAPACITY` with no selector e-value.

The formal shadow allocator compared the same 2,012 dated, net 5 bp incumbent paths and SHY carry with and without
the primary. Each path started from $100,000. The first candidate allocation was 2017-01-11. The sleeve received
a nonzero allocation for 1,754 sessions at a maximum of 2.5%. Both paths had zero barrier breaches.

| Formal shadow portfolio  | Terminal wealth (USD micros) |
| ------------------------ | ---------------------------: |
| B0 + Macro V3            |              128,688,006,532 |
| B0 + Macro V3 + ALPHA-34 |              128,521,478,586 |

The exact terminal wealth ratio gives `ln(128521478586 / 128688006532) = −0.00129488202344`, or **−1.62182 bp**
annualized over 252 sessions/year. Virtual sleeve identifiers keep this a comparison of return streams, not a
claim of disjoint security ownership. No live grant or trading plan was produced.

## Reproduction and retained evidence

From the repository root, use a Torch-enabled research environment and the authorized archive and Colab identities.
`PACK` is the directory reported by `bayn-playground dev-pack`; `WORK` is a new private scratch directory.

```bash
export PYTHONPATH="$PWD/services/bayn/research/src${PYTHONPATH:+:$PYTHONPATH}"
python -m bayn_research.experiments.run_alpha34 prepare "$PACK" "$WORK/equity.npz"
python -m bayn_research.experiments.run_alpha34 colab "$WORK/equity.npz" "$WORK/colab"
mapfile -t symbols < <(python -c 'from bayn_research.data.alpha34_equities import SYMBOLS; print(*SYMBOLS, sep="\n")')
bayn-playground evaluate --pack "$PACK" \
  --strategy "$PWD/services/bayn/research/src/bayn_research/experiments/alpha34_bab_semibeta.py" \
  --selected bab_semibeta_skew-R63-sector_and_beta --symbols "${symbols[@]}" \
  --phase-period 63 --cpcv-test-groups 3 --defer-unquoted --experiment-id ALPHA-34 \
  --hypothesis 'Low-beta, downside-vs-upside semibeta and anti-lottery equity ranks add net log growth to B0 + Macro V3.' \
  --output "$WORK/canonical.json"
python -m bayn_research.experiments.alpha34_formal "$PACK" "$WORK/equity.npz" \
  "$WORK/canonical.json" "$WORK/colab" "$WORK/formal" \
  --commit 50e87833cdc9f5eebed826b0f0b4b354a775d27f
```

The original canonical run also used `--weights` with the independently rebuilt CPU primary targets and mask. The
formal adapter independently checks all twelve trial hashes and compares the device checkpoint to its CPU replay.
The [receipt](../receipts/alpha34-gpu-bab-semibeta.json) and [Auto Ontology proposal](alpha34-ontology-delta.json)
record the aggregate result. The catalog was consulted; the delta is for review, not a live catalog write. The
memory gateway did not expose `record_research_experiment`; no database write was attempted.

Private S3 objects were read back and checked against their SHA-256 keys:

- [Canonical evaluator receipt](s3://agents-artifacts/bayn-research-results/ALPHA-34/333979cb5dd1816004d343d072dc44bac708c7b3a3029062e18e7e54a0613864.json)
- [GPU sweep receipt](s3://agents-artifacts/bayn-research-experiments/alpha34/20cae9171ce609f1036b3fd7d391467470408a3ad2a8fd4a923e3ec25425b500.json)
- [GPU checkpoints](s3://agents-artifacts/bayn-research-experiments/alpha34/0bf0ce2016f60df22a0080ab90d17d7ef23e1da862840cb2b3ed9beac94a6b96.npz)
- [Recursive Discovery report](s3://agents-artifacts/bayn-research-experiments/alpha34/359053426b424950176e75510c3c1e35fb989747de0e18768fd07f988a65b71c.json.gz)
- [Full private evidence index, including paired shadow reports and inputs](s3://agents-artifacts/bayn-research-experiments/alpha34/276c0b180996b16aafc089fde57505e44111fd0c23b5e4664841a9358ecf9b29.json)
