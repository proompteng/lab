# ALPHA-49: Full-gross differentiable Kelly with overlapping tranches

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed primary, `res_tug_xbrl:p18:K2`, earned **+1.503 Sharpe at 5 bp** and **+1.332 at 10 bp** after averaging all ten native phase returns. It cleared both Sharpe floors, but phase-pooled 5 bp PBO was **0.40**, above the preregistered **0.25** limit. The separate MetaAllocator shadow changed annualized log growth by **+8.850 bp**. No other arm replaces the primary.

[Preregistration](../preregistrations/alpha49.json) · [Bound receipt](../receipts/alpha49-fullgross-ktranche-diffkelly-gpu.json) · [Ontology proposal](alpha49-ontology-delta.json)

## Development results

The primary's mean requested gross was 100.00% and realized phase-pooled volatility was 3.23%. Phase-zero volatility was 3.32%. Gross is measured on each phase's requested targets, not on the aggregate of its daily returns or on positions after market drift.

Within the three-expert K2 pair, the p=1.8 book realized 3.23% volatility versus 3.01% for p=1.0. The p=1.8 K1/K2/K4 books traded 16.532×, 11.064×, and 6.856× full NAV per year, respectively. Relative to K1, K2 reduced traded notional by 33.07% and K4 by 58.53%. These comparisons use the same mix, charges and closes. K4 cut turnover by 2.41×; K2 cut it by 1.49×, short of 2×. Full feasible gross did not bring pooled volatility into the hypothesized 4.5–7.5% range. No matched penalty-on arm was registered, so this run cannot isolate the fee-objective change from the earlier studies.

Phase-pooled 5 bp correlations were +0.004 with Frozen B0 and +0.087 with Macro V3. The unchanged canonical phase-zero replay measured +1.483 and +1.312 Sharpe at 5 and 10 bp.

| Cost (bp) | Phase-pooled PBO | Phase-pooled DSR | Positive primary test splits | Canonical PBO | Canonical DSR |
| --------: | ---------------: | ---------------: | ---------------------------: | ------------: | ------------: |
|         5 |            0.400 |            0.997 |                          95% |         0.450 |         0.995 |
|        10 |            0.100 |            0.987 |                          80% |         0.200 |         0.980 |

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Canonical gate |
| ----------------------- | -------------: | --------------: | -------------- |
| `ex_top_1`              |         +1.467 |          +1.291 | pass           |
| `inverse_vol_20`        |         +1.306 |          +1.103 | pass           |
| `one_day_execution_lag` |         +1.512 |          +1.340 | pass           |
| `phase_average`         |         +1.503 |          +1.332 | pass           |

Canonical execution covered 10/10 phase offsets. The CUDA next-open comparison with the canonical implementation covered every phase-zero arm and the primary's phase-average cost surface. Maximum daily parity errors were 4.44e-16 for returns, 3.33e-16 for turnover and 1.69e-20 for borrow. Stale-holding counts matched on all phase-zero arms.

### All preregistered arms

Sharpe and volatility are from phase-pooled daily net returns. Turnover is the mean full traded notional across independent phases. A 0 bp fee still charges calendar-day short borrow.

| Arm                   | Sharpe 0 bp | Sharpe 5 bp | Sharpe 10 bp | 5 bp vol | Full traded NAV/year | Mean target gross | Recursive verdict |
| --------------------- | ----------: | ----------: | -----------: | -------: | -------------------: | ----------------: | ----------------- |
| `res_only:p10:K1`     |      +1.148 |      +0.913 |       +0.677 |    3.32% |              15.665× |           100.00% | `REJECT_CAPACITY` |
| `res_only:p10:K2`     |      +1.247 |      +1.087 |       +0.927 |    3.37% |              10.777× |           100.00% | `REJECT_CAPACITY` |
| `res_only:p10:K4`     |      +1.199 |      +1.098 |       +0.996 |    3.34% |               6.781× |           100.00% | `REJECT_CAPACITY` |
| `res_only:p18:K1`     |      +1.140 |      +0.909 |       +0.679 |    3.66% |              16.845× |            99.98% | `REJECT_CAPACITY` |
| `res_only:p18:K2`     |      +1.251 |      +1.094 |       +0.938 |    3.65% |              11.424× |            99.99% | `REJECT_CAPACITY` |
| `res_only:p18:K4`     |      +1.174 |      +1.075 |       +0.975 |    3.58% |               7.123× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:p10:K1` |      +1.405 |      +1.146 |       +0.888 |    2.94% |              15.183× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:p10:K2` |      +1.563 |      +1.390 |       +1.218 |    3.01% |              10.352× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:p10:K4` |      +1.543 |      +1.436 |       +1.329 |    3.06% |               6.545× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:p18:K1` |      +1.531 |      +1.273 |       +1.014 |    3.20% |              16.532× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:p18:K2` |      +1.675 |      +1.503 |       +1.332 |    3.23% |              11.064× |           100.00% | `REJECT_CAPACITY` |
| `res_tug_xbrl:p18:K4` |      +1.631 |      +1.526 |       +1.420 |    3.24% |               6.856× |           100.00% | `REJECT_CAPACITY` |

### Fixed primary cost surface

| One-way fee (bp) | Sharpe |  CAGR | Max drawdown |
| ---------------: | -----: | ----: | -----------: |
|                0 | +1.675 | 5.50% |        5.92% |
|                2 | +1.606 | 5.27% |        6.06% |
|                5 | +1.503 | 4.92% |        6.27% |
|               10 | +1.332 | 4.35% |        6.61% |
|               15 | +1.161 | 3.77% |        7.23% |

## Validation and formal gates

The worker scored all 120 native paths on the full tape and for each of 20 splits. Native fold completeness was **true**: the fewest fills over all arms, phases and 5/10 bp costs were 65 on a train sample and 72 on a test sample. Fitting used mature, fully quoted intervals wholly in the permitted mask. The 555-session warmup supplied 27 intervals; the full review ended with learned bands of 15.65–17.62 bp.

The independent next-open evaluator passed all 23 rebuilt price-prefix checks. Native targets remained bitwise identical before both the price/SPY and original-filing shocks on the full tape and all 20 masks. The first altered filings were dated 2021-02-08. The filing-prefix comparison spans the extra full-session wait; the filing shock affected the blended books but not price-only arms.

Across all audited folds and the full tape, peak gross was 100.00%, forecast volatility 10.00%, and single-name diagonal share 10.00%. The largest dollar-neutrality error was 4.16e-16, and the largest sector/beta projection error was 1.10e-16. Unavailable names had no target weight. The maximum feasible gross sizing error was 6.66e-16.

The bootstrap used 20,000 synchronized CUDA stationary draws for both fee tiers, on the full review and independently in each held-out split. The mean block was 20 sessions and sources wrapped inside their contiguous segment. Tests compare the daily log growth of a 25% candidate allocation plus 75% equal-weight B0/Macro V3 with that reference alone. The 5 bp paired annual log-growth 95% interval was [-0.57%, +1.41%], which includes zero.

| Full-review bootstrap family | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ---------------------------- | --------------------: | ----------------------: |
| 12 phase-pooled arms         |     0.31973 / 0.38448 |       0.31833 / 0.38278 |
| 120 native phase paths       |     0.24114 / 0.33873 |       0.22964 / 0.32773 |

Recursive discovery scored all 12 phase-pooled arms and returned `REJECT_CAPACITY` for the fixed primary and no prospective e-BH evidence on reused development dates. Its capacity model is separate from the canonical fill replay. For the primary, capacity-adjusted median out-of-sample Sharpe was -0.162 and the capacity ceiling was zero. The matched MetaAllocator shadow replayed the phase-pooled primary against a control with identical B0, Macro V3, SHY carry and review dates. Treatment allocated to the candidate in 1,456/1,457 sessions.

Failed gates: `pbo`, `phase_pooled_pbo`, `prospective_e_bh`.

## Compute and evidence

The detached worker ran on **NVIDIA A100-SXM4-40GB** (`A100/SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`). Worker time after input admission was 114.183s, including the independent canonical replay. The lease was 60 minutes and input chunks were 180 KiB. After verified readback the session and runtime were deleted, and scoped runtime inventory was empty.

Preregistration and worker source were committed as `c11a76bf8004313fd427bbbb0249a18a7aa36c9f` before scoring. The immutable [source tree](https://github.com/proompteng/lab/tree/c11a76bf8004313fd427bbbb0249a18a7aa36c9f/services/bayn/research) binds the CUDA receipt. The development pack covers the exact 138-stock roster from 2016-01-04 through 2023-12-29 and review is 2018-03-19 through 2023-12-29 (1,457 sessions). The daily archive SHA-256 is `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`; the admitted stock and accounting panel SHA-256 is `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`.

Private S3 index: `s3://agents-artifacts/bayn-research-results/ALPHA-49/ec91bc9e49812df1960b8e0a2b40449f0a0e3558f7da604f9722222f10b6139f.artifact-index.json`. The index and every indexed object passed SHA-256 readback. The formal archive contains the registry, all 12 input/output pairs and both shadow input/output pairs. Git retains the aggregate record, not the CUDA checkpoint, logs or input panel.

| Evidence                 | SHA-256                                                            |
| ------------------------ | ------------------------------------------------------------------ |
| CUDA receipt             | `79165252226cc4b46f5da8c5cf646d820219f9ccdcd1616bc63c3c2471c1cfa8` |
| Canonical evaluation     | `5d025b438419238fe1d7f038b81412ed9db79f82251af5d11e2518021bfdd4f4` |
| Phase and fold matrices  | `208afafed367312d5b6ac6b188ee09a91dc4717f17391d423a915ef6de1c502c` |
| Ten-policy checkpoint    | `2ea32accef8911ea15b83a7e90c70962596b942bcbd9bb68cc58a15a355d3531` |
| Lease and cleanup record | `91780e8cd1a72c681f7d61218f8e18c78918e89968e94b9a9c6d8cf3fb7d2619` |
| Formal CLI archive       | `98d47c605debc2e6a5aebf9229048c7ac373bed031d902f2c52885ecf438598d` |
| Preregistration          | `bf2a81a82bf60849026b5a9a309710fa614ee43732bac66df2a1d022283a5746` |

Auto Ontology's research ledger showed no promotion for ALPHA-42, ALPHA-44, ALPHA-45 and ALPHA-46. See the [ALPHA-42 fee ablation](alpha42-overnight-intraday-diffkelly-gpu.md#full-preregistered-family) and the [ALPHA-46 exposure result](alpha46-high-deadband-diffkelly-gpu.md) for the motivation. The proposal is for review; it was not applied to the live catalog. The AgentRun memory gateway does not expose the optional database writer.

## Study design and reproduction

The study compares all 12 combinations of the two fixed expert mixes, two conviction exponents and three tranche depths. Each refit uses the ALPHA-42 fitter with only five residual and five tug policies. The initial band is 15 bp of NAV per name. The differentiable objective uses the 5 and 10 bp charges inside the drift-aware next-open interval. It adds no second fee penalty. The band remains trainable; no execution deadband is applied to the ensemble.

Each policy's raw score is standardized across available names before the five seeds are averaged. The two expert averages are standardized separately, as is the parameter-free ALPHA-18B quality composite. Missing accounting scores have zero standardized contribution. The two registered blends use residual/tug/quality weights of 1/0/0 and 0.45/0.25/0.30. The blend is standardized before applying the signed power. The quality composite uses the ALPHA-44 original issuer, accession, filing date and period matcher and waits one full trading session after filing.

Every offset has its own tranche history. On each R10 decision it equally averages up to the last `K` feasible tranches for that offset, including the fresh one, then reprojects at the decision close and resizes. The gross target is 1.00 unless the 10% annualized forecast volatility limit binds. Scalar sizing cannot reduce a single name's fraction of diagonal variance. When the neutral direction exceeds 10% share, the implementation alternates the existing ALPHA-35 concentration projection in diagonal-risk units with the neutral projection before sizing. A nonconvergent repair fails closed. The quote deferral rule applies to the entire pending rebalance, including the RTX gap.

Run from the repository root on Galactic with the existing archive, Colab and artifact identities. Use a private work directory and commit the registered protocol before scoring.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground context --format json
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(python -c 'import json,sys; print(json.load(open(sys.argv[1]))["path"])' "$W/pack.json")
study run_alpha49 fetch-facts "$W/facts"
study run_alpha49 prepare "$PACK" "$W/facts" "$W/inputs"
study alpha49_formal register "$W/registry"
study run_alpha49 gpu "$W/inputs" "$W/cuda"
study alpha49_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha49_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

Only the equity panel, SPY/SHY references, aligned baseline returns, filing-derived floats and a Parquet calendar witness go to Colab. No raw filings, crypto or post-cutoff observations are sent. The CUDA worker runs the unmodified canonical evaluator with `--defer-unquoted`; that evaluator's host accounting is the independent reference, not a replacement for CUDA training, scoring or bootstrap.
