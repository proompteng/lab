import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { decodeIntradayQuoteRows } from '../market-data/intraday/rows'
import { normalizeQuote, persistIntradayRecordRows } from '../market-data/intraday/verification'
import { executionMarketDataBinding } from '../observe-composition/intraday-market-data'
import { makeExecutionDecisionDocument } from '../shadow-decision-contract'
import { decisionConstructionFixture } from '../shadow-decision-worker.test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { quoteBoundLiquidationSnapshotIssues, streamingPricingEvidenceIssues } from './streaming-pricing-verification'

test.each([IntradaySnapshotPurpose.EntryPricing, IntradaySnapshotPurpose.Liquidation])(
  '%s verification checks the age of reproduced post-range quotes against the bound observation',
  async (purpose) => {
    const { expected } = await Effect.runPromise(decisionConstructionFixture)
    const source = expected.bindings.executionMarketData
    const rows = expected.executionMarketDataRows
    if (source?.schemaVersion !== 'bayn.execution-market-data-binding.v3' || rows === undefined)
      throw new Error('Expected a streaming pricing cut')
    const quotes = Result.getOrThrow(decodeIntradayQuoteRows(rows.quotes)).map((row) =>
      Result.getOrThrow(normalizeQuote(row)),
    )
    const quote = quotes[0]!
    const max = source.maximumQuoteAgeMs
    for (const age of [-1, 0, max, max + 1]) {
      const observedAt = new Date(Date.parse(quote.eventAt) + age).toISOString()
      const { snapshot } = streamingFixtureFromRaw(
        { quotes, bars: [], trades: [] },
        {
          sessionDate: source.sessionDate,
          calendar: source.calendar,
          rangeStartAt: new Date(Date.parse(source.rangeEndAt) - 60_000).toISOString(),
          rangeEndAt: source.rangeEndAt,
          observedAt,
          universeId: source.universeId,
          universeSymbolHash: source.universeSymbolHash,
          universe: source.universe,
          symbols: source.symbols,
          feed: source.feed,
          delayClass: source.delayClass,
          sourceTopics: source.sourceTopics,
          purpose,
          maximumQuoteAgeMs: max,
          minimumWatermarkLagMs: 0,
        },
      )
      const binding = Result.getOrThrow(executionMarketDataBinding(snapshot))
      if (binding.schemaVersion !== 'bayn.execution-market-data-binding.v3')
        throw new Error('Expected streaming binding')
      const recordedRows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
      const document = {
        ...expected,
        createdAt: observedAt,
        bindings: { ...expected.bindings, executionMarketData: binding },
        executionMarketDataRows: recordedRows,
        decisionMarketDataRows: recordedRows,
      }
      const issues =
        purpose === IntradaySnapshotPurpose.Liquidation
          ? quoteBoundLiquidationSnapshotIssues(document, binding)
          : streamingPricingEvidenceIssues(document)
      if (age >= 0 && age <= max) expect(issues).toEqual([])
      else expect(issues).toMatchObject([{ issue: expect.stringContaining('outside the freshness window') }])
    }
  },
)

test('closeCorroborationSnapshot is rejected on entry documents and v61 liquidation closes', async () => {
  const { expected } = await Effect.runPromise(decisionConstructionFixture)
  const source = expected.bindings.executionMarketData
  const rows = expected.executionMarketDataRows
  if (source?.schemaVersion !== 'bayn.execution-market-data-binding.v3' || rows === undefined)
    throw new Error('Expected a streaming pricing cut')
  const { contentHash: _dropHash, ...entryMaterial } = expected
  const entryWithCorroboration = makeExecutionDecisionDocument({
    ...entryMaterial,
    closeCorroborationSnapshot: { binding: source, rows },
  })
  expect(Result.isFailure(entryWithCorroboration)).toBe(true)

  const quotes = Result.getOrThrow(decodeIntradayQuoteRows(rows.quotes)).map((row) =>
    Result.getOrThrow(normalizeQuote(row)),
  )
  const quote = quotes[0]!
  const observedAt = new Date(Date.parse(quote.eventAt)).toISOString()
  const { snapshot: liqSnapshot } = streamingFixtureFromRaw(
    { quotes, bars: [], trades: [] },
    {
      sessionDate: source.sessionDate,
      calendar: source.calendar,
      rangeStartAt: new Date(Date.parse(source.rangeEndAt) - 60_000).toISOString(),
      rangeEndAt: source.rangeEndAt,
      observedAt,
      universeId: source.universeId,
      universeSymbolHash: source.universeSymbolHash,
      universe: source.universe,
      symbols: source.symbols,
      feed: source.feed,
      delayClass: source.delayClass,
      sourceTopics: source.sourceTopics,
      purpose: IntradaySnapshotPurpose.Liquidation,
      maximumQuoteAgeMs: source.maximumQuoteAgeMs,
      minimumWatermarkLagMs: 0,
    },
  )
  const liqBinding = Result.getOrThrow(executionMarketDataBinding(liqSnapshot))
  if (liqBinding.schemaVersion !== 'bayn.execution-market-data-binding.v3')
    throw new Error('Expected streaming liquidation binding')
  const liqRows = Result.getOrThrow(persistIntradayRecordRows(liqSnapshot))
  const v61Doc = {
    ...expected,
    createdAt: observedAt,
    bindings: { ...expected.bindings, executionMarketData: liqBinding },
    executionMarketDataRows: liqRows,
    decisionMarketDataRows: liqRows,
    closeCorroborationSnapshot: { binding: source, rows },
  }
  const issues = quoteBoundLiquidationSnapshotIssues(v61Doc, liqBinding)
  expect(issues).toMatchObject([{ path: ['closeCorroborationSnapshot'] }])
})
