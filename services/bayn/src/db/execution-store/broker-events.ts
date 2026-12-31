import { types } from 'node:util'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import type { BrokerEventInput, FillEventInput, PositionSnapshotInput } from '../../broker/observations'
import { Broker } from '../../execution/contracts'
import type { WriterFenceService } from '../../execution/writer-fence'
import { isSha256, isStrictNonEmptyString, isUtcSourceTimestamp } from '../../schemas'
import type { EventReceipt, ExecutionStoreError, HistoryEventInput, PositionSnapshotReceipt } from './contract'
import {
  decideBrokerEventAppend,
  decideBrokerEventAppendSingle,
  decideNextSourceSequence,
  decideOrderVersion,
  decidePositionSnapshotInsert,
  finishPositionSnapshot,
  planPositionSnapshot,
  selectLatestOrderVersions,
  validateStoredPositionSnapshot,
  type OrderVersionDecision,
} from '../../execution/store-decisions'
import { failExecutionStore, liftStoreDecision, runExecutionOperation } from './errors'
import {
  decodeBrokerEvent,
  decodeCompleteHistoryFingerprintRows,
  decodeCompleteHistorySteadyStateRows,
  decodeCurrentOrderVersionRows,
  decodeEventIdRows,
  decodeEventInput,
  decodeEventRows,
  decodeFillBatchLookupRows,
  decodeHistoryEventRows,
  decodeLastSequence,
  decodePositionSnapshotInput,
  decodePositionSnapshotRows,
  decodeSnapshotIdRows,
  type CompleteHistoryFingerprintRow,
  type EventRow,
  type HistoryEventRow,
} from '../../execution/store-rows'

const COMPLETE_HISTORY_FAST_PATH_MIN_INPUTS = 32
const MAX_COMPLETE_HISTORY_CACHE_ACCOUNTS = 32

type OrderHistoryInput = Extract<BrokerEventInput, { readonly _tag: 'Order' }>
type FillHistoryInput = Extract<BrokerEventInput, { readonly _tag: 'Fill' }>
type NormalizedOrderPayload = OrderHistoryInput['order']

const KNOWN_ORDER_KEYS = new Set([
  'schemaVersion',
  'accountId',
  'brokerOrderId',
  'clientOrderId',
  'parentBrokerOrderId',
  'intentId',
  'symbol',
  'side',
  'orderType',
  'timeInForce',
  'quantityAtoms',
  'notionalMicros',
  'filledQuantityAtoms',
  'limitPriceMicros',
  'stopPriceMicros',
  'status',
  'observedAt',
])

const isCacheableSourceEventId = (sourceEventId: string): boolean =>
  !sourceEventId.startsWith('account:') && !sourceEventId.startsWith('position:')

interface VerifiedOrderSnapshot {
  readonly keyCount: number
  readonly hasObservedAt: boolean
  readonly schemaVersion: NormalizedOrderPayload['schemaVersion']
  readonly accountId: NormalizedOrderPayload['accountId']
  readonly brokerOrderId: NormalizedOrderPayload['brokerOrderId']
  readonly clientOrderId: NormalizedOrderPayload['clientOrderId']
  readonly parentBrokerOrderId: NormalizedOrderPayload['parentBrokerOrderId']
  readonly intentId: NormalizedOrderPayload['intentId']
  readonly symbol: NormalizedOrderPayload['symbol']
  readonly side: NormalizedOrderPayload['side']
  readonly orderType: NormalizedOrderPayload['orderType']
  readonly timeInForce: NormalizedOrderPayload['timeInForce']
  readonly quantityAtoms: NormalizedOrderPayload['quantityAtoms']
  readonly notionalMicros: NormalizedOrderPayload['notionalMicros']
  readonly filledQuantityAtoms: NormalizedOrderPayload['filledQuantityAtoms']
  readonly limitPriceMicros: NormalizedOrderPayload['limitPriceMicros']
  readonly stopPriceMicros: NormalizedOrderPayload['stopPriceMicros']
  readonly status: NormalizedOrderPayload['status']
}

const isPlainKnownOrder = (order: NormalizedOrderPayload): boolean => {
  if (typeof order !== 'object' || order === null || types.isProxy(order)) return false
  if (Object.getPrototypeOf(order) !== Object.prototype) return false
  const keys = Object.keys(order)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!
    if (!KNOWN_ORDER_KEYS.has(key)) return false
    const desc = Object.getOwnPropertyDescriptor(order, key)
    if (desc === undefined || !('value' in desc)) return false
  }
  return true
}

const snapshotOfOrder = (order: NormalizedOrderPayload): VerifiedOrderSnapshot | undefined => {
  if (!isPlainKnownOrder(order)) return undefined
  return {
    keyCount: Object.keys(order).length,
    hasObservedAt: Object.prototype.hasOwnProperty.call(order, 'observedAt'),
    schemaVersion: order.schemaVersion,
    accountId: order.accountId,
    brokerOrderId: order.brokerOrderId,
    clientOrderId: order.clientOrderId,
    parentBrokerOrderId: order.parentBrokerOrderId,
    intentId: order.intentId,
    symbol: order.symbol,
    side: order.side,
    orderType: order.orderType,
    timeInForce: order.timeInForce,
    quantityAtoms: order.quantityAtoms,
    notionalMicros: order.notionalMicros,
    filledQuantityAtoms: order.filledQuantityAtoms,
    limitPriceMicros: order.limitPriceMicros,
    stopPriceMicros: order.stopPriceMicros,
    status: order.status,
  }
}

const matchesOrderSnapshot = (snapshot: VerifiedOrderSnapshot, order: NormalizedOrderPayload): boolean =>
  isPlainKnownOrder(order) &&
  Object.keys(order).length === snapshot.keyCount &&
  Object.prototype.hasOwnProperty.call(order, 'observedAt') === snapshot.hasObservedAt &&
  snapshot.schemaVersion === order.schemaVersion &&
  snapshot.accountId === order.accountId &&
  snapshot.brokerOrderId === order.brokerOrderId &&
  snapshot.clientOrderId === order.clientOrderId &&
  snapshot.parentBrokerOrderId === order.parentBrokerOrderId &&
  snapshot.intentId === order.intentId &&
  snapshot.symbol === order.symbol &&
  snapshot.side === order.side &&
  snapshot.orderType === order.orderType &&
  snapshot.timeInForce === order.timeInForce &&
  snapshot.quantityAtoms === order.quantityAtoms &&
  snapshot.notionalMicros === order.notionalMicros &&
  snapshot.filledQuantityAtoms === order.filledQuantityAtoms &&
  snapshot.limitPriceMicros === order.limitPriceMicros &&
  snapshot.stopPriceMicros === order.stopPriceMicros &&
  snapshot.status === order.status

interface VerifiedOrderHistoryEntry {
  readonly sourceEventId: string
  readonly contentHash: string
  readonly sourceTimestamp: string
  readonly equivalentOrderSnapshot?: VerifiedOrderSnapshot
}

interface CachedCompleteHistory {
  readonly fps: CompleteHistoryFingerprintRow
  readonly ordersByBrokerOrderId: Map<string, VerifiedOrderHistoryEntry>
  readonly fillsBySourceEventId: Map<string, string>
}

interface SubsetVerifiedComplete {
  readonly exactOrders: Map<string, OrderHistoryInput>
  readonly equivalentOrders: Map<string, OrderHistoryInput>
  readonly fills: Map<string, string>
}

const completeHistoryFingerprintsMatch = (
  left: CompleteHistoryFingerprintRow,
  right: CompleteHistoryFingerprintRow,
): boolean =>
  left.tables_fp === right.tables_fp &&
  left.orders_fp === right.orders_fp &&
  left.fills_fp === right.fills_fp &&
  left.tx_fp === right.tx_fp &&
  left.rcpt_fp === right.rcpt_fp &&
  left.events_fp === right.events_fp

export interface BrokerEventInterpreter {
  readonly completeHistory: (
    inputs: readonly HistoryEventInput[],
  ) => Effect.Effect<ReadonlySet<string>, ExecutionStoreError>
  readonly appendFills: (
    inputs: readonly FillEventInput[],
  ) => Effect.Effect<readonly EventReceipt[], ExecutionStoreError>
  readonly ingest: (input: BrokerEventInput) => Effect.Effect<EventReceipt, ExecutionStoreError>
  readonly ingestPositions: (
    input: PositionSnapshotInput,
  ) => Effect.Effect<PositionSnapshotReceipt, ExecutionStoreError>
}

export const makeBrokerEventInterpreter = (
  sql: PgClient.PgClient,
  writerFence: WriterFenceService,
): BrokerEventInterpreter => {
  const completeHistoryCache = new Map<string, CachedCompleteHistory>()

  const getCachedCompleteHistory = (key: string): CachedCompleteHistory | undefined => {
    const entry = completeHistoryCache.get(key)
    if (entry === undefined) return undefined
    completeHistoryCache.delete(key)
    completeHistoryCache.set(key, entry)
    return entry
  }

  const setCachedCompleteHistory = (key: string, entry: CachedCompleteHistory): void => {
    if (completeHistoryCache.has(key)) completeHistoryCache.delete(key)
    completeHistoryCache.set(key, entry)
    if (completeHistoryCache.size > MAX_COMPLETE_HISTORY_CACHE_ACCOUNTS) {
      const oldest = completeHistoryCache.keys().next()
      if (oldest.done !== true) completeHistoryCache.delete(oldest.value)
    }
  }

  const readCurrentOrderVersions = (broker: Broker, accountId: string, brokerOrderIds: readonly string[]) =>
    brokerOrderIds.length === 0
      ? Effect.succeed([])
      : sql<Record<string, unknown>>`
          SELECT
            latest.event_id, latest.content_hash, latest.broker_order_id,
            latest.source_event_id, latest.source_sequence, latest.broker_updated_at
          FROM (SELECT DISTINCT unnest(${brokerOrderIds}::text[]) AS broker_order_id) AS target
          CROSS JOIN LATERAL (
            SELECT
              event.event_id,
              event.normalized_content_hash AS content_hash,
              observed_order.broker_order_id,
              event.source_event_id,
              event.source_sequence::text AS source_sequence,
              observed_order.broker_updated_at
            FROM (
              SELECT event_id, broker_order_id, broker_updated_at
              FROM orders
              WHERE account_id = ${accountId} AND broker_order_id = target.broker_order_id
              ORDER BY broker_updated_at COLLATE "C" DESC
              FETCH FIRST 1 ROW WITH TIES
            ) AS observed_order
            JOIN broker_events AS event ON event.event_id = observed_order.event_id
            WHERE event.broker = ${broker}
              AND event.account_id = ${accountId}
              AND event.event_kind = 'ORDER'
            ORDER BY event.source_sequence DESC, event.event_id COLLATE "C" DESC
            LIMIT 1
          ) AS latest
          ORDER BY latest.broker_order_id
        `.pipe(Effect.flatMap(decodeCurrentOrderVersionRows))

  const readCompleteHistoryFingerprints = (broker: Broker, accountId: string) =>
    sql<Record<string, unknown>>`
      WITH acct_tx AS MATERIALIZED (
        SELECT ctid, xmin, cmin, broker_event_id
        FROM accounting_transactions
        WHERE account_id = ${accountId}
      )
      SELECT
        'orders'::regclass::oid::text || ':' ||
        'fills'::regclass::oid::text || ':' ||
        'broker_events'::regclass::oid::text || ':' ||
        'accounting_transactions'::regclass::oid::text || ':' ||
        'accounting_receipts'::regclass::oid::text AS tables_fp,
        (
          SELECT count(*)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
          FROM orders
          WHERE account_id = ${accountId}
        ) AS orders_fp,
        (
          SELECT count(*)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
          FROM fills
          WHERE account_id = ${accountId}
        ) AS fills_fp,
        (
          SELECT count(*)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
          FROM acct_tx
        ) AS tx_fp,
        (
          SELECT count(*)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(r.ctid, r.xmin::text::bigint)), 0)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(r.ctid, r.cmin::text::bigint + 1)), 0)::text
          FROM accounting_receipts AS r
          JOIN acct_tx AS t ON t.broker_event_id = r.broker_event_id
        ) AS rcpt_fp,
        (
          SELECT count(*)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(e.ctid, e.xmin::text::bigint)), 0)::text || ':' ||
            COALESCE(bit_xor(hashtidextended(e.ctid, e.cmin::text::bigint + 1)), 0)::text
          FROM broker_events AS e
          WHERE e.broker = ${broker}
            AND e.account_id = ${accountId}
            AND (
              e.event_kind NOT IN ('ACCOUNT', 'POSITION')
              OR (e.source_event_id NOT LIKE 'account:%' AND e.source_event_id NOT LIKE 'position:%')
            )
        ) AS events_fp
    `.pipe(
      Effect.flatMap(decodeCompleteHistoryFingerprintRows),
      Effect.map(([row]) => row),
    )

  const completeHistorySubset = (
    broker: Broker,
    accountId: string,
    subsetInputs: readonly HistoryEventInput[],
    subsetLatestOrderInputs: readonly OrderHistoryInput[],
    complete: Set<string>,
    verified?: SubsetVerifiedComplete,
  ) =>
    Effect.gen(function* () {
      if (subsetInputs.length === 0) return
      const brokerOrderIds = subsetLatestOrderInputs.map((input) => input.order.brokerOrderId)
      const currentOrders = new Map(
        (yield* readCurrentOrderVersions(broker, accountId, brokerOrderIds)).map((row) => [row.broker_order_id, row]),
      )
      const latest = new Set<HistoryEventInput>(subsetLatestOrderInputs)
      const orderVersions = new Map<HistoryEventInput, OrderVersionDecision['_tag']>()
      const bySourceId = new Map<string, HistoryEventRow>()
      const remainingSourceIds = new Set<string>()
      for (const input of subsetInputs) {
        if (input._tag === 'Order') {
          const current = currentOrders.get(input.order.brokerOrderId)
          const versionResult = decideOrderVersion(input, current)
          if (Result.isFailure(versionResult)) {
            return yield* liftStoreDecision('ingest', Result.fail(versionResult.failure))
          }
          const version = versionResult.success
          orderVersions.set(input, version._tag)
          if (version._tag === 'RetainEquivalentOrderVersion') {
            // The retained version proves order contents but cannot rule out reuse of the exact REST source ID.
            remainingSourceIds.add(input.sourceEventId)
            continue
          }
          if (
            version._tag === 'AcceptOrderVersion' &&
            current !== undefined &&
            current.source_event_id === input.sourceEventId
          ) {
            // Query 1 joined orders with broker_events (event_kind = 'ORDER'), proving the unique source row
            // and payload presence without re-reading it in Query 2.
            bySourceId.set(current.source_event_id, {
              event_id: current.event_id,
              event_kind: 'ORDER',
              content_hash: current.content_hash,
              source_event_id: current.source_event_id,
              source_sequence: current.source_sequence,
              payload_exists: true,
              accounting_complete: false,
            })
            continue
          }
        }
        remainingSourceIds.add(input.sourceEventId)
      }

      const querySourceIds = [...remainingSourceIds]
      if (querySourceIds.length > 0) {
        const rows = yield* sql<Record<string, unknown>>`
          SELECT event.event_id, event.event_kind, event.normalized_content_hash AS content_hash,
            event.source_event_id, event.source_sequence::text AS source_sequence,
            CASE event.event_kind
              WHEN 'ORDER' THEN historical_order.event_id IS NOT NULL
              WHEN 'FILL' THEN historical_fill.event_id IS NOT NULL
              ELSE false
            END AS payload_exists,
            (historical_transaction.transaction_id IS NOT NULL
              AND historical_receipt.receipt_id IS NOT NULL) AS accounting_complete
          FROM broker_events AS event
          LEFT JOIN orders AS historical_order ON historical_order.event_id = event.event_id
          LEFT JOIN fills AS historical_fill ON historical_fill.event_id = event.event_id
          LEFT JOIN accounting_transactions AS historical_transaction
            ON historical_transaction.broker_event_id = event.event_id
          LEFT JOIN accounting_receipts AS historical_receipt
            ON historical_receipt.broker_event_id = event.event_id
          WHERE event.broker = ${broker}
            AND event.account_id = ${accountId}
            AND event.source_event_id = ANY(${querySourceIds}::text[])
        `.pipe(Effect.flatMap(decodeHistoryEventRows))
        for (const row of rows) bySourceId.set(row.source_event_id, row)
      }

      for (const input of subsetInputs) {
        const row = bySourceId.get(input.sourceEventId)
        const version = orderVersions.get(input)
        // A stale non-latest input can only replay an exact durable row.
        if (version === 'SupersedeOrderVersion' && (row === undefined || latest.has(input))) {
          return yield* failExecutionStore(
            'ingest',
            'conflict',
            'broker history order is older than the retained provider version',
          )
        }
        if (version === 'RetainEquivalentOrderVersion' && row === undefined) {
          complete.add(input.sourceEventId)
          if (verified !== undefined && input._tag === 'Order') {
            verified.equivalentOrders.set(input.order.brokerOrderId, input)
          }
          continue
        }
        const decisionResult = decideBrokerEventAppendSingle(input, row)
        if (Result.isFailure(decisionResult)) {
          return yield* liftStoreDecision('ingest', Result.fail(decisionResult.failure))
        }
        if (decisionResult.success._tag !== 'ReplayBrokerEvent') continue
        if (row === undefined || !row.payload_exists) {
          return yield* failExecutionStore('ingest', 'invariant', 'stored broker history payload is missing')
        }
        if (input._tag === 'Order') {
          complete.add(input.sourceEventId)
          if (verified !== undefined && version === 'AcceptOrderVersion') {
            verified.exactOrders.set(input.order.brokerOrderId, input)
          }
        } else if (row.accounting_complete) {
          complete.add(input.sourceEventId)
          if (verified !== undefined) {
            verified.fills.set(input.sourceEventId, input.contentHash)
          }
        }
      }
    })

  const completeHistory = (
    inputs: readonly HistoryEventInput[],
  ): Effect.Effect<ReadonlySet<string>, ExecutionStoreError> =>
    runExecutionOperation(
      'ingest',
      Effect.gen(function* () {
        const first = inputs[0]
        if (first === undefined) return new Set<string>()
        if (inputs.some((input) => input.broker !== first.broker || input.accountId !== first.accountId)) {
          return yield* failExecutionStore('ingest', 'invariant', 'broker history spans multiple accounts')
        }
        const inputSources = new Map<string, HistoryEventInput>()
        for (const input of inputs) {
          const previous = inputSources.get(input.sourceEventId)
          if (previous !== undefined && (previous._tag !== input._tag || previous.contentHash !== input.contentHash)) {
            return yield* failExecutionStore(
              'ingest',
              'conflict',
              'broker source identity was reused with different content',
            )
          }
          inputSources.set(input.sourceEventId, input)
        }

        return yield* writerFence.transaction(
          Effect.gen(function* () {
            yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${first.broker}:${first.accountId}`}, 0))`
            const orderInputs = inputs.filter((input): input is OrderHistoryInput => input._tag === 'Order')
            const latestOrderInputs = yield* liftStoreDecision('ingest', selectLatestOrderVersions(orderInputs))
            const complete = new Set<string>()

            if (inputs.length < COMPLETE_HISTORY_FAST_PATH_MIN_INPUTS) {
              yield* completeHistorySubset(first.broker, first.accountId, inputs, latestOrderInputs, complete)
              return complete
            }

            const latestByBrokerOrderId = new Map<string, OrderHistoryInput>()
            const orderBrokerIdBySourceId = new Map<string, string>()
            const multiVersionBrokerOrderIds = new Set<string>()
            for (const input of latestOrderInputs) {
              latestByBrokerOrderId.set(input.order.brokerOrderId, input)
              const previousBrokerOrderId = orderBrokerIdBySourceId.get(input.sourceEventId)
              if (previousBrokerOrderId !== undefined && previousBrokerOrderId !== input.order.brokerOrderId) {
                multiVersionBrokerOrderIds.add(previousBrokerOrderId)
                multiVersionBrokerOrderIds.add(input.order.brokerOrderId)
              } else {
                orderBrokerIdBySourceId.set(input.sourceEventId, input.order.brokerOrderId)
              }
            }
            for (const input of orderInputs) {
              const latestInput = latestByBrokerOrderId.get(input.order.brokerOrderId)
              if (
                latestInput === undefined ||
                input.sourceEventId !== latestInput.sourceEventId ||
                input.sourceTimestamp !== latestInput.sourceTimestamp ||
                input.contentHash !== latestInput.contentHash
              ) {
                multiVersionBrokerOrderIds.add(input.order.brokerOrderId)
              }
            }

            const matchesCachedOrder = (
              input: OrderHistoryInput,
              entry: VerifiedOrderHistoryEntry | undefined,
            ): boolean =>
              entry !== undefined &&
              entry.sourceEventId === input.sourceEventId &&
              entry.contentHash === input.contentHash &&
              entry.sourceTimestamp === input.sourceTimestamp &&
              (entry.equivalentOrderSnapshot === undefined ||
                matchesOrderSnapshot(entry.equivalentOrderSnapshot, input.order))

            const cacheKey = `${first.broker}:${first.accountId}`
            const cached = getCachedCompleteHistory(cacheKey)
            if (cached !== undefined) {
              const cachedHits: HistoryEventInput[] = []
              const uncachedInputs: HistoryEventInput[] = []
              for (const input of inputs) {
                if (input._tag === 'Order') {
                  const entry = multiVersionBrokerOrderIds.has(input.order.brokerOrderId)
                    ? undefined
                    : cached.ordersByBrokerOrderId.get(input.order.brokerOrderId)
                  if (matchesCachedOrder(input, entry)) {
                    cachedHits.push(input)
                    continue
                  }
                } else {
                  const cachedHash = cached.fillsBySourceEventId.get(input.sourceEventId)
                  if (cachedHash !== undefined && cachedHash === input.contentHash) {
                    cachedHits.push(input)
                    continue
                  }
                }
                uncachedInputs.push(input)
              }

              if (
                cachedHits.length >= COMPLETE_HISTORY_FAST_PATH_MIN_INPUTS &&
                uncachedInputs.length < COMPLETE_HISTORY_FAST_PATH_MIN_INPUTS
              ) {
                const liveFps = yield* readCompleteHistoryFingerprints(first.broker, first.accountId)
                if (completeHistoryFingerprintsMatch(cached.fps, liveFps)) {
                  for (const hit of cachedHits) complete.add(hit.sourceEventId)
                  if (uncachedInputs.length > 0) {
                    const uncachedLatestOrders = latestOrderInputs.filter((input) => {
                      const entry = multiVersionBrokerOrderIds.has(input.order.brokerOrderId)
                        ? undefined
                        : cached.ordersByBrokerOrderId.get(input.order.brokerOrderId)
                      return !matchesCachedOrder(input, entry)
                    })
                    const subsetVerified: SubsetVerifiedComplete = {
                      exactOrders: new Map(),
                      equivalentOrders: new Map(),
                      fills: new Map(),
                    }
                    yield* completeHistorySubset(
                      first.broker,
                      first.accountId,
                      uncachedInputs,
                      uncachedLatestOrders,
                      complete,
                      subsetVerified,
                    )
                    for (const [brokerOrderId, input] of subsetVerified.exactOrders) {
                      if (
                        !multiVersionBrokerOrderIds.has(brokerOrderId) &&
                        isCacheableSourceEventId(input.sourceEventId)
                      ) {
                        cached.ordersByBrokerOrderId.set(brokerOrderId, {
                          sourceEventId: input.sourceEventId,
                          contentHash: input.contentHash,
                          sourceTimestamp: input.sourceTimestamp,
                        })
                      }
                    }
                    for (const [brokerOrderId, input] of subsetVerified.equivalentOrders) {
                      const snapshot = snapshotOfOrder(input.order)
                      if (
                        snapshot !== undefined &&
                        !multiVersionBrokerOrderIds.has(brokerOrderId) &&
                        isCacheableSourceEventId(input.sourceEventId)
                      ) {
                        cached.ordersByBrokerOrderId.set(brokerOrderId, {
                          sourceEventId: input.sourceEventId,
                          contentHash: input.contentHash,
                          sourceTimestamp: input.sourceTimestamp,
                          equivalentOrderSnapshot: snapshot,
                        })
                      }
                    }
                    for (const [sourceEventId, contentHash] of subsetVerified.fills) {
                      if (isCacheableSourceEventId(sourceEventId)) {
                        cached.fillsBySourceEventId.set(sourceEventId, contentHash)
                      }
                    }
                  }
                  return complete
                }
                completeHistoryCache.delete(cacheKey)
              }
            }

            const candidateOrders: OrderHistoryInput[] = []
            const candidateOrderBrokerIds = new Set<string>()
            for (const input of latestOrderInputs) {
              if (
                !multiVersionBrokerOrderIds.has(input.order.brokerOrderId) &&
                isStrictNonEmptyString(input.order.brokerOrderId) &&
                isStrictNonEmptyString(input.sourceEventId) &&
                isCacheableSourceEventId(input.sourceEventId) &&
                isSha256(input.contentHash) &&
                isUtcSourceTimestamp(input.sourceTimestamp)
              ) {
                candidateOrders.push(input)
                candidateOrderBrokerIds.add(input.order.brokerOrderId)
              }
            }

            const candidateFills: FillHistoryInput[] = []
            const candidateFillSourceIds = new Set<string>()
            for (const input of inputs) {
              if (
                input._tag === 'Fill' &&
                !candidateFillSourceIds.has(input.sourceEventId) &&
                isStrictNonEmptyString(input.sourceEventId) &&
                isCacheableSourceEventId(input.sourceEventId) &&
                isSha256(input.contentHash)
              ) {
                candidateFills.push(input)
                candidateFillSourceIds.add(input.sourceEventId)
              }
            }

            if (candidateOrders.length + candidateFills.length < COMPLETE_HISTORY_FAST_PATH_MIN_INPUTS) {
              yield* completeHistorySubset(first.broker, first.accountId, inputs, latestOrderInputs, complete)
              return complete
            }

            const orderIds = candidateOrders.map((input) => input.order.brokerOrderId)
            const orderSourceIds = candidateOrders.map((input) => input.sourceEventId)
            const orderHashes = candidateOrders.map((input) => input.contentHash)
            const orderTimestamps = candidateOrders.map((input) => input.sourceTimestamp)
            const fillSourceIds = candidateFills.map((input) => input.sourceEventId)
            const fillHashes = candidateFills.map((input) => input.contentHash)

            const rows = yield* sql<Record<string, unknown>>`
              WITH inp_orders AS MATERIALIZED (
                SELECT broker_order_id, source_event_id, content_hash, source_timestamp
                FROM unnest(
                  ${orderIds}::text[],
                  ${orderSourceIds}::text[],
                  ${orderHashes}::text[],
                  ${orderTimestamps}::text[]
                ) AS u(broker_order_id, source_event_id, content_hash, source_timestamp)
              ),
              ev_history AS MATERIALIZED (
                SELECT ctid, xmin, cmin, event_id, event_kind, normalized_content_hash, source_event_id
                FROM broker_events
                WHERE broker = ${first.broker}
                  AND account_id = ${first.accountId}
                  AND (
                    event_kind NOT IN ('ACCOUNT', 'POSITION')
                    OR (source_event_id NOT LIKE 'account:%' AND source_event_id NOT LIKE 'position:%')
                  )
              ),
              acc_orders AS MATERIALIZED (
                SELECT ctid, xmin, cmin, event_id, broker_order_id, broker_updated_at
                FROM orders
                WHERE account_id = ${first.accountId}
              ),
              -- Keep every input, including missing orders, in the aggregate. Joining these results
              -- back to unnest can turn into a quadratic nested loop under a generic prepared plan.
              order_check AS (
                SELECT
                  io.broker_order_id, io.source_event_id, io.content_hash, io.source_timestamp,
                  max(o.broker_updated_at COLLATE "C") AS max_updated_at,
                  count(*) FILTER (WHERE o.broker_updated_at = io.source_timestamp) AS exact_ts_count,
                  min(o.event_id) FILTER (WHERE o.broker_updated_at = io.source_timestamp) AS exact_ts_event_id
                FROM inp_orders AS io
                LEFT JOIN acc_orders AS o ON o.broker_order_id = io.broker_order_id
                GROUP BY io.broker_order_id, io.source_event_id, io.content_hash, io.source_timestamp
              ),
              acc_fills AS MATERIALIZED (
                SELECT ctid, xmin, cmin, event_id
                FROM fills
                WHERE account_id = ${first.accountId}
              ),
              acc_tx AS MATERIALIZED (
                SELECT ctid, xmin, cmin, broker_event_id
                FROM accounting_transactions
                WHERE account_id = ${first.accountId}
              ),
              acc_rcpt AS MATERIALIZED (
                SELECT r.ctid, r.xmin, r.cmin, r.broker_event_id
                FROM accounting_receipts AS r
                JOIN acc_tx AS t ON t.broker_event_id = r.broker_event_id
              )
              SELECT
                'ORDER'::text AS kind,
                io.broker_order_id AS mismatch_key,
                NULL::text AS tables_fp,
                NULL::text AS orders_fp,
                NULL::text AS fills_fp,
                NULL::text AS tx_fp,
                NULL::text AS rcpt_fp,
                NULL::text AS events_fp
              FROM order_check AS io
              LEFT JOIN ev_history AS ev ON ev.source_event_id = io.source_event_id
              WHERE ev.event_id IS NULL
                 OR length(ev.event_id) <> 64
                 OR ltrim(ev.event_id, '0123456789abcdef') <> ''
                 OR ev.event_kind <> 'ORDER'
                 OR ev.normalized_content_hash <> io.content_hash
                 OR io.exact_ts_count IS DISTINCT FROM 1
                 OR io.max_updated_at IS DISTINCT FROM io.source_timestamp
                 OR io.exact_ts_event_id IS DISTINCT FROM ev.event_id
              UNION ALL
              SELECT
                'FILL'::text AS kind,
                ifl.source_event_id AS mismatch_key,
                NULL::text AS tables_fp,
                NULL::text AS orders_fp,
                NULL::text AS fills_fp,
                NULL::text AS tx_fp,
                NULL::text AS rcpt_fp,
                NULL::text AS events_fp
              FROM unnest(
                ${fillSourceIds}::text[],
                ${fillHashes}::text[]
              ) AS ifl(source_event_id, content_hash)
              LEFT JOIN ev_history AS ev ON ev.source_event_id = ifl.source_event_id
              LEFT JOIN acc_fills AS f ON f.event_id = ev.event_id
              LEFT JOIN acc_tx AS t ON t.broker_event_id = ev.event_id
              LEFT JOIN acc_rcpt AS r ON r.broker_event_id = ev.event_id
              WHERE ev.event_id IS NULL
                 OR length(ev.event_id) <> 64
                 OR ltrim(ev.event_id, '0123456789abcdef') <> ''
                 OR ev.event_kind <> 'FILL'
                 OR ev.normalized_content_hash <> ifl.content_hash
                 OR f.event_id IS NULL
                 OR t.broker_event_id IS NULL
                 OR r.broker_event_id IS NULL
              UNION ALL
              SELECT
                'FP'::text AS kind,
                NULL::text AS mismatch_key,
                'orders'::regclass::oid::text || ':' ||
                'fills'::regclass::oid::text || ':' ||
                'broker_events'::regclass::oid::text || ':' ||
                'accounting_transactions'::regclass::oid::text || ':' ||
                'accounting_receipts'::regclass::oid::text AS tables_fp,
                (
                  SELECT count(*)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
                  FROM acc_orders
                ) AS orders_fp,
                (
                  SELECT count(*)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
                  FROM acc_fills
                ) AS fills_fp,
                (
                  SELECT count(*)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
                  FROM acc_tx
                ) AS tx_fp,
                (
                  SELECT count(*)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
                  FROM acc_rcpt
                ) AS rcpt_fp,
                (
                  SELECT count(*)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, xmin::text::bigint)), 0)::text || ':' ||
                    COALESCE(bit_xor(hashtidextended(ctid, cmin::text::bigint + 1)), 0)::text
                  FROM ev_history
                ) AS events_fp
            `.pipe(Effect.flatMap(decodeCompleteHistorySteadyStateRows))

            const unmatchedOrderBrokerIds = new Set<string>()
            const unmatchedFillSourceIds = new Set<string>()
            let verifiedFps: CompleteHistoryFingerprintRow | undefined
            for (const row of rows) {
              if (row.kind === 'ORDER' && row.mismatch_key !== null) {
                unmatchedOrderBrokerIds.add(row.mismatch_key)
              } else if (row.kind === 'FILL' && row.mismatch_key !== null) {
                unmatchedFillSourceIds.add(row.mismatch_key)
              } else if (
                row.kind === 'FP' &&
                row.tables_fp !== null &&
                row.orders_fp !== null &&
                row.fills_fp !== null &&
                row.tx_fp !== null &&
                row.rcpt_fp !== null &&
                row.events_fp !== null
              ) {
                verifiedFps = {
                  tables_fp: row.tables_fp,
                  orders_fp: row.orders_fp,
                  fills_fp: row.fills_fp,
                  tx_fp: row.tx_fp,
                  rcpt_fp: row.rcpt_fp,
                  events_fp: row.events_fp,
                }
              }
            }

            const fallbackInputs: HistoryEventInput[] = []
            for (const input of inputs) {
              if (input._tag === 'Order') {
                if (
                  candidateOrderBrokerIds.has(input.order.brokerOrderId) &&
                  !unmatchedOrderBrokerIds.has(input.order.brokerOrderId)
                ) {
                  complete.add(input.sourceEventId)
                  continue
                }
              } else if (
                candidateFillSourceIds.has(input.sourceEventId) &&
                !unmatchedFillSourceIds.has(input.sourceEventId)
              ) {
                complete.add(input.sourceEventId)
                continue
              }
              fallbackInputs.push(input)
            }

            const subsetVerified: SubsetVerifiedComplete = {
              exactOrders: new Map(),
              equivalentOrders: new Map(),
              fills: new Map(),
            }
            if (fallbackInputs.length > 0) {
              const fallbackLatestOrders = latestOrderInputs.filter(
                (input) =>
                  !candidateOrderBrokerIds.has(input.order.brokerOrderId) ||
                  unmatchedOrderBrokerIds.has(input.order.brokerOrderId),
              )
              yield* completeHistorySubset(
                first.broker,
                first.accountId,
                fallbackInputs,
                fallbackLatestOrders,
                complete,
                subsetVerified,
              )
            }

            if (verifiedFps !== undefined) {
              const ordersByBrokerOrderId = new Map<string, VerifiedOrderHistoryEntry>()
              for (const input of candidateOrders) {
                if (!unmatchedOrderBrokerIds.has(input.order.brokerOrderId)) {
                  ordersByBrokerOrderId.set(input.order.brokerOrderId, {
                    sourceEventId: input.sourceEventId,
                    contentHash: input.contentHash,
                    sourceTimestamp: input.sourceTimestamp,
                  })
                }
              }
              for (const [brokerOrderId, input] of subsetVerified.exactOrders) {
                if (!multiVersionBrokerOrderIds.has(brokerOrderId) && isCacheableSourceEventId(input.sourceEventId)) {
                  ordersByBrokerOrderId.set(brokerOrderId, {
                    sourceEventId: input.sourceEventId,
                    contentHash: input.contentHash,
                    sourceTimestamp: input.sourceTimestamp,
                  })
                }
              }
              for (const [brokerOrderId, input] of subsetVerified.equivalentOrders) {
                const snapshot = snapshotOfOrder(input.order)
                if (
                  snapshot !== undefined &&
                  !multiVersionBrokerOrderIds.has(brokerOrderId) &&
                  isCacheableSourceEventId(input.sourceEventId)
                ) {
                  ordersByBrokerOrderId.set(brokerOrderId, {
                    sourceEventId: input.sourceEventId,
                    contentHash: input.contentHash,
                    sourceTimestamp: input.sourceTimestamp,
                    equivalentOrderSnapshot: snapshot,
                  })
                }
              }
              const fillsBySourceEventId = new Map<string, string>()
              for (const input of candidateFills) {
                if (!unmatchedFillSourceIds.has(input.sourceEventId)) {
                  fillsBySourceEventId.set(input.sourceEventId, input.contentHash)
                }
              }
              for (const [sourceEventId, contentHash] of subsetVerified.fills) {
                if (isCacheableSourceEventId(sourceEventId)) {
                  fillsBySourceEventId.set(sourceEventId, contentHash)
                }
              }
              if (ordersByBrokerOrderId.size + fillsBySourceEventId.size >= COMPLETE_HISTORY_FAST_PATH_MIN_INPUTS) {
                setCachedCompleteHistory(cacheKey, {
                  fps: verifiedFps,
                  ordersByBrokerOrderId,
                  fillsBySourceEventId,
                })
              }
            }

            return complete
          }),
        )
      }),
    )

  const insertPayload = (eventId: string, input: BrokerEventInput, positionSnapshotId?: string) => {
    switch (input._tag) {
      case 'Account':
        return sql`
          INSERT INTO account_snapshots (
            event_id, account_id, schema_version, status, currency,
            cash_micros, equity_micros, buying_power_micros, crypto_fee_tier
          ) VALUES (
            ${eventId}, ${input.account.accountId}, ${input.account.schemaVersion}, ${input.account.status},
            ${input.account.currency}, ${input.account.cashMicros}, ${input.account.equityMicros},
            ${input.account.buyingPowerMicros}, ${input.account.cryptoFeeTier}
          )
        `.pipe(Effect.asVoid)
      case 'Position':
        if (positionSnapshotId === undefined) {
          return failExecutionStore('ingest', 'invariant', 'position events require a complete position snapshot')
        }
        return sql`
          INSERT INTO positions (
            event_id, account_id, snapshot_id, schema_version, symbol, quantity_atoms,
            average_entry_price_micros, market_price_micros, market_value_micros, unrealized_pnl_micros,
            cost_basis_micros
          ) VALUES (
            ${eventId}, ${input.position.accountId}, ${positionSnapshotId}, ${input.position.schemaVersion},
            ${input.position.symbol}, ${input.position.quantityAtoms}, ${input.position.averageEntryPriceMicros},
            ${input.position.marketPriceMicros}, ${input.position.marketValueMicros}, ${input.position.unrealizedPnlMicros},
            ${input.position.schemaVersion === 'bayn.position.v2' ? input.position.costBasisMicros : null}
          )
        `.pipe(Effect.asVoid)
      case 'Order':
        return sql`
          INSERT INTO orders (
            event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id, symbol,
            side, order_type, time_in_force, quantity_atoms, notional_micros,
            filled_quantity_atoms, limit_price_micros, stop_price_micros, parent_broker_order_id, status,
            broker_updated_at
          ) VALUES (
            ${eventId}, ${input.order.accountId}, ${input.order.schemaVersion}, ${input.order.brokerOrderId},
            ${input.order.clientOrderId}, ${input.order.intentId ?? null}, ${input.order.symbol}, ${input.order.side},
            ${input.order.orderType}, ${input.order.timeInForce}, ${input.order.quantityAtoms ?? null},
            ${input.order.notionalMicros ?? null},
            ${input.order.filledQuantityAtoms}, ${input.order.limitPriceMicros ?? null}, ${input.order.stopPriceMicros ?? null}, ${input.order.parentBrokerOrderId ?? null}, ${input.order.status},
            ${input.sourceTimestamp}
          )
        `.pipe(Effect.asVoid)
      case 'Fill':
        return sql`
          INSERT INTO fills (
            event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
            symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
          ) VALUES (
            ${eventId}, ${input.fill.accountId}, ${input.fill.schemaVersion}, ${input.fill.fillId},
            ${input.fill.brokerOrderId}, ${input.fill.clientOrderId}, ${input.fill.intentId ?? null},
            ${input.fill.symbol}, ${input.fill.side}, ${input.fill.quantityAtoms}, ${input.fill.priceAtoms},
            ${input.fill.feeMicros}, ${input.sourceTimestamp}
          )
        `.pipe(Effect.asVoid)
    }
  }

  const append = (
    input: BrokerEventInput,
    positionSnapshotId?: string,
  ): Effect.Effect<EventReceipt, ExecutionStoreError> =>
    runExecutionOperation(
      'ingest',
      Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.broker}:${input.accountId}`}, 0))`
        if (input._tag === 'Order') {
          const [current] = yield* readCurrentOrderVersions(input.broker, input.accountId, [input.order.brokerOrderId])
          const version = yield* liftStoreDecision('ingest', decideOrderVersion(input, current))
          if (version._tag !== 'AcceptOrderVersion') return version.receipt
        }
        const existing = yield* sql<Record<string, unknown>>`
          SELECT event_id, event_kind, normalized_content_hash AS content_hash, source_sequence::text AS source_sequence
          FROM broker_events
          WHERE broker = ${input.broker}
            AND account_id = ${input.accountId}
            AND source_event_id = ${input.sourceEventId}
        `.pipe(Effect.flatMap(decodeEventRows))
        const decision = yield* liftStoreDecision('ingest', decideBrokerEventAppend(input, existing))
        if (decision._tag === 'ReplayBrokerEvent') return decision.receipt

        const [last] = yield* sql<Record<string, unknown>>`
          SELECT COALESCE(max(source_sequence), -1)::text AS last_sequence
          FROM broker_events
          WHERE broker = ${input.broker} AND account_id = ${input.accountId}
        `.pipe(Effect.flatMap(decodeLastSequence))
        const sourceSequence = yield* liftStoreDecision('ingest', decideNextSourceSequence(last.last_sequence))
        yield* decodeBrokerEvent({
          ...input,
          schemaVersion: 'bayn.paper-broker-event.v1',
          eventId: decision.eventId,
          sourceSequence,
        })
        yield* sql`
          INSERT INTO broker_events (
            event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker, account_id,
            source_event_id, source_sequence, occurred_at, observed_at
          ) VALUES (
            ${decision.eventId}, 'bayn.paper-broker-event.v1', ${input.contentHash}, ${input.contentHash}, ${decision.eventKind},
            ${input.broker}, ${input.accountId}, ${input.sourceEventId}, ${sourceSequence},
            ${input.occurredAt}, ${input.observedAt}
          )
        `
        yield* insertPayload(decision.eventId, input, positionSnapshotId)
        if (input._tag === 'Order' || input._tag === 'Fill') {
          completeHistoryCache.delete(`${input.broker}:${input.accountId}`)
        }
        return { eventId: decision.eventId, sourceSequence, deduplicated: false }
      }),
    )

  const ingest = (input: BrokerEventInput): Effect.Effect<EventReceipt, ExecutionStoreError> =>
    runExecutionOperation(
      'ingest',
      decodeEventInput(input).pipe(
        Effect.flatMap((decoded) =>
          decoded._tag === 'Position'
            ? failExecutionStore('ingest', 'invariant', 'position events require a complete position snapshot')
            : writerFence.transaction(append(decoded)),
        ),
      ),
    )

  const ingestPositions = (input: PositionSnapshotInput): Effect.Effect<PositionSnapshotReceipt, ExecutionStoreError> =>
    runExecutionOperation(
      'positions',
      decodePositionSnapshotInput(input).pipe(
        Effect.flatMap((decoded) =>
          writerFence.transaction(
            Effect.gen(function* () {
              const plan = yield* liftStoreDecision('positions', planPositionSnapshot(decoded))
              yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${Broker.Alpaca}:${decoded.accountId}`}, 0))`
              const inserted = yield* sql<Record<string, unknown>>`
                INSERT INTO position_snapshots (
                  snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash
                ) VALUES (
                  ${plan.snapshotId}, 'bayn.paper-position-snapshot.v1', ${decoded.accountId}, ${decoded.sourceHash},
                  ${decoded.observedAt}, ${plan.eventIds.length}, ${plan.contentHash}
                )
                ON CONFLICT (account_id, source_hash, observed_at) DO NOTHING
                RETURNING snapshot_id
              `.pipe(Effect.flatMap(decodeSnapshotIdRows))
              const deduplicated = yield* liftStoreDecision(
                'positions',
                decidePositionSnapshotInsert(inserted.map((row) => row.snapshot_id)),
              )

              if (!deduplicated) {
                yield* Effect.forEach(decoded.positions, (position) => append(position, plan.snapshotId), {
                  discard: true,
                })
              }

              const snapshots = yield* sql<Record<string, unknown>>`
                SELECT
                  snapshot_id, schema_version, account_id, source_hash, observed_at,
                  position_count::integer AS position_count, content_hash
                FROM position_snapshots
                WHERE account_id = ${decoded.accountId}
                  AND source_hash = ${decoded.sourceHash}
                  AND observed_at = ${decoded.observedAt}
              `.pipe(Effect.flatMap(decodePositionSnapshotRows))
              yield* liftStoreDecision('positions', validateStoredPositionSnapshot(decoded, plan, snapshots))

              const storedEvents = yield* sql<Record<string, unknown>>`
                SELECT event_id FROM positions WHERE snapshot_id = ${plan.snapshotId} ORDER BY event_id
              `.pipe(Effect.flatMap(decodeEventIdRows))
              return yield* liftStoreDecision('positions', finishPositionSnapshot(plan, storedEvents, deduplicated))
            }),
          ),
        ),
      ),
    )

  const appendFills = (
    inputs: readonly FillEventInput[],
  ): Effect.Effect<readonly EventReceipt[], ExecutionStoreError> =>
    runExecutionOperation(
      'ingest',
      Effect.gen(function* () {
        const first = inputs[0]
        if (first === undefined) return []
        if (inputs.some((input) => input.broker !== first.broker || input.accountId !== first.accountId)) {
          return yield* failExecutionStore('ingest', 'invariant', 'broker history spans multiple accounts')
        }
        const seenContentBySourceId = new Map<string, string>()
        const uniqueSourceEventIds: string[] = []
        for (const input of inputs) {
          const previousHash = seenContentBySourceId.get(input.sourceEventId)
          if (previousHash !== undefined) {
            if (previousHash !== input.contentHash) {
              return yield* failExecutionStore(
                'ingest',
                'conflict',
                'broker source identity was reused with different content',
              )
            }
          } else {
            seenContentBySourceId.set(input.sourceEventId, input.contentHash)
            uniqueSourceEventIds.push(input.sourceEventId)
          }
        }

        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${first.broker}:${first.accountId}`}, 0))`

        const lookupRows = yield* sql<Record<string, unknown>>`
          WITH existing AS (
            SELECT
              source_event_id,
              event_id,
              event_kind,
              normalized_content_hash AS content_hash,
              source_sequence::text AS source_sequence
            FROM broker_events
            WHERE broker = ${first.broker}
              AND account_id = ${first.accountId}
              AND source_event_id = ANY(${uniqueSourceEventIds}::text[])
          ),
          last_seq AS (
            SELECT COALESCE(max(source_sequence), -1)::text AS last_sequence
            FROM broker_events
            WHERE broker = ${first.broker}
              AND account_id = ${first.accountId}
          )
          SELECT
            e.source_event_id,
            e.event_id,
            e.event_kind,
            e.content_hash,
            e.source_sequence,
            l.last_sequence
          FROM last_seq AS l
          LEFT JOIN existing AS e ON true
        `.pipe(Effect.flatMap(decodeFillBatchLookupRows))

        const firstLookup = lookupRows[0]
        if (firstLookup === undefined) {
          return yield* failExecutionStore('ingest', 'invariant', 'broker event sequence lookup returned no rows')
        }
        let currentLastSequence = firstLookup.last_sequence
        const existingBySourceId = new Map<string, EventRow[]>()
        for (const row of lookupRows) {
          if (row.source_event_id === null) continue
          if (
            row.event_id === null ||
            row.event_kind === null ||
            row.content_hash === null ||
            row.source_sequence === null
          ) {
            return yield* failExecutionStore('ingest', 'invariant', 'stored broker event row is incomplete')
          }
          const group = existingBySourceId.get(row.source_event_id)
          const eventRow: EventRow = {
            event_id: row.event_id,
            event_kind: row.event_kind,
            content_hash: row.content_hash,
            source_sequence: row.source_sequence,
          }
          if (group !== undefined) group.push(eventRow)
          else existingBySourceId.set(row.source_event_id, [eventRow])
        }

        const resolvedBySourceId = new Map<string, EventReceipt>()
        const toInsert: {
          readonly input: FillEventInput
          readonly eventId: string
          readonly sourceSequence: string
        }[] = []
        const receipts: EventReceipt[] = []
        for (const input of inputs) {
          const alreadyResolved = resolvedBySourceId.get(input.sourceEventId)
          if (alreadyResolved !== undefined) {
            receipts.push({ ...alreadyResolved, deduplicated: true })
            continue
          }
          const decision = yield* liftStoreDecision(
            'ingest',
            decideBrokerEventAppend(input, existingBySourceId.get(input.sourceEventId) ?? []),
          )
          if (decision._tag === 'ReplayBrokerEvent') {
            resolvedBySourceId.set(input.sourceEventId, decision.receipt)
            receipts.push(decision.receipt)
            continue
          }
          const sourceSequence = yield* liftStoreDecision('ingest', decideNextSourceSequence(currentLastSequence))
          currentLastSequence = sourceSequence
          yield* decodeBrokerEvent({
            ...input,
            schemaVersion: 'bayn.paper-broker-event.v1',
            eventId: decision.eventId,
            sourceSequence,
          })
          const receipt: EventReceipt = { eventId: decision.eventId, sourceSequence, deduplicated: false }
          resolvedBySourceId.set(input.sourceEventId, receipt)
          toInsert.push({ input, eventId: decision.eventId, sourceSequence })
          receipts.push(receipt)
        }

        if (toInsert.length > 0) {
          const eventRows = toInsert.map((item) => ({
            event_id: item.eventId,
            content_hash: item.input.contentHash,
            source_event_id: item.input.sourceEventId,
            source_sequence: item.sourceSequence,
            occurred_at: item.input.occurredAt,
            observed_at: item.input.observedAt,
          }))
          yield* sql`
            INSERT INTO broker_events (
              event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker, account_id,
              source_event_id, source_sequence, occurred_at, observed_at
            )
            SELECT
              r.event_id,
              'bayn.paper-broker-event.v1',
              r.content_hash,
              r.content_hash,
              'FILL',
              ${first.broker},
              ${first.accountId},
              r.source_event_id,
              r.source_sequence::numeric,
              r.occurred_at::timestamptz,
              r.observed_at::timestamptz
            FROM jsonb_to_recordset(${JSON.stringify(eventRows)}::jsonb) AS r(
              event_id text,
              content_hash text,
              source_event_id text,
              source_sequence text,
              occurred_at text,
              observed_at text
            )
          `

          const fillRows = toInsert.map((item) => ({
            event_id: item.eventId,
            schema_version: item.input.fill.schemaVersion,
            fill_id: item.input.fill.fillId,
            broker_order_id: item.input.fill.brokerOrderId,
            client_order_id: item.input.fill.clientOrderId,
            intent_id: item.input.fill.intentId ?? null,
            symbol: item.input.fill.symbol,
            side: item.input.fill.side,
            quantity_atoms: item.input.fill.quantityAtoms,
            price_atoms: item.input.fill.priceAtoms,
            fee_micros: item.input.fill.feeMicros,
            source_timestamp: item.input.sourceTimestamp,
          }))
          yield* sql`
            INSERT INTO fills (
              event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
              symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
            )
            SELECT
              r.event_id,
              ${first.accountId},
              r.schema_version,
              r.fill_id,
              r.broker_order_id,
              r.client_order_id,
              r.intent_id,
              r.symbol,
              r.side,
              r.quantity_atoms::numeric,
              r.price_atoms::numeric,
              r.fee_micros::numeric,
              r.source_timestamp
            FROM jsonb_to_recordset(${JSON.stringify(fillRows)}::jsonb) AS r(
              event_id text,
              schema_version text,
              fill_id text,
              broker_order_id text,
              client_order_id text,
              intent_id text,
              symbol text,
              side text,
              quantity_atoms text,
              price_atoms text,
              fee_micros text,
              source_timestamp text
            )
          `
          completeHistoryCache.delete(`${first.broker}:${first.accountId}`)
        }

        return receipts
      }),
    )

  return { appendFills, completeHistory, ingest, ingestPositions }
}
