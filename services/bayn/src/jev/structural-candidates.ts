import { Result } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import type { NativeChartEvidence } from './chart-evidence'
import { JevContractError } from './contract'
import { v52CandidateSymbols } from './v47-equity-policy'

const BPS_SCALE = 10_000n
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

/**
 * Pure intraday Wave 2 (v55) symbol universe: retains all 17 liquid symbols including MU (zero blacklists).
 */
export const V55_CANDIDATE_SYMBOLS = v52CandidateSymbols

export type StructuralSetupKind = 'SUPPORT_RECOVERY' | 'BASE_BREAKOUT' | 'RESISTANCE_REJECTION'
export type StructuralDirection = 'LONG' | 'SHORT'
export type StructuralTargetBasis = 'OBSERVED_RESISTANCE' | 'OBSERVED_SUPPORT' | 'PROJECTED_MEASURED_BASE_RANGE'

export interface ClosedMinuteBarMicros {
  readonly id: string
  readonly barStartMs: number
  readonly barEndMs: number
  readonly openMicros: bigint
  readonly highMicros: bigint
  readonly lowMicros: bigint
  readonly closeMicros: bigint
  readonly volume: bigint
}

export interface StructuralCandidatePolicy {
  readonly windowBars: number
  readonly pivotHalfWindowBars: 1
  readonly minAnchorAgeBars: number
  readonly maxAnchorAgeBars: number
  readonly minBaseBars: number
  readonly maxBaseBars: number
  readonly maxBaseHeightAtrBps: bigint
  readonly pivotTouchToleranceBps: bigint
  readonly minimumStopDistanceBps: bigint
  readonly minimumTargetDistanceBps: bigint
  readonly minimumRewardRiskBps: bigint
  readonly wideStopThresholdBps: bigint
  readonly wideStopMinimumRewardRiskBps: bigint
  readonly expectedContiguousBarCount?: number
}

export const defaultStructuralCandidatePolicy: StructuralCandidatePolicy = Object.freeze({
  windowBars: 60,
  pivotHalfWindowBars: 1,
  minAnchorAgeBars: 2,
  maxAnchorAgeBars: 45,
  minBaseBars: 3,
  maxBaseBars: 12,
  maxBaseHeightAtrBps: 13_500n,
  pivotTouchToleranceBps: 10n,
  minimumStopDistanceBps: 15n,
  minimumTargetDistanceBps: 10n,
  minimumRewardRiskBps: 5_000n,
  wideStopThresholdBps: 75n,
  wideStopMinimumRewardRiskBps: 5_000n,
})

export interface DeterministicStructuralCandidate {
  readonly candidateId: string
  readonly symbol: string
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly anchorStartIndex: number
  readonly anchorEndIndex: number
  readonly anchorStartBarId: string
  readonly anchorEndBarId: string
  readonly targetBarId: string | null
  readonly targetBasis: StructuralTargetBasis
  readonly structureLowMicros: bigint
  readonly structureHighMicros: bigint
  readonly referencePriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly targetPriceMicros: bigint
  readonly stopDistanceMicros: bigint
  readonly targetDistanceMicros: bigint
  readonly stopDistanceBps: bigint
  readonly targetDistanceBps: bigint
  readonly rewardRiskBps: bigint
  readonly facts: {
    readonly isStrictThreeBarPivot: boolean
    readonly stopBeyondStructure: true
    readonly stopTouchedSinceStructure: false
    readonly deterministicTargetObstruction: 'ABSENT'
  }
  readonly metrics: {
    readonly pivotTouchCount: number
    readonly barsSinceAnchor: number
    readonly baseBarCount: number | null
    readonly baseWidthBps: bigint | null
    readonly latestCloseVsStructure: 'ABOVE' | 'BELOW' | 'INSIDE'
    readonly latestCloseVsVwap: 'ABOVE' | 'BELOW' | 'AT'
  }
}

export interface StructuralExtractionDiagnostics {
  readonly causalBarCount: number
  readonly excludedFutureBarCount: number
  readonly scannedSupportPivots: number
  readonly scannedResistancePivots: number
  readonly scannedBaseWindows: number
  readonly skippedTouchedStopCount: number
  readonly skippedObstructedTargetCount: number
  readonly skippedGeometryCount: number
}

export interface StructuralExtractionOutput {
  readonly symbol: string
  readonly decisionTimeMs: number
  readonly causalBars: readonly ClosedMinuteBarMicros[]
  /** True cumulative session VWAP series aligned 1-to-1 with `causalBars` (computed from session open prior to window slicing). */
  readonly causalVwapSeriesMicros: readonly bigint[]
  readonly atr14Micros: bigint
  readonly vwapMicros: bigint
  readonly candidates: readonly DeterministicStructuralCandidate[]
  readonly diagnostics: StructuralExtractionDiagnostics
}

export type TargetObstructionMicrosResult =
  | { readonly status: 'ABSENT' }
  | { readonly status: 'PRESENT'; readonly levelMicros: bigint; readonly barIds: readonly [string, string] }
  | { readonly status: 'UNKNOWN'; readonly reason: 'INCOMPLETE_WINDOW' | 'INVALID_PRICES' }

const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)
const maxBigInt = (a: bigint, b: bigint): bigint => (a >= b ? a : b)
const minBigInt = (a: bigint, b: bigint): bigint => (a <= b ? a : b)

/**
 * Exact 3-bar local swing low check (integer micros):
 * low[i] <= low[i-1] && low[i] <= low[i+1] and strictly lower than at least one neighbor.
 */
export const isThreeBarSwingLow = (bars: readonly ClosedMinuteBarMicros[], index: number): boolean => {
  if (index <= 0 || index >= bars.length - 1) return false
  const prev = bars[index - 1]
  const cur = bars[index]
  const next = bars[index + 1]
  if (prev === undefined || cur === undefined || next === undefined) return false
  return (
    cur.lowMicros <= prev.lowMicros &&
    cur.lowMicros <= next.lowMicros &&
    (cur.lowMicros < prev.lowMicros || cur.lowMicros < next.lowMicros)
  )
}

/**
 * Exact 3-bar local swing high check (integer micros):
 * high[i] >= high[i-1] && high[i] >= high[i+1] and strictly higher than at least one neighbor.
 */
export const isThreeBarSwingHigh = (bars: readonly ClosedMinuteBarMicros[], index: number): boolean => {
  if (index <= 0 || index >= bars.length - 1) return false
  const prev = bars[index - 1]
  const cur = bars[index]
  const next = bars[index + 1]
  if (prev === undefined || cur === undefined || next === undefined) return false
  return (
    cur.highMicros >= prev.highMicros &&
    cur.highMicros >= next.highMicros &&
    (cur.highMicros > prev.highMicros || cur.highMicros > next.highMicros)
  )
}

/**
 * Pure BigInt causal ATR(14) over the trailing bars (uses simple average of true ranges up to 14 bars).
 */
export const computeCausalAtr14Micros = (bars: readonly ClosedMinuteBarMicros[]): bigint => {
  if (bars.length === 0) return 0n
  const start = Math.max(0, bars.length - 14)
  let sumTr = 0n
  let count = 0n
  for (let i = start; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    let tr = bar.highMicros - bar.lowMicros
    const prev = i > 0 ? bars[i - 1] : undefined
    if (prev !== undefined) {
      const hc = absBigInt(bar.highMicros - prev.closeMicros)
      const lc = absBigInt(bar.lowMicros - prev.closeMicros)
      if (hc > tr) tr = hc
      if (lc > tr) tr = lc
    }
    sumTr += tr
    count += 1n
  }
  return count > 0n ? sumTr / count : 0n
}

/**
 * Pure BigInt cumulative session VWAP series across full session bar history (`bar[i]` uses strictly `bars[0..i]`).
 */
export const computeCausalSessionVwapSeriesMicros = (
  sessionBars: readonly ClosedMinuteBarMicros[],
): readonly bigint[] => {
  if (sessionBars.length === 0) return []
  const series: bigint[] = []
  let sumPv = 0n
  let sumVol = 0n
  let sumTypical = 0n
  for (let i = 0; i < sessionBars.length; i++) {
    const bar = sessionBars[i]
    if (bar === undefined) continue
    const typical = (bar.highMicros + bar.lowMicros + bar.closeMicros) / 3n
    sumTypical += typical
    if (bar.volume > 0n) {
      sumPv += typical * bar.volume
      sumVol += bar.volume
    }
    series.push(sumVol > 0n ? sumPv / sumVol : sumTypical / BigInt(i + 1))
  }
  return series
}

/**
 * Pure BigInt causal session VWAP at the final bar of a session history.
 */
export const computeCausalVwapMicros = (bars: readonly ClosedMinuteBarMicros[]): bigint =>
  computeCausalSessionVwapSeriesMicros(bars).at(-1) ?? 0n

/**
 * Pure BigInt repeated-interior-pivot target obstruction check (mirrors `target-obstruction.ts`).
 */
export const checkDeterministicTargetObstructionMicros = (
  bars: readonly ClosedMinuteBarMicros[],
  direction: StructuralDirection,
  entryMicros: bigint,
  targetMicros: bigint,
  expectedContiguousBarCount?: number,
): TargetObstructionMicrosResult => {
  if (entryMicros <= 0n || targetMicros <= 0n) {
    return { status: 'UNKNOWN', reason: 'INVALID_PRICES' }
  }
  if (direction === 'LONG' && targetMicros <= entryMicros) {
    return { status: 'UNKNOWN', reason: 'INVALID_PRICES' }
  }
  if (direction === 'SHORT' && targetMicros >= entryMicros) {
    return { status: 'UNKNOWN', reason: 'INVALID_PRICES' }
  }
  if (expectedContiguousBarCount !== undefined) {
    if (expectedContiguousBarCount < 5 || bars.length !== expectedContiguousBarCount) {
      return { status: 'UNKNOWN', reason: 'INCOMPLETE_WINDOW' }
    }
    for (let i = 1; i < bars.length; i++) {
      const prev = bars[i - 1]
      const cur = bars[i]
      if (prev === undefined || cur === undefined || cur.barEndMs - prev.barEndMs !== MINUTE_MS) {
        return { status: 'UNKNOWN', reason: 'INCOMPLETE_WINDOW' }
      }
    }
  }

  const lower = direction === 'SHORT' ? targetMicros : entryMicros
  const upper = direction === 'SHORT' ? entryMicros : targetMicros
  const firstReaction = new Map<bigint, string>()
  for (let i = 1; i < bars.length - 1; i++) {
    const before = bars[i - 1]
    const bar = bars[i]
    const after = bars[i + 1]
    if (before === undefined || bar === undefined || after === undefined) continue
    const levelMicros = direction === 'SHORT' ? bar.lowMicros : bar.highMicros
    const isStrictOpposingPivot =
      direction === 'SHORT'
        ? levelMicros < before.lowMicros && levelMicros < after.lowMicros
        : levelMicros > before.highMicros && levelMicros > after.highMicros
    if (!isStrictOpposingPivot) continue
    if (levelMicros <= lower || levelMicros >= upper) continue
    const firstId = firstReaction.get(levelMicros)
    if (firstId !== undefined) {
      return { status: 'PRESENT', levelMicros, barIds: [firstId, bar.id] }
    }
    firstReaction.set(levelMicros, bar.id)
  }
  return { status: 'ABSENT' }
}

/**
 * Converts `NativeChartEvidence` completed bars into exact integer-micros `ClosedMinuteBarMicros`.
 */
export const closedMinuteBarsFromChartEvidence = (
  chart: NativeChartEvidence,
): Result.Result<readonly ClosedMinuteBarMicros[], JevContractError> =>
  Result.gen(function* () {
    const out: ClosedMinuteBarMicros[] = []
    for (const bar of chart.bars) {
      const barStartMs = Date.parse(bar.timestamp)
      if (!Number.isSafeInteger(barStartMs)) {
        return yield* Result.fail(new JevContractError({ message: 'Invalid bar timestamp in chart evidence' }))
      }
      const openMicros = yield* priceNumberToMicros(bar.open, 'bar open', 'NEAREST').pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Invalid bar open price', cause })),
      )
      const highMicros = yield* priceNumberToMicros(bar.high, 'bar high', 'UP').pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Invalid bar high price', cause })),
      )
      const lowMicros = yield* priceNumberToMicros(bar.low, 'bar low', 'DOWN').pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Invalid bar low price', cause })),
      )
      const closeMicros = yield* priceNumberToMicros(bar.close, 'bar close', 'NEAREST').pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Invalid bar close price', cause })),
      )
      const roundedVol = Math.round(bar.volume)
      if (!Number.isSafeInteger(roundedVol) || roundedVol < 0) {
        return yield* Result.fail(new JevContractError({ message: 'Invalid bar volume' }))
      }
      out.push({
        id: bar.id,
        barStartMs,
        barEndMs: barStartMs + MINUTE_MS,
        openMicros,
        highMicros: maxBigInt(highMicros, maxBigInt(openMicros, closeMicros)),
        lowMicros: minBigInt(lowMicros, minBigInt(openMicros, closeMicros)),
        closeMicros,
        volume: BigInt(roundedVol),
      })
    }
    return out
  })

const countPivotTouches = (
  bars: readonly ClosedMinuteBarMicros[],
  levelMicros: bigint,
  side: 'LOW' | 'HIGH',
  toleranceBps: bigint,
): number => {
  let touches = 0
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    const barLevel = side === 'LOW' ? bar.lowMicros : bar.highMicros
    const delta = absBigInt(barLevel - levelMicros)
    if (delta * BPS_SCALE <= levelMicros * toleranceBps) touches += 1
  }
  return touches
}

const passesBracketGeometry = (
  policy: StructuralCandidatePolicy,
  referencePriceMicros: bigint,
  stopDistanceMicros: bigint,
  targetDistanceMicros: bigint,
): boolean => {
  if (referencePriceMicros <= 0n || stopDistanceMicros <= 0n || targetDistanceMicros <= 0n) return false
  if (stopDistanceMicros * BPS_SCALE < referencePriceMicros * policy.minimumStopDistanceBps) return false
  if (targetDistanceMicros * BPS_SCALE < referencePriceMicros * policy.minimumTargetDistanceBps) return false
  if (targetDistanceMicros * BPS_SCALE < stopDistanceMicros * policy.minimumRewardRiskBps) return false
  const isWideStop = stopDistanceMicros * BPS_SCALE >= referencePriceMicros * policy.wideStopThresholdBps
  if (isWideStop && targetDistanceMicros * BPS_SCALE < stopDistanceMicros * policy.wideStopMinimumRewardRiskBps) {
    return false
  }
  return true
}

const stopTouchedAfterIndex = (
  bars: readonly ClosedMinuteBarMicros[],
  afterIndex: number,
  direction: StructuralDirection,
  stopPriceMicros: bigint,
): boolean => {
  for (let k = afterIndex + 1; k < bars.length; k++) {
    const bar = bars[k]
    if (bar === undefined) continue
    if (direction === 'LONG' ? bar.lowMicros <= stopPriceMicros : bar.highMicros >= stopPriceMicros) {
      return true
    }
  }
  return false
}

const makeCandidateId = (material: {
  readonly symbol: string
  readonly decisionTimeMs: number
  readonly setup: StructuralSetupKind
  readonly anchorStartBarId: string
  readonly anchorEndBarId: string
  readonly targetBarId: string | null
  readonly stopPriceMicros: string
  readonly targetPriceMicros: string
  readonly referencePriceMicros: string
}): Result.Result<string, JevContractError> =>
  canonicalHashV1Result(material).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Unable to hash structural candidate', cause })),
  )

const latestCloseRelationToStructure = (
  latestCloseMicros: bigint,
  structureLowMicros: bigint,
  structureHighMicros: bigint,
): 'ABOVE' | 'BELOW' | 'INSIDE' =>
  latestCloseMicros > structureHighMicros ? 'ABOVE' : latestCloseMicros < structureLowMicros ? 'BELOW' : 'INSIDE'

const latestCloseRelationToVwap = (latestCloseMicros: bigint, vwapMicros: bigint): 'ABOVE' | 'BELOW' | 'AT' =>
  latestCloseMicros > vwapMicros ? 'ABOVE' : latestCloseMicros < vwapMicros ? 'BELOW' : 'AT'

/**
 * Deterministic `<1ms` causal 3-bar swing pivot & tight consolidation base candidate generator.
 *
 * Causality guarantee: only bars with `barEndMs <= decisionTimeMs` are read; appending any
 * future bars (`barEndMs > decisionTimeMs`) yields byte-for-byte identical candidates.
 *
 * Precision guarantee: every `SUPPORT_RECOVERY` and `RESISTANCE_REJECTION` anchor is a
 * verified 3-bar local swing extremum with unbroken stop and deterministically unobstructed target.
 */
const utcDayIndex = (epochMs: number): number => Math.floor(epochMs / DAY_MS)

/**
 * Computes true cumulative session VWAP for every bar in `allCausal`, resetting cleanly at
 * UTC session boundaries (or honoring an explicit `sessionStartMs` when supplied), BEFORE
 * slicing the trailing chart window.
 */
const computeAlignedFullSessionVwapMicros = (
  allCausal: readonly ClosedMinuteBarMicros[],
  windowStart: number,
  sessionStartMs?: number,
): readonly bigint[] => {
  if (allCausal.length === 0) return []
  const fullSeries: bigint[] = []
  let activeDay = -1
  let sumPv = 0n
  let sumVol = 0n
  let sumTypical = 0n
  let sessionCount = 0n

  for (let i = 0; i < allCausal.length; i++) {
    const bar = allCausal[i]
    if (bar === undefined) continue
    const day = utcDayIndex(bar.barStartMs)
    const startsNewSession =
      sessionStartMs !== undefined
        ? i === 0 ||
          (allCausal[i - 1] !== undefined &&
            allCausal[i - 1]!.barStartMs < sessionStartMs &&
            bar.barStartMs >= sessionStartMs)
        : day !== activeDay
    if (startsNewSession) {
      activeDay = day
      sumPv = 0n
      sumVol = 0n
      sumTypical = 0n
      sessionCount = 0n
    }
    const typical = (bar.highMicros + bar.lowMicros + bar.closeMicros) / 3n
    sumTypical += typical
    sessionCount += 1n
    if (bar.volume > 0n) {
      sumPv += typical * bar.volume
      sumVol += bar.volume
    }
    fullSeries.push(sumVol > 0n ? sumPv / sumVol : sumTypical / sessionCount)
  }

  return fullSeries.slice(windowStart)
}

export const extractDeterministicStructuralCandidates = (input: {
  readonly symbol: string
  readonly decisionTimeMs: number
  readonly bars: readonly ClosedMinuteBarMicros[]
  readonly longReferencePriceMicros: bigint
  readonly shortReferencePriceMicros?: bigint
  readonly allowShort?: boolean
  readonly sessionStartMs?: number
  readonly policy?: StructuralCandidatePolicy
}): Result.Result<StructuralExtractionOutput, JevContractError> =>
  Result.gen(function* () {
    const policy = input.policy ?? defaultStructuralCandidatePolicy
    if (!Number.isSafeInteger(input.decisionTimeMs) || input.decisionTimeMs <= 0) {
      return yield* Result.fail(new JevContractError({ message: 'decisionTimeMs must be a positive epoch timestamp' }))
    }
    if (input.longReferencePriceMicros <= 0n) {
      return yield* Result.fail(new JevContractError({ message: 'longReferencePriceMicros must be positive' }))
    }
    const shortRefMicros = input.shortReferencePriceMicros ?? input.longReferencePriceMicros
    if (shortRefMicros <= 0n) {
      return yield* Result.fail(new JevContractError({ message: 'shortReferencePriceMicros must be positive' }))
    }
    const allowShort = input.allowShort ?? instrumentMarket(input.symbol) === MarketKind.Equity

    // Strict causal slice: ignore every bar whose close postdates decisionTimeMs.
    const allCausal: ClosedMinuteBarMicros[] = []
    let excludedFutureBarCount = 0
    for (let i = 0; i < input.bars.length; i++) {
      const bar = input.bars[i]
      if (bar === undefined) continue
      if (bar.barEndMs > input.decisionTimeMs) {
        excludedFutureBarCount += 1
        continue
      }
      allCausal.push(bar)
    }

    // Validate all causal bars in ascending order before computing full-session cumulative VWAP.
    let prevEndMs = -1
    for (let i = 0; i < allCausal.length; i++) {
      const bar = allCausal[i]
      if (
        bar === undefined ||
        bar.barStartMs >= bar.barEndMs ||
        bar.barEndMs <= prevEndMs ||
        bar.openMicros <= 0n ||
        bar.lowMicros <= 0n ||
        bar.closeMicros <= 0n ||
        bar.highMicros < maxBigInt(bar.openMicros, maxBigInt(bar.closeMicros, bar.lowMicros)) ||
        bar.lowMicros > minBigInt(bar.openMicros, bar.closeMicros) ||
        bar.volume < 0n
      ) {
        return yield* Result.fail(
          new JevContractError({ message: 'Causal OHLCV bars are unordered, non-positive, or structurally invalid' }),
        )
      }
      prevEndMs = bar.barEndMs
    }

    const windowStart = Math.max(0, allCausal.length - policy.windowBars)
    const causalVwapSeriesMicros = computeAlignedFullSessionVwapMicros(allCausal, windowStart, input.sessionStartMs)
    const causalBars = allCausal.slice(windowStart)

    const n = causalBars.length
    const atr14Micros = computeCausalAtr14Micros(causalBars)
    const vwapMicros = causalVwapSeriesMicros.at(-1) ?? 0n

    let scannedSupportPivots = 0
    let scannedResistancePivots = 0
    let scannedBaseWindows = 0
    let skippedTouchedStopCount = 0
    let skippedObstructedTargetCount = 0
    let skippedGeometryCount = 0

    if (n < 5) {
      return {
        symbol: input.symbol,
        decisionTimeMs: input.decisionTimeMs,
        causalBars,
        causalVwapSeriesMicros,
        atr14Micros,
        vwapMicros,
        candidates: [],
        diagnostics: {
          causalBarCount: n,
          excludedFutureBarCount,
          scannedSupportPivots,
          scannedResistancePivots,
          scannedBaseWindows,
          skippedTouchedStopCount,
          skippedObstructedTargetCount,
          skippedGeometryCount,
        },
      }
    }

    const latestBar = causalBars[n - 1]!
    const latestCloseVsVwap = latestCloseRelationToVwap(latestBar.closeMicros, vwapMicros)
    const anchorMinIdx = Math.max(1, n - 1 - policy.maxAnchorAgeBars)
    const anchorMaxIdx = n - 1 - Math.max(1, policy.minAnchorAgeBars)

    // Pre-collect 3-bar swing highs & lows across the entire causal window for clean structural target pairing.
    const swingHighIndices: number[] = []
    const swingLowIndices: number[] = []
    for (let i = 1; i < n - 1; i++) {
      if (isThreeBarSwingHigh(causalBars, i)) swingHighIndices.push(i)
      if (isThreeBarSwingLow(causalBars, i)) swingLowIndices.push(i)
    }

    const candidates: DeterministicStructuralCandidate[] = []

    // 1. SUPPORT_RECOVERY (LONG): strict 3-bar swing low below long reference price, unbroken, unobstructed resistance target.
    type SupportScore = {
      readonly candidate: DeterministicStructuralCandidate
      readonly touches: number
      readonly age: number
      readonly rrBps: bigint
      readonly barId: string
      readonly targetBarId: string
    }
    let bestSupport: SupportScore | null = null

    for (let i = anchorMinIdx; i <= anchorMaxIdx; i++) {
      if (!isThreeBarSwingLow(causalBars, i)) continue
      const anchor = causalBars[i]!
      if (anchor.lowMicros >= input.longReferencePriceMicros) continue
      scannedSupportPivots += 1

      const stopPriceMicros = quantizeInstrumentPriceMicros(input.symbol, anchor.lowMicros - 1n, 'DOWN')
      if (
        stopPriceMicros <= 0n ||
        stopPriceMicros >= anchor.lowMicros ||
        stopPriceMicros >= input.longReferencePriceMicros
      ) {
        skippedGeometryCount += 1
        continue
      }
      if (stopTouchedAfterIndex(causalBars, i, 'LONG', stopPriceMicros)) {
        skippedTouchedStopCount += 1
        continue
      }

      const stopDistanceMicros = input.longReferencePriceMicros - stopPriceMicros
      const touches = countPivotTouches(causalBars, anchor.lowMicros, 'LOW', policy.pivotTouchToleranceBps)
      const barsSinceAnchor = n - 1 - i

      // Pair with highest-quality unobstructed 3-bar swing-high target above entry (or fallback bar high if none).
      const targetPool = swingHighIndices.length > 0 ? swingHighIndices : Array.from({ length: n - 1 }, (_, k) => k)
      for (const targetIdx of targetPool) {
        const resBar = causalBars[targetIdx]
        if (resBar === undefined || resBar.highMicros <= input.longReferencePriceMicros) continue
        const targetPriceMicros = quantizeInstrumentPriceMicros(input.symbol, resBar.highMicros - 1n, 'DOWN')
        if (targetPriceMicros <= input.longReferencePriceMicros) continue
        const targetDistanceMicros = targetPriceMicros - input.longReferencePriceMicros
        if (!passesBracketGeometry(policy, input.longReferencePriceMicros, stopDistanceMicros, targetDistanceMicros)) {
          skippedGeometryCount += 1
          continue
        }
        const obstruction = checkDeterministicTargetObstructionMicros(
          causalBars,
          'LONG',
          input.longReferencePriceMicros,
          targetPriceMicros,
          policy.expectedContiguousBarCount,
        )
        if (obstruction.status !== 'ABSENT') {
          skippedObstructedTargetCount += 1
          continue
        }
        const rewardRiskBps = (targetDistanceMicros * BPS_SCALE) / stopDistanceMicros
        const candidateId = yield* makeCandidateId({
          symbol: input.symbol,
          decisionTimeMs: input.decisionTimeMs,
          setup: 'SUPPORT_RECOVERY',
          anchorStartBarId: anchor.id,
          anchorEndBarId: anchor.id,
          targetBarId: resBar.id,
          stopPriceMicros: stopPriceMicros.toString(),
          targetPriceMicros: targetPriceMicros.toString(),
          referencePriceMicros: input.longReferencePriceMicros.toString(),
        })
        const cand: DeterministicStructuralCandidate = {
          candidateId,
          symbol: input.symbol,
          setup: 'SUPPORT_RECOVERY',
          direction: 'LONG',
          anchorStartIndex: i,
          anchorEndIndex: i,
          anchorStartBarId: anchor.id,
          anchorEndBarId: anchor.id,
          targetBarId: resBar.id,
          targetBasis: 'OBSERVED_RESISTANCE',
          structureLowMicros: anchor.lowMicros,
          structureHighMicros: anchor.highMicros,
          referencePriceMicros: input.longReferencePriceMicros,
          stopPriceMicros,
          targetPriceMicros,
          stopDistanceMicros,
          targetDistanceMicros,
          stopDistanceBps: (stopDistanceMicros * BPS_SCALE) / input.longReferencePriceMicros,
          targetDistanceBps: (targetDistanceMicros * BPS_SCALE) / input.longReferencePriceMicros,
          rewardRiskBps,
          facts: {
            isStrictThreeBarPivot: true,
            stopBeyondStructure: true,
            stopTouchedSinceStructure: false,
            deterministicTargetObstruction: 'ABSENT',
          },
          metrics: {
            pivotTouchCount: touches,
            barsSinceAnchor,
            baseBarCount: null,
            baseWidthBps: null,
            latestCloseVsStructure: latestCloseRelationToStructure(
              latestBar.closeMicros,
              anchor.lowMicros,
              anchor.highMicros,
            ),
            latestCloseVsVwap,
          },
        }
        const better =
          bestSupport === null ||
          touches > bestSupport.touches ||
          (touches === bestSupport.touches &&
            (barsSinceAnchor < bestSupport.age ||
              (barsSinceAnchor === bestSupport.age &&
                (rewardRiskBps > bestSupport.rrBps ||
                  (rewardRiskBps === bestSupport.rrBps &&
                    (anchor.id < bestSupport.barId ||
                      (anchor.id === bestSupport.barId && resBar.id < bestSupport.targetBarId)))))))
        if (better) {
          bestSupport = {
            candidate: cand,
            touches,
            age: barsSinceAnchor,
            rrBps: rewardRiskBps,
            barId: anchor.id,
            targetBarId: resBar.id,
          }
        }
      }
    }
    if (bestSupport !== null) candidates.push(bestSupport.candidate)

    // 2. BASE_BREAKOUT (LONG): tight contiguous overlapping consolidation base with breakout close above base high.
    type BaseScore = {
      readonly candidate: DeterministicStructuralCandidate
      readonly baseWidthBps: bigint
      readonly age: number
      readonly rrBps: bigint
      readonly firstBarId: string
      readonly lastBarId: string
    }
    let bestBase: BaseScore | null = null

    if (atr14Micros > 0n) {
      const baseEndLimit = n - 2
      const baseStartFloor = Math.max(0, n - 1 - policy.maxAnchorAgeBars)
      for (let start = baseStartFloor; start <= baseEndLimit - policy.minBaseBars + 1; start++) {
        const firstBar = causalBars[start]!
        let baseHigh = firstBar.highMicros
        let baseLow = firstBar.lowMicros
        const maxEnd = Math.min(baseEndLimit, start + policy.maxBaseBars - 1)
        for (let end = start + 1; end <= maxEnd; end++) {
          const prevBar = causalBars[end - 1]!
          const curBar = causalBars[end]!
          // Contiguous 1-minute bars with overlapping price ranges
          if (curBar.barEndMs - prevBar.barEndMs !== MINUTE_MS) break
          if (minBigInt(curBar.highMicros, prevBar.highMicros) < maxBigInt(curBar.lowMicros, prevBar.lowMicros)) {
            break
          }
          if (curBar.highMicros > baseHigh) baseHigh = curBar.highMicros
          if (curBar.lowMicros < baseLow) baseLow = curBar.lowMicros
          const baseLen = end - start + 1
          if (baseLen < policy.minBaseBars) continue
          scannedBaseWindows += 1

          const baseHeight = baseHigh - baseLow
          if (baseHeight <= 0n) {
            skippedGeometryCount += 1
            continue
          }
          if (baseHeight * BPS_SCALE > atr14Micros * policy.maxBaseHeightAtrBps) {
            skippedGeometryCount += 1
            continue
          }
          if (latestBar.closeMicros <= baseHigh || input.longReferencePriceMicros <= baseHigh) {
            skippedGeometryCount += 1
            continue
          }

          const stopPriceMicros = quantizeInstrumentPriceMicros(input.symbol, baseLow - 1n, 'DOWN')
          const targetPriceMicros = quantizeInstrumentPriceMicros(input.symbol, baseHigh + baseHeight, 'DOWN')
          if (
            stopPriceMicros <= 0n ||
            stopPriceMicros >= baseLow ||
            stopPriceMicros >= input.longReferencePriceMicros ||
            targetPriceMicros <= input.longReferencePriceMicros
          ) {
            skippedGeometryCount += 1
            continue
          }
          if (stopTouchedAfterIndex(causalBars, end, 'LONG', stopPriceMicros)) {
            skippedTouchedStopCount += 1
            continue
          }

          const stopDistanceMicros = input.longReferencePriceMicros - stopPriceMicros
          const targetDistanceMicros = targetPriceMicros - input.longReferencePriceMicros
          if (
            !passesBracketGeometry(policy, input.longReferencePriceMicros, stopDistanceMicros, targetDistanceMicros)
          ) {
            skippedGeometryCount += 1
            continue
          }
          const obstruction = checkDeterministicTargetObstructionMicros(
            causalBars,
            'LONG',
            input.longReferencePriceMicros,
            targetPriceMicros,
            policy.expectedContiguousBarCount,
          )
          if (obstruction.status !== 'ABSENT') {
            skippedObstructedTargetCount += 1
            continue
          }

          const rewardRiskBps = (targetDistanceMicros * BPS_SCALE) / stopDistanceMicros
          const baseWidthBps = (baseHeight * BPS_SCALE) / baseLow
          const barsSinceAnchor = n - 1 - end
          const candidateId = yield* makeCandidateId({
            symbol: input.symbol,
            decisionTimeMs: input.decisionTimeMs,
            setup: 'BASE_BREAKOUT',
            anchorStartBarId: firstBar.id,
            anchorEndBarId: curBar.id,
            targetBarId: null,
            stopPriceMicros: stopPriceMicros.toString(),
            targetPriceMicros: targetPriceMicros.toString(),
            referencePriceMicros: input.longReferencePriceMicros.toString(),
          })
          const cand: DeterministicStructuralCandidate = {
            candidateId,
            symbol: input.symbol,
            setup: 'BASE_BREAKOUT',
            direction: 'LONG',
            anchorStartIndex: start,
            anchorEndIndex: end,
            anchorStartBarId: firstBar.id,
            anchorEndBarId: curBar.id,
            targetBarId: null,
            targetBasis: 'PROJECTED_MEASURED_BASE_RANGE',
            structureLowMicros: baseLow,
            structureHighMicros: baseHigh,
            referencePriceMicros: input.longReferencePriceMicros,
            stopPriceMicros,
            targetPriceMicros,
            stopDistanceMicros,
            targetDistanceMicros,
            stopDistanceBps: (stopDistanceMicros * BPS_SCALE) / input.longReferencePriceMicros,
            targetDistanceBps: (targetDistanceMicros * BPS_SCALE) / input.longReferencePriceMicros,
            rewardRiskBps,
            facts: {
              isStrictThreeBarPivot: false,
              stopBeyondStructure: true,
              stopTouchedSinceStructure: false,
              deterministicTargetObstruction: 'ABSENT',
            },
            metrics: {
              pivotTouchCount: baseLen,
              barsSinceAnchor,
              baseBarCount: baseLen,
              baseWidthBps,
              latestCloseVsStructure: latestCloseRelationToStructure(latestBar.closeMicros, baseLow, baseHigh),
              latestCloseVsVwap,
            },
          }
          const better =
            bestBase === null ||
            baseWidthBps < bestBase.baseWidthBps ||
            (baseWidthBps === bestBase.baseWidthBps &&
              (barsSinceAnchor < bestBase.age ||
                (barsSinceAnchor === bestBase.age &&
                  (rewardRiskBps > bestBase.rrBps ||
                    (rewardRiskBps === bestBase.rrBps &&
                      (firstBar.id < bestBase.firstBarId ||
                        (firstBar.id === bestBase.firstBarId && curBar.id < bestBase.lastBarId)))))))
          if (better) {
            bestBase = {
              candidate: cand,
              baseWidthBps,
              age: barsSinceAnchor,
              rrBps: rewardRiskBps,
              firstBarId: firstBar.id,
              lastBarId: curBar.id,
            }
          }
        }
      }
    }
    if (bestBase !== null) candidates.push(bestBase.candidate)

    // 3. RESISTANCE_REJECTION (SHORT): strict 3-bar swing high above short reference price, unbroken, unobstructed support target.
    if (allowShort) {
      type ResistanceScore = {
        readonly candidate: DeterministicStructuralCandidate
        readonly touches: number
        readonly age: number
        readonly rrBps: bigint
        readonly barId: string
        readonly targetBarId: string
      }
      let bestResistance: ResistanceScore | null = null

      for (let i = anchorMinIdx; i <= anchorMaxIdx; i++) {
        if (!isThreeBarSwingHigh(causalBars, i)) continue
        const anchor = causalBars[i]!
        if (anchor.highMicros <= shortRefMicros) continue
        scannedResistancePivots += 1

        const stopPriceMicros = quantizeInstrumentPriceMicros(input.symbol, anchor.highMicros + 1n, 'UP')
        if (stopPriceMicros <= anchor.highMicros || stopPriceMicros <= shortRefMicros) {
          skippedGeometryCount += 1
          continue
        }
        if (stopTouchedAfterIndex(causalBars, i, 'SHORT', stopPriceMicros)) {
          skippedTouchedStopCount += 1
          continue
        }

        const stopDistanceMicros = stopPriceMicros - shortRefMicros
        const touches = countPivotTouches(causalBars, anchor.highMicros, 'HIGH', policy.pivotTouchToleranceBps)
        const barsSinceAnchor = n - 1 - i

        const targetPool = swingLowIndices.length > 0 ? swingLowIndices : Array.from({ length: n - 1 }, (_, k) => k)
        for (const targetIdx of targetPool) {
          const supBar = causalBars[targetIdx]
          if (supBar === undefined || supBar.lowMicros >= shortRefMicros) continue
          const targetPriceMicros = quantizeInstrumentPriceMicros(input.symbol, supBar.lowMicros + 1n, 'UP')
          if (targetPriceMicros <= 0n || targetPriceMicros >= shortRefMicros) continue
          const targetDistanceMicros = shortRefMicros - targetPriceMicros
          if (!passesBracketGeometry(policy, shortRefMicros, stopDistanceMicros, targetDistanceMicros)) {
            skippedGeometryCount += 1
            continue
          }
          const obstruction = checkDeterministicTargetObstructionMicros(
            causalBars,
            'SHORT',
            shortRefMicros,
            targetPriceMicros,
            policy.expectedContiguousBarCount,
          )
          if (obstruction.status !== 'ABSENT') {
            skippedObstructedTargetCount += 1
            continue
          }

          const rewardRiskBps = (targetDistanceMicros * BPS_SCALE) / stopDistanceMicros
          const candidateId = yield* makeCandidateId({
            symbol: input.symbol,
            decisionTimeMs: input.decisionTimeMs,
            setup: 'RESISTANCE_REJECTION',
            anchorStartBarId: anchor.id,
            anchorEndBarId: anchor.id,
            targetBarId: supBar.id,
            stopPriceMicros: stopPriceMicros.toString(),
            targetPriceMicros: targetPriceMicros.toString(),
            referencePriceMicros: shortRefMicros.toString(),
          })
          const cand: DeterministicStructuralCandidate = {
            candidateId,
            symbol: input.symbol,
            setup: 'RESISTANCE_REJECTION',
            direction: 'SHORT',
            anchorStartIndex: i,
            anchorEndIndex: i,
            anchorStartBarId: anchor.id,
            anchorEndBarId: anchor.id,
            targetBarId: supBar.id,
            targetBasis: 'OBSERVED_SUPPORT',
            structureLowMicros: anchor.lowMicros,
            structureHighMicros: anchor.highMicros,
            referencePriceMicros: shortRefMicros,
            stopPriceMicros,
            targetPriceMicros,
            stopDistanceMicros,
            targetDistanceMicros,
            stopDistanceBps: (stopDistanceMicros * BPS_SCALE) / shortRefMicros,
            targetDistanceBps: (targetDistanceMicros * BPS_SCALE) / shortRefMicros,
            rewardRiskBps,
            facts: {
              isStrictThreeBarPivot: true,
              stopBeyondStructure: true,
              stopTouchedSinceStructure: false,
              deterministicTargetObstruction: 'ABSENT',
            },
            metrics: {
              pivotTouchCount: touches,
              barsSinceAnchor,
              baseBarCount: null,
              baseWidthBps: null,
              latestCloseVsStructure: latestCloseRelationToStructure(
                latestBar.closeMicros,
                anchor.lowMicros,
                anchor.highMicros,
              ),
              latestCloseVsVwap,
            },
          }
          const better =
            bestResistance === null ||
            touches > bestResistance.touches ||
            (touches === bestResistance.touches &&
              (barsSinceAnchor < bestResistance.age ||
                (barsSinceAnchor === bestResistance.age &&
                  (rewardRiskBps > bestResistance.rrBps ||
                    (rewardRiskBps === bestResistance.rrBps &&
                      (anchor.id < bestResistance.barId ||
                        (anchor.id === bestResistance.barId && supBar.id < bestResistance.targetBarId)))))))
          if (better) {
            bestResistance = {
              candidate: cand,
              touches,
              age: barsSinceAnchor,
              rrBps: rewardRiskBps,
              barId: anchor.id,
              targetBarId: supBar.id,
            }
          }
        }
      }
      if (bestResistance !== null) candidates.push(bestResistance.candidate)
    }

    return {
      symbol: input.symbol,
      decisionTimeMs: input.decisionTimeMs,
      causalBars,
      causalVwapSeriesMicros,
      atr14Micros,
      vwapMicros,
      candidates,
      diagnostics: {
        causalBarCount: n,
        excludedFutureBarCount,
        scannedSupportPivots,
        scannedResistancePivots,
        scannedBaseWindows,
        skippedTouchedStopCount,
        skippedObstructedTargetCount,
        skippedGeometryCount,
      },
    }
  })
