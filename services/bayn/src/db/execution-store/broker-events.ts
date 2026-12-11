import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import type { BrokerEventInput, PositionSnapshotInput } from '../../broker/observations'
import { Broker } from '../../execution/contracts'
import type { WriterFenceService } from '../../execution/writer-fence'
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
} from './decisions'
import { failExecutionStore, liftStoreDecision, runExecutionOperation } from './errors'
import {
  decodeBrokerEvent,
  decodeCurrentOrderVersionRows,
  decodeEventIdRows,
  decodeEventInput,
  decodeEventRows,
  decodeHistoryEventRows,
  decodeLastSequence,
  decodePositionSnapshotInput,
  decodePositionSnapshotRows,
  decodeSnapshotIdRows,
  type HistoryEventRow,
} from './rows'

export interface BrokerEventInterpreter {
  readonly completeHistory: (
    inputs: readonly HistoryEventInput[],
  ) => Effect.Effect<ReadonlySet<string>, ExecutionStoreError>
  readonly append: (
    input: BrokerEventInput,
    positionSnapshotId?: string,
  ) => Effect.Effect<EventReceipt, ExecutionStoreError>
  readonly ingest: (input: BrokerEventInput) => Effect.Effect<EventReceipt, ExecutionStoreError>
  readonly ingestPositions: (
    input: PositionSnapshotInput,
  ) => Effect.Effect<PositionSnapshotReceipt, ExecutionStoreError>
}

export const makeBrokerEventInterpreter = (
  sql: PgClient.PgClient,
  writerFence: WriterFenceService,
): BrokerEventInterpreter => {
  const readCurrentOrderVersions = (broker: Broker, accountId: string, brokerOrderIds: readonly string[]) =>
    brokerOrderIds.length === 0
      ? Effect.succeed([])
      : sql<Record<string, unknown>>`
          WITH ranked_orders AS (
            SELECT
              observed_order.event_id,
              observed_order.broker_order_id,
              observed_order.broker_updated_at,
              dense_rank() OVER (
                PARTITION BY observed_order.broker_order_id
                ORDER BY observed_order.broker_updated_at COLLATE "C" DESC
              ) AS version_rank
            FROM orders AS observed_order
            WHERE observed_order.account_id = ${accountId}
              AND observed_order.broker_order_id = ANY(${brokerOrderIds}::text[])
          )
          SELECT DISTINCT ON (observed_order.broker_order_id)
            event.event_id, event.normalized_content_hash AS content_hash,
            observed_order.broker_order_id, event.source_event_id,
            event.source_sequence::text AS source_sequence, observed_order.broker_updated_at
          FROM ranked_orders AS observed_order
          JOIN broker_events AS event ON event.event_id = observed_order.event_id
          WHERE observed_order.version_rank = 1
            AND event.broker = ${broker}
            AND event.account_id = ${accountId}
            AND event.event_kind = 'ORDER'
          ORDER BY observed_order.broker_order_id, observed_order.broker_updated_at COLLATE "C" DESC,
            event.source_sequence DESC, event.event_id COLLATE "C" DESC
        `.pipe(Effect.flatMap(decodeCurrentOrderVersionRows))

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
            const orderInputs = inputs.filter(
              (input): input is Extract<BrokerEventInput, { readonly _tag: 'Order' }> => input._tag === 'Order',
            )
            const latestOrderInputs = yield* liftStoreDecision('ingest', selectLatestOrderVersions(orderInputs))
            const brokerOrderIds = latestOrderInputs.map((input) => input.order.brokerOrderId)
            const currentOrders = new Map(
              (yield* readCurrentOrderVersions(first.broker, first.accountId, brokerOrderIds)).map((row) => [
                row.broker_order_id,
                row,
              ]),
            )
            const latest = new Set<HistoryEventInput>(latestOrderInputs)
            const orderVersions = new Map<HistoryEventInput, OrderVersionDecision['_tag']>()
            const bySourceId = new Map<string, HistoryEventRow>()
            const remainingSourceIds = new Set<string>()
            for (const input of inputs) {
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
                WHERE event.broker = ${first.broker}
                  AND event.account_id = ${first.accountId}
                  AND event.source_event_id = ANY(${querySourceIds}::text[])
              `.pipe(Effect.flatMap(decodeHistoryEventRows))
              for (const row of rows) bySourceId.set(row.source_event_id, row)
            }

            const complete = new Set<string>()
            for (const input of inputs) {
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
              if (input._tag === 'Order' || row.accounting_complete) complete.add(input.sourceEventId)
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

  return { append, completeHistory, ingest, ingestPositions }
}
