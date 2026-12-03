# ALPHA-63 CUDA Graph qualification

This unscored optimization benchmark neither replaces the [original result](report.md) nor changes the
[A100 engineering replay](engineering-report.md). It provides no new investment or allocation score.
Authority remains `OBSERVE`; no crypto or sealed observations and no CPU training.

The benchmark used live Colab **Tesla T4** with **float16**.
Both paths used the same 222 eligible trajectory starts in the first expanding refit,
batch 96, the registered dynamic arm, and 25 AdamW steps for each of the same ten seeds.
The hard FP64 sizing preflight matched the reference within **3.428e-15**.

**CUDA Graph replay did not produce a measurable speedup on this T4.** The timing ranges overlap,
and the captured path was slower in one of the five pairs. The comparison reversed the order
of eager and captured execution on alternating pairs. Each timed fit includes
reset, real training updates and checkpoint readback. Setup and collectors were timed separately.

| Execution  | Median per 250 updates |          Range |
| ---------- | ---------------------: | -------------: |
| Eager      |                52.109s | 49.515–52.162s |
| CUDA Graph |                51.962s | 51.507–52.053s |

Paired eager/captured wall-time ratios ranged from **0.961× to 1.004×**.
One-time graph setup: **0.888s**. Same-seed graph resets replayed bitwise;
the first eager-versus-graph EMA parameter delta was **0.000e+00** maximum absolute.

Bitwise-equal eager/captured checkpoints by pair (out of ten): **10, 10, 10, 10, 10**.

| Execution  | Nsight metric                 |    Mean | Sampled seconds |
| ---------- | ----------------------------- | ------: | --------------: |
| Eager      | `Tensor Active / FP16 Active` | 15.750% |              55 |
| CUDA Graph | `Tensor Active / FP16 Active` | 16.123% |              54 |

The hardware intervals are separate short samples, not the five timing repetitions.
Neither an elapsed-time change nor a mixed Tensor Active / FP16 Active counter establishes exclusive throughput.
The separate six-step CUDA profile showed time in fill, copy, matrix multiplication, and
memory-efficient attention backward. Replaying launches did not remove those costs.

**The registered 20-minute sustained exclusive Tensor Core criterion is not established by this diagnostic.**

## Readback

- Frozen source commit: `63e98a25dc9568a58f4ebd7aadeaa64f2a6917e4`.
- SHA-256-verified private evidence: `s3://agents-artifacts/bayn-research-results/ALPHA-63/073fc946c1bb6e49bd4845c6a60630be8f11ca874af973f369ac1ffae2681e97.graph-qualification-index.json`.
- Result: 3,202 bytes, transferred in 10.483s,
  with the owned session and runtime deleted and no runtimes remaining in the run scope.
