# Bayn

Bayn is a single-writer trading service. Restate schedules one account-keyed controller; pure TypeScript decides
what should happen; Effect runs bounded, cancellable work; PostgreSQL stores execution truth; TigerBeetle stores
accounting truth; and the broker adapter performs authorized execution.

Current entry scope is **equity-only**. Retained crypto positions keep protection, risk-reducing exits,
reconciliation and accounting. The scope is enforced by
[`currentEntryMarkets`](src/execution/trading-scope.ts), independently of the broader retained mandate.

The active strategy supports equity long and short positions. Short entries require the protocol's direction
policy, fresh broker account and asset eligibility, and the same durable grant and risk checks as long entries.
[Stock-short research and accounting](../../docs/bayn/stock-short-research-2026-11-13.md) retains the earlier research
context; the current [protocol](src/jev/protocol.ts) and [short eligibility checks](src/execution/equity-short.ts)
define executable behavior.

## Start here

The [tools directory](tools/) groups commands with their tests. Use `reports/` for scorecards and audits,
`operations/` for cutovers and maintenance, `market-data/` for history and feed checks, and `ontology/` for
catalog publication. Strategy studies live under `research/` by subject. Each portfolio runner owns its CLI.
Build and test drivers live in `ci/`, frozen-control tooling in `control/`, Jev tooling in `jev/`, and
performance measurements in `benchmarks/`. Import Bayn modules from the service root, for example
`@/src/hash` or `@/tools/research-lib/calendar`. Research files at the top level are inputs whose paths and contents
are recorded in published experiment freezes.

See the [Bayn documentation index](../../docs/bayn/README.md) for production runbooks, architecture, and retained evidence.

| Task                                          | Reference                                                                                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand current entries, pricing and exits | [Active strategy](#active-strategy), [strategy protection](../../docs/bayn/strategy-protection.md)                                              |
| Change execution or recovery                  | [Execution contract](#execution-contract), [runtime architecture](#runtime-architecture)                                                        |
| Trace broker captures, freshness or quota     | [Broker observation owner](#broker-observation-owner), [Valkey materializations](#required-valkey-broker-materializations)                      |
| Inspect source availability                   | [Market data](#market-data), [Webull ingestion](#webull-live-ingestion), [streaming guide](src/market-data/streaming/README.md)                 |
| Operate or release Bayn                       | [Operations](#operations), [delivery](#delivery), [cycle runbook](../../docs/runbooks/bayn-cycle-operations.md)                                 |
| Read status or diagnose an outage             | [Endpoints](#endpoints), [cache runbook](../../docs/runbooks/bayn-cache-observability.md)                                                       |
| Evaluate economics or a proposed strategy     | [Profitability goal](#profitability-goal), [replay and backtesting](#replay-and-backtesting), [research](#independent-jev-instruction-research) |
| Qualify daily intraday PAPER evidence         | [Profitability master playbook](../../docs/bayn/profitability-master-playbook.md)                                                               |
| Review readiness for live capital             | [Paper-to-live graduation gate](../../docs/bayn/paper-to-live-graduation-gate.md)                                                               |
| Attribute weekly intraday PAPER results       | [Weekly attribution](#weekly-attribution)                                                                                                       |
| Maintain the research knowledge catalog       | [Auto Ontology seed and standby onboarding](../../docs/bayn/ontology/README.md)                                                                 |
| Build and validate a change                   | [Package scripts](package.json), [validation](#validation), [service guide](AGENTS.md)                                                          |

## Core contracts

- **Evidence precedes action.** Entries require verified source identity, completed bars, current quotes and complete
  inference evidence within the original deadlines. Candidate exclusions stay explicit; they never become invented
  bars, zero-cost requests or successful decisions.
- **Authority is separate from readiness and research.** Execution requires the exact durable account, source,
  image, strategy and risk-policy grant within the configured capability ceilings. A healthy pod, reconciled ledger,
  model judgment, research result or promoted image grants no capital authority.
- **One writer owns mutations.** Intent identities and mutation reservations commit under the account writer fence
  before broker I/O. Uncertain outcomes go through deterministic lookup and exact reconciliation before new exposure.
- **Accounting is durable and exact.** PostgreSQL evidence and TigerBeetle records must reproduce the expected
  identities, quantities, costs, fees and balances. Retained financial codecs and migrations preserve historical
  bytes and hashes. Unsupported historical execution evidence stays explicitly unknown.
- **Recovery precedes new entries.** Bound positions, unsettled orders and unresolved mutations keep their recovery
  owner. Operator holds remain held. Daily loss, cumulative drawdown and gross-turnover history survive worker,
  policy and strategy changes.
- **Costs and qualification stay explicit.** Known execution and operating costs are deducted; missing costs remain
  unknown. Prospective economic acceptance and operational reliability use their registered evidence contracts.

The [compiled Jev protocol](src/jev/protocol.ts) defines the active model, input, and execution settings. The
[v42 cutover](../../docs/bayn/risk-symmetry-cutover.md) records the reviewed release and authority transition.
The [pre-chart feasibility contract](../../docs/bayn/pre-chart-feasibility.md) explains when Bayn rejects a proposal
before paid inference.

This guide describes current source behavior. Historical implementation notes remain in the
[pre-cleanup revision](https://github.com/proompteng/lab/blob/ce24661870dd490c1fac592227f77027f7c6ddab/services/bayn/README.md);
earlier activation recipes remain in the
[prior guide](https://github.com/proompteng/lab/blob/55f1aad1e416e03ba4c3a7b9ce14ab2a20b7c4fc/services/bayn/README.md).
The [October 17 investigation](../../docs/bayn/archive/crypto-entry-research-2026-10-17.md) retains its reproduction and cost
evidence. Historical recipes and measurements do not establish current deployment, authority or profitable edge.

## Xenon PAPER execution

Use **Opening Xenon** for the opening basket and **Rolling Xenon** for subsequent 15-minute opportunities.
The recorded `P2_MID_SEMI`, `P2_MID_ETF` and `P2_EXIT` tags identify the later phase for historical replay.
Incident priorities use Critical and High.

At 09:32 New York time a new basket needs enough decision windows to submit both sides. A verified zero-fill
cancellation permits another attempt on a later bar. A protected opening fill directs the next decision to the
missing side. If only that leg remains after the final decision and quote expire, a fresh reconciled snapshot
can request `XENON_UNMATCHED_OPENING`. An ambiguous order or another fill prevents this inference.

Rolling Xenon uses completed bars. The first signal includes the 10:15 bar and is eligible after 10:16.
Use the broker calendar to determine the last signal, grace window and exit. A 13:00 close has nine origins
through 12:16, grace through 12:18 and a phase exit at 12:51. Treat eligibility, selection, broker acceptance,
partial fills and completed trips separately.

For exits, match both [Alpaca bracket children](https://docs.alpaca.markets/us/docs/orders-at-alpaca)
and recheck the remaining position and open orders before submitting a close. Measure time from stop cancellation
to closing submission and final fill. Any conflicting fill requires reconciliation. If an approval expires,
compare its lifetime with synchronous commit time, replication backlog and the vacuum log for the
`native_arrival_chunks` TOAST relation. Preserve the approval deadline and synchronous durability.

## Weekly attribution

The daily Jev scorecard binds the strategy protocol from verified decisions, including sessions without fills.
Use `sessions[].trading` for gross realized P&L, direct fill fees, posted cash debits and settlement status.
`sessions[].netMicros` and the daily worker's `intraday.netRealizedMicros` deduct both fee types once.
Cash belongs to the trading date even if it posts the next morning. Pending or awaited postings leave trading
net null, not zero. An estimate is not a charge. Trading net excludes operating and inference costs.
The live audit's session ledger shows the booked result so far, even when provisional.

Compare `protocolCohorts` by full hash: several v59 policies share a sleeve. `settledNetMicros` covers only
the settled sessions; `netRealizedMicros` requires the entire cohort. A mixed session cannot earn protocol credit.
For Xenon, `byBasket` and `byPolicy` are two views of the same fills, not additive. Their `afterDirectFeesMicros`
excludes unallocated session cash. A partial execution stays with its entry; a rebuy after flat starts a new
leg. Basket minutes refer to the original signal window, not the retry time. Policy rows use the admission,
risk and ranking recorded for that decision, never today's flags. Missing policy evidence stays unverified.

The audit reads every Xenon no-trade decision and checks each against its recorded protocol. For v59 and v60
sessions, `xenonAttribution` covers matched-decision Jev filter outcomes (counterfactual `CONVICTION` only for
actual `VETO_ONLY` decisions, usable vs unusable receipts, and basket-hedge drops), Opening/Morning-overlay/Rolling phase gross P&L with unhedged opening
legs, single-symbol concentration, entry order cancellations, and modeled session-date vs resumed 2027 TAF fees
alongside unallocated posted/pending broker fees. In the opening conviction replay, `eligibleLegs` (pre-basket) and
`admittedLegs` (post-basket) are reported separately alongside `vetoOnly`, `unfiltered`, stop-limit gap-through
unpriced reasons, and `markedOnly` concentration/hedge diagnostics. A missing observation still blocks verification
even when the corresponding inference request survives. Weekly Jev slippage
uses the sample-weighted mean of daily summaries. Multiple daily medians cannot recover a pooled median.
The B0 thresholds and 20-session rule apply only to the historical ETF cohort. The daily scorecard rejects
qualification inputs. Jev requires a [registered forward assessment](src/system-assessment/README.md) with
prospective session boundaries, costs, risk, controls and statistical evidence.

The daily worker schedules evening scorecard runs and fee refreshes under `BaynDailySleeves/daily`.
For closed v59 and v60 trades, `positionGains` compares booked gross P&L with full-size IEX bids for longs and asks for shorts.
The broker mark, the quotes recorded on each `HOLD` and the archive are reported separately. Only the broker
mark explains the account display. It has no depth and cannot trigger a reversal. The controller records each
eligible position independently, including when another position determines the next wake. An absent observation
stays missing. The archive samples every three seconds between the last entry and first exit fill. Quotes must have arrived
by the sample and be at most two seconds old. Compare `samples` with `possibleTicks` before interpreting peaks.

`positionGains.jointExposure` starts a separate window whenever the set of held positions changes.
It measures two or more fully entered positions strictly between fills. `partialFillTicks` counts skipped
ticks inside partial entries or exits. Each window shows long and short entry notional and the gross
gain or loss at simultaneous received IEX bids for longs and asks for shorts. `synchronizedTicks` requires
a fresh quote for every leg at the same grid time. `allLosingTicks` counts when each leg was underwater.
Shallow prices can measure exposure. Only `fullSizeTicks` had enough displayed shares across all legs,
and `confirmedTicks` also passed the retrospective exchange check. Neither check changes the risk path.
Peak and trough stay null without a simultaneous mark. Drawdown needs two marks and measures the largest
decline from an earlier mark. Gaps can hide larger moves. These marks give no fill or hedge credit.

For a verified original bracket release, `exitTiming` separates the exit request, canceled children, submission,
first and final fills, observation and ledger availability. The request starts when Bayn records its cancellation
command. The submit clock records an attempt. It cannot establish when a replacement was working at the broker.
An unsupported close or missing evidence leaves a reason. The final close plan alone cannot identify a prior
phase or maximum-hold trigger. A matching controller pass can supply the original decision and cancellation
acknowledgement. `exitWindows.boundary` identifies the split. It uses `TRIGGER_OBSERVED` when the first trigger
is verified and `EXIT_REQUESTED` when only the command is verified. `beforeExit` covers confirmed quotes strictly
before the split. `duringExit` runs from that time until the first fill, exclusive.
A negative `peakLessActualMicros` means the actual gross close beat the
best observed gross mark in that window. Missing marks stay null.
In each window, `sampledFloors` shows the highest minimum gross across consecutive confirmed samples
spanning 3, 15 and 30 seconds. A 15-second span requires six full-size observations. A missing or
withdrawn quote breaks the run. Ties keep the earliest run. A null `best` means no complete run.
The archive cannot establish continuous depth between samples or guarantee a fill.

The reversal study looks for a gain of at least 30 basis points followed by a loss of half that gain at or after
75 minutes. It stops forming new triggers at the verified split. It checks later marks at 3, 6, 12, 30 and
60 seconds with up to 9 seconds of slack. It selects the first received full-size quote in each window.
If exchange depth had already disappeared at that price, the estimate stays null. A late update cannot select
a later quote or change a decision. The review includes estimates
with 2 and 5 basis points of extra exit cost. Missing marks stay null. A peak is known only in hindsight.
These comparisons cannot issue orders or earn promotion credit. The actual scorecard retains its fees and fills.

The evening scorecard refreshes after fees post. A late zero-fill replacement can use the following morning's
latest exact flat reconciliation before 09:30 New York time. The original session bounds still determine orders
and fills. A failed Friday refresh gets one weekend retry before 07:20 Monday, with fresh matching cash,
a verified next open and no intervening orders or fills.

Run the [Jev downside sensitivity tool](tools/research/execution/jev-downside-replay.ts) offline with
`bun services/bayn/tools/research/execution/jev-downside-replay.ts /private/tape.json`. The input contains
opening equity and fees in microdollars, the feed, completed trades, minute bars and optional partial-minute
price ranges. Use matching trade conditions for the partial minutes and bars. The tool preserves actual fill
prices and all fees when shrinking sizes or excluding shorts. A price crossing alone cannot establish a fill.

Run `bun services/bayn/tools/research/execution/rolling-markouts.ts /private/tape.json` to measure the
price move after each rolling proposal. Keep the input and output private. The [test fixture](tools/research/execution/rolling-markouts.test.ts)
shows the JSON shape. Use integer microdollars, whole shares and UTC timestamps with up to nine fractional digits.

- Choose the decision `feed` (`iex` or `sip`), a per-proposal `capMicros` (null uses the target), `delayMs` from
  the signal bar close to entry, `holdMs` from entry to exit and `maxAgeMs` for both price samples.
- Set `exitRetryOffsetsMs` to `[]` for the fixed horizon alone. To study delays, specify up to five increasing
  whole milliseconds from 1 to 60,000 measured from the **original** exit time. Include the latest book for
  each attempt. The first adequately sized quote must have a new exchange event after the prior attempt.
- Supply ordered `sessions` with regular `openAt`, `closeAt` and `windows`. Include one slot per rolling
  checkpoint in order, including on early closes. Use null for no signal, `"MISSING"` for absent evidence
  or null for the entire windows array if the session is unavailable.
- Supply the first proposed leg from the first nonempty attempt in each window. Use its zero-based
  `minute` from the open, `observedAt`, `symbol`, `side`, `originCloseMicros`, `targetMicros` and the
  same symbol's `quotes`. Include withdrawals and the most recent book available at each cut. Each
  quote carries `symbol`, `eventAt`, `ingestedAt`, `bidMicros`, `bidShares`, `askMicros` and `askShares`.
- Set `execution` to `OBSERVED` to price both samples from quotes Bayn had received. For a historical
  broker price comparison, use `HISTORICAL_SIP` and supply a separate `historicalSip` array on every
  proposal. These quotes omit `ingestedAt` and must strictly precede each sample on the exchange clock.
  Include an empty array for missing coverage. The decision limit and share count still come from the
  original observed feed. Historical quotes cannot supply a missing decision or establish local arrival.

The study sets the limit at the displayed touch seen at proposal time and checks the grace price guard.
It requires sufficient displayed shares at both samples and a new exchange event after entry. `matchedOnly`
includes midpoint movement, spread crossing, turnover and modeled session fees for pairs it could price.
An exit failure stays in `counts` and `unpricedExits` with its entry price, quantity and any later price.
`unresolvedEntryMicros` sums the entry value still missing an exit after all attempts. This measures gross
entry value across isolated trades. It cannot identify concurrent exposure. The separate `allEntries` result
recalculates the session fees once, including recovered exits. It is null if any window is missing, any
entry has no exit or there were no entries. The study assumes independent proposals and cannot
establish fills, borrow availability, Jev approval, portfolio returns or prospective profitability.

Run the intraday weekly attribution report offline against the retained [intraday audit](../../docs/bayn/live-profitability-audit-runbook.md).
Supply one audit JSON for a Monday–Sunday week (schema `bayn.weekly-attribution-report.v2`).

```sh
bun services/bayn/tools/reports/weekly-attribution/bayn-weekly-attribution-report.ts \
  --audit /private/intraday-week.json \
  --format markdown
```

Use `--format json` for machine-readable output. Optionally pass `--scorecard` with the daily qualification scorecard's
JSON output. The report checks overlapping audit hashes and includes in-week registered sessions in the coverage;
it displays the upstream qualification gate separately because that gate can cover more than one week.

- **Economics:** Intraday net is audited realized P&L after booked fees for flat, reconciled sessions.
- **Slippage:** The weekly B0 comparison uses pooled unrounded round trips. A weekly mean or median over 2.5 bp is a
  breach; equality cannot qualify and does not clear a failing daily live audit.
- **Badges:** `BREACH` takes precedence for reported audit failures or over-budget slippage. `WATCH` covers missing
  evidence and nonpositive net. `QUALIFYING` describes the supplied evidence, not the multi-week scorecard gate or
  permission to trade. Unavailable metrics are `null`, never imputed.

**Knowledge proposal.** Add `--emit-knowledge-delta /private/knowledge-delta.json --source-commit <full-git-sha>` to
create a new private file. Pass the actual source revision used for verification. The rules-only v1 proposal includes
only aggregate findings from verified audit samples. No verified finding means no file. The tool never copies
receipt identifiers or prose into the proposal and never writes to the ontology, database or broker.

## Webull live ingestion

`BAYN_KAFKA_WEBULL_BARS_TOPIC=dorvud.webull.raw.v1` adds native Webull captures to the existing equity Kafka
consumer. The controller records completed M1 context in its immutable streaming snapshots. It does not query
ClickHouse on this path. HTTP bars, MQTT messages and collector gaps retain their original identities. MQTT
messages do not become bars or executable quotes.

The consumer checks the native payload hash, exact decimal OHLCV, real-time entitlement marker, requested symbols,
completed recovery window and producer clock. Only the latest completed minute is eligible. Its first consumer
arrival must be within ten seconds of minute close and before the observation. Recovery polls cannot refresh that
arrival; a late correction removes the current minute until a subsequent eligible observation. Scoped bar gaps and
invalid captures withhold optional context without invalidating IEX inputs. Missing symbols remain explicit.
Candidate snapshots retain independent Webull observations for IEX-excluded candidates so coverage comparisons
include those cases. Their original IEX exclusions still prevent signal construction and trading.

Snapshots retain each selected capture once, with native bytes, Kafka coordinate, consumer sequence and arrival.
Recorded replay verifies that proof again. `Kafka Webull minute bars incorporated` logs measure the real consumer
arrival delay, including late inputs. The existing streaming diagnostics command also reports Webull coverage.
Historical diagnostic reads establish arrival at the diagnostic consumer only, not availability to an earlier decision.

Producer-clock rejections include validated collector receipt and Kafka timestamps, their signed difference,
the permitted 5,000 ms difference and the observed ordering. These diagnostics do not attribute a queue or clock
cause. The existing clock bound, independent ten-second first-arrival cutoff and context withholding remain enforced.

Current candidates carry `webullContext` in numerical input v24 and final proposal evidence v2. It contains one independently
labeled completed M1 bar for the candidate, with exact native decimal strings and original receipt timing. The
existing snapshot proof supplies it; no new query or service runs on the decision path. Jev questions explicitly
consider this supplemental observation. Unavailable context is `null`. IEX remains the chart, execution-price and
liquidity source, and its original candidate exclusions still apply. Nasdaq Basic and IEX retain separate prices
and volume. Activation follows the [Jev v53 cutover](../../docs/bayn/v53-protocol-cutover.md) and reviewed mandate procedure.
The acceptance boundary is a deployed consumer receipt, regular-session completeness and latency measurements, then
a comparison against IEX using recorded availability. Better returns require separate economic evidence.

## Webull archive comparison

`bayn-webull-research` reads the normalized Webull archive and compares completed M1 bars with the current Alpaca
IEX archive. It is a read-only research/scanner input. Reports remain `UNQUALIFIED`; the command has no broker,
model, order or capital capability. It uses the existing `BAYN_CLICKHOUSE_URL`, `BAYN_CLICKHOUSE_USERNAME` and
`BAYN_CLICKHOUSE_PASSWORD`. The existing `bayn` user needs SELECT on the projected
`signal.webull_research_events_v1` view, which excludes native payload bytes.

Build with `bun run --filter @proompteng/bayn build:research`, then run
`bun run --filter @proompteng/bayn webull:research --input input.json --output new-report.json`.
The production image also provides `bayn-webull-research`.

```json
{
  "startAt": "2026-11-03T14:30:00.000Z",
  "durationMinutes": 30,
  "evidenceAsOf": "2026-11-03T15:00:10.000Z",
  "selection": { "kind": "symbols", "symbols": ["AAPL", "NVDA", "SPY"] }
}
```

Use `"selection": { "kind": "catalog" }` for all symbols represented in captured requests. A five-minute catalog
window fits a full supported sweep; narrow longer windows if any query exceeds 100,000 rows. The command fails on
truncation, malformed rows, future windows or query timeout and refuses to overwrite output. Windows are minute-aligned,
1–360 minutes, and bounded by collector receipt as well as completed bar time. Optional `evidenceAsOf` sets a separate
receipt cutoff for both feeds, from window end through six minutes after it; it defaults to window end and cannot be
in the future. The report hashes its content and
retains exact decimal OHLCV, receipt/archive nanoseconds, payload hashes, UUIDs and Kafka coordinates. Recovery repeats
collapse by provider/feed/symbol/minute/session, retaining the latest received revision and its observation count. Counts include repeated recovery responses or Kafka publications.

Research report v2 also retains the earliest valid collector receipt and its capture UUID, payload hash and Kafka
coordinate separately from the latest revision. Per-symbol and total `collectorTiming` counts compare that first
receipt with minute close using the same inclusive ten-second budget as live context. The comparison retains
nanosecond precision at the boundary, and repeated recovery polls cannot improve a minute's original timing.
The report retains every requested symbol/minute slot. Only slots whose full ten-second budget has elapsed by
`evidenceAsOf` enter the eligible denominator: late, missing and conflicting minutes remain explicit. Other slots
remain `pendingMinutes`, separately from missing data. The default cutoff leaves the final minute pending; using
window end plus ten seconds closes that budget without changing the completed-bar window.
Closed or inactive periods still occupy slots; this diagnostic does not infer a market calendar or expected trades.
Catalog selection covers only captured symbols. Collector timing is a necessary upstream measurement, not evidence
of actual Bayn consumer availability; a timely collector receipt can still reach the consumer too late. The retained
first receipt can precede a later price correction and does not qualify that correction's availability.

Coverage keeps `EMPTY`, `EXCLUDED`, `OMITTED`, `REJECTED` and missing-request states explicit. Freshness is measured
from bar start with a six-minute budget; an empty response does not establish a fresh bar. Gap captures remain in the
report. The captured request catalog does not prove that every listed symbol is entitled or has traded. Existing raw
rows written before normalization have empty normalized arrays until an explicit, provenance-preserving replay.

Comparisons match symbol and UTC minute while retaining Webull Nasdaq Basic and Alpaca IEX labels, sessions and
provenance. Webull decimal text stays exact; Alpaca's existing archive stores Float64, and the report states that
precision difference. Price and volume differences can reflect venue coverage. Missing sides remain explicit.
This is a current retained-archive research export with a collector-receipt cutoff; it cannot establish what Bayn
could have read historically and cannot serve as a qualified backtest or live decision snapshot.

## Profitability goal

**Produce repeatable positive profit after all costs, within the registered risk limits, using the smallest
understandable system that meets its original deadlines and reliability requirements.**

The [October 6, 2026 research review](../../docs/bayn/archive/recent-strategy-research-2026-10-06.md) compares recent candidate papers, their data vintages, execution assumptions, and fit with Bayn. Its shortlist is research context and grants no qualification or capital authority.

The [November 7 paper-edge campaign](../../docs/bayn/archive/paper-edge-research-2026-11-07.md) starts with exact-source CosmosAlpha reproduction and examines new factor-search and wallet-flow mechanisms. Its reference design does not register a prospective economic period or authorize a strategy change.

Demonstrate repeatable positive net profit after execution, inference, data, infrastructure, and research costs on
untouched prospective sessions. The active [TypeScript acceptance policy](src/jev/acceptance.ts) requires positive
fully costed profit and positive absolute and paired lower bounds over the exact registered calendar. It has no
fixed session count, activity or turnover quota, dollar profit hurdle, control-profit multiple, or mandatory stress
scenario. Allocation and loss limits come from the registered source-approved risk policy. Current qualification
uses conditional Hoeffding bounds with prospectively registered policy supports and matched controls. The causal
filtration, conditional mean model and bounded-support assumptions must be fixed before the first open; observed
returns cannot establish those assumptions. Retained assessments reproduce their original statistical methods.
Operational reliability remains 99.9% independently for eligible classes, with zero safety violations and complete
realistic evidence. An assessment grants no capital authority.
See [current and retained acceptance rules](../../docs/bayn/jev-migration-validation.md#economic-acceptance).
Historical contracts and assessment receipts retain their original terms and hashes; prospective attempt numbering
continues across the policy change.

Profit is the outcome; correctness and reliability are acceptance requirements. Engineering work serves that goal:

- **Performance:** measure quote receipt through decision and broker acknowledgement, including p50, p95 and p99
  latency, original-deadline misses, CPU, memory and database work under representative load. Count scheduled work
  that never starts. Retain the original freshness, admission, inference, submission and recovery deadlines.
- **Simplicity:** keep one owner for each mutable fact and one authoritative representation at each trust boundary.
  Remove redundant work and replaced paths while preserving required validation, durable evidence and authority
  rechecks. Add abstractions, dependencies or configuration only for a demonstrated current requirement.
- **Functional code:** keep deterministic domain decisions pure and immutable, with plain values for total code and
  explicit validation failures. Use Effect for typed I/O, bounded concurrency, cancellation and scoped resources,
  following the [service guide](AGENTS.md). Make state transitions and failure behavior directly traceable.
- **Change acceptance:** state the concrete problem, establish a representative baseline, make the smallest coherent
  change and verify its effect and relevant failure paths. Preserve bytes, hashes and accounting contracts when
  optimizing. Report microbenchmark gains separately from end-to-end and economic results; retain inconclusive work
  as inconclusive. Freeze strategy changes before their untouched prospective comparison.

The immediate priorities are reliable recovery and complete cost accounting, then the existing
[`matched-entry study`](../../docs/bayn/matched-entry-study.md) to test Jev's incremental value under common timing,
sizing, and exits. Historical trades are development evidence. A selected confidence score, a positive day, or an
engineering improvement cannot complete economic qualification. Freeze any candidate revision and its cost and
execution assumptions before its next untouched evaluation; retain failed and inconclusive attempts. Preserve the
current broker, capital, and risk limits throughout this work.

The [retained session export](../../docs/bayn/study-evidence-export.md) supplies complete native Jev observations,
plans and results for these diagnostics through a bounded read-only command. It retains exclusions, abstentions,
pending results and no-batch cycles; its receipt explicitly remains unqualified.
The [net-edge research notes](../../docs/bayn/net-edge-research.md) connect the current feed, model and execution
assumptions to primary research and define which hypotheses still require an untouched economic experiment.

The offline [equity edge screen](../../docs/bayn/equity-edge-screen.md) compares thirteen fixed bar-based hypotheses
under chronological partitions, native fee scenarios and serial capital accounting. It retains rejected trials and
missing coverage, never promotes a strategy, and does not substitute historical bars for original arrival/quote evidence.
Run it only in a separate research process; it is not part of the live service or its strategy selection.

## Internal APIs

The reconciliation owner retains the last verified accounting history in memory. For each fresh PostgreSQL row,
it compares the complete transaction, broker fill, and prior inventory before reusing an immutable ledger plan.
Changed inputs require reconstruction. Each reconciliation verifies current receipts and reads TigerBeetle to
check the complete account. The [accounting-verification benchmark](tools/benchmarks/benchmark-accounting-verification.md)
measures reconstruction and reuse on the same synthetic history.

The [fee-validation benchmark](tools/benchmarks/benchmark-fee-validation.md) measures dated fee and entry-economics work.
Schema predicates are reused and fill totals are accumulated in one pass; exact fee caps, rounding, and separate
crypto cash and coin charges retain their existing behavior.

Accounting-history reads combine posted inventory debits only when account, symbol, and the exact PostgreSQL
effective timestamp match. Every history row still passes full accounting verification on each read. The
[reconciliation-history measurements](tools/benchmarks/benchmark-reconciliation-history.md) record SQL timing and exact-result
comparisons, separately from complete reconciliation or trading performance.

Internal functions use a single data-first calling convention. The execution worker uses the recovering native runtime
adapter, and its tests exercise that same adapter. The current execution model is defined directly in
`src/strategy/intraday-market.ts`. Historical wire decoders and the daily snapshot readers remain available for
retained financial evidence; they do not select a live strategy or create current execution authority.

Streaming and simulated snapshot replay strictly parses the supplied manifest and fully reconstructs its source
rows and original cut. It hashes all supplied non-identity fields once against the reconstructed content commitment,
then checks both supplied identities against the reconstructed content hash and snapshot ID. The reconstructed
commitment already covers every nested cut field; repeated subtree and whole-manifest hashes are unnecessary.
Direct replay also binds the complete supplied metadata. Nothing is cached across calls or accepted merely because
its self-reported hashes are internally consistent. This reduces verification work without establishing a complete
generation report's latency budget or economic qualification.

After a complete entry target has passed source verification, execution-document validation projects its original
quotes in canonical event/topic/partition/offset order rather than replaying the entire observation again for each
selected symbol. Current and retained protocols use the same projection. Changed source rows still fail full target
verification, and funding, pricing, authority and deadline checks remain unchanged. The
[native quote-projection benchmark](tools/benchmarks/benchmark-decision-quote-projection.md) records fixture measurements,
exact-output comparisons and their limits; it does not establish live latency or a complete report's runtime.

The [intraday execution audit](tools/benchmarks/benchmark-intraday-pricing.md) measures quote-only reads and the PostgreSQL
submit-containment check. A retained signal and its execution pricing must bind the same feed and topics; a
separately verified SIP cut cannot reprice an in-flight IEX signal.

## Runtime and research images

`bayn` contains status, execution, activation, projection and operating diagnostics. It retains the private
`bayn-forward-performance` financial report. Its replay executable and compiler-dependency receipt also remain
in the trading artifact: candidate qualification verifies them against the actual trading image digest.
`bayn-control-opening` also stays in the trading artifact. Opening capture and its read-only `--check` preflight verify
the deployed candidate's embedded build, capital request, bound authority generation, and frozen plan. The binary cannot
run under a research image identity. See [control portfolios](../../docs/bayn/control-portfolios.md#bind-a-frozen-plan-to-native-opening-evidence).
`bayn-research` contains the research server, GEPA, replay and study
commands, frozen-control compiler receipts, Python, Git, Bun and Crane. The research artifact also owns
`bayn-system-assessment`; `--system-*` qualification flags are removed from the financial-report command.
Both artifacts must pass native architecture builds and publish successful receipts from the same source and CI run
before Kargo can promote either workload. Their existing credentials and network policies remain separate.

## Reproducible image dependencies

The Bayn Nix dependency build normalizes the two CLI symlinks in the
`browserslist` / `update-browserslist-db` dependency cycle before verifying its fixed-output hash.
Bun's isolated installer can omit these links in otherwise identical locked installs. Normalization preserves
package contents, rejects unexpected links or missing targets, and is idempotent. The dependency-input CI check
exercises all four link-presence combinations; both native image builds still verify their exact dependency hashes.

## Risk-query performance

Migration 117 indexes the native New York session-opening and historical peak-equity queries. Both retain their
original account, observation cutoff and deterministic ordering. They do not replace financial evidence with a cache,
rewrite valuations, reset a session loss or change any capital limit. Executed-plan regression checks include foreign
accounts, future marks, equal-time marks and both daylight-saving transitions. Reconciliation phase spans separate
fee posting, accounting verification, comparison, recording and risk-context reads from transaction commit time.

## Required Valkey broker materializations

Bayn uses Effect's native `@effect/platform-node/NodeRedis` binding for authenticated
TLS connections. The API and execution worker require the connection ConfigMap,
password Secret and client certificate at startup. The small `ValkeyCache` adapter
adds the `bayn:` namespace, bounded values and expiry, command cancellation and
replica acknowledgement. Scope exit destroys outstanding socket work before the
native binding closes its client.

Initial acquisition retries native `ECONNREFUSED` and `ConnectionTimeoutError`
failures at most twice, one second apart. Each failed acquisition closes before
the next attempt. Authentication, TLS identity and configuration failures fail
immediately. The retry boundary ends before the cache service is exposed.
Each acquisition has a two-second budget covering TCP, TLS and the RESP handshake.
Cancellation aborts the native connection and awaits its settlement before closing
the layer scope. Healthy idle connections have no socket inactivity timeout or
periodic ping; the existing one-second command deadline detects stalled work.

Each command owns that connection through reconnect, its request, and cancellation;
`SET` and its replica `WAIT` stay together. Observation publication pipelines its
bounded pair of immutable payloads under one connection owner, then acknowledges
both writes with one replication barrier before publishing their database references.
Neither write is replayed after a failure or cancellation. Queued commands retain the one-second
deadline, and interrupting a queued caller does not close an active caller's socket.
Reconnect happens on the next command rather than in a competing background retry.
Replica acknowledgement uses 250 ms waits on the owned connection for the remaining
one-second command budget, without repeating `SET`. Missing acknowledgement at that
deadline cancels the outstanding work and fails publication. A deadline after a
negative acknowledgement retains that replication failure as its cause.

The pinned Redis client patch gives each connection attempt a native TCP/TLS
abort signal. Scope closure or command cancellation closes a socket that is still
connecting, and a cancelled attempt can only tear down its own socket. A caller's
abort signal remains active alongside this ownership signal.

Publication-failure logs report only allowlisted dependency, operation, failure-category
and cause-category fields. An operation deadline remains distinct from a previously
observed missing replica acknowledgement; the latter does not identify a later stall's cause.
Verified native timeout/socket-close errors have their own categories. Other command
failures use `command_failed`; unrecognized publication metadata uses `unknown`.
Raw causes stay attached internally and are not included in this publication log.
This does not change the native NodeRedis dependency's separate logging behavior.

The broker observation owner publishes an immutable full snapshot and compact
state in Valkey. PostgreSQL `broker_observations` stores their content hashes and
the generation, quota and mutation fences. Migration 98 removes its JSONB payload.
Reconciliation reads full history. Health, account, position, configuration,
recent-history probes and final submission preflight read compact state. Every read
rechecks PostgreSQL fences, account binding, original times and content identity.
Missing, expired, corrupt or unavailable Valkey data fails explicitly. There is no
PostgreSQL payload fallback or cache-disable mode.

Each account-bound Valkey reader, full snapshot or compact state, retains at most one decoded payload of up to eight
MiB of encoded bytes. For the same hash, the reader checks `EXISTS` on the same RESP3 connection that tracked its
original `GET`. Server invalidations or a reconnect require a new `GET`, strict decoding and canonical hash
verification. A missing key fails even when its old value is still in memory. Local invalidation clears both readers.
Oversized payloads validate without retention. A verified immutable snapshot can reuse normalized reconciliation
input only if the current intent bindings are also unchanged. PostgreSQL fences, observation age, the trading date
and durable reconciliation checks still run. The materialization span records `bayn.broker.payload_decode_reused`
and `bayn.broker.payload_transferred_bytes` without payload contents.

A retryable snapshot rejection discards the cut and its retained history, then waits
for the existing quota boundary before polling again. The already verified broker session
stays open, so transient fill convergence does not repeat startup preflight. Transport failures,
exhausted request or capture deadlines, failed acquisition, account or permission rejection,
defects and external interruption dispose the session before recovery. Failed publication remains unavailable.
Market-calendar HTTP reads share a five-second budget across headers, body and retries,
or the configured operation deadline when shorter, leaving time for the bounded recovery pass.

`bun run valkey:verify` exercises authenticated writes, replica acknowledgement,
reads, deletion and expiry. Add `--broker` to verify the actual fenced broker
materializations and collect 20 samples of full and compact read latency and
payload size. The command is read-only against PostgreSQL and prints no account
values. See the [migration and performance evidence](../../docs/bayn/valkey-caching-plan.md).

The [cache observability runbook](../../docs/runbooks/bayn-cache-observability.md) covers native cache and database
operation histograms, separate SET/replica acknowledgement timings, payload sizes, collected server logs, index
catalog evidence, dashboard panels and alerts. The API reuses its existing metrics scrape; execution workers export
native Effect metrics to the existing Mimir gateway. The runbook includes a read-only rollout acceptance command.

## Broker observation owner

Alpaca trade activities have a separate side vocabulary from orders: `buy`, `sell`, and `sell_short`.
The read boundary normalizes `sell_short` to the existing sell direction for signed position accounting,
while the raw response hash retains the provider's original side. Order requests and responses still accept
only `buy` and `sell`; unsupported activity sides fail decoding. See Alpaca's
[Trading API activity reference](https://docs.alpaca.markets/us/reference/getaccountactivitiesbyactivitytype-1) and
[October 20 schema clarification](https://docs.alpaca.markets/us/changelog/2026-10-20-order-side-df66f83).

Stable history compares broker order facts before and after the account read. It excludes
the local `observedAt` timestamp on both parent orders and bracket children, because each
HTTP read assigns a new timestamp. Child execution facts, including status, prices,
filled quantity and submission time, still invalidate a changed snapshot.

Alpaca's nested order history counts bracket children toward the requested page limit.
Pagination counts both parent rows and their children before deciding that history is complete.
A page containing 498 parents and two children therefore continues to older orders at a 500-order limit.

Broker position symbols must agree with their asset class before entering
reconciliation. A canonical crypto pair labeled as an equity, or an equity symbol
labeled as crypto, fails the read contract without changing the original response evidence.

Broker capture preserves typed read and session-acquisition failures across its managed runtime boundary. Poll
warnings retain operation, failure kind, retryability and HTTP status without response payloads. A failed cut
discards retained history. A retryable snapshot rejection keeps its already verified session for the next quota-paced
poll. Transport failures, exhausted request or capture deadlines, acquisition failures, permission failures, defects
and interruption dispose its scoped runtime before settlement. The next poll lazily creates a new dispatcher and
repeats account and permission verification. A stalled GET header read switches to an isolated connection after five seconds. For descending,
time-bounded order history with two configured retries, the intermediate isolated retry is capped at
eight seconds so a stalled retry poisons that pool and rotates to a fresh isolated connection for a
third attempt of up to ten seconds inside the 23-second header budget, leaving headroom for body
decompression and validation inside the 30-second read timeout. Open orders and other ordinary reads
retain five-second attempts. The original whole-read deadline still covers every retry, response
body and validation. Every attempt remains quota-accounted. On a fresh capture (without a reused
predecessor), a `HistoryChanged` mismatch between the initial before/after brackets may perform at
most one bracket slide when at least eight seconds remain, quota headroom remains above the reserve
floor, and PostgreSQL confirms the claimed ticket is still unfenced. Cached continuous-generation
drift and repeated mismatches still fail closed with `HistoryChanged`.
Defects and interruption retain their original failure semantics.

For transport diagnosis, query `bayn.alpaca.read` spans by `broker.operation`, `broker.read.retry_policy`
and `broker.read.outcome`. The operation and `broker.read.failure_kind` are recorded on completion,
including failures and interruptions. Count each logical read once, even when a retry succeeded.

During a partial bracket entry, the broker can omit dormant children from the open-order list.
Bayn checks the visible parent against complete history and reads each missing held child by ID.
Both children must have zero fills and match the parent terms. The existing protection flow can then cancel
the remaining entry and reconcile the filled quantity before restoring protection.

Alpaca can round a nested protection leg's timestamps to microseconds while a flat open order or
individual lookup retains nanoseconds. Bayn preserves both observations and accepts the precision
difference only when the finer timestamp rounds to the nested value. Identity, lineage, status,
fills, prices and all other order terms must still agree. Duplicate aliases must match exactly.

Failed-capture warnings also emit the fixed `broker.poll_failure_reason`: acquisition deadline,
poll deadline, snapshot rejected, or unknown. The acquisition deadline covers the outer runtime,
including lazy acquisition and capture; it does not identify which stage was slow. Snapshot rejection
includes unstable history; the existing broad `TIMEOUT` kind alone does not establish a network timeout. This diagnostic
reads only allowlisted data fields from the direct typed reconciliation cause, never messages,
accessors, payloads or recursively nested causes. Snapshot failures additionally report
`broker.snapshot_failure_reason` on the warning and the `bayn.broker.observation.poll` span.
`ActivityVersionChanged` means a broker event arrived during capture. `FeeWitnessVersionChanged`
means retained fee evidence changed. `FeeAuthorityMismatch` means the current evidence cannot
establish the pending cash fee count. All three reject the snapshot until a new capture succeeds.
For open orders, `OpenProtectionChildTimeMismatch` means only time fields differ after the precision check.
`OpenProtectionChildConflict` means other child terms differ. `OpenOrderHistoryRejected` covers remaining
local completeness and lineage rejections. Fill convergence failures describe only the first rejected
member: no matching fill activities, summed fills below or above the order quantity, order versus
nested leg, and fixed broker order status. These are mismatch observations, not proof of provider
lag or a root cause; no identifiers, symbols, amounts or quantities are logged. History-change
rejection still precedes fill comparison, and no rejected cut is published. These diagnostics do not change admission, retry, quota,
mutation, clock, source-revision or authority fences.

`BaynBrokerObservations` is an independent, account-keyed Restate Virtual Object. Only its authenticated `notify`
ingress is public; activation, capture, completeness timers and status are private. Its exclusive handlers capture
without overlap and publish full and compact snapshots in Valkey before committing their fenced
references in PostgreSQL `broker_observations`. Execution and status processes read those shared materializations; they do not start local pollers. Endpoint registration remains separate
from capital authority. Authorized bootstrap drains a predecessor controller, publishes a fresh observation for the
exact source revision, and only then activates the execution controller. A failed initial sample leaves execution
inactive while the observation object's durable recovery continues to retry.

A capture invocation issues one journaled worker command. Its Restate invocation ID is claimed atomically in
`broker_observation_captures` before any broker HTTP request. The claim survives worker replacement, later captures and
source rotation, so a repeated or late invocation cannot repeat its capture. Publication and failure settle the claim
atomically with their existing database update. Replaying or interrupting an unfinished claim invalidates and fences
only the matching account, source revision and capture generation. A published lost result and a newer cut remain
usable, and interruption retains unknown HTTP quota debt. Trading mutations still invalidate the account-wide
projection. A reserved quota window schedules a
successor without sleeping inside the exclusive capture handler. Deployment activation waits for reserved quota
before capturing the fresh snapshot required to start execution. The same database transaction reserves the account quota before HTTP. Publication or failure replaces that reservation
with measured request debt in PostgreSQL, so losing the Restate result cannot repeat HTTP or discard outstanding quota.
The database generation continues to fence publication after mutations and rotation.

When admission rejects an observation, one more query checks the latest projection. A fresh observation
from the same revision can still show a later mutation, broker event or notification. The
`bayn.broker.observation.fence` span reports all matching flags under `bayn.broker.observation.pending`
using `newer_mutation`, `newer_broker_event` and `newer_notification`. The reader still verifies the cached
payload before returning a pending wait.

Otherwise, `NO_ADMISSIBLE_CUT` retains the latest state in its message. The projection can be absent,
unpublished, incomplete, expired, invalidated, on a different revision or outside the allowed clock bounds.
An `available` row may have arrived between the two reads or failed a submission check. The second read
describes its own snapshot. Only a new admission check can authorize further work.

The observation owner's child runtimes share the worker's configured logger and tracer. The capture operation inherits
the native Restate attempt's trace, allowing scheduling, capture and publication delays to be inspected together. The
`bayn.broker.observation.poll` span contains capture and publication spans; capture carries its span and log context
across the broker runtime boundary. Existing publication logs are JSON with source revision, snapshot hash, original
observation time, next HTTP-budget deadline and trace/span IDs. The child runtimes create no additional exporter.

The execution controller and broker observation owner preload their small durable state with each invocation.
State reads therefore avoid lazy-fetch round trips before execution or capture. State mutations, capture claims,
quota reservations and replay protection retain their existing durable semantics.

Each capture brackets account and position reads with matching complete order, fill and fee histories. Consecutive
successful tickets with an unchanged latest fill can reuse the prior after-history as the next before-history.
The single Dorvud broker feed owns PAPER Activity SSE. `BaynBrokerActivities` receives signed events and commits their
original bytes, fill or fee projection, and cursor together in PostgreSQL. The feed resumes with the retained
`since_id` and verifies inclusive redelivery. Bayn compares the initial finite replay with the durable source rows
before accepting a live heartbeat. All execution replicas read that same projection.

Live inclusive replays compare the complete JSON values in PostgreSQL, preserving exact numbers and every field,
so whitespace, key order and equivalent JSON spelling do not create false financial conflicts. Original bytes,
hashes, projections and conflict witnesses remain immutable. A current owner's signed, cursor-bound heartbeat can
restore completeness after a historical formatting-only conflict when every projection is supported and coverage
is intact. Fresh heartbeat evidence and a new reconciliation still gate ordinary execution. Genuine content changes
and poisoned coverage remain blocked; finite bootstrap proofs retain their original byte-exact prefix checks.

PAPER captures take immutable views of the durable fills. Each fill retains its provider evidence and the same
activity ID and microsecond timestamp used by existing ledger records. Fee events advance the fee history on
the same connection. Bayn fetches REST fee records on startup, when the streamed fee history changes, and during
ordinary captures while fee settlement is pending. It checks both histories by booking date, fee kind, cash amount
and coin quantity. REST supplies the existing ledger IDs, crypto symbols and exact prices.

A stable stream that is ahead only by USD fee debits may publish current broker observations with a pending cash
fee count. The gap stays pending across UTC rollover and capture restart. Full reconciliation, trading readiness,
and ordinary submission wait for the matching REST records. Unconfirmed stream fees create no ledger postings. Canonical REST
supplies recovery evidence while the Activity projection is unavailable. An unresolved source or coverage contradiction
blocks ordinary submission. The separate
protective close still needs the exact fenced cancel, filled inventory and reducing-order proof. Extra REST fees,
missing crypto fees and unmatched fees with future booking dates reject publication.

Alpaca can also report a REST fee before it debits account cash. Bayn posts the verified fee once and keeps the
debit in expected cash. It waits only if the latest reconciliation was exact, account cash is unchanged, and the
only discrepancy is a surplus equal to **all** fee debits first observed since that reconciliation. Each must be
an acknowledged, unmatched USD fee, not a crypto fee or credit. No subset, tolerance or time window applies.
The wait survives restart, blocks trading readiness and ordinary submission, and produces no reconciliation or
spendable balance. Each new capture still runs the full comparison. A settled balance can reconcile exactly;
any unexplained difference trips the kill switch. An exact pass does not clear an existing kill.

The capture uses REST for complete order history, account state, positions and fresh open-order eligibility. It
compares complete histories around the account read and checks the filled quantity for every order and leg.
Known order and fee cursors let independent page requests overlap. Fresh responses must prove the complete cursor
chain; a changed boundary discards the unused responses and continues from the cursor the broker returned.
The order WebSocket carries cancellations and other order lifecycle events.
See [Activity SSE ownership](../../docs/bayn/durable-broker-event-architecture.md#durable-activity-sse-path),
[capture ownership](src/broker/alpaca/snapshot-cache.ts) and
[history verification](src/reconciliation/broker-history.ts).

For a bounded, read-only fill cohort, run `psql -X -At` against the owning account database with
`-v source_revision=<verified-deployed-SHA> -v start_at=<UTC> -v end_at=<UTC>` and
`-f services/bayn/tools/operations/canonical-fill-latency.sql` from the repository root. The half-open window must be
completed and at most one hour; the report refuses to qualify more than 1,000 rows. It retains canonical event,
fill, order, accounting transaction, receipt and transfer identities, source/first-observation clocks, median,
p95 and accounting receipt delay. No fills, a missing account scope or truncation are **unmeasured**, not success.
Verify that the deployed revision covered the whole window: account scope is not per-event revision provenance.
Use equal-duration baseline and candidate windows with comparable fill/cancellation activity; retain counts and
missing receipts. Do not substitute old order submission/update times, HTTP duration or notification receipt
for canonical fill latency. Separate protection and close recovery from fresh-entry eligibility.

The report explicitly lists segments it cannot join. Notification receipt IDs hash native frames, not canonical
fill identities; matching timestamps alone cannot join them. Join retained native frame/order/execution identity
to the verified receipt before attributing notification or exclusive-owner delay. Capture traces retain the
native Restate invocation and `broker.history.reused`; count their actual HTTP `GET` spans, including retries,
and separate `bayn.broker.observation.capture`, publication/materialization and financial persistence. Request
debt, server reset/backoff and completeness scheduling are separate clocks. Missing source events and independent
ledger readback remain unmeasured unless independently verified; a receipt or zero repeated source IDs alone does
not prove zero duplicate ledger mutations.

Reconciliation reads one complete cut. Routine account, position and health reads use the same
projection. Each continuous health pass reads and validates one complete projected cut for all six broker components,
rather than fetching and decoding the full history six times. The next pass revalidates a new read; no successful or
failed cut is memoized across passes. Unprojected broker health retains its independent endpoint probes. Final submission reads account, positions and orders from one payload and performs zero broker GETs.
Individual order recovery, filtered historical queries, asset metadata and calendar requests retain direct read access.
There is no refresh-on-miss path for normal submission.

Bayn requests gzip for nested order history pages. The Node client decodes a compressed page inside the
original read deadline and rejects corrupt responses or pages that expand beyond 4 MiB. Both compressed
and plain responses use the same JSON content hash, schema checks and quota evidence. The read span
records `broker.order_page.gzip`. Open-order checks, individual lookups and writes keep their original transport.

Order history uses descending submission timestamps with an exclusive `until` cursor. A full page retains only
the complete newer timestamp groups and rereads its entire oldest group on the next page, including any siblings
hidden beyond the provider's page boundary. Original timestamp precision and response evidence remain intact.
A full page containing only one timestamp fails closed because timestamp pagination cannot establish its completeness.
The original capture deadline bounds pagination; duplicate, ordering, cursor and history-stability checks remain
mandatory. Boundary overlap can add requests, and full-history cost grows with the account's retained history.

Stable snapshots collect all currently available fee pages without an activity-creation `until` filter. Alpaca can
exclude an already reported settlement from that filter while its cash effect is visible. The bracketing histories
must still agree, and the capture deadline, duplicate detection, response hashes and fee date validation remain enforced.

Opening cash and fee baselines read the first retained account snapshot in broker source order. Their queries bind
the event's account and `ACCOUNT` kind explicitly so the existing ordered account-event index can find that snapshot
without scanning historical payloads. Events without a retained snapshot cannot define the baseline.
Observed cash-fee preparation uses that same indexed baseline reader before adding the retained fill and fee cash
deltas. Its regression checks the executed PostgreSQL plans against a populated account history, including foreign
accounts and account events without retained snapshots; this does not change fee bounds or ledger posting order.

Reconciliation first recovers previously committed fee plans under the writer fence before
accounting new fills, then ingests the broker cut, retains its cash precision and prepares new fee plans together.
If recovery or fill accounting was required, ingestion cannot prove it performed no posting, or preparation creates
pending settlement, accrual, activity or correction work, preparation commits independently before the second
transaction posts and verifies it. Posted fee plans also require their exact acknowledgement before this work is
complete. If no posting is required, verification and reconciliation share the preparation commit. Verification
runs behind an owned savepoint: failures during verification, including query errors, defects and interruption,
roll back its writes, commit the prepared broker facts, then surface the original failure. Cancellation after
verification has completed still allows masked commit cleanup to finish and propagates interruption. A failed
savepoint rollback or commit remains an error and cannot claim that preparation was retained. The operation rejects
an ambient transaction that would erase these boundaries.
Fee preparation rechecks the exact account, amount, time and precision binding without rewriting it. Failed
preparation rolls back the new cut and its precision together; previously committed plans remain recoverable.
Replay cannot change the retained precision or account binding, duplicate inventory debits or bypass writer fencing.

Close preparation waits for exact accounting and resolved broker evidence before constructing a liquidation plan,
including after a fallback obtains a newer cut. Missing settlement evidence keeps the existing position recoverable
with `CLOSE_RECONCILIATION_PENDING`; it does not bind an empty close plan, terminalize the cycle, clear restrictions
or authorize an order. The next exact cut can resume the same bounded close path.

Verified Dorvud broker notifications enter the account-keyed `BaynBrokerObservations/notify` handler directly through
Restate HTTP ingress. The stable source event ID is the transport idempotency key. Bayn verifies the exact signed payload
against its loaded broker account and credentials in a journaled step, then commits the entire notification to
`broker_source_events` before acknowledgement. The separate account-keyed `BaynBrokerSourceProjector` serializes the
immutable source in delivery order without sharing the slow snapshot owner's queue. It normalizes known order and fill
events, runs the existing idempotent broker-event store, appends the first immutable projection receipt, and wakes
execution without waiting for the canonical snapshot. It does not post money because WebSocket delivery cannot prove
that an unseen economic predecessor does not exist; complete-history reconciliation retains sole TigerBeetle
authority until Activity SSE provides a durable ordered prefix. Replays return that first receipt
instead of recomputing it against later intent bindings. A new broker session remains fail-closed after capture
publication. It opens only after complete-history persistence and accounting are exact and a completion bound to the
same source revision, observation generation and snapshot hash advances the financial-reconciliation fence past its
`SessionReady` source event. Updates arriving before that proof retain `SESSION_BOUNDARY` and use reconciliation
instead of guessing across a reconnect gap; concurrent ingress makes a stale completion a no-op.

The exclusive owner independently coalesces new source events into canonical safety capture. Session boundaries,
unsupported events, absent intent linkage and deterministic projection conflicts explicitly require reconciliation.
The first notification in a pending wave invalidates the older projection before waiting for quota. Source events never
grant trading authority; the complete, bracketed account/history capture remains authoritative for convergence, cash,
fees, gaps and corrections. A published canonical cut sends the controller its compact snapshot hash and original
observation time. Source-to-projection lag and bounded outcomes are exported under
`bayn_broker_source_projection_lag_seconds` and `bayn_broker_source_projection_total`. The worker also samples
`bayn_broker_source_projection_pending` and `bayn_broker_source_projection_oldest_pending_seconds` from PostgreSQL so
a stalled first projection remains visible across process restarts.

An admitted event rechecks a retryable local `NO_ADMISSIBLE_CUT` preflight failure immediately through the same
broker-observation and reconciliation fences. A cached failure cannot conceal a newly published cut until the
recovery interval ends. Provider timeouts, rate limits and nonretryable failures retain their existing handling.
If an early event still finds broker evidence unavailable or pending, completion preserves an existing future
recovery deadline when it is earlier than the new explicit deadline. Market eligibility uses that same deadline;
a pass completing at or after it establishes the next bounded recovery interval. Successful financial progress
can replace the deadline, and a legacy delay alone never creates a timer.

`BAYN_BROKER_CACHE_MAX_AGE_MS` defaults to 60,000 milliseconds and accepts 1,000–60,000. Capture is bounded by the
smaller of the operation timeout and half the maximum age. A named financial completeness timer starts the next
refresh that far before the original observation expires, because quiet order streams do not prove that cash,
fees or historical corrections stayed unchanged. Notifications can preempt that timer; no ordinary polling cadence
or polling endpoint remains. Freshness starts at the earlier of capture start and the oldest original observation.
Expired, premature, corrupt, foreign-account, failed or wrong-revision snapshots fail closed. Restate's source,
epoch and sequence plus the database generation fence duplicate, obsolete and late captures. A failed capture or
publication invalidated by a mutation retries after one second, subject to the persisted HTTP quota deadline.
Quota waits release the owner and retain one durable successor. Restart and source handover preserve that debt;
neither transport deduplication nor a connected websocket replaces canonical financial idempotency or freshness.

Jev validates cached account, position, order and reconciliation timestamps against the sixty-second broker
observation ceiling, independently of its ten-second quote limit. A configured shorter cache lifetime still applies
at the projection read, and final risk authorization retains its existing freshness checks.
Maximum-hold, profit-target and protective exits use the same broker ceiling. An expired or future broker observation still
rejects the exit; accepting a cached position does not extend an executable quote's deadline.

### Streaming execution owner

`BaynExecutionController` is the sole account-keyed financial owner. Market changes, canonical broker
publication, and completed inference wake that owner. A successful pass does not schedule another ordinary pass.
The removed `BAYN_CYCLE_POLL_INTERVAL_MS` setting cannot select a second discovery path.

The market worker sends an advisory `MarketChanged` hint immediately after updating its in-memory Kafka projection. A scoped publisher retains one immutable request until its private wake completes,
and conflates newer changes into one pending request. Each producer has its own UUID and increasing sequence;
unrelated workers' clocks never order or suppress one another's hints.

Startup and recovery emit a hint even when bootstrap fails. Successful bootstrap emits another hint without requiring
a subsequent market tick. A process that crashes before acknowledgement restarts with a new, truthful recovery hint;
it does not recreate a lost request's identity or claim that another worker received data at the original time.
The authenticated public `marketChanged` gateway awaits private `wake`. That short exclusive handler records the hint
and durably schedules any required financial tick; the gateway does not wait for that tick to run. While the account
is busy, source incorporation continues and newer hints coalesce locally. Each stable publisher can have one outstanding
private wake and one public waiter, including across HTTP timeouts. A parent process that crashes can leave its accepted
wake behind, so this is not a global bound across arbitrary process restarts. The public request uses the immutable
event identity with zero completion retention: live retries join one invocation, while an old deployment's completed
source-mismatch response cannot poison registration handover. The private wake retains its seven-day deduplication.

A hint cannot supply prices, make an unavailable source usable, or grant order authority. The owner selects and verifies
its current projection, preserving actual source and receipt evidence. A new worker replays bounded Kafka history rather
than starting quotes and trades at HEAD; [the projection contract](src/market-data/streaming/README.md) defines those bounds
and their limits. Replay does not recover a lost worker's original receipt time or guarantee recovery before an opportunity
expires. The owner retains the original close-plus-two-second eligibility timer while quotes arrive early.

An account pass admits a JEV batch, the exact source reference, original expiry and irreversible staged claims in one
transaction with `jev_inference_work`. That row retains the admitted financial work and its one-way dispatch claim.
Capture binds Kafka bounds and delivery order before issuing a detached, immutable market snapshot. The account
pass carries that snapshot and its already checked portfolio into Jev preparation, where it verifies the observation
envelope and binds it to the same source. Retained data re-enters through the full source verifier. Planning,
live source-reference verification, and PostgreSQL admission use the owned graph. Admission still checks any
retained observation bytes and all current durable source bindings.
Controller activation starts a private `BaynEntryInference.watch` chain for its epoch. The watcher subscribes to
PostgreSQL before reading unresolved work. Admission notifies it in the same transaction that inserts the work row.
The watcher sends each eligible job to `BaynEntryInference.evaluate` and resumes from committed work after interruption.
The account controller tracks the original expiry separately and can process broker updates, protection or close deadlines
while the worker runs. The one-way SQL claim checks the active controller epoch and authority before any provider call.
An uncertain provider outcome retains its original expiry and expense classification.
PostgreSQL seals the retained observation bytes when admission inserts the work row. The worker reads compact job
metadata for authority and scheduling, then verifies the source seal in the one-way SQL claim. The claim returns the
original plan and staged claims. The worker checks each reconstructed chart against its original staged claim before
provider dispatch. The same worker can carry its verified plan, result and source seal into completion. PostgreSQL
rechecks the admitted observation's bytes against that seal in the transaction that commits the receipts and batch
result. The worker avoids transferring the observation back through the application after inference.
While a committed entry batch awaits its result, ordinary market hints wait until the earliest original batch or admission
expiry. Broker observations and inference completion still wake the owner immediately. The expiry timer survives replay;
market bursts cannot run redundant financial passes or move that deadline forward.
After a closed-window pass with no pending domain deadline, ordinary data hints retain their producer frontier
without scheduling another financial pass. Canonical broker publications still recheck authority, reconciliation
and the calendar through the existing financial-completeness timer. Inference completion, source startup, readiness
and recovery hints remain immediate. Any subsequent non-closed pass clears this suppression; established entry,
protection, close and recovery deadlines retain their existing scheduling.
Expired admitted work, including earlier authority generations, settles under the existing independent account
inference-expense owner. Its SQL page scan and persisted retry backoff never run in the account's protection turn.

Completion returns a compact event to the same account owner, bound to its source revision and activation epoch.
The owner resumes the original retained observation and result rather than discovering another batch for the consumed
window. The resume reader reconstructs and verifies the complete admitted source once at the database boundary and returns
that typed graph to the owner, including its snapshot and content hash. Admission commits the already verified source
reference so a replacement worker can verify that same manifest
without treating replayed bytes as a new live capture. Before binding or transmitting, the existing financial path
rechecks the current account, reconciled positions and orders, authority generation, unknown mutations, current executable
quote, risk and original admission/inference/submission deadlines. Late or stale completion cannot authorize an order.

A new entry observation requires the original protocol inference interval to fit inside its existing admission lease.
The owner checks before source and eligibility work and again against the acquired source's observation clock before
batch admission. A nearly expired cycle waits for its original lease expiry, leaving the next signal window unconsumed
for a freshly validated successor. Pending and completed admitted work retain their original resume and expiry paths.
This does not extend a source, inference, admission, quote or submission deadline. Even a first observation waits when
its lease cannot cover the original inference interval; a successor still needs current source, account and risk evidence.

Fresh account, configuration and candidate-asset reads for short eligibility run only when admitting a new source;
its observation clock is sampled after those reads. Completion retains the original eligibility evidence and avoids
fresh reads that cannot replace the committed source. Final short submission reads the selected symbol's asset,
account and configuration in parallel. The fresh account must match the reconciled identity and cash before
the mutation authority uses it to check short eligibility and buying power. Only Alpaca's current
`borrow_status=easy_to_borrow` establishes live easy-to-borrow evidence. Replays normalize retained
asset responses using the borrow field recorded with the original input.

Only domain deadlines schedule a timer: source eligibility, original admission or inference expiry, position protection,
maximum hold, session close, broker consistency, quota, financial freshness and explicit recovery. An actual state-machine
transition can schedule one immediate continuation. Source and pending-inference discovery wait for events plus the original
expiry, without a recurring one-second scan. Held-position protection still evaluates at most five seconds apart and keeps
any earlier maximum-hold or execution-close deadline. These timers bound evaluation, not broker-flat time; unavailable
quotes, accounting discrepancies and unresolved mutations still fail closed.

Persisted absolute deadlines are never moved forward by completion projection, journal replay or source redelivery.
Successful event turns replace one completion-deadline timer, cancelling superseded invocations. Failed source catch-up
probes leave the established normal or recovery lineage intact.
The send boundary calculates a transport delay from the original deadline with a one-millisecond minimum. The retained
`nextDelayMs` receipt field is canonical and capped at one day; it does not create a periodic timer or replace a later
absolute deadline. Attempt receipt timestamps remain in the bounded durable advance and failure metadata. A committed
completion replays the exact saved winner; latency claims require representative measured runs of the new runtime.

Execution receipts bind the physical worker source revision, image repository and digest independently of the
capital-authorizing build. Compatible releases preserve the original generation and mandate. The prospective
registration binds the existing approved request and build lineage to its physical build. Financial capture verifies
that saved binding when the reporting worker is later upgraded, preserving late-fee evidence. An unknown or different
worker build cannot establish correctly completed controller work or supported reporting provenance. Current qualification
uses `bayn.qualification-runtime.v3` with `decisionTrigger: streaming` and an explicit complete strategy binding.
New economic attempts require a prospective `bayn.system-registration.v7` registration. Prepared alpha policies also
require independent evidence of production source preparation. The frozen B0 polling replay belongs to its retained
comparison. Qualification of the streaming runtime requires a separately serving, independently witnessed incumbent
and a forward Paper cohort. The candidate and incumbent can each bind native Jev v44 or a versioned intraday alpha
engine and must retain separate account, store and authority identities.

This hard migration changes handler and journal shapes. Roll out immutable `RestateDeployment` revisions so in-flight
invocations retain their pinned old deployment. Do not force-repin an old invocation onto this revision. The controller
plan identity rotates once into streaming; no runtime switch or compatibility polling implementation remains.
See [Restate service versioning](https://docs.restate.dev/services/versioning).

Alpaca's Trading/Paper API limit is [200 calls per minute per account](https://alpaca.markets/support/usage-limit-api-calls).
Market-data subscriptions have separate limits. The cache preserves response rate-limit headers. Request cost
depends on history size and whether a completed prior scan can be reused. The background client's transport counts
every actual attempt, including startup verification, pagination and transient retries. Each attempt charges at least 600 milliseconds to the next permissible capture, targeting
100 background calls per minute on average, or half a smaller reported account limit. The three independent history endpoints run concurrently; individual captures can burst. Response headers showing one-quarter or less of account quota
remaining, and HTTP 429 responses, defer further background reads until the later of reset and `Retry-After`; missing
or unusable reset evidence causes a conservative sixty-second wait.

The account's PostgreSQL observation row owns the next permissible capture time. The capture claim and its conservative
unknown-work deadline commit atomically before HTTP. At default timeouts that deadline is three minutes. Completed
captures atomically settle their claim and replace the reservation with measured HTTP debt, including rate-limit
reset evidence. Snapshot invalidation and quota ownership use separate generations, so a mutation racing capture
cannot strand the quota reservation or let an older capture shorten a newer reservation. A failed settlement leaves
the conservative database deadline in force. No process-local budget or Restate result is authority to bypass it.

When an accepted PAPER protection cancellation carries a cycle, the exclusive broker refresh checks that cycle
immediately after invalidation, before scheduling the next complete capture. The broker readback still has to
prove the entire protective group is terminal. The last successful capture can fund one scoped four-request read.
Bayn subtracts requests without valid headers from the lowest reported remaining capacity. It reserves the four
reads only if one-quarter of the account limit remains. The evidence expires one minute after the first confirming response.
Alpaca's reset timestamp controls backoff when quota runs low. The PostgreSQL owner charges the protected read
once and carries that debt into the next full capture. A missing proof or read failure still schedules the full
capture without admitting a close from the scoped path.

Canonical captures issue one journaled worker command. A quota-blocked capture returns its database deadline and
schedules a successor without holding the exclusive owner. Deployment activation uses a durable timer to wait for
quota before obtaining its required fresh cut. On the first activation of the new revision, the exclusive owner copies
any old Restate quota deadline into PostgreSQL with `GREATEST`, then deletes the old key. There is no second runtime
quota owner or compatibility polling path.

The worker starts its bounded capture clock immediately before the durable claim. A claim that commits after its
start deadline is invalidated without HTTP, and its unused reservation is settled only by the matching database
owner. Clock regression fails closed. Lost, spent and replaced-worker claims cannot repeat HTTP. Failed acquisition
and uncertain exits close their lazy runtime before recording failure or sampling request debt. A verified session
can survive a retryable read failure, with the failed cut discarded and the next capture still quota-bound.
Defects and interruption preserve unknown-work debt. Execution
requests use their existing client and consume the remaining shared account quota; the background budget does not
impose a global limit on other account callers.

One serialized execution pass reads its unfinished cycle once and advances acquisition, activation and decision
binding from their durable receipts. It stops at unavailable evidence, a terminal transition or one broker mutation;
repeating an admission transition fails closed. Each transition checks the current clock, and restart begins with a
fresh durable cycle read. Already committed intents retain exact immutable intent/decision validation without
repeating their writer-fenced commit transaction. Missing intents still use that atomic transaction; a persisted
`PLANNED` row is rejected as incomplete atomic persistence. Mutable intent state is read again after reconciliation,
and close planning reuses only the closure read by its owning pass.
Terminal close checks and archive-backed residual planning use the pass-owned reconciliation read instead of replaying the same
broker history through accounting and PostgreSQL. Reuse still checks evidence age and current authority; the broker
observations must cover the close intent's settlement time. The pass discards that evidence after a broker mutation,
and the next command reconciles again. Invalid or older preflight evidence triggers an immediate refresh before
waiting for settlement. If archive pricing fails, reconciled-position liquidation samples the broker
again after that attempt so intervening fills affect the remaining quantity.

Untouched expired entry approvals can retire under restricted submission authority only in canonical intent order.
A bound sell's remaining position keeps the cycle active; clearing that obligation requires fresh, exact reconciliation
with exact accounting and no unknown orders or mutations. Cleanup cannot enable trading or clear a manual hold.
Close documents retain their existing residual-replanning and hard-deadline failure behavior.

A known pre-transmission rejection records a bounded `denialReason` on its `SUBMIT_DENIED` event. Expired risk or
submission windows, stale or consumed broker state, changed authority, and known sizing failures retain distinct
reasons without storing exception messages or request payloads. The reason is hashed with the event and committed
atomically with the terminal intent transition. Exact retries retain that first reason; conflicting retries fail.
Historical events without a reason remain unchanged and readable, and unrecognized failures remain explicitly
`UNCLASSIFIED_INVALID_REQUEST`. A local denial is not broker rejection evidence and cannot permit another submission.

The existing account writer fence, durable `SUBMIT_STARTED` intent reservation, single-use exact reconciliation
version and persisted grant checks remain submission authority. The final projection permits only that reserved
intent's own start event; other mutations or newer durable broker evidence invalidate it. Submit/cancel invalidate
before transmission and after completion, failure or interruption. Unknown or unresolved requests block submission;
settled observations remain available to native reconciliation and lookup-only recovery so an unknown outcome cannot
deadlock its own recovery. Observing an account never grants trading authority.
Submit and cancel check the writer fence in their durable reservation transaction; there is no separate empty
precheck transaction. Final submit authorization and mutation outcome persistence retain their existing transactional
fences.
A later poll must start after the existing one-second broker consistency window. Lookup-only recovery invalidates a
cut when it finds new durable order state. Restarting a worker does not create a second cache or bypass reservations.

This is bounded observation of the broker, not an atomic lock at Alpaca. An external change can become visible on
the next complete poll. The existing risk freshness limit still applies at final authorization. Polling owns no
accounting writes, order submissions, capital grants or strategy decisions; native reconciliation remains responsible
for interpreting and persisting broker history.

## Active strategy

The source-selected v3 policy trades only QQQ and SMH from the existing 22-symbol IEX market profile. It uses
completed SPY benchmark bars, 30-minute 1.4× Noise Area breakouts and inverse-volatility parity from the prior
14 regular sessions. No paid inference runs in this policy. It uses whole shares, a 25 bp entry limit collar,
fill-anchored protection, opposite-band exits and forced flattening two minutes before the provider regular close.
See the [v3 PAPER cutover and activation runbook](../../docs/bayn/intraday-v3-pure-etf-cutover.md).

### Retained Jev v44 entry and inference

Historical and research Jev entry observations use the native Jev reader. New entries must meet the cycle's submission deadline. Management
of an already filled position remains valid after that deadline within the execution session, using liquidation quotes
and accounted position evidence. It retains the original first-fill holding deadline and forced-close window,
including continuous crypto cycles whose entry lease lasts one minute.

Bayn supplies pinned `jev-1.16.0` with a deterministic candlestick PNG, verified candidate bars, quotes and funded
proposal economics. Current [chart questions](src/jev/staged-chart-questions.ts) use a single Box stage:

1. **CHART:** three independent presence judgments and support, resistance and consolidation Boxes. Code maps regions
   to exact source candle IDs with the renderer's projection. Inverted or out-of-range Boxes fail validation;
   rounded zero-area regions cannot identify a structure. Presence at or below 0.30 rejects its dependent setup.
2. **Funding:** code constructs at most one support-recovery and one base-breakout proposal using verified source
   prices, quantities, costs, stops and targets. The [source-feasibility gate](../../docs/bayn/pre-chart-feasibility.md)
   can reject impossible sources before either paid call.
3. **JEV:** the final call judges the funded proposal's setup, stop and target obstruction under the compiled
   question policy.

Jev v50, v52, and v53 pin the [1.16.0 release](https://docs.typesafe.ai/models) in both stages. The request hash binds the
canonical JSON before transport compression. A model mismatch fails the call. Historical v49 decisions retain
their 1.14.0 identity. Reports separate the two protocols even when the same symbols traded.

Each symbol commits its CHART terminal and handoff before final inference. Fast symbols may proceed while other
charts run, but selection requires the complete batch. Claims prevent repeated paid calls after retries or lost
acknowledgements. Current cost projection expects CHART and JEV. Historical BASE_START claims, skips, question bytes
and financial hashes remain readable through their original codecs. The original ten-second deadline bounds
inference and persistence. Bayn computes execution quantities, risk and exit triggers; current candidate admission
uses [candidate-only queries](src/jev/observation-query.ts).

Jev's structural checks return every supported funded proposal. Current v44 equity proposals require strictly
positive modeled profit at the source-bound target after execution costs, while preserving the 15-basis-point
protective-stop floor. They have no fixed reward-to-risk admission ratio. After verifying the quotes, the entry
selector ranks by a risk-normalized gain/loss heuristic weighted by structural support. That structural judgment
is not a calibrated probability of a profitable trade, and the ranking is not an estimate of expected returns.
Ties use structural support, modeled loss, symbol and proposal ID. Native execution, replay and the target verifier
reproduce the selected protection from the same batch evidence. Retained protocols reproduce their original rules.

The [TypeSafe SDK response contract](https://docs.typesafe.ai/sdk/python/api/types/responses#typesafe_sdk.ChoiceAnswer)
describes approximately normalized probabilities. Bayn requires a normalized distribution to fit within 0.005 of
each reported probability, so the total allowance scales with the number of choices. These are Bayn validation bounds, not a
provider precision guarantee. Score answers must also fit the same distribution bounds and a 0.005 score allowance.
Choice maxima allow only relative machine-precision roundoff, such as `0.45999999999999996` versus `0.46`.
This numerical tie check is separate from the wider decimal-reporting allowance for probability totals and scores.
It preserves the provider's selected label and numbers; a genuinely nonmaximum label still fails response validation.
Bayn retains the reported values and hashes without normalization. Selection uses reported probabilities; larger
discrepancies, mismatched choices or inconsistent scores remain unusable evidence.

An entry batch with no requested candidates commits its verified plan and complete excluded result in one PostgreSQL
statement. Admission still reproduces the stored observation and checks the original clock and evidence deadline.
An insertion failure rolls back both records; concurrent retries reuse the immutable result. Older unfinished plans
retain their existing recovery path. This avoids a second finalization transaction on all-excluded observations
without changing which exclusions can support a no-entry decision.

An on-time, verified all-excluded batch reports `SNAPSHOT_UNAVAILABLE` for missing candidate evidence or
`SNAPSHOT_STALE` for stale candidate pricing, with the affected symbols in its readiness message. It does not report
an inference outage when no model request was made. The observation remains unusable: source exclusions do not become
verified non-signals. Expired batch evidence reports `INFERENCE_EXPIRED`; inconsistent batch evidence retains
`INFERENCE_UNAVAILABLE`. Requested-candidate evaluation and all trading, freshness, and accounting checks are unchanged.

Each model request commits its at-most-once claim before inference. Entry batches with exactly one requested candidate persist the receipt, resolution and complete batch result in one
transaction. Entry results retain every excluded candidate in plan order. Entry batches with multiple requested
candidates retain independent receipts and all-candidate finalization. Atomic receipt recording and recovery lock
the batch before the request. A completed batch is verified and reused without opening another transaction. A
failure, defect or interruption during atomic persistence rolls back the receipt, resolution and result together;
the pre-call claim remains pending and cannot trigger another inference. Every consumer still checks the original
evidence deadline after persistence. Synchronous commit and standby durability are unchanged.

The equity submission window follows the broker's regular calendar, not extended IEX capture hours. Retained Jev
equity entries use actual completed history and stop no later than five minutes before the regular close, including
early closes. The retained protocol also defines 120-minute crypto context for historical evidence
and position recovery. The [compiled market profiles](src/jev/protocol.ts) bind the entry spread and positioning
limits. The retained Jev v44 policy permits one equity long or short position with a gross weight capped at 20% of account
equity. Allocation reduces the target when required by order, symbol, exposure or remaining daily turnover limits.
The daily counter includes both buys and sells. Allocation reserves slippage and any current exposure's liquidation notional before
bounding the target; the target weight is applied once. Exposure-reducing closes retain their existing risk exception.
The order cap reserves its full price allowance before sizing because it checks executable notional. Symbol, gross
and net exposure caps retain their reference-price basis. Buy-limit rounding stays inside the reserved allowance.
The current sandbox policy has no daily gross-turnover cap. Its v5 contract records
`maxDailyTradedNotionalMicros: null`, not a larger numeric budget. The sandbox cumulative drawdown cap remains
$10,000 and its daily loss cap remains $5,000. All sizing, buying-power, loss, drawdown, cost, authority and
reconciliation checks remain in force. Live and unspecified environments retain the exact v4 policy with $200,000
turnover and $5,000 drawdown limits. Retained v4 sandbox mandates keep their original $200,000 or $1,000,000 turnover
limits until explicitly rebound through the existing reviewed activation flow. The paired research request binds
the new policy hash; historical requests and decisions remain immutable. Unknown hashes and sandbox hashes on live
fail closed. Removing the paper turnover cap grants no live capital authority or profitability qualification.
Durable account/session turnover is retained across policy and worker changes, and completed
decisions are not reopened. The image's policy-hash annotation verifies the available uncapped sandbox policy for its
build-account sentinel; the durable mandate remains the authority for the active account policy.
A fresh, exactly reconciled flat PAPER account checks daily loss, cumulative drawdown and any configured gross-turnover capacity
before candidate discovery or paid inference. Acquired entry cycles repeat the check before inference and after
pricing reconciliation. `ACCOUNT_PROTECTION` and `TURNOVER_BUDGET_EXHAUSTED` report a blocked entry with reproducible
[account-protection evidence](src/jev/account-protection.ts). Bound positions and unsettled orders keep their recovery
owner; reducing exits and read-only observations remain available. Final submission still enforces every risk limit.

The runtime writes [version-eight entry batches](src/jev/batch.ts). Valid candidate evidence reaches the sequential
chart and Jev pipeline
without a momentum admission gate. Source unavailability, quote freshness, spread and displayed-size checks can exclude
a candidate before inference. Model refusals, unsupported judgments and unfunded source-anchored proposals remain
explicit abstentions. Current execution requires the committed chart handoff, complete receipts and the selected
proposal's exact protection. Retired batch contracts cannot start current execution. Inference and persistence retain
the original ten-second evidence lifetime; execution pricing retains its separate quote-age and price ceiling.

Current equity entries use capital-weighted whole-share quantities at the verified ask and LIMIT/DAY orders.
A single displayed ask size does not cap an order; allocation, buying power, order, exposure and turnover limits
bound quantity. Partial fills and cancellations retain their native recovery and accounting paths. Retained crypto
evidence preserves its fractional precision, LIMIT/IOC terms and original fee assumptions.

After selecting a candidate, entry planning reapplies the same spread and positive displayed-size rules to its
refreshed execution quote. A quote that widened or lost either side's displayed liquidity leaves the entry waiting
for fresh evidence before an intent is built. The accepted model evidence remains immutable; quote freshness,
quantity caps and final submission deadlines still apply. This entry check never suppresses a position-reducing exit.

Before selecting a nonempty entry's execution quote, a pass cache cut without the protocol's ten-second quote
headroom is reconciled once. Bayn then checks the original observation times against the existing broker-risk age
limit, current authority and clock again. If the refreshed facts cannot cover that quote lifetime or the model batch
deadline expires, the unbound entry waits for fresh evidence. Changed authority or expired broker facts still require
reconciliation. The model evidence remains immutable, current reconciled facts supply risk inputs, and
final intent, writer-fence and submission-expiry checks still apply. Each event or explicit deadline enters the same
reconciliation preflight; it does not expire broker-valid facts during one serialized preparation. The pass rechecks authority on
every reuse and discards its cache before post-mutation continuation. Quote and broker freshness limits are unchanged;
the preparation ordering does not guarantee submission.

Position management binds original accounted entry fills, posted inventory debits, and fresh reconciliation.
Gross entry fills minus posted coin debits and accounted protective disposals must equal held quantity. A missing or unposted debit cannot authorize
management. Current managed portfolios retain `bayn.jev-protection-evidence.v2` and reproduce protection facts at the
original reconciliation cut, including broker observation and accounting receipt times. Cancellation commands must
precede that cut strictly: a command in the same millisecond requires a subsequent fresh reconciliation.
Untagged retained portfolios
use their original derivation. An accounted native take-profit partial fill reduces inventory without latching a
new application exit; the remaining native stop and target retain their sealed prices. This requires exact account,
intent, symbol, side, fill, parent and conditional-order terms. Unproven child roles retain a conservative exit latch.
A verified native stop disposal releases a prior profit restriction; an unknown later disposal does not create stop
evidence or release that restriction. Overdue positions are evaluated before archive or model work, including crypto positions from a prior
UTC date. Expired broker evidence waits for reconciliation before authorizing a close. The entry plan's holding
limit starts at the first actual fill. Jev v49, v50, v52, and v53 equity exits reserve the final 30 seconds for cancellation,
reconciliation and execution. The audit still checks the final fill against the original deadline.
A verified adverse bid triggers the absolute strategy stop. A verified bid at the absolute strategy target triggers
the application profit exit when a broker group has not already disposed of inventory. Its initial close must
commit before that quote expires, measured from the quote event time. Native targets bind the proof and deadline;
no model response authorizes an exit.

PostgreSQL checks the initial exit deadline in a deferred constraint at transaction commitment, after evidence reads
and insertion. A late transaction rolls back. Production uses the database wall clock; replay uses its persisted
account clock. This is the server acceptance boundary, not a guarantee about when the commit acknowledgment arrives.
A committed close retains its original trigger through partial fills and recovery after the initial trigger deadline.
Native protection cancellation samples the per-account database clock after acquiring the writer lease and intent
lock, and checks the original target deadline against that unrounded time. Its stored millisecond command key
exactly matches receipt lookup. Replay observes the committed admission before broker I/O. Delayed admission cannot
backdate a new command or refresh its trigger; existing commands and receipts retain their identities and recovery.
An already verified equity bracket or OCO may retain fractional residual inventory during the regular session.
Exact child coverage and sealed prices remain required; new protection still follows provider sizing restrictions,
and session transitions, unknown protection or a due exit retain their existing recovery behavior.

Current v44 equity entries use native LIMIT/DAY orders. Refreshed entry quotes have a five-basis-point drift allowance,
and the order limit has a separate five-basis-point allowance within the original funded price bound. Funding reserves
both allowances and the applicable fees. Long and short entries retain their direction-specific price bounds,
instrument rounding, quantity ceilings and source-bound protective prices. Retained inputs reconstruct their original
allowances, request bytes and hashes; the [allowance cutover](../../docs/bayn/effective-entry-allowance-cutover.md)
describes an earlier contract.

A known, still-unfilled entry can be canceled before its original expiry when a fresh, reproduced quote crosses its
original stop or target. The quote must also pass the existing spread and displayed-size eligibility rules, so an
isolated wide IEX quote does not establish invalidation. This check requires fresh exact broker/accounting evidence
and no unresolved order or mutation. Missing or stale market evidence retains the original expiry behavior; malformed
evidence fails verification. Cancellation uses the existing durable owner, and a fill racing with cancellation still
requires reconciliation and protection of actual inventory before another entry.

Quote-backed instrument-quantized closes use LIMIT/DAY equity or LIMIT/IOC crypto orders with an allowance bounded
by the existing risk policy, currently ten basis points from the verified bid. Close prices round toward the quote
to stay within that allowance. The durable
decision retains the original quote, phase-specific allowance, exact limit notional, and risk evidence; historical decisions without
an allowance retain their original exact quote limit. Quote freshness and submission deadlines still apply.
Bayn starts flattening five minutes before the close and
requires a flat account at the closing bell. Entries stop when flattening starts, and close orders remain eligible
until the actual close, including early-close sessions. The five-minute exit budget is an operational policy;
unfilled exits or unresolved reconciliation remain incomplete and visible.

During that close window, missing or over-late archive evidence, a retryable archive outage, or an archive read
timeout triggers a fresh broker reconciliation and the existing reconciled-position LIMIT/DAY close path. The close binds the exact
reconciled holdings and cannot exceed their remaining quantity. The archive read receives at most half the smaller
of the remaining execution-pass budget and remaining close window. It additionally reserves twice the already
elapsed preparatory work for a fresh reconciliation and close planning; a slow initial reconciliation therefore
leaves less time for archive reads. The overall pass and close deadlines still apply.
Malformed archive identities, hashes, ordering and lineage still fail. Unknown mutations, unresolved orders,
inexact reconciliation, stale broker state and expired close authority still prevent submission. This exit policy
preserves the reviewed close authority; current equity entries retain their evidence and LIMIT/DAY requirements.

Before that session-close window, the same position-mark close can resume an already committed non-profit exit after
protection cancellation, rejection or an accounted protective disposal. The complete reproduced `PROTECTION_RELEASED`
target must retain its durable exit-request time, exact entry, account, cycle, session and sealed exit policy. A broker
mark cannot create a new stop trigger or release a profit limit before the sealed first-fill holding deadline.
Once that deadline elapses, a complete reproduced `MAXIMUM_HOLD` or `PROTECTION_RELEASED` target may also use the
position-mark close, including a profit latch whose limit floor or ceiling has expired by time. The original
first fill, holding policy and target expiry remain unchanged. Fresh exact reconciliation, known-order settlement, inventory-only quantity
bounds, source-mark timestamps, current authority and close expiry remain mandatory.
An unavailable archive without a due holding deadline or committed non-profit exit does not trigger a redundant reconciliation before the
fallback is eligible. Eligibility is sampled after the archive attempt, so work that crosses into the window may
use the fallback immediately; the close deadline is checked again after fresh reconciliation. Other before-window
waits retain the explicit close-eligibility deadline and react to market or broker events. Failed close attempts retain the original data reason in logs.
A verified snapshot whose executable quote is stale records `CLOSE_QUOTE_PENDING` and requests a one-second durable
continuation bounded by the session deadline. Source/bootstrap failures and archive timeouts
retain explicit recovery backoff. Only one serialized controller pass runs at a time; a continuation rechecks all broker,
authority, quantity, and quote-freshness gates. This reduces avoidable idle time but cannot guarantee a fill or a
maximum-hold exit when fresh executable evidence is unavailable.

Entry observations evaluate candidate availability independently. The active Jev protocol binds
`bayn.candidate-evidence.market-quotes.v2`. An equity candidate needs a quote no older than 10 seconds, a real trade
at or after the context start and available by observation, and at least one real finalized minute bar with a matching
observed-price feature. The latest completed minute must be present; older missing minutes remain explicit gaps.
The quote may precede the completed bar boundary. Neither a post-range trade nor a trade within the quote-age limit
is required. Jev receives the trade's actual age as context, not as an executable price. Quote and trade ingestion
delays still obey the feed bound. Missing current input or a stale quote excludes that candidate. Real historical backfills are usable after their
actual arrival and never supply a current executable quote.
Live Jev entry queries contain candidates only and do not require SPY or another benchmark. Independent momentum
research uses its own query with the actual reference series. Source identity, canonical ordering, watermarks,
finality, and premature data still fail the whole observation. Raw candidate rows, exclusions, and all observed matching
feature receipts remain in the hashed snapshot, including features for rejected candidates.

Missing historical minutes are reported with their timestamps and do not impose another warmup. A missing latest
completed minute or matching observed feature still blocks that symbol. The IEX feed can omit a minute when its
trades do not qualify for a bar; see Alpaca's [minute-bar rules](https://alpaca.markets/learn/stock-minute-bars). Bayn
never creates substitute bars. Return horizons without their actual reference bar and incomplete volume comparisons
remain unknown. Independent momentum research compares the earliest actual minute present in both candidate and
benchmark histories.
The active runtime accepts only the current observed-history contracts; retired snapshots are not converted.

Native Jev targets retain every candidate result and exclusion with the exact full-batch evidence. Source exclusions
alone cannot authorize a no-entry decision. A version-two or version-three entry batch with every candidate excluded by
a verified spread or displayed-size rule can. Execution pricing requires fresh quotes for positive targets and
reconciled holdings.
Historical momentum targets remain readable for audit.

Entry observations commit at most once per completed signal window within a cycle. Later events and restarts
consult the retained observation before another batch; interrupted or failed observations cannot repeat inference
on the same window. Entry recovers pending batches before full signal history and preserves every source gate.
Position management instead reads fresh liquidation quotes on each protection pass. Stop, profit-target and
holding-deadline evaluation need no model, feature history, inference batch or completed-window admission.

A newly committed terminal Jev cycle makes one best-effort attempt to seal its own expired pending batches, across
that cycle's recorded authority generations. This runs after the authoritative cycle mutation and uses the existing
configured operation timeout and cancellation-aware deadline clock. It never calls the model, waits for an original
deadline, revives a decision, or scans historical terminal cycles. Unattempted and abandoned outcomes retain the
original evidence semantics. A missing, unexpired, foreign-cycle or failed cleanup remains explicitly logged as
incomplete; typed failures, defects and cleanup timeout do not replace the committed terminal receipt. External
interruption still cancels and joins cleanup without undoing the terminal state. This is evidence closure, not a
durable retry queue or a guarantee against process death after the terminal commit.

Quotes, trades and the latest completed bar retain their declared feed-delay and freshness bounds. Older real
finalized bars can arrive through recovery before observation; their actual ingestion and receipt times remain
bound in the snapshot. Required benchmark and execution evidence must arrive within the existing deadlines.
Premature feed evidence, non-final bars, future arrivals and malformed inputs remain errors. Historical replay
uses the same observed-history policy and retains every rejected observation.

The protocol, universe, thresholds, feed contract, and execution model are source-controlled TypeScript. The image
embeds and verifies the source revision and the behavior, parameter, protocol, and risk-policy hashes.

## Execution contract

The Jev implementation lives under `src/jev`. The trading-signal batch constructor requires the complete retained
observation, derives its observation and protocol hashes, reproduces the live or simulated snapshot once, and freezes
the complete candidate universe, source exclusions, exact requests and common deadline. Batch results bind every
planned candidate, including failed, abandoned and unattempted evaluations.
Reproduction detects a rehashed plan that omits a candidate or substitutes model input. Selection requires the whole
batch to remain valid after completion and persistence; it cannot use only the fastest successful response.

The batch store commits the full plan before any candidate request can be claimed. It finalizes results from the
database's request receipts and resolutions, serializes competing recovery, and seals unattempted requests at expiry.
Requested candidates start concurrently across the complete source-verified batch, within its ten-second
validity window; a slow, failed, or missing result still makes the batch unusable for an entry.
If mandatory observation persistence consumes the original validity window before an unrecorded batch can start,
admission returns typed expiry and observation evaluation waits with `INFERENCE_EXPIRED`. It creates no plan,
request claim, model call or decision. The retained observation still consumes its signal window, and protection
checks remain first on every management pass. The admission span and JSON warning retain the batch and cycle IDs,
original observation and expiry times, checked time and elapsed admission lag. Clock regression, corrupted evidence
and persistence failures remain errors; recorded batches still recover against their original deadline.
Lost acknowledgements and process restarts replay committed evidence without repeating inference. Late responses
remain available for accounting but cannot change an abandoned resolution or a finalized batch.

Completed batch rereads load all requested candidates' claims, receipts and resolutions together, then retrieve
matching observations in one grouped query. Each distinct observation crosses the database boundary once and its
canonical content hash is verified once per read, with exact cycle, generation, snapshot, symbol and time membership
checked for every request. A batch with resolved candidate evidence uses three queries including its plan/result
read, independent of candidate count. Single-candidate evidence reads use the same verifier. Missing or corrupt
evidence and claims for sealed unattempted candidates still fail verification; validation is not cached across reads.

Current chart question preparation retains at most 64 successful canonical request bodies. Its key hashes the
complete chart, protocol, funding, question policy and selected stage, including actual source prices and image bytes.
Identical evidence reuses deterministic funding geometry while every caller receives a newly decoded request.
Changed quotes, fees, capital, source content or stage require preparation again. Provider responses, dispatch claims,
durable evidence membership, current authority and the original ten-second inference deadline remain independently
verified; a prepared request cannot authorize an order.

The cycle store retains at most one fully validated decision's canonical wire JSON, up to eight MiB, after binding
or a cold durable read. Every reread still queries PostgreSQL and requires full JSONB equality with that retained
body. A match returns fresh completion and generation evidence without returning or decoding the full document body;
changed documents return the complete body and take complete validation. Returned documents are detached, and
completion, supersession, current authority, pricing and expiry checks remain fresh. A retained decoding result does
not prove that its binding committed and cannot create a missing database row. The `bayn.cycle.decision-read` stage
records retained wire bytes, match and body row counts, and elapsed read time without recording document contents.

Native decision binding and position management use these contracts. Deployment and full lifecycle acceptance
remain separate requirements. Historical inference evidence, an API response, or a batch result grants no execution
or capital authority. Economic qualification uses the [current registered evidence policy](../../docs/bayn/jev-migration-validation.md#economic-acceptance).
The frozen v2 contract remains available for historical verification.

- `BAYN_BROKER_ACCESS` and `BAYN_CAPITAL_AUTHORITY` are static capability ceilings. Effective execution additionally
  requires an exact durable grant bound to the source, image, strategy, account, and risk policy.
- Sandbox and live accounts use the same decisions, intents, risk checks, reconciliation, recovery, and mutation code.
  Only broker configuration and the durable grant differ.
- Every intent, client-order ID, risk decision, and mutation transition is committed before broker I/O. Unknown broker
  outcomes block new exposure until deterministic lookup and reconciliation resolve them.
- Equity entries follow the compiled long/short direction policy and fresh broker eligibility. Risk-reducing sells of long
  inventory and buys covering short inventory remain bounded by the reconciled position. Entry, gross exposure,
  turnover, loss, drawdown, cutoff, and stale-data limits fail closed.
- PostgreSQL and TigerBeetle must reconcile exactly. Identity drift, unresolved mutations, stale broker evidence,
  duplicate controllers and accounting discrepancies block new orders. Unavailable archive evidence blocks entry;
  the bounded close-only path can instead bind freshly reconciled broker positions.

An accepted LIMIT/IOC entry may finish canceled after filling only part of its requested quantity. Bayn verifies the
exact broker order and intent identity and treats a positive fill smaller than the requested quantity as settled
entry exposure, without submitting the unfilled remainder. The cycle remains open for position management and exit. Rejected, mismatched, overfilled, and non-IOC canceled orders retain their failure handling.
Durable completion additionally requires the recorded partial fills to match the accepted order, a later trusted flat
position snapshot, exact reconciliation covering the account's latest broker events, and no open broker orders.

A completed Jev position or an exact zero-fill LIMIT/IOC cancellation can release an intraday attempt before the close. Bayn first requires a later exact flat reconciliation with no unknown mutations or open orders. The
attempt then completes without inventing a fill. Once terminal, while the entry cutoff remains open, the standing
mandate may acquire a successor; [rearm eligibility](src/cycle/runner/calendar-decisions.ts) adds no extra minute
of cooldown. The successor waits for an unconsumed protocol signal window before another observation or paid call.
Zero-fill attempts do not exhaust a session-wide quota. Each new attempt requires fresh signals and pricing, exact flat reconciliation, no
unresolved mutations or open orders, and the existing risk limits. Attempts use increasing ordinals, distinct immutable
v4 cycle identities, and unique PostgreSQL authority slots. Filled and partially filled attempts remain bound until
all exits settle and durable completion proves the account flat. Failed or ambiguous outcomes retain their existing
fail-closed handling.

When a worker resumes an existing PAPER grant under a recognized system failure restriction, it runs close-only
recovery. A running worker also checks durable authority before and after each pass and replaces its driver when a
system restriction appears. It cannot discover new cycles or submit entries while restricted. During the existing close window it can cancel outstanding
orders belonging to the bound cycle and submit the existing position-reducing close after fresh exact reconciliation.
The persisted kill state remains active, and broker identity, unknown-order, quantity, accounting, and close-deadline
checks still apply. Operator restrictions do not enter this recovery path. An operator hold replaces an existing
automatic restriction, and later automatic failures preserve the hold.
Once durable completion evidence is verified, the cycle may settle its restricted generation even when it had fills.
Native authority rollover still requires all intents to be terminal, fresh exact reconciliation, a flat account and
no unresolved mutations or open orders before creating a clear OBSERVE successor.
A resolved reconciliation discrepancy can also settle an idle generation with no acquired cycle under those same
accounting and flatness checks. An untouched same-plan cycle is preserved through this rollover, including fee-driven
cash discrepancies, incomplete reconciliation passes and execution-pass failures. Migration 0088 aligns the persisted
rearm predicate with this preservation; it does not repair historical records or clear authority by itself.
A bound pending or active cycle keeps its existing generation while recovery manages
the position; it cannot attempt authority rollover until the cycle is terminal.
An automatic failure before a research generation records any decision or intent can also settle that unused
generation when its plan has no pending or active cycle. Recovery still requires fresh exact reconciliation and the
existing OBSERVE successor and grant checks; operator restrictions remain held.
The existing activation path then verifies the grant before publishing the next execution driver. This transition
does not require a worker restart. An untouched, unbound cycle retains its plan until the session's entry cutoff,
including restrictions after market open. Its snapshot, decision and intent history must remain empty. Partially
bound cycles retain settlement handling. Migration 0071 repairs an already authority-blocked, untouched cycle only
before its cutoff, under the writer fence, with clear matching authority, exact reconciliation, flat positions and
no unresolved mutations or open orders. Manual restrictions and financial history remain protected.

When authority rollover has already terminalized an unused pre-submission cycle with a provenance restriction,
discovery may acquire a new immutable attempt under the recovered execution authority. It must find no snapshot or
decision evidence and reconstruct the original draft exactly from the currently approved strategy, account, mandate,
broker calendar and execution policy. The previous terminal record is retained. The existing rearm delay, submission
cutoff and fresh decision/risk gates still apply; other restrictions and changed contracts do not use this path.

Mutation preparation uses its verified durable decision and session binding plus fresh broker reconciliation. It does
not reread the market calendar after the decision is bound, so an unrelated calendar outage cannot prevent accepted
order recovery or the scheduled close. New decision construction still reads and verifies the broker calendar.
Cycle runners require an explicit decision-evidence verifier before durable binding. The verifier checks canonical
market-data references and owns any legitimate empty evidence; omitting it cannot bypass verification.
Each new entry risk decision retains its pricing quote event time and the snapshot's maximum quote age. Approval
expires at that event-time deadline or an earlier broker, intent, or session deadline. The final submit transaction
rechecks the persisted expiry after writer/grant locks and broker reads, so retries or worker restarts cannot extend
it. An expired entry follows the existing durable no-send path. Close-only recovery keeps its separate close lease.

Broker-session startup verifies account identity and permissions, account configuration, positions, orders, fills,
and order lookup access. It does not require the calendar endpoint, so an outage cannot prevent a replacement worker
from starting recovery of a bound decision.
Capital activation uses the current exact reconciliation for flatness, rather than the session's startup position
and order counts. A failed activation remains a typed initialization failure; the native controller reacquires its
scoped runtime on a subsequent durable tick instead of publishing a permanently passive OBSERVE driver.
A correctly bound mandate on an already held OBSERVE account initializes a reconciliation-only driver. It retains
the exact authority generation and active kill, acquires no capital grant or mutation cycle, and publishes a blocked
pass with a durable reconciliation timer. The deployment hook verifies that completed operational pass; it does not
assert trading authority. Fresh exact reconciliation alone does not clear the hold. An observed authority change
rebinds through normal preparation, while the existing incomplete-reconciliation recovery path remains unchanged.
Invalid strategy, account, build lineage, or grant continuation still fails initialization. A rejected capital risk
policy remains an explicit blocked-pass diagnostic while this held driver reconciles; it grants no trading capability.
Every fresh activation or rearm still requires strict risk-policy validation before reconciliation or successor-authority
changes.
Migration 0244 admits a single reviewed exception for Jev v46 PAPER. Only the corrected account-bound request
can select the successor of the OBSERVE cash hold at version 2006. PostgreSQL checks the original discrepancy,
the two acknowledged fee postings totaling $8.14, the matching cash decrease and fresh exact flat snapshots within
60 seconds. The settlement checks below still apply. The migration writes no authority state. The normal controller
must reconcile, rotate to clear OBSERVE and pass the PAPER activation checks. A different hold cannot use this route.

Migration 0086 permits recovery of an OBSERVE successor restricted by an incomplete reconciliation after earlier
research trading has settled. It requires matching sandbox research ancestry, a fresh exact flat account cut after
the restriction, terminal intents, no bound active cycle, and no unresolved mutations or open orders. Both the
application selector and PostgreSQL authority trigger enforce the same settlement predicate. Operator holds remain
restricted and historical trading records are retained.

Broker reconciliation recaptures changing history or lagging fill activities at most twice, 500 milliseconds apart,
before persisting a snapshot. A broker terminal fill may precede local acknowledged-intent recovery; recorded terminal
outcomes and aggregate fills still must agree. Equity marks from separate account and position observations remain
visible as valuation differences, while cash, inventory, cost basis, fees, and ledger reconciliation remain exact.
Flat accounts require exact equity agreement. Matching receipt timestamps do not make separate broker responses atomic.

## Runtime architecture

Live decision construction runs in a scoped reusable Node worker thread so synchronous validation and canonical hashing
cannot block broker-cache replies or controller timers. OBSERVE and PAPER share one construction permit per process.
Successful requests retain the thread. Failure, deadline, interruption or scope closure terminates it; queued work
cannot start until any required termination finishes. An idle exited worker is replaced before reuse.
The worker uses the same constructors and hashes, and the controller owns the returned
frozen document. Broker mutations and authority checks remain in the controller. Native replay provides the same
constructor in its virtual-clock runtime, preserving its sealed executable and deterministic timing.

The existing `bayn.execution.decision-build` span records `bayn.decision.worker.lifecycle` as `cold` when that
serialized acquisition requires a new thread (including replacement or a failed spawn), or `reused` when it selects
an existing healthy thread. Closed-scope rejection has no lifecycle classification. The span duration includes
acquisition and construction, not time waiting for the shared permit. Compare natural cold and reused samples on
the same deployed revision and with comparable inputs; the label alone proves neither a latency improvement nor
profitable execution. This diagnostic exports no request, account, symbol, payload or thread identifiers and cannot
change the decision result if its annotation sink fails.

Replacement execution workers start their read-only Kafka projection before exposing the Restate endpoint.
Their `/startup-ready` probe latches only after the initial history rebuild; the activation hook requires both
current replicas ready. Shared native activation preflight also waits for current history before reading the
predecessor and authority. Failure leaves the predecessor untouched. After startup, source invalidation still
blocks new entries while broker observation and liquidation remain available.

Each new native controller pass retains `jevObservationReferences` in its existing pass result and PostgreSQL
`last_pass` projection. The sorted, deduplicated hashes come only from successful Jev observation persistence or
successful batch-store results, including recovered batches. The journaled advance result binds these references
into its version-two execution receipt. Each hash resolves the exact persisted observation, whose manifest identifies its
snapshot and whose existing batch plans identify candidate requests and terminal receipts. Store access does not
prove that an observation was selected, submitted, traded, or profitable.

The `complete` flag describes only this pass's reference collection, not complete controller knowledge or capture
coverage. Ordinary passes create entry observations; pending entry-batch recovery has no fixed count.
The collection retains at most sixteen unique hashes (about one KiB of hash data). A legitimate recovery touching
more becomes explicitly incomplete rather than changing trading behavior. A failed store operation, unavailable
store instrumentation, or invalid reference also marks the collection incomplete. Waiting and expected failure
results keep references already collected; an aborted action without a returned result has no reference claim.
An empty complete collection means no Jev observation references were returned by these instrumented operations.
It does not rule out reuse of a previously bound decision or access to other evidence.

Legacy journal and projection results keep the field absent, with unknown reference coverage and byte-identical
version-one receipt hashes. Replays retain only their original references and do not rerun evaluation or fabricate
a fresh capture. This linkage does not prove full-session capture completeness or repair missing historical links.

- `BaynExecutionController` schedules financial passes. Restate serializes handlers by canonical account-binding hash,
  persists timers and retries, and resumes after worker replacement.
- The execution worker runs one bounded `advanceExecutionOnce` pass per tick. Restate is not treated as broker
  exactly-once delivery; durable intents and deterministic IDs remain the external-side-effect boundary.
- `BaynEntryInference` watches committed work and dispatches provider calls while the financial driver initializes
  or recovers. The financial driver reuses the same PostgreSQL and Jev services.
- The account process retains its last admitted source and plan. When the result arrives, PostgreSQL checks the
  original source seal and candidate receipts before selection. The owner reuses that preparation when it still
  matches, and reconstructs stored evidence on a cold resume. `bayn.jev.entry-selection` records which path ran.
- Execution acquires a scoped driver directly. Production and replay share one serialized generation-rebinding
  path: when authority changes, the next pass prepares its replacement before advancing. Failed or interrupted
  preparation retains the clients and retries preparation without running the stale driver. Production preparation
  is bounded by the existing initialization budget. Market projection prewarming and controller-status projection
  remain independent of trading acquisition, and public health derives from durable observations.
- Execution inherits the native Restate attempt's trace across lazy acquisition and recovering Effect runtimes.
  Controller scheduling, internal stages, PostgreSQL and broker spans can be inspected together in Tempo and joined
  to structured logs. Propagation reads existing context without adding durable commands or I/O.
- PostgreSQL is the authoritative cycle, grant, intent, mutation, reconciliation, and controller-status ledger.
- Generation settlement indexes the immutable decision document's authority-generation binding. Its existence probe
  stays correlated with the current generation, so PostgreSQL cannot hash and decode unrelated historical evidence.
  Migration 104 adds the expression index; the recovery predicates, row locks and authority checks remain unchanged.
- Each writer transaction reserves its own PostgreSQL connection and holds the advisory fence through commit or
  rollback. A disconnected transaction fails without replaying its writes; the next pass obtains a usable connection
  and reconciles durable state. Nested fence calls stay in their owning transaction.
- Recovery recognizes a cycle that completes with verified terminal fills after a system failure restricts authority.
  It still requires fresh exact, flat reconciliation and the normal OBSERVE successor before reactivation. An operator
  kill remains restricted.
- PostgreSQL statements use a session limit below the smaller operation and reconciliation budget. The current
  30-second budget gives statements 25 seconds, reserving five seconds for cancellation and rollback. Smaller budgets
  reserve half their time. The client closes a connection with no network activity halfway through that remaining
  allowance (27.5 seconds for the current budget), so a lost response cannot leave transaction cleanup waiting forever.
  Its custom socket factory retains the SQL adapter's `TCP_NODELAY` setting for ordinary and cancellation connections.
  The aggregate execution deadline remains unchanged, and an uncertain mutation still requires durable lookup and reconciliation.
- Connection acquisition and transaction startup are cancellable, including when both pool connections are occupied
  or a BEGIN/fence-query acknowledgment is lost. Interrupted startup still rolls back before releasing its connection
  and writer permit. Commit and rollback retain their cleanup semantics. TigerBeetle requests have their own operation deadline;
  cancellation invalidates the transport and the next request creates its replacement without replaying a mutation.
- The pinned Effect 4 PostgreSQL adapter owns connections through its native protocol pool. Interrupted reservations
  return their pool slots. The integration regression cancels two queued writers and verifies that every pool slot
  remains usable; proving only one subsequent query misses a one-slot leak.
  Pool maintenance and connection deadlines use the live clock, so replay time jumps do not drive transport timers.
- Authority transition timestamps retain PostgreSQL microsecond precision as UTC strings through SQL comparisons and
  writes. Converting the transition cut through JavaScript `Date` can place it before a fresh reconciliation within the
  same millisecond and leave recovery restricted. Public authority observations keep their canonical millisecond format.
- The `effect@4.1.4` package patch exposes its SQL transaction semaphore. The writer fence supplies that semaphore
  with its reserved transaction connection, so nested SQL savepoints serialize while connection acquisition and
  transaction startup remain cancellable. The regression rolls back one nested transaction and preserves its sibling's writes.
- Bayn enables SQL span propagation. The pinned PostgreSQL adapter records `postgresql.pid` from the backend startup
  packet on statement and writer-control spans. Transaction startup and finalization stay under their owning
  `sql.transaction` span, including empty and failed transactions. Streams that acquire another connection report
  that connection's PID. Correlate the PID, database pod and exact span interval with PostgreSQL logs and wait samples;
  process IDs can be reused after a connection ends. This adds no SQL, network requests, polling or metric labels.
  Clients without SQL propagation leave shared caller spans unlabelled, and tracing-disabled calls keep their results.
  Slow and failed stage logs retain the PID when their own span carries it, including native writer controls, so
  PostgreSQL correlation survives an unavailable trace. Other span data is omitted and fast successful stages stay quiet.
- Stages record failures, interruption, and successful operations taking at least one second. The logs include stage,
  dependency where known, operation, elapsed time, and trace identity. Connection acquisition, transaction begin/commit/
  rollback, Alpaca reads, TigerBeetle requests, broker snapshot reads, and reconciliation persistence are distinguishable.
- Alpaca read-header spans retain request-local transport phase, attempt/start counts and the latest attempt's
  pre-dispatch and response-wait durations. Failed or interrupted reads log only those bounded fields and the authored
  operation. Pre-dispatch includes pool waiting and connection establishment; it cannot distinguish DNS, CONNECT or
  TLS. A dispatch start does not prove that the broker received the request. Mock clients without the interceptor
  report `unobserved`, not a fabricated phase. No request/response values, hostnames, credentials or account identifiers
  enter this diagnostic. Retry, total deadline, proxy ownership and all trading safeguards are unchanged.
- Jev HTTP spans capture only known rate-limit and retry response headers. Authorization, cookie, Set-Cookie and
  API-key header attributes stay absent. HTTP status and timing remain available. The inference client preserves caller-provided redaction.
- Rejected positions responses emit one bounded schema diagnostic on the existing read span and a warning. The
  `broker.decode_field` path uses only authored position fields and `[]` in place of array indices; issue, expected type
  and actual type use fixed categories. Payload values, arbitrary keys, schema messages and account identifiers are
  omitted. The response remains `INVALID_RESPONSE`; unsupported issue shapes report `unknown` rather than formatting
  the error. Successful reads, other endpoints, deadlines, retries, validation and freshness are unchanged.
- Operation-duration histograms use Effect's canonical boundary constructor, including the unbounded overflow bucket.
  Prometheus and OTLP retain the same finite buckets through 60 seconds and count longer operations in overflow.
  Effect 4.1.4 emits that overflow once as `+Inf`.
  Cross-service latency aggregation therefore combines matching buckets without changing alert thresholds or sample gates.
- Failed OTLP trace export attempts emit `Bayn OTLP trace export attempt failed` warnings to stderr. They contain the
  telemetry stage, service, source revision when configured, and HTTP status or transport reason. Collector bodies,
  headers, endpoints, and raw errors are omitted, and command JSON output stays on stdout. Successful exports remain
  quiet. These diagnostics run in the existing background
  exporter and preserve its retry and shutdown limits; they add no execution or closure calls. The pinned exporter can
  discard telemetry and disable exports for 60 seconds after failure, so retained structured pass profiles remain
  necessary when Tempo coverage is incomplete. A failed attempt alone does not establish permanent trace loss.
- A pass deadline records interruption request time and every active stage/dependency with elapsed time before joining
  cancellation. Nested deadlines share the pass's active-stage map; independent passes have separate maps. Its final warning separates
  `executionElapsedMs` from `cancellationElapsedMs`; `bayn.execution.timeout-recovery` and
  `bayn.execution.restriction-persistence` record their own completion durations. A timer that itself ran late remains
  visible in execution elapsed time. These measurements do not claim that an earlier uninstrumented stall had the same cause.
- A generation authority read gets at most one-sixth of the pass budget, capped at five seconds. Authority reads
  separately trace pool acquisition and query execution, and reuse the current transaction when one exists.
  Each uncached reconciliation broker read gets at most one-third of the reconciliation budget, or ten seconds with
  the current configuration. The aggregate pass budget still bounds reconciliation. Background broker polls use the
  adapter's request and retry deadlines, with the cache's freshness budget as their aggregate deadline. Startup preflight
  keeps its own request and retry deadlines. Every snapshot requires matching complete bracketing histories;
  eligible consecutive polls reuse the preceding full after-history as described under [broker polling](#broker-observation-owner).
- The dedicated Bayn PostgreSQL cluster logs statements exceeding one second and lock waits exceeding one second.
  `log_parameter_max_length=0` and `log_parameter_max_length_on_error=0` suppress parameter values. SQL statement text is
  still present in database logs. For a lock wait, correlate the PostgreSQL process ID, blocker ID, application name,
  and timestamp with Bayn's operation/trace interval; database process IDs are not trace IDs. A current read of
  `pg_stat_activity` with `pg_blocking_pids(pid)` distinguishes a lock from a running query. These diagnostic settings do
  not change replication, durability, volumes, or storage placement.
- The Bayn namespace log collector includes the CNPG postgres containers. Database pods do not inherit the
  application's part-of label, so discovery uses the namespace and explicit container names.
- TigerBeetle is the authoritative fee, cost-basis, cash, and realized-P&L ledger.
- Reconciliation reads accounting history once, derives each fill's expected transaction and ledger plan once, and
  reuses those plans for receipt and TigerBeetle verification. The separate completed-fill verifier is removed.
  Source economics, prior inventory including fee debits, transaction hashes, receipts, ledger records and balances
  must still agree. Recovery rebuilds previously committed fee and cash-settlement plans only when a posting is pending.
- Account reconciliation and forward-performance reads paginate the complete expected account history by TigerBeetle
  timestamp. Each request stays within the batch limit. Reads continue through short pages and request one additional
  record to detect unexpected history. Exact record identities, metadata, and aggregate balances remain mandatory;
  a malformed page or transport failure cannot produce an exact result. Individual posting batches and persisted
  simulation-run limits remain unchanged.
- Reconciliation reads Alpaca `FEE` activities alongside fills and orders. Each fee or refund has an immutable
  account/activity identity and a deterministic cash/fee-expense ledger transfer. Delayed fees update exact cash
  reconciliation without changing the opening balance or inventing fills; changed or missing activity history fails
  closed. Fees dated before the opening cash baseline require earlier baseline evidence and are rejected before any
  ledger post; their date alone cannot prove when they settled. Descriptions are not retained because they may contain account details.
- Forward performance deducts delayed fees by their trading date when that date belongs to one authority generation.
  Fees on dates shared by generations leave the receipt insufficient until allocation is supported. Account-wide
  ledger verification includes all fees; cash-yield calculations account for their actual observation window.
  Fees first observed or posted after the selected reconciliation retain their economic-date attribution and
  amounts, but leave the report `INSUFFICIENT_EVIDENCE` with `UNCLOSED_WINDOW`. A closed reconciliation cut cannot
  certify later fee evidence, including a delayed posting of an earlier observation.

- The public Bayn deployment serves read-only status and health. It does not schedule execution or hold mutation
  authority. Its Kubernetes readiness checks fresh PostgreSQL, ledger and cycle-projection reads. Broker reconciliation
  and the bound execution controller retain their own operational readiness in `/readyz` and `/v1/status`.
  The API requires `RESTATE_INGRESS_ORIGIN` to read the controller's sanitized shared `health` view before its SQL
  completion projection. This read remains available while an exclusive financial turn is running. Pending work
  retains its first accepted wake time across retries and coalesced notifications; an overdue obligation makes
  execution unavailable even when the last SQL completion was idle. A controller with no pending obligation can
  remain idle indefinitely. This operational view does not change financial completion receipts or business deadlines.
  It acquires no archive client and performs no ClickHouse probes. Without a direct market-data observation,
  `/v1/status` omits the `signal` dependency and reports `data.status: UNKNOWN`; archive connectivity cannot certify
  live Kafka availability. Trading retains the worker's direct Kafka checks and all entry and position-management gates.
- Broker egress is restricted to the configured Alpaca endpoint through the dedicated CONNECT proxy. Credentials and
  plaintext account identity must never appear in logs, metrics, traces, or status responses.

## Market data

Dorvud's optional technical-indicator stream is joined as immutable decision evidence when
`BAYN_KAFKA_TECHNICAL_FEATURES_TOPIC` is configured. See the
[streaming contract](src/market-data/streaming/README.md#technical-indicator-evidence) for timing, readiness,
source matching, replay and delivery requirements.

Alpaca WebSocket events enter the existing raw Kafka topics. Each execution worker owns a scoped Node worker thread
for its in-memory `@platformatic/kafka` projection. The controller receives requested cuts and readiness status.
Worker failure invalidates reads, and interrupted snapshot requests cancel remote work.

The [shared IEX producer](../dorvud/README.md) streams completed minute bars for all 22 source symbols within the
existing 30-unit subscription budget. Every current Bayn candidate retains its existing quote/trade path. GOOGL,
INTC, META, MSFT, NFLX and TSLA no longer wait for the completed-bar REST polling phase. Source identity, bar finality,
original arrival evidence, immutable decision cuts and freshness deadlines still determine actual eligibility.

Dorvud/Flink independently publishes rolling features to `torghut.market-features.v1`; ClickHouse retains the archive.
The equity [market profile](src/jev/markets.ts) defines the core universe and excludes SPY from entry candidates.
Current [Jev queries](src/jev/observation-query.ts) request candidates only. Independent momentum research adds and
verifies its own benchmark series. The public status service does not consume Kafka.

The projection yields to the Node event loop every 256 consumed records, including records discarded after an
assignment is revoked. Buffered history cannot monopolize the worker while broker I/O, deadlines, and scope
cancellation wait. Incorporation order and committed offsets retain the same rules.

The worker joins a completed feature window to its exact raw bar revisions, a fresh executable quote, and the
trade evidence required by the bound candidate policy.
Corrections invalidate an old feature until its replacement matches. Missing candidates produce explicit exclusions;
an all-excluded observation remains unavailable for entry. A benchmark is required only when the selected research
query requests it. Streaming failures never silently switch to the archive path. Reconciliation and the existing
close-window recovery remain available.

PostgreSQL commits the exact decision and pricing cuts with immutable source references before broker work proceeds.
Streaming evidence has a separate schema and carries no archive-watermark claim. Bayn owns no ClickHouse DDL or
backfill path. See [streaming operations and replay](src/market-data/streaming/README.md) for configuration,
recovery behavior, and evidence boundaries.

## Operations

### Intraday-only scope

Standalone macro strategies, macro ETF sleeves, and the November 30 multi-account cutover verifier have been removed.
Bayn operates solely as a pure intraday quant system on Paper Account #1 (`bayn-alpaca-auth`).

### Replaying controller evidence

Select `public.replay_controller_status(o)` from `public.execution_controller_observations o` for the full pass.
Replay verifies the SHA-256 digest of each referenced calendar, abstention, order array, and hold source.
Build, timestamp, and outcome queries can read the compact status directly.
Migration 0296 shares the order blob with current status and witnesses unchanged heartbeats without a tuple rewrite.

#### Compact the historical partition once

Run the scripts under `tools/operations/controller-history` with `psql -X -v ON_ERROR_STOP=1` as the partition
owner. They require the 0292 schema and run independently of startup. Confirm recovery and WAL headroom first.
Record the active status, report results, latest passes, and partition sizes at a fixed cut.

1. Run `prepare.sql` once. It creates a detached table with the original range, keys, and indexes.
2. Start with one batch. Issue each `CALL` outside a transaction. Use explicit UTC endpoints.

   ```sql
   CALL public.compact_controller_history('2026-10-28T00:00Z', '2027-01-01T07:00Z', 100, 1);
   ```

   The last two arguments bound rows per commit and commits per call. The upper timestamp is exclusive.
   Monitor WAL space, replication lag, and latency before increasing either bound. Cancel to pause.
   Repeat the same range to resume. Each committed row has passed a byte-for-byte replay comparison.
   The source registry retains the original order observation ID for each controller and digest.
   No assessment events fire during the copy. Historical transaction markers stay null.

3. Stop the copy workers. Fence writes during maintenance. Run `swap.sql` with a short statement timeout.
   It checks coverage and order links before it locks the parent exclusively. A missed row aborts the swap.
   Copy any missing interval and retry. The swap removes the staging procedure, verifier, and temporary triggers.
4. Keep `execution_controller_observations_superseded` detached and read-only. Compare capture, post-close,
   profitability, latest-pass, and restart results at the same cut. Verify the weekly and default routes.
   Include the blob store and indexes in the size comparison. Preserve the detached copy on any mismatch.
5. After equivalence and recovery checks, run `retire.sql` to recheck source IDs and remove only the detached
   original. Keep the source registry and shared blobs. Remove these one-time scripts and instructions after
   the last database cut.

### Runtime and historical-report configuration

The live service, execution controller and activation hook use Kafka/Jev market inputs. Their runtime configuration
does not require a pinned daily Signal snapshot or its evaluation dates. ClickHouse connection settings remain
required by the shared configuration for offline evidence reads; they cause no archive acquisition in public status.
This separation does not alter broker, authority, risk or provenance
configuration. The three live manifests omit all eight historical settings below; a running service container does
not supply a historical report context implicitly.

Native intraday forward-performance reports need only the account-bound runtime configuration. They reconstruct
their market evidence from each retained native snapshot, without an unrelated daily snapshot. Reports whose scope
includes legacy daily SIP requests also require all eight settings from the intended immutable daily publication:

| Setting                        | Historical input                 |
| ------------------------------ | -------------------------------- |
| `BAYN_SIGNAL_SNAPSHOT_ID`      | Immutable daily snapshot SHA-256 |
| `BAYN_SIGNAL_PUBLICATION_ASOF` | Publication date, `YYYY-MM-DD`   |
| `BAYN_SIGNAL_CALENDAR_VERSION` | Exact calendar identity          |
| `BAYN_SIGNAL_DATA_START`       | First data date                  |
| `BAYN_SIGNAL_DATA_END`         | Last data date                   |
| `BAYN_SIGNAL_LOOKBACK_START`   | Lookback start date              |
| `BAYN_SIGNAL_EVALUATION_START` | Evaluation start date            |
| `BAYN_SIGNAL_EVALUATION_END`   | Evaluation end date              |

The command requires `node dist/forward-performance-command.js --authority-generation <generation-hash>`.
Native mandates need none of these settings. Only complete absence is optional: partial or malformed historical settings,
including inconsistent evaluation bounds, still fail configuration before evidence reads. A legacy or mixed-history
scope without historical settings fails with an explicit error before any market query or ClickHouse acquisition;
it never omits legacy requests, selects a default snapshot, or implies zero trades or zero performance.
Historical SIP verification retains its explicit evaluation start; intraday archive evidence and immutable receipt
identities keep their existing contracts. Replay/backtest and historical acquisition tools retain their separate
`BAYN_BACKTEST_*` and `BAYN_HISTORY_*` settings.

The forward-performance command emits `bayn.forward-performance-report.v9`. Its hashed `scope` records the requested
`AUTHORITY_GENERATION` and `authorityGenerationHash`, including when no eligible financial cycle exists. Programmatic
account-history reports declare `ACCOUNT` scope. Requested scope does not supply missing financial source or strategy
bindings; those remain null until eligible evidence exists. Its `inferenceExpenses` section joins
all claimed requests, including no-trade cycles, to frozen quotes and verifies the complete account/session set in
TigerBeetle ledger 7002 before attributing estimates to the requested authority generation. Amounts retain USD_PICO
precision. Missing quotes, usage gaps and unverified acknowledgements remain explicit. The stored v4 trading receipt
is unchanged. With `--assessment <assessment-sha256>`, the report attaches a persisted system assessment for the same
account and authority generation. `operatingCostCoverage` is `COMPLETE` only when every candidate session in that
assessment is fully costed. `operatingCostScope` identifies its registration, source cut, and as-of time; it does not
extend that evidence to other windows. Without a matching assessment, coverage remains `INCOMPLETE`. Tariff estimates
cannot establish fully costed profitability. See the [system assessment command](src/system-assessment/README.md#private-reporting-command)
for prospective registration, source capture, and immutable assessment receipts.

### Private inference operating-cost report

The v4 trading receipt verifies trading transfers and broker fees. Its fields do not include operating expenses:
`otherChargedCostsMicros`, `netRealizedPnlAfterCostsMicros`, and `netRealizedReturn` remain null, with
`OPERATING_COST_EVIDENCE_GAP` and profitability `UNDETERMINED`. Independently known cost-coverage, missing-ledger and
unsettled-fee gaps remain explicit when starting capital is unavailable; unavailable financial totals remain null.
Verified gross trading P&L and fees remain visible when the required financial boundary exists. The v6 report's
attached `systemAssessment` supplies actual net economic profit, the policy-bound qualification basis, and
separate profitability and edge verdicts for its registered window. Current assessments use actual fully costed profit;
retained assessments keep their original conservative basis. It does not rewrite the v4 receipt.
Exact trading reconciliation does not prove inference, data, infrastructure, or research expenses are zero.
Complete implementation shortfall also remains unresolved without explicit cost evidence. Existing immutable
receipts keep their original bytes and hashes; this correction applies to newly computed reports.
Tariffs and expense packets are configured on the private command below. Their account/session scope is not
silently applied to a generation or window report.

Inference expenses are distinct from broker cash and execution fees. The read-only operator command reads claimed
Entry claims and their provider stages across all cycles for one account and exchange-session date, including blocked and no-trade cycles:

When a newly acquired request expires during durable claim persistence, the worker records a `NOT_DISPATCHED`
receipt before returning the deadline failure. This positive pre-HTTP evidence supplies zero tokens and zero cost
without a tariff or a TigerBeetle transfer. Missing receipts and dispatched requests without usage remain unknown;
historical gaps cannot be classified as free from the absence of a provider response.

```sh
bayn-inference-cost --session 2026-01-02 --rate-card /private/inference-rates.json
# An already exported, private evidence cut can be evaluated without network or credential access:
bayn-inference-cost --evidence /private/inference-evidence.json --rate-card /private/inference-rates.json
```

The database mode requires `BAYN_POSTGRES_URL`, `BAYN_ALPACA_ACCOUNT_ID`, and the normal PostgreSQL TLS settings.
It does not acquire a broker client, inference client, writer fence, or execution authority. The account and session
filter execute in a repeatable-read, read-only transaction. Reports retain the complete request and quote set without
truncating large sessions. Query, socket and connection deadlines remain enforced. Keep evidence, rate cards, and
report outputs private; they are not public status endpoints, source fixtures, or CI artifacts.
Captured inference-expense verification yields between requests so socket handling and caller cancellation can run
without waiting for the complete session. Read-only capture releases its transaction before this verification;
receipt persistence retains its enclosing writer transaction. Each request still reproduces its full source graph
and original financial cutoff before any result is returned.
`node dist/inference-cost-command.js` is the corresponding compiled entry.

Forward-performance reports discover generation-scoped expense sessions with a direct generation predicate and
the request generation/cycle index. Account-wide discovery retains all generations and the complete-session limit.

Migration 190 closes expired v3 Jev batch plans from terminal cycles once, without restoring a retired inference
path. It verifies the original plan and request hashes and independently committed claims. Requests without claims
remain `UNATTEMPTED`; claimed requests without receipts receive an `ABANDONED` resolution. Original evidence stays
immutable, missing receipts do not become zero-cost evidence, and unexpected provider receipts abort the migration.

The native execution server also owns an independent inference-expense projection. It subscribes to committed
PostgreSQL notifications before draining retained work at startup and after every reconnect. Admissions, source changes,
terminal cycles and research receipts wake independent account and research projections; notification bursts coalesce
into one pending wake. Idle projections perform no work-discovery queries. Original batch expiries and persisted recovery
deadlines schedule known work without renewing its deadline. Each account pass reads at most four pages of 64 pending
terminal-cycle batches and settles those past their original request expiry
through the existing idempotent finalizer. This closes evidence after an admission expires or the process restarts;
it makes no provider calls and cannot bind a decision or authorize an order.
An account-bound cursor survives physical session recreation and wraps at the end of the sweep, so failed batches
remain retryable without starving later work. Process restart may reset this progress hint; committed results remain authoritative.
Expiry selection and its remaining-work check materialize account-scoped unresolved work before reading expiry
from retained plan payloads. Completed history therefore stays outside payload decoding on every recovery wake.
The original expiry, deterministic cursor order and 64-item page still govern recovery, including unclaimed work
and work from older generations.

The same pass then reads at most 64 changed, billable sources for its bound account, freezes the original request/receipt/resolution hashes and tariff
in `inference_expense_quotes`, and posts deterministic transfers to TigerBeetle ledger **7002**. Current Jev-only
requests retain separate `CHART` and `JEV` stage quotes, including unsuccessful calls. Historical requests retain their original `BASE_START` quotes and skips,
with batches of at most 64 quotes per write. Their transfer identities include the
provider stage; retained single-provider Jev expenses keep their original identities. That ledger's unit is
**USD_PICO**: one USD is 1,000,000,000,000 units, so a single input token at the current Jev list price records 42,000
units without rounding each call. Session accounts debit estimated inference expense (code 510) and credit
estimate clearing (code 230). The trading ledger and broker cash balances retain their existing units and purpose.

Each account's expense pass has one nonblocking PostgreSQL advisory owner across execution-server replicas.
Research expense projection uses a separate owner and continues independently. Each pass owns one physical
PostgreSQL connection with the normal TLS and query, socket and connection deadlines. Its statements commit
normally before ledger I/O; closing the connection releases ownership on completion, failure or interruption,
including a lost lock-acquisition response. A replica that encounters a busy owner retains that known obligation and
retries until it can drain, including after an owner crashes; successful drains return to waiting for committed hints
or an original deadline. Failed work uses capped recovery backoff. Ownership
avoids duplicate scans and quote contention; frozen evidence and deterministic ledger IDs still enforce correctness.
During ledger I/O, a same-session keepalive runs at half the configured PostgreSQL statement/connect budget to
preserve ownership through the unchanged socket inactivity deadline. Separate LISTEN sessions use the same physical-session
keepalive, without holding a transaction or discovering work. A listener failure interrupts its drain and reconnects
before recovering retained work; a keepalive failure interrupts the affected session.

PostgreSQL delivers these hints at commit. If its notification queue fills, the notifying domain transaction fails
and rolls back. The caller must observe that failure and recover the same durable identity before retrying.
Listeners remain outside transactions while idle so they do not retain notification-queue history.

Migration 173 backfills pending work once from the retained request and quote metadata. Inserts of resolutions,
receipts, handoffs, claims, terminals, and skips enqueue the affected request in the same PostgreSQL transaction.
Discovery examines this queue instead of rescanning historical requests on every pass. Only the selected batch
loads the original request, handoff, receipt, resolution, and stage evidence for verification. Coverage counts distinct
provider stages so multiple retained quote versions cannot hide an unquoted stage.

Freezing quotes retires a queue item only when its current source is fully covered. Cleanup compares the observed
sequence revision, preserving a concurrent late receipt; deletion and re-enqueue cannot reuse a revision. A crash
between freezing and cleanup leaves recoverable work. Historical quotes, tariffs, verification timestamps, financial
transfers, and source evidence keep their original identities and bytes.

For Jev 1.16 the [published input price](https://docs.typesafe.ai/models) is $0.021 per million tokens from
December 16 through December 31, 2026 UTC. January 1, 2027 starts the standard $0.042 rate. Output tokens are free.
The quote uses the stage date and preserves the original price after settlement.

This projection starts with sessions on 2026-10-05 and the reviewed, frozen Jev 1.13.0 list-price assumption:
$0.042 per million input tokens and zero output charge, verified at `https://docs.typesafe.ai/models` on
2026-10-07 UTC. Decisions API charges use its standard input and cache tariffs, with free output, verified on
2026-10-25 against the [Decisions guide](https://developers.openai.com/api/docs/guides/decisions) and
[pricing table](https://developers.openai.com/api/docs/pricing). Cache reads and writes are subsets of total input;
the projection subtracts them before applying their separate tariffs. The rate card identifies where Bayn applies
these assumptions; it does not establish a provider invoice or guarantee future prices.

Current snapshots use `bayn.inference-cost-evidence.v2`, include the committed handoff, and report both stages in
`bayn.inference-cost-report.v3`. `requestCount` counts parent claims and `providerRequestCount` counts their stages.
Retained v1 financial evidence and quotes remain auditable through a read-only projection; they cannot enter the
current executable request codecs. Later reviewed tariffs apply to new quotes. Existing quotes cannot be repriced
or deleted. A lost TigerBeetle or PostgreSQL acknowledgement replays the same records and verifies all metadata.

A committed chart response can be priced when the dependent Jev call fails or its completion is lost. Missing Jev
usage remains unknown. A subsequent retained Jev receipt adds that stage's expense without charging the chart again.
A skipped Jev call is zero only when the handoff or original expiry receipt proves non-dispatch. Missing responses
never establish a free call. `verified_at` proves the frozen quote's expected ledger records, not invoice reconciliation.
Retained rejected or abandoned responses with valid usage remain included. Earlier sessions remain outside coverage.

The projection owns separate scoped PostgreSQL and TigerBeetle clients. Closing positions never waits for it.
Both execution replicas may safely recover the same pending quotes. To inspect a complete private session cut:

Expense reports drain requests and frozen quotes through one streamed PostgreSQL statement. Its original snapshot
also covers reads inside a READ COMMITTED execution writer transaction. Read-only reports and source captures finish
their enclosing transaction before reconstructing source evidence, verifying frozen prefixes, hashing the cut, or
reconciling the external ledger. Verification uses the captured rows and rejects malformed or incomplete evidence;
it never rereads a repaired request in place of its original cut. Writer-fenced evaluations retain their transaction
and roll back on verification failure. Pricing and coverage reuse decoded usage facts; a charge bound to an earlier
pending source prefix is validated against that prefix. The complete-session limits, SQL and socket guards, and
operation deadlines remain unchanged. The reader pins a native TigerBeetle timestamp and verifies every session
transfer and the history-enabled account balances at that cut. A subsequent quote read identifies legitimate charges committed
while the report runs; unknown transfers and mismatched balances still fail. Only the original captured quotes
contribute to the report subtotal. Trading and expense posting continue throughout the read.

Current staged financial evidence shares initial and selected chart preparation only within one synchronous request
decode. Reuse binds the complete canonical chart, protocol, funding and response material, including response bytes,
not merely claimed hashes. Every checkpoint, handoff, receipt, original clock and completion check remains in force.
Retained protocols keep their original readers. This reduces repeated source reconstruction without narrowing complete-session
coverage or treating booked trading results or estimated model costs as fully loaded profit.

The `--ledger-session` command emits `bayn.inference-expense-ledger-report.v3`. Its `coverage` includes the exact
`matchedQuoteHashes`, the current-source `knownEstimatedCostPicoUsd` subtotal, and provider stages on
`requestsWithCoverageIssues`. The underlying ledger reader retains its v2 contract and verified transfer totals;
the additional CLI fields remain metered diagnostics, with `invoiceReconciled: false`.
`sourceAsOf` identifies the PostgreSQL capture;
`ledgerTimestampMax`, `verifiedSessionTransferCount` and `exactLedgerPrefix` identify the verified native prefix. `transferCount` and
`knownEstimatedCostPicoUsd` describe the captured quote set. Forward reports retain both cut witnesses. These
timestamps belong to different systems and are never compared to infer ordering. Pending quotes remain explicitly
unverified, and verification does not establish invoice reconciliation. Stage counters use only captured quotes: a
validated priced quote resolves an earlier pending quote for the same stage, including proven zero-cost non-dispatch.
A stage with no priced quote remains a gap; later owner quotes cannot resolve a gap in an earlier capture.

```sh
node dist/inference-cost-command.js --ledger-session 2026-10-06
```

This mode needs the database/account settings above plus `BAYN_TIGERBEETLE_ADDRESSES` and the normal cluster ID
(default 2001). It reads the frozen tariff rather than accepting a replacement rate card. It verifies every original
request graph, the full scoped TigerBeetle account and transfer sets, and posted balances. `coverage` lists missing
quotes, pending verification and priced-usage gaps; `completeMeteredCoverage` requires all three to be zero.
The report gives the source cut and ledger observation times separately. Concurrent posting can fail reconciliation
and must be retried rather than accepted as a matching subset. Even complete metered coverage remains an estimate:
The private ledger command's `coverage.requestsWithCoverageIssues` identifies each missing quote, unverified ledger acknowledgement, unknown
usage or unpriced model with its request ID, purpose and immutable evidence hashes. It excludes account identity
and model payloads. An abandoned request without a receipt remains an unknown charge; absence of a response cannot
establish that the provider performed no billable work. The forward-performance summary retains aggregate counts.
`invoiceReconciled` is false. Prepaid credit refills, provider invoice allocation, data, infrastructure and research
expenses need their own evidence; this projection alone cannot populate complete economic profit or qualify a policy.

Rate cards use `bayn.inference-rate-card.v1` with a `rates` array. Each rate has `provider: "typesafe"`, an exact `model`,
`currency: "USD"`, a `source` description, canonical UTC `effectiveFrom` / exclusive `effectiveUntil` instants, and
`inputMicrosPerMillionTokens` / `outputMicrosPerMillionTokens` as unsigned decimal integer strings. Supply the tariff
applicable to the requested period; a list price is an estimate, not proof of a negotiated rate or an invoice. Model
intervals may not overlap. Missing model/date coverage is unpriced, not free. An explicit zero output rate is valid.

For non-200 Jev responses, the client reads at most 8 KiB within the original inference deadline and retains only
validated pinned-model and input/output usage fields for metering. The failed receipt's response hash binds that
exact metering projection, not the complete HTTP error body. A separate optional
`bayn.jev-provider-diagnostics.v1` projection retains a provider request ID (at most 128 ASCII identifier characters),
structured error code/type (at most 64 characters each), and a valid `Retry-After` delay up to 24 hours or HTTP date.
Client errors retain header identifiers and retry hints when reading the body fails or reaches its original deadline.
Error text, echoed prompts, credentials and arbitrary fields are excluded. These provider-supplied diagnostics
describe the response; they neither establish billable usage nor schedule a retry. Missing, malformed, oversized or interrupted usage remains
unknown; status failures never authorize a decision. Previously saved receipts and their missing usage remain unchanged.

The report verifies immutable request, receipt, rejected-response, and resolution hashes. A rejected or abandoned
decision can still carry billable usage. A claim without retained usage stays unknown: it does not prove either that
the provider received a request or that no charge occurred. Identical repeated evidence is deduplicated by request
identity; conflicting duplicates fail. Token counts are safe integers. Cost arithmetic retains pico-USD precision
and rounds the aggregate upward to micro-USD only once. These are metered estimates, not invoice-reconciled costs.

`bayn.inference-cost-report.v3` includes `requestTimings`, keyed by the same request/stage identity as the cost
lines. Each row retains the provider start time when recorded and the priced amount in pico-USD. A metered failure
can have a known expense and an unknown start time. Tariff selection may use the existing handoff or observation
reference when needed; that reference is never reported as an observed provider start time.

`knownEstimatedCostMicros` is the priced, recorded subtotal. `estimatedTotalCostMicros` is null whenever any claimed
request has unknown usage or any metered request is unpriced. `invoiceReconciled` remains false. The account binding,
session, as-of cut, evidence hashes, tariff hashes, and report hash make an exported report reproducible. This command
does not write to TigerBeetle or change the broker's cash balance. A strategy economic report may subtract the supported
operating-cost estimate from trading P&L while retaining its incomplete-coverage status; provider invoice reconciliation,
credits, taxes, shared subscriptions, data costs, and allocated infrastructure costs remain separate evidence requirements.

Supply `--expenses /private/expenses.json` to produce `bayn.inference-economic-report.v1`, containing the unchanged
metered `inference` report and a separate `economic` report. The packet has `evidence` conforming to
`OperatingCostEvidenceSchema` in `src/operating-costs.ts` and `artifacts: [{ sha256, path }]`. Artifact paths resolve
relative to the packet; each original file is rehashed before reporting. Keep invoices, receipts, account bindings,
reviewed allocations, and results outside the repository and public endpoints.

The normalized evidence binds the same account/session, its as-of cut, an optional reconciled trading P&L source,
and explicit coverage for `INFERENCE`, `DATA`, `INFRASTRUCTURE`, and `RESEARCH`. Every complete category, including
zero expenses, needs supporting source evidence. Consumption lines retain invoice/line identities, original file
hashes, service dates, credits, all account/session allocations and the unallocated remainder. Allocations and
credits must reconcile exactly. Identical imports are idempotent; conflicting identities, reused credit/payment
artifacts, unsupported coverage, and over-allocation fail. A credit note is assigned to one original invoice line;
split credit documents or partial invoice payments require an explicitly extended normalization contract.

Prepaid credit purchases belong to `prepaidFunding`, not session consumption. Invoice and payment-receipt evidence
describe one purchase, not two expenses. No remaining prepaid balance is inferred without an opening balance and
complete usage history. A provider payment receipt is not a bank reconciliation. An inference invoice allocation
replaces the tariff estimate for economic P&L; it is never added to the same estimated usage. The frozen qualification
cost comparison separately uses the greater of the applicable tariff or actual inference expense. Missing model
usage keeps that qualification amount unresolved even when a complete provider invoice is available.

The `economic` result uses `bayn.operating-cost-report.v2`. It reports actual fully costed profit in
`netEconomicPnlMicros` and conservative qualification profit in `qualificationPnlMicros`. The qualification figure
subtracts `qualificationPremiumMicros`, the excess of the greater invoice-or-tariff inference cost over the invoice
amount, from actual profit. This applies the conservative inference rule once. The qualification figure is null if
any operating-cost category, trading P&L, or required inference usage is unresolved. Zero-trade sessions still retain
their operating expenses. A positive actual profit can therefore have negative qualification profit.
These operating-cost report fields retain their existing conservative meaning. The current system assessment uses
actual fully costed profit for its qualification series and marked-risk path; the tariff premium remains a diagnostic.
Retained assessments continue to reproduce their original conservative deductions.

`netEconomicPnlMicros` and `totalOperatingCostMicros` remain null until all expense categories have complete evidence.
Partial reports show invoice and tariff subtotals separately and expose unknown/unpriced inference usage. Source
hashes prove file identity, not issuer authenticity, correct classification or coverage completeness: those remain
reviewed input assertions. This read-only import never mutates broker cash, TigerBeetle, an invoice provider or a bank.

### Operational diagnostics

Every native execution advance emits one correlated completion or failure record with its controller key, epoch,
sequence, source revision, wall elapsed time, outcome, receipt and next delay when available, and a per-pass
`stageTimings` profile. Each stage includes its dependency and operation, call count, inclusive elapsed time, maximum
call time, failures and interruptions. Nested stages overlap; their times must not be added to estimate wall time.
The profile uses the existing stage clocks and in-memory pass scope, without additional database or network work.
Execution-document construction uses the complete durable-document decoder's active-strategy check and returns its
validated document directly. Durable reads retain the same evidence, identity and risk validation.
Broker submission distinguishes `entry` and `close`, while its transport stage records `SUBMIT` or `CANCEL` through
the complete response and classification. SQL transaction acquisition, lease checks, begin, commit and rollback have
separate spans. SQL `server.address`, `server.port` and `db.namespace` identify the configured connection target,
including URI host, port, user and database overrides. See the
[critical-path investigation](../../docs/runbooks/bayn-cycle-operations.md#execution-critical-path).

Jev observation reconstruction failures retain a bounded `observationCheck` and, for broker snapshots, an
`observationField`. The top-level error identifies schema, source reconstruction, observation time, universe/feed/topic,
window, decision lag, session boundary, premature/stale portfolio evidence, feature definition or content identity.
The underlying cause remains attached, but arbitrary provider payloads and account data are not copied into the
top-level diagnostic message. Valid observation bytes, identity hashes, rejection predicates and freshness limits
are unchanged. These are failure explanations, not permission to bypass a failed check.

The last terminal cycle may include `entryAllocationReason`. `TURNOVER_BUDGET_EXHAUSTED` means a retained no-trade
decision had a positive signal, a flat portfolio, zero allocated capital, and earlier recorded account/session turnover
at least as large as its bound limit. `ZERO_ALLOCATION` makes no claim about which limit caused a zero allocation.
Missing historical facts remain unclassified. This explanation stays on the last cycle after a following session is
created; it does not rewrite the immutable target-plan reason or change any trading limit. Current turnover checks
admit the immediate sell-plus-buy adjustment, while strictly exposure-reducing closes retain their separate exception.
They do not promise a hard round-trip ceiling that reserves every future sale of newly acquired inventory.

Kafka supervision retains the first invalidation cause in each epoch. Rejoin, rebalance, reassignment and stalled
heartbeat signals have bounded reason codes; arbitrary transport error text is not included in failure telemetry.
Recovery logs connect the failed and rebuilt epochs and record time from the observed failure to a completed bootstrap.
Retries and the existing cooldown do not relax assignment revocation, source verification or required history barriers.
Transport recovery establishes an available projection, not fresh session data or a tradable signal.

The dedicated PostgreSQL cluster collects relation and WAL I/O timings using PostgreSQL 18's `pg_stat_io` and exports
bounded backend-wait and aggregate synchronous-standby measurements. Timing settings, metric availability, statistics
resets, and the distinction between active-query age and actual wait duration must be checked before attribution.
See the [cycle operations runbook](../../docs/runbooks/bayn-cycle-operations.md#database-latency-investigation).

### Delivery

Normal delivery uses the shared Kargo path:

1. merge reviewed source to `main`;
2. build the three exact multi-architecture images and publish their immutable `kargo-sha-<source>-run-<run>` aliases;
3. let the `bayn` Warehouse and automatic Stage copy that source into `kargo/bayn`, update all three runtime image
   bindings and the existing research build lineage, and push the generated GitOps commit; and
4. let Argo reconcile the execution worker, activation hook, and status service in their existing sync order.

Builds are scoped to Bayn inputs and finish when later commits arrive. There is no separate release workflow or
promotion-eligibility script. Kargo controls delivery; the native activation hook and runtime enforce the configured
account, strategy, capital grant, reconciliation, and order-risk contracts.

Bayn disables the shared workflow's default index publisher and prepares all three indexes in its existing
`publish-cohort` job. That job waits for all six platform jobs to finish with success, preserving their native checks,
pushes, cache-warming policy and log uploads. It resolves each architecture tag once, validates source commit,
commit timestamp and platform through the resulting immutable digest, then passes those same digests to the shared
OCI index helper. All six platform proofs must pass before any index is created. Preparation uses only `sha-<source>`
tags; it publishes neither `latest` nor a Kargo alias. The job checks each returned index's exact child set by digest,
verifies all three source/run receipts, uploads the existing cohort artifact, and rechecks source eligibility before
publishing any discovery alias. A failed preparation may leave undiscoverable indexes, but cannot expose a partial
output set to discovery. Kargo continues to require the complete cohort from one source and run.

This consolidation reduces publication jobs from four ARC runners to one, avoiding three runner starts per eligible
release while retaining the existing 15-minute cohort budget. It does not change runner counts, storage, build
concurrency or timeouts. Other consumers retain the shared `publish_index: true` default. This is a structural work
reduction, not a measured release-latency or cost result. Workflow-only changes keep the existing non-publication
filters; static and PR validation do not prove live use of the consolidated publisher. The next ordinary eligible
Bayn build exercises it through the normal release path.

A release that retires executable decision or market-data contracts must follow its reviewed cutover procedure.
Verify that unfinished cycles remain recoverable by their owning release and that broker orders, positions and
ledger balances reconcile before the handoff. Retain terminal financial documents and their original hashes.
The current strategy transition is documented in the [Jev v44 PAPER restoration](../../docs/bayn/positive-net-target-cutover.md#restoration-after-pure-etf).

Do not deploy directly or submit a broker order manually. A code-only release cannot change the sealed research request
or grant live capital authority. When the strategy identity changes, rotate and review the sealed PAPER research mandate
with the same broker identity and risk limits before promotion; Kargo then carries that request into the new build
lineage. Image publication alone does not authorize the revised strategy.

## Endpoints

- `GET /livez`: process liveness.
- `GET /readyz`: current dependency and execution-readiness projection.
- `GET /status-readyz`: status-service readiness, requiring a fresh health pass and available PostgreSQL,
  TigerBeetle and cycle-projection reads. The status Deployment uses this probe so broker-confirmation waits and
  trading restrictions remain visible through `/v1/status`. Execution readiness and order admission are unchanged.
- `GET /v1/status`: bounded controller, strategy, authority, cycle, reconciliation, accounting, build, and blocker
  state.

When cash fees are waiting for REST records or posted debits are waiting for account cash, the broker projection
reports `BROKER_CASH_FEES_PENDING`. This retains the typed observation failure without exposing provider payloads.
Trading readiness and ordinary submission continue to wait for settlement; other broker failures remain distinct.

The status process opens without a live broker HTTP preflight. Its health passes read the revision-bound canonical
broker projection each time, so an unavailable broker remains visible as degraded status and can recover without a
process restart. Execution workers retain their verified broker session and all existing order-admission checks.

The status projection checks trusted position-snapshot clock regression using the account, observation time and
ingestion sequence of the same latest eligible snapshot. PostgreSQL can use the existing account/time index to
search only observations newer than that snapshot and no later than the query clock. Durable ingestion order,
future exclusion, legacy ambiguity and rejection on clock regression are unchanged. The separate legacy maximum
can still scan the trusted tail, so this does not bound the whole status query. No schema or setting changes are required.

Status [economics](src/cycle/observability.ts) labels cumulative accounting `ACCOUNT_HISTORY`, spanning authority
generations. `realizedCloseCount` counts closing accounting transactions: SELL for long inventory and BUY for the
short-accounting schema, including partial fills. Use the report's balanced `positionEpisodes` for entry-to-flat
episode counts. Its execution-fee
subtotal includes recorded fill fees and posted broker fees; unposted charges and operating expenses remain outside it.
The retained `forwardPerformance` receipt identifies its own generation, source revision and measurement window,
independently of the current worker. When absent, it is null with `forwardPerformanceUnavailableReason=NO_PERSISTED_RECEIPT`.
Receipt persistence requires the terminal generation and complete evidence described in
[forward-performance reporting](#operations). An active generation or unresolved provider usage can therefore have
exact trading reconciliation while its persisted report is unavailable. Use the separately budgeted read-only
generation report for provisional diagnostics; retained unknown usage stays explicit until provider evidence resolves it.

The private execution worker also serves `GET /startup-ready` for its initial history-rebuild barrier; it is separate
from status-service health and current trading readiness.

When all snapshot candidates are excluded, structured `inputReadiness` retains the rejected observation's window,
required feature definition, candidate count and counts with matching features or a completed final-minute bar.
These bounded diagnostics retain their original observation time. They describe that failed source cut, not current
consumer health or upstream completeness. Free-form provider payloads, symbols and prices stay out of this field.

`executionSession` in `/v1/status` reports the current session's business readiness separately from process health and
startup ownership. `PREOPEN` and `WARMUP` require realized PAPER authority, clear kill state, exact reconciliation,
zero unresolved mutations, an account-bound broker and a matching active Restate controller with a durable pass.
They do not require a snapshot before the first full rolling window exists. `INPUT_UNAVAILABLE`,
`EVALUATION_UNAVAILABLE`, `DECISION_LAGGING`, `BLOCKED` and `RECOVERY_ONLY` are not ready. An ordinary no-trade result is
`ABSTAINING`; it is distinct from a blocked session. The authenticated shared
`BaynExecutionController/<account-key>/activateDeployment` handler verifies deployment ownership and handoff, warms
the private broker-observation owner, and waits for a fresh completed native pass and its successor after the
sequence observed at request entry. Reactivation wakes a deferred controller even on the same revision. Its immediate
probe is bound to the activation invocation and worker revision; retries retain that identity, and a new explicit
activation can retry an exhausted probe. Delayed deliveries remain subject to the existing exclusive sequence checks.
Its verified result remains available for seven days, and the activation Job logs the invocation ID. The journal is
removed at completion so the
bearer header is not retained with the result. Private activation, deactivation, ticks and
status handlers retain exclusive state mutation or shared reads as appropriate. Deployment activation alone does not
establish trading readiness.

Controller rotation commits the active successor in one exclusive transition after a fresh broker publication;
it never persists an inactive intermediate owner. The exact predecessor epoch and binding still fence the change,
and a failed or uncertain projection replays the same successor projection. A deactivation during preparation
supersedes the pending rotation. Retained `activate` and `deactivate` calls remain supported.
An unavailable initial broker capture waits for the existing serial observation owner to recover. Shared status establishes
progress only; a fresh exclusive capture confirms publication before rotation. Readiness uses bounded journaled
batches with durable waits and a new immutable-target/authority preflight between batches. The workflow can remain
pending beyond the hook client's wait and finish when the broker recovers, while a superseding deployment or
deactivation fences it. It never resumes an administratively paused Restate invocation. The broker observation
store still has one revision-bound owner: cutover can make predecessor broker reads unavailable, and the old source
does not regain trading permission. Native passes retain their independent freshness and authority checks.

Controller completion persists only an explicit absolute domain deadline. A completed pass without one waits for
a stream event. Worker completion, persistence and transport time never reset the original deadline; an elapsed wake
runs on the next bounded continuation. A failed post-pass projection check selects its explicit recovery deadline.
These wake times grant no execution authority and retain fresh reconciliation,
quote, risk and submission checks.

When decision construction fails because the fenced broker projection has no admissible cut,
the retained failure preserves the typed `NO_ADMISSIBLE_CUT` marker. Ordinary quote updates then
honor the existing broker recovery deadline, as direct reconciliation failures already do. Early
retries keep an earlier outstanding deadline. Broker publications, inference completion and source
startup, readiness or recovery events can still wake the owner immediately. Provider timeouts and
unrelated decision failures do not acquire this marker from their message text, and every retry
performs the normal fresh financial checks.

A blocked pass with that marker and a known broker snapshot also asks the observation owner to
refresh the rejected snapshot. The owner accepts only the current revision and snapshot hash.
It keeps the existing projection and broker quota deadline, coalesces requests behind any pending
capture and leaves the controller's recovery deadline intact. Only a new publication can trigger
a broker wake through this path.

For equities, the first observation is one minute and two seconds after the exchange opens, bounded below
by submission opening. Continuous crypto admissions immediately use their completed rolling history; their first
observation time equals submission opening. Both calculations use the persisted `executionCalendarSchemaVersion`,
which is also exposed on the current and last cycle.
The decision deadline adds the protocol's maximum decision lag to the later of that observation and the attempt's
creation time. A later intraday attempt receives its own allowance; repeated waiting passes cannot extend it.
`bayn_cycle_first_observation_timestamp_seconds`, `bayn_cycle_decision_deadline_timestamp_seconds`,
`bayn_execution_session_ready` and `bayn_execution_session_condition` expose the same projection to monitoring.
These facts establish session operation, not economic qualification or permission to bypass native admission.

Controller `lastOutcome` distinguishes `Waiting`, `Completed`, and `Blocked`. `lastPass` retains the recovery action
and its readiness or lifecycle reason. `JEV_POSITION_HELD` identifies a reconciled position that remains open. Snapshot
waits retain the affected symbol, missing timestamp, required feature definition and window, or first available time when known.
Both `autonomousCycleLoop.lastPass` and `executionController.status.lastPass` expose these structured fields. Free-form
readiness and failure messages stay out of the public response. Historical pass observations without these details remain readable.
New tagged waiting observations require exactly one lifecycle reason or structured readiness detail. Pre-open,
mutation recovery backoff, pending broker intents, unavailable close data, and ordinary holding remain distinct.

Candidate observations are stored in the append-only `intraday_candidate_observations` table before inference proceeds.
Native content hashes bind the cycle, authority generation, protocol, snapshot manifest, raw rows, and reconciled
portfolio. Entry decisions additionally bind the completed inference batch. Price exits bind the verified liquidation rows and the policy sealed into the original entry. The corresponding log
contains that hash, candidate symbols, and source exclusions. A failed audit write fails the pass.

Protective exits also emit `bayn.jev-protective-quote-diagnostics.v1`. Its
`IEX_EXCHANGE_ONLY_NOT_NBBO` reference scope and `pairedFeedComparisonAvailable=false` make clear that the trigger was
observed on the configured exchange-only feed, not proved against a consolidated quote. The event retains the exact
quote timestamp, approximate spread in basis points, and the entry spread threshold for comparison, without quote
prices, inventory, or account identifiers. A wide spread does not suppress a protective exit: entry eligibility and
risk-reducing liquidation have different purposes. This diagnostic does not change the stop, decision identity,
quote freshness, model input, data entitlement, or broker/capital authority. Consolidated-price comparisons require
separately verified evidence and cannot be inferred from a subsequent paper fill.

Execution latency metrics use separate clocks:

| Metric suffix (`bayn_cycle_…_latency_seconds`) | Start                        | End                           |
| ---------------------------------------------- | ---------------------------- | ----------------------------- |
| `intent_to_submit`                             | Intent creation              | `SUBMIT_STARTED`              |
| `order_acknowledgement`                        | `SUBMIT_STARTED`             | `SUBMIT_ACCEPTED`             |
| `order_observation`                            | Intent creation              | First local order observation |
| `intent_to_broker_fill`                        | Intent creation              | Broker fill source timestamp  |
| `fill`                                         | Intent creation              | Local fill observation        |
| `fill_ingestion`                               | Broker fill source timestamp | Local fill observation        |

Acknowledgement includes local pretransmission work after `SUBMIT_STARTED`; it is not the HTTP request duration.
It replaces the previous acknowledgement metric's intent-to-order-observation calculation. Recovery that finds an
order without a recorded acceptance does not invent an acknowledgement sample. Missing samples are omitted;
negative differences are excluded and counted in `bayn_cycle_latency_clock_regressions`.

Decision building and close preparation share the current pass's reconciliation. Additional uses check its age and
current authority version; stale evidence or changed authority requires another reconciliation. The result does not
survive the serialized pass or its broker mutation. Exact native reconciliation also fills the generation-owned
submit cache. Its account identity, reconciliation ID and authority version are checked under the final writer fence;
a newer reconciliation, later broker observation or another mutation invalidates that version. Cache misses,
discrepancies, unknown mutations, pending orders, stale evidence and authority changes deny submission. Submit consumes
the version before broker I/O; cancellation, recovery and failed reconciliation invalidate it. Replaying the consumed
reconciliation cannot refill it. Only a new native exact reconciliation supplies another version.

Transmission reads positions, open orders and account from the shared observation in one payload without broker GETs.
Position, order or cash drift from the reconciled cut denies transmission. Observed account blocks and buying power,
persisted grant, all risk limits, quote/risk expiry and the final submit deadline remain enforced. An external broker
change becomes visible on the next complete background poll; the observation is not an atomic broker lock. The
projection preserves broker order and fill source timestamps at their original precision (up to nine fractional
digits) and validates the complete payload before publishing availability. Poll and observation clocks remain
canonical millisecond UTC instants; source event precision does not change freshness or mutation fences. The
confirmation stage is `bayn.execution.broker-state-confirmation`. Its latency falls within `order_acknowledgement`,
after `SUBMIT_STARTED`; it does not account for the earlier intent-to-start delay.

Run forward-performance reports outside execution-controller pods, in a separately budgeted reporting process. A November 13 diagnostic
report exhausted a controller's 1 GiB memory limit and restarted it; the report subsequently completed in a 4 GiB
API pod. That single success is not a memory bound. See the [investigation](../../docs/bayn/archive/system-investigation-2026-11-13.md)
for the measured result and remaining evidence gaps.

The read-only forward-performance command can isolate one durable mandate. Take the exact
`capitalActivation.generationHash` from `/v1/status` when `capitalActivation._tag` is `Realized`, and run it in the
configured reporting or API runtime, **never an execution-controller pod**:

```sh
node dist/forward-performance-command.js --authority-generation <generation-hash>
```

Execution-controller workloads set `BAYN_REPORTING_ALLOWED=false`. The forward-performance and system-assessment
commands reject work there before configuration/evidence reads or launching a supervised worker; `--help` remains
available. This is an operational guard, not a credential or capital-authority boundary. Reporting stays in a separate
pod memory budget; increasing a controller limit is not a reporting fix. Do not override this guard for diagnostics.

Both commands emit a JSON **stderr** resource observation on completion, failure or cooperative interruption.
`peakResidentSetKiB` is native Node's process-lifetime resident-set high-water mark, including startup, not current
heap usage or an inferred memory bound. `elapsedMs` covers the measured report operation through output publication;
the separate supervisor budget retains its documented scope below. Financial stdout and receipt hashes do not contain
resource measurements. A SIGKILL/OOM can prevent the final observation: absent peak evidence stays unmeasured, never
zero. The supervisor's small streaming-capture process is separate from the measured report worker. Size reporting
resources from repeated, source-bound full-report runs with representative retained generations and controller
restart/readiness readback before and after the load. A single successful report in a 4 GiB API pod proves neither
a general memory bound nor profitable operation.

For an explicit aggregate deadline on the read-only report, append `--deadline-ms <milliseconds>` after the generation
and optional assessment arguments:

```sh
node dist/forward-performance-command.js --authority-generation <generation-hash> --deadline-ms 30000
```

The value must be a decimal integer from 1 to 2147483647. This opt-in supervises the unchanged report command in a
separate process, so CPU-bound work cannot prevent the supervisor's timer from cancelling it. The budget covers worker
startup, configuration, evidence reads, validation, encoding, private streaming capture, worker cleanup and removal of
the named capture file. The capture directory is mode `0700` and its file is mode `0600`. On deadline, cancellation sends
TERM and escalates to KILL after one second through the native process scope; scheduling and process reaping can add
time, so this is not an exact final-exit deadline. Worker failure, timeout or failure to remove named capture data publishes
no report stdout. Only a successful worker whose capture and cleanup finish within the budget publishes the exact original bytes,
including the terminal newline, from its still-open file descriptor. That final stdout transfer and descriptor close
follow the budget; downstream backpressure, a broken pipe or external termination can interrupt publication. Stdout
publication is not atomic. The deployed Linux runtime supports reading the capture after unlinking it.

`--deadline-ms` cannot be combined with `--persist-receipt` or any `--system-*` operation; invalid combinations fail
before configuration or evidence access. Without the flag, command behavior and timeout policy are unchanged. External
supervisors should allow cancellation and reaping time before killing this supervisor itself.

That invocation remains read-only. To append the generation report to the durable forward-performance receipt table,
opt in explicitly after the evidence window has closed:

```sh
node dist/forward-performance-command.js --authority-generation <generation-hash> --persist-receipt
```

Receipt persistence requires a terminal PAPER generation with sufficient, closed, exactly reconciled evidence.
Terminal means either already superseded, or still current but non-effective with the system-authored completion or
activation-expiry restriction reconciled after that restriction. The latter permits the receipt required by normal
authority rollover without first requiring rollover itself. Operator kills and retryable restrictions do not qualify.
A non-null reconciliation timestamp alone does not prove terminality. The command rejects active or unsettled
generations, open windows, unknown costs and other evidence gaps before inserting anything; use the read-only
invocation for provisional diagnostics. Terminality and the final cycle are checked inside the append transaction.
Appending a receipt does not update authority, clear a kill, or itself rearm a mandate.
An expired sandbox mandate with no execution evidence may use the existing rearm path without a profitability
receipt. That narrow exception requires a fresh exact reconciliation, a trusted flat position observation, no open
or unknown orders, and settled mutations. Any fill, accounted execution or positive filled-order quantity bound to
the generation retains the receipt requirement. Zero executions remain unqualified and never imply profitability.

That receipt requirement concerns retirement by completion or activation expiry. Recovery from a recognized temporary
system restriction under a standing research request follows the settlement and grant checks described above,
including fresh exact reconciliation, flat positions and settled mutations. It does not establish economic
qualification or replace the separate qualified-capital contract.

The write command acquires the execution writer fence before reading report evidence and holds it through the
append and commit, so broker/accounting ingestion cannot change the snapshot between evaluation and persistence.
The fenced operation is bounded by the configured operation timeout and fails without writing when the fence is busy.
Read-only diagnostics retain their independent repeatable-read, read-only transaction and do not acquire that fence.
Within one report, completed intraday cycles with identical retrospective archive query material share bounded bar
pages. Their key includes the symbol, feed, session, calendar and exact report cutoff. Full-universe watermark captures
also share one cancellable read across symbols when every other query field agrees; each result still verifies its own
decision identity and original watermark lower bounds. No evidence or query result is cached across reports.
Retained Jev readers similarly pass one verified observation through batch and target
reconstruction; their quote binding projects already verified source rows without weakening current admission.
These optimizations do not establish that a complete report meets a requested deadline; measure that on the full cut.
Opening and closing balance queries resolve their time cuts before looking up account snapshots through the existing
account-event index. They retain the full financial history and original reconciliation and generation boundaries.
Persistence is append-only and idempotent for unchanged evidence; the creation timestamp comes from the fixed
evidence cut, not invocation time. A conflicting receipt for the same authority generation fails closed.

The command always requires `--authority-generation`; omitting `--persist-receipt` keeps that same generation scope
read-only. Programmatic account-history reports may span retired strategies and mandates and declare `ACCOUNT` scope.
Account history that includes legacy daily SIP evidence requires the historical settings described above; native-only
history does not. A scope without completed executions remains unqualified.
The command emits `bayn.forward-performance-report.v9`. Its `receipt` contains the unchanged v4 financial receipt with explicit broker cash settlement rounding;
`positionEpisodes` measures completed entry-to-flat episodes separately from fill transactions. `inferenceExpenses`
attributes ledger-verified session estimates to the requested generation. Each session retains the exact current
`matchedQuoteHashes` and `requestsWithCoverageIssues`, including the provider stage, receipt/resolution identities,
and missing quote, unverified ledger, unknown usage, or unpriced usage reason. Earlier quote versions remain verified
for integrity but do not enter the selected subtotal. The subtotal and coverage use the same complete source matcher.
These private diagnostics contain no account ID or provider request/response payload.

`executionDiagnostics` counts occurrences of the existing execution-quality failure predicates in the same
measurement pass. Its fixed 14-category vocabulary contains no identifiers, symbols, timestamps, prices or raw
evidence. Counts are predicate failures, not unique affected trades or independent root causes: a missing accounting
binding can also trigger quantity and terminal-price gaps. Existing short-circuit and continuation behavior is
unchanged, so a zero count is not proof that every downstream predicate was evaluated. `NOT_EVALUATED` retains null
transaction/fill counts when unverified decisions short-circuit measurement; `NO_EXECUTION_EVIDENCE` distinguishes
absent executions from `EVALUATED` evidence. The report hash binds these diagnostics, but the immutable v4 financial
receipt and hash do not change. No additional query, accounting write, admission decision or profitability assertion
is made.

`receiptPersistence: NOT_CHECKED` means the read-only evidence is provisional: the command has not checked whether
the generation is terminal or whether a receipt was previously saved. An active generation may legitimately have
`NO_PERSISTED_RECEIPT` in status. Only a successful `--persist-receipt` transaction changes the output marker to
`PERSISTED_TERMINAL`; failed admission emits no successful report. `reportHash` binds that marker and all diagnostics,
while the immutable per-generation receipt and its hash retain their existing schema and meaning.

`nativeAlpha` retains verified intraday-alpha engine and basket identities through actual execution and completed
position attribution. It separates committed decision coverage, filled quantities, supported episode gross P&L and
unallocated account costs. Blocked and unfinished decisions retain their evidence gaps; planned neutrality does not
establish filled neutrality. Observed intent/order counts record positive evidence; zero observed rows in an unknown
scope do not prove no submission. `knownCompleted*` fields are supported closed-episode subtotals; `complete*` fields
require complete terminal entry-fill ownership and closure, with no omitted unverified decision for an engine total.
`financialConservation.status: RECONCILED` describes an arithmetic bridge to the scoped receipt totals, not final fee coverage
or fully costed engine profit; the receipt's evidence status and unknown costs remain unchanged.
See [native alpha performance evidence](../../docs/bayn/native-alpha-performance.md)
for scope, ownership and cost limits. This analytical section does not change the stored v4 receipt or its persistence gate.

`costDiagnostics` separates the generation receipt's operating-charge evidence, metered inference estimates, and
the attached assessment's registered cost scope. `receiptOperatingCharges` follows the report's declared account or
generation scope. Metered completeness applies only to `ATTACHED_SESSION_SNAPSHOTS`, with every evaluated session,
generation, and source cut listed explicitly; a partial list cannot establish coverage for an entire receipt window.
No inference sessions means `NO_SESSION_EVIDENCE`, not complete
coverage. Frozen tariff estimates remain `invoiceReconciled: false`; inspect a session with
`bayn-inference-cost --ledger-session YYYY-MM-DD`. They do not establish actual invoiced charges or fill a null
`otherChargedCostsMicros` in the generation receipt.

Without `--assessment <assessment-hash>`, assessment cost coverage is `NO_ASSESSMENT_ATTACHED`. The
registration status is `NOT_INSPECTED`; this does not assert that a registration or invoices are absent from storage.
With an attached assessment, its exact registration hash identifies the registered cost scope. The required
`bayn.operating-cost-evidence.v1` sources cover inference, data, infrastructure, and research consumption with
reviewed source artifacts and registered allocations. An attached assessment exposes incomplete candidate sessions,
their cost-report hashes, and the exact category coverage/source hashes. `operatingCostCoverage` becomes `COMPLETE`
only for a nonempty candidate session set whose costs are all complete, and applies only to `operatingCostScope`.
That assessment does not finalize an active generation or replace unknown costs in the separate generation receipt.
Position episode evidence uses `bayn.position-episode-evidence.v4`. It replays gross fills together with posted,
observed coin-fee accruals from the cumulative account history, retaining their source trades and broker snapshot
provenance in the evidence hash. Matched fee activities settle those debits without subtracting inventory again.
Episode receipt validation matches the UTC day of validated `read_evidence.sourceCreatedAt` to the accrual's verified
`settlement_date`. Every source trade must agree with that UTC cohort. Retained receipts without a source timestamp
use their recorded fee date. Inventory event order continues to use the accrual's `observedAt`.
Episode validation compares an independent cumulative PostgreSQL quantity-and-cost projection with ledger inventory;
the existing generation-scoped financial position count retains its current meaning. Either disagreement blocks measurement.
Missing coin-fee history, unmatched activities with only a trading date, ambiguous ordering, or inconsistent quantities
leave episode counts `UNDETERMINED`. Fee receipt allocation does not establish an individual trade's origin.
Measured episode counts do not remove financial settlement uncertainty or qualify profitability.

Measured evidence includes `completed` position outcomes and `bySymbol` aggregates for complete episodes wholly in
the selected authority generation. Cumulative account history establishes their boundaries, not the report's scope. Each completed outcome retains
its opening and closing transaction IDs, actual first/last fill timestamps, elapsed holding time, buy/sell fill counts,
buy notional, both-sided turnover and gross realized P&L. Partial fills remain one entry-to-flat episode; re-entry starts
a new episode. Inherited and open positions do not enter these completed-outcome statistics. Holding time uses the
original fill instants, including multi-hour and cross-date exits; no current policy deadline is imposed on history.
Per-symbol gross win/loss/flat counts, worst episode and holding distributions expose loss concentration and churn
without treating fill rows as separate trades or selecting a profitable subset after the fact.

Per-episode cost attribution is deliberately narrower than the account fee bridge. Crypto outcomes report
`ATTRIBUTED_ACCRUALS` only when every buy and sell maps uniquely to a posted native coin/cash accrual and each accrual
belongs wholly to that episode. Fill fees and those accrual expenses are summed once; missing, malformed or pooled
source linkage leaves per-episode net P&L null. `netPnlAfterAttributedCostsMicros` subtracts only those attributed costs.
Final broker activity adjustments are excluded, final execution-cost coverage remains `UNDETERMINED`, and all-in
profit remains null. Receipt matching never charges the same observed debit a second time. Equity broker activities
lack the required per-position source attribution, so their per-episode net figures remain null. An asset-level
after-attributed-cost total is emitted only when every completed episode has that attribution. These diagnostics
do not allocate residual account fees, mark open inventory, assign operating costs or change financial receipt hashes.
They run in the existing independent forward-performance command with its existing evidence reads, outside trading.

The offline regression below constructs a synthetic `0.03305` ETH buy, `0.032967375` ETH sell and observed
`0.000082625` ETH debit. It proves the reporting arithmetic only; it is not account or profitability evidence:

```sh
bun test services/bayn/src/forward-performance/position-episodes.test.ts --test-name-pattern 'closes gross fractional'
```

The default report reads performance and inference-expense records in one read-only repeatable-read PostgreSQL
transaction. `--persist-receipt` inherits the existing writer-fence transaction instead.
Read-only CLI reports verify decision documents, inference sources, intraday volume and request-partitioned expense coverage in a
scoped pool of at most eight native workers on x64 or sixteen on ARM64. Each worker uses the original domain verifier and returns compact
projections. The immutable execution index is installed once per worker for each report cut. Source duplicates
remain together, every session quote is verified, and exact TigerBeetle session
reconciliation still follows coverage verification. Results retain source order. Failure, defects, interruption and
deadlines close outstanding workers before the report scope returns; incomplete output is discarded by the supervisor.
The cursor retains at most four jobs per worker as raw-document lookahead and consumes projections in cursor order.
Completed jobs make room for new work without a batch barrier; a failure cancels outstanding work before returning.
The complete PostgreSQL and expense source cut is captured in one read-only transaction, which closes before
independent archive/account-ledger and expense reconstruction/ledger branches run concurrently.
The fenced persistence path retains inline verification and its existing read sequence. The pool's V8 resource limits are advisory when Node's
process-wide heap flags override them; the API container has a 6 GiB memory limit. Its sixteen-core CPU burst
limit supports the pool without increasing the 250m CPU reservation. Reports remain forbidden in execution controllers.
Manifest authentication for archive grouping also uses the same pool, preserving request order and grouping keys.
Completed-session intraday reads run at concurrency eight. Requests for an identical archive window reuse one
verified bar summary within that read while retaining each decision's identity, scope and watermark lower bound.
See the [report measurements](../../docs/bayn/archive/report-performance-2026-11-13.md) for observed timings and limitations.
Research strategy identity follows the cycle's saved PAPER decision or execution intent generation. A cycle may be
created before its generation activates; its creation timestamp does not override that durable binding. Account,
research plan and protocol must still match, and an unbound cycle cannot establish a research strategy identity.
Malformed or ambiguous arguments fail before configuration or evidence reads. A generation-scoped receipt still
requires completed executions and exact accounting; operational readiness and an active research mandate do not
establish profitability.
Historical decisions that the current runtime cannot validate are listed by hash in `receipt.executionQuality.unverifiedDecisionHashes`.
Their accounting remains reportable, but any such decision leaves execution quality and capacity `UNDETERMINED`.
Native archive requests use durable intent symbols independently of decision validation; reporting cannot authorize an order.

Completed native intraday cycles bind performance evidence to `streaming_snapshot_references` or older
`intraday_snapshot_references`. Streaming receipts preserve the original input cut and content hash. Their retrospective
archive request retains every decision lineage offset and verifies that each precedes its consumed partition position.
Full-session volume is requested only after the reconciliation cutoff reaches the exchange session close, even when
the trade completed earlier. Intraday reports retain those fills and accounting while full-session volume is unavailable.
The reader uses the
same universe, IEX feed and exchange calendar as the decision, with the complete regular-session window, a fixed
reconciliation cutoff, and captured Kafka partition offsets. Legacy daily SIP publications remain supported.
Native receipts retain the archive request, source hashes, recorded volume and missing minute timestamps. IEX
recorded participation does not establish consolidated liquidity or real execution capacity from PAPER fills.

A canceled or partially filled order's opportunity shortfall uses the observed finalized closing-minute bar, labeled
`FINAL_MINUTE_BAR_CLOSE`. Missing middle minutes leave full-session participation `UNDETERMINED` while retaining a
valid closing reference and execution measurement. A missing closing bar cannot supply that reference. Reporting
never manufactures bars or changes the decision snapshot's entry freshness rules.

A standing mandate's next scheduled cycle does not make the reconciled performance window incomplete while its
submission window is still in the future and it has no durable decision or intent. Blocked cycles, started cycles,
and any future cycle with durable execution work still prevent a sufficient receipt.

Completion checks materialize the exact cycle and bound decision before evaluating JSON evidence, so unrelated
historical decision bodies cannot enter the completion scan. Account/time indexes support the reconciliation cutoff
and latest broker-event timestamp across every event kind. Identity, terminal-order, partial-fill, unknown-mutation
and exact-reconciliation predicates are unchanged; the indexes do not grant authority or cache mutable evidence.
Migration 0095 builds these indexes transactionally through normal startup migration. Schedule its first rollout
while the account is flat outside the regular session because ordinary index creation blocks table writes.
PostgreSQL initialization warms each client with a read-only `SELECT 1` before exposing it. An initial
`ECONNREFUSED` permits at most three attempts, one second apart. Failed acquisition scopes close before retry;
a successful client remains owned by its application scope. Composition layers do not rebuild a failed client.
Authentication failures and other errors propagate immediately. Caller statements and trading mutations retain their existing execution behavior. Persistent
connection refusal preserves the original failure and prevents startup.

Startup migrations use a private single-connection pool with a fifteen-minute overall deadline, an 895-second SQL
deadline and an 897.5-second socket inactivity deadline. That pool closes when migration completes or fails; runtime
query, socket and trading deadlines remain unchanged. The additive indexes and compatible completion predicate can remain when
rolling back the application image through Kargo; do not remove retained evidence or weaken commit durability.
The execution endpoint's startup probe allows twenty minutes for this bounded migration and initialization. Its
readiness and liveness probes retain their normal cadence after startup.

Execution state and financial evidence use the `bayn` PostgreSQL database in `bayn-db`. Both replicas use local
NVMe storage on Turin and Altra, with separate NVMe WAL volumes and required cross-host synchronous replication.
The read-only native export command can read historical captures from a database that still contains them.

Each PostgreSQL instance reserves 512 MiB of shared buffers and 16 MiB of WAL buffers within its 8 GiB memory limit.
LZ4 WAL compression reduces full-page image traffic. A 4 GiB WAL checkpoint threshold and 15-minute checkpoint
interval spread checkpoint work; the existing five-minute archive timeout still bounds idle WAL archival.
These settings retain fsync, full-page writes and the synchronous standby requirement. Buffer changes require
the existing CNPG rolling restart and switchover, so deploy them while the account is flat outside the regular session.
Compare WAL buffer-full events, WAL bytes, PostgreSQL 18 I/O counters, replica flush lag and native Bayn latency
before and after rollout. A configuration revert through GitOps restores the previous settings without deleting
evidence or changing replication. Compression and larger buffers alone do not establish a faster closure path.

Migration 0127 admits only current Jev cycles (`bayn.autonomous-cycle.v4`, identity v4, policy v3, window v3).
Startup takes the cycle-writer advisory lock and an exclusive lock on `autonomous_cycles`, refuses the cutover
if any retired cycle is unfinished, and installs a write constraint without rewriting terminal history.
Promote while the account is flat outside the regular session; the table lock briefly pauses cycle reads and writes.
If the precondition fails, the transaction rolls back. Settle the existing work through its owning release before
retrying promotion. Recovery uses the previous reviewed image through Kargo; retained terminal rows and decision
codecs remain available to historical performance reporting, and the write constraint continues to reject retired cycles.

## Replay and backtesting

Native simulated broker state uses `bayn.simulated-broker-state.v7`. Fill activity IDs include a zero-padded global
execution ordinal before the order ID, so same-millisecond buys and protective sells retain their execution order
during accounting and checkpoint recovery. Earlier v6 checkpoints require their original executable; new runs and
restores accept v7 only. Production broker activity IDs and accounting ordering are unchanged.

`bayn-gap-recovery` is an offline, original-receipt decision replay command built by
`bun run --filter @proompteng/bayn build:research`. Run it with
`bun run --filter @proompteng/bayn gap:recovery`. It implements the fixed gap-recovery entry rule, with a separate
pure position-exit evaluator, but does not replace the active strategy or submit
orders. See [the gap-recovery contract](../../docs/bayn/gap-recovery.md) for exact
inputs, limitations, and the command.

`src/intraday-replay/six-bar-features.ts` extracts a separate offline research observation from an original-capture
cursor. Each candidate and SPY require six exact consecutive completed regular-session minute bars. The seven
ordered values are the candidate's one-minute close return, five-minute return relative to SPY, SPY's five-minute
return, root-sum-square of five candidate log returns, quote spread in basis points, displayed-size imbalance, and
elapsed calendar-session fraction. Missing minutes are explicit and are never filled from older bars.

The research definition requires a two-second watermark delay, zero producer-clock allowance, and quotes no older
than ten seconds. Each producer publication must precede or equal its original consumer receipt. Both symbols
require positive displayed sizes and spread at most five basis points. Candidate
trades may occur anywhere in the selected window. SPY requires post-window quotes and trades, and its trade must be
no older than ten seconds at observation. This definition is stricter than the streaming source-clock allowance.

Available values, evidenced spread or size exclusions, and unavailable inputs are separate outcomes. Each outcome
binds the definition, source, query, original receipt cut, decoded record-text hashes, and selected availability times.
`recordTextSha256` hashes the decoded UTF-8 text, which can differ from the original byte hash for malformed UTF-8.
Original-byte and receipt-coordinate verification remains a prerequisite for economic use. The in-process capture
export and interval replay APIs have been removed. New complete original intervals are unavailable until the independent
[market-data archive](../../docs/bayn/market-data-archive.md) passes its source and coverage checks. `openBacktestSource`
validates the admitted offline source; it cannot establish an unobserved trading arrival or complete a missing interval.
Malformed inputs fail with a typed error. The result remains `UNQUALIFIED` with controller coverage `UNKNOWN`.
It does not prove capture completeness, train a model, produce an executable snapshot, or change Jev's observed-history
contract. Capture interval verification remains the caller's responsibility before economic research.

The [offline Ridge pair](../../docs/bayn/six-bar-ridge.md#offline-paired-portfolio) uses explicitly admitted
control-study input v10 with deterministic entry and artifact v2. It compares the seven-feature score with the genuine training-only
day-weighted target mean under the same fixed-principal budget and mechanical execution rules. Native
First-completed-minute eligibility is unchanged. It uses original-capture six-bar observations and the
existing serial portfolio; missing inputs remain incomplete even when the baseline would choose cash. It grants
no production registration, qualification or capital authority.

### Bounded mechanical control and turnover comparison

The sole development contract is `bayn.control-study-input.v10`, with explicit `entry`, `management`,
`turnoverPolicy`, `costObjective`, `riskEnvironment` and `openingPeakEquityMicros`. The optional `riskPolicy` pins
approved native policy material; opening capture resolves the request's hash and binding carries that policy into replay.
Preparation validates the native policy before rebinding its account ID to the simulation account. With
`backtest.retainedOpeningRisk`, the study uses that historical Paper policy and requires the opening peak and any
explicit policy to match. When neither policy is pinned, `riskEnvironment` selects the current native profile.
The study retains the deterministic controls, optional frozen residual-shock candidate and Ridge pair.
The mechanical controls and Ridge training price executions from their bound market source and reject
`backtest.equityExecutionTape`.
Older development input versions are rejected. See [control portfolios](../../docs/bayn/control-portfolios.md).

`entry: "JEV"` adds a native Jev entry portfolio beside deterministic controls and requires mechanical exits and
matching native allocation. It evaluates the native model against its own flat ledger, retains each observation,
batch and committed decision, and advances market time through measured provider and fsync journal work before
order pricing. It retains costs for abstentions and incomplete model work. This is an independent policy comparison;
it does not reuse historical model answers or establish profitability. A new evidence directory is required.

`entry: "DETERMINISTIC"` with `management: "MECHANICAL"` creates no provider client. Jev is available only for
entry selection. Independent controls share their explicit IOC execution, finite liquidity, fees, turnover,
loss/drawdown, stop, holding and close rules. They do not qualify the v18 native broker lifecycle or grant authority.

`turnoverPolicy: "ENTRY_AND_EXPECTED_EXIT"` reserves both entry notional and a modeled exit allowance;
`IMMEDIATE_ADJUSTMENT` uses immediate entry admission. These scenario choices cannot block mandatory reducing exits
or guarantee a bound on unknown future exit prices. Freeze them before evaluating outcomes.

Freeze the input, source receipt, exact source revision or file-hash snapshot, and comparison policy before results.
Run each registered input with `--input-sha256` and `--source-receipt-sha256`, preserving failed runs and distinct
output files. Current asset eligibility must be labeled counterfactual rather than historical. A zero allocated data
charge is an explicit incremental-cost scenario, not proof of zero operating costs. Apply further cost/latency stress
without selecting favorable dates or erasing missing observations. Development comparisons do not satisfy the frozen
prospective qualification protocol and never activate a different model, prompt, threshold or trading policy.

For the bounded paired Jev-versus-relative-momentum experiment with shared protective exits, abstentions,
cost coverage and prospective completeness gates, use the
[matched entry study](../../docs/bayn/matched-entry-study.md). It remains an offline opportunity test and grants no
strategy promotion or trading authority.

The [retained session export](../../docs/bayn/study-evidence-export.md) keeps the original v1 batch inventory and a v2
opportunity/cost companion. Standalone protection proof is captured from the original intent, exact risk approval
and historical reconciliation within per-cycle row and byte bounds, then reproduced by the native execution verifier.
Missing proof remains an explicit gap; contradictory proof fails. Complete recorded joins do not independently
verify the ledger, reconcile invoices or establish all-in profit.

For a development comparison of retained Jev entry signals against fixed deterministic rules, use the
[signal study command](../../docs/bayn/jev-signal-study.md). It verifies the original source and measures common
15-minute hypothetical outcomes. It is a signal screen, and its overlapping hypotheses do not form a portfolio
backtest or satisfy the migration's economic acceptance protocol.

The separate [control portfolio command](../../docs/bayn/control-portfolios.md) evaluates full-session deterministic
development portfolios with independent cash and positions, repeated entries, partial exits, and shared execution
accounting. External data expenses reduce reported net equity without changing broker cash, sizing or risk, as in
native replay. The control command accepts only `MECHANICAL` management. Its independent fixed exit profile is an
offline comparison and does not qualify the active v18 strategy or its native broker lifecycle. Retired research model
management and its duplicate execution implementation have been removed. Timing and execution assumptions still
require calibration before prospective acceptance.

Production execution and simulation use `makeTradingEngine`. The engine constructs the execution program and
recovery-first cycle driver from one strategy and risk policy. The broker, market-data source, clock, and isolated
persistence are environment bindings. Replay does not implement its own strategy selection, sizing, order planning,
or accounting coordinator.

The replay broker retains equity LIMIT/DAY orders after an unmatched or partial arrival. Each newly available
accepted quote can fill the remaining quantity until cancellation, full fill or the verified broker session end.
Pre-market and post-market quotes retain their native IEX clock-segment identity. The retained source delivers
quotes in availability order, including brief crossings between controller polls; consuming the verification tail
after trading ends cannot mutate the broker. Crypto LIMIT/IOC orders evaluate their arrival once and cancel any
remainder through the same quote economics and accounting. Displayed liquidity is shared across orders and retries.

Replay checkpoint v10 and broker state v6 retain quote execution evidence and uniquely identify partial-fill and fee
activities and the first broker arrival. Routing quotes cannot execute queued orders or children before activation. Native bracket children remain held until a complete parent fill. OCO groups reduce stop quantity after
a partial target, cancel remaining siblings, and retain stop-limit trigger state through restart. Crypto GTC stops
persist across UTC dates. This sequential quote model cannot qualify venue cancellation races. Restoration reconstructs cumulative order quantities, average prices, cash, inventory, fees and native
activities before exposing the broker. Account inception is retained across restart so regular-close equity references cannot be fabricated before the simulated account began. Each fill selects its retained quote by topic, partition, offset and availability
time, including separate quotes in the same millisecond. Replay cancellations use the shared Alpaca HTTP 204 response
decoder and empty-response hash. Earlier replay checkpoint schemas cannot resume this contract. Missing
original arrival receipts and PAPER's different liquidity assumptions still prevent claiming historical live-fill parity.

Regular-close reference equity retains its valuation qualification through restart. A stale quote or empty bid
still supplies the retained accounting mark for the next day's broker reference, but leaves economic qualification
incomplete for that reporting cut and subsequent cuts. A later fresh quote cannot qualify the missing historical evidence.

The simulated cash account enables crypto when its supplied assets include crypto instruments. Its non-marginable
buying power follows ledger cash through fills and fees, so the native submission guard can enforce crypto eligibility
and available cash. These account conditions are simulation assumptions, not historical account-entitlement evidence.

`backtest-command.js` runs one continuous interval through that engine, including nights and weekends. One simulated
broker, account, portfolio, PostgreSQL database, and TigerBeetle ledger span the entire run. Cash, positions, fees,
risk history, and unresolved orders carry across UTC reporting boundaries. The broker calendar still controls equity
sessions and expiry. It does not close the crypto market. Separate experiments use separate run identities and fresh databases.

For a historical Paper comparison, use the same `retainedOpeningRisk` in both replay inputs. Supply the historical
`accountId`, `policyHash`, opening evidence SHA-256 as `evidenceSha256`, `observedAt`, `dayStartEquityMicros`,
`peakEquityMicros`, and `dailyTradedNotionalMicros`. This input requires original arrivals, an exact regular-session
open, day-start equity equal to opening cash, and zero prior daily turnover. The replay resolves the retained policy
for its synthetic account and carries the historical peak through reconciliation and order risk. The evidence hash
identifies the independently verified opening record. Keep that record with the source receipt outside Git.

```sh
bun run --filter @proompteng/bayn build:research
BAYN_BACKTEST_POSTGRES_URL=postgresql://bayn:bayn@127.0.0.1:5432/bayn_replay \
BAYN_BACKTEST_TIGERBEETLE_ADDRESS=127.0.0.1:53000 \
BAYN_BACKTEST_TIGERBEETLE_CLUSTER_ID=20912 \
BAYN_BACKTEST_TIGERBEETLE_LEDGER=70912 \
node services/bayn/dist/research/backtest-command.js \
  --input backtest.json --arrivals source.ndjson.gz \
  --source-receipt source-receipt.json --source-receipt-sha256 "$SOURCE_RECEIPT_SHA256" --output new-run-directory
```

Provider-backed replay uses `BAYN_JEV_API_KEY` and `BAYN_EGRESS_PROXY` through the existing protected environment.
Historical v49 requests use `bayn.backtest.v11`, with an `inference` object containing `mode: "measured-providers"`,
`models: {"jev": "jev-1.14.0"}`, `inputDefinition: "bayn.jev-entry-state.v24"` and a positive `maximumCalls`
shared by every Jev stage. The input binds `jevInstructionsHash` to the exact compiled instruction document.
`bayn-backtest --instructions` reports it. `costs` uses `bayn.inference-rate-card.v1` with effective-dated provider/model
rates. Candidate and chart ablation require only Jev tariffs; deterministic momentum requires none. Current preparation
selects the registered policy's tariffs. Original OpenAI receipts retain their original cache tariffs for financial
reading only. A call without its rate remains an unresolved expense and cannot establish complete economics.
The input also declares
`allocatedDataCostPerSessionMicros`, either a priced integer-string allocation or explicit `null` when unknown.
An unknown allocation preserves execution evidence while making sessions and net results incomplete; it never
becomes a zero expense. Control comparisons and net-label training require a priced allocation. Changing these
assumptions changes the run identity.

New explicit-engine requests use `bayn.backtest.v13`, `strategyBinding` and `alphaBaselinePreparations`, and emit
`bayn.backtest-report.v11`. Retained v12 requests preserve their `alphaBaselineSources` and report-v10 contract.
Their decision scheduler consumes retained source arrivals, actual broker changes and
the native controller's absolute deadlines across reporting boundaries. `pollIntervalMs` remains a legacy input
field and does not schedule v12/v13 decisions. Registered replay requires authenticated original arrival evidence,
the complete native calendar, the exact engine policy and independently witnessed alpha baseline availability.
See [native replay and qualification](src/system-assessment/README.md#native-engine-replay-and-timing).

The current alpha v2 policy disables catalyst inference. Its replay acquires no provider client, requires no provider
tariffs, and must retain zero provider calls; broker, data and operating costs keep their usual evidence requirements.
Native alpha prepares and commits its pure market baseline on the existing native wake before regular-session warmup,
retaining actual query inputs and acquisition clocks. Native reuse requires that source by the original observation
cut. Research v13 additionally requires an independent committed witness by the original command start, retaining
both clocks and exact source hashes in the report. An unwitnessed first baseline or unavailable peer-engine source
remains an explicit gap and prevents complete economics. Historical observation timestamps and refreshed snapshots
cannot be substituted for independent availability.

An unregistered equity backtest can pass `--equity-execution-tape execution.ndjson.gz` and include
`equityExecutionTape` with the file's `sha256`, `startAt`, and `endAt` in its input. The tape uses
gzip-compressed NDJSON. The first line supplies `schemaVersion: "bayn.historical-sip-execution-tape.v2"`,
`startAt`, and `endAt`. The remaining lines supply time-ordered events covering the replay interval. Each
line is at most 4,096 bytes. The declared hash covers the compressed bytes.
Each event has a `symbol`, a UTC source timestamp `at`, and a `kind`. Quotes supply `bid`, `ask`,
`bidSize`, and `askSize`. Trades supply `price`. A verified Alpaca REST source receipt requires tape quotes for
exactly its acquired equity symbols. Other source types require quotes for every symbol in the configured equity
universe. The tape retains the full strategy universe identity, and unacquired symbols remain excluded from the
decision source.

The controller reads its original recorded arrivals for decisions. The simulated equity broker prices fills on
the separate SIP tape and elects stops from trades that reach the stop inside a fresh preceding NBBO. The
checkpoint binds the tape digest and the electing trade and quote. The equity broker evaluates every quote and
keeps the initial arrival and the first resting quote in each consecutive run of limit-price misses.
All fills, stop elections, and other outcomes retain their individual receipts. Historical event timestamps model broker
availability at millisecond resolution. The CLI streams and verifies the complete tape before replay. It retains
compact event and quote indexes in memory for execution and checkpoint verification. Broker liquidity and
partial-fill assumptions remain part of the experiment. Registered latency assessments use their sealed source.
If an equity stop becomes active without a verified SIP tape, the replay retains its modeled fills for diagnosis
and marks its economics incomplete.

The provider uses an independent live clock. Replay retains original provider requests, responses and timestamps
in `inference-calls.ndjson` before advancing market and database time. Each call identifies its provider stage
and remaining deadline. Chart inference, the durable handoff and Jev share the original ten-second entry window;
the second provider receives only the remaining time. Concurrent calls share elapsed time. Native
PostgreSQL batch and evaluation stores retain the mapped evidence and enforce the original inference deadline.
Failed or interrupted calls with unresolved charges make the cost result incomplete. Known charges use the declared
tariff with each call rounded upward to one micro-dollar. Invoice verification remains required for qualification.

Native replay uses the same protected CONNECT-proxy transport as production for both providers. Its provider-call ceiling counts dispatch
attempts, including failures and interrupted calls, and never refunds or retries an exhausted slot. Provider timing
still includes the actual test host and network path; original-session timing and production capacity require
independent verification. The complete report is written privately to `report.json`; stdout contains a small summary.

Final authorization samples measured elapsed time after provider, persistence, writer-lock, grant and broker reads.
Every replay reconciliation, including those inside the cycle driver, uses that measured clock after ingestion.
During measured operations, the replay account's transaction-acceptance clock advances with PostgreSQL wall time,
including evidence queries, insertions and work in the enclosing transaction. Recorded observation timestamps retain
their synchronized replay time. Reconciliation returns that published source timestamp; it cannot stamp evidence
ahead of the account and market-data clocks. Provider synchronization advances deadlines without parsing historical
arrivals. Source publication waits until inference has finished; its file-processing time is excluded from both
elapsed-time and PostgreSQL measurements. Native operation timers pause at that same boundary and resume with their
remaining duration; provider request timers retain their independent wall clock. The database clock resumes even
when parsing fails or is interrupted. Provider, persistence and clock-synchronization work remain measured. Completing
the measured scope retains elapsed time and publishes arrivals through that timestamp before scheduling or valuation.
The source reader excludes time only while reading a chunk or consuming due arrivals. Polls between cached future
arrivals and after verified EOF retain their broker deadline ticks without pausing either measured clock. This avoids
pause/resume database writes on empty source checks. Every native poll, causal arrival, reconciliation, financial
record and original operation deadline remains required. A source clock failure prevents further advancement.
Deferred exit deadlines therefore still include native work before transaction acceptance.
Bootstrap advances the persisted account clock after reconciliation before activating its capital grant.
Initialization starts one minute before the first registered open and retains its measured start, completion and
elapsed time in the report. If initialization misses that open, the run fails without rewinding or omitting opening
coverage. The scheduled session boundaries remain the supplied calendar's open and close.
This preserves causal ordering between broker observations and their reconciliation; a partial IOC entry can finish
after its exit and fresh exact-flat evidence. Clock failures remain explicit and cannot produce a successful receipt.
Risk expiry and the submission lease use the same final timestamp. Controlled regressions reject expired evidence
without a broker submission, including time spent advancing retained replay data. Full lifecycle simulation must
also prove arrival-time pricing, position management, exact-flat completion and fresh reentry. These timing tests
do not establish economic performance.

Replay uses the production generation driver for restricted-cycle settlement, exact-flat reconciliation and
reactivation. A blocked cycle may re-enter after the existing delay only when its immutable decision belongs to
an earlier generation; a block in the current generation remains terminal. Restart preserves the recovered grant,
and operator restrictions remain held. Session-close valuation selects the most recent retained quote that was
available at close, even when a later arrival has replaced the projection's current quote.

The broker calendar must include the next trading session after the final replay date. The production scheduler
selects that successor after finishing its last position; omitting it is an input error even when all requested market
hours have data. Retain the actual Alpaca calendar response, including holidays and early closes. The export's
`calendar.json` lists the selected data sessions; extend the backtest calendar with verified broker calendar context.
The successor supplies scheduling context only. The declared interval controls execution and source coverage.

Every input uses `bayn.backtest-source.v2`, a complete source file, and a separately pinned source receipt. Captured Kafka and historical REST declare different transport provenance. Hashes, source
coordinates, the complete `marketSources` inventory, record ordering, and interval coverage must validate before database setup. A native capture retains every configured market in its original global consumer sequence. Capture receipts
establish the retained stream's bounds; they do not establish historical liquidity or original delivery for REST data.
See the [streaming guide](src/market-data/streaming/README.md) for source capture and Dorvud feature regeneration.

Each pass records the engine's decision/cycle result and simulated broker state. Entry and position-management waits
retain typed readiness: pending, rejected or expired inference and unavailable market inputs count as missing decision
data, even when a later deterministic exit succeeds. A verified model hold remains distinct from unavailable evidence.
The final `bayn.backtest-report.v5`
retains every session's schedule, closing broker equity, net equity after known model and allocated data costs,
and reconciliation, plus cumulative net equity change, observed peak
and drawdown, final broker orders/fills/positions, durable accounting counts, and input identities. The output keeps
the exact input, source receipt, pass log, decoded entry and closing decisions, accounting rows with full integer precision, and hashes. Valuations retain the last observed valid bid, its age, and whether displayed bid liquidity was positive; that accounting mark never relaxes executable-quote freshness. A stale or zero-liquidity held-position mark stays in the pass log for diagnosis but counts as a missing qualifying valuation, so the session cannot report complete economics. The same check applies at session close: an unqualified closing mark remains visible in closing equity but cannot update reported peak or drawdown. Preserve the source file and both databases with the report.

Simulation accounts are isolated from production. The command cannot acquire Alpaca trading credentials, target a
remote production database, overwrite a populated replay database, or change capital authority. Missing data,
failed passes, unresolved orders/positions, or accounting mismatches remain visible and prevent acceptance.
Repeated simulated orders consume each quote's declared displayed-liquidity budget once per symbol and side; a new
quote identity starts a new budget. Checkpoint restoration replays the same consumption before accepting fills.
The session schedule counts unavailable required decision observations separately from successful no-trade and
expected lifecycle waits. Failed or expired entry inference is unavailable decision data even when its token usage
can be fully priced. Only a complete valid decision can report no eligible candidate. Close-only market sells support
fractional liquidation with fresh, sufficient arrival
liquidity; an unsupported market remainder fails the simulation. See the streaming guide's
[close and coverage acceptance](src/market-data/streaming/README.md#replay-close-and-coverage-acceptance). Negative
returns are valid measurements. Reconciled simulated results do not establish profitability or calibrate broker fills.

### ETF Noise Area v4 research

[The v4 walk-forward command](tools/research/etf/research-noise-area-v4.ts) tests three fixed changes and their combinations
against exact [Wave 6A B0](../../docs/bayn/evidence/2026-11-27-10yr-16etf-noise-area/README.md), not a new live
default. It trades only QQQ and SMH in replay; XLK, SPY and IWM supply breadth. Use the existing read-only
`agents-artifacts` credentials for the [pinned 5m SIP tape](../../docs/bayn/evidence/2026-11-27-10yr-qqq-smh-conditioning/protocol.md)
and the [daily carry inputs](tools/vol-regime-carry-data.ts).

1. At the committed research revision, run `bun services/bayn/tools/research/etf/research-noise-area-v4.ts --develop`. Record the
   source SHA and development receipt before accessing Holdout. The annual forward folds (2019–23) choose on
   expanding prior history with 20 official sessions purged before each test. The 2024–26 arms are frozen to the
   final development choice with the same purge. Prior bars may warm features across the seam, never positions.
2. From that same revision, run `bun services/bayn/tools/research/etf/research-noise-area-v4.ts --score <receipt-sha256>`. The
   command checks the source, development replay and B0 parity before opening Holdout. It emits only a Markdown
   summary; no per-bar, per-trade, or per-day reports.

- **Sizing:** scale each B0 reservation by at most one, inversely to realized noise (overnight log gap plus
  completed intraday log returns in quadrature), relative to the prior 14 same-clock observations. An inactive
  name never transfers its reservation to another name.
- **Regime:** the candidate must close beyond its first 15-minute range and VWAP. Require all four peer snapshots
  and at least three peers on the same side of their open and VWAP. From 11:30 to 13:30 ET, also require
  directional net progress of at least 35% of the last hour's absolute path.
- **Exit:** instead of the opposite band, initialize a fill-anchored 4× five-minute ATR stop. Only a completed
  close showing strictly more than 1.2R activates breakeven and the one-way Chandelier ratchet. An already-active
  stop wins on an ambiguous bar. Exits use the next observed open, or flatten 15 minutes before the scheduled
  close. There is no re-entry; the exit change alone cannot reduce the number of round trips.

All arms use a fixed $100k B0 sizing base, whole shares, a $180k marked-gross ceiling, 2/5/10 bp **round-trip**
costs and 0.21 bp on sells. CAGR and drawdown use starting capital plus cumulative net P&L, with no reinvestment.
Turnover is mean daily two-sided raw traded value over starting capital. At **both** stress costs the locked arm
must be profitable, exceed B0 by >1 CAGR percentage point and >0.15 Sharpe, clear DSR ≥0.95 and a paired
stationary-block p <0.05, and improve both metrics in at least two of the three Holdout years. Each retained
part must lift both metrics standalone and against the locked arm without that part. An incomplete Holdout
execution path vetoes promotion. Descriptive arms cannot replace a failed lock.

[DSR](https://doi.org/10.3905/jpm.2014.40.5.094) deflates for this eight-arm grid, not earlier research on
the same years. The archive does not establish executable quotes, arrival latency, market impact or borrow.
These results cannot authorize a switch from the frozen live v2/v3 configurations.

## Historical data workflow

`bun run --filter @proompteng/bayn history --input job.json` is the single offline data tool. Its four operations
prepare inputs for the same backtest command. It is excluded from the service build and image; deployed Bayn keeps
read-only ClickHouse access. See `tools/market-data/history.ts` for the strict job schema.

1. **Acquire:** provide `operation: "acquire"`, `outputDirectory`, and `request` with
   `schemaVersion: "bayn.alpaca-backfill.v1"`, `startDate`, `endDate`, `symbols`, and `executionSessions`.
   `BAYN_ALPACA_KEY_ID` and `BAYN_ALPACA_SECRET_KEY` use the existing integration. The tool requests raw IEX minute
   bars for every completed broker-calendar session and quotes/trades for each execution session. It follows all
   pagination, caches original response bytes and receipts, and resumes identical requests. Quote and trade queries
   use disjoint windows of at most one hour, with the inclusive end set to the final nanosecond before the next
   window. This bounds capture size before hashing and retention. Up to three queries per session run concurrently,
   sharing one limit of 180 historical data attempts per rolling minute, including retries. Use one acquisition per
   output directory. On restart, the tool verifies and reuses committed pages and chunks. It publishes the manifest
   last, with chunks listed in planned order. Coverage combines the windows per symbol and session. Changed requests
   require a new immutable dataset. Missing minutes remain missing and appear in per-symbol/session coverage.
   One-sided quotes retain the provider's zero price and size, including an absent ask. Native replay records these
   quotes as rejected input, so they cannot supply executable prices or qualify an affected observation window.
2. **Publish:** provide `operation: "publish"`, `datasetDirectory`, pinned `datasetId`, and `receiptPath`.
   Configure `BAYN_HISTORY_CLICKHOUSE_URL`, `BAYN_HISTORY_CLICKHOUSE_USERNAME`, and
   `BAYN_HISTORY_CLICKHOUSE_PASSWORD` for the existing offline data administrator. The GitOps schema hook must have
   created the historical tables first. Publication and restoration read records in batches of up to 50,000 rows.
   The publisher inserts only missing records, verifies complete row readback, then publishes the manifest. Restarting
   the same job rechecks existing rows and resumes missing inserts, including an interrupted batch. Conflicting
   records stop publication. It never creates tables or changes permissions.
3. **Restore:** provide `operation: "restore"`, pinned `datasetId`, and `outputDirectory`, using the same explicit
   ClickHouse configuration. Restoration reconstructs identical normalized chunks, calendar, coverage, and manifest;
   every checksum must match. Original HTTP page bodies remain at the acquisition destination. Preserve that archive
   with its provenance receipts.
4. **Export:** provide `operation: "export"`, `datasetDirectory`, `outputDirectory`, `featureJar`, and `request` with
   `schemaVersion: "bayn.alpaca-history-export.v1"`, pinned `datasetId`, consecutive `sessionDates`, canonical
   `universe` (including raw, rolling, and technical topics), `rawDeliveryDelayMs`, `barFinalizationDelayMs`,
   `featureProcessingDelayMs`, exact `featureProducerRevision`, and `featureJarSha256`.
   If any selected session precedes 2025-11-03, provide `legacyQuoteLotSizes` with the verified number of shares
   per round lot for each acquired symbol. Split the export into separate intervals if a lot size changes.
   Alpaca's raw counts stay in the acquired dataset. The receipt binds the map used to convert older quotes
   into share counts for replay. Omit the map for newer sessions, where the provider already reports shares.
   Build the jar using Dorvud's `:technical-analysis-flink:uberJar` task. Export requires acquisition coverage for bars,
   quotes, and trades for every selected dataset symbol/session. It generates both feature families through the
   production Dorvud transitions, writes `source.json`, `source-receipt.json`, `arrivals.ndjson.gz`, calendar and coverage,
   and reports the receipt's SHA-256. Use these with the canonical backtest input and command above.

REST export receipts explicitly list acquired symbols and unacquired strategy candidates. The strategy universe is
the routing and evaluation contract; it does not claim complete acquisition. Missing candidates remain excluded with
zero weight. A result from the seven-symbol dataset must not be described as a full-universe strategy comparison.
Finalized bars become available after minute completion plus both the configured finalization and raw delivery delays.
Simulation fees round separately for each New York session while account cash and positions carry across sessions.

Export archives with `bayn.alpaca-rest-replay-receipt.v4` before starting a new replay. Earlier REST receipts did not
account for the historical lot unit. Re-export from the original acquired dataset to avoid fetching the tape again.
See the [Alpaca quote size contract](https://docs.alpaca.markets/us/reference/stockquotesingle-1) and
[IEX round-lot rule filing](https://www.sec.gov/files/rules/sro/iex/2025/34-104194.pdf).

### Pure ETF development replay

Acquire QQQ, SMH and SPY in the same pinned IEX dataset. Include the 42 calendar days preceding the first
execution session. Finish the dataset by 2023-12-29. For the history export, supply `modeledAlphaProtocolHash`
from the frozen Pure ETF strategy binding and the verified historical quote lot sizes. The exporter reads the
independently hashed prior-session bar chunks and binds the calendar, chunk hashes and reduced inputs to the
same receipt as the execution tape. It retains the coverage rules for regular and early-close sessions.

Use `bayn.backtest.v14` with that receipt, the same strategy binding and exact regular execution sessions, and
`latencyStress: null`. The normal backtest command recomputes each trailing baseline from strictly earlier
sessions and makes it available at the modeled session open. Missing coverage remains visible in the replay.
Reports use `bayn.backtest-report.v13` and cite the source receipt as modeled evidence. Each order includes its
final execution evaluation count. Read the full evaluation history from the hash-bound `passes.ndjson.gz`
journal, which stores the append-only deltas per order. Registered latency assessments retain their
restorable broker checkpoints and require original observation or preparation witnesses. Keep captures and
receipts in the existing private research storage.

Historical tables retain dataset versions without the live archive TTL. Each row carries dataset/query identity,
provider, feed, event time, and retrieval time. REST is explicitly `REST_AS_OF_RETRIEVAL` and original stream
availability is `NOT_OBSERVED`; a REST response cannot reproduce updates that were unavailable at its historical time.
The adapter assigns modeled availability and virtual coordinates. It excludes records outside the half-open regular
session, releases minute bars after their completion, and retains actual Dorvud computation time separately from
modeled delivery. Temporary exports use bounded streaming and compression; final source bytes are pinned before
execution. No REST operation publishes fake capture receipts or writes historical data into live Kafka topics.

For the seven-symbol research dataset, request AAPL, AMZN, IWM, NVDA, QQQ, SMH, and SPY from 2024 onward. Bars alone
are useful retained history; they are insufficient for quote-based execution tests. Expand `executionSessions` when
additional full execution windows are needed, preserving the earlier dataset version and results.

## Validation

### Statechart model checks

`bun test services/bayn/tools/{state-machines,submission}.model.test.ts` checks the pure XState v5 transitions used by
Bayn. The tests enumerate each chart to a fixed point using finite representatives of its event payloads. They require
every declared branch to run and every reachable state to reach a final decision or a safe resting state. Each chart also
runs 1,024 seeded adversarial sequences. The submission model combines chart transitions with the production reservation
and risk decisions, and checks the order emitted for an immutable client-order ID after timeouts, stale retries, and
reconnects. These are finite models: recovery requires the broker or durable store to return usable evidence. They do not
promise progress during an outage.

The [reconciliation cache](src/execution/broker-state-cache.ts) consumes a broker cut at most once. Older cuts cannot
replace it, including after invalidation. The [mutation permission chart](src/execution/mutations/decisions.ts) allows a
bounded close only under ordinary execution or a recognized system recovery restriction. An operator hold blocks all
submissions, even if the reservation already committed. The [transmission chart](src/execution/runtime-program.ts) is
local to one Effect run: a fence failure becomes an unknown broker outcome only after that run attempted transmission.
None of these charts replace the durable writer fence, capital grant, broker confirmation, or protection release proof.

### Property tests and structured fuzzing

`bun run --cwd services/bayn test:property` uses the fixed seed `20261003`. Most properties default to 100 cases.
More expensive campaigns, including acceptance bootstraps and verified alpha decisions, use 20 or 30 cases by
default. These tests also run in the normal `test` command and existing Bayn CI gate.
The generators produce valid archive rows, source envelopes, risk entries, and partial-fill lifecycles before
mutating them. They cover strict decoding and recovery after rejection, canonical evidence identity, physical
row-order-independent retained replay, one-atom quantity and one-micro notional boundaries, cash and cost-basis conservation,
authority/freshness failures, and exact decimal acceptance thresholds against an independent bootstrap oracle.
Critical-path campaigns also exercise the shared equity/BTC/ETH/SOL planner's precision, liquidity and capital
bounds; exact submission cutoffs; crash recovery before and after entry-lease expiry; durable decision retries;
and observed crypto coin/cash fee bounds with stable ledger identities across repeated broker observations.
Sparse history generators vary real completed-bar coverage and late historical arrivals, require the latest
candidate and benchmark minute, reject future arrivals, and reproduce immutable snapshot evidence and common
momentum references. First-minute exchange queries clamp history to the actual session open.
Posted cash fee tests distinguish a retryable settlement wait from a real cash discrepancy, down to one micro-dollar.
The v46 command model drives the replay broker through partial fills, rejects, retries, restarts and flattening.
It supplies venue PATCH responses to the production stop-replacement and lineage checks. Live roster tests exercise
Bayn’s aggregate 30-symbol IEX admission limit, not the upstream WebSocket. Calendar tests use provider regular
closes across half-days and DST changes. Intraday tests mutate future bars and check decision identity, finite
weights and funded protection under extreme prices, volumes and spreads.
All data is synthetic; no broker, database, or live account is contacted.

Run a longer, reproducible 1,000-case-per-property campaign with a new seed:

```sh
BAYN_PROPERTY_SEED=123456789 bun run --cwd services/bayn test:fuzz
# Or choose an explicit size (1–100000 cases per property):
BAYN_PROPERTY_SEED=123456789 BAYN_PROPERTY_RUNS=5000 bun run --cwd services/bayn test:property
```

Each property has a 120-second campaign budget; interruption fails rather than silently reducing coverage.
The command allows 150 seconds per test. `fast-check` shrinks failures and reports their seed, path and minimal
counterexample. The same information is retained under `services/bayn/.fuzz-failures/` (git-ignored).
Replay one failure using the reported seed/path and the exact test name, for example:

```sh
cd services/bayn
BAYN_PROPERTY_SEED=123456789 BAYN_PROPERTY_PATH='0:1:2' bun test src/intraday-replay/ledger.property.test.ts \
  --test-name-pattern 'property: a one-atom oversell' --timeout 150000
```

Never apply a shrink path to the whole suite. After fixing a discovered product defect, keep the minimized
synthetic case as an ordinary named regression test so changing the campaign seed cannot lose coverage.
`fast-check` is an exact, direct development dependency for shrinking and replay; it is not in the runtime image.

```sh
bun run --filter @proompteng/bayn test
bun run --filter @proompteng/bayn test:postgres
bun run --filter @proompteng/bayn tsc
bun run --filter @proompteng/bayn lint
bun run --filter @proompteng/bayn lint:oxlint
bun run --filter @proompteng/bayn lint:oxlint:type
bun run --filter @proompteng/bayn build
```

CI partitions the complete unit suite into four duration-balanced Bun shards with two isolated workers per shard.
These parallel shards use Bun 1.4.3 for its isolated-file finalizer fixes. See the
[upstream fixes](https://bun.sh/blog/bun-v1.4.3#bun-test).
The CI default test budget is 15 seconds for full research fixtures on shared runners; explicit test budgets still apply.
Effect compatibility and broker sandbox tests run in this suite with broker credentials removed. PostgreSQL uses
four shards, each with its own disposable database server in CI. Every test file runs in an isolated Bun module
graph with a fresh database, and Bun prints the randomized order's seed. Run one shard locally with
`bun run --filter @proompteng/bayn test:postgres 1/4` or omit the shard to run the complete suite. The local PostgreSQL
role needs `CREATEDB` and a loopback URL for a database that ends in `_test`. Use the disposable server's bootstrap
user for the audit grant test, which creates a cluster-wide role inside a rolled-back transaction. The Jev batch,
migration cutover and broker observation suites migrate each fixture once, then clone and remove a separate database
for each test. ClickHouse/Java archive checks and PostgreSQL/TigerBeetle ledger checks run in separate jobs.
The release gate requires every shard and integration job to pass.

The PostgreSQL runner assigns the longest measured files to the least-loaded shards using the same checked-in timing
snapshot on every worker. Each shard verifies its exact file list against Bun's JUnit report. Refresh the snapshot
from the `bayn-postgres-timings-<shard>-<attempt>` artifacts of a successful full main run.

Streaming failure integration runs in a separate required job with disposable PostgreSQL, Restate 1.8.1 and Kafka.
Run `bash services/bayn/scripts/test-streaming-integrations.sh` from a local Docker host using the pinned toolchain.
It exercises admitted inference retries, obsolete-poll retirement on a fresh Restate instance, and the pinned Kafka
ingress's outage/rebalance recovery. The PostgreSQL runner also executes the expense LISTEN lifecycle suite. These
runners validate each reported file's JUnit cases with Python 3 and reject required files that are absent or entirely
skipped. Normal unit runs continue to skip integrations whose isolated services were not configured. The same
required jobs run through the normal main image-validation workflow before publication.

With `BAYN_TEST_POSTGRES_URL` pointing to a disposable `bayn_test` database and
`BAYN_TEST_TIGERBEETLE_ADDRESS` pointing to an isolated TigerBeetle instance, run
`bun run --filter @proompteng/bayn test:ledger`. CI runs `runtime`, `backtest`, `latency-jev`, `latency-ablation`,
`latency-momentum`, `latency-momentum-trading`, `frozen-control`, `restart`, and `inference` in separate jobs, each with
its own disposable PostgreSQL and TigerBeetle. The four twenty-session latency cases retain their native polling,
assertions and ten-minute case budgets without sharing one fifteen-minute CI job. Append a group name to run it
locally; omitting the name runs all groups sequentially. Never run groups concurrently against the same stores.
The runtime job runs two groups of measured replay cases on one runner with a separate PostgreSQL and TigerBeetle
instance for each worker. Local `test:ledger runtime` can run both workers sequentially against one disposable pair.
Native latency replay diagnostics go to `node_modules/.cache/bayn-latency`; CI retains the full files as artifacts
instead of streaming every accelerated replay pass to its console. Phase progress and test failures remain visible.
The disposable diagnostic executable also retains cumulative host-clock timings for seventeen fixed reconciliation,
cycle and PostgreSQL stages. It emits a checkpoint every 1,024 reconciliations, with at most 31 checkpoints and one
terminal summary. Counts distinguish completion, failure and interruption; totals and maxima are inclusive, so nested
stages overlap. Only stage names and numeric aggregates are emitted, never span payloads. Checkpoints remain useful
when the case deadline kills the child before its terminal summary. The production executable and polling are unchanged.
The release gate requires every group to pass. The suite covers native Jev entry,
zero and partial fills, DAY cancellation and cycle completion, process death/restart, accounting and inference
expenses. The seven durable-broker cases alone do not cover the native production lifecycle.
Measured entry/exit replays supply improving arrival quotes under the frozen inference-ask ceiling, including
partial-fill and re-entry cases with modeled slippage. Every measured buy fill must stay within its submitted limit;
adverse arrival quotes remain unfilled and retain separate broker coverage.

PostgreSQL tests require an isolated database whose name ends in `_test`; never point them at a live Bayn database.
The cycle recovery cases need a local role with `CREATEDB` to clone their migrated fixture.

The optional cumulative-ledger integration test requires an isolated TigerBeetle 0.17.9 server on loopback with cluster
ID `2001`. It posts 10,500 synthetic transfers, verifies account and performance evidence, and supports rerunning against
the same data after restarting the server. Run it from the repository root:

```sh
BAYN_TEST_TIGERBEETLE_ADDRESS=127.0.0.1:39701 bun test services/bayn/src/ledger/account-history.test.ts
```

Historical development candidates are terminal, non-executable records summarized in
[`docs/bayn/candidate-terminal-history.md`](../../docs/bayn/candidate-terminal-history.md).

OTLP failure warnings include consecutive failed attempts. The exporter logs a successful request after failures,
with the attempt count and elapsed outage time. This confirms transport recovery for that request, not completeness
of spans during the outage. Broker projection rejection logs distinguish stale, future, account and chronology
failures with observation age, without recording account identifiers or payloads.

## Independent Jev instruction research

The [GEPA optimizer](../../docs/bayn/jev-optimization.md) proposes the shared evidence instruction
consumed by every proposal-specific atomic Jev question. The protocol identity includes that exact instruction. It uses one pinned GEPA engine and explicit native financial outcomes. The former Harness2
runner and active factor/editor contracts are removed. Jev remains the typed System One model. The selected shared Flamingo or native OpenCode free endpoint only edits
the question document through the signed research workflow. The isolated CPU gateway `opencode-research` in
namespace `opencode` retains one session per study,
with one hosted call per proposal and no paid fallback. Its actual provider input, raw response and source/configuration
identity travel in the verified research receipt, with separate gateway and worker source revisions.
See the runbook for native session and budget enforcement and the [standalone server](../opencode/README.md)
for development access and the verified state migration.

The research gateway validates the authenticated identity of one pinned native process before serving proposals.
Each startup identity probe has a one-second bound within the existing 25-second overall readiness budget. A
transport failure, unanswered probe or authenticated, version-verified starting response may retry the same process;
authentication, version and other HTTP failures remain terminal. This handles the native server's interval between
binding its socket and attaching its request handler without extending readiness or restarting the child. Scope
shutdown allows 25 seconds for SIGTERM, including the native server's 20-second graceful drain, before escalating
to SIGKILL for a child that has not exited.

The native integration test records one failure-only process snapshot before outer test-scope cleanup. It checks that its owned
child is still running before and after seven bounded reads, and requires the PID, parent and kernel start time to agree.
The capture has a 200 ms budget inside a 250 ms observation budget; each read stops at 4,097 bytes and rejects content
above 4,096 bytes. Missing, malformed, oversized, changed-identity and timed-out observations remain explicitly
unavailable. The allowlisted record is emitted as one JSON message so the default console formatter preserves nested
counters and unavailable reasons. Diagnostic read, parser, serialization and logger failures preserve the original test
failure. Successful starts perform no additional reads; all readiness, probe, outer-test and shutdown deadlines remain unchanged.

The main-task [wait channel](https://man7.org/linux/man-pages/man5/proc_pid_wchan.5.html) emits only a fixed allowlist of
kernel symbols. Zero remains ambiguous (including hidden or unavailable symbols), and unknown symbols are unavailable.
The main-task [syscall observation](https://man7.org/linux/man-pages/man5/proc_pid_syscall.5.html) retains only a validated
nonnegative syscall number, `RUNNING`, or `NOT_IN_SYSCALL`; arguments, stack pointers and program counters are discarded.
Numbers are not mapped to syscall names without an observed ABI. Missing and permission-denied reads remain explicit;
these two proc files have different ptrace access checks, and neither diagnostic changes permissions. The register format
is checked against [Linux v6.18 source](https://github.com/torvalds/linux/blob/7d0a66e4bb9081d75c82ec4957c50034cb0ea449/fs/proc/base.c),
which is format provenance, not a claim about the CI host's kernel version. Reads are sequential within the identity
bracket, not an atomic stack snapshot; a wait symbol and syscall number cannot establish a particular file, device or cause.

An otherwise unknown wait-channel value can carry a fingerprint while remaining `UNRECOGNIZED_WAIT_CHANNEL`.
Only a trimmed ASCII C identifier of 1–128 characters qualifies. Pure hexadecimal or address-like forms, zero,
fixed placeholders, offsets, module annotations, paths, embedded whitespace and decorated names receive no fingerprint.
The record contains only the domain `bayn.opencode-native-wchan-symbol.v1` and a lowercase SHA-256 digest of
`UTF-8(domain) || 0x00 || UTF-8(trimmed-symbol)`. Known symbols retain their existing output without hashing.
Candidate public kernel symbols can be compared offline using the same recipe; a match identifies normalized bytes,
not the host's kernel version, a blocking operation or a cause. The helper reuses the already-read bytes within the
same seven-read and time budgets. Hashing failures preserve the original test failure, and raw unknown content is never emitted.

The allowlisted [process counters](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html) retain raw CPU clock ticks,
fault counts, thread count, virtual bytes and resident pages without assuming a tick frequency or page size.
[Status](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html) memory values are approximate KiB; context switches
and [scheduler counters](https://docs.kernel.org/scheduler/sched-stats.html) describe the main task, not every worker.
Scheduler counters can remain zero when accounting is disabled; their presence does not establish that it is enabled.
[I/O accounting](https://man7.org/linux/man-pages/man5/proc_pid_io.5.html) includes the process and its waited-for children;
syscall bytes differ from storage bytes, and zero storage reads do not prove absence of filesystem work. A single
cumulative sample cannot establish utilization, latency, an initialization stage or a storage cause. It is not a cgroup
measurement or a pre-spawn identity baseline. No command, environment, pathname, process name, file body or arbitrary
error text is emitted, and native child stdout/stderr remain suppressed. If the observation or its logger cannot finish,
the extra record can be absent; the original test failure still takes precedence.

New Flamingo research registrations pin the vLLM 0.35.0 serving image (CUDA 13.2.1 with forward compatibility),
while keeping the same Qwen 3.8 checkpoint, tokenizer and chat template. Retained receipt decoding freezes all previous
Flamingo identities (including v0.34.0) with their original image so historical run, request, receipt and expense identities
remain unchanged. The current worker allowlist admits only the new Flamingo image and the existing OpenCode policy.
Existing approvals cannot be retargeted: a prospective run still needs its own frozen evidence, cost basis and valid
signature through the normal research workflow. This compatibility update creates no run, approval or capital grant.

The published research image supplies `bayn-gepa`, `bayn-gepa-native`, `bayn-jev-evaluate` and `bayn-control-study`.
`bayn-jev-evaluate` is offline and never acquires provider credentials. Release and health verification must not issue
paid inference outside admitted trading work or explicitly budgeted research with durable requests and receipts.
Research variants change one validated data module and retain exact source, dependency, request/response, cost and
execution evidence. The runner reserves paid calls before dispatch, rejects ambiguous retries, keeps evaluation
feedback out of proposals and retains an unchanged-question repeat. Existing numerical controls provide a separate
common mechanical-exit comparison. Unknown costs remain explicit; all outputs are unqualified and grant no capital authority.
Use the runbook for existing-data manifests, isolated local accounting targets, compiler source mounts and receipts.

### Research capture storage

GEPA uses `BAYN_RESEARCH_CAPTURE_BUCKET` and `BAYN_RESEARCH_CAPTURE_ENDPOINT` with the existing research storage
identity. Model and research HTTP clients use `BAYN_EGRESS_PROXY`. These settings retain their existing destinations.
The unconsumed SEC/macro collector is removed; previously captured public-source objects remain in the private bucket.

### Continuous-market reporting and replay

The forward-performance reader uses the same snapshot calendar and feed contract as native execution. Crypto
reports retain `us`, `real_time_crypto`, fractional quantities, and the finite execution window. Volume evidence v2
uses complete recorded minute bars within that window; it does not label a short crypto cycle as a whole-day volume.
Missing bars leave capacity unknown. Retained reports keep their original hashes.
The archive adapter reads Dorvud's native `signal.crypto_market_events_v1` into the same bar, quote, trade, and
watermark contracts used by the reporter. It preserves original numeric tokens for fractional volume and terminal
prices, applies the report ingestion cutoff, and counts only complete minutes in the archive row budget.
Bayn's existing read-only ClickHouse identity requires `SELECT` on that one crypto source table.

USD crypto `CFEE` receipts carry a cash debit without coin fields. Regulatory `FEE` receipts cannot settle crypto
accruals. Crypto settlement cohorts derive their UTC date from every exact retained source fill; the original stored
accrual metadata and hashes remain immutable. Migration 105 adds verified, immutable corrections for regulatory
receipts previously matched to crypto accruals. The native reconciliation path posts the compensating ledger debit
with a deterministic identifier, then matches the actual crypto receipt. Retries verify every original and correction
plan. Pending corrections and corrections posted after a report cut prevent complete accounting evidence.
Cash receipts release only the amount actually covered, including partial settlement of a pooled UTC cohort.
Migration 106 prevents reporting precision from authorizing a larger release. An already posted overrelease receives
a deterministic v2 compensating debit for the excess alone; its original match, provider hash, and ledger plan stay
immutable. The original v1 regulatory correction evidence remains verifiable. Outstanding accruals and the cash
reporting residual remain until the entire cohort settles.
Replay checkpoint v3 retains the same crypto cash-fee kind; earlier checkpoint versions are rejected.
Fee history uses the daily non-trade query contract with pagination. Trade timestamp filters are rejected because
Alpaca can omit current-day crypto receipts when `until` is present. Native capture validates every fee date against
its UTC cut and compares the complete before/after history before persisting or admitting a trade.
Cash-yield evidence v3 binds the baseline, opening and closing reporting residuals to posted accruals and settlements
visible at each cut. Reporting uses the native residual calculation and applies only the change between cuts. It
does not post a transfer or treat a reporting-precision difference as income. Earlier evidence versions are rejected.
Migration 107 records an immutable database-clock acknowledgement only after the native journal verifies each fee
or accrual plan. A failed post leaves no acknowledgement; a retry or retained-plan verification acknowledges the
actual successful check without backdating it to the provider observation. Historical cuts without an acknowledgement
by that cut withhold cash-yield evidence and financial qualification. Existing ledger records and provider clocks
remain immutable; an earlier posting time is never inferred from a later successful verification.
Current account reconciliation bounds cumulative ledger receipts and net inventory independently of the selected
generation's performance cut. Position episode evidence v4 binds that current account cut and includes coin-fee
inventory debits. A fully accrued crypto cash receipt adds no incremental generation expense; its original and
correction plans remain in the complete account ledger, while the source-bound accrual supplies the generation cost.
Unallocated incremental fees and missing historical posting acknowledgements still prevent financial qualification.
The forward-performance command requires an explicit authority generation. The unbounded account-history command
has been removed; cumulative accounting and ledger verification still accompany every scoped report.

Cash reconciliation retains the latest posted, unsettled cash-fee observation's reporting residual when projecting
later fills. The residual changes only the comparison at the broker's declared precision; it never posts a cash or
fee adjustment. Complete fee-cohort settlement retires it.

Alpaca posts each fill's cash movement at the precision retained with its account snapshot. Migration 112 adds
append-only `broker_cash_settlements`: each record binds the original fill transaction and accounting receipt to
that observed precision. Reconciliation prepares the deterministic rounding difference, commits its evidence,
and posts it through the existing journal before verifying the complete account. Original fills, fees and inventory
cost remain precise and immutable. Failed posts or acknowledgements resume with the same transfer identities.
An unexplained cash difference still blocks trading; the settlement calculation accepts no target balance.
Accounting-state hashes use v4 and bind both the fee reporting residual and every cash settlement. Financial
receipts use v4 and report `cashSettlementRoundingMicros` separately from gross trade P&L, fees and cash yield;
net income includes it only for the source transaction's authority generation.

The model-action cutover may migrate an already restricted, flat OBSERVE account while reconciliation is inexact,
so native recovery can repair its ledger. It preserves that restriction's reason and active kill switch. Only an
effective PAPER account or recognized predecessor cutover receives `BLOCKED_STRATEGY_PROTOCOL_CUTOVER`; operator
kills and unknown restrictions never become automatically recoverable. PAPER execution still requires exact
reconciliation and a fresh protocol-bound capital activation.
An inexact close reconciliation returns `CLOSE_RECONCILIATION_PENDING` at the regular reconciliation cadence before
reading archive data or binding a liquidation document; exact evidence resumes the same close path.

Each crypto observation evaluates BTC/USD, ETH/USD, and SOL/USD together. Candidate exclusions preserve independent
opportunities and required benchmark failures. Snapshot failure logs include per-symbol bar coverage, quote age, and
matching feature availability. Admission, inference ranking, account allocation, risk checks, and the execution writer
remain shared with equities.

Research inputs require frozen instrument metadata. The single replay execution core handles IOC orders and market
recovery; simulated broker checkpoint v3 reconstructs coin and cash fee activities before exposing restored state.
Study input v2 and checkpoint v3 replace their prior contracts. Existing frozen studies keep their original revision
and receipts; reruns require newly registered inputs and cannot inherit qualification from an older report. New native
management observations require `entryInventoryDebit`, verified from posted accounting even when both values are zero.
Historical observations remain immutable; readers reject records missing this evidence instead of inventing a fee debit.
The [matched comparison](../../docs/bayn/matched-entry-study.md) retains its five-session, twenty-different-selection,
original timing, capacity, and complete-cost requirements. Missing evidence cannot qualify Jev.

Equity market **data** uses Alpaca's full provider calendar intersected with the entitled IEX interval, 08:00–17:00
America/New_York. Equity **execution** binds the provider's regular open and close, including early closes. The hashed
calendar v2 retains both schedules. If IEX cannot price a due flatten, the close planner can use a fresh reconciled
broker mark within the existing signed quantity and price bounds. It does not query IEX after the regular close;
recovery then requires a bounded lease within verified broker hours. See the
[Black Friday incident](../../docs/bayn/incidents/2026-11-27-black-friday-googl-unclosed-exit.md).

The shared order loop uses stock LIMIT/DAY and crypto LIMIT/IOC. Unprotected equity limits are extended-hours
eligible for recovery; native brackets are not. An acknowledged open order is canceled through the same durable
mutation coordinator when its approval or submission window expires. Known partial fills retain their accounting.

Dorvud's observed-window and technical definitions v2 isolate the 08:00, 09:30 and 16:00 clock segments. Regular
indicator math is unchanged, sparse intervals remain missing, and the first completed minute can authorize
observation without waiting thirty minutes. Extended transport health requires quote delivery while retaining
per-symbol gaps as diagnostics; absent trade prints are not heartbeat failures. Calendar eligibility and candidate
quote, trade and feature checks still govern every order.
Equity admission starts after that first completed minute and its existing decision delay; the unused-entry lease
remains 60 seconds. Continuous markets remain eligible before that boundary.

Migrations 113 and 114 installed the extended-session execution contract and replaced the IOC-only completion
predicate with the shared strict DAY/IOC proof, including the renamed partial-fill helper. Migration 140 owns the
current economic-plan v18 cutover. Verify these migrations, flat settled inventory, terminal orders and fresh exact
reconciliation before activating a new same-account v18 PAPER mandate against its verified published image.
Operator restrictions and immutable financial evidence remain enforced throughout OBSERVE recovery.
See the [Alpaca hours investigation](../../docs/bayn/archive/alpaca-equity-hours-2026-10-16.md) for feed entitlements and
current execution limits. This migration grants no live capital authority.

Current equity fee modeling uses the registered effective-dated schedule and an explicit New York execution date.
The documented TAF pause applies from October 1 through December 31, 2026. The dated schedule currently covers
July 2026 through December 2028, including the published January 2027 resumption; unsupported equity dates fail with an explicit missing-schedule error. Crypto fees
remain independent of this equity schedule. Actual broker expense evidence is separate from modeled planning costs.
Retained fixed schedules reproduce original financial evidence without applying the new override retroactively.
The sources are [Alpaca's October 12 fee schedule](https://files.alpaca.markets/disclosures/library/BrokFeeSched.pdf)
and [SEC release 34-106409](https://www.sec.gov/files/rules/sro/finra/2026/34-106409.pdf).

The [published resumption and 2027–2028 rates](https://www.sec.gov/files/rules/sro/finra/2026/34-106409-ex5.pdf)
restore $0.000195 per share with a $9.79 cap. The dated model withholds the changed-rate period beginning in 2029.
