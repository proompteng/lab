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

export const JevPairedTwapSleeveSchema = Schema.Literals(['MORNING_GAP_CONTINUATION', 'FINAL_HOUR_REVERSION'])
export type JevPairedTwapSleeve = typeof JevPairedTwapSleeveSchema.Type

export const JevPairedTwapSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevPairedTwapSide = typeof JevPairedTwapSideSchema.Type

export const JevPairedTwapDirectionSchema = Schema.Literals(['CONTINUATION', 'REVERSION'])
export type JevPairedTwapDirection = typeof JevPairedTwapDirectionSchema.Type

export const JevPairedTwapExitReasonSchema = Schema.Literals(['TWAP_EXIT', 'FALLBACK_EXIT', 'PAIR_STOP', 'LEG_STOP', 'SESSION_HALT'])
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
}): { readonly secMicros: bigint; readonly tafMicros: bigint; readonly catMicros: bigint; readonly totalMicros: bigint } => {
  const secMicros = ceilDiv(params.sellNotionalMicros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR) * CENT_MICROS
  const tafMicros =
    params.date >= '2026-10-01'
      ? 0n
      : ceilDiv(
          params.sellOrderShares.reduce((acc, sh) => {
            const raw = sh * TAF_SELL_PER_SHARE_MICROS
            return acc + (raw < TAF_MAX_PER_ORDER_MICROS ? raw : TAF_MAX_PER_ORDER_MICROS)
          }, 0n),
          CENT_MICROS,
        ) * CENT_MICROS
  const catMicros = ceilDiv(params.totalShares * CAT_PER_SHARE_MICROS, CENT_MICROS) * CENT_MICROS
  return { secMicros, tafMicros, catMicros, totalMicros: secMicros + tafMicros + catMicros }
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

interface OpenPair {
  readonly sleeve: JevPairedTwapSleeve
  readonly pairIndex: number
  readonly longSymbol: string
  readonly shortSymbol: string
  readonly longShares: bigint
  readonly shortShares: bigint
  readonly longEntryMicros: bigint
  readonly shortEntryMicros: bigint
  readonly longCostMicros: bigint
  readonly shortCostMicros: bigint
  readonly notionalMicros: bigint
  readonly entryMinute: number
  readonly sliceCount: number
  closed: boolean
}

export const simulatePairedTwapSession = (
  input: PairedTwapSessionInput,
): Result.Result<PairedTwapSessionResult, JevContractError> =>
  Result.gen(function* () {
    const date = yield* Schema.decodeUnknownResult(IsoDateSchema, strictParseOptions)(input.date).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid session date', cause })),
    )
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

      const openPairs: OpenPair[] = []
      for (let pairIdx = 0; pairIdx < nPairs; pairIdx += 1) {
        const longSymbol = longs[pairIdx]
        const shortSymbol = shorts[pairIdx]
        if (longSymbol === undefined || shortSymbol === undefined) continue
        const lMap = input.executionBarsBySymbol.get(longSymbol)
        const sMap = input.executionBarsBySymbol.get(shortSymbol)

        let shL = 0n
        let costL = 0n
        let shS = 0n
        let costS = 0n
        let filledSlices = 0

        for (let sl = 0; sl < policy.sliceCount; sl += 1) {
          const mSl = em0 + sl
          const bl = lMap?.get(mSl)
          const bs = sMap?.get(mSl)
          if (bl === undefined || bs === undefined) continue
          const epL = applyAdverseSlippage(BigInt(bl.openMicros), 'BUY', slipBps)
          const epS = applyAdverseSlippage(BigInt(bs.openMicros), 'SELL', slipBps)
          if (epL <= 0n || epS <= 0n) continue

          let pvSumL = 0n
          let pvCntL = 0n
          let pvSumS = 0n
          let pvCntS = 0n
          for (let m = Math.max(0, mSl - 5); m < mSl; m += 1) {
            const pbl = lMap?.get(m)
            if (pbl !== undefined) {
              pvSumL += BigInt(pbl.volume)
              pvCntL += 1n
            }
            const pbs = sMap?.get(m)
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
            shL += slL
            costL += slL * epL
            shS += slS
            costS += slS * epS
            filledSlices += 1
          }
        }

        if (shL <= 0n || shS <= 0n) continue
        if (costL > maxSymMicros) maxSymMicros = costL
        if (costS > maxSymMicros) maxSymMicros = costS

        openPairs.push({
          sleeve: sleeveName,
          pairIndex: pairIdx,
          longSymbol,
          shortSymbol,
          longShares: shL,
          shortShares: shS,
          longEntryMicros: ceilDiv(costL, shL),
          shortEntryMicros: costS / shS,
          longCostMicros: costL,
          shortCostMicros: costS,
          notionalMicros: costL + costS,
          entryMinute: em0,
          sliceCount: filledSlices,
          closed: false,
        })
      }

      if (openPairs.length === 0) continue

      let sleeveGross = 0n
      let sleeveNetSigned = 0n
      for (const p of openPairs) {
        sleeveGross += p.notionalMicros
        sleeveNetSigned += p.longCostMicros - p.shortCostMicros
      }
      if (sleeveGross > maxGrossMicros) maxGrossMicros = sleeveGross
      const sleeveNetAbs = sleeveNetSigned < 0n ? -sleeveNetSigned : sleeveNetSigned
      if (sleeveNetAbs > maxNetMicros) maxNetMicros = sleeveNetAbs

      const closePair = (
        pair: OpenPair,
        xpL: bigint,
        xpS: bigint,
        exitMinute: number,
        exitReason: JevPairedTwapExitReason,
      ): void => {
        const pnlL = pair.longShares * (xpL - pair.longEntryMicros)
        const pnlS = pair.shortShares * (pair.shortEntryMicros - xpS)
        realizedGrossMicros += pnlL + pnlS
        sellNotionalMicros += pair.longShares * xpL + pair.shortShares * pair.shortEntryMicros
        sellOrderShares.push(pair.longShares, pair.shortShares)
        totalShares += 2n * pair.longShares + 2n * pair.shortShares
        pair.closed = true
        trades.push({
          sleeve: pair.sleeve,
          pairIndex: pair.pairIndex,
          symbol: pair.longSymbol,
          side: 'LONG',
          entryMinute: pair.entryMinute,
          exitMinute,
          shares: pair.longShares.toString(),
          entryPriceMicros: pair.longEntryMicros.toString(),
          exitPriceMicros: xpL.toString(),
          exitReason,
          grossPnlMicros: pnlL.toString(),
          sliceCount: pair.sliceCount,
        })
        trades.push({
          sleeve: pair.sleeve,
          pairIndex: pair.pairIndex,
          symbol: pair.shortSymbol,
          side: 'SHORT',
          entryMinute: pair.entryMinute,
          exitMinute,
          shares: pair.shortShares.toString(),
          entryPriceMicros: pair.shortEntryMicros.toString(),
          exitPriceMicros: xpS.toString(),
          exitReason,
          grossPnlMicros: pnlS.toString(),
          sliceCount: pair.sliceCount,
        })
      }

      const exitStart = effXm - policy.sliceCount + 1
      for (let m = em0 + policy.sliceCount - 1; m < exitStart; m += 1) {
        if (openPairs.every((p) => p.closed)) break
        let openMtmMicros = 0n
        for (const p of openPairs) {
          if (p.closed) continue
          const bl = input.executionBarsBySymbol.get(p.longSymbol)?.get(m)
          const bs = input.executionBarsBySymbol.get(p.shortSymbol)?.get(m)
          if (bl === undefined || bs === undefined) continue

          const lStopPx = (p.longEntryMicros * (BPS - legStopBps)) / BPS
          const sStopPx = ceilDiv(p.shortEntryMicros * (BPS + legStopBps), BPS)
          const legHit = BigInt(bl.lowMicros) <= lStopPx || BigInt(bs.highMicros) >= sStopPx

          const mtmCheck = intrabarPairStress
            ? p.longShares * (BigInt(bl.lowMicros) - p.longEntryMicros) +
              p.shortShares * (p.shortEntryMicros - BigInt(bs.highMicros))
            : p.longShares * (BigInt(bl.closeMicros) - p.longEntryMicros) +
              p.shortShares * (p.shortEntryMicros - BigInt(bs.closeMicros))
          const pairHit = -mtmCheck * BPS >= pairStopBps * p.notionalMicros

          if (legHit || pairHit) {
            const xm = Math.min(m + 1, effXm)
            const bxl = input.executionBarsBySymbol.get(p.longSymbol)?.get(xm)
            const bxs = input.executionBarsBySymbol.get(p.shortSymbol)?.get(xm)
            const baseXl = bxl !== undefined ? BigInt(bxl.openMicros) : BigInt(bl.closeMicros)
            const baseXs = bxs !== undefined ? BigInt(bxs.openMicros) : BigInt(bs.closeMicros)
            closePair(
              p,
              applyAdverseSlippage(baseXl, 'SELL', stopSlipBps),
              applyAdverseSlippage(baseXs, 'BUY', stopSlipBps),
              xm,
              legHit ? 'LEG_STOP' : 'PAIR_STOP',
            )
            if (legHit) legStops += 1
            else pairStops += 1
          } else {
            openMtmMicros +=
              p.longShares * (BigInt(bl.closeMicros) - p.longEntryMicros) +
              p.shortShares * (p.shortEntryMicros - BigInt(bs.closeMicros))
          }
        }

        const curEqMicros = input.openingEquityMicros + realizedGrossMicros + openMtmMicros
        if (curEqMicros > peakEqMicros) peakEqMicros = curEqMicros
        if ((peakEqMicros - curEqMicros) * BPS >= haltBps * peakEqMicros) {
          halted = true
          halts += 1
          const xm = Math.min(m + 1, effXm)
          for (const p of openPairs) {
            if (p.closed) continue
            const bxl = input.executionBarsBySymbol.get(p.longSymbol)?.get(xm)
            const bxs = input.executionBarsBySymbol.get(p.shortSymbol)?.get(xm)
            const bl = input.executionBarsBySymbol.get(p.longSymbol)?.get(m)
            const bs = input.executionBarsBySymbol.get(p.shortSymbol)?.get(m)
            const baseXl =
              bxl !== undefined ? BigInt(bxl.openMicros) : bl !== undefined ? BigInt(bl.closeMicros) : p.longEntryMicros
            const baseXs =
              bxs !== undefined
                ? BigInt(bxs.openMicros)
                : bs !== undefined
                  ? BigInt(bs.closeMicros)
                  : p.shortEntryMicros
            closePair(
              p,
              applyAdverseSlippage(baseXl, 'SELL', stopSlipBps),
              applyAdverseSlippage(baseXs, 'BUY', stopSlipBps),
              xm,
              'SESSION_HALT',
            )
          }
          break
        }
      }

      for (const p of openPairs) {
        if (p.closed) continue
        let xlSum = 0n
        let xsSum = 0n
        let xc = 0n
        for (let sl = 0; sl < policy.sliceCount; sl += 1) {
          const mSl = exitStart + sl
          const bl = input.executionBarsBySymbol.get(p.longSymbol)?.get(mSl)
          const bs = input.executionBarsBySymbol.get(p.shortSymbol)?.get(mSl)
          if (bl !== undefined && bs !== undefined) {
            xlSum += applyAdverseSlippage(BigInt(bl.openMicros), 'SELL', slipBps)
            xsSum += applyAdverseSlippage(BigInt(bs.openMicros), 'BUY', slipBps)
            xc += 1n
          }
        }
        if (xc > 0n) {
          closePair(p, xlSum / xc, ceilDiv(xsSum, xc), effXm, 'TWAP_EXIT')
        } else {
          let found = false
          for (let m = effXm; m >= em0; m -= 1) {
            const bl = input.executionBarsBySymbol.get(p.longSymbol)?.get(m)
            const bs = input.executionBarsBySymbol.get(p.shortSymbol)?.get(m)
            if (bl !== undefined && bs !== undefined) {
              closePair(
                p,
                applyAdverseSlippage(BigInt(bl.closeMicros), 'SELL', slipBps),
                applyAdverseSlippage(BigInt(bs.closeMicros), 'BUY', slipBps),
                m,
                'FALLBACK_EXIT',
              )
              found = true
              break
            }
          }
          if (!found) {
            return yield* Result.fail(
              new JevContractError({
                message: `Session ${date} ended with unclosed pair ${p.longSymbol}/${p.shortSymbol}`,
              }),
            )
          }
        }
      }

      const postEq = input.openingEquityMicros + realizedGrossMicros
      if (postEq > peakEqMicros) peakEqMicros = postEq
      if (!halted && (peakEqMicros - postEq) * BPS >= haltBps * peakEqMicros) {
        halted = true
        halts += 1
      }
    }

    const fees = calculatePairedTwapFeesMicros({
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
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash paired-TWAP session receipt', cause })),
    )

    return {
      receipt: { ...material, receiptHash },
      trades,
    }
  })
