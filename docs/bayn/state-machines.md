# Bayn state machines

Bayn uses [XState v5 pure transitions](https://stately.ai/docs/pure-transitions) to decide what may happen next.
PostgreSQL, Restate, and broker observations own durable state. Bayn reconstitutes the relevant phase from decoded
evidence. It does not persist XState snapshots. Effect owns broker and database I/O, clocks, cancellation, and resource
lifetimes. Restate owns its invocation journal and delayed delivery. A statechart never starts an actor, a trade, or a timer.

## Lifecycle inventory

| Lifecycle                              | Owner and evidence boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Autonomous cycle                       | [Cycle transitions](../../services/bayn/src/cycle/transitions.ts) and [store decisions](../../services/bayn/src/cycle/store/decisions.ts). Activation and binding respect the original cutoff and admission lease. Exact acquisition, binding, and terminal replays retain committed evidence. Finish requires the matching durable decision, not just the requested terminal state.                                                                                                                                                                                                                                                                                                             |
| Runner progress and recovery           | [Pass progression](../../services/bayn/src/cycle/runner/pass-continuation.ts) rejects repeated or backward progress. [Recovery](../../services/bayn/src/cycle/runner/recovery-selection.ts) selects discovery, activation, wait, build, or block. A bound cycle reloads its decision before choosing the next action. Scope, time, and document identity are verified before returning a recovery command.                                                                                                                                                                                                                                                                                       |
| Intent and mutation ledger             | [Intent lifecycle](../../services/bayn/src/execution/intents/lifecycle.ts) handles risk, reservation, transport, and recovery. A rejected risk decision is TERMINAL/BLOCKED; a broker rejection is TERMINAL/REJECTED. [The mutation ledger](../../services/bayn/src/execution/mutations/lifecycle.ts) authorizes reservation and outcome appends. UNKNOWN to RECOVERED to ACKNOWLEDGED or TERMINAL uses two fenced writes in the transaction that appends the recovery receipt. RECOVERED is not a resumable half-commit. Same-state confirmation does not bump the intent version.                                                                                                              |
| Prepared mutation recovery             | [Prepared mutation](../../services/bayn/src/observe-composition/mutation-lifecycle.ts) orders cancel before submit recovery. Missing evidence cannot dispatch a lookup-only operation. A durable reservation directs the pass to lookup or rejection replay, never a second POST or DELETE. Acceptance of DELETE is not proof of a terminal order.                                                                                                                                                                                                                                                                                                                                               |
| Position protection and release        | [Protection](../../services/bayn/src/execution/position-protection.ts) distinguishes absent, armed BRACKET/OCO/STOP_LIMIT, orphaned, overlapping, unknown, and canceling evidence. Only bounded inventory without conflicting protection can arm or liquidate. An unconfirmed IEX stop cannot unarm healthy native coverage. A bracket can re-anchor only on bounded, fill-anchored exposure without an exit latch. [Release](../../services/bayn/src/execution/protection-release.ts) requires posted inventory, the exact canceled group, and fresh unchanged account evidence before returning a residual proof. A fresh observation, not a command result, proves the next protection state. |
| Controller ownership, wake, and status | [Controller](../../services/bayn/src/execution/controller.ts) gates transitions on epoch, sequence, plan, and source. [Wake scheduling](../../services/bayn/src/execution/controller-wake.ts) permits one acceleration per sequence and retains the original market eligibility boundary. [Status readback](../../services/bayn/src/execution/controller-status.ts) distinguishes applied, exact replay, superseded, and conflicting commits. The PostgreSQL compare-and-set and Restate idempotency keys still apply.                                                                                                                                                                           |
| Runtime and capital readiness          | [Runtime](../../services/bayn/src/runtime-state.ts) classifies health and tests serving readiness separately. A retained FAILED projection cannot be revived by a probe. Capital readback updates status and broker eligibility together; neither grants execution authority. [Durable authority](../../services/bayn/src/execution/capital-grant-algebra.ts) models initialization, OBSERVE rotation, and exact grant replay. Existing restrictions, grant bindings, and writer fences still govern mutations.                                                                                                                                                                                  |
| Broker connection and containment      | [Connection](../../services/bayn/src/broker/connection.ts) distinguishes an unreadable broker, a readable wrong account, and a bound account without permission. [Containment](../../services/bayn/src/reconciliation/broker-containment.ts) preserves authority for interruption-only or retryable broker-read failures; other failures request a fenced restriction.                                                                                                                                                                                                                                                                                                                |

### Other state-like flows reviewed

- **Cycle observability, health, controller health, HTTP, forward performance, system assessment:** These classify
  observations and report health. Their labels are not commands or persisted lifecycle transitions.
- **Execution advance, coordinator, mandate, mutation authority, execution window, risk, target planner, strategy,
  and Jev exit:** These interpret lifecycle decisions or compute policy, eligibility, retry deadlines, order terms,
  and position targets. Windows come from immutable plan and clock facts, not an independently mutable phase.
- **Broker observation store, protection release store, Jev batch and inference work stores, execution-store
  accounting, and reconciliation projections:** Capture claims/publication and poison, native cancel receipts and
  proof consumption, paid inference claims and settlement, and posting cursors are transactional SQL protocols.
  TypeScript consumes their decoded outcomes. A second statechart cannot replace an atomic database claim.
- **Alpaca readers and writers, broker activities, trade updates, and reconciliation:** Order and account statuses
  originate at the broker. Cursors, provider versions, cache coverage, and exact reconciliation are evidence.
  Transport retry and acquisition are scoped to their Effect resource. No local chart guesses a broker outcome.
- **Restate and composition:** Retry windows, inference delivery, and process resources are owned by the existing
  journal, account key, or Effect scope. The controller machine gates delivery and completion; the wake machine
  gates acceleration. Retry counters and timers are not independent state copies.
- **Market data, accounting, ledger, ledger planning, Jev inference stages, research inference, intraday replay,
  and OpenCode:** Recorder cursors and inference-stage receipts are immutable evidence or SDK protocols.
  Replay and research simulators, scoring, report phases, and job runners do not own the production lifecycle.
  No retained study, strategy result, or evidence format changes.

## Reading the charts

Each diagram is generated from its live XState definition. For an event, guards are evaluated in the order shown;
an edge without a guard is the fallback. Arrows ending at `[*]` are final for that evaluation. Unlisted events are
rejected. A final one-pass decision does not make the broker order, account, or controller terminal. The next pass
uses fresh evidence. An exact replay may read a final state without writing another transition.

Run `bun run --filter @proompteng/bayn verify:statecharts` to check for drift. Append `--write` to regenerate.

<!-- Statecharts generated by services/bayn/tools/state-machines.ts. -->

### Autonomous cycle

[Machine source](../../services/bayn/src/cycle/transitions.ts)

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> BLOCKED: ACTIVATE [pastSubmissionCutoff]
    PENDING --> ACTIVE: ACTIVATE [chronological]
    PENDING --> BLOCKED: BLOCK
    ACTIVE --> ACTIVE: ACTIVATE
    ACTIVE --> BLOCKED: BIND_DECISION [bindingExpired]
    ACTIVE --> ACTIVE: BIND_DECISION
    ACTIVE --> COMPLETED: COMPLETE [hasDecision]
    ACTIVE --> NO_TRADE: NO_TRADE [hasDecision]
    ACTIVE --> BLOCKED: BLOCK
    COMPLETED --> [*]
    NO_TRADE --> [*]
    BLOCKED --> [*]
```

### Cycle pass progress

[Machine source](../../services/bayn/src/cycle/runner/pass-continuation.ts)

```mermaid
stateDiagram-v2
    [*] --> Start
    Start --> Discovered: DISCOVERED_EXISTING
    Start --> Activated: ACTIVATED
    Start --> Bound: DECISION_BOUND
    Start --> Returned: RETURN
    Discovered --> Activated: ACTIVATED
    Discovered --> Bound: DECISION_BOUND
    Discovered --> Returned: RETURN
    Activated --> Bound: DECISION_BOUND
    Activated --> Returned: RETURN
    Bound --> Returned: RETURN
    Returned --> [*]
```

### Cycle crash recovery

[Machine source](../../services/bayn/src/cycle/runner/recovery-selection.ts)

```mermaid
stateDiagram-v2
    [*] --> Inspect
    Inspect --> Discover: OBSERVE [noCycle]
    Inspect --> Bound: OBSERVE [decisionBound]
    Inspect --> UnusedAdmissionExpired: OBSERVE [unusedAdmissionExpired]
    Inspect --> MissedSubmission: OBSERVE [atCutoff]
    Inspect --> ProvenanceMismatch: OBSERVE [wrongProtocol]
    Inspect --> RejectEvidence: OBSERVE [unexpectedDecision]
    Inspect --> Activate: OBSERVE [pending]
    Inspect --> Wait: OBSERVE [beforeOpen]
    Inspect --> BuildDecision: OBSERVE
    Bound --> ReadDecision: OBSERVE [noDocument]
    Bound --> Wait: VERIFY_DECISION [plannedExecution]
    Bound --> BlockedPlan: VERIFY_DECISION [blockedPlan]
    Bound --> Finish: VERIFY_DECISION
    Discover --> [*]
    ReadDecision --> [*]
    UnusedAdmissionExpired --> [*]
    MissedSubmission --> [*]
    ProvenanceMismatch --> [*]
    RejectEvidence --> [*]
    Activate --> [*]
    Wait --> [*]
    BuildDecision --> [*]
    BlockedPlan --> [*]
    Finish --> [*]
```

### Recovery driver pass phase

[Machine source](../../services/bayn/src/observe-composition/recovery-driver.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> ConfirmingCancellation: BEGIN_PASS / clearInterrupt
    Idle --> Idle: CONSUME_TIMEOUT / clearInterrupt
    ConfirmingCancellation --> ReadingUnfinished: UNFINISHED_STEP
    ConfirmingCancellation --> ComputingDeadline: COMPUTE_DEADLINE
    ConfirmingCancellation --> Idle: INTERRUPT / recordNonPreflightInterrupt
    ConfirmingCancellation --> Idle: RESET / clearInterrupt
    ReadingUnfinished --> ExecutingProtectionRelease: PROTECTION_RELEASE_STEP
    ReadingUnfinished --> ComputingDeadline: COMPUTE_DEADLINE
    ReadingUnfinished --> Idle: INTERRUPT / recordNonPreflightInterrupt
    ReadingUnfinished --> Idle: RESET / clearInterrupt
    ExecutingProtectionRelease --> ContainingExpiredEntry: EXPIRED_ENTRY_STEP
    ExecutingProtectionRelease --> ComputingDeadline: COMPUTE_DEADLINE
    ExecutingProtectionRelease --> Idle: INTERRUPT / recordNonPreflightInterrupt
    ExecutingProtectionRelease --> Idle: RESET / clearInterrupt
    ContainingExpiredEntry --> PreflightReconciling: PREFLIGHT_STEP
    ContainingExpiredEntry --> ComputingDeadline: COMPUTE_DEADLINE
    ContainingExpiredEntry --> Idle: INTERRUPT / recordNonPreflightInterrupt
    ContainingExpiredEntry --> Idle: RESET / clearInterrupt
    PreflightReconciling --> AdvancingCycles: ADVANCE_CYCLES_STEP
    PreflightReconciling --> ComputingDeadline: COMPUTE_DEADLINE
    PreflightReconciling --> Idle: INTERRUPT / recordPreflightInterrupt
    PreflightReconciling --> Idle: RESET / clearInterrupt
    AdvancingCycles --> ComputingDeadline: COMPUTE_DEADLINE
    AdvancingCycles --> Idle: INTERRUPT / recordNonPreflightInterrupt
    AdvancingCycles --> Idle: RESET / clearInterrupt
    ComputingDeadline --> Idle: INTERRUPT / recordNonPreflightInterrupt
    ComputingDeadline --> Idle: RESET / clearInterrupt
```

### Reconciliation preparation cache

[Machine source](../../services/bayn/src/observe-composition/recovery-driver.ts)

```mermaid
stateDiagram-v2
    [*] --> Empty
    Empty --> PreflightFresh: SEED_PREFLIGHT / storeCached
    Empty --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    Empty --> Invalidated: REFRESH_FAILED / clearCached
    PreflightFresh --> ConfirmedFresh: CONSUME_PREFLIGHT [authorityMatches]
    PreflightFresh --> Invalidated: CONSUME_PREFLIGHT / clearCached
    PreflightFresh --> ConfirmedFresh: USE_FOR_PRICING
    PreflightFresh --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    PreflightFresh --> Invalidated: REFRESH_FAILED / clearCached
    PreflightFresh --> Invalidated: INVALIDATE / clearCached
    ConfirmedFresh --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    ConfirmedFresh --> Invalidated: REFRESH_FAILED / clearCached
    ConfirmedFresh --> Invalidated: INVALIDATE / clearCached
    Invalidated --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    Invalidated --> Invalidated: REFRESH_FAILED / clearCached
```

### Execution intent

[Machine source](../../services/bayn/src/execution/intents/lifecycle.ts)

```mermaid
stateDiagram-v2
    [*] --> PLANNED
    PLANNED --> APPROVED: RISK_DECIDED [riskApproved]
    PLANNED --> TERMINAL: RISK_DECIDED
    APPROVED --> IO_STARTED: START_SUBMIT
    IO_STARTED --> UNKNOWN: SUBMIT_UNKNOWN
    IO_STARTED --> TERMINAL: SUBMIT_REJECTED
    IO_STARTED --> TERMINAL: SUBMIT_ACCEPTED [terminalBrokerOrder]
    IO_STARTED --> ACKNOWLEDGED: SUBMIT_ACCEPTED
    UNKNOWN --> RECOVERED: IDENTIFIED
    UNKNOWN --> UNKNOWN: START_CANCEL
    RECOVERED --> TERMINAL: RECOVERY_CONFIRMED [terminalBrokerOrder]
    RECOVERED --> ACKNOWLEDGED: RECOVERY_CONFIRMED
    ACKNOWLEDGED --> ACKNOWLEDGED: START_CANCEL
    ACKNOWLEDGED --> TERMINAL: RECOVERY_CONFIRMED [terminalBrokerOrder]
    ACKNOWLEDGED --> ACKNOWLEDGED: RECOVERY_CONFIRMED
    TERMINAL --> [*]
```

### Mutation ledger

[Machine source](../../services/bayn/src/execution/mutations/lifecycle.ts)

```mermaid
stateDiagram-v2
    [*] --> Unreserved
    Unreserved --> SUBMIT_STARTED: SUBMIT_STARTED
    Unreserved --> CANCEL_STARTED: CANCEL_STARTED
    SUBMIT_STARTED --> SUBMIT_ACCEPTED: SUBMIT_ACCEPTED
    SUBMIT_STARTED --> SUBMIT_REJECTED: SUBMIT_REJECTED
    SUBMIT_STARTED --> SUBMIT_DENIED: SUBMIT_DENIED
    SUBMIT_STARTED --> SUBMIT_UNKNOWN: SUBMIT_UNKNOWN
    CANCEL_STARTED --> CANCEL_ACCEPTED: CANCEL_ACCEPTED
    CANCEL_STARTED --> CANCEL_UNKNOWN: CANCEL_UNKNOWN
    SUBMIT_ACCEPTED --> RECOVERY_FOUND: RECOVERY_FOUND
    SUBMIT_ACCEPTED --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    SUBMIT_ACCEPTED --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    SUBMIT_UNKNOWN --> RECOVERY_FOUND: RECOVERY_FOUND
    SUBMIT_UNKNOWN --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    SUBMIT_UNKNOWN --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    CANCEL_ACCEPTED --> RECOVERY_FOUND: RECOVERY_FOUND
    CANCEL_ACCEPTED --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    CANCEL_ACCEPTED --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    CANCEL_UNKNOWN --> RECOVERY_FOUND: RECOVERY_FOUND
    CANCEL_UNKNOWN --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    CANCEL_UNKNOWN --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    RECOVERY_FOUND --> RECOVERY_FOUND: RECOVERY_FOUND
    RECOVERY_FOUND --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    RECOVERY_FOUND --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    RECOVERY_NOT_FOUND --> RECOVERY_FOUND: RECOVERY_FOUND
    RECOVERY_NOT_FOUND --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    RECOVERY_NOT_FOUND --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    RECOVERY_UNKNOWN --> RECOVERY_FOUND: RECOVERY_FOUND
    RECOVERY_UNKNOWN --> RECOVERY_NOT_FOUND: RECOVERY_NOT_FOUND
    RECOVERY_UNKNOWN --> RECOVERY_UNKNOWN: RECOVERY_UNKNOWN
    SUBMIT_REJECTED --> [*]
    SUBMIT_DENIED --> [*]
```

### Prepared mutation recovery and dispatch

[Machine source](../../services/bayn/src/observe-composition/mutation-lifecycle.ts)

```mermaid
stateDiagram-v2
    [*] --> Inspect
    Inspect --> WrongCancelOperation: OBSERVE [wrongCancelOperation]
    Inspect --> NoRecovery: OBSERVE [settledCancel]
    Inspect --> RecoverCancel: OBSERVE [durableCancel]
    Inspect --> NoRecovery: OBSERVE [noSubmit]
    Inspect --> WrongSubmitOperation: OBSERVE [wrongSubmitOperation]
    Inspect --> NoRecovery: OBSERVE [settledSubmit]
    Inspect --> ConflictingRejection: OBSERVE [conflictingRejection]
    Inspect --> UnidentifiedAccepted: OBSERVE [unidentifiedAccepted]
    Inspect --> ObservePending: OBSERVE [identifiedSubmit]
    Inspect --> RecoverSubmit: OBSERVE
    Inspect --> WrongDispatchIdentity: DISPATCH [wrongDispatchIdentity]
    Inspect --> ReplaySubmit: DISPATCH [replayRejectedSubmit]
    Inspect --> Lookup: DISPATCH [durableReservation]
    Inspect --> MissingReservation: DISPATCH [lookupOnly]
    Inspect --> StartCancel: DISPATCH [cancelRequested]
    Inspect --> StartSubmit: DISPATCH
    Inspect --> Accepted: SETTLE [accepted]
    Inspect --> Rejected: SETTLE [rejected]
    Inspect --> Denied: SETTLE [denied]
    Inspect --> Unresolved: SETTLE
    WrongCancelOperation --> [*]
    WrongSubmitOperation --> [*]
    ConflictingRejection --> [*]
    UnidentifiedAccepted --> [*]
    NoRecovery --> [*]
    ObservePending --> [*]
    RecoverCancel --> [*]
    RecoverSubmit --> [*]
    WrongDispatchIdentity --> [*]
    ReplaySubmit --> [*]
    Lookup --> [*]
    MissingReservation --> [*]
    StartCancel --> [*]
    StartSubmit --> [*]
    Accepted --> [*]
    Rejected --> [*]
    Denied --> [*]
    Unresolved --> [*]
```

### Mutation intent batch

[Machine source](../../services/bayn/src/observe-composition/mutation-intent-interpreter.ts)

```mermaid
stateDiagram-v2
    [*] --> ScanningRecovery
    ScanningRecovery --> Executing: RECOVERY_SCAN [hasDueRecovery]
    ScanningRecovery --> Waiting: RECOVERY_SCAN [hasBackoffRecovery]
    ScanningRecovery --> Executing: RECOVERY_SCAN [blockedWithDuePending]
    ScanningRecovery --> Waiting: RECOVERY_SCAN [blockedWithBackoffPending]
    ScanningRecovery --> Blocked: RECOVERY_SCAN [blockedBeforeCommit]
    ScanningRecovery --> Waiting: RECOVERY_SCAN [waitingBeforeCommit]
    ScanningRecovery --> CommittingIntents: RECOVERY_SCAN
    CommittingIntents --> InspectingBatch: COMMITTED
    InspectingBatch --> Executing: INSPECT_PENDING [shouldCancelPending]
    InspectingBatch --> InspectingBatch: INSPECT_PENDING
    InspectingBatch --> Executing: RECOVER_DUE
    InspectingBatch --> Executing: SUBMIT_ADMITTED
    InspectingBatch --> Completed: FINISH_BATCH [drainComplete]
    InspectingBatch --> Waiting: FINISH_BATCH [hasPendingIntents]
    InspectingBatch --> Waiting: FINISH_BATCH [hasUnsuccessfulWaiting]
    InspectingBatch --> Blocked: FINISH_BATCH [hasUnsuccessfulBlock]
    InspectingBatch --> Blocked: FINISH_BATCH [hasDeferredExpiration]
    InspectingBatch --> Completed: FINISH_BATCH [phaseCompleted]
    InspectingBatch --> Waiting: FINISH_BATCH
    Executing --> [*]
    Waiting --> [*]
    Blocked --> [*]
    Completed --> [*]
```

### Position protection

[Machine source](../../services/bayn/src/execution/position-protection.ts)

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> CancelEntry: OBSERVE [shouldCancelEntry]
    Absent --> WaitEntry: OBSERVE [entryWorking]
    Absent --> BlockReversed: OBSERVE [reversed]
    Absent --> Complete: OBSERVE [flat]
    Absent --> BlockUnbound: OBSERVE [exceedsPlan]
    Absent --> LiquidateResidual: OBSERVE [exitRequested]
    Absent --> LiquidateResidual: OBSERVE [nonViableProtection]
    Absent --> WaitApplication: OBSERVE [applicationOnly]
    Absent --> ArmOco: OBSERVE [nativePairAvailable]
    Absent --> ArmStop: OBSERVE
    Armed --> CancelEntry: OBSERVE [shouldCancelEntry]
    Armed --> WaitEntry: OBSERVE [entryWorking]
    Armed --> CancelProtection: OBSERVE [flatOrReversed]
    Armed --> BlockUnbound: OBSERVE [exceedsPlan]
    Armed --> ReanchorProtection: OBSERVE [reanchorBracket]
    Armed --> CancelProtection: OBSERVE [cancelForDriftOrConfirmedExit]
    Armed --> WaitIex: OBSERVE [unconfirmedIexStop]
    Armed --> WaitProtected: OBSERVE
    Orphaned --> CancelEntry: OBSERVE [shouldCancelEntry]
    Orphaned --> WaitEntry: OBSERVE [entryWorking]
    Orphaned --> ReanchorProtection: OBSERVE [reanchorBracket]
    Orphaned --> CancelProtection: OBSERVE
    Overlapping --> BlockUnbound: OBSERVE
    Unknown --> Recover: OBSERVE
    Unknown --> Recover: CHECK_LOOKUP [recoveryDue]
    Unknown --> WaitCancel: CHECK_LOOKUP
    Canceling --> WaitCancel: OBSERVE
    Canceling --> Recover: CHECK_LOOKUP [recoveryDue]
    Canceling --> WaitCancel: CHECK_LOOKUP
    Recover --> [*]
    WaitCancel --> [*]
    WaitProtected --> [*]
    WaitIex --> [*]
    WaitApplication --> [*]
    WaitEntry --> [*]
    CancelEntry --> [*]
    CancelProtection --> [*]
    ReanchorProtection --> [*]
    ArmOco --> [*]
    ArmStop --> [*]
    LiquidateResidual --> [*]
    BlockReversed --> [*]
    BlockUnbound --> [*]
    Complete --> [*]
```

### Multi-symbol protection coordinator

[Machine source](../../services/bayn/src/observe-composition/multi-symbol-protection-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> RecoverMutation: RECOVER_MUTATION / selectCandidate
    Idle --> CancelWorking: CANCEL_WORKING / selectCandidate
    Idle --> Liquidate: LIQUIDATE / selectLiquidate
    Idle --> ArmOrCancelProtection: ARM_OR_CANCEL_PROTECTION / selectCandidate
    Idle --> Wait: WAIT / selectWait
    Idle --> Complete: FINALIZE
    Wait --> RecoverMutation: RECOVER_MUTATION / selectCandidate
    Wait --> CancelWorking: CANCEL_WORKING / selectCandidate
    Wait --> Liquidate: LIQUIDATE / selectLiquidate
    Wait --> ArmOrCancelProtection: ARM_OR_CANCEL_PROTECTION / selectCandidate
    Wait --> Wait: WAIT [prefersCandidateWait] / selectWait
    Wait --> Wait: WAIT [earlierWaitWake] / recordWaitWake
    Wait --> WaitSelected: FINALIZE
    ArmOrCancelProtection --> RecoverMutation: RECOVER_MUTATION / selectCandidate
    ArmOrCancelProtection --> CancelWorking: CANCEL_WORKING / selectCandidate
    ArmOrCancelProtection --> Liquidate: LIQUIDATE / selectLiquidate
    ArmOrCancelProtection --> ArmOrCancelProtection: ARM_OR_CANCEL_PROTECTION [prefersCandidateProtection] / selectCandidate
    ArmOrCancelProtection --> ProtectionSelected: FINALIZE
    Liquidate --> RecoverMutation: RECOVER_MUTATION / selectCandidate
    Liquidate --> CancelWorking: CANCEL_WORKING / selectCandidate
    Liquidate --> Liquidate: LIQUIDATE [prefersCandidateLiquidation] / selectLiquidate
    Liquidate --> Liquidate: LIQUIDATE [addsLiquidationRequired] / markLiquidationRequired
    Liquidate --> LiquidateSelected: FINALIZE
    CancelWorking --> RecoverMutation: RECOVER_MUTATION / selectCandidate
    CancelWorking --> CancelWorkingSelected: FINALIZE
    RecoverMutation --> RecoverMutationSelected: FINALIZE
    RecoverMutationSelected --> [*]
    CancelWorkingSelected --> [*]
    LiquidateSelected --> [*]
    ProtectionSelected --> [*]
    WaitSelected --> [*]
    Complete --> [*]
```

### Bracket leg classification

[Machine source](../../services/bayn/src/observe-composition/multi-symbol-protection-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Inspect
    Inspect --> Settled: CLASSIFY [noOpenLegs]
    Inspect --> HeldPair: CLASSIFY [heldPair]
    Inspect --> ParentUnfilled: CLASSIFY [parentUnfilled]
    Inspect --> PendingCancel: CLASSIFY [pendingCancel]
    Inspect --> PendingReplace: CLASSIFY [pendingReplace]
    Inspect --> OrphanLeg: CLASSIFY [orphanLeg]
    Inspect --> WorkingPair: CLASSIFY
    Settled --> [*]
    HeldPair --> [*]
    ParentUnfilled --> [*]
    PendingCancel --> [*]
    PendingReplace --> [*]
    OrphanLeg --> [*]
    WorkingPair --> [*]
```

### BE30 stop ratchet evaluation

[Machine source](../../services/bayn/src/observe-composition/be30.ts)

```mermaid
stateDiagram-v2
    [*] --> CheckingPreconditions
    CheckingPreconditions --> CheckingExcursion: PRECONDITIONS_EVALUATED [eligible]
    CheckingPreconditions --> NotTriggered: PRECONDITIONS_EVALUATED
    CheckingExcursion --> CheckingCommand: EXCURSION_EVALUATED [freshEvidence]
    CheckingExcursion --> StaleQuote: EXCURSION_EVALUATED
    CheckingCommand --> Expired: COMMAND_EVALUATED [expired]
    CheckingCommand --> Dispatching: COMMAND_EVALUATED [commandReady]
    CheckingCommand --> NotTriggered: COMMAND_EVALUATED
    Dispatching --> Expired: DISPATCH_EVALUATED [expired]
    Dispatching --> Aborted: DISPATCH_EVALUATED [aborted]
    Dispatching --> Triggered: DISPATCH_EVALUATED
    NotTriggered --> [*]
    StaleQuote --> [*]
    Expired --> [*]
    Aborted --> [*]
    Triggered --> [*]
```

### Bound execution cycle phase

[Machine source](../../services/bayn/src/observe-composition/cycle-scheduler-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> Inspect
    Inspect --> ReturnWait: START [closeOnlyContainmentBeforeClose] / bindCloseDue
    Inspect --> EntryDraining: START [closeDueNeedsEntryDrain] / bindCloseDue
    Inspect --> ProtectionChecking: START [closeDueContainment] / bindCloseDue
    Inspect --> ClosureReplanning: START [perLegClosureActive] / bindCloseDue
    Inspect --> EntrySubmitting: START / bindCloseDue
    EntryDraining --> DispatchMutation: ENTRY_DRAIN_RESULT [drainExecute]
    EntryDraining --> ProtectionChecking: ENTRY_DRAIN_RESULT [drainComplete]
    EntryDraining --> ReturnWait: ENTRY_DRAIN_RESULT
    ProtectionChecking --> CloseSubmitting: PROTECTION_RESULT [protectionExecute]
    ProtectionChecking --> Terminalizing: PROTECTION_RESULT [protectionCompleteWithoutClosure]
    ProtectionChecking --> ClosurePlanning: PROTECTION_RESULT [protectionNeedsClosurePlan]
    ProtectionChecking --> ClosureReplanning: PROTECTION_RESULT [protectionNeedsClosureReplan]
    ProtectionChecking --> ReturnWait: PROTECTION_RESULT
    ClosurePlanning --> CloseSubmitting: CLOSURE_RESULT [closureClose]
    ClosurePlanning --> Terminalizing: CLOSURE_RESULT [closureTerminal]
    ClosurePlanning --> ReturnWait: CLOSURE_RESULT
    ClosureReplanning --> CloseSubmitting: CLOSURE_RESULT [closureClose]
    ClosureReplanning --> AwaitingReconciliation: CLOSURE_RESULT [closureLegSettledWhileCloseDue]
    ClosureReplanning --> ReturnHeld: CLOSURE_RESULT [closureLegSettledFromWaitForClose]
    ClosureReplanning --> EntrySubmitting: CLOSURE_RESULT [closureLegSettledBeforeClose]
    ClosureReplanning --> Terminalizing: CLOSURE_RESULT [closureTerminal]
    ClosureReplanning --> ReturnWait: CLOSURE_RESULT
    EntrySubmitting --> DispatchMutation: ENTRY_STEP_RESULT [entryExecute]
    EntrySubmitting --> WaitingForClose: ENTRY_STEP_RESULT [entryWaitForClose] / markFromWaitForClose
    EntrySubmitting --> Terminalizing: ENTRY_STEP_RESULT [entryTerminalize]
    EntrySubmitting --> ReturnWait: ENTRY_STEP_RESULT
    CloseSubmitting --> DispatchMutation: CLOSE_STEP_RESULT [closeExecute]
    CloseSubmitting --> Terminalizing: CLOSE_STEP_RESULT [closeTerminalize]
    CloseSubmitting --> ReturnWait: CLOSE_STEP_RESULT
    WaitingForClose --> CloseSubmitting: PROTECTION_RESULT [protectionExecute]
    WaitingForClose --> ReturnHeld: PROTECTION_RESULT [protectionHeldInWaitForClose]
    WaitingForClose --> ClosurePlanning: PROTECTION_RESULT [protectionNeedsClosurePlan]
    WaitingForClose --> ClosureReplanning: PROTECTION_RESULT [protectionNeedsClosureReplan]
    WaitingForClose --> ReturnWait: PROTECTION_RESULT
    DispatchMutation --> [*]
    AwaitingReconciliation --> [*]
    ReturnHeld --> [*]
    ReturnWait --> [*]
    Terminalizing --> [*]
```

### Multi-cycle recovery scheduler

[Machine source](../../services/bayn/src/observe-composition/cycle-scheduler-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> ScanningBound
    ScanningBound --> DispatchBoundActionable: BOUND_ACTIONABLE / recordActionable
    ScanningBound --> DispatchBoundWaiting: BOUND_WAITING [nonConcurrentWaiting] / recordSelectedWaiting
    ScanningBound --> ScanningBound: BOUND_WAITING [prefersCandidateWaiting] / recordSelectedWaiting
    ScanningBound --> ScanningBound: BOUND_WAITING / recordWaitingWakeOnly
    ScanningBound --> ScanningBound: BOUND_HELD / recordBoundHeld
    ScanningBound --> DispatchBoundWaiting: BOUND_SCAN_DONE [hasBoundWaiting]
    ScanningBound --> EvaluatingUnbound: BOUND_SCAN_DONE
    EvaluatingUnbound --> TerminalizeExpiredUnbound: SELECT_UNBOUND [hasExpiredUnbound]
    EvaluatingUnbound --> HoldBound: SELECT_UNBOUND [holdBlocksAdmission]
    EvaluatingUnbound --> WindowClosed: SELECT_UNBOUND [notMutationCapable]
    EvaluatingUnbound --> AdvanceActiveUnbound: SELECT_UNBOUND [hasActiveUnbound]
    EvaluatingUnbound --> AdmitNewCycle: SELECT_UNBOUND
    DispatchBoundActionable --> [*]
    DispatchBoundWaiting --> [*]
    TerminalizeExpiredUnbound --> [*]
    HoldBound --> [*]
    AdvanceActiveUnbound --> [*]
    AdmitNewCycle --> [*]
    WindowClosed --> [*]
```

### Protection release proof

[Machine source](../../services/bayn/src/execution/protection-release.ts)

```mermaid
stateDiagram-v2
    state "cancel-binding" as cancel_binding
    state "posted-inventory" as posted_inventory
    state "known-group" as known_group
    state "broker-group" as broker_group
    state "changed-group" as changed_group
    state "stale-readback" as stale_readback
    state "changed-account" as changed_account
    state "readback-shape" as readback_shape
    [*] --> CheckBasis
    CheckBasis --> cancel_binding: CHECK_BASIS [wrongBinding]
    CheckBasis --> posted_inventory: CHECK_BASIS [missingInventory]
    CheckBasis --> known_group: CHECK_BASIS [unknownGroup]
    CheckBasis --> ReadGroup: CHECK_BASIS
    ReadGroup --> broker_group: CHECK_GROUP [wrongBrokerGroup]
    ReadGroup --> changed_group: CHECK_GROUP [changedGroup]
    ReadGroup --> ReadAccount: CHECK_GROUP
    ReadAccount --> stale_readback: CHECK_ACCOUNT [staleReadback]
    ReadAccount --> changed_account: CHECK_ACCOUNT [changedAccount]
    ReadAccount --> DecodeReadback: CHECK_ACCOUNT
    DecodeReadback --> Verified: DECODE_READBACK [validReadback]
    DecodeReadback --> readback_shape: DECODE_READBACK
    Verified --> [*]
    cancel_binding --> [*]
    posted_inventory --> [*]
    known_group --> [*]
    broker_group --> [*]
    changed_group --> [*]
    stale_readback --> [*]
    changed_account --> [*]
    readback_shape --> [*]
```

### Protection cancel

[Machine source](../../services/bayn/src/execution/runtime-program.ts)

```mermaid
stateDiagram-v2
    [*] --> Admitting
    Admitting --> NotEligible: NOT_ELIGIBLE
    Admitting --> AcceptedDurable: ACCEPTED_DURABLE
    Admitting --> CancelingBroker: NEW_COMMAND
    Admitting --> VerifyingWorkingOrder: VERIFY_WORKING_ORDER
    Admitting --> PendingUnknown: PENDING_UNKNOWN
    VerifyingWorkingOrder --> Readmitting: READBACK_SUCCEEDED
    VerifyingWorkingOrder --> PendingUnknown: READBACK_FAILED
    Readmitting --> NotEligible: NOT_ELIGIBLE
    Readmitting --> AcceptedDurable: ACCEPTED_DURABLE
    Readmitting --> CancelingBroker: NEW_COMMAND
    Readmitting --> PendingUnknown: PENDING_UNKNOWN
    CancelingBroker --> RecordingReceipt: CANCEL_RETURNED
    CancelingBroker --> Failed: CANCEL_FAILED
    RecordingReceipt --> AcceptedFresh: RECEIPT_ACCEPTED
    RecordingReceipt --> PendingUnknown: RECEIPT_PENDING_UNKNOWN
    RecordingReceipt --> Failed: RECEIPT_FAILED
    NotEligible --> [*]
    AcceptedDurable --> [*]
    AcceptedFresh --> [*]
    PendingUnknown --> [*]
    Failed --> [*]
```

### Stop replace transaction

[Machine source](../../services/bayn/src/broker/alpaca/client.ts)

```mermaid
stateDiagram-v2
    [*] --> ValidatingRequest
    ValidatingRequest --> PatchingStop: REQUEST_VALID
    ValidatingRequest --> Failed: FAILED
    PatchingStop --> ReadingBackLineage: PATCH_ACCEPTED
    PatchingStop --> Failed: FAILED
    ReadingBackLineage --> VerifyingLineage: READBACK_COMPLETED
    ReadingBackLineage --> Failed: FAILED
    VerifyingLineage --> Replaced: LINEAGE_VERIFIED
    VerifyingLineage --> Failed: FAILED
    Replaced --> [*]
    Failed --> [*]
```

### Writer fence transaction

[Machine source](../../services/bayn/src/execution/writer-fence.ts)

```mermaid
stateDiagram-v2
    [*] --> AcquiringPermit
    AcquiringPermit --> ReservingConnection: PERMIT_ACQUIRED
    AcquiringPermit --> Closed: FAILED
    ReservingConnection --> Beginning: CONNECTION_RESERVED
    ReservingConnection --> Closed: FAILED
    Beginning --> AcquiringAdvisoryLock: BEGAN
    Beginning --> RollingBack: BEGIN_INTERRUPTED
    Beginning --> Closed: BEGIN_FAILED
    AcquiringAdvisoryLock --> Executing: LOCK_ACQUIRED
    AcquiringAdvisoryLock --> RollingBack: FAILED
    Executing --> SavepointFinalizing: FINALIZE
    Executing --> Committing: COMMIT
    Executing --> RollingBack: FAILED
    SavepointFinalizing --> Committing: COMMIT
    SavepointFinalizing --> RollingBack: FAILED
    Committing --> Closed: DONE
    RollingBack --> Closed: DONE
    Closed --> [*]
```

### Execution controller

[Machine source](../../services/bayn/src/execution/controller.ts)

```mermaid
stateDiagram-v2
    [*] --> Uninitialized
    Uninitialized --> Active: ACTIVATE
    Uninitialized --> Uninitialized: TICK / recordTick({"disposition":"Ignored"})
    Inactive --> Active: ACTIVATE [activationEpoch]
    Inactive --> Inactive: DEACTIVATE [deactivationReplay]
    Inactive --> Inactive: TICK / recordTick({"disposition":"Ignored"})
    Active --> Active: ACTIVATE [activationReplay]
    Active --> Inactive: DEACTIVATE [deactivationOwner]
    Active --> Active: CHECK_ROTATION_REPLAY [rotationReplay]
    Active --> Active: ROTATE_DEPLOYMENT [differentDeployment]
    Active --> Active: TICK [staleEpoch] / recordTick({"disposition":"StaleEpoch"})
    Active --> Active: TICK [staleSequence] / recordTick({"disposition":"StaleSequence"})
    Active --> Active: TICK [wrongSource] / recordTick({"disposition":"WrongSource"})
    Active --> Active: TICK / recordTick({"disposition":"Advance"})
    Active --> Active: COMPLETE [ownsCompletion]
```

### Controller wake scheduling

[Machine source](../../services/bayn/src/execution/controller-wake.ts)

```mermaid
stateDiagram-v2
    [*] --> InspectHint
    InspectHint --> RetainOnly: HINT [marketSuppressed]
    InspectHint --> CheckEligibility: HINT [needsEligibilityClock]
    InspectHint --> RetainOnly: HINT [alreadyScheduled]
    InspectHint --> Schedule: HINT
    CheckEligibility --> RetainOnly: CHECK_TIME [beforeEligibility]
    CheckEligibility --> RetainOnly: CHECK_TIME [alreadyScheduled]
    CheckEligibility --> Schedule: CHECK_TIME
    RetainOnly --> [*]
    Schedule --> [*]
```

### Controller status readback

[Machine source](../../services/bayn/src/execution/controller-status.ts)

```mermaid
stateDiagram-v2
    [*] --> Projecting
    Projecting --> Applied: COMMITTED
    Projecting --> Missing: READ_BACK [missing]
    Projecting --> Replayed: READ_BACK [exactReplay]
    Projecting --> Stale: READ_BACK [superseded]
    Projecting --> Conflict: READ_BACK
    Applied --> [*]
    Replayed --> [*]
    Stale --> [*]
    Missing --> [*]
    Conflict --> [*]
```

### Runtime health

[Machine source](../../services/bayn/src/runtime-state.ts)

```mermaid
stateDiagram-v2
    [*] --> STARTING
    STARTING --> READY: PROBE [noProbeFailures]
    STARTING --> DEGRADED: PROBE
    READY --> READY: PROBE [noProbeFailures]
    READY --> DEGRADED: PROBE
    READY --> READY: SERVE_READY [readinessEvidence]
    DEGRADED --> READY: PROBE [noProbeFailures]
    DEGRADED --> DEGRADED: PROBE
    FAILED --> [*]
```

### Capital readback projection

[Machine source](../../services/bayn/src/runtime-state.ts)

```mermaid
stateDiagram-v2
    [*] --> NotConfigured
    NotConfigured --> Pending: UNAVAILABLE
    NotConfigured --> Realized: VERIFIED
    Pending --> Pending: UNAVAILABLE
    Pending --> Realized: VERIFIED
    Realized --> Pending: UNAVAILABLE
    Realized --> Realized: VERIFIED
```

### Durable authority generation

[Machine source](../../services/bayn/src/execution/capital-grant-algebra.ts)

```mermaid
stateDiagram-v2
    [*] --> Uninitialized
    Uninitialized --> InitializeObserve: REGISTER_OBSERVE
    Observe --> ReplayObserve: REGISTER_OBSERVE [sameGeneration]
    Observe --> RotateObserve: REGISTER_OBSERVE
    Observe --> ActivateGrant: ACTIVATE_GRANT
    Execution --> MaximumConflict: REGISTER_OBSERVE [sameGeneration]
    Execution --> RotateObserve: REGISTER_OBSERVE
    Execution --> ReplayGrant: ACTIVATE_GRANT [sameGeneration]
    InitializeObserve --> [*]
    ReplayObserve --> [*]
    RotateObserve --> [*]
    MaximumConflict --> [*]
    ActivateGrant --> [*]
    ReplayGrant --> [*]
```

### Runtime authority driver

[Machine source](../../services/bayn/src/composition/generation-cycle.ts)

```mermaid
stateDiagram-v2
    [*] --> Rebinding
    ObserveHeld --> Rebinding: AUTHORITY_CHANGED
    ObserveHeld --> ObserveHeld: HOLD_CONFIRMED
    ObserveActive --> Rebinding: AUTHORITY_CHANGED
    ObserveActive --> Rearming: REARM
    ExecutionMutation --> Rebinding: RESTRICTED_OR_CHANGED
    ExecutionMutation --> ExecutionMutation: HELD
    ExecutionMutation --> ExecutionMutation: CONTINUE
    ExecutionCloseOnly --> SettlingTerminalGeneration: BEGIN_SETTLEMENT
    ExecutionCloseOnly --> Rebinding: AUTHORITY_CHANGED
    ExecutionCloseOnly --> ExecutionCloseOnly: HELD
    SettlingTerminalGeneration --> Rebinding: SETTLED_AND_ROLLED_OVER
    SettlingTerminalGeneration --> ExecutionCloseOnly: SETTLEMENT_WAITING
    SettlingTerminalGeneration --> ExecutionCloseOnly: HELD
    Rebinding --> Rearming: REARM
    Rebinding --> ObserveHeld: BOUND_OBSERVE_HELD
    Rebinding --> ObserveActive: BOUND_OBSERVE_ACTIVE
    Rebinding --> ExecutionMutation: BOUND_EXECUTION_MUTATION
    Rebinding --> ExecutionCloseOnly: BOUND_EXECUTION_CLOSE_ONLY
    Rebinding --> Rebinding: REBIND_FAILED
    Rearming --> ExecutionMutation: REARMED_EXECUTION_MUTATION
    Rearming --> ExecutionCloseOnly: DEFERRED_CLOSE_ONLY
    Rearming --> Rebinding: REARM_FAILED
```

### Broker connection

[Machine source](../../services/bayn/src/broker/connection.ts)

```mermaid
stateDiagram-v2
    [*] --> Unchecked
    Unchecked --> Unavailable: PROBE [unavailable]
    Unchecked --> AccountMismatch: PROBE [identityDrift]
    Unchecked --> PermissionDenied: PROBE [permissionDenied]
    Unchecked --> CashFeesPending: PROBE [cashFeesPending]
    Unchecked --> Usable: PROBE
    Usable --> Unavailable: PROBE [unavailable]
    Usable --> AccountMismatch: PROBE [identityDrift]
    Usable --> PermissionDenied: PROBE [permissionDenied]
    Usable --> CashFeesPending: PROBE [cashFeesPending]
    Usable --> Usable: PROBE
    Unavailable --> Unavailable: PROBE [unavailable]
    Unavailable --> AccountMismatch: PROBE [identityDrift]
    Unavailable --> PermissionDenied: PROBE [permissionDenied]
    Unavailable --> CashFeesPending: PROBE [cashFeesPending]
    Unavailable --> Usable: PROBE
    AccountMismatch --> Unavailable: PROBE [unavailable]
    AccountMismatch --> AccountMismatch: PROBE [identityDrift]
    AccountMismatch --> PermissionDenied: PROBE [permissionDenied]
    AccountMismatch --> CashFeesPending: PROBE [cashFeesPending]
    AccountMismatch --> Usable: PROBE
    PermissionDenied --> Unavailable: PROBE [unavailable]
    PermissionDenied --> AccountMismatch: PROBE [identityDrift]
    PermissionDenied --> PermissionDenied: PROBE [permissionDenied]
    PermissionDenied --> CashFeesPending: PROBE [cashFeesPending]
    PermissionDenied --> Usable: PROBE
    CashFeesPending --> Unavailable: PROBE [unavailable]
    CashFeesPending --> AccountMismatch: PROBE [identityDrift]
    CashFeesPending --> PermissionDenied: PROBE [permissionDenied]
    CashFeesPending --> CashFeesPending: PROBE [cashFeesPending]
    CashFeesPending --> Usable: PROBE
```

### Broker failure containment

[Machine source](../../services/bayn/src/reconciliation/broker-containment.ts)

```mermaid
stateDiagram-v2
    [*] --> Reconciling
    Reconciling --> PreserveAuthority: PASS_FAILED [interrupted]
    Reconciling --> PreserveAuthority: PASS_FAILED [retryableRead]
    Reconciling --> RestrictAuthority: PASS_FAILED
    PreserveAuthority --> [*]
    RestrictAuthority --> [*]
```

### Reconciliation pass

[Machine source](../../services/bayn/src/reconciliation/broker-reconciler-program.ts)

```mermaid
stateDiagram-v2
    [*] --> ReadingSnapshot
    ReadingSnapshot --> Persisting: SNAPSHOT_READ
    ReadingSnapshot --> Failed: FAILED
    Persisting --> CheckingRollover: COMMITTED
    Persisting --> RetryingPreCommitRollover: TRADING_DAY_CHANGED
    Persisting --> Failed: FAILED
    CheckingRollover --> Completed: SAME_DAY
    CheckingRollover --> RetryingPostCommitRollover: DAY_ROLLED_OVER
    CheckingRollover --> Failed: FAILED
    RetryingPreCommitRollover --> Completed: RETRY_SUCCEEDED
    RetryingPreCommitRollover --> Failed: FAILED
    RetryingPostCommitRollover --> Completed: RETRY_SUCCEEDED
    RetryingPostCommitRollover --> Completed: RETRY_TRADING_DAY_CHANGED
    RetryingPostCommitRollover --> Failed: FAILED
    Completed --> [*]
    Failed --> [*]
```

### Deployment activation

[Machine source](../../services/bayn/src/restate/restate-execution-controller.ts)

```mermaid
stateDiagram-v2
    [*] --> Preflighting
    Preflighting --> AwaitingBrokerReady: PREFLIGHT_DECIDED [validBounds] / recordPreflight
    Preflighting --> Failed: PREFLIGHT_DECIDED / recordFailure({"reason":"invalid-bounds"})
    Preflighting --> Failed: PREFLIGHT_FAILED / recordFailure({"reason":"preflight-failed"})
    AwaitingBrokerReady --> ApplyingTransition: BROKER_READY
    AwaitingBrokerReady --> CheckingPredecessor: BROKER_CYCLE_EXHAUSTED [hasRemainingBrokerCycles] / incrementBrokerCycle
    AwaitingBrokerReady --> Failed: BROKER_CYCLE_EXHAUSTED / recordFailure({"reason":"broker-readiness-exhausted"})
    AwaitingBrokerReady --> Failed: BROKER_OBSERVATION_FAILED / recordFailure({"reason":"broker-observation-invalid"})
    CheckingPredecessor --> Superseded: PREDECESSOR_CHECKED [concurrentSuccessorActivated]
    CheckingPredecessor --> Superseded: PREDECESSOR_CHECKED [predecessorChanged]
    CheckingPredecessor --> AwaitingBrokerReady: PREDECESSOR_CHECKED
    CheckingPredecessor --> Failed: PREDECESSOR_CHECK_FAILED / recordFailure({"reason":"preflight-failed"})
    ApplyingTransition --> PollingSuccessorPass: TRANSITION_APPLIED / resetPollAttempt
    ApplyingTransition --> Failed: TRANSITION_FAILED / recordFailure({"reason":"transition-failed"})
    PollingSuccessorPass --> Completed: PASS_POLLED [progressCompleted]
    PollingSuccessorPass --> Superseded: PASS_POLLED [progressSuperseded]
    PollingSuccessorPass --> Failed: PASS_POLLED [progressInactive] / recordFailure({"reason":"inactive"})
    PollingSuccessorPass --> Failed: PASS_POLLED [progressInconsistentSequence] / recordFailure({"reason":"inconsistent-sequence"})
    PollingSuccessorPass --> PollingSuccessorPass: PASS_POLLED [hasRemainingPollAttempts] / incrementPollAttempt
    PollingSuccessorPass --> Failed: PASS_POLLED / recordFailure({"reason":"pass-timeout"})
    Completed --> [*]
    Superseded --> [*]
    Failed --> [*]
```

### Controller tick retry

[Machine source](../../services/bayn/src/restate/restate-execution-controller.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Idle: ACTIVATE_FRESH / retireAll
    Idle --> Idle: ROTATE_FRESH / retireAll
    Idle --> Idle: DEACTIVATE / retireAll
    Idle --> RecoveryProbeArmed: ARM_RECOVERY_PROBE / armRecoveryProbe
    Idle --> Idle: TICK_DROPPED / recordNoop
    Idle --> Idle: TICK_FAILED [canRetryAttempt] / recordRetryAttempt
    Idle --> Idle: TICK_FAILED [isSourceCatchUp] / recordDropExhaustedProbe
    Idle --> Idle: TICK_FAILED / recordScheduleRecoveryWindow
    Idle --> DeadlineArmed: TICK_COMPLETED [hasNextDeadline] / completeWithDeadline
    Idle --> Idle: TICK_COMPLETED / retireAll
    DeadlineArmed --> Idle: ACTIVATE_FRESH / retireAll
    DeadlineArmed --> Idle: ROTATE_FRESH / retireAll
    DeadlineArmed --> Idle: DEACTIVATE / retireAll
    DeadlineArmed --> DeadlineAndRecoveryProbeArmed: ARM_RECOVERY_PROBE / armRecoveryProbe
    DeadlineArmed --> DeadlineArmed: TICK_DROPPED / recordNoop
    DeadlineArmed --> DeadlineArmed: TICK_FAILED [canRetryAttempt] / recordRetryAttempt
    DeadlineArmed --> DeadlineArmed: TICK_FAILED [isSourceCatchUp] / recordDropExhaustedProbe
    DeadlineArmed --> DeadlineArmed: TICK_FAILED / recordScheduleRecoveryWindow
    DeadlineArmed --> DeadlineArmed: TICK_COMPLETED [hasNextDeadline] / completeWithDeadline
    DeadlineArmed --> Idle: TICK_COMPLETED / retireAll
    RecoveryProbeArmed --> Idle: ACTIVATE_FRESH / retireAll
    RecoveryProbeArmed --> Idle: ROTATE_FRESH / retireAll
    RecoveryProbeArmed --> Idle: DEACTIVATE / retireAll
    RecoveryProbeArmed --> RecoveryProbeArmed: ARM_RECOVERY_PROBE / armRecoveryProbe
    RecoveryProbeArmed --> Idle: TICK_DROPPED [clearsRecoveryProbeOnDrop] / clearRecoveryProbe
    RecoveryProbeArmed --> RecoveryProbeArmed: TICK_DROPPED / recordNoop
    RecoveryProbeArmed --> RecoveryProbeArmed: TICK_FAILED [canRetryAttempt] / recordRetryAttempt
    RecoveryProbeArmed --> Idle: TICK_FAILED [exhaustedCatchUpClearsProbe] / dropExhaustedProbeAndClear
    RecoveryProbeArmed --> RecoveryProbeArmed: TICK_FAILED [isSourceCatchUp] / recordDropExhaustedProbe
    RecoveryProbeArmed --> Idle: TICK_FAILED [matchingRecoveryHash] / scheduleRecoveryWindowAndClear
    RecoveryProbeArmed --> RecoveryProbeArmed: TICK_FAILED / recordScheduleRecoveryWindow
    RecoveryProbeArmed --> DeadlineArmed: TICK_COMPLETED [hasNextDeadline] / completeWithDeadline
    RecoveryProbeArmed --> Idle: TICK_COMPLETED / retireAll
    DeadlineAndRecoveryProbeArmed --> Idle: ACTIVATE_FRESH / retireAll
    DeadlineAndRecoveryProbeArmed --> Idle: ROTATE_FRESH / retireAll
    DeadlineAndRecoveryProbeArmed --> Idle: DEACTIVATE / retireAll
    DeadlineAndRecoveryProbeArmed --> DeadlineAndRecoveryProbeArmed: ARM_RECOVERY_PROBE / armRecoveryProbe
    DeadlineAndRecoveryProbeArmed --> DeadlineArmed: TICK_DROPPED [clearsRecoveryProbeOnDrop] / clearRecoveryProbe
    DeadlineAndRecoveryProbeArmed --> DeadlineAndRecoveryProbeArmed: TICK_DROPPED / recordNoop
    DeadlineAndRecoveryProbeArmed --> DeadlineAndRecoveryProbeArmed: TICK_FAILED [canRetryAttempt] / recordRetryAttempt
    DeadlineAndRecoveryProbeArmed --> DeadlineArmed: TICK_FAILED [exhaustedCatchUpClearsProbe] / dropExhaustedProbeAndClear
    DeadlineAndRecoveryProbeArmed --> DeadlineAndRecoveryProbeArmed: TICK_FAILED [isSourceCatchUp] / recordDropExhaustedProbe
    DeadlineAndRecoveryProbeArmed --> DeadlineArmed: TICK_FAILED [matchingRecoveryHash] / scheduleRecoveryWindowAndClear
    DeadlineAndRecoveryProbeArmed --> DeadlineAndRecoveryProbeArmed: TICK_FAILED / recordScheduleRecoveryWindow
    DeadlineAndRecoveryProbeArmed --> DeadlineArmed: TICK_COMPLETED [hasNextDeadline] / completeWithDeadline
    DeadlineAndRecoveryProbeArmed --> Idle: TICK_COMPLETED / retireAll
```

### Broker observation owner

[Machine source](../../services/bayn/src/restate/restate-broker-observations.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> CaptureScheduled: RECONCILE / setPendingNotification
    Idle --> CaptureScheduled: FRESHNESS_DUE / clearNotifications
    Idle --> CaptureScheduled: MUTATION_REFRESH / clearNotifications
    Idle --> Capturing: START_ACTIVATE / resetQuotaRetries
    CaptureScheduled --> CaptureScheduled: RECONCILE [hasNoPendingNotification] / setPendingNotification
    CaptureScheduled --> CaptureScheduled: RECONCILE [isNewerPendingNotification] / recordDirtyNotification
    CaptureScheduled --> CaptureScheduled: RECONCILE
    CaptureScheduled --> CaptureScheduled: MUTATION_REFRESH
    CaptureScheduled --> CapturingWithDirtyRequeue: START_CAPTURE [hasDirtyNotification] / resetQuotaRetries
    CaptureScheduled --> Capturing: START_CAPTURE / resetQuotaRetries
    CaptureScheduled --> CapturingWithDirtyRequeue: START_ACTIVATE [hasDirtyNotification] / resetQuotaRetries
    CaptureScheduled --> Capturing: START_ACTIVATE / resetQuotaRetries
    Capturing --> CapturingWithDirtyRequeue: RECONCILE [isNewerPendingNotification] / recordDirtyNotification
    Capturing --> Capturing: RECONCILE
    Capturing --> Capturing: QUOTA_WAIT [canRetryQuotaWaitInline] / incrementQuotaWaitRetries
    Capturing --> QuotaBackoff: QUOTA_WAIT / resetQuotaRetries
    Capturing --> Idle: POLL_PUBLISHED / clearNotifications
    Capturing --> CaptureScheduled: POLL_UNAVAILABLE / resetQuotaRetries
    CapturingWithDirtyRequeue --> CapturingWithDirtyRequeue: RECONCILE [isNewerDirtyNotification] / recordDirtyNotification
    CapturingWithDirtyRequeue --> CapturingWithDirtyRequeue: RECONCILE
    CapturingWithDirtyRequeue --> CapturingWithDirtyRequeue: QUOTA_WAIT [canRetryQuotaWaitInline] / incrementQuotaWaitRetries
    CapturingWithDirtyRequeue --> QuotaBackoff: QUOTA_WAIT / resetQuotaRetries
    CapturingWithDirtyRequeue --> CaptureScheduled: POLL_PUBLISHED / promoteDirtyToPending
    CapturingWithDirtyRequeue --> CaptureScheduled: POLL_UNAVAILABLE / resetQuotaRetries
    QuotaBackoff --> QuotaBackoff: RECONCILE [hasNoPendingNotification] / setPendingNotification
    QuotaBackoff --> QuotaBackoff: RECONCILE [isNewerPendingNotification] / recordDirtyNotification
    QuotaBackoff --> QuotaBackoff: RECONCILE
    QuotaBackoff --> QuotaBackoff: MUTATION_REFRESH
    QuotaBackoff --> CapturingWithDirtyRequeue: START_CAPTURE [hasDirtyNotification] / resetQuotaRetries
    QuotaBackoff --> Capturing: START_CAPTURE / resetQuotaRetries
    QuotaBackoff --> CapturingWithDirtyRequeue: START_ACTIVATE [hasDirtyNotification] / resetQuotaRetries
    QuotaBackoff --> Capturing: START_ACTIVATE / resetQuotaRetries
```

### Market hint pacer

[Machine source](../../services/bayn/src/restate/restate-execution-server.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Sending: SEND_CONTROL / beginControlSend
    Idle --> Sending: SEND_DATA / beginDataSend
    Sending --> Sending: SEND_CONTROL / beginControlSend
    Sending --> Sending: SEND_DATA / beginDataSend
    Sending --> Sending: CONTROL_SUCCEEDED [staleGeneration]
    Sending --> Idle: CONTROL_SUCCEEDED / resetPacing
    Sending --> Sending: CONTROL_FAILED [staleGeneration]
    Sending --> Idle: CONTROL_FAILED / resetPacing
    Sending --> Sending: DATA_ACK [staleGeneration]
    Sending --> PacedWaiting: DATA_ACK [hasPaceDelay] / armPacingFromAck
    Sending --> Idle: DATA_ACK / resetPacing
    Sending --> Sending: DATA_FAILED [staleGeneration]
    Sending --> PacedWaiting: DATA_FAILED [isRetryableFailure] / armRetryBackoff
    Sending --> Idle: DATA_FAILED / resetPacing
    PacedWaiting --> Sending: SEND_CONTROL / beginControlSend
    PacedWaiting --> PacedWaiting: SEND_DATA [isPaced] / queuePendingEvent
    PacedWaiting --> Sending: SEND_DATA / beginDataSend
    PacedWaiting --> Sending: FLUSH_WAKE [canFlushNow] / beginFlushSend
    PacedWaiting --> PacedWaiting: FLUSH_WAKE
```

### Kafka market projection epoch

[Machine source](../../services/bayn/src/market-data/streaming/kafka.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Bootstrapping: START_EPOCH / resetEpoch
    Idle --> Closed: OWNER_CLOSE / clearCloseReason
    Bootstrapping --> Bootstrapping: BOOTSTRAP_DEADLINE_SET / recordBootstrapDeadline
    Bootstrapping --> CatchingUp: BOOTSTRAPPED
    Bootstrapping --> RotatingCapture: ROTATE_CAPTURE / markRotate
    Bootstrapping --> Invalidated: INVALIDATE / markFailure
    Bootstrapping --> Closed: OWNER_CLOSE / clearCloseReason
    CatchingUp --> Ready: CAUGHT_UP / clearBootstrapDeadline
    CatchingUp --> RotatingCapture: ROTATE_CAPTURE / markRotate
    CatchingUp --> Invalidated: INVALIDATE / markFailure
    CatchingUp --> Closed: OWNER_CLOSE / clearCloseReason
    Ready --> RotatingCapture: ROTATE_CAPTURE / markRotate
    Ready --> Invalidated: INVALIDATE / markFailure
    Ready --> Closed: OWNER_CLOSE / clearCloseReason
    RotatingCapture --> ClosingEpoch: CLOSE_EPOCH
    RotatingCapture --> Closed: OWNER_CLOSE / clearCloseReason
    Invalidated --> ClosingEpoch: CLOSE_EPOCH
    Invalidated --> Closed: OWNER_CLOSE / clearCloseReason
    ClosingEpoch --> Closed: EPOCH_CLOSED [isOwnerClosing] / clearCloseReason
    ClosingEpoch --> Idle: EPOCH_CLOSED [isRotating] / clearCloseReason
    ClosingEpoch --> BackoffRetry: EPOCH_CLOSED / clearCloseReason
    ClosingEpoch --> Closed: OWNER_CLOSE / clearCloseReason
    BackoffRetry --> Idle: RETRY_ELAPSED
    BackoffRetry --> Closed: OWNER_CLOSE / clearCloseReason
    Closed --> [*]
```

### Projection worker supervisor

[Machine source](../../services/bayn/src/market-data/streaming/worker.ts)

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> Ready: READY
    Starting --> TerminalFailed: WORKER_FAILED
    Starting --> Stopping: STOP
    Ready --> Restarting: WORKER_FAILED
    Ready --> Stopping: STOP
    Restarting --> Ready: READY
    Restarting --> Restarting: WORKER_FAILED
    Restarting --> Stopping: STOP
    Stopping --> Stopped: STOPPED
    Stopping --> Stopped: WORKER_FAILED
    Stopped --> [*]
    TerminalFailed --> [*]
```

### Worker IPC hint acknowledgement

[Machine source](../../services/bayn/src/market-data/streaming/market-projection-worker.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> AwaitingAck: SEND / recordPending
    AwaitingAck --> Idle: ACK [matchesPendingEvent] / clearPending
    AwaitingAck --> TimedOut: TIMEOUT / clearPending
    AwaitingAck --> Idle: RESET / clearPending
    TimedOut --> AwaitingAck: SEND / recordPending
    TimedOut --> Idle: RESET / clearPending
```

### Native arrival journal

[Machine source](../../services/bayn/src/market-data/streaming/native-arrival-journal.ts)

```mermaid
stateDiagram-v2
    [*] --> Recording
    Recording --> DrainingForClose: BEGIN_CLOSE
    Recording --> Incomplete: FAIL
    DrainingForClose --> Ending: DRAINED_FOR_END
    DrainingForClose --> Incomplete: FAIL
    Ending --> Stopped: END_CONFIRMED
    Ending --> Incomplete: FAIL
    Stopped --> [*]
    Incomplete --> [*]
```

### Broker quota budget

[Machine source](../../services/bayn/src/broker/alpaca/poll-budget.ts)

```mermaid
stateDiagram-v2
    [*] --> OpenWindow
    OpenWindow --> OpenWindow: BEGIN_CAPTURE / openFreshCapture
    OpenWindow --> CapturePaced: RESERVE / chargeRequest
    OpenWindow --> OpenWindow: OBSERVE [isStaleWindow]
    OpenWindow --> QuotaExhausted: OBSERVE [isObservationExhausted] / applyObservation
    OpenWindow --> CapturePaced: OBSERVE [isObservationPaced] / applyObservation
    OpenWindow --> OpenWindow: OBSERVE / applyObservation
    OpenWindow --> QuotaExhausted: EXTERNAL_BACKOFF [isExternalExhausted] / applyExternalBackoff
    CapturePaced --> OpenWindow: BEGIN_CAPTURE [isNextPollReached] / openFreshCapture
    CapturePaced --> CapturePaced: RESERVE / chargeRequest
    CapturePaced --> CapturePaced: OBSERVE [isStaleWindow]
    CapturePaced --> QuotaExhausted: OBSERVE [isObservationExhausted] / applyObservation
    CapturePaced --> CapturePaced: OBSERVE [isObservationPaced] / applyObservation
    CapturePaced --> OpenWindow: OBSERVE / applyObservation
    CapturePaced --> QuotaExhausted: EXTERNAL_BACKOFF [isExternalExhausted] / applyExternalBackoff
    QuotaExhausted --> OpenWindow: BEGIN_CAPTURE [isNextPollReached] / openFreshCapture
    QuotaExhausted --> CapturePaced: RESERVE [isQuotaResetReached] / reopenAfterQuotaReset
    QuotaExhausted --> QuotaExhausted: OBSERVE [isStaleWindow]
    QuotaExhausted --> QuotaExhausted: OBSERVE [isObservationExhausted] / applyObservation
    QuotaExhausted --> CapturePaced: OBSERVE [isObservationPaced] / applyObservation
    QuotaExhausted --> OpenWindow: OBSERVE / applyObservation
    QuotaExhausted --> QuotaExhausted: EXTERNAL_BACKOFF [isExternalExhausted] / applyExternalBackoff
```

### Snapshot history cache

[Machine source](../../services/bayn/src/broker/alpaca/snapshot-cache.ts)

```mermaid
stateDiagram-v2
    [*] --> Cold
    Cold --> CapturingFull: START_CAPTURE / clearVerifiedFees
    Warm --> Validating: START_CAPTURE [isGenerationContinuous]
    Warm --> CapturingFull: START_CAPTURE / clearVerifiedFees
    Warm --> Cold: RESET / clearVerifiedFees
    Validating --> CapturingIncremental: REUSE_VALIDATED
    Validating --> CapturingFull: HISTORY_CHANGED [isFeeVersionChanged] / clearVerifiedFees
    Validating --> CapturingFull: HISTORY_CHANGED
    Validating --> Cold: CAPTURE_FAILED / clearVerifiedFees
    CapturingFull --> CapturingFull: FEES_VERIFIED / markFeesVerified
    CapturingFull --> Warm: CAPTURE_SETTLED
    CapturingFull --> Cold: CAPTURE_FAILED / clearVerifiedFees
    CapturingIncremental --> CapturingIncremental: FEES_VERIFIED / markFeesVerified
    CapturingIncremental --> Warm: CAPTURE_SETTLED
    CapturingIncremental --> Cold: CAPTURE_FAILED / clearVerifiedFees
```

### Broker capture lifecycle

[Machine source](../../services/bayn/src/composition/broker-observation-runtime.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Claiming: BEGIN_CLAIM / clearPoolReset
    Claiming --> Pacing: CLAIM_RESERVED
    Claiming --> QuotaWait: CLAIM_QUOTA_WAIT
    Claiming --> Unavailable: CLAIM_UNAVAILABLE
    Pacing --> Capturing: PACE_READY
    Pacing --> FailingTicket: TICKET_EXPIRED / clearPoolReset
    Capturing --> Publishing: CAPTURE_SUCCEEDED
    Capturing --> FailingTicket: CAPTURE_FAILED [shouldResetPool] / markPoolReset
    Capturing --> FailingTicket: CAPTURE_FAILED / clearPoolReset
    Capturing --> ResettingPool: CAPTURE_ABORTED / markPoolReset
    Publishing --> Published: PUBLISH_SUCCEEDED
    Publishing --> FailingTicket: PUBLISH_INVALIDATED / markInvalidated
    Publishing --> FailingTicket: PUBLISH_FAILED / clearPoolReset
    FailingTicket --> Invalidated: TICKET_FAILED [isInvalidated]
    FailingTicket --> ResettingPool: TICKET_FAILED [needsPoolReset]
    FailingTicket --> Unavailable: TICKET_FAILED
    ResettingPool --> Unavailable: POOL_RESET_DONE
    ResettingPool --> Unavailable: POOL_RESET_TIMED_OUT
    Published --> [*]
    Invalidated --> [*]
    Unavailable --> [*]
    QuotaWait --> [*]
```

### Alpaca read attempt

[Machine source](../../services/bayn/src/broker/alpaca/http.ts)

```mermaid
stateDiagram-v2
    [*] --> PrimaryAttempt
    PrimaryAttempt --> PrimaryAttempt: RESPONSE [shouldRetryResponse] / incrementRetries
    PrimaryAttempt --> Succeeded: RESPONSE
    PrimaryAttempt --> IsolatedRetry: HEADER_STALL_SPLIT [canSplitStall] / recordStallSplit
    PrimaryAttempt --> Failed: HEADER_STALL_SPLIT
    PrimaryAttempt --> IsolatedRetry: TRANSPORT_ERROR [canRetryTransport] / incrementRetries
    PrimaryAttempt --> Failed: TRANSPORT_ERROR
    PrimaryAttempt --> Failed: DEADLINE_EXCEEDED
    IsolatedRetry --> IsolatedRetry: RESPONSE [shouldRetryResponse] / incrementRetries
    IsolatedRetry --> Succeeded: RESPONSE
    IsolatedRetry --> IsolatedRetry: HEADER_STALL_SPLIT [canSplitStall] / recordStallSplit
    IsolatedRetry --> Failed: HEADER_STALL_SPLIT
    IsolatedRetry --> IsolatedRetry: TRANSPORT_ERROR [canRetryTransport] / incrementRetries
    IsolatedRetry --> Failed: TRANSPORT_ERROR
    IsolatedRetry --> Failed: DEADLINE_EXCEEDED
    Succeeded --> [*]
    Failed --> [*]
```

### Alpaca HTTP pool health

[Machine source](../../services/bayn/src/broker/alpaca/http.ts)

```mermaid
stateDiagram-v2
    [*] --> PrimaryHealthy
    PrimaryHealthy --> IsolatedActive: ENSURE_ISOLATED
    PrimaryHealthy --> Closed: CLOSE
    IsolatedActive --> IsolatedActive: ISOLATED_SUCCEEDED
    IsolatedActive --> IsolatedPoisoned: ISOLATED_STALLED
    IsolatedActive --> Closed: CLOSE
    IsolatedPoisoned --> IsolatedActive: REBUILD_ISOLATED
    IsolatedPoisoned --> Closed: CLOSE
    Closed --> [*]
```

### Jev entry observation

[Machine source](../../services/bayn/src/jev/entry-observation-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Observing
    Observing --> DecisionReady: RESUMED_COMPLETED_BATCH / assignResumedCompleted
    Observing --> Expired: RESUMED_BATCH_EXPIRED / assignExpired
    Observing --> Expired: ADMISSION_WINDOW_EXPIRED / assignUnconsumedAdmissionExpired
    Observing --> NoEntry: NO_ELIGIBLE_CANDIDATE
    Observing --> BatchAdmitted: BATCH_ADMITTED / assignBatchAdmitted
    BatchAdmitted --> AwaitingDeferredProvider: DISPATCH_DEFERRED [isDeferredAdmission]
    BatchAdmitted --> Evaluating: DISPATCH_LOCAL_EVALUATION [isClaimedLocalAdmission]
    BatchAdmitted --> DecisionReady: USE_ALREADY_COMPLETED [isAlreadyCompletedAdmission]
    BatchAdmitted --> Expired: BATCH_EXPIRED / assignExpired
    AwaitingDeferredProvider --> DecisionReady: DEFERRED_RESULT_READY
    AwaitingDeferredProvider --> NoEntry: DEFERRED_RESULT_NO_ENTRY
    AwaitingDeferredProvider --> Expired: BATCH_EXPIRED / assignExpired
    Evaluating --> DecisionReady: EVALUATION_COMPLETED
    Evaluating --> NoEntry: EVALUATION_NO_ENTRY
    Evaluating --> Expired: BATCH_EXPIRED / assignExpired
    Expired --> Observing: START_FRESH_OBSERVATION [canRestartFreshObservation] / resetForFreshObservation
    Expired --> NoEntry: OBSERVATION_WINDOW_CLOSED
    DecisionReady --> [*]
    NoEntry --> [*]
```

### Jev position management

[Machine source](../../services/bayn/src/jev/entry-observation-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Holding
    Holding --> ExitRequired: PROTECTION_RELEASED / assignProtectionReleasedExit
    Holding --> ExitRequired: MAXIMUM_HOLD_DUE [isEventBrokerEvidenceFresh] / assignMaximumHoldExit
    Holding --> WaitingReconciliation: MAXIMUM_HOLD_DUE [isEventBrokerEvidenceStale] / assignMaximumHoldAwaitingReconciliation
    Holding --> EvaluatingExit: BEGIN_EXIT_EVALUATION / assignBeginExitEvaluation
    EvaluatingExit --> ExitRequired: MAXIMUM_HOLD_DUE [isEventBrokerEvidenceFresh] / assignMaximumHoldExit
    EvaluatingExit --> WaitingReconciliation: MAXIMUM_HOLD_DUE [isEventBrokerEvidenceStale] / assignMaximumHoldAwaitingReconciliation
    EvaluatingExit --> ExitRequired: PROTECTIVE_STOP_CROSSED / assignProtectiveStopExit
    EvaluatingExit --> ExitRequired: PROFIT_TARGET_CROSSED / assignProfitTargetExit
    EvaluatingExit --> ExitRequired: XENON_PHASE_CLOSE_DUE / assignXenonPhaseCloseExit
    EvaluatingExit --> ExitRequired: XENON_UNMATCHED_OPENING / assignUnmatchedOpeningExit
    EvaluatingExit --> ExitRequired: XENON_REBALANCE_TRIGGERED / assignXenonRebalanceExit
    EvaluatingExit --> ExitRequired: REGIME_FLIP_DETECTED [isFreshSnapshotForRegimeFlip] / assignRegimeFlipExit
    EvaluatingExit --> WaitingSnapshotStale: REGIME_FLIP_DETECTED [isStaleSnapshotForRegimeFlip] / assignSnapshotStale
    EvaluatingExit --> WaitingSnapshotStale: SNAPSHOT_STALE / assignSnapshotStale
    EvaluatingExit --> ExitRequired: POSITION_HELD [isHeldWhileMaximumHoldDueAndFreshBroker] / assignMaximumHoldExit
    EvaluatingExit --> WaitingReconciliation: POSITION_HELD [isHeldWhileMaximumHoldDueAndStaleBroker] / assignMaximumHoldAwaitingReconciliation
    EvaluatingExit --> Held: POSITION_HELD [isHeldBeforeMaximumHold]
    WaitingSnapshotStale --> ExitRequired: MAXIMUM_HOLD_DUE [isEventBrokerEvidenceFresh] / assignMaximumHoldExit
    WaitingSnapshotStale --> WaitingReconciliation: MAXIMUM_HOLD_DUE [isEventBrokerEvidenceStale] / assignMaximumHoldAwaitingReconciliation
    WaitingSnapshotStale --> ExitRequired: XENON_REBALANCE_TRIGGERED / assignXenonRebalanceExit
    WaitingSnapshotStale --> EvaluatingExit: SNAPSHOT_RECOVERED / assignSnapshotRecovered
    WaitingReconciliation --> ExitRequired: BROKER_RECONCILED / assignMaximumHoldExit
    Held --> [*]
    ExitRequired --> [*]
```

### Staged inference batch

[Machine source](../../services/bayn/src/jev/staged-inference-batch-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Stage1Running
    Stage1Running --> FlushingReady: READY_COMMIT_STARTED
    Stage1Running --> FlushingNonReady: STAGE1_DRAINED
    Stage1Running --> Aborted: BATCH_ABORTED
    FlushingReady --> Stage1Running: READY_COMMIT_FINISHED
    FlushingReady --> FlushingNonReady: STAGE1_DRAINED
    FlushingReady --> Aborted: BATCH_ABORTED
    FlushingNonReady --> FlushingNonReady: NON_READY_FLUSH_STARTED
    FlushingNonReady --> Completed: BATCH_COMPLETED
    FlushingNonReady --> Aborted: BATCH_ABORTED
    Completed --> [*]
    Aborted --> [*]
```

### Closing decision source

[Machine source](../../services/bayn/src/observe-composition/closing-decision-source-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Budgeting
    Budgeting --> ReadingArchive: BUDGET_COMPUTED
    ReadingArchive --> Planned: ARCHIVE_PLANNED
    ReadingArchive --> EvaluatingFallbackEligibility: ARCHIVE_AWAITING_DATA
    EvaluatingFallbackEligibility --> ReadingReconciledMark: FALLBACK_ELIGIBLE
    EvaluatingFallbackEligibility --> AwaitingMarketData: FALLBACK_INELIGIBLE
    ReadingReconciledMark --> Planned: FALLBACK_PLANNED
    ReadingReconciledMark --> AwaitingReconciliation: FALLBACK_AWAITING_RECONCILIATION
    ReadingReconciledMark --> AwaitingMarketData: FALLBACK_AWAITING_DATA
    Planned --> [*]
    AwaitingMarketData --> [*]
    AwaitingReconciliation --> [*]
```

### Xenon pre-open prewarm

[Machine source](../../services/bayn/src/observe-composition/xenon-prewarm-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> DeferredSettling: PRIOR_SESSION_SETTLING
    Idle --> WarmedUnverified: WARMED_BEFORE_WINDOW
    Idle --> VerifyingPreOpen: ENTER_PREOPEN_VERIFY
    Idle --> VerifiedForSession: VERIFIED_FOR_SESSION
    DeferredSettling --> WarmedUnverified: WARMED_BEFORE_WINDOW
    DeferredSettling --> VerifyingPreOpen: ENTER_PREOPEN_VERIFY
    DeferredSettling --> Idle: SESSION_ROLLED
    WarmedUnverified --> VerifyingPreOpen: ENTER_PREOPEN_VERIFY
    WarmedUnverified --> DegradedStaleAtOpen: VERIFY_FAILED_AT_OPEN
    WarmedUnverified --> Idle: SESSION_ROLLED
    VerifyingPreOpen --> VerifiedForSession: VERIFIED_FOR_SESSION
    VerifyingPreOpen --> DegradedStaleAtOpen: VERIFY_FAILED_AT_OPEN
    VerifyingPreOpen --> Idle: SESSION_ROLLED
    VerifiedForSession --> Idle: SESSION_ROLLED
    DegradedStaleAtOpen --> VerifiedForSession: VERIFIED_FOR_SESSION
    DegradedStaleAtOpen --> Idle: SESSION_ROLLED
```

### Restate inference evaluation

[Machine source](../../services/bayn/src/restate/inference-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> Executing
    Executing --> WaitingDeadline: STATUS_PENDING
    Executing --> Completed: STATUS_FINALIZED
    Executing --> FailedRetryable: PENDING_RETRY_EXHAUSTED
    Executing --> TerminalFailed: INVALID_DISPATCH
    WaitingDeadline --> Executing: DEADLINE_ELAPSED
    Completed --> [*]
    FailedRetryable --> [*]
    TerminalFailed --> [*]
```

### Restate inference watch

[Machine source](../../services/bayn/src/restate/inference-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> Watching
    Watching --> Dispatching: WORK_OBSERVED
    Watching --> Stopped: WATCH_INACTIVE
    Watching --> Recovering: WATCH_FAILED
    Dispatching --> Watching: DISPATCHED_AND_RESCHEDULED
    Recovering --> Watching: DISPATCHED_AND_RESCHEDULED
    Stopped --> [*]
```

### Xenon intraday session phase

[Machine source](../../services/bayn/src/strategy/xenon-intraday-core/session-phase-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> PreOpen
    PreOpen --> Bar0Pending: SESSION_STARTED
    Bar0Pending --> Bar0Scored: BAR0_SCORED
    Bar0Pending --> SessionClosed: SESSION_ENDED
    Bar0Scored --> OpeningF1Active: OPENING_F1_FIRED
    Bar0Scored --> OpeningF3W1aActive: OPENING_F3_W1A_FIRED
    Bar0Scored --> OpeningFlat: OPENING_FLAT
    Bar0Scored --> SessionClosed: SESSION_ENDED
    OpeningF1Active --> MiddayP2Completed: MIDDAY_P2_SINGLE_SHOT
    OpeningF1Active --> MiddayRollingReady: MIDDAY_ROLLING_CHECKPOINT
    OpeningF1Active --> SessionClosed: SESSION_ENDED
    OpeningF3W1aActive --> W1bSettled: W1B_EVALUATED
    OpeningF3W1aActive --> SessionClosed: SESSION_ENDED
    OpeningFlat --> W1bSettled: W1B_EVALUATED
    OpeningFlat --> MiddayP2Completed: MIDDAY_P2_SINGLE_SHOT
    OpeningFlat --> MiddayRollingReady: MIDDAY_ROLLING_CHECKPOINT
    OpeningFlat --> SessionClosed: SESSION_ENDED
    W1bSettled --> MiddayP2Completed: MIDDAY_P2_SINGLE_SHOT
    W1bSettled --> MiddayRollingReady: MIDDAY_ROLLING_CHECKPOINT
    W1bSettled --> SessionClosed: SESSION_ENDED
    MiddayRollingReady --> MiddayRollingReady: MIDDAY_ROLLING_CHECKPOINT
    MiddayRollingReady --> SessionClosed: SESSION_ENDED
    MiddayP2Completed --> SessionClosed: SESSION_ENDED
    SessionClosed --> Bar0Pending: SESSION_STARTED
```

### Valkey connection cache

[Machine source](../../services/bayn/src/valkey-cache-machine.ts)

```mermaid
stateDiagram-v2
    [*] --> Disconnected
    Disconnected --> Connecting: CONNECT_REQUESTED
    Connecting --> Ready: CONNECTED
    Connecting --> DegradedSocket: TRANSPORT_OR_WIRE_BROKEN
    Ready --> ExecutingCommand: COMMAND_STARTED
    Ready --> DegradedSocket: TRANSPORT_OR_WIRE_BROKEN
    ExecutingCommand --> AwaitingReplicaAck: WAIT_REPLICA_ACK
    ExecutingCommand --> Ready: COMMAND_SUCCEEDED
    ExecutingCommand --> DegradedSocket: TRANSPORT_OR_WIRE_BROKEN
    AwaitingReplicaAck --> Ready: COMMAND_SUCCEEDED
    AwaitingReplicaAck --> Ready: REPLICA_ACK_TIMEOUT_IDLE_WIRE
    AwaitingReplicaAck --> DegradedSocket: TRANSPORT_OR_WIRE_BROKEN
    DegradedSocket --> Disconnected: SOCKET_DESTROYED
```

### V4 shadow session

[Machine source](../../services/bayn/tools/multi-account-daily-sleeves/shadow-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> DiscoveringCalendar
    DiscoveringCalendar --> WaitingWarmup: WINDOW_SELECTED
    WaitingWarmup --> WarmingBaseline: WARMUP_DUE
    WaitingWarmup --> PostCloseAudit: CLOSE_REACHED
    WarmingBaseline --> WaitingMinute: BASELINE_WARMED
    WaitingMinute --> DrainingPendingCut: PENDING_CUT_FOUND
    WaitingMinute --> EvaluatingTick: TICK_DUE
    WaitingMinute --> PostCloseAudit: NO_MORE_TICKS
    WaitingMinute --> PostCloseAudit: CLOSE_REACHED
    DrainingPendingCut --> WaitingMinute: PENDING_CUT_SETTLED
    EvaluatingTick --> AwaitingForwardQuotes: TICK_PRODUCED_CUT
    EvaluatingTick --> PostCloseAudit: NO_MORE_TICKS
    AwaitingForwardQuotes --> WaitingMinute: PENDING_CUT_SETTLED
    PostCloseAudit --> DrainingPendingCut: PENDING_CUT_FOUND
    PostCloseAudit --> SessionSealed: AUDIT_COMPLETED
    SessionSealed --> WaitingWarmup: WINDOW_SELECTED
```

### V4 shadow ticket

[Machine source](../../services/bayn/tools/multi-account-daily-sleeves/shadow-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> PendingEntry
    PendingEntry --> OpenFilled: ENTRY_FILLED
    PendingEntry --> OpenAuditOnly: ENTRY_UNFILLED_AUDIT_ONLY
    OpenFilled --> ExitTriggeredAwaitingQuote: TRIGGER_EXIT
    OpenAuditOnly --> ExitTriggeredAwaitingQuote: TRIGGER_EXIT
    ExitTriggeredAwaitingQuote --> ExitTriggeredAwaitingQuote: TRIGGER_EXIT
    ExitTriggeredAwaitingQuote --> Closed: EXIT_SETTLED
    Closed --> [*]
```

### Intraday shadow session

[Machine source](../../services/bayn/tools/multi-account-daily-sleeves/shadow-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> DiscoveringCalendar
    DiscoveringCalendar --> PreOpenWarmup: WINDOW_SELECTED
    PreOpenWarmup --> IntradayTick: WARMED
    PreOpenWarmup --> PostCloseAudit: CLOSE_REACHED
    IntradayTick --> DrainingPendingCut: PENDING_CUT_FOUND
    IntradayTick --> PendingForwardSettlement: CUT_RECORDED
    IntradayTick --> PostCloseAudit: CLOSE_REACHED
    DrainingPendingCut --> IntradayTick: PENDING_SETTLED
    PendingForwardSettlement --> IntradayTick: PENDING_SETTLED
    PostCloseAudit --> DrainingPendingCut: PENDING_CUT_FOUND
    PostCloseAudit --> Sealed: AUDIT_COMPLETED
    Sealed --> PreOpenWarmup: WINDOW_SELECTED
```

### Scorecard refresh

[Machine source](../../services/bayn/tools/multi-account-daily-sleeves/shadow-machines.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Armed: ARM
    Armed --> Armed: SAME_SESSION_MANUAL_REBIND
    Armed --> Retrying: REFRESH_FAILED_RETRYABLE
    Armed --> Settled: REFRESH_SUCCEEDED
    Armed --> Exhausted: REFRESH_EXHAUSTED
    Armed --> Displaced: DISPLACED
    Retrying --> Retrying: SAME_SESSION_MANUAL_REBIND
    Retrying --> Retrying: REFRESH_FAILED_RETRYABLE
    Retrying --> Settled: REFRESH_SUCCEEDED
    Retrying --> Exhausted: REFRESH_EXHAUSTED
    Retrying --> Displaced: DISPLACED
    Settled --> [*]
    Exhausted --> Retrying: ARM
    Displaced --> [*]
```
