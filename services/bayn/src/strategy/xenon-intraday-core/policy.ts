import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../../contracts'
import { canonicalHashV1Result, sha256 } from '../../hash'
import { freezeEvidence } from '../../immutable-evidence'
import { v52EquityMarketProfile } from '../../jev/markets'
import {
  v51ProtectiveStopLimitSlippageBps,
  v53PortfolioRiskPolicy,
  v54PortfolioRiskPolicy,
} from '../../jev/v47-equity-policy'
import { strictParseOptions } from '../../schemas'

export const xenonIntradayCoreStrategyName = 'xenon-intraday-core' as const
export const XENON_BASE_RISK_MULTIPLIER = 1 as const
export const XENON_TRIPLE_RISK_MULTIPLIER = 3 as const
export type XenonRiskMultiplier = typeof XENON_BASE_RISK_MULTIPLIER | typeof XENON_TRIPLE_RISK_MULTIPLIER

export interface XenonEffectiveSizingLimits {
  readonly riskMultiplier: XenonRiskMultiplier
  readonly riskBudgetBps: number
  readonly f1EquityCapUsd: number
  readonly p2EquityCapUsd: number
  readonly f3EquityCapUsd: number
  readonly etfCapUsd: number
  readonly f1NetBudgetEquityFraction: number
  readonly f1GrossBudgetEquityFraction: number
  readonly f3W1bGrossBudgetEquityFraction: number
  readonly f3W1bNetBudgetEquityFraction: number
  readonly p2NetBudgetEquityFraction: number
}

/**
 * Resolves non-compounding runtime sizing limits once from an immutable base policy.
 * Historical policy objects, schemas, and hashes remain unchanged.
 */
export const resolveXenonEffectiveSizingLimits = (
  policy: XenonIntradayCorePolicy,
  riskMultiplier: XenonRiskMultiplier = XENON_BASE_RISK_MULTIPLIER,
): XenonEffectiveSizingLimits =>
  Object.freeze({
    riskMultiplier,
    riskBudgetBps: policy.riskBudgetBps * riskMultiplier,
    f1EquityCapUsd: policy.f1EquityCapUsd * riskMultiplier,
    p2EquityCapUsd: policy.p2EquityCapUsd * riskMultiplier,
    f3EquityCapUsd: policy.f3EquityCapUsd * riskMultiplier,
    etfCapUsd: policy.etfCapUsd * riskMultiplier,
    f1NetBudgetEquityFraction: 0.96 * riskMultiplier,
    f1GrossBudgetEquityFraction: 1.75 * riskMultiplier,
    f3W1bGrossBudgetEquityFraction: 1.75 * riskMultiplier,
    f3W1bNetBudgetEquityFraction: 0.95 * riskMultiplier,
    p2NetBudgetEquityFraction: 0.96 * riskMultiplier,
  })
export const rollingXenonSchedule = Object.freeze({
  firstMinute: 45,
  intervalMinutes: 15,
  lookbackMinutes: 30,
  minimumMinutesBeforeFlatten: 30,
})
export const xenonIntradayCoreSchemaVersion = 'bayn.xenon-intraday-core-policy.v1' as const
export const xenonIntradayCoreBehaviorHash = sha256('bayn.xenon-intraday-core.behavior.v1')

export const XenonIntradayCoreVariantSchema = Schema.Literals(['v2d_2phase', 'v2c_prenoon'])
export type XenonIntradayCoreVariant = typeof XenonIntradayCoreVariantSchema.Type

const commonRules = {
  schemaVersion: xenonIntradayCoreSchemaVersion,
  marketProfileId: v52EquityMarketProfile.universeId,
  universeSymbolHash: v52EquityMarketProfile.universeSymbolHash,
  candidateSymbols: v52EquityMarketProfile.candidateSymbols,
  feed: v52EquityMarketProfile.feed,
  positionPolicy: 'equity-long-short',
  entryClock: 'completed-minute-next-open-only',
  hardFlatBeforeCloseMinutes: 5,
  lookbackSessions: 20,
  atrLookbackSessions: 10,
  dvolLookbackSessions: 10,
  macroMinBps: 12,
  openMinBps: 2,
  preNoonHoldMinutes: 119,
  p2MidHoldMinutes: 149,
  p2MidEntryMinute: 180,
  p2MidExitMinute: 329,
  p2MidMinReturnBps: 3,
  f1StopBps: 150,
  p2StopBps: 150,
  f3StopBps: 300,
  etfStopBps: 150,
  protectiveStopLimitSlippageBps: v51ProtectiveStopLimitSlippageBps,
  breakevenRatchet: null,
  maximumEntryLimitSlippageBps: 10,
  maximumEntryQuoteDriftBps: 10,
  maximumEntryOffsetBps: 10,
  f1EquityCapUsd: 36_000,
  p2EquityCapUsd: 36_000,
  f3EquityCapUsd: 21_000,
  etfCapUsd: 45_000,
  minOrderNotionalUsd: 3_000,
  minTobUsd: 10_000,
  maxSemiHalfSpreadBps: 1.25,
  maxMegaHalfSpreadBps: 1.5,
  maxF3HalfSpreadBps: 2.05,
  volTargetBps: 250,
  volScaleMin: 0.6,
  volScaleMax: 1.0,
  f3AtrMultiplier: 1.95,
  riskBudgetBps: 70,
  enforceTargetWeightCap: true,
  ignoreDisplayedBidSize: true,
  enforceShortBidDepth: false,
  perCycleLimit: 4,
} as const

export const maxRollingXenonMinuteExclusive = (totalMinutes?: number): number =>
  totalMinutes === undefined
    ? commonRules.p2MidExitMinute
    : Math.min(
        commonRules.p2MidExitMinute,
        totalMinutes - commonRules.hardFlatBeforeCloseMinutes - rollingXenonSchedule.minimumMinutesBeforeFlatten,
      )

export const isRollingXenonMinute = (minute: number, totalMinutes?: number) =>
  minute >= rollingXenonSchedule.firstMinute &&
  minute < maxRollingXenonMinuteExclusive(totalMinutes) &&
  minute % rollingXenonSchedule.intervalMinutes === 0

export const xenonFlattenMinute = (totalMinutes: number): number =>
  totalMinutes - commonRules.hardFlatBeforeCloseMinutes

export const xenonP2ExitMinute = (totalMinutes: number): number =>
  Math.min(commonRules.p2MidExitMinute, xenonFlattenMinute(totalMinutes) - 5)

const XENON_WAVE_BASE_HOLD_BY_TAG: Readonly<Record<string, number>> = Object.freeze({
  F1_DIR_SEMI: commonRules.preNoonHoldMinutes,
  F1_DIR_ETF: commonRules.preNoonHoldMinutes,
  F1_MEGA_HEDGE: commonRules.preNoonHoldMinutes,
  F3_W1A_L: commonRules.preNoonHoldMinutes,
  F3_W1A_S: commonRules.preNoonHoldMinutes,
  F3_W1B_ETF: 90,
  P2_MID_SEMI: commonRules.p2MidHoldMinutes,
  P2_MID_MEGA: commonRules.p2MidHoldMinutes,
  P2_MID_ETF: commonRules.p2MidHoldMinutes,
})

const XENON_ROLLING_HOLD_TAGS: ReadonlySet<string> = new Set(['P2_MID_SEMI', 'P2_MID_MEGA', 'P2_MID_ETF'])

export const xenonWaveBaseHoldMinutes = (tag: string): number => {
  const hold = XENON_WAVE_BASE_HOLD_BY_TAG[tag]
  if (hold === undefined) {
    throw new RangeError(`Unknown Xenon order tag: ${tag}`)
  }
  return hold
}

export const effectiveXenonHoldMinutes = (input: {
  readonly tag: string
  readonly effectiveMinute: number
  readonly totalMinutes: number
}): number => {
  const baseHold = xenonWaveBaseHoldMinutes(input.tag)
  if (!Number.isInteger(input.effectiveMinute) || !Number.isInteger(input.totalMinutes) || input.totalMinutes <= 0) {
    return 0
  }
  const exitMinute = XENON_ROLLING_HOLD_TAGS.has(input.tag)
    ? xenonP2ExitMinute(input.totalMinutes)
    : xenonFlattenMinute(input.totalMinutes) - 1
  return Math.max(0, Math.min(baseHold, exitMinute - input.effectiveMinute))
}

const expectedCandidateSymbols = v52EquityMarketProfile.candidateSymbols

const CandidateSymbolsSchema = Schema.Array(Schema.String).check(
  Schema.makeFilter(
    (symbols) =>
      symbols.length === expectedCandidateSymbols.length &&
      symbols.every((symbol, index) => symbol === expectedCandidateSymbols[index]),
    { expected: 'the exact v52EquityMarketProfile candidateSymbols universe (17 symbols, excluding SPY)' },
  ),
)

export const XenonIntradayCorePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(xenonIntradayCoreSchemaVersion),
  variant: XenonIntradayCoreVariantSchema,
  enableP2Mid: Schema.Boolean,
  maximumHoldingMinutes: Schema.Literals([119, 149]),
  entryMaxMinutesFromOpen: Schema.Literals([150, 186]),
  marketProfileId: Schema.Literal(commonRules.marketProfileId),
  universeSymbolHash: Schema.Literal(commonRules.universeSymbolHash),
  candidateSymbols: CandidateSymbolsSchema,
  feed: Schema.Literal(commonRules.feed),
  positionPolicy: Schema.Literal(commonRules.positionPolicy),
  entryClock: Schema.Literal(commonRules.entryClock),
  hardFlatBeforeCloseMinutes: Schema.Literal(commonRules.hardFlatBeforeCloseMinutes),
  lookbackSessions: Schema.Literal(commonRules.lookbackSessions),
  atrLookbackSessions: Schema.Literal(commonRules.atrLookbackSessions),
  dvolLookbackSessions: Schema.Literal(commonRules.dvolLookbackSessions),
  macroMinBps: Schema.Literal(commonRules.macroMinBps),
  openMinBps: Schema.Literal(commonRules.openMinBps),
  preNoonHoldMinutes: Schema.Literal(commonRules.preNoonHoldMinutes),
  p2MidHoldMinutes: Schema.Literal(commonRules.p2MidHoldMinutes),
  p2MidEntryMinute: Schema.Literal(commonRules.p2MidEntryMinute),
  p2MidExitMinute: Schema.Literal(commonRules.p2MidExitMinute),
  p2MidMinReturnBps: Schema.Literal(commonRules.p2MidMinReturnBps),
  f1StopBps: Schema.Literal(commonRules.f1StopBps),
  p2StopBps: Schema.Literal(commonRules.p2StopBps),
  f3StopBps: Schema.Literal(commonRules.f3StopBps),
  etfStopBps: Schema.Literal(commonRules.etfStopBps),
  protectiveStopLimitSlippageBps: Schema.Literal(commonRules.protectiveStopLimitSlippageBps),
  breakevenRatchet: Schema.Null,
  maximumEntryLimitSlippageBps: Schema.Literal(commonRules.maximumEntryLimitSlippageBps),
  maximumEntryQuoteDriftBps: Schema.Literal(commonRules.maximumEntryQuoteDriftBps),
  maximumEntryOffsetBps: Schema.Literal(commonRules.maximumEntryOffsetBps),
  f1EquityCapUsd: Schema.Literal(commonRules.f1EquityCapUsd),
  p2EquityCapUsd: Schema.Literal(commonRules.p2EquityCapUsd),
  f3EquityCapUsd: Schema.Literal(commonRules.f3EquityCapUsd),
  etfCapUsd: Schema.Literal(commonRules.etfCapUsd),
  minOrderNotionalUsd: Schema.Literal(commonRules.minOrderNotionalUsd),
  minTobUsd: Schema.Literal(commonRules.minTobUsd),
  maxSemiHalfSpreadBps: Schema.Literal(commonRules.maxSemiHalfSpreadBps),
  maxMegaHalfSpreadBps: Schema.Literal(commonRules.maxMegaHalfSpreadBps),
  maxF3HalfSpreadBps: Schema.Literal(commonRules.maxF3HalfSpreadBps),
  volTargetBps: Schema.Literal(commonRules.volTargetBps),
  volScaleMin: Schema.Literal(commonRules.volScaleMin),
  volScaleMax: Schema.Literal(commonRules.volScaleMax),
  f3AtrMultiplier: Schema.Literal(commonRules.f3AtrMultiplier),
  riskBudgetBps: Schema.Literal(commonRules.riskBudgetBps),
  enforceTargetWeightCap: Schema.Literal(commonRules.enforceTargetWeightCap),
  ignoreDisplayedBidSize: Schema.Literal(commonRules.ignoreDisplayedBidSize),
  enforceShortBidDepth: Schema.Literal(commonRules.enforceShortBidDepth),
  perCycleLimit: Schema.Literal(commonRules.perCycleLimit),
}).check(
  Schema.makeFilter(
    (policy) =>
      (policy.variant === 'v2d_2phase' &&
        policy.enableP2Mid === true &&
        policy.maximumHoldingMinutes === 149 &&
        policy.entryMaxMinutesFromOpen === 186) ||
      (policy.variant === 'v2c_prenoon' &&
        policy.enableP2Mid === false &&
        policy.maximumHoldingMinutes === 119 &&
        policy.entryMaxMinutesFromOpen === 150),
    { expected: 'variant-consistent P2_MID toggle, holding cap, and entry window' },
  ),
)

export type XenonIntradayCorePolicy = typeof XenonIntradayCorePolicySchema.Type

export const defaultXenonFrozenRankingInputs: Readonly<
  Record<(typeof v52EquityMarketProfile.candidateSymbols)[number], readonly [baseHalfSpreadBps: number, tobUsd: number]>
> = Object.freeze({
  AAPL: [0.85, 45_000],
  AMD: [1.5, 25_000],
  AMZN: [1.25, 30_000],
  AVGO: [1.25, 28_000],
  COHR: [2.5, 15_000],
  GOOGL: [1.25, 30_000],
  INTC: [1.25, 35_000],
  IWM: [0.4, 180_000],
  META: [2, 35_000],
  MRVL: [2.5, 15_000],
  MSFT: [1.35, 35_000],
  MU: [2, 20_000],
  NFLX: [1.25, 30_000],
  NVDA: [0.85, 45_000],
  QQQ: [0.4, 180_000],
  SMH: [1.25, 35_000],
  TSLA: [1.5, 28_000],
})

export const xenonPortfolioRiskProfiles = freezeEvidence({
  v53: v53PortfolioRiskPolicy,
  v54: v54PortfolioRiskPolicy,
})

export const defaultXenonIntradayCorePolicy: XenonIntradayCorePolicy = freezeEvidence({
  ...commonRules,
  variant: 'v2d_2phase',
  enableP2Mid: true,
  maximumHoldingMinutes: 149,
  entryMaxMinutesFromOpen: 186,
})

export const prenoonXenonIntradayCorePolicy: XenonIntradayCorePolicy = freezeEvidence({
  ...commonRules,
  variant: 'v2c_prenoon',
  enableP2Mid: false,
  maximumHoldingMinutes: 119,
  entryMaxMinutesFromOpen: 150,
})

export const decodeXenonIntradayCorePolicy = (input: unknown) =>
  Schema.decodeUnknownResult(
    XenonIntradayCorePolicySchema,
    strictParseOptions,
  )(input).pipe(Result.map((policy) => freezeEvidence(policy)))

export const makeXenonIntradayCorePolicy = (variant: XenonIntradayCoreVariant = 'v2d_2phase') =>
  decodeXenonIntradayCorePolicy(
    variant === 'v2d_2phase' ? defaultXenonIntradayCorePolicy : prenoonXenonIntradayCorePolicy,
  )

export const xenonIntradayCorePolicyHash = (policy: XenonIntradayCorePolicy) => canonicalHashV1Result(policy)

export const xenonIntradayCoreIdentity = (policy: XenonIntradayCorePolicy) =>
  xenonIntradayCorePolicyHash(policy).pipe(
    Result.flatMap((parameterHash) =>
      makeStrategyProtocolHashResult({
        name: xenonIntradayCoreStrategyName,
        behaviorHash: xenonIntradayCoreBehaviorHash,
        parameterHash,
        parameterSchemaVersion: policy.schemaVersion,
      }).pipe(
        Result.map((protocolHash) =>
          freezeEvidence({
            strategyName: xenonIntradayCoreStrategyName,
            schemaVersion: policy.schemaVersion,
            variant: policy.variant,
            behaviorHash: xenonIntradayCoreBehaviorHash,
            parameterHash,
            protocolHash,
          }),
        ),
      ),
    ),
  )
