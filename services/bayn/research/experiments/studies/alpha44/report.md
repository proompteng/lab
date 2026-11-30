# ALPHA-44: Sector-neutral residual momentum, session spread and original-vintage XBRL

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed primary, `res_tug_xbrl_invvol:continuous_sector_beta_neutral:R42_3tranche`, measured **-0.128 Sharpe at 5 bp** and **-0.219 at 10 bp**. The matched MetaAllocator shadow changed annualized log growth by **-3.726 bp**. It allocated to ALPHA-44 on 1,185 sessions. The retrospective recursive gate returned `REJECT_CAPACITY` for the primary and no prospective e-value.

The initial binary Top-K registration was superseded by the supervisor's sector-neutral, broad-book protocol before any ALPHA-44 worker started. The first allocation was canceled and its runtime inventory verified empty. The final 12 trials and primary were committed before the revised allocation and scoring. No binary trial was scored or used to select the primary.

The first revised CUDA run failed reconciliation against the canonical 0 bp replay. Its lease was cleaned up and no performance figures from that run were retained. The scored retry kept the preregistration byte-for-byte unchanged. It aligned the CUDA calendar borrow factor to float64 and checked the per-session returns, turnover, short borrow, and stale-quote counts against the canonical replay using the same targets. The maximum absolute errors were 4.44e-16 for returns, 1.67e-16 for traded notional and 1.69e-20 for borrow. Separately built phase-zero targets matched to 0.00e+00 at planned decisions.

## Development results

The owned Google Colab **Tesla T4** (`T4/SHAPE_STANDARD`) ran CUDA 13.0 and PyTorch 2.14.1+cu130. The detached worker took 96.1s after input admission, with a 60-minute lease and 180 KiB upload chunks. The session and runtime were deleted after verified readback; the scoped runtime inventory was empty.

The warmup spans 2016-01-04 to 2019-04-15. The review tape spans 2019-04-16 to 2023-12-29. All **504 native paths** traded in every one of the **20 purged splits**. The smallest number of nonzero executions per path was 24 in train and 27 in test. Both fees had finite Sharpe on every arm and split.

| One-way fee (bp) | Sharpe |   CAGR | Max drawdown | Annual traded NAV | Annual borrow drag |
| ---------------: | -----: | -----: | -----------: | ----------------: | -----------------: |
|                0 | -0.036 | -0.18% |        6.31% |            6.330× |             0.250% |
|                2 | -0.073 | -0.31% |        6.46% |            6.330× |             0.250% |
|                5 | -0.128 | -0.50% |        6.69% |            6.331× |             0.250% |
|               10 | -0.219 | -0.81% |        7.38% |            6.331× |             0.250% |
|               15 | -0.311 | -1.13% |        8.13% |            6.332× |             0.250% |

The 0 bp row still charges calendar-day short borrow. Because the primary is negative even before execution fees, trading costs alone do not explain the miss. The best phase-zero arm at 5 bp was the soft Top-30 XBRL blend at R63 (-0.113); it also missed the hurdle and does not replace the primary. The primary traded 6.33× full notional per year (3.17× one-way), above the registered 2–4× full-notional target. At 5 bp, annualized realized volatility was 3.45%, versus the 7–11% target. The 5 bp correlations were +0.0414 with B0 and +0.0808 with Macro V3. The canonical hurdles were 1.10 at 5 bp and 1.00 at 10 bp; the study's separate 10 bp threshold was 0.90.

| Cost | Canonical PBO | Native phase-pooled PBO | Canonical DSR | Positive primary test splits |
| ---: | ------------: | ----------------------: | ------------: | ---------------------------: |
|    5 |         0.350 |                   0.300 |         0.157 |                          45% |
|   10 |         0.350 |                   0.300 |         0.109 |                          35% |

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         -0.263 |          -0.357 | fail |
| `inverse_vol_20`        |         -0.114 |          -0.234 | fail |
| `one_day_execution_lag` |         -0.067 |          -0.160 | fail |
| `phase_average`         |         -0.166 |          -0.261 | fail |

The canonical shifted-mask average executed 42/42 phases. Native target errors across the full run and every fold were at most 8.33e-17 dollars per NAV, 1.11e-16 SPY beta and 4.86e-17 net sector exposure. Peak full-tape gross was 100.00%, absolute name weight 4.33%, and sector gross 29.21%. These are target weights, not later drifted holdings.

The GPU prefix audit perturbed future stock/SPY prices and original filing facts dated from 2021-08-23. Full-tape and fold prefix gate: **pass**. Full-tape future shocks moved 504 price-sensitive paths and 252 filing-sensitive paths. The canonical fresh-price prefix gate was **pass**.

| Full-tape bootstrap family | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| -------------------------- | --------------------: | ----------------------: |
| 12 phase-pooled arms       |     0.96520 / 0.97420 |       1.00000 / 1.00000 |
| 504 native paths           |     0.95850 / 0.96785 |       1.00000 / 1.00000 |

Failed promotion gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `marginal_sharpe_lift`, `native_phase_pooled_pbo`, `one_day_execution_lag`, `pbo`, `phase_average`, `positive_folds`, `positive_shadow_marginal_log_growth`, `prospective_e_bh`, `realized_volatility_target`, `sharpe_10bp`, `sharpe_5bp`.

### All registered arms

The three main columns use phase zero. The pooled column averages returns over all native phases per arm before computing Sharpe. The recursive CLI uses a different cost model and is not a replacement for realized replay.

| Arm                                                               | Sharpe 0 bp | Sharpe 5 bp | Sharpe 10 bp | Pooled Sharpe 5 bp | Recursive verdict |
| ----------------------------------------------------------------- | ----------: | ----------: | -----------: | -----------------: | ----------------- |
| `res_tug_equal:continuous_sector_beta_neutral:R21_3tranche`       |      -0.368 |      -0.511 |       -0.653 |             -0.443 | `REJECT_CAPACITY` |
| `res_tug_equal:continuous_sector_beta_neutral:R42_3tranche`       |      -0.364 |      -0.465 |       -0.565 |             -0.507 | `REJECT_CAPACITY` |
| `res_tug_equal:continuous_sector_beta_neutral:R63_3tranche`       |      -0.512 |      -0.597 |       -0.682 |             -0.451 | `REJECT_CAPACITY` |
| `res_tug_equal:soft_top30_sector_beta_neutral:R21_3tranche`       |      -0.394 |      -0.535 |       -0.676 |             -0.427 | `REJECT_CAPACITY` |
| `res_tug_equal:soft_top30_sector_beta_neutral:R42_3tranche`       |      -0.435 |      -0.535 |       -0.633 |             -0.545 | `REJECT_CAPACITY` |
| `res_tug_equal:soft_top30_sector_beta_neutral:R63_3tranche`       |      -0.527 |      -0.610 |       -0.693 |             -0.479 | `REJECT_CAPACITY` |
| `res_tug_xbrl_invvol:continuous_sector_beta_neutral:R21_3tranche` |      -0.077 |      -0.202 |       -0.327 |             -0.138 | `REJECT_CAPACITY` |
| `res_tug_xbrl_invvol:continuous_sector_beta_neutral:R42_3tranche` |      -0.036 |      -0.128 |       -0.219 |             -0.113 | `REJECT_CAPACITY` |
| `res_tug_xbrl_invvol:continuous_sector_beta_neutral:R63_3tranche` |      -0.073 |      -0.148 |       -0.222 |             -0.032 | `REJECT_CAPACITY` |
| `res_tug_xbrl_invvol:soft_top30_sector_beta_neutral:R21_3tranche` |      -0.121 |      -0.249 |       -0.376 |             -0.168 | `REJECT_CAPACITY` |
| `res_tug_xbrl_invvol:soft_top30_sector_beta_neutral:R42_3tranche` |      -0.076 |      -0.167 |       -0.259 |             -0.131 | `REJECT_CAPACITY` |
| `res_tug_xbrl_invvol:soft_top30_sector_beta_neutral:R63_3tranche` |      -0.039 |      -0.113 |       -0.186 |             -0.021 | `REJECT_CAPACITY` |

## Protocol and data

The study tests whether broad sector- and beta-neutral rankings with fewer trade decisions preserve residual momentum and overnight–intraday alpha after trading costs. It also tests whether original accounting vintages improve the blend without adding macro or risk predictors. The comparison is not a replication of the fitted ALPHA-42 ablations. No MLP, macro-state features, risk predictors, or crypto returns enter the ranks.

- [Blitz, Huij & Martens](https://repub.eur.nl/pub/22252/ResidualMomentum-2011.pdf) motivate residual momentum. The shared ALPHA-42 regression uses SPY and leave-one-out GICS sector returns with lagged 126-session coefficients. The registered 63/126/252-session residual horizons use five-session skips and a trailing 63-session residual-volatility denominator.
- [Lou, Polk & Skouras](https://personal.lse.ac.uk/polk/research/TugOfWar.pdf) motivate separating the overnight and intraday components. This study ranks the stock-level overnight-minus-intraday log-return spread over 21/63/126/252 sessions, also with a five-session skip.
- The quality pillar uses quarterly gross profit/assets, income/assets, operating cash flow/assets, negative Sloan accruals, and seasonal ROA surprise. The SEC adapter matches issuer, accession, filed date, and fiscal period to the original 10-Q or 10-K. Earlier books cannot use amendments or later comparatives. The first eligible decision is after one complete session following the filing date. Missing components remain missing.
- Midranks handle ties and keep the rank set local to the session. The equal-price family requires both price pillars. The risk-parity family requires two of three observed pillars and assigns a neutral zero-centered rank to a missing pillar, including missing XBRL. It estimates inverse volatility from at least 252 matured next-open to following-open returns of each rank book. A fit label belongs to a split's training sample only if formation and both opening marks are on training rows or in the designated warmup.
- Each cadence has three cohorts. A review refreshes one cohort using the full eligible cross-section. The continuous shape uses every eligible score; the soft Top-30 comparison uses a rank taper that halves the multiplier at the 30th name from a tail, with no hard cutoff. A name that becomes ineligible leaves its stale cohort. The three cohorts are netted before projection onto the exact sector and SPY beta nullspace. Sector neutrality also sets total dollars to zero. The aim is scaled toward unit gross subject to the 4.5% name and 30% sector gross ceilings. A proximal band of 12.5% of the mean eligible-name target change holds smaller moves at their prior target. Reprojection enforces the same constraints after the band. Exposure and eligibility changes can still force trades.
- Inspired by [Moreira & Muir](https://www.nber.org/papers/w22208), a 63-session trailing covariance estimate applies `min(1, 0.095 / estimated annualized volatility)` after caps. This no-leverage rule cannot force a quiet book up to the 7–11% realized-volatility target. The 2–4× annual traded-notional range is an empirical target, not an execution cap.

Only daily bars for the exact 138 equity names and SPY/SHY reference columns, aligned B0/Macro V3 returns, original-vintage ratio snapshots, and the filing-shock snapshots go to Colab. The canonical CLI requires a Parquet calendar check: the bundle includes an authentic AAPL timestamp but no intraday price. The registered 138-name roster does not contain SNOW; no pre-IPO prints are admitted. Both opening replays carry stale marks and defer the entire pending trade when a held or targeted name is unquoted. The 2020-03-31 through 2020-04-03 RTX gap is unchanged.

The review calendar excludes the first 826 sessions, including the longest price lookback, 252 matured observations, a 63-session quote reserve, and two full longest cadences for cohort initialization. No warmup return is counted in a review fold. The native engine builds offsets `0..R-1` separately and uses the same calendar and fees at every offset. It fits 20 independent 6-choose-3 CPCV masks with 20-session purge and 5-session embargo. Its phase-pooled PBO ranks 12 equal-phase-return arms. This is separate from the canonical phase-zero PBO. The canonical `phase_average` stress shifts the primary mask over the full daily target tape; it does not replace the native path study.

For each of the full tape and 20 held-out subsets, White Reality Check and consistent Hansen SPA use 20,000 shared 20-session-mean stationary block samples. Each draw is synchronized across the 12 pooled arms, 504 native phase books, and both 5/10 bp cost tiers. The difference is daily log growth of a 25% candidate plus 75% equal-weight B0/Macro V3 allocation versus B0/Macro V3 alone. Split samples wrap only inside contiguous held-out segments. The separate MetaAllocator shadow uses its existing 2.5% experimental cap, matched incumbent/carry inputs, and the phase-zero primary at 5 bp. The formal recursion tool uses its own cost/capacity model; no retrospective result can supply a prospective e-value or capital authority.

## Reproduce

Run from `services/bayn/research/` on Galactic using the approved archive and Colab identities. Check out the scored source commit to reproduce the exact bundle. Keep every `.work` input and output private.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W="$(pwd)/.work/alpha44"
mkdir -p "$W"
uv run bayn-playground context --format json
PACK=$(uv run bayn-playground dev-pack | jq -r .path)
uv run python -m bayn_research.experiments.run_alpha44 fetch-facts "$W/facts"
uv run python -m bayn_research.experiments.run_alpha44 prepare "$PACK" "$W/facts" "$W/inputs"
uv run python -m bayn_research.experiments.alpha44_formal register "$W/registry"
uv run python -m bayn_research.experiments.run_alpha44 gpu "$W/inputs" "$W/cuda"
```

If the scoped bridge cannot allocate a GPU, use `run_alpha44 emit "$W/inputs" "$W/emitted"` to create the same 180 KiB chunks, detached launcher, and status cell for the connected Colab MCP. Read back the result ZIP and record the observed runtime spec, lease, payload and result hashes, and empty cleanup inventory. Pass those exact bytes to `run_alpha44 accept "$W/emitted" "$W/result.zip" "$W/transport.json" "$W/cuda"`.

Use this PR revision for the formal runner. The worker invokes the unchanged `bayn-playground evaluate --defer-unquoted` CLI on the admitted review slice. It then compares phase-zero CUDA replay economics to the canonical replay. The CLI's own accounting and formal TypeScript diagnostics run on their normal host code paths. The signal, weight, native-path execution, and resampling workload has no CPU fallback.

```sh
uv run python -m bayn_research.experiments.alpha44_formal evaluate \
  "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
uv run python -m bayn_research.experiments.alpha44_formal publish \
  "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

The formal runner invokes `tools/run-recursive-discovery.ts` for the registered 12-member cohort and `tools/run-meta-allocator-shadow.ts` for the matched control and treatment. The study uses no sealed holdout or live order endpoints.

## Evidence bindings

- Final prescore registration: `c56230d0ae1846597564dde20a28fa3ef471edf2`.
- Scored Git commit: `f9e32fa3eb626a7b760e1ddd3fae0f0efa204e07`.
- [Preregistration](../preregistrations/alpha44.json): `4ade2b4b538d87065c2ed96f0a3291f90d515e0e163c89f715f68cafe1aa03fc`.
- Registered archive manifest: `c9ecb09c889386cbac980435dfd3c1ca7945317a4039b61781080bbd52bfa497`.
- Formal cohort: `b99465f3848955846c31a10520f3f51b43542ea74b28d4622e59d3ed38c3e654`, registered at `2026-11-29T13:31:50.377Z` before the revised scored commit.
- All private objects below were read back and checked against their content SHA-256:
- `canonical.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-44/8b801ab6d29510c802301ff9d98fd96efddb9742cf66443b344ff2fec4e52160.canonical.json`
- `formal`: `s3://agents-artifacts/bayn-research-results/ALPHA-44/1ac3e564c2a76f1f76944c1d49768be306e559939726d58ff7bda1aaa361a02e.formal.json.gz`
- `gpu.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-44/f235d9ad2841ef2e93f62c836184b36996d22d9115fe89f1c0ce1007914d2461.gpu.json`
- `phases.npz`: `s3://agents-artifacts/bayn-research-results/ALPHA-44/11eddbd603914048186cdb9ac0ec8776ff76742160368dd6d42d3d3af0249b1e.phases.npz`
- `preregistration`: `s3://agents-artifacts/bayn-research-results/ALPHA-44/4ade2b4b538d87065c2ed96f0a3291f90d515e0e163c89f715f68cafe1aa03fc.preregistration.json`
- `transport.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-44/834489ee2d3872b34bca5c939f3f01dc5326259c01abd54dbdd4fdb69027249b.transport.json`

The [ontology delta](alpha44-ontology-delta.json) is a validated proposal for review. The scoped memory gateway did not expose a research-table writer. The Git ledger, private evidence, and durable memory record are separate; no live catalog or database row was changed.
