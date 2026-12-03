# JEV v44 Paper fills against the SIP touch

This audit compares all 315 Main Alpaca Paper JEV v44 equity fills on November 24–25, 2026 with the historical SIP
bid or ask immediately before each fill. Paper's net price difference was **$7.04 worse than the SIP touch** on
312 priced fills. Seventeen fills exceeded the displayed size on their execution side.

## Measured results

| Session  | Priced fills / all fills | Priced turnover | Paper price cost vs. touch | Fills above displayed size |
| -------- | -----------------------: | --------------: | -------------------------: | -------------------------: |
| Nov 24   |                  95 / 98 |     $817,191.79 |                     +$1.84 |                          6 |
| Nov 25   |                217 / 217 |   $1,400,401.90 |                     +$5.20 |                         11 |
| Combined |                312 / 315 |   $2,217,593.69 |                     +$7.04 |                         17 |

Positive cost means a buy paid above the ask or a sell received below the bid. Of the priced fills, 218 matched
the touch. Fifty were better by $38.74 in aggregate and 44 were worse by $45.78. A 100 ms maximum quote age leaves
262 priced fills, with the same $7.04 net price cost and 15 fills above displayed size. The one-second cut leaves
one fill without a prior quote and two short covers outside regular hours.

| Fill phase  | Priced fills | Fills above displayed size | Excess quantity valued at touch |
| ----------- | -----------: | -------------------------: | ------------------------------: |
| Open short  |          131 |                          4 |                      $22,433.71 |
| Cover short |          120 |                          7 |                      $32,767.23 |
| Open long   |           30 |                          3 |                      $22,716.07 |
| Close long  |           31 |                          3 |                      $23,003.20 |
| Combined    |          312 |                         17 |                     $100,920.21 |

The 17 affected fills carried $285,377.28 of executed notional. In total, their fills exceeded displayed size by
1,155 shares. The largest fill was 3.56 times the displayed size. The excess-quantity column values only the
shares beyond the displayed touch. A single top-of-book quote cannot determine live quantity, queue priority,
deeper prices, or liquidity replenishment. Alpaca documents that its Paper simulator skips the NBBO size check.
[Alpaca Paper rules](https://docs.alpaca.markets/us/docs/paper-trading)

## Evidence and scope

Every fill matched a native accounting transaction and receipt, with a JEV v44 Paper intent. Exact broker
reconciliations showed zero positions immediately before the open and after the close on both dates. The comparison used
the last unambiguous SIP quote strictly before the fill, at most one second old, with positive size and bid below ask. Historical
quotes for these dates report size in shares. A separate integer-atom verifier read all 313 original pages and
reproduced the signed price cost and size counts.
[Alpaca historical quote schema](https://docs.alpaca.markets/us/reference/stockquotesingle-1)

The two sessions earned $129.02 after posted broker fees and estimated inference expense. Shared costs remain
unallocated. A uniform additional cost of 0.58 basis points on turnover would consume that subtotal. The small
average price difference leaves fill size and its impact on the holding path as material replay uncertainties.
This audit uses retrospective SIP event times and actual Paper fills. Independent market-data arrival times,
borrow and queue behavior, and the unfilled remainder are outside its scope.
[Original P&L audit](../2026-11-26-performance/README.md)

The private reproduction bundle contains the exact fill extract, quote pages, frozen comparison rules and
independent verifier. Object size and SHA-256 passed complete readback.

```text
s3://agents-artifacts/bayn-research-results/JEV-V44-PAPER-SIP-EXECUTION/af289e253cb2250d88e102ee6a0c125a7bd043a408b80ec9ea86d452436ccbab.tar.gz
776520 bytes
sha256 af289e253cb2250d88e102ee6a0c125a7bd043a408b80ec9ea86d452436ccbab
```
