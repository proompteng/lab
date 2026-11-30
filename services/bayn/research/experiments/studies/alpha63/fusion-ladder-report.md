# ALPHA-63 backbone and GRN fusion screening

This qualification compares end-to-end CUDA optimizer execution. It does not replace the
[frozen development result](report.md) or the [engineering replay](engineering-report.md). The authority
is `OBSERVE`; it used no CPU training, crypto, or sealed observations.

Colab used **NVIDIA L4** in **bfloat16**, CUDA 13.0, Torch 2.14.1+cu130.
Every variant used the same 222 eligible starts, batch-96 trajectories, ten cold seeds, and unchanged
hard FP64 sizing and 5 bp objective. The compiled variants keep the same model parameters. The composed
path moves the product of the last two affine GRN maps to weight space, rather than materializing the
intermediate large activation. Both parameter sets still receive their own gradient and AdamW update.

The independent FP64 sizing preflight matched within **3.266e-15**.

- **Eager**: 2,328,371 parameters, monotone quantiles, bounded decay, and active FP64 books within every hard limit.
- **Compiled backbone**: 2,328,371 parameters, monotone quantiles, bounded decay, and active FP64 books within every hard limit.
- **Compiled backbone + composed GRN**: 2,328,371 parameters, monotone quantiles, bounded decay, and active FP64 books within every hard limit.

## Matched execution

**The composed path cut median elapsed time by 40.1% versus eager and 4.1% versus the compiled backbone.**
It raised exclusive Tensor Active in the short windows, but did not approach the registered 90% threshold.

Five interleaved rounds timed 250 optimizer updates per implementation.
Setup and profiling were separate. Each admitted implementation reproduced its own ten checkpoints
across all rounds. A different implementation's checkpoints need not be bitwise equal; the frozen
scored path was not changed.

| Variant                          |  Median |          Range | Peak allocated VRAM | Exact checkpoints vs. eager |
| -------------------------------- | ------: | -------------: | ------------------: | --------------------------: |
| Eager                            | 36.194s | 35.976–36.197s |           3.201 GiB |                       50/50 |
| Compiled backbone                | 22.603s | 22.556–22.630s |           2.979 GiB |                        0/50 |
| Compiled backbone + composed GRN | 21.666s | 21.627–21.701s |           2.809 GiB |                        0/50 |

A separate marked Nsight window ran 750 real optimizer updates per implementation.
Counter means are weighted by sample counts, including every admitted sample.

| Variant                          | Nsight metric   |    Mean | Sampled seconds |
| -------------------------------- | --------------- | ------: | --------------: |
| Eager                            | `Tensor Active` | 10.875% |             110 |
| Compiled backbone                | `Tensor Active` | 18.959% |              69 |
| Compiled backbone + composed GRN | `Tensor Active` | 19.953% |              67 |

These are short windows. A mixed Tensor/FP16 counter is not exclusive Tensor Active and
neither metric is evidence of twenty sustained high-utilization minutes from this diagnostic.

## Separate six-step profile

| Variant             | Backbone forward | Named fill kernels | Named copy kernels | Hard sizing and tranche overlap |
| ------------------- | ---------------: | -----------------: | -----------------: | ------------------------------: |
| Eager               |         284.9 ms |           107.1 ms |           121.0 ms |                         46.7 ms |
| Compiled backbone   |         163.7 ms |            34.8 ms |            69.1 ms |                         51.2 ms |
| Compiled + composed |         156.2 ms |            34.9 ms |            68.0 ms |                         50.9 ms |

These attributed scopes and kernel-name totals can overlap. The matched wall times come from the unprofiled runs.

## Study disposition and review limits

The scored A100 development replay remains **5/14 canonical gates, `NO_PROMOTION`, `OBSERVE`**. The L4 benchmark
was unscored. The required 20 consecutive minutes at or above 90% exclusive Tensor Active were **not achieved**.
No new scored or accelerated study was run at closeout.

The immutable CUDA archives retained annual turnover by phase and cost, not the daily phase-pooled turnover series.
The archived recursive-discovery `REJECT_CAPACITY` results used the evaluator's default daily turnover of one NAV;
they are not evidence of capacity at the strategy's observed turnover. No daily path was inferred from an annual
aggregate. The additive writer now retains observed zero-fee daily turnover in future captures and the formal
reader validates and passes it to recursive discovery. This does not change the archived canonical, recursive,
or allocator results; a turnover-aware historical capacity conclusion is still unavailable.

## Readback

- Frozen source: `1002caa3334d1e0fdfb0b52cc6b16727c991fea4`.
- SHA-256-verified private result index: `s3://agents-artifacts/bayn-research-results/ALPHA-63/e60ad31a54f6943b9c904acb683368463fb30c122e39c6bcc5e1b4b2a13ea1be.fusion-ladder-index.json`.
- Result: 6,310 bytes in 2.771s;
  the owned session and runtime were deleted, and the scoped runtime inventory was empty.
