import { Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import type { IsoDate } from '../schemas'

import { bar, followers, history, leaders, panel } from '../strategy/deterministic-intraday-core/core-test-support'
import { checkpoint, clean, response } from '../strategy/deterministic-intraday-core/jev/decision-test-support'
import type { IntradayBar, IntradayTape } from '../strategy/deterministic-intraday-core'
import { JevClient } from './client'
import { prepareJevRequest } from './contract'
import { v48EquityMarketProfile as market } from './markets'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import type { V48CorporateActionEvent, V48CorporateActions } from './v48-corporate-actions'
import { decodeV48Cut, prepareV48Cut, type V48Cut } from './v48-cut'
import type { V48Open } from './v48-decision'
import { v48InventoryHash } from './v48-management'
import { runPreparedV48Cut, type V48ShadowFeed } from './v48-runtime'
import {
  settleV48ShadowDay,
  v48Hash,
  V48NativeSourceSchema,
  type V48NativeSource,
  type V48ShadowDay,
} from './v48-source'
import { v48ActiveAcknowledgment } from './v48-streams'

export const stamp = (start: string, minutes: number, ms = 0) =>
  new Date(Date.parse(start) + minutes * 60_000 + ms).toISOString()

const half = Schema.decodeUnknownSync(V48NativeSourceSchema.fields.calendar)(checkpoint().evidence.calendar)
export const full: V48NativeSource['calendar'] = {
  date: '2026-11-30',
  sessionOpenAt: '2026-11-30T13:00:00.000Z',
  regularOpenAt: '2026-11-30T14:30:00.000Z',
  regularCloseAt: '2026-11-30T21:00:00.000Z',
  sessionCloseAt: '2026-11-30T22:00:00.000Z',
}
export const priorDates = Array.from({ length: 40 }, (_, i) =>
  Schema.decodeUnknownSync(V48NativeSourceSchema.fields.calendar.fields.date)(
    new Date(Date.UTC(2026, 8, 1 + i + 2 * Math.floor((i + 1) / 5))).toISOString().slice(0, 10),
  ),
)

export const corporateActionsFor = (
  date: IsoDate,
  asOf: string,
  events: readonly V48CorporateActionEvent[] = [],
  extraDates: readonly IsoDate[] = [],
): V48CorporateActions => {
  const sessions: IsoDate[] = [
    ...new Set([...priorDates.filter((d) => d <= date), ...extraDates.filter((d) => d <= date), date]),
  ].sort()
  const from = sessions[0]!
  const through = sessions[sessions.length - 1]!
  return {
    schemaVersion: 'bayn.v48-corporate-actions.v1',
    asOf,
    calendar: sessions,
    coverage: Object.fromEntries(market.universe.map((symbol) => [symbol, { from, through }])),
    events: [...events],
  }
}

const native = (
  tape: IntradayTape,
  calendar: V48NativeSource['calendar'],
  count: number,
  complete = false,
): V48NativeSource => {
  const at = (m: number) => stamp(calendar.regularOpenAt, m)
  const timed = (b: IntradayBar | null, m: number, interval: number) =>
    b === null ? null : { ...b, barStartAt: at(m), receivedAt: at(m + interval) }
  const spy = (i: number) => timed(bar(500), i, 1)
  const oneLength = complete ? 120 : count
  const names = new Set([
    ...Object.keys(tape.one),
    ...followers,
    'SPY',
    ...(complete ? [...protocol.openingStocks, ...market.benchmarks] : []),
  ])
  const one = Object.fromEntries(
    [...names].map((symbol) => [
      symbol,
      Array.from({ length: oneLength }, (_, i) => {
        if (symbol === 'SPY') return spy(i)
        const b = tape.one[symbol]?.[i]
        return timed(
          b === undefined && (followers.includes(symbol) || market.benchmarks.some((name) => name === symbol))
            ? bar(100)
            : (b ?? null),
          i,
          1,
        )
      }),
    ]),
  )
  const fiveNames = complete
    ? new Set(protocol.catchupGroups.flatMap((g) => [...g.followers, ...g.leaders]))
    : new Set(Object.keys(tape.core))
  const five = Object.fromEntries(
    [...fiveNames].map((symbol) => [
      symbol,
      Array.from({ length: Math.floor(count / 5) }, (_, i) => timed(tape.core[symbol]?.[i] ?? null, 5 * i, 5)),
    ]),
  )
  const observedAt = stamp(calendar.regularOpenAt, count, 2)
  return {
    calendar,
    feed: 'iex',
    observedAt,
    corporateActions: corporateActionsFor(calendar.date, observedAt),
    previousClose: Object.fromEntries(Object.entries(tape.previousClose).map(([k, v]) => [k, v ?? null])),
    preOpen: Object.fromEntries(
      [...names].map((symbol) => [
        symbol,
        Array.from({ length: 5 }, (_, i) => (symbol === 'SPY' ? spy(i - 5) : timed(bar(100), i - 5, 1))),
      ]),
    ),
    one,
    five,
  }
}
export const priorSource = (i: number) => {
  // Synthetic weekdays before the daylight saving transition.
  const date = priorDates[i]!
  return native(
    history[i]!,
    {
      date,
      sessionOpenAt: date + 'T12:00:00.000Z',
      regularOpenAt: date + 'T13:30:00.000Z',
      regularCloseAt: date + 'T20:00:00.000Z',
      sessionCloseAt: date + 'T21:00:00.000Z',
    },
    390,
    true,
  )
}
const prior: V48ShadowDay[] = []
export const shadowHistory = () => {
  while (prior.length < 40) prior.push(Result.getOrThrow(settleV48ShadowDay(priorSource(prior.length), prior)))
  return [...prior]
}
export const acknowledgment = (
  symbols: readonly string[],
  acknowledgedAt: string,
  options?: {
    readonly connectionId?: string
    readonly sequence?: number
    readonly requestedAt?: string
  },
) => ({
  feed: 'iex' as const,
  connectionId: options?.connectionId ?? 'iex-conn-1',
  sequence: options?.sequence ?? 1,
  requestedAt: options?.requestedAt ?? acknowledgedAt,
  acknowledgedAt,
  bars: symbols,
  quotes: symbols,
  trades: symbols,
})
export const initialNames = [...leaders, 'PLTR', 'HOOD', 'MU', 'MSTR', 'AVGO']

export const completedHalf = (): V48NativeSource => {
  const today = panel(210)
  const source = native(today, half, 210)
  const complete = native(today, half, 210, true)
  return {
    ...source,
    one: {
      ...complete.one,
      ...source.one,
      TSLA: source.one['TSLA']!.map((b, i) => (i === 16 ? { ...b!, high: 100.3 } : b)),
    },
    five: complete.five,
  }
}

export const v48Cut = (minute = 14, names = 1, sign = 1): V48Cut => {
  const { evidence } = checkpoint(minute, sign, names)
  const source = native(panel(210, sign, names), half, minute + 1)
  return {
    schemaVersion: protocol.inputDefinition,
    source,
    decisionMinute: minute,
    fallback: 'neutral',
    subscriptions: Array.from({ length: minute + 1 }, () => [acknowledgment(initialNames, half.regularOpenAt)]),
    quotes: [...evidence.quotes.values()].map((q) => ({
      ...q,
      universe_id: market.universeId,
      universe_symbol_hash: market.universeSymbolHash,
    })),
    book: {
      asOf: source.observedAt,
      expectedInventoryHash: v48InventoryHash({ held: [], working: [] }),
      unknownOrderCount: 0,
      openingNavMicros: '10000000000',
      buyingPowerBps: 10000,
      grossCapBps: 10000,
      availableSlots: 5,
      held: [],
      working: [],
      reservedSymbols: [],
    },
  }
}

export const prepare = (cut: V48Cut, at = cut.source.observedAt, days = shadowHistory()) =>
  Result.getOrThrow(prepareV48Cut(Result.getOrThrow(decodeV48Cut(cut)), days, [], at))

export const holdingCut = (minute = 16, peak = 100.3): V48Cut => {
  const cut = v48Cut(minute)
  const { source } = cut
  const quote = cut.quotes[0]!
  const symbol = 'TSLA'
  const stock = source.one[symbol]!.map((b, i) => (i === 16 ? { ...b!, high: peak } : b))
  const names = [...leaders, symbol]
  const held = {
    session: half.date,
    slot: 2,
    symbol,
    side: 'LONG' as const,
    entryPriceMicros: '100000000',
    filledAt: stamp(half.regularOpenAt, 15, 2),
    fullyFilled: true,
    exitPending: false,
    protection: { brokerOrderId: 'stop-1', clientOrderId: 'client-1', stopPriceMicros: '99710000', replaces: null },
    weightBps: 500,
    hedgeWeightBps: 0,
  }
  const releaseAt15 = acknowledgment(leaders, stamp(half.regularOpenAt, 15), { sequence: 2 })
  const addAt15 = acknowledgment(names, stamp(half.regularOpenAt, 15), { sequence: 3 })
  return {
    ...cut,
    source: { ...source, one: { ...source.one, [symbol]: stock } },
    book: { ...cut.book, held: [held], expectedInventoryHash: v48InventoryHash({ held: [held], working: [] }) },
    subscriptions: cut.subscriptions.map((entry, i) =>
      i < 15 ? entry : i === 15 ? [releaseAt15, addAt15] : [addAt15],
    ),
    quotes: [{ ...quote, symbol, bid_price: 100.1, ask_price: 100.12 }],
  }
}

export const atCut = <A, E, R>(at: string, effect: Effect.Effect<A, E, R>) =>
  TestClock.setTime(Date.parse(at)).pipe(Effect.andThen(effect), Effect.provide(TestClock.layer()))

export const openFor = (cut: V48Cut): V48Open => ({
  book: cut.book,
  quotes: cut.quotes,
  borrowable: cut.quotes.map((q) => q.symbol),
  firstPrints: cut.quotes.map((q) => ({
    symbol: q.symbol,
    feed: 'iex',
    barStartAt: stamp(cut.source.calendar.regularOpenAt, cut.decisionMinute + 1),
    occurredAt: cut.source.observedAt,
    receivedAt: cut.source.observedAt,
    priceMicros: String(Math.round((Number(q.bid_price) + Number(q.ask_price)) * 500000)),
  })),
})
export const feedFor = (cut: V48Cut, open: V48Open | null = openFor(cut)): V48ShadowFeed => {
  const active = v48ActiveAcknowledgment(cut.subscriptions[cut.decisionMinute])
  const connectionId = active?.connectionId ?? 'iex-conn-1'
  let sequence = active?.sequence ?? 1
  return {
    change: ({ expected }) => {
      sequence++
      return Effect.succeed(acknowledgment(expected, cut.source.observedAt, { connectionId, sequence }))
    },
    readOpen: () => Effect.succeed(open),
  }
}
export const clientFor = (cut: V48Cut, assess: Parameters<typeof response>[1] = () => clean) => ({
  evaluate: (input: unknown) => {
    const { requestHash, request } = Result.getOrThrow(prepareJevRequest(input))
    const answers = response(request, assess)
    return Effect.succeed({
      requestHash,
      response: answers,
      responseHash: v48Hash(answers),
      startedAt: cut.source.observedAt,
      completedAt: cut.source.observedAt,
    })
  },
})
export const runCut = (cut: V48Cut, feed = feedFor(cut), client: typeof JevClient.Service = clientFor(cut)) =>
  Effect.runPromise(
    atCut(
      cut.source.observedAt,
      runPreparedV48Cut(prepare(cut), feed, () => Effect.void).pipe(Effect.provideService(JevClient, client)),
    ),
  )
