# ALPHA-63 independent seed graph qualification

This engineering qualification does not change the scored study, the [`OBSERVE` authority](report.md),
or the ledger. It used only the first admissible development refit, with 222 eligible starts and the original
batch-96, 25-update, ten-seed schedule. It did not use CPU training, crypto, or sealed data.

## Shared capture control

**The first parallel configuration failed the optimizer integrity check.** On a live Colab **Tesla T4**
with FP16 and Torch 2.14.1+cu130, the qualifier created three independent graph allocations using
9.363 GiB reserved of 14.563 GiB total.
The device FP64 sizing preflight matched its reference within 3.428e-15.

Each graph was captured on the same default CUDA capture stream and replayed on a distinct stream. The
first seed parity stage rejected an invalid concurrent optimizer fit. This run did not distinguish which
optimizer-state check failed. No paired speed, actual kernel overlap, or hardware utilization claim was admitted.

PyTorch 2.14.1 [caches cuBLAS workspaces by handle and capture stream](https://github.com/pytorch/pytorch/blob/v2.14.1/aten/src/ATen/cuda/CublasHandlePool.cpp#L291-L318).
Different replay streams do not retroactively separate those captured workspace addresses. Separate graph pools
were not enough to qualify this layout. The A100 comparison below tests a dedicated capture-and-replay stream per lane.

## Dedicated capture and replay

On live Colab **NVIDIA A100-SXM4-40GB** in bfloat16, the shared-capture control reproduced invalid state:
one lane recorded 25 updates and reached index 25, but its loss-or-gradient validity flag and its EMA
finiteness check both failed. The same A100 admitted **8 dedicated capture-and-replay streams**
using 26.348 GiB reserved. Assigning a distinct capture stream to each lane preserved every seed's
bitwise serial checkpoint, including when the ten seeds were dispatched in reverse. The FP64 projection
preflight matched its reference within **3.837e-15**.

| Execution               | Median per 250 updates | Range across five pairs | Exclusive Tensor Active | Sampled seconds |
| ----------------------- | ---------------------: | ----------------------: | ----------------------: | --------------: |
| Serial graph            |                 9.875s |            9.871–9.889s |                 10.683% |              10 |
| Eight dedicated streams |                 9.092s |            9.089–9.100s |                 10.661% |              10 |

All **50/50** checkpoint comparisons across the five pairs were exact. A separate two-seed CUDA timeline
recorded **224.219 ms** of kernels overlapping across streams. Dedicated streams reduced median elapsed time by
**7.9%** but did not raise the exclusive counter in the short marked windows. The study requires
at least 90% exclusive Tensor Active over twenty consecutive complete minutes; these timings do not qualify.

## Readback

- Frozen source: `e2aa4dd672c3619ebca8de7ad897bd51722bd8c5`.
- Verified private evidence: `s3://agents-artifacts/bayn-research-results/ALPHA-63/c067354bb15900835a334d01bb9a1292b03f53a2cdaea695681d0ecc919add51.stream-qualification-index.json`.
- Result: 1,508 bytes in 10.268s. The owned session and runtime were deleted;
  the scoped runtime inventory was empty.
- Dedicated-stream source: `e39e93d3fd2c3ad030ed169cb9a1809a45fde755`.
- Verified private A100 evidence: `s3://agents-artifacts/bayn-research-results/ALPHA-63/6cad0f63f9f25ee3995809ba6550261feb2dc2709bfe3d8e8c6c859d913fdf50.capture-scope-qualification-index.json`.
- A100 result: 2,673 bytes in 9.653s; the owned session and runtime were deleted, and the scoped inventory was empty.
