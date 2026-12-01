# ALPHA-71 · Independent check of bid recovery after isolated selling

**Decision.** Reject the fixed ALPHA-70 rule. Its positive 2023 development estimate did not replicate in the separate 2022 cohort. No sealed holdout or Paper cohort was opened for this rule.

Freeze January 3 through November 30, 2022 before outcomes. Apply the same six symbols, same 20-session rolling inputs, same signal thresholds and 15-minute spacing as ALPHA-70. Preserve each scheduled session in the history, including the shortened November 25 session and its unavailable afternoon time buckets. Across 230 evaluation sessions, the rule found 248 candidates. All 244 distinct SIP quote cuts were completely paginated.

| Group                           | Evaluable marks | Mean after spread | Mean with 5 bp extra per side | Mean with 10 bp extra per side |
| ------------------------------- | --------------: | ----------------: | ----------------------------: | -----------------------------: |
| Bid recovered within 30 seconds |        77 of 81 |          −6.12 bp |                     −16.12 bp |                      −26.12 bp |
| Bid did not recover             |      146 of 149 |          −2.95 bp |                     −12.95 bp |                      −22.95 bp |
| All frozen candidates           |      228 of 248 |          −3.48 bp |                     −13.48 bp |                      −23.48 bp |

The 77 retained marks span 60 event days. At the primary cost the day-bootstrap 95% interval was [−30.04, −2.41] bp. The pooled control shares the same execution timestamps. The candidate averaged 2.65 bp below that control at the primary cost. Eighteen events lacked a synchronized recovery classification, while twenty had missing entry or exit marks. Missing marks remain in denominators.

These are one-share historical ask-to-bid marks using a one-second quote age and a 10-minute horizon. The receipt preserves event-time data, the fixed candidate ledger, and the complete coverage audit. It supports rejecting this rule before committing compute to native replay or model inference.
