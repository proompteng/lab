import { Effect, Result, Schema } from 'effect'

import {
  brokerActivityCompletionHash,
  brokerActivityHeartbeatFreshnessMs,
  brokerActivityPrefixEvidence,
  brokerActivityProjectionContract,
  brokerActivityRangeRequestHash,
  decideBrokerActivityCatchup,
  decideBrokerActivityEvent,
  decideBrokerActivityHeartbeat,
  type BrokerActivityCatchupComplete,
  type BrokerActivityCatchupResult,
  type BrokerActivityCursorState,
  type BrokerActivityEvent,
  type BrokerActivityHeartbeat,
  type BrokerActivityHeartbeatResult,
  type BrokerActivityPersistenceResult,
  type BrokerActivityProjection,
  type BrokerActivityReceipt,
  type BrokerActivityRecordResult,
} from '../../broker/activities'
import type { BrokerReadError } from '../../broker/alpaca/failures'
import { observationUnavailable } from '../../broker/alpaca/observed-snapshot'
import { acquireExecutionWriterFence } from '../../execution/writer-fence'
import { strictParseOptions } from '../../schemas'
import { brokerActivitySourceContentIsConsistent } from '../broker-activity-conflicts'
import { runBrokerObservationStore, type BrokerObservationStoreContext } from './shared'

export const activityCursorFields = {
  cursor: Schema.NullOr(Schema.String),
  sourceRevision: Schema.String,
  caughtUp: Schema.Boolean,
  replayFromId: Schema.NullOr(Schema.String),
  replayUntilId: Schema.NullOr(Schema.String),
  completionHash: Schema.NullOr(Schema.String),
  fillFeeComplete: Schema.Boolean,
  fresh: Schema.Boolean,
  sessionId: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(Schema.String),
}

export const ActivityCursorRows = Schema.Array(
  Schema.Struct({
    ...activityCursorFields,
    bootstrapEventCount: Schema.NullOr(Schema.BigInt),
    bootstrapPrefixHash: Schema.NullOr(Schema.String),
    rangeRequestHash: Schema.NullOr(Schema.String),
  }),
).check(Schema.isMaxLength(1))

export const ActivityHeartbeatCoverageRows = Schema.Array(
  Schema.Struct({
    available: Schema.Boolean,
    ...activityCursorFields,
  }),
).check(Schema.isMaxLength(1))

const ActivityRenewalRows = Schema.Array(
  Schema.Struct({
    replayFromId: activityCursorFields.replayFromId,
    replayUntilId: activityCursorFields.replayUntilId,
    completionHash: Schema.String,
  }),
).check(Schema.isMaxLength(1))

const ActivityOwnerRows = Schema.Array(Schema.Struct({ sourceRevision: Schema.String })).check(Schema.isMaxLength(1))

const ActivityCursorOwnerRow = Schema.Tuple([
  Schema.Struct({
    activeSourceRevision: Schema.NullOr(Schema.String),
    cursor: Schema.NullOr(Schema.String),
    caughtUp: Schema.Boolean,
    replayFromId: Schema.NullOr(Schema.String),
    replayUntilId: Schema.NullOr(Schema.String),
    completionHash: Schema.NullOr(Schema.String),
    fillFeeComplete: Schema.Boolean,
  }),
])

const ActivityPrefixRows = Schema.Array(Schema.Struct({ sourceEventId: Schema.String, sourceEventHash: Schema.String }))

const ActivityProjectionRows = Schema.Array(
  Schema.Struct({
    projection: Schema.Literals(['FILL', 'FEE', 'BUST', 'CANONICAL_ONLY', 'DUPLICATE', 'RECONCILE_REQUIRED']),
    sourceEventHash: Schema.String,
    transportEventId: Schema.String,
    equivalentContent: Schema.Boolean,
  }),
).check(Schema.isMaxLength(1))

const ActivityPriorRows = Schema.Array(Schema.Struct({ outcome: Schema.String, active: Schema.Boolean })).check(
  Schema.isMaxLength(1),
)

const activityProjectionReceipt = (
  outcome: 'FILL' | 'FEE' | 'BUST' | 'CANONICAL_ONLY' | 'DUPLICATE' | 'RECONCILE_REQUIRED',
): BrokerActivityReceipt['projection'] => {
  switch (outcome) {
    case 'FILL':
      return 'Fill'
    case 'FEE':
      return 'Fee'
    case 'BUST':
      return 'Bust'
    case 'CANONICAL_ONLY':
      return 'CanonicalOnly'
    case 'DUPLICATE':
      return 'Duplicate'
    case 'RECONCILE_REQUIRED':
      return 'ReconcileRequired'
  }
}

export const activityCursorColumns = (sql: BrokerObservationStoreContext['sql']) =>
  sql`last_source_event_id AS cursor, source_revision AS "sourceRevision",
      (coverage_status = 'COMPLETE') AS "caughtUp",
      replay_from_id AS "replayFromId",
      replay_until_id AS "replayUntilId",
      completion_hash AS "completionHash",
      fill_fee_complete AS "fillFeeComplete",
      heartbeat_at IS NOT NULL AND heartbeat_at >= clock_timestamp() - (${brokerActivityHeartbeatFreshnessMs} * interval '1 millisecond') AS fresh,
      session_id AS "sessionId", request_id AS "requestId"`

export const readActivityCursorRows = (ctx: BrokerObservationStoreContext) =>
  Effect.suspend(() =>
    ctx.sql`SELECT ${activityCursorColumns(ctx.sql)},
        bootstrap_event_count AS "bootstrapEventCount",
        bootstrap_prefix_hash AS "bootstrapPrefixHash", range_request_hash AS "rangeRequestHash"
      FROM broker_activity_cursors WHERE account_id = ${ctx.accountId}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ActivityCursorRows, strictParseOptions)),
    ),
  )

export const makeActivityCursorStore = (ctx: BrokerObservationStoreContext) => {
  const { sql, accountId, sourceRevision } = ctx
  const retiredActivityRevision = (activeSourceRevision: string | null) =>
    activeSourceRevision === null || activeSourceRevision === sourceRevision
      ? undefined
      : ({ _tag: 'RetiredRevision', activeSourceRevision } as const)

  const activeOwnerRevision = sql`SELECT source_revision AS "sourceRevision"
    FROM broker_observations WHERE account_id = ${accountId}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ActivityOwnerRows, strictParseOptions)),
    Effect.map((rows) => retiredActivityRevision(rows[0]?.sourceRevision ?? null)),
  )

  const readActivityCursor: Effect.Effect<
    BrokerActivityPersistenceResult<BrokerActivityCursorState>,
    BrokerReadError
  > = runBrokerObservationStore(
    sql`SELECT
        owner.source_revision AS "activeSourceRevision",
        cursor.last_source_event_id AS cursor,
        COALESCE(cursor.coverage_status = 'COMPLETE', false) AS "caughtUp",
        cursor.replay_from_id AS "replayFromId",
        cursor.replay_until_id AS "replayUntilId",
        cursor.completion_hash AS "completionHash",
        COALESCE(cursor.fill_fee_complete, true) AS "fillFeeComplete"
      FROM (SELECT ${accountId}::text AS account_id) AS target
      LEFT JOIN broker_observations AS owner USING (account_id)
      LEFT JOIN broker_activity_cursors AS cursor USING (account_id)`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ActivityCursorOwnerRow, strictParseOptions)),
      Effect.map(([row]) => {
        const retired = retiredActivityRevision(row.activeSourceRevision)
        if (retired !== undefined) return retired
        return {
          _tag: 'Accepted',
          receipt: {
            cursor: row.cursor,
            caughtUp: row.caughtUp,
            replayFromId: row.replayFromId,
            replayUntilId: row.replayUntilId,
            completionHash: row.completionHash,
            fillFeeComplete: row.fillFeeComplete,
            sourceRevision,
          },
        } satisfies BrokerActivityPersistenceResult<BrokerActivityCursorState>
      }),
    ),
  )

  const retainedActivityProjection = (event: BrokerActivityEvent) =>
    sql`SELECT projection.outcome AS projection, original.source_event_hash AS "sourceEventHash",
        original.transport_event_id AS "transportEventId",
        original.activity_json::jsonb = ${event.activityJson}::jsonb AS "equivalentContent"
      FROM broker_activity_events AS original
      JOIN broker_activity_event_projections AS projection USING (account_id,source_event_id)
      WHERE original.account_id = ${accountId} AND original.source_event_id = ${event.sourceEventId}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ActivityProjectionRows, strictParseOptions)),
      Effect.map((rows) => rows[0]),
    )

  const activityPrefixRows = (replayFromId: string, replayUntilId: string) =>
    sql`SELECT source_event_id AS "sourceEventId", source_event_hash AS "sourceEventHash"
      FROM broker_activity_events
      WHERE account_id = ${accountId}
        AND source_event_id >= ${replayFromId}
        AND source_event_id <= ${replayUntilId}
      ORDER BY source_event_id COLLATE "C"`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ActivityPrefixRows, strictParseOptions)),
    )

  const activityCoveragePoisonedBy = (transportEventId: string, retainedTransportEventId?: string) =>
    sql`SELECT EXISTS (
        SELECT 1 FROM broker_activity_coverage_receipts
        WHERE account_id = ${accountId}
          AND (
            transport_event_id = ${transportEventId}
            OR (${retainedTransportEventId ?? null}::text IS NOT NULL AND transport_event_id = ${retainedTransportEventId ?? null})
          )
          AND status = 'POISONED'
      ) AS poisoned`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ poisoned: Schema.Boolean })]), strictParseOptions),
      ),
      Effect.map(([row]) => row.poisoned),
    )

  const lockCursorForUpdate = () =>
    sql`SELECT last_source_event_id AS cursor, source_revision AS "sourceRevision",
        (coverage_status = 'COMPLETE') AS "caughtUp",
        replay_from_id AS "replayFromId",
        replay_until_id AS "replayUntilId", bootstrap_event_count AS "bootstrapEventCount",
        bootstrap_prefix_hash AS "bootstrapPrefixHash", range_request_hash AS "rangeRequestHash",
        completion_hash AS "completionHash",
        fill_fee_complete AS "fillFeeComplete",
        heartbeat_at IS NOT NULL AND heartbeat_at >= clock_timestamp() - (${brokerActivityHeartbeatFreshnessMs} * interval '1 millisecond') AS fresh,
        session_id AS "sessionId", request_id AS "requestId"
      FROM broker_activity_cursors WHERE account_id = ${accountId} FOR UPDATE`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ActivityCursorRows, strictParseOptions)),
    )

  const recordActivity = (event: BrokerActivityEvent, requested: BrokerActivityProjection) =>
    runBrokerObservationStore(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* acquireExecutionWriterFence(sql)
          const retired = yield* activeOwnerRevision
          if (retired !== undefined) return retired
          yield* sql`INSERT INTO broker_activity_cursors(account_id,source_revision)
            VALUES (${accountId},${sourceRevision}) ON CONFLICT (account_id) DO NOTHING`
          const locked = yield* lockCursorForUpdate()
          const current = locked[0]
          if (current === undefined) return yield* observationUnavailable('Durable activity cursor is absent')
          const retained =
            current.cursor !== null && event.sourceEventId <= current.cursor
              ? yield* retainedActivityProjection(event)
              : undefined
          const admission = decideBrokerActivityEvent(current, event, retained, true)
          if (Result.isFailure(admission)) {
            const inserted = yield* sql`INSERT INTO broker_activity_source_conflicts(
              account_id,source_event_id,retained_source_event_hash,conflicting_source_event_hash,
              transport_event_id,source_revision,session_id,request_id,received_at,activity_json
            ) VALUES (
              ${accountId},${event.sourceEventId},${retained?.sourceEventHash ?? null},${event.contentHash},
              ${event.eventId},${sourceRevision},${event.session.sessionId},${event.session.requestId},
              ${event.receivedAt}::timestamptz,${event.activityJson}
            ) ON CONFLICT (account_id,source_event_id,conflicting_source_event_hash) DO NOTHING
              RETURNING source_event_id`
            if (inserted.length === 1) {
              yield* sql`UPDATE broker_activity_cursors SET fill_fee_complete = false,
                  session_id = NULL, request_id = NULL, heartbeat_at = NULL, updated_at = clock_timestamp()
                WHERE account_id = ${accountId}`
              yield* sql`UPDATE broker_observations SET generation = generation + 1, available = false
                WHERE account_id = ${accountId}`
            }
            return { _tag: 'SourceConflict', eventId: event.eventId } as const
          }
          if (admission.success._tag === 'Replay') {
            if (retained === undefined)
              return yield* observationUnavailable('Activity replay is missing its retained projection')
            if (yield* activityCoveragePoisonedBy(event.eventId, retained.transportEventId))
              return { _tag: 'CoverageConflict', eventId: event.eventId } as const
            return {
              _tag: 'Accepted',
              reconcileEventId: retained.transportEventId,
              receipt: {
                accepted: true,
                eventId: event.eventId,
                cursor: current.cursor,
                caughtUp: current.caughtUp,
                replayFromId: current.replayFromId,
                replayUntilId: current.replayUntilId,
                completionHash: current.completionHash,
                sourceRevision,
                fillFeeComplete: current.fillFeeComplete,
                replayed: true,
                projection: activityProjectionReceipt(retained.projection),
                projectionContract: brokerActivityProjectionContract,
              },
            } satisfies BrokerActivityRecordResult
          }

          yield* sql`INSERT INTO broker_activity_events(
            account_id,source_event_id,transport_event_id,source_event_hash,source_revision,ref_id,previous_ref_id,
            activity_type,session_id,request_id,received_at,activity_json
          ) VALUES (
            ${accountId},${event.sourceEventId},${event.eventId},${event.contentHash},${sourceRevision},${event.refId},
            ${event.previousRefId ?? null},${event.activityType},${event.session.sessionId},${event.session.requestId},
            ${event.receivedAt}::timestamptz,${event.activityJson}
          )`

          const requestedPrevious = 'previousRefId' in requested ? requested.previousRefId : null
          const reference = yield* sql`SELECT
            EXISTS (
              SELECT 1 FROM broker_activity_event_projections
              WHERE account_id = ${accountId} AND ref_id = ${event.refId}
                AND outcome IN ('FILL','FEE','BUST','CANONICAL_ONLY')
            ) AS existing,
            EXISTS (
              SELECT 1 FROM broker_activity_event_projections AS projection
              WHERE projection.account_id = ${accountId} AND projection.ref_id = ${event.refId}
                AND projection.outcome IN ('FILL','FEE','BUST','CANONICAL_ONLY')
                AND projection.previous_ref_id IS NOT DISTINCT FROM ${requestedPrevious}::uuid
                AND (
                  (${requested._tag === 'Fill'} AND projection.outcome = 'FILL'
                    AND projection.fill = ${requested._tag === 'Fill' ? JSON.stringify(requested.fill) : null}::jsonb) OR
                  (${requested._tag === 'Fee'} AND projection.outcome = 'FEE'
                    AND projection.fee_key = ${requested._tag === 'Fee' ? requested.feeKey : null}) OR
                  (${requested._tag === 'Bust'} AND projection.outcome = 'BUST') OR
                  CASE WHEN ${requested._tag === 'CanonicalOnly'} AND projection.outcome = 'CANONICAL_ONLY' THEN
                    EXISTS (
                      SELECT 1 FROM broker_activity_events AS retained
                      WHERE retained.account_id = projection.account_id AND retained.source_event_id = projection.source_event_id
                        AND (retained.activity_json::jsonb - 'event_id') = (${event.activityJson}::jsonb - 'event_id')
                    )
                  ELSE false END
                )
            ) AS identical`.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Tuple([Schema.Struct({ existing: Schema.Boolean, identical: Schema.Boolean })]),
                strictParseOptions,
              ),
            ),
            Effect.map(([row]) => row),
          )
          let projection: BrokerActivityProjection | { readonly _tag: 'Duplicate'; readonly refId: string } =
            !reference.existing
              ? requested
              : reference.identical
                ? { _tag: 'Duplicate', refId: event.refId }
                : { _tag: 'ReconcileRequired', refId: event.refId, reason: 'UNSUPPORTED_ACTIVITY' }
          if (projection._tag === 'CanonicalOnly' && projection.previousRefId !== undefined)
            projection = {
              _tag: 'ReconcileRequired',
              refId: event.refId,
              reason: 'UNSUPPORTED_ACTIVITY',
            }
          if (
            (projection._tag === 'Fill' || projection._tag === 'Fee' || projection._tag === 'Bust') &&
            'previousRefId' in projection
          ) {
            const prior = yield* sql`SELECT prior.outcome,
                NOT EXISTS (
                  SELECT 1 FROM broker_activity_event_projections AS reversal
                  WHERE reversal.account_id = prior.account_id AND reversal.previous_ref_id = prior.ref_id
                    AND reversal.outcome IN ('FILL','FEE','BUST')
                ) AS active
              FROM broker_activity_event_projections AS prior
              WHERE prior.account_id = ${accountId} AND prior.ref_id = ${projection.previousRefId}
                AND prior.outcome IN ('FILL','FEE')`.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ActivityPriorRows, strictParseOptions)),
              Effect.map((rows) => rows[0]),
            )
            const expected = projection._tag === 'Fee' ? 'FEE' : 'FILL'
            if (prior === undefined || !prior.active || prior.outcome !== expected)
              projection = {
                _tag: 'ReconcileRequired',
                refId: event.refId,
                reason: 'UNSUPPORTED_ACTIVITY',
              }
          }
          const outcome =
            projection._tag === 'Duplicate'
              ? 'DUPLICATE'
              : projection._tag === 'ReconcileRequired'
                ? 'RECONCILE_REQUIRED'
                : projection._tag === 'CanonicalOnly'
                  ? 'CANONICAL_ONLY'
                  : projection._tag.toUpperCase()
          yield* sql`INSERT INTO broker_activity_event_projections(
            account_id,source_event_id,source_revision,outcome,ref_id,previous_ref_id,fill,fee_key,reason
          ) VALUES (
            ${accountId},${event.sourceEventId},${sourceRevision},${outcome},${projection.refId},
            ${'previousRefId' in projection ? projection.previousRefId : null},
            ${projection._tag === 'Fill' ? JSON.stringify(projection.fill) : null}::jsonb,
            ${projection._tag === 'Fee' ? projection.feeKey : null},
            ${projection._tag === 'ReconcileRequired' || projection._tag === 'CanonicalOnly' ? projection.reason : null}
          )`
          const append = decideBrokerActivityEvent(current, event, undefined, projection._tag !== 'ReconcileRequired')
          if (Result.isFailure(append) || append.success._tag !== 'Append')
            return yield* observationUnavailable('Activity append no longer advances the durable cursor')
          const { fillFeeComplete, invalidatesCoverage, preserveHeartbeat } = append.success
          yield* sql`UPDATE broker_observations SET generation = generation + 1, available = false
            WHERE account_id = ${accountId}`
          if (invalidatesCoverage) {
            const { replayFromId, replayUntilId, bootstrapEventCount, bootstrapPrefixHash, rangeRequestHash } = current
            if (
              replayFromId === null ||
              replayUntilId === null ||
              bootstrapEventCount === null ||
              bootstrapPrefixHash === null ||
              rangeRequestHash === null ||
              current.completionHash === null
            )
              return yield* observationUnavailable('Complete activity coverage has no retained proof')
            const prefixRows = yield* activityPrefixRows(replayFromId, replayUntilId)
            const evidence = brokerActivityPrefixEvidence(prefixRows)
            const observedCursor = prefixRows.at(-1)?.sourceEventId ?? null
            const observedCompletionHash = brokerActivityCompletionHash({
              rangeRequestHash,
              cursor: observedCursor,
              eventCount: evidence.eventCount,
              prefixHash: evidence.prefixHash,
            })
            yield* sql`INSERT INTO broker_activity_coverage_receipts(
                account_id,transport_event_id,source_revision,session_id,request_id,received_at,cursor,
                replay_from_id,replay_until_id,event_count,prefix_hash,range_request_hash,completion_hash,
                observed_cursor,observed_event_count,observed_prefix_hash,observed_range_request_hash,
                observed_completion_hash,status,reason
              ) VALUES (
                ${accountId},${event.eventId},${sourceRevision},${event.session.sessionId},
                ${event.session.requestId},${event.receivedAt}::timestamptz,${current.cursor},
                ${replayFromId},${replayUntilId},${bootstrapEventCount},${bootstrapPrefixHash},
                ${rangeRequestHash},${current.completionHash},${observedCursor},${evidence.eventCount},
                ${evidence.prefixHash},${rangeRequestHash},${observedCompletionHash},'POISONED','LATE_PUBLICATION'
              ) ON CONFLICT (account_id,transport_event_id) DO NOTHING`
            yield* sql`UPDATE broker_activity_cursors SET
                source_revision = ${sourceRevision}, last_source_event_id = ${event.sourceEventId},
                last_source_event_hash = ${event.contentHash},
                last_activity_received_at = ${event.receivedAt}::timestamptz,
                coverage_status = 'POISONED', replay_from_id = NULL, replay_until_id = NULL,
                bootstrap_session_id = NULL, bootstrap_request_id = NULL, bootstrap_event_count = NULL,
                bootstrap_prefix_hash = NULL, range_request_hash = NULL, completion_hash = NULL,
                fill_fee_complete = ${fillFeeComplete}, session_id = NULL, request_id = NULL,
                heartbeat_at = NULL, updated_at = clock_timestamp()
              WHERE account_id = ${accountId}`
            return { _tag: 'CoverageConflict', eventId: event.eventId } as const
          }
          yield* sql`UPDATE broker_activity_cursors SET
              source_revision = ${sourceRevision}, last_source_event_id = ${event.sourceEventId},
              last_source_event_hash = ${event.contentHash}, last_activity_received_at = ${event.receivedAt}::timestamptz,
              fill_fee_complete = ${fillFeeComplete},
              session_id = CASE
                WHEN ${preserveHeartbeat}
                THEN session_id ELSE NULL END,
              request_id = CASE
                WHEN ${preserveHeartbeat}
                THEN request_id ELSE NULL END,
              heartbeat_at = CASE
                WHEN ${preserveHeartbeat}
                THEN heartbeat_at ELSE NULL END,
              updated_at = clock_timestamp()
            WHERE account_id = ${accountId}`
          return {
            _tag: 'Accepted',
            receipt: {
              accepted: true,
              eventId: event.eventId,
              cursor: event.sourceEventId,
              caughtUp: current.caughtUp,
              replayFromId: current.replayFromId,
              replayUntilId: current.replayUntilId,
              completionHash: current.completionHash,
              sourceRevision,
              fillFeeComplete,
              replayed: false,
              projection: projection._tag,
              projectionContract: brokerActivityProjectionContract,
            },
          } satisfies BrokerActivityRecordResult
        }),
      ),
    )

  const recordActivityCatchup = (boundary: BrokerActivityCatchupComplete) =>
    runBrokerObservationStore(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* acquireExecutionWriterFence(sql)
          const retired = yield* activeOwnerRevision
          if (retired !== undefined) return retired
          yield* sql`INSERT INTO broker_activity_cursors(account_id,source_revision)
            VALUES (${accountId},${sourceRevision}) ON CONFLICT (account_id) DO NOTHING`
          const locked = yield* lockCursorForUpdate()
          const current = locked[0]
          if (current === undefined) return yield* observationUnavailable('Durable activity cursor is absent')
          const prefixRows = yield* activityPrefixRows(boundary.replayFromId, boundary.replayUntilId)
          const evidence = brokerActivityPrefixEvidence(prefixRows)
          const rangeRequestHash = brokerActivityRangeRequestHash({
            identityHash: boundary.session.identityHash,
            sessionId: boundary.session.sessionId,
            requestId: boundary.session.requestId,
            replayFromId: boundary.replayFromId,
            replayUntilId: boundary.replayUntilId,
          })
          const completionHash = brokerActivityCompletionHash({
            rangeRequestHash,
            cursor: boundary.cursor,
            eventCount: evidence.eventCount,
            prefixHash: evidence.prefixHash,
          })
          const last = prefixRows.at(-1)?.sourceEventId ?? null
          const evidenceMatches =
            last === boundary.cursor &&
            evidence.eventCount === boundary.eventCount &&
            evidence.prefixHash === boundary.prefixHash &&
            rangeRequestHash === boundary.rangeRequestHash &&
            completionHash === boundary.completionHash
          const admission = decideBrokerActivityCatchup(current, boundary, evidenceMatches)
          const coverageReceipt = yield* sql`INSERT INTO broker_activity_coverage_receipts(
              account_id,transport_event_id,source_revision,session_id,request_id,received_at,cursor,
              replay_from_id,replay_until_id,event_count,prefix_hash,range_request_hash,completion_hash,
              observed_cursor,observed_event_count,observed_prefix_hash,observed_range_request_hash,
              observed_completion_hash,status,reason
            ) VALUES (
              ${accountId},${boundary.eventId},${sourceRevision},${boundary.session.sessionId},
              ${boundary.session.requestId},${boundary.receivedAt}::timestamptz,${boundary.cursor},
              ${boundary.replayFromId},${boundary.replayUntilId},${boundary.eventCount},${boundary.prefixHash},
              ${boundary.rangeRequestHash},${boundary.completionHash},${last},${evidence.eventCount},
              ${evidence.prefixHash},${rangeRequestHash},${completionHash},
              ${Result.isSuccess(admission) ? 'COMPLETE' : 'POISONED'},
              ${Result.isFailure(admission) ? admission.failure : null}
            ) ON CONFLICT (account_id,transport_event_id) DO NOTHING
              RETURNING transport_event_id`
          if (Result.isFailure(admission)) {
            if (coverageReceipt.length === 1 || current.caughtUp) {
              yield* sql`UPDATE broker_activity_cursors SET source_revision = ${sourceRevision},
                  coverage_status = 'POISONED', replay_from_id = NULL, replay_until_id = NULL,
                  bootstrap_session_id = NULL, bootstrap_request_id = NULL, bootstrap_event_count = NULL,
                  bootstrap_prefix_hash = NULL, range_request_hash = NULL, completion_hash = NULL,
                  session_id = NULL, request_id = NULL, heartbeat_at = NULL,
                  updated_at = clock_timestamp()
                WHERE account_id = ${accountId}`
              yield* sql`UPDATE broker_observations SET generation = generation + 1, available = false
                WHERE account_id = ${accountId}`
            }
            return { _tag: 'CoverageConflict', eventId: boundary.eventId } as const
          }
          yield* sql`UPDATE broker_activity_cursors SET source_revision = ${sourceRevision},
              coverage_status = 'COMPLETE', replay_from_id = ${admission.success.replayFromId},
              replay_until_id = ${admission.success.replayUntilId},
              bootstrap_session_id = ${boundary.session.sessionId},
              bootstrap_request_id = ${boundary.session.requestId}, bootstrap_event_count = ${boundary.eventCount},
              bootstrap_prefix_hash = ${boundary.prefixHash}, range_request_hash = ${boundary.rangeRequestHash},
              completion_hash = ${boundary.completionHash}, session_id = NULL, request_id = NULL,
              heartbeat_at = NULL,
              updated_at = clock_timestamp()
            WHERE account_id = ${accountId}`
          return {
            _tag: 'Accepted',
            receipt: {
              cursor: current.cursor,
              caughtUp: true,
              replayFromId: boundary.replayFromId,
              replayUntilId: boundary.replayUntilId,
              completionHash: boundary.completionHash,
              fillFeeComplete: current.fillFeeComplete,
              sourceRevision,
            },
          } satisfies BrokerActivityCatchupResult
        }),
      ),
    )

  const recordFencedHeartbeat = (heartbeat: BrokerActivityHeartbeat) =>
    runBrokerObservationStore(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* acquireExecutionWriterFence(sql)
          const retired = yield* activeOwnerRevision
          if (retired !== undefined) return retired
          const locked = yield* lockCursorForUpdate()
          const current = locked[0]
          if (current === undefined) return { _tag: 'HeartbeatConflict', eventId: heartbeat.eventId } as const
          const admission = decideBrokerActivityHeartbeat(current, heartbeat)
          if (Result.isFailure(admission)) return { _tag: 'HeartbeatConflict', eventId: heartbeat.eventId } as const
          // Repair only historical representation-only conflicts on an authenticated, cursor-bound heartbeat.
          // The existing heartbeat-age check still independently gates activity reads and readiness.
          // Finite publication proofs keep their original raw hashes and remain independently fail-closed.
          const recovered =
            !current.fillFeeComplete &&
            (yield* sql`SELECT (
              EXISTS (SELECT 1 FROM broker_activity_source_conflicts WHERE account_id = ${accountId})
              AND (${brokerActivitySourceContentIsConsistent(sql, accountId)})
              AND NOT EXISTS (
                SELECT 1 FROM broker_activity_events AS event
                LEFT JOIN broker_activity_event_projections AS projection USING (account_id,source_event_id)
                WHERE event.account_id = ${accountId}
                  AND (projection.outcome IS NULL OR projection.outcome = 'RECONCILE_REQUIRED')
              )
              AND NOT EXISTS (SELECT 1 FROM broker_activity_coverage_receipts
                WHERE account_id = ${accountId} AND status = 'POISONED')
            ) AS recoverable`.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Tuple([Schema.Struct({ recoverable: Schema.Boolean })]),
                  strictParseOptions,
                ),
              ),
              Effect.map(([row]) => row.recoverable),
            ))
          const fillFeeComplete = current.fillFeeComplete || recovered
          const activated = admission.success.activated || recovered
          if (recovered)
            yield* sql`UPDATE broker_observations SET generation = generation + 1, available = false
              WHERE account_id = ${accountId}`
          yield* sql`UPDATE broker_activity_cursors SET source_revision = ${sourceRevision},
              fill_fee_complete = ${fillFeeComplete},
              session_id = ${heartbeat.session.sessionId}, request_id = ${heartbeat.session.requestId},
              heartbeat_at = CASE
                WHEN session_id = ${heartbeat.session.sessionId} AND request_id = ${heartbeat.session.requestId}
                THEN GREATEST(heartbeat_at, ${heartbeat.receivedAt}::timestamptz)
                ELSE ${heartbeat.receivedAt}::timestamptz END,
              updated_at = clock_timestamp()
            WHERE account_id = ${accountId}`
          return {
            _tag: 'Accepted',
            receipt: {
              cursor: current.cursor,
              caughtUp: current.caughtUp,
              replayFromId: current.replayFromId,
              replayUntilId: current.replayUntilId,
              completionHash: current.completionHash,
              fillFeeComplete,
              sourceRevision,
              activated,
            },
          } satisfies BrokerActivityHeartbeatResult
        }),
      ),
    )

  // Only extend an already healthy cursor. Lock it with its active owner so a
  // handover, new fill or changed session cannot turn a renewal into activation.
  const recordActivityHeartbeat = (heartbeat: BrokerActivityHeartbeat) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const [renewed] = yield* sql`
        WITH renewal AS MATERIALIZED (
          SELECT c.account_id FROM broker_activity_cursors c
          JOIN broker_observations owner USING (account_id)
          WHERE c.account_id = ${accountId} AND owner.source_revision = ${sourceRevision}
            AND c.source_revision = owner.source_revision
            AND c.coverage_status = 'COMPLETE' AND c.completion_hash IS NOT NULL AND c.fill_fee_complete
            AND c.last_source_event_id IS NOT DISTINCT FROM ${heartbeat.cursor}
            AND c.session_id = ${heartbeat.session.sessionId} AND c.request_id = ${heartbeat.session.requestId}
            AND c.heartbeat_at >= clock_timestamp() - (${brokerActivityHeartbeatFreshnessMs} * interval '1 millisecond')
          FOR UPDATE OF c SKIP LOCKED FOR SHARE OF owner SKIP LOCKED
        )
        UPDATE broker_activity_cursors c
        SET heartbeat_at = GREATEST(c.heartbeat_at,${heartbeat.receivedAt}::timestamptz), updated_at = clock_timestamp()
        FROM renewal WHERE c.account_id = renewal.account_id
        RETURNING c.replay_from_id AS "replayFromId", c.replay_until_id AS "replayUntilId",
          c.completion_hash AS "completionHash"
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ActivityRenewalRows, strictParseOptions)))
        if (renewed === undefined) return yield* recordFencedHeartbeat(heartbeat)
        return {
          _tag: 'Accepted',
          receipt: {
            ...renewed,
            cursor: heartbeat.cursor,
            sourceRevision,
            caughtUp: true,
            fillFeeComplete: true,
            activated: false,
          },
        } satisfies BrokerActivityHeartbeatResult
      }),
    )

  return {
    readActivityCursor,
    recordActivity,
    recordActivityCatchup,
    recordActivityHeartbeat,
  }
}
