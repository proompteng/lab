# ALPHA-63: Distributional quantile-CVaR control

**Verdict: NO_PROMOTION. Authority: OBSERVE. Sealed holdout looks: 0.**

The fixed dynamic-decay arm passed **4/14** canonical development gates. Its standalone MetaAllocator lift was **-1.807432278 bp/year**. Its incremental lift against B0 + Macro V3 + ALPHA-50 + ALPHA-58 was **-8.567881639 bp/year**. The development replay does not establish performance on sealed data.

[Preregistration](preregistration.json) · [Receipt](receipt.json) · [Ontology proposal](ontology-delta.json) · [Evidence index](evidence-index.json)

## Model and data

Review: 2018-03-19 through 2023-12-29. The source panel has 138 SP100 stocks and 23 non-crypto conditioning ETFs. Original-vintage SEC XBRL inputs enter only after the point-in-time filing lag. All three arms fit nine monotone quantiles, net-of-cost log growth, and a 5% portfolio tail penalty. Arm A fixes equal K4 weights, arm B learns causal bounded decay, and arm C penalizes correlation to lagged peer ranks.

Targets obey the close-known dollar, SPY-beta and Macro V3-beta constraints after tranche overlap. Sector net is limited to 0.15; diagonal risk share and forecast volatility are each capped at 10%. These limits apply to targets, not realized return correlations.

## Cost and stress results

Phase pooling averages daily net returns over independently executed phases. Even the 0 bp column charges borrow.

| Registered arm             | 0 bp Sharpe | 2 bp Sharpe | 5 bp Sharpe | 10 bp Sharpe | 15 bp Sharpe | Traded NAV/year | Recursive verdict |
| -------------------------- | ----------: | ----------: | ----------: | -----------: | -----------: | --------------: | ----------------- |
| `dist_q9_cvar_k4`          |    0.266242 |    0.216249 |    0.141279 |     0.016377 |    -0.108462 |        9.909802 | `REJECT_CAPACITY` |
| `dist_q9_dyn_decay_k4`     |    0.268209 |    0.219294 |    0.145937 |     0.023714 |    -0.098456 |        9.582224 | `REJECT_CAPACITY` |
| `dist_q9_sleeve4_ortho_k4` |    0.219885 |    0.169286 |    0.093407 |    -0.033006 |    -0.159352 |       10.289059 | `REJECT_CAPACITY` |

Canonical phase-zero correlations at 5 bp: B0 **-0.008349**, Macro V3 **-0.056940**. The phase-zero 5/10 bp Sharpes were **-0.019487 / -0.131546**. Native phases executable: **True**.

| Canonical gate          | Result |
| ----------------------- | ------ |
| `causality`             | PASS   |
| `distinct_trials`       | PASS   |
| `dsr`                   | FAIL   |
| `ex_top_1`              | FAIL   |
| `inverse_vol_20`        | FAIL   |
| `marginal_sharpe_lift`  | FAIL   |
| `one_day_execution_lag` | FAIL   |
| `pbo`                   | FAIL   |
| `phase_average`         | FAIL   |
| `positive_folds`        | FAIL   |
| `rho_B0`                | PASS   |
| `rho_MacroV3`           | PASS   |
| `sharpe_10bp`           | FAIL   |
| `sharpe_5bp`            | FAIL   |

|   Fee | Canonical PBO | Canonical DSR | Pooled PBO | Pooled DSR | Pooled positive test splits |
| ----: | ------------: | ------------: | ---------: | ---------: | --------------------------: |
| 10 bp |      0.400000 |      0.345765 |   0.250000 |   0.497512 |                         85% |
|  5 bp |      0.400000 |      0.449603 |   0.250000 |   0.614868 |                         90% |

Ex-top-1 removed `TSLA`; 5 / 10 bp Sharpe: **0.129488 / 0.015496**.

| Excluded sector | 5 bp Sharpe | 10 bp Sharpe |
| --------------- | ----------: | -----------: |
| XLB             |   -0.082342 |    -0.190353 |
| XLC             |   -0.065020 |    -0.175253 |
| XLE             |   -0.076197 |    -0.195376 |
| XLF             |   -0.060733 |    -0.165729 |
| XLI             |    0.085711 |    -0.019794 |
| XLK             |    0.191791 |     0.082192 |
| XLP             |   -0.047864 |    -0.154275 |
| XLRE            |   -0.059672 |    -0.169959 |
| XLU             |   -0.054087 |    -0.164474 |
| XLV             |   -0.205390 |    -0.302618 |
| XLY             |    0.198478 |     0.094042 |

## Matched allocator replay

Each entry is incremental annualized log growth in basis points against the same portfolio without ALPHA-63. The archived ALPHA-50 and ALPHA-58 controls were read back and their terminal wealth reproduced independently.

| Arm                        |   Standalone | Alongside ALPHA-50 | Alongside ALPHA-58 | Alongside both | 5 bp correlation to ALPHA-50 | 5 bp correlation to ALPHA-58 | 5 bp correlation to Macro V3 |
| -------------------------- | -----------: | -----------------: | -----------------: | -------------: | ---------------------------: | ---------------------------: | ---------------------------: |
| `dist_q9_cvar_k4`          | -1.885739169 |       -1.857257491 |       -1.859504298 |   -8.564947044 |                     0.082279 |                     0.137898 |                    -0.012214 |
| `dist_q9_dyn_decay_k4`     | -1.807432278 |       -1.802809570 |       -1.780830692 |   -8.567881639 |                     0.045694 |                     0.110548 |                    -0.032226 |
| `dist_q9_sleeve4_ortho_k4` | -2.319643096 |       -2.283000488 |       -2.295080054 |   -8.846510598 |                    -0.051688 |                    -0.018905 |                    -0.051909 |

## Compute, causality, and provenance

Live Colab used **NVIDIA L4**, bfloat16, CUDA 13.0, Torch 2.14.1+cu130. Parameter counts: dist_q9_cvar_k4: 2,328,111, dist_q9_dyn_decay_k4: 2,328,371, dist_q9_sleeve4_ortho_k4: 2,328,111.

The ten seeds per arm executed 23,310 optimizer steps. Training wall time was 1511.298s and CUDA stream elapsed time was 1511.212s (measured). Mean sampled GPU utilization was 12.3% across 1466 training samples. Peak tensor allocation was 1,493,963,264 bytes. Profiling observed Tensor Core kernels: **Yes**. The run met the elapsed-time window, **not the requested sustained Tensor Core saturation**. The sampled device-wide utilization is not a direct measurement of Tensor Core occupancy.

Canonical and independent prefix passes: etf_prices: 10/23, macro_v3: 10/23, original_filings: 10/23, stock_prices: 23/23. For each of ETF prices, Macro V3, and original filings, all 23 feature prefixes matched and all 23 target suffixes changed, but 13 of 23 target prefixes differed bitwise. The independent target-prefix requirement was not met. These probes are separate from the canonical stock-price gate. All 20 split receipts and the synchronized 20,000-draw CUDA bootstrap are retained in private evidence.

The LZMA result ZIP was 157,399 bytes and verified in 11.465s. The session and owned runtime were deleted and the scoped runtime inventory was empty.

Frozen source commit: `304ef6cc819fc94b84f28e7e493e79759d0bb16d`. Exact admitted input SHA-256: `e2641b4a8ab0babc988bcf8c02eb320109cd77da4b14b214127529d34ebc6fb1`. Verified private result index: `s3://agents-artifacts/bayn-research-results/ALPHA-63/5df2b90249d4f06651e2eefd96271373b1b3dd024dd41d87371e5a25ca60eacc.artifact-index.json`.

## Audit details

| Target metric              | Maximum across development and all folds |
| -------------------------- | ---------------------------------------: |
| `max_beta_error`           |                            1.2490009e-16 |
| `max_diagonal_share`       |                             0.0999998936 |
| `max_dollar_error`         |                           1.38777878e-16 |
| `max_feasible_gross_error` |                           1.33226763e-15 |
| `max_forecast_vol`         |                                      0.1 |
| `max_gross`                |                                        1 |
| `max_macro_beta_error`     |                           3.60822483e-16 |
| `max_sector_net`           |                                    0.148 |
| `max_unavailable_weight`   |                                        0 |

| Dynamic K4 tranche |  Minimum |     Mean |  Maximum |
| -----------------: | -------: | -------: | -------: |
|                  1 | 0.219958 | 0.224281 | 0.233793 |
|                  2 | 0.258426 | 0.261356 | 0.262902 |
|                  3 | 0.252926 | 0.253857 | 0.256296 |
|                  4 | 0.250583 | 0.260506 | 0.264225 |

| Full-review bootstrap family | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ---------------------------- | --------------------: | ----------------------: |
| `phase_pooled_arms`          |   0.906055 / 0.937003 |     1.000000 / 1.000000 |
| `all_native_phases`          |   0.928904 / 0.954252 |     1.000000 / 1.000000 |

The private index also contains the ten final full-review dynamic decay gate excerpts. Their source digests match the full EMA checkpoints. The compact archive does not retain the full backbones.
