import { readFileSync } from 'node:fs'
import { DateTime, Result, Schema } from 'effect'
import { sha256 } from '@/src/hash'
import { intradayInstantNanos } from '@/src/market-data/intraday/time'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  PositiveIntegerSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { roundDiv, scaledNumber } from '@/src/strategy/execution-model/fixed-point'

const minuteNanos = 60_000_000_000n
const nanosPerMillisecond = 1_000_000n
const nyTimeZone = 'America/New_York'
const regularOpenMinute = 9 * 60 + 30
const regularCloseMinute = 16 * 60
const bpsDenom = 10_000n

export const PRECOMMITTED_RULES = Object.freeze({
  profitProtectThresholdBps: 20,
  timeCapMinutes: 5,
  costStressBpsPerSide: [0, 1, 2] as const,
  fillRule:
    'Exit on the immediately following complete regular-hours minute bar at min(open, close) for LONG or max(open, close) for SHORT; never use bar extrema as favorable fills.',
  competingStopRule:
    'Competing initial stop checks run strictly before arm triggers and on the candidate exit bar; any stop touch retains the original fill conservatively.',
  partialMinuteRule:
    'Partial entry minutes with missing or stop-touching containing bars (or missing/inconsistent edges when provided) retain the original fill conservatively.',
})

const TripSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  shares: PositiveIntegerSchema,
  entryMicros: PositiveIntegerSchema,
  exitMicros: PositiveIntegerSchema,
  stopMicros: PositiveIntegerSchema,
  stopLimitMicros: PositiveIntegerSchema,
  openedAt: UtcSourceTimestampSchema,
  activeAt: UtcSourceTimestampSchema,
  closedAt: UtcSourceTimestampSchema,
})

const minuteKey = { symbol: SymbolSchema, at: UtcSourceTimestampSchema }
const edgeKey = { ...minuteKey, openedAt: UtcSourceTimestampSchema }
const priceRangeFields = { low: PositiveFiniteSchema, high: PositiveFiniteSchema }

const EdgeSchema = Schema.Union([
  Schema.Struct({ ...edgeKey, ...priceRangeFields, prints: PositiveIntegerSchema }),
  Schema.Struct({ ...edgeKey, low: Schema.Null, high: Schema.Null, prints: Schema.Literal(0) }),
])

const TapeSchema = Schema.Struct({
  openingEquityMicros: PositiveIntegerSchema,
  feesMicros: NonNegativeIntegerSchema,
  feed: Schema.Literals(['sip', 'iex']),
  trips: Schema.NonEmptyArray(TripSchema),
  bars: Schema.Array(Schema.Struct({ ...minuteKey, ...priceRangeFields })),
  edges: Schema.optionalKey(Schema.Array(EdgeSchema)),
})

const OhlcvBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  at: UtcSourceTimestampSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  volume: NonNegativeIntegerSchema,
})

const OhlcvArraySchema = Schema.Array(OhlcvBarSchema)
const EarlyCloseDatesSchema = Schema.Array(IsoDateSchema)

export type EarlyExitTape = typeof TapeSchema.Type
export type EarlyExitOhlcvBar = typeof OhlcvBarSchema.Type
export type EarlyExitArmName = 'profitProtect20bp' | 'timeCap5m'
export type CostStressBps = (typeof PRECOMMITTED_RULES.costStressBpsPerSide)[number]
export type DecisionReason =
  | 'simulated_early_exit'
  | 'partial_entry_stop_uncertain'
  | 'competing_stop_in_entry_edge'
  | 'gap_blocks_simulation'
  | 'competing_stop_before_trigger'
  | 'competing_stop_on_trigger_bar'
  | 'exit_after_original_close'
  | 'gap_on_exit_bar'
  | 'competing_stop_on_exit_bar'
  | 'zero_volume_exit_bar'
  | 'insufficient_full_minutes'
  | 'no_trigger'

export type FeeAttributionMethod =
  | 'exact_zero'
  | 'exact_single_session'
  | 'exact_per_tape'
  | 'pro_rata_control_turnover'

export interface EarlyExitStudyOptions {
  readonly earlyCloseDates?: readonly string[] | undefined
}

interface ScaledRange {
  readonly lowMicros: bigint
  readonly highMicros: bigint
}

interface ScaledOhlcvBar extends ScaledRange {
  readonly symbol: string
  readonly atNanos: bigint
  readonly sessionDate: string
  readonly isRegularHours: boolean
  readonly openMicros: bigint
  readonly closeMicros: bigint
  readonly volume: number
}

interface NormalizedEdge {
  readonly lowMicros: bigint | null
  readonly highMicros: bigint | null
  readonly prints: number
}

interface ValidatedTrip {
  readonly tapeIndex: number
  readonly trip: typeof TripSchema.Type
  readonly sessionDate: string
  readonly openedNanos: bigint
  readonly activeNanos: bigint
  readonly closedNanos: bigint
  readonly direction: bigint
  readonly shares: bigint
  readonly entryMicros: bigint
  readonly exitMicros: bigint
  readonly stopMicros: bigint
  readonly stopLimitMicros: bigint
  readonly hasPartialEntryMinute: boolean
  readonly hasPartialExitMinute: boolean
  readonly entryEdgeAtNanos: bigint
  readonly hasEdges: boolean
  readonly edgeRange: NormalizedEdge | null
  readonly tapeBars: ReadonlyMap<string, ScaledRange>
}

interface ArmTripOutcome {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly sessionDate: string
  readonly openedAt: string
  readonly activeAt: string
  readonly originalClosedAt: string
  readonly shares: number
  readonly simulated: boolean
  readonly decision: DecisionReason
  readonly triggerBarAt: string | null
  readonly exitBarAt: string | null
  readonly exitBarVolume: number | null
  readonly exitBarVolumeBelowShares: boolean
  readonly exitBarAdverseOpenGap: boolean
  readonly partialEntryStopUncertain: boolean
  readonly hasPartialExitMinute: boolean
  readonly expectedFullMinutes: number
  readonly observedFullMinutes: number
  readonly missingFullMinutes: number
  readonly entryMicros: bigint
  readonly exitMicros: bigint
  readonly grossMicros: bigint
  readonly turnoverMicros: bigint
  readonly originalExitMicros: bigint
  readonly originalGrossMicros: bigint
  readonly originalTurnoverMicros: bigint
}

interface CostMetrics {
  readonly extraCostBpsPerSide: CostStressBps
  readonly extraCostUsd: number
  readonly netUsd: number
}

interface RelativeLiftMetrics {
  readonly extraCostBpsPerSide: CostStressBps
  readonly controlNetUsd: number
  readonly armNetUsd: number
  readonly netDeltaUsd: number
  readonly relativeLift: number | null
  readonly netMultiple: number | null
  readonly relativeLiftBasis: 'defined' | 'control_net_zero' | 'control_net_non_positive'
}

interface LodoFold extends RelativeLiftMetrics {
  readonly omittedSessionDate: string
  readonly controlNetMicros: bigint
  readonly armNetMicros: bigint
  readonly netDeltaMicros: bigint
}

interface LodoSummaryForBps {
  readonly extraCostBpsPerSide: CostStressBps
  readonly worstByArmNet: Omit<LodoFold, 'controlNetMicros' | 'armNetMicros' | 'netDeltaMicros'>
  readonly worstByNetDelta: Omit<LodoFold, 'controlNetMicros' | 'armNetMicros' | 'netDeltaMicros'>
  readonly worstByRelativeLift: Omit<LodoFold, 'controlNetMicros' | 'armNetMicros' | 'netDeltaMicros'> | null
  readonly undefinedFoldCount: number
  readonly byOmittedDay: readonly Omit<LodoFold, 'controlNetMicros' | 'armNetMicros' | 'netDeltaMicros'>[]
}

const usd = (micros: bigint): number => {
  const num = Number(micros)
  if (!Number.isSafeInteger(num)) {
    throw new Error('Monetary total exceeds safe microdollar precision')
  }
  return num / 1_000_000
}

const round = (numerator: bigint, denominator: bigint): bigint => Result.getOrThrow(roundDiv(numerator, denominator))

const scalePrice = (value: number, field: string): bigint => Result.getOrThrow(scaledNumber(value, field))

const scaleRange = (low: number, high: number): ScaledRange => {
  if (low > high) throw new Error('Inverted price range')
  return { lowMicros: scalePrice(low, 'low'), highMicros: scalePrice(high, 'high') }
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

const nyPartsFromNanos = (nanos: bigint) => {
  if (nanos < 0n) throw new Error('Negative epoch timestamp is unsupported')
  const epochMs = Number(nanos / nanosPerMillisecond)
  const zoned = DateTime.makeZonedUnsafe(epochMs, { timeZone: nyTimeZone })
  const parts = DateTime.toParts(zoned)
  const sessionDate = `${String(parts.year).padStart(4, '0')}-${pad2(parts.month)}-${pad2(parts.day)}`
  const minuteOfDay = parts.hour * 60 + parts.minute
  const dayOfWeek = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()
  const isRegularHours =
    dayOfWeek >= 1 && dayOfWeek <= 5 && minuteOfDay >= regularOpenMinute && minuteOfDay < regularCloseMinute
  return { sessionDate, minuteOfDay, dayOfWeek, isRegularHours }
}

const isRegularNyMinute = (minuteStartNanos: bigint): boolean => nyPartsFromNanos(minuteStartNanos).isRegularHours

const formatUtcMinute = (nanos: bigint): string =>
  new Date(Number(nanos / nanosPerMillisecond)).toISOString().replace('.000Z', 'Z')

export const isScheduledUsEquityEarlyClose = (sessionDate: string): boolean => {
  const year = Number(sessionDate.slice(0, 4))
  const month = Number(sessionDate.slice(5, 7))
  const day = Number(sessionDate.slice(8, 10))
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const isJuly3 = month === 7 && day === 3 && dayOfWeek >= 1 && dayOfWeek <= 4
  const isBlackFriday = month === 11 && dayOfWeek === 5 && day >= 23 && day <= 29
  const isChristmasEve = month === 12 && day === 24 && dayOfWeek >= 1 && dayOfWeek <= 4
  return isJuly3 || isBlackFriday || isChristmasEve
}

const barKey = (symbol: string, atNanos: bigint): string => `${symbol}:${atNanos}`

const stopTouched = (range: ScaledRange, side: 'LONG' | 'SHORT', stopMicros: bigint): boolean =>
  side === 'LONG' ? range.lowMicros <= stopMicros : range.highMicros >= stopMicros

const extraCostMicros = (turnoverMicros: bigint, bps: CostStressBps): bigint =>
  bps === 0 ? 0n : round(turnoverMicros * BigInt(bps), bpsDenom)

const makeCostMetrics = (
  grossMicros: bigint,
  feesMicros: bigint,
  turnoverMicros: bigint,
): Record<'bps0' | 'bps1' | 'bps2', CostMetrics> => {
  const forBps = (bps: CostStressBps): CostMetrics => {
    const cost = extraCostMicros(turnoverMicros, bps)
    return {
      extraCostBpsPerSide: bps,
      extraCostUsd: usd(cost),
      netUsd: usd(grossMicros - feesMicros - cost),
    }
  }
  return { bps0: forBps(0), bps1: forBps(1), bps2: forBps(2) }
}

const makeRelativeLift = (bps: CostStressBps, controlNetMicros: bigint, armNetMicros: bigint): RelativeLiftMetrics => {
  const netDeltaMicros = armNetMicros - controlNetMicros
  if (controlNetMicros > 0n) {
    return {
      extraCostBpsPerSide: bps,
      controlNetUsd: usd(controlNetMicros),
      armNetUsd: usd(armNetMicros),
      netDeltaUsd: usd(netDeltaMicros),
      relativeLift: Number(netDeltaMicros) / Number(controlNetMicros),
      netMultiple: Number(armNetMicros) / Number(controlNetMicros),
      relativeLiftBasis: 'defined',
    }
  }
  return {
    extraCostBpsPerSide: bps,
    controlNetUsd: usd(controlNetMicros),
    armNetUsd: usd(armNetMicros),
    netDeltaUsd: usd(netDeltaMicros),
    relativeLift: null,
    netMultiple: null,
    relativeLiftBasis: controlNetMicros === 0n ? 'control_net_zero' : 'control_net_non_positive',
  }
}

const allocateFeesHamilton = (
  sessionDates: readonly string[],
  weights: ReadonlyMap<string, bigint>,
  totalFeesMicros: bigint,
): Map<string, bigint> => {
  const allocation = new Map<string, bigint>()
  if (sessionDates.length === 0) return allocation
  if (totalFeesMicros === 0n) {
    for (const date of sessionDates) allocation.set(date, 0n)
    return allocation
  }
  const totalWeight = sessionDates.reduce((sum, date) => sum + (weights.get(date) ?? 0n), 0n)
  if (totalWeight === 0n) {
    const count = BigInt(sessionDates.length)
    const base = totalFeesMicros / count
    let leftover = totalFeesMicros % count
    for (const date of sessionDates) {
      allocation.set(date, base + (leftover > 0n ? 1n : 0n))
      if (leftover > 0n) leftover--
    }
    return allocation
  }
  let assigned = 0n
  const remainders: { date: string; remainder: bigint }[] = []
  for (const date of sessionDates) {
    const w = weights.get(date) ?? 0n
    const numerator = totalFeesMicros * w
    const base = numerator / totalWeight
    const remainder = numerator % totalWeight
    allocation.set(date, base)
    assigned += base
    remainders.push({ date, remainder })
  }
  const leftover = Number(totalFeesMicros - assigned)
  remainders.sort((a, b) => {
    if (a.remainder !== b.remainder) return b.remainder > a.remainder ? 1 : -1
    return a.date < b.date ? -1 : a.date > b.date ? 1 : 0
  })
  for (let i = 0; i < leftover; i++) {
    const entry = remainders[i]
    if (entry !== undefined) {
      allocation.set(entry.date, (allocation.get(entry.date) ?? 0n) + 1n)
    }
  }
  return allocation
}

const validateAndIndexOhlcv = (ohlcvInput: unknown, explicitEarlyCloseDates: ReadonlySet<string>) => {
  const rawBars = Schema.decodeUnknownSync(OhlcvArraySchema, strictParseOptions)(ohlcvInput)
  const seenKeys = new Set<string>()
  const regularBars = new Map<string, ScaledOhlcvBar>()
  let ignoredOutsideRegularHoursOhlcvBars = 0
  const skippedOhlcvCounts = new Map<string, number>()

  for (const bar of rawBars) {
    const atNanos = intradayInstantNanos(bar.at)
    if (atNanos % minuteNanos !== 0n) {
      throw new Error(`OHLCV bar is not minute-start aligned: ${bar.symbol} ${bar.at}`)
    }
    const key = barKey(bar.symbol, atNanos)
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate OHLCV bar ${key}`)
    }
    seenKeys.add(key)

    const openMicros = scalePrice(bar.open, 'open')
    const highMicros = scalePrice(bar.high, 'high')
    const lowMicros = scalePrice(bar.low, 'low')
    const closeMicros = scalePrice(bar.close, 'close')
    if (
      lowMicros > highMicros ||
      lowMicros > openMicros ||
      lowMicros > closeMicros ||
      highMicros < openMicros ||
      highMicros < closeMicros
    ) {
      throw new Error(`Invalid OHLC invariants for ${bar.symbol} at ${bar.at}`)
    }

    const parts = nyPartsFromNanos(atNanos)
    if (!parts.isRegularHours) {
      ignoredOutsideRegularHoursOhlcvBars++
      continue
    }
    const earlyCloseReason =
      explicitEarlyCloseDates.has(parts.sessionDate) || isScheduledUsEquityEarlyClose(parts.sessionDate)
    if (earlyCloseReason) {
      skippedOhlcvCounts.set(parts.sessionDate, (skippedOhlcvCounts.get(parts.sessionDate) ?? 0) + 1)
      continue
    }

    regularBars.set(key, {
      symbol: bar.symbol,
      atNanos,
      sessionDate: parts.sessionDate,
      isRegularHours: true,
      openMicros,
      highMicros,
      lowMicros,
      closeMicros,
      volume: bar.volume,
    })
  }

  return { regularBars, ignoredOutsideRegularHoursOhlcvBars, skippedOhlcvCounts, totalInputBars: rawBars.length }
}

const validateTape = (tapeInput: unknown, tapeIndex: number) => {
  const tape = Schema.decodeUnknownSync(TapeSchema, strictParseOptions)(tapeInput)
  const tapeBars = new Map<string, ScaledRange>()
  for (const bar of tape.bars) {
    const atNanos = intradayInstantNanos(bar.at)
    const key = barKey(bar.symbol, atNanos)
    if (atNanos % minuteNanos !== 0n || tapeBars.has(key)) {
      throw new Error(`Invalid or duplicate bar ${key}`)
    }
    tapeBars.set(key, scaleRange(bar.low, bar.high))
  }

  const edges = new Map<string, typeof EdgeSchema.Type>()
  if (tape.edges !== undefined) {
    for (const edge of tape.edges) {
      const key = `${edge.symbol}:${intradayInstantNanos(edge.openedAt)}:${intradayInstantNanos(edge.at)}`
      if (edges.has(key)) throw new Error('Duplicate partial minute')
      edges.set(key, edge)
    }
  }

  const hasEdges = tape.edges !== undefined
  const validatedTrips: ValidatedTrip[] = []
  const sessionDates = new Set<string>()
  let previousExit = 0n

  for (const trip of tape.trips) {
    const openedNanos = intradayInstantNanos(trip.openedAt)
    const activeNanos = intradayInstantNanos(trip.activeAt)
    const closedNanos = intradayInstantNanos(trip.closedAt)
    const openedParts = nyPartsFromNanos(openedNanos)
    const activeParts = nyPartsFromNanos(activeNanos)
    const closedParts = nyPartsFromNanos(closedNanos)

    if (
      openedNanos < previousExit ||
      openedNanos > activeNanos ||
      activeNanos >= closedNanos ||
      openedParts.dayOfWeek === 0 ||
      openedParts.dayOfWeek === 6 ||
      openedParts.sessionDate !== activeParts.sessionDate ||
      openedParts.sessionDate !== closedParts.sessionDate
    ) {
      throw new Error(`Expected ordered, disjoint intraday weekday NY trips at ${trip.openedAt}`)
    }
    previousExit = closedNanos

    const direction = trip.side === 'LONG' ? 1n : -1n
    const shares = BigInt(trip.shares)
    const entryMicros = BigInt(trip.entryMicros)
    const exitMicros = BigInt(trip.exitMicros)
    const stopMicros = BigInt(trip.stopMicros)
    const stopLimitMicros = BigInt(trip.stopLimitMicros)
    const lossAt = (priceMicros: bigint) => direction * (entryMicros - shares * priceMicros)
    const risk = lossAt(stopMicros)
    const limitRisk = lossAt(stopLimitMicros)
    if (risk <= 0n || limitRisk < risk) {
      throw new Error(`Invalid initial stop geometry at ${trip.openedAt}`)
    }

    const entryEdgeAtNanos = activeNanos - (activeNanos % minuteNanos)
    let entryEdge: NormalizedEdge | null = null
    for (let at = entryEdgeAtNanos; at < closedNanos; at += minuteNanos) {
      if (at < activeNanos || at + minuteNanos > closedNanos) {
        if (hasEdges) {
          const key = `${trip.symbol}:${openedNanos}:${at}`
          const edge = edges.get(key)
          if (edge === undefined) throw new Error(`Missing partial minute ${key}`)
          edges.delete(key)
          if (at === entryEdgeAtNanos && activeNanos % minuteNanos !== 0n) {
            if (edge.low === null || edge.high === null) {
              entryEdge = { lowMicros: null, highMicros: null, prints: 0 }
            } else {
              const scaled = scaleRange(edge.low, edge.high)
              entryEdge = { lowMicros: scaled.lowMicros, highMicros: scaled.highMicros, prints: edge.prints }
            }
          }
        }
      }
    }

    sessionDates.add(openedParts.sessionDate)
    validatedTrips.push({
      tapeIndex,
      trip,
      sessionDate: openedParts.sessionDate,
      openedNanos,
      activeNanos,
      closedNanos,
      direction,
      shares,
      entryMicros,
      exitMicros,
      stopMicros,
      stopLimitMicros,
      hasPartialEntryMinute: activeNanos % minuteNanos !== 0n,
      hasPartialExitMinute: closedNanos % minuteNanos !== 0n,
      entryEdgeAtNanos,
      hasEdges,
      edgeRange: entryEdge,
      tapeBars,
    })
  }

  if (edges.size !== 0) throw new Error('Unmatched partial minute')

  return {
    feed: tape.feed,
    feesMicros: BigInt(tape.feesMicros),
    openingEquityMicros: BigInt(tape.openingEquityMicros),
    sessionDates,
    trips: validatedTrips,
  }
}

const simulateTripForArm = (
  entry: ValidatedTrip,
  ohlcvBars: ReadonlyMap<string, ScaledOhlcvBar>,
  arm: EarlyExitArmName,
): ArmTripOutcome => {
  const { trip, direction, shares, entryMicros, exitMicros: originalExitMicros, stopMicros } = entry
  const originalGrossMicros = direction * (originalExitMicros - entryMicros)
  const originalTurnoverMicros = entryMicros + originalExitMicros

  const fullMinutes: bigint[] = []
  const firstFullAt = entry.hasPartialEntryMinute ? entry.entryEdgeAtNanos + minuteNanos : entry.activeNanos
  for (let at = firstFullAt; at + minuteNanos <= entry.closedNanos; at += minuteNanos) {
    if (isRegularNyMinute(at)) fullMinutes.push(at)
  }

  let observedFullMinutes = 0
  for (const at of fullMinutes) {
    if (ohlcvBars.has(barKey(trip.symbol, at))) observedFullMinutes++
  }
  const expectedFullMinutes = fullMinutes.length
  const missingFullMinutes = expectedFullMinutes - observedFullMinutes

  const retainOriginal = (
    decision: DecisionReason,
    partialEntryStopUncertain: boolean,
    triggerBarAt: string | null = null,
    exitBarAt: string | null = null,
    exitBarVolume: number | null = null,
  ): ArmTripOutcome => ({
    symbol: trip.symbol,
    side: trip.side,
    sessionDate: entry.sessionDate,
    openedAt: trip.openedAt,
    activeAt: trip.activeAt,
    originalClosedAt: trip.closedAt,
    shares: trip.shares,
    simulated: false,
    decision,
    triggerBarAt,
    exitBarAt,
    exitBarVolume,
    exitBarVolumeBelowShares: false,
    exitBarAdverseOpenGap: false,
    partialEntryStopUncertain,
    hasPartialExitMinute: entry.hasPartialExitMinute,
    expectedFullMinutes,
    observedFullMinutes,
    missingFullMinutes,
    entryMicros,
    exitMicros: originalExitMicros,
    grossMicros: originalGrossMicros,
    turnoverMicros: originalTurnoverMicros,
    originalExitMicros,
    originalGrossMicros,
    originalTurnoverMicros,
  })

  if (entry.hasPartialEntryMinute) {
    const edgeKeyStr = barKey(trip.symbol, entry.entryEdgeAtNanos)
    const ohlcvEdgeBar = ohlcvBars.get(edgeKeyStr)
    const tapeEdgeBar = entry.tapeBars.get(edgeKeyStr)

    if (entry.hasEdges) {
      const edge = entry.edgeRange
      if (edge === null || edge.lowMicros === null || edge.highMicros === null) {
        return retainOriginal('partial_entry_stop_uncertain', true)
      }
      const outsideTape =
        tapeEdgeBar !== undefined &&
        (edge.lowMicros < tapeEdgeBar.lowMicros || edge.highMicros > tapeEdgeBar.highMicros)
      const outsideOhlcv =
        ohlcvEdgeBar !== undefined &&
        (edge.lowMicros < ohlcvEdgeBar.lowMicros || edge.highMicros > ohlcvEdgeBar.highMicros)
      if (outsideTape || outsideOhlcv) {
        return retainOriginal('partial_entry_stop_uncertain', true)
      }
      if (stopTouched({ lowMicros: edge.lowMicros, highMicros: edge.highMicros }, trip.side, stopMicros)) {
        return retainOriginal('competing_stop_in_entry_edge', false)
      }
    } else {
      if (ohlcvEdgeBar === undefined || stopTouched(ohlcvEdgeBar, trip.side, stopMicros)) {
        return retainOriginal('partial_entry_stop_uncertain', true)
      }
    }
  }

  const timeCapTargetNanos = entry.activeNanos + BigInt(PRECOMMITTED_RULES.timeCapMinutes) * minuteNanos
  const profitProtectBps = BigInt(PRECOMMITTED_RULES.profitProtectThresholdBps)

  for (const at of fullMinutes) {
    const bar = ohlcvBars.get(barKey(trip.symbol, at))
    if (bar === undefined) {
      return retainOriginal('gap_blocks_simulation', false)
    }

    const triggered =
      arm === 'profitProtect20bp'
        ? direction * (shares * bar.closeMicros - entryMicros) * bpsDenom >= entryMicros * profitProtectBps
        : at + minuteNanos >= timeCapTargetNanos

    if (stopTouched(bar, trip.side, stopMicros)) {
      return retainOriginal(
        triggered ? 'competing_stop_on_trigger_bar' : 'competing_stop_before_trigger',
        false,
        formatUtcMinute(at),
      )
    }

    if (triggered) {
      const exitAt = at + minuteNanos
      const triggerAtIso = formatUtcMinute(at)
      const exitAtIso = formatUtcMinute(exitAt)
      if (exitAt + minuteNanos > entry.closedNanos || !isRegularNyMinute(exitAt)) {
        return retainOriginal('exit_after_original_close', false, triggerAtIso, exitAtIso)
      }
      const exitBar = ohlcvBars.get(barKey(trip.symbol, exitAt))
      if (exitBar === undefined) {
        return retainOriginal('gap_on_exit_bar', false, triggerAtIso, exitAtIso)
      }
      if (stopTouched(exitBar, trip.side, stopMicros)) {
        return retainOriginal('competing_stop_on_exit_bar', false, triggerAtIso, exitAtIso, exitBar.volume)
      }
      if (exitBar.volume === 0) {
        return retainOriginal('zero_volume_exit_bar', false, triggerAtIso, exitAtIso, 0)
      }

      const fillPriceMicros =
        trip.side === 'LONG'
          ? exitBar.openMicros < exitBar.closeMicros
            ? exitBar.openMicros
            : exitBar.closeMicros
          : exitBar.openMicros > exitBar.closeMicros
            ? exitBar.openMicros
            : exitBar.closeMicros
      const simExitMicros = shares * fillPriceMicros
      const simGrossMicros = direction * (simExitMicros - entryMicros)
      const simTurnoverMicros = entryMicros + simExitMicros
      const exitBarAdverseOpenGap =
        trip.side === 'LONG' ? exitBar.openMicros < bar.closeMicros : exitBar.openMicros > bar.closeMicros
      const exitBarVolumeBelowShares = exitBar.volume < trip.shares

      return {
        symbol: trip.symbol,
        side: trip.side,
        sessionDate: entry.sessionDate,
        openedAt: trip.openedAt,
        activeAt: trip.activeAt,
        originalClosedAt: trip.closedAt,
        shares: trip.shares,
        simulated: true,
        decision: 'simulated_early_exit',
        triggerBarAt: triggerAtIso,
        exitBarAt: exitAtIso,
        exitBarVolume: exitBar.volume,
        exitBarVolumeBelowShares,
        exitBarAdverseOpenGap,
        partialEntryStopUncertain: false,
        hasPartialExitMinute: entry.hasPartialExitMinute,
        expectedFullMinutes,
        observedFullMinutes,
        missingFullMinutes,
        entryMicros,
        exitMicros: simExitMicros,
        grossMicros: simGrossMicros,
        turnoverMicros: simTurnoverMicros,
        originalExitMicros,
        originalGrossMicros,
        originalTurnoverMicros,
      }
    }
  }

  return retainOriginal(expectedFullMinutes < 2 ? 'insufficient_full_minutes' : 'no_trigger', false)
}

const buildLodoSummary = (
  sessionDates: readonly string[],
  controlByDay: ReadonlyMap<
    string,
    { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint }
  >,
  armByDay: ReadonlyMap<
    string,
    { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint }
  >,
): Record<'bps0' | 'bps1' | 'bps2', LodoSummaryForBps> | null => {
  if (sessionDates.length < 2) return null

  const summarizeForBps = (bps: CostStressBps): LodoSummaryForBps => {
    const folds: LodoFold[] = sessionDates.map((omittedSessionDate) => {
      let controlGross = 0n
      let controlTurnover = 0n
      let controlFees = 0n
      let armGross = 0n
      let armTurnover = 0n
      let armFees = 0n

      for (const date of sessionDates) {
        if (date === omittedSessionDate) continue
        const c = controlByDay.get(date)
        const a = armByDay.get(date)
        if (c !== undefined) {
          controlGross += c.grossMicros
          controlTurnover += c.turnoverMicros
          controlFees += c.feesMicros
        }
        if (a !== undefined) {
          armGross += a.grossMicros
          armTurnover += a.turnoverMicros
          armFees += a.feesMicros
        }
      }

      const controlNetMicros = controlGross - controlFees - extraCostMicros(controlTurnover, bps)
      const armNetMicros = armGross - armFees - extraCostMicros(armTurnover, bps)
      const lift = makeRelativeLift(bps, controlNetMicros, armNetMicros)
      return {
        omittedSessionDate,
        ...lift,
        controlNetMicros,
        armNetMicros,
        netDeltaMicros: armNetMicros - controlNetMicros,
      }
    })

    const strip = ({ controlNetMicros: _c, armNetMicros: _a, netDeltaMicros: _d, ...rest }: LodoFold) => rest
    const byArmNet = [...folds].sort((a, b) =>
      a.armNetMicros !== b.armNetMicros
        ? a.armNetMicros < b.armNetMicros
          ? -1
          : 1
        : a.omittedSessionDate < b.omittedSessionDate
          ? -1
          : 1,
    )
    const byNetDelta = [...folds].sort((a, b) =>
      a.netDeltaMicros !== b.netDeltaMicros
        ? a.netDeltaMicros < b.netDeltaMicros
          ? -1
          : 1
        : a.omittedSessionDate < b.omittedSessionDate
          ? -1
          : 1,
    )
    const undefinedFoldCount = folds.filter((f) => f.relativeLift === null).length
    const worstByRelativeLift =
      undefinedFoldCount === 0
        ? strip(
            [...folds].sort((a, b) => {
              const al = a.relativeLift ?? 0
              const bl = b.relativeLift ?? 0
              if (al !== bl) return al < bl ? -1 : 1
              return a.omittedSessionDate < b.omittedSessionDate ? -1 : 1
            })[0]!,
          )
        : null

    return {
      extraCostBpsPerSide: bps,
      worstByArmNet: strip(byArmNet[0]!),
      worstByNetDelta: strip(byNetDelta[0]!),
      worstByRelativeLift,
      undefinedFoldCount,
      byOmittedDay: folds.map(strip),
    }
  }

  return {
    bps0: summarizeForBps(0),
    bps1: summarizeForBps(1),
    bps2: summarizeForBps(2),
  }
}

const buildArmReport = (
  armName: EarlyExitArmName,
  outcomes: readonly ArmTripOutcome[],
  includedSessionDates: readonly string[],
  dayFeesMicros: ReadonlyMap<string, bigint>,
  controlByDay: ReadonlyMap<
    string,
    { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint }
  >,
  controlTotals: { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint },
) => {
  const decisionCounts = new Map<DecisionReason, number>()
  for (const outcome of outcomes) {
    decisionCounts.set(outcome.decision, (decisionCounts.get(outcome.decision) ?? 0) + 1)
  }

  const armByDay = new Map<
    string,
    { grossMicros: bigint; turnoverMicros: bigint; feesMicros: bigint; trades: number; simulatedExits: number }
  >()
  for (const date of includedSessionDates) {
    armByDay.set(date, {
      grossMicros: 0n,
      turnoverMicros: 0n,
      feesMicros: dayFeesMicros.get(date) ?? 0n,
      trades: 0,
      simulatedExits: 0,
    })
  }

  let totalGrossMicros = 0n
  let totalTurnoverMicros = 0n
  let totalFeesMicros = 0n
  let simulatedExitCount = 0
  let gapFlaggedCount = 0
  let partialEntryUncertainCount = 0
  let partialExitCount = 0
  let adverseOpenGapCount = 0
  let volumeBelowSharesCount = 0

  for (const date of includedSessionDates) {
    totalFeesMicros += dayFeesMicros.get(date) ?? 0n
  }

  for (const o of outcomes) {
    totalGrossMicros += o.grossMicros
    totalTurnoverMicros += o.turnoverMicros
    if (o.simulated) simulatedExitCount++
    if (o.missingFullMinutes > 0) gapFlaggedCount++
    if (o.partialEntryStopUncertain) partialEntryUncertainCount++
    if (o.hasPartialExitMinute) partialExitCount++
    if (o.exitBarAdverseOpenGap) adverseOpenGapCount++
    if (o.exitBarVolumeBelowShares) volumeBelowSharesCount++

    const day = armByDay.get(o.sessionDate)
    if (day !== undefined) {
      day.grossMicros += o.grossMicros
      day.turnoverMicros += o.turnoverMicros
      day.trades++
      if (o.simulated) day.simulatedExits++
    }
  }

  const makeLiftSet = (
    c: { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint },
    a: { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint },
  ) => ({
    bps0: makeRelativeLift(0, c.grossMicros - c.feesMicros, a.grossMicros - a.feesMicros),
    bps1: makeRelativeLift(
      1,
      c.grossMicros - c.feesMicros - extraCostMicros(c.turnoverMicros, 1),
      a.grossMicros - a.feesMicros - extraCostMicros(a.turnoverMicros, 1),
    ),
    bps2: makeRelativeLift(
      2,
      c.grossMicros - c.feesMicros - extraCostMicros(c.turnoverMicros, 2),
      a.grossMicros - a.feesMicros - extraCostMicros(a.turnoverMicros, 2),
    ),
  })

  const perDay = includedSessionDates.map((sessionDate) => {
    const c = controlByDay.get(sessionDate) ?? { grossMicros: 0n, turnoverMicros: 0n, feesMicros: 0n }
    const a = armByDay.get(sessionDate) ?? {
      grossMicros: 0n,
      turnoverMicros: 0n,
      feesMicros: 0n,
      trades: 0,
      simulatedExits: 0,
    }
    return {
      sessionDate,
      trades: a.trades,
      simulatedExits: a.simulatedExits,
      grossUsd: usd(a.grossMicros),
      turnoverUsd: usd(a.turnoverMicros),
      feesUsd: usd(a.feesMicros),
      costs: makeCostMetrics(a.grossMicros, a.feesMicros, a.turnoverMicros),
      vsControl: makeLiftSet(c, a),
    }
  })

  const totals = { grossMicros: totalGrossMicros, turnoverMicros: totalTurnoverMicros, feesMicros: totalFeesMicros }

  return {
    arm: armName,
    kind: 'offline_simulation_only' as const,
    trades: outcomes.length,
    simulatedExits: simulatedExitCount,
    retainedOriginalExits: outcomes.length - simulatedExitCount,
    grossUsd: usd(totalGrossMicros),
    turnoverUsd: usd(totalTurnoverMicros),
    feesUsd: usd(totalFeesMicros),
    costs: makeCostMetrics(totalGrossMicros, totalFeesMicros, totalTurnoverMicros),
    vsControl: makeLiftSet(controlTotals, totals),
    leaveOneDayOut: buildLodoSummary(includedSessionDates, controlByDay, armByDay),
    decisionCounts: Object.fromEntries([...decisionCounts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    diagnostics: {
      tripsWithMissingFullMinutes: gapFlaggedCount,
      tripsWithPartialEntryUncertainty: partialEntryUncertainCount,
      tripsWithPartialExitMinute: partialExitCount,
      simulatedExitsWithAdverseOpenGap: adverseOpenGapCount,
      simulatedExitsWithVolumeBelowShares: volumeBelowSharesCount,
    },
    perDay,
    trips: outcomes.map((o) => ({
      symbol: o.symbol,
      side: o.side,
      sessionDate: o.sessionDate,
      openedAt: o.openedAt,
      activeAt: o.activeAt,
      originalClosedAt: o.originalClosedAt,
      shares: o.shares,
      simulated: o.simulated,
      decision: o.decision,
      triggerBarAt: o.triggerBarAt,
      exitBarAt: o.exitBarAt,
      exitBarVolume: o.exitBarVolume,
      exitBarVolumeBelowShares: o.exitBarVolumeBelowShares,
      exitBarAdverseOpenGap: o.exitBarAdverseOpenGap,
      partialEntryStopUncertain: o.partialEntryStopUncertain,
      hasPartialExitMinute: o.hasPartialExitMinute,
      expectedFullMinutes: o.expectedFullMinutes,
      observedFullMinutes: o.observedFullMinutes,
      missingFullMinutes: o.missingFullMinutes,
      entryUsd: usd(o.entryMicros),
      exitUsd: usd(o.exitMicros),
      grossUsd: usd(o.grossMicros),
      turnoverUsd: usd(o.turnoverMicros),
      originalExitUsd: usd(o.originalExitMicros),
      originalGrossUsd: usd(o.originalGrossMicros),
      grossDeltaUsd: usd(o.grossMicros - o.originalGrossMicros),
      turnoverDeltaUsd: usd(o.turnoverMicros - o.originalTurnoverMicros),
    })),
  }
}

export const runJevEarlyExitStudyFromTapes = (
  tapesInput: readonly unknown[],
  ohlcvInput: unknown,
  options?: EarlyExitStudyOptions,
) => {
  if (tapesInput.length === 0) throw new Error('At least one tape is required')
  const explicitEarlyCloseDates = new Set<string>(
    Schema.decodeUnknownSync(EarlyCloseDatesSchema, strictParseOptions)(options?.earlyCloseDates ?? []),
  )

  const validatedTapes = tapesInput.map((tape, idx) => validateTape(tape, idx))
  const feed = validatedTapes[0]!.feed
  for (const tape of validatedTapes) {
    if (tape.feed !== feed) {
      throw new Error(`Mixed feeds across tapes are not allowed: ${feed} vs ${tape.feed}`)
    }
  }

  const seenTapeDates = new Map<string, number>()
  for (let idx = 0; idx < validatedTapes.length; idx++) {
    for (const date of validatedTapes[idx]!.sessionDates) {
      if (seenTapeDates.has(date)) {
        throw new Error(`Duplicate session date ${date} across tapes`)
      }
      seenTapeDates.set(date, idx)
    }
  }

  const ohlcv = validateAndIndexOhlcv(ohlcvInput, explicitEarlyCloseDates)
  const allTrips = validatedTapes.flatMap((tape) => tape.trips)
  allTrips.sort((a, b) => (a.openedNanos !== b.openedNanos ? (a.openedNanos < b.openedNanos ? -1 : 1) : 0))

  let globalPreviousExit = 0n
  for (const entry of allTrips) {
    if (entry.openedNanos < globalPreviousExit) {
      throw new Error(`Overlapping trips across tapes at ${entry.trip.openedAt}`)
    }
    globalPreviousExit = entry.closedNanos
  }

  const skippedTripCounts = new Map<string, number>()
  const includedTrips: ValidatedTrip[] = []
  const includedSessionDateSet = new Set<string>()

  for (const entry of allTrips) {
    const isExplicit = explicitEarlyCloseDates.has(entry.sessionDate)
    const isScheduled = isScheduledUsEquityEarlyClose(entry.sessionDate)
    if (isExplicit || isScheduled) {
      skippedTripCounts.set(entry.sessionDate, (skippedTripCounts.get(entry.sessionDate) ?? 0) + 1)
    } else {
      includedTrips.push(entry)
      includedSessionDateSet.add(entry.sessionDate)
    }
  }

  const includedSessionDates = [...includedSessionDateSet].sort()
  const skippedDateSet = new Set([...skippedTripCounts.keys(), ...ohlcv.skippedOhlcvCounts.keys()])
  const skippedEarlyCloseSessions = [...skippedDateSet].sort().map((sessionDate) => {
    const isExplicit = explicitEarlyCloseDates.has(sessionDate)
    const isScheduled = isScheduledUsEquityEarlyClose(sessionDate)
    const reason =
      isExplicit && isScheduled
        ? 'scheduled_and_explicit'
        : isExplicit
          ? 'explicit_override'
          : 'scheduled_us_early_close'
    return {
      sessionDate,
      reason,
      tripCount: skippedTripCounts.get(sessionDate) ?? 0,
      ohlcvBarCount: ohlcv.skippedOhlcvCounts.get(sessionDate) ?? 0,
    }
  })

  // Diagnostic: count tape bar vs OHLCV low/high mismatches on held minutes of included trips.
  let tapeBarMismatches = 0
  for (const entry of includedTrips) {
    for (let at = entry.entryEdgeAtNanos; at < entry.closedNanos; at += minuteNanos) {
      const key = barKey(entry.trip.symbol, at)
      const tBar = entry.tapeBars.get(key)
      const oBar = ohlcv.regularBars.get(key)
      if (
        tBar !== undefined &&
        oBar !== undefined &&
        (tBar.lowMicros !== oBar.lowMicros || tBar.highMicros !== oBar.highMicros)
      ) {
        tapeBarMismatches++
      }
    }
  }

  // Control aggregates per day (before fee attribution).
  const controlGrossByDay = new Map<string, bigint>()
  const controlTurnoverByDay = new Map<string, bigint>()
  const controlTradesByDay = new Map<string, number>()
  for (const date of includedSessionDates) {
    controlGrossByDay.set(date, 0n)
    controlTurnoverByDay.set(date, 0n)
    controlTradesByDay.set(date, 0)
  }
  for (const entry of includedTrips) {
    const gross = entry.direction * (entry.exitMicros - entry.entryMicros)
    const turnover = entry.entryMicros + entry.exitMicros
    controlGrossByDay.set(entry.sessionDate, (controlGrossByDay.get(entry.sessionDate) ?? 0n) + gross)
    controlTurnoverByDay.set(entry.sessionDate, (controlTurnoverByDay.get(entry.sessionDate) ?? 0n) + turnover)
    controlTradesByDay.set(entry.sessionDate, (controlTradesByDay.get(entry.sessionDate) ?? 0) + 1)
  }

  // Fixed fee attribution held strictly constant across control and all simulated arms.
  const totalTapeFeesMicros = validatedTapes.reduce((sum, t) => sum + t.feesMicros, 0n)
  const dayFeesMicros = new Map<string, bigint>()
  let feeAttributionMethod: FeeAttributionMethod
  let skippedEarlyCloseFeeWarning = false
  let excludedSkippedTapeFeesMicros = 0n

  const allMultiTapeSingleSession = validatedTapes.length > 1 && validatedTapes.every((t) => t.sessionDates.size === 1)

  if (totalTapeFeesMicros === 0n) {
    feeAttributionMethod = 'exact_zero'
    for (const date of includedSessionDates) dayFeesMicros.set(date, 0n)
  } else if (
    validatedTapes.length === 1 &&
    includedSessionDates.length === 1 &&
    skippedEarlyCloseSessions.length === 0
  ) {
    feeAttributionMethod = 'exact_single_session'
    dayFeesMicros.set(includedSessionDates[0]!, totalTapeFeesMicros)
  } else if (allMultiTapeSingleSession) {
    feeAttributionMethod = 'exact_per_tape'
    for (const tape of validatedTapes) {
      const [onlyDate] = tape.sessionDates
      if (onlyDate !== undefined) {
        if (includedSessionDateSet.has(onlyDate)) {
          dayFeesMicros.set(onlyDate, tape.feesMicros)
        } else {
          excludedSkippedTapeFeesMicros += tape.feesMicros
        }
      }
    }
  } else {
    feeAttributionMethod = 'pro_rata_control_turnover'
    const allocated = allocateFeesHamilton(includedSessionDates, controlTurnoverByDay, totalTapeFeesMicros)
    for (const [date, fee] of allocated) dayFeesMicros.set(date, fee)
    if (skippedTripCounts.size > 0) skippedEarlyCloseFeeWarning = true
  }

  const controlByDay = new Map<
    string,
    { readonly grossMicros: bigint; readonly turnoverMicros: bigint; readonly feesMicros: bigint }
  >()
  let controlTotalGrossMicros = 0n
  let controlTotalTurnoverMicros = 0n
  let controlTotalFeesMicros = 0n
  for (const date of includedSessionDates) {
    const grossMicros = controlGrossByDay.get(date) ?? 0n
    const turnoverMicros = controlTurnoverByDay.get(date) ?? 0n
    const feesMicros = dayFeesMicros.get(date) ?? 0n
    controlByDay.set(date, { grossMicros, turnoverMicros, feesMicros })
    controlTotalGrossMicros += grossMicros
    controlTotalTurnoverMicros += turnoverMicros
    controlTotalFeesMicros += feesMicros
  }
  const controlTotals = {
    grossMicros: controlTotalGrossMicros,
    turnoverMicros: controlTotalTurnoverMicros,
    feesMicros: controlTotalFeesMicros,
  }

  const controlPerDay = includedSessionDates.map((sessionDate) => {
    const c = controlByDay.get(sessionDate)!
    return {
      sessionDate,
      trades: controlTradesByDay.get(sessionDate) ?? 0,
      grossUsd: usd(c.grossMicros),
      turnoverUsd: usd(c.turnoverMicros),
      feesUsd: usd(c.feesMicros),
      costs: makeCostMetrics(c.grossMicros, c.feesMicros, c.turnoverMicros),
    }
  })

  const profitProtectOutcomes = includedTrips.map((entry) =>
    simulateTripForArm(entry, ohlcv.regularBars, 'profitProtect20bp'),
  )
  const timeCapOutcomes = includedTrips.map((entry) => simulateTripForArm(entry, ohlcv.regularBars, 'timeCap5m'))

  return {
    schemaVersion: 'bayn.jev-early-exit-study.v1' as const,
    researchOnly: true as const,
    simulationOnly: true as const,
    executionAuthority: 'none' as const,
    boundaryNotice:
      'Offline causal simulation on original Jev fills using separate minute OHLCV bars. Simulated exits are counterfactual research diagnostics and are strictly separated from realized broker execution; they do not establish live fillability, queue priority, or future profitability.',
    feed,
    tapeCount: validatedTapes.length,
    feeAttributionMethod,
    skippedEarlyCloseFeeWarning,
    excludedSkippedTapeFeesUsd: usd(excludedSkippedTapeFeesMicros),
    rules: PRECOMMITTED_RULES,
    sessions: {
      includedSessionDates,
      skippedEarlyCloseSessions,
      ignoredOutsideRegularHoursOhlcvBars: ohlcv.ignoredOutsideRegularHoursOhlcvBars,
      tapeBarMismatches,
    },
    observedControl: {
      kind: 'realized_execution_control' as const,
      trades: includedTrips.length,
      grossUsd: usd(controlTotalGrossMicros),
      turnoverUsd: usd(controlTotalTurnoverMicros),
      feesUsd: usd(controlTotalFeesMicros),
      costs: makeCostMetrics(controlTotalGrossMicros, controlTotalFeesMicros, controlTotalTurnoverMicros),
      perDay: controlPerDay,
    },
    simulatedCounterfactuals: {
      profitProtect20bp: buildArmReport(
        'profitProtect20bp',
        profitProtectOutcomes,
        includedSessionDates,
        dayFeesMicros,
        controlByDay,
        controlTotals,
      ),
      timeCap5m: buildArmReport(
        'timeCap5m',
        timeCapOutcomes,
        includedSessionDates,
        dayFeesMicros,
        controlByDay,
        controlTotals,
      ),
    },
  }
}

export const runJevEarlyExitStudy = (tapeInput: unknown, ohlcvInput: unknown, options?: EarlyExitStudyOptions) =>
  runJevEarlyExitStudyFromTapes([tapeInput], ohlcvInput, options)

const usage = `Usage:
  bun services/bayn/tools/research/execution/jev-early-exit-study.ts <tape.json> <ohlcv.json> [--early-close-dates YYYY-MM-DD,...]
  bun services/bayn/tools/research/execution/jev-early-exit-study.ts --ohlcv <ohlcv.json> [--early-close-dates YYYY-MM-DD,...] <tape1.json> [tape2.json ...]

Offline causal early-exit study on original Jev fills (simulation only, never execution authority).
- tape.json uses the exact jev-downside-replay.ts schema.
- ohlcv.json is a JSON array of {symbol,at,open,high,low,close,volume} with prices in dollars,
  volume in shares, and at as ISO minute-start UTC timestamps ending in Z.
- Evaluates only US regular sessions (09:30-16:00 America/New_York) and explicitly skips
  scheduled and --early-close-dates early-close sessions.
- Precommitted arms:
  1. profitProtect20bp: exit on next complete minute after a completed full held close >= +20bp.
  2. timeCap5m: exit on next complete minute after the first completed full held minute ending >= activeAt + 5m.
  3. observedControl: original realized Jev fills.`

const parseCliArgs = (argv: readonly string[]) => {
  if (argv.length === 1 && argv[0] === '--help') return { help: true as const }
  let ohlcvPath: string | undefined
  const earlyCloseDates: string[] = []
  const positionals: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--ohlcv') {
      const value = argv[++i]
      if (value === undefined || value.trim() === '' || ohlcvPath !== undefined) throw new Error(usage)
      ohlcvPath = value
    } else if (arg === '--early-close-dates') {
      const value = argv[++i]
      if (value === undefined || value.trim() === '') throw new Error(usage)
      for (const part of value.split(',')) {
        const trimmed = part.trim()
        if (trimmed !== '') earlyCloseDates.push(trimmed)
      }
    } else if (arg.startsWith('--')) {
      throw new Error(usage)
    } else {
      positionals.push(arg)
    }
  }

  if (ohlcvPath !== undefined) {
    if (positionals.length === 0) throw new Error(usage)
    return { help: false as const, tapePaths: positionals, ohlcvPath, earlyCloseDates, multiMode: true }
  }
  if (positionals.length !== 2) throw new Error(usage)
  return {
    help: false as const,
    tapePaths: [positionals[0]!],
    ohlcvPath: positionals[1]!,
    earlyCloseDates,
    multiMode: false,
  }
}

if (import.meta.main) {
  const parsed = parseCliArgs(process.argv.slice(2))
  if (parsed.help) {
    process.stdout.write(`${usage}\n`)
  } else {
    const tapeBytesList = parsed.tapePaths.map((p) => readFileSync(p))
    const ohlcvBytes = readFileSync(parsed.ohlcvPath)
    const tapes = tapeBytesList.map((b) => JSON.parse(b.toString('utf8')))
    const ohlcv = JSON.parse(ohlcvBytes.toString('utf8'))
    const report = runJevEarlyExitStudyFromTapes(tapes, ohlcv, {
      earlyCloseDates: parsed.earlyCloseDates,
    })
    const hashes = parsed.multiMode
      ? { tapeSha256s: tapeBytesList.map((b) => sha256(b)), ohlcvSha256: sha256(ohlcvBytes) }
      : { tapeSha256: sha256(tapeBytesList[0]!), ohlcvSha256: sha256(ohlcvBytes) }
    process.stdout.write(`${JSON.stringify({ ...hashes, ...report })}\n`)
  }
}
