# ALPHA-42: Session tug-of-war and differentiable net-of-cost Kelly

## Summary

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The preregistered `full` ensemble measured **+0.207** Sharpe at 5 bp and **-0.080** at 10 bp. Its fixed 25% paired allocation changed cumulative dev log-growth by **-0.04199**; the matched formal allocator shadow lift was **-2.501 bp/year**.

The live Google Colab **Tesla T4** (`T4/SHAPE_STANDARD`) ran all 12 arms × 5 seeds and 20 CPCV splits. The worker reported 144.5s wall time, PyTorch `2.14.1+cu130`, CUDA `13.0`, a 60-minute lease and 180 KiB upload chunks. The owned session and runtime were deleted and the runtime list was empty after cleanup.

## Registered gates

| Metric                                          |                                            Measured | Requirement                        |
| ----------------------------------------------- | --------------------------------------------------: | ---------------------------------- |
| Sharpe at 5 bp                                  |                                              +0.207 | ≥ 1.10                             |
| Sharpe at 10 bp                                 |                                              -0.080 | ≥ 0.90 requested; ≥ 1.00 canonical |
| PBO at 5 / 10 bp                                |                                     +0.500 / +0.500 | ≤ 0.25 requested; < 0.25 canonical |
| DSR at 5 / 10 bp                                |                                     +0.299 / +0.097 | ≥ 0.95                             |
| Correlation vs B0 / Macro V3, 5 bp              |                                     -0.044 / +0.017 | each absolute value < 0.20         |
| Active executed folds (all arms)                | 20/20; minimum 56 executions per arm per test split | 20/20 and finite PBO               |
| Bitwise causal prefix                           |                23/23 stock probes; ETF probe passed | all probes                         |
| Formal allocator annualized marginal log-growth |                                           -2.501 bp | positive                           |
| Prospective e-BH                                |   no eligible evidence; recursive `REJECT_CAPACITY` | no dev-only pass                   |

`complete_folds` and finite PBO at both costs: **true**. The selected arm's positive test fraction was 60.00% at 5 bp and 20.00% at 10 bp. Canonical failed gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `pbo`, `phase_average`, `positive_folds`, `sharpe_10bp`, `sharpe_5bp`.

### Execution and stress

At 5 bp, annual traded-notional turnover was 8.84× (one-way 4.42×; target 2–8× full notional). The active-day mean ex-ante volatility estimate was 1.54% and realized annualized volatility was 1.53%. The five primary deadbands ended at 25.84–28.32 bp of NAV per stock. Maximum ensemble diagonal risk share was 10.00%. Maximum dollar exposure residual was 2.61e-08; maximum sector or beta basis residual was 2.79e-09. These refer to targets, not drifted holdings.

| One-way fee | Sharpe |   CAGR | Max drawdown | Borrow drag per year |
| ----------: | -----: | -----: | -----------: | -------------------: |
|        0 bp | +0.499 |  0.75% |        3.72% |                0.12% |
|        2 bp | +0.382 |  0.57% |        4.04% |                0.12% |
|        5 bp | +0.207 |  0.31% |        4.53% |                0.12% |
|       10 bp | -0.080 | -0.14% |        5.36% |                0.12% |
|       15 bp | -0.362 | -0.58% |        6.24% |                0.12% |

The 0 bp row excludes trading fees but still charges short borrow.

| Replay                             | 5 bp Sharpe | 10 bp Sharpe | Canonical gate |
| ---------------------------------- | ----------: | -----------: | -------------- |
| `ex_top_1`                         |      +0.159 |       -0.133 | fail           |
| `inverse_vol_20`                   |      +0.120 |       -0.190 | fail           |
| `one_day_execution_lag`            |      +0.192 |       -0.096 | fail           |
| `phase_average` (10/10 executable) |      +0.295 |       -0.052 | fail           |

The primary met the benchmark correlation limits, but its realized volatility was below the 8–12% target range and full-notional turnover was above the 2–8× target. The 25% allocation improved Sharpe by +0.020 while reducing annualized log growth by 72.62 bp. Lower variance did not offset the loss in return.

The formal shadow allocated to the experimental sleeve in 1,456 sessions. The comparison used identical benchmark and defensive carry data. The recursive tool ran on all 12 members and returned no prospective selector e-value. Primary reasons: CPCV/PBO failed (pbo=0.000, medianOosSharpe=-0.4442); DSR/HAC failed (dsr=0.000, hacDsr=0.000, trials=12); Incremental log-growth below hurdle (-0.000640 < 0.00005); Insufficient marginal portfolio log-growth (deltaG=0.00e+0, ortho=false); Capacity exhausted at targetAumUsd=250000 (ceiling=0).

The recursive discovery statistic uses its own capacity cost model and fixed return matrix. Its PBO is separate from the canonical masked-refit PBO in the gates table. Its capacity reference was the 10th percentile of per-name median daily traded dollars over 63 pre-review sessions: $177,775,383.60 across 137 observed names. LIN had no trailing quotes in that window. It was excluded only from the ADV estimate; all 138 stocks remained in the CUDA universe.

### Full preregistered family

These are five-seed ensemble scores. The residual-only ablation led at 5 bp (+0.893), below the 1.10 hurdle. Neither an ablation nor an individual seed could replace the fixed primary.

| Arm             | 0 bp Sharpe | 5 bp Sharpe | 10 bp Sharpe | Recursive verdict |
| --------------- | ----------: | ----------: | -----------: | ----------------- |
| `full`          |      +0.499 |      +0.207 |       -0.080 | `REJECT_CAPACITY` |
| `no_tug`        |      +0.782 |      +0.528 |       +0.274 | `REJECT_CAPACITY` |
| `no_residual`   |      +0.822 |      +0.571 |       +0.319 | `REJECT_CAPACITY` |
| `no_macro`      |      +0.682 |      +0.419 |       +0.157 | `REJECT_CAPACITY` |
| `tug_only`      |      +0.961 |      +0.696 |       +0.432 | `REJECT_CAPACITY` |
| `residual_only` |      +1.116 |      +0.893 |       +0.670 | `REJECT_CAPACITY` |
| `macro_only`    |      +0.542 |      +0.239 |       -0.063 | `REJECT_CAPACITY` |
| `risk_only`     |      +0.274 |      -0.039 |       -0.347 | `REJECT_CAPACITY` |
| `full_narrow`   |      +0.585 |      +0.296 |       +0.010 | `REJECT_CAPACITY` |
| `full_wide`     |      +0.471 |      +0.253 |       +0.036 | `REJECT_CAPACITY` |
| `full_light`    |      +0.714 |      +0.414 |       +0.117 | `REJECT_CAPACITY` |
| `full_heavy`    |      +0.434 |      +0.149 |       -0.134 | `REJECT_CAPACITY` |

Stationary-bootstrap primary 5 bp Sharpe 95% interval: [-0.509, +0.938]. Paired annual log-growth 95% interval: [-1.59%, 0.15%]. Hansen consistent SPA p-value across the 12 arms: **1.00000** (20,000 CUDA draws).

## Design and data boundary

[ALPHA-16](alpha16-intraday-signatures-graph.md) found that the overnight and intraday legs could cancel over the
holding interval and that high turnover made isolated session capture expensive. [ALPHA-29](alpha29-gpu-statarb-residual-pca.md)
showed that a promising gross return and an entry deadband did not survive execution costs. ALPHA-42 trains the
stock allocation and deadband together on daily growth after costs.

- [Lou, Polk & Skouras (2019)](https://doi.org/10.1016/j.jfineco.2019.03.011) motivates separate
  close-to-open and open-to-close log returns and their spread at 5/21/63/126/252 sessions. The daily close/VWAP
  spread is a proxy for closing pressure, not an observed institutional order-flow measure.
- [Blitz, Huij & Martens (2011)](https://doi.org/10.1016/j.jempfin.2011.01.003) motivates volatility-standardized
  residual momentum. This is not their Fama–French replication: the implementation fits lagged 126-session
  regressions on SPY and leave-one-out GICS sector centroids, with a five-session skip before aggregation.
- [Zhang, Zohren & Roberts](https://www.oxford-man.ox.ac.uk/wp-content/uploads/2020/06/Deep-Learning-for-Portfolio-Optimisation.pdf)
  motivates direct optimization of portfolio performance. The ALPHA-42 policy adds a learnable proximal deadband,
  full drifted notional charges at 5 and 10 bp, 50 bp/year calendar-day short borrow, and a net log-growth plus Sharpe objective.

The registered archive spans 2,012 sessions from 2016-01-04 to 2023-12-29. Only daily OHLCV/VWAP for the 138
registered stocks and 30 ETF state series, plus aligned 5 bp B0/Macro V3 returns, enter the Colab payload. ETFs
condition the model but cannot enter the stock weight vector. SPY also supplies the structural market factor
in every arm; SHY is the defensive carry input in the separate local shadow replay. No 5-minute or crypto
prices, sealed prices or credentials enter Colab.

The admitted panel contains 717 missing equity opens out of 277,656 stock-sessions and 621 missing
ETF opens out of 60,360 ETF-sessions. No missing stock quote is synthesized. The first review close has
137 eligible stocks.

The CPCV calendar starts 2018-03-19 and contains 1,457 sessions. The preceding 555 sessions are separate
from all six review groups. There are 270 mature, fully quoted daily training labels available at the first
fit after enforcing feature history and the boundary purge; the last matures on 2018-02-05. The 20 splits
use a 20-session purge and 5-session embargo at test boundaries, with at least 728 test sessions and
659 purged development-train sessions in each split. A refit admits a decision only if its entire next-open
holding interval has matured and every intervening session is in that fold's training mask. The model is
carried forward when no new admissible interval has matured. The primary arm and all five-seed ensemble
rules were fixed before scoring.

At each ten-session decision, the policy projects the stock score into the eligible sector/beta nullspace,
targets 10% annualized volatility without leveraging above 100% gross and soft-thresholds the change in the old
book. Forced hedge changes for new beta estimates or eligibility and hard risk guards can trade even within the
alpha deadband. If the projected book would exceed 10% diagonal risk share in a name, it sits out; the volatility
target can also undershoot at the gross limit. Daily shadow aims permit every execution phase to be replayed.
The canonical next-open evaluator receives a stock-only calendar view of the authenticated pack and defers
the whole book across missing execution quotes, including the documented RTX gap. No playground files changed.

The [Hansen SPA](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=264569) test uses studentized,
joint stationary resamples of daily differences in log growth between a 25% sleeve allocation and
the aligned equal-weight baseline. The 20,000 draws have mean block length 20 sessions. The recursive CLI
keeps its own execution/capacity model. Its prospective e-BH gate cannot be satisfied with retrospective dev
returns, and the study does not authorize access to later dates. The matched allocator replay uses its
separate 2.5% experimental allocation cap and grants no capital authority.

## Reproduce

Use this PR revision, the existing Galactic archive identity, and the authorized Colab bridge. The GPU
source commit below predates the formal-only ADV correction. The correction neither changes the GPU
bundle nor refits the study. Keep the dev pack and `.work` outputs private. Use absolute paths.

```sh
uv run --directory services/bayn/research bayn-playground context --format json
uv run --directory services/bayn/research bayn-playground dev-pack
uv run --directory services/bayn/research python -m bayn_research.experiments.alpha42_formal register "$REGISTRY"
uv run --directory services/bayn/research python -m bayn_research.experiments.run_alpha42 \
  --pack "$PACK" --output "$CUDA"
uv run --directory services/bayn/research python -m bayn_research.experiments.alpha42_formal evaluate \
  "$PACK" "$CUDA" "$REGISTRY" "$FORMAL"
uv run --directory services/bayn/research python -m bayn_research.experiments.alpha42_formal publish \
  "$CUDA" "$REGISTRY" "$FORMAL" "$ARTIFACT_INDEX"
```

The Colab launcher starts one worker outside the HTTP deadline; each 60-second observation checks the
same PID. Training and stationary resampling require CUDA. The unchanged canonical evaluator and the
local formal tools perform their ordinary CPU bookkeeping; neither is a CPU training fallback.

## Evidence bindings

- Study commit: `28d49e15991c0d80c460674df00d5a2b0aff92f4`.
- Authenticated dev-pack manifest: `c9ecb09c889386cbac980435dfd3c1ca7945317a4039b61781080bbd52bfa497`.
- [Preregistration](../preregistrations/alpha42.json): `f7281e7327c87610013384cba797f02aa27bf18bdc84dede7a9882c7edd556a8`.
- Formal cohort digest: `e52400fa5883a252f2b94b1c701a6f6a6113c680a560e43408dcd971e1d4da8b`.
- The exact objects below were uploaded privately and the SHA-256 of each was verified on readback:

  - canonical: `s3://agents-artifacts/bayn-research-results/ALPHA-42/092f120fb903a4fcac41c3888552a8a5919c1f69686a6835874532e477f3f441.json` (`092f120fb903a4fcac41c3888552a8a5919c1f69686a6835874532e477f3f441`).
  - checkpoint.npz: `s3://agents-artifacts/bayn-research-results/ALPHA-42/071302664b872498aa1de26ee08e8379a17c33bf21d05e05dae2bbda279ea753.checkpoint.npz` (`071302664b872498aa1de26ee08e8379a17c33bf21d05e05dae2bbda279ea753`).
  - formal: `s3://agents-artifacts/bayn-research-results/ALPHA-42/1c3a767d78ba9fd1e965f814fd8b179f7647de47393c6c1043a1cf12639536cc.formal.json.gz` (`1c3a767d78ba9fd1e965f814fd8b179f7647de47393c6c1043a1cf12639536cc`).
  - gpu.json: `s3://agents-artifacts/bayn-research-results/ALPHA-42/6a256688aa167219973944161cc4b4a04a98d6162977d876dc9c424416d2ebe1.gpu.json` (`6a256688aa167219973944161cc4b4a04a98d6162977d876dc9c424416d2ebe1`).
  - returns.npz: `s3://agents-artifacts/bayn-research-results/ALPHA-42/5b03792f92ea8ed53be7254e4505af11a573ffbe4504bf1aa67f859aee462525.returns.npz` (`5b03792f92ea8ed53be7254e4505af11a573ffbe4504bf1aa67f859aee462525`).
  - transport.json: `s3://agents-artifacts/bayn-research-results/ALPHA-42/6306e94f342ec3dd0e56c55771cada7bbf91650363e2ace72e004b537b286da1.transport.json` (`6306e94f342ec3dd0e56c55771cada7bbf91650363e2ace72e004b537b286da1`).

The [Auto Ontology delta](alpha42-ontology-delta.json) is a validated proposal for catalog review. The available Auto Ontology gateway was read-only; no live catalog or research database was changed.
