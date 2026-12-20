import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  StrictNonEmptyStringSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'

const BPS = 10_000n
const MICROS_PER_DOLLAR = 1_000_000n

// Regulatory fee constants expressed in integer micros via BigInt rational arithmetic:
// - CAT: $0.0000265/share each side => 53 micros/share round-trip
// - TAF: $0.000166/share sell, capped at $8.30 (8_300_000 micros)
// - SEC: $0.0000278 * sell_notional => ceil(sell_notional_micros * 278 / 10_000_000) micros
const CAT_ROUND_TRIP_MICROS_PER_SHARE = 53n
const TAF_PER_SHARE_MICROS = 166n
const TAF_MAX_MICROS = 8_300_000n
const SEC_NUM = 278n
const SEC_DEN = 10_000_000n

export const CapitalRecyclingSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type CapitalRecyclingSide = typeof CapitalRecyclingSideSchema.Type

export const CapitalRecyclingDirectionModeSchema = Schema.Literals(['FOLLOW_MOVE', 'FADE_MOVE'])
export type CapitalRecyclingDirectionMode = typeof CapitalRecyclingDirectionModeSchema.Type

const isStrictlyAscendingIntegers = (entries: readonly number[]): boolean => {
  if (entries.length === 0) return false
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1]
    const current = entries[index]
    if (previous === undefined || current === undefined || current <= previous) return false
  }
  return true
}

const PositiveBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000))
const PositiveGrossBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(40_000))

export const CapitalRecyclingWaveSpecSchema = Schema.Struct({
  id: StrictNonEmptyStringSchema,
  directionMode: CapitalRecyclingDirectionModeSchema,
  entryMinutes: Schema.Array(PositiveIntegerSchema).check(
    Schema.makeFilter(isStrictlyAscendingIntegers, {
      expected: 'non-empty strictly ascending positive entry minutes',
    }),
  ),
  holdMinutes: Schema.NullOr(PositiveIntegerSchema),
  minimumAbsMoveBps: NonNegativeIntegerSchema,
  minMinutesBeforeFlat: NonNegativeIntegerSchema,
})
export type CapitalRecyclingWaveSpec = typeof CapitalRecyclingWaveSpecSchema.Type

export const CapitalRecyclingRiskEnvelopeSchema = Schema.Struct({
  maxConcurrentSymbols: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(14)),
  maxSameDirectionPerCluster: Schema.Literals([1, 2]),
  maxGrossWeightBps: PositiveGrossBpsSchema,
  maxNetDirectionalWeightBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(30_000)),
  maxPerSymbolWeightBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(15_000)),
  maxGrossNotionalMicros: Schema.optionalKey(PositiveMicrosSchema),
  maxNetDirectionalNotionalMicros: Schema.optionalKey(PositiveMicrosSchema),
  maxPerSymbolNotionalMicros: Schema.optionalKey(PositiveMicrosSchema),
  volStopMultiplierBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(50_000)),
  minStopBps: PositiveBpsSchema,
  maxStopBps: PositiveBpsSchema,
  participationCapBps: PositiveBpsSchema,
  hardHaltDrawdownBps: PositiveBpsSchema,
}).check(
  Schema.makeFilter((envelope) => [
    ...(envelope.maxPerSymbolWeightBps <= envelope.maxGrossWeightBps
      ? []
      : [{ path: ['maxPerSymbolWeightBps'], issue: 'per-symbol weight cap cannot exceed gross weight cap' }]),
    ...(envelope.maxNetDirectionalWeightBps <= envelope.maxGrossWeightBps
      ? []
      : [{ path: ['maxNetDirectionalWeightBps'], issue: 'net directional weight cap cannot exceed gross weight cap' }]),
    ...(envelope.minStopBps <= envelope.maxStopBps
      ? []
      : [{ path: ['minStopBps'], issue: 'minStopBps cannot exceed maxStopBps' }]),
  ]),
)
export type CapitalRecyclingRiskEnvelope = typeof CapitalRecyclingRiskEnvelopeSchema.Type

export const PositionReplacementPolicySchema = Schema.Struct({
  enabled: Schema.Boolean,
  minIncumbentAgeMinutes: NonNegativeIntegerSchema,
  requireIncumbentUnderwater: Schema.Boolean,
  maxIncumbentUnrealizedBps: Schema.Int,
  minimumEdgeMarginBps: NonNegativeIntegerSchema,
})
export type PositionReplacementPolicy = typeof PositionReplacementPolicySchema.Type

export const JevCapitalRecyclingPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-capital-recycling-policy.v1'),
  waves: Schema.Array(CapitalRecyclingWaveSpecSchema).check(
    Schema.makeFilter((waves) => waves.length > 0 && new Set(waves.map(({ id }) => id)).size === waves.length, {
      expected: 'non-empty waves with unique ids',
    }),
  ),
  riskEnvelope: CapitalRecyclingRiskEnvelopeSchema,
  replacement: PositionReplacementPolicySchema,
})
export type JevCapitalRecyclingPolicy = typeof JevCapitalRecyclingPolicySchema.Type

export const decodeJevCapitalRecyclingPolicy = (
  input: unknown,
): Result.Result<JevCapitalRecyclingPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    JevCapitalRecyclingPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Invalid capital recycling policy', cause })),
  )

export const capitalRecyclingPolicyHash = (input: unknown): Result.Result<string, JevContractError> =>
  decodeJevCapitalRecyclingPolicy(input).pipe(
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Unable to hash capital recycling policy', cause })),
      ),
    ),
  )

// 14 single stocks in v52CandidateSymbols (excluding ETFs QQQ, SMH, IWM to match the verified wave universe).
export const v52RecyclingStockSymbols = Object.freeze([
  'AAPL',
  'AMD',
  'AMZN',
  'AVGO',
  'COHR',
  'GOOGL',
  'INTC',
  'META',
  'MRVL',
  'MSFT',
  'MU',
  'NFLX',
  'NVDA',
  'TSLA',
] as const)

const v52RecyclingStockSymbolSet: ReadonlySet<string> = new Set(v52RecyclingStockSymbols)

export const defaultPositionReplacementPolicy: PositionReplacementPolicy = Object.freeze({
  enabled: true,
  minIncumbentAgeMinutes: 5,
  requireIncumbentUnderwater: true,
  maxIncumbentUnrealizedBps: 0,
  minimumEdgeMarginBps: 15,
})

const disabledPositionReplacementPolicy: PositionReplacementPolicy = Object.freeze({
  enabled: false,
  minIncumbentAgeMinutes: 5,
  requireIncumbentUnderwater: true,
  maxIncumbentUnrealizedBps: 0,
  minimumEdgeMarginBps: 15,
})

const morningDriftWave: CapitalRecyclingWaveSpec = Object.freeze({
  id: 'W1_MORNING_DRIFT',
  directionMode: 'FOLLOW_MOVE' as const,
  entryMinutes: Object.freeze([15, 20, 25]),
  holdMinutes: 120,
  minimumAbsMoveBps: 50,
  minMinutesBeforeFlat: 15,
})

const powerHourUnwindWave: CapitalRecyclingWaveSpec = Object.freeze({
  id: 'W2_POWER_HOUR_UNWIND',
  directionMode: 'FADE_MOVE' as const,
  entryMinutes: Object.freeze([315, 330]),
  holdMinutes: null,
  minimumAbsMoveBps: 80,
  minMinutesBeforeFlat: 15,
})

const v52RecyclingRiskEnvelope: CapitalRecyclingRiskEnvelope = Object.freeze({
  maxConcurrentSymbols: 4,
  maxSameDirectionPerCluster: 2,
  maxGrossWeightBps: 15_000,
  maxNetDirectionalWeightBps: 10_000,
  maxPerSymbolWeightBps: 5_000,
  volStopMultiplierBps: 10_000,
  minStopBps: 150,
  maxStopBps: 500,
  participationCapBps: 2_500,
  hardHaltDrawdownBps: 400,
})

// Bound to bayn.execution-risk-policy.v6 absolute dollar limits: $180k gross, $100k net, $117k per-symbol.
const riskV6RecyclingRiskEnvelope: CapitalRecyclingRiskEnvelope = Object.freeze({
  maxConcurrentSymbols: 4,
  maxSameDirectionPerCluster: 2,
  maxGrossWeightBps: 19_000,
  maxNetDirectionalWeightBps: 10_500,
  maxPerSymbolWeightBps: 6_000,
  maxGrossNotionalMicros: '180000000000',
  maxNetDirectionalNotionalMicros: '100000000000',
  maxPerSymbolNotionalMicros: '117000000000',
  volStopMultiplierBps: 10_000,
  minStopBps: 150,
  maxStopBps: 500,
  participationCapBps: 2_500,
  hardHaltDrawdownBps: 400,
})

export const v52MorningControlRecyclingPolicy: JevCapitalRecyclingPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-capital-recycling-policy.v1',
  waves: Object.freeze([morningDriftWave]),
  riskEnvelope: v52RecyclingRiskEnvelope,
  replacement: disabledPositionReplacementPolicy,
})

export const v52TwoWaveCapitalRecyclingPolicy: JevCapitalRecyclingPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-capital-recycling-policy.v1',
  waves: Object.freeze([morningDriftWave, powerHourUnwindWave]),
  riskEnvelope: v52RecyclingRiskEnvelope,
  replacement: disabledPositionReplacementPolicy,
})

export const riskV6TwoWaveCapitalRecyclingPolicy: JevCapitalRecyclingPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-capital-recycling-policy.v1',
  waves: Object.freeze([morningDriftWave, powerHourUnwindWave]),
  riskEnvelope: riskV6RecyclingRiskEnvelope,
  replacement: disabledPositionReplacementPolicy,
})

const ceilDiv = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) throw new RangeError('Denominator must be positive')
  if (numerator <= 0n) return 0n
  return (numerator + denominator - 1n) / denominator
}

const minBigInt = (left: bigint, right: bigint): bigint => (left < right ? left : right)
const maxBigInt = (left: bigint, right: bigint): bigint => (left > right ? left : right)
const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)

/**
 * Compute exact round-trip regulatory fees in micros:
 * - CAT both sides ($0.0000265/sh each side = 53 micros/sh round-trip)
 * - TAF sell ($0.000166/sh, capped at $8.30)
 * - SEC sell ($0.0000278 * sell notional; sell leg is exit for LONG, entry for SHORT)
 */
export const computeRoundTripRegulatoryFeesMicros = (shares: bigint, sellPriceMicros: bigint): bigint => {
  if (shares <= 0n || sellPriceMicros <= 0n) return 0n
  const cat = shares * CAT_ROUND_TRIP_MICROS_PER_SHARE
  const taf = minBigInt(TAF_MAX_MICROS, shares * TAF_PER_SHARE_MICROS)
  const sellNotionalMicros = shares * sellPriceMicros
  const sec = ceilDiv(sellNotionalMicros * SEC_NUM, SEC_DEN)
  return cat + taf + sec
}

/**
 * Derive a strictly causal volatility-calibrated stop distance in integer bps from the prior completed
 * session's range (`(high - low) / close`), scaled by `volStopMultiplierBps` and clamped to `[minStopBps, maxStopBps]`.
 */
export const computeCausalVolCalibratedStopBps = (
  prevDayHighMicros: bigint,
  prevDayLowMicros: bigint,
  prevDayCloseMicros: bigint,
  envelope: Pick<CapitalRecyclingRiskEnvelope, 'volStopMultiplierBps' | 'minStopBps' | 'maxStopBps'>,
): number => {
  if (prevDayCloseMicros <= 0n || prevDayHighMicros < prevDayLowMicros || prevDayLowMicros <= 0n) {
    throw new RangeError(
      'Invalid prior-session range: require prevDayCloseMicros > 0 and prevDayHighMicros >= prevDayLowMicros > 0',
    )
  }
  const rawRangeBps = ((prevDayHighMicros - prevDayLowMicros) * BPS) / prevDayCloseMicros
  const scaledBps = (rawRangeBps * BigInt(envelope.volStopMultiplierBps)) / BPS
  const clamped = minBigInt(BigInt(envelope.maxStopBps), maxBigInt(BigInt(envelope.minStopBps), scaledBps))
  return Number(clamped)
}

/** Quantized adverse protective stop price in micros. */
export const computeProtectiveStopPriceMicros = (
  side: CapitalRecyclingSide,
  entryPriceMicros: bigint,
  stopBps: number,
): bigint => {
  if (entryPriceMicros <= 0n || !Number.isInteger(stopBps) || stopBps <= 0 || stopBps >= 10_000) {
    throw new RangeError('Invalid entry price or stop bps')
  }
  const distance = (entryPriceMicros * BigInt(stopBps)) / BPS
  const raw = side === 'LONG' ? entryPriceMicros - distance : entryPriceMicros + distance
  return raw > 0n ? raw : 1n
}

export interface ReplacementIncumbent {
  readonly symbol: string
  readonly entryMinute: number
  readonly unrealizedReturnBps: number
  readonly remainingRewardBps: number
}

export interface ReplacementCandidate {
  readonly symbol: string
  readonly expectedRewardBps: number
}

export type ReplacementEvaluation =
  | {
      readonly shouldReplace: false
      readonly evictSymbol: null
      readonly reason:
        | 'REPLACEMENT_DISABLED'
        | 'SYMBOL_ALREADY_OPEN'
        | 'NO_ELIGIBLE_INCUMBENT'
        | 'INSUFFICIENT_EDGE_MARGIN'
      readonly netEdgeMarginBps: number
    }
  | {
      readonly shouldReplace: true
      readonly evictSymbol: string
      readonly reason: 'UPGRADE_ADMITTED'
      readonly netEdgeMarginBps: number
    }

/**
 * Evaluate opportunity-cost position replacement against current incumbents.
 * Evicts the worst eligible incumbent (aged >= minIncumbentAgeMinutes, unrealized <= maxIncumbentUnrealizedBps,
 * and underwater if required) only when the incoming candidate clears `minimumEdgeMarginBps` above the
 * incumbent's remaining reward.
 */
export const evaluatePositionReplacement = (
  policy: PositionReplacementPolicy,
  incumbents: readonly ReplacementIncumbent[],
  candidate: ReplacementCandidate,
  currentMinute: number,
): ReplacementEvaluation => {
  if (!policy.enabled) {
    return { shouldReplace: false, evictSymbol: null, reason: 'REPLACEMENT_DISABLED', netEdgeMarginBps: 0 }
  }
  if (incumbents.some((item) => item.symbol === candidate.symbol)) {
    return { shouldReplace: false, evictSymbol: null, reason: 'SYMBOL_ALREADY_OPEN', netEdgeMarginBps: 0 }
  }
  const eligible = incumbents.filter((item) => {
    if (currentMinute - item.entryMinute < policy.minIncumbentAgeMinutes) return false
    if (policy.requireIncumbentUnderwater && item.unrealizedReturnBps > 0) return false
    return item.unrealizedReturnBps <= policy.maxIncumbentUnrealizedBps
  })
  if (eligible.length === 0) {
    return { shouldReplace: false, evictSymbol: null, reason: 'NO_ELIGIBLE_INCUMBENT', netEdgeMarginBps: 0 }
  }
  // Pick the incumbent with the lowest unrealized return (tie-break by symbol ascending for determinism).
  const sorted = eligible.toSorted((left, right) => {
    if (left.unrealizedReturnBps !== right.unrealizedReturnBps) {
      return left.unrealizedReturnBps - right.unrealizedReturnBps
    }
    return left.symbol.localeCompare(right.symbol)
  })
  const worst = sorted[0]
  if (worst === undefined) {
    return { shouldReplace: false, evictSymbol: null, reason: 'NO_ELIGIBLE_INCUMBENT', netEdgeMarginBps: 0 }
  }
  const incumbentRemaining = Math.max(0, worst.remainingRewardBps)
  const netEdgeMarginBps = candidate.expectedRewardBps - incumbentRemaining
  if (netEdgeMarginBps < policy.minimumEdgeMarginBps) {
    return {
      shouldReplace: false,
      evictSymbol: null,
      reason: 'INSUFFICIENT_EDGE_MARGIN',
      netEdgeMarginBps,
    }
  }
  return {
    shouldReplace: true,
    evictSymbol: worst.symbol,
    reason: 'UPGRADE_ADMITTED',
    netEdgeMarginBps,
  }
}

export interface MinuteBarMicros {
  readonly openMicros: bigint
  readonly highMicros: bigint
  readonly lowMicros: bigint
  readonly closeMicros: bigint
  readonly volumeShares: bigint
}

export interface SymbolSessionInput {
  readonly symbol: string
  readonly prevDayCloseMicros: bigint
  readonly prevDayHighMicros: bigint
  readonly prevDayLowMicros: bigint
  readonly iexBars: ReadonlyMap<number, MinuteBarMicros>
  readonly executionBars: ReadonlyMap<number, MinuteBarMicros>
}

export interface RecyclingSessionInput {
  readonly sessionDate: string
  readonly sessionLengthMinutes: number
  readonly openingEquityMicros: bigint
  readonly symbols: readonly SymbolSessionInput[]
}

export interface RecyclingExecutionParams {
  readonly slippageBpsPerSide: number
  readonly delayBars?: number
  readonly missingScheduledExitPolicy?: 'FAIL_CLOSED' | 'CARRY_TO_NEXT_BAR'
}

export interface RecyclingSimulatedTrade {
  readonly sessionDate: string
  readonly waveId: string
  readonly symbol: string
  readonly side: CapitalRecyclingSide
  readonly entryMinute: number
  readonly exitMinute: number
  readonly shares: bigint
  readonly entryPriceMicros: bigint
  readonly exitPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly entryNotionalMicros: bigint
  readonly exitNotionalMicros: bigint
  readonly feesMicros: bigint
  readonly netPnlMicros: bigint
  readonly exitReason: 'STOP_GAP' | 'STOP_INTRABAR' | 'TIME' | 'EOD'
}

export interface RecyclingSessionResult {
  readonly sessionDate: string
  readonly flatMinute: number
  readonly halted: boolean
  readonly trades: readonly RecyclingSimulatedTrade[]
  readonly skippedWaves: readonly string[]
  readonly peakGrossNotionalMicros: bigint
  readonly totalTurnoverMicros: bigint
  readonly realizedNetPnlMicros: bigint
  readonly waveNetPnlMicros: Readonly<Record<string, bigint>>
}

interface OpenPosition {
  readonly waveId: string
  readonly symbol: string
  readonly side: CapitalRecyclingSide
  readonly cluster: string
  readonly entryMinute: number
  readonly endMinute: number
  readonly entryPriceMicros: bigint
  lastMarkMicros: bigint
  readonly stopPriceMicros: bigint
  readonly shares: bigint
  readonly entryNotionalMicros: bigint
}

const applyAdverseSlippage = (
  priceMicros: bigint,
  side: CapitalRecyclingSide,
  isEntry: boolean,
  slipBps: number,
): bigint => {
  if (slipBps === 0) return priceMicros
  const paysUp = (side === 'LONG' && isEntry) || (side === 'SHORT' && !isEntry)
  const factor = paysUp ? BPS + BigInt(slipBps) : BPS - BigInt(slipBps)
  const adjusted = paysUp ? ceilDiv(priceMicros * factor, BPS) : (priceMicros * factor) / BPS
  return adjusted > 0n ? adjusted : 1n
}

const causalIexCloseAt = (
  iexBars: ReadonlyMap<number, MinuteBarMicros>,
  signalMinute: number,
  cache: Map<number, bigint>,
): bigint | undefined => {
  const cached = cache.get(signalMinute)
  if (cached !== undefined) return cached
  let last: bigint | undefined
  for (let minute = 0; minute <= signalMinute; minute += 1) {
    const bar = iexBars.get(minute)
    if (bar !== undefined && bar.closeMicros > 0n) {
      last = bar.closeMicros
    }
    if (last !== undefined) {
      cache.set(minute, last)
    }
  }
  return last
}

/**
 * Strictly causal exact-BigInt 1-minute simulator for multi-wave intraday capital recycling.
 * Enforces:
 * - Signal from completed IEX bar `<= m_sig` only (causal forward-fill for missing IEX bars)
 * - Next-bar open fill at `m_sig + 1 + delayBars` with adverse slippage
 * - Prior-bar-only volume participation cap (`max(iex[m_sig].vol, exec[m_sig].vol)`)
 * - Weight caps AND optional absolute dollar ceilings (e.g. `bayn.execution-risk-policy.v6` `$180k` gross)
 * - Gap stops at adverse open; intrabar stops strictly before time/EOD exits
 * - Early-close half-day flattening (`flatMinute = sessionLengthMinutes - 5`) and wave skipping
 * - Daily drawdown halt preventing subsequent wave deployment
 */
export const simulateMultiWaveCapitalRecyclingSession = (
  policy: JevCapitalRecyclingPolicy,
  session: RecyclingSessionInput,
  execParams: RecyclingExecutionParams,
): RecyclingSessionResult => {
  const { riskEnvelope } = policy
  const delayBars = execParams.delayBars ?? 0
  const slipBps = execParams.slippageBpsPerSide
  const missingScheduledExitPolicy = execParams.missingScheduledExitPolicy ?? 'FAIL_CLOSED'
  if (
    !Number.isInteger(slipBps) ||
    slipBps < 0 ||
    !Number.isInteger(delayBars) ||
    delayBars < 0 ||
    (missingScheduledExitPolicy !== 'FAIL_CLOSED' && missingScheduledExitPolicy !== 'CARRY_TO_NEXT_BAR')
  ) {
    throw new RangeError('Invalid slippage, delay, or missing-exit policy parameters')
  }
  const flatMinute = Math.max(0, session.sessionLengthMinutes - 5)
  const symbolByName = new Map<string, SymbolSessionInput>()
  const iexCloseCaches = new Map<string, Map<number, bigint>>()
  for (const symInput of session.symbols) {
    if (!v52RecyclingStockSymbolSet.has(symInput.symbol)) continue
    if (
      symInput.prevDayCloseMicros > 0n &&
      (symInput.prevDayLowMicros <= 0n || symInput.prevDayHighMicros < symInput.prevDayLowMicros)
    ) {
      throw new RangeError(
        `Invalid prior-session range for ${symInput.symbol}: require prevDayHighMicros >= prevDayLowMicros > 0`,
      )
    }
    symbolByName.set(symInput.symbol, symInput)
    iexCloseCaches.set(symInput.symbol, new Map())
  }

  const trades: RecyclingSimulatedTrade[] = []
  const skippedWaves: string[] = []
  const wavePnl = new Map<string, bigint>()
  const allocatedSharesBySymbolMinute = new Map<string, bigint>()
  let openPositions: OpenPosition[] = []
  let realizedNetPnlMicros = 0n
  let peakEquityMicros = session.openingEquityMicros
  let peakGrossNotionalMicros = 0n
  let totalTurnoverMicros = 0n
  let halted = false

  const closePosition = (
    position: OpenPosition,
    exitMinute: number,
    rawExitPriceMicros: bigint,
    reason: RecyclingSimulatedTrade['exitReason'],
  ): void => {
    const exitPriceMicros = applyAdverseSlippage(rawExitPriceMicros, position.side, false, slipBps)
    const dir = position.side === 'LONG' ? 1n : -1n
    const grossPnlMicros = dir * (exitPriceMicros - position.entryPriceMicros) * position.shares
    const sellPriceMicros = position.side === 'LONG' ? exitPriceMicros : position.entryPriceMicros
    const feesMicros = computeRoundTripRegulatoryFeesMicros(position.shares, sellPriceMicros)
    const netPnlMicros = grossPnlMicros - feesMicros
    const exitNotionalMicros = position.shares * exitPriceMicros
    realizedNetPnlMicros += netPnlMicros
    totalTurnoverMicros += exitNotionalMicros
    wavePnl.set(position.waveId, (wavePnl.get(position.waveId) ?? 0n) + netPnlMicros)
    trades.push({
      sessionDate: session.sessionDate,
      waveId: position.waveId,
      symbol: position.symbol,
      side: position.side,
      entryMinute: position.entryMinute,
      exitMinute,
      shares: position.shares,
      entryPriceMicros: position.entryPriceMicros,
      exitPriceMicros,
      stopPriceMicros: position.stopPriceMicros,
      entryNotionalMicros: position.entryNotionalMicros,
      exitNotionalMicros,
      feesMicros,
      netPnlMicros,
      exitReason: reason,
    })
  }

  const capWithAbsolute = (weightCap: bigint, absCapMicros: string | undefined): bigint =>
    absCapMicros === undefined ? weightCap : minBigInt(weightCap, BigInt(absCapMicros))

  const openTranche = (
    wave: CapitalRecyclingWaveSpec,
    signalMinute: number,
    endMinuteTarget: number,
    trancheIndex: number,
    trancheCount: number,
  ): void => {
    const entryMinute = signalMinute + 1 + delayBars
    if (halted || signalMinute >= flatMinute - wave.minMinutesBeforeFlat || entryMinute >= flatMinute - 5) {
      if (trancheIndex === 0) skippedWaves.push(wave.id)
      return
    }
    const candidates: Array<{ absMoveBps: bigint; side: CapitalRecyclingSide; symbol: string }> = []
    for (const symInput of session.symbols) {
      if (!v52RecyclingStockSymbolSet.has(symInput.symbol)) continue
      if (symInput.prevDayCloseMicros <= 0n) continue
      const cache = iexCloseCaches.get(symInput.symbol)
      if (cache === undefined) continue
      const closeMicros = causalIexCloseAt(symInput.iexBars, signalMinute, cache)
      if (closeMicros === undefined) continue
      const signedMoveBps = ((closeMicros - symInput.prevDayCloseMicros) * BPS) / symInput.prevDayCloseMicros
      const absMoveBps = absBigInt(signedMoveBps)
      if (absMoveBps < BigInt(wave.minimumAbsMoveBps)) continue
      const moveUp = signedMoveBps > 0n
      const side: CapitalRecyclingSide =
        wave.directionMode === 'FOLLOW_MOVE' ? (moveUp ? 'LONG' : 'SHORT') : moveUp ? 'SHORT' : 'LONG'
      candidates.push({ absMoveBps, side, symbol: symInput.symbol })
    }
    candidates.sort((left, right) => {
      if (left.absMoveBps !== right.absMoveBps) return right.absMoveBps > left.absMoveBps ? 1 : -1
      return left.symbol.localeCompare(right.symbol)
    })

    let tranchePicks = 0
    const clusterCounts = new Map<string, number>()
    const countedSymbols = new Set<string>()
    for (const position of openPositions) {
      if (countedSymbols.has(position.symbol)) continue
      countedSymbols.add(position.symbol)
      const key = `${position.cluster}:${position.side}`
      clusterCounts.set(key, (clusterCounts.get(key) ?? 0) + 1)
    }

    for (const candidate of candidates) {
      if (tranchePicks >= riskEnvelope.maxConcurrentSymbols) break
      const cluster = portfolioRiskClusterForSymbol(candidate.symbol)
      if (cluster === undefined) continue
      const openSymbols = new Set(openPositions.map((position) => position.symbol))
      if (!openSymbols.has(candidate.symbol) && openSymbols.size >= riskEnvelope.maxConcurrentSymbols) continue
      if (openPositions.some((position) => position.symbol === candidate.symbol && position.side !== candidate.side)) {
        continue
      }
      const clusterKey = `${cluster}:${candidate.side}`
      if (
        !openSymbols.has(candidate.symbol) &&
        (clusterCounts.get(clusterKey) ?? 0) >= riskEnvelope.maxSameDirectionPerCluster
      ) {
        continue
      }
      const symInput = symbolByName.get(candidate.symbol)
      if (symInput === undefined) continue
      const entryBar = symInput.executionBars.get(entryMinute)
      if (entryBar === undefined || entryBar.openMicros <= 0n || entryBar.volumeShares <= 0n) continue
      const entryPriceMicros = applyAdverseSlippage(entryBar.openMicros, candidate.side, true, slipBps)

      const currentEquity = session.openingEquityMicros + realizedNetPnlMicros
      if (currentEquity <= 0n) break
      const currentGross = openPositions.reduce((acc, pos) => acc + pos.entryNotionalMicros, 0n)
      const currentNet = openPositions.reduce(
        (acc, pos) => acc + (pos.side === 'LONG' ? pos.entryNotionalMicros : -pos.entryNotionalMicros),
        0n,
      )
      const currentSym = openPositions
        .filter((pos) => pos.symbol === candidate.symbol)
        .reduce((acc, pos) => acc + pos.entryNotionalMicros, 0n)

      const grossCap = capWithAbsolute(
        (currentEquity * BigInt(riskEnvelope.maxGrossWeightBps)) / BPS,
        riskEnvelope.maxGrossNotionalMicros,
      )
      const netCap = capWithAbsolute(
        (currentEquity * BigInt(riskEnvelope.maxNetDirectionalWeightBps)) / BPS,
        riskEnvelope.maxNetDirectionalNotionalMicros,
      )
      const symCap = capWithAbsolute(
        (currentEquity * BigInt(riskEnvelope.maxPerSymbolWeightBps)) / BPS,
        riskEnvelope.maxPerSymbolNotionalMicros,
      )
      const remGross = maxBigInt(0n, grossCap - currentGross)
      const directionalExposure = candidate.side === 'LONG' ? currentNet : -currentNet
      const remNet = maxBigInt(0n, netCap - directionalExposure)
      const remSym = maxBigInt(0n, symCap - currentSym)
      const slotTarget = grossCap / (BigInt(riskEnvelope.maxConcurrentSymbols) * BigInt(trancheCount))
      const wantNotional = minBigInt(minBigInt(slotTarget, remSym), minBigInt(remGross, remNet))
      if (wantNotional < entryPriceMicros) continue

      // Strictly causal prior-bar volume participation cap (reads signalMinute, shared across simultaneous waves).
      const priorExecVol = symInput.executionBars.get(signalMinute)?.volumeShares ?? 0n
      const priorIexVol = symInput.iexBars.get(signalMinute)?.volumeShares ?? 0n
      const priorVol = maxBigInt(priorExecVol, priorIexVol)
      const allocKey = `${candidate.symbol}:${entryMinute}`
      const alreadyAllocated = allocatedSharesBySymbolMinute.get(allocKey) ?? 0n
      const maxSharesByVol = maxBigInt(
        0n,
        (priorVol * BigInt(riskEnvelope.participationCapBps)) / BPS - alreadyAllocated,
      )
      const shares = minBigInt(wantNotional / entryPriceMicros, maxSharesByVol)
      if (shares <= 0n) continue

      const entryNotionalMicros = shares * entryPriceMicros
      const stopBps = computeCausalVolCalibratedStopBps(
        symInput.prevDayHighMicros,
        symInput.prevDayLowMicros,
        symInput.prevDayCloseMicros,
        riskEnvelope,
      )
      const stopPriceMicros = computeProtectiveStopPriceMicros(candidate.side, entryPriceMicros, stopBps)
      openPositions.push({
        waveId: wave.id,
        symbol: candidate.symbol,
        side: candidate.side,
        cluster,
        entryMinute,
        endMinute: endMinuteTarget < flatMinute ? endMinuteTarget : flatMinute,
        entryPriceMicros,
        lastMarkMicros: entryPriceMicros,
        stopPriceMicros,
        shares,
        entryNotionalMicros,
      })
      allocatedSharesBySymbolMinute.set(allocKey, alreadyAllocated + shares)
      if (!openSymbols.has(candidate.symbol)) {
        clusterCounts.set(clusterKey, (clusterCounts.get(clusterKey) ?? 0) + 1)
      }
      tranchePicks += 1
      totalTurnoverMicros += entryNotionalMicros
    }
  }

  for (let minute = 0; minute <= flatMinute; minute += 1) {
    // Record live filled gross exposure at bar open before intrabar exits (excludes pending future entries).
    let liveGross = 0n
    for (const position of openPositions) {
      if (position.entryMinute <= minute) liveGross += position.entryNotionalMicros
    }
    if (liveGross > peakGrossNotionalMicros) peakGrossNotionalMicros = liveGross

    const stillOpen: OpenPosition[] = []
    for (const position of openPositions) {
      if (position.entryMinute > minute) {
        stillOpen.push(position)
        continue
      }
      const symInput = symbolByName.get(position.symbol)
      const bar = symInput?.executionBars.get(minute)
      if (bar === undefined || bar.openMicros <= 0n) {
        if (minute === position.endMinute && minute < flatMinute && missingScheduledExitPolicy === 'FAIL_CLOSED') {
          throw new RangeError(
            `Missing scheduled exit bar for ${position.symbol} at minute ${minute} on ${session.sessionDate}`,
          )
        }
        stillOpen.push(position)
        continue
      }
      let closed = false
      if (position.side === 'LONG') {
        if (bar.openMicros <= position.stopPriceMicros) {
          closePosition(position, minute, bar.openMicros, 'STOP_GAP')
          closed = true
        } else if (bar.lowMicros <= position.stopPriceMicros) {
          closePosition(position, minute, position.stopPriceMicros, 'STOP_INTRABAR')
          closed = true
        }
      } else {
        if (bar.openMicros >= position.stopPriceMicros) {
          closePosition(position, minute, bar.openMicros, 'STOP_GAP')
          closed = true
        } else if (bar.highMicros >= position.stopPriceMicros) {
          closePosition(position, minute, position.stopPriceMicros, 'STOP_INTRABAR')
          closed = true
        }
      }
      if (!closed && minute >= position.endMinute) {
        const exitRaw = bar.closeMicros > 0n ? bar.closeMicros : bar.openMicros
        closePosition(position, minute, exitRaw, minute >= flatMinute ? 'EOD' : 'TIME')
        closed = true
      }
      if (!closed) stillOpen.push(position)
    }
    openPositions = stillOpen

    // Mark-to-market drawdown halt check after bar close (exclude pending future-entry positions; preserve last mark).
    let unrealized = 0n
    for (const position of openPositions) {
      if (position.entryMinute > minute) continue
      const bar = symbolByName.get(position.symbol)?.executionBars.get(minute)
      if (bar !== undefined && bar.closeMicros > 0n) {
        position.lastMarkMicros = bar.closeMicros
      }
      const dir = position.side === 'LONG' ? 1n : -1n
      unrealized += dir * (position.lastMarkMicros - position.entryPriceMicros) * position.shares
    }
    const equityMark = session.openingEquityMicros + realizedNetPnlMicros + unrealized
    if (equityMark > peakEquityMicros) peakEquityMicros = equityMark
    if (!halted && peakEquityMicros > 0n) {
      const drawdownScaled = (peakEquityMicros - equityMark) * BPS
      if (drawdownScaled >= peakEquityMicros * BigInt(riskEnvelope.hardHaltDrawdownBps)) {
        halted = true
        // Cancel any pending delayed entries that have not filled yet and reverse their booked turnover.
        const kept: OpenPosition[] = []
        for (const position of openPositions) {
          if (position.entryMinute > minute) {
            totalTurnoverMicros -= position.entryNotionalMicros
          } else {
            kept.push(position)
          }
        }
        openPositions = kept
      }
    }
    if (halted || minute >= flatMinute - 5) continue

    for (const wave of policy.waves) {
      const trancheIndex = wave.entryMinutes.indexOf(minute + 1)
      if (trancheIndex !== -1) {
        const endMinuteTarget = wave.holdMinutes === null ? flatMinute : minute + 1 + wave.holdMinutes
        openTranche(wave, minute, endMinuteTarget, trancheIndex, wave.entryMinutes.length)
      }
    }
  }

  // Record skipped waves whose first entryMinute fell past flatMinute - 5.
  for (const wave of policy.waves) {
    const firstEntry = wave.entryMinutes[0]
    if (firstEntry !== undefined && firstEntry - 1 >= flatMinute - 5 && !skippedWaves.includes(wave.id)) {
      skippedWaves.push(wave.id)
    }
  }

  // Fail closed if any still-open position lacks a valid liquidation bar at flatMinute (never fabricate entry-price fills).
  for (const position of openPositions) {
    const symInput = symbolByName.get(position.symbol)
    const flatBar = symInput?.executionBars.get(flatMinute)
    if (flatBar === undefined || flatBar.closeMicros <= 0n) {
      throw new RangeError(
        `Missing liquidation close bar for ${position.symbol} at flatMinute=${flatMinute} on ${session.sessionDate}`,
      )
    }
    closePosition(position, flatMinute, flatBar.closeMicros, 'EOD')
  }

  const waveNetPnlMicros: Record<string, bigint> = {}
  for (const [waveId, pnl] of wavePnl.entries()) {
    waveNetPnlMicros[waveId] = pnl
  }
  return {
    sessionDate: session.sessionDate,
    flatMinute,
    halted,
    trades,
    skippedWaves,
    peakGrossNotionalMicros,
    totalTurnoverMicros,
    realizedNetPnlMicros,
    waveNetPnlMicros,
  }
}

export const microsToUsd = (micros: bigint): number => Number(micros) / Number(MICROS_PER_DOLLAR)
