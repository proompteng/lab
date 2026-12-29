import { expect, test } from 'bun:test'
import { ConfigProvider, Context, DateTime, Effect, Exit, Layer } from 'effect'
import { FetchHttpClient, Headers, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'

import {
  intradayLimits,
  type IntradayBar,
  type IntradayTape,
  type Panel,
} from '@/src/strategy/deterministic-intraday-core/model'
import { replayIntradayCore } from '@/src/strategy/deterministic-intraday-core/replay'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { utcInstantFromEpochMillis } from '@/src/time'

const nyTime = (date: string, time: string) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(`${date}T${time}:00Z`, { timeZone: 'America/New_York', adjustForTimeZone: true }),
  )

import { v52CandidateSymbols } from '@/src/jev/v47-equity-policy'
import {
  ShadowMarketError,
  openingHistory,
  paperSessionSipBars,
  shadowBars,
  shadowCalendar,
  shadowCloses,
  v4ShadowDailyOhlc,
  v4ShadowNoiseHistory,
  v4ShadowOneMinBars,
  v4ShadowShortableAssets,
  v53ShadowOneMinBars,
  xenonParityOneMinBars,
  xenonParityPriorHistory,
  xenonParitySipOneMinBars,
  type ShadowSession,
} from './market'
import { TestClock } from 'effect/testing'

const coreKey = 'SENTINEL_MARKET_DATA_KEY_ID_9f82c'
const coreSecret = 'SENTINEL_MARKET_DATA_SECRET_7b31a'

const expectedOneSymbols = [...new Set([...openingStocks, ...intradayLimits.benchmarks])]
const expectedFiveSymbols = [...new Set(catchupGroups.flatMap((group) => [...group.leaders, ...group.followers]))]

const defaultEnv: Readonly<Record<string, string>> = {
  BAYN_ALPACA_KEY_ID: coreKey,
  BAYN_ALPACA_SECRET_KEY: coreSecret,
  BAYN_ALPACA_BASE_URL: 'https://api.alpaca.markets',
}

interface RecordedRequest {
  readonly method: string
  readonly url: URL
  readonly keyHeader: string | undefined
  readonly secretHeader: string | undefined
  readonly redirect: RequestRedirect | undefined
  readonly redactedNames: readonly (string | RegExp)[]
}

type MockHandler = (url: URL, recorded: RecordedRequest) => Response | { readonly transportError: string }

const runWithMock = <A>(
  effect: Effect.Effect<A, ShadowMarketError, HttpClient.HttpClient>,
  handler: MockHandler,
  env: Readonly<Record<string, string>> = defaultEnv,
) => {
  const requests: RecordedRequest[] = []
  const http = HttpClient.make((request, url, _signal, fiber) => {
    const requestInit = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)
    const redactedNames = fiber.getRef(Headers.CurrentRedactedNames)
    const recorded: RecordedRequest = {
      method: request.method,
      url,
      keyHeader: request.headers['apca-api-key-id'],
      secretHeader: request.headers['apca-api-secret-key'],
      redirect: requestInit?.redirect,
      redactedNames,
    }
    requests.push(recorded)
    const outcome = handler(url, recorded)
    if (!(outcome instanceof Response)) {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: outcome.transportError,
          }),
        }),
      )
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, outcome))
  })

  const layer = Layer.merge(
    Layer.succeed(HttpClient.HttpClient, http),
    ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
  )

  return Effect.runPromiseExit(
    effect.pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test boundary
      Effect.provide(layer),
    ),
  ).then((exit) => ({ exit, requests }))
}

const expectFailure = async (
  effect: Effect.Effect<unknown, ShadowMarketError, HttpClient.HttpClient>,
  handler: MockHandler = () => Response.json({}),
  env: Readonly<Record<string, string>> = defaultEnv,
) => {
  const { exit, requests } = await runWithMock(effect, handler, env)
  expect(Exit.isFailure(exit)).toBe(true)
  if (!Exit.isFailure(exit)) throw new Error('Expected failure')
  const reason = exit.cause.reasons[0]
  if (reason === undefined || reason._tag !== 'Fail') throw new Error('Expected typed Fail cause')
  return { error: reason.error, requests }
}

const wireBar = (t: string, base: number, volume = 1_500) => ({
  t,
  o: base,
  h: base + 1.5,
  l: base - 0.5,
  c: base + 1,
  vw: base + 0.4,
  v: volume,
  n: 25,
})

const toIntradayBar = (bar: ReturnType<typeof wireBar>): IntradayBar => ({
  open: bar.o,
  high: bar.h,
  low: bar.l,
  close: bar.c,
  vwap: bar.vw,
  volume: bar.v,
})

const regularDay: ShadowSession = {
  session: '2026-03-09',
  openMs: nyTime('2026-03-09', '09:30'),
  minutes: 390,
}

const halfDay: ShadowSession = {
  session: '2026-11-27',
  openMs: nyTime('2026-11-27', '09:30'),
  minutes: 210,
}

test('shadowCalendar validates DST transitions, half days, and regular 09:30 Eastern opens', async () => {
  const { exit, requests } = await runWithMock(shadowCalendar('2025-07-03', '2026-11-27'), (url) => {
    expect(url.origin).toBe('https://paper-api.alpaca.markets')
    expect(url.pathname).toBe('/v2/calendar')
    expect(url.searchParams.get('start')).toBe('2025-07-03')
    expect(url.searchParams.get('end')).toBe('2026-11-27')
    expect(url.searchParams.get('date_type')).toBe('TRADING')
    return Response.json([
      { date: '2025-07-03', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
      { date: '2026-03-06', open: '09:30', close: '16:00', settlement_date: '2026-03-09' },
      { date: '2026-03-09', open: '09:30', close: '16:00' },
      { date: '2026-10-30', open: '09:30', close: '16:00' },
      { date: '2026-11-02', open: '09:30', close: '16:00' },
      { date: '2026-11-27', open: '09:30', close: '13:00' },
    ])
  })

  expect(Exit.isSuccess(exit)).toBe(true)
  if (!Exit.isSuccess(exit)) throw new Error('Expected success')
  expect(requests).toHaveLength(1)
  expect(exit.value).toEqual([
    { session: '2025-07-03', openMs: Date.parse('2025-07-03T13:30:00.000Z'), minutes: 210 },
    { session: '2026-03-06', openMs: Date.parse('2026-03-06T14:30:00.000Z'), minutes: 390 },
    { session: '2026-03-09', openMs: Date.parse('2026-03-09T13:30:00.000Z'), minutes: 390 },
    { session: '2026-10-30', openMs: Date.parse('2026-10-30T13:30:00.000Z'), minutes: 390 },
    { session: '2026-11-02', openMs: Date.parse('2026-11-02T14:30:00.000Z'), minutes: 390 },
    { session: '2026-11-27', openMs: Date.parse('2026-11-27T14:30:00.000Z'), minutes: 210 },
  ])
})

test('shadowCalendar returns empty list for weekend/holiday span and rejects invalid calendar inputs or responses', async () => {
  const empty = await runWithMock(shadowCalendar('2026-12-12', '2026-12-13'), () => Response.json([]))
  expect(Exit.isSuccess(empty.exit) && empty.exit.value.length === 0).toBe(true)

  const invalidRange = await expectFailure(shadowCalendar('2026-03-10', '2026-03-09'))
  expect(invalidRange.error.stage).toBe('calendar')
  expect(invalidRange.requests).toHaveLength(0)

  const invalidDate = await expectFailure(shadowCalendar('2026-02-29', '2026-03-01'))
  expect(invalidDate.error.stage).toBe('calendar')
  expect(invalidDate.requests).toHaveLength(0)

  const badResponses: readonly (readonly [string, readonly object[]])[] = [
    ['out of range', [{ date: '2026-03-11', open: '09:30', close: '16:00' }]],
    [
      'misordered dates',
      [
        { date: '2026-03-10', open: '09:30', close: '16:00' },
        { date: '2026-03-09', open: '09:30', close: '16:00' },
      ],
    ],
    [
      'duplicate dates',
      [
        { date: '2026-03-09', open: '09:30', close: '16:00' },
        { date: '2026-03-09', open: '09:30', close: '16:00' },
      ],
    ],
    ['non-regular open', [{ date: '2026-03-09', open: '09:31', close: '16:00' }]],
    ['invalid close', [{ date: '2026-03-09', open: '09:30', close: '15:00' }]],
    ['weekend date', [{ date: '2026-03-08', open: '09:30', close: '16:00' }]],
  ]
  for (const [, payload] of badResponses) {
    const failed = await expectFailure(shadowCalendar('2026-03-06', '2026-03-10'), () => Response.json(payload))
    expect(failed.error.stage).toBe('calendar')
  }
})

test('shadowCloses returns exchange-aligned split-adjusted IEX daily closes without filling gaps and supports pagination', async () => {
  const { exit, requests } = await runWithMock(shadowCloses('2026-03-06', '2026-03-09'), (url) => {
    expect(url.origin).toBe('https://data.alpaca.markets')
    expect(url.pathname).toBe('/v2/stocks/bars')
    expect(url.searchParams.get('symbols')).toBe(openingStocks.join(','))
    expect(url.searchParams.get('timeframe')).toBe('1Day')
    expect(url.searchParams.get('adjustment')).toBe('split')
    expect(url.searchParams.get('asof')).toBe('-')
    expect(url.searchParams.get('feed')).toBe('iex')
    expect(url.searchParams.get('sort')).toBe('asc')
    expect(url.searchParams.get('limit')).toBe('10000')
    expect(url.searchParams.get('start')).toBe('2026-03-06T05:00:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-03-09T04:00:00.000Z')

    const token = url.searchParams.get('page_token')
    if (token === null) {
      return Response.json({
        bars: {
          NVDA: [wireBar('2026-03-06T05:00:00Z', 120)],
          TSLA: [wireBar('2026-03-06T05:00:00Z', 240)],
        },
        next_page_token: 'page-2',
        feed: 'iex',
        adjustment: 'split',
        timeframe: '1Day',
      })
    }
    expect(token).toBe('page-2')
    return Response.json({
      bars: {
        // NVDA continues on page 2; TSLA is intentionally missing on 2026-03-09 (must not be forward-filled).
        NVDA: [wireBar('2026-03-09T04:00:00Z', 125)],
        AMD: [wireBar('2026-03-09T04:00:00Z', 160)],
      },
      next_page_token: null,
      feed: 'iex',
      adjustment: 'split',
      timeframe: '1Day',
    })
  })

  expect(Exit.isSuccess(exit)).toBe(true)
  if (!Exit.isSuccess(exit)) throw new Error('Expected success')
  expect(requests).toHaveLength(2)
  expect(exit.value).toEqual({
    '2026-03-06': { NVDA: 121, TSLA: 241 },
    '2026-03-09': { NVDA: 126, AMD: 161 },
  })
  expect(Object.hasOwn(exit.value['2026-03-09'] ?? {}, 'TSLA')).toBe(false)
  expect(Object.hasOwn(exit.value['2026-03-06'] ?? {}, 'AMD')).toBe(false)

  // Caller performs prior-session join from ordered ShadowSessions + shadowCloses
  const sessions: readonly ShadowSession[] = [
    { session: '2026-03-06', openMs: nyTime('2026-03-06', '09:30'), minutes: 390 },
    { session: '2026-03-09', openMs: nyTime('2026-03-09', '09:30'), minutes: 390 },
  ]
  const priorForMonday = exit.value[sessions[0]!.session] ?? {}
  expect(priorForMonday).toEqual({ NVDA: 121, TSLA: 241 })
})

test('shadowCloses supports single-day span, empty sparse span, and rejects misaligned or invalid daily bars', async () => {
  const reversed = await expectFailure(shadowCloses('2026-03-09', '2026-03-06'))
  expect(reversed.error.stage).toBe('closes')
  expect(reversed.requests).toHaveLength(0)

  const singleDay = await runWithMock(shadowCloses('2026-12-10', '2026-12-10'), (url) => {
    expect(url.searchParams.get('start')).toBe('2026-12-10T05:00:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-12-10T05:00:00.000Z')
    return Response.json({
      bars: { META: [wireBar('2026-12-10T05:00:00Z', 500)] },
      next_page_token: null,
    })
  })
  expect(Exit.isSuccess(singleDay.exit)).toBe(true)
  if (Exit.isSuccess(singleDay.exit)) {
    expect(singleDay.exit.value).toEqual({ '2026-12-10': { META: 501 } })
  }

  const sparse = await runWithMock(shadowCloses('2026-11-27', '2026-11-27'), () =>
    Response.json({ bars: {}, next_page_token: null }),
  )
  expect(Exit.isSuccess(sparse.exit)).toBe(true)
  if (Exit.isSuccess(sparse.exit)) expect(sparse.exit.value).toEqual({})

  const badPayloads: readonly object[] = [
    // Wrong DST offset (EDT 04:00Z in winter EST)
    { bars: { NVDA: [wireBar('2026-03-06T04:00:00Z', 100)] }, next_page_token: null },
    // UTC midnight instead of New York midnight
    { bars: { NVDA: [wireBar('2026-03-06T00:00:00Z', 100)] }, next_page_token: null },
    // Non-midnight minute
    { bars: { NVDA: [wireBar('2026-03-06T05:01:00Z', 100)] }, next_page_token: null },
    // Weekend date
    { bars: { NVDA: [wireBar('2026-03-08T05:00:00Z', 100)] }, next_page_token: null },
    // Future date outside requested span
    { bars: { NVDA: [wireBar('2026-03-10T04:00:00Z', 100)] }, next_page_token: null },
    // Duplicate timestamps
    {
      bars: { NVDA: [wireBar('2026-03-06T05:00:00Z', 100), wireBar('2026-03-06T05:00:00Z', 101)] },
      next_page_token: null,
    },
    // Misordered timestamps
    {
      bars: { NVDA: [wireBar('2026-03-09T04:00:00Z', 101), wireBar('2026-03-06T05:00:00Z', 100)] },
      next_page_token: null,
    },
    // Foreign symbol outside openingStocks
    { bars: { QQQ: [wireBar('2026-03-06T05:00:00Z', 400)] }, next_page_token: null },
    // Non-positive close
    { bars: { NVDA: [{ ...wireBar('2026-03-06T05:00:00Z', 100), c: 0 }] }, next_page_token: null },
    // Low above close
    { bars: { NVDA: [{ ...wireBar('2026-03-06T05:00:00Z', 100), l: 102 }] }, next_page_token: null },
    // Wrong feed
    { bars: { NVDA: [wireBar('2026-03-06T05:00:00Z', 100)] }, next_page_token: null, feed: 'sip' },
    // Wrong adjustment
    { bars: { NVDA: [wireBar('2026-03-06T05:00:00Z', 100)] }, next_page_token: null, adjustment: 'raw' },
  ]
  for (const payload of badPayloads) {
    const failed = await expectFailure(shadowCloses('2026-03-06', '2026-03-09'), () => Response.json(payload))
    expect(failed.error.stage).toBe('closes')
  }
})

test('shadowBars after=3 through=4 appends minute 4 (1Min) and bar 0 (5Min) with exact universes and dense holes', async () => {
  const m4 = wireBar('2026-03-09T13:34:00Z', 130)
  const b0 = wireBar('2026-03-09T13:30:00Z', 220, 9_000)

  const { exit, requests } = await runWithMock(shadowBars(regularDay, 3, 4), (url) => {
    expect(url.origin).toBe('https://data.alpaca.markets')
    expect(url.pathname).toBe('/v2/stocks/bars')
    expect(url.searchParams.get('adjustment')).toBe('split')
    expect(url.searchParams.get('asof')).toBe('-')
    expect(url.searchParams.get('feed')).toBe('iex')
    expect(url.searchParams.get('sort')).toBe('asc')
    expect(url.searchParams.get('limit')).toBe('10000')

    const tf = url.searchParams.get('timeframe')
    if (tf === '1Min') {
      expect(url.searchParams.get('symbols')).toBe(expectedOneSymbols.join(','))
      expect(url.searchParams.get('start')).toBe('2026-03-09T13:34:00.000Z')
      expect(url.searchParams.get('end')).toBe('2026-03-09T13:34:00.000Z')
      return Response.json({ bars: { NVDA: [m4], QQQ: [m4] }, next_page_token: null, feed: 'iex' })
    }
    expect(tf).toBe('5Min')
    expect(url.searchParams.get('symbols')).toBe(expectedFiveSymbols.join(','))
    expect(url.searchParams.get('start')).toBe('2026-03-09T13:30:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-03-09T13:30:00.000Z')
    return Response.json({ bars: { SMH: [b0], XBI: [b0] }, next_page_token: null, feed: 'iex' })
  })

  expect(Exit.isSuccess(exit)).toBe(true)
  if (!Exit.isSuccess(exit)) throw new Error('Expected success')
  expect(requests).toHaveLength(2)

  const { one, five } = exit.value
  expect(Object.keys(one)).toEqual(expectedOneSymbols)
  expect(Object.keys(five)).toEqual(expectedFiveSymbols)
  expect(Object.hasOwn(one, 'XBI')).toBe(false)
  expect(Object.hasOwn(five, 'META')).toBe(false)

  for (const symbol of expectedOneSymbols) expect(one[symbol]).toHaveLength(1)
  for (const symbol of expectedFiveSymbols) expect(five[symbol]).toHaveLength(1)

  expect(one['NVDA']).toEqual([toIntradayBar(m4)])
  expect(one['QQQ']).toEqual([toIntradayBar(m4)])
  expect(one['TSLA']).toEqual([null])
  expect(five['SMH']).toEqual([toIntradayBar(b0)])
  expect(five['XBI']).toEqual([toIntradayBar(b0)])
  expect(five['NVDA']).toEqual([null])
})

test('shadowBars skips unnecessary HTTP calls on timeframe boundaries and preserves holes without synthetic reaggregation', async () => {
  // Session start before first 5m completion: after=-1, through=3 -> 4 1Min bars, 0 5Min bars (no 5Min call)
  const early = await runWithMock(shadowBars(regularDay, -1, 3), (url) => {
    expect(url.searchParams.get('timeframe')).toBe('1Min')
    expect(url.searchParams.get('start')).toBe('2026-03-09T13:30:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-03-09T13:33:00.000Z')
    return Response.json({
      bars: {
        NVDA: [wireBar('2026-03-09T13:30:00Z', 100), wireBar('2026-03-09T13:32:00Z', 102)],
      },
      next_page_token: null,
    })
  })
  expect(Exit.isSuccess(early.exit)).toBe(true)
  expect(early.requests).toHaveLength(1)
  if (Exit.isSuccess(early.exit)) {
    expect(early.exit.value.one['NVDA']).toEqual([
      toIntradayBar(wireBar('2026-03-09T13:30:00Z', 100)),
      null,
      toIntradayBar(wireBar('2026-03-09T13:32:00Z', 102)),
      null,
    ])
    expect(early.exit.value.five['NVDA']).toEqual([])
  }

  // Straddling 120m opening cutoff: after=115, through=124 -> 4 1Min bars (116..119), 2 5Min bars (23, 24)
  const straddle = await runWithMock(shadowBars(regularDay, 115, 124), (url) => {
    const tf = url.searchParams.get('timeframe')
    if (tf === '1Min') {
      expect(url.searchParams.get('start')).toBe('2026-03-09T15:26:00.000Z')
      expect(url.searchParams.get('end')).toBe('2026-03-09T15:29:00.000Z')
      return Response.json({ bars: { NVDA: [wireBar('2026-03-09T15:29:00Z', 140)] }, next_page_token: null })
    }
    expect(tf).toBe('5Min')
    expect(url.searchParams.get('start')).toBe('2026-03-09T15:25:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-03-09T15:30:00.000Z')
    // Return empty 5Min bars even though 1Min had prints -> must NOT synthesize 5Min from 1Min
    return Response.json({ bars: {}, next_page_token: null })
  })
  expect(Exit.isSuccess(straddle.exit)).toBe(true)
  expect(straddle.requests).toHaveLength(2)
  if (Exit.isSuccess(straddle.exit)) {
    expect(straddle.exit.value.one['NVDA']).toEqual([
      null,
      null,
      null,
      toIntradayBar(wireBar('2026-03-09T15:29:00Z', 140)),
    ])
    expect(straddle.exit.value.five['NVDA']).toEqual([null, null])
  }

  // Past 120m cutoff on 5m completion: after=119, through=124 -> 0 1Min calls, 1 5Min bar (index 24)
  const postOpening = await runWithMock(shadowBars(regularDay, 119, 124), (url) => {
    expect(url.searchParams.get('timeframe')).toBe('5Min')
    expect(url.searchParams.get('start')).toBe('2026-03-09T15:30:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-03-09T15:30:00.000Z')
    return Response.json({ bars: { QQQ: [wireBar('2026-03-09T15:30:00Z', 450)] }, next_page_token: null })
  })
  expect(Exit.isSuccess(postOpening.exit)).toBe(true)
  expect(postOpening.requests).toHaveLength(1)
  if (Exit.isSuccess(postOpening.exit)) {
    expect(postOpening.exit.value.one['NVDA']).toEqual([])
    expect(postOpening.exit.value.five['QQQ']).toEqual([toIntradayBar(wireBar('2026-03-09T15:30:00Z', 450))])
  }

  // Quiet minute past 120m cutoff with no 5m completion: after=120, through=121 -> 0 HTTP calls
  const quiet = await runWithMock(shadowBars(regularDay, 120, 121), () => {
    throw new Error('Unexpected HTTP call on quiet minute')
  })
  expect(Exit.isSuccess(quiet.exit)).toBe(true)
  expect(quiet.requests).toHaveLength(0)
  if (Exit.isSuccess(quiet.exit)) {
    expect(quiet.exit.value.one['NVDA']).toEqual([])
    expect(quiet.exit.value.five['QQQ']).toEqual([])
  }
})

test('shadowBars normal and half-day incremental concatenation builds a valid IntradayTape for deterministic core', async () => {
  const assemble = async (day: ShadowSession, cuts: readonly number[]) => {
    const oneAcc = new Map<string, (IntradayBar | null)[]>(expectedOneSymbols.map((s) => [s, []]))
    const fiveAcc = new Map<string, (IntradayBar | null)[]>(expectedFiveSymbols.map((s) => [s, []]))

    let after = -1
    for (const through of cuts) {
      const { exit } = await runWithMock(shadowBars(day, after, through), (url) => {
        const tf = url.searchParams.get('timeframe')
        const stepMs = tf === '1Min' ? 60_000 : 300_000
        const startMs = Date.parse(url.searchParams.get('start') ?? '')
        const endMs = Date.parse(url.searchParams.get('end') ?? '')
        const bars: Record<string, ReturnType<typeof wireBar>[]> = {}
        const target = tf === '1Min' ? ['NVDA', 'QQQ', 'SMH', 'TLT'] : ['SMH', 'NVDA', 'AMD', 'XBI']
        for (const sym of target) {
          const rows: ReturnType<typeof wireBar>[] = []
          for (let t = startMs; t <= endMs; t += stepMs) {
            // Preserve a deterministic gap every 7th bar
            if (((t - day.openMs) / stepMs) % 7 === 3) continue
            rows.push(wireBar(utcInstantFromEpochMillis(t), 100 + ((t - day.openMs) / stepMs) * 0.1))
          }
          bars[sym] = rows
        }
        return Response.json({ bars, next_page_token: null })
      })
      expect(Exit.isSuccess(exit)).toBe(true)
      if (!Exit.isSuccess(exit)) throw new Error('Expected incremental bars success')
      for (const sym of expectedOneSymbols) oneAcc.get(sym)?.push(...(exit.value.one[sym] ?? []))
      for (const sym of expectedFiveSymbols) fiveAcc.get(sym)?.push(...(exit.value.five[sym] ?? []))
      after = through
    }

    const one: Panel = Object.fromEntries(oneAcc)
    const five: Panel = Object.fromEntries(fiveAcc)
    return { one, five }
  }

  const full = await assemble(regularDay, [3, 4, 8, 9, 119, 209, 389])
  expect(full.one['NVDA']).toHaveLength(120)
  expect(full.five['SMH']).toHaveLength(78)
  expect(full.one['NVDA']?.[3]).toBeNull()
  expect(full.five['SMH']?.[3]).toBeNull()

  const short = await assemble(halfDay, [4, 119, 209])
  expect(short.one['NVDA']).toHaveLength(120)
  expect(short.five['SMH']).toHaveLength(42)

  // Verify direct compatibility with deterministic-intraday-core replayIntradayCore (no wrapper needed)
  const tape: IntradayTape = {
    session: halfDay.session,
    minutes: halfDay.minutes,
    previousClose: { NVDA: 120 },
    one: short.one,
    core: short.five,
    sectors: short.five,
  }
  const replay = replayIntradayCore(tape, [], halfDay.minutes - 1)
  expect(replay.streams).toHaveLength(210)
})

test('shadowBars supports multi-page pagination and rejects cyclic, empty, or unbounded pagination', async () => {
  const paged = await runWithMock(shadowBars(regularDay, -1, 4), (url) => {
    const tf = url.searchParams.get('timeframe')
    const token = url.searchParams.get('page_token')
    if (tf === '1Min') {
      if (token === null) {
        return Response.json({
          bars: { NVDA: [wireBar('2026-03-09T13:30:00Z', 100)] },
          next_page_token: 'one-p2',
        })
      }
      expect(token).toBe('one-p2')
      return Response.json({
        bars: { NVDA: [wireBar('2026-03-09T13:34:00Z', 104)], TLT: [wireBar('2026-03-09T13:31:00Z', 90)] },
        next_page_token: null,
      })
    }
    return Response.json({ bars: { SMH: [wireBar('2026-03-09T13:30:00Z', 200)] }, next_page_token: null })
  })
  expect(Exit.isSuccess(paged.exit)).toBe(true)
  expect(paged.requests).toHaveLength(3)
  if (Exit.isSuccess(paged.exit)) {
    expect(paged.exit.value.one['NVDA']).toEqual([
      toIntradayBar(wireBar('2026-03-09T13:30:00Z', 100)),
      null,
      null,
      null,
      toIntradayBar(wireBar('2026-03-09T13:34:00Z', 104)),
    ])
    expect(paged.exit.value.one['TLT']?.[1]).toEqual(toIntradayBar(wireBar('2026-03-09T13:31:00Z', 90)))
  }

  // Real 30-symbol 5Min responses paginate (>3 pages) even when total bars < 2340; preserve exact native slot alignment.
  const decDay: ShadowSession = {
    session: '2026-12-10',
    openMs: nyTime('2026-12-10', '09:30'),
    minutes: 390,
  }
  const fivePages: readonly (readonly [string | null, string | null, Record<string, ReturnType<typeof wireBar>[]>])[] =
    [
      [
        null,
        'five-p2',
        {
          SMH: [wireBar('2026-12-10T16:30:00Z', 240)],
          NVDA: [wireBar('2026-12-10T16:30:00Z', 135)],
        },
      ],
      [
        'five-p2',
        'five-p3',
        {
          NVDA: [wireBar('2026-12-10T16:40:00Z', 137)],
          QQQ: [wireBar('2026-12-10T16:35:00Z', 510)],
        },
      ],
      [
        'five-p3',
        'five-p4',
        {
          XBI: [wireBar('2026-12-10T16:30:00Z', 95), wireBar('2026-12-10T16:45:00Z', 96)],
        },
      ],
      [
        'five-p4',
        null,
        {
          MRNA: [wireBar('2026-12-10T16:45:00Z', 42)],
        },
      ],
    ]
  const multiPageFive = await runWithMock(shadowBars(decDay, 119, 139), (url) => {
    expect(url.searchParams.get('timeframe')).toBe('5Min')
    expect(url.searchParams.get('symbols')).toBe(expectedFiveSymbols.join(','))
    expect(url.searchParams.get('start')).toBe('2026-12-10T16:30:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-12-10T16:45:00.000Z')
    const token = url.searchParams.get('page_token')
    const entry = fivePages.find(([expected]) => expected === token)
    expect(entry).toBeDefined()
    return Response.json({ bars: entry![2], next_page_token: entry![1], feed: 'iex', adjustment: 'split' })
  })
  expect(Exit.isSuccess(multiPageFive.exit)).toBe(true)
  expect(multiPageFive.requests).toHaveLength(4)
  if (Exit.isSuccess(multiPageFive.exit)) {
    expect(multiPageFive.exit.value.one['NVDA']).toEqual([])
    expect(multiPageFive.exit.value.five['NVDA']).toEqual([
      toIntradayBar(wireBar('2026-12-10T16:30:00Z', 135)),
      null,
      toIntradayBar(wireBar('2026-12-10T16:40:00Z', 137)),
      null,
    ])
    expect(multiPageFive.exit.value.five['XBI']).toEqual([
      toIntradayBar(wireBar('2026-12-10T16:30:00Z', 95)),
      null,
      null,
      toIntradayBar(wireBar('2026-12-10T16:45:00Z', 96)),
    ])
    expect(multiPageFive.exit.value.five['MRNA']).toEqual([
      null,
      null,
      null,
      toIntradayBar(wireBar('2026-12-10T16:45:00Z', 42)),
    ])
    expect(multiPageFive.exit.value.five['DDOG']).toEqual([null, null, null, null])
  }

  // Cross-page descending timestamps for the same symbol rejected
  const crossPageOrder = await expectFailure(shadowBars(regularDay, -1, 4), (url) =>
    url.searchParams.get('page_token') === null
      ? Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:34:00Z', 104)] }, next_page_token: 'p2' })
      : Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:31:00Z', 101)] }, next_page_token: null }),
  )
  expect(crossPageOrder.error.stage).toBe('bars')

  // Repeated token cycle
  const cycle = await expectFailure(shadowBars(regularDay, -1, 0), () =>
    Response.json({
      bars: { NVDA: [wireBar('2026-03-09T13:30:00Z', 100)] },
      next_page_token: 'loop',
    }),
  )
  expect(cycle.error.stage).toBe('bars')

  // Empty continuation with non-null token
  const emptyContinue = await expectFailure(shadowBars(regularDay, -1, 0), () =>
    Response.json({ bars: {}, next_page_token: 'empty-next' }),
  )
  expect(emptyContinue.error.stage).toBe('bars')

  // Empty second page
  const emptySecond = await expectFailure(shadowBars(regularDay, -1, 0), (url) =>
    url.searchParams.get('page_token') === null
      ? Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:30:00Z', 100)] }, next_page_token: 'p2' })
      : Response.json({ bars: {}, next_page_token: null }),
  )
  expect(emptySecond.error.stage).toBe('bars')

  // Unbounded pagination (> 64 pages)
  let pageNum = 0
  const unbounded = await expectFailure(shadowBars(regularDay, -1, 119), () => {
    const t = utcInstantFromEpochMillis(regularDay.openMs + pageNum * 60_000)
    pageNum += 1
    return Response.json({
      bars: { NVDA: [wireBar(t, 100 + pageNum)] },
      next_page_token: `tok-${pageNum}`,
    })
  })
  expect(unbounded.error.stage).toBe('bars')
  expect(unbounded.requests).toHaveLength(64)
})

test('shadowBars rejects invalid sessions, invalid indices, future/incomplete/off-grid/misordered bars, and wrong feed', async () => {
  // Invalid sessions and indices fail before any HTTP call
  const invalidCalls = [
    shadowBars({ session: '2026-03-09', openMs: nyTime('2026-03-09', '09:30') + 60_000, minutes: 390 }, -1, 0),
    shadowBars({ session: '2026-03-08', openMs: nyTime('2026-03-08', '09:30'), minutes: 390 }, -1, 0),
    shadowBars(regularDay, -2, 0),
    shadowBars(regularDay, -1, -1),
    shadowBars(regularDay, 4, 4),
    shadowBars(regularDay, 5, 4),
    shadowBars(regularDay, 0.5, 4),
    shadowBars(regularDay, -1, Number.NaN),
    shadowBars(halfDay, 208, 210),
    shadowBars(regularDay, 388, 390),
  ]
  for (const call of invalidCalls) {
    const failed = await expectFailure(call)
    expect(failed.error.stage).toBe('bars')
    expect(failed.requests).toHaveLength(0)
  }

  const badIntradayPayloads: readonly [string, MockHandler][] = [
    // Bar before interval start (09:33 when after=3 starts at 09:34)
    [
      'earlier 1m bar',
      () => Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:33:00Z', 100)] }, next_page_token: null }),
    ],
    // Non-symbol key with empty array must not be silently stripped
    ['non-symbol key', () => Response.json({ bars: { lowercase_bad: [] }, next_page_token: null })],
    // Future/incomplete 1Min bar (09:35 when through=4 only closes through 09:34)
    [
      'future 1m bar',
      () => Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:35:00Z', 100)] }, next_page_token: null }),
    ],
    // Future/incomplete 5Min bar (09:35 when through=4 only closes 09:30 5m bar)
    [
      'future 5m bar',
      (url) =>
        url.searchParams.get('timeframe') === '1Min'
          ? Response.json({ bars: {}, next_page_token: null })
          : Response.json({ bars: { SMH: [wireBar('2026-03-09T13:35:00Z', 200)] }, next_page_token: null }),
    ],
    // Off-grid 5Min timestamp (09:31)
    [
      'off-grid 5m bar',
      (url) =>
        url.searchParams.get('timeframe') === '1Min'
          ? Response.json({ bars: {}, next_page_token: null })
          : Response.json({ bars: { SMH: [wireBar('2026-03-09T13:31:00Z', 200)] }, next_page_token: null }),
    ],
    // Non-zero seconds on 1Min bar
    [
      'sub-minute 1m bar',
      () => Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:34:30Z', 100)] }, next_page_token: null }),
    ],
    // Duplicate / misordered bars across pages
    [
      'misordered 1m bars',
      () =>
        Response.json({
          bars: { NVDA: [wireBar('2026-03-09T13:34:00Z', 100), wireBar('2026-03-09T13:34:00Z', 101)] },
          next_page_token: null,
        }),
    ],
    // Zero volume (violates deterministic-intraday-core checkPanel)
    [
      'zero volume bar',
      () => Response.json({ bars: { NVDA: [wireBar('2026-03-09T13:34:00Z', 100, 0)] }, next_page_token: null }),
    ],
    // VWAP outside [low, high]
    [
      'vwap outside range',
      () =>
        Response.json({
          bars: { NVDA: [{ ...wireBar('2026-03-09T13:34:00Z', 100), vw: 105 }] },
          next_page_token: null,
        }),
    ],
    // Foreign symbol in 1Min response (XBI is 5m-only)
    [
      'foreign symbol in 1m',
      () => Response.json({ bars: { XBI: [wireBar('2026-03-09T13:34:00Z', 90)] }, next_page_token: null }),
    ],
    // Foreign symbol in 5Min response (META is 1m-only)
    [
      'foreign symbol in 5m',
      (url) =>
        url.searchParams.get('timeframe') === '1Min'
          ? Response.json({ bars: {}, next_page_token: null })
          : Response.json({ bars: { META: [wireBar('2026-03-09T13:30:00Z', 500)] }, next_page_token: null }),
    ],
    // Wrong feed
    [
      'wrong feed',
      () =>
        Response.json({
          bars: { NVDA: [wireBar('2026-03-09T13:34:00Z', 100)] },
          next_page_token: null,
          feed: 'sip',
        }),
    ],
    // Wrong timeframe echoed by server
    [
      'wrong timeframe',
      () =>
        Response.json({
          bars: { NVDA: [wireBar('2026-03-09T13:34:00Z', 100)] },
          next_page_token: null,
          timeframe: '5Min',
        }),
    ],
  ]

  for (const [, handler] of badIntradayPayloads) {
    const failed = await expectFailure(shadowBars(regularDay, 3, 4), handler)
    expect(failed.error.stage).toBe('bars')
  }
})

test('enforces credential, endpoint, method, redirect isolation and leaks no secrets or response bodies in errors', async () => {
  // Missing BAYN_ALPACA_* credentials fail closed before HTTP
  const missingCreds = await expectFailure(shadowCalendar('2026-03-09', '2026-03-09'), () => Response.json([]), {})
  expect(missingCreds.error.stage).toBe('config')
  expect(missingCreds.requests).toHaveLength(0)

  // Blank credentials fail before HTTP
  const blankCreds = await expectFailure(
    shadowBars(regularDay, 3, 4),
    () => Response.json({ bars: {}, next_page_token: null }),
    {
      BAYN_ALPACA_KEY_ID: '   ',
      BAYN_ALPACA_SECRET_KEY: coreSecret,
    },
  )
  expect(blankCreds.error.stage).toBe('config')
  expect(blankCreds.requests).toHaveLength(0)

  // Verify fixed GET-only origins, redirect='error', header redaction, and credential usage
  const ok = await runWithMock(shadowCalendar('2026-03-09', '2026-03-09'), () =>
    Response.json([{ date: '2026-03-09', open: '09:30', close: '16:00' }]),
  )
  expect(Exit.isSuccess(ok.exit)).toBe(true)
  expect(ok.requests).toHaveLength(1)
  expect(ok.requests[0]?.method).toBe('GET')
  expect(ok.requests[0]?.url.origin).toBe('https://paper-api.alpaca.markets')
  expect(ok.requests[0]?.keyHeader).toBe(coreKey)
  expect(ok.requests[0]?.secretHeader).toBe(coreSecret)
  expect(ok.requests[0]?.redirect).toBe('error')
  expect(ok.requests[0]?.redactedNames).toContain('apca-api-key-id')
  expect(ok.requests[0]?.redactedNames).toContain('apca-api-secret-key')

  // Verify no secrets or provider response bodies leak in thrown errors across HTTP/JSON/Schema/Feed/Transport failures
  const bodySecret = 'SENTINEL_PROVIDER_BODY_SECRET_4410d'
  const errorCases: readonly MockHandler[] = [
    () => new Response(bodySecret, { status: 302, headers: { location: 'https://evil.example/steal' } }),
    () => new Response(`{"error":"${bodySecret}"}`, { status: 500 }),
    () => new Response(`not-json-${bodySecret}`, { status: 200 }),
    () => Response.json({ bars: { [bodySecret]: 'malformed' }, next_page_token: null }),
    () => Response.json({ bars: {}, next_page_token: null, feed: bodySecret }),
    () => ({ transportError: `dial tcp ${bodySecret} ${coreKey} ${coreSecret}` }),
  ]

  for (const handler of errorCases) {
    const failed = await expectFailure(shadowBars(regularDay, 3, 4), handler)
    const rendered = `${failed.error.message} ${JSON.stringify(failed.error)}`
    expect(rendered).not.toContain(coreKey)
    expect(rendered).not.toContain(coreSecret)
    expect(rendered).not.toContain(bodySecret)
  }
})

test.each([regularDay, halfDay])('v53 reads unadjusted IEX minutes only through the flatten close', async (day) => {
  const last = day.minutes - 6
  const t = utcInstantFromEpochMillis(day.openMs + last * 60_000)
  const { requests, exit } = await runWithMock(v53ShadowOneMinBars(day, ['NVDA', 'IWM', 'NVDA']), () =>
    Response.json({ bars: { IWM: [wireBar(t, 100)] }, adjustment: 'raw', feed: 'iex', next_page_token: null }),
  )
  expect(requests).toHaveLength(1)
  const request = requests[0]!
  expect(request.method).toBe('GET')
  expect(request.url.pathname).toBe('/v2/stocks/bars')
  expect(Object.fromEntries(request.url.searchParams)).toMatchObject({
    symbols: 'IWM,NVDA',
    adjustment: 'raw',
    feed: 'iex',
    timeframe: '1Min',
    start: utcInstantFromEpochMillis(day.openMs),
    end: t,
  })
  if (!Exit.isSuccess(exit)) throw new Error('Expected v53 bars')
  expect(exit.value['IWM']).toHaveLength(last + 1)
  expect(exit.value['IWM']?.[last - 1]).toBeNull()
  expect(exit.value['IWM']?.[last]).toEqual(toIntradayBar(wireBar(t, 100)))
})

test('v53 retries a transient read with the same range and without partial pages from the first attempt', async () => {
  const t = utcInstantFromEpochMillis(regularDay.openMs)
  let attempt = 0
  const { requests, exit } = await runWithMock(v53ShadowOneMinBars(regularDay, ['IWM']), (url) => {
    if (url.searchParams.has('page_token')) return new Response(null, { status: 503 })
    attempt++
    return Response.json({
      bars: { IWM: [wireBar(t, 100 + attempt)] },
      next_page_token: attempt === 1 ? 'next' : null,
    })
  })
  expect(requests).toHaveLength(3)
  expect(requests[2]!.url.href).toBe(requests[0]!.url.href)
  if (!Exit.isSuccess(exit)) throw new Error('Expected v53 retry to succeed')
  expect(exit.value['IWM']?.[0]).toEqual(toIntradayBar(wireBar(t, 102)))
})

test('v53 and v4 retain separate symbol lists and adjustment rules', async () => {
  for (const invalid of [
    v53ShadowOneMinBars(regularDay, []),
    v53ShadowOneMinBars(regularDay, ['SPY']),
    v4ShadowOneMinBars(regularDay, ['IWM'], -1, 0),
  ]) {
    expect((await expectFailure(invalid)).requests).toHaveLength(0)
  }
  const { error, requests } = await expectFailure(v53ShadowOneMinBars(regularDay, ['NVDA']), () =>
    Response.json({ bars: {}, adjustment: 'split', next_page_token: null }),
  )
  expect(requests).toHaveLength(1)
  expect(error.stage).toBe('bars')
})

test('v4ShadowDailyOhlc, v4ShadowOneMinBars, v4ShadowNoiseHistory, and v4ShadowShortableAssets enforce allowlist, half-day scaling, and read-only GETs', async () => {
  // 1. v4ShadowDailyOhlc accepts v4-only symbols and returns sorted PriorSessionDailySummary rows
  const daily = await runWithMock(v4ShadowDailyOhlc(['COHR', 'AAPL'], '2026-03-09', '2026-03-10'), (url) => {
    expect(url.pathname).toBe('/v2/stocks/bars')
    expect(url.searchParams.get('timeframe')).toBe('1Day')
    expect(url.searchParams.get('symbols')).toBe('AAPL,COHR')
    return Response.json({
      bars: {
        AAPL: [
          { t: '2026-03-09T04:00:00Z', o: 220, h: 225, l: 219, c: 224, v: 100000 },
          { t: '2026-03-10T04:00:00Z', o: 224, h: 226, l: 222, c: 225, v: 120000 },
        ],
        COHR: [{ t: '2026-03-09T04:00:00Z', o: 90, h: 93, l: 89, c: 92, v: 50000 }],
      },
      next_page_token: null,
    })
  })
  expect(Exit.isSuccess(daily.exit)).toBe(true)
  if (Exit.isSuccess(daily.exit)) {
    expect(daily.exit.value).toHaveLength(3)
    expect(daily.exit.value[0]).toEqual({
      symbol: 'AAPL',
      sessionDate: '2026-03-09',
      open: 220,
      high: 225,
      low: 219,
      close: 224,
    })
  }

  // 2. v4ShadowOneMinBars fetches afternoon minutes > 120 without any opening-window truncation
  const afternoonBars = await runWithMock(v4ShadowOneMinBars(regularDay, ['COHR', 'QQQ'], 238, 239), (url) => {
    expect(url.searchParams.get('timeframe')).toBe('1Min')
    expect(url.searchParams.get('symbols')).toBe('COHR,QQQ')
    const barTime = utcInstantFromEpochMillis(regularDay.openMs + 239 * 60_000)
    return Response.json({
      bars: {
        COHR: [wireBar(barTime, 105)],
        QQQ: [wireBar(barTime, 500)],
      },
      next_page_token: null,
    })
  })
  expect(Exit.isSuccess(afternoonBars.exit)).toBe(true)
  if (Exit.isSuccess(afternoonBars.exit)) {
    expect(afternoonBars.exit.value['COHR']?.length).toBe(1)
    expect(afternoonBars.exit.value['COHR']?.[0]?.close).toBe(106)
  }

  // 3. v4ShadowNoiseHistory handles 210m half-day proportional bar threshold (107 bars) and emits only checkpoints <= 210
  const christmasEveHalfDay: ShadowSession = {
    session: '2026-12-24',
    openMs: nyTime('2026-12-24', '09:30'),
    minutes: 210,
  }
  const noiseHalf = await runWithMock(v4ShadowNoiseHistory([christmasEveHalfDay]), () => {
    const qqqBars = Array.from({ length: 120 }, (_, i) => {
      const m = i === 0 ? 0 : i
      return wireBar(utcInstantFromEpochMillis(christmasEveHalfDay.openMs + m * 60_000), 500 + m * 0.1)
    })
    const smhBars = Array.from({ length: 120 }, (_, i) =>
      wireBar(utcInstantFromEpochMillis(christmasEveHalfDay.openMs + i * 60_000), 240 + i * 0.05),
    )
    return Response.json({ bars: { QQQ: qqqBars, SMH: smhBars }, next_page_token: null })
  })
  expect(Exit.isSuccess(noiseHalf.exit)).toBe(true)
  if (Exit.isSuccess(noiseHalf.exit)) {
    expect(noiseHalf.exit.value.dailyRows).toHaveLength(2)
    expect(noiseHalf.exit.value.checkpointRows.every((row) => row.minuteFromOpen <= 210)).toBe(true)
    expect(noiseHalf.exit.value.checkpointRows.some((row) => row.minuteFromOpen === 180)).toBe(true)
  }

  // 4. v4ShadowShortableAssets reads /v2/assets/{symbol} strictly via GET and rejects unknown symbols before HTTP
  const assets = await runWithMock(v4ShadowShortableAssets(['COHR', 'QQQ']), (url) => {
    expect(url.origin).toBe('https://paper-api.alpaca.markets')
    const sym = url.pathname.split('/').at(-1)!
    return Response.json({
      symbol: sym,
      status: 'active',
      class: 'us_equity',
      tradable: true,
      marginable: true,
      shortable: true,
      easy_to_borrow: sym === 'QQQ',
    })
  })
  expect(Exit.isSuccess(assets.exit)).toBe(true)
  if (Exit.isSuccess(assets.exit)) {
    expect(assets.exit.value['QQQ']?.easyToBorrow).toBe(true)
    expect(assets.exit.value['COHR']?.easyToBorrow).toBe(false)
    expect(assets.exit.value['QQQ']?.assetHash).toMatch(/^[a-f0-9]{64}$/)
  }

  const rejectedAsset = await expectFailure(v4ShadowShortableAssets(['XOM']))
  expect(rejectedAsset.error.stage).toBe('assets')
  expect(rejectedAsset.requests).toHaveLength(0)
})

test('paperSessionSipBars enforces the 16-minute SIP embargo, skips HTTP without credentials, and fetches raw SIP 1m bars', async () => {
  const calendar = { openAt: '2026-12-18T14:30:00.000Z', closeAt: '2026-12-18T21:00:00.000Z' }
  const session = {
    date: '2026-12-18',
    calendar,
    market: {
      bars: [
        { symbol: 'QQQ', feed: 'iex' as const },
        { symbol: 'AAPL', feed: 'iex' as const },
        { symbol: 'QQQ', feed: 'iex' as const },
        { symbol: 'BTC/USD', feed: 'iex' as const },
      ],
    },
  }
  const runAt = async (nowIso: string, handler: MockHandler, env: Readonly<Record<string, string>> = defaultEnv) =>
    runWithMock(
      TestClock.setTime(Date.parse(nowIso)).pipe(
        Effect.andThen(paperSessionSipBars(session)),
        // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
        Effect.provide(TestClock.layer()),
      ),
      handler,
      env,
    )

  const embargoed = await runAt('2026-12-18T21:15:59.000Z', () => {
    throw new Error('must not request embargoed SIP bars')
  })
  expect(Exit.isSuccess(embargoed.exit)).toBe(true)
  if (Exit.isSuccess(embargoed.exit)) expect(embargoed.exit.value).toEqual([])
  expect(embargoed.requests).toHaveLength(0)

  const unconfigured = await runAt(
    '2026-12-18T21:20:00.000Z',
    () => {
      throw new Error('must not contact network without credentials')
    },
    {},
  )
  expect(Exit.isFailure(unconfigured.exit)).toBe(true)
  expect(unconfigured.requests).toHaveLength(0)

  const fetched = await runAt('2026-12-18T21:20:00.000Z', (url) => {
    expect(url.origin).toBe('https://data.alpaca.markets')
    expect(url.pathname).toBe('/v2/stocks/bars')
    expect(url.searchParams.get('symbols')).toBe('AAPL,QQQ')
    expect(url.searchParams.get('timeframe')).toBe('1Min')
    expect(url.searchParams.get('feed')).toBe('sip')
    expect(url.searchParams.get('adjustment')).toBe('raw')
    expect(url.searchParams.get('start')).toBe('2026-12-18T14:30:00.000Z')
    expect(url.searchParams.get('end')).toBe('2026-12-18T20:59:00.000Z')
    return Response.json({
      bars: {
        AAPL: [{ t: '2026-12-18T14:30:00Z', o: 330, h: 333, l: 330, c: 331.25, vw: 331.5, v: 50000 }],
        QQQ: [{ t: '2026-12-18T14:30:00Z', o: 660, h: 662, l: 659, c: 661.5, vw: 660.75, v: 80000 }],
      },
      next_page_token: null,
      feed: 'sip',
      adjustment: 'raw',
      timeframe: '1Min',
    })
  })
  expect(Exit.isSuccess(fetched.exit)).toBe(true)
  if (Exit.isSuccess(fetched.exit)) {
    expect(fetched.exit.value).toEqual([
      { symbol: 'AAPL', at: '2026-12-18T14:30:00.000Z', feed: 'sip', closeMicros: '331250000' },
      { symbol: 'QQQ', at: '2026-12-18T14:30:00.000Z', feed: 'sip', closeMicros: '661500000' },
    ])
  }
})

test('xenonParityOneMinBars fetches full raw IEX 1m bars for all 17 v52CandidateSymbols and retries transient 503', async () => {
  let attempt = 0
  const lastMinute = regularDay.minutes - 1
  const t = utcInstantFromEpochMillis(regularDay.openMs + lastMinute * 60_000)
  const { requests, exit } = await runWithMock(xenonParityOneMinBars(regularDay), () => {
    attempt += 1
    if (attempt === 1) return new Response(null, { status: 503 })
    return Response.json({
      bars: { NVDA: [wireBar(t, 120)] },
      feed: 'iex',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(requests).toHaveLength(2)
  expect(requests[1]!.url.pathname).toBe('/v2/stocks/bars')
  expect(requests[1]!.url.searchParams.get('symbols')).toBe(v52CandidateSymbols.join(','))
  expect(requests[1]!.url.searchParams.get('feed')).toBe('iex')
  expect(requests[1]!.url.searchParams.get('adjustment')).toBe('raw')
  expect(requests[1]!.url.searchParams.get('end')).toBe(t)
  expect(Exit.isSuccess(exit)).toBe(true)
  if (Exit.isSuccess(exit)) {
    expect(exit.value['NVDA']).toHaveLength(regularDay.minutes)
    expect(exit.value['NVDA']?.[lastMinute]).toEqual(toIntradayBar(wireBar(t, 120)))
  }

  const half = await runWithMock(xenonParityOneMinBars(halfDay), () =>
    Response.json({ bars: {}, feed: 'iex', adjustment: 'raw', timeframe: '1Min', next_page_token: null }),
  )
  expect(Exit.isSuccess(half.exit)).toBe(true)
  if (Exit.isSuccess(half.exit)) {
    expect(half.exit.value['QQQ']).toHaveLength(halfDay.minutes)
  }
})

test('xenonParityPriorHistory builds exact 10-session history snapshot from raw regular-session 1m bars and fails closed', async () => {
  const priorDates = [
    '2026-12-07',
    '2026-12-08',
    '2026-12-09',
    '2026-12-10',
    '2026-12-11',
    '2026-12-14',
    '2026-12-15',
    '2026-12-16',
    '2026-12-17',
    '2026-12-18',
  ]
  const calendarRows = priorDates.map((date) => ({ date, open: '09:30', close: '16:00' }))
  const makeSessionMinuteBars = (
    date: string,
    symIdx: number,
    dayIdx: number,
    dropLastMinute: boolean,
    includePreMarket: boolean,
    includeAfterHours: boolean,
  ) => {
    const openMs = nyTime(date, '09:30')
    const baseOpen = 100 + symIdx + dayIdx
    const rows = []
    if (includePreMarket) {
      rows.push({
        t: utcInstantFromEpochMillis(openMs - 60_000),
        o: baseOpen,
        h: baseOpen + 50,
        l: baseOpen - 50,
        c: baseOpen + 25,
        vw: baseOpen,
        v: 999_999,
      })
    }
    for (let m = 0; m < 200; m += 1) {
      const minute = m === 199 ? 389 : m
      if (dropLastMinute && minute === 389) continue
      const o = baseOpen
      const c = minute === 389 ? baseOpen + 1 : baseOpen
      const h = m === 1 ? baseOpen + 2 : minute === 389 ? baseOpen + 1.5 : baseOpen + 0.5
      const l = m === 2 ? baseOpen - 1 : baseOpen - 0.5
      rows.push({
        t: utcInstantFromEpochMillis(openMs + minute * 60_000),
        o,
        h,
        l,
        c,
        vw: (o + c) / 2,
        v: 100,
      })
    }
    if (includeAfterHours) {
      rows.push({
        t: utcInstantFromEpochMillis(openMs + 390 * 60_000),
        o: baseOpen,
        h: baseOpen + 50,
        l: baseOpen - 50,
        c: baseOpen - 25,
        vw: baseOpen,
        v: 999_999,
      })
    }
    return rows
  }
  const makeChunkBars = (dates: readonly string[], omitLastClose: boolean, chunkDates: readonly string[]) =>
    Object.fromEntries(
      v52CandidateSymbols.map((symbol, i) => [
        symbol,
        dates.flatMap((date) => {
          const dayIdx = priorDates.indexOf(date)
          const posInChunk = chunkDates.indexOf(date)
          const drop = omitLastClose && symbol === v52CandidateSymbols.at(-1) && date === priorDates.at(-1)
          return makeSessionMinuteBars(date, i, dayIdx, drop, posInChunk > 0, posInChunk < chunkDates.length - 1)
        }),
      ]),
    )

  let firstChunkPage1Calls = 0
  const ok = await runWithMock(xenonParityPriorHistory('2026-12-21'), (url) => {
    if (url.pathname === '/v2/calendar') return Response.json(calendarRows)
    expect(url.pathname).toBe('/v2/stocks/bars')
    expect(url.searchParams.get('timeframe')).toBe('1Min')
    expect(url.searchParams.get('adjustment')).toBe('raw')
    expect(url.searchParams.get('symbols')).toBe(v52CandidateSymbols.join(','))
    const startParam = url.searchParams.get('start') ?? ''
    const isFirstChunk = startParam.startsWith('2026-12-07')
    const chunkDates = isFirstChunk ? priorDates.slice(0, 5) : priorDates.slice(5)
    // Simulate transient 503 on page 2 of chunk 1 to verify retry resets accumulators cleanly.
    if (isFirstChunk) {
      if (url.searchParams.has('page_token')) {
        if (firstChunkPage1Calls === 1) return new Response(null, { status: 503 })
        return Response.json({
          bars: makeChunkBars(chunkDates.slice(2), false, chunkDates),
          feed: 'iex',
          adjustment: 'raw',
          timeframe: '1Min',
          next_page_token: null,
        })
      }
      firstChunkPage1Calls += 1
      return Response.json({
        bars: makeChunkBars(chunkDates.slice(0, 2), false, chunkDates),
        feed: 'iex',
        adjustment: 'raw',
        timeframe: '1Min',
        next_page_token: 'page-2',
      })
    }
    return Response.json({
      bars: makeChunkBars(chunkDates, false, chunkDates),
      feed: 'iex',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(firstChunkPage1Calls).toBe(2)
  expect(Exit.isSuccess(ok.exit)).toBe(true)
  if (Exit.isSuccess(ok.exit)) {
    expect(ok.exit.value.lastSymbols).toEqual([...v52CandidateSymbols])
    expect(ok.exit.value.histCloses).toHaveLength(10)
    // Extended-hours 999,999 volume and +/-50 high/low on interior days (e.g. index 1) must be excluded completely.
    expect(ok.exit.value.histCloses[1]![0]).toBe(102)
    expect(ok.exit.value.histRanges[1]![0]).toBeCloseTo((10_000 * (103 - 100)) / 101, 10)
    expect(ok.exit.value.histDvols[1]![0]).toBe(200 * 100 * 102)
  }

  const missingSession = await runWithMock(xenonParityPriorHistory('2026-12-21'), () =>
    Response.json(calendarRows.slice(1)),
  )
  expect(Exit.isFailure(missingSession.exit)).toBe(true)

  const missingCloseMinute = await runWithMock(xenonParityPriorHistory('2026-12-21'), (url) => {
    if (url.pathname === '/v2/calendar') return Response.json(calendarRows)
    const isFirstChunk = (url.searchParams.get('start') ?? '').startsWith('2026-12-07')
    const chunkDates = isFirstChunk ? priorDates.slice(0, 5) : priorDates.slice(5)
    return Response.json({
      bars: makeChunkBars(chunkDates, !isFirstChunk, chunkDates),
      feed: 'iex',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(Exit.isFailure(missingCloseMinute.exit)).toBe(true)

  const makeQuietOpenBars = (chunkDates: readonly string[], openMinuteBySymIndex: (i: number) => number) =>
    Object.fromEntries(
      v52CandidateSymbols.map((symbol, i) => [
        symbol,
        chunkDates.flatMap((date) => {
          const dayIdx = priorDates.indexOf(date)
          const openMs = nyTime(date, '09:30')
          const baseOpen = 100 + i + dayIdx
          const firstMin = date === priorDates.at(-1) ? openMinuteBySymIndex(i) : 0
          const rows = []
          for (let k = 0; k < 200; k += 1) {
            const minute = k === 199 ? 389 : firstMin + k
            rows.push({
              t: utcInstantFromEpochMillis(openMs + minute * 60_000),
              o: baseOpen,
              h: baseOpen + 1,
              l: baseOpen - 0.5,
              c: minute === 389 ? baseOpen + 0.5 : baseOpen,
              vw: baseOpen + 0.25,
              v: 100,
            })
          }
          return rows
        }),
      ]),
    )

  // Minority of symbols with quiet open <= 5m succeeds when >= 9 open at minute 0 and all close exact.
  const quietOk = await runWithMock(xenonParityPriorHistory('2026-12-21'), (url) => {
    if (url.pathname === '/v2/calendar') return Response.json(calendarRows)
    const isFirstChunk = (url.searchParams.get('start') ?? '').startsWith('2026-12-07')
    const chunkDates = isFirstChunk ? priorDates.slice(0, 5) : priorDates.slice(5)
    return Response.json({
      bars: makeQuietOpenBars(chunkDates, (i) => (i < 2 ? 5 : 0)),
      feed: 'iex',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(Exit.isSuccess(quietOk.exit)).toBe(true)

  // Open gap of 6 minutes fails closed.
  const quietTooLate = await runWithMock(xenonParityPriorHistory('2026-12-21'), (url) => {
    if (url.pathname === '/v2/calendar') return Response.json(calendarRows)
    const isFirstChunk = (url.searchParams.get('start') ?? '').startsWith('2026-12-07')
    const chunkDates = isFirstChunk ? priorDates.slice(0, 5) : priorDates.slice(5)
    return Response.json({
      bars: makeQuietOpenBars(chunkDates, (i) => (i === 0 ? 6 : 0)),
      feed: 'iex',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(Exit.isFailure(quietTooLate.exit)).toBe(true)

  // Fewer than ceil(17/2)=9 symbols opening at minute 0 fails closed.
  const quietTooManyDelayed = await runWithMock(xenonParityPriorHistory('2026-12-21'), (url) => {
    if (url.pathname === '/v2/calendar') return Response.json(calendarRows)
    const isFirstChunk = (url.searchParams.get('start') ?? '').startsWith('2026-12-07')
    const chunkDates = isFirstChunk ? priorDates.slice(0, 5) : priorDates.slice(5)
    return Response.json({
      bars: makeQuietOpenBars(chunkDates, (i) => (i < 9 ? 1 : 0)),
      feed: 'iex',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(Exit.isFailure(quietTooManyDelayed.exit)).toBe(true)
})

test('xenonParitySipOneMinBars enforces SIP embargo, fetches raw SIP 1m bars for 390m/210m sessions, and retries transient 503', async () => {
  const runAt = async (nowIso: string, day: ShadowSession, handler: MockHandler) =>
    runWithMock(
      TestClock.setTime(Date.parse(nowIso)).pipe(
        Effect.andThen(xenonParitySipOneMinBars(day)),
        // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
        Effect.provide(TestClock.layer()),
      ),
      handler,
    )

  // Regular close is 2026-03-09 16:00 EDT = 20:00Z; embargo ends at 20:16:00.000Z.
  const embargoed = await runAt('2026-03-09T20:15:59.000Z', regularDay, () => {
    throw new Error('must not request embargoed SIP bars')
  })
  expect(Exit.isSuccess(embargoed.exit)).toBe(true)
  if (Exit.isSuccess(embargoed.exit)) expect(embargoed.exit.value).toBeNull()
  expect(embargoed.requests).toHaveLength(0)

  // Retry test uses the real clock because Effect.retry schedules against Clock.
  let attempt = 0
  const lastMinute = regularDay.minutes - 1
  const t = utcInstantFromEpochMillis(regularDay.openMs + lastMinute * 60_000)
  const fetched = await runWithMock(xenonParitySipOneMinBars(regularDay), () => {
    attempt += 1
    if (attempt === 1) return new Response(null, { status: 503 })
    return Response.json({
      bars: { SMH: [wireBar(t, 240)] },
      feed: 'sip',
      adjustment: 'raw',
      timeframe: '1Min',
      next_page_token: null,
    })
  })
  expect(fetched.requests).toHaveLength(2)
  expect(fetched.requests[1]!.url.pathname).toBe('/v2/stocks/bars')
  expect(fetched.requests[1]!.url.searchParams.get('symbols')).toBe(v52CandidateSymbols.join(','))
  expect(fetched.requests[1]!.url.searchParams.get('feed')).toBe('sip')
  expect(fetched.requests[1]!.url.searchParams.get('adjustment')).toBe('raw')
  expect(fetched.requests[1]!.url.searchParams.get('timeframe')).toBe('1Min')
  expect(fetched.requests[1]!.url.searchParams.get('end')).toBe(t)
  expect(Exit.isSuccess(fetched.exit)).toBe(true)
  if (Exit.isSuccess(fetched.exit) && fetched.exit.value !== null) {
    expect(fetched.exit.value['SMH']).toHaveLength(regularDay.minutes)
    expect(fetched.exit.value['SMH']?.[lastMinute]).toEqual(toIntradayBar(wireBar(t, 240)))
  }

  // Half-day close is 2026-11-27 13:00 EST = 18:00Z; embargo ends at 18:16:00.000Z.
  const half = await runAt('2026-11-27T18:20:00.000Z', halfDay, () =>
    Response.json({ bars: {}, feed: 'sip', adjustment: 'raw', timeframe: '1Min', next_page_token: null }),
  )
  expect(Exit.isSuccess(half.exit)).toBe(true)
  if (Exit.isSuccess(half.exit) && half.exit.value !== null) {
    expect(half.exit.value['QQQ']).toHaveLength(halfDay.minutes)
  }
})

test('opening history uses raw IEX and the previous regular close across a shortened day and weekend', async () => {
  const { exit, requests } = await runWithMock(openingHistory('2026-11-30'), (url) =>
    url.pathname === '/v2/calendar'
      ? Response.json([
          { date: '2026-11-27', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
          { date: '2026-11-30', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
          { date: '2026-12-01', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
        ])
      : Response.json({
          bars: { NVDA: [wireBar('2026-11-27T17:59:00Z', 100)] },
          next_page_token: null,
        }),
  )
  expect(requests).toHaveLength(2)
  expect(Object.fromEntries(requests[1]!.url.searchParams)).toMatchObject({
    feed: 'iex',
    adjustment: 'raw',
    timeframe: '1Min',
    start: '2026-11-27T17:30:00.000Z',
    end: '2026-11-27T17:59:00.000Z',
  })
  if (Exit.isFailure(exit)) throw new Error('opening history failed')
  expect(exit.value?.prior).toEqual([
    expect.objectContaining({ symbol: 'NVDA', minute: -1, eventAt: '2026-11-27T17:59:00.000Z' }),
  ])
})

test('a holiday does not fetch opening bars for the previous trading day', async () => {
  const previous = { date: '2026-12-24', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' }
  const next = { date: '2026-12-28', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' }
  const { requests, exit } = await runWithMock(openingHistory('2026-12-25'), () => Response.json([previous, next]))
  expect(requests).toHaveLength(1)
  expect(requests[0]!.url.searchParams.get('end')).toBe('2027-01-01')
  expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
    status: 'CLOSED',
    previousSession: previous.date,
    nextSession: next.date,
    calendarHash: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  for (const partial of [[], [previous], [next], [previous, { ...next, date: '2026-12-29' }]]) {
    const result = await runWithMock(openingHistory('2026-12-25'), () => Response.json(partial))
    expect(Exit.isFailure(result.exit)).toBe(true)
    expect(result.requests).toHaveLength(1)
  }
})
