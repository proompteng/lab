# Bayn Jev Protocol v54 Cutover

`bayn.jev.protocol.v54` upgrades live intraday equity trading on Paper Account #1 from `bayn.jev.protocol.v53` (`W2`) while preserving all retained protocols (`v49`–`v53`) immutable, zero symbol blacklists (`MU` fully retained across all 17 streaming symbols), zero macro changes, and the existing `bayn.execution-risk-policy.v6` envelope (`$180k` gross, `$100k` net, `$117k` single order/symbol, `$5k` daily loss, `$10k` drawdown).

## What changed vs v53

1. **W4 intraday sizing (strictly inside Paper Account #1 envelope):**
   - `maximumSymbolWeight`: `0.80` -> `1.00`
   - `riskBudgetBps`: `75` -> `100`
   - `maxAggregateOpenRiskBps`: `300` -> `400`
   - `hardHaltDrawdownBps`: `300` -> `400`
   - Unchanged: `4` concurrent disjoint slots, `180%` gross, `100%` net, `2` same-direction/cluster, `BE20(+5bp)`, `1.5x` TP, `45m` hold, half-day-safe `09:30–12:00 ET` morning cutoff (`entryMaxMinutesFromOpen: 150`, `entryCutoffMinutesBeforeClose: 5`).
2. **Generalized structural alpha filter (`v54TimedCooldownIntradayAlphaFilterPolicy`):**
   - `wideStopMinimumRewardRiskGate.stopDistanceAtLeastBps`: `75` -> `90` (still requires `RR >= 0.50` above `90 bps`).
   - `excludedModeledRewardRiskMinInclusiveBps`: `2_500` -> `2_000` (excludes `[0.20, 0.50)` dead-zone).
3. **Pre-Stage-2 DOA proposal pruning (`entry-inference.ts` + `composite-questions.ts`):**
   - Evaluates `stopBeyondStructure`, `stopTouchedSinceStructure`, and `deterministicTargetObstruction === 'ABSENT'` before Stage-2 Jev dispatch for `v54+`.
   - Eliminates deterministically dead proposals (~18.3% of proposals / ~10.9% of full Stage-2 HTTP calls) without altering valid setups or shifting Jev's probability scale.

## Canonical identities

- `schemaVersion`: `bayn.jev.protocol.v54`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `equityPolicyHash`: `02ec5af8042ffa54fa1548d6f9f54e5ef1a5d987903fbb22e8c82cca49d5160d`
- `parameterHash`: `7fa032a0658688842b6784cb7630353ed252ae7a793296cee9f0e357be054e29`
- `protocolHash`: `c26a9e552267c4461ba84dbe2f6839d4b808ee271b39f20b5b1ca93adc06f6dd`
- Migration: `services/bayn/migrations/0255_v54_protocol_cutover.sql`

## Cutover sequence

1. Merge PR 1 (`v54` protocol cutover + migration `0255`), let Kargo + Argo CD roll `bayn` cleanly to `OBSERVE / CLEAR / READY / EXACT` on `bayn.jev.protocol.v54`.
2. Seal the `v54` `bayn.research-execution-mandate.v1` for Paper Account #1 in `argocd/applications/bayn/alpaca-sealedsecret.yaml` and restore `BAYN_CAPITAL_ACTIVATION_REQUEST` + `BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE` in a follow-up PR.
