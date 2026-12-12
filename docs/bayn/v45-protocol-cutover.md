# Bayn Jev v45 protocol cutover

`bayn.jev.protocol.v45` retains `bayn.jev.protocol.v44` intact for replay and audit while introducing four
fail-closed admission and holding improvements proven across the Nov 24–Dec 10, 2026 GPU study and live
Dec 11 out-of-sample forensics:

1. **45-minute holding horizon**: `maximumHoldingMinutes` and `horizonMinutes` increase from `15` to `45`
   (bounded by `<= 60` while preserving `lookbackMinutes.equity = 30`).
2. **Equity short reward-to-risk floor (`>= 1.20`)**: Exact `BigInt` cross-multiplication
   (`modeledGainMicros * 5n >= modeledLossMicros * 6n`) is enforced on equity shorts (alongside crypto),
   while equity longs preserve `v44`'s positive net target admission.
3. **Disable `BASE_BREAKDOWN` short setup**: `ShortEntrySetup.BaseBreakdown` is skipped during both source
   feasibility preflight and short proposal construction; `RESISTANCE_REJECTION` remains active.
4. **Short displayed IEX bid-depth gate (`>= 90%`)**: Reuses `evaluateShortDisplayedBidDepthGate` at both
   short proposal funding (`jevShortEntryEconomics`) and execution quote compilation (`compileJevEntry` /
   `maximumFundedSellQuantities`), failing closed rather than trading thin-bid truncated shorts.
5. **Same-symbol same-side post-stop session cap**: Protective `STOP_LIMIT` fills from earlier in the current
   Eastern Time session (`deriveSessionStoppedSides`) block re-entry on that `(symbol, side)` for the
   remainder of the session (`post-stop-cooldown` / `POST_STOP_SESSION_COOLDOWN`) while leaving the opposite
   direction and winning/time-stop exits unaffected.

## Compiled v45 strategy identity

- `schemaVersion`: `bayn.jev.protocol.v45`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `parameterHash`: `1356e848c46946a3899aaa304fa9db7fdbf9fc22e012bf73d00649e36ef36423`
- `protocolHash`: `462f3486a769f1cc5bfe17f8bde9f81c61213aee24ff4bf0230c56160ccf6dde`

## Cutover procedure

1. Deliver this PR through normal `main` merge -> CI image build -> Kargo promotion -> Argo CD sync.
   Migration `0240_v45_protocol_cutover` settles an active clear `v44 PAPER` generation to `OBSERVE`
   (failing closed if any cycle, intent, order, or position is unsettled) and admits `bayn.jev.protocol.v45`.
   The prior mandate is unmounted from `deployment.yaml`, `execution-controller.yaml`, and
   `execution-activation.yaml` so the cluster boots cleanly into explicit `OBSERVE`.
2. Verify clear `OBSERVE` with exact reconciliation and the compiled `bayn.jev.protocol.v45` image digest.
3. Re-seal `argocd/applications/bayn/alpaca-sealedsecret.yaml` and re-mount `BAYN_CAPITAL_ACTIVATION_REQUEST`
   + `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` using the
   [research mandate rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation)
   with the exact `v45` hashes above.
