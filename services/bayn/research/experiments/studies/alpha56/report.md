# ALPHA-56: Peer flow, macro-beta repricing, and vintage quality

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed looks: 0.**

The fixed `leadlag_macro_qmj:K4` earned **+0.106 / -0.022 Sharpe at 5 / 10 bp** across ten independently traded offsets.
The 5 bp Pearson correlation to the registered ALPHA-50 primary was **+0.135145571878**.
In the matched MetaAllocator shadow, ALPHA-56 alone changed annualized log growth by **-2.354550 bp/year**.
Adding it to the book already containing ALPHA-50 changed annualized log growth by **-2.266859 bp/year**.
The full four-sleeve book was **+6.951032 bp/year** versus B0 + Macro V3.

[Preregistration](../preregistrations/alpha56.json) · [Bound receipt](../receipts/alpha56-leadlag-macrobeta-qmj-gpu.json) ·
[Auto Ontology proposal](alpha56-ontology-delta.json)

## Fixed primary and controls

The 12-arm grid crossed six signal mixes with K1 and K4 at squared conviction. Both neural expert banks used width 16,
seeds 0–4, R10, a 15 bp initial band, no second turnover penalty, and no macro mask. QMJ used no fitted parameters.
The first feature session followed 252 sessions; model fitting retained the ALPHA-50 walk-forward training warmup of
555 sessions. The review ran from 2018-03-19 through 2023-12-29 (1,457 sessions).
The book used the existing 11-sector + SPY beta projection, 0.098/32 diagonal-risk repair, feasible full-gross sizing
with a 10% forecast-volatility cap, and same-phase tranche averaging followed by re-projection and re-sizing.
The primary averaged 100.00% target gross, realized 3.63% annual volatility
at 5 bp and traded 9.310× NAV/year (K1 control 22.171×).

| Fee (bp) | Pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive test splits | Canonical Sharpe | Canonical PBO | Canonical DSR | Canonical positive test splits |
| -------: | ------------: | ---------: | ---------: | --------------------------: | ---------------: | ------------: | ------------: | -----------------------------: |
|        5 |        +0.106 |      0.550 |      0.251 |                         65% |           +0.171 |         0.500 |         0.299 |                            60% |
|       10 |        -0.022 |      0.400 |      0.069 |                         40% |           +0.043 |         0.300 |         0.110 |                            45% |

Pooled Sharpe uses the mean daily return from the ten already executed offsets, not a mean of Sharpes.
The 5 bp correlations to B0 and Macro V3 were **-0.004578389008** and **+0.027924337447**.
The primary's canonical development gates passed **5/14**.
Failed canonical gates: `sharpe_5bp`, `sharpe_10bp`, `pbo`, `dsr`, `positive_folds`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`.
Failed combined development/formal gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `pbo`, `phase_average`, `phase_pooled_dsr`, `phase_pooled_pbo`, `phase_pooled_positive_folds`, `phase_pooled_sharpe_10bp`, `phase_pooled_sharpe_5bp`, `positive_folds`, `positive_joint_incremental_log_growth`, `positive_shadow_marginal_log_growth`, `prospective_e_bh`, `sharpe_10bp`, `sharpe_5bp`. No variant replaces the fixed primary.

| Arm                    | Sharpe 0 bp | Sharpe 2 bp | Sharpe 5 bp | Sharpe 10 bp | Sharpe 15 bp | 5 bp traded NAV/year | Recursive verdict |
| ---------------------- | ----------: | ----------: | ----------: | -----------: | -----------: | -------------------: | ----------------- |
| `leadlag_only:K1`      |      -0.005 |      -0.191 |      -0.471 |       -0.937 |       -1.401 |               27.902 | `REJECT_CAPACITY` |
| `leadlag_only:K4`      |      +0.199 |      +0.119 |      -0.001 |       -0.202 |       -0.402 |               12.560 | `REJECT_CAPACITY` |
| `macro_beta_only:K1`   |      +0.120 |      +0.063 |      -0.021 |       -0.162 |       -0.303 |               14.093 | `REJECT_CAPACITY` |
| `macro_beta_only:K4`   |      -0.029 |      -0.057 |      -0.100 |       -0.172 |       -0.244 |                7.422 | `REJECT_CAPACITY` |
| `qmj_only:K1`          |      +0.310 |      +0.272 |      +0.216 |       +0.121 |       +0.027 |                6.273 | `REJECT_CAPACITY` |
| `qmj_only:K4`          |      +0.299 |      +0.271 |      +0.228 |       +0.156 |       +0.084 |                4.736 | `REJECT_CAPACITY` |
| `leadlag_macro:K1`     |      +0.060 |      -0.068 |      -0.260 |       -0.579 |       -0.898 |               24.592 | `REJECT_CAPACITY` |
| `leadlag_macro:K4`     |      +0.140 |      +0.089 |      +0.014 |       -0.111 |       -0.236 |               10.545 | `REJECT_CAPACITY` |
| `leadlag_qmj:K1`       |      +0.035 |      -0.129 |      -0.374 |       -0.783 |       -1.190 |               23.510 | `REJECT_CAPACITY` |
| `leadlag_qmj:K4`       |      +0.304 |      +0.237 |      +0.136 |       -0.033 |       -0.201 |                9.912 | `REJECT_CAPACITY` |
| `leadlag_macro_qmj:K1` |      +0.050 |      -0.078 |      -0.272 |       -0.594 |       -0.915 |               22.171 | `REJECT_CAPACITY` |
| `leadlag_macro_qmj:K4` |      +0.234 |      +0.183 |      +0.106 |       -0.022 |       -0.151 |                9.310 | `REJECT_CAPACITY` |

## Causality, stresses, and allocation

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         +0.252 |          +0.131 | fail |
| `inverse_vol_20`        |         +0.076 |          -0.083 | fail |
| `one_day_execution_lag` |         +0.209 |          +0.082 | fail |
| `phase_average`         |         +0.106 |          -0.022 | fail |

Canonical replay used next-open whole-order quote deferral for the archived RTX gap and charged 50 bp/year on
calendar-day short borrow. The CUDA and canonical phase-zero split ranks and primary cost surfaces matched.
All 20 splits covered 12 arms at 10 native offsets (complete: `true`;
minimum train/test fills 65/72). Maximum CUDA/host next-open discrepancies were
4.44e-16 returns, 6.66e-16 turnover and
1.69e-20 short borrow.
Canonical price probes passed 23/23. Independent native probes passed
23/23 stock/ETF prefixes and 23/23
point-in-time filing prefixes; 23/23 passed the combined native criteria.
The midpoint filing shock changed 60 native review paths, and it could not enter a signal until a full
following session had passed. Across full and fold fits, maximum sector/beta error was
6.34e-17;
unavailable stocks had no target weights.

| 20,000-draw synchronized CUDA bootstrap | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| --------------------------------------- | --------------------- | ----------------------- |
| 12 pooled arms                          | 0.98060 / 0.98575     | 1.00000 / 1.00000       |
| 120 native paths                        | 0.98395 / 0.98920     | 1.00000 / 1.00000       |

The 95% annual paired log-growth intervals for a 25% sleeve against the equal-weight incumbent reference were
[-1.8084%, +0.4286%] at 5 bp and [-1.9250%, +0.3117%] at 10 bp.
Neither the bootstrap nor the research shadow substitutes for prospective evidence.

| Matched shadow                                | Annualized log-growth lift vs B0 + Macro V3 (bp) |
| --------------------------------------------- | -----------------------------------------------: |
| + ALPHA-56                                    |                                     -2.354549549 |
| + ALPHA-50                                    |                                     +9.217891814 |
| + ALPHA-50 and ALPHA-56                       |                                     +6.951032459 |
| Joint minus the ALPHA-50 three-sleeve control |                                     -2.266859355 |

These are differences in realized log wealth in the same unchanged MetaAllocator CLI, not allocations
authorized for deployment. All four replays used the same dates, B0, Macro V3, SHY carry and policy, including a
2.5% cap per research overlay and a 5% aggregate cap. The ALPHA-50-only input and baseline control matched the
registered ALPHA-50 shadow inputs for all sessions. The paired 5 bp return vector was read from the
[ALPHA-50 registered index](s3://agents-artifacts/bayn-research-results/ALPHA-50/9461e15087d986ddaab7843d9dfc063961ac5903bb088b5d67145108fd870bd2.artifact-index.json) (SHA-256-verified, exact date alignment).
Treatment allocated to ALPHA-56 in 1456/1457 sessions.

The unmodified recursive-discovery CLI scored all 12 candidates using its separate execution-cost and capacity
model. ALPHA-56's primary result was `REJECT_CAPACITY`; its retrospective dates provided no prospective e-BH evidence.
The primary's recorded reasons were:

- CPCV/PBO failed (pbo=0.000, medianOosSharpe=-0.1626)
- DSR/HAC failed (dsr=0.000, hacDsr=0.000, trials=12)
- Incremental log-growth below hurdle (-0.000638 < 0.00005)
- Insufficient marginal portfolio log-growth (deltaG=0.00e+0, ortho=false)
- Capacity exhausted at targetAumUsd=250000 (ceiling=0)

## Data, mechanisms, and provenance

The registered SIP archive, DIA/UUP supplements, and B0/Macro V3 baselines supplied a strictly development-only
projection of 138 S&P 100 equities and 23 US-listed ETFs, ending 2023-12-29. No crypto prices or sealed tape were
read. No intraday price data or SEC documents were sent to Colab. The model inputs were OHLCV/VWAP, aligned
ETF references, causal filing-derived floats, baseline returns and an authenticated calendar witness. The learned
experts do not take any ALPHA-50 residual-momentum, session-tug or legacy risk feature, or any ALPHA-54
lottery, anchoring, FIP or YoY accounting-delta feature. This is feature separation, not a claim that upstream
prices or accounting fields are disjoint.

- Peer flow adapts [Hou (2007)](https://doi.org/10.1093/revfin/hhm003),
  [Campbell, Grossman, and Wang (1993)](https://doi.org/10.2307/2118454), and
  [Gervais, Kaniel, and Mingelgrin (2001)](https://doi.org/10.1111/0022-1082.00349).
- Macro repricing uses ETF proxies rather than fundamental macro releases, following the systematic exposure idea in
  [Chen, Roll, and Ross (1986)](https://doi.org/10.1086/296344). It fits rolling residual-return betas, lags
  them before accumulating 21-session implied return, and estimates a separate joint four-factor R².
- Accounting combines available-component z-scores from original-vintage SEC quarters and conservative asset growth,
  adapting [Asness, Frazzini, and Pedersen (2019)](https://doi.org/10.1007/s11142-018-9470-2) and
  [Cooper, Gulen, and Schill (2008)](https://doi.org/10.1111/j.1540-6261.2008.01370.x).
  Later restatements never replace the first admissible vintage.

Colab used **Tesla T4** (`T4/SHAPE_STANDARD`; CUDA `13.0`,
Torch `2.14.1+cu130`). The detached worker took 190.723s after input admission.
It transferred verified ≤180 KiB input chunks, polled the worker every 60s and read back a
**355,149-byte** result ZIP in 20.653s. No CPU training or bootstrap fallback ran.
The owned session and runtime were deleted and the scoped inventory was empty.
The exact archived daily paths are all 12 arms at 0 bp and the primary at all five fees, plus all arms' native phase
and fold statistics, bootstrap evidence, all fee metrics and the ten-policy checkpoint.

[Preregistered source](https://github.com/proompteng/lab/tree/03dbf897dd1697196b486851286e6787db34673f/services/bayn/research).
Development export SHA-256: `d601ebca102e0651a4c19e462e661f7f21433fa172aa95f508ea9d66db425a0c`; market panel:
`80498d76883fad87c4b7a15c85e274f5b7fa22b3edaf9231cb11fb2ccb4a76a0`; filing snapshots: `912c266f65b3103c2bddb606b8eb10cc79c1b34e25dc96e578a147a17d4de9bf`.
Private index: `s3://agents-artifacts/bayn-research-results/ALPHA-56/c940e1fe8537048c08d481cc56fa093e5cc2c92c55fb526fd143c68a5e448b4d.artifact-index.json`. Every indexed object and the index passed SHA-256 readback.

| CUDA output    | SHA-256                                                            |
| -------------- | ------------------------------------------------------------------ |
| canonical.json | `bccb35baaba5c368ea6e086c18cc5c42d655b39e6d1610a7c801ac0b03a0b448` |
| checkpoint.npz | `14df5761b9b38ff0cc47ec6dcabe55c8bd6051c94f242c3870c6dc8cbca00843` |
| gpu.json       | `00ffe76b293fd54a252529370baec4acbb6fc3b20670970a2deffe36545cc7b8` |
| phases.npz     | `8e9583a3018255d349b82b5c73f8ce636ac4a51e17797dc7c1c976341b2e99ad` |
| progress.log   | `fe1c75831153c3c53e17a5d10bb17457d8784ca51c8939bd445f2cb0a0d00304` |

Auto Ontology was used to verify the recorded peer verdicts. The schema-validated ontology delta is a reviewable
proposal, not a live catalog mutation or authority grant. This run had no research database write tool; Git holds
the single canonical ALPHA-56 ledger row.

## Reproduce

Check out the bound source revision and use the existing read-only archive, authorized Colab, and private artifact
identities. Use a fresh private scratch directory and run the commands in this order:

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground context --format json
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha56 "$W/market.json.gz")
study run_alpha56 fetch-facts "$W/facts"
study run_alpha56 prepare "$W/market.json.gz" "$W/facts" "$W/inputs"
study alpha56_formal register "$W/registry"
study run_alpha56 gpu "$W/inputs" "$W/cuda"
study alpha56_formal evaluate "$W/market.json.gz" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha56_formal publish "$W/inputs" "$W/cuda" "$W/registry" "$W/formal" "$W/artifact-index.json"
```
