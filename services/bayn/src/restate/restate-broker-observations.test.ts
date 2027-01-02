import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { TerminalError, type ObjectContext, type ObjectSharedContext, type RunOptions } from '@restatedev/restate-sdk'
import { Effect, Redacted, Result, Schema } from 'effect'

import { makeBrokerIdentity, BrokerEnvironment, BrokerProvider } from '../broker/identity'
import { SignedBrokerNotificationSchema, verifyBrokerNotification } from '../broker/notifications'
import { type BrokerSourceProjectionAttempt, BrokerStreamReconciliationReason } from '../broker/trade-update-projection'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { settleCompletedBrokerObservationPoll } from '../composition/broker-observation-runtime'
import {
  brokerObservationMaximumQuotaWaitRetries,
  brokerObservationMaximumRecoveryDelayMs,
  brokerProtectionWaitMaximumAttempts,
  brokerSourceProjectionContract,
  makeBaynBrokerObservations,
  makeBaynBrokerSourceProjector,
  unavailableRecoveryDelayMs,
  type BrokerObservationPoll,
  type BrokerObservationRuntime,
  type BrokerObservationOwnerStateSchema,
} from './restate-broker-observations'

const fixture = Result.getOrThrow(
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
const identity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId: fixture.accountId,
  }),
)
const connection = { identity, key: Redacted.make(fixture.keyId), secret: Redacted.make(fixture.secret) }
const controllerKey = identity.identityHash
const sourceRevision = 'a'.repeat(40)
const initialNow = Date.parse('2026-11-11T17:37:20.000Z')
const config = { controllerKey, sourceRevision, maxAgeMs: 60_000, freshnessLeadMs: 30_000, operationTimeoutMs: 30_000 }
type State = typeof BrokerObservationOwnerStateSchema.Type
type Delivery = {
  service: string
  method: string
  parameter: unknown
  idempotencyKey: string
  delay?: { milliseconds: number }
}
const harness = (
  input: {
    runtime?: Partial<BrokerObservationRuntime>
    state?: State
    previous?: unknown
    key?: string
    elapsedMs?: number
    quotaDeadline?: number
    legacyBudget?: number
    runResults?: Map<string, unknown>
    loseResult?: 'before-journal' | 'after-journal'
    ownerConfig?: Partial<typeof config>
  } = {},
) => {
  const durable = new Map<string, unknown>([
    ...(input.state === undefined ? [] : [['observation', input.state] as const]),
    ...(input.previous === undefined ? [] : [['polling', input.previous] as const]),
    ...(input.legacyBudget === undefined ? [] : [['next-poll-not-before-ms', input.legacyBudget] as const]),
  ])
  let quotaDeadline = input.quotaDeadline ?? 0
  let activations = 0
  let polls = 0
  let invalidations = 0
  let now = initialNow
  let request = 0
  const handoffs: boolean[] = []
  const sleeps: number[] = []
  const commands: string[] = []
  const runOptions = new Map<string, RunOptions<unknown> | undefined>()
  const deliveries: Delivery[] = []
  const runtime: BrokerObservationRuntime = {
    verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, connection, nowMs),
    probeProtection: async () => undefined,
    recordNotification: async () => ({ covered: false }),
    isNotificationCovered: async () => false,
    isSourceNotificationCovered: async () => false,
    isActivityEventCovered: async () => false,
    isActivityHeartbeatCovered: async () => false,
    isMutationRefreshCovered: async () => false,
    project: async (_signal, eventId) => ({
      _tag: 'ReconcileRequired',
      eventId,
      observedAt: new Date(initialNow).toISOString(),
      reason: BrokerStreamReconciliationReason.SessionBoundary,
    }),
    invalidate: async () => {
      invalidations += 1
    },
    activate: async (_signal, deadline) => {
      quotaDeadline = Math.max(quotaDeadline, deadline)
      activations += 1
    },
    poll: async (_, reservation) => {
      handoffs.push(reservation.handoff === true)
      const startedAtMs = now
      if (quotaDeadline > now)
        return { poll: { _tag: 'QuotaWait', nextPollNotBeforeMs: quotaDeadline }, startedAtMs, completedAtMs: now }
      polls += 1
      now += input.elapsedMs ?? 0
      return {
        poll: {
          _tag: 'Published',
          snapshotHash: 'c'.repeat(64),
          observedAt: new Date(startedAtMs).toISOString(),
          nextPollNotBeforeMs: 0,
        },
        startedAtMs,
        completedAtMs: now,
      }
    },
    ...input.runtime,
  }
  const object = makeBaynBrokerObservations({ ...config, ...input.ownerConfig }, runtime, [], {
    currentTimeMillisUnsafe: () => now,
  })
  const projector = makeBaynBrokerSourceProjector({ ...config, ...input.ownerConfig }, runtime)
  const context = {
    key: input.key ?? controllerKey,
    date: { now: async () => now },
    console: { warn: () => undefined },
    request: () => ({ id: `test-capture-${request}`, attemptCompletedSignal: new AbortController().signal }),
    get: async (key: string) => durable.get(key) ?? null,
    clear: (key: string) => durable.delete(key),
    set: (key: string, value: unknown) => durable.set(key, value),
    run: async (name: string, action: () => Promise<unknown>, options?: RunOptions<unknown>) => {
      commands.push(name)
      runOptions.set(name, options)
      if (input.runResults?.has(name)) return input.runResults.get(name)
      const value = await action()
      if (name === 'capture and publish broker observation' && input.loseResult === 'before-journal')
        throw new Error('interrupted before capture result was journaled')
      input.runResults?.set(name, value)
      if (name === 'capture and publish broker observation' && input.loseResult === 'after-journal')
        throw new Error('interrupted after capture result was journaled')
      return value
    },
    sleep: async ({ milliseconds }: { milliseconds: number }) => {
      sleeps.push(milliseconds)
      now += milliseconds
    },
    genericSend: (delivery: Delivery) => deliveries.push(delivery),
  } as unknown as ObjectContext
  const handlers = (
    object as unknown as {
      object: {
        activate: (ctx: ObjectContext, input: unknown) => Promise<State>
        notify: (
          ctx: ObjectSharedContext,
          input: unknown,
        ) => Promise<{ accepted: boolean; eventId: string; sourceRevision: string; projectionContract: string }>
        reconcile: (ctx: ObjectContext, input: unknown) => Promise<void>
        refresh: (ctx: ObjectContext, input: unknown) => Promise<void>
        capture: (ctx: ObjectContext, input: unknown) => Promise<void>
        freshness: (ctx: ObjectContext, input: unknown) => Promise<void>
        status: (ctx: ObjectSharedContext, input: unknown) => Promise<State | null>
      }
    }
  ).object
  const projectorHandlers = (
    projector as unknown as {
      object: {
        project: (ctx: ObjectContext, input: unknown) => Promise<BrokerSourceProjectionAttempt>
      }
    }
  ).object
  return {
    handlers,
    projectorHandlers,
    context,
    deliveries,
    handoffs,
    sleeps,
    commands,
    runOptions,
    durable,
    calls: () => ({ activations, polls }),
    invalidations: () => invalidations,
    state: () => durable.get('observation') as State | undefined,
    advance: (ms: number) => {
      now += ms
    },
    nextRequest: () => {
      request += 1
    },
    timers: () => deliveries.filter((delivery) => delivery.service === 'BaynBrokerObservations'),
    projections: () => deliveries.filter((delivery) => delivery.service === 'BaynBrokerSourceProjector'),
  }
}
const tick = (state: State) => ({ sourceRevision: state.sourceRevision, epoch: state.epoch, sequence: state.sequence })
const active = (overrides: Partial<State> = {}): State => ({
  sourceRevision,
  epoch: 1,
  sequence: 1,
  captureScheduled: false,
  nextCaptureNotBeforeMs: 0,
  lastSnapshotHash: 'c'.repeat(64),
  lastObservedAt: new Date(initialNow).toISOString(),
  ...overrides,
})
const receipt = { eventId: 'd'.repeat(64) }
const pollResult = (poll: BrokerObservationPoll) => ({ poll, startedAtMs: initialNow, completedAtMs: initialNow })

describe('event-driven Restate broker observation owner', () => {
  test('probes immediately and wakes the exact protective cycle before scheduling the ordinary capture', async () => {
    const proof = {
      proofId: '1'.repeat(64),
      cycleId: '2'.repeat(64),
      checkedAt: new Date(initialNow).toISOString(),
    }
    const probes: string[] = []
    const h = harness({
      state: active(),
      runtime: {
        probeProtection: async (_signal, cycleId) => {
          probes.push(cycleId)
          return { proof }
        },
      },
    })
    await h.handlers.refresh(h.context, { sourceRevision: 'f'.repeat(40), cycleId: proof.cycleId })
    expect(probes).toEqual([])
    await h.handlers.refresh(h.context, { sourceRevision, cycleId: proof.cycleId })
    expect(h.sleeps).toEqual([])
    expect(probes).toEqual([proof.cycleId])
    expect(h.deliveries).toMatchObject([
      {
        service: 'BaynExecutionController',
        method: 'wake',
        parameter: { _tag: 'ProtectionRelease', sourceRevision, eventId: proof.proofId, ...proof },
      },
      { service: 'BaynBrokerObservations', method: 'capture', delay: { milliseconds: 100 } },
    ])
    expect(h.calls().polls).toBe(0)
  })

  test.each(['unproven', 'failed'])(
    '%s protection readback schedules capture without waking execution',
    async (outcome) => {
      const h = harness({
        state: active({ nextCaptureNotBeforeMs: initialNow + 30_000 }),
        runtime: {
          probeProtection: async () => {
            if (outcome === 'failed') throw new Error('injected unavailable read')
            return undefined
          },
        },
      })
      await h.handlers.refresh(h.context, { sourceRevision, cycleId: '2'.repeat(64) })
      expect(h.deliveries).toMatchObject([
        { service: 'BaynBrokerObservations', method: 'capture', delay: { milliseconds: 30_000 } },
      ])
    },
  )

  test('refresh propagates settled protection-probe quota deadline on changed-frontier fallback and proof wake', async () => {
    const cycleId = '2'.repeat(64)
    const runResults = new Map<string, unknown>()
    const settledDeadline = initialNow + 2_400
    const slowProbe = harness({
      state: active({ nextCaptureNotBeforeMs: 0 }),
      quotaDeadline: settledDeadline,
      runResults,
      runtime: {
        probeProtection: async () => {
          slowProbe.advance(1_700)
          return { nextPollNotBeforeMs: settledDeadline }
        },
      },
    })
    await slowProbe.handlers.refresh(slowProbe.context, { sourceRevision, cycleId })
    expect(slowProbe.state()?.nextCaptureNotBeforeMs).toBe(settledDeadline)
    expect(slowProbe.deliveries).toEqual([
      expect.objectContaining({
        service: 'BaynBrokerObservations',
        method: 'capture',
        delay: { milliseconds: 700 },
      }),
    ])
    const scheduled = slowProbe.timers()[0]!
    slowProbe.advance(700)
    await slowProbe.handlers.capture(slowProbe.context, scheduled.parameter)
    expect(slowProbe.calls().polls).toBe(1)
    expect(slowProbe.state()?.lastSnapshotHash).toBe('c'.repeat(64))

    // Replay reuses the journaled probe result without invoking probeProtection again.
    const replay = harness({
      state: active({ nextCaptureNotBeforeMs: 0 }),
      runResults,
      runtime: {
        probeProtection: async () => {
          throw new Error('must reuse journaled protection probe result')
        },
      },
    })
    replay.advance(1_700)
    await replay.handlers.refresh(replay.context, { sourceRevision, cycleId })
    expect(replay.state()?.nextCaptureNotBeforeMs).toBe(settledDeadline)
    expect(replay.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 700 } })

    // A higher existing deadline is preserved, and non-integer probe deadlines are ignored fail-closed.
    const preserved = harness({
      state: active({ nextCaptureNotBeforeMs: initialNow + 10_000 }),
      runtime: { probeProtection: async () => ({ nextPollNotBeforeMs: initialNow + 2_400 }) },
    })
    await preserved.handlers.refresh(preserved.context, { sourceRevision, cycleId })
    expect(preserved.state()?.nextCaptureNotBeforeMs).toBe(initialNow + 10_000)
    expect(preserved.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 10_000 } })

    const nonInteger = harness({
      state: active({ nextCaptureNotBeforeMs: 0 }),
      runtime: { probeProtection: async () => ({ nextPollNotBeforeMs: initialNow + 2_400.5 }) },
    })
    await nonInteger.handlers.refresh(nonInteger.context, { sourceRevision, cycleId })
    expect(nonInteger.state()?.nextCaptureNotBeforeMs).toBe(0)
    expect(nonInteger.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 100 } })

    // Verified proof wake also carries forward its settled quota deadline for the follow-up capture.
    const proof = { proofId: '1'.repeat(64), cycleId, checkedAt: new Date(initialNow).toISOString() }
    const withProof = harness({
      state: active({ nextCaptureNotBeforeMs: 0 }),
      runtime: { probeProtection: async () => ({ proof, nextPollNotBeforeMs: settledDeadline }) },
    })
    await withProof.handlers.refresh(withProof.context, { sourceRevision, cycleId })
    expect(withProof.state()?.nextCaptureNotBeforeMs).toBe(settledDeadline)
    expect(withProof.deliveries).toMatchObject([
      {
        service: 'BaynExecutionController',
        method: 'wake',
        parameter: { _tag: 'ProtectionRelease', sourceRevision, eventId: proof.proofId, ...proof },
      },
      { service: 'BaynBrokerObservations', method: 'capture', delay: { milliseconds: 2_400 } },
    ])
  })

  test('re-probes protection release on up to two late source reconciliations only when no broker quota was spent', async () => {
    const cycleId = '2'.repeat(64)
    const proof = { proofId: '1'.repeat(64), cycleId, checkedAt: new Date(initialNow).toISOString() }
    const claims: string[] = []
    let probeCalls = 0
    const h = harness({
      state: active(),
      runtime: {
        probeProtection: async (_signal, id, claimId) => {
          expect(id).toBe(cycleId)
          claims.push(claimId)
          probeCalls += 1
          return probeCalls === 3 ? { proof } : undefined
        },
      },
    })
    await h.handlers.refresh(h.context, { sourceRevision, cycleId })
    expect(probeCalls).toBe(1)
    expect(h.deliveries.filter((d) => d.method === 'wake')).toEqual([])
    // Activity heartbeats and activity events do not consume retry attempts.
    await h.handlers.reconcile(h.context, { eventId: 'a'.repeat(64), activityEvidence: 'b'.repeat(64) })
    await h.handlers.reconcile(h.context, { eventId: 'c'.repeat(64), activityEvent: true })
    expect(probeCalls).toBe(1)
    // First late trade-update notification returns undefined (still waiting).
    await h.handlers.reconcile(h.context, { eventId: 'd'.repeat(64) })
    expect(probeCalls).toBe(2)
    // Second late trade-update notification arrives while pendingNotificationId is set and succeeds.
    await h.handlers.reconcile(h.context, { eventId: 'e'.repeat(64) })
    expect(probeCalls).toBe(3)
    expect(claims[1]).toMatch(/:reconcile$/)
    expect(claims[2]).toMatch(/:reconcile$/)
    expect(h.deliveries).toContainEqual(
      expect.objectContaining({
        service: 'BaynExecutionController',
        method: 'wake',
        parameter: {
          schemaVersion: 'bayn.execution-wakeup.v1',
          _tag: 'ProtectionRelease',
          sourceRevision,
          eventId: proof.proofId,
          ...proof,
        },
      }),
    )
    // Proof cleared pending protection state, so later notifications do not re-probe.
    await h.handlers.reconcile(h.context, { eventId: 'f'.repeat(64) })
    expect(probeCalls).toBe(3)

    // A refresh that reserved broker quota (nextPollNotBeforeMs set) never arms reconcile re-probes.
    let quotaCalls = 0
    const quotaSpent = harness({
      state: active(),
      runtime: {
        probeProtection: async () => {
          quotaCalls += 1
          return { nextPollNotBeforeMs: initialNow + 2_400 }
        },
      },
    })
    await quotaSpent.handlers.refresh(quotaSpent.context, { sourceRevision, cycleId })
    await quotaSpent.handlers.reconcile(quotaSpent.context, { eventId: '1'.repeat(64) })
    expect(quotaCalls).toBe(1)

    // A thrown probe error never arms reconcile re-probes (quota state is unknown).
    let thrownCalls = 0
    const thrownProbe = harness({
      state: active(),
      runtime: {
        probeProtection: async () => {
          thrownCalls += 1
          throw new Error('injected failure')
        },
      },
    })
    await thrownProbe.handlers.refresh(thrownProbe.context, { sourceRevision, cycleId })
    await thrownProbe.handlers.reconcile(thrownProbe.context, { eventId: '2'.repeat(64) })
    expect(thrownCalls).toBe(1)

    // Reconcile retries are capped at two attempts when no proof becomes available.
    let capCalls = 0
    const capped = harness({
      state: active(),
      runtime: {
        probeProtection: async () => {
          capCalls += 1
          return undefined
        },
      },
    })
    await capped.handlers.refresh(capped.context, { sourceRevision, cycleId })
    await capped.handlers.reconcile(capped.context, { eventId: '3'.repeat(64) })
    await capped.handlers.reconcile(capped.context, { eventId: '4'.repeat(64) })
    await capped.handlers.reconcile(capped.context, { eventId: '5'.repeat(64) })
    expect(capCalls).toBe(3)
  })

  test('activation publishes one canonical cut, wakes the account and arms only its completeness deadline', async () => {
    const h = harness()
    const state = await h.handlers.activate(h.context, { sourceRevision })
    expect(state).toEqual(active())
    expect(h.calls()).toEqual({ activations: 1, polls: 1 })
    expect(h.deliveries.map((delivery) => [delivery.service, delivery.method])).toEqual([
      ['BaynExecutionController', 'wake'],
      ['BaynBrokerObservations', 'freshness'],
    ])
    expect(h.timers()[0]?.delay?.milliseconds).toBe(30_000)
    expect(h.deliveries[0]?.parameter).toEqual({
      schemaVersion: 'bayn.execution-wakeup.v1',
      _tag: 'BrokerObservation',
      sourceRevision,
      eventId: 'c'.repeat(64),
      snapshotHash: 'c'.repeat(64),
      observedAt: new Date(initialNow).toISOString(),
    })
  })
  test('a signed notification is verified once then routes durable projection and reconciliation by stable ID', async () => {
    const runResults = new Map<string, unknown>()
    const h = harness({ state: active(), runResults })
    const accepted = await h.handlers.notify(h.context, fixture.notification)
    expect(accepted).toMatchObject({
      accepted: true,
      sourceRevision,
      projectionContract: brokerSourceProjectionContract,
    })
    expect(h.commands).toEqual(['verify broker notification', 'record verified broker notification'])
    expect(h.calls().polls).toBe(0)
    expect(h.projections()[0]).toMatchObject({
      method: 'project',
      parameter: { eventId: accepted.eventId },
      idempotencyKey: `broker-source-project:${accepted.eventId}`,
    })
    expect(h.timers()).toEqual([])
    await h.projectorHandlers.project(h.context, { eventId: accepted.eventId })
    expect(h.timers()[0]).toMatchObject({
      method: 'reconcile',
      parameter: { eventId: accepted.eventId },
      idempotencyKey: `broker-source-reconcile:${accepted.eventId}`,
    })
    const replay = harness({
      runResults,
      runtime: {
        verifyNotification: () => {
          throw new Error('credentials rotated')
        },
      },
    })
    expect(await replay.handlers.notify(replay.context, fixture.notification)).toEqual(accepted)
    expect(replay.projections().map((delivery) => delivery.idempotencyKey)).toEqual(
      h.projections().map((delivery) => delivery.idempotencyKey),
    )
    expect(JSON.stringify([...h.durable.entries()])).not.toContain(fixture.secret)
  })
  test('rejects a signed notification from another source revision before persistence', async () => {
    const h = harness({ ownerConfig: { sourceRevision: 'b'.repeat(40) } })
    const failure = await h.handlers.notify(h.context, fixture.notification).catch((cause: unknown) => cause)
    expect(String(failure)).toContain('broker notification source revision mismatch')
    expect(h.commands).toEqual(['verify broker notification'])
    expect(h.deliveries).toEqual([])
  })
  test.each([
    { name: 'null', candidate: null },
    { name: 'empty', candidate: {} },
    { name: 'signature', candidate: { ...fixture.notification, signature: 'f'.repeat(64) } },
  ])('rejects malformed or unsigned ingress payloads before enqueueing ($name)', async ({ candidate }) => {
    const h = harness({ state: active() })
    const failure = await h.handlers.notify(h.context, candidate).catch((cause: unknown) => cause)
    expect(String(failure)).toContain('broker notification rejected')
    expect(h.deliveries).toEqual([])
    expect(h.calls().polls).toBe(0)
  })
  test('rejects a foreign object key before reading loaded credentials', async () => {
    const h = harness({
      key: 'another-account',
      runtime: {
        verifyNotification: () => {
          throw new Error('must not verify')
        },
      },
    })
    const failure = await h.handlers.notify(h.context, fixture.notification).catch((cause: unknown) => cause)
    expect(String(failure)).toContain('account binding mismatch')
    expect(h.commands).toEqual([])
  })
  test('canonical coverage suppresses redundant reconciliation after durable projection', async () => {
    const h = harness({ runtime: { isNotificationCovered: async () => true } })
    const accepted = await h.handlers.notify(h.context, fixture.notification)
    expect(accepted.accepted).toBe(true)
    await h.projectorHandlers.project(h.context, { eventId: accepted.eventId })
    expect(h.deliveries).toHaveLength(1)
    expect(h.deliveries[0]?.method).toBe('project')
    expect(h.invalidations()).toBe(0)
  })
  test('canonical source coverage completes without another database check, wake, or reconciliation', async () => {
    const h = harness({
      runtime: {
        project: async (_signal, eventId) => ({
          _tag: 'CanonicallyCovered',
          eventId,
          observedAt: new Date(initialNow).toISOString(),
        }),
        isNotificationCovered: async () => {
          throw new Error('canonical coverage receipt is final')
        },
      },
    })
    expect(await h.projectorHandlers.project(h.context, receipt)).toEqual({
      _tag: 'CanonicallyCovered',
      eventId: receipt.eventId,
      observedAt: new Date(initialNow).toISOString(),
    })
    expect(h.commands).toEqual(['project durable broker source event'])
    expect(h.deliveries).toEqual([])
  })
  test.each(['CanonicallyCovered', 'Projected'] as const)(
    'an early child dispatches independent recovery and resolves as %s via non-blocking delayed self-requeue',
    async (outcome) => {
      let calls = 0
      const h = harness({
        runtime: {
          project: async (_signal, eventId) => {
            calls++
            if (calls === 1)
              return {
                _tag: 'AwaitingProtection',
                eventId,
                observedAt: new Date(initialNow).toISOString(),
                deadlineAt: new Date(initialNow + config.operationTimeoutMs).toISOString(),
              }
            return outcome === 'CanonicallyCovered'
              ? { _tag: outcome, eventId, observedAt: new Date(initialNow).toISOString() }
              : {
                  _tag: outcome,
                  eventId,
                  observedAt: new Date(initialNow).toISOString(),
                  orderEventId: 'e'.repeat(64),
                }
          },
          isNotificationCovered: async () => true,
        },
      })
      const first = await h.projectorHandlers.project(h.context, receipt)
      expect(first).toMatchObject({ _tag: 'AwaitingProtection', eventId: receipt.eventId })
      expect(h.sleeps).toEqual([])
      expect(h.timers()[0]).toMatchObject({
        method: 'reconcile',
        idempotencyKey: `broker-source-reconcile:${receipt.eventId}`,
      })
      const requeue = h.projections()[0]
      expect(requeue).toMatchObject({
        service: 'BaynBrokerSourceProjector',
        method: 'project',
        delay: { milliseconds: 1_000 },
        idempotencyKey: `broker-source-project-protection:${receipt.eventId}:1`,
        parameter: {
          eventId: receipt.eventId,
          protectionWaitAttempt: 1,
          protectionWaitDeadlineMs: initialNow + config.operationTimeoutMs,
        },
      })
      h.advance(1_000)
      expect(await h.projectorHandlers.project(h.context, requeue!.parameter)).toMatchObject({ _tag: outcome })
      expect(h.sleeps).toEqual([])
      expect(h.calls().polls).toBe(0)
      expect(h.deliveries.filter((delivery) => delivery.method === 'wake')).toHaveLength(
        outcome === 'Projected' ? 1 : 0,
      )
      expect(h.commands).toContain('resolve broker protection binding 1')
    },
  )
  test('a missing protection identity exhausts only its original remaining deadline and keeps fail-closed reconciliation', async () => {
    const permissions: boolean[] = []
    const h = harness({
      runtime: {
        project: async (_signal, eventId, allowProtectionWait = true) => {
          permissions.push(allowProtectionWait)
          return allowProtectionWait
            ? {
                _tag: 'AwaitingProtection',
                eventId,
                observedAt: new Date(initialNow - 28000).toISOString(),
                deadlineAt: new Date(initialNow + 2000).toISOString(),
              }
            : {
                _tag: 'ReconcileRequired',
                eventId,
                observedAt: new Date(initialNow - 28000).toISOString(),
                reason: BrokerStreamReconciliationReason.MissingIntent,
              }
        },
      },
    })
    let result = await h.projectorHandlers.project(h.context, receipt)
    const delays: number[] = []
    while (result._tag === 'AwaitingProtection') {
      const next = h.deliveries.filter((d) => d.method === 'project').at(-1)
      expect(next).toBeDefined()
      delays.push(next!.delay?.milliseconds ?? 0)
      h.advance(next!.delay?.milliseconds ?? 0)
      result = await h.projectorHandlers.project(h.context, next!.parameter)
    }
    expect(result).toMatchObject({
      _tag: 'ReconcileRequired',
      reason: BrokerStreamReconciliationReason.MissingIntent,
    })
    expect(h.sleeps).toEqual([])
    expect(delays).toEqual([1000, 1000])
    expect(permissions).toEqual([true, true, false])
    expect(
      h.deliveries
        .filter((delivery) => delivery.method !== 'project')
        .every((delivery) => delivery.method === 'reconcile'),
    ).toBe(true)
  })
  test('replayed protection recovery reuses each journaled attempt and preserves delivery identity', async () => {
    const initialRunResults = new Map<string, unknown>()
    const retryRunResults = new Map<string, unknown>()
    let calls = 0
    const initial = harness({
      runResults: initialRunResults,
      runtime: {
        project: async (_signal, eventId) => {
          calls++
          return {
            _tag: 'AwaitingProtection',
            eventId,
            observedAt: new Date(initialNow).toISOString(),
            deadlineAt: new Date(initialNow + 30000).toISOString(),
          }
        },
      },
    })
    const expectedFirst = await initial.projectorHandlers.project(initial.context, receipt)
    const replayFirst = harness({
      runResults: initialRunResults,
      runtime: {
        project: async () => {
          throw new Error('must reuse journaled projection')
        },
      },
    })
    expect(await replayFirst.projectorHandlers.project(replayFirst.context, receipt)).toEqual(expectedFirst)
    expect(replayFirst.deliveries).toEqual(initial.deliveries)

    const requeue = initial.deliveries.find((d) => d.method === 'project')!
    const retry = harness({
      runResults: retryRunResults,
      runtime: {
        project: async (_signal, eventId) => {
          calls++
          return { _tag: 'CanonicallyCovered', eventId, observedAt: new Date(initialNow).toISOString() }
        },
      },
    })
    retry.advance(1_000)
    const expectedRetry = await retry.projectorHandlers.project(retry.context, requeue.parameter)
    const replayRetry = harness({
      runResults: retryRunResults,
      runtime: {
        project: async () => {
          throw new Error('must reuse journaled projection')
        },
      },
    })
    replayRetry.advance(1_000)
    expect(await replayRetry.projectorHandlers.project(replayRetry.context, requeue.parameter)).toEqual(expectedRetry)
    expect(replayRetry.deliveries).toEqual(retry.deliveries)
    expect(calls).toBe(2)
  })
  test('a database failure during protection recovery cannot publish a projection or execution wake', async () => {
    let calls = 0
    const h = harness({
      runtime: {
        project: async (_signal, eventId) => {
          if (++calls > 1) throw new Error('database unavailable')
          return {
            _tag: 'AwaitingProtection',
            eventId,
            observedAt: new Date(initialNow).toISOString(),
            deadlineAt: new Date(initialNow + 30000).toISOString(),
          }
        },
      },
    })
    await h.projectorHandlers.project(h.context, receipt)
    const requeue = h.deliveries.find((d) => d.method === 'project')!
    h.advance(1_000)
    const failure = await h.projectorHandlers.project(h.context, requeue.parameter).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(failure).toMatchObject({ message: 'database unavailable' })
    expect(h.deliveries.filter((delivery) => delivery.method !== 'project').map((delivery) => delivery.method)).toEqual(
      ['reconcile'],
    )
    expect(h.runOptions.get('resolve broker protection binding 1')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1000,
    })
  })
  test('AwaitingProtection releases the exclusive projector lock so another symbol projects immediately without waiting 30s', async () => {
    const otherReceipt = { eventId: 'b'.repeat(64) }
    const h = harness({
      runtime: {
        project: async (_signal, eventId) =>
          eventId === receipt.eventId
            ? {
                _tag: 'AwaitingProtection',
                eventId,
                observedAt: new Date(initialNow).toISOString(),
                deadlineAt: new Date(initialNow + 30_000).toISOString(),
              }
            : {
                _tag: 'Projected',
                eventId,
                observedAt: new Date(initialNow).toISOString(),
                orderEventId: 'e'.repeat(64),
              },
        isNotificationCovered: async () => true,
      },
    })
    const deferred = await h.projectorHandlers.project(h.context, receipt)
    expect(deferred._tag).toBe('AwaitingProtection')
    expect(h.sleeps).toEqual([])
    const immediate = await h.projectorHandlers.project(h.context, otherReceipt)
    expect(immediate._tag).toBe('Projected')
    expect(h.deliveries).toContainEqual(
      expect.objectContaining({
        service: 'BaynExecutionController',
        method: 'wake',
        idempotencyKey: `broker-source-wake:${otherReceipt.eventId}`,
      }),
    )
  })
  test('an early zero-fill held protection child dispatches reconciliation immediately without sleeping or waking execution', async () => {
    const h = harness({
      runtime: {
        project: async (_signal, eventId) => ({
          _tag: 'ReconcileRequired',
          eventId,
          observedAt: new Date(initialNow).toISOString(),
          reason: BrokerStreamReconciliationReason.ProtectionBindingPending,
        }),
      },
    })
    expect(await h.projectorHandlers.project(h.context, receipt)).toEqual({
      _tag: 'ReconcileRequired',
      eventId: receipt.eventId,
      observedAt: new Date(initialNow).toISOString(),
      reason: BrokerStreamReconciliationReason.ProtectionBindingPending,
    })
    expect(h.sleeps).toEqual([])
    expect(h.deliveries).toMatchObject([
      {
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-source-reconcile:${receipt.eventId}`,
      },
    ])
  })
  test('a projected source event wakes execution immediately without waiting for the reconciliation capture', async () => {
    const h = harness({
      runtime: {
        project: async (_signal, eventId) => ({
          _tag: 'Projected',
          eventId,
          observedAt: new Date(initialNow).toISOString(),
          orderEventId: 'a'.repeat(64),
          fillEventId: 'b'.repeat(64),
        }),
      },
    })
    expect(await h.projectorHandlers.project(h.context, receipt)).toMatchObject({
      _tag: 'Projected',
      eventId: receipt.eventId,
    })
    expect(h.runOptions.get('project durable broker source event')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    expect(h.runOptions.get('check canonical broker source coverage')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    expect(h.deliveries).toMatchObject([
      {
        service: 'BaynExecutionController',
        method: 'wake',
        idempotencyKey: `broker-source-wake:${receipt.eventId}`,
        parameter: {
          _tag: 'BrokerEvent',
          eventId: receipt.eventId,
          sourceRevision,
          observedAt: new Date(initialNow).toISOString(),
        },
      },
      {
        service: 'BaynBrokerObservations',
        method: 'reconcile',
        idempotencyKey: `broker-source-reconcile:${receipt.eventId}`,
      },
    ])
    expect(h.calls().polls).toBe(0)
  })
  test('receipt and notification invalidation retain durable retries independently of finite handler attempts', async () => {
    const h = harness({ state: active() })
    await h.handlers.notify(h.context, fixture.notification)
    await h.handlers.reconcile(h.context, receipt)
    for (const operation of [
      'record verified broker notification',
      'invalidate broker observation after source event',
    ]) {
      expect(h.runOptions.get(operation)).toEqual({ initialRetryInterval: 50, maxRetryInterval: 1_000 })
    }
    expect(h.deliveries.some((delivery) => delivery.method === 'capture')).toBe(true)
  })
  test('known mutation invalidation retries durably while canonical HTTP capture keeps its separate recovery owner', async () => {
    const h = harness({ state: active() })
    await h.handlers.refresh(h.context, { sourceRevision })
    expect(h.runOptions.get('invalidate broker observation after execution mutation')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    const scheduled = h.timers()[0]
    if (scheduled === undefined) throw new Error('missing mutation continuation')
    h.advance(1_000)
    await h.handlers.capture(h.context, scheduled.parameter)
    expect(h.runOptions.get('capture and publish broker observation')).toEqual({ maxRetryAttempts: 0 })
  })
  test('ingress does not acknowledge a verified notification whose durable receipt cannot be retained', async () => {
    const h = harness({
      runtime: {
        recordNotification: async () => {
          throw new Error('receipt persistence unavailable')
        },
      },
    })
    const failure = await h.handlers.notify(h.context, fixture.notification).catch((cause: unknown) => cause)
    expect(String(failure)).toContain('receipt persistence unavailable')
    expect(h.deliveries).toEqual([])
  })
  test('a notification arriving behind a freshness capture invalidates the older projection once without another timer', async () => {
    const h = harness({ state: active({ captureScheduled: true }) })
    await h.handlers.reconcile(h.context, receipt)
    await h.handlers.reconcile(h.context, { eventId: 'e'.repeat(64) })
    expect(h.invalidations()).toBe(1)
    expect(h.state()).toMatchObject({ captureScheduled: true, pendingNotificationId: receipt.eventId, sequence: 1 })
    expect(h.state()?.lastSnapshotHash).toBeUndefined()
    expect(h.timers()).toEqual([])
  })
  test('coalesces a hundred unique queued wakeups into a single quota-paced capture', async () => {
    const h = harness({ state: active({ nextCaptureNotBeforeMs: initialNow + 16_800 }) })
    for (let i = 0; i < 100; i++) await h.handlers.reconcile(h.context, { eventId: i.toString(16).padStart(64, '0') })
    expect(h.calls().polls).toBe(0)
    expect(h.timers()).toHaveLength(1)
    expect(h.invalidations()).toBe(1)
    expect(h.state()?.lastSnapshotHash).toBeUndefined()
    expect(h.state()?.pendingNotificationId).toBe('0'.repeat(64))
    expect(h.timers()[0]?.delay?.milliseconds).toBe(16_800)
    const capture = h.timers()[0]
    if (capture === undefined) throw new Error('missing coalesced capture')
    h.advance(16_800)
    await h.handlers.capture(h.context, capture.parameter)
    expect(h.calls().polls).toBe(1)
    expect(h.state()?.captureScheduled).toBe(false)
    expect(h.state()?.pendingNotificationId).toBeUndefined()
    expect(h.timers().at(-1)?.method).toBe('freshness')
  })

  test('queued notifications share the first invalidation and a post-publication notification schedules its own capture', async () => {
    const notif1 = '1'.repeat(64)
    const notif2 = '2'.repeat(64)
    const notif3 = '3'.repeat(64)
    const h = harness({ state: active() })
    await h.handlers.reconcile(h.context, { eventId: notif1 })
    await h.handlers.reconcile(h.context, { eventId: notif2 })
    await h.handlers.reconcile(h.context, { eventId: notif3 })
    expect(h.invalidations()).toBe(1)
    expect(h.timers()).toHaveLength(1)
    expect(h.state()).toMatchObject({ captureScheduled: true, pendingNotificationId: notif1 })

    const firstCapture = h.timers()[0]!
    h.advance(100)
    await h.handlers.capture(h.context, firstCapture.parameter)
    expect(h.calls().polls).toBe(1)
    expect(h.state()?.captureScheduled).toBe(false)
    expect(h.state()?.pendingNotificationId).toBeUndefined()
    expect(h.timers().at(-1)?.method).toBe('freshness')

    // An uncovered notification arriving after publish still invalidates and schedules a follow-up capture.
    const notif4 = '4'.repeat(64)
    await h.handlers.reconcile(h.context, { eventId: notif4 })
    expect(h.invalidations()).toBe(2)
    expect(h.state()).toMatchObject({ captureScheduled: true, pendingNotificationId: notif4 })
    const followUpCapture = h.timers().at(-1)
    expect(followUpCapture).toMatchObject({ method: 'capture', delay: { milliseconds: 100 } })
    h.advance(100)
    await h.handlers.capture(h.context, followUpCapture!.parameter)
    expect(h.calls().polls).toBe(2)
    expect(h.state()?.captureScheduled).toBe(false)
  })

  test('mutation refresh replaces a pending notification with a new capture timer', async () => {
    const h = harness({
      state: active({ captureScheduled: true, pendingNotificationId: '1'.repeat(64) }),
    })
    await h.handlers.refresh(h.context, { sourceRevision })
    expect(h.state()?.pendingNotificationId).toBeUndefined()
    expect(h.state()?.captureScheduled).toBe(true)
    expect(h.timers()).toHaveLength(1)
    await h.handlers.capture(h.context, tick(active()))
    expect(h.calls().polls).toBe(0)
    h.advance(100)
    await h.handlers.capture(h.context, h.timers()[0]!.parameter)
    expect(h.calls().polls).toBe(1)
    expect(h.state()?.captureScheduled).toBe(false)
  })

  test('QuotaWait schedules at the exact future durable deadline and falls back to recoveryDelayMs when elapsed', async () => {
    const future = harness({
      state: active({ captureScheduled: true }),
      quotaDeadline: initialNow + 544,
    })
    await future.handlers.capture(future.context, tick(active()))
    expect(future.calls().polls).toBe(0)
    expect(future.timers()).toHaveLength(1)
    expect(future.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 544 } })

    const elapsed = harness({
      state: active({ captureScheduled: true }),
      runtime: { poll: async () => pollResult({ _tag: 'QuotaWait', nextPollNotBeforeMs: initialNow }) },
    })
    await elapsed.handlers.capture(elapsed.context, tick(active()))
    expect(elapsed.timers()).toHaveLength(1)
    expect(elapsed.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 1_000 } })
  })

  test('activation bounds QuotaWait retries, releases exclusive lock, and schedules delayed capture', async () => {
    let pollCalls = 0
    const h = harness({
      runtime: {
        poll: async () => {
          pollCalls += 1
          return {
            poll: { _tag: 'QuotaWait', nextPollNotBeforeMs: initialNow + pollCalls * 1_000 },
            startedAtMs: initialNow + (pollCalls - 1) * 1_000,
            completedAtMs: initialNow + (pollCalls - 1) * 1_000,
          }
        },
      },
    })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    expect(pollCalls).toBe(brokerObservationMaximumQuotaWaitRetries + 1)
    expect(h.sleeps).toHaveLength(brokerObservationMaximumQuotaWaitRetries)
    expect(state.captureScheduled).toBe(true)
    expect(state.lastSnapshotHash).toBeUndefined()
    expect(h.timers()).toHaveLength(1)
    expect(h.timers()[0]).toMatchObject({ method: 'capture' })
  })

  test('projector bounds AwaitingProtection retries even when deadlineAt is far in the future', async () => {
    let calls = 0
    const shortTimeoutMs = 3_000
    const h = harness({
      ownerConfig: { operationTimeoutMs: shortTimeoutMs },
      runtime: {
        project: async (_signal, eventId) => {
          calls += 1
          return {
            _tag: 'AwaitingProtection',
            eventId,
            observedAt: new Date(initialNow).toISOString(),
            deadlineAt: new Date(initialNow + 24 * 60 * 60_000).toISOString(),
          }
        },
      },
    })
    let failure: unknown
    let nextParam: unknown = receipt
    for (let step = 0; step <= brokerProtectionWaitMaximumAttempts(shortTimeoutMs) + 2; step += 1) {
      try {
        const res = await h.projectorHandlers.project(h.context, nextParam)
        if (res._tag !== 'AwaitingProtection') break
        const requeue = h.deliveries.filter((d) => d.method === 'project').at(-1)
        if (requeue === undefined) break
        h.advance(requeue.delay?.milliseconds ?? 0)
        nextParam = requeue.parameter
      } catch (cause) {
        failure = cause
        break
      }
    }
    expect(failure).toBeInstanceOf(TerminalError)
    expect(calls).toBeLessThanOrEqual(brokerProtectionWaitMaximumAttempts(shortTimeoutMs) + 1)
  })

  test('rethrows 4xx TerminalError while recovering from exhausted-retry 500 TerminalError and transient errors', async () => {
    const warnings: unknown[][] = []
    const fatalPoll = new TerminalError('fatal broker credentials', { errorCode: 403 })
    const hPoll = harness({
      runtime: {
        poll: async () => {
          throw fatalPoll
        },
      },
    })
    expect(await hPoll.handlers.activate(hPoll.context, { sourceRevision }).catch((cause: unknown) => cause)).toBe(
      fatalPoll,
    )

    const fatalProbe = new TerminalError('fatal protection contract error', { errorCode: 400 })
    const hProbe = harness({
      state: active(),
      runtime: {
        probeProtection: async () => {
          throw fatalProbe
        },
      },
    })
    expect(
      await hProbe.handlers
        .refresh(hProbe.context, { sourceRevision, cycleId: '2'.repeat(64) })
        .catch((e: unknown) => e),
    ).toBe(fatalProbe)

    // Restate converts exhausted finite-retry ctx.run errors into a 500 TerminalError; recovery must still schedule.
    const exhaustedPoll = harness({
      runtime: {
        poll: async () => {
          throw new TerminalError('Broker observation dependency is temporarily unavailable', { errorCode: 500 })
        },
      },
    })
    exhaustedPoll.context.console = {
      warn: (...args: unknown[]) => {
        warnings.push(args)
      },
    } as typeof exhaustedPoll.context.console
    const exhaustedState = await exhaustedPoll.handlers.activate(exhaustedPoll.context, { sourceRevision })
    expect(exhaustedState.lastSnapshotHash).toBeUndefined()
    expect(exhaustedState.captureScheduled).toBe(true)

    const recoverable = harness({
      runtime: {
        poll: async () => {
          throw new Error('transient socket reset')
        },
      },
    })
    recoverable.context.console = {
      warn: (...args: unknown[]) => {
        warnings.push(args)
      },
    } as typeof recoverable.context.console
    const state = await recoverable.handlers.activate(recoverable.context, { sourceRevision })
    expect(state.lastSnapshotHash).toBeUndefined()
    expect(warnings).toEqual([
      [
        'Broker observation capture failed before publication; the durable claim retains quota',
        {
          captureId: 'test-capture-0',
          reason: 'handoff',
          errorMessage: 'Broker observation dependency is temporarily unavailable',
        },
      ],
      [
        'Broker observation capture failed before publication; the durable claim retains quota',
        { captureId: 'test-capture-0', reason: 'handoff', errorMessage: 'transient socket reset' },
      ],
    ])
  })

  test('schedule computes delayed send interval from journaled ctx.date.now instead of drifted transportClock', async () => {
    const deliveries: Delivery[] = []
    const durable = new Map<string, unknown>([['observation', active({ nextCaptureNotBeforeMs: initialNow + 5_000 })]])
    const object = (
      makeBaynBrokerObservations(
        config,
        {
          verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, connection, nowMs),
          probeProtection: async () => undefined,
          recordNotification: async () => ({ covered: false }),
          isNotificationCovered: async () => false,
          isSourceNotificationCovered: async () => false,
          isActivityHeartbeatCovered: async () => false,
          project: async () => {
            throw new Error('unused')
          },
          invalidate: async () => undefined,
          activate: async () => undefined,
          poll: async () => pollResult({ _tag: 'Unavailable', nextPollNotBeforeMs: 0 }),
        },
        [],
        // Deliberately drifted transportClock (+500s) must not affect schedule() delay calculation.
        { currentTimeMillisUnsafe: () => initialNow + 500_000 },
      ) as unknown as { object: { reconcile: (ctx: ObjectContext, input: unknown) => Promise<void> } }
    ).object
    const ctx = {
      key: controllerKey,
      date: { now: async () => initialNow },
      console: { warn: () => undefined },
      request: () => ({ id: 'clock-check', attemptCompletedSignal: new AbortController().signal }),
      get: async (k: string) => durable.get(k) ?? null,
      clear: (k: string) => durable.delete(k),
      set: (k: string, v: unknown) => durable.set(k, v),
      run: async (_name: string, action: () => Promise<unknown>) => action(),
      sleep: async () => undefined,
      genericSend: (d: Delivery) => deliveries.push(d),
    } as unknown as ObjectContext

    await object.reconcile(ctx, receipt)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.delay).toEqual({ milliseconds: 5_000 })
  })
  test('a burst preempts the retained freshness timer and fences its stale delivery', async () => {
    const h = harness()
    const initial = await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, receipt)
    await h.handlers.freshness(h.context, tick(initial))
    expect(h.timers().map((delivery) => delivery.method)).toEqual(['freshness', 'capture'])
    expect(h.timers()[1]?.delay?.milliseconds).toBe(100)
  })
  test.each([0, 16_800])(
    'a rejected published cut advances its freshness timer once within the quota deadline (%s)',
    async (delay) => {
      const previous = active({ nextCaptureNotBeforeMs: initialNow + delay })
      const request = { sourceRevision, rejectedSnapshotHash: previous.lastSnapshotHash }
      const h = harness({ state: previous })
      await h.handlers.freshness(h.context, request)
      await h.handlers.freshness(h.context, request)
      await h.handlers.freshness(h.context, tick(previous))
      expect(h.invalidations()).toBe(0)
      expect(h.calls().polls).toBe(0)
      expect(h.state()).toEqual({ ...previous, sequence: 2, captureScheduled: true })
      expect(h.deliveries).toHaveLength(1)
      expect(h.timers()[0]).toMatchObject({
        method: 'capture',
        parameter: { sourceRevision, epoch: 1, sequence: 2 },
        delay: { milliseconds: delay },
      })
    },
  )

  test('a rejection cannot change a newer publication, owner, notification or pending capture', async () => {
    const request = { sourceRevision, rejectedSnapshotHash: 'c'.repeat(64) }
    for (const state of [
      undefined,
      active({ lastSnapshotHash: 'b'.repeat(64) }),
      active({ sourceRevision: 'd'.repeat(40) }),
      active({ captureScheduled: true, pendingNotificationId: receipt.eventId }),
    ]) {
      const h = harness(state === undefined ? {} : { state })
      await h.handlers.freshness(h.context, request)
      expect(h.state()).toEqual(state)
      expect(h.deliveries).toEqual([])
      expect(h.invalidations()).toBe(0)
    }
    const h = harness({ state: active() })
    await h.handlers.freshness(h.context, { ...request, sourceRevision: 'e'.repeat(40) })
    expect(h.deliveries).toEqual([])
    const invalid = await h.handlers
      .freshness(h.context, { ...request, ...tick(active()) })
      .catch((error: unknown) => error)
    expect(String(invalid)).toContain('command failed validation')
    expect(h.deliveries).toEqual([])
  })

  test.each([0, 16_800])(
    'a known execution mutation coalesces a capture behind its existing database deadline (%s)',
    async (quotaDelay) => {
      const previous = active({ nextCaptureNotBeforeMs: initialNow + quotaDelay })
      const h = harness({ state: previous })
      await h.handlers.refresh(h.context, { sourceRevision })
      expect(h.calls().polls).toBe(0)
      expect(h.invalidations()).toBe(1)
      expect(h.state()?.lastSnapshotHash).toBeUndefined()
      expect(h.timers()).toHaveLength(1)
      expect(h.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: Math.max(100, quotaDelay) } })
      await h.handlers.freshness(h.context, tick(previous))
      expect(h.timers()).toHaveLength(1)
    },
  )
  test('a late mutation refresh preserves the original database consistency deadline instead of renewing it', async () => {
    const h = harness({
      state: active({ captureScheduled: true }),
      runtime: { poll: async () => pollResult({ _tag: 'QuotaWait', nextPollNotBeforeMs: initialNow + 1_000 }) },
    })
    h.advance(150)
    await h.handlers.capture(h.context, tick(active()))
    h.advance(100)
    await h.handlers.refresh(h.context, { sourceRevision })
    expect(h.state()?.nextCaptureNotBeforeMs).toBe(initialNow + 1_000)
    expect(h.timers().at(-1)).toMatchObject({ method: 'capture', delay: { milliseconds: 750 } })
    expect(h.calls().polls).toBe(0)
  })
  test('a known mutation supersedes an earlier queued capture without resetting the quota deadline', async () => {
    const previous = active({ captureScheduled: true, nextCaptureNotBeforeMs: initialNow + 16_800 })
    const h = harness({ state: previous })
    await h.handlers.refresh(h.context, { sourceRevision })
    await h.handlers.capture(h.context, tick(previous))
    expect(h.calls().polls).toBe(0)
    expect(h.state()).toMatchObject({
      captureScheduled: true,
      sequence: 2,
      nextCaptureNotBeforeMs: initialNow + 16_800,
    })
    expect(h.timers()).toHaveLength(1)
  })
  test('a stale source cannot request mutation refresh on the replacement owner', async () => {
    const h = harness({ state: active() })
    await h.handlers.refresh(h.context, { sourceRevision: 'f'.repeat(40) })
    expect(h.invalidations()).toBe(0)
    expect(h.timers()).toEqual([])
  })
  test('a quiet websocket still refreshes cash, fees and historical corrections at the original completeness deadline', async () => {
    const h = harness({ elapsedMs: 8_400 })
    const initial = await h.handlers.activate(h.context, { sourceRevision })
    expect(h.timers()[0]?.delay?.milliseconds).toBe(21_600)
    h.advance(21_600)
    await h.handlers.freshness(h.context, tick(initial))
    expect(h.timers()[1]).toMatchObject({ method: 'capture', delay: { milliseconds: 0 } })
    expect(h.calls().polls).toBe(1)
    const delivery = h.timers()[1]
    if (delivery === undefined) throw new Error('missing freshness capture')
    await h.handlers.capture(h.context, delivery.parameter)
    expect(h.calls().polls).toBe(2)
  })
  test('short configured freshness never inherits a recovery delay beyond its original expiration', async () => {
    const h = harness({ ownerConfig: { maxAgeMs: 1_000, freshnessLeadMs: 500 }, elapsedMs: 400 })
    await h.handlers.activate(h.context, { sourceRevision })
    expect(h.timers()[0]).toMatchObject({ method: 'freshness', delay: { milliseconds: 100 } })
  })
  test('quota wait releases the owner and retains one delayed successor', async () => {
    const h = harness({ state: active({ captureScheduled: true }), quotaDeadline: initialNow + 180_000 })
    await h.handlers.capture(h.context, tick(active()))
    expect(h.calls().polls).toBe(0)
    expect(h.sleeps).toEqual([])
    expect(h.timers()).toHaveLength(1)
    expect(h.timers()[0]?.delay?.milliseconds).toBe(180_000)
  })
  test('deployment activation waits for existing quota before returning a published canonical cut', async () => {
    const h = harness({ quotaDeadline: initialNow + 180_000 })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    expect(h.sleeps).toEqual([180_000])
    expect(state.lastSnapshotHash).toBe('c'.repeat(64))
    expect(h.calls().polls).toBe(1)
    expect(h.handoffs).toEqual([true, false])
    await h.handlers.activate(h.context, { sourceRevision })
    expect(h.handoffs).toEqual([true, false, false])
  })
  test('one-way handover carries the previous epoch and quota debt then deletes obsolete owner state', async () => {
    const h = harness({
      previous: { sourceRevision: 'e'.repeat(40), epoch: 7, sequence: 19 },
      legacyBudget: initialNow + 180_000,
    })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    expect(state).toMatchObject({ epoch: 8, sequence: 20 })
    expect(h.sleeps).toEqual([180_000])
    expect(h.durable.has('polling')).toBe(false)
    expect(h.durable.has('next-poll-not-before-ms')).toBe(false)
  })
  test('a failed poll keeps only page boundaries through a revision handoff and quota wait', async () => {
    const cursors = ['2026-11-09T12:12:17.809192700Z', '2026-11-08T12:12:17.001Z']
    const previous = harness({
      runtime: {
        poll: async (_, reservation) =>
          pollResult(
            reservation.handoff
              ? {
                  _tag: 'Published',
                  snapshotHash: 'a'.repeat(64),
                  observedAt: new Date(initialNow).toISOString(),
                  nextPollNotBeforeMs: 0,
                  orderPageHints: cursors,
                }
              : { _tag: 'Unavailable', nextPollNotBeforeMs: initialNow + 1_000 },
          ),
      },
    })
    await previous.handlers.activate(previous.context, { sourceRevision })
    previous.nextRequest()
    const failed = await previous.handlers.activate(previous.context, { sourceRevision })
    expect(failed.lastSnapshotHash).toBeUndefined()
    const replacement = 'b'.repeat(40)
    const inputs: (readonly string[] | undefined)[] = []
    const next = harness({
      ownerConfig: { sourceRevision: replacement },
      runtime: {
        poll: async (_, reservation) => {
          inputs.push(reservation.orderPageHints)
          return pollResult({
            _tag: inputs.length === 1 ? 'QuotaWait' : 'Unavailable',
            nextPollNotBeforeMs: initialNow + 1_000,
          })
        },
      },
    })
    for (const [name, value] of previous.durable) next.durable.set(name, value)
    const state = await next.handlers.activate(next.context, { sourceRevision: replacement })
    expect(inputs).toEqual([cursors, cursors])
    expect(next.sleeps).toEqual([1_000])
    expect(state).toEqual({
      sourceRevision: replacement,
      epoch: 2,
      sequence: 3,
      captureScheduled: true,
      nextCaptureNotBeforeMs: initialNow + 1_000,
    })
    expect(next.deliveries.map((d) => d.method)).toEqual(['capture'])
  })
  test('invalid page hints cannot become broker requests or block a full reread', async () => {
    for (const invalid of [['not-a-timestamp'], Array(9).fill('2026-11-09T12:12:17.809Z')]) {
      const inputs: unknown[] = []
      const h = harness({
        runtime: {
          poll: async (_, reservation) => {
            inputs.push(reservation.orderPageHints)
            return pollResult({ _tag: 'Unavailable', nextPollNotBeforeMs: 0 })
          },
        },
      })
      h.durable.set('order-page-hints', invalid)
      await h.handlers.activate(h.context, { sourceRevision })
      expect(inputs).toEqual([undefined])
      expect(h.durable.has('order-page-hints')).toBe(false)
      expect(h.state()?.lastSnapshotHash).toBeUndefined()
    }
  })
  test('restart and revision handover preserve quota and fence retained work', async () => {
    const current = active({
      sourceRevision: 'e'.repeat(40),
      epoch: 7,
      sequence: 19,
      nextCaptureNotBeforeMs: initialNow + 180_000,
    })
    const h = harness({ state: current })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    expect(h.sleeps).toEqual([180_000])
    await h.handlers.capture(h.context, tick(current))
    expect(h.calls().polls).toBe(1)
    const restarted = harness({ state })
    await restarted.handlers.reconcile(restarted.context, receipt)
    expect(restarted.calls().activations).toBe(0)
    expect(restarted.timers()).toHaveLength(1)
  })
  test.each(['Invalidated', 'Unavailable'] as const)(
    'a %s cut omits readiness and schedules only a named recovery',
    async (_tag) => {
      const h = harness({
        runtime: { poll: async () => pollResult({ _tag, nextPollNotBeforeMs: initialNow + 20_400 }) },
      })
      const state = await h.handlers.activate(h.context, { sourceRevision })
      expect(state.lastSnapshotHash).toBeUndefined()
      expect(h.deliveries).toHaveLength(1)
      expect(h.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 20_400 } })
    },
  )
  test.each([0, 8_400, 45_000])(
    'a completed persistence failure preserves its measured quota (%s ms)',
    async (delay) => {
      const failure = new BrokerReadError({
        operation: 'preflight',
        kind: BrokerReadErrorKind.Timeout,
        retryable: true,
        message: 'injected unavailable persistence',
      })
      const h = harness({
        runtime: {
          poll: async (signal) =>
            pollResult(
              await Effect.runPromise(
                settleCompletedBrokerObservationPoll(Effect.fail(failure), Effect.succeed(initialNow + delay)),
                { signal },
              ),
            ),
        },
      })
      const state = await h.handlers.activate(h.context, { sourceRevision })
      expect(state.nextCaptureNotBeforeMs).toBe(initialNow + delay)
      expect(state.lastSnapshotHash).toBeUndefined()
      expect(h.timers()[0]?.delay?.milliseconds).toBe(Math.max(1_000, delay))
    },
  )
  test.each(['before-journal', 'after-journal'] as const)(
    'lost publication proof retries the same durable capture claim (%s)',
    async (loseResult) => {
      let captures = 0
      const runResults = new Map<string, unknown>()
      const runtime = {
        poll: async (_: AbortSignal, { captureId }: { captureId: string }) => {
          expect(captureId).toBe('test-capture-0')
          captures++
          return pollResult({ _tag: 'Unavailable', nextPollNotBeforeMs: initialNow + 180_000 })
        },
      }
      const first = harness({ runtime, runResults, loseResult })
      await first.handlers.activate(first.context, { sourceRevision })
      const replay = harness({ runtime, runResults })
      const state = await replay.handlers.activate(replay.context, { sourceRevision })
      expect(state.nextCaptureNotBeforeMs).toBe(initialNow + 180_000)
      expect(captures).toBe(loseResult === 'before-journal' ? 2 : 1)
    },
  )
  test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'refuses corrupt durable quota debt %s without HTTP',
    async (legacyBudget) => {
      const h = harness({ legacyBudget })
      const failure = await h.handlers.activate(h.context, { sourceRevision }).catch((cause: unknown) => cause)
      expect(String(failure)).toContain('validation')
      expect(h.calls().polls).toBe(0)
    },
  )
  test.each([{ sourceRevision: 'f'.repeat(40) }, { sourceRevision, interval: 1 }])(
    'refuses foreign revisions and additional activation fields (%j)',
    async (request) => {
      const h = harness()
      const failure = await h.handlers.activate(h.context, request).catch((cause: unknown) => cause)
      expect(failure).toBeInstanceOf(Error)
      expect(h.calls()).toEqual({ activations: 0, polls: 0 })
    },
  )

  const publishedPoll = (
    snapshotHash: string,
    activityEvidence?: string,
    nextPollNotBeforeMs = initialNow + 14_000,
  ): BrokerObservationPoll => ({
    _tag: 'Published',
    snapshotHash,
    observedAt: new Date(initialNow).toISOString(),
    ...(activityEvidence === undefined ? {} : { activityEvidence }),
    nextPollNotBeforeMs,
  })

  test('skips redundant invalidation for a queued heartbeat whose exact activity evidence was published and verified', async () => {
    const evidence = '1'.repeat(64)
    const checks: Array<{ snapshotHash: string; activityEvidence: string }> = []
    const h = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence)),
        isActivityHeartbeatCovered: async (_signal, snapshotHash, activityEvidence) => {
          checks.push({ snapshotHash, activityEvidence })
          return true
        },
      },
    })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    expect(state).toMatchObject({ lastSnapshotHash: 'c'.repeat(64), captureScheduled: false })
    await h.handlers.reconcile(h.context, { eventId: receipt.eventId, activityEvidence: evidence })
    expect(checks).toEqual([{ snapshotHash: 'c'.repeat(64), activityEvidence: evidence }])
    expect(h.runOptions.get('verify broker observation covers activity heartbeat')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    expect(h.invalidations()).toBe(0)
    expect(h.state()).toEqual(state)
    expect(h.timers().map((delivery) => delivery.method)).toEqual(['freshness'])
  })

  test.each([
    {
      name: 'reconnect with different evidence',
      publishedEvidence: '1'.repeat(64),
      incoming: { eventId: receipt.eventId, activityEvidence: '2'.repeat(64) },
      dbCovered: true,
      expectedChecks: 0,
    },
    {
      name: 'bare source or activity event',
      publishedEvidence: '1'.repeat(64),
      incoming: { eventId: receipt.eventId },
      dbCovered: true,
      expectedChecks: 0,
    },
    {
      name: 'matching evidence rejected by PostgreSQL',
      publishedEvidence: '1'.repeat(64),
      incoming: { eventId: receipt.eventId, activityEvidence: '1'.repeat(64) },
      dbCovered: false,
      expectedChecks: 1,
    },
    {
      name: 'REST-fallback cut without activity evidence',
      publishedEvidence: undefined,
      incoming: { eventId: receipt.eventId, activityEvidence: '1'.repeat(64) },
      dbCovered: true,
      expectedChecks: 0,
    },
  ])('reconciles fail-closed for $name', async ({ publishedEvidence, incoming, dbCovered, expectedChecks }) => {
    let checks = 0
    const h = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), publishedEvidence)),
        isActivityHeartbeatCovered: async () => {
          checks += 1
          return dbCovered
        },
      },
    })
    await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, incoming)
    expect(checks).toBe(expectedChecks)
    expect(h.invalidations()).toBe(1)
    expect(h.state()?.lastSnapshotHash).toBeUndefined()
    expect(h.timers().at(-1)).toMatchObject({ method: 'capture', delay: { milliseconds: 14_000 } })
  })

  test('same-revision recovery, handoff retry/fallback, freshness rejection, and mutation refresh clear or update covered evidence', async () => {
    const evidenceOne = '1'.repeat(64)
    const evidenceTwo = '2'.repeat(64)
    let nextPoll: BrokerObservationPoll = publishedPoll('a'.repeat(64), evidenceOne, 0)
    const h = harness({
      runtime: {
        poll: async () => pollResult(nextPoll),
        isActivityHeartbeatCovered: async () => true,
      },
    })
    await h.handlers.activate(h.context, { sourceRevision })

    // Same-revision recovery replaces covered evidence with the new cut's evidence.
    nextPoll = publishedPoll('b'.repeat(64), evidenceTwo, 0)
    await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, { eventId: '3'.repeat(64), activityEvidence: evidenceTwo })
    expect(h.invalidations()).toBe(0)

    // Freshness rejection and mutation refresh both clear covered evidence.
    await h.handlers.freshness(h.context, { sourceRevision, rejectedSnapshotHash: 'b'.repeat(64) })
    expect(h.durable.has('activity-evidence')).toBe(false)
    await h.handlers.reconcile(h.context, { eventId: '4'.repeat(64), activityEvidence: evidenceTwo })
    expect(h.invalidations()).toBe(1)

    await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.refresh(h.context, { sourceRevision })
    expect(h.durable.has('activity-evidence')).toBe(false)
    await h.handlers.reconcile(h.context, { eventId: '5'.repeat(64), activityEvidence: evidenceTwo })
    expect(h.invalidations()).toBe(3)

    // Failed or fallback recovery activation clears prior covered evidence rather than retaining stale proof.
    await h.handlers.activate(h.context, { sourceRevision })
    expect(h.durable.has('activity-evidence')).toBe(true)
    nextPoll = { _tag: 'Unavailable', nextPollNotBeforeMs: 0 }
    await h.handlers.activate(h.context, { sourceRevision })
    expect(h.durable.has('activity-evidence')).toBe(false)
  })

  test('replayed heartbeat coverage verification reuses its journaled result and rejects malformed reconcile fields', async () => {
    const evidence = '1'.repeat(64)
    const runResults = new Map<string, unknown>()
    let checks = 0
    const initial = harness({
      runResults,
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence, 0)),
        isActivityHeartbeatCovered: async () => {
          checks += 1
          return true
        },
      },
    })
    const state = await initial.handlers.activate(initial.context, { sourceRevision })
    await initial.handlers.reconcile(initial.context, { eventId: receipt.eventId, activityEvidence: evidence })
    expect(checks).toBe(1)
    expect(initial.invalidations()).toBe(0)

    const replay = harness({
      state,
      runResults,
      runtime: {
        isActivityHeartbeatCovered: async () => {
          throw new Error('must reuse journaled heartbeat coverage decision')
        },
      },
    })
    replay.durable.set('activity-evidence', { snapshotHash: 'c'.repeat(64), activityEvidence: evidence })
    await replay.handlers.reconcile(replay.context, { eventId: receipt.eventId, activityEvidence: evidence })
    expect(replay.invalidations()).toBe(0)
    expect(replay.timers()).toEqual([])

    for (const candidate of [
      { eventId: receipt.eventId, activityEvidence: 'not-a-sha256' },
      { eventId: receipt.eventId, extra: true },
    ]) {
      const failure = await replay.handlers.reconcile(replay.context, candidate).catch((cause: unknown) => cause)
      expect(String(failure)).toContain('command failed validation')
    }
    expect(replay.invalidations()).toBe(0)
  })

  test('skips redundant invalidation for a covered queued source notification, preserves heartbeat evidence, and coalesces later uncovered events', async () => {
    const evidence = '1'.repeat(64)
    const coveredEventId = '2'.repeat(64)
    const uncoveredEventId = '3'.repeat(64)
    const sourceChecks: Array<{ snapshotHash: string; eventId: string }> = []
    const heartbeatChecks: Array<{ snapshotHash: string; activityEvidence: string }> = []
    const h = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence)),
        isSourceNotificationCovered: async (_signal, snapshotHash, eventId) => {
          sourceChecks.push({ snapshotHash, eventId })
          return eventId === coveredEventId
        },
        isActivityHeartbeatCovered: async (_signal, snapshotHash, activityEvidence) => {
          heartbeatChecks.push({ snapshotHash, activityEvidence })
          return true
        },
      },
    })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, { eventId: coveredEventId })
    expect(sourceChecks).toEqual([{ snapshotHash: 'c'.repeat(64), eventId: coveredEventId }])
    expect(heartbeatChecks).toEqual([])
    expect(h.runOptions.get('verify broker observation covers source notification')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    expect(h.invalidations()).toBe(0)
    expect(h.state()).toEqual(state)
    expect(h.durable.get('activity-evidence')).toEqual({ snapshotHash: 'c'.repeat(64), activityEvidence: evidence })
    expect(h.timers().map((delivery) => delivery.method)).toEqual(['freshness'])

    // Queued heartbeat after covered source notification still sees intact activity evidence.
    await h.handlers.reconcile(h.context, { eventId: '4'.repeat(64), activityEvidence: evidence })
    expect(heartbeatChecks).toEqual([{ snapshotHash: 'c'.repeat(64), activityEvidence: evidence }])
    expect(h.invalidations()).toBe(0)

    // Subsequent uncovered notification invalidates once and coalesces duplicates within quota.
    await h.handlers.reconcile(h.context, { eventId: uncoveredEventId })
    await h.handlers.reconcile(h.context, { eventId: '5'.repeat(64) })
    expect(sourceChecks).toEqual([
      { snapshotHash: 'c'.repeat(64), eventId: coveredEventId },
      { snapshotHash: 'c'.repeat(64), eventId: uncoveredEventId },
    ])
    expect(h.invalidations()).toBe(1)
    expect(h.state()).toMatchObject({ captureScheduled: true, pendingNotificationId: uncoveredEventId })
    expect(h.state()?.lastSnapshotHash).toBeUndefined()
    expect(h.durable.has('activity-evidence')).toBe(false)
    expect(h.timers().at(-1)).toMatchObject({ method: 'capture', delay: { milliseconds: 14_000 } })
  })

  test('heartbeat reconcile never falls back to source coverage and pending capture skips coverage check', async () => {
    const evidence = '1'.repeat(64)
    let sourceChecks = 0
    const countCheck = async () => {
      sourceChecks += 1
      return true
    }
    const h = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence)),
        isSourceNotificationCovered: countCheck,
        isActivityHeartbeatCovered: async () => false,
      },
    })
    await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, { eventId: receipt.eventId, activityEvidence: evidence })
    const scheduled = harness({
      state: active({ captureScheduled: true }),
      runtime: { isSourceNotificationCovered: countCheck },
    })
    await scheduled.handlers.reconcile(scheduled.context, receipt)
    expect({
      sourceChecks,
      hbInvalidations: h.invalidations(),
      scheduledInvalidations: scheduled.invalidations(),
    }).toEqual({ sourceChecks: 0, hbInvalidations: 1, scheduledInvalidations: 1 })
    expect(scheduled.timers()).toEqual([])
  })

  test.each([true, false] as const)(
    'replayed source coverage check reuses its journaled result (%s) and retries DB outages without invalidating',
    async (covered) => {
      const runResults = new Map<string, unknown>()
      let checks = 0
      const initial = harness({
        runResults,
        runtime: {
          poll: async () => pollResult(publishedPoll('c'.repeat(64), undefined, 0)),
          isSourceNotificationCovered: async () => {
            checks += 1
            return covered
          },
        },
      })
      const state = await initial.handlers.activate(initial.context, { sourceRevision })
      await initial.handlers.reconcile(initial.context, receipt)
      expect({ checks, invalidations: initial.invalidations() }).toEqual({ checks: 1, invalidations: covered ? 0 : 1 })

      const replay = harness({
        state,
        runResults,
        runtime: {
          isSourceNotificationCovered: async () => {
            throw new Error('must reuse journaled source notification coverage decision')
          },
          invalidate: async () => {
            throw new Error('must reuse journaled invalidation completion')
          },
        },
      })
      await replay.handlers.reconcile(replay.context, receipt)
      expect(replay.invalidations()).toBe(0)
      expect(replay.state()?.captureScheduled).toBe(!covered)
      expect(replay.timers().map((delivery) => delivery.method)).toEqual(covered ? [] : ['capture'])

      const outage = harness({
        state,
        runtime: {
          isSourceNotificationCovered: async () => {
            throw new Error('database unavailable')
          },
        },
      })
      const failure = await outage.handlers.reconcile(outage.context, receipt).catch((cause: unknown) => cause)
      expect(String(failure)).toContain('database unavailable')
      expect(outage.invalidations()).toBe(0)
      expect(outage.runOptions.get('verify broker observation covers source notification')).toEqual({
        initialRetryInterval: 50,
        maxRetryInterval: 1_000,
      })
    },
  )

  test('AwaitingProtection reconcile preserves an intervening covering activation cut and resolves cleanly', async () => {
    let covered = false
    let projectCalls = 0
    const h = harness({
      runtime: {
        poll: async () => {
          covered = true
          return pollResult(publishedPoll('c'.repeat(64), undefined, 0))
        },
        isSourceNotificationCovered: async (_signal, snapshotHash, eventId) =>
          covered && snapshotHash === 'c'.repeat(64) && eventId === receipt.eventId,
        project: async (_signal, eventId) =>
          ++projectCalls === 1
            ? {
                _tag: 'AwaitingProtection',
                eventId,
                observedAt: new Date(initialNow).toISOString(),
                deadlineAt: new Date(initialNow + config.operationTimeoutMs).toISOString(),
              }
            : { _tag: 'CanonicallyCovered', eventId, observedAt: new Date(initialNow).toISOString() },
      },
    })
    const first = await h.projectorHandlers.project(h.context, receipt)
    expect(first._tag).toBe('AwaitingProtection')
    await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, h.timers().find((delivery) => delivery.method === 'reconcile')!.parameter)
    const requeue = h.projections()[0]!
    h.advance(requeue.delay?.milliseconds ?? 0)
    expect(await h.projectorHandlers.project(h.context, requeue.parameter)).toEqual({
      _tag: 'CanonicallyCovered',
      eventId: receipt.eventId,
      observedAt: new Date(initialNow).toISOString(),
    })
    expect(h.invalidations()).toBe(0)
    expect(h.state()).toMatchObject({ lastSnapshotHash: 'c'.repeat(64), captureScheduled: false })
  })

  test('skips redundant invalidation for covered queued activity events, preserves heartbeat evidence, and fails closed on uncovered or REST-fallback cuts', async () => {
    const evidence = '1'.repeat(64)
    const coveredA = '2'.repeat(64)
    const coveredB = '3'.repeat(64)
    const uncoveredC = '4'.repeat(64)
    const activityChecks: Array<{ snapshotHash: string; eventId: string; activityEvidence: string }> = []
    let sourceChecks = 0
    let heartbeatChecks = 0
    const h = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence)),
        isActivityEventCovered: async (_signal, snapshotHash, eventId, activityEvidence) => {
          activityChecks.push({ snapshotHash, eventId, activityEvidence })
          return eventId === coveredA || eventId === coveredB
        },
        isSourceNotificationCovered: async () => {
          sourceChecks += 1
          return true
        },
        isActivityHeartbeatCovered: async () => {
          heartbeatChecks += 1
          return true
        },
      },
    })
    const state = await h.handlers.activate(h.context, { sourceRevision })
    await h.handlers.reconcile(h.context, { eventId: coveredA, activityEvent: true })
    await h.handlers.reconcile(h.context, { eventId: coveredB, activityEvent: true })
    expect(activityChecks).toEqual([
      { snapshotHash: 'c'.repeat(64), eventId: coveredA, activityEvidence: evidence },
      { snapshotHash: 'c'.repeat(64), eventId: coveredB, activityEvidence: evidence },
    ])
    expect(sourceChecks).toBe(0)
    expect(heartbeatChecks).toBe(0)
    expect(h.runOptions.get('verify broker observation covers activity event')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    expect(h.invalidations()).toBe(0)
    expect(h.state()).toEqual(state)
    expect(h.durable.get('activity-evidence')).toEqual({ snapshotHash: 'c'.repeat(64), activityEvidence: evidence })

    // Queued activation heartbeat still succeeds after covered activity events.
    await h.handlers.reconcile(h.context, { eventId: '5'.repeat(64), activityEvidence: evidence })
    expect(heartbeatChecks).toBe(1)
    expect(h.invalidations()).toBe(0)

    // Uncovered activity event invalidates once without falling back to source coverage.
    await h.handlers.reconcile(h.context, { eventId: uncoveredC, activityEvent: true })
    expect(sourceChecks).toBe(0)
    expect(h.invalidations()).toBe(1)
    expect(h.state()).toMatchObject({ captureScheduled: true, pendingNotificationId: uncoveredC })
    expect(h.durable.has('activity-evidence')).toBe(false)
    expect(h.timers().at(-1)).toMatchObject({ method: 'capture', delay: { milliseconds: 14_000 } })

    // REST-fallback cut (no activity-evidence) and missing runtime callback both fail closed without querying DB.
    let fallbackChecks = 0
    const restFallback = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), undefined)),
        isActivityEventCovered: async () => {
          fallbackChecks += 1
          return true
        },
      },
    })
    await restFallback.handlers.activate(restFallback.context, { sourceRevision })
    await restFallback.handlers.reconcile(restFallback.context, { eventId: coveredA, activityEvent: true })
    expect(fallbackChecks).toBe(0)
    expect(restFallback.invalidations()).toBe(1)

    const runtimeWithoutChecker: BrokerObservationRuntime = {
      verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, connection, nowMs),
      probeProtection: async () => undefined,
      recordNotification: async () => ({ covered: false }),
      isNotificationCovered: async () => false,
      isSourceNotificationCovered: async () => false,
      isActivityHeartbeatCovered: async () => false,
      project: async () => {
        throw new Error('unexpected project')
      },
      invalidate: async () => {
        withoutCheckerInvalidations += 1
      },
      activate: async () => undefined,
      poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence)),
    }
    let withoutCheckerInvalidations = 0
    const withoutCheckerDurable = new Map<string, unknown>()
    const withoutCheckerObj = (
      makeBaynBrokerObservations(config, runtimeWithoutChecker, [], {
        currentTimeMillisUnsafe: () => initialNow,
      }) as unknown as {
        object: {
          activate: (ctx: ObjectContext, input: unknown) => Promise<State>
          reconcile: (ctx: ObjectContext, input: unknown) => Promise<void>
        }
      }
    ).object
    const withoutCheckerCtx = {
      key: controllerKey,
      date: { now: async () => initialNow },
      console: { warn: () => undefined },
      request: () => ({ id: 'test-capture-no-checker', attemptCompletedSignal: new AbortController().signal }),
      get: async (k: string) => withoutCheckerDurable.get(k) ?? null,
      clear: (k: string) => withoutCheckerDurable.delete(k),
      set: (k: string, v: unknown) => withoutCheckerDurable.set(k, v),
      run: async (_name: string, action: () => Promise<unknown>) => action(),
      sleep: async () => undefined,
      genericSend: () => undefined,
    } as unknown as ObjectContext
    await withoutCheckerObj.activate(withoutCheckerCtx, { sourceRevision })
    await withoutCheckerObj.reconcile(withoutCheckerCtx, { eventId: coveredA, activityEvent: true })
    expect(withoutCheckerInvalidations).toBe(1)
  })

  test('activity event coverage rejects combined receipt fields, replays journaled results, and retries DB outages without invalidating', async () => {
    const evidence = '1'.repeat(64)
    const runResults = new Map<string, unknown>()
    let checks = 0
    const initial = harness({
      runResults,
      runtime: {
        poll: async () => pollResult(publishedPoll('c'.repeat(64), evidence, 0)),
        isActivityEventCovered: async () => {
          checks += 1
          return true
        },
      },
    })
    const state = await initial.handlers.activate(initial.context, { sourceRevision })
    await initial.handlers.reconcile(initial.context, { eventId: receipt.eventId, activityEvent: true })
    expect({ checks, invalidations: initial.invalidations() }).toEqual({ checks: 1, invalidations: 0 })

    const replay = harness({
      state,
      runResults,
      runtime: {
        isActivityEventCovered: async () => {
          throw new Error('must reuse journaled activity event coverage decision')
        },
      },
    })
    replay.durable.set('activity-evidence', { snapshotHash: 'c'.repeat(64), activityEvidence: evidence })
    await replay.handlers.reconcile(replay.context, { eventId: receipt.eventId, activityEvent: true })
    expect(replay.invalidations()).toBe(0)

    for (const malformed of [
      { eventId: receipt.eventId, activityEvent: false },
      { eventId: receipt.eventId, activityEvent: true, activityEvidence: evidence },
    ]) {
      const failure = await replay.handlers.reconcile(replay.context, malformed).catch((cause: unknown) => cause)
      expect(String(failure)).toContain('command failed validation')
    }

    const outage = harness({
      state,
      runtime: {
        isActivityEventCovered: async () => {
          throw new Error('database unavailable')
        },
      },
    })
    outage.durable.set('activity-evidence', { snapshotHash: 'c'.repeat(64), activityEvidence: evidence })
    const failure = await outage.handlers
      .reconcile(outage.context, { eventId: receipt.eventId, activityEvent: true })
      .catch((cause: unknown) => cause)
    expect(String(failure)).toContain('database unavailable')
    expect(outage.invalidations()).toBe(0)
  })

  test('skips stale queued mutation refresh when the latest published cut already covers it, preserving queued reconcile coverage', async () => {
    const oldSnapshotHash = 'a'.repeat(64)
    const newSnapshotHash = 'c'.repeat(64)
    const evidence = '1'.repeat(64)
    const cycleId = '2'.repeat(64)
    const coveredNotif = '3'.repeat(64)
    const refreshChecks: string[] = []
    const sourceChecks: Array<{ snapshotHash: string; eventId: string }> = []
    let probes = 0
    const h = harness({
      runtime: {
        poll: async () => pollResult(publishedPoll(newSnapshotHash, evidence, initialNow + 17_000)),
        isMutationRefreshCovered: async (_signal, snapshotHash) => {
          refreshChecks.push(snapshotHash)
          return true
        },
        isSourceNotificationCovered: async (_signal, snapshotHash, eventId) => {
          sourceChecks.push({ snapshotHash, eventId })
          return eventId === coveredNotif
        },
        probeProtection: async () => {
          probes += 1
          return undefined
        },
      },
    })
    const publishedState = await h.handlers.activate(h.context, { sourceRevision })
    h.durable.set('pending-protection-release', { cycleId, remainingReconcileAttempts: 2 })

    await h.handlers.refresh(h.context, {
      sourceRevision,
      cycleId,
      supersededSnapshotHash: oldSnapshotHash,
    })

    expect(refreshChecks).toEqual([newSnapshotHash])
    expect(h.runOptions.get('verify broker observation covers mutation refresh')).toEqual({
      initialRetryInterval: 50,
      maxRetryInterval: 1_000,
    })
    expect(h.invalidations()).toBe(0)
    expect(probes).toBe(0)
    expect(h.durable.has('pending-protection-release')).toBe(false)
    expect(h.state()).toEqual(publishedState)
    expect(h.durable.get('activity-evidence')).toEqual({
      snapshotHash: newSnapshotHash,
      activityEvidence: evidence,
    })
    expect(h.timers().map((delivery) => delivery.method)).toEqual(['freshness'])

    // A queued reconcile behind the skipped refresh still sees lastSnapshotHash and avoids invalidation.
    await h.handlers.reconcile(h.context, { eventId: coveredNotif })
    expect(sourceChecks).toEqual([{ snapshotHash: newSnapshotHash, eventId: coveredNotif }])
    expect(h.invalidations()).toBe(0)
    expect(h.state()).toEqual(publishedState)
  })

  test('refresh still invalidates when uncovered, superseded, forced, pending notification, or checker missing', async () => {
    const currentHash = 'c'.repeat(64)
    const cycleId = '2'.repeat(64)

    // 1. isMutationRefreshCovered returns false
    let uncoveredProbes = 0
    const uncovered = harness({
      state: active({ lastSnapshotHash: currentHash }),
      runtime: {
        isMutationRefreshCovered: async () => false,
        probeProtection: async () => {
          uncoveredProbes += 1
          return undefined
        },
      },
    })
    await uncovered.handlers.refresh(uncovered.context, { sourceRevision, cycleId })
    expect(uncovered.invalidations()).toBe(1)
    expect(uncoveredProbes).toBe(1)
    expect(uncovered.timers().map((delivery) => delivery.method)).toEqual(['capture'])

    // 2. supersededSnapshotHash === current.lastSnapshotHash skips coverage check
    let supersededChecks = 0
    const superseded = harness({
      state: active({ lastSnapshotHash: currentHash }),
      runtime: {
        isMutationRefreshCovered: async () => {
          supersededChecks += 1
          return true
        },
      },
    })
    await superseded.handlers.refresh(superseded.context, {
      sourceRevision,
      supersededSnapshotHash: currentHash,
    })
    expect(supersededChecks).toBe(0)
    expect(superseded.invalidations()).toBe(1)

    // 3. forceRefresh: true skips coverage check
    let forceChecks = 0
    const forced = harness({
      state: active({ lastSnapshotHash: currentHash }),
      runtime: {
        isMutationRefreshCovered: async () => {
          forceChecks += 1
          return true
        },
      },
    })
    await forced.handlers.refresh(forced.context, {
      sourceRevision,
      forceRefresh: true,
    })
    expect(forceChecks).toBe(0)
    expect(forced.invalidations()).toBe(1)

    // 4. pendingNotificationId set skips coverage check
    let pendingChecks = 0
    const pendingNotif = harness({
      state: active({ lastSnapshotHash: currentHash, captureScheduled: true, pendingNotificationId: '9'.repeat(64) }),
      runtime: {
        isMutationRefreshCovered: async () => {
          pendingChecks += 1
          return true
        },
      },
    })
    await pendingNotif.handlers.refresh(pendingNotif.context, { sourceRevision })
    expect(pendingChecks).toBe(0)
    expect(pendingNotif.invalidations()).toBe(1)

    // 5. runtime.isMutationRefreshCovered undefined fails closed
    const runtimeWithoutChecker: BrokerObservationRuntime = {
      verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, connection, nowMs),
      probeProtection: async () => undefined,
      recordNotification: async () => ({ covered: false }),
      isNotificationCovered: async () => false,
      isSourceNotificationCovered: async () => false,
      isActivityHeartbeatCovered: async () => false,
      project: async (_signal, eventId) => ({
        _tag: 'ReconcileRequired',
        eventId,
        observedAt: new Date(initialNow).toISOString(),
        reason: BrokerStreamReconciliationReason.SessionBoundary,
      }),
      invalidate: async () => {
        missingInvalidations += 1
      },
      activate: async () => undefined,
      poll: async () => pollResult(publishedPoll(currentHash)),
    }
    let missingInvalidations = 0
    const missing = harness({
      state: active({ lastSnapshotHash: currentHash }),
      runtime: runtimeWithoutChecker,
    })
    await missing.handlers.refresh(missing.context, { sourceRevision })
    expect(missingInvalidations).toBe(1)
  })

  test('stale refresh preserves a freshness-scheduled cut when covered', async () => {
    const currentHash = 'c'.repeat(64)
    const evidence = '1'.repeat(64)
    const freshnessState = active({
      lastSnapshotHash: currentHash,
      captureScheduled: true,
      nextCaptureNotBeforeMs: initialNow + 10_000,
    })
    const h = harness({
      state: freshnessState,
      runtime: {
        isMutationRefreshCovered: async () => true,
      },
    })
    h.durable.set('activity-evidence', { snapshotHash: currentHash, activityEvidence: evidence })
    await h.handlers.refresh(h.context, { sourceRevision })
    expect(h.invalidations()).toBe(0)
    expect(h.state()).toEqual(freshnessState)
    expect(h.durable.get('activity-evidence')).toEqual({ snapshotHash: currentHash, activityEvidence: evidence })
    expect(h.timers()).toEqual([])
  })

  test.each([true, false] as const)(
    'replayed mutation refresh coverage check reuses journaled result (%s) and retries DB outage without invalidating',
    async (covered) => {
      const runResults = new Map<string, unknown>()
      let checks = 0
      const initial = harness({
        runResults,
        runtime: {
          poll: async () => pollResult(publishedPoll('c'.repeat(64), undefined, 0)),
          isMutationRefreshCovered: async () => {
            checks += 1
            return covered
          },
        },
      })
      const state = await initial.handlers.activate(initial.context, { sourceRevision })
      await initial.handlers.refresh(initial.context, { sourceRevision })
      expect({ checks, invalidations: initial.invalidations() }).toEqual({ checks: 1, invalidations: covered ? 0 : 1 })

      const replay = harness({
        state,
        runResults,
        runtime: {
          isMutationRefreshCovered: async () => {
            throw new Error('must reuse journaled mutation refresh coverage decision')
          },
          invalidate: async () => {
            throw new Error('must reuse journaled invalidation completion')
          },
        },
      })
      await replay.handlers.refresh(replay.context, { sourceRevision })
      expect(replay.invalidations()).toBe(0)
      expect(replay.state()?.captureScheduled).toBe(!covered)
      expect(replay.timers().map((delivery) => delivery.method)).toEqual(covered ? [] : ['capture'])

      const outage = harness({
        state,
        runtime: {
          isMutationRefreshCovered: async () => {
            throw new Error('database unavailable')
          },
        },
      })
      const failure = await outage.handlers.refresh(outage.context, { sourceRevision }).catch((cause: unknown) => cause)
      expect(String(failure)).toContain('database unavailable')
      expect(outage.invalidations()).toBe(0)
      expect(outage.runOptions.get('verify broker observation covers mutation refresh')).toEqual({
        initialRetryInterval: 50,
        maxRetryInterval: 1_000,
      })

      for (const malformed of [
        { sourceRevision, supersededSnapshotHash: 'not-a-sha256' },
        { sourceRevision, forceRefresh: 'yes' },
      ]) {
        const invalid = await outage.handlers.refresh(outage.context, malformed).catch((cause: unknown) => cause)
        expect(String(invalid)).toContain('command failed validation')
      }
    },
  )

  test('rejected freshness probes pending protection release once, wakes on proof, and arms reconcile retries only when unspent', async () => {
    const cycleId = '2'.repeat(64)
    const proof = { proofId: '1'.repeat(64), cycleId, checkedAt: new Date(initialNow).toISOString() }
    const rejectedSnapshotHash = 'c'.repeat(64)
    const settledDeadline = initialNow + 2_400
    const runResults = new Map<string, unknown>()

    // 1. Verified proof wakes controller, updates quota deadline, clears pending key, and replays without re-probing.
    let pendingCalls = 0
    const withProof = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash, nextCaptureNotBeforeMs: 0 }),
      runResults,
      runtime: {
        probePendingProtection: async (_signal, claimId) => {
          pendingCalls += 1
          expect(claimId).toMatch(/:freshness$/)
          return { cycleId, proof, nextPollNotBeforeMs: settledDeadline }
        },
      },
    })
    withProof.durable.set('pending-protection-release', { cycleId, remainingReconcileAttempts: 1 })
    await withProof.handlers.freshness(withProof.context, { sourceRevision, rejectedSnapshotHash })
    expect(pendingCalls).toBe(1)
    expect(withProof.durable.has('pending-protection-release')).toBe(false)
    expect(withProof.state()?.nextCaptureNotBeforeMs).toBe(settledDeadline)
    expect(withProof.deliveries).toMatchObject([
      {
        service: 'BaynExecutionController',
        method: 'wake',
        parameter: { _tag: 'ProtectionRelease', sourceRevision, eventId: proof.proofId, ...proof },
      },
      {
        service: 'BaynBrokerObservations',
        method: 'capture',
        delay: { milliseconds: 2_400 },
      },
    ])
    const replay = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash, nextCaptureNotBeforeMs: 0 }),
      runResults,
      runtime: {
        probePendingProtection: async () => {
          throw new Error('must reuse journaled pending protection probe result')
        },
      },
    })
    await replay.handlers.freshness(replay.context, { sourceRevision, rejectedSnapshotHash })
    expect(replay.deliveries.filter((d) => d.method === 'wake')).toHaveLength(1)

    // 2. Acknowledged cancel present without quota spend (e.g., cancel-pair) arms reconcile retries.
    let reconcileProbes = 0
    const deferredPair = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash }),
      runtime: {
        probePendingProtection: async () => ({ cycleId }),
        probeProtection: async (_signal, id) => {
          reconcileProbes += 1
          expect(id).toBe(cycleId)
          return { proof }
        },
      },
    })
    await deferredPair.handlers.freshness(deferredPair.context, { sourceRevision, rejectedSnapshotHash })
    expect(deferredPair.durable.get('pending-protection-release')).toEqual({
      cycleId,
      remainingReconcileAttempts: 2,
    })
    await deferredPair.handlers.reconcile(deferredPair.context, { eventId: 'd'.repeat(64) })
    expect(reconcileProbes).toBe(1)
    expect(deferredPair.durable.has('pending-protection-release')).toBe(false)

    // 3. Quota spent and unproven updates nextCaptureNotBeforeMs without arming reconcile retries.
    const spent = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash, nextCaptureNotBeforeMs: 0 }),
      runtime: {
        probePendingProtection: async () => ({ cycleId, nextPollNotBeforeMs: settledDeadline }),
      },
    })
    await spent.handlers.freshness(spent.context, { sourceRevision, rejectedSnapshotHash })
    expect(spent.state()?.nextCaptureNotBeforeMs).toBe(settledDeadline)
    expect(spent.durable.has('pending-protection-release')).toBe(false)
    expect(spent.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 2_400 } })

    // 4. Undefined result (no acknowledged cancel / timeout-unknown / post-receipt) never arms reconcile retries.
    const none = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash, nextCaptureNotBeforeMs: 0 }),
      runtime: {
        probePendingProtection: async () => undefined,
      },
    })
    await none.handlers.freshness(none.context, { sourceRevision, rejectedSnapshotHash })
    expect(none.durable.has('pending-protection-release')).toBe(false)
    expect(none.timers()[0]).toMatchObject({ method: 'capture', delay: { milliseconds: 0 } })

    // 5. Routine freshness tick and already-scheduled rejection never invoke probePendingProtection.
    let skippedCalls = 0
    const routine = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash }),
      runtime: {
        probePendingProtection: async () => {
          skippedCalls += 1
          return undefined
        },
      },
    })
    await routine.handlers.freshness(routine.context, tick(active()))
    expect(skippedCalls).toBe(0)
    const busy = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash, captureScheduled: true }),
      runtime: {
        probePendingProtection: async () => {
          skippedCalls += 1
          return undefined
        },
      },
    })
    await busy.handlers.freshness(busy.context, { sourceRevision, rejectedSnapshotHash })
    expect(skippedCalls).toBe(0)
  })

  test('rejected freshness retries pending probe before journal commit and wakes only for matched claim proof', async () => {
    const cycleId = '2'.repeat(64)
    const proof = { proofId: '3'.repeat(64), cycleId, checkedAt: new Date(initialNow).toISOString() }
    const rejectedSnapshotHash = 'c'.repeat(64)
    const proofsByClaim = new Map<string, typeof proof>()
    let pendingDiscovered = true
    let attempts = 0
    const h = harness({
      state: active({ lastSnapshotHash: rejectedSnapshotHash, nextCaptureNotBeforeMs: 0 }),
      runtime: {
        probePendingProtection: async (_signal, claimId) => {
          attempts += 1
          const retained = proofsByClaim.get(claimId)
          if (retained !== undefined) return { cycleId: retained.cycleId, proof: retained }
          if (!pendingDiscovered) return undefined
          pendingDiscovered = false
          proofsByClaim.set(claimId, proof)
          throw new Error('interrupted after proof commit before ctx.run returned')
        },
      },
    })
    h.durable.set('pending-protection-release', { cycleId, remainingReconcileAttempts: 2 })
    const originalRun = h.context.run
    const retryContext = {
      ...h.context,
      run: async (name: string, action: () => Promise<unknown>, options?: RunOptions<unknown>) => {
        if (name === 'read and record pending protective release') {
          try {
            return await action()
          } catch {
            return await action()
          }
        }
        return options === undefined ? originalRun(name, action) : originalRun(name, action, options)
      },
    } as unknown as ObjectContext
    await h.handlers.freshness(retryContext, { sourceRevision, rejectedSnapshotHash })
    expect(attempts).toBe(2)
    expect(h.durable.has('pending-protection-release')).toBe(false)
    expect(h.deliveries.filter((d) => d.method === 'wake')).toMatchObject([
      {
        service: 'BaynExecutionController',
        method: 'wake',
        idempotencyKey: `broker-protection-proof:${proof.proofId}`,
        parameter: { _tag: 'ProtectionRelease', sourceRevision, eventId: proof.proofId, ...proof },
      },
    ])

    // Unmatched claim on a subsequent request never sees the committed proof.
    h.nextRequest()
    h.durable.set('observation', active({ lastSnapshotHash: rejectedSnapshotHash, nextCaptureNotBeforeMs: 0 }))
    const beforeWakes = h.deliveries.filter((d) => d.method === 'wake').length
    await h.handlers.freshness(retryContext, { sourceRevision, rejectedSnapshotHash })
    expect(h.deliveries.filter((d) => d.method === 'wake')).toHaveLength(beforeWakes)
  })

  test('same-revision activate reuses a verified available cut without polling, replays journaled check, and fails closed otherwise', async () => {
    const previousRevision = 'b'.repeat(40)
    const snapshotHash = 'c'.repeat(64)
    const runResults = new Map<string, unknown>()
    let availabilityChecks = 0
    let polls = 0
    const reusedState = active({ lastSnapshotHash: snapshotHash, captureScheduled: false })
    const initial = harness({
      state: reusedState,
      runResults,
      runtime: {
        isSnapshotAvailable: async (_signal, candidateHash) => {
          availabilityChecks += 1
          expect(candidateHash).toBe(snapshotHash)
          return true
        },
        poll: async () => {
          polls += 1
          return pollResult(publishedPoll('d'.repeat(64)))
        },
      },
    })
    initial.durable.set('polling', { sourceRevision: previousRevision, epoch: 1, sequence: 1 })
    expect(await initial.handlers.activate(initial.context, { sourceRevision })).toEqual(reusedState)
    expect({ availabilityChecks, polls, previousCleared: !initial.durable.has('polling') }).toEqual({
      availabilityChecks: 1,
      polls: 0,
      previousCleared: true,
    })

    const replay = harness({
      state: reusedState,
      runResults,
      runtime: {
        isSnapshotAvailable: async () => {
          throw new Error('must replay journaled cut verification')
        },
        poll: async () => {
          throw new Error('must not poll when journaled cut is available')
        },
      },
    })
    expect(await replay.handlers.activate(replay.context, { sourceRevision })).toEqual(reusedState)

    // Unavailable cut, handoff from previous revision, and captureScheduled all fall through to poll().
    for (const scenario of [
      {
        name: 'unavailable',
        state: active({ lastSnapshotHash: snapshotHash, captureScheduled: false }),
        isSnapshotAvailable: async () => false,
        expectCheck: true,
      },
      {
        name: 'handoff',
        state: active({ sourceRevision: previousRevision, lastSnapshotHash: snapshotHash, captureScheduled: false }),
        isSnapshotAvailable: async () => true,
        expectCheck: false,
      },
      {
        name: 'scheduled',
        state: active({ lastSnapshotHash: snapshotHash, captureScheduled: true }),
        isSnapshotAvailable: async () => true,
        expectCheck: false,
      },
    ] as const) {
      let checked = 0
      let polled = 0
      const fallback = harness({
        state: scenario.state,
        runtime: {
          isSnapshotAvailable: async () => {
            checked += 1
            return scenario.isSnapshotAvailable()
          },
          poll: async () => {
            polled += 1
            return pollResult(publishedPoll('d'.repeat(64)))
          },
        },
      })
      const next = await fallback.handlers.activate(fallback.context, { sourceRevision })
      expect({ name: scenario.name, checked, polled, hash: next.lastSnapshotHash }).toEqual({
        name: scenario.name,
        checked: scenario.expectCheck ? 1 : 0,
        polled: 1,
        hash: 'd'.repeat(64),
      })
    }

    // Transient DB error retries without accepting or invalidating.
    const outage = harness({
      state: reusedState,
      runtime: {
        isSnapshotAvailable: async () => {
          throw new Error('database unavailable')
        },
        poll: async () => {
          throw new Error('must not poll on availability check outage')
        },
      },
    })
    const failure = await outage.handlers.activate(outage.context, { sourceRevision }).catch((cause: unknown) => cause)
    expect(String(failure)).toContain('database unavailable')
    expect(outage.invalidations()).toBe(0)
  })

  test('applies bounded exponential backoff on consecutive Unavailable polls and resets on recovery, invalidation, quota wait, or handoff', async () => {
    expect([0, 1, 2, 3, 4, 5, 16, Number.NaN].map(unavailableRecoveryDelayMs)).toEqual([
      1_000,
      1_000,
      2_000,
      4_000,
      8_000,
      brokerObservationMaximumRecoveryDelayMs,
      brokerObservationMaximumRecoveryDelayMs,
      1_000,
    ])

    let nextPoll: BrokerObservationPoll = { _tag: 'Unavailable', nextPollNotBeforeMs: 0 }
    const h = harness({
      runtime: {
        poll: async () => pollResult(nextPoll),
      },
    })
    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 8_000]
    let state = await h.handlers.activate(h.context, { sourceRevision })
    expect(h.timers().at(-1)?.delay?.milliseconds).toBe(expectedDelays[0])
    for (const expectedDelay of expectedDelays.slice(1)) {
      h.nextRequest()
      await h.handlers.capture(h.context, {
        sourceRevision: state.sourceRevision,
        epoch: state.epoch,
        sequence: state.sequence,
      })
      expect(h.timers().at(-1)?.delay?.milliseconds).toBe(expectedDelay)
      state = (await h.handlers.status(h.context, undefined))!
    }

    // Provider quota deadline strictly dominates the local recovery backoff.
    nextPoll = { _tag: 'Unavailable', nextPollNotBeforeMs: initialNow + 25_000 }
    h.nextRequest()
    await h.handlers.capture(h.context, {
      sourceRevision: state.sourceRevision,
      epoch: state.epoch,
      sequence: state.sequence,
    })
    expect(h.timers().at(-1)?.delay?.milliseconds).toBe(25_000)
    state = (await h.handlers.status(h.context, undefined))!

    // A Published cut resets consecutive outage backoff so the next failure starts at 1s.
    nextPoll = {
      _tag: 'Published',
      snapshotHash: 'e'.repeat(64),
      observedAt: new Date(initialNow).toISOString(),
      nextPollNotBeforeMs: 0,
    }
    h.nextRequest()
    await h.handlers.capture(h.context, {
      sourceRevision: state.sourceRevision,
      epoch: state.epoch,
      sequence: state.sequence,
    })
    expect(h.durable.has('consecutive-unavailable-polls')).toBe(false)

    // Invalidated, QuotaWait, and revision handoff also clear consecutive outage backoff.
    for (const resetTag of ['Invalidated', 'QuotaWait'] as const) {
      nextPoll = { _tag: 'Unavailable', nextPollNotBeforeMs: 0 }
      h.nextRequest()
      await h.handlers.activate(h.context, { sourceRevision })
      state = (await h.handlers.status(h.context, undefined))!
      expect(h.durable.get('consecutive-unavailable-polls')).toBe(1)

      nextPoll = { _tag: resetTag, nextPollNotBeforeMs: initialNow + 5_000 }
      h.nextRequest()
      await h.handlers.capture(h.context, {
        sourceRevision: state.sourceRevision,
        epoch: state.epoch,
        sequence: state.sequence,
      })
      expect(h.durable.has('consecutive-unavailable-polls')).toBe(false)
    }

    nextPoll = { _tag: 'Unavailable', nextPollNotBeforeMs: 0 }
    h.nextRequest()
    await h.handlers.activate(h.context, { sourceRevision })
    h.nextRequest()
    await h.handlers.capture(h.context, {
      sourceRevision: (await h.handlers.status(h.context, undefined))!.sourceRevision,
      epoch: (await h.handlers.status(h.context, undefined))!.epoch,
      sequence: (await h.handlers.status(h.context, undefined))!.sequence,
    })
    expect(h.durable.get('consecutive-unavailable-polls')).toBe(2)

    const replacement = 'f'.repeat(40)
    const handoff = harness({
      ownerConfig: { sourceRevision: replacement },
      state: (await h.handlers.status(h.context, undefined))!,
      runtime: { poll: async () => pollResult({ _tag: 'Unavailable', nextPollNotBeforeMs: 0 }) },
    })
    handoff.durable.set('consecutive-unavailable-polls', 5)
    await handoff.handlers.activate(handoff.context, { sourceRevision: replacement })
    expect(handoff.durable.get('consecutive-unavailable-polls')).toBe(1)
    expect(handoff.timers().at(-1)?.delay?.milliseconds).toBe(1_000)
  })

  test('failed capture polls preserve lastSnapshotHash and post-mutation refresh schedules directly at consistency deadline', async () => {
    const hash = 'c'.repeat(64)
    const observedAt = new Date(initialNow).toISOString()
    for (const tag of ['QuotaWait', 'Unavailable', 'Invalidated'] as const) {
      const h = harness({
        state: active({ captureScheduled: true, lastSnapshotHash: hash, lastObservedAt: observedAt }),
        runtime: {
          poll: async () => pollResult({ _tag: tag, nextPollNotBeforeMs: initialNow + 1_000 }),
        },
      })
      await h.handlers.capture(h.context, tick(active()))
      expect(h.state()).toMatchObject({
        captureScheduled: true,
        lastSnapshotHash: hash,
        lastObservedAt: observedAt,
      })
    }

    // Post-mutation refresh with consistencyNotBeforeMs schedules capture directly at T+1000ms instead of bouncing at T+100ms.
    const fresh = harness({ state: active({ nextCaptureNotBeforeMs: 0 }) })
    await fresh.handlers.refresh(fresh.context, {
      sourceRevision,
      consistencyNotBeforeMs: initialNow + 1_000,
    })
    expect(fresh.state()?.nextCaptureNotBeforeMs).toBe(initialNow + 1_000)
    expect(fresh.timers()).toEqual([
      expect.objectContaining({
        method: 'capture',
        delay: { milliseconds: 1_000 },
      }),
    ])

    // Late refresh uses only the remaining consistency window and never renews it.
    const late = harness({ state: active({ nextCaptureNotBeforeMs: 0 }) })
    late.advance(250)
    await late.handlers.refresh(late.context, {
      sourceRevision,
      consistencyNotBeforeMs: initialNow + 1_000,
    })
    expect(late.timers()).toEqual([
      expect.objectContaining({
        method: 'capture',
        delay: { milliseconds: 750 },
      }),
    ])

    // Excessively future consistencyNotBeforeMs is clamped to mutationConsistencyDelayMs (1000ms).
    const clamped = harness({ state: active({ nextCaptureNotBeforeMs: 0 }) })
    await clamped.handlers.refresh(clamped.context, {
      sourceRevision,
      consistencyNotBeforeMs: initialNow + 30_000,
    })
    expect(clamped.timers()).toEqual([
      expect.objectContaining({
        method: 'capture',
        delay: { milliseconds: 1_000 },
      }),
    ])
  })
})
