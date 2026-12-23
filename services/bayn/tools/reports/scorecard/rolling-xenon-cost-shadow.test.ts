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
  quote,
}

test('uses post-inference depth, full spread, adverse drift and dated round trip fees', () => {
  const costs = rollingXenonQuoteCosts(leg, date)
  expect(costs.delayCostBps).toBeCloseTo(2)
  expect(costs.spreadBps).toBeCloseTo(2)
  expect(costs.feeBps).toBeGreaterThan(0)
  const short = { ...leg, side: 'SHORT' as const, quantityAtoms: 100_000_000_000n }
  expect(rollingXenonQuoteCosts(short, date).delayCostBps).toEqual(0)
  expect(rollingXenonQuoteCosts({ ...short, signalClose: 100.04 }, date).delayCostBps).toBeCloseTo(2)
  for (const bad of [
    { ...leg, side: 'SHORT' as const },
    { ...leg, quote: undefined },
    { ...leg, quote: { ...quote, bidPrice: 100.04 } },
    { ...leg, quote: { ...quote, eventAt: '2026-09-04T16:16:01.199999999Z' } },
    { ...leg, quote: { ...quote, eventAt: '2026-09-04T16:16:02.000000001Z' } },
  ]) {
    expect(rollingXenonQuoteCosts(bad, date)).toEqual({ spreadBps: null, delayCostBps: null, feeBps: null })
  }
})

test('binds each signed 15 minute mark to one verified account, session, symbol, cycle and exact observation', () => {
  const { observation } = xenonEntryFixture(true, 180)
  const mark = { payload: observation.payload, hash: observation.contentHash, cycle: observation.payload.cycleId }
  expect(rollingXenonSessionMark(leg, date, account, mark)?.grossBps).toBeCloseTo(20)
  expect(
    rollingXenonSessionMark({ ...leg, side: 'SHORT', quantityAtoms: 50_000_000_000n }, date, account, mark)?.grossBps,
  ).toBeCloseTo(-20)
  expect(rollingXenonSessionMark(leg, date, account, { ...mark, hash: '0'.repeat(64) })).toBeUndefined()
  expect(rollingXenonSessionMark(leg, date, 'other', mark)).toBeUndefined()
  expect(rollingXenonSessionMark({ ...leg, signalEndMs: signalEndMs + 60_000 }, date, account, mark)).toBeUndefined()
})

test('insufficient, incomplete or future history never produces an admission', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    symbol: i === 0 ? 'AMD' : 'NVDA',
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: 20,
    feeBps: 1,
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
    missing: ['grossEdgeBps', 'uncertaintyBps'],
  })
})

test('keeps the most recent 20 complete prior sessions when a recent mark is missing', () => {
  const sessions = Array.from({ length: 22 }, (_, i) => ({
    symbol: i === 0 ? 'AMD' : 'NVDA',
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: i === 0 ? -1000 : 20,
    feeBps: 1,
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
