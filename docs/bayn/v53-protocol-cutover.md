# Bayn Jev v53 PAPER cutover

Jev v53 cuts over Paper Account #1 from `bayn.jev.protocol.v52` to the `W2` 10x intraday configuration built on
[TypeSafe Jev 1.16.0](https://docs.typesafe.ai/models), while preserving historical `v49`, `v50`, `v51`, and `v52`
protocol identities, policies, and receipts byte-for-byte.

## What changes in v53 (`W2` 10x configuration + half-day safe morning cutoff, zero symbol blacklists)

- **`W2` 10x intraday risk-parity and portfolio limits (`maximumPositions: 4`, `180%` gross, `100%` net, `80%` symbol, `75 bps` risk parity, `300 bps` aggregate open risk, `300 bps` hard-halt drawdown, `2` same-direction per cluster):**
  Upgrades from `v52`'s `50%` symbol / `150%` gross / `45 bps` risk budget to the calibrated `W2` 10x configuration
  while remaining strictly inside Paper Account #1's existing `bayn.execution-risk-policy.v6` envelope (`$180,000` gross,
  `$100,000` net, `$117,000` single order/symbol, `$5,000` daily loss, `$10,000` cumulative drawdown).
- **Half-day safe morning entry cutoff (`entryMaxMinutesFromOpen: 150`, `entryCutoffMinutesBeforeClose: 5`, `executionModel: intradayExecutionModel`):**
  Replaces `v52`'s `entryCutoffMinutesBeforeClose = 240` (which produced an invalid `CycleWindow` where `closeAt - 240m < openAt`
  on 210-minute US half-days like Christmas Eve `2026-12-24` and rejected post-noon `JevPurpose.Manage` observations for
  entries opened between `11:30–11:59 ET`). Anchored on `regularEquitySessions` so new entries run `09:30–12:00 ET` on
  both 390-minute regular sessions and 210-minute early-close sessions (leaving 60 minutes before the `13:00 ET` close for
  the 45-minute holding limit), while `JevPurpose.Manage` remains valid through `close - 5m` and zero post-noon Jev entry
  inference calls occur.
- **Zero symbol blacklists (`MU` fully retained across all 17 liquid streaming `torghut-core-equity-v3` candidates):**
  `AAPL, AMD, AMZN, AVGO, COHR, GOOGL, INTC, IWM, META, MRVL, MSFT, MU, NFLX, NVDA, QQQ, SMH, TSLA` with `v52`'s
  generalized structural alpha filter, `1.5x` resting take-profit extension, `BE20(+5 bps)` breakeven ratchet, `20 bps`
  protective stop-limit collar, and trade-anchored Stage-1 recovery intact.
- **Runtime concurrency and ablation hardening:**
  Adds a post-inference same-symbol race guard in `decision-builder.ts` and fixes single-symbol per-cycle slicing in
  `entry-ablation.ts` for multi-position protocols (`v52`/`v53`).

## Release checks

1. Run `bun services/bayn/tools/ci/verify-image-metadata.ts`.
   - `parameterSchemaVersion`: `bayn.jev.protocol.v53`
   - `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
   - `equityPolicyHash`: `4f8dc13a1fa5d0aeaa57d5dcfd4a631c11fc93c955d489a506516aa8724435f6`
   - `parameterHash`: `85b795f8ee857e5177ec03cf40cdbb60774a99b20276dc28a9a41f196385c5cd`
   - `protocolHash`: `c4451738ace3d10ad9b2a0a9def5de5b5672f3f4cf37c81abaf18e9c99c4f3a1`
2. Migration `0254_v53_protocol_cutover` transitions the clear `v52` PAPER generation (`b85d4ed5...` / `e89d7028...`)
   into `OBSERVE / BLOCKED_STRATEGY_PROTOCOL_CUTOVER` and updates PostgreSQL admission constraints and all ten guard
   functions to admit `bayn.jev.protocol.v53` while retaining `v52` and earlier evidence.
3. Verify the promoted immutable PR 1 image and clear `OBSERVE` state, then seal PR 2's same-account
   `bayn.research-execution-mandate.v1` bound to PR 1's exact `sourceRevision`, `imageDigest`, `v53` strategy identity,
   and Paper Account #1's existing `pureEtf=true` sandbox v6 `riskPolicyHash`
   (`c572c9cb5b2614ada49ef1daa2ff81e93b73c6cfa3c72eb8e5cebd7cf9302474`), and restore `BAYN_CAPITAL_ACTIVATION_REQUEST` +
   `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE`.
4. Verify both `/v1/status` pods and PostgreSQL `authority_state` report `READY / EXACT / PAPER / CLEAR` on
   `bayn.jev.protocol.v53`.
