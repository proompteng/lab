import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { intradayInstantNanos } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import {
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  isIsoDate,
  strictParseOptions,
} from '@/src/schemas'
import {
  anchors,
  micros,
  sessionVwap,
  type IntradayBar,
  type Series,
} from '@/src/strategy/deterministic-intraday-core/model'
import { calculateSessionFees, type FeeInput } from '@/src/strategy/execution-model/fees'
import { roundDiv } from '@/src/strategy/execution-model/fixed-point'
import {
  intradayExecutionModel,
  retainedIntradayExecutionModel,
  sp100EntrySymbols,
} from '@/src/strategy/intraday-market'

export type TradeSide = 'LONG' | 'SHORT'
export type FeeScheduleChoice = 'effective-dated' | 'retained-2026-07-01'

export type OpeningContinuationReason =
  | 'INSUFFICIENT_OPENING_RANGE'
  | 'OPENING_RANGE_WIDTH_OUT_OF_BOUNDS'
  | 'LAST_HOUR_NO_NEW_ENTRY'
  | 'RECENT_TRIGGER_COOLDOWN'
  | 'POST_EXIT_SYMBOL_COOLDOWN'
  | 'MAX_SYMBOL_TRADES_PER_SESSION'
  | 'MAX_OPEN_POSITIONS_REACHED'
  | 'OUTRANKED_SIMULTANEOUS_CANDIDATE'
  | 'MISSING_ENTRY_BAR'
  | 'ENTRY_GAP_PAST_STOP'
  | 'ENTRY_GAP_PAST_TARGET'
  | 'ENTRY_GAP_ERODED_REWARD_RISK'
  | 'INSUFFICIENT_SIZE_FOR_LIMITS'
  | 'HOLD_MISSING_BAR_GAP'
  | 'EXIT_TAKE_PROFIT'
  | 'EXIT_STOP_LOSS'
  | 'EXIT_STOP_GAP_LOSS'
  | 'EXIT_ADVERSE_SAME_BAR_COLLISION'
  | 'EXIT_MAX_HOLD_45M'
  | 'EXIT_INTRADAY_HARD_FLAT'
  | 'EXIT_LATE_FLATTEN_AFTER_DATA_GAP'
  | 'REALIZED_LOSS_EXCEEDED_PLANNED_STOP'

export type ExitReason =
  | 'EXIT_TAKE_PROFIT'
  | 'EXIT_STOP_LOSS'
  | 'EXIT_STOP_GAP_LOSS'
  | 'EXIT_ADVERSE_SAME_BAR_COLLISION'
  | 'EXIT_MAX_HOLD_45M'
  | 'EXIT_INTRADAY_HARD_FLAT'
  | 'EXIT_LATE_FLATTEN_AFTER_DATA_GAP'

export const openingContinuationRules = Object.freeze({
  schemaVersion: 'bayn.jev-opening-continuation.proxy.v1',
  sessionTimeZone: 'America/New_York',
  regularOpenNy: '09:30',
  regularCloseNy: '16:00',
  sessionMinutes: 390,
  openingRangeMinutes: 15,
  minOpeningRangeValidBars: 12,
  minOpeningRangeWidthBps: 20,
  maxOpeningRangeWidthBps: 400,
  earliestDecisionMinute: 16,
  latestDecisionMinute: 388,
  lastHourNoNewEntryMinute: 330,
  rvolWindowMinutes: 15,
  rvolMinValidBars: 10,
  rvolMinRatio: 1.35,
  rvolScoreCap: 5.0,
  minBreakoutProgress: 0.05,
  maxBreakoutProgress: 1.5,
  minTwoBarDollarVolumeUsd: 100_000,
  triggerCooldownMinutes: 20,
  postExitCooldownMinutes: 20,
  maxFilledTradesPerSymbolPerSession: 2,
  maxOpenPositions: 1,
  leverageAllowed: false,
  maxNotionalUsd: 18_000,
  maxStopRiskUsd: 65,
  minStopDistanceBps: 25,
  maxStopDistanceBps: 150,
  targetRiskRewardMultiple: 2,
  minEffectiveRewardRiskAfterEntryGap: 1.2,
  maxHoldMinutes: 45,
  hardFlatMinute: 385,
  observedEarlyCloseMinMinute: 180,
  observedEarlyCloseMaxMinute: 215,
  tieBreakOrder: ['causalScore desc', 'rvolMicros desc', 'breakDollarVolumeMicros desc', 'symbol asc'],
  fillAssumption:
    'next-minute open entry; entry-bar stop checked without target credit; adverse-first same-bar collision; open fill on stop gaps; resting limit fill on targets; flatten intraday',
  proxyNotice:
    'DEVELOPMENT PROXY ONLY: OHLCV minute bars approximate fills and bar VWAP as (H+L+C)/3. Not actionable quote evidence or tradable proof; parent must retest on actionable quotes.',
})

export const openingContinuationRulesHash = Result.getOrThrow(canonicalHashV1Result(openingContinuationRules))

const MINUTE_NANOS = 60_000_000_000n
const MAX_NOTIONAL_MICROS = 18_000_000_000n
const MAX_STOP_RISK_MICROS = 65_000_000n
const MIN_BREAK_DOLLAR_VOLUME_MICROS = 100_000n * 1_000_000n
const REGULAR_OPEN_NY_MINUTES = 9 * 60 + 30
const SESSION_MINUTES = openingContinuationRules.sessionMinutes

const OhlcvBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  at: UtcSourceTimestampSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  volume: NonNegativeIntegerSchema,
})

const OhlcvInputSchema = Schema.NonEmptyArray(OhlcvBarSchema)

export interface OhlcvBar {
  readonly symbol: string
  readonly at: string
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

export interface OpeningContinuationOptions {
  readonly allowedSymbols?: readonly string[]
  readonly earlyCloseDates?: readonly string[]
  readonly feeSchedule?: FeeScheduleChoice
}

export interface NormalizedBar {
  readonly symbol: string
  readonly at: string
  readonly minuteNanos: bigint
  readonly session: string
  readonly weekday: string
  readonly minuteIndex: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly openMicros: bigint
  readonly highMicros: bigint
  readonly lowMicros: bigint
  readonly closeMicros: bigint
  readonly volume: number
  readonly proxyVwap: number
}

export interface OpeningRange {
  readonly validBars: number
  readonly orHighMicros: bigint
  readonly orLowMicros: bigint
  readonly orMidMicros: bigint
  readonly orWidthMicros: bigint
  readonly orWidthBps: number
}

export interface RankedBreakCandidate {
  readonly session: string
  readonly symbol: string
  readonly side: TradeSide
  readonly decisionMinute: number
  readonly decisionAt: string
  readonly entryMinute: number
  readonly referenceCloseMicros: bigint
  readonly stopMicros: bigint
  readonly targetMicros: bigint
  readonly orHighMicros: bigint
  readonly orLowMicros: bigint
  readonly orMidMicros: bigint
  readonly orWidthBps: number
  readonly vwapAtDecision: number
  readonly rvol: number
  readonly rvolMicros: number
  readonly breakoutProgress: number
  readonly vwapSeparation: number
  readonly breakDollarVolumeMicros: bigint
  readonly causalScore: number
}

export interface AuditableTrade {
  readonly session: string
  readonly symbol: string
  readonly side: TradeSide
  readonly decisionMinute: number
  readonly decisionAt: string
  readonly entryMinute: number
  readonly entryAt: string
  readonly exitMinute: number
  readonly exitAt: string
  readonly holdMinutes: number
  readonly shares: number
  readonly referenceCloseUsd: number
  readonly entryPriceUsd: number
  readonly exitPriceUsd: number
  readonly initialStopUsd: number
  readonly initialTargetUsd: number
  readonly entryNotionalUsd: number
  readonly exitNotionalUsd: number
  readonly turnoverUsd: number
  readonly plannedStopRiskUsd: number
  readonly grossUsd: number
  readonly realizedLossExceededPlannedStop: boolean
  readonly exitReason: ExitReason
  readonly adverseSameBarCollision: boolean
  readonly gapThroughStop: boolean
  readonly missingBarsDuringHold: number
  readonly rvol: number
  readonly causalScore: number
  readonly breakoutProgress: number
  readonly vwapAtDecisionUsd: number
  readonly orHighUsd: number
  readonly orLowUsd: number
  readonly orWidthBps: number
}

export interface SkippedSession {
  readonly session: string
  readonly reason: 'SCHEDULED_EARLY_CLOSE' | 'OBSERVED_EARLY_CLOSE'
  readonly barCount: number
  readonly maxMinuteIndex: number
  readonly maxMinuteNy: string
}

export interface SessionSummary {
  readonly session: string
  readonly tradesCount: number
  readonly wins: number
  readonly losses: number
  readonly flatTrades: number
  readonly longTrades: number
  readonly shortTrades: number
  readonly grossUsd: number
  readonly turnoverUsd: number
  readonly explicitFees: {
    readonly scheduleVersion: string
    readonly commissionUsd: number
    readonly secUsd: number
    readonly tafUsd: number
    readonly catUsd: number
    readonly totalUsd: number
  }
  readonly netAfterExplicitFeesUsd: number
  readonly stress1bpCostUsd: number
  readonly stress2bpCostUsd: number
  readonly netPlus1bpEachLegUsd: number
  readonly netPlus2bpEachLegUsd: number
  readonly intradayTradeGrossDrawdownUsd: number
  readonly intradayTradePlus1bpDrawdownUsd: number
  readonly intradayTradePlus2bpDrawdownUsd: number
  readonly maxEntryNotionalUsd: number
  readonly maxPlannedStopRiskUsd: number
  readonly maxObservedHoldMinutes: number
  readonly reasonCounts: Record<string, number>
  readonly trades: readonly AuditableTrade[]
}

const nyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
})

const microsToUsd = (value: bigint): number => {
  const numeric = Number(value)
  if (!Number.isSafeInteger(numeric)) {
    throw new RangeError('Monetary total exceeds safe microdollar precision')
  }
  return numeric / 1_000_000
}

const roundHalfUp = (numerator: bigint, denominator: bigint): bigint =>
  Result.getOrThrow(roundDiv(numerator, denominator))

const formatNyMinute = (minuteIndex: number): string => {
  const totalMinutes = REGULAR_OPEN_NY_MINUTES + minuteIndex
  const hour = Math.floor(totalMinutes / 60)
  const minute = totalMinutes % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

const extractNyParts = (epochMs: number) => {
  const parts = nyFormatter.formatToParts(epochMs)
  const lookup = (type: Intl.DateTimeFormatPartTypes): string => {
    const found = parts.find((part) => part.type === type)
    if (found === undefined) throw new RangeError(`Missing New York time part: ${type}`)
    return found.value
  }
  const year = lookup('year')
  const month = lookup('month')
  const day = lookup('day')
  const weekday = lookup('weekday')
  const rawHour = Number(lookup('hour'))
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = Number(lookup('minute'))
  return {
    session: `${year}-${month}-${day}`,
    weekday,
    minuteIndex: hour * 60 + minute - REGULAR_OPEN_NY_MINUTES,
  }
}

const nyScheduledEarlyCloses = (year: number): ReadonlySet<string> => {
  const dates = new Set<string>()
  const pad = (n: number) => String(n).padStart(2, '0')

  // Day after US Thanksgiving (4th Thursday of November + 1 day)
  const nov1Dow = new Date(Date.UTC(year, 10, 1)).getUTCDay()
  const firstThursday = 1 + ((4 - nov1Dow + 7) % 7)
  const blackFriday = firstThursday + 21 + 1
  dates.add(`${year}-11-${pad(blackFriday)}`)

  // Christmas Eve (Dec 24) when Mon-Fri
  const dec24Dow = new Date(Date.UTC(year, 11, 24)).getUTCDay()
  if (dec24Dow >= 1 && dec24Dow <= 5) {
    dates.add(`${year}-12-24`)
  }

  // Day before Independence Day (Jul 3) when Mon-Thu (i.e. Jul 4 is Tue-Fri)
  const jul3Dow = new Date(Date.UTC(year, 6, 3)).getUTCDay()
  if (jul3Dow >= 1 && jul3Dow <= 4) {
    dates.add(`${year}-07-03`)
  }

  return dates
}

const incrementReason = (counts: Map<string, number>, reason: OpeningContinuationReason): void => {
  counts.set(reason, (counts.get(reason) ?? 0) + 1)
}

const sortedReasonObject = (counts: Map<string, number>): Record<string, number> => {
  const entries = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return Object.fromEntries(entries)
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

const maxDrawdownMicros = (pnls: readonly bigint[]): bigint => {
  let equity = 0n
  let peak = 0n
  let maxDd = 0n
  for (const pnl of pnls) {
    equity += pnl
    if (equity > peak) peak = equity
    const drawdown = peak - equity
    if (drawdown > maxDd) maxDd = drawdown
  }
  return maxDd
}

const toIntradayBar = (bar: NormalizedBar): IntradayBar => ({
  open: bar.open,
  high: bar.high,
  low: bar.low,
  close: bar.close,
  vwap: bar.proxyVwap,
  volume: bar.volume,
})

const computeOpeningRange = (
  bars: readonly (NormalizedBar | null)[],
): { readonly range: OpeningRange | null; readonly reason: OpeningContinuationReason | null } => {
  let validBars = 0
  let orHighMicros = 0n
  let orLowMicros = 0n
  for (let i = 0; i < openingContinuationRules.openingRangeMinutes; i++) {
    const bar = bars[i] ?? null
    if (bar === null) continue
    if (validBars === 0) {
      orHighMicros = bar.highMicros
      orLowMicros = bar.lowMicros
    } else {
      if (bar.highMicros > orHighMicros) orHighMicros = bar.highMicros
      if (bar.lowMicros < orLowMicros) orLowMicros = bar.lowMicros
    }
    validBars++
  }
  if (validBars < openingContinuationRules.minOpeningRangeValidBars || orHighMicros <= orLowMicros) {
    return { range: null, reason: 'INSUFFICIENT_OPENING_RANGE' }
  }
  const orWidthMicros = orHighMicros - orLowMicros
  const orMidMicros = (orHighMicros + orLowMicros) / 2n
  const orWidthBps = (Number(orWidthMicros) / Number(orMidMicros)) * 10_000
  if (
    orWidthBps < openingContinuationRules.minOpeningRangeWidthBps ||
    orWidthBps > openingContinuationRules.maxOpeningRangeWidthBps
  ) {
    return { range: null, reason: 'OPENING_RANGE_WIDTH_OUT_OF_BOUNDS' }
  }
  return {
    range: { validBars, orHighMicros, orLowMicros, orMidMicros, orWidthMicros, orWidthBps },
    reason: null,
  }
}

export const compareBreakCandidates = (a: RankedBreakCandidate, b: RankedBreakCandidate): number => {
  if (b.causalScore !== a.causalScore) return b.causalScore - a.causalScore
  if (b.rvolMicros !== a.rvolMicros) return b.rvolMicros - a.rvolMicros
  if (b.breakDollarVolumeMicros !== a.breakDollarVolumeMicros) {
    return b.breakDollarVolumeMicros > a.breakDollarVolumeMicros ? 1 : -1
  }
  return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0
}

/**
 * Pure, strictly causal evaluation of all allowed symbols at a single completed decision minute `m`.
 * Reads ONLY indices `0..m` from each symbol's arrays.
 */
export const evaluateOpeningContinuationMinute = (input: {
  readonly session: string
  readonly minute: number
  readonly allowedSymbols: readonly string[]
  readonly barsBySymbol: ReadonlyMap<string, readonly (NormalizedBar | null)[]>
  readonly seriesBySymbol: ReadonlyMap<string, Series>
  readonly openingRangesBySymbol: ReadonlyMap<string, OpeningRange>
}): RankedBreakCandidate[] => {
  const { session, minute, allowedSymbols, barsBySymbol, seriesBySymbol, openingRangesBySymbol } = input
  if (
    minute < openingContinuationRules.earliestDecisionMinute ||
    minute > openingContinuationRules.latestDecisionMinute
  ) {
    return []
  }

  const candidates: RankedBreakCandidate[] = []
  for (const symbol of allowedSymbols) {
    const range = openingRangesBySymbol.get(symbol)
    const bars = barsBySymbol.get(symbol)
    const series = seriesBySymbol.get(symbol)
    if (range === undefined || bars === undefined || series === undefined) continue

    const breakBar = bars[minute - 1] ?? null
    const confirmBar = bars[minute] ?? null
    if (breakBar === null || confirmBar === null) continue

    // Strictly earlier trailing volume baseline: [max(0, m-16) .. m-2]
    const trailingStart = Math.max(0, minute - 1 - openingContinuationRules.rvolWindowMinutes)
    const trailingEnd = minute - 2
    const trailingVolumes: number[] = []
    for (let i = trailingStart; i <= trailingEnd; i++) {
      const bar = bars[i] ?? null
      if (bar !== null) trailingVolumes.push(bar.volume)
    }
    if (trailingVolumes.length < openingContinuationRules.rvolMinValidBars) continue

    const baselinePerMin = median(trailingVolumes)
    if (!(baselinePerMin > 0)) continue
    const rvol = (breakBar.volume + confirmBar.volume) / 2 / baselinePerMin
    if (rvol < openingContinuationRules.rvolMinRatio) continue

    const breakDollarVolumeMicros =
      BigInt(breakBar.volume) * breakBar.closeMicros + BigInt(confirmBar.volume) * confirmBar.closeMicros
    if (breakDollarVolumeMicros < MIN_BREAK_DOLLAR_VOLUME_MICROS) continue

    const vwapM = sessionVwap(series, minute)
    if (!Number.isFinite(vwapM) || vwapM <= 0) continue

    const orHigh = Number(range.orHighMicros) / 1_000_000
    const orLow = Number(range.orLowMicros) / 1_000_000
    const orWidth = Number(range.orWidthMicros) / 1_000_000

    let side: TradeSide | null = null
    let breakoutProgress = 0

    const isLong =
      breakBar.closeMicros > range.orHighMicros &&
      confirmBar.closeMicros > range.orHighMicros &&
      confirmBar.closeMicros >= breakBar.closeMicros &&
      confirmBar.closeMicros > confirmBar.openMicros &&
      confirmBar.lowMicros >= range.orMidMicros &&
      confirmBar.close > vwapM

    const isShort =
      breakBar.closeMicros < range.orLowMicros &&
      confirmBar.closeMicros < range.orLowMicros &&
      confirmBar.closeMicros <= breakBar.closeMicros &&
      confirmBar.closeMicros < confirmBar.openMicros &&
      confirmBar.highMicros <= range.orMidMicros &&
      confirmBar.close < vwapM

    if (isLong) {
      side = 'LONG'
      breakoutProgress = (confirmBar.close - orHigh) / orWidth
    } else if (isShort) {
      side = 'SHORT'
      breakoutProgress = (orLow - confirmBar.close) / orWidth
    } else {
      continue
    }

    if (
      breakoutProgress < openingContinuationRules.minBreakoutProgress ||
      breakoutProgress > openingContinuationRules.maxBreakoutProgress
    ) {
      continue
    }

    const vwapSeparation = Math.abs(confirmBar.close - vwapM) / orWidth
    const rvolCapped = Math.min(rvol, openingContinuationRules.rvolScoreCap)
    const causalScore = Math.round(rvolCapped * (1 + breakoutProgress + 0.5 * vwapSeparation) * 1e6)
    const rvolMicros = Math.round(rvol * 1e6)

    const refMicros = confirmBar.closeMicros
    const minStopDist = roundHalfUp(refMicros * BigInt(openingContinuationRules.minStopDistanceBps), 10_000n)
    const maxStopDist = roundHalfUp(refMicros * BigInt(openingContinuationRules.maxStopDistanceBps), 10_000n)
    const rawStopDist = side === 'LONG' ? refMicros - range.orMidMicros : range.orMidMicros - refMicros
    const stopDist = rawStopDist < minStopDist ? minStopDist : rawStopDist > maxStopDist ? maxStopDist : rawStopDist
    if (stopDist <= 0n) continue

    const stopMicros = side === 'LONG' ? refMicros - stopDist : refMicros + stopDist
    const targetMicros =
      side === 'LONG'
        ? refMicros + BigInt(openingContinuationRules.targetRiskRewardMultiple) * stopDist
        : refMicros - BigInt(openingContinuationRules.targetRiskRewardMultiple) * stopDist
    if (stopMicros <= 0n || targetMicros <= 0n) continue

    // Reuse deterministic-intraday-core anchor bracket validation
    anchors(microsToUsd(refMicros), microsToUsd(stopMicros), microsToUsd(targetMicros))

    candidates.push({
      session,
      symbol,
      side,
      decisionMinute: minute,
      decisionAt: confirmBar.at,
      entryMinute: minute + 1,
      referenceCloseMicros: refMicros,
      stopMicros,
      targetMicros,
      orHighMicros: range.orHighMicros,
      orLowMicros: range.orLowMicros,
      orMidMicros: range.orMidMicros,
      orWidthBps: range.orWidthBps,
      vwapAtDecision: vwapM,
      rvol,
      rvolMicros,
      breakoutProgress,
      vwapSeparation,
      breakDollarVolumeMicros,
      causalScore,
    })
  }

  candidates.sort(compareBreakCandidates)
  return candidates
}

interface OpenPosition {
  readonly candidate: RankedBreakCandidate
  readonly entryMinute: number
  readonly entryAt: string
  readonly entryMicros: bigint
  readonly shares: bigint
  readonly effectiveStopDist: bigint
  readonly plannedStopRiskMicros: bigint
  readonly deadlineMinute: number
  missingBarsDuringHold: number
}

interface ClosedPositionInternal {
  readonly trade: AuditableTrade
  readonly grossMicros: bigint
  readonly turnoverMicros: bigint
  readonly entryNotionalMicros: bigint
  readonly plannedStopRiskMicros: bigint
  readonly entryFeeInput: FeeInput
  readonly exitFeeInput: FeeInput
}

const buildClosedPosition = (
  pos: OpenPosition,
  exitMinute: number,
  exitBar: NormalizedBar,
  exitMicros: bigint,
  exitReason: ExitReason,
  adverseSameBarCollision: boolean,
  gapThroughStop: boolean,
): ClosedPositionInternal => {
  const { candidate, entryMinute, entryAt, entryMicros, shares, plannedStopRiskMicros } = pos
  const entryNotionalMicros = shares * entryMicros
  const exitNotionalMicros = shares * exitMicros
  const turnoverMicros = entryNotionalMicros + exitNotionalMicros
  const grossMicros =
    candidate.side === 'LONG' ? exitNotionalMicros - entryNotionalMicros : entryNotionalMicros - exitNotionalMicros
  const realizedLossExceededPlannedStop = -grossMicros > plannedStopRiskMicros
  const quantityAtoms = shares * quantityScale
  const entryFeeInput: FeeInput = {
    symbol: candidate.symbol,
    side: candidate.side === 'LONG' ? 'buy' : 'sell',
    quantityAtoms,
    notionalMicros: entryNotionalMicros,
  }
  const exitFeeInput: FeeInput = {
    symbol: candidate.symbol,
    side: candidate.side === 'LONG' ? 'sell' : 'buy',
    quantityAtoms,
    notionalMicros: exitNotionalMicros,
  }
  const trade: AuditableTrade = {
    session: candidate.session,
    symbol: candidate.symbol,
    side: candidate.side,
    decisionMinute: candidate.decisionMinute,
    decisionAt: candidate.decisionAt,
    entryMinute,
    entryAt,
    exitMinute,
    exitAt: exitBar.at,
    holdMinutes: exitMinute - entryMinute,
    shares: Number(shares),
    referenceCloseUsd: microsToUsd(candidate.referenceCloseMicros),
    entryPriceUsd: microsToUsd(entryMicros),
    exitPriceUsd: microsToUsd(exitMicros),
    initialStopUsd: microsToUsd(candidate.stopMicros),
    initialTargetUsd: microsToUsd(candidate.targetMicros),
    entryNotionalUsd: microsToUsd(entryNotionalMicros),
    exitNotionalUsd: microsToUsd(exitNotionalMicros),
    turnoverUsd: microsToUsd(turnoverMicros),
    plannedStopRiskUsd: microsToUsd(plannedStopRiskMicros),
    grossUsd: microsToUsd(grossMicros),
    realizedLossExceededPlannedStop,
    exitReason,
    adverseSameBarCollision,
    gapThroughStop,
    missingBarsDuringHold: pos.missingBarsDuringHold,
    rvol: candidate.rvol,
    causalScore: candidate.causalScore,
    breakoutProgress: candidate.breakoutProgress,
    vwapAtDecisionUsd: candidate.vwapAtDecision,
    orHighUsd: microsToUsd(candidate.orHighMicros),
    orLowUsd: microsToUsd(candidate.orLowMicros),
    orWidthBps: candidate.orWidthBps,
  }
  return {
    trade,
    grossMicros,
    turnoverMicros,
    entryNotionalMicros,
    plannedStopRiskMicros,
    entryFeeInput,
    exitFeeInput,
  }
}

const evaluateExitOnBar = (pos: OpenPosition, minute: number, bar: NormalizedBar): ClosedPositionInternal | null => {
  const { side, stopMicros, targetMicros } = pos.candidate
  if (minute >= pos.deadlineMinute) {
    const gappedStop = side === 'LONG' ? bar.openMicros < stopMicros : bar.openMicros > stopMicros
    const atStop = bar.openMicros === stopMicros
    if (gappedStop) {
      return buildClosedPosition(pos, minute, bar, bar.openMicros, 'EXIT_STOP_GAP_LOSS', false, true)
    }
    if (atStop) {
      return buildClosedPosition(pos, minute, bar, bar.openMicros, 'EXIT_STOP_LOSS', false, false)
    }
    const maxHoldMinute = pos.entryMinute + openingContinuationRules.maxHoldMinutes
    const reason: ExitReason =
      minute > pos.deadlineMinute
        ? 'EXIT_LATE_FLATTEN_AFTER_DATA_GAP'
        : pos.deadlineMinute === maxHoldMinute && maxHoldMinute < openingContinuationRules.hardFlatMinute
          ? 'EXIT_MAX_HOLD_45M'
          : 'EXIT_INTRADAY_HARD_FLAT'
    return buildClosedPosition(pos, minute, bar, bar.openMicros, reason, false, false)
  }

  const stopHit = side === 'LONG' ? bar.lowMicros <= stopMicros : bar.highMicros >= stopMicros
  const targetHit = side === 'LONG' ? bar.highMicros >= targetMicros : bar.lowMicros <= targetMicros
  const stopGapped = side === 'LONG' ? bar.openMicros < stopMicros : bar.openMicros > stopMicros

  // Adverse-first resolution: stop always wins on same-bar collision.
  if (stopHit && targetHit) {
    return buildClosedPosition(
      pos,
      minute,
      bar,
      stopGapped ? bar.openMicros : stopMicros,
      'EXIT_ADVERSE_SAME_BAR_COLLISION',
      true,
      stopGapped,
    )
  }
  if (stopHit) {
    return buildClosedPosition(
      pos,
      minute,
      bar,
      stopGapped ? bar.openMicros : stopMicros,
      stopGapped ? 'EXIT_STOP_GAP_LOSS' : 'EXIT_STOP_LOSS',
      false,
      stopGapped,
    )
  }
  if (targetHit) {
    // Conservative resting limit target fill: never credit favorable gap windfalls past target.
    return buildClosedPosition(pos, minute, bar, targetMicros, 'EXIT_TAKE_PROFIT', false, false)
  }
  return null
}

/**
 * Pure position exit simulator exported for targeted gap/collision/hard-flat unit tests.
 */
export const simulatePositionExit = (input: {
  readonly candidate: RankedBreakCandidate
  readonly entryMinute: number
  readonly entryBar: NormalizedBar
  readonly shares: bigint
  readonly bars: readonly (NormalizedBar | null)[]
}): { readonly closed: ClosedPositionInternal; readonly reasonCounts: Record<string, number> } => {
  const { candidate, entryMinute, entryBar, shares, bars } = input
  const entryMicros = entryBar.openMicros
  const effectiveStopDist =
    candidate.side === 'LONG' ? entryMicros - candidate.stopMicros : candidate.stopMicros - entryMicros
  if (effectiveStopDist <= 0n || shares <= 0n) {
    throw new RangeError('Invalid position geometry for exit simulation')
  }
  const pos: OpenPosition = {
    candidate,
    entryMinute,
    entryAt: entryBar.at,
    entryMicros,
    shares,
    effectiveStopDist,
    plannedStopRiskMicros: shares * effectiveStopDist,
    deadlineMinute: Math.min(
      entryMinute + openingContinuationRules.maxHoldMinutes,
      openingContinuationRules.hardFlatMinute,
    ),
    missingBarsDuringHold: 0,
  }
  const counts = new Map<string, number>()

  const entryStopHit =
    candidate.side === 'LONG' ? entryBar.lowMicros <= candidate.stopMicros : entryBar.highMicros >= candidate.stopMicros
  const entryTargetHit =
    candidate.side === 'LONG'
      ? entryBar.highMicros >= candidate.targetMicros
      : entryBar.lowMicros <= candidate.targetMicros
  if (entryStopHit) {
    const reason: ExitReason = entryTargetHit ? 'EXIT_ADVERSE_SAME_BAR_COLLISION' : 'EXIT_STOP_LOSS'
    const closed = buildClosedPosition(pos, entryMinute, entryBar, candidate.stopMicros, reason, entryTargetHit, false)
    incrementReason(counts, reason)
    if (closed.trade.realizedLossExceededPlannedStop) {
      incrementReason(counts, 'REALIZED_LOSS_EXCEEDED_PLANNED_STOP')
    }
    return { closed, reasonCounts: sortedReasonObject(counts) }
  }

  for (let t = entryMinute + 1; t < SESSION_MINUTES; t++) {
    const bar = bars[t] ?? null
    if (bar === null) {
      pos.missingBarsDuringHold++
      incrementReason(counts, 'HOLD_MISSING_BAR_GAP')
      continue
    }
    const closed = evaluateExitOnBar(pos, t, bar)
    if (closed !== null) {
      incrementReason(counts, closed.trade.exitReason)
      if (closed.trade.realizedLossExceededPlannedStop) {
        incrementReason(counts, 'REALIZED_LOSS_EXCEEDED_PLANNED_STOP')
      }
      return { closed, reasonCounts: sortedReasonObject(counts) }
    }
  }
  throw new RangeError(
    `Incomplete session ${candidate.session}: no valid bar available to flatten open ${candidate.symbol} position before 16:00 NY`,
  )
}

const normalizeAllowedSymbols = (symbols?: readonly string[]): readonly string[] => {
  const source = symbols ?? sp100EntrySymbols
  if (source.length === 0) throw new RangeError('allowedSymbols must be non-empty')
  const seen = new Set<string>()
  for (const symbol of source) {
    if (!Schema.is(SymbolSchema)(symbol) || symbol.includes('/')) {
      throw new RangeError(`Invalid or unsupported equity symbol in allowedSymbols: ${symbol}`)
    }
    if (seen.has(symbol)) {
      throw new RangeError(`Duplicate symbol in allowedSymbols: ${symbol}`)
    }
    seen.add(symbol)
  }
  return [...source].sort()
}

const normalizeEarlyCloseDates = (dates?: readonly string[]): ReadonlySet<string> => {
  const result = new Set<string>()
  if (dates === undefined) return result
  for (const date of dates) {
    if (!isIsoDate(date)) {
      throw new RangeError(`Invalid ISO early-close date: ${date}`)
    }
    result.add(date)
  }
  return result
}

const validateAndNormalizeBars = (input: unknown) => {
  const parsed = Schema.decodeUnknownSync(OhlcvInputSchema, strictParseOptions)(input)
  const seenKeys = new Set<string>()
  const normalized: NormalizedBar[] = []
  let zeroVolumeBars = 0
  for (const raw of parsed) {
    if (raw.symbol.includes('/')) {
      throw new RangeError(`Unsupported crypto symbol in equity OHLCV input: ${raw.symbol}`)
    }
    const minuteNanos = intradayInstantNanos(raw.at)
    if (minuteNanos % MINUTE_NANOS !== 0n) {
      throw new RangeError(`Timestamp must lie on an exact UTC minute start: ${raw.at}`)
    }
    const dedupeKey = `${raw.symbol}:${minuteNanos}`
    if (seenKeys.has(dedupeKey)) {
      throw new RangeError(`Duplicate OHLCV bar for ${raw.symbol} at ${raw.at}`)
    }
    seenKeys.add(dedupeKey)

    if (
      raw.low > raw.open ||
      raw.low > raw.close ||
      raw.high < raw.open ||
      raw.high < raw.close ||
      raw.low > raw.high
    ) {
      throw new RangeError(`Inconsistent OHLC prices for ${raw.symbol} at ${raw.at}`)
    }
    const openMicros = micros(raw.open)
    const highMicros = micros(raw.high)
    const lowMicros = micros(raw.low)
    const closeMicros = micros(raw.close)
    if (
      lowMicros > openMicros ||
      lowMicros > closeMicros ||
      highMicros < openMicros ||
      highMicros < closeMicros ||
      lowMicros > highMicros
    ) {
      throw new RangeError(`Inconsistent microdollar OHLC prices for ${raw.symbol} at ${raw.at}`)
    }

    const epochMs = Number(minuteNanos / 1_000_000n)
    const { session, weekday, minuteIndex } = extractNyParts(epochMs)
    if (weekday === 'Sat' || weekday === 'Sun') {
      throw new RangeError(`Weekend OHLCV bar is not allowed: ${raw.symbol} at ${raw.at}`)
    }
    if (raw.volume === 0) zeroVolumeBars++

    normalized.push({
      symbol: raw.symbol,
      at: raw.at,
      minuteNanos,
      session,
      weekday,
      minuteIndex,
      open: raw.open,
      high: raw.high,
      low: raw.low,
      close: raw.close,
      openMicros,
      highMicros,
      lowMicros,
      closeMicros,
      volume: raw.volume,
      proxyVwap: (raw.high + raw.low + raw.close) / 3,
    })
  }

  normalized.sort((a, b) =>
    a.minuteNanos !== b.minuteNanos
      ? a.minuteNanos < b.minuteNanos
        ? -1
        : 1
      : a.symbol < b.symbol
        ? -1
        : a.symbol > b.symbol
          ? 1
          : 0,
  )
  return { normalized, zeroVolumeBars }
}

const summarizeSide = (trades: readonly ClosedPositionInternal[]) => ({
  tradesCount: trades.length,
  wins: trades.filter((t) => t.grossMicros > 0n).length,
  losses: trades.filter((t) => t.grossMicros < 0n).length,
  flatTrades: trades.filter((t) => t.grossMicros === 0n).length,
  grossUsd: microsToUsd(trades.reduce((sum, t) => sum + t.grossMicros, 0n)),
  turnoverUsd: microsToUsd(trades.reduce((sum, t) => sum + t.turnoverMicros, 0n)),
})

export const runOpeningContinuationProxy = (input: unknown, options?: OpeningContinuationOptions) => {
  const allowedSymbols = normalizeAllowedSymbols(options?.allowedSymbols)
  const allowedSet = new Set(allowedSymbols)
  const manualEarlyCloses = normalizeEarlyCloseDates(options?.earlyCloseDates)
  const feeSchedule: FeeScheduleChoice = options?.feeSchedule ?? 'effective-dated'
  if (feeSchedule !== 'effective-dated' && feeSchedule !== 'retained-2026-07-01') {
    throw new RangeError(`Unsupported feeSchedule: ${String(feeSchedule)}`)
  }
  const feeModel = feeSchedule === 'retained-2026-07-01' ? retainedIntradayExecutionModel : intradayExecutionModel

  const { normalized, zeroVolumeBars } = validateAndNormalizeBars(input)

  const ignoredSymbols = new Set<string>()
  let ignoredBarCount = 0
  let excludedExtendedHoursBars = 0

  const sessionMap = new Map<string, { bars: NormalizedBar[]; maxMinuteIndex: number; barCount: number }>()
  for (const bar of normalized) {
    if (!allowedSet.has(bar.symbol)) {
      ignoredSymbols.add(bar.symbol)
      ignoredBarCount++
      continue
    }
    if (bar.minuteIndex < 0 || bar.minuteIndex >= SESSION_MINUTES) {
      excludedExtendedHoursBars++
      continue
    }
    let bucket = sessionMap.get(bar.session)
    if (bucket === undefined) {
      bucket = { bars: [], maxMinuteIndex: bar.minuteIndex, barCount: 0 }
      sessionMap.set(bar.session, bucket)
    }
    bucket.bars.push(bar)
    bucket.barCount++
    if (bar.minuteIndex > bucket.maxMinuteIndex) bucket.maxMinuteIndex = bar.minuteIndex
  }

  const orderedSessionDates = [...sessionMap.keys()].sort()
  const earlyCloseCache = new Map<number, ReadonlySet<string>>()
  const isScheduledEarlyClose = (sessionDate: string): boolean => {
    if (manualEarlyCloses.has(sessionDate)) return true
    const year = Number(sessionDate.slice(0, 4))
    let set = earlyCloseCache.get(year)
    if (set === undefined) {
      set = nyScheduledEarlyCloses(year)
      earlyCloseCache.set(year, set)
    }
    return set.has(sessionDate)
  }

  const skippedSessions: SkippedSession[] = []
  const sessions: SessionSummary[] = []
  const allClosed: ClosedPositionInternal[] = []
  const totalReasons = new Map<string, number>()

  let totalGrossMicros = 0n
  let totalTurnoverMicros = 0n
  let totalCommissionMicros = 0n
  let totalSecMicros = 0n
  let totalTafMicros = 0n
  let totalCatMicros = 0n
  let totalFeesMicros = 0n
  let totalStress1bpMicros = 0n
  let totalStress2bpMicros = 0n
  let totalMaxNotionalMicros = 0n
  let totalMaxStopRiskMicros = 0n
  let totalMaxHoldMinutes = 0
  let zeroTradeSessionsCount = 0

  const sessionNetAfterFeesSeries: bigint[] = []
  const sessionNet1bpSeries: bigint[] = []
  const sessionNet2bpSeries: bigint[] = []
  const allTradeGrossSeries: bigint[] = []

  for (const sessionDate of orderedSessionDates) {
    const bucket = sessionMap.get(sessionDate)!
    if (isScheduledEarlyClose(sessionDate)) {
      skippedSessions.push({
        session: sessionDate,
        reason: 'SCHEDULED_EARLY_CLOSE',
        barCount: bucket.barCount,
        maxMinuteIndex: bucket.maxMinuteIndex,
        maxMinuteNy: formatNyMinute(bucket.maxMinuteIndex),
      })
      continue
    }
    if (
      bucket.maxMinuteIndex >= openingContinuationRules.observedEarlyCloseMinMinute &&
      bucket.maxMinuteIndex <= openingContinuationRules.observedEarlyCloseMaxMinute
    ) {
      skippedSessions.push({
        session: sessionDate,
        reason: 'OBSERVED_EARLY_CLOSE',
        barCount: bucket.barCount,
        maxMinuteIndex: bucket.maxMinuteIndex,
        maxMinuteNy: formatNyMinute(bucket.maxMinuteIndex),
      })
      continue
    }

    const barsBySymbol = new Map<string, (NormalizedBar | null)[]>()
    const seriesBySymbol = new Map<string, (IntradayBar | null)[]>()
    for (const symbol of allowedSymbols) {
      barsBySymbol.set(symbol, Array.from<NormalizedBar | null>({ length: SESSION_MINUTES }).fill(null))
      seriesBySymbol.set(symbol, Array.from<IntradayBar | null>({ length: SESSION_MINUTES }).fill(null))
    }
    for (const bar of bucket.bars) {
      if (bar.volume === 0) continue
      barsBySymbol.get(bar.symbol)![bar.minuteIndex] = bar
      seriesBySymbol.get(bar.symbol)![bar.minuteIndex] = toIntradayBar(bar)
    }

    const reasonCounts = new Map<string, number>()
    const openingRangesBySymbol = new Map<string, OpeningRange>()
    for (const symbol of allowedSymbols) {
      const symbolBars = barsBySymbol.get(symbol)!
      const hasAnyBar = symbolBars.some((bar) => bar !== null)
      if (!hasAnyBar) continue
      const { range, reason } = computeOpeningRange(symbolBars)
      if (range !== null) {
        openingRangesBySymbol.set(symbol, range)
      } else if (reason !== null) {
        incrementReason(reasonCounts, reason)
      }
    }

    const lastTriggerMinuteBySymbol = new Map<string, number>()
    const lastExitMinuteBySymbol = new Map<string, number>()
    const filledCountBySymbol = new Map<string, number>()
    const closedInSession: ClosedPositionInternal[] = []

    let pendingEntry: RankedBreakCandidate | null = null
    let openPosition: OpenPosition | null = null

    const recordClosed = (closed: ClosedPositionInternal, exitMinute: number) => {
      closedInSession.push(closed)
      incrementReason(reasonCounts, closed.trade.exitReason)
      if (closed.trade.realizedLossExceededPlannedStop) {
        incrementReason(reasonCounts, 'REALIZED_LOSS_EXCEEDED_PLANNED_STOP')
      }
      lastExitMinuteBySymbol.set(closed.trade.symbol, exitMinute)
    }

    for (let m = openingContinuationRules.earliestDecisionMinute; m < SESSION_MINUTES; m++) {
      let wasOccupied = openPosition !== null

      // Step 1: Resolve pending entry scheduled for minute `m` open.
      if (pendingEntry !== null && pendingEntry.entryMinute === m) {
        const candidate = pendingEntry
        pendingEntry = null
        const entryBar = barsBySymbol.get(candidate.symbol)![m] ?? null
        if (entryBar === null) {
          incrementReason(reasonCounts, 'MISSING_ENTRY_BAR')
        } else {
          const entryMicros = entryBar.openMicros
          const { side, stopMicros, targetMicros } = candidate
          const gappedPastStop = side === 'LONG' ? entryMicros <= stopMicros : entryMicros >= stopMicros
          const gappedPastTarget = side === 'LONG' ? entryMicros >= targetMicros : entryMicros <= targetMicros
          if (gappedPastStop) {
            incrementReason(reasonCounts, 'ENTRY_GAP_PAST_STOP')
          } else if (gappedPastTarget) {
            incrementReason(reasonCounts, 'ENTRY_GAP_PAST_TARGET')
          } else {
            const effectiveStopDist = side === 'LONG' ? entryMicros - stopMicros : stopMicros - entryMicros
            const effectiveTargetDist = side === 'LONG' ? targetMicros - entryMicros : entryMicros - targetMicros
            // Effective R:R >= 1.2 (scaled by 10 to avoid float rounding drift)
            if (effectiveTargetDist * 10n < effectiveStopDist * 12n) {
              incrementReason(reasonCounts, 'ENTRY_GAP_ERODED_REWARD_RISK')
            } else {
              const maxByNotional = MAX_NOTIONAL_MICROS / entryMicros
              const maxByRisk = MAX_STOP_RISK_MICROS / effectiveStopDist
              const shares = maxByNotional < maxByRisk ? maxByNotional : maxByRisk
              if (shares <= 0n) {
                incrementReason(reasonCounts, 'INSUFFICIENT_SIZE_FOR_LIMITS')
              } else {
                wasOccupied = true
                filledCountBySymbol.set(candidate.symbol, (filledCountBySymbol.get(candidate.symbol) ?? 0) + 1)
                const pos: OpenPosition = {
                  candidate,
                  entryMinute: m,
                  entryAt: entryBar.at,
                  entryMicros,
                  shares,
                  effectiveStopDist,
                  plannedStopRiskMicros: shares * effectiveStopDist,
                  deadlineMinute: Math.min(
                    m + openingContinuationRules.maxHoldMinutes,
                    openingContinuationRules.hardFlatMinute,
                  ),
                  missingBarsDuringHold: 0,
                }
                // Conservative entry-minute check: stop can trigger, favorable target cannot.
                const entryStopHit =
                  side === 'LONG' ? entryBar.lowMicros <= stopMicros : entryBar.highMicros >= stopMicros
                const entryTargetHit =
                  side === 'LONG' ? entryBar.highMicros >= targetMicros : entryBar.lowMicros <= targetMicros
                if (entryStopHit) {
                  const closed = buildClosedPosition(
                    pos,
                    m,
                    entryBar,
                    stopMicros,
                    entryTargetHit ? 'EXIT_ADVERSE_SAME_BAR_COLLISION' : 'EXIT_STOP_LOSS',
                    entryTargetHit,
                    false,
                  )
                  recordClosed(closed, m)
                } else {
                  openPosition = pos
                }
              }
            }
          }
        }
      } else if (openPosition !== null) {
        // Step 2: Advance already-open position across minute `m`.
        const holdBar = barsBySymbol.get(openPosition.candidate.symbol)![m] ?? null
        if (holdBar === null) {
          openPosition.missingBarsDuringHold++
          incrementReason(reasonCounts, 'HOLD_MISSING_BAR_GAP')
        } else {
          const closed = evaluateExitOnBar(openPosition, m, holdBar)
          if (closed !== null) {
            recordClosed(closed, m)
            openPosition = null
          }
        }
      }

      // Step 3: Evaluate completed-bar confirmed breaks at minute `m` for next-minute entry `m+1`.
      if (m > openingContinuationRules.latestDecisionMinute) continue
      const ranked = evaluateOpeningContinuationMinute({
        session: sessionDate,
        minute: m,
        allowedSymbols,
        barsBySymbol,
        seriesBySymbol,
        openingRangesBySymbol,
      })

      let selectedForMinute: RankedBreakCandidate | null = null
      for (const candidate of ranked) {
        if (candidate.entryMinute >= openingContinuationRules.lastHourNoNewEntryMinute) {
          incrementReason(reasonCounts, 'LAST_HOUR_NO_NEW_ENTRY')
          continue
        }
        const lastTrigger = lastTriggerMinuteBySymbol.get(candidate.symbol)
        if (lastTrigger !== undefined && m - lastTrigger < openingContinuationRules.triggerCooldownMinutes) {
          incrementReason(reasonCounts, 'RECENT_TRIGGER_COOLDOWN')
          continue
        }
        const lastExit = lastExitMinuteBySymbol.get(candidate.symbol)
        if (lastExit !== undefined && m - lastExit < openingContinuationRules.postExitCooldownMinutes) {
          incrementReason(reasonCounts, 'POST_EXIT_SYMBOL_COOLDOWN')
          continue
        }
        if (
          (filledCountBySymbol.get(candidate.symbol) ?? 0) >=
          openingContinuationRules.maxFilledTradesPerSymbolPerSession
        ) {
          incrementReason(reasonCounts, 'MAX_SYMBOL_TRADES_PER_SESSION')
          continue
        }

        // Valid surviving trigger consumes the symbol's trigger cooldown window.
        lastTriggerMinuteBySymbol.set(candidate.symbol, m)

        if (wasOccupied) {
          incrementReason(reasonCounts, 'MAX_OPEN_POSITIONS_REACHED')
          continue
        }
        if (selectedForMinute !== null) {
          incrementReason(reasonCounts, 'OUTRANKED_SIMULTANEOUS_CANDIDATE')
          continue
        }
        selectedForMinute = candidate
      }

      if (selectedForMinute !== null) {
        pendingEntry = selectedForMinute
      }
    }

    if (openPosition !== null) {
      throw new RangeError(
        `Incomplete session ${sessionDate}: no valid bar available to flatten open ${openPosition.candidate.symbol} position before 16:00 NY`,
      )
    }

    const feeInputs: FeeInput[] = []
    let sessionGrossMicros = 0n
    let sessionTurnoverMicros = 0n
    let sessionMaxNotionalMicros = 0n
    let sessionMaxStopRiskMicros = 0n
    let sessionMaxHoldMinutes = 0
    const tradeGrossSeries: bigint[] = []
    const trade1bpSeries: bigint[] = []
    const trade2bpSeries: bigint[] = []

    for (const closed of closedInSession) {
      feeInputs.push(closed.entryFeeInput, closed.exitFeeInput)
      sessionGrossMicros += closed.grossMicros
      sessionTurnoverMicros += closed.turnoverMicros
      if (closed.entryNotionalMicros > sessionMaxNotionalMicros) {
        sessionMaxNotionalMicros = closed.entryNotionalMicros
      }
      if (closed.plannedStopRiskMicros > sessionMaxStopRiskMicros) {
        sessionMaxStopRiskMicros = closed.plannedStopRiskMicros
      }
      if (closed.trade.holdMinutes > sessionMaxHoldMinutes) {
        sessionMaxHoldMinutes = closed.trade.holdMinutes
      }
      tradeGrossSeries.push(closed.grossMicros)
      trade1bpSeries.push(closed.grossMicros - roundHalfUp(closed.turnoverMicros, 10_000n))
      trade2bpSeries.push(closed.grossMicros - roundHalfUp(closed.turnoverMicros * 2n, 10_000n))
      allTradeGrossSeries.push(closed.grossMicros)
      allClosed.push(closed)
    }

    const feeResult = calculateSessionFees(feeInputs, feeModel, 1_000_000n, cryptoMaximumTakerFeeBps, sessionDate)
    if (Result.isFailure(feeResult)) {
      throw new RangeError(
        `Failed to calculate explicit equity fees for session ${sessionDate}: ${JSON.stringify(feeResult.failure)}`,
      )
    }
    const fees = feeResult.success
    const stress1bpCostMicros = roundHalfUp(sessionTurnoverMicros, 10_000n)
    const stress2bpCostMicros = roundHalfUp(sessionTurnoverMicros * 2n, 10_000n)
    const netAfterExplicitFeesMicros = sessionGrossMicros - fees.cashMicros
    const netPlus1bpMicros = netAfterExplicitFeesMicros - stress1bpCostMicros
    const netPlus2bpMicros = netAfterExplicitFeesMicros - stress2bpCostMicros

    if (closedInSession.length === 0) zeroTradeSessionsCount++
    totalGrossMicros += sessionGrossMicros
    totalTurnoverMicros += sessionTurnoverMicros
    totalCommissionMicros += fees.commissionMicros
    totalSecMicros += fees.secMicros
    totalTafMicros += fees.tafMicros
    totalCatMicros += fees.catMicros
    totalFeesMicros += fees.cashMicros
    totalStress1bpMicros += stress1bpCostMicros
    totalStress2bpMicros += stress2bpCostMicros
    if (sessionMaxNotionalMicros > totalMaxNotionalMicros) {
      totalMaxNotionalMicros = sessionMaxNotionalMicros
    }
    if (sessionMaxStopRiskMicros > totalMaxStopRiskMicros) {
      totalMaxStopRiskMicros = sessionMaxStopRiskMicros
    }
    if (sessionMaxHoldMinutes > totalMaxHoldMinutes) {
      totalMaxHoldMinutes = sessionMaxHoldMinutes
    }
    sessionNetAfterFeesSeries.push(netAfterExplicitFeesMicros)
    sessionNet1bpSeries.push(netPlus1bpMicros)
    sessionNet2bpSeries.push(netPlus2bpMicros)

    for (const [key, value] of reasonCounts.entries()) {
      totalReasons.set(key, (totalReasons.get(key) ?? 0) + value)
    }

    sessions.push({
      session: sessionDate,
      tradesCount: closedInSession.length,
      wins: closedInSession.filter((t) => t.grossMicros > 0n).length,
      losses: closedInSession.filter((t) => t.grossMicros < 0n).length,
      flatTrades: closedInSession.filter((t) => t.grossMicros === 0n).length,
      longTrades: closedInSession.filter((t) => t.trade.side === 'LONG').length,
      shortTrades: closedInSession.filter((t) => t.trade.side === 'SHORT').length,
      grossUsd: microsToUsd(sessionGrossMicros),
      turnoverUsd: microsToUsd(sessionTurnoverMicros),
      explicitFees: {
        scheduleVersion: feeModel.fees.scheduleVersion,
        commissionUsd: microsToUsd(fees.commissionMicros),
        secUsd: microsToUsd(fees.secMicros),
        tafUsd: microsToUsd(fees.tafMicros),
        catUsd: microsToUsd(fees.catMicros),
        totalUsd: microsToUsd(fees.cashMicros),
      },
      netAfterExplicitFeesUsd: microsToUsd(netAfterExplicitFeesMicros),
      stress1bpCostUsd: microsToUsd(stress1bpCostMicros),
      stress2bpCostUsd: microsToUsd(stress2bpCostMicros),
      netPlus1bpEachLegUsd: microsToUsd(netPlus1bpMicros),
      netPlus2bpEachLegUsd: microsToUsd(netPlus2bpMicros),
      intradayTradeGrossDrawdownUsd: microsToUsd(maxDrawdownMicros(tradeGrossSeries)),
      intradayTradePlus1bpDrawdownUsd: microsToUsd(maxDrawdownMicros(trade1bpSeries)),
      intradayTradePlus2bpDrawdownUsd: microsToUsd(maxDrawdownMicros(trade2bpSeries)),
      maxEntryNotionalUsd: microsToUsd(sessionMaxNotionalMicros),
      maxPlannedStopRiskUsd: microsToUsd(sessionMaxStopRiskMicros),
      maxObservedHoldMinutes: sessionMaxHoldMinutes,
      reasonCounts: sortedReasonObject(reasonCounts),
      trades: closedInSession.map((c) => c.trade),
    })
  }

  const totalNetAfterExplicitFeesMicros = totalGrossMicros - totalFeesMicros
  const totalNetPlus1bpMicros = totalNetAfterExplicitFeesMicros - totalStress1bpMicros
  const totalNetPlus2bpMicros = totalNetAfterExplicitFeesMicros - totalStress2bpMicros

  return {
    researchOnly: true,
    developmentProxy: true,
    proxyNotice: openingContinuationRules.proxyNotice,
    schemaVersion: openingContinuationRules.schemaVersion,
    rules: openingContinuationRules,
    rulesHash: openingContinuationRulesHash,
    allowedSymbols,
    feeScheduleVersion: feeModel.fees.scheduleVersion,
    dataSummary: {
      inputBarCount: normalized.length,
      zeroVolumeBars,
      excludedExtendedHoursBars,
      ignoredBarCount,
      ignoredSymbols: [...ignoredSymbols].sort(),
      evaluatedSessionsCount: sessions.length,
      zeroTradeSessionsCount,
      skippedSessionsCount: skippedSessions.length,
    },
    skippedSessions,
    sessions,
    totals: {
      tradesCount: allClosed.length,
      wins: allClosed.filter((t) => t.grossMicros > 0n).length,
      losses: allClosed.filter((t) => t.grossMicros < 0n).length,
      flatTrades: allClosed.filter((t) => t.grossMicros === 0n).length,
      longSummary: summarizeSide(allClosed.filter((t) => t.trade.side === 'LONG')),
      shortSummary: summarizeSide(allClosed.filter((t) => t.trade.side === 'SHORT')),
      grossUsd: microsToUsd(totalGrossMicros),
      turnoverUsd: microsToUsd(totalTurnoverMicros),
      explicitFees: {
        scheduleVersion: feeModel.fees.scheduleVersion,
        commissionUsd: microsToUsd(totalCommissionMicros),
        secUsd: microsToUsd(totalSecMicros),
        tafUsd: microsToUsd(totalTafMicros),
        catUsd: microsToUsd(totalCatMicros),
        totalUsd: microsToUsd(totalFeesMicros),
      },
      netAfterExplicitFeesUsd: microsToUsd(totalNetAfterExplicitFeesMicros),
      stress1bpCostUsd: microsToUsd(totalStress1bpMicros),
      stress2bpCostUsd: microsToUsd(totalStress2bpMicros),
      netPlus1bpEachLegUsd: microsToUsd(totalNetPlus1bpMicros),
      netPlus2bpEachLegUsd: microsToUsd(totalNetPlus2bpMicros),
      drawdownAllTradesGrossUsd: microsToUsd(maxDrawdownMicros(allTradeGrossSeries)),
      drawdownSessionsNetAfterFeesUsd: microsToUsd(maxDrawdownMicros(sessionNetAfterFeesSeries)),
      drawdownSessionsPlus1bpEachLegUsd: microsToUsd(maxDrawdownMicros(sessionNet1bpSeries)),
      drawdownSessionsPlus2bpEachLegUsd: microsToUsd(maxDrawdownMicros(sessionNet2bpSeries)),
      maxEntryNotionalUsd: microsToUsd(totalMaxNotionalMicros),
      maxPlannedStopRiskUsd: microsToUsd(totalMaxStopRiskMicros),
      maxObservedHoldMinutes: totalMaxHoldMinutes,
      reasonCounts: sortedReasonObject(totalReasons),
    },
  }
}

const parseCliArgs = (argv: readonly string[]) => {
  const usage = `Usage: bun tools/research/execution/jev-opening-continuation.ts <ohlcv.json> [--symbols SYM1,SYM2] [--early-close YYYY-MM-DD,...] [--fee-schedule effective-dated|retained-2026-07-01]
DEVELOPMENT PROXY ONLY — parent must retest any candidate on actionable quotes.
Input: JSON array of {symbol,at,open,high,low,close,volume} where prices are dollars, volume is non-negative integer shares, and at is ISO minute-start UTC ending Z.
Sessions: US regular sessions 09:30-16:00 America/New_York; scheduled and observed 13:00 ET early closes are skipped explicitly; zero-trade full regular sessions are retained.
Precommitted rule hash: ${openingContinuationRulesHash}`

  let inputPath: string | null = null
  let allowedSymbols: string[] | undefined
  let earlyCloseDates: string[] | undefined
  let feeSchedule: FeeScheduleChoice | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') return { help: true as const, usage }
    if (arg === '--symbols') {
      const next = argv[++i]
      if (next === undefined || next.trim().length === 0) throw new Error(usage)
      allowedSymbols = next.split(',').map((s) => s.trim())
      continue
    }
    if (arg === '--early-close') {
      const next = argv[++i]
      if (next === undefined || next.trim().length === 0) throw new Error(usage)
      earlyCloseDates = next.split(',').map((s) => s.trim())
      continue
    }
    if (arg === '--fee-schedule') {
      const next = argv[++i]
      if (next !== 'effective-dated' && next !== 'retained-2026-07-01') throw new Error(usage)
      feeSchedule = next
      continue
    }
    if (arg.startsWith('--')) throw new Error(`Unknown flag: ${arg}\n${usage}`)
    if (inputPath !== null) throw new Error(usage)
    inputPath = arg
  }

  if (inputPath === null) throw new Error(usage)
  const options: OpeningContinuationOptions = {
    ...(allowedSymbols === undefined ? {} : { allowedSymbols }),
    ...(earlyCloseDates === undefined ? {} : { earlyCloseDates }),
    ...(feeSchedule === undefined ? {} : { feeSchedule }),
  }
  return { help: false as const, usage, inputPath, options }
}

if (import.meta.main) {
  const parsedArgs = parseCliArgs(process.argv.slice(2))
  if (parsedArgs.help) {
    process.stdout.write(`${parsedArgs.usage}\n`)
  } else {
    const bytes = readFileSync(parsedArgs.inputPath)
    const report = runOpeningContinuationProxy(JSON.parse(bytes.toString('utf8')), parsedArgs.options)
    process.stdout.write(`${JSON.stringify({ inputSha256: sha256(bytes), ...report })}\n`)
  }
}
