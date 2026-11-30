# ALPHA-62 activation profile

Keeping activations instead of recomputing them made the paired hierarchical optimizer updates **1.29×
faster** on a Colab Tesla T4. The probe did not establish Tensor Core saturation. It made no new
economic evaluation and did not change the registered strategy, the default training path, or the
[original decision](report.md).

## Comparison

The [preregistered profile](preregistration.json) used the exact ALPHA-62
inputs, including 5,323,191 admitted SIP bars, 2,012 sessions through 2023-12-29, and 46 common-stock
columns. H100, G4, both A100 shapes, L4, and T4 Highmem were rejected before Colab assigned a standard
T4. The worker used native FP16 with PyTorch `2.14.1+cu130`. It ran 933 actual AdamW updates, with no
skipped attempts, over 21 timed replay windows totaling 171.49 CUDA-event seconds. There was no CPU
training, crypto data, or sealed look.

The two hierarchical arms used the same seed, causal episode draws, loss, event-time budget, and
three burn-in cutoffs for all modes. Arm A ran checkpointed, retained, then packed; Arm C ran the
reverse order. Each row summarizes six paired windows. These are optimizer update timings, not
end-to-end study speedups.

| Hierarchical mode               | Median ms/update | Window range ms/update | Median paired speedup | Peak allocated GiB |
| ------------------------------- | ---------------: | ---------------------: | --------------------: | -----------------: |
| Checkpointed, 10 days per batch |           355.80 |          324.52–380.68 |                 1.00× |               1.01 |
| Retained, 10 days per batch     |           272.34 |          256.38–285.52 |                 1.29× |               3.18 |
| Retained, 50 days per batch     |           270.27 |          257.69–280.76 |                 1.31× |               3.26 |

Retaining activations with the original 10-day batching produced zero measured loss or gradient
difference in the six fixed-input live checks. Packing the same 50 days left the loss equal but changed
the gradient by up to 0.215% relative L2, inside the registered tolerance. It showed little incremental
throughput benefit on this device. The unchanged daily arm took 47.82–66.27 ms/update and peaked at
0.77 GiB. The speed gain from removing recomputation came with about 2.17 GiB of additional peak
allocation. The test did not establish the same tradeoff on an A100 or other GPU.

## Qualification and evidence

Nsight Systems recorded all 21 optimizer NVTX ranges but exposed no standalone Tensor Active counter.
[NVIDIA's metric reference](https://docs.nvidia.com/nsight-systems/UserGuide/index.html#gpu-metrics)
lists a combined FP16/Tensor pipe metric for Turing, which cannot establish Tensor Core utilization
on its own. The sample count for the required direct counter was zero, not a measurement of zero
utilization. Neither variant qualified for a long saturation run. The prior [A100 repeat](cuda-graph-report.md)
remains the direct measurement: 3.6% median Tensor Active over 20.4 minutes. The original and repeat
each passed 6/14 economic gates. The decision stays `NO_PROMOTION` and authority stays `OBSERVE`.

The owned runtime received the verified 18,298,907-byte payload in 100 180 KiB chunks. The client
downloaded the 3,945-byte ZIP_LZMA result in 10.05s, verified its SHA-256, deleted the owned session
and runtime, and confirmed the runtime was absent. The
`s3://agents-artifacts/bayn-research-results/ALPHA-62/activation-profile/6064ca570e364dec2d760110ca7f825348cb4449afb6a1ecfc8d38c017c540c5.artifact-index.json`
index and its six objects passed SHA-256 readback. The Git bundle preserves the exact run commit
`4e895af78c7e4d2a8d02a293e08fbf2ba6a2c4ae`. The Git layout change rebinds the formatted Markdown; it
does not change any archived run artifact or add a second study ledger row.

## Reproduce

Use the [original staging commands](report.md#reproduce) and run the
following instead of the full training and formal evaluation commands. Use a fresh staging directory
and the existing Colab identity.

```sh
bayn62 studies.alpha62.alpha62_colab activation-profile "$work"
```

The resulting `activation-profile` directory contains the transport receipt, archived GPU receipt,
optimizer log, and direct counter samples if the assigned device exposes the counter.
