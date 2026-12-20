import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SymbolSchema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import { portfolioRiskClusterForSymbol, type PortfolioRiskCluster } from './portfolio-risk-allocator'

const BPS_SCALE = 10_000n
const MIN_VOLATILITY_FLOOR = 1e-4
const STD_EPSILON = 1e-12
const MAX_GROSS_WEIGHT_BPS = 20_000
const MAX_POSITION_WEIGHT_BPS = 10_000
const MAX_PARTICIPATION_BPS = 10_000

export const JevReturnForecastClusterSchema = Schema.Literals(['SEMICONDUCTORS', 'MEGACAP_TECH', 'BROAD_INDEX'])
export type JevReturnForecastCluster = typeof JevReturnForecastClusterSchema.Type

export const JevReturnForecastSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevReturnForecastSide = typeof JevReturnForecastSideSchema.Type

export const JevReturnForecastWeightsSchema = Schema.Struct({
  priorDayGapWeight: Schema.Finite,
  priorDayIntradayWeight: Schema.Finite,
  multiDayReversalWeight: Schema.Finite,
  openingMoveWeight: Schema.Finite,
})
export type JevReturnForecastWeights = typeof JevReturnForecastWeightsSchema.Type

const isUniqueClusters = (clusters: readonly JevReturnForecastCluster[]): boolean =>
  clusters.length > 0 && new Set(clusters).size === clusters.length

export const JevReturnForecastPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-return-forecast-policy.v1'),
  volatilityLookbackDays: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  multiDayReversalEndLagDays: PositiveIntegerSchema.check(
    Schema.isGreaterThanOrEqualTo(2),
    Schema.isLessThanOrEqualTo(60),
  ),
  entryDecisionMinute: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(120)),
  entryFillDelayMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(30)),
  exitMinutesBeforeClose: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  zScoreClip: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(10)),
  positionsPerClusterSide: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(2)),
  activeClusters: Schema.Array(JevReturnForecastClusterSchema).check(
    Schema.makeFilter(isUniqueClusters, {
      expected: 'non-empty unique active clusters',
    }),
  ),
  targetGrossWeightBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_GROSS_WEIGHT_BPS)),
  maxPerPositionWeightBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POSITION_WEIGHT_BPS)),
  hardHaltDrawdownBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POSITION_WEIGHT_BPS)),
  participationCapBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_PARTICIPATION_BPS)),
  weights: JevReturnForecastWeightsSchema,
}).check(
  Schema.makeFilter((policy) =>
    policy.maxPerPositionWeightBps <= policy.targetGrossWeightBps
      ? []
      : [
          {
            path: ['maxPerPositionWeightBps'],
            issue: 'maxPerPositionWeightBps cannot exceed targetGrossWeightBps',
          },
        ],
  ),
)
export type JevReturnForecastPolicy = typeof JevReturnForecastPolicySchema.Type

export const defaultSectorMatchedReturnForecastPolicy: JevReturnForecastPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-return-forecast-policy.v1',
  volatilityLookbackDays: 10,
  multiDayReversalEndLagDays: 5,
  entryDecisionMinute: 5,
  entryFillDelayMinutes: 1,
  exitMinutesBeforeClose: 5,
  zScoreClip: 3,
  positionsPerClusterSide: 1,
  activeClusters: Object.freeze(['SEMICONDUCTORS', 'MEGACAP_TECH'] as const),
  // Max fundable dollar-neutral gross under 150% short collateral: 4 * 3_333 = 13_332 bps
  // (6_666 long + 0.5 * 6_666 short = 9_999 bps <= 10_000 bps free cash).
  targetGrossWeightBps: 13_332,
  maxPerPositionWeightBps: 5_000,
  hardHaltDrawdownBps: 180,
  participationCapBps: 2_500,
  weights: Object.freeze({
    priorDayGapWeight: 1,
    priorDayIntradayWeight: 1,
    multiDayReversalWeight: -1,
    openingMoveWeight: -1,
  }),
})

export const defaultSectorMatchedReturnForecastPolicyHash: string = Result.getOrThrow(
  canonicalHashV1Result(defaultSectorMatchedReturnForecastPolicy),
)

export const JevReturnForecastBarSchema = Schema.Struct({
  minute: NonNegativeIntegerSchema,
  open: Schema.Finite.check(Schema.isGreaterThan(0)),
  close: Schema.Finite.check(Schema.isGreaterThan(0)),
  volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type JevReturnForecastBar = typeof JevReturnForecastBarSchema.Type

export const JevReturnForecastSymbolInputSchema = Schema.Struct({
  symbol: SymbolSchema,
  /** Chronological prior-session opens ordered oldest -> newest (last element is session d-1). */
  priorDayOpens: Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Chronological prior-session closes ordered oldest -> newest (last element is session d-1). */
  priorDayCloses: Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Chronological prior-session 1-minute return stddevs ordered oldest -> newest. */
  priorDayReturnStddevs: Schema.Array(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Current session minute bars. Only bars with minute <= entryDecisionMinute are permitted. */
  currentSessionBars: Schema.Array(JevReturnForecastBarSchema),
})
export type JevReturnForecastSymbolInput = typeof JevReturnForecastSymbolInputSchema.Type

export const JevReturnForecastSnapshotSchema = Schema.Struct({
  sessionDate: Schema.String.check(Schema.isMinLength(10), Schema.isMaxLength(10)),
  sessionLengthMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  symbols: Schema.Array(JevReturnForecastSymbolInputSchema),
})
export type JevReturnForecastSnapshot = typeof JevReturnForecastSnapshotSchema.Type

export const JevReturnForecastFactorScoreSchema = Schema.Struct({
  symbol: SymbolSchema,
  cluster: JevReturnForecastClusterSchema,
  realizedVolatility: Schema.Finite.check(Schema.isGreaterThan(0)),
  priorDayGapZ: Schema.Finite,
  priorDayIntradayZ: Schema.Finite,
  multiDayReversalZ: Schema.Finite,
  openingMoveZ: Schema.Finite,
  compositeScore: Schema.Finite,
})
export type JevReturnForecastFactorScore = typeof JevReturnForecastFactorScoreSchema.Type

export const JevReturnForecastLegSchema = Schema.Struct({
  symbol: SymbolSchema,
  cluster: JevReturnForecastClusterSchema,
  side: JevReturnForecastSideSchema,
  weightBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POSITION_WEIGHT_BPS)),
  compositeScore: Schema.Finite,
})
export type JevReturnForecastLeg = typeof JevReturnForecastLegSchema.Type

export const JevReturnForecastDecisionSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-return-forecast-decision.v1'),
  policyHash: Sha256Schema,
  sessionDate: Schema.String,
  entryDecisionMinute: NonNegativeIntegerSchema,
  entryFillMinute: PositiveIntegerSchema,
  exitMinute: NonNegativeIntegerSchema,
  scores: Schema.Array(JevReturnForecastFactorScoreSchema),
  legs: Schema.Array(JevReturnForecastLegSchema),
  grossWeightBps: NonNegativeIntegerSchema,
  netWeightBps: Schema.Int,
  excludedSymbols: Schema.Array(SymbolSchema),
  decisionHash: Sha256Schema,
})
export type JevReturnForecastDecision = typeof JevReturnForecastDecisionSchema.Type

export const WholeShareTargetOrderInputSchema = Schema.Struct({
  equityMicros: PositiveMicrosSchema,
  weightBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POSITION_WEIGHT_BPS)),
  entryPriceMicros: PositiveMicrosSchema,
  entryBarVolumeShares: UnsignedMicrosSchema,
  participationCapBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_PARTICIPATION_BPS)),
})

export const decodeJevReturnForecastPolicy = (
  input: unknown,
): Result.Result<JevReturnForecastPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    JevReturnForecastPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Invalid Jev return forecast policy', cause })),
  )

export const hashJevReturnForecastPolicy = (input: unknown): Result.Result<string, JevContractError> =>
  decodeJevReturnForecastPolicy(input).pipe(
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash Jev return forecast policy', cause }),
        ),
      ),
    ),
  )

/**
 * Computes causal realized 1m return volatility using strictly prior sessions.
 * Uses the mean of the last `lookbackDays` finite positive daily stddevs, floored at `1e-4`.
 */
export const computeCausalRealizedVolatility = (
  dailyReturnStddevs: readonly number[],
  lookbackDays: number,
): number => {
  const window = dailyReturnStddevs.slice(Math.max(0, dailyReturnStddevs.length - lookbackDays))
  let sum = 0
  let count = 0
  for (const value of window) {
    if (Number.isFinite(value) && value >= 0) {
      sum += value
      count += 1
    }
  }
  if (count === 0) return MIN_VOLATILITY_FLOOR
  return Math.max(sum / count, MIN_VOLATILITY_FLOOR)
}

const roundStable = (value: number): number => {
  if (Object.is(value, -0)) return 0
  return Math.round(value * 1e10) / 1e10
}

const crossSectionalZScores = (values: readonly number[], clip: number): number[] => {
  if (values.length < 3) return values.map(() => 0)
  const mean = values.reduce((acc, value) => acc + value, 0) / values.length
  const variance = values.reduce((acc, value) => acc + (value - mean) * (value - mean), 0) / values.length
  const std = Math.sqrt(variance) + STD_EPSILON
  return values.map((value) => {
    const z = (value - mean) / std
    if (z > clip) return clip
    if (z < -clip) return -clip
    return z
  })
}

interface RawSymbolFeatures {
  readonly symbol: string
  readonly cluster: PortfolioRiskCluster
  readonly realizedVolatility: number
  readonly priorDayGap: number
  readonly priorDayIntraday: number
  readonly multiDayReversal: number
  readonly openingMove: number
}

const extractCausalRawFeatures = (
  entry: JevReturnForecastSymbolInput,
  cluster: PortfolioRiskCluster,
  policy: JevReturnForecastPolicy,
): RawSymbolFeatures | null => {
  const requiredHistory = policy.multiDayReversalEndLagDays + 1
  if (
    entry.priorDayOpens.length !== entry.priorDayCloses.length ||
    entry.priorDayCloses.length < requiredHistory ||
    entry.priorDayReturnStddevs.length === 0
  ) {
    return null
  }

  let openAtZero: number | undefined
  let latestCloseMinute = -1
  let latestClose: number | undefined
  for (const bar of entry.currentSessionBars) {
    if (bar.minute > policy.entryDecisionMinute) continue
    if (bar.minute === 0) {
      openAtZero = bar.open
    }
    if (bar.minute >= latestCloseMinute) {
      latestCloseMinute = bar.minute
      latestClose = bar.close
    }
  }
  if (openAtZero === undefined || latestClose === undefined || openAtZero <= 0 || latestClose <= 0) {
    return null
  }

  const n = entry.priorDayCloses.length
  const prevClose = entry.priorDayCloses[n - 1]
  const prevOpen = entry.priorDayOpens[n - 1]
  const prev2Close = entry.priorDayCloses[n - 2]
  const revStartClose = entry.priorDayCloses[n - 1 - policy.multiDayReversalEndLagDays]
  if (
    prevClose === undefined ||
    prevOpen === undefined ||
    prev2Close === undefined ||
    revStartClose === undefined ||
    prevClose <= 0 ||
    prevOpen <= 0 ||
    prev2Close <= 0 ||
    revStartClose <= 0
  ) {
    return null
  }

  const realizedVolatility = computeCausalRealizedVolatility(entry.priorDayReturnStddevs, policy.volatilityLookbackDays)
  return {
    symbol: entry.symbol,
    cluster,
    realizedVolatility,
    priorDayGap: (prevOpen - prev2Close) / prev2Close / realizedVolatility,
    priorDayIntraday: (prevClose - prevOpen) / prevOpen / realizedVolatility,
    multiDayReversal: (prev2Close - revStartClose) / revStartClose / realizedVolatility,
    openingMove: (latestClose - openAtZero) / openAtZero / realizedVolatility,
  }
}

export const resolveForecastExitMinute = (
  sessionLengthMinutes: number,
  exitMinutesBeforeClose: number,
  entryFillMinute: number,
): number => {
  const maxMinute = Math.max(0, sessionLengthMinutes - 1)
  return Math.min(maxMinute, Math.max(entryFillMinute, Math.max(0, sessionLengthMinutes - exitMinutesBeforeClose)))
}

/**
 * Evaluates the zero-parameter sector-matched 4-feature intraday return forecast.
 * Strictly ignores any bars with `minute > policy.entryDecisionMinute` (causal invariance).
 */
export const evaluateSectorMatchedReturnForecast = (
  policyInput: unknown,
  snapshotInput: unknown,
): Result.Result<JevReturnForecastDecision, JevContractError> =>
  Result.gen(function* () {
    const policy = yield* decodeJevReturnForecastPolicy(policyInput)
    const policyHash = yield* canonicalHashV1Result(policy).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash Jev return forecast policy', cause })),
    )
    const snapshot = yield* Schema.decodeUnknownResult(
      JevReturnForecastSnapshotSchema,
      strictParseOptions,
    )(snapshotInput).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid Jev return forecast snapshot', cause })),
    )

    const seenSymbols = new Set<string>()
    for (const item of snapshot.symbols) {
      if (seenSymbols.has(item.symbol)) {
        return yield* Result.fail(
          new JevContractError({ message: `Duplicate symbol in return forecast snapshot: ${item.symbol}` }),
        )
      }
      seenSymbols.add(item.symbol)
    }

    const activeClusterSet = new Set<PortfolioRiskCluster>(policy.activeClusters)
    const grouped = new Map<PortfolioRiskCluster, RawSymbolFeatures[]>()
    for (const cluster of policy.activeClusters) {
      grouped.set(cluster, [])
    }

    const excludedSymbols: string[] = []
    for (const entry of snapshot.symbols.toSorted((left, right) => left.symbol.localeCompare(right.symbol))) {
      const cluster = portfolioRiskClusterForSymbol(entry.symbol)
      if (cluster === undefined || !activeClusterSet.has(cluster)) {
        excludedSymbols.push(entry.symbol)
        continue
      }
      const raw = extractCausalRawFeatures(entry, cluster, policy)
      if (raw === null) {
        excludedSymbols.push(entry.symbol)
        continue
      }
      grouped.get(cluster)?.push(raw)
    }

    const scores: JevReturnForecastFactorScore[] = []
    const selectedPairs: Array<{
      readonly symbol: string
      readonly cluster: JevReturnForecastCluster
      readonly side: JevReturnForecastSide
      readonly compositeScore: number
    }> = []

    for (const cluster of policy.activeClusters) {
      const items = grouped.get(cluster) ?? []
      if (items.length === 0) continue

      const gapZs = crossSectionalZScores(
        items.map((item) => item.priorDayGap),
        policy.zScoreClip,
      )
      const ocZs = crossSectionalZScores(
        items.map((item) => item.priorDayIntraday),
        policy.zScoreClip,
      )
      const revZs = crossSectionalZScores(
        items.map((item) => item.multiDayReversal),
        policy.zScoreClip,
      )
      const openZs = crossSectionalZScores(
        items.map((item) => item.openingMove),
        policy.zScoreClip,
      )

      const clusterScores: JevReturnForecastFactorScore[] = items.map((item, idx) => {
        const priorDayGapZ = gapZs[idx] ?? 0
        const priorDayIntradayZ = ocZs[idx] ?? 0
        const multiDayReversalZ = revZs[idx] ?? 0
        const openingMoveZ = openZs[idx] ?? 0
        const compositeScore =
          policy.weights.priorDayGapWeight * priorDayGapZ +
          policy.weights.priorDayIntradayWeight * priorDayIntradayZ +
          policy.weights.multiDayReversalWeight * multiDayReversalZ +
          policy.weights.openingMoveWeight * openingMoveZ

        return {
          symbol: item.symbol,
          cluster: item.cluster,
          realizedVolatility: roundStable(item.realizedVolatility),
          priorDayGapZ: roundStable(priorDayGapZ),
          priorDayIntradayZ: roundStable(priorDayIntradayZ),
          multiDayReversalZ: roundStable(multiDayReversalZ),
          openingMoveZ: roundStable(openingMoveZ),
          compositeScore: roundStable(compositeScore),
        }
      })

      scores.push(...clusterScores)

      if (clusterScores.length < policy.positionsPerClusterSide * 2) continue

      const byScoreDesc = clusterScores.toSorted((left, right) => {
        if (right.compositeScore !== left.compositeScore) return right.compositeScore - left.compositeScore
        return left.symbol.localeCompare(right.symbol)
      })
      const byScoreAsc = clusterScores.toSorted((left, right) => {
        if (left.compositeScore !== right.compositeScore) return left.compositeScore - right.compositeScore
        return left.symbol.localeCompare(right.symbol)
      })

      const longs = byScoreDesc.slice(0, policy.positionsPerClusterSide)
      const longSymbols = new Set(longs.map((item) => item.symbol))
      const shorts = byScoreAsc.filter((item) => !longSymbols.has(item.symbol)).slice(0, policy.positionsPerClusterSide)

      if (longs.length === policy.positionsPerClusterSide && shorts.length === policy.positionsPerClusterSide) {
        for (const item of longs) {
          selectedPairs.push({
            symbol: item.symbol,
            cluster: item.cluster,
            side: 'LONG',
            compositeScore: item.compositeScore,
          })
        }
        for (const item of shorts) {
          selectedPairs.push({
            symbol: item.symbol,
            cluster: item.cluster,
            side: 'SHORT',
            compositeScore: item.compositeScore,
          })
        }
      }
    }

    const totalLegs = selectedPairs.length
    const equalWeightBps =
      totalLegs > 0 ? Math.min(policy.maxPerPositionWeightBps, Math.floor(policy.targetGrossWeightBps / totalLegs)) : 0

    const legs: JevReturnForecastLeg[] =
      equalWeightBps > 0
        ? selectedPairs.map((pair) => ({
            ...pair,
            weightBps: equalWeightBps,
          }))
        : []

    let grossWeightBps = 0
    let netWeightBps = 0
    for (const leg of legs) {
      grossWeightBps += leg.weightBps
      netWeightBps += leg.side === 'LONG' ? leg.weightBps : -leg.weightBps
    }

    const entryFillMinute = policy.entryDecisionMinute + policy.entryFillDelayMinutes
    const exitMinute = resolveForecastExitMinute(
      snapshot.sessionLengthMinutes,
      policy.exitMinutesBeforeClose,
      entryFillMinute,
    )

    const material = {
      schemaVersion: 'bayn.jev-return-forecast-decision.v1' as const,
      policyHash,
      sessionDate: snapshot.sessionDate,
      entryDecisionMinute: policy.entryDecisionMinute,
      entryFillMinute,
      exitMinute,
      scores: scores.toSorted((left, right) => left.symbol.localeCompare(right.symbol)),
      legs: legs.toSorted((left, right) => {
        const clusterOrder = left.cluster.localeCompare(right.cluster)
        if (clusterOrder !== 0) return clusterOrder
        if (left.side !== right.side) return left.side === 'LONG' ? -1 : 1
        return left.symbol.localeCompare(right.symbol)
      }),
      grossWeightBps,
      netWeightBps,
      excludedSymbols: excludedSymbols.toSorted((left, right) => left.localeCompare(right)),
    }

    const decisionHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash Jev return forecast decision', cause }),
      ),
    )

    return Object.freeze({
      ...material,
      decisionHash,
    })
  })

/**
 * Exact BigInt whole-share target order sizing bounded by both target weight and bar volume participation cap.
 */
export const computeWholeShareTargetOrder = (input: {
  readonly equityMicros: bigint
  readonly weightBps: number
  readonly entryPriceMicros: bigint
  readonly entryBarVolumeShares: bigint
  readonly participationCapBps: number
}): bigint => {
  if (
    input.equityMicros <= 0n ||
    input.entryPriceMicros <= 0n ||
    input.entryBarVolumeShares <= 0n ||
    !Number.isSafeInteger(input.weightBps) ||
    input.weightBps <= 0 ||
    !Number.isSafeInteger(input.participationCapBps) ||
    input.participationCapBps <= 0
  ) {
    return 0n
  }
  const targetNotionalMicros = (input.equityMicros * BigInt(input.weightBps)) / BPS_SCALE
  const targetShares = targetNotionalMicros / input.entryPriceMicros
  const volumeCapShares = (input.entryBarVolumeShares * BigInt(input.participationCapBps)) / BPS_SCALE
  return targetShares < volumeCapShares ? targetShares : volumeCapShares
}

/**
 * Returns the signed forecast alignment for a candidate proposal (`+score` for LONG, `-score` for SHORT),
 * or `null` when the symbol was not scored in the decision.
 */
export const scoreProposalAlignment = (
  decision: Pick<JevReturnForecastDecision, 'scores'>,
  symbol: string,
  side: JevReturnForecastSide,
): number | null => {
  const entry = decision.scores.find((item) => item.symbol === symbol)
  if (entry === undefined) return null
  return side === 'LONG' ? entry.compositeScore : -entry.compositeScore
}
