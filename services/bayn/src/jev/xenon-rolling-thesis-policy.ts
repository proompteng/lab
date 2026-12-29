import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { OBSERVED_P2_RANKING_CONFIG } from '../strategy/xenon-intraday-core/observed-ranking'
import { rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'

export const XenonRollingThesisInvalidationPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.xenon-rolling-thesis-invalidation-policy.v1'),
  scope: Schema.Literal('XENON_P2_ROLLING'),
  checkpointGrid: Schema.Struct({
    firstMinute: Schema.Literal(rollingXenonSchedule.firstMinute),
    intervalMinutes: Schema.Literal(rollingXenonSchedule.intervalMinutes),
    lookbackMinutes: Schema.Literal(rollingXenonSchedule.lookbackMinutes),
    minimumMinutesBeforeFlatten: Schema.Literal(rollingXenonSchedule.minimumMinutesBeforeFlatten),
  }),
  counterDirectionRule: Schema.Literal('OBSERVED_P2_ENTRY_CRITERIA_EXACT'),
  requirePostEntryAdverseMove: Schema.Literal(true),
  requirePostFinalFillCheckpoint: Schema.Literal(true),
  requireFreshTwoSidedIexQuote: Schema.Literal(true),
  requireGrossAndFeeInclusiveLoss: Schema.Literal(true),
  requireStrictNetImprovementOverStopLimit: Schema.Literal(true),
  selection: Schema.Struct({
    minValidUniverseSymbols: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols),
    minBenchmarkReturnBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.minBenchmarkReturnBps),
    maxObservedSpreadBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps),
    minObservedSideTobUsd: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd),
    maxQuoteToBarDriftBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxQuoteToBarDriftBps),
    maxAdverseQuoteDriftBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxAdverseQuoteDriftBps),
    minNetSignalBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.minNetSignalBps),
    minVolNormNetSignal: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.minVolNormNetSignal),
    maxRecentReversalAbsBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxRecentReversalAbsBps),
    maxRecentReversalFraction: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxRecentReversalFraction),
    maxAdverseVwapOffsetBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxAdverseVwapOffsetBps),
  }),
})
export type XenonRollingThesisInvalidationPolicy = typeof XenonRollingThesisInvalidationPolicySchema.Type

export const defaultXenonRollingThesisInvalidationPolicy: XenonRollingThesisInvalidationPolicy = Object.freeze({
  schemaVersion: 'bayn.xenon-rolling-thesis-invalidation-policy.v1' as const,
  scope: 'XENON_P2_ROLLING' as const,
  checkpointGrid: Object.freeze({
    firstMinute: rollingXenonSchedule.firstMinute,
    intervalMinutes: rollingXenonSchedule.intervalMinutes,
    lookbackMinutes: rollingXenonSchedule.lookbackMinutes,
    minimumMinutesBeforeFlatten: rollingXenonSchedule.minimumMinutesBeforeFlatten,
  }),
  counterDirectionRule: 'OBSERVED_P2_ENTRY_CRITERIA_EXACT' as const,
  requirePostEntryAdverseMove: true as const,
  requirePostFinalFillCheckpoint: true as const,
  requireFreshTwoSidedIexQuote: true as const,
  requireGrossAndFeeInclusiveLoss: true as const,
  requireStrictNetImprovementOverStopLimit: true as const,
  selection: Object.freeze({
    minValidUniverseSymbols: OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols,
    minBenchmarkReturnBps: OBSERVED_P2_RANKING_CONFIG.minBenchmarkReturnBps,
    maxObservedSpreadBps: OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps,
    minObservedSideTobUsd: OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd,
    maxQuoteToBarDriftBps: OBSERVED_P2_RANKING_CONFIG.maxQuoteToBarDriftBps,
    maxAdverseQuoteDriftBps: OBSERVED_P2_RANKING_CONFIG.maxAdverseQuoteDriftBps,
    minNetSignalBps: OBSERVED_P2_RANKING_CONFIG.minNetSignalBps,
    minVolNormNetSignal: OBSERVED_P2_RANKING_CONFIG.minVolNormNetSignal,
    maxRecentReversalAbsBps: OBSERVED_P2_RANKING_CONFIG.maxRecentReversalAbsBps,
    maxRecentReversalFraction: OBSERVED_P2_RANKING_CONFIG.maxRecentReversalFraction,
    maxAdverseVwapOffsetBps: OBSERVED_P2_RANKING_CONFIG.maxAdverseVwapOffsetBps,
  }),
})

export const v60RollingThesisInvalidationPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(defaultXenonRollingThesisInvalidationPolicy),
)
