import { createHash } from 'node:crypto'
import { Result } from 'effect'

import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { featureBarContentHash } from '../market-data/features/contract'
import technicalFixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import {
  decodeTechnicalMarketFeature,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import type { IntradayBar } from '../market-data/intraday/model'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { WebullSession } from '../market-data/webull-contract'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevBatchPlanVersion, JevCandidatePlanStatus, type JevBatchPlan } from './batch'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import type { SessionStoppedSide } from './session-stop-cooldown'
import {
  prepareJevTradingSignalBatch,
  xenonV59RequestFromObservation,
  type JevTradingSignalOptions,
} from './trading-signals'
import {
  buildV59XenonJevRequestFromEntryInput,
  type BuiltV59XenonCandidateRequest,
} from './v59-xenon-candidate-request'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { XenonFeatureInputs } from './v59-xenon-jev-questions'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'

const fixtureRequest = streamingFixtureRequest()
const fixtureSession = regularEquitySessions(fixtureRequest.calendar).find(
  (entry) => entry.date === fixtureRequest.sessionDate,
)!
const fixtureOpenMs = Date.parse(fixtureSession.openAt)

export const xenonTestSession = {
  calendar: fixtureRequest.calendar,
  sessionDate: fixtureRequest.sessionDate,
  session: fixtureSession,
  openAt: fixtureSession.openAt,
  openMs: fixtureOpenMs,
  at: (minute: number, extraMs = 0) => new Date(fixtureOpenMs + minute * 60_000 + extraMs).toISOString(),
} as const

const sampleBars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
  const open = 100 + i * 0.1
  const close = open + (i % 3 === 0 ? -0.05 : 0.15)
  return {
    minuteBeforeWindowEnd: 30 - i,
    open,
    high: Math.max(open, close) + 0.1,
    low: Math.min(open, close) - 0.1,
    close,
    volume: 12_000 + i * 100,
  }
})

export const sampleXenonChart = Result.getOrThrow(
  renderXenonCandidateChart(sampleBars, {
    referencePrice: sampleBars.at(-1)!.close,
    direction: 'LONG',
    stopPrice: sampleBars.at(-1)!.close * 0.985,
    stopBps: 150,
    lookbackStartIndex: 18,
    lookbackEndIndex: 29,
  }),
)

export const makeXenonFeatureInputs = (overrides: Partial<XenonFeatureInputs> = {}): XenonFeatureInputs => ({
  symbol: 'AMD',
  tag: 'P2_MID_SEMI',
  side: 'LONG',
  rawSignalValue: 28,
  atr10Bps: 240,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 45_000,
  spreadBps: 1.1,
  wideRecovered: false,
  stopBps: 150,
  ...overrides,
})

export const DEFAULT_OBSERVED_RET_FOR = (symbol: string): number =>
  symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15

export type StreamingFixtureCut = ReturnType<typeof streamingFixtureFromRaw>['cut']
export type StreamingFixtureQuery = ReturnType<typeof streamingFixtureFromRaw>['query']
export type RawMomentumSnapshot = ReturnType<typeof makeIntradayMomentumTestSnapshot>
export type RawFixtureBar = RawMomentumSnapshot['bars'][number]
export type RawFixtureQuote = RawMomentumSnapshot['quotes'][number]

export const attachStreamingTopicToCut = (
  cut: StreamingFixtureCut,
  topic: string,
  projection: StreamingFixtureCut['projection'],
): StreamingFixtureCut => ({
  ...cut,
  projection,
  positions: [...cut.positions, { topic, partition: 0, offset: '1' }].toSorted((a, b) =>
    a.topic.localeCompare(b.topic),
  ),
  bootstrap: {
    ...cut.bootstrap,
    partitions: [
      ...cut.bootstrap.partitions,
      { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
    ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
  },
})

export const DEFAULT_ABLATION_TECHNICAL_VALUES: TechnicalMarketFeature['material']['values'] = {
  ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '100200000' },
  ema26PriceMicros: { status: TechnicalReadiness.Ready, value: '99900000' },
  macdPriceMicros: { status: TechnicalReadiness.Ready, value: '300000' },
  macdSignalPriceMicros: { status: TechnicalReadiness.Ready, value: '200000' },
  macdHistogramPriceMicros: { status: TechnicalReadiness.Ready, value: '100000' },
  rsi14Micros: { status: TechnicalReadiness.Ready, value: '62000000' },
  bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: '100000000' },
  bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '100800000' },
  bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '99600000' },
  weightedClose5mPriceMicros: { status: TechnicalReadiness.Ready, value: '100300000' },
  weightedCloseSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '100100000' },
  vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '100250000' },
  vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '99950000' },
  realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Ready, value: '1200' },
}

export const TECHNICAL_FEATURES_TOPIC = 'torghut.technical-features.v1'

export const attachTechnicalFeatureToCut = (options: {
  readonly cut: StreamingFixtureCut
  readonly query: StreamingFixtureQuery
  readonly symbol: string
  readonly symbolBars: readonly IntradayBar[]
  readonly values: TechnicalMarketFeature['material']['values']
  readonly producerRevision: string
  readonly windowStartMs?: number
  readonly windowEndMs?: number
  readonly computedAtMs?: number
}): StreamingFixtureCut => {
  const { cut, query, symbol, symbolBars, values, producerRevision } = options
  const rolling = cut.projection.features.get(symbol)?.[0]
  if (rolling === undefined) {
    throw new Error(`Missing rolling fixture for ${symbol}`)
  }
  const ordered = symbolBars.toSorted((left, right) => Date.parse(left.eventAt) - Date.parse(right.eventAt))
  const computedAtMs = options.computedAtMs ?? Date.parse(query.observedAt)
  const material = {
    ...technicalFixture.material,
    symbol,
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    sessionDate: query.sessionDate,
    windowStartMs: options.windowStartMs ?? xenonTestSession.openMs,
    windowEndMs: options.windowEndMs ?? Date.parse(query.rangeEndAt),
    inputs: ordered.map((bar) => ({
      eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
      ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
      sourceTopic: bar.sourceTopic,
      sourcePartition: bar.sourcePartition,
      sourceOffset: bar.sourceOffset,
      contentHash: Result.getOrThrow(featureBarContentHash(bar)),
    })),
    values,
  }
  const feature = Result.getOrThrow(
    decodeTechnicalMarketFeature({
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      producerRevision,
      computedAtMs,
    }),
  )
  const projection = incorporateMarketRecord(
    { ...cut.projection, technicalTopic: TECHNICAL_FEATURES_TOPIC },
    { topic: TECHNICAL_FEATURES_TOPIC, partition: 0, offset: '0', value: JSON.stringify(feature) },
    {
      universeId: query.universeId,
      universeSymbolHash: query.universeSymbolHash,
      symbols: query.universe,
      topics: { ...query.sourceTopics, features: rolling.topic, technicalFeatures: TECHNICAL_FEATURES_TOPIC },
    },
    computedAtMs,
  )
  return attachStreamingTopicToCut(cut, TECHNICAL_FEATURES_TOPIC, projection)
}

const webullTopic = 'dorvud.webull.raw.v1'

const makeWebullRecord = (
  endMs: number,
  offset: string,
  bar: {
    readonly symbol: string
    readonly session?: WebullSession
    readonly open: string
    readonly high: string
    readonly low: string
    readonly close: string
    readonly volume: string
  },
) => {
  const receivedAtMs = endMs + 400
  const bytes = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol: bar.symbol,
          delay_minutes: '0',
          result: [
            {
              time: new Date(endMs - 60_000).toISOString().replace('Z', '+0000'),
              trading_session: bar.session ?? WebullSession.Regular,
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              volume: bar.volume,
            },
          ],
        },
      ],
    }),
  )
  return {
    topic: webullTopic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `9e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: {
        type: 'http',
        endpoint: '/market-data/stocks/bars/list',
        requestedSymbols: [bar.symbol],
        requestBody: JSON.stringify({
          symbols: [bar.symbol],
          category: 'US_STOCK',
          timespan: 'M1',
          count: '5',
          real_time_required: true,
          trading_sessions: 'PRE,RTH,ATH',
          start_time: endMs - 300_000,
          end_time: endMs - 1,
        }),
      },
      payloadBase64: bytes.toString('base64'),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  }
}

export const withObservedWebullBar =
  (bar: Parameters<typeof makeWebullRecord>[2]): NonNullable<ObservedEntryFixtureOptions['patchCut']> =>
  (cut, { query, endMs }) => {
    const source = cut.projection.sources.get(query.universeId)!
    const universe = { ...source, topics: { ...source.topics, webullBars: webullTopic } }
    const baseProjection = { ...cut.projection, webull: { ...cut.projection.webull, topic: webullTopic } }
    const projection = incorporateMarketRecord(baseProjection, makeWebullRecord(endMs, '0', bar), universe, endMs + 600)
    return attachStreamingTopicToCut(cut, webullTopic, projection)
  }

export const makePriorP2ExpectancyDay = (
  index: number,
  options?: {
    readonly benchSlope?: number
    readonly breadthSlope?: number
    readonly relativeSlope?: number
    readonly spread?: number
    readonly featureVar?: number
    readonly observationCount?: number
  },
) => {
  const baseBench = options?.benchSlope ?? 0.35
  const baseBreadth = options?.breadthSlope ?? 0.0
  const baseRel = options?.relativeSlope ?? 0.2
  const spread = options?.spread ?? 0.01
  const featureVar = options?.featureVar ?? 0.25
  const sign = index % 2 === 0 ? 1 : -1
  const clamp = (v: number) => Math.max(-1, Math.min(1, v))
  return {
    checkpointCount: 19,
    observationCount: options?.observationCount ?? 300,
    benchCov: clamp(baseBench + sign * spread) * featureVar,
    benchVar: featureVar,
    breadthCov: clamp(baseBreadth + sign * spread) * featureVar,
    breadthVar: featureVar,
    relativeCov: clamp(baseRel + sign * spread) * featureVar,
    relativeVar: featureVar,
  }
}

export const withPriorP2Expectancy = <
  D extends { readonly sessionDate: string; readonly symbols: Record<string, unknown> },
>(
  history: readonly D[],
  options?: Parameters<typeof makePriorP2ExpectancyDay>[1],
): (D & { readonly p2Expectancy: ReturnType<typeof makePriorP2ExpectancyDay> })[] =>
  history.map((day, index) => ({ ...day, p2Expectancy: makePriorP2ExpectancyDay(index, options) }))

export interface ObservedEntryFixtureOptions {
  readonly minute?: number
  readonly calendar?: typeof fixtureRequest.calendar
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly omitP2Expectancy?: boolean
  readonly p2ExpectancyOptions?: Parameters<typeof makePriorP2ExpectancyDay>[1]
  readonly retFor?: (symbol: string) => number
  readonly closeAtMinute?: (symbol: string, t: number, origin: number) => number
  readonly filterBars?: (bar: RawFixtureBar) => boolean
  readonly transformBar?: (bar: RawFixtureBar, t: number) => RawFixtureBar
  readonly transformQuote?: (quote: RawFixtureQuote, close: number) => RawFixtureQuote
  readonly tradePrice?: (symbol: string, origin: number, defaultClose: number) => number
  readonly quoteEventAt?: Readonly<Record<string, string>>
  readonly quoteIngestedAt?: Readonly<Record<string, string>>
  readonly shortAllowed?: boolean
  readonly omitShortEligibility?: boolean
  readonly mutateShortEligibility?: (
    base: NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>,
  ) => NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly heldPosition?: { readonly symbol: string; readonly side: 'LONG' | 'SHORT' }
  readonly attachTechnicalSymbol?: string
  readonly technicalValues?: TechnicalMarketFeature['material']['values']
  readonly patchCut?: (
    cut: StreamingFixtureCut,
    ctx: {
      readonly query: StreamingFixtureQuery
      readonly bars: readonly RawFixtureBar[]
      readonly startMs: number
      readonly endMs: number
      readonly observedAt: string
    },
  ) => StreamingFixtureCut
}

export const makeObservedEntryFixture = (options: ObservedEntryFixtureOptions = {}) => {
  const minute = options.minute ?? 180
  const retFor = options.retFor ?? DEFAULT_OBSERVED_RET_FOR
  const observedAt = xenonTestSession.at(minute + 1, 1_000)
  const origin = minute - (minute % 15) >= 45 && minute % 15 <= 2 ? minute - (minute % 15) : minute
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const positions =
    options.heldPosition === undefined
      ? []
      : (() => {
          const qty = (options.heldPosition.side === 'LONG' ? 10n : -10n) * quantityScale
          const price = 100_000_000n
          const mv = (qty * price) / quantityScale
          return [
            {
              schemaVersion: 'bayn.position.v2' as const,
              accountId,
              symbol: options.heldPosition.symbol,
              quantityAtoms: qty.toString(),
              averageEntryPriceMicros: price.toString(),
              costBasisMicros: mv.toString(),
              marketPriceMicros: price.toString(),
              marketValueMicros: mv.toString(),
              unrealizedPnlMicros: '0',
              observedAt,
            },
          ]
        })()
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    positions,
    positionsObservedAt: observedAt,
    ordersObservedAt: observedAt,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
      ...(options.sessionStoppedSides === undefined || options.sessionStoppedSides.length === 0
        ? {}
        : { sessionStoppedSides: [...options.sessionStoppedSides] }),
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(
    JevPurpose.Entry,
    observedAt,
    options.protocolDocument ?? candidateJevProtocolV60Document,
    options.calendar,
  )
  const draft = nativeJevCycleDraft(protocol, query.calendar, accountId, 'a'.repeat(64))
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const startMs = Date.parse(query.rangeStartAt)
  const endMs = Date.parse(query.rangeEndAt)
  const defaultCloseAtMinute = (symbol: string, t: number): number => {
    if (origin === 1) {
      return t <= 0 ? 100 * (1 + (retFor(symbol) * 0.5) / 10_000) : 100 * (1 + retFor(symbol) / 10_000)
    }
    if (origin === 29) {
      if (t <= 1) return 100
      return 100 * (1 + (retFor(symbol) * ((t - 1) / 28)) / 10_000)
    }
    const startMin = Math.max(0, origin - 30)
    const span = Math.max(1, origin - startMin)
    const frac = t <= startMin ? 0 : Math.min(1, (t - startMin) / span)
    return 100 * (1 + (retFor(symbol) * frac) / 10_000)
  }
  const closeAt = options.closeAtMinute ?? defaultCloseAtMinute
  const bars = raw.bars
    .filter((bar) => (options.filterBars === undefined ? true : options.filterBars(bar)))
    .map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      if (options.transformBar !== undefined) return options.transformBar(bar, t)
      const close = closeAt(bar.symbol, t, origin)
      const openPrice =
        origin === 1 && t === 0
          ? 100
          : origin === 1 && t === 1
            ? closeAt(bar.symbol, 0, origin)
            : origin === 29 && t <= 1
              ? 100
              : close * 0.9999
      return {
        ...bar,
        open: openPrice,
        high: Math.max(openPrice, close) * 1.0005,
        low: Math.min(openPrice, close) * 0.9995,
        close,
        volume: 2_000,
        vwap: close,
      }
    })
  const barCloseMap = new Map<string, number>()
  if (options.transformBar !== undefined) {
    for (const bar of bars) {
      if (Math.round((Date.parse(bar.eventAt) - startMs) / 60_000) === origin) {
        barCloseMap.set(bar.symbol, bar.close)
      }
    }
  }
  const quotes = raw.quotes.map((quote) => {
    const close = barCloseMap.get(quote.symbol) ?? closeAt(quote.symbol, origin, origin)
    const builtQuote =
      options.transformQuote !== undefined
        ? options.transformQuote(quote, close)
        : { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 500, askSize: 700 }
    return {
      ...builtQuote,
      ...(options.quoteEventAt?.[quote.symbol] === undefined ? {} : { eventAt: options.quoteEventAt[quote.symbol]! }),
      ...(options.quoteIngestedAt?.[quote.symbol] === undefined
        ? {}
        : { ingestedAt: options.quoteIngestedAt[quote.symbol]! }),
    }
  })
  const trades = raw.trades.map((trade) => {
    const defaultClose = barCloseMap.get(trade.symbol) ?? closeAt(trade.symbol, origin, origin)
    return {
      ...trade,
      price: options.tradePrice !== undefined ? options.tradePrice(trade.symbol, origin, defaultClose) : defaultClose,
    }
  })
  const {
    cut,
    query: builtQuery,
    snapshot: baseSnapshot,
  } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
  let nextCut = cut
  if (options.attachTechnicalSymbol !== undefined) {
    nextCut = attachTechnicalFeatureToCut({
      cut: nextCut,
      query: builtQuery,
      symbol: options.attachTechnicalSymbol,
      symbolBars: baseSnapshot.bars.filter((bar) => bar.symbol === options.attachTechnicalSymbol),
      values: options.technicalValues ?? DEFAULT_ABLATION_TECHNICAL_VALUES,
      producerRevision: 'observed-market-ablation-fixture',
    })
  }
  if (options.patchCut !== undefined) {
    nextCut = options.patchCut(nextCut, { query: builtQuery, bars, startMs, endMs, observedAt })
  }
  const snapshot = nextCut === cut ? baseSnapshot : Result.getOrThrow(constructStreamingSnapshot(nextCut, builtQuery))
  const baseSession = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    xenonTestSession.openMs,
    options.shortAllowed ?? true,
    true,
  )
  const equityShortEligibility =
    options.omitShortEligibility === true
      ? undefined
      : options.mutateShortEligibility !== undefined
        ? options.mutateShortEligibility(baseSession.equityShortEligibility)
        : baseSession.equityShortEligibility
  const xenonHistory =
    protocol.schemaVersion === 'bayn.jev.protocol.v60' && options.omitP2Expectancy !== true
      ? withPriorP2Expectancy(baseSession.xenonHistory, options.p2ExpectancyOptions)
      : baseSession.xenonHistory
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      ...(equityShortEligibility === undefined ? {} : { equityShortEligibility }),
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    snapshot,
    observation,
    owned,
    portfolio,
    protocol,
    query: builtQuery,
    accountId,
    observedAt,
    raw,
    bars,
    quotes,
    trades,
    cut,
  }
}

export const buildObservedCandidateRequest = (
  verified: ReturnType<typeof makeObservedEntryFixture>['owned']['verified'],
  featureFlags: BaynFeatureFlags,
  symbol?: string,
) => {
  const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(verified, { graceMinutes: 2, featureFlags }))
  const context = symbol === undefined ? contexts[0]! : contexts.find((entry) => entry.order.symbol === symbol)!
  const entryInput = Result.getOrThrow(xenonV59RequestFromObservation(verified, context))
  const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input))
  return { contexts, context, entryInput, built }
}

export const requestedCandidateSymbols = (plan: JevBatchPlan): string[] =>
  plan.candidates.filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol)

export const prepareObservedBatchRequests = (
  fixture: Pick<ReturnType<typeof makeObservedEntryFixture>, 'observedAt' | 'protocol' | 'owned'>,
  options?: JevTradingSignalOptions,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, options),
  )
  const { plan } = prepared
  const requestedSymbols: string[] = []
  const builtBySymbol = new Map<string, BuiltV59XenonCandidateRequest>()
  for (const candidate of plan.candidates) {
    if (candidate.status !== JevCandidatePlanStatus.Requested) continue
    requestedSymbols.push(candidate.symbol)
    builtBySymbol.set(
      candidate.symbol,
      Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(candidate.request.request)),
    )
  }
  return { prepared, plan, requestedSymbols, builtBySymbol }
}
