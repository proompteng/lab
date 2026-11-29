# ALPHA-45: Separate residual, tug, and XBRL experts with one execution deadband

**Decision: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed `res_tug_xbrl/R21_2tranche_deadband_20bp` primary measured **-0.172** Sharpe at 5 bp and **-0.245** at 10 bp. It traded 2.05× NAV per year, and its matched MetaAllocator shadow changed annualized log growth by **-3.849 bp**.

The configuration reduced trading friction but did not preserve the price signal. The primary lost 0.073 Sharpe from 0 to 5 bp, versus 0.223 for ALPHA-42's residual control, yet started at -0.099 before trading fees. All three residual-only controls were negative at 0 bp. This is not a cadence-only comparison: the low-turnover trials also change the fitted objective, input mask, and execution rule.

One live Google Colab **NVIDIA RTX PRO 6000 Blackwell Server Edition** (`G4/SHAPE_STANDARD`) ran all 12 fixed arms, five seeds plus their ensemble, 20 CPCV splits, and all 21/21/42 native phase offsets. The detached worker took 108.0 seconds after input transfer, with Torch `2.14.1+cu130` and CUDA `13.0`. The lease was 60 minutes and the transfer used 180 KiB chunks. The launcher verified the returned ZIP bytes, deleted the owned session and runtime, and confirmed an empty scoped runtime list.

## Development gates

| Gate                            |        Measured | Required                             |
| ------------------------------- | --------------: | ------------------------------------ |
| Sharpe at 5 bp                  |          -0.172 | ≥ 1.10                               |
| Sharpe at 10 bp                 |          -0.245 | ≥ 0.90 study; ≥ 1.00 canonical       |
| Canonical CPCV PBO at 5 / 10 bp |   0.200 / 0.100 | ≤ 0.25 study; < 0.25 canonical       |
| DSR at 5 / 10 bp                |   0.043 / 0.025 | ≥ 0.95                               |
| Correlation vs B0 / Macro V3    | -0.007 / +0.084 | each absolute value < 0.20           |
| Annual traded notional          |           2.05× | 2–5×                                 |
| Price-shock prefixes            |   bitwise equal | exact                                |
| Filing-shock prefixes           |   bitwise equal | exact and accounting suffix responds |
| Formal shadow lift              |  -3.849 bp/year | > 0                                  |

Canonical failed gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `marginal_sharpe_lift`, `one_day_execution_lag`, `phase_average`, `positive_folds`, `sharpe_10bp`, `sharpe_5bp`. The native CUDA CPCV PBO was 0.250 / 0.250 at 5 / 10 bp. Both CPCV replays had complete folds; the canonical primary had positive Sharpe in 8/20 splits at both fees. The smallest execution count across any test split, native phase, mix, and seed or ensemble was **6**.

All 69 price and 69 filing schedule-level prefix checks passed across mixes and seeds. The future filing shocks changed the accounting-containing paths after release without changing either price-only path.

Native target constraints: **pass**. Maximum absolute dollar residual `4.470e-08`, maximum sector/beta basis residual `1.290e-08`, maximum gross `1.00000000`, maximum diagonal variance share `0.09999970`. These refer to submitted targets, not drifted holdings. The exact primary GPU and canonical daily-return replays differed by at most `2.220e-16`.

### Primary stress and inference

| Replay                             | Sharpe at 5 bp | Sharpe at 10 bp | Canonical gate |
| ---------------------------------- | -------------: | --------------: | -------------- |
| `ex_top_1`                         |         -0.184 |          -0.258 | fail           |
| `inverse_vol_20`                   |         -0.224 |          -0.332 | fail           |
| `one_day_execution_lag`            |         -0.140 |          -0.213 | fail           |
| `phase_average` (21/21 executable) |         -0.258 |          -0.348 | fail           |

The synchronized 20,000-draw CUDA bootstrap gave White Reality Check p-values 1.00000 / 1.00000 and Hansen SPA p-values 1.00000 / 1.00000 at 5 / 10 bp. The primary 5 bp phase-averaged Sharpe 95% interval was [-0.931, +0.628].

### All fixed five-seed ensembles

The 0 bp tier still charges 50 bp/year calendar-day short borrow. Turnover is full traded notional, not one-way.

| Arm                                        | SR 0 bp | SR 2 bp | SR 5 bp | SR 10 bp | SR 15 bp | Native phase average SR 5 / 10 bp | Turnover at 5 bp |
| ------------------------------------------ | ------: | ------: | ------: | -------: | -------: | --------------------------------: | ---------------: |
| `res_only/R21_deadband_25bp`               |  -0.536 |  -0.578 |  -0.640 |   -0.744 |   -0.846 |                   -0.554 / -0.655 |            3.44× |
| `res_tug/R21_deadband_25bp`                |  -0.100 |  -0.132 |  -0.179 |   -0.257 |   -0.336 |                   -0.270 / -0.350 |            2.24× |
| `res_tug_xbrl/R21_deadband_25bp`           |  +0.017 |  -0.009 |  -0.047 |   -0.112 |   -0.176 |                   -0.020 / -0.086 |            1.80× |
| `equal_3expert/R21_deadband_25bp`          |  +0.088 |  +0.062 |  +0.024 |   -0.040 |   -0.103 |                   +0.065 / +0.003 |            1.74× |
| `res_only/R21_2tranche_deadband_20bp`      |  -0.811 |  -0.854 |  -0.918 |   -1.024 |   -1.129 |                   -0.815 / -0.924 |            3.08× |
| `res_tug/R21_2tranche_deadband_20bp`       |  -0.448 |  -0.484 |  -0.539 |   -0.630 |   -0.720 |                   -0.625 / -0.717 |            2.46× |
| `res_tug_xbrl/R21_2tranche_deadband_20bp`  |  -0.099 |  -0.128 |  -0.172 |   -0.245 |   -0.318 |                   -0.165 / -0.241 |            2.05× |
| `equal_3expert/R21_2tranche_deadband_20bp` |  -0.043 |  -0.072 |  -0.116 |   -0.190 |   -0.264 |                   -0.015 / -0.086 |            2.12× |
| `res_only/R42_2tranche_deadband_15bp`      |  -0.247 |  -0.295 |  -0.367 |   -0.486 |   -0.604 |                   -0.328 / -0.460 |            3.54× |
| `res_tug/R42_2tranche_deadband_15bp`       |  -0.173 |  -0.211 |  -0.269 |   -0.365 |   -0.459 |                   -0.444 / -0.548 |            2.60× |
| `res_tug_xbrl/R42_2tranche_deadband_15bp`  |  +0.148 |  +0.120 |  +0.077 |   +0.006 |   -0.065 |                   +0.027 / -0.054 |            2.00× |
| `equal_3expert/R42_2tranche_deadband_15bp` |  +0.255 |  +0.229 |  +0.191 |   +0.127 |   +0.064 |                   +0.079 / +0.008 |            1.88× |

The fixed XBRL-containing mix beat its price-only counterpart at 5 bp in all three schedules. The best nominal arm was the equal-weight R42 ensemble (+0.191 at 5 bp; +0.127 at 10 bp). Its 5 bp Sharpe fell to +0.079 across native phases. No arm met the economic gates, and this comparison does not isolate XBRL's standalone contribution: the price weights also differ.

### Formal compounding

Recursive discovery evaluated all 12 members of the preregistered retrospective cohort. The primary formal verdict was `REJECT_CAPACITY`, with no prospective selector e-value. Its PBO of 0.600 comes from the recursive CLI's separate capacity-adjusted return matrix, not the canonical masked refits. The matched shadow replays used the same 1,457 dates and SHY carry series. Treatment allocated to the candidate on 1,456 sessions and reduced cumulative log growth by 0.002225. Neither CLI grants capital authority.

## Method and data boundary

[ALPHA-42](alpha42-overnight-intraday-diffkelly-gpu.md) found that its separate residual and tug policy arms outperformed the joint macro/risk model, but the ten-session cadence consumed much of their gross Sharpe. [ALPHA-43](alpha43-development.md) reduced turnover with overlapping tranches but changed breadth and dropped exact sector neutrality. ALPHA-45 tests execution netting without those changes. It retains continuous allocations across the registered 138-name roster.

- Residual and tug experts use disjoint ALPHA-42 features and separate CUDA model parameters per schedule and seed. Neither learns from risk features, XBRL, or ETF macro states. SPY supplies only the structural residual/hedge factor, and SHY is used only as defensive carry in the formal shadow replay. Volatility used for sizing is not a learned predictor.
- The accounting expert uses the ALPHA-35 original-accession principle and the ALPHA-43 implementation of quarterly GP/A, ROA, OCF/A, negative Sloan accruals, and seasonal SUE in ROA. A fact must match the issuer, original periodic accession, filing date, and report-end date. The later of the filed and accepted dates controls the release; one full following session must pass. Each score averages its available centered sector ranks if at least two factors exist. There are no fitted accounting parameters.
- Each expert aim is projected into the eligible 11-sector and SPY beta nullspace, then scaled toward 10% annualized volatility subject to 100% gross and a 10% diagonal variance share per name. The five-seed mean is taken before the fixed expert mix. The shared execution deadband thresholds discretionary changes once; forced hedge or risk changes can still trade. The gross and diagonal risk limits can take priority over the 10% volatility target.
- Two-tranche arms average the newest and previous tranche aims before a single rebalance. Before the second slot, the missing tranche is cash. The deadband anchors on prior submitted intent; the replay separately defers the whole pending order if a held or intended name is unquoted. It never partially fills or fabricates a quote for RTX.
- The review uses the 1,457 sessions from 2018-03-19 to 2023-12-29 after a 555-session warmup. The 20 purged CPCV splits use six groups, three test groups, a 20-session purge and a five-session embargo. Each training interval must be fully quoted, mature, and inside the fit mask. Expert training differentiates daily next-open log growth and Sharpe at 5 and 10 bp, adding a 2× fee penalty, with calendar-day short borrow at 50 bp/year.
- Native phase averages independently rebuild tranche/deadband state at every origin and average daily **net returns**, not Sharpe ratios. The unchanged canonical evaluator separately runs its standard offset-mask phase stress. The CUDA worker calls the same evaluator as `bayn-playground evaluate --defer-unquoted` on an authenticated stock-only calendar view so the warmup and unused intraday tape are not part of the canonical review.
- White's Reality Check and Hansen's SPA compare all 12 phase-averaged arms using the same 20,000 CUDA stationary draws at both fee tiers. The difference is daily log growth for a fixed 25% sleeve allocation versus the 50/50 B0 and Macro V3 reference. The TypeScript recursive evaluator uses its own execution and capacity model. It cannot turn this retrospective tape into prospective e-BH evidence. The shadow replay uses a separate 2.5% cap and is not a capital grant.

Only the verified archive's stock bars, the two reference ETF series, aligned baseline returns, and cutoff-checked derived XBRL scores were staged for Colab. There are no crypto observations, full SEC filings, raw Company Facts, or sealed prices in the worker packet. Scores and filing shocks were rebuilt from original vintages on Galactic; neural fitting, native replay, and stationary resampling require CUDA.

## Reproduce

From the repository root, use the standard Bayn runner, the authorized Galactic archive identity, and one authorized Colab lease. Set `WORK` to a new private directory. Use absolute paths; `PACK` is the content-addressed path returned by the dev-pack command.

```sh
bayn() { uv run --directory services/bayn/research "$@"; }
bayn bayn-playground context --format json
bayn bayn-playground dev-pack
bayn python -m bayn_research.experiments.run_alpha45 fetch-accounting "$WORK/xbrl"
bayn python -m bayn_research.experiments.run_alpha45 prepare "$PACK" "$WORK/xbrl" "$WORK/inputs"
bayn python -m bayn_research.experiments.alpha45_formal register "$WORK/registry"
bayn python -m bayn_research.experiments.run_alpha45 colab "$WORK/inputs" "$WORK/registry" "$WORK/cuda"
bayn python -m bayn_research.experiments.alpha45_formal evaluate \
  "$PACK" "$WORK/inputs" "$WORK/cuda" "$WORK/registry" "$WORK/formal"
bayn python -m bayn_research.experiments.alpha45_formal publish \
  "$WORK/cuda" "$WORK/registry" "$WORK/formal" "$WORK/artifacts.json"
```

The [preregistration](../preregistrations/alpha45.json) fixes all schedules, mixes, seeds, the primary trial, and the data and statistical gates. The launcher verifies the committed study source and cohort, uses 180 KiB chunks, and polls the same detached worker once a minute. It deletes the owned session and runtime before validating and publishing evidence.

## Evidence bindings

- Scoring revision: `9ec72a811a1ab93728f004224307a3244937b243`.
- Worker source bundle SHA-256: `0f5d61c10ba18586011b16fb479c5c85b04488638d50c7005b75022a865cb129`.
- Dev-pack manifest SHA-256: `6ec8e7d2c24cdc55df69116d35a5eb25eb18501cb3964a880a89cac2e05d2990`.
- Derived panel and filing shock SHA-256: `98dd1f6810cbae433cf0812944ed9758c54b0448267ccaa97614d3bddba552e2`.
- Original-vintage issuer packet digest: `01a7dd499c39f35d5718d7e081b17585d0457364873c4ec1dc10def56e98a60d`.
- Preregistration SHA-256: `243330a599c1ffd293aed2bc5727c0aee97ec0695077e631e7bb0faf92fcbf18`.
- Formal cohort digest: `8cabd1a1616f4bb3b138734bf11b4f68a8c717767091cfdae36e6dbfdef0586c`.

Each private object below was read back and checked against its full SHA-256:

- binding.json: `s3://agents-artifacts/bayn-research-results/ALPHA-45/683f2fe7677559242898f1f63c94c5979bcf5f6b41dbdede1092a7e78fd3a4ea.binding.json`
- canonical: `s3://agents-artifacts/bayn-research-results/ALPHA-45/bdf98d1050ee3458cdfe2002b106610e49ea44aa294f0e41da67f3467b80936b.json`
- checkpoint.npz: `s3://agents-artifacts/bayn-research-results/ALPHA-45/ba8d3a00a3a33d3ab72169ac431e029025a7059c09f98876f1e43dcc3dcb8734.checkpoint.npz`
- formal: `s3://agents-artifacts/bayn-research-results/ALPHA-45/bd1ad945f379ae6718639d0a65f20f6ca00f408bc3da5397fac90d3af521c2c5.formal.json.gz`
- gpu.json: `s3://agents-artifacts/bayn-research-results/ALPHA-45/20987cfc41f271828893b7df96e707fd99b2c2ee8e3b14d6285ed0f9bcf2a084.gpu.json`
- progress.log: `s3://agents-artifacts/bayn-research-results/ALPHA-45/c6621dc38fdeeb20b05fd99ce86bae83288b70c9827ca7d84cf9ab7807eb2636.progress.log`
- returns.npz: `s3://agents-artifacts/bayn-research-results/ALPHA-45/11e21a61b549aefd3496e8052fb3866f6653750121c02a4a441c6f456bbd2131.returns.npz`
- transport.json: `s3://agents-artifacts/bayn-research-results/ALPHA-45/133df3f91e110e545e07dd53b2795ea3bc2a17f279f1528f4bccbab8711d4c68.transport.json`

The [ontology delta](alpha45-ontology-delta.json) is a schema-validated proposal. It does not change the live catalog.
