# ALPHA-37: Adversarial SDF and exact-turnover Kelly

**Development only.** The preregistered primary was `sdf_gan_kelly-15bp-r21_deadband`. Recursive Discovery returned `REJECT_CAPACITY`. The adversarial model did not improve meaningfully on its matched Kelly-only control, and the 2.5% paired shadow stake reduced compound growth. Sealed looks were zero. No live capital authority changed.

## Inputs and method

The [preregistration](alpha37-preregistration.md) predates scoring and was committed at `a19b3c617b3cbb39af8e2c96bd055aa4d3f30731`. The study ran `319142d1b65400a2fb18aa96edaae3e6ab22fb33`.

The archived daily panel covers 2,012 sessions from January 4, 2016 through December 29, 2023 and all 138 pinned US stocks. The stock-sector map is retrospective. Eight ETFs are conditioning inputs, not positions. No crypto entered the fitted panel. SEC Company Facts were admitted only as filed and became usable after one complete subsequent session. Missing filings provided no rank. The packet contains 307,937 admitted vintages. The four fundamental features contain 265,288, 266,991, 158,237, 245,851 finite stock-session values in registered order.

The five-seed expanding model used a 63-session recurrent state and an exact full-L1 target-change penalty, calendar-day borrow and net log wealth. The adversarial arm additionally priced eight conditional test portfolios. Constraints apply to targets, not to holdings after price drift. The optimization uses a target-to-target opening-return proxy. Canonical replay charges drifted share fills at the next open and defers the whole pending order on missing quotes.

## Canonical development evaluation

| Fee per side (bp) | Net Sharpe |  CAGR | Max drawdown | Annual one-way turnover |
| ----------------: | ---------: | ----: | -----------: | ----------------------: |
|                 0 |     0.6914 | 0.42% |        1.50% |                   1.14× |
|                 2 |     0.6163 | 0.37% |        1.60% |                   1.14× |
|                 5 |     0.5033 | 0.31% |        1.75% |                   1.14× |
|                10 |     0.3150 | 0.19% |        2.00% |                   1.14× |
|                15 |     0.1290 | 0.08% |        2.25% |                   1.14× |

The matched Kelly-only control had 5 bp Sharpe 0.503262 and 10 bp Sharpe 0.314830. The corresponding adversarial Sharpes were 0.503261 and 0.315026.

The 5 bp correlations were 0.0032 to B0 and 0.1161 to Macro V3. Both correlation gates passed. The two net Sharpe gates, PBO, DSR, the positive-fold fraction and all four portfolio stresses did not pass. All 12 trials and all 20 CPCV worlds remained in the family. Early folds without a trainable past window stay in cash. An undefined fold Sharpe does not become zero PBO.

| Fee per side (bp) |  CPCV PBO |    DSR | Positive test folds | White p | Hansen SPA p |
| ----------------: | --------: | -----: | ------------------: | ------: | -----------: |
|                 5 | undefined | 0.4035 |               13/20 |  0.9158 |       1.0000 |
|                10 | undefined | 0.3122 |               10/20 |  0.9292 |       1.0000 |

The bootstrap resampled the whole family and both fees on the same 20,000 stationary paths. Its loss differential is the log-return increment from a fixed 2.5% research stake funded from the 50/50 incumbent book. It is not the adaptive formal shadow allocation.

| Stress                  | 5 bp net Sharpe | 10 bp net Sharpe |
| ----------------------- | --------------: | ---------------: |
| `ex_top_1`              |          0.5139 |           0.3242 |
| `inverse_vol_20`        |          0.6253 |           0.4158 |
| `one_day_execution_lag` |          0.4834 |           0.2961 |
| `phase_average`         |          0.4729 |           0.2634 |

The unchanged evaluator rebuilt all 23 perturbed prefixes bit for bit. The maximum absolute daily return difference between the CUDA and canonical opening replays was 4.44e-16. The canonical receipt's legacy compute label describes the host execution audit; the bound CUDA receipt records where fitting, CPCV replay and the bootstrap ran.

## Formal paired compounding

Recursive Discovery consumed all 12 borrow-net return paths before execution fees and applied its own cost and capacity gates. The median out-of-sample Sharpe was −1.3522 after those costs. Deflated Sharpe, including the serial-correlation adjustment, rounded to zero. Incremental log growth was below the hurdle, and the estimated capacity ceiling was zero at the $250,000 diagnostic target.

The exact Meta-Allocator comparison supplies already-net returns, 2.5% simulated funding, no added execution fee and zero cash carry. The incumbents use virtual ownership because their holdings overlap. This does not model a deployable consolidated inventory.

| Fee (bp) | Exact wealth ratio, with / without | Annualized marginal log growth (bp) | Funded sessions |
| -------: | ---------------------------------- | ----------------------------------: | --------------: |
|        5 | `118847337627/118880607471`        |                            -0.35057 |            1359 |
|       10 | `118819771433/118880607471`        |                            -0.64111 |            1359 |

Formal PBO uses the Recursive Discovery CLI's cost-adjusted full-path matrix. It is not a substitute for the undefined canonical PBO.

## CUDA and artifact verification

The 60-minute scoped lease used `NVIDIA L4` with 23,659,151,360 bytes of VRAM, PyTorch `2.14.1+cu130` and CUDA `13.0`. The optimizer and bootstrap took 1,487.21 CUDA-event seconds. The detached worker ran for 1,665.24 wall-clock seconds and completed 5,195 individual seed fits. The pre-score timing rule selected 12 updates per fit. Short status cells observed that worker every 60 seconds. No CPU fit fallback ran. Session and runtime deletions were acknowledged and the scoped inventory returned `[]`.

Across the target paths, maximum gross was 37.737%, maximum diagonal variance share was 9.9999914%, and maximum absolute dollar, sector and beta exposures were 2.8e-17, 1.4e-17 and 2.8e-17 of NAV.

Primary five-seed checkpoint SHA-256: `90e4812866e849a177e483b9eea78b7b631adb7ac8df6d938d3fa96cb5916bdd`. The replayed checkpoint matched the last refit's actual targets bit for bit. The CUDA archive contains all twelve final five-seed ensembles. All published objects passed SHA-256 readback.

| Artifact                                                                                                                                                                      | Verified SHA-256                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [canonical.json](s3://agents-artifacts/bayn-research-results/ALPHA-37/16892a4ecfc3dda33e60073b5f2e16738c997c96b609fa78290f12c287703721.json)                                  | `16892a4ecfc3dda33e60073b5f2e16738c997c96b609fa78290f12c287703721` |
| [evidence.zip](s3://agents-artifacts/bayn-research-experiments/alpha37/0fc979c21f8887eb990efefefc130b1d3a04f4eb6cd6ec32e8304255e57555ec.evidence.zip)                         | `0fc979c21f8887eb990efefefc130b1d3a04f4eb6cd6ec32e8304255e57555ec` |
| [formal-summary.json](s3://agents-artifacts/bayn-research-experiments/alpha37/6d4540a8921dd096897b0fdcab4af6b3e41111f8851e9d61e38c7de473506d8c.formal-summary.json)           | `6d4540a8921dd096897b0fdcab4af6b3e41111f8851e9d61e38c7de473506d8c` |
| [input.json](s3://agents-artifacts/bayn-research-experiments/alpha37/1ab378f187b7bf5912bb64fde9920e7d06d4de2a95eb9f9dc24d864db9a16a75.input.json)                             | `1ab378f187b7bf5912bb64fde9920e7d06d4de2a95eb9f9dc24d864db9a16a75` |
| [recursive-discovery.json](s3://agents-artifacts/bayn-research-experiments/alpha37/c16ca409e7433e8b456afbad1472e9661af133157194f21509112cb2742173af.recursive-discovery.json) | `c16ca409e7433e8b456afbad1472e9661af133157194f21509112cb2742173af` |
| [registry.json](s3://agents-artifacts/bayn-research-experiments/alpha37/2951c165f77885ac13301dbe688a14d668fd258157cd28e8a6c3e2ed4aaa0cbc.registry.json)                       | `2951c165f77885ac13301dbe688a14d668fd258157cd28e8a6c3e2ed4aaa0cbc` |
| [shadow-10-with.json](s3://agents-artifacts/bayn-research-experiments/alpha37/4b1f38b7b57e75018edb0b88935a73c44e291fef79a96ed3e29df7e13af5d222.shadow-10-with.json)           | `4b1f38b7b57e75018edb0b88935a73c44e291fef79a96ed3e29df7e13af5d222` |
| [shadow-10-without.json](s3://agents-artifacts/bayn-research-experiments/alpha37/f387cce1977452e69f58e808ad4d1843cc6b389cec45b00460f1f2fc927d9567.shadow-10-without.json)     | `f387cce1977452e69f58e808ad4d1843cc6b389cec45b00460f1f2fc927d9567` |
| [shadow-5-with.json](s3://agents-artifacts/bayn-research-experiments/alpha37/b7a1f1553fb40a863d4009527f18a9d5eb2d08c166ce063ec92dbe49115b5455.shadow-5-with.json)             | `b7a1f1553fb40a863d4009527f18a9d5eb2d08c166ce063ec92dbe49115b5455` |
| [shadow-5-without.json](s3://agents-artifacts/bayn-research-experiments/alpha37/b29d8e1f0b63bfb4024130e44bdfe895f3e254020b915c06a7d9fb1748589210.shadow-5-without.json)       | `b29d8e1f0b63bfb4024130e44bdfe895f3e254020b915c06a7d9fb1748589210` |
| [transport.json](s3://agents-artifacts/bayn-research-experiments/alpha37/17aff787f47ab09bb0a3d9d77572cbc111c3db7afc96d27c87a02f638d72453d.transport.json)                     | `17aff787f47ab09bb0a3d9d77572cbc111c3db7afc96d27c87a02f638d72453d` |

## Reproduce

Use the registered dev pack and the pinned SIP sector map, as described in [ALPHA-26's reproduction notes](alpha26-gpu-xbrl-multifactor.md). Work in a new private directory. The ALPHA-37 study modules have no command that opens a sealed tape.

```sh
study() { uv run --directory services/bayn/research python -m bayn_research.experiments.run_alpha37 "$@"; }
formal() { uv run --directory services/bayn/research --extra gpu python -m bayn_research.experiments.alpha37_formal "$@"; }
study prepare "$PACK" "$SECTORS" "$WORK/sec" "$WORK"
formal register "$WORK"
study gpu "$WORK" --a100-first
formal formal "$WORK"
formal upload "$WORK"
```
