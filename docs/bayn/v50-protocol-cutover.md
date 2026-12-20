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

[PR #17381](https://github.com/proompteng/lab/pull/17381) separated the experimental strategy from v50.
It uses Jev 1.16.0 under its own v51 identity. The December 14–18 PAPER observations informed the design.
Those five sessions cannot establish whether any of these changes improve future results.

- Require modeled gain of at least 0.50 times planned loss. Multiply composite rank by the gain-to-loss
  ratio capped at 2. Score candidates with a positive gain and loss ahead of those without a usable ratio.
- End new entries 240 minutes before the close. That gives a noon ET cutoff on a regular session and
  no entries in a 210-minute session. Position management continues through the execution window.
- Stress larger sizing in research only. The 36 basis point risk budget and 40% weight exceed the v50
  limits. At equity above $100,000, a 40% weight alone also exceeds $40,000. The experiment grants
  no authority to raise limits or place orders.
- Model a 20 basis point protective limit offset for initial and BE30 replacement stops.
- Exclude MU from entry candidates.

The v50 PAPER protocol retains the 18 basis point risk budget, 20% gross cap, five basis point protective
limit offset, full candidate set, original reward and risk filter, and five-minute entry cutoff. Its
PostgreSQL admission and sealed mandate exclude v51. Evaluate new sessions after fees and stressed costs
before considering any separate authorization. The following hashes identify the research candidate.

- `parameterSchemaVersion`: `bayn.jev.protocol.v51`
- `equityPolicyHash`: `0854d73be74cec8760a0ac721eadab19a3ecaaf1f1d92d38f727c3e16dd0077d`
- `parameterHash`: `a169b39f37e8e67c212f0abb4f12ace8034d690e999bc9a784bb06d5aab5b508`
- `protocolHash`: `94bae5cf3f35d6ae3daa665b5472a864e421818b33a667737e914b206829cae3`
