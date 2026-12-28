import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { decodeIntradayQuoteRows } from '../market-data/intraday/rows'
import { normalizeQuote, persistIntradayRecordRows } from '../market-data/intraday/verification'
import { executionMarketDataBinding } from '../observe-composition/intraday-market-data'
import { decisionConstructionFixture } from '../shadow-decision-worker.test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { quoteBoundLiquidationSnapshotIssues, streamingPricingEvidenceIssues } from './streaming-pricing-verification'

const issueText = (issue: unknown): string => (typeof issue === 'string' ? issue : JSON.stringify(issue))

describe('streaming pricing quote freshness verification', () => {
  test('quoteBoundLiquidationSnapshotIssues rejects post-range stale and future quotes while accepting fresh quotes', async () => {
    const fixture = await Effect.runPromise(decisionConstructionFixture)
    const target = fixture.expected.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected v7 Jev entry target fixture')
    const baseSnapshot = fixture.expected.bindings.executionMarketData
    const baseRows = fixture.expected.executionMarketDataRows
    if (baseSnapshot?.schemaVersion !== 'bayn.execution-market-data-binding.v3' || baseRows === undefined)
      throw new Error('Expected streaming execution market data binding and rows')

    const symbol = baseSnapshot.symbols[0]!
    const rangeEndMs = Date.parse(baseSnapshot.rangeEndAt)
    const rangeStartAt = new Date(rangeEndMs - 60_000).toISOString()
    const maxAgeMs = baseSnapshot.maximumQuoteAgeMs
    // Place observedAt 45s past rangeEndAt so a quote at rangeEndAt + 1s is post-range (eventAt >= rangeEndAt)
    // yet 44s stale (> maximumQuoteAgeMs).
    const observedMs = rangeEndMs + 45_000
    const observedAt = new Date(observedMs).toISOString()
    const normalizedQuotes = Result.getOrThrow(decodeIntradayQuoteRows(baseRows.quotes)).map((row) =>
      Result.getOrThrow(normalizeQuote(row)),
    )
    const baseQuote = normalizedQuotes.find((q) => q.symbol === symbol)
    if (baseQuote === undefined) throw new Error('Expected quote row for symbol')

    const buildLiquidation = (quoteEventAt: string, quoteIngestedAt = quoteEventAt) => {
      const built = streamingFixtureFromRaw(
        {
          bars: [],
          trades: [],
          quotes: [
            {
              ...baseQuote,
              sourceOffset: '100',
              eventAt: quoteEventAt,
              ingestedAt: quoteIngestedAt,
            },
          ],
        },
        {
          sessionDate: baseSnapshot.sessionDate,
          calendar: baseSnapshot.calendar,
          rangeStartAt,
          rangeEndAt: baseSnapshot.rangeEndAt,
          observedAt,
          universeId: baseSnapshot.universeId,
          universeSymbolHash: baseSnapshot.universeSymbolHash,
          universe: baseSnapshot.universe,
          symbols: [symbol],
          feed: baseSnapshot.feed,
          delayClass: baseSnapshot.delayClass,
          sourceTopics: baseSnapshot.sourceTopics,
          purpose: IntradaySnapshotPurpose.Liquidation,
          maximumQuoteAgeMs: maxAgeMs,
          minimumWatermarkLagMs: 0,
        },
      )
      const binding = Result.getOrThrow(executionMarketDataBinding(built.snapshot))
      if (binding.schemaVersion !== 'bayn.execution-market-data-binding.v3')
        throw new Error('Expected v3 streaming binding')
      const rows = Result.getOrThrow(persistIntradayRecordRows(built.snapshot))
      const bidMicros = Math.floor(baseQuote.bidPrice * 1_000_000).toString()
      const askMicros = Math.ceil(baseQuote.askPrice * 1_000_000).toString()
      const { plannerInput: basePlannerInput, ...expectedRest } = fixture.expected
      const doc = {
        ...expectedRest,
        createdAt: observedAt,
        decisionMarketDataRows: rows,
        ...(basePlannerInput === undefined ||
        basePlannerInput.referencePrices.schemaVersion !== 'bayn.intraday-snapshot-reference-prices.v1'
          ? {}
          : {
              plannerInput: {
                ...basePlannerInput,
                referencePrices: {
                  ...basePlannerInput.referencePrices,
                  observedAt,
                  snapshotId: binding.snapshotId,
                  snapshotContentHash: binding.contentHash,
                  bidPriceMicros: { [symbol]: bidMicros },
                  askPriceMicros: { [symbol]: askMicros },
                  priceMicros: { [symbol]: askMicros },
                },
              },
            }),
      }
      return { doc, binding }
    }

    const fresh = buildLiquidation(new Date(observedMs - 1_000).toISOString())
    expect(quoteBoundLiquidationSnapshotIssues(fresh.doc, fresh.binding)).toEqual([])

    const postRangeStale = buildLiquidation(new Date(rangeEndMs + 1_000).toISOString())
    const staleIssues = quoteBoundLiquidationSnapshotIssues(postRangeStale.doc, postRangeStale.binding)
    expect(staleIssues.some((issue) => issueText(issue).includes('outside the freshness window'))).toBe(true)

    const futureQuote = buildLiquidation(new Date(observedMs + 1_000).toISOString())
    const futureIssues = quoteBoundLiquidationSnapshotIssues(futureQuote.doc, futureQuote.binding)
    expect(futureIssues.some((issue) => issueText(issue).includes('outside the freshness window'))).toBe(true)
  })

  test('streamingPricingEvidenceIssues rejects post-range stale and future quotes while accepting fresh quotes', async () => {
    const fixture = await Effect.runPromise(decisionConstructionFixture)
    const baseBinding = fixture.expected.bindings.executionMarketData
    const baseRows = fixture.expected.executionMarketDataRows
    if (baseBinding?.schemaVersion !== 'bayn.execution-market-data-binding.v3' || baseRows === undefined)
      throw new Error('Expected streaming execution market data binding and rows')

    const symbol = baseBinding.symbols[0]!
    const rangeEndMs = Date.parse(baseBinding.rangeEndAt)
    const maxAgeMs = baseBinding.maximumQuoteAgeMs
    const observedMs = rangeEndMs + 45_000
    const observedAt = new Date(observedMs).toISOString()
    const normalizedQuotes = Result.getOrThrow(decodeIntradayQuoteRows(baseRows.quotes)).map((row) =>
      Result.getOrThrow(normalizeQuote(row)),
    )
    const baseQuote = normalizedQuotes.find((q) => q.symbol === symbol)
    if (baseQuote === undefined) throw new Error('Expected quote row for symbol')

    const buildEntryPricing = (quoteEventAt: string) => {
      const built = streamingFixtureFromRaw(
        {
          bars: [],
          trades: [],
          quotes: [
            {
              ...baseQuote,
              sourceOffset: '101',
              eventAt: quoteEventAt,
              ingestedAt: quoteEventAt,
            },
          ],
        },
        {
          sessionDate: baseBinding.sessionDate,
          calendar: baseBinding.calendar,
          rangeStartAt: baseBinding.rangeStartAt,
          rangeEndAt: baseBinding.rangeEndAt,
          observedAt,
          universeId: baseBinding.universeId,
          universeSymbolHash: baseBinding.universeSymbolHash,
          universe: baseBinding.universe,
          symbols: [symbol],
          feed: baseBinding.feed,
          delayClass: baseBinding.delayClass,
          sourceTopics: baseBinding.sourceTopics,
          purpose: IntradaySnapshotPurpose.EntryPricing,
          maximumQuoteAgeMs: maxAgeMs,
          minimumWatermarkLagMs: 0,
        },
      )
      const binding = Result.getOrThrow(executionMarketDataBinding(built.snapshot))
      const rows = Result.getOrThrow(persistIntradayRecordRows(built.snapshot))
      const doc = {
        ...fixture.expected,
        bindings: { ...fixture.expected.bindings, executionMarketData: binding },
        executionMarketDataRows: rows,
      }
      return { doc, snapshot: built.snapshot }
    }

    const postRangeStale = buildEntryPricing(new Date(rangeEndMs + 1_000).toISOString())
    const staleIssues = streamingPricingEvidenceIssues(postRangeStale.doc, postRangeStale.snapshot)
    expect(staleIssues.some((issue) => issueText(issue).includes('outside the freshness window'))).toBe(true)

    const futureQuote = buildEntryPricing(new Date(observedMs + 1_000).toISOString())
    const futureIssues = streamingPricingEvidenceIssues(futureQuote.doc, futureQuote.snapshot)
    expect(futureIssues.some((issue) => issueText(issue).includes('outside the freshness window'))).toBe(true)

    const baselineIssues = streamingPricingEvidenceIssues(fixture.expected)
    expect(baselineIssues.some((issue) => issueText(issue).includes('outside the freshness window'))).toBe(false)
  })
})
