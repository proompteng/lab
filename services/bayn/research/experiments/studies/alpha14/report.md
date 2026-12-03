# ALPHA-14: causal multi-horizon ML and 24/7 crypto

**Verdict: NO_PROMOTION.** This is the fixed-grid Galactic CPU development diagnostic. Colab never accepted a GPU runtime. No sealed market data was opened, no market data was sent to Colab, and no production strategy was compiled.

## Prior evidence and live cost calibration

The checked-in [ledger](../ledger.jsonl) at study registration contained ALPHA-5A, ALPHA-5B and ALPHA-6 through ALPHA-8, not ALPHA-9 through ALPHA-13. It records the false diversification from F4-correlated trend, the weakness of the mixed survivor stock/ETF book, and the negative intraday VWAP fades. The operator's ALPHA-12/13 constraints also ruled out the unhedged survivor-vs-ETF comparison and short-horizon standalone stock reversal. The [SP100 clean-factors study](../../../../../docs/bayn/evidence/2026-11-27-10yr-sp100-clean-factors/README.md) confirms that the retrospective stock roster omits historical delistings. Both sides of a stock trial use the same 137-stock roster; ETF trials are separate. This removes the cross-universe hedge bias, not survivorship bias from the archive. The [prior crypto study](../../../../../docs/bayn/evidence/2026-11-27-3yr-crypto-24x7-trend/README.md) did not promote and already used parts of this tape. ALPHA-14 uses slower 42/84-day momentum with a different drawdown haircut and harder turnover limit, not a claim of prospective independence.

Auto Ontology MCP returned `ready: true`, a compiled semantic layer and a catalog for `agents` and `bayn`. `list_custom_analyses` returned Bayn's daily fill slippage, daily order churn and session fill fee drag definitions. `search_terms` returned one glossary term each for `slippage` and `churn`, and none for `macro` or `bayn`. The account-scoped `check_answerable` probes returned coverage 0. All three `ask_question` calls returned `upstream_timeout`: the UTC aggregate request, the New York session-date rollup for October 29 to November 27, 2026, and a last-session slippage-only retry. There were no result rows to verify, so observed live bps, sample size and replacement rate are **unavailable**, not zero.

[Migration 0230](../../../../../services/bayn/migrations/0230_execution_quality_audit_views.ts) counts distinct broker orders at their latest retained status and does not count actual replacements. [Migration 0231](../../../../../services/bayn/migrations/0231_execution_quality_benchmark_notional.ts) adds exact numerators and denominators, so the valid across-row adverse reference rollup is `10000 * sum(reference_slippage_micros) / nullif(sum(reference_benchmark_notional_micros), 0)`. Do not weight grouped rates by executed notional or use cancellation counts as replacement counts. No live calibration was substituted. The primary floors remain the requested **25 bp crypto / 10 bp ETF or stock per side**, plus **50 bp/year** on outstanding stock or ETF shorts. Other fee levels are sensitivities, not nomination costs.

## Inputs and compute

| Input                                 | Admitted dates           | Shape           |          Observed bars |
| ------------------------------------- | ------------------------ | --------------- | ---------------------: |
| Alpaca crypto daily 10-symbol archive | 2022-01-01 to 2023-12-29 | 728 × 10 × 6    |                  6,374 |
| Alpaca SIP SP100 daily archive        | 2016-01-04 to 2023-12-29 | 2,012 × 164 × 6 |                328,630 |
| Frozen B0 and Macro V3                | 2016-01-04 to 2023-12-29 | 2,012 × 2       | 2,012 matched sessions |

The source manifest and tape digests are pinned in the [input preparer](../../scripts/alpha14-inputs.ts) and the existing Bayn archive receipts it imports. The preparer checked B0 train and validation replay parity at 2 and 5 bp round trip against Wave 6A. Attribution uses the registered B0 replay at 10 bp round trip and the Macro V3 cash replay at 5 bp per side, matched by date. These are historical replays, not paper or live fills. The crypto correlation sample compounds all intervening UTC dates, including weekends, into each observed XNYS date; UTC daily marks and New York close marks do not share an intraday cutoff.

Colab listed L4 and T4 as eligible. L4 standard, T4 standard and T4 high-memory provisioning each returned `Precondition check failed.` No runtime or session was created. The final runtime list was empty; there was no session or runtime to delete. GPU model, CUDA run time and VRAM usage are unavailable. Locally, the Triton Garman-Klass kernel compiled to CUDA cubins for both L4 (sm_89) and T4 (sm_75) after removing invalid annotations from the JIT entry point. That is compile evidence, not on-device parity or throughput.

CPU run: Galactic ARM64, PyTorch `2.15.0+cu132`, two PyTorch threads, 698.265 s. Registered [source revision](https://github.com/proompteng/lab/commit/a26b9076f77ba64a6e4b193a1ce1f76dc9b2523b).
Dev tensor SHA-256: `673265ff047eb492d8332bc40dcd3661404ccfced84e4cab6d2aded15dacd9b7`. Reviewed ledger/catalog digest: `279e5fa31f0c294daa85620aba54f0779989886d4bb8e4b21712d7b9c9578185`.
The [development receipt](../receipts/alpha14-development-cpu.json) contains every fold and cost result. The [CPU model artifact](../receipts/alpha14-models-cpu.json) contains only last-refit scaler and model parameters, not prices, individual predictions or open positions. These are rejected diagnostic fits, not deployable models.

## Registered development study

- **14A:** Eight long-only spot candidates. Choose positive risk-scaled momentum over 42 or 84 days; review weekly with top two or four coins. Allocate to 12% or 20% annualized risk with a cash reserve. Daily 42-day high-water haircuts use the fixed 12% (two coins) or 20% (four coins) drawdown limits. The 12× annualized cap counts all traded notional and throttles exits as well as entries. Cash earns zero; neither staking yield nor futures carry is modeled. The first 84 days burn in signals.
- **14B:** Eight trials: stock-only and ETF-only, each with ridge and an eight-unit residual-gated network at two fixed regularization and turnover settings. Fit every 63 sessions using all mature labels after a minimum of 60 fit sessions. Forecast 5, 10 and 20 session next-open to horizon-close returns divided by trailing volatility. Rank the four vol-scaled momentum windows, GK5/GK60, VWAP/ATR, lagged PCA(8) residual and prior-ADV20 volume shock within each book. Take the mean forecast across horizons. Five-session paired-tail targets use [Gârleanu–Pedersen partial adjustment](https://www.nber.org/system/files/working_papers/w15205/w15205.pdf) and a trailing 7% volatility cap. The 315-session seed is not scored.
- **Simulation and splits:** Use a one-session signal-to-open lag, fractional shares, marked positions, actual notional costs, and calendar-day short borrow. No missing bar can execute; unquoted inventory carries its last mark until the next quote. This is not a capacity, spread, short-locate or executable-fill model. Use six chronological groups, two test groups per split, a 20-session purge and a five-session embargo (15 splits). 14B restricts each fit to the fold's training rows and already-mature labels. Trailing raw features can use observed past bars; scaler and training labels cannot use test rows. PBO ranks each train winner on its fold's test returns. DSR uses the chronological path and counts all 16 new configurations, with within-track dispersion. It is not adjusted for serial dependence or prior-study selection.

| Track | Scored dev observation dates |  Days | Primary one-way fee | Ranked CPCV splits |   PBO | Dev nominee |
| ----- | ---------------------------- | ----: | ------------------: | -----------------: | ----: | ----------- |
| 14A   | 2022-03-26 to 2023-12-29     |   644 |               25 bp |              15/15 | 0.533 | None        |
| 14B   | 2017-04-04 to 2023-12-29     | 1,697 |               10 bp |              15/15 | 0.533 | None        |

PBO was 8/15 on both tracks, above the required <0.25. Crypto's best configuration earned 0.389 Sharpe at 25 bp
with only 5.39× annualized traded notional and low correlation to both baselines, but DSR was 0.357. Every 14B
configuration lost money at the 10 bp floor plus borrow. All four ETF trials also breached the 0.20 Macro V3
correlation veto. Lower fees or ranking a different diagnostic do not change the development decision.

### All candidates at the primary fee

| Trial         | Sharpe |   CAGR |  MaxDD | Traded NAV/yr |   DSR |    ρ B0 | ρ Macro V3 | XNYS pairs | Median fold test Sharpe | Vetoes                     |
| ------------- | -----: | -----: | -----: | ------------: | ----: | ------: | ---------: | ---------: | ----------------------: | -------------------------- |
| C42-2-12      |  0.389 |  1.99% |  8.32% |         5.39× | 0.357 | -0.0131 |     0.1097 |        443 |                   0.368 | PBO, DSR                   |
| C42-2-20      |  0.203 |  1.40% | 14.61% |         6.80× | 0.270 | -0.0042 |     0.1116 |        443 |                  -0.409 | PBO, DSR                   |
| C42-4-12      |  0.192 |  0.92% |  9.85% |         4.66× | 0.265 | -0.0110 |     0.1140 |        443 |                  -0.396 | PBO, DSR                   |
| C42-4-20      |  0.158 |  1.02% | 16.76% |         6.34× | 0.251 | -0.0056 |     0.1234 |        443 |                  -0.633 | PBO, DSR                   |
| C84-2-12      | -0.329 | -1.57% |  7.32% |         4.65× | 0.092 | -0.0085 |     0.1400 |        443 |                  -0.502 | PBO, DSR, Sharpe           |
| C84-2-20      | -0.524 | -3.87% | 11.71% |         6.23× | 0.055 |  0.0050 |     0.1418 |        443 |                  -0.631 | PBO, DSR, Sharpe           |
| C84-4-12      | -0.454 | -2.27% |  9.66% |         4.01× | 0.066 | -0.0002 |     0.1434 |        443 |                  -0.531 | PBO, DSR, Sharpe           |
| C84-4-20      | -0.436 | -3.65% | 15.25% |         5.78× | 0.069 |  0.0055 |     0.1504 |        443 |                  -0.501 | PBO, DSR, Sharpe           |
| stock-ridge-0 | -0.431 | -2.43% | 17.15% |        14.99× | 0.019 | -0.0125 |     0.1787 |      1,697 |                  -0.679 | PBO, DSR, Sharpe           |
| stock-ridge-1 | -0.334 | -1.81% | 14.81% |         9.27× | 0.035 | -0.0203 |     0.1826 |      1,697 |                  -0.560 | PBO, DSR, Sharpe           |
| stock-gated-0 | -0.453 | -2.41% | 18.17% |        15.69× | 0.017 | -0.0245 |     0.1871 |      1,697 |                  -0.563 | PBO, DSR, Sharpe           |
| stock-gated-1 | -0.475 | -2.26% | 16.98% |         9.68× | 0.014 | -0.0178 |     0.1956 |      1,697 |                  -0.646 | PBO, DSR, Sharpe           |
| etf-ridge-0   | -0.107 | -0.74% | 14.31% |        14.58× | 0.116 | -0.0270 |     0.3165 |      1,697 |                  -0.170 | PBO, DSR, Macro V3, Sharpe |
| etf-ridge-1   | -0.024 | -0.25% | 12.16% |         8.99× | 0.164 | -0.0250 |     0.3373 |      1,697 |                  -0.061 | PBO, DSR, Macro V3, Sharpe |
| etf-gated-0   | -0.132 | -0.88% | 14.50% |        14.67× | 0.104 | -0.0314 |     0.3055 |      1,697 |                  -0.202 | PBO, DSR, Macro V3, Sharpe |
| etf-gated-1   | -0.020 | -0.22% | 12.38% |         9.13× | 0.166 | -0.0177 |     0.3053 |      1,697 |                  -0.046 | PBO, DSR, Macro V3, Sharpe |

### Fee sensitivity

Net annualized Sharpe for the highest-primary-Sharpe row of each track. All other candidates' drawdown, borrow drag, turnover, stale inventory counts and fee tiers are in the development receipt.

| Track and diagnostic |  2 bp |  5 bp |  10 bp |  15 bp |  25 bp | 35 bp | 50 bp |
| -------------------- | ----: | ----: | -----: | -----: | -----: | ----: | ----: |
| 14A C42-2-12         |   n/a |   n/a |    n/a |  0.488 |  0.389 | 0.290 | 0.141 |
| 14B etf-gated-1      | 0.129 | 0.073 | -0.020 | -0.113 | -0.299 |   n/a |   n/a |

### Purged CPCV winner ranks

Groups are zero-indexed. Relative ranks below 0.5 count toward PBO. Candidate-level train/test Sharpes are available for every split in the receipt.

| Test groups | 14A train winner | 14A test rank | 14B train winner | 14B test rank |
| ----------- | ---------------- | ------------: | ---------------- | ------------: |
| 0+1         | C42-2-12         |         0.333 | stock-ridge-1    |         0.333 |
| 0+2         | C42-4-20         |         0.444 | stock-ridge-1    |         0.111 |
| 0+3         | C42-2-12         |         0.333 | stock-ridge-0    |         0.111 |
| 0+4         | C42-2-12         |         0.556 | stock-ridge-1    |         0.222 |
| 0+5         | C42-2-12         |         0.667 | stock-ridge-0    |         0.444 |
| 1+2         | C42-4-20         |         0.556 | etf-ridge-1      |         0.889 |
| 1+3         | C42-2-12         |         0.333 | etf-ridge-1      |         0.778 |
| 1+4         | C42-2-12         |         0.444 | etf-gated-1      |         0.778 |
| 1+5         | C42-2-12         |         0.667 | etf-gated-1      |         0.444 |
| 2+3         | C42-4-20         |         0.111 | etf-gated-1      |         0.889 |
| 2+4         | C42-4-20         |         0.556 | etf-ridge-1      |         0.778 |
| 2+5         | C84-2-12         |         0.222 | etf-ridge-1      |         0.333 |
| 3+4         | C42-2-12         |         0.444 | etf-ridge-1      |         0.889 |
| 3+5         | C42-4-12         |         0.556 | etf-gated-1      |         0.889 |
| 4+5         | C42-2-12         |         0.556 | etf-gated-0      |         0.444 |

## Sealed evaluation

| Track          | Frozen candidate | 2024-01-02 to 2026-11-25 |
| -------------- | ---------------- | ------------------------ |
| 14A crypto     | None             | Not run                  |
| 14B equity/ETF | None             | Not run                  |

The operator's reference at 5 bp is +11.32% CAGR, 1.924 Sharpe, 2.40% MaxDD, and 4.73 Calmar for the 50% Macro V3 / 50% Frozen B0 mix; the 100% Macro V3 / 50% Frozen B0 comparison is +17.35%, 2.112, 4.18%, and 4.15, respectively. These are supplied baseline figures, not recalculations from the closed interval. No standalone holdout metrics, paired Sharpe lift or holdout cost surface were measured.

The sealed evaluator needs a verified CUDA development receipt and one qualifying candidate per track at most. The standalone gate is Sharpe ≥ 0.80 and both absolute correlations < 0.20. The alternative is to fund a fixed 10% sleeve from the 50/50 mix and add ≥ 0.15 to paired Sharpe without increasing MaxDD; for crypto the MaxDD check also marks weekends. None of these gates was exercised on sealed data.
