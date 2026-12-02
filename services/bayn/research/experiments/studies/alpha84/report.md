# ALPHA-84 · Entry sizing by displayed depth

**Decision** `NO_PROMOTION`. Sizing to half the displayed ask at decision time preserved all 13 simulated trades and 89.4–94.5% of full-size turnover. It earned $7.08–$62.70 less than the full-size control across the eight frozen execution scenarios. It failed the requirement to beat both controls in both five-session blocks in every scenario.

## Frozen comparison

The fixed entry signal selected one of AMD, INTC, MU, and NVDA at eight regular-session checkpoints across December 4–15, 2023. Each selection used six completed raw IEX minute bars per symbol. A one-minute buffer separated the newest bar close from the decision. The same candidate, signed price limit, arrival assumption, exit logic, and execution depth applied to all arms. The three desired sizes were $15,000, a fixed $11,700, and the lesser of $15,000 or half the decision ask size. The fixed smaller arm tests whether varying size with displayed depth improves on simply allocating less capital.

The archive has 471,380 SIP quotes and 249,781 trades across 26 fully paginated windows. The replay used a strict 100 ms event-availability assumption and counted a quote's displayed size once. An eligible print inside a fresh preceding NBBO could elect a stop. Stops, targets, and timed exits consumed available bids and included partial fills. This tests one execution implication of state-dependent depth and price sensitivity. [Hafsi, Lillo, and Szymanski](https://arxiv.org/abs/2610.38442)

## Results

The 5 bp per-side results include 5 bp of additional slip on stop fills. All arms closed all 13 positions in every scenario.

| Delay | Execution depth | Full net | Uniform 78% net | Half decision depth net |
| ----: | --------------: | -------: | --------------: | ----------------------: |
|   3 s |             50% |   $23.22 |          $40.45 |                  $16.14 |
|   3 s |            100% |   $80.01 |          $63.86 |                  $66.76 |
|   6 s |             50% |   $81.78 |          $66.64 |                  $29.79 |
|   6 s |            100% |   $82.86 |          $61.97 |                  $42.86 |

The sizing arm was positive in aggregate at both costs and lost money in the second block at 5 bp per side under every delay and execution depth. Observed drawdown fell by $8.08–$9.15 relative to full sizing. The drawdown path excludes 5,824–5,847 unavailable 100 ms inventory marks per scenario. The executed cash results carry no open positions. Five sessions per block and 13 trades total cannot establish a durable risk change.

IEX bar gaps deferred 51 of 80 checkpoints. A separate comparison at those same times found complete SIP bars at all 80 and a qualifying SIP signal at 20 of the 51 deferred checkpoints. The sizing replay kept its frozen IEX selection. The coverage comparison supplies no evidence about the profitability of the additional SIP signals. [Alpaca historical bars](https://docs.alpaca.markets/us/reference/stockbars)

## Reproduction

The [evidence index](evidence-index.json) pins the original source, panel, evaluator, CUDA receipt, and independent verification. Run `python evaluate.py . receipt.json` with the verified transport files on CUDA. The T4 run matched preflight entry shares, verified the result against the daily totals, and left zero Colab runtimes. This study used exchange event time and a fixed signal proxy. It opened no sealed holdout and made no JEV calls. Native v44 comparison still requires the original arrival and provider evidence.
