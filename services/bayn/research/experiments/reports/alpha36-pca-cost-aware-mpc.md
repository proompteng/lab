# ALPHA-36: transaction-cost-aware residual PCA

## Canonical development verdict: no promotion

The fixed primary reduced annual all-legs turnover to 40.76 times NAV at 5 bp, versus
76.46 for [ALPHA-29](https://github.com/proompteng/lab/pull/16666). It missed the registered 6–15 range
and remained negative net of costs. The shadow candidate lowered terminal log wealth by 57.21 basis points.
The canonical replay returned `NO_PROMOTION`. The CPU replay and formal checks do not substitute for the
separate CUDA evidence below. No sealed evaluation, broker action, or capital authority was used.

The [fixed preregistration](alpha36-preregistration.md) was hashed before scoring:
`c4541c45b9763887c15668406051a6bba37953c3a5b755310790d72903e5fde6`. The strategy source is committed at
`409afa1cc96443fb915696486818d8938d32a7c0`. The registered archive pack is
`4c08eae389d1ceb47a67134c8fbd7fb4c832b0701ed75ae64add84111466590a`. The study passes only the 138 U.S.
stocks' open and close marks, the aligned incumbent returns, and the 2,012 development dates ending
2023-12-29 into the candidate program. No crypto or ETF marks enter that program. The tape and thresholds
are retrospective rather than point-in-time membership evidence.

### Fixed primary: K3, 10 bp ADMM, five-session cadence

| One-way cost | Annualized Sharpe |   CAGR | Max drawdown |
| -----------: | ----------------: | -----: | -----------: |
|         0 bp |             0.090 |  0.31% |       11.99% |
|         2 bp |            -0.082 | -0.50% |       14.72% |
|         5 bp |            -0.340 | -1.71% |       19.75% |
|        10 bp |            -0.766 | -3.69% |       30.49% |
|        15 bp |            -1.185 | -5.64% |       39.99% |

All fee tiers include 50 bp annual short borrow. Turnover uses total traded notional divided by
pre-fee NAV, times 252, not half-L1 turnover. This distinction puts ALPHA-29's 38.23 one-way and 76.46
all-legs figures on the same scale.

The canonical evaluator evaluated all 12 preregistered paths with 20 purged CPCV folds and passed all 23 fresh
rebuilds for bitwise causal prefixes, including one probe per fold. The paths were distinct, but fold 0 had
undefined out-of-sample Sharpe for the primary; the evaluator therefore left complete-family PBO undefined
at both 5 and 10 bp rather than omitting any trial or fold. DSR was 0.01579 and 0.000016 respectively, with
2 of 20 positive primary test folds at each cost. At 5 bp, the primary's correlations were −0.00772 with B0
and +0.02114 with Macro V3. A fixed 25% candidate share in the canonical comparison lowered Sharpe by 0.136.

| Canonical stress      | Sharpe at 5 bp | Sharpe at 10 bp |
| --------------------- | -------------: | --------------: |
| Exclude top name: SPG |         −0.262 |          −0.688 |
| Inverse volatility    |         −0.468 |          −0.926 |
| One-day execution lag |         −0.220 |          −0.645 |
| Five-phase average    |         −0.339 |          −0.846 |

The exact canonical replay is identified by the following private S3 URI:
`s3://agents-artifacts/bayn-research-results/ALPHA-36/0c937ceba911803982992162cf6909ef529849f31bde24cba461235928ce5ce2.json`.
Its SHA-256 matched on signed readback; anonymous HEAD was denied. The evaluator's separate machine
preregistration digest was `d155f64037889d2cb8fbecd3c1dfd8fac2eae1dea80296fbb66cd91c27f4d50d`.
Orders with a missing mark defer in full to the next fully quoted open. The verified panel has no usable
RTX open on the four consecutive sessions from 2020-03-31 through 2020-04-03.

The maximum primary target dollar imbalance was `6.67e-14`; the maximum diagonal variance share was
8.59%. Those are target constraints, not claims about a drifted book. A feasible unchanged target has an
exact no-trade certificate when every cumulative marginal gain is within the L1 cost. Rolling neutrality
can make the prior target infeasible and force turnover even when the expected reversion is small.

The per-name relative variance-share constraint is nonconvex. The controller enforces it through a convex
inner restriction in volatility coordinates. The largest primary three-stage primal-to-dual gap bound
was 24.71 bp in the development preflight. The bound is not the measured objective loss, but it does not
certify that all first actions are numerically near the convex optimum. This run also does not certify
the global optimum of the original nonconvex constraint.

On the first 640 development dates, the intact 12-arm CPU batch and a standalone primary build produced
bitwise-identical primary targets and events. Shocked prices in the last 35 dates changed later targets
without changing the earlier target or event bytes. This check matches the canonical evaluator's batch
shapes and supplements the full canonical causality checks without claiming CUDA parity.

### Formal checks

Recursive Discovery returned `REJECT_CAPACITY` under the retrospective-only candidate manifest.
All 12 rebuilt return paths matched the canonical target hashes. The discovery runner uses its own
modeled slippage and impact, so this verdict does not replace the canonical five-cost replay.

Both formal shadow runs used the same dated streams, incumbent weights, fees and risk policy. The
treatment differed only by admitting a simulated capped candidate on 2017-03-08. It received nonzero
weight on 1,461 sessions, never exceeded 2.5%, and ended retired. The exact terminal wealth ratio
was `118202411243/118880607471`. Its natural log is
`-0.00572118645670630957382331599516134069219184400`. This is the treatment-minus-control
effect, not the difference between the treatment and the static equal-weight incumbent mix.

| Evidence                        | Private S3 object                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Formal Recursive Discovery      | `s3://agents-artifacts/bayn-research-experiments/alpha36/f20b5fc57fa62f5551e9dc83dde68f04f36377e775382f9b7bca50548dfe44f6.json`    |
| Shadow without admission        | `s3://agents-artifacts/bayn-research-experiments/alpha36/d1b650a4a8b4251a6e38d7554399989755b1b8833ba853fb79ff8340558503e7.json.gz` |
| Shadow with admission           | `s3://agents-artifacts/bayn-research-experiments/alpha36/75b94a7edb370164a98e22151eaeb0277984e5c02516f784b56c50ac5655bc34.json.gz` |
| Canonical formal binding        | `s3://agents-artifacts/bayn-research-experiments/alpha36/fed37486f705d5949ab73c2861e08d174763c41ec9e0520d565bea05068d1e07.json`    |
| CPU batch-shape causality audit | `s3://agents-artifacts/bayn-research-experiments/alpha36/b3ffd02ad623fd4b4743bea2ca4e739cefa0fb15d012c4a661b7478235e8edaa.json`    |

All five artifacts matched their SHA-256 keys on signed readback. Anonymous HEAD requests were denied.
The [ontology delta](alpha36-ontology-delta.json) is a review proposal, not a live update. The Agents
memory gateway did not advertise the optional `record_research_experiment` tool.

### Initial live result: computation verified, checkpoint export incomplete

One Colab high-memory **Tesla T4** completed the full 2,012-session, 138-stock, 12-arm sweep, all 20
CPCV folds, all 11 leave-one-sector-out replays, and 20,000 stationary bootstrap draws. Summed CUDA-event
time was **2,460.431879 seconds** with PyTorch `2.14.1+cu130` and CUDA `13.0`. On the fixed 640-session
benchmark, CUDA took 33.592042 seconds versus 51.389447 seconds with two CPU threads (**1.529810×**).
The maximum weight and OU-gap differences were `2.7608402543e-11` and `1.5216161664e-12`. CPU/CUDA
trade-event parity and the bitwise CUDA prefix test passed in that benchmark.

No arm reached the 6–15× annual turnover target: the minimum at 5 bp was 30.33×. Even the best observed
Sharpe was negative at both 5 bp (−0.191) and 10 bp (−0.610). These family maxima do not replace the
registered primary. The White Reality Check and Hansen consistent SPA tests found no significant gain:

| Benchmark                           | White Reality Check p | Hansen consistent SPA p |
| ----------------------------------- | --------------------: | ----------------------: |
| 5 bp versus cash                    |              0.879506 |                1.000000 |
| 10 bp versus cash                   |              0.995350 |                1.000000 |
| 5 bp, 25% funded versus incumbents  |              0.971601 |                1.000000 |
| 10 bp, 25% funded versus incumbents |              0.997400 |                1.000000 |

The exact GPU statistics matched the worker's SHA-256 and a subsequent signed private S3 readback:
`s3://agents-artifacts/bayn-research-experiments/alpha36/541e216a707146be9111b09815ab27d8880fabfe9687e5517ec92d000e333191.json`.
A notebook RPC failed during the transfer of the 667,143-byte checkpoint, so the checkpoint and full
CPU/CUDA fold-path comparison were not recovered from this lease. Cleanup left an independently verified
empty runtime inventory. The partial transport receipt records the declared checkpoint digest without
claiming a readback:
`s3://agents-artifacts/bayn-research-experiments/alpha36/1010bc309bed614ecf3867312426d997a3ce11806cff1cf91f67fe136a222658.json`.

### Live Colab CUDA

One leased `SHAPE_STANDARD` Colab runtime ran the entire sweep on
**NVIDIA L4** (PyTorch `2.14.1+cu130`, CUDA `13.0`). The single detached worker
processed 2,012 sessions, 12 registered arms, 20 CPCV folds,
and 11 independently rebuilt sector omissions before the
20,000-draw bootstrap. Summed CUDA event intervals were **1378.004754 s**,
including 0.883385 s for bootstrap inference.
The 60-minute lease used six upload chunks of up to 184,320 bytes, a five-second pause, 50-second
status polls, and five checkpoint reads of up to 144,000 bytes. The transport receipt records
`runtimes_after_cleanup == []`, independently confirmed by a new runtime listing.

The matched 640-session, 12-arm sample used 2 CPU threads:
CPU 54.639319 s, CUDA 19.696151 s,
**2.774111×** CPU/GPU. Maximum absolute weight and OU-gap differences were
`2.36245944e-11` and `4.02633482e-12`.
CPU/GPU event masks matched exactly. The full CUDA return paths at 5 and 10 bp matched the
verified CPU formal inputs with maximum absolute daily-return difference
`8.77080630e-11`. A fresh future-bar
shock from 2018-05-30 left the prior CUDA targets and events bitwise identical.

The CUDA walk included the registered primary warm-start sensitivity seeds 36037 and 36053 in
every fold and computed finite K3, K5, and K10 PCA factors. Complete-family CUDA CPCV PBO was
undefined at both 5 and 10 bp.

| Registered arm            | Sharpe 0 bp |   2 bp |   5 bp |  10 bp |  15 bp | 5 bp turnover/yr | Sharpe/bp from 5 to 10 |
| ------------------------- | ----------: | -----: | -----: | -----: | -----: | ---------------: | ---------------------: |
| `k3-l1_admm_kappa10bp-r1` |      -0.052 | -0.357 | -0.813 | -1.569 | -2.320 |            74.30 |               -0.15130 |
| `k3-l1_admm_kappa10bp-r5` |       0.090 | -0.082 | -0.340 | -0.766 | -1.185 |            40.76 |               -0.08529 |
| `k3-l1_admm_kappa20bp-r1` |       0.166 | -0.034 | -0.333 | -0.831 | -1.327 |            45.88 |               -0.09958 |
| `k3-l1_admm_kappa20bp-r5` |       0.175 |  0.018 | -0.218 | -0.610 | -0.995 |            36.43 |               -0.07828 |
| `k3-gp_aim_deadband-r1`   |      -0.028 | -0.369 | -0.878 | -1.723 | -2.562 |            52.10 |               -0.16907 |
| `k3-gp_aim_deadband-r5`   |       0.170 | -0.036 | -0.344 | -0.852 | -1.348 |            30.33 |               -0.10167 |
| `k5-l1_admm_kappa10bp-r1` |       0.198 | -0.115 | -0.585 | -1.367 | -2.143 |            72.15 |               -0.15624 |
| `k5-l1_admm_kappa10bp-r5` |       0.254 |  0.069 | -0.209 | -0.668 | -1.118 |            40.80 |               -0.09185 |
| `k5-l1_admm_kappa20bp-r1` |       0.152 | -0.051 | -0.355 | -0.861 | -1.366 |            43.68 |               -0.10124 |
| `k5-l1_admm_kappa20bp-r5` |       0.201 |  0.035 | -0.215 | -0.628 | -1.034 |            36.20 |               -0.08262 |
| `k5-gp_aim_deadband-r1`   |       0.135 | -0.219 | -0.750 | -1.631 | -2.505 |            51.13 |               -0.17623 |
| `k5-gp_aim_deadband-r5`   |       0.368 |  0.144 | -0.191 | -0.743 | -1.278 |            30.37 |               -0.11037 |

The frontier above is descriptive; the primary was fixed before scoring. The full GPU receipt also
contains turnover for every fee and arm, along with per-arm fit and solver diagnostics.

| Sector omitted and model rebuilt | Primary Sharpe at 5 bp | At 10 bp |
| -------------------------------- | ---------------------: | -------: |
| XLB                              |                 -0.348 |   -0.775 |
| XLC                              |                 -0.231 |   -0.655 |
| XLE                              |                 -0.285 |   -0.718 |
| XLF                              |                 -0.147 |   -0.565 |
| XLI                              |                 -0.126 |   -0.528 |
| XLK                              |                 -0.473 |   -0.867 |
| XLP                              |                 -0.279 |   -0.697 |
| XLRE                             |                 -0.137 |   -0.544 |
| XLU                              |                 -0.009 |   -0.437 |
| XLV                              |                 -0.074 |   -0.467 |
| XLY                              |                 -0.251 |   -0.673 |

Paired stationary bootstrap: mean block length 10 sessions,
seed 36029. The return contrasts are in net log growth and are development-only.

| Benchmark                     | White Reality Check p | Hansen consistent SPA p |
| ----------------------------- | --------------------: | ----------------------: |
| 5bp vs cash                   |              0.882806 |                1.000000 |
| 10bp vs cash                  |              0.995250 |                1.000000 |
| 5bp 25% funded vs incumbents  |              0.971451 |                1.000000 |
| 10bp 25% funded vs incumbents |              0.997300 |                1.000000 |

Across the main and CPCV target paths, the maximum absolute dollar, market-beta, and orthogonalized
factor exposures were `1.01453568e-13`, `9.51530521e-14`, and `1.05948236e-14`, respectively.
Maximum gross was `1.0000000000000004` and maximum per-name diagonal variance share was 9.986978%.
The worst finite convex duality-gap bound across those paths was 69.36 bp. These are target
constraints and solver diagnostics, not drifted exposures or proof of the original nonconvex optimum.

| Live evidence               | Private S3 object                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| GPU statistics and timing   | `s3://agents-artifacts/bayn-research-experiments/alpha36/9904fa87bad896c241137a307dd144c964fe0f914cbd03c9b5812f26a5c55638.json` |
| GPU checkpoint              | `s3://agents-artifacts/bayn-research-experiments/alpha36/d0723a076675e255e6911daea874d3cc189d6dbb95b459741e621f690dfd5e8f.npz`  |
| Colab transport and cleanup | `s3://agents-artifacts/bayn-research-experiments/alpha36/e0477f0e132ad9c4a8d964555a8f529e095da43d514847d932553f6c83b2ce0e.json` |
| Formal CPU/CUDA binding     | `s3://agents-artifacts/bayn-research-experiments/alpha36/7792a25b8971298147a6fa3836fc1b467ffd3570d3b49d1f2566819323432f13.json` |
| Readback evidence index     | `s3://agents-artifacts/bayn-research-results/ALPHA-36/6204e1cac8219da07a060f808a23a7b535b857310edb74c6aa8c714cf0c80aff.json`    |

All live artifacts matched their SHA-256 keys on signed readback, and anonymous readback was denied.

### Reproduction

Use the registered dev pack directory returned by `bayn-playground dev-pack`. From the checkout root:

```bash
R="$PWD/services/bayn/research"
W="$(mktemp -d)"
research() { uv run --directory "$R" --extra gpu "$@"; }
research python -m bayn_research.experiments.run_alpha36 prepare "$PACK" "$W/panel.npz"
read -r -a symbols <<< "$(research python -c 'from bayn_research.experiments.alpha36_pca import SYMBOLS; print(" ".join(SYMBOLS))')"
hypothesis="$(research python -c 'from bayn_research.experiments.alpha36_pca import HYPOTHESIS; print(HYPOTHESIS)')"
research bayn-playground evaluate --pack "$PACK" --strategy "$R/scripts/alpha36-strategy.py" \
  --selected k3-l1_admm_kappa10bp-r5 --symbols "${symbols[@]}" --experiment-id ALPHA-36 \
  --hypothesis "$hypothesis" --cpcv-test-groups 3 --defer-unquoted --output "$W/canonical.json"
research python -m bayn_research.experiments.run_alpha36 colab "$W/panel.npz" "$W/gpu"
research python -m bayn_research.experiments.alpha36_formal \
  "$W/panel.npz" "$W/canonical.json" "$W/formal" --gpu "$W/gpu"
```

Use the already authorized Colab identity. Request high-memory A100 first, then standard A100, L4, or T4.
The launcher waits 180 seconds between allocation attempts.
It sends the verified development payload in 180 KiB chunks and starts one detached CUDA worker in the
single allocated runtime. Small status cells every 50 seconds avoid relying on one long notebook request.
If kernel startup returns an opaque tool error, it retries the same session ID on the allocated GPU before
releasing the lease.
It probes the largest intact result response before starting the worker. It stages the verified GPU statistics
first, then reads the exact checkpoint. The final output directory is published only after both files and the
runtime cleanup are verified. This tool does not fall back to CPU.
Keep weights, checkpoints, and raw tool results out of Git.
