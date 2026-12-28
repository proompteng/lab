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

### Reconciliation preparation cache

[Machine source](../../services/bayn/src/observe-composition/recovery-driver.ts)

```mermaid
stateDiagram-v2
    [*] --> Empty
    Empty --> PreflightFresh: SEED_PREFLIGHT / storeCached
    Empty --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    Empty --> Empty: REFRESH_FAILED / clearCached
    Empty --> Empty: INVALIDATE / clearCached
    PreflightFresh --> ConfirmedFresh: CONSUME_PREFLIGHT [authorityMatches]
    PreflightFresh --> Empty: CONSUME_PREFLIGHT / clearCached
    PreflightFresh --> ConfirmedFresh: USE_FOR_PRICING
    PreflightFresh --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    PreflightFresh --> Empty: REFRESH_FAILED / clearCached
    PreflightFresh --> Empty: INVALIDATE / clearCached
    ConfirmedFresh --> ConfirmedFresh: REFRESH_SUCCEEDED / storeCached
    ConfirmedFresh --> Empty: REFRESH_FAILED / clearCached
    ConfirmedFresh --> Empty: INVALIDATE / clearCached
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
    Idle --> Idle: RETIRE_ALL / retireAll
    Idle --> RecoveryProbeArmed: ARM_RECOVERY_PROBE / armRecoveryProbe
    Idle --> Idle: TICK_DROPPED / recordNoop
    Idle --> Idle: TICK_FAILED [canRetryAttempt] / recordRetryAttempt
    Idle --> Idle: TICK_FAILED [isSourceCatchUp] / recordDropExhaustedProbe
    Idle --> Idle: TICK_FAILED / recordScheduleRecoveryWindow
    Idle --> DeadlineArmed: TICK_COMPLETED [hasNextDeadline] / completeWithDeadline
    Idle --> Idle: TICK_COMPLETED / retireAll
    DeadlineArmed --> Idle: RETIRE_ALL / retireAll
    DeadlineArmed --> DeadlineAndRecoveryProbeArmed: ARM_RECOVERY_PROBE / armRecoveryProbe
    DeadlineArmed --> DeadlineArmed: TICK_DROPPED / recordNoop
    DeadlineArmed --> DeadlineArmed: TICK_FAILED [canRetryAttempt] / recordRetryAttempt
    DeadlineArmed --> DeadlineArmed: TICK_FAILED [isSourceCatchUp] / recordDropExhaustedProbe
    DeadlineArmed --> DeadlineArmed: TICK_FAILED / recordScheduleRecoveryWindow
    DeadlineArmed --> DeadlineArmed: TICK_COMPLETED [hasNextDeadline] / completeWithDeadline
    DeadlineArmed --> Idle: TICK_COMPLETED / retireAll
    RecoveryProbeArmed --> Idle: RETIRE_ALL / retireAll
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
    DeadlineAndRecoveryProbeArmed --> Idle: RETIRE_ALL / retireAll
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
    CaptureScheduled --> CaptureScheduled: RECONCILE [isNewerPendingNotification] / setPendingNotification
    CaptureScheduled --> CaptureScheduled: RECONCILE
    CaptureScheduled --> CaptureScheduled: MUTATION_REFRESH / clearNotifications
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
    QuotaBackoff --> QuotaBackoff: RECONCILE [isNewerPendingNotification] / setPendingNotification
    QuotaBackoff --> QuotaBackoff: RECONCILE
    QuotaBackoff --> QuotaBackoff: MUTATION_REFRESH / clearNotifications
    QuotaBackoff --> CapturingWithDirtyRequeue: START_CAPTURE [hasDirtyNotification] / resetQuotaRetries
    QuotaBackoff --> Capturing: START_CAPTURE / resetQuotaRetries
    QuotaBackoff --> CapturingWithDirtyRequeue: START_ACTIVATE [hasDirtyNotification] / resetQuotaRetries
    QuotaBackoff --> Capturing: START_ACTIVATE / resetQuotaRetries
```

### Market hint delivery

[Machine source](../../services/bayn/src/market-data/streaming/readiness.ts)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Queued: ENQUEUE / enqueueHint
    Queued --> Queued: ENQUEUE / enqueueHint
    Queued --> Delivering: TAKE_NEXT / takeNext
    Delivering --> Delivering: ENQUEUE / enqueueHint
    Delivering --> Queued: DELIVERY_SUCCEEDED [hasQueued] / clearActiveKeepQueued
    Delivering --> Idle: DELIVERY_SUCCEEDED / clearAll
    Delivering --> Queued: DELIVERY_FAILED [abandonToQueued] / clearActiveKeepQueued
    Delivering --> Idle: DELIVERY_FAILED [abandonToIdle] / clearAll
    Delivering --> WaitingRetry: DELIVERY_FAILED
    Delivering --> Queued: INTERRUPTED [hasQueued] / clearActiveKeepQueued
    Delivering --> Idle: INTERRUPTED / clearAll
    WaitingRetry --> Queued: ENQUEUE [activeIsData] / preemptWithQueued
    WaitingRetry --> WaitingRetry: ENQUEUE / enqueueHint
    WaitingRetry --> Delivering: RETRY_ELAPSED / advanceRetry
    WaitingRetry --> Queued: INTERRUPTED [hasQueued] / clearActiveKeepQueued
    WaitingRetry --> Idle: INTERRUPTED / clearAll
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
