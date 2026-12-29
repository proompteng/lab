import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, test } from 'bun:test'
import { Effect, Fiber, Result } from 'effect'
import { HttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import { makeIntradayShadow } from './intraday-shadow/runtime'
import { scorePaperDay, type DailyReceipts, type IntradayResult } from './paper-results'
import { decodeAuditInput, type AuditSession } from '@/tools/reports/live-profitability/evidence'
import { reentryPolicy } from './reentry'
import { pressurePolicy, pricePressure } from './pressure'
import { makeV4Shadow, v4ShadowPolicy, type V4ShadowDay } from './v4-shadow'
import { buildXenonShadowDay, xenonShadowPolicy } from './xenon-shadow'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { bootstrapSchedule } from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves-server'
import {
  makeBaynDailySleeves,
  makeBaynDailySleevesHandlers,
  nextWeekdayEveningRunMs,
  type DailySleevesRuntime,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'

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
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      readOpeningHistory: async () => null,
      runScorecard,
    })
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
    expect(reads).toEqual([{ sessionDate }])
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

  test('settles v4Shadow day alongside scorecard, isolates corrupted tracks, and exposes v4ShadowResult', async () => {
    const baseIntraday = emptyDay(sessionDate, due)
    const emptyFeed = {
      proposedLegs: 6,
      filledLegs: 6,
      closedLegs: 6,
      unresolvedExits: 0,
      collarMisses: 0,
      missingQuotes: 0,
      fillRateBps: 10_000,
      turnoverMicros: '180000000000',
      grossPnlMicros: '125000000',
      spreadCostMicros: '15000000',
      feesMicros: '2500000',
      netPnlMicros: '122500000',
      displayedNetPnlMicros: '122500000',
      stressed1bpNetMicros: '113500000',
      stressed2bpNetMicros: '104500000',
      stressed5bpNetMicros: '77500000',
    }
    const primarySummary = {
      variantId: 'v4-baseline',
      kind: 'production-v4' as const,
      iex: emptyFeed,
      sip: emptyFeed,
      sipUncapped: emptyFeed,
      bySleeve: [
        { sleeve: 'NOISE_AREA_TREND' as const, iex: emptyFeed, sip: emptyFeed, sipUncapped: emptyFeed },
        { sleeve: 'MIDDAY_REVERSION' as const, iex: emptyFeed, sip: emptyFeed, sipUncapped: emptyFeed },
      ],
    }
    const validV4Day: V4ShadowDay = {
      date: sessionDate,
      accountHash: 'a'.repeat(64),
      controlCohort: jevPrograms.JEV_V50.cohort,
      controlProtocol: jevPrograms.JEV_V50.strategyProtocol,
      open: '2026-12-14T14:30:00.000Z',
      nextOpen: '2026-12-15T14:30:00.000Z',
      policy: v4ShadowPolicy.hash,
      baselineHash: 'b'.repeat(64),
      evidenceHash: 'c'.repeat(64),
      controlNetMicros: '0',
      iexDeltaVsControlMicros: '122500000',
      sipDeltaVsControlMicros: '122500000',
      primaryVariantId: 'v4-baseline',
      primary: primarySummary,
      variants: [primarySummary],
    }
    const { ctx, handlers, refresh, state, setNow } = start(async () => ({
      ...first,
      ranAt: due,
      intraday: baseIntraday,
      v4ShadowDay: validV4Day,
    }))
    await handlers.ensureScheduled(ctx)
    setNow(Date.parse(due))
    expect((await refresh()).error).toBeNull()
    const status = await handlers.status(ctx)
    expect(status.v4Shadow).toBeDefined()
    expect(status.v4Shadow !== null && 'rolling' in status.v4Shadow ? status.v4Shadow.rolling.sipNetMicros : null).toBe(
      '122500000',
    )
    const persisted = await handlers.v4ShadowResult(ctx, { session: sessionDate })
    expect(persisted).toEqual(status.v4Shadow)
    expect(state.has('v4Shadow:' + v4ShadowPolicy.hash)).toBe(true)

    // Corrupted v4Shadow track must isolate failure and still settle scorecard
    const badHarness = start(async () => ({
      ...first,
      ranAt: due,
      intraday: baseIntraday,
      v4ShadowDay: validV4Day,
    }))
    await badHarness.handlers.ensureScheduled(badHarness.ctx)
    badHarness.state.set('v4Shadow:' + v4ShadowPolicy.hash, { corrupted: true })
    badHarness.setNow(Date.parse(due))
    expect((await badHarness.refresh()).error).toBeNull()
    expect((await badHarness.handlers.status(badHarness.ctx)).v4Shadow).toEqual({
      mode: 'shadow',
      session: sessionDate,
      blocked: 'evidence',
    })
  })

  test('stores xenonShadowDay on evening run, settles rolling xenonShadow on refresh, and isolates corrupted tracks', async () => {
    const baseIntraday = {
      ...emptyDay(sessionDate, due),
      evidence: { ...emptyDay(sessionDate, due).evidence, openingEquityMicros: '100000000000' },
      overnightCash: { reconciledAt: due, cashMicros: '100000000000' },
    }
    const xenonShadowDay = buildXenonShadowDay({
      nextOpen: '2026-12-15T14:30:00.000Z',
      strategyProtocol: jevPrograms.JEV_V59.strategyProtocol,
      accountId: '11111111-1234-4234-8123-000000000001',
      analyzed: {
        date: sessionDate,
        asOf: due,
        calendar: { openAt: `${sessionDate}T14:30:00.000Z`, closeAt: `${sessionDate}T21:00:00.000Z` },
        verdict: 'INSUFFICIENT_EVIDENCE',
        metrics: {
          fills: 0,
          realizedMicros: '0',
          eodUnrealizedMicros: '0',
          directFeesMicros: '0',
          unallocatedPostedFeesMicros: '0',
          netRealizedMicros: '0',
          tradedNotionalMicros: '0',
          annualizedTurnoverContribution: 0,
          entries: 0,
          entryFillRate: null,
          entryFullFillRate: null,
          collarMissRate: null,
          entryVsSignal: { samples: 0, meanBps: null, medianBps: null },
          entryVsReference: { samples: 0, meanBps: null, medianBps: null },
          entryVsLimit: { samples: 0, meanBps: null, medianBps: null },
          protectiveStops: 0,
          observedStopCrosses: 0,
          stopLimitFillRate: null,
          gapThroughIncidents: 0,
          timedExitBreaches: 0,
          regularCloseBreaches: 0,
          nonFlatEodPositions: 0,
          roundTrip: { samples: 0, meanBps: null, medianBps: null },
          unmeasuredRoundTrips: 0,
        },
        extraCostSensitivity: { breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null },
        sipFillSensitivity: {
          coveredFills: 0,
          coveredTradedNotionalMicros: '0',
          overdrawnQuoteSides: 0,
          outsideRecordedLimitFills: 0,
          excessNotionalMicros: null,
          touchSlippageMicros: null,
          repricedNetRealizedMicros: null,
        },
        decisionPriceSensitivity: {
          coveredFills: 0,
          coveredTradedNotionalMicros: '0',
          referenceSlippageMicros: null,
          repricedNetRealizedMicros: null,
        },
        bySleeve: [],
        bySymbol: [],
        slippageGate: {
          cohort: 'B0 (QQQ+SMH 1.4x)',
          unmatchedFilledEntries: 0,
          samples: 0,
          meanBps: null,
          medianBps: null,
          roundTripBps: [],
          unmeasuredRoundTrips: 0,
          promotionBps: 2.5,
          promotion: 'INSUFFICIENT_EVIDENCE',
          fullPeriodBreakevenBps: 11.2,
          fullPeriodBreakeven: 'INSUFFICIENT_EVIDENCE',
          recentBreakevenBps: 15.6,
          recentBreakeven: 'INSUFFICIENT_EVIDENCE',
        },
        marketDrift: [],
        alerts: [],
        controller: {
          passes: 1,
          window: null,
          noAdmissibleCut: 0,
          closeMarketDataUnavailable: 0,
          closeWindowExpired: 0,
        },
        timedExitBreaches: [],
        regularCloseBreaches: [],
        eodNonFlat: [],
        postCloseOrderIds: [],
        postCloseFillIds: [],
        evidence: baseIntraday.evidence,
        positions: [],
        entries: [],
        protectiveStops: [],
      },
      parity: { status: 'unavailable', reason: 'bars:config' },
      shadowComparison: null,
    })

    const { ctx, handlers, refresh, state, setNow } = start(async () => ({
      ...first,
      ranAt: due,
      intraday: baseIntraday,
      xenonShadowDay,
    }))
    const archivedPolicy = '48e419a13f1cb969c10fd204d1edca86eb67b96e43fd8666143cea91e470dd87'
    const archiveKey = 'xenonShadow:' + archivedPolicy
    const archived = {
      session: '2026-12-11',
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      blocked: 'evidence',
    } as const
    const prior = { policy: archivedPolicy, observations: [{ sessionDate: archived.session }] }
    state.set(archiveKey, prior)
    state.set(archiveKey + ':' + archived.session, archived)
    state.set('xenonShadowDay:' + archived.session, { sessionDate: archived.session, policy: archivedPolicy })
    state.set('latestXenonShadow', archived)
    expect((await handlers.status(ctx)).xenonShadow).toBeNull()
    await handlers.ensureScheduled(ctx)
    setNow(Date.parse(due))
    expect((await refresh()).error).toBeNull()
    expect(await handlers.xenonShadowDayResult(ctx, { session: sessionDate })).toEqual(xenonShadowDay)
    expect(await handlers.xenonShadowDayResult(ctx, { session: 'bad-date' })).toBeNull()
    const status = await handlers.status(ctx)
    expect(status.xenonShadow).toMatchObject({
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      session: sessionDate,
      sessionsObserved: 1,
      dayShadowSession: { status: 'blocked' },
      compounding: { status: 'blocked', sessions: 0, latestSnapshot: null },
    })
    expect(await handlers.xenonShadowResult(ctx, { session: sessionDate })).toEqual(status.xenonShadow)
    expect(state.has('xenonShadow:' + xenonShadowDay.policy)).toBe(true)

    expect(state.get(archiveKey)).toEqual(prior)
    expect(await handlers.xenonShadowResult(ctx, { session: archived.session })).toEqual(archived)
    expect(status.xenonShadow).toMatchObject({
      v59PairedSummary: { totalSessions: 1, pairedMeasuredSessions: 0, partialOrIncompleteSessions: 1 },
    })

    // A retry may still settle. Only the exhausted attempt blocks the dated result and leaves the raw day intact.
    const failed = start(async () => ({ ok: false, ranAt: due, error: 'standby unavailable' }))
    failed.state.set('xenonShadowDay:' + sessionDate, xenonShadowDay)
    await failed.handlers.ensureScheduled(failed.ctx)
    failed.setNow(Date.parse(due))
    await failed.refresh()
    expect(await failed.handlers.xenonShadowResult(failed.ctx, { session: sessionDate })).toBeNull()
    const retry = '2026-12-15T11:50:00.000Z'
    failed.setNow(Date.parse(retry))
    await failed.handlers.refreshScorecard(failed.ctx, { scheduledFor: retry })
    const blocked = await failed.handlers.xenonShadowResult(failed.ctx, { session: sessionDate })
    expect(blocked).toEqual({
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      session: sessionDate,
      blocked: 'settlement',
    })
    expect((await failed.handlers.status(failed.ctx)).xenonShadow).toEqual(blocked)
    expect(await failed.handlers.xenonShadowDayResult(failed.ctx, { session: sessionDate })).toEqual(xenonShadowDay)
    expect(failed.state.has('xenonShadow:' + xenonShadowDay.policy)).toBe(false)

    // Corrupted xenonShadow track must isolate failure without breaking scorecard settlement.
    const badHarness = start(async () => ({
      ...first,
      ranAt: due,
      intraday: baseIntraday,
      xenonShadowDay,
    }))
    await badHarness.handlers.ensureScheduled(badHarness.ctx)
    badHarness.state.set('xenonShadow:' + xenonShadowDay.policy, { corrupted: true })
    badHarness.setNow(Date.parse(due))
    expect((await badHarness.refresh()).error).toBeNull()
    expect((await badHarness.handlers.status(badHarness.ctx)).xenonShadow).toEqual({
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      session: sessionDate,
      blocked: 'evidence',
    })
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

  test('one weekend recovery settles a failed Friday refresh without resubmitting any orders', async () => {
    const friday = '2026-12-19T01:20:00.000Z'
    const finished = '2026-12-19T01:20:50.251Z'
    const weekend = '2026-12-19T22:30:00.000Z'
    const { ctx, handlers, state, sends, setNow, runCalls } = start(async ({ sessionDate }) => {
      expect(sessionDate).toBe('2026-12-18')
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
    const settled = {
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
    // Manual operator runSession on the same evening (20:30 EST = 2026-12-15T01:30:00Z, trading date 2026-12-14)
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
    throw new Error('Bootstrap attempted trading or planning work')
  }
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision,
    readOpeningHistory: noWork,
    runScorecard: noWork,
  })

  test('retries old HTTP 200 and malformed acknowledgements until registered recovery code responds', async () => {
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'))
    const observedKeys = new Set<string>()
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
          const key = new Headers(init.headers).get('idempotency-key')
          if (key === null || key.length === 0) throw new Error('Missing schedule bootstrap key')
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
      expect.objectContaining({ method: 'runScheduled' }),
      expect.objectContaining({ service: 'BaynIntradayShadow', method: 'ensureScheduled', key: 'iex', parameter: {} }),
      expect.objectContaining({ service: 'BaynV4Shadow', method: 'ensureScheduled', key: 'iex', parameter: {} }),
    ])
    expect(attempts).toBe(incompatible.length + 1)
  })

  test('withholds acknowledgement when shadow ensureScheduled fails', async () => {
    const { ctx } = createMockContext(Date.parse('2026-11-30T23:30:00.000Z'))
    const failing = {
      ...ctx,
      genericSend: (call: unknown) => {
        if (typeof call === 'object' && call !== null && 'service' in call && call.service === 'BaynIntradayShadow')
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

test('opening capture arms independently on rollout, isolates failure and passes it to the evening receipt', async () => {
  const scheduledFor = '2026-12-22T14:15:00.000Z'
  const evening = '2026-12-23T01:20:00.000Z'
  const mock = createMockContext(Date.parse(scheduledFor) - 60_000, { nextScheduledFor: evening })
  const ctx = mock.ctx as unknown as restate.ObjectContext
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision,
    readOpeningHistory: async () => {
      throw new Error('no market data')
    },
    runScorecard: async (receipts) => {
      expect(receipts.openingCapture).toMatchObject({ sessionDate: '2026-12-22', status: 'READ_FAILED' })
      return { ok: true, ranAt: evening }
    },
  })
  await handlers.ensureScheduled(ctx)
  await handlers.ensureScheduled(ctx)
  expect(mock.sends.filter((s) => (s as { method: string }).method === 'captureOpeningHistory')).toEqual([
    expect.objectContaining({ parameter: { scheduledFor }, delay: 60_000 }),
  ])
  mock.setNow(Date.parse(scheduledFor))
  await handlers.captureOpeningHistory(ctx, { scheduledFor })
  await handlers.captureOpeningHistory(ctx, { scheduledFor })
  expect(mock.runCalls).toHaveLength(1)
  expect((await handlers.status(ctx)).openingCapture).toMatchObject({ status: 'READ_FAILED' })
  mock.setNow(Date.parse(evening))
  expect((await handlers.runScheduled(ctx, { scheduledFor: evening })).skipped).toBe(false)
  expect((await handlers.status(ctx)).latestScorecard?.ok).toBe(true)
})

test('opening capture refuses a delayed invocation at or after 09:30 ET', async () => {
  const scheduledFor = '2026-07-06T13:15:00.000Z'
  const mock = createMockContext(Date.parse(scheduledFor) - 60_000)
  const ctx = mock.ctx as unknown as restate.ObjectContext
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision,
    readOpeningHistory: async () => {
      throw new Error('no post-open reads')
    },
    runScorecard: async () => {
      throw new Error('unexpected scorecard')
    },
  })
  await handlers.ensureScheduled(ctx)
  mock.setNow(Date.parse('2026-07-06T13:30:00.000Z'))
  await handlers.captureOpeningHistory(ctx, { scheduledFor })
  expect(mock.runCalls).toHaveLength(0)
  expect((await handlers.status(ctx)).openingCapture).toMatchObject({ status: 'LATE' })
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

describe('reporting worker recovery guards', () => {
  test('slightly-early runScheduled sleeps to due time, advances next weekday and arms refresh; far-early skips', async () => {
    const tuesdayRun = '2026-12-16T01:20:00.000Z' // Tue 2026-12-15 20:20 EST
    const wednesdayRun = '2026-12-17T01:20:00.000Z' // Wed 2026-12-16 20:20 EST
    const farEarly = createMockContext(Date.parse(tuesdayRun) - 120_000)
    const farHandlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      readOpeningHistory: async () => null,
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
      readOpeningHistory: async () => null,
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
      readOpeningHistory: async () => null,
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

    // Multi-day backlog arriving at or after the next weekday 20:20 NY run is also skipped.
    const backlog = createMockContext(Date.parse(wednesdayRun))
    const backlogRes = await handlers.runScheduled(backlog.ctx as unknown as restate.ObjectContext, {
      scheduledFor: tuesdayRun,
    })
    expect(backlogRes.skipped).toBe(true)
    expect(backlog.runCalls).toHaveLength(0)
    expect(backlog.state.has('latestScorecard')).toBe(false)
  })

  test('slightly-early refreshScorecard sleeps to dueAt and settles without stranding shadow tracks', async () => {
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
      readOpeningHistory: async () => null,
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

  test('ensureScheduled keys shadow fan-out sends and captureOpeningHistory rejects far-early calls', async () => {
    const scheduledFor = '2026-12-22T14:15:00.000Z'
    const mock = createMockContext(Date.parse(scheduledFor) - 3_600_000)
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      readOpeningHistory: async () => null,
      runScorecard: async () => ({ ok: true, ranAt: scheduledFor }),
    })
    await handlers.ensureScheduled(mock.ctx as unknown as restate.ObjectContext)
    expect(mock.sends).toContainEqual(
      expect.objectContaining({
        service: 'BaynIntradayShadow',
        method: 'ensureScheduled',
        key: 'iex',
        idempotencyKey: 'ensure-scheduled-BaynIntradayShadow-iex',
      }),
    )
    expect(mock.sends).toContainEqual(
      expect.objectContaining({
        service: 'BaynV4Shadow',
        method: 'ensureScheduled',
        key: 'iex',
        idempotencyKey: 'ensure-scheduled-BaynV4Shadow-iex',
      }),
    )
    await handlers.captureOpeningHistory(mock.ctx as unknown as restate.ObjectContext, { scheduledFor })
    expect(mock.sleeps).toEqual([])
    expect(mock.runCalls).toHaveLength(0)
    expect(mock.state.has('opening:2026-12-22')).toBe(false)
  })

  test('Restate discovery manifest declares zero completion retention on all three ensureScheduled handlers', async () => {
    const unused = async (): Promise<never> => {
      throw new Error('Unexpected handler invocation during discovery')
    }
    const dailySleeves = makeBaynDailySleeves({
      sourceRevision,
      readOpeningHistory: unused,
      runScorecard: unused,
    })
    const intradayShadow = makeIntradayShadow({
      revision: sourceRevision,
      calendar: unused,
      closes: unused,
      bars: unused,
      audit: unused,
      indications: unused,
      quotes: unused,
    })
    const v4Shadow = makeV4Shadow({
      revision: sourceRevision,
      calendar: unused,
      dailyOhlc: unused,
      noiseHistory: unused,
      bars: unused,
      shortableAssets: unused,
      indications: unused,
      quotes: unused,
      audit: unused,
    })
    const server = createServer(restate.createEndpointHandler({ services: [dailySleeves, intradayShadow, v4Shadow] }))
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
      for (const name of ['BaynDailySleeves', 'BaynIntradayShadow', 'BaynV4Shadow']) {
        const service = manifest.services.find((s) => s.name === name)
        expect(service).toBeDefined()
        expect(service?.handlers.find((h) => h.name === 'ensureScheduled')).toMatchObject({
          name: 'ensureScheduled',
          ty: 'EXCLUSIVE',
          idempotencyRetention: 0,
          journalRetention: 0,
        })
      }
    } finally {
      client.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('late Friday runScheduled cannot overwrite Monday manual runSession, while same-session evening rerun and settlement still proceed', async () => {
    const monManualAt = '2026-12-21T17:00:00.000Z' // Mon Dec 21 12:00 EST
    const monScheduledArrival = '2026-12-21T17:01:00.000Z' // Mon Dec 21 12:01 EST
    const friSlot = '2026-12-19T01:20:00.000Z' // Fri Dec 18 20:20 EST
    const monSlot = '2026-12-22T01:20:00.000Z' // Mon Dec 21 20:20 EST
    const tueRefreshDue = '2026-12-22T10:20:00.000Z' // Tue Dec 22 05:20 EST
    const makeCard = (date: IntradayResult['date'], ranAt: string, netMicros: string) => ({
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
      readOpeningHistory: async () => null,
      runScorecard: async ({ sessionDate }) => {
        call += 1
        if (call === 1) return makeCard(sessionDate as IntradayResult['date'], monManualAt, '1000000')
        if (call === 2) return makeCard(sessionDate as IntradayResult['date'], monSlot, '2000000')
        return makeCard(sessionDate as IntradayResult['date'], tueRefreshDue, '2000000')
      },
    })

    await handlers.runSession(ctx)
    const manualCard = mock.state.get('latestScorecard')
    expect(mock.state.get('latestScorecardSessionDate')).toBe('2026-12-21')

    // Late Friday scheduled delivery arriving Monday 12:01 ET must skip.
    mock.setNow(Date.parse(monScheduledArrival))
    const stale = await handlers.runScheduled(ctx, { scheduledFor: friSlot })
    expect(stale.skipped).toBe(true)
    expect(mock.runCalls).toHaveLength(1)
    expect(mock.state.get('latestScorecard')).toEqual(manualCard)
    expect(mock.state.get('lastRunAt')).toBe(monManualAt)
    expect(mock.state.has('lastScheduledRun')).toBe(false)
    expect(mock.state.get('nextScheduledFor')).toBe(monSlot)

    // Same-session Monday 20:20 ET scheduled run must still run and arm overnight refresh.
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

    // Overnight settlement for the same Monday session must still settle.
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
      readOpeningHistory: async () => null,
      runScorecard: async () => {
        throw new Error('stale runScheduled must not execute')
      },
    })

    // A manual report has run, but there is no scheduled receipt yet.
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

    // A failed manual report still owns its run date.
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
    const monSlot = '2026-12-15T01:20:00.000Z' // Mon Dec 14 20:20 EST
    const monLastRun = '2026-12-15T01:20:20.000Z'
    const tueManualAt = '2026-12-15T07:00:00.000Z' // Tue Dec 15 02:00 EST
    const tueEnsureAt = '2026-12-15T08:00:00.000Z' // Tue Dec 15 03:00 EST
    const refreshDue = '2026-12-15T10:20:00.000Z' // Tue Dec 15 05:20 EST
    const tueCard = {
      ok: true,
      ranAt: tueManualAt,
      scorecard: {
        schemaVersion: 'bayn.multi-horizon-scorecard.v1',
        sessions: [{ date: '2026-12-15', netMicros: '2000000' }],
      },
      intraday: { ...emptyDay('2026-12-15', tueManualAt), netRealizedMicros: '2000000' },
    }

    // Case A: ensureScheduled does not arm a Monday refresh after a manual Tuesday runSession.
    const armMock = createMockContext(Date.parse(tueManualAt), {
      lastScheduledRun: monSlot,
      lastRunAt: monLastRun,
      latestScorecard: { ok: true, ranAt: monLastRun, intraday: emptyDay('2026-12-14', monLastRun) },
    })
    const armHandlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      readOpeningHistory: async () => null,
      runScorecard: async () => tueCard,
    })
    await armHandlers.runSession(armMock.ctx as unknown as restate.ObjectContext)
    armMock.setNow(Date.parse(tueEnsureAt))
    await armHandlers.ensureScheduled(armMock.ctx as unknown as restate.ObjectContext)
    expect(armMock.state.has('scorecardRefresh')).toBe(false)
    expect(armMock.sends.filter((s) => (s as { method: string }).method === 'refreshScorecard')).toHaveLength(0)

    // Case B: pending Monday refreshScorecard skips when latestScorecard already holds Tuesday.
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
      readOpeningHistory: async () => null,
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
    const thuSlot = '2026-12-18T01:20:00.000Z' // Thu Dec 17 20:20 EST
    const friSlot = '2026-12-19T01:20:00.000Z' // Fri Dec 18 20:20 EST
    const monArrival = '2026-12-21T17:01:00.000Z' // Mon Dec 21 12:01 EST
    const monSlot = '2026-12-22T01:20:00.000Z' // Mon Dec 21 20:20 EST
    const friCard = {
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
      readOpeningHistory: async () => null,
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

describe('closed weekday reporting', () => {
  const date = '2026-12-25'
  const opening = '2026-12-25T14:15:00.000Z'
  const evening = '2026-12-26T01:20:00.000Z'
  const due = '2026-12-26T10:20:00.000Z'
  const midnight = '2026-12-26T05:00:00.000Z'
  const gap = {
    status: 'CLOSED',
    previousSession: '2026-12-24',
    nextSession: '2026-12-28',
    calendarHash: 'b'.repeat(64),
  } as const
  const capture = { sessionDate: date, sourceRevision, ...gap }
  const reconciliation = {
    at: '2026-12-26T04:59:58.000Z',
    positionsAt: '2026-12-26T04:59:56.000Z',
    exact: true,
    coversActivity: true,
    positionCount: 0,
    positions: [],
  }
  const day = Result.getOrThrow(
    decodeAuditInput({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [
        {
          date,
          dayStartAt: '2026-12-25T05:00:00.000Z',
          asOf: midnight,
          calendar: null,
          expectedSession: null,
          openingEquityMicros: '93007010000',
          openingPositions: [],
          positionMarks: [],
          reconciliation,
          entries: [],
          orders: [],
          fills: [],
          controller: [],
          market: { bars: [], quotes: [] },
          postedFeeDebitMicros: '0',
          pendingFees: 0,
          missingFillEvents: 0,
          unverifiedDecisions: 0,
        },
      ],
    }),
  ).sessions[0]!
  const score = (
    receipts: DailyReceipts,
    changes: Partial<AuditSession> = {},
    debit: string | null = '1730000',
    cash: string | null = '93005280000',
  ) =>
    Effect.runPromise(
      scorePaperDay(receipts, {
        input: { schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [{ ...day, ...changes }] },
        executionQuality: {
          windowSessions: 30,
          fillSlippage: [],
          orderChurn: [],
          postedFees: [],
          windowFilledIntents: { overall: 0, byStrategySymbol: [] },
        },
        overnightCash: cash === null ? null : { reconciledAt: '2026-12-26T10:19:59.000Z', cashMicros: cash },
        clocks: undefined,
        daily: { intradayAccountId: '11111111-1234-4234-8123-000000000001', date, strategyProtocol: null },
        ...(debit === null ? {} : { closedDayFees: debit }),
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected market request')),
        ),
      ),
    )

  test('the scheduled refresh reconciles prior fees once without settling shadows or qualifying a trading day', async () => {
    const prior = { sessionDate: '2026-12-24' }
    const priorDay = emptyDay('2026-12-24', '2026-12-25T01:20:00.000Z')
    const mock = createMockContext(Date.parse(opening), {
      openingDueAt: opening,
      ['latestXenonShadow:' + xenonShadowPolicy.version]: prior,
      latestPressure: prior,
      latestReentry: prior,
      latestV4Shadow: prior,
      'intraday:2026-12-24': priorDay,
    })
    const ctx = mock.ctx as unknown as restate.ObjectContext
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      readOpeningHistory: async () => gap,
      runScorecard: async (receipts) => {
        const overnight = mock.state.has('scorecardRefresh')
        const scored = overnight
          ? await score(receipts)
          : await score(receipts, { asOf: evening, reconciliation: null }, null, null)
        return { ok: true, ranAt: overnight ? due : evening, ...scored }
      },
    })
    await handlers.captureOpeningHistory(ctx, { scheduledFor: opening })
    expect(mock.state.get('opening:' + date)).toEqual(capture)
    mock.setNow(Date.parse(evening))
    await handlers.runScheduled(ctx, { scheduledFor: evening })
    expect(mock.state.get('scorecardRefresh')).toMatchObject({ dueAt: due, completedAt: null })
    expect(mock.state.get('nextScheduledFor')).toBe('2026-12-29T01:20:00.000Z')
    mock.setNow(Date.parse(due))
    expect(await handlers.refreshScorecard(ctx, { scheduledFor: due })).toEqual({
      skipped: false,
      sessionDate: date,
      error: null,
      outcome: 'closed_day',
    })
    expect(mock.state.get('scorecardRefresh')).toMatchObject({ outcome: 'closed_day', error: null, completedAt: due })
    expect(await handlers.intradayResult(ctx, { session: date })).toMatchObject({
      date,
      flatToFlat: false,
      evidence: { eodEvidence: false },
      netRealizedMicros: '0',
      unallocatedPostedFeesMicros: '0',
      closedDay: { calendarHash: gap.calendarHash, priorSessionPostedFeeDebitMicros: '1730000' },
    })
    expect(await handlers.refreshScorecard(ctx, { scheduledFor: due })).toEqual({ skipped: true })
    expect(mock.runCalls.map((call) => call.name)).toEqual(['opening-history', 'daily-scorecard', 'refresh-scorecard'])
    expect(await handlers.status(ctx)).toMatchObject({
      latestScorecard: { scorecard: { QUALIFICATION_GATE: Gate.Incomplete, cleanPaperSessions: 0 } },
      reentry: prior,
      pressure: prior,
      v4Shadow: prior,
      xenonShadow: prior,
    })
    expect(await handlers.intradayResult(ctx, { session: '2026-12-24' })).toEqual(priorDay)
    expect(await handlers.intradayResult(ctx, { session: '2026-12-23' })).toBeNull()
    expect(await handlers.xenonShadowDayResult(ctx, { session: date })).toBeNull()
  })

  test('cash equality alone cannot certify a missing or anomalous ledger', async () => {
    const receipts = { sessionDate: date, openingCapture: capture }
    expect((await score(receipts, {}, '0', '93007010000')).intraday.closedDay?.priorSessionPostedFeeDebitMicros).toBe(
      '0',
    )
    for (const changes of [
      { asOf: evening },
      { pendingFees: 1 },
      { postedFeeDebitMicros: '1' },
      { openingEquityMicros: null },
      { unverifiedDecisions: 1 },
      { missingFillEvents: 1 },
      { reconciliation: null },
      { reconciliation: { ...reconciliation, exact: false } },
      { reconciliation: { ...reconciliation, coversActivity: false } },
      { reconciliation: { ...reconciliation, positionsAt: '2026-12-25T15:59:00.000Z' } },
      { reconciliation: { ...reconciliation, positionCount: 1 } },
      {
        expectedSession: {
          date,
          submissionOpenAt: '2026-12-25T14:30:00.000Z',
          firstObservationAt: '2026-12-25T14:31:02.000Z',
          submissionCutoffAt: '2026-12-25T20:55:00.000Z',
        },
      },
    ] satisfies Partial<AuditSession>[])
      expect((await score(receipts, changes)).intraday.closedDay).toBeUndefined()
    expect((await score(receipts, {}, null, '93007010000')).intraday.closedDay).toBeUndefined()
    expect((await score(receipts, {}, '1730000', '93005280001')).intraday.closedDay).toBeUndefined()
    expect((await score({ sessionDate: date })).intraday.closedDay).toBeUndefined()
    expect(
      (await score({ ...receipts, openingCapture: { ...capture, status: 'READ_FAILED' } })).intraday.closedDay,
    ).toBeUndefined()
    expect(
      (await score({ ...receipts, openingCapture: { ...capture, nextSession: '2026-12-29' } })).intraday.closedDay,
    ).toBeUndefined()
  })

  test('a previously journaled CLOSED label without calendar proof keeps the failure and retry', async () => {
    const mock = createMockContext(Date.parse(evening), {
      ['opening:' + date]: { sessionDate: date, sourceRevision, status: 'CLOSED' },
    })
    const ctx = mock.ctx as unknown as restate.ObjectContext
    const handlers = makeBaynDailySleevesHandlers({
      sourceRevision,
      readOpeningHistory: async () => null,
      runScorecard: async (receipts) => ({ ok: true, ranAt: due, ...(await score(receipts)) }),
    })
    await handlers.runScheduled(ctx, { scheduledFor: evening })
    mock.setNow(Date.parse(due))
    expect(await handlers.refreshScorecard(ctx, { scheduledFor: due })).toEqual({
      skipped: false,
      sessionDate: date,
      error: 'Incomplete intraday ledger',
    })
    expect(mock.state.get('scorecardRefresh')).toMatchObject({
      error: 'Incomplete intraday ledger',
      completedAt: null,
      dueAt: '2026-12-26T11:50:00.000Z',
    })
  })
})
