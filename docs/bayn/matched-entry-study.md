# Matched Jev entry experiment

`services/bayn/tools/research/execution/matched-entry-study.ts` tests one frozen question: does retained Jev entry selection add value
over immediately executable positive benchmark-relative momentum on the same observed opportunities? It runs entirely offline and
never calls a provider, places orders, changes safeguards or promotes a strategy.

This frozen experiment evaluates long entries. A reproduced native short selection is rejected with its symbol,
signed target weight and batch identity before simulation; it is never simulated as a long or counted as an
abstention. A v41 batch which selects a long remains eligible even when other funded proposals are short. The
signal and capital study callers share this guard. Evaluating the current long/short strategy requires a separate
frozen definition with signed entry/cover management and witnessed borrow, margin and cost assumptions.

The definition is TypeScript in `src/intraday-replay/matched-entry-study.ts`. It fixes five consecutive exchange sessions or continuous UTC observation days,
at least twenty different selections, a USD 10,000 budget quantized by frozen broker instrument increments per opportunity, five-second management polls,
a 50 bp price stop, a 100 bp estimated execution-net profit target including adverse exit allowance, a 15-minute maximum hold and the five-minute close window. Three independent arms use identical execution assumptions and mechanical management. Immediate momentum starts
at witnessed deterministic completion; delayed momentum and Jev start at witnessed decision commitment. One IOC entry is followed by
persistent reducing exit retries; actual partial fills and consumed quote liquidity remain in the ledger.
Idle management keeps the five-second cadence regardless of routing latency. Only an actual pending exit skips
crossed polls; a partial exit retries on the next eligible poll after its arrival. No model management is used.

This is an opportunity-label experiment. Labels can overlap, and naturally retained flat-entry opportunities are
endogenous to the current strategy. Never sum their returns into portfolio P&L, turnover, trade frequency or
independent confidence intervals. The older resolved-only signal screen answers a different development question.

## Freeze and witness

Keep all registrations, trading evidence and outputs private, outside Git and CI artifacts.
Decode registrations with `MatchedRegistrationSchema`:

- `schemaVersion: "bayn.matched-entry-registration.v2"`
- Canonical `definitionHash`, native `protocolHash`, and reviewed code `sourceRevision`.
- `registeredAt`, `dataRole` (`DEVELOPMENT` or `PROSPECTIVE`), and five ordered unique `sessionDates`.
- `latencyMs` and canonical `executionAssumptionsHash` for the complete `study.assumptions` object.
- `latencyEvidenceHash` and `capacityEvidenceHash`; unknown witnesses are `null`.

`study.assumptions.instruments` is required and pins `minimumQuantityAtoms`, `quantityIncrementAtoms`, and
`priceIncrementAtoms` for every traded symbol. The study does not substitute equity precision for crypto.
The definition freezes the first-tier taker rate at 25 bp per leg. Buy fees debit received coins; sell fees debit USD.
Coin fees round up to an atom and cash fees to a cent as explicit conservative research assumptions, not a claim about
provider receipt rounding. Multipliers stress both legs. Net sell quantity comes from the fee-adjusted ledger.
Missing inference, operating, or original timing evidence still makes the comparison incomplete.

Continuous studies include weekends and keep elapsed holding deadlines across midnight. UTC days group observations;
they do not impose a midnight liquidation. Each arm has the same 15-minute hold and three-minute recovery budget.
Equity studies retain their exchange close and five-minute flattening window.

Freeze the code, threshold/prompt/protocol, universe, arrival model, costs and execution assumptions before the first
prospective market open. Independently record the registration byte SHA-256 and code revision in a review receipt.
The command requires its executing Git checkout to be clean and match `sourceRevision`, before evaluation and again
before writing the report. Staged, unstaged and untracked changes fail; a different caller working directory cannot
substitute another checkout. The command also checks definition/protocol/assumptions, five
consecutive retained calendar sessions and the pre-open timestamp; it cannot prove that an asserted timestamp
was recorded prospectively. The independent review receipt must establish that fact.

Retained batches may arrive in any order. Their calendars must agree on overlapping session dates and hours, and
their query ranges must cover the complete registered date interval, including closed dates. Missing earlier-session
coverage cannot be inferred from a later batch; prospective timing always uses the earliest registered open.

Measure routing/persistence latency from completed-batch-to-order evidence, including tails and exit retries.
Inference and acknowledged persistence are measured separately. The immediate arm does not wait for either;
the delayed and Jev arms use the same witnessed commitment clock.
Nominal API duration is insufficient. Supplied latency without a calibration witness remains incomplete.
Quote size units, source timing and executable capacity need separate evidence; paper fills do not prove capacity.

## Private input

`MatchedStudyInputSchema` defines single-source `bayn.matched-entry-input.v2`. For multi-replica or multi-session
original-capture studies spanning distinct native consumer epochs, `MatchedMultiEpochStudyInputSchema` defines
`bayn.matched-entry-input.v3`, where `study` (`bayn.jev-matched-multi-epoch-study.v1`) lists each epoch's immutable
`original-capture` `source.json` manifest in `sources` instead of a single `source`, and the CLI binds the separate
`arrivals.ndjson.gz` paths and independently pinned `source-receipt.json` hashes through a separately hashed
`bayn.matched-entry-epoch-sources.v1` manifest (`--epoch-sources` / `--epoch-sources-sha256`).

| Field       | Evidence                                                                                                                                                                                                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `study`     | Single-source `SignalStudyInputSchema` (`v2`) or multi-epoch `MatchedMultiEpochStudySchema` (`v3`): run ID, complete source manifest(s), execution assumptions, every original batch including missing results and management batches.                                                                           |
| `inventory` | One read-only database inventory per session: `sessionDate`, all `entryBatchIds`, `evidenceHash`. Zero-batch sessions need witnesses too.                                                                                                                                                                        |
| `timings`   | Per entry `batchId`, a native timing witness or explicit `null`. The witness contains input readiness, deterministic completion, batch completion, decision commitment, selected momentum symbol, the timing file SHA-256 `evidenceHash`, and the native execution-decision file SHA-256 `decisionEvidenceHash`. |
| `costs`     | Per entry `batchId`, `inference` and `sharedOperating`. Each is `null` or `{ costMicros, evidenceHash, unresolvedCount }`.                                                                                                                                                                                       |
| `witnesses` | `[{ sha256, path }]` for each referenced witness; the command verifies its bytes.                                                                                                                                                                                                                                |

An inventory's `evidenceHash` pins the raw bytes of `inventory.json` from the existing
[native session export](study-evidence-export.md). The command decodes `bayn.jev-study-inventory.v1`, verifies its
embedded export receipt, and binds account, session and inline entry IDs. Every supplied entry and management batch
must match its batch, cycle, observation, purpose and nullable result hash. Duplicate or malformed inventories fail;
omitted batches, changed results and cuts taken before the registered session close make all headline means
unavailable. Reports retain the complete witnessed cycles and batches, including no-batch and pending cycles.
Every retained cycle must bind the registered protocol, including blocked and no-batch cycles. A foreign protocol
keeps that cycle visible and makes the study incomplete even when all supplied batch protocols match.
The registration's `protocolHash` pins the canonical protocol parameters. A native cycle's `protocolHash` instead
pins `bayn.strategy-protocol.v1`, which combines the strategy name, frozen behavior hash, parameter hash and protocol
schema version. The study derives that native identity from the verified batches and checks every retained cycle
against it; substituting the parameter hash for a cycle identity remains incomplete. The report records the derived
`strategyProtocolHashes` alongside the original registration and inventories.
Pending or active cycles also make the study incomplete, even after session close: later recovery can still append
their batches or results. Preserve that cut and take a new export after the cycles become terminal.
Independent review must still establish that the witness is the complete native export; a self-consistent JSON hash
does not prove that provenance. Missing historical witnesses remain `null` and incomplete. Do not manufacture them
from a selected subset, reuse another session's witness or relabel an old report.

Use reviewed inference cost evidence with request, receipt and resolution coverage. Allocate every entry call,
including abstentions, failures and unselected symbols. Request usage and tariff estimates can help review coverage
but do not establish posted costs. Shared infrastructure, data and subscription allocations need explicit witnessed
scope. Keep unsupported expenses `null`. For a supported subtotal with unresolved coverage, record the subtotal
and `unresolvedCount`; even a subtotal of zero remains unknown for net returns until coverage is complete.

For each non-null cost, retain a `bayn.matched-entry-cost-witness.v1` JSON receipt with `schemaVersion`, `batchId`,
`sessionDate`, `kind` (`INFERENCE` or `SHARED_OPERATING`), `costMicros`, `unresolvedCount` and
`sourceEvidenceHash`. The inline claim's `evidenceHash` pins the receipt. List both the receipt and its reviewed
source by byte hash and path in `witnesses`. One source can support several receipts, but each receipt must match
its retained entry batch and session, cost category, amount and unresolved count. Incoming retained hashes must stay
disjoint across study roles—registration latency and capacity calibrations, inventories, timing and decision witnesses,
cost allocation receipts, cost sources, the study source receipt, arrivals archive, input and registration. Cost
sources must be non-empty bytes (and non-empty JSON when JSON-encoded) and cannot be or contain an undeclared or
nested allocation receipt or another study artifact. Complete or certified-zero claims (`unresolvedCount: 0`) are
rejected when a recognized Bayn inference-expense or operating-cost source (or explicit source status) declares
incomplete invoice reconciliation, metered coverage, allocation coverage or effective total, fails canonical schema,
internal reconciliation or report-hash verification, or disagrees with the study account, claimed session or category.
Recognized reconciled Bayn session sources (`bayn.operating-cost-report.v2`, `bayn.inference-economic-report.v1` and
`bayn.operating-cost-evidence.v1`, plus multi-session `validateOperatingCostWindow` checks across operating-cost
evidence) bind exact cost-kind totals (`INFERENCE` to the invoiced `INFERENCE` category and `SHARED_OPERATING` to
`DATA + INFRASTRUCTURE + RESEARCH`): excess or double allocation above a reconciled source total is always rejected, and
when all entry batches of a covered session cohort claim complete costs (`unresolvedCount: 0`) their summed allocations
must conserve the reconciled total (preventing forged certified-zero or under-allocated claims from a positive
reconciled source while preserving true source-certified zero when the reconciled total is `0`). Partial cohorts
(omitted, unwitnessed, mismatched, early or nonterminal session inventory, or sessions with missing or partial batch costs) are
bounded above by the reconciled total without falsely requiring the partial cohort to allocate the whole session, and
remain `INCOMPLETE`. Reviewed opaque invoice or evidence packets remain accepted for diagnostic inspection where role
and status are bound, but an opaque file hash is not numeric proof of a conserved total and keeps qualification
incomplete (`unreconciled-cost-source:<sessionDate>:<kind>`). Supported partial subtotals (`unresolvedCount > 0`) remain
preserved in `costReceipts` with unknown (`null`) final pair cost. A certified zero needs the same evidence as a
positive amount. The report retains verified receipts and both digests in `costReceipts`, including partial coverage,
without copying source paths or contents.

Independently review the source, its joins and accounting scope, then pin the input byte SHA-256. The CLI verifies
identity and matching claims; matching hashes do not establish provenance, tariff accuracy or invoice reconciliation.
Do not relabel estimates as posted expense. Missing, unreadable or changed evidence files fail before evaluation.
Timing and native decision decoders consume the same verified bytes without rereading a mutable path.

Every original native observation remains independently validated. Its selected bars, quotes, trades, feature
payloads (including optional technical indicators), model-relevant session/window context and exact source
coordinates must reproduce from the frozen capture. Missing technical evidence is distinct from present evidence.
Native receipt sequence/availability provenance can differ from capture provenance, but technical topic, partition,
offset and full producer payload must agree. Timestamp spellings are compared as
integer nanoseconds; one-nanosecond changes still fail. Native receipt sequence and provenance are preserved.
Reconstructed/REST sources remain development diagnostics and cannot complete the experiment because original stream
availability is unobserved. The full source is hash/cut/order validated and consumed before writing a report.
Native observations need the original worker capture from the same consumer epoch. The study advances to the
retained projection sequence and checks the next offsets of the snapshot's partitions, including untouched partitions
at their bootstrap offsets. It records which consumer epoch, capture identity, source manifest, source receipt,
consumer sequence, and projection sequence reproduced each original cut. Under multi-replica execution or per-session
restarts, each epoch archive remains separately hash-bound and independently preflighted, replayed, and drained without
concatenating tapes or assigning any observation or lifecycle event to another worker's projections. Every native entry
batch routes exclusively by its retained `manifest.streaming.bootstrap.epoch`; unknown epochs, duplicate or ambiguous
epochs, mismatched digests or observations, missing observation/decision bindings within the responsible epoch,
inconsistent topic or partition visibility across epochs, epochs with no incorporated arrivals for the studied market,
and foreign-market archives fail closed. Session coverage checks gap-free interval coverage across the registered session
schedule; any session gap keeps qualification `INCOMPLETE` and withholds all headline means. An ordinary replay poll
can consume later arrivals from the same millisecond. Native observation checks run before those polls. A partition
watermark that advanced beyond what the journal can prove leaves the cut unresolved. Other captured sources can
still support diagnostics when the native frontier is unavailable.
Candidate exclusions remain in the report; omitted entire batches fail the independent inventory gate.

### Timing and report versions

Definition and report are `bayn.matched-entry-definition.v12` and `bayn.matched-entry-study.v12`. Registration remains
v2; single-source inputs remain v2 and multi-epoch original-capture inputs use v3 with `bayn.matched-entry-epoch-sources.v1`.
Freeze the new definition hash and reviewed source revision before evaluating a new study. Historical reports retain
their original identities and must not be relabeled as prospective evidence. Version 12 adds separately hash-bound
multi-epoch original-arrival inputs, records per-epoch provenance in `sourceEpochs` and `originalCuts`, enforces
gap-free session schedule coverage and exact per-epoch decision binding, and leaves qualification and comparison
semantics intact.

The in-process recorder and its interval replay API have been removed. Producing new timing witnesses through that
path is unavailable. The [market-data archive boundary](market-data-archive.md) keeps its replacement outside trading;
an independent Kafka archive cannot reconstruct the trading worker's original arrival or decision-commit clocks.

The native `bayn.jev.batch-plan` trace span carries `bayn.entry_timing.batch_id`, `observation_hash`,
`snapshot_hash`, and the worker's actual `input_available_at`. Entry batch v8 also carries
`deterministic_selected_at`, observed after batch construction and before inference admission. This includes
the actual observation-persistence delay. The exporter runs `momentumControlCandidates` offline when the
same retained snapshot includes the required benchmark scope.

The native `bayn.jev.entry-decision-binding` span identifies the decision and exact batch completion. Its PostgreSQL
children inherit those identities. Cycle-pass, planning, binding, writer-fence and COMMIT stages also carry
`bayn.native_wall.clock=effect.Clock.currentTimeMillis`, `started_at` and `finished_at`. These markers use the same
clock as native observations and decisions. An independent timing exporter must use the successful writer-fence
`bayn.postgres.commit` stage's native wall completion marker, require `binding_changed=true` and
`binding_accepted=true` on the enclosing binding span, and verify the retained native decision document. Replays,
failed or interrupted commits, missing spans, and conflicting clocks provide no witness. The trace resource must
identify the exact registered source revision. Trace export remains asynchronous and does not gate trading or
protective closures. Retain original trace bytes and independent capture/review seals; these annotations alone do
not supply a complete Kafka source archive or qualify a strategy comparison.

Each timing witness must point to a retained, independently verified private `bayn.jev-entry-timing.v2` file with
`clock=effect.Clock.currentTimeMillis`.
The study command reads and hashes that file, checks source revision, batch, observation
and snapshot identities, clock order, retained batch completion and frozen momentum selection. The required
`decisionEvidenceHash` references the complete committed native execution-decision document exported read-only from
the cycle store. The native decoder verifies its semantic and content identity; the study binds the timing receipt's
`decisionHash` to that document's `contentHash`, its exact entry batch/result and snapshot, and requires creation before
acknowledged commitment. Another valid decision for the same batch cannot replace the committed document. An inline timing
claim cannot replace the retained file. Preserve the verified capture seal/frame chain and independent review
receipt; a JSON hash alone cannot prove clocks were genuinely observed. Missing or uncommitted timing makes the
comparison incomplete. Earlier captures without the producer cannot supply an immediate counterfactual.

The [incremental-value audit](jev-incremental-audit.md) explains why selection and delay require separate arms.

### Export a retained native timing witness

`services/bayn/tools/research/execution/entry-timing-export.ts` derives the v2 timing witness from the retained original
Tempo responses for planning and binding and the exact committed native execution-decision document. It runs offline, reproduces
the current native decision and momentum selection, and has no database, broker or model client.

Use the Node build pinned by the repository's `nix develop` shell for the compiled timing, benchmark, and
matched-study commands. Box request hashes include compressed PNG bytes, so reproducing them requires the pinned
zlib build even when another distribution reports the same Node version.

```sh
bun run --filter @proompteng/bayn build:research
node services/bayn/dist/research/entry-timing-export.js \
  --planning-trace /private/planning-trace.json --planning-trace-sha256 <pinned-planning-trace-sha256> \
  --binding-trace /private/binding-trace.json --binding-trace-sha256 <pinned-binding-trace-sha256> \
  --decision /private/native-decision.json --decision-sha256 <pinned-original-decision-sha256> \
  --source-revision <instrumented-worker-source-revision> \
  --output /private/new-timing-directory
```

Each file must contain the original JSON for one trace from Tempo's `/api/traces/<traceId>` query endpoint. The
`batches` envelope uses canonical protobuf base64 identifiers and string enums. The command validates all three
input hashes before decoding. Each input is limited to 16 MiB and each trace to 10,000 spans. Preserve the private
original files, capture and review seals, and exporter code revision to establish independent capture.

The planning span and accepted binding must each descend from a successful native cycle pass and share the same
source revision, worker instance and batch identity. Deferred inference typically records them in separate passes.
Bayn records `bayn.stage.outcome=succeeded` on each successful stage. The timing exporter requires that outcome
on each selected span and rejects an OTLP error. Effect uses the default OTLP status for successful stages, so
captures without the Bayn outcome marker cannot establish success.
If both spans appear in one trace, provide the same original file and hash for both inputs. Different responses for
one trace ID are rejected. The command requires exactly one successful direct writer-fence child of the binding and one successful
COMMIT child of the fence, matching the exact native decision, batch and result. Replays, rejected bindings, rollback,
missing or ambiguous spans, foreign processes, inconsistent ancestry and conflicting clocks fail without a completed
export. Valid native abstentions can supply timing; unavailable inference or an uncommitted batch cannot.
Historical protocol documents are not rewritten and have no decoding fallback.

Raw span chronology and containment use integer nanoseconds within the trace clock. Native chronology and parent
containment use the explicit millisecond markers. Effect's Unix-nanosecond clock projects monotonic time onto a wall
epoch and can drift from its `Date.now()` millisecond clock; the exporter never compares these clocks as one exact
timeline. Missing markers, wrong clock identities, clock reversals and parent-containment failures are rejected.

Commitment uses the upper bound of the native millisecond bucket observed after COMMIT acknowledgement, adding one
millisecond to the completion marker. It therefore never starts a delayed control earlier than that observation.
The receipt retains both the original trace nanoseconds and explicit native wall intervals. Older v1 traces and
receipts remain historical artifacts and cannot supply a v2 witness through a fallback.

The new directory has mode `0700`, with `timing.json` and `receipt.json` at `0600`. Existing destinations are never
overwritten. The `bayn.jev-entry-timing-export.v3` receipt binds all input byte hashes, the timing-file hash, exact
selected trace/span identities and nanosecond boundaries, native clock intervals and commitment upper bound. A directory
without a complete receipt is an incomplete attempt. The command prints only output receipt metadata.
Pin the raw `timing.json` hash as the matched input's `evidenceHash`, and the original native-decision file hash as
`decisionEvidenceHash`; copy the timing fields from that verified receipt into the inline witness.
System assessment uses `planningTraceHash` and `bindingTraceHash` in each `entryTimingSources` descriptor.

## Independent SPY benchmark for v44

The v44 equity observation can contain only its candidates. To recover the SPY-relative selection from an original
arrival journal, use the benchmark exporter on a clean checkout.

```sh
node services/bayn/dist/research/entry-benchmark-export.js \
  --input /private/benchmark-input.json --input-sha256 <input-hash> \
  --arrivals /private/capture/arrivals.ndjson.gz \
  --source-receipt /private/capture/source-receipt.json --source-receipt-sha256 <receipt-hash> \
  --output /private/benchmark-receipt.json
```

The `bayn.jev-entry-benchmark-input.v1` file contains `replayRevision`, the verified capture's `source.json` object
as `source`, and `decisions` in native cutoff order. Each decision entry contains the original private file's `path`
and `sha256`. Supply the original journal of the same worker epoch. Producer-time archives and delayed SIP cannot
establish IEX availability at that cut.

The exporter reproduces the original market inputs and constructs the SPY comparator using arrivals visible at the
native observation time and sequence. It checks the benchmark's quote, lookback trade, rolling feature, and ending bar.
The archived worker frontier can include later arrivals. The exporter verifies its exact sequence and partition
offsets before the retained inference completion and keeps those later arrivals out of both snapshots.

The `bayn.jev-entry-benchmark-export.v2` receipt binds the two snapshots, the original decision and observation,
the visible consumer and projection sequences, and the verified worker frontier. `momentumSymbol: null` records an
abstention after a valid comparison. Missing evidence fails the export. Keep the `UNQUALIFIED` selection receipt
with the `timing.json` receipt and original decision as separate immutable inputs.

The exporter accepts verified native long, short, and abstaining decisions. A snapshot outside the required
benchmark scope can supply native timing with `deterministicSymbol: null`. The export receipt records that
control selection is unavailable. The long-only matched study still requires original benchmark evidence
and rejects selected shorts.

An export establishes only observed entry timing. It remains `UNQUALIFIED` and does not provide complete source,
session or controller coverage, latency/capacity calibration, cost allocations or profitability evidence. Every
existing matched-study inventory, registration, source, cost and completeness requirement remains in force.

## Offline causal entry feature projection for v44

`services/bayn/tools/research/execution/causal-entry-projection.ts` extends the offline original-arrival replay path to
project per-symbol IEX best quotes/sizes, causally derived trade flow, New York session buckets, and SPY benchmark
evidence aligned to the exact same visible worker-arrival frontier for every pinned v44 entry cut.

```sh
bun run --filter @proompteng/bayn build:research
node services/bayn/dist/research/causal-entry-projection.js \
  --input /private/causal-projection-input.json --input-sha256 <input-hash> \
  --arrivals /private/capture/arrivals.ndjson.gz \
  --source-receipt /private/capture/source-receipt.json --source-receipt-sha256 <receipt-hash> \
  --output /private/causal-projection.json
```

The `bayn.jev-causal-entry-projection-input.v1` file uses the same verified capture manifest (`source.json`) and
cutoff-ordered byte-pinned `decisions` list as `bayn.jev-entry-benchmark-input.v1`, plus an optional strictly ascending
`tradeFlowWindowsMs` array (defaulting to `[10000, 60000, 300000]`).

The `bayn.jev-causal-entry-projection.v1` output stays `UNQUALIFIED` and explicitly separates three evidence boundaries:

- **Original worker-arrival chronology (`deliveryChronology`)**: requires `original-capture` transport with a verified
  `bayn.original-capture-replay-receipt.v2` receipt. Non-original sources (`alpaca-rest`, `archive-reconstruction`,
  `captured-kafka`) fail closed with `MISSING_DELIVERY_CHRONOLOGY`. Every cut excludes late arrivals after `observedAt`
  or after the native `projectionSequence` cut even when exchange `eventAt` precedes the cut, while separately verifying
  worker frontiers that advanced before `batchResult.completedAt`.
- **Raw trade direction vs. causal trade signatures (`tradeDirection`)**: raw Alpaca IEX equity trades carry no
  feed-supplied aggressor side (`rawTradeDirection: "UNAVAILABLE_IN_IEX_FEED"`). Trade signs are derived strictly
  causally at each trade's worker arrival from the latest prior valid two-sided IEX quote (`quote.sequence < trade.sequence`,
  `quote.availableAtMs <= trade.availableAtMs`, `quote.eventAt <= trade.eventAt`, within `maximumQuoteAgeMs`) using
  exact integer midpoint comparison, with a causal tick-rule fallback and explicit `UNCLASSIFIED_*` counts. Valid unique
  visible prints whose exchange timestamp precedes the latest-price state (labeled `Ignored` by the latest-price reducer)
  are counted separately in the causal flow aggregates (`outOfOrderTradeCount`) without overwriting latest-price state.
  Raw IEX trade payloads are additionally inspected losslessly for provider trade ID `i` (preserving 64-bit integers) and
  exchange `x` so cross-offset and same-offset duplicate deliveries are excluded (`duplicateTradeCount`) while distinct
  out-of-order or same-timestamp prints with unique `(symbol, exchange, date, i)` remain counted; rejected, off-session,
  and post-cut deliveries remain excluded.
- **Explicit missing benchmark (`benchmark.status`)**: aligns `SPY` to the exact same visible cursor and clock. Cuts
  where SPY lacks a fresh quote, ending minute bar, trade, or rolling feature at the visible frontier emit
  `benchmark.status: "MISSING_BENCHMARK"` with explicit `missingReasons` and `null` residual metrics rather than
  dropping the cut, fabricating values, or admitting a late SPY delivery.

## Run

The command remains available for validated retained inputs and development fixtures. A new prospective matched-entry
comparison is blocked until complete source and timing witnesses are available. Running the command does not establish
those witnesses or make an invalidated legacy capture eligible. From the reviewed checkout:

```sh
bun run --filter @proompteng/bayn build:research
# Single-source input (bayn.matched-entry-input.v2):
node services/bayn/dist/research/matched-entry-study.js \
  --input /private/matched-input.json --input-sha256 <pinned-input-sha256> \
  --registration /private/registration.json --registration-sha256 <independently-pinned-registration-sha256> \
  --arrivals /private/arrivals.ndjson.gz \
  --source-receipt /private/source-receipt.json --source-receipt-sha256 <pinned-receipt-sha256> \
  --output /private/new-report.json

# Separately hash-bound multi-epoch original-capture input (bayn.matched-entry-input.v3):
node services/bayn/dist/research/matched-entry-study.js \
  --input /private/matched-input-v3.json --input-sha256 <pinned-input-sha256> \
  --registration /private/registration.json --registration-sha256 <independently-pinned-registration-sha256> \
  --epoch-sources /private/epoch-sources.json --epoch-sources-sha256 <independently-pinned-epoch-sources-sha256> \
  --output /private/new-report.json
```

The output path must be new. No broker, provider or database connection is needed.
Historical sessions remain development. Passing command tests does not complete future sessions or establish profit.

## Decision

Every opportunity has three arms, including abstentions and known unfilled entries. An evidenced abstention or unfilled entry has zero execution P&L.
Unavailable answers, missing entry tasks or stop observations, residual inventory, partial exits and unknown costs
remain missing. Jev pays inference even when it abstains; all arms pay the same shared allocation.
Returns use the fixed budget. Each arm owns its lifecycle even when symbols match, because entry fills, stops and hold deadlines can differ.
Selection is `Jev - delayed momentum`; delay is `delayed momentum - immediate momentum`; total is
`Jev - immediate momentum`. The three net micro-USD differences satisfy selection plus delay equals total.
All three resolved arms are required for the common headline population.

Missing any session inventory, source coverage/availability, calibration, selected outcome or cost blocks all headline
means. Fewer than twenty different selections is inconclusive. Every fill, exit trigger, order, quote hash, candidate
exclusion and failure remains reviewable.

With complete prospective evidence, nonpositive Jev net budget return or total increment over immediate momentum in either the base
scenario or an additional ten bps per filled leg stops prioritizing this entry hypothesis. Positive results only earn
the separate frozen portfolio acceptance test. No outcome grants authority or strategy promotion. Preserve all five
scheduled sessions and failed runs; do not retune thresholds, prompts, universe, exits, sampling or costs mid-window.

The v7 definition uses an independent mechanical control exit profile. Its results do not qualify the v14 strategy's
range-derived prices or broker-held bracket, OCO or stop-limit lifecycle. Historical registrations cannot be reused
against a changed definition hash. Native lifecycle acceptance requires the production engine and broker evidence.
