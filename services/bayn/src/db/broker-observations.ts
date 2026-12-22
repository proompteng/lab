import { PgClient } from '@effect/sql-pg'
import { Effect, Layer } from 'effect'

import { BrokerObservations } from '../broker/alpaca/observed-snapshot'
import { ValkeyCache } from '../valkey-cache'
import { makeActivityCursorStore } from './broker-observations/activity-cursor-store'
import { makeActivityReadStore } from './broker-observations/activity-read-store'
import { makeCaptureLeaseStore } from './broker-observations/capture-lease-store'
import { makeNotificationProjectionStore } from './broker-observations/notification-projection-store'
import { makeBrokerPayloadCache } from './broker-observations/payload-cache'
import { makeProtectionReadStore } from './broker-observations/protection-read-store'
import type { BrokerObservationStoreContext } from './broker-observations/shared'

export { BrokerObservationClaimStatus, type BrokerObservationClaim } from './broker-observations/shared'

export const makeBrokerObservationStore = (
  sql: PgClient.PgClient,
  accountId: string,
  sourceRevision: string,
  maximumAgeMs: number,
  cache: ValkeyCache['Service'],
) => {
  const ctx: BrokerObservationStoreContext = { sql, accountId, sourceRevision, maximumAgeMs }
  const payloads = makeBrokerPayloadCache(accountId, sourceRevision, cache)
  const leases = makeCaptureLeaseStore(ctx, payloads, cache)
  const activityCursor = makeActivityCursorStore(ctx)
  const activityRead = makeActivityReadStore(ctx)
  const notifications = makeNotificationProjectionStore(ctx)
  const protection = makeProtectionReadStore(ctx)

  return {
    ...leases,
    ...protection,
    ...notifications,
    ...activityCursor,
    ...activityRead,
  }
}

export const BrokerObservationsLive = (accountId: string, sourceRevision: string, maximumAgeMs: number) =>
  Layer.effect(
    BrokerObservations,
    Effect.map(Effect.all({ sql: PgClient.PgClient, cache: ValkeyCache }), ({ sql, cache }) =>
      makeBrokerObservationStore(sql, accountId, sourceRevision, maximumAgeMs, cache),
    ),
  )
