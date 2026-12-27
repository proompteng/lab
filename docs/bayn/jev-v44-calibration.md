# Jev v44 decision calibration

**Verdict:** v44 uses structural answers as the probability term of a two-outcome ranking formula. They do not answer
whether a target will execute before a stop. Validate target obstruction first: it alone rejected 283 of 707 funded
proposals in the retained readback. Keep v44 and its risk controls unchanged. Neither a floor on the current score nor
restoring v43's equity reward-to-loss floor is supported by these observations.

## What v44 scores

Audited source: `bf383c3b71a1360d84099603ce5b010a726c398d` ([v44 restoration PR](https://github.com/proompteng/lab/pull/16796)).
The [compiled protocol](../../services/bayn/src/jev/protocol.ts) pins `jev-1.14.0`, parameter SHA-256
`ba1bf25a3c184102bb0243ee2311cd76406a952f48533d7e4bfe1dd04c80e2b3`, and question-policy SHA-256
`26fdef322e448b597429bb6ccd0c51d118102128d4d50291f30fc799867ed4bf`. These are source identities, not a live deployment check.

1. [Admission and CHART](../../services/bayn/src/jev/entry-inference.ts) start at a verified flat-account IEX cut,
   with completed minute data, an executable quote and a funded-source feasibility check. The
   [CHART request](../../services/bayn/src/jev/chart-questions.ts) uses one PNG, its exact source OHLCV and a bid
   reference. Each of support, resistance and base gets a presence Noul and a Box. Presence at or below 0.30 rejects
   the dependent structure. A rounded zero-area Box cannot identify a candle. Code maps valid support and resistance
   Boxes to eligible candle IDs within the renderer margin, using the lowest enclosed support wick or nearest enclosed
   overhead high. Base mapping uses the longest eligible contiguous range of enclosed bodies, excludes the newest candle
   and breaks ties toward the latest end. These checks prove source correspondence, not that the structure held.
2. [Long](../../services/bayn/src/jev/entry-proposals.ts) and [short](../../services/bayn/src/jev/short-entry.ts)
   proposals bind chart IDs and quote-side terms. Recovery and rejection put the stop beyond the selected invalidation
   wick and the target on the near side of the opposite wick. Breakouts and breakdowns put the stop beyond the far
   boundary and project the target one base range beyond the break. Code quantizes prices, reserves 5 bp each for equity
   quote drift and limit slippage, and checks the 15 bp stop-distance floor from bid for longs or ask for shorts.
   Funding models a loss at the stop-limit and strictly positive net profit at the target. The 1.20 equity payoff
   floor was [intentionally removed](positive-net-target-cutover.md); v44 retains the crypto floor.
3. The final [long](../../services/bayn/src/jev/entry-questions.ts) and
   [short](../../services/bayn/src/jev/short-entry-questions.ts) calls receive the completed source bars, selected
   terms, prior model assessments and code-computed facts. Supplemental Webull data, when present, is a separate context,
   not execution evidence. The [typed decoder](../../services/bayn/src/jev/contract.ts) binds answer IDs, kinds and model
   to the request and bounds each Noul to [0, 1]. A [Noul](https://docs.typesafe.ai/primitives/noul) answers the stated
   yes/no question. [Box](https://docs.typesafe.ai/primitives/box) confidence describes localization, not payoff.
   The earlier model output on the same chart is not independent corroboration.
4. Setup confirmation and stop invalidation must each be at least 0.70, and obstruction must be at most 0.30.
   `structuralSupport = min(confirmed, invalidates, 1 - obstructed)`. The
   [selector](../../services/bayn/src/jev/decision.ts) rounds this value to a 10,000-part scale and ranks supported
   proposals by `s * G / L - (1 - s)`, where `G` is modeled net target gain and `L` is positive modeled stop loss.
   It breaks ties by support, lower modeled loss, symbol and proposal ID. It skips duplicate symbols and does not
   reject a negative score. Those three chart propositions are neither mutually exclusive outcomes nor a probability
   of the target-first event. Even a correctly calibrated answer to each question would not establish that probability.
5. The selected plan binds a signed weight and its exit prices. [Native compilation](../../services/bayn/src/jev/runtime.ts)
   rechecks pricing and caps quantity; the strategy allows one position and at most 20% gross/symbol weight. Equity
   shorts require current margin and easy-to-borrow evidence, whole shares, and 150% initial collateral without
   using proceeds to enlarge the budget. Final broker/account risk checks are separate. The
   [exit path](../../services/bayn/src/jev/exit.ts) uses fresh liquidation bid/ask, broker protection, the 15-minute
   deadline from first fill, and the regular-session close window. It does not ask Jev how to exit. Timeout, partial
   fill, missed protection and close liquidation do not reduce to the two payoffs in the rank formula.

## Why validate obstruction first

The committed [plan results](evidence/2026-11-26-performance/plan-results.txt) independently reproduce the 24 and 41
flat episodes and 22 and 28 resistance-rejection shorts on November 24 and 25, 2026. The
[funnel results](evidence/2026-11-26-performance/funnel-results.txt) record 456 final Jev receipts across those dates.
The supervisor's typed readback found that obstruction alone rejected 283 proposals versus 133 for confirmation
and six for stop invalidation, and supplied the unique minimum for 63 of 82 passing proposals. A positive-score
slice of the filled resistance-rejection shorts still lost $15.66 gross. These are static, development-only
summaries, not the entries a changed one-position portfolio would have made or evidence of correct vetoes.
The separate AgentRun evidence receipt records the aggregate readback and its limitations.

## Question decisions

These are research decisions, not changes to existing request bytes or to broker safety.

| Current question, both sides unless noted                      | Decision and independently observable check                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `support_present`, `resistance_present`, `base_present`        | **Keep for the first comparison.** Test each against a chart-only reference with None and Ambiguous codes. Their current >0.30 presence gate does not require high certainty. Delete separate presence questions only if validated anchor nomination alone matches coverage and error rates.                                                                                                                   |
| `support_region`, `resistance_region`                          | **Keep as localization, not scoring.** Verify exact reaction candle IDs and the near/far side of the bid using the predecision chart. Reviewers see the source bars and bid, not CHART or final answers or future market data. Count wrong IDs as wrong even when the Box decodes.                                                                                                                             |
| `base_region`                                                  | **Keep as localization, change the reference to exact first/last IDs.** The reference requires at least two adjacent overlapping completed candles, with the move outside the nominated window. Reject windows through missing minutes or including the break candle. Do not equate a valid Box with a valid consolidation.                                                                                    |
| `support_recovery_confirmed`, `resistance_rejection_confirmed` | **Keep unchanged in the first ablation.** For a later replacement, label a completed test and subsequent move away independently: a wick covers the bound level, closes on the recovery/rejection side, then the next contiguous minute closes farther away on that side. An open candle or a gap cannot confirm this. If the deterministic facts suffice, delete the Noul instead of having Jev re-read them. |
| `base_breakout_confirmed`, `base_breakdown_confirmed`          | **Keep unchanged in the first ablation.** Compare to two newest contiguous completed closes strictly outside the same validated base boundary, both after the base ends. Preserve direction, wrong-edge closes and ambiguous source windows as distinct cases.                                                                                                                                                 |
| `*_stop_invalidates`                                           | **Keep the model gate in the first ablation; never remove stop safety.** References check the protective stop beyond the verified invalidation extreme, correct quote side, tick rounding, existing stop-distance floor and ordered stop-limit/target. The arithmetic is code-owned. Six sole vetoes do not establish that the model adds nothing beyond geometry or that the anchor is meaningful.            |
| `*_target_obstructed`                                          | **Change first.** Compare the v44 Noul to the observable repeated-level reference below. In the candidate, replace this Noul with the reference, and remove every Noul from the payoff rank. An obstruction score or a missing level does not estimate a chance of reaching the target.                                                                                                                        |

For the broader v44 questions, use two independent reviewers blinded to the model, P&L and all post-cut data. Freeze
the chart-only rubric before labeling: support requires a test and an observed rebound, resistance requires repeated
rejection, and a base requires contiguous overlapping candles before the break. Allow None and Ambiguous, record
agreement before adjudication, and preserve disagreements. For the current obstruction question, require the reviewer
to cite the exact reaction candle IDs and the opposing level strictly between the proposed entry and target. A fuzzy
region not covered by the narrow reference is not proof that the original model answer was wrong.

## Offline obstruction reference and candidate

[The research helper](../../services/bayn/tools/jev/target-obstruction-reference.ts) asks one narrower question:
**Did two completed candles turn at the same observable price strictly between the funded entry limit and target?**
Its only inputs are the exact chart bars and IDs, the bound equity proposal, and the expected minute count from the
sealed snapshot range. It requires at least five real contiguous completed minutes through the cut.

- A long needs two strict local highs against their adjacent completed minutes; a short needs two strict local lows.
  Compare their exact retained prices, without choosing a zone width on this sample. A target endpoint is not
  an intervening level. Return the first confirmed pair and its IDs, `ABSENT` for no qualifying pair in a complete
  chart, or `UNKNOWN` for insufficient coverage or binding. `ABSENT` does not mean clear future price action.
- Calculate this label in code. A new provider call is not needed to compute it. Score the existing obstruction
  Noul against this fixed narrower label and separately against the blinded broader annotation. Report false vetoes,
  missed visible levels, ambiguous/missing counts, and agreement for v44's <=0.30, (0.30, 0.70), >=0.70 bands.
  Where independently resolved labels exist, report Brier score and bin reliability for the **chart event**,
  with coverage and session-level uncertainty. Use the full 707-proposal denominator, not the filled subset.
- Proposed matched arm: reuse the sealed CHART and funding stage and the current confirmation/stop gates; reject
  `PRESENT`, keep `UNKNOWN` unavailable, and rank eligible proposals by lowest modeled loss, then symbol and
  proposal ID. The [existing research ablation](../../services/bayn/src/jev/entry-ablation.ts) provides that tie-break,
  not a profit estimate. Hold completion time and actual metered costs fixed while reusing v44 receipts.
  Also compare the two obstruction gates at that same rank to isolate the gate from the ranking change. A later
  separately approved provider contract could omit the obstruction question; study any latency/cost savings separately.

Economic targets are independent. Label target-first, stop-first, or a complete neither-before-horizon case from
ordered, fresh executable quote and fill evidence after the first fill, retaining time/close exits and unresolved
and no-fill cases separately. Ambiguous ordering or missing quotes are not stop-outs. Report fee- and execution-net
payoff in risk units and per fixed-budget opportunity. Use actual net payoff distributions, including other exits,
to estimate expected payoff on later, disjoint sessions. Do not fit or grade a win-probability mapping on the same
two dates, or turn the deterministic reference or its complement directly into a probability.

## Matched evidence and next action

Use the [retained session export](study-evidence-export.md) and [matched entry contract](matched-entry-study.md).
Pin complete native batches, the independent schedule including when v44 held a position, original stream arrival
cuts, decision/route times, quote capacity, opening capital and tariffs. Use the native batch/receipt verifiers before
extracting typed judgments. For each received final response, reproduce its handoff and rebuild the chart from its
exact request's `chartSource` using the pinned Node runtime. Pass the proposal and the expected minute count from the
sealed range to `labelTargetObstruction`. Bind the result to the request, response, proposal and chart hashes.
Keep proposals from unusable batches in label diagnostics without treating the batch as actionable. For sealed decisions, the
[offline abstention report](../../services/bayn/tools/jev/jev-abstention-report.md) reproduces the proposal, answers
and selection. For a review of the actual v44 score, round `s * 10_000` to integer `k` and retain the signed
integer `k * G - (10_000 - k) * L` together with `10_000 * L`, using original USD micros. Do not derive the sign from
rounded USD columns. Keep all funded proposals, failures, abstentions, unfilled entries and no-batch cycles.

| Arm                       | Selection and clock                                                                                                                                                                                                                                                                                                                                                          | Result available here                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Numeric                   | Exact candidate-minus-SPY return over the same available completed history. For a signed study, use the largest absolute excess across admissible directions: long only if positive, short only if negative and historically short-eligible. Ties by symbol, zero abstains. Route at verified first numeric decision readiness. This is a signed rank, not a SPY short veto. | Existing **long-only fixture** verifies the immediate arm. No matched signed tape/readiness witness.                    |
| Identical delayed numeric | Same numeric direction, symbol and information set; reprice and route at the witnessed complete v44 decision time, with no reranking.                                                                                                                                                                                                                                        | Existing fixture verifies that price and hold clock can differ. No matched signed tape/commit witness.                  |
| Current Jev               | Use the exact complete native v44 ranking, including selected side or abstention, at that same commitment time.                                                                                                                                                                                                                                                              | Realized and static typed summaries above; synthetic matched economics only.                                            |
| Obstruction reference     | Same v44 commitment cut and common entry/exit simulation; apply the rule above without a new model call.                                                                                                                                                                                                                                                                     | Reference tested on synthetic funded proposals only. No matching private receipt and quote tape for an economic result. |

Use one signed lifecycle and risk budget across arms: same eligible universe, regular IEX calendar and cut, fresh
arrival quotes and displayed capacity, entry collars and spread rules, one position, whole shares, same equity/collateral
and risk caps, same fill, partial, stop, max-hold and close rules. For a selection-only comparison use the registered
mechanical exit distances (50 bp price stop, 100 bp modeled net target, 15-minute hold and five-minute close window)
for every arm. This is separate from evaluating the native chart-derived exit policy. Use the same fees, routing and
10 bp-per-filled-leg stress, account for borrow and shared operating costs where witnessed, and charge all paid model
stages to their own arm including misses and abstentions. Do not assign a model bill to the numeric controls.
Compare current/candidate minus delayed to isolate selection, delayed minus immediate for delay, and both model arms
against immediate and cash. Record observations and costs even if no trade results. Only a verified abstention or
unfilled entry has zero trading P&L; unresolved pricing, lifecycle or costs withhold the full comparison. Confirm a
positive paired result on separately evolving one-position portfolios, not by summing overlapping opportunities.

**Evidence deficiency.** The exact private typed opportunity join, original timing/arrival quotes and independent
chart annotations were unavailable. The native
[signal-study adapter](../../services/bayn/src/intraday-replay/signal-study.ts) explicitly rejects a v44 short
selection instead of simulating it as a long. Retrospectively revised IEX bars and completed fills do not supply the
missing timing, quote, counterfactual fill, cost or short lifecycle evidence. The four arms have no matched economic
estimate or calibrated probability on this cohort.

**Next action:** obtain the private, hash-pinned native IEX receipt/arrival pair through the authorized exporter.
Run the obstruction label on every verified funded proposal first. Before any signed comparison, prove the common
replay covers native shorts (sell entry, ask-side cover, collateral, partial cover and time/close exit). Freeze the
same cuts, five-session/20-different-selection screen and base/stress cost test before evaluating later untouched
native IEX sessions. These are falsification minimums, not promotion or capital authority. This study did not open
the sealed holdout, invoke new inference, or repeat the breadth/SPY controls or five-day IEX acquisition.
