# ALPHA-32 preregistration

ALPHA-16 and ALPHA-25 did not establish a concentration-robust, cost-resilient edge. ALPHA-32 tests near-open and
near-close price pressure and volume-clock liquidity provision rather than another long close-to-close search. The
closing hypothesis is motivated by [Bogousslavsky (2021)](https://www.sciencedirect.com/science/article/pii/S0304405X21000854).
The toxicity variable is a time-bar proxy for the volume-clock method of
[Easley, López de Prado and O'Hara](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=1695596), not measured order
flow or auction imbalance. These data contain neither buyer/seller identifiers nor order-book/auction messages.

## Inputs and clocks

- Use the pinned exact-62 2016-01-04 through 2023-12-29 SIP archive and official calendar. Register all 46 individual
  stocks, no ETFs as candidate or hedge positions and no crypto. The manifest has three stocks with zero dev rows.
  Keep those columns empty. Require 60 consecutive **prior observed** RTH sessions; reset after a missing session.
  Do not screen on end-of-sample history. This removes listing lookahead within the registered roster, not the
  selection bias inherent in using a fixed, retrospectively assembled roster.
- Use exchange-local RTH bar starts and the official early close. First-six observations end at 10:00. Last-six
  observations on regular days end at 16:00. A close order uses the observed 15:55 bar close (or early-close equivalent).
  As a sensitivity to missing final bars, the primary close-mark replay uses the last actual RTH close within the
  final 30 minutes. Count these modeled executions separately from final-slot executions. When that window has no
  quote, leave the close unfilled; report any resulting overnight carry. No fill uses a fabricated price.
- For the GPU input, store signed within-session log price changes and the final seven VWAP/close ratios in symmetric
  signed-log quantization, and dollar volume in log2 steps of 1/6. The opening return and all execution and GK20
  inputs remain unquantized. Benchmark feature parity on the same encoded input, and measure encoding error against
  the unquantized CPU feature calculation. Never apply feature transport rounding to fills or P&L.

## Primary grid

| ID                   | Signal                                                                                                                                                                                    | Execution                                                                                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ALPHA-32A-NEXT-OPEN  | Reverse last-six dollar-weighted signed return and close vs volume-weighted VWAP. Condition on Amihud and VPIN.                                                                           | Observe full prior close, trade next open, flatten that session's close. Measure prior-close to next-open relation separately, never as tradable P&L.                                                    |
| ALPHA-32A-OVERNIGHT  | Same pressure signal truncated one bar earlier, through 15:50 on regular days.                                                                                                            | Size at prior bar close, trade final 5m bar open, unwind next open.                                                                                                                                      |
| ALPHA-32B-OPENING    | Reverse first-six bar move, conditioned on opening signed volume-clock imbalance and toxicity.                                                                                            | Size at 09:55 close, trade 10:00 bar open, flatten same session.                                                                                                                                         |
| ALPHA-32B-HYSTERESIS | Equal ranks of signed opening toxicity, prior-day five-minute Lévy area and previous close reversal. Smooth five decisions.                                                               | 10:00 bar open. Wait at least three sessions before ordinary changes, use a 30-point L1 deadband, rebalance by the fifth session. Exit ineligible positions at the next scheduled execution opportunity. |
| ALPHA-32C-ERC        | Pre-tail ranks from close pressure, opening exhaustion and volume-clock liquidity/area, each scaled to unit standalone GK20 diagonal risk.                                                | Same 3–5 session order clock.                                                                                                                                                                            |
| ALPHA-32C-SHRINK     | Same three pillars, positive normalized linear coefficients fit to causal trailing three-session forward book returns. Maximize log-growth with a quadratic shrinkage to the equal blend. | Same 3–5 session order clock. Trailing 252 sessions, update every 21, train only on fully observed label horizons marked as training and matured before the order.                                       |

Volume-clock signs use the price change and dollar volume; evaluate up to eight equal-notional buckets of prior GK20
window mean daily dollar volume divided by eight, with the observed partial bucket as a fallback before the first
whole bucket. Use the average absolute signed flow share (VPIN) and average signed share. Lévy area integrates
log price against cumulative normalized dollar volume. Risk is inverse prior GK20 volatility on each side, with a
neutral 80% gross target. Select matching top and bottom thirds with at least nine names per side or abstain.
Every nonzero target name must have diagonal variance share at most 12%. Execution prices can drift from target
risk; report realized book concentration separately rather than censoring orders with later prices.

## Evaluation and selection

Rank the six main trials by exact 5 bp fixed-share cumulative development log-growth, breaking ties in table order.
Record every trial, even if all fail. Costs are 0/2/5/10/15 bp per traded leg and the annual short borrow rate is 50 bp.
Report the ex-MSTR and ex-largest-absolute-realized-contribution name variants with fresh ranking, risk and fitting
for each trial. They are post-selection stresses only, not extra candidates. Keep a strict final-slot exit stress.
Run 20 CPCV splits (three test groups of six, 20-session purge and five-session embargo). Compare with exact-date
B0 and Macro V3 5 bp dev returns. Run the canonical evaluator for all six trials using a separate, fresh daily OHLCV
projection and its own next-open replay; it cannot express the native 5m clocks.

Register a six-name recursive discovery cohort with alpha 1/40 before looking at scores. Evaluate the entire native
5 bp family in TypeScript with no prospective fields. Use the formal shadow allocator twice on the same dated
B0 and Macro V3 returns, with and without the selected candidate. Apply only hypothetical shadow/micro actions.
Report the exact integer final-wealth comparison and corresponding log ratio, separately from the CLI's static
50/50 comparison. Neither dev test authorizes capital or a sealed look.

## Security identity check before scoring

The archive uses tickers, not permanent security IDs. Admission checks rejected a prior use of `SNOW` and
pre-merger `VRT` history before producing any trial scores. Use
[Snowflake's first NYSE trading date, 2020-09-16](https://www.sec.gov/Archives/edgar/data/1640147/000164014722000023/snow-20220131.htm)
and [Vertiv's first post-combination trading date, 2020-02-10](https://www.sec.gov/Archives/edgar/data/1674101/000119312521143296/d137112ddef14a.htm)
as the earliest admissible RTH sessions for those issuers. Neither exception waives the 60-session rule.
A carry book can exit or refresh before its ordinary hold window if its prior target loses eligibility or exceeds
the current causal diagonal-variance limit.

## Supervisor-requested robustness supplement

The six primary trials and selection rule stay fixed. The live runs add 512 circular stationary-bootstrap
replicates per seed at mean block lengths 5 and 20 sessions. Seeds are 32, 132, 232 and 332. Draw paired session
indices across all six native strategies and report 2.5%, median and 97.5% quantiles for net Sharpe and cumulative
log-growth at 5 and 10 bp. The same four seeds perturb the shrinkage solver's initial logits by uniform
noise in [-0.05, 0.05] without changing the original equal-start fit. These stress results cannot select a winner.
The upload follows #16665 and the supervisor override: 184,320 raw bytes per chunk, a five-second pause every six
chunks, and exponential backoff on HTTP 429.
