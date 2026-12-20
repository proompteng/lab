# Bayn Intraday JEV `v54` — All-34-Sessions 10x QQQ VWAP Regime Pullback

Scope: **Paper Account #1 (`dev-one`) intraday JEV only**. Macro strategies (`MacroV3`, `MacroCanary`, `macro-swing-growth`) are completely untouched.

## Production Identity

- `schemaVersion`: `bayn.jev.protocol.v54`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `parameterHash`: `d951e97ba3f5a09c47f77b72f9fad49d3e7abab2b2991330fa80503bb39392da`
- `equityPolicyHash`: `76017b8a689c434a07b8569400fc76b5e8deb8d95a3fae7f424879048e1f4b43`
- `protocolHash`: `af12672aceb641e85e87d6f8ed31ac3320b5c593386bcc1b10e6db69afae3b6b`
- Sandbox Paper Risk Policy: `bayn.execution-risk-policy.v7` (`$125k` order/symbol, `$360k` gross, `$330k` net, `$10k` daily loss, `$15k` drawdown, uncapped daily turnover)
- Cutover Migration: `services/bayn/migrations/0255_v54_protocol_cutover.sql` (preserves `v53` and `0254` byte-for-byte)

## All-34-Sessions Causal Backtest (`2026-10-27`–`2026-12-18`, `$92,905.77` equity, `+2 bps/side`)

| Metric | `v52` Baseline | `v54` (QQQ VWAP Regime Pullback) |
| --- | ---: | ---: |
| Total Net PnL (34 sessions) | `-$11,124` (`-$327/day`) | **`+$35,402` (`+$1,041/day`)** |
| Early 20 Sessions (Bear/Chop Tape) | `-$6,426` | **`+$16,441`** (51 trades) |
| Recent 14 Sessions (Bull Tape) | `-$4,699` | **`+$18,961`** (47 trades) |
| Win Rate | — | **54.1%** |
| Annualized Sharpe | `-13.19` | **`4.63`** |
| Max Drawdown | — | `$10,217` |
| Leave-One-Symbol-Out CV | — | **17 / 17 folds positive** (worst `-INTC`: `+$14,098`, Sharpe `2.14`) |

## Stress & Execution Sensitivity

- Strict limit fill assumption: `+$33,331` (`+$980/day`, Sharpe `4.44`).
- Slippage stress `+3 bps/side`: `+$33,430`; `+5 bps/side`: `+$29,488`.
- 60-minute rolling VWAP fallback (when streaming session VWAP is unavailable): `+$30,846` (`+$907/day`, Sharpe `4.38`).

## Strategy Parameters

- **Universe**: 17 liquid streaming equity symbols (`torghut-core-equity-v3`), zero symbol blacklists.
- **Entry Gate**: `passesV54VwapRegimePullbackGate` — `LONG` requires `QQQ close > QQQ VWAP` and `symbol close <= symbol VWAP`; `SHORT` requires `QQQ close < QQQ VWAP` and `symbol close >= symbol VWAP`.
- **Session Window**: 30-minute open delay, 120-minute pre-close entry cutoff, 360-minute max hold.
- **Risk & Exits**: 6 concurrent slots, `3.8x` gross / `3.5x` net / `1.25x` per-symbol, `200 bps` per-trade risk / `600 bps` aggregate open risk, `150 bps` protective stop (`20 bps` stop-limit collar) / `600 bps` profit target, BE ratchet disabled.
