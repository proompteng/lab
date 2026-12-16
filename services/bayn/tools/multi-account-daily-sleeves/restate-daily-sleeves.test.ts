import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, test } from 'bun:test'
import { Effect, Fiber, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '@/src/hash'
import {
  makePaperExecutionBinding,
  PaperExecutionState,
  unresolvedPaperExecution,
  type PaperExecutionBinding,
} from '@/tools/multi-account-daily-sleeves/paper-execution-observation'
import { Side, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { TimeInForce } from '@/tools/macro-canary-runner/contract'
import type { Window } from '@/tools/macro-canary-runner/market'
import type { Snapshot } from '@/tools/macro-canary-runner/planner'
import type { IntradayResult } from './paper-results'
import { reentryPolicy } from './reentry'
import { pressurePolicy, pricePressure } from './pressure'
import { bootstrapSchedule } from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves-server'
import {
  baynDailySleevesName,
  makeBaynDailySleeves,
  makeBaynDailySleevesHandlers,
  nextWeekdayEveningRunMs,
  type DailySleevesRuntime,
  type SleeveReceiptRecord,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'

type MockCall =
  | {
      readonly key: string
      readonly method: 'openingPlan' | 'openingReceipt'
      readonly parameter: {
        readonly sleeve: 'canary' | 'v3'
        readonly executionDate: string
        readonly planSha256: string
      }
    }
  | {
      readonly key: string
      readonly method: 'paperExecution'
      readonly parameter: { readonly sleeve: 'canary' | 'v3'; readonly planSha256: string }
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
  time_in_force: TimeInForce.ImmediateOrCancel,
  limit_price: '100.15',
  extended_hours: false,
  client_order_id: clientOrderId,
})

const unusedObservation = async (binding: PaperExecutionBinding) =>
  unresolvedPaperExecution(binding, '2026-11-30T14:40:00.000Z', 'unused')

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
    positionEvidence: true,
    positionsAt: scheduledFor,
    reconciliationAt: scheduledFor,
    reconciliationExact: true,
    unresolvedFills: 0,
    unresolvedOrders: 0,
    unverifiedDecisions: 0,
  },
  bySleeve: [],
  sip: {
    status: 'empty',
    coveredFills: 0,
    coveredTradedNotionalMicros: '0',
    overdrawnQuoteSides: 0,
    outsideRecordedLimitFills: 0,
    excessNotionalMicros: null,
    touchSlippageMicros: null,
  },
})

describe('overnight fee refresh', () => {
  const scheduledFor = '2026-12-15T01:20:00.000Z'
  const lastRunAt = '2026-12-15T01:20:20.000Z'
  const due = '2026-12-15T10:20:00.000Z'
  const sessionDate = '2026-12-14'
  const first = { ok: true, ranAt: lastRunAt, scorecard: { sessions: [{ date: sessionDate, netMicros: '-43080000' }] } }
  const start = (runScorecard: DailySleevesRuntime['runScorecard']) => {
    const noOrders = async (): Promise<never> => {
      throw new Error('A fee refresh cannot run the trading workflow')
    }
    const ops = { plan: noOrders, verifyWindow: noOrders, submitOrder: noOrders, observeExecution: noOrders }
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      canary: ops,
      v3: ops,
      runScorecard,
      runCore: noOrders,
    })
    const mock = createMockContext(Date.parse(lastRunAt), {
      lastScheduledRun: scheduledFor,
      lastRunAt,
      latestScorecard: first,
      latestCore: { receipt: { id: 'core' } },
      latestCanary: { receipt: { id: 'canary' } },
      latestV3: { receipt: { id: 'v3' } },
    })
    const ctx = mock.ctx as unknown as restate.ObjectContext
    return { ...mock, ctx, handlers, refresh: () => handlers.refreshScorecard(ctx, { scheduledFor: due }) }
  }

  test('a rollout recovers one refresh for the prior session and accounts for late fees without submitting', async () => {
    const reads: unknown[] = []
    const booked = {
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
    expect(reads).toEqual([{ sessionDate, core: { id: 'core' }, canary: { id: 'canary' }, v3: { id: 'v3' } }])
    expect(runCalls.map(({ name }) => name)).toEqual(['refresh-scorecard'])
    expect(state.get('lastRunAt')).toBe(lastRunAt)
    expect(state.get('latestScorecard')).toEqual(booked)
    expect(state.get('intraday:' + sessionDate)).toEqual(booked.intraday)
    expect((await handlers.status(ctx)).scorecardRefresh).toMatchObject({ completedAt: due, error: null })
  })

  test('only a settled refresh freezes a re-entry plan and duplicates cannot train twice', async () => {
    const intraday = emptyDay(sessionDate, due)
    const nextOpen = '2026-12-15T14:30:00.000Z'
    const { ctx, handlers, refresh, setNow } = start(async () => ({
      ...first,
      intraday,
      pressureDay: {
        ...pricePressure(
          { policy: pressurePolicy.hash, slots: 39, captured: 35, inputHash: 'c'.repeat(64), signals: [] },
          [],
        ),
        open: sessionDate + 'T14:30:00.000Z',
        nextOpen,
        accountHash: 'a'.repeat(64),
      },
      reentryDay: {
        date: sessionDate,
        accountHash: 'a'.repeat(64),
        policy: reentryPolicy.hash,
        open: sessionDate + 'T14:30:00.000Z',
        nextOpen,
        evidenceHash: 'b'.repeat(64),
        episodes: 0,
        delayed: 0,
        netMicros: '0',
        units: '0',
        buckets: reentryPolicy.groups.map((group) => ({ group, count: 0, pnlMicros: '0', units: '0' })),
      },
    }))
    await handlers.ensureScheduled(ctx)
    expect((await handlers.status(ctx)).reentry).toBeNull()
    setNow(Date.parse(due))
    await refresh()
    const pressure = (await handlers.status(ctx)).pressure
    expect(pressure).toMatchObject({
      mode: 'shadow',
      applied: null,
      day: { captured: 35 },
      next: { forOpen: nextOpen, bucket: null },
    })
    expect(await handlers.pressureResult(ctx, { session: sessionDate })).toEqual(pressure)
    expect(await handlers.pressureResult(ctx, { session: 'invalid' })).toBeNull()
    const result = (await handlers.status(ctx)).reentry
    expect(result).toMatchObject({
      mode: 'shadow',
      session: sessionDate,
      paired: null,
      next: { forOpen: nextOpen, skip: null },
    })
    expect((await refresh()).skipped).toBe(true)
    expect((await handlers.status(ctx)).reentry).toEqual(result)
    expect((await handlers.status(ctx)).pressure).toEqual(pressure)
    expect(await handlers.reentryResult(ctx, { session: sessionDate })).toEqual(result)
    expect(await handlers.reentryResult(ctx, { session: 'invalid' })).toBeNull()
  })

  test('zero pending rows do not settle a missing cut, a cash mismatch or an unpriced day', async () => {
    const day = emptyDay(sessionDate, due)
    for (const intraday of [
      { ...day, overnightCash: null },
      { ...day, flatToFlat: false },
      { ...day, netRealizedMicros: '1' },
      { ...day, netRealizedMicros: null },
      { ...day, evidence: { ...day.evidence, openingEquityMicros: null } },
      { ...day, evidence: { ...day.evidence, reconciliationExact: false } },
    ]) {
      const { ctx, handlers, refresh, state, setNow } = start(async () => ({ ...first, ranAt: due, intraday }))
      await handlers.ensureScheduled(ctx)
      setNow(Date.parse(due))
      expect((await refresh()).error).toBeTruthy()
      expect(state.get('latestScorecard')).toEqual(first)
      expect(state.has('intraday:' + sessionDate)).toBe(false)
      expect((await handlers.status(ctx)).reentry).toBeNull()
      expect((await handlers.status(ctx)).scorecardRefresh?.dueAt).toBe('2026-12-15T11:50:00.000Z')
    }
  })

  test('a flat zero-fee session can pass the cash check without a fabricated charge', async () => {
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
    const results = [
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
    let v3PlanReadFailed = false
    let canaryWindow = mockWindow
    let canaryOrders = [canaryOrder1, canaryOrder2, canaryOrder3]
    const runtime: DailySleevesRuntime = {
      sourceRevision,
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
                receipt: mockReceipt(
                  canaryWindow.executionDate,
                  null,
                  canaryOrders.length,
                  (canaryWindow.executionDate === mockWindow.executionDate ? 'a' : 'c').repeat(64),
                ),
                planSha256: (canaryWindow.executionDate === mockWindow.executionDate ? 'a' : 'c').repeat(64),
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
          expect(
            canary.sends.some(
              (send) => typeof send === 'object' && send !== null && 'method' in send && send.method === 'observePaper',
            ),
          ).toBe(true)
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
        observeExecution: async (binding) => ({
          ...unresolvedPaperExecution(binding, '2026-11-30T14:40:00.000Z', 'mock filled observation'),
          state: PaperExecutionState.Filled,
          filledOrders: binding.orders.length,
          outstandingOrders: 0,
        }),
        plan: async () =>
          v3PlanReadFailed
            ? { ok: false, ranAt: '2026-11-30T14:35:00.000Z', error: 'Broker read unavailable' }
            : {
                ok: true,
                ranAt: '2026-11-30T04:25:02.000Z',
                receipt: mockReceipt('2026-11-30', null, 1, 'b'.repeat(64)),
                planSha256: 'b'.repeat(64),
                blocked: null,
                orders: [v3Order1],
                snapshot: mockSnapshot('22222222-2222-4222-8222-222222222222'),
                window: mockWindow,
              },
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
      return method === 'paperExecution'
        ? handlers.paperExecution(owner.ctx as unknown as restate.ObjectSharedContext, parameter)
        : handlers[method](owner.ctx as unknown as restate.ObjectSharedContext, parameter)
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
    expect(canary.sends).toHaveLength(0)
    expect(canary.state.has(`paperExecution:canary:${canaryOpening.planSha256}`)).toBe(false)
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
    // Account #2 acknowledged dispatch; filled execution evidence remains outstanding.
    expect(openedV3.ok).toBe(false)
    expect(openedV3.phase).toBe('submitted')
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
    expect(status.latestV3?.ok).toBe(false)
    expect(status.latestV3Execution?.binding.orders[0].time_in_force).toBe(TimeInForce.ImmediateOrCancel)
    expect(status.nextScheduledFor).toBe('2026-12-01T01:20:00.000Z')

    canaryPlanReadFailed = true
    v3PlanReadFailed = true
    const unreadable = await handlers.runSession(context)
    expect(unreadable.canary).toEqual({ ...openedCanary, error: 'Broker read unavailable' })

    setNow(Date.parse('2026-11-30T14:40:00.000Z'))
    await handlers.observePaper(v3Context, { sleeve: 'v3', planSha256: v3Opening.planSha256, observationIndex: 0 })
    const filledStatus = await handlers.status(context)
    if (filledStatus.latestV3 === null) throw new Error('Expected retained V3 execution receipt')
    expect(filledStatus.latestV3).toMatchObject({
      ok: true,
      phase: 'filled',
      error: 'Broker read unavailable',
      execution: { state: 'filled' },
    })
    expect(filledStatus.latestV3Execution).toMatchObject({ final: true, observation: { state: 'filled' } })
    expect(await handlers.paperExecution(context, { sleeve: 'v3', planSha256: v3Opening.planSha256 })).toMatchObject({
      final: true,
      observation: { state: 'filled' },
    })
    canaryPlanReadFailed = false
    v3PlanReadFailed = false
    const repeated = await handlers.runSession(context)
    expect(repeated.canary).toEqual(unreadable.canary)
    expect(repeated.v3).toEqual(filledStatus.latestV3)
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
    expect(
      (
        await handlers.runOpening(canaryContext, {
          ...canaryOpening,
          executionDate: '2026-12-01',
          planSha256: 'c'.repeat(64),
        })
      )?.phase,
    ).toBe('submitted')
    await handlers.observePaper(canaryContext, {
      sleeve: 'canary',
      planSha256: canaryOpening.planSha256,
      observationIndex: 0,
    })
    expect(canary.state.get('openingReceipt')).toMatchObject({
      executionDate: '2026-12-01',
      planSha256: 'c'.repeat(64),
      record: { phase: 'submitted' },
    })
    expect(
      await handlers.paperExecution(context, { sleeve: 'canary', planSha256: canaryOpening.planSha256 }),
    ).toMatchObject({ binding: { executionSession: '2026-11-30' }, observation: { state: 'unresolved' } })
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
      sourceRevision,
      runCore: async () => {
        throw new Error('simulated terminal Restate step failure')
      },
      canary: unusedOps,
      v3: unusedOps,
      runScorecard: async () => ({ ok: false, ranAt: scheduledFor, error: 'unused' }),
    })
    expect(handlers.runScheduled(ctx as unknown as restate.ObjectContext, { scheduledFor })).rejects.toThrow(
      'simulated terminal Restate step failure',
    )
    expect(sends).toEqual([
      expect.objectContaining({
        method: 'runScheduled',
        parameter: { scheduledFor: '2026-12-02T01:20:00.000Z' },
      }),
    ])
  })

  test('pins scorecard sessionDate to scheduledFor even when runScheduled executes after midnight Eastern', async () => {
    const scheduledFor = '2026-12-11T01:20:00.000Z' // 20:20 EST on 2026-12-10
    const afterMidnightEt = Date.parse('2026-12-11T05:05:00.000Z') // 00:05 EST on 2026-12-11
    const { ctx, sends } = createMockContext(afterMidnightEt, { nextScheduledFor: scheduledFor })
    const unusedOps = {
      observeExecution: unusedObservation,
      plan: async () => ({ ok: false as const, ranAt: '2026-12-11T05:05:01.000Z', error: 'unused' }),
      verifyWindow: async () => ({ ok: false as const, error: 'unused' }),
      submitOrder: async () => ({ ok: false as const, error: 'unused' }),
    }
    const seenSessionDates: string[] = []
    const intraday = emptyDay('2026-12-10', scheduledFor)
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      runCore: async () => ({ ok: true, ranAt: '2026-12-11T05:05:00.000Z' }),
      canary: unusedOps,
      v3: unusedOps,
      runScorecard: async (receipts) => {
        seenSessionDates.push(receipts.sessionDate)
        return {
          ok: true,
          ranAt: '2026-12-11T05:05:02.000Z',
          intraday,
          scorecard: { sessionDate: receipts.sessionDate },
        }
      },
    })
    const outcome = await handlers.runScheduled(ctx as unknown as restate.ObjectContext, { scheduledFor })
    expect(outcome.skipped).toBe(false)
    expect('result' in outcome ? outcome.result?.scorecard.ok : false).toBe(true)
    expect(seenSessionDates).toEqual(['2026-12-10'])
    expect(sends).toContainEqual(
      expect.objectContaining({ method: 'refreshScorecard', parameter: { scheduledFor: '2026-12-11T10:20:00.000Z' } }),
    )
    const context = ctx as unknown as restate.ObjectSharedContext
    ctx.set('latestScorecard', null)
    expect(await handlers.intradayResult(context, { session: '2026-12-10' })).toEqual(intraday)
    expect(await handlers.intradayResult(context, { session: '2026-12-11' })).toBeNull()
    expect(await handlers.intradayResult(context, { session: 'invalid' })).toBeNull()
    expect(
      await handlers.intradayResult({ ...ctx, key: 'macro-core' } as unknown as restate.ObjectSharedContext, {
        session: '2026-12-10',
      }),
    ).toBeNull()
  })

  test('ensureScheduled is idempotent and arms Restate delayed self-send once', async () => {
    const emptyOps = {
      observeExecution: unusedObservation,
      plan: async () => ({ ok: false as const, ranAt: '2026-11-30T04:20:00.000Z', error: 'unused' }),
      verifyWindow: async () => ({ ok: false as const, error: 'unused' }),
      submitOrder: async () => ({ ok: false as const, error: 'unused' }),
    }
    const runtime: DailySleevesRuntime = {
      sourceRevision,
      runCore: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
      canary: emptyOps,
      v3: emptyOps,
      runScorecard: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
    }
    const handlers = makeBaynDailySleevesHandlers(runtime)
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T04:15:00.000Z'))

    const first = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(first.sourceRevision).toBe(sourceRevision)
    expect(first.alreadyArmed).toBe(false)
    expect(first.scheduledFor).toBe('2026-12-01T01:20:00.000Z')
    expect(
      sends.filter(
        (send) => typeof send === 'object' && send !== null && 'method' in send && send.method === 'runScheduled',
      ),
    ).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      service: baynDailySleevesName,
      method: 'runScheduled',
      key: 'daily',
      idempotencyKey: 'daily-sleeves-daily-2026-12-01T01:20:00.000Z',
    })

    const second = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(second.alreadyArmed).toBe(true)
    expect(
      sends.filter(
        (send) => typeof send === 'object' && send !== null && 'method' in send && send.method === 'runScheduled',
      ),
    ).toHaveLength(1)
  })
})

test.each(['unavailable', 'legacy', 'compatible'] as const)(
  'schedule startup after the last attempt, response=%s',
  async (responseKind) => {
    let attempts = 0
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const bootstrap = bootstrapSchedule('http://ingress.test', sourceRevision, async (url, init) => {
          expect(url).toBe('http://ingress.test/BaynDailySleeves/daily/ensureScheduled')
          expect(init.method).toBe('POST')
          attempts++
          if (responseKind === 'compatible' && attempts === 24) return Response.json(bootstrapAcknowledgement)
          if (responseKind === 'legacy')
            return Response.json({
              ...bootstrapAcknowledgement,
              sourceRevision: undefined,
              protocol: 'bayn.daily-sleeves-bootstrap.v2',
            })
          return new Response('', { status: 503 })
        })
        const fiber = yield* Effect.result(bootstrap).pipe(Effect.forkChild({ startImmediately: true }))
        for (let attempt = 1; attempt < 24; attempt++) yield* TestClock.adjust('5 seconds')
        return yield* Fiber.join(fiber)
        // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point owns the virtual clock
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(attempts).toBe(24)
    if (responseKind === 'compatible') expect(Result.isSuccess(outcome)).toBe(true)
    else
      expect(outcome).toMatchObject({
        _tag: 'Failure',
        failure: {
          message:
            responseKind === 'legacy'
              ? `BaynDailySleeves schedule could not be armed after 24 attempts: HTTP 200: expected schedule acknowledgement from ${sourceRevision}`
              : 'BaynDailySleeves schedule could not be armed after 24 attempts: HTTP 503: ',
        },
      })
  },
  7_000,
)

describe('versioned schedule bootstrap', () => {
  const noWork = async (): Promise<never> => {
    throw new Error('Bootstrap attempted trading or planning work')
  }
  const ops = { plan: noWork, verifyWindow: noWork, submitOrder: noWork, observeExecution: noWork }
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision,
    runCore: noWork,
    canary: ops,
    v3: ops,
    runScorecard: noWork,
  })

  test('retries old HTTP 200 and malformed acknowledgements until registered recovery code responds', async () => {
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'))
    const incompatible = [
      Response.json({ ...bootstrapAcknowledgement, sourceRevision: 'b'.repeat(40) }),
      Response.json({ ...bootstrapAcknowledgement, sourceRevision: undefined }),
      new Response('not-json'),
      Response.json({
        ...bootstrapAcknowledgement,
        sourceRevision: undefined,
        protocol: 'bayn.daily-sleeves-bootstrap.v2',
      }),
      Response.json({ ...bootstrapAcknowledgement, scheduledFor: 'not-a-timestamp' }),
    ]
    let attempts = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* bootstrapSchedule('http://ingress.test', sourceRevision, async (_url, init) => {
          expect(new Headers(init.headers).has('idempotency-key')).toBe(false)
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
      expect.objectContaining({ method: 'runScheduled' }),
      expect.objectContaining({ method: 'ensurePaperObservations', key: 'macro-canary' }),
      expect.objectContaining({ method: 'ensurePaperObservations', key: 'macro-core' }),
      expect.objectContaining({ service: 'BaynIntradayShadow', method: 'ensureScheduled', key: 'iex', parameter: {} }),
    ])
    expect(attempts).toBe(incompatible.length + 1)
  })

  test.each(['restore', 'owner-send'] as const)('withholds acknowledgement when %s fails', async (failure) => {
    const { ctx } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'))
    const failing = {
      ...ctx,
      get: async <T>(name: string) => {
        if (failure === 'restore' && name === 'latestCanary') throw new Error('Recovery failed')
        return ctx.get<T>(name)
      },
      genericSend: (call: unknown) => {
        if (
          failure === 'owner-send' &&
          typeof call === 'object' &&
          call !== null &&
          'key' in call &&
          call.key === 'macro-core'
        )
          throw new Error('Recovery failed')
        ctx.genericSend(call)
      },
    }
    expect(handlers.ensureScheduled(failing as unknown as restate.ObjectContext)).rejects.toThrow('Recovery failed')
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
      sourceRevision,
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

  test('rejects malformed callback and archive inputs before any state change or broker read', async () => {
    const { ctx, state, sends, binding } = fixture()
    let reads = 0
    const handlers = makeBaynDailySleevesHandlers(
      runtimeWith(async (input) => {
        reads++
        return unusedObservation(input)
      }),
    )
    const input = { sleeve: 'canary', planSha256: binding.planSha256, observationIndex: 0 }
    const original = new Map(state)
    for (const malformed of [null, {}, { ...input, sleeve: 'wrong' }, { ...input, planSha256: 'bad' }]) {
      expect(
        await handlers.observePaper(
          ctx as unknown as restate.ObjectContext,
          malformed as Parameters<typeof handlers.observePaper>[1],
        ),
      ).toMatchObject({ skipped: true })
      expect(
        await handlers.paperExecution(
          ctx as unknown as restate.ObjectSharedContext,
          malformed as Parameters<typeof handlers.paperExecution>[1],
        ),
      ).toBeNull()
    }
    for (const index of [-1, 3, 0.5, '0', null]) {
      expect(
        await handlers.observePaper(
          ctx as unknown as restate.ObjectContext,
          { ...input, observationIndex: index } as Parameters<typeof handlers.observePaper>[1],
        ),
      ).toMatchObject({ skipped: true })
    }
    expect(reads).toBe(0)
    expect(sends).toHaveLength(0)
    expect(state).toEqual(original)
  })

  test('bounds unresolved broker reads to three corroborated observation times and preserves final unknown status', async () => {
    const { ctx, binding, sends, setNow } = fixture()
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
      setNow(Date.parse(binding.observationTimes[i]))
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
    const { ctx, sends, routeCalls } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'), {
      latestCanary: {
        ok: true,
        phase: 'completed',
        ranAt: receipt.timestamp,
        receipt,
        journal: [{ planSha256: hash.success, outcome: 'dispatching', at: receipt.timestamp, request }],
      },
    })
    const handlers = makeBaynDailySleevesHandlers(runtimeWith(unusedObservation))
    routeCalls(async () => null)
    expect((await handlers.status(ctx as unknown as restate.ObjectSharedContext)).latestCanary).toMatchObject({
      ok: false,
      phase: 'submitted',
    })
    await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(
      sends.filter(
        (send) => typeof send === 'object' && send !== null && 'method' in send && send.method === 'observePaper',
      ),
    ).toHaveLength(1)
    expect(sends[1]).toMatchObject({
      method: 'observePaper',
      delay: 1_000,
      parameter: { sleeve: 'canary', planSha256: hash.success, observationIndex: 0 },
    })
    const status = await handlers.status(ctx as unknown as restate.ObjectSharedContext)
    expect(status.latestCanary?.receipt).toEqual(receipt)
    expect(status.latestCanaryExecution?.binding.accountId).toBe(snapshot.account.id)
  })

  test('restores an orphaned IOC opening owner without a daily plan and preserves its exact archive across restarts', async () => {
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
      timestamp: '2026-11-30T14:30:02.000Z',
    }
    const owner = createMockContext(
      Date.parse('2026-11-30T14:40:00.000Z'),
      {
        openingReceipt: {
          executionDate: mockWindow.executionDate,
          planSha256: hash.success,
          record: {
            ok: true,
            phase: 'completed',
            ranAt: receipt.timestamp,
            receipt,
            journal: [{ planSha256: hash.success, outcome: 'dispatching', at: receipt.timestamp, request }],
          },
        },
      },
      'macro-canary',
    )
    const daily = createMockContext(Date.parse('2026-11-30T14:40:00.000Z'))
    const other = createMockContext(Date.parse('2026-11-30T14:40:00.000Z'), {}, 'macro-core')
    let reads = 0
    const handlers = makeBaynDailySleevesHandlers(
      runtimeWith(async (binding) => {
        reads++
        return {
          ...unresolvedPaperExecution(binding, binding.observationTimes[0], 'No fill'),
          state: PaperExecutionState.Incomplete,
          filledOrders: 0,
          outstandingOrders: 0,
        }
      }),
    )
    daily.routeCalls(async ({ key, method, parameter }) => {
      if (method !== 'paperExecution') throw new Error('Unexpected cross-object read')
      const target = key === 'macro-canary' ? owner : other
      return handlers.paperExecution(target.ctx as unknown as restate.ObjectSharedContext, parameter)
    })
    await handlers.ensureScheduled(daily.ctx as unknown as restate.ObjectContext)
    expect(daily.sends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'ensurePaperObservations', key: 'macro-canary' }),
        expect.objectContaining({ method: 'ensurePaperObservations', key: 'macro-core' }),
      ]),
    )
    await handlers.ensurePaperObservations(owner.ctx as unknown as restate.ObjectContext)
    await handlers.ensurePaperObservations(owner.ctx as unknown as restate.ObjectContext)
    expect(owner.sends).toHaveLength(1)
    expect(owner.sends[0]).toMatchObject({
      method: 'observePaper',
      key: 'macro-canary',
      parameter: { sleeve: 'canary', planSha256: hash.success },
    })
    const input = { sleeve: 'canary' as const, planSha256: hash.success, observationIndex: 0 }
    expect(await handlers.paperExecution(daily.ctx as unknown as restate.ObjectSharedContext, input)).toMatchObject({
      binding: { orders: [request] },
      lastObservationIndex: -1,
    })
    await handlers.observePaper(other.ctx as unknown as restate.ObjectContext, input)
    await handlers.observePaper(owner.ctx as unknown as restate.ObjectContext, { ...input, sleeve: 'v3' })
    await handlers.observePaper(owner.ctx as unknown as restate.ObjectContext, { ...input, planSha256: '0'.repeat(64) })
    expect(reads).toBe(0)
    await handlers.observePaper(owner.ctx as unknown as restate.ObjectContext, input)
    expect(reads).toBe(1)
    const archive = await handlers.paperExecution(daily.ctx as unknown as restate.ObjectSharedContext, input)
    expect(archive).toMatchObject({
      final: true,
      lastObservationIndex: 0,
      binding: { orders: [request] },
      observation: { state: 'incomplete', filledOrders: 0 },
    })
    expect(owner.state.get('openingReceipt')).toMatchObject({
      record: { phase: 'incomplete', execution: { state: 'incomplete' } },
    })
    await handlers.ensurePaperObservations(owner.ctx as unknown as restate.ObjectContext)
    await handlers.observePaper(owner.ctx as unknown as restate.ObjectContext, input)
    expect(owner.sends).toHaveLength(1)
    expect(reads).toBe(1)
    expect(await handlers.paperExecution(daily.ctx as unknown as restate.ObjectSharedContext, input)).toEqual(archive)
  })
})
