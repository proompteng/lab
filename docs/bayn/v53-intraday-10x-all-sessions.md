# `bayn.jev.protocol.v53` — All-Sessions 10x Intraday Strategy (`dev-one`)

## Summary
`bayn.jev.protocol.v53` replaces `bayn.jev.protocol.v52` on `dev-one` (Paper Account #1, `$92,905.77` equity / `$371,623.08` 4x PDT buying power) after exhaustive causal backtesting across **all 34 equity JEV v3 sessions** (`2026-10-27` to `2026-12-18`, `9,804` equity proposals, `235,646` 1m IEX bars).

## Why `v52` Failed Across All 34 Sessions
- `v52` lost **`-$11,124` (`-$327/day`, Sharpe `-13.19`, `5/34` positive days)** at `+2 bps/side` (`4 bps` RT):
  1. **No market regime filter**: Early 20 sessions (`10-27..11-23`) were a bear tape (`SHORTS +69..+78 bps` to close, `LONGS -40 bps`); Recent 14 sessions (`11-24..12-18`) were a bull tape (`LONGS +38..+41 bps`, `SHORTS -46..-73 bps`).
  2. **Premature profit choking**: Tight `1.5x` chart targets (`~18 bps`) + `BE20` breakeven ratchet cut `+70..130 bps` intraday trends into `-4 bps` slippage stops while absorbing full `-30..-50 bps` losses.
  3. **Hardcoded `$40k` risk-policy cap**: `risk-policy.ts` still enforced `$40k` single-order/symbol limits for JEV (`pureEtf = false`).

## `bayn.jev.protocol.v53` Specification (Zero Symbol Blacklists, 100% Causal)
- **Universe**: 17 liquid streaming equities (`v52CandidateSymbols`).
- **Entry Window**: `10:00–14:00 ET` (`openDelayMinutes = 30`, `entryCutoffMinutesBeforeClose = 120`).
- **VWAP Regime + Pullback Gate**:
  - `LONG`: `QQQ` close > `QQQ` session VWAP **and** symbol close <= symbol session VWAP.
  - `SHORT`: `QQQ` close < `QQQ` session VWAP **and** symbol close >= symbol session VWAP.
  - Uses live `vwapSessionPriceMicros` from `snapshot.manifest.streaming.technical.features` with deterministic 60-bar rolling VWAP fallback from `snapshot.bars`.
- **Exit Geometry**: `150 bps` protective stop (`20 bps` stop-limit collar), `600 bps` resting profit limit, `360m` hold (lets winners run to `15:50 ET` force-flat), **no `BE20`/`BE30` ratchet**.
- **Portfolio Sizing**: `6` concurrent disjoint positions, `4` same-direction per cluster, `1.25x` symbol weight (`$116k`), `3.8x` gross (`$353k`), `3.5x` net (`$325k`), `200 bps` per-trade risk budget, `600 bps` aggregate open risk.
- **Risk Policy (`bayn.execution-risk-policy.v7`)**: `$125k` order/symbol, `$360k` gross, `$330k` net, `$10k` daily loss, `$15k` drawdown, unlimited daily turnover.

## All-34-Sessions Causal Validation (`+2 bps/side` = `4 bps` RT)
| Check | Total PnL | Daily Avg | Early20 (Bear) | Rec14 (Bull) | Sharpe | MaxDD |
|---|---:|---:|---:|---:|---:|---:|
| **`v53` Base (Session VWAP)** | **`+$35,402`** | **`+$1,041/d`** | **`+$16,441`** | **`+$18,961`** | **`4.63`** | **`$10,217`** |
| Strict Limit Fill (`+2 bps/side`) | `+$33,331` | `+$980/d` | `+$15,158` | `+$18,173` | `4.44` | `$8,861` |
| Cost Stress `+3 bps/side` | `+$33,430` | `+$983/d` | — | — | `4.38` | — |
| Cost Stress `+5 bps/side` | `+$29,488` | `+$867/d` | — | — | `3.87` | — |
| 60m Rolling VWAP Fallback | `+$30,846` | `+$907/d` | `+$9,455` | `+$21,391` | `4.38` | — |
| **17/17 LOSO CV** | **17/17 positive** | worst `+$415/d` (`-INTC`) | **17/17 positive** | **17/17 positive** | min `2.14` | — |

## Protocol Identity
- `schemaVersion`: `bayn.jev.protocol.v53`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `parameterHash`: `120e911409045ce308548ad8d7f1c233862cf723392d998522e00f64b1ac29fa`
- `equityPolicyHash`: `38f8317325133da8aee547607726fd3c71875426e599ce06202f71d811a6072c`
- `protocolHash`: `e8453c3171b1c51b172ce9cda907aa6947c631c36e62e29211e145aca39e17d2`
