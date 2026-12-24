# Rolling Xenon Independent Economic Investigation

- **Date:** 2026-12-24
- **Verdict (Rolling Xenon):** **`RETIRE_ROLLING_RECOMMENDED`**
- **Verdict (Challenger `A5_NOISE_AREA_QQQ_K15`):** **`NO_PROMOTION`** (failed 6/11 pre-registered OOS gates)
- **Research Module:** [`services/bayn/research/src/bayn_research/jev/rolling_xenon_economics.py`](../../services/bayn/research/src/bayn_research/jev/rolling_xenon_economics.py)
- **Synthetic Tests:** [`services/bayn/research/tests/test_rolling_xenon_economics.py`](../../services/bayn/research/tests/test_rolling_xenon_economics.py)
- **Scope:** Strictly offline research. Zero live TypeScript, protocol hash, migration, Argo CD, Nix, broker, or mandate changes; zero paid API calls; zero new schedules.

> **Disclosure:** No AWS/S3 credentials are mounted in this runner (`NoCredentialsError`), so the optional Dec 23 S3 archives (`xenon-execution-study/...` and `xenon-session-release/...`) were not read. No matched `jev-1.16.0` Rolling Xenon receipts exist in the local NVMe vaults; all replay results below evaluate deterministic Rolling Xenon *without* Jev filtering. The Jev `VETO_ONLY` break-even section quantifies exactly how strong a filter would have to be to overcome the negative baseline expectancy.

---

## 1. Executive Summary

Independent zero-snooping evaluation across **five honestly separated panels** spanning **2016–2026** (over **10.9 years** of Consolidated SIP plus real ClickHouse IEX 1m bars and 5s top-of-book quotes) finds **no defensible economic edge in Rolling Xenon** (`bayn.jev.protocol.v59` `P2_MID` rolling 15-minute schedule):

1. **8-Year DEV 5m SIP (2016–2023, 2,012 sessions, standalone):** Rolling lost **−$42,639.41 gross (−1.2 bp)** and **−$270,148.76 net at 3 bp/side (−7.5 bp, Sharpe −2.48)**, with **0/8 positive years**. Flipping the signal sign (`rolling_fade`) earned only **+$20,846.60 gross (+0.6 bp)** and still lost **−$206,230.65 net at 3 bp/side (0/8 positive years)**.
2. **2-Year DEV 1m SIP (2024–2025, 502 sessions, stacked on Opening):** Adding Rolling (`A2_ROLLING_CURRENT`) vs retiring it (`A0_RETIRE_OFF`) lost **−$52,111.48 net at 3 bp/side** (circular 5-session block bootstrap 95% CI **[−$167.2, −$39.8]/day**, paired block sign-flip **p = 0.0013**) while increasing turnover **2.29×**.
3. **Unseen OOS 1m SIP (2026-01-02..2026-11-25, 227 sessions, causal warmup from 2025):** Adding Rolling lost **−$36,932.90 net at 3 bp/side** (95% CI **[−$243.0, −$82.1]/day**, **p = 0.0004**, turnover **2.32×**). Even at **0 bp friction**, Rolling *reduced* total gross PnL from **+$52,443.47** to **+$39,691.23** (−$12,752.24).
4. **OOS 1m IEX (2026-08-25..2026-12-18, 82 sessions):** Adding Rolling lost **−$5,939.88 net at 3 bp/side** (95% CI **[−$231.0, +$96.5]/day**, p = 0.4021, turnover **2.24×**), flipped negative at 5 bp/side (**−$5,907.56**), and worsened ex-top-5-day net PnL from **−$4,556.93** to **−$14,330.10**.
5. **OOS 5s HFT Quotes (2026-11-16..2026-12-18, 23 sessions excl. `2026-12-04`):** Under real 5s bid/ask crossing across all 5s buckets on those 23 dates, 20s latency, 10 bp entry limit collars, displayed depth caps, and `evaluateShortLiquidityGateV2`, Rolling achieved only a **24.03% fill rate** (74/308 attempts: **214 wide spread >5 bp**, 16 missed limit, 2 missing anchor quote, 1 missing exec quote, 1 short gate drift), median spread **1.94 bp**, mean 20s adverse drift **+0.64 bp**, and turnover **11.84×**. Stacked incremental PnL vs `A0_RETIRE_OFF` was **+$271.01** at 3 bp/side (**95% CI [−$198.4, +$198.1]/day, p = 0.9393** — pure noise), while **standalone** Rolling lost **−$454.53 (−2.61 bp, SR −0.69)** at 3 bp and **−$1,152.18** at 5 bp, worsening ex-top-5-day net from **−$27.19** to **−$3,292.96** and max DD from **$27.19** to **$2,140.96**.
6. **Production Cost Gate (`A3_ROLLING_COST_GATED`):** Matching `createRollingXenonStudy` in `rolling-xenon.ts` (updating history from counterfactual prior `A2` returns strictly `< sessionDate`), the hurdle (`spread=6 + slippage=6 + fee + 1.96×SE`) admitted **0/482 DEV**, **0/227 OOS SIP**, **0/52 OOS IEX**, and **0/23 HFT 5s** post-warmup sessions (**0/784 total**).
7. **Challenger (`A5_NOISE_AREA_QQQ_K15`):** A simple 1-DOF causal Noise-Area Breakout (`QQQ` only, `1.5×` 20d noise band + session VWAP, held to flatten) materially outperformed Rolling on DEV 5m (+$14,993.74 net@3bp, SR +0.28), DEV 1m (incremental **+$15,571.45** vs `A0`), OOS IEX (**+$3,525.88**), and OOS HFT 5s (**+$2,286.65**), **but failed on OOS 2026 SIP 1m (incremental −$4,416.93 vs `A0`, p = 0.4847, DSR = 0.747)** — hence **`NO_PROMOTION`**. Do not replace Rolling with an unvalidated challenger.

---

## 2. Four Quantified Root Causes of Loss

1. **Near-Zero / Wrong-Sign Predictive Power in 30m `QQQ` Returns:**
   Across rolling windows (`m=45..315` step 15, `|rq_bps| >= 3`), the 30-minute `QQQ` return signal exhibits **negative 15-minute autocorrelation** and statistically indistinguishable noise at 30m–149m on both DEV 1m and OOS SIP 1m:
   - **DEV 2024–2025 1m SIP (n = 8,113):** `corr(rq, fwd_15m)` = **−0.0619** (NVDA), **−0.0708** (SMH), **−0.0809** (QQQ); signed 15m mean = **−0.26 / −0.46 / −0.38 bp**. At 149m: **+1.53 bp** (t = +1.28) NVDA, **+1.26 bp** (t = +1.40) SMH, **+0.46 bp** (t = +0.79) QQQ — far below ~6 bp round-trip costs.
   - **OOS 2026 1m SIP (n = 3,751):** `corr(rq, fwd_15m)` = **−0.0348** (NVDA), **−0.0239** (SMH), **−0.0298** (QQQ); at 30m/60m/149m, NVDA signed return is **−0.95 / −0.96 / +0.03 bp**.
   - **OOS 2026 1m IEX (n = 1,148–1,331):** Late-2026 shows a small short-sample momentum bounce at 149m (+9.03 bp NVDA, t = +3.45), consistent with regime variance across an 82-day window rather than a persistent multi-year effect.

2. **Turnover Amplification & Executable Friction Destroy Thin Gross Returns:**
   Rolling increases turnover by **2.24×–2.32×** on 1m panels (and **11.84×** on HFT 5s relative to Opening's sparse 5 fills). At **3 bp/side + SEC/CAT/TAF fees**, Rolling pays ~$20k–$52k of extra friction per year against gross edge between **−1.2 bp and +4.6 bp**. On HFT 5s quotes, standalone Rolling earned only **+3.60 bp gross** (losing **−$454.53 / −2.61 bp net** at 3 bp/side and **−$1,152.18** at 5 bp/side), while median spread (**1.94 bp**) + mean 20s adverse drift (**+0.64 bp**) + fees leave virtually no margin before market impact.

3. **Static `rankSemis` Constants Lock NVDA at #1 (Artificial Concentration):**
   `rankSemis` in [`signals.ts`](../../services/bayn/src/strategy/xenon-intraday-core/signals.ts) ranks semis using frozen constants `tobUsd / (max(baseHalfSpreadBps, 0.2) * max(atr10, 50))`. Because NVDA (`45,000 / 0.85`) beats SMH/INTC (`35,000 / 1.25`) by **1.8908×**, NVDA wins #1 unless its 10-day ATR exceeds `1.89×` SMH/INTC's:
   - **OOS 2026 1m SIP:** NVDA led **447 / 447 (100.0%)** active baskets; top-3 symbols (`QQQ, NVDA, SMH`) = **82.8%** of notional (`HHI = 0.2319`).
   - **OOS 2026 1m IEX leader audit:** NVDA led **1,529 / 1,548 (98.77%)** active windows (`INTC`: 19 / 1.23%).
   - **DEV 2024–2025 1m SIP:** NVDA led **825 / 989 (83.4%)** active baskets (`top-3 = 79.5%`, `HHI = 0.2153`).
   - Note: `INTC` and `SMH` share identical static constants `(1.25, 35_000)` and break ties alphabetically (`INTC` first).

4. **Structural Losers Across Every Symbol (Confirmed by True LOSO):**
   Excluding *any* single symbol (`NVDA`, `SMH`, `INTC`, `AVGO`, `QQQ`) and re-running the full chronological replay still leaves Rolling sharply negative vs `A0_RETIRE_OFF`:
   - **DEV 2024–2025 1m SIP (incremental @ 3 bp):** excl. NVDA **−$47,101**, excl. SMH **−$50,220**, excl. INTC **−$55,068**, excl. AVGO **−$52,220**, excl. QQQ **−$40,281**.
   - **OOS 2026 1m SIP (incremental @ 3 bp):** excl. NVDA **−$36,469**, excl. SMH **−$33,466**, excl. INTC **−$37,327**, excl. AVGO **−$37,187**, excl. QQQ **−$24,896**.

---

## 3. Separated-Panel Results

### 3.1 DEV 5m SIP Standalone (2016–2023, 2,012 sessions, `META < 2022-06-09` masked)

| Variant | Trades | Gross USD (bp, SR) | Net @ 3 bp/side (bp, SR) | Positive Years |
| --- | ---: | ---: | ---: | :---: |
| `rolling` | 12,228 | −$42,639.41 (−1.2 bp, −0.39) | −$270,148.76 (−7.5 bp, −2.48) | **0/8** |
| `fixed` (`m=180`) | 5,109 | −$7,715.61 (−0.5 bp, −0.12) | −$102,741.35 (−6.9 bp, −1.59) | 1/8 |
| `rolling_fade` (sign flipped) | 12,204 | +$20,846.60 (+0.6 bp, +0.19) | −$206,230.65 (−5.8 bp, −1.90) | 0/8 |
| `noise_area_qqq` (`k=1.5`) | 808 | +$59,625.23 (+8.3 bp, +1.10) | +$14,993.74 (+2.1 bp, +0.28) | 3/8 |
| `noise_area_qqq_smh` (`k=1.5`) | 1,616 | +$58,793.45 (+8.2 bp, +1.04) | +$14,103.48 (+2.0 bp, +0.25) | 4/8 |

### 3.2 Stacked 1m & 5s Panels (Fixed $92,905.77, Opening Xenon + Arm)

#### `DEV_SIP_1M_2024_2025` (502 sessions, `CSCV_PBO = 0.100`)

| Arm | Trades | 0 bp Net | 3 bp Net (SR) | 5 bp Net | Inc vs `A0` @ 3 bp [95% CI /d] | p (block) | DSR | Turn × |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `A0_RETIRE_OFF` | 2,281 | +$8,057 | −$32,262 (−1.35) | −$59,142 | $0 | — | 0.001 | 1.00× |
| `A1_FIXED_P2_M180` | 3,517 | +$20,463 | −$41,527 (−1.33) | −$82,854 | −$9,265 [−70.6, +37.5] | 0.5195 | 0.001 | 1.54× |
| **`A2_ROLLING_CURRENT`** | **5,248** | **+$7,940** | **−$84,374 (−2.54)** | **−$145,916** | **−$52,111 [−167.2, −39.8]** | **0.0013** | **0.000** | **2.29×** |
| `A3_ROLLING_COST_GATED` | 2,281 | +$8,057 | −$32,262 (−1.35) | −$59,142 | $0 (20 insuff / 482 rej / 0 adm) | — | 0.001 | 1.00× |
| `A4_ROLLING_STRONG_1X` | 2,815 | +$26,042 | −$23,601 (−0.85) | −$56,696 | +$8,662 [−21.9, +58.2] | 0.4140 | 0.005 | 1.23× |
| `A5_NOISE_AREA_QQQ_K15` | 2,474 | +$33,924 | −$16,691 (−0.58) | −$50,434 | +$15,571 [−14.8, +93.8] | 0.3928 | 0.018 | 1.25× |
| `A6_NOISE_AREA_QQQ_SMH_K15` | 2,667 | +$39,980 | −$10,619 (−0.34) | −$44,351 | +$21,644 [−11.1, +114.2] | 0.2187 | 0.037 | 1.25× |

#### `OOS_SIP_1M_2026` (227 sessions, `2026-01-02..2026-11-25`, causal 2025 warmup, `CSCV_PBO = 0.329`)

| Arm | Trades | 0 bp Net | 3 bp Net (SR) | 5 bp Net | Inc vs `A0` @ 3 bp [95% CI /d] | p (block) | DSR | Turn × |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `A0_RETIRE_OFF` | 1,021 | +$51,817 | +$34,067 (+2.63) | +$22,234 | $0 | — | 0.879 | 1.00× |
| `A1_FIXED_P2_M180` | 1,609 | +$63,696 | +$35,704 (+2.46) | +$17,043 | +$1,637 [−55.8, +71.8] | 0.8173 | 0.837 | 1.58× |
| **`A2_ROLLING_CURRENT`** | **2,362** | **+$38,243** | **−$2,866 (−0.18)** | **−$30,271** | **−$36,933 [−243.0, −82.1]** | **0.0004** | **0.061** | **2.32×** |
| `A3_ROLLING_COST_GATED` | 1,021 | +$51,817 | +$34,067 (+2.63) | +$22,234 | $0 (227 rej / 0 adm) | — | 0.879 | 1.00× |
| `A4_ROLLING_STRONG_1X` | 1,291 | +$54,040 | +$31,604 (+2.23) | +$16,646 | −$2,464 [−56.1, +37.5] | 0.6308 | 0.780 | 1.26× |
| `A5_NOISE_AREA_QQQ_K15` | 1,117 | +$52,517 | +$29,650 (+2.13) | +$14,406 | −$4,417 [−69.5, +33.6] | 0.4847 | 0.747 | 1.29× |
| `A6_NOISE_AREA_QQQ_SMH_K15` | 1,213 | +$46,917 | +$24,065 (+1.66) | +$8,830 | −$10,002 [−106.9, +23.5] | 0.1959 | 0.578 | 1.29× |

#### `OOS_IEX_1M_2026` (82 sessions, `2026-08-25..2026-12-18`, `CSCV_PBO = 0.586`)

| Arm | Trades | 0 bp Net | 3 bp Net (SR) | 5 bp Net | Ex-Top-5 @ 3 bp | Inc vs `A0` @ 3 bp [95% CI /d] | p (block) | Turn × |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `A0_RETIRE_OFF` | 367 | +$16,117 | +$9,668 (+1.79) | +$5,369 | −$4,557 | $0 | — | 1.00× |
| `A1_FIXED_P2_M180` | 569 | +$25,238 | +$15,323 (+2.48) | +$8,713 | −$887 | +$5,655 [−35.2, +174.1] | 0.2220 | 1.54× |
| **`A2_ROLLING_CURRENT`** | **833** | **+$18,182** | **+$3,728 (+0.52)** | **−$5,908** | **−$14,330** | **−$5,940 [−231.0, +96.5]** | **0.4021** | **2.24×** |
| `A3_ROLLING_COST_GATED` | 367 | +$16,117 | +$9,668 (+1.79) | +$5,369 | −$4,557 | $0 (30 insuff / 52 rej / 0 adm) | — | 1.00× |
| `A4_ROLLING_STRONG_1X` | 466 | +$21,790 | +$13,621 (+2.12) | +$8,176 | −$3,640 | +$3,953 [−38.9, +144.2] | 0.3667 | 1.27× |
| `A5_NOISE_AREA_QQQ_K15` | 395 | +$21,135 | +$13,194 (+2.11) | +$7,900 | −$3,902 | +$3,526 [−44.7, +146.4] | 0.4740 | 1.23× |
| `A6_NOISE_AREA_QQQ_SMH_K15` | 421 | +$23,023 | +$15,141 (+2.27) | +$9,885 | −$3,222 | +$5,472 [−41.6, +189.9] | 0.3541 | 1.22× |

#### `OOS_HFT_5S_2026` (23 sessions, `2026-11-16..2026-12-18` excl. `2026-12-04`, `CSCV_PBO = 0.357`)

| Arm | Fills / Att. | Fill % | Med. Spread | 20s Drift | 3 bp Net (SR) | 5 bp Net | Inc vs `A0` @ 3 bp [95% CI /d] | Turn × |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `A0_RETIRE_OFF` | 5 / 104 | 4.8% | 3.26 bp | +3.31 bp | +$1,116 (+5.04) | +$1,052 | $0 | 1.00× |
| `A1_FIXED_P2_M180` | 31 / 162 | 19.1% | 1.96 bp | −0.63 bp | −$299 (−1.13) | −$604 | −$1,414 [−125.0, +3.5] | 4.77× |
| **`A2_ROLLING_CURRENT`** | **74 / 308** | **24.0%** | **1.94 bp** | **+0.64 bp** | **+$1,387 (+1.52)** | **+$630** | **+$271 [−198.4, +198.1]** (`p=0.94`) | **11.84×** |
| `A3_ROLLING_COST_GATED` | 5 / 104 | 4.8% | 3.26 bp | +3.31 bp | +$1,116 (+5.04) | +$1,052 | $0 (23 rej / 0 adm) | 1.00× |
| `A4_ROLLING_STRONG_1X` | 22 / 161 | 13.7% | 2.59 bp | +2.22 bp | +$1,969 (+4.03) | +$1,730 | +$853 [−48.1, +135.1] | 3.73× |
| `A5_NOISE_AREA_QQQ_K15` | 12 / 112 | 10.7% | 2.57 bp | +4.06 bp | +$3,402 (+6.65) | +$3,145 | +$2,287 [−36.4, +257.4] | 4.03× |
| `A6_NOISE_AREA_QQQ_SMH_K15` | 13 / 120 | 10.8% | 2.69 bp | +3.51 bp | +$3,290 (+7.53) | +$3,103 | +$2,174 [−13.4, +230.2] | 2.94× |

*Note: Standalone `A2_ROLLING_CURRENT` on `OOS_HFT_5S_2026` (69 trades) earned **+$627.90 gross (+3.60 bp)**, **−$454.53 net@3bp (−2.61 bp, SR −0.69)**, and **−$1,152.18 net@5bp**.*

---

## 4. Dec 23 PAPER `+$395.10` & Jev `VETO_ONLY` Break-Even Analysis

One positive session (+$395.10 on Dec 23) is well within normal daily noise for Rolling Xenon:

| Panel | Empirical Daily Mean | Daily Std | z-Score of +$395.10 | P(day ≥ +$395.10) | Sessions for 80% Power |
| --- | ---: | ---: | ---: | ---: | ---: |
| `DEV_SIP_1M_2024_2025` | −$103.81 | $744.76 | +0.67 | 17.7% | 405 |
| `OOS_SIP_1M_2026` | −$162.70 | $658.01 | +0.85 | 15.0% | 129 |
| `OOS_IEX_1M_2026` | −$72.44 | $832.70 | +0.56 | 18.3% | 1,038 |
| `OOS_HFT_5S_2026` | +$11.78 | $514.86 | +0.74 | 17.4% | 14,986 |

Assuming **6.0 bp round-trip cost** (`3 bp/side`), for Jev `VETO_ONLY` to merely **break even net** (admitted trades averaging `+6.0 bp` gross), the rejected tail must average `g_rej = (g - (1 - r) * 6.0) / r`:

| Panel (Standalone `A2` Gross) | 10% Veto Rate | 20% Veto Rate | 30% Veto Rate |
| --- | ---: | ---: | ---: |
| `DEV_SIP_1M_2024_2025` (+4.56 bp) | `g_rej = −8.4 bp` (+13.0 bp lift) | `−1.2 bp` (+5.8 bp lift) | `+1.2 bp` (+3.4 bp lift) |
| `OOS_SIP_1M_2026` (+0.52 bp) | **`g_rej = −48.8 bp`** (+49.3 bp lift) | **`−21.4 bp`** (+21.9 bp lift) | `−12.3 bp` (+12.8 bp lift) |
| `OOS_HFT_5S_2026` (+3.60 bp) | **`g_rej = −18.0 bp`** (+21.6 bp lift) | **`−6.0 bp`** (+9.6 bp lift) | `−2.0 bp` (+5.6 bp lift) |

Without real matched `jev-1.16.0` Rolling receipts proving that level of tail rejection power out-of-sample, there is **no economic basis** to run Rolling Xenon live on PAPER capital.

---

## 5. Cross-Cutting Findings for Sibling Owners

1. **Cost Shadow Horizon Mismatch (`rolling-xenon-cost-shadow.ts`):** Production evaluates Rolling selections via a 15-minute markout (`IEX_FIRST_SELECTED_15M_MARKOUT`), where 30m `QQQ` returns exhibit **negative autocorrelation** (`−0.06` to `−0.08` DEV, `−0.02` to `−0.03` OOS). Also ensure any live cost gate records counterfactual observations so gating never deadlocks `sampleSize < 20`.
2. **Static `rankSemis` Constants (`signals.ts`):** Hardcoded `(tobUsd, baseHalfSpreadBps)` constants force `NVDA` to #1 in **98.8%–100%** of 2026 windows; `INTC` and `SMH` tie identically and resolve alphabetically.
3. **Wide IEX Midday Spreads:** In the 23-session HFT 5s panel, **69.5% (214/308)** of Rolling entry attempts exceeded the **5 bp spread cap** (with only 2 missing anchor quotes and 1 missing exec quote once all 5s buckets are loaded).
4. **No Live Authority Change Made Here:** Keep `P2_SHADOW_ONLY` or retire Rolling in a separately reviewed live-protocol PR if desired; this PR intentionally remains research-only.

---

## 6. Conditions for Continuation vs Retirement

Recommend **retiring Rolling Xenon** (keep Opening Xenon `v2c_prenoon` boundary only) unless a **future, separately reviewed study** satisfies **all** of the following simultaneously:

1. **≥ 20 live paper/shadow sessions** with matched `jev-1.16.0` Rolling receipts and zero unpriced/incomplete marks.
2. **Positive net incremental PnL** vs `A0_RETIRE_OFF` at both **3 bp and 5 bp/side** after effective-dated SEC/CAT/TAF fees.
3. **Circular 5-session block bootstrap 95% CI lower bound > $0/day** and paired block sign-flip **p ≤ 0.05**.
4. **Realized spread + 20s adverse drift** strictly below gross edge bps with **≥ 80% executable fill rate**.
5. **Live quote-measured spread/depth ranking** replacing static `rankSemis` constants before any re-enablement.

---

## 7. Reproducibility & Vault Digests

Run twice to verify byte-identical SHA-256 determinism (output strictly outside the checkout):

```bash
uv run --directory services/bayn/research python -m bayn_research.jev.rolling_xenon_economics \
  --proof-out /tmp/rolling-xenon-proof.txt \
  --metrics-out /tmp/rolling-xenon-metrics.json
```

Synthetic tests (zero vault reads):

```bash
uv run --directory services/bayn/research --extra dev ruff check \
  src/bayn_research/jev/rolling_xenon_economics.py tests/test_rolling_xenon_economics.py
uv run --directory services/bayn/research --extra dev ruff format --check \
  src/bayn_research/jev/rolling_xenon_economics.py tests/test_rolling_xenon_economics.py
uv run --directory services/bayn/research --extra dev pytest \
  tests/test_rolling_xenon_economics.py tests/test_xenon_unseen_regime.py -v
```

| Vault File | Verified SHA-256 |
| --- | --- |
| `jev-compound-v1/MANIFEST.json` | `e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17` |
| `jev-hft-pack-v1/MANIFEST.json` | `28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee` |
| `sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz` | `b077755a745238dad9e64234e9ca4cde63b08808aeb9fef4cf74210af349b141` |
| `sip-multiyear/calendar_2016_2023.json` | `0165400d9544973b0971a2397969e65bd2543beff5d8bd47510f09b015ef7f86` |
| `sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz` | `ab163eae8f0c3bc1433d2de31a3a1c6a2e404829408068b9e201f564df4ad4a2` |
| `sip-multiyear/calendar_2024_2026.json` | `b7a02f0c79aa479de2eba14e6168826cabaf8eef15df4c94cf1f199511752b71` |
| `live-ch/iex_1m_bars_20260824_20261218.tsv.gz` | `e0dbdb2ea655e0855ea2ebb75d5ccc26a670aed3c1a32c24222f0ba1d048748c` |
| `hft_5s_quotes_ofi_20261111_20261218.tsv.gz` | `5bdd8bc95bdd68fb2fde35cb891f575a9ed510a8f6f0423edcab8fb494d2257f` |
| `hft_5s_trades_20261111_20261218.tsv.gz` | `c6b21e246667ce0c8f05a0bec93454bf8748001d6d4512b3396c6887540644f5` |

Verified double-run byte-identical output digests (outside checkout):
- `/tmp/rolling-xenon-proof.txt`: `172a5615b822ce63c40482abcbf84d51ecc4c512d6b8c9a0a1dfbfeb678ae6ec`
- `/tmp/rolling-xenon-metrics.json`: `57b3daa1543b0eeb837d0fad2f37ba00b88d70e7e10567688b14d988a87d2408`
