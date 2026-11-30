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
were not enough to qualify this layout. A dedicated capture-and-replay stream per lane is the next control;
it must still reproduce each cold seed and pass the unchanged optimizer checks.

## Readback

- Frozen source: `e2aa4dd672c3619ebca8de7ad897bd51722bd8c5`.
- Verified private evidence: `s3://agents-artifacts/bayn-research-results/ALPHA-63/c067354bb15900835a334d01bb9a1292b03f53a2cdaea695681d0ecc919add51.stream-qualification-index.json`.
- Result: 1,508 bytes in 10.268s. The owned session and runtime were deleted;
  the scoped runtime inventory was empty.
