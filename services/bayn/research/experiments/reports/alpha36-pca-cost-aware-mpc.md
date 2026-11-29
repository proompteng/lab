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
