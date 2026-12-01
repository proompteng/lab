# ALPHA-75 · Five-minute stock selection after costs

**Decision** `NO_PROMOTION`. None of the five 2020 calibration thresholds cleared the turnover and net return gates. The predeclared zero-threshold diagnostic produced 144 round trips in 753 development sessions and lost money at both modeled costs.

A Tesla T4 on Colab fit three small neural networks on 675,637 stock and time rows through 2019. Each model estimated ten-minute return net of 5 bp per side and classified whether it was positive. The inputs were completed five-minute bars, causal relative stock features, and time within the session. The strategy selected at most one stock every five minutes at 20% allocation, kept one position or entry pending at a time, and priced the primary arm at the second-next bar open. The immediate arm used the same selections at the next bar open. The 2020 calibration year chose from five fixed thresholds. The 2021 and 2022–2023 splits were evaluated without retuning.

| Development split | Sessions | Round trips | Mean per session | Delayed net at 5 bp per side | Delayed net at 10 bp per side |
| ----------------- | -------: | ----------: | ---------------: | ---------------------------: | ----------------------------: |
| 2021              |      252 |          21 |             0.08 |                       −0.72% |                        −1.14% |
| 2022–2023         |      501 |         123 |             0.25 |                       −1.72% |                        −4.11% |
| Combined          |      753 |         144 |             0.19 |                       −2.43% |                        −5.20% |

Median daily turnover was zero in both splits. All 144 selected prices were available under the bar model. The immediate timing control also lost money at both costs in both periods. The modeled round trips do not establish market depth, fill capacity, sub-minute behavior, or the incremental value of Jev. No Jev inference ran because the candidate failed the economic screen. The sealed holdout remained untouched.

The notebook retains the exact GPU receipt, and the private evidence bundle retains the original freeze, code, receipt, and the independent verifier's four synthetic checks for overlap, ties, abstention, and missing prices. The Antigravity CLI timed out after producing its runnable verifier. [Colab notebook](https://colab.research.google.com/drive/1MOgqOjPvQApLjPOSmbth9LsRWlcoF8Az) [ALPHA-73 source pack](../alpha73/evidence-index.json)
