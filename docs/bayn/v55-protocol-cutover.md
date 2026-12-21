# Bayn Jev Protocol v55 Cutover (Wave 3 — Clean OBSERVE)

`bayn.jev.protocol.v55` activates the verified Wave 2 `S4` intraday equity stack on Paper Account #1 while preserving all retained protocols (`v44`–`v54`) and `loadSharedJevProtocol()` byte-for-byte immutable, zero symbol blacklists (`MU` fully retained across all 17 streaming symbols), and the existing `bayn.execution-risk-policy.v6` envelope (`$180k` gross, `$100k` net, `$117k` single order/symbol, `$5k` daily loss, `$10k` drawdown).

## Wired Wave 1 & Wave 2 production modules

1. **Unchoked 1.5x Session Hold (`#17424`, `dynamic-exit-policy.ts` + `exit-economics.ts`):**
   - Uses `unchokedSessionHoldDynamicExitPolicy` (`maximumHoldingMinutes: 385`, `ratchet: { kind: 'DISABLED' }`, `stall: null`).
   - Guards `position-protection-interpreter.ts` and `observe-composition/be30.ts` with `hasBreakevenRatchetProtocol(protocol)` so BE20/BE30 never triggers on `v55`.
   - `runtime-program.ts` and PostgreSQL `enforce_jev_replaced_stop()` (intentionally excluding `v55` in migration `0256`) fail closed if stop replacement is attempted on `v55`.
   - Preserves `1.5x` resting TP limit extension (`15_000` bps) and `20 bp` protective stop-limit collar.
2. **2-DOF Jev Probability Calibration & Continuous `[0x, 1.5x]` EV Sizing (`#17465`, `probability-calibration.ts`):**
   - Wires `calOnlyV53OosFoldPolicy` (`p_min2` + `log_raw_rr`, `sourceModelHash: 7a81726b0021fc65d5eb850416f8ecbde3af6c15068ffce355f0c1390e3b99dd`, `costRefBps: 4`, `evScaleBps: 30_000`, `maxMultiplierBps: 15_000`) into `v55` entry gating, ranking (`score = mult * base_score`), and risk-budget scaling (`scaleRiskBudgetMicrosByCalibrationMultiplier`, `0bp..150bp` ceiling in `executionRiskParityMode` while Stage-1 proposals keep the `100 bp` base budget).
   - Strictly fail-closed on missing/invalid features, non-positive EV, or zero quantized multiplier.
3. **10m Relative Flow-Exhaustion Gate (`#17436`, `flow-exhaustion-gate.ts`):**
   - Wires `defaultFlowExhaustionGatePolicy` (`lookbackBars: 10`, `maxRelativeExtensionBps: 25`, benchmark `QQQ` / fallback `IWM`, `FAIL_CLOSED`) into `v55` entry gating using completed streaming 1m bars.
4. **Causal Intraday Breadth Regime Gate (`#17428`, `intraday-regime-policy.ts`):**
   - Wires `v52BreadthRegimeUnchokedPolicy` (`minimumAlignedBreadthBps: 3000`, `regimeFlipExitBreadthBps: 2500`, `minimumUniverseSymbols: 10`, `minimumWarmupMinutes: 5`, `exitAdaptation: 'UNCHOKED_ALIGNED'`) into BOTH `v55` entry gating (full-session `09:30 ET` bars while `jevBarSignalFor` slices Stage-1/Stage-2 chart/numericalState to trailing `30m`) AND in-flight protective flip-exit evaluation (`JevExitReason.RegimeFlipExit`, `IntradaySnapshotPurpose.BreadthRegime`, mapped to `'URGENT_CLOSE'`).
   - Entry fails closed on insufficient breadth; in-flight flip exit never forces liquidation when breadth data is unavailable.

## Canonical identities

- `schemaVersion`: `bayn.jev.protocol.v55`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `equityPolicyHash`: `32d0e009037e65a00fb7afd40d75907d97e77555bfeb3c9ff3db7baaae23b711`
- `parameterHash`: `7d403d104f3e1a5b5b4776b6231fe42ad37ac6da636a2798387f133a5d3ae3cb`
- `protocolHash`: `1e10764aa9574a8b6bee8ef89031e0e74c7c80fe2588de0ecdca6f458cd16d21`
- `executionRiskPolicyHash` (`bayn.execution-risk-policy.v6`, unchanged): `177da276d053f1c772977ba2e7dedf583a7f64ec3c28c5b8d4b51cfb1a973bcb`
- Migration: `services/bayn/migrations/0256_v55_protocol_cutover.sql`

## Cutover sequence

1. **PR 1 (this change):** Merge `v55` protocol cutover + migration `0256` with `BAYN_CAPITAL_ACTIVATION_REQUEST` and `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` unmounted so Kargo + Argo CD transition `bayn` cleanly from `v54 PAPER` -> `BLOCKED_STRATEGY_PROTOCOL_CUTOVER` -> `v55 OBSERVE / CLEAR / READY / EXACT`.
2. **PR 2 (follow-up):** Seal the `v55` `bayn.research-execution-mandate.v1` for Paper Account #1 in `argocd/applications/bayn/alpaca-sealedsecret.yaml` and restore `BAYN_CAPITAL_ACTIVATION_REQUEST` + `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE`.
