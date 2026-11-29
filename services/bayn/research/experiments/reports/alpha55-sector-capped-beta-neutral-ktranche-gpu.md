# ALPHA-55: Sector-capped dollar- and SPY-beta-neutral K-tranches

**Verdict: NO_PROMOTION.** The fixed `res_tug_xbrl:K4` primary reached 4.9568% annualized realized volatility at 5 bp versus ALPHA-50's 3.2737% (1.514130×). That is inside the preregistered 4.5–6.5% range. Matched MetaAllocator shadow lift was +15.568919 bp/year, or +6.350919 bp/year versus the registered ALPHA-50 headline of +9.218 bp/year. The study reached the +15 bp/year lower target.

The 5 bp return correlation to ALPHA-50 was +0.786605 on the exact same review dates. ALPHA-55 does not strictly dominate ALPHA-50 on shadow lift while passing all canonical development gates. The two shadow replays shared the same matched B0, Macro V3 and SHY control. Against the unrounded ALPHA-50 lift of +9.217891814 bp/year, the ALPHA-55 delta was +6.351027430 bp/year.

## Matched design

Target-book geometry was the only protocol change. The Residual and Tug fits retained their original ALPHA-50 objectives, full training neutralization, width 12 and five CUDA seed values (42, 217, 441, 809 and 1301). Width 16 and numeric seeds 0–4 do not match the merged ALPHA-50 implementation and would have changed the signals. The runs used different GPUs, so their trained parameters are not assumed to be bitwise identical. The original-vintage ALPHA-44 XBRL score retained the filed-date gate and full-session wait. Missing filing composites remain neutral after standardization.

The close-known dollar and SPY-beta rows use double Gram–Schmidt on the eligible names. The book alternates the 9.8% inner diagonal-risk repair and sector net repair (14.8% of current gross) with reprojection. It audits the 15% absolute sector limit, 10% diagonal-risk share, neutrality, and the 100% gross ceiling. It sizes to full feasible gross subject to the 10% annualized ex-ante volatility cap. K4 averages the available same-phase K1 tranches and repeats the same repair. Share and exposure limits apply to targets; the unchanged next-open replay can defer execution when an opening quote is missing.

The archive cutoff was `2023-12-29`. The CUDA payload contained 138 SP100 stocks, SPY and SHY references, incumbent returns, filing-derived scores and one calendar witness. No crypto observations or sealed-holdout data entered the study. The authority state remains `OBSERVE`.

## Development results

Period: 2018-03-19 to 2023-12-29 (1,457 sessions after 555 warmup sessions). The primary held an average of 137.82 target names and 100.0000% target gross. Annualized full traded NAV was 6.701704× versus ALPHA-50's 6.948847×. Its 5 bp phase-pooled correlations were +0.024828 to B0 and +0.240715 to Macro V3.

| Fee (bp) | Pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive splits | Canonical Sharpe | Canonical PBO | Canonical DSR | Canonical positive splits |
| -------: | ------------: | ---------: | ---------: | ---------------------: | ---------------: | ------------: | ------------: | ------------------------: |
|        5 |     +1.526805 |      0.100 |   0.984828 |                   100% |        +1.549653 |         0.050 |      0.986339 |                      100% |
|       10 |     +1.459189 |      0.150 |   0.979620 |                   100% |        +1.482415 |         0.150 |      0.980154 |                      100% |

Canonical development gates passed: 9/14. The phase-zero Macro V3 correlation (+0.239850) exceeded the 0.20 ceiling. All four stress replays executed and passed their Sharpe floors, but each also exceeded the Macro V3 correlation ceiling. Pooled PBO passed the formal threshold but did not retain ALPHA-50's 0.000 at either fee. The primary was fixed before scoring; no other arm or fee tier was substituted.

| Canonical stress        | 5 bp Sharpe | 10 bp Sharpe | Macro V3 correlation | Gate |
| ----------------------- | ----------: | -----------: | -------------------: | ---- |
| `ex_top_1`              |   +1.515358 |    +1.447942 |            +0.244361 | fail |
| `inverse_vol_20`        |   +1.433545 |    +1.340951 |            +0.225923 | fail |
| `one_day_execution_lag` |   +1.514266 |    +1.447576 |            +0.245996 | fail |
| `phase_average`         |   +1.526805 |    +1.459189 |            +0.240715 | fail |

### All 12 preregistered arms

Phase-pooled Sharpe uses the mean daily net return across the 10 independently replayed phases, not a mean of Sharpes. The 0 bp column still charges borrow. Turnover is full traded notional.

| Arm               |   0 bp |   2 bp |   5 bp |  10 bp |  15 bp | Vol at 5 bp | Traded NAV/year | Mean target gross | Recursive verdict |
| ----------------- | -----: | -----: | -----: | -----: | -----: | ----------: | --------------: | ----------------: | ----------------- |
| `res_only:K1`     | +1.041 | +0.984 | +0.899 | +0.756 | +0.613 |      5.621% |         16.062× |           98.367% | `REJECT_CAPACITY` |
| `res_only:K4`     | +0.929 | +0.905 | +0.868 | +0.808 | +0.747 |      5.499% |          6.692× |           98.883% | `REJECT_CAPACITY` |
| `tug_only:K1`     | +0.964 | +0.887 | +0.771 | +0.578 | +0.385 |      5.025% |         19.403× |           99.516% | `REJECT_CAPACITY` |
| `tug_only:K4`     | +0.965 | +0.934 | +0.887 | +0.809 | +0.730 |      4.995% |          7.823× |           99.926% | `REJECT_CAPACITY` |
| `xbrl_only:K1`    | +0.563 | +0.541 | +0.510 | +0.457 | +0.404 |      5.672% |          5.985× |           99.152% | `REJECT_CAPACITY` |
| `xbrl_only:K4`    | +0.600 | +0.583 | +0.558 | +0.517 | +0.475 |      5.717% |          4.765× |           99.170% | `REJECT_CAPACITY` |
| `res_tug:K1`      | +1.141 | +1.073 | +0.973 | +0.804 | +0.636 |      5.237% |         17.596× |           99.187% | `REJECT_CAPACITY` |
| `res_tug:K4`      | +1.096 | +1.069 | +1.029 | +0.963 | +0.896 |      5.167% |          6.884× |           99.649% | `REJECT_CAPACITY` |
| `res_xbrl:K1`     | +1.669 | +1.606 | +1.510 | +1.351 | +1.192 |      4.846% |         15.437× |          100.000% | `REJECT_CAPACITY` |
| `res_xbrl:K4`     | +1.537 | +1.509 | +1.468 | +1.398 | +1.328 |      4.777% |          6.662× |          100.000% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K1` | +1.670 | +1.603 | +1.503 | +1.336 | +1.169 |      4.984% |         16.633× |           99.981% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K4` | +1.594 | +1.567 | +1.527 | +1.459 | +1.392 |      4.957% |          6.702× |          100.000% | `REJECT_CAPACITY` |

## Verification

The 20 purged/embargoed splits each replayed all 12 arms and 10 native offsets. All folds were complete; the minimum fill counts across native paths were 65 in training and 72 in testing. The unchanged `bayn-playground evaluate --defer-unquoted` matched the phase-zero CUDA fold ranks and the primary return summaries. It passed 23/23 bitwise price-prefix probes. Native price/SPY and original-filing probes separately preserved 21/21 and 21/21 prefixes. The 2021-02-08 filing shock changed 60 XBRL-dependent native paths after the full-session wait and left price-only paths unchanged.

Across all full-review and split targets, the maximum gross, sector net and single-name diagonal-risk share were 1.000000000000, 0.1480000000 and 0.0999999643. Maximum absolute dollar and SPY-beta errors were 3.469e-16 and 6.245e-16. The two repairs agreed with the float64 CPU math probe within 2.047e-16 (no CPU training or scoring fallback). Next-open CUDA replay agreed with the host oracle within 4.441e-16 for returns, 4.441e-16 for turnover and 2.033e-20 for borrow.

The 20,000 synchronized CUDA stationary draws used a mean block of 20 review sessions and stayed within each contiguous test segment. They compare 25% candidate plus 75% equal-weight B0/Macro V3 against that reference alone, not against the nonlinear MetaAllocator shadow.

| Full-review bootstrap | White Reality Check p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| --------------------- | -------------------------------: | ----------------------: |
| 12 phase-pooled arms  |                0.16869 / 0.20394 |       0.13139 / 0.16769 |
| 120 native paths      |                0.04340 / 0.08885 |       0.04285 / 0.08735 |

Paired annual log-growth 95% intervals were [-0.0969%, +2.2644%] at 5 bp and [-0.1798%, +2.1810%] at 10 bp. Neither interval excludes zero for the preregistered primary, even though the 5 bp native-phase family tests were below 0.05.

The unchanged recursive discovery CLI returned `REJECT_CAPACITY` for the fixed primary. Its estimated capacity was $0 against the registered $250,000 target. Under the recursive CLI's separate cost and capacity model, PBO was 0.250, median out-of-sample Sharpe was -0.0921, and both DSR variants rounded to 0.000. The incremental and marginal growth tests also failed. This retrospective study produced no prospective e-BH evidence and no capital authority. No sealed evaluation was requested or opened.

## Compute and evidence

The verified worker ran on **NVIDIA L4** (`L4/SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`) in 125.726 seconds. The launcher tried eligible premium tiers first, uploaded the digest-checked dev projection in 180 KiB chunks and polled the detached worker every 60 seconds. The compressed result was **391,798 bytes**, with exact zero-fee discovery paths, exact primary fee paths and aggregate native-phase/fold evidence, not full daily position matrices. SHA-256 matched before both owned resources were deleted and `list_runtimes` returned an empty inventory.

An invalidated integration run sent all targets to cash because it treated an expected missing XBRL composite as invalid. At least one price-eligible name had no qualifying composite in each of the 1,457 review sessions. The finding was reproduced locally, and the final run restores the preregistered ALPHA-50 behavior. There was no change to the signal fit, portfolio specification or arm selection after the integration correction.

[Source and preregistration](https://github.com/proompteng/lab/tree/8758fbc3fcd955483af9e9fefa1f6c3b29d39c3e/services/bayn/research). Equity/accounting panel SHA-256: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`. Daily archive SHA-256: `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`.

Private ALPHA-55 index: `s3://agents-artifacts/bayn-research-results/ALPHA-55/becd0bf4441e19b02f99712c4ee86108fd9f1be7fcc631a56b74e9b2f27a3a6d.artifact-index.json`. Every indexed artifact and the index itself passed SHA-256 readback. The formal archive includes the cohort registry, recursive-discovery and shadow CLI inputs and outputs, the matched comparison, and the ontology proposal. ALPHA-50 index (read-only): `s3://agents-artifacts/bayn-research-results/ALPHA-50/9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2.artifact-index.json`. Its registered phase return matrix SHA-256 was `d86067e5556eb344ef624c0d97eefc046277747b7380fc467cd91170b49f2c6d`.

Auto Ontology confirmed the registered ALPHA-50 and ALPHA-51 development records. The verified ALPHA-55 delta is a proposal for review; the AgentRun's gateway is read-only and does not expose a research database writer. The canonical ALPHA-55 row is in the Git ledger.

## Reproduce

Use the existing archive, Colab and artifact identities on Galactic. Commit the preregistration before scoring and use a new private working directory.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["path"])' "$W/pack.json")
study run_alpha55 fetch-facts "$W/facts"
study run_alpha55 prepare "$PACK" "$W/facts" "$W/inputs"
study alpha55_formal register "$W/registry"
study run_alpha55 gpu "$W/inputs" "$W/cuda"
study alpha55_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha55_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```
