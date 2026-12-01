# ALPHA-77 · Seconds-scale stock selector

**Decision** `NO_PROMOTION`. The registered calibration day had no threshold with a trade. Its best prediction was -3.3557 basis points after modeled costs across 120,781 eligible stock-second decisions. The gate required positive net at both stresses and at least 40 completed trips in each session. The two later dates replayed the frozen model at the registered zero threshold for diagnosis.

## Frozen development evidence

Colab fitted 343,938 examples from the three 2019 fit dates on a Tesla T4 in 13.07 seconds. The six sessions contained 2,170,394,493 Nasdaq ITCH messages. Local reproduction checked 64 CUDA outputs with a maximum absolute difference of 0.0000048 basis points.

| Evaluation day | Eligible stock-second decisions | Highest modeled net score (bp) |
| -------------- | ------------------------------: | -----------------------------: |
| 2021-07-13     |                         135,890 |                        -6.2290 |
| 2021-08-13     |                         134,629 |                        -5.3246 |

An eight-stock, long-only selector used displayed one-second book and flow features, a 30-second hold, and a 38-second nonoverlapping reservation. It crossed the displayed ask for entry and sold at the first valid displayed bid within five seconds of the planned exit. Whole shares were limited by displayed size and 20% of a $10,000 starting portfolio. The primary entry waited three seconds. Its paired control used the same selections one second after decision. The separate signed-flow control used the same three-second delay and portfolio rules. Cash returned $0.

| Evaluation day | Extra bp per side | Ranker trips (3s) | Same picks (1s) | Signed-flow trips (3s) | Signed-flow closed-trade P&L ($) | Unpriced exits | Full signed-flow P&L ($) |
| -------------- | ----------------: | ----------------: | --------------: | ---------------------: | -------------------------------: | -------------: | -----------------------: |
| 2021-07-13     |                 2 |                 0 |               0 |                    358 |                          -337.15 |              1 |                  Unknown |
| 2021-07-13     |                 5 |                 0 |               0 |                    359 |                          -718.42 |              1 |                  Unknown |
| 2021-08-13     |                 2 |                 0 |               0 |                    324 |                          -297.67 |              1 |                  Unknown |
| 2021-08-13     |                 5 |                 0 |               0 |                    324 |                          -646.84 |              1 |                  Unknown |

The replay stops a portfolio at its first unpriced exit and retains the resolved prefix dollars. The primary and independent Decimal implementations agreed on execution counts, missing exits, turnover, and closed-trade dollars for all twelve evaluation arms. The Decimal implementation came from the subscription-authenticated Antigravity CLI worker. The controller verified it locally after the worker timed out.

This is a single-venue development simulation using exchange timestamps and modeled friction. It used zero JEV calls and zero sealed holdout looks. A future qualification requires original Bayn receive ordering, reference quotes for the intended venue, attributable broker fills and expenses, and a delay-matched JEV comparison. The registered frozen B0 source finding is tracked separately. [ALPHA-74 source audit](../alpha74/report.md)

## Reproduction

The [evidence index](evidence-index.json) identifies two SHA-256-verified private bucket objects. Extract the frozen input archive into an `ordered-panel` directory and the evaluation archive into its parent. From `ordered-panel` with the Bayn research Python environment active, run these commands. The preregistration and source receipts identify the raw exchange archives.

```sh
unzip -n bayn-ordered-panel-fit.zip fit-pack.npz
python materialize.py --root . --phase panel --output reproduced-pack.npz
python evaluate.py --root . --pack reproduced-pack.npz --fit-pack fit-pack.npz \
  --model model.json.gz --output reproduced-evaluation.json
python reconcile_day.py 2021-07-13 reproduced-reconciliation-2021-07-13.json
python reconcile_day.py 2021-08-13 reproduced-reconciliation-2021-08-13.json
```
