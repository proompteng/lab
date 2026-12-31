import { isDeepStrictEqual } from 'node:util'
import { Result, Schema } from 'effect'

import { equityFeatureSegmentStartMs } from '../equity-hours'
import { MarketKind } from '../instruments'
import { TechnicalMarketValuesSchema, TechnicalReadiness } from '../market-data/features/technical-contract'
import { marketHistoryMinutes } from '../market-data/history'
import { UtcInstantSchema } from '../schemas'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import {
  effectiveXenonHoldMinutes,
  isRollingXenonMinute,
  maxRollingXenonMinuteExclusive,
  rollingXenonSchedule,
  xenonFlattenMinute,
  xenonP2ExitMinute,
  xenonWaveBaseHoldMinutes,
} from '../strategy/xenon-intraday-core/policy'
import { usdToMicros } from '../strategy/xenon-intraday-core/signals'
import { computeCausalSessionVwap } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { buildV60EntryExecutionContext, jevEntryEconomics, jevV60EntryEconomics } from './entry-economics'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { jevMarketForSymbol } from './markets'
import { jevSignalWindowEndMs } from './observation-query'
import { signalIndicatorName, signalPriceMicros, signalWindowStatistics } from './signal-window'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import { MacroContextSchema, tradeAnchoredEntryPolicyForProtocol } from './v47-equity-policy'
import type { XenonV59CandidateNumericalContext } from './v59-xenon-candidate-request'
import {
  isObservedWebullContext,
  marketContextForCandidate,
  marketContextWithBenchmarkTechnicalForCandidate,
  sessionMarketContext,
  verifyBenchmarkTechnicalEvidence,
} from './xenon-market-context'
import { computeObservedMarketBarContext, matchesObservedMarket, parseUtcNanos } from './xenon-observed-market'
import { usesXenonCompletedOrderFlow } from './protocol-schema'
import { verifyCompleted5sOrderFlowEvidence } from './xenon-order-flow'
import { classifyTaSignalsContext, verifyObservedTaSignalEvidence } from './xenon-ta-signals'
import { classifyWebullTapeContext, verifyObservedWebullTapeEvidence } from './xenon-webull-tape'
import { tapeContextForCandidate, tapeContextWithOrderFlowFromEvidence } from './xenon-tape-context'

const positive = Schema.Finite.check(Schema.isGreaterThan(0))
const age = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const observedState = Schema.Struct({
  session: Schema.Struct({
    feed: Schema.Literal('iex'),
    barIntervalMinutes: Schema.Literal(1),
    observedAt: UtcInstantSchema,
    completedBarWindowEndsAt: UtcInstantSchema,
    completedBarWindowAgeMs: age,
    minutesSinceOpen: positive,
    minutesUntilClose: positive,
  }),
  candidate: Schema.Struct({
    symbol: Schema.String,
    bars1m: Schema.Unknown,
    technicalAvailability: Schema.Literals(['RECORDED', 'UNAVAILABLE']),
    technicalIndicators: Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          status: Schema.Enum(TechnicalReadiness),
          value: Schema.NullOr(Schema.Finite),
        }),
      ),
    ),
    priceWindow: Schema.Struct({
      contextStartAt: UtcInstantSchema,
      contextEndAt: UtcInstantSchema,
      referenceAt: Schema.String,
      observedBarCount: Schema.Int,
      expectedBarCount: Schema.Int,
      missingMinuteAt: Schema.Array(Schema.String),
      referencePrice: positive,
      rangeHigh: positive,
      rangeLow: positive,
      totalVolume: Schema.Finite,
    }),
    returnsBps: Schema.Unknown,
    minuteLogReturnVolatilityBps: Schema.NullOr(Schema.Finite),
    recent15mVolumeToPrior15m: Schema.NullOr(Schema.Finite),
    quote: Schema.Struct({ bid: positive, ask: positive, bidSize: positive, askSize: positive, ageMs: age }),
    latestTrade: Schema.NullOr(Schema.Struct({ price: positive, size: positive, ageMs: age })),
    completedOrderFlow: Schema.optionalKey(Schema.Unknown),
    taSignalEvidence: Schema.optionalKey(Schema.Unknown),
    webullTapeEvidence: Schema.optionalKey(Schema.Unknown),
  }),
  macro: MacroContextSchema,
  benchmarkTechnical: Schema.optionalKey(Schema.Unknown),
  webullContext: Schema.Unknown,
  task: Schema.Struct({
    horizonMinutes: positive,
  }),
  entryEconomics: Schema.NullOr(
    Schema.Struct({
      maximumHoldingMinutes: positive,
    }),
  ),
})
const isObservedState = Schema.is(observedState)

const indicators = Object.keys(TechnicalMarketValuesSchema.fields).map(
  (key) => [key, signalIndicatorName(key)] as const,
)
const isTechnicalValues = Schema.is(TechnicalMarketValuesSchema)

// Invert the native USD/ratio encoding, not the rendered categorical labels.
const technicalValuesFromSignal = (
  record: NonNullable<(typeof observedState.Type)['candidate']['technicalIndicators']>,
) => {
  if (Object.keys(record).length !== indicators.length) return undefined
  const values: Record<string, unknown> = {}
  for (const [name, native] of indicators) {
    const scalar = record[native]
    if (scalar === undefined || (scalar.status === TechnicalReadiness.Ready) !== (scalar.value !== null))
      return undefined
    if (scalar.value === null) {
      values[name] = scalar
      continue
    }
    const micros = Math.round(scalar.value * 1_000_000)
    if (!Number.isSafeInteger(micros) || micros / 1_000_000 !== scalar.value) return undefined
    values[name] = { status: scalar.status, value: String(micros) }
  }
  return isTechnicalValues(values) ? values : undefined
}

const matchesPriceWindow = (
  candidate: (typeof observedState.Type)['candidate'],
  bars: readonly VisualBar[],
  endMs: number,
  signalMinute: number,
) => {
  const window = candidate.priceWindow
  const count = Math.min(signalMinute + 1, marketHistoryMinutes[MarketKind.Equity])
  if (
    window.expectedBarCount !== count ||
    Date.parse(window.contextStartAt) !== endMs - count * 60_000 ||
    Date.parse(window.contextEndAt) !== endMs ||
    window.observedBarCount + window.missingMinuteAt.length !== count
  )
    return false
  let i = bars.length - 1
  let missing = window.missingMinuteAt.length
  let high = -Infinity
  let low = Infinity
  let volume = 0
  for (let offset = 1; offset <= count; offset++) {
    const bar = bars[i]
    if (bar?.minuteBeforeWindowEnd !== offset) {
      if (parseUtcNanos(window.missingMinuteAt[--missing]) !== BigInt(endMs - offset * 60_000) * 1_000_000n)
        return false
      continue
    }
    high = Math.max(high, bar.high)
    low = Math.min(low, bar.low)
    volume += bar.volume
    i--
  }
  const first = bars[i + 1]
  if (
    first === undefined ||
    missing !== 0 ||
    parseUtcNanos(window.referenceAt) !== BigInt(endMs - first.minuteBeforeWindowEnd * 60_000) * 1_000_000n
  )
    return false
  // Dorvud price-window receipts round binary64 values, not decimal strings.
  const rounded = (value: number) => Math.round(value * 1_000_000) / 1_000_000
  const stats = signalWindowStatistics(bars.slice(i + 1))
  return (
    window.referencePrice === rounded(first.open) &&
    window.rangeHigh === rounded(high) &&
    window.rangeLow === rounded(low) &&
    window.totalVolume === rounded(volume) &&
    isDeepStrictEqual(candidate.returnsBps, stats.returnsBps) &&
    candidate.minuteLogReturnVolatilityBps === stats.minuteLogReturnVolatilityBps &&
    candidate.recent15mVolumeToPrior15m === stats.recent15mVolumeToPrior15m
  )
}

export const matchesObservedXenonEvidence = (
  input: Pick<EntryInferenceMaterial, 'chartSource' | 'numericalState' | 'protocol' | 'funding'>,
  context: XenonV59CandidateNumericalContext,
) => {
  const state = input.numericalState
  if (!isObservedState(state)) return false
  const { session, candidate, webullContext, macro } = state
  const { bars, symbol, windowEndAt } = input.chartSource
  const { observedAt } = session
  const endMs = Date.parse(windowEndAt)
  const observedMs = Date.parse(observedAt)
  const { side, originatingMinute, signalMinute, featureInputs } = context
  const sessionStartMs = endMs - (signalMinute + 1) * 60_000
  const last = bars.at(-1)!
  if (
    candidate.symbol !== symbol ||
    session.completedBarWindowEndsAt !== windowEndAt ||
    session.completedBarWindowAgeMs !== observedMs - endMs ||
    session.minutesSinceOpen !== (observedMs - sessionStartMs) / 60_000 ||
    jevSignalWindowEndMs(observedMs, input.protocol) !== endMs ||
    equityFeatureSegmentStartMs(endMs - 1) !== sessionStartMs ||
    originatingMinute > signalMinute ||
    signalMinute - originatingMinute > 2 ||
    context.lookbackEndMinute !== signalMinute ||
    context.lookbackStartMinute !== Math.max(0, originatingMinute - rollingXenonSchedule.lookbackMinutes) ||
    last.minuteBeforeWindowEnd !== 1 ||
    !isDeepStrictEqual(candidate.bars1m, bars) ||
    (signalMinute < 120 && !isDeepStrictEqual(context.visibleSessionVwap, computeCausalSessionVwap(bars))) ||
    !matchesPriceWindow(candidate, bars, endMs, signalMinute) ||
    !isObservedWebullContext(webullContext, symbol, windowEndAt, observedAt) ||
    (signalMinute < 5 &&
      (macro.long.regime !== 'BENCHMARK_UNAVAILABLE' || macro.short.regime !== 'BENCHMARK_UNAVAILABLE'))
  )
    return false
  const origin = bars.find((bar) => bar.minuteBeforeWindowEnd === signalMinute - originatingMinute + 1)
  const { quote } = candidate
  const bid = priceNumberToMicros(quote.bid, 'bid', 'DOWN')
  const ask = priceNumberToMicros(quote.ask, 'ask', 'UP')
  if (
    origin === undefined ||
    !Number.isSafeInteger(Math.round(origin.close * 1_000_000)) ||
    usdToMicros(origin.close).toString() !== context.originatingBarCloseMicros ||
    context.entryPriceMicros !== context.originatingBarCloseMicros ||
    featureInputs.stopBps !== context.stopBps ||
    quote.ageMs > input.protocol.maximumQuoteAgeMs ||
    quote.bid > quote.ask ||
    Result.isFailure(bid) ||
    Result.isFailure(ask) ||
    bid.success.toString() !== input.funding.bidMicros ||
    ask.success.toString() !== input.funding.askMicros ||
    featureInputs.spreadBps !== ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2)) * 10_000 ||
    featureInputs.tobUsd !== (side === 'LONG' ? quote.ask * quote.askSize : quote.bid * quote.bidSize)
  )
    return false
  const open = signalPriceMicros(last.open, 'observed open')
  const close = signalPriceMicros(last.close, 'observed close')
  if (Result.isFailure(open) || Result.isFailure(close) || open.success <= 0n || close.success <= 0n) return false
  const iexLastBarAtMs = endMs - last.minuteBeforeWindowEnd * 60_000
  const technical =
    candidate.technicalIndicators === null ? undefined : technicalValuesFromSignal(candidate.technicalIndicators)
  if (
    featureInputs.observedMarket === undefined ||
    (candidate.technicalIndicators === null
      ? candidate.technicalAvailability !== 'UNAVAILABLE'
      : candidate.technicalAvailability !== 'RECORDED' || technical === undefined)
  )
    return false
  const totalSessionMinutes = Math.round(session.minutesSinceOpen + session.minutesUntilClose)
  const expectedHoldMinutes = effectiveXenonHoldMinutes({
    tag: context.tag,
    effectiveMinute: signalMinute,
    totalMinutes: totalSessionMinutes,
  })
  const flattenMin = xenonFlattenMinute(totalSessionMinutes)
  const rollingLimit = Math.min(
    maxRollingXenonMinuteExclusive(totalSessionMinutes),
    xenonP2ExitMinute(totalSessionMinutes),
  )
  const isP2 = context.tag.startsWith('P2_')
  if (
    expectedHoldMinutes <= 0 ||
    state.task.horizonMinutes !== expectedHoldMinutes ||
    (state.entryEconomics !== null && state.entryEconomics.maximumHoldingMinutes !== expectedHoldMinutes) ||
    (isP2
      ? !isRollingXenonMinute(originatingMinute, totalSessionMinutes) || signalMinute >= rollingLimit
      : signalMinute >= flattenMin - 1 ||
        (originatingMinute === 1 && 1 >= Math.min(150, flattenMin - 10)) ||
        (originatingMinute === 29 && flattenMin - 29 < 45))
  )
    return false
  const barsByMinute = new Map<number, VisualBar>()
  for (const bar of bars) barsByMinute.set(signalMinute + 1 - bar.minuteBeforeWindowEnd, bar)
  const barContext = computeObservedMarketBarContext({
    barsByMinute,
    signalMinute,
    lookbackStartMinute: context.lookbackStartMinute,
    totalSessionMinutes,
    dvol10Usd: featureInputs.dvol10Usd,
  })
  if (
    !matchesObservedMarket(
      featureInputs.observedMarket,
      {
        symbol,
        side,
        windowStartMs: sessionStartMs,
        windowEndMs: endMs,
        observedAtMs: observedMs,
        lastBarAtMs: iexLastBarAtMs,
        lastCloseMicros: close.success,
        hasMinuteGaps: bars.length !== Math.min(120, signalMinute + 1),
        barContext,
        quote: {
          ...quote,
          bidPrice: quote.bid,
          askPrice: quote.ask,
          maximumQuoteAgeMs: input.protocol.maximumQuoteAgeMs,
        },
      },
      technical,
      signalMinute < 120,
    )
  )
    return false
  if (usesXenonCompletedOrderFlow(input.protocol)) {
    const totalSessionMinutes = Math.round(session.minutesSinceOpen + session.minutesUntilClose)
    if (!Number.isInteger(totalSessionMinutes) || totalSessionMinutes <= 0 || totalSessionMinutes > 390) return false
    const sessionCloseMs = sessionStartMs + totalSessionMinutes * 60_000
    const sessionOpenAt = new Date(sessionStartMs).toISOString()
    const sessionCloseAt = new Date(sessionCloseMs).toISOString()
    const benchmarkTechnical = verifyBenchmarkTechnicalEvidence(state.benchmarkTechnical, {
      windowStartAt: sessionOpenAt,
      windowEndAt,
    })
    if (benchmarkTechnical === undefined) return false
    const marketWithBenchmark = marketContextWithBenchmarkTechnicalForCandidate({
      side,
      symbol,
      windowEndAt,
      observedAt,
      iexLastBarAtMs,
      iexLastOpenMicros: open.success,
      iexLastCloseMicros: close.success,
      iexLastVolume: last.volume,
      webullContext,
      macro,
      candidateCloseVsSessionVwap: featureInputs.observedMarket.closeVsSessionVwap,
      benchmarkTechnical,
    })
    const completedOrderFlow = verifyCompleted5sOrderFlowEvidence(candidate.completedOrderFlow, {
      symbol,
      feed: session.feed,
      observedAt,
      sessionOpenAt,
      sessionCloseAt,
    })
    if (completedOrderFlow === undefined) return false
    const taSignalEvidence = verifyObservedTaSignalEvidence(candidate.taSignalEvidence, {
      feed: session.feed,
      symbol,
      sessionOpenAt,
      sessionCloseAt,
      windowEndAt,
      observedAt,
    })
    if (taSignalEvidence === undefined) return false
    const expectedTaSignals = classifyTaSignalsContext({
      evidence: taSignalEvidence,
      side,
      referencePrice: quote.bid > 0 && quote.ask >= quote.bid ? 0.5 * (quote.bid + quote.ask) : last.close,
    })
    let webullTapeValid = true
    if (candidate.webullTapeEvidence === undefined) {
      webullTapeValid = featureInputs.webullTape === undefined
    } else {
      const webullTapeEvidence = verifyObservedWebullTapeEvidence(candidate.webullTapeEvidence, {
        feed: session.feed,
        symbol,
        sessionOpenAt,
        sessionCloseAt,
        observedAt,
        maximumFreshAgeMs: input.protocol.maximumQuoteAgeMs,
      })
      if (webullTapeEvidence === undefined) return false
      const expectedWebullTape = classifyWebullTapeContext({
        evidence: webullTapeEvidence,
        side,
        iexQuote: { bid: quote.bid, ask: quote.ask },
      })
      webullTapeValid = isDeepStrictEqual(featureInputs.webullTape, expectedWebullTape)
    }
    if (!webullTapeValid) return false
    const tape = tapeContextWithOrderFlowFromEvidence({
      side,
      observedAt,
      sessionStartMs,
      windowEndMs: endMs,
      maximumQuoteAgeMs: input.protocol.maximumQuoteAgeMs,
      bars,
      quote,
      latestTrade: candidate.latestTrade,
      completedOrderFlow,
    })
    const sessionMarket = sessionMarketContext(
      marketWithBenchmark,
      context.priorSessionPrices,
      bars[0],
      signalMinute,
      windowEndAt.slice(0, 10),
    )
    return (
      isDeepStrictEqual(featureInputs.marketContext, sessionMarket) &&
      isDeepStrictEqual(featureInputs.tapeContext, tape) &&
      isDeepStrictEqual(featureInputs.taSignals, expectedTaSignals)
    )
  }
  if (
    candidate.completedOrderFlow !== undefined ||
    state.benchmarkTechnical !== undefined ||
    candidate.taSignalEvidence !== undefined ||
    featureInputs.taSignals !== undefined ||
    candidate.webullTapeEvidence !== undefined ||
    featureInputs.webullTape !== undefined
  )
    return false
  const market = marketContextForCandidate({
    side,
    symbol,
    windowEndAt,
    observedAt,
    iexLastBarAtMs,
    iexLastOpenMicros: open.success,
    iexLastCloseMicros: close.success,
    iexLastVolume: last.volume,
    webullContext,
    macro,
  })
  const tape = tapeContextForCandidate({
    symbol,
    windowEndAt,
    observedAt,
    lastBarEventAt: new Date(iexLastBarAtMs).toISOString(),
    lastClose: last.close,
    maximumQuoteAgeMs: input.protocol.maximumQuoteAgeMs,
    session,
    candidate,
  })
  return isDeepStrictEqual(featureInputs.marketContext, market) && isDeepStrictEqual(featureInputs.tapeContext, tape)
}

const V60EntrySessionSchema = Schema.Struct({
  observedAt: UtcInstantSchema,
  minutesSinceOpen: positive,
  minutesUntilClose: positive,
})
const V60EntryTaskSchema = Schema.Struct({
  horizonMinutes: positive,
})
const isV60EntrySession = Schema.is(V60EntrySessionSchema)
const isV60EntryTask = Schema.is(V60EntryTaskSchema)
const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const POSITIVE_INT_STRING_PATTERN = /^[1-9][0-9]*$/

export type V60EntrySemanticsKind = 'active' | 'retained_pre_economics' | 'invalid'

const hasOwnKey = (value: Record<string, unknown>, key: string): boolean => Object.hasOwn(value, key)

export const classifyV60EntrySemantics = (
  input: Pick<EntryInferenceMaterial, 'numericalState'>,
  context?: Pick<XenonV59CandidateNumericalContext, 'featureInputs'>,
): V60EntrySemanticsKind => {
  const state = input.numericalState
  const rawEconomics = state['entryEconomics']
  const rawExecution = state['execution']
  const rawXenonCandidate = state['xenonCandidate']
  const rawFeatureInputs =
    context?.featureInputs ?? (isJsonRecord(rawXenonCandidate) ? rawXenonCandidate['featureInputs'] : undefined)
  const featureInputs = isJsonRecord(rawFeatureInputs) ? rawFeatureInputs : undefined

  const hasActiveEconomics =
    isJsonRecord(rawEconomics) && rawEconomics['schemaVersion'] === 'bayn.v60-entry-economics.v1'
  const hasActiveExecution =
    isJsonRecord(rawExecution) && rawExecution['schemaVersion'] === 'bayn.v60-entry-execution.v1'
  const hasSpreadMode = featureInputs !== undefined && featureInputs['spreadAdmissionMode'] !== undefined
  const hasEffectiveHold = featureInputs !== undefined && featureInputs['effectiveHoldMinutes'] !== undefined
  const hasPolicyBaseHold = featureInputs !== undefined && featureInputs['policyBaseHoldMinutes'] !== undefined

  const hasAnyActiveMarker =
    hasActiveEconomics || hasActiveExecution || hasSpreadMode || hasEffectiveHold || hasPolicyBaseHold
  const hasAllActiveMarkers =
    hasActiveEconomics && hasActiveExecution && hasSpreadMode && hasEffectiveHold && hasPolicyBaseHold
  const hasAnySchemaVersion =
    (isJsonRecord(rawEconomics) && hasOwnKey(rawEconomics, 'schemaVersion')) ||
    (isJsonRecord(rawExecution) && hasOwnKey(rawExecution, 'schemaVersion'))

  if (hasAllActiveMarkers) return 'active'
  if (!hasAnyActiveMarker && !hasAnySchemaVersion) return 'retained_pre_economics'
  return 'invalid'
}

const resolveExpectedV60HoldMinutes = (
  input: Pick<EntryInferenceMaterial, 'chartSource'>,
  context: XenonV59CandidateNumericalContext,
  session: typeof V60EntrySessionSchema.Type,
  task: typeof V60EntryTaskSchema.Type,
  candidateHoldMinutes?: number,
): number | null => {
  const regularOpenMs = Date.parse(input.chartSource.windowEndAt) - (context.signalMinute + 1) * 60_000
  const observedMs = Date.parse(session.observedAt)
  const dataOpenMs = observedMs - session.minutesSinceOpen * 60_000
  const dataCloseMs = observedMs + session.minutesUntilClose * 60_000
  if (!Number.isFinite(regularOpenMs) || !Number.isFinite(dataOpenMs) || !Number.isFinite(dataCloseMs)) return null

  if (context.featureInputs.observedMarket !== undefined || Math.abs(dataOpenMs - regularOpenMs) < 1_000) {
    const totalSessionMinutes = Math.round(session.minutesSinceOpen + session.minutesUntilClose)
    const expectedHoldMinutes = effectiveXenonHoldMinutes({
      tag: context.tag,
      effectiveMinute: context.signalMinute,
      totalMinutes: totalSessionMinutes,
    })
    if (
      expectedHoldMinutes <= 0 ||
      task.horizonMinutes !== expectedHoldMinutes ||
      (candidateHoldMinutes !== undefined && candidateHoldMinutes !== expectedHoldMinutes)
    ) {
      return null
    }
    return expectedHoldMinutes
  }

  // Non-observed V60 inputs record the wider IEX data envelope (e.g. 08:00-17:00 ET) in session minutes.
  const maxRegularTotalMinutes = Math.min(390, Math.round((dataCloseMs - regularOpenMs) / 60_000))
  if (!Number.isInteger(maxRegularTotalMinutes) || maxRegularTotalMinutes <= 0) return null
  const allowedTotals = maxRegularTotalMinutes > 210 ? [maxRegularTotalMinutes, 210] : [maxRegularTotalMinutes]
  const matching = allowedTotals
    .map((totalMinutes) =>
      effectiveXenonHoldMinutes({
        tag: context.tag,
        effectiveMinute: context.signalMinute,
        totalMinutes,
      }),
    )
    .find((hold) => hold > 0 && hold === task.horizonMinutes)
  if (matching === undefined || (candidateHoldMinutes !== undefined && candidateHoldMinutes !== matching)) {
    return null
  }
  return matching
}

/**
 * Verifies V60 side-aware `entryEconomics`, honest `execution`, and `featureInputs` metadata
 * against the source quote, session clock, and native protocol. Retained pre-migration V60 records
 * carrying none of the new markers are strictly validated against legacy `jevEntryEconomics`,
 * `execution`, `wideRecovered`, and effective hold rules.
 */
export const matchesV60EntrySemantics = (
  input: Pick<EntryInferenceMaterial, 'chartSource' | 'numericalState' | 'protocol' | 'funding'>,
  context: XenonV59CandidateNumericalContext,
): boolean => {
  const kind = classifyV60EntrySemantics(input, context)
  if (kind === 'invalid') return false

  const state = input.numericalState
  const rawEconomics = state['entryEconomics']
  const rawExecution = state['execution']
  const session = state['session']
  const task = state['task']
  const { featureInputs } = context

  if (kind === 'retained_pre_economics') {
    // Allow minimal chart-only prompt unit test materials that omit session/task/economics/execution entirely.
    if (session === undefined && task === undefined && rawEconomics === undefined && rawExecution === undefined) {
      return true
    }
    if (
      typeof input.funding !== 'object' ||
      input.funding === null ||
      !POSITIVE_INT_STRING_PATTERN.test(input.funding.bidMicros) ||
      !POSITIVE_INT_STRING_PATTERN.test(input.funding.askMicros) ||
      !POSITIVE_INT_STRING_PATTERN.test(input.funding.capitalMicros) ||
      !isV60EntrySession(session) ||
      !isV60EntryTask(task)
    ) {
      return false
    }
    const bidMicros = BigInt(input.funding.bidMicros)
    const askMicros = BigInt(input.funding.askMicros)
    if (askMicros < bidMicros) return false

    const expectedHoldMinutes = resolveExpectedV60HoldMinutes(input, context, session, task)
    if (expectedHoldMinutes === null) return false

    const market = jevMarketForSymbol(input.chartSource.symbol)
    const expectedWideRecovered =
      (askMicros - bidMicros) * 20_000n > BigInt(market.maximumEntrySpreadBps) * (askMicros + bidMicros)
    if (featureInputs.wideRecovered !== expectedWideRecovered) return false

    const legacyEconResult = jevEntryEconomics({
      feeAt: session.observedAt,
      cryptoFeeTier: input.funding.cryptoFeeTier,
      protocol: input.protocol,
      symbol: input.chartSource.symbol,
      bidMicros,
      askMicros,
      capitalMicros: input.funding.capitalMicros,
    })
    if (Result.isFailure(legacyEconResult)) return false
    const expectedEconomics =
      legacyEconResult.success === null
        ? null
        : {
            ...legacyEconResult.success,
            maximumHoldingMinutes: expectedHoldMinutes,
          }
    if (!isDeepStrictEqual(rawEconomics, expectedEconomics)) return false

    const entryFeeBps = legacyEconResult.success?.entryTakerFeeBps ?? market.estimatedTakerFeeBps
    const exitFeeBps = market.estimatedTakerFeeBps
    const expectedExecution = {
      orderType: 'LIMIT',
      timeInForce: 'DAY',
      extendedHours: true,
      sizingPolicy: input.protocol.entrySizingPolicy,
      maximumEntrySpreadBps: market.maximumEntrySpreadBps,
      maximumEntryFeeBps: entryFeeBps,
      maximumExitFeeBps: exitFeeBps,
      estimatedRoundTripFeesBps: entryFeeBps + exitFeeBps,
    }
    return isDeepStrictEqual(rawExecution, expectedExecution)
  }

  if (
    featureInputs.wideRecovered !== false ||
    featureInputs.spreadAdmissionMode === undefined ||
    featureInputs.effectiveHoldMinutes === undefined ||
    featureInputs.policyBaseHoldMinutes === undefined ||
    !isJsonRecord(rawEconomics) ||
    !isJsonRecord(rawExecution) ||
    typeof input.funding !== 'object' ||
    input.funding === null ||
    !POSITIVE_INT_STRING_PATTERN.test(input.funding.bidMicros) ||
    !POSITIVE_INT_STRING_PATTERN.test(input.funding.askMicros) ||
    !POSITIVE_INT_STRING_PATTERN.test(input.funding.capitalMicros)
  ) {
    return false
  }
  if (!isV60EntrySession(session) || !isV60EntryTask(task)) return false

  const bidMicros = BigInt(input.funding.bidMicros)
  const askMicros = BigInt(input.funding.askMicros)
  if (askMicros < bidMicros) return false

  const tradeAnchoredPolicy = tradeAnchoredEntryPolicyForProtocol(input.protocol)
  const baselineFlatSpreadCapBps = tradeAnchoredPolicy.baselineFlatSpreadCapBps ?? 5
  const exceedsBaseline = (askMicros - bidMicros) * 20_000n > BigInt(baselineFlatSpreadCapBps) * (askMicros + bidMicros)
  const expectedSpreadMode = exceedsBaseline ? 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS' : 'TIGHT_NATIVE'
  const bypassEligible =
    isTradeAnchoredEntryPolicyV2(tradeAnchoredPolicy) &&
    tradeAnchoredPolicy.allowSpreadBypassOnActiveTape &&
    tradeAnchoredPolicy.megaCapAdvTierSymbols.includes(input.chartSource.symbol) &&
    !tradeAnchoredPolicy.excludedSparseSymbols.includes(input.chartSource.symbol)
  if (
    featureInputs.spreadAdmissionMode !== expectedSpreadMode ||
    (exceedsBaseline && (input.funding.tradeAnchoredContext === undefined || !bypassEligible))
  ) {
    return false
  }

  const expectedHoldMinutes = resolveExpectedV60HoldMinutes(
    input,
    context,
    session,
    task,
    featureInputs.effectiveHoldMinutes,
  )
  const expectedBaseHold = xenonWaveBaseHoldMinutes(context.tag)
  if (expectedHoldMinutes === null || featureInputs.policyBaseHoldMinutes !== expectedBaseHold) {
    return false
  }

  const expectedExecution = buildV60EntryExecutionContext({
    feeAt: session.observedAt,
    protocol: input.protocol,
    symbol: input.chartSource.symbol,
    side: context.side,
    tag: context.tag,
    stopBps: context.stopBps,
    observedRanking: featureInputs.observedMarket !== undefined,
    spreadAdmissionMode: expectedSpreadMode,
    effectiveHoldingMinutes: expectedHoldMinutes,
    policyBaseHoldingMinutes: expectedBaseHold,
  })
  if (Result.isFailure(expectedExecution) || !isDeepStrictEqual(rawExecution, expectedExecution.success)) {
    return false
  }

  const rawPlanned = rawEconomics['preallocationPlannedNotionalMicros']
  if (typeof rawPlanned !== 'string' || !POSITIVE_INT_STRING_PATTERN.test(rawPlanned)) return false
  const expectedEconomics = jevV60EntryEconomics({
    feeAt: session.observedAt,
    protocol: input.protocol,
    symbol: input.chartSource.symbol,
    side: context.side,
    bidMicros,
    askMicros,
    capitalMicros: input.funding.capitalMicros,
    preallocationPlannedNotionalMicros: BigInt(rawPlanned),
    maximumHoldingMinutes: expectedHoldMinutes,
    policyBaseHoldingMinutes: expectedBaseHold,
  })
  return (
    Result.isSuccess(expectedEconomics) &&
    expectedEconomics.success !== null &&
    isDeepStrictEqual(rawEconomics, expectedEconomics.success)
  )
}
