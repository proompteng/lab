# ALPHA-58: Macro V3-neutral, sector-capped K-tranches

**Verdict: NO_PROMOTION.** The frozen `res_tug_xbrl:K4` primary scored all 729 Galactic holdout sessions. It missed both net Sharpe gates. The turnover-weighted capacity gate passed, but Recursive Discovery returned `REJECT_NEGATIVE_LOG_GROWTH`.

[Preregistration](preregistration.json) · [Bound receipt](receipt.json) · [Historical development ontology proposal](ontology-delta.json)

## Galactic sealed attempt #2

The single authorized scored look covered **2024-01-02 through 2026-11-25**. The exporter preflight passed before the conditional claim of `2024-01-02--2026-11-25.sealed-lock-v2.json` (SHA-256 `854950ca4554561a20bd5dd64a958753796dc78c6970632265073b767eb6b430`). The v2 lock links attempt #1's unchanged lock (`84cc1351540dc95456cf40de3c6709fbd865776bff14c203d70d75b9a938720f`) and its 0 scored sessions. [#16749](https://github.com/proompteng/lab/pull/16749) records that attempt's failure at the Effect config guard, before tape access.

Before inference, the rebuilt 2,012-session development panel (2016-01-04 through 2023-12-29) matched the frozen NPZ digest `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`. This binds dates, all stock/SPY/SHY marks and 5 bp B0/Macro V3 returns. All 138 original-vintage issuer fact digests matched. Quality factors rebuilt on the combined calendar were also bitwise equal over the development prefix.

Galactic CPU used Torch `2.15.0+cpu` and the frozen `checkpoint.npz` (SHA-256 `cad6214c2cd00e7a4a4e3a44eb53013792b3f986f00429e801937fcb057eb7b9`) with `torch.no_grad()`. There was no training, refitting, tuning, crypto, Colab, or `turin` GPU use. The scorer deleted the sealed export in `finally` after loading it and removed the private workspace after scoring. No raw holdout data or daily replay arrays were published.

### Primary cost table

These are pooled daily net returns (the mean of 10 native paths), not the mean of phase Sharpes. Each phase starts in cash, uses next-open execution, charges each traded leg at the specified fee and pays 50 bp/year calendar-day short borrow. Turnover is full traded NAV per 252 sessions. Calendar results compound daily returns; 2026 ends on November 25. Positive splits count compounded test returns over the 20 registered purged/embargoed partitions of the fixed path. No holdout split retrains or selects an arm.

|   Fee |    Sharpe |   CAGR | Max drawdown | Annual volatility | Traded NAV/year | Positive years | Positive splits |
| ----: | --------: | -----: | -----------: | ----------------: | --------------: | -------------: | --------------: |
|  0 bp | +0.852134 | 4.409% |       6.411% |            5.223% |       4.652519× |            1/3 |           17/20 |
|  2 bp | +0.834274 | 4.312% |       6.504% |            5.224% |       4.652660× |            1/3 |           17/20 |
|  5 bp | +0.807489 | 4.167% |       6.665% |            5.225% |       4.652872× |            1/3 |           17/20 |
| 10 bp | +0.762856 | 3.925% |       7.008% |            5.226% |       4.653225× |            1/3 |           15/20 |
| 15 bp | +0.718236 | 3.684% |       7.350% |            5.228% |       4.653580× |            1/3 |           15/20 |
| 25 bp | +0.629037 | 3.204% |       8.030% |            5.230% |       4.654295× |            1/3 |           14/20 |

|   Fee | 2024 return | 2025 return | 2026 return through Nov 25 |
| ----: | ----------: | ----------: | -------------------------: |
|  0 bp |     -2.445% |     -0.257% |                   +16.431% |
|  2 bp |     -2.580% |     -0.383% |                   +16.428% |
|  5 bp |     -2.782% |     -0.572% |                   +16.422% |
| 10 bp |     -3.118% |     -0.887% |                   +16.413% |
| 15 bp |     -3.453% |     -1.201% |                   +16.403% |
| 25 bp |     -4.120% |     -1.826% |                   +16.384% |

### Fixed ablations

All 12 arms ran in all 10 phases at all six fees on the same 729 sessions. The aggregate S3 summary retains all 72 pooled metric rows. No ablation replaced the primary.

| Arm               | 0 bp Sharpe |   2 bp |   5 bp |  10 bp |  15 bp |  25 bp |
| ----------------- | ----------: | -----: | -----: | -----: | -----: | -----: |
| `res_only:K1`     |      +0.718 | +0.677 | +0.616 | +0.515 | +0.413 | +0.211 |
| `res_only:K4`     |      +0.772 | +0.756 | +0.731 | +0.690 | +0.649 | +0.567 |
| `res_tug:K1`      |      +0.547 | +0.511 | +0.457 | +0.367 | +0.278 | +0.099 |
| `res_tug:K4`      |      +0.605 | +0.589 | +0.566 | +0.528 | +0.489 | +0.412 |
| `res_tug_xbrl:K1` |      +0.692 | +0.650 | +0.587 | +0.482 | +0.377 | +0.168 |
| `res_tug_xbrl:K4` |      +0.852 | +0.834 | +0.807 | +0.763 | +0.718 | +0.629 |
| `res_xbrl:K1`     |      +0.807 | +0.761 | +0.691 | +0.574 | +0.458 | +0.225 |
| `res_xbrl:K4`     |      +0.885 | +0.865 | +0.836 | +0.788 | +0.739 | +0.642 |
| `tug_only:K1`     |      +0.262 | +0.225 | +0.170 | +0.077 | -0.015 | -0.200 |
| `tug_only:K4`     |      +0.451 | +0.433 | +0.407 | +0.364 | +0.321 | +0.234 |
| `xbrl_only:K1`    |      +0.156 | +0.138 | +0.110 | +0.064 | +0.018 | -0.073 |
| `xbrl_only:K4`    |      +0.201 | +0.187 | +0.164 | +0.127 | +0.090 | +0.016 |

Every one of the 120 arm/phase paths had 51 filled rebalances and 219 stale-holding sessions at 5 bp. The frozen roster's MMC was unavailable for those 219 sessions. The registered quote-gap policy carried the last mark and deferred the entire rebalance; it did not substitute the renamed ticker or fabricate quotes. The paths meet the native participation check (fills and finite Sharpe), but are not evidence of uninterrupted trading. The constraint audit measures targets, not drifted holdings during the stale period.

### Gates and matched portfolio lift

| Holdout gate                 |                                                Observed |                                     Requirement | Result  |
| ---------------------------- | ------------------------------------------------------: | ----------------------------------------------: | ------- |
| 5 bp Sharpe                  |                                               +0.807489 |                                          ≥ 1.10 | fail    |
| 10 bp Sharpe                 |                                               +0.762856 |                                          ≥ 0.90 | fail    |
| 5 bp correlation to B0       |                                            -0.035415272 |                                 absolute < 0.20 | pass    |
| 5 bp correlation to Macro V3 |                                            +0.106645060 |                                 absolute < 0.20 | pass    |
| Matched MetaAllocator lift   |                                    +1.559423233 bp/year |                                             > 0 | pass    |
| Target constraints           |                                       all within bounds |                                   frozen limits | pass    |
| Turnover-weighted capacity   |                                  `capacityPassed: true` | positive net return at target AUM below ceiling | pass    |
| Native phases                | 120/120 paths with fills and finite Sharpe at every fee |                             all arms and phases | pass    |
| Prospective e-BH             |                                              ineligible |      prospective evidence after candidate birth | no pass |

The matched MetaAllocator control and treatment use identical 729-session B0, Macro V3 and SHY carry inputs. The treatment adds the primary at 5 bp under the existing 2.5% sleeve cap. Terminal wealth was 128,761,729,188 versus 128,819,829,137 micros, with a nonzero candidate allocation in 728 sessions. The terminal log-wealth difference was +0.000451118864.

### Turnover-weighted Recursive Discovery

The [#16712](https://github.com/proompteng/lab/pull/16712) CLI used the exact pooled, observed 0 bp traded NAV for `candidateDailyTurnover` and every row of `familyDailyTurnoverMatrix`. It charged 0.093491452984 bp/session at the frozen \$250,000 AUM and \$177,775,383.60 reference ADV. It measured 4.652519252829× traded NAV/year, produced net expected return 0.000167/session at target AUM and estimated a modeled capacity ceiling of \$503,498,451,908.99475. The ceiling is a model output, not a liquidity guarantee, especially with the stale-holding period.

The capacity gate passed. The CLI's **overall** verdict was `REJECT_NEGATIVE_LOG_GROWTH`. It measured PBO 0.60, DSR 0.385425979, HAC DSR 0.377580993, and incremental log growth -0.000162929510/session versus the equal-weight incumbent. Its standalone comparison is not the small capped-sleeve MetaAllocator treatment. CPCV/PBO, DSR/HAC and incremental log growth all failed the CLI's gates; none were waived.

The immutable retrospective cohort was born on 2026-11-29, after the last holdout session. The same CLI rejected prospective input; there is no selector e-value or e-BH pass. Research authority remains `OBSERVE`.

### Constraint maxima

| Frozen target check             |               Maximum |        Limit |
| ------------------------------- | --------------------: | -----------: |
| Gross                           |    0.9999999999999996 |    1 + 1e-12 |
| Forecast volatility             |   0.09533677717624946 | 0.10 + 1e-12 |
| Single-name diagonal risk share |   0.09999994061145516 |         0.10 |
| Absolute sector net             |    0.1480000000009998 |         0.15 |
| Absolute dollar net error       |  9.71445146547012e-17 |        1e-10 |
| Absolute SPY beta error         | 1.110223024625157e-16 |        1e-10 |
| Absolute Macro V3 beta error    | 2.220446049250313e-16 |        1e-10 |
| Unavailable name weight         |                     0 |            0 |
| Feasible gross error            | 1.332267629550188e-15 |        1e-12 |

The aggregate-only summary passed byte-count and SHA-256 readback at `s3://agents-artifacts/bayn-research-results/ALPHA-58/eb9440338c34850a6bfabe02f94b0c7561a5d1030ad9e397455131e6ec9d746d.sealed-summary.json`. It binds the scorer, input loader and unchanged exporter hashes. This is the only scored result; do not rerun against lock-v2.

## Development turnover correction

All ten objects in the frozen index passed byte-count and SHA-256 verification, including the width-12 checkpoint. A Galactic rebuild matched the registered development daily array, 2,012-session equity and accounting panel, calendar and filing-probe hashes. All 138 issuers' original-vintage fact digests also matched. This verified the standalone **development** panel before the second attempt checked the sealed export against its frozen digest.

The archived `phases.npz` retains observed annualized turnover by arm, phase and fee, not daily traded NAV. The formal JSON contains the exact return matrix and original inputs but neither turnover field introduced by [#16712](https://github.com/proompteng/lab/pull/16712). The final checkpoint does not contain the earlier policy states from the 14 development refits. A constant daily series from the annual average would invent the trade timing and change the nonlinear impact charge.

The current discovery CLI reproduced the archived legacy verdict, CPCV/PBO, DSR and rejection reasons for all 12 arms. All 12 still return `REJECT_CAPACITY` when supplied the original inputs: the legacy replay models 252× turnover per year, not the primary's observed **7.011918020615343×** at 5 bp. Legacy PBO is 0.40 for the family. For the primary, legacy DSR probability is `4.168234757351286e-8`, mean modeled cost is 5.375002525135004 bp per day, and the capacity ceiling is $0. None is a turnover-corrected result. Correcting development still requires the original daily turnover for all 12 arms on the 1,457 review dates. The sealed replay produced its own observed turnover; it did not substitute those rows for development.

## Development result

The fixed `res_tug_xbrl:K4` primary passed 14/14 canonical development gates, up from 9/14 for [ALPHA-55](https://github.com/proompteng/lab/pull/16698). Its 5 bp pooled Macro V3 correlation fell from +0.240715 to +0.154403614. That clears the canonical 0.20 ceiling but misses the preregistered 0.10 target. Realized volatility (4.286618%) and standalone MetaAllocator shadow lift (+12.920130493 bp/year) also fell below their target ranges of 4.5–5.0% and +14–16 bp/year.

### Development model and projection

Only the target projection gained a constraint. On each review close, the stock beta uses the last 126 arithmetic close-to-close returns paired with the aligned Macro V3 net return through that close. Fewer than 63 finite pairs, insufficient factor variance, or an unavailable stock contribute a zero slope. The feature starts at session index 252; formal replay retains ALPHA-50's 555-session warmup.

The float64 basis spans dollar, SPY beta and Macro V3 beta on available stocks. The unchanged ALPHA-55 inner caps are 9.8% of diagonal risk and sector net at 14.8% of gross. The hard limits are 10% and 15%. The book uses full feasible gross subject to the 10% forecast-volatility cap, and fails closed to cash on an invalid target. K4 averages same-phase K1 tranches and reapplies the same constraints.

The residual and tug fits keep width 12, seeds 42, 217, 441, 809 and 1301, the 15 bp initial threshold, the original no-extra-penalty objective, no macro inputs and a 10-session decision cadence. The original ALPHA-44 filing score, signed power 2 and all 12 ablations are unchanged. Equal fit settings do not imply identical floating-point results across GPU models.

Review covers 2018-03-19 through 2023-12-29. The source roster contains 138 SP100 names with SPY and SHY as the only ETF references used from the 23-ETF permitted scope. No crypto or sealed data entered Colab. The authority state stays `OBSERVE`.

## Canonical and phase-pooled results

Pooled returns are the mean of the 10 independently replayed daily net return paths, not an average of the phase Sharpes.

|   Fee | Canonical Sharpe | Pooled Sharpe | Canonical PBO | Pooled PBO | Canonical DSR | Pooled DSR | Positive splits (canonical / pooled) |
| ----: | ---------------: | ------------: | ------------: | ---------: | ------------: | ---------: | -----------------------------------: |
|  5 bp |        +1.546416 |     +1.517063 |         0.150 |      0.200 |      0.985008 |   0.984733 |                          100% / 100% |
| 10 bp |        +1.464970 |     +1.435261 |         0.150 |      0.200 |      0.973557 |   0.975338 |                          100% / 100% |

At 15 bp, the pooled Sharpe was +1.353463. At 5 bp, the primary turned over 7.011918× full traded NAV/year. Canonical and pooled Macro V3 correlations respectively were +0.159917888 and +0.154403614. The comparable ALPHA-50 pooled volatility was 3.273727%, and ALPHA-55's was 4.9568%.

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp |       rho B0 | rho Macro V3 | Gate |
| ----------------------- | -------------: | --------------: | -----------: | -----------: | ---- |
| `ex_top_1`              |      +1.517246 |       +1.434897 | +0.039475765 | +0.164367922 | pass |
| `inverse_vol_20`        |      +1.527006 |       +1.415243 | +0.049451456 | +0.148514524 | pass |
| `one_day_execution_lag` |      +1.563610 |       +1.482812 | +0.043703832 | +0.166023263 | pass |
| `phase_average`         |      +1.517063 |       +1.435261 | +0.042783084 | +0.154403614 | pass |

### Fixed ablation grid

| Arm               | 0 bp Sharpe |   2 bp |   5 bp |  10 bp |  15 bp | 5 bp volatility | Traded NAV/year | Recursive verdict |
| ----------------- | ----------: | -----: | -----: | -----: | -----: | --------------: | --------------: | ----------------- |
| `res_only:K1`     |      +0.979 | +0.910 | +0.807 | +0.635 | +0.463 |          4.831% |         16.598× | `REJECT_CAPACITY` |
| `res_only:K4`     |      +0.955 | +0.925 | +0.879 | +0.802 | +0.726 |          4.622% |          7.076× | `REJECT_CAPACITY` |
| `tug_only:K1`     |      +0.812 | +0.728 | +0.602 | +0.392 | +0.183 |          4.629% |         19.398× | `REJECT_CAPACITY` |
| `tug_only:K4`     |      +0.906 | +0.871 | +0.818 | +0.730 | +0.642 |          4.536% |          7.999× | `REJECT_CAPACITY` |
| `xbrl_only:K1`    |      +0.578 | +0.551 | +0.511 | +0.445 | +0.379 |          4.902% |          6.502× | `REJECT_CAPACITY` |
| `xbrl_only:K4`    |      +0.657 | +0.636 | +0.604 | +0.551 | +0.499 |          4.833% |          5.082× | `REJECT_CAPACITY` |
| `res_tug:K1`      |      +0.989 | +0.911 | +0.793 | +0.598 | +0.402 |          4.585% |         17.954× | `REJECT_CAPACITY` |
| `res_tug:K4`      |      +1.065 | +1.033 | +0.984 | +0.903 | +0.822 |          4.439% |          7.217× | `REJECT_CAPACITY` |
| `res_xbrl:K1`     |      +1.620 | +1.546 | +1.435 | +1.250 | +1.065 |          4.251% |         15.742× | `REJECT_CAPACITY` |
| `res_xbrl:K4`     |      +1.594 | +1.561 | +1.510 | +1.426 | +1.342 |          4.139% |          6.970× | `REJECT_CAPACITY` |
| `res_tug_xbrl:K1` |      +1.546 | +1.469 | +1.354 | +1.162 | +0.970 |          4.407% |         16.920× | `REJECT_CAPACITY` |
| `res_tug_xbrl:K4` |      +1.599 | +1.566 | +1.517 | +1.435 | +1.353 |          4.287% |          7.012× | `REJECT_CAPACITY` |

## Matched MetaAllocator shadow

All four replays use the same development calendar, B0, Macro V3, SHY carry and allocator policy. Research sleeves are capped at 2.5% each. The ALPHA-50-only treatment reproduced its registered terminal wealth.

| Added sleeves         | Annual log-growth lift vs B0 + Macro V3 | Increment vs base + ALPHA-50 |
| --------------------- | --------------------------------------: | ---------------------------: |
| ALPHA-50              |                    +9.217891814 bp/year |                            0 |
| ALPHA-58              |                   +12.920130493 bp/year |      not a nested comparison |
| ALPHA-50 and ALPHA-58 |                   +22.132648789 bp/year |        +12.914756975 bp/year |

ALPHA-58 alone differed by +3.702130493 bp/year from the published ALPHA-50 headline of +9.218, and by +3.702238680 against the unrounded receipt. Pearson correlation to ALPHA-50 was +0.808646705 on the same 5 bp pooled dates. These are development replays, not a forecast or a live allocation.

## Verification and private evidence

Colab rejected H100, G4, both A100 shapes and L4 before leasing **Tesla T4** (`T4/SHAPE_HIGHMEM`, Torch `2.14.1+cu130`, CUDA `13.0`). The launcher sent 37 chunks up to 180 KiB, verified the complete payload digest, and polled the detached worker every 60 seconds. The workload took 249.057 seconds. The 346,455-byte compressed result passed SHA-256 readback in 51.134 seconds. A fresh `list_runtimes` confirmed the owned runtime was gone.

The worker evaluated every arm at all 10 native phases in each of the 20 purged and embargoed folds. Canonical price checks passed 23/23. Native stock/SPY, Macro V3, and filing probes passed 23/23, 23/23, and 23/23 bitwise prefix checks, respectively. Filing probes waited one full session and left price-only arms unchanged.

The maximum gross was 1.000000000000; maximum sector net and diagonal-risk shares were 0.1480000543 and 0.0999999985. The absolute dollar, SPY-beta and Macro V3-beta errors were at most 2.776e-16, 2.602e-16 and 8.049e-16. Unchanged next-open replay used `--defer-unquoted`.

The 20,000 CUDA stationary resamples compare a 25% candidate / 75% incumbent mix with the incumbent reference alone. This is different from the MetaAllocator shadow.

| Full-review bootstrap family | White RC p (5 / 10 bp) | Hansen SPA p (5 / 10 bp) |
| ---------------------------- | ---------------------: | -----------------------: |
| 12 pooled arms               |    0.244188 / 0.301285 |      0.211189 / 0.265887 |
| 120 native paths             |    0.137893 / 0.242638 |      0.140343 / 0.234188 |

Paired 95% annual log-growth intervals were -0.261378% to +1.901774% at 5 bp and -0.350559% to +1.814045% at 10 bp.

The development run did not open the seal.

[Executed source and preregistration](https://github.com/proompteng/lab/blob/0e7e827923ec18672ddc577413d94e1267f85a9d/services/bayn/research/experiments/preregistrations/alpha58.json). Daily archive SHA-256: `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`. Equity/accounting panel SHA-256: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`.

Private ALPHA-58 index: `s3://agents-artifacts/bayn-research-results/ALPHA-58/7fe03c0514e8e543afbdf111e1672e328c117cc4c5a4e64180bfbd30d6ce2ebd.artifact-index.json`. Each object and the index passed SHA-256 readback. The bundle retains the complete discovery family, all fixed-primary fee paths, aggregate native phases and folds, the checkpoint, and exact recursive and allocator inputs/outputs.

Read-only ALPHA-50 index: `s3://agents-artifacts/bayn-research-results/ALPHA-50/9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2.artifact-index.json`. Phase return matrix SHA-256: `d86067e5556eb344ef624c0d97eefc046277747b7380fc467cd91170b49f2c6d`.

Auto Ontology confirmed the ALPHA-50 and ALPHA-55 ledger entries. The schema-validated ALPHA-58 delta is included for review and in the private bundle. This AgentRun's Auto Ontology gateway exposes read tools only, so the proposal was not applied to the live catalog.

## Historical development commands

Use the approved archive, Colab and artifact identities. Prepare the registered dev pack and commit the preregistration before opening a runtime.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(jq -r .path "$W/pack.json")
study run_alpha58 fetch-facts "$W/facts"
study run_alpha58 prepare "$PACK" "$W/facts" "$W/inputs"
study alpha58_formal register "$W/registry"
study run_alpha58 gpu "$W/inputs" "$W/cuda"
study alpha58_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha58_formal publish "$W/inputs" "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```
