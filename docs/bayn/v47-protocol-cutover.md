# Bayn Jev v47 protocol cutover

The [v49 paper entry repair](v49-protocol-cutover.md) supersedes this US equity intraday strategy. It trades only the ten configured equity candidates,
never SPY or crypto. Entries stop and forced flattening starts five minutes before the exchange close. The account
must be flat by the close. This cutover ships **without a capital mandate**. It does not authorize PAPER execution.
The [v46](v46-protocol-cutover.md) and earlier contracts remain available for historical replay and audit. The
isolated [`bayn.jev.protocol.v48`](v48-protocol-cutover.md) shadow challenger is registered separately for offline
shadow observation and replay only and does not alter v47 authority, hashes, or cutover behavior.

## Compiled v47 strategy identity

- `schemaVersion`: `bayn.jev.protocol.v47`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `parameterHash`: `d5b2f4be0b8fe985395b3921412d8550fc0ded9f799dae58a58e03909a69ce3c`
- `protocolHash`: `97a75374f8c33e8f88b69c4cec89a3e1d2dbb046d4cb6f653c7b09da66e9a8b6`

From the repository root, `bun services/bayn/tools/ci/verify-image-metadata.ts` recomputes the identity from the
active strategy and checks the image pins. The parameter document binds both the questions and the equity policy.
The image's synthetic `build-contract` risk hash is **not** the account risk hash for activation.

## What changes at entry

[Jev](../../services/bayn/src/jev/composite-questions.ts) (`jev-1.14.0`) still makes both decisions. Stage 1 locates
support, resistance and the base with six presence and box questions. Stage 2 sends **one** parallel request per
symbol with funded proposals. Both use the same PNG as a single `bayn_chart_image_<sha256>` asset reference with
`TypeSafe-Danger-Zone-Images: true`. The model does not receive separate hashes, OHLCV tables or capital arithmetic.
The audit evidence retains the source, image, proposal and request bindings.

The `bayn.jev-proposal-evidence.v3` state provides structure and price guides, side-relative SPY regime, deterministic
obstruction, spread, displayed bid coverage and structure location. Each proposal gets two structural Nouls
(`confirmed` and `stop_invalidates`) and three 0–4 Scores (`setup_cleanliness`, `momentum_conviction` and
`path_clarity`). One shared `intraday_regime` Choice distinguishes trend continuation, breakout, chop and exhaustion
reversal. Three eligible setups give at most 16 Stage 2 questions. Each request must fit 32 questions and 128,000 bytes.

- Both structural answers must be at least 0.70. Bayn [checks obstruction](../../services/bayn/src/jev/target-obstruction.ts)
  from the same completed bars, not a price-interval question. Two strict pivot highs (lows for shorts) at the same
  level strictly between entry limit and target mean `PRESENT`. Only `ABSENT` passes. Incomplete or mismatched
  evidence produces `UNKNOWN`. Before asking Jev, Bayn skips symbols with fewer than five completed minutes or
  any missing minute in the chart window. It records `incomplete-obstruction-window` and checks again at the next cut.
  Other symbols remain eligible. A normal 09:30 Eastern opening permits the first complete window at 09:35.
- Following the [v44 calibration findings](jev-v44-calibration.md), Jev support is not a target-hit probability.
  [Ranking](../../services/bayn/src/jev/composite-scoring.ts) uses the equal-weight mean of the two Nouls, each Score
  divided by four, and one minus the exhaustion probability. Bayn rounds inputs to millionths and compares integer
  numerators over 24,000,000. Ties prefer stronger minimum structural support, then lower modeled loss, symbol and
  proposal ID. Scores and Choice never veto a trade. `jev_batch_results` retains all typed answers and probabilities
  for subsequent calibration. The rank is not a return estimate.

## Funding and protection

- **Risk parity and SPY.** The per-trade inverse-stop risk budget is 18 bps instead of 12 bps. One position,
  at most 20% weight, and the 15 bps effective stop floor still apply. The
  [SPY policy](../../services/bayn/src/jev/cross-asset-alpha-signal.ts) compares the latest completed close to the
  closest close at least five minutes earlier (at most ten minutes earlier if bars are missing).
  An adverse move beyond 5 bps scales quantity down to 0.50× at 15 bps. A tailwind cannot increase it.
  Missing or stale (over 120 seconds) benchmark bars yield `BENCHMARK_UNAVAILABLE` and neutral sizing. The
  multiplier applies once, rounding down to the quantity increment.
- **Retained gates.** Keep v46 trade-anchored IEX pricing, not the entry-limit optimizer. Tight quotes (up to
  5 bps) need no print. For wider quotes up to 50 bps, the print must be inside the spread, no older than 10 seconds
  and within 10 bps of the completed close. Short displayed bid coverage must be at least 90% of funded quantity.
  Both sides exclude modeled reward/risk in `[0.25, 0.50)`. The same-symbol, same-side post-stop cooldown is 15 minutes.
  For short resistance rejections, Bayn checks the deepest support first. If only the reward/risk exclusion fails,
  a nearer support can still qualify. The preflight rounds each cover price up in the same way as proposal funding.
- **BE30.** A fully filled, protected v47 position can tighten its stop once after a 30 bps favorable excursion on
  completed post-fill one-minute bars. The trigger price moves to entry plus a 5 bps buffer in the profitable
  direction, with a 5 bps stop-limit collar. The take-profit leg stays in place. Bayn requires current evidence,
  exact reconciliation and the matching active generation. It reserves the command durably before an atomic
  stop replacement. A reservation or ambiguous response is not proof of a new stop: reconcile the original,
  replacement and sibling before trusting amended terms. Never send a blind retry. The 45-minute maximum hold and
  session flatten still take precedence.

## What the checks establish

The [replay fixtures](../../services/bayn/src/jev/retained-v40-v47-invariance.test.ts) compare each retained
parameter and protocol hash and complete entry targets with pre-cutover digests. The v47 checks use fixture
responses, local PostgreSQL and a simulated broker. They cover the full request and funding path, recorded raw
answers, and a checkpoint restart between stop replacement and execution. They make no paid Jev calls.
The [v44 AutoResearch comparison](jev-autoresearch-hypertuning.md) measures proposal eligibility, not returns
on the newly eligible trades. These checks do not establish v47 profitability or authorize capital.

## Cutover and mandate rotation

1. Merge through reviewed `main` → CI image build → Kargo `kargo/bayn` → Argo CD. The encrypted v46 request stays
   untouched and its two environment bindings are removed from the status deployment, controller and activation Job.
   Confirm the promoted source and immutable image digest against the identity above. Do not edit the generated branch.
2. The migrator runs [0245_v47_protocol_cutover.sql](../../services/bayn/migrations/0245_v47_protocol_cutover.sql)
   at **loader ID 245** after the v46 fee settlement guard (244). It accepts clear OBSERVE, cutover-blocked
   OBSERVE, or the exact clear v46 PAPER generation. It settles the last to `effective=OBSERVE`, `kill_state=ACTIVE`,
   `reason=BLOCKED_STRATEGY_PROTOCOL_CUTOVER`. Require terminal cycles and intents, flat inventory, settled orders,
   complete accounting, resolved or expired inference and exact reconciliation no older than 60 seconds. New requests
   and dispatches must match v47. Historical receipts and cost evidence stay readable. Migration 246 records BE30
   reservations and guards superseded stops.
3. **Stop until clear OBSERVE**: verify the controller and status service agree on the promoted build and authority,
   reconciliation is fresh and exact, and there are zero unresolved mutations. A blocked or rejected mandate is not
   clearance. Do not edit the database, force the hook or reuse the old generation.
4. In a **separate, operator-reviewed GitOps change**, follow the
   [research mandate rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation).
   Bind the exact hashes above, approved sandbox account and reviewed build. Derive `riskPolicyHash` from the approved
   account policy and v47 universe. Preserve all restrictions and require strict validation of the complete request.
   Re-seal `capital-activation-request` in `argocd/applications/bayn/alpaca-sealedsecret.yaml` and regenerate
   `proompteng.ai/bayn.mandate-identity` together (request hash, strategy, authored build and ciphertext hash).
5. In that same change restore `BAYN_CAPITAL_ACTIVATION_REQUEST` from `secretKeyRef`
   (`name: bayn-alpaca-auth`, `key: capital-activation-request`, `optional: true`) and
   `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` with value `"{}"` in `deployment.yaml`, `execution-controller.yaml` and
   `execution-activation.yaml`. Let Kargo derive lineage and generation. Verify Argo's Secret (wave −2), controller
   (−1), activation hook and connected broker feed (0), then status service (+1).
6. Verify a successful hook for that generation, matching feed heartbeat, natural controller progress, `/readyz`
   and `/v1/status` showing the intended authority, continued exact reconciliation and no unresolved mutations.
   Equity orders and fills must not advance while closed. If validation fails before activation, revert the complete
   rotation through review. After activation, deactivate through reviewed GitOps and prove OBSERVE, exact reconciliation
   and no broker-ledger advance before replacement. Never roll back only the Secret.
