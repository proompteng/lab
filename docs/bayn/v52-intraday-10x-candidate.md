# Bayn Jev v52 Intraday 10x Candidate

`bayn.jev.protocol.v52` is the active pure-intraday execution protocol built on TypeSafe Jev `1.16.0` (see
[v52 protocol cutover](v52-protocol-cutover.md)). Historical `v49`, `v50`, and `v51` protocol identities remain
byte-for-byte unchanged. It uses **zero symbol blacklists** (`MU` is fully retained alongside all 17 liquid streaming
`torghut-core-equity-v3` symbols); every filter and structural fix is generalized across the entire universe.

## Empirical Basis

Parameters are grounded in calibrated replay (`r = 0.900`, `0.00 bps` mean error vs `257` real Alpaca round trips) across
14 full regular sessions (`2026-11-24` through `2026-12-18`: 9-day `v44` development split vs 5-day `v49` chronological
out-of-sample split, `MU` included throughout) and `12,700` live IEX candidate-minute evaluations:

- **4 concurrent disjoint cycles (`maximumPositions: 4`, `180%` gross, `100%` net, `300 bps` open risk, `80%` per-symbol cap, `75 bps` risk parity, `300 bps` hard-halt drawdown, `2` same-direction per cluster — `W2`):**
  Eliminates single-slot morning blockage (`33.5%` of `09:30–12:00 ET` minutes blocked on live tape) and captures simultaneous
  Rank #2–#4 setups while remaining strictly inside Paper Account #1's existing risk caps (`$180k` gross, `$100k` net, `$117k` single order)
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
- **Morning prime-drive entry cutoff (`entryMaxMinutesFromOpen: 150` / `09:30–12:00 ET` regular session, `entryCutoffMinutesBeforeClose: 5`):**
  Cuts negative afternoon drift (`-0.89 bps` OOS in PM vs `+7.84 bps` AM), anchors on `regularEquitySessions` so
  `09:30–12:00 ET` works cleanly on both `390`-minute regular sessions and `210`-minute early-close sessions (such as
  Christmas Eve `13:00 ET` close), and keeps `JevPurpose.Manage` active through `close - 5m` without post-noon entry
  inference calls.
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

Historical `v49`, `v50`, and `v51` hashes remain byte-for-byte unchanged; active `v52` admission and cutover follow
migration `0253_v52_protocol_cutover` and [v52 protocol cutover](v52-protocol-cutover.md).

- `parameterSchemaVersion`: `bayn.jev.protocol.v52`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `equityPolicyHash`: `4f8dc13a1fa5d0aeaa57d5dcfd4a631c11fc93c955d489a506516aa8724435f6`
- `parameterHash`: `8ca73fd098a5361b9eb431cdd8b9edf4746b14cbb1867052d523306f2f07ecf6`
- `protocolHash`: `93ff54981cae286613bf5e235b0e7e18da2036bfcdfdd32a8fb9620b4b2ef8f2`
