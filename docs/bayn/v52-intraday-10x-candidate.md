# Bayn Jev v52 Intraday 10x Candidate

`bayn.jev.protocol.v52` is a separate pure-intraday research-backed execution protocol built on TypeSafe Jev `1.16.0`,
kept completely isolated from authorized `v50` PAPER execution and the `v51` single-slot shadow candidate. It uses
**zero symbol blacklists** (`MU` is fully retained alongside all 17 liquid streaming `torghut-core-equity-v3` symbols);
every filter and structural fix is generalized across the entire universe.

## Empirical Basis

Parameters are grounded in calibrated replay (`r = 0.900`, `0.00 bps` mean error vs `257` real Alpaca round trips) across
14 full regular sessions (`2026-11-24` through `2026-12-18`: 9-day `v44` development split vs 5-day `v49` chronological
out-of-sample split, `MU` included throughout) and `12,700` live IEX candidate-minute evaluations:

- **4 concurrent disjoint cycles (`maximumPositions: 4`, `150%` gross, `100%` net, `180 bps` open risk, `50%` per-symbol cap, `45 bps` risk parity, `2` same-direction per cluster):**
  Eliminates single-slot morning blockage (`33.5%` of `09:30–12:00 ET` minutes blocked on live tape) and captures simultaneous
  Rank #2–#4 setups while remaining well inside Paper Account #1's risk caps (`$180k` gross, `$100k` net, `$117k` single order)
  and preserving single-symbol cycle ownership (`BE20`, `jev-exit-target.v5`, and residual stop recovery) per autonomous cycle.
- **Generalized structural alpha filter (`v52TimedCooldownIntradayAlphaFilterPolicy`, zero symbol blacklists):**
  - Friction-aware `minimumTargetDistanceBps: 10`: replaces ratio-only `0.05R` micro-filtering (which dropped profitable
    `10–15 bps` targets on wider stops) by rejecting sub-`10 bps` targets that cannot clear round-trip spread/slippage.
  - Cross-symbol `wideStopMinimumRewardRiskGate` (`stop >= 75 bps` requires `R:R >= 0.50`): eliminates negative-EV wide-stop
    penny-picking across all symbols (`NVDA`, `INTC`, `MU`, `META`, `AMZN`) while retaining high-R:R wide-stop breakouts and
    recoveries (`6/6` winners including `MU`).
  - Preserves `[0.25, 0.50)` dead-zone exclusion, breakdown exclusion, `90%` short bid-depth coverage, and `15m` post-stop cooldown.
- **`1.5x` resting take-profit limit extension (`v52TargetExtensionMultiplierBps: 15_000`):**
  Extends the resting bracket take-profit limit `1.5x` beyond the Jev-approved chart target while keeping original chart levels
  for Jev Stage-2 `targetGuide`, `labelTargetObstruction`, and alpha-filter admission. Captures observed `+45.1 bps` median
  post-entry drift (`+$4,495` at `+2 bps/side`, `+$4,030` at `+3 bps/side`, True OOS `+$1,581` / `+$1,423`, Sharpe `10.52`,
  MaxDD `$262` [0.26%], MinLOSO `+$3,154` across all 14 sessions with `MU` included).
- **Morning prime-drive entry cutoff (`240` minutes before close / `12:00 ET` regular session):**
  Cuts negative afternoon drift (`-0.89 bps` OOS in PM vs `+7.84 bps` AM), skips `210`-minute early-close sessions automatically,
  and continues position management through the close.
- **Stage-1 chart anchoring & execution-plumbing hardening:**
  - Trade-anchored `bidGuide` and candidate reference price on wide-spread IEX quotes, wick-in-box support/resistance matching,
    highest-high resistance selection, and `bars.at(-1)` clipping with contiguous base-window selection.
  - `25 bps` trade-to-bar-close drift cap (`<= 250 bps` IEX spread recovery, `<= 10 s` freshness), per-symbol trade fallback,
    two-sided wide-quote pending-entry invalidation, and causal non-contiguous 1m bar `BE20` excursion checks.
  - Live Postgres & concurrency readiness: `recoverBoundExecutionContext` uses the active strategy's execution model,
    `runRecoveryFirstCyclePass` never starves sibling concurrent cycles behind a waiting cycle, `be30-postgres.ts` /
    `execution-store/rows.ts` / `reconciliation.ts` recognize `v51`/`v52`, and `verifyJevPortfolioSources` admits sibling
    active closing limit intents.
- **17 already-streaming liquid `torghut-core-equity-v3` candidates (zero blacklists — `MU` retained):**
  `AAPL, AMD, AMZN, AVGO, COHR, GOOGL, INTC, IWM, META, MRVL, MSFT, MU, NFLX, NVDA, QQQ, SMH, TSLA` spanning all 3 clusters
  (`MEGACAP_TECH [7]`, `SEMICONDUCTORS [8]`, `BROAD_INDEX [2]`).

## Canonical Identity

Migration `0253_v52_protocol_cutover` settles the standing clear `v50` PAPER generation to `BLOCKED_STRATEGY_PROTOCOL_CUTOVER`
OBSERVE after proving flat inventory, terminal orders/cycles, exact reconciliation, and complete accounting, and admits
`bayn.jev.protocol.v52` as the active Jev strategy (`loadActiveStrategyProtocol()`) while retaining `v50`/`v51` hashes byte-for-byte.
Same-account PAPER authorization follows via reviewed research mandate rotation after verifying the promoted immutable `v52` image.

- `parameterSchemaVersion`: `bayn.jev.protocol.v52`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `equityPolicyHash`: `25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f`
- `parameterHash`: `b85d4ed5a22e21c76a984ee5de151c73b2debabd56c67c42de7200e8026cbfee`
- `protocolHash`: `e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40`
