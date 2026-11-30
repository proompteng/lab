# ALPHA-15: Event-Verified SEC EDGAR PEAD + Survivor-Neutral Earnings Announcement Premium (GPU ML + Auto Ontology)

**Verdict:** `NO_PROMOTION` (1 pre-registered dev winner cleared all 9/9 Purged CPCV dev gates and received **1 single-shot sealed holdout evaluation** on `2024-01-02..2026-11-25`, which failed the holdout Sharpe and marginal-lift promotion gates: holdout net Sharpe `+0.119` @ `5 bp` per-side / `-0.088` @ `10 bp` per-side + `50 bp/yr` borrow; `corr_vs_b0 = +0.072`, `corr_vs_macro_v3 = +0.053`, marginal lift on `50/50 B0 + Macro V3 = -0.259` @ `5 bp`).  
**Date:** `2026-11-28`  
**Compute Targets:** Google Colab `NVIDIA L4` (`22,563 MiB` VRAM, CC `8.9`, PyTorch `2.14.1+cu130`, Triton `3.8.0`) for dev-only (`2016-01-04..2023-12-29`) PyTorch/Triton GPU benchmarks & sweep + Galactic local CPU for exact 138-stock Alpaca SIP + 138/138 SEC EDGAR Purged CPCV dev sweeps and single-shot sealed holdout verification.

---

## 1. Authoritative SEC EDGAR Data Audit & Zero-Leakage Controls

All SEC EDGAR submissions (`8-K` Item `2.02` Results of Operations and Financial Condition, plus `10-Q` and `10-K` periodic filings) were fetched via `https://www.sec.gov/files/company_tickers.json` and `https://data.sec.gov/submissions/CIK{cik:010d}.json` (including paginated historical submission archives back to `2014-01-01`) with compliant `User-Agent: ProomptengLabResearch research@proompteng.ai` and rate limiting `<= 7.4 req/s`, cached exclusively inside `.work/` (never committed).

- **138 / 138 SP100 Coverage (100%):**
  - Mapped 137/138 tickers directly and resolved `MMC` -> `MRSH` (CIK `0000062709`, Marsh & McLennan Companies, NYSE ticker rename effective `2026-01-14`).
  - Audited per-symbol filing counts and backfilled two holding-company reorganization predecessor CIKs: `BLK` (`0001364742`, BlackRock Finance, Inc., merged `104` filings `2014–2026`) and `XOM` (`0000034088`, Exxon Mobil Corp., merged `115` filings `2014–2026`).
  - Final coverage: **9,063** dev filings (`2016-01-01..2023-12-29`; min `38`, median `65` per stock) and **3,387** holdout filings (`2024-01-02..2026-11-25`; min `22`, median `24` per stock).
- **Strict Causal Session Alignment (`bayn_research.models.edgar_pead`):**
  - Converted every `acceptanceDateTime` from UTC to `America/New_York` (handling EST/EDT transitions). Filings accepted at `>= 16:00 ET` (or on weekends/holidays, or with missing timestamps) map strictly to the **next trading session**.
  - Aligned dev (`2016-01-04..2023-12-29`, 2,012 sessions): `4,640` `8-K Item 2.02` stock-sessions, `4,373` `10-Q/10-K` stock-sessions, `7,633` union earnings-filing stock-sessions.
  - Strictly causal quarterly episodes (`>= 45` calendar days spacing, preferring `8-K 2.02`) generated `20,010` active stock-days in the causal Frazzini-Lamont `[-5, -1]` pre-earnings window using only past filings `<= t` and `np.busday_count` (zero reference to future dates).
- **Fail-Closed Dev vs. Holdout Isolation:**
  - All dev tensors packed via `pack_dev_tensors(..., dev_cutoff="2023-12-29")` (refuses `>= 2024-01-02`).
  - Zero `>= 2024-01-02` data ever left Galactic or entered Google Colab.
  - Full bitwise causality verified in [`test_edgar_pead.py`](../tests/test_edgar_pead.py) (`29+` tests passing).

---

## 2. Reusable PyTorch/CUDA/Triton Kernels & Live Colab `NVIDIA L4` Telemetry

Implemented reusable strictly causal modules in [`edgar_pead.py`](../src/bayn_research/models/edgar_pead.py): `parse_edgar_acceptance_et`, `align_edgar_filings_to_sessions`, `compute_causal_eap_windows`, `rolling_pca_residuals_fast` (batched PyTorch CUDA `torch.linalg.eigh` + CPU fallback), `compute_pca_shock_features`, `build_pead_weights`, `build_eap_weights`, and `blend_and_rebalance_weights`.

| Kernel / Workload                                                            | Workload Shape                                    | NumPy CPU (ms) | Colab L4 GPU (ms) |   Speedup | Max Abs Diff vs CPU |
| ---------------------------------------------------------------------------- | ------------------------------------------------- | -------------: | ----------------: | --------: | ------------------: |
| `garman_klass_vol` (Triton 3.8.0 JIT)                                        | `2,012 x 138` OHLC (`dev_yf.npz`, `<=2023-12-29`) |          32.85 |          **1.26** | **26.1x** |          `3.68e-09` |
| `rolling_pca_residuals_fast` (batched CUDA `eigh`, `W=126, K=8`)             | `1,886 x 138` daily returns                       |        8,159.6 |         **571.1** | **14.3x** |          `4.47e-15` |
| `batched_pead_cpcv_gpu` (CUDA drifted cost surface + 20-split CPCV, 5 costs) | `C=192, T=2,012, A=138`, 5 costs, 20 CPCV splits  |              — |         **466.8** | `411 c/s` |   `float32/float64` |

- **Colab Runtime Cleanup:** Verified `delete_session` (`alpha15-dev-sweep`) and `delete_runtime` (`runtimes/run-8bfde9a1c25a-bayn-alpha15-l4`), confirmed `list_runtimes == []`.

---

## 3. Dev-Split Purged CPCV (`n_groups=6, k_test=3 -> 20 splits`, `purge=20`, `embargo=5`) Results (`2016-01-04..2023-12-29`)

Exact baselines replayed from Bayn's `walk-forward-v3.ts` (`Macro V3`) and `noise-area-study-replay.ts` (`B0`) over 2,012 dev sessions (`5 bp` per-side / `10 bp` RT cost convention in `simulate_cost_surface` + `50 bp/yr` short borrow):

- **Dev `Macro V3` @ 5bp:** Sharpe `1.069` | **Dev `B0` @ 5bp:** Sharpe `0.584` | **Dev `50/50 B0 + Macro V3`:** Sharpe `1.048` (`@10bp: 0.479`).

### Suite A: Event-Verification Ablation (Bernard & Thomas 1989 / Novy-Marx 2015)

Across 2,012 dev sessions (`W=126, K=8`), `1,200` blind shocks cleared `|z|>=3.5, rel_vol>=2.5`: **740 (61.7%)** matched an SEC EDGAR earnings filing within the causal window and **460 (38.3%)** were non-earnings spikes.

| Sub-Family (all `equal_dollar_ls`, `boxcar`) | Cands |  PBO @5bp | PBO @10bp | Best Dev Candidate                    | Dev SR (`2 / 5 / 10 / 15 / 25 bp` per-side + borrow) |  CAGR @5bp | MaxDD @5bp | Ann. 1W TO | Pos Splits (`@5/@10`) |    `rB0` / `rMV3` |
| -------------------------------------------- | ----: | --------: | --------: | ------------------------------------- | ---------------------------------------------------- | ---------: | ---------: | ---------: | --------------------: | ----------------: |
| **`non_earnings` (placebo ablation)**        |   192 |     0.750 |     0.550 | `non_earnings\|W63K8\|z3.5\|v2\|H40`  | `+0.163 / +0.080 / -0.058 / -0.196 / -0.472`         |     +0.32% |     29.23% |      11.9x |        `12/20 (8/20)` | `+0.014 / +0.048` |
| **`all` (`ALPHA-12` blind shocks)**          |   192 |     0.050 |     0.000 | `all\|W63K8\|z3.5\|v2.5\|H15`         | `+0.913 / +0.740 / +0.451 / +0.163 / -0.411`         |     +5.99% |     10.42% |      24.0x |       `20/20 (19/20)` | `+0.013 / -0.005` |
| **`edgar_8k202` (8-K Item 2.02 only)**       |   192 |     0.000 |     0.000 | `edgar_8k202\|W63K8\|z3.5\|v2.5\|H15` | `+1.188 / +1.032 / +0.770 / +0.509 / -0.014`         |     +6.59% |      9.73% |      16.7x |       `20/20 (20/20)` | `-0.013 / +0.005` |
| **`edgar_all` (`8-K 2.02 + 10-Q/10-K`)**     |   192 | **0.000** | **0.000** | `edgar_all\|W63K8\|z3.5\|v2.5\|H15`   | **`+1.280 / +1.124 / +0.863 / +0.601 / +0.079`**     | **+7.29%** |  **9.68%** |  **16.8x** |   **`20/20 (20/20)`** | `-0.010 / +0.001` |

**Dev finding:** Non-earnings shocks carried **zero** alpha (`+0.080 @ 5bp`, `PBO = 0.750`). Restricting shocks strictly to causal SEC EDGAR earnings windows lifted dev net Sharpe by **`+0.384`** @ `5 bp` (`+0.412` @ `10 bp`), cut one-way turnover by **`-30%`** (`24.0x -> 16.8x`), and reached `20/20` positive CPCV splits with `PBO = 0.000`.

### Suites B, C, and D: Scoring, Decay, Survivor-Neutral EAP, and Garleanu-Pedersen Control

| Research Suite                                  | Cands |  PBO @5bp | PBO @10bp | Top Dev Candidate                                                       | Dev SR (`2 / 5 / 10 / 15 / 25 bp`)               |  CAGR @5bp | MaxDD @5bp | Ann. 1W TO | Pos Splits (`@5/@10`) |  DSR @5bp |    `rB0` / `rMV3` |
| ----------------------------------------------- | ----: | --------: | --------: | ----------------------------------------------------------------------- | ------------------------------------------------ | ---------: | ---------: | ---------: | --------------------: | --------: | ----------------: |
| Suite B: Scoring & Decay (`W126K8`, EDGAR PEAD) | 1,728 |     0.000 |     0.000 | `edgar_all\|z_vol_scaled\|linear\|z3.5\|v2.5\|H15`                      | `+1.290 / +1.149 / +0.912 / +0.674 / +0.198`     |     +7.54% |      9.44% |      15.5x |       `20/20 (20/20)` |     0.219 | `-0.010 / -0.010` |
| Suite C: Frazzini-Lamont EAP (Survivor-Neutral) |   120 |     0.100 |     0.150 | `EAP\|hybrid\|[0,5]\|sector\|gk=0`                                      | `+1.065 / +0.527 / -0.370 / -1.265 / -3.017`     |     +2.27% |      6.89% |      39.9x |        `19/20 (4/20)` |     0.008 | `+0.013 / +0.047` |
| Suite D1: `W63/W126` EDGAR PEAD Refined         |   432 |     0.050 |     0.000 | `W63K8\|edgar_all\|z_vol_scaled\|linear\|z3.5\|v2.5\|H15`               | `+1.324 / +1.178 / +0.934 / +0.689 / +0.199`     |     +7.75% |      9.24% |      16.0x |       `20/20 (20/20)` |     0.671 | `+0.001 / +0.001` |
| Suite D2: PEAD + EAP + GP Control               |   576 |     0.200 |     0.750 | `W63K8\|edgar_all\|z_vol_scaled\|linear\|eap0.30\|ntb0.005`             | `+1.561 / +1.362 / +1.029 / +0.694 / +0.025`     |     +6.42% |      6.24% |      15.5x |       `20/20 (20/20)` |     0.989 | `-0.001 / +0.018` |
| **Pre-Registered Family: Pure EDGAR PEAD + GP** |   256 | **0.050** | **0.050** | **`W63K8\|edgar_all\|z_vol_scaled\|linear\|z3.5\|v2.5\|H15\|ntb0.005`** | **`+1.338 / +1.195 / +0.958 / +0.719 / +0.241`** | **+8.09%** |     10.01% |      16.0x |   **`20/20 (20/20)`** | **0.781** | `-0.015 / +0.027` |

- **Why EAP Blend Was Rejected on Dev Before Holdout:** Standalone EAP had `39.9x` turnover (`-0.370` SR @ `10 bp`), with dev gains concentrated in 2019–2021 (`2020: +3.07`) and losses in 2016/2018/2022, causing Suite D2's `PBO@10bp` to jump to `0.750`.
- **Pre-Registered Single Dev Winner (`sha256 = 5b99f82281e361afa10483e3f3fa96f66e0a9174be5b12a4d187fc39822a31aa`):**
  `W63K8|edgar_all|z_vol_scaled|linear|z3.5|v2.5|H15|ntb0.005` cleared **9/9 dev gate checks** (`SR@5bp=1.195 >= 1.00`, `SR@10bp=0.958 >= 0.85`, `PBO@5bp=0.050 < 0.25`, `PBO@10bp=0.050 < 0.25`, `DSR@5bp=0.781 > 0`, `|rB0|=0.015 < 0.20`, `|rMV3|=0.027 < 0.20`, `20/20` positive CPCV splits at both `5 bp` and `10 bp`, `7/8` positive dev calendar years `2017–2023`, and `+0.414` dev marginal Sharpe lift on `50/50 B0 + Macro V3`).

---

## 4. Single-Shot Sealed Holdout Evaluation (`2024-01-02..2026-11-25`, 729 Sessions — Galactic Local Only)

Evaluated the **single pre-registered winner ONCE** on the full 2,741-session causal S3 Alpaca SIP + 138/138 SEC EDGAR tape (confirmed exact bitwise parity on dev `2016–2023`: `1.195441` SR @ `5 bp`; flattened `MMC` at close of its final NYSE session `2026-01-13` ahead of its pre-announced `2026-01-14` ticker rename to `MRSH`, where `raw_weight = 0.000000`, `gp_weight = -0.004470`).

### Holdout Multi-Cost Surface (`+ 50 bp/yr` Short Borrow, `20.24x` 1W / `40.48x` RT TO, `31.1 bp/yr` Borrow Drag)

|   Per-Side Cost Tier | Net Sharpe |   CAGR | Max Drawdown | Promotion Gate Target | Status   |
| -------------------: | ---------: | -----: | -----------: | --------------------- | -------- |
|   `2 bp` (`4 bp` RT) |     +0.243 | +1.91% |       17.96% | —                     | —        |
|  `5 bp` (`10 bp` RT) |     +0.119 | +0.68% |       18.95% | `>= 1.10`             | **FAIL** |
| `10 bp` (`20 bp` RT) |     -0.088 | -1.33% |       20.89% | `>= 1.00`             | **FAIL** |
| `15 bp` (`30 bp` RT) |     -0.295 | -3.31% |       22.78% | —                     | —        |
| `25 bp` (`50 bp` RT) |     -0.708 | -7.15% |       28.04% | —                     | —        |

### Holdout Year-by-Year Breakdown & Live Portfolio Attribution

| Year     | Sessions | SR @ 2bp | SR @ 5bp | SR @ 10bp | Return @ 5bp | Return @ 10bp |
| -------- | -------: | -------: | -------: | --------: | -----------: | ------------: |
| **2024** |      252 |   +1.038 |   +0.883 |    +0.624 |       +7.88% |        +5.39% |
| **2025** |      250 |   +0.134 |   +0.024 |    -0.160 |       -0.39% |        -2.45% |
| **2026** |      227 |   -0.536 |   -0.650 |    -0.840 |       -5.09% |        -6.43% |

- **Orthogonality (PASSED):** `corr_vs_b0 = +0.072` (`@10bp: +0.074`), `corr_vs_macro_v3 = +0.053` (`@10bp: +0.054`) — both strictly `< 0.20`.
- **`50/50 B0 + Macro V3` Attribution (FAILED):** Base holdout Sharpe `1.924` (`@10bp: 1.471`) -> `75/25` blend `1.665` (`-0.259` @ `5 bp`) and `1.185` (`-0.286` @ `10 bp`); additive `+25%` overlay `-0.166` @ `5 bp` / `-0.197` @ `10 bp`.
- **Verdict:** **`NO_PROMOTION`** (zero second looks or cherry-picking on sealed holdout).

---

## 5. Forensic Root-Cause Postmortem & Implications for Future Research

Book diagnostics from the single sealed holdout run exposed a critical structural defect alongside post-2024 alpha decay:

1. **Unconditional L1 No-Trade-Band Zombie-Dust Trap on Sparse Event Books (`avg_positions = 131.3 / 138`, `avg_gross = 1.243x` vs target `1.000x`):**
   - Applying `garleanu_pedersen_rebalance(..., no_trade_band=0.005)` unconditionally to a sparse event-driven portfolio (`4–8` active PEAD stocks out of `138`) prevented full liquidation whenever `aim_t == 0` and `|w_{t-1}| <= 0.005`.
   - Over the 10.9-year continuous causal replay, stale sub-`0.5%` residual positions accumulated across `131 / 138` stocks (adding `~0.50x` gross exposure of multi-year zombie dust by 2025–2026, confirmed by `MMC` still holding `gp = -0.004470` when `raw = 0.000000` on `2026-01-13`!).
   - We immediately added `exit_zero_targets: bool = False` (plus unit + causality tests in `test_edgar_pead.py`) to `blend_and_rebalance_weights` so future studies can force immediate liquidation on `aim_t == 0` without altering `ALPHA-15`'s frozen sealed holdout record.
2. **2025–2026 Daily-Close PEAD Regime Compression:**
   - Even accounting for zombie dust, `2024` delivered `+0.883` SR @ `5 bp` (`+1.038` @ `2 bp`), before decaying in `2025` (`+0.024`) and turning negative in `2026` (`-0.650`), while turnover rose from `16.0x` (dev) to `20.2x` (holdout) due to higher single-stock earnings dispersion.
3. **Implied Next Research Frontier (`ALPHA-16+`):**
   - Always enforce `exit_zero_targets=True` (or fixed per-slot trade tickets with zero daily re-sizing of active legs) on sparse event portfolios so turnover stays `< 10x/yr` and zero stale dust persists.
   - Do not rely on daily-close entry/exit for EAP (`39.9x` turnover) or re-tuned daily OHLCV PEAD variants on the already-inspected 2024–2026 SP100 tape without fresh orthogonal data (e.g., actual analyst consensus SUE / options-implied earnings move / intraday post-open drift with real SIP NBBO quotes).
