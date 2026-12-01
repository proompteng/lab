# ALPHA-68 Five-minute cross-sectional reversal and continuation

**Decision** `NO_PROMOTION`. All 18 configurations lost money at 5 basis points per side in each of the three development periods. The tested rules do not advance to native or Paper qualification.

The input was the pinned 2016–2023 Alpaca SIP five-minute archive. Its 8,641,719 rows yielded 7,787,173 regular-session rows for 59 observed symbols across 2,012 sessions after the calendar and listing filters. SPY supplied the market return and was excluded from ranking. Three listed symbols in the frozen source roster had no eligible development observations. The development end was 2023-12-29. Sealed test looks were zero.

The study ranked SPY-adjusted reversal and continuation on 5-, 10-, and 15-minute holding periods at three relative-volume floors. Signals used completed bars only. Each nonoverlapping pair used the next observed open with equal long and short gross weights. Each cost scenario charged the actual modeled entry and exit notional. A missing selected mark left the entire policy session unresolved. Cash had zero strategy return. The study selected the training winner at 5 bp per side on the 128 training days resolved for all 18 policies. It then evaluated that fixed rule across the two later development periods.

The selected rule was 15-minute continuation at a 1.5× volume floor. Values below are basis points per resolved pair relative to unit gross entry notional. Daily totals on incomplete cohorts are withheld.

| Development period | Resolved / scheduled sessions | Resolved pairs | Before modeled friction | At 5 bp per side |
| ------------------ | ----------------------------: | -------------: | ----------------------: | ---------------: |
| 2016–2019          |                   584 / 1,006 |         12,445 |                  −0.114 |          −10.114 |
| 2020–2021          |                     361 / 505 |          7,678 |                  −0.623 |          −10.624 |
| 2022–2023          |                     451 / 501 |          9,529 |                  −0.089 |          −10.089 |

The selected rule also lost money at 5 bp when entry was delayed by one additional bar. The Tesla T4 sweep and independent CPU execution agreed on all 54 policy-period coverage and trade counts. For 162 compared net statistics across 0, 5, and 10 bp per side, maximum absolute CPU–GPU difference was below 0.00002 bp per pair. The GPU computation took 0.637 seconds after the pack loaded.

These are resolved-slice bar proxies. Next-open prices assume zero delay in the primary run. The decisions and fills have no original arrival timing, fresh quote, borrow, market impact, or broker evidence. The retrospective roster was screened for listing dates and has no delisting-universe proof. The result rejects these particular development rules for promotion. It does not establish a broader market null.

The evidence index binds the source archive, calendar, input pack, runtime receipt, verified code, compact GPU output, and full CPU reference. The reproducibility bundle contains source and derived results only.
