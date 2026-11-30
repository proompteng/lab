# ALPHA-29 preregistration

**Primary:** `w60-k3-sector_plus_pca-e125`. No score-based replacement. The entire family counts for multiplicity.
ALPHA-10 used PCA for one-day close/VWAP reversal. ALPHA-29 instead tests whether short-lived deviations of cumulative
residual prices from a fitted equilibrium can justify holding until convergence. The hypothesis is that this can
add net log growth alongside B0 and Macro V3.

## Data and decision clock

- Use the exact registered Galactic dev pack, 2,012 sessions from 2016-01-04 through 2023-12-29, and its aligned 5 bp
  B0 and Macro V3 returns. Use all 138 US stocks from the pinned SIP roster with its 11 fixed GICS groups. Transfer
  only stock OHLC, symbols and dates to Colab. No crypto or ETF predictors or legs. Sealed looks: zero.
- At decision row `t`, use close-to-close log returns with end dates `t-W` through `t-1`. A stock needs all
  `W+1` closes. Center returns by stock; estimate beta to the equal-weight return of the active stocks over the
  same window. In sector-plus-PCA, remove the time-series span of the 11 active-stock sector-average returns before
  standardized residual PCA. Project out the top eigenportfolio return series to get OLS residuals.
- Integrate the residuals and fit AR(1) with an intercept per name. Reject `b <= 0`, `b >= 1`, a degenerate fit or a
  half-life above 20 sessions. Use `kappa=-ln(b)`, `tau=ln(2)/kappa`, `mu=a/(1-b)`, and
  `sigma_eq=sqrt(innovation_variance/(1-b^2))`. Score `(X_last - (mu - mean(mu)))/sigma_eq` per
  [Avellaneda and Lee, Appendix A](https://doi.org/10.1080/14697680903124632); center means over admitted names only.
- Long below `-s_entry`, short above `s_entry`; close at convergence inside the 0.50 exit band or on a crossing
  of equilibrium. Use the most recently scheduled target as the hysteresis state. Size with prior-20-session
  Garman–Klass inverse volatility in the dollar-, sector-, and stock-market-beta-neutral subspace. Do not add
  hedge positions without a signal. Hard caps are 100% gross, 10% absolute name weight and 10% diagonal variance
  share per name. Use cash when the sign-preserving projection breaches the variance cap. Target constraints do
  not assert neutrality between fills. Review every five sessions with a 7.5% gross-notional change deadband.
  Exits and risk constraints can trigger a rebalance sooner.
- Canonical replay sends a row-`t` target to open `t+1`. The fit deliberately excludes row `t` itself.
  `--defer-unquoted` leaves the whole book unchanged when a held or intended name lacks a quote at the execution
  open. It never inserts missing bars or fills retrospectively. The next eligible fit needs a fresh complete window.

## Fixed grid and evaluation

| Lookback | Eigenfactors | Factor mode          | Entry score | Trials |
| -------- | ------------ | -------------------- | ----------- | -----: |
| 60       | 3, 5         | PCA, sector plus PCA | 1.25, 1.75  |      8 |
| 126      | 3, 5         | PCA, sector plus PCA | 1.75        |      4 |

One component is an unscored kernel control, not another trial. Rolling fitting uses no target labels or
fold-trained parameters. CPCV chooses using purged/embargoed train scores and checks on test dates. Retain the
canonical 0/2/5/10/15 bp next-open cost surface, 50 bp calendar-day short borrow, 20 CPCV splits (three of six
groups, 20-session purge, five-session embargo), PBO, DSR, benchmark correlations, four stresses and bitwise
prefix checks. Use the canonical phase period inferred from the rebalance mask.

Run live L4 with 3 MiB bridge chunks. Only a definite L4 allocation rejection allows T4. Use three synchronized
wall-clock measurements on each device after a prefix warmup, two CPU threads, float64 and atol `1e-9`,
rtol `1e-7`. Compare all eligible/event masks exactly and all fits/weights within tolerance. Save the primary
fit and target on five fixed dates in the private GPU checkpoint. Keep per-trial full path digests in the CUDA
receipt. A changed price suffix must change a later allocation, not the prefix through the first shocked row.

Run recursive discovery with its standard gates, 20-split design, and a separate retrospective registry. The
shared prospective registry has no remaining alpha. This diagnostic makes no prospective claim and spends
none of the shared lifetime budget. Send 0 bp replay returns after borrow to the formal runner so it can
apply its own 5 bp period cost plus impact once. Use the fixed scenario of $250,000 target AUM, $50 million
reference ADV, and 10 bp impact coefficient. These are model inputs, not a sizing recommendation.

Compare the formal shadow allocator twice on the identical dated 5 bp net series. In one replay only,
authorize a simulated 2.5% ALPHA-29 micro sleeve once its first possible execution session arrives.
Use the incumbent sleeves as separate research return streams, since their ETF rosters overlap. Their
ownership IDs are accounting labels, not tradable holdings or proof of disjoint underlying ownership.
Use 50% caps for each incumbent, 100% total leverage cap, zero cash carry, and zero extra cost because
the supplied series is net. Candidate decay uses its excess return over the unallocated 50/50 baseline;
incumbent decay uses return over cash. Fix return support at 10%, decay bet 2, threshold 2. Use the
default drawdown, loss, and score-update policy. Report the ratio of exact terminal wealth integers,
its log, and each replay's lift against the static 50/50 reference. The replay grants no capital authority.
