# ALPHA-53: Width-24 score ensembles and 60-session tranches

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed `res_tug_xbrl:K6` primary earned **+1.057 / +0.975 / +0.893 phase-pooled Sharpe at 5 / 10 / 15 bp**. It traded **5.415× full NAV per year**, compared with 17.588× for its matched K1 control and 6.949× for ALPHA-50's K4 primary. Canonical development gates: **6/14 passed**. The matched MetaAllocator shadow changed annualized log growth by **+5.413 bp**. Recursive discovery returned `REJECT_CAPACITY`.

[Preregistration](../preregistrations/alpha53.json) · [Bound receipt](../receipts/alpha53-width24-k6-gpu.json) · [Ontology proposal](alpha53-ontology-delta.json)

## Development results

ALPHA-46 widened bands and added a second turnover penalty; its development run did not clear the gates. ALPHA-53 instead changes the post-training hold and preserves ALPHA-50's single-charge objective and structural controls. The longer hold improved the matched K1 book, but the combined upgrade did not retain the ALPHA-50 primary's performance.

Against the same-bank K1 control, K6 reduced traded notional by 69.21% and changed net Sharpe by +0.278 at 5 bp and +0.459 at 10 bp. Against ALPHA-50's K4, turnover changed by -22.07% and Sharpe changed by -0.471 / -0.447 at 5 / 10 bp. The within-run K1/K6 comparison isolates the holding rule. The comparison to ALPHA-50 changes width, seed count and the hold together, so it cannot estimate an isolated variance reduction from adding seeds.

The preregistered turnover target was 4.5–5.0× (missed). Sharpe fell 0.082 per 5 bp between 5 and 10 bp (target below 0.08: missed). Phase-pooled PBO was 0.150 / 0.100 at 5 / 10 bp (target at most 0.05 at both: missed). These are research targets, not replacements for the inherited development gates.

| Cost (bp) | Phase-pooled Sharpe | Pooled PBO | Pooled DSR | Positive pooled splits | Canonical Sharpe | Canonical PBO | Canonical DSR | Positive canonical splits |
| --------: | ------------------: | ---------: | ---------: | ---------------------: | ---------------: | ------------: | ------------: | ------------------------: |
|         5 |              +1.057 |      0.150 |      0.927 |                    85% |           +0.989 |         0.400 |         0.914 |                       85% |
|        10 |              +0.975 |      0.100 |      0.875 |                    85% |           +0.907 |         0.350 |         0.881 |                       85% |

The pooled statistic uses the mean of independently replayed **daily net returns** over all ten offsets, not the mean of their Sharpes. Pooled 5 bp correlations were +0.014 to B0 and -0.011 to Macro V3. Canonical phase-zero correlations were +0.011 / -0.015.

Phase pooling kept PBO below the inherited 0.25 ceiling, but it did not restore ALPHA-50's 0.000 PBO. The table counts the in-sample winners and their below-median out-of-sample ranks across the twenty splits.

| Cost (bp) | In-sample winners                                                                                        | Below the out-of-sample median                    |
| --------: | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
|         5 | `xbrl_only:K6` 7, `res_xbrl:K6` 6, `res_tug_xbrl:K6` 4, `res_only:K6` 1, `res_tug:K6` 1, `res_xbrl:K1` 1 | `res_tug:K6` 1, `res_xbrl:K1` 1, `xbrl_only:K6` 1 |
|        10 | `xbrl_only:K6` 8, `res_xbrl:K6` 6, `res_tug_xbrl:K6` 5, `res_only:K6` 1                                  | `xbrl_only:K6` 2                                  |

### All preregistered arms

The 0 bp column still charges 50 bp/year calendar-day short borrow. Turnover counts the full annual traded notional across offsets.

| Arm               | Sharpe 0 bp | Sharpe 2 bp | Sharpe 5 bp | Sharpe 10 bp | Sharpe 15 bp | Vol at 5 bp | Traded NAV/year | Mean target gross | Recursive verdict |
| ----------------- | ----------: | ----------: | ----------: | -----------: | -----------: | ----------: | --------------: | ----------------: | ----------------- |
| `res_only:K1`     |      +0.629 |      +0.522 |      +0.362 |       +0.094 |       -0.173 |       3.53% |         18.879× |           100.00% | `REJECT_CAPACITY` |
| `res_only:K6`     |      +0.624 |      +0.591 |      +0.541 |       +0.458 |       +0.375 |       3.50% |          5.812× |           100.00% | `REJECT_CAPACITY` |
| `tug_only:K1`     |      +0.921 |      +0.810 |      +0.645 |       +0.369 |       +0.094 |       3.57% |         19.680× |           100.00% | `REJECT_CAPACITY` |
| `tug_only:K6`     |      +0.925 |      +0.889 |      +0.835 |       +0.744 |       +0.654 |       3.60% |          6.512× |           100.00% | `REJECT_CAPACITY` |
| `xbrl_only:K1`    |      +0.199 |      +0.163 |      +0.108 |       +0.018 |       -0.072 |       3.71% |          6.710× |           100.00% | `REJECT_CAPACITY` |
| `xbrl_only:K6`    |      +0.376 |      +0.351 |      +0.314 |       +0.253 |       +0.191 |       3.84% |          4.726× |           100.00% | `REJECT_CAPACITY` |
| `res_tug:K1`      |      +0.818 |      +0.707 |      +0.539 |       +0.260 |       -0.019 |       3.40% |         18.973× |           100.00% | `REJECT_CAPACITY` |
| `res_tug:K6`      |      +0.835 |      +0.801 |      +0.751 |       +0.666 |       +0.581 |       3.37% |          5.722× |           100.00% | `REJECT_CAPACITY` |
| `res_xbrl:K1`     |      +0.879 |      +0.779 |      +0.629 |       +0.379 |       +0.129 |       3.39% |         16.978× |           100.00% | `REJECT_CAPACITY` |
| `res_xbrl:K6`     |      +1.026 |      +0.993 |      +0.943 |       +0.861 |       +0.779 |       3.33% |          5.490× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K1` |      +1.042 |      +0.937 |      +0.779 |       +0.516 |       +0.253 |       3.34% |         17.588× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K6` |      +1.139 |      +1.106 |      +1.057 |       +0.975 |       +0.893 |       3.30% |          5.415× |           100.00% | `REJECT_CAPACITY` |

## Canonical and formal gates

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         +0.914 |          +0.833 | Fail |
| `inverse_vol_20`        |         +1.023 |          +0.903 | Fail |
| `one_day_execution_lag` |         +0.943 |          +0.861 | Fail |
| `phase_average`         |         +1.057 |          +0.975 | Fail |

Canonical gates passed: `rho_B0`, `rho_MacroV3`, `distinct_trials`, `positive_folds`, `marginal_sharpe_lift`, `causality`. Failed: `sharpe_5bp`, `sharpe_10bp`, `pbo`, `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`. Canonical eligibility to **request** a separately approved sealed run: `false`. No sealed evaluation was requested or opened.

Additional study gates passed: `all_phases_executable`, `distinct_phase_pooled_paths`, `native_bitwise_price_and_filing_prefix`, `native_complete_folds`, `phase_pooled_orthogonal`, `phase_pooled_pbo`, `phase_pooled_positive_folds`, `phase_pooled_sharpe_10bp`, `positive_shadow_marginal_log_growth`. Failed: `phase_pooled_dsr`, `phase_pooled_sharpe_5bp`, `prospective_e_bh`.

The unchanged recursive discovery CLI scored the twelve-arm cohort under a separate capacity and cost model. The fixed primary's rejection reasons were:

- CPCV/PBO failed (pbo=0.600, medianOosSharpe=-0.2034)
- DSR/HAC failed (dsr=0.000, hacDsr=0.000, trials=12)
- Incremental log-growth below hurdle (-0.000522 < 0.00005)
- Insufficient marginal portfolio log-growth (deltaG=0.00e+0, ortho=false)
- Capacity exhausted at targetAumUsd=250000 (ceiling=0)

The registered cohort uses retrospective development dates. It does not provide prospective e-BH evidence or capital authority. The unchanged shadow CLI matched B0, Macro V3, SHY carry and all review dates between treatment and control. It allocated to the experimental sleeve in 1456/1457 sessions. The +5.413 bp/year shadow lift was below ALPHA-50's +9.218 bp/year. The shadow lift and the recursive results test different models.

## Execution, causality and bootstrap

CUDA scored 12 arms × 10 native execution phases × 20 CPCV splits. The six-group, three-test-group design used a 20-session purge and 5-session embargo. Native completeness was `true`; the split matrices had at least 65 train and 72 test fills across all arms, phases and both costs. The 555-session warmup (2016-01-04 to 2018-03-16) used 27 fully quoted mature intervals. Review ran from 2018-03-19 to 2023-12-29 (1,457 sessions).

The unchanged canonical evaluator deferred the entire pending rebalance when an opening quote was missing, including the RTX merger gap. Phase-zero CUDA and canonical returns, turnover and borrow agreed across all arms to within 4.44e-16; stale holding counts matched. It passed 23/23 fresh price-prefix probes. Native price/SPY and original-filing probes passed 21/21 and 21/21 bitwise prefix checks, respectively. The filing perturbation started at 2021-02-08; the replay waited one full session after filing. Each filing probe changed 60 accounting-dependent paths and left the price-only paths unchanged.

Max target gross was 100.00%; max forecast annual volatility was 10.00%; max diagonal variance share was 10.00%. Sector/beta basis error was at most 6.72e-17; the max unavailable-name weight was 0.

The 20,000 synchronized CUDA stationary bootstrap draws used mean block length 20. Each source block wrapped within its contiguous segment. Both tests compared daily log growth of a 25% candidate sleeve plus 75% equal-weight B0/Macro V3 against the reference alone. Full-review and split bootstrap results at 5 and 10 bp are in the private receipt.

| Full-review bootstrap family | White Reality Check p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ---------------------------- | -------------------------------: | ----------------------: |
| 12 phase-pooled arms         |                0.74206 / 0.78746 |       0.73966 / 1.00000 |
| 120 native paths             |                0.76291 / 0.80416 |       0.75736 / 0.80051 |

The 5 bp paired annual log-growth 95% interval was [-0.92%, +1.06%]. The 10 bp interval was [-0.98%, +0.99%]. Both intervals include zero; the bootstrap does not establish positive lift.

## Compute and evidence

The [source and preregistration](https://github.com/proompteng/lab/tree/937c0af43698e6492b05e56e02ebf6b6723381d0/services/bayn/research) and the 12-member retrospective cohort were registered before scoring. ALPHA-53 used the identical ALPHA-50 daily data and equity/XBRL panel hashes. The panel contains 138 registered SP100 U.S. equities, SPY and SHY references, and no crypto observations.

Both price experts fit 10 fixed seeds at width 24, with risk features, no macro mask, a 15 bp trainable band initialization and no second penalty. The three-signal book standardized seed scores before pooling and used signed power 2.0, the exact 11 GICS sector and SPY beta nullspace, unit gross subject to the 10% forecast volatility ceiling, and the 0.098 / 32 diagonal-risk repair. There was no execution deadband.

The eligible ladder was tried in priority order. Google Colab allocated a **Tesla T4** (`T4/SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`). The detached worker took 145.259 seconds after panel admission, including the independent canonical evaluator. The lease was 60 minutes and input chunks were 180 KiB. The runtime and session were deleted after receipt readback, and runtime inventory was empty. No CPU training or CUDA-scoring fallback ran. The canonical replay was the independent accounting oracle.

- Daily archive: `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`
- Equity and original-filing panel: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`
- Worker result ZIP: `b30f20b624d3cd5b98101ed6cdb2c4ce62a65efda193e8696ad9b2f9ee599cdc`
- Private S3 index: `s3://agents-artifacts/bayn-research-results/ALPHA-53/192aef1fcecd7faf5446350bc70f96b6d3cfb222b7450ee265d06e159e6e72bd.artifact-index.json`

The index and every listed object passed SHA-256 readback. It binds the CUDA receipt, canonical evaluation, fold and phase matrices, 20-policy checkpoint, progress log, teardown receipt, formal cohort and CLI inputs/outputs. No packs, weights or raw logs are checked into Git.

| Private evidence         | Verified SHA-256                                                   |
| ------------------------ | ------------------------------------------------------------------ |
| CUDA receipt             | `24c7dcc99c1ac24b5d166c39bb93aff0cccbac0c0225df97ccdb03f21513f332` |
| Canonical evaluation     | `967bb375f33f1cf24ee16c63da3ebca434e5fb4af2d7ac8b35e07a2ee0344406` |
| Phase and fold matrices  | `e71d48dc192c9d876a1765dc293458ce83f810d6b083ef973fcba2e7b5e86514` |
| Twenty-policy checkpoint | `2f154b662484fc77870b3d162ec21871fd22173157a2ac474e2637e78dc7a72a` |
| Lease and cleanup        | `9060d0be0c5b6e6e95a1a0af05bf27e11fa1b0a89b0820ced9f47ddb393a7154` |
| Formal CLI archive       | `59d13058851e26739693d733f040a51f7ff5e6f77679f2e2a8952ff6f714ea1a` |
| Preregistration          | `6fd97727311f56486b40543f33930a87bf161b94628782fb779b9cf3ee8ee411` |

Auto Ontology readback showed ALPHA-42, ALPHA-44, ALPHA-46, ALPHA-49 and ALPHA-50 remained `NO_PROMOTION`. The ALPHA-53 delta is for review; it was not applied to the live catalog. This AgentRun did not expose the optional Bayn audit database writer, so the experiment is recorded in the checked-in ledger rather than in a new live database row.

## Reproduction

Use the existing archive, Colab and private artifact identities. The source must be committed before the launcher will score it. Keep the work directory private.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }

research bayn-playground context --format json
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(jq -er .path "$W/pack.json")
study run_alpha53 fetch-facts "$W/facts"
study run_alpha53 prepare "$PACK" "$W/facts" "$W/panel"
study alpha53_formal register "$W/registry"
study run_alpha53 gpu "$W/panel" "$W/cuda"
study alpha53_formal evaluate "$PACK" "$W/panel" "$W/cuda" "$W/registry" "$W/formal"
study alpha53_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

The worker invokes unchanged `bayn-playground evaluate --defer-unquoted`. The formal command invokes unchanged `services/bayn/tools/run-recursive-discovery.ts` for the twelve-arm family and `services/bayn/tools/run-meta-allocator-shadow.ts` for matched control and treatment. Neither needs the sealed tape.
