import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, test } from 'bun:test'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import type { IntradayResult } from './paper-results'
import {
  makeBaynDailySleeves,
  makeBaynDailySleevesHandlers,
  nextWeekdayEveningRunMs,
  type DailySleevesRuntime,
  type ScorecardRecord,
} from './restate-daily-sleeves'
import { bootstrapSchedule } from './restate-daily-sleeves-server'

const createMockContext = (nowMs: number, initial: Record<string, unknown> = {}, key = 'daily') => {
  const state = new Map<string, unknown>(Object.entries(initial))
  const sends: unknown[] = []
  const sleeps: number[] = []
  const runCalls: { readonly name: string; readonly maxRetryAttempts: number | undefined }[] = []
  const controller = new AbortController()
  let now = nowMs
  const ctx = {
    key,
    get: async <T>(name: string) => (state.has(name) ? (state.get(name) as T) : null),
    set: (name: string, value: unknown) => {
      state.set(name, value)
    },
    sleep: async (ms: number) => {
      sleeps.push(ms)
      now += Math.max(0, ms)
    },
    date: {
      now: async () => now,
    },
    request: () => ({ attemptCompletedSignal: controller.signal }),
    run: async <T>(name: string, action: () => Promise<T>, options?: { readonly maxRetryAttempts?: number }) => {
      runCalls.push({ name, maxRetryAttempts: options?.maxRetryAttempts })
      return action()
    },
    genericSend: (call: unknown) => {
      sends.push(call)
    },
  }
  return {
    ctx,
    state,
    sends,
    sleeps,
    runCalls,
    setNow: (value: number) => {
      now = value
    },
  }
}

const sourceRevision = 'a'.repeat(40)
const bootstrapAcknowledgement = {
  sourceRevision,
  scheduledFor: '2026-12-01T01:20:00.000Z',
  delayMs: 1_000,
  alreadyArmed: true,
}

const emptyDay = (date: IntradayResult['date'], scheduledFor: string): IntradayResult => ({
  date,
  asOf: scheduledFor,
  entries: 0,
  fills: 0,
  realizedMicros: '0',
  directFeesMicros: '0',
  strategyProtocolHashes: [],
  feeSettlementStatus: 'SETTLED_NO_POSTED_FEES',
  lastCashFeePostedAt: null,
  netRealizedMicros: '0',
  tradedNotionalMicros: '0',
  unallocatedPostedFeesMicros: '0',
  flatToFlat: true,
  overnightCash: { reconciledAt: scheduledFor, cashMicros: '1000000' },
  extraCostSensitivity: { breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null },
  alerts: [],
  evidence: {
    brokerPositionCount: 0,
    eodEvidence: true,
    missingFillEvents: 0,
    openingEquityMicros: '1000000',
    pendingFees: 0,
    feeSettlementStatus: 'SETTLED_NO_POSTED_FEES',
    modeledSessionDateFeesMicros: '0',
    positionEvidence: true,
    positionsAt: scheduledFor,
    reconciliationAt: scheduledFor,
    reconciliationExact: true,
    unresolvedFills: 0,
    unresolvedOrders: 0,
    unverifiedDecisions: 0,
  },
  bySleeve: [],
})

describe('nextWeekdayEveningRunMs', () => {
  test('schedules Monday 20:20 EST on Sunday evening in winter (EST = UTC-5)', () => {
    const now = Date.parse('2026-11-30T04:15:00Z')
    const next = nextWeekdayEveningRunMs(now)
    expect(next.scheduledFor).toBe('2026-12-01T01:20:00.000Z')
    expect(next.delayMs).toBe(Date.parse('2026-12-01T01:20:00.000Z') - now)
  })

  test('skips weekend from Friday after 20:20 EST to Monday 20:20 EST', () => {
    const now = Date.parse('2026-12-05T01:21:00Z')
    const next = nextWeekdayEveningRunMs(now)
    expect(next.scheduledFor).toBe('2026-12-08T01:20:00.000Z')
  })

  test('handles EDT (UTC-4) accurately in summer', () => {
    const now = Date.parse('2026-07-06T20:00:00Z')
    const next = nextWeekdayEveningRunMs(now)
    expect(next.scheduledFor).toBe('2026-07-07T00:20:00.000Z')
  })
})

describe('versioned schedule bootstrap', () => {
  const noWork = async (): Promise<never> => {
    throw new Error('Bootstrap attempted reporting work')
  }
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision,
    runScorecard: noWork,
  })

  test('retries stale and malformed HTTP 200 acknowledgements and arms only BaynDailySleeves runScheduled', async () => {
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'))
    const observedKeys = new Set<string>()
    const incompatible = [
      Response.json({ ...bootstrapAcknowledgement, sourceRevision: 'b'.repeat(40) }),
      Response.json({ ...bootstrapAcknowledgement, sourceRevision: undefined }),
      new Response('not-json'),
      Response.json({ ...bootstrapAcknowledgement, scheduledFor: 'not-a-timestamp' }),
    ]
    let attempts = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* bootstrapSchedule('http://ingress.test', sourceRevision, async (_url, init) => {
          const key = new Headers(init.headers).get('idempotency-key')
          if (key === null || key.length === 0) throw new Error('Missing schedule bootstrap key')
          expect(key.startsWith('bayn-daily-scorecard-')).toBe(true)
          expect(key).not.toContain('bayn-intraday-shadow')
          expect(observedKeys.has(key)).toBe(false)
          observedKeys.add(key)
          const old = incompatible[attempts++]
          if (old !== undefined) return old
          const acknowledgement = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
          return Response.json(acknowledgement)
        }).pipe(Effect.forkChild({ startImmediately: true }))
        for (const _response of incompatible) yield* TestClock.adjust('5 seconds')
        yield* Fiber.join(fiber)
        // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point owns the virtual retry clock
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(sends).toEqual([
      expect.objectContaining({
        service: 'BaynDailySleeves',
        method: 'runScheduled',
        key: 'daily',
      }),
    ])
    expect(attempts).toBe(incompatible.length + 1)
  })

  test('timeouts and restarts attach to a single queued bootstrap until the lock clears', async () => {
    const queued = new Set<string>()
    let requests = 0
    const request = async (_url: string, init: RequestInit) => {
      const key = new Headers(init.headers).get('idempotency-key')
      if (key === null || key.length === 0) throw new Error('Missing schedule bootstrap key')
      queued.add(key)
      requests++
      if (requests === 1) throw new Error('Request timed out after Restate accepted the invocation')
      if (requests < 26) return new Response('busy', { status: 503 })
      return Response.json(bootstrapAcknowledgement)
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* bootstrapSchedule('http://ingress.test', sourceRevision, request).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust('1 second')
        expect(requests).toBe(1)
        yield* Fiber.interrupt(first)
        const restarted = yield* bootstrapSchedule('http://ingress.test', sourceRevision, request).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        for (let i = 0; i < 23; i++) yield* TestClock.adjust('5 seconds')
        expect(requests).toBe(25)
        yield* TestClock.adjust('30 seconds')
        yield* Fiber.join(restarted)
        // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point owns the virtual retry clock
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(requests).toBe(26)
    expect(queued.size).toBe(1)
  })

  test('interruption aborts the in-flight bootstrap request without another attempt', async () => {
    const started = Promise.withResolvers<void>()
    let attempts = 0
    let aborted = false
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* bootstrapSchedule('http://ingress.test', sourceRevision, async (_url, init) => {
          attempts++
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              'abort',
              () => {
                aborted = true
                reject(new Error('Request aborted'))
              },
              { once: true },
            )
            started.resolve()
          })
        }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => started.promise)
        yield* Fiber.interrupt(fiber)
        yield* TestClock.adjust('5 seconds')
        // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point owns interruption and the retry clock
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(aborted).toBe(true)
    expect(attempts).toBe(1)
  })
})

test('Restate discovery manifest exposes only BaynDailySleeves with retained handlers and zero bootstrap retention', async () => {
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected handler invocation during discovery')
  }
  const dailySleeves = makeBaynDailySleeves({ sourceRevision, runScorecard: unused })
  const server = createServer(restate.createEndpointHandler({ services: [dailySleeves] }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('Expected TCP address from discovery server')
  }
  const client = connect(`http://127.0.0.1:${address.port}`)
  try {
    const body = await new Promise<string>((resolve, reject) => {
      const req = client.request({
        ':path': '/discover',
        accept: 'application/vnd.restate.endpointmanifest.v4+json',
      })
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
      req.end()
    })
    const manifest = JSON.parse(body) as {
      readonly services: readonly {
        readonly name: string
        readonly handlers: readonly {
          readonly name: string
          readonly ty: string
          readonly idempotencyRetention?: number
          readonly journalRetention?: number
        }[]
      }[]
    }
    expect(manifest.services.map((s) => s.name)).toEqual(['BaynDailySleeves'])
    const handlers = manifest.services[0]!.handlers
    expect(handlers.map((h) => h.name).sort()).toEqual([
      'ensureScheduled',
      'intradayResult',
      'refreshScorecard',
      'runScheduled',
      'runSession',
      'status',
    ])
    expect(handlers.find((h) => h.name === 'ensureScheduled')).toMatchObject({
      name: 'ensureScheduled',
      ty: 'EXCLUSIVE',
      idempotencyRetention: 0,
      journalRetention: 0,
    })
  } finally {
    client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('preserves pre-upgrade BaynDailySleeves state, strips legacy shadow fields on status, and continues evening lifecycle', async () => {
  const historicalIntraday = emptyDay('2026-12-28', '2026-12-29T10:20:15.000Z')
  const legacyRefresh = {
    scheduledFor: '2026-12-29T01:20:00.000Z',
    lastRunAt: '2026-12-29T01:20:31.000Z',
    dueAt: '2026-12-29T10:20:00.000Z',
    completedAt: '2026-12-29T10:20:15.000Z',
    error: null,
  }
  const mock = createMockContext(Date.parse('2026-12-29T18:00:00.000Z'), {
    nextScheduledFor: '2026-12-30T01:20:00.000Z',
    lastScheduledRun: '2026-12-29T01:20:00.000Z',
    lastRunAt: '2026-12-29T01:20:31.000Z',
    latestScorecardSessionDate: '2026-12-28',
    latestScorecard: {
      ok: true,
      ranAt: '2026-12-29T10:20:15.000Z',
      scorecard: { schemaVersion: 'bayn.multi-horizon-scorecard.v1', sessions: [{ date: '2026-12-28' }] },
      intraday: historicalIntraday,
      reentryDay: { legacy: true },
      pressureDay: { legacy: true },
      v4ShadowDay: { legacy: true },
      xenonShadowDay: { legacy: true },
    },
    scorecardRefresh: legacyRefresh,
    'intraday:2026-12-28': historicalIntraday,
    openingDueAt: '2026-12-29T14:15:00.000Z',
    openingCapture: { status: 'READY' },
    latestReentry: { mode: 'shadow' },
    latestPressure: { mode: 'shadow' },
    latestV4Shadow: { mode: 'shadow' },
    'latestXenonShadow:v1': { mode: 'shadow' },
  })
  const ctx = mock.ctx as unknown as restate.ObjectContext
  const seenSessions: string[] = []
  const tuesdayCard: ScorecardRecord = {
    ok: true,
    ranAt: '2026-12-30T01:20:05.000Z',
    scorecard: { schemaVersion: 'bayn.multi-horizon-scorecard.v1', sessions: [{ date: '2026-12-29' }] },
    intraday: emptyDay('2026-12-29', '2026-12-30T01:20:05.000Z'),
  }
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision,
    runScorecard: async ({ sessionDate }) => {
      seenSessions.push(sessionDate)
      return tuesdayCard
    },
  })

  expect(await handlers.ensureScheduled(ctx)).toMatchObject({
    scheduledFor: '2026-12-30T01:20:00.000Z',
    alreadyArmed: true,
    sourceRevision,
  })
  expect(mock.sends).toEqual([])

  const status = await handlers.status(ctx)
  expect(Object.keys(status).sort()).toEqual(['lastRunAt', 'latestScorecard', 'nextScheduledFor', 'scorecardRefresh'])
  expect(status.latestScorecard).toEqual({
    ok: true,
    ranAt: '2026-12-29T10:20:15.000Z',
    scorecard: { schemaVersion: 'bayn.multi-horizon-scorecard.v1', sessions: [{ date: '2026-12-28' }] },
    intraday: historicalIntraday,
  })
  expect(status.scorecardRefresh).toEqual(legacyRefresh)
  expect(await handlers.intradayResult(ctx, { session: '2026-12-28' })).toEqual(historicalIntraday)
  expect(await handlers.intradayResult(ctx, { session: 'invalid' })).toBeNull()

  mock.setNow(Date.parse('2026-12-30T01:20:00.000Z'))
  const runResult = await handlers.runScheduled(ctx, { scheduledFor: '2026-12-30T01:20:00.000Z' })
  expect(runResult.skipped).toBe(false)
  expect(seenSessions).toEqual(['2026-12-29'])
  expect(mock.state.get('nextScheduledFor')).toBe('2026-12-31T01:20:00.000Z')
  expect(mock.sends).toEqual([
    expect.objectContaining({
      service: 'BaynDailySleeves',
      method: 'runScheduled',
      parameter: { scheduledFor: '2026-12-31T01:20:00.000Z' },
    }),
    expect.objectContaining({
      service: 'BaynDailySleeves',
      method: 'refreshScorecard',
      parameter: { scheduledFor: '2026-12-30T10:20:00.000Z' },
    }),
  ])
})

describe('overnight fee refresh', () => {
  const scheduledFor = '2026-12-15T01:20:00.000Z'
  const lastRunAt = '2026-12-15T01:20:20.000Z'
  const due = '2026-12-15T10:20:00.000Z'
  const sessionDate = '2026-12-14'
  const first: ScorecardRecord = {
    ok: true,
    ranAt: lastRunAt,
    scorecard: { sessions: [{ date: sessionDate, netMicros: '-43080000' }] },
  }
  const start = (runScorecard: DailySleevesRuntime['runScorecard']) => {
    const handlers = makeBaynDailySleevesHandlers({ sourceRevision, runScorecard })
    const mock = createMockContext(Date.parse(lastRunAt), {
      lastScheduledRun: scheduledFor,
      lastRunAt,
      latestScorecard: first,
    })
    const ctx = mock.ctx as unknown as restate.ObjectContext
    return { ...mock, ctx, handlers, refresh: () => handlers.refreshScorecard(ctx, { scheduledFor: due }) }
  }

  test('a rollout recovers one refresh for the prior session and accounts for late fees without submitting', async () => {
    const reads: unknown[] = []
    const booked: ScorecardRecord = {
      ...first,
      ranAt: due,
      scorecard: { sessions: [{ date: sessionDate, netMicros: '-43890000' }] },
      intraday: {
        ...emptyDay(sessionDate, due),
        netRealizedMicros: '-43890000',
        unallocatedPostedFeesMicros: '810000',
        realizedMicros: '-43080000',
        overnightCash: { reconciledAt: due, cashMicros: '92729550000' },
        evidence: { ...emptyDay(sessionDate, due).evidence, openingEquityMicros: '92773440000' },
      },
    }
    const { ctx, handlers, sends, state, setNow, refresh, runCalls } = start(async (receipts) => {
      reads.push(receipts)
      return booked
    })
    await handlers.ensureScheduled(ctx)
    await handlers.ensureScheduled(ctx)
    const timers = () =>
      sends.filter(
        (send) => typeof send === 'object' && send !== null && 'method' in send && send.method === 'refreshScorecard',
      )
    expect(timers()).toEqual([
      expect.objectContaining({
        key: 'daily',
        parameter: { scheduledFor: due },
        delay: Date.parse(due) - Date.parse(lastRunAt),
      }),
    ])
    expect((await refresh()).skipped).toBe(true)
    setNow(Date.parse(due))
    expect((await handlers.refreshScorecard(ctx, { scheduledFor })).skipped).toBe(true)
    expect(
      (
        await handlers.refreshScorecard({ ...ctx, key: 'macro-core' } as unknown as restate.ObjectContext, {
          scheduledFor: due,
        })
      ).skipped,
    ).toBe(true)
    expect((await refresh()).skipped).toBe(false)
    expect((await refresh()).skipped).toBe(true)
    await handlers.ensureScheduled(ctx)
    expect(timers()).toHaveLength(1)
    expect(reads).toEqual([{ sessionDate }])
    expect(runCalls.map(({ name }) => name)).toEqual(['refresh-scorecard'])
    expect(state.get('lastRunAt')).toBe(lastRunAt)
    expect(state.get('latestScorecard')).toEqual(booked)
    expect(state.get('intraday:' + sessionDate)).toEqual(booked.intraday)
    expect((await handlers.status(ctx)).scorecardRefresh).toMatchObject({ completedAt: due, error: null })
  })

  test('rejects pending fees, missing cash, cash mismatch, non-flat book, missing equity, and inexact reconciliation', async () => {
    const day = emptyDay(sessionDate, due)
    for (const intraday of [
      { ...day, evidence: { ...day.evidence, pendingFees: 1 } },
      { ...day, overnightCash: null },
      { ...day, overnightCash: { reconciledAt: due, cashMicros: '999999' } },
      { ...day, flatToFlat: false },
      { ...day, evidence: { ...day.evidence, openingEquityMicros: null } },
      { ...day, evidence: { ...day.evidence, reconciliationExact: false } },
    ]) {
      const { ctx, handlers, refresh, state, setNow } = start(async () => ({ ...first, ranAt: due, intraday }))
      await handlers.ensureScheduled(ctx)
      setNow(Date.parse(due))
      expect((await refresh()).error).toBeTruthy()
      expect(state.get('latestScorecard')).toEqual(first)
      expect(state.has('intraday:' + sessionDate)).toBe(false)
      expect((await handlers.status(ctx)).scorecardRefresh?.dueAt).toBe('2026-12-15T11:50:00.000Z')
    }
  })

  test('a flat zero-fee session passes settlement without fabricated charges', async () => {
    const intraday = emptyDay(sessionDate, due)
    const { ctx, handlers, refresh, state, setNow } = start(async () => ({ ...first, ranAt: due, intraday }))
    await handlers.ensureScheduled(ctx)
    setNow(Date.parse(due))
    expect((await refresh()).error).toBeNull()
    expect(state.get('intraday:' + sessionDate)).toEqual(intraday)
  })

  test('retries an unavailable standby or unposted cash once before the open and keeps the first card on failure', async () => {
    const retryAt = '2026-12-15T11:50:00.000Z'
    const pending = emptyDay(sessionDate, due)
    const results: ScorecardRecord[] = [
      { ...first, ranAt: due, intraday: { ...pending, evidence: { ...pending.evidence, pendingFees: 1 } } },
      { ok: false, ranAt: retryAt, error: 'standby unavailable' },
    ]
    const { ctx, handlers, refresh, setNow, state, sends, runCalls } = start(async () => results.shift()!)
    await handlers.ensureScheduled(ctx)
    setNow(Date.parse(due))
    expect((await refresh()).skipped).toBe(false)
    expect(sends).toContainEqual(
      expect.objectContaining({ method: 'refreshScorecard', parameter: { scheduledFor: retryAt }, delay: 90 * 60_000 }),
    )
    expect((await refresh()).skipped).toBe(true)
    setNow(Date.parse(retryAt))
    expect((await handlers.refreshScorecard(ctx, { scheduledFor: retryAt })).skipped).toBe(false)
    expect((await handlers.refreshScorecard(ctx, { scheduledFor: retryAt })).skipped).toBe(true)
    expect(state.get('latestScorecard')).toEqual(first)
    expect(runCalls).toHaveLength(2)
    expect((await handlers.status(ctx)).scorecardRefresh).toMatchObject({
      completedAt: retryAt,
      error: 'standby unavailable',
    })
  })

  test('rejects malformed and off-schedule source runs and recovers a late deployment while there is time', async () => {
    for (const source of ['invalid', '2026-12-15T04:55:00.000Z', '2026-12-15T01:20:00.000Z']) {
      const { ctx, handlers, setNow, state, sends } = start(async () => first)
      state.set('lastScheduledRun', source)
      state.set('lastRunAt', '2026-12-15T05:00:00.000Z')
      setNow(Date.parse('2026-12-15T10:30:00.000Z'))
      await handlers.ensureScheduled(ctx)
      if (source === scheduledFor)
        expect(sends).toContainEqual(expect.objectContaining({ method: 'refreshScorecard', delay: 1000 }))
      else expect(state.has('scorecardRefresh')).toBe(false)
    }
  })

  test('one weekend recovery settles a failed Friday refresh without resubmitting any orders', async () => {
    const friday = '2026-12-19T01:20:00.000Z'
    const finished = '2026-12-19T01:20:50.251Z'
    const weekend = '2026-12-19T22:30:00.000Z'
    const { ctx, handlers, state, sends, setNow, runCalls } = start(async ({ sessionDate: date }) => {
      expect(date).toBe('2026-12-18')
      const day = emptyDay('2026-12-18', weekend)
      return {
        ok: true,
        ranAt: weekend,
        intraday: {
          ...day,
          realizedMicros: '19570000',
          unallocatedPostedFeesMicros: '5390000',
          netRealizedMicros: '14180000',
          overnightCash: { reconciledAt: weekend, cashMicros: '92905770000' },
          evidence: { ...day.evidence, openingEquityMicros: '92891590000' },
        },
      }
    })
    state.set('lastScheduledRun', friday)
    state.set('lastRunAt', finished)
    state.set('scorecardRefresh', {
      scheduledFor: friday,
      lastRunAt: finished,
      dueAt: '2026-12-19T11:50:00.000Z',
      completedAt: '2026-12-19T11:50:58.985Z',
      error: 'Incomplete intraday ledger',
    })
    setNow(Date.parse(weekend))
    await handlers.ensureScheduled(ctx)
    await handlers.ensureScheduled(ctx)
    const dueAt = '2026-12-19T13:20:00.000Z'
    const timers = () => sends.filter((send) => (send as { method: string }).method === 'refreshScorecard')
    expect(timers()).toEqual([expect.objectContaining({ parameter: { scheduledFor: dueAt }, delay: 1000 })])
    const refresh = () => handlers.refreshScorecard(ctx, { scheduledFor: dueAt })
    expect(await refresh()).toMatchObject({ skipped: false, error: null })
    expect(await refresh()).toMatchObject({ skipped: true })
    await handlers.ensureScheduled(ctx)
    expect(timers()).toHaveLength(1)
    expect(state.get('intraday:2026-12-18')).toMatchObject({ netRealizedMicros: '14180000' })
    expect(runCalls).toHaveLength(1)
  })

  test('weekend recovery cannot overwrite a settled, superseded or expired Friday', async () => {
    const friday = '2026-12-19T01:20:00.000Z'
    const finished = '2026-12-19T01:20:50.251Z'
    for (const reason of ['settled', 'superseded', 'expired', 'exhausted']) {
      const { ctx, handlers, state, sends, setNow } = start(async () => first)
      state.set('lastScheduledRun', friday)
      state.set('lastRunAt', reason === 'superseded' ? '2026-12-19T02:15:27.000Z' : finished)
      state.set('scorecardRefresh', {
        scheduledFor: friday,
        lastRunAt: finished,
        dueAt: reason === 'exhausted' ? '2026-12-19T13:20:00.000Z' : '2026-12-19T11:50:00.000Z',
        completedAt: '2026-12-19T13:20:58.985Z',
        error: reason === 'settled' ? null : 'Incomplete intraday ledger',
      })
      setNow(Date.parse(reason === 'expired' ? '2026-12-21T12:20:00.000Z' : '2026-12-19T22:30:00.000Z'))
      await handlers.ensureScheduled(ctx)
      expect(sends).not.toContainEqual(expect.objectContaining({ method: 'refreshScorecard' }))
    }
  })

  test('a stale or displaced refresh cannot overwrite a newer session or start during the open', async () => {
    for (const change of ['lastRunAt', 'lastScheduledRun', 'late']) {
      const { ctx, handlers, refresh, setNow, runCalls, state } = start(async () => first)
      await handlers.ensureScheduled(ctx)
      if (change !== 'late') state.set(change, '2026-12-15T02:00:00.000Z')
      setNow(Date.parse(change === 'late' ? '2026-12-15T14:30:00.000Z' : due))
      expect((await refresh()).skipped).toBe(true)
      expect(runCalls).toHaveLength(0)
      expect(state.get('latestScorecard')).toEqual(first)
    }
  })

  test('a manual same-session runSession preserves pending overnight refreshScorecard settlement', async () => {
    const settled: ScorecardRecord = {
      ok: true,
      ranAt: due,
      intraday: emptyDay(sessionDate, due),
    }
    let call = 0
    const { ctx, handlers, refresh, setNow, runCalls } = start(async () => {
      call += 1
      return call === 1 ? first : settled
    })
    await handlers.ensureScheduled(ctx)
    setNow(Date.parse('2026-12-15T01:30:00.000Z'))
    await handlers.runSession(ctx)
    setNow(Date.parse(due))
    expect(await refresh()).toMatchObject({ skipped: false, sessionDate, error: null })
    expect(runCalls).toHaveLength(2)
  })

  test('a failed or misdated refresh retains the original scorecard and reports the failure', async () => {
    for (const result of [
      { ok: false, ranAt: due, error: 'standby unavailable' },
      { ...first, ranAt: due, intraday: emptyDay('2026-12-15', due) },
    ]) {
      const { ctx, handlers, refresh, setNow, state } = start(async () => result)
      await handlers.ensureScheduled(ctx)
      setNow(Date.parse(due))
      expect((await refresh()).skipped).toBe(false)
      expect(state.get('latestScorecard')).toEqual(first)
      expect(state.has('intraday:2026-12-15')).toBe(false)
      expect((await handlers.status(ctx)).scorecardRefresh?.error).toBeTruthy()
    }
  })
})

describe('reporting worker recovery guards', () => {
  test('slightly-early runScheduled sleeps to due time, advances next weekday and arms refresh; far-early skips', async () => {
    const tuesdayRun = '2026-12-16T01:20:00.000Z'
    const wednesdayRun = '2026-12-17T01:20:00.000Z'
    const farEarly = createMockContext(Date.parse(tuesdayRun) - 120_000)
    const farHandlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => ({ ok: true, ranAt: tuesdayRun }),
    })
    const farResult = await farHandlers.runScheduled(farEarly.ctx as unknown as restate.ObjectContext, {
      scheduledFor: tuesdayRun,
    })
    expect(farResult.skipped).toBe(true)
    expect(farEarly.sleeps).toEqual([])
    expect(farEarly.runCalls).toHaveLength(0)

    const early = createMockContext(Date.parse(tuesdayRun) - 50)
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => ({ ok: true, ranAt: tuesdayRun, intraday: emptyDay('2026-12-15', tuesdayRun) }),
    })
    const res = await handlers.runScheduled(early.ctx as unknown as restate.ObjectContext, {
      scheduledFor: tuesdayRun,
    })
    expect(res.skipped).toBe(false)
    expect(early.sleeps).toEqual([50])
    expect(early.state.get('nextScheduledFor')).toBe(wednesdayRun)
    expect(early.sends).toContainEqual(
      expect.objectContaining({ method: 'runScheduled', parameter: { scheduledFor: wednesdayRun } }),
    )
    expect(early.sends).toContainEqual(
      expect.objectContaining({ method: 'refreshScorecard', parameter: { scheduledFor: '2026-12-16T10:20:00.000Z' } }),
    )
    expect(early.runCalls).toHaveLength(1)
  })

  test('stale out-of-order and multi-day backlog runScheduled cannot overwrite newer scorecards or pending refresh', async () => {
    const mondayRun = '2026-12-15T01:20:00.000Z'
    const tuesdayRun = '2026-12-16T01:20:00.000Z'
    const wednesdayRun = '2026-12-17T01:20:00.000Z'
    const tuesdayCard = { ok: true, ranAt: tuesdayRun, scorecard: { session: '2026-12-15' } }
    const pendingRefresh = {
      scheduledFor: tuesdayRun,
      lastRunAt: tuesdayRun,
      dueAt: '2026-12-16T10:20:00.000Z',
      completedAt: null,
      error: null,
    }
    const mock = createMockContext(Date.parse(tuesdayRun) + 60_000, {
      lastScheduledRun: tuesdayRun,
      lastRunAt: tuesdayRun,
      latestScorecard: tuesdayCard,
      scorecardRefresh: pendingRefresh,
    })
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => {
        throw new Error('stale runScheduled must not execute')
      },
    })
    const stale = await handlers.runScheduled(mock.ctx as unknown as restate.ObjectContext, {
      scheduledFor: mondayRun,
    })
    expect(stale.skipped).toBe(true)
    expect(mock.state.get('lastScheduledRun')).toBe(tuesdayRun)
    expect(mock.state.get('latestScorecard')).toEqual(tuesdayCard)
    expect(mock.state.get('scorecardRefresh')).toEqual(pendingRefresh)

    const backlog = createMockContext(Date.parse(wednesdayRun))
    const backlogRes = await handlers.runScheduled(backlog.ctx as unknown as restate.ObjectContext, {
      scheduledFor: tuesdayRun,
    })
    expect(backlogRes.skipped).toBe(true)
    expect(backlog.runCalls).toHaveLength(0)
    expect(backlog.state.has('latestScorecard')).toBe(false)
  })

  test('slightly-early refreshScorecard sleeps to dueAt and settles', async () => {
    const scheduledFor = '2026-12-15T01:20:00.000Z'
    const lastRunAt = '2026-12-15T01:20:20.000Z'
    const due = '2026-12-15T10:20:00.000Z'
    const sessionDate = '2026-12-14'
    const mock = createMockContext(Date.parse(due) - 50, {
      lastScheduledRun: scheduledFor,
      lastRunAt,
      scorecardRefresh: { scheduledFor, lastRunAt, dueAt: due, completedAt: null, error: null },
    })
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => ({ ok: true, ranAt: due, intraday: emptyDay(sessionDate, due) }),
    })
    const res = await handlers.refreshScorecard(mock.ctx as unknown as restate.ObjectContext, { scheduledFor: due })
    expect(res).toEqual({ skipped: false, sessionDate, error: null })
    expect(mock.sleeps).toEqual([50])
    expect(mock.state.get('intraday:' + sessionDate)).toBeDefined()
    expect((await handlers.status(mock.ctx as unknown as restate.ObjectContext)).scorecardRefresh).toMatchObject({
      completedAt: due,
      error: null,
    })
  })

  test('late Friday runScheduled cannot overwrite Monday manual runSession, while same-session evening rerun and settlement still proceed', async () => {
    const monManualAt = '2026-12-21T17:00:00.000Z'
    const monScheduledArrival = '2026-12-21T17:01:00.000Z'
    const friSlot = '2026-12-19T01:20:00.000Z'
    const monSlot = '2026-12-22T01:20:00.000Z'
    const tueRefreshDue = '2026-12-22T10:20:00.000Z'
    const makeCard = (date: IntradayResult['date'], ranAt: string, netMicros: string): ScorecardRecord => ({
      ok: true,
      ranAt,
      scorecard: { schemaVersion: 'bayn.multi-horizon-scorecard.v1', sessions: [{ date, netMicros }] },
      intraday: {
        ...emptyDay(date, ranAt),
        netRealizedMicros: netMicros,
        overnightCash: { reconciledAt: ranAt, cashMicros: String(1_000_000 + Number(netMicros)) },
      },
    })
    let call = 0
    const mock = createMockContext(Date.parse(monManualAt))
    const ctx = mock.ctx as unknown as restate.ObjectContext
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async ({ sessionDate }) => {
        call += 1
        const date = sessionDate as IntradayResult['date']
        if (call === 1) return makeCard(date, monManualAt, '1000000')
        if (call === 2) return makeCard(date, monSlot, '2000000')
        return makeCard(date, tueRefreshDue, '2000000')
      },
    })

    await handlers.runSession(ctx)
    const manualCard = mock.state.get('latestScorecard')
    expect(mock.state.get('latestScorecardSessionDate')).toBe('2026-12-21')

    mock.setNow(Date.parse(monScheduledArrival))
    const stale = await handlers.runScheduled(ctx, { scheduledFor: friSlot })
    expect(stale.skipped).toBe(true)
    expect(mock.runCalls).toHaveLength(1)
    expect(mock.state.get('latestScorecard')).toEqual(manualCard)
    expect(mock.state.get('lastRunAt')).toBe(monManualAt)
    expect(mock.state.has('lastScheduledRun')).toBe(false)
    expect(mock.state.get('nextScheduledFor')).toBe(monSlot)

    mock.setNow(Date.parse(monSlot))
    const evening = await handlers.runScheduled(ctx, { scheduledFor: monSlot })
    expect(evening.skipped).toBe(false)
    expect(mock.runCalls).toHaveLength(2)
    expect(mock.state.get('lastScheduledRun')).toBe(monSlot)
    expect(mock.state.get('latestScorecard')).toMatchObject({ ranAt: monSlot })
    expect(mock.state.get('scorecardRefresh')).toMatchObject({
      scheduledFor: monSlot,
      dueAt: tueRefreshDue,
      completedAt: null,
    })

    mock.setNow(Date.parse(tueRefreshDue))
    expect(await handlers.refreshScorecard(ctx, { scheduledFor: tueRefreshDue })).toEqual({
      skipped: false,
      sessionDate: '2026-12-21',
      error: null,
    })
    expect(mock.state.get('intraday:2026-12-21')).toMatchObject({ netRealizedMicros: '2000000' })
  })

  test('a newer successful or failed report blocks a delayed earlier session', async () => {
    const monScheduledArrival = '2026-12-21T17:01:00.000Z'
    const friSlot = '2026-12-19T01:20:00.000Z'
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => {
        throw new Error('stale runScheduled must not execute')
      },
    })

    const structured = createMockContext(Date.parse(monScheduledArrival), {
      latestScorecard: {
        ok: true,
        ranAt: '2026-12-21T17:00:00.000Z',
        scorecard: {
          schemaVersion: 'bayn.multi-horizon-scorecard.v1',
          sessions: [{ date: '2026-12-21', netMicros: '0' }],
        },
      },
    })
    expect(
      (await handlers.runScheduled(structured.ctx as unknown as restate.ObjectContext, { scheduledFor: friSlot }))
        .skipped,
    ).toBe(true)
    expect(structured.runCalls).toHaveLength(0)
    expect(structured.state.has('lastScheduledRun')).toBe(false)

    const failedManual = createMockContext(Date.parse(monScheduledArrival), {
      lastRunAt: '2026-12-21T17:00:00.000Z',
      latestScorecard: { ok: false, ranAt: '2026-12-21T17:00:00.000Z', error: 'standby unavailable' },
    })
    expect(
      (await handlers.runScheduled(failedManual.ctx as unknown as restate.ObjectContext, { scheduledFor: friSlot }))
        .skipped,
    ).toBe(true)
    expect(failedManual.runCalls).toHaveLength(0)
    expect(failedManual.state.has('lastScheduledRun')).toBe(false)
  })

  test('armScorecardRefresh and refreshScorecard skip older sessions superseded by a newer latestScorecard', async () => {
    const monSlot = '2026-12-15T01:20:00.000Z'
    const monLastRun = '2026-12-15T01:20:20.000Z'
    const tueManualAt = '2026-12-15T07:00:00.000Z'
    const tueEnsureAt = '2026-12-15T08:00:00.000Z'
    const refreshDue = '2026-12-15T10:20:00.000Z'
    const tueCard: ScorecardRecord = {
      ok: true,
      ranAt: tueManualAt,
      scorecard: {
        schemaVersion: 'bayn.multi-horizon-scorecard.v1',
        sessions: [{ date: '2026-12-15', netMicros: '2000000' }],
      },
      intraday: { ...emptyDay('2026-12-15', tueManualAt), netRealizedMicros: '2000000' },
    }

    const armMock = createMockContext(Date.parse(tueManualAt), {
      lastScheduledRun: monSlot,
      lastRunAt: monLastRun,
      latestScorecard: { ok: true, ranAt: monLastRun, intraday: emptyDay('2026-12-14', monLastRun) },
    })
    const armHandlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => tueCard,
    })
    await armHandlers.runSession(armMock.ctx as unknown as restate.ObjectContext)
    armMock.setNow(Date.parse(tueEnsureAt))
    await armHandlers.ensureScheduled(armMock.ctx as unknown as restate.ObjectContext)
    expect(armMock.state.has('scorecardRefresh')).toBe(false)
    expect(armMock.sends.filter((s) => (s as { method: string }).method === 'refreshScorecard')).toHaveLength(0)

    const refreshMock = createMockContext(Date.parse(refreshDue), {
      lastScheduledRun: monSlot,
      lastRunAt: monLastRun,
      latestScorecard: tueCard,
      scorecardRefresh: {
        scheduledFor: monSlot,
        lastRunAt: monLastRun,
        dueAt: refreshDue,
        completedAt: null,
        error: null,
      },
    })
    const refreshHandlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async () => {
        throw new Error('stale refreshScorecard must not execute')
      },
    })
    expect(
      await refreshHandlers.refreshScorecard(refreshMock.ctx as unknown as restate.ObjectContext, {
        scheduledFor: refreshDue,
      }),
    ).toEqual({ skipped: true })
    expect(refreshMock.runCalls).toHaveLength(0)
    expect(refreshMock.state.get('latestScorecard')).toEqual(tueCard)
  })

  test('delayed Friday runScheduled still runs on Monday when nothing newer has run', async () => {
    const thuSlot = '2026-12-18T01:20:00.000Z'
    const friSlot = '2026-12-19T01:20:00.000Z'
    const monArrival = '2026-12-21T17:01:00.000Z'
    const monSlot = '2026-12-22T01:20:00.000Z'
    const friCard: ScorecardRecord = {
      ok: true,
      ranAt: monArrival,
      scorecard: {
        schemaVersion: 'bayn.multi-horizon-scorecard.v1',
        sessions: [{ date: '2026-12-18', netMicros: '0' }],
      },
      intraday: emptyDay('2026-12-18', monArrival),
    }
    const mock = createMockContext(Date.parse(monArrival), {
      lastScheduledRun: thuSlot,
      lastRunAt: '2026-12-18T01:20:20.000Z',
      latestScorecard: { ok: true, ranAt: '2026-12-18T01:20:20.000Z', intraday: emptyDay('2026-12-17', thuSlot) },
    })
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runScorecard: async ({ sessionDate }) => {
        expect(sessionDate).toBe('2026-12-18')
        return friCard
      },
    })
    const res = await handlers.runScheduled(mock.ctx as unknown as restate.ObjectContext, { scheduledFor: friSlot })
    expect(res.skipped).toBe(false)
    expect(mock.state.get('lastScheduledRun')).toBe(friSlot)
    expect(mock.state.get('latestScorecard')).toEqual(friCard)
    expect(mock.state.get('latestScorecardSessionDate')).toBe('2026-12-18')
    expect(mock.state.get('nextScheduledFor')).toBe(monSlot)
  })
})

test('bundled restate-daily-sleeves-server executes only its own server startup without triggering imported CLI entrypoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-restate-daily-sleeves-bundle-'))
  try {
    const baynRoot = fileURLToPath(new URL('../..', import.meta.url))
    const built = Bun.spawnSync(
      [
        'bun',
        '--cwd',
        baynRoot,
        'build',
        'tools/multi-account-daily-sleeves/restate-daily-sleeves-server.ts',
        '--target=node',
        '--external',
        'tigerbeetle-node',
        '--external',
        '@platformatic/kafka',
        '--entry-naming',
        '[name].js',
        '--outdir',
        dir,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect(built.exitCode).toBe(0)

    const bundlePath = join(dir, 'restate-daily-sleeves-server.js')
    const executed = Bun.spawnSync(['node', bundlePath], {
      env: {
        PATH: process.env['PATH'] ?? '',
        BAYN_CODE_REVISION: '0'.repeat(40),
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5_000,
    })
    const output = `${executed.stdout.toString()}\n${executed.stderr.toString()}`
    expect(executed.exitCode).not.toBe(0)
    expect(output).toContain('RESTATE_REQUEST_IDENTITY_KEYS')
    expect(output).not.toContain('Usage:')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
