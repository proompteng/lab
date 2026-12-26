import { Result } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import type {
  PriorSessionCheckpointSummary,
  PriorSessionDailySummary,
} from '@/src/market-data/intraday/trailing-baseline'
import { isIsoDate, type IsoDate } from '@/src/schemas'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import type { IntradayAlphaFundedExitPlan } from '@/src/strategy/intraday-alpha/exit-plan'
import type { Quotes } from '../intraday-shadow/book'
import type { ShadowSession, V4AssetShortInfo } from '../intraday-shadow/market'
import type { QuoteRead, ShadowQuote } from '../intraday-shadow/quotes'

export const digest = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))
export const before = (a: string, b: string): boolean => Date.parse(a) < Date.parse(b)
export const sameTime = (a: string, b: string): boolean => Date.parse(a) === Date.parse(b)

export const requireIsoDate = (session: string): IsoDate => {
  if (!isIsoDate(session)) throw new RangeError(`Invalid v4 shadow session date: ${session}`)
  return session
}

export const priceToMicros = (price: number, rounding: 'UP' | 'DOWN' | 'NEAREST' = 'NEAREST'): bigint => {
  const scaled = price * 1_000_000
  if (rounding === 'UP') return BigInt(Math.ceil(scaled - 1e-9))
  if (rounding === 'DOWN') return BigInt(Math.floor(scaled + 1e-9))
  return BigInt(Math.round(scaled))
}

export const formatNYWallTime = (sessionMinutes: 210 | 390): { readonly open: string; readonly close: string } => ({
  open: '09:30',
  close: sessionMinutes === 210 ? '13:00' : '16:00',
})

export const sipAuditKey = (symbol: string, at: number): string => `${symbol}@${at}`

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
