# ALPHA-63 backbone fusion qualification

This is a live CUDA engineering benchmark, not another scored research result. The [original result](report.md),
[A100 engineering replay](engineering-report.md), and ledger are unchanged. Authority remains `OBSERVE`;
zero sealed looks, zero crypto, and no CPU training.

Colab used **Tesla T4**, **float16**, CUDA 13.0, and Torch 2.14.1+cu130.
The comparison held the registered dynamic arm, first expanding fold (222 eligible starts), batch 96,
AdamW schedule, hard FP64 sizing, and ten independently seeded fits fixed. Inductor compiled only the
distributional model, without CUDA Graphs; the sizing, losses, and optimizer were unchanged.
The hard FP64 sizing preflight matched the reference within **3.428e-15**.

**Backbone fusion was faster in this matched T4 benchmark.**

Five pairs alternated eager and compiled order. Each timed interval covers 250 successful optimizer updates
including cold model/optimizer resets and EMA checkpoint readback. Compilation and profiling are excluded.

| Execution |  Median |          Range | Peak allocated VRAM |
| --------- | ------: | -------------: | ------------------: |
| Eager     | 52.279s | 51.440–52.521s |           3.109 GiB |
| Inductor  | 36.728s | 36.299–36.876s |           2.903 GiB |

Paired eager/compiled ratios: **1.400×–1.447×**.
Setup took 22.238s for the eval graph and
29.137s for the training graph plus its first fit.
The profiler observed 1,074 generated-kernel events in the separate six-step trace.

Maximum compiled vs. eager initial quantile/decay deltas: **3.886e-05 / 5.960e-08**.
The first trained EMA maximum delta was **7.342e-04**.
Bitwise-equal eager/compiled checkpoints per pair (out of ten): **0, 0, 0, 0, 0**.
Each path independently reproduced all ten seeds across repetitions. The candidate does not replace the
original path without a fresh formal replay and first-class hardware evidence.

## Separate CUDA profiling

| Six-step region                 |    Eager | Inductor |
| ------------------------------- | -------: | -------: |
| Backbone forward                | 391.1 ms | 244.8 ms |
| Hard sizing and tranche overlap |  73.9 ms |  81.6 ms |
| Pinball and CRPS                |   1.9 ms |   2.1 ms |
| Cost and CVaR replay            |   3.3 ms |   3.8 ms |
| Named fill kernels              | 145.2 ms |  44.5 ms |
| Named copy kernels              | 134.9 ms |  76.2 ms |

Forward scope times and name-matched kernel times can overlap; do not sum the rows.
The unscoped wall-time benchmark, not the profiler, establishes the speedup.

| Variant  | Nsight metric                 |    Mean | Sampled seconds |
| -------- | ----------------------------- | ------: | --------------: |
| Eager    | `Tensor Active / FP16 Active` | 15.901% |              55 |
| Inductor | `Tensor Active / FP16 Active` | 24.373% |              39 |

These are separate short hardware windows. A mixed Tensor/FP16 counter cannot establish exclusive throughput.

**This diagnostic does not establish twenty consecutive minutes of exclusive Tensor Core saturation.**

## Readback

- Frozen Git source: `e2aa4dd672c3619ebca8de7ad897bd51722bd8c5`.
- SHA-256-verified private result index: `s3://agents-artifacts/bayn-research-results/ALPHA-63/ce2c227a76f6f44c08ed7e90a8fd13c8bbc2e88fe8743ea08a6d85e2f136a04c.inductor-qualification-index.json`.
- Result: 4,972 bytes in 10.292s;
  the owned session and runtime were deleted and the scoped runtime inventory was empty.
