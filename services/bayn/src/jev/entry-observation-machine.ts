import { assign, initialTransition, setup, transition } from 'xstate'

export type JevBatchAdmissionKind = 'DeferredToDurableWorker' | 'ClaimedForLocalEvaluation' | 'AlreadyCompleted'

export type JevEntryExpirationReason = 'AdmissionWindowExpired' | 'BatchValidityExpired' | 'ResumedBatchMismatch'

export interface JevEntryObservationContext {
  readonly admissionKind: JevBatchAdmissionKind | null
  readonly batchConsumed: boolean
  readonly expiredReason: JevEntryExpirationReason | null
}

export type JevEntryObservationEvent =
  | { readonly type: 'RESUMED_COMPLETED_BATCH' }
  | {
      readonly type: 'RESUMED_BATCH_EXPIRED'
      readonly batchConsumed: boolean
      readonly reason: JevEntryExpirationReason
    }
  | { readonly type: 'ADMISSION_WINDOW_EXPIRED' }
  | { readonly type: 'NO_ELIGIBLE_CANDIDATE' }
  | { readonly type: 'BATCH_ADMITTED'; readonly admissionKind: JevBatchAdmissionKind }
  | { readonly type: 'DISPATCH_DEFERRED' }
  | { readonly type: 'DISPATCH_LOCAL_EVALUATION' }
  | { readonly type: 'USE_ALREADY_COMPLETED' }
  | { readonly type: 'DEFERRED_RESULT_READY' }
  | { readonly type: 'DEFERRED_RESULT_NO_ENTRY' }
  | { readonly type: 'EVALUATION_COMPLETED' }
  | { readonly type: 'EVALUATION_NO_ENTRY' }
  | {
      readonly type: 'BATCH_EXPIRED'
      readonly batchConsumed: boolean
      readonly reason: JevEntryExpirationReason
    }
  | { readonly type: 'START_FRESH_OBSERVATION'; readonly windowOpen: boolean }
  | { readonly type: 'OBSERVATION_WINDOW_CLOSED' }

const initialEntryContext: JevEntryObservationContext = {
  admissionKind: null,
  batchConsumed: false,
  expiredReason: null,
}

/**
 * Pure XState v5 machine (#20a) modeling Jev entry observation & batch admission lifecycle:
 * - Enforces discriminated batch admission (`DeferredToDurableWorker` | `ClaimedForLocalEvaluation` | `AlreadyCompleted`).
 * - Allows unconsumed expired batches (`batchConsumed === false`) to cleanly restart observation when a window is open,
 *   preventing infinite `InferenceExpired` retry wedges, while refusing restarts for already-consumed batches.
 */
export const jevEntryObservationMachine = setup({
  types: {
    context: {} as JevEntryObservationContext,
    events: {} as JevEntryObservationEvent,
  },
  guards: {
    isDeferredAdmission: ({ context }) => context.admissionKind === 'DeferredToDurableWorker',
    isClaimedLocalAdmission: ({ context }) => context.admissionKind === 'ClaimedForLocalEvaluation',
    isAlreadyCompletedAdmission: ({ context }) => context.admissionKind === 'AlreadyCompleted',
    canRestartFreshObservation: ({ context, event }) =>
      event.type === 'START_FRESH_OBSERVATION' && !context.batchConsumed && event.windowOpen,
  },
  actions: {
    assignBatchAdmitted: assign(({ event }) =>
      event.type === 'BATCH_ADMITTED'
        ? {
            admissionKind: event.admissionKind,
            batchConsumed: event.admissionKind === 'AlreadyCompleted',
            expiredReason: null,
          }
        : {},
    ),
    assignResumedCompleted: assign({
      admissionKind: 'AlreadyCompleted',
      batchConsumed: true,
      expiredReason: null,
    }),
    assignUnconsumedAdmissionExpired: assign({
      batchConsumed: false,
      expiredReason: 'AdmissionWindowExpired',
    }),
    assignExpired: assign(({ event }) =>
      event.type === 'BATCH_EXPIRED' || event.type === 'RESUMED_BATCH_EXPIRED'
        ? {
            batchConsumed: event.batchConsumed,
            expiredReason: event.reason,
          }
        : {},
    ),
    resetForFreshObservation: assign({
      admissionKind: null,
      batchConsumed: false,
      expiredReason: null,
    }),
  },
}).createMachine({
  id: 'bayn.jevEntryObservation',
  initial: 'Observing',
  context: initialEntryContext,
  states: {
    Observing: {
      on: {
        RESUMED_COMPLETED_BATCH: { target: 'DecisionReady', actions: 'assignResumedCompleted' },
        RESUMED_BATCH_EXPIRED: { target: 'Expired', actions: 'assignExpired' },
        ADMISSION_WINDOW_EXPIRED: { target: 'Expired', actions: 'assignUnconsumedAdmissionExpired' },
        NO_ELIGIBLE_CANDIDATE: { target: 'NoEntry' },
        BATCH_ADMITTED: { target: 'BatchAdmitted', actions: 'assignBatchAdmitted' },
      },
    },
    BatchAdmitted: {
      on: {
        DISPATCH_DEFERRED: { target: 'AwaitingDeferredProvider', guard: 'isDeferredAdmission' },
        DISPATCH_LOCAL_EVALUATION: { target: 'Evaluating', guard: 'isClaimedLocalAdmission' },
        USE_ALREADY_COMPLETED: { target: 'DecisionReady', guard: 'isAlreadyCompletedAdmission' },
        BATCH_EXPIRED: { target: 'Expired', actions: 'assignExpired' },
      },
    },
    AwaitingDeferredProvider: {
      on: {
        DEFERRED_RESULT_READY: { target: 'DecisionReady' },
        DEFERRED_RESULT_NO_ENTRY: { target: 'NoEntry' },
        BATCH_EXPIRED: { target: 'Expired', actions: 'assignExpired' },
      },
    },
    Evaluating: {
      on: {
        EVALUATION_COMPLETED: { target: 'DecisionReady' },
        EVALUATION_NO_ENTRY: { target: 'NoEntry' },
        BATCH_EXPIRED: { target: 'Expired', actions: 'assignExpired' },
      },
    },
    Expired: {
      on: {
        START_FRESH_OBSERVATION: {
          target: 'Observing',
          guard: 'canRestartFreshObservation',
          actions: 'resetForFreshObservation',
        },
        OBSERVATION_WINDOW_CLOSED: { target: 'NoEntry' },
      },
    },
    DecisionReady: {
      type: 'final',
    },
    NoEntry: {
      type: 'final',
    },
  },
})

export type JevEntryObservationSnapshot = ReturnType<typeof jevEntryObservationMachine.getInitialSnapshot>

export const startJevEntryObservation = (): JevEntryObservationSnapshot =>
  initialTransition(jevEntryObservationMachine)[0]

export const stepJevEntryObservation = (
  snapshot: JevEntryObservationSnapshot,
  event: JevEntryObservationEvent,
): JevEntryObservationSnapshot => transition(jevEntryObservationMachine, snapshot, event)[0]

export type JevPositionExitReason =
  | 'PROFIT_TARGET'
  | 'MAXIMUM_HOLD'
  | 'PROTECTIVE_STOP'
  | 'PROTECTION_RELEASED'
  | 'OPPOSITE_BAND_EXIT'
  | 'REGIME_FLIP_EXIT'
  | 'F3_W1B_DROP'
  | 'XENON_UNMATCHED_OPENING'
  | 'P2_EXIT'

export interface JevPositionManagementContext {
  readonly exitReason: JevPositionExitReason | null
  readonly maximumHoldDue: boolean
  readonly snapshotStale: boolean
  readonly brokerEvidenceFresh: boolean
}

export type JevPositionManagementEvent =
  | { readonly type: 'PROTECTION_RELEASED' }
  | { readonly type: 'MAXIMUM_HOLD_DUE'; readonly brokerEvidenceFresh: boolean }
  | { readonly type: 'BEGIN_EXIT_EVALUATION' }
  | { readonly type: 'PROTECTIVE_STOP_CROSSED' }
  | { readonly type: 'PROFIT_TARGET_CROSSED' }
  | { readonly type: 'XENON_PHASE_CLOSE_DUE' }
  | { readonly type: 'XENON_UNMATCHED_OPENING' }
  | { readonly type: 'XENON_REBALANCE_TRIGGERED' }
  | { readonly type: 'REGIME_FLIP_DETECTED'; readonly snapshotStale: boolean }
  | { readonly type: 'SNAPSHOT_STALE' }
  | { readonly type: 'SNAPSHOT_RECOVERED' }
  | { readonly type: 'POSITION_HELD'; readonly maximumHoldDue: boolean; readonly brokerEvidenceFresh: boolean }
  | { readonly type: 'BROKER_RECONCILED' }

const initialPositionContext: JevPositionManagementContext = {
  exitReason: null,
  maximumHoldDue: false,
  snapshotStale: false,
  brokerEvidenceFresh: true,
}

/**
 * Pure XState v5 machine (#20b) modeling active Jev position management:
 * - `MaximumHold` deadline ALWAYS preempts `SnapshotStale` and NEVER downgrades to `Held` or `WaitingSnapshotStale`.
 * - `RegimeFlipExit` is NEVER emitted when the snapshot is stale/unavailable (routes to `WaitingSnapshotStale` unless `MaximumHold` is due).
 */
export const jevPositionManagementMachine = setup({
  types: {
    context: {} as JevPositionManagementContext,
    events: {} as JevPositionManagementEvent,
  },
  guards: {
    isEventBrokerEvidenceFresh: ({ event }) => event.type === 'MAXIMUM_HOLD_DUE' && event.brokerEvidenceFresh,
    isEventBrokerEvidenceStale: ({ event }) => event.type === 'MAXIMUM_HOLD_DUE' && !event.brokerEvidenceFresh,
    isFreshSnapshotForRegimeFlip: ({ context, event }) =>
      event.type === 'REGIME_FLIP_DETECTED' && !context.snapshotStale && !event.snapshotStale,
    isStaleSnapshotForRegimeFlip: ({ context, event }) =>
      event.type === 'REGIME_FLIP_DETECTED' && (context.snapshotStale || event.snapshotStale),
    isHeldWhileMaximumHoldDueAndFreshBroker: ({ context, event }) =>
      event.type === 'POSITION_HELD' && (context.maximumHoldDue || event.maximumHoldDue) && event.brokerEvidenceFresh,
    isHeldWhileMaximumHoldDueAndStaleBroker: ({ context, event }) =>
      event.type === 'POSITION_HELD' && (context.maximumHoldDue || event.maximumHoldDue) && !event.brokerEvidenceFresh,
    isHeldBeforeMaximumHold: ({ context, event }) =>
      event.type === 'POSITION_HELD' && !context.maximumHoldDue && !event.maximumHoldDue,
  },
  actions: {
    assignProtectionReleasedExit: assign({
      exitReason: 'PROTECTION_RELEASED',
    }),
    assignMaximumHoldExit: assign({
      exitReason: 'MAXIMUM_HOLD',
      maximumHoldDue: true,
      brokerEvidenceFresh: true,
    }),
    assignMaximumHoldAwaitingReconciliation: assign({
      exitReason: null,
      maximumHoldDue: true,
      brokerEvidenceFresh: false,
    }),
    assignBeginExitEvaluation: assign({
      exitReason: null,
      maximumHoldDue: false,
      snapshotStale: false,
      brokerEvidenceFresh: true,
    }),
    assignProtectiveStopExit: assign({
      exitReason: 'PROTECTIVE_STOP',
    }),
    assignProfitTargetExit: assign({
      exitReason: 'PROFIT_TARGET',
    }),
    assignXenonPhaseCloseExit: assign({
      exitReason: 'P2_EXIT',
    }),
    assignUnmatchedOpeningExit: assign({
      exitReason: 'XENON_UNMATCHED_OPENING',
    }),
    assignXenonRebalanceExit: assign({
      exitReason: 'F3_W1B_DROP',
    }),
    assignRegimeFlipExit: assign({
      exitReason: 'REGIME_FLIP_EXIT',
    }),
    assignSnapshotStale: assign({
      exitReason: null,
      snapshotStale: true,
    }),
    assignSnapshotRecovered: assign({
      snapshotStale: false,
    }),
  },
}).createMachine({
  id: 'bayn.jevPositionManagement',
  initial: 'Holding',
  context: initialPositionContext,
  states: {
    Holding: {
      on: {
        PROTECTION_RELEASED: { target: 'ExitRequired', actions: 'assignProtectionReleasedExit' },
        MAXIMUM_HOLD_DUE: [
          { target: 'ExitRequired', guard: 'isEventBrokerEvidenceFresh', actions: 'assignMaximumHoldExit' },
          {
            target: 'WaitingReconciliation',
            guard: 'isEventBrokerEvidenceStale',
            actions: 'assignMaximumHoldAwaitingReconciliation',
          },
        ],
        BEGIN_EXIT_EVALUATION: { target: 'EvaluatingExit', actions: 'assignBeginExitEvaluation' },
      },
    },
    EvaluatingExit: {
      on: {
        MAXIMUM_HOLD_DUE: [
          { target: 'ExitRequired', guard: 'isEventBrokerEvidenceFresh', actions: 'assignMaximumHoldExit' },
          {
            target: 'WaitingReconciliation',
            guard: 'isEventBrokerEvidenceStale',
            actions: 'assignMaximumHoldAwaitingReconciliation',
          },
        ],
        PROTECTIVE_STOP_CROSSED: { target: 'ExitRequired', actions: 'assignProtectiveStopExit' },
        PROFIT_TARGET_CROSSED: { target: 'ExitRequired', actions: 'assignProfitTargetExit' },
        XENON_PHASE_CLOSE_DUE: { target: 'ExitRequired', actions: 'assignXenonPhaseCloseExit' },
        XENON_UNMATCHED_OPENING: { target: 'ExitRequired', actions: 'assignUnmatchedOpeningExit' },
        XENON_REBALANCE_TRIGGERED: { target: 'ExitRequired', actions: 'assignXenonRebalanceExit' },
        REGIME_FLIP_DETECTED: [
          { target: 'ExitRequired', guard: 'isFreshSnapshotForRegimeFlip', actions: 'assignRegimeFlipExit' },
          { target: 'WaitingSnapshotStale', guard: 'isStaleSnapshotForRegimeFlip', actions: 'assignSnapshotStale' },
        ],
        SNAPSHOT_STALE: { target: 'WaitingSnapshotStale', actions: 'assignSnapshotStale' },
        POSITION_HELD: [
          {
            target: 'ExitRequired',
            guard: 'isHeldWhileMaximumHoldDueAndFreshBroker',
            actions: 'assignMaximumHoldExit',
          },
          {
            target: 'WaitingReconciliation',
            guard: 'isHeldWhileMaximumHoldDueAndStaleBroker',
            actions: 'assignMaximumHoldAwaitingReconciliation',
          },
          { target: 'Held', guard: 'isHeldBeforeMaximumHold' },
        ],
      },
    },
    WaitingSnapshotStale: {
      on: {
        MAXIMUM_HOLD_DUE: [
          { target: 'ExitRequired', guard: 'isEventBrokerEvidenceFresh', actions: 'assignMaximumHoldExit' },
          {
            target: 'WaitingReconciliation',
            guard: 'isEventBrokerEvidenceStale',
            actions: 'assignMaximumHoldAwaitingReconciliation',
          },
        ],
        XENON_REBALANCE_TRIGGERED: { target: 'ExitRequired', actions: 'assignXenonRebalanceExit' },
        SNAPSHOT_RECOVERED: { target: 'EvaluatingExit', actions: 'assignSnapshotRecovered' },
      },
    },
    WaitingReconciliation: {
      on: {
        BROKER_RECONCILED: { target: 'ExitRequired', actions: 'assignMaximumHoldExit' },
      },
    },
    Held: {
      type: 'final',
    },
    ExitRequired: {
      type: 'final',
    },
  },
})

export type JevPositionManagementSnapshot = ReturnType<typeof jevPositionManagementMachine.getInitialSnapshot>

export const startJevPositionManagement = (): JevPositionManagementSnapshot =>
  initialTransition(jevPositionManagementMachine)[0]

export const stepJevPositionManagement = (
  snapshot: JevPositionManagementSnapshot,
  event: JevPositionManagementEvent,
): JevPositionManagementSnapshot => transition(jevPositionManagementMachine, snapshot, event)[0]
