import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../../contracts'
import { canonicalHashV1Result, sha256 } from '../../hash'
import { freezeEvidence } from '../../immutable-evidence'
import { v52EquityMarketProfile } from '../../jev/markets'
import { v51ProtectiveStopLimitSlippageBps } from '../../jev/v47-equity-policy'
import { strictParseOptions } from '../../schemas'

export const intersessionLiquidityReversalStrategyName = 'intersession-liquidity-reversal' as const
export const intersessionLiquidityReversalSchemaVersion = 'bayn.intersession-liquidity-reversal-policy.v1' as const
export const intersessionLiquidityReversalBehaviorHash = sha256('bayn.intersession-liquidity-reversal.behavior.v1')

const expectedCandidateSymbols = v52EquityMarketProfile.candidateSymbols

const CandidateSymbolsSchema = Schema.Array(Schema.String).check(
  Schema.makeFilter(
    (symbols) =>
      symbols.length === expectedCandidateSymbols.length &&
      symbols.every((symbol, index) => symbol === expectedCandidateSymbols[index]),
    { expected: 'the exact v52EquityMarketProfile candidateSymbols universe (17 symbols, excluding SPY)' },
  ),
)

const commonRules = {
  schemaVersion: intersessionLiquidityReversalSchemaVersion,
  offlineOnly: true,
  marketProfileId: v52EquityMarketProfile.universeId,
  universeSymbolHash: v52EquityMarketProfile.universeSymbolHash,
  candidateSymbols: expectedCandidateSymbols,
  feed: v52EquityMarketProfile.feed,
  positionPolicy: 'equity-long-short',
  atrLookbackSessions: 14,
  minimumAtrSessions: 10,
  minDislocationAtrMultiple: 1.0,
  entryMinuteFromOpen: 5,
  flattenBeforeCloseMinutes: 5,
  minimumHoldingMinutes: 10,
  stopAtrMultiple: 1.5,
  minimumStopBps: 50,
  maximumStopBps: 500,
  protectiveStopLimitSlippageBps: v51ProtectiveStopLimitSlippageBps,
  entryLimitSlippageBps: 10,
  maxObservedSpreadBps: 15,
  riskBudgetPerLegBps: 75,
  maxSymbolWeight: 0.5,
  maxGrossWeight: 2.5,
  maxNetWeight: 1.667,
  maxBuyingPowerWeight: 4.0,
  shortCollateralMultiple: 1.5,
  maxAggregateOpenRiskBps: 375,
  hardHaltDrawdownBps: 400,
  priorBarVolumeParticipationCap: 0.02,
  minOrderNotionalUsd: 1500,
  minPreScaleNotionalUsd: 2000,
} as const

/**
 * Immutable, offline-only policy schema for ISLR-v1 (Inter-Session Intraday Liquidity-Provision Reversal).
 * Fades prior-session intraday-only dislocations (`|C[d-1]/O[d-1] - 1| / ATR14 >= 1.0`) from 09:35 ET
 * to 15:55 ET (12:55 ET half-days) under V7-compatible risk-parity portfolio caps.
 *
 * Activation remains offline-only until prospective NBBO-anchored shadow/paper evidence accrues.
 */
export const IntersessionLiquidityReversalPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(intersessionLiquidityReversalSchemaVersion),
  offlineOnly: Schema.Literal(true),
  marketProfileId: Schema.Literal(commonRules.marketProfileId),
  universeSymbolHash: Schema.Literal(commonRules.universeSymbolHash),
  candidateSymbols: CandidateSymbolsSchema,
  feed: Schema.Literal(commonRules.feed),
  positionPolicy: Schema.Literal(commonRules.positionPolicy),
  atrLookbackSessions: Schema.Literal(commonRules.atrLookbackSessions),
  minimumAtrSessions: Schema.Literal(commonRules.minimumAtrSessions),
  minDislocationAtrMultiple: Schema.Literal(commonRules.minDislocationAtrMultiple),
  entryMinuteFromOpen: Schema.Literal(commonRules.entryMinuteFromOpen),
  flattenBeforeCloseMinutes: Schema.Literal(commonRules.flattenBeforeCloseMinutes),
  minimumHoldingMinutes: Schema.Literal(commonRules.minimumHoldingMinutes),
  stopAtrMultiple: Schema.Literal(commonRules.stopAtrMultiple),
  minimumStopBps: Schema.Literal(commonRules.minimumStopBps),
  maximumStopBps: Schema.Literal(commonRules.maximumStopBps),
  protectiveStopLimitSlippageBps: Schema.Literal(commonRules.protectiveStopLimitSlippageBps),
  entryLimitSlippageBps: Schema.Literal(commonRules.entryLimitSlippageBps),
  maxObservedSpreadBps: Schema.Literal(commonRules.maxObservedSpreadBps),
  riskBudgetPerLegBps: Schema.Literal(commonRules.riskBudgetPerLegBps),
  maxSymbolWeight: Schema.Literal(commonRules.maxSymbolWeight),
  maxGrossWeight: Schema.Literal(commonRules.maxGrossWeight),
  maxNetWeight: Schema.Literal(commonRules.maxNetWeight),
  maxBuyingPowerWeight: Schema.Literal(commonRules.maxBuyingPowerWeight),
  shortCollateralMultiple: Schema.Literal(commonRules.shortCollateralMultiple),
  maxAggregateOpenRiskBps: Schema.Literal(commonRules.maxAggregateOpenRiskBps),
  hardHaltDrawdownBps: Schema.Literal(commonRules.hardHaltDrawdownBps),
  priorBarVolumeParticipationCap: Schema.Literal(commonRules.priorBarVolumeParticipationCap),
  minOrderNotionalUsd: Schema.Literal(commonRules.minOrderNotionalUsd),
  minPreScaleNotionalUsd: Schema.Literal(commonRules.minPreScaleNotionalUsd),
}).check(
  Schema.makeFilter(
    (policy) =>
      policy.minimumAtrSessions <= policy.atrLookbackSessions &&
      policy.minimumStopBps <= policy.maximumStopBps &&
      policy.maxSymbolWeight <= policy.maxGrossWeight &&
      policy.maxNetWeight <= policy.maxGrossWeight &&
      policy.minOrderNotionalUsd <= policy.minPreScaleNotionalUsd &&
      policy.riskBudgetPerLegBps <= policy.maxAggregateOpenRiskBps,
    { expected: 'internally consistent ISLR-v1 risk, stop, and warmup bounds' },
  ),
)

export type IntersessionLiquidityReversalPolicy = typeof IntersessionLiquidityReversalPolicySchema.Type

export const defaultIntersessionLiquidityReversalPolicy: IntersessionLiquidityReversalPolicy = freezeEvidence({
  ...commonRules,
  candidateSymbols: [...expectedCandidateSymbols],
})

export const decodeIntersessionLiquidityReversalPolicy = (input: unknown) =>
  Schema.decodeUnknownResult(
    IntersessionLiquidityReversalPolicySchema,
    strictParseOptions,
  )(input).pipe(Result.map((policy) => freezeEvidence(policy)))

export const intersessionLiquidityReversalPolicyHash = (policy: IntersessionLiquidityReversalPolicy) =>
  canonicalHashV1Result(policy)

export const intersessionLiquidityReversalIdentity = (policy: IntersessionLiquidityReversalPolicy) =>
  intersessionLiquidityReversalPolicyHash(policy).pipe(
    Result.flatMap((parameterHash) =>
      makeStrategyProtocolHashResult({
        name: intersessionLiquidityReversalStrategyName,
        behaviorHash: intersessionLiquidityReversalBehaviorHash,
        parameterHash,
        parameterSchemaVersion: policy.schemaVersion,
      }).pipe(
        Result.map((protocolHash) =>
          freezeEvidence({
            strategyName: intersessionLiquidityReversalStrategyName,
            schemaVersion: policy.schemaVersion,
            behaviorHash: intersessionLiquidityReversalBehaviorHash,
            parameterHash,
            protocolHash,
          }),
        ),
      ),
    ),
  )
