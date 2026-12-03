# ALPHA-62: CUDA Graph compute repeat

The [original study](report.md) stays frozen. This [preregistered
repeat](preregistration.json) changed the delivery of the optimizer step, not the data,
the three model arms, the objective, the selected arm, or the evaluation gates. The two input SHA-256 digests
match the original receipt. The elapsed-time budget permits a different number of genuine optimizer updates;
this is not a bitwise retraining claim. Both outcomes are retained.

## Compute

One Colab `A100` runtime supplied `NVIDIA A100-SXM4-40GB` with `torch.bfloat16`. CUDA Graph replays performed
34,674 actual AdamW updates, counted from optimizer state, across all 24 trajectories and all 72 burn-in
windows. Replayed training took 1502.12 CUDA-event seconds (25.04 minutes). Wall time for training with setup
was 1676.74s; PyTorch peak allocated VRAM was 1.20 GiB and peak device memory used was 3,354 MiB.

Within the same device, model, and refit window, median warmed eager latency was 313.81 ms/update and median
captured latency was 82.82 ms/update. The median of the 72 paired speed ratios was 3.86x. Eager timings use four
updates after warmup; captured timings cover each full replayed window. Treat the comparison as a latency
diagnostic, not a claim of identical optimizer trajectories.

The one-second NVIDIA busy sampler recorded 1676 values over 1675.7s. Median GPU busy was 100.0% and the 10th
percentile was 53.0%; 1496 readings were at least 90%. The original `NVIDIA RTX PRO 6000 Blackwell Server
Edition` run recorded 54% median and 0 readings at least 90%. The comparison across runs does not isolate the
execution change if the device differs.

The runtime produced no usable direct NVML Tensor Core samples. GPU busy and profiler kernel names do not
establish Tensor Core saturation. The private index retains the raw counter output.

A separate [Nsight Systems GPU Metrics
capture](https://docs.nvidia.com/nsight-systems/UserGuide/index.html#gpu-metrics) measured Tensor Active
directly on the same A100. Across 1224.76s and 11,955 raw samples, the median one-second mean was 3.6%. None of
the 1,223 well-sampled seconds averaged at least 90%. The readback-bound counter archive is
`s3://agents-artifacts/bayn-research-experiments/alpha62/cuda-graph-repeat/07873569283274b49948bec2ce4bbf3cfaf045f23ef423e740954ed3c677ed75.nsys-tensor-evidence.zip`.

The direct measurement shows that the repeat did not meet the Tensor Core saturation target.

The full development payload was 18,293,983 bytes. The 60,687-byte ZIP_LZMA result passed SHA-256 readback in
10.50s. Both owned Colab deletes succeeded, and the subsequent runtime listing was empty. The bridge
disconnected during upload; the resumed client verified the 25-chunk prefix and continued the same A100 lease.

## Unchanged review

**6/14 canonical gates passed. No promotion or authority change.** Arm A pooled Sharpe was +0.6626 at 5 bp and
+0.6147 at 10 bp. Failed gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `pbo`,
`phase_average`, `sharpe_10bp`, `sharpe_5bp`.

| Pooled arm |    0 bp |    2 bp |    5 bp |   10 bp |   15 bp |
| ---------- | ------: | ------: | ------: | ------: | ------: |
| A          | +0.7104 | +0.6913 | +0.6626 | +0.6147 | +0.5668 |
| B          | -0.1813 | -0.2167 | -0.2698 | -0.3584 | -0.4471 |
| C          | +0.6540 | +0.6336 | +0.6030 | +0.5519 | +0.5008 |

| CPCV         | Fee |     PBO |     DSR | Positive test splits |
| ------------ | --: | ------: | ------: | -------------------: |
| Canonical    |   5 | +0.3500 | +0.7289 |                17/20 |
| Canonical    |  10 | +0.2500 | +0.6813 |                17/20 |
| Phase pooled |   5 | +0.0500 | +0.6998 |                19/20 |
| Phase pooled |  10 | +0.0500 | +0.6413 |                18/20 |

Arm A turnover was 4.3912x/year at 5 bp. At 5 bp the pooled correlations against B0, Macro V3, ALPHA-50 and
ALPHA-58 were -0.0245, +0.1155, +0.1563, and +0.1461.

All 20 native and canonical CPCV windows were run. 23/23 canonical and 23/23 native prefixes passed. The live
float64 elapsed-day replay's maximum errors vs the reference were 4.44e-16 returns, 1.67e-16 turnover, and
1.02e-20 borrow. The supplemental strict replay parity check passed.

Recursive discovery, the four canonical stress gates, issuer-group exclusions, the 20,000-draw stationary
bootstrap, and all six matched allocator scenarios are in the private archive. Allocator lift was +4.269470
bp/year against B0 + Macro V3, +17.581370 bp/year with both peers included, and -4.551278 bp/year relative to
the two-peer stack. No prospective or live capital claim is made.

## Evidence

The run binds Git `37a58993b943bb0121cfaa4762e1c5658342cb23`. The private
`s3://agents-artifacts/bayn-research-results/ALPHA-62/cuda-graph-repeat/0f6f9e0c87f1204888ca626827e9eada53ac41a7e89057e60c715f6c8bbf09df.artifact-index.json`
index was verified by SHA-256 and preserves the exact source and registered compute annex. The repeat is an
execution receipt for the same study, not a new selected candidate or ledger row.

## Reproduce

Use the [original staging commands](report.md#reproduce) and a fresh working
directory with the current graph runner. The runner refuses a different input file digest or compute annex.
On the owned device during training, the supplemental sampler used:

```sh
nsys profile --sample=none --trace=none --cpuctxsw=none --gpu-metrics-devices=0 \
  --gpu-metrics-set=ga100 --gpu-metrics-frequency=10 --duration=1225 \
  --output=alpha62_a100_tensor /bin/sleep 1225
```

The separate host sleep set the sampling duration. It did not launch GPU work. The optimizer worker remained
the training load. The linked archive retains the selected counter's raw timestamps and samples.
