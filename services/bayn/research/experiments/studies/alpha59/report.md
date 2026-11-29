# ALPHA-59: Public ETF beta-neutral, sector-capped K-tranches

**Verdict: NO_PROMOTION. Authority: OBSERVE. Sealed holdout looks: 0.**

The fixed `res_tug_xbrl:K4` primary passed **8/14** unchanged canonical development gates. Across ten separately traded phases it earned **+1.360609 / +1.274977 / +1.189352 Sharpe** at 5/10/15 bp, realized **4.140522%** annualized volatility at 5 bp, and added **+10.748865154 bp/year** of matched MetaAllocator shadow log growth. The 5 bp pooled correlation was **+0.211244209** to Macro V3 and **+0.027529440** to B0.

[Preregistration](../preregistrations/alpha59.json) · [Bound receipt](../receipts/alpha59-etf-macro-orthogonal-s10-gpu.json) · [Ontology proposal](alpha59-ontology-delta.json)

## Matched construction

ALPHA-59 reused the exact ALPHA-50 equity and original-vintage ALPHA-44 XBRL panel. ResidualExpert and TugExpert used the same training objective, width 12, seeds 42/217/441/809/1301, initial 15 bp band, zero additional turnover penalty and 10-session cadence. The parameter-free quality score, squared conviction, six mixes and K1/K4 same-phase tranches were unchanged. Different GPU architectures need not produce bitwise-identical fitted parameters.

The hedge estimates separate intercept OLS betas to SPY, TLT and HYG minus IEF. The trailing window is 126 trading sessions ending at the decision close, with at least 63 finite paired returns for a slope. The float64 basis spans those three betas and the intercept over available stocks. Sector correction caps each sector at 9.8% of current gross during repair and audits 10% absolute net. The same diagonal cone uses a 9.8% inner variance-share limit and a 10% audited limit. K4 repeats both repairs after averaging its existing tranches. The book then uses full feasible gross, capped at 100% gross and 10% forecast volatility. Macro V3 returns are used only in evaluation.

Neutrality applies to estimated exposures of the close-known targets. It does not guarantee that filled positions, stress-reweighted books, or realized net returns stay orthogonal to Macro V3. ALPHA-59 changed both the factor constraints and the sector cap relative to ALPHA-55, so this comparison cannot separate their effects.

## Matched development results

| Fixed primary at 5 bp             |        ALPHA-50 |      ALPHA-55 |         ALPHA-59 |
| --------------------------------- | --------------: | ------------: | ---------------: |
| Annualized volatility             |       3.273727% |       4.9568% |        4.140522% |
| Phase-pooled Sharpe               |          +1.528 |     +1.526805 |        +1.360609 |
| Traded NAV/year                   |       6.948847× |     6.701704× |        7.089423× |
| Phase-pooled Macro V3 correlation |          +0.094 |     +0.240715 |     +0.211244209 |
| Canonical gates passed            |           14/14 |          9/14 |             8/14 |
| Annualized standalone shadow lift | +9.217891814 bp | +15.568919 bp | +10.748865154 bp |

Against the registered rounded headline lifts, the ALPHA-59 deltas were **+1.530865154 bp/year** versus ALPHA-50 (+9.218) and **-4.820134846 bp/year** versus ALPHA-55 (+15.569). The exact-calendar 5 bp return correlation to the read-only ALPHA-50 path was **+0.795719228613**. Both ALPHA-50 terminal wealths reproduced exactly in the unchanged shadow CLI.

The four-sleeve replay (B0 + Macro V3 + ALPHA-50 + ALPHA-59) added **+19.966982077 bp/year** versus B0 + Macro V3 and **+10.749090263 bp/year** versus B0 + Macro V3 + ALPHA-50. These runs used identical review dates, B0, Macro V3 and SHY carry, with the existing 2.5% per-overlay and 5% aggregate shadow caps.

The preregistered hypotheses were `|rho_MacroV3| < 0.15` (missed), 4.2–4.8% realized volatility (missed), and 13–15 bp/year standalone shadow lift (missed). ALPHA-55's shared Macro V3 failure affected its primary gate and all four stress gates; it was not a single failed entry in the canonical receipt.

### Purged splits and canonical stresses

|   Fee | Pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive splits | Phase-zero Sharpe | Phase-zero PBO | Phase-zero DSR | Phase-zero positive splits |
| ----: | ------------: | ---------: | ---------: | ---------------------: | ----------------: | -------------: | -------------: | -------------------------: |
|  5 bp |     +1.360609 |      0.250 |   0.986086 |                   100% |         +1.416746 |          0.350 |       0.987614 |                       100% |
| 10 bp |     +1.274977 |      0.250 |   0.974905 |                   100% |         +1.331655 |          0.300 |       0.974920 |                       100% |

Canonical misses: `rho_MacroV3`, `pbo`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`.
Additional formal misses: `phase_pooled_orthogonal`, `prospective_e_bh`.
All four stress replays executed and cleared their Sharpe floors; they failed the Macro V3 correlation limit of 0.20.

| Canonical stress        | Sharpe, 5 bp | Sharpe, 10 bp | B0 correlation | Macro V3 correlation | Gate |
| ----------------------- | -----------: | ------------: | -------------: | -------------------: | ---- |
| `ex_top_1`              |    +1.364054 |     +1.278568 |      +0.017298 |            +0.216117 | fail |
| `inverse_vol_20`        |    +1.309143 |     +1.195941 |      +0.026629 |            +0.203549 | fail |
| `one_day_execution_lag` |    +1.410116 |     +1.325022 |      +0.022484 |            +0.214369 | fail |
| `phase_average`         |    +1.360609 |     +1.274977 |      +0.027529 |            +0.211244 | fail |

### All preregistered arms

Phase pooling averages daily net returns, not Sharpes. The 0 bp column still charges short borrow.

| Arm               |   0 bp |   2 bp |   5 bp |  10 bp |  15 bp | Vol at 5 bp | Traded NAV/year | Mean gross | Recursive verdict |
| ----------------- | -----: | -----: | -----: | -----: | -----: | ----------: | --------------: | ---------: | ----------------- |
| `res_only:K1`     | +0.833 | +0.758 | +0.647 | +0.461 | +0.275 |     4.4515% |         16.550× |   99.8867% | `REJECT_CAPACITY` |
| `res_only:K4`     | +0.768 | +0.735 | +0.685 | +0.603 | +0.520 |     4.3122% |          7.110× |   99.9552% | `REJECT_CAPACITY` |
| `tug_only:K1`     | +0.977 | +0.884 | +0.745 | +0.513 | +0.281 |     4.1629% |         19.295× |   99.9886% | `REJECT_CAPACITY` |
| `tug_only:K4`     | +0.961 | +0.922 | +0.865 | +0.768 | +0.672 |     4.2101% |          8.107× |  100.0000% | `REJECT_CAPACITY` |
| `xbrl_only:K1`    | +0.807 | +0.770 | +0.715 | +0.623 | +0.531 |     3.9148% |          7.198× |  100.0000% | `REJECT_CAPACITY` |
| `xbrl_only:K4`    | +0.829 | +0.801 | +0.759 | +0.689 | +0.619 |     3.8956% |          5.442× |  100.0000% | `REJECT_CAPACITY` |
| `res_tug:K1`      | +0.981 | +0.894 | +0.763 | +0.546 | +0.328 |     4.1082% |         17.851× |   99.9976% | `REJECT_CAPACITY` |
| `res_tug:K4`      | +0.996 | +0.960 | +0.907 | +0.817 | +0.728 |     4.0394% |          7.224× |  100.0000% | `REJECT_CAPACITY` |
| `res_xbrl:K1`     | +1.409 | +1.332 | +1.218 | +1.028 | +0.837 |     4.1391% |         15.770× |  100.0000% | `REJECT_CAPACITY` |
| `res_xbrl:K4`     | +1.330 | +1.296 | +1.244 | +1.157 | +1.070 |     4.0660% |          7.067× |  100.0000% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K1` | +1.476 | +1.395 | +1.273 | +1.071 | +0.869 |     4.1691% |         16.849× |  100.0000% | `REJECT_CAPACITY` |
| `res_tug_xbrl:K4` | +1.446 | +1.412 | +1.361 | +1.275 | +1.189 |     4.1405% |          7.089× |  100.0000% | `REJECT_CAPACITY` |

## Validation and limits

All 12 arms × 10 native phases were scored in each of 20 purged and embargoed CPCV splits. The native fold completeness flag was `true`. The smallest train/test fill counts across paths and fees were 65/72. The unchanged `bayn-playground evaluate --defer-unquoted` verified 23/23 canonical stock-price prefixes. The CUDA worker additionally verified 23/23 paired stock-plus-four-ETF and original-filing prefix checks, with filing-dependent paths changed in the suffix only. Next-open parity against the host oracle had maximum differences 4.441e-16 for returns, 4.441e-16 for turnover and 2.033e-20 for borrow.

Across every full-review and split target the basis retained rank four. Maximum absolute dollar, SPY-beta, TLT-beta and HYG-minus-IEF-beta errors were 2.706e-16, 3.999e-16, 4.877e-16 and 7.227e-16. The maxima were 9.8000010858% sector net, 9.9999948458% single-name diagonal share and 100.000000000000% gross, with no unavailable-name weight.

The 20,000 synchronized CUDA stationary draws used a mean block length of 20 and wrapped within contiguous test segments. They compare 25% candidate plus 75% equal-weight B0 and Macro V3 against the same reference, not against MetaAllocator.

| Full-review bootstrap family | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ---------------------------- | --------------------: | ----------------------: |
| 12 pooled arms               |   0.334283 / 0.399930 |     0.327984 / 0.395580 |
| 120 native phase paths       |   0.203790 / 0.325584 |     0.213939 / 0.321334 |

The primary's paired annual log-growth 95% intervals were [-0.465465%, +1.676544%] at 5 bp and [-0.556521%, +1.588750%] at 10 bp. Neither interval excludes zero.

The unchanged recursive discovery CLI returned `REJECT_CAPACITY` on the primary under its separate capacity and cost model. A retrospective cohort has no prospective e-BH evidence. The study does not authorize a sealed score, a deployment, or any capital.

## Compute and evidence

The live Colab CUDA worker ran on **NVIDIA A100-SXM4-80GB** (`A100/SHAPE_HIGHMEM`, CUDA 13.0, Torch 2.14.1+cu130) for 183.295s after admission. The runner tried eligible tiers in descending order, used 180 KiB digest-verified chunks and polled its detached process every 60 seconds. The result ZIP was **387,154 bytes**, read in **53.443s** with SHA-256 verified. It retained exact recursive-discovery and primary return vectors without full daily target or position matrices. The session and owned runtime were deleted and the final scoped runtime list was empty.

[Preregistered source](https://github.com/proompteng/lab/tree/c6977e8db808c5e19afbe627c76975525feaf82c/services/bayn/research). Review: 2018-03-19 through 2023-12-29 (1,457 sessions; 555 prior warm-up sessions). The market archive ended on 2023-12-29. Only the registered US stocks, public ETF closes and reference inputs were transferred. No crypto observations or sealed data were admitted.

Matched equity/accounting panel SHA-256: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`. Authenticated market export SHA-256: `d601ebca102e0651a4c19e462e661f7f21433fa172aa95f508ea9d66db425a0c`. ALPHA-50 path SHA-256: `d86067e5556eb344ef624c0d97eefc046277747b7380fc467cd91170b49f2c6d`.

Private index: `s3://agents-artifacts/bayn-research-results/ALPHA-59/d7ccb6ad71b2a8e452d012d8db791328b62cc756bee26a3a1c4ddfc68dd17241.artifact-index.json`. Every indexed object and the index passed SHA-256 readback. The formal archive includes the registry, all recursive and shadow CLI inputs and results, and the schema-validated ontology delta proposal.

| Evidence         | SHA-256                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `canonical.json` | `12e0dcaccc36778f9f93419c412bc49fd9d429ae417bc1bb0b256844591be2e0` |
| `gpu.json`       | `bcbf5c28e15e22af9f283b179af9b3d144b5fce8a2077d0e23792c335f29e0fb` |
| `phases.npz`     | `7ab0e46fa493429924fc17add8238ce58d9b6abbe1fc361427b3f85e2e7ffb48` |
| `result.zip`     | `a7cb75d545144a566549b2b208c86addb715ac8a00c515cb42250d638ec331ee` |
| `formal`         | `af4b0e0285603de32ba07a85d91f2f51de9070e954ad1d8354b8086a451c5289` |

Auto Ontology provided read-only evidence on the control studies. The delta is published with the private artifacts and proposed here for review; the runner has no live ontology catalog writer or Bayn research database write tool. The Git ledger holds the canonical result.

## Reproduce

Use the preregistered commit, a fresh private working directory and the existing archive, Colab and artifact identities.

```sh
umask 077
W=$(mktemp -d)
study() {
  uv run --directory services/bayn/research python -m "bayn_research.experiments.$@"
}
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha56 "$W/market.json.gz")
study run_alpha59 fetch-facts "$W/facts"
study run_alpha59 prepare "$W/market.json.gz" "$W/facts" "$W/inputs"
study alpha59_formal register "$W/registry"
study run_alpha59 gpu "$W/inputs" "$W/cuda"
study alpha59_formal evaluate "$W/market.json.gz" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha59_formal publish "$W/inputs" "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```
