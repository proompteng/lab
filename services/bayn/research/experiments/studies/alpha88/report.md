# ALPHA-88 · One retry inside the original price limit

**Decision** `NO_PROMOTION`. Neither polling phase had a candidate that could open on retry in the first chronological block. The strategy therefore failed the requirement to increase completed turnover in both blocks before any exit or P&L assumption mattered.

The comparison reused the fixed numerical IEX-ranked ALPHA-87 candidates, their original capped price, and the verified SIP quote grid. It counted known price-limit misses at the original three-second arrival and checked whether a fresh, new quote three seconds later was inside the same rounded cap. Missing initial quotes and partial fills could not authorize a retry. The upper bound grants every qualifying opportunity one opening and ignores depth, occupied inventory, and later exit constraints.

| Polling phase | Dec 18–19 eligible retries | Dec 20–22 price-limit misses | Dec 20–22 possible retry openings |
| ------------- | -------------------------: | ---------------------------: | --------------------------------: |
| 0 seconds     |                          0 |                            2 |                                 1 |
| 1 second      |                          0 |                            2 |                                 2 |

All possible retry openings were on December 21, 2023. The development input had 541 unique incumbent executions to consider before portfolio scheduling. Extra retry fees could only reduce net on otherwise identical paths. No realized candidate payoff, Sharpe, or out-of-sample effect was estimated. The GPU payoff job was withdrawn after the eligibility result disproved the turnover gate. The sealed holdout stayed untouched and no trading authority changed.

The modeled price-cap screen uses displayed quotes. Alpaca Paper uses marketable prices against NBBO and simulates some partial fills without applying displayed NBBO quantities. A change to retry behavior would still require exact broker acknowledgments and fill reconciliation. [Alpaca Paper assumptions](https://docs.alpaca.markets/us/docs/paper-trading)
