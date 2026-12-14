# November 30 performance and execution investigation

## Scope and evidence boundary

This investigation covers the November 30, 2026 regular equity session and the subsequent operational readback.
The initial source and deployed runtime were `7cd4726d908d6da4c08ad77a4b29761f50f3d561`. The existing reviewed
daily-scheduler repair, [PR #16771](https://github.com/proompteng/lab/pull/16771), was merged during the investigation
as `e69b18b8b1a4f4f7a170510553f9f65c3127ffd6` after its CI and exact-commit review passed.
The separately reviewed regular-open dispatch change, [PR #16772](https://github.com/proompteng/lab/pull/16772),
subsequently merged as `4350cc1213624b1fb30b92779353b7395c74f94c`. This investigation's execution observation
repair is integrated with that dispatch ownership and retains compatibility with the November 30 auction receipts.

Evidence comes from read-only PostgreSQL on the standby, current PAPER broker account/order/position GETs,
Restate status, Kubernetes state, Mimir histograms and Loki operational logs. Research tapes and sealed holdouts
were not queried. Existing PAPER execution authority, equity scope, price limits, risk limits and formal gates
remain separate from these operational repairs.

## Actual outcomes

- The main intraday account produced no orders dated November 30. At the post-close readback, positions were flat,
  reconciliation was exact, and there were no unresolved broker mutations.
- The two independent daily PAPER sleeves submitted 22 opening-limit orders: 10 canary and 12 Macro V3. All 22
  expired with zero filled quantity. Each account retained $10,000 cash/equity and zero positions.
- Restate nevertheless reported both daily submissions as `completed`. The implementation had treated the
  broker's order acknowledgement as execution completion.
- The main controller retained 377 cycles for the session: 373 `BLOCKED_UNUSED_ENTRY_EXPIRED` and four `NO_TRADE`.
  These counts describe lifecycle outcomes; they are not counts of missed profitable signals.

No positive performance conclusion follows from a healthy process, successful submission, or an empty account.
Today's outcomes establish missed execution and an evidence defect; they do not establish a profitable strategy.

## Priority 1: main-strategy readiness and checkpoint scheduling

### The morning outage was a baseline-provenance mismatch

From 14:31:04 through 18:16:53 UTC, 9,653 retained controller failure observations reported
`Baseline preparation has no matching native cycle and authority provenance`. The regular-session binding repair
in [PR #16770](https://github.com/proompteng/lab/pull/16770) was already on main when this investigation began.
The initial live runtime verified that exact source revision. The final transient decision failure was at
18:18:00 UTC during the rollout; subsequent failures did not reproduce that baseline-provenance error.

This repair reached the runtime at approximately 10:18 a.m. Pacific, after much of the session had elapsed. The
incident should be assessed against the lost morning execution window, rather than only the later healthy state.

### The remaining repeated work is checkpoint/lease misalignment

The active Pure ETF strategy evaluates completed 30-minute checkpoints. Its readiness already communicates the
next checkpoint. However, an unbound entry attempt retains a 60-second lease. Lease expiry terminates the attempt,
and the terminal handoff immediately discovers another attempt even when the same checkpoint is still pending.

After the baseline repair, retained recovery observations included 275 waits for a completed checkpoint and 153
waits after the final regular-session checkpoint. Four evaluations ended in `NO_TRADE`. The generic expired-cycle
label therefore overstated the amount of useful strategy work attempted.

The four completed checkpoints at 18:30, 19:00, 19:30 and 20:00 UTC all returned `NO_ELIGIBLE_ALPHA_SIGNAL`.
Their eight QQQ/SMH closes remained inside the stored strategy noise-area bands. Each candidate had the required
14 baseline sessions and the actual regular-open bar. Seven had the required recent-bar coverage; SMH at 19:30
had 12 of the required 13 recent bars and was independently skipped. Its price also remained inside the band.
The decisions had no catalyst or risk vetoes, no selected symbols and no order intents. Zero orders at these four
checkpoints is consistent with the retained strategy conditions.

The repair belongs at successor-cycle discovery: retain the original attempt expiry, use the fresh authoritative
calendar and the strategy's existing entry-query eligibility to select the next possible entry window, and combine
that bound with consumed-window state. Active orders, positions, reconciliation and risk-reducing recovery keep
their existing owner and deadlines. Waiting for a checkpoint must not lengthen an existing order's lifetime.

## Priority 2: daily PAPER execution must be reconciled

The old `executeDurablePaperSleeve` persisted `completed` after each planned POST had returned an acknowledgement.
There was no post-open comparison of the retained plan with actual order outcomes and account positions.

The repair separates `submitted` from execution evidence and binds each read-only observation to the exact account,
session, plan hash and original order terms. Terminal unfilled orders must remain incomplete. Partial fills,
missing orders, inconsistent identities, malformed quantities and uncorroborated positions must remain explicit.
The observation path may GET broker state and persist its result; it does not submit replacement orders or change
the execution policy.

Persisted Restate callbacks provide bounded observations after the regular open and, while needed, after the close.
The result must survive subsequent sessions and process restarts. Existing receipts require a verified plan hash
before their bindings can be recovered for a read-only observation.

The integrated opening path stages plans on `daily` and dispatches independently on `macro-canary` and `macro-core`.
Execution bindings, callbacks and retained observations belong to the actual dispatch object. Daily shared reads
resolve the exact session and plan hash, including after a later planning failure, and retain a local fallback for
legacy receipts. This avoids both cross-object exclusive-handler deadlocks and hiding newer execution evidence.
Newly staged plans retain the verified session close for three bounded observations. Already staged opening plans
without that close receive only the two open-relative checks; the worker does not invent a close timestamp.
Missing or contradictory order evidence leaves the total filled-order count unknown (`null`).

Alpaca documents opening orders as eligible for the opening auction only and PAPER fills as quote-based simulations.
Some November 30 buy limits were above the corresponding first-minute opening trade price. That comparison does
not prove a fillable ask at the simulator's evaluation instant. The evidence therefore supports reporting all 22
expired orders; it does not support widening the price limits or claiming that a different policy would have filled.
See [order semantics](https://docs.alpaca.markets/us/reference/postorder) and
[PAPER simulation rules](https://docs.alpaca.markets/us/docs/paper-trading).

PR #16772 changes future submissions to IOC limit orders during the first minute of the regular session, retaining
the frozen share quantities and prior-close price limits. The observer validates those exact IOC terms as well as
the legacy auction terms. Account, funds, inventory, order occupancy, broker-clock and dispatch-deadline checks
remain prerequisites. This policy change has not yet established that the next session will fill or be profitable.

## Priority 3: preserve daily dispatch ownership and the recurring schedule

[PR #16771](https://github.com/proompteng/lab/pull/16771) fixes two concrete failure paths:

- A repeat plan for the same session, or a read failure that cannot establish a new session, preserves the prior
  dispatch journal. A broker acknowledgement may precede visibility in a later broker-history read.
- The following weekday run is armed before current-session broker work. A terminal failure in current work
  therefore cannot drop the future schedule.

The exact reviewed head was `05aceea061795a9e51a5d51d91b90a79c68c3c04`; CI was green and the recorded review approved
that head. The merge leaves account scopes, sizing, price limits and approval rules unchanged.

## Measured infrastructure baseline

Mimir queries used a 390-minute range ending at `2026-11-30T21:00:00Z`. Quantiles are histogram bucket estimates.
Current CPU samples were collected after the session and establish only the inspection-time resource state.

| Measurement                                   |   Mean |     p95 |
| --------------------------------------------- | -----: | ------: |
| IEX quote provider event to forwarder arrival |      — | 45.5 ms |
| Kafka producer latency                        |      — | 33.1 ms |
| Controller scheduler delay                    |      — | 73.4 ms |
| Complete controller pass                      | 1.19 s |  2.42 s |
| Reconciliation persistence                    | 1.00 s |  2.27 s |
| Broker capture                                | 4.66 s |  8.67 s |

The timings overlap; do not sum them into an end-to-end latency. Controller CPU was 57–70 millicores and PostgreSQL
CPU 63–71 millicores at inspection. Latest projection diagnostics showed zero partition lag, zero queued records,
and zero retained rejects. These measurements do not support hardware saturation as the primary cause.

Keep feed labels when evaluating arrival age. Combining IEX with `delayed_sip` produces a misleading aggregate near
16 minutes. IEX minute-bar event age was approximately 65.2 seconds at p95 because the source timestamp identifies
the minute's opening instant; this is approximately 5.2 seconds after the minute closes.

Representative queries, evaluated at the end of the regular session:

```promql
histogram_quantile(0.95, sum by (le, feed, channel) (increase(torghut_ws_market_data_lag_ms_bucket[390m])))
histogram_quantile(0.95, sum by (le) (increase(torghut_ws_kafka_send_latency_seconds_bucket[390m])))
histogram_quantile(0.95, sum by (le) (increase(bayn_scheduler_delay_seconds_bucket[390m])))
histogram_quantile(0.95, sum by (le, stage, operation) (increase(bayn_operation_duration_seconds_bucket[390m])))
```

### Source coverage and existing recovery

Late-session generic 30-bar diagnostics had complete QQQ windows in 480/742 samples and complete SMH windows in
136/742 samples. Matching native features were present in 734/742 and 682/742 samples respectively. The native
input contract validates the requested feature's actual window: an incomplete generic diagnostic window is not
proof of an inadmissible strategy input.

There were 385 successful regular-session recovery scans examining 129,589 overlapping returned bars, with zero
additional bars to republish and zero failed or timed-out scans. These are overlapping scan counts. Existing
recovery already republishes missing provider bars and records delivery after Kafka acknowledgement. Replacing
missing IEX observations with fabricated bars would invalidate the source contract.

## Separate archival-data fault

The adjusted-daily publisher failed its November 30 23:30 UTC execution with HTTP 401 on Alpaca `/v2/calendar`.
All four attempts failed before publication. The latest successful execution was November 27 at 23:30:47 UTC;
read-only manifest metadata showed the latest publication date as November 27 and finalized time as
`2026-11-27 23:30:29.762`.

The publisher retains the legacy `torghut/torghut-alpaca` SealedSecret. Its credentials differ from the healthy
Bayn binding, and no verified replacement credential or account-ID binding was available. Substituting Bayn's
credentials would change identity without proving equivalence. Recovery requires a valid credential for the same
verified Torghut account through the existing secret-sync path, or an explicitly authorized identity migration.

This is an archival publication problem. The active intraday path has no `SIGNAL_*` snapshot binding, and daily
sleeves read their own Alpaca inputs. It does not explain the 22 expired orders or the morning baseline failure.
The existing publication-missed alert remains the owning alert.

## Verification boundary

Source changes must pass focused failure-path regressions and the Bayn component gates, then follow reviewed merge,
immutable image publication, Kargo promotion and runtime verification. A future profitable session cannot be inferred
from these repairs. Runtime acceptance should verify the exact build, unchanged PAPER mandate, fresh reconciliation,
next checkpoint/schedule, and a read-only reconciliation of the retained 22 expired orders without additional broker
mutations.
