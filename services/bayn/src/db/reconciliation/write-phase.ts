import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { DiscrepancySchema, type Discrepancy, type Order, type Reconciliation } from '../../execution/contracts'
import { decideReconciliation, validateReconciliationReadback } from '../../reconciliation/algebra'
import { Sha256Schema as Sha256, strictParseOptions } from '../../schemas'
import {
  settledOrderTailSchemaVersion,
  stripOrderObservedAt,
  verifyOrdersBookCoherent,
  type ReconciliationComparison,
  type SettledOrderTail,
} from '../../reconciliation/broker-model'
import { compareText } from '../../reconciliation/broker-reconciler-model'
import { settledOrderClock } from './order-history'
import { restrictAuthority } from './risk-context'
import {
  attempt,
  fromDecision,
  runStore,
  storeError,
  type BrokerSnapshot,
  type ReconciliationStoreError,
} from './types'

const ReconciliationContentRow = Schema.Tuple([Schema.Struct({ content_hash: Sha256, same_source: Schema.Boolean })])
const PositionSourceRow = Schema.Tuple([Schema.Struct({ matches: Schema.Boolean })])
const TailExistsRow = Schema.Tuple([Schema.Struct({ exists: Schema.Boolean })])
const TailReadbackRow = Schema.Tuple([Schema.Struct({ account_id: Schema.String, order_count: Schema.Int })])

const decodeContent = Schema.decodeUnknownEffect(ReconciliationContentRow, strictParseOptions)
const decodeTailExists = Schema.decodeUnknownEffect(TailExistsRow, strictParseOptions)
const decodeTailReadback = Schema.decodeUnknownEffect(TailReadbackRow, strictParseOptions)
const encodeDiscrepancies = Schema.encodeSync(Schema.Array(DiscrepancySchema))

export interface SettledOrderTailWriteInput {
  readonly settledOrderTail: SettledOrderTail
  readonly settledTailOrders: readonly Order[]
}

export const verifyPositionSource = (sql: PgClient.PgClient, snapshot: BrokerSnapshot) =>
  Effect.gen(function* () {
    const positions = snapshot.positions.toSorted((left, right) => compareText(left.symbol, right.symbol))
    const [source] = yield* Schema.decodeUnknownEffect(
      PositionSourceRow,
      strictParseOptions,
    )(
      yield* sql`
      SELECT EXISTS (
        SELECT 1 FROM position_snapshots s
        WHERE s.snapshot_id=${snapshot.positionSnapshotId} AND s.account_id=${snapshot.account.accountId}
          AND s.observed_at=${snapshot.positionsObservedAt}::timestamptz AND s.position_count=${positions.length}::integer
          AND ${sql.json(positions)}::jsonb = coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'schemaVersion',p.schema_version,'accountId',p.account_id,'symbol',p.symbol,
              'quantityAtoms',p.quantity_atoms::text,'averageEntryPriceMicros',p.average_entry_price_micros::text,
              'costBasisMicros',p.cost_basis_micros::text,'marketPriceMicros',p.market_price_micros::text,
              'marketValueMicros',p.market_value_micros::text,'unrealizedPnlMicros',p.unrealized_pnl_micros::text,
              'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ) ORDER BY p.symbol COLLATE "C")
            FROM positions p JOIN broker_events e USING(event_id,account_id) WHERE p.snapshot_id=s.snapshot_id
          ),'[]'::jsonb)
      ) AS matches`,
    )
    if (!source.matches)
      return yield* storeError('reconcile', 'invariant', 'Positions differ from their retained broker snapshot')
  })

export const writeReconciliationPhase = (
  sql: PgClient.PgClient,
  snapshot: BrokerSnapshot,
  comparison: ReconciliationComparison,
  previous: readonly Discrepancy[],
  settledTail?: SettledOrderTailWriteInput,
): Effect.Effect<Reconciliation, ReconciliationStoreError> =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const { account, accountEventId, positionSnapshotId, reconciledAt } = snapshot
      const { accountId } = account
      const reconciliation = yield* fromDecision(
        'reconcile',
        decideReconciliation({
          accountId,
          comparison,
          previous,
          reconciledAt,
        }),
      )
      const encodedDiscrepancies = yield* Effect.fromResult(
        attempt('reconcile', () => encodeDiscrepancies(reconciliation.discrepancies)),
      )
      const settledTailHash = settledTail?.settledOrderTail.tailHash ?? null
      if (settledTail !== undefined) {
        const { tailHash, orderCount } = settledTail.settledOrderTail
        if (
          settledTail.settledTailOrders.length !== orderCount ||
          !verifyOrdersBookCoherent(
            settledTail.settledTailOrders,
            accountId,
            settledTail.settledOrderTail.latestObservedAt,
          )
        ) {
          return yield* storeError(
            'reconcile',
            'invariant',
            'Settled order tail does not match its account, sequence or page clocks',
          )
        }
        const [tailExists] = yield* decodeTailExists(
          yield* sql<Record<string, unknown>>`
            SELECT EXISTS (
              SELECT 1 FROM broker_order_tails
              WHERE tail_hash = ${tailHash}
                AND account_id = ${accountId}
                AND order_count = ${orderCount}::integer
            ) AS exists
          `,
        )
        if (!tailExists.exists) {
          const strippedOrders = settledTail.settledTailOrders.map(stripOrderObservedAt)
          yield* sql`
            INSERT INTO broker_order_tails (
              tail_hash, schema_version, account_id, order_count, source_sequences
            ) VALUES (
              ${tailHash}, ${settledOrderTailSchemaVersion}, ${accountId},
              ${orderCount}::integer, public.bayn_order_sources(${accountId}, ${sql.json(strippedOrders)})
            )
            ON CONFLICT (tail_hash) DO NOTHING
          `
          const [storedTail] = yield* decodeTailReadback(
            yield* sql<Record<string, unknown>>`
              SELECT account_id, order_count
              FROM broker_order_tails
              WHERE tail_hash = ${tailHash}
            `,
          )
          if (storedTail.account_id !== accountId || storedTail.order_count !== orderCount) {
            return yield* storeError(
              'reconcile',
              'invariant',
              'Stored settled order tail has mismatched account or order count',
            )
          }
        }
      }
      const clock = settledTail === undefined ? null : sql.json(settledOrderClock(settledTail.settledTailOrders))
      const insertedRows = yield* sql<Record<string, unknown>>`
        INSERT INTO reconciliations (
          reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
          content_hash, status, discrepancies, reconciled_at, account_event_id, position_snapshot_id,
          settled_order_tail_hash, settled_order_clock
        ) VALUES (
          ${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${reconciliation.accountId},
          ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash},
          ${reconciliation.status}, ${sql.json(encodedDiscrepancies)},
          ${reconciliation.reconciledAt}, ${accountEventId}, ${positionSnapshotId},
          ${settledTailHash}, ${clock}
        )
        ON CONFLICT (reconciliation_id) DO NOTHING
        RETURNING content_hash, (
          account_event_id IS NOT DISTINCT FROM ${accountEventId}::text
          AND position_snapshot_id IS NOT DISTINCT FROM ${positionSnapshotId}::text
          AND settled_order_tail_hash IS NOT DISTINCT FROM ${settledTailHash}::text
          AND settled_order_clock IS NOT DISTINCT FROM ${clock}::jsonb
        ) AS same_source
        `
      const [stored] = yield* decodeContent(
        insertedRows.length > 0
          ? insertedRows
          : yield* sql<Record<string, unknown>>`
              SELECT content_hash, (
                account_event_id IS NOT DISTINCT FROM ${accountEventId}::text
                AND position_snapshot_id IS NOT DISTINCT FROM ${positionSnapshotId}::text
                AND settled_order_tail_hash IS NOT DISTINCT FROM ${settledTailHash}::text
                AND settled_order_clock IS NOT DISTINCT FROM ${clock}::jsonb
              ) AS same_source
              FROM reconciliations WHERE reconciliation_id = ${reconciliation.reconciliationId}
            `,
      )
      yield* fromDecision('reconcile', validateReconciliationReadback(reconciliation, stored.content_hash))
      if (!stored.same_source)
        return yield* storeError('reconcile', 'invariant', 'Stored reconciliation has different source snapshots')

      if (reconciliation.discrepancies.length > 0) {
        yield* restrictAuthority(sql, `reconciliation discrepancy ${reconciliation.reconciliationId}`, reconciledAt)
      }
      return reconciliation
    }),
  )
