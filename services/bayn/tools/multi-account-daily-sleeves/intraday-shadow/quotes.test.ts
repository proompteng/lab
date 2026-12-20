import { describe, expect, test } from 'bun:test'

import { Cause, Clock, ConfigProvider, Deferred, Effect, Exit, Fiber, Option } from 'effect'
import { TestClock } from 'effect/testing'
import { FetchHttpClient, Headers, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'

import { v48EquityMarketProfile } from '@/src/jev/markets'
import {
  ShadowQuoteError,
  maxShadowQuotePages,
  maxShadowQuoteWindowMs,
  shadowQuotePageLimit,
  shadowQuotes,
  shadowIndications,
  shadowAuditQuotes,
  v4AllowedSymbols,
  v4ShadowIndications,
  v4ShadowQuotes,
  v4ShadowAuditQuotes,
  paperFillQuotes,
  type ShadowQuote,
} from './quotes'

const verifySignature: (
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
) => Effect.Effect<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError, HttpClient.HttpClient> = shadowQuotes
void verifySignature

const testKey = 'fixture-macro-core-key-id-9f3a'
const testSecret = 'fixture-macro-core-secret-key-8c2d'

const defaultCredentials = ConfigProvider.fromUnknown({
  BAYN_MACRO_CORE_ALPACA_KEY_ID: testKey,
  BAYN_MACRO_CORE_ALPACA_SECRET_KEY: testSecret,
})

const afterMs = Date.UTC(2026, 11, 10, 14, 35, 0, 0)
const throughMs = Date.UTC(2026, 11, 10, 14, 35, 10, 0)

interface RecordedRequest {
  readonly method: string
  readonly url: URL
  readonly headers: {
    readonly accept: string | undefined
    readonly key: string | undefined
    readonly secret: string | undefined
  }
  readonly redirect: RequestRedirect | undefined
  readonly redactedHeaders: readonly (string | RegExp)[]
}

interface WireQuoteInput {
  readonly t: string
  readonly bp: number
  readonly bs: number
  readonly ap: number
  readonly as: number
  readonly bx?: string
  readonly ax?: string
  readonly c?: readonly string[] | null
  readonly z?: string
  readonly [key: string]: unknown
}

const wireQuote = (t: string, overrides: Partial<WireQuoteInput> = {}): WireQuoteInput => ({
  t,
  bp: 120.5,
  bs: 3,
  ap: 120.55,
  as: 7,
  bx: 'V',
  ax: 'V',
  c: ['R'],
  z: 'C',
  ...overrides,
})

interface ScriptedStep {
  readonly status?: number
  readonly body?: unknown
  readonly rawBody?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly transportError?: boolean
}

const makeMockHttp = (steps: readonly ScriptedStep[]) => {
  const recorded: RecordedRequest[] = []
  let index = 0
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const requestInit = yield* Effect.serviceOption(FetchHttpClient.RequestInit)
      const redactedNames = yield* Headers.CurrentRedactedNames
      recorded.push({
        method: request.method,
        url,
        headers: {
          accept: request.headers['accept'],
          key: request.headers['apca-api-key-id'],
          secret: request.headers['apca-api-secret-key'],
        },
        redirect: Option.isSome(requestInit) ? requestInit.value.redirect : undefined,
        redactedHeaders: redactedNames,
      })
      const step = steps[index]
      index += 1
      if (step === undefined) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: 'unexpected extra request in test',
          }),
        })
      }
      if (step.transportError === true) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: `transport leak ${testKey} ${testSecret}`,
          }),
        })
      }
      const payload = step.rawBody ?? JSON.stringify(step.body ?? { quotes: {}, next_page_token: null })
      return HttpClientResponse.fromWeb(
        request,
        new Response(payload, {
          status: step.status ?? 200,
          headers: {
            'content-type': 'application/json',
            ...step.headers,
          },
        }),
      )
    }),
  )
  return { client, recorded }
}

const latestAt = (mock: ReturnType<typeof makeMockHttp>, names: readonly string[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      yield* clock.setTime(throughMs)
      return yield* shadowIndications(names).pipe(Effect.provideService(Clock.Clock, clock))
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, mock.client),
      Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      Effect.scoped,
    ),
  )

test('the live screen reads one IEX snapshot and cannot replace stale, missing, withdrawn or future prices', async () => {
  const t = new Date(throughMs - 15).toISOString()
  const mock = makeMockHttp([
    {
      body: {
        quotes: {
          AMD: wireQuote(t),
          NVDA: wireQuote(new Date(throughMs - 1001).toISOString()),
          MU: wireQuote(t, { bs: 0 }),
          QQQ: wireQuote('2026-12-10T14:35:10.000000001Z'),
          AVGO: wireQuote(t, { bx: 'Q' }),
          META: wireQuote(t, { c: ['H', 'C'] }),
        },
      },
    },
  ])
  const q = await latestAt(mock, ['AMD', 'NVDA', 'MU', 'QQQ', 'AVGO', 'META', 'TSLA', 'AMD'])
  expect(q['AMD']?.at).toBe(t)
  for (const name of ['NVDA', 'MU', 'QQQ', 'AVGO', 'META', 'TSLA']) expect(q[name]).toBeNull()
  expect(mock.recorded).toHaveLength(1)
  const [call] = mock.recorded
  expect(call?.url.origin + call!.url.pathname).toBe('https://data.alpaca.markets/v2/stocks/quotes/latest')
  expect(call?.url.searchParams.get('feed')).toBe('iex')
  expect(call?.url.searchParams.get('symbols')?.split(',').sort()).toEqual(Object.keys(q).sort())
  expect(call?.url.searchParams.has('start')).toBe(false)
  expect(call?.method).toBe('GET')
  expect(call?.redirect).toBe('error')
})

test.each([
  { quotes: { AMD: [wireQuote(new Date(throughMs).toISOString())] } },
  { quotes: { MU: wireQuote(new Date(throughMs).toISOString()) } },
  { quotes: {}, next_page_token: 'partial' },
])('refuses a misrouted or partial snapshot %#', async (body) => {
  const mock = makeMockHttp([{ body }])
  await expect(latestAt(mock, ['AMD'])).rejects.toThrow()
  expect(mock.recorded).toHaveLength(1)
})

test('a later quote cannot supply or change a frozen indication when the archive catches up', async () => {
  const t = '2026-12-10T14:35:09.800Z'
  const one = wireQuote(t)
  const other = wireQuote('2026-12-10T14:35:09.900Z')
  const mock = makeMockHttp([{ body: { quotes: { AMD: [one, other], QQQ: [other], MU: [one, one] } } }])
  const confirmed = await Effect.runPromise(
    shadowQuotes(['AMD', 'QQQ', 'MU'], afterMs, throughMs, { AMD: t, QQQ: t, MU: t }).pipe(
      Effect.provideService(HttpClient.HttpClient, mock.client),
      Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
    ),
  )
  expect(confirmed['AMD']?.at).toBe(t)
  expect(confirmed['QQQ']).toBeNull()
  expect(confirmed['MU']).toBeNull()
})

test('the indication uses the last update across pages, including a withdrawal; a forward mark uses the first', async () => {
  const first = wireQuote('2026-12-10T14:35:00.200Z')
  const next = wireQuote('2026-12-10T14:35:00.700Z', { ap: 121 })
  const invalid = wireQuote('2026-12-10T14:35:00.800Z', { bs: 0 })
  const steps = [
    { body: { quotes: { AMD: [first], QQQ: [first], MU: [first] }, next_page_token: 'next' } },
    { body: { quotes: { AMD: [next], QQQ: [invalid], MU: [next, { ...next, ap: 122 }] }, next_page_token: null } },
  ]
  const mock = makeMockHttp(steps)
  const latest = await Effect.runPromise(
    shadowQuotes(['AMD', 'QQQ', 'MU'], afterMs, throughMs, { AMD: next.t, QQQ: invalid.t, MU: next.t }).pipe(
      Effect.provideService(HttpClient.HttpClient, mock.client),
      Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
    ),
  )
  expect(mock.recorded).toHaveLength(2)
  expect(latest['AMD']?.at).toBe(next.t)
  expect(latest['QQQ']).toBeNull()
  expect(latest['MU']).toBeNull()
  expect((await runQuotes(['AMD', 'QQQ', 'MU'], afterMs, throughMs, makeMockHttp(steps).client))['AMD']?.at).toBe(
    first.t,
  )
})

const runQuotesExit = (
  symbols: readonly string[],
  startMs: number,
  endMs: number,
  httpClient: HttpClient.HttpClient,
  configProvider: ConfigProvider.ConfigProvider = defaultCredentials,
) =>
  Effect.runPromiseExit(
    shadowQuotes(symbols, startMs, endMs).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(ConfigProvider.ConfigProvider, configProvider),
    ),
  )

const runQuotes = async (
  symbols: readonly string[],
  startMs: number,
  endMs: number,
  httpClient: HttpClient.HttpClient,
  configProvider: ConfigProvider.ConfigProvider = defaultCredentials,
): Promise<Readonly<Record<string, ShadowQuote | null>>> => {
  const exit = await runQuotesExit(symbols, startMs, endMs, httpClient, configProvider)
  if (Exit.isFailure(exit)) {
    throw new Error(`Expected success, got failure: ${Cause.pretty(exit.cause)}`)
  }
  return exit.value
}

const expectShadowQuoteError = (
  exit: Exit.Exit<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError>,
): { readonly error: ShadowQuoteError; readonly rendered: string } => {
  expect(Exit.isFailure(exit)).toBe(true)
  if (!Exit.isFailure(exit)) {
    throw new Error('Expected failure exit')
  }
  const error = Cause.squash(exit.cause)
  expect(error).toBeInstanceOf(ShadowQuoteError)
  if (!(error instanceof ShadowQuoteError)) {
    throw new Error('Expected ShadowQuoteError')
  }
  return { error, rendered: `${Cause.pretty(exit.cause)}\n${JSON.stringify(error)}` }
}

describe('shadowQuotes IEX reader', () => {
  test('issues one fixed batched IEX GET request with expected params, redacted auth, and no redirects', async () => {
    const mock = makeMockHttp([
      {
        body: {
          currency: 'USD',
          quotes: {
            NVDA: [
              wireQuote('2026-12-10T14:35:00.250123456Z', {
                bp: 141.25,
                bs: 4,
                ap: 141.3,
                as: 9,
                extra_provider_field: 'ignored',
              }),
              wireQuote('2026-12-10T14:35:02.000Z', { bp: 141.4, bs: 10, ap: 141.45, as: 11 }),
            ],
            TSLA: [wireQuote('2026-12-10T14:35:01Z', { bp: 350.1, bs: 1, ap: 350.2, as: 2 })],
          },
          next_page_token: null,
        },
      },
    ])

    const result = await runQuotes(['TSLA', 'NVDA', 'NVDA'], afterMs, throughMs, mock.client)

    expect(mock.recorded).toHaveLength(1)
    const req = mock.recorded[0]
    expect(req).toBeDefined()
    if (req === undefined) throw new Error('Expected one request')
    expect(req.method).toBe('GET')
    expect(`${req.url.origin}${req.url.pathname}`).toBe('https://data.alpaca.markets/v2/stocks/quotes')
    expect(req.url.searchParams.get('symbols')).toBe('NVDA,TSLA')
    expect(req.url.searchParams.get('start')).toBe('2026-12-10T14:35:00.000000001Z')
    expect(req.url.searchParams.get('end')).toBe('2026-12-10T14:35:10.000Z')
    expect(req.url.searchParams.get('feed')).toBe('iex')
    expect(req.url.searchParams.get('asof')).toBe('-')
    expect(req.url.searchParams.get('sort')).toBe('asc')
    expect(req.url.searchParams.get('limit')).toBe(String(shadowQuotePageLimit))
    expect(req.url.searchParams.has('page_token')).toBe(false)
    expect(req.headers.accept).toBe('application/json')
    expect(req.headers.key).toBe(testKey)
    expect(req.headers.secret).toBe(testSecret)
    expect(req.redirect).toBe('error')
    expect(req.redactedHeaders).toContain('apca-api-key-id')
    expect(req.redactedHeaders).toContain('apca-api-secret-key')

    // Preserves raw wire RFC3339 timestamps and raw provider sizes without converting to shares.
    expect(result).toEqual({
      NVDA: { at: '2026-12-10T14:35:00.250123456Z', bid: 141.25, ask: 141.3, bidSize: 4, askSize: 9 },
      TSLA: { at: '2026-12-10T14:35:01Z', bid: 350.1, ask: 350.2, bidSize: 1, askSize: 2 },
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result['NVDA'])).toBe(true)
  })

  test('batches all v48EquityMarketProfile.universe symbols in a single request', async () => {
    const mock = makeMockHttp([{ body: { quotes: {}, next_page_token: null } }])
    const result = await runQuotes(v48EquityMarketProfile.universe, afterMs, throughMs, mock.client)

    expect(mock.recorded).toHaveLength(1)
    expect(mock.recorded[0]?.url.searchParams.get('symbols')).toBe(
      [...v48EquityMarketProfile.universe].sort().join(','),
    )
    expect(Object.keys(result).sort()).toEqual([...v48EquityMarketProfile.universe].sort())
    for (const symbol of v48EquityMarketProfile.universe) {
      expect(result[symbol]).toBeNull()
    }
  })

  test('enforces strict nanosecond bounds (afterMs exclusive, throughMs inclusive) across 0..9 fractional digits', async () => {
    const startMs = Date.UTC(2026, 11, 10, 14, 35, 0, 123)
    const endMs = Date.UTC(2026, 11, 10, 14, 35, 10, 456)
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            // Only quotes at <= afterMs and > throughMs -> must produce null (no previous/future).
            AMD: [
              wireQuote('2026-12-10T14:34:59.999999999Z'),
              wireQuote('2026-12-10T14:35:00.123Z'),
              wireQuote('2026-12-10T14:35:00.123000000Z'),
              wireQuote('2026-12-10T14:35:10.456000001Z'),
            ],
            // Exact afterMs + 1ns must be accepted; exact afterMs before it must be skipped.
            NVDA: [
              wireQuote('2026-12-10T14:35:00.123Z', { bp: 100, ap: 101 }),
              wireQuote('2026-12-10T14:35:00.123000001Z', { bp: 102, ap: 103 }),
              wireQuote('2026-12-10T14:35:01Z', { bp: 104, ap: 105 }),
            ],
            // Exact throughMs (inclusive) must be accepted; throughMs + 1ns must be ignored.
            TSLA: [
              wireQuote('2026-12-10T14:35:10.456000000Z', { bp: 200, ap: 201 }),
              wireQuote('2026-12-10T14:35:10.456000001Z', { bp: 202, ap: 203 }),
            ],
          },
          next_page_token: null,
        },
      },
    ])

    const result = await runQuotes(['AMD', 'NVDA', 'TSLA'], startMs, endMs, mock.client)

    expect(mock.recorded[0]?.url.searchParams.get('start')).toBe('2026-12-10T14:35:00.123000001Z')
    expect(mock.recorded[0]?.url.searchParams.get('end')).toBe('2026-12-10T14:35:10.456Z')
    expect(result).toEqual({
      AMD: null,
      NVDA: { at: '2026-12-10T14:35:00.123000001Z', bid: 102, ask: 103, bidSize: 3, askSize: 7 },
      TSLA: { at: '2026-12-10T14:35:10.456000000Z', bid: 200, ask: 201, bidSize: 3, askSize: 7 },
    })
  })

  test.each([
    '2026-12-10T14:35:01Z',
    '2026-12-10T14:35:01.1Z',
    '2026-12-10T14:35:01.12Z',
    '2026-12-10T14:35:01.123Z',
    '2026-12-10T14:35:01.1234Z',
    '2026-12-10T14:35:01.12345Z',
    '2026-12-10T14:35:01.123456Z',
    '2026-12-10T14:35:01.1234567Z',
    '2026-12-10T14:35:01.12345678Z',
    '2026-12-10T14:35:01.123456789Z',
  ])('preserves exact wire timestamp precision %s', async (timestamp) => {
    const mock = makeMockHttp([{ body: { quotes: { QQQ: [wireQuote(timestamp)] }, next_page_token: null } }])
    const result = await runQuotes(['QQQ'], afterMs, throughMs, mock.client)
    expect(result['QQQ']?.at).toBe(timestamp)
  })

  test('handles exact-second boundary timestamps (0 fractional digits) and leap-day timestamps', async () => {
    const leapAfter = Date.UTC(2024, 1, 29, 14, 35, 0, 0)
    const leapThrough = Date.UTC(2024, 1, 29, 14, 35, 10, 0)
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            SPY: [wireQuote('2024-02-29T14:35:00Z'), wireQuote('2024-02-29T14:35:10Z', { bp: 500, ap: 500.01 })],
          },
          next_page_token: null,
        },
      },
    ])

    const result = await runQuotes(['SPY'], leapAfter, leapThrough, mock.client)
    expect(result['SPY']).toEqual({
      at: '2024-02-29T14:35:10Z',
      bid: 500,
      ask: 500.01,
      bidSize: 3,
      askSize: 7,
    })
  })

  test('skips crossed, one-sided, empty, invalid-size, non-IEX, and non-executable quotes while accepting locked quotes', async () => {
    const cleanMock = makeMockHttp([
      {
        body: {
          quotes: {
            NVDA: [
              // Crossed (bid > ask)
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 121.0, ap: 120.99 }),
              // One-sided missing bid
              wireQuote('2026-12-10T14:35:01.100Z', { bp: 0, bs: 0, bx: '', ap: 121.0, as: 5 }),
              // One-sided missing ask
              wireQuote('2026-12-10T14:35:01.200Z', { bp: 120.5, bs: 5, ap: 0, as: 0, ax: '' }),
              // Empty book
              wireQuote('2026-12-10T14:35:01.300Z', { bp: 0, bs: 0, ap: 0, as: 0 }),
              // Zero displayed bid size
              wireQuote('2026-12-10T14:35:01.400Z', { bp: 120.5, bs: 0, ap: 120.55, as: 5 }),
              // Zero displayed ask size
              wireQuote('2026-12-10T14:35:01.500Z', { bp: 120.5, bs: 5, ap: 120.55, as: 0 }),
              // Negative price and fractional size
              wireQuote('2026-12-10T14:35:01.600Z', { bp: -120.5, bs: 5, ap: 120.55, as: 5 }),
              wireQuote('2026-12-10T14:35:01.700Z', { bp: 120.5, bs: 1.5, ap: 120.55, as: 5 }),
              // Non-IEX exchange code
              wireQuote('2026-12-10T14:35:01.800Z', { bp: 120.5, bs: 5, ap: 120.55, as: 5, bx: 'Q', ax: 'V' }),
              // Non-executable conditions
              wireQuote('2026-12-10T14:35:01.850Z', { c: ['C'] }),
              wireQuote('2026-12-10T14:35:01.860Z', { c: ['N'] }),
              wireQuote('2026-12-10T14:35:01.870Z', { c: ['L'] }),
              wireQuote('2026-12-10T14:35:01.880Z', { c: ['Z'] }),
              wireQuote('2026-12-10T14:35:01.890Z', { c: ['4'] }),
              wireQuote('2026-12-10T14:35:01.900Z', { c: ['R', 'N'] }),
              // Locked noncrossed book (bid === ask) -> eligible
              wireQuote('2026-12-10T14:35:02.000Z', { bp: 120.5, bs: 2, ap: 120.5, as: 8, c: ['R'] }),
            ],
            AMD: [
              // Only crossed and non-executable quotes -> produces null (true miss)
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 150.05, ap: 150.0 }),
              wireQuote('2026-12-10T14:35:02.000Z', { c: ['N'] }),
            ],
            // Omitted optional bx/ax/c/z fields are accepted when book is valid.
            META: [{ t: '2026-12-10T14:35:03.000Z', bp: 600.1, bs: 12, ap: 600.2, as: 15 }],
            MU: [wireQuote('2026-12-10T14:35:03.500Z', { bp: 99.1, bs: 6, ap: 99.2, as: 4, c: ['O'] })],
            NFLX: [wireQuote('2026-12-10T14:35:04.000Z', { bp: 900.0, bs: 1, ap: 900.5, as: 2, c: [' '] })],
            PLTR: [wireQuote('2026-12-10T14:35:04.500Z', { bp: 70.0, bs: 10, ap: 70.05, as: 20, c: null })],
          },
        },
      },
    ])

    const result = await runQuotes(['NVDA', 'AMD', 'META', 'MU', 'NFLX', 'PLTR'], afterMs, throughMs, cleanMock.client)

    expect(result).toEqual({
      AMD: null,
      META: { at: '2026-12-10T14:35:03.000Z', bid: 600.1, ask: 600.2, bidSize: 12, askSize: 15 },
      MU: { at: '2026-12-10T14:35:03.500Z', bid: 99.1, ask: 99.2, bidSize: 6, askSize: 4 },
      NFLX: { at: '2026-12-10T14:35:04.000Z', bid: 900.0, ask: 900.5, bidSize: 1, askSize: 2 },
      NVDA: { at: '2026-12-10T14:35:02.000Z', bid: 120.5, ask: 120.5, bidSize: 2, askSize: 8 },
      PLTR: { at: '2026-12-10T14:35:04.500Z', bid: 70.0, ask: 70.05, bidSize: 10, askSize: 20 },
    })
  })

  test('paginates across multiple symbols without overwriting first eligible quote and preserves true misses', async () => {
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            AMD: [wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.1, ap: 130.2 })],
          },
          next_page_token: 'page-2',
        },
      },
      {
        body: {
          quotes: {
            AMD: [wireQuote('2026-12-10T14:35:02.000Z', { bp: 131.0, ap: 131.1 })],
            NVDA: [wireQuote('2026-12-10T14:35:01.500Z', { bp: 0, bs: 0, ap: 141.0, as: 5 })],
          },
          next_page_token: 'page-3',
        },
      },
      {
        body: {
          quotes: {
            NVDA: [wireQuote('2026-12-10T14:35:03.000Z', { bp: 140.5, ap: 140.55 })],
            TSLA: [],
          },
          next_page_token: null,
        },
      },
    ])

    const result = await runQuotes(['AMD', 'NVDA', 'TSLA'], afterMs, throughMs, mock.client)

    expect(mock.recorded).toHaveLength(3)
    expect(mock.recorded[0]?.url.searchParams.get('page_token')).toBeNull()
    expect(mock.recorded[1]?.url.searchParams.get('page_token')).toBe('page-2')
    expect(mock.recorded[2]?.url.searchParams.get('page_token')).toBe('page-3')
    expect(result).toEqual({
      AMD: { at: '2026-12-10T14:35:01.000Z', bid: 130.1, ask: 130.2, bidSize: 3, askSize: 7 },
      NVDA: { at: '2026-12-10T14:35:03.000Z', bid: 140.5, ask: 140.55, bidSize: 3, askSize: 7 },
      TSLA: null,
    })
  })

  test('stops paginating early once every requested symbol is resolved past its first eligible timestamp', async () => {
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            AMD: [
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.0, ap: 130.1 }),
              wireQuote('2026-12-10T14:35:01.001Z', { bp: 130.2, ap: 130.3 }),
            ],
            NVDA: [
              wireQuote('2026-12-10T14:35:01.100Z', { bp: 140.0, ap: 140.1 }),
              wireQuote('2026-12-10T14:35:01.101Z', { bp: 140.2, ap: 140.3 }),
            ],
          },
          next_page_token: 'unneeded-page-2',
        },
      },
    ])

    const result = await runQuotes(['AMD', 'NVDA'], afterMs, throughMs, mock.client)

    expect(mock.recorded).toHaveLength(1)
    expect(result['AMD']?.bid).toBe(130.0)
    expect(result['NVDA']?.bid).toBe(140.0)
  })

  test('succeeds on the final allowed page when all remaining symbols resolve or pagination ends', async () => {
    const prefixSteps = (): ScriptedStep[] =>
      Array.from({ length: maxShadowQuotePages - 1 }, (_, i) => ({
        body: {
          quotes: {
            AMD: [wireQuote(`2026-12-10T14:35:00.${String(i + 1).padStart(3, '0')}Z`, { bp: 130 + i, ap: 130.1 + i })],
          },
          next_page_token: `tok-${i + 1}`,
        },
      }))

    const resolvedMock = makeMockHttp([
      ...prefixSteps(),
      {
        body: {
          quotes: {
            NVDA: [
              wireQuote('2026-12-10T14:35:09.500Z', { bp: 140.5, ap: 140.6 }),
              wireQuote('2026-12-10T14:35:09.501Z', { bp: 140.7, ap: 140.8 }),
            ],
          },
          next_page_token: 'extra-not-needed',
        },
      },
    ])
    const resolved = await runQuotes(['AMD', 'NVDA'], afterMs, throughMs, resolvedMock.client)

    expect(resolvedMock.recorded).toHaveLength(maxShadowQuotePages)
    expect(resolved['AMD']?.bid).toBe(130)
    expect(resolved['NVDA']?.bid).toBe(140.5)

    const endedMock = makeMockHttp([
      ...prefixSteps(),
      {
        body: {
          quotes: {
            NVDA: [wireQuote('2026-12-10T14:35:09.500Z', { bp: 140.5, ap: 140.6 })],
          },
          next_page_token: null,
        },
      },
    ])
    const ended = await runQuotes(['AMD', 'NVDA'], afterMs, throughMs, endedMock.client)

    expect(endedMock.recorded).toHaveLength(maxShadowQuotePages)
    expect(ended['AMD']?.bid).toBe(130)
    expect(ended['NVDA']?.bid).toBe(140.5)
  })

  test('fails distinctly when pagination exceeds maxShadowQuotePages with unresolved or unconfirmed symbols', async () => {
    const steps: ScriptedStep[] = Array.from({ length: maxShadowQuotePages }, (_, i) => ({
      body: {
        quotes: {
          AMD: [wireQuote(`2026-12-10T14:35:00.${String(i + 1).padStart(3, '0')}Z`, { bp: 130 + i, ap: 130.1 + i })],
        },
        next_page_token: `tok-${i + 1}`,
      },
    }))
    const mock = makeMockHttp(steps)
    const exit = await runQuotesExit(['AMD', 'NVDA'], afterMs, throughMs, mock.client)

    expect(mock.recorded).toHaveLength(maxShadowQuotePages)
    const { error, rendered } = expectShadowQuoteError(exit)
    expect(error.reason).toBe('pagination')
    expect(rendered).not.toContain('tok-')

    const unconfirmedSteps = steps.slice(0, -1)
    unconfirmedSteps.push({
      body: {
        quotes: {
          NVDA: [wireQuote('2026-12-10T14:35:09.500Z', { bp: 140.5, ap: 140.6 })],
        },
        next_page_token: 'tok-unconfirmed-tie-check',
      },
    })
    const unconfirmedMock = makeMockHttp(unconfirmedSteps)
    const unconfirmedExit = await runQuotesExit(['AMD', 'NVDA'], afterMs, throughMs, unconfirmedMock.client)

    expect(unconfirmedMock.recorded).toHaveLength(maxShadowQuotePages)
    const unconfirmedFailure = expectShadowQuoteError(unconfirmedExit)
    expect(unconfirmedFailure.error.reason).toBe('pagination')
    expect(unconfirmedFailure.rendered).not.toContain('tok-')
  })

  test('handles dense opening-window IEX timestamps with nanosecond precision', async () => {
    const openAfter = Date.UTC(2026, 11, 11, 14, 30, 0, 0)
    const openThrough = Date.UTC(2026, 11, 11, 14, 30, 10, 0)
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            AMD: [wireQuote('2026-12-11T14:30:00.050112345Z', { bp: 132.1, bs: 100, ap: 132.15, as: 200 })],
            NVDA: [wireQuote('2026-12-11T14:30:00.025998877Z', { bp: 141.5, bs: 300, ap: 141.52, as: 100 })],
            QQQ: [wireQuote('2026-12-11T14:30:00.010064202Z', { bp: 521.4, bs: 400, ap: 521.41, as: 500 })],
          },
          next_page_token: null,
        },
      },
    ])

    const result = await runQuotes(['QQQ', 'NVDA', 'AMD'], openAfter, openThrough, mock.client)
    expect(result).toEqual({
      AMD: { at: '2026-12-11T14:30:00.050112345Z', bid: 132.1, ask: 132.15, bidSize: 100, askSize: 200 },
      NVDA: { at: '2026-12-11T14:30:00.025998877Z', bid: 141.5, ask: 141.52, bidSize: 300, askSize: 100 },
      QQQ: { at: '2026-12-11T14:30:00.010064202Z', bid: 521.4, ask: 521.41, bidSize: 400, askSize: 500 },
    })
  })

  test('fails on pagination token loops and empty continuations', async () => {
    const loopMock = makeMockHttp([
      {
        body: { quotes: { AMD: [wireQuote('2026-12-10T14:35:01.000Z')] }, next_page_token: 'repeat-tok' },
      },
      {
        body: { quotes: { AMD: [wireQuote('2026-12-10T14:35:02.000Z')] }, next_page_token: 'repeat-tok' },
      },
    ])
    const loopExit = await runQuotesExit(['AMD', 'NVDA'], afterMs, throughMs, loopMock.client)
    const loopFailure = expectShadowQuoteError(loopExit)
    expect(loopFailure.error.reason).toBe('pagination')
    expect(loopFailure.rendered).not.toContain('repeat-tok')

    const emptyContMock = makeMockHttp([{ body: { quotes: {}, next_page_token: 'secret-token-123' } }])
    const emptyExit = await runQuotesExit(['AMD'], afterMs, throughMs, emptyContMock.client)
    const emptyFailure = expectShadowQuoteError(emptyExit)
    expect(emptyFailure.error.reason).toBe('pagination')
    expect(emptyFailure.rendered).not.toContain('secret-token-123')
  })

  test('fails closed on unrequested symbols (wrong symbol or prototype key)', async () => {
    for (const badBody of [
      { quotes: { AAPL: [wireQuote('2026-12-10T14:35:01.000Z')] }, next_page_token: null },
      {
        quotes: {
          NVDA: [wireQuote('2026-12-10T14:35:01.000Z')],
          SPY: [],
        },
        next_page_token: null,
      },
    ]) {
      const mock = makeMockHttp([{ body: badBody }])
      const exit = await runQuotesExit(['NVDA'], afterMs, throughMs, mock.client)
      const { error } = expectShadowQuoteError(exit)
      expect(error.reason).toBe('response')
    }

    const protoMock = makeMockHttp([{ rawBody: '{"quotes":{"__proto__":[]},"next_page_token":null}' }])
    const protoExit = await runQuotesExit(['NVDA'], afterMs, throughMs, protoMock.client)
    expect(expectShadowQuoteError(protoExit).error.reason).toBe('response')
  })

  test('fails closed on decreasing timestamps within or across pages while marking equal-ns forward ties null', async () => {
    const equalMock = makeMockHttp([
      {
        body: {
          quotes: {
            NVDA: [
              wireQuote('2026-12-10T14:35:01.000000500Z', { bp: 140.1, ap: 140.2 }),
              wireQuote('2026-12-10T14:35:01.000000500Z', { bp: 140.3, ap: 140.4 }),
            ],
          },
          next_page_token: null,
        },
      },
    ])
    const equalResult = await runQuotes(['NVDA'], afterMs, throughMs, equalMock.client)
    expect(equalResult['NVDA']).toBeNull()

    const samePageMock = makeMockHttp([
      {
        body: {
          quotes: {
            NVDA: [wireQuote('2026-12-10T14:35:01.000000500Z'), wireQuote('2026-12-10T14:35:01.000000499Z')],
          },
          next_page_token: null,
        },
      },
    ])
    const samePageExit = await runQuotesExit(['NVDA'], afterMs, throughMs, samePageMock.client)
    expect(expectShadowQuoteError(samePageExit).error.reason).toBe('response')

    const crossPageMock = makeMockHttp([
      {
        body: {
          quotes: { AMD: [wireQuote('2026-12-10T14:35:02.000Z')] },
          next_page_token: 'p2',
        },
      },
      {
        body: {
          quotes: {
            AMD: [wireQuote('2026-12-10T14:35:01.999999999Z')],
            NVDA: [wireQuote('2026-12-10T14:35:03.000Z')],
          },
          next_page_token: null,
        },
      },
    ])
    const crossPageExit = await runQuotesExit(['AMD', 'NVDA'], afterMs, throughMs, crossPageMock.client)
    expect(expectShadowQuoteError(crossPageExit).error.reason).toBe('response')
  })

  test('fails closed per symbol on same-page forward ties without falling back to later untied quotes', async () => {
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            // Two conflicting eligible quotes at the first eligible ns, followed by a clean later quote -> null.
            AMD: [
              wireQuote('2026-12-10T14:35:01.000000100Z', { bp: 130.1, ap: 130.2 }),
              wireQuote('2026-12-10T14:35:01.000000100Z', { bp: 130.5, ap: 130.6 }),
              wireQuote('2026-12-10T14:35:02.000000000Z', { bp: 131.0, ap: 131.1 }),
            ],
            // Equal-ns different RFC3339 fractional formatting with different size -> null, no fallback.
            META: [
              wireQuote('2026-12-10T14:35:01.2Z', { bp: 600.0, bs: 2, ap: 600.1, as: 4 }),
              wireQuote('2026-12-10T14:35:01.200000000Z', { bp: 600.0, bs: 9, ap: 600.1, as: 4 }),
              wireQuote('2026-12-10T14:35:03.000Z', { bp: 601.0, ap: 601.1 }),
            ],
            // Eligible followed by withdrawal at exact same ns -> null, no fallback.
            MU: [
              wireQuote('2026-12-10T14:35:01.300Z', { bp: 99.1, ap: 99.2 }),
              wireQuote('2026-12-10T14:35:01.300Z', { bp: 0, bs: 0, ap: 0, as: 0 }),
              wireQuote('2026-12-10T14:35:02.300Z', { bp: 99.5, ap: 99.6 }),
            ],
            // Non-executable update followed by eligible quote at exact same ns -> null, no fallback.
            NFLX: [
              wireQuote('2026-12-10T14:35:01.400Z', { bp: 900.0, ap: 900.1, c: ['N'] }),
              wireQuote('2026-12-10T14:35:01.400Z', { bp: 900.0, ap: 900.1, c: ['R'] }),
              wireQuote('2026-12-10T14:35:02.400Z', { bp: 901.0, ap: 901.1 }),
            ],
            // Earlier tied ineligible-only quotes do not block a strictly later untied eligible quote.
            NVDA: [
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 141.0, ap: 140.9 }),
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 0, bs: 0, ap: 0, as: 0 }),
              wireQuote('2026-12-10T14:35:01.500Z', { bp: 140.5, ap: 140.6 }),
            ],
            // Untied first eligible quote stays valid even when a strictly later timestamp ties.
            PLTR: [
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 70.1, ap: 70.2 }),
              wireQuote('2026-12-10T14:35:02.000Z', { bp: 70.5, ap: 70.6 }),
              wireQuote('2026-12-10T14:35:02.000Z', { bp: 70.8, ap: 70.9 }),
            ],
            // Tie at exact inclusive throughMs boundary fails closed; missing symbol stays null.
            QQQ: [
              wireQuote('2026-12-10T14:35:10.000Z', { bp: 520.0, ap: 520.1 }),
              wireQuote('2026-12-10T14:35:10.000000000Z', { bp: 520.2, ap: 520.3 }),
            ],
            // Exact throughMs untied quote confirmed by out-of-window later timestamp stays valid.
            SPY: [
              wireQuote('2026-12-10T14:35:10.000Z', { bp: 590.0, ap: 590.1 }),
              wireQuote('2026-12-10T14:35:10.000000001Z', { bp: 590.5, ap: 590.6 }),
            ],
          },
          next_page_token: null,
        },
      },
    ])

    const result = await runQuotes(
      ['AMD', 'META', 'MU', 'NFLX', 'NVDA', 'PLTR', 'QQQ', 'SPY', 'TSLA'],
      afterMs,
      throughMs,
      mock.client,
    )

    expect(mock.recorded).toHaveLength(1)
    expect(result).toEqual({
      AMD: null,
      META: null,
      MU: null,
      NFLX: null,
      NVDA: { at: '2026-12-10T14:35:01.500Z', bid: 140.5, ask: 140.6, bidSize: 3, askSize: 7 },
      PLTR: { at: '2026-12-10T14:35:01.000Z', bid: 70.1, ask: 70.2, bidSize: 3, askSize: 7 },
      QQQ: null,
      SPY: { at: '2026-12-10T14:35:10.000Z', bid: 590.0, ask: 590.1, bidSize: 3, askSize: 7 },
      TSLA: null,
    })
  })

  test('detects cross-page forward ties, confirms untied candidates on later pages, and isolates batch symbols', async () => {
    const resolvedEarlyMock = makeMockHttp([
      {
        body: {
          quotes: {
            // Candidate ends page 1; conflicting tie starts page 2 -> must fetch page 2 and return null.
            AMD: [wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.1, ap: 130.2 })],
            // Confirmed untied on page 1 by strictly later row.
            META: [
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 600.1, ap: 600.2 }),
              wireQuote('2026-12-10T14:35:01.000000001Z', { bp: 600.3, ap: 600.4 }),
            ],
            // Candidate ends page 1; withdrawal at same ns starts page 2 -> null, no fallback.
            MU: [wireQuote('2026-12-10T14:35:01.100Z', { bp: 99.1, ap: 99.2 })],
            // Ineligible ends page 1; eligible at exact same ns starts page 2 -> null, no fallback.
            NFLX: [wireQuote('2026-12-10T14:35:01.200Z', { bp: 900.0, ap: 900.1, c: ['L'] })],
            // Candidate ends page 1; strictly later row starts page 2 -> confirmed untied.
            NVDA: [wireQuote('2026-12-10T14:35:01.300Z', { bp: 140.5, ap: 140.6 })],
          },
          next_page_token: 'page-2',
        },
      },
      {
        body: {
          quotes: {
            AMD: [
              wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.9, ap: 131.0 }),
              wireQuote('2026-12-10T14:35:02.000Z', { bp: 131.5, ap: 131.6 }),
            ],
            MU: [
              wireQuote('2026-12-10T14:35:01.100Z', { bp: 0, bs: 0, ap: 0, as: 0 }),
              wireQuote('2026-12-10T14:35:02.100Z', { bp: 99.8, ap: 99.9 }),
            ],
            NFLX: [
              wireQuote('2026-12-10T14:35:01.200Z', { bp: 900.0, ap: 900.1 }),
              wireQuote('2026-12-10T14:35:02.200Z', { bp: 901.0, ap: 901.1 }),
            ],
            NVDA: [wireQuote('2026-12-10T14:35:01.300000001Z', { bp: 140.9, ap: 141.0 })],
          },
          next_page_token: 'unneeded-page-3',
        },
      },
    ])

    const resolvedEarly = await runQuotes(
      ['AMD', 'META', 'MU', 'NFLX', 'NVDA'],
      afterMs,
      throughMs,
      resolvedEarlyMock.client,
    )

    expect(resolvedEarlyMock.recorded).toHaveLength(2)
    expect(resolvedEarly).toEqual({
      AMD: null,
      META: { at: '2026-12-10T14:35:01.000Z', bid: 600.1, ask: 600.2, bidSize: 3, askSize: 7 },
      MU: null,
      NFLX: null,
      NVDA: { at: '2026-12-10T14:35:01.300Z', bid: 140.5, ask: 140.6, bidSize: 3, askSize: 7 },
    })

    // Non-adjacent cross-page tie plus true missing symbol across full pagination.
    const acrossGapMock = makeMockHttp([
      {
        body: {
          quotes: {
            AMD: [wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.1, ap: 130.2 })],
            NVDA: [wireQuote('2026-12-10T14:35:01.500Z', { bp: 140.1, ap: 140.2 })],
          },
          next_page_token: 'p2',
        },
      },
      {
        body: {
          quotes: {
            NVDA: [wireQuote('2026-12-10T14:35:02.000Z', { bp: 140.8, ap: 140.9 })],
          },
          next_page_token: 'p3',
        },
      },
      {
        body: {
          quotes: {
            AMD: [wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.7, ap: 130.8 })],
          },
          next_page_token: null,
        },
      },
    ])

    const acrossGap = await runQuotes(['AMD', 'NVDA', 'TSLA'], afterMs, throughMs, acrossGapMock.client)

    expect(acrossGapMock.recorded).toHaveLength(3)
    expect(acrossGap).toEqual({
      AMD: null,
      NVDA: { at: '2026-12-10T14:35:01.500Z', bid: 140.1, ask: 140.2, bidSize: 3, askSize: 7 },
      TSLA: null,
    })

    // Strict transport/status/ordering errors while confirming a candidate on page 2 still fail closed.
    const page2ErrorMock = makeMockHttp([
      {
        body: {
          quotes: { AMD: [wireQuote('2026-12-10T14:35:01.000Z', { bp: 130.1, ap: 130.2 })] },
          next_page_token: 'p2',
        },
      },
      { status: 503 },
    ])
    const page2ErrorExit = await runQuotesExit(['AMD'], afterMs, throughMs, page2ErrorMock.client)
    expect(page2ErrorMock.recorded).toHaveLength(2)
    expect(expectShadowQuoteError(page2ErrorExit).error.reason).toBe('status')
  })

  test('preserves latest indication rules across same-page and cross-page ties and later untied updates', async () => {
    const t1 = '2026-12-10T14:35:01.000Z'
    const t2 = '2026-12-10T14:35:02.000Z'
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            // Cross-page tie at latest timestamp -> null.
            AMD: [wireQuote(t1, { bp: 130.1, ap: 130.2 })],
            // Earlier tie recovered by strictly later untied update -> latest quote wins.
            NVDA: [wireQuote(t1, { bp: 140.1, ap: 140.2 }), wireQuote(t1, { bp: 140.3, ap: 140.4 })],
            // Untied quote followed by withdrawal -> null.
            QQQ: [wireQuote(t1, { bp: 520.0, ap: 520.1 })],
          },
          next_page_token: 'p2',
        },
      },
      {
        body: {
          quotes: {
            AMD: [wireQuote(t1, { bp: 130.5, ap: 130.6 })],
            NVDA: [wireQuote(t2, { bp: 141.0, ap: 141.1 })],
            QQQ: [wireQuote(t2, { bp: 0, bs: 0, ap: 0, as: 0 })],
          },
          next_page_token: null,
        },
      },
    ])

    const latest = await Effect.runPromise(
      shadowQuotes(['AMD', 'NVDA', 'QQQ', 'TSLA'], afterMs, throughMs, { AMD: t1, NVDA: t2, QQQ: t2, TSLA: t2 }).pipe(
        Effect.provideService(HttpClient.HttpClient, mock.client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      ),
    )

    expect(mock.recorded).toHaveLength(2)
    expect(latest).toEqual({
      AMD: null,
      NVDA: { at: t2, bid: 141.0, ask: 141.1, bidSize: 3, askSize: 7 },
      QQQ: null,
      TSLA: null,
    })
  })

  test.each([
    '2026-02-29T14:35:01Z',
    '2026-04-31T14:35:01Z',
    '2026-12-10T24:00:00Z',
    '2026-12-10T14:35:60Z',
    '2026-12-10T14:35:01.1234567890Z',
    '2026-12-10T14:35:01.Z',
    '2026-12-10T14:35:01',
    '2026-12-10T14:35:01+00:00',
    '2026-12-10 14:35:01Z',
    'not-a-timestamp',
    '',
  ])('rejects invalid wire timestamp %j as decode error', async (badTimestamp) => {
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            NVDA: [wireQuote(badTimestamp)],
          },
          next_page_token: null,
        },
      },
    ])
    const exit = await runQuotesExit(['NVDA'], afterMs, throughMs, mock.client)
    const { error } = expectShadowQuoteError(exit)
    expect(error.reason).toBe('decode')
  })

  test('rejects malformed JSON and schema-violating payloads without leaking response bodies', async () => {
    const secretSentinel = 'sensitive-provider-payload-leak-check'
    for (const step of [
      { rawBody: `{invalid-json ${secretSentinel}` },
      { body: { quotes: null, next_page_token: null, message: secretSentinel } },
      { body: { next_page_token: null, message: secretSentinel } },
      { body: { quotes: { NVDA: [wireQuote('2026-12-10T14:35:01Z')] }, next_page_token: '' } },
      { body: { quotes: { NVDA: [wireQuote('2026-12-10T14:35:01Z', { c: [''] })] }, next_page_token: null } },
      {
        body: {
          quotes: { NVDA: [{ ...wireQuote('2026-12-10T14:35:01Z'), bp: secretSentinel }] },
          next_page_token: null,
        },
      },
    ] satisfies readonly ScriptedStep[]) {
      const mock = makeMockHttp([step])
      const exit = await runQuotesExit(['NVDA'], afterMs, throughMs, mock.client)
      const { error, rendered } = expectShadowQuoteError(exit)
      expect(error.reason).toBe('decode')
      expect(rendered).not.toContain(secretSentinel)
      expect(rendered).not.toContain(testKey)
      expect(rendered).not.toContain(testSecret)
    }
  })

  test('validates window dates, 60s max window, and v48EquityMarketProfile.universe before any HTTP call', async () => {
    const emptyMock = makeMockHttp([])

    // Empty symbol list with valid window makes zero HTTP calls and returns {}.
    const emptyResult = await runQuotes([], afterMs, throughMs, emptyMock.client)
    expect(emptyResult).toEqual({})
    expect(emptyMock.recorded).toHaveLength(0)

    // Exact 60s and exact 1ms windows are permitted.
    for (const duration of [1, maxShadowQuoteWindowMs]) {
      const okMock = makeMockHttp([{ body: { quotes: {}, next_page_token: null } }])
      expect(await runQuotes(['NVDA'], afterMs, afterMs + duration, okMock.client)).toEqual({ NVDA: null })
      expect(okMock.recorded).toHaveLength(1)
    }

    // Invalid windows (including empty symbol list with bad dates) fail before HTTP.
    const invalidWindows: readonly (readonly [readonly string[], number, number])[] = [
      [[], Number.NaN, throughMs],
      [['NVDA'], Number.NaN, throughMs],
      [['NVDA'], afterMs, Number.POSITIVE_INFINITY],
      [['NVDA'], afterMs + 0.5, throughMs],
      [['NVDA'], -1, 1000],
      [['NVDA'], Date.UTC(9999, 11, 31, 23, 59, 59, 999), Date.UTC(9999, 11, 31, 23, 59, 59, 999) + 1],
      [['NVDA'], afterMs, afterMs],
      [['NVDA'], throughMs, afterMs],
      [['NVDA'], afterMs, afterMs + maxShadowQuoteWindowMs + 1],
    ]
    for (const [symbols, start, end] of invalidWindows) {
      const mock = makeMockHttp([])
      const exit = await runQuotesExit(symbols, start, end, mock.client)
      expect(expectShadowQuoteError(exit).error.reason).toBe('invalid-input')
      expect(mock.recorded).toHaveLength(0)
    }

    // Symbols outside v48EquityMarketProfile.universe fail before HTTP.
    for (const badSymbols of [['AAPL'], ['NVDA', 'GOOGL'], ['nvda'], [' NVDA '], [''], ['__proto__']]) {
      const mock = makeMockHttp([])
      const exit = await runQuotesExit(badSymbols, afterMs, throughMs, mock.client)
      expect(expectShadowQuoteError(exit).error.reason).toBe('invalid-input')
      expect(mock.recorded).toHaveLength(0)
    }
  })

  test('requires BAYN_MACRO_CORE_ALPACA_KEY_ID and BAYN_MACRO_CORE_ALPACA_SECRET_KEY without falling back', async () => {
    for (const provider of [
      ConfigProvider.fromUnknown({}),
      ConfigProvider.fromUnknown({
        BAYN_ALPACA_KEY_ID: 'wrong-key',
        BAYN_ALPACA_SECRET_KEY: 'wrong-secret',
        BAYN_MACRO_CANARY_ALPACA_KEY_ID: 'canary-key',
        BAYN_MACRO_CANARY_ALPACA_SECRET_KEY: 'canary-secret',
      }),
      ConfigProvider.fromUnknown({
        BAYN_MACRO_CORE_ALPACA_KEY_ID: '   ',
        BAYN_MACRO_CORE_ALPACA_SECRET_KEY: testSecret,
      }),
      ConfigProvider.fromUnknown({
        BAYN_MACRO_CORE_ALPACA_KEY_ID: testKey,
        BAYN_MACRO_CORE_ALPACA_SECRET_KEY: '',
      }),
    ]) {
      const mock = makeMockHttp([])
      const exit = await runQuotesExit(['NVDA'], afterMs, throughMs, mock.client, provider)
      const { error, rendered } = expectShadowQuoteError(exit)
      expect(error.reason).toBe('config')
      expect(mock.recorded).toHaveLength(0)
      expect(rendered).not.toContain('wrong-secret')
      expect(rendered).not.toContain(testSecret)
    }
  })

  test('rejects redirects, non-200 HTTP statuses, and transport errors without leaking secrets or bodies', async () => {
    const bodyLeak = 'provider-secret-error-body-42'
    const redirectTarget = 'https://evil.example/redirect-secret'

    for (const status of [301, 302, 307, 308]) {
      const mock = makeMockHttp([{ status, rawBody: bodyLeak, headers: { location: redirectTarget } }])
      const exit = await runQuotesExit(['NVDA'], afterMs, throughMs, mock.client)
      const { error, rendered } = expectShadowQuoteError(exit)
      expect(error.reason).toBe('status')
      expect(error.status).toBe(status)
      expect(mock.recorded).toHaveLength(1)
      expect(rendered).not.toContain(bodyLeak)
      expect(rendered).not.toContain(redirectTarget)
      expect(rendered).not.toContain(testKey)
      expect(rendered).not.toContain(testSecret)
    }

    for (const status of [204, 401, 403, 429, 500, 503]) {
      const mock = makeMockHttp([{ status, rawBody: bodyLeak }])
      const exit = await runQuotesExit(['NVDA'], afterMs, throughMs, mock.client)
      const { error, rendered } = expectShadowQuoteError(exit)
      expect(error.reason).toBe('status')
      expect(error.status).toBe(status)
      expect(rendered).not.toContain(bodyLeak)
      expect(rendered).not.toContain(testKey)
      expect(rendered).not.toContain(testSecret)
    }

    const transportMock = makeMockHttp([{ transportError: true }])
    const transportExit = await runQuotesExit(['NVDA'], afterMs, throughMs, transportMock.client)
    const { error, rendered } = expectShadowQuoteError(transportExit)
    expect(error.reason).toBe('transport')
    expect(rendered).not.toContain(testKey)
    expect(rendered).not.toContain(testSecret)
  })

  test('passes redirect=error and auth headers through FetchHttpClient without side effects', async () => {
    const seen: {
      readonly url: string
      readonly method: string | undefined
      readonly redirect: RequestRedirect | undefined
      readonly key: string | null
      readonly secret: string | null
    }[] = []
    const mockFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = new globalThis.Headers(init?.headers)
        seen.push({
          url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          method: init?.method,
          redirect: init?.redirect,
          key: headers.get('APCA-API-KEY-ID'),
          secret: headers.get('APCA-API-SECRET-KEY'),
        })
        return new Response(
          JSON.stringify({
            quotes: { NVDA: [wireQuote('2026-12-10T14:35:00.5Z', { bp: 141.0, bs: 5, ap: 141.05, as: 6 })] },
            next_page_token: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
      { preconnect: fetch.preconnect },
    )

    const result = await Effect.runPromise(
      shadowQuotes(['NVDA'], afterMs, throughMs).pipe(
        Effect.provideService(FetchHttpClient.Fetch, mockFetch),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
        // @effect-diagnostics-next-line strictEffectProvide:off -- test composition root
        Effect.provide(FetchHttpClient.layer),
      ),
    )

    expect(seen).toHaveLength(1)
    expect(seen[0]?.method).toBe('GET')
    expect(seen[0]?.redirect).toBe('error')
    expect(seen[0]?.key).toBe(testKey)
    expect(seen[0]?.secret).toBe(testSecret)
    expect(seen[0]?.url).toStartWith('https://data.alpaca.markets/v2/stocks/quotes?')
    expect(result).toEqual({
      NVDA: { at: '2026-12-10T14:35:00.5Z', bid: 141.0, ask: 141.05, bidSize: 5, askSize: 6 },
    })
  })

  test('propagates caller interruption cleanly when an outer time budget cancels the request', async () => {
    const started = Deferred.makeUnsafe<void>()
    let aborted = false
    const hangingClient = HttpClient.make((_request, _url, signal) =>
      Effect.callback<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>(() => {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        Deferred.doneUnsafe(started, Exit.void)
      }),
    )

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* shadowQuotes(['NVDA'], afterMs, throughMs).pipe(
          Effect.provideService(HttpClient.HttpClient, hangingClient),
          Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
          Effect.forkChild,
        )
        yield* Deferred.await(started)
        return yield* Fiber.interrupt(fiber)
      }),
    )

    expect(exit).toBeUndefined()
    expect(aborted).toBe(true)
  })
})

test('consolidated marks wait for the embargo and keep non-IEX quotes out of forward fills', async () => {
  const t = '2026-12-10T14:35:00.000000031Z'
  const quote = wireQuote(t, { bx: 'Q', ax: 'P' })
  const page = { body: { quotes: { AMD: [quote] }, next_page_token: null } }
  const { client, recorded } = makeMockHttp([page, page])
  const read = (now: number) =>
    Effect.runPromiseExit(
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        yield* clock.setTime(now)
        return yield* shadowAuditQuotes(['AMD'], afterMs, throughMs).pipe(Effect.provideService(Clock.Clock, clock))
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
        Effect.scoped,
      ),
    )
  const released = throughMs + 16 * 60_000
  expect(expectShadowQuoteError(await read(released - 1)).error.reason).toBe('invalid-input')
  expect(recorded).toHaveLength(0)
  const result = await read(released)
  if (Exit.isFailure(result)) throw new Error(Cause.pretty(result.cause))
  expect(result.value['AMD']?.at).toBe(t)
  expect(await runQuotes(['AMD'], afterMs, throughMs, client)).toEqual({ AMD: null })
  expect(recorded.map((r) => r.url.searchParams.get('feed'))).toEqual(['sip', 'iex'])
})

test('consolidated SIP forward audit fails closed per symbol on same-page and cross-page ties with bounded pagination', async () => {
  const released = throughMs + 16 * 60_000
  const t1 = '2026-12-10T14:35:00.000000031Z'
  const t2 = '2026-12-10T14:35:00.000000099Z'
  const t3 = '2026-12-10T14:35:01.000000000Z'

  const routes = new Map<string, ScriptedStep>([
    // Same-page SIP tie across venues followed by a clean later quote -> null, no fallback.
    [
      'AMD:',
      {
        body: {
          quotes: {
            AMD: [
              wireQuote(t1, { bp: 130.1, ap: 130.2, bx: 'Q', ax: 'P' }),
              wireQuote(t1, { bp: 130.4, ap: 130.5, bx: 'N', ax: 'Z' }),
              wireQuote(t2, { bp: 130.8, ap: 130.9, bx: 'Q', ax: 'P' }),
            ],
          },
          next_page_token: 'amd-unneeded',
        },
      },
    ],
    // Cross-page SIP tie: candidate at end of page 1, conflicting quote at start of page 2 -> null, stops before page 3.
    [
      'META:',
      {
        body: {
          quotes: { META: [wireQuote(t1, { bp: 600.1, ap: 600.2, bx: 'Q', ax: 'P' })] },
          next_page_token: 'meta-2',
        },
      },
    ],
    [
      'META:meta-2',
      {
        body: {
          quotes: {
            META: [
              wireQuote(t1, { bp: 600.5, ap: 600.6, bx: 'N', ax: 'P' }),
              wireQuote(t3, { bp: 601.0, ap: 601.1, bx: 'Q', ax: 'P' }),
            ],
          },
          next_page_token: 'meta-unneeded',
        },
      },
    ],
    // Cross-page SIP confirmation: candidate at end of page 1, later timestamp at start of page 2 -> keeps t1, stops before page 3.
    [
      'MU:',
      {
        body: {
          quotes: { MU: [wireQuote(t1, { bp: 99.1, ap: 99.2, bx: 'Q', ax: 'P' })] },
          next_page_token: 'mu-2',
        },
      },
    ],
    [
      'MU:mu-2',
      {
        body: {
          quotes: { MU: [wireQuote(t2, { bp: 99.4, ap: 99.5, bx: 'N', ax: 'Z' })] },
          next_page_token: 'mu-unneeded',
        },
      },
    ],
    // Ineligible + eligible tie at same ns followed by later untied quote -> null, no fallback.
    [
      'NFLX:',
      {
        body: {
          quotes: {
            NFLX: [
              wireQuote(t1, { bp: 900.0, ap: 900.1, bx: 'Q', ax: 'P', c: ['N'] }),
              wireQuote(t1, { bp: 900.0, ap: 900.1, bx: 'Q', ax: 'P', c: ['R'] }),
              wireQuote(t2, { bp: 901.0, ap: 901.1, bx: 'Q', ax: 'P' }),
            ],
          },
          next_page_token: null,
        },
      },
    ],
    // Earlier tied ineligible-only SIP rows followed by an untied eligible row -> accepts t2 and stops on page 1.
    [
      'NVDA:',
      {
        body: {
          quotes: {
            NVDA: [
              wireQuote(t1, { bp: 141.0, ap: 140.9, bx: 'Q', ax: 'P' }),
              wireQuote(t1, { bp: 0, bs: 0, ap: 0, as: 0, bx: 'N', ax: 'P' }),
              wireQuote(t2, { bp: 140.5, ap: 140.6, bx: 'Q', ax: 'P' }),
              wireQuote(t3, { bp: 140.7, ap: 140.8, bx: 'N', ax: 'P' }),
            ],
          },
          next_page_token: 'nvda-unneeded',
        },
      },
    ],
    // Missing SIP quote -> null.
    ['TSLA:', { body: { quotes: { TSLA: [] }, next_page_token: null } }],
  ])

  const requestedKeys: string[] = []
  const routedClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      expect(url.searchParams.get('feed')).toBe('sip')
      expect(url.searchParams.get('limit')).toBe('250')
      const key = `${url.searchParams.get('symbols') ?? ''}:${url.searchParams.get('page_token') ?? ''}`
      requestedKeys.push(key)
      const step = routes.get(key)
      if (step === undefined) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: `unexpected SIP request ${key}`,
          }),
        })
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(step.body), {
          status: step.status ?? 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    }),
  )

  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      yield* clock.setTime(released)
      return yield* shadowAuditQuotes(['TSLA', 'NVDA', 'NFLX', 'MU', 'META', 'AMD'], afterMs, throughMs).pipe(
        Effect.provideService(Clock.Clock, clock),
      )
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, routedClient),
      Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      Effect.scoped,
    ),
  )

  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
  expect(exit.value).toEqual({
    AMD: null,
    META: null,
    MU: { at: t1, bid: 99.1, ask: 99.2, bidSize: 3, askSize: 7 },
    NFLX: null,
    NVDA: { at: t2, bid: 140.5, ask: 140.6, bidSize: 3, askSize: 7 },
    TSLA: null,
  })
  expect(requestedKeys.sort()).toEqual(['AMD:', 'META:', 'META:meta-2', 'MU:', 'MU:mu-2', 'NFLX:', 'NVDA:', 'TSLA:'])

  // Bounded SIP pagination fails closed if a candidate cannot be confirmed within maxShadowQuotePages.
  const boundedSteps: ScriptedStep[] = [
    ...Array.from({ length: maxShadowQuotePages - 1 }, (_, i) => ({
      body: {
        quotes: {
          AMD: [wireQuote(`2026-12-10T14:35:00.${String(i + 1).padStart(3, '0')}Z`, { bs: 0, bx: 'Q', ax: 'P' })],
        },
        next_page_token: `sip-tok-${i + 1}`,
      },
    })),
    {
      body: {
        quotes: {
          AMD: [wireQuote('2026-12-10T14:35:09.500Z', { bp: 130.5, ap: 130.6, bx: 'Q', ax: 'P' })],
        },
        next_page_token: 'sip-tok-overflow',
      },
    },
  ]
  const boundedMock = makeMockHttp(boundedSteps)
  const boundedExit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      yield* clock.setTime(released)
      return yield* shadowAuditQuotes(['AMD'], afterMs, throughMs).pipe(Effect.provideService(Clock.Clock, clock))
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, boundedMock.client),
      Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      Effect.scoped,
    ),
  )
  expect(boundedMock.recorded).toHaveLength(maxShadowQuotePages)
  const boundedFailure = expectShadowQuoteError(boundedExit)
  expect(boundedFailure.error.reason).toBe('pagination')
  expect(boundedFailure.rendered).not.toContain('sip-tok-')
})

const readTouches = async (
  fills: readonly { symbol: string; at: string }[],
  step: ScriptedStep,
  now = throughMs + 16 * 60_000,
) => {
  const { client, recorded } = makeMockHttp([step])
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      yield* clock.setTime(now)
      return yield* paperFillQuotes(fills).pipe(Effect.provideService(Clock.Clock, clock))
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      Effect.scoped,
    ),
  )
  return { exit, recorded }
}

describe('consolidated paper fill benchmark', () => {
  const symbol = 'AAPL'
  const t = '2026-12-10T14:35:00.000000031Z'
  const u = '2026-12-10T14:35:00.000000032Z'
  const fills = [
    { symbol, at: '2026-12-10T14:35:01.000000001Z' },
    { symbol, at: u },
    { symbol, at: u },
  ]
  const quotes = (...rows: WireQuoteInput[]) => ({ body: { quotes: { AAPL: rows }, next_page_token: null } })
  test('batches partial fills, keeps equal-time conflicts and invalidates stale prices on a nonfirm update', async () => {
    const { exit, recorded } = await readTouches(
      fills,
      quotes(wireQuote(t), wireQuote(t, { bs: 17 }), wireQuote(u, { c: ['H', 'C'] }), wireQuote(fills[0]!.at)),
    )
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(recorded).toHaveLength(1)
    expect(Object.fromEntries(recorded[0]!.url.searchParams)).toMatchObject({
      feed: 'sip',
      asof: '-',
      symbols: symbol,
      sort: 'asc',
      limit: '10000',
    })
    expect(recorded[0]!.redirect).toBe('error')
    expect(exit.value).toEqual([
      { symbol, feed: 'sip', at: t, bidMicros: '120500000', askMicros: '120550000', bidShares: 3, askShares: 7 },
      { symbol, feed: 'sip', at: t, bidMicros: '120500000', askMicros: '120550000', bidShares: 17, askShares: 7 },
      { symbol, feed: 'sip', at: u, bidMicros: null, askMicros: null, bidShares: 0, askShares: 0 },
    ])
  })
  test('does not read empty, out-of-bounds, unapproved or recent inputs', async () => {
    const none = await readTouches([], {})
    expect(Exit.isSuccess(none.exit) && none.exit.value).toEqual([])
    expect(none.recorded).toHaveLength(0)
    for (const probe of [
      await readTouches(fills, {}, afterMs + 16 * 60_000),
      await readTouches([{ symbol: 'X-UNLISTED', at: t }], {}),
      await readTouches([{ symbol, at: 'invalid' }], {}),
      await readTouches(
        Array.from({ length: 100 }, (_, i) => ({ symbol, at: new Date(afterMs - i * 11_000).toISOString() })),
        {},
      ),
    ]) {
      expect(Exit.isFailure(probe.exit)).toBe(true)
      expect(probe.recorded).toHaveLength(0)
    }
  })
  test('never uses stale prices from a truncated, invalid, mixed or reordered book', async () => {
    for (const step of [
      { body: { quotes: { AAPL: [wireQuote(t)] }, next_page_token: 'truncated' } },
      { body: { quotes: { AMD: [wireQuote(t)] } } },
      quotes(wireQuote(u), wireQuote(t)),
      quotes(wireQuote('2026-12-10T14:30:00Z')),
      { status: 429 },
      { status: 302 },
      { transportError: true },
    ]) {
      const { exit, recorded } = await readTouches(fills, step)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(recorded).toHaveLength(1)
    }
  })
})

describe('v4 shadow quote allowlist and 10s indication freshness', () => {
  test('v4ShadowIndications accepts all 20 v4 symbols with 10s default max age and rejects non-v4 symbols', async () => {
    const v4Only = ['AAPL', 'AMZN', 'COHR', 'GOOGL', 'LITE', 'MSFT', 'SNDK', 'WDC'] as const
    expect(v4AllowedSymbols.size).toBe(20)
    for (const sym of v4Only) expect(v4AllowedSymbols.has(sym)).toBe(true)

    const nowMs = Date.parse('2026-12-21T18:30:05.000Z')
    const sixSecOld = '2026-12-21T18:29:59.000Z'
    const elevenSecOld = '2026-12-21T18:29:54.000Z'
    const mock = makeMockHttp([
      {
        body: {
          quotes: {
            AAPL: wireQuote(sixSecOld, { bp: 250.1, ap: 250.15 }),
            COHR: wireQuote(sixSecOld, { bp: 100.2, ap: 100.3 }),
            SNDK: wireQuote(elevenSecOld, { bp: 45.0, ap: 45.1 }),
          },
          next_page_token: null,
        },
      },
    ])
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        yield* clock.setTime(nowMs)
        return yield* v4ShadowIndications(['AAPL', 'COHR', 'SNDK']).pipe(Effect.provideService(Clock.Clock, clock))
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, mock.client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
        Effect.scoped,
      ),
    )
    expect(result['AAPL']).toEqual({ at: sixSecOld, bid: 250.1, ask: 250.15, bidSize: 3, askSize: 7 })
    expect(result['COHR']).toEqual({ at: sixSecOld, bid: 100.2, ask: 100.3, bidSize: 3, askSize: 7 })
    // 11s-old quote exceeds 10s maxAgeMs -> null
    expect(result['SNDK']).toBeNull()

    const badMock = makeMockHttp([])
    const badExit = await Effect.runPromiseExit(
      v4ShadowIndications(['XOM']).pipe(
        Effect.provideService(HttpClient.HttpClient, badMock.client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      ),
    )
    expect(expectShadowQuoteError(badExit).error.reason).toBe('invalid-input')
    expect(badMock.recorded).toHaveLength(0)
  })

  test('v4ShadowQuotes and v4ShadowAuditQuotes support v4-only symbols and enforce SIP embargo', async () => {
    const t1 = '2026-12-10T14:35:00.500Z'
    const t2 = '2026-12-10T14:35:01.000Z'
    const iexMock = makeMockHttp([
      {
        body: {
          quotes: {
            COHR: [wireQuote(t1, { bp: 101.0, ap: 101.05 }), wireQuote(t2, { bp: 101.1, ap: 101.15 })],
          },
          next_page_token: null,
        },
      },
    ])
    const iexRes = await Effect.runPromise(
      v4ShadowQuotes(['COHR'], afterMs, throughMs).pipe(
        Effect.provideService(HttpClient.HttpClient, iexMock.client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
      ),
    )
    expect(iexRes['COHR']).toEqual({ at: t1, bid: 101.0, ask: 101.05, bidSize: 3, askSize: 7 })

    const sipMock = makeMockHttp([
      {
        body: {
          quotes: {
            WDC: [
              wireQuote(t1, { bp: 72.1, ap: 72.12, bx: 'Q', ax: 'P' }),
              wireQuote(t2, { bp: 72.11, ap: 72.13, bx: 'Q', ax: 'P' }),
            ],
          },
          next_page_token: null,
        },
      },
    ])
    const tooRecentExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        yield* clock.setTime(throughMs + 5 * 60_000)
        return yield* v4ShadowAuditQuotes(['WDC'], afterMs, throughMs).pipe(Effect.provideService(Clock.Clock, clock))
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, sipMock.client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
        Effect.scoped,
      ),
    )
    expect(expectShadowQuoteError(tooRecentExit).error.reason).toBe('invalid-input')
    expect(sipMock.recorded).toHaveLength(0)

    const sipOk = await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        yield* clock.setTime(throughMs + 16 * 60_000)
        return yield* v4ShadowAuditQuotes(['WDC'], afterMs, throughMs).pipe(Effect.provideService(Clock.Clock, clock))
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, sipMock.client),
        Effect.provideService(ConfigProvider.ConfigProvider, defaultCredentials),
        Effect.scoped,
      ),
    )
    expect(sipOk['WDC']).toEqual({ at: t1, bid: 72.1, ask: 72.12, bidSize: 3, askSize: 7 })
  })
})
