import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http2'
import { describe, expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { Clock, Config, Effect, Exit, Fiber, Option, Redacted, Schedule, Schema, Scope, Result } from 'effect'

import { makeBrokerIdentity, BrokerEnvironment, BrokerProvider } from '../broker/identity'
import {
  BrokerNotificationSchema,
  SignedBrokerNotificationSchema,
  brokerNotificationVersion,
  verifyBrokerNotification,
} from '../broker/notifications'
import { sha256 } from '../hash'
import { BrokerStreamReconciliationReason } from '../broker/trade-update-projection'
import {
  brokerActivityProjectionContract,
  brokerActivitySessionEvidence,
  brokerActivityVersion,
  verifyBrokerActivity,
  type BrokerActivityEvent,
  type BrokerActivityHeartbeat,
} from '../broker/activities'
import { ProtectionReleaseReferenceSchema, type ProtectionReleaseReference } from '../execution/events'
import { acquireRestateHttp2Server } from './restate-http2-server'
import { makeBaynBrokerActivities, type BrokerActivityRuntime } from './restate-broker-activities'
import {
  brokerObservationJsonSerde,
  makeBaynBrokerObservations,
  makeBaynBrokerSourceProjector,
  type BrokerObservationRuntime,
} from './restate-broker-observations'

const admin = Effect.runSync(Config.option(Config.String('BAYN_TEST_RESTATE_ADMIN_URL'))).pipe(Option.getOrUndefined)
const ingress = Effect.runSync(Config.option(Config.String('BAYN_TEST_RESTATE_INGRESS_URL'))).pipe(
  Option.getOrUndefined,
)
const describeRestate = admin === undefined || ingress === undefined ? describe.skip : describe
const reference = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.fromJsonString(
      Schema.Struct({
        description: Schema.String,
        accountId: Schema.String,
        keyId: Schema.String,
        secret: Schema.String,
        key: Schema.String,
        notification: SignedBrokerNotificationSchema,
      }),
    ),
  )(readFileSync(new URL('../../../dorvud/fixtures/bayn-broker-notification-v1.json', import.meta.url), 'utf8')),
)
const connection = {
  identity: Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId: randomUUID(),
    }),
  ),
  key: Redacted.make(reference.keyId),
  secret: Redacted.make(reference.secret),
}
const original = Result.getOrThrow(
  Schema.decodeUnknownResult(Schema.fromJsonString(BrokerNotificationSchema))(reference.notification.message),
)
const sourceRevision = '2'.repeat(40)
const eventId = sha256(
  `${connection.identity.identityHash}\n${original._tag === 'TradeUpdate' ? original.frameJson : `${original.session.sessionId}\nready`}`,
)
const message = JSON.stringify({
  ...original,
  eventId,
  session: {
    ...original.session,
    identityHash: connection.identity.identityHash,
    accountId: connection.identity.accountId,
    sourceRevision,
  },
})
const fixture = {
  notification: {
    schemaVersion: 'bayn.signed-broker-notification.v1',
    message,
    signature: createHmac('sha256', reference.secret).update(`${brokerNotificationVersion}\n${message}`).digest('hex'),
  },
}
const config = {
  controllerKey: connection.identity.identityHash,
  sourceRevision,
  maxAgeMs: 60_000,
  freshnessLeadMs: 5_000,
  operationTimeoutMs: 5_000,
}
const json = (url: string, body?: unknown, headers?: Record<string, string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, {
        signal,
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        headers: { 'content-type': 'application/json', ...headers },
      })
      if (!response.ok) throw new Error(`Local Restate returned ${response.status}: ${await response.text()}`)
      return response.json() as Promise<unknown>
    },
    catch: (cause) => cause,
  })
const waitFor = (check: () => Effect.Effect<boolean, unknown>) =>
  Effect.suspend(check).pipe(
    Effect.flatMap((ready) => (ready ? Effect.void : Effect.fail('local observation owner has not advanced'))),
    Effect.retry({ schedule: Schedule.spaced('100 millis'), times: 100 }),
  )
// SDK definitions deliberately hide implementation options in their public client type.
// Override only the test endpoint, rather than weakening production's operation deadline.
const alwaysReplay = <A extends { name: string }>(service: A): A => {
  const definition = service as A & { options?: restate.ObjectOptions }
  definition.options = { ...definition.options, inactivityTimeout: 0 }
  return service
}
const localTargets = () => {
  if (admin === undefined || ingress === undefined) throw new Error('Missing local Restate URLs')
  for (const target of [admin, ingress])
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(target).hostname))
      throw new Error('Restate integration targets must be local')
  return { admin, ingress }
}
const deployRestate = (adminUrl: string, services: Parameters<typeof restate.createEndpointHandler>[0]['services']) =>
  Effect.gen(function* () {
    const server = createServer(restate.createEndpointHandler({ services }))
    yield* acquireRestateHttp2Server(server, 0)
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing endpoint address')
    yield* json(`${adminUrl}/deployments`, { uri: `http://host.docker.internal:${address.port}`, force: true })
  })
const stubObservationRuntime = (
  ownerConnection: typeof connection,
  overrides: Partial<BrokerObservationRuntime>,
): BrokerObservationRuntime => ({
  verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, ownerConnection, nowMs),
  probeProtection: async () => undefined,
  recordNotification: async () => ({ covered: false }),
  isNotificationCovered: async () => false,
  isSourceNotificationCovered: async () => false,
  isActivityHeartbeatCovered: async () => false,
  project: () => Promise.reject(new Error('Unexpected projection')),
  invalidate: async () => undefined,
  activate: async () => undefined,
  poll: () => Promise.reject(new Error('Unexpected poll')),
  ...overrides,
})
const wakeReceiver = (record: (wake: unknown) => void = () => undefined) =>
  alwaysReplay(
    restate.object({
      name: 'BaynExecutionController',
      handlers: {
        wake: async (ctx: restate.ObjectContext, candidate: unknown) => {
          await ctx.run('record published wake', async () => {
            record(candidate)
          })
        },
      },
      options: { ingressPrivate: true },
    }),
  )

describeRestate('Real always-replay Restate broker ingress', () => {
  test('activity ingest recovers a lost persistence completion and advances the cursor once', async () => {
    const { admin, ingress } = localTargets()
    const activityIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: randomUUID(),
      }),
    )
    const activityConfig = { ...config, controllerKey: activityIdentity.identityHash }
    const activityConnection = { ...connection, identity: activityIdentity }
    const sourceEventId = '00000000000000000000000001'
    const refId = '00000000-0000-4000-8000-000000000001'
    const activityJson = JSON.stringify({
      account_id: activityIdentity.accountId,
      event_id: sourceEventId,
      ref_id: refId,
      activity_type: 'TRD',
    })
    const contentHash = sha256(activityJson)
    const activity: BrokerActivityEvent = {
      _tag: 'Event',
      schemaVersion: brokerActivityVersion,
      eventId: sha256(`${activityIdentity.identityHash}\nactivity\n${sourceEventId}\n${contentHash}`),
      sourceEventId,
      contentHash,
      refId,
      activityType: 'TRD',
      activityJson,
      receivedAt: '2026-11-21T16:00:00.000Z',
      session: {
        identityHash: activityConfig.controllerKey,
        accountId: activityIdentity.accountId,
        environment: BrokerEnvironment.Sandbox,
        credentialHash: sha256(reference.keyId),
        sessionId: 'activity-replay',
        sourceRevision,
        verifiedAt: '2026-11-21T16:00:00.000Z',
        connectedAt: '2026-11-21T16:00:00.000Z',
        requestId: 'activity-replay',
      },
    }
    const activityMessage = JSON.stringify(activity)
    const signedActivity = {
      schemaVersion: 'bayn.signed-broker-activity.v1',
      message: activityMessage,
      signature: createHmac('sha256', reference.secret)
        .update(`${brokerActivityVersion}\n${activityMessage}`)
        .digest('hex'),
    }
    let stored = false
    let attempts = 0
    const reconciliations: unknown[] = []
    const state = () => ({
      cursor: stored ? activity.sourceEventId : null,
      caughtUp: true,
      replayFromId: '00000000000000000000000000',
      replayUntilId: '00000000000000000000000000',
      completionHash: sha256('prior range'),
      fillFeeComplete: true,
      sourceRevision,
    })
    const runtime: BrokerActivityRuntime = {
      verify: (candidate, nowMs) => verifyBrokerActivity(candidate, activityConnection, nowMs),
      cursor: async () => state(),
      record: async (_signal, selected) => {
        expect(selected).toEqual(activity)
        attempts++
        if (!stored) {
          stored = true
          throw new Error('Injected lost completion after persisting the activity')
        }
        return {
          _tag: 'Accepted',
          receipt: {
            ...state(),
            accepted: true,
            eventId: activity.eventId,
            replayed: true,
            projection: 'Fill',
            projectionContract: brokerActivityProjectionContract,
          },
        }
      },
      completeCatchup: async () => {
        throw new Error('Unexpected catchup')
      },
      heartbeat: async () => {
        throw new Error('Unexpected heartbeat')
      },
    }
    const observations = alwaysReplay(
      restate.object({
        name: 'BaynBrokerObservations',
        handlers: {
          reconcile: restate.handlers.object.exclusive(
            { ingressPrivate: true, idempotencyRetention: { days: 7 } },
            (ctx: restate.ObjectContext, input: unknown) =>
              ctx.run('record activity reconciliation', async () => {
                reconciliations.push(input)
              }),
          ),
        },
      }),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = createServer(
            restate.createEndpointHandler({
              services: [alwaysReplay(makeBaynBrokerActivities(activityConfig, runtime)), observations],
            }),
          )
          yield* acquireRestateHttp2Server(server, 0)
          const address = server.address()
          if (address === null || typeof address === 'string') throw new Error('Missing endpoint address')
          yield* json(`${admin}/deployments`, { uri: `http://host.docker.internal:${address.port}`, force: true })
          expect(yield* json(`${admin}/services/BaynBrokerActivities`)).toMatchObject({ inactivity_timeout: '0s' })
          const base = `${ingress}/BaynBrokerActivities/${activityConfig.controllerKey}`
          const headers = { 'idempotency-key': activity.eventId }
          const receipt = yield* json(`${base}/ingest`, signedActivity, headers)
          expect(receipt).toMatchObject({ cursor: activity.sourceEventId, replayed: true })
          expect(yield* json(`${base}/ingest`, signedActivity, headers)).toEqual(receipt)
          expect(yield* json(`${base}/cursor`, {})).toMatchObject({ cursor: activity.sourceEventId })
          yield* waitFor(() => Effect.sync(() => reconciliations.length > 0))
          expect(attempts).toBe(2)
          expect(reconciliations).toEqual([{ eventId: activity.eventId }])
        }).pipe(Effect.timeout('20 seconds')),
      ),
    )
  }, 25_000)

  test('verified public ingress coalesces republication and survives a process restart before its quota deadline', async () => {
    const { admin, ingress } = localTargets()
    let activations = 0
    let captures = 0
    let wakes = 0
    const captureCountsAtProbe: number[] = []
    const proofReads = new Map<string, ProtectionReleaseReference>()
    const protectionWakes: unknown[] = []
    const protectionCycleId = sha256(`${config.controllerKey}:pending-close`)
    const clock = Clock.Clock.defaultValue()
    const runtime: BrokerObservationRuntime = {
      verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, connection, nowMs),
      probeProtection: async (_signal, cycleId, claimId) => {
        expect(cycleId).toBe(protectionCycleId)
        captureCountsAtProbe.push(captures)
        const retained = proofReads.get(claimId)
        if (retained !== undefined) return retained
        proofReads.set(claimId, {
          proofId: sha256(claimId),
          cycleId,
          checkedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
        })
        throw new Error('Injected lost completion after persisting proof')
      },
      recordNotification: async () => ({ covered: false }),
      isNotificationCovered: async () => false,
      isSourceNotificationCovered: async () => false,
      isActivityHeartbeatCovered: async () => false,
      project: async (_signal, eventId) => ({
        _tag: 'ReconcileRequired',
        eventId,
        observedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
        reason: BrokerStreamReconciliationReason.SessionBoundary,
      }),
      invalidate: async () => undefined,
      activate: async () => {
        activations += 1
      },
      poll: async () => {
        captures += 1
        const now = clock.currentTimeMillisUnsafe()
        return {
          poll: {
            _tag: 'Published',
            snapshotHash: captures.toString(16).padStart(64, '0'),
            observedAt: new Date(now).toISOString(),
            nextPollNotBeforeMs: captures === 2 ? now : now + 3_000,
          },
          startedAtMs: now,
          completedAtMs: now,
        }
      },
    }
    const makeObserved = () => alwaysReplay(makeBaynBrokerObservations(config, runtime))
    const makeProjector = () => alwaysReplay(makeBaynBrokerSourceProjector(config, runtime))
    const bridge = alwaysReplay(
      restate.service({
        name: 'ObservationTestBridge',
        handlers: {
          start: (ctx: restate.Context) =>
            ctx.genericCall({
              service: 'BaynBrokerObservations',
              method: 'activate',
              key: config.controllerKey,
              parameter: { sourceRevision: config.sourceRevision },
              inputSerde: brokerObservationJsonSerde,
              outputSerde: brokerObservationJsonSerde,
            }),
          status: (ctx: restate.Context) =>
            ctx.genericCall({
              service: 'BaynBrokerObservations',
              method: 'status',
              key: config.controllerKey,
              parameter: {},
              inputSerde: brokerObservationJsonSerde,
              outputSerde: brokerObservationJsonSerde,
            }),
          reject: (ctx: restate.Context, rejectedSnapshotHash: string) =>
            ctx.genericCall({
              service: 'BaynBrokerObservations',
              method: 'freshness',
              key: config.controllerKey,
              parameter: { sourceRevision: config.sourceRevision, rejectedSnapshotHash },
              inputSerde: brokerObservationJsonSerde,
            }),
          refresh: (ctx: restate.Context) =>
            ctx.genericCall({
              service: 'BaynBrokerObservations',
              method: 'refresh',
              key: config.controllerKey,
              parameter: { sourceRevision: config.sourceRevision, cycleId: protectionCycleId },
              inputSerde: brokerObservationJsonSerde,
            }),
        },
      }),
    )
    const receiver = wakeReceiver((wake) => {
      if (typeof wake === 'object' && wake !== null && '_tag' in wake && wake._tag === 'ProtectionRelease')
        protectionWakes.push(wake)
      else wakes++
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const endpointScope = yield* Scope.fork(yield* Effect.scope)
          const server = createServer(
            restate.createEndpointHandler({ services: [makeObserved(), makeProjector(), bridge, receiver] }),
          )
          yield* acquireRestateHttp2Server(server, 0).pipe(Effect.provideService(Scope.Scope, endpointScope))
          const address = server.address()
          if (address === null || typeof address === 'string') throw new Error('Missing endpoint address')
          const register = () =>
            json(`${admin}/deployments`, { uri: `http://host.docker.internal:${address.port}`, force: true })
          yield* register()
          const service = yield* json(`${admin}/services/BaynBrokerObservations`)
          expect(service).toMatchObject({ inactivity_timeout: '0s' })
          const invoke = (method: string, body: unknown = {}, headers?: Record<string, string>) =>
            json(`${ingress}/ObservationTestBridge/${method}`, body, headers)
          const activationId = randomUUID()
          const activated = yield* invoke('start', {}, { 'idempotency-key': activationId })
          expect(activated).toMatchObject({
            sourceRevision: config.sourceRevision,
            epoch: 1,
            sequence: 1,
            captureScheduled: false,
          })
          expect(yield* invoke('start', {}, { 'idempotency-key': activationId })).toEqual(activated)
          expect(activations).toBe(1)
          expect(captures).toBe(1)
          const rejected = yield* Effect.promise(() =>
            fetch(`${ingress}/BaynBrokerObservations/${config.controllerKey}/notify`, {
              method: 'POST',
              body: JSON.stringify({ ...fixture.notification, signature: 'f'.repeat(64) }),
              headers: { 'content-type': 'application/json' },
            }),
          )
          expect(rejected.status).toBe(400)
          const denied = yield* Effect.promise(() =>
            fetch(`${ingress}/BaynBrokerObservations/${config.controllerKey}/activate`, {
              method: 'POST',
              body: JSON.stringify({ sourceRevision: config.sourceRevision }),
              headers: { 'content-type': 'application/json' },
            }),
          )
          expect(denied.status).toBe(400)
          yield* Effect.all(
            Array.from({ length: 100 }, () =>
              json(`${ingress}/BaynBrokerObservations/${config.controllerKey}/notify`, fixture.notification),
            ),
            { concurrency: 20 },
          )
          yield* waitFor(() =>
            invoke('status').pipe(
              Effect.map(
                (state) =>
                  typeof state === 'object' &&
                  state !== null &&
                  'captureScheduled' in state &&
                  state.captureScheduled === true,
              ),
            ),
          )
          expect(captures).toBe(1)
          yield* Scope.close(endpointScope, Exit.succeed(undefined))
          yield* Effect.sleep('300 millis')
          const restarted = createServer(
            restate.createEndpointHandler({ services: [makeObserved(), makeProjector(), bridge, receiver] }),
          )
          yield* acquireRestateHttp2Server(restarted, address.port)
          yield* register()
          yield* waitFor(() =>
            invoke('status').pipe(
              Effect.map(
                (state) =>
                  typeof state === 'object' &&
                  state !== null &&
                  'captureScheduled' in state &&
                  state.captureScheduled === false &&
                  captures === 2,
              ),
            ),
          )
          expect(activations).toBe(1)
          yield* json(`${ingress}/BaynBrokerObservations/${config.controllerKey}/notify`, fixture.notification)
          yield* Effect.sleep('300 millis')
          expect(captures).toBe(2)
          expect(yield* invoke('status')).toMatchObject({ captureScheduled: false, sequence: 3 })
          yield* waitFor(() => Effect.sync(() => wakes === 2))
          const counts = yield* json(
            `${admin}/query`,
            {
              query: `SELECT target_service_name AS service, target_handler_name AS handler, COUNT(*) AS invocations FROM sys_invocation WHERE target_service_key = '${config.controllerKey}' AND ((target_service_name = 'BaynBrokerSourceProjector' AND target_handler_name = 'project') OR (target_service_name = 'BaynBrokerObservations' AND target_handler_name = 'reconcile')) GROUP BY target_service_name,target_handler_name ORDER BY target_service_name`,
            },
            { accept: 'application/json' },
          )
          expect(counts).toEqual({
            rows: [
              { service: 'BaynBrokerObservations', handler: 'reconcile', invocations: 1 },
              { service: 'BaynBrokerSourceProjector', handler: 'project', invocations: 1 },
            ],
          })
          yield* invoke('refresh')
          yield* waitFor(() => Effect.sync(() => protectionWakes.length === 1))
          expect(captureCountsAtProbe).toEqual([2, 2])
          expect(proofReads.size).toBe(1)
          const [proof] = proofReads.values()
          if (proof === undefined || !Schema.is(ProtectionReleaseReferenceSchema)(proof))
            throw new Error('Missing retained release proof')
          expect(protectionWakes).toEqual([
            {
              schemaVersion: 'bayn.execution-wakeup.v1',
              sourceRevision: config.sourceRevision,
              _tag: 'ProtectionRelease',
              eventId: proof.proofId,
              ...proof,
            },
          ])
          yield* waitFor(() =>
            invoke('status').pipe(
              Effect.map(
                (state) =>
                  typeof state === 'object' &&
                  state !== null &&
                  'captureScheduled' in state &&
                  state.captureScheduled === false &&
                  captures === 3,
              ),
            ),
          )
          expect(captures).toBe(3)
          yield* waitFor(() => Effect.sync(() => wakes === 3))
          const rejectedHash = '3'.padStart(64, '0')
          yield* invoke('reject', rejectedHash)
          yield* invoke('reject', rejectedHash)
          yield* waitFor(() => Effect.sync(() => wakes === 4))
          yield* invoke('reject', rejectedHash)
          expect(yield* invoke('status')).toMatchObject({
            captureScheduled: false,
            lastSnapshotHash: '4'.padStart(64, '0'),
          })
          expect(captures).toBe(4)
        }),
      ),
    )
  }, 30_000)
  test('replay after a journaled deadline and wake tolerates a changed live transport clock without recapturing', async () => {
    const { admin, ingress } = localTargets()
    let attempts = 0
    let captures = 0
    let clockOffsetMs = 0
    const clock = Clock.Clock.defaultValue()
    const replayKey = randomUUID().replaceAll('-', '').repeat(2)
    const observations = alwaysReplay(
      makeBaynBrokerObservations(
        { ...config, controllerKey: replayKey },
        stubObservationRuntime(connection, {
          project: async (_signal, eventId) => ({
            _tag: 'ReconcileRequired',
            eventId,
            observedAt: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
            reason: BrokerStreamReconciliationReason.SessionBoundary,
          }),
          poll: async () => {
            captures++
            const now = clock.currentTimeMillisUnsafe()
            return {
              poll: {
                _tag: 'Published',
                snapshotHash: '4'.repeat(64),
                observedAt: new Date(now).toISOString(),
                nextPollNotBeforeMs: 0,
              },
              startedAtMs: now,
              completedAtMs: now,
            }
          },
        }),
        [
          ({ request }) => ({
            interceptor: {
              handler: async (next) => {
                await next()
                if (request.target.handler === 'activate' && ++attempts === 1) {
                  clockOffsetMs = 60_000
                  throw new Error('Injected lost completion after journaled delayed send')
                }
              },
            },
          }),
        ],
        { currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + clockOffsetMs },
      ),
    )
    const bridge = alwaysReplay(
      restate.service({
        name: 'ObservationReplayBridge',
        handlers: {
          start: (ctx: restate.Context) =>
            ctx.genericCall({
              service: 'BaynBrokerObservations',
              method: 'activate',
              key: replayKey,
              parameter: { sourceRevision: config.sourceRevision },
              inputSerde: brokerObservationJsonSerde,
              outputSerde: brokerObservationJsonSerde,
            }),
        },
      }),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* deployRestate(admin, [observations, bridge, wakeReceiver()])
          expect(yield* json(`${ingress}/ObservationReplayBridge/start`, {})).toMatchObject({
            lastSnapshotHash: '4'.repeat(64),
          })
          expect(attempts).toBeGreaterThanOrEqual(2)
          expect(captures).toBe(1)
        }),
      ),
    )
  }, 15_000)

  test('queued activation heartbeat avoids redundant invalidation under always-replay while a reconnect reconciles', async () => {
    const { admin, ingress } = localTargets()
    const handoverIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: randomUUID(),
      }),
    )
    const handoverConfig = { ...config, controllerKey: handoverIdentity.identityHash }
    const handoverConnection = { ...connection, identity: handoverIdentity }
    const clock = Clock.Clock.defaultValue()
    const cursorId = '00000000000000000000000001'
    const completionHash = sha256('handover-range')
    const evidenceFor = (sessionId: string, requestId: string) =>
      brokerActivitySessionEvidence({ sourceRevision, cursor: cursorId, completionHash, sessionId, requestId })
    const cursorState = {
      cursor: cursorId,
      caughtUp: true,
      replayFromId: '00000000000000000000000000',
      replayUntilId: cursorId,
      completionHash,
      fillFeeComplete: true,
      sourceRevision,
    }
    const at = new Date(clock.currentTimeMillisUnsafe()).toISOString()
    const signedHeartbeat = (sessionId: string, requestId: string) => {
      const heartbeat: BrokerActivityHeartbeat = {
        _tag: 'Heartbeat',
        schemaVersion: brokerActivityVersion,
        eventId: sha256(`${handoverIdentity.identityHash}\nactivity-heartbeat\n${sessionId}\n${cursorId}\n${at}`),
        session: {
          identityHash: handoverIdentity.identityHash,
          accountId: handoverIdentity.accountId,
          environment: BrokerEnvironment.Sandbox,
          credentialHash: sha256(reference.keyId),
          sessionId,
          sourceRevision,
          verifiedAt: at,
          connectedAt: at,
          requestId,
        },
        receivedAt: at,
        cursor: cursorId,
      }
      const encoded = JSON.stringify(heartbeat)
      return {
        eventId: heartbeat.eventId,
        signed: {
          schemaVersion: 'bayn.signed-broker-activity.v1',
          message: encoded,
          signature: createHmac('sha256', reference.secret)
            .update(`${brokerActivityVersion}\n${encoded}`)
            .digest('hex'),
        },
      }
    }
    const initialHb = signedHeartbeat('handover-session-1', 'handover-request-1')
    const reconnectHb = signedHeartbeat('handover-session-2', 'handover-request-2')
    let activeSession: { sessionId: string; requestId: string } | undefined
    const heartbeatArrived = Promise.withResolvers<void>()
    let captures = 0
    let invalidations = 0
    let coverageChecks = 0
    let published: { snapshotHash: string; activityEvidence?: string } | undefined

    const activityRuntime: BrokerActivityRuntime = {
      verify: (candidate, nowMs) => verifyBrokerActivity(candidate, handoverConnection, nowMs),
      cursor: async () => cursorState,
      record: () => Promise.reject(new Error('Unexpected activity ingest')),
      completeCatchup: () => Promise.reject(new Error('Unexpected activity catchup')),
      heartbeat: async (_signal, hb) => {
        const activated =
          activeSession?.sessionId !== hb.session.sessionId || activeSession?.requestId !== hb.session.requestId
        activeSession = { sessionId: hb.session.sessionId, requestId: hb.session.requestId }
        if (hb.session.sessionId === 'handover-session-1') heartbeatArrived.resolve()
        return { _tag: 'Accepted', receipt: { ...cursorState, activated } }
      },
    }
    const observationRuntime = stubObservationRuntime(handoverConnection, {
      isActivityHeartbeatCovered: async (_signal, snapshotHash, activityEvidence) => {
        coverageChecks += 1
        return (
          activeSession !== undefined &&
          published?.snapshotHash === snapshotHash &&
          published.activityEvidence === activityEvidence &&
          evidenceFor(activeSession.sessionId, activeSession.requestId) === activityEvidence
        )
      },
      invalidate: async () => {
        invalidations += 1
        published = undefined
      },
      poll: async (_signal, reservation) => {
        if (reservation.handoff === true && activeSession === undefined) {
          await heartbeatArrived.promise
          await new Promise((resolve) => setTimeout(resolve, 150))
        }
        captures += 1
        const now = clock.currentTimeMillisUnsafe()
        const snapshotHash = captures.toString(16).padStart(64, '0')
        const activityEvidence =
          activeSession === undefined ? undefined : evidenceFor(activeSession.sessionId, activeSession.requestId)
        published = { snapshotHash, ...(activityEvidence === undefined ? {} : { activityEvidence }) }
        return {
          poll: {
            _tag: 'Published',
            snapshotHash,
            observedAt: new Date(now).toISOString(),
            ...(activityEvidence === undefined ? {} : { activityEvidence }),
            nextPollNotBeforeMs: 0,
          },
          startedAtMs: now,
          completedAtMs: now,
        }
      },
    })
    const callObservation = (ctx: restate.Context, method: 'activate' | 'status', parameter: unknown) =>
      ctx.genericCall({
        service: 'BaynBrokerObservations',
        method,
        key: handoverConfig.controllerKey,
        parameter,
        inputSerde: brokerObservationJsonSerde,
        outputSerde: brokerObservationJsonSerde,
      })
    const bridge = alwaysReplay(
      restate.service({
        name: 'ActivityHandoverBridge',
        handlers: {
          activate: (ctx: restate.Context) => callObservation(ctx, 'activate', { sourceRevision }),
          status: (ctx: restate.Context) => callObservation(ctx, 'status', {}),
        },
      }),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* deployRestate(admin, [
            alwaysReplay(makeBaynBrokerActivities(handoverConfig, activityRuntime)),
            alwaysReplay(makeBaynBrokerObservations(handoverConfig, observationRuntime)),
            bridge,
            wakeReceiver(),
          ])

          const activationFiber = yield* json(`${ingress}/ActivityHandoverBridge/activate`, {}).pipe(
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Effect.sleep('150 millis')
          const sendHb = (hb: ReturnType<typeof signedHeartbeat>) =>
            json(`${ingress}/BaynBrokerActivities/${handoverConfig.controllerKey}/heartbeat`, hb.signed, {
              'idempotency-key': hb.eventId,
            })
          yield* sendHb(initialHb)
          expect(yield* Fiber.join(activationFiber)).toMatchObject({
            lastSnapshotHash: '1'.padStart(64, '0'),
            captureScheduled: false,
          })

          yield* waitFor(() => Effect.sync(() => coverageChecks >= 1))
          yield* Effect.sleep('300 millis')
          expect({ invalidations, captures }).toEqual({ invalidations: 0, captures: 1 })
          expect(yield* json(`${ingress}/ActivityHandoverBridge/status`, {})).toMatchObject({
            lastSnapshotHash: '1'.padStart(64, '0'),
            captureScheduled: false,
          })

          yield* sendHb(reconnectHb)
          yield* waitFor(() => Effect.sync(() => captures === 2))
          expect(invalidations).toBe(1)
          expect(yield* json(`${ingress}/ActivityHandoverBridge/status`, {})).toMatchObject({
            lastSnapshotHash: '2'.padStart(64, '0'),
            captureScheduled: false,
          })
        }).pipe(Effect.timeout('25 seconds')),
      ),
    )
  }, 30_000)

  test('queued source notification and heartbeat avoid redundant invalidation under always-replay while reconnect and activity ingest reconcile', async () => {
    const { admin, ingress } = localTargets()
    const overlapIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: randomUUID(),
      }),
    )
    const overlapConfig = { ...config, controllerKey: overlapIdentity.identityHash }
    const overlapConnection = { ...connection, identity: overlapIdentity }
    const clock = Clock.Clock.defaultValue()
    const cursorId = '00000000000000000000000001'
    const completionHash = sha256('source-overlap-range')
    const evidenceFor = (sessionId: string, requestId: string) =>
      brokerActivitySessionEvidence({ sourceRevision, cursor: cursorId, completionHash, sessionId, requestId })
    let currentCursor = cursorId
    const cursorState = () => ({
      cursor: currentCursor,
      caughtUp: true,
      replayFromId: '00000000000000000000000000',
      replayUntilId: cursorId,
      completionHash,
      fillFeeComplete: true,
      sourceRevision,
    })
    const at = new Date(clock.currentTimeMillisUnsafe()).toISOString()
    const signedSessionReady = (sessionId: string) => {
      const eventId = sha256(`${overlapIdentity.identityHash}\n${sessionId}\nready`)
      const encoded = JSON.stringify({
        _tag: 'SessionReady',
        schemaVersion: brokerNotificationVersion,
        eventId,
        receivedAt: at,
        session: {
          identityHash: overlapIdentity.identityHash,
          accountId: overlapIdentity.accountId,
          environment: BrokerEnvironment.Sandbox,
          credentialHash: sha256(reference.keyId),
          sessionId,
          sourceRevision,
          verifiedAt: at,
          authenticatedAt: at,
          subscribedAt: at,
        },
      })
      return {
        eventId,
        signed: {
          schemaVersion: 'bayn.signed-broker-notification.v1',
          message: encoded,
          signature: createHmac('sha256', reference.secret)
            .update(`${brokerNotificationVersion}\n${encoded}`)
            .digest('hex'),
        },
      }
    }
    const signedHeartbeat = (sessionId: string, requestId: string) => {
      const heartbeat: BrokerActivityHeartbeat = {
        _tag: 'Heartbeat',
        schemaVersion: brokerActivityVersion,
        eventId: sha256(`${overlapIdentity.identityHash}\nactivity-heartbeat\n${sessionId}\n${cursorId}\n${at}`),
        session: {
          identityHash: overlapIdentity.identityHash,
          accountId: overlapIdentity.accountId,
          environment: BrokerEnvironment.Sandbox,
          credentialHash: sha256(reference.keyId),
          sessionId,
          sourceRevision,
          verifiedAt: at,
          connectedAt: at,
          requestId,
        },
        receivedAt: at,
        cursor: cursorId,
      }
      const encoded = JSON.stringify(heartbeat)
      return {
        eventId: heartbeat.eventId,
        signed: {
          schemaVersion: 'bayn.signed-broker-activity.v1',
          message: encoded,
          signature: createHmac('sha256', reference.secret)
            .update(`${brokerActivityVersion}\n${encoded}`)
            .digest('hex'),
        },
      }
    }
    const liveActivitySourceId = '00000000000000000000000002'
    const liveActivityRefId = '00000000-0000-4000-8000-000000000002'
    const liveActivityJson = JSON.stringify({
      account_id: overlapIdentity.accountId,
      event_id: liveActivitySourceId,
      ref_id: liveActivityRefId,
      activity_type: 'INT',
    })
    const liveActivityHash = sha256(liveActivityJson)
    const liveActivity: BrokerActivityEvent = {
      _tag: 'Event',
      schemaVersion: brokerActivityVersion,
      eventId: sha256(`${overlapIdentity.identityHash}\nactivity\n${liveActivitySourceId}\n${liveActivityHash}`),
      sourceEventId: liveActivitySourceId,
      contentHash: liveActivityHash,
      refId: liveActivityRefId,
      activityType: 'INT',
      activityJson: liveActivityJson,
      receivedAt: at,
      session: {
        identityHash: overlapIdentity.identityHash,
        accountId: overlapIdentity.accountId,
        environment: BrokerEnvironment.Sandbox,
        credentialHash: sha256(reference.keyId),
        sessionId: 'overlap-act-session-1',
        sourceRevision,
        verifiedAt: at,
        connectedAt: at,
        requestId: 'overlap-act-request-1',
      },
    }
    const liveActivityMessage = JSON.stringify(liveActivity)
    const signedLiveActivity = {
      eventId: liveActivity.eventId,
      signed: {
        schemaVersion: 'bayn.signed-broker-activity.v1',
        message: liveActivityMessage,
        signature: createHmac('sha256', reference.secret)
          .update(`${brokerActivityVersion}\n${liveActivityMessage}`)
          .digest('hex'),
      },
    }

    const initialNotif = signedSessionReady('overlap-source-session-1')
    const reconnectNotif = signedSessionReady('overlap-source-session-2')
    const initialHb = signedHeartbeat('overlap-act-session-1', 'overlap-act-request-1')

    let seq = 0
    let available = false
    let notificationFenceSeq = 0
    const recordedNotifications = new Map<string, number>()
    let activeSession: { sessionId: string; requestId: string } | undefined
    let published: { snapshotHash: string; activityEvidence?: string } | undefined
    const pollStarted = Promise.withResolvers<void>()
    const sourceReconcileQueued = Promise.withResolvers<void>()
    const heartbeatArrived = Promise.withResolvers<void>()
    let captures = 0
    let invalidations = 0
    let sourceCoverageChecks = 0
    let heartbeatCoverageChecks = 0

    const activityRuntime: BrokerActivityRuntime = {
      verify: (candidate, nowMs) => verifyBrokerActivity(candidate, overlapConnection, nowMs),
      cursor: async () => cursorState(),
      record: async (_signal, ev) => {
        available = false
        currentCursor = ev.sourceEventId
        return {
          _tag: 'Accepted',
          receipt: {
            ...cursorState(),
            accepted: true,
            eventId: ev.eventId,
            replayed: false,
            projection: 'CanonicalOnly',
            projectionContract: brokerActivityProjectionContract,
          },
        }
      },
      completeCatchup: () => Promise.reject(new Error('Unexpected activity catchup')),
      heartbeat: async (_signal, hb) => {
        const activated =
          activeSession?.sessionId !== hb.session.sessionId || activeSession?.requestId !== hb.session.requestId
        activeSession = { sessionId: hb.session.sessionId, requestId: hb.session.requestId }
        if (hb.session.sessionId === 'overlap-act-session-1') heartbeatArrived.resolve()
        return { _tag: 'Accepted', receipt: { ...cursorState(), activated } }
      },
    }
    const observationRuntime = stubObservationRuntime(overlapConnection, {
      recordNotification: async (_signal, notification) => {
        if (!recordedNotifications.has(notification.eventId)) recordedNotifications.set(notification.eventId, ++seq)
        const recorded = recordedNotifications.get(notification.eventId)!
        const covered = available && notificationFenceSeq >= recorded
        if (!covered) available = false
        return { covered }
      },
      isNotificationCovered: async (_signal, eventId) => {
        const recorded = recordedNotifications.get(eventId)
        const covered = recorded !== undefined && available && notificationFenceSeq >= recorded
        if (eventId === initialNotif.eventId && !covered) sourceReconcileQueued.resolve()
        return covered
      },
      isSourceNotificationCovered: async (_signal, snapshotHash, eventId) => {
        sourceCoverageChecks += 1
        const recorded = recordedNotifications.get(eventId)
        if (recorded === undefined || !available || published?.snapshotHash !== snapshotHash) return false
        if (notificationFenceSeq < recorded) return false
        for (const value of recordedNotifications.values()) if (value > notificationFenceSeq) return false
        return true
      },
      isActivityHeartbeatCovered: async (_signal, snapshotHash, activityEvidence) => {
        heartbeatCoverageChecks += 1
        return (
          available &&
          activeSession !== undefined &&
          published?.snapshotHash === snapshotHash &&
          published.activityEvidence === activityEvidence &&
          evidenceFor(activeSession.sessionId, activeSession.requestId) === activityEvidence
        )
      },
      project: async (_signal, eventId) => ({
        _tag: 'ReconcileRequired',
        eventId,
        observedAt: at,
        reason: BrokerStreamReconciliationReason.SessionBoundary,
      }),
      invalidate: async () => {
        invalidations += 1
        available = false
        published = undefined
      },
      poll: async (_signal, reservation) => {
        if (reservation.handoff === true) {
          pollStarted.resolve()
          await Promise.all([sourceReconcileQueued.promise, heartbeatArrived.promise])
          await new Promise((resolve) => setTimeout(resolve, 150))
        }
        const claimSeq = ++seq
        captures += 1
        const now = clock.currentTimeMillisUnsafe()
        const snapshotHash = captures.toString(16).padStart(64, '0')
        const activityEvidence =
          activeSession === undefined ? undefined : evidenceFor(activeSession.sessionId, activeSession.requestId)
        available = true
        notificationFenceSeq = claimSeq
        published = { snapshotHash, ...(activityEvidence === undefined ? {} : { activityEvidence }) }
        return {
          poll: {
            _tag: 'Published',
            snapshotHash,
            observedAt: new Date(now).toISOString(),
            ...(activityEvidence === undefined ? {} : { activityEvidence }),
            nextPollNotBeforeMs: 0,
          },
          startedAtMs: now,
          completedAtMs: now,
        }
      },
    })
    const callObservation = (ctx: restate.Context, method: 'activate' | 'status', parameter: unknown) =>
      ctx.genericCall({
        service: 'BaynBrokerObservations',
        method,
        key: overlapConfig.controllerKey,
        parameter,
        inputSerde: brokerObservationJsonSerde,
        outputSerde: brokerObservationJsonSerde,
      })
    const bridge = alwaysReplay(
      restate.service({
        name: 'SourceOverlapBridge',
        handlers: {
          activate: (ctx: restate.Context) => callObservation(ctx, 'activate', { sourceRevision }),
          status: (ctx: restate.Context) => callObservation(ctx, 'status', {}),
        },
      }),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* deployRestate(admin, [
            alwaysReplay(makeBaynBrokerActivities(overlapConfig, activityRuntime)),
            alwaysReplay(makeBaynBrokerObservations(overlapConfig, observationRuntime)),
            alwaysReplay(makeBaynBrokerSourceProjector(overlapConfig, observationRuntime)),
            bridge,
            wakeReceiver(),
          ])

          const activationFiber = yield* json(`${ingress}/SourceOverlapBridge/activate`, {}).pipe(
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Effect.promise(() => pollStarted.promise)

          // First enqueue source-projector reconcile behind activate, then heartbeat reconcile behind it.
          yield* json(`${ingress}/BaynBrokerObservations/${overlapConfig.controllerKey}/notify`, initialNotif.signed)
          yield* Effect.promise(() => sourceReconcileQueued.promise)
          yield* Effect.sleep('100 millis')
          yield* json(`${ingress}/BaynBrokerActivities/${overlapConfig.controllerKey}/heartbeat`, initialHb.signed, {
            'idempotency-key': initialHb.eventId,
          })

          expect(yield* Fiber.join(activationFiber)).toMatchObject({
            lastSnapshotHash: '1'.padStart(64, '0'),
            captureScheduled: false,
          })

          yield* waitFor(() => Effect.sync(() => sourceCoverageChecks >= 1 && heartbeatCoverageChecks >= 1))
          yield* Effect.sleep('300 millis')
          expect({ invalidations, captures }).toEqual({ invalidations: 0, captures: 1 })
          expect(yield* json(`${ingress}/SourceOverlapBridge/status`, {})).toMatchObject({
            lastSnapshotHash: '1'.padStart(64, '0'),
            captureScheduled: false,
          })

          // Reconnect notification after publication fails closed and reconciles once.
          yield* json(`${ingress}/BaynBrokerObservations/${overlapConfig.controllerKey}/notify`, reconnectNotif.signed)
          yield* waitFor(() => Effect.sync(() => captures === 2))
          expect(invalidations).toBe(1)
          expect(yield* json(`${ingress}/SourceOverlapBridge/status`, {})).toMatchObject({
            lastSnapshotHash: '2'.padStart(64, '0'),
            captureScheduled: false,
          })

          // Live activity ingest (absent from broker_source_events) fails closed and reconciles once.
          yield* json(
            `${ingress}/BaynBrokerActivities/${overlapConfig.controllerKey}/ingest`,
            signedLiveActivity.signed,
            { 'idempotency-key': signedLiveActivity.eventId },
          )
          yield* waitFor(() => Effect.sync(() => captures === 3))
          expect(invalidations).toBe(2)
          expect(yield* json(`${ingress}/SourceOverlapBridge/status`, {})).toMatchObject({
            lastSnapshotHash: '3'.padStart(64, '0'),
            captureScheduled: false,
          })
        }).pipe(Effect.timeout('25 seconds')),
      ),
    )
  }, 30_000)
})
