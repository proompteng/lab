# ALPHA-79 · Semiconductor peer follow-through at a two-minute horizon

**Decision** `NO_PROMOTION`. The frozen peer rule lost money after costs on each of the three fully priced development evaluation sessions. The fourth session stopped at an unpriced exit. It closed fewer trades than own momentum every day and failed the preregistered advancement gate.

The replay used 18,761,533 SIP quotes in 168 verified windows. On each evaluation day, it sized whole-share positions up to $2,000 in AMD, AVGO, INTC, MU and NVDA with SPY as the benchmark. Both entry and exit paid the quoted spread and 2 or 5 basis points per side. Entry waited three seconds and required fresh displayed size. Exit looked for a priced, sufficiently sized touch within five seconds of the 120-second hold ending. [Frozen protocol](preregistration.json)

The hypothesis was that faster peers carry information about a lagging stock over a short horizon. ALPHA-69 tested a related, longer-horizon long rule. This screen tested a shorter holding period, inverted direction, own momentum and cash using the same quote panel. An October 2026 study motivated separate forecast and execution tests using institutional flow. This experiment used public quote geometry and did not observe that flow. [ALPHA-69](../alpha69/report.md) [Hao et al.](https://arxiv.org/abs/2610.31141)

| Session    | Peer round trips | Own-momentum round trips | Peer priced net at 2 bp/side | Peer priced net at 5 bp/side | Peer full result |
| ---------- | ---------------: | -----------------------: | ---------------------------: | ---------------------------: | ---------------- |
| 2023-12-26 |               23 |                      109 |                      −$17.99 |                      −$45.04 | Priced           |
| 2023-12-27 |                8 |                       74 |                       −$3.71 |                      −$13.08 | Incomplete       |
| 2023-12-28 |               12 |                      105 |                      −$10.90 |                      −$25.06 | Priced           |
| 2023-12-29 |               30 |                      116 |                      −$35.96 |                      −$70.88 | Priced           |

The 73 priced peer trips turned over $285,012.03 and lost $11.55 even before incremental costs. Their priced losses totaled $68.55 at 2 bp and $154.06 at 5 bp per side. Own momentum traded 404 times. Lower peer losses came with much lower turnover, and cash beat the peer arm on every fully priced day. The largest peer peak-to-trough loss on the priced path was $70.88 at 5 bp. December 27 remains incomplete for all three trading arms, and shorts use hypothetical borrow.

The fixed evaluation ran on a paid Colab high-memory CPU runtime after accelerator allocation failed. A separate scalar implementation reproduced entries, exits, turnover, cost-adjusted P&L, and closed-trade drawdown across all 16 **session and portfolio** combinations. Raw SIP pages, input hashes, the Colab result, and the independent verification are in private object storage. [Evidence index](evidence-index.json)

The model used vendor event timestamps with a 100 ms availability assumption. It made zero native JEV calls and consumed zero sealed holdout looks. Queue priority, actual borrow, original Bayn arrivals and live fills remain unmeasured. This result closes the exact peer rule at the development gate. A deployment decision requires separate matched native JEV evidence.
