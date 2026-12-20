# Bayn Jev v52 PAPER cutover

Jev v52 cuts over Paper Account #1 from `bayn.jev.protocol.v50` to the generalized 10x intraday protocol built on
[TypeSafe Jev 1.16.0](https://docs.typesafe.ai/models). Historical [v49](v49-protocol-cutover.md) and
[v50](v50-protocol-cutover.md) decisions retain their original identities, policies, and receipts byte-for-byte.

## What changes in v52 (`W2` Paper Account #1 configuration, zero symbol blacklists)

- **4 concurrent disjoint cycles (`maximumPositions: 4`, `180%` gross, `100%` net, `80%` symbol, `75 bps` risk parity, `300 bps` aggregate open risk, `300 bps` hard-halt drawdown, `2` same-direction per cluster):**
  Strictly inside Paper Account #1's existing `bayn.execution-risk-policy.v6` envelope (`$180,000` gross, `$100,000` net,
  `$117,000` single order/symbol, `$5,000` daily loss, `$10,000` cumulative drawdown) while preserving single-symbol
  cycle ownership (`BE20`, `jev-exit-target.v5`, and residual stop recovery) per autonomous cycle.
- **Zero symbol blacklists (`MU` fully retained across all 17 liquid streaming `torghut-core-equity-v3` symbols):**
  `AAPL, AMD, AMZN, AVGO, COHR, GOOGL, INTC, IWM, META, MRVL, MSFT, MU, NFLX, NVDA, QQQ, SMH, TSLA` across all three
  diversification clusters (`MEGACAP_TECH`, `SEMICONDUCTORS`, `BROAD_INDEX`).
- **Generalized structural alpha filter (`v52TimedCooldownIntradayAlphaFilterPolicy`):**
  Friction-aware `minimumTargetDistanceBps: 10`, cross-symbol `wideStopMinimumRewardRiskGate` (`stop >= 75 bps` requires
  `R:R >= 0.50`), `[0.25, 0.50)` dead-zone exclusion, `90%` short bid-depth coverage, and `15m` post-stop cooldown.
- **`1.5x` resting take-profit extension + `BE20(+5 bps)` breakeven ratchet + `20 bps` protective stop-limit collar:**
  Original chart levels remain authoritative for Jev Stage-2 `targetGuide`, `labelTargetObstruction`, and alpha-filter
  admission; the resting bracket take-profit limit extends `1.5x` (`v52TargetExtensionMultiplierBps: 15_000`) while
  `BE20` arms at `+20 bps` MFE (`+5 bps` lock buffer) with causal non-contiguous 1m post-fill bar excursion checks.
- **Morning prime-drive entry cutoff (`entryMaxMinutesFromOpen: 150` / `09:30–12:00 ET` regular session, `entryCutoffMinutesBeforeClose: 5`):**
  Anchored on `regularEquitySessions` so new entries run `09:30–12:00 ET` on both `390`-minute regular sessions and
  `210`-minute early-close sessions (such as Christmas Eve `13:00 ET` close, leaving `60` minutes for the `45`-minute
  holding limit), while `JevPurpose.Manage` remains active through `close - 5m` and zero post-noon entry inference
  calls occur.
- **Stage-1 chart anchoring & execution friction hardening:**
  Trade-anchored Stage-1 `bidGuide`/candidate reference, wick-in-box anchor matching, highest-high resistance selection,
  `bars.at(-1)` clipping, `25 bps` trade-to-bar-close drift cap (`<= 250 bps` IEX spread recovery), and elimination of
  the double-5bp entry limit offset leak in `decision-builder.ts` when `tradeAnchoredDecisions[symbol]` is active.

## Release checks

1. Run `bun services/bayn/tools/ci/verify-image-metadata.ts`.
   - `parameterSchemaVersion`: `bayn.jev.protocol.v52`
   - `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
   - `equityPolicyHash`: `4f8dc13a1fa5d0aeaa57d5dcfd4a631c11fc93c955d489a506516aa8724435f6`
   - `parameterHash`: `8ca73fd098a5361b9eb431cdd8b9edf4746b14cbb1867052d523306f2f07ecf6`
   - `protocolHash`: `93ff54981cae286613bf5e235b0e7e18da2036bfcdfdd32a8fb9620b4b2ef8f2`
2. Verify flat inventory, terminal orders, exact reconciliation, and complete ledger receipts. Migration `0253`
   restricts the exact clear `v50` PAPER generation (`7006b277...` / `3d74ade2...`) into `OBSERVE /
   BLOCKED_STRATEGY_PROTOCOL_CUTOVER` and updates PostgreSQL admission constraints and all ten guard functions to admit
   new `v52` requests while retaining historical `v50` evidence.
3. Verify the promoted immutable PR 1 image and clear `OBSERVE` state. Follow the
   [same-account rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation)
   to seal the `bayn.research-execution-mandate.v1` for Paper Account #1 bound to PR 1's exact `sourceRevision`,
   `imageDigest`, `v52` strategy identity, and existing `pureEtf=true` sandbox v6 `riskPolicyHash`
   (`c572c9cb5b2614ada49ef1daa2ff81e93b73c6cfa3c72eb8e5cebd7cf9302474`), and restore
   `BAYN_CAPITAL_ACTIVATION_REQUEST` + `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` in PR 2.
4. Check the activation hook, broker feed, both `/v1/status` replicas, and PostgreSQL `authority_state` for
   `READY / EXACT / PAPER / CLEAR` on `bayn.jev.protocol.v52`. The LIVE qualification gate remains closed.
