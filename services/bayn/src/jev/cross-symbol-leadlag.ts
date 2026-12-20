import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { compareIntradayInstants, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const MAX_LOOKBACK_BARS = 120
const MAX_SESSION_MINUTES = 480
const MAX_BPS = 10_000
const MIN_BPS = -10_000
const ONE_MINUTE_MS = 60_000

export enum CrossSymbolLeadLagSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum CrossSymbolLeadLagSleeve {
  OpeningIwmLaggardCatchup = 'OPENING_IWM_LAGGARD_CATCHUP',
  LateSmhOverextensionFade = 'LATE_SMH_OVEREXTENSION_FADE',
}

export enum CrossSymbolMissingDataBehavior {
  FailClosed = 'FAIL_CLOSED',
  NeutralPassthrough = 'NEUTRAL_PASSTHROUGH',
}

export enum CrossSymbolLeadLagRejectionReason {
  InvalidPolicy = 'INVALID_CROSS_SYMBOL_LEAD_LAG_POLICY',
  InvalidInput = 'INVALID_CROSS_SYMBOL_LEAD_LAG_INPUT',
  MissingBenchmarkData = 'MISSING_BENCHMARK_DATA',
  DualFastHeadwind = 'DUAL_FAST_HEADWIND',
  OverextendedChase = 'OVEREXTENDED_CHASE',
  ExhaustionRunup = 'EXHAUSTION_RUNUP',
}

const LookbackBarsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_LOOKBACK_BARS))
const SessionMinuteSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_SESSION_MINUTES))
const PositiveSessionMinuteSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_SESSION_MINUTES))
const PositiveBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BPS))
const SignedBpsSchema = Schema.Int.check(Schema.isBetween({ minimum: MIN_BPS, maximum: MAX_BPS }))
const NonEmptyUniqueSymbolsSchema = Schema.Array(SymbolSchema).check(
  Schema.isMinLength(1),
  Schema.makeFilter((symbols: readonly string[]) => new Set(symbols).size === symbols.length, {
    expected: 'unique symbols',
  }),
)

export const MultiSymbolLeadLagOverlayPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-multi-symbol-leadlag-overlay-policy.v1'),
  broadRiskLeaderSymbol: SymbolSchema,
  sectorLeaderSymbol: SymbolSchema,
  exhaustionBenchmarkSymbol: SymbolSchema,
  fastLookbackBars: LookbackBarsSchema,
  laggardLookbackBars: LookbackBarsSchema,
  exhaustionLookbackBars: LookbackBarsSchema,
  barDurationMs: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(3_600_000)),
  rejectDualFastHeadwind: Schema.Boolean,
  minLaggardGapBps: SignedBpsSchema,
  maxExhaustionRunupBps: PositiveBpsSchema,
  missingDataBehavior: Schema.Enum(CrossSymbolMissingDataBehavior),
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    if (policy.broadRiskLeaderSymbol === policy.sectorLeaderSymbol) {
      issues.push({
        path: ['sectorLeaderSymbol'],
        issue: 'sectorLeaderSymbol must differ from broadRiskLeaderSymbol',
      })
    }
    if (policy.fastLookbackBars > policy.laggardLookbackBars) {
      issues.push({
        path: ['fastLookbackBars'],
        issue: 'fastLookbackBars must not exceed laggardLookbackBars',
      })
    }
    return issues
  }),
)
export type MultiSymbolLeadLagOverlayPolicy = typeof MultiSymbolLeadLagOverlayPolicySchema.Type

export const defaultMultiSymbolLeadLagOverlayPolicy: MultiSymbolLeadLagOverlayPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-multi-symbol-leadlag-overlay-policy.v1',
  broadRiskLeaderSymbol: 'IWM',
  sectorLeaderSymbol: 'SMH',
  exhaustionBenchmarkSymbol: 'QQQ',
  fastLookbackBars: 5,
  laggardLookbackBars: 15,
  exhaustionLookbackBars: 30,
  barDurationMs: ONE_MINUTE_MS,
  rejectDualFastHeadwind: true,
  minLaggardGapBps: -25,
  maxExhaustionRunupBps: 40,
  missingDataBehavior: CrossSymbolMissingDataBehavior.FailClosed,
})

export const CrossSymbolSessionLeadLagPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-cross-symbol-session-leadlag-policy.v1'),
  broadRiskLeaderSymbol: SymbolSchema,
  sectorLeaderSymbol: SymbolSchema,
  iwmLookbackBars: LookbackBarsSchema,
  minIwmMoveBps: PositiveBpsSchema,
  openingWindowStartMinute: SessionMinuteSchema,
  openingWindowEndMinute: SessionMinuteSchema,
  openingHoldMinutes: PositiveSessionMinuteSchema,
  openingMaxPositions: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10)),
  semiconductorCandidates: NonEmptyUniqueSymbolsSchema,
  smhLookbackBars: LookbackBarsSchema,
  minSmhMoveBps: PositiveBpsSchema,
  lateWindowStartMinute: SessionMinuteSchema,
  minSessionLengthMinutes: PositiveSessionMinuteSchema,
  lateHoldMinutes: PositiveSessionMinuteSchema,
  fadeSymbols: NonEmptyUniqueSymbolsSchema,
  protectiveStopBps: PositiveBpsSchema,
  dailyLossHaltBps: PositiveBpsSchema,
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    if (policy.openingWindowStartMinute > policy.openingWindowEndMinute) {
      issues.push({
        path: ['openingWindowStartMinute'],
        issue: 'openingWindowStartMinute must not exceed openingWindowEndMinute',
      })
    }
    if (policy.openingWindowEndMinute >= policy.lateWindowStartMinute) {
      issues.push({
        path: ['lateWindowStartMinute'],
        issue: 'lateWindowStartMinute must strictly follow openingWindowEndMinute for non-overlapping sleeves',
      })
    }
    if (policy.openingWindowStartMinute < policy.iwmLookbackBars) {
      issues.push({
        path: ['openingWindowStartMinute'],
        issue: 'openingWindowStartMinute must be >= iwmLookbackBars',
      })
    }
    if (policy.lateWindowStartMinute < policy.smhLookbackBars) {
      issues.push({
        path: ['lateWindowStartMinute'],
        issue: 'lateWindowStartMinute must be >= smhLookbackBars',
      })
    }
    if (policy.openingMaxPositions > policy.semiconductorCandidates.length) {
      issues.push({
        path: ['openingMaxPositions'],
        issue: 'openingMaxPositions must not exceed semiconductorCandidates length',
      })
    }
    return issues
  }),
)
export type CrossSymbolSessionLeadLagPolicy = typeof CrossSymbolSessionLeadLagPolicySchema.Type

export const defaultCrossSymbolSessionLeadLagPolicy: CrossSymbolSessionLeadLagPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-cross-symbol-session-leadlag-policy.v1',
  broadRiskLeaderSymbol: 'IWM',
  sectorLeaderSymbol: 'SMH',
  iwmLookbackBars: 15,
  minIwmMoveBps: 20,
  openingWindowStartMinute: 15,
  openingWindowEndMinute: 60,
  openingHoldMinutes: 30,
  openingMaxPositions: 4,
  semiconductorCandidates: Object.freeze(['AMD', 'AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA']),
  smhLookbackBars: 45,
  minSmhMoveBps: 60,
  lateWindowStartMinute: 240,
  minSessionLengthMinutes: 257,
  lateHoldMinutes: 15,
  fadeSymbols: Object.freeze(['NVDA', 'AMD', 'MU', 'INTC']),
  protectiveStopBps: 200,
  dailyLossHaltBps: 500,
})

export const CrossSymbolCloseBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  barStartAt: UtcSourceTimestampSchema,
  closePriceMicros: PositiveMicrosSchema,
})
export type CrossSymbolCloseBar = typeof CrossSymbolCloseBarSchema.Type

export const MultiSymbolOverlayInputSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(CrossSymbolLeadLagSide),
  evaluatedAt: UtcSourceTimestampSchema,
  bars: Schema.Array(CrossSymbolCloseBarSchema),
  clusterPeerSymbols: NonEmptyUniqueSymbolsSchema,
})
export type MultiSymbolOverlayInput = typeof MultiSymbolOverlayInputSchema.Type

export const MultiSymbolOverlayDecisionSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-multi-symbol-leadlag-overlay-decision.v1'),
  policyHash: Sha256Schema,
  admitted: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(CrossSymbolLeadLagRejectionReason)),
  signedBroadRiskFastBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  signedSectorFastBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  signedLaggardGapBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  signedExhaustionRunupBpsTrunc: Schema.NullOr(SignedMicrosSchema),
})
export type MultiSymbolOverlayDecision = typeof MultiSymbolOverlayDecisionSchema.Type

export const SessionBarSeriesSchema = Schema.Struct({
  symbol: SymbolSchema,
  /** Close price micros indexed by minute offset from 09:30 ET; null denotes a missing bar. */
  closesMicros: Schema.Array(Schema.NullOr(PositiveMicrosSchema)),
})
export type SessionBarSeries = typeof SessionBarSeriesSchema.Type

export const CrossSymbolSessionSnapshotSchema = Schema.Struct({
  minuteIndex: SessionMinuteSchema,
  sessionLengthMinutes: PositiveSessionMinuteSchema,
  realizedDailyLossBps: NonNegativeIntegerSchema,
  series: Schema.Array(SessionBarSeriesSchema),
})
export type CrossSymbolSessionSnapshot = typeof CrossSymbolSessionSnapshotSchema.Type

export const CrossSymbolLeadLagProposalSchema = Schema.Struct({
  sleeve: Schema.Enum(CrossSymbolLeadLagSleeve),
  symbol: SymbolSchema,
  side: Schema.Enum(CrossSymbolLeadLagSide),
  signalMinute: SessionMinuteSchema,
  holdMinutes: PositiveSessionMinuteSchema,
  protectiveStopBps: PositiveBpsSchema,
  leaderReturnBpsTrunc: SignedMicrosSchema,
  symbolReturnBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  rank: PositiveIntegerSchema,
})
export type CrossSymbolLeadLagProposal = typeof CrossSymbolLeadLagProposalSchema.Type

const decodeMultiPolicy = Schema.decodeUnknownResult(MultiSymbolLeadLagOverlayPolicySchema, strictParseOptions)
const decodeSessionPolicy = Schema.decodeUnknownResult(CrossSymbolSessionLeadLagPolicySchema, strictParseOptions)
const decodeOverlayInput = Schema.decodeUnknownResult(MultiSymbolOverlayInputSchema, strictParseOptions)
const decodeSessionSnapshot = Schema.decodeUnknownResult(CrossSymbolSessionSnapshotSchema, strictParseOptions)

export const multiSymbolLeadLagOverlayPolicyHash = (
  policy: MultiSymbolLeadLagOverlayPolicy = defaultMultiSymbolLeadLagOverlayPolicy,
): Result.Result<string, JevContractError> =>
  decodeMultiPolicy(policy).pipe(
    Result.flatMap((decoded) => canonicalHashV1Result(decoded)),
    Result.mapError(
      (cause) => new JevContractError({ message: 'Unable to validate or hash multi-symbol overlay policy', cause }),
    ),
  )

export const crossSymbolSessionLeadLagPolicyHash = (
  policy: CrossSymbolSessionLeadLagPolicy = defaultCrossSymbolSessionLeadLagPolicy,
): Result.Result<string, JevContractError> =>
  decodeSessionPolicy(policy).pipe(
    Result.flatMap((decoded) => canonicalHashV1Result(decoded)),
    Result.mapError(
      (cause) => new JevContractError({ message: 'Unable to validate or hash session lead-lag policy', cause }),
    ),
  )

const signedReturnBpsTrunc = (startMicros: bigint, endMicros: bigint, side: CrossSymbolLeadLagSide): bigint => {
  const delta = side === CrossSymbolLeadLagSide.Long ? endMicros - startMicros : startMicros - endMicros
  return (delta * BPS_SCALE) / startMicros
}

const rawReturnBpsTrunc = (startMicros: bigint, endMicros: bigint): bigint =>
  ((endMicros - startMicros) * BPS_SCALE) / startMicros

const completedBarsForSymbol = (
  bars: readonly CrossSymbolCloseBar[],
  symbol: string,
  evaluatedAt: string,
  barDurationNanos: bigint,
): readonly CrossSymbolCloseBar[] => {
  const evaluatedNanos = intradayInstantNanos(evaluatedAt)
  const completed: CrossSymbolCloseBar[] = []
  for (const bar of bars) {
    if (bar.symbol !== symbol) continue
    const barEndNanos = intradayInstantNanos(bar.barStartAt) + barDurationNanos
    if (barEndNanos <= evaluatedNanos) {
      completed.push(bar)
    }
  }
  completed.sort((left, right) => compareIntradayInstants(left.barStartAt, right.barStartAt))
  return completed
}

const exactLookbackPair = (
  completed: readonly CrossSymbolCloseBar[],
  lookbackBars: number,
  barDurationNanos: bigint,
): { readonly startMicros: bigint; readonly endMicros: bigint } | null => {
  if (completed.length < 2) return null
  const endBar = completed[completed.length - 1]
  if (endBar === undefined) return null
  const endStartNanos = intradayInstantNanos(endBar.barStartAt)
  const targetStartNanos = endStartNanos - BigInt(lookbackBars) * barDurationNanos
  let startBar: CrossSymbolCloseBar | undefined
  for (let index = completed.length - 2; index >= 0; index -= 1) {
    const candidate = completed[index]
    if (candidate === undefined) continue
    const candNanos = intradayInstantNanos(candidate.barStartAt)
    if (candNanos === targetStartNanos) {
      startBar = candidate
      break
    }
    if (candNanos < targetStartNanos) {
      break
    }
  }
  if (startBar === undefined) return null
  return {
    startMicros: BigInt(startBar.closePriceMicros),
    endMicros: BigInt(endBar.closePriceMicros),
  }
}

/**
 * Pure exact-BigInt multi-symbol causal lead-lag proposal overlay.
 *
 * Strictly filters bars to `barStartAt + barDurationMs <= evaluatedAt`, preventing any lookahead.
 * Evaluates three independently motivated cross-symbol gates:
 * 1. Dual fast benchmark headwind (`side * r_IWM(fast) < 0` AND `side * r_SMH(fast) < 0`).
 * 2. Overextended chase relative to leave-one-out cluster peers (`side * (r_cluster - r_stock) < minLaggardGapBps`).
 * 3. Broad-index exhaustion run-up (`side * r_QQQ(exhaustion) > maxExhaustionRunupBps`).
 */
export const evaluateMultiSymbolLeadLagOverlay = (
  input: MultiSymbolOverlayInput,
  policy: MultiSymbolLeadLagOverlayPolicy = defaultMultiSymbolLeadLagOverlayPolicy,
): MultiSymbolOverlayDecision => {
  const decodedPolicy = decodeMultiPolicy(policy)
  if (Result.isFailure(decodedPolicy)) {
    return {
      schemaVersion: 'bayn.jev-multi-symbol-leadlag-overlay-decision.v1',
      policyHash: '0'.repeat(64),
      admitted: false,
      rejectionReasons: [CrossSymbolLeadLagRejectionReason.InvalidPolicy],
      signedBroadRiskFastBpsTrunc: null,
      signedSectorFastBpsTrunc: null,
      signedLaggardGapBpsTrunc: null,
      signedExhaustionRunupBpsTrunc: null,
    }
  }
  const activePolicy = decodedPolicy.success
  const hashResult = canonicalHashV1Result(activePolicy)
  if (Result.isFailure(hashResult)) {
    return {
      schemaVersion: 'bayn.jev-multi-symbol-leadlag-overlay-decision.v1',
      policyHash: '0'.repeat(64),
      admitted: false,
      rejectionReasons: [CrossSymbolLeadLagRejectionReason.InvalidPolicy],
      signedBroadRiskFastBpsTrunc: null,
      signedSectorFastBpsTrunc: null,
      signedLaggardGapBpsTrunc: null,
      signedExhaustionRunupBpsTrunc: null,
    }
  }
  const policyHash = hashResult.success

  const decodedInput = decodeOverlayInput(input)
  if (Result.isFailure(decodedInput)) {
    return {
      schemaVersion: 'bayn.jev-multi-symbol-leadlag-overlay-decision.v1',
      policyHash,
      admitted: false,
      rejectionReasons: [CrossSymbolLeadLagRejectionReason.InvalidInput],
      signedBroadRiskFastBpsTrunc: null,
      signedSectorFastBpsTrunc: null,
      signedLaggardGapBpsTrunc: null,
      signedExhaustionRunupBpsTrunc: null,
    }
  }
  const data = decodedInput.success
  const barDurationNanos = millisecondsAsNanos(activePolicy.barDurationMs)

  const symbolRet = (sym: string, lookback: number): bigint | null => {
    const completed = completedBarsForSymbol(data.bars, sym, data.evaluatedAt, barDurationNanos)
    const pair = exactLookbackPair(completed, lookback, barDurationNanos)
    if (pair === null) return null
    return signedReturnBpsTrunc(pair.startMicros, pair.endMicros, data.side)
  }

  const broadFast = symbolRet(activePolicy.broadRiskLeaderSymbol, activePolicy.fastLookbackBars)
  const sectorFast = symbolRet(activePolicy.sectorLeaderSymbol, activePolicy.fastLookbackBars)
  const exhaustion = symbolRet(activePolicy.exhaustionBenchmarkSymbol, activePolicy.exhaustionLookbackBars)
  const ownLag = symbolRet(data.symbol, activePolicy.laggardLookbackBars)

  const peerReturns: bigint[] = []
  for (const peer of data.clusterPeerSymbols) {
    if (peer === data.symbol) continue
    const ret = symbolRet(peer, activePolicy.laggardLookbackBars)
    if (ret !== null) peerReturns.push(ret)
  }
  const clusterLag =
    peerReturns.length > 0 ? peerReturns.reduce((acc, value) => acc + value, 0n) / BigInt(peerReturns.length) : null
  const laggardGap = clusterLag !== null && ownLag !== null ? clusterLag - ownLag : null

  const reasons: CrossSymbolLeadLagRejectionReason[] = []
  const missingAny = broadFast === null || sectorFast === null || exhaustion === null || laggardGap === null
  if (missingAny && activePolicy.missingDataBehavior === CrossSymbolMissingDataBehavior.FailClosed) {
    reasons.push(CrossSymbolLeadLagRejectionReason.MissingBenchmarkData)
  }

  if (activePolicy.rejectDualFastHeadwind && broadFast !== null && sectorFast !== null) {
    if (broadFast < 0n && sectorFast < 0n) {
      reasons.push(CrossSymbolLeadLagRejectionReason.DualFastHeadwind)
    }
  }
  if (laggardGap !== null && laggardGap < BigInt(activePolicy.minLaggardGapBps)) {
    reasons.push(CrossSymbolLeadLagRejectionReason.OverextendedChase)
  }
  if (exhaustion !== null && exhaustion > BigInt(activePolicy.maxExhaustionRunupBps)) {
    reasons.push(CrossSymbolLeadLagRejectionReason.ExhaustionRunup)
  }

  return {
    schemaVersion: 'bayn.jev-multi-symbol-leadlag-overlay-decision.v1',
    policyHash,
    admitted: reasons.length === 0,
    rejectionReasons: reasons,
    signedBroadRiskFastBpsTrunc: broadFast !== null ? broadFast.toString() : null,
    signedSectorFastBpsTrunc: sectorFast !== null ? sectorFast.toString() : null,
    signedLaggardGapBpsTrunc: laggardGap !== null ? laggardGap.toString() : null,
    signedExhaustionRunupBpsTrunc: exhaustion !== null ? exhaustion.toString() : null,
  }
}

const causalCloseAt = (
  seriesMap: ReadonlyMap<string, readonly (string | null)[]>,
  symbol: string,
  minuteIndex: number,
): bigint | null => {
  const closes = seriesMap.get(symbol)
  if (closes === undefined || minuteIndex < 0) return null
  const ceiling = Math.min(minuteIndex, closes.length - 1)
  for (let index = ceiling; index >= 0; index -= 1) {
    const value = closes[index]
    if (value !== undefined && value !== null) {
      return BigInt(value)
    }
  }
  return null
}

/**
 * Pure deterministic evaluator for the two-sleeve cross-symbol lead-lag session generator (A + C).
 * Strictly reads bars at indices `<= snapshot.minuteIndex` and never inspects future bars.
 */
export const evaluateCrossSymbolSessionLeadLag = (
  snapshot: CrossSymbolSessionSnapshot,
  policy: CrossSymbolSessionLeadLagPolicy = defaultCrossSymbolSessionLeadLagPolicy,
): Result.Result<readonly CrossSymbolLeadLagProposal[], JevContractError> =>
  Result.gen(function* () {
    const activePolicy = yield* decodeSessionPolicy(policy).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid session lead-lag policy', cause })),
    )
    const data = yield* decodeSessionSnapshot(snapshot).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid session lead-lag snapshot', cause })),
    )

    if (data.realizedDailyLossBps >= activePolicy.dailyLossHaltBps) {
      return []
    }
    if (data.minuteIndex >= data.sessionLengthMinutes - 5) {
      return []
    }

    const seriesMap = new Map<string, readonly (string | null)[]>()
    for (const entry of data.series) {
      seriesMap.set(entry.symbol, entry.closesMicros)
    }

    const m = data.minuteIndex

    // Sleeve A: Opening-Hour IWM Leadership -> 4 Most-Lagging High-Beta Semiconductors
    if (m >= activePolicy.openingWindowStartMinute && m <= activePolicy.openingWindowEndMinute) {
      const iwmEnd = causalCloseAt(seriesMap, activePolicy.broadRiskLeaderSymbol, m)
      const iwmStart = causalCloseAt(seriesMap, activePolicy.broadRiskLeaderSymbol, m - activePolicy.iwmLookbackBars)
      if (iwmStart !== null && iwmEnd !== null) {
        const iwmRetBps = rawReturnBpsTrunc(iwmStart, iwmEnd)
        const absIwm = iwmRetBps < 0n ? -iwmRetBps : iwmRetBps
        if (absIwm >= BigInt(activePolicy.minIwmMoveBps)) {
          const side = iwmRetBps > 0n ? CrossSymbolLeadLagSide.Long : CrossSymbolLeadLagSide.Short
          const ranked: {
            readonly symbol: string
            readonly signedRet: bigint
            readonly rawRet: bigint
          }[] = []
          for (const sym of activePolicy.semiconductorCandidates) {
            const symEnd = causalCloseAt(seriesMap, sym, m)
            const symStart = causalCloseAt(seriesMap, sym, m - activePolicy.iwmLookbackBars)
            if (symStart === null || symEnd === null) continue
            ranked.push({
              symbol: sym,
              signedRet: signedReturnBpsTrunc(symStart, symEnd, side),
              rawRet: rawReturnBpsTrunc(symStart, symEnd),
            })
          }
          ranked.sort((left, right) => {
            if (left.signedRet < right.signedRet) return -1
            if (left.signedRet > right.signedRet) return 1
            return left.symbol.localeCompare(right.symbol)
          })
          return ranked.slice(0, activePolicy.openingMaxPositions).map((item, idx) => ({
            sleeve: CrossSymbolLeadLagSleeve.OpeningIwmLaggardCatchup,
            symbol: item.symbol,
            side,
            signalMinute: m,
            holdMinutes: activePolicy.openingHoldMinutes,
            protectiveStopBps: activePolicy.protectiveStopBps,
            leaderReturnBpsTrunc: iwmRetBps.toString(),
            symbolReturnBpsTrunc: item.rawRet.toString(),
            rank: idx + 1,
          }))
        }
      }
      return []
    }

    // Sleeve C: Late-Session SMH Overextension Fade (disabled automatically on early-close half-days)
    if (m >= activePolicy.lateWindowStartMinute && data.sessionLengthMinutes >= activePolicy.minSessionLengthMinutes) {
      const smhEnd = causalCloseAt(seriesMap, activePolicy.sectorLeaderSymbol, m)
      const smhStart = causalCloseAt(seriesMap, activePolicy.sectorLeaderSymbol, m - activePolicy.smhLookbackBars)
      if (smhStart !== null && smhEnd !== null) {
        const smhRetBps = rawReturnBpsTrunc(smhStart, smhEnd)
        const absSmh = smhRetBps < 0n ? -smhRetBps : smhRetBps
        if (absSmh >= BigInt(activePolicy.minSmhMoveBps)) {
          const side = smhRetBps > 0n ? CrossSymbolLeadLagSide.Short : CrossSymbolLeadLagSide.Long
          return activePolicy.fadeSymbols.map((sym, idx) => {
            const symEnd = causalCloseAt(seriesMap, sym, m)
            const symStart = causalCloseAt(seriesMap, sym, m - activePolicy.smhLookbackBars)
            const symRet = symStart !== null && symEnd !== null ? rawReturnBpsTrunc(symStart, symEnd).toString() : null
            return {
              sleeve: CrossSymbolLeadLagSleeve.LateSmhOverextensionFade,
              symbol: sym,
              side,
              signalMinute: m,
              holdMinutes: activePolicy.lateHoldMinutes,
              protectiveStopBps: activePolicy.protectiveStopBps,
              leaderReturnBpsTrunc: smhRetBps.toString(),
              symbolReturnBpsTrunc: symRet,
              rank: idx + 1,
            }
          })
        }
      }
    }

    return []
  })
