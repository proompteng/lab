# ALPHA-43: Concentrated four-pillar equity ensemble

**NO_PROMOTION.** The preregistered `K20-R63-T3-precision` earned **-0.190 at 5 bp** and **-0.233 at 10 bp**. Independent phase-average Sharpes were -0.200 and -0.243. MetaAllocator shadow lift was **-8.68 bp/year** in annualized log growth. No post-score trial replacement, sealed look, or authority change occurred.

[Preregistration](alpha43-preregistration.md) · [Bound receipt](../receipts/alpha43-development.json) · [Ontology delta](alpha43-development-ontology-delta.json) · [Allocation history](alpha43-allocation.md)

## Live Colab evidence

Google Colab assigned **Tesla T4** (`SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`) on a 60-minute lease. Both encoders used the preregistered CUDA `float32` route. The detached worker used 180 KiB chunks and 60-second polling. It encoded 5,955 filings in 1310.7s, prepared the CUDA result in 1493.7s including encoding, and ran canonical replay in 58.4s. No CPU, FP16 or TF32 fallback ran.

After SHA-256-checked downloads, the explicit `delete_session` call returned `colab_tool_error`. The launcher successfully deleted the parent runtime, terminating its session, and a fresh scoped `list_runtimes` returned `[]`. The transport receipt distinguishes this reconciled cleanup from an explicit session acknowledgement. The launcher now retains verified results in this case and fails closed if runtime teardown cannot be confirmed.

The verified pack covered 138 SP100 equities, no crypto, and 2,012 sessions through 2023-12-29. After 526 pre-evaluation sessions, the 1,486-session evaluation ran 2018-02-05–2023-12-29. Replay preserved the RTX merger gap and allowed full-rebalance deferral on missing opening marks. The encoders read the registered filing sections. The future issuer filing shock left 31 prior embeddings byte-identical; all 12 target paths and 23 canonical prefix checks passed.

## All 12 arms and 924 independent phases

Net returns include per-side fees and 50 bp/year calendar-day short borrow. Phase-average Sharpe is computed on the mean daily net return, not the mean of each phase's Sharpe.

| Arm                     | 5 bp Sharpe | 10 bp Sharpe | Phase avg. 5 bp | Phase avg. 10 bp | 5 bp vol. | One-way TO/yr |
| ----------------------- | ----------: | -----------: | --------------: | ---------------: | --------: | ------------: |
| `K15-R42-T3-precision`  |      -0.184 |       -0.234 |          -0.144 |           -0.195 |     5.97% |         3.01× |
| `K15-R63-T3-precision`  |      -0.143 |       -0.184 |          -0.114 |           -0.156 |     5.88% |         2.39× |
| `K15-R42-T3-ridge`      |      -0.109 |       -0.151 |          -0.001 |           -0.045 |     6.15% |         2.60× |
| `K15-R126-T6-ridge`     |      +0.236 |       +0.209 |          +0.086 |           +0.060 |     5.73% |         1.53× |
| `K20-R63-T3-precision`  |      -0.190 |       -0.233 |          -0.200 |           -0.243 |     5.24% |         2.25× |
| `K20-R126-T6-precision` |      -0.184 |       -0.216 |          -0.184 |           -0.216 |     4.74% |         1.51× |
| `K20-R42-T3-ridge`      |      -0.022 |       -0.064 |          +0.009 |           -0.033 |     5.87% |         2.44× |
| `K20-R63-T3-ridge`      |      -0.026 |       -0.060 |          -0.011 |           -0.046 |     5.62% |         1.90× |
| `K25-R42-T3-precision`  |      -0.254 |       -0.303 |          -0.185 |           -0.234 |     4.92% |         2.42× |
| `K25-R126-T6-precision` |      -0.283 |       -0.312 |          -0.243 |           -0.273 |     4.38% |         1.28× |
| `K25-R63-T3-ridge`      |      -0.128 |       -0.158 |          -0.125 |           -0.156 |     5.28% |         1.61× |
| `K25-R126-T6-ridge`     |      -0.218 |       -0.244 |          -0.186 |           -0.211 |     4.82% |         1.24× |

All 924 offset books traded. Across review targets, gross peaked at 1.0000000000, the largest name was 4.5000%, and absolute dollar and SPY beta residuals peaked at 1.80e-16 and 1.39e-16, respectively.

The primary realized 5.24% annualized volatility, below the 7–11% target, and 2.25× one-way turnover per year, within the 2–5× target. No arm reached 7% (4.38% to 6.15%). None of the 63 primary offsets had positive Sharpe at 5 bp (min -0.319, median -0.205, max -0.034). The best offset-zero 5 bp arm, `K15-R126-T6-ridge`, reached +0.236; it is not a replacement for the preregistered primary.

## Canonical replay, folds and stress gates

The unchanged Bayn canonical evaluator independently replayed the CUDA targets with `defer_unquoted=True`. Primary net returns matched CUDA within numerical tolerance. Independent readback matched each fold's train winner and its relative OOS rank at both costs. Its `local-cpu` label applies to the independent opening replay, not the CUDA worker or bootstrap.

|  Cost | Sharpe |   CAGR | Max drawdown | Annual traded notional |
| ----: | -----: | -----: | -----------: | ---------------------: |
|  0 bp | -0.147 | -0.90% |       19.88% |                 4.507× |
|  2 bp | -0.164 | -0.99% |       20.03% |                 4.507× |
|  5 bp | -0.190 | -1.13% |       20.25% |                 4.507× |
| 10 bp | -0.233 | -1.35% |       20.61% |                 4.508× |
| 15 bp | -0.276 | -1.57% |       20.97% |                 4.509× |

At 5 bp, `rho_B0 = -0.0052` and `rho_MacroV3 = +0.0085`. Across the 20 complete splits and 12 arms, the minimum train and test trade sessions were 32 and 35.

| Diagnostic                      |   5 bp |  10 bp |
| ------------------------------- | -----: | -----: |
| CPCV PBO                        |  0.300 |  0.300 |
| DSR                             | 0.1533 | 0.1277 |
| Positive OOS fraction           |    35% |    30% |
| Sharpe excluding OXY            | -0.216 | -0.260 |
| Inverse-vol(20) stress          | -0.279 | -0.340 |
| One-day lag                     | -0.238 | -0.281 |
| Canonical shifted-review stress | -0.205 | -0.248 |

Failed canonical gates: dsr, ex_top_1, inverse_vol_20, marginal_sharpe_lift, one_day_execution_lag, pbo, phase_average, positive_folds, sharpe_10bp, sharpe_5bp. All 21 canonical shifted-review paths executed, but they failed the economic stress gate. Shifted-review timing is not the independently initialized CUDA tranche phase average.

The CUDA stationary bootstrap used 20,000 joint resamples (expected 21-session blocks) on the differences in daily log returns between a 25% ALPHA-43 allocation and the 50/50 incumbent pair.

|  Cost | White Reality Check p | Hansen SPA p |
| ----: | --------------------: | -----------: |
|  0 bp |                0.8923 |       1.0000 |
|  2 bp |                0.8955 |       1.0000 |
|  5 bp |                0.9017 |       1.0000 |
| 10 bp |                0.9113 |       1.0000 |
| 15 bp |                0.9204 |       1.0000 |

## Formal comparisons

- Recursive discovery: `REJECT_CAPACITY`. Retrospective PBO 0.100 and DSR 0.0000 use its cost model and fixed full-sample return paths; they are not the canonical fresh-fold figures. Negative costed expected return implied a zero capacity ceiling under that tool. No prospective e-value or capital authority was created.
- MetaAllocator shadow: first trade 2018-02-06; nonzero candidate allocation for 1,485 sessions, capped at 2.50%. Snapshots before admission were identical. The exact terminal wealth ratio is `120071860086/120687730399`, for marginal log growth `-0.005116071638801718911244758067955994560906`.

The concentrated, netted book realized more volatility than the earlier single-pillar books, but did not reach the target or deliver net alpha. The primary was negative even at zero transaction fees (still including short borrow), and diversification did not produce positive allocator lift. The study does not isolate the contribution of any single pillar or netting rule.

## Receipt bindings

Scored commit `3c3e5e53de9ced94094cf2da8d465f764107bdcf`; pack SHA-256 `6c20b0332be85973beaba1957f2adcfdf4984d2af503aa1e2ca8ef5f894d97e1`; worker SHA-256 `b58719b4bd9d898a9894c1717e58cdd314c02485db1e81a80d15210ce85ae317`. Private artifacts passed authenticated byte-length and SHA-256 readback; unsigned GETs returned HTTP 403. The Auto Ontology delta is a reviewable proposal, not a live catalog write. The memory gateway did not advertise `record_research_experiment`; no live audit row was written.

- [canonical.json](s3://agents-artifacts/bayn-research-results/ALPHA-43/d15f515049c2ebc3636d08a51ab2858f3a9e07b3ca8ac4aed71342df579d191c.json)
- [checkpoint.npz](s3://agents-artifacts/bayn-research-experiments/alpha43/a8b87014272de459ec4bc934ea856b0f87665054b487d433d20228e1f0c5ac1a.npz)
- [comparison.json](s3://agents-artifacts/bayn-research-experiments/alpha43/5fe85b28cec44ac2563b59cb1ae604ef46a72cc6cc15294676ca5fb315cbff33.json.gz)
- [encoding.json](s3://agents-artifacts/bayn-research-experiments/alpha43/569f55195d3c9403b8d1954c54e4d1fcbf7849e8ec9c9c35a230184347dc8630.json.gz)
- [gpu.json](s3://agents-artifacts/bayn-research-experiments/alpha43/22bc470252ae3b8f8e787ad51fa7e07de303cea5f2ae17444fdb0a3696b75e79.json.gz)
- [inputs.json](s3://agents-artifacts/bayn-research-experiments/alpha43/0db65c75e2ca71686ed1c50881dc964b652784829bff7b73da52bf2b54404c11.json.gz)
- [launch.json](s3://agents-artifacts/bayn-research-experiments/alpha43/f9afe8dd4cb443d714a5f1cc6dad477383182cf88ffe74f4e444e24d1970c4a7.json.gz)
- [recursive.json](s3://agents-artifacts/bayn-research-experiments/alpha43/e1715a5d590d5186523c9f60e76ce720b9548382df545bd7b78c074b000967cf.json.gz)
- [shadow-control.json](s3://agents-artifacts/bayn-research-experiments/alpha43/6f7c9017172652ce959ecdb9637e79f33aedfcb479631826a3458a6f7dbd699b.json.gz)
- [shadow-with-alpha43.json](s3://agents-artifacts/bayn-research-experiments/alpha43/9200d3fdc952977683e25ca3ddc224b10def538f191a459ee1e6136aa640cbf1.json.gz)
- [transport.json](s3://agents-artifacts/bayn-research-experiments/alpha43/62192c143fb35111e15bebc6811d7f7f80e460dc9692c47c1367b2f816701463.json.gz)
