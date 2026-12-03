# ALPHA-57: Causal covariance precision and 40-session training

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed `res_tug_xbrl:K4` primary earned **+0.753351 / +0.608465 phase-pooled Sharpe at 5 / 10 bp** and passed **5/14** unchanged canonical development gates. On the dates shared with ALPHA-50, its 5 bp Sharpe changed by **-0.621227** and its 5 bp turnover changed by **-0.193032× NAV/year**. Adding ALPHA-57 to B0 + Macro V3 + ALPHA-50 changed annualized shadow log growth by **+2.617348 bp**. The joint hypothesis did not pass the registered comparisons.

[Preregistration](../preregistrations/alpha57.json) · [Bound receipt](../receipts/alpha57-ledoit-wolf-precision-h40-gpu.json) · [Ontology proposal](alpha57-ontology-delta.json)

## Full-review results

The independent review covered 2017-01-03 through 2023-12-29 (1,760 sessions). Pooled metrics average daily net returns across ten independently replayed offsets. Phase zero is the unchanged canonical evaluator.

| Fee (bp) | Pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive folds | Canonical Sharpe | Canonical PBO | Canonical DSR | Canonical positive folds |
| -------- | ------------- | ---------- | ---------- | --------------------- | ---------------- | ------------- | ------------- | ------------------------ |
| 5        | +0.753351     | 0.250      | 0.571942   | 90.00%                | +0.778713        | 0.250         | 0.592567      | 90.00%                   |
| 10       | +0.608465     | 0.200      | 0.335940   | 65.00%                | +0.632111        | 0.300         | 0.364863      | 75.00%                   |

At 5 bp, the primary traded **7.169037× NAV/year**, above the 6.95× target. It had `rho_B0 = +0.003281174` and `rho_MacroV3 = +0.026021259`.

Failed canonical gates: `sharpe_5bp`, `sharpe_10bp`, `pbo`, `dsr`, `positive_folds`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`.

Failed study-level gates: `phase_pooled_dsr`, `phase_pooled_pbo`, `phase_pooled_positive_folds`, `phase_pooled_sharpe_10bp`, `phase_pooled_sharpe_5bp`, `prospective_e_bh`.

| Stress                  | Sharpe at 5 bp | Sharpe at 10 bp | Unchanged gate |
| ----------------------- | -------------: | --------------: | -------------- |
| `ex_top_1`              |      +0.603060 |       +0.450930 | fail           |
| `inverse_vol_20`        |      +0.596605 |       +0.411309 | fail           |
| `one_day_execution_lag` |      +0.791236 |       +0.644701 | fail           |
| `phase_average`         |      +0.753351 |       +0.608465 | fail           |

### All 12 preregistered arms

| Arm               | 0 bp Sharpe | 2 bp Sharpe | 5 bp Sharpe | 10 bp Sharpe | 15 bp Sharpe | 5 bp NAV/year | Recursive verdict |
| ----------------- | ----------: | ----------: | ----------: | -----------: | -----------: | ------------: | ----------------- |
| `res_only:K1`     |   +0.712755 |   +0.560114 |   +0.331139 |    -0.050492 |    -0.432084 |     17.618163 | `REJECT_CAPACITY` |
| `res_only:K4`     |   +0.832487 |   +0.771455 |   +0.679897 |    +0.527276 |    +0.374629 |      7.390271 | `REJECT_CAPACITY` |
| `tug_only:K1`     |   -0.037889 |   -0.192524 |   -0.424401 |    -0.810653 |    -1.196618 |     19.283980 | `REJECT_CAPACITY` |
| `tug_only:K4`     |   +0.201439 |   +0.139552 |   +0.046742 |    -0.107890 |    -0.262454 |      8.383828 | `REJECT_CAPACITY` |
| `xbrl_only:K1`    |   +0.044754 |   -0.047051 |   -0.184773 |    -0.414324 |    -0.643852 |      9.677442 | `REJECT_CAPACITY` |
| `xbrl_only:K4`    |   +0.066279 |   +0.010437 |   -0.073328 |    -0.212941 |    -0.352554 |      6.283939 | `REJECT_CAPACITY` |
| `res_tug:K1`      |   +0.454515 |   +0.316265 |   +0.108875 |    -0.236808 |    -0.582510 |     17.410772 | `REJECT_CAPACITY` |
| `res_tug:K4`      |   +0.714045 |   +0.656873 |   +0.571118 |    +0.428198 |    +0.285288 |      7.336343 | `REJECT_CAPACITY` |
| `res_xbrl:K1`     |   +0.940134 |   +0.794433 |   +0.575882 |    +0.211654 |    -0.152501 |     16.322280 | `REJECT_CAPACITY` |
| `res_xbrl:K4`     |   +1.056444 |   +0.994165 |   +0.900731 |    +0.744968 |    +0.589158 |      7.227529 | `REJECT_CAPACITY` |
| `res_tug_xbrl:K1` |   +0.624993 |   +0.489915 |   +0.287301 |    -0.050365 |    -0.387980 |     16.481537 | `REJECT_CAPACITY` |
| `res_tug_xbrl:K4` |   +0.898230 |   +0.840279 |   +0.753351 |    +0.608465 |    +0.463577 |      7.169037 | `REJECT_CAPACITY` |

The zero-fee paths still charge 50 bp/year of short borrow. The 12-arm family remains fixed; no later winner replaces the primary.

## Matched ALPHA-50 comparison

The SHA-256-verified registered ALPHA-50 returns cover 2018-03-19 through 2023-12-29 (1,457 sessions). ALPHA-57 is sliced to the same dates without cash-resetting its running book. Drawdown is then recomputed within this shared interval. Turnover is full traded notional averaged across native phases.

At 5 bp, `rho(ALPHA-57, ALPHA-50) = +0.645075171875`.

| Fee (bp) | Metric          |     ALPHA-50 |     ALPHA-57 | ALPHA-57 minus ALPHA-50 |
| -------- | --------------- | -----------: | -----------: | ----------------------: |
| 5        | Sharpe          | +1.528303301 | +0.907075872 |            -0.621227430 |
| 5        | Max drawdown    |  6.00517993% |  5.42707815% |          -0.57810178 pp |
| 5        | Traded NAV/year |   6.94884741 |   6.75581530 |             -0.19303212 |
| 10       | Sharpe          | +1.422144190 | +0.776803114 |            -0.645341075 |
| 10       | Max drawdown    |  6.21184269% |  5.73368340% |          -0.47815929 pp |
| 10       | Traded NAV/year |   6.94940839 |   6.75635955 |             -0.19304885 |

The matched comparison tests the joint intervention. The checked-in ALPHA-50 used width 12, a different seed set and a 555-session review start. ALPHA-57 uses the requested width 16, seeds 0–4 and review start at session 252. This design does not identify the separate effects of precision, horizon or these training differences.

### Gross share in named clusters

The registered ALPHA-50 artifact contains returns, not targets. The same CUDA worker rebuilt its target book. The maximum absolute error against the registered 5 bp daily series was `0` against a preregistered tolerance of `1e-6`. The comparison cleared that check.

| Cluster        | ALPHA-50 rebuilt |  ALPHA-57 | Change (pp) |
| -------------- | ---------------: | --------: | ----------: |
| beverages      |        1.365665% | 2.555243% |   +1.189578 |
| integrated oil |        3.646271% | 2.375184% |   -1.271087 |
| large banks    |        3.101503% | 3.259258% |   +0.157756 |
| semiconductors |        2.345071% | 1.169334% |   -1.175736 |

The four clusters together lost 1.099489 percentage points of target gross. Exposure moved out of semiconductors and integrated oil and into beverages and large banks.

### MetaAllocator shadow

| Matched shadow book                 | Terminal wealth (micros) | Log-growth lift vs. B0 + Macro V3 (bp/year) |
| ----------------------------------- | -----------------------: | ------------------------------------------: |
| B0 + Macro V3                       |             125952800434 |                                   Reference |
| B0 + Macro V3 + ALPHA-50            |             126625864271 |                                +9.217891814 |
| B0 + Macro V3 + ALPHA-57            |             126145832138 |                                +2.648678364 |
| B0 + Macro V3 + ALPHA-50 + ALPHA-57 |             126817630240 |                               +11.835239747 |

On the common calendar ALPHA-57 added **+2.617347933 bp/year** over B0 + Macro V3 + ALPHA-50. B0, Macro V3, SHY carry, dates and allocator policy are identical across the four runs. Each research overlay has a 2.5% cap under the same 5% aggregate cap. The shadow grants no live capital authority.

On ALPHA-57's full standalone calendar, the three-sleeve lift was **+1.949920487 bp/year**. Recursive discovery returned `REJECT_CAPACITY` for the primary. That capacity result and the shadow test use different cost models. Retrospective trials cannot supply prospective e-BH evidence.

## Causality, training and formal checks

Each review solves the fixed-shrinkage Cholesky system using 126 close-to-close simple returns through the review close. The sample covariance uses divisor 125, a 5% annualized volatility floor, diagonal shrinkage of 0.35 and a 1e-6 ridge. Shrinkage is fixed rather than estimated from the tape. The book then applies ALPHA-50's 11-sector and SPY-beta projection, 0.098/32 diagonal risk-share repair and 100% gross limit with a 10% forecast-volatility ceiling.

The residual and tug networks use the same feature families and two-cost log-growth/Sharpe objective, with width 16, five fixed seeds, a 10-session cadence, no extra cost penalty and a 15 bp initial band. Each admitted training label buys or shorts at the next open and ends at close t+40. Each overlapping tranche is funded independently and pays its opening fee once. The terminal close uses one session of borrow and does not read t+41. Every session in [t, t+40] must be marked in the fold fit mask and the terminal close must be known at refit. Original-vintage XBRL still waits one full session after filing.

All 20 purged/embargoed splits were evaluated with all 120 native paths. The canonical price probes passed **23/23**. On CUDA, price/SPY passed **23/23**, original filings passed **23/23**, and the covariance factors passed **3/3** full-review future-price probes. The shocks changed their intended suffixes and no filing shock changed a price-only path. The first fit used 6 fully marked, quoted H40 labels.

Across full and split fits, max target gross was 100%, max forecast volatility was 5.778246%, and max diagonal risk share was 9.999998%. The max sector/beta basis residual was 4.39e-17. Unavailable stocks had zero target weight. The minimum train and test fill counts were 80 and 87. CUDA and host next-open returns and turnover matched to within 4.45e-16, with whole-rebalance deferral across missing opens.

The paired stationary CUDA bootstrap used 20,000 draws and mean block length 20 at each fee. It compared a 25% candidate allocation plus 75% equal-weight B0/Macro V3 with that benchmark alone. The same procedure ran on each CPCV test split, without wrapping a block across purge gaps.

| Full-review family | White Reality Check p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ------------------ | -------------------------------: | ----------------------: |
| 12 pooled paths    |              0.831308 / 0.884956 |     1.000000 / 1.000000 |
| 120 native paths   |              0.853157 / 0.900755 |     1.000000 / 1.000000 |

Primary paired annual log-lift 95% intervals: **[-0.997751%, +0.552650%] at 5 bp** and **[-1.087806%, +0.464025%] at 10 bp**.

## Compute and evidence

Google Colab **Tesla T4** (`T4/SHAPE_HIGHMEM`, Torch `2.14.1+cu130`, CUDA `13.0`) ran the detached worker and the unchanged canonical evaluator. The worker took 124.859s after panel admission. Upload chunks were 180 KiB and the worker was polled every 60s. No CPU training or GPU-scoring fallback ran. The LZMA result ZIP was **408,036 bytes** and SHA-256 readback took **31.107s**. The runner attempted both session and runtime deletion and verified empty runtime inventory.

Source commit: [`eb0309bb2fbb0bc77b532ffa4946330c38c38865`](https://github.com/proompteng/lab/tree/eb0309bb2fbb0bc77b532ffa4946330c38c38865/services/bayn/research). The admitted export contains 138 stocks and 23 US-listed ETF references for the 2,012 sessions through 2023-12-29. Only SPY and SHY enter the worker as reference series; neither is a target. No crypto or sealed observations enter the payload.

- Equity export SHA-256: `2f49f1527c07171fb9c250273cae74cad6b25edfb581f0a832614f8fb2a30def`
- Equity and original-vintage XBRL panel SHA-256: `58fd5d4bb2ffad5aa75659a99935b9b0cdfe72510dbbb20f2bfe5ae5dcd40cc6`
- Private SHA-256-verified artifact index: `s3://agents-artifacts/bayn-research-results/ALPHA-57/23222e4bd8024ee9c78b1f635485a01d5d6555c885bd3686b6f1bd321335aa8d.artifact-index.json`
- Read-only ALPHA-50 return archive SHA-256: `d86067e5556eb344ef624c0d97eefc046277747b7380fc467cd91170b49f2c6d`
- Private SHA-256-verified ontology proposal: `s3://agents-artifacts/bayn-research-results/ALPHA-57/3ad3ab59dd9feff6b539a6d65d664d6d9a14d10718a5ef586ee1309090876fb1.alpha57-ontology-delta.json`

The index binds the registered input digests, exact CUDA ZIP, arm return arrays and fold scalars, checkpoint, canonical evaluation, native audits, cohort and all matched shadow input/output receipts. It contains no daily position cubes. Git retains the results and a schema-validated Auto Ontology proposal. The run's Auto Ontology gateway is read-only, and the memory gateway does not expose the research database writer. No live catalog or database record was changed.

## Reproduce

Use the authorized archive, artifact store and Colab identities. Keep the scratch directory private. A new run binds the exact checkout commit. The source link above pins the original CUDA workload.

```sh
umask 077
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha54 "$W/market.json.gz")
study run_alpha57 fetch-facts "$W/facts"
study run_alpha57 prepare "$W/market.json.gz" "$W/facts" "$W/inputs"
study alpha57_formal register "$W/registry"
study run_alpha57 gpu "$W/inputs" "$W/cuda"
study alpha57_formal evaluate "$W/market.json.gz" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha57_formal publish "$W/inputs" "$W/cuda" "$W/registry" "$W/formal" "$W/artifact.json"
```
