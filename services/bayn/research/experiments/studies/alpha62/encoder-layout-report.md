# ALPHA-62: Channels-last encoder comparison

Changing the convolution layout made the optimizer 1.07–1.14× faster on an A100, but **did not raise median
Tensor Active or qualify for a sustained run**. The default trainer was not changed. This was a compute
comparison, not a new economic evaluation: the [original ALPHA-62 verdict](report.md) remains
`NO_PROMOTION`, with 6/14 gates passed and authority `OBSERVE`.

## Matched Colab comparison

One NVIDIA A100-SXM4-40GB ran native bfloat16 on PyTorch `2.14.1+cu130`. Both modes used the same exact
5,323,191-bar SIP development tape, retained 10-day activations, seeded causal episode draws, compiled K=4
objective, and CUDA Graph AdamW step. The candidate represented the same Conv1D filters, bias, padding,
and dilation as singleton-height Conv2D with channels-last inputs and filters. Each mode had the same
window duration, not the same number of updates.

The probe recorded **7,973 optimizer-state-verified updates** and **144.26 CUDA-event seconds** across
18 timed windows. Peak PyTorch allocation was 3.20 GiB in the hierarchical arms and 0.78 GiB in Arm B.

| Arm                         | Encoder ms/update, reference → channels-last | Whole optimizer ms/update, reference → channels-last | Median paired speedup | Direct Tensor Active median, reference → channels-last |
| --------------------------- | -------------------------------------------: | ---------------------------------------------------: | --------------------: | -----------------------------------------------------: |
| A — hierarchical SIP        |                                53.38 → 49.87 |                                        54.23 → 50.71 |                 1.07× |                                            9.0% → 9.0% |
| B — overnight/VPIN          |                                  7.09 → 6.08 |                                          8.35 → 7.35 |                 1.14× |                                            6.0% → 6.0% |
| C — orthogonalized ensemble |                                53.37 → 49.90 |                                        54.21 → 50.77 |                 1.07× |                                            9.0% → 9.0% |

Each column summarizes three matched burn-in windows per arm and mode. Speedup is the median of the
paired whole-update time ratios. External CUDA events bracket feature-to-score forward and
score-gradient-to-parameter-gradient backward; these encoder events accounted for about 98% of the
median optimizer latency in Arms A and C. This timing does not identify individual kernel or memory
bottlenecks. Timed optimizer windows exclude compile and warmup.

All nine paired checks passed the registered loss and gradient tolerances. The losses matched exactly
at recorded precision, and the maximum relative L2 gradient difference was **0.00587%**.

## Direct hardware counter

[Nsight Systems' GPU metrics](https://docs.nvidia.com/nsight-systems/UserGuide/index.html#gpu-metrics)
recorded standalone `Tensor Active [Throughput %]` over each optimizer range. The table reports medians
of the three per-window medians of complete one-second means. The independent readback reconstructed
144 well-sampled seconds from 2,815 raw samples. The highest one-second mean was **9.1%** in the
channels-last mode; **0/144** seconds across both modes (0/72 channels-last) reached 90%.

Lower update latency did not qualify the model for the requested 20–40 minutes of sustained saturation.
No long repeat was launched. No CPU optimizer, crypto input, or sealed partition was used. This comparison
did not add a ledger row or change the [full development and allocator results](cuda-graph-report.md).

## Evidence and reproduction

The run binds Git `803e504062b20020041c662b2e8cb0e05f9d7fe1` and the [encoder-layout annex](preregistration.json).
The 18,303,331-byte upload passed SHA-256 verification after 100 paced 180 KiB chunks. The 20,534-byte
ZIP_LZMA result downloaded in 28.29 seconds. Both owned Colab deletes succeeded, and an independent
listing confirmed that the exact runtime was absent.

The private artifact index and its six objects passed SHA-256 readback:

`s3://agents-artifacts/bayn-research-results/ALPHA-62/encoder-layout/176786161020b6af05c0a72afdf9322ce035356a59b2f2bebfe5b2fb2df812ef.artifact-index.json`

Prepare the same archive with the [original staging commands](report.md#reproduce), then run:

```sh
uv run --directory services/bayn/research --locked --extra dev python \
  -m bayn_research.studies.alpha62.alpha62_colab encoder-profile "$work"
```
