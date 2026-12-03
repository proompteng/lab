# ALPHA-81 · SIP quote survival before JEV submission

**Decision** `NO_PROMOTION`. The learned filter improved six-second quote eligibility precision by 1.46–1.97 percentage
points across the four evaluation dates. Each date fell short of the frozen two-point gate. The model retained
89.8–91.9% of the feasible candidate sides, clearing the 80% recall gate.

The hypothesis was that recent changes in displayed depth and price would identify original-touch opportunities
likely to remain executable after inference. The October 2026 queue-sensitive impact paper motivates the depth
features. This study tests an execution screen on equities with a separate target from that paper. [Hafsi, Lillo,
and Szymanski](https://arxiv.org/abs/2610.38442)

## Frozen comparison

The inherited Alpaca SIP panel uses exchange event time with a fixed 100 ms inbound delay, one-second cuts and
conflicting equal-time quotes suppressed. The five stocks are AMD, AVGO, INTC, MU, and NVDA. Each decision cut
initially requires both sides of a positive, uncrossed quote, an age of at most one second, and a spread at most
5 bp. A delayed screen asks whether a $2,500 whole-share entry still fits half the displayed size and would cross
the original side touch with the same spread and freshness limits. Missing or ambiguous delayed quotes remain in the
denominator.

The model used 620,838 eligible stock-second sides from December 18–21, 2023. Three fixed-seed neural models fit
the six-second outcome on a Colab A100. The learned and narrower-spread controls each target an 85% offer budget at
the December 22 calibration cut. The cutoffs are fixed before scoring December 26–29. A synthetic future-only
quote shock left all earlier features unchanged. These development dates were used for other hypotheses before
this evaluation.

| Evaluation date | Learned precision | Spread-only precision | Gain, percentage points | Learned recall |
| --------------- | ----------------: | --------------------: | ----------------------: | -------------: |
| 2023-12-26      |            60.32% |                58.86% |                    1.46 |         90.03% |
| 2023-12-27      |            62.34% |                60.88% |                    1.46 |         91.91% |
| 2023-12-28      |            61.43% |                59.45% |                    1.97 |         89.78% |
| 2023-12-29      |            62.43% |                60.54% |                    1.89 |         91.28% |

## Execution interpretation

Across 628,814 candidate sides, 74.83% still met the original-touch test after one second, 65.00% after three
seconds, and 59.07% after six. At six seconds, 184,093 rows with enough displayed depth and acceptable fresh quotes
had moved outside the original limit. A separate sensitivity after the freeze raised six-second eligibility to
87.19% at a 5 bp price allowance. The 176,829 newly admissible quoted prices were a median 1.38 bp worse than the
original touch. This sensitivity omits v44's actual price quantization, exits, and costs.

The panel contains overlapping decisions. The results measure quote eligibility and give no estimate of actual fills,
stock borrow, queue priority, impact, net P&L, or incremental JEV value. A future evaluation needs original arrival
evidence, the native price policy, a nonoverlapping portfolio replay, and a delay-matched JEV comparison. The run used
zero JEV calls and zero sealed holdout looks.

## Reproduction

The [evidence index](evidence-index.json) pins the private archive with the exact inputs, program, and raw CUDA
receipt. Run `python evaluate.py . new-receipt.json` on CUDA to repeat the fixed fit. Call
`verify_receipt.verify(Path("."))` on the archived result to reconcile all twelve session-delay comparisons against the
independently calculated baseline and recompute the gate. Colab returned an empty owned-runtime inventory after cleanup.
