import { describe, expect, test } from 'bun:test'
import type { ObjectContext, ObjectSharedContext } from '@restatedev/restate-sdk'
import { Result } from 'effect'

import {
  brokerActivityProjectionContract,
  brokerActivitySessionEvidence,
  brokerActivityVersion,
  type BrokerActivityCatchupComplete,
  type BrokerActivityEvent,
  type BrokerActivityHeartbeat,
  type BrokerActivityMessage,
  type BrokerActivityRecordResult,
  type BrokerActivityReceipt,
} from '../broker/activities'
import { BrokerEnvironment } from '../broker/identity'
import { makeBaynBrokerActivities, type BrokerActivityRuntime } from './restate-broker-activities'

const controllerKey = 'a'.repeat(64)
const sourceRevision = 'b'.repeat(40)
const at = '2026-11-21T16:00:00.000Z'
const event: BrokerActivityEvent = {
  _tag: 'Event',
  schemaVersion: brokerActivityVersion,
  eventId: 'c'.repeat(64),
  sourceEventId: '00000000000000000000000001',
  contentHash: 'd'.repeat(64),
  refId: '00000000-0000-4000-8000-000000000001',
  activityType: 'TRD',
  activityJson: '{}',
  receivedAt: at,
  session: {
    identityHash: controllerKey,
    accountId: '00000000-0000-4000-8000-000000000002',
    environment: BrokerEnvironment.Sandbox,
    credentialHash: 'e'.repeat(64),
    sessionId: 'activity-session',
    sourceRevision,
    verifiedAt: at,
    connectedAt: at,
    requestId: 'activity-request',
  },
}

type Delivery = { service: string; method: string; idempotencyKey: string; parameter: unknown }

const harness = (
  caughtUp: boolean,
  verified: BrokerActivityMessage = event,
  recordResult?: BrokerActivityRecordResult,
  runtimeOverrides: Partial<BrokerActivityRuntime> = {},
) => {
  const deliveries: Delivery[] = []
  let recordCalls = 0
  const receipt: BrokerActivityReceipt = {
    accepted: true,
    eventId: event.eventId,
    cursor: event.sourceEventId,
    caughtUp,
    replayFromId: caughtUp ? '00000000000000000000000000' : null,
    replayUntilId: caughtUp ? event.sourceEventId : null,
    completionHash: caughtUp ? 'f'.repeat(64) : null,
    fillFeeComplete: true,
    sourceRevision,
    replayed: false,
    projection: 'Fill',
    projectionContract: brokerActivityProjectionContract,
  }
  const runtime: BrokerActivityRuntime = {
    verify: () => Result.succeed(verified),
    cursor: async () => ({
      _tag: 'Accepted',
      receipt: {
        cursor: null,
        caughtUp: false,
        replayFromId: null,
        replayUntilId: null,
        completionHash: null,
        fillFeeComplete: true,
        sourceRevision,
      },
    }),
    record: async () => {
      recordCalls += 1
      return recordResult ?? { _tag: 'Accepted', receipt }
    },
    completeCatchup: async () => {
      throw new Error('unexpected catchup')
    },
    heartbeat: async () => {
      throw new Error('unexpected heartbeat')
    },
    ...runtimeOverrides,
  }
  const object = makeBaynBrokerActivities(
    { controllerKey, sourceRevision, maxAgeMs: 60_000, freshnessLeadMs: 30_000, operationTimeoutMs: 30_000 },
    runtime,
  )
  const handlers = (
    object as unknown as {
      object: {
        cursor: (context: ObjectSharedContext, candidate: unknown) => Promise<unknown>
        ingest: (context: ObjectContext, candidate: unknown) => Promise<unknown>
        catchup: (context: ObjectContext, candidate: unknown) => Promise<unknown>
        heartbeat: (context: ObjectContext, candidate: unknown) => Promise<unknown>
      }
    }
  ).object
  const context = {
    key: controllerKey,
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    run: async (_name: string, action: () => Promise<unknown>) => action(),
    genericSend: (delivery: Delivery) => deliveries.push(delivery),
  } as unknown as ObjectContext
  return { context, deliveries, ...handlers, recordCalls: () => recordCalls }
}

describe('durable broker activity owner', () => {
  test('suppresses historical catchup reconciliation and reconciles the live tail', async () => {
    const historical = harness(false)
    await historical.ingest(historical.context, event)
    expect(historical.deliveries).toEqual([])

    const live = harness(true)
    await live.ingest(live.context, event)
    expect(live.deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-activity-reconcile:${event.eventId}`,
        parameter: { eventId: event.eventId, activityEvent: true },
      }),
    ])
  })

  test.each([
    { name: 'Fill', overrides: { projection: 'Fill' as const }, coveredMarker: true },
    { name: 'Fee', overrides: { projection: 'Fee' as const }, coveredMarker: true },
    { name: 'Bust', overrides: { projection: 'Bust' as const }, coveredMarker: true },
    { name: 'Duplicate', overrides: { projection: 'Duplicate' as const }, coveredMarker: true },
    { name: 'CanonicalOnly', overrides: { projection: 'CanonicalOnly' as const }, coveredMarker: false },
    { name: 'ReconcileRequired', overrides: { projection: 'ReconcileRequired' as const }, coveredMarker: false },
    { name: 'incomplete fill-fee', overrides: { fillFeeComplete: false }, coveredMarker: false },
    { name: 'missing completionHash', overrides: { completionHash: null }, coveredMarker: false },
  ])(
    'attaches activityEvent coverage marker only for complete fill/fee projections ($name)',
    async ({ overrides, coveredMarker }) => {
      const baseReceipt: BrokerActivityReceipt = {
        accepted: true,
        eventId: event.eventId,
        cursor: event.sourceEventId,
        caughtUp: true,
        replayFromId: '00000000000000000000000000',
        replayUntilId: event.sourceEventId,
        completionHash: 'f'.repeat(64),
        fillFeeComplete: true,
        sourceRevision,
        replayed: false,
        projection: 'Fill',
        projectionContract: brokerActivityProjectionContract,
        ...overrides,
      }
      const h = harness(true, event, { _tag: 'Accepted', receipt: baseReceipt })
      await h.ingest(h.context, event)
      expect(h.deliveries).toEqual([
        expect.objectContaining({
          service: 'BaynBrokerObservations',
          method: 'reconcile',
          idempotencyKey: `broker-activity-reconcile:${event.eventId}`,
          parameter: coveredMarker ? { eventId: event.eventId, activityEvent: true } : { eventId: event.eventId },
        }),
      ])
    },
  )

  test('rejects a journaled predecessor revision before persistence', async () => {
    const predecessor = {
      ...event,
      session: { ...event.session, sourceRevision: 'c'.repeat(40) },
    } satisfies BrokerActivityEvent
    const retired = harness(false, predecessor)
    expect(await retired.ingest(retired.context, predecessor).catch((error: unknown) => error)).toMatchObject({
      message: 'broker activity source revision mismatch',
    })
    expect(retired.recordCalls()).toBe(0)
  })

  test('reconciles and rejects a late publication that contradicts retained coverage', async () => {
    const conflict = harness(false, event, { _tag: 'CoverageConflict', eventId: event.eventId })
    expect(await conflict.ingest(conflict.context, event).catch((error: unknown) => error)).toMatchObject({
      message: 'broker activity contradicts retained publication coverage',
    })
    expect(conflict.deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-activity-reconcile:${event.eventId}`,
        parameter: { eventId: event.eventId },
      }),
    ])
  })

  test('rejects cursor read with 409 when broker observation owner revision is not active, then serves accepted cursor', async () => {
    let ownerActive = false
    const h = harness(true, event, undefined, {
      cursor: async () =>
        ownerActive
          ? {
              _tag: 'Accepted',
              receipt: {
                cursor: event.sourceEventId,
                caughtUp: true,
                replayFromId: '00000000000000000000000000',
                replayUntilId: event.sourceEventId,
                completionHash: 'f'.repeat(64),
                fillFeeComplete: true,
                sourceRevision,
              },
            }
          : { _tag: 'RetiredRevision', activeSourceRevision: 'a'.repeat(40) },
    })
    expect(
      await h.cursor(h.context as unknown as ObjectSharedContext, {}).catch((error: unknown) => error),
    ).toMatchObject({
      code: 409,
      message: 'broker activity owner revision is retired',
    })
    expect(h.deliveries).toEqual([])

    ownerActive = true
    expect(await h.cursor(h.context as unknown as ObjectSharedContext, {})).toEqual({
      cursor: event.sourceEventId,
      caughtUp: true,
      replayFromId: '00000000000000000000000000',
      replayUntilId: event.sourceEventId,
      completionHash: 'f'.repeat(64),
      fillFeeComplete: true,
      sourceRevision,
      projectionContract: brokerActivityProjectionContract,
    })
  })

  test('rejects retired revision across ingest, catchup, and heartbeat with 409 without reconciling', async () => {
    const retired = { _tag: 'RetiredRevision' as const, activeSourceRevision: 'a'.repeat(40) }
    const catchup: BrokerActivityCatchupComplete = {
      _tag: 'CatchupComplete',
      schemaVersion: brokerActivityVersion,
      eventId: '1'.repeat(64),
      session: event.session,
      receivedAt: at,
      cursor: null,
      replayFromId: '00000000000000000000000000',
      replayUntilId: '00000000000000000000000009',
      eventCount: 0,
      prefixHash: '2'.repeat(64),
      rangeRequestHash: '3'.repeat(64),
      completionHash: 'f'.repeat(64),
    }
    const heartbeat: BrokerActivityHeartbeat = {
      _tag: 'Heartbeat',
      schemaVersion: brokerActivityVersion,
      eventId: '4'.repeat(64),
      session: event.session,
      receivedAt: at,
      cursor: null,
    }
    const h = harness(true, event, retired, {
      verify: (candidate) => Result.succeed(candidate as BrokerActivityMessage),
      completeCatchup: async () => retired,
      heartbeat: async () => retired,
    })
    for (const call of [
      () => h.ingest(h.context, event),
      () => h.catchup(h.context, catchup),
      () => h.heartbeat(h.context, heartbeat),
    ]) {
      expect(await call().catch((error: unknown) => error)).toMatchObject({
        code: 409,
        message: 'broker activity owner revision is retired',
      })
    }
    expect(h.deliveries).toEqual([])
  })

  test('rejects mismatched heartbeat with 409 without retrying or reconciling', async () => {
    const heartbeat: BrokerActivityHeartbeat = {
      _tag: 'Heartbeat',
      schemaVersion: brokerActivityVersion,
      eventId: '4'.repeat(64),
      session: event.session,
      receivedAt: at,
      cursor: event.sourceEventId,
    }
    let heartbeatCalls = 0
    const h = harness(true, heartbeat, undefined, {
      heartbeat: async () => {
        heartbeatCalls += 1
        return { _tag: 'HeartbeatConflict', eventId: heartbeat.eventId }
      },
    })
    expect(await h.heartbeat(h.context, heartbeat).catch((error: unknown) => error)).toMatchObject({
      code: 409,
      message: 'broker activity heartbeat does not cover a caught-up durable cursor',
    })
    expect(heartbeatCalls).toBe(1)
    expect(h.deliveries).toEqual([])
  })

  test('keeps clean range completion separate from liveness and attaches heartbeat activity evidence only when complete', async () => {
    const replayFromId = '00000000000000000000000000'
    const replayUntilId = '00000000000000000000000009'
    const completionHash = 'f'.repeat(64)
    const catchup: BrokerActivityCatchupComplete = {
      _tag: 'CatchupComplete',
      schemaVersion: brokerActivityVersion,
      eventId: '1'.repeat(64),
      session: event.session,
      receivedAt: at,
      cursor: null,
      replayFromId,
      replayUntilId,
      eventCount: 0,
      prefixHash: '2'.repeat(64),
      rangeRequestHash: '3'.repeat(64),
      completionHash,
    }
    const heartbeat = (eventId: string, cursor: string | null): BrokerActivityHeartbeat => ({
      _tag: 'Heartbeat',
      schemaVersion: brokerActivityVersion,
      eventId,
      session: { ...event.session, sessionId: 'live-session', requestId: 'live-request' },
      receivedAt: at,
      cursor,
    })
    let nextReceipt = {
      cursor: null as string | null,
      caughtUp: true,
      replayFromId,
      replayUntilId,
      completionHash,
      fillFeeComplete: true,
      sourceRevision,
      activated: true,
    }
    const h = harness(false, event, undefined, {
      verify: (candidate) => Result.succeed(candidate as BrokerActivityMessage),
      completeCatchup: async () => ({
        _tag: 'Accepted',
        receipt: {
          cursor: null,
          caughtUp: true,
          replayFromId,
          replayUntilId,
          completionHash,
          fillFeeComplete: true,
          sourceRevision,
        },
      }),
      heartbeat: async () => ({ _tag: 'Accepted', receipt: nextReceipt }),
    })

    await h.catchup(h.context, catchup)
    expect(h.deliveries).toEqual([])

    const readyHb = heartbeat('4'.repeat(64), null)
    await h.heartbeat(h.context, readyHb)
    expect(h.deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-activity-reconcile:${readyHb.eventId}`,
        parameter: {
          eventId: readyHb.eventId,
          activityEvidence: brokerActivitySessionEvidence({
            sourceRevision,
            cursor: null,
            completionHash,
            sessionId: readyHb.session.sessionId,
            requestId: readyHb.session.requestId,
          }),
        },
      }),
    ])

    // Impaired fill-fee completeness omits activityEvidence; steady-state heartbeats never reconcile.
    const impairedHb = heartbeat('5'.repeat(64), event.sourceEventId)
    nextReceipt = { ...nextReceipt, cursor: event.sourceEventId, fillFeeComplete: false, activated: true }
    await h.heartbeat(h.context, impairedHb)
    expect(h.deliveries[1]).toEqual(
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-activity-reconcile:${impairedHb.eventId}`,
        parameter: { eventId: impairedHb.eventId },
      }),
    )

    nextReceipt = { ...nextReceipt, fillFeeComplete: true, activated: false }
    await h.heartbeat(h.context, impairedHb)
    expect(h.deliveries).toHaveLength(2)
  })

  test('uses canonical retained reconcileEventId on replay while returning the delivery eventId', async () => {
    const originalEventId = '9'.repeat(64)
    const replayedReceipt: BrokerActivityReceipt = {
      accepted: true,
      eventId: event.eventId,
      cursor: event.sourceEventId,
      caughtUp: true,
      replayFromId: '00000000000000000000000000',
      replayUntilId: event.sourceEventId,
      completionHash: 'f'.repeat(64),
      fillFeeComplete: true,
      sourceRevision,
      replayed: true,
      projection: 'Fill',
      projectionContract: brokerActivityProjectionContract,
    }
    const covered = harness(true, event, {
      _tag: 'Accepted',
      reconcileEventId: originalEventId,
      receipt: replayedReceipt,
    })
    expect(await covered.ingest(covered.context, event)).toEqual(replayedReceipt)
    expect(covered.deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-activity-reconcile:${originalEventId}`,
        parameter: { eventId: originalEventId, activityEvent: true },
      }),
    ])

    const canonicalOnly = harness(true, event, {
      _tag: 'Accepted',
      reconcileEventId: originalEventId,
      receipt: { ...replayedReceipt, projection: 'CanonicalOnly' },
    })
    expect(await canonicalOnly.ingest(canonicalOnly.context, event)).toEqual({
      ...replayedReceipt,
      projection: 'CanonicalOnly',
    })
    expect(canonicalOnly.deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-activity-reconcile:${originalEventId}`,
        parameter: { eventId: originalEventId },
      }),
    ])
  })
})
