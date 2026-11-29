# ALPHA-24: Volatility-managed ETF carry and trend

## Questions and pre-registration

1. Can a long-only ETF sleeve add a distinct return stream to B0 and Macro V3 after trading costs?
2. Can the same inverse-variance idea and a 15% drift band improve the exact Macro V3 replay and its paired B0 book?

[ALPHA-23](alpha23-crypto-funding-carry.md) found +1.5745 / +1.5192 Sharpe at 15 / 25 bp on extended
Binance, with 19/20 positive splits. PBO was 0.65, and exact Alpaca peaked at +0.5471 / +0.4860 and
PBO 0.70. Its band was 1.5% of NAV per asset, not the 15% portfolio drift threshold tested here.
ALPHA-24 tests a fixed six-rule grid on the complete daily ETF development calendar. A smaller search
does not guarantee lower PBO. Unlike the broad directional ETF rotation in ALPHA-6, this grid buys
the stronger side of matched ETF pairs, uses an explicit Treasury carry hurdle, and tests correlation
against the two exact books.

[Moskowitz, Ooi and Pedersen (2012)](https://doi.org/10.1016/j.jfineco.2011.11.003) motivate two-horizon
trend confirmation. [Koijen et al. (2018)](https://doi.org/10.1016/j.jfineco.2017.11.002) distinguish
carry from expected price appreciation. The registered SIP tape has total-return marks, not forward
curves or point-in-time distribution yields. This study uses SHY's trailing 126-session log total
return, floored at zero and divided by 126, as a short-Treasury yield proxy and opportunity-cost hurdle.
It includes duration gains and losses, is not the fund's yield to maturity, and does not identify any
individual ETF's dividend or futures roll carry. Cash earns zero. No synthetic carry is credited.

Each rule gives three independent pair decisions one third of capital each. A side wins only if it
outperforms its partner over **both** 21 and 63 sessions and its own return over each horizon exceeds
the SHY hurdle scaled to that horizon. Otherwise, that budget stays in cash or SHY as registered.
The UUP/SHY block uses SHY as the relative hurdle; failure to select UUP follows the rule's idle policy.
These are long-only spread **signals**, not dollar-neutral spread positions. The second and third rules
test commodity, dollar, and rates without an equity leg. Ticker overlap with Macro V3 is possible, so
orthogonality is tested on net returns, not assumed from the pair design.

| Trial                     | Fixed pair decisions      | Idle budget |
| ------------------------- | ------------------------- | ----------- |
| `duration-credit-global`  | TLT/IEF, HYG/LQD, EEM/EFA | Cash        |
| `metal-dollar-inflation`  | SLV/GLD, UUP/SHY, TIP/IEF | Cash        |
| `energy-dollar-duration`  | USO/DBC, UUP/SHY, TLT/IEF | Cash        |
| `inflation-credit-metals` | TIP/IEF, HYG/LQD, SLV/GLD | SHY         |
| `energy-credit-global`    | USO/DBC, HYG/LQD, EEM/EFA | SHY         |
| `metals-dollar-global`    | SLV/GLD, UUP/SHY, EEM/EFA | SHY         |

[Moreira and Muir (2017)](https://doi.org/10.1111/jofi.12513) motivate multiplying the seed by
`min(1, 0.10² / annualized_variance)`. The variance is 252 times the mean squared simple return of the
**current seed** projected onto the last 20 completed close-to-close observations. This is a
long-only inverse-variance cap anchored at 10%, not an inverse-volatility constant-risk target or a
bound on realized volatility. [Baltas and Kosowski (2020)](https://doi.org/10.1002/9781119599364.ch3)
motivate testing trading frequency and turnover. The review grid starts at the first session and repeats
every five sessions. A review must move at least 15% of prior NAV on the larger of the buy and sell
sides. There is one 126-session warm-up and no fitted parameter, volatility floor, or searched threshold.

The ETF replay starts at $60,000 in cash. It sizes whole share equivalents from the prior close and NAV,
leaves a 1% cash buffer in target weights, and prices both sides at the next archived open. Sales execute
first. An opening gap that makes the buy basket unaffordable cancels those buys without resizing them.
Fees apply to every executed dollar. One-way turnover is half the absolute traded notional divided
by prior close NAV, annualized by 252 sessions. There is no leverage or short borrow. This assumes
sale proceeds can fund the same opening rotation. It does not simulate settlement restrictions, market
impact, or fill priority. Adjusted prices are research marks, not historical raw order prices or a
guarantee an eligible Alpaca account could obtain those fills.

## Tests and decision rules

Use exactly the registered 2,012 XNYS sessions from 2016-01-04 through 2023-12-29 from the Galactic SIP
development pack. Keep all six rules. The 5 and 10 bp per-side paths use chronological replay and a
six-group, three-test-group CPCV with 20-session purge and 5-session embargo. Each split scores the
continuous portfolio path on its own dates. No estimator refits on train or test membership. PBO ranks
each train winner against all six test results; any unrankable fold vetoes PBO. DSR uses the six-rule
daily Sharpe dispersion, not a cross-study or serial-dependence adjustment.

Required at both costs: Sharpe at least 1.00 / 0.85 respectively, PBO below 0.25, positive DSR, at least
16/20 splits positive at both fees, absolute correlations strictly below 0.20 with **each** benchmark,
and one-way turnover at most 8× per year. The 37.5/37.5/25 B0/Macro V3/candidate mix must improve
on the same-date 50/50 book at both costs. Both books pay the stated fee on the full L1 sleeve
transfers for daily resets. Also require the mix's dev Sharpe to exceed the published +1.924 at 5 bp.
That figure is a separate historical replay reference, not a contemporaneous dev control or evidence
of realized live performance. Ex-top-1 and ex-top-3 remove the largest realized gross contribution
volatility at 5 bp, retain the signals, and send the removed target budgets to cash. Each stress must
retain the economic gates. The registered promotion gates remain separate and unchanged.

The structural audit measures submitted whole-unit deltas over the full prefix through a nonzero order
day. It flips the direction of every subsequent nonflat OHLC candle while changing its price level, then
independently changes just the execution session close. Both shocks must stay below `1e-12` units. The
stock playground evaluator also scores all six builders with `metal-dollar-inflation` as the fixed
diagnostic selection and a 63-session phase window. Its canonical 15-fold replay uses open-sized
fractions and 5 bp decision events. It is a separate robustness screen, not the fixed-unit result.

For the direct diagnostic, reuse the registered F4 and O1 targets, original 7% cap, review calendars,
whole-share execution, and next-session buy after a sell. Change only the drift band from 12% to
15% and multiply non-SHY targets by the same 10%-anchored inverse-variance cap. The overlay projects
the joint Macro V3 target onto 20 completed returns at each review and parks the difference in SHY.
Both cost tiers must improve Macro V3 Sharpe, reduce max drawdown and turnover, and not reduce
Sharpe or CAGR or increase drawdown for the 50/50 B0 book. This diagnostic is not one of the six
Sleeve #3 trials and cannot authorize a strategy change.

This registration does not authorize opening the holdout. There is no sealed scorer in this change.
