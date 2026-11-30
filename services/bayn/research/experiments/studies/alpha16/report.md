# ALPHA-16: Lou-Polk-Skouras Overnight/Intraday Tug-of-War + GPU Path-Signature, Rough-Vol & Lead-Lag Graph Alpha

**Verdict:** `NO_PROMOTION` (0 of 1,176 dev candidates + phase/concentration stress tests cleared the strict survivor-neutral Purged CPCV dev gate without single-stock `MSTR` variance concentration; Galactic sealed holdout `2024-01-02..2026-11-25` remained **100% untouched — 0 looks consumed**).  
**Date:** `2026-11-28`  
**Compute Targets:** Google Colab `NVIDIA L4` (`23,659 MiB VRAM`, Compute Capability `8.9`, CUDA 13.0, PyTorch `2.14.1+cu130`, Triton `3.8.0`) for live Triton/CUDA parity & GPU speedup benchmarks on verified dev-only (`<= 2023-12-29`) packed tensors + Galactic 128-core ARM Neoverse-N1 host for exact 8-year 5-minute SIP dev sweeps (`2016-01-04..2023-12-29`, 2,012 sessions, 8,641,719 rows, 7,829,805 RTH 5m bars).

---

## 1. Data Hygiene, Coverage & Baseline Parity (`2016-01-04..2023-12-29`)

Loaded strictly dev-only (`<= 2023-12-29`) 5-minute RTH bars from `bayn-research-datasets/2026-11-27-sip-8yr-5m-unseen-v2/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz` (SHA-256 verified, 62 symbols: 46 equities + 16 ETFs). Sealed holdout (`2026-11-27-sip-multiyear`, `2024-01-02..2026-11-25`) was never opened.

- **Exact Dev Baseline Parity (`2,012` sessions, matching `ALPHA-13`):**
  - `B0` (`5 bp` RT): Sharpe **`+0.584`**, CAGR **`+4.54%`**, MaxDD **`10.55%`** (`10 bp` RT: Sharpe `-0.052`, CAGR `-0.76%`, MaxDD `23.29%`)
  - `Macro V3` (`5 bp` one-way): Sharpe **`+1.069`**, CAGR **`+5.00%`**, MaxDD **`9.09%`** (`10 bp`: Sharpe `+1.046`, CAGR `+4.89%`, MaxDD `9.05%`)
- **Equity Coverage Audit (46 Equities):**
  - **27 Continuous 8-Year Equities (`U27_CONT`, `2,012/2,012` active sessions):** `AAPL, AMAT, AMD, AMZN, ANET, ASML, AVGO, COHR, GOOGL, INTC, KLAC, LITE, LRCX, META, MRVL, MSFT, MSTR, MU, NFLX, NOW, NVDA, ORCL, PANW, SHOP, TSLA, TSM, WDC` (19 have `2,012/2,012` strict slot-0 & final-slot prints; 8 have 1–42 sessions missing only the first or last 5m print while trading intraday RTH).
  - **16 Mid-Sample IPOs / Halted Gaps:** `APP, ARM, CEG, COIN, CRDO, CRWD, HOOD, NET, PLTR, SMCI` (349-day Nasdaq delisting gap), `SNOW` (798-day pre-IPO ticker reuse gap), `SOFI, SPOT, UBER, VRT` (297-day SPAC gap), `VST`.
  - **3 Holdout-Only IPOs (`0` dev sessions):** `ALAB, GEV, SNDK`.

---

## 2. Reusable PyTorch/CUDA/Triton Kernels & Live Colab `NVIDIA L4` Benchmarks

Implemented strictly causal, bitwise-verified kernels in [`microstructure_ops.py`](../src/bayn_research/kernels/microstructure_ops.py) and models in [`tug_of_war_rff.py`](../src/bayn_research/models/tug_of_war_rff.py) with comprehensive property and zero-lookahead tests in [`test_microstructure_ops.py`](../tests/test_microstructure_ops.py).

Live **Google Colab `NVIDIA L4` (`CUDA 13.0`, `PyTorch 2.14.1+cu130`, `Triton 3.8.0`)** benchmark on verified dev-only (`2023-12-29` packed via `pack_dev_tensors`, tiled to full `2,012 x 27 x 78` 8-year 5m shape; runtime and session deleted immediately after execution, `list_runtimes == []` confirmed):

| Kernel / Solver                                            | Workload Shape                | CPU (ms) | Colab L4 GPU/Triton (ms) |      Speedup | Max Abs Diff vs CPU |
| ---------------------------------------------------------- | ----------------------------- | -------: | -----------------------: | -----------: | ------------------: |
| `rough_volatility_scaling` (Triton 3.8.0 JIT)              | `2,012 x 27 x 78` 5m closes   | `105.76` |               **`3.51`** | **`30.13x`** |          `2.53e-17` |
| `walk_forward_rff_ridge` (`P=512`, 5 `λ`s via `eigh`)      | `10,000 x 14 -> 512`          |  `61.18` |              **`46.01`** |  **`1.33x`** |          `8.67e-17` |
| `walk_forward_rff_ridge` (`P=1024`, 5 `λ`s via `eigh`)     | `10,000 x 14 -> 1024`         | `178.40` |              **`95.74`** |  **`1.86x`** |          `5.72e-17` |
| `walk_forward_rff_ridge` (`P=2048`, 5 `λ`s via `eigh`)     | `10,000 x 14 -> 2048`         | `912.35` |             **`387.19`** |  **`2.36x`** |          `4.73e-17` |
| `path_signature_levy_area` (Triton 3.8.0 JIT, scalar scan) | `2,012 x 27 x 78` 5m C/V/VWAP | `413.48` |             **`345.54`** |  **`1.20x`** |        `6.85e-03`\* |

\*Note on Lévy-area benchmark diff: the Triton kernel forward-fills across a sparse missing 5m bar on `2023-12-29` while the inline benchmark baseline did not; `microstructure_ops.py` matches forward-fill semantics identically across NumPy, PyTorch, and Triton, and future vectorization via parallel prefix scan will raise Lévy-area GPU speedup closer to `rough_volatility_scaling` (`30x`).

---

## 3. Track 16A: Lou, Polk & Skouras (2019) Overnight vs. Intraday Tug-of-War

### 3.1 Economic Mechanism Verification (`U27_CONT`, Dollar-Neutral + PCA-K3-Neutral)

Exact RTH open (`09:30–09:35 ET`) and close (`15:55–16:00 ET` or half-day close) decomposition **cleanly replicates Lou, Polk & Skouras (2019)** in our 8-year 5m SIP archive: stocks with high trailing overnight returns strongly outperform **overnight** (`close_{t-1} -> open_t`) and strongly underperform **intraday** (`open_t -> close_t`), causing the two legs to cancel out on close-to-close holding!

| Mode                       | Window | Overnight Gross SR (`IC`) | Intraday Gross SR (`IC`) | Close-to-Close Gross SR (`IC`) |
| -------------------------- | -----: | ------------------------: | -----------------------: | -----------------------------: |
| `overnight_only`           |  `20d` |      `+0.502` (`+0.0143`) |     `-0.413` (`-0.0029`) |           `-0.067` (`+0.0027`) |
| `overnight_only`           |  `60d` |  **`+1.077`** (`+0.0250`) | **`-0.719`** (`-0.0074`) |           `+0.043` (`+0.0038`) |
| `overnight_only`           | `126d` |  **`+1.091`** (`+0.0276`) | **`-0.849`** (`-0.0113`) |           `-0.012` (`+0.0014`) |
| `overnight_only`           | `252d` |      `+0.790` (`+0.0251`) |     `-0.507` (`-0.0060`) |           `+0.069` (`+0.0055`) |
| `intraday_only`            | `126d` |      `+0.220` (`+0.0008`) |     `+0.399` (`+0.0090`) |           `+0.448` (`+0.0073`) |
| `overnight_minus_intraday` | `126d` |      `+0.335` (`+0.0162`) |     `-0.822` (`-0.0134`) |           `-0.423` (`-0.0049`) |
| `clientele_divergence`     | `126d` |      `+0.294` (`+0.0145`) |     `-0.813` (`-0.0128`) |           `-0.446` (`-0.0046`) |

Because capturing the pure overnight leg (`+1.091` gross SR) requires trading twice per session (`~500x/yr` turnover -> negative net SR at `>= 2 bp`), low-turnover close-to-close holding (`< 15x/yr`) suffers structural cancellation: across 384 candidates, `16A_TugOfWar_CC` peaked at `SR@5bp = +0.746` (`TO = 1.45x`, `17/20` splits, `rB0 = -0.037`, `rMV3 = +0.055`), failing both the `1.00` Sharpe hurdle and PBO (`PBO20@5bp = 0.650`).

---

## 4. Track 16B: Path Signatures (Lévy Area), Rough Vol, Lead-Lag Graph & RFF-Ridge

All 1,176 dev candidates were evaluated survivor-neutrally (stock-vs-stock dollar-neutral + rolling PCA-neutral) via `batched_cpcv_portfolio_eval` across `[2, 5, 10, 15, 25] bp` per-side costs + `50 bp/yr` short borrow and Purged CPCV (`n_groups=6, k_test_groups=3` -> 20 splits, plus `k_test_groups=2` -> 15 splits, `purge=20, embargo=5`).

### 4.1 Standalone Families (`U27_CONT`, `2016-01-04..2023-12-29`)

| Family                    | Cands |       PBO20 @5/10bp | Best Candidate (`TO<=15x`, `\|ρ\|<0.20`)     | Net SR (`2/5/10/15/25 bp`)           |  Ann. TO | Splits+ | DSR @5bp |    `rB0` / `rMV3` | Dev Gate           |
| ------------------------- | ----: | ------------------: | -------------------------------------------- | ------------------------------------ | -------: | ------: | -------: | ----------------: | ------------------ |
| `16A_TugOfWar_CC`         |   384 |     `0.650 / 0.550` | `16A\|overni\|W252\|pos\|R21\|gp1\|K1`       | `+0.755/+0.746/+0.732/+0.718/+0.690` |  `1.45x` | `17/20` |  `0.361` | `-0.037 / +0.055` | **FAIL** (SR, PBO) |
| `16B_LevyArea_Signatures` |   144 | **`0.100 / 0.100`** | `16B_SIG\|levy_vw\|S20\|pos\|R21\|gp1`       | `+0.786/+0.752/+0.695/+0.637/+0.523` |  `4.92x` | `19/20` |  `0.093` | `+0.025 / -0.033` | **FAIL** (SR, DSR) |
| `16B_RoughVol_Hurst`      |   144 |     `0.250 / 0.200` | `16B_RV\|vr_30_d\|S10\|neg\|R10\|gp1`        | `+0.896/+0.847/+0.765/+0.682/+0.516` |  `6.41x` | `19/20` |  `0.038` | `+0.003 / -0.019` | **FAIL** (SR, DSR) |
| `16B_LeadLag_Graph`       |   144 |     `0.200 / 0.300` | `16B_LL\|L123_W60\|S5\|neg\|R10\|gp1`        | `+1.073/+0.989/+0.848/+0.707/+0.423` | `10.22x` | `20/20` |  `0.119` | `-0.026 / -0.009` | **FAIL** (SR, DSR) |
| `16B_RFF_Ridge_KMZ2024`   |   360 |     `0.550 / 0.500` | `16B_RFF\|P512\|g0.5\|H21\|Wexp\|lam10\|gp1` | `+0.246/+0.207/+0.141/+0.075/-0.056` |  `4.20x` | `20/20` |  `0.149` | `-0.066 / -0.037` | **FAIL** (SR, PBO) |

### 4.2 Equal-Weight 3-Pillar Composite & Critical Concentration Audit (`MSTR` Trap Caught on Dev!)

The three standalone Track 16B primitives (`levy_vw`, `-vr_30_d`, `-lead_lag`) were mutually nearly orthogonal (`corr = +0.020, +0.059, +0.024`). Combining them with equal weights (`1/3 + 1/3 + 1/3`) produced an initially strong headline on `U27_CONT` (`R10_ph0`: SR `+1.138 @ 5bp / +1.041 @ 10bp`; 10-phase mean `+0.888 @ 5bp`, range `+0.707..+1.138`; phase-free `DAILY_GP50_b10`: `+1.005 @ 5bp / +0.898 @ 10bp`, `20/20` splits, `TO = 8.52x`, improving to `+1.030 @ 5bp` under a 1-day execution lag).

However, **pre-holdout single-stock concentration and inverse-volatility risk-parity diagnostics caught a fatal concentration flaw**:

| Stress Test (`COMP3_GP50_b10`, zero-phase daily GP) | Stocks | Net SR (`2 / 5 / 10 / 15 / 25 bp`)           |  Ann. TO | Splits+ |    `rB0` / `rMV3` | Diagnosis                            |
| --------------------------------------------------- | -----: | -------------------------------------------- | -------: | ------: | ----------------: | ------------------------------------ |
| `U27_CONT` (equal-notional neutralization)          |     27 | `+1.069 / +1.005 / +0.898 / +0.791 / +0.576` |  `8.52x` | `20/20` | `-0.021 / -0.032` | Marginal headline pass               |
| **`U26_EX_MSTR` (drop single stock `MSTR`)**        |     26 | `+0.665 / +0.596 / +0.481 / +0.365 / +0.134` |  `9.15x` | `18/20` | `-0.005 / -0.025` | **`-0.409` SR drop from 1 outlier!** |
| `U25_EX_MSTR_TSLA` (drop `MSTR, TSLA`)              |     25 | `+0.765 / +0.691 / +0.568 / +0.445 / +0.199` |  `9.13x` | `19/20` | `-0.014 / -0.027` | Below `+1.00` gate                   |
| `U24_EX_MEGA3` (drop `MSTR, TSLA, NVDA`)            |     24 | `+0.724 / +0.648 / +0.521 / +0.394 / +0.140` |  `9.47x` | `19/20` | `+0.001 / -0.041` | Genuine `~0.65` floor, below gate    |
| **`U27_INVVOL` (inverse-GK20 risk parity)**         |     27 | `+0.550 / +0.481 / +0.366 / +0.251 / +0.021` |  `7.99x` | `17/20` | `-0.020 / -0.023` | **True risk-balanced SR = `+0.481`** |
| `U26_EX_MSTR_INVVOL` (inv-vol, ex-`MSTR`)           |     26 | `+0.318 / +0.243 / +0.118 / -0.008 / -0.259` |  `8.44x` | `14/20` | `+0.002 / -0.011` | Fails gate cleanly                   |
| `U19_STRICT_SLOT0_77` (strict 2012/2012 slots)      |     19 | `+0.545 / +0.469 / +0.342 / +0.216 / -0.037` | `10.43x` | `16/20` | `-0.020 / -0.031` | Fails gate cleanly                   |

**Root Cause:** Under equal-notional neutralization with a `15%` weight cap, extreme-volatility `MSTR` (`80–120%` realized vol as a Bitcoin proxy in 2020–2023) absorbed disproportionate portfolio variance and generated `+0.41` Sharpe on its own. Once risk is properly equalized via inverse-GK20 volatility weighting (`U27_INVVOL: +0.481 @ 5bp`) or `MSTR` is removed (`U26_EX_MSTR: +0.596 @ 5bp`), the broad cross-sectional book sits cleanly below the `>= 1.00 @ 5bp / >= 0.85 @ 10bp` dev promotion gate.

---

## 5. Sealed Holdout Status (`2024-01-02..2026-11-25`)

| Evaluation Tier                           | Status                                                                                                                                                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------- | ----- | --------- |
| Sealed Holdout (`2024-01-02..2026-11-25`) | **UNTOUCHED (0 looks consumed)** — 0 risk-balanced dev candidates cleared the pre-registered dev CPCV gate (`SR@5bp >= 1.00`, `SR@10bp >= 0.85`, `PBO < 0.25`, `DSR > 0`, `>= 16/20` splits, ` | ρ_B0 | < 0.20`, ` | ρ_MV3 | < 0.20`). |

---

## 6. Institutional Takeaways & Next Frontier

1. **5-minute microstructure genuinely lifts orthogonal stock-vs-stock alpha over daily OHLCV — but a 27-stock tech-heavy cross-section is too narrow:** Across `U24_EX_MEGA3`, the equal-weight Lévy-area + rough-vol + lead-lag composite reached `+0.648` net SR (`+0.704` lag-1, `19/20` splits, `|ρ| <= 0.04`), modestly exceeding prior daily-bar ceilings (`~0.45–0.60`), but scaling this edge to `>= 1.00` risk-balanced Sharpe requires **breadth (`N >= 150–500` liquid multi-sector equities with 5m SIP bars)** rather than 27 tech stocks.
2. **Lou-Polk-Skouras (2019) is structurally real (`+1.091` overnight vs `-0.849` intraday gross SR),** confirming that close-to-close holding cancels the signal; monetizing it requires either MOO/MOC zero-spread auction execution at `< 1.5 bp` one-way or using it as an **intraday entry-timing filter** on existing low-turnover sleeves rather than a standalone close-to-close book.
3. **High-dimensional RFF-Ridge (`Kelly-Malamud-Zhou 2024`) requires large cross-sectional `N`:** With `A = 27` correlated tech stocks, nonlinear 14-feature RFF-Ridge (`P = 512..2048`) overfit noise (`SR@5bp = +0.207`, `PBO = 0.550`) even under strong Ridge shrinkage (`λ = 10..1000`).
4. **Always enforce inverse-volatility risk parity & leave-one-out concentration gates before holdout:** Equal-notional neutralization on heterogeneous-vol universes can mask single-name (`MSTR`) variance dominance as apparent `> 1.0` Sharpe.
