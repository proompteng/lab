import { describe, expect, test } from 'bun:test'

import { ConfigProvider, Effect } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { fetchBars } from './alpaca'
import { loadConfig, type PublisherConfig } from './config'
import { buildPublication, canonicalSymbolHash, type AlpacaBar } from './domain'
import { loadPublication, parsePublicationArguments } from './publish'

const id = 'macro-swing-growth-v1'
const hash = 'ce9c46af1661add765e94bf82289c389e1e432dda7ddf7a16d6a90a7a47ece2a'
const start = '2022-01-27'
const end = '2022-01-28'
const now = Date.parse('2022-01-28T22:30:00Z')
// Pin Bayn's macro-swing-growth/policy.ts panel order without importing a second service into the publisher image.
const panel = 'SPY EFA EEM VNQ DBC GLD IEF TLT NVDA AVGO AMD MU MRVL COHR WDC LITE CRDO'.split(' ')
const symbols = [...panel].sort()
const build = { sourceRevision: 'a'.repeat(40), imageRepository: 'registry.test/lab/signal-publisher' }

const config = (overrides: Record<string, string> = {}) =>
  loadConfig(build).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        SIGNAL_CLICKHOUSE_URL: 'http://clickhouse.test',
        SIGNAL_CLICKHOUSE_USERNAME: 'fixture',
        SIGNAL_CLICKHOUSE_PASSWORD: 'fixture',
        APCA_API_KEY_ID: 'fixture',
        APCA_API_SECRET_KEY: 'fixture',
        SIGNAL_CODE_REVISION: build.sourceRevision,
        SIGNAL_IMAGE_REPOSITORY: build.imageRepository,
        SIGNAL_IMAGE_DIGEST: `sha256:${'b'.repeat(64)}`,
        SIGNAL_UNIVERSE_ID: id,
        ...overrides,
      }),
    ),
  )

const configError = (overrides: Record<string, string>) => Effect.runPromise(Effect.flip(config(overrides)))

const session = (date: string) => ({ date, open: '09:30', close: '16:00' })
const bar = (date: string): AlpacaBar => ({
  t: `${date}T05:00:00Z`,
  o: 100,
  h: 102,
  l: 99,
  c: 101,
  v: 1_000,
  n: 10,
  vw: 101,
})
const barsFor = (roster: readonly string[], ...dates: string[]) =>
  Object.fromEntries(roster.map((symbol) => [symbol, dates.map(bar)]))

const input = (settings: PublisherConfig) => ({
  barsBySymbol: barsFor(settings.symbols, settings.startDate),
  calendar: [session(settings.startDate)],
  symbols: settings.symbols,
  universeId: settings.universe.id,
  universeSymbolHash: settings.universe.symbolHash,
  feed: settings.alpaca.feed,
  calendarVersion: settings.calendarVersion,
  requestedStart: settings.startDate,
  publicationAsOf: settings.startDate,
  finalizedAt: `${settings.startDate} 23:30:00.000`,
  provenance: settings.provenance,
})

describe('macro-swing-growth-v1 daily universe', () => {
  test('selects the frozen Bayn panel by ID, independent of input order', async () => {
    const settings = await Effect.runPromise(config())
    expect(settings.universe).toEqual({ id, symbolHash: hash })
    expect(settings.symbols).toHaveLength(17)
    expect(settings.symbols).toEqual(symbols)
    expect(canonicalSymbolHash(panel)).toBe(hash)
    expect(canonicalSymbolHash([...panel].reverse())).toBe(hash)
    expect(settings.startDate).toBe(start)
    expect(settings.alpaca.feed).toBe('sip')
    expect(settings.finalizationLagMinutes).toBe(90)
    const explicit = await Effect.runPromise(
      config({
        SIGNAL_SYMBOLS: panel.join(','),
        SIGNAL_UNIVERSE_SYMBOL_HASH: hash,
        SIGNAL_START_DATE: start,
        SIGNAL_ALPACA_FEED: 'sip',
      }),
    )
    expect(buildPublication(input(explicit))).toEqual(buildPublication(input(settings)))
  })

  test.each([
    { change: 'missing', roster: panel.slice(1) },
    { change: 'extra', roster: [...panel, 'QQQ'] },
    { change: 'substituted', roster: [...panel.slice(1), 'QQQ'] },
    { change: 'five ETFs', roster: ['DBC', 'EFA', 'IEF', 'SPY', 'VNQ'] },
  ])('rejects roster drift ($change) even with a recomputed hash', async ({ roster }) => {
    const symbolHash = canonicalSymbolHash(roster)
    const failure = await configError({
      SIGNAL_SYMBOLS: roster.join(','),
      SIGNAL_UNIVERSE_SYMBOL_HASH: symbolHash,
      SIGNAL_START_DATE: start,
    })
    expect(failure.message).toContain(id)
    const valid = input(await Effect.runPromise(config()))
    expect(() =>
      buildPublication({
        ...valid,
        symbols: roster,
        universeSymbolHash: symbolHash,
        barsBySymbol: barsFor(roster, start),
      }),
    ).toThrow(id)
  })

  test.each([
    ['SIGNAL_SYMBOLS', [...panel, 'spy'].join(',')],
    ['SIGNAL_UNIVERSE_SYMBOL_HASH', '0'.repeat(64)],
    ['SIGNAL_START_DATE', '2022-01-26'],
    ['SIGNAL_ALPACA_FEED', 'iex'],
    ['SIGNAL_FINALIZATION_LAG_MINUTES', '14'],
  ])('rejects conflicting %s', async (name, value) => {
    const failure = await configError({ [name]: value })
    expect(failure.message).toContain(name)
  })

  test('rejects duplicate symbols before hashing or building a snapshot', async () => {
    const valid = input(await Effect.runPromise(config()))
    const duplicates = [...panel, 'spy']
    expect(() => canonicalSymbolHash(duplicates)).toThrow('symbols must be unique')
    expect(() => buildPublication({ ...valid, symbols: duplicates })).toThrow('symbols must be unique')
  })

  test('does not default or change the five-ETF V2 contract', async () => {
    const taa = 'cross-asset-taa-v1'
    const taaHash = 'c15a52d125073a20c3addee154974ef32b4ef009c40a46b05b54743f075c0fe8'
    const failure = await configError({ SIGNAL_UNIVERSE_ID: taa })
    expect(failure.message).toContain('SIGNAL_SYMBOLS')
    const settings = await Effect.runPromise(
      config({
        SIGNAL_UNIVERSE_ID: taa,
        SIGNAL_UNIVERSE_SYMBOL_HASH: taaHash,
        SIGNAL_SYMBOLS: 'DBC,EFA,IEF,SPY,VNQ',
        SIGNAL_START_DATE: '2016-01-04',
        SIGNAL_ALPACA_FEED: 'sip',
      }),
    )
    expect(buildPublication(input(settings)).manifest).toMatchObject({
      universe_id: taa,
      universe_symbol_hash: taaHash,
      symbol_count: 5,
      requested_start: '2016-01-04',
      snapshot_id: 'f169a7877972fdfef59872fa925d0de3ac2e96c1c946c6ed15c56b9ca394ecdc',
      manifest_content_hash: '8ae84cd65ff049d36f7ec45122bf80d1c5f5f8f7f73b0add155f073d61a98577',
    })
  })
})

const alpaca = (requests: URL[], page: (url: URL) => unknown) =>
  HttpClient.make((request, url) => {
    requests.push(url)
    const body = url.pathname === '/v2/calendar' ? [session(start), session(end)] : page(url)
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)))
  })

const backfill = (from = start) => ['backfill', '--start', from, '--end', end]

const load = (client: HttpClient.HttpClient, args: readonly string[], clock: number) =>
  TestClock.setTime(clock).pipe(
    Effect.andThen(config()),
    Effect.flatMap((settings) => loadPublication(settings, parsePublicationArguments(args), clock)),
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.provide(TestClock.layer()),
  )

describe('macro-swing-growth-v1 Alpaca Basic history', () => {
  test.each([
    { args: ['daily'], clock: now, until: '2022-01-28T22:15:00.000Z' },
    { args: backfill(), clock: now + 86_400_000, until: '2022-01-28T23:59:59.999Z' },
  ])('requests only delayed adjusted 1Day SIP bars on every page for $args', async ({ args, clock, until }) => {
    const requests: URL[] = []
    const client = alpaca(requests, (url) => {
      const next = url.searchParams.has('page_token')
      return {
        bars: barsFor(next ? symbols.slice(8) : symbols.slice(0, 8), start, end),
        next_page_token: next ? null : 'page-2',
      }
    })
    const publication = await Effect.runPromise(load(client, args, clock))
    expect(requests.map((url) => url.pathname)).toEqual(['/v2/calendar', '/v2/stocks/bars', '/v2/stocks/bars'])
    expect(requests[0].searchParams.get('start')).toBe(start)
    expect(requests[0].searchParams.get('end')).toBe(end)
    for (const url of requests.slice(1)) {
      expect(url.origin).toBe('https://data.alpaca.markets')
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        symbols: symbols.join(','),
        timeframe: '1Day',
        adjustment: 'all',
        feed: 'sip',
        start: `${start}T00:00:00Z`,
        end: until,
        asof: end,
      })
    }
    expect(requests[2].searchParams.get('page_token')).toBe('page-2')
    expect(publication.manifest).toMatchObject({
      universe_id: id,
      universe_symbol_hash: hash,
      symbol_count: 17,
      session_count: 2,
      bar_count: 34,
      source_feed: 'sip',
      adjustment: 'all',
      requested_start: start,
      publication_asof: end,
    })
    for (const date of [start, end]) {
      expect(publication.bars.filter((row) => row.session_date === date).map((row) => row.symbol)).toEqual(symbols)
    }
  })

  test('refuses early backfills before HTTP and unfinalized sessions before fetching bars', async () => {
    const requests: URL[] = []
    const client = alpaca(requests, () => ({}))
    const early = await Effect.runPromise(Effect.flip(load(client, backfill('2022-01-26'), now)))
    expect(early.message).toContain(start)
    expect(requests).toHaveLength(0)
    const unfinished = await Effect.runPromise(Effect.flip(load(client, backfill(), now - 1)))
    expect(unfinished.message).toContain('not finalized')
    expect(requests.map((url) => url.pathname)).toEqual(['/v2/calendar'])
  })

  test('does not request a subset under the preset hash', async () => {
    const requests: URL[] = []
    const client = alpaca(requests, () => ({}))
    const settings = await Effect.runPromise(config())
    const request = fetchBars({ ...settings, symbols: ['SPY'] }, start, end, '2022-01-28T22:15:00Z')
    const failure = await Effect.runPromise(
      Effect.flip(request.pipe(Effect.provideService(HttpClient.HttpClient, client))),
    )
    expect(failure.message).toContain('symbol hash')
    expect(requests).toHaveLength(0)
  })

  test.each([
    { from: '2022-01-26', until: '2022-01-28T22:15:00Z' },
    { from: start, until: '2022-01-29T00:00:00Z' },
    { from: start, until: 'invalid' },
    { from: start, until: '2022-01-28T22:15:00.001Z' },
  ])('refuses direct requests outside the history window ($from to $until)', async ({ from, until }) => {
    const requests: URL[] = []
    const settings = await Effect.runPromise(config())
    const client = alpaca(requests, () => ({}))
    const request = TestClock.setTime(now).pipe(
      Effect.andThen(fetchBars(settings, from, end, until)),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
    )
    const failure = await Effect.runPromise(Effect.flip(request))
    expect(failure.phase).toBe('validation')
    expect(requests).toHaveLength(0)
  })

  test.each([
    { reason: 'unadjusted page', payload: { adjustment: 'raw' } },
    { reason: 'unadjusted bar', payload: { bars: { CRDO: [{ ...bar(start), adjustment: 'raw' }] } } },
    { reason: 'intraday data', payload: { timeframe: '1Min' } },
    { reason: 'another feed', payload: { feed: 'iex' } },
    { reason: 'missing price', payload: { bars: { CRDO: [{ ...bar(start), c: undefined }] } } },
  ])('rejects $reason at the provider boundary', async ({ payload }) => {
    const client = alpaca([], () => ({ bars: barsFor(panel, start, end), next_page_token: null, ...payload }))
    const failure = await Effect.runPromise(Effect.flip(load(client, backfill(), now)))
    expect(failure).toMatchObject({ phase: 'provider' })
    expect(failure.message).toContain('Alpaca bars response is invalid')
  })

  test('rejects a gap, duplicate, extra symbol or invalid bar anywhere in the snapshot', async () => {
    const valid = input(await Effect.runPromise(config()))
    const build = (overrides: Record<string, AlpacaBar[]>) =>
      buildPublication({
        ...valid,
        calendar: [session(start), session(end)],
        publicationAsOf: end,
        finalizedAt: `${end} 22:30:00.000`,
        barsBySymbol: { ...barsFor(panel, start, end), ...overrides },
      })
    expect(() => build({ CRDO: [bar(end)] })).toThrow(`missing CRDO ${start}`)
    expect(() => build({ WDC: [bar(start)] })).toThrow(`missing WDC ${end}`)
    expect(() => build({ SPY: [bar(start), bar(end), bar(end)] })).toThrow('duplicate adjusted bar')
    expect(() => build({ QQQ: [bar(start), bar(end)] })).toThrow('unexpected symbols')
    for (const invalid of [{ c: NaN }, { v: Infinity }, { n: NaN }, { adjustment: 'raw' }]) {
      expect(() => build({ NVDA: [{ ...bar(start), ...invalid }, bar(end)] })).toThrow('NVDA')
    }
  })
})
