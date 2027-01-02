import { expect, spyOn, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalCollectionHashesV1Result, canonicalHashV1Result, sha256 } from '../../hash'
import { streamingFixture, streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { IntradayCandidateEvidencePolicy, IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import * as streamingInputs from './inputs'
import { selectStreamingInputs } from './inputs'
import type { KafkaProjectionCut } from './kafka'
import { createLiveStreamingProjection, incorporateMarketRecord } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot, isOwnedMarketSnapshot } from './snapshot'
import { emptyWebullProjection } from './webull-projection'

const equivalent = (cut: KafkaProjectionCut, query: IntradaySnapshotQuery) => {
  const expected = constructStreamingSnapshot(cut, query)
  const compact = compactStreamingProjection(cut, query)
  const actual = Result.flatMap(compact, (projection) => constructStreamingSnapshot({ ...cut, projection }, query))
  if (Result.isFailure(expected)) {
    if (Result.isSuccess(actual)) throw new Error('Compaction accepted a rejected source cut')
    expect(actual.failure).toMatchObject({ reason: expected.failure.reason, message: expected.failure.message })
    expect(actual.failure.facts).toEqual(expected.failure.facts)
  } else {
    if (Result.isFailure(actual)) throw actual.failure
    expect(actual.success).toEqual(expected.success)
    expect(persistIntradayRecordRows(actual.success)).toEqual(persistIntradayRecordRows(expected.success))
  }
  return compact
}

test('query compaction preserves snapshot bytes with histories at their existing entry caps', () => {
  const fixture = streamingFixture()
  const fill = <A>(histories: ReadonlyMap<string, readonly A[]>, size: number, latest = false) =>
    new Map(
      [...histories].map(([symbol, entries]) => [
        symbol,
        Array.from({ length: size }, (_, index) =>
          structuredClone(entries[latest ? entries.length - 1 : index % entries.length]),
        ),
      ]),
    )
  const source = fixture.cut.projection
  const cut = {
    ...fixture.cut,
    projection: {
      ...source,
      bars: fill(source.bars, 244),
      features: fill(source.features, 64),
      technicalFeatures: fill(source.technicalFeatures, 64),
      quoteHistory: fill(source.quoteHistory, 512, true),
      tradeHistory: fill(source.tradeHistory, 512, true),
    },
  }
  const compact = Result.getOrThrow(equivalent(cut, fixture.query))
  expect([...compact.quoteHistory.values()].every((entries) => entries.length === 1)).toBe(true)
  expect([...compact.tradeHistory.values()].every((entries) => entries.length === 1)).toBe(true)
  expect([...compact.features.values()].every((entries) => entries.length === 1)).toBe(true)
  expect([...compact.technicalFeatures.values()].every((entries) => entries.length === 1)).toBe(true)
  expect(compact.sequence).toBe(source.sequence)
  expect(compact.minimumObservationMs).toBe(source.minimumObservationMs)
})

test('Liquidation retains only the original executable quotes despite full signal history and later quotes', () => {
  const { cut, query } = streamingFixture()
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...base } = query
  const symbols = ['QQQ', 'SMH']
  const request = {
    ...base,
    purpose: IntradaySnapshotPurpose.Liquidation,
    symbols,
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const expected = Result.getOrThrow(constructStreamingSnapshot(cut, request))
  const quoteHistory = new Map(cut.projection.quoteHistory)
  for (const symbol of symbols) {
    const history = quoteHistory.get(symbol)
    const last = history?.at(-1)
    if (history === undefined || last === undefined) throw new Error(`Missing ${symbol} quote fixture`)
    quoteHistory.set(symbol, [...history, { ...last, availableAtMs: Date.parse(query.observedAt) + 1 }])
  }
  const compact = Result.getOrThrow(equivalent({ ...cut, projection: { ...cut.projection, quoteHistory } }, request))
  expect(compact.bars.size).toBe(0)
  expect(compact.trades.size).toBe(0)
  expect(compact.features.size).toBe(0)
  const actual = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, request))
  expect(actual).toEqual(expected)
  expect(actual.manifest.streaming.records).toHaveLength(2)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(actual.manifest, Result.getOrThrow(persistIntradayRecordRows(actual))),
    ),
  ).toEqual(actual)
})

test('EntryPricing retains latest quote and latest trade per symbol while ignoring later records', () => {
  const { cut, query } = streamingFixture()
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...base } = query
  const symbols = ['QQQ', 'SMH']
  const request = {
    ...base,
    purpose: IntradaySnapshotPurpose.EntryPricing,
    symbols,
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const expected = Result.getOrThrow(constructStreamingSnapshot(cut, request))
  const quoteHistory = new Map(cut.projection.quoteHistory)
  const tradeHistory = new Map(cut.projection.tradeHistory)
  for (const symbol of symbols) {
    const quotes = quoteHistory.get(symbol)
    const lastQuote = quotes?.at(-1)
    if (quotes === undefined || lastQuote === undefined) throw new Error(`Missing ${symbol} quote fixture`)
    quoteHistory.set(symbol, [...quotes, { ...lastQuote, availableAtMs: Date.parse(query.observedAt) + 1 }])
    const trades = tradeHistory.get(symbol)
    const lastTrade = trades?.at(-1)
    if (trades === undefined || lastTrade === undefined) throw new Error(`Missing ${symbol} trade fixture`)
    tradeHistory.set(symbol, [...trades, { ...lastTrade, availableAtMs: Date.parse(query.observedAt) + 1 }])
  }
  const compact = Result.getOrThrow(
    equivalent({ ...cut, projection: { ...cut.projection, quoteHistory, tradeHistory } }, request),
  )
  expect(compact.bars.size).toBe(0)
  expect(compact.trades.size).toBe(2)
  expect(compact.features.size).toBe(0)
  const actual = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, request))
  expect(actual).toEqual(expected)
  expect(actual.manifest.streaming.records).toHaveLength(4)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(actual.manifest, Result.getOrThrow(persistIntradayRecordRows(actual))),
    ),
  ).toEqual(actual)
})

test('legacy quote-only EntryPricing snapshot reproduces identically with empty trades', () => {
  const { cut, query } = streamingFixture()
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...base } = query
  const request = {
    ...base,
    purpose: IntradaySnapshotPurpose.EntryPricing,
    symbols: ['QQQ', 'SMH'],
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const legacyCut = {
    ...cut,
    projection: {
      ...cut.projection,
      trades: new Map(),
      tradeHistory: new Map(),
    },
  }
  const legacy = Result.getOrThrow(constructStreamingSnapshot(legacyCut, request))
  expect(legacy.trades).toHaveLength(0)
  expect(legacy.manifest.streaming.records).toHaveLength(2)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(legacy.manifest, Result.getOrThrow(persistIntradayRecordRows(legacy))),
    ),
  ).toEqual(legacy)
})

test('each boundary rechecks the calendar before source bounds and input selection', () => {
  const { cut, query } = streamingFixture()
  const request = structuredClone(query)
  const selected = Result.getOrThrow(selectStreamingInputs(cut.projection, request))
  const projection = Result.getOrThrow(compactStreamingProjection(cut, request))
  const invalidCut = {
    ...cut,
    projection: { ...projection, features: new Map() },
    positions: [...cut.positions].reverse(),
  }
  expect(constructStreamingSnapshot(invalidCut, request)).toMatchObject({ failure: { reason: 'watermark' } })
  expect(compactStreamingProjection(invalidCut, request)).toMatchObject({ failure: { reason: 'watermark' } })

  Object.assign(request.calendar.providerSessions[0]!, { regularCloseAt: request.rangeEndAt })
  expect(selected.request.calendar).toEqual(query.calendar)
  const invalidCalendar = {
    failure: { reason: 'request', message: 'intraday calendar observation hash does not match its normalized content' },
  }
  expect(constructStreamingSnapshot({ ...cut, projection }, request)).toMatchObject(invalidCalendar)
  expect(compactStreamingProjection(invalidCut, request)).toMatchObject(invalidCalendar)
  expect(selectStreamingInputs(projection, request)).toMatchObject(invalidCalendar)
})

test('both the original and copied query must satisfy policy before selecting inputs', () => {
  const { cut, query } = streamingFixture()
  const invalidPolicy = Object.defineProperty({ ...query }, 'allowSparseExcursionBars', { value: true })
  const forbidden = {
    failure: { reason: 'request', message: 'sparse excursion bars require a protection excursion query' },
  }
  expect(compactStreamingProjection(cut, invalidPolicy)).toMatchObject(forbidden)
  expect(constructStreamingSnapshot(cut, invalidPolicy)).toMatchObject(forbidden)
  const request = Object.defineProperty({ ...query }, 'maximumQuoteAgeMs', { enumerable: false })
  const missingLimit = {
    failure: { reason: 'request', message: 'maximum quote age must be between one second and five minutes' },
  }
  expect(compactStreamingProjection(cut, request)).toMatchObject(missingLimit)
  expect(constructStreamingSnapshot(cut, request)).toMatchObject(missingLimit)
})

test('compaction retains candidate exclusions and rejected, incomplete or unobserved cut failures', () => {
  const fixture = streamingFixture()
  const query = { ...fixture.query, candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2 }
  const withdrawn = streamingFixtureFromRaw(
    {
      ...fixture.archive,
      quotes: fixture.archive.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, askPrice: 0, askSize: 0 } : quote,
      ),
    },
    query,
  )
  equivalent(withdrawn.cut, query)
  equivalent({ ...fixture.cut, positions: [] }, fixture.query)
  equivalent(
    { ...fixture.cut, projection: { ...fixture.cut.projection, availabilityMode: 'simulated' } },
    fixture.query,
  )
  equivalent(fixture.cut, {
    ...fixture.query,
    observedAt: new Date(fixture.cut.bootstrap.observedAtMs - 1).toISOString(),
  })
  equivalent(
    {
      ...fixture.cut,
      projection: {
        ...fixture.cut.projection,
        rejections: new Map([
          [
            `${fixture.query.sourceTopics.quotes}:0`,
            [{ availableAtMs: Date.parse(fixture.query.observedAt) - 1, offset: '999', reason: 'malformed-source' }],
          ],
        ]),
      },
    },
    fixture.query,
  )
})

test('compaction retains native Webull capture bytes and first availability alongside the primary source', () => {
  const fixture = streamingFixture()
  const source = fixture.cut.projection.sources.get(fixture.query.universeId)
  if (source === undefined) throw new Error('Fixture source is required')
  const topic = 'webull'
  const universe = { ...source, topics: { ...source.topics, webullBars: topic } }
  const end = Date.parse(fixture.query.rangeEndAt)
  const payload = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol: 'AAPL',
          delay_minutes: '0',
          result: [
            {
              time: new Date(end - 60_000).toISOString().replace('Z', '+0000'),
              trading_session: 'RTH',
              open: '100',
              high: '102',
              low: '99',
              close: '101.000000000000000001',
              volume: '25000',
            },
          ],
        },
      ],
    }),
  )
  const value = JSON.stringify({
    version: 1,
    provider: 'webull',
    feed: 'nasdaq_basic',
    captureId: '96d77600-414a-4211-9342-f3a986254fbc',
    receivedAt: new Date(end).toISOString(),
    source: {
      type: 'http',
      endpoint: '/market-data/stocks/bars/list',
      requestedSymbols: ['AAPL'],
      requestBody: JSON.stringify({
        symbols: ['AAPL'],
        category: 'US_STOCK',
        timespan: 'M1',
        count: '5',
        real_time_required: true,
        trading_sessions: 'PRE,RTH,ATH',
        start_time: end - 300_000,
        end_time: end - 1,
      }),
    },
    payloadBase64: payload.toString('base64'),
    payloadSha256: sha256(payload),
  })
  const projection = incorporateMarketRecord(
    { ...fixture.cut.projection, webull: emptyWebullProjection(topic) },
    { topic, partition: 0, offset: '0', timestampMs: end, value },
    universe,
    end + 1,
  )
  const retained = projection.webull.bars.get('AAPL')
  if (retained === undefined) throw new Error('Webull fixture bar is required')
  const cut = {
    ...fixture.cut,
    projection: {
      ...projection,
      webull: {
        ...projection.webull,
        bars: new Map([['AAPL', Array.from({ length: 64 }, () => structuredClone(retained[0]!))]]),
      },
    },
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: [
        ...fixture.cut.bootstrap.partitions,
        { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
      ],
    },
    positions: [...fixture.cut.positions, { topic, partition: 0, offset: '1' }],
  }
  const compact = Result.getOrThrow(equivalent(cut, fixture.query))
  expect(compact.webull.bars.get('AAPL')).toHaveLength(1)
  expect(compact.webull.recentRecordHashes.size).toBe(0)
  const bar = compact.webull.bars.get('AAPL')?.[0]
  expect(bar?.delivery.record.value).toBe(value)
  expect(bar?.delivery.availableAtMs).toBe(end + 1)

  // LiveStreamingProjection.isolateCompactProjection preserves stripped Webull recentRecordHashes for worker IPC.
  const live = createLiveStreamingProjection(fixture.cut.projection.epoch, undefined, topic)
  live.incorporate({ topic, partition: 0, offset: '0', timestampMs: end, value }, universe, end + 1)
  expect(live.snapshot().webull.recentRecordHashes.size).toBe(1)
  const isolated = live.isolateCompactProjection(compact)
  expect(isolated.webull.recentRecordHashes.size).toBe(0)
})

test('constructStreamingSnapshot reuses worker-selected inputs across structuredClone IPC and falls back on mutation', () => {
  const fixture = streamingFixture()
  const spy = spyOn(streamingInputs, 'selectStreamingInputs')
  try {
    const compact = Result.getOrThrow(compactStreamingProjection(fixture.cut, fixture.query))
    expect(spy).toHaveBeenCalledTimes(1)

    // Simulate worker_threads postMessage via structuredClone.
    const transferred = structuredClone(compact)
    spy.mockClear()
    const fromWorker = Result.getOrThrow(
      constructStreamingSnapshot({ ...fixture.cut, projection: transferred }, fixture.query),
    )
    expect(spy).toHaveBeenCalledTimes(0)
    expect(fromWorker.manifest).toEqual(fixture.snapshot.manifest)
    expect(persistIntradayRecordRows(fromWorker)).toEqual(persistIntradayRecordRows(fixture.snapshot))

    // Post-compaction mutation (clearing bars or swapping features) invalidates the preselected cache and falls back.
    const mutatedFeatures = { ...structuredClone(compact), features: new Map() }
    spy.mockClear()
    expect(
      Result.isFailure(constructStreamingSnapshot({ ...fixture.cut, projection: mutatedFeatures }, fixture.query)),
    ).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)

    const clearedBars = structuredClone(compact)
    ;(clearedBars.bars as Map<string, unknown>).clear()
    spy.mockClear()
    expect(
      Result.isFailure(constructStreamingSnapshot({ ...fixture.cut, projection: clearedBars }, fixture.query)),
    ).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)

    // A different query against the same compacted projection also falls back cleanly.
    spy.mockClear()
    const differentObserved = {
      ...fixture.query,
      observedAt: new Date(Date.parse(fixture.query.observedAt) + 1_000).toISOString(),
    }
    const recomputed = Result.getOrThrow(
      constructStreamingSnapshot({ ...fixture.cut, projection: structuredClone(compact) }, differentObserved),
    )
    expect(spy).toHaveBeenCalledTimes(1)
    expect(recomputed.manifest.observedAt).toBe(differentObserved.observedAt)
  } finally {
    spy.mockRestore()
  }
})

test('canonical encoding cache preserves exact hashes for frozen bars and never caches mutable unfrozen bars', () => {
  const fixture = streamingFixture()
  const baseBars = fixture.cut.projection.bars
  const frozenBars = new Map(
    [...baseBars].map(([symbol, history]) => [
      symbol,
      history.map((entry) => ({ ...entry, value: Object.freeze({ ...entry.value }) })),
    ]),
  )
  const frozenCut = { ...fixture.cut, projection: { ...fixture.cut.projection, bars: frozenBars } }
  const firstFrozen = Result.getOrThrow(constructStreamingSnapshot(frozenCut, fixture.query))
  const secondFrozen = Result.getOrThrow(constructStreamingSnapshot(frozenCut, fixture.query))
  expect(secondFrozen.manifest).toEqual(firstFrozen.manifest)
  expect(secondFrozen.manifest.barsContentHash).toBe(fixture.snapshot.manifest.barsContentHash)
  expect(secondFrozen.manifest.contentHash).toBe(fixture.snapshot.manifest.contentHash)
  expect(secondFrozen.manifest.snapshotId).toBe(fixture.snapshot.manifest.snapshotId)
  expect(Result.getOrThrow(persistIntradayRecordRows(secondFrozen))).toEqual(
    Result.getOrThrow(persistIntradayRecordRows(fixture.snapshot)),
  )

  const mutableBars = new Map(
    [...baseBars].map(([symbol, history]) => [
      symbol,
      history.map((entry) => ({ ...entry, value: { ...entry.value } })),
    ]),
  )
  const firstMutableEntry = mutableBars.get('AAPL')?.[0]
  if (firstMutableEntry === undefined) throw new Error('Expected mutable AAPL bar')
  const mutableCut = { ...fixture.cut, projection: { ...fixture.cut.projection, bars: mutableBars } }
  const beforeMutation = Result.getOrThrow(constructStreamingSnapshot(mutableCut, fixture.query))
  const originalVolume = beforeMutation.bars.find((bar) => bar.symbol === 'AAPL')?.volume
  ;(firstMutableEntry.value as { volume: number }).volume = firstMutableEntry.value.volume + 1
  // Post-call mutation of caller-owned unfrozen input cannot mutate the owned snapshot.
  expect(beforeMutation.bars.find((bar) => bar.symbol === 'AAPL')?.volume).toBe(originalVolume)
  const afterMutation = Result.getOrThrow(constructStreamingSnapshot(mutableCut, fixture.query))
  expect(afterMutation.manifest.barsContentHash).not.toBe(beforeMutation.manifest.barsContentHash)
  expect(afterMutation.manifest.contentHash).not.toBe(beforeMutation.manifest.contentHash)

  // Tampered price on a snapshot copy loses owned identity and fails replay verification.
  const firstBar = beforeMutation.bars[0]!
  const tampered = {
    ...beforeMutation,
    bars: [{ ...firstBar, close: firstBar.close + 1 }, ...beforeMutation.bars.slice(1)],
  }
  expect(isOwnedMarketSnapshot(beforeMutation)).toBe(true)
  expect(isOwnedMarketSnapshot(tampered)).toBe(false)
  const rows = Result.getOrThrow(persistIntradayRecordRows(tampered))
  expect(Result.isFailure(reproduceStreamingSnapshot(tampered.manifest, rows))).toBe(true)

  // Shared-context collection hashing matches whole-array and per-item canonical hashes bit-for-bit.
  const collection = Result.getOrThrow(canonicalCollectionHashesV1Result(beforeMutation.bars))
  expect(collection.collectionHash).toBe(Result.getOrThrow(canonicalHashV1Result(beforeMutation.bars)))
  expect(collection.itemHashes.get(firstBar)).toBe(Result.getOrThrow(canonicalHashV1Result(firstBar)))
  const invalid = canonicalCollectionHashesV1Result([{ ok: 1 }, { bad: Number.NaN }])
  expect(Result.isFailure(invalid)).toBe(true)
  if (Result.isFailure(invalid)) expect(invalid.failure.path).toBe('$[1].bad')
})
