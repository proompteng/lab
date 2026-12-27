# Bayn Jev v46 protocol cutover

`bayn.jev.protocol.v46` retains `bayn.jev.protocol.v44` and `bayn.jev.protocol.v45` immutable for replay, calibration,
and audit while replacing `v45`'s `SHORT modeled_rr >= 1.20` starvation and full-session post-stop lockout with the
10-session (`2026-11-24 – 2026-12-11 EOD`) empirically verified v46 stack:

1. **45-minute holding horizon**: Preserves `horizonMinutes = 45` and `maximumHoldingMinutes = 45` (bounded `<= 60`
   with `lookbackMinutes.equity = 30`).
2. **`IntradayAlphaFilter` (`timedCooldownIntradayAlphaFilterPolicy`)**:
   - Excludes `BASE_BREAKDOWN` (and `ORB30_BREAKDOWN_SHORT`) short setups while keeping `RESISTANCE_REJECTION`,
     `BASE_BREAKOUT`, and `SUPPORT_RECOVERY` active.
   - Enforces the `G1 >= 90%` (`9,000 bps`) short displayed IEX bid-depth coverage gate at short proposal funding and
     execution compilation.
   - Replaces `v45`'s buffer-penalized `SHORT modeled_rr >= 1.20` floor with exact-`BigInt` dead-zone exclusion
     `modeled_rr ∉ [0.25, 0.50)` (`[2,500, 5,000)` bps) across both equity LONG and equity SHORT proposals (crypto
     retains `>= 1.20`).
   - Replaces full-session post-stop lockout with a bounded `15m` (`900,000 ms`) same-symbol same-side post-stop
     cooldown backed by the latest same-session `STOP_LIMIT` fill timestamp (`stoppedAt`), failing closed if a stop
     entry is missing or has an invalid/future timestamp.
3. **Inverse-stop-distance risk-parity sizing (`R = 12 bps`)**: Defaults `v46` equity entries to
   `sizingMode: { mode: 'risk-parity' }` (`w ∈ [0, 0.20]` with exact-`BigInt` `>= 15 bps` post-drift effective stop
   floor), while retaining `'equal-notional'` for `v45` and crypto.
4. **Free-plan IEX trade-anchored entry pricing**: Defaults `v46` equity entries to
   `pricingMode: { mode: 'trade-anchored' }`. Tight quotes within the normal flat IEX spread cap (`<= 5 bps`) pass
   natively without requiring a trade print, while wide IEX spreads (`5–50 bps`) recover cleanly when a fresh executed
   trade (`<= 10s`) sits inside `[bid, ask]` within `10 bps` of the completed 1m bar close and maintains `>= 15 bps`
   effective stop distance.

## Compiled v46 strategy identity

- `schemaVersion`: `bayn.jev.protocol.v46`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `parameterHash`: `541fdfbd605f4c02262c0bab214209d1cd00588d3c2e85d96f19bc502a7fcdcb`
- `protocolHash`: `d066459dba810cb630f2dc5047a2130775a44662a1f8c989ac7edad60a3f6adb`

## Cutover procedure

1. Deliver this PR through normal `main` merge -> CI image build -> Kargo promotion -> Argo CD sync.
   Migration `0241_v46_protocol_cutover` accepts clear `OBSERVE`, cutover-blocked `OBSERVE` left by
   `0240_v45_protocol_cutover` (`effective='OBSERVE', kill_state='ACTIVE', reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER'`),
   or an exact clear `v45 PAPER` generation (settling it to cutover-blocked `OBSERVE`), verifies all fail-closed safety
   guards, and admits `bayn.jev.protocol.v46` across all PostgreSQL authority, request, checkpoint, registration, and
   protection constraints and triggers.
2. Verify clear `OBSERVE` with exact reconciliation and the compiled `bayn.jev.protocol.v46` image digest.
3. Re-seal `argocd/applications/bayn/alpaca-sealedsecret.yaml` and re-mount `BAYN_CAPITAL_ACTIVATION_REQUEST` +
   `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` using the
   [research mandate rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation) with the
   exact `v46` hashes above.
