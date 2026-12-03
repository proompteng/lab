# ALPHA-73 · Turnover ceiling and causal stock selection

**Decision** `NO_PROMOTION`. The fixed ridge signal produced no trades in 753 development evaluation sessions. The observed price dispersion supports continuing to investigate signal quality. The hindsight selections provide no executable trading rule.

The study used a hash-verified slice of the same 2016–2023 five-minute historical bar pack used in ALPHA-68. Eleven of the twelve preselected research stocks had data in the pack. SNDK was absent. SPY supplied the benchmark. All data ends on December 29, 2023. The sealed holdout remains untouched.

The primary rule fit one ridge through 2020 on 298,995 rows. It used eight causal, within-session features covering SPY-relative returns, cross-sectional ranks, bar close location, the first half-hour return, recent relative volume, and volatility. It selected at most one long every 15 minutes with expected gross return above 10 bp. The primary priced the stock at the second-next bar open and exited ten minutes later. The immediate timing and fixed-rank controls used the same selected slots. Both legs paid the modeled cost.

| Evaluation period | Sessions | Slots with finite features | Maximum model estimate | Selected trades |
| ----------------- | -------: | -------------------------: | ---------------------: | --------------: |
| 2021              |      252 |                      6,036 |                7.08 bp |               0 |
| 2022–2023         |      501 |                     11,988 |                8.06 bp |               0 |

The second experiment gave a selector the future return across the available stocks in each slot. For each cadence it allowed cash when no priced stock could cover costs. These are optimistic ceilings conditional on the recorded bar opens, before quote and inference costs.

| 2022–2023 with a one-bar added entry delay | Resolved slots | Positive hindsight slots at 5 bp per side | Equal-stock mean at 5 bp per side |
| ------------------------------------------ | -------------: | ----------------------------------------: | --------------------------------: |
| 5-minute holding and cadence               |         36,465 |                                    27,545 |                          −9.90 bp |
| 10-minute holding and cadence              |         17,982 |                                    14,407 |                          −9.81 bp |

The 10-minute ceiling still had 11,834 positive slots at 10 bp per side. The causal model failed to turn that dispersion into a signal with enough estimated margin for paid JEV. Future JEV evaluation needs funded candidates supported by decision-time quotes, then immediate numeric, delay-matched numeric, and model decisions over the same opportunities. These bar proxies contain no original arrival sequence, executable depth, broker fills, or realized inference expense. The results cannot establish sub-minute performance.

The NVIDIA L4 ran both experiments on Colab. An independent NumPy check reproduced all 48 ceiling period aggregates and all nine frozen-weight strategy/control period results. The evidence bundle preserves the exact CUDA receipts, source, pinned input subset and local verification. [Colab notebook](https://colab.research.google.com/drive/1MOgqOjPvQApLjPOSmbth9LsRWlcoF8Az) [ALPHA-68 input and prior screen](https://github.com/proompteng/lab/pull/16775)
