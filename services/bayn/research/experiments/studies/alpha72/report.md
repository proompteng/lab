# ALPHA-72 · Historical source coverage for signed-flow exhaustion

**Decision** `NO_PROMOTION`. The historical SIP extracts did not establish the original cross-stream order of trades, quotes, and corrections required by the proposed signed-flow test. The two coverage probes ended without reading a post-signal markout.

The first probe sampled six symbols at four fixed 2021 times. The second took the first bar candidate from each of the first 40 distinct event days in the frozen ALPHA-71 ledger, ordered by timestamp and symbol. The six symbols were AMD, AVGO, INTC, MRVL, MU, and NVDA.

| Development probe | Symbol windows | Complete trade and quote cuts | Touch-side proxy above coverage floor | Midpoint proxy above coverage floor |
| ----------------- | -------------: | ----------------------------: | ------------------------------------: | ----------------------------------: |
| 2021 fixed times  |             24 |                            24 |                                     0 |                                   0 |
| 2022 sell events  |             40 |                            40 |                                     0 |                                   4 |

Both proxies used the last strictly earlier quote, at most one second old. They treated conflicting quote states at the same timestamp, one-sided quotes, locked or crossed quotes, and stale quotes as ambiguous. The touch-side proxy classified trades at or beyond the bid or ask and measured share coverage. A separate sensitivity classified in-spread trades above or below the midpoint, excluded exact midpoint and tied trade–quote timestamps, and measured dollar-volume coverage. Each required at least 80% coverage in both 30-second halves. The sensitivity used all reported dollar volume, including sale conditions that a regular-session allowlist could exclude.

The 2022 probe's touch-side proxy classified 2,968,395 of 6,436,490 reported shares. Inside-spread trades accounted for 2,716,022 unclassified shares and conflicting same-time quote states for another 655,500. Independent implementations agreed on classified shares and coverage in both halves of all 64 windows.

The archived endpoint rows expose event timestamps, trade identities, and quote fields. They lack a common quote–trade arrival sequence and as-of visibility for corrections. Separate endpoint pagination and a strictly earlier event timestamp cannot establish what quote was visible when a trade arrived. The event-time counts measure data coverage. They make no estimate of the underlying mechanism's economic value. A future test requires source data that proves the original ordering and correction availability, a frozen matched control, and fresh executable marks. The sealed holdout remains untouched.

The evidence index binds the source cuts, request receipts, classifiers, synthetic checks, and independent coverage results in the private artifact bucket. [Alpaca historical trades](https://docs.alpaca.markets/us/reference/stocktrades-1) [Alpaca historical quotes](https://docs.alpaca.markets/us/reference/stockquotes-1)
