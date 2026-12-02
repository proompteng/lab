# ALPHA-86 · Early exits after stalled entry

**Decision** `NO_PROMOTION`. Exiting after two minutes without reaching modeled break-even cut time-weighted inventory by 43–67%. It lost $65.65–$280.10 at 5 bp per side and trailed the 15-minute bracket by $83.88–$289.30 in all four delay and displayed-depth scenarios. The unconditional five-minute exit also trailed the 15-minute bracket in every scenario.

The screen kept the 27 previously observed long entry opportunities from [ALPHA-84](../alpha84/report.md) and [ALPHA-85](../alpha85/report.md) across 19 December 2023 development sessions. All arms shared entry price, size, target, and protective stop. The stall rule checked only observed executable bids through two minutes. It requested a marketable exit with a modeled 500 ms arrival delay if the bid was valid at the check and the best prior bid could not recover a 5 bp charge on each side. The protective target and stop remained active through the modeled arrival. The five-minute control used the same arrival delay.

The idea applies a fast signal to exit timing after entry. The February 2026 research note studied timing at entry. [Improving Performance with Fast Alphas](https://concretumgroup.com/wp-content/uploads/2026/02/Improving-Performance-with-Fast-Alphas-A-Tactical-Overlay-for-Intraday-Trend-Trading.pdf)

| Arrival delay | Displayed depth | Entries | 15-minute net | 5-minute net | Stall-rule net | Stall-rule inventory change |
| ------------- | --------------- | ------- | ------------- | ------------ | -------------- | --------------------------- |
| 3 s           | 50%             | 23      | -$31.99       | -$300.73     | -$253.05       | -67.4%                      |
| 3 s           | 100%            | 23      | $9.19         | -$312.71     | -$280.10       | -66.2%                      |
| 6 s           | 50%             | 24      | $18.23        | -$239.64     | -$65.65        | -42.5%                      |
| 6 s           | 100%            | 24      | $0.92         | -$295.20     | -$125.53       | -46.9%                      |

At 2 bp per side, the stall rule earned up to $115.79 in the six-second scenarios and still trailed the 15-minute bracket in all four. All positions closed. The stall rule lacked 3,552–5,547 inventory marks at 5 bp, so its observed drawdown is incomplete.

This was a fixed-entry development comparison. Earlier liquidation left less exposure. New entry decisions, achievable turnover after freeing capital, and native JEV economics require separate evidence. The replay made zero JEV calls and left the sealed holdout untouched.

The [evidence index](evidence-index.json) binds the exact inputs, CUDA result, and private bucket archive. An independent check matched all 32 retained control-block results. Colab finished on an NVIDIA L4 and confirmed runtime cleanup.
