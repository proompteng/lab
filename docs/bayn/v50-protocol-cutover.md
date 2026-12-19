# Bayn Jev v50 profitability and protective stop hardening

`bayn.jev.protocol.v50` preserves the [v49 verified-stop composite entry architecture](v49-protocol-cutover.md)
while closing four empirical profitability and execution leaks observed across the 2026-12-14..18 live PAPER week
(`62` round trips, `+$132.33` net after `-$346.47` final-hour giveback, `-$46.72` on `RR < 0.35`, and a `MU`
`STOP_LIMIT_GAP_THROUGH` incident).

## Protocol changes from v49

1. **True `0.50` modeled reward-to-risk floor (`floor50TimedCooldownIntradayAlphaFilterPolicy`)**:
   Closes the `[0, 2500)` bps (`RR < 0.25`) loophole in `timedCooldownIntradayAlphaFilterPolicy` by excluding
   `[0, 5000)` bps across both long and short equity entries while keeping short displayed IEX bid-depth `>= 90%`
   and the 15-minute same-symbol same-side post-stop cooldown.
2. **45-minute pre-close entry cutoff (`entryCutoffMinutesBeforeClose: 45`)**:
   Matches `horizonMinutes: 45` / `maximumHoldingMinutes: 45` so new entries cannot open inside the final 45 minutes
   of the regular session (`>= 15:15 ET` on a `16:00 ET` close) and truncate into `flattenBeforeCloseMinutes: 5`.
3. **20 bps protective `STOP_LIMIT` collar (`v50ProtectiveStopLimitSlippageBps = 20`)**:
   Decouples protective `STOP_LIMIT` execution offset (`20` bps for initial OCO/stop-limit and BE30 stop replacement)
   from the tight `5` bps entry `LIMIT` collar (`maximumEntryLimitSlippageBps: 5`) to prevent `STOP_LIMIT_GAP_THROUGH`
   on fast ticks while conservatively pricing `modeledLoss` at the full `20` bps limit.
4. **Microstructure candidate hygiene (`v50CandidateSymbols`)**:
   Excludes `MU` (`-18.17` bps realized exit slippage and stop-limit gap-through) from `candidateSymbols`, retaining
   the 9 liquid mega-cap candidates (`AAPL`, `AMZN`, `GOOGL`, `INTC`, `META`, `MSFT`, `NFLX`, `NVDA`, `TSLA`) over
   the unchanged `torghut-core-equity-v3` market profile.

## Compiled mandate identity (staged for two-step cutover)

`defaultJevProtocolDocument` remains `bayn.jev.protocol.v49` until the operator seals the `v50` mandate so active
PAPER execution is not fenced into `BLOCKED_STRATEGY_PROTOCOL_CUTOVER` and all historical `v49` decisions reproduce.

- `parameterSchemaVersion`: `bayn.jev.protocol.v50`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `equityPolicyHash`: `c54c585c9d661d6f03458e5d6bfee425ad6f6792bf10d9d2995dd5f0b5325aa6`
- `parameterHash`: `a3fc5eb7c6c4da11e9ed7f707ca3cdc1b66588c13f3a1c1ec9c65efff4c7ed53`
- `protocolHash`: `9f4431251e0c0bbec4701cc414197cc088c9c710f89b8ce50a6c563ad2bb2d28`

To activate `v50` on the standing PAPER account (`c0111180-21b2-4d7e-aef0-48e7abb9ad6d`), switch
`defaultJevProtocolDocument` to `candidateJevProtocolV50Document`, add the `v49 -> v50` PostgreSQL constraint cutover
migration (`equity_policy = c54c585c9d661d6f03458e5d6bfee425ad6f6792bf10d9d2995dd5f0b5325aa6`), update
`nix/images/bayn.nix`, and rotate `argocd/applications/bayn/alpaca-sealedsecret.yaml` via the
[research mandate rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation) while flat.
