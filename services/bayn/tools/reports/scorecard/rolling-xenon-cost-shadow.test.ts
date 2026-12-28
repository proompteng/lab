import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { xenonEntryFixture } from '@/src/jev/xenon-entry.test-support'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import { jevPrograms, jevProgramForHash, xenonStrategyProtocols } from './jev-cohort'
import {
  rollingXenonQuoteCosts,
  rollingXenonSessionMark,
  readRollingXenonCostShadow,
  scoreRollingXenonSelection,
} from './rolling-xenon-cost-shadow'

const date = '2026-09-04'
const account = 'jev-native-test'
const signalEndMs = Date.parse('2026-09-04T16:16:00Z')
const quote = { eventAt: '2026-09-04T16:16:02.000Z', bidPrice: 100.01, askPrice: 100.03, bidSize: 100, askSize: 200 }
const leg = {
  symbol: 'TSLA',
  side: 'LONG' as const,
  quantityAtoms: 150_000_000_000n,
  signalClose: 100,
  signalEndMs,
  decidedAt: '2026-09-04T16:16:01.200Z',
  pricedAt: quote.eventAt,
  maximumQuoteAgeMs: 10_000,
  quote,
}

const unavailableCosts = {
  entrySpreadBps: null,
  spreadBps: null,
  delayCostBps: null,
  feeBps: null,
  plannedShares: null,
  displayedShares: null,
  depthCoverageRatio: null,
  quoteAgeMs: null,
}

test('uses post-signal fresh quote timing, full spread, adverse drift, depth coverage and dated round trip fees', () => {
  const costs = rollingXenonQuoteCosts(leg, date)
  expect(costs.delayCostBps).toBeCloseTo(2)
  expect(costs.entrySpreadBps).toBeCloseTo(2)
  expect(costs.spreadBps).toBeCloseTo(2)
  expect(costs.feeBps).toBeGreaterThan(0)
  expect(costs.plannedShares).toBe(150)
  expect(costs.displayedShares).toBe(200)
  expect(costs.depthCoverageRatio).toBeCloseTo(200 / 150)
  expect(costs.quoteAgeMs).toBe(0)

  const short = { ...leg, side: 'SHORT' as const, quantityAtoms: 100_000_000_000n }
  expect(rollingXenonQuoteCosts(short, date).delayCostBps).toEqual(0)
  expect(rollingXenonQuoteCosts({ ...short, signalClose: 100.04 }, date).delayCostBps).toBeCloseTo(2)

  // Live 2026-12-24 pattern: resting post-signal quote updated slightly before decidedAt, fresh at pricedAt.
  const resting = {
    ...leg,
    decidedAt: '2026-09-04T16:16:04.008Z',
    pricedAt: '2026-09-04T16:16:04.052Z',
    quote: {
      ...quote,
      eventAt: '2026-09-04T16:16:03.744Z',
      ingestedAt: '2026-09-04T16:16:03.925Z',
    },
  }
  const restingCosts = rollingXenonQuoteCosts(resting, date)
  expect(restingCosts.entrySpreadBps).toBeCloseTo(2)
  expect(restingCosts.spreadBps).toBeCloseTo(2)
  expect(restingCosts.delayCostBps).toBeCloseTo(2)
  expect(restingCosts.feeBps).toBeGreaterThan(0)
  expect(restingCosts.quoteAgeMs).toBeCloseTo(308)

  // Partial displayed depth preserves L1 cost measurements and reports exact coverage ratio.
  const shallowShort = rollingXenonQuoteCosts({ ...leg, side: 'SHORT' as const }, date)
  expect(shallowShort.entrySpreadBps).toBeCloseTo(2)
  expect(shallowShort.spreadBps).toBeCloseTo(2)
  expect(shallowShort.feeBps).toBeGreaterThan(0)
  expect(shallowShort.plannedShares).toBe(150)
  expect(shallowShort.displayedShares).toBe(100)
  expect(shallowShort.depthCoverageRatio).toBeCloseTo(100 / 150)

  // Negative controls: pre-signal, stale, future, inverted/future ingestion, crossed, missing age cap.
  for (const bad of [
    { ...leg, quote: undefined },
    { ...leg, quote: { ...quote, bidPrice: 100.04 } },
    { ...leg, quote: { ...quote, eventAt: '2026-09-04T16:15:59.999999999Z' } },
    { ...leg, quote: { ...quote, eventAt: '2026-09-04T16:16:02.000000001Z' } },
    {
      ...leg,
      decidedAt: '2026-09-04T16:16:02.000Z',
      pricedAt: '2026-09-04T16:16:12.001Z',
      quote: { ...quote, eventAt: '2026-09-04T16:16:02.000Z' },
    },
    {
      ...leg,
      quote: { ...quote, eventAt: '2026-09-04T16:16:01.500Z', ingestedAt: '2026-09-04T16:16:01.499Z' },
    },
    {
      ...leg,
      quote: { ...quote, eventAt: '2026-09-04T16:16:01.500Z', ingestedAt: '2026-09-04T16:16:02.001Z' },
    },
    { ...leg, maximumQuoteAgeMs: null },
    { ...leg, maximumQuoteAgeMs: 0 },
  ]) {
    expect(rollingXenonQuoteCosts(bad, date)).toEqual(unavailableCosts)
  }
})

test('binds each signed 15 minute mark and fresh exit spread to one verified account, session, symbol, cycle and exact observation', () => {
  const { observation } = xenonEntryFixture(true, 180)
  const mark = { payload: observation.payload, hash: observation.contentHash, cycle: observation.payload.cycleId }
  const observedMark = rollingXenonSessionMark(leg, date, account, mark)
  expect(observedMark?.grossBps).toBeCloseTo(20)
  expect(observedMark?.exitSpreadBps).not.toBeNull()
  expect(observedMark?.exitSpreadBps).toBeGreaterThanOrEqual(0)
  expect(
    rollingXenonSessionMark({ ...leg, side: 'SHORT', quantityAtoms: 50_000_000_000n }, date, account, mark)?.grossBps,
  ).toBeCloseTo(-20)
  expect(rollingXenonSessionMark(leg, date, account, { ...mark, hash: '0'.repeat(64) })).toBeUndefined()
  expect(rollingXenonSessionMark(leg, date, 'other', mark)).toBeUndefined()
  expect(rollingXenonSessionMark({ ...leg, signalEndMs: signalEndMs + 60_000 }, date, account, mark)).toBeUndefined()
})

test('retains bar mark but omits exitSpreadBps when 15 minute observation is delayed past one minute', () => {
  // Delayed observation (> 1 minute past mark end) retains the bar mark but drops exitSpreadBps.
  const delayed = xenonEntryFixture(true, 182)
  const delayedMark = {
    payload: delayed.observation.payload,
    hash: delayed.observation.contentHash,
    cycle: delayed.observation.payload.cycleId,
  }
  expect(rollingXenonSessionMark(leg, date, account, delayedMark)).toMatchObject({
    sessionDate: date,
    symbol: 'TSLA',
    exitSpreadBps: null,
  })
})

test('partial displayed depth fails closed while preserving measured L1 costs and wider exit spread lifts hurdle', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    symbol: i === 0 ? 'AMD' : 'NVDA',
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: 20,
    feeBps: 1,
    exitSpreadBps: 1,
  }))
  const shallowLong = { ...leg, quantityAtoms: 250_000_000_000n }
  const shallowPositive = scoreRollingXenonSelection(shallowLong, date, 'hash', history)
  expect(shallowPositive).toMatchObject({
    status: 'INSUFFICIENT_EVIDENCE',
    missing: ['displayedDepth'],
    plannedShares: 250,
    displayedShares: 200,
    costs: { slippageBps: 6 },
  })
  expect(shallowPositive.costs.entrySpreadBps).toBeCloseTo(2)
  expect(shallowPositive.costs.spreadBps).toBeCloseTo(2)
  expect(shallowPositive.costs.delayCostBps).toBeCloseTo(2)
  expect(shallowPositive.depthCoverageRatio).toBeCloseTo(200 / 250)
  expect(shallowPositive.netEdgeBps).toBeGreaterThan(0)

  const weakHistory = history.map((row) => ({ ...row, grossBps: 5 }))
  const shallowNegative = scoreRollingXenonSelection(shallowLong, date, 'hash', weakHistory)
  expect(shallowNegative).toMatchObject({
    status: 'REJECT',
    missing: ['displayedDepth'],
  })
  expect(shallowNegative.netEdgeBps).toBeLessThanOrEqual(0)

  // With entry spread ~2 bps, delay ~2 bps, uncertainty 0 bps, slippage 6 bps, fee ~1 bp -> hurdle ~11 bps.
  // A 14 bps gross edge would be ADMIT at entry spread (~2 bps) alone, but a 12 bps historical exit spread
  // raises round-trip spreadBps to 0.5*~2 + 0.5*12 = ~7 bps -> hurdle ~16 bps -> REJECT.
  const tightEntryHistory = history.map((row) => ({ ...row, grossBps: 14 }))
  expect(scoreRollingXenonSelection(leg, date, 'hash', tightEntryHistory).status).toBe('ADMIT')
  const wideExitHistory = history.map((row) => ({ ...row, grossBps: 14, exitSpreadBps: 12 }))
  const wideExitScored = scoreRollingXenonSelection(leg, date, 'hash', wideExitHistory)
  expect(wideExitScored).toMatchObject({
    status: 'REJECT',
    exitSpreadSampleSize: 20,
    costs: { exitSpreadBps: 12 },
  })
  expect(wideExitScored.costs.entrySpreadBps).toBeCloseTo(2)
  expect(wideExitScored.costs.spreadBps).toBeCloseTo(7)
  expect(wideExitScored.netEdgeBps).toBeLessThan(0)
})

test('insufficient, incomplete or future history never produces an admission', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    symbol: i === 0 ? 'AMD' : 'NVDA',
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: 20,
    feeBps: 1,
    exitSpreadBps: 1,
  }))
  expect(scoreRollingXenonSelection(leg, date, 'hash', history)).toMatchObject({
    status: 'ADMIT',
    costs: { slippageBps: 6 },
    priorFirstSelectionsBySymbol: { AMD: 1, NVDA: 19 },
    sampleSize: 20,
  })
  expect(scoreRollingXenonSelection(leg, date, 'hash', history.slice(0, 19)).status).toBe('INSUFFICIENT_EVIDENCE')
  expect(
    scoreRollingXenonSelection(leg, date, 'hash', [
      ...history.slice(1),
      { sessionDate: date, symbol: 'SPY', grossBps: 100, feeBps: 0 },
    ]),
  ).toMatchObject({
    sampleSize: 19,
    status: 'INSUFFICIENT_EVIDENCE',
    missing: ['grossEdgeBps', 'uncertaintyBps', 'spreadBps'],
  })
})

test('keeps the most recent 20 complete prior sessions when a recent mark is missing', () => {
  const sessions = Array.from({ length: 22 }, (_, i) => ({
    symbol: i === 0 ? 'AMD' : 'NVDA',
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: i === 0 ? -1000 : 20,
    feeBps: 1,
    exitSpreadBps: 1,
  }))
  const complete = sessions.filter((row) => row.sessionDate !== '2026-08-20')
  const current = { sessionDate: date, symbol: 'SPY', grossBps: -1000, feeBps: 1 }
  for (const history of [complete.slice(1), complete]) {
    expect(scoreRollingXenonSelection(leg, date, 'hash', [...history, current])).toMatchObject({
      status: 'ADMIT',
      sampleSize: 20,
      priorFirstSelectionsBySymbol: { NVDA: 20 },
      costs: { grossEdgeBps: 20, uncertaintyBps: 0 },
    })
  }
})

test('limits the report to read-only rolling v59 and distinguishes query failure, empty and invalid evidence', async () => {
  const read = (result: Effect.Effect<unknown[], string>) =>
    Effect.runPromise(
      readRollingXenonCostShadow(
        postgresQueryFixture((parts, ...values) => {
          const query = parts.join('?').trim()
          expect(query).not.toMatch(/INSERT|UPDATE|DELETE/)
          if (query.startsWith('WITH selected')) {
            expect(values).toContain(account)
            expect(values).toContain(jevPrograms.JEV_V59.strategyProtocol)
            expect(query).toContain('P2_MID_SEMI')
            expect(query).toContain('P2_MID_ETF')
            return result
          }
          return Effect.succeed([{ document: {} }])
        }),
        account,
        date,
        jevPrograms.JEV_V59.strategyProtocol,
      ),
    )
  expect(await read(Effect.fail('standby unavailable'))).toMatchObject({ mode: 'OBSERVE_ONLY', status: 'UNAVAILABLE' })
  expect(await read(Effect.succeed([]))).toMatchObject({ status: 'NO_SELECTIONS', selections: [] })
  const prior = Array.from({ length: 21 }, (_, i) => ({
    date: '2026-08-' + String(i + 1).padStart(2, '0'),
    cycle: 'cycle-' + i,
    hash: 'h',
  }))
  expect(await read(Effect.succeed([...prior, { date, cycle: 'c', hash: 'h' }]))).toMatchObject({
    status: 'INCOMPLETE',
    missingDecisions: 22,
    selections: [],
  })
})

test('binds each Rolling Xenon session to its actual strategy and never borrows another policy', async () => {
  for (const hash of [
    'fb57f34a40effffaed0653e4466acc902b23f7c9cacf6f88e960c3d6bedf042c',
    '73eb82de000d7d704e125d1774b631eb60de5a5d8f01b0399fdea8313b27d9f7',
    jevPrograms.JEV_V59.strategyProtocol,
  ]) {
    expect(jevProgramForHash(hash)?.strategyProtocol).toBe(hash)
    expect(xenonStrategyProtocols).toContain(hash)
    const sql = postgresQueryFixture((_, ...values) => {
      expect(values).toContain(hash)
      return Effect.succeed([])
    })
    expect((await Effect.runPromise(readRollingXenonCostShadow(sql, account, date, hash))).status).toBe('NO_SELECTIONS')
  }
  const never = postgresQueryFixture(() => {
    throw new Error('ambiguous protocol must not query')
  })
  for (const hash of [null, 'unknown', jevPrograms.JEV_V58.strategyProtocol])
    expect((await Effect.runPromise(readRollingXenonCostShadow(never, account, date, hash))).status).toBe('UNAVAILABLE')
})

test('distinguishes missing exit quotes from observed exits during warmup and scoring', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    symbol: 'QQQ',
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: 40,
    feeBps: 1,
    exitSpreadBps: 2,
  }))
  const warm = scoreRollingXenonSelection(leg, date, 'warm', history.slice(0, 19))
  expect(warm.exitSpreadSampleSize).toBe(19)
  expect(warm.status).toBe('INSUFFICIENT_EVIDENCE')
  const missing = scoreRollingXenonSelection(
    leg,
    date,
    'missing',
    history.map((row) => ({ ...row, exitSpreadBps: null })),
  )
  expect(missing.status).toBe('INSUFFICIENT_EVIDENCE')
  expect(missing.exitSpreadSampleSize).toBe(0)
  expect(missing.costs.spreadBps).toBeNull()
  expect(missing.costs.entrySpreadBps).toBeCloseTo(2)
  expect(scoreRollingXenonSelection(leg, date, 'complete', history).status).toBe('ADMIT')
})

test('rejects pricing even one nanosecond before a decision and refuses missing planned quantity', () => {
  expect(rollingXenonQuoteCosts({ ...leg, decidedAt: '2026-09-04T16:16:02.000000001Z' }, date)).toEqual(
    unavailableCosts,
  )
  expect(rollingXenonQuoteCosts({ ...leg, quantityAtoms: null }, date)).toEqual(unavailableCosts)
})
