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
const FEE_SCHEDULE_MIN_DATE = '2026-07-01'
const FEE_SCHEDULE_MAX_DATE_EXCLUSIVE = '2029-01-01'
const Q4_2026_START = '2026-10-01'
const Q4_2026_END_EXCLUSIVE = '2027-01-01'

export const JevPairedTwapSleeveSchema = Schema.Literals(['MORNING_GAP_CONTINUATION', 'FINAL_HOUR_REVERSION'])
export type JevPairedTwapSleeve = typeof JevPairedTwapSleeveSchema.Type

export const JevPairedTwapSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevPairedTwapSide = typeof JevPairedTwapSideSchema.Type

export const JevPairedTwapDirectionSchema = Schema.Literals(['CONTINUATION', 'REVERSION'])
export type JevPairedTwapDirection = typeof JevPairedTwapDirectionSchema.Type

export const JevPairedTwapExitReasonSchema = Schema.Literals(['TWAP_EXIT', 'PAIR_STOP', 'LEG_STOP', 'SESSION_HALT'])
export type JevPairedTwapExitReason = typeof JevPairedTwapExitReasonSchema.Type

const RatioBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000))
const PositiveBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000))
const PositiveGrossBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(20_000))

export const PairedTwapSleevePolicySchema = Schema.Struct({
  enabled: Schema.Boolean,
  direction: JevPairedTwapDirectionSchema,
  signalMinute: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(380)),
  entryStartMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(385)),
  exitEndMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(389)),
  skipHalfDay: Schema.Boolean,
}).check(
  Schema.makeFilter((p) => {
    if (p.signalMinute >= p.entryStartMinute) {
      return { path: ['signalMinute'], issue: 'signalMinute must precede entryStartMinute' }
    }
    if (p.entryStartMinute >= p.exitEndMinute) {
      return { path: ['exitEndMinute'], issue: 'exitEndMinute must exceed entryStartMinute' }
    }
    return true
  }),
)
export type PairedTwapSleevePolicy = typeof PairedTwapSleevePolicySchema.Type

export const JevPairedTwapPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-paired-twap-policy.v1'),
  maxGrossWeightBps: PositiveGrossBpsSchema,
  maxPerPositionWeightBps: PositiveBpsSchema,
  maxAbsoluteGrossMicros: PositiveMicrosSchema,
  maxAbsoluteSingleMicros: PositiveMicrosSchema,
  pairsPerSide: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(8)),
  maxSameDirectionPerCluster: Schema.Literals([1, 2]),
  sliceCount: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10)),
  prior5mVolCapBps: PositiveBpsSchema,
  slippageBpsPerSide: RatioBpsSchema,
  stopSlippageBps: RatioBpsSchema,
  pairStopBps: PositiveBpsSchema,
  catastrophicLegStopBps: PositiveBpsSchema,
  sessionDrawdownHaltBps: PositiveBpsSchema,
  morningSleeve: PairedTwapSleevePolicySchema,
  afternoonSleeve: PairedTwapSleevePolicySchema,
}).check(
  Schema.makeFilter((p) => {
    if (p.maxPerPositionWeightBps > p.maxGrossWeightBps) {
      return { path: ['maxPerPositionWeightBps'], issue: 'per-position weight cannot exceed gross weight cap' }
    }
    if (p.morningSleeve.exitEndMinute >= p.afternoonSleeve.entryStartMinute) {
      return { path: ['afternoonSleeve'], issue: 'afternoon sleeve must not overlap morning sleeve' }
    }
    return true
  }),
)
export type JevPairedTwapPolicy = typeof JevPairedTwapPolicySchema.Type

export const v53PairedTwapPolicy: JevPairedTwapPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-paired-twap-policy.v1',
  maxGrossWeightBps: 18_000,
  maxPerPositionWeightBps: 8_000,
  maxAbsoluteGrossMicros: '180000000000',
  maxAbsoluteSingleMicros: '117000000000',
  pairsPerSide: 2,
  maxSameDirectionPerCluster: 2,
  sliceCount: 3,
  prior5mVolCapBps: 1_000,
  slippageBpsPerSide: 2,
  stopSlippageBps: 5,
  pairStopBps: 250,
  catastrophicLegStopBps: 500,
  sessionDrawdownHaltBps: 300,
  morningSleeve: Object.freeze({
    enabled: true,
    direction: 'CONTINUATION',
    signalMinute: 11,
    entryStartMinute: 12,
    exitEndMinute: 120,
    skipHalfDay: false,
  }),
  afternoonSleeve: Object.freeze({
    enabled: true,
    direction: 'REVERSION',
    signalMinute: 334,
    entryStartMinute: 335,
    exitEndMinute: 385,
    skipHalfDay: true,
  }),
})

export const cashCollateralPairedTwapPolicy: JevPairedTwapPolicy = Object.freeze({
  ...v53PairedTwapPolicy,
  maxGrossWeightBps: 13_333,
})

const decodePolicy = Schema.decodeUnknownResult(JevPairedTwapPolicySchema, strictParseOptions)

export const pairedTwapPolicyHash = (input: unknown = v53PairedTwapPolicy): Result.Result<string, JevContractError> =>
  decodePolicy(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Invalid paired-TWAP policy', cause })),
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Unable to hash paired-TWAP policy', cause })),
      ),
    ),
  )

export const PairedTwapBarSchema = Schema.Struct({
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
export type PairedTwapBar = typeof PairedTwapBarSchema.Type

export interface PairedTwapSessionInput {
  readonly date: string
  readonly openingEquityMicros: bigint
  readonly sessionLengthMinutes: number
  readonly symbols: readonly string[]
  readonly priorCloseBySymbolMicros: ReadonlyMap<string, bigint>
  readonly triggerBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, PairedTwapBar>>
  readonly executionBarsBySymbol: ReadonlyMap<string, ReadonlyMap<number, PairedTwapBar>>
  readonly policy?: JevPairedTwapPolicy
  readonly extraDelayMinutes?: number
  readonly intrabarPairStress?: boolean
}

export interface PairedTwapTradeReceipt {
  readonly sleeve: JevPairedTwapSleeve
  readonly pairIndex: number
  readonly symbol: string
  readonly side: JevPairedTwapSide
  readonly entryMinute: number
  readonly exitMinute: number
  readonly shares: string
  readonly entryPriceMicros: string
  readonly exitPriceMicros: string
  readonly exitReason: JevPairedTwapExitReason
  readonly grossPnlMicros: string
  readonly sliceCount: number
}

export const PairedTwapSessionReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-paired-twap-session-receipt.v1'),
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
  maxGrossMicros: UnsignedMicrosSchema,
  maxNetMicros: UnsignedMicrosSchema,
  maxSymMicros: UnsignedMicrosSchema,
  pairStops: NonNegativeIntegerSchema,
  legStops: NonNegativeIntegerSchema,
  halts: NonNegativeIntegerSchema,
  tradeCount: NonNegativeIntegerSchema,
  receiptHash: Sha256Schema,
})
export type PairedTwapSessionReceipt = typeof PairedTwapSessionReceiptSchema.Type

export interface PairedTwapSessionResult {
  readonly receipt: PairedTwapSessionReceipt
  readonly trades: readonly PairedTwapTradeReceipt[]
}

const ceilDiv = (numerator: bigint, denominator: bigint): bigint =>
  numerator <= 0n ? 0n : (numerator + denominator - 1n) / denominator

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)

const applyAdverseSlippage = (priceMicros: bigint, action: 'BUY' | 'SELL', slipBps: bigint): bigint =>
  slipBps === 0n
    ? priceMicros
    : action === 'BUY'
      ? ceilDiv(priceMicros * (BPS + slipBps), BPS)
      : (priceMicros * (BPS - slipBps)) / BPS

export const calculatePairedTwapFeesMicros = (params: {
  readonly date: string
  readonly sellNotionalMicros: bigint
  readonly sellOrderShares: readonly bigint[]
  readonly totalShares: bigint
}): Result.Result<
  { readonly secMicros: bigint; readonly tafMicros: bigint; readonly catMicros: bigint; readonly totalMicros: bigint },
  JevContractError
> => {
  if (params.date < FEE_SCHEDULE_MIN_DATE || params.date >= FEE_SCHEDULE_MAX_DATE_EXCLUSIVE) {
    return Result.fail(
      new JevContractError({
        message: `Unsupported equity fee schedule date ${params.date}; supported range is [${FEE_SCHEDULE_MIN_DATE}, ${FEE_SCHEDULE_MAX_DATE_EXCLUSIVE})`,
      }),
    )
  }
  const secMicros = ceilDiv(params.sellNotionalMicros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR) * CENT_MICROS
  const isZeroTafQ4 = params.date >= Q4_2026_START && params.date < Q4_2026_END_EXCLUSIVE
  const tafMicros = isZeroTafQ4
    ? 0n
    : ceilDiv(
        params.sellOrderShares.reduce((acc, sh) => {
          const raw = sh * TAF_SELL_PER_SHARE_MICROS
          return acc + (raw < TAF_MAX_PER_ORDER_MICROS ? raw : TAF_MAX_PER_ORDER_MICROS)
        }, 0n),
        CENT_MICROS,
      ) * CENT_MICROS
  const catMicros = ceilDiv(params.totalShares * CAT_PER_SHARE_MICROS, CENT_MICROS) * CENT_MICROS
  return Result.succeed({ secMicros, tafMicros, catMicros, totalMicros: secMicros + tafMicros + catMicros })
}

interface ScoredSymbol {
  readonly numerator: bigint
  readonly denominator: bigint
  readonly symbol: string
}

const sortScored = (items: readonly ScoredSymbol[], descending: boolean): ScoredSymbol[] =>
  [...items].sort((a, b) => {
    const lhs = a.numerator * b.denominator
    const rhs = b.numerator * a.denominator
    if (lhs !== rhs) {
      return descending ? (lhs > rhs ? -1 : 1) : lhs < rhs ? -1 : 1
    }
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0
  })

const pickWithClusterCap = (
  pool: readonly ScoredSymbol[],
  forbidden: ReadonlySet<string>,
  count: number,
  maxSameDirectionPerCluster: number,
): string[] => {
  const out: string[] = []
  const clusterCounts = new Map<string, number>()
  for (const item of pool) {
    if (forbidden.has(item.symbol)) continue
    const cluster = portfolioRiskClusterForSymbol(item.symbol) ?? 'OTHER'
    const current = clusterCounts.get(cluster) ?? 0
    if (current >= maxSameDirectionPerCluster) continue
    out.push(item.symbol)
    clusterCounts.set(cluster, current + 1)
    if (out.length === count) break
  }
  return out
}

interface PairState {
  readonly sleeve: JevPairedTwapSleeve
  readonly pairIndex: number
  readonly longSymbol: string
  readonly shortSymbol: string
  entryMinute: number | null
  totalLongShares: bigint
  totalShortShares: bigint
  totalLongCostMicros: bigint
  totalShortProceedsMicros: bigint
  remLongShares: bigint
  remShortShares: bigint
  remLongCostMicros: bigint
  remShortProceedsMicros: bigint
  cumLongExitProceedsMicros: bigint
  cumShortExitCostMicros: bigint
  cumLongExitShares: bigint
  cumShortExitShares: bigint
  entrySlices: number
  stopped: boolean
  pendingExit: Exclude<JevPairedTwapExitReason, 'TWAP_EXIT'> | null
  lastExitReason: JevPairedTwapExitReason
  done: boolean
}

export const simulatePairedTwapSession = (
  input: PairedTwapSessionInput,
): Result.Result<PairedTwapSessionResult, JevContractError> =>
  Result.gen(function* () {
    const date = yield* Schema.decodeUnknownResult(
      IsoDateSchema,
      strictParseOptions,
    )(input.date).pipe(Result.mapError((cause) => new JevContractError({ message: 'Invalid session date', cause })))
    if (date < FEE_SCHEDULE_MIN_DATE || date >= FEE_SCHEDULE_MAX_DATE_EXCLUSIVE) {
      return yield* Result.fail(
        new JevContractError({
          message: `Unsupported equity fee schedule date ${date}; supported range is [${FEE_SCHEDULE_MIN_DATE}, ${FEE_SCHEDULE_MAX_DATE_EXCLUSIVE})`,
        }),
      )
    }
    if (input.openingEquityMicros <= 0n) {
      return yield* Result.fail(new JevContractError({ message: 'openingEquityMicros must be positive' }))
    }
    if (!Number.isInteger(input.sessionLengthMinutes) || input.sessionLengthMinutes <= 0) {
      return yield* Result.fail(new JevContractError({ message: 'sessionLengthMinutes must be a positive integer' }))
    }
    const extraDelay = input.extraDelayMinutes ?? 0
    if (!Number.isInteger(extraDelay) || extraDelay < 0) {
      return yield* Result.fail(new JevContractError({ message: 'extraDelayMinutes must be a non-negative integer' }))
    }
    const policy = yield* decodePolicy(input.policy ?? v53PairedTwapPolicy).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid paired-TWAP policy', cause })),
    )
    const policyHash = yield* canonicalHashV1Result(policy).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash paired-TWAP policy', cause })),
    )

    const maxAbsGrossMicros = BigInt(policy.maxAbsoluteGrossMicros)
    const maxAbsSingleMicros = BigInt(policy.maxAbsoluteSingleMicros)
    const slipBps = BigInt(policy.slippageBpsPerSide)
    const stopSlipBps = BigInt(policy.stopSlippageBps)
    const pairStopBps = BigInt(policy.pairStopBps)
    const legStopBps = BigInt(policy.catastrophicLegStopBps)
    const haltBps = BigInt(policy.sessionDrawdownHaltBps)
    const volCapBps = BigInt(policy.prior5mVolCapBps)
    const sliceCountBig = BigInt(policy.sliceCount)
    const intrabarPairStress = input.intrabarPairStress ?? false
    const sortedSymbols = [...new Set(input.symbols)].sort()

    let realizedGrossMicros = 0n
    let peakEqMicros = input.openingEquityMicros
    let halted = false
    let sellNotionalMicros = 0n
    const sellOrderShares: bigint[] = []
    let totalShares = 0n
    let maxGrossMicros = 0n
    let maxNetMicros = 0n
    let maxSymMicros = 0n
    let pairStops = 0
    let legStops = 0
    let halts = 0
    const trades: PairedTwapTradeReceipt[] = []

    const sleeves: ReadonlyArray<{ readonly name: JevPairedTwapSleeve; readonly cfg: PairedTwapSleevePolicy }> = [
      { name: 'MORNING_GAP_CONTINUATION', cfg: policy.morningSleeve },
      { name: 'FINAL_HOUR_REVERSION', cfg: policy.afternoonSleeve },
    ]

    for (const { name: sleeveName, cfg } of sleeves) {
      if (!cfg.enabled || halted) continue
      if (cfg.skipHalfDay && input.sessionLengthMinutes < 390) continue
      if (input.priorCloseBySymbolMicros.size === 0) continue

      const em0 = cfg.entryStartMinute + extraDelay
      const effXm = Math.min(cfg.exitEndMinute, input.sessionLengthMinutes - 5)
      if (em0 + policy.sliceCount - 1 >= effXm) continue

      const scored: ScoredSymbol[] = []
      for (const symbol of sortedSymbols) {
        const pc = input.priorCloseBySymbolMicros.get(symbol)
        const sigBar = input.triggerBarsBySymbol.get(symbol)?.get(cfg.signalMinute)
        if (pc === undefined || pc <= 0n || sigBar === undefined) continue
        const execMap = input.executionBarsBySymbol.get(symbol)
        let pvSum = 0n
        let pvCount = 0
        for (let m = Math.max(0, cfg.signalMinute - 4); m <= cfg.signalMinute; m += 1) {
          const bar = execMap?.get(m)
          if (bar !== undefined) {
            pvSum += BigInt(bar.volume)
            pvCount += 1
          }
        }
        if (pvCount === 0 || pvSum <= 0n) continue
        scored.push({
          numerator: BigInt(sigBar.closeMicros) - pc,
          denominator: pc,
          symbol,
        })
      }

      if (scored.length < 2 * policy.pairsPerSide) continue

      const continuation = cfg.direction === 'CONTINUATION'
      const longPool = sortScored(scored, continuation)
      const shortPool = sortScored(scored, !continuation)
      const longs = pickWithClusterCap(longPool, new Set(), policy.pairsPerSide, policy.maxSameDirectionPerCluster)
      const shorts = pickWithClusterCap(
        shortPool,
        new Set(longs),
        policy.pairsPerSide,
        policy.maxSameDirectionPerCluster,
      )
      const nPairs = Math.min(longs.length, shorts.length)
      if (nPairs === 0) continue

      // Non-compounding intraday base equity: min(opening, opening + realized).
      const baseEqMicros = minBigInt(input.openingEquityMicros, input.openingEquityMicros + realizedGrossMicros)
      if (baseEqMicros <= 0n) continue

      const grossCapMicros = minBigInt(maxAbsGrossMicros, (baseEqMicros * BigInt(policy.maxGrossWeightBps)) / BPS)
      const symCapMicros = minBigInt(maxAbsSingleMicros, (baseEqMicros * BigInt(policy.maxPerPositionWeightBps)) / BPS)
      const legTargetMicros = minBigInt(symCapMicros, grossCapMicros / BigInt(2 * nPairs))
      const sliceTargetMicros = legTargetMicros / sliceCountBig

      const pairs: PairState[] = []
      for (let pairIdx = 0; pairIdx < nPairs; pairIdx += 1) {
        const longSymbol = longs[pairIdx]
        const shortSymbol = shorts[pairIdx]
        if (longSymbol === undefined || shortSymbol === undefined) continue
        pairs.push({
          sleeve: sleeveName,
          pairIndex: pairIdx,
          longSymbol,
          shortSymbol,
          entryMinute: null,
          totalLongShares: 0n,
          totalShortShares: 0n,
          totalLongCostMicros: 0n,
          totalShortProceedsMicros: 0n,
          remLongShares: 0n,
          remShortShares: 0n,
          remLongCostMicros: 0n,
          remShortProceedsMicros: 0n,
          cumLongExitProceedsMicros: 0n,
          cumShortExitCostMicros: 0n,
          cumLongExitShares: 0n,
          cumShortExitShares: 0n,
          entrySlices: 0,
          stopped: false,
          pendingExit: null,
          lastExitReason: 'TWAP_EXIT',
          done: false,
        })
      }

      const emitPairTrades = (p: PairState, exitMinute: number): void => {
        const entryMinute = p.entryMinute ?? exitMinute
        const entryL = ceilDiv(p.totalLongCostMicros, p.totalLongShares)
        const entryS = p.totalShortProceedsMicros / p.totalShortShares
        const exitL = p.cumLongExitProceedsMicros / p.cumLongExitShares
        const exitS = ceilDiv(p.cumShortExitCostMicros, p.cumShortExitShares)
        const pnlL = p.cumLongExitProceedsMicros - p.totalLongCostMicros
        const pnlS = p.totalShortProceedsMicros - p.cumShortExitCostMicros
        trades.push({
          sleeve: p.sleeve,
          pairIndex: p.pairIndex,
          symbol: p.longSymbol,
          side: 'LONG',
          entryMinute,
          exitMinute,
          shares: p.totalLongShares.toString(),
          entryPriceMicros: entryL.toString(),
          exitPriceMicros: exitL.toString(),
          exitReason: p.lastExitReason,
          grossPnlMicros: pnlL.toString(),
          sliceCount: p.entrySlices,
        })
        trades.push({
          sleeve: p.sleeve,
          pairIndex: p.pairIndex,
          symbol: p.shortSymbol,
          side: 'SHORT',
          entryMinute,
          exitMinute,
          shares: p.totalShortShares.toString(),
          entryPriceMicros: entryS.toString(),
          exitPriceMicros: exitS.toString(),
          exitReason: p.lastExitReason,
          grossPnlMicros: pnlS.toString(),
          sliceCount: p.entrySlices,
        })
        p.done = true
      }

      const executePairExitSlice = (
        p: PairState,
        exL: bigint,
        exS: bigint,
        xpL: bigint,
        xpS: bigint,
        minute: number,
        reason: JevPairedTwapExitReason,
      ): void => {
        const basisL =
          exL === 0n
            ? 0n
            : exL === p.remLongShares
              ? p.remLongCostMicros
              : (p.remLongCostMicros * exL) / p.remLongShares
        const basisS =
          exS === 0n
            ? 0n
            : exS === p.remShortShares
              ? p.remShortProceedsMicros
              : (p.remShortProceedsMicros * exS) / p.remShortShares
        const proceedsL = exL * xpL
        const costS = exS * xpS
        realizedGrossMicros += proceedsL - basisL + (basisS - costS)
        sellNotionalMicros += proceedsL + basisS
        if (exL > 0n) sellOrderShares.push(exL)
        totalShares += exL + exS

        p.remLongShares -= exL
        p.remLongCostMicros -= basisL
        p.remShortShares -= exS
        p.remShortProceedsMicros -= basisS
        p.cumLongExitProceedsMicros += proceedsL
        p.cumShortExitCostMicros += costS
        p.cumLongExitShares += exL
        p.cumShortExitShares += exS
        p.lastExitReason = reason

        if (p.remLongShares === 0n && p.remShortShares === 0n) {
          p.pendingExit = null
          emitPairTrades(p, minute)
        }
      }

      const recordActiveExposure = (): void => {
        let activeGross = 0n
        let activeNetSigned = 0n
        for (const p of pairs) {
          if (!p.done && (p.remLongShares > 0n || p.remShortShares > 0n)) {
            activeGross += p.remLongCostMicros + p.remShortProceedsMicros
            activeNetSigned += p.remLongCostMicros - p.remShortProceedsMicros
          }
        }
        if (activeGross > maxGrossMicros) maxGrossMicros = activeGross
        const activeNetAbs = activeNetSigned < 0n ? -activeNetSigned : activeNetSigned
        if (activeNetAbs > maxNetMicros) maxNetMicros = activeNetAbs
      }

      const exitStart = effXm - policy.sliceCount + 1
      const entryEndExclusive = em0 + policy.sliceCount

      // Single strictly chronological minute loop covering entry slicing, holding, exit slicing,
      // and any queued post-effXm stop liquidation through session close.
      for (let m = em0; m < input.sessionLengthMinutes; m += 1) {
        if (
          m >= entryEndExclusive &&
          pairs.every((p) => p.done || (p.remLongShares === 0n && p.remShortShares === 0n))
        ) {
          break
        }

        // 1. Execute queued stop/halt exits from minute m-1 at bar m open.
        for (const p of pairs) {
          if (p.done || p.pendingExit === null || (p.remLongShares <= 0n && p.remShortShares <= 0n)) continue
          const bl = p.remLongShares > 0n ? input.executionBarsBySymbol.get(p.longSymbol)?.get(m) : undefined
          const bs = p.remShortShares > 0n ? input.executionBarsBySymbol.get(p.shortSymbol)?.get(m) : undefined
          if ((p.remLongShares > 0n && bl === undefined) || (p.remShortShares > 0n && bs === undefined)) continue
          const xpL = bl !== undefined ? applyAdverseSlippage(BigInt(bl.openMicros), 'SELL', stopSlipBps) : 0n
          const xpS = bs !== undefined ? applyAdverseSlippage(BigInt(bs.openMicros), 'BUY', stopSlipBps) : 0n
          executePairExitSlice(p, p.remLongShares, p.remShortShares, xpL, xpS, m, p.pendingExit)
        }
        recordActiveExposure()

        // 2. Entry slicing during [em0, em0 + sliceCount) while session is active.
        if (!halted && m >= em0 && m < entryEndExclusive) {
          for (const p of pairs) {
            if (p.done || p.stopped) continue
            const lMap = input.executionBarsBySymbol.get(p.longSymbol)
            const sMap = input.executionBarsBySymbol.get(p.shortSymbol)
            const bl = lMap?.get(m)
            const bs = sMap?.get(m)
            if (bl === undefined || bs === undefined) continue
            const epL = applyAdverseSlippage(BigInt(bl.openMicros), 'BUY', slipBps)
            const epS = applyAdverseSlippage(BigInt(bs.openMicros), 'SELL', slipBps)
            if (epL <= 0n || epS <= 0n) continue

            let pvSumL = 0n
            let pvCntL = 0n
            let pvSumS = 0n
            let pvCntS = 0n
            for (let k = Math.max(0, m - 5); k < m; k += 1) {
              const pbl = lMap?.get(k)
              if (pbl !== undefined) {
                pvSumL += BigInt(pbl.volume)
                pvCntL += 1n
              }
              const pbs = sMap?.get(k)
              if (pbs !== undefined) {
                pvSumS += BigInt(pbs.volume)
                pvCntS += 1n
              }
            }
            if (pvCntL === 0n || pvCntS === 0n) continue

            const capShL = (pvSumL * volCapBps) / (pvCntL * BPS)
            const capShS = (pvSumS * volCapBps) / (pvCntS * BPS)
            let slL = minBigInt(sliceTargetMicros / epL, capShL)
            let slS = minBigInt(sliceTargetMicros / epS, capShS)
            const pairedNotional = minBigInt(slL * epL, slS * epS)
            slL = pairedNotional / epL
            slS = pairedNotional / epS
            if (slL > 0n && slS > 0n) {
              const addCostL = slL * epL
              const addProcS = slS * epS
              if (p.entryMinute === null) p.entryMinute = m
              p.totalLongShares += slL
              p.totalShortShares += slS
              p.totalLongCostMicros += addCostL
              p.totalShortProceedsMicros += addProcS
              p.remLongShares += slL
              p.remShortShares += slS
              p.remLongCostMicros += addCostL
              p.remShortProceedsMicros += addProcS
              p.entrySlices += 1
              sellOrderShares.push(slS)
              totalShares += slL + slS
              if (p.remLongCostMicros > maxSymMicros) maxSymMicros = p.remLongCostMicros
              if (p.remShortProceedsMicros > maxSymMicros) maxSymMicros = p.remShortProceedsMicros
            }
          }

          recordActiveExposure()
        }

        // 3. Scheduled TWAP exit slicing from exitStart onward for non-stopped pairs.
        if (m >= exitStart) {
          const remSlices = BigInt(Math.max(1, effXm - m + 1))
          for (const p of pairs) {
            if (p.done || p.pendingExit !== null || (p.remLongShares <= 0n && p.remShortShares <= 0n)) continue
            const bl = p.remLongShares > 0n ? input.executionBarsBySymbol.get(p.longSymbol)?.get(m) : undefined
            const bs = p.remShortShares > 0n ? input.executionBarsBySymbol.get(p.shortSymbol)?.get(m) : undefined
            if ((p.remLongShares > 0n && bl === undefined) || (p.remShortShares > 0n && bs === undefined)) continue
            const exL =
              p.remLongShares === 0n ? 0n : remSlices === 1n ? p.remLongShares : ceilDiv(p.remLongShares, remSlices)
            const exS =
              p.remShortShares === 0n ? 0n : remSlices === 1n ? p.remShortShares : ceilDiv(p.remShortShares, remSlices)
            const xpL = bl !== undefined ? applyAdverseSlippage(BigInt(bl.openMicros), 'SELL', slipBps) : 0n
            const xpS = bs !== undefined ? applyAdverseSlippage(BigInt(bs.openMicros), 'BUY', slipBps) : 0n
            executePairExitSlice(p, exL, exS, xpL, xpS, m, 'TWAP_EXIT')
          }
          recordActiveExposure()
        }

        // 4. End of minute m: compute synchronized MTM equity strictly from bar m data FIRST,
        // before queuing any next-minute (m+1) stop or session-halt exits.
        // Fail closed on incomplete risk marks rather than substituting zero unrealized P&L.
        const activePairs = pairs.filter((p) => !p.done && (p.remLongShares > 0n || p.remShortShares > 0n))
        let openMtmMicros = 0n
        for (const p of activePairs) {
          const bl = p.remLongShares > 0n ? input.executionBarsBySymbol.get(p.longSymbol)?.get(m) : undefined
          const bs = p.remShortShares > 0n ? input.executionBarsBySymbol.get(p.shortSymbol)?.get(m) : undefined
          if ((p.remLongShares > 0n && bl === undefined) || (p.remShortShares > 0n && bs === undefined)) {
            return yield* Result.fail(
              new JevContractError({
                message: `Incomplete risk mark for open pair ${p.longSymbol}/${p.shortSymbol} at minute ${m} on ${date}`,
              }),
            )
          }
          if (bl !== undefined) {
            openMtmMicros += p.remLongShares * BigInt(bl.closeMicros) - p.remLongCostMicros
          }
          if (bs !== undefined) {
            openMtmMicros += p.remShortProceedsMicros - p.remShortShares * BigInt(bs.closeMicros)
          }
        }

        const curEqMicros = input.openingEquityMicros + realizedGrossMicros + openMtmMicros
        if (curEqMicros > peakEqMicros) peakEqMicros = curEqMicros
        if (!halted && (peakEqMicros - curEqMicros) * BPS >= haltBps * peakEqMicros) {
          halted = true
          halts += 1
          for (const p of activePairs) {
            p.stopped = true
            if (p.pendingExit === null) {
              p.pendingExit = 'SESSION_HALT'
            }
          }
          continue
        }

        if (activePairs.length === 0) continue

        for (const p of activePairs) {
          if (p.pendingExit !== null) continue
          const bl = p.remLongShares > 0n ? input.executionBarsBySymbol.get(p.longSymbol)?.get(m) : undefined
          const bs = p.remShortShares > 0n ? input.executionBarsBySymbol.get(p.shortSymbol)?.get(m) : undefined
          let legHit = false
          let mtmCheck = 0n
          if (bl !== undefined) {
            const entryL = ceilDiv(p.remLongCostMicros, p.remLongShares)
            const lStopPx = (entryL * (BPS - legStopBps)) / BPS
            if (BigInt(bl.lowMicros) <= lStopPx) legHit = true
            mtmCheck +=
              p.remLongShares * BigInt(intrabarPairStress ? bl.lowMicros : bl.closeMicros) - p.remLongCostMicros
          }
          if (bs !== undefined) {
            const entryS = p.remShortProceedsMicros / p.remShortShares
            const sStopPx = ceilDiv(entryS * (BPS + legStopBps), BPS)
            if (BigInt(bs.highMicros) >= sStopPx) legHit = true
            mtmCheck +=
              p.remShortProceedsMicros - p.remShortShares * BigInt(intrabarPairStress ? bs.highMicros : bs.closeMicros)
          }
          const pairNotional = p.remLongCostMicros + p.remShortProceedsMicros
          const pairHit = -mtmCheck * BPS >= pairStopBps * pairNotional

          if (legHit) {
            p.pendingExit = 'LEG_STOP'
            p.stopped = true
            legStops += 1
          } else if (pairHit) {
            p.pendingExit = 'PAIR_STOP'
            p.stopped = true
            pairStops += 1
          }
        }
      }

      // Fail closed if any entered position remains unclosed at session end (never backdate exits).
      for (const p of pairs) {
        if (!p.done && (p.remLongShares > 0n || p.remShortShares > 0n)) {
          return yield* Result.fail(
            new JevContractError({
              message: `Session ${date} ended with unclosed pair ${p.longSymbol}/${p.shortSymbol} in ${sleeveName}`,
            }),
          )
        }
      }
    }

    const fees = yield* calculatePairedTwapFeesMicros({
      date,
      sellNotionalMicros,
      sellOrderShares,
      totalShares,
    })
    const netPnlMicros = realizedGrossMicros - fees.totalMicros
    const closingEquityMicros = input.openingEquityMicros + netPnlMicros

    const material = {
      schemaVersion: 'bayn.jev-paired-twap-session-receipt.v1' as const,
      date,
      policyHash,
      openingEquityMicros: input.openingEquityMicros.toString(),
      closingEquityMicros: closingEquityMicros.toString(),
      grossPnlMicros: realizedGrossMicros.toString(),
      feeMicros: fees.totalMicros.toString(),
      netPnlMicros: netPnlMicros.toString(),
      secFeeMicros: fees.secMicros.toString(),
      tafFeeMicros: fees.tafMicros.toString(),
      catFeeMicros: fees.catMicros.toString(),
      maxGrossMicros: maxGrossMicros.toString(),
      maxNetMicros: maxNetMicros.toString(),
      maxSymMicros: maxSymMicros.toString(),
      pairStops,
      legStops,
      halts,
      tradeCount: trades.length,
    }
    const receiptHash = yield* canonicalHashV1Result({ ...material, trades }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash paired-TWAP session receipt', cause }),
      ),
    )

    return {
      receipt: { ...material, receiptHash },
      trades,
    }
  })
