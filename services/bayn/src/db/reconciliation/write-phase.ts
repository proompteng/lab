import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { DiscrepancySchema, type Discrepancy, type Reconciliation } from '../../execution/contracts'
import { decideReconciliation, validateReconciliationReadback } from '../../reconciliation/algebra'
import { Sha256Schema as Sha256, strictParseOptions } from '../../schemas'
import type { ReconciliationComparison } from '../../reconciliation/broker-model'
import { compareText } from '../../reconciliation/broker-reconciler-model'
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

const decodeContent = Schema.decodeUnknownEffect(ReconciliationContentRow, strictParseOptions)
const encodeDiscrepancies = Schema.encodeSync(Schema.Array(DiscrepancySchema))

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
      const insertedRows = yield* sql<Record<string, unknown>>`
        INSERT INTO reconciliations (
          reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
          content_hash, status, discrepancies, reconciled_at, account_event_id, position_snapshot_id
        ) VALUES (
          ${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${reconciliation.accountId},
          ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash},
          ${reconciliation.status}, ${sql.json(encodedDiscrepancies)},
          ${reconciliation.reconciledAt}, ${accountEventId}, ${positionSnapshotId}
        )
        ON CONFLICT (reconciliation_id) DO NOTHING
        RETURNING content_hash, (
          account_event_id IS NOT DISTINCT FROM ${accountEventId}::text
          AND position_snapshot_id IS NOT DISTINCT FROM ${positionSnapshotId}::text
        ) AS same_source
        `
      const [stored] = yield* decodeContent(
        insertedRows.length > 0
          ? insertedRows
          : yield* sql<Record<string, unknown>>`
              SELECT content_hash, (
                account_event_id IS NOT DISTINCT FROM ${accountEventId}::text
                AND position_snapshot_id IS NOT DISTINCT FROM ${positionSnapshotId}::text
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
