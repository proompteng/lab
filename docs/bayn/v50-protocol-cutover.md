# Bayn Jev v50 PAPER cutover

Jev v50 selects [TypeSafe Jev 1.16.0](https://docs.typesafe.ai/models) explicitly. Both the chart and entry
requests bind this model. Historical [v49 decisions](v49-protocol-cutover.md) retain their 1.14.0 policy and
receipts. Replay and reporting check each protocol independently.

The chart still uses three presence questions and three Boxes on the same candlestick image. The second
request judges only funded proposals. Bayn hashes canonical JSON before compression, checks the returned
model and validates each answer. Entry thresholds, funding limits, stop rules, position count and the
45-minute exit deadline stay fixed. Execution reserves the final 30 seconds for closing.

## Release checks

1. Run `bun services/bayn/tools/ci/verify-image-metadata.ts`. The v50 parameter hash is
   `7006b277beb1dca2375ca148f63a7b146e6eb26e8591567a19952603e4d7baaa`. The protocol hash is
   `3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a`.
2. Verify flat inventory, terminal orders, exact reconciliation and complete ledger receipts. Migration 250
   restricts the exact predecessor for the strategy change. Other restrictions require investigation.
3. Verify the promoted immutable image and clear OBSERVE state. Follow the
   [same-account rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation)
   for the approved PAPER account, keeping the account binding and limits fixed. Use the reviewed GitOps
   release path for both changes.
4. Check the hook and broker feed, both status replicas and controller progress. Verify the first eligible
   session separately for measured inference, partial entry protection, exit deadlines and settled fees.

A successful API call establishes transport and schema compatibility. Threshold calibration and economic
performance require new forward observations. The LIVE qualification gate stays closed.

## Separate v51 research candidate

[PR #17381](https://github.com/proompteng/lab/pull/17381) staged a second strategy using the v50 name before
either change had execution authority. The candidate now uses its own v51 identity and the same Jev 1.16.0 model
as v50. It compounds six intraday profitability and execution improvements:

- Require modeled reward of at least 0.50 per unit of planned loss (`floor50TimedCooldownIntradayAlphaFilterPolicy`).
- Restrict new entries to the `09:30–12:00 ET` morning institutional liquidity drive (`entryCutoffMinutesBeforeClose: 240`, bound to `v51IntradayExecutionModel` `submissionCutoffBeforeCloseMs: 14_400_000`), cutting both the `12:00–15:15 ET` midday chop bleed and `15:15–16:00 ET` closing giveback while keeping position management active through `16:00 ET`.
- Double cash-equity sizing on qualifying setups (`v51RiskParityPolicy` `riskBudgetBps: 36`, `maximumWeightBps: 4_000`, `maximumGrossWeight: 0.40`, `maximumSymbolWeight: 0.40`) within the existing `$40,000` order/symbol risk-policy cap with zero margin debt.
- Rank qualifying candidates by reward-weighted composite conviction (`compositeRank * min(modeledGain, 2 * modeledLoss) / modeledLoss`) so asymmetric `1.5R+` setups outrank marginal `0.51R` targets.
- Model a 20 basis point protective limit offset for initial and BE30 replacement stops.
- Exclude MU from entries.

The v50 trading protocol retains the five basis point protective limit offset, full candidate set, original
reward and risk filter, 20% gross cap, and original entry cutoff. Its PostgreSQL admission and sealed mandate exclude the v51
candidate. Evaluate on new sessions with fees and stressed costs before rotating a separate mandate:

- `parameterSchemaVersion`: `bayn.jev.protocol.v51`
- `equityPolicyHash`: `0854d73be74cec8760a0ac721eadab19a3ecaaf1f1d92d38f727c3e16dd0077d`
- `parameterHash`: `a169b39f37e8e67c212f0abb4f12ace8034d690e999bc9a784bb06d5aab5b508`
- `protocolHash`: `94bae5cf3f35d6ae3daa665b5472a864e421818b33a667737e914b206829cae3`
