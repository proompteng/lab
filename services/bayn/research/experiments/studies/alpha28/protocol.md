# ALPHA-28 preregistration

Development only, 2016-01-04 through 2023-12-29. The 138-stock signed SP100 roster is the fundamental universe.
The signed 46-equity SIP roster is the intraday universe. Keep the names lacking observations in the roster; do not
backfill marks. Use only US-listed equities and authorized ETF comparator data. There is no scoring mode after cutoff
and no request for trading authority.

## Candidate family and selection

Test all eight combinations of quality versus augmented quality, R63 versus R126, and equal risk budgets versus
inverse-Garman–Klass-20 weight within each sector side. Also test a standalone SIP control at R21 and a fixed 50/50
blend of the augmented R63 inverse-volatility book and the SIP book at their common 21-session rebalance. These are
the ten candidates for selection, CPCV and DSR. Select the highest net development Sharpe at 5 bp, then 10 bp, then
ascending trial ID for an exact tie. A blinded MSTR exclusion rebuilds the entire SIP graph and both SIP-related
books but cannot enter selection. No thresholds, ranks, review offsets or signs will change after seeing returns.

- Quality equally averages available within-sector midranks of quarterly ROA, gross margin, negative accruals over
  assets and negative liabilities/assets. Require at least two.
- Augmented quality adds `(operating income - (net income - CFO)) / assets`, negative year-over-year asset growth
  relative to prior assets, and cash-flow net payout. Equally average available ranks with the same quality floor.
  Cash payout uses `(repurchases + dividends - issuance) / assets` on the latest matched annual-duration USD
  observations. A missing leg is not zero. Share-count tags are never used. Filing dates release a fact at the
  close of the first trading session strictly after filing. Exact-start fiscal durations must match, and a
  restatement changes only subsequent decisions. Latest balance-sheet period expires after 183 calendar days;
  the annual payout duration expires after 550 calendar days.
- The SIP leg uses fixed positive VWAP-imbalance Lévy area, negative 30-minute-to-session realized-volatility
  ratio, and negative lead-lag diffusion. Reduce full 5-minute sessions to the exact ALPHA-16 within-day
  statistics. Compute trailing 20/10/5-session means, respectively, with a 20-session variance-ratio base and a
  60-session lead-lag graph. Demean the cross section, use lags 1/2/3 with inverse-lag weights, shrinkage 0.25 and
  no self-edges or fitted return model. Require all three ranks. The graph admits only names with complete
  trailing residuals. Signal-time anchors require observed final-slot closes, not substitutes.
- Each sector splits at the median rank. Allocate per-side gross at most the smaller side's breadth divided by
  declared sleeve universe size. Cap each name at 2%, then shrink the larger side; do not reallocate shortfalls.
  The inverse-volatility target uses a fixed 0.5% daily vol floor. A 63/126-session book holds three staggered
  equal lanes. The pooled schedule has 21/42 offsets. If a held or targeted name lacks a valid open, defer the
  entire intent until every required name has a real opening quote; a newer scheduled intent supersedes a pending one. Book the gap when the price returns. Preserve the registered RTX restriction.
  No order uses a same-session close. Fractional research units are sized at the observed open.

## Evaluation

Apply 0/2/5/10/15 bp per side and 50 bp annual calendar-day short borrow. Evaluate every registered trial with the
15 canonical purged/embargoed CPCV partitions, PBO and DSR. Stress every pooled phase, an execution lag of one
session, canonical inverse-vol and ex-top-1, and independently replay each single-stock exclusion on the GPU.
Check actual opening-order prefixes as bytes after shocks to contemporaneous closes and future prices,
accounting and SIP features. Compare a warmed GPU sweep (target construction, replay and CPCV Sharpe reductions)
with the independent CPU replay on the same Colab host. Use L4, or T4 only after a definite rejection.

Give the committed recursive registry retrospective-only evidence with all ten 0 bp return paths. The existing
formal cost model owns the cost and risk gates. Use its 5 bp/15 bp coefficients, target AUM USD 100,000 and the
minimum preceding 20-session dollar ADV on actual executions, with no volume credited for an unobserved day.
Retrospective evidence does not claim membership, prospective n, or cohort alpha.

Compare two identical formal shadow replays, one with only B0 and Macro V3 and one with the selected 5 bp path
as a 2.5% micro sleeve. Apply the exact CPPI, two-tier allocator, and realized SHY residual carry in both. Use
the same registered benchmark net returns and no further allocator costs. Distinct research-only incumbent unit
identities represent independent return series, not disjoint broker holdings. The comparison is not a test of
single-account symbol ownership.

## Security-identity audit amendment

The first replay exposed a reused SIP ticker. Snowflake's Class A stock began trading on 2020-09-16, according
to its [SEC annual report](https://www.sec.gov/Archives/edgar/data/1640147/000164014722000023/snow-20220131.htm).
Earlier `SNOW` prints cannot enter its signals or execution marks. Archive the invalid first replay separately.
Rerun all ten candidates with the same recipes, ranks, clocks, stresses and selection rule. This is a data
correction after an initial development replay, not a new independent evaluation interval.

Use the minimum prior-20-session ADV for actual risk-increasing fills in the formal capacity diagnostic.
A pure reduction on reopening can have no observed trailing volume. Count that exit separately rather than
crediting missing volume or using a later print for prior ADV. The estimate does not prove liquidation liquidity.
