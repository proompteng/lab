import { PgClient } from '@effect/sql-pg'
import { Effect, Option, Schema } from 'effect'

import { cashFeesPending, type BrokerReadError } from '../broker/alpaca/failures'
import type { RuntimeConfig } from '../config/model'
import { DiscrepancyKind } from '../execution/contracts'
import { retryWriterAcquisition, type WriterFenceService } from '../execution/writer-fence'
import type { JournalService } from '../ledger'
import {
  MAX_ACCOUNT_CACHE_ENTRIES,
  createBoundedLruMap,
  type ReconciliationTableFingerprints,
} from '../reconciliation/cache'
import { withObservedStage } from '../telemetry'
import { retainAccountCashReporting } from './account-baseline'
import { postBrokerFeePlans, prepareFeeActivitiesTracked } from './broker-fees'
import { postCashSettlements, prepareCashSettlementsTracked } from './cash-settlements'
import { postgresWallClock, type DatabaseClock } from './clock'
import { prepareObservedCashFeesTracked, prepareObservedCoinFeesTracked } from './fee-accruals'
import { readPendingPostedCashFeeCount } from './fee-posting'
import { readIntentBindings } from './intent-bindings'
import { makeAccountingPhaseReader } from './reconciliation/accounting-phase'
import { makeComparisonPhaseReader } from './reconciliation/comparison-phase'
import { openingCashFromFingerprints, readReconciliationFingerprints } from './reconciliation/fingerprints'
import { readReconciliationRiskContext } from './reconciliation/risk-context'
import { readSessionProtectiveStopIntentIds } from './reconciliation/stop-cooldown'
import {
  ReconciliationStoreError,
  runStore,
  storeError,
  type AccountReconciliationCache,
  type BrokerSnapshot,
  type ReconciledBrokerSnapshot,
  type ReconciliationFinalization,
  type ReconciliationIngestion,
} from './reconciliation/types'
import { verifyPositionSource, writeReconciliationPhase } from './reconciliation/write-phase'
import type { ReplayOpeningEquity } from './risk-valuation-query'

export { readAccountingHistory } from './reconciliation/accounting-phase'
export {
  brokerReconciliationVersionIsCurrent,
  brokerReconciliationVersionMatches,
  currentAccountPostingBasis,
  readFinalExecutionRiskContext,
  readReconciliationRiskContext,
  restrictAuthority,
  verifyBrokerStateVersion,
} from './reconciliation/risk-context'
export {
  ReconciliationStoreError,
  type BrokerSnapshot,
  type FinalExecutionRiskContext,
  type ReconciledBrokerSnapshot,
  type ReconciliationIngestion,
  type ReconciliationReport,
  type ReconciliationWriteResult,
} from './reconciliation/types'

export const makeReconciliation = (
  sql: PgClient.PgClient,
  journal: JournalService,
  config: Pick<RuntimeConfig, 'tigerBeetle'>,
  writerFence: WriterFenceService,
  clock: DatabaseClock = postgresWallClock(sql),
  replayOpening?: ReplayOpeningEquity,
) => {
  const accountCaches = createBoundedLruMap<string, AccountReconciliationCache>(MAX_ACCOUNT_CACHE_ENTRIES)

  const getAccountCache = (accountId: string): AccountReconciliationCache => {
    let cache = accountCaches.get(accountId)
    if (cache === undefined) {
      cache = {}
      accountCaches.set(accountId, cache)
    }
    return cache
  }

  const readAccountingPhase = makeAccountingPhaseReader(sql, journal, config, getAccountCache)
  const readComparisonPhase = makeComparisonPhaseReader(sql, getAccountCache)

  const reconcileTransaction = (
    snapshot: BrokerSnapshot,
    mode: 'post' | 'verify-only' = 'post',
    preReadFingerprints?: ReconciliationTableFingerprints,
  ): Effect.Effect<ReconciliationFinalization, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const accountId = snapshot.account.accountId
        // Inline verification retains the account lock acquired before preparation on this same transaction.
        if (mode === 'post') yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ALPACA:${accountId}`}, 0))`
        const postingFingerprints = mode === 'verify-only' ? preReadFingerprints : undefined
        const cashSettlements = yield* postCashSettlements(
          sql,
          journal,
          accountId,
          config.tigerBeetle,
          mode,
          postingFingerprints,
        ).pipe(withObservedStage('bayn.reconciliation.cash-settlement'))
        const feeAccounting = yield* postBrokerFeePlans(
          sql,
          journal,
          accountId,
          config.tigerBeetle,
          mode,
          postingFingerprints,
        ).pipe(withObservedStage('bayn.reconciliation.fee-posting'))
        if (snapshot.fees.length !== feeAccounting.fees.length)
          return yield* storeError('reconcile', 'invariant', 'Broker fee history changed after preparation')
        const fingerprints = postingFingerprints ?? (yield* readReconciliationFingerprints(sql, accountId))
        const accounting = yield* readAccountingPhase(snapshot, feeAccounting, cashSettlements, fingerprints).pipe(
          withObservedStage('bayn.reconciliation.accounting-verify'),
        )
        const { accountingHash, comparison, brokerOrders, settledOrderTail, settledTailOrders } =
          yield* readComparisonPhase(accountId, snapshot, accounting, fingerprints).pipe(
            withObservedStage('bayn.reconciliation.compare'),
          )
        if (
          comparison.discrepancies.length === 1 &&
          comparison.discrepancies[0]?.kind === DiscrepancyKind.Cash &&
          BigInt(comparison.metrics.cashDifferenceMicros) > 0n
        ) {
          const pendingCashFeeCount = yield* readPendingPostedCashFeeCount(
            sql,
            snapshot,
            feeAccounting.fees,
            comparison.metrics.cashDifferenceMicros,
          )
          if (pendingCashFeeCount > 0) return { pendingCashFeeCount }
        }
        const reconciliation = yield* writeReconciliationPhase(
          sql,
          snapshot,
          comparison,
          accounting.previousDiscrepancies,
          settledOrderTail === undefined || settledTailOrders === undefined
            ? undefined
            : { settledOrderTail, settledTailOrders },
        ).pipe(withObservedStage('bayn.reconciliation.record', { dependency: 'postgresql' }))
        const riskContext = yield* readReconciliationRiskContext(
          sql,
          clock,
          accountId,
          snapshot.reconciledAt,
          accounting.unknownMutationCount,
          replayOpening,
        ).pipe(withObservedStage('bayn.reconciliation.risk-context', { dependency: 'postgresql' }))
        const protectiveStopIntentIds = yield* readSessionProtectiveStopIntentIds(
          sql,
          accountId,
          snapshot,
          fingerprints.intentsFp,
          getAccountCache(accountId),
        ).pipe(withObservedStage('bayn.reconciliation.protective-stop-intents', { dependency: 'postgresql' }))
        return {
          reconciliation,
          metrics: comparison.metrics,
          reentryFills: accounting.reentryFills,
          equityFees: feeAccounting.equityFees,
          accountingHash,
          brokerOrders,
          ...(settledOrderTail === undefined ? {} : { settledOrderTail }),
          riskContext,
          ...(protectiveStopIntentIds.length > 0 ? { protectiveStopIntentIds } : {}),
        }
      }),
    )

  const requireAutocommit = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return yield* storeError(
        'reconcile',
        'invariant',
        'Broker fee plans must commit independently before ledger posting',
      )
  })

  const hasPendingPosting = (accountId: string) =>
    runStore(
      'reconcile',
      sql`
        SELECT EXISTS (
          SELECT 1 FROM broker_cash_settlements WHERE account_id=${accountId} AND posted_at IS NULL
        ) OR EXISTS (
          SELECT 1 FROM broker_fee_accruals a
          JOIN broker_fee_match_corrections c ON c.accrual_id=a.accrual_id AND c.account_id=a.account_id
          WHERE a.account_id=${accountId} AND c.posted_at IS NULL
        ) OR EXISTS (
          SELECT 1 FROM broker_fee_accruals a WHERE a.account_id=${accountId}
            AND (a.posted_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM broker_fee_posting_acknowledgements p
              WHERE p.account_id=a.account_id AND p.source_kind='ACCRUAL'
                AND p.source_id=a.accrual_id AND p.ledger_plan_hash=a.ledger_plan_hash
            ))
        ) OR EXISTS (
          SELECT 1 FROM broker_fee_accounting f WHERE f.account_id=${accountId}
            AND (f.posted_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM broker_fee_posting_acknowledgements p
              WHERE p.account_id=f.account_id AND p.source_kind='ACTIVITY'
                AND p.source_id=f.activity_id AND p.ledger_plan_hash=f.ledger_plan_hash
            ))
        ) AS pending
      `.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ pending: Schema.Boolean })]))),
        Effect.map(([row]) => row.pending),
      ),
    )

  const reconcile = <E, R>(
    accountId: string,
    ingestSnapshot: Effect.Effect<ReconciliationIngestion, E, R>,
  ): Effect.Effect<ReconciledBrokerSnapshot, E | ReconciliationStoreError | BrokerReadError, R> =>
    Effect.gen(function* () {
      yield* requireAutocommit
      type Phase =
        | {
            readonly _tag: 'Prepared'
            readonly snapshot: BrokerSnapshot
            readonly inline: boolean
            readonly fingerprints?: ReconciliationTableFingerprints | undefined
          }
        | {
            readonly _tag: 'Completed'
            readonly snapshot: BrokerSnapshot
            readonly persisted: ReconciliationFinalization
          }
      const preparation: Effect.Effect<Phase, E | ReconciliationStoreError, R> = Effect.gen(function* () {
        yield* runStore('reconcile', sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ALPACA:${accountId}`}, 0))`)
        const recoveryRequired = yield* hasPendingPosting(accountId)
        // Only previously committed plans exist here. Recover them before accounting any new fill.
        // Ingestion and preparation then share one commit; newly prepared fees are posted below it.
        if (recoveryRequired) {
          yield* postCashSettlements(sql, journal, accountId, config.tigerBeetle)
          yield* postBrokerFeePlans(sql, journal, accountId, config.tigerBeetle)
        }
        const { ledgerPostingRequired, ...snapshot } = yield* ingestSnapshot
        if (snapshot.account.accountId !== accountId)
          return yield* storeError('reconcile', 'invariant', 'Reconciliation snapshot account binding changed')
        if (snapshot.fees.some(({ evidence }) => evidence.observedAt > snapshot.reconciledAt))
          return yield* storeError('reconcile', 'invariant', 'Broker fee evidence postdates the reconciliation cut')
        const inline = !recoveryRequired && !ledgerPostingRequired
        const reusedFingerprints = yield* runStore(
          'reconcile',
          Effect.gen(function* () {
            yield* retainAccountCashReporting(sql, snapshot)
            yield* verifyPositionSource(sql, snapshot)
            const initialFp = inline ? yield* readReconciliationFingerprints(sql, accountId) : undefined
            const openingCash = openingCashFromFingerprints(initialFp)
            const mutatedSettlements = yield* prepareCashSettlementsTracked(
              sql,
              snapshot,
              config.tigerBeetle,
              initialFp,
            )
            const mutatedCoinFees = yield* prepareObservedCoinFeesTracked(
              sql,
              snapshot,
              config.tigerBeetle,
              mutatedSettlements ? undefined : initialFp,
            )
            const activeFpBeforeFees = mutatedSettlements || mutatedCoinFees ? undefined : initialFp
            const mutatedFeeActivities = yield* prepareFeeActivitiesTracked(
              sql,
              accountId,
              snapshot.fees,
              config.tigerBeetle,
              { openingCash, fingerprints: activeFpBeforeFees },
            )
            const activeFpBeforeCashFees =
              mutatedSettlements || mutatedCoinFees || mutatedFeeActivities ? undefined : initialFp
            const mutatedCashFees = yield* prepareObservedCashFeesTracked(sql, snapshot, config.tigerBeetle, {
              openingCash,
              fingerprints: activeFpBeforeCashFees,
              useDirectCashDeltaQuery: true,
            })
            return mutatedSettlements || mutatedCoinFees || mutatedFeeActivities || mutatedCashFees
              ? undefined
              : initialFp
          }),
        )
        return { _tag: 'Prepared', snapshot, inline, fingerprints: reusedFingerprints }
      })
      const finalizePreparation = (prepared: Phase): Effect.Effect<Phase, ReconciliationStoreError> | undefined =>
        prepared._tag === 'Prepared' && prepared.inline
          ? Effect.gen(function* () {
              // This added read belongs to finalization: a failed query must not erase prepared broker facts.
              if (yield* hasPendingPosting(accountId)) return prepared
              const persisted = yield* reconcileTransaction(prepared.snapshot, 'verify-only', prepared.fingerprints)
              return { _tag: 'Completed', snapshot: prepared.snapshot, persisted }
            })
          : undefined
      const phase = yield* retryWriterAcquisition(writerFence, preparation, {
        finalize: finalizePreparation,
        stage: 'bayn.reconciliation.preparation-contention-backoff',
        mapFenceError: (error, contended) =>
          storeError(
            'reconcile',
            contended ? 'preparation-contention' : 'query',
            'Reconciliation preparation transaction failed',
            error,
          ),
      })
      const persisted =
        phase._tag === 'Completed'
          ? phase.persisted
          : yield* runStore('reconcile', writerFence.transaction(reconcileTransaction(phase.snapshot)))
      // Commit the posts and acknowledgements first. A wait must not publish an exact cut or roll back the ledger evidence.
      if ('pendingCashFeeCount' in persisted)
        return yield* cashFeesPending(
          `Awaiting account cash settlement of ${persisted.pendingCashFeeCount} posted fees`,
        )
      return { snapshot: phase.snapshot, persisted }
    })

  const retainCashReporting = (snapshot: Parameters<typeof retainAccountCashReporting>[1]) =>
    runStore('reconcile', writerFence.transaction(retainAccountCashReporting(sql, snapshot)))

  return {
    bindings: (accountId: string) => runStore('bindings', readIntentBindings(sql, accountId)),
    reconcile,
    retainCashReporting,
  }
}
