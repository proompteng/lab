# ALPHA-13: Exogenous Implied-Vol Term Structure, Credit Spread & Cross-Sectional Dispersion Alpha Study

**Verdict:** `NO_PROMOTION` (0 dev finalists cleared the strict Purged CPCV dev promotion gate; Galactic sealed holdout `2024-01-02..2026-11-25` remained **100% untouched — 0 looks consumed**).  
**Date:** `2026-11-28`  
**Compute Targets:** Google Colab `NVIDIA L4` (23,034 MiB VRAM, CUDA 13.0, PyTorch `2.14.1+cu130`, Triton `3.8.0`) for dev-only (`2016-01-04..2023-12-29`, 2,012 sessions) GPU CPCV sweeps + Galactic CPU for exact 168-symbol Alpaca SIP dev parity verification.

---

## 1. Zero-Ops Exogenous Data Audit (Colab L4 vs. Galactic Parity)

All external series downloaded inside Colab were truncated strictly to `date <= 2023-12-29` immediately upon download and verified fail-closed before entering GPU memory.

| Source / Series                                                                                                 | Galactic HTTPS                | Colab L4 HTTPS                                                                           | Dev Coverage (`2016-01-04..2023-12-29`)   | Holdout Coverage (`2024-01-02..2026-11-25`) | Parity Notes                                                                                                          |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| CBOE `VIX_History.csv`                                                                                          | OK (200)                      | OK (200)                                                                                 | 2,012 / 2,012 (`1990-01-02..2023-12-29`)  | 729 / 729                                   | 100% zero-ops parity on both Colab & Galactic                                                                         |
| CBOE `VIX3M_History.csv`                                                                                        | OK (200)                      | OK (200)                                                                                 | 2,012 / 2,012 (`2009-09-18..2023-12-29`)  | 729 / 729                                   | 100% zero-ops parity on both Colab & Galactic                                                                         |
| CBOE `VIX9D_History.csv`                                                                                        | OK (200)                      | OK (200)                                                                                 | 2,012 / 2,012 (`2011-01-04..2023-12-29`)  | 729 / 729                                   | 100% zero-ops parity on both Colab & Galactic                                                                         |
| CBOE `SKEW_History.csv`                                                                                         | OK (200)                      | OK (200)                                                                                 | 2,012 / 2,012 (`1990-01-02..2023-12-29`)  | 729 / 729                                   | 100% zero-ops parity on both Colab & Galactic                                                                         |
| FRED `BAMLH0A0HYM2` (ICE BofA HY OAS)                                                                           | OK (200, **3yr window only**) | FAIL (`TimeoutError`)                                                                    | **22 / 2,012** (`2023-11-28..2023-12-29`) | 729 / 729                                   | ICE BofA restricts FRED CSV to trailing 3yr window even with `cosd=2016-01-01`; unusable across 2016–2023 dev         |
| FRED `BAMLC0A0CM` (ICE BofA IG OAS)                                                                             | OK (200, **3yr window only**) | FAIL (`TimeoutError`)                                                                    | **22 / 2,012** (`2023-11-28..2023-12-29`) | 729 / 729                                   | Same 3yr ICE BofA licensing window; unusable across 2016–2023 dev                                                     |
| FRED `BAA10Y` (Moody's Baa - 10Y)                                                                               | OK (200)                      | FAIL (`TimeoutError`)                                                                    | 2,012 / 2,012 (`2016-01-04..2023-12-29`)  | 729 / 729                                   | Full 10yr history on Galactic; packed dev-only (`<=2023-12-29`) to Colab via `pack_dev_tensors`, lagged 1 trading day |
| FRED `T10Y2Y` / `T10Y3M` / `DTB3`                                                                               | OK (200)                      | FAIL (`TimeoutError`)                                                                    | 2,012 / 2,012 (`2016-01-04..2023-12-29`)  | 729 / 729                                   | Full 10yr history on Galactic; FRED throttles Colab GCP egress; packed dev-only to Colab, lagged 1 trading day        |
| Galactic S3 10yr SP100 + ETFs (`alpaca_sip_daily_10yr_sp100_etfs_20160104_20261125.tsv.gz` + `DIA/UUP` + `TIP`) | Local S3 (168 syms)           | `yfinance` dev proxy (`167/168` syms, `end='2023-12-30'`, `MMC` ticker missing on Yahoo) | 2,012 / 2,012                             | 729 / 729 (Galactic only)                   | `HYG/LQD/IEF/TLT/SHY/TIP/GLD/DBC/UUP/SPY/QQQ/IWM/SMH`, 11 GICS sector ETFs, and 138 SP100 equities verified in parity |

### Preinstalled Colab `NVIDIA L4` Quant/ML Environment

- **Hardware:** `NVIDIA L4` (`23,034 MiB`, Compute Capability `8.9`, Driver `580.82.07`)
- **Preinstalled Libraries:** `torch 2.14.1+cu130`, `triton 3.8.0`, `cupy 14.0.1`, `numba 0.64.0`, `numpy 2.4.6`, `scipy 1.16.3`, `pandas 2.2.3`, `statsmodels 0.15.0`, `scikit-learn 1.6.1`, `lightgbm 4.6.0`, `xgboost 3.4.1`, `jax 0.11.1`, `yfinance 0.2.66`.

---

## 2. Reusable PyTorch/CUDA/Triton Kernels & Live L4 Benchmarks

Added strictly causal, bitwise-verified kernels in [`regime_ops.py`](../src/bayn_research/kernels/regime_ops.py) and deterministic fail-closed dev tensor packing in [`pack.py`](../src/bayn_research/data/pack.py), plus fixed Triton `3.8.0` `@triton.jit` parameter annotations in [`gpu_ops.py`](../src/bayn_research/kernels/gpu_ops.py) (removing `: Any` / `-> None` annotations rejected by Triton 3.8.0's AST compiler).

| Kernel                                                | Workload Shape                                  | NumPy CPU (ms) | Colab L4 CUDA/Triton (ms) |   Speedup |                             Max Abs Diff vs CPU |
| ----------------------------------------------------- | ----------------------------------------------- | -------------: | ------------------------: | --------: | ----------------------------------------------: |
| `garman_klass_vol` (Triton JIT)                       | `2,012 x 167` OHLC                              |          64.48 |                  **1.81** | **35.6x** |                                      `3.68e-09` |
| `stock_dispersion_regime` (Triton JIT + PyTorch CUDA) | `2,012 x 137` SP100 stocks                      |         133.82 |                  **6.26** | **21.4x** | `disp=2.78e-17`, `corr=4.44e-16`, `gk=1.95e-09` |
| `batched_cpcv_portfolio_eval` (PyTorch CUDA)          | `C=256, T=2,012, A=30`, 5 costs, 15 CPCV splits |        1,462.7 |                 **662.3** |  **2.2x** |                             `7.50e-07` (Sharpe) |

---

## 3. Dev-Split Purged CPCV (`k=6`, `purge=20`, `embargo=5`) Results (`2016-01-04..2023-12-29`)

Exact baselines replayed from Bayn's `walk-forward-v3.ts` (`Macro V3`) and `noise-area-study-replay.ts` (`B0` at `selectionCost = 5 bp` round-trip) over 2,012 dev sessions:

- **Macro V3 (`5 bp`):** Sharpe `1.069`, CAGR `+5.00%`, MaxDD `9.09%`
- **B0 (`5 bp` RT):** Sharpe `0.584`, CAGR `+4.54%`, MaxDD `10.55%`
- **50% Macro V3 + 50% B0 (`5 bp`):** Sharpe `1.042`, CAGR `+4.86%`, MaxDD `4.79%` (`10 bp`: Sharpe `1.025`, MaxDD `4.84%`)
- **100% Macro V3 + 50% B0 (`5 bp`):** Sharpe `1.198`, CAGR `+7.41%`, MaxDD `8.25%` (`10 bp`: Sharpe `1.175`, MaxDD `8.21%`)

### Hypothesis 13A: Exogenous Vol-Term / Credit-Stress / Dispersion Regime Overlay on `Macro V3` + `B0`

Evaluated 290 broad overlay candidates + 232 focused `SHY`/`SHY+GLD` throttle & continuous linear ramp candidates on Colab L4 (`2/5/10/15/25 bp` incremental rebalance costs).

| Family (100% MV3 + 50% B0 unless noted)    | Cands | CPCV PBO @5bp | CPCV PBO @10bp | Best Candidate                        | Dev SR @5bp ($\Delta$) | Dev SR @10bp ($\Delta$) | Dev CAGR @5bp | Dev MaxDD @5bp ($\Delta$%) | Ann. TO | Dev Gate              |
| ------------------------------------------ | ----: | ------------: | -------------: | ------------------------------------- | ---------------------: | ----------------------: | ------------: | -------------------------: | ------: | --------------------- |
| Broad 13A Overlay Pool (50/50 + 100/50)    |   290 |         0.400 |          0.467 | `100_50\|hyg_ief_-0.03\|m0.0_SHY_GLD` |       1.378 (`+0.181`) |        1.312 (`+0.137`) |        +9.17% |            7.55% (`-8.5%`) |   3.48x | **FAIL** (PBO)        |
| Composite Stress `z_stress_5 -> SHY`       |    30 |         0.867 |          0.867 | `1.80/0.45\|m0.0\|SHY`                |       1.367 (`+0.169`) |        1.320 (`+0.146`) |        +7.95% |           5.57% (`-32.5%`) |   1.67x | **FAIL** (PBO)        |
| `VIX/VIX3M` Hysteresis `vix_term_5 -> SHY` |    24 |         0.333 |          0.333 | `1.06/0.96\|m0.0\|SHY`                |       1.359 (`+0.161`) |        1.318 (`+0.143`) |        +7.89% |           5.57% (`-32.5%`) |   1.41x | **FAIL** (PBO)        |
| `VIX/VIX3M` Continuous Ramp (`100/50`)     |    40 |         0.333 |          0.333 | `RAMP_vt_s3\|1.02-1.12`               |       1.344 (`+0.147`) |        1.287 (`+0.113`) |        +7.86% |           5.57% (`-32.5%`) |   2.25x | **FAIL** (PBO & lift) |
| `VIX/VIX3M` Continuous Ramp (`50/50`)      |    40 |         0.333 |          0.333 | `RAMP_vt_s1\|1.02-1.12`               |       1.120 (`+0.078`) |        1.068 (`+0.043`) |        +5.08% |            4.85% (`+1.4%`) |   2.12x | **FAIL** (PBO & lift) |
| `HYG/IEF` 20d Drawdown `-> SHY`            |    24 |         0.333 |          0.333 | `-0.06/0.00\|m0.0\|SHY`               |       1.315 (`+0.117`) |        1.273 (`+0.098`) |        +7.51% |           5.10% (`-38.2%`) |   1.42x | **FAIL** (PBO & lift) |
| SP100 `implied_corr_5 -> SHY`              |    18 |         0.867 |          1.000 | `0.55/0.40\|m0.0\|SHY`                |       1.287 (`+0.090`) |        1.232 (`+0.058`) |        +7.36% |           4.90% (`-40.5%`) |   2.17x | **FAIL** (PBO & lift) |

**Why 13A Failed PBO (Single-Episode COVID Trap):** Year-by-year attribution of `RAMP_vt_s1|1.02-1.12` on `100% MV3 + 50% B0` (`5 bp`) proves that **100% of the 8-year dev improvement came from March 2020 COVID**, while false-alarm whipsaws _hurt_ 2016 (`-0.49pp`), 2018 (`-2.47pp`, SR `0.90 -> 0.57`), and 2019 (`-1.34pp`, SR `1.54 -> 1.29`), and `Macro V3` already delivered `+7.87%` in the 2022 bear market without the overlay (`SHY_active = 0.4%` in 2022).

| Year     | Base Return |   Base SR | Base MaxDD | Overlay Return | Overlay SR | Overlay MaxDD | SHY Active |
| -------- | ----------: | --------: | ---------: | -------------: | ---------: | ------------: | ---------: |
| 2016     |      +0.41% |     +0.12 |      4.90% |         -0.08% |      +0.00 |         5.27% |       2.4% |
| 2017     |      +6.30% |     +1.66 |      2.62% |         +6.28% |      +1.65 |         2.63% |       0.4% |
| 2018     |      +5.68% |     +0.90 |      4.65% |         +3.21% |      +0.57 |         4.42% |      14.7% |
| 2019     |      +7.50% |     +1.54 |      2.54% |         +6.16% |      +1.29 |         2.58% |       3.6% |
| **2020** |  **+6.38%** | **+0.82** |  **8.25%** |    **+14.76%** |  **+2.48** |     **4.37%** |  **18.2%** |
| 2021     |     +14.14% |     +2.12 |      4.03% |        +14.07% |      +2.11 |         4.03% |       0.4% |
| 2022     |      +7.87% |     +1.01 |      5.57% |         +7.85% |      +1.00 |         5.57% |       0.4% |
| 2023     |     +11.46% |     +1.72 |      3.74% |        +11.46% |      +1.72 |         3.74% |       0.0% |

### Hypothesis 13B: Standalone Orthogonal Sleeve #3 (`<= 8x/yr` TO, `|corr| < 0.20`, `50 bp/yr` Short Borrow)

Evaluated 815 candidates across 4 sub-families on Colab L4 GPU, then verified exact 168-symbol Alpaca SIP dev parity on Galactic across `[2, 5, 10, 15, 25]` bps + `50 bp/yr` short borrow.

| Sub-Family                                | Cands | CPCV PBO @5bp | CPCV PBO @10bp | Top Orthogonal Candidate (`\|ρ\|<0.20`, `TO<=8x`) | Colab Dev SR @5/10bp | Galactic SIP Dev SR (`2/5/10/15/25bp`)       | Dev CAGR @5bp | Dev MaxDD @5bp | Ann. TO |    `rB0` / `rMV3` | Dev Gate                                 |
| ----------------------------------------- | ----: | ------------: | -------------: | ------------------------------------------------- | -------------------: | -------------------------------------------- | ------------: | -------------: | ------: | ----------------: | ---------------------------------------- |
| 13B-1 Cross-Asset Credit/Curve Spreads    |   291 |         0.733 |          0.600 | `PAIR\|TIP_IEF\|corr_low\|r10`                    |      +0.660 / +0.520 | `+0.692 / +0.617 / +0.491 / +0.365 / +0.121` |        +1.12% |          4.83% |   2.24x | `+0.008 / +0.152` | **FAIL** (PBO, SR, DSR)                  |
| 13B-2A 11-GICS Sector Dispersion Rotation |   336 |         0.333 |          0.200 | `GICS\|LS\|rsr60\|ic<0.50\|K2\|r21`               |      +0.428 / +0.343 | `+0.512 / +0.461 / +0.376 / +0.291 / +0.121` |        +3.40% |         11.23% |   6.72x | `-0.002 / +0.071` | **FAIL** (PBO@5bp, SR)                   |
| 13B-2B 137-SP100 Dispersion Rotation      |   140 |     **0.133** |      **0.133** | `SP100\|LS\|rmom126\|ic<0.50&vt<1.0\|K15\|r21`    |      +0.405 / +0.351 | `+0.499 / +0.467 / +0.415 / +0.362 / +0.257` |        +4.45% |         20.77% |   5.52x | `+0.004 / +0.135` | **FAIL** (SR < 0.80)                     |
| 13B-3 Multi-Pillar Orthogonal Composite   |    48 |         0.733 |          0.733 | `COMP\|CR_HEAVY\|ic0.45\|vt1.0_1.05\|r21`         |      +0.642 / +0.559 | `+0.647 / +0.598 / +0.516 / +0.434 / +0.270` |        +1.54% |          4.25% |   2.12x | `+0.002 / +0.084` | **FAIL** (PBO, SR, lift `+0.117/+0.086`) |

_Note on Long-Only 13B-2 variants:_ All long-only sector/SP100 rotation variants violated `|corr vs Macro V3| < 0.20` due to shared equity beta with `Macro V3`'s `SPY`/`QQQ` allocation. Unpadded long/short dollar-neutral variants achieved true orthogonality (`|ρ| <= 0.15`) and low turnover (`2.1x–6.7x/yr`), confirming that `implied_corr < 0.50` gating genuinely stabilizes cross-sectional residual momentum (`13B-2B PBO = 0.133`), but daily-bar net Sharpe after `50 bp/yr` borrow + `5–10 bp` costs caps at `0.46–0.62`, below the `0.80` standalone / `+0.15` paired-lift gate.

---

## 4. Sealed Holdout (`2024-01-02..2026-11-25`) Status

| Evaluation Tier                           | Status                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sealed Holdout (`2024-01-02..2026-11-25`) | **UNTOUCHED (0 looks consumed)** — 0 of 1,337 dev candidates cleared the pre-registered dev CPCV gate (`PBO < 0.25`, `DSR > 0.50`, standalone `SR > 0.80` or paired lift `>= +0.15` across `5/10 bp`). |

---

## 5. Implied Next Research Mechanism

1. **Do not pursue further daily-bar exogenous crisis-timing overlays on `Macro V3`:** `Macro V3` already embeds cash vol-targeting, drift banding, and defensive trend/canary rotation that earned `+7.87%` in 2022; exogenous vol-term/credit/correlation overlays only add material lift on a single 3-week COVID crash while incurring multi-year false-alarm whipsaw (`PBO >= 0.333`).
2. **Do not pursue further daily-bar unpadded LS SP100/ETF cross-sectional sleeves as standalone Sleeve #3:** Across `ALPHA-7`, `ALPHA-10`, and `ALPHA-13`, daily OHLCV market-neutral equity & credit-spread books consistently achieve true orthogonality (`|ρ| < 0.15`) but hit a structural net Sharpe ceiling of `~0.45–0.62` after `5–10 bp` execution + `50 bp/yr` borrow.
3. **Next high-EV frontier:** Structural alpha sources with higher information density per unit cost than daily OHLCV bars:
   - **Intraday auction / closing-imbalance & earnings-drift (`PEAD`) execution** at `15:50 ET` or `09:30 ET` with real timestamped SIP NBBO quotes (following `ALPHA-9`/`ALPHA-10` where `15:50 -> next-open` and `|z|>=3` earnings drift showed true orthogonality `ρ = -0.01`), or
   - **Options-implied surface / VIX-futures roll-yield / crypto perpetual funding-rate basis** (note Galactic S3 already holds `2026-11-27-crypto-3yr` hourly/daily data, and exogenous CBOE `VIX`/`VIX3M`/`VIX9D`/`SKEW` are now verified 100% zero-ops reachable on both Galactic and Colab).
