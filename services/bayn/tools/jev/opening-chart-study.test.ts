import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { v52CandidateSymbols } from '../../src/jev/v47-equity-policy'
import { v59SessionFixture, makeV59Response } from '../../src/jev/v59-xenon-cutover.test-support'
import { streamingFixtureRequest } from '../../src/testing/streaming-market-fixture'
import { OpeningSessionSchema, prepareOpeningPair, scoreOpeningBasket } from './opening-chart-study'

const { sessionDate, calendar } = streamingFixtureRequest()
const open = Date.parse('2026-09-04T13:30:00Z')
const observedAtMs = open + 122000
const { xenonHistory } = v59SessionFixture(
  v52CandidateSymbols,
  'paper',
  new Date(observedAtMs).toISOString(),
  open,
  true,
)
const priorSession = {
  date: '2026-09-03',
  regularOpenAt: '2026-09-03T13:30:00.000Z',
  regularCloseAt: '2026-09-03T17:00:00.000Z',
  sessionOpenAt: '2026-09-03T13:30:00.000Z',
  sessionCloseAt: '2026-09-03T17:00:00.000Z',
}
const bar = (symbol: string, minute: number) => {
  const start = (minute < 0 ? Date.parse(priorSession.regularCloseAt) : open) + minute * 60000
  return {
    symbol,
    minute,
    eventAt: new Date(start).toISOString(),
    ingested: start + 60000,
    final: true,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 5000,
  }
}
const session = Schema.decodeUnknownSync(OpeningSessionSchema)({
  calendar: { ...calendar, providerSessions: [priorSession, ...calendar.providerSessions] },
  sessionDate,
  xenonHistory,
  observedAtMs,
  equityMicros: '92905770000',
  spreads: Object.fromEntries(v52CandidateSymbols.map((symbol) => [symbol, 2])),
  bars: v52CandidateSymbols.flatMap((symbol) => [bar(symbol, 0), bar(symbol, 1), bar(symbol, 2)]),
  prior: v52CandidateSymbols.flatMap((symbol) => [
    bar(symbol, -1),
    bar(symbol, -30),
    bar(symbol, -31),
    { ...bar(symbol, -2), final: false },
    { ...bar(symbol, -3), ingested: observedAtMs + 1 },
  ]),
})

test('uses the early close and excludes late, provisional and future candles', () => {
  const pairs = prepareOpeningPair(session)
  expect(pairs).toHaveLength(4)
  const clean = prepareOpeningPair({
    ...session,
    bars: session.bars.filter((b) => b.minute < 2),
    prior: session.prior.filter((b) => [-30, -1].includes(b.minute)),
  })
  for (const [index, pair] of pairs.entries()) {
    expect(pair.priorCount).toBe(2)
    expect(pair.control.requestHash).not.toBe(pair.candidate.requestHash)
    expect(pair.candidate.requestHash).toBe(clean[index]!.candidate.requestHash)
    expect(pair.control.request.questions).toEqual(pair.candidate.request.questions)
  }
})
test('the same contextual receipts isolate the policy change and missing prices stay unknown', () => {
  const pairs = prepareOpeningPair(session)
  const replies = new Map(
    pairs.map(({ candidate }) => [
      candidate.requestHash,
      makeV59Response(candidate.request, { catalyst: 0.24, excursion: 0.45 }),
    ]),
  )
  expect(scoreOpeningBasket(session, pairs, 'candidate', replies).outcome.symbols).toEqual([])
  const replay = scoreOpeningBasket(session, pairs, 'vetoOnly', replies)
  expect(replay.decisions.every((leg) => leg.admitted)).toBeTrue()
  expect(replay.outcome.symbols.length).toBeGreaterThan(0)
  expect(replay.outcome.netUsd).toBeNull()
})

test('a missing or invalid receipt cannot count as an abstention', () => {
  const pairs = prepareOpeningPair(session)
  const replies = new Map(
    pairs.map(({ control }) => [control.requestHash, makeV59Response(control.request, { chartIdentifiable: 0.05 })]),
  )
  expect(scoreOpeningBasket(session, pairs, 'control', replies).outcome.trades).toBe(0)
  expect(() => scoreOpeningBasket(session, pairs, 'candidate', replies)).toThrow('Missing Jev response')
  const { control } = pairs[0]!
  expect(() => scoreOpeningBasket(session, pairs, 'control', new Map([[control.requestHash, {}]]))).toThrow(
    'Invalid Jev response',
  )
})
