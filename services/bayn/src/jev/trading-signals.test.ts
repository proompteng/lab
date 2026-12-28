import { jevRequestForSnapshot } from './native.test-support'
import { exchangeSessions } from '../market-hours'
import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import technicalFixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import { decodeTechnicalMarketFeature, TechnicalReadiness } from '../market-data/features/technical-contract'
import { featureBarContentHash } from '../market-data/features/contract'
import { IntradayCandidateEvidencePolicy } from '../market-data/intraday/model'
import { canonicalHashV1Result } from '../hash'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructSimulatedSnapshot, constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { jevStreamingFixture as streamingFixture } from '../testing/streaming-market-fixture'
import { simulationFixture } from '../testing/simulated-streaming-fixture'
import { decodeJevResponse, jevModel, prepareJevRequest } from './contract'
import { commonMomentumPrices, jevBenchmarkSignalFor, jevSignalFor, jevStalePricingSymbols } from './trading-signals'

const snapshotWithTechnical = (candidateTradeMissing = false) => {
  const { snapshot, cut, query, protocol } = streamingFixture()
  const rolling = snapshot.manifest.streaming.features.find((entry) => entry.value.material.symbol === 'AAPL')
  const first = snapshot.bars.find((bar) => bar.symbol === 'AAPL')
  const session = exchangeSessions(snapshot.manifest.calendar)[0]
  if (rolling === undefined || first === undefined || session === undefined) throw new Error('Missing signal fixture')
  const open = Date.parse(session.openAt)
  const olderInputs = Array.from({ length: 30 }, (_, index) => {
    const event = open + index * 60_000,
      ingested = event + 61_000
    const bar = {
      ...first,
      eventAt: new Date(event).toISOString(),
      ingestedAt: new Date(ingested).toISOString(),
      sourceOffset: String(10000 + index),
    }
    return {
      eventTimeNanos: String(BigInt(event) * 1_000_000n),
      ingestionTimeNanos: String(BigInt(ingested) * 1_000_000n),
      sourceTopic: bar.sourceTopic,
      sourcePartition: bar.sourcePartition,
      sourceOffset: bar.sourceOffset,
      contentHash: Result.getOrThrow(featureBarContentHash(bar)),
    }
  })
  const material = {
    ...technicalFixture.material,
    universeId: protocol.universeId,
    universeSymbolHash: protocol.universeSymbolHash,
    sessionDate: query.sessionDate,
    windowStartMs: open,
    windowEndMs: Date.parse(query.rangeEndAt),
    inputs: [...olderInputs, ...rolling.value.material.inputs],
    values: {
      ...technicalFixture.material.values,
      ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '123450000' },
      rsi14Micros: { status: TechnicalReadiness.Ready, value: '62500000' },
      macdHistogramPriceMicros: { status: TechnicalReadiness.Ready, value: '-125000' },
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  const observed = Date.parse(query.observedAt)
  const feature = Result.getOrThrow(
    decodeTechnicalMarketFeature({
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      producerRevision: 'jev-signal-fixture',
      computedAtMs: observed,
    }),
  )
  const topic = 'torghut.technical-features.v1'
  const tradeHistory = new Map(cut.projection.tradeHistory)
  if (candidateTradeMissing) tradeHistory.delete('AAPL')
  const projection = incorporateMarketRecord(
    { ...cut.projection, tradeHistory, technicalTopic: topic },
    {
      topic,
      partition: 0,
      offset: '0',
      value: JSON.stringify(feature),
    },
    {
      universeId: protocol.universeId,
      universeSymbolHash: protocol.universeSymbolHash,
      symbols: protocol.universe,
      topics: { ...protocol.sourceTopics, features: rolling.topic, technicalFeatures: topic },
    },
    observed,
  )
  return Result.getOrThrow(
    constructStreamingSnapshot(
      {
        projection,
        positions: [...cut.positions, { topic, partition: 0, offset: '1' }].sort((a, b) =>
          a.topic.localeCompare(b.topic),
        ),
        bootstrap: {
          ...cut.bootstrap,
          partitions: [
            ...cut.bootstrap.partitions,
            { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
          ].sort((a, b) => a.topic.localeCompare(b.topic)),
        },
      },
      candidateTradeMissing
        ? { ...query, candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2 }
        : query,
    ),
  )
}

describe('Jev trading signal input', () => {
  test('retains matched technical evidence for an excluded candidate without requesting a signal', () => {
    const snapshot = snapshotWithTechnical(true)
    expect(snapshot.manifest.candidateExclusions?.some((entry) => entry.symbol === 'AAPL')).toBe(true)
    expect(snapshot.manifest.streaming.features.some((entry) => entry.value.material.symbol === 'AAPL')).toBe(true)
    expect(
      snapshot.manifest.streaming.technical?.features.some((entry) => entry.value.material.symbol === 'AAPL'),
    ).toBe(true)
    expect(Result.isFailure(jevRequestForSnapshot(snapshot, 'AAPL'))).toBe(true)
    expect(Result.isSuccess(jevRequestForSnapshot(snapshot, 'AMZN'))).toBe(true)
  })
  test('reproduces the recorded simulated source before constructing the same signal input', () => {
    const fixture = simulationFixture()
    const snapshot = Result.getOrThrow(
      constructSimulatedSnapshot(fixture.cursor, fixture.source, {
        ...fixture.query,
        symbols: fixture.query.candidateSymbols ?? [],
      }),
    )
    const state = JSON.parse(Result.getOrThrow(jevRequestForSnapshot(snapshot, 'AAPL')).body).numericalState
    expect(state.session.observedAt).toBe(snapshot.manifest.observedAt)
    expect(state.candidate.bars1m).toHaveLength(30)
    expect(state.candidate.quote.ask).toBe(snapshot.latestQuotes['AAPL']?.askPrice)
    const altered = {
      ...snapshot,
      bars: snapshot.bars.map((bar, index) => (index === 0 ? { ...bar, close: bar.close + 1 } : bar)),
    }
    expect(Result.isFailure(jevRequestForSnapshot(altered, 'AAPL'))).toBe(true)
  })
  test('sends snapshot candidate prices, volume and liquidity without old strategy decisions', () => {
    const { snapshot } = streamingFixture({ AAPL: 0.02, SPY: 0.005 })
    const request = Result.getOrThrow(jevRequestForSnapshot(snapshot, 'AAPL'))
    const state = JSON.parse(request.body).numericalState
    expect(state.candidate.bars1m).toHaveLength(30)
    expect(state).not.toHaveProperty('benchmark')
    expect(state.candidate.quote.ask).toBe(snapshot.latestQuotes['AAPL']?.askPrice)
    expect(state.candidate.quote.bidSize).toBe(snapshot.latestQuotes['AAPL']?.bidSize)
    expect(state.candidate.bars1m[0].volume).toBe(snapshot.bars.find((bar) => bar.symbol === 'AAPL')?.volume)
    expect(state.candidate.quote.ask).toBeGreaterThan(state.candidate.bars1m.at(-1).close)
    expect(state).not.toHaveProperty('relativeSignals')
    expect(state.candidate.technicalAvailability).toBe('UNAVAILABLE')
    expect(state.candidate.technicalIndicators).toBeNull()
    expect(state.candidate.eligible).toBeUndefined()
    expect(state.candidate.rank).toBeUndefined()
    expect(state.news).toBeUndefined()
    expect(request.input).not.toHaveProperty('questions')
    expect(request.input.chartSource.symbol).toBe('AAPL')
    expect(request.input.chartSource.bars).toHaveLength(state.candidate.bars1m.length)
    expect(state.task.horizonMinutes).toBe(15)
  })

  test('retains falling candidate prices for Jev instead of filtering through the old momentum policy', () => {
    const { snapshot } = streamingFixture({ AAPL: -0.02, SPY: 0.005 })
    const state = JSON.parse(Result.getOrThrow(jevRequestForSnapshot(snapshot, 'AAPL')).body).numericalState
    expect(state.candidate.quote.ask).toBeLessThan(state.candidate.bars1m.at(-1).close)
  })

  test('transmits technical values in explicit units and preserves individual readiness', () => {
    const request = Result.getOrThrow(jevRequestForSnapshot(snapshotWithTechnical(), 'AAPL'))
    const state = JSON.parse(request.body).numericalState
    expect(state.candidate.technicalAvailability).toBe('RECORDED')
    expect(state.candidate.technicalIndicators.ema12PriceUsd).toEqual({ status: 'READY', value: 123.45 })
    expect(state.candidate.technicalIndicators.rsi14).toEqual({ status: 'READY', value: 62.5 })
    expect(state.candidate.technicalIndicators.macdHistogramPriceUsd).toEqual({ status: 'READY', value: -0.125 })
    expect(state.candidate.technicalIndicators.realizedVolatility60ReturnsRatio).toEqual({
      status: 'WARMING',
      value: null,
    })
    expect(state.session.completedBarWindowAgeMs).toBe(2000)
  })

  test('fails for unavailable subjects, stale quotes and identical candidate/benchmark roles', () => {
    const { snapshot } = streamingFixture()
    expect(Result.isFailure(jevRequestForSnapshot(snapshot, 'MSFT'))).toBe(true)
    expect(Result.isFailure(jevRequestForSnapshot(snapshot, 'SPY'))).toBe(true)
    const stale = { ...snapshot, manifest: { ...snapshot.manifest, observedAt: '2026-09-04T14:31:02.000Z' } }
    expect(Result.isFailure(jevRequestForSnapshot(stale, 'AAPL'))).toBe(true)
  })

  test('rejects technical evidence from a different window, after observation, or with substituted source content', () => {
    const snapshot = snapshotWithTechnical()
    const technical = snapshot.manifest.streaming.technical
    const receipt = technical?.features[0]
    if (technical === undefined || receipt === undefined) throw new Error('Missing verified technical fixture')
    for (const changed of [
      { ...receipt, availableAtMs: Date.parse(snapshot.manifest.observedAt) + 1 },
      {
        ...receipt,
        value: {
          ...receipt.value,
          material: { ...receipt.value.material, windowEndMs: receipt.value.material.windowEndMs + 60_000 },
        },
      },
      {
        ...receipt,
        value: {
          ...receipt.value,
          material: {
            ...receipt.value.material,
            values: {
              ...receipt.value.material.values,
              ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '999000000' },
            },
          },
        },
      },
    ]) {
      const changedValue = {
        ...changed,
        value: { ...changed.value, featureId: Result.getOrThrow(canonicalHashV1Result(changed.value.material)) },
      }
      const input = {
        ...snapshot,
        manifest: {
          ...snapshot.manifest,
          streaming: { ...snapshot.manifest.streaming, technical: { ...technical, features: [changedValue] } },
        },
      }
      expect(Result.isFailure(jevRequestForSnapshot(input, 'AAPL'))).toBe(true)
    }
  })

  test('supports structured questions and validates all score levels and probabilities', () => {
    const prepared = Result.getOrThrow(
      prepareJevRequest({
        model: jevModel,
        state: { spreadBps: 2 },
        questions: {
          setup: {
            type: 'score',
            instructions: { question: 'How coherent is this setup?', fields: ['spreadBps'] },
            criteria: ['Weak', 'Mixed', 'Strong'],
          },
        },
      }),
    )
    const answer = {
      type: 'score',
      score: 1.3,
      confidence: 0.6,
      probabilities: { '0': 0.1, '1': 0.5, '2': 0.4 },
      legend: { '0': 'Weak', '1': 'Mixed', '2': 'Strong' },
    }
    const response = (setup: unknown) => ({
      model: jevModel,
      answers: { setup },
      usage: { input_tokens: 100, output_tokens: 10 },
    })
    expect(Result.isSuccess(decodeJevResponse(prepared.request, response(answer)))).toBe(true)
    expect(Result.isFailure(prepareJevRequest({ ...prepared.request, state: 123 }))).toBe(true)
    for (const changed of [
      { ...answer, score: 3 },
      { ...answer, score: Number.NaN },
      { ...answer, legend: { ...answer.legend, '2': 'Changed' } },
      { ...answer, probabilities: { '0': 0.1, '1': 0.5, '3': 0.4 } },
      { ...answer, probabilities: { '0': 0.1, '1': 0.5, '2': 0.3 } },
    ])
      expect(Result.isFailure(decodeJevResponse(prepared.request, response(changed)))).toBe(true)
  })

  test('indexed signal and momentum paths match unsorted bars and equal-timestamp trade tie-breaking', () => {
    const { snapshot } = streamingFixture()
    const aaplTrades = snapshot.trades.filter((trade) => trade.symbol === 'AAPL')
    const baseTrade = aaplTrades.at(-1)
    if (baseTrade === undefined) throw new Error('Expected AAPL trade fixture')
    const tieTradeEarlier = { ...baseTrade, price: baseTrade.price + 0.11 }
    const tieTradeLater = { ...baseTrade, price: baseTrade.price + 0.22 }
    const unsorted = {
      ...snapshot,
      bars: [...snapshot.bars].reverse(),
      trades: [
        ...snapshot.trades.filter((trade) => trade.symbol !== 'AAPL'),
        tieTradeEarlier,
        tieTradeLater,
        ...aaplTrades.slice(0, -1),
      ],
    }

    const sortedAapl = Result.getOrThrow(jevSignalFor(snapshot, 'AAPL'))
    const unsortedAapl = Result.getOrThrow(jevSignalFor(unsorted, 'AAPL'))
    expect(unsortedAapl.state.bars1m).toEqual(sortedAapl.state.bars1m)
    expect(unsortedAapl.state.returnsBps).toEqual(sortedAapl.state.returnsBps)
    expect(unsortedAapl.state.minuteLogReturnVolatilityBps).toBe(sortedAapl.state.minuteLogReturnVolatilityBps)
    expect(unsortedAapl.state.recent15mVolumeToPrior15m).toBe(sortedAapl.state.recent15mVolumeToPrior15m)
    // Equal eventAt trades preserve last-seen stability matching Array.prototype.toSorted().at(-1).
    expect(unsortedAapl.state.latestTrade?.price).toBe(tieTradeLater.price)

    const benchmarkSymbol = snapshot.manifest.symbols.find((symbol) => symbol !== 'AAPL')
    if (benchmarkSymbol === undefined) throw new Error('Expected secondary benchmark symbol in fixture')
    const sortedBench = Result.getOrThrow(jevBenchmarkSignalFor(snapshot, benchmarkSymbol))
    const unsortedBench = Result.getOrThrow(jevBenchmarkSignalFor(unsorted, benchmarkSymbol))
    const sortedCommon = Result.getOrThrow(
      commonMomentumPrices(snapshot, 'AAPL', benchmarkSymbol, sortedAapl, sortedBench),
    )
    expect(
      Result.getOrThrow(commonMomentumPrices(unsorted, 'AAPL', benchmarkSymbol, unsortedAapl, unsortedBench)),
    ).toEqual(
      sortedCommon.pricingBasis === 'CURRENT_QUOTES'
        ? { ...sortedCommon, candidate: { ...sortedCommon.candidate, trade: unsortedAapl.prices.trade } }
        : sortedCommon,
    )
    expect(jevStalePricingSymbols(unsorted)).toEqual(jevStalePricingSymbols(snapshot))
  })

  test('jevStalePricingSymbols enforces exact nanosecond freshness and rejects future quotes and contextual trades', () => {
    const { snapshot } = streamingFixture()
    const observedMs = Date.parse(snapshot.manifest.observedAt)
    const maxAgeMs = snapshot.manifest.maximumQuoteAgeMs
    const exactFreshAt = new Date(observedMs - maxAgeMs).toISOString().replace('Z', '000000Z')
    const oneNanoStaleAt = new Date(observedMs - maxAgeMs - 1).toISOString().replace('Z', '999999Z')
    const oneNanoFutureAt = new Date(observedMs).toISOString().replace('Z', '000001Z')
    const baseQuote = snapshot.latestQuotes['AAPL']
    const baseTrade = snapshot.trades.findLast((trade) => trade.symbol === 'AAPL')
    if (baseQuote === undefined || baseTrade === undefined) throw new Error('Expected AAPL quote and trade fixtures')

    const withQuoteAndTrade = (quoteEventAt: string, tradeEventAt: string, useWindowTrade = false) => {
      const { candidateEvidencePolicy: _policy, ...manifestWithoutPolicy } = snapshot.manifest
      return {
        ...snapshot,
        manifest: {
          ...manifestWithoutPolicy,
          ...(useWindowTrade ? { candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2 } : {}),
        },
        latestQuotes: {
          ...snapshot.latestQuotes,
          AAPL: { ...baseQuote, eventAt: quoteEventAt, ingestedAt: quoteEventAt },
        },
        trades: [
          ...snapshot.trades.filter((trade) => trade.symbol !== 'AAPL'),
          { ...baseTrade, eventAt: tradeEventAt, ingestedAt: tradeEventAt },
        ],
      }
    }

    // Exact boundaries (0ns and maximumQuoteAgeMs) stay fresh.
    expect(jevStalePricingSymbols(withQuoteAndTrade(exactFreshAt, snapshot.manifest.observedAt))).toEqual([])
    expect(jevStalePricingSymbols(withQuoteAndTrade(snapshot.manifest.observedAt, exactFreshAt))).toEqual([])

    // 1ns past maximumQuoteAgeMs is rejected.
    expect(jevStalePricingSymbols(withQuoteAndTrade(oneNanoStaleAt, snapshot.manifest.observedAt))).toContain('AAPL')
    expect(jevStalePricingSymbols(withQuoteAndTrade(snapshot.manifest.observedAt, oneNanoStaleAt))).toContain('AAPL')

    // Future-dated quote or trade (+1ns) is rejected, including contextual trade under MarketQuotesV2.
    expect(jevStalePricingSymbols(withQuoteAndTrade(oneNanoFutureAt, snapshot.manifest.observedAt))).toContain('AAPL')
    expect(jevStalePricingSymbols(withQuoteAndTrade(snapshot.manifest.observedAt, oneNanoFutureAt))).toContain('AAPL')
    expect(jevStalePricingSymbols(withQuoteAndTrade(snapshot.manifest.observedAt, oneNanoFutureAt, true))).toContain(
      'AAPL',
    )
    // Old (non-future) contextual trade under MarketQuotesV2 stays allowed.
    expect(jevStalePricingSymbols(withQuoteAndTrade(snapshot.manifest.observedAt, oneNanoStaleAt, true))).toEqual([])
  })
})
