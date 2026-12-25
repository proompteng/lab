import { expect, test } from 'bun:test'
import { ConfigProvider, DateTime, Effect, Exit, Layer } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import fc from 'fast-check'

import { intradayLimits } from '@/src/strategy/deterministic-intraday-core/model'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { checkAsyncProperty } from '@/src/testing/property-test-support'
import { utcInstantFromEpochMillis } from '@/src/time'
import { ShadowMarketError, shadowBars, shadowCalendar, type ShadowSession } from './intraday-shadow/market'

const nyTime = (date: string, time: string) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(`${date}T${time}:00Z`, { timeZone: 'America/New_York', adjustForTimeZone: true }),
  )

const oneSymbols = [...new Set([...openingStocks, ...intradayLimits.benchmarks])]
const fiveSymbols = [...new Set(catchupGroups.flatMap((group) => [...group.leaders, ...group.followers]))]

const defaultEnv: Readonly<Record<string, string>> = {
  BAYN_ALPACA_KEY_ID: 'TEST_KEY_ID_PROPERTY',
  BAYN_ALPACA_SECRET_KEY: 'TEST_SECRET_KEY_PROPERTY',
}

const weekdays2026: readonly string[] = (() => {
  const out: string[] = []
  const start = Date.UTC(2026, 0, 5)
  const end = Date.UTC(2026, 11, 30)
  for (let ms = start; ms <= end; ms += 86_400_000) {
    const d = new Date(ms)
    const wd = d.getUTCDay()
    if (wd >= 1 && wd <= 5) out.push(d.toISOString().slice(0, 10))
  }
  return out
})()

const runWithMock = <A>(
  effect: Effect.Effect<A, ShadowMarketError, HttpClient.HttpClient>,
  handler: (url: URL) => Response,
) => {
  const http = HttpClient.make((request, url) => Effect.succeed(HttpClientResponse.fromWeb(request, handler(url))))
  const layer = Layer.merge(
    Layer.succeed(HttpClient.HttpClient, http),
    ConfigProvider.layer(ConfigProvider.fromUnknown(defaultEnv)),
  )
  return Effect.runPromiseExit(
    effect.pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock HTTP property boundary
      Effect.provide(layer),
    ),
  )
}

const expectShadowFailure = (exit: Exit.Exit<unknown, ShadowMarketError>, stage: 'calendar' | 'bars') => {
  expect(Exit.isFailure(exit)).toBe(true)
  if (!Exit.isFailure(exit)) throw new Error('expected ShadowMarketError failure')
  const reason = exit.cause.reasons[0]
  expect(reason?._tag).toBe('Fail')
  if (reason?._tag === 'Fail') {
    expect(reason.error).toBeInstanceOf(ShadowMarketError)
    expect(reason.error.stage).toBe(stage)
  }
}

test('property: shadowCalendar decodes valid weekday 210m/390m sessions and fails closed on every schedule violation', async () => {
  const calendarBatchArb = fc
    .uniqueArray(fc.integer({ min: 0, max: weekdays2026.length - 1 }), { minLength: 1, maxLength: 6 })
    .chain((indices) => {
      const sorted = [...indices].sort((a, b) => a - b)
      return fc.tuple(
        fc.constant(sorted.map((i) => weekdays2026[i]!)),
        fc.array(fc.constantFrom<'13:00' | '16:00'>('13:00', '16:00'), {
          minLength: sorted.length,
          maxLength: sorted.length,
        }),
        fc.constantFrom<'duplicate' | 'unsorted' | 'bad-open' | 'bad-close' | 'weekend' | 'out-of-range' | 'http-500'>(
          'duplicate',
          'unsorted',
          'bad-open',
          'bad-close',
          'weekend',
          'out-of-range',
          'http-500',
        ),
      )
    })

  await checkAsyncProperty(
    'shadow-calendar-contract',
    fc.asyncProperty(calendarBatchArb, async ([dates, closes, fault]) => {
      const start = dates[0]!
      const end = dates.at(-1)!
      const rows = dates.map((date, idx) => ({ date, open: '09:30', close: closes[idx]! }))

      const okExit = await runWithMock(shadowCalendar(start, end), () => Response.json(rows))
      expect(Exit.isSuccess(okExit)).toBe(true)
      if (Exit.isSuccess(okExit)) {
        expect(okExit.value.length).toBe(dates.length)
        for (let i = 0; i < dates.length; i++) {
          const s = okExit.value[i]!
          expect(s.session).toBe(dates[i])
          expect(s.openMs).toBe(nyTime(dates[i]!, '09:30'))
          expect(s.minutes).toBe(closes[i] === '13:00' ? 210 : 390)
        }
      }

      // Adversarial mutation must fail closed with ShadowMarketError(stage='calendar').
      const badExit = await runWithMock(shadowCalendar(start, end), () => {
        switch (fault) {
          case 'http-500':
            return new Response('err', { status: 500 })
          case 'duplicate':
            return Response.json([...rows, rows.at(-1)!])
          case 'unsorted':
            return Response.json(rows.length >= 2 ? [rows[1]!, rows[0]!, ...rows.slice(2)] : [rows[0]!, rows[0]!])
          case 'bad-open':
            return Response.json([{ ...rows[0]!, open: '09:31' }])
          case 'bad-close':
            return Response.json([{ ...rows[0]!, close: '15:00' }])
          case 'weekend':
            return Response.json([{ date: '2026-12-19', open: '09:30', close: '16:00' }])
          case 'out-of-range':
            return Response.json([{ date: '2025-01-02', open: '09:30', close: '16:00' }])
        }
      })
      expectShadowFailure(badExit, 'calendar')
    }),
    40,
  )
})

test('property: shadowBars aligns incremental 1Min/5Min panels across multi-page pagination and fails closed on OHLC, grid, symbol, or token violations', async () => {
  const windowArb = fc
    .record({
      dayIdx: fc.integer({ min: 0, max: weekdays2026.length - 1 }),
      minutes: fc.constantFrom<210 | 390>(210, 390),
      afterMinute: fc.integer({ min: -1, max: 60 }),
      span: fc.integer({ min: 1, max: 15 }),
      basePrice: fc.integer({ min: 20, max: 500 }),
      fault: fc.constantFrom<
        | 'ohlc-low'
        | 'ohlc-high'
        | 'unrequested-symbol'
        | 'repeat-token'
        | 'empty-continuation'
        | 'off-grid'
        | 'wrong-feed'
      >('ohlc-low', 'ohlc-high', 'unrequested-symbol', 'repeat-token', 'empty-continuation', 'off-grid', 'wrong-feed'),
    })
    .map((r) => ({ ...r, throughMinute: Math.min(r.minutes - 1, r.afterMinute + r.span) }))

  await checkAsyncProperty(
    'shadow-bars-pagination-and-fail-closed',
    fc.asyncProperty(windowArb, async ({ dayIdx, minutes, afterMinute, throughMinute, basePrice, fault }) => {
      const sessionDate = weekdays2026[dayIdx]!
      const day: ShadowSession = {
        session: sessionDate,
        openMs: nyTime(sessionDate, '09:30'),
        minutes,
      }

      const expectedOneLen = Math.min(120, throughMinute + 1) - Math.min(120, afterMinute + 1)
      const expectedFiveLen = Math.floor((throughMinute + 1) / 5) - Math.floor((afterMinute + 1) / 5)

      const makeWireBar = (ms: number, price: number) => ({
        t: utcInstantFromEpochMillis(ms),
        o: price,
        h: price + 1.5,
        l: Math.max(0.5, price - 1.5),
        c: price + 0.5,
        vw: price + 0.25,
        v: 1_000,
      })

      const buildPanelBars = (timeframe: '1Min' | '5Min', startMs: number, endMs: number) => {
        const stepMs = timeframe === '1Min' ? 60_000 : 300_000
        const symbols = timeframe === '1Min' ? oneSymbols : fiveSymbols
        const bars: Record<string, ReturnType<typeof makeWireBar>[]> = {}
        for (const sym of symbols) {
          const rows: ReturnType<typeof makeWireBar>[] = []
          for (let t = startMs; t <= endMs; t += stepMs) {
            rows.push(makeWireBar(t, basePrice))
          }
          bars[sym] = rows
        }
        return bars
      }

      // Single-page fetch.
      const singleExit = await runWithMock(shadowBars(day, afterMinute, throughMinute), (url) => {
        const tf = url.searchParams.get('timeframe') as '1Min' | '5Min'
        const startMs = Date.parse(url.searchParams.get('start')!)
        const endMs = Date.parse(url.searchParams.get('end')!)
        return Response.json({
          bars: buildPanelBars(tf, startMs, endMs),
          next_page_token: null,
          feed: 'iex',
          adjustment: 'split',
          timeframe: tf,
        })
      })

      // Multi-page split (split symbols across 2 pages).
      const multiExit = await runWithMock(shadowBars(day, afterMinute, throughMinute), (url) => {
        const tf = url.searchParams.get('timeframe') as '1Min' | '5Min'
        const startMs = Date.parse(url.searchParams.get('start')!)
        const endMs = Date.parse(url.searchParams.get('end')!)
        const full = buildPanelBars(tf, startMs, endMs)
        const keys = Object.keys(full)
        const mid = Math.max(1, Math.floor(keys.length / 2))
        const token = url.searchParams.get('page_token')
        if (token === null) {
          return Response.json({
            bars: Object.fromEntries(keys.slice(0, mid).map((k) => [k, full[k]!])),
            next_page_token: `page-2-${tf}`,
            feed: 'iex',
            adjustment: 'split',
            timeframe: tf,
          })
        }
        return Response.json({
          bars: Object.fromEntries(keys.slice(mid).map((k) => [k, full[k]!])),
          next_page_token: null,
          feed: 'iex',
          adjustment: 'split',
          timeframe: tf,
        })
      })

      expect(Exit.isSuccess(singleExit)).toBe(true)
      expect(Exit.isSuccess(multiExit)).toBe(true)
      if (Exit.isSuccess(singleExit) && Exit.isSuccess(multiExit)) {
        expect(multiExit.value).toEqual(singleExit.value)
        for (const sym of oneSymbols) {
          expect(singleExit.value.one[sym]?.length).toBe(expectedOneLen)
        }
        for (const sym of fiveSymbols) {
          expect(singleExit.value.five[sym]?.length).toBe(expectedFiveLen)
        }
      }

      // Adversarial fault injection on the first non-empty HTTP request must fail closed.
      const faultExit = await runWithMock(shadowBars(day, afterMinute, throughMinute), (url) => {
        const tf = url.searchParams.get('timeframe') as '1Min' | '5Min'
        const startMs = Date.parse(url.searchParams.get('start')!)
        const sym = tf === '1Min' ? oneSymbols[0]! : fiveSymbols[0]!
        const validBar = makeWireBar(startMs, basePrice)
        switch (fault) {
          case 'ohlc-low':
            return Response.json({
              bars: { [sym]: [{ ...validBar, l: validBar.o + 0.1 }] },
              next_page_token: null,
            })
          case 'ohlc-high':
            return Response.json({
              bars: { [sym]: [{ ...validBar, h: validBar.c - 0.1 }] },
              next_page_token: null,
            })
          case 'unrequested-symbol':
            return Response.json({
              bars: { UNREQUESTED: [validBar] },
              next_page_token: null,
            })
          case 'repeat-token':
            return Response.json({
              bars: { [sym]: [validBar] },
              next_page_token: 'stuck-token',
            })
          case 'empty-continuation':
            return Response.json({
              bars: {},
              next_page_token: 'next-after-empty',
            })
          case 'off-grid':
            return Response.json({
              bars: { [sym]: [{ ...validBar, t: utcInstantFromEpochMillis(startMs + 30_000) }] },
              next_page_token: null,
            })
          case 'wrong-feed':
            return Response.json({
              bars: { [sym]: [validBar] },
              next_page_token: null,
              feed: 'sip',
            })
        }
      })
      expectShadowFailure(faultExit, 'bars')
    }),
    35,
  )
})
