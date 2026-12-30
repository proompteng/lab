import { describe, expect, test } from 'bun:test'
import { Clock, ConfigProvider, Context, Duration, Effect, Exit, Redacted, Result } from 'effect'
import { FetchHttpClient, Headers, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import {
  AlpacaDailyBarsPageSchema,
  AlpacaIntradayBarsPageSchema,
  AlpacaRestError,
  advanceAlpacaPagination,
  alpacaDataOrigin,
  alpacaLiveOrigin,
  alpacaPaperOrigin,
  alpacaSipEmbargoMs,
  buildAlpacaBarsUrl,
  buildAlpacaCalendarUrl,
  buildAlpacaQuotesUrl,
  enforceSipEmbargo,
  executeAlpacaGetJson,
  executeAlpacaGetText,
  fetchAlpacaAsset,
  fetchAlpacaBarsPages,
  fetchAlpacaCalendar,
  fetchAlpacaCalendarDays,
  fetchAlpacaLatestQuotes,
  fetchAlpacaQuotesPage,
  fetchAlpacaQuotesPages,
  isAllowedAlpacaRestGetUrl,
  loadAlpacaRestCredentials,
  parseRetryAfterMillis,
  redactAlpacaSecrets,
  type AlpacaRestCredentials,
} from './index'

const testKey = 'SENTINEL_ALPACA_KEY_99f1c'
const testSecret = 'SENTINEL_ALPACA_SECRET_77e2a'
const credentials: AlpacaRestCredentials = {
  key: Redacted.make(testKey),
  secret: Redacted.make(testSecret),
}

interface RecordedCall {
  readonly method: string
  readonly url: URL
  readonly keyHeader: string | undefined
  readonly secretHeader: string | undefined
  readonly acceptHeader: string | undefined
  readonly redirect: RequestRedirect | undefined
  readonly redactedNames: readonly (string | RegExp)[]
}

type MockOutcome =
  | Response
  | { readonly transportError: string }
  | { readonly delayMs: number; readonly response: Response }

const makeMockHttp = (handler: (url: URL, index: number) => MockOutcome) => {
  const calls: RecordedCall[] = []
  const client = HttpClient.make((request, url, _signal, fiber) => {
    const requestInit = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)
    const redactedNames = fiber.getRef(Headers.CurrentRedactedNames)
    const index = calls.length
    calls.push({
      method: request.method,
      url,
      keyHeader: request.headers['apca-api-key-id'],
      secretHeader: request.headers['apca-api-secret-key'],
      acceptHeader: request.headers['accept'],
      redirect: requestInit?.redirect,
      redactedNames,
    })
    const outcome = handler(url, index)
    if (outcome instanceof Response) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, outcome))
    }
    if ('delayMs' in outcome) {
      return Effect.sleep(Duration.millis(outcome.delayMs)).pipe(
        Effect.map(() => HttpClientResponse.fromWeb(request, outcome.response)),
      )
    }
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          description: outcome.transportError,
        }),
      }),
    )
  })
  return { client, calls }
}

const runExit = <A>(effect: Effect.Effect<A, AlpacaRestError, HttpClient.HttpClient>, http: HttpClient.HttpClient) =>
  Effect.runPromiseExit(effect.pipe(Effect.provideService(HttpClient.HttpClient, http)))

const expectAlpacaError = (exit: Exit.Exit<unknown, AlpacaRestError>): AlpacaRestError => {
  expect(Exit.isFailure(exit)).toBe(true)
  if (!Exit.isFailure(exit)) throw new Error('Expected failure')
  const reason = exit.cause.reasons[0]
  if (reason === undefined || reason._tag !== 'Fail' || !(reason.error instanceof AlpacaRestError)) {
    throw new Error(`Expected AlpacaRestError, got ${String(exit.cause)}`)
  }
  return reason.error
}

describe('alpaca-rest transport, redaction, allowlist, pagination, retry, and SIP embargo', () => {
  test('enforces strict URL allowlist for data and trading origins', () => {
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/stocks/bars', alpacaDataOrigin))).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/stocks/quotes', alpacaDataOrigin))).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/stocks/quotes/latest', alpacaDataOrigin))).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/stocks/trades', alpacaDataOrigin))).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/calendar', alpacaPaperOrigin))).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/assets/AAPL', alpacaPaperOrigin))).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/assets/BRK.B', alpacaPaperOrigin))).toBe(true)

    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/calendar', alpacaLiveOrigin))).toBe(false)
    expect(
      isAllowedAlpacaRestGetUrl(new URL('/v2/calendar', alpacaLiveOrigin), [alpacaPaperOrigin, alpacaLiveOrigin]),
    ).toBe(true)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/orders', alpacaPaperOrigin))).toBe(false)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/account', alpacaPaperOrigin))).toBe(false)
    expect(isAllowedAlpacaRestGetUrl(new URL('http://data.alpaca.markets/v2/stocks/bars'))).toBe(false)
    expect(isAllowedAlpacaRestGetUrl(new URL('https://data.alpaca.markets:8443/v2/stocks/bars'))).toBe(false)
    expect(isAllowedAlpacaRestGetUrl(new URL('https://user:pass@data.alpaca.markets/v2/stocks/bars'))).toBe(false)
    expect(isAllowedAlpacaRestGetUrl(new URL('https://evil.example/v2/stocks/bars'))).toBe(false)
    expect(isAllowedAlpacaRestGetUrl(new URL('/v2/assets/../../account', alpacaPaperOrigin))).toBe(false)
  })

  test('loads credentials from config and rejects missing or whitespace-only secrets', async () => {
    const missing = await Effect.runPromiseExit(
      loadAlpacaRestCredentials.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      ),
    )
    expect(expectAlpacaError(missing).reason).toBe('config')

    const blank = await Effect.runPromiseExit(
      loadAlpacaRestCredentials.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ BAYN_ALPACA_KEY_ID: '   ', BAYN_ALPACA_SECRET_KEY: testSecret }),
        ),
      ),
    )
    expect(expectAlpacaError(blank).reason).toBe('config')

    const loaded = await Effect.runPromise(
      loadAlpacaRestCredentials.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ BAYN_ALPACA_KEY_ID: testKey, BAYN_ALPACA_SECRET_KEY: testSecret }),
        ),
      ),
    )
    expect(Redacted.value(loaded.key)).toBe(testKey)
    expect(Redacted.value(loaded.secret)).toBe(testSecret)
  })

  test('enforces redirect:error, auth headers, redacted header names, and blocks 3xx redirects without leaks', async () => {
    const evilLocation = 'https://evil.example/exfiltrate?token=SECRET_REDIRECT_MARKER'
    const secretBody = `body ${testKey} ${testSecret} SECRET_BODY_MARKER`
    for (const status of [301, 302, 307, 308]) {
      const mock = makeMockHttp(
        () =>
          new Response(secretBody, {
            status,
            headers: { location: evilLocation },
          }),
      )
      const exit = await runExit(
        executeAlpacaGetText({
          url: buildAlpacaCalendarUrl({ start: '2026-03-09', end: '2026-03-09' }),
          credentials,
          retry: { maxAttempts: 3, baseDelayMs: 1 },
        }),
        mock.client,
      )
      const error = expectAlpacaError(exit)
      expect(error.reason).toBe('redirect')
      expect(error.status).toBe(status)
      expect(error.retryable).toBe(false)
      expect(mock.calls).toHaveLength(1)
      expect(mock.calls[0]?.redirect).toBe('error')
      expect(mock.calls[0]?.keyHeader).toBe(testKey)
      expect(mock.calls[0]?.secretHeader).toBe(testSecret)
      expect(mock.calls[0]?.redactedNames).toContain('apca-api-key-id')
      expect(mock.calls[0]?.redactedNames).toContain('apca-api-secret-key')
      const rendered = `${error.message} ${JSON.stringify(error)}`
      expect(rendered).not.toContain(testKey)
      expect(rendered).not.toContain(testSecret)
      expect(rendered).not.toContain(evilLocation)
      expect(rendered).not.toContain('SECRET_BODY_MARKER')
    }
  })

  test('redacts credentials and omits raw provider bodies across transport, status, JSON, and schema failures', async () => {
    const bodyMarker = 'RAW_PROVIDER_BODY_LEAK_4109'
    expect(redactAlpacaSecrets(`failed APCA-API-KEY-ID: ${testKey} secret=${testSecret}`, credentials)).not.toContain(
      testKey,
    )
    expect(redactAlpacaSecrets(`failed APCA-API-SECRET-KEY=${testSecret} key=${testKey}`, credentials)).not.toContain(
      testSecret,
    )

    const cases: readonly MockOutcome[] = [
      { transportError: `dial tcp ${testKey} ${testSecret} ${bodyMarker}` },
      new Response(JSON.stringify({ message: `${testKey} ${testSecret} ${bodyMarker}` }), { status: 401 }),
      new Response(`not-json-${testKey}-${testSecret}-${bodyMarker}`, { status: 200 }),
      Response.json({ bars: { [bodyMarker]: 'invalid' }, next_page_token: null }),
    ]
    for (const outcome of cases) {
      const mock = makeMockHttp(() => outcome)
      const exit = await runExit(
        executeAlpacaGetJson(
          {
            url: buildAlpacaBarsUrl({
              symbols: ['AAPL'],
              timeframe: '1Min',
              start: '2026-03-09T13:30:00Z',
              end: '2026-03-09T13:35:00Z',
            }),
            credentials,
          },
          AlpacaIntradayBarsPageSchema,
        ),
        mock.client,
      )
      const error = expectAlpacaError(exit)
      const rendered = `${error.message} ${JSON.stringify(error)}`
      expect(rendered).not.toContain(testKey)
      expect(rendered).not.toContain(testSecret)
      expect(rendered).not.toContain(bodyMarker)
    }
  })

  test('retries 429, 408, 5xx, transport, and timeout responses with Retry-After and stops on non-retryable status', async () => {
    expect(parseRetryAfterMillis('2.5', 1_000)).toBe(2_500)
    expect(parseRetryAfterMillis('0', 1_000)).toBe(0)
    expect(parseRetryAfterMillis('Mon, 09 Mar 2026 14:00:05 GMT', Date.parse('2026-03-09T14:00:00Z'))).toBe(5_000)
    expect(parseRetryAfterMillis('invalid', 1_000)).toBeUndefined()

    const retryMock = makeMockHttp((_url, index) => {
      if (index === 0) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
      if (index === 1) return new Response('{}', { status: 408 })
      if (index === 2) return new Response('{}', { status: 503 })
      return Response.json([{ date: '2026-03-09', open: '09:30', close: '16:00' }])
    })
    const days = await Effect.runPromise(
      fetchAlpacaCalendarDays({
        credentials,
        start: '2026-03-09',
        end: '2026-03-09',
        retry: { maxAttempts: 4, baseDelayMs: 1, maxRetryDelayMs: 1_000 },
      }).pipe(Effect.provideService(HttpClient.HttpClient, retryMock.client)),
    )
    expect(retryMock.calls).toHaveLength(4)
    expect(days).toEqual([{ date: '2026-03-09', open: '09:30', close: '16:00' }])

    const boundedRetryAfterMock = makeMockHttp(
      () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }),
    )
    const boundedExit = await runExit(
      executeAlpacaGetText({
        url: buildAlpacaCalendarUrl({ start: '2026-03-09', end: '2026-03-09' }),
        credentials,
        retry: { maxAttempts: 3, baseDelayMs: 1, maxRetryDelayMs: 5_000 },
      }),
      boundedRetryAfterMock.client,
    )
    const boundedError = expectAlpacaError(boundedExit)
    expect(boundedError.reason).toBe('status')
    expect(boundedError.status).toBe(429)
    expect(boundedError.retryable).toBe(true)
    expect(boundedRetryAfterMock.calls).toHaveLength(1)

    const nonRetryableMock = makeMockHttp(() => new Response('{}', { status: 403 }))
    const nonRetryableExit = await runExit(
      executeAlpacaGetText({
        url: buildAlpacaCalendarUrl({ start: '2026-03-09', end: '2026-03-09' }),
        credentials,
        retry: { maxAttempts: 3, baseDelayMs: 1 },
      }),
      nonRetryableMock.client,
    )
    const nonRetryableError = expectAlpacaError(nonRetryableExit)
    expect(nonRetryableError.reason).toBe('status')
    expect(nonRetryableError.status).toBe(403)
    expect(nonRetryableError.retryable).toBe(false)
    expect(nonRetryableMock.calls).toHaveLength(1)
  })

  test('bounds stalled response bodies with requestTimeoutMs', async () => {
    const stalledBody = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
    })
    const mock = makeMockHttp(() => new Response(stalledBody, { status: 200 }))
    const exit = await runExit(
      executeAlpacaGetText({
        url: buildAlpacaCalendarUrl({ start: '2026-03-09', end: '2026-03-09' }),
        credentials,
        requestTimeoutMs: 5,
        retry: { maxAttempts: 1 },
      }),
      mock.client,
    )
    const error = expectAlpacaError(exit)
    expect(error.reason).toBe('timeout')
    expect(error.retryable).toBe(true)
  })

  test('enforces pagination maxPages, cursor cycle detection, and empty continuation policies', async () => {
    const seen = new Set<string>()
    expect(
      Result.isFailure(
        advanceAlpacaPagination({
          seenTokens: seen,
          currentToken: 'tok-1',
          nextToken: 'tok-1',
          pageIndex: 1,
          maxPages: 10,
          itemCount: 1,
        }),
      ),
    ).toBe(true)

    const cycleMock = makeMockHttp((_url, index) =>
      Response.json({
        bars: {
          AAPL: [
            {
              t: `2026-03-09T13:3${index}:00Z`,
              o: 100,
              h: 101,
              l: 99,
              c: 100.5,
              vw: 100.2,
              v: 100,
            },
          ],
        },
        next_page_token: 'loop-token',
      }),
    )
    const cycleExit = await runExit(
      fetchAlpacaBarsPages({
        credentials,
        query: {
          symbols: ['AAPL'],
          timeframe: '1Min',
          start: '2026-03-09T13:30:00Z',
          end: '2026-03-09T13:35:00Z',
        },
        schema: AlpacaIntradayBarsPageSchema,
        maxPages: 5,
        onBar: () => Effect.void,
      }),
      cycleMock.client,
    )
    expect(expectAlpacaError(cycleExit).reason).toBe('pagination')
    expect(cycleMock.calls).toHaveLength(2)

    const maxPagesMock = makeMockHttp((_url, index) =>
      Response.json({
        bars: {
          AAPL: [
            {
              t: `2026-03-09T13:3${index}:00Z`,
              o: 100,
              h: 101,
              l: 99,
              c: 100.5,
              vw: 100.2,
              v: 100,
            },
          ],
        },
        next_page_token: `page-${index + 1}`,
      }),
    )
    const maxPagesExit = await runExit(
      fetchAlpacaBarsPages({
        credentials,
        query: {
          symbols: ['AAPL'],
          timeframe: '1Min',
          start: '2026-03-09T13:30:00Z',
          end: '2026-03-09T13:35:00Z',
        },
        schema: AlpacaIntradayBarsPageSchema,
        maxPages: 3,
        onBar: () => Effect.void,
      }),
      maxPagesMock.client,
    )
    expect(expectAlpacaError(maxPagesExit).reason).toBe('pagination')
    expect(maxPagesMock.calls).toHaveLength(3)

    const emptyContMock = makeMockHttp(() => Response.json({ bars: {}, next_page_token: 'tok-empty' }))
    const emptyExit = await runExit(
      fetchAlpacaBarsPages({
        credentials,
        query: {
          symbols: ['AAPL'],
          timeframe: '1Day',
          start: '2026-03-09T04:00:00Z',
          end: '2026-03-10T04:00:00Z',
        },
        schema: AlpacaDailyBarsPageSchema,
        maxPages: 3,
        onBar: () => Effect.void,
      }),
      emptyContMock.client,
    )
    expect(expectAlpacaError(emptyExit).reason).toBe('pagination')
    expect(emptyContMock.calls).toHaveLength(1)
  })

  test('enforces the 16-minute SIP embargo before issuing any HTTP request and allows post-embargo SIP reads', async () => {
    const nowMs = Date.parse('2026-03-09T15:00:00.000Z')
    const boundaryMs = nowMs - alpacaSipEmbargoMs
    expect(Result.isSuccess(enforceSipEmbargo(boundaryMs, nowMs))).toBe(true)
    expect(Result.isFailure(enforceSipEmbargo(boundaryMs + 1, nowMs))).toBe(true)

    const mock = makeMockHttp(() =>
      Response.json({
        quotes: {
          AAPL: [{ t: '2026-03-09T14:43:59.000Z', bp: 200, bs: 100, ap: 200.05, as: 100, bx: 'Q', ax: 'Q' }],
        },
        next_page_token: null,
      }),
    )

    const blockedQuotesExit = await runExit(
      fetchAlpacaQuotesPages({
        credentials,
        query: {
          symbols: ['AAPL'],
          start: '2026-03-09T14:44:00.000Z',
          end: '2026-03-09T14:44:01.000Z',
          feed: 'sip',
        },
        sipEmbargoCheck: { throughMs: boundaryMs + 1, nowMs },
        onPage: () => Effect.succeed({ itemCount: 0 }),
      }),
      mock.client,
    )
    expect(expectAlpacaError(blockedQuotesExit).reason).toBe('invalid-input')
    expect(mock.calls).toHaveLength(0)

    const blockedPageExit = await runExit(
      fetchAlpacaQuotesPage({
        credentials,
        query: {
          symbols: ['AAPL'],
          start: '2026-03-09T14:44:00.000Z',
          end: '2026-03-09T14:44:01.000Z',
          feed: 'sip',
        },
        sipEmbargoCheck: { throughMs: boundaryMs + 1, nowMs },
      }),
      mock.client,
    )
    expect(expectAlpacaError(blockedPageExit).reason).toBe('invalid-input')
    expect(mock.calls).toHaveLength(0)

    const blockedBarsExit = await runExit(
      fetchAlpacaBarsPages({
        credentials,
        query: {
          symbols: ['AAPL'],
          timeframe: '1Min',
          start: '2026-03-09T14:44:00.000Z',
          end: '2026-03-09T14:45:00.000Z',
          feed: 'sip',
        },
        schema: AlpacaIntradayBarsPageSchema,
        sipEmbargoCheck: { throughMs: boundaryMs + 1, nowMs },
        onBar: () => Effect.void,
      }),
      mock.client,
    )
    expect(expectAlpacaError(blockedBarsExit).reason).toBe('invalid-input')
    expect(mock.calls).toHaveLength(0)

    const allowedPage = await Effect.runPromise(
      fetchAlpacaQuotesPage({
        credentials,
        query: {
          symbols: ['AAPL'],
          start: '2026-03-09T14:43:55.000Z',
          end: '2026-03-09T14:44:00.000Z',
          feed: 'sip',
        },
        sipEmbargoCheck: { throughMs: boundaryMs, nowMs },
      }).pipe(Effect.provideService(HttpClient.HttpClient, mock.client)),
    )
    expect(mock.calls).toHaveLength(1)
    expect(allowedPage.quotes['AAPL']).toHaveLength(1)
  })

  test('validates calendar normalization, latest quotes unrequested symbols, asset mismatch, and quote URL building', async () => {
    const quotesUrl = buildAlpacaQuotesUrl({
      symbols: ['AAPL', 'MSFT'],
      start: '2026-03-09T13:30:00Z',
      end: '2026-03-09T13:31:00Z',
      feed: 'iex',
      limit: 250,
      pageToken: 'tok-9',
    })
    expect(quotesUrl.origin).toBe(alpacaDataOrigin)
    expect(quotesUrl.pathname).toBe('/v2/stocks/quotes')
    expect(quotesUrl.searchParams.get('symbols')).toBe('AAPL,MSFT')
    expect(quotesUrl.searchParams.get('limit')).toBe('250')
    expect(quotesUrl.searchParams.get('page_token')).toBe('tok-9')

    const calMock = makeMockHttp(() =>
      Response.json([
        { date: '2026-03-09', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
      ]),
    )
    const calendar = await Effect.runPromise(
      fetchAlpacaCalendar({ credentials, start: '2026-03-09', end: '2026-03-09' }).pipe(
        Effect.provideService(HttpClient.HttpClient, calMock.client),
      ),
    )
    expect(calendar.sessions).toHaveLength(1)
    expect(calendar.providerSessions[0]?.date).toBe('2026-03-09')

    const badQuoteMock = makeMockHttp(() =>
      Response.json({
        quotes: {
          MSFT: { t: '2026-03-09T13:30:00.000Z', bp: 400, bs: 100, ap: 400.1, as: 100 },
        },
      }),
    )
    const badQuoteExit = await runExit(fetchAlpacaLatestQuotes({ credentials, symbols: ['AAPL'] }), badQuoteMock.client)
    expect(expectAlpacaError(badQuoteExit).reason).toBe('response')

    const badAssetMock = makeMockHttp(() =>
      Response.json({
        symbol: 'MSFT',
        status: 'active',
        class: 'us_equity',
        tradable: true,
        shortable: true,
        easy_to_borrow: true,
      }),
    )
    const badAssetExit = await runExit(fetchAlpacaAsset({ credentials, symbol: 'AAPL' }), badAssetMock.client)
    expect(expectAlpacaError(badAssetExit).reason).toBe('response')

    const goodAssetMock = makeMockHttp(() =>
      Response.json({
        symbol: 'AAPL',
        status: 'active',
        class: 'us_equity',
        tradable: true,
        marginable: true,
        shortable: true,
        easy_to_borrow: true,
      }),
    )
    const asset = await Effect.runPromise(
      fetchAlpacaAsset({ credentials, symbol: 'AAPL' }).pipe(
        Effect.provideService(HttpClient.HttpClient, goodAssetMock.client),
      ),
    )
    expect(asset.symbol).toBe('AAPL')
    expect(asset.easy_to_borrow).toBe(true)
  })

  test('executes retry backoff cleanly under TestClock', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        let attempts = 0
        const mock = makeMockHttp(() => {
          attempts += 1
          if (attempts === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
          return Response.json([{ date: '2026-03-09', open: '09:30', close: '16:00' }])
        })
        const result = yield* fetchAlpacaCalendarDays({
          credentials,
          start: '2026-03-09',
          end: '2026-03-09',
          retry: { maxAttempts: 2, baseDelayMs: 500 },
        }).pipe(Effect.provideService(HttpClient.HttpClient, mock.client), Effect.provideService(Clock.Clock, clock))
        expect(result).toHaveLength(1)
        expect(attempts).toBe(2)
      }).pipe(Effect.scoped),
    )
  })
})
