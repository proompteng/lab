---
name: bayn-quant-research
description: Institutional SOTA quantitative alpha research methodology, research taste, and big-GPU execution discipline for Bayn US equity and ETF compounding sleeves.
metadata:
  risk: high
  domain: quantitative-finance
  date_added: '2026-11-29'
---

# Bayn SOTA Quantitative Alpha Research

Design, train, falsify, and compound institutional-grade, zero-crypto US equity and ETF alpha sleeves that strictly raise Bayn portfolio log-growth alongside `B0` + `Macro V3` under `MetaAllocator` (CPPI drawdown floor + two-tier water-filling + `SHY` residual carry + Page-CUSUM).

## 1. Non-Negotiable Compute Policy (Big GPUs First — Never Fall Back to CPU!)

1. **No CPU Fallbacks for Research Training or Large Sweeps.** Do not silently run a deep learning model, nonlinear cross-sectional search, or bootstrap stress battery on CPU and call it a GPU run. If a requested GPU tier is unavailable, route to the next real GPU tier (never CPU).
2. **Big-GPU Compute Fabric (Google Colab Primary; Local `turin` Shared Secondary):**
   - **PRIMARY — Google Colab Pro+ / Ultra (`3,000+` Compute Units, `COLAB_MAX_CONCURRENT_RUNTIMES=10`):** Always call `bayn_research.playground.colab_runner` with `accelerator="auto"` (dynamically ranking all live `eligible: true` GPU specs in descending power order: `H100 -> G4 (96 GB Blackwell) -> A100 -> L4 -> T4`, preferring `SHAPE_HIGHMEM` before `SHAPE_STANDARD`) with `CHUNK_BYTES = 180 * 1024` (Google Colab upstream `execute_code` rejects raw chunks `>= 786 KiB`) and `lease_minutes=60`. Keep ONE persistent Colab GPU runtime saturated for real multi-minute deep training, transformer inference, convex ADMM optimization, and `20,000`-draw stationary block-bootstraps before tearing it down inside `try/finally` (`runtimes_after_cleanup == []`). Never churn `create_runtime`/`delete_runtime` for sub-second toy matrix calls.
   - **SECONDARY (SHARED VRAM — VERIFY FREE MEMORY FIRST) — Galactic `turin` GPU:** `turin` has **one physical `96 GB NVIDIA RTX PRO 6000 Blackwell` GPU** exposed via NVIDIA time-slicing as `8` shared replicas (`argocd/applications/nvidia-gpu-operator/turin-nvidia-device-plugin.yaml`), and live serving workloads (`flamingo`) can consume up to ~90% of its VRAM. Requesting `nvidia.com/gpu: "1"` on `turin` does **not** reserve an isolated `96 GB` device. Always verify available free VRAM (`nvidia-smi` / `torch.cuda.mem_get_info()`) before running local GPU workloads, cap VRAM usage well below free headroom so serving workloads are never OOM-killed, and route all large-VRAM or multi-seed training to dedicated **Google Colab `H100` / `G4` / `A100 SHAPE_HIGHMEM`** runtimes!
3. **Never Burn Compute on Theater.** Every GPU minute must compute economically grounded training, out-of-sample walk-forward ensembles, transaction-cost-aware convex optimization, or finite-sample statistical disconfirmation (CPCV, Politis-Romano stationary block-bootstrap, White Reality Check, Hansen SPA).

## 2. Institutional Quantitative Research Taste (2024–2026 SOTA Foundations)

Do not mine a linear factor zoo or run one-variable univariate sorts. Synthesize modern empirical asset pricing and differentiable control:

1. **No-Arbitrage Deep Pricing Kernels (`SDF-GAN`, Chen-Pelger-Zhu, _Management Science_ 2024):**
   - Enforce the fundamental no-arbitrage pricing equation $E_t[M_{t+1} R^e_{t+1,i}] = 0$ directly in the loss.
   - Combine a recurrent macro-state encoder (extracting latent economic regimes from `SPY`, `TLT`, `HYG`, `IEF`, `VIX`/realized vol, credit/rate spreads, and cross-sectional dispersion) with a cross-sectional firm-characteristic network and an adversarial test-asset generator that searches for the hardest-to-price mispricings.
2. **High-Dimensional Nonlinear Interactions with Complexity Discipline (Gu-Kelly-Xiu _RFS_ 2020; Kelly-Malamud-Zhou _Virtue of Complexity_, _JF_ 2024):**
   - Individual stock returns have extreme noise (`R^2 ~ 0.3–1.0%` monthly). Treat in-sample `R^2 > 10%` as an immediate overfitting alarm.
   - Use strongly regularized ensembles (weight decay, dropout, multi-seed averaging, shrinkage) across nonlinear cross-sectional interactions rather than unregularized deep nets or hand-crafted linear ratios.
3. **End-to-End Differentiable Net-of-Cost Portfolio Optimization (`DL-Sharpe` / Log-Growth Kelly + Gârleanu-Pedersen _JF_ 2013 + Boyd Multi-Period Convex MPC):**
   - Classic predict-then-optimize destroys alpha through `50–100x/yr` turnover (proven live in `ALPHA-29`: `+0.653` gross / `|rho|<0.012` killed to `-0.648 @ 5bp` by `76.4x/yr` turnover).
   - Differentiate **directly through net-of-cost Kelly log-growth or Sharpe with exact $L_1$ transaction-cost friction**:
     $$\mathcal{L}_{\text{Kelly}} = -\frac{1}{T}\sum_{t=1}^T \log\!\left(1 + w_t^\top r_t - c_{\text{tc}}\|w_t - w_{t-1}\|_1 - c_{\text{borrow}}\|\min(w_t,0)\|_1\right)$$
   - Pair with exact GPU-batched ADMM / proximal projection enforcing dollar neutrality (`1'w = 0`), sector neutrality (`S'w = 0`), causal market-beta neutrality (`beta'w = 0`), gross `<= 1.0`, and `<= 10%` diagonal variance share per name, plus Gârleanu-Pedersen partial trading toward an aim portfolio so trades fire only when marginal alpha exceeds `10–20 bp`.
4. **Market-Guided Cross-Sectional Transformers & Latent Factor Models (`MASTER`, AAAI 2024; `FactorVAE`):**
   - Alternate intra-stock temporal attention (capturing idiosyncratic dynamics) with inter-stock cross-sectional attention (capturing momentary cross-firm co-movement), gated dynamically by macro/market regime states.
5. **Full-Corpus Financial NLP Embeddings + Economic-Link Graph Neural Networks (ModernBERT / DeBERTa-v3 / FinBERT + Hoberg-Phillips TNIC / Supply-Chain GAT):**
   - Replace bag-of-words cosine with full-section dense contextual embeddings across all `5,955` historical SEC 10-K/10-Q filings (Item 1, Item 1A Risk Factors, Item 7 MD&A).
   - Measure year-over-year and quarter-over-quarter semantic displacement vectors (modernized _Lazy Prices_, Cohen-Malloy-Nguyen _JF_ 2020), propagate textual shocks across dynamic TNIC / customer-supplier graphs via Graph Attention Networks (GAT), and fuse with point-in-time XBRL earnings surprises (`SUE`), sequential `ROA`, Novy-Marx gross profitability (`GP/A`), and Sloan accruals — directly compounding our `+0.711 @ 5bp` / `PBO 0.133` / `|rho|<0.04` `ALPHA-18B-FORMAL` leader.
6. **Multi-Scale Intraday Path Signatures & PatchTST to Low-Turnover Daily/Weekly Decisions:**
   - Extract rich 5-minute SIP microstructure state (depth-2/3 Lévy areas, opening/closing imbalance, VPIN toxicity, continuous-vs-jump realized variance) using GPU/Triton kernels, but project into **low-turnover (`R5`/`R10`/deadband)** portfolio aims so intraday information survives `5–15 bp` costs.
7. **Purged/Embargoed Validation, Meta-Labeling, and Evolutionary Trajectory Compounding (López de Prado _AFML_; Microsoft `RD-Agent(Q)` NeurIPS 2025; `QuantaAlpha` 2026):**
   - Treat backtests strictly as **disconfirmation tools**.
   - Decouple signal direction from sizing/abstention via **meta-labeling** (abstain or cut gross during adverse regimes).
   - Compound across trajectories: inspect prior falsified families in `bayn-playground context` and `bayn-db` `research_experiments` before designing the next experiment; fix the specific failure mode (e.g., turnover trap, low sleeve volatility, missing factor neutralization) rather than repeating dead hypotheses.

## 3. Hard Bayn Guardrails & Known Data Pitfalls

- **Zero Crypto:** Permanently out of scope. Trade ONLY liquid US equities and ETFs inside `TradingScope.lean`.
- **Dev-Only Cutoff (`<= 2023-12-29`):** Never read or export anything from sealed holdout (`>= 2024-01-02`, `2026-11-27-sip-multiyear`). Sealed looks must remain `0`.
- **Known Data Traps (Mandatory Fixes):**
  - `RTX` quote gap (`2020-03-31` to `2020-04-06` Raytheon/UTC merger): always run `bayn-playground evaluate --defer-unquoted` and preserve exact deferral semantics.
  - `SNOW` pre-IPO ticker reuse: filter `27,918` pre-IPO `SNOW` 5m SIP bars strictly before `2020-09-16` before computing features or execution marks.
  - Strictly gate SEC EDGAR/XBRL signals by `filed` timestamp + 1 session execution lag (zero restatement lookahead).
- **Mandatory Formal Promotion Gates (NEVER Weaken):**
  - Net dev Sharpe `>= 1.10 @ 5 bp` and `>= 0.90 @ 10 bp` (with `50 bp/yr` calendar-day short borrow).
  - `CPCV PBO <= 0.25` (20-fold purged/embargoed) and `DSR >= 0.95`.
  - Orthogonality: `|rho_B0| < 0.20` and `|rho_MacroV3| < 0.20`.
  - Stress robustness: clean `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `100%` executable `phase_average`, bitwise identical causal prefix under fresh rebuilds, plus GPU `20,000`-draw Politis-Romano stationary block-bootstrap & Hansen SPA p-values.
  - Formal portfolio lift: pass both `services/bayn/tools/run-recursive-discovery.ts` (`e-BH`) AND positive marginal log-growth in `services/bayn/tools/run-meta-allocator-shadow.ts` alongside `B0 + Macro V3`.
  - Keep `services/bayn/research/src/bayn_research/playground/` read-only during experiment PRs to avoid merge conflicts. Never alter `authority_state` (`OBSERVE`) or capital grants.

## 4. Mandatory 4-Layer Compounding Output (Every Run)

1. **Git Codebase (`services/bayn/research/`):** Clean PyTorch/Triton GPU kernels (`kernels/`), reusable models (`models/`), self-contained per-study Python subpackages (`src/bayn_research/studies/<study-id>/`), canonical per-study artifacts (`experiments/studies/<study-id>/{preregistration.json,receipt.json,report.md,ontology-delta.json}` + appended `experiments/ledger.jsonl`), and regression unit tests (`tests/`).
2. **Object Storage (`s3://agents-artifacts/`):** Upload canonical receipts, formal evidence, GPU checkpoints, and benchmark logs with verified SHA-256 readback.
3. **Structured Experiment Ledger (`bayn-db` `public.research_experiments`):** Record verdict, cost surface, PBO/DSR, correlations, compute target, and S3 URIs (via `record_research_experiment` MCP when configured).
4. **Memory & Ontology:** Persist durable scientific takeaways (`agents_memory` namespace `bayn-research`) and validated `auto_ontology` deltas so the next wave builds strictly on proven mechanism knowledge.
