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
as v50. It tests four changes together.

- Require modeled reward of at least 0.50 per unit of planned loss.
- Stop opening positions 45 minutes before the close.
- Model a 20 basis point protective limit offset for initial and replacement stops.
- Exclude MU from entries.

The v50 trading protocol retains the five basis point protective limit offset, full candidate set, original
reward and risk filter, and original entry cutoff. Its PostgreSQL admission and sealed mandate exclude the v51
candidate. The observations that motivated the candidate come from the same five sessions used to design it.
Evaluate each change on new sessions with fees and stressed costs before considering a separate mandate.
