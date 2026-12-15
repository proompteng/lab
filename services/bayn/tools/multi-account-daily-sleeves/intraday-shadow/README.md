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

Protocol v3 freezes the cohort on the first warmup tick, 15 minutes before the open. Until then
`status` shows the scheduled day and policy with a null challenge. The revision binds before any
warmup reads and survives retries. An early or late plan, an interrupted series or mixed revisions
cannot qualify. Prior keys remain untouched.
No shadow allocation grants execution authority.

## Replay evidence

- `s3://agents-artifacts/bayn-research-results/BAYN-AUTONOMY-20261214/ca42a448a42a646064cb329b3105d028769b6a7e2d0007144966cd77a940b762.zip`
- SHA-256 `ca42a448a42a646064cb329b3105d028769b6a7e2d0007144966cd77a940b762`
