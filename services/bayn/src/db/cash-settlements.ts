import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import {
  prepareCashSettlement,
  StoredCashSettlementSchema,
  verifyCashSettlement,
  type CashSettlementData,
  type StoredCashSettlement,
} from '../accounting/cash-settlement'
import { SignedMicrosSchema } from '../execution/contracts'
import { hashLedgerPlanResult, type LedgerPlan } from '../ledger-plan'
import type { JournalService } from '../ledger'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { ReconciliationStoreError, type BrokerSnapshot } from './reconciliation/types'
import {
  createBoundedLruMap,
  MAX_ACCOUNT_CACHE_ENTRIES,
  MAX_ROW_CACHE_ENTRIES,
  valuesDeepEqual,
  type BoundedLruMap,
  type ReconciliationTableFingerprints,
} from '../reconciliation/cache'

type Identity = { readonly clusterId: bigint; readonly ledger: number }

export interface CashSettlementAccounting {
  readonly plans: readonly LedgerPlan[]
  readonly settlements: readonly CashSettlementData[]
  readonly cashDeltaMicros: string
}

export interface PendingCashSettlementPlan {
  readonly settlementId: string
  readonly plan: LedgerPlan
}

export interface PreparedCashSettlementState {
  readonly accounting: CashSettlementAccounting
  readonly pending: readonly PendingCashSettlementPlan[]
}

type ResultValue<R> = R extends Result.Result<infer A, infer _E> ? A : never
type VerifiedCashSettlement = ResultValue<ReturnType<typeof verifyCashSettlement>>

const verifiedRowCache = createBoundedLruMap<
  string,
  { readonly record: Omit<StoredCashSettlement, 'posted'>; readonly verified: Omit<VerifiedCashSettlement, 'posted'> }
>(MAX_ROW_CACHE_ENTRIES)

const freezeVerifiedSettlement = (verified: VerifiedCashSettlement): Omit<VerifiedCashSettlement, 'posted'> => {
  verified.plan.accounts.forEach(Object.freeze)
  verified.plan.transfers.forEach(Object.freeze)
  Object.freeze(verified.plan.accounts)
  Object.freeze(verified.plan.transfers)
  Object.freeze(verified.plan)
  Object.freeze(verified.data)
  const { posted: _posted, ...rest } = verified
  return Object.freeze(rest)
}

const verifyCashSettlementCached = (
  record: StoredCashSettlement,
  accountId: string,
  identity: Identity,
): ReturnType<typeof verifyCashSettlement> => {
  const key = `${accountId}\0${identity.clusterId.toString()}\0${identity.ledger}\0${record.settlement_id}`
  const { posted, ...immutableRecord } = record
  const cached = verifiedRowCache.get(key)
  if (cached !== undefined && valuesDeepEqual(immutableRecord, cached.record)) {
    return Result.succeed({ ...cached.verified, posted })
  }
  const result = verifyCashSettlement(record, accountId, identity)
  if (Result.isSuccess(result)) {
    const frozen = freezeVerifiedSettlement(result.success)
    verifiedRowCache.set(key, {
      record: { ...immutableRecord, data: { ...immutableRecord.data } },
      verified: frozen,
    })
    return Result.succeed({ ...frozen, posted })
  }
  return result
}

interface CashSettlementClientCache {
  readonly cleanPrepareKeys: BoundedLruMap<string, string>
  readonly postedSettlements: BoundedLruMap<string, { readonly key: string; readonly result: CashSettlementAccounting }>
}

const clientCaches = new WeakMap<PgClient.PgClient, CashSettlementClientCache>()

const getClientCache = (sql: PgClient.PgClient): CashSettlementClientCache => {
  let cache = clientCaches.get(sql)
  if (cache === undefined) {
    cache = {
      cleanPrepareKeys: createBoundedLruMap<string, string>(MAX_ACCOUNT_CACHE_ENTRIES),
      postedSettlements: createBoundedLruMap<
        string,
        { readonly key: string; readonly result: CashSettlementAccounting }
      >(MAX_ACCOUNT_CACHE_ENTRIES),
    }
    clientCaches.set(sql, cache)
  }
  return cache
}

const invariant = (cause: unknown) =>
  new ReconciliationStoreError({
    operation: 'reconcile',
    failure: 'invariant',
    message: 'Broker cash settlement evidence is invalid',
    cause,
  })
const queryFailure = (cause: unknown) =>
  cause instanceof ReconciliationStoreError
    ? cause
    : new ReconciliationStoreError({
        operation: 'reconcile',
        failure: 'query',
        message: 'Broker cash settlement persistence failed',
        cause,
      })
const fromResult = <A, E>(result: Result.Result<A, E>) => Effect.fromResult(result).pipe(Effect.mapError(invariant))

const decodeStored = (value: unknown) =>
  Schema.decodeUnknownEffect(
    Schema.Array(StoredCashSettlementSchema),
    strictParseOptions,
  )(value).pipe(Effect.mapError(invariant))

export const readCashSettlements = (sql: PgClient.PgClient, accountId: string) =>
  sql`
    SELECT settlement_id,data,rounding_delta_micros::text AS rounding_delta_micros,
      content_hash,ledger_plan_hash,tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
      tigerbeetle_ledger::integer AS tigerbeetle_ledger,posted_at IS NOT NULL AS posted
    FROM broker_cash_settlements WHERE account_id=${accountId} ORDER BY transaction_id COLLATE "C"
  `.pipe(Effect.flatMap(decodeStored), Effect.mapError(queryFailure))

export const prepareCashSettlementsTracked = (
  sql: PgClient.PgClient,
  snapshot: BrokerSnapshot,
  identity: Identity,
  fingerprints?: ReconciliationTableFingerprints,
): Effect.Effect<boolean, ReconciliationStoreError> =>
  Effect.gen(function* () {
    const accountId = snapshot.account.accountId
    const clientCache = fingerprints === undefined ? undefined : getClientCache(sql)
    const cleanKey =
      fingerprints === undefined
        ? undefined
        : `${fingerprints.txFp}|${fingerprints.settlementsFp}|${snapshot.cashReportingQuantumMicros}`
    if (
      clientCache !== undefined &&
      cleanKey !== undefined &&
      clientCache.cleanPrepareKeys.get(accountId) === cleanKey
    ) {
      return false
    }

    const transactions = yield* sql`
      SELECT t.transaction_id,t.content_hash,t.broker_event_id,t.cash_delta_micros::text AS cash_delta_micros,
        to_char(t.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
      FROM accounting_transactions t
      WHERE t.account_id=${accountId}
        AND mod(t.cash_delta_micros,${snapshot.cashReportingQuantumMicros}::numeric)<>0
        AND NOT EXISTS(SELECT 1 FROM broker_cash_settlements s WHERE s.transaction_id=t.transaction_id)
      ORDER BY t.transaction_id COLLATE "C"
    `.pipe(
      Effect.flatMap((rows) =>
        fromResult(
          Schema.decodeUnknownResult(
            Schema.Array(
              Schema.Struct({
                transaction_id: Sha256Schema,
                content_hash: Sha256Schema,
                broker_event_id: Sha256Schema,
                cash_delta_micros: SignedMicrosSchema,
                occurred_at: UtcInstantSchema,
              }),
            ),
            strictParseOptions,
          )(rows),
        ),
      ),
    )
    if (transactions.length === 0) {
      if (clientCache !== undefined && cleanKey !== undefined) {
        clientCache.cleanPrepareKeys.set(accountId, cleanKey)
      }
      return false
    }
    for (const transaction of transactions) {
      const prepared = yield* fromResult(
        prepareCashSettlement(
          {
            schemaVersion: 'bayn.broker-cash-settlement.v1',
            accountId,
            transactionId: transaction.transaction_id,
            transactionContentHash: transaction.content_hash,
            brokerEventId: transaction.broker_event_id,
            cashDeltaMicros: transaction.cash_delta_micros,
            occurredAt: transaction.occurred_at,
            cashReportingQuantumMicros: snapshot.cashReportingQuantumMicros,
            precisionAccountEventId: snapshot.accountEventId,
            observedAt: snapshot.account.observedAt,
          },
          identity.ledger,
        ),
      )
      const planHash = yield* fromResult(hashLedgerPlanResult(prepared.plan))
      yield* sql`INSERT INTO broker_cash_settlements(settlement_id,transaction_id,account_id,precision_account_event_id,
        rounding_delta_micros,data,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger)
        VALUES(${prepared.settlementId},${transaction.transaction_id},${accountId},${snapshot.accountEventId},
          ${prepared.roundingDeltaMicros},${sql.json(prepared.data)},${prepared.contentHash},${planHash},
          ${identity.clusterId.toString()},${identity.ledger})`
    }
    return true
  }).pipe(Effect.mapError(queryFailure))

export const prepareCashSettlements = (sql: PgClient.PgClient, snapshot: BrokerSnapshot, identity: Identity) =>
  prepareCashSettlementsTracked(sql, snapshot, identity).pipe(Effect.asVoid)

export const readCashSettlementState = (
  sql: PgClient.PgClient,
  accountId: string,
  identity: Identity,
  fingerprints?: ReconciliationTableFingerprints,
): Effect.Effect<PreparedCashSettlementState, ReconciliationStoreError> =>
  Effect.gen(function* () {
    const clientCache = fingerprints === undefined ? undefined : getClientCache(sql)
    const cacheKey =
      fingerprints === undefined
        ? undefined
        : `${fingerprints.settlementsFp}|${identity.clusterId.toString()}|${identity.ledger}`
    if (clientCache !== undefined && cacheKey !== undefined) {
      const cached = clientCache.postedSettlements.get(accountId)
      if (cached !== undefined && cached.key === cacheKey) {
        return {
          accounting: {
            plans: [...cached.result.plans],
            settlements: [...cached.result.settlements],
            cashDeltaMicros: cached.result.cashDeltaMicros,
          },
          pending: [],
        }
      }
    }

    const records = yield* readCashSettlements(sql, accountId)
    const verified = yield* Effect.forEach(records, (record) =>
      fromResult(verifyCashSettlementCached(record, accountId, identity)),
    )
    const pending: PendingCashSettlementPlan[] = []
    for (const settlement of verified) {
      if (!settlement.posted) {
        pending.push({ settlementId: settlement.settlementId, plan: settlement.plan })
      }
    }
    const accounting: CashSettlementAccounting = {
      plans: verified.map((settlement) => settlement.plan),
      settlements: verified.map((settlement) => settlement.data),
      cashDeltaMicros: verified
        .reduce((sum, settlement) => sum + BigInt(settlement.roundingDeltaMicros), 0n)
        .toString(),
    }
    if (clientCache !== undefined && cacheKey !== undefined && pending.length === 0) {
      clientCache.postedSettlements.set(accountId, {
        key: cacheKey,
        result: {
          plans: Object.freeze([...accounting.plans]),
          settlements: Object.freeze([...accounting.settlements]),
          cashDeltaMicros: accounting.cashDeltaMicros,
        },
      })
    }
    return { accounting, pending }
  }).pipe(Effect.mapError(queryFailure))

export const postPendingCashSettlementPlans = (
  journal: JournalService,
  pending: readonly PendingCashSettlementPlan[],
): Effect.Effect<readonly string[], ReconciliationStoreError> =>
  Effect.gen(function* () {
    const posted: string[] = []
    for (const settlement of pending) {
      yield* journal.post(settlement.plan).pipe(
        Effect.mapError(
          (cause) =>
            new ReconciliationStoreError({
              operation: 'reconcile',
              failure: 'ledger',
              message: 'Broker cash settlement ledger posting failed',
              cause,
            }),
        ),
      )
      posted.push(settlement.settlementId)
    }
    return posted
  })

export const markCashSettlementsPosted = (
  sql: PgClient.PgClient,
  accountId: string,
  settlementIds: readonly string[],
): Effect.Effect<void, ReconciliationStoreError> =>
  settlementIds.length === 0
    ? Effect.void
    : sql`UPDATE broker_cash_settlements SET posted_at=clock_timestamp()
        WHERE account_id=${accountId} AND settlement_id IN ${sql.in(settlementIds)} AND posted_at IS NULL`.pipe(
        Effect.asVoid,
        Effect.mapError(queryFailure),
      )

export const postCashSettlements = (
  sql: PgClient.PgClient,
  journal: JournalService,
  accountId: string,
  identity: Identity,
  mode: 'post' | 'verify-only' = 'post',
  fingerprints?: ReconciliationTableFingerprints,
): Effect.Effect<CashSettlementAccounting, ReconciliationStoreError> =>
  Effect.gen(function* () {
    const { accounting, pending } = yield* readCashSettlementState(sql, accountId, identity, fingerprints)
    if (pending.length > 0) {
      if (mode === 'verify-only')
        return yield* invariant('Cash settlement posting requires an independently committed preparation')
      const posted = yield* postPendingCashSettlementPlans(journal, pending)
      yield* markCashSettlementsPosted(sql, accountId, posted)
    }
    return accounting
  }).pipe(Effect.mapError(queryFailure))
