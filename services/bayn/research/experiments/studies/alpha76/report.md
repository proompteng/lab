# ALPHA-76 · Seconds-scale stock pressure on ordered Nasdaq data

**Decision** `NO_PROMOTION`. The frozen stock pressure signal lost at displayed bid and ask before extra costs. At the three-second entry delay, one of 755 priced opportunities was positive after 5 bp per side. The modeled portfolio stopped at an unpriced exit.

The full December 30, 2019 Nasdaq TotalView-ITCH sample contained 268,744,780 sequenced messages. Reconstruction produced 23,401 one-second observations for each of 11 symbols, including the opening and closing boundaries. There were zero timestamp regressions and zero broken-trade messages for the selected symbols. The decoder verified gzip integrity, order references, and the session-end marker. Nasdaq's listed external checksum returned HTTP 404. Reassembly checked the published length, pinned server ETag, exact byte ranges, and the previously verified prefix. [Nasdaq sample index](https://emi.nasdaq.com/ITCH/Nasdaq%20ITCH/) [ITCH specification](https://www.nasdaqtrader.com/content/technicalsupport/specifications/dataproducts/NQTVITCHspecification.pdf)

The rule used aggressive buying inferred from printable executions against standing offers, positive displayed queue imbalance, and a nearly unchanged midpoint. It excluded hidden and cross prints from signed flow. Eight stocks supplied entry candidates. The frozen rule found 2,208 eligible stock-seconds and scheduled 815 shared opportunities after the occupancy constraint. Each arm priced a ten-second hold, buying at the displayed ask and selling at the bid. The three-second arm modeled additional decision delay without calling Jev. [Signed-flow motivation](https://arxiv.org/abs/2609.06085) [Order-by-order execution comparison](https://arxiv.org/abs/2611.08701)

| Entry delay | Priced opportunities | Mean midpoint move | Mean ask-to-bid return | Mean after 5 bp per side | Positive after 5 bp per side |
| ----------: | -------------------: | -----------------: | ---------------------: | -----------------------: | ---------------------------: |
|    1 second |                  758 |           +0.39 bp |               −1.26 bp |                −11.26 bp |                            2 |
|   3 seconds |                  755 |           +0.25 bp |               −1.43 bp |                −11.43 bp |                            1 |

Spread cost exceeded the mean midpoint move. A post-run diagnostic assuming a fill at the bid for every priced three-second entry still averaged −9.76 bp at the extra-cost stress. In the portfolio simulation, the three-second stress arm completed 14 round trips and lost $33.82 across those resolved trips before its first unpriced exit. The full-portfolio net result remained unavailable.

The one-day screen measured displayed liquidity and exchange time on Nasdaq. Consolidated quotes, Bayn receive timing, actual fill capacity, and incremental Jev value remain unmeasured. It consumed zero sealed looks. Six parser and scoring tests passed. The Antigravity CLI timed out before writing an implementation, and the replay used the locally implemented decoder and scoring code in the private evidence bundle.
