# ALPHA-28: point-in-time XBRL payout and SIP fusion

**NO_PROMOTION.** `quality-R126-iv` led the preregistered family with **+0.071997**
Sharpe at 5 bp and **+0.041975** at 10 bp. The TypeScript recursive evaluator returned
`REJECT_CAPACITY`. Adding the selected sleeve to the formal shadow allocator changed annualized
log growth by **-2.1415 bp** relative to its B0 + Macro V3 control. No execution or capital authority
changed.

## Study design and admitted data

The [preregistration](../protocols/alpha28-xbrl-payout-gpu.md) fixed the ten-trial family, costs, selection rule and
stresses before scoring. The first eight trials cross two accounting composites, two review cadences and two sizing
rules. The other two are a standalone SIP control and a fixed 50/50 fusion. There are no supervised fits or learned
factor weights. The eligible names use only US-listed shares. B0, Macro V3 and SHY use ETF data; none of the study
inputs or allocations uses a crypto asset.

The 138-stock sample is the signed SP100 research roster, not a claim about historic S&P 100 membership. All 138
issuers had admitted SEC USD facts. The quality control implements the four ratios specified for this study, not a
literal replication of ALPHA-18B's sequential ROA and SUE recipe. Profitability follows the intuition in
[Ball et al.](https://faculty.tuck.dartmouth.edu/images/uploads/faculty/joseph-gerakos/Ball%2C_Gerakos%2C_Linnainmaa%2C_et_al._2016.pdf).
The asset-growth rank follows [Cooper, Gulen and Schill](https://doi.org/10.1111/j.1540-6261.2008.01370.x). Dollar
net payout is a split-safe alternative to a share-count change, not a direct replication of
[Pontiff and Woodgate](https://onlinelibrary.wiley.com/doi/abs/10.1111/j.1540-6261.2008.01335.x). Payout requires all
three filed USD legs and the same annual duration. Omission does not mean zero. Reporting vintages do not cross
legal issuers; same-day conflicts stay missing.

The pinned SIP manifest lists 46 equity trading lines, but only 43 have development bars. ALAB, GEV and SNDK stay
in the roster with no fabricated histories. Eighteen of the SIP names overlap the 138-stock roster. The fused
book nets their target exposures in one 166-symbol panel. The 5-minute feature export keeps the exact daily
VWAP-imbalance Lévy area, mid/session variance statistics and observed final-print returns. Colab computes the
trailing features, ranks, batched lead-lag graph, sizing, replay and CPCV reductions from those statistics. It does
not receive the full intraday tape. Extra SIP names trade only on an observed RTH slot-0 opening quote.
Daily data are vendor-adjusted. The fixed sector map, limited SIP breadth, short-locate assumptions and incomplete
accounting coverage limit what these development results establish.

The registered quote policy makes the four sessions from March 31 to April 3, 2020 unavailable for RTX around the
[announced merger and spin-offs](https://investors.rtx.com/news-releases/news-release-details/raytheon-and-united-technologies-obtain-all-regulatory-approvals).
This is an archive restriction, not a claim that RTX did not trade on April 3. The existing canonical replay
defers the whole order if an intended or held name has no valid open. It retains the held mark until an actual
quote returns and realizes the gap then. No later mark prices an earlier order. Development date checks run
before market arrays are used. The separate restricted data were never opened or used. Sealed looks: **0**.

## Canonical development results

All 2,012 sessions end on 2023-12-29. The issuer packet retained 166,210 filed USD observations.
Net payout was finite for 57,059 stock-sessions across 40 issuers. The other
98 issuers still contributed wherever their quality or asset-growth data qualified. The archival B0 and Macro V3
comparison is aligned at 5 bp per side, including for trials evaluated at other costs.

| Trial                  |   0 bp SR |   2 bp SR |   5 bp SR |  10 bp SR |  15 bp SR |
| ---------------------- | --------: | --------: | --------: | --------: | --------: |
| `augmented-R126-equal` | -0.329737 | -0.342989 | -0.362846 | -0.395870 | -0.428790 |
| `augmented-R126-iv`    | -0.139697 | -0.154566 | -0.176853 | -0.213942 | -0.250940 |
| `augmented-R63-equal`  | -0.310860 | -0.332554 | -0.365055 | -0.419094 | -0.472938 |
| `augmented-R63-iv`     | -0.139473 | -0.164168 | -0.201171 | -0.262709 | -0.324031 |
| `fusion-R21-iv`        | -0.028937 | -0.068136 | -0.126822 | -0.224177 | -0.320724 |
| `quality-R126-equal`   | -0.063812 | -0.074689 | -0.091000 | -0.118165 | -0.145296 |
| `quality-R126-iv`      | +0.102026 | +0.090015 | +0.071997 | +0.041975 | +0.011971 |
| `quality-R63-equal`    | -0.176181 | -0.193963 | -0.220615 | -0.264964 | -0.309206 |
| `quality-R63-iv`       | -0.043286 | -0.063524 | -0.093860 | -0.144348 | -0.194721 |
| `sip-R21-iv`           | +0.035006 | +0.001490 | -0.048737 | -0.132223 | -0.215268 |

The best augmented arm, `augmented-R126-iv`, scored -0.176853 at 5 bp; the best quality arm,
`quality-R126-iv`, scored +0.071997. The added factors did not improve their matched quality controls.
The selected candidate's one-way turnover was
0.6999×/year. Its 5 bp correlations were +0.055071 to B0 and
-0.001356 to Macro V3. At a fixed 25% weight it changed the aligned 50/50 baseline's development
Sharpe by +0.001369. That comparison is separate from the shadow allocation.

| Cost  | CPCV PBO |      DSR | Positive selected test folds |
| ----- | -------: | -------: | ---------------------------: |
| 5 bp  | 0.400000 | 0.345199 |                         8/15 |
| 10 bp | 0.266667 | 0.313623 |                         8/15 |

CUDA fold estimates matched the CPU canonical estimates and their PBO decisions. Failed gates:
`dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `pbo`, `phase_average`, `positive_folds`, `sharpe_10bp`, `sharpe_5bp`. No sealed replay was requested.

| Stress                  |   5 bp SR |  10 bp SR |
| ----------------------- | --------: | --------: |
| `ex_top_1`              | +0.061282 | +0.032098 |
| `inverse_vol_20`        | +0.072302 | +0.022809 |
| `one_day_execution_lag` | +0.068252 | +0.038034 |
| `phase_average`         | +0.024049 | -0.006026 |

All **42/42** canonical phase offsets priced; none were discarded. The 5 bp phase Sharpes
ranged from -0.132387 to +0.147883. The headline held an unquoted name for 4
sessions at 5 bp; it traded no stale mark. Canonical ex-top-1 removed `COP`. The independent GPU
single-stock exclusion screen dropped the selected book's worst name, `SNPS`, to
-0.037203 at 5 bp. The canonical ex-top-1 reweights sides, so it need not match the GPU omission.
The selected maximum target weight was 1.304%.

The full sample and CPCV probes preserved 18/18 target prefixes bit for bit.
The separate execution audit also preserved pre-open intents and actual opening-order units at 2018-01-04 (131 names), 2020-01-07 (136 names), 2022-01-05 (136 names)
after shocks to same-day closes and future prices, filings and SIP statistics.

### SIP fusion and MSTR

The 5 bp standalone SIP path had correlation -0.018759 with the augmented
R63 inverse-volatility path, -0.020980 with B0, and
+0.049488 with Macro V3. The fusion's correlations with B0 and Macro V3 were
-0.001877 and +0.022271.

| Sensitivity                                 |   5 bp SR |  10 bp SR |
| ------------------------------------------- | --------: | --------: |
| SIP, all names                              | -0.048737 | -0.132223 |
| SIP, graph and book rebuilt without MSTR    | +0.202630 | +0.115747 |
| Fusion, all names                           | -0.126822 | -0.224177 |
| Fusion, graph and book rebuilt without MSTR | +0.089512 | -0.011039 |

Removing MSTR improved both SIP books but did not make fusion profitable at 10 bp. The sensitivity does not
enter candidate selection.

## Formal evaluations

`bayn-playground formal-eval` passed the selected and all ten family return series at 0 bp, after borrow, to
the unchanged recursive cost and risk laws. The runtime verified committed cohort digest
`143439a46e052750fd0ed910e27631131d1c404a70e1d3bbfa17151bcb3531a2`. The existing cohort already uses the entire lifetime alpha budget, so
`retrospective-only` gives diagnostics without adding a member, granting a cohort budget, supplying prospective
e-values, or creating an authority verdict. The full registry was not changed.

| Recursive diagnostic                           |             Value |
| ---------------------------------------------- | ----------------: |
| CPCV splits / PBO                              |     15 / 0.000000 |
| DSR / HAC-DSR                                  |             0 / 0 |
| Incremental daily log growth                   |     -0.0006776042 |
| Matrix log-growth lift                         |                 0 |
| Minimum prior-20-session ADV on risk increases | USD 22,686,754.47 |
| Capacity-adjusted expected daily return        |     -0.0005901463 |
| Estimated capacity                             |          USD 0.00 |

The recursive evaluator charges its own daily 5 bp linear and 15 bp impact-coefficient model. Its capacity and
growth estimates are not the per-trade canonical fee simulation. The capacity statistic uses risk-increasing
fills only. The selected book had no reduction-only reopening fill without prior ADV. The statistic does not
establish liquidation capacity or model the OTC prints missing from the SIP tape.

`run-meta-allocator-shadow.ts` evaluated two matched 2,012-session inputs with exact CPPI, experiment-first
then promoted-sleeve water filling, and realized SHY residual returns. The two aggregate incumbents use
distinct research-only ownership labels so this comparison is **not** a single-account symbol-ownership
check. Candidate and incumbent sleeves are already net of 5 bp per-side trading costs. The replay reserves
USD 1 in its CPPI bound but adds no portfolio-level transaction costs.

| Shadow quantity                | B0 + Macro V3 | B0 + Macro V3 + ALPHA-28 |
| ------------------------------ | ------------: | -----------------------: |
| Cumulative log growth          |  0.2522207349 |             0.2505109649 |
| Mean residual carry weight     |    10.000000% |                7.500000% |
| Mean experiment opening weight |     0.000000% |                2.500000% |
| Barrier-surviving sessions     |     2012/2012 |                2012/2012 |

The marginal cumulative log growth was -0.0017097701; annualizing on a 252-session basis gives
-2.1415 bp/year. The output grants no live capital authority.

## Live Colab and artifact readback

The live device was **Tesla T4**, compute capability 7.5, CUDA
13.0, PyTorch 2.14.1+cu130, Triton 3.8.0. It reported 15,637,086,208 bytes of
device memory and 776,164,864 bytes of peak Torch allocation. L4 allocation rejection:
`FAILED_PRECONDITION`. A warmed, synchronized sweep of all ten target builders,
next-open replays and CPCV reductions took a median 2.8123 s on the Colab CPU (2 threads)
and 0.2274 s on CUDA, a 12.366× ratio. Upload, cold compilation and the stress replays are not
in the timing. Maximum CPU/CUDA differences were 1.73e-17 in weights,
6.47e-13 in daily returns and 1.99e-09 in fold Sharpe.

The input tensor was 9,285,518 bytes. The code/data payload was 9,314,241 bytes in
57 writes of at most 163,840 raw bytes through the existing 4 MiB bridge.
The executor returned `colab_tool_error` for the following raw request sizes before the paced fallback:
3,133,440 bytes, 786,432 bytes.
Both ends checked the tensor and code/data digests. The Colab source commit was `46cfdb6292d03daa9e630f3d51474083088fec7f`.
The canonical run verified the identical staged payload after reconciling with main. The session and runtime were deleted and the scoped
`list_runtimes` returned **`[]`**.

| Identity                    | SHA-256                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| Development NPZ             | `e639af6e4249dda5f68f4139e70b9eab05afda31455b88cc1fd3b7283c87f9de` |
| Registered 5m SIP object    | `b077755a745238dad9e64234e9ca4cde63b08808aeb9fef4cf74210af349b141` |
| CompanyFacts packet         | `5fe64f976f4cd415119d06883cd9d29fba67aff5ba97ab1710d484dd5f69c33c` |
| Canonical preregistration   | `eeaeb4ce654a7764d0ad39f7830382a66461601c56f5f2d4f26918b9db905ad4` |
| Formal manifest             | `a3159e6efa5ec3c0e2a9cf01956674a66f4fe0bb1df29dd8c2788ce2a9888306` |
| Colab code + input transfer | `c716552a6959b9ba9f1e97ea9fef87359f844c9972d5675cb99423c59517acbf` |

Signed GET readbacks of the following private artifacts matched their expected SHA-256 and size. No raw
market inputs or GPU checkpoints are in Git.

The first replay is invalid for Snowflake. It reported 793 stale holding sessions on its reused ticker and could not
supply prior ADV at reopening. The correction removes 27,918 pre-IPO `SNOW` bars,
before feature construction or execution, at the
[SEC-documented listing date](https://www.sec.gov/Archives/edgar/data/1640147/000164014722000023/snow-20220131.htm).
The ten trial recipes and selection rule did not change. The original [canonical replay](s3://agents-artifacts/bayn-research-experiments/alpha28/4facc2a95bd1d850517ef082fa8311858b08c29a005bbbc246e18938813990ee.json.gz)
and [GPU diagnostics](s3://agents-artifacts/bayn-research-experiments/alpha28/38a9987349cc562f8c060d9242f96925ae3ac3e5ba35fb64d78d605bcea80d04.json.gz) are available privately as rejected evidence, not a second independent
sample. By contrast, SMCI remained the same issuer through its
[documented Nasdaq suspension](https://www.sec.gov/Archives/edgar/data/1375365/000137536520000064/smci-2020630x10k.htm).
The research replay did not supply the missing OTC marks.

| Artifact                   | Location                                                                                                                                           | SHA-256                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `canonical.json`           | [Private object](s3://agents-artifacts/bayn-research-results/ALPHA-28/e0eaeaa5844556b2f43d79cd597815f26a8ef2d194439e66cdc02033f8e2262e.json)       | `e0eaeaa5844556b2f43d79cd597815f26a8ef2d194439e66cdc02033f8e2262e` |
| `formal.json`              | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/5e36342b13aac1c91b71582a3481f5386dfe8a767716fdff6d7a705fb3ceafb3.json.gz) | `5e36342b13aac1c91b71582a3481f5386dfe8a767716fdff6d7a705fb3ceafb3` |
| `fusion.json`              | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/44a01f95621bd9c637a72e25459ebae95a6f618507bce103218e5914a99ff988.json.gz) | `44a01f95621bd9c637a72e25459ebae95a6f618507bce103218e5914a99ff988` |
| `gpu-checkpoint.npz`       | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/6e60a61fb9f3dd021148d0680c0544d6306710d038aa96ca3ab9f7da37460e2c.npz)     | `6e60a61fb9f3dd021148d0680c0544d6306710d038aa96ca3ab9f7da37460e2c` |
| `gpu.json`                 | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/db1f999e43899cd7725f45322cca2a1235b58273dcd5e4d5e604f9fbf4b573f2.json.gz) | `db1f999e43899cd7725f45322cca2a1235b58273dcd5e4d5e604f9fbf4b573f2` |
| `inputs.json`              | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/86b6ae1409cc70e264dd64d572049303aca66a292344672c38f79e2dd6c624d7.json.gz) | `86b6ae1409cc70e264dd64d572049303aca66a292344672c38f79e2dd6c624d7` |
| `liquidity.json`           | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/7c22398a257bbb9005db27f74c551285b63e34bbce81d96783634849e2e20949.json.gz) | `7c22398a257bbb9005db27f74c551285b63e34bbce81d96783634849e2e20949` |
| `prefix-audit.json`        | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/1b2a980efef3986ba4d16c1c2f83a7f1bdda0cab4c487d6472fa882a8be8f012.json.gz) | `1b2a980efef3986ba4d16c1c2f83a7f1bdda0cab4c487d6472fa882a8be8f012` |
| `shadow-control.json`      | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/20625d8d9d2ee3cc80e38951d682d574f04bdddea233d33b523a8f7c637a5564.json.gz) | `20625d8d9d2ee3cc80e38951d682d574f04bdddea233d33b523a8f7c637a5564` |
| `shadow-with-alpha28.json` | [Private object](s3://agents-artifacts/bayn-research-experiments/alpha28/d20d18cc791321250e688888db61d381edc59a5cab158cffb7ac033e22d73290.json.gz) | `d20d18cc791321250e688888db61d381edc59a5cab158cffb7ac033e22d73290` |

Auto Ontology had a catalog for Bayn, but the matching Intraday Alpha Baseline Preparation term is a
preparation record, not the SIP or CompanyFacts archive. The delta is a proposal, not a live catalog change.
The Run's memory gateway did not advertise `record_research_experiment`; no research database write was attempted.

## Reproduce

Use the exact code commit `46cfdb6292d03daa9e630f3d51474083088fec7f` and a new private scratch directory, `$WORK`. Place the authenticated
SP100 daily and SIP manifests at `$WORK/daily-manifest.json` and `$WORK/MANIFEST.json`. Use the approved
Galactic archive identity and the runner's Colab bridge. The first command authenticates the SIP object and
exports only the development interval and equity/ETF benchmarks.

```sh
bun services/bayn/research/scripts/alpha14-inputs.ts alpha28 "$WORK/market.json.gz" "$WORK/rth.tsv"
baynpy() { uv run --locked --directory services/bayn/research --extra dev --extra gpu python "$@"; }
baynpy -m bayn_research.data.xbrl_payout "$WORK/daily-manifest.json" "$WORK/companyfacts.json.gz"
baynpy -m bayn_research.data.alpha28 "$WORK" "$WORK/inputs.npz" > "$WORK/inputs.json"
baynpy -m bayn_research.experiments.run_alpha28 colab "$WORK"
baynpy -m bayn_research.experiments.run_alpha28 score "$WORK"
uv run --directory services/bayn/research bayn-playground formal-eval "$WORK/formal-input.json" --output "$WORK/formal.json"
bun services/bayn/tools/run-meta-allocator-shadow.ts --input "$WORK/shadow-control-input.json" > "$WORK/shadow-control.json"
bun services/bayn/tools/run-meta-allocator-shadow.ts --input "$WORK/shadow-with-alpha28-input.json" > "$WORK/shadow-with-alpha28.json"
baynpy -m bayn_research.experiments.run_alpha28 publish "$WORK"
```

Publication requires authorized private artifact writes. Fresh CompanyFacts pulls can differ, so recheck the
admitted source digests before comparing results. The device and wall-clock timings are observations from one
Colab host, not an availability or speed guarantee.
