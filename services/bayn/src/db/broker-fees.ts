import type { SessionEquityFee } from '../jev/session-reentry-fees'
import { ObservedFeeActivitySchema } from '../broker/fee-activity'
import { acknowledgeFeePosting, FeePostingKind, readAcknowledgedFeePostings } from './fee-posting'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import { brokerFeeLedgerPlan, coinFeeLedgerPlan } from '../accounting/domain'
import type { FeeActivity } from '../broker/alpaca/model'
import { compareCodePoint } from '../compare'
import { canonicalHashV1Result } from '../hash'
import { hashLedgerPlanResult } from '../ledger-plan'
import type { JournalService } from '../ledger'
import type { LedgerPlan } from '../ledger-plan'
import { strictParseOptions } from '../schemas'
import {
  brokerFeePredatesOpeningCash,
  FeeReadEvidenceSchema,
  StoredFeeSchema,
  verifyBrokerFeeRecord,
  prepareFeeMatchCorrection,
  type StoredBrokerFee,
} from '../accounting/broker-fees'
import type { Observed } from '../reconciliation/broker-reconciler-model'
import { ReconciliationStoreError } from './reconciliation/types'
import { readOpeningCash } from './account-baseline'
import { FeeDataJsonbPaths, jsonbNumeric, jsonbText } from './jsonb-paths'
import {
  acknowledgePostedFeeAccruals,
  postPendingFeeAccrualPlans,
  readFeeAccruals,
  readFeeAccrualState,
  type FeeAccrualRecords,
  type PendingFeeAccrualPosting,
} from './fee-accruals'
import {
  createBoundedLruMap,
  MAX_ACCOUNT_CACHE_ENTRIES,
  MAX_ROW_CACHE_ENTRIES,
  observedFeeMatchesStored,
  valuesDeepEqual,
  type BoundedLruMap,
  type ReconciliationTableFingerprints,
} from '../reconciliation/cache'

type Identity = { readonly clusterId: bigint; readonly ledger: number }
type ResultValue<R> = R extends Result.Result<infer A, infer _E> ? A : never
type VerifiedBrokerFee = ResultValue<ReturnType<typeof verifyBrokerFeeRecord>>

const verifiedFeeRowCache = createBoundedLruMap<
  string,
  { readonly record: StoredBrokerFee; readonly verified: VerifiedBrokerFee }
>(MAX_ROW_CACHE_ENTRIES)

const freezeLedgerPlan = (plan: LedgerPlan): LedgerPlan => {
  plan.accounts.forEach(Object.freeze)
  plan.transfers.forEach(Object.freeze)
  Object.freeze(plan.accounts)
  Object.freeze(plan.transfers)
  return Object.freeze(plan)
}

const freezeVerifiedBrokerFee = (verified: VerifiedBrokerFee): VerifiedBrokerFee => {
  freezeLedgerPlan(verified.originalPlan)
  for (const correction of verified.corrections) {
    freezeLedgerPlan(correction.plan)
    Object.freeze(correction.record.data.readEvidence)
    Object.freeze(correction.record.data)
    Object.freeze(correction.record)
    Object.freeze(correction)
  }
  Object.freeze(verified.corrections)
  return Object.freeze(verified)
}

const verifyBrokerFeeRecordCached = (
  record: StoredBrokerFee,
  accountId: string,
  identity: Identity,
): ReturnType<typeof verifyBrokerFeeRecord> => {
  const key = `${accountId}\0${identity.clusterId.toString()}\0${identity.ledger}\0${record.data.activityId}`
  const cached = verifiedFeeRowCache.get(key)
  if (cached !== undefined && valuesDeepEqual(record, cached.record)) {
    return Result.succeed(cached.verified)
  }
  const result = verifyBrokerFeeRecord(record, accountId, identity)
  if (Result.isSuccess(result)) {
    const frozen = freezeVerifiedBrokerFee(result.success)
    verifiedFeeRowCache.set(key, {
      record: {
        ...record,
        data: {
          ...record.data,
          ...(record.data.coinDebit === undefined ? {} : { coinDebit: { ...record.data.coinDebit } }),
        },
        read_evidence: { ...record.read_evidence },
        cash_match_corrections: record.cash_match_corrections.map((correction) => ({
          ...correction,
          data: { ...correction.data, readEvidence: { ...correction.data.readEvidence } },
        })),
      },
      verified: frozen,
    })
    return Result.succeed(frozen)
  }
  return result
}

interface CachedPreparedFees {
  readonly key: string
  readonly storedById: ReadonlyMap<string, StoredBrokerFee>
  readonly storedCount: number
}

interface BrokerFeeClientCache {
  readonly preparedFees: BoundedLruMap<string, CachedPreparedFees>
  readonly postedFees: BoundedLruMap<string, { readonly key: string; readonly result: BrokerFeeAccounting }>
}

const brokerFeeClientCaches = new WeakMap<PgClient.PgClient, BrokerFeeClientCache>()

const getBrokerFeeClientCache = (sql: PgClient.PgClient): BrokerFeeClientCache => {
  let cache = brokerFeeClientCaches.get(sql)
  if (cache === undefined) {
    cache = {
      preparedFees: createBoundedLruMap<string, CachedPreparedFees>(MAX_ACCOUNT_CACHE_ENTRIES),
      postedFees: createBoundedLruMap<string, { readonly key: string; readonly result: BrokerFeeAccounting }>(
        MAX_ACCOUNT_CACHE_ENTRIES,
      ),
    }
    brokerFeeClientCaches.set(sql, cache)
  }
  return cache
}

const readStoredBrokerFees = (sql: PgClient.PgClient, accountId: string) =>
  sql<Record<string, unknown>>`
    WITH matches AS (
      SELECT activity_id, sum(accrual_cash_micros) AS matched_cash_micros
      FROM broker_fee_accrual_matches
      WHERE account_id = ${accountId}
      GROUP BY activity_id
    ), corrections AS (
      SELECT activity_id,
        jsonb_agg(jsonb_build_object(
          'correction_id', c.correction_id,
          'data', c.data,
          'content_hash', c.content_hash,
          'ledger_plan_hash', c.ledger_plan_hash,
          'tigerbeetle_cluster_id', c.tigerbeetle_cluster_id::text,
          'tigerbeetle_ledger', c.tigerbeetle_ledger::integer,
          'posted', c.posted_at IS NOT NULL
        ) ORDER BY c.correction_id) AS cash_match_corrections
      FROM broker_fee_match_corrections c
      WHERE c.account_id = ${accountId}
      GROUP BY activity_id
    )
    SELECT f.data,
      COALESCE(c.cash_match_corrections, '[]'::jsonb) AS cash_match_corrections,
      COALESCE(m.matched_cash_micros, 0)::text AS matched_cash_micros,
      f.coin_cost_basis_micros::text AS coin_cost_basis_micros,
      f.read_evidence, f.content_hash, f.ledger_plan_hash,
      f.tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
      f.tigerbeetle_ledger::integer AS tigerbeetle_ledger,
      f.posted_at IS NOT NULL AS posted
    FROM broker_fee_accounting f
    LEFT JOIN matches m ON m.activity_id = f.activity_id
    LEFT JOIN corrections c ON c.activity_id = f.activity_id
    WHERE f.account_id = ${accountId}
    ORDER BY f.activity_id COLLATE "C"
  `

const invariant = (message: string, cause?: unknown) =>
  new ReconciliationStoreError({
    operation: 'reconcile',
    failure: 'invariant',
    message,
    ...(cause === undefined ? {} : { cause }),
  })
const fromResult = <A, E>(result: Result.Result<A, E>) =>
  Effect.fromResult(result).pipe(Effect.mapError((cause) => invariant('broker fee evidence is invalid', cause)))

export interface BrokerFeeAccounting {
  readonly equityFees: readonly SessionEquityFee[]
  readonly accruals: FeeAccrualRecords
  readonly fees: readonly FeeActivity[]
  readonly plans: readonly LedgerPlan[]
  readonly cashDeltaMicros: string
}

export interface PendingBrokerFeeActivityPosting {
  readonly activityId: string
  readonly ledgerPlanHash: string
  readonly plan: LedgerPlan
  readonly needsPostedAt: boolean
}

export interface PendingBrokerFeeCorrectionPosting {
  readonly correctionId: string
  readonly plan: LedgerPlan
}

export interface PendingBrokerFeePostings {
  readonly accruals: readonly PendingFeeAccrualPosting[]
  readonly activities: readonly PendingBrokerFeeActivityPosting[]
  readonly corrections: readonly PendingBrokerFeeCorrectionPosting[]
}

export interface PreparedBrokerFeeState {
  readonly accounting: BrokerFeeAccounting
  readonly pending: PendingBrokerFeePostings
}

export const emptyPendingBrokerFeePostings: PendingBrokerFeePostings = {
  accruals: [],
  activities: [],
  corrections: [],
}

export const hasPendingBrokerFeePostings = (pending: PendingBrokerFeePostings): boolean =>
  pending.accruals.length > 0 || pending.activities.length > 0 || pending.corrections.length > 0

const prepareCashMatchCorrections = (
  sql: PgClient.PgClient,
  accountId: string,
  observed: readonly Observed<FeeActivity>[],
  stored: readonly StoredBrokerFee[],
  identity: Identity,
) =>
  Effect.gen(function* () {
    if (!stored.some((row) => row.posted && row.data.coinDebit === undefined && row.matched_cash_micros !== '0'))
      return false
    const matches = yield* fromResult(
      Schema.decodeUnknownResult(
        Schema.Array(
          Schema.Struct({
            activityId: Schema.String,
            accrualId: Schema.String,
            activityCashMicros: Schema.String,
            accrualCashMicros: Schema.String,
          }),
        ),
      )(
        yield* sql`SELECT m.activity_id AS "activityId",m.accrual_id AS "accrualId",
        m.activity_cash_micros::text AS "activityCashMicros",m.accrual_cash_micros::text AS "accrualCashMicros"
        FROM broker_fee_accrual_matches m JOIN broker_fee_accounting f ON f.account_id=m.account_id AND f.activity_id=m.activity_id
        WHERE m.account_id=${accountId} AND m.activity_cash_micros IS NOT NULL AND f.posted_at IS NOT NULL
          AND (NOT(f.data ? 'cryptoCashFee') OR m.accrual_cash_micros>m.activity_cash_micros)
          AND NOT EXISTS(SELECT 1 FROM broker_fee_match_corrections c WHERE c.account_id=m.account_id AND c.activity_id=m.activity_id AND c.accrual_id=m.accrual_id)
        ORDER BY m.activity_id COLLATE "C",m.accrual_id COLLATE "C"`,
      ),
    )
    if (matches.length === 0) return false
    const byId = new Map(stored.map((row) => [row.data.activityId, row]))
    const observations = new Map(observed.map((row) => [row.value.activityId, row]))
    for (const { activityId, ...match } of matches) {
      const existing = byId.get(activityId)
      const source = observations.get(activityId)
      if (existing === undefined || source === undefined)
        return yield* invariant('fee correction requires the current provider observation and stored fee')
      const { sourceCreatedAt, ...fee } = yield* fromResult(
        Schema.decodeUnknownResult(ObservedFeeActivitySchema, strictParseOptions)(source.value),
      )
      const readEvidence = yield* fromResult(
        Schema.decodeUnknownResult(FeeReadEvidenceSchema)({
          requestId: source.evidence.requestId,
          status: source.evidence.status,
          contentHash: source.evidence.contentHash,
          observedAt: source.evidence.observedAt,
          ...(sourceCreatedAt === undefined ? {} : { sourceCreatedAt }),
        }),
      )
      const hash = yield* fromResult(canonicalHashV1Result({ schemaVersion: 'bayn.broker-fee.v1', ...fee }))
      if (hash !== existing.content_hash || fee.accountId !== accountId || fee.coinDebit !== undefined)
        return yield* invariant('fee correction provider content differs from the original fee')
      yield* fromResult(verifyBrokerFeeRecordCached(existing, accountId, identity))
      const prepared = yield* fromResult(
        prepareFeeMatchCorrection(
          {
            schemaVersion: fee.cryptoCashFee === true ? 'bayn.fee-match-correction.v2' : 'bayn.fee-match-correction.v1',
            accountId,
            activityId,
            feeContentHash: hash,
            ...match,
            readEvidence,
          },
          identity.ledger,
        ),
      )
      const planHash = yield* fromResult(hashLedgerPlanResult(prepared.plan))
      yield* sql`INSERT INTO broker_fee_match_corrections(correction_id,account_id,activity_id,accrual_id,cash_debit_micros,
        data,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger)
        VALUES(${prepared.correctionId},${accountId},${activityId},${match.accrualId},${prepared.cashDebitMicros},
          ${sql.json(prepared.data)},${prepared.contentHash},${planHash},${identity.clusterId.toString()},${identity.ledger})`
    }
    return true
  })

export interface PrepareFeeActivitiesOptions {
  readonly openingCash?: { readonly cash_micros: string; readonly observed_at: string } | undefined
  readonly fingerprints?: ReconciliationTableFingerprints | undefined
}

const observedMatchesCachedFees = (
  observed: readonly Observed<FeeActivity>[],
  cached: CachedPreparedFees,
  accountId: string,
): boolean => {
  if (observed.length !== cached.storedCount) return false
  const seen = new Set<string>()
  for (const observation of observed) {
    const activityId = observation.value.activityId
    if (seen.has(activityId)) return false
    const existing = cached.storedById.get(activityId)
    if (existing === undefined) return false
    if (!observedFeeMatchesStored(observation, existing.data, existing.read_evidence.sourceCreatedAt, accountId))
      return false
    seen.add(activityId)
  }
  return seen.size === cached.storedCount
}

/** Called inside the account writer fence and reconciliation transaction. */
export const prepareFeeActivitiesTracked = (
  sql: PgClient.PgClient,
  accountId: string,
  observed: readonly Observed<FeeActivity>[],
  identity: Identity,
  options?: PrepareFeeActivitiesOptions,
): Effect.Effect<boolean, ReconciliationStoreError> =>
  Effect.gen(function* () {
    const opening =
      observed.length === 0 ? undefined : (options?.openingCash ?? (yield* readOpeningCash(sql, accountId)))
    if (opening !== undefined && observed.some(({ value }) => brokerFeePredatesOpeningCash(value, opening.observed_at)))
      return yield* invariant(
        'broker fee history predates the opening cash baseline; earlier baseline evidence is required',
      )

    const fingerprints = options?.fingerprints
    const clientCache = fingerprints === undefined ? undefined : getBrokerFeeClientCache(sql)
    const preparedKey =
      fingerprints === undefined
        ? undefined
        : `${fingerprints.feesFp}|${fingerprints.accrualsFp}|${fingerprints.matchesFp}|${fingerprints.correctionsFp}|${fingerprints.txFp}|${fingerprints.intentsFp}|${identity.clusterId.toString()}|${identity.ledger}`

    if (clientCache !== undefined && preparedKey !== undefined) {
      const cached = clientCache.preparedFees.get(accountId)
      if (
        cached !== undefined &&
        cached.key === preparedKey &&
        observedMatchesCachedFees(observed, cached, accountId)
      ) {
        return false
      }
    }

    const assignedCoinQuantities = new Map<string, bigint>()
    const assignedCashAmounts = new Map<string, bigint>()
    const rows = yield* readStoredBrokerFees(sql, accountId)
    const stored = yield* fromResult(
      Schema.decodeUnknownResult(Schema.Array(StoredFeeSchema), strictParseOptions)(rows),
    )
    const insertedCorrections = yield* prepareCashMatchCorrections(sql, accountId, observed, stored, identity)
    const accruals = yield* readFeeAccruals(sql, accountId, identity, insertedCorrections ? undefined : fingerprints)
    const byId = new Map(stored.map((row) => [row.data.activityId, row]))
    const seen = new Set<string>()
    const coinAdjustments = new Map<string, { quantity: bigint; cost: bigint }>()
    const prepared = yield* Effect.forEach(
      [...observed].sort((a, b) => compareCodePoint(a.value.activityId, b.value.activityId)),
      (observation) =>
        Effect.gen(function* () {
          const { sourceCreatedAt, ...fee } = yield* fromResult(
            Schema.decodeUnknownResult(ObservedFeeActivitySchema, strictParseOptions)(observation.value),
          )
          const readEvidence = yield* fromResult(
            Schema.decodeUnknownResult(FeeReadEvidenceSchema)({
              requestId: observation.evidence.requestId,
              status: observation.evidence.status,
              contentHash: observation.evidence.contentHash,
              observedAt: observation.evidence.observedAt,
              ...(sourceCreatedAt === undefined ? {} : { sourceCreatedAt }),
            }),
          )
          const sourceDate = sourceCreatedAt?.slice(0, 10) ?? fee.date
          if (
            fee.accountId !== accountId ||
            seen.has(fee.activityId) ||
            fee.date > observation.evidence.observedAt.slice(0, 10)
          )
            return yield* invariant('broker fee account, uniqueness, or date binding is invalid')
          seen.add(fee.activityId)
          const contentHash = yield* fromResult(canonicalHashV1Result({ schemaVersion: 'bayn.broker-fee.v1', ...fee }))
          const existing = byId.get(fee.activityId)
          if (
            existing?.read_evidence.sourceCreatedAt !== undefined &&
            existing.read_evidence.sourceCreatedAt !== sourceCreatedAt
          )
            return yield* invariant('broker fee source timestamp changed')
          if (existing !== undefined) {
            yield* fromResult(verifyBrokerFeeRecordCached(existing, accountId, identity))
            if (existing.content_hash !== contentHash)
              return yield* invariant('durable broker fee changed its economic content')
            return {
              fee,
              coinCostBasisMicros: existing.coin_cost_basis_micros,
              readEvidence,
              planHash: existing.ledger_plan_hash,
              contentHash,
              existing,
              matches: [] as readonly {
                readonly accrualId: string
                readonly coinQuantityAtoms: string | null
                readonly activityCashMicros: string | null
                readonly accrualCashMicros: string | null
              }[],
            }
          }

          const matches: {
            readonly accrualId: string
            readonly coinQuantityAtoms: string | null
            readonly activityCashMicros: string | null
            readonly accrualCashMicros: string | null
          }[] = []
          let ledgerCashDelta = BigInt(fee.netAmountMicros)
          let coinCostBasisMicros: string | null = null
          if (fee.coinDebit !== undefined) {
            if (fee.netAmountMicros !== '0') return yield* invariant('coin fee cannot change cash')
            const coin = fee.coinDebit
            let debit = BigInt(coin.quantityAtoms)
            for (const accrual of accruals) {
              if (
                accrual.data.kind !== 'COIN' ||
                accrual.data.symbol !== coin.symbol ||
                accrual.settlement_date !== sourceDate
              )
                continue
              const available =
                BigInt(accrual.coin_quantity_atoms ?? '0') -
                BigInt(accrual.matched_coin_quantity_atoms) -
                (assignedCoinQuantities.get(accrual.accrualId) ?? 0n)
              const matched = available < debit ? available : debit
              if (matched <= 0n) continue
              matches.push({
                accrualId: accrual.accrualId,
                coinQuantityAtoms: matched.toString(),
                activityCashMicros: null,
                accrualCashMicros: null,
              })
              assignedCoinQuantities.set(
                accrual.accrualId,
                (assignedCoinQuantities.get(accrual.accrualId) ?? 0n) + matched,
              )
              debit -= matched
            }
            coinCostBasisMicros = '0'
            if (debit > 0n) {
              const balances = yield* sql<Record<string, unknown>>`
                WITH fee_matches AS (
                  SELECT activity_id, sum(coin_quantity_atoms) AS matched_qty
                  FROM broker_fee_accrual_matches
                  WHERE account_id = ${accountId}
                  GROUP BY activity_id
                ), debits AS (
                  SELECT
                    (${jsonbNumeric('f.data', FeeDataJsonbPaths.coinDebitQuantityAtoms)} - COALESCE(m.matched_qty, 0)) AS quantity_atoms,
                    f.coin_cost_basis_micros AS cost_basis_micros
                  FROM broker_fee_accounting f
                  LEFT JOIN fee_matches m ON m.activity_id = f.activity_id
                  WHERE f.account_id = ${accountId} AND f.data ? 'coinDebit' AND ${jsonbText('f.data', FeeDataJsonbPaths.coinDebitSymbol)} = ${coin.symbol}
                  UNION ALL
                  SELECT coin_quantity_atoms AS quantity_atoms, expense_micros AS cost_basis_micros
                  FROM broker_fee_accruals
                  WHERE account_id = ${accountId} AND kind = 'COIN' AND symbol = ${coin.symbol}
                )
                SELECT
                  COALESCE((SELECT sum(quantity_delta_atoms) FROM accounting_transactions WHERE account_id = ${accountId} AND symbol = ${coin.symbol}), 0)::text AS quantity,
                  COALESCE((SELECT sum(cost_basis_delta_micros) FROM accounting_transactions WHERE account_id = ${accountId} AND symbol = ${coin.symbol}), 0)::text AS cost,
                  COALESCE((SELECT sum(quantity_atoms) FROM debits), 0)::text AS deducted_quantity,
                  COALESCE((SELECT sum(cost_basis_micros) FROM debits), 0)::text AS deducted_cost
              `
              const [balance] = yield* fromResult(
                Schema.decodeUnknownResult(
                  Schema.Tuple([
                    Schema.Struct({
                      quantity: Schema.String,
                      cost: Schema.String,
                      deducted_quantity: Schema.String,
                      deducted_cost: Schema.String,
                    }),
                  ]),
                  strictParseOptions,
                )(balances),
              )
              const adjustment = coinAdjustments.get(coin.symbol) ?? { quantity: 0n, cost: 0n }
              const quantity = BigInt(balance.quantity) - BigInt(balance.deducted_quantity) - adjustment.quantity
              const cost = BigInt(balance.cost) - BigInt(balance.deducted_cost) - adjustment.cost
              if (quantity < debit || cost < 0n) return yield* invariant('coin fee exceeds accounted inventory')
              const removed = debit === quantity ? cost : (cost * debit + quantity / 2n) / quantity
              coinCostBasisMicros = removed.toString()
              coinAdjustments.set(coin.symbol, {
                quantity: adjustment.quantity + debit,
                cost: adjustment.cost + removed,
              })
            }
          }
          if (fee.cryptoCashFee === true && ledgerCashDelta < 0n) {
            let remaining = -ledgerCashDelta
            for (const accrual of accruals) {
              if (accrual.data.kind !== 'CASH' || accrual.settlement_date !== sourceDate) continue
              const available =
                BigInt(accrual.cash_debit_micros ?? '0') -
                BigInt(accrual.matched_cash_micros) -
                (assignedCashAmounts.get(accrual.accrualId) ?? 0n)
              const covered = remaining < available ? remaining : available
              if (covered <= 0n) continue
              matches.push({
                accrualId: accrual.accrualId,
                coinQuantityAtoms: null,
                activityCashMicros: covered.toString(),
                accrualCashMicros: covered.toString(),
              })
              assignedCashAmounts.set(accrual.accrualId, (assignedCashAmounts.get(accrual.accrualId) ?? 0n) + covered)
              remaining -= covered
              ledgerCashDelta += covered
            }
          }
          const plan =
            fee.coinDebit === undefined
              ? brokerFeeLedgerPlan(accountId, fee.activityId, ledgerCashDelta.toString(), identity.ledger)
              : coinFeeLedgerPlan(
                  accountId,
                  fee.activityId,
                  fee.coinDebit.symbol,
                  coinCostBasisMicros ?? '0',
                  identity.ledger,
                )
          const planHash = yield* fromResult(hashLedgerPlanResult(plan))
          return { fee, coinCostBasisMicros, readEvidence, planHash, contentHash, existing, matches }
        }),
    )
    if (stored.some((row) => !seen.has(row.data.activityId)))
      return yield* invariant('broker fee history omitted previously accounted activity')
    let insertedFees = false
    for (const { fee, coinCostBasisMicros, readEvidence, planHash, contentHash, existing, matches } of prepared) {
      if (existing === undefined) {
        insertedFees = true
        yield* sql`
        INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,coin_cost_basis_micros,data,read_evidence,content_hash,
          ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at)
        VALUES(${accountId},${fee.activityId},${fee.date},${fee.netAmountMicros},${coinCostBasisMicros},${sql.json(fee)},${sql.json(readEvidence)},${contentHash},
          ${planHash},${identity.clusterId.toString()},${identity.ledger},${readEvidence.observedAt})
      `
        for (const match of matches)
          yield* sql`INSERT INTO broker_fee_accrual_matches(accrual_id,account_id,activity_id,coin_quantity_atoms,activity_cash_micros,accrual_cash_micros)
          VALUES(${match.accrualId},${accountId},${fee.activityId},${match.coinQuantityAtoms},${match.activityCashMicros},${match.accrualCashMicros})`
      }
    }
    const mutated = insertedCorrections || insertedFees
    if (!mutated && clientCache !== undefined && preparedKey !== undefined) {
      clientCache.preparedFees.set(accountId, {
        key: preparedKey,
        storedById: byId,
        storedCount: stored.length,
      })
    }
    return mutated
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ReconciliationStoreError
        ? cause
        : new ReconciliationStoreError({
            operation: 'reconcile',
            failure: 'query',
            message: 'broker fee persistence failed',
            cause,
          }),
    ),
  )

export const prepareFeeActivities = (
  sql: PgClient.PgClient,
  accountId: string,
  observed: readonly Observed<FeeActivity>[],
  identity: Identity,
): Effect.Effect<void, ReconciliationStoreError> =>
  prepareFeeActivitiesTracked(sql, accountId, observed, identity).pipe(Effect.asVoid)

export const readBrokerFeeState = (
  sql: PgClient.PgClient,
  accountId: string,
  identity: Identity,
  fingerprints?: ReconciliationTableFingerprints,
): Effect.Effect<PreparedBrokerFeeState, ReconciliationStoreError> =>
  Effect.gen(function* () {
    const clientCache = fingerprints === undefined ? undefined : getBrokerFeeClientCache(sql)
    const cacheKey =
      fingerprints === undefined
        ? undefined
        : `${fingerprints.feesFp}|${fingerprints.accrualsFp}|${fingerprints.matchesFp}|${fingerprints.correctionsFp}|${fingerprints.acksFp}|${fingerprints.txFp}|${fingerprints.intentsFp}|${identity.clusterId.toString()}|${identity.ledger}`
    if (clientCache !== undefined && cacheKey !== undefined) {
      const cached = clientCache.postedFees.get(accountId)
      if (cached !== undefined && cached.key === cacheKey) {
        return {
          accounting: {
            accruals: [...cached.result.accruals],
            fees: [...cached.result.fees],
            equityFees: cached.result.equityFees,
            plans: [...cached.result.plans],
            cashDeltaMicros: cached.result.cashDeltaMicros,
          },
          pending: emptyPendingBrokerFeePostings,
        }
      }
    }

    const accrualState = yield* readFeeAccrualState(sql, accountId, identity, fingerprints)
    const rows = yield* fromResult(
      Schema.decodeUnknownResult(
        Schema.Array(StoredFeeSchema),
        strictParseOptions,
      )(yield* readStoredBrokerFees(sql, accountId)),
    )
    const acknowledged = yield* readAcknowledgedFeePostings(sql, accountId, FeePostingKind.Activity)
    const fees: FeeActivity[] = []
    const equityFees: SessionEquityFee[] = []
    const plans: LedgerPlan[] = []
    const pendingActivities: PendingBrokerFeeActivityPosting[] = []
    const pendingCorrections: PendingBrokerFeeCorrectionPosting[] = []
    let cashDelta = 0n
    for (const row of rows) {
      const verified = yield* fromResult(verifyBrokerFeeRecordCached(row, accountId, identity))
      const plan = verified.originalPlan
      if (!row.posted || !acknowledged.has(row.data.activityId)) {
        pendingActivities.push({
          activityId: row.data.activityId,
          ledgerPlanHash: row.ledger_plan_hash,
          plan,
          needsPostedAt: !row.posted,
        })
      }
      for (const correction of verified.corrections) {
        if (!correction.record.posted) {
          pendingCorrections.push({
            correctionId: correction.record.correction_id,
            plan: correction.plan,
          })
        }
        plans.push(correction.plan)
      }
      fees.push(row.data)
      if (row.data.coinDebit === undefined && row.data.cryptoCashFee !== true)
        equityFees.push(Object.freeze({ ...row.data, availableAt: row.read_evidence.observedAt }))
      plans.push(plan)
      cashDelta += BigInt(verified.cashDeltaMicros)
    }
    const pending: PendingBrokerFeePostings = {
      accruals: accrualState.pending,
      activities: pendingActivities,
      corrections: pendingCorrections,
    }
    const accounting: BrokerFeeAccounting = {
      accruals: accrualState.records,
      fees,
      equityFees: Object.freeze(equityFees),
      plans,
      cashDeltaMicros: cashDelta.toString(),
    }
    if (clientCache !== undefined && cacheKey !== undefined && !hasPendingBrokerFeePostings(pending)) {
      clientCache.postedFees.set(accountId, {
        key: cacheKey,
        result: {
          accruals: Object.freeze([...accounting.accruals]),
          fees: Object.freeze([...accounting.fees]),
          equityFees: accounting.equityFees,
          plans: Object.freeze([...accounting.plans]),
          cashDeltaMicros: accounting.cashDeltaMicros,
        },
      })
    }
    return { accounting, pending }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ReconciliationStoreError
        ? cause
        : new ReconciliationStoreError({
            operation: 'reconcile',
            failure: 'query',
            message: 'Prepared broker fee read failed',
            cause,
          }),
    ),
  )

export const postPendingBrokerFeePlans = (
  journal: JournalService,
  pending: PendingBrokerFeePostings,
): Effect.Effect<void, ReconciliationStoreError> =>
  Effect.gen(function* () {
    yield* postPendingFeeAccrualPlans(journal, pending.accruals)
    for (const activity of pending.activities) {
      if (activity.plan.transfers.length > 0)
        yield* journal.post(activity.plan).pipe(
          Effect.mapError(
            (cause) =>
              new ReconciliationStoreError({
                operation: 'reconcile',
                failure: 'ledger',
                message: 'Broker fee ledger posting failed',
                cause,
              }),
          ),
        )
    }
    for (const correction of pending.corrections) {
      yield* journal.post(correction.plan).pipe(
        Effect.mapError(
          (cause) =>
            new ReconciliationStoreError({
              operation: 'reconcile',
              failure: 'ledger',
              message: 'Fee match correction ledger posting failed',
              cause,
            }),
        ),
      )
    }
  })

export const acknowledgePostedBrokerFeePlans = (
  sql: PgClient.PgClient,
  accountId: string,
  pending: PendingBrokerFeePostings,
): Effect.Effect<{ readonly accrualsPostedChanged: boolean; readonly mutated: boolean }, ReconciliationStoreError> =>
  !hasPendingBrokerFeePostings(pending)
    ? Effect.succeed({ accrualsPostedChanged: false, mutated: false })
    : Effect.gen(function* () {
        const accrualAck = yield* acknowledgePostedFeeAccruals(sql, accountId, pending.accruals)
        let mutated = accrualAck.mutated
        if (pending.activities.length > 0) {
          const acknowledged = yield* readAcknowledgedFeePostings(sql, accountId, FeePostingKind.Activity)
          for (const activity of pending.activities) {
            if (activity.needsPostedAt) {
              yield* sql`UPDATE broker_fee_accounting SET posted_at=clock_timestamp()
                WHERE account_id=${accountId} AND activity_id=${activity.activityId} AND posted_at IS NULL`
              mutated = true
            }
            if (!acknowledged.has(activity.activityId)) {
              yield* acknowledgeFeePosting(
                sql,
                accountId,
                FeePostingKind.Activity,
                activity.activityId,
                activity.ledgerPlanHash,
              )
              acknowledged.add(activity.activityId)
              mutated = true
            }
          }
        }
        for (const correction of pending.corrections) {
          yield* sql`UPDATE broker_fee_match_corrections SET posted_at=clock_timestamp()
            WHERE account_id=${accountId} AND correction_id=${correction.correctionId} AND posted_at IS NULL`
          mutated = true
        }
        return { accrualsPostedChanged: accrualAck.postedChanged, mutated }
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof ReconciliationStoreError
            ? cause
            : new ReconciliationStoreError({
                operation: 'reconcile',
                failure: 'query',
                message: 'Prepared broker fee posting failed',
                cause,
              }),
        ),
      )

/** Prepared rows and receipt matches must commit before this phase posts ledger transfers. */
export const postBrokerFeePlans = (
  sql: PgClient.PgClient,
  journal: JournalService,
  accountId: string,
  identity: Identity,
  mode: 'post' | 'verify-only' = 'post',
  fingerprints?: ReconciliationTableFingerprints,
): Effect.Effect<BrokerFeeAccounting, ReconciliationStoreError> =>
  Effect.gen(function* () {
    const { accounting, pending } = yield* readBrokerFeeState(sql, accountId, identity, fingerprints)
    if (!hasPendingBrokerFeePostings(pending)) return accounting
    if (mode === 'verify-only') {
      if (pending.accruals.length > 0)
        return yield* invariant('Fee accrual posting requires an independently committed preparation')
      if (pending.activities.length > 0)
        return yield* invariant('Broker fee posting requires an independently committed preparation')
      return yield* invariant('Fee correction posting requires an independently committed preparation')
    }
    yield* postPendingBrokerFeePlans(journal, pending)
    const { accrualsPostedChanged } = yield* acknowledgePostedBrokerFeePlans(sql, accountId, pending)
    if (!accrualsPostedChanged) return accounting
    const accruals = yield* readFeeAccruals(sql, accountId, identity)
    return { ...accounting, accruals }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ReconciliationStoreError
        ? cause
        : new ReconciliationStoreError({
            operation: 'reconcile',
            failure: 'query',
            message: 'Prepared broker fee posting failed',
            cause,
          }),
    ),
  )
