# Autonomous cycle module

This directory owns the complete autonomous-cycle subsystem. Internal filenames do not repeat the `cycle-` prefix; `Cycle*` domain names and durable schema, SQL, evidence, and identifier names remain stable contracts.

## Layers

- `model.ts`, `construction.ts`, `transitions.ts`, and `recovery-decisions.ts` are the pure domain core. Prefer `Result` for validation and deterministic construction; do not add runtime services or persistence here.
- `observability.ts` contains pure cadence and operational projections. Keep status selection deterministic and independent of I/O.
- `readiness.ts` and `recovery.ts` expose orchestration-facing cycle capabilities while preserving typed failures.
- `runner/` owns autonomous pass discovery, admission, recovery, and loop orchestration. Use `Effect` for service composition and interruption-aware runtime work; keep decisions pure where possible.
- `store/` owns PostgreSQL persistence and database-backed observability. It may depend on the pure cycle core, but the pure core must not depend on persistence.

Unfinished-cycle recovery restricts each decision lookup to the candidate cycle ID and bound decision hash before
checking its JSON execution fields. The correlated lookup retains a one-row limit because the durable cycle ID is
unique. This keeps historical decision payloads out of each recovery pass while preserving planned-mutation priority,
superseded-generation recovery, and account and qualification-run selection.

## Dependency direction

Prefer `model/construction/transitions/recovery-decisions -> observability/readiness -> runner -> composition`. Persistence is an infrastructure dependency consumed by orchestration, not a home for domain decisions. Internal cycle code should import the narrow file it needs; consumers outside this directory should use `./cycle`, `./cycle/runner`, `./cycle/observability`, or `./cycle/store` as the intended boundaries.

The architecture test protects the module from import cycles and layer back-edges: the pure cycle core cannot depend on runner/store infrastructure, and persistence cannot depend on runner orchestration.

Successor discovery checks durable Jev entry-window consumption before acquiring a new cycle in the same immutable
strategy, account, policy and exchange-calendar lineage. A consumed window retains the prior terminal cycle with
`SIGNAL_WINDOW_OBSERVED` readiness and the next protocol due time; the controller wakes once at that known boundary.
This timing evidence does not prove market rows have arrived or complete scheduled decision work. The new decision
still verifies source availability, deduplication and all original risk deadlines. Existing cycle leases are never reset.

The status reader reports the full unfinished cycle count. For strategies that allow disjoint positions, a protected
holding can coexist with the newest entry attempt. The reader verifies the configured limit, session, account,
protocol, authority generation and distinct symbols. Health checks match filled parents to the current broker
inventory, working profit limits and confirmed stops before evaluating the usual mutation, reconciliation and
deadline checks. Conflicting or unverified cycles still report `MULTIPLE_UNFINISHED_CYCLES`.
