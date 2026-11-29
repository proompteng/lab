# ALPHA-43: Development inputs and Colab allocation

**Unscored. No promotion.** Colab did not provide a usable GPU in the registered order. The study did not run. No CPU scoring substituted for CUDA, and zero sealed looks were consumed. Bayn authority remained `OBSERVE`.

[Preregistration](alpha43-preregistration.md) · [Bound receipt](../receipts/alpha43-allocation.json) · [Ontology delta](alpha43-allocation-ontology-delta.json)

## Allocation evidence

The authorized Colab bridge requested a 60-minute lease on each of the following GPU shapes. It waited 150 seconds between the three complete cycles. The final scoped `list_runtimes` returned `[]`.

| Accelerator | Shape            | Cycle 1               | Cycle 2               | Cycle 3               |
| ----------- | ---------------- | --------------------- | --------------------- | --------------------- |
| A100        | `SHAPE_HIGHMEM`  | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` |
| A100        | `SHAPE_STANDARD` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` |
| L4          | `SHAPE_STANDARD` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` |
| T4          | `SHAPE_HIGHMEM`  | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` |
| T4          | `SHAPE_STANDARD` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` | `FAILED_PRECONDITION` |

The gateway reports the provider status code, not the reason for the rejection. At the time of these attempts, the
protocol accepted native BF16 only. Before any scoring, the revised preregistration added H100 and G4 to the start of
the allocation order and deterministic CUDA float32 for an assigned T4. No CPU or FP16 substitute is permitted.

No model embeddings, phase returns, CPCV/PBO, DSR, SPA, canonical stress scores or formal allocator comparison were produced. This is allocation and input evidence, not a failed empirical promotion test.

## Verified inputs

- Commit: `a59b787f02501e057c5920f56a36582ae460e441`.
- Combined development pack SHA-256: `6c20b0332be85973beaba1957f2adcfdf4984d2af503aa1e2ca8ef5f894d97e1`.
- 138 registered SP100 US equity lines; 2,012 sessions spanning 2016-01-04 through 2023-12-29; 5,955 original periodic SEC filings and 113,803 admitted filed-date facts. The daily roster does not contain SNOW, and the RTX quote gap is retained.
- Public-float-scaled payout observations: 54,879. Cash-flow yield observations: 271,702. The loader does not treat an undisclosed payout leg as zero or use adjusted prices with historical share counts.
- [Private allocation receipt](s3://agents-artifacts/bayn-research-results/ALPHA-43/e1373d4e23361ce145bd3a69ec718066f47432f57a559f546e41fddf6eb90682.json).

## Resume with the exact staged inputs

The staged objects passed authenticated byte-length and SHA-256 readback and returned HTTP 403 on unsigned GETs.
Recover `study.zip`, `alpha43.npz`, and `inputs.json` into a fresh private directory and verify their hashes.
The original `worker.zip` and `launch.json` are historical evidence only. Restage the current committed source
before launching: the original worker used an extraction layout that could not import the canonical evaluator.
Follow the [README staging, replay and publication steps](../../README.md#reproduce-alpha-43-on-colab).

- [`alpha43.npz`](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/32303eec04d9896f5b537f464110b3fc0c6001cf326c7343d13b8d10c1f363b1.fundamentals.npz)
- [`inputs.json`](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/9f07aa296e09b04c12dcdc64c56c04f6602d87cb1181701ea87e4037d0886bdf.admission.json)
- [`launch.json`](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/449a51167258d17029ca140a6a5d0bb4fc1e69767a472f6bab3c70865f4eb5ee.launch.json)
- [`study.zip`](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/57df950d4f4eb1bd81c982d9fec3cdd485a9c3d4ef07e32a820e0dc32a9da82e.study.zip)
- [`worker.zip`](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/c8fdd40f376463b9a2071cfdd9fda3d0317b5c4e5c8fb4b486095bd282fd9cd5.worker.zip)

The Auto Ontology delta carries verified input-admission rules only. It is a proposal, not a live catalog or audit database write.

## Retry after the runtime and precision fixes

A follow-up Tesla T4 Standard allocation provided a hardware probe only. It reported no native BF16 and
was deleted before staging or inference. The [revised protocol](alpha43-preregistration.md) now permits
deterministic CUDA float32 only on T4; H100, G4, A100 and L4 still require native BF16. The pack and trial family
did not change. The stage-layout and allocation-order regressions passed before the next allocation.

At `3c3e5e53de9ced94094cf2da8d465f764107bdcf`, the bridge tried all seven registered shapes in order across three cycles,
with 150-second pauses between cycles. All 21 requests returned `FAILED_PRECONDITION`, including three
attempts at each T4 shape. The scoped inventory was empty after the last attempt. No worker started, so
ALPHA-43 remains unscored. It now needs any one allocatable GPU in the registered Colab order, including a T4.

The [revised allocation evidence](s3://agents-artifacts/bayn-research-results/ALPHA-43/f05b741d90d4869c4c57be1eaa4255ce3900b6f7f1f1f4ac190a818a0e780582.json) passed authenticated SHA-256 readback.
Resume with the same three input files above and the corrected [launch manifest](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/578d0446c7733488ac713e3f8f7cea2f6adc66743822af3c96e2b16d4d51f93e.launch.json)
and [worker archive](s3://agents-artifacts/bayn-research-experiments/alpha43/staged/b58719b4bd9d898a9894c1717e58cdd314c02485db1e81a80d15210ce85ae317.worker.zip). Those two artifacts passed SHA-256 readback at the
revised source revision.
