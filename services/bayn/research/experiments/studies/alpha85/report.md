# ALPHA-85 · SIP fallback for missing IEX bars

**Decision** `NO_PROMOTION`. The fallback found 14 signals across 72 checkpoints and completed 10–11 simulated trades per scenario. It lost $55.21–$81.94 at 5 bp per side and was negative in both development blocks at that cost. At 2 bp per side, it earned $14.51–$20.37 in aggregate and the 3-second cases lost money in the second block.

The dates were December 18–22 and 26–29, 2023. They were disjoint from ALPHA-84's evaluation dates. The comparison kept the earlier four-symbol, six-bar rule and used the historical SIP bars only when the IEX rule lacked one of its required bars. The strict IEX control selected zero trades on these dates. Both arms used the same SIP execution model and $15,000 maximum desired entry size.

| Delay | Displayed depth used | Completed trades | Net at 2 bp per side | Net at 5 bp per side |
| ----- | -------------------- | ---------------- | -------------------- | -------------------- |
| 3 s   | 50%                  | 10               | $20.37               | -$55.21              |
| 3 s   | 100%                 | 10               | $14.51               | -$70.81              |
| 6 s   | 50%                  | 11               | $16.00               | -$63.55              |
| 6 s   | 100%                 | 11               | $15.48               | -$81.94              |

All positions closed under the simulated rules. Drawdown on available marks was $81.16–$124.17 across the scenarios. Each scenario lacked 8,107–9,194 marks while holding inventory, so the drawdown path was incomplete. This was a displayed-depth replay with modeled event availability and zero JEV calls. The formal sealed holdout remained untouched.

The result distinguishes signal coverage from after-cost performance. The next comparison can retain native IEX decision inputs and use SIP for broker-side fill and stop evidence, consistent with Alpaca Paper's documented use of the national best bid and offer. [Alpaca Paper trading](https://docs.alpaca.markets/us/docs/paper-trading)

The [evidence index](evidence-index.json) pins the paginated market source, the exact T4 result, and the independent checks. All eight scenarios matched the local entry-share check. The runtime lease ended with no Colab runtimes remaining.
