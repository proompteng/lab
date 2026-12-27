import type { ReplayOpeningEquity } from '../risk-valuation-query'
import { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'
import { postgresWallClock, type DatabaseClock } from '../clock'
import { isBrokerObservationPending } from '../../broker/alpaca/failures'

import { WriterFence, WriterFenceError, type WriterFenceService } from '../../execution/writer-fence'
import { Journal } from '../../ledger'
import { makeReconciliation, restrictAuthority, ReconciliationStoreError } from '../reconciliation'
import { withObservedStage } from '../../telemetry'
import { makeAccountingInterpreter } from './accounting'
import { makeAuthorityPostgres } from './authority-shared'
import { makeBrokerEventInterpreter } from './broker-events'
import type { ExecutionPersistence, ExecutionStoreError, ExecutionStoreRuntimeConfig } from './contract'
import { executionStoreError, runExecutionOperation } from './errors'
import { makeObserveAuthorityInterpreter } from './observe-authority'
import { makeCapitalGrantInterpreter } from './capital-grant'
import { decodeAuthorityRestriction } from '../../execution/store-rows'
import { makeValuationInterpreter } from './valuation'

const fenceAuthorityMutation = <A>(
  effect: Effect.Effect<A, ExecutionStoreError>,
  writerFence: WriterFenceService,
): Effect.Effect<A, ExecutionStoreError> =>
  writerFence.transaction(effect).pipe(
    Effect.mapError((cause) =>
      cause instanceof WriterFenceError
        ? executionStoreError({
            operation: 'authority',
            failure: 'query',
            message: 'authority mutation could not acquire the PostgreSQL writer fence',
            cause,
          })
        : cause,
    ),
  )

export const makeExecutionPersistence = (
  config: ExecutionStoreRuntimeConfig,
  clock?: DatabaseClock,
  replayOpening?: ReplayOpeningEquity,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const time = clock ?? postgresWallClock(sql)
    const journal = yield* Journal
    const writerFence = yield* WriterFence
    const events = makeBrokerEventInterpreter(sql, writerFence)
    const accounting = makeAccountingInterpreter(sql, journal, config, events, writerFence)
    const valuation = makeValuationInterpreter(sql, writerFence)
    const reconciliation = makeReconciliation(sql, journal, config, writerFence, time, replayOpening)
    const authorityPostgres = makeAuthorityPostgres(sql, time)
    const observeAuthority = makeObserveAuthorityInterpreter(sql, authorityPostgres, config.execution.brokerIdentity)
    const capitalGrant = makeCapitalGrantInterpreter(sql, authorityPostgres, config, writerFence)

    return {
      events,
      accounting,
      valuation,
      reconciliation: {
        retainCashReporting: (snapshot) =>
          runExecutionOperation('reconciliation', reconciliation.retainCashReporting(snapshot)),
        bindings: (accountId) => runExecutionOperation('bindings', reconciliation.bindings(accountId)),
        reconcile: (accountId, snapshot) =>
          reconciliation.reconcile(accountId, snapshot).pipe(
            Effect.mapError((cause) =>
              cause instanceof ReconciliationStoreError
                ? executionStoreError({
                    operation: 'reconciliation',
                    failure: cause.failure === 'preparation-contention' ? 'query' : cause.failure,
                    message: 'execution reconciliation operation failed',
                    cause,
                  })
                : cause,
            ),
            withObservedStage('bayn.execution-store.operation', {
              dependency: 'postgresql',
              operation: 'reconciliation',
              isPendingError: isBrokerObservationPending,
            }),
          ),
      },
      authorityGeneration: {
        ensureAuthorityGeneration: (input) =>
          fenceAuthorityMutation(observeAuthority.ensureAuthorityGeneration(input), writerFence),
        readOrInitializeObserveAuthority: (input) =>
          fenceAuthorityMutation(observeAuthority.readOrInitializeObserveAuthority(input), writerFence),
        readAuthorityState: observeAuthority.readAuthorityState,
        readResearchAuthorityGeneration: observeAuthority.readResearchAuthorityGeneration,
        readAuthorityGenerationLineage: observeAuthority.readAuthorityGenerationLineage,
      },
      capitalGrantLifecycle: {
        activateResearchCapitalGrant: capitalGrant.activateResearchCapitalGrant,
      },
      authorityRestriction: {
        restrictAuthority: (reason, updatedAt) =>
          fenceAuthorityMutation(
            runExecutionOperation(
              'authority',
              decodeAuthorityRestriction({ reason, updatedAt }).pipe(
                Effect.flatMap((input) => restrictAuthority(sql, input.reason, input.updatedAt)),
              ),
            ),
            writerFence,
          ),
      },
    } satisfies ExecutionPersistence
  })
