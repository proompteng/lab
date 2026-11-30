# ALPHA-61: Deep CA5 and four-tranche control

**NO_PROMOTION.** 7/14 canonical development gates passed. Selected: `ca5_macro_film_k12`.
The preregistered selection rule chose an eligible arm; this is not a gate pass. Failed canonical gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`, `sharpe_10bp`, `sharpe_5bp`.
Authority remains `OBSERVE`. The run made zero sealed looks and contained no crypto observations.

[Preregistration as executed](https://github.com/proompteng/lab/blob/eee83bfff15eaed01fbbd0d672d20dfd46889042/services/bayn/research/experiments/preregistrations/alpha61.json) · [Receipt](receipt.json) · [Ontology proposal](ontology-delta.json)

The review uses 138 stocks, 23 non-traded ETF conditioning series, original-period SEC Company Facts and the exact registered ALPHA-50 phase path. A realized-return branch is trained for reconstruction only. The policy sees the same-day characteristics and trailing data. It rolls four 10-session books and reprojects the average on the decision close. All refits end at least 20 sessions after the last label.

## Phase-pooled development costs

Each path is the mean of 10 independently executed next-open portfolios, not the mean of their Sharpes.

| Arm                         |   Fee |    Sharpe | Volatility | Full traded NAV / year |
| --------------------------- | ----: | --------: | ---------: | ---------------------: |
| `ca5_conv_control_k8`       |  0 bp | +0.767780 |  +0.039076 |              +4.611264 |
| `ca5_conv_control_k8`       |  2 bp | +0.744182 |  +0.039077 |              +4.611375 |
| `ca5_conv_control_k8`       |  5 bp | +0.708784 |  +0.039079 |              +4.611542 |
| `ca5_conv_control_k8`       | 10 bp | +0.649787 |  +0.039081 |              +4.611822 |
| `ca5_conv_control_k8`       | 15 bp | +0.590788 |  +0.039084 |              +4.612103 |
| `ca5_macro_film_k12`        |  0 bp | +0.789502 |  +0.033543 |              +3.353532 |
| `ca5_macro_film_k12`        |  2 bp | +0.769510 |  +0.033544 |              +3.353603 |
| `ca5_macro_film_k12`        |  5 bp | +0.739520 |  +0.033545 |              +3.353711 |
| `ca5_macro_film_k12`        | 10 bp | +0.689535 |  +0.033546 |              +3.353891 |
| `ca5_macro_film_k12`        | 15 bp | +0.639546 |  +0.033547 |              +3.354071 |
| `ca5_orthogonal_complement` |  0 bp | +0.605452 |  +0.038502 |              +3.983917 |
| `ca5_orthogonal_complement` |  2 bp | +0.584752 |  +0.038503 |              +3.984002 |
| `ca5_orthogonal_complement` |  5 bp | +0.553702 |  +0.038505 |              +3.984131 |
| `ca5_orthogonal_complement` | 10 bp | +0.501953 |  +0.038508 |              +3.984348 |
| `ca5_orthogonal_complement` | 15 bp | +0.450204 |  +0.038511 |              +3.984565 |

## Disconfirmation

5 bp pooled correlations: B0 **+0.017173**, Macro V3 **+0.172101**, ALPHA-50 **+0.466218**.
The canonical PBO was +0.050000 and DSR was +0.931066.

| Cost  | 20-fold pooled PBO | Pooled DSR | Positive folds |
| ----- | -----------------: | ---------: | -------------: |
| 10 bp |          +0.000000 |  +0.926860 |           100% |
| 5 bp  |          +0.000000 |  +0.941910 |           100% |

The canonical price probes passed 23/23. The original filing/macro/peer feature probes passed: **True**.
Canonical economic gates survived 0/11 sector removals.
Recursive discovery for the selected arm: `REJECT_CAPACITY`.
Stationary bootstrap, all sector results and projection maxima are retained in the private GPU receipt.

## Matched MetaAllocator shadow

| Added sleeves       | Annual log-growth lift vs B0 + Macro V3 |
| ------------------- | --------------------------------------: |
| ALPHA-50            |                            +9.217892 bp |
| ALPHA-61            |                            +2.872472 bp |
| ALPHA-50 + ALPHA-61 |                           +12.109277 bp |

ALPHA-61 increment over ALPHA-50: **+2.891386 bp/year**.

The supplemental replay keeps the same 5% aggregate experimental cap when it includes ALPHA-58.
With ALPHA-50 and ALPHA-58 already present, ALPHA-61 adds **-5.458761 bp/year**. The three sleeves' lift vs the control is +16.673887 bp/year.

## Compute and private evidence

Google Colab `NVIDIA L4`, `torch.bfloat16`: 1622.443 s synchronized CUDA training.
Total worker: 1983.018 s. Peak allocator memory: 951,922,176 bytes.
Parameter counts: 2,047,098, 2,585,940, 2,047,098. Calibrated seconds/update: 0.07133, 0.08273, 0.07135.
CuDNN BF16 Tensor Core convolution kernels were observed, but median whole-GPU utilization was 22% (10th percentile 20%, 196 samples). The run met the training duration but did not saturate the GPU.
Execution SHA: `eee83bfff15eaed01fbbd0d672d20dfd46889042`. Published source SHA: `eee83bfff15eaed01fbbd0d672d20dfd46889042` (same Git tree).
Checkpoint summary SHA-256: `b38b6e8e424ace4e80358d294caeed3a16ff85d3c2a4bfc4ea9cf2aba47ebc48`.

- [Canonical evaluation](s3://agents-artifacts/bayn-research-results/ALPHA-61/26eb891b700293118317b1c67e743c4a1fcfc4951e4bca6ccd995a960dfea472.json)
- [LZMA result archive](s3://agents-artifacts/bayn-research-experiments/alpha61/bf0da4198cd3e1434208ef1d73093b35da2e4b9f3c02e3bc479be08eec9749eb.result.zip)
- [Private artifact index](s3://agents-artifacts/bayn-research-results/ALPHA-61/935518a01d269cd78af75a25a162681e846d3fb4827691fc04b26dc56363a861.artifact-index.json)

The 154,563-byte LZMA archive downloaded in 10.564 seconds. Every uploaded object passed SHA-256 readback. An independent runtime listing confirmed that the owned Colab lease was gone after cleanup.

## Reproduce

Use the executed source commit above, then run from `services/bayn` with the approved credentials:

```sh
umask 077
export PYTHONPATH=research/src OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
bun --no-install research/scripts/alpha14-inputs.ts alpha54 "$W/market.json.gz"
python3 -m bayn_research.experiments.run_alpha57 fetch-facts "$W/facts"
python3 -m bayn_research.experiments.alpha61_run prepare "$W/market.json.gz" "$W/facts" "$W/inputs"
formal() { python3 -m bayn_research.experiments.alpha61_formal "$@"; }
formal register "$W/registry"
python3 -m bayn_research.experiments.alpha61_run gpu "$W/inputs" "$W/cuda"
formal evaluate "$W/market.json.gz" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

## CUDA Graph throughput repeat

The graph repeat did not replace the primary study. It used the same three arms, ten seeds per arm, development panel,
projection and canonical gates. Its source was `4edb7a81582083e5717ed2df31df3aa07d2c3e54`. It executed 39,900
optimizer updates and reproduced each arm's independent captured-state reset bit for bit.

Colab `Tesla T4` sampled FP16 Tensor Core convolutions and GEMMs. Synchronized training took
1745.246 seconds; timed training samples showed 100% median whole-GPU
utilization and 79.2% at the 10th percentile (173 samples). This met the preregistered
sustained-use criterion. The samples do not measure occupancy of the tensor pipeline separately. The change in
accelerator and dtype makes the L4/T4 comparison unsuitable for isolating a CUDA Graph speedup.

**The repeat failed strict causality.** All 23 canonical future-price prefix probes differed, so no arm qualified for
selection. The following top-Sharpe arm statistics are diagnostics and do not qualify ALPHA-61 for promotion.

| Canonical gates |    Pooled Sharpe (5 / 10 / 15 bp) | 5 bp volatility | Traded NAV/year |
| --------------: | --------------------------------: | --------------: | --------------: |
|            7/14 | +1.091946 / +1.012591 / +0.933231 |       3.130770% |        4.971460 |

5 bp pooled correlations to B0, Macro V3 and ALPHA-50: +0.015728, +0.161024 and
+0.486956. Canonical PBO/DSR: 0.150000/0.975993; 5 bp pooled
PBO/DSR: 0.100000/0.980732.
Matched shadow lift: +5.243512 bp/year standalone, +14.447475 with ALPHA-50,
and +5.229583 incremental over ALPHA-50 alone.

The 151,229-byte archive downloaded in 10.514 seconds and passed SHA-256 readback.
The owned T4 session and runtime were deleted; an independent listing confirmed the runtime was gone.

- [CUDA Graph canonical receipt](s3://agents-artifacts/bayn-research-results/ALPHA-61/ad2e1fb72d596be2debadbf3cd38e9523506b8ea77a1d2c9a85a9367ca7bf32a.json)
- [CUDA Graph private artifact index](s3://agents-artifacts/bayn-research-results/ALPHA-61/6a9e2748627d045f5700da02182dfdb5def94a32650a8214c0be2b3830e8a0de.artifact-index.json)

## Frozen-inference CUDA Graph repeat

The final repeat met the compute requirement and passed all 23 unchanged future-price prefix
checks. Every arm passed a frozen-checkpoint preflight and reproduced its optimizer reset
bit for bit. The source-level filing, macro and ALPHA-50 probes also passed. Each inference
convolution computes one dot product per output date using only that date's causal window.
No tolerance was added to the prefix checks.

Colab `NVIDIA L4` executed BF16 Tensor Core kernels. Synchronized training took
1,677.452 seconds across 91,620 optimizer updates.
Median and 10th-percentile whole-GPU utilization were both 100%
over 171 timed samples. This met the preregistered sustained-use criterion; it
does not measure tensor pipeline occupancy separately. Total worker time was 2,040.732
seconds and peak allocated GPU memory was 1,840,897,536 bytes. The arms had
2,047,098, 2,585,940 and 2,047,098 parameters. Maximum sector net was 0.15 to roundoff,
and maximum absolute Macro V3 beta residual was 6.38e-16.

**NO_PROMOTION.** The 12-factor macro-FiLM arm passed 8/14 canonical development
gates. Failures: `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`, `sharpe_10bp`, `sharpe_5bp`.

|   Fee | Phase-pooled Sharpe | Annual volatility | Full traded NAV/year |
| ----: | ------------------: | ----------------: | -------------------: |
|  0 bp |           +1.191190 |         3.623850% |             7.388772 |
|  2 bp |           +1.150404 |         3.624055% |             7.389007 |
|  5 bp |           +1.089227 |         3.624366% |             7.389360 |
| 10 bp |           +0.987275 |         3.624892% |             7.389950 |
| 15 bp |           +0.885333 |         3.625428% |             7.390542 |

At 5 bp the pooled correlations to B0, Macro V3 and ALPHA-50 were +0.019297,
+0.070781 and +0.360778. Canonical PBO/DSR: 0.200000/0.984539.
Across 20 refitted splits, the pooled PBO/DSR pairs were 0.100000/0.989579 at 5 bp and
0.150000/0.980936 at 10 bp. The economic gates survived
1/11 sector exclusions. Recursive discovery: `REJECT_CAPACITY`.

Matched shadow lift was +6.584038 bp/year alone and +15.799218 paired
with ALPHA-50 (+6.581326 incremental over ALPHA-50). Adding ALPHA-61
alongside both ALPHA-50 and ALPHA-58 reduced matched shadow lift by
3.002488 bp/year under the same aggregate cap.
The first L4 run remains the primary economic observation. The study made no sealed look and stays in `OBSERVE`.

The 162,970-byte LZMA result downloaded in 10.519 seconds and passed SHA-256
readback. The worker's session and runtime were deleted, and an independent runtime listing confirmed cleanup.

- [Executed frozen-inference preregistration](https://github.com/proompteng/lab/blob/551d73752cc86b679ed2b8ac3b196d76e61530fa/services/bayn/research/experiments/preregistrations/alpha61.json)
- [Frozen-inference canonical receipt](s3://agents-artifacts/bayn-research-results/ALPHA-61/b5369e31c2e2b5cedc7a895a7727b05fcfb2049de3e16c06b06ce998c1bdba03.json)
- [Frozen-inference result ZIP](s3://agents-artifacts/bayn-research-experiments/alpha61/b85dcbecde7d3418d7b7e8bf30335db9746e18b58279a44d71ae416efd26eae3.result.zip)
- [Frozen-inference private artifact index](s3://agents-artifacts/bayn-research-results/ALPHA-61/aee11bd4b19ef11b34a9f7e398b6507b5a15b1238b4ffbcad3ddc292673b2cd5.artifact-index.json)
