import { PgClient } from '@effect/sql-pg'
import { Effect, Option, Schema } from 'effect'

import type { PreparedAccounting } from '../accounting/model'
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
import {
  acknowledgePostedBrokerFeePlans,
  emptyPendingBrokerFeePostings,
  hasPendingBrokerFeePostings,
  postPendingBrokerFeePlans,
  prepareFeeActivitiesTracked,
  readBrokerFeeState,
  type BrokerFeeAccounting,
  type PendingBrokerFeePostings,
} from './broker-fees'
import {
  markCashSettlementsPosted,
  postPendingCashSettlementPlans,
  prepareCashSettlementsTracked,
  readCashSettlementState,
  type CashSettlementAccounting,
  type PendingCashSettlementPlan,
} from './cash-settlements'
import { postgresWallClock, type DatabaseClock } from './clock'
import { prepareObservedCashFeesTracked, prepareObservedCoinFeesTracked } from './fee-accruals'
import { readPendingPostedCashFeeCount } from './fee-posting'
import { readIntentBindings } from './intent-bindings'
import {
  CurrentDeferredFillLedgerPost,
  makeAccountingPhaseReader,
  recordAccountingReceiptsInTransaction,
  type PreparedAccountingPhase,
} from './reconciliation/accounting-phase'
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

const MAX_RECOVERY_ATTEMPTS = 2
const MAX_POST_PASSES = 3
const MAX_CAS_RETRIES = 2

const CasMetadataRowSchema = Schema.Tuple([
  Schema.Struct({
    authority_generation_hash: Schema.NullOr(Schema.String),
    authority_version: Schema.NullOr(Schema.String),
    authority_effective: Schema.NullOr(Schema.String),
    authority_kill_state: Schema.NullOr(Schema.String),
    authority_reason: Schema.NullOr(Schema.String),
    latest_reconciliation_id: Schema.NullOr(Schema.String),
    be30_commands_fp: Schema.String,
  }),
])
const decodeCasMetadata = Schema.decodeUnknownEffect(CasMetadataRowSchema)

interface ReconciliationCasState {
  readonly fingerprints: ReconciliationTableFingerprints
  readonly authorityGenerationHash: string | null
  readonly authorityVersion: string | null
  readonly authorityEffective: string | null
  readonly authorityKillState: string | null
  readonly authorityReason: string | null
  readonly latestReconciliationId: string | null
  readonly be30CommandsFp: string
}

const reconciliationCasMatches = (left: ReconciliationCasState, right: ReconciliationCasState): boolean =>
  left.fingerprints.txFp === right.fingerprints.txFp &&
  left.fingerprints.fillsFp === right.fingerprints.fillsFp &&
  left.fingerprints.fillEventsFp === right.fingerprints.fillEventsFp &&
  left.fingerprints.receiptsFp === right.fingerprints.receiptsFp &&
  left.fingerprints.intentsFp === right.fingerprints.intentsFp &&
  left.fingerprints.mutationsFp === right.fingerprints.mutationsFp &&
  left.fingerprints.childrenFp === right.fingerprints.childrenFp &&
  left.fingerprints.settlementsFp === right.fingerprints.settlementsFp &&
  left.fingerprints.feesFp === right.fingerprints.feesFp &&
  left.fingerprints.accrualsFp === right.fingerprints.accrualsFp &&
  left.fingerprints.matchesFp === right.fingerprints.matchesFp &&
  left.fingerprints.correctionsFp === right.fingerprints.correctionsFp &&
  left.fingerprints.acksFp === right.fingerprints.acksFp &&
  left.fingerprints.openingCashMicros === right.fingerprints.openingCashMicros &&
  left.fingerprints.openingCashObservedAt === right.fingerprints.openingCashObservedAt &&
  left.authorityGenerationHash === right.authorityGenerationHash &&
  left.authorityVersion === right.authorityVersion &&
  left.authorityEffective === right.authorityEffective &&
  left.authorityKillState === right.authorityKillState &&
  left.authorityReason === right.authorityReason &&
  left.latestReconciliationId === right.latestReconciliationId &&
  left.be30CommandsFp === right.be30CommandsFp

const readReconciliationCasState = (
  sql: PgClient.PgClient,
  accountId: string,
  reusedFingerprints?: ReconciliationTableFingerprints,
): Effect.Effect<ReconciliationCasState, ReconciliationStoreError> =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const fingerprints = reusedFingerprints ?? (yield* readReconciliationFingerprints(sql, accountId))
      const [meta] = yield* sql`
        WITH be30_source AS (
          SELECT string_agg(t.oid::text || ':' || t.xmin::text || ':' || t.ctid::text, ',' ORDER BY t.oid) AS stamp
          FROM pg_catalog.pg_trigger t
          JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
          WHERE c.relnamespace = 'public'::regnamespace
            AND c.relname = 'jev_be30_commands'
            AND t.tgname IN ('reconciliation_rev_insert', 'reconciliation_rev_delete',
                             'reconciliation_rev_update', 'reconciliation_rev_truncate')
            AND t.tgenabled IN ('O', 'A')
          HAVING count(*) = 4
        )
        SELECT
          authority.generation_hash AS authority_generation_hash,
          authority.version::text AS authority_version,
          authority.effective AS authority_effective,
          authority.kill_state AS authority_kill_state,
          authority.reason AS authority_reason,
          (
            SELECT r.reconciliation_id
            FROM reconciliations AS r
            WHERE r.account_id = ${accountId}
            ORDER BY r.reconciled_at DESC, r.reconciliation_id COLLATE "C" DESC
            LIMIT 1
          ) AS latest_reconciliation_id,
          CASE
            WHEN to_regclass('pg_temp.jev_be30_commands') IS NULL
              AND EXISTS (SELECT 1 FROM be30_source)
            THEN (SELECT stamp FROM be30_source) || ':' ||
              COALESCE(
                (SELECT revision FROM public.reconciliation_account_revisions
                 WHERE table_name = 'jev_be30_commands' AND account_id = ${accountId}),
                0
              )::text || ':' ||
              COALESCE(
                (SELECT revision FROM public.reconciliation_account_revisions
                 WHERE table_name = 'jev_be30_commands' AND account_id = ''),
                0
              )::text
            ELSE gen_random_uuid()::text
          END AS be30_commands_fp
        FROM (SELECT true AS singleton) AS anchor
        LEFT JOIN authority_state AS authority ON authority.singleton = anchor.singleton
      `.pipe(Effect.flatMap(decodeCasMetadata))
      return {
        fingerprints,
        authorityGenerationHash: meta.authority_generation_hash,
        authorityVersion: meta.authority_version,
        authorityEffective: meta.authority_effective,
        authorityKillState: meta.authority_kill_state,
        authorityReason: meta.authority_reason,
        latestReconciliationId: meta.latest_reconciliation_id,
        be30CommandsFp: meta.be30_commands_fp,
      }
    }),
  )

const postPendingFillPlans = (
  journal: JournalService,
  pendingFills: readonly PreparedAccounting[],
): Effect.Effect<void, ReconciliationStoreError> => {
  if (pendingFills.length === 0) return Effect.void
  const uniqueFills: PreparedAccounting[] = []
  const seen = new Set<string>()
  for (const prepared of pendingFills) {
    if (seen.has(prepared.transaction.brokerEventId)) continue
    seen.add(prepared.transaction.brokerEventId)
    uniqueFills.push(prepared)
  }
  return Effect.forEach(
    uniqueFills,
    (prepared) =>
      journal
        .post(prepared.ledger)
        .pipe(
          Effect.mapError((cause) => storeError('reconcile', 'ledger', 'TigerBeetle accounting post failed', cause)),
        ),
    { discard: true },
  )
}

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

  const accountingPhase = makeAccountingPhaseReader(sql, journal, config, getAccountCache)
  const readComparisonPhase = makeComparisonPhaseReader(sql, getAccountCache)

  const acquireAccountLock = (accountId: string) =>
    runStore('reconcile', sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ALPACA:${accountId}`}, 0))`)

  const runFenced = <A, E, R>(
    work: Effect.Effect<A, E, R>,
    finalize?: (prepared: A) => Effect.Effect<A, E, R> | undefined,
  ) =>
    retryWriterAcquisition(writerFence, work, {
      ...(finalize === undefined ? {} : { finalize }),
      stage: 'bayn.reconciliation.preparation-contention-backoff',
      mapFenceError: (error, contended) =>
        storeError(
          'reconcile',
          contended ? 'preparation-contention' : 'query',
          'Reconciliation preparation transaction failed',
          error,
        ),
    })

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

  type VerificationPrepResult =
    | {
        readonly _tag: 'NeedsPosting'
        readonly snapshot: BrokerSnapshot
        readonly pendingFills: readonly PreparedAccounting[]
        readonly pendingCash: readonly PendingCashSettlementPlan[]
        readonly pendingFees: PendingBrokerFeePostings
        readonly prepareSettlementsAndFeesAfterFillReceipts: boolean
      }
    | {
        readonly _tag: 'ReadyToVerify'
        readonly snapshot: BrokerSnapshot
        readonly feeAccounting: BrokerFeeAccounting
        readonly cashSettlements: CashSettlementAccounting
        readonly preparedAccounting: PreparedAccountingPhase
        readonly cas: ReconciliationCasState
      }

  const prepareSettlementsAndFees = (
    accountId: string,
    snapshot: BrokerSnapshot,
    initialFp: ReconciliationTableFingerprints | undefined,
  ): Effect.Effect<ReconciliationTableFingerprints | undefined, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const openingCash = openingCashFromFingerprints(initialFp)
        const mutatedSettlements = yield* prepareCashSettlementsTracked(sql, snapshot, config.tigerBeetle, initialFp)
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
        return mutatedSettlements || mutatedCoinFees || mutatedFeeActivities || mutatedCashFees ? undefined : initialFp
      }),
    )

  const readVerificationPrep = (
    accountId: string,
    snapshot: BrokerSnapshot,
    pendingFills: readonly PreparedAccounting[],
    reusedFingerprints: ReconciliationTableFingerprints | undefined,
    checkPendingQuery: boolean,
  ): Effect.Effect<VerificationPrepResult, ReconciliationStoreError> =>
    Effect.gen(function* () {
      const pendingPosting = pendingFills.length > 0 || (checkPendingQuery && (yield* hasPendingPosting(accountId)))
      const fingerprints =
        !pendingPosting && reusedFingerprints !== undefined
          ? reusedFingerprints
          : yield* runStore('reconcile', readReconciliationFingerprints(sql, accountId))
      const cacheFingerprints = pendingPosting ? undefined : fingerprints
      const cashState = yield* readCashSettlementState(sql, accountId, config.tigerBeetle, cacheFingerprints).pipe(
        withObservedStage('bayn.reconciliation.cash-settlement'),
      )
      const feeState = yield* readBrokerFeeState(sql, accountId, config.tigerBeetle, cacheFingerprints).pipe(
        withObservedStage('bayn.reconciliation.fee-posting'),
      )
      if (snapshot.fees.length !== feeState.accounting.fees.length)
        return yield* storeError('reconcile', 'invariant', 'Broker fee history changed after preparation')
      if (pendingFills.length > 0 || cashState.pending.length > 0 || hasPendingBrokerFeePostings(feeState.pending)) {
        return {
          _tag: 'NeedsPosting',
          snapshot,
          pendingFills,
          pendingCash: cashState.pending,
          pendingFees: feeState.pending,
          prepareSettlementsAndFeesAfterFillReceipts: false,
        }
      }
      const cas = yield* readReconciliationCasState(sql, accountId, fingerprints)
      const preparedAccounting = yield* accountingPhase
        .readPhase(snapshot, feeState.accounting, cashState.accounting, fingerprints, cas.be30CommandsFp)
        .pipe(withObservedStage('bayn.reconciliation.accounting-verify'))
      return {
        _tag: 'ReadyToVerify',
        snapshot,
        feeAccounting: feeState.accounting,
        cashSettlements: cashState.accounting,
        preparedAccounting,
        cas,
      }
    })

  const reconcile = <E, R>(
    accountId: string,
    ingestSnapshot: Effect.Effect<ReconciliationIngestion, E, R>,
  ): Effect.Effect<ReconciledBrokerSnapshot, E | ReconciliationStoreError | BrokerReadError, R> =>
    Effect.gen(function* () {
      yield* requireAutocommit
      type PrepPhase =
        | {
            readonly _tag: 'NeedsRecovery'
            readonly pendingCash: readonly PendingCashSettlementPlan[]
            readonly pendingFees: PendingBrokerFeePostings
          }
        | {
            readonly _tag: 'Prepared'
            readonly snapshot: BrokerSnapshot
            readonly pendingFills: readonly PreparedAccounting[]
            readonly needsSettlementAndFeePrep: boolean
            readonly inline: boolean
            readonly fingerprints?: ReconciliationTableFingerprints | undefined
          }
        | VerificationPrepResult

      let prepResult: VerificationPrepResult | undefined
      for (let recoveryAttempt = 0; recoveryAttempt <= MAX_RECOVERY_ATTEMPTS; recoveryAttempt += 1) {
        const preparation: Effect.Effect<PrepPhase, E | ReconciliationStoreError, R> = Effect.gen(function* () {
          yield* acquireAccountLock(accountId)
          const recoveryRequired = yield* hasPendingPosting(accountId)
          // Only previously committed plans exist here. Read them under lock, release the writer fence,
          // post them unlocked to TigerBeetle, and acknowledge before accounting any new fill.
          if (recoveryRequired) {
            const cashState = yield* readCashSettlementState(sql, accountId, config.tigerBeetle)
            const feeState = yield* readBrokerFeeState(sql, accountId, config.tigerBeetle)
            return {
              _tag: 'NeedsRecovery',
              pendingCash: cashState.pending,
              pendingFees: feeState.pending,
            }
          }
          const currentTx = yield* Effect.serviceOption(sql.transactionService)
          const deferredFills: PreparedAccounting[] = []
          const ingestWithDeferral = Option.isSome(currentTx)
            ? ingestSnapshot.pipe(
                Effect.provideService(CurrentDeferredFillLedgerPost, {
                  transaction: currentTx.value,
                  accountId,
                  defer: (items) => {
                    deferredFills.push(...items)
                  },
                }),
              )
            : ingestSnapshot
          const { ledgerPostingRequired, ...snapshot } = yield* ingestWithDeferral
          if (snapshot.account.accountId !== accountId)
            return yield* storeError('reconcile', 'invariant', 'Reconciliation snapshot account binding changed')
          if (snapshot.fees.some(({ evidence }) => evidence.observedAt > snapshot.reconciledAt))
            return yield* storeError('reconcile', 'invariant', 'Broker fee evidence postdates the reconciliation cut')
          const hasDeferredFills = deferredFills.length > 0
          const inline = !ledgerPostingRequired && !hasDeferredFills
          const reusedFingerprints = yield* runStore(
            'reconcile',
            Effect.gen(function* () {
              yield* retainAccountCashReporting(sql, snapshot)
              yield* verifyPositionSource(sql, snapshot)
              // When fills were deferred in TX 1, accounting_receipts do not exist yet.
              // bayn_cash_settlement_source_guard requires retained accounting_receipts, and fee
              // accruals/activities depend on cash settlement deltas, so defer all 4 prepare*
              // steps until TX 2 immediately after fill receipts are committed.
              if (hasDeferredFills) return undefined
              const initialFp = inline ? yield* readReconciliationFingerprints(sql, accountId) : undefined
              return yield* prepareSettlementsAndFees(accountId, snapshot, initialFp)
            }),
          )
          return {
            _tag: 'Prepared',
            snapshot,
            pendingFills: deferredFills,
            needsSettlementAndFeePrep: hasDeferredFills,
            inline,
            fingerprints: reusedFingerprints,
          }
        })

        const finalizePreparation = (
          prepared: PrepPhase,
        ): Effect.Effect<PrepPhase, ReconciliationStoreError> | undefined =>
          prepared._tag === 'Prepared' && !prepared.needsSettlementAndFeePrep
            ? readVerificationPrep(
                accountId,
                prepared.snapshot,
                prepared.pendingFills,
                prepared.fingerprints,
                prepared.inline,
              )
            : undefined

        const phase = yield* runFenced(preparation, finalizePreparation)
        if (phase._tag === 'NeedsRecovery') {
          if (recoveryAttempt >= MAX_RECOVERY_ATTEMPTS) {
            return yield* storeError(
              'reconcile',
              'preparation-contention',
              'Pending reconciliation plans remained contended after recovery retries',
            )
          }
          const postedCashIds = yield* postPendingCashSettlementPlans(journal, phase.pendingCash).pipe(
            withObservedStage('bayn.reconciliation.cash-settlement'),
          )
          yield* postPendingBrokerFeePlans(journal, phase.pendingFees).pipe(
            withObservedStage('bayn.reconciliation.fee-posting'),
          )
          yield* runFenced(
            Effect.gen(function* () {
              yield* acquireAccountLock(accountId)
              yield* markCashSettlementsPosted(sql, accountId, postedCashIds)
              yield* acknowledgePostedBrokerFeePlans(sql, accountId, phase.pendingFees)
            }),
          )
          continue
        }
        if (phase._tag === 'Prepared') {
          prepResult = phase.needsSettlementAndFeePrep
            ? {
                _tag: 'NeedsPosting',
                snapshot: phase.snapshot,
                pendingFills: phase.pendingFills,
                pendingCash: [],
                pendingFees: emptyPendingBrokerFeePostings,
                prepareSettlementsAndFeesAfterFillReceipts: true,
              }
            : yield* runFenced(
                Effect.gen(function* () {
                  yield* acquireAccountLock(accountId)
                  return yield* readVerificationPrep(
                    accountId,
                    phase.snapshot,
                    phase.pendingFills,
                    undefined,
                    phase.inline,
                  )
                }),
              )
        } else {
          prepResult = phase
        }
        break
      }

      if (prepResult === undefined) {
        return yield* storeError('reconcile', 'preparation-contention', 'Reconciliation preparation did not converge')
      }

      const snapshot = prepResult.snapshot
      let currentPrep: VerificationPrepResult = prepResult

      const drainPendingPostings = (
        initial: VerificationPrepResult,
      ): Effect.Effect<Extract<VerificationPrepResult, { readonly _tag: 'ReadyToVerify' }>, ReconciliationStoreError> =>
        Effect.gen(function* () {
          let state: VerificationPrepResult = initial
          for (let postAttempt = 0; postAttempt <= MAX_POST_PASSES; postAttempt += 1) {
            if (state._tag === 'ReadyToVerify') return state
            const pending = state
            // Unlocked Step 2 (no WriterFence, no open PostgreSQL transaction).
            yield* postPendingFillPlans(journal, pending.pendingFills)
            const postedCashIds = yield* postPendingCashSettlementPlans(journal, pending.pendingCash).pipe(
              withObservedStage('bayn.reconciliation.cash-settlement'),
            )
            yield* postPendingBrokerFeePlans(journal, pending.pendingFees).pipe(
              withObservedStage('bayn.reconciliation.fee-posting'),
            )
            // Short WriterFence ack + verification-prep transaction (zero TigerBeetle RPCs).
            state = yield* runFenced(
              Effect.gen(function* () {
                yield* acquireAccountLock(accountId)
                if (pending.pendingFills.length > 0) {
                  yield* runStore(
                    'reconcile',
                    recordAccountingReceiptsInTransaction(sql, config.tigerBeetle, pending.pendingFills, (decision) =>
                      Effect.fromResult(decision).pipe(
                        Effect.mapError((failure) =>
                          storeError(
                            'reconcile',
                            failure.failure === 'conflict' ? 'invariant' : failure.failure,
                            failure.message,
                            failure.cause,
                          ),
                        ),
                      ),
                    ),
                  )
                }
                yield* markCashSettlementsPosted(sql, accountId, postedCashIds)
                yield* acknowledgePostedBrokerFeePlans(sql, accountId, pending.pendingFees)
                if (pending.prepareSettlementsAndFeesAfterFillReceipts) {
                  yield* prepareSettlementsAndFees(accountId, snapshot, undefined)
                }
                return yield* readVerificationPrep(accountId, snapshot, [], undefined, false)
              }),
            )
            if (state._tag === 'ReadyToVerify') return state
          }
          return yield* storeError(
            'reconcile',
            'preparation-contention',
            'Pending reconciliation postings remained contended after retries',
          )
        })

      type FinalizeAttemptResult =
        | { readonly _tag: 'Finalized'; readonly persisted: ReconciliationFinalization }
        | { readonly _tag: 'Retry'; readonly next: VerificationPrepResult }

      let persisted: ReconciliationFinalization | undefined
      for (let casAttempt = 0; casAttempt <= MAX_CAS_RETRIES; casAttempt += 1) {
        const ready = yield* drainPendingPostings(currentPrep)
        // Unlocked Step 3 (no WriterFence, no open PostgreSQL transaction).
        const ledgerExact = yield* accountingPhase.verifyLedger(accountId, ready.preparedAccounting.expectedPlans)

        // TX 4 (short WriterFence, zero TigerBeetle RPCs): fingerprint CAS -> compare -> write -> risk context.
        const outcome: FinalizeAttemptResult = yield* runFenced(
          Effect.gen(function* () {
            yield* acquireAccountLock(accountId)
            const currentCas = yield* readReconciliationCasState(sql, accountId)
            if (!reconciliationCasMatches(ready.cas, currentCas)) {
              if (casAttempt >= MAX_CAS_RETRIES) {
                return yield* storeError(
                  'reconcile',
                  'preparation-contention',
                  'Reconciliation state drifted during unlocked ledger verification',
                )
              }
              const refreshed = yield* readVerificationPrep(accountId, snapshot, [], currentCas.fingerprints, false)
              return { _tag: 'Retry' as const, next: refreshed }
            }
            const previousDiscrepancies = yield* accountingPhase.readPreviousDiscrepancies(accountId)
            const accounting = accountingPhase.assembleAccountingPhase(
              ready.preparedAccounting,
              ledgerExact,
              previousDiscrepancies,
            )
            const { accountingHash, comparison, brokerOrders, settledOrderTail, settledTailOrders } =
              yield* readComparisonPhase(accountId, snapshot, accounting, currentCas.fingerprints).pipe(
                withObservedStage('bayn.reconciliation.compare'),
              )
            if (
              comparison.discrepancies.length === 1 &&
              comparison.discrepancies[0]?.kind === DiscrepancyKind.Cash &&
              BigInt(comparison.metrics.cashDifferenceMicros) > 0n
            ) {
              const pendingCashFeeCount = yield* runStore(
                'reconcile',
                readPendingPostedCashFeeCount(
                  sql,
                  snapshot,
                  ready.feeAccounting.fees,
                  comparison.metrics.cashDifferenceMicros,
                ),
              )
              if (pendingCashFeeCount > 0) return { _tag: 'Finalized' as const, persisted: { pendingCashFeeCount } }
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
              currentCas.fingerprints.intentsFp,
              getAccountCache(accountId),
            ).pipe(withObservedStage('bayn.reconciliation.protective-stop-intents', { dependency: 'postgresql' }))
            return {
              _tag: 'Finalized' as const,
              persisted: {
                reconciliation,
                metrics: comparison.metrics,
                reentryFills: accounting.reentryFills,
                equityFees: ready.feeAccounting.equityFees,
                accountingHash,
                brokerOrders,
                ...(settledOrderTail === undefined ? {} : { settledOrderTail }),
                riskContext,
                ...(protectiveStopIntentIds.length > 0 ? { protectiveStopIntentIds } : {}),
              },
            }
          }),
        )

        if (outcome._tag === 'Finalized') {
          persisted = outcome.persisted
          break
        }
        currentPrep = outcome.next
      }

      if (persisted === undefined) {
        return yield* storeError(
          'reconcile',
          'preparation-contention',
          'Reconciliation state drifted during unlocked ledger verification',
        )
      }
      // Commit the posts and acknowledgements first. A wait must not publish an exact cut or roll back the ledger evidence.
      if ('pendingCashFeeCount' in persisted)
        return yield* cashFeesPending(
          `Awaiting account cash settlement of ${persisted.pendingCashFeeCount} posted fees`,
        )
      return { snapshot, persisted }
    })

  const retainCashReporting = (snapshot: Parameters<typeof retainAccountCashReporting>[1]) =>
    runStore('reconcile', writerFence.transaction(retainAccountCashReporting(sql, snapshot)))

  return {
    bindings: (accountId: string) => runStore('bindings', readIntentBindings(sql, accountId)),
    reconcile,
    retainCashReporting,
  }
}
