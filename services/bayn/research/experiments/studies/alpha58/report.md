# ALPHA-58: Macro V3-neutral, sector-capped K-tranches

**Verdict: NO_PROMOTION.** The Galactic attempt consumed the single authorized look but stopped before scoring. There is no out-of-sample performance evidence. The development results below remain historical and do not substitute for holdout results.

[Preregistration](preregistration.json) · [Bound receipt](receipt.json) · [Ontology proposal](ontology-delta.json)

## Authorized Galactic look

The immutable lock for 2024-01-02 through 2026-11-25 was claimed at 02:41:45 UTC on 2026-11-30. Its SHA-256 is `84cc1351540dc95456cf40de3c6709fbd865776bff14c203d70d75b9a938720f`. Readback confirmed `looks_consumed: 1` and that the lock belongs to this run. The status is `opened_incomplete`.

The SIP exporter exited 1 before an archive read. The endpoint guard called `Config.string`, which does not exist in the pinned Effect version. Running just that guard against a non-Galactic endpoint reproduced the `TypeError` without accessing the tape. The exporter now uses `Config.NonEmptyString`. The scorer runs the same guard before acquiring a lock and leaves exporter diagnostics visible. Tests exercise the real command on each side of the guard without reading an archive.

The temporary workspace was deleted in `finally`. The holdout invocation stopped before loading sealed SIP or XBRL data and scored no return path. The lock was not removed or retried. The attempt used no training, refitting, Colab, or `turin` GPU.

| Holdout measure                            | Evidence                                 |
| ------------------------------------------ | ---------------------------------------- |
| 0, 2, 5, 10, 15, and 25 bp cost surfaces   | Not scored. 0 of 729 sessions.           |
| Correlations with B0 and Macro V3          | Not measured                             |
| Matched MetaAllocator lift                 | Not measured                             |
| Turnover-weighted capacity and constraints | Not measured                             |
| Prospective sequential e-value and e-BH    | Ineligible under the frozen registration |

The frozen manifest is `retrospective-only` and was born on 2026-11-29, after the last requested session. The discovery CLI rejects prospective input for this mode. It separately requires prospective dates strictly after candidate birth. Backdating the manifest or reporting a retrospective e-value as prospective would invalidate the gate.

The aggregate-only attempt summary includes the lock evidence, frozen input digests and exact legacy recursive diagnostics for all 12 arms. It passed upload and SHA-256 readback at `s3://agents-artifacts/bayn-research-results/ALPHA-58/b13a8e8e95b29a0991a93a3937e635834991f52899cc026bae008cfde18cf04a.sealed-attempt-summary.json`.

## Development turnover correction

All ten objects in the frozen index passed byte-count and SHA-256 verification, including the width-12 checkpoint. A Galactic rebuild matched the registered development daily array, 2,012-session equity and accounting panel, calendar and filing-probe hashes. All 138 issuers' original-vintage fact digests also matched. This verifies the **development** panel. The sealed exporter did not finish, so equality of its development prefix remains unverified.

The archived `phases.npz` retains observed annualized turnover by arm, phase and fee, not daily traded NAV. The formal JSON contains the exact return matrix and original inputs but neither turnover field introduced by [#16712](https://github.com/proompteng/lab/pull/16712). The final checkpoint does not contain the earlier policy states from the 14 development refits. A constant daily series from the annual average would invent the trade timing and change the nonlinear impact charge.

The current discovery CLI reproduced the archived legacy verdict, CPCV/PBO, DSR and rejection reasons for all 12 arms. All 12 still return `REJECT_CAPACITY` when supplied the original inputs: the legacy replay models 252× turnover per year, not the primary's observed **7.011918020615343×** at 5 bp. Legacy PBO is 0.40 for the family. For the primary, legacy DSR probability is `4.168234757351286e-8`, mean modeled cost is 5.375002525135004 bp per day, and the capacity ceiling is $0. None is a turnover-corrected result. The corrected rerun needs the original daily turnover rows aligned with the retained 1,457 review dates, for all 12 arms.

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

Additional failed gate: `prospective_e_bh`. No result was substituted for the preregistered primary. The development run did not open the seal.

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
