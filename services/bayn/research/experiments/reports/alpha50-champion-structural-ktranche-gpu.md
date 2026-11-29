# ALPHA-50: Structural ablations of the full-gross Kelly book

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed primary, `res_tug_xbrl:K4`, passed every canonical development gate. It earned **+1.528 Sharpe at 5 bp** and **+1.422 at 10 bp** across ten independently traded offsets. Phase-pooled PBO was **0.000 / 0.000** at those fees; canonical phase-zero PBO was **0.050 / 0.050**. The MetaAllocator shadow changed annualized log growth by **+9.218 bp**. Recursive discovery returned `REJECT_CAPACITY` and had no prospective e-BH evidence. No other arm replaces the primary.

[Preregistration](../preregistrations/alpha50.json) · [Bound receipt](../receipts/alpha50-champion-structural-ktranche-gpu.json) · [Ontology proposal](alpha50-ontology-delta.json)

## Development results

The primary targeted 100.00% mean gross, realized 3.27% annualized volatility at 5 bp, and traded 6.949× full NAV per year. Its matched K1 control traded 16.865×. Moving this blend from K1 to K4 reduced traded notional by 58.80%. The K4 turnover was inside the 2–8× research target. Phase-pooled 5 bp correlations were +0.012 to B0 and +0.094 to Macro V3.

| Cost (bp) | Phase-pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive splits | Canonical Sharpe | Canonical PBO | Canonical DSR | Canonical positive splits |
| --------: | ------------------: | ---------: | ---------: | ---------------------: | ---------------: | ------------: | ------------: | ------------------------: |
|         5 |              +1.528 |      0.000 |      0.978 |                   100% |           +1.643 |         0.050 |         0.984 |                      100% |
|        10 |              +1.422 |      0.000 |      0.964 |                    90% |           +1.537 |         0.050 |         0.971 |                      100% |

The unchanged canonical evaluator requires PBO strictly below 0.25 at both fees, 10 bp Sharpe of at least 1.00, DSR of at least 0.95, and at least 80% positive test splits. PBO recomputed from the CUDA phase-zero fold Sharpes and the CUDA primary's test Sharpes agreed with the canonical replay at both fees. The canonical receipt is eligible to request a separately approved sealed run; none was requested or opened.

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         +1.659 |          +1.549 | pass |
| `inverse_vol_20`        |         +1.506 |          +1.361 | pass |
| `one_day_execution_lag` |         +1.657 |          +1.551 | pass |
| `phase_average`         |         +1.528 |          +1.422 | pass |

### All preregistered arms

Sharpe is computed from the mean daily net return across offsets, not the mean of phase Sharpes. The 0 bp column still charges borrow. Turnover averages full traded notional across offsets.

| Arm               | Sharpe 0 bp | Sharpe 2 bp | Sharpe 5 bp | Sharpe 10 bp | Sharpe 15 bp | Vol at 5 bp | Traded NAV/year | Mean target gross | Recursive verdict |
| ----------------- | ----------: | ----------: | ----------: | -----------: | -----------: | ----------: | --------------: | ----------------: | ----------------- |
| `res_only:K1`     |      +1.127 |      +1.035 |      +0.897 |       +0.666 |       +0.436 |       3.71% |         17.096× |            99.96% | `REJECT_CAPACITY` |
| `res_only:K4`     |      +1.156 |      +1.116 |      +1.057 |       +0.957 |       +0.858 |       3.62% |          7.207× |            99.99% | `REJECT_CAPACITY` |
| `tug_only:K1`     |      +1.119 |      +1.012 |      +0.852 |       +0.586 |       +0.319 |       3.59% |         19.116× |           100.00% | `REJECT_CAPACITY` |
| `tug_only:K4`     |      +1.104 |      +1.061 |      +0.996 |       +0.888 |       +0.780 |       3.68% |          7.942× |           100.00% | `REJECT_CAPACITY` |
| `xbrl_only:K1`    |      +0.199 |      +0.163 |      +0.108 |       +0.018 |       -0.072 |       3.71% |          6.710× |           100.00% | `REJECT_CAPACITY` |
| `xbrl_only:K4`    |      +0.347 |      +0.319 |      +0.278 |       +0.209 |       +0.140 |       3.82% |          5.259× |           100.00% | `REJECT_CAPACITY` |
| `res_tug:K1`      |      +1.283 |      +1.176 |      +1.014 |       +0.745 |       +0.476 |       3.37% |         18.142× |           100.00% | `REJECT_CAPACITY` |
| `res_tug:K4`      |      +1.338 |      +1.295 |      +1.230 |       +1.122 |       +1.014 |       3.37% |          7.288× |           100.00% | `REJECT_CAPACITY` |
| `res_xbrl:K1`     |      +1.396 |      +1.299 |      +1.154 |       +0.913 |       +0.672 |       3.28% |         15.830× |           100.00% | `REJECT_CAPACITY` |
| `res_xbrl:K4`     |      +1.468 |      +1.425 |      +1.361 |       +1.255 |       +1.148 |       3.26% |          6.937× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K1` |      +1.541 |      +1.437 |      +1.281 |       +1.021 |       +0.761 |       3.24% |         16.865× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K4` |      +1.634 |      +1.592 |      +1.528 |       +1.422 |       +1.316 |       3.27% |          6.949× |           100.00% | `REJECT_CAPACITY` |

### What changed from ALPHA-49

ALPHA-49's three-signal p=1.8 K4 arm earned +1.526/+1.420 Sharpe at 5/10 bp and 6.856× annual turnover. Its K2 primary had +8.850 bp/year of shadow lift. The new run changes both the grid and conviction, so it is not an isolated ablation of either change.

Readback of ALPHA-49's private fold matrices showed that only three of the eight pooled 5 bp below-median outcomes came from a three-signal in-sample winner. The other five came from residual-only winners. The ALPHA-49 three-signal p=1.8 K4 arm won ten splits and never finished below the out-of-sample median in those splits. Near twins were not the sole source of the previous PBO.

The table counts ALPHA-50's phase-pooled in-sample winners across all 20 splits. PBO counts the fraction whose out-of-sample rank was below the median.

| Cost (bp) | Split winners (count)                                                 | Below the out-of-sample median (count) |
| --------: | --------------------------------------------------------------------- | -------------------------------------- |
|         5 | `res_xbrl:K4` 9, `res_tug_xbrl:K4` 8, `res_only:K4` 2, `res_tug:K4` 1 | none                                   |
|        10 | `res_xbrl:K4` 9, `res_tug_xbrl:K4` 9, `res_only:K4` 2                 | none                                   |

## Validation and formal gates

The detached CUDA worker replayed 120 native paths for each of 20 purged/embargoed splits. Native completeness was `true`: the minimum train and test fill counts across all paths and both costs were 65 and 72. Warmup used 27 fully quoted mature intervals over 555 sessions; learned bands ended at 15.65–17.62 bp.

Canonical phase execution: 10/10 offsets. GPU/host next-open parity across all phase-zero arms had maximum absolute differences of 4.44e-16 for returns, 4.44e-16 for turnover and 2.03e-20 for borrow. Stale holding counts matched. The evaluator deferred entire rebalances across the RTX quote gap.

The evaluator passed 23/23 independent price-prefix checks. Native price/SPY and original-filing probes passed 21/21 and 21/21 rebuilt target prefixes respectively. The first perturbed original filings were dated 2021-02-08; the check includes the extra full-session wait. The filing probe changed 60 accounting-dependent full-review paths and left price-only paths unchanged.

Across the full review and split fits, the max target gross was 100.00%, max forecast volatility 10.00%, and max diagonal risk share 10.00%. Max sector/beta basis error was 7.91e-17; unavailable names received zero weight.

The 20,000 synchronized CUDA stationary draws used a mean block of 20 sessions, with wrap confined to a block's contiguous segment. They tested a 25% candidate allocation plus 75% equal-weight B0/Macro V3 against that reference alone. Both fee tiers were tested on the full review and each split.

| Full-review bootstrap  | White Reality Check p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ---------------------- | -------------------------------: | ----------------------: |
| 12 phase-pooled arms   |                0.43023 / 0.50392 |       0.41028 / 0.48593 |
| 120 native phase paths |                0.39053 / 0.46148 |       0.37028 / 0.44293 |

The 5 bp paired annual log-growth 95% interval was [-0.53%, +1.44%]. The bootstrap does not establish positive lift even though the matched MetaAllocator shadow measured a gain.

The unchanged recursive discovery CLI scored all 12 phase-pooled arms under its separate capacity and cost model. The primary returned `REJECT_CAPACITY`: the estimated ceiling was $0 against the registered $250,000 target. Its capacity-adjusted PBO was 0.700 and median out-of-sample Sharpe was -0.175. Both DSR variants rounded to 0.000, and both incremental and marginal portfolio-growth checks failed. These are not the canonical next-open results. The cohort used retrospective development dates, so it has no prospective e-BH selector evidence.

The shadow CLI matched B0, Macro V3, SHY carry and review dates between treatment and control. Treatment allocated to the new sleeve in 1456/1457 sessions. The +8.850 bp/year ALPHA-49 shadow benchmark was exceeded.

## Compute and evidence

Colab ran on **Tesla T4** (`T4/SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`). Worker time after panel admission was **142.365s**, including the independent evaluator. The lease was 60 minutes and the input chunks were 180 KiB. No CPU training or scoring fallback ran. After ZIP SHA-256 readback the session and runtime were deleted, and runtime inventory was empty.

The [preregistered source tree](https://github.com/proompteng/lab/tree/fb1007f85ac6fa081dde8de0ec82eefd859e5a3a/services/bayn/research) and full formal cohort were committed before scoring. The same 2016-01-04 to 2023-12-29, 138-stock development panel as ALPHA-49 was admitted. Review dates were 2018-03-19 to 2023-12-29 (1,457 sessions). Daily archive SHA-256: `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`. Equity and accounting panel SHA-256: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`.

Private S3 index: `s3://agents-artifacts/bayn-research-results/ALPHA-50/9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2.artifact-index.json`. Each indexed object and the index itself passed SHA-256 readback. The formal archive contains the registry, all twelve recursive inputs/outputs, and both shadow inputs/outputs. Raw data, phase matrices, checkpoint, and worker log are not checked into Git.

| Evidence                | SHA-256                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| CUDA receipt            | `18393403985cb55e5b9b326dce684b224ac4fdc84bb8971db45260461d9a8661` |
| Canonical evaluation    | `20d58a86340f3d238b579d0fb778b99131cbe5ee809ee4e41398cf1b8e4d4cdc` |
| Phase and fold matrices | `d86067e5556eb344ef624c0d97eefc046277747b7380fc467cd91170b49f2c6d` |
| Ten-policy checkpoint   | `cad6214c2cd00e7a4a4e3a44eb53013792b3f986f00429e801937fcb057eb7b9` |
| Lease and cleanup       | `45ca297b3ca2c5681dede0d3ea774dd7d61875ebc7e9888bfdfe2f2b853e9334` |
| Formal CLI archive      | `f7cc6d09e0aa12d5084fbbd0c0bd64e03870fc2cf4cd34f15cde4ba2073209b0` |
| Preregistration         | `b496d34c04c3ac6e57dbc65df969179017339bdfedcfbd63314d5373ad2e086b` |

Auto Ontology readback confirmed no promotion for ALPHA-42, ALPHA-44, ALPHA-45, ALPHA-46 and ALPHA-49. The ALPHA-50 delta is for review and was not applied. The AgentRun did not advertise a Bayn research database writer; Git retains the experiment ledger entry.

## Reproduction

Both price experts retain ALPHA-49's ten policies, five seeds per expert, risk features, no macro mask, and no second cost penalty. The trainable band starts at 15 bp; execution applies no separate deadband. ALPHA-44 supplies original-vintage XBRL with no fitted parameters.

The six mixes are residual, tug, quality, residual/tug (0.60/0.40), residual/quality (0.60/0.40), and all three (0.45/0.25/0.30). Seed and expert scores are standardized before blending. The blend is standardized again before applying signed power 2.0. Each phase trades every ten sessions. K4 averages up to four feasible same-phase tranches, reprojects into the 11-sector and SPY-beta nullspace, repairs single-name risk share in diagonal units when needed, and scales to feasible unit gross subject to the 10% forecast volatility cap.

Use the existing archive, Colab and artifact identities on Galactic. Commit the preregistration before scoring and use a new private work directory.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground context --format json
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["path"])' "$W/pack.json")
study run_alpha50 fetch-facts "$W/facts"
study run_alpha50 prepare "$PACK" "$W/facts" "$W/inputs"
study alpha50_formal register "$W/registry"
study run_alpha50 gpu "$W/inputs" "$W/cuda"
study alpha50_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha50_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

The Colab payload contains only dev equity observations, SPY and SHY references, baseline returns, filing-derived floats and a calendar witness. The worker calls unchanged `bayn-playground evaluate --defer-unquoted` for the independent accounting check. Do not open the sealed tape or infer capital authority from a dev result.
