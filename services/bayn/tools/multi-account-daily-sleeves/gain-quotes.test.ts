import { expect, test } from 'bun:test'
import { ConfigProvider, Effect, Fiber, Layer, Result } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'
import { OrderSide } from '@/src/execution/contracts'
import { currentEquityMarketProfile as market } from '@/src/jev/markets'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { readGainQuotes } from './gain-quotes'

const at = (s: string) => '2026-12-28T15:31:' + s + 'Z'
const episode = (side = OrderSide.Buy): ClosedEpisode => {
  const fill = {
    id: 'a',
    orderId: 'buy',
    symbol: 'NVDA',
    side,
    at: at('00'),
    quantityAtoms: '2000000000',
    priceAtoms: '100000000000',
    feeMicros: '0',
    realizedMicros: '0',
  }
  return {
    entry: {
      id: 'private-id',
      symbol: fill.symbol,
      side,
      sleeve: 'JEV_V59',
      quantityAtoms: '4000000000',
      signalMicros: null,
      referenceMicros: null,
      holdMinutes: 149,
    },
    entered: [fill, { ...fill, id: 'b', at: at('00.999999999') }],
    exited: [
      {
        ...fill,
        id: 'c',
        side: side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy,
        at: at('21'),
        quantityAtoms: '4000000000',
      },
    ],
  }
}
const quote = (s: string) => ({
  provider: 'alpaca',
  feed: 'iex',
  delay_class: 'real_time_exchange_only',
  source_topic: 'torghut.quotes.v1',
  universe_id: market.universeId,
  universe_symbol_hash: market.universeSymbolHash,
  symbol: 'NVDA',
  schema_version: 1,
  event_at: at(s),
  ingested_at: at(s),
  bid_price: 100.001,
  ask_price: 100.03,
  bid_size: 4,
  ask_size: 3,
  exchange: [100.001, 100.03, 4, 3],
})
const run = (episodes: ClosedEpisode[], reply: (url: URL) => Response) => {
  const mock = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET')
      expect(init?.redirect).toBe('error')
      return Promise.resolve(reply(new URL(input instanceof Request ? input.url : input)))
    },
    { preconnect: fetch.preconnect },
  )
  return readGainQuotes(episodes).pipe(
    Effect.provideService(FetchHttpClient.Fetch, mock),
    // @effect-diagnostics-next-line strictEffectProvide:off -- supply the archive transport and synthetic credentials
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            BAYN_GAIN_CLICKHOUSE_URL: 'https://archive.test',
            BAYN_GAIN_CLICKHOUSE_USERNAME: 'reader',
            BAYN_GAIN_CLICKHOUSE_PASSWORD: 'private-secret',
          }),
        ),
      ),
    ),
    Effect.result,
  )
}
const body = (...rows: unknown[]) => new Response(rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
test('retains fresh shallow marks for risk and certifies only full exit-side depth after all entries', async () => {
  for (const side of [OrderSide.Buy, OrderSide.Sell]) {
    const long = side === OrderSide.Buy
    const result = await Effect.runPromise(
      run([episode(side)], (url) => {
        expect(url.href).not.toContain('private')
        expect(url.searchParams.get('param_start')).toBe(at('00.999999999'))
        expect(url.searchParams.get('param_end')).toBe(at('21'))
        expect(url.searchParams.get('param_symbol')).toBe('NVDA')
        expect(url.searchParams.get('param_topic')).toBe('torghut.quotes.v1')
        const sql = url.searchParams.get('query')
        for (const term of [
          "market_session = 'regular'",
          'argMaxIf((event_ts,ingest_ts,bid_price,ask_price,bid_size,ask_size)',
          'argMax((bid_price,ask_price,bid_size,ask_size)',
          'HAVING countIf(toUnixTimestamp64Nano(ingest_ts) <= tick) > 0',
          'LIMIT 7801',
        ])
          expect(sql).toContain(term)
        expect(sql).not.toContain('AND toUnixTimestamp64Nano(ingest_ts) <= tick')
        return body(
          { ...quote('01'), ingested_at: at('03') },
          { ...quote('06'), bid_size: 3, ask_size: 4, exchange: [100.001, 100.03, 3, 4] },
          quote('06.999999999'),
          { ...quote('11'), ask_price: 99 },
          { ...quote('14'), ingested_at: at('13') },
          { ...quote('17'), bid_size: 0 },
        )
      }),
    )
    const rows = Result.getOrThrow(result)
    expect(rows).toHaveLength(2)
    expect(rows.filter((q) => q.stillDisplayed)).toEqual([
      {
        entryId: 'private-id',
        tickAt: long ? at('03.000') : at('06.000'),
        eventAt: long ? at('01') : at('06'),
        ingestedAt: long ? at('03') : at('06'),
        priceMicros: long ? '100001000' : '100030000',
        oppositePriceMicros: long ? '100030000' : '100001000',
        displayedShares: 4,
        stillDisplayed: true,
      },
    ])
    expect(rows.filter((q) => !q.stillDisplayed)).toMatchObject([
      { displayedShares: 3, tickAt: long ? at('06.000') : at('03.000') },
    ])
  }
})
test('exchange updates certify lagged exit depth without changing any visible sample', async () => {
  for (const side of [OrderSide.Buy, OrderSide.Sell]) {
    const long = side === OrderSide.Buy
    const visible = ['02', '05', '08', '11', '14', '17'].map((t) => ({
      ...quote(t),
      bid_size: 7,
      ask_size: 7,
      exchange: [100.001, 100.03, 7, 7],
    }))
    const updates = [
      [100.001, 100.03, 4, 4],
      [100.002, 100.02, 4, 4],
      long ? [100, 100.03, 7, 7] : [100.001, 100.04, 7, 7],
      long ? [100.002, 100.02, 3, 7] : [100.002, 100.02, 7, 3],
      [100.1, 100.01, 7, 7],
      long ? [100.001, 0, 7, 0] : [0, 100.03, 0, 7],
    ]
    const read = async (rows: unknown[]) =>
      Result.getOrThrow(await Effect.runPromise(run([episode(side)], () => body(...rows))))
    const baseline = await read(visible)
    const marks = await read(visible.map((row, i) => ({ ...row, exchange: updates[i] })))
    expect(marks.map((row) => row.stillDisplayed)).toEqual([true, true, false, false, false, false])
    expect(marks.map((row) => ({ ...row, stillDisplayed: true }))).toEqual([...baseline])
  }
})

test('rejects conflicting ticks, out-of-window observations, wrong routes and partial responses without leaking data', async () => {
  const q = quote('02')
  for (const response of [
    body(q, q),
    body({ ...q, exchange: undefined }),
    body({ ...q, exchange: [100, 101, 7] }),
    body({ ...q, exchange: [100, 101, 7, 8, 9] }),
    body({ ...q, exchange: [100, 101, -1, 1] }),
    body({ ...q, exchange: [100, 101, '7', 7] }),
    body({ ...q, extra: true }),
    body(quote('00.999999999')),
    body(quote('20')),
    body({ ...q, ingested_at: at('03.000000001') }),
    body({ ...q, feed: 'sip' }),
    body({ ...q, symbol: 'QQQ' }),
    body(q, 'private-secret'),
    new Response('private-secret', { status: 403 }),
    new Response('x'.repeat(4 * 1024 * 1024 + 1)),
  ]) {
    const result = await Effect.runPromise(run([episode()], () => response))
    expect(Result.isFailure(result)).toBe(true)
    expect(JSON.stringify(result)).not.toContain('private-secret')
  }
})
test('accepts JEV_V60 and JEV_V61 episodes and rejects JEV_V58 before opening a request', async () => {
  const v60Episode: ClosedEpisode = { ...episode(), entry: { ...episode().entry, sleeve: 'JEV_V60' } }
  const v61Episode: ClosedEpisode = { ...episode(), entry: { ...episode().entry, sleeve: 'JEV_V61' } }
  const v58Episode: ClosedEpisode = { ...episode(), entry: { ...episode().entry, sleeve: 'JEV_V58' } }
  let calls = 0
  const ok = await Effect.runPromise(
    run([v60Episode], () => {
      calls++
      return body(quote('02'))
    }),
  )
  expect(Result.isSuccess(ok)).toBe(true)
  expect(calls).toBe(1)
  const okV61 = await Effect.runPromise(
    run([v61Episode], () => {
      calls++
      return body(quote('02'))
    }),
  )
  expect(Result.isSuccess(okV61)).toBe(true)
  expect(calls).toBe(2)
  const rejected = await Effect.runPromise(
    run([v58Episode], () => {
      calls++
      return body(quote('02'))
    }),
  )
  expect(Result.isFailure(rejected) && rejected.failure.reason).toBe('invalid-input')
  expect(calls).toBe(2)
})

test('skips empty windows and limits the entire day before opening a request', async () => {
  const e = episode()
  let calls = 0
  const read = (xs: ClosedEpisode[]) =>
    Effect.runPromise(
      run(xs, () => {
        calls++
        return new Response('')
      }),
    )
  expect(Result.getOrThrow(await read([]))).toEqual([])
  expect(Result.getOrThrow(await read([{ ...e, exited: [{ ...e.exited[0]!, at: at('03') }] }]))).toEqual([])
  expect(Result.isFailure(await read(Array(17).fill(e)))).toBe(true)
  expect(Result.isFailure(await read([e, e]))).toBe(true)
  expect(Result.isFailure(await read([{ ...e, entry: { ...e.entry, symbol: 'bad' } }]))).toBe(true)
  expect(Result.isFailure(await read([{ ...e, entered: [e.entered[0]!] }]))).toBe(true)
  expect(calls).toBe(0)
})
test('interrupts a stalled archive read and sends no retry or command', async () => {
  let canceled = 0
  const ready = Promise.withResolvers<void>()
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull: () => ready.resolve(),
        cancel: () => {
          canceled++
        },
      },
      { highWaterMark: 0 },
    ),
  )
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(run([episode()], () => response))
      yield* Effect.promise(() => ready.promise)
      yield* TestClock.adjust('10 seconds')
      return yield* Fiber.join(fiber)
      // @effect-diagnostics-next-line strictEffectProvide:off -- test clock drives the deadline
    }).pipe(Effect.provide(TestClock.layer())),
  )
  expect(Result.isFailure(result) && result.failure.reason).toBe('timeout')
  expect(canceled).toBe(1)
})
