# Bayn Intraday Alpha v4 (`bayn.intraday-alpha-policy.v4`)

**Status:** Dormant registration (`NO_PROMOTION`, exploratory bar-level research — not prospectively pristine evidence).

Two-sleeve, flat-overnight intraday equity strategy combining **Index Noise Area Momentum** on `QQQ`/`SMH` with **Afternoon Multi-Horizon Cross-Sectional Reversal** on 17 single-name equities, designed to operate inside Account #1's existing `$40,000` per-symbol / `$180,000` gross / `10 bp` entry-collar sandbox risk policy and existing 22-symbol `torghut-core-equity-v3` IEX stream.

## Architecture

1. **Sleeve 1 — Index Noise Area Momentum (`QQQ`, `SMH`)**
   - Evaluated on the 30-minute regular-session checkpoint grid (`10:00..15:00 ET`, `pureEtfCheckpointMinutes`).
   - Requires the actual `09:30 ET` opening bar (`bar.eventAt === sessionOpenMs`) and strictly positive `avgSwing > 0`.
   - Uses 14-session causal same-clock bands at **`1.2×`** (`noiseAreaBands(open, prevClose, avgSwing, 1.2)`) with VWAP confirmation (`close > upperBand && close > vwap` long; `close < lowerBand && close < vwap` short).
   - Inverse-`atr14Ratio` water-filled sizing up to **`0.60×` sleeve gross** (`<= 0.35×` per ETF), fill-anchored `1.5× ATR14` protective stop (`150–600 bp`), `1500 bp` target, **`OppositeBandExit`** on 30m checkpoints, flatten 5 minutes before close (`15:55 ET`).

2. **Sleeve 2 — Afternoon Multi-Horizon Cross-Sectional Reversal (`17` Single-Name Equities)**
   - Universe: `AAPL, AMD, AMZN, AVGO, COHR, GOOGL, INTC, LITE, META, MRVL, MSFT, MU, NFLX, NVDA, SNDK, TSLA, WDC` (excludes `SPY`, `CRDO`, `IWM`, `QQQ`, `SMH`).
   - Full `390`-minute regular sessions only (skips early-close half-days). Entry window `13:30–13:35 ET` (`completedMinuteFromOpen ∈ [239, 244]`), exit at `15:55 ET` (`flattenMinuteFromOpen: 385`), flat overnight.
   - Requires the actual `09:30 ET` opening bar (`bar.eventAt === sessionOpenMs`) and strictly causal `prevClose`, `prev2Close`, and `atr14Ratio` from the prior-session baseline.
   - Strictly causal ATR14-normalized composite extension score:
     $$S_i = -\left(0.4 \cdot \frac{C_i/\text{prevClose}_i - 1}{\text{ATR14}_i} + 0.3 \cdot \frac{C_i/\text{prev2Close}_i - 1}{\sqrt{2}\cdot \text{ATR14}_i} + 0.3 \cdot \frac{C_i/\text{open}_i - 1}{\text{ATR14}_i}\right)$$
   - Selects up to `3` matched dollar-neutral pairs (`3L + 3S = 6` legs, zero unbalanced single-leg fallback), water-filled inverse-`atr14Ratio` weighted to **`0.49×` long + `0.49×` short = `0.98×` gross** (`<= 1.00×` per-cycle target-planner bound, `<= 0.35×` per symbol), `500 bp` protective stop, `800 bp` target, `10 bp` bar-close-anchored entry collar.

## Exploratory Bar-Level Evaluation (`2022-01-03` – `2026-12-18`, `NO_PROMOTION`)

Evaluated on split-adjusted Consolidated SIP 5-minute RTH bars (`2,315,680` retained bars after unconditionally masking `8,502` pre-`2022-06-09` `META` bars across `109` sessions due to the `FB`→`META` issuer cutover), requiring the `09:30 ET` opening bar on every symbol, exact `trailing-baseline.ts` `atr14Ratio`, whole-share `$93,000` sizing, `10 bp` bar-close-to-next-open entry collar gating (`99.9%` Sleeve 1 / `99.4%` Sleeve 2 modeled fill rate), and `OppositeBandExit`.

> **Evidence boundary (not prospectively pristine):** Per Bayn's canonical research split (`DEV <= 2023-12-29`, `HOLDOUT_B >= 2024-01-02`), the `2024–2026` dates have been previously examined in prior Bayn studies and during this exploratory sweep. They are reported strictly as **descriptive post-cutoff historical replay**, not prospectively pristine or sealed out-of-sample evidence.

| Partition / Cost Tier                                          | Sessions | Ann. Return | Ann. Sharpe | Max Drawdown |
| -------------------------------------------------------------- | -------: | ----------: | ----------: | -----------: |
| **Canonical DEV (`2022–2023`, masked) @ 2 bp RT**              |    `480` |    `+27.5%` |     `+3.92` |      `-2.5%` |
| **Canonical DEV (`2022–2023`, masked) @ 4 bp RT**              |    `480` |    `+21.3%` |     `+3.04` |      `-3.5%` |
| **Canonical DEV (`2022–2023`, masked) @ 6 bp RT**              |    `480` |    `+15.1%` |     `+2.15` |      `-4.5%` |
| **Exploratory post-cutoff (`2024–2026`) @ 1 bp RT**            |    `745` |    `+27.6%` |     `+3.38` |      `-5.4%` |
| **Exploratory post-cutoff (`2024–2026`) @ 2 bp RT**            |    `745` |    `+24.5%` |     `+3.00` |      `-6.4%` |
| **Exploratory post-cutoff (`2024–2026`) @ 4 bp RT**            |    `745` |    `+18.1%` |     `+2.23` |      `-9.7%` |
| **Exploratory post-cutoff (`2024–2026`) @ 6 bp RT**            |    `745` |    `+11.8%` |     `+1.45` |     `-13.7%` |
| **Combined descriptive (`2022–2026`, masked) @ 2 bp RT**       |  `1,225` |    `+25.7%` |     `+3.32` |      `-6.4%` |
| **Combined descriptive (`2022–2026`, masked, +10m) @ 2 bp RT** |  `1,225` |    `+24.7%` |     `+3.15` |      `-7.0%` |

- **Calendar breakdown (`2 bp RT`, masked):** `2022` (`230d`, `+36.8%`, `SR +5.08`, `DD -1.7%`), `2023` (`250d`, `+19.0%`, `SR +2.81`, `DD -2.5%`), `2024` (`252d`, `+15.4%`, `SR +2.62`, `DD -2.0%`), `2025` (`250d`, `+14.7%`, `SR +1.57`, `DD -6.4%`), `2026` (`243d`, `+44.0%`, `SR +5.01`, `DD -2.0%`).
- **Breadth & diversification:** `16/17` single-name reversal equities positive net of `2 bp RT`, daily return correlation `-0.0878` between Sleeve 1 and Sleeve 2, and `10,000`-draw 10-day circular block bootstrap `P(SR > 0) = 100.00%` (5th-percentile `SR +2.66` at `2 bp RT`, `+1.83` at `4 bp RT` across the combined sample; `+2.92` on DEV and `+2.15` on `2024–2026`).
- **Independent ClickHouse IEX bar parity (`signal.intraday_bars_1m_v2`, `2026-08..12`, `95` sessions, `15` live IEX equities):** `+23.3%` annualized (`SR +2.53`) at `2 bp RT`, `+16.2%` (`SR +1.76`) at `4 bp RT`.

### Execution Limitations (Unmodeled in Bar Simulation)

- Bar-level simulation (`1/2/4/6 bp RT`) does not measure real-time NBBO vs IEX top-of-book spreads, displayed depth, IOC partial-fill/rejection rates, queue priority, market impact, short locate/borrow availability or borrow fees, or live broker stop/target election.
- Exploratory sweep multiplicity across candidate rules is not adjusted by a preregistered frozen family DSR receipt.
- Prospective promotion eligibility requires a frozen preregistration, untouched future sessions (or verified original-arrival capture), reconciled broker fills and fees, and an explicit reviewed cutover mandate.

## Cutover Boundary

This change registers `bayn.intraday-alpha-policy.v4` (`ResearchStrategyEngine.IntradayAlphaV4`) across signal extraction, trailing-baseline acquisition, observation verification, exit planning, target verification, startup validation, compiled replay catalog (`nativeReplayStrategyManifest` + `bindReplayImagePolicy`), durable PostgreSQL queries (`verifyJevPortfolioSources`, `readIntradayAlphaSessionState`, `latestJevObservationWindowQuery`), forward-performance/session attribution, and purely additive PostgreSQL schema admission (`0251_intraday_alpha_v4_admission.ts`) without altering live `bayn.jev.protocol.v50` authority or relaxing Account #1's `$40,000` symbol / `$180,000` gross / `10 bp` collar risk policy. Activating `v4` in `OBSERVE` or `PAPER` requires a separate reviewed deployment and sealed activation mandate.
