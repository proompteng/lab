# ALPHA-63 engineering replay

The [original result](report.md) remains immutable. This is a same-period engineering replay, not independent evidence for promotion. Authority stays `OBSERVE` with zero sealed looks and no crypto.

**Sustained Tensor Core saturation: not met.**

## CUDA measurement

Colab used **NVIDIA A100-SXM4-40GB**, bfloat16, CUDA 13.0 and Torch 2.14.1+cu130. The [pre-bound](protocol.md) calibration chose batch **96** and 25 attempts per fit. The optimizer completed **27,750** updates out of 27,750 attempts. The CUDA sizing preflight matched the reference within 3.837e-15 absolute weight and made identical cash decisions.

Original fits occupied one 1522.445s wall interval. The CUDA-event sum within that interval was 1451.031s. Across all fits, training wall and CUDA-event totals were 1733.783s and 1733.694s. Mean device utilization in the original interval was 60.19% (p10 52.00%, 1485 samples). These device-wide figures are not Tensor Core utilization.

Nsight status: `collected by independent live readback`. Exclusive qualifying interval: **0s**. Captured metric: `Tensor Active [Throughput %]`.

The frozen worker's parser did not recognize Nsight's `[Throughput %]` suffix. The counter was recovered from the exported SQLite on the same owned runtime and bound to the admitted payload and both NVTX markers. The original CUDA ZIP remains unchanged.

Mean reported counter across sampled seconds: 6.46% (1523 sampled seconds). Only the exclusive Tensor Active metric can satisfy the bound criterion.

Warmup profiler: 12 classified Tensor Core kernel names and 0.039151s of matched kernel events. The short profile is not a sustained-utilization measurement.

Readback: 162,308 bytes in 24.484s; owned session and runtime deleted and scoped runtime inventory empty.

## Formal replay

The registered dynamic arm passed **5/14** canonical gates. Prefix probes: etf_prices 23/23, macro_v3 23/23, original_filings 23/23, stock_prices 23/23. All 20 CPCV splits and the matched native allocator replays with each peer combination are in the private index.
Canonical 5 bp correlations: B0 **-0.025207**, Macro V3 **-0.080148**. All native phases executable: **True**.

| Arm                        | 0 bp Sharpe |     2 bp |      5 bp |     10 bp |     15 bp | NAV traded/year | Recursive verdict |
| -------------------------- | ----------: | -------: | --------: | --------: | --------: | --------------: | ----------------- |
| `dist_q9_cvar_k4`          |    0.187558 | 0.134489 |  0.054900 | -0.077705 | -0.210255 |       10.071958 | `REJECT_CAPACITY` |
| `dist_q9_dyn_decay_k4`     |    0.202536 | 0.149723 |  0.070521 | -0.061438 | -0.193339 |        9.986882 | `REJECT_CAPACITY` |
| `dist_q9_sleeve4_ortho_k4` |    0.062625 | 0.008626 | -0.072354 | -0.207273 | -0.342130 |       10.168135 | `REJECT_CAPACITY` |

|   Fee | Canonical PBO | Canonical DSR | Pooled PBO | Pooled DSR |
| ----: | ------------: | ------------: | ---------: | ---------: |
|  5 bp |      0.200000 |      0.325041 |   0.200000 |   0.503537 |
| 10 bp |      0.200000 |      0.224383 |   0.200000 |   0.377768 |

Matched incremental allocation lift, in bp/year. Each column holds the peer set fixed.

| Arm                        |   Standalone | With ALPHA-50 | With ALPHA-58 |    With both |
| -------------------------- | -----------: | ------------: | ------------: | -----------: |
| `dist_q9_cvar_k4`          | -2.749996351 |  -2.672892121 |  -2.708080737 | -9.166491949 |
| `dist_q9_dyn_decay_k4`     | -2.561255690 |  -2.563622432 |  -2.534880695 | -9.051112096 |
| `dist_q9_sleeve4_ortho_k4` | -3.932697990 |  -3.892862642 |  -3.898007307 | -9.925802930 |

## Gate and constraint audit

| Canonical gate          | Result |
| ----------------------- | ------ |
| `causality`             | PASS   |
| `distinct_trials`       | PASS   |
| `dsr`                   | FAIL   |
| `ex_top_1`              | FAIL   |
| `inverse_vol_20`        | FAIL   |
| `marginal_sharpe_lift`  | FAIL   |
| `one_day_execution_lag` | FAIL   |
| `pbo`                   | PASS   |
| `phase_average`         | FAIL   |
| `positive_folds`        | FAIL   |
| `rho_B0`                | PASS   |
| `rho_MacroV3`           | PASS   |
| `sharpe_10bp`           | FAIL   |
| `sharpe_5bp`            | FAIL   |

| Hard audit               | Maximum across reviewed series and all folds |
| ------------------------ | -------------------------------------------: |
| `max_gross`              |                                            1 |
| `max_forecast_vol`       |                                          0.1 |
| `max_diagonal_share`     |                                 0.0999994499 |
| `max_dollar_error`       |                               9.02056208e-17 |
| `max_beta_error`         |                               1.11022302e-16 |
| `max_macro_beta_error`   |                               3.33066907e-16 |
| `max_sector_net`         |                                        0.148 |
| `max_unavailable_weight` |                                            0 |

Freshest tranche min/mean/max: **0.219545 / 0.224105 / 0.233334**.

## Evidence

- Frozen engineering source: `e639ac29e92d268b3b1145d3335abd7b9059bfab`.
- Admitted input bundle SHA-256: `b48145ee82ae72fc8e16f3b713e04a7240792c435e53c00b82ee5af6fdba162a`.
- Verified private result index: `s3://agents-artifacts/bayn-research-results/ALPHA-63/6f6c8da0b0ef945820fa279f88506144a789ceb33e3a1069504dd62dc258611a.artifact-index.json`.
- Private T4 prefix and scheduling diagnostic: `s3://agents-artifacts/bayn-research-results/ALPHA-63/55a1e35cfa0f41d5f52893968440a2ea7ff875c94d30544471d11a584560c4d4.cuda-engineering-diagnostic.json.gz`.
- Private marked hardware counter: `s3://agents-artifacts/bayn-research-results/ALPHA-63/218e344f61046cbf9a89dc90d859a29ce1391cd11cce5aff1c1a71dac2b7b758.engineering-nsight-counter.json.gz`.
