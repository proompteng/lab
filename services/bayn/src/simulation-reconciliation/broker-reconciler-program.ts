import { Cause, Effect, Exit } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { isBrokerObservationPending } from '../broker/alpaca/failures'
import type { BrokerReadShape, BrokerReconciliationCut } from '../broker/alpaca/model'
import type { ReconciliationPersistence } from '../db/execution-store/contract'
import type { WriterFenceService } from '../execution/writer-fence'
import { ReconciliationStatus } from '../execution/contracts'
import { createInternalSlot } from '../internal-brand'
import { withObservedSpan, withObservedStage } from '../telemetry'
import { accountTradingDate } from '../time'
import { containRuntimeFailure } from './broker-containment'
import { readReconciliationSnapshot } from './broker-history'
import { persistStableSnapshot } from './broker-persistence'
import {
  ReconciliationError,
  type ReconciliationPassError,
  type ReconciliationPassResult,
} from './broker-reconciler-model'

export interface ReconciliationDependencies {
  readonly read: BrokerReadShape
  readonly store: ReconciliationPersistence
  readonly fence: WriterFenceService
  readonly now: Effect.Effect<string, ReconciliationError>
}

type ReconciliationPassEvent =
  | { readonly type: 'SNAPSHOT_READ' }
  | { readonly type: 'COMMITTED' }
  | { readonly type: 'TRADING_DAY_CHANGED' }
  | { readonly type: 'SAME_DAY' }
  | { readonly type: 'DAY_ROLLED_OVER' }
  | { readonly type: 'RETRY_SUCCEEDED' }
  | { readonly type: 'RETRY_TRADING_DAY_CHANGED' }
  | { readonly type: 'FAILED' }

export const reconciliationPassMachine = setup({
  types: { events: {} as ReconciliationPassEvent },
}).createMachine({
  id: 'reconciliationPass',
  initial: 'ReadingSnapshot',
  states: {
    ReadingSnapshot: {
      on: {
        SNAPSHOT_READ: 'Persisting',
        FAILED: 'Failed',
      },
    },
    Persisting: {
      on: {
        COMMITTED: 'CheckingRollover',
        TRADING_DAY_CHANGED: 'RetryingPreCommitRollover',
        FAILED: 'Failed',
      },
    },
    CheckingRollover: {
      on: {
        SAME_DAY: 'Completed',
        DAY_ROLLED_OVER: 'RetryingPostCommitRollover',
        FAILED: 'Failed',
      },
    },
    RetryingPreCommitRollover: {
      on: {
        RETRY_SUCCEEDED: 'Completed',
        FAILED: 'Failed',
      },
    },
    RetryingPostCommitRollover: {
      on: {
        RETRY_SUCCEEDED: 'Completed',
        RETRY_TRADING_DAY_CHANGED: 'Completed',
        FAILED: 'Failed',
      },
    },
    Completed: { type: 'final' },
    Failed: { type: 'final' },
  },
})

const isTradingDayChanged = (error: ReconciliationPassError): boolean =>
  error instanceof ReconciliationError &&
  error.failure?._tag === 'Snapshot' &&
  error.failure.reason === 'TradingDayChanged'

const isTradingDayChangedCause = (cause: Cause.Cause<ReconciliationPassError>): boolean =>
  cause.reasons.length === 1 && Cause.isFailReason(cause.reasons[0]!) && isTradingDayChanged(cause.reasons[0]!.error)

const snapshotCoversTradingDate = (result: ReconciliationPassResult, checkedAt: string): boolean => {
  const tradingDate = accountTradingDate(checkedAt)
  return [
    result.brokerState.account.observedAt,
    result.brokerState.positionsObservedAt,
    result.brokerState.reconciliation.reconciledAt,
  ].every((at) => accountTradingDate(at) === tradingDate)
}

// Reconciliation results are also hashed into durable replay evidence.
const reconciliationCutSlot = createInternalSlot<BrokerReconciliationCut>('bayn.reconciliation.observationCut')
export const reconciliationObservationCut = (result: ReconciliationPassResult) => reconciliationCutSlot.get(result)

const runAttempt = (
  dependencies: ReconciliationDependencies,
  onSnapshotRead?: () => void,
): Effect.Effect<ReconciliationPassResult, ReconciliationPassError> =>
  readReconciliationSnapshot(dependencies.read, dependencies.now).pipe(
    withObservedStage('bayn.reconciliation.broker-snapshot', {
      dependency: 'broker',
      isPendingError: isBrokerObservationPending,
    }),
    Effect.tap(() => Effect.sync(() => onSnapshotRead?.())),
    Effect.flatMap(({ snapshot, complete, cut }) =>
      persistStableSnapshot(dependencies.store, snapshot, dependencies.now).pipe(
        withObservedStage('bayn.reconciliation.persist', { isPendingError: isBrokerObservationPending }),
        Effect.tap((result) =>
          result.report.reconciliation.status === ReconciliationStatus.Exact && result.report.metrics.accountingExact
            ? complete
            : Effect.void,
        ),
        Effect.map((result) =>
          cut === undefined
            ? result
            : Object.isExtensible(result)
              ? reconciliationCutSlot.attach(result, cut)
              : Object.freeze(reconciliationCutSlot.attach({ ...result }, cut)),
        ),
      ),
    ),
    Effect.withLogSpan('reconciliation'),
  )

export const runReconciliation = (
  dependencies: ReconciliationDependencies,
): Effect.Effect<ReconciliationPassResult, ReconciliationPassError> =>
  containRuntimeFailure(
    Effect.gen(function* () {
      let state = initialTransition(reconciliationPassMachine)[0]
      const transition = (event: ReconciliationPassEvent) => {
        state = getNextSnapshot(reconciliationPassMachine, state, event)
      }
      const first = yield* runAttempt(dependencies, () => transition({ type: 'SNAPSHOT_READ' })).pipe(Effect.exit)
      const freshDependencies: ReconciliationDependencies = {
        ...dependencies,
        read: dependencies.read.projection?.fresh ?? dependencies.read,
      }
      if (Exit.isFailure(first)) {
        if (state.matches('Persisting') && isTradingDayChangedCause(first.cause)) {
          transition({ type: 'TRADING_DAY_CHANGED' })
          yield* dependencies.read.projection?.invalidate ?? Effect.void
          const retry = yield* runAttempt(freshDependencies).pipe(Effect.exit)
          if (Exit.isSuccess(retry)) {
            transition({ type: 'RETRY_SUCCEEDED' })
            return retry.value
          }
          transition({ type: 'FAILED' })
          return yield* Effect.failCause(retry.cause)
        }
        transition({ type: 'FAILED' })
        return yield* Effect.failCause(first.cause)
      }
      transition({ type: 'COMMITTED' })
      const committed = first.value
      const checkedAt = yield* dependencies.now.pipe(Effect.exit)
      if (Exit.isFailure(checkedAt)) {
        transition({ type: 'FAILED' })
        return yield* Effect.failCause(checkedAt.cause)
      }
      if (snapshotCoversTradingDate(committed, checkedAt.value)) {
        transition({ type: 'SAME_DAY' })
        return committed
      }
      // The first reconciliation already committed cleanly before midnight crossed.
      // Refresh on the new trading day if possible, but never escalate a post-commit midnight
      // rollover into brokerContainmentMachine authority restriction.
      transition({ type: 'DAY_ROLLED_OVER' })
      yield* dependencies.read.projection?.invalidate ?? Effect.void
      const rolloverRetry = yield* runAttempt(freshDependencies).pipe(Effect.exit)
      if (Exit.isSuccess(rolloverRetry)) {
        transition({ type: 'RETRY_SUCCEEDED' })
        return rolloverRetry.value
      }
      if (isTradingDayChangedCause(rolloverRetry.cause)) {
        transition({ type: 'RETRY_TRADING_DAY_CHANGED' })
        yield* Effect.logInfo(
          'Post-commit midnight rollover refresh still observed previous trading day; retaining committed pass',
        ).pipe(
          Effect.annotateLogs({
            service: 'bayn',
            reconciliationId: committed.report.reconciliation.reconciliationId,
            committedReconciledAt: committed.brokerState.reconciliation.reconciledAt,
            checkedAt: checkedAt.value,
          }),
        )
        return committed
      }
      transition({ type: 'FAILED' })
      return yield* Effect.failCause(rolloverRetry.cause)
    }),
    dependencies.store,
    dependencies.fence,
    dependencies.now,
  ).pipe(withObservedSpan('bayn.reconciliation.run', { 'bayn.component': 'reconciliation' }))
