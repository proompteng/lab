# ALPHA-65 Quote geometry and displayed size

**NO_PROMOTION.** The geometry model reduced the one-position Pure ETF quote proxy's losses while trading on fewer days. Adding displayed size produced the same trades and log growth at every cost tier. The native frozen B0 comparison and the sealed holdout were outside this experiment.

## Matched development test

Re-read the 287 fixed ALPHA-64 opportunity windows on IEX. Bind a displayed-size observation only when the best bid and ask at modeled decision availability match the event-time quote-pricing geometry and the last quote is fresh. The size feature is the log ratio of the displayed ask size to its trailing five-second same-price median. A window needs ten eligible same-price observations. The feature was available on 77 of 272 valued proxy windows. Of the others, 164 failed the geometry check and 31 lacked ten eligible same-price updates.

Both models used the same 41 marked training opportunities across 20 January–June sessions. The geometry inputs were spread, adverse touch and checkpoint minute. Each model used fixed unit-penalty ridge and entered on positive expected marked P&L after 5 bp per executed side. The size model fell back to the geometry model when size evidence was absent. Test on the same 125 resolved July–December development sessions, including zero-trade days. Thirty-six test windows supplied size evidence. One unresolved exit made December 14 unavailable to all arms.

| Arm                       | Trading sessions | Log growth at 5 bp per side |
| ------------------------- | ---------------: | --------------------------: |
| Unfiltered breakout proxy |               30 |                  −955.51 bp |
| Quote geometry            |               15 |                  −154.35 bp |
| Quote geometry plus size  |               15 |                  −154.35 bp |

At 5 bp per side, the geometry model improved paired proxy log growth by 801.16 bp. The 90% mean daily lift interval from the five-session stationary bootstrap was +1.044 to +15.126 bp/day. The strategy still lost money at all five cost tiers. It lost 59.79 bp with zero additional fee or slippage after paying the quoted spread. Adding displayed size changed zero sessions and the paired interval was zero throughout. The models use a fixed 30-minute quote mark and omit native fills, protective exits, fee settlement and data-cost allocation. The proxy result supports retiring the fitted size variant.

## Reproduction

The authorized Colab Tesla T4 ran 60,000 paired bootstrap replications. A separate NumPy calculation matched all fifteen arm and cost totals and recovered each arm's trading frequency. Fetch the [private evidence index](evidence-index.json), verify the artifact bytes and run the archived notebook with the verified development pack. The source archive contains the original quote pages and executable derivation. The result archive holds the exact Drive-retrieved stdout and the aggregate NumPy readback.
