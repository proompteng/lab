# Bayn Wave 3 — Xenon -> Jev System One (`jev-1.16.0`) Final Filter Specification & Empirical Study

- **Protocol Target:** `bayn.jev.protocol.v59` (base: `bayn.jev.protocol.v58`)
- **Pinned Decision Model:** `jev-1.16.0` (TypeSafe System One Decision Model — NOT an LLM)
- **Execution Bundle:** `BUNDLE_L1_L2T10_L3_G2` (`evaluateShortLiquidityGateV2` + `TradeAnchoredEntryPolicyV2` 10bp + 2m grace continuation + `readXenonWindow` `interval '30 minutes'` fix)
- **Verdict:** **`SHADOW_VALIDATION_REQUIRED`** (do NOT bypass Jev; do NOT activate PAPER capital on unvalidated historical proxy receipts)
- **Research Module:** [`services/bayn/research/src/bayn_research/jev/xenon_jev_filter_study.py`](../../services/bayn/research/src/bayn_research/jev/xenon_jev_filter_study.py)
- **Synthetic Tests:** [`services/bayn/research/tests/test_xenon_jev_filter_study.py`](../../services/bayn/research/tests/test_xenon_jev_filter_study.py)

---

## 1. Executive Summary & Premise Audit

Xenon produces only **features and candidates**; Jev (`jev-1.16.0`) is the mandatory final System One filter for candidate selection.

Before running discrimination tests, we audited both immutable NVMe vaults:

| Vault | `MANIFEST.json` SHA-256 |
| --- | --- |
| `jev-compound-v1` | `e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17` |
| `jev-hft-pack-v1` | `28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee` |

### Critical Empirical Premise Findings

1. **Receipt Inventory (`live-pg/jev_completed_receipts.tsv.gz`, SHA-256 `bc66aa04...004e`):**
   - Total exported rows: **7,299** (`disposition_status = 'READY'` only — NOT 49,539).
   - Breakdown by disposition/status: `READY:RECEIVED = 7,134`, `READY:NOT_DISPATCHED = 132`, `READY:FAILED = 33`.
   - Breakdown by asset class: `equity = 7,097`, `crypto = 202`.
   - Breakdown by model: **`jev-1.16.0 = 0`**, `jev-1.14.0 = 5,784` (25 dates `2026-11-09..2026-12-18`), `jev-1.13.0 = 1,350` (`1,151` equity `RECEIVED`, 10 dates `2026-10-26..2026-11-06`), empty model (`NOT_DISPATCHED`/`FAILED`) = `165`.
   - Reason for zero `jev-1.16.0` rows: `v50`/`jev-1.16.0` cut over after the `2026-12-18` vault freeze.
2. **Early-Morning Coverage Gap:**
   - Equity `RECEIVED` receipts by minute-from-open (`09:30 ET = m0`): `m0 = 0`, `m1 = 0`, `m2 = 2`, `m3 = 4`, `m4 = 4`, `m5 = 10`.
   - Because Xenon `F1`/`F3_W1A` fire at **`m = 1` (`09:31–09:32 ET`)**, **0 of 136** `m = 1` Xenon candidates have a completed causal prior Jev receipt.
3. **Why `SHADOW_VALIDATION_REQUIRED`:**
   - Legacy vault receipts are from `jev-1.13.0`/`jev-1.14.0` Box-based structural-recovery prompts (not `jev-1.16.0` single-stage Xenon prompts), cover only **3.83% (9/235)** of 34d Xenon candidates within `<= 5m` same-direction causal lag, and have **0%** coverage at `m = 1`.
   - Therefore, Wave 4 `bayn.jev.protocol.v59` **must** run in live `OBSERVE_SHADOW` mode for `>= 20` sessions (`>= 120` real `jev-1.16.0` receipts) before PAPER capital activation.

---

## 2. Empirical Receipt Overlap & Discrimination Audit

All returns below are **3 bp/side (6 bp RT) + effective-dated SEC/CAT/TAF fees** on fixed Account #1 equity (`$92,905.77`/session).

### 2.1 Unfiltered Xenon v2d Baselines

| Panel / Execution | `n` | Win Rate | Mean Bps | Daily USD | Total USD | Sharpe | MaxDD USD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 34d `THEORETICAL_V2D` (`2026-11-02..2026-12-18`) | 235 | 54.04% | +22.83 | +$535.70 | +$18,213.82 | +5.863 | $2,688.12 |
| 34d `BUNDLE_L1_L2T10_L3_G2` | 169 | 56.21% | +27.00 | +$493.87 | +$16,791.56 | +6.237 | $2,010.88 |
| 23d HFT-5s `BUNDLE_L1_L2T10_L3_G2` | 102 | 57.84% | +26.59 | +$352.31 | +$8,103.22 | +6.102 | $1,084.36 |

### 2.2 Causal Receipt Overlap (`jev_completed_at <= bar_close`)

| Causal Window | 34d Overlap (`n / 235`) | 34d Breakdown by Minute | 23d HFT-5s Overlap (`n / 164`) |
| --- | ---: | --- | ---: |
| Exact minute same-dir (`<= 1m`) | 3 / 235 (1.28%) | `m=180`: 3 | 2 / 164 (1.22%) |
| **Primary: `<= 5m` same-dir** | **9 / 235 (3.83%)** | **`m=180`: 9** | **8 / 164 (4.88%)** |
| `<= 5m` any-dir | 15 / 235 (6.38%) | `m=29`: 2, `m=180`: 13 | 10 / 164 (6.10%) |
| `<= 15m` same-dir | 17 / 235 (7.23%) | `m=180`: 17 | 13 / 164 (7.93%) |
| `<= 30m` same-dir | 24 / 235 (10.21%) | `m=180`: 24 | 15 / 164 (9.15%) |
| Same-day prior same-dir (`<= 390m`) | 28 / 235 (11.91%) | `m=180`: 28 | 19 / 164 (11.59%) |

### 2.3 Discrimination on the 9 Real `<= 5m` Same-Dir Matched `jev-1.14.0` Receipts (`P2_MID_SEMI`, `m=180`)

| Filter Criterion | Execution | Admitted `n` / WR / Mean Bps | Rejected `n` / WR / Mean Bps | Daily USD (Adm / Rej) |
| --- | --- | --- | --- | --- |
| `v53_pass` | 34d THEO | `6` / 16.67% / **-82.41** | `3` / 66.67% / **+206.91** | -$42.61 / +$50.02 |
| `v53_pass` | 34d BUNDLE | `4` / 25.00% / **-40.98** | `3` / 66.67% / **+208.33** | -$15.26 / +$50.36 |
| `v53_pass` | 23d HFT BUNDLE | `3` / 33.33% / **-38.02** | `3` / 66.67% / **+208.33** | -$14.74 / +$74.44 |
| `setup_confirmed >= 0.70` | 34d THEO | `6` / 16.67% / -82.41 | `3` / 66.67% / +206.91 | -$42.61 / +$50.02 |
| `stop_invalidates >= 0.70` | 34d THEO | `8` / 37.50% / +28.86 | `1` / 0.00% / -104.62 | +$14.07 / -$6.65 |
| `p_min2 >= 0.70` | 34d THEO | `6` / 16.67% / -82.41 | `3` / 66.67% / +206.91 | -$42.61 / +$50.02 |
| `cal_only` EV `> 0` | 34d THEO | `0` / n/a / n/a | `9` / 33.33% / +14.03 | $0.00 / +$7.42 |
| `cal_only` EV `>= median` | 34d THEO | `5` / 60.00% / +119.35 | `4` / 0.00% / -117.62 | +$48.05 / -$40.63 |
| `target_obstructed <= 0.30` | 34d THEO (4 non-null) | `0` / n/a / n/a | `4` / 75.00% / +188.63 | $0.00 / +$61.11 |
| Sensitivity `<= 30m` `v53_pass` | 34d THEO | `17` / 47.06% / -21.07 | `7` / 71.43% / +106.05 | -$34.34 / +$61.85 |

All 9 matched receipts had negative legacy `cal_only` EV (`-0.5182` to `-0.0037`; full-corpus `totalEvaluated = 7,779`: `rawTbs10` `nResolved = 7,562`, AUC = `0.5336`, Brier = `0.2853`, ECE = `0.1656`; `rawWin15` AUC = `0.5211`, Brier = `0.3054`, ECE = `0.2171`; 30-date OOS `cal_only` AUC = `0.5486`, Brier = `0.2489`) because the legacy calibrator was trained on tight-stop structural-recovery proposals, not Xenon's 150bp-stop / 149m-hold momentum legs. `intraday_regime` was `None` on all 9 `m=180` matches.

---

## 3. Basket-Hedge Policy Comparison in Code

Because real `m=1` receipts have 0% coverage, we compare the three deterministic policies on (A/B) real matched receipts and (C/D/E) **explicitly labeled counterfactual policy simulations** over all 34d / 23d HFT baskets (`BUNDLE_L1_L2T10_L3_G2`):

### 3.1 Counterfactual Deterministic Causal Candle-Proxy Filter (NOT Real Jev Receipts; ~11.5% Veto Rate on 34d)

| Panel | Policy Mode | Admitted / Planned | Unhedged Rate | Orphan Hedges | Daily USD | Sharpe | MaxDD USD |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 34d BUNDLE | `INDEPENDENT_PER_LEG` | 208 / 235 (88.5%) | 11.76% (4/34) | 0 | +$394.86 | +5.538 | $2,010.88 |
| 34d BUNDLE | **`STRICT_HEDGE_PRESERVING`** | **190 / 235 (80.9%)** | **0.00% (0/30)** | **0** | **+$409.68** | **+5.756** | **$2,010.88** |
| 34d BUNDLE | `NET_CAPPED_HEDGE_PRESERVING` | 199 / 235 (84.7%) | 9.09% (3/33) | 0 | +$407.17 | +5.726 | $2,010.88 |
| 23d HFT BUNDLE | `INDEPENDENT_PER_LEG` | 142 / 164 (86.6%) | 17.39% (4/23) | 0 | +$321.83 | +5.677 | $911.17 |
| 23d HFT BUNDLE | **`STRICT_HEDGE_PRESERVING`** | **124 / 164 (75.6%)** | **0.00% (0/19)** | **0** | **+$344.64** | **+6.111** | **$1,057.24** |
| 23d HFT BUNDLE | `NET_CAPPED_HEDGE_PRESERVING` | 133 / 164 (81.1%) | 13.64% (3/22) | 0 | +$340.94 | +6.059 | $953.54 |

### 3.2 Counterfactual Monte Carlo Per-Leg Veto Sweep (200 Trials, `seed=20261221`, 34d BUNDLE)

| Veto Rate | Policy Mode | Mean Unhedged Rate | Mean Orphan Hedges | Mean Daily USD | Mean Sharpe | Mean MaxDD USD |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 15% | `INDEPENDENT_PER_LEG` | 10.50% | 0.04 | +$419.77 | +5.933 | $1,793.54 |
| 15% | `NET_CAPPED_HEDGE_PRESERVING` | 8.68% | 0.00 | +$388.00 | +5.765 | $1,600.53 |
| 15% | `STRICT_HEDGE_PRESERVING` | **0.00%** | **0.00** | +$362.08 | +5.386 | $1,731.41 |
| 30% | `INDEPENDENT_PER_LEG` | 24.56% | 0.36 | +$343.99 | +5.501 | $1,706.37 |
| 30% | `NET_CAPPED_HEDGE_PRESERVING` | 18.03% | 0.00 | +$307.45 | +5.414 | $1,420.64 |
| 30% | `STRICT_HEDGE_PRESERVING` | **0.00%** | **0.00** | +$271.32 | +4.880 | $1,619.11 |
| 50% | `INDEPENDENT_PER_LEG` | 47.76% | 1.15 | +$255.81 | +4.986 | $1,545.97 |
| 50% | `NET_CAPPED_HEDGE_PRESERVING` | 33.86% | 0.00 | +$218.88 | +4.957 | $1,257.53 |
| 50% | `STRICT_HEDGE_PRESERVING` | **0.00%** | **0.00** | +$159.81 | +3.857 | $1,531.82 |

**Design recommendation:** Default `bayn.jev.protocol.v59` to **`STRICT_HEDGE_PRESERVING`**:
- **F1 basket:** If 0 directional legs pass, drop orphan `F1_MEGA_HEDGE` (`VETO_ORPHAN_HEDGE`). If `F1_MEGA_HEDGE` fails Jev, drop the entire F1 basket (`VETO_MISSING_HEDGE`). If `1..3` directional legs pass alongside the hedge, scale hedge notional proportionally (`adm_dir_notional / orig_dir_notional`, floored against `minOrderNotionalUsd`).
- **F3_W1A basket (`2L+2S`):** Keep `k = min(len(admitted_L), len(admitted_S))` top-quality longs and shorts ranked by `(-compositeQualityMicros, symbol)`. If `k = 0`, drop all (`VETO_UNPAIRED_F3_BASKET`). Guarantees **0.0% unhedged rate** across all 16 admission subsets.
- **F3_W1B & P2_MID:** Single-sided directional sleeves; emit admitted legs under portfolio net/cluster caps.

---

## 4. `bayn.jev.protocol.v59` System One Specification

### 4.1 Pure Categorical `XenonJevCandidateState` (Zero Raw Numbers / Hashes / Macro Noise)

Numeric Xenon features are converted to clean named buckets in code before building the Jev request (`stateSchemaVersion: bayn.xenon-jev-single-stage-state.v1`):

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
| `candidate.stopWidthBucket` | `stop_bps` (`150` vs `300`) | `"MODERATE" \| "WIDE"` |

### 4.2 Annotated 4-bit PNG Chart Overlay (`XENON_CANDIDATE` Mode)

Extend `services/bayn/src/jev/annotated-chart-renderer.ts` (keeping existing 640x384 4-bit indexed 16-color palette):
- `blue_dashed_line`: proposed entry reference price (`order.refPrice`).
- `amber_solid_line`: causal session VWAP curve (`computeCausalSessionVwapFromHistory`).
- `crimson_dashed_line`: exact protective stop invalidation level (`bracketMicros.stopPriceMicros`).
- `emerald_dashed_line`: **bounded favorable excursion reference** (e.g., `1.0 * stopBps`, NOT the 1,500 bp safety TP ceiling — putting a 1,500 bp TP on the chart compresses candles into an unreadable flat line).
- `blue_shaded_band`: causal signal lookback candle span.
- `directional_arrow`: right-margin LONG (up emerald) / SHORT (down crimson) arrow.

### 4.3 Exact 12-Question Bank (`7 noul`, `2 choice`, `3 score`, `0 box` — `0` `jaggedness.json` Violations)

Validated programmatically across all 8 Xenon tags x both directions (`LONG`/`SHORT`) with **0 violations** against `services/bayn/research/src/bayn_research/jev/jaggedness.json` and `lintV55JevRequest` parity rules:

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

Option-order invariance contract: `reverseV59ChoiceOptions` preserves `canonicalHash`, changes `wireOrderHash`, and passes `evaluateAllChoiceOrderInvariance` iff `maxAbsDrift <= 0.10` on both Choice questions.

### 4.4 Fail-Closed Decoder & Exact BigInt Deterministic Truth Table (`SCALE = 1_000_000n`)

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

### 4.5 Latency & API Budget Math

- Candidates per Xenon decision window (`m=1`, `m=29`, `m=180`): **`1..4`**
- Requests per candidate: **1** single-stage parallel System One call
- Dispatch latency (`p50 ~98ms`/call, parallel `Effect.forEach`): **`~240ms` estimated/window** (hard deadline `1,000ms`)
- Total API calls per session: **`~7` calls/session** vs legacy `200..400` calls/session (**>30x reduction**)

### 4.6 Wave 4 TypeScript Cutover Checklist

1. **New module:** `services/bayn/src/jev/v59-xenon-jev-questions.ts` — port `XenonJevCandidateState`, 12-question builder, `lintV59XenonJevRequest`, `reverseV59ChoiceOptions`, `decodeV59JevResponse`, BigInt truth table, and `applyBasketHedgePolicy`.
2. **`services/bayn/src/jev/annotated-chart-renderer.ts`** — add `XENON_CANDIDATE` overlay mode with bounded favorable-excursion emerald reference line.
3. **`services/bayn/src/jev/xenon-signals.ts`** — emit `XenonFeatureInputs` alongside each `XenonPlannedEnterOrder`.
4. **`services/bayn/src/jev/batch.ts`** — register `JevBatchPlanVersion.V59Xenon` allowing `1..4` candidates per decision window, persisting to existing `jev_batch_plans`, `jev_evaluation_requests`, `jev_evaluation_receipts`, and `jev_evaluation_resolutions` tables (`bayn.jev-evaluation-request.v3` / `bayn.jev-evaluation-receipt.v3`).
5. **`services/bayn/src/jev/entry-inference-batch.ts`** — dispatch all `1..4` Xenon candidate calls in parallel within the existing settle-all `Effect.forEach` envelope.
6. **`services/bayn/src/jev/decision.ts`** — remove the v58 `inferences.length !== 0` guard for v59; evaluate every candidate fail-closed, apply `STRICT_HEDGE_PRESERVING`, then call `fundXenonEntry`.
7. **`services/bayn/src/jev/xenon-orders.ts` & `runtime.ts`** — wire `BUNDLE_L1_L2T10_L3_G2` execution parity (`evaluateShortLiquidityGateV2`, `TradeAnchoredEntryPolicyV2` 10bp, 2m grace continuation with `<= 25bp` anti-chase guard).
8. **`services/bayn/src/db/candidate-observation-postgres.ts`** — add `interval '30 minutes'` to `readXenonWindow` SQL so `m = 29` (`10:00 ET`) matches consistently.
9. **`services/bayn/src/jev/{protocol,protocol-features,v47-equity-policy}.ts`** — register `bayn.jev.protocol.v59` (keeping `v44..v58` byte-for-byte immutable).
10. **Shadow Gate before PAPER Capital:** Run `OBSERVE_SHADOW` for `>= 20` sessions, `>= 120` real `jev-1.16.0` receipts, `maxChoiceOrderDrift <= 0.10`, positive `admitted - rejected` mean bps, and `0` unhedged baskets.
