import { Effect, Schema } from 'effect'

import {
  FillActivitySchema,
  brokerActivityCursorIsReady,
  brokerActivityHandoffStatus,
  brokerActivitySessionEvidence,
  type AccountActivityCut,
  type AccountActivityReadState,
  type BrokerActivityReadyCursorState,
  type RetainedFeeWitnesses,
} from '../../broker/activities'
import { BrokerPollFailureReason, type BrokerReadError } from '../../broker/alpaca/failures'
import { observationUnavailable } from '../../broker/alpaca/observed-snapshot'
import { sha256 } from '../../hash'
import { UtcInstantSchema, strictParseOptions } from '../../schemas'
import { currentUtcInstant } from '../../time'
import { ActivityHeartbeatCoverageRows, activityCursorColumns, readActivityCursorRows } from './activity-cursor-store'
import { freshAvailableProjection, runBrokerObservationStore, type BrokerObservationStoreContext } from './shared'

const ActivityFillRows = Schema.Array(
  Schema.Struct({
    fill: FillActivitySchema,
    requestId: Schema.String,
    contentHash: Schema.String,
    observedAt: UtcInstantSchema,
  }),
)

const ActivityFeeRows = Schema.Array(Schema.Struct({ sourceEventId: Schema.String, key: Schema.String }))

export const makeActivityReadStore = (ctx: BrokerObservationStoreContext) => {
  const { sql, accountId, sourceRevision } = ctx
  const cursorRows = readActivityCursorRows(ctx)
  let activityView: AccountActivityCut | undefined

  const activeActivityFees = sql`SELECT projection.source_event_id AS "sourceEventId", projection.fee_key AS key
    FROM broker_activity_event_projections AS projection
    WHERE projection.account_id = ${accountId} AND projection.outcome = 'FEE'
      AND NOT EXISTS (
        SELECT 1 FROM broker_activity_event_projections AS reversal
        WHERE reversal.account_id = projection.account_id AND reversal.previous_ref_id = projection.ref_id
          AND reversal.outcome IN ('FILL','FEE','BUST')
      )
    ORDER BY projection.source_event_id COLLATE "C"`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ActivityFeeRows, strictParseOptions)),
  )

  const summarizeActivityFees = (
    fees: readonly { readonly sourceEventId: string; readonly key: string }[],
  ): RetainedFeeWitnesses => {
    const feeVersion = sha256(fees.map(({ sourceEventId, key }) => `${sourceEventId}\n${key}`).join('\n\n'))
    const feeCounts = new Map<string, number>()
    for (const { key } of fees) feeCounts.set(key, (feeCounts.get(key) ?? 0) + 1)
    return { feeVersion, feeCounts }
  }

  const readReadyAccountActivity = (cursor: BrokerActivityReadyCursorState) =>
    Effect.gen(function* () {
      const version = sha256(`${cursor.cursor ?? 'empty'}\n${cursor.sourceRevision}`)
      const sessionEvidence = brokerActivitySessionEvidence(cursor)
      // At a verified cursor the projections are immutable. Liveness still comes from the fresh cursor read.
      const cached = activityView
      if (cached?.version === version)
        return {
          ...cached,
          sessionEvidence,
          evidence: { ...cached.evidence, requestId: cursor.requestId, observedAt: yield* currentUtcInstant },
        }
      const materialization = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
          const initialCursor = (yield* cursorRows)[0]
          if (initialCursor === undefined || !brokerActivityCursorIsReady(initialCursor, sourceRevision))
            return yield* observationUnavailable(
              'Durable Activity SSE fill and fee projection is not ready and complete',
              undefined,
              BrokerPollFailureReason.SnapshotRejected,
            )
          const snapshotVersion = sha256(`${initialCursor.cursor ?? 'empty'}\n${initialCursor.sourceRevision}`)
          const snapshotSessionEvidence = brokerActivitySessionEvidence(initialCursor)
          const cachedSnapshot = activityView
          if (cachedSnapshot?.version === snapshotVersion) {
            return {
              _tag: 'Cached' as const,
              view: cachedSnapshot,
              cursor: initialCursor,
              sessionEvidence: snapshotSessionEvidence,
            }
          }
          const fills = yield* sql`SELECT projection.fill, event.request_id AS "requestId",
              event.source_event_hash AS "contentHash",
              to_char(event.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "observedAt"
            FROM broker_activity_event_projections AS projection
            JOIN broker_activity_events AS event USING (account_id,source_event_id)
            WHERE projection.account_id = ${accountId} AND projection.outcome = 'FILL'
              AND NOT EXISTS (
                SELECT 1 FROM broker_activity_event_projections AS reversal
                WHERE reversal.account_id = projection.account_id AND reversal.previous_ref_id = projection.ref_id
                  AND reversal.outcome IN ('FILL','FEE','BUST')
              )
            ORDER BY projection.source_event_id COLLATE "C"`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ActivityFillRows, strictParseOptions)),
          )
          const fees = yield* activeActivityFees
          return {
            _tag: 'Loaded' as const,
            cursor: initialCursor,
            version: snapshotVersion,
            sessionEvidence: snapshotSessionEvidence,
            fills,
            fees,
          }
        }),
      )
      const latestCursor = (yield* cursorRows)[0]
      if (
        latestCursor === undefined ||
        !brokerActivityCursorIsReady(latestCursor, sourceRevision) ||
        latestCursor.cursor !== materialization.cursor.cursor
      )
        return yield* observationUnavailable(
          'Durable Activity SSE prefix changed while materializing its projection',
          undefined,
          BrokerPollFailureReason.SnapshotRejected,
        )
      const observedAt = yield* currentUtcInstant
      const latestSessionEvidence = brokerActivitySessionEvidence(latestCursor)
      const sessionMatched =
        sessionEvidence === materialization.sessionEvidence && materialization.sessionEvidence === latestSessionEvidence
      if (materialization._tag === 'Cached') {
        const cut: AccountActivityCut = {
          ...materialization.view,
          evidence: {
            ...materialization.view.evidence,
            requestId: latestCursor.requestId,
            observedAt,
          },
        }
        return sessionMatched ? { ...cut, sessionEvidence: latestSessionEvidence } : cut
      }
      const { feeVersion, feeCounts } = summarizeActivityFees(materialization.fees)
      const materialized: AccountActivityCut = {
        version: materialization.version,
        feeVersion,
        fills: materialization.fills.map(({ fill, requestId, contentHash, observedAt }) => ({
          value: fill,
          evidence: { status: 200, requestId, contentHash, observedAt },
        })),
        feeCounts,
        evidence: {
          status: 200,
          requestId: latestCursor.requestId,
          contentHash: materialization.version,
          observedAt,
        },
      }
      activityView = materialized
      return sessionMatched ? { ...materialized, sessionEvidence: latestSessionEvidence } : materialized
    })

  const readAccountActivity: Effect.Effect<AccountActivityCut, BrokerReadError> = runBrokerObservationStore(
    Effect.gen(function* () {
      const cursor = (yield* cursorRows)[0]
      if (cursor === undefined || !brokerActivityCursorIsReady(cursor, sourceRevision))
        return yield* observationUnavailable('Durable Activity SSE fill and fee projection is not ready and complete')
      return yield* readReadyAccountActivity(cursor)
    }),
  )

  const readRetainedFeeWitnesses: Effect.Effect<RetainedFeeWitnesses, BrokerReadError> = runBrokerObservationStore(
    activeActivityFees.pipe(Effect.map(summarizeActivityFees)),
  )

  const activityHandoffStatus = runBrokerObservationStore(
    cursorRows.pipe(Effect.map(([cursor]) => brokerActivityHandoffStatus(cursor, sourceRevision))),
  )

  const readAccountActivityState: Effect.Effect<AccountActivityReadState, BrokerReadError> = runBrokerObservationStore(
    Effect.gen(function* () {
      const cursor = (yield* cursorRows)[0]
      if (cursor !== undefined && brokerActivityCursorIsReady(cursor, sourceRevision))
        return { _tag: 'Ready', cut: yield* readReadyAccountActivity(cursor) } as const
      return { _tag: 'RetainedFeesOnly', witnesses: summarizeActivityFees(yield* activeActivityFees) } as const
    }),
  )

  const isActivityHeartbeatCovered = (snapshotHash: string, activityEvidence: string) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const now = yield* currentUtcInstant
        const [row] = yield* sql`
          SELECT
            EXISTS (
              SELECT 1 FROM broker_observations
              WHERE ${freshAvailableProjection(ctx, snapshotHash, now)}
            ) AS available,
            ${activityCursorColumns(sql)}
          FROM broker_activity_cursors
          WHERE account_id = ${accountId}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ActivityHeartbeatCoverageRows, strictParseOptions)))
        return (
          row !== undefined &&
          row.available &&
          brokerActivityCursorIsReady(row, sourceRevision) &&
          brokerActivitySessionEvidence(row) === activityEvidence
        )
      }),
    )

  const isActivityEventCovered = (snapshotHash: string, eventId: string, activityEvidence: string) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const now = yield* currentUtcInstant
        const [row] = yield* sql`
          SELECT
            EXISTS (
              SELECT 1 FROM broker_observations
              WHERE ${freshAvailableProjection(ctx, snapshotHash, now)}
                AND notification_fence_at IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM broker_activity_events AS event
                  JOIN broker_activity_event_projections AS projection
                    USING (account_id, source_event_id)
                  WHERE event.account_id = ${accountId}
                    AND event.transport_event_id = ${eventId}
                    AND broker_activity_cursors.last_source_event_id IS NOT NULL
                    AND event.source_event_id COLLATE "C" <= broker_activity_cursors.last_source_event_id COLLATE "C"
                    AND broker_observations.notification_fence_at >= event.recorded_at
                    AND projection.outcome IN ('FILL', 'FEE', 'BUST', 'DUPLICATE')
                    AND NOT EXISTS (
                      SELECT 1 FROM broker_activity_events AS newer
                      WHERE newer.account_id = ${accountId}
                        AND newer.source_event_id COLLATE "C" > broker_activity_cursors.last_source_event_id COLLATE "C"
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM broker_activity_source_conflicts AS conflict
                      WHERE conflict.account_id = ${accountId}
                        AND conflict.transport_event_id = ${eventId}
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM broker_activity_coverage_receipts AS coverage
                      WHERE coverage.account_id = ${accountId}
                        AND coverage.transport_event_id = ${eventId}
                        AND coverage.status = 'POISONED'
                    )
                )
            ) AS available,
            ${activityCursorColumns(sql)}
          FROM broker_activity_cursors
          WHERE account_id = ${accountId}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ActivityHeartbeatCoverageRows, strictParseOptions)))
        return (
          row !== undefined &&
          row.available &&
          brokerActivityCursorIsReady(row, sourceRevision) &&
          brokerActivitySessionEvidence(row) === activityEvidence
        )
      }),
    )

  return {
    readAccountActivity,
    readRetainedFeeWitnesses,
    readAccountActivityState,
    activityHandoffStatus,
    isActivityEventCovered,
    isActivityHeartbeatCovered,
  }
}
