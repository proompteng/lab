import { Effect, Schema } from 'effect'

import { observationUnavailable } from '../../broker/alpaca/observed-snapshot'
import { BrokerNotificationSchema, type BrokerNotification } from '../../broker/notifications'
import {
  BrokerSourceProjectionReceiptSchema,
  type BrokerSourceProjectionReceipt,
} from '../../broker/trade-update-projection'
import { strictParseOptions } from '../../schemas'
import { currentUtcInstant } from '../../time'
import { freshAvailableProjection, runBrokerObservationStore, type BrokerObservationStoreContext } from './shared'

export const makeNotificationProjectionStore = (ctx: BrokerObservationStoreContext) => {
  const { sql, accountId, sourceRevision } = ctx

  const notificationCovered = (eventId: string) =>
    sql`SELECT EXISTS (
      SELECT 1 FROM broker_observations AS observation
      WHERE observation.account_id = event.account_id AND observation.available
        AND observation.notification_fence_at >= event.recorded_at
    ) AS covered FROM broker_source_events AS event
      WHERE event.account_id = ${accountId} AND event.event_id = ${eventId}`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ covered: Schema.Boolean })]), strictParseOptions),
      ),
      Effect.map(([row]) => row.covered),
    )

  const isNotificationCovered = (eventId: string) => runBrokerObservationStore(notificationCovered(eventId))

  const recordNotification = (notification: BrokerNotification) =>
    runBrokerObservationStore(
      sql.withTransaction(
        Effect.gen(function* () {
          // Commit the verified source payload and revoke any older revision's readable cut before acknowledging
          // ingress. Restate can route a new shared handler before its exclusive owner is activated; the database
          // generation is the common fence that every deployed reader already honors.
          const inserted = yield* sql`INSERT INTO broker_source_events(
            account_id,event_id,source_revision,received_at,event_kind,session_id,notification
          ) VALUES (
            ${accountId},${notification.eventId},${notification.session.sourceRevision},${notification.receivedAt}::timestamptz,
            ${notification._tag},${notification.session.sessionId},${JSON.stringify(notification)}::jsonb
          )
            ON CONFLICT (account_id,event_id) DO NOTHING
            RETURNING event_id`
          const covered = yield* notificationCovered(notification.eventId)
          if (inserted.length === 1 && !covered)
            yield* sql`UPDATE broker_observations SET generation = generation + 1, available = false
              WHERE account_id = ${accountId}`
          return { covered }
        }),
      ),
    )

  const isSessionBoundaryCovered = (sessionId: string) =>
    runBrokerObservationStore(
      sql`SELECT EXISTS (
        SELECT 1 FROM broker_source_events AS boundary
        JOIN broker_observations AS observation ON observation.account_id = boundary.account_id
          AND observation.financial_reconciliation_fence_at >= boundary.recorded_at
        WHERE boundary.account_id = ${accountId} AND boundary.session_id = ${sessionId}
          AND boundary.event_kind = 'SessionReady'
      ) AS covered`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ covered: Schema.Boolean })]), strictParseOptions),
        ),
        Effect.map(([row]) => row.covered),
      ),
    )

  const isSourceNotificationCovered = (snapshotHash: string, eventId: string) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const now = yield* currentUtcInstant
        const [row] = yield* sql`
          SELECT EXISTS (
            SELECT 1 FROM broker_observations
            WHERE ${freshAvailableProjection(ctx, snapshotHash, now)}
              AND notification_fence_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM broker_source_events AS event
                WHERE event.account_id = ${accountId}
                  AND event.event_id = ${eventId}
                  AND broker_observations.notification_fence_at >= event.recorded_at
              )
          ) AS covered
        `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ covered: Schema.Boolean })]), strictParseOptions),
          ),
        )
        return row.covered
      }),
    )

  const readNotification = (eventId: string) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT notification::text AS notification FROM broker_source_events
          WHERE account_id = ${accountId} AND event_id = ${eventId}`.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ notification: Schema.NullOr(Schema.String) })).check(Schema.isMaxLength(1)),
              strictParseOptions,
            ),
          ),
        )
        const payload = rows[0]?.notification
        if (payload === undefined || payload === null)
          return yield* observationUnavailable('Durable broker source event payload is absent')
        return yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(BrokerNotificationSchema),
          strictParseOptions,
        )(payload).pipe(
          Effect.mapError((cause) => observationUnavailable('Durable broker source event payload is invalid', cause)),
        )
      }),
    )

  const readSourceProjection = (eventId: string) =>
    runBrokerObservationStore(
      sql`SELECT CASE
          WHEN outcome = 'PROJECTED' THEN jsonb_strip_nulls(jsonb_build_object(
            '_tag', 'Projected',
            'eventId', event_id,
            'observedAt', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'orderEventId', order_event_id,
            'fillEventId', fill_event_id
          ))
          WHEN outcome = 'CANONICALLY_COVERED' THEN jsonb_build_object(
            '_tag', 'CanonicallyCovered',
            'eventId', event_id,
            'observedAt', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
          ELSE jsonb_build_object(
            '_tag', 'ReconcileRequired',
            'eventId', event_id,
            'observedAt', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'reason', reason
          )
        END AS receipt
        FROM broker_source_event_projections
        WHERE account_id = ${accountId} AND event_id = ${eventId}`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ receipt: BrokerSourceProjectionReceiptSchema })).check(Schema.isMaxLength(1)),
            strictParseOptions,
          ),
        ),
        Effect.map((rows) => rows[0]?.receipt),
      ),
    )

  const readProjectionBacklog = runBrokerObservationStore(
    sql`SELECT COUNT(*)::integer AS pending,
      COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - MIN(event.recorded_at)),0)::double precision AS "oldestPendingSeconds"
      FROM broker_source_events_pending AS event
      WHERE event.account_id = ${accountId}`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              pending: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
              oldestPendingSeconds: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
            }),
          ]),
          strictParseOptions,
        ),
      ),
      Effect.map(([row]) => row),
    ),
  )

  const recordProjection = (projection: BrokerSourceProjectionReceipt) =>
    runBrokerObservationStore(
      Effect.gen(function* () {
        const inserted = yield* sql`INSERT INTO broker_source_event_projections(
          account_id,event_id,source_revision,outcome,reason,order_event_id,fill_event_id,observed_at
        ) VALUES (
          ${accountId},${projection.eventId},${sourceRevision},
          ${projection._tag === 'Projected' ? 'PROJECTED' : projection._tag === 'CanonicallyCovered' ? 'CANONICALLY_COVERED' : 'RECONCILE_REQUIRED'},
          ${projection._tag === 'ReconcileRequired' ? projection.reason : null},
          ${projection._tag === 'Projected' ? projection.orderEventId : null},
          ${projection._tag === 'Projected' ? (projection.fillEventId ?? null) : null},
          ${projection.observedAt}::timestamptz
        ) ON CONFLICT (account_id,event_id) DO NOTHING
        RETURNING CASE
          WHEN outcome = 'PROJECTED' THEN jsonb_strip_nulls(jsonb_build_object(
            '_tag', 'Projected',
            'eventId', event_id,
            'observedAt', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'orderEventId', order_event_id,
            'fillEventId', fill_event_id
          ))
          WHEN outcome = 'CANONICALLY_COVERED' THEN jsonb_build_object(
            '_tag', 'CanonicallyCovered',
            'eventId', event_id,
            'observedAt', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
          ELSE jsonb_build_object(
            '_tag', 'ReconcileRequired',
            'eventId', event_id,
            'observedAt', to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'reason', reason
          )
        END AS receipt`.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ receipt: BrokerSourceProjectionReceiptSchema })).check(
                Schema.isMaxLength(1),
              ),
              strictParseOptions,
            ),
          ),
        )
        const recorded = inserted[0]?.receipt
        if (recorded !== undefined) return recorded
        const retained = yield* readSourceProjection(projection.eventId)
        if (retained === undefined)
          return yield* observationUnavailable('Durable broker source projection receipt is absent')
        return retained
      }),
    )

  const readProjectionGuards = (eventId: string, sessionId: string | null) =>
    runBrokerObservationStore(
      sql`SELECT
        EXISTS (
          SELECT 1 FROM broker_observations AS observation
          WHERE observation.account_id = event.account_id AND observation.available
            AND observation.notification_fence_at >= event.recorded_at
        ) AS notification_covered,
        CASE
          WHEN ${sessionId}::text IS NULL THEN true
          ELSE EXISTS (
            SELECT 1 FROM broker_source_events AS boundary
            JOIN broker_observations AS observation ON observation.account_id = boundary.account_id
              AND observation.financial_reconciliation_fence_at >= boundary.recorded_at
            WHERE boundary.account_id = ${accountId} AND boundary.session_id = ${sessionId}
              AND boundary.event_kind = 'SessionReady'
          )
        END AS session_boundary_covered,
        CASE
          WHEN ${sessionId}::text IS NULL THEN false
          ELSE EXISTS (
            SELECT 1 FROM broker_source_event_projections AS projection
            JOIN broker_source_events AS session_event USING (account_id,event_id)
            WHERE projection.account_id = ${accountId} AND session_event.source_revision = ${sourceRevision}
              AND session_event.session_id = ${sessionId} AND projection.outcome = 'RECONCILE_REQUIRED'
              AND NOT (projection.reason = 'SESSION_BOUNDARY' AND session_event.event_kind = 'SessionReady')
              AND NOT (projection.reason = 'PROTECTION_BINDING_PENDING' AND session_event.event_kind = 'TradeUpdate')
          )
        END AS has_session_gap
      FROM broker_source_events AS event
      WHERE event.account_id = ${accountId} AND event.event_id = ${eventId}`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                notification_covered: Schema.Boolean,
                session_boundary_covered: Schema.Boolean,
                has_session_gap: Schema.Boolean,
              }),
            ]),
            strictParseOptions,
          ),
        ),
        Effect.map(([row]) => ({
          notificationCovered: row.notification_covered,
          sessionBoundaryCovered: row.session_boundary_covered,
          hasSessionGap: row.has_session_gap,
        })),
      ),
    )

  const hasSessionProjectionGap = (sessionId: string) =>
    runBrokerObservationStore(
      sql`SELECT EXISTS (
        SELECT 1 FROM broker_source_event_projections AS projection
        JOIN broker_source_events AS event USING (account_id,event_id)
        WHERE projection.account_id = ${accountId} AND event.source_revision = ${sourceRevision}
          AND event.session_id = ${sessionId} AND projection.outcome = 'RECONCILE_REQUIRED'
          AND NOT (projection.reason = 'SESSION_BOUNDARY' AND event.event_kind = 'SessionReady')
          AND NOT (projection.reason = 'PROTECTION_BINDING_PENDING' AND event.event_kind = 'TradeUpdate')
      ) AS unresolved`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ unresolved: Schema.Boolean })]), strictParseOptions),
        ),
        Effect.map(([row]) => row.unresolved),
      ),
    )

  return {
    isNotificationCovered,
    recordNotification,
    isSourceNotificationCovered,
    isSessionBoundaryCovered,
    readNotification,
    readSourceProjection,
    readProjectionBacklog,
    recordProjection,
    readProjectionGuards,
    hasSessionProjectionGap,
  }
}
