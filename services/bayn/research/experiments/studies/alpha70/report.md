# ALPHA-70 · Quote recovery after isolated selling

**Decision.** Retain the fixed rule for an independent development check. It averaged +4.56 bp at the primary cost on 26 observed cases and −5.44 bp under cost stress. This cohort does not support promotion.

Use AMD, AVGO, INTC, MRVL, MU and NVDA. At each completed-minute cut, require the stock's three-minute return minus the SMH return to be at or below the negative of the greater of 30 bp and 2.5 times its standard deviation over the previous 20 same-time sessions. Require SPY and SMH to each move by at most 10 bp and the stock's last minute volume to reach twice its same-time median. Enforce 15 minutes between candidate cuts in each stock. The SIP rule found 95 candidates over 60 development sessions ending March 28, 2023, after 20 warm-up sessions.

Freeze the candidates before quote lookup. At +30 seconds require the bid to have recovered since the cut by at least the greater of 5 bp and twice the current spread. Use the ask at +30 seconds and bid at +10 minutes 30 seconds for the one-share markout with a one-second maximum quote age. Include all 95 frozen opportunities in the coverage denominator. The pooled control uses the same +30-second timing with no recovery requirement.

| Group                 | Evaluable marks | Mean after spread | Mean with 5 bp extra per side | Mean with 10 bp extra per side |
| --------------------- | --------------: | ----------------: | ----------------------------: | -----------------------------: |
| Bid recovered         |        26 of 27 |         +14.56 bp |                      +4.56 bp |                       −5.44 bp |
| Bid did not recover   |        50 of 56 |          +1.57 bp |                      −8.43 bp |                      −18.43 bp |
| All frozen candidates |        82 of 95 |          +6.64 bp |                      −3.36 bp |                      −13.36 bp |

The retained group had 20 distinct event days and a 95% day-bootstrap interval of [−14.82, +25.15] bp at the primary cost. Eleven of its 26 marks were MRVL. Twelve candidates lacked the strict quotes required to classify recovery. Bid and ask marks from historical event timestamps cannot establish arrival alignment, execution, size, inference value or complete portfolio returns.

The independent check freezes January 3 through November 30, 2022 with 20 warm-up sessions and the same rule and costs. It includes all eligible events over those fixed dates. The sealed holdout remains unopened.
