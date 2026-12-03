# ALPHA-78 · Same-price bid replenishment after aggressive selling

**Decision.** Reject this rule in development. Buying after displayed bid depth rebuilt at the same price produced 145 completed round trips across six sessions. Zero sessions cleared the preregistered combination of positive net P&L at both cost stresses and at least 40 completed round trips.

ALPHA-71 looked for a bid price rebound and measured ten-minute returns. This diagnostic tests bid size rebuilding at an unchanged price after a 15-second stock-specific drop and aggressive selling, with a two-minute holding period. The source hypothesis is consistent with work on queue-sensitive passive impact. [Calibration of Passive Market Impact with a Queue-Sensitive Propagator Model](https://arxiv.org/abs/2610.38442)

The frozen diagnostic selects from eight liquid stocks against SPY using only data through the decision second. The principal portfolio enters three seconds later at the displayed ask, holds for 120 seconds, and exits at the first sufficiently sized fresh bid within five seconds. It holds one position at a time and allocates up to 20% of an independent $10,000 starting account each session. P&L below includes the spread and the stated incremental cost per side. The totals sum the six independent sessions.

| Session    | Delayed round trips | Net at 2 bp/side | Net at 5 bp/side | 5 bp two-sided turnover |
| ---------- | ------------------: | ---------------: | ---------------: | ----------------------: |
| 2019-01-30 |                  55 |          −$51.40 |         −$116.36 |                  21.65× |
| 2019-07-30 |                   8 |           +$7.65 |           −$1.79 |                   3.15× |
| 2019-12-30 |                  17 |           −$0.32 |          −$19.77 |                   6.47× |
| 2020-01-30 |                  41 |          −$33.12 |          −$81.37 |                  16.11× |
| 2021-07-13 |                   6 |           +$2.33 |           −$3.53 |                   1.95× |
| 2021-08-13 |                  18 |          −$28.68 |          −$49.59 |                   7.06× |
| Total      |                 145 |         −$103.54 |         −$272.41 |                  56.38× |

The one-second entry comparison used the same decision schedule and completed 146 trades, losing $96.18 and $266.44. The sell-shock portfolio without the refill requirement completed 407 trades and lost $377.74 and $835.56 on the priced portions. One unpriced exit leaves its full P&L unknown at each stress. Cash returned $0. Causal prefix checks covered each session. Independent integer signal calculations checked all opportunity counts and refill coordinates, and an independent Decimal executor agreed on all 48 session, portfolio and cost combinations.

The six historical, single-venue sessions were previously inspected in ALPHA-77. Displayed-size fills are modeled, and live acknowledgment, queue position and impact were unobserved. No sealed holdout was opened, no JEV call was made, and no forward Paper cohort was started for this rule.

## Reproduction

The [evidence index](evidence-index.json) binds the frozen inputs, exact results and reproduction archive. Extract the archive and run these commands with Bayn’s research Python environment. Both calculators and all six normalized sessions are included.

```sh
cd ordered-panel/replenishment
python screen.py --output result.json.new --coordinates coordinates.csv.new
cmp result.json result.json.new
cmp coordinates.csv coordinates.csv.new
python check.py --output crosscheck.json.new
cmp crosscheck.json crosscheck.json.new
```
