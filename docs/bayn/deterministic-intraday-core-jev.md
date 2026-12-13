# Bayn deterministic intraday core and Jev 1.14

**Status: implemented and registered for isolated shadow and replay only — not active.** The
[strategy API](../../services/bayn/src/strategy/deterministic-intraday-core/index.ts) reproduces W10-01 and powers
the isolated [`bayn.jev.protocol.v48`](v48-protocol-cutover.md) shadow challenger and replay contract. Active
production and PAPER defaults remain on [`bayn.jev.protocol.v47`](v47-protocol-cutover.md). Nothing here authorizes
order submission, mutates v47 authority tables, or grants capital. There are no crypto instruments or overnight
positions. COIN and MSTR denote US-listed shares.

Wave 10 recorded **NO_PROMOTION**. The frozen portfolio missed its development Sharpe thresholds at 2 and 3 bp,
its 2017–2018 net return gate at 2 bp and its 2026 Sharpe thresholds at 2 and 3 bp. The 2025–2026 Sharpe of
1.5458 at 2 bp is a modeled result through December 11. The stitched ten years include development data.
The parity checks below do not test Jev profitability, borrowing, quote availability, IEX latency or live fills.

## Decision boundary

Use `intradaySession(provider)` with Bayn's broker calendar. It checks the date, session bounds and 09:30
New York open. A regular session has 390 minutes and a half-day has 210. Minute zero starts at 09:30 ET.
The close of minute `m` can generate an intent for open `m + 1`, never a fill at the signal close.

`IntradayTape` has a previous-close map, the first two hours of 1m bars in `one`, and native 5m bars in
`core` and `sectors`. Index by bar start. Keep missing prints as null. Never compact a series, carry prices
forward, or compute a completed bar from a future update. The caller supplies only data available at the cut.

- `replayIntradayCore(today, history, m)` returns the current positive-size `candidates`, the native `attempts`
  through the cut, watches and reference subscription sets. Candidate identity is session plus slot. Each
  candidate has a symbol, sleeve, side, leader dependencies, entry, stop, target, edge and deadlines. It has
  no future fill fields. An attempted entry does not disappear if the next open is missing.
- `settleIntradaySession(today, history, returns)` is for a completed session. It replays the frozen reference
  admissions, returns the unscaled fills and 2 bp shadow returns, and accounts for the weighted portfolio.
  The next day's risk input is `shadow`, never the Jev-selected book or today's realized P&L.
- `planIntradayEntries` starts from **current candidates**, not the reference winners. It screens evidence
  and account capacity, dispatches one Jev request if needed, then allocates the ranked survivors. The
  reference path never calls Jev. A plan is a proposal, not a broker receipt.
- `planIntradayExit` and `planIntradayBreakeven` are synchronous and independent of entry inference.

### Five-minute catch-up

[W81-01 and W92-06](../../services/bayn/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup.ts)
use three consecutive completed bars. The leader return is the weighted mean of log close/first-open returns.
All leaders must agree on direction.

| Sleeve | Leader weights | Followers in tie order           |
| ------ | -------------- | -------------------------------- |
| W81-01 | SMH + NVDA     | AMD, AVGO, MU, INTC, SMCI        |
| W81-01 | 2 TLT + QQQ    | TSLA, PLTR, COIN, MSTR, HOOD     |
| W92-06 | SMH + NVDA     | LRCX, KLAC, AMAT, MRVL, ANET, ON |
| W92-06 | 2 TLT + QQQ    | SHOP, PANW, NOW, CRWD, NET, DDOG |
| W92-06 | XBI            | VRTX, REGN, MRNA                 |

Fit follower return on leader return with an intercept over the last 40 prior sessions. Require at least
80% of 40 × 76 overlapping observations and a positive slope. For the same clock in the last 20 sessions,
require at least 16 observations. Leader and residual absolute sample z-scores must both reach 1.5.
Mean leader log volume must exceed or equal its prior mean plus `log(1.2)`. The forecast and gap must agree
with the impulse, and the residual z-score must agree with the gap. The gap is forecast minus follower
return. Select the largest absolute residual z-score with at least 15 log bp of divergence. Each group has
two slots, cannot repeat a name and cannot overlap its own reservations.

Core holds up to 12 bars, sectors up to 9. Sector entries stop after index 53. Require at least three
bars before the last executable open. Estimate horizon RMS return `sigma` from at least 20 prior sessions,
with a 0.003 floor. The clock factor is 0.4 for semiconductor entries at index 42 or later and rates entries
before index 24. Otherwise it is 1. With leader z-score `z`:

```text
risk = 0.125 / sqrt(252) / sigma * clock * min(1, abs(gap)/0.005) * min(1, (2.25/z)^2)
weight = min(0.85, mean prior same-clock follower dollar volume * 1e-7, risk)
edgeBps = abs(gap) * 10000
```

Scale simultaneous requests together against one unit of remaining native sleeve gross. W92-06 sizes below
0.01 become zero. The signed intent is dollars per dollar of opening NAV. The entry reference is the signal
close. The stop is one adverse log sigma away and the target is the close times `exp(gap)`. These price
anchors are for the entry policy. The frozen catch-up ledger exits on time, not at hypothetical price touches.

### Opening-hour momentum

[W8-2 and W9-1](../../services/bayn/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum.ts)
use NVDA, TSLA, AMD, AVGO, MU, PLTR, COIN, MSTR, SMCI, HOOD, META and NFLX. Both are long stock.
ATR here is the mean of 14 prior first-two-hour ranges, each extended to include the previous close
and divided by that close. Require the first bar and at least 100 prints per prior session. Relative
volume uses the median over these same sessions. The intent is shares per opening NAV dollar at the signal
close. Edge is the distance to the reference target in bp. Neither edge is a calibrated profit forecast.

- **W8-2, `tailwind-5m-runner4`.** Require at least 114 prior prints per day. Watch the top six first-five-minute
  relative volumes at or above one. The range must close up. At minutes 5–29, require a close above the range
  high and cumulative VWAP, rising bar VWAP and positive two-bar volume-weighted candle pressure. Two of
  QQQ above VWAP, SMH above VWAP and TLT below VWAP must hold. Weight is `min(0.15, 0.0012/(0.2*ATR))`.
  One R is 0.2 ATR times the signal close. Start one R below the fill. Exit on a stop, a missing bar or
  +4R. Otherwise sell half once at +2R. A close at +1R arms a trail for subsequent bars at the higher of
  peak high minus 1.5R and VWAP minus 0.25R, never loosening the stop. Exit by 11:29 ET, targeting 11:25
  when any prior session has fewer than 120 prints.
- **W9-1, `gap_up / weak_qqq / vwap` arm 2.** Require first-minute dollar volume of at least $2 million
  and absolute opening gap of at least 0.1 ATR. Rank by `abs(gap)/ATR * sqrt(first-minute relative volume)`
  before the long-only filter. Watch nine. At minutes 1–10 require a positive gap, a close above the first
  open, current open and VWAP, rising bar VWAP, outperformance vs QQQ since open and single or cumulative
  relative volume of at least 1.5. Short equal notional QQQ **only** if it closes below its VWAP. Weight
  is `min(0.06, 0.0025/max(ATR, abs(gap)))`. Exit both legs together on a 0.2 ATR loss, two consecutive
  closes below VWAP, a half giveback after a 0.3 ATR gain, or by 10:30 ET. The 0.3 ATR target marks
  trail activation, not an assumed take-profit fill.

## Shared risk and execution

The [allocator](../../services/bayn/src/strategy/deterministic-intraday-core/allocator/multi-sleeve-allocator.ts)
orders lanes as W81-01, W92-06, W8-2, W9-1. It uses strictly earlier unique sessions. Lookback 14 calls
Bayn's native `trailingSleeveRisk`. The default 40 uses the W10-01 sample covariance. Both halve only
off-diagonal terms. Normalize inverse standard deviations to sum to one via `sleeveRiskMultipliers`.
A degenerate lane leaves equal budgets. Multiply by `volatilityMultiplier(0.10, sqrt(252 * w' Σ w))`
in [0.5, 1.5]. Incomplete history uses equal budgets and scale 1. These are sleeve budgets, not stock caps.

[Subscription planning](../../services/bayn/src/strategy/deterministic-intraday-core/allocator/streams.ts)
uses one `feed=iex` union. A pending or held name cannot be displaced. Include QQQ, SMH and TLT, then
NVDA and XBI if space permits. Fill remaining spaces in stock order with gap watches at minutes 1–11
and breakout watches at 5–30. Reference admission gives opening tickets precedence at the same cut.
A 5m admission needs room for both extra leaders and evidence that its own leaders streamed for all 15
impulse minutes. Reserve through the exit open. A missed 5m entry keeps its reservation through expiry.
The union must fit ten names and three channels per name. Overflow screens use completed-bar snapshots,
not additional subscriptions. SPY needs a snapshot or an explicit reservation. The plan assumes no free
eleventh stream.

Entry is next-open only. A missed entry expires. Retry missed liquidations at subsequent native opens.
The hard flat is the open five minutes before the calendar close, **15:55 ET or 12:55 ET**. The reference
throws on an unfillable hard deadline or a non-flat ledger. The held-ticket policy uses actual entry price
and completed bars. It requests `flatten` by the preceding close and repeats until the controller confirms
flat. It does not infer a fill from time. The controller must also cancel working entries, close the hedge,
reconcile partial fills and escalate a missed deadline.

Signal statistics use binary64 on the decoded source values. Price anchors round once to integer
millionths. Quote comparisons, bracket checks and funding multiplications use bigint. Reference execution
uses one open per symbol and minute, preferring a concurrent 1m print. Net share changes before charging
`abs(net shares * price) * roundTripBps / 20000`. Count one broker episode per opening or reversal.
`gross` in settlement means pre-cost return, not the funded exposure `grossBps`.

## Jev entry policy

[Entry screening](../../services/bayn/src/strategy/deterministic-intraday-core/allocator/entry-evidence.ts)
requires a matching slot, session, cut, bracket, regular IEX quote and Bayn spread gate, including the
hedge quote when needed. Use the smaller of signal and remaining executable distance to target. Supply
nearest resistance for longs or support for shorts. An absent check rejects. Explicit null means clear.
An obstruction at or before the target rejects. Supply SPY closes on 1m bars ending exactly five minutes
apart at the cut. A missing or stale pair rejects, including at the open. The native
[headwind policy](../../services/bayn/src/jev/cross-asset-alpha-signal.ts) does not boost aligned trades.
It dampens adverse moves beyond 5 bp, reaching 0.50 at 15 bp.

The [adapter](../../services/bayn/src/strategy/deterministic-intraday-core/jev/jev-decision-improver.ts)
orders fundable candidates by decreasing deterministic edge, then slot. At most six receive five parallel
questions each. Overflow is explicit and receives no order. One injected `JevClient` dispatch uses
[`prepareJevRequest` and `decodeJevResponse`](../../services/bayn/src/jev/contract.ts), `jev-1.14.0`,
at most 30 of 32 questions, and at most 128,000 serialized bytes.

Each label `a` through `f` maps to semantic fields only: `sleeve`, `direction`, `leaderCatchupBucket`,
`openingDriveBucket`, `macroSpyRegimeBucket`, `vwapExtensionBucket`, `rvolBucket`, `spreadQualityBucket` and
`chart`. Code handles all interval math and clocks. There is no target-obstruction question. For a chart, bind symbol, cut, PNG header and
digest. Put `bayn_chart_image_<sha256>` in the matching structure question and the one asset key, never in
state. Omit assets when absent. See [model jaggedness](https://docs.typesafe.ai/model-jaggedness.md)
and [image references](https://docs.typesafe.ai/images.md).

`applyJevDecisionImprovement` vetoes **only** structure Noul ≤ 0.30, exhaustion risk ≥ 3.2 with confidence
≥ 0.70, or `exhaustion_reversal` with confidence ≥ 0.75. Score questions have five levels, 0 to 4.
The `intraday_regime` choice also allows `clean_trend_continuation`, `leader_catchup_break` and `choppy_whipsaw`.
Let `p` be the sum of the first two favorable probabilities. Round each measurement once:

```text
sum = round(10000 * execution_structure_intact.noul)
    + round(2500 * setup_cleanliness.score) + round(2500 * momentum_conviction.score)
    + 10000 - round(2500 * exhaustion_trap_risk.score) + min(10000, round(10000 * p))
Q = floor((sum + 2) / 5)
jevMultiplierBps = Q < 5000 ? max(5000, 2 * Q) : min(12500, 5000 + Q)
compositePriority = deterministicEdgeBps * jevMultiplierBps
```

The tilt is monotone, from 0.50 to 1.25, with 1.00 at Q = 5000. Rank survivors by decreasing priority,
then slot. Timeout, transport failure, HTTP 429 and server failure use neutral sizing with no invented
score, or explicit `abstain`. Invalid answers, hashes, timestamps and contract errors fail the batch.
Tests use typed responses only. They do not establish a provider billing rate.

The entry proposal starts with absolute held and worst-funded working weights rounded up to bp. Reserve
both sides of a hedge. Limit each aggregate name to 2,000 bp and the account to its supplied gross cap,
at most 20,000 bp. Floor native weight × sleeve budget to bp, cap by remaining room, apply the tilt,
cap again, then apply the SPY dampener. Round down at each step. A pair consumes one proposal slot and
two funded legs. Do not recycle a veto into an unassessed trade.

## CUDA parity evidence

The [parity test](../../services/bayn/src/strategy/deterministic-intraday-core/parity.test.ts) contains a
small real 40-session risk case. The private golden file contains expected orders, not raw bars.
The optional test reads the first two pinned files, rebuilds the decisions from raw prices and volumes,
and checks truncated prefixes, watches, attempts, admissions, opens, quantities, exits, every subscription
set, risk, shadow returns, broker episodes and net results at 1, 2, 3 and 5 bp.

| Private input or receipt                                                                                                                                                        | SHA-256                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `s3://agents-artifacts/bayn-research/2026-12-12/wave10/w10-1-4sleeve-orthogonal-intraday/golden_parity_fixtures.json`                                                           | `c06fbd379e17eccd1b158a809ab448ee151683a0ef0741f954396cf3669f7543` |
| `s3://agents-artifacts/bayn-research/2026-12-12/wave13/w13-1-deterministic-intraday-core/65090865b0270b8761ac6a1e7c458c955b1bef2188a15bf9600c7df2d5c65c1a/w10-panels.ndjson.gz` | `65090865b0270b8761ac6a1e7c458c955b1bef2188a15bf9600c7df2d5c65c1a` |
| `s3://agents-artifacts/bayn-research/2026-12-12/wave10/w10-1-4sleeve-orthogonal-intraday/proof.zip`                                                                             | `4d13f53f9b04e29d4b861ca781a7e4a604c4119205f1d99e99c84ab3409e35f5` |
| `s3://agents-artifacts/bayn-research/2026-12-12/wave13/w13-1-deterministic-intraday-core/2c39e30da315881ca5450b51a9f9fdf5896a832c5ca4d9f1076df7b28c48ac4d/w13-parity-proof.zip` | `2c39e30da315881ca5450b51a9f9fdf5896a832c5ca4d9f1076df7b28c48ac4d` |

Download the first two objects with their basenames to a private directory outside the checkout.
The test checks both SHA-256 values before parsing. Without the directory, tests need no credentials.
The last archive contains the decoder, full comparison scripts, source hashes and Bun and Node summaries.

```sh
cd services/bayn
BAYN_W10_PARITY_DIR=/tmp/w131 BAYN_PROPERTY_RUNS=1000 bun test src/strategy/deterministic-intraday-core --timeout=150000
```

The full check on `e9a031afbbd0aba747617e25b5984b2c698670b6` used all 11 pinned panels. It preserves the FP32 5m and FP64 1m codecs before binary64
signal math. 2017 and 2019 start cold. The last 40 development days seed 2025, with no reset in 2026.
The tapes include 21 official early closes and a 42-bar input on July 2, 2026. That regular session uses
the stricter 12:55 cutoff **only in replay**. No missing afternoon prices were imputed.

| Check on Bun 1.4.3 and compiled Node 24.11.1     | Golden, supplied priors | Full, computed priors |
| ------------------------------------------------ | ----------------------: | --------------------: |
| Sessions / native attempts                       |                 14 / 83 |        2,500 / 14,384 |
| Minute sets / broker episodes                    |              4,920 / 70 |      971,040 / 13,894 |
| Discrete differences / overnight exceptions      |                   0 / 0 |                 0 / 0 |
| Peak names / channels                            |                 10 / 30 |               10 / 30 |
| Maximum absolute intent error, rounded up        |                3.00e-15 |              9.11e-15 |
| Maximum absolute sleeve-weight error, rounded up |                2.23e-16 |              2.68e-14 |

Every numeric comparison requires absolute error strictly below `1e-12`. No post-reference entry overlay
is part of this comparison.

## Integration status and path after v47

Isolated shadow and replay support for `bayn.jev.protocol.v48` is now implemented alongside active `v47`; see
[v48-protocol-cutover.md](v48-protocol-cutover.md) for compiled hashes, CLI usage, limitations, and promotion gates.

1. **Implemented (shadow and replay only).** `bayn.jev.protocol.v48` is registered under
   `RegisteredJevProtocolSchema` in [protocol.ts](../../services/bayn/src/jev/protocol.ts) (excluded from funded
   chart `JevProtocolSchema`), pinning the universe, 40-day lookback, prompts, tilt, fallback, `log1p` catch-up return
   codec, `PNG_UP_RLE_V1` chart encoding, cut rules, and deadlines without changing
   [the active v47 runtime](../../services/bayn/src/strategy.ts) or retained v40–v47 readers.
2. **Implemented (causal cut, stream rotation, and storage).**
   [`prepareV48Cut`](../../services/bayn/src/jev/v48-cut.ts),
   [`v48Coverage`](../../services/bayn/src/jev/v48-streams.ts), and
   [`makeV48ShadowStore`](../../services/bayn/src/db/v48-shadow-postgres.ts) bind broker calendar, prior 2 bp shadow
   history, immutable native IEX prefixes, and acknowledged subscriptions to each cut in additive migration
   [`0247_v48_deterministic_core_shadow.ts`](../../services/bayn/migrations/0247_v48_deterministic_core_shadow.ts).
   Release-before-add rotation keeps all reservations inside one 10-symbol / 30-channel IEX union, and missed cuts or
   opens expire instead of backdating.
3. **Implemented (single-batch Jev and management precedence).** The v48 branch of
   [decision.ts](../../services/bayn/src/jev/decision.ts) and
   [`makeV48ShadowRuntime`](../../services/bayn/src/jev/v48-runtime.ts) reserve each shortlist and persist provider
   inference receipts before IEX readback, replay through the same pure decode and allocation functions via
   `bayn-control-study --v48-shadow --replay`, keep exits and once-only
   [BE30](../../services/bayn/src/execution/breakeven-ratchet.ts) stop replacement ahead of entry inference, and
   preserve existing stops until replacement lineage is confirmed.
4. **Still gated (no live or PAPER authority).** Execution controller, TigerBeetle ledger, and broker submission
   wiring are intentionally absent. Any future activation requires fresh out-of-sample IEX arrival, execution, borrow,
   cost, and matched Jev-versus-deterministic evidence that reverses Wave 10's `NO_PROMOTION`, corporate-action split
   handling, formal verification, and a separate operator-approved cutover and GitOps mandate rotation as detailed in
   [v48-protocol-cutover.md](v48-protocol-cutover.md#future-operator-approved-promotion-criteria).
