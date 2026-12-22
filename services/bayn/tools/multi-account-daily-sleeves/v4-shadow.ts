import * as restate from '@restatedev/restate-sdk'
import { Result } from 'effect'

import { decideV4TicketExitReason } from './shadow-machines'
import { normalizeMarketCalendarResult } from '@/src/broker/alpaca/normalizers'
import { AccountStatus, OrderSide, ReconciliationStatus, type Fill } from '@/src/execution/contracts'
import type { EquityShortEligibility } from '@/src/execution/equity-short'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { oppositeAlphaBandCrossed } from '@/src/jev/exit'
import { JevPurpose, type JevPortfolio } from '@/src/jev/portfolio'
import { candidateJevProtocolV54Document, decodeJevProtocol, defaultJevProtocolDocument } from '@/src/jev/protocol'
import { BarPublicationPolicy } from '@/src/market-data/intraday/bar-publication'
import {
  buildTrailingBaseline,
  pureEtfCheckpointMinutes,
  trailingBaselineCoversQuery,
  type IntradayAlphaTrailingBaseline,
  type PriorSessionCheckpointSummary,
  type PriorSessionDailySummary,
} from '@/src/market-data/intraday/trailing-baseline'
import type { IntradayBar, IntradayQuote } from '@/src/market-data/intraday/model'
import type { StrategyMarketSnapshot, StreamingSnapshotManifest } from '@/src/market-data/streaming/snapshot'
import { quantityScale } from '@/src/quantity'
import { isIsoDate, type IsoDate } from '@/src/schemas'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { calculateSessionFees } from '@/src/strategy/execution-model/fees'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import {
  intradayAlphaBenchmarkSymbol,
  intradayAlphaNoiseAreaSymbols,
  intradayAlphaV4CandidateSymbols,
} from '@/src/strategy/intraday-alpha/constants'
import {
  actualAlphaProtectionPrices,
  makeIntradayAlphaFundedExitPlan,
  type IntradayAlphaFundedExitPlan,
  type IntradayAlphaFundingObservation,
} from '@/src/strategy/intraday-alpha/exit-plan'
import {
  IntradayAlphaPhase,
  decodeIntradayAlphaV4Policy,
  intradayAlphaEquityMarketProfile,
  intradayAlphaStrategyIdentity,
  makeIntradayAlphaTrailingBaselineQuery,
  makeIntradayAlphaV4Policy,
  type IntradayAlphaV4PolicyMaterial,
} from '@/src/strategy/intraday-alpha/policy'
import {
  allocateInverseAtrSideWeights,
  extractIntradayAlphaCandidates,
  rankV4ReversionCandidates,
  resolveAlphaSessionContext,
  selectIntradayAlphaLegs,
  selectV4ReversionLegs,
  type SelectedAlphaLeg,
} from '@/src/strategy/intraday-alpha/signals'
import { utcDateFromEpochMillis, utcInstantFromEpochMillis } from '@/src/time'
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import type { Quotes } from './intraday-shadow/book'
import { barDelayMs, closeTime, minuteMs, pack, quoteWindowMs, unpack } from './intraday-shadow/data'
import type { ShadowSession, V4AssetShortInfo } from './intraday-shadow/market'
import { ShadowQuoteError, type QuoteRead, type ShadowQuote } from './intraday-shadow/quotes'

export const v4ShadowService = 'BaynV4Shadow' as const
export const v4ShadowKey = 'iex' as const

const preOpenWarmupMs = 20 * minuteMs
const postCloseAuditDelayMs = 20 * minuteMs
const historySessionsLimit = 20
const priorCalendarSessionsNeeded = 15
const shadowAccountId = 'bayn-v4-shadow-93k'
const noRetry = { maxRetryAttempts: 1 }
const alarmSerde = restate.serde.json.schema<number>({ type: 'integer' })
const sessionInputSerde = restate.serde.json.schema<{ session: string }>({
  type: 'object',
  additionalProperties: false,
  required: ['session'],
  properties: { session: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
})
const optionalSessionInputSerde = restate.serde.json.schema<{ session?: string }>({
  type: 'object',
  additionalProperties: false,
  properties: { session: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
})

const digest = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))
const before = (a: string, b: string): boolean => Date.parse(a) < Date.parse(b)
const sameTime = (a: string, b: string): boolean => Date.parse(a) === Date.parse(b)

const priceToMicros = (price: number, rounding: 'UP' | 'DOWN' | 'NEAREST' = 'NEAREST'): bigint => {
  const scaled = price * 1_000_000
  if (rounding === 'UP') return BigInt(Math.ceil(scaled - 1e-9))
  if (rounding === 'DOWN') return BigInt(Math.floor(scaled + 1e-9))
  return BigInt(Math.round(scaled))
}

const formatNYWallTime = (sessionMinutes: 210 | 390): { readonly open: string; readonly close: string } => ({
  open: '09:30',
  close: sessionMinutes === 210 ? '13:00' : '16:00',
})

const sharedProtocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
export const v4ShadowCanonicalPolicy = Result.getOrThrow(
  decodeIntradayAlphaV4Policy(makeIntradayAlphaV4Policy(sharedProtocol)),
)
const v4Identity = Result.getOrThrow(intradayAlphaStrategyIdentity(v4ShadowCanonicalPolicy))
export const v4AllSymbols: readonly string[] = Object.freeze(
  [...new Set([...intradayAlphaV4CandidateSymbols, intradayAlphaBenchmarkSymbol])].sort(),
)

export interface V4ShadowTurnConfig {
  readonly turnId: string
  readonly minimumSessionMinutes: 210 | 390
  readonly entryStartMinuteFromOpen: number
  readonly entryEndMinuteFromOpen: number
  readonly flattenMinuteFromOpen: number
  readonly minimumSessionBars: number
  readonly minimumRecent15MinBars: number
  readonly targetPairs: number
  readonly sideGrossWeight: number
  readonly maximumWeightPerLeg: number
  readonly weightPrevClose: number
  readonly weightPrev2Close: number
  readonly weightSessionOpen: number
  readonly protectiveStopBps: number
  readonly profitTargetBps: number
}

export interface V4ShadowVariantConfig {
  readonly id: string
  readonly kind: 'production-v4' | 'parameterized-v5'
  readonly equitySymbols: readonly string[]
  readonly shadowEquityMicros: string
  readonly maxSymbolNotionalMicros: string
  readonly maxGrossNotionalMicros: string
  readonly entryCollarBps: number
  readonly sleeve1: {
    readonly enabled: boolean
    readonly bandMultiplier: 1.2 | 1.4
    readonly sleeveGrossWeight: number
    readonly maximumWeightPerLeg: number
    readonly maxEntriesPerSymbolPerSession: number
    readonly stopAtrMultiple: number
    readonly minimumStopBps: number
    readonly maximumStopBps: number
    readonly stopLimitAtrMultiple: number
    readonly minimumStopLimitBps: number
    readonly maximumStopLimitBps: number
    readonly profitTargetBps: number
    readonly oppositeBandExit: boolean
    readonly flattenBeforeCloseMinutes: number
    readonly lastEntryMinutesBeforeClose: number
  }
  readonly sleeve2Turns: readonly V4ShadowTurnConfig[]
}

const canonicalSleeve1Config = Object.freeze({
  enabled: true,
  bandMultiplier: v4ShadowCanonicalPolicy.noiseArea.bandMultiplier as 1.2 | 1.4,
  sleeveGrossWeight: v4ShadowCanonicalPolicy.noiseArea.sleeveGrossWeight,
  maximumWeightPerLeg: v4ShadowCanonicalPolicy.noiseArea.maximumWeightPerLeg,
  maxEntriesPerSymbolPerSession: v4ShadowCanonicalPolicy.noiseArea.maxEntriesPerSymbolPerSession,
  stopAtrMultiple: v4ShadowCanonicalPolicy.noiseArea.stopAtrMultiple,
  minimumStopBps: v4ShadowCanonicalPolicy.noiseArea.minimumStopBps,
  maximumStopBps: v4ShadowCanonicalPolicy.noiseArea.maximumStopBps,
  stopLimitAtrMultiple: v4ShadowCanonicalPolicy.noiseArea.stopLimitAtrMultiple,
  minimumStopLimitBps: v4ShadowCanonicalPolicy.noiseArea.minimumStopLimitBps,
  maximumStopLimitBps: v4ShadowCanonicalPolicy.noiseArea.maximumStopLimitBps,
  profitTargetBps: v4ShadowCanonicalPolicy.noiseArea.profitTargetBps,
  oppositeBandExit: true,
  flattenBeforeCloseMinutes: v4ShadowCanonicalPolicy.noiseArea.flattenBeforeCloseMinutes,
  lastEntryMinutesBeforeClose: v4ShadowCanonicalPolicy.noiseArea.lastEntryMinutesBeforeClose,
})

const canonicalRev = v4ShadowCanonicalPolicy.afternoonReversion

export const defaultV4ShadowVariant: V4ShadowVariantConfig = Object.freeze({
  id: 'v4-baseline',
  kind: 'production-v4',
  equitySymbols: v4ShadowCanonicalPolicy.equitySymbols,
  shadowEquityMicros: '93000000000',
  maxSymbolNotionalMicros: '40000000000',
  maxGrossNotionalMicros: '180000000000',
  entryCollarBps: v4ShadowCanonicalPolicy.entryLimitSlippageBps,
  sleeve1: canonicalSleeve1Config,
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1330',
      minimumSessionMinutes: canonicalRev.minimumSessionMinutes as 210 | 390,
      entryStartMinuteFromOpen: canonicalRev.entryStartMinuteFromOpen,
      entryEndMinuteFromOpen: canonicalRev.entryEndMinuteFromOpen,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: canonicalRev.targetPairs,
      sideGrossWeight: canonicalRev.sideGrossWeight,
      maximumWeightPerLeg: canonicalRev.maximumWeightPerLeg,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

export const v4TwoPairScaledVariant: V4ShadowVariantConfig = Object.freeze({
  id: 'v4-2pair-130',
  kind: 'parameterized-v5',
  equitySymbols: v4ShadowCanonicalPolicy.equitySymbols,
  shadowEquityMicros: '93000000000',
  maxSymbolNotionalMicros: '40000000000',
  maxGrossNotionalMicros: '180000000000',
  entryCollarBps: v4ShadowCanonicalPolicy.entryLimitSlippageBps,
  sleeve1: canonicalSleeve1Config,
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1330',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: canonicalRev.entryStartMinuteFromOpen,
      entryEndMinuteFromOpen: canonicalRev.entryEndMinuteFromOpen,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.65,
      maximumWeightPerLeg: 0.43,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

export const v4StaggeredTwoPairVariant: V4ShadowVariantConfig = Object.freeze({
  id: 'v4-staggered-2pair',
  kind: 'parameterized-v5',
  equitySymbols: v4ShadowCanonicalPolicy.equitySymbols,
  shadowEquityMicros: '93000000000',
  maxSymbolNotionalMicros: '40000000000',
  maxGrossNotionalMicros: '180000000000',
  entryCollarBps: v4ShadowCanonicalPolicy.entryLimitSlippageBps,
  sleeve1: canonicalSleeve1Config,
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1330',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: canonicalRev.entryStartMinuteFromOpen,
      entryEndMinuteFromOpen: canonicalRev.entryEndMinuteFromOpen,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.325,
      maximumWeightPerLeg: 0.25,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
    Object.freeze({
      turnId: 'afternoon-1430',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: 299,
      entryEndMinuteFromOpen: 304,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: 240,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.325,
      maximumWeightPerLeg: 0.25,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

// Isolate the final hour on Jev's single names. One decision after the 14:59 bar,
// with at most a quarter of the independent shadow balance on each leg.
export const jevPowerHourVariant: V4ShadowVariantConfig = Object.freeze({
  ...v4TwoPairScaledVariant,
  id: 'jev-power-hour-100',
  equitySymbols: Object.freeze(
    candidateJevProtocolV54Document.candidateSymbols.filter((s) => v4ShadowCanonicalPolicy.equitySymbols.includes(s)),
  ),
  maxGrossNotionalMicros: v4TwoPairScaledVariant.shadowEquityMicros,
  sleeve1: Object.freeze({ ...canonicalSleeve1Config, enabled: false }),
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1500',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: 329,
      entryEndMinuteFromOpen: 329,
      flattenMinuteFromOpen: 385,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.5,
      maximumWeightPerLeg: 0.25,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: 250,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

export const v4ShadowVariants: readonly V4ShadowVariantConfig[] = Object.freeze([
  defaultV4ShadowVariant,
  v4TwoPairScaledVariant,
  v4StaggeredTwoPairVariant,
  jevPowerHourVariant,
])

const controlPrograms = [
  jevPrograms.JEV_V55,
  jevPrograms.JEV_V54,
  jevPrograms.JEV_V53,
  jevPrograms.JEV_V52,
  jevPrograms.JEV_V50,
  jevPrograms.JEV_V49,
] as const

const policyRule = {
  version: 'bayn.intraday-alpha.v4-shadow.v1' as const,
  controls: controlPrograms.map(({ cohort, strategyProtocol }) => ({ cohort, strategyProtocol })),
  candidateSchemaVersion: v4ShadowCanonicalPolicy.schemaVersion,
  candidateParameterHash: v4Identity.strategy.parameterHash,
  candidateProtocol: v4Identity.protocolHash,
  variants: v4ShadowVariants,
  historySessions: historySessionsLimit,
  quoteWindowMs,
  feeModel: intradayExecutionModel.fees.scheduleVersion,
  evaluationScope: 'live-read-only-intraday-shadow' as const,
}

export const v4ShadowPolicy = { ...policyRule, hash: digest(policyRule) } as const

export interface V4ShadowMarket {
  readonly revision: string
  readonly calendar: (start: string, end: string, signal: AbortSignal) => Promise<readonly ShadowSession[]>
  readonly dailyOhlc: (
    symbols: readonly string[],
    start: string,
    end: string,
    signal: AbortSignal,
  ) => Promise<readonly PriorSessionDailySummary[]>
  readonly noiseHistory: (
    priorSessions: readonly ShadowSession[],
    signal: AbortSignal,
  ) => Promise<{
    readonly dailyRows: readonly PriorSessionDailySummary[]
    readonly checkpointRows: readonly PriorSessionCheckpointSummary[]
  }>
  readonly bars: (
    day: ShadowSession,
    symbols: readonly string[],
    afterMinute: number,
    throughMinute: number,
    signal: AbortSignal,
  ) => Promise<Panel>
  readonly shortableAssets: (
    symbols: readonly string[],
    signal: AbortSignal,
  ) => Promise<Readonly<Record<string, V4AssetShortInfo>>>
  readonly indications: (symbols: readonly string[], signal: AbortSignal) => Promise<Quotes>
  readonly quotes: (
    symbols: readonly string[],
    afterMs: number,
    throughMs: number,
    signal: AbortSignal,
    use: QuoteRead,
  ) => Promise<Quotes>
  readonly audit: (
    symbols: readonly string[],
    afterMs: number,
    throughMs: number,
    signal: AbortSignal,
  ) => Promise<Quotes>
}

export type V4ShadowSleeve = 'NOISE_AREA_TREND' | 'MIDDAY_REVERSION'
export type V4ShadowExitReason = 'PROFIT_TARGET' | 'PROTECTIVE_STOP' | 'OPPOSITE_BAND' | 'TIMED_FLATTEN'

export interface V4ShadowQuoteMark {
  readonly status: 'filled' | 'collar_miss' | 'missing_quote' | 'quote_failure'
  readonly quote: ShadowQuote | null
  readonly fillPriceMicros: string | null
  readonly midPriceMicros: string | null
  readonly spreadCostMicros: string | null
  readonly collarSlackBps: number | null
  readonly stopCollarPass: boolean | null
}

export interface V4ShadowEntryProposal {
  readonly ticketId: string
  readonly variantId: string
  readonly sleeve: V4ShadowSleeve
  readonly turnId: string | null
  readonly symbol: string
  readonly direction: 'LONG' | 'SHORT'
  readonly decidedMinute: number
  readonly flattenMinute: number
  readonly shares: string
  readonly quantityAtoms: string
  readonly entryLimitMicros: string
  readonly barCloseMicros: string
  readonly plan: IntradayAlphaFundedExitPlan
}

export interface V4ShadowExitProposal {
  readonly ticketId: string
  readonly variantId: string
  readonly symbol: string
  readonly direction: 'LONG' | 'SHORT'
  readonly reason: V4ShadowExitReason
  readonly decidedMinute: number
}

export interface V4ShadowCut {
  readonly minute: number
  readonly at: number
  readonly entries: readonly V4ShadowEntryProposal[]
  readonly exits: readonly V4ShadowExitProposal[]
}

export interface V4ShadowTicket {
  readonly ticketId: string
  readonly variantId: string
  readonly sleeve: V4ShadowSleeve
  readonly turnId: string | null
  readonly symbol: string
  readonly direction: 'LONG' | 'SHORT'
  readonly decidedMinute: number
  readonly decidedAt: number
  readonly flattenMinute: number
  readonly shares: string
  readonly quantityAtoms: string
  readonly entryLimitMicros: string
  readonly barCloseMicros: string
  readonly plan: IntradayAlphaFundedExitPlan
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
  readonly iexEntry: V4ShadowQuoteMark
  readonly exitReason: V4ShadowExitReason | null
  readonly exitDecidedMinute: number | null
  readonly exitDecidedAt: number | null
  readonly iexExit: V4ShadowQuoteMark | null
  readonly open: boolean
}

export interface V4ShadowJournal {
  readonly session: string
  readonly minutes: 210 | 390
  readonly openMs: number
  readonly warmedUpBeforeOpen: boolean
  readonly baselineHash: string
  readonly revision: string
  readonly lastMinute: number
  readonly evaluatedTicks: number
  readonly missedDecisionWindows: number
  readonly barExpected: number
  readonly barMissing: number
  readonly cuts: readonly {
    readonly minute: number
    readonly at: number
    readonly entries: number
    readonly exits: number
  }[]
  readonly tickets: readonly V4ShadowTicket[]
  readonly takenSleeve1ByVariant: Readonly<Record<string, Readonly<Record<string, number>>>>
  readonly completedTurnsByVariant: Readonly<Record<string, readonly string[]>>
}

export interface V4ShadowWindow {
  readonly day: ShadowSession
  readonly previous: readonly ShadowSession[]
  readonly nextOpenAt: string | null
}

export interface V4ShadowFeedMetrics {
  readonly proposedLegs: number
  readonly filledLegs: number
  readonly closedLegs: number
  readonly unresolvedExits: number
  readonly collarMisses: number
  readonly missingQuotes: number
  readonly fillRateBps: number | null
  readonly turnoverMicros: string
  readonly grossPnlMicros: string
  readonly spreadCostMicros: string
  readonly feesMicros: string
  readonly netPnlMicros: string
  readonly displayedNetPnlMicros: string | null
  readonly stressed1bpNetMicros: string
  readonly stressed2bpNetMicros: string
  readonly stressed5bpNetMicros: string
}

export interface V4ShadowSleeveBreakdown {
  readonly sleeve: V4ShadowSleeve
  readonly iex: V4ShadowFeedMetrics
  readonly sip: V4ShadowFeedMetrics
  readonly sipUncapped: V4ShadowFeedMetrics
}

export interface V4ShadowVariantSummary {
  readonly variantId: string
  readonly kind: V4ShadowVariantConfig['kind']
  readonly iex: V4ShadowFeedMetrics
  readonly sip: V4ShadowFeedMetrics
  readonly sipUncapped: V4ShadowFeedMetrics
  readonly bySleeve: readonly V4ShadowSleeveBreakdown[]
}

export type V4ShadowSipAuditMap = Readonly<Record<string, ShadowQuote | null>>

export interface V4ShadowSessionReceipt {
  readonly schemaVersion: 'bayn.v4-shadow-session-receipt.v1'
  readonly date: string
  readonly openAt: string
  readonly closeAt: string
  readonly nextOpenAt: string | null
  readonly minutes: 210 | 390
  readonly policy: string
  readonly revision: string
  readonly warmedUpBeforeOpen: boolean
  readonly evaluatedTicks: number
  readonly missedDecisionWindows: number
  readonly evaluationComplete: boolean
  readonly auditComplete: boolean
  readonly auditedAt: string
  readonly baselineHash: string
  readonly evidenceHash: string
  readonly barCoverage: { readonly expected: number; readonly missing: number }
  readonly primaryVariantId: string
  readonly primary: V4ShadowVariantSummary
  readonly variants: readonly V4ShadowVariantSummary[]
}

export const sipAuditKey = (symbol: string, at: number): string => `${symbol}@${at}`

export const buildV4ShadowSnapshot = (input: {
  readonly day: ShadowSession
  readonly throughMinute: number
  readonly observedAtMs: number
  readonly panel: Panel
  readonly indications: Quotes
}): StrategyMarketSnapshot => {
  const { day, throughMinute, observedAtMs, panel, indications } = input
  const wall = formatNYWallTime(day.minutes)
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(
      [
        {
          date: day.session as IsoDate,
          open: wall.open,
          close: wall.close,
          session_open: '0400',
          session_close: '2000',
        },
      ],
      {
        start: day.session as IsoDate,
        end: day.session as IsoDate,
      },
    ),
  )
  const rangeStartAt = utcInstantFromEpochMillis(day.openMs)
  const rangeEndAt = utcInstantFromEpochMillis(day.openMs + (throughMinute + 1) * minuteMs)
  const observedAt = utcInstantFromEpochMillis(observedAtMs)

  const bars: IntradayBar[] = []
  let offsetCounter = 1
  for (const symbol of v4AllSymbols) {
    const series = panel[symbol]
    if (series === undefined) continue
    const limit = Math.min(series.length, throughMinute + 1)
    for (let m = 0; m < limit; m++) {
      const bar = series[m]
      if (bar === null || bar === undefined) continue
      const barStartMs = day.openMs + m * minuteMs
      bars.push({
        provider: 'alpaca',
        universeId: intradayAlphaEquityMarketProfile.universeId,
        universeSymbolHash: intradayAlphaEquityMarketProfile.universeSymbolHash,
        feed: 'iex',
        marketSession: 'regular',
        delayClass: 'real_time_exchange_only',
        symbol,
        eventAt: utcInstantFromEpochMillis(barStartMs),
        ingestedAt: utcInstantFromEpochMillis(barStartMs + minuteMs),
        sourceTopic: intradayAlphaEquityMarketProfile.sourceTopics.bars,
        sourcePartition: 0,
        sourceOffset: String(offsetCounter++),
        schemaVersion: 1,
        channel: 'bars',
        final: true,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        vwap: bar.vwap,
        tradeCount: null,
      })
    }
  }

  const latestQuotes: Record<string, IntradayQuote> = {}
  const quotes: IntradayQuote[] = []
  for (const symbol of v4AllSymbols) {
    const q = indications[symbol]
    if (q === null || q === undefined) continue
    const quoteRecord: IntradayQuote = {
      provider: 'alpaca',
      universeId: intradayAlphaEquityMarketProfile.universeId,
      universeSymbolHash: intradayAlphaEquityMarketProfile.universeSymbolHash,
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt: q.at,
      ingestedAt: observedAt,
      sourceTopic: intradayAlphaEquityMarketProfile.sourceTopics.quotes,
      sourcePartition: 0,
      sourceOffset: String(offsetCounter++),
      schemaVersion: 1,
      bidPrice: q.bid,
      bidSize: q.bidSize,
      askPrice: q.ask,
      askSize: q.askSize,
    }
    latestQuotes[symbol] = quoteRecord
    quotes.push(quoteRecord)
  }

  const snapshotId = sha256(JSON.stringify([day.session, throughMinute, observedAt, bars.length, quotes.length]))
  return {
    manifest: {
      schemaVersion: 'bayn.streaming-market-snapshot.v1',
      snapshotId,
      contentHash: snapshotId,
      sessionDate: day.session as IsoDate,
      calendar,
      rangeStartAt,
      rangeEndAt,
      observedAt,
      finalizedAt: observedAt,
      universeId: intradayAlphaEquityMarketProfile.universeId,
      universeSymbolHash: intradayAlphaEquityMarketProfile.universeSymbolHash,
      universe: intradayAlphaEquityMarketProfile.universe,
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      sourceTopics: intradayAlphaEquityMarketProfile.sourceTopics,
      maximumQuoteAgeMs: sharedProtocol.maximumQuoteAgeMs,
      minimumWatermarkLagMs: 0,
      lineages: [],
      excludedCandidates: [],
      streaming: {
        schemaVersion: 'bayn.streaming-input-cut.v1',
        barPublicationPolicy: BarPublicationPolicy.ObservedHistory,
        bootstrap: {
          schemaVersion: 'bayn.kafka-bootstrap-evidence.v1',
          bootstrapServers: ['shadow-iex'],
          topics: [],
          capturedAt: observedAt,
        } as unknown as StrategyMarketSnapshot['manifest']['streaming'] extends { readonly bootstrap: infer B }
          ? B
          : never,
        positions: [],
        sequence: throughMinute + 1,
        records: [],
        features: [],
      },
    } as unknown as StreamingSnapshotManifest,
    bars,
    quotes,
    trades: [],
    latestQuotes,
  }
}

export const buildShortEligibilityMap = (
  accountId: string,
  assets: Readonly<Record<string, V4AssetShortInfo>>,
  observedAt: string,
): Readonly<Record<string, EquityShortEligibility>> => {
  const accountHash = sha256(`v4-shadow-account:${accountId}`)
  const configurationHash = sha256(`v4-shadow-config:${accountId}:margin-short`)
  const out: Record<string, EquityShortEligibility> = {}
  for (const [symbol, info] of Object.entries(assets)) {
    out[symbol] = {
      schemaVersion: 'bayn.equity-short-eligibility.v1',
      accountId,
      symbol,
      accountHash,
      configurationHash,
      assetHash: info.assetHash,
      accountObservedAt: observedAt,
      configurationObservedAt: observedAt,
      assetObservedAt: info.observedAt,
      accountActive: true,
      shortingEnabled: true,
      noShorting: false,
      assetActive: info.assetActive,
      tradable: info.tradable,
      marginable: info.marginable,
      shortable: info.shortable,
      easyToBorrow: info.easyToBorrow,
    }
  }
  return Object.freeze(out)
}

const makeShadowFundingObservation = (input: {
  readonly snapshot: StrategyMarketSnapshot
  readonly trailingBaseline: IntradayAlphaTrailingBaseline
  readonly observedAt: string
  readonly equityMicros: string
  readonly occupiedSymbols: readonly string[]
}): IntradayAlphaFundingObservation => {
  const { snapshot, trailingBaseline, observedAt, equityMicros, occupiedSymbols } = input
  const hash = sha256(JSON.stringify([snapshot.manifest.snapshotId, observedAt, equityMicros, occupiedSymbols]))
  const portfolio: JevPortfolio = {
    purpose: JevPurpose.Entry,
    brokerState: {
      account: {
        schemaVersion: 'bayn.paper-account-snapshot.v2',
        accountId: shadowAccountId,
        status: AccountStatus.Active,
        currency: 'USD',
        equityMicros,
        cashMicros: equityMicros,
        buyingPowerMicros: (BigInt(equityMicros) * 2n).toString(),
        cryptoFeeTier: null,
        observedAt,
      },
      positions: occupiedSymbols.map((symbol) => ({
        schemaVersion: 'bayn.position.v2',
        accountId: shadowAccountId,
        symbol,
        quantityAtoms: quantityScale.toString(),
        averageEntryPriceMicros: '100000000',
        costBasisMicros: '100000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '100000000',
        unrealizedPnlMicros: '0',
        observedAt,
      })),
      positionsObservedAt: observedAt,
      orders: [],
      ordersObservedAt: observedAt,
      unknownOrderCount: 0,
      reconciliation: {
        schemaVersion: 'bayn.paper-reconciliation.v1',
        reconciliationId: hash,
        accountId: shadowAccountId,
        expectedHash: hash,
        observedHash: hash,
        contentHash: hash,
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: observedAt,
      },
      accountingHash: hash,
    },
  }
  return {
    snapshot,
    portfolio,
    observedAt,
    contentHash: hash,
    trailingBaseline,
  }
}

const planEntryLimitMicros = (plan: IntradayAlphaFundedExitPlan): bigint =>
  'minimumEntryPriceMicros' in plan.levels
    ? BigInt(plan.levels.minimumEntryPriceMicros)
    : BigInt(plan.levels.maximumEntryPriceMicros)

const planNotionalMicros = (plan: IntradayAlphaFundedExitPlan): bigint => {
  const qty = BigInt(plan.maximumQuantityAtoms)
  const price = planEntryLimitMicros(plan)
  return (qty * price + quantityScale - 1n) / quantityScale
}

const capLegToLimits = (
  leg: SelectedAlphaLeg,
  variant: V4ShadowVariantConfig,
  symbolOpenMicros: bigint,
  remainingGrossMicros: bigint,
): SelectedAlphaLeg | null => {
  const equity = BigInt(variant.shadowEquityMicros)
  const symCap = BigInt(variant.maxSymbolNotionalMicros) - symbolOpenMicros
  const allowedNotional = symCap < remainingGrossMicros ? symCap : remainingGrossMicros
  if (equity <= 0n || allowedNotional <= 0n) return null
  const maxAllowedWeight = Number((allowedNotional * 1_000_000n) / equity) / 1_000_000
  const cappedWeight = Math.min(leg.targetWeight, maxAllowedWeight)
  if (cappedWeight <= 0) return null
  return cappedWeight === leg.targetWeight ? leg : { ...leg, targetWeight: cappedWeight }
}

const fundMatchedPairs = (input: {
  readonly policy: IntradayAlphaV4PolicyMaterial
  readonly observation: IntradayAlphaFundingObservation
  readonly legs: readonly SelectedAlphaLeg[]
  readonly variant: V4ShadowVariantConfig
  readonly sideGrossWeight: number
  readonly maximumWeightPerLeg: number
  readonly openBySymbol: ReadonlyMap<string, bigint>
  readonly openGrossMicros: bigint
}): readonly { readonly leg: SelectedAlphaLeg; readonly plan: IntradayAlphaFundedExitPlan }[] => {
  const { policy, observation, legs, variant, sideGrossWeight, maximumWeightPerLeg, openBySymbol, openGrossMicros } =
    input
  const maxGross = BigInt(variant.maxGrossNotionalMicros)
  const availableGross = maxGross > openGrossMicros ? maxGross - openGrossMicros : 0n
  if (availableGross <= 0n) return []

  const equity = BigInt(variant.shadowEquityMicros)
  const maxEffectiveSideGross = Math.min(
    sideGrossWeight,
    Number(((availableGross / 2n) * 1_000_000n) / equity) / 1_000_000,
  )
  if (maxEffectiveSideGross <= 0) return []

  const fundOne = (leg: SelectedAlphaLeg): IntradayAlphaFundedExitPlan | null => {
    const symOpen = openBySymbol.get(leg.symbol) ?? 0n
    const capped = capLegToLimits(leg, variant, symOpen, availableGross)
    if (capped === null) return null
    const res = makeIntradayAlphaFundedExitPlan({ policy, observation, leg: capped })
    if (Result.isFailure(res) || res.success === null) return null
    return res.success.plan
  }

  const fundedInitial: { readonly leg: SelectedAlphaLeg; readonly plan: IntradayAlphaFundedExitPlan }[] = []
  for (const leg of legs) {
    const plan = fundOne(leg)
    if (plan !== null) fundedInitial.push({ leg, plan })
  }
  const fundedLongs = fundedInitial.filter((x) => x.leg.direction === 'LONG')
  const fundedShorts = fundedInitial.filter((x) => x.leg.direction === 'SHORT')
  const pairs = Math.min(fundedLongs.length, fundedShorts.length)
  if (pairs === 0) return []

  const totalNotional = fundedInitial.reduce((sum, x) => sum + planNotionalMicros(x.plan), 0n)
  if (pairs * 2 === legs.length && totalNotional <= availableGross) {
    return fundedInitial
  }

  const keptLongs = fundedLongs.slice(0, pairs).map((x) => x.leg)
  const keptShorts = fundedShorts.slice(0, pairs).map((x) => x.leg)
  const effectiveSideGross = Math.min(maxEffectiveSideGross, pairs * maximumWeightPerLeg)
  if (effectiveSideGross <= 0) return []
  const longWeights = allocateInverseAtrSideWeights(
    keptLongs.map((leg) => ({ symbol: leg.symbol, atr14Ratio: leg.atr14Ratio ?? 0 })),
    effectiveSideGross,
    maximumWeightPerLeg,
  )
  const shortWeights = allocateInverseAtrSideWeights(
    keptShorts.map((leg) => ({ symbol: leg.symbol, atr14Ratio: leg.atr14Ratio ?? 0 })),
    effectiveSideGross,
    maximumWeightPerLeg,
  )
  const rebalanced: { readonly leg: SelectedAlphaLeg; readonly plan: IntradayAlphaFundedExitPlan }[] = []
  let sumNotional = 0n
  for (const leg of [...keptLongs, ...keptShorts]) {
    const weight = (leg.direction === 'LONG' ? longWeights : shortWeights).get(leg.symbol)
    if (weight === undefined || weight <= 0) return []
    const plan = fundOne({ ...leg, targetWeight: weight })
    if (plan === null) return []
    sumNotional += planNotionalMicros(plan)
    rebalanced.push({ leg: { ...leg, targetWeight: weight }, plan })
  }
  return sumNotional <= availableGross ? rebalanced : []
}

const isEntryTickForVariants = (
  day: ShadowSession,
  minute: number,
  journal: V4ShadowJournal,
  variants: readonly V4ShadowVariantConfig[],
): boolean => {
  const elapsed = minute + 1
  const isSleeve1Checkpoint = pureEtfCheckpointMinutes.some((cp) => cp === elapsed) && elapsed <= day.minutes - 30
  for (const variant of variants) {
    if (isSleeve1Checkpoint && variant.sleeve1.enabled) {
      const taken = journal.takenSleeve1ByVariant[variant.id] ?? {}
      if (
        intradayAlphaNoiseAreaSymbols.some((sym) => (taken[sym] ?? 0) < variant.sleeve1.maxEntriesPerSymbolPerSession)
      ) {
        return true
      }
    }
    const completed = journal.completedTurnsByVariant[variant.id] ?? []
    for (const turn of variant.sleeve2Turns) {
      if (
        day.minutes >= turn.minimumSessionMinutes &&
        !completed.includes(turn.turnId) &&
        minute >= turn.entryStartMinuteFromOpen &&
        minute <= turn.entryEndMinuteFromOpen
      ) {
        return true
      }
    }
  }
  return false
}

export const v4EntryShortCheckSymbols = (
  day: ShadowSession,
  minute: number,
  journal: V4ShadowJournal,
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
): readonly string[] => {
  const elapsed = minute + 1
  const isSleeve1Checkpoint = pureEtfCheckpointMinutes.some((cp) => cp === elapsed) && elapsed <= day.minutes - 30
  const needed = new Set<string>()
  for (const variant of variants) {
    if (isSleeve1Checkpoint && variant.sleeve1.enabled) {
      const taken = journal.takenSleeve1ByVariant[variant.id] ?? {}
      for (const sym of intradayAlphaNoiseAreaSymbols) {
        if ((taken[sym] ?? 0) < variant.sleeve1.maxEntriesPerSymbolPerSession) needed.add(sym)
      }
    }
    const completed = journal.completedTurnsByVariant[variant.id] ?? []
    for (const turn of variant.sleeve2Turns) {
      if (
        day.minutes >= turn.minimumSessionMinutes &&
        !completed.includes(turn.turnId) &&
        minute >= turn.entryStartMinuteFromOpen &&
        minute <= turn.entryEndMinuteFromOpen
      ) {
        for (const sym of variant.equitySymbols) needed.add(sym)
      }
    }
  }
  return [...needed].sort()
}

export const v4NextDueMinute = (
  day: ShadowSession,
  afterMinute: number,
  journal: V4ShadowJournal,
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
): number | null => {
  const lastTradableMinute = day.minutes - 2
  if (afterMinute >= lastTradableMinute) return null
  if (journal.tickets.some((t) => t.open)) {
    return afterMinute + 1
  }
  for (let m = afterMinute + 1; m <= lastTradableMinute; m++) {
    if (isEntryTickForVariants(day, m, journal, variants)) {
      return m
    }
  }
  return null
}

export const v4DueTimeForMinute = (day: ShadowSession, minute: number): number =>
  day.openMs + (minute + 1) * minuteMs + barDelayMs

const evaluateQuoteMark = (
  direction: 'LONG' | 'SHORT',
  kind: 'entry' | 'exit',
  quote: ShadowQuote | null | undefined,
  opts: {
    readonly entryLimitMicros?: bigint
    readonly stopLimitMicros?: bigint
    readonly quoteFailed?: boolean
  } = {},
): V4ShadowQuoteMark => {
  if (opts.quoteFailed === true) {
    return {
      status: 'quote_failure',
      quote: null,
      fillPriceMicros: null,
      midPriceMicros: null,
      spreadCostMicros: null,
      collarSlackBps: null,
      stopCollarPass: null,
    }
  }
  if (quote === null || quote === undefined) {
    return {
      status: 'missing_quote',
      quote: null,
      fillPriceMicros: null,
      midPriceMicros: null,
      spreadCostMicros: null,
      collarSlackBps: null,
      stopCollarPass: null,
    }
  }
  const bidMicros = priceToMicros(quote.bid, 'DOWN')
  const askMicros = priceToMicros(quote.ask, 'UP')
  const midMicros = (bidMicros + askMicros) / 2n
  const isBuy = (kind === 'entry' && direction === 'LONG') || (kind === 'exit' && direction === 'SHORT')
  const touchMicros = isBuy ? askMicros : bidMicros
  const spreadCostPerShare = isBuy ? touchMicros - midMicros : midMicros - touchMicros

  if (kind === 'entry' && opts.entryLimitMicros !== undefined) {
    const limit = opts.entryLimitMicros
    const pass = direction === 'LONG' ? touchMicros <= limit : touchMicros >= limit
    const slackBps =
      limit > 0n ? Number(((direction === 'LONG' ? limit - touchMicros : touchMicros - limit) * 10_000n) / limit) : null
    return {
      status: pass ? 'filled' : 'collar_miss',
      quote,
      fillPriceMicros: touchMicros.toString(),
      midPriceMicros: midMicros.toString(),
      spreadCostMicros: spreadCostPerShare.toString(),
      collarSlackBps: slackBps,
      stopCollarPass: null,
    }
  }

  let stopCollarPass: boolean | null = null
  if (kind === 'exit' && opts.stopLimitMicros !== undefined) {
    stopCollarPass = direction === 'LONG' ? touchMicros >= opts.stopLimitMicros : touchMicros <= opts.stopLimitMicros
  }
  return {
    status: 'filled',
    quote,
    fillPriceMicros: touchMicros.toString(),
    midPriceMicros: midMicros.toString(),
    spreadCostMicros: spreadCostPerShare.toString(),
    collarSlackBps: null,
    stopCollarPass,
  }
}

export const evaluateV4ShadowTick = (input: {
  readonly day: ShadowSession
  readonly throughMinute: number
  readonly observedAtMs: number
  readonly panel: Panel
  readonly baseline: IntradayAlphaTrailingBaseline
  readonly indications: Quotes
  readonly shortableAssets: Readonly<Record<string, V4AssetShortInfo>>
  readonly journal: V4ShadowJournal
  readonly variants?: readonly V4ShadowVariantConfig[]
}): V4ShadowCut => {
  const { day, throughMinute, observedAtMs, panel, baseline, indications, shortableAssets, journal } = input
  const variants = input.variants ?? v4ShadowVariants
  const observedAt = utcInstantFromEpochMillis(observedAtMs)
  const snapshot = buildV4ShadowSnapshot({ day, throughMinute, observedAtMs, panel, indications })
  const shortEligibility = buildShortEligibilityMap(shadowAccountId, shortableAssets, observedAt)
  const elapsed = throughMinute + 1

  const exits: V4ShadowExitProposal[] = []
  const exitingTicketIds = new Set<string>()

  // 1. Evaluate exits on all open/monitoring tickets across all variants
  for (const ticket of journal.tickets) {
    if (!ticket.open) continue
    let freshSignalReason: V4ShadowExitReason | null = null
    if (ticket.exitReason === null && elapsed < ticket.flattenMinute) {
      if (ticket.sleeve === 'NOISE_AREA_TREND') {
        const opp = oppositeAlphaBandCrossed(snapshot, ticket.plan)
        if (Result.isSuccess(opp) && opp.success) {
          freshSignalReason = 'OPPOSITE_BAND'
        }
      }
      if (freshSignalReason === null) {
        const stopMicros = BigInt(ticket.stopPriceMicros)
        const targetMicros = BigInt(ticket.profitLimitPriceMicros)
        const scanStart = Math.max(ticket.decidedMinute + 1, journal.lastMinute + 1)
        const series = panel[ticket.symbol]
        for (let m = scanStart; m <= throughMinute; m++) {
          const bar = series?.[m]
          if (bar === null || bar === undefined) continue
          const barLowMicros = priceToMicros(bar.low, 'DOWN')
          const barHighMicros = priceToMicros(bar.high, 'UP')
          if (ticket.direction === 'LONG') {
            if (barLowMicros <= stopMicros) {
              freshSignalReason = 'PROTECTIVE_STOP'
              break
            }
            if (barHighMicros >= targetMicros) {
              freshSignalReason = 'PROFIT_TARGET'
              break
            }
          } else {
            if (barHighMicros >= stopMicros) {
              freshSignalReason = 'PROTECTIVE_STOP'
              break
            }
            if (barLowMicros <= targetMicros) {
              freshSignalReason = 'PROFIT_TARGET'
              break
            }
          }
        }
      }
    }
    const reason = decideV4TicketExitReason({
      existingExitReason: ticket.exitReason,
      flattenReached: elapsed >= ticket.flattenMinute,
      freshSignalReason,
    })
    if (reason !== null) {
      exitingTicketIds.add(ticket.ticketId)
      exits.push({
        ticketId: ticket.ticketId,
        variantId: ticket.variantId,
        symbol: ticket.symbol,
        direction: ticket.direction,
        reason,
        decidedMinute: ticket.exitDecidedMinute ?? throughMinute,
      })
    }
  }

  // 2. Evaluate entries for each variant
  const entries: V4ShadowEntryProposal[] = []
  const sessionContextResult = resolveAlphaSessionContext({
    snapshot,
    policy: v4ShadowCanonicalPolicy,
  })
  const baseContext = Result.isSuccess(sessionContextResult) ? sessionContextResult.success : null

  for (const variant of variants) {
    // Keep exposure reserved only for filled open tickets — collar-missed/quote-failed entries remain open
    // solely for post-close SIP audit timing and must not lock live shadow exposure all day.
    const activeVariantTickets = journal.tickets.filter(
      (t) => t.variantId === variant.id && t.open && t.iexEntry.status === 'filled',
    )
    const openBySymbol = new Map<string, bigint>()
    let openGrossMicros = 0n
    for (const t of activeVariantTickets) {
      const notional = planNotionalMicros(t.plan)
      openGrossMicros += notional
      openBySymbol.set(t.symbol, (openBySymbol.get(t.symbol) ?? 0n) + notional)
    }
    const occupiedAll = [...openBySymbol.keys()]
    const takenSleeve1 = journal.takenSleeve1ByVariant[variant.id] ?? {}
    const takenNoiseSymbols = Object.entries(takenSleeve1)
      .filter(([, count]) => count >= variant.sleeve1.maxEntriesPerSymbolPerSession)
      .map(([sym]) => sym)
    const completedTurns = journal.completedTurnsByVariant[variant.id] ?? []

    if (variant.kind === 'production-v4') {
      const turn0 = variant.sleeve2Turns[0]
      const middayCompleted = turn0 === undefined || completedTurns.includes(turn0.turnId)
      const extractedResult = extractIntradayAlphaCandidates({
        snapshot,
        policy: v4ShadowCanonicalPolicy,
        trailingBaseline: baseline,
        equityShortEligibility: shortEligibility,
        accountId: shadowAccountId,
        occupiedSymbols: occupiedAll,
        noiseAreaTakenSymbols: takenNoiseSymbols,
        middayReversionCompleted: middayCompleted,
      })
      if (Result.isFailure(extractedResult)) continue
      const extracted = extractedResult.success
      if (extracted.context.phase === IntradayAlphaPhase.OutsideWindow) continue

      const chosenLegs = selectIntradayAlphaLegs({
        context: extracted.context,
        policy: v4ShadowCanonicalPolicy,
        longPool: extracted.longPool,
        shortPool: extracted.shortPool,
        vetoedSymbols: new Set(),
      })
      if (chosenLegs.length === 0) continue

      const observation = makeShadowFundingObservation({
        snapshot,
        trailingBaseline: baseline,
        observedAt,
        equityMicros: variant.shadowEquityMicros,
        occupiedSymbols: occupiedAll,
      })

      if (extracted.context.phase === IntradayAlphaPhase.NoiseAreaTrend) {
        const flattenMinute = day.minutes - variant.sleeve1.flattenBeforeCloseMinutes
        const maxGross = BigInt(variant.maxGrossNotionalMicros)
        let runningGross = openGrossMicros
        for (const leg of chosenLegs) {
          if (openBySymbol.has(leg.symbol)) continue
          const remainingGross = maxGross > runningGross ? maxGross - runningGross : 0n
          const capped = capLegToLimits(leg, variant, 0n, remainingGross)
          if (capped === null) continue
          const funded = makeIntradayAlphaFundedExitPlan({
            policy: v4ShadowCanonicalPolicy,
            observation,
            leg: capped,
          })
          if (Result.isFailure(funded) || funded.success === null) continue
          const plan = funded.success.plan
          const notional = planNotionalMicros(plan)
          if (runningGross + notional > maxGross) continue
          runningGross += notional
          const bar = panel[leg.symbol]?.[throughMinute]
          entries.push({
            ticketId: `${variant.id}:s1:${leg.symbol}:m${throughMinute}`,
            variantId: variant.id,
            sleeve: 'NOISE_AREA_TREND',
            turnId: null,
            symbol: leg.symbol,
            direction: leg.direction,
            decidedMinute: throughMinute,
            flattenMinute,
            shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
            quantityAtoms: plan.maximumQuantityAtoms,
            entryLimitMicros: planEntryLimitMicros(plan).toString(),
            barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
            plan,
          })
        }
      } else if (extracted.context.phase === IntradayAlphaPhase.MiddayReversion) {
        const turn = variant.sleeve2Turns[0]
        if (turn === undefined || completedTurns.includes(turn.turnId)) continue
        const fundedPairs = fundMatchedPairs({
          policy: v4ShadowCanonicalPolicy,
          observation,
          legs: chosenLegs,
          variant,
          sideGrossWeight: turn.sideGrossWeight,
          maximumWeightPerLeg: turn.maximumWeightPerLeg,
          openBySymbol,
          openGrossMicros,
        })
        for (const { leg, plan } of fundedPairs) {
          const bar = panel[leg.symbol]?.[throughMinute]
          entries.push({
            ticketId: `${variant.id}:${turn.turnId}:${leg.symbol}:m${throughMinute}`,
            variantId: variant.id,
            sleeve: 'MIDDAY_REVERSION',
            turnId: turn.turnId,
            symbol: leg.symbol,
            direction: leg.direction,
            decidedMinute: throughMinute,
            flattenMinute: turn.flattenMinuteFromOpen,
            shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
            quantityAtoms: plan.maximumQuantityAtoms,
            entryLimitMicros: planEntryLimitMicros(plan).toString(),
            barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
            plan,
          })
        }
      }
      continue
    }

    // Parameterized v5 challenger variant (shares Sleeve 1 production engine + multi-turn Sleeve 2)
    let runningGross = openGrossMicros
    const runningBySymbol = new Map(openBySymbol)
    const maxGross = BigInt(variant.maxGrossNotionalMicros)

    if (
      variant.sleeve1.enabled &&
      pureEtfCheckpointMinutes.some((cp) => cp === elapsed) &&
      elapsed <= day.minutes - variant.sleeve1.lastEntryMinutesBeforeClose
    ) {
      const s1Occupied = [...runningBySymbol.keys()].filter((sym) =>
        (intradayAlphaNoiseAreaSymbols as readonly string[]).includes(sym),
      )
      const extractedResult = extractIntradayAlphaCandidates({
        snapshot,
        policy: v4ShadowCanonicalPolicy,
        trailingBaseline: baseline,
        equityShortEligibility: shortEligibility,
        accountId: shadowAccountId,
        occupiedSymbols: s1Occupied,
        noiseAreaTakenSymbols: takenNoiseSymbols,
        middayReversionCompleted: true,
      })
      if (
        Result.isSuccess(extractedResult) &&
        extractedResult.success.context.phase === IntradayAlphaPhase.NoiseAreaTrend
      ) {
        const chosenS1 = selectIntradayAlphaLegs({
          context: extractedResult.success.context,
          policy: v4ShadowCanonicalPolicy,
          longPool: extractedResult.success.longPool,
          shortPool: extractedResult.success.shortPool,
          vetoedSymbols: new Set(),
        })
        if (chosenS1.length > 0) {
          const observation = makeShadowFundingObservation({
            snapshot,
            trailingBaseline: baseline,
            observedAt,
            equityMicros: variant.shadowEquityMicros,
            occupiedSymbols: s1Occupied,
          })
          const flattenMinute = day.minutes - variant.sleeve1.flattenBeforeCloseMinutes
          for (const leg of chosenS1) {
            if (runningBySymbol.has(leg.symbol)) continue
            const remainingGross = maxGross > runningGross ? maxGross - runningGross : 0n
            const capped = capLegToLimits(leg, variant, 0n, remainingGross)
            if (capped === null) continue
            const funded = makeIntradayAlphaFundedExitPlan({
              policy: v4ShadowCanonicalPolicy,
              observation,
              leg: capped,
            })
            if (Result.isFailure(funded) || funded.success === null) continue
            const plan = funded.success.plan
            const notional = planNotionalMicros(plan)
            if (runningGross + notional > maxGross) continue
            runningGross += notional
            runningBySymbol.set(leg.symbol, (runningBySymbol.get(leg.symbol) ?? 0n) + notional)
            const bar = panel[leg.symbol]?.[throughMinute]
            entries.push({
              ticketId: `${variant.id}:s1:${leg.symbol}:m${throughMinute}`,
              variantId: variant.id,
              sleeve: 'NOISE_AREA_TREND',
              turnId: null,
              symbol: leg.symbol,
              direction: leg.direction,
              decidedMinute: throughMinute,
              flattenMinute,
              shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
              quantityAtoms: plan.maximumQuantityAtoms,
              entryLimitMicros: planEntryLimitMicros(plan).toString(),
              barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
              plan,
            })
          }
        }
      }
    }

    if (baseContext !== null) {
      // Compute benchmark SPY VWAP deviation for relative scoring metadata
      const spySeries = panel[intradayAlphaBenchmarkSymbol]
      let spyVwapDevBps = 0
      if (spySeries !== undefined) {
        let pv = 0
        let vol = 0
        let lastClose = 0
        for (let m = 0; m <= throughMinute; m++) {
          const b = spySeries[m]
          if (b === null || b === undefined) continue
          pv += b.vwap * b.volume
          vol += b.volume
          lastClose = b.close
        }
        if (vol > 0 && lastClose > 0) {
          const vwap = pv / vol
          if (vwap > 0) spyVwapDevBps = ((lastClose - vwap) / vwap) * 10_000
        }
      }

      for (const turn of variant.sleeve2Turns) {
        if (
          day.minutes < turn.minimumSessionMinutes ||
          completedTurns.includes(turn.turnId) ||
          throughMinute < turn.entryStartMinuteFromOpen ||
          throughMinute > turn.entryEndMinuteFromOpen
        ) {
          continue
        }
        const turnContext = {
          ...baseContext,
          phase: IntradayAlphaPhase.MiddayReversion,
        }
        const canShort = (symbol: string): boolean => {
          const el = shortEligibility[symbol]
          return (
            el !== undefined &&
            el.accountActive &&
            el.shortingEnabled === true &&
            el.noShorting === false &&
            el.assetActive &&
            el.tradable &&
            el.marginable === true &&
            el.shortable === true &&
            el.easyToBorrow === true
          )
        }
        // Each turn ranks only its own frozen universe.
        const { longPool, shortPool } = rankV4ReversionCandidates({
          context: turnContext,
          snapshot,
          trailingBaseline: baseline,
          equitySymbols: variant.equitySymbols,
          minimumBaselineSessions: v4ShadowCanonicalPolicy.trailingBaseline.minimumSessions,
          spyVwapDevBps,
          excluded: new Set(),
          occupied: new Set(),
          canShort,
          config: {
            minimumSessionBars: turn.minimumSessionBars,
            minimumRecent15MinBars: turn.minimumRecent15MinBars,
            weightPrevClose: turn.weightPrevClose,
            weightPrev2Close: turn.weightPrev2Close,
            weightSessionOpen: turn.weightSessionOpen,
          },
        })
        const chosenLegs = selectV4ReversionLegs({
          context: turnContext,
          longs: longPool,
          shorts: shortPool,
          maximumHoldingMinutes: v4ShadowCanonicalPolicy.maximumHoldingMinutes,
          config: {
            targetPairs: turn.targetPairs,
            sideGrossWeight: turn.sideGrossWeight,
            maximumWeightPerLeg: turn.maximumWeightPerLeg,
            protectiveStopBps: turn.protectiveStopBps,
            profitTargetBps: turn.profitTargetBps,
            flattenMinuteFromOpen: turn.flattenMinuteFromOpen,
          },
        })
        if (chosenLegs.length === 0) continue

        const observation = makeShadowFundingObservation({
          snapshot,
          trailingBaseline: baseline,
          observedAt,
          equityMicros: variant.shadowEquityMicros,
          occupiedSymbols: [],
        })
        const fundedPairs = fundMatchedPairs({
          policy: v4ShadowCanonicalPolicy,
          observation,
          legs: chosenLegs,
          variant,
          sideGrossWeight: turn.sideGrossWeight,
          maximumWeightPerLeg: turn.maximumWeightPerLeg,
          openBySymbol: runningBySymbol,
          openGrossMicros: runningGross,
        })
        for (const { leg, plan } of fundedPairs) {
          const notional = planNotionalMicros(plan)
          runningGross += notional
          runningBySymbol.set(leg.symbol, (runningBySymbol.get(leg.symbol) ?? 0n) + notional)
          const bar = panel[leg.symbol]?.[throughMinute]
          entries.push({
            ticketId: `${variant.id}:${turn.turnId}:${leg.symbol}:m${throughMinute}`,
            variantId: variant.id,
            sleeve: 'MIDDAY_REVERSION',
            turnId: turn.turnId,
            symbol: leg.symbol,
            direction: leg.direction,
            decidedMinute: throughMinute,
            flattenMinute: turn.flattenMinuteFromOpen,
            shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
            quantityAtoms: plan.maximumQuantityAtoms,
            entryLimitMicros: planEntryLimitMicros(plan).toString(),
            barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
            plan,
          })
        }
      }
    }
  }

  return { minute: throughMinute, at: observedAtMs, entries, exits }
}

export const v4CutQuoteSymbols = (cut: V4ShadowCut): readonly string[] =>
  [...new Set([...cut.entries.map((e) => e.symbol), ...cut.exits.map((e) => e.symbol)])].sort()

export const settleV4ShadowCut = (
  journal: V4ShadowJournal,
  cut: V4ShadowCut,
  forwardIexQuotes: Quotes | null,
): V4ShadowJournal => {
  const quoteFailed = forwardIexQuotes === null
  const exitByTicketId = new Map(cut.exits.map((e) => [e.ticketId, e]))
  const lastRetryMinute = journal.minutes - 2

  const nextTickets: V4ShadowTicket[] = journal.tickets.map((ticket) => {
    const exit = exitByTicketId.get(ticket.ticketId)
    if (exit === undefined || !ticket.open) return ticket
    const q = forwardIexQuotes?.[ticket.symbol]
    const mark = evaluateQuoteMark(ticket.direction, 'exit', q, {
      ...(exit.reason === 'PROTECTIVE_STOP' ? { stopLimitMicros: BigInt(ticket.stopLimitPriceMicros) } : {}),
      quoteFailed,
    })
    const stillWaiting = mark.status !== 'filled' && cut.minute < lastRetryMinute
    return {
      ...ticket,
      exitReason: ticket.exitReason ?? exit.reason,
      exitDecidedMinute: ticket.exitDecidedMinute ?? cut.minute,
      exitDecidedAt: ticket.exitDecidedAt ?? cut.at,
      iexExit: mark,
      open: stillWaiting,
    }
  })

  const nextTakenSleeve1: Record<string, Record<string, number>> = Object.fromEntries(
    Object.entries(journal.takenSleeve1ByVariant).map(([vid, rec]) => [vid, { ...rec }]),
  )
  const nextCompletedTurns: Record<string, string[]> = Object.fromEntries(
    Object.entries(journal.completedTurnsByVariant).map(([vid, list]) => [vid, [...list]]),
  )

  for (const entry of cut.entries) {
    const q = forwardIexQuotes?.[entry.symbol]
    const entryLimit = BigInt(entry.entryLimitMicros)
    const iexEntry = evaluateQuoteMark(entry.direction, 'entry', q, {
      entryLimitMicros: entryLimit,
      quoteFailed,
    })

    // Fill-anchored Sleeve 1 protection uses IEX fill when filled, otherwise entryLimit anchor
    // so SIP post-close audit still receives an honest live exitDecidedAt timestamp.
    let stopPriceMicros = entry.plan.levels.stopPriceMicros
    let stopLimitPriceMicros = entry.plan.levels.stopLimitPriceMicros
    let profitLimitPriceMicros = entry.plan.levels.profitLimitPriceMicros
    if (entry.plan.levels.fillAnchored !== undefined) {
      const anchorPriceMicros =
        iexEntry.status === 'filled' && iexEntry.fillPriceMicros !== null
          ? BigInt(iexEntry.fillPriceMicros)
          : entryLimit
      const syntheticFill: Pick<Fill, 'symbol' | 'side' | 'priceAtoms' | 'quantityAtoms'> = {
        symbol: entry.symbol,
        side: entry.direction === 'SHORT' ? OrderSide.Sell : OrderSide.Buy,
        priceAtoms: (anchorPriceMicros * 1_000n).toString(),
        quantityAtoms: entry.quantityAtoms,
      }
      const anchored = actualAlphaProtectionPrices(entry.plan, [syntheticFill])
      if (Result.isSuccess(anchored)) {
        stopPriceMicros = anchored.success.stopPriceMicros
        stopLimitPriceMicros = anchored.success.stopLimitPriceMicros
        profitLimitPriceMicros = anchored.success.profitLimitPriceMicros
      }
    }

    nextTickets.push({
      ticketId: entry.ticketId,
      variantId: entry.variantId,
      sleeve: entry.sleeve,
      turnId: entry.turnId,
      symbol: entry.symbol,
      direction: entry.direction,
      decidedMinute: entry.decidedMinute,
      decidedAt: cut.at,
      flattenMinute: entry.flattenMinute,
      shares: entry.shares,
      quantityAtoms: entry.quantityAtoms,
      entryLimitMicros: entry.entryLimitMicros,
      barCloseMicros: entry.barCloseMicros,
      plan: entry.plan,
      stopPriceMicros,
      stopLimitPriceMicros,
      profitLimitPriceMicros,
      iexEntry,
      exitReason: null,
      exitDecidedMinute: null,
      exitDecidedAt: null,
      iexExit: null,
      open: true,
    })

    if (entry.sleeve === 'NOISE_AREA_TREND') {
      const rec = (nextTakenSleeve1[entry.variantId] ??= {})
      rec[entry.symbol] = (rec[entry.symbol] ?? 0) + 1
    } else if (entry.turnId !== null) {
      const list = (nextCompletedTurns[entry.variantId] ??= [])
      if (!list.includes(entry.turnId)) list.push(entry.turnId)
    }
  }

  return {
    ...journal,
    lastMinute: cut.minute,
    evaluatedTicks: journal.evaluatedTicks + 1,
    cuts: [...journal.cuts, { minute: cut.minute, at: cut.at, entries: cut.entries.length, exits: cut.exits.length }],
    tickets: nextTickets,
    takenSleeve1ByVariant: nextTakenSleeve1,
    completedTurnsByVariant: nextCompletedTurns,
  }
}

const scoreTicketFeed = (
  tickets: readonly V4ShadowTicket[],
  mode: 'iex' | 'sip' | 'sipUncapped',
  sipQuotes: V4ShadowSipAuditMap,
  feeAt: string,
): V4ShadowFeedMetrics => {
  let proposedLegs = 0
  let filledLegs = 0
  let closedLegs = 0
  let collarMisses = 0
  let missingQuotes = 0
  let turnoverMicros = 0n
  let grossPnlMicros = 0n
  let spreadCostMicros = 0n
  let feesMicros = 0n
  let displayed = true
  // Staggered positions in the same book can share a closing quote.
  const remaining = new Map<string, bigint>()
  const covers = (symbol: string, quote: ShadowQuote | null, buy: boolean, shares: bigint) => {
    if (quote === null) return false
    const key = `${symbol}:${quote.at}:${buy ? 'ask' : 'bid'}`
    const available = remaining.get(key) ?? BigInt(buy ? quote.askSize : quote.bidSize)
    remaining.set(key, available - shares)
    return shares <= available
  }

  for (const ticket of tickets) {
    proposedLegs += 1
    const entryMark =
      mode === 'iex'
        ? ticket.iexEntry
        : evaluateQuoteMark(ticket.direction, 'entry', sipQuotes[sipAuditKey(ticket.symbol, ticket.decidedAt)], {
            entryLimitMicros: BigInt(ticket.entryLimitMicros),
          })

    const entryAdmitted =
      mode === 'sipUncapped'
        ? entryMark.fillPriceMicros !== null
        : entryMark.status === 'filled' && entryMark.fillPriceMicros !== null

    if (!entryAdmitted || entryMark.fillPriceMicros === null) {
      if (entryMark.status === 'collar_miss') collarMisses += 1
      else missingQuotes += 1
      continue
    }
    filledLegs += 1

    const exitMark =
      ticket.exitDecidedAt === null
        ? null
        : mode === 'iex'
          ? ticket.iexExit
          : evaluateQuoteMark(
              ticket.direction,
              'exit',
              sipQuotes[sipAuditKey(ticket.symbol, ticket.exitDecidedAt)],
              ticket.exitReason === 'PROTECTIVE_STOP' ? { stopLimitMicros: BigInt(ticket.stopLimitPriceMicros) } : {},
            )

    if (exitMark === null || exitMark.fillPriceMicros === null) {
      missingQuotes += 1
      continue
    }

    closedLegs += 1
    const shares = BigInt(ticket.shares)
    const long = ticket.direction === 'LONG'
    displayed =
      displayed &&
      entryMark.status === 'filled' &&
      exitMark.stopCollarPass !== false &&
      covers(ticket.symbol, entryMark.quote, long, shares) &&
      covers(ticket.symbol, exitMark.quote, !long, shares)
    const qtyAtoms = BigInt(ticket.quantityAtoms)
    const entryPrice = BigInt(entryMark.fillPriceMicros)
    const exitPrice = BigInt(exitMark.fillPriceMicros)
    const entryNotional = shares * entryPrice
    const exitNotional = shares * exitPrice
    turnoverMicros += entryNotional + exitNotional
    grossPnlMicros +=
      ticket.direction === 'LONG' ? (exitPrice - entryPrice) * shares : (entryPrice - exitPrice) * shares
    if (entryMark.spreadCostMicros !== null) spreadCostMicros += BigInt(entryMark.spreadCostMicros) * shares
    if (exitMark.spreadCostMicros !== null) spreadCostMicros += BigInt(exitMark.spreadCostMicros) * shares

    const feeRes = calculateSessionFees(
      [
        {
          symbol: ticket.symbol,
          side: ticket.direction === 'LONG' ? 'buy' : 'sell',
          quantityAtoms: qtyAtoms,
          notionalMicros: entryNotional,
        },
        {
          symbol: ticket.symbol,
          side: ticket.direction === 'LONG' ? 'sell' : 'buy',
          quantityAtoms: qtyAtoms,
          notionalMicros: exitNotional,
        },
      ],
      intradayExecutionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      feeAt,
    )
    if (Result.isSuccess(feeRes)) {
      feesMicros += feeRes.success.cashMicros
    } else {
      displayed = false
    }
  }

  const netPnlMicros = grossPnlMicros - feesMicros
  const stressCost = (bps: bigint) => (turnoverMicros * bps + 19_999n) / 20_000n
  // turnoverMicros = entryNotional + exitNotional = 2 * single-side notional, so bps RT = turnover * bps / 20_000
  return {
    proposedLegs,
    filledLegs,
    closedLegs,
    unresolvedExits: filledLegs - closedLegs,
    collarMisses,
    missingQuotes,
    fillRateBps: proposedLegs === 0 ? null : Math.round((filledLegs * 10_000) / proposedLegs),
    turnoverMicros: turnoverMicros.toString(),
    grossPnlMicros: grossPnlMicros.toString(),
    spreadCostMicros: spreadCostMicros.toString(),
    feesMicros: feesMicros.toString(),
    netPnlMicros: netPnlMicros.toString(),
    displayedNetPnlMicros:
      displayed && missingQuotes === 0 && closedLegs === filledLegs ? netPnlMicros.toString() : null,
    stressed1bpNetMicros: (netPnlMicros - stressCost(1n)).toString(),
    stressed2bpNetMicros: (netPnlMicros - stressCost(2n)).toString(),
    stressed5bpNetMicros: (netPnlMicros - stressCost(5n)).toString(),
  }
}

export const finalizeV4ShadowSession = (input: {
  readonly journal: V4ShadowJournal
  readonly sipQuotes: V4ShadowSipAuditMap
  readonly auditComplete: boolean
  readonly nextOpenAt: string | null
  readonly auditedAt: string
  readonly variants?: readonly V4ShadowVariantConfig[]
}): V4ShadowSessionReceipt => {
  const { journal, sipQuotes, auditComplete, nextOpenAt, auditedAt } = input
  const variants = input.variants ?? v4ShadowVariants
  const openAt = utcInstantFromEpochMillis(journal.openMs)
  const closeAt = utcInstantFromEpochMillis(journal.openMs + journal.minutes * minuteMs)
  const sleeves: readonly V4ShadowSleeve[] = ['NOISE_AREA_TREND', 'MIDDAY_REVERSION']

  const variantSummaries: V4ShadowVariantSummary[] = variants.map((variant) => {
    const variantTickets = journal.tickets.filter((t) => t.variantId === variant.id)
    return {
      variantId: variant.id,
      kind: variant.kind,
      iex: scoreTicketFeed(variantTickets, 'iex', sipQuotes, closeAt),
      sip: scoreTicketFeed(variantTickets, 'sip', sipQuotes, closeAt),
      sipUncapped: scoreTicketFeed(variantTickets, 'sipUncapped', sipQuotes, closeAt),
      bySleeve: sleeves.map((sleeve) => {
        const sleeveTickets = variantTickets.filter((t) => t.sleeve === sleeve)
        return {
          sleeve,
          iex: scoreTicketFeed(sleeveTickets, 'iex', sipQuotes, closeAt),
          sip: scoreTicketFeed(sleeveTickets, 'sip', sipQuotes, closeAt),
          sipUncapped: scoreTicketFeed(sleeveTickets, 'sipUncapped', sipQuotes, closeAt),
        }
      }),
    }
  })

  const primary = variantSummaries[0]!
  const sortedTicketFingerprints = journal.tickets
    .map((t) => ({
      ticketId: t.ticketId,
      decidedAt: t.decidedAt,
      exitDecidedAt: t.exitDecidedAt,
      exitReason: t.exitReason,
      iexEntryStatus: t.iexEntry.status,
      iexEntryPrice: t.iexEntry.fillPriceMicros,
      iexExitPrice: t.iexExit?.fillPriceMicros ?? null,
    }))
    .toSorted((a, b) => a.ticketId.localeCompare(b.ticketId))
  const sortedSipEntries = Object.entries(sipQuotes).toSorted(([a], [b]) => a.localeCompare(b))

  const evidenceHash = digest({
    session: journal.session,
    policy: v4ShadowPolicy.hash,
    baselineHash: journal.baselineHash,
    cuts: journal.cuts,
    tickets: sortedTicketFingerprints,
    sipQuotes: sortedSipEntries,
  })

  const receiptDay: ShadowSession = {
    session: journal.session,
    openMs: journal.openMs,
    minutes: journal.minutes,
  }
  const reachedScheduleEnd = v4NextDueMinute(receiptDay, journal.lastMinute, journal, variants) === null
  const evaluationComplete =
    journal.evaluatedTicks > 0 &&
    journal.missedDecisionWindows === 0 &&
    journal.barExpected > 0 &&
    journal.barMissing < journal.barExpected &&
    reachedScheduleEnd

  return {
    schemaVersion: 'bayn.v4-shadow-session-receipt.v1',
    date: journal.session,
    openAt,
    closeAt,
    nextOpenAt,
    minutes: journal.minutes,
    policy: v4ShadowPolicy.hash,
    revision: journal.revision,
    warmedUpBeforeOpen: journal.warmedUpBeforeOpen,
    evaluatedTicks: journal.evaluatedTicks,
    missedDecisionWindows: journal.missedDecisionWindows,
    evaluationComplete,
    auditComplete,
    auditedAt,
    baselineHash: journal.baselineHash,
    evidenceHash,
    barCoverage: { expected: journal.barExpected, missing: journal.barMissing },
    primaryVariantId: primary.variantId,
    primary,
    variants: variantSummaries,
  }
}

// ============================================================================
// Scorecard Pairing & Rolling Track (matches v51Shadow / v52Shadow continuity)
// ============================================================================

export const measureV4Shadow = (
  account: string,
  session: AuditSession,
  intraday: { readonly netRealizedMicros: string | null; readonly alerts: readonly string[] },
  clocks: { readonly strategyProtocol: string | null; readonly nextOpen: string | null } | null | undefined,
  receipt: V4ShadowSessionReceipt | null,
) => {
  try {
    const netRealizedMicros = intraday.netRealizedMicros
    if (
      receipt === null ||
      clocks?.nextOpen == null ||
      clocks.strategyProtocol == null ||
      session.calendar === null ||
      netRealizedMicros === null
    )
      return null
    const control = controlPrograms.find((p) => p.strategyProtocol === clocks.strategyProtocol)
    if (control === undefined) return null
    if (
      receipt.date !== session.date ||
      receipt.policy !== v4ShadowPolicy.hash ||
      !receipt.auditComplete ||
      !receipt.warmedUpBeforeOpen ||
      !receipt.evaluationComplete ||
      receipt.evaluatedTicks <= 0 ||
      receipt.missedDecisionWindows > 0 ||
      receipt.primary.sip.unresolvedExits > 0 ||
      receipt.primary.iex.unresolvedExits > 0 ||
      receipt.variants.some((variant) => variant.sip.unresolvedExits > 0 || variant.iex.unresolvedExits > 0) ||
      session.pendingFees !== 0 ||
      session.missingFillEvents !== 0 ||
      session.unverifiedDecisions !== 0 ||
      intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') ||
      intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') ||
      intraday.alerts.includes('REGULAR_CLOSE_BREACH')
    ) {
      return null
    }
    const controlNet = BigInt(netRealizedMicros)
    const primarySipNet = BigInt(receipt.primary.sip.netPnlMicros)
    const primaryIexNet = BigInt(receipt.primary.iex.netPnlMicros)

    return {
      date: session.date,
      accountHash: sha256(account),
      controlCohort: control.cohort,
      controlProtocol: control.strategyProtocol,
      open: session.calendar.openAt,
      nextOpen: clocks.nextOpen,
      policy: v4ShadowPolicy.hash,
      baselineHash: receipt.baselineHash,
      evidenceHash: receipt.evidenceHash,
      controlNetMicros: controlNet.toString(),
      iexDeltaVsControlMicros: (primaryIexNet - controlNet).toString(),
      sipDeltaVsControlMicros: (primarySipNet - controlNet).toString(),
      primaryVariantId: receipt.primaryVariantId,
      primary: receipt.primary,
      variants: receipt.variants,
    }
  } catch {
    return null
  }
}

export type V4ShadowDay = NonNullable<ReturnType<typeof measureV4Shadow>>

export interface V4ShadowTrack {
  readonly observations: readonly V4ShadowDay[]
  readonly lastFrozenAt: string
  readonly sourceRevision: string
  readonly historyHash: string
}

const sumBigInts = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n)

const aggregateRolling = (observations: readonly V4ShadowDay[]) => {
  const n = observations.length
  const controlMicros = sumBigInts(observations.map((d) => BigInt(d.controlNetMicros)))
  const iexNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.iex.netPnlMicros)))
  const sipNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.sip.netPnlMicros)))
  const sipStressed2bpNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.sip.stressed2bpNetMicros)))
  const sipStressed5bpNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.sip.stressed5bpNetMicros)))
  const sipDeltaVsControlMicros = sumBigInts(observations.map((d) => BigInt(d.sipDeltaVsControlMicros)))
  const bestSipDelta = observations.reduce((best, d) => {
    const v = BigInt(d.sipDeltaVsControlMicros)
    return v > best ? v : best
  }, 0n)
  const iexProposed = observations.reduce((s, d) => s + d.primary.iex.proposedLegs, 0)
  const iexFilled = observations.reduce((s, d) => s + d.primary.iex.filledLegs, 0)
  const sipProposed = observations.reduce((s, d) => s + d.primary.sip.proposedLegs, 0)
  const sipFilled = observations.reduce((s, d) => s + d.primary.sip.filledLegs, 0)

  const sleeves: readonly V4ShadowSleeve[] = ['NOISE_AREA_TREND', 'MIDDAY_REVERSION']
  const bySleeve = sleeves.map((sleeve) => {
    const items = observations.flatMap((d) => d.primary.bySleeve.filter((b) => b.sleeve === sleeve))
    return {
      sleeve,
      iexNetMicros: sumBigInts(items.map((x) => BigInt(x.iex.netPnlMicros))).toString(),
      sipNetMicros: sumBigInts(items.map((x) => BigInt(x.sip.netPnlMicros))).toString(),
      sipStressed2bpNetMicros: sumBigInts(items.map((x) => BigInt(x.sip.stressed2bpNetMicros))).toString(),
      sipFilledLegs: items.reduce((s, x) => s + x.sip.filledLegs, 0),
    }
  })

  const variantIds = [...new Set(observations.flatMap((d) => d.variants.map((v) => v.variantId)))]
  const variants = variantIds.map((variantId) => {
    const items = observations.flatMap((d) => d.variants.filter((v) => v.variantId === variantId))
    const vSipNet = sumBigInts(items.map((x) => BigInt(x.sip.netPnlMicros)))
    const vSip2bp = sumBigInts(items.map((x) => BigInt(x.sip.stressed2bpNetMicros)))
    const vIexNet = sumBigInts(items.map((x) => BigInt(x.iex.netPnlMicros)))
    const vProp = items.reduce((s, x) => s + x.sip.proposedLegs, 0)
    const vFill = items.reduce((s, x) => s + x.sip.filledLegs, 0)
    return {
      variantId,
      sessions: items.length,
      iexNetMicros: vIexNet.toString(),
      sipNetMicros: vSipNet.toString(),
      displayedSipNetMicros: items.every((item) => item.sip.displayedNetPnlMicros === item.sip.netPnlMicros)
        ? vSipNet.toString()
        : null,
      sipStressed2bpNetMicros: vSip2bp.toString(),
      avgDailySipNetMicros: items.length === 0 ? '0' : (vSipNet / BigInt(items.length)).toString(),
      sipFillRateBps: vProp === 0 ? null : Math.round((vFill * 10_000) / vProp),
    }
  })

  return {
    pairedSessions: n,
    controlMicros: controlMicros.toString(),
    iexNetMicros: iexNetMicros.toString(),
    sipNetMicros: sipNetMicros.toString(),
    sipStressed2bpNetMicros: sipStressed2bpNetMicros.toString(),
    sipStressed5bpNetMicros: sipStressed5bpNetMicros.toString(),
    sipDeltaVsControlMicros: sipDeltaVsControlMicros.toString(),
    sipDeltaExBestDayMicros: (sipDeltaVsControlMicros - bestSipDelta).toString(),
    avgDailySipNetMicros: n === 0 ? '0' : (sipNetMicros / BigInt(n)).toString(),
    iexFillRateBps: iexProposed === 0 ? null : Math.round((iexFilled * 10_000) / iexProposed),
    sipFillRateBps: sipProposed === 0 ? null : Math.round((sipFilled * 10_000) / sipProposed),
    bySleeve,
    variants,
  }
}

export const learnV4Shadow = (
  previous: V4ShadowTrack | null,
  day: V4ShadowDay,
  frozenAt: string,
  sourceRevision: string,
) => {
  if (
    day.policy !== v4ShadowPolicy.hash ||
    !before(day.open, frozenAt) ||
    !before(frozenAt, day.nextOpen) ||
    !before(day.open, day.nextOpen)
  ) {
    return null
  }
  const prior = previous?.observations ?? []
  if (
    previous !== null &&
    (prior.length === 0 ||
      previous.historyHash !== digest(prior) ||
      prior.some(
        (d, i) =>
          d.policy !== v4ShadowPolicy.hash ||
          (i > 0 &&
            (d.accountHash !== prior[i - 1]!.accountHash ||
              d.controlProtocol !== prior[i - 1]!.controlProtocol ||
              !sameTime(d.open, prior[i - 1]!.nextOpen))),
      ))
  ) {
    return null
  }
  const last = prior.at(-1)
  if (last !== undefined && (day.accountHash !== last.accountHash || !before(last.open, day.open))) return null
  if (previous !== null && !before(previous.lastFrozenAt, frozenAt)) return null

  const rotatedControlFrom =
    last !== undefined && day.controlProtocol !== last.controlProtocol ? last.controlProtocol : null
  const missedOpen = last !== undefined && rotatedControlFrom === null && !sameTime(day.open, last.nextOpen)
  const observations = (missedOpen || rotatedControlFrom !== null ? [day] : [...prior, day]).slice(
    -historySessionsLimit,
  )
  const track: V4ShadowTrack = {
    observations,
    lastFrozenAt: frozenAt,
    sourceRevision,
    historyHash: digest(observations),
  }

  return {
    track,
    report: {
      mode: 'shadow' as const,
      session: day.date,
      frozenAt,
      sourceRevision,
      policyHash: v4ShadowPolicy.hash,
      candidateSchemaVersion: v4ShadowPolicy.candidateSchemaVersion,
      candidateProtocol: v4ShadowPolicy.candidateProtocol,
      controlCohort: day.controlCohort,
      controlProtocol: day.controlProtocol,
      evaluationScope: v4ShadowPolicy.evaluationScope,
      continuity: missedOpen
        ? ('reset' as const)
        : rotatedControlFrom !== null
          ? ('rotated' as const)
          : ('continuous' as const),
      rotatedControlFrom,
      evidenceHash: day.evidenceHash,
      baselineHash: day.baselineHash,
      day: {
        controlNetMicros: day.controlNetMicros,
        iexDeltaVsControlMicros: day.iexDeltaVsControlMicros,
        sipDeltaVsControlMicros: day.sipDeltaVsControlMicros,
        primaryVariantId: day.primaryVariantId,
        primary: day.primary,
        variants: day.variants,
      },
      rolling: aggregateRolling(observations),
    },
  }
}

// ============================================================================
// Restate Virtual Object (`BaynV4Shadow`, key = 'iex')
// ============================================================================

type Context = restate.ObjectContext
type V4Fault = { readonly at: number; readonly stage: string; readonly detail: string }

const journalKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:journal`
const receiptKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:receipt`
const panelKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:panel`
const baselineKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:baseline`

const requireOwner = (ctx: Context | restate.ObjectSharedContext) => {
  if (ctx.key !== v4ShadowKey) throw new restate.TerminalError('Unknown v4 shadow feed')
}

const armTick = async (ctx: Context, due: number) => {
  const now = await ctx.date.now()
  const at = Math.max(now, due)
  ctx.set('next', at)
  ctx.genericSend({
    service: v4ShadowService,
    method: 'tick',
    key: v4ShadowKey,
    parameter: at,
    inputSerde: alarmSerde,
    delay: at - now,
    idempotencyKey: 'v4-shadow-' + at,
  })
  return at
}

const selectNextV4Window = (calendar: readonly ShadowSession[], now: number): V4ShadowWindow => {
  const i = calendar.findIndex((day) => closeTime(day) > now)
  if (i < priorCalendarSessionsNeeded) {
    throw new RangeError('Missing 15 prior calendar sessions for v4 baseline warmup')
  }
  const nextDay = calendar[i + 1]
  return {
    day: calendar[i]!,
    previous: calendar.slice(i - priorCalendarSessionsNeeded, i),
    nextOpenAt: nextDay === undefined ? null : utcInstantFromEpochMillis(nextDay.openMs),
  }
}

const extendPanel = (existing: Panel, chunk: Panel, expectedBefore: number, expectedAfter: number): Panel => {
  const next: Record<string, NonNullable<Panel[string]>> = {}
  for (const symbol of v4AllSymbols) {
    const prev = existing[symbol] ?? []
    const added = chunk[symbol] ?? []
    if (prev.length !== expectedBefore || added.length !== expectedAfter - expectedBefore) {
      throw new RangeError(`Broken v4 panel series for ${symbol}`)
    }
    next[symbol] = [...prev, ...added]
  }
  return next
}

const countPanelCoverage = (
  chunk: Panel,
): { readonly expected: number; readonly missing: number; readonly empty: boolean } => {
  let expected = 0
  let missing = 0
  for (const symbol of v4AllSymbols) {
    const series = chunk[symbol]
    if (series === undefined) continue
    expected += series.length
    for (const bar of series) if (bar === null) missing += 1
  }
  return { expected, missing, empty: expected > 0 && expected === missing }
}

const readConsolidatedSipQuote = async (
  ctx: Context,
  market: V4ShadowMarket,
  signal: AbortSignal,
  symbol: string,
  at: number,
  closeMs: number,
): Promise<{ readonly quote: ShadowQuote | null; readonly complete: boolean }> => {
  const through = Math.min(at + quoteWindowMs, closeMs - 1)
  if (through <= at) return { quote: null, complete: true }
  try {
    const book = await ctx.run(
      `v4-sip-${at}-${symbol}`,
      async () => {
        try {
          return await market.audit([symbol], at, through, signal)
        } catch (error) {
          if (signal.aborted) throw error
          if (
            error instanceof ShadowQuoteError &&
            error.reason !== 'transport' &&
            error.status !== 408 &&
            error.status !== 429 &&
            (error.status ?? 0) < 500
          ) {
            ctx.console.warn('v4 consolidated SIP quote rejected', at, symbol, error.reason, error.status)
            return null
          }
          throw new Error('v4 consolidated SIP quote read failed')
        }
      },
      { maxRetryAttempts: 3, initialRetryInterval: 1_000, maxRetryInterval: 5_000 },
    )
    if (book === null) return { quote: null, complete: false }
    return { quote: book[symbol] ?? null, complete: true }
  } catch (error) {
    if (!(error instanceof restate.TerminalError)) throw error
    ctx.console.warn('v4 consolidated SIP quote retries exhausted', at, symbol)
    return { quote: null, complete: false }
  }
}

export const v4ShadowHandlers = (
  market: V4ShadowMarket,
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
) => ({
  ensureScheduled: async (ctx: Context) => {
    requireOwner(ctx)
    const next = await ctx.get<number>('next')
    const now = await ctx.date.now()
    return next === null || next < now - 2 * minuteMs ? armTick(ctx, now) : next
  },
  tick: async (ctx: Context, scheduled: number) => {
    requireOwner(ctx)
    if (!Number.isSafeInteger(scheduled) || scheduled !== (await ctx.get<number>('next'))) return
    let now = await ctx.date.now()
    while (now < scheduled) {
      await ctx.sleep(scheduled - now)
      now = await ctx.date.now()
    }
    const signal = ctx.request().attemptCompletedSignal
    let stage = 'calendar'
    try {
      let window = await ctx.get<V4ShadowWindow>('window')

      // 1. Post-close consolidated SIP audit & finalization
      if (window !== null && now >= closeTime(window.day)) {
        const { day } = window
        const auditDue = closeTime(day) + postCloseAuditDelayMs
        if (now < auditDue) {
          await armTick(ctx, auditDue)
          return
        }
        let journal = await ctx.get<V4ShadowJournal>(journalKey(day.session))
        // Settle any close-boundary pending forward-quote cut BEFORE post-close audit so exits aren't dropped.
        const pendingBeforeAudit = await ctx.get<V4ShadowCut>('pending')
        if (pendingBeforeAudit !== null && journal !== null) {
          stage = 'forward-quotes'
          const names = v4CutQuoteSymbols(pendingBeforeAudit)
          const end = Math.min(pendingBeforeAudit.at + quoteWindowMs, closeTime(day) - 1)
          const quotes =
            names.length > 0 && end > pendingBeforeAudit.at
              ? await ctx.run(
                  `v4-quotes-${pendingBeforeAudit.minute}`,
                  async () => {
                    try {
                      return await market.quotes(names, pendingBeforeAudit.at, end, signal, 'forward')
                    } catch {
                      return null
                    }
                  },
                  noRetry,
                )
              : {}
          journal = settleV4ShadowCut(journal, pendingBeforeAudit, quotes)
          ctx.set(journalKey(day.session), journal)
          ctx.clear('pending')
        }
        stage = 'audit'
        if (journal !== null && (await ctx.get<V4ShadowSessionReceipt>(receiptKey(day.session))) === null) {
          const auditPairs = new Map<string, { readonly symbol: string; readonly at: number }>()
          for (const ticket of journal.tickets) {
            auditPairs.set(sipAuditKey(ticket.symbol, ticket.decidedAt), {
              symbol: ticket.symbol,
              at: ticket.decidedAt,
            })
            if (ticket.exitDecidedAt !== null) {
              auditPairs.set(sipAuditKey(ticket.symbol, ticket.exitDecidedAt), {
                symbol: ticket.symbol,
                at: ticket.exitDecidedAt,
              })
            }
          }
          const sipQuotes: Record<string, ShadowQuote | null> = {}
          let auditComplete = true
          const closeMs = closeTime(day)
          for (const [key, pair] of [...auditPairs.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
            const read = await readConsolidatedSipQuote(ctx, market, signal, pair.symbol, pair.at, closeMs)
            sipQuotes[key] = read.quote
            if (!read.complete) auditComplete = false
          }
          const auditedAt = utcInstantFromEpochMillis(await ctx.date.now())
          const receipt = finalizeV4ShadowSession({
            journal,
            sipQuotes,
            auditComplete,
            nextOpenAt: window.nextOpenAt,
            auditedAt,
            variants,
          })
          ctx.set(receiptKey(day.session), receipt)
          ctx.set('latestReceipt', receipt)
        }
        // Clean up active working state and roll to next trading session
        ctx.clear(panelKey(day.session))
        ctx.clear('pending')
        ctx.clear('window')
        window = null
      }

      // 2. Discover active/next trading session from Alpaca calendar
      if (window === null) {
        stage = 'calendar'
        const start = utcDateFromEpochMillis(now - 45 * 86_400_000)
        const end = utcDateFromEpochMillis(now + 14 * 86_400_000)
        const cal = await ctx.run('v4-calendar', () => market.calendar(start, end, signal), noRetry)
        window = selectNextV4Window(cal, now)
        ctx.set('window', window)
      }

      const { day, previous } = window
      const warmupDue = day.openMs - preOpenWarmupMs
      if (now < warmupDue) {
        ctx.clear('fault')
        await armTick(ctx, warmupDue)
        return
      }

      // 3. Pre-open 14-session baseline warmup (5 Alpaca GETs total at openMs - 20m)
      let baseline = await ctx.get<IntradayAlphaTrailingBaseline>(baselineKey(day.session))
      if (baseline === null) {
        stage = 'warmup'
        const warmedUpBeforeOpen = now < day.openMs
        const built = await ctx.run(
          `v4-warmup-${day.session}`,
          async () => {
            const equityDaily = await market.dailyOhlc(
              v4ShadowCanonicalPolicy.equitySymbols,
              previous[0]!.session,
              previous.at(-1)!.session,
              signal,
            )
            const noise = await market.noiseHistory(previous, signal)
            const query = makeIntradayAlphaTrailingBaselineQuery(v4ShadowCanonicalPolicy, day.session as IsoDate)
            const res = buildTrailingBaseline({
              sessionDate: query.sessionDate,
              symbols: query.symbols,
              noiseAreaSymbols: query.noiseAreaSymbols,
              lookbackSessions: query.lookbackSessions,
              minimumSessions: query.minimumSessions,
              ...(query.checkpointMinutesFromOpen === undefined
                ? {}
                : { checkpointMinutesFromOpen: query.checkpointMinutesFromOpen }),
              ...(query.includePrev2Close === undefined ? {} : { includePrev2Close: query.includePrev2Close }),
              dailyRows: [...equityDaily, ...noise.dailyRows],
              checkpointRows: noise.checkpointRows,
            })
            if (Result.isFailure(res)) {
              throw new Error(`v4 baseline build failed: ${res.failure.message}`)
            }
            if (!trailingBaselineCoversQuery(query, res.success)) {
              throw new Error(`v4 baseline coverage incomplete for ${day.session}`)
            }
            return res.success
          },
          noRetry,
        )
        baseline = built
        ctx.set(baselineKey(day.session), baseline)
        const baselineHash = digest(baseline)
        const initialJournal: V4ShadowJournal = {
          session: day.session,
          minutes: day.minutes,
          openMs: day.openMs,
          warmedUpBeforeOpen,
          baselineHash,
          revision: market.revision,
          lastMinute: -1,
          evaluatedTicks: 0,
          missedDecisionWindows: 0,
          barExpected: 0,
          barMissing: 0,
          cuts: [],
          tickets: [],
          takenSleeve1ByVariant: {},
          completedTurnsByVariant: {},
        }
        ctx.set(journalKey(day.session), initialJournal)
        ctx.set(panelKey(day.session), pack({} satisfies Panel))
      }

      const loadedJournal = await ctx.get<V4ShadowJournal>(journalKey(day.session))
      if (loadedJournal === null) {
        throw new RangeError('Missing v4 shadow session journal after warmup')
      }
      let journal: V4ShadowJournal = loadedJournal

      // 4. Resume any pending forward-quote cut interrupted by restart
      const pending = await ctx.get<V4ShadowCut>('pending')
      if (pending !== null) {
        stage = 'forward-quotes'
        const names = v4CutQuoteSymbols(pending)
        const end = Math.min(pending.at + quoteWindowMs, closeTime(day) - 1)
        const wait = end + 2_000 - (await ctx.date.now())
        if (wait > 0) await ctx.sleep(wait)
        const quotes =
          names.length > 0 && end > pending.at
            ? await ctx.run(
                `v4-quotes-${pending.minute}`,
                async () => {
                  try {
                    return await market.quotes(names, pending.at, end, signal, 'forward')
                  } catch {
                    return null
                  }
                },
                noRetry,
              )
            : {}
        journal = settleV4ShadowCut(journal, pending, quotes)
        ctx.set(journalKey(day.session), journal)
        ctx.clear('pending')
      }

      // 5. Check whether next target minute is due yet
      const nextMinute = v4NextDueMinute(day, journal.lastMinute, journal, variants)
      if (nextMinute === null) {
        ctx.clear('fault')
        await armTick(ctx, closeTime(day) + postCloseAuditDelayMs)
        return
      }
      const nextDueMs = v4DueTimeForMinute(day, nextMinute)
      now = await ctx.date.now()
      if (now < nextDueMs) {
        ctx.clear('fault')
        await armTick(ctx, nextDueMs)
        return
      }

      // Advance to the latest completed minute that is due (capped at nextDueMinute when catching up cleanly,
      // or the latest completed minute so an outage never stalls behind real time).
      const latestCompleted = Math.min(day.minutes - 2, Math.floor((now - day.openMs - barDelayMs) / minuteMs) - 1)
      const targetMinute = Math.max(nextMinute, latestCompleted)
      let skippedDecisionWindows = 0
      for (let m = nextMinute; m < targetMinute; m++) {
        if (isEntryTickForVariants(day, m, journal, variants)) skippedDecisionWindows += 1
      }

      // 6. Incremental 1-minute IEX bar fetch for all 20 symbols
      stage = 'bars'
      const batch = await ctx.run(
        `v4-bars-${journal.lastMinute + 1}-${targetMinute}`,
        () => market.bars(day, v4AllSymbols, journal.lastMinute, targetMinute, signal),
        noRetry,
      )
      const cov = countPanelCoverage(batch)
      if (cov.empty) {
        throw new Error(
          `Empty IEX 1Min bar batch for ${day.session} minutes ${journal.lastMinute + 1}..${targetMinute}`,
        )
      }
      const packedPanel = await ctx.get<string>(panelKey(day.session))
      const priorPanel = packedPanel === null ? ({} satisfies Panel) : unpack<Panel>(packedPanel)
      const nextPanel = extendPanel(priorPanel, batch, journal.lastMinute + 1, targetMinute + 1)

      // 7. Fetch live shortability + fresh indications ONLY on entry-eligible ticks.
      // Keep nextPanel in memory until all fallible pre-decision reads succeed so a transient
      // asset/indication failure never leaves panel length ahead of journal.lastMinute.
      const shortSymbols = v4EntryShortCheckSymbols(day, targetMinute, journal, variants)
      let shortableAssets: Readonly<Record<string, V4AssetShortInfo>> = {}
      let indications: Quotes = {}
      if (shortSymbols.length > 0) {
        stage = 'assets'
        shortableAssets = await ctx.run(
          `v4-assets-${targetMinute}`,
          () => market.shortableAssets(shortSymbols, signal),
          noRetry,
        )
        stage = 'indications'
        indications = await ctx.run(
          `v4-indications-${targetMinute}`,
          () => market.indications(v4AllSymbols, signal),
          noRetry,
        )
      }

      const cutAtMs = await ctx.date.now()
      const cut = evaluateV4ShadowTick({
        day,
        throughMinute: targetMinute,
        observedAtMs: cutAtMs,
        panel: nextPanel,
        baseline,
        indications,
        shortableAssets,
        journal,
        variants,
      })

      journal = {
        ...journal,
        missedDecisionWindows: journal.missedDecisionWindows + skippedDecisionWindows,
        barExpected: journal.barExpected + cov.expected,
        barMissing: journal.barMissing + cov.missing,
      }

      // 8. Persist extended panel atomically with either pending cut or advanced journal cursor.
      const names = v4CutQuoteSymbols(cut)
      if (names.length > 0) {
        stage = 'forward-quotes'
        ctx.set(panelKey(day.session), pack(nextPanel))
        ctx.set(journalKey(day.session), journal)
        ctx.set('pending', cut)
        const end = Math.min(cut.at + quoteWindowMs, closeTime(day) - 1)
        const wait = end + 2_000 - (await ctx.date.now())
        if (wait > 0) await ctx.sleep(wait)
        const quotes =
          end > cut.at
            ? await ctx.run(
                `v4-quotes-${cut.minute}`,
                async () => {
                  try {
                    return await market.quotes(names, cut.at, end, signal, 'forward')
                  } catch {
                    return null
                  }
                },
                noRetry,
              )
            : null
        journal = settleV4ShadowCut(journal, cut, quotes)
        ctx.clear('pending')
      } else {
        ctx.set(panelKey(day.session), pack(nextPanel))
        journal = {
          ...journal,
          lastMinute: targetMinute,
          evaluatedTicks: journal.evaluatedTicks + 1,
        }
      }
      ctx.set(journalKey(day.session), journal)
      ctx.clear('fault')

      const followingMinute = v4NextDueMinute(day, journal.lastMinute, journal, variants)
      if (followingMinute === null) {
        await armTick(ctx, closeTime(day) + postCloseAuditDelayMs)
      } else {
        await armTick(ctx, v4DueTimeForMinute(day, followingMinute))
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const at = await ctx.date.now()
      ctx.set('fault', { at, stage, detail } satisfies V4Fault)
      ctx.console.warn('BaynV4Shadow tick faulted; scheduling retry', stage, detail)
      await armTick(ctx, at + minuteMs)
    }
  },
  status: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext) => {
    requireOwner(ctx)
    const window = await ctx.get<V4ShadowWindow>('window')
    const next = await ctx.get<number>('next')
    const fault = await ctx.get<V4Fault>('fault')
    const latestReceipt = await ctx.get<V4ShadowSessionReceipt>('latestReceipt')
    const activeJournal = window === null ? null : await ctx.get<V4ShadowJournal>(journalKey(window.day.session))
    const openPositions = activeJournal?.tickets.filter((t) => t.open).length ?? 0
    return {
      service: v4ShadowService,
      key: v4ShadowKey,
      policyHash: v4ShadowPolicy.hash,
      revision: market.revision,
      variants: variants.map((v) => v.id),
      session: window?.day.session ?? null,
      sessionMinutes: window?.day.minutes ?? null,
      openAt: window === null ? null : utcInstantFromEpochMillis(window.day.openMs),
      nextTickAt: next === null ? null : utcInstantFromEpochMillis(next),
      warmedUp: activeJournal !== null,
      warmedUpBeforeOpen: activeJournal?.warmedUpBeforeOpen ?? null,
      baselineHash: activeJournal?.baselineHash ?? null,
      lastMinute: activeJournal?.lastMinute ?? null,
      barCoverage:
        activeJournal === null ? null : { expected: activeJournal.barExpected, missing: activeJournal.barMissing },
      openPositions,
      totalTickets: activeJournal?.tickets.length ?? 0,
      fault,
      latestReceipt:
        latestReceipt === null
          ? null
          : {
              date: latestReceipt.date,
              auditComplete: latestReceipt.auditComplete,
              primaryVariantId: latestReceipt.primaryVariantId,
              sipNetPnlMicros: latestReceipt.primary.sip.netPnlMicros,
              iexNetPnlMicros: latestReceipt.primary.iex.netPnlMicros,
              sipFillRateBps: latestReceipt.primary.sip.fillRateBps,
            },
    }
  }),
  results: restate.handlers.object.shared(
    { input: optionalSessionInputSerde },
    async (ctx: restate.ObjectSharedContext, input?: { session?: string }) => {
      requireOwner(ctx)
      const window = await ctx.get<V4ShadowWindow>('window')
      const session =
        typeof input?.session === 'string' && isIsoDate(input.session)
          ? input.session
          : (window?.day.session ?? (await ctx.get<V4ShadowSessionReceipt>('latestReceipt'))?.date ?? null)
      if (session === null) return null
      return {
        session,
        policyHash: v4ShadowPolicy.hash,
        journal: await ctx.get<V4ShadowJournal>(journalKey(session)),
        receipt: await ctx.get<V4ShadowSessionReceipt>(receiptKey(session)),
      }
    },
  ),
  dayReceipt: restate.handlers.object.shared(
    { input: sessionInputSerde },
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<V4ShadowSessionReceipt | null> => {
      requireOwner(ctx)
      if (typeof input?.session !== 'string' || !isIsoDate(input.session)) return null
      return ctx.get<V4ShadowSessionReceipt>(receiptKey(input.session))
    },
  ),
})

export const makeV4Shadow = (
  market: V4ShadowMarket,
  hooks: readonly restate.HooksProvider[] = [],
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
) =>
  restate.object({
    name: v4ShadowService,
    handlers: v4ShadowHandlers(market, variants),
    options: {
      inactivityTimeout: 90_000,
      abortTimeout: 15_000,
      enableLazyState: true,
      hooks: [...hooks],
    },
  })
