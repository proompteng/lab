# ALPHA-52: Soft-sparse conviction on the ALPHA-50 CUDA grid

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed `res_tug_xbrl:K4` raised annualized realized volatility from **3.27% to 3.87%** at 5 bp on the same development panel, below the 5–6.5% target. Net CAGR was **5.05%**, versus **5.07%** for ALPHA-50. Full traded NAV rose from **6.949× to 10.305× per year**, exceeding the 2–8× target. The matched MetaAllocator shadow returned **+9.197 bp/year**, effectively unchanged from **+9.218 bp/year**. Concentration did not improve net growth or preserve ALPHA-50's pooled zero PBO.

[Preregistration](../preregistrations/alpha52.json) · [Bound receipt](../receipts/alpha52-soft-sparse-concentration-gpu.json) · [Ontology proposal](alpha52-ontology-delta.json) · [ALPHA-50 comparison](alpha50-champion-structural-ktranche-gpu.md)

## Development results

| Cost (bp) | Pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive splits | Canonical Sharpe | Canonical PBO | Canonical DSR | Canonical positive splits |
| --------: | ------------: | ---------: | ---------: | ---------------------: | ---------------: | ------------: | ------------: | ------------------------: |
|         5 |        +1.294 |      0.200 |    0.95555 |                    85% |           +1.210 |         0.200 |       0.94977 |                       95% |
|        10 |        +1.160 |      0.250 |    0.91086 |                    80% |           +1.082 |         0.250 |       0.89786 |                       85% |

Pooled PBO met its inclusive 0.25 limit, but phase-zero PBO did not meet the stricter canonical gate at 10 bp. Pooled DSR missed its 10 bp gate. The 5 bp primary correlations were +0.027 to B0 and +0.058 to Macro V3 after pooling. Pooled 15 bp Sharpe was +1.027.

Sharpe is calculated from the mean daily return of ten independently traded offsets, not the mean of their Sharpes. The 0 bp tier still charges borrow. Turnover averages full traded notional across offsets.

| Arm               | 0 bp Sharpe | 2 bp Sharpe | 5 bp Sharpe | 10 bp Sharpe | 15 bp Sharpe | Vol at 5 bp | Traded NAV/year |
| ----------------- | ----------: | ----------: | ----------: | -----------: | -----------: | ----------: | --------------: |
| `res_only:K1`     |      +0.775 |      +0.649 |      +0.461 |       +0.148 |       -0.164 |       4.25% |         26.585× |
| `res_only:K4`     |      +0.928 |      +0.876 |      +0.797 |       +0.665 |       +0.534 |       3.99% |         10.494× |
| `tug_only:K1`     |      +0.983 |      +0.848 |      +0.645 |       +0.308 |       -0.030 |       4.26% |         28.741× |
| `tug_only:K4`     |      +1.006 |      +0.953 |      +0.874 |       +0.743 |       +0.611 |       4.17% |         10.970× |
| `xbrl_only:K1`    |      +0.143 |      +0.098 |      +0.031 |       -0.081 |       -0.193 |       4.47% |         10.000× |
| `xbrl_only:K4`    |      +0.331 |      +0.299 |      +0.251 |       +0.172 |       +0.092 |       4.48% |          7.113× |
| `res_tug:K1`      |      +1.144 |      +0.998 |      +0.780 |       +0.417 |       +0.053 |       3.86% |         28.032× |
| `res_tug:K4`      |      +1.091 |      +1.033 |      +0.946 |       +0.800 |       +0.655 |       3.66% |         10.632× |
| `res_xbrl:K1`     |      +0.991 |      +0.867 |      +0.682 |       +0.372 |       +0.063 |       4.10% |         25.386× |
| `res_xbrl:K4`     |      +1.179 |      +1.127 |      +1.049 |       +0.918 |       +0.788 |       3.92% |         10.229× |
| `res_tug_xbrl:K1` |      +1.364 |      +1.229 |      +1.028 |       +0.692 |       +0.356 |       3.97% |         26.681× |
| `res_tug_xbrl:K4` |      +1.427 |      +1.374 |      +1.294 |       +1.160 |       +1.027 |       3.87% |         10.305× |

### Concentration and backoff

Every arm used `c=0.85` on all 1,457 full-review decision dates and on all 349,680 arm-date targets across the 20 fold fits. Counts at 0.65, 0.45, 0.25, and 0.0 were all zero. The table distinguishes names above the threshold on the current date from target positions with absolute weights above `1e-12`. Full-review and pooled-fold histograms are in the private formal receipt, with per-fold counts in the archived arrays.

| Signal mix     | Conviction names, p10 / median / p90 | K1 active targets, p10 / median / p90 | K4 active targets, p10 / median / p90 |
| -------------- | -----------------------------------: | ------------------------------------: | ------------------------------------: |
| `res_only`     |                         46 / 52 / 59 |                          45 / 52 / 58 |                          79 / 89 / 98 |
| `tug_only`     |                         50 / 56 / 62 |                          48 / 56 / 61 |                         90 / 98 / 107 |
| `xbrl_only`    |                         68 / 70 / 70 |                          68 / 69 / 70 |                          73 / 84 / 97 |
| `res_tug`      |                         48 / 54 / 60 |                          47 / 53 / 59 |                         84 / 93 / 102 |
| `res_xbrl`     |                         49 / 54 / 59 |                          48 / 53 / 59 |                          79 / 88 / 97 |
| `res_tug_xbrl` |                         47 / 53 / 59 |                          46 / 52 / 58 |                          80 / 89 / 99 |

The primary had 53 median fresh conviction names but 89 active targets after overlap. Across the fold fits those medians were 54 and 97. The 40–60-name premise described the newest tranche, not the held four-tranche book. K4 reduced turnover versus its matched K1 (26.681×), but not enough to offset the turnover increase versus ALPHA-50. This trial does not isolate threshold, exponent, and restricted projection effects from one another.

## Canonical evaluation and causality

Eleven of fourteen canonical gates passed. The failed gates were `pbo`, `dsr`, and `inverse_vol_20`. At 10 bp, phase-zero PBO was 0.250, which does not meet the strict below-0.25 gate. DSR was 0.94977 at 5 bp and 0.89786 at 10 bp, both below 0.95. The evaluator did not qualify the primary to request a sealed run. No other arm replaced it.

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         +1.241 |          +1.108 | Pass |
| `inverse_vol_20`        |         +1.085 |          +0.925 | Fail |
| `one_day_execution_lag` |         +1.239 |          +1.111 | Pass |
| `phase_average`         |         +1.294 |          +1.160 | Pass |

The CUDA replay scored 12 arms × 10 offsets across all 20 purged/embargoed splits. Native `complete_folds` was true; the minimum train and test fill counts were 65 and 72. The canonical verifier matched CUDA phase-zero fold PBO and selected test Sharpe at both costs. Canonical price causality passed 23/23 probes. Independent CUDA rebuilds passed 21/21 bitwise price/SPY and 21/21 original-filing prefix probes. The first perturbed original filings were dated 2021-02-08; each filing shock changed all 60 accounting-dependent phase paths and left price-only paths unchanged.

The next-open CUDA and host accounting paths agreed to approximately 6.66e-16 for net returns and turnover and 2.37e-20 for short borrow, with matching stale holding counts. All ten native offsets executed. The evaluator deferred entire rebalances over the RTX quote gap. Across full and fold fits, maximum decision gross, forecast volatility, and single-name diagonal risk share were 100%, 10%, and 10% respectively (rounding to the caps). The maximum sector/beta basis residual was 4.93e-17, and unavailable names received zero weight. The full-review fit used 27 mature warmup decisions; the ten learned bands ended at 15.65–17.62 bp.

### Stationary bootstrap

The full review and every test split used 20,000 synchronized CUDA stationary draws with a mean block length of 20 sessions. The test compares annualized daily log growth for a 25% sleeve allocation alongside 75% equal-weight B0 and Macro V3 against the incumbent blend alone. Resampled blocks do not cross gaps between test segments.

| Full-review family   | White Reality Check p (5 / 10 bp) | Hansen SPA p (5 / 10 bp) |
| -------------------- | --------------------------------: | -----------------------: |
| 12 phase-pooled arms |                 0.51142 / 0.61112 |        0.49193 / 0.59657 |
| 120 native paths     |                 0.31203 / 0.55362 |        0.34918 / 0.53057 |

The primary's paired 95% annualized log-growth intervals were **[-0.61%, +1.51%] at 5 bp** and **[-0.74%, +1.38%] at 10 bp**. Neither interval excluded zero; neither pooled family test rejected at 0.05. ALPHA-50's 5 bp interval was [-0.53%, +1.44%].

### Formal CLI results

The unchanged recursive discovery CLI returned `REJECT_CAPACITY` for all twelve arms. For the primary, its capacity-adjusted PBO was 0.650, median out-of-sample Sharpe was -0.157, both DSR variants rounded to zero, and both incremental and marginal log-growth checks failed. The estimated capacity ceiling was $0 against the registered $250,000 target. This is a different cost and capacity model from the canonical next-open replay. No prospective e-BH selector evidence was available from the retrospective cohort.

The unchanged MetaAllocator shadow allocated to ALPHA-52 in 1,456 of 1,457 treatment sessions, with matching B0, Macro V3, SHY carry, and review dates in control and treatment. Positive shadow lift did not establish statistical significance. The remaining pooled/formal gates passed except 10 bp pooled DSR and prospective e-BH. No sealed evaluation or authority change followed.

## Compute and evidence

After H100, G4 and both A100 shapes were rejected, Colab assigned **NVIDIA L4** (`L4/SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`). The detached worker took **117.655 seconds** after input admission, including the independent canonical evaluator. Training, native scoring, and bootstrap used CUDA with no CPU fallback; the unchanged host replay served as an accounting cross-check. The run used a 60-minute lease, 35 input chunks of up to 180 KiB, and 60-second worker polls. The readback ZIP passed SHA-256 verification. Both session and runtime were deleted and a separate runtime listing was empty.

Daily archive SHA-256: `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`. Equity and filing panel SHA-256: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`.

Private evidence index: `s3://agents-artifacts/bayn-research-results/ALPHA-52/078434babb47ce04cea0b88e6b8d71d83b3a4e48cc34657e0c56b83aeeb5891f.artifact-index.json`. The index and each of its eight objects passed SHA-256 readback.

| Evidence                              | SHA-256                                                            |
| ------------------------------------- | ------------------------------------------------------------------ |
| CUDA receipt                          | `c1b86a75cb3154ea5fbd6a2bd95353e848097eda048c796d590dd5402c898d66` |
| Canonical evaluation                  | `d0c64ac6e75593a1ee77f23fb4180499ff975239732f56cba74b69561cb2ac96` |
| Phase, concentration, and fold arrays | `e1eeb51a53a09057fe0ba87ebf9e386cf8398b127adbdc1e1bce89fcf5c853e5` |
| Ten-policy checkpoint                 | `ea524ae212a195698b6f87517f5ffd5772c79fb92ee1a71e80f526fd55164e9e` |
| Lease and cleanup                     | `997c4033065deae2cd1f9fe8633ee5ad9949f54f728f7d6dacfe538579d5d402` |
| Formal CLI archive                    | `9fa6d5b2fe142b0ccac7abc7e99dbab55eea45c20e370b56ca289d1de4108530` |
| Preregistration                       | `4b475ac641a4573bc86c670db37d885d6c703e190d3017107548349b1f036755` |

Auto Ontology confirmed the recorded no-promotion outcomes for ALPHA-42, ALPHA-44, ALPHA-48, ALPHA-49, and ALPHA-50. The ALPHA-52 proposal was not applied to the catalog. The optional Bayn database writer was not advertised by the AgentRun gateway; the aggregate experiment record is in Git.

## Reproduction

[The source and protocol](https://github.com/proompteng/lab/tree/dbf0c48456812b93092df34ab0cf2b2dd1eb6add/services/bayn/research) were committed before scoring, and the twelve-member formal cohort was registered before candidate birth. The admitted daily archive and 138-stock original-vintage XBRL panel matched ALPHA-50 byte for byte. Development data span 2016-01-04 through 2023-12-29, with review dates 2018-03-19 through 2023-12-29 after 555 warmup sessions. The Colab bundle included no crypto, SEC NLP, sealed data, or raw intraday prices. The canonical CLI received an AAPL timestamp as a calendar witness.

The rule applies `sign(z) * max(abs(z) - c, 0)^1.5` to the standardized blend of the five-seed residual and tug experts and original-vintage XBRL. It chooses the first feasible threshold in `0.85 → 0.65 → 0.45 → 0.25 → 0.0` with at least 16 available names strictly above it. The sector and SPY-beta projection stays on that support. K4 averages up to four same-phase K1 contributions and reprojects on their still-available support. If needed, it retries the current contribution at a lower threshold without changing older tranches.

Use the existing archive, Colab and private artifact identities. Commit the preregistration before scoring and use a new private work directory:

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground context --format json
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["path"])' "$W/pack.json")
study run_alpha52 fetch-facts "$W/facts"
study run_alpha52 prepare "$PACK" "$W/facts" "$W/inputs"
study alpha52_formal register "$W/registry"
study run_alpha52 gpu "$W/inputs" "$W/cuda"
study alpha52_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha52_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```
