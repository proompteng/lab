# Bayn Intraday Alpha v4 (`bayn.intraday-alpha-policy.v4`)

Two-sleeve, flat-overnight intraday equity strategy combining **Index Noise Area Momentum** on `QQQ`/`SMH` with **Afternoon Multi-Horizon Cross-Sectional Reversal** on 17 single-name equities, operating entirely inside Account #1's existing `$40,000` per-symbol / `$180,000` gross / `10 bp` entry-collar sandbox risk policy and existing 22-symbol `torghut-core-equity-v3` IEX stream.

## Architecture

1. **Sleeve 1 — Index Noise Area Momentum (`QQQ`, `SMH`)**
   - Evaluated on the 30-minute regular-session checkpoint grid (`10:00..15:00 ET`, `pureEtfCheckpointMinutes`).
   - Uses 14-session causal same-clock bands at **`1.2×`** (`noiseAreaBands(open, prevClose, avgSwing, 1.2)`) with VWAP confirmation (`close > upperBand && close > vwap` long; `close < lowerBand && close < vwap` short).
   - Inverse-`atr14Ratio` water-filled sizing up to **`0.60×` sleeve gross** (`<= 0.35×` per ETF), fill-anchored `1.5× ATR14` protective stop (`150–600 bp`), `1500 bp` target, **`OppositeBandExit`** on 30m checkpoints, flatten 5 minutes before close (`15:55 ET`).

2. **Sleeve 2 — Afternoon Multi-Horizon Cross-Sectional Reversal (`17` Single-Name Equities)**
   - Universe: `AAPL, AMD, AMZN, AVGO, COHR, GOOGL, INTC, LITE, META, MRVL, MSFT, MU, NFLX, NVDA, SNDK, TSLA, WDC` (excludes `SPY`, `CRDO`, `IWM`, `QQQ`, `SMH`).
   - Full `390`-minute regular sessions only (skips early-close half-days). Entry window `13:30–13:35 ET` (`completedMinuteFromOpen ∈ [239, 244]`), exit at `15:55 ET` (`flattenMinuteFromOpen: 385`), flat overnight.
   - Strictly causal ATR14-normalized composite extension score:
     $$S_i = -\left(0.4 \cdot \frac{C_i/\text{prevClose}_i - 1}{\text{ATR14}_i} + 0.3 \cdot \frac{C_i/\text{prev2Close}_i - 1}{\sqrt{2}\cdot \text{ATR14}_i} + 0.3 \cdot \frac{C_i/\text{open}_i - 1}{\text{ATR14}_i}\right)$$
   - Selects up to `3` matched dollar-neutral pairs (`3L + 3S = 6` legs, zero unbalanced single-leg fallback), water-filled inverse-`atr14Ratio` weighted to **`0.49×` long + `0.49×` short = `0.98×` gross** (`<= 1.00×` per-cycle target-planner bound, `<= 0.35×` per symbol), `500 bp` protective stop, `800 bp` target, `10 bp` bar-close-anchored entry collar.

## 5-Year Empirical Validation (`2022-01-03` – `2026-12-18`, `1,246` Sessions)

Evaluated on split-adjusted Consolidated SIP 5-minute RTH bars (`2,324,182` bars) with exact `trailing-baseline.ts` `atr14Ratio`, whole-share `$93,000` sizing, exact `10 bp` entry-collar fill gating, and `OppositeBandExit`:

| Split / Cost Tier                               |  Ann. Return | Ann. Sharpe | Max Drawdown | Fill Rate (`S1 / S2`) |
| ----------------------------------------------- | -----------: | ----------: | -----------: | --------------------: |
| **DEV (`2022–2024`, 739d) @ 2 bp RT**           |     `+24.3%` | **`+3.63`** |            — |       `99.9% / 99.4%` |
| **Sealed OOS (`2025–2026`, 493d) @ 1 bp RT**    | **`+32.2%`** | **`+3.54`** |            — |       `99.9% / 99.4%` |
| **Sealed OOS (`2025–2026`, 493d) @ 2 bp RT**    | **`+29.1%`** | **`+3.20`** |  **`-6.4%`** |       `99.9% / 99.4%` |
| **Sealed OOS (`2025–2026`, 493d) @ 4 bp RT**    |            — | **`+2.51`** |            — |       `99.9% / 99.4%` |
| **Full 5-Year (`2022–2026`, 1,225d) @ 2 bp RT** | **`+26.2%`** | **`+3.38`** |  **`-6.4%`** |       `99.9% / 99.4%` |

- **All 5 calendar years positive** (`2022`, `2023`, `2024`, `2025`, `2026`), **17/18 individual names positive** on the reversal sleeve, **`+0.0065` 5-year correlation** between Sleeve 1 and Sleeve 2, and **zero delay collapse** even at a `+10 minute` entry delay (`13:40 ET`, 5Y Sharpe `+3.00`, OOS Sharpe `+2.68`).
- **10,000-draw stationary block bootstrap (10-day blocks):** 5-year `2 bp RT` `P(SR > 0) = 100.00%`; `4 bp RT` `P(SR > 0) = 100.00%`; sealed OOS `2025–2026` `2 bp RT` `P(SR > 0) = 99.98%`.
- **Independent ClickHouse IEX live tape parity (`signal.intraday_bars_1m_v2`, `2026-08..12`, 95 sessions, 15 live IEX equities):** `+23.3%` annualized, Sharpe **`+2.53`** at `2 bp RT` (`+16.2%`, Sharpe **`+1.76`** at `4 bp RT`).

## Cutover Boundary

This change registers `bayn.intraday-alpha-policy.v4` (`ResearchStrategyEngine.IntradayAlphaV4`) across signal extraction, trailing-baseline acquisition, exit planning, target verification, startup validation, and forward-performance attribution without altering live `bayn.jev.protocol.v50` authority or requiring any database migration or risk-policy expansion. Activating `v4` in `PAPER` requires a separate reviewed deployment & sealed activation mandate once verified in `OBSERVE`.
