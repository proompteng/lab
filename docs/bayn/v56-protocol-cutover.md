# Bayn `bayn.jev.protocol.v56` Protocol Cutover (PR 1 of 2)

This document records the Wave 5 production protocol cutover from `bayn.jev.protocol.v55` (`bayn.execution-risk-policy.v6`) to `bayn.jev.protocol.v56` and certified `bayn.execution-risk-policy.v7` (`V7_2.5X_CAPPED`, Sandbox only).

## Protocol & Risk Identities

| Field | Value |
| --- | --- |
| Strategy Name | `jev` |
| Strategy Behavior Hash | `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67` |
| Predecessor Schema | `bayn.jev.protocol.v55` (`1e10764aa9574a8b6bee8ef89031e0e74c7c80fe2588de0ecdca6f458cd16d21`, pinned unchanged) |
| Predecessor Parameter Hash | `7d403d104f3e1a5b5b4776b6231fe42ad37ac6da636a2798387f133a5d3ae3cb` |
| Predecessor Equity Policy Hash | `32d0e009037e65a00fb7afd40d75907d97e77555bfeb3c9ff3db7baaae23b711` |
| Successor Schema | `bayn.jev.protocol.v56` |
| Successor Parameter Hash | `51e253c666b26eecde0b00a22cead3005d7e71a8cfc5a8b323078173c9bfb424` |
| Successor Equity Policy Hash | `5f9c50e8cb9eb4b57808c6e80d0bc98e5e6795af6e040db4afd2c5c2099aff49` |
| Successor Protocol Hash | `4673cc8a352140e11a0ddc38494accb6ba1caafe9458d56c9741b43356c6a116` |
| Build-Contract Risk Policy | `bayn.execution-risk-policy.v7` (`c073e713f357c757a4cbaf86e85a04d9a3473dabf7cb46b6e1465f41c03d198a`) |
| Retained `v6` Build-Contract Hash | `177da276d053f1c772977ba2e7dedf583a7f64ec3c28c5b8d4b51cfb1a973bcb` (unchanged) |

## Wired Components

1. **`v55` Foundation (preserved intact):** unchoked session hold (`385m`, `ratchet.kind = 'DISABLED'`), 2-DOF probability calibration & `[0x, 1.5x]` EV sizing (`calOnlyV53OosFoldPolicy`) with SPY macro headwind preservation, 10m relative flow-exhaustion gate, causal intraday breadth regime entry + flip-exit gate, and `#17470` guarded forced closes.
2. **Live Streaming 5s CKS OFI Gate (`#17488` + `#17492`):** `constructStreamingSnapshot` stores strictly completed 5s quote/trade ring-buffer buckets in a private `WeakMap` (preserving unchanged snapshot manifests and hashes). `makeOwnedJevObservation` attaches filtered sorted `hftOfiBuckets` strictly on `v56+` observations with full causality verification (`bucketStartAt + 5s <= observedAt`). `evaluateV55EntryGates` evaluates `neutralFallbackHftOfiGatePolicy`: unanimous-adverse 10s flow vetoes (`HFT_OFI_VETO`), while missing/stale buckets (pod restart warmup or 1m-only replay) fail-open neutral (`admitted: true, neutralPassthrough: true`). All evaluated gate decisions are recorded canonically in `hftOfiGateDecisions` on `JevEntryTarget`.
3. **Certified `V7_2.5X_CAPPED` Risk Envelope (`#17494`, Sandbox only):**
   - `bayn.jev-portfolio-risk-policy.v2`: `4` slots, `25000bp` gross (`2.50x`), `16670bp` net (`1.667x`), `15000bp` per-symbol (`1.50x`), `2` per cluster/direction, `167bp` risk budget, `375bp` aggregate open-risk cap, `400bp` hard halt drawdown.
   - `bayn.jev-risk-parity-sizing-policy.v2`: `167bp` base / `251bp` execution headroom, `15000bp` max weight.
   - `bayn.execution-risk-policy.v7` (strictly `BrokerEnvironment.Sandbox`; Live rejects `v7`): `$232,264` gross, `$154,873` net, `$139,358` per-symbol/order, `$4,000` daily loss, `$10,000` drawdown, uncapped turnover (`null`), `25bp` adverse slippage collar.
   - Short 150% Reg-T collateral uses `buyingPowerMicros` (4x DTBP) during `v56` sizing, `compileJevEntry`, and `shadow-decision-contract` replay.
4. **Adaptive Stop-Limit Collar (`#17470`):** `v56` derives `stopLimitPriceMicros` via `deriveAdaptiveStopLimitCollar` (`defaultAdaptiveStopCollarPolicy`) while keeping `stopPriceMicros` strictly invariant and recomputing fee-inclusive stop PnL/net.
5. **Latency (`decisionDelaySeconds: 1`):** `#17493` measured Alpaca IEX 1m bar arrival at `162ms` mean (`177ms` max) + `60ms` Kafka/snapshot (`237ms` total), giving a `4.2x` safety margin under `1,000ms` while cutting `1,000ms` of entry lag vs `v55`.

## Migration `0257_v56_protocol_cutover`

- Transitions an exact clear `v55` `PAPER` generation to `OBSERVE / ACTIVE / BLOCKED_STRATEGY_PROTOCOL_CUTOVER` after terminal-cycle, flat-inventory, settled-order, fresh-reconciliation, complete-accounting, and resolved-inference checks.
- Updates the 4 protocol constraints and 9 guard functions — intentionally excluding `enforce_jev_replaced_stop()` so PostgreSQL rejects any BE20/BE30 stop replacement on `v56`.
- Updates `admit_system_qualification_registration()` to admit `bayn.execution-risk-policy.v7` within its exact ceilings while leaving `v4`/`v5`/`v6` ceilings unchanged.

## Two-PR GitOps Rollout

- **PR 1 of 2 (this change):** deploys `v56` + `v7` build-contract metadata cleanly in `OBSERVE` (`BAYN_BROKER_ACCESS=read-only`, `BAYN_CAPITAL_AUTHORITY=none`, `BAYN_CAPITAL_ACTIVATION_REQUEST` and `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` removed from `deployment.yaml`, `execution-controller.yaml`, and `execution-activation.yaml`; `alpaca-sealedsecret.yaml` untouched).
- **PR 2 of 2 (post-merge/Kargo promotion):** seals the account-bound `v56` / `v7` Paper activation request and arms `PAPER / CLEAR` once the new image digest is reconciled.
