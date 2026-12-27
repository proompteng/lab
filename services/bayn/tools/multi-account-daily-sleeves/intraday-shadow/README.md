# Paired intraday shadows

`BaynIntradayShadow/iex` consumes market reads and schedules its own next tick. It has no execution
intent, account mutation or broker order interface. Main Jev runs separately.

Each session freezes 40 prior sessions and one growing IEX history. W92-06, W81-01 and W9-1
keep the original admission order. Each `-tight` variant can skip an admitted slot when the latest
unambiguous quote before the decision exceeds the spread cap on either leg. Skipping a slot never
reallocates capital or changes another book. The comparison measures that filter against its
own sleeve. It cannot estimate an independent portfolio that changes position sizes or exits.

Read `results` for the session. Inspect `coverage` and `challenge.close.evidence` before using returns.
`scores` shows the raw tickets even on an incomplete day. A null mark excludes a comparison.
Zero trades requires complete inputs or a valid exclusion. The shared input hash binds the tape
and decision clocks. Per-member hashes bind retained and excluded slots. The after-close SIP
audit reprices the same quantities. IEX and SIP marks both model fills and costs.

Raw coverage counts every missing bar. A decision gap counts only a missing input to that
decision. W9 needs every opening print, then the watch list and QQQ. W81 and W92 need
each group's leaders. Missing followers still block the group unless its leaders rule out
an entry or older reservations preclude another slot. For a previous attempt, both the
reference fill and the recorded shadow exit must precede the gap. An incomplete five-minute
opening rank can add its own stock to the possible stream reservations. A missing first
print keeps the entire stock list in scope. Capacity uncertainty blocks affected decisions.
Existing evidence remains as recorded.

Protocol v3 uses the latest IEX snapshot before the decision. Reject future or invalid
quotes and require both legs to be at most one second old at the decision. After recording
the forward marks, confirm each frozen timestamp in the historical tape. A tie, missing
quote or changed price or size makes that indication unavailable. Later data cannot
supply a missing leg or change a skip to an entry.

Protocol v3 starts a new track. Before warmup, a release can bind the new revision only when the
entire plan reproduces with the same history, members and weights. The original stays archived.
Warmup locks the revision. A late plan, an interrupted series or mixed revisions cannot qualify.
No shadow allocation grants execution authority.

During the session, `results.admissionReview` shows which control admissions each spread
filter would keep or skip. The decision hash binds the original indication before any
forward mark. After the delayed SIP audit, each complete pair shows both returns and
their difference at five basis points of round-trip stress. A missing leg, a stale
indication, an interrupted clock or a dependency gap during the position leaves the
comparison empty. A separate gap outside that position can still invalidate the whole
day. These conditional comparisons never enter allocation or qualification.

If an exit quote is absent, the position stays open and the next cut must try again. A stale
or invalid quote, failed read or skipped retry disqualifies the affected trade. The delayed SIP
audit reads each leg separately and retries transient errors up to two times. A missing or
incompatible frozen history stops that session. Check `status.fault` during the session and
`status.lastMissedWarmup` after rollover for a session with no usable journal.

## Jev afternoon reversal

`BaynV4Shadow/iex` runs `jev-power-hour-100` alongside the three V4 books. It has no order
interface. Check `POST /BaynV4Shadow/iex/status` for the variant, revision, policy hash,
next tick and faults. Read `POST /BaynV4Shadow/iex/results` with `{"session":"YYYY-MM-DD"}`
for the decision journal and audited session. Find the variant by ID in `receipt.variants`.
The primary book remains `v4-baseline`. The changed policy hash starts a separate history.

On a full session the worker ranks the 14 Jev v53 single stocks once after the 14:59 ET
bar closes. It selects up to two long and two short reversals from the V4 ranking, with a
25% limit per leg on an independent $93,000 model balance. It skips the ETF strategy and
early closes. The model uses a 250 bp protective stop, the V4 profit target and a scheduled
15:55 ET exit. The earlier Python study used different sizing and volatility estimates.
Measure this version from its own forward decisions.

Check warmup, evaluation and audit completeness before using a receipt. The modeled
`sip.netPnlMicros` uses touch prices. The stricter `sip.displayedNetPnlMicros` is null if
quotes are missing, the displayed side cannot cover the shares, a protective exit misses its
limit, or fees cannot be computed. Tickets in a book share available size at the same quote.
The paired rolling report withholds `displayedSipNetMicros` if any included session lacks
that evidence. Displayed size does not guarantee a fill or qualify the model to trade.

## Jev re-entry comparison

Read `reentry` from `POST /BaynDailySleeves/daily/status` or use
`POST /BaynDailySleeves/daily/reentryResult` with `{"session":"YYYY-MM-DD"}` for a settled day.
The overnight refresh checks flat positions, complete verified decisions, fills, fees and broker cash.
Only the exact v49 paper protocol contributes. The first reconciled day seeds a plan for the next
provider open. A missed open is recorded in `missedOpen` and begins a separate unpaired series.
The earlier daily receipts stay available. Check `scorecardRefresh` for settlement failures.

For each symbol, reconstruct complete flat-to-flat trades, including partial fills. Count a re-entry
only when the previous trade lost money after direct fees and every fill, broker observation and
accounting receipt preceded the new decision. Delayed labels leave the entry unchanged.
Group by the previous and current entry directions. Over up to 20 prior sessions, subtract each
group's worst losing day from its accumulated losses. Freeze at most one group with positive remaining
loss and at most 10% of historical two-sided notional, selecting the largest remaining loss.

The next day measures that frozen exclusion on unchanged paper trades. All posted session fees stay
charged. Stress adds one basis point on each traded dollar. Read `paired` for actual turnover retention
and `rolling` for paired totals, including improvement without the best day. Money is in USD micros.
Selection uses the full control history even after a simulated exclusion. This measures the contribution
of existing slots. Replacement trades, changed fills, margin, inference and operating costs require
separate evaluation. This comparison cannot qualify capital or send orders.

## Quote imbalance

The overnight refresh separately tests a long-only signal on the ten approved Jev equities.
Read `pressure` from daily status or `POST /BaynDailySleeves/daily/pressureResult` with
`{"session":"YYYY-MM-DD"}`. This shadow has no order path. Its sample is conditional on
Jev collecting an observation, including decisions that funded nothing. Compare `captured`
with `slots` to see gaps. Missing windows generate no signal. A malformed universe blocks the day.

Starting at the regular open, use the first retained snapshot between one and four minutes
into each ten-minute interval. Require a prior IEX event at most two seconds old, already
ingested, with a positive spread within the entry cap. Choose the largest absolute difference
between bid and ask size divided by their sum. Break ties by ticker. Separate bid-heavy and
ask-heavy signals. Both buy one share after two seconds and exit five minutes later.

Only the overnight audit uses consolidated quotes. Cross the latest prior ask and bid within
two seconds. Conflicting, stale, withdrawn or unavailable marks invalidate that group's total.
`depthCovered` counts pairs showing enough shares on both sides for a hypothetical $10,000
clip sized at the original IEX ask. It gives no credit for additional shares. Dollar results
are in micros. The one and five basis point charges per side are cost scenarios. Actual fills,
impact and incremental portfolio returns remain unknown.

After broker cash settles, use at most twenty consecutive sessions. A group needs five active
days and positive five-basis-point stressed P&L after removing its best day. Freeze the strongest
qualifying group for the next exchange open, otherwise hold cash. The first day and a restart
after a missed open receive no paired credit. Rolling totals count only previously frozen choices.
The two shadows are independent. Do not add their returns or infer a capital allocation.

## Replay evidence

- `s3://agents-artifacts/bayn-research-results/BAYN-AUTONOMY-20261214/ca42a448a42a646064cb329b3105d028769b6a7e2d0007144966cd77a940b762.zip`
- SHA-256 `ca42a448a42a646064cb329b3105d028769b6a7e2d0007144966cd77a940b762`
