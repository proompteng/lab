import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { v52CandidateSymbols } from './v47-equity-policy'
import { xenonEntryOrders, xenonOrders } from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const open = '2026-09-04T13:30:00.000Z'
const at = (minute: number) => new Date(Date.parse(open) + minute * 60_000).toISOString()

const priorDates = [
  '2026-08-21',
  '2026-08-24',
  '2026-08-25',
  '2026-08-26',
  '2026-08-27',
  '2026-08-28',
  '2026-08-31',
  '2026-09-01',
  '2026-09-02',
  '2026-09-03',
] as const
const fixture = (m: number, trending = true) => ({
  xenonHistory: priorDates.map((date, index) => ({
    sessionDate: date,
    symbols: Object.fromEntries(
      v52CandidateSymbols.map((symbol) => [
        symbol,
        { close: trending ? 91 + index : 100, rangeBps: 200, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
      ]),
    ),
  })),
  portfolio: { brokerState: { account: { equityMicros: '92905770000' }, positions: [] } },
  snapshot: {
    manifest: { calendar, sessionDate, rangeStartAt: open, rangeEndAt: at(m + 1) },
    bars: v52CandidateSymbols.flatMap((symbol, i) =>
      [0, 1, 29, 150, 180].map((index) => ({
        symbol,
        final: true,
        eventAt: at(index),
        open: 100,
        close: index === 0 ? 100 + i / 100 : index === 150 ? 100 : 101,
        volume: 500,
      })),
    ),
  },
})

const held = (symbol: string, short = false) => ({
  symbol,
  quantityAtoms: short ? '-100000000000' : '100000000000',
  marketPriceMicros: '101000000',
})

describe('v58 Xenon completed-minute signals', () => {
  test('opens the frozen F1 basket from two bars and suppresses W1B after a restart', () => {
    const observation = fixture(1)
    const entries = Result.getOrThrow(xenonEntryOrders(observation))
    expect(entries.map((o) => [o.tag, o.symbol, o.side, o.maxHoldMinutes])).toEqual([
      ['F1_MEGA_HEDGE', 'AAPL', 'SHORT', 119],
      ['F1_DIR_SEMI', 'NVDA', 'LONG', 119],
      ['F1_DIR_SEMI', 'INTC', 'LONG', 119],
      ['F1_DIR_ETF', 'QQQ', 'LONG', 119],
    ])
    const { snapshot } = observation
    const bars = snapshot.bars.filter((bar) => bar.eventAt < at(2)).reverse()
    expect(Result.getOrThrow(xenonEntryOrders({ ...observation, snapshot: { ...snapshot, bars } }))).toEqual(entries)
    expect(Result.getOrThrow(xenonOrders(fixture(29)))).toEqual([])
  })

  test('reranks W1A positions for W1B and keeps the exit separate from the ETF entry', () => {
    const opening = Result.getOrThrow(xenonEntryOrders(fixture(1, false)))
    expect(opening.map((o) => o.tag)).toEqual(['F3_W1A_L', 'F3_W1A_L', 'F3_W1A_S', 'F3_W1A_S'])
    const observation = fixture(29, false)
    const positions = opening.map((order) => held(order.symbol, order.side === 'SHORT'))
    const withPositions = {
      ...observation,
      portfolio: { brokerState: { ...observation.portfolio.brokerState, positions } },
    }
    const orders = Result.getOrThrow(xenonOrders(withPositions))
    expect(orders[0]).toEqual({ action: 'EXIT', symbol: opening[1]?.symbol, tag: 'F3_W1B_DROP' })
    expect(orders[1]).toMatchObject({
      action: 'ENTER',
      symbol: 'QQQ',
      side: 'SHORT',
      tag: 'F3_W1B_ETF',
      maxHoldMinutes: 90,
    })
    expect(Result.getOrThrow(xenonEntryOrders(withPositions)).map((order) => order.tag)).toEqual(['F3_W1B_ETF'])
  })

  test('uses the P2 return from m150 to m180 without trading missing or provisional bars', () => {
    const observation = fixture(180)
    const { snapshot } = observation
    const bars = snapshot.bars.map((bar) =>
      bar.symbol === 'NVDA' && bar.eventAt === at(180) ? { ...bar, final: false } : bar,
    )
    const entries = Result.getOrThrow(xenonEntryOrders({ ...observation, snapshot: { ...snapshot, bars } }))
    expect(entries.map((o) => [o.symbol, o.side, o.maxHoldMinutes])).toEqual([
      ['INTC', 'LONG', 149],
      ['SMH', 'LONG', 149],
      ['QQQ', 'LONG', 149],
    ])
    const stale = bars.filter((b) => b.eventAt < at(180))
    expect(Result.getOrThrow(xenonOrders({ ...observation, snapshot: { ...snapshot, bars: stale } }))).toEqual([])
    const positions = [held('MSFT')]
    expect(
      Result.getOrThrow(
        xenonEntryOrders({
          ...observation,
          portfolio: { brokerState: { ...observation.portfolio.brokerState, positions } },
        }),
      ),
    ).toEqual([])
  })

  test('continues only same-minute basket legs with confirmed matching positions', () => {
    for (const minute of [1, 180]) {
      const observation = fixture(minute)
      const entries = Result.getOrThrow(xenonEntryOrders(observation))
      const first = entries[0]
      if (!first) throw new Error('Missing opening leg')
      const filled = (short: boolean) => ({
        ...observation,
        xenonFilledSymbols: [first.symbol],
        portfolio: {
          brokerState: {
            ...observation.portfolio.brokerState,
            positions: [held(first.symbol, short)],
          },
        },
      })
      expect(Result.getOrThrow(xenonEntryOrders(filled(first.side === 'SHORT')))).toEqual(entries.slice(1))
      expect(Result.getOrThrow(xenonEntryOrders(filled(first.side !== 'SHORT')))).toEqual([])
      expect(
        Result.getOrThrow(xenonEntryOrders({ ...filled(first.side === 'SHORT'), xenonFilledSymbols: [] })),
      ).toEqual([])
    }
  })

  test('does not reuse stale signals or trade a non-regular window', () => {
    for (const m of [0, 2, 28, 30, 179, 181]) expect(Result.getOrThrow(xenonOrders(fixture(m)))).toEqual([])
    const observation = fixture(1)
    const { snapshot } = observation
    expect(
      Result.isFailure(
        xenonOrders({
          ...observation,
          snapshot: {
            ...snapshot,
            manifest: { ...snapshot.manifest, rangeStartAt: at(-1) },
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        xenonOrders({
          ...observation,
          snapshot: {
            ...snapshot,
            bars: snapshot.bars.concat(snapshot.bars),
          },
        }),
      ),
    ).toBe(true)
  })

  test('rejects short, reordered, partial, current-day and future histories', () => {
    const observation = fixture(1)
    const h = observation.xenonHistory
    for (const xenonHistory of [
      h.slice(1),
      [...h].reverse(),
      h.map((day) => ({ ...day, symbols: {} })),
      h.map((day, i) => (i === 9 ? { ...day, sessionDate } : day)),
      h.map((day, i) => (i === 9 ? { ...day, sessionDate: '2026-09-08' as const } : day)),
    ])
      expect(Result.isFailure(xenonOrders({ ...observation, xenonHistory }))).toBe(true)
  })
})
