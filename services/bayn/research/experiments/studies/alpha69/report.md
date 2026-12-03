# ALPHA-69 · Semiconductor lag after a sector move

**Decision.** Reject this fixed entry rule for promotion. It survived the SIP quote-gap falsifier, then failed the 10-minute touch markout at the 30-second decision delay.

The development screen used AMD, AVGO, INTC, MRVL, MU and NVDA as peers, and INTC, MU and NVDA as long candidates. SPY and SMH supplied market and sector returns. The bar rule used only completed minutes and fitted its factor model on the preceding 20 sessions. The tuning-free quote check used the first 100 SIP bar candidates in chronological order, with a one-second maximum quote age and a gap floor of the greater of 8 bp or twice the quoted spread. No sealed holdout was read.

| Feed and delay  | Bar candidates scored | Synchronized | Gap retained | Gap collapsed |
| --------------- | --------------------: | -----------: | -----------: | ------------: |
| IEX, 2 seconds  |                    28 |           20 |            7 |            13 |
| IEX, 30 seconds |                    28 |           17 |            3 |            14 |
| SIP, 2 seconds  |                   100 |           89 |           64 |            25 |
| SIP, 30 seconds |                   100 |           89 |           47 |            42 |

The same bar rule emitted 28 deduplicated IEX candidates and 505 SIP candidates in 60 evaluation sessions ending March 28, 2023. The quote falsifier required 80% collapse among at least 80 evaluable candidates. SIP collapse at 30 seconds was 42 of 89, or 47.2%. The IEX sample was too small for that decision rule.

| SIP candidates retaining a gap | Evaluable touch marks | Mean touch | Mean with 1 bp extra per side | Day-bootstrap 95% interval, touch |
| ------------------------------ | --------------------: | ---------: | ----------------------------: | --------------------------------: |
| 2-second entry                 |              60 of 64 |   +1.98 bp |                      −0.02 bp |               [−13.48, +16.13] bp |
| 30-second entry                |              43 of 47 |   −1.26 bp |                      −3.26 bp |               [−13.74, +11.84] bp |

Markouts buy one share at the ask and mark to a sale at the bid 10 minutes later. Neither leg may use a quote older than one second. Three of the 100 sampled events fell outside the session for the proposed exit and remained in the denominators. For 40 same-event candidates passing the 30-second gate with both marks available, the delayed entry averaged 2.13 bp below the immediate entry. Day-bootstrap intervals describe retrospective sampling variation across a small January 2023 cohort.

The archive uses historical Alpaca quote event times. Bayn arrival timestamps, execution, fill probability, position sizing, JEV recommendations and fully costed net portfolio returns remain untested. The two-second result does not clear the cost stress. This screen does not open a native replay or Paper cohort for this rule.
