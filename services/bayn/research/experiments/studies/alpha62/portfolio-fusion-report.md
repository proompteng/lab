# ALPHA-62: portfolio-loss fusion probe

The preregistered fusion reduced measured median portfolio computation to less than 1 ms per optimizer update in all three arms.
**It did not qualify for a long saturation run.** This probe did not rerun the economic evaluation or change the
default trainer. The [ALPHA-62 verdict](report.md) remains `NO_PROMOTION`, with 6/14 gates passed and authority
`OBSERVE`.

## Matched Colab comparison

One NVIDIA L4 ran native bfloat16 on PyTorch `2.14.1+cu130`. Both sides used the same exact 5,323,191-bar
SIP archive, seeded causal episode sequence, retained activations, and CUDA Graph AdamW step. Fixed-duration
windows give the modes different update counts. The treatment compiled only the exact K=4 score-to-loss region
with static-shape TorchInductor. The probe recorded 3,386 optimizer-state-verified updates in 18 timed windows
across the three registered burn-in cutoffs. CUDA-event time totaled 144.63 seconds.

| Arm                         | Optimizer ms/update, retained → fused | Median paired speedup | Portfolio forward + backward ms, retained → fused | Direct Tensor Active median, retained → fused |
| --------------------------- | ------------------------------------: | --------------------: | ------------------------------------------------: | --------------------------------------------: |
| A — hierarchical SIP        |                       132.16 → 123.20 |                 1.07× |                                      14.38 → 0.52 |                               11.60% → 13.53% |
| B — overnight/VPIN          |                         23.84 → 15.34 |                 1.55× |                                      11.29 → 0.83 |                                 4.93% → 9.70% |
| C — orthogonalized ensemble |                       133.81 → 123.17 |                 1.09× |                                      14.53 → 0.52 |                               11.73% → 13.50% |

The optimizer values are medians across the three windows per mode; speedups are medians of the paired ratios.
Portfolio time is the sum of the independently measured forward and backward medians. The first compiled
forward/backward check took 112.61, 161.75, and 105.40 seconds in A, B, and C, including compilation. The timed
optimizer windows exclude those checks. Peak allocated GPU memory was 3.19 GiB for A and C and 0.78 GiB for B.
All nine matched checks met the registered parity limits. Across them, maximum absolute loss difference was
`2.70e-8`, and maximum relative L2 gradient difference was 0.33%.

## Direct counter qualification

[Nsight Systems' GPU metrics](https://docs.nvidia.com/nsight-systems/UserGuide/index.html#gpu-metrics)
provided standalone `Tensor Active [Throughput %]` samples in the optimizer NVTX ranges. The table shows the
median of the three per-window medians of complete one-second means. Independent readback reconstructed
144 well-sampled seconds from 2,895 raw samples across both modes. The highest one-second mean was **13.7%**;
**0/144** reached 90%. Fusion reduced a measurable bottleneck, particularly in Arm B, but the small fused
portfolio region is no longer where most optimizer time is spent. Short-window results do not establish a
20-minute interval of saturation. No long repeat was launched.

No CPU optimizer, crypto data, or sealed partition was used. This probe added no economic result or ledger row.

## Evidence and reproduction

The measured run binds Git `741e1b4c5d481bdcb4d4278b7b1854590bbbd03f` and the
[portfolio-fusion annex](preregistration.json). The 18,301,811-byte payload passed SHA-256 verification after
100 paced 180 KiB chunks. The 17,584-byte ZIP_LZMA result downloaded in 10.84 seconds. Both owned Colab deletes
succeeded, and a separate runtime listing confirmed absence.

The private artifact index and its six objects passed SHA-256 readback:

`s3://agents-artifacts/bayn-research-results/ALPHA-62/portfolio-fusion/f5c481840621b3cdd3f2cbae02eda7f1c8b1aa162b8b8ca3be75455fb73c9d73.artifact-index.json`

Prepare the same hashes with the [original staging commands](report.md#reproduce), then use the existing Colab
identity to run:

```sh
uv run --directory services/bayn/research --locked --extra dev python \
  -m bayn_research.studies.alpha62.alpha62_colab portfolio-profile "$work"
```
