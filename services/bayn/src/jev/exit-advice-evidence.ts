import { Result, Schema } from 'effect'

import { TechnicalReadiness } from '../market-data/features/technical-contract'
import type { IntradayBar, IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { intradayAgeNanos } from '../market-data/intraday/time'
import { hftOfiBucketsForSnapshot, type StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { utcInstantFromEpochMillis } from '../time'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'
import { matchesObservedIexSource, signalPriceMicros, type IexSource } from './signal-window'
import { TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS } from './trade-anchored-entry'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import { formatWebullEntryContext, indexWebullEntryBars, type WebullEntryContext } from './webull-entry-context'
import {
  BenchmarkSessionVwapDirectionSchema,
  extractObservedBenchmarkTechnicalEvidence,
  MarketContextSchema,
  marketContextWithBenchmarkTechnicalForCandidate,
  observedEquityMacroContext,
} from './xenon-market-context'
import { classifyVolumeRatioValue, observedMarketForCandidate, type ObservedMarket } from './xenon-observed-market'
import {
  classifyCompleted5sOrderFlow,
  compactCompleted5sSymbolBuckets,
  SampledBucketCoverageSchema,
  SampledDirectionalFlowSchema,
  UNAVAILABLE_ORDER_FLOW_SUMMARY,
} from './xenon-order-flow'
import {
  buildPeerContextIndex,
  PeerContextSchema,
  peerContextFromIndex,
  UNAVAILABLE_PEER_CONTEXT,
} from './xenon-peer-context'
import {
  buildObservedTaSignalEvidenceFromManifest,
  classifyTaSignalsContext,
  TaEndDepthBalanceSchema,
  TaEndDepthCadenceSchema,
  TaOscillatorPostureSchema,
  TaTrendConfirmationSchema,
  TaVolatilityStateSchema,
  TaVwapPostureSchema,
  UNAVAILABLE_TA_SIGNALS_CONTEXT,
} from './xenon-ta-signals'
import {
  DirectionalWindowPathSchema,
  LatestPrintVsQuoteV2Schema,
  tapeContextWithOrderFlowForCandidate,
  TapeContextWithOrderFlowSchema,
  UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
} from './xenon-tape-context'
import {
  buildObservedWebullTapeEvidenceFromManifest,
  classifyWebullTapeContext,
  UNAVAILABLE_WEBULL_TAPE_CONTEXT,
  type XenonWebullTapeContext,
} from './xenon-webull-tape'

export const JevExitAdviceVwapPostureSchema = Schema.Literals(['FAVORABLE', 'AT_VWAP', 'ADVERSE', 'UNAVAILABLE'])
export type JevExitAdviceVwapPosture = typeof JevExitAdviceVwapPostureSchema.Type

export const JevExitAdviceMomentumSchema = Schema.Literals([
  'STRONG_FAVORABLE',
  'FAVORABLE',
  'FLAT',
  'ADVERSE',
  'STRONG_ADVERSE',
  'UNAVAILABLE',
])
export type JevExitAdviceMomentum = typeof JevExitAdviceMomentumSchema.Type

export const JevExitAdviceVolumeParticipationSchema = Schema.Literals([
  'ZERO_VOLUME',
  'DRY',
  'LIGHT',
  'NORMAL',
  'ELEVATED',
  'SURGE',
  'UNAVAILABLE',
])
export type JevExitAdviceVolumeParticipation = typeof JevExitAdviceVolumeParticipationSchema.Type

export const JevExitAdvicePeerAlignmentSchema = Schema.Literals(['CONFIRMING', 'MIXED', 'REVERSING', 'UNAVAILABLE'])
export type JevExitAdvicePeerAlignment = typeof JevExitAdvicePeerAlignmentSchema.Type

export const JevExitAdviceSpyAlignmentSchema = Schema.Literals(['FAVORABLE', 'NEUTRAL', 'ADVERSE', 'UNAVAILABLE'])
export type JevExitAdviceSpyAlignment = typeof JevExitAdviceSpyAlignmentSchema.Type

export const JevExitAdviceTechnicalEvidenceSchema = Schema.Struct({
  minuteBarCoverage: Schema.Literals(['COMPLETE', 'GAPS', 'UNAVAILABLE']),
  technicalAvailability: Schema.Literals(['COMPLETE', 'PARTIAL_WARMING', 'PARTIAL_GAPS', 'WARMING', 'GAPS', 'MISSING']),
  trendAlignment: Schema.Literals([
    'STRONG_FAVORABLE',
    'FAVORABLE',
    'MIXED',
    'ADVERSE',
    'STRONG_ADVERSE',
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  shortWindowVwapPosture: Schema.Literals([
    'FAVORABLE',
    'AT_VWAP',
    'ADVERSE',
    'WARMING',
    'GAP',
    'ZERO_VOLUME',
    'SOURCE_MISSING',
    'UNAVAILABLE',
  ]),
  oscillatorStretch: Schema.Literals([
    'OVEREXTENDED_FAVORABLE',
    'STRETCHED_FAVORABLE',
    'NEUTRAL',
    'MIXED',
    'STRETCHED_ADVERSE',
    'OVEREXTENDED_ADVERSE',
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  volatilityRegime: Schema.Literals(['QUIET', 'NORMAL', 'ELEVATED', 'HIGH', 'WARMING', 'GAP', 'UNAVAILABLE']),
  secondFiveMinuteVwapPosture: TaVwapPostureSchema,
  secondSessionVwapPosture: TaVwapPostureSchema,
  secondTrendConfirmation: TaTrendConfirmationSchema,
  secondOscillatorPosture: TaOscillatorPostureSchema,
  secondVolatilityState: TaVolatilityStateSchema,
  endDepthBalance: TaEndDepthBalanceSchema,
  endDepthCadence: TaEndDepthCadenceSchema,
}).check(
  Schema.makeFilter(
    (value) => (value.endDepthBalance === 'UNAVAILABLE') === (value.endDepthCadence === 'UNAVAILABLE'),
    {
      expected: 'endDepthBalance and endDepthCadence must agree on availability',
    },
  ),
)
export type JevExitAdviceTechnicalEvidence = typeof JevExitAdviceTechnicalEvidenceSchema.Type

export const JevExitAdviceOrderFlowEvidenceSchema = Schema.Struct({
  fiveToOneMinutePath: DirectionalWindowPathSchema,
  thirtyToFifteenMinutePath: DirectionalWindowPathSchema,
  latestOneMinuteMoveVsVolatility: TapeContextWithOrderFlowSchema.fields.latestOneMinuteMoveVsVolatility,
  recentWindowRangeLocation: Schema.Literals([
    'AT_ADVERSE_EXTREME',
    'ADVERSE_THIRD',
    'MIDDLE',
    'FAVORABLE_THIRD',
    'AT_FAVORABLE_EXTREME',
    'FLAT_RANGE',
    'UNAVAILABLE',
  ]),
  latestPrintVsQuote: LatestPrintVsQuoteV2Schema,
  trailingTradeConfirmation: Schema.Literals([
    'FAVORABLE_CONFIRMED',
    'NEUTRAL',
    'ADVERSE_CONFIRMED',
    'QUOTE_UNCONFIRMED',
    'UNAVAILABLE',
  ]),
  trailingTradeActivity: Schema.Literals(['NONE', 'SPARSE', 'ACTIVE']),
  quoteDepthBalance: Schema.Literals([
    'FAVORABLE_HEAVY',
    'FAVORABLE_LEAN',
    'BALANCED',
    'ADVERSE_LEAN',
    'ADVERSE_HEAVY',
    'UNAVAILABLE',
  ]),
  sampledQuoteFlowCoverage: SampledBucketCoverageSchema,
  sampledTradeFlowCoverage: SampledBucketCoverageSchema,
  sampledQuoteOrderFlow: SampledDirectionalFlowSchema,
  sampledTradeTickFlow: SampledDirectionalFlowSchema,
}).check(
  Schema.makeFilter(
    (value) =>
      (value.trailingTradeActivity === 'NONE') === (value.trailingTradeConfirmation === 'UNAVAILABLE') &&
      (value.sampledQuoteFlowCoverage !== 'UNAVAILABLE' || value.sampledQuoteOrderFlow === 'UNAVAILABLE') &&
      (value.sampledTradeFlowCoverage !== 'UNAVAILABLE' || value.sampledTradeTickFlow === 'UNAVAILABLE'),
    {
      expected: 'trailing trade activity and sampled order flow coverage must agree with directional fields',
    },
  ),
)
export type JevExitAdviceOrderFlowEvidence = typeof JevExitAdviceOrderFlowEvidenceSchema.Type

export const JevExitAdviceMarketEvidenceSchema = Schema.Struct({
  peerCoverage: PeerContextSchema.fields.coverage,
  peerRecentReversal: PeerContextSchema.fields.peerReversal,
  peerGroupLeadership: PeerContextSchema.fields.groupLeadership,
  benchmarkRegime: MarketContextSchema.fields.benchmarkRegime,
  benchmarkSessionVwapDirection: BenchmarkSessionVwapDirectionSchema,
  positionVsBenchmarkVwapAlignment: Schema.Literals([
    'BOTH_FAVORABLE',
    'POSITION_FAVORABLE_BENCHMARK_ADVERSE',
    'POSITION_ADVERSE_BENCHMARK_FAVORABLE',
    'BOTH_ADVERSE',
    'MIXED_AT_VWAP',
    'UNAVAILABLE',
  ]),
  crossVenueBarDirection: Schema.Literals(['FAVORABLE', 'FLAT', 'ADVERSE', 'UNAVAILABLE']),
  crossVenueBarAgreement: Schema.Literals(['AGREES', 'MIXED', 'OPPOSES', 'UNAVAILABLE']),
})
export type JevExitAdviceMarketEvidence = typeof JevExitAdviceMarketEvidenceSchema.Type

export const UNAVAILABLE_EXIT_ADVICE_TECHNICAL_EVIDENCE: JevExitAdviceTechnicalEvidence = Object.freeze({
  minuteBarCoverage: 'UNAVAILABLE',
  technicalAvailability: 'MISSING',
  trendAlignment: 'UNAVAILABLE',
  shortWindowVwapPosture: 'UNAVAILABLE',
  oscillatorStretch: 'UNAVAILABLE',
  volatilityRegime: 'UNAVAILABLE',
  secondFiveMinuteVwapPosture: UNAVAILABLE_TA_SIGNALS_CONTEXT.secondFiveMinuteVwapPosture,
  secondSessionVwapPosture: UNAVAILABLE_TA_SIGNALS_CONTEXT.secondSessionVwapPosture,
  secondTrendConfirmation: UNAVAILABLE_TA_SIGNALS_CONTEXT.secondTrendConfirmation,
  secondOscillatorPosture: UNAVAILABLE_TA_SIGNALS_CONTEXT.secondOscillatorPosture,
  secondVolatilityState: UNAVAILABLE_TA_SIGNALS_CONTEXT.secondVolatilityState,
  endDepthBalance: UNAVAILABLE_TA_SIGNALS_CONTEXT.endDepthBalance,
  endDepthCadence: UNAVAILABLE_TA_SIGNALS_CONTEXT.endDepthCadence,
})

export const UNAVAILABLE_EXIT_ADVICE_ORDER_FLOW_EVIDENCE: JevExitAdviceOrderFlowEvidence = Object.freeze({
  fiveToOneMinutePath: 'UNAVAILABLE',
  thirtyToFifteenMinutePath: 'UNAVAILABLE',
  latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
  recentWindowRangeLocation: 'UNAVAILABLE',
  latestPrintVsQuote: 'UNAVAILABLE',
  trailingTradeConfirmation: 'UNAVAILABLE',
  trailingTradeActivity: 'NONE',
  quoteDepthBalance: 'UNAVAILABLE',
  ...UNAVAILABLE_ORDER_FLOW_SUMMARY,
})

export const UNAVAILABLE_EXIT_ADVICE_MARKET_EVIDENCE: JevExitAdviceMarketEvidence = Object.freeze({
  peerCoverage: 'UNAVAILABLE',
  peerRecentReversal: 'UNAVAILABLE',
  peerGroupLeadership: 'UNAVAILABLE',
  benchmarkRegime: 'UNAVAILABLE',
  benchmarkSessionVwapDirection: 'UNAVAILABLE',
  positionVsBenchmarkVwapAlignment: 'UNAVAILABLE',
  crossVenueBarDirection: 'UNAVAILABLE',
  crossVenueBarAgreement: 'UNAVAILABLE',
})

const MINUTE_MS = 60_000
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/
const BPS_SCALE_BIGINT = 10_000n

const computeDirectionalReturnBps = (entryPrice: number, exitPrice: number, side: 'LONG' | 'SHORT'): number => {
  if (entryPrice <= 0 || exitPrice <= 0) return 0
  return side === 'LONG'
    ? ((exitPrice - entryPrice) / entryPrice) * 10_000
    : ((entryPrice - exitPrice) / entryPrice) * 10_000
}

const computeCausalVwapAtEnd = (bars: readonly IntradayBar[]): number | null => {
  const seen = new Set<number>()
  let pv = 0
  let v = 0
  for (const bar of bars) {
    const ms = Date.parse(bar.eventAt)
    if (!Number.isFinite(ms) || seen.has(ms)) return null
    seen.add(ms)
    if (bar.volume > 0) {
      if (bar.vwap === null || !Number.isFinite(bar.vwap) || bar.vwap <= 0) return null
      pv += bar.vwap * bar.volume
      v += bar.volume
    }
  }
  return v > 0 ? pv / v : null
}

const classifyVwapPostureFromPrice = (
  vwap: number | null,
  executablePrice: number,
  side: 'LONG' | 'SHORT',
): JevExitAdviceVwapPosture => {
  if (
    vwap === null ||
    !Number.isFinite(vwap) ||
    vwap <= 0 ||
    !Number.isFinite(executablePrice) ||
    executablePrice <= 0
  ) {
    return 'UNAVAILABLE'
  }
  const diffBps = computeDirectionalReturnBps(vwap, executablePrice, side)
  if (!Number.isFinite(diffBps)) return 'UNAVAILABLE'
  if (Math.abs(diffBps) <= 4) return 'AT_VWAP'
  return diffBps > 0 ? 'FAVORABLE' : 'ADVERSE'
}

const hasCompleteContiguousBarsInRange = (
  byMs: ReadonlyMap<number, IntradayBar>,
  startMs: number,
  endMs: number,
): boolean => {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return false
  for (let ms = startMs; ms <= endMs; ms += MINUTE_MS) {
    if (!byMs.has(ms)) return false
  }
  return true
}

const classifyAlignedMomentum = (
  postFillBars: readonly IntradayBar[],
  side: 'LONG' | 'SHORT',
  endBarMs: number,
): JevExitAdviceMomentum => {
  const byMs = new Map<number, IntradayBar>()
  for (const bar of postFillBars) {
    const ms = Date.parse(bar.eventAt)
    if (!Number.isFinite(ms) || ms % MINUTE_MS !== 0 || byMs.has(ms)) return 'UNAVAILABLE'
    byMs.set(ms, bar)
  }
  const latest = byMs.get(endBarMs)
  if (latest === undefined || latest.close <= 0) return 'UNAVAILABLE'
  let first = latest
  let count = 1
  while (count < 5) {
    const prev = byMs.get(endBarMs - count * MINUTE_MS)
    if (prev === undefined || prev.open <= 0) break
    first = prev
    count += 1
  }
  if (count < 2 || first.open <= 0) return 'UNAVAILABLE'
  const dirBps = computeDirectionalReturnBps(first.open, latest.close, side)
  if (dirBps >= 30) return 'STRONG_FAVORABLE'
  if (dirBps >= 8) return 'FAVORABLE'
  if (dirBps <= -30) return 'STRONG_ADVERSE'
  if (dirBps <= -8) return 'ADVERSE'
  return 'FLAT'
}

const classifyAlignedVolumeParticipation = (
  sessionSymbolBars: readonly IntradayBar[],
  endBarMs: number,
): JevExitAdviceVolumeParticipation => {
  const byMs = new Map<number, IntradayBar>()
  for (const bar of sessionSymbolBars) {
    const ms = Date.parse(bar.eventAt)
    if (!Number.isFinite(ms) || ms % MINUTE_MS !== 0 || byMs.has(ms)) return 'UNAVAILABLE'
    byMs.set(ms, bar)
  }
  const recent: IntradayBar[] = []
  for (let i = 2; i >= 0; i -= 1) {
    const bar = byMs.get(endBarMs - i * MINUTE_MS)
    if (bar === undefined || !Number.isFinite(bar.volume) || bar.volume < 0) return 'UNAVAILABLE'
    recent.push(bar)
  }
  const recentStartMs = endBarMs - 2 * MINUTE_MS
  const prior = sessionSymbolBars
    .filter((bar) => {
      const ms = Date.parse(bar.eventAt)
      return ms < recentStartMs && Number.isFinite(bar.volume) && bar.volume >= 0
    })
    .slice(-9)
  if (prior.length < 3) return 'UNAVAILABLE'
  const recentAvg = recent.reduce((sum, b) => sum + b.volume, 0) / recent.length
  const priorAvg = prior.reduce((sum, b) => sum + b.volume, 0) / prior.length
  if (priorAvg <= 0) return recentAvg === 0 ? 'ZERO_VOLUME' : 'UNAVAILABLE'
  return classifyVolumeRatioValue(recentAvg / priorAvg)
}

const buildAlignedBarIndex = (input: {
  readonly allBars: readonly IntradayBar[]
  readonly observedAt: string
  readonly startBarMs: number
  readonly endBarMs: number
  readonly excludedSymbols: ReadonlySet<string>
  readonly requireRegularSession: boolean
  readonly source: IexSource | undefined
}): {
  readonly barsBySymbol: ReadonlyMap<string, ReadonlyMap<number, IntradayBar>>
  readonly corruptedSymbols: ReadonlySet<string>
} => {
  const barsBySymbol = new Map<string, Map<number, IntradayBar>>()
  const corruptedSymbols = new Set<string>()
  for (const bar of input.allBars) {
    if (!bar.final || input.excludedSymbols.has(bar.symbol)) continue
    if (!Number.isFinite(bar.open) || !Number.isFinite(bar.close) || bar.open <= 0 || bar.close <= 0) continue
    if (input.requireRegularSession && bar.marketSession !== 'regular') continue
    if (input.source !== undefined && !matchesObservedIexSource(bar, input.source)) continue
    if (intradayAgeNanos(input.observedAt, bar.ingestedAt) < 0n) continue
    const barMs = Date.parse(bar.eventAt)
    if (!Number.isFinite(barMs) || barMs % MINUTE_MS !== 0 || barMs < input.startBarMs || barMs > input.endBarMs) {
      continue
    }
    let byMs = barsBySymbol.get(bar.symbol)
    if (byMs === undefined) {
      byMs = new Map<number, IntradayBar>()
      barsBySymbol.set(bar.symbol, byMs)
    }
    if (byMs.has(barMs)) {
      corruptedSymbols.add(bar.symbol)
      continue
    }
    byMs.set(barMs, bar)
  }
  return { barsBySymbol, corruptedSymbols }
}

const classifyAlignedPeerAlignment = (
  index: ReturnType<typeof buildAlignedBarIndex>,
  symbol: string,
  side: 'LONG' | 'SHORT',
  startBarMs: number,
  endBarMs: number,
): JevExitAdvicePeerAlignment => {
  if (startBarMs >= endBarMs) return 'UNAVAILABLE'
  const cluster = portfolioRiskClusterForSymbol(symbol)
  if (cluster === undefined) return 'UNAVAILABLE'
  let confirming = 0
  let reversing = 0
  let total = 0
  for (const [peerSymbol, byMs] of index.barsBySymbol) {
    if (peerSymbol === symbol || index.corruptedSymbols.has(peerSymbol)) continue
    if (portfolioRiskClusterForSymbol(peerSymbol) !== cluster) continue
    const startBar = byMs.get(startBarMs)
    const endBar = byMs.get(endBarMs)
    if (startBar === undefined || endBar === undefined) continue
    const retBps = computeDirectionalReturnBps(startBar.open, endBar.close, side)
    total += 1
    if (retBps >= 5) confirming += 1
    else if (retBps <= -5) reversing += 1
  }
  if (total < 2) return 'UNAVAILABLE'
  if (reversing > confirming && reversing >= Math.ceil(total * 0.6)) return 'REVERSING'
  if (confirming > reversing && confirming >= Math.ceil(total * 0.6)) return 'CONFIRMING'
  return 'MIXED'
}

const classifyAlignedSpyAlignment = (
  index: ReturnType<typeof buildAlignedBarIndex>,
  side: 'LONG' | 'SHORT',
  startBarMs: number,
  endBarMs: number,
  excludedSymbols: ReadonlySet<string>,
): JevExitAdviceSpyAlignment => {
  if (startBarMs >= endBarMs || index.corruptedSymbols.has('SPY') || excludedSymbols.has('SPY')) return 'UNAVAILABLE'
  const spyByMs = index.barsBySymbol.get('SPY')
  const startBar = spyByMs?.get(startBarMs)
  const endBar = spyByMs?.get(endBarMs)
  if (startBar === undefined || endBar === undefined) return 'UNAVAILABLE'
  const retBps = computeDirectionalReturnBps(startBar.open, endBar.close, side)
  if (retBps >= 5) return 'FAVORABLE'
  if (retBps <= -5) return 'ADVERSE'
  return 'NEUTRAL'
}

const priceComparisonToSignedScore = (
  value: ObservedMarket['closeVsFastEma'],
): -2 | -1 | 0 | 1 | 2 | 'WARMING' | 'GAP' | 'UNAVAILABLE' => {
  switch (value) {
    case 'FAR_ABOVE':
      return 2
    case 'ABOVE':
    case 'SLIGHTLY_ABOVE':
      return 1
    case 'AT':
      return 0
    case 'SLIGHTLY_BELOW':
    case 'BELOW':
      return -1
    case 'FAR_BELOW':
      return -2
    case 'WARMING':
    case 'GAP':
    case 'UNAVAILABLE':
      return value
  }
}

const signedLevelToScore = (
  value: ObservedMarket['macdHistogram'],
): -2 | -1 | 0 | 1 | 2 | 'WARMING' | 'GAP' | 'UNAVAILABLE' => {
  switch (value) {
    case 'STRONGLY_POSITIVE':
      return 2
    case 'POSITIVE':
    case 'SLIGHTLY_POSITIVE':
      return 1
    case 'FLAT':
      return 0
    case 'SLIGHTLY_NEGATIVE':
    case 'NEGATIVE':
      return -1
    case 'STRONGLY_NEGATIVE':
      return -2
    case 'WARMING':
    case 'GAP':
    case 'UNAVAILABLE':
      return value
  }
}

const classifyTrendAlignment = (
  observed: ObservedMarket,
  side: 'LONG' | 'SHORT',
): JevExitAdviceTechnicalEvidence['trendAlignment'] => {
  const dir = side === 'LONG' ? 1 : -1
  const rawReadings = [
    priceComparisonToSignedScore(observed.closeVsFastEma),
    priceComparisonToSignedScore(observed.closeVsSlowEma),
    priceComparisonToSignedScore(observed.fastVsSlowEma),
    priceComparisonToSignedScore(observed.macdVsSignal),
    signedLevelToScore(observed.macdHistogram),
  ]
  const scores: number[] = []
  let hasGap = false
  let hasWarming = false
  for (const reading of rawReadings) {
    if (typeof reading === 'number') scores.push(reading * dir)
    else if (reading === 'GAP') hasGap = true
    else if (reading === 'WARMING') hasWarming = true
  }
  if (scores.length === 0) return hasGap ? 'GAP' : hasWarming ? 'WARMING' : 'UNAVAILABLE'
  const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length
  const hasPos = scores.some((score) => score > 0)
  const hasNeg = scores.some((score) => score < 0)
  if (hasPos && hasNeg && Math.abs(mean) < 0.75) return 'MIXED'
  if (mean >= 1.25) return 'STRONG_FAVORABLE'
  if (mean > 0.25) return 'FAVORABLE'
  if (mean <= -1.25) return 'STRONG_ADVERSE'
  if (mean < -0.25) return 'ADVERSE'
  return 'MIXED'
}

const classifyShortWindowVwapPosture = (
  value: ObservedMarket['closeVsFiveMinuteVwap'],
  side: 'LONG' | 'SHORT',
): JevExitAdviceTechnicalEvidence['shortWindowVwapPosture'] => {
  switch (value) {
    case 'AT':
      return 'AT_VWAP'
    case 'SLIGHTLY_ABOVE':
    case 'ABOVE':
    case 'FAR_ABOVE':
      return side === 'LONG' ? 'FAVORABLE' : 'ADVERSE'
    case 'SLIGHTLY_BELOW':
    case 'BELOW':
    case 'FAR_BELOW':
      return side === 'LONG' ? 'ADVERSE' : 'FAVORABLE'
    case 'WARMING':
    case 'GAP':
    case 'ZERO_VOLUME':
    case 'SOURCE_MISSING':
    case 'UNAVAILABLE':
      return value
  }
}

const classifyOscillatorStretch = (
  rsi: ObservedMarket['rsiRegime'],
  boll: ObservedMarket['closeVsBollingerBands'],
  side: 'LONG' | 'SHORT',
): JevExitAdviceTechnicalEvidence['oscillatorStretch'] => {
  const dir = side === 'LONG' ? 1 : -1
  const readings: number[] = []
  let hasGap = false
  let hasWarming = false

  switch (rsi) {
    case 'EXTREME_OVERBOUGHT':
      readings.push(2 * dir)
      break
    case 'OVERBOUGHT':
      readings.push(1 * dir)
      break
    case 'FIRM':
    case 'NEUTRAL':
    case 'WEAK':
      readings.push(0)
      break
    case 'OVERSOLD':
      readings.push(-1 * dir)
      break
    case 'EXTREME_OVERSOLD':
      readings.push(-2 * dir)
      break
    case 'GAP':
      hasGap = true
      break
    case 'WARMING':
      hasWarming = true
      break
    case 'UNAVAILABLE':
      break
  }

  switch (boll) {
    case 'FAR_ABOVE_UPPER':
      readings.push(2 * dir)
      break
    case 'ABOVE_UPPER':
      readings.push(1 * dir)
      break
    case 'NEAR_UPPER':
    case 'UPPER_HALF':
    case 'AT_MIDDLE':
    case 'LOWER_HALF':
    case 'NEAR_LOWER':
      readings.push(0)
      break
    case 'BELOW_LOWER':
      readings.push(-1 * dir)
      break
    case 'FAR_BELOW_LOWER':
      readings.push(-2 * dir)
      break
    case 'GAP':
      hasGap = true
      break
    case 'WARMING':
      hasWarming = true
      break
    case 'UNAVAILABLE':
      break
  }

  if (readings.length === 0) return hasGap ? 'GAP' : hasWarming ? 'WARMING' : 'UNAVAILABLE'
  const hasFav = readings.some((r) => r > 0)
  const hasAdv = readings.some((r) => r < 0)
  if (hasFav && hasAdv) return 'MIXED'
  const mean = readings.reduce((sum, r) => sum + r, 0) / readings.length
  if (mean >= 1.5) return 'OVEREXTENDED_FAVORABLE'
  if (mean >= 0.5) return 'STRETCHED_FAVORABLE'
  if (mean <= -1.5) return 'OVEREXTENDED_ADVERSE'
  if (mean <= -0.5) return 'STRETCHED_ADVERSE'
  return 'NEUTRAL'
}

const classifyVolatilityRegime = (
  realizedVol: ObservedMarket['realizedVolatility'],
  bandwidth: ObservedMarket['bollingerBandwidth'],
): JevExitAdviceTechnicalEvidence['volatilityRegime'] => {
  switch (realizedVol) {
    case 'ZERO_FLAT':
    case 'VERY_LOW':
      return 'QUIET'
    case 'LOW':
    case 'MODERATE':
      return 'NORMAL'
    case 'ELEVATED':
      return 'ELEVATED'
    case 'HIGH':
      return 'HIGH'
    case 'GAP':
      return 'GAP'
    case 'WARMING':
    case 'UNAVAILABLE':
      break
  }
  switch (bandwidth) {
    case 'ZERO_FLAT':
    case 'TIGHT_SQUEEZE':
      return 'QUIET'
    case 'NORMAL':
      return 'NORMAL'
    case 'WIDE':
      return 'ELEVATED'
    case 'EXTREME_WIDE':
      return 'HIGH'
    case 'GAP':
      return 'GAP'
    case 'WARMING':
      return 'WARMING'
    case 'UNAVAILABLE':
      return realizedVol === 'WARMING' ? 'WARMING' : 'UNAVAILABLE'
  }
}

const directionalizeRangeLocation = (
  location: (typeof TapeContextWithOrderFlowSchema.Type)['recentWindowRangeLocation'],
  side: 'LONG' | 'SHORT',
): JevExitAdviceOrderFlowEvidence['recentWindowRangeLocation'] => {
  if (location === 'FLAT_RANGE' || location === 'MIDDLE' || location === 'UNAVAILABLE') return location
  if (side === 'LONG') {
    if (location === 'AT_HIGH') return 'AT_FAVORABLE_EXTREME'
    if (location === 'UPPER_THIRD') return 'FAVORABLE_THIRD'
    if (location === 'LOWER_THIRD') return 'ADVERSE_THIRD'
    return 'AT_ADVERSE_EXTREME'
  }
  if (location === 'AT_LOW') return 'AT_FAVORABLE_EXTREME'
  if (location === 'LOWER_THIRD') return 'FAVORABLE_THIRD'
  if (location === 'UPPER_THIRD') return 'ADVERSE_THIRD'
  return 'AT_ADVERSE_EXTREME'
}

const classifyQuoteDepthBalance = (
  quote: IntradayQuote,
  side: 'LONG' | 'SHORT',
): JevExitAdviceOrderFlowEvidence['quoteDepthBalance'] => {
  if (
    !Number.isFinite(quote.bidPrice) ||
    !Number.isFinite(quote.askPrice) ||
    !Number.isFinite(quote.bidSize) ||
    !Number.isFinite(quote.askSize) ||
    quote.bidPrice <= 0 ||
    quote.askPrice < quote.bidPrice ||
    quote.bidSize <= 0 ||
    quote.askSize <= 0
  ) {
    return 'UNAVAILABLE'
  }
  const bidNotional = quote.bidPrice * quote.bidSize
  const askNotional = quote.askPrice * quote.askSize
  const total = bidNotional + askNotional
  if (!Number.isFinite(total) || total <= 0) return 'UNAVAILABLE'
  const aligned = (side === 'LONG' ? 1 : -1) * ((bidNotional - askNotional) / total)
  if (!Number.isFinite(aligned)) return 'UNAVAILABLE'
  if (aligned >= 0.5) return 'FAVORABLE_HEAVY'
  if (aligned >= 0.15) return 'FAVORABLE_LEAN'
  if (aligned > -0.15) return 'BALANCED'
  if (aligned > -0.5) return 'ADVERSE_LEAN'
  return 'ADVERSE_HEAVY'
}

const parsePositiveMicros = (raw: string): bigint | null => {
  if (!POSITIVE_INT_PATTERN.test(raw)) return null
  try {
    const value = BigInt(raw)
    return value > 0n ? value : null
  } catch {
    return null
  }
}

interface ValidatedTrailingTradeRange {
  readonly high: bigint
  readonly low: bigint
  readonly close: bigint
  readonly tradeCount: number
}

const readTrailing5sTradeRange = (input: {
  readonly contextSnapshot: StrategyMarketSnapshot
  readonly currentSnapshot?: StrategyMarketSnapshot | undefined
  readonly snapshotNotLookahead: boolean
  readonly symbol: string
  readonly observedAt: string
}): ValidatedTrailingTradeRange | null => {
  const { contextSnapshot, currentSnapshot, snapshotNotLookahead, symbol, observedAt } = input
  if (!snapshotNotLookahead) return null
  const resolved = trailing5sTradeBucketForSymbol(contextSnapshot, symbol, {
    evaluatedAt: observedAt,
    maximumAgeMs: TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
    ...(currentSnapshot === undefined ? {} : { currentSnapshot }),
  })
  if (Result.isFailure(resolved) || resolved.success === undefined) return null
  const bucket = resolved.success
  if (!Number.isSafeInteger(bucket.tradeCount) || bucket.tradeCount <= 0) return null
  const high = parsePositiveMicros(bucket.highPriceMicros)
  const low = parsePositiveMicros(bucket.lowPriceMicros)
  const close = parsePositiveMicros(bucket.closePriceMicros)
  if (high === null || low === null || close === null || low > close || close > high) return null
  return { high, low, close, tradeCount: bucket.tradeCount }
}

const classifyTrailingTrade = (input: {
  readonly range: ValidatedTrailingTradeRange | null
  readonly side: 'LONG' | 'SHORT'
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly lastBarCloseMicros: bigint
}): Pick<JevExitAdviceOrderFlowEvidence, 'trailingTradeConfirmation' | 'trailingTradeActivity'> => {
  const { range, side, bidMicros, askMicros, lastBarCloseMicros } = input
  if (range === null || range.tradeCount <= 0) {
    return { trailingTradeConfirmation: 'UNAVAILABLE', trailingTradeActivity: 'NONE' }
  }
  const trailingTradeActivity: JevExitAdviceOrderFlowEvidence['trailingTradeActivity'] =
    range.tradeCount >= 3 ? 'ACTIVE' : 'SPARSE'

  // Detect thin/wide quote spikes unconfirmed by actual trailing 5s prints.
  if (side === 'SHORT') {
    const askSpikeBeyondHigh = askMicros > range.high && (askMicros - range.high) * BPS_SCALE_BIGINT >= 5n * range.high
    const printsNotReversingUp =
      lastBarCloseMicros > 0n
        ? (range.close - lastBarCloseMicros) * BPS_SCALE_BIGINT < 3n * lastBarCloseMicros
        : bidMicros <= range.high
    if (askSpikeBeyondHigh && printsNotReversingUp) {
      return { trailingTradeConfirmation: 'QUOTE_UNCONFIRMED', trailingTradeActivity }
    }
  } else {
    const bidDropBelowLow = bidMicros < range.low && (range.low - bidMicros) * BPS_SCALE_BIGINT >= 5n * range.low
    const printsNotReversingDown =
      lastBarCloseMicros > 0n
        ? (lastBarCloseMicros - range.close) * BPS_SCALE_BIGINT < 3n * lastBarCloseMicros
        : askMicros >= range.low
    if (bidDropBelowLow && printsNotReversingDown) {
      return { trailingTradeConfirmation: 'QUOTE_UNCONFIRMED', trailingTradeActivity }
    }
  }

  const reference = lastBarCloseMicros > 0n ? lastBarCloseMicros : (bidMicros + askMicros) / 2n
  if (reference <= 0n) {
    return { trailingTradeConfirmation: 'NEUTRAL', trailingTradeActivity }
  }
  const rawDelta = range.close - reference
  const signedDelta = side === 'LONG' ? rawDelta : -rawDelta
  const threshold = 3n * reference
  if (signedDelta * BPS_SCALE_BIGINT >= threshold) {
    return { trailingTradeConfirmation: 'FAVORABLE_CONFIRMED', trailingTradeActivity }
  }
  if (signedDelta * BPS_SCALE_BIGINT <= -threshold) {
    return { trailingTradeConfirmation: 'ADVERSE_CONFIRMED', trailingTradeActivity }
  }
  return { trailingTradeConfirmation: 'NEUTRAL', trailingTradeActivity }
}

const mapBenchmarkVwapAlignment = (
  value:
    | 'BOTH_FAVORABLE'
    | 'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE'
    | 'CANDIDATE_ADVERSE_BENCHMARK_FAVORABLE'
    | 'BOTH_ADVERSE'
    | 'MIXED_AT_VWAP'
    | 'UNAVAILABLE',
): JevExitAdviceMarketEvidence['positionVsBenchmarkVwapAlignment'] => {
  switch (value) {
    case 'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE':
      return 'POSITION_FAVORABLE_BENCHMARK_ADVERSE'
    case 'CANDIDATE_ADVERSE_BENCHMARK_FAVORABLE':
      return 'POSITION_ADVERSE_BENCHMARK_FAVORABLE'
    default:
      return value
  }
}

export interface JevExitAdviceExtractedEvidence {
  readonly vwapPosture: JevExitAdviceVwapPosture
  readonly recentBarMomentum: JevExitAdviceMomentum
  readonly recentVolumeParticipation: JevExitAdviceVolumeParticipation
  readonly peerAlignment: JevExitAdvicePeerAlignment
  readonly spyBenchmarkAlignment: JevExitAdviceSpyAlignment
  readonly technicalEvidence: JevExitAdviceTechnicalEvidence
  readonly orderFlowEvidence: JevExitAdviceOrderFlowEvidence
  readonly marketEvidence: JevExitAdviceMarketEvidence
  /** Causal Webull Nasdaq Basic MQTT tape/depth summary; strictly populated only for dormant `v62+` protocols. */
  readonly webullTape?: XenonWebullTapeContext
}

export const extractJevExitAdviceMarketEvidence = (input: {
  readonly protocol?: ProtocolVersionInput
  readonly contextSnapshot: StrategyMarketSnapshot
  readonly currentSnapshot?: StrategyMarketSnapshot | undefined
  readonly symbol: string
  readonly positionSide: 'LONG' | 'SHORT'
  readonly firstFillMs: number
  readonly observedAt: string
  readonly observedMs: number
  readonly quote: IntradayQuote
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly executablePrice: number
  readonly maximumQuoteAgeMs: number
  readonly allBars: readonly IntradayBar[]
  readonly sessionSymbolBars: readonly IntradayBar[]
  readonly postFillBars: readonly IntradayBar[]
  readonly latestTrade: IntradayTrade | undefined
  readonly windowEndMs: number
}): JevExitAdviceExtractedEvidence => {
  const {
    protocol,
    contextSnapshot,
    currentSnapshot,
    symbol,
    positionSide,
    firstFillMs,
    observedAt,
    observedMs,
    quote,
    bidMicros,
    askMicros,
    executablePrice,
    maximumQuoteAgeMs,
    allBars,
    sessionSymbolBars,
    postFillBars,
    latestTrade,
    windowEndMs,
  } = input
  const includeV62WebullMqtt = protocol !== undefined && isJevProtocolV62OrNewer(protocol)
  const manifest = contextSnapshot.manifest as Partial<StrategyMarketSnapshot['manifest']>
  const alignedWindowEndMs = Math.floor(Math.min(observedMs, windowEndMs) / MINUTE_MS) * MINUTE_MS
  const alignedWindowEndAt = utcInstantFromEpochMillis(alignedWindowEndMs)
  const endBarMs = alignedWindowEndMs - MINUTE_MS
  const startBarMs = Math.ceil(firstFillMs / MINUTE_MS) * MINUTE_MS

  const manifestObservedMs = typeof manifest.observedAt === 'string' ? Date.parse(manifest.observedAt) : undefined
  const manifestRangeEndMs = typeof manifest.rangeEndAt === 'string' ? Date.parse(manifest.rangeEndAt) : undefined
  const snapshotNotLookahead =
    (manifestObservedMs === undefined || (Number.isFinite(manifestObservedMs) && manifestObservedMs <= observedMs)) &&
    (manifestRangeEndMs === undefined ||
      (Number.isFinite(manifestRangeEndMs) && manifestRangeEndMs <= observedMs && manifestRangeEndMs % MINUTE_MS === 0))

  const hasCalendarAndSession = manifest.calendar !== undefined && typeof manifest.sessionDate === 'string'
  const regularSession =
    hasCalendarAndSession && !isContinuousMarket(manifest.calendar!)
      ? regularEquitySessions(manifest.calendar!).find((entry) => entry.date === manifest.sessionDate)
      : undefined
  const hasFullManifestIdentity =
    typeof manifest.feed === 'string' &&
    typeof manifest.universeId === 'string' &&
    typeof manifest.universeSymbolHash === 'string' &&
    typeof manifest.delayClass === 'string'
  const source: IexSource | undefined = hasFullManifestIdentity
    ? {
        feed: manifest.feed!,
        delayClass: manifest.delayClass!,
        universeId: manifest.universeId!,
        universeSymbolHash: manifest.universeSymbolHash!,
      }
    : undefined
  const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
  const symbolExcluded = excludedSymbols.has(symbol)

  const sessionOpenAt =
    regularSession?.openAt ?? (typeof manifest.rangeStartAt === 'string' ? manifest.rangeStartAt : undefined)
  const sessionOpenMs = sessionOpenAt !== undefined ? Date.parse(sessionOpenAt) : undefined

  // Build symbol bar map to check exact end bar and duplicates.
  const symbolBarsByMs = new Map<number, IntradayBar>()
  let symbolBarsHaveDuplicate = false
  for (const bar of sessionSymbolBars) {
    const ms = Date.parse(bar.eventAt)
    if (!Number.isFinite(ms) || ms % MINUTE_MS !== 0 || symbolBarsByMs.has(ms)) {
      symbolBarsHaveDuplicate = true
      break
    }
    symbolBarsByMs.set(ms, bar)
  }
  const latestBar = symbolBarsHaveDuplicate ? undefined : symbolBarsByMs.get(endBarMs)
  const lastBarOpenResult =
    latestBar !== undefined ? signalPriceMicros(latestBar.open, 'exit advice last bar open') : undefined
  const lastBarCloseResult =
    latestBar !== undefined ? signalPriceMicros(latestBar.close, 'exit advice last bar close') : undefined
  const lastBarOpenMicros =
    lastBarOpenResult !== undefined && Result.isSuccess(lastBarOpenResult) && lastBarOpenResult.success > 0n
      ? lastBarOpenResult.success
      : 0n
  const lastBarCloseMicros =
    lastBarCloseResult !== undefined && Result.isSuccess(lastBarCloseResult) && lastBarCloseResult.success > 0n
      ? lastBarCloseResult.success
      : 0n

  let minuteBarCoverage: JevExitAdviceTechnicalEvidence['minuteBarCoverage'] = 'UNAVAILABLE'
  if (!symbolBarsHaveDuplicate && latestBar !== undefined) {
    if (
      sessionOpenMs !== undefined &&
      Number.isFinite(sessionOpenMs) &&
      alignedWindowEndMs > sessionOpenMs &&
      (alignedWindowEndMs - sessionOpenMs) % MINUTE_MS === 0
    ) {
      minuteBarCoverage = hasCompleteContiguousBarsInRange(symbolBarsByMs, sessionOpenMs, endBarMs)
        ? 'COMPLETE'
        : 'GAPS'
    } else {
      minuteBarCoverage = hasCompleteContiguousBarsInRange(symbolBarsByMs, startBarMs, endBarMs) ? 'COMPLETE' : 'GAPS'
    }
  }

  // 1. Verified 1m technical indicators (reuse observedMarketForCandidate).
  const streaming = snapshotNotLookahead ? manifest.streaming : undefined
  const technicalReceipt =
    !symbolExcluded && streaming?.technical?.features !== undefined
      ? streaming.technical.features.find((entry) => entry.value.material.symbol === symbol)
      : undefined
  const observedMarket =
    !symbolExcluded && latestBar !== undefined && lastBarCloseMicros > 0n
      ? observedMarketForCandidate({
          technical: technicalReceipt?.value,
          technicalAvailableAtMs: technicalReceipt?.availableAtMs,
          symbol,
          sessionDate: manifest.sessionDate,
          windowStartMs: sessionOpenMs !== undefined && Number.isFinite(sessionOpenMs) ? sessionOpenMs : undefined,
          windowEndMs: alignedWindowEndMs,
          observedAt,
          observedAtMs: observedMs,
          lastBarAtMs: endBarMs,
          lastCloseMicros: lastBarCloseMicros,
          hasMinuteGaps: minuteBarCoverage !== 'COMPLETE',
          bars: sessionSymbolBars,
          side: positionSide,
        })
      : undefined

  // Upgrade vwapPosture using verified technical session VWAP when READY, otherwise fallback to causal bar VWAP.
  let verifiedSessionVwap: number | null = null
  if (
    observedMarket !== undefined &&
    technicalReceipt !== undefined &&
    (observedMarket.closeVsSessionVwap === 'FAR_BELOW' ||
      observedMarket.closeVsSessionVwap === 'BELOW' ||
      observedMarket.closeVsSessionVwap === 'SLIGHTLY_BELOW' ||
      observedMarket.closeVsSessionVwap === 'AT' ||
      observedMarket.closeVsSessionVwap === 'SLIGHTLY_ABOVE' ||
      observedMarket.closeVsSessionVwap === 'ABOVE' ||
      observedMarket.closeVsSessionVwap === 'FAR_ABOVE')
  ) {
    const scalar = technicalReceipt.value.material.values.vwapSessionPriceMicros
    if (scalar.status === TechnicalReadiness.Ready && scalar.value !== null) {
      const micros = parsePositiveMicros(scalar.value)
      if (micros !== null) verifiedSessionVwap = Number(micros) / 1_000_000
    }
  }
  const vwapPosture = classifyVwapPostureFromPrice(
    verifiedSessionVwap ?? computeCausalVwapAtEnd(sessionSymbolBars),
    executablePrice,
    positionSide,
  )

  // 2. Verified optional subminute torghut.ta.signals.v1 (PT1S + PT1M imbalance).
  const taSignalsResult =
    !symbolExcluded &&
    snapshotNotLookahead &&
    manifest.feed === 'iex' &&
    regularSession !== undefined &&
    streaming?.taSignals !== undefined
      ? buildObservedTaSignalEvidenceFromManifest({
          feed: manifest.feed,
          symbol,
          sessionOpenAt: regularSession.openAt,
          sessionCloseAt: regularSession.closeAt,
          windowEndAt: alignedWindowEndAt,
          observedAt,
          manifestTaSignals: streaming.taSignals,
        })
      : undefined
  const taSignals =
    taSignalsResult !== undefined && Result.isSuccess(taSignalsResult)
      ? classifyTaSignalsContext({
          evidence: taSignalsResult.success,
          side: positionSide,
          referencePrice: 0.5 * (quote.bidPrice + quote.askPrice),
        })
      : UNAVAILABLE_TA_SIGNALS_CONTEXT

  const technicalEvidence: JevExitAdviceTechnicalEvidence = {
    minuteBarCoverage,
    technicalAvailability: observedMarket?.technicalAvailability ?? 'MISSING',
    trendAlignment: observedMarket !== undefined ? classifyTrendAlignment(observedMarket, positionSide) : 'UNAVAILABLE',
    shortWindowVwapPosture:
      observedMarket !== undefined
        ? classifyShortWindowVwapPosture(observedMarket.closeVsFiveMinuteVwap, positionSide)
        : 'UNAVAILABLE',
    oscillatorStretch:
      observedMarket !== undefined
        ? classifyOscillatorStretch(observedMarket.rsiRegime, observedMarket.closeVsBollingerBands, positionSide)
        : 'UNAVAILABLE',
    volatilityRegime:
      observedMarket !== undefined
        ? classifyVolatilityRegime(observedMarket.realizedVolatility, observedMarket.bollingerBandwidth)
        : 'UNAVAILABLE',
    ...taSignals,
  }

  // 3. Order flow (5s CKS OFI, trailing 5s trade confirmation, grounded tape path).
  let orderFlowSummary = UNAVAILABLE_ORDER_FLOW_SUMMARY
  if (!symbolExcluded && snapshotNotLookahead && regularSession !== undefined) {
    const rawBuckets = hftOfiBucketsForSnapshot(contextSnapshot)?.[symbol]
    if (rawBuckets !== undefined) {
      const compacted = compactCompleted5sSymbolBuckets({
        symbol,
        observedAt,
        sessionOpenAt: regularSession.openAt,
        sessionCloseAt: regularSession.closeAt,
        buckets: rawBuckets,
      })
      if (Result.isSuccess(compacted)) {
        orderFlowSummary = classifyCompleted5sOrderFlow(compacted.success, positionSide)
      }
    }
  }

  const trailingRange = symbolExcluded
    ? null
    : readTrailing5sTradeRange({
        contextSnapshot,
        currentSnapshot,
        snapshotNotLookahead,
        symbol,
        observedAt,
      })
  const trailingTrade = classifyTrailingTrade({
    range: trailingRange,
    side: positionSide,
    bidMicros,
    askMicros,
    lastBarCloseMicros,
  })

  const tapeSessionOpenAt = sessionOpenAt ?? sessionSymbolBars[0]?.eventAt
  const groundedTape =
    !symbolExcluded && tapeSessionOpenAt !== undefined
      ? tapeContextWithOrderFlowForCandidate({
          symbol,
          side: positionSide,
          observedAt,
          sessionOpenAt: tapeSessionOpenAt,
          windowEndAt: alignedWindowEndAt,
          maximumQuoteAgeMs,
          bars: sessionSymbolBars,
          quote,
          latestTrade,
          excluded: symbolExcluded,
          ...(source === undefined ? {} : { source }),
          completedOrderFlow: undefined,
        })
      : UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW

  const orderFlowEvidence: JevExitAdviceOrderFlowEvidence = {
    fiveToOneMinutePath: groundedTape.fiveToOneMinutePath,
    thirtyToFifteenMinutePath: groundedTape.thirtyToFifteenMinutePath,
    latestOneMinuteMoveVsVolatility: groundedTape.latestOneMinuteMoveVsVolatility,
    recentWindowRangeLocation: directionalizeRangeLocation(groundedTape.recentWindowRangeLocation, positionSide),
    latestPrintVsQuote: groundedTape.latestPrintVsQuote,
    ...trailingTrade,
    quoteDepthBalance: classifyQuoteDepthBalance(quote, positionSide),
    ...orderFlowSummary,
  }

  // 4. Endpoint-aligned peer & SPY benchmark alignment + verified SPY VWAP & cross-venue context.
  const alignedBarIndex = buildAlignedBarIndex({
    allBars,
    observedAt,
    startBarMs,
    endBarMs,
    excludedSymbols,
    requireRegularSession: regularSession !== undefined,
    source,
  })
  const peerAlignment = classifyAlignedPeerAlignment(alignedBarIndex, symbol, positionSide, startBarMs, endBarMs)
  const spyBenchmarkAlignment = classifyAlignedSpyAlignment(
    alignedBarIndex,
    positionSide,
    startBarMs,
    endBarMs,
    excludedSymbols,
  )

  let peerContext = UNAVAILABLE_PEER_CONTEXT
  if (
    regularSession !== undefined &&
    source !== undefined &&
    sessionOpenMs !== undefined &&
    Number.isFinite(sessionOpenMs) &&
    startBarMs >= sessionOpenMs &&
    startBarMs < endBarMs &&
    Array.isArray(manifest.symbols)
  ) {
    const startMinute = Math.floor((startBarMs - sessionOpenMs) / MINUTE_MS)
    const endMinute = Math.floor((endBarMs - sessionOpenMs) / MINUTE_MS)
    const peerIndex = buildPeerContextIndex({
      source,
      sessionOpenAt: regularSession.openAt,
      windowEndMs: alignedWindowEndMs,
      observedAt,
      startMinute,
      endMinute,
      eligibleSymbols: manifest.symbols,
      excludedSymbols,
      bars: allBars,
    })
    peerContext = peerContextFromIndex(peerIndex, symbol, positionSide)
  }

  let marketEvidence: JevExitAdviceMarketEvidence = {
    ...UNAVAILABLE_EXIT_ADVICE_MARKET_EVIDENCE,
    peerCoverage: peerContext.coverage,
    peerRecentReversal: peerContext.peerReversal,
    peerGroupLeadership: peerContext.groupLeadership,
  }

  if (snapshotNotLookahead && regularSession !== undefined && source !== undefined && Array.isArray(manifest.symbols)) {
    const eligibleSymbols = new Set(manifest.symbols)
    const spyBars = allBars.filter((bar) => bar.symbol === 'SPY')
    const macro = observedEquityMacroContext({
      bars: spyBars,
      source,
      eligibleSymbols,
      excludedSymbols,
      sessionOpenAt: regularSession.openAt,
      sessionCloseAt: regularSession.closeAt,
      rangeEndAt: alignedWindowEndAt,
      observedAt,
      minimumWatermarkLagMs: manifest.minimumWatermarkLagMs ?? 0,
    })
    const spyTechnicalReceipt = streaming?.technical?.features?.find((entry) => entry.value.material.symbol === 'SPY')
    const benchmarkTechnical = extractObservedBenchmarkTechnicalEvidence({
      bars: spyBars,
      source,
      eligibleSymbols,
      excludedSymbols,
      sessionDate: manifest.sessionDate!,
      sessionOpenAt: regularSession.openAt,
      sessionCloseAt: regularSession.closeAt,
      rangeEndAt: alignedWindowEndAt,
      observedAt,
      technical: spyTechnicalReceipt?.value,
      technicalAvailableAtMs: spyTechnicalReceipt?.availableAtMs,
    })
    let webullContext: WebullEntryContext = null
    if (streaming?.webull !== undefined) {
      const webullIndexed = indexWebullEntryBars(contextSnapshot, alignedWindowEndMs, observedMs)
      if (Result.isSuccess(webullIndexed) && webullIndexed.success !== null) {
        webullContext = formatWebullEntryContext(
          webullIndexed.success.get(symbol),
          symbol,
          alignedWindowEndAt,
          alignedWindowEndMs,
        )
      }
    }
    const marketContext = marketContextWithBenchmarkTechnicalForCandidate({
      side: positionSide,
      symbol,
      windowEndAt: alignedWindowEndAt,
      observedAt,
      iexLastBarAtMs: latestBar !== undefined ? endBarMs : Number.NaN,
      iexLastOpenMicros: lastBarOpenMicros,
      iexLastCloseMicros: lastBarCloseMicros,
      ...(latestBar === undefined ? {} : { iexLastVolume: latestBar.volume }),
      webullContext,
      macro,
      candidateCloseVsSessionVwap: observedMarket?.closeVsSessionVwap,
      benchmarkTechnical,
    })
    marketEvidence = {
      peerCoverage: peerContext.coverage,
      peerRecentReversal: peerContext.peerReversal,
      peerGroupLeadership: peerContext.groupLeadership,
      benchmarkRegime: marketContext.benchmarkRegime,
      benchmarkSessionVwapDirection: marketContext.benchmarkSessionVwapDirection,
      positionVsBenchmarkVwapAlignment: mapBenchmarkVwapAlignment(marketContext.candidateVsBenchmarkVwapAlignment),
      crossVenueBarDirection: marketContext.webullBarDirection,
      crossVenueBarAgreement: marketContext.webullBarAgreement,
    }
  }

  let webullTape: XenonWebullTapeContext | undefined
  if (includeV62WebullMqtt) {
    webullTape = UNAVAILABLE_WEBULL_TAPE_CONTEXT
    if (
      !symbolExcluded &&
      snapshotNotLookahead &&
      manifest.feed === 'iex' &&
      regularSession !== undefined &&
      streaming?.webull !== undefined
    ) {
      const snapshotFreshAgeMs = manifest.maximumQuoteAgeMs ?? maximumQuoteAgeMs
      const snapshotFreshAtEvaluation =
        manifestObservedMs === undefined ||
        (observedMs >= manifestObservedMs && observedMs - manifestObservedMs <= maximumQuoteAgeMs)
      if (snapshotFreshAgeMs <= maximumQuoteAgeMs && snapshotFreshAtEvaluation) {
        const mqttEvidence = buildObservedWebullTapeEvidenceFromManifest({
          feed: manifest.feed,
          symbol,
          sessionOpenAt: regularSession.openAt,
          sessionCloseAt: regularSession.closeAt,
          observedAt: typeof manifest.observedAt === 'string' ? manifest.observedAt : observedAt,
          maximumFreshAgeMs: snapshotFreshAgeMs,
          manifestWebull: streaming.webull,
        })
        if (Result.isSuccess(mqttEvidence) && mqttEvidence.success !== undefined) {
          webullTape = classifyWebullTapeContext({
            evidence: mqttEvidence.success,
            side: positionSide,
            iexQuote: { bid: quote.bidPrice, ask: quote.askPrice },
          })
        }
      }
    }
  }

  return {
    vwapPosture,
    recentBarMomentum: classifyAlignedMomentum(postFillBars, positionSide, endBarMs),
    recentVolumeParticipation: classifyAlignedVolumeParticipation(sessionSymbolBars, endBarMs),
    peerAlignment,
    spyBenchmarkAlignment,
    technicalEvidence,
    orderFlowEvidence,
    marketEvidence,
    ...(webullTape === undefined ? {} : { webullTape }),
  }
}

/** Projects verified MANAGE evidence into compact System One categorical state blocks (zero digits/hashes). */
export const buildJevExitAdviceEvidenceState = (facts: {
  readonly vwapPosture: JevExitAdviceVwapPosture
  readonly recentBarMomentum: JevExitAdviceMomentum
  readonly postPeakMomentum?: 'HOLDING_PEAK' | 'SHALLOW_PAUSE' | 'MULTI_BAR_REVERSAL' | 'SHARP_UNWIND' | 'UNAVAILABLE'
  readonly recentVolumeParticipation: JevExitAdviceVolumeParticipation
  readonly latestPrintAlignment: 'FAVORABLE' | 'NEUTRAL' | 'ADVERSE' | 'UNAVAILABLE'
  readonly spreadCondition: 'TIGHT' | 'NORMAL' | 'WIDE'
  readonly depthCondition: 'THIN' | 'ADEQUATE' | 'DEEP'
  readonly peerAlignment: JevExitAdvicePeerAlignment
  readonly spyBenchmarkAlignment: JevExitAdviceSpyAlignment
  readonly technicalEvidence: JevExitAdviceTechnicalEvidence
  readonly orderFlowEvidence: JevExitAdviceOrderFlowEvidence
  readonly marketEvidence: JevExitAdviceMarketEvidence
  readonly webullTape?: XenonWebullTapeContext
}) => ({
  tape: {
    vwapPosture: facts.vwapPosture,
    recentMomentum: facts.recentBarMomentum,
    ...(facts.postPeakMomentum === undefined ? {} : { postPeakMomentum: facts.postPeakMomentum }),
    volumeParticipation: facts.recentVolumeParticipation,
    latestPrintAlignment: facts.latestPrintAlignment,
    spreadCondition: facts.spreadCondition,
    depthCondition: facts.depthCondition,
    quoteDepthBalance: facts.orderFlowEvidence.quoteDepthBalance,
    fiveToOneMinutePath: facts.orderFlowEvidence.fiveToOneMinutePath,
    thirtyToFifteenMinutePath: facts.orderFlowEvidence.thirtyToFifteenMinutePath,
    latestOneMinuteMoveVsVolatility: facts.orderFlowEvidence.latestOneMinuteMoveVsVolatility,
    recentWindowRangeLocation: facts.orderFlowEvidence.recentWindowRangeLocation,
    latestPrintVsQuote: facts.orderFlowEvidence.latestPrintVsQuote,
    trailingTradeConfirmation: facts.orderFlowEvidence.trailingTradeConfirmation,
    trailingTradeActivity: facts.orderFlowEvidence.trailingTradeActivity,
    sampledQuoteFlowCoverage: facts.orderFlowEvidence.sampledQuoteFlowCoverage,
    sampledTradeFlowCoverage: facts.orderFlowEvidence.sampledTradeFlowCoverage,
    sampledQuoteOrderFlow: facts.orderFlowEvidence.sampledQuoteOrderFlow,
    sampledTradeTickFlow: facts.orderFlowEvidence.sampledTradeTickFlow,
  },
  technical: {
    minuteBarCoverage: facts.technicalEvidence.minuteBarCoverage,
    technicalAvailability: facts.technicalEvidence.technicalAvailability,
    trendAlignment: facts.technicalEvidence.trendAlignment,
    shortWindowVwapPosture: facts.technicalEvidence.shortWindowVwapPosture,
    oscillatorStretch: facts.technicalEvidence.oscillatorStretch,
    volatilityRegime: facts.technicalEvidence.volatilityRegime,
    secondFiveMinuteVwapPosture: facts.technicalEvidence.secondFiveMinuteVwapPosture,
    secondSessionVwapPosture: facts.technicalEvidence.secondSessionVwapPosture,
    secondTrendConfirmation: facts.technicalEvidence.secondTrendConfirmation,
    secondOscillatorPosture: facts.technicalEvidence.secondOscillatorPosture,
    secondVolatilityState: facts.technicalEvidence.secondVolatilityState,
    endDepthBalance: facts.technicalEvidence.endDepthBalance,
    endDepthCadence: facts.technicalEvidence.endDepthCadence,
  },
  market: {
    peerAlignment: facts.peerAlignment,
    peerCoverage: facts.marketEvidence.peerCoverage,
    peerRecentReversal: facts.marketEvidence.peerRecentReversal,
    peerGroupLeadership: facts.marketEvidence.peerGroupLeadership,
    spyBenchmarkAlignment: facts.spyBenchmarkAlignment,
    benchmarkRegime: facts.marketEvidence.benchmarkRegime,
    benchmarkSessionVwapDirection: facts.marketEvidence.benchmarkSessionVwapDirection,
    positionVsBenchmarkVwapAlignment: facts.marketEvidence.positionVsBenchmarkVwapAlignment,
    crossVenueBarDirection: facts.marketEvidence.crossVenueBarDirection,
    crossVenueBarAgreement: facts.marketEvidence.crossVenueBarAgreement,
  },
  ...(facts.webullTape === undefined ? {} : { webullTape: facts.webullTape }),
})
