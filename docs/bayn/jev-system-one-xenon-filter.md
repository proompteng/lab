# Bayn Wave 3 — Xenon -> Jev System One (`jev-1.16.0`) Final Filter Specification

- **Protocol Target:** `bayn.jev.protocol.v59` (base: `bayn.jev.protocol.v58`)
- **Pinned Decision Model:** `jev-1.16.0` (TypeSafe System One Decision Model — NOT an LLM)
- **Execution Bundle:** `BUNDLE_L1_L2T10_L3_G2` (`evaluateShortLiquidityGateV2` + `TradeAnchoredEntryPolicyV2` 10bp + 2m grace continuation + `readXenonWindow` `interval '30 minutes'` fix)
- **Cutover Gate Status:** **`SHADOW_VALIDATION_REQUIRED`** (do NOT bypass Jev; do NOT activate PAPER capital on legacy proxy receipts)
- **Research Module:** [`services/bayn/research/src/bayn_research/jev/xenon_jev_filter_study.py`](../../services/bayn/research/src/bayn_research/jev/xenon_jev_filter_study.py)
- **Synthetic Tests:** [`services/bayn/research/tests/test_xenon_jev_filter_study.py`](../../services/bayn/research/tests/test_xenon_jev_filter_study.py)

---

## 1. Architecture & System One Mandate

Xenon produces only **features and candidates**; Jev (`jev-1.16.0`) is the mandatory final System One filter for candidate selection.

- Jev reads **one** structured `state` (4-bit indexed candlestick PNG + clean named categorical buckets), answers every question **independently and in parallel** in one request (~98ms p50), and returns calibrated probabilities (`noul`, `choice`, `score`). It does not reason in steps or generate prose.
- Deterministic code (Xenon + execution layer) owns **all** arithmetic, ranking, dates, durations, spreads, ATR/dollar-volume ratios, policy truth table, sizing, and basket-hedge constraints.
- API failures, schema mismatches, unit-mass deviations, Choice argmax mismatches, and Score expected-value mismatches **always fail closed** — never admit or bypass.

---

## 2. Input Vault References & Empirical Audit Methodology

The offline study module verifies two immutable NVMe input vaults before reading data:

| Input Vault | `MANIFEST.json` SHA-256 |
| --- | --- |
| `jev-compound-v1` | `e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17` |
| `jev-hft-pack-v1` | `28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee` |

Audit design (implemented in `xenon_jev_filter_study.py`, run output written strictly outside the checkout):

1. **Receipt Inventory Audit (`audit_raw_receipts_tsv`):** Counts `live-pg/jev_completed_receipts.tsv.gz` rows by `jev_model`, `disposition_status`, `jev_status`, asset class, and opening-minute completion timestamps (`m=0..5`) to verify whether real `jev-1.16.0` receipts exist and whether `m=1` candidates have causal prior coverage.
2. **Causal Cross-Join:** Matches each Xenon v2d `ENTER` candidate (`m=1`, `m=29`, `m=180`) strictly to completed prior receipts (`jev_completed_at <= decision_bar_close`) across exact-1m, `<=5m` same-direction (primary), `<=5m` any-direction, `<=15m`, `<=30m`, and same-day sensitivity windows, under both `THEORETICAL_V2D` and `BUNDLE_L1_L2T10_L3_G2` execution (settling `F3_W1B_DROP` exits at `m=29` close and removing dropped positions before `m=29` headroom checks).
3. **Discrimination Evaluation:** Measures win rate, mean bps, net daily USD, Sharpe, and MaxDD (3bp/side + effective-dated SEC/CAT/TAF fees) across `v53_pass`, `setup_confirmed >= 0.70`, `stop_invalidates >= 0.70`, `p_min2 >= 0.70`, expanding-window `cal_only` EV logit, `target_obstructed <= 0.30`, and `intraday_regime`.
4. **Admission vs. Execution Basket-Hedge Accounting (`_evaluate_basket_policy_panel`):** Reports **both** admission-level unhedged/orphan metrics (what the Jev basket policy emitted) and execution-level filled unhedged/orphan metrics (after real `bundle_filled` execution failures) so execution drop-offs can never masquerade as hedged positions.
5. **Why `SHADOW_VALIDATION_REQUIRED`:** Legacy vault exports contain pre-`jev-1.16.0` Box-based structural-recovery prompts with minimal causal overlap at Xenon decision minutes (especially `m=1`). Paper capital activation requires a live `OBSERVE_SHADOW` cohort collecting real `jev-1.16.0` single-stage Xenon receipts.

---

## 3. `bayn.jev.protocol.v59` System One Specification

### 3.1 Pure Categorical `XenonJevCandidateState` (Zero Raw Numbers / Hashes / Macro Noise)

Numeric Xenon features are bucketed into named categorical words in code before constructing the Jev request (`stateSchemaVersion: bayn.xenon-jev-single-stage-state.v1`):

| State Field | Source Xenon Feature | Named Categorical Values |
| --- | --- | --- |
| `symbol` | `order.symbol` | Ticker symbol (`AAPL`, `NVDA`, ...) |
| `chart` | Rendered 4-bit PNG | `"chart_xenon_candidate"` |
| `legend` | Fixed palette legend | 6 color/shape semantic strings |
| `candidate.direction` | `order.side` | `"LONG" \| "SHORT"` |
| `candidate.sectorCluster` | `portfolioRiskClusterForSymbol` | `"SEMICONDUCTORS" \| "MEGACAP_TECH" \| "BROAD_INDEX"` |
| `candidate.sleeveFamily` | `order.tag` | `"OPENING_TREND_BASKET" \| "OPENING_MEAN_REVERSION_PAIR" \| "MORNING_EFFICIENCY_OVERLAY" \| "MIDDAY_CONTINUATION_BASKET"` |
| `candidate.basketRole` | `order.tag` | `"DIRECTIONAL_CORE" \| "INDEX_ANCHOR" \| "COUNTER_HEDGE" \| "NEUTRAL_PAIR_LEG"` |
| `candidate.sessionWindow` | `order.tag` | `"MARKET_OPEN" \| "MORNING_SETTLE" \| "MIDDAY_SESSION"` |
| `candidate.signalStrengthBucket` | `mac` / `bar0_sc` / `mkt_er` / `rq_bps` | `"MODEST" \| "MODERATE" \| "STRONG" \| "EXTREME"` |
| `candidate.volatilityRegime` | `atr10_bps`, `vol_scale` | `"CALM" \| "NORMAL" \| "ELEVATED" \| "STRETCHED"` |
| `candidate.liquidityTier` | `symbol`, `dvol10_usd`, `tob_usd` | `"DEEP_MEGA_CAP" \| "STANDARD_LIQUID" \| "THIN_SPARSE"` |
| `candidate.spreadCondition` | `spread_bps`, `wide_recovered` | `"TIGHT" \| "NORMAL" \| "WIDE_RECOVERED"` |
| `candidate.stopWidthBucket` | `stop_bps` | `"MODERATE" \| "WIDE"` |

Forbidden state keys (rejected by `lint_v59_xenon_jev_request` in parity with `single-stage-kernel.ts` `SINGLE_STAGE_FORBIDDEN_STATE_KEYS`): `instructions`, `macroLeadLagRegime`, `macro`, `spy_5m`, `smh_nvda_gap`, `tlt_qqq_gap`, `duration_growth_gap`, `breadth`, `fomc`, `fred`, `bls`.

### 3.2 Annotated 4-bit PNG Chart Overlay (`XENON_CANDIDATE` Mode)

Extend `services/bayn/src/jev/annotated-chart-renderer.ts` (keeping the existing 640x384 4-bit indexed 16-color palette):

- `blue_dashed_line`: proposed entry reference price (`order.refPrice`).
- `amber_solid_line`: causal session VWAP curve (`computeCausalSessionVwapFromHistory`).
- `crimson_dashed_line`: exact protective stop invalidation level (`bracketMicros.stopPriceMicros`).
- `emerald_dashed_line`: **bounded favorable excursion reference** (e.g., `1.0 * stopBps`, not the wide safety TP ceiling, so candlesticks remain visually readable).
- `blue_shaded_band`: causal signal lookback candle span.
- `directional_arrow`: right-margin LONG (up emerald) / SHORT (down crimson) arrow.

### 3.3 Exact 12-Question Single-Stage Bank (`7 noul`, `2 choice`, `3 score`, `0 box`)

Every question is programmatically checked against [`services/bayn/research/src/bayn_research/jev/jaggedness.json`](../../services/bayn/research/src/bayn_research/jev/jaggedness.json) and `lintV55JevRequest` parity rules across all 8 Xenon order tags and both directions (`LONG`/`SHORT`) with **0 violations**:

| # | Question Name | Type | Companion / Role |
| ---: | --- | --- | --- |
| 1 | `xenon_chart_structure_identifiable` | `noul` | Companion presence Noul for `xenon_tape_regime` |
| 2 | `xenon_tape_regime` | `choice` | `orderly_directional`, `tight_compression`, `erratic_whipsaw`, `climactic_exhaustion` |
| 3 | `xenon_vwap_context_identifiable` | `noul` | Companion presence Noul for `xenon_vwap_posture` |
| 4 | `xenon_vwap_posture` | `choice` | `aligned_favorable`, `aligned_adverse`, `pinned_neutral`, `slicing_whipsaw` |
| 5 | `xenon_catalyst_confirmed` | `noul` | Core thesis confirmation Noul |
| 6 | `xenon_favorable_excursion_likely` | `noul` | Core excursion Noul (emerald ahead of crimson) |
| 7 | `xenon_exhaustion_chase_flag` | `noul` | Red flag #1 (combined via `max`) |
| 8 | `xenon_adverse_reversal_flag` | `noul` | Red flag #2 (combined via `max`) |
| 9 | `xenon_broken_tape_flag` | `noul` | Red flag #3 (combined via `max`) |
| 10 | `xenon_directional_conviction` | `score` | 5 standalone concrete levels (`0..4`) with examples |
| 11 | `xenon_corridor_clarity` | `score` | 5 standalone concrete levels (`0..4`) with examples |
| 12 | `xenon_tape_quality` | `score` | 5 standalone concrete levels (`0..4`) with examples |

Option-order invariance contract: `reverseV59ChoiceOptions` preserves `canonicalHash`, changes `wireOrderHash`, and passes `evaluateAllChoiceOrderInvariance` iff `maxAbsDrift <= 0.10` across every Choice question.

### 3.4 Fail-Closed Decoder & Exact BigInt Deterministic Truth Table (`SCALE = 1_000_000n`)

All thresholds and weights operate in exact integer micros (TypeScript `bigint` parity):

1. **Gate 0 — Fail Closed:** Any API timeout, HTTP error, wrong model (`!== 'jev-1.16.0'`), missing key, unit-mass deviation (`> ±0.005/entry`), Choice argmax mismatch, or Score expectation mismatch -> `admitted = false`, `rejectionReason = 'FAIL_CLOSED_API_ERROR'`.
2. **Gate 1 — Red-Flag `max` Veto:** `maxRedFlag = max(exhaustion_chase, adverse_reversal, broken_tape)`. If `>= 700_000n` (`0.70`) -> `REJECT('RED_FLAG_VETO')`. Never averaged.
3. **Gate 2 — Companion-Gated Chart/Regime Guard:**
   - `chart_identifiable <= 300_000n` -> `REJECT('UNREADABLE_CHART')`.
   - `chart_identifiable >= 700_000n && P(climactic_exhaustion) >= 650_000n` -> `REJECT('REGIME_EXHAUSTION')`.
4. **Gate 3 — Bimodal Score Lower-Tail Guard:** `max(P('0') + P('1')) >= 350_000n` (`0.35`) across all 3 Score questions -> `REJECT('BIMODAL_SCORE_RISK')`.
5. **Composite Quality Micros:** Weighted average of `catalystConfirmed` (25), `favorableExcursion` (25), confidence-shrunk `directionalConviction` (15), `corridorClarity` (10), `tapeQuality` (10), companion-gated `regimeQuality` (10), and companion-gated `vwapQuality` (5).
6. **Gate 4 — Exhaustive 27-Cell 3-Band Truth Table** (`NO <= 0.30`, `UNCERTAIN (0.30, 0.70)`, `YES >= 0.70` — zero brittle `0.50` cutoffs):

| `catalyst_confirmed` | `favorable_excursion` | `max_red_flag` | Decision |
| --- | --- | --- | --- |
| Any | Any | `YES` (`>= 0.70`) | `REJECT('RED_FLAG_VETO')` |
| `NO` (`<= 0.30`) | Any | `NO` / `UNCERTAIN` | `REJECT('THESIS_UNSUPPORTED')` |
| Any | `NO` (`<= 0.30`) | `NO` / `UNCERTAIN` | `REJECT('THESIS_UNSUPPORTED')` |
| `UNCERTAIN` | `UNCERTAIN` | `NO` / `UNCERTAIN` | `REJECT('BOTH_CORE_UNCERTAIN')` |
| `YES` | `YES` | `NO` | Admit `HIGH_CONVICTION` iff `composite >= 650_000n`, else `COMPOSITE_BELOW_FLOOR` |
| `YES` | `YES` | `UNCERTAIN` | Admit `CAUTIOUS_STANDARD` iff `composite >= 720_000n`, else `MIDDLE_BAND_UNCERTAIN` |
| `YES` / `UNCERTAIN` | `UNCERTAIN` / `YES` | `NO` | Admit `STANDARD_CONVICTION` iff `composite >= 680_000n`, else `MIDDLE_BAND_UNCERTAIN` |
| `YES` / `UNCERTAIN` | `UNCERTAIN` / `YES` | `UNCERTAIN` | `REJECT('MIDDLE_BAND_UNCERTAIN')` |

### 3.5 Basket-Hedge Policy (`STRICT_HEDGE_PRESERVING` Default)

| Policy Mode | F1 Basket Behavior | F3_W1A (`2L+2S`) Behavior |
| --- | --- | --- |
| `INDEPENDENT_PER_LEG` | Admits each leg independently (can emit orphan hedge or unhedged directionals) | Admits each leg independently (can emit single-sided basket) |
| **`STRICT_HEDGE_PRESERVING`** | Drops orphan `F1_MEGA_HEDGE` if 0 directionals pass (`VETO_ORPHAN_HEDGE`); drops entire F1 basket if hedge fails Jev (`VETO_MISSING_HEDGE`); scales hedge notional proportionally to passing directionals | Keeps `k = min(len(admitted_L), len(admitted_S))` top-quality longs and shorts ranked by `(-compositeQualityMicros, symbol)`; drops all if `k = 0` |
| `NET_CAPPED_HEDGE_PRESERVING` | Drops orphan hedge; if hedge fails Jev, allows passing directionals capped at `0.50 * equityUsd` | Same `k = min(L, S)` pairing as `STRICT_HEDGE_PRESERVING` |

*Note:* `STRICT_HEDGE_PRESERVING` guarantees `0.0%` **admission-level** unhedged baskets and `0` admitted orphan hedges. Execution-layer fill asymmetry (e.g., one leg fills while the opposite leg misses its limit collar) must still be monitored via execution-level filled hedge metrics and atomic/paired execution safeguards.

### 3.6 Latency & API Budget Math

- Candidates per Xenon decision window (`m=1`, `m=29`, `m=180`): **`1..4`**
- Requests per candidate: **1** single-stage parallel System One call
- Dispatch latency (`p50 ~98ms`/call, parallel `Effect.forEach`): **`~240ms` estimated/window** (hard deadline `1,000ms`)
- Total API calls per session: **`~7` calls/session** vs legacy `200..400` calls/session

---

## 4. Wave 4 TypeScript Cutover Checklist

1. **New module:** `services/bayn/src/jev/v59-xenon-jev-questions.ts` — port `XenonJevCandidateState`, 12-question builder, `lintV59XenonJevRequest`, `reverseV59ChoiceOptions`, `decodeV59JevResponse`, BigInt truth table, and `applyBasketHedgePolicy`.
2. **`services/bayn/src/jev/annotated-chart-renderer.ts`** — add `XENON_CANDIDATE` overlay mode with bounded favorable-excursion emerald reference line.
3. **`services/bayn/src/jev/xenon-signals.ts`** — emit `XenonFeatureInputs` alongside each `XenonPlannedEnterOrder`.
4. **`services/bayn/src/jev/batch.ts`** — register `JevBatchPlanVersion.V59Xenon` allowing `1..4` candidates per decision window, persisting to `jev_batch_plans`, `jev_evaluation_requests`, `jev_evaluation_receipts`, and `jev_evaluation_resolutions` (`bayn.jev-evaluation-request.v3` / `bayn.jev-evaluation-receipt.v3`).
5. **`services/bayn/src/jev/entry-inference-batch.ts`** — dispatch all `1..4` Xenon candidate calls in parallel within the existing settle-all `Effect.forEach` envelope.
6. **`services/bayn/src/jev/decision.ts`** — remove the v58 `inferences.length !== 0` guard for v59; evaluate every candidate fail-closed, apply `STRICT_HEDGE_PRESERVING`, then call `fundXenonEntry`.
7. **`services/bayn/src/jev/xenon-orders.ts` & `runtime.ts`** — wire `BUNDLE_L1_L2T10_L3_G2` execution parity (`evaluateShortLiquidityGateV2`, `TradeAnchoredEntryPolicyV2` 10bp, 2m grace continuation with `<= 25bp` anti-chase guard).
8. **`services/bayn/src/db/candidate-observation-postgres.ts`** — add `interval '30 minutes'` to `readXenonWindow` SQL so `m = 29` (`10:00 ET`) matches consistently.
9. **`services/bayn/src/jev/{protocol,protocol-features,v47-equity-policy}.ts`** — register `bayn.jev.protocol.v59` (keeping `v44..v58` byte-for-byte immutable).
10. **Shadow Gate before PAPER Capital:** Run `OBSERVE_SHADOW` for `>= 20` sessions, `>= 120` real `jev-1.16.0` receipts, `maxChoiceOrderDrift <= 0.10`, positive `admitted - rejected` mean bps, and `0` unhedged baskets.

---

## 5. Reproducible Study Runner & Artifact Storage Boundary

Per repository `AGENTS.md`, retained run output (empirical baseline tables, discrimination reports, and Monte Carlo sweeps) is kept **outside** the checkout and stored in private artifact storage with readback SHA-256 verification (committing only the URI and digest when credentials are available).

Run the deterministic study against the immutable NVMe vaults:

```bash
cd services/bayn/research
PYTHONPATH=src python3 -m bayn_research.jev.xenon_jev_filter_study \
  --proof-out /tmp/xenon-proof.txt \
  --metrics-out /tmp/xenon-metrics.json
```

Synthetic unit tests (zero vault reads):

```bash
cd services/bayn/research
ruff format --check src/bayn_research/jev/xenon_jev_filter_study.py tests/test_xenon_jev_filter_study.py
ruff check src/bayn_research/jev/xenon_jev_filter_study.py tests/test_xenon_jev_filter_study.py
PYTHONPATH=src pytest tests/test_xenon_jev_filter_study.py -v
```
