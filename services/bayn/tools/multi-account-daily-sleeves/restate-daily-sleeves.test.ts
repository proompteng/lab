import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, test } from 'bun:test'
import { Effect, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { Side, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { TimeInForce } from '@/tools/macro-canary-runner/contract'
import type { Window } from '@/tools/macro-canary-runner/market'
import type { Snapshot } from '@/tools/macro-canary-runner/planner'
import { bootstrapSchedule } from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves-server'
import {
  baynDailySleevesName,
  makeBaynDailySleeves,
  makeBaynDailySleevesHandlers,
  nextWeekdayEveningRunMs,
  type DailySleevesRuntime,
  type SleeveReceiptRecord,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'

type MockCall = {
  readonly key: string
  readonly method: 'openingPlan' | 'openingReceipt'
  readonly parameter: { readonly sleeve: 'canary' | 'v3'; readonly executionDate: string; readonly planSha256: string }
}

const createMockContext = (nowMs: number, initial: Record<string, unknown> = {}, key = 'daily') => {
  const state = new Map<string, unknown>(Object.entries(initial))
  const sends: unknown[] = []
  const runCalls: { readonly name: string; readonly maxRetryAttempts: number | undefined }[] = []
  const controller = new AbortController()
  let now = nowMs
  let call = async (_request: MockCall): Promise<unknown> => {
    throw new Error('No Restate call router')
  }
  const ctx = {
    key,
    get: async <T>(name: string) => (state.has(name) ? (state.get(name) as T) : null),
    set: (name: string, value: unknown) => {
      state.set(name, value)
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
    genericCall: (request: MockCall) => call(request),
  }
  return {
    ctx,
    state,
    sends,
    runCalls,
    setNow: (value: number) => {
      now = value
    },
    routeCalls: (router: typeof call) => {
      call = router
    },
  }
}

const mockReceipt = (executionSession: string, blocked: string | null, orders: number) => ({
  executionSession,
  plan: { blocked, orders: Array.from({ length: orders }, (_, i) => ({ symbol: `ETF${i}` })) },
})

const mockSnapshot = (id: string): Snapshot => ({
  account: {
    id,
    status: 'ACTIVE',
    currency: 'USD',
    equity: '10000.00',
    cash: '10000.00',
    buying_power: '10000.00',
    account_blocked: false,
    trading_blocked: false,
    trade_suspended_by_user: false,
  },
  positions: [],
  openOrders: [],
})

const mockWindow: Window = {
  sessions: [],
  lastDate: '2026-11-27',
  lastCloseAt: '2026-11-27T18:00:00.000Z',
  barEnd: '2026-11-27T18:00:00.000Z',
  executionDate: '2026-11-30',
  executionOpenAt: '2026-11-30T14:30:00.000Z',
  cutoff: Date.parse('2026-11-30T14:28:00.000Z'),
}

const mockOrder = (symbol: string, clientOrderId: string): OrderRequest => ({
  symbol,
  qty: '10',
  side: Side.Buy,
  type: 'limit',
  time_in_force: TimeInForce.ImmediateOrCancel,
  limit_price: '100.15',
  extended_hours: false,
  client_order_id: clientOrderId,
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

describe('BaynDailySleeves virtual object', () => {
  test('commits plan and dispatching journal durably in Restate before each order POST, halts on uncertain write, and arms next schedule', async () => {
    const cleanCore: SleeveReceiptRecord = {
      ok: true,
      phase: 'completed',
      ranAt: '2026-11-30T04:20:00.000Z',
      receipt: mockReceipt('2026-11-30', null, 0),
    }
    const dirtyCore: SleeveReceiptRecord = {
      ok: true,
      phase: 'completed',
      ranAt: '2026-11-30T04:25:00.000Z',
      receipt: mockReceipt('2026-11-30', 'Outstanding account orders', 0),
    }
    const canaryOrder1 = mockOrder('SHY', 'canary-2026-11-30-SHY')
    const canaryOrder2 = mockOrder('IEF', 'canary-2026-11-30-IEF')
    const canaryOrder3 = mockOrder('GLD', 'canary-2026-11-30-GLD')
    const v3Order1 = mockOrder('SHY', 'v3-2026-11-30-SHY')

    const planningAt = Date.parse('2026-11-30T04:25:04.000Z')
    const daily = createMockContext(planningAt, {
      latestCore: cleanCore,
    })
    const canary = createMockContext(planningAt, {}, 'macro-canary')
    const v3 = createMockContext(planningAt, {}, 'macro-core')
    const owners = [daily, canary, v3]
    const setNow = (value: number) => owners.forEach((owner) => owner.setNow(value))
    const { sends } = daily
    const canaryStarted = Promise.withResolvers<void>()
    const releaseCanary = Promise.withResolvers<void>()

    const observedStateAtCanaryDispatch: unknown[] = []
    const canarySubmitted: string[] = []
    let canaryPlanReadFailed = false
    let canaryWindow = mockWindow
    let canaryOrders = [canaryOrder1, canaryOrder2, canaryOrder3]
    const runtime: DailySleevesRuntime = {
      runCore: async () => dirtyCore,
      canary: {
        plan: async () =>
          canaryPlanReadFailed
            ? {
                ok: false,
                ranAt: '2026-11-30T04:25:01.000Z',
                error: 'Broker read unavailable',
              }
            : {
                ok: true,
                ranAt: '2026-11-30T04:25:01.000Z',
                receipt: mockReceipt(canaryWindow.executionDate, null, canaryOrders.length),
                planSha256: 'a'.repeat(64),
                blocked: null,
                orders: canaryOrders,
                snapshot: mockSnapshot('11111111-1111-4111-8111-111111111111'),
                window: canaryWindow,
              },
        verifyWindow: async ({ window }) => ({
          ok: true,
          dispatchDeadline: Date.parse(window.executionOpenAt) + 60_000,
        }),
        submitOrder: async (request) => {
          canarySubmitted.push(request.client_order_id)
          // Verify durable dispatching intent is ALREADY persisted in Restate state BEFORE broker POST executes.
          const { record: current } = canary.state.get('openingReceipt') as { record: SleeveReceiptRecord }
          observedStateAtCanaryDispatch.push(
            current.journal?.map((entry) => `${entry.outcome}:${entry.clientOrderId ?? ''}`),
          )
          if (request.client_order_id === canaryOrder2.client_order_id) {
            return { ok: false, error: 'No verified acknowledgement for canary-2026-11-30-IEF' }
          }
          if (request.client_order_id === canaryOrder1.client_order_id) {
            canaryStarted.resolve()
            await releaseCanary.promise
          }
          return { ok: true, ack: { id: 'ack-1', client_order_id: request.client_order_id, status: 'accepted' } }
        },
      },
      v3: {
        plan: async () => ({
          ok: true,
          ranAt: '2026-11-30T04:25:02.000Z',
          receipt: mockReceipt('2026-11-30', null, 1),
          planSha256: 'b'.repeat(64),
          blocked: null,
          orders: [v3Order1],
          snapshot: mockSnapshot('22222222-2222-4222-8222-222222222222'),
          window: mockWindow,
        }),
        verifyWindow: async ({ window }) => ({
          ok: true,
          dispatchDeadline: Date.parse(window.executionOpenAt) + 60_000,
        }),
        submitOrder: async (request) => ({
          ok: true,
          ack: { id: 'ack-v3-1', client_order_id: request.client_order_id, status: 'accepted' },
        }),
      },
      runScorecard: async (receipts) => ({
        ok: true,
        ranAt: '2026-11-30T04:25:03.000Z',
        scorecard: { receivedCore: receipts.core, receivedV3: receipts.v3 },
      }),
    }

    expect(makeBaynDailySleeves(runtime).name).toBe(baynDailySleevesName)
    const handlers = makeBaynDailySleevesHandlers(runtime)
    const context = daily.ctx as unknown as restate.ObjectContext
    const canaryContext = canary.ctx as unknown as restate.ObjectContext
    const v3Context = v3.ctx as unknown as restate.ObjectContext
    const route = async ({ key, method, parameter }: MockCall) => {
      const owner = owners.find(({ ctx }) => ctx.key === key)
      if (owner === undefined) throw new Error('Unknown Restate owner')
      return handlers[method](owner.ctx as unknown as restate.ObjectSharedContext, parameter)
    }
    owners.forEach((owner) => owner.routeCalls(route))
    const result = await handlers.runSession(context, { bootstrapEmptyBook: true })

    // Core preserved clean baseline.
    expect(result.core).toEqual(cleanCore)
    expect(result.canary.phase).toBe('planned')
    expect(result.v3.phase).toBe('planned')
    expect(canarySubmitted).toEqual([])
    expect(sends).toHaveLength(3)
    expect(sends[1]).toMatchObject({
      method: 'runOpening',
      key: 'macro-canary',
      parameter: { sleeve: 'canary', executionDate: '2026-11-30' },
      delay: Date.parse('2026-11-30T14:30:02.000Z') - Date.parse('2026-11-30T04:25:04.000Z'),
    })
    expect(sends[2]).toMatchObject({ method: 'runOpening', key: 'macro-core' })
    const canaryOpening = { sleeve: 'canary', executionDate: '2026-11-30', planSha256: 'a'.repeat(64) } as const
    const v3Opening = { sleeve: 'v3', executionDate: '2026-11-30', planSha256: 'b'.repeat(64) } as const
    expect(await handlers.runOpening(canaryContext, canaryOpening)).toBeNull()
    setNow(Date.parse('2026-11-30T14:30:02.000Z'))
    expect(await handlers.runOpening(context, canaryOpening)).toBeNull()
    expect(await handlers.runOpening(canaryContext, { ...canaryOpening, executionDate: '2026-11-27' })).toBeNull()
    expect(await handlers.runOpening(canaryContext, { ...canaryOpening, planSha256: '0'.repeat(64) })).toBeNull()
    const canaryRun = handlers.runOpening(canaryContext, canaryOpening)
    await canaryStarted.promise
    const openedV3 = await handlers.runOpening(v3Context, v3Opening)
    releaseCanary.resolve()
    const openedCanary = await canaryRun
    if (openedCanary === null || openedV3 === null) throw new Error('Expected both opening plans to dispatch')
    expect(await handlers.runOpening(canaryContext, canaryOpening)).toBeNull()

    // Canary halted after uncertain order #2 without submitting order #3, preserving full receipt & journal.
    expect(canarySubmitted).toEqual(['canary-2026-11-30-SHY', 'canary-2026-11-30-IEF'])
    expect(observedStateAtCanaryDispatch[0]).toEqual(['prepared:', 'dispatching:canary-2026-11-30-SHY'])
    expect(observedStateAtCanaryDispatch[1]).toEqual([
      'prepared:',
      'dispatching:canary-2026-11-30-SHY',
      'acknowledged:canary-2026-11-30-SHY',
      'dispatching:canary-2026-11-30-IEF',
    ])
    expect(openedCanary.ok).toBe(false)
    expect(openedCanary.receipt).toEqual(result.canary.receipt)
    expect(openedCanary.journal?.map((entry) => entry.outcome)).toEqual([
      'prepared',
      'dispatching',
      'acknowledged',
      'dispatching',
      'uncertain',
    ])
    // V3 still ran independently and succeeded on Account #2.
    expect(openedV3.ok).toBe(true)
    expect(openedV3.journal?.map((entry) => entry.outcome)).toEqual(['prepared', 'dispatching', 'acknowledged'])
    // Every broker submission step uses maxRetryAttempts: 0.
    const brokerCalls = () => [...canary.runCalls, ...v3.runCalls]
    expect(brokerCalls().filter((call) => call.name.startsWith('submit-') || call.name.startsWith('verify-'))).toEqual([
      { name: 'verify-canary-window', maxRetryAttempts: 0 },
      { name: 'submit-canary-canary-2026-11-30-SHY', maxRetryAttempts: 0 },
      { name: 'submit-canary-canary-2026-11-30-IEF', maxRetryAttempts: 0 },
      { name: 'verify-v3-window', maxRetryAttempts: 0 },
      { name: 'submit-v3-v3-2026-11-30-SHY', maxRetryAttempts: 0 },
    ])
    // runSession also arms next weekday schedule.
    expect(result.next.scheduledFor).toBe('2026-12-01T01:20:00.000Z')

    const status = await handlers.status(context)
    expect(status.latestCore).toEqual(cleanCore)
    expect(status.latestV3?.ok).toBe(true)
    expect(status.nextScheduledFor).toBe('2026-12-01T01:20:00.000Z')

    canaryPlanReadFailed = true
    const unreadable = await handlers.runSession(context)
    expect(unreadable.canary).toEqual({ ...openedCanary, error: 'Broker read unavailable' })

    canaryPlanReadFailed = false
    const repeated = await handlers.runSession(context)
    expect(repeated.canary).toEqual(unreadable.canary)
    expect(repeated.v3).toEqual(openedV3)
    expect(canarySubmitted).toEqual([canaryOrder1.client_order_id, canaryOrder2.client_order_id])
    expect(brokerCalls().filter(({ name }) => name.startsWith('submit-'))).toHaveLength(3)

    canaryWindow = {
      ...mockWindow,
      executionDate: '2026-12-01',
      executionOpenAt: '2026-12-01T14:30:00.000Z',
      cutoff: Date.parse('2026-12-01T14:28:00.000Z'),
    }
    const nextOrder = mockOrder('SHY', 'canary-2026-12-01-SHY')
    canaryOrders = [nextOrder]
    setNow(Date.parse('2026-12-01T01:20:00.000Z'))
    const followingSession = await handlers.runSession(context)
    expect(followingSession.canary.phase).toBe('planned')
    setNow(Date.parse('2026-12-01T14:30:02.000Z'))
    expect((await handlers.runOpening(canaryContext, { ...canaryOpening, executionDate: '2026-12-01' }))?.ok).toBe(true)
    expect(canarySubmitted).toEqual([
      canaryOrder1.client_order_id,
      canaryOrder2.client_order_id,
      nextOrder.client_order_id,
    ])
  })

  test('arms the next scheduled run before trading work can fail', async () => {
    const scheduledFor = '2026-12-01T01:20:00.000Z'
    const { ctx, sends } = createMockContext(Date.parse(scheduledFor), { nextScheduledFor: scheduledFor })
    const unusedOps = {
      plan: async () => ({ ok: false as const, ranAt: scheduledFor, error: 'unused' }),
      verifyWindow: async () => ({ ok: false as const, error: 'unused' }),
      submitOrder: async () => ({ ok: false as const, error: 'unused' }),
    }
    const handlers = makeBaynDailySleevesHandlers({
      runCore: async () => {
        throw new Error('simulated terminal Restate step failure')
      },
      canary: unusedOps,
      v3: unusedOps,
      runScorecard: async () => ({ ok: false, ranAt: scheduledFor, error: 'unused' }),
    })
    await expect(handlers.runScheduled(ctx as unknown as restate.ObjectContext, { scheduledFor })).rejects.toThrow(
      'simulated terminal Restate step failure',
    )
    expect(sends).toEqual([
      expect.objectContaining({
        method: 'runScheduled',
        parameter: { scheduledFor: '2026-12-02T01:20:00.000Z' },
      }),
    ])
  })

  test('ensureScheduled is idempotent and arms Restate delayed self-send once', async () => {
    const emptyOps = {
      plan: async () => ({ ok: false as const, ranAt: '2026-11-30T04:20:00.000Z', error: 'unused' }),
      verifyWindow: async () => ({ ok: false as const, error: 'unused' }),
      submitOrder: async () => ({ ok: false as const, error: 'unused' }),
    }
    const runtime: DailySleevesRuntime = {
      runCore: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
      canary: emptyOps,
      v3: emptyOps,
      runScorecard: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
    }
    const handlers = makeBaynDailySleevesHandlers(runtime)
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T04:15:00.000Z'))

    const first = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(first.alreadyArmed).toBe(false)
    expect(first.scheduledFor).toBe('2026-12-01T01:20:00.000Z')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      service: baynDailySleevesName,
      method: 'runScheduled',
      key: 'daily',
      idempotencyKey: 'daily-sleeves-daily-2026-12-01T01:20:00.000Z',
    })

    const second = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(second.alreadyArmed).toBe(true)
    expect(sends).toHaveLength(1)
  })
})

test.each([false, true])(
  'schedule startup after the last attempt, armed=%s',
  async (armed) => {
    let attempts = 0
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const bootstrap = bootstrapSchedule('http://ingress.test', async (url, init) => {
          expect(url).toBe('http://ingress.test/BaynDailySleeves/daily/ensureScheduled')
          expect(init.method).toBe('POST')
          attempts++
          return new Response('', { status: armed && attempts === 24 ? 200 : 503 })
        })
        const fiber = yield* Effect.result(bootstrap).pipe(Effect.forkChild({ startImmediately: true }))
        for (let attempt = 1; attempt < 24; attempt++) yield* TestClock.adjust('5 seconds')
        return yield* Fiber.join(fiber)
        // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point owns the virtual clock
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(attempts).toBe(24)
    if (armed) expect(Result.isSuccess(outcome)).toBe(true)
    else
      expect(outcome).toMatchObject({
        _tag: 'Failure',
        failure: { message: 'BaynDailySleeves schedule could not be armed after 24 attempts: HTTP 503: ' },
      })
  },
  7_000,
)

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
