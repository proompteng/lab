# ALPHA-43 preregistration

**Question:** Will netting four equity signals before sizing a concentrated, beta-neutral book raise net Sharpe
and marginal portfolio log growth? ALPHA-18B, ALPHA-35 and ALPHA-39 found low-volatility, low-incumbent-correlation
signals, but none cleared promotion. ALPHA-43 tests a portfolio mechanism, not another search over single factors.
Opposing tranche targets cancel before any fee is charged. Concentration can raise volatility; it does not ensure
higher Sharpe or diversification.

## Fixed inputs and chronology

- Dataset: registered 138 US-listed SP100 equity lines and the matching SPY benchmark and B0/Macro V3/SHY series.
  The full panel is 2016-01-04 through 2023-12-29. Crypto is not an input. Remove SNOW bars before its first
  trading date (2020-09-16). Preserve the registered RTX gap and defer a complete rebalance if an opening mark
  for a held or targeted name is unavailable.
- Fit from session index 252; evaluate from index 526. The first 526 sessions are observable feature and calibration
  history, never performance observations. Reserve 252 signal opportunities and two label-maturity sessions
  before excluding the final 20 warmup sessions from blend fitting. The 6-group,
  3-test-group CPCV uses 20-session purge and 5-session embargo over the **evaluated** calendar. All arm/split
  train and test returns must be finite, have nonzero volatility, and have actual trade sessions.
- SEC: all 5,955 registered original 10-K/10-Q filings. No amendment or later comparative overwrite.
  Only use observations after the later New York acceptance/filing date and one complete subsequent exchange
  session. No raw post-cutoff prices, filings, or separate sealed tape go to Colab.
- One 60-minute Colab GPU lease. Try H100 standard, G4 standard, A100 highmem, A100 standard, L4 standard,
  T4 highmem, T4 standard in order. List the scoped inventory before allocation; if the gateway reports that shared
  slots are occupied, recheck after 150 seconds. H100, G4, A100 and L4 require native CUDA BF16 for filing inference.
  A T4 without native BF16 uses deterministic CUDA float32 with the same pinned encoders and pooling. Do not use FP16,
  TF32 or CPU inference. The precision route is fixed before scoring and recorded in the transport and score receipts.
  Upload at most 180 KiB per chunk, launch a detached worker in `/tmp/work`, poll every 60 seconds, then delete the
  session and runtime and verify empty inventory.

## Signals and sizing

1. **Quality:** original accession-matched GP/assets, ROA, operating cash flow/assets, negative Sloan accruals,
   seasonal SUE of ROA, and negative annual asset growth. Use the repository's quarter reconstruction and original
   dated vintage book. Require at least three observed components.
2. **Displacement:** pinned ALPHA-39 ModernBERT and FinBERT, all registered filing excerpts, with the CUDA precision
   assigned by the above rule.
   Compare matching MD&A, Risk and Business sections to causal QoQ and YoY comparators. Favor cosine similarity
   (low displacement) and improving sentiment. Carry quarterly section state for 63 sessions and annual Business
   state for 126 sessions. ALPHA-39 body fallback sections are encoded for corpus coverage but not ranked here.
3. **Payout and cash yield:** 10-K annual dividends plus repurchases less explicit issuance, and operating cash
   flow. Divide by the same original 10-K's disclosed USD nonaffiliate public float value. This is **public-float
   yield**, not a full-market-cap measure. The registered closes include later dividend/split adjustments; combining
   them with as-reported shares would distort yields. Missing payout legs or ambiguous values remain missing.
4. **Technical:** causal trailing 126-session regression of stock returns on SPY and all 11 GICS sector centroids,
   excluding the subject stock from its own sector centroid. Apply the previous close's fit to today's return.
   Use 63/126/252-session residual momentum, 252-session high proximity, low 63-session residual volatility, and
   63-session log overnight minus intraday spread. Require at least four observed components. The design follows
   the return decomposition in [Lou, Polk and Skouras](https://personal.lse.ac.uk/polk/research/TugOfWar.pdf);
   the feature is a stock-level adaptation, not their strategy-level estimator.

Score each component by daily cross-sectional midrank. Average the available ranks within each pillar. Require
technical and at least one other pillar per name; missing pillars contribute zero to the blended rank. Construct
four unit-gross paper rank books to estimate expanding pillar covariance using next-open to following-open labels.
A label must be fully mature and every row through its exit must belong to that split's training mask. Blend
either by inverse volatility or by inverse correlation with fixed 25% diagonal shrinkage, clipped to nonnegative
pillar weights before inverse-vol scaling and normalization.

Each cohort enters the top/bottom K and retains members until they leave the top/bottom `ceil(1.5*K)` tail or
lose eligibility. One of 3 or 6 cohorts refreshes every 14 or 21 sessions. Net cohorts before sizing. Keep the
signed support, project to equal side budgets and zero trailing 126-session SPY beta, and use the largest feasible
gross up to 100% with a 4.5% name cap. A book can be smaller if there is no feasible full-budget beta hedge.
Then scale by `min(1, 0.09 / estimatedAnnualVol)` on 63 observable sessions and ramp newly opened cohorts. This
is a capped inverse-vol adaptation of [Moreira and Muir](https://www.nber.org/papers/w22208), not their original
inverse-variance specification. Exposure limits apply at signal time; holdings drift between executions.
Measure attained 7–11% annualized volatility and 2–5x annual one-way turnover, without changing the study to hit
those targets.

## All 12 registered trials

|   K | Cohort refresh (sessions) | Tranches | Blend               |
| --: | ------------------------: | -------: | ------------------- |
|  15 |                        42 |        3 | Precision           |
|  15 |                        63 |        3 | Precision           |
|  15 |                        42 |        3 | Ridge               |
|  15 |                       126 |        6 | Ridge               |
|  20 |                        63 |        3 | Precision (primary) |
|  20 |                       126 |        6 | Precision           |
|  20 |                        42 |        3 | Ridge               |
|  20 |                        63 |        3 | Ridge               |
|  25 |                        42 |        3 | Precision           |
|  25 |                       126 |        6 | Precision           |
|  25 |                        63 |        3 | Ridge               |
|  25 |                       126 |        6 | Ridge               |

## Disconfirmation and publication

- Next-open fills, 0/2/5/10/15 bp per side and 50 bp/year calendar-day borrow. Score every offset from zero to
  cadence minus one with independently initialized cohort state; compute phase-average Sharpe on averaged daily net
  returns, not individual Sharpes. CUDA draws 20,000 joint stationary bootstraps (mean block length 21) and computes
  White Reality Check and Hansen SPA on paired 25%-candidate blend marginal log returns.
- Use the unmodified canonical evaluator's 20 fresh-fold replay and exact byte prefix checks, along with
  `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag` and its shifted-review timing stress. Check CUDA and canonical
  returns and CPCV agreement. Separately verify every native tranche phase and perturb the filing, XBRL and SPY
  inputs. Require at least 1.10 and 0.90 Sharpe at 5 and 10 bp (canonical 10 bp floor is stricter at 1.00),
  PBO no greater than 0.25 (canonical requires less than 0.25), DSR at least 0.95, both absolute incumbent
  correlations below 0.20, and executable and economically clean stresses.
- Run recursive discovery with the registered retrospective cohort and all 12 paths. Run the shadow allocator
  twice on the identical dates with B0, Macro V3 and SHY carry, adding ALPHA-43 at its first eligible opening
  trade in treatment only. Require a positive marginal log-wealth change and formal agreement before any next
  qualification request. Retrospective evidence cannot earn prospective e-BH authority.
- No sealed holdout request or look is authorized. Authority remains `OBSERVE`, even if development gates pass.
  Publish exact evidence privately with SHA-256 readback and only the aggregate report, bound receipt and reviewable
  Auto Ontology delta in Git.
