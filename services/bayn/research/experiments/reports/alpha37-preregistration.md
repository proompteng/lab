# ALPHA-37 preregistration

**Primary:** `sdf_gan_kelly-15bp-r21_deadband`. Keep every registered trial. Do not replace
the primary after seeing results. The question is whether adversarial pricing moments add
net compound growth to the same cost-aware portfolio model without the adversary, and
whether the primary improves the B0 and Macro V3 combination.

[Chen, Pelger and Zhu](https://doi.org/10.1287/mnsc.2023.4695) motivate the recurrent
state and learned test portfolios. This is a daily, constrained extension, not a
replication. Prior Bayn studies found that decorrelation alone did not pay for turnover.
Here both pricing and log-wealth losses differentiate through the constrained book.

## Information and execution

- Use the registered 2,012 sessions from 2016-01-04 through 2023-12-29, all 138 stocks,
  and the pinned 11-sector map. This is a retrospective roster, not historical
  index membership. Only the stock columns can be held. SPY, QQQ, IWM, TLT, IEF,
  HYG, GLD and SHY are conditioning or reference inputs, not positions. No crypto
  enters the model or transfer. Sealed looks are zero. No results confer authority.
- Market features for decision row `t` end at `t-1`. The GRU receives 63 rows of ETF
  log returns, realized volatility, HYG minus IEF, TLT minus SHY, stock dispersion
  and rolling pairwise correlation. It emits 16 state units. The ordered firm
  characteristics include momentum from 21/63/126/252 sessions (last 21 excluded
  at 252), 5/10-session reversal, 21/63-session realized volatility, upside and
  downside beta, residual skew, Amihud, dollar-volume level and trend, relative
  Garman–Klass volatility, overnight and intraday returns, upside/downside
  volatility, residual volatility, distance to the 252-session high and 63-session
  drawdown. Convert the ordered characteristics to centered cross-sectional
  midranks each day, then remove their earlier columns' span in that order.
- The four SEC columns are standardized seasonal quarterly ROA surprise, sequential
  quarterly ROA change, trailing four-quarter gross profit over assets, and
  cash-flow Sloan accruals (trailing net income less operating cash flow divided
  by mean year-apart assets). Activate a filed vintage after one complete subsequent
  trading session. Infer standalone quarters only from compatible contemporaneously
  available SEC duration facts. Never backfill a restatement. Missing accounting
  values supply no rank information.
- Project both the learned target and seed ensemble onto the eligible stock sector
  and trailing SPY-beta nullspace. Sector constraints imply dollar neutrality.
  Cap gross at 100% and each name's diagonal variance share at 10%. Sit in cash
  if a feasible nonzero projection is not recovered. These are target constraints,
  not claims about drifted holdings.
- Train on next-open to following-open returns, with fee on the exact sum of
  absolute target changes, calendar-day borrow at 50 bp annualized and the actual
  log of net wealth. Compounded execution is measured separately with canonical
  fractional-share fills. A missing opening quote defers the whole pending trade.
  The training proxy uses the latest observed opening mark for missing quotes and
  charges target-to-target turnover; it does not claim canonical drift or fills.

## Trials and validation

- The grid crosses two objectives (`sdf_gan_kelly`, `kelly_e2e_l1_only`), three
  one-way fees (5, 15, 25 bp), and two cadences (21 sessions with 2% full-L1
  deadband, 63 sessions without deadband). Both objectives include squared
  correlations to the two incumbent returns at penalty 0.0025. The GAN also
  weights eight conditional SDF moment errors by 100. Its test network uses
  spectral normalization and a 0.01 input-gradient penalty.
- Fit fresh ensembles with seeds 37, 137, 237, 337 and 437. Expand the chronology
  after at least 504 admitted training rows and refit every 126 sessions. Use a
  20-session purge and 5-session CPCV embargo. A row and both its label endpoints
  must be admitted and precede the refit purge boundary. Each contiguous training
  block starts in cash. Use full training batches with Adam at 0.002. Choose the
  common update count before scoring by timing actual optimizer work and targeting
  25 minutes of CUDA fit work, bounded to 2–128 updates per fit. Discard the timing
  fits and record the chosen count. No update uses a validation score or duration
  padding. Measure synchronized CUDA work against the required 20–45 minute window.
- Run the canonical 0/2/5/10/15 bp evaluation with `--defer-unquoted`, three of six
  CPCV test groups (20 folds), PBO, DSR, B0 and Macro V3 correlations, top-name
  omission, inverse volatility, one-day execution lag and phase average. Rebuild
  the canonical three full-window and 20 fold prefix probes from altered bars on
  the same GPU. Keep undefined fold statistics undefined, including early folds
  with no past trainable block.
- For White's Reality Check and Hansen's SPA, use 20,000 paired stationary
  bootstrap paths (mean block length 21, seed 37021). At 5 and 10 bp, compare each
  trial at a fixed 2.5% stake funded proportionally from the daily 50/50 B0 and
  Macro V3 benchmark. Use the same bootstrap dates for every trial and fee. Keep
  all 12 in the maximum; the SPA uses consistent recentering and mean standard
  errors estimated from the stationary draws.
- Run Recursive Discovery on zero-fee, borrow-net replay and the full family,
  with its standard cost and capacity gates and a separate retrospective registry.
  Compare formal shadow terminal wealth with and without the same 2.5% research
  sleeve using 5 and 10 bp net paths. Use separate virtual incumbent ownership
  because the actual mandates overlap. Report the exact wealth ratio even if
  it implies a loss. Spend no prospective alpha or live capital.
