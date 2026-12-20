import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'

const BPS = 10_000n
const CENT_MICROS = 10_000n
const SEC_SELL_NUMERATOR = 206n
const SEC_SELL_DENOMINATOR = 10_000_000n * CENT_MICROS
const TAF_SELL_PER_SHARE_MICROS = 195n
const TAF_MAX_PER_ORDER_MICROS = 9_790_000n
const CAT_PER_SHARE_MICROS = 3n

export const JevReversalSleeveSchema = Schema.Literals([
  'OPENING_GAP_OVERSHOOT',
  'FAILED_BREAKOUT_SWEEP',
  'EOD_OVEREXTENSION',
])
export type JevReversalSleeve = typeof JevReversalSleeveSchema.Type

export const JevReversalSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevReversalSide = typeof JevReversalSideSchema.Type

export const JevReversalExitReasonSchema = Schema.Literals(['TIME', 'EOD', 'STOP'])
export type JevReversalExitReason = typeof JevReversalExitReasonSchema.Type

const RatioBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000))
const PositiveBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000))
const PositiveGrossBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(30_000))
const OptionalStopBpsSchema = Schema.NullOr(PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(2_000)))

export const OpeningGapOvershootPolicySchema = Schema.Struct({
  enabled: Schema.Boolean,
  pairsPerSide: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(8)),
  minValidSymbols: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(17)),
  entryMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(30)),
  exitMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(120)),
  maxGrossWeightBps: PositiveGrossBpsSchema,
  maxPerPositionWeightBps: PositiveBpsSchema,
  protectiveStopBps: OptionalStopBpsSchema,
}).check(
  Schema.makeFilter(
    (p) =>
      p.entryMinute < p.exitMinute || {
        path: ['exitMinute'],
        issue: 'opening gap exitMinute must exceed entryMinute',
      },
  ),
)
export type OpeningGapOvershootPolicy = typeof OpeningGapOvershootPolicySchema.Type

export const FailedBreakoutSweepPolicySchema = Schema.Struct({
  enabled: Schema.Boolean,
  lookbackMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(240)),
  minBarRangeBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_000)),
  minWickRatioBps: PositiveBpsSchema,
  minCrossSymbolBreadth: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(17)),
  holdMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(180)),
  lastSignalMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(380)),
  postExitCooldownMinutes: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(120)),
  maxGrossWeightBps: PositiveGrossBpsSchema,
  maxPerPositionWeightBps: PositiveBpsSchema,
  protectiveStopBps: OptionalStopBpsSchema,
}).check(
  Schema.makeFilter(
    (p) =>
      p.lookbackMinutes < p.lastSignalMinute || {
        path: ['lastSignalMinute'],
        issue: 'lastSignalMinute must exceed lookbackMinutes',
      },
  ),
)
export type FailedBreakoutSweepPolicy = typeof FailedBreakoutSweepPolicySchema.Type

export const EodOverextensionPolicySchema = Schema.Struct({
  enabled: Schema.Boolean,
  observationMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(240)),
  signalMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(375)),
  minSessionExitMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(389)),
  pairsPerSide: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(8)),
  minValidSymbols: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(17)),
  maxGrossWeightBps: PositiveGrossBpsSchema,
  maxPerPositionWeightBps: PositiveBpsSchema,
  protectiveStopBps: OptionalStopBpsSchema,
}).check(
  Schema.makeFilter(
    (p) =>
      p.observationMinute < p.signalMinute || {
        path: ['signalMinute'],
        issue: 'signalMinute must exceed observationMinute',
      },
  ),
)
export type EodOverextensionPolicy = typeof EodOverextensionPolicySchema.Type

export const JevReversalPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-reversal-policy.v1'),
  maxConcurrentPositions: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(17)),
  maxNetDirectionalWeightBps: PositiveBpsSchema,
  maxSameDirectionPerCluster: Schema.Literals([1, 2]),
  maxPrior5mVolumeParticipationBps: PositiveBpsSchema,
  slippageBpsPerSide: RatioBpsSchema,
  openingGap: OpeningGapOvershootPolicySchema,
  failedBreakoutSweep: FailedBreakoutSweepPolicySchema,
  eodOverextension: EodOverextensionPolicySchema,
})
export type JevReversalPolicy = typeof JevReversalPolicySchema.Type

export const decodeJevReversalPolicy = (input: unknown): Result.Result<JevReversalPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    JevReversalPolicySchema,
    strictParseOptions,
  )(input).pipe(Result.mapError((cause) => new JevContractError({ message: 'Invalid Jev reversal policy', cause })))

export const jevReversalPolicyHash = (input: unknown): Result.Result<string, JevContractError> =>
  decodeJevReversalPolicy(input).pipe(
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Unable to hash Jev reversal policy', cause })),
      ),
    ),
  )

/**
 * Primary preset bounded strictly by v52's portfolio risk envelope:
 * 4 slots, <=150% gross, 37.5% per position across all 3 sleeves, <=100% net, <=2/cluster.
 * Triggered strictly on completed lit IEX 1m bars and benchmarked on SIP 1m bars.
 */
export const v52StrictReversalPolicy: JevReversalPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-reversal-policy.v1',
  maxConcurrentPositions: 4,
  maxNetDirectionalWeightBps: 10_000,
  maxSameDirectionPerCluster: 2,
  maxPrior5mVolumeParticipationBps: 1_500,
  slippageBpsPerSide: 2,
  openingGap: Object.freeze({
    enabled: true,
    pairsPerSide: 2,
    minValidSymbols: 10,
    entryMinute: 2,
    exitMinute: 15,
    maxGrossWeightBps: 15_000,
    maxPerPositionWeightBps: 3_750,
    protectiveStopBps: null,
  }),
  failedBreakoutSweep: Object.freeze({
    enabled: true,
    lookbackMinutes: 60,
    minBarRangeBps: 20,
    minWickRatioBps: 3_500,
    minCrossSymbolBreadth: 2,
    holdMinutes: 30,
    lastSignalMinute: 308,
    postExitCooldownMinutes: 15,
    maxGrossWeightBps: 15_000,
    maxPerPositionWeightBps: 3_750,
    protectiveStopBps: null,
  }),
  eodOverextension: Object.freeze({
    enabled: true,
    observationMinute: 120,
    signalMinute: 339,
    minSessionExitMinute: 380,
    pairsPerSide: 2,
    minValidSymbols: 10,
    maxGrossWeightBps: 15_000,
    maxPerPositionWeightBps: 3_750,
    protectiveStopBps: null,
  }),
})

/**
 * Disclosed market-neutral gross expansion for balanced (~0% net) Sleeves A & C:
 * 200% gross / 50% per position on A & C (within v52's 50% single-name and 100% net caps),
 * while Sleeve B stays strictly at 150% gross / 37.5% per position.
 */
export const marketNeutral200ReversalPolicy: JevReversalPolicy = Object.freeze({
  ...v52StrictReversalPolicy,
  openingGap: Object.freeze({
    ...v52StrictReversalPolicy.openingGap,
    maxGrossWeightBps: 20_000,
    maxPerPositionWeightBps: 5_000,
  }),
  eodOverextension: Object.freeze({
    ...v52StrictReversalPolicy.eodOverextension,
    maxGrossWeightBps: 20_000,
    maxPerPositionWeightBps: 5_000,
  }),
})

/**
 * Market-neutral open/close reversal pair (Sleeves A + C only, zero midday directional exposure).
 */
export const marketNeutralOpenCloseReversalPolicy: JevReversalPolicy = Object.freeze({
  ...v52StrictReversalPolicy,
  failedBreakoutSweep: Object.freeze({
    ...v52StrictReversalPolicy.failedBreakoutSweep,
    enabled: false,
  }),
})

export const v52StrictReversalPolicyHash = Result.getOrThrow(jevReversalPolicyHash(v52StrictReversalPolicy))

export const JevReversalBarSchema = Schema.Struct({
  minute: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(389)),
  openMicros: PositiveMicrosSchema,
  highMicros: PositiveMicrosSchema,
  lowMicros: PositiveMicrosSchema,
  closeMicros: PositiveMicrosSchema,
  volume: UnsignedMicrosSchema,
}).check(
  Schema.makeFilter((bar) =>
    BigInt(bar.lowMicros) <= BigInt(bar.openMicros) &&
    BigInt(bar.lowMicros) <= BigInt(bar.closeMicros) &&
    BigInt(bar.highMicros) >= BigInt(bar.openMicros) &&
    BigInt(bar.highMicros) >= BigInt(bar.closeMicros)
      ? true
      : { path: ['highMicros'], issue: 'bar OHLC must satisfy low <= open,close <= high' },
  ),
)
export type JevReversalBar = typeof JevReversalBarSchema.Type

export interface JevReversalCandidate {
  readonly sleeve: JevReversalSleeve
  readonly symbol: string
  readonly side: JevReversalSide
  readonly signalMinute: number
  readonly entryMinute: number
  readonly maxExitMinute: number
  readonly scoreNumerator: bigint
  readonly scoreDenominator: bigint
}

export interface JevReversalTradeReceipt {
  readonly sleeve: JevReversalSleeve
  readonly symbol: string
  readonly side: JevReversalSide
  readonly signalMinute: number
  readonly openMinute: number
  readonly exitMinute: number
  readonly shares: string
  readonly entryPriceMicros: string
  readonly exitPriceMicros: string
  readonly stopPriceMicros: string | null
  readonly exitReason: JevReversalExitReason
  readonly grossPnlMicros: string
}

export interface JevReversalFeeBreakdown {
  readonly secMicros: bigint
  readonly tafMicros: bigint
  readonly catMicros: bigint
  readonly totalMicros: bigint
}

export interface JevReversalSessionInput {
  readonly date: string
  readonly openingEquityMicros: bigint
  readonly eodExitMinute: number
  readonly priorCloseBySymbolMicros: ReadonlyMap<string, bigint>
  readonly triggerBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, JevReversalBar>>
  readonly executionBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, JevReversalBar>>
  readonly policy?: JevReversalPolicy
  readonly extraDelayMinutes?: number
}

export const JevReversalSessionReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-reversal-session-receipt.v1'),
  date: IsoDateSchema,
  policyHash: Sha256Schema,
  openingEquityMicros: PositiveMicrosSchema,
  closingEquityMicros: Schema.String,
  grossPnlMicros: Schema.String,
  feeMicros: UnsignedMicrosSchema,
  netPnlMicros: Schema.String,
  secFeeMicros: UnsignedMicrosSchema,
  tafFeeMicros: UnsignedMicrosSchema,
  catFeeMicros: UnsignedMicrosSchema,
  tradeCount: NonNegativeIntegerSchema,
  receiptHash: Sha256Schema,
})
export type JevReversalSessionReceipt = typeof JevReversalSessionReceiptSchema.Type

export interface JevReversalSessionResult {
  readonly receipt: JevReversalSessionReceipt
  readonly trades: readonly JevReversalTradeReceipt[]
}

const ceilDiv = (numerator: bigint, denominator: bigint): bigint =>
  numerator <= 0n ? 0n : (numerator + denominator - 1n) / denominator

const compareRationalAsc = (aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): number => {
  const lhs = aNum * bDen
  const rhs = bNum * aDen
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0
}

const applyAdverseSlippage = (priceMicros: bigint, action: 'BUY' | 'SELL', slipBps: bigint): bigint =>
  action === 'BUY' ? ceilDiv(priceMicros * (BPS + slipBps), BPS) : (priceMicros * (BPS - slipBps)) / BPS

const computeStopPriceMicros = (entryMicros: bigint, side: JevReversalSide, stopBps: number): bigint => {
  const bps = BigInt(stopBps)
  return side === 'LONG' ? (entryMicros * (BPS - bps)) / BPS : ceilDiv(entryMicros * (BPS + bps), BPS)
}

export const calculateExactEquityFeesMicros = (input: {
  readonly date: string
  readonly sellNotionalMicros: bigint
  readonly sellOrderShares: readonly bigint[]
  readonly totalShares: bigint
}): JevReversalFeeBreakdown => {
  const { date, sellNotionalMicros, sellOrderShares, totalShares } = input
  const secMicros =
    sellNotionalMicros > 0n ? ceilDiv(sellNotionalMicros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR) * CENT_MICROS : 0n
  const isQ42026 = date >= '2026-10-01' && date < '2027-01-01'
  let tafMicros = 0n
  if (!isQ42026) {
    let tafRaw = 0n
    for (const shares of sellOrderShares) {
      if (shares <= 0n) continue
      const orderTaf = shares * TAF_SELL_PER_SHARE_MICROS
      tafRaw += orderTaf < TAF_MAX_PER_ORDER_MICROS ? orderTaf : TAF_MAX_PER_ORDER_MICROS
    }
    tafMicros = tafRaw > 0n ? ceilDiv(tafRaw, CENT_MICROS) * CENT_MICROS : 0n
  }
  const catMicros = totalShares > 0n ? ceilDiv(totalShares * CAT_PER_SHARE_MICROS, CENT_MICROS) * CENT_MICROS : 0n
  return {
    secMicros,
    tafMicros,
    catMicros,
    totalMicros: secMicros + tafMicros + catMicros,
  }
}

const pickBalancedPairs = (
  ranked: readonly {
    readonly symbol: string
    readonly num: bigint
    readonly den: bigint
  }[],
  pairsPerSide: number,
  maxPerCluster: number,
  sleeve: JevReversalSleeve,
  signalMinute: number,
  entryMinute: number,
  maxExitMinute: number,
): JevReversalCandidate[] => {
  const ascending = [...ranked].sort(
    (a, b) => compareRationalAsc(a.num, a.den, b.num, b.den) || a.symbol.localeCompare(b.symbol),
  )
  const descending = [...ranked].sort(
    (a, b) => compareRationalAsc(b.num, b.den, a.num, a.den) || a.symbol.localeCompare(b.symbol),
  )

  const longs: JevReversalCandidate[] = []
  const chosenSymbols = new Set<string>()
  const longClusterCounts = new Map<string, number>()
  for (const row of ascending) {
    const cluster = portfolioRiskClusterForSymbol(row.symbol) ?? row.symbol
    const used = longClusterCounts.get(cluster) ?? 0
    if (used >= maxPerCluster) continue
    longs.push({
      sleeve,
      symbol: row.symbol,
      side: 'LONG',
      signalMinute,
      entryMinute,
      maxExitMinute,
      scoreNumerator: row.num,
      scoreDenominator: row.den,
    })
    chosenSymbols.add(row.symbol)
    longClusterCounts.set(cluster, used + 1)
    if (longs.length >= pairsPerSide) break
  }

  const shorts: JevReversalCandidate[] = []
  const shortClusterCounts = new Map<string, number>()
  for (const row of descending) {
    if (chosenSymbols.has(row.symbol)) continue
    const cluster = portfolioRiskClusterForSymbol(row.symbol) ?? row.symbol
    const used = shortClusterCounts.get(cluster) ?? 0
    if (used >= maxPerCluster) continue
    shorts.push({
      sleeve,
      symbol: row.symbol,
      side: 'SHORT',
      signalMinute,
      entryMinute,
      maxExitMinute,
      scoreNumerator: row.num,
      scoreDenominator: row.den,
    })
    chosenSymbols.add(row.symbol)
    shortClusterCounts.set(cluster, used + 1)
    if (shorts.length >= pairsPerSide) break
  }

  if (longs.length < pairsPerSide || shorts.length < pairsPerSide) return []
  return [...longs, ...shorts]
}

export const selectOpeningGapOvershootCandidates = (input: {
  readonly priorCloseBySymbolMicros: ReadonlyMap<string, bigint>
  readonly triggerBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, JevReversalBar>>
  readonly eodExitMinute: number
  readonly policy: JevReversalPolicy
  readonly extraDelayMinutes?: number
}): readonly JevReversalCandidate[] => {
  const { priorCloseBySymbolMicros, triggerBarsBySymbol, eodExitMinute, policy } = input
  const extraDelay = input.extraDelayMinutes ?? 0
  const cfg = policy.openingGap
  if (!cfg.enabled) return []
  const entryMinute = cfg.entryMinute + extraDelay
  const maxExitMinute = cfg.exitMinute < eodExitMinute ? cfg.exitMinute : eodExitMinute
  if (entryMinute >= maxExitMinute) return []

  const ranked: { symbol: string; num: bigint; den: bigint }[] = []
  for (const [symbol, bars] of triggerBarsBySymbol) {
    const prevClose = priorCloseBySymbolMicros.get(symbol)
    const bar0 = bars.get(0)
    if (prevClose === undefined || prevClose <= 0n || bar0 === undefined) continue
    const open0 = BigInt(bar0.openMicros)
    ranked.push({ symbol, num: open0 - prevClose, den: prevClose })
  }
  if (ranked.length < cfg.minValidSymbols) return []
  return pickBalancedPairs(
    ranked,
    cfg.pairsPerSide,
    policy.maxSameDirectionPerCluster,
    'OPENING_GAP_OVERSHOOT',
    0,
    entryMinute,
    maxExitMinute,
  )
}

export const selectFailedBreakoutSweepCandidates = (input: {
  readonly signalMinute: number
  readonly triggerBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, JevReversalBar>>
  readonly eodExitMinute: number
  readonly policy: JevReversalPolicy
  readonly extraDelayMinutes?: number
}): readonly JevReversalCandidate[] => {
  const { signalMinute, triggerBarsBySymbol, eodExitMinute, policy } = input
  const extraDelay = input.extraDelayMinutes ?? 0
  const cfg = policy.failedBreakoutSweep
  if (!cfg.enabled) return []
  const lastAllowedSignal = Math.min(cfg.lastSignalMinute, eodExitMinute - cfg.holdMinutes - 1)
  if (signalMinute < cfg.lookbackMinutes || signalMinute > lastAllowedSignal) return []
  const entryMinute = signalMinute + 1 + extraDelay
  if (entryMinute >= eodExitMinute) return []

  interface SweepInfo {
    readonly symbol: string
    readonly side: JevReversalSide
    readonly open: bigint
    readonly range: bigint
    readonly wick: bigint
  }
  const rawLongSweeps: SweepInfo[] = []
  const rawShortSweeps: SweepInfo[] = []

  for (const [symbol, bars] of triggerBarsBySymbol) {
    const current = bars.get(signalMinute)
    if (current === undefined) continue
    let priorHigh: bigint | null = null
    let priorLow: bigint | null = null
    for (let k = signalMinute - cfg.lookbackMinutes; k < signalMinute; k += 1) {
      const prior = bars.get(k)
      if (prior === undefined) continue
      const h = BigInt(prior.highMicros)
      const l = BigInt(prior.lowMicros)
      if (priorHigh === null || h > priorHigh) priorHigh = h
      if (priorLow === null || l < priorLow) priorLow = l
    }
    if (priorHigh === null || priorLow === null) continue
    const open = BigInt(current.openMicros)
    const high = BigInt(current.highMicros)
    const low = BigInt(current.lowMicros)
    const close = BigInt(current.closeMicros)
    const range = high - low
    if (range <= 0n || open <= 0n) continue
    const bodyLow = open < close ? open : close
    const bodyHigh = open > close ? open : close

    if (low < priorLow && close > priorLow) {
      rawLongSweeps.push({ symbol, side: 'LONG', open, range, wick: bodyLow - low })
    }
    if (high > priorHigh && close < priorHigh) {
      rawShortSweeps.push({ symbol, side: 'SHORT', open, range, wick: high - bodyHigh })
    }
  }

  const maxExitMinute = Math.min(eodExitMinute, entryMinute + cfg.holdMinutes - 1)
  const minRangeBps = BigInt(cfg.minBarRangeBps)
  const minWickBps = BigInt(cfg.minWickRatioBps)
  const qualifiedBySymbol = new Map<string, SweepInfo[]>()

  const collect = (sweeps: readonly SweepInfo[]) => {
    if (sweeps.length < cfg.minCrossSymbolBreadth) return
    for (const sweep of sweeps) {
      if (sweep.range * BPS < sweep.open * minRangeBps) continue
      if (sweep.wick * BPS < sweep.range * minWickBps) continue
      const existing = qualifiedBySymbol.get(sweep.symbol)
      if (existing === undefined) {
        qualifiedBySymbol.set(sweep.symbol, [sweep])
      } else {
        existing.push(sweep)
      }
    }
  }

  collect(rawLongSweeps)
  collect(rawShortSweeps)

  const admitted: JevReversalCandidate[] = []
  for (const sweeps of qualifiedBySymbol.values()) {
    let chosen: SweepInfo | null = null
    if (sweeps.length === 1) {
      chosen = sweeps[0] ?? null
    } else if (sweeps.length === 2) {
      const first = sweeps[0]
      const second = sweeps[1]
      if (first !== undefined && second !== undefined && first.wick !== second.wick) {
        chosen = first.wick > second.wick ? first : second
      }
    }
    if (chosen === null) continue
    admitted.push({
      sleeve: 'FAILED_BREAKOUT_SWEEP',
      symbol: chosen.symbol,
      side: chosen.side,
      signalMinute,
      entryMinute,
      maxExitMinute,
      scoreNumerator: chosen.range,
      scoreDenominator: chosen.open,
    })
  }

  return admitted.sort(
    (a, b) =>
      compareRationalAsc(a.scoreNumerator, a.scoreDenominator, b.scoreNumerator, b.scoreDenominator) ||
      a.symbol.localeCompare(b.symbol),
  )
}

export const selectEodOverextensionCandidates = (input: {
  readonly triggerBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, JevReversalBar>>
  readonly eodExitMinute: number
  readonly policy: JevReversalPolicy
  readonly extraDelayMinutes?: number
}): readonly JevReversalCandidate[] => {
  const { triggerBarsBySymbol, eodExitMinute, policy } = input
  const extraDelay = input.extraDelayMinutes ?? 0
  const cfg = policy.eodOverextension
  if (!cfg.enabled || eodExitMinute < cfg.minSessionExitMinute) return []
  const entryMinute = cfg.signalMinute + 1 + extraDelay
  if (entryMinute >= eodExitMinute) return []

  const ranked: { symbol: string; num: bigint; den: bigint }[] = []
  for (const [symbol, bars] of triggerBarsBySymbol) {
    const bar0 = bars.get(0)
    const barObs = bars.get(cfg.observationMinute)
    if (bar0 === undefined || barObs === undefined) continue
    const open0 = BigInt(bar0.openMicros)
    const closeObs = BigInt(barObs.closeMicros)
    if (open0 <= 0n) continue
    ranked.push({ symbol, num: closeObs - open0, den: open0 })
  }
  if (ranked.length < cfg.minValidSymbols) return []
  return pickBalancedPairs(
    ranked,
    cfg.pairsPerSide,
    policy.maxSameDirectionPerCluster,
    'EOD_OVEREXTENSION',
    cfg.signalMinute,
    entryMinute,
    eodExitMinute,
  )
}

const prior5mAverageVolume = (bars: ReadonlyMap<number, JevReversalBar>, entryMinute: number): bigint => {
  const start = entryMinute >= 5 ? entryMinute - 5 : 0
  let sum = 0n
  let count = 0n
  for (let k = start; k < entryMinute; k += 1) {
    const bar = bars.get(k)
    if (bar === undefined) continue
    sum += BigInt(bar.volume)
    count += 1n
  }
  return count > 0n ? sum / count : 0n
}

interface OpenPosition {
  readonly sleeve: JevReversalSleeve
  readonly symbol: string
  readonly side: JevReversalSide
  readonly signalMinute: number
  readonly openMinute: number
  readonly maxExitMinute: number
  readonly shares: bigint
  readonly entryPriceMicros: bigint
  readonly stopPriceMicros: bigint | null
  readonly notionalMicros: bigint
}

const sleeveLimits = (
  policy: JevReversalPolicy,
  sleeve: JevReversalSleeve,
): { readonly grossBps: number; readonly posBps: number; readonly stopBps: number | null } => {
  switch (sleeve) {
    case 'OPENING_GAP_OVERSHOOT':
      return {
        grossBps: policy.openingGap.maxGrossWeightBps,
        posBps: policy.openingGap.maxPerPositionWeightBps,
        stopBps: policy.openingGap.protectiveStopBps,
      }
    case 'FAILED_BREAKOUT_SWEEP':
      return {
        grossBps: policy.failedBreakoutSweep.maxGrossWeightBps,
        posBps: policy.failedBreakoutSweep.maxPerPositionWeightBps,
        stopBps: policy.failedBreakoutSweep.protectiveStopBps,
      }
    case 'EOD_OVEREXTENSION':
      return {
        grossBps: policy.eodOverextension.maxGrossWeightBps,
        posBps: policy.eodOverextension.maxPerPositionWeightBps,
        stopBps: policy.eodOverextension.protectiveStopBps,
      }
  }
}

export const simulateJevReversalSession = (
  input: JevReversalSessionInput,
): Result.Result<JevReversalSessionResult, JevContractError> =>
  Result.gen(function* () {
    const policy = yield* decodeJevReversalPolicy(input.policy ?? v52StrictReversalPolicy)
    const policyHash = yield* jevReversalPolicyHash(policy)
    const date = yield* Schema.decodeUnknownResult(
      IsoDateSchema,
      strictParseOptions,
    )(input.date).pipe(Result.mapError((cause) => new JevContractError({ message: 'Invalid session date', cause })))
    if (input.openingEquityMicros <= 0n) {
      return yield* Result.fail(new JevContractError({ message: 'openingEquityMicros must be positive' }))
    }
    const extraDelay = input.extraDelayMinutes ?? 0
    if (!Number.isInteger(extraDelay) || extraDelay < 0) {
      return yield* Result.fail(new JevContractError({ message: 'extraDelayMinutes must be a non-negative integer' }))
    }
    const slipBps = BigInt(policy.slippageBpsPerSide)
    const eodExitMinute = input.eodExitMinute

    let equityMicros = input.openingEquityMicros
    let grossPnlMicros = 0n
    let sellNotionalMicros = 0n
    const sellOrderShares: bigint[] = []
    let totalShares = 0n
    const openPositions: OpenPosition[] = []
    const trades: JevReversalTradeReceipt[] = []
    const nextAvailableMinute = new Map<string, number>()
    const pendingEntriesByMinute = new Map<number, JevReversalCandidate[]>()

    const scheduleEntry = (candidate: JevReversalCandidate): void => {
      if (candidate.entryMinute >= eodExitMinute) return
      const existing = pendingEntriesByMinute.get(candidate.entryMinute)
      if (existing === undefined) {
        pendingEntriesByMinute.set(candidate.entryMinute, [candidate])
      } else {
        existing.push(candidate)
      }
    }

    const tryEnter = (candidate: JevReversalCandidate): void => {
      if (candidate.entryMinute >= eodExitMinute) return
      if (openPositions.length >= policy.maxConcurrentPositions) return
      if (openPositions.some((p) => p.symbol === candidate.symbol)) return
      const candidateCluster = portfolioRiskClusterForSymbol(candidate.symbol) ?? candidate.symbol
      const sameClusterCount = openPositions.filter(
        (p) => (portfolioRiskClusterForSymbol(p.symbol) ?? p.symbol) === candidateCluster && p.side === candidate.side,
      ).length
      if (sameClusterCount >= policy.maxSameDirectionPerCluster) return

      const execBars = input.executionBarsBySymbol.get(candidate.symbol)
      if (execBars === undefined) return
      const entryBar = execBars.get(candidate.entryMinute)
      if (entryBar === undefined) return
      // Size strictly from completed prior bars (no lookahead into the entry bar's closing volume).
      const prior5mAvg = prior5mAverageVolume(execBars, candidate.entryMinute)
      if (prior5mAvg <= 0n) return

      const entryAction = candidate.side === 'LONG' ? 'BUY' : 'SELL'
      const entryPriceMicros = applyAdverseSlippage(BigInt(entryBar.openMicros), entryAction, slipBps)
      if (entryPriceMicros <= 0n) return

      const { grossBps, posBps, stopBps } = sleeveLimits(policy, candidate.sleeve)
      let currentGross = 0n
      let currentNet = 0n
      for (const pos of openPositions) {
        currentGross += pos.notionalMicros
        currentNet += pos.side === 'LONG' ? pos.notionalMicros : -pos.notionalMicros
      }
      const remGross = (equityMicros * BigInt(grossBps)) / BPS - currentGross
      const remNet =
        (equityMicros * BigInt(policy.maxNetDirectionalWeightBps)) / BPS +
        (candidate.side === 'LONG' ? -currentNet : currentNet)
      if (remGross <= 0n || remNet <= 0n) return

      const posCap = (equityMicros * BigInt(posBps)) / BPS
      let maxNotional = posCap < remGross ? posCap : remGross
      if (remNet < maxNotional) maxNotional = remNet

      const sharesByNotional = maxNotional / entryPriceMicros
      const sharesByPrior5m = (prior5mAvg * BigInt(policy.maxPrior5mVolumeParticipationBps)) / BPS
      const shares = sharesByNotional < sharesByPrior5m ? sharesByNotional : sharesByPrior5m
      if (shares < 1n) return

      const notionalMicros = shares * entryPriceMicros
      const stopPriceMicros =
        stopBps === null ? null : computeStopPriceMicros(entryPriceMicros, candidate.side, stopBps)
      totalShares += shares
      if (candidate.side === 'SHORT') {
        sellNotionalMicros += notionalMicros
        sellOrderShares.push(shares)
      }
      openPositions.push({
        sleeve: candidate.sleeve,
        symbol: candidate.symbol,
        side: candidate.side,
        signalMinute: candidate.signalMinute,
        openMinute: candidate.entryMinute,
        maxExitMinute: candidate.maxExitMinute < eodExitMinute ? candidate.maxExitMinute : eodExitMinute,
        shares,
        entryPriceMicros,
        stopPriceMicros,
        notionalMicros,
      })
    }

    for (let minute = 0; minute <= eodExitMinute; minute += 1) {
      // 1. Admit scheduled entries at bar `minute` open using strictly prior-bar equity and book state.
      const scheduled = pendingEntriesByMinute.get(minute)
      if (scheduled !== undefined) {
        pendingEntriesByMinute.delete(minute)
        for (const candidate of scheduled) {
          if (
            candidate.sleeve === 'FAILED_BREAKOUT_SWEEP' &&
            candidate.signalMinute < (nextAvailableMinute.get(candidate.symbol) ?? 0)
          ) {
            continue
          }
          tryEnter(candidate)
        }
      }

      // 2. Evaluate exits strictly for positions already open at or before bar `minute`.
      const remaining: OpenPosition[] = []
      for (const pos of openPositions) {
        if (minute < pos.openMinute) {
          remaining.push(pos)
          continue
        }
        const bar = input.executionBarsBySymbol.get(pos.symbol)?.get(minute)
        if (bar === undefined) {
          remaining.push(pos)
          continue
        }
        const openMicros = BigInt(bar.openMicros)
        const highMicros = BigInt(bar.highMicros)
        const lowMicros = BigInt(bar.lowMicros)
        const closeMicros = BigInt(bar.closeMicros)
        let exitPriceMicros: bigint | null = null
        let exitReason: JevReversalExitReason | null = null

        if (pos.side === 'LONG') {
          if (pos.stopPriceMicros !== null && openMicros <= pos.stopPriceMicros) {
            exitPriceMicros = applyAdverseSlippage(openMicros, 'SELL', slipBps)
            exitReason = 'STOP'
          } else if (pos.stopPriceMicros !== null && lowMicros <= pos.stopPriceMicros) {
            exitPriceMicros = applyAdverseSlippage(pos.stopPriceMicros, 'SELL', slipBps)
            exitReason = 'STOP'
          } else if (minute >= eodExitMinute) {
            exitPriceMicros = applyAdverseSlippage(closeMicros, 'SELL', slipBps)
            exitReason = 'EOD'
          } else if (minute >= pos.maxExitMinute) {
            exitPriceMicros = applyAdverseSlippage(closeMicros, 'SELL', slipBps)
            exitReason = 'TIME'
          }
        } else {
          if (pos.stopPriceMicros !== null && openMicros >= pos.stopPriceMicros) {
            exitPriceMicros = applyAdverseSlippage(openMicros, 'BUY', slipBps)
            exitReason = 'STOP'
          } else if (pos.stopPriceMicros !== null && highMicros >= pos.stopPriceMicros) {
            exitPriceMicros = applyAdverseSlippage(pos.stopPriceMicros, 'BUY', slipBps)
            exitReason = 'STOP'
          } else if (minute >= eodExitMinute) {
            exitPriceMicros = applyAdverseSlippage(closeMicros, 'BUY', slipBps)
            exitReason = 'EOD'
          } else if (minute >= pos.maxExitMinute) {
            exitPriceMicros = applyAdverseSlippage(closeMicros, 'BUY', slipBps)
            exitReason = 'TIME'
          }
        }

        if (exitPriceMicros !== null && exitReason !== null) {
          const pnlMicros =
            pos.side === 'LONG'
              ? (exitPriceMicros - pos.entryPriceMicros) * pos.shares
              : (pos.entryPriceMicros - exitPriceMicros) * pos.shares
          grossPnlMicros += pnlMicros
          equityMicros += pnlMicros
          totalShares += pos.shares
          if (pos.side === 'LONG') {
            sellNotionalMicros += exitPriceMicros * pos.shares
            sellOrderShares.push(pos.shares)
          }
          const cooldownUntil = minute + policy.failedBreakoutSweep.postExitCooldownMinutes
          const prevCooldown = nextAvailableMinute.get(pos.symbol) ?? 0
          nextAvailableMinute.set(pos.symbol, cooldownUntil > prevCooldown ? cooldownUntil : prevCooldown)
          trades.push({
            sleeve: pos.sleeve,
            symbol: pos.symbol,
            side: pos.side,
            signalMinute: pos.signalMinute,
            openMinute: pos.openMinute,
            exitMinute: minute,
            shares: pos.shares.toString(),
            entryPriceMicros: pos.entryPriceMicros.toString(),
            exitPriceMicros: exitPriceMicros.toString(),
            stopPriceMicros: pos.stopPriceMicros === null ? null : pos.stopPriceMicros.toString(),
            exitReason,
            grossPnlMicros: pnlMicros.toString(),
          })
        } else {
          remaining.push(pos)
        }
      }
      openPositions.length = 0
      openPositions.push(...remaining)

      // 3. Evaluate causal signals completed at bar `minute` and schedule future open fills.
      if (minute === 0) {
        const openingCandidates = selectOpeningGapOvershootCandidates({
          priorCloseBySymbolMicros: input.priorCloseBySymbolMicros,
          triggerBarsBySymbol: input.triggerBarsBySymbol,
          eodExitMinute,
          policy,
          extraDelayMinutes: extraDelay,
        })
        for (const candidate of openingCandidates) scheduleEntry(candidate)
      }

      const sweepCandidates = selectFailedBreakoutSweepCandidates({
        signalMinute: minute,
        triggerBarsBySymbol: input.triggerBarsBySymbol,
        eodExitMinute,
        policy,
        extraDelayMinutes: extraDelay,
      })
      for (const candidate of sweepCandidates) {
        if (minute < (nextAvailableMinute.get(candidate.symbol) ?? 0)) continue
        scheduleEntry(candidate)
      }

      if (minute === policy.eodOverextension.signalMinute) {
        const eodCandidates = selectEodOverextensionCandidates({
          triggerBarsBySymbol: input.triggerBarsBySymbol,
          eodExitMinute,
          policy,
          extraDelayMinutes: extraDelay,
        })
        for (const candidate of eodCandidates) scheduleEntry(candidate)
      }
    }

    if (openPositions.length > 0) {
      const symbols = openPositions.map((p) => p.symbol).join(', ')
      return yield* Result.fail(
        new JevContractError({ message: `Session ${date} ended with unclosed positions: ${symbols}` }),
      )
    }

    const fees = calculateExactEquityFeesMicros({
      date,
      sellNotionalMicros,
      sellOrderShares,
      totalShares,
    })
    const netPnlMicros = grossPnlMicros - fees.totalMicros
    const closingEquityMicros = input.openingEquityMicros + netPnlMicros

    const material = {
      schemaVersion: 'bayn.jev-reversal-session-receipt.v1' as const,
      date,
      policyHash,
      openingEquityMicros: input.openingEquityMicros.toString(),
      closingEquityMicros: closingEquityMicros.toString(),
      grossPnlMicros: grossPnlMicros.toString(),
      feeMicros: fees.totalMicros.toString(),
      netPnlMicros: netPnlMicros.toString(),
      secFeeMicros: fees.secMicros.toString(),
      tafFeeMicros: fees.tafMicros.toString(),
      catFeeMicros: fees.catMicros.toString(),
      tradeCount: trades.length,
    }
    const receiptHash = yield* canonicalHashV1Result({ ...material, trades }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash reversal session receipt', cause })),
    )

    return {
      receipt: { ...material, receiptHash },
      trades,
    }
  })
