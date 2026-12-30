import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { isContinuousMarket } from '../../market-hours'
import type { MarketCalendarObservation } from '../../broker/alpaca/model'
import { exchangeSessions } from '../../market-hours'
import { IntradayCandidateEvidencePolicy } from './model'
import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { sha256, canonicalHashV1Result } from '../../hash'
import {
  IntradayIngestionDelayDirection,
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradayMarketSnapshot,
  type IntradaySnapshotRequest,
} from './model'
import type { IntradayBarRow, IntradayQuoteRow, IntradayTradeRow } from './rows'
import {
  candidateAvailability,
  compareRecords,
  lineageOf,
  normalizeBar,
  normalizeQuote,
  normalizeTrade,
  persistIntradayRecordRows,
  reverifyIntradayMarketSnapshot,
  validateBarCoverage,
  validateBarStructure,
  validateIdentity,
  verifyIntradaySnapshot,
  verifyIntradaySnapshotQuery,
  verifyIntradaySnapshotRequest,
} from './verification'

const symbols = ['AMD', 'NVDA'] as const
const barsTopic = 'torghut.bars.1m.v1'
const quotesTopic = 'torghut.quotes.v1'
const tradesTopic = 'torghut.trades.v1'
const calendarMaterial = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: '2026-08-18', end: '2026-08-18' },
  timeZone: 'UTC' as const,
  sessions: [{ date: '2026-08-18', openAt: '2026-08-18T13:30:00.000Z', closeAt: '2026-08-18T20:00:00.000Z' }],
})
const calendar = {
  ...calendarMaterial,
  normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)),
}

const request: IntradaySnapshotRequest & { readonly calendar: MarketCalendarObservation } = {
  sessionDate: '2026-08-18',
  calendar,
  rangeStartAt: '2026-08-18T13:30:00.000Z',
  rangeEndAt: '2026-08-18T13:35:00.000Z',
  observedAt: '2026-08-18T13:35:30.000Z',
  universeId: 'torghut-core-equity-v1',
  universeSymbolHash: sha256(symbols.join(',')),
  universe: symbols,
  feed: 'sip',
  delayClass: 'real_time_consolidated',
  sourceTopics: { bars: barsTopic, quotes: quotesTopic, trades: tradesTopic },
  maximumQuoteAgeMs: 60_000,
  minimumWatermarkLagMs: 30_000,
  archiveWatermarks: [
    { sourceTopic: barsTopic, sourcePartition: 0, inclusiveLastOffset: '10' },
    { sourceTopic: quotesTopic, sourcePartition: 0, inclusiveLastOffset: '12' },
    { sourceTopic: tradesTopic, sourcePartition: 0, inclusiveLastOffset: '14' },
  ],
}

type IntradayIdentityRow = Omit<IntradayQuoteRow, 'bid_price' | 'bid_size' | 'ask_price' | 'ask_size'>

const identity = (symbol: string, eventAt: string, sourceTopic: string, sourceOffset: number): IntradayIdentityRow => ({
  provider: 'alpaca',
  universe_id: request.universeId,
  universe_symbol_hash: request.universeSymbolHash,
  feed: request.feed,
  market_session: 'regular',
  delay_class: request.delayClass,
  symbol,
  event_at: eventAt,
  ingested_at: eventAt,
  source_topic: sourceTopic,
  source_partition: '0',
  source_offset: String(sourceOffset),
  schema_version: '1',
})

const makeRows = () => {
  let offset = 1
  const bars: IntradayBarRow[] = symbols.flatMap((symbol) =>
    Array.from({ length: 5 }, (_, minute) => {
      const eventAt = `2026-08-18T13:3${minute}:00.000Z`
      const ingestedAt = `2026-08-18T13:3${minute + 1}:00.000Z`
      return {
        ...identity(symbol, eventAt, barsTopic, offset++),
        ingested_at: ingestedAt,
        channel: 'bars',
        is_final: '1',
        open: '100',
        high: '102',
        low: '99',
        close: String(100 + minute / 10),
        volume: '1000',
        vwap: '100.5',
        trade_count: '100',
      }
    }),
  )
  const quotes: IntradayQuoteRow[] = symbols.map((symbol) => ({
    ...identity(symbol, '2026-08-18T13:35:15.000Z', quotesTopic, offset++),
    bid_price: '100',
    bid_size: '10',
    ask_price: '100.02',
    ask_size: '12',
  }))
  const trades: IntradayTradeRow[] = symbols.map((symbol) => ({
    ...identity(symbol, '2026-08-18T13:35:10.000Z', tradesTopic, offset++),
    price: '100.01',
    size: '5',
  }))
  const archiveWatermarks = request.archiveWatermarks.map((watermark) => ({
    source_topic: watermark.sourceTopic,
    source_partition: String(watermark.sourcePartition),
    inclusive_last_offset: watermark.inclusiveLastOffset,
  }))
  return { archiveWatermarks, bars, quotes, trades }
}

const success = <A, E>(result: Result.Result<A, E>): A => Result.getOrThrow(result)
const error = <A, E>(result: Result.Result<A, E>): E => Result.getOrThrow(Result.flip(result))

describe('immutable intraday market snapshot', () => {
  test.each(['quote', 'trade', 'completion-bar'] as const)(
    'retains an unavailable candidate without blocking its required benchmark: %s',
    (missing) => {
      const rows = makeRows()
      const candidateRequest = { ...request, symbols, candidateSymbols: ['AMD'] }
      const snapshot = success(
        verifyIntradaySnapshot(candidateRequest, {
          ...rows,
          quotes: missing === 'quote' ? rows.quotes.filter((row) => row.symbol !== 'AMD') : rows.quotes,
          trades: missing === 'trade' ? rows.trades.filter((row) => row.symbol !== 'AMD') : rows.trades,
          bars:
            missing === 'completion-bar'
              ? rows.bars.filter((row) => row.symbol !== 'AMD' || row.event_at !== '2026-08-18T13:34:00.000Z')
              : rows.bars,
        }),
      )
      expect(snapshot.manifest).toMatchObject({
        candidateSymbols: ['AMD'],
        candidateExclusions: [{ symbol: 'AMD', reason: 'not-ready' }],
      })
      expect(snapshot.latestQuotes['NVDA']).toBeDefined()
      expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
    },
  )

  test('admits a candidate with a verified post-range quote but no post-range trade', () => {
    const rows = makeRows()
    const candidateRequest = {
      ...request,
      symbols,
      candidateSymbols: ['AMD'],
      candidateEvidencePolicy: IntradayCandidateEvidencePolicy.QuoteWithWindowTrade,
    }
    const snapshot = success(
      verifyIntradaySnapshot(candidateRequest, {
        ...rows,
        trades: rows.trades.map((row) =>
          row.symbol === 'AMD'
            ? { ...row, event_at: '2026-08-18T13:34:50.000Z', ingested_at: '2026-08-18T13:34:50.000Z' }
            : row,
        ),
      }),
    )
    expect(snapshot.manifest.candidateExclusions).toEqual([])
    expect(snapshot.latestQuotes['AMD']).toBeDefined()
    expect(snapshot.latestQuotes['NVDA']).toBeDefined()
    expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
  })

  test('excludes a candidate with a verified post-range quote but no trade at all', () => {
    const rows = makeRows()
    const candidateRequest = {
      ...request,
      symbols,
      candidateSymbols: ['AMD'],
      candidateEvidencePolicy: IntradayCandidateEvidencePolicy.QuoteWithWindowTrade,
    }
    const snapshot = success(
      verifyIntradaySnapshot(candidateRequest, {
        ...rows,
        trades: rows.trades.filter((row) => row.symbol !== 'AMD'),
      }),
    )
    expect(snapshot.manifest.candidateExclusions).toEqual([
      { symbol: 'AMD', reason: 'not-ready', message: 'intraday snapshot lacks a trade for candidate symbol' },
    ])
    expect(snapshot.latestQuotes['AMD']).toBeDefined()
    expect(snapshot.latestQuotes['NVDA']).toBeDefined()
  })

  test('still requires a post-range trade for non-candidate symbols in candidate selection', () => {
    const rows = makeRows()
    const candidateRequest = { ...request, symbols, candidateSymbols: ['AMD'] }
    expect(
      error(
        verifyIntradaySnapshot(candidateRequest, {
          ...rows,
          trades: rows.trades.filter((row) => row.symbol !== 'NVDA'),
        }),
      ),
    ).toMatchObject({ reason: 'not-ready', facts: { symbol: 'NVDA' } })
  })

  test('still requires a post-range trade outside candidate selection', () => {
    const rows = makeRows()
    expect(
      error(
        verifyIntradaySnapshot(
          { ...request, symbols },
          { ...rows, trades: rows.trades.filter((row) => row.symbol !== 'AMD') },
        ),
      ),
    ).toMatchObject({ reason: 'not-ready', facts: { symbol: 'AMD' } })
  })

  test.each(['quote', 'trade'] as const)(
    'excludes a promptly ingested candidate with a %s older than its decision-time bound',
    (staleKind) => {
      const freshAt = '2026-08-18T13:35:25.000Z'
      const staleAt = '2026-08-18T13:35:19.000Z'
      const rows = makeRows()
      const candidateRequest = { ...request, symbols, candidateSymbols: ['AMD'], maximumQuoteAgeMs: 10_000 }
      const observedRows = {
        ...rows,
        quotes: rows.quotes.map((row) => {
          const at = row.symbol === 'AMD' && staleKind === 'quote' ? staleAt : freshAt
          return { ...row, event_at: at, ingested_at: at }
        }),
        trades: rows.trades.map((row) => {
          const at = row.symbol === 'AMD' && staleKind === 'trade' ? staleAt : freshAt
          return { ...row, event_at: at, ingested_at: at }
        }),
      }
      const snapshot = success(verifyIntradaySnapshot(candidateRequest, observedRows))
      expect(snapshot.manifest.candidateExclusions).toMatchObject([{ symbol: 'AMD', reason: 'freshness' }])
      expect(snapshot.latestQuotes['NVDA']).toBeDefined()
      expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
    },
  )

  test('binds a complete opening range, fresh quotes, trades, and Kafka lineage deterministically', () => {
    const rows = makeRows()
    const snapshot = success(verifyIntradaySnapshot(request, rows))
    const reordered = success(
      verifyIntradaySnapshot(request, {
        archiveWatermarks: rows.archiveWatermarks,
        bars: rows.bars.toReversed(),
        quotes: rows.quotes.toReversed(),
        trades: rows.trades.toReversed(),
      }),
    )

    expect(snapshot.manifest).toMatchObject({
      schemaVersion: 'bayn.intraday-market-snapshot.v1',
      barCount: 10,
      quoteCount: 2,
      tradeCount: 2,
      sourceTopics: request.sourceTopics,
    })
    expect(snapshot.latestQuotes['NVDA']?.askPrice).toBe(100.02)
    expect(snapshot.manifest.lineage).toHaveLength(3)
    expect(reordered.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)
    expect(reordered.manifest.contentHash).toBe(snapshot.manifest.contentHash)
  })

  test('binds late candidate evidence as an exclusion and rejects forged exclusions on replay', () => {
    const rows = makeRows()
    const candidateRequest = { ...request, symbols, candidateSymbols: ['AMD'] }
    const delayedRows = {
      ...rows,
      bars: rows.bars.map((bar) =>
        bar.symbol === 'AMD' && Date.parse(bar.event_at) === Date.parse(request.rangeEndAt) - 60_000
          ? { ...bar, ingested_at: new Date(Date.parse(request.rangeEndAt) + 120_001).toISOString() }
          : bar,
      ),
    }
    const snapshot = success(
      verifyIntradaySnapshot({ ...candidateRequest, observedAt: '2026-08-18T13:37:01.000Z' }, delayedRows),
    )
    expect(snapshot.bars).toHaveLength(rows.bars.length)
    expect(snapshot.manifest.candidateExclusions).toEqual([
      {
        symbol: 'AMD',
        reason: 'freshness',
        message: 'intraday bar does not match its declared feed delay and finalization window',
      },
    ])
    expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
    expect(
      error(
        reverifyIntradayMarketSnapshot({
          ...snapshot,
          manifest: { ...snapshot.manifest, candidateExclusions: [] },
        }),
      ).reason,
    ).toBe('hash')
    expect(
      error(verifyIntradaySnapshot({ ...request, observedAt: '2026-08-18T13:37:01.000Z' }, delayedRows)).reason,
    ).toBe('freshness')
  })

  test('requires the benchmark even when candidate data is unavailable', () => {
    const rows = makeRows()
    expect(
      error(
        verifyIntradaySnapshot(
          { ...request, symbols, candidateSymbols: ['AMD'] },
          {
            ...rows,
            quotes: [],
          },
        ),
      ),
    ).toMatchObject({ reason: 'not-ready', facts: { symbol: 'NVDA' } })
  })

  test('does not hide corrupted or premature candidate evidence behind a missing quote', () => {
    const rows = makeRows()
    const candidateRequest = { ...request, symbols, candidateSymbols: ['AMD'] }
    const withoutQuote = { ...rows, quotes: rows.quotes.filter((row) => row.symbol !== 'AMD') }
    const first = rows.bars[0]
    if (first === undefined) throw new Error('fixture requires a bar')
    const corruptions = [
      { ...first, feed: 'iex' },
      { ...first, is_final: '0' },
      { ...first, ingested_at: first.event_at },
      { ...first, event_at: '2026-08-18T13:30:00.001Z' },
      { ...first, source_offset: '999' },
    ]
    for (const corrupted of corruptions) {
      expect(
        verifyIntradaySnapshot(candidateRequest, {
          ...withoutQuote,
          bars: [corrupted, ...rows.bars.slice(1)],
        })._tag,
      ).toBe('Failure')
    }
    expect(
      error(
        verifyIntradaySnapshot(candidateRequest, {
          ...withoutQuote,
          bars: [...rows.bars, first],
        }),
      ).reason,
    ).toBe('coverage')
  })

  test('accepts an all-candidate universe but rejects malformed candidate sets and execution pricing', () => {
    expect(
      Result.isSuccess(verifyIntradaySnapshotRequest({ ...request, symbols, candidateSymbols: ['AMD', 'NVDA'] })),
    ).toBeTrue()
    for (const candidateSymbols of [[], ['AMD', 'AMD'], ['UNKNOWN']]) {
      expect(error(verifyIntradaySnapshotRequest({ ...request, symbols, candidateSymbols })).reason).toBe('request')
    }
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          symbols,
          candidateSymbols: ['AMD'],
          purpose: IntradaySnapshotPurpose.EntryPricing,
        }),
      ).reason,
    ).toBe('request')
  })

  test('rejects retired persisted quote and trade markers', () => {
    const rows = makeRows()
    for (const field of ['quotes', 'trades'] as const) {
      expect(
        Result.isFailure(
          verifyIntradaySnapshot(request, {
            ...rows,
            [field]: rows[field].map((row) => ({ ...row, latest_payload_variants: '1' })),
          }),
        ),
      ).toBe(true)
    }
  })

  test('binds complete post-range evidence without requiring every symbol to be selection-fresh simultaneously', () => {
    const snapshot = success(verifyIntradaySnapshot({ ...request, observedAt: '2026-08-18T13:36:30.000Z' }, makeRows()))

    expect(snapshot.manifest).toMatchObject({
      observedAt: '2026-08-18T13:36:30.000Z',
      quoteCount: symbols.length,
      tradeCount: symbols.length,
    })
    expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
  })

  test('verifies quote-led liquidation evidence without requiring a range-completion bar or trade', () => {
    const rows = makeRows()
    const liquidationRequest = {
      ...request,
      symbols: ['AMD'],
      purpose: IntradaySnapshotPurpose.Liquidation,
    }
    const liquidationRows = {
      archiveWatermarks: rows.archiveWatermarks,
      bars: rows.bars.filter((row) => row.symbol === 'AMD').slice(0, -1),
      quotes: rows.quotes.filter((row) => row.symbol === 'AMD'),
      trades: [],
    }
    const snapshot = success(verifyIntradaySnapshot(liquidationRequest, liquidationRows))

    expect(snapshot.manifest).toMatchObject({
      universe: request.universe,
      universeSymbolHash: request.universeSymbolHash,
      symbols: ['AMD'],
      purpose: IntradaySnapshotPurpose.Liquidation,
      barCount: 4,
      quoteCount: 1,
      tradeCount: 0,
    })
    expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
    expect(error(verifyIntradaySnapshotRequest({ ...liquidationRequest, symbols: ['AAPL'] }))).toMatchObject({
      reason: 'request',
    })
  })

  test('verifies quote-only entry pricing without promoting held symbols into signal evidence', () => {
    const rows = makeRows()
    const pricingRequest = {
      ...request,
      symbols: ['AMD'],
      purpose: IntradaySnapshotPurpose.EntryPricing,
    }
    const pricingRows = {
      archiveWatermarks: rows.archiveWatermarks,
      bars: [],
      quotes: rows.quotes.filter((row) => row.symbol === 'AMD'),
      trades: [],
    }
    const snapshot = success(verifyIntradaySnapshot(pricingRequest, pricingRows))

    expect(snapshot.manifest).toMatchObject({
      universe: request.universe,
      symbols: ['AMD'],
      purpose: IntradaySnapshotPurpose.EntryPricing,
      barCount: 0,
      quoteCount: 1,
      tradeCount: 0,
    })
    expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
  })

  test('publishes detached immutable archive watermarks', () => {
    const rows = makeRows()
    const mutableWatermarks = request.archiveWatermarks.map((watermark) => ({ ...watermark }))
    const mutableRequest: IntradaySnapshotRequest = { ...request, archiveWatermarks: mutableWatermarks }
    const snapshot = success(verifyIntradaySnapshot(mutableRequest, rows))
    const originalManifest = snapshot.manifest

    mutableWatermarks[0]!.inclusiveLastOffset = '999'

    expect(snapshot.manifest).toEqual(originalManifest)
    expect(snapshot.manifest.archiveWatermarks[0]?.inclusiveLastOffset).toBe('10')
    expect(Object.isFrozen(snapshot.manifest.archiveWatermarks)).toBe(true)
    expect(Object.isFrozen(snapshot.manifest.archiveWatermarks[0])).toBe(true)
  })

  test('treats newly materialized source partitions as retryable snapshot growth', () => {
    const rows = makeRows()
    const addedPartition = {
      source_topic: barsTopic,
      source_partition: '1',
      inclusive_last_offset: '1',
    }
    const grownWatermarks = [rows.archiveWatermarks[0], addedPartition, ...rows.archiveWatermarks.slice(1)]

    expect(error(verifyIntradaySnapshot(request, { ...rows, archiveWatermarks: grownWatermarks }))).toMatchObject({
      reason: 'not-ready',
      message: 'intraday archive gained partitions after version capture',
      facts: {
        addedPartitions: [{ sourceTopic: barsTopic, sourcePartition: 1 }],
      },
    })
  })

  test('uses ClickHouse binary ordering for case-mixed Kafka topics', () => {
    const caseMixedRequest: IntradaySnapshotRequest = {
      ...request,
      sourceTopics: { bars: 'alpha', quotes: 'Alpha', trades: 'zeta' },
      archiveWatermarks: [
        { sourceTopic: 'Alpha', sourcePartition: 0, inclusiveLastOffset: '12' },
        { sourceTopic: 'alpha', sourcePartition: 0, inclusiveLastOffset: '10' },
        { sourceTopic: 'zeta', sourcePartition: 0, inclusiveLastOffset: '14' },
      ],
    }

    expect(success(verifyIntradaySnapshotRequest(caseMixedRequest))).toEqual(caseMixedRequest)
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...caseMixedRequest,
          archiveWatermarks: caseMixedRequest.archiveWatermarks.toReversed(),
        }),
      ),
    ).toMatchObject({ reason: 'watermark' })
  })

  test('reruns row-level invariants instead of trusting a self-rehashed payload', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')
    expect(success(reverifyIntradayMarketSnapshot(verified))).toEqual(verified)

    const firstBar = verified.bars[0]
    if (firstBar === undefined) throw new Error('bar fixture is incomplete')
    const bars = Object.freeze([firstBar, firstBar, ...verified.bars.slice(2)])
    const { contentHash: _contentHash, snapshotId: _snapshotId, ...boundMaterial } = verified.manifest
    const material = Object.freeze({
      ...boundMaterial,
      barsContentHash: Result.getOrThrow(canonicalHashV1Result(bars)),
    })
    const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
    const manifest = Object.freeze({
      ...material,
      contentHash,
      snapshotId: Result.getOrThrow(canonicalHashV1Result({ ...material, contentHash })),
    })
    const selfRehashed: IntradayMarketSnapshot = Object.freeze({ ...verified, bars, manifest })

    expect(error(reverifyIntradayMarketSnapshot(selfRehashed))).toMatchObject({ reason: 'coverage' })
  })

  test('reruns exchange-session invariants instead of trusting a self-rehashed calendar', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')
    const forgedCalendarMaterial = {
      schemaVersion: verified.manifest.calendar.schemaVersion,
      source: verified.manifest.calendar.source,
      requestedRange: { ...verified.manifest.calendar.requestedRange },
      timeZone: verified.manifest.calendar.timeZone,
      providerSessions: verified.manifest.calendar.providerSessions,
      sessions: exchangeSessions(verified.manifest.calendar).map((session) => ({
        ...session,
        openAt: '2026-08-18T14:30:00.000Z',
      })),
    }
    const forgedCalendar = Object.freeze({
      ...forgedCalendarMaterial,
      normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(forgedCalendarMaterial)),
    })
    const { contentHash: _contentHash, snapshotId: _snapshotId, ...boundMaterial } = verified.manifest
    const material = Object.freeze({ ...boundMaterial, calendar: forgedCalendar })
    const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
    const manifest = Object.freeze({
      ...material,
      contentHash,
      snapshotId: Result.getOrThrow(canonicalHashV1Result({ ...material, contentHash })),
    })
    const selfRehashed: IntradayMarketSnapshot = Object.freeze({ ...verified, manifest })

    expect(error(reverifyIntradayMarketSnapshot(selfRehashed))).toMatchObject({ reason: 'request' })
  })

  test('rejects altered manifest metadata even when rows and snapshot identity are unchanged', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')
    const forgedManifest = Object.freeze({
      ...verified.manifest,
      barCount: verified.manifest.barCount + 1,
    })
    const forged: IntradayMarketSnapshot = Object.freeze({ ...verified, manifest: forgedManifest })

    expect(error(reverifyIntradayMarketSnapshot(forged))).toMatchObject({ reason: 'hash' })
  })

  test('accepts sparse trade-aggregated bars while rejecting duplicate or misaligned minutes', () => {
    const rows = makeRows()
    const sparse = success(verifyIntradaySnapshot(request, { ...rows, bars: rows.bars.slice(1) }))

    expect(sparse.manifest.barCount).toBe(9)
    expect(success(reverifyIntradayMarketSnapshot(sparse))).toEqual(sparse)

    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          bars: rows.bars.filter((bar) => !(bar.symbol === 'AMD' && bar.event_at === '2026-08-18T13:34:00.000Z')),
        }),
      ),
    ).toMatchObject({
      _tag: 'IntradaySnapshotFailure',
      reason: 'not-ready',
      message: 'intraday snapshot lacks a per-symbol range-completion bar',
      facts: {
        symbol: 'AMD',
        eventAt: '2026-08-18T13:34:00.000Z',
      },
    })

    const firstSparseBar = rows.bars[1]
    if (firstSparseBar === undefined) throw new Error('sparse bar fixture is incomplete')
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          bars: [
            ...rows.bars.slice(1),
            {
              ...firstSparseBar,
              event_at: firstSparseBar.event_at.replace('.000Z', '.000000000Z'),
              ingested_at: firstSparseBar.ingested_at.replace('.000Z', '.000000000Z'),
            },
          ],
        }),
      ),
    ).toMatchObject({
      _tag: 'IntradaySnapshotFailure',
      reason: 'coverage',
      message: 'intraday snapshot duplicates a one-minute bar',
    })

    const firstBar = rows.bars[0]
    if (firstBar === undefined) throw new Error('bar fixture is incomplete')
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          bars: [
            {
              ...firstBar,
              event_at: '2026-08-18T13:30:00.000000001Z',
              ingested_at: '2026-08-18T13:31:00.000000001Z',
            },
            ...rows.bars.slice(1),
          ],
        }),
      ),
    ).toMatchObject({
      _tag: 'IntradaySnapshotFailure',
      reason: 'coverage',
      message: 'intraday bar is not aligned to the requested one-minute grid',
    })
  })

  test('rejects non-aligned requests and non-canonical numeric rows', () => {
    const rows = makeRows()
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          sessionDate: '2026-08-1',
        }),
      ),
    ).toMatchObject({ reason: 'request' })
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          archiveWatermarks: request.archiveWatermarks.map((watermark, index) =>
            index === 0 ? { ...watermark, sourcePartition: 2_147_483_648 } : watermark,
          ),
        }),
      ),
    ).toMatchObject({ reason: 'watermark' })
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          archiveWatermarks: request.archiveWatermarks.map((watermark, index) =>
            index === 0 ? { ...watermark, inclusiveLastOffset: '9223372036854775808' } : watermark,
          ),
        }),
      ),
    ).toMatchObject({ reason: 'watermark' })
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          archiveWatermarks: request.archiveWatermarks.map((watermark, index) =>
            index === 0 ? { ...watermark, inclusiveLastOffset: '18446744073709551616' } : watermark,
          ),
        }),
      ),
    ).toMatchObject({ reason: 'watermark' })
    expect(
      error(
        verifyIntradaySnapshot(
          {
            ...request,
            rangeStartAt: '2026-08-18T13:30:00.500Z',
            rangeEndAt: '2026-08-18T13:35:00.500Z',
          },
          rows,
        ),
      ),
    ).toMatchObject({ reason: 'request' })
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          observedAt: '2026-08-18T13:55:00.001Z',
        }),
      ),
    ).toMatchObject({ reason: 'request' })

    const firstQuote = rows.quotes[0]
    if (firstQuote === undefined) throw new Error('quote fixture is incomplete')
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [{ ...firstQuote, source_partition: '2147483648' }, ...rows.quotes.slice(1)],
        }),
      ),
    ).toMatchObject({ reason: 'lineage' })
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [{ ...firstQuote, bid_size: ' ' }, ...rows.quotes.slice(1)],
        }),
      ),
    ).toMatchObject({ reason: 'rows' })
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [{ ...firstQuote, source_offset: '011' }, ...rows.quotes.slice(1)],
        }),
      ),
    ).toMatchObject({ reason: 'lineage' })

    const firstBar = rows.bars[0]
    if (firstBar === undefined) throw new Error('bar fixture is incomplete')
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          bars: [{ ...firstBar, vwap: '103' }, ...rows.bars.slice(1)],
        }),
      ),
    ).toMatchObject({ reason: 'rows' })
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          bars: [{ ...firstBar, trade_count: '01' }, ...rows.bars.slice(1)],
        }),
      ),
    ).toMatchObject({ reason: 'rows' })
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          bars: [{ ...firstBar, trade_count: '18446744073709551616' }, ...rows.bars.slice(1)],
        }),
      ),
    ).toMatchObject({ reason: 'rows' })
  })

  test('binds the range to one finalized regular exchange session', () => {
    const premarketMaterial = {
      ...calendarMaterial,
      sessions: [
        {
          date: '2026-08-18',
          openAt: '2026-08-18T13:30:00.000Z',
          closeAt: '2026-08-18T20:00:00.000Z',
        },
      ],
    }
    const premarketCalendar = {
      ...premarketMaterial,
      normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(premarketMaterial)),
    }
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          calendar: premarketCalendar,
          rangeStartAt: '2026-08-18T13:00:00.000Z',
          rangeEndAt: '2026-08-18T13:05:00.000Z',
          observedAt: '2026-08-18T13:05:30.000Z',
        }),
      ),
    ).toMatchObject({ reason: 'request' })

    const weekendMaterial = {
      ...calendarMaterial,
      requestedRange: { start: '2026-08-22', end: '2026-08-22' },
      sessions: [
        {
          date: '2026-08-22',
          openAt: '2026-08-22T13:30:00.000Z',
          closeAt: '2026-08-22T20:00:00.000Z',
        },
      ],
    }
    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          sessionDate: '2026-08-22',
          calendar: {
            ...weekendMaterial,
            normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(weekendMaterial)),
          },
          rangeStartAt: '2026-08-22T13:30:00.000Z',
          rangeEndAt: '2026-08-22T13:35:00.000Z',
          observedAt: '2026-08-22T13:35:30.000Z',
        }),
      ),
    ).toMatchObject({ reason: 'request' })

    const earlyCloseMaterial = withProviderSessions({
      ...calendarMaterial,
      sessions: [
        {
          date: '2026-08-18',
          openAt: '2026-08-18T13:30:00.000Z',
          closeAt: '2026-08-18T18:00:00.000Z',
        },
      ],
    })
    expect(
      verifyIntradaySnapshotRequest({
        ...request,
        calendar: {
          ...earlyCloseMaterial,
          normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(earlyCloseMaterial)),
        },
        rangeStartAt: '2026-08-18T17:55:00.000Z',
        rangeEndAt: '2026-08-18T18:00:00.000Z',
        observedAt: '2026-08-18T18:15:00.000Z',
        feed: 'delayed_sip',
        delayClass: 'delayed_15m_consolidated',
      }),
    ).toMatchObject({ _tag: 'Success' })

    expect(
      error(
        verifyIntradaySnapshotRequest({
          ...request,
          calendar: { ...calendar, normalizedResponseHash: '0'.repeat(64) },
        }),
      ),
    ).toMatchObject({ reason: 'request' })
  })

  test('a matching hash cannot turn malformed provider sessions into a verified calendar', () => {
    const material = Object.defineProperty({ ...calendarMaterial }, 'providerSessions', { value: {} })
    const malformed = { ...material, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(material)) }
    expect(error(verifyIntradaySnapshotRequest({ ...request, calendar: malformed }))).toMatchObject({
      reason: 'request',
    })
  })

  test('caller-defined array methods cannot approve an empty regular session', () => {
    const session = calendar.providerSessions[0]!
    const providerSessions = [{ ...session, regularCloseAt: session.regularOpenAt }]
    const forgedCopy = [...providerSessions]
    Object.setPrototypeOf(forgedCopy, Object.assign([], { every: () => true }))
    Object.setPrototypeOf(providerSessions, Object.assign([], { map: () => forgedCopy }))
    const material = { ...calendarMaterial, providerSessions }
    const forged = { ...material, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(material)) }
    expect(error(verifyIntradaySnapshotRequest({ ...request, calendar: forged }))).toMatchObject({ reason: 'request' })
  })

  test('each query binds its own range even when it reuses a verified calendar', () => {
    const verified = success(verifyIntradaySnapshotRequest(request))
    expect(success(verifyIntradaySnapshotRequest(verified))).toEqual(verified)
    expect(
      error(verifyIntradaySnapshotRequest({ ...verified, rangeStartAt: '2026-08-18T13:29:00.000Z' })),
    ).toMatchObject({
      reason: 'request',
      message: 'intraday range must remain within the bound regular exchange session',
    })
  })

  test('detaches and freezes a verified request before asynchronous use', () => {
    const mutableCalendar = {
      ...request.calendar,
      requestedRange: { ...request.calendar.requestedRange },
      sessions: exchangeSessions(request.calendar).map((session) => ({ ...session })),
      providerSessions: request.calendar.providerSessions.map((session) => ({ ...session })),
    }
    const mutableUniverse = [...request.universe]
    const mutableTopics = { ...request.sourceTopics }
    const mutableWatermarks = request.archiveWatermarks.map((watermark) => ({ ...watermark }))
    const mutableRequest: IntradaySnapshotRequest = {
      ...request,
      calendar: mutableCalendar,
      universe: mutableUniverse,
      sourceTopics: mutableTopics,
      archiveWatermarks: mutableWatermarks,
    }
    const verified = success(verifyIntradaySnapshotRequest(mutableRequest))
    if (isContinuousMarket(verified.calendar)) throw new Error('expected equity fixture')

    mutableUniverse[0] = 'AAPL'
    mutableCalendar.sessions[0]!.openAt = '2026-08-18T14:30:00.000Z'
    mutableCalendar.providerSessions[0]!.regularOpenAt = '2026-08-18T14:30:00.000Z'
    mutableTopics.quotes = 'changed.quotes'
    mutableWatermarks[0]!.inclusiveLastOffset = '999'

    expect(verified.universe).toEqual(request.universe)
    expect(verified.calendar).toEqual(request.calendar)
    expect(verified.sourceTopics).toEqual(request.sourceTopics)
    expect(verified.archiveWatermarks).toEqual(request.archiveWatermarks)
    expect(Object.isFrozen(verified)).toBe(true)
    expect(Object.isFrozen(verified.universe)).toBe(true)
    expect(Object.isFrozen(verified.calendar)).toBe(true)
    expect(Object.isFrozen(verified.calendar.requestedRange)).toBe(true)
    expect(Object.isFrozen(exchangeSessions(verified.calendar))).toBe(true)
    expect(Object.isFrozen(exchangeSessions(verified.calendar)[0])).toBe(true)
    expect(Object.isFrozen(verified.calendar.providerSessions)).toBe(true)
    expect(Object.isFrozen(verified.calendar.providerSessions[0])).toBe(true)
    expect(Object.isFrozen(verified.sourceTopics)).toBe(true)
    expect(Object.isFrozen(verified.archiveWatermarks)).toBe(true)
    expect(Object.isFrozen(verified.archiveWatermarks[0])).toBe(true)
  })

  test('preserves canonical nanosecond ordering timestamps from quote/trade archive rows', () => {
    const rows = makeRows()
    const quotes = rows.quotes.map((quote) => ({
      ...quote,
      event_at: '2026-08-18T13:35:15.123456789Z',
      ingested_at: '2026-08-18T13:35:15.223456789Z',
    }))
    const trades = rows.trades.map((trade) => ({
      ...trade,
      event_at: '2026-08-18T13:35:10.123456789Z',
      ingested_at: '2026-08-18T13:35:10.223456789Z',
    }))

    const snapshot = success(verifyIntradaySnapshot(request, { ...rows, quotes, trades }))
    expect(snapshot.quotes[0]?.eventAt).toBe('2026-08-18T13:35:15.123456789Z')
    expect(snapshot.trades[0]?.eventAt).toBe('2026-08-18T13:35:10.123456789Z')
  })

  test('enforces causal and observation ordering at nanosecond precision', () => {
    const rows = makeRows()
    const firstQuote = rows.quotes[0]
    if (firstQuote === undefined) throw new Error('quote fixture is incomplete')

    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [
            {
              ...firstQuote,
              event_at: '2026-08-18T13:35:15.123456789Z',
              ingested_at: '2026-08-18T13:35:15.123456788Z',
            },
            ...rows.quotes.slice(1),
          ],
        }),
      ),
    ).toMatchObject({ reason: 'ordering' })

    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [
            {
              ...firstQuote,
              event_at: '2026-08-18T13:35:30.000000001Z',
              ingested_at: '2026-08-18T13:35:30.000000001Z',
            },
            ...rows.quotes.slice(1),
          ],
        }),
      ),
    ).toMatchObject({ reason: 'ordering' })
  })

  test('fails closed on pre-range quotes and missing or pre-range trades', () => {
    const rows = makeRows()
    const staleQuotes = rows.quotes.map((quote) => ({ ...quote, event_at: '2026-08-18T13:33:00.000Z' }))
    expect(error(verifyIntradaySnapshot(request, { ...rows, quotes: staleQuotes }))).toMatchObject({
      reason: 'not-ready',
    })
    expect(error(verifyIntradaySnapshot(request, { ...rows, trades: rows.trades.slice(1) }))).toMatchObject({
      reason: 'not-ready',
    })
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          trades: rows.trades.map((trade) => ({ ...trade, event_at: '2026-08-18T13:34:59.999Z' })),
        }),
      ),
    ).toMatchObject({
      reason: 'not-ready',
    })
  })

  test('fails closed on source-topic drift and duplicate Kafka identity', () => {
    const rows = makeRows()
    const firstQuote = rows.quotes[0]
    const secondQuote = rows.quotes[1]
    if (firstQuote === undefined || secondQuote === undefined) throw new Error('quote fixture is incomplete')

    const wrongTopic = [{ ...firstQuote, source_topic: barsTopic }, ...rows.quotes.slice(1)]
    expect(error(verifyIntradaySnapshot(request, { ...rows, quotes: wrongTopic }))).toMatchObject({
      reason: 'identity',
    })

    const duplicateLineage = [firstQuote, { ...secondQuote, source_offset: firstQuote.source_offset }]
    expect(error(verifyIntradaySnapshot(request, { ...rows, quotes: duplicateLineage }))).toMatchObject({
      reason: 'lineage',
    })
  })

  test('rejects a self-consistent replay with conflicting duplicate quote candidates', () => {
    const rows = makeRows()
    const firstQuote = rows.quotes[0]
    if (firstQuote === undefined) throw new Error('quote fixture is incomplete')
    const forgedRequest: IntradaySnapshotRequest = {
      ...request,
      archiveWatermarks: request.archiveWatermarks.map((watermark) =>
        watermark.sourceTopic === quotesTopic ? { ...watermark, inclusiveLastOffset: '15' } : watermark,
      ),
    }
    const forgedRows = {
      ...rows,
      archiveWatermarks: rows.archiveWatermarks.map((watermark) =>
        watermark.source_topic === quotesTopic ? { ...watermark, inclusive_last_offset: '15' } : watermark,
      ),
      quotes: [
        ...rows.quotes,
        {
          ...firstQuote,
          source_offset: '15',
          bid_price: '99.50',
          ask_price: '99.52',
        },
      ],
    }
    const forged = success(verifyIntradaySnapshot(forgedRequest, forgedRows))

    expect(error(reverifyIntradayMarketSnapshot(forged))).toMatchObject({
      reason: 'rows',
      message: 'intraday replay snapshot contains more than one quote candidate for a symbol',
    })
  })

  test('rejects replay snapshots with extra canonical candidates that the archive query cannot return', () => {
    const rows = makeRows()
    const firstQuote = rows.quotes[0]
    const firstTrade = rows.trades[0]
    if (firstQuote === undefined || firstTrade === undefined) throw new Error('intraday fixture is incomplete')

    const cases = [
      {
        sourceTopic: quotesTopic,
        sourceOffset: '15',
        rows: { ...rows, quotes: [...rows.quotes, { ...firstQuote, source_offset: '15' }] },
        message: 'intraday replay snapshot contains more than one quote candidate for a symbol',
      },
      {
        sourceTopic: tradesTopic,
        sourceOffset: '16',
        rows: { ...rows, trades: [...rows.trades, { ...firstTrade, source_offset: '16' }] },
        message: 'intraday replay snapshot contains more than one trade candidate for a symbol',
      },
    ] as const

    for (const testCase of cases) {
      const forgedRequest: IntradaySnapshotRequest = {
        ...request,
        archiveWatermarks: request.archiveWatermarks.map((watermark) =>
          watermark.sourceTopic === testCase.sourceTopic
            ? { ...watermark, inclusiveLastOffset: testCase.sourceOffset }
            : watermark,
        ),
      }
      const forgedRows = {
        ...testCase.rows,
        archiveWatermarks: testCase.rows.archiveWatermarks.map((watermark) =>
          watermark.source_topic === testCase.sourceTopic
            ? { ...watermark, inclusive_last_offset: testCase.sourceOffset }
            : watermark,
        ),
      }
      const forgedSnapshot = success(verifyIntradaySnapshot(forgedRequest, forgedRows))

      expect(error(reverifyIntradayMarketSnapshot(forgedSnapshot))).toMatchObject({
        reason: 'rows',
        message: testCase.message,
        facts: { symbol: 'AMD' },
      })
    }
  })

  test('returns a typed row failure for malformed replayed quote and trade timestamps', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')

    const malformedSnapshots: readonly IntradayMarketSnapshot[] = [
      {
        ...verified,
        quotes: verified.quotes.map((quote, index) => (index === 0 ? { ...quote, eventAt: 'bad' } : quote)),
      },
      {
        ...verified,
        trades: verified.trades.map((trade, index) => (index === 0 ? { ...trade, eventAt: 'bad' } : trade)),
      },
    ]

    for (const malformed of malformedSnapshots) {
      expect(error(reverifyIntradayMarketSnapshot(malformed))).toMatchObject({
        reason: 'rows',
        message: 'intraday quote or trade timestamp does not match the archive contract',
      })
    }
  })

  test('returns a typed row failure for null replayed quote and trade rows', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')

    const malformedSnapshots: readonly IntradayMarketSnapshot[] = [
      {
        ...verified,
        quotes: [null as never, ...verified.quotes.slice(1)],
      },
      {
        ...verified,
        trades: [null as never, ...verified.trades.slice(1)],
      },
    ]

    for (const malformed of malformedSnapshots) {
      expect(error(reverifyIntradayMarketSnapshot(malformed))).toMatchObject({
        reason: 'rows',
        message: 'intraday quote or trade timestamp does not match the archive contract',
      })
    }
  })

  test('returns a typed row failure for malformed replayed bar rows', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')

    const malformedSnapshots: readonly IntradayMarketSnapshot[] = [
      {
        ...verified,
        bars: [null as never, ...verified.bars.slice(1)],
      },
      {
        ...verified,
        bars: verified.bars.map((bar, index) => (index === 0 ? { ...bar, open: Number.NaN } : bar)),
      },
    ]

    for (const malformed of malformedSnapshots) {
      expect(error(reverifyIntradayMarketSnapshot(malformed))).toMatchObject({
        reason: 'rows',
        message: 'intraday replayed bar does not match the archive contract',
      })
    }
  })

  test('returns a typed row failure for malformed replayed snapshot collections', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')

    const malformedSnapshots: readonly IntradayMarketSnapshot[] = [
      { ...verified, bars: null as never },
      { ...verified, quotes: null as never },
      { ...verified, trades: undefined as never },
    ]

    for (const malformed of malformedSnapshots) {
      expect(error(reverifyIntradayMarketSnapshot(malformed))).toMatchObject({
        reason: 'rows',
        message: 'intraday replay snapshot and manifest do not match the archive contract',
      })
    }
  })

  test('decodes the replay envelope before reading nested manifest fields', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')
    const malformedSnapshots: readonly IntradayMarketSnapshot[] = [
      null as never,
      { ...verified, manifest: null as never },
      {
        ...verified,
        manifest: { ...verified.manifest, archiveWatermarks: null as never },
      },
      {
        ...verified,
        manifest: { ...verified.manifest, calendar: { ...verified.manifest.calendar, sessions: null as never } },
      },
    ]

    for (const malformed of malformedSnapshots) {
      expect(error(reverifyIntradayMarketSnapshot(malformed))).toMatchObject({
        reason: 'rows',
        message: 'intraday replay snapshot and manifest do not match the archive contract',
      })
    }
  })

  test('returns a typed row failure for non-serializable replayed quote and trade payloads', () => {
    const verified = success(verifyIntradaySnapshot(request, makeRows()))
    if (isContinuousMarket(verified.manifest.calendar)) throw new Error('expected equity fixture')

    const malformedSnapshots: readonly IntradayMarketSnapshot[] = [
      {
        ...verified,
        quotes: verified.quotes.map((quote, index) => (index === 0 ? { ...quote, bidPrice: 1n as never } : quote)),
      },
      {
        ...verified,
        trades: verified.trades.map((trade, index) => (index === 0 ? { ...trade, price: 1n as never } : trade)),
      },
    ]

    for (const malformed of malformedSnapshots) {
      expect(error(reverifyIntradayMarketSnapshot(malformed))).toMatchObject({
        reason: 'rows',
        message: 'intraday quote or trade payload does not match the archive contract',
      })
    }
  })

  test('binds a materialized archive version and rejects non-final or post-version records', () => {
    const rows = makeRows()
    const finalBar = rows.bars.at(-1)
    const finalQuote = rows.quotes.at(-1)
    if (finalBar === undefined || finalQuote === undefined) throw new Error('archive fixture is incomplete')

    const nonFinalFailure = error(
      verifyIntradaySnapshot(request, {
        ...rows,
        bars: [...rows.bars.slice(0, -1), { ...finalBar, is_final: '0' }],
      }),
    )
    expect(nonFinalFailure).toMatchObject({
      reason: 'freshness',
      message: 'intraday snapshot contains a non-final bar revision',
    })
    expect(nonFinalFailure).toBeInstanceOf(IntradaySnapshotFailure)
    expect(nonFinalFailure).not.toHaveProperty('ingestionDelayDirection')
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          archiveWatermarks: rows.archiveWatermarks.map((watermark) =>
            watermark.source_topic === quotesTopic ? { ...watermark, inclusive_last_offset: '11' } : watermark,
          ),
        }),
      ),
    ).toMatchObject({ reason: 'watermark' })
    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [...rows.quotes.slice(0, -1), { ...finalQuote, source_offset: '13' }],
          archiveWatermarks: rows.archiveWatermarks.map((watermark) =>
            watermark.source_topic === quotesTopic ? { ...watermark, inclusive_last_offset: '13' } : watermark,
          ),
        }),
      ),
    ).toMatchObject({ reason: 'ordering' })

    expect(
      error(
        verifyIntradaySnapshot(request, {
          ...rows,
          quotes: [...rows.quotes.slice(0, -1), { ...finalQuote, source_partition: '1' }],
        }),
      ),
    ).toMatchObject({ reason: 'ordering' })
  })

  test('rejects evidence that violates its declared real-time feed delay', () => {
    const rows = makeRows()
    const firstQuote = rows.quotes[0]
    if (firstQuote === undefined) throw new Error('quote fixture is incomplete')
    const lateObservationRequest = { ...request, observedAt: '2026-08-18T13:50:00.000Z' }

    const failure = error(
      verifyIntradaySnapshot(lateObservationRequest, {
        ...rows,
        quotes: [
          { ...firstQuote, event_at: request.rangeEndAt, ingested_at: '2026-08-18T13:49:45.000Z' },
          ...rows.quotes.slice(1),
        ],
        trades: rows.trades.map((trade) => ({
          ...trade,
          event_at: '2026-08-18T13:49:50.000Z',
          ingested_at: '2026-08-18T13:49:50.000Z',
        })),
      }),
    )
    expect(failure).toMatchObject({
      reason: 'freshness',
      message: 'intraday evidence does not match its declared feed delay',
      ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
    })
  })

  test('tags quote and trade delay direction while preserving freshness rejection', () => {
    const rows = makeRows()
    const observedRequest = { ...request, observedAt: '2026-08-18T13:50:00.000Z' }
    const firstQuote = rows.quotes[0]
    const firstTrade = rows.trades[0]
    if (firstQuote === undefined || firstTrade === undefined) throw new Error('quote/trade fixture is incomplete')

    const lateQuote = error(
      verifyIntradaySnapshot(observedRequest, {
        ...rows,
        quotes: [
          { ...firstQuote, event_at: request.rangeEndAt, ingested_at: '2026-08-18T13:49:45.000Z' },
          ...rows.quotes.slice(1),
        ],
      }),
    )
    expect(lateQuote).toMatchObject({
      reason: 'freshness',
      ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
      facts: { symbol: firstQuote.symbol, sourceTopic: quotesTopic },
    })

    const lateTrade = error(
      verifyIntradaySnapshot(observedRequest, {
        ...rows,
        trades: [
          { ...firstTrade, event_at: request.rangeEndAt, ingested_at: '2026-08-18T13:49:45.000Z' },
          ...rows.trades.slice(1),
        ],
      }),
    )
    expect(lateTrade).toMatchObject({
      reason: 'freshness',
      ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
      facts: { symbol: firstTrade.symbol, sourceTopic: tradesTopic },
    })

    const delayedRequest: IntradaySnapshotRequest = {
      ...request,
      observedAt: '2026-08-18T13:51:01.000Z',
      feed: 'delayed_sip',
      delayClass: 'delayed_15m_consolidated',
    }
    const delayedIdentity = <T extends IntradayBarRow | IntradayQuoteRow | IntradayTradeRow>(row: T): T => ({
      ...row,
      feed: delayedRequest.feed,
      delay_class: delayedRequest.delayClass,
    })
    const delayedRows = {
      archiveWatermarks: rows.archiveWatermarks,
      bars: rows.bars.map((bar) => ({
        ...delayedIdentity(bar),
        ingested_at: new Date(Date.parse(bar.event_at) + 16 * 60_000).toISOString(),
      })),
      quotes: rows.quotes.map((quote) => ({
        ...delayedIdentity(quote),
        ingested_at: '2026-08-18T13:50:15.000Z',
      })),
      trades: rows.trades.map((trade) => ({
        ...delayedIdentity(trade),
        event_at: delayedRequest.rangeEndAt,
        ingested_at: '2026-08-18T13:50:00.000Z',
      })),
    }

    const firstBar = delayedRows.bars.find(
      (bar) => Date.parse(bar.event_at) === Date.parse(delayedRequest.rangeEndAt) - 60_000,
    )
    if (firstBar === undefined) throw new Error('bar fixture is incomplete')
    const lateBar = error(
      verifyIntradaySnapshot(delayedRequest, {
        ...delayedRows,
        bars: delayedRows.bars.map((bar) =>
          bar === firstBar
            ? { ...bar, ingested_at: new Date(Date.parse(bar.event_at) + 17 * 60_000 + 1).toISOString() }
            : bar,
        ),
      }),
    )
    expect(lateBar).toMatchObject({
      reason: 'freshness',
      message: 'intraday bar does not match its declared feed delay and finalization window',
      ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
      facts: { symbol: firstBar.symbol, sourceTopic: barsTopic },
    })

    const earlyBar = error(
      verifyIntradaySnapshot(delayedRequest, {
        ...delayedRows,
        bars: delayedRows.bars.map((bar, index) =>
          index === 0 ? { ...bar, ingested_at: new Date(Date.parse(bar.event_at) + 15 * 60_000).toISOString() } : bar,
        ),
      }),
    )
    expect(earlyBar).toMatchObject({
      reason: 'freshness',
      message: 'intraday bar does not match its declared feed delay and finalization window',
      ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
      facts: { symbol: firstBar.symbol, sourceTopic: barsTopic },
    })

    const earlyQuote = error(
      verifyIntradaySnapshot(delayedRequest, {
        ...delayedRows,
        quotes: delayedRows.quotes.map((quote, index) =>
          index === 0 ? { ...quote, ingested_at: quote.event_at } : quote,
        ),
      }),
    )
    expect(earlyQuote).toMatchObject({
      reason: 'freshness',
      ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
      facts: { symbol: firstQuote.symbol, sourceTopic: quotesTopic },
    })

    const earlyTrade = error(
      verifyIntradaySnapshot(delayedRequest, {
        ...delayedRows,
        trades: delayedRows.trades.map((trade, index) =>
          index === 0 ? { ...trade, ingested_at: trade.event_at } : trade,
        ),
      }),
    )
    expect(earlyTrade).toMatchObject({
      reason: 'freshness',
      ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
      facts: { symbol: firstTrade.symbol, sourceTopic: tradesTopic },
    })
  })

  test('accepts quote-only execution evidence without a trade', () => {
    const rows = makeRows()
    const quoteOnlyRequest: IntradaySnapshotRequest = {
      ...request,
      purpose: IntradaySnapshotPurpose.EntryPricing,
      symbols: ['AMD'],
    }
    const snapshot = success(
      verifyIntradaySnapshot(quoteOnlyRequest, {
        archiveWatermarks: rows.archiveWatermarks,
        bars: rows.bars.filter((bar) => bar.symbol === 'AMD'),
        quotes: rows.quotes.filter((quote) => quote.symbol === 'AMD'),
        trades: [],
      }),
    )
    expect(snapshot.manifest.purpose).toBe(IntradaySnapshotPurpose.EntryPricing)
    expect(snapshot.trades).toHaveLength(0)
  })

  test('rejects mixed-session observations and verifies delayed-feed availability', () => {
    const rows = makeRows()
    expect(error(verifyIntradaySnapshot({ ...request, observedAt: '2026-08-19T13:35:30.000Z' }, rows))).toMatchObject({
      reason: 'request',
    })

    const delayedRequest: IntradaySnapshotRequest = {
      ...request,
      observedAt: '2026-08-18T13:50:30.000Z',
      feed: 'delayed_sip',
      delayClass: 'delayed_15m_consolidated',
    }
    const delayedIdentity = <T extends IntradayBarRow | IntradayQuoteRow | IntradayTradeRow>(row: T): T => ({
      ...row,
      feed: delayedRequest.feed,
      delay_class: delayedRequest.delayClass,
    })
    const delayedRows = {
      archiveWatermarks: rows.archiveWatermarks,
      bars: rows.bars.map((bar) => ({
        ...delayedIdentity(bar),
        ingested_at: new Date(Date.parse(bar.event_at) + 16 * 60_000).toISOString(),
      })),
      quotes: rows.quotes.map((quote) => ({
        ...delayedIdentity(quote),
        ingested_at: '2026-08-18T13:50:15.000Z',
      })),
      trades: rows.trades.map((trade) => ({
        ...delayedIdentity(trade),
        event_at: delayedRequest.rangeEndAt,
        ingested_at: '2026-08-18T13:50:00.000Z',
      })),
    }

    expect(success(verifyIntradaySnapshot(delayedRequest, delayedRows)).manifest.delayClass).toBe(
      'delayed_15m_consolidated',
    )
    expect(
      error(
        verifyIntradaySnapshot(delayedRequest, {
          ...delayedRows,
          quotes: delayedRows.quotes.map((quote) => ({ ...quote, ingested_at: quote.event_at })),
        }),
      ),
    ).toMatchObject({ reason: 'freshness' })
    expect(
      error(
        verifyIntradaySnapshot(delayedRequest, {
          ...delayedRows,
          bars: delayedRows.bars.map((bar) => ({
            ...bar,
            ingested_at: new Date(Date.parse(bar.event_at) + 60_000).toISOString(),
          })),
        }),
      ),
    ).toMatchObject({
      reason: 'freshness',
      message: 'intraday bar does not match its declared feed delay and finalization window',
    })
  })

  test('allows delayed ingestion after close but rejects post-close market events', () => {
    const rows = makeRows()
    const delayedRequest: IntradaySnapshotRequest = {
      ...request,
      feed: 'delayed_sip',
      delayClass: 'delayed_15m_consolidated',
      rangeStartAt: '2026-08-18T19:55:00.000Z',
      rangeEndAt: '2026-08-18T20:00:00.000Z',
      observedAt: '2026-08-18T20:15:30.000Z',
    }
    const delayedIdentity = <T extends IntradayBarRow | IntradayQuoteRow | IntradayTradeRow>(row: T): T => ({
      ...row,
      feed: delayedRequest.feed,
      delay_class: delayedRequest.delayClass,
    })
    const bars = rows.bars.map((bar) => {
      const eventAt = new Date(Date.parse(bar.event_at) + 6 * 60 * 60_000 + 25 * 60_000).toISOString()
      return {
        ...delayedIdentity(bar),
        event_at: eventAt,
        ingested_at: new Date(Date.parse(eventAt) + 16 * 60_000).toISOString(),
      }
    })
    const quotes = rows.quotes.map((quote) => ({
      ...delayedIdentity(quote),
      event_at: delayedRequest.rangeEndAt,
      ingested_at: '2026-08-18T20:15:00.000Z',
    }))
    const trades = rows.trades.map((trade) => ({
      ...delayedIdentity(trade),
      event_at: delayedRequest.rangeEndAt,
      ingested_at: '2026-08-18T20:15:00.000Z',
    }))

    expect(success(verifyIntradaySnapshot(delayedRequest, { ...rows, bars, quotes, trades })).manifest.observedAt).toBe(
      delayedRequest.observedAt,
    )
    expect(
      error(
        verifyIntradaySnapshot(delayedRequest, {
          ...rows,
          bars,
          quotes: quotes.map((quote) => ({ ...quote, event_at: '2026-08-18T20:00:00.001Z' })),
          trades,
        }),
      ),
    ).toMatchObject({ reason: 'ordering' })
  })

  test('preserves exact first-error priority and numeric/int64 boundaries across row normalization', () => {
    const rows = makeRows()
    const baseBar = rows.bars[0]!
    const baseQuote = rows.quotes[0]!
    const baseTrade = rows.trades[0]!

    // Bar first-error priority: partition > offset > open > high > low > close > volume > vwap > trade_count > OHLC > VWAP range
    const brokenBar: IntradayBarRow = {
      ...baseBar,
      source_partition: '2147483648',
      source_offset: '01',
      open: '0',
      high: '0',
      low: '0',
      close: '0',
      volume: '-1',
      vwap: '0',
      trade_count: '01',
    }
    expect(error(normalizeBar(brokenBar))).toMatchObject({
      reason: 'lineage',
      message: 'intraday source partition must be a non-negative Kafka Int32',
    })
    expect(error(normalizeBar({ ...brokenBar, source_partition: '2147483647' }))).toMatchObject({
      reason: 'lineage',
      message: 'intraday source offset must be a canonical Kafka Int64',
    })
    expect(error(normalizeBar({ ...brokenBar, source_partition: 0, source_offset: '0' }))).toMatchObject({
      reason: 'rows',
      message: 'intraday bar open must be positive and finite',
    })
    expect(error(normalizeBar({ ...brokenBar, source_partition: 0, source_offset: '0', open: '100' }))).toMatchObject({
      reason: 'rows',
      message: 'intraday bar high must be positive and finite',
    })
    expect(
      error(normalizeBar({ ...brokenBar, source_partition: 0, source_offset: '0', open: '100', high: '102' })),
    ).toMatchObject({
      reason: 'rows',
      message: 'intraday bar low must be positive and finite',
    })
    expect(
      error(
        normalizeBar({ ...brokenBar, source_partition: 0, source_offset: '0', open: '100', high: '102', low: '99' }),
      ),
    ).toMatchObject({
      reason: 'rows',
      message: 'intraday bar close must be positive and finite',
    })
    expect(
      error(
        normalizeBar({
          ...brokenBar,
          source_partition: 0,
          source_offset: '0',
          open: '100',
          high: '102',
          low: '99',
          close: '101',
        }),
      ),
    ).toMatchObject({
      reason: 'rows',
      message: 'intraday bar volume must be non-negative and finite',
    })
    expect(
      error(
        normalizeBar({
          ...brokenBar,
          source_partition: 0,
          source_offset: '0',
          open: '100',
          high: '102',
          low: '99',
          close: '101',
          volume: '0',
        }),
      ),
    ).toMatchObject({
      reason: 'rows',
      message: 'intraday bar VWAP must be positive and finite',
    })
    expect(
      error(
        normalizeBar({
          ...baseBar,
          high: '98',
          vwap: '105',
          trade_count: '9223372036854775808',
        }),
      ),
    ).toMatchObject({
      reason: 'rows',
      message: 'intraday bar trade count must be a canonical non-negative Int64',
    })
    expect(error(normalizeBar({ ...baseBar, high: '98', vwap: '105' }))).toMatchObject({
      reason: 'rows',
      message: 'intraday bar OHLC values are inconsistent',
    })
    expect(error(normalizeBar({ ...baseBar, vwap: '105' }))).toMatchObject({
      reason: 'rows',
      message: 'intraday bar VWAP must remain within its low/high range',
    })

    // Quote & trade first-error priority
    const brokenQuote: IntradayQuoteRow = {
      ...baseQuote,
      source_partition: '-1',
      source_offset: '9223372036854775808',
      bid_price: '-1',
      bid_size: '-1',
      ask_price: '-1',
      ask_size: '-1',
    }
    expect(error(normalizeQuote(brokenQuote))).toMatchObject({
      reason: 'lineage',
      message: 'intraday source partition must be a non-negative Kafka Int32',
    })
    expect(error(normalizeQuote({ ...brokenQuote, source_partition: 0 }))).toMatchObject({
      reason: 'lineage',
      message: 'intraday source offset must be a canonical Kafka Int64',
    })
    expect(
      error(normalizeQuote({ ...brokenQuote, source_partition: 0, source_offset: '9223372036854775807' })),
    ).toMatchObject({
      reason: 'rows',
      message: 'intraday quote bid price must be non-negative and finite',
    })
    expect(
      error(
        normalizeQuote({
          ...baseQuote,
          bid_price: '101',
          ask_price: '100',
        }),
      ),
    ).toMatchObject({ reason: 'rows', message: 'intraday quote is crossed' })

    const brokenTrade: IntradayTradeRow = {
      ...baseTrade,
      source_offset: '00',
      price: '0',
      size: '0',
    }
    expect(error(normalizeTrade(brokenTrade))).toMatchObject({
      reason: 'lineage',
      message: 'intraday source offset must be a canonical Kafka Int64',
    })
    expect(error(normalizeTrade({ ...brokenTrade, source_offset: '0' }))).toMatchObject({
      reason: 'rows',
      message: 'intraday trade price must be positive and finite',
    })
    expect(error(normalizeTrade({ ...brokenTrade, source_offset: '0', price: '10' }))).toMatchObject({
      reason: 'rows',
      message: 'intraday trade size must be positive and finite',
    })

    // Exact Int64 / Int32 / scientific / negative-zero / null / nativePayload boundaries
    for (const invalidOffset of [
      '',
      '00',
      '01',
      '-0',
      '-1',
      '+1',
      ' 1',
      '1 ',
      '9223372036854775808',
      '10000000000000000000',
    ]) {
      expect(error(normalizeTrade({ ...baseTrade, source_offset: invalidOffset })).reason).toBe('lineage')
    }
    for (const invalidNumeric of ['0x64', '+100', '01', '1e+309', 'NaN', 'Infinity', ' 100', '']) {
      expect(error(normalizeTrade({ ...baseTrade, price: invalidNumeric })).reason).toBe('rows')
    }
    const maxBoundaryBar = success(
      normalizeBar({
        ...baseBar,
        source_partition: '2147483647',
        source_offset: '9223372036854775807',
        open: '1e2',
        high: '1.02e2',
        low: '9.9e1',
        close: '1.01e2',
        volume: '-0',
        vwap: null,
        trade_count: null,
      }),
    )
    expect(Object.isFrozen(maxBoundaryBar)).toBe(true)
    expect(Object.hasOwn(maxBoundaryBar, 'nativePayload')).toBe(false)
    expect(maxBoundaryBar).toMatchObject({
      sourcePartition: 2_147_483_647,
      sourceOffset: '9223372036854775807',
      open: 100,
      high: 102,
      low: 99,
      close: 101,
      vwap: null,
      tradeCount: null,
    })

    const withNative = success(normalizeQuote({ ...baseQuote, native_payload: '{"T":"q"}' }))
    expect(Object.isFrozen(withNative)).toBe(true)
    expect(withNative.nativePayload).toBe('{"T":"q"}')
  })

  test('preserves exact numeric offset ordering in compareRecords across canonical and leading-zero inputs', () => {
    const baseQuote = success(normalizeQuote(makeRows().quotes[0]!))
    const offsets = [
      '0',
      '00',
      '1',
      '01',
      '2',
      '9',
      '009',
      '10',
      '99',
      '100',
      '9223372036854775806',
      '9223372036854775807',
      '9223372036854775808',
    ]
    for (const leftOffset of offsets) {
      for (const rightOffset of offsets) {
        const left = { ...baseQuote, sourceOffset: leftOffset }
        const right = { ...baseQuote, sourceOffset: rightOffset }
        const expected =
          BigInt(leftOffset) < BigInt(rightOffset) ? -1 : BigInt(leftOffset) > BigInt(rightOffset) ? 1 : 0
        expect(Math.sign(compareRecords(left, right))).toBe(expected)
      }
    }
  })

  test('caches only deeply-frozen verified queries/requests and rejects mutated spreads', () => {
    const verifiedQuery = success(verifyIntradaySnapshotQuery(request))
    expect(success(verifyIntradaySnapshotQuery(verifiedQuery))).toBe(verifiedQuery)
    expect(
      error(verifyIntradaySnapshotQuery({ ...verifiedQuery, rangeStartAt: '2026-08-18T13:29:00.000Z' })),
    ).toMatchObject({
      reason: 'request',
    })
    expect(error(verifyIntradaySnapshotQuery({ ...verifiedQuery, sessionDate: '2026-08-22' }))).toMatchObject({
      reason: 'request',
    })
    expect(error(verifyIntradaySnapshotQuery({ ...verifiedQuery, feed: 'us' }))).toMatchObject({
      reason: 'request',
    })

    const verifiedReq = success(verifyIntradaySnapshotRequest(request))
    expect(success(verifyIntradaySnapshotRequest(verifiedReq))).toBe(verifiedReq)
    expect(error(verifyIntradaySnapshotRequest({ ...verifiedReq, archiveWatermarks: [] }))).toMatchObject({
      reason: 'watermark',
    })

    const nonEnumerableLimit = Object.defineProperty({ ...request }, 'maximumQuoteAgeMs', { enumerable: false })
    expect(error(verifyIntradaySnapshotQuery(nonEnumerableLimit))).toMatchObject({
      reason: 'request',
      message: 'maximum quote age must be between one second and five minutes',
    })
    expect(error(verifyIntradaySnapshotRequest(nonEnumerableLimit))).toMatchObject({
      reason: 'request',
      message: 'maximum quote age must be between one second and five minutes',
    })
  })

  test('preserves sparse/revision candidate parity, large Int64/leading-zero lineage, and exact failure priorities', () => {
    const symbols10 = ['AMD', 'AMZN', 'AAPL', 'AVGO', 'COHR', 'GOOGL', 'META', 'MSFT', 'NVDA', 'TSLA'].sort()
    const iexRequest: IntradaySnapshotRequest & { readonly calendar: MarketCalendarObservation } = {
      ...request,
      universe: symbols10,
      universeSymbolHash: sha256(symbols10.join(',')),
      symbols: symbols10,
      candidateSymbols: symbols10.slice(1),
      candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      rangeStartAt: '2026-08-18T13:30:00.000Z',
      rangeEndAt: '2026-08-18T13:40:00.000Z',
      observedAt: '2026-08-18T13:40:05.000Z',
      maximumQuoteAgeMs: 10_000,
      minimumWatermarkLagMs: 2_000,
      archiveWatermarks: [
        { sourceTopic: barsTopic, sourcePartition: 0, inclusiveLastOffset: '9223372036854775807' },
        { sourceTopic: quotesTopic, sourcePartition: 0, inclusiveLastOffset: '9223372036854775807' },
        { sourceTopic: tradesTopic, sourcePartition: 0, inclusiveLastOffset: '9223372036854775807' },
      ],
    }
    let nextOffset = 10n
    const bars: IntradayBarRow[] = []
    for (let m = 0; m < 10; m++) {
      const eventAt = `2026-08-18T13:${30 + m}:00.000Z`
      const ingestedAt = `2026-08-18T13:${31 + m}:00.500Z`
      for (const symbol of symbols10) {
        // Sparse candidate missing interior bar (still eligible) and candidate missing completion bar (excluded)
        if (symbol === 'AMZN' && m === 3) continue
        if (symbol === 'COHR' && m === 9) continue
        bars.push({
          provider: 'alpaca',
          universe_id: iexRequest.universeId,
          universe_symbol_hash: iexRequest.universeSymbolHash,
          feed: 'iex',
          market_session: 'regular',
          delay_class: 'real_time_exchange_only',
          symbol,
          event_at: eventAt,
          ingested_at: ingestedAt,
          source_topic: barsTopic,
          source_partition: 0,
          source_offset: String(nextOffset++),
          schema_version: 1,
          channel: m === 5 ? 'updatedBars' : 'bars',
          is_final: 1,
          open: 100,
          high: 102,
          low: 99,
          close: 101,
          volume: 1000,
          vwap: 100.5,
          trade_count: '20',
        })
      }
    }
    const quotes: IntradayQuoteRow[] = symbols10.map((symbol, idx) => ({
      provider: 'alpaca',
      universe_id: iexRequest.universeId,
      universe_symbol_hash: iexRequest.universeSymbolHash,
      feed: 'iex',
      market_session: 'regular',
      delay_class: 'real_time_exchange_only',
      symbol,
      event_at: symbol === 'GOOGL' ? '2026-08-18T13:39:50.000Z' : '2026-08-18T13:40:04.000Z',
      ingested_at: symbol === 'GOOGL' ? '2026-08-18T13:39:50.100Z' : '2026-08-18T13:40:04.100Z',
      source_topic: quotesTopic,
      source_partition: 0,
      source_offset: idx === 0 ? '9007199254740993' : String(1000 + idx),
      schema_version: 1,
      bid_price: 100,
      bid_size: 10,
      ask_price: 100.02,
      ask_size: 10,
    }))
    const trades: IntradayTradeRow[] = symbols10.map((symbol, idx) => ({
      provider: 'alpaca',
      universe_id: iexRequest.universeId,
      universe_symbol_hash: iexRequest.universeSymbolHash,
      feed: 'iex',
      market_session: 'regular',
      delay_class: 'real_time_exchange_only',
      symbol,
      event_at: '2026-08-18T13:40:03.000Z',
      ingested_at: '2026-08-18T13:40:03.050Z',
      source_topic: tradesTopic,
      source_partition: 0,
      source_offset: String(2000 + idx),
      schema_version: 1,
      price: 100.01,
      size: 5,
    }))
    const snapshot = success(
      verifyIntradaySnapshot(iexRequest, {
        archiveWatermarks: iexRequest.archiveWatermarks.map((w) => ({
          source_topic: w.sourceTopic,
          source_partition: w.sourcePartition,
          inclusive_last_offset: w.inclusiveLastOffset,
        })),
        bars: [...bars].reverse(),
        quotes: [...quotes].reverse(),
        trades: [...trades].reverse(),
      }),
    )
    expect(snapshot.manifest.candidateExclusions).toEqual([
      {
        symbol: 'COHR',
        reason: 'not-ready',
        message: 'intraday snapshot lacks a per-symbol range-completion bar',
      },
      {
        symbol: 'GOOGL',
        reason: 'freshness',
        message: 'intraday quote exceeds the decision-time freshness bound',
      },
    ])
    const quotesLineage = snapshot.manifest.lineage.find((l) => l.sourceTopic === quotesTopic)
    expect(quotesLineage).toEqual({
      sourceTopic: quotesTopic,
      sourcePartition: 0,
      firstOffset: '1001',
      lastOffset: '9007199254740993',
      recordCount: 10,
    })
    expect(success(reverifyIntradayMarketSnapshot(snapshot))).toEqual(snapshot)
    const persisted = success(persistIntradayRecordRows(snapshot))
    expect(persisted.bars).toHaveLength(bars.length)

    // lineageOf distinguishes '01' vs '1' exact identity while normalizing numeric bounds.
    const baseQuote = snapshot.quotes[0]!
    const leadingZeroLineage = success(
      lineageOf([
        { ...baseQuote, sourceOffset: '01' },
        { ...baseQuote, sourceOffset: '1' },
      ]),
    )
    expect(leadingZeroLineage[0]).toMatchObject({ firstOffset: '1', lastOffset: '1', recordCount: 2 })
    expect(
      error(
        lineageOf([
          { ...baseQuote, sourceOffset: '1' },
          { ...baseQuote, sourceOffset: '1' },
        ]),
      ),
    ).toMatchObject({ reason: 'lineage' })

    // validateIdentity, validateBarStructure, validateBarCoverage, candidateAvailability preserve exact errors.
    const validBar = snapshot.bars[0]!
    expect(
      error(validateIdentity(iexRequest, [{ ...validBar, marketSession: 'pre' }], iexRequest.rangeEndAt, false)),
    ).toMatchObject({
      reason: 'identity',
    })
    expect(error(validateBarStructure(iexRequest, [{ ...validBar, final: false }]))).toMatchObject({
      reason: 'freshness',
      message: 'intraday snapshot contains a non-final bar revision',
    })
    expect(error(validateBarStructure(iexRequest, [{ ...validBar, ingestedAt: validBar.eventAt }]))).toMatchObject({
      reason: 'freshness',
      ingestionDelayDirection: IntradayIngestionDelayDirection.BelowMinimum,
    })
    expect(
      error(
        validateBarStructure(iexRequest, [
          { ...validBar, eventAt: '2026-08-18T13:30:30.000Z', ingestedAt: '2026-08-18T13:31:30.000Z' },
        ]),
      ),
    ).toMatchObject({
      reason: 'coverage',
      message: 'intraday bar is not aligned to the requested one-minute grid',
    })
    expect(error(validateBarStructure(iexRequest, [validBar, { ...validBar, sourceOffset: '99999' }]))).toMatchObject({
      reason: 'coverage',
      message: 'intraday snapshot duplicates a one-minute bar',
    })
    const lateCompletionBar = {
      ...snapshot.bars.find((b) => b.eventAt === '2026-08-18T13:39:00.000Z')!,
      ingestedAt: '2026-08-18T13:40:15.000Z',
    }
    expect(error(validateBarCoverage(iexRequest, [lateCompletionBar]))).toMatchObject({
      reason: 'freshness',
      ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
    })
    const avail = success(candidateAvailability(iexRequest, snapshot.bars, snapshot.quotes, snapshot.trades))
    expect(avail.exclusions).toEqual(snapshot.manifest.candidateExclusions!)
  })
})
