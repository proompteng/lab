import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { xenonEntryFixture } from '@/src/jev/xenon-entry.test-support'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import { jevPrograms } from './jev-cohort'
import { p2QuoteCosts, p2SessionMark, readP2CostShadow, scoreP2Selection } from './p2-cost-shadow'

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
  const costs = p2QuoteCosts(leg, date)
  expect(costs.delayCostBps).toBeCloseTo(2)
  expect(costs.spreadBps).toBeCloseTo(2)
  expect(costs.feeBps).toBeGreaterThan(0)
  const short = { ...leg, side: 'SHORT' as const, quantityAtoms: 100_000_000_000n }
  expect(p2QuoteCosts(short, date).delayCostBps).toEqual(0)
  expect(p2QuoteCosts({ ...short, signalClose: 100.04 }, date).delayCostBps).toBeCloseTo(2)
  for (const bad of [
    { ...leg, side: 'SHORT' as const },
    { ...leg, quote: undefined },
    { ...leg, quote: { ...quote, bidPrice: 100.04 } },
    { ...leg, quote: { ...quote, eventAt: '2026-09-04T16:16:01.199999999Z' } },
    { ...leg, quote: { ...quote, eventAt: '2026-09-04T16:16:02.000000001Z' } },
  ]) {
    expect(p2QuoteCosts(bad, date)).toEqual({ spreadBps: null, delayCostBps: null, feeBps: null })
  }
})

test('binds each signed 15 minute mark to one verified account, session, symbol, cycle and exact observation', () => {
  const { observation } = xenonEntryFixture(true, 180)
  const mark = { payload: observation.payload, hash: observation.contentHash, cycle: observation.payload.cycleId }
  expect(p2SessionMark(leg, date, account, mark)?.grossBps).toBeCloseTo(20)
  expect(
    p2SessionMark({ ...leg, side: 'SHORT', quantityAtoms: 50_000_000_000n }, date, account, mark)?.grossBps,
  ).toBeCloseTo(-20)
  expect(p2SessionMark(leg, date, account, { ...mark, hash: '0'.repeat(64) })).toBeUndefined()
  expect(p2SessionMark(leg, date, 'other', mark)).toBeUndefined()
  expect(p2SessionMark({ ...leg, signalEndMs: signalEndMs + 60_000 }, date, account, mark)).toBeUndefined()
})

test('insufficient, incomplete or future history never produces an admission', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: 20,
    feeBps: 1,
  }))
  expect(scoreP2Selection(leg, date, 'hash', history)).toMatchObject({
    status: 'ADMIT',
    costs: { slippageBps: 6 },
    sampleSize: 20,
  })
  expect(scoreP2Selection(leg, date, 'hash', history.slice(0, 19)).status).toBe('INSUFFICIENT_EVIDENCE')
  expect(
    scoreP2Selection(leg, date, 'hash', [...history.slice(1), { sessionDate: date, grossBps: 100, feeBps: 0 }]),
  ).toMatchObject({
    sampleSize: 19,
    status: 'INSUFFICIENT_EVIDENCE',
    missing: ['grossEdgeBps', 'uncertaintyBps'],
  })
})

test('keeps the most recent 20 complete prior sessions when a recent mark is missing', () => {
  const sessions = Array.from({ length: 22 }, (_, i) => ({
    sessionDate: '2026-08-' + String(i + 1).padStart(2, '0'),
    grossBps: i === 0 ? -1000 : 20,
    feeBps: 1,
  }))
  const complete = sessions.filter((row) => row.sessionDate !== '2026-08-20')
  const current = { sessionDate: date, grossBps: -1000, feeBps: 1 }
  for (const history of [complete.slice(1), complete]) {
    expect(scoreP2Selection(leg, date, 'hash', [...history, current])).toMatchObject({
      status: 'ADMIT',
      sampleSize: 20,
      costs: { grossEdgeBps: 20, uncertaintyBps: 0 },
    })
  }
})

test('limits the report to read-only rolling v59 and distinguishes query failure, empty and invalid evidence', async () => {
  const read = (result: Effect.Effect<unknown[], string>) =>
    Effect.runPromise(
      readP2CostShadow(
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
