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
import { canonicalHashV1Result } from '@/src/hash'
import {
  makePaperExecutionBinding,
  PaperExecutionState,
  unresolvedPaperExecution,
  type PaperExecutionBinding,
} from '@/tools/multi-account-daily-sleeves/paper-execution-observation'
import { bootstrapSchedule } from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves-server'
import {
  baynDailySleevesName,
  makeBaynDailySleeves,
  makeBaynDailySleevesHandlers,
  nextWeekdayEveningRunMs,
  type DailySleevesRuntime,
  type SleeveReceiptRecord,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'

const createMockContext = (nowMs: number, initial: Record<string, unknown> = {}) => {
  let currentTime = nowMs
  const state = new Map<string, unknown>(Object.entries(initial))
  const sends: unknown[] = []
  const runCalls: { readonly name: string; readonly maxRetryAttempts: number | undefined }[] = []
  const controller = new AbortController()
  const ctx = {
    key: 'daily',
    get: async <T>(name: string) => (state.has(name) ? (state.get(name) as T) : null),
    set: (name: string, value: unknown) => {
      state.set(name, value)
    },
    date: {
      now: async () => currentTime,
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
    runCalls,
    setTime: (time: number) => {
      currentTime = time
    },
  }
}

const mockReceipt = (
  executionSession: string,
  blocked: string | null,
  orders: number,
  planSha256 = 'a'.repeat(64),
) => ({
  executionSession,
  planSha256,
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
  sessions: [
    { date: '2026-11-27', open: '09:30', close: '13:00' },
    { date: '2026-11-30', open: '09:30', close: '16:00' },
    { date: '2026-12-01', open: '09:30', close: '16:00' },
  ],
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
  time_in_force: TimeInForce.Open,
  limit_price: '100.15',
  extended_hours: false,
  client_order_id: clientOrderId,
})

const unusedObservation = async (binding: PaperExecutionBinding) =>
  unresolvedPaperExecution(binding, '2026-11-30T14:40:00.000Z', 'unused')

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

    const { ctx, state, sends, runCalls } = createMockContext(Date.parse('2026-11-30T04:25:04.000Z'), {
      latestCore: cleanCore,
    })

    const observedStateAtCanaryDispatch: unknown[] = []
    const canarySubmitted: string[] = []
    let canaryPlanReadFailed = false
    let canaryWindow = mockWindow
    let canaryOrders = [canaryOrder1, canaryOrder2, canaryOrder3]
    const runtime: DailySleevesRuntime = {
      runCore: async () => dirtyCore,
      canary: {
        observeExecution: unusedObservation,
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
                planSha256: (canaryWindow.executionDate === mockWindow.executionDate ? 'a' : 'c').repeat(64),
                blocked: null,
                orders: canaryOrders,
                snapshot: mockSnapshot('11111111-1111-4111-8111-111111111111'),
                window: canaryWindow,
                journalPrefix: 'canary-2026-11-30-',
              },
        verifyWindow: async () => ({ ok: true, dispatchDeadline: Date.parse('2026-11-30T04:26:00.000Z') }),
        submitOrder: async (request) => {
          canarySubmitted.push(request.client_order_id)
          expect(
            sends.some(
              (send) => typeof send === 'object' && send !== null && 'method' in send && send.method === 'observePaper',
            ),
          ).toBe(true)
          // Verify durable dispatching intent is ALREADY persisted in Restate state BEFORE broker POST executes.
          const current = state.get('latestCanary') as SleeveReceiptRecord
          observedStateAtCanaryDispatch.push(
            current.journal?.map((entry) => `${entry.outcome}:${entry.clientOrderId ?? ''}`),
          )
          if (request.client_order_id === canaryOrder2.client_order_id) {
            return { ok: false, error: 'No verified acknowledgement for canary-2026-11-30-IEF' }
          }
          return { ok: true, ack: { id: 'ack-1', client_order_id: request.client_order_id, status: 'accepted' } }
        },
      },
      v3: {
        observeExecution: unusedObservation,
        plan: async () => ({
          ok: true,
          ranAt: '2026-11-30T04:25:02.000Z',
          receipt: mockReceipt('2026-11-30', null, 1, 'b'.repeat(64)),
          planSha256: 'b'.repeat(64),
          blocked: null,
          orders: [v3Order1],
          snapshot: mockSnapshot('22222222-2222-4222-8222-222222222222'),
          window: mockWindow,
          journalPrefix: 'v3-2026-11-30-',
        }),
        verifyWindow: async () => ({ ok: true, dispatchDeadline: Date.parse('2026-11-30T04:26:00.000Z') }),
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
    const result = await handlers.runSession(ctx as unknown as restate.ObjectContext, { bootstrapEmptyBook: true })

    // Core preserved clean baseline.
    expect(result.core).toEqual(cleanCore)
    // Canary halted after uncertain order #2 without submitting order #3, preserving full receipt & journal.
    expect(canarySubmitted).toEqual(['canary-2026-11-30-SHY', 'canary-2026-11-30-IEF'])
    expect(observedStateAtCanaryDispatch[0]).toEqual(['prepared:', 'dispatching:canary-2026-11-30-SHY'])
    expect(observedStateAtCanaryDispatch[1]).toEqual([
      'prepared:',
      'dispatching:canary-2026-11-30-SHY',
      'acknowledged:canary-2026-11-30-SHY',
      'dispatching:canary-2026-11-30-IEF',
    ])
    expect(result.canary.ok).toBe(false)
    expect(result.canary.receipt).toBeDefined()
    expect(result.canary.journal?.map((entry) => entry.outcome)).toEqual([
      'prepared',
      'dispatching',
      'acknowledged',
      'dispatching',
      'uncertain',
    ])
    // Account #2 acknowledged dispatch; fills remain unobserved.
    expect(result.v3.ok).toBe(false)
    expect(result.v3.phase).toBe('submitted')
    expect(result.v3.journal?.map((entry) => entry.outcome)).toEqual(['prepared', 'dispatching', 'acknowledged'])
    // Every broker submission step uses maxRetryAttempts: 0.
    expect(runCalls.filter((call) => call.name.startsWith('submit-') || call.name.startsWith('verify-'))).toEqual([
      { name: 'verify-canary-window', maxRetryAttempts: 0 },
      { name: 'submit-canary-canary-2026-11-30-SHY', maxRetryAttempts: 0 },
      { name: 'submit-canary-canary-2026-11-30-IEF', maxRetryAttempts: 0 },
      { name: 'verify-v3-window', maxRetryAttempts: 0 },
      { name: 'submit-v3-v3-2026-11-30-SHY', maxRetryAttempts: 0 },
    ])
    // runSession also arms next weekday schedule.
    expect(result.next.scheduledFor).toBe('2026-12-01T01:20:00.000Z')
    expect(sends).toHaveLength(3)

    const status = await handlers.status(ctx as unknown as restate.ObjectSharedContext)
    expect(status.latestCore).toEqual(cleanCore)
    expect(status.latestV3?.ok).toBe(false)
    expect(status.latestV3Execution?.observation).toBeNull()
    expect(status.nextScheduledFor).toBe('2026-12-01T01:20:00.000Z')

    canaryPlanReadFailed = true
    const unreadable = await handlers.runSession(ctx as unknown as restate.ObjectContext)
    expect(unreadable.canary).toEqual({ ...result.canary, error: 'Broker read unavailable' })

    canaryPlanReadFailed = false
    const repeated = await handlers.runSession(ctx as unknown as restate.ObjectContext)
    expect(repeated.canary).toEqual(unreadable.canary)
    expect(repeated.v3).toEqual(result.v3)
    expect(canarySubmitted).toEqual([canaryOrder1.client_order_id, canaryOrder2.client_order_id])
    expect(runCalls.filter(({ name }) => name.startsWith('submit-'))).toHaveLength(3)

    canaryWindow = {
      ...mockWindow,
      executionDate: '2026-12-01',
      executionOpenAt: '2026-12-01T14:30:00.000Z',
      cutoff: Date.parse('2026-12-01T14:28:00.000Z'),
    }
    const nextOrder = mockOrder('SHY', 'canary-2026-12-01-SHY')
    canaryOrders = [nextOrder]
    const followingSession = await handlers.runSession(ctx as unknown as restate.ObjectContext)
    expect(followingSession.canary.ok).toBe(false)
    expect(followingSession.canary.phase).toBe('submitted')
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
      observeExecution: unusedObservation,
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
      observeExecution: unusedObservation,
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

describe('durable paper execution observation', () => {
  const fixture = () => {
    const request = mockOrder('SHY', 'canary-2026-11-30-SHY')
    const snapshot = mockSnapshot('11111111-1111-4111-8111-111111111111')
    const binding = makePaperExecutionBinding({
      planSha256: 'a'.repeat(64),
      orders: [request],
      snapshot,
      window: mockWindow,
    })
    if (binding === null) throw new Error('Invalid execution fixture')
    const record = { binding, observation: null, lastObservationIndex: -1, final: false }
    const mock = createMockContext(Date.parse(binding.observationTimes[0]), {
      [`paperExecution:canary:${binding.planSha256}`]: record,
      latestCanaryExecution: record,
      latestCanary: {
        ok: false,
        phase: 'submitted',
        ranAt: '2026-11-30T05:00:00.000Z',
        receipt: mockReceipt('2026-11-30', null, 1),
      },
    })
    return { ...mock, binding, request, snapshot }
  }

  const runtimeWith = (observeExecution: DailySleevesRuntime['canary']['observeExecution']): DailySleevesRuntime => {
    const ops = {
      plan: async () => ({ ok: false as const, ranAt: '2026-11-30T05:00:00.000Z', error: 'unused' }),
      verifyWindow: async () => ({ ok: false as const, error: 'unused' }),
      submitOrder: async () => {
        throw new Error('Observer attempted an order mutation')
      },
      observeExecution,
    }
    return {
      runCore: async () => ({ ok: false, ranAt: '2026-11-30T05:00:00.000Z' }),
      canary: ops,
      v3: ops,
      runScorecard: async () => ({ ok: false, ranAt: '2026-11-30T05:00:00.000Z' }),
    }
  }

  test('archives terminal unfilled outcomes, updates status, and never resubmits after restart or later sessions', async () => {
    const { ctx, state, sends, binding } = fixture()
    let reads = 0
    const handlers = makeBaynDailySleevesHandlers(
      runtimeWith(async () => {
        reads++
        return {
          ...unresolvedPaperExecution(binding, binding.observationTimes[0], 'Order expired without a fill'),
          state: PaperExecutionState.Incomplete,
          filledOrders: 0,
          outstandingOrders: 0,
          orders: [
            {
              clientOrderId: binding.orders[0].client_order_id,
              symbol: 'SHY',
              requestedQty: '10',
              filledQty: '0',
              brokerStatus: 'expired',
              state: PaperExecutionState.Incomplete,
            },
          ],
        }
      }),
    )
    const input = { sleeve: 'canary' as const, planSha256: binding.planSha256, observationIndex: 0 }
    await handlers.observePaper(ctx as unknown as restate.ObjectContext, input)
    const status = await handlers.status(ctx as unknown as restate.ObjectSharedContext)
    expect(status.latestCanary).toMatchObject({
      ok: false,
      phase: 'incomplete',
      execution: { filledOrders: 0, state: 'incomplete' },
    })
    expect(status.latestCanaryExecution?.final).toBe(true)
    expect(sends).toHaveLength(1)
    state.set('latestCanary', {
      ok: false,
      phase: 'submitted',
      receipt: mockReceipt('2026-12-01', null, 1, 'b'.repeat(64)),
    })
    await handlers.observePaper(ctx as unknown as restate.ObjectContext, input)
    await handlers.observePaper(ctx as unknown as restate.ObjectContext, { ...input, observationIndex: 1 })
    expect(reads).toBe(1)
    expect(await handlers.paperExecution(ctx as unknown as restate.ObjectSharedContext, input)).toMatchObject({
      final: true,
      observation: { state: 'incomplete' },
    })
    expect((state.get('latestCanary') as SleeveReceiptRecord).receipt).toEqual(
      mockReceipt('2026-12-01', null, 1, 'b'.repeat(64)),
    )
  })

  test('bounds unresolved broker reads to three corroborated observation times and preserves final unknown status', async () => {
    const { ctx, binding, sends, setTime } = fixture()
    let reads = 0
    const handlers = makeBaynDailySleevesHandlers(
      runtimeWith(async () => {
        reads++
        return unresolvedPaperExecution(
          binding,
          binding.observationTimes[Math.min(reads - 1, 2)],
          'Broker read unavailable',
        )
      }),
    )
    for (let i = 0; i < 3; i++) {
      setTime(Date.parse(binding.observationTimes[i]))
      await handlers.observePaper(ctx as unknown as restate.ObjectContext, {
        sleeve: 'canary',
        planSha256: binding.planSha256,
        observationIndex: i,
      })
    }
    expect(reads).toBe(3)
    expect(sends).toHaveLength(2)
    const status = await handlers.status(ctx as unknown as restate.ObjectSharedContext)
    expect(status.latestCanary).toMatchObject({ ok: false, phase: 'unresolved' })
    expect(status.latestCanaryExecution).toMatchObject({ final: true, lastObservationIndex: 2 })
    await handlers.observePaper(ctx as unknown as restate.ObjectContext, {
      sleeve: 'canary',
      planSha256: binding.planSha256,
      observationIndex: 2,
    })
    expect(reads).toBe(3)
  })

  test('recovers legacy completed acknowledgements on startup without trading or changing receipt identity', async () => {
    const { snapshot, request } = fixture()
    const material = {
      executionSession: mockWindow.executionDate,
      executionOpenAt: mockWindow.executionOpenAt,
      signalCloseAt: mockWindow.lastCloseAt,
      plan: { orders: [{ request }] },
      reconciliation: snapshot,
    }
    const hash = canonicalHashV1Result(material)
    if (Result.isFailure(hash)) throw new Error('Invalid fixture hash')
    const receipt = {
      ...material,
      planSha256: hash.success,
      mode: 'paper-submit',
      timestamp: '2026-11-30T05:00:00.000Z',
    }
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'), {
      latestCanary: {
        ok: true,
        phase: 'completed',
        ranAt: receipt.timestamp,
        receipt,
        journal: [{ planSha256: hash.success, outcome: 'dispatching', at: receipt.timestamp, request }],
      },
    })
    const handlers = makeBaynDailySleevesHandlers(runtimeWith(unusedObservation))
    expect((await handlers.status(ctx as unknown as restate.ObjectSharedContext)).latestCanary).toMatchObject({
      ok: false,
      phase: 'submitted',
    })
    await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({
      method: 'observePaper',
      delay: 1_000,
      parameter: { sleeve: 'canary', planSha256: hash.success, observationIndex: 0 },
    })
    const status = await handlers.status(ctx as unknown as restate.ObjectSharedContext)
    expect(status.latestCanary?.receipt).toEqual(receipt)
    expect(status.latestCanaryExecution?.binding.accountId).toBe(snapshot.account.id)
  })
})
