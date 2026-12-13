# Bayn Jev v48 shadow challenger

**Status: registered isolated shadow and replay challenger only — not active, no capital mandate, no execution
authority.** Active PAPER and production defaults remain on [`bayn.jev.protocol.v47`](v47-protocol-cutover.md).
Shipping `bayn.jev.protocol.v48` does **not** switch production to `OBSERVE`, modify any v47 authority or ledger
table, register a broker order writer, or authorize PAPER or LIVE trading.

`bayn.jev.protocol.v48` pairs the four-sleeve [deterministic intraday core](deterministic-intraday-core-jev.md)
(`W81-01`, `W92-06`, `W8-2`, `W9-1`) with a single-batch `jev-1.14.0` decision improver behind an isolated shadow
runtime, additive PostgreSQL journal (`0247`), and read-only replay command. There are no crypto instruments or
overnight positions; `COIN` and `MSTR` denote US-listed equities.

## Compiled v48 challenger identity

- `schemaVersion`: `bayn.jev.protocol.v48`
- `behaviorHash`: `1c898c323777165d636f8bab48e1e7f992052a4fe63daf6f501d55cf178d602e`
- `parameterHash`: `03d2a8ea04cb311c73cc23089d4c9e2cc19b0f69a30cf6564f77b555976777ab`
- `protocolHash`: `ae63fab8fe201e1d46558505faed97cd00e13bcc380ed7c28e414fd8fbf0bf7a`
- `inputDefinition`: `bayn.jev-intraday-cut.v1`
- `coverage`: `evidenced-iex-connection-sequence-continuity.v1`
- `corporateActions`: `bayn.v48-corporate-actions.v1` (`explicit-as-of-split-only`, `inferFromJump: false`,
  `unknownMeansClear: false`, `preserveRawExecution: true`; prior `v48_shadow_*` records keyed by earlier
  `protocolHash` values `1cf5103858b662b847f86495b0e6ae22e46910763f8bce91476642c6eb86c008` and
  `6b3a1ea876fab8eac9d4cc44a9b639bac633ed70321d82aa075fec505b20ab92` remain isolated and are never silently
  reinterpreted)
- `entryQuestionPolicyHash`: `5e7c9c2ae4285e20be797a1e02149d675e6edaac879ce335e8afca1c9ae9aca9`
- `marketProfile`: `bayn-deterministic-intraday-iex-v1` (33 US equities: 28 candidate symbols plus `QQQ`, `SMH`,
  `TLT`, `XBI`, `SPY`; `universeSymbolHash`:
  `5a8f74fcb1b3f14c3ebb29f22d2b9212631946ede5b549d0461e78e9e5f0b691`)
- Cross-runtime stabilization: `catchupLogReturn` pins `binary64-log1p-ratio-minus-one-invert-below-half` and
  optional chart encoding pins `PNG_UP_RLE_V1` so Bun 1.4.2 and Node 24.11.1 reproduce identical digests without
  altering retained v40–v47 chart bytes.

From `services/bayn`, `bun src/control-study-command.ts --v48-shadow --identity` (or the compiled
`node dist/research/control-study-command.js --v48-shadow --identity`) prints the compiled v48 challenger identity
without database access or provider credentials. From the repository root,
`bun services/bayn/tools/ci/verify-image-metadata.ts` continues to verify that the trading image pins the active
`bayn.jev.protocol.v47` identity (`protocolHash` `97a75374f8c33e8f88b69c4cec89a3e1d2dbb046d4cb6f653c7b09da66e9a8b6`).

## Isolation and runtime boundary

- **Protocol registration.** [`JevProtocolSchema`](../../services/bayn/src/jev/protocol.ts) stays chart-only for
  funded execution observations and rejects `v48`. `RegisteredJevProtocolSchema` adds
  [`V48DeterministicCoreProtocolSchema`](../../services/bayn/src/jev/v48-deterministic-core-policy.ts) solely for
  shadow construction and deterministic replay, with exact canonical-equality validation (no parameter overrides).
  [`strategy.ts`](../../services/bayn/src/strategy.ts) remains bound to `defaultJevProtocolDocument` (`v47`).
- **Cut causality and management precedence.** [`prepareV48Cut`](../../services/bayn/src/jev/v48-cut.ts) validates
  completed native 1m/5m IEX bar prefixes, quote causality (`event_at <= ingested_at <= source.observedAt`),
  in-session pre-open obstruction coverage within the 60-bar lookback, causal `priorHashes` lineage across prior
  shadow days, and evidenced per-symbol IEX stream continuity plus post-gap freshness via
  [`v48Coverage`](../../services/bayn/src/jev/v48-streams.ts) (requiring same `connectionId`, strictly consecutive
  `sequence` paths across all three channels, and confirmed `requestedAt <= acknowledgedAt` ordering, while keeping
  the acknowledged active execution roster distinct from continuous full-minute leader lookback coverage). Closing
  flattens (`hard_flat`/`missed_flat` at 15:55 ET regular, 12:55 ET early close) and held-position management
  ([`manageV48Positions`](../../services/bayn/src/jev/v48-management.ts): cancellations, stops, exits,
  `reduce_half`, and once-only BE30 stop replacement) execute synchronously ahead of entry inference; closing
  flattens never block on stale quotes or missing subscriptions.
- **Single-batch Jev entry and open preflight.** When a cut is `ready` and reconciled, at most six fundable
  candidates enter one `jev-1.14.0` request (five questions each, at most 30/32 questions and 128,000 bytes,
  optional single `PNG_UP_RLE_V1` chart). [`runPreparedV48Cut`](../../services/bayn/src/jev/v48-runtime.ts) enforces
  monotonic clocks, persists typed inference receipts before IEX rotation, confirms release-before-add channel
  changes within the 10-symbol / 30-channel `feed=iex` limit, and runs
  [`completeV48Decision`](../../services/bayn/src/jev/v48-decision.ts) open preflight (matching reconciled book,
  first-print window, fresh non-withdrawn uncrossed IEX quotes, passive quote-side stop/target brackets, borrowable
  short check, and separate bid/ask depth accounting per symbol and side).
- **Explicit as-of corporate-action continuity.**
  [`v48-corporate-actions.ts`](../../services/bayn/src/jev/v48-corporate-actions.ts) binds
  `bayn.v48-corporate-actions.v1` evidence (`asOf <= source.observedAt`, strictly increasing weekday regular-session
  `calendar`, per-symbol verified coverage windows across the full 33-symbol universe and active lookback interval, and
  explicit `split` / `unsupported` events with `knownAt <= asOf`) directly to `V48NativeSource`. Verified forward,
  reverse, and composed stock splits adjust only the ephemeral historical OHLC/VWAP/share-volume/previous-close views
  fed into the 14-session opening and 40-session catch-up calculations; raw bars, prior settled rows, realized returns,
  and current execution prices remain untouched. Splits are never inferred from price jumps, unknown evidence is never
  treated as clear, contradictory/future-known evidence fails closed, and unavailable/incomplete/unsupported evidence
  blocks settlement and new entries (`reconcile`, `batch: null`) while preserving held-risk control
  ([`manageV48HeldRiskWithoutContinuity`](../../services/bayn/src/jev/v48-management.ts)) and closing flattens.
- **Additive detached persistence (`0247`).**
  [`0247_v48_deterministic_core_shadow.ts`](../../services/bayn/migrations/0247_v48_deterministic_core_shadow.ts)
  creates five append-only tables (`v48_shadow_history`, `v48_shadow_cuts`, `v48_shadow_inferences`,
  `v48_shadow_decisions`, `v48_shadow_be30`) protected by `reject_evidence_mutation()` triggers, composite foreign
  keys, advisory-locked chronological/lineage/post-settlement/post-flatten guards, and a deferred 1:1
  `v48_shadow_decisions <-> v48_shadow_be30` commit constraint trigger. It takes no locks on and defines no foreign
  keys or grants to v47 authority, cycle, ledger, or broker order tables.
- **No blind retries.** [`makeV48ShadowStore`](../../services/bayn/src/db/v48-shadow-postgres.ts) reserves each cut
  in `v48_shadow_cuts` before dispatching Jev and records answers in `v48_shadow_inferences` before IEX readback.
  An incomplete reserved cut never permits a second provider dispatch.

## Isolated CLI usage

Use the isolated subcommand on [`control-study-command.ts`](../../services/bayn/src/control-study-command.ts)
([`v48-shadow-command.ts`](../../services/bayn/src/jev/v48-shadow-command.ts)) rather than the trading service:

```sh
cd services/bayn

# 1. Print compiled v48 identity (no database, no provider credentials)
bun src/control-study-command.ts --v48-shadow --identity

# 2. Settle a completed immutable daily native IEX panel into v48_shadow_history
BAYN_V48_SHADOW_POSTGRES_URL=<study-pg-url> \
  bun src/control-study-command.ts --v48-shadow --settle /path/to/native-day.json

# 3. Replay a completed shadow decision read-only (SET TRANSACTION READ ONLY; no Jev key, no live feed)
BAYN_V48_SHADOW_POSTGRES_URL=<study-pg-url> \
  bun src/control-study-command.ts --v48-shadow --replay 2026-11-27 14

# 4. Run one shadow cut over the stdio IEX feed bridge (explicit opt-in required for potential Jev call)
BAYN_V48_SHADOW_POSTGRES_URL=<study-pg-url> \
BAYN_V48_SHADOW_JEV_API_KEY=<key> \
BAYN_EGRESS_PROXY=<proxy-url> \
  bun src/control-study-command.ts --v48-shadow --cut /path/to/cut.json --allow-jev
```

- Non-local PostgreSQL URLs require `BAYN_V48_SHADOW_POSTGRES_CA_PATH`; query/fragment overrides on the URL are
  rejected.
- `--cut` without `--allow-jev` fails before reading any configuration or credentials. The stdio feed bridge
  (`makeV48FeedBridge`) sends only ordered IEX channel actions and `read_open` requests, never expected answers or
  broker orders, and poisons itself on interrupted or malformed exchanges so shifted responses cannot be consumed.
- `--replay` runs through [`replayV48ShadowDecision`](../../services/bayn/src/intraday-replay/v48.ts) and recomputes
  every derived field and digest of both the cut and decision documents from raw inputs and verified prior shadow
  history.

## Evidence established and scope limits

What the verification suite establishes:

- **Retained v40–v47 invariance.**
  [`retained-v40-v47-invariance.test.ts`](../../services/bayn/src/jev/retained-v40-v47-invariance.test.ts) verifies
  that all eight retained protocols (`v40`–`v47`) and all 15 complete long/short entry target documents remain
  byte-for-byte identical (`10,089,568` bytes, SHA-256
  `ff4839b9d7699c34630ffd5ef75a5b9fd7a0370a9a26ff626e97ce839ae77a5a`), and `verify-image-metadata.ts` confirms the
  active trading build stays on `v47`.
- **Deterministic core CUDA parity.** As documented in
  [deterministic-intraday-core-jev.md](deterministic-intraday-core-jev.md#cuda-parity-evidence), the four-sleeve
  reference engine matches the private CUDA runs within `< 1e-12` across 14 golden sessions (83 attempts) and
  2,500 sessions (14,384 attempts) with zero discrete differences.
- **Cross-runtime Bun/Node replay parity.**
  [`retained-jev-node.test.ts`](../../services/bayn/scripts/retained-jev-node.test.ts) verifies that compiled Node
  24.11.1 reproduces Bun 1.4.2 v48 cut and decision hashes bit-for-bit across native `PNG_UP_RLE_V1` charts,
  paired QQQ hedges, `log1p` catch-up ratios, per-symbol stream continuity rotations, composed splits, and BE30
  protection management.
- **Persistence, concurrency, and schema invariants.**
  [`v48-shadow-postgres.integration.test.ts`](../../services/bayn/src/db/v48-shadow-postgres.integration.test.ts)
  exercises migration `0247` on PostgreSQL 18 (including exclusive-lock preservation of v47 PAPER authority rows,
  concurrent reservation races, post-settlement and post-flatten fences, BE30 1:1 lineage, `openingOnly`
  settlements, rolling 40-day cache/replay windows, and `SET TRANSACTION READ ONLY` replay). Hosted CI additionally
  verifies TigerBeetle ledger suites, frozen control, Lean/TLA+ formal checks, and property fuzz tests.

What these checks do **not** establish:

- Wave 10 recorded **NO_PROMOTION** (`W10-01` missed development Sharpe thresholds at 2 and 3 bp, the 2017–2018
  2 bp net return gate, and 2026 Sharpe thresholds at 2 and 3 bp; stitched 10-year metrics include development
  data).
- All unit, property, and PostgreSQL tests use typed Jev fixture responses and synthetic/recorded feeds; they make
  zero paid Jev calls and do not prove live Jev profitability, IEX spread-gate pass rates, short borrow
  availability, partial-fill dynamics, or capital readiness.

## Known limitations

1. **Non-split corporate actions fail closed.** `bayn.v48-corporate-actions.v1` adjusts verified forward, reverse, and
   composed stock splits across immutable raw shadow history without reinterpreting legacy `protocolHash` records.
   Unsupported events (such as cash dividends, spinoffs, mergers, reorganizations, or symbol changes) and missing or
   unavailable archive coverage intentionally block new entries and daily settlement (while never suppressing held-risk
   management or closing flattens) rather than guessing adjustments or treating unknown evidence as clear.
2. **Unfillable reference hard-flat prints on IEX during historical settlement.** Strict historical replay and daily
   reference settlement (`settleV48ShadowDay` → `settleIntradaySession` → `replayIntradayCore` with default
   `requireReferenceLiquidation: true`) intentionally fail closed (`RangeError`) if a reference opening-hour
   (`10:30` ET / `11:25`–`11:29` ET) or catch-up symbol lacks an executable print by its reference hard-flat minute.
   Live intraday cut preparation ([`prepareV48Cut`](../../services/bayn/src/jev/v48-cut.ts)) passes
   `{ requireReferenceLiquidation: false }` so held-position management (`manageV48Positions`) and intraday cuts are
   decoupled from missing reference liquidation prints on unheld symbols, while closing `hard_flat` bypasses
   `replayIntradayCore` altogether.
3. **Isolated shadow harness only.** `v48` is not connected to Bayn's Restate execution controller, TigerBeetle
   account ledger, broker submission receipts, or activation hooks. `V48ShadowFeed` is a single-process stdio bridge
   for shadow observation only.
4. **Modeled 2 bp shadow returns vs realized execution.** Next-day sleeve covariance reads immutable 2 bp reference
   shadow returns from completed native bars rather than live Jev-selected fills, queue-position slippage, short
   locate/borrow costs, or partial fills.
5. **Upstream stream continuity evidence requirement.** `V48Acknowledgment` requires the external stdio IEX producer
   to supply upstream `connectionId`, strictly consecutive per-connection `sequence` numbers, and
   `requestedAt <= acknowledgedAt` timestamps for every single-action (`unsubscribe` or `subscribe`, never a combined
   add+remove swap in one `sequence + 1` delta) subscription transition in each minute's path (and on every
   release/subscribe rotation acknowledgment via `v48Acknowledged`). Unchanged symbols on an uninterrupted connection
   retain full-minute leader lookback coverage across mid-minute watch/entry rotations, while newly added or
   removed-and-readded symbols never receive retroactive full-minute credit, and reconnects, gaps, sequence skips,
   combined single-step swaps, connection-ID reuse, clock inversions, or partial channel sets fail closed.

## Future operator-approved promotion criteria

No cutover from `v47` to `v48` is authorized by this implementation. Any future promotion requires all of the
following in separate, operator-reviewed changes:

1. **Prospective shadow and execution evidence.** Collect fresh, unconsumed out-of-sample IEX shadow evidence
   measuring real arrival latency, spread-gate pass rates, short borrow availability, partial-fill behavior, and
   realized slippage across regular and early-close sessions, plus matched paired comparisons of `v48` (Jev-improved
   and deterministic-only) against incumbent `v47` under identical cost accounting. Clear preregistered net Sharpe,
   drawdown, and turnover gates (reversing Wave 10's `NO_PROMOTION`) under the
   [paper-to-live graduation discipline](paper-to-live-graduation-gate.md).
2. **Operational defect closure for live execution.** Resolve any remaining non-split corporate-action policy (if
   needed beyond split-only fail-closed handling) and define missing-print handling for daily shadow settlement when a
   reference symbol lacks an executable print at its reference hard-flat minute.
3. **Reviewed controller, ledger, and formal integration.** Build and verify the Restate execution controller,
   TigerBeetle ledger, broker protection-group/BE30 execution wiring, and Lean/TLA+ formal coverage for multi-slot
   intraday execution and paired QQQ hedges.
4. **Reviewed cutover migration and GitOps mandate rotation.** Land a dedicated protocol cutover migration settling
   active `v47` PAPER cleanly to clear `OBSERVE` (matching the [`v47` cutover procedure](v47-protocol-cutover.md#cutover-and-mandate-rotation)),
   update the pinned image metadata in `nix/images/bayn.nix`, release through reviewed `main` → CI image build →
   Kargo `kargo/bayn` → Argo CD, confirm clear `OBSERVE` with exact reconciliation, and only then execute a
   separate operator-approved
   [research mandate rotation](../../argocd/applications/bayn/README.md#research-mandate-rotation).
