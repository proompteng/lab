# Bayn `bayn.jev.protocol.v57` Cutover (PR 1 of 2 — Clean `OBSERVE`)

## Summary

Cuts over the active Bayn strategy contract from `bayn.jev.protocol.v56` to `bayn.jev.protocol.v57`, fixing the live **`-$460.53/day`** IEX 90% displayed bid-depth and 50bp spread starvation defect proven by Wave 6 (`#17500`, `W6-IEX-STARVATION`).

`bayn.jev.protocol.v57` preserves **100%** of `v56` and `bayn.execution-risk-policy.v7` (`V7_2.5X_CAPPED`, Sandbox-only; Live limits untouched) and adds exactly two exact-BigInt fail-closed policies:

1. **`bayn.jev-trade-anchored-entry-policy.v2`** (`services/bayn/src/jev/trade-anchored-entry.ts`):
   - Preserves `v1` and `defaultTradeAnchoredEntryPolicy` byte-for-byte unchanged.
   - Fresh quotes `<= 5bp` with positive displayed size pass natively without requiring a fresh trade print.
   - Allows active-tape wide-IEX spread bypass up to `250bp` **only** for the 16 mega-cap / ETF symbols (`AAPL, AMD, AMZN, AVGO, GOOGL, INTC, IWM, META, MRVL, MSFT, MU, NFLX, NVDA, QQQ, SMH, TSLA`) and **never** for sparse symbols (`COHR, CRDO, LITE, WDC, SNDK`) or non-tier symbols.
   - Enforces `0 <= observedAt - tradeEventAt <= 30_000ms`, `maximumQuoteAgeMs = 10_000ms`, `|freshTrade - completedBarClose| <= 25bp`, `prior1mVolumeShares >= 100` (when supplied), trailing completed 5s trade bucket range `<= 35bp` with `tradeCount >= 1` (when supplied; optional for 1m-only replay), marketable limit anchored to `freshTrade +/- 5bp` (penny-UP LONG / penny-DOWN SHORT), and minimum effective stop distance `15bp`.
2. **`bayn.jev-short-liquidity-gate-policy.v2`** (`services/bayn/src/jev/short-liquidity-gate.ts`):
   - On `v57` SHORT entries for the 16 mega-cap / ETF symbols, removes the single-venue IEX `displayedBidSize >= 0.90 * plannedShares` requirement and `min(target, displayedBidSize_IEX)` truncation.
   - Enforces exact-BigInt trade-tape & volume participation liquidity instead:
     1. `prior1mVolumeShares > 0` and `plannedShares <= 25%` (`2_500bp`) of `prior1mVolumeShares`.
     2. `plannedNotionalMicros <= 5bp` (`0.05%`) of symbol consolidated ADV (`DEFAULT_CONSOLIDATED_ADV_USD_M`).
     3. Fresh trade confirmation (`0 <= observedAt - tradeEventAt <= 30_000ms` and `|freshTrade - completedBarClose| <= 25bp`, with graceful fallback to tight `<= 5bp` fresh two-sided quote when `freshTrade` is absent on 1m-only replay fixtures).
   - Preserves strict legacy `90%` (`9_000bp`) IEX bid-depth enforcement for non-mega-cap and excluded sparse symbols (`COHR, CRDO, LITE, WDC, SNDK`).
   - Records canonical hash-bound `shortLiquidityGateDecisions` on `v57` entry targets.

## Canonical Identities

| Field | Value |
| --- | --- |
| `schemaVersion` | `bayn.jev.protocol.v57` |
| `strategyName` | `jev` |
| `strategyBehaviorHash` | `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67` |
| `strategyParameterHash` | `09269cf5b7db8c590799335d8fb22e982d7762b352054f5c64d62b710bea149b` |
| `strategyProtocolHash` | `d5a887b0423c6bc93a78c9b0bb78d492f1c0a1ba7ffc407667af8aac5793548f` |
| `v57EquityPolicyHash` | `f2428284d746b4f3459a99cbfc079b0ea387bbe44c4e72c8132af20304acfbf2` |
| `tradeAnchoredV2Hash` | `1d079bdddb8bda417b661a4c50c18d4ec3b9d7fa2e794b9b8878798b1ab79a60` |
| `shortLiquidityGateV2Hash` | `61520ea7e62d3291ca8531676bbaebc37f57d26e38c7228d2604efbd8a0d1800` |
| `executionRiskPolicyHash` (v7, reused) | `c073e713f357c757a4cbaf86e85a04d9a3473dabf7cb46b6e1465f41c03d198a` |

Pinned predecessor hashes (`v44..v56`, `bayn.execution-risk-policy.v6/v7`, `bayn.jev-portfolio-risk-policy.v1/v2`) remain unchanged.

## Wave 6 Empirical Verification (`#17500`)

- **23d HFT Pack**: `+$107.97/d` (live `v56` 90% IEX bid gate) -> `+$568.50/d` (`v57`), delta **`+$460.53/d`**, Sharpe **`7.43`**, MaxDD `$1,283.87 -> $466.72`, win rate `60.71%`, LOSO min `$241.00` (min delta `+$266.57/d`).
- **34d OOS**: `+$165.81/d -> +$477.34/d`, delta **`+$311.53/d`**, Sharpe **`7.14`**, MaxDD `$584.25`, win rate `59.09%`.
- **Overfitting & Tail Checks**: Sharpe PBO = `0.0000`, Sortino PBO = `0.0286`, Mean PBO = `0.0857`; `11/11` tail & FINRA gates PASS.
- **Cost Stress (23d)**: `2bp: $568.50/d`, `3bp: $528.38/d`, `5bp: $443.83/d`, `10bp: $269.24/d`.
- **Morning RTH Eligibility (16 mega-caps)**: `64.1% (v47) -> 84.9% (v52) -> 98.5% (v57_IEX)`.

## GitOps Cutover Sequence

- **PR 1 of 2 (this cutover)**:
  - Migration `0258_v57_protocol_cutover` transitions any exact clear `v56` `PAPER` generation to `OBSERVE / ACTIVE / BLOCKED_STRATEGY_PROTOCOL_CUTOVER`, updates the 4 protocol CHECK constraints (including `v57_equity_policy`), and updates the 9 guard functions (intentionally excluding `enforce_jev_replaced_stop()`).
  - `nix/images/bayn.nix` and `argocd/applications/bayn/{deployment,execution-controller,execution-activation}.yaml` bind `v57` parameter/protocol hashes in clean `OBSERVE` mode (`BAYN_BROKER_ACCESS=read-only`, `BAYN_CAPITAL_AUTHORITY=none`), removing `BAYN_CAPITAL_ACTIVATION_REQUEST` and `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE`. `alpaca-sealedsecret.yaml` is left untouched.
- **PR 2 of 2 (separate activation after image promotion & migration readback)**:
  - Author a fresh sealed `PAPER` mandate bound to the promoted `v57` image digest and protocol hash.
