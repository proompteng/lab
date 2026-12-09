import { exchangeSessions } from '../market-hours'
import { effectiveCryptoFeeTier } from '../broker/crypto-fees'
import { jevMarketForSymbol } from './markets'
import { isContinuousMarket } from '../market-hours'
import { rollingValues } from '../market-data/features/native-feature'
import { missingMinuteBars } from '../market-data/streaming/inputs'
import { isCryptoMarketFeature } from '../market-data/features/crypto-contract'
import { BigDecimal, Result, Schema } from 'effect'

import { numberToMicros, priceNumberToMicros, scaledNumber } from '../strategy/execution-model/fixed-point'
import type { StrategyMarketSnapshot, VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'

import {
  IntradayBenchmarkEvidencePolicy,
  usesCompletedBarBenchmark,
  usesWindowTradeEvidence,
  usesOptionalTradeEvidence,
} from '../market-data/intraday/model'
import { intradayAgeNanos } from '../market-data/intraday/time'
import { canonicalHashV1Result } from '../hash'
import { strictParseOptions } from '../schemas'
import { JevContractError } from './contract'
import { EntryAblationSelection, prepareEntryInferenceInput } from './entry-inference-input'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  JevBatchPlanSchema,
  JevBatchPlanVersion,
  JevCandidateExclusionSchema,
  JevCandidatePlanStatus,
  JevEntryExclusion,
  prepareJevBatchPlan,
  type JevBatchPlan,
  type PreparedJevBatchCandidate,
  type PreparedJevBatchPlan,
} from './batch'
import { prepareJevEvaluationRequest, type JevEvaluationRequest } from './evidence'
import { isOwnedJevObservation, reproduceJevCandidateObservation, type OwnedJevObservation } from './observation'
import { JevPurpose, type JevPortfolio } from './portfolio'
import type { JevProtocol, RetainedVisualJevProtocolSchema } from './protocol'
import { jevEntryEconomics } from './entry-economics'
import { webullEntryContext } from './webull-entry-context'
import { equityShortIsEligible, type EquityShortEligibility } from '../execution/equity-short'
import { equityClockSession } from '../equity-hours'

const unavailable = (message: string) => Result.fail(new JevContractError({ message }))

const signalPriceMicros = (value: number, field: string) =>
  Result.gen(function* () {
    yield* numberToMicros(value, field)
    const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale: 6, mode: 'half-ceil' })
    return yield* scaledNumber(Number(BigDecimal.scale(rounded, 6).value), field, 1)
  })

export const jevEntryQuoteExclusion = (
  quote: NonNullable<StrategyMarketSnapshot['latestQuotes'][string]>,
  maximumEntrySpreadBps?: number,
) =>
  Result.gen(function* () {
    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    const spreadCap = maximumEntrySpreadBps ?? jevMarketForSymbol(quote.symbol).maximumEntrySpreadBps
    if ((ask - bid) * 20_000n > BigInt(spreadCap) * (ask + bid)) return JevEntryExclusion.Spread
    if (quote.bidSize <= 0 || quote.askSize <= 0) return JevEntryExclusion.DisplayedSize
    return null
  })

const latestSignalTrade = (snapshot: StrategyMarketSnapshot, symbol: string) =>
  snapshot.trades
    .filter((entry) => entry.symbol === symbol)
    .toSorted((a, b) => a.eventAt.localeCompare(b.eventAt))
    .at(-1)

const pricingAgeMs = (snapshot: StrategyMarketSnapshot, eventAt: string) =>
  Number(intradayAgeNanos(snapshot.manifest.observedAt, eventAt)) / 1_000_000

export const jevStalePricingSymbols = (snapshot: VerifiedStrategyMarketSnapshot) =>
  snapshot.manifest.symbols.filter((symbol) => {
    if (snapshot.manifest.candidateExclusions?.some((entry) => entry.symbol === symbol) === true) return false
    if (usesCompletedBarBenchmark(snapshot.manifest, symbol)) return false
    const quote = snapshot.latestQuotes[symbol]
    const trade = latestSignalTrade(snapshot, symbol)
    const pricingEvidence = usesWindowTradeEvidence(snapshot.manifest, symbol) ? [quote] : [quote, trade]
    return pricingEvidence.some(
      (entry) => entry !== undefined && pricingAgeMs(snapshot, entry.eventAt) > snapshot.manifest.maximumQuoteAgeMs,
    )
  })

const jevBarSignalFor = (snapshot: StrategyMarketSnapshot, symbol: string) =>
  Result.gen(function* () {
    const manifest = snapshot.manifest
    const rolling = manifest.streaming.features.find((entry) => entry.value.material.symbol === symbol)
    const bars = snapshot.bars
      .filter((bar) => bar.symbol === symbol)
      .toSorted((a, b) => a.eventAt.localeCompare(b.eventAt))
    if (!manifest.symbols.includes(symbol) || rolling === undefined || bars.length === 0)
      return yield* unavailable('Jev benchmark requires verified rolling features and completed bars')
    const technical = manifest.streaming.technical?.features.find((entry) => entry.value.material.symbol === symbol)
    const recordedTechnicalValues = isCryptoMarketFeature(rolling.value)
      ? rolling.value.material.technical
      : technical?.value.material.values
    const technicalValues =
      recordedTechnicalValues === undefined
        ? null
        : Object.fromEntries(
            Object.entries(recordedTechnicalValues).map(([name, scalar]) => [
              name
                .replace(/PriceMicros$/, 'PriceUsd')
                .replace('rsi14Micros', 'rsi14')
                .replace('realizedVolatility60ReturnsPpm', 'realizedVolatility60ReturnsRatio'),
              { status: scalar.status, value: scalar.value === null ? null : Number(scalar.value) / 1_000_000 },
            ]),
          )
    const first = bars[0]
    const last = bars.at(-1)
    if (first === undefined || last === undefined) return yield* unavailable('Jev rolling signal window is empty')
    if (Date.parse(last.eventAt) !== Date.parse(manifest.rangeEndAt) - 60_000)
      return yield* unavailable('Jev signals require the latest completed minute')
    const returnsBps = Object.fromEntries(
      [1, 5, 15, 30].map((minutes) => {
        const referenceAt = Date.parse(manifest.rangeEndAt) - minutes * 60_000
        const reference = bars.find((bar) => Date.parse(bar.eventAt) === referenceAt)
        return [String(minutes), reference === undefined ? null : (last.close / reference.open - 1) * 10_000]
      }),
    )
    const midpoint = Date.parse(manifest.rangeEndAt) - 15 * 60_000
    const earlyBars = bars.filter(
      (bar) => Date.parse(bar.eventAt) >= midpoint - 15 * 60_000 && Date.parse(bar.eventAt) < midpoint,
    )
    const recentBars = bars.filter((bar) => Date.parse(bar.eventAt) >= midpoint)
    const earlyVolume = earlyBars.reduce((total, bar) => total + bar.volume, 0)
    const recentVolume = recentBars.reduce((total, bar) => total + bar.volume, 0)
    const minuteReturns = bars.flatMap((bar, index) => {
      const previous = bars[index - 1]
      return previous !== undefined && Date.parse(bar.eventAt) - Date.parse(previous.eventAt) === 60_000
        ? [Math.log(bar.close / previous.close)]
        : []
    })
    const mean = minuteReturns.reduce((sum, value) => sum + value, 0) / minuteReturns.length
    const volatilityBps =
      minuteReturns.length === 0
        ? null
        : Math.sqrt(minuteReturns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / minuteReturns.length) * 10_000
    const values = isCryptoMarketFeature(rolling.value)
      ? {
          reference: first.open,
          high: Math.max(...bars.map((bar) => bar.high)),
          low: Math.min(...bars.map((bar) => bar.low)),
          volume: bars.reduce((total, bar) => total + bar.volume, 0),
        }
      : rollingValues(rolling.value)
    return {
      prices: {
        reference: yield* signalPriceMicros(values.reference, 'signal reference'),
        high: yield* signalPriceMicros(values.high, 'signal high'),
        low: yield* signalPriceMicros(values.low, 'signal low'),
      },
      close: yield* signalPriceMicros(last.close, 'signal close'),
      state: {
        symbol,
        bars1m: bars.map(({ open, high, low, close, volume, vwap, tradeCount }, index) => ({
          minuteBeforeWindowEnd:
            (Date.parse(manifest.rangeEndAt) - Date.parse(bars[index]?.eventAt ?? first.eventAt)) / 60_000,
          open,
          high,
          low,
          close,
          volume,
          vwap,
          tradeCount,
        })),
        priceWindow: {
          contextStartAt: manifest.rangeStartAt,
          contextEndAt: manifest.rangeEndAt,
          referenceAt: first.eventAt,
          observedBarCount: bars.length,
          expectedBarCount: (Date.parse(manifest.rangeEndAt) - Date.parse(manifest.rangeStartAt)) / 60_000,
          missingMinuteAt: missingMinuteBars(bars, manifest.rangeStartAt, manifest.rangeEndAt),
          referencePrice: values.reference,
          rangeHigh: values.high,
          rangeLow: values.low,
          totalVolume: values.volume,
        },
        returnsBps,
        minuteLogReturnVolatilityBps: volatilityBps,
        recent15mVolumeToPrior15m:
          earlyBars.length !== 15 || recentBars.length !== 15 || earlyVolume === 0 ? null : recentVolume / earlyVolume,
        technicalIndicators: technicalValues,
        technicalAvailability: recordedTechnicalValues === undefined ? 'UNAVAILABLE' : 'RECORDED',
      },
    }
  })

export const jevSignalFor = (snapshot: StrategyMarketSnapshot, symbol: string) =>
  Result.gen(function* () {
    const manifest = snapshot.manifest
    if (manifest.candidateExclusions?.some((entry) => entry.symbol === symbol) === true)
      return yield* unavailable('Jev signal subject is excluded or outside the verified snapshot')
    const base = yield* jevBarSignalFor(snapshot, symbol)
    const quote = snapshot.latestQuotes[symbol]
    const trade = latestSignalTrade(snapshot, symbol)
    if (quote === undefined || (trade === undefined && !usesOptionalTradeEvidence(manifest, symbol)))
      return yield* unavailable('Jev signals require the verified rolling window, quote and trade')
    const quoteAgeMs = pricingAgeMs(snapshot, quote.eventAt)
    const tradeAgeMs = trade === undefined ? null : pricingAgeMs(snapshot, trade.eventAt)
    const pricingAges = usesWindowTradeEvidence(manifest, symbol) ? [quoteAgeMs] : [quoteAgeMs, tradeAgeMs]
    if (
      (tradeAgeMs !== null && tradeAgeMs < 0) ||
      pricingAges.some((age) => age === null || age < 0 || age > manifest.maximumQuoteAgeMs)
    )
      return yield* unavailable('Jev signal pricing evidence is stale or future dated')
    return {
      prices: {
        ...base.prices,
        bid: yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN'),
        ask: yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP'),
        trade: trade === undefined ? null : yield* signalPriceMicros(trade.price, 'signal trade'),
      },
      state: {
        ...base.state,
        quote: {
          bid: quote.bidPrice,
          ask: quote.askPrice,
          bidSize: quote.bidSize,
          askSize: quote.askSize,
          ageMs: quoteAgeMs,
        },
        latestTrade: trade === undefined ? null : { price: trade.price, size: trade.size, ageMs: tradeAgeMs },
      },
    }
  })

export const jevBenchmarkSignalFor = (snapshot: StrategyMarketSnapshot, symbol: string) =>
  Result.gen(function* () {
    if (snapshot.manifest.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.CompletedBars) {
      const base = yield* jevBarSignalFor(snapshot, symbol)
      return {
        prices: { reference: base.prices.reference, bid: base.close, ask: base.close },
        state: {
          ...base.state,
          pricingBasis: 'COMPLETED_BAR_CLOSE' as const,
          latestCompletedClose: Number(base.close) / 1_000_000,
        },
      }
    }
    return yield* jevSignalFor(snapshot, symbol)
  })

export const commonMomentumPrices = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  benchmarkSymbol: string,
  candidate: Result.Result.Success<ReturnType<typeof jevSignalFor>>,
  benchmark: Result.Result.Success<ReturnType<typeof jevBenchmarkSignalFor>>,
) =>
  Result.gen(function* () {
    const candidateBars = snapshot.bars
      .filter((bar) => bar.symbol === symbol)
      .toSorted((a, b) => a.eventAt.localeCompare(b.eventAt))
    const benchmarkBars = snapshot.bars.filter((bar) => bar.symbol === benchmarkSymbol)
    const reference = candidateBars.find((bar) => benchmarkBars.some((entry) => entry.eventAt === bar.eventAt))
    const benchmarkReference = benchmarkBars.find((bar) => bar.eventAt === reference?.eventAt)
    if (reference === undefined || benchmarkReference === undefined)
      return yield* unavailable('Relative momentum requires a common actual observed minute')
    const completedBars = snapshot.manifest.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.CompletedBars
    const candidatePrices = {
      ...candidate.prices,
      reference: yield* signalPriceMicros(reference.open, 'signal reference'),
    }
    const benchmarkPrices = {
      ...benchmark.prices,
      reference: yield* signalPriceMicros(benchmarkReference.open, 'signal reference'),
    }
    if (!completedBars)
      return {
        referenceAt: reference.eventAt,
        comparisonAt: snapshot.manifest.observedAt,
        pricingBasis: 'CURRENT_QUOTES' as const,
        candidate: candidatePrices,
        benchmark: benchmarkPrices,
      }
    const latestMinute = Date.parse(snapshot.manifest.rangeEndAt) - 60_000
    const candidateClose = candidateBars.find((bar) => Date.parse(bar.eventAt) === latestMinute)
    const benchmarkClose = benchmarkBars.find((bar) => Date.parse(bar.eventAt) === latestMinute)
    if (candidateClose === undefined || benchmarkClose === undefined)
      return yield* unavailable('Relative momentum requires the same completed ending minute')
    const candidateClosingPrice = yield* signalPriceMicros(candidateClose.close, 'relative candidate close')
    const benchmarkClosingPrice = yield* signalPriceMicros(benchmarkClose.close, 'relative benchmark close')
    return {
      referenceAt: reference.eventAt,
      comparisonAt: snapshot.manifest.rangeEndAt,
      pricingBasis: 'COMPLETED_BAR_CLOSE' as const,
      candidate: {
        ...candidatePrices,
        bid: candidateClosingPrice,
        ask: candidateClosingPrice,
        trade: candidateClosingPrice,
      },
      benchmark: {
        ...benchmarkPrices,
        bid: benchmarkClosingPrice,
        ask: benchmarkClosingPrice,
      },
    }
  })

// Shared deterministic material preserves v38 reconstruction; each caller applies its own strict version decoder.
export const jevTradingSignalRequestMaterial = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  native: {
    readonly protocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type
    readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
    readonly portfolio: JevPortfolio
  },
  selectionPolicy: EntryAblationSelection | null,
) =>
  Result.gen(function* () {
    if (native.portfolio.purpose !== JevPurpose.Entry)
      return yield* unavailable(
        'Model inference is restricted to flat entry observations; held positions use their bound exit policy',
      )
    const candidate = yield* jevSignalFor(snapshot, symbol)
    const continuous = isContinuousMarket(snapshot.manifest.calendar)
    const session = continuous
      ? undefined
      : exchangeSessions(snapshot.manifest.calendar).find((entry) => entry.date === snapshot.manifest.sessionDate)
    if (!continuous && session === undefined)
      return yield* unavailable('Jev signal snapshot has no matching market session')
    const observed = Date.parse(snapshot.manifest.observedAt)
    const cryptoFeeTier =
      instrumentMarket(symbol) === MarketKind.Crypto
        ? effectiveCryptoFeeTier(
            native.portfolio.brokerState.account.cryptoFeeTier,
            native.portfolio.brokerState.account.observedAt,
            snapshot.manifest.observedAt,
          )
        : null
    const economics = yield* jevEntryEconomics({
      feeAt: snapshot.manifest.observedAt,
      cryptoFeeTier,
      protocol: native.protocol,
      symbol,
      bidMicros: candidate.prices.bid,
      askMicros: candidate.prices.ask,
      capitalMicros: native.portfolio.brokerState.account.equityMicros,
    })
    const webullContext = yield* webullEntryContext(snapshot, symbol)
    return {
      ...(selectionPolicy === null
        ? { schemaVersion: 'bayn.entry-inference-input.v8' }
        : { schemaVersion: 'bayn.entry-ablation-input.v1', selectionPolicy }),
      protocol: native.protocol,
      chartSource: {
        symbol,
        windowEndAt: snapshot.manifest.rangeEndAt,
        bars: candidate.state.bars1m.map(({ minuteBeforeWindowEnd, open, high, low, close, volume }) => ({
          minuteBeforeWindowEnd,
          open,
          high,
          low,
          close,
          volume,
        })),
      },
      funding: {
        bidMicros: candidate.prices.bid.toString(),
        askMicros: candidate.prices.ask.toString(),
        capitalMicros: native.portfolio.brokerState.account.equityMicros,
        cryptoFeeTier,
        ...((native.protocol.schemaVersion === 'bayn.jev.protocol.v41' ||
          native.protocol.schemaVersion === 'bayn.jev.protocol.v42' ||
          native.protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
          native.protocol.schemaVersion === 'bayn.jev.protocol.v44') &&
        equityClockSession(snapshot.manifest.observedAt) === 'regular' &&
        equityShortIsEligible(
          native.equityShortEligibility?.[symbol],
          native.portfolio.brokerState.account.accountId,
          symbol,
          snapshot.manifest.observedAt,
        )
          ? {
              accountId: native.portfolio.brokerState.account.accountId,
              equityShortEligibility: native.equityShortEligibility?.[symbol],
            }
          : {}),
      },
      numericalState: {
        schemaVersion: native.protocol.inputDefinition,
        webullContext,
        task: {
          positionPolicy: native.protocol.positionPolicy,
          horizonMinutes: native.protocol.horizonMinutes,
          decisionPurpose: native.portfolio.purpose,
          purpose:
            'Evaluate the supplied trading signals. No unreported outside facts or future observations are available.',
        },
        entryEconomics: economics,
        execution: {
          orderType: 'LIMIT',
          timeInForce: continuous ? 'IOC' : 'DAY',
          extendedHours: !continuous,
          sizingPolicy: native.protocol.entrySizingPolicy,
          maximumEntrySpreadBps: jevMarketForSymbol(symbol).maximumEntrySpreadBps,
          maximumEntryFeeBps: economics?.entryTakerFeeBps ?? jevMarketForSymbol(symbol).estimatedTakerFeeBps,
          maximumExitFeeBps: jevMarketForSymbol(symbol).estimatedTakerFeeBps,
          estimatedRoundTripFeesBps:
            (economics?.entryTakerFeeBps ?? jevMarketForSymbol(symbol).estimatedTakerFeeBps) +
            jevMarketForSymbol(symbol).estimatedTakerFeeBps,
        },
        units: {
          prices: 'USD per unit',
          volume: continuous ? 'base asset units on Alpaca crypto US' : 'shares on the IEX feed',
          quoteSize: 'raw provider size units; not consolidated liquidity',
          ...(usesOptionalTradeEvidence(snapshot.manifest, symbol)
            ? {
                latestTrade:
                  'last actual trade since lookback start; null when no actual trade was observed; ageMs is contextual, not an executable price',
              }
            : usesWindowTradeEvidence(snapshot.manifest, symbol)
              ? { latestTrade: 'last actual trade since lookback start; ageMs is contextual, not an executable price' }
              : {}),
          returns: 'basis points, 100 bps = 1 percent',
          technicalPrices: 'USD per unit',
          rsi14: 'RSI percentage points',
          realizedVolatility60ReturnsRatio: 'unannualized return ratio',
          rangeLocationPpm: '0 at rolling range low, 1000000 at rolling range high; bounded to this range',
        },
        session: {
          observedAt: snapshot.manifest.observedAt,
          completedBarWindowEndsAt: snapshot.manifest.rangeEndAt,
          completedBarWindowAgeMs: observed - Date.parse(snapshot.manifest.rangeEndAt),
          schedule: continuous ? 'CONTINUOUS' : 'SESSIONS',
          minutesSinceOpen: session === undefined ? null : (observed - Date.parse(session.openAt)) / 60_000,
          minutesUntilClose: session === undefined ? null : (Date.parse(session.closeAt) - observed) / 60_000,
          barIntervalMinutes: 1,
          feed: snapshot.manifest.feed,
          coverage: continuous ? 'Alpaca crypto US venue' : 'exchange-only; not the consolidated market',
        },
        candidate: candidate.state,
      },
    }
  })

const requestFromSnapshot = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  native: {
    readonly protocol: JevProtocol
    readonly portfolio: JevPortfolio
    readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
  },
  selectionPolicy: EntryAblationSelection | null,
) =>
  jevTradingSignalRequestMaterial(snapshot, symbol, native, selectionPolicy).pipe(
    Result.flatMap(prepareEntryInferenceInput),
  )

export const makeJevTradingSignalRequest = (input: unknown, symbol: string) =>
  reproduceJevCandidateObservation(input).pipe(
    Result.flatMap((observation) => requestFromSnapshot(observation.snapshot, symbol, observation, null)),
  )

export const reproduceJevRequestFromObservation = (request: JevEvaluationRequest, input: unknown) =>
  reproduceJevCandidateObservation(input).pipe(
    Result.flatMap((observation) => reproduceJevRequestFromVerifiedObservation(request, observation)),
  )

export const reproduceJevRequestFromVerifiedObservation = (
  request: JevEvaluationRequest,
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
) =>
  Result.gen(function* () {
    if (
      request.cycleId !== observation.cycleId ||
      request.authorityGenerationHash !== observation.authorityGenerationHash ||
      request.snapshotId !== observation.snapshot.manifest.snapshotId ||
      request.observedAt !== observation.observedAt ||
      !observation.protocol.candidateSymbols.includes(request.symbol)
    )
      return yield* unavailable('Jev request does not belong to its reproduced observation')
    const prepared = yield* requestFromSnapshot(
      observation.snapshot,
      request.symbol,
      observation,
      request.request.schemaVersion === 'bayn.entry-ablation-input.v1' ? request.request.selectionPolicy : null,
    )
    if (prepared.requestHash !== request.requestHash)
      return yield* unavailable('Jev request payload differs from the reproduced trading signals and questions')
    return prepared
  })

const batchFromObservation = (
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  expiresAt: string,
  planVersion: JevBatchPlanVersion,
) =>
  Result.gen(function* () {
    const { snapshot, protocol } = observation
    const manifest = snapshot.manifest
    if (Date.parse(expiresAt) !== Date.parse(observation.observedAt) + protocol.inferenceValidityMs)
      return yield* unavailable('Jev batch deadline must equal its source-controlled validity interval')
    if (manifest.candidateSymbols === undefined || manifest.candidateSymbols.length === 0)
      return yield* unavailable('Jev batch requires the complete recorded candidate universe')
    const candidates: PreparedJevBatchCandidate[] = []
    for (const symbol of manifest.candidateSymbols) {
      const excluded = manifest.candidateExclusions?.find((candidate) => candidate.symbol === symbol)
      if (excluded !== undefined) {
        const candidate = yield* Schema.decodeUnknownResult(
          JevCandidateExclusionSchema,
          strictParseOptions,
        )({
          ...excluded,
          status: JevCandidatePlanStatus.Excluded,
        })
        candidates.push(candidate)
        continue
      }
      const prepared = yield* requestFromSnapshot(
        snapshot,
        symbol,
        observation,
        planVersion === JevBatchPlanVersion.Ablation ? EntryAblationSelection.LowestModeledLoss : null,
      )
      if (observation.portfolio.purpose === JevPurpose.Entry) {
        const quote = snapshot.latestQuotes[symbol]
        if (quote !== undefined) {
          const entryExclusion = yield* jevEntryQuoteExclusion(quote)
          if (entryExclusion !== null) {
            candidates.push({
              symbol,
              status: JevCandidatePlanStatus.Excluded,
              reason: entryExclusion,
              message:
                entryExclusion === JevEntryExclusion.Spread
                  ? 'Verified entry quote exceeds the maximum spread'
                  : 'Verified entry quote has no two-sided displayed size',
            })
            continue
          }
        }
      }
      const request = yield* prepareJevEvaluationRequest(
        {
          schemaVersion: 'bayn.jev-evaluation-request.v3',
          cycleId: observation.cycleId,
          authorityGenerationHash: observation.authorityGenerationHash,
          snapshotId: manifest.snapshotId,
          symbol,
          observedAt: manifest.observedAt,
          expiresAt,
        },
        prepared,
      )
      candidates.push({ symbol, status: JevCandidatePlanStatus.Requested, request })
    }
    return yield* prepareJevBatchPlan(
      {
        schemaVersion: planVersion,
        cycleId: observation.cycleId,
        authorityGenerationHash: observation.authorityGenerationHash,
        observationHash: observation.contentHash,
        protocolHash: yield* canonicalHashV1Result(protocol).pipe(
          Result.mapError((cause) => new JevContractError({ message: 'Jev source protocol cannot be hashed', cause })),
        ),
        snapshotId: manifest.snapshotId,
        observedAt: manifest.observedAt,
        expiresAt,
      },
      candidates,
    )
  })

export const makeJevTradingSignalBatch = (input: {
  readonly observation: unknown
  readonly expiresAt: string
  readonly planVersion: JevBatchPlanVersion
}) =>
  reproduceJevCandidateObservation(input.observation).pipe(
    Result.flatMap((observation) => batchFromObservation(observation, input.expiresAt, input.planVersion)),
    Result.map(({ plan }) => plan),
  )

const PreparedBatchTypeId: unique symbol = Symbol('PreparedJevBatch')

export interface PreparedJevBatch {
  readonly [PreparedBatchTypeId]: true
  readonly plan: JevBatchPlan
  readonly preparedPlan: PreparedJevBatchPlan
  readonly source: OwnedJevObservation
}

// Admission authenticates the original frozen object, including its plan and source pairing.
const preparedBatches = new WeakSet<PreparedJevBatch>()

export const isPreparedJevBatch = (batch: PreparedJevBatch) => preparedBatches.has(batch)

export const prepareJevTradingSignalBatch = (
  source: OwnedJevObservation,
  expiresAt: string,
  planVersion: JevBatchPlanVersion,
) =>
  Result.gen(function* () {
    if (!isOwnedJevObservation(source)) return yield* unavailable('Jev batch requires an independently verified source')
    const preparedPlan = yield* batchFromObservation(source.verified, expiresAt, planVersion)
    const batch = Object.freeze({
      [PreparedBatchTypeId]: true,
      plan: preparedPlan.plan,
      preparedPlan,
      source,
    } satisfies PreparedJevBatch)
    preparedBatches.add(batch)
    return batch
  })

export const reproduceJevTradingSignalBatchEvidence = (inputObservation: unknown, input: unknown) =>
  Result.gen(function* () {
    const { batchId, ...material } = yield* Schema.decodeUnknownResult(JevBatchPlanSchema, strictParseOptions)(input)
    if ((yield* canonicalHashV1Result(material)) !== batchId)
      return yield* unavailable('Stored Jev batch identity differs')
    // The matching rebuilt plan verifies the supplied requests through the original observation.
    const observation = yield* reproduceJevCandidateObservation(inputObservation)
    const preparedPlan = yield* batchFromObservation(observation, material.expiresAt, material.schemaVersion)
    if (preparedPlan.plan.batchId !== batchId)
      return yield* unavailable('Jev batch requests or candidate universe differ from the reproduced source')
    return { observation, plan: preparedPlan.plan, preparedPlan }
  })

export const reproduceJevTradingSignalBatch = (observation: unknown, input: unknown) =>
  reproduceJevTradingSignalBatchEvidence(observation, input).pipe(Result.map(({ plan }) => plan))
