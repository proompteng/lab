# Bayn Jev v52 Intraday 10x Candidate

`bayn.jev.protocol.v52` is a separate pure-intraday research-backed execution protocol built on TypeSafe Jev `1.16.0`,
kept completely isolated from authorized `v50` PAPER execution and the `v51` single-slot shadow candidate.

## Empirical Basis

Parameters are grounded in calibrated replay (`r = 0.900`, `0.00 bps` mean error vs `251` real Alpaca fills) across
14 full regular sessions (`2026-11-24` through `2026-12-18`: 9-day `v44` development split vs 5-day `v49` chronological
out-of-sample split) and `12,700` live IEX candidate-minute evaluations:

- **3 concurrent disjoint cycles (`maximumPositions: 3`, `100%` gross, `70%` net, `108 bps` open risk, `1` same-direction per cluster):**
  Eliminates single-slot morning blockage (`33.5%` of `09:30–12:00 ET` minutes blocked on live tape) and captures simultaneous
  Rank #2/#3 setups (`+8.93 bps` morning mean edge) while preserving single-symbol cycle ownership (`BE20`, `jev-exit-target.v5`,
  and residual stop recovery) per autonomous cycle.
- **Morning prime-drive entry cutoff (`240` minutes before close / `12:00 ET` regular session):**
  Cuts negative afternoon drift (`-0.89 bps` OOS in PM vs `+7.84 bps` AM), lifting win rate (`72.9% -> 81.6%`) and
  skipping `210`-minute early-close sessions automatically. Position management continues through the close.
- **Risk-parity `36 bps` risk budget / `40%` symbol cap + strict-weak-ordering capped-2R EV ranking (`composite-rank-capped-2r-ev.v1`):**
  Scales sizing on high-expectancy morning setups while preserving decoupled `5 bps` R:R evaluation with the
  `[0.05, 0.25) ∪ [0.50, ∞)` dead-zone filter (`v51TimedCooldownIntradayAlphaFilterPolicy`).
- **`BE20` breakeven ratchet (`triggerBps: 20`) + `20 bps` protective stop-limit collar:**
  Outperforms `BE30` across development, chronological OOS (`+32%` net at `+2 bps/side`), and all 14 leave-one-session-out folds,
  with zero historical stops gapping past `10 bps` (`max = 6.66 bps` across `85` live stops).
- **16 already-streaming liquid `torghut-core-equity-v3` candidates (`MU` excluded) + safe free-IEX stub-quote recovery:**
  Expands from 9 to 16 liquid streaming symbols across all 3 correlation clusters (`MEGACAP_TECH`, `SEMICONDUCTORS`, `BROAD_INDEX`)
  and recovers `71.4%` of false morning IEX stub-spread exclusions (`<= 250 bps` displayed spread, `<= 10 bps` trade-to-bar-close drift,
  `<= 10 s` quote/trade age, safe quote clamping).

## Canonical Identity

Live `v50` PAPER execution and `v51` hashes remain byte-for-byte unchanged; PostgreSQL admission and sealed mandates exclude `v52`
until a separate authorized PAPER cutover migration and mandate rotation.

- `parameterSchemaVersion`: `bayn.jev.protocol.v52`
- `behaviorHash`: `76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67`
- `equityPolicyHash`: `69812954ba7dc8435486b7d173bcad2c066ac5cbd20d8d867d314a37e67fac48`
- `parameterHash`: `9e728b75d2c7a3f6085e410ea2b5d695eda80d5711ea429f07c9f58a0311b07b`
- `protocolHash`: `177f6b02c7ef361f34535170c55c68930145443289d857519fa9e98c6b99b000`
