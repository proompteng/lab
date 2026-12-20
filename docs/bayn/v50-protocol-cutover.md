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

The dormant `bayn.jev.protocol.v51` research candidate is kept separate from authorized v50 PAPER execution.
It binds the same TypeSafe Jev 1.16.0 model and retains unchanged v50 risk limits (`18 bps` risk budget,
`20%` gross/symbol weight). Alternative sizing experiments such as `36 bps` / `40%` (which also exceed the
`$40,000` per-order and per-symbol notional cap above `$100,000` equity) are unauthorized research only and
are excluded from executable protocol definitions.

- Require modeled reward of at least `0.05` per unit of planned loss while retaining the `[0.25, 0.50)` dead-zone
  exclusion (`v51TimedCooldownIntradayAlphaFilterPolicy`), evaluated against the `5 bps` reference stop-limit
  decoupled from the `20 bps` broker protective collar. Tradeoff: funding and initial stops remain conservative
  at `20 bps`, but worst-case collar-fill loss can exceed the `5 bps` R:R denominator.
- End new entries `60` minutes before the close (`v51IntradayExecutionModel`,
  `submissionCutoffBeforeCloseMs: 3_600_000`) so `45`-minute holds clear the `15:55 ET` flatten window. On a
  regular session the cutoff is `15:00 ET`; on a `210`-minute early-close session it leaves a valid
  `09:30–12:00 ET` entry window (unlike a `240`-minute cutoff, which skips `210`-minute sessions entirely).
  Position management continues through the execution window.
- Place a `20 bps` protective limit offset on initial and BE30 replacement stops
  (`v51ProtectiveStopLimitSlippageBps = 20`).
- Exclude `MU` from entry candidates.
- The strict-weak-ordering reward-weighted composite ranker helper (`rankCompositeByRewardRisk`) remains
  dormant (default `false`) in `selectJevEntryCandidates` so v51 stays aligned with the paired shadow rules.

The v50 PAPER protocol retains the `18 bps` risk budget, `20%` gross cap, `5 bps` protective limit offset, full
candidate set, original reward and risk filter, and `5`-minute entry cutoff. Its PostgreSQL admission and sealed
mandate exclude v51. Prior retrospective December sessions informed the hypothesis design and do not demonstrate
future or live earnings.

- `parameterSchemaVersion`: `bayn.jev.protocol.v51`
- `equityPolicyHash`: `53c580ba1bd4498a0254ff131940f6410fa39bbdf170901c8894cab7089d1c6d`
- `parameterHash`: `fcffb624369480e4de56ea52016a7722f805641ab1bec1c130da1c9647c31c2a`
- `protocolHash`: `e4fab8ad4eb2409bad9b248c1e45aba822d0c60b37bf4a9cc8d2bdc7cf4c317b`
- Paired shadow diagnostics (`v51Shadow` in `BaynDailySleeves/daily/status` and
  `BaynDailySleeves/daily/v51ShadowResult`) score observed control episodes only
  (`evaluationScope: 'observed-control-episode-filter-only'`, `simulatesReplacementEntries: false`,
  `simulatesStopCollarFills: false`) across joint v51 and isolated single-gate deltas (`RR_EXCLUDED`,
  `PRE_CLOSE_60M_CUTOFF`, `EXCLUDED_SYMBOL`) plus `middayWindow` diagnostics with posted fees and `1bp/side`
  stressed costs over a 20-session rolling track. Incomplete, unpriced, or malformed evidence fails closed
  (`blocked: 'evidence'`) without blocking normal scorecard settlement or submitting orders.
