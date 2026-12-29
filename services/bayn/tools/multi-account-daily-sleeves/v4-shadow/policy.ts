import { Result } from 'effect'

import { candidateJevProtocolV54Document, decodeJevProtocol, defaultJevProtocolDocument } from '@/src/jev/protocol'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import { intradayAlphaBenchmarkSymbol, intradayAlphaV4CandidateSymbols } from '@/src/strategy/intraday-alpha/constants'
import {
  decodeIntradayAlphaV4Policy,
  intradayAlphaStrategyIdentity,
  makeIntradayAlphaV4Policy,
} from '@/src/strategy/intraday-alpha/policy'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { quoteWindowMs } from '../intraday-shadow/data'
import { digest, type V4ShadowVariantConfig } from './types'

export const v4ShadowService = 'BaynV4Shadow' as const
export const v4ShadowKey = 'iex' as const

export const historySessionsLimit = 20
export const priorCalendarSessionsNeeded = 15
export const shadowAccountId = 'bayn-v4-shadow-93k'

export const sharedProtocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
export const v4ShadowCanonicalPolicy = Result.getOrThrow(
  decodeIntradayAlphaV4Policy(makeIntradayAlphaV4Policy(sharedProtocol)),
)
const v4Identity = Result.getOrThrow(intradayAlphaStrategyIdentity(v4ShadowCanonicalPolicy))
export const v4AllSymbols: readonly string[] = Object.freeze(
  [...new Set([...intradayAlphaV4CandidateSymbols, intradayAlphaBenchmarkSymbol])].sort(),
)

const canonicalSleeve1Config = Object.freeze({
  enabled: true,
  bandMultiplier: v4ShadowCanonicalPolicy.noiseArea.bandMultiplier as 1.2 | 1.4,
  sleeveGrossWeight: v4ShadowCanonicalPolicy.noiseArea.sleeveGrossWeight,
  maximumWeightPerLeg: v4ShadowCanonicalPolicy.noiseArea.maximumWeightPerLeg,
  maxEntriesPerSymbolPerSession: v4ShadowCanonicalPolicy.noiseArea.maxEntriesPerSymbolPerSession,
  stopAtrMultiple: v4ShadowCanonicalPolicy.noiseArea.stopAtrMultiple,
  minimumStopBps: v4ShadowCanonicalPolicy.noiseArea.minimumStopBps,
  maximumStopBps: v4ShadowCanonicalPolicy.noiseArea.maximumStopBps,
  stopLimitAtrMultiple: v4ShadowCanonicalPolicy.noiseArea.stopLimitAtrMultiple,
  minimumStopLimitBps: v4ShadowCanonicalPolicy.noiseArea.minimumStopLimitBps,
  maximumStopLimitBps: v4ShadowCanonicalPolicy.noiseArea.maximumStopLimitBps,
  profitTargetBps: v4ShadowCanonicalPolicy.noiseArea.profitTargetBps,
  oppositeBandExit: true,
  flattenBeforeCloseMinutes: v4ShadowCanonicalPolicy.noiseArea.flattenBeforeCloseMinutes,
  lastEntryMinutesBeforeClose: v4ShadowCanonicalPolicy.noiseArea.lastEntryMinutesBeforeClose,
})

const canonicalRev = v4ShadowCanonicalPolicy.afternoonReversion

export const defaultV4ShadowVariant: V4ShadowVariantConfig = Object.freeze({
  id: 'v4-baseline',
  kind: 'production-v4',
  equitySymbols: v4ShadowCanonicalPolicy.equitySymbols,
  shadowEquityMicros: '93000000000',
  maxSymbolNotionalMicros: '40000000000',
  maxGrossNotionalMicros: '180000000000',
  entryCollarBps: v4ShadowCanonicalPolicy.entryLimitSlippageBps,
  sleeve1: canonicalSleeve1Config,
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1330',
      minimumSessionMinutes: canonicalRev.minimumSessionMinutes as 210 | 390,
      entryStartMinuteFromOpen: canonicalRev.entryStartMinuteFromOpen,
      entryEndMinuteFromOpen: canonicalRev.entryEndMinuteFromOpen,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: canonicalRev.targetPairs,
      sideGrossWeight: canonicalRev.sideGrossWeight,
      maximumWeightPerLeg: canonicalRev.maximumWeightPerLeg,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

export const v4TwoPairScaledVariant: V4ShadowVariantConfig = Object.freeze({
  id: 'v4-2pair-130',
  kind: 'parameterized-v5',
  equitySymbols: v4ShadowCanonicalPolicy.equitySymbols,
  shadowEquityMicros: '93000000000',
  maxSymbolNotionalMicros: '40000000000',
  maxGrossNotionalMicros: '180000000000',
  entryCollarBps: v4ShadowCanonicalPolicy.entryLimitSlippageBps,
  sleeve1: canonicalSleeve1Config,
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1330',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: canonicalRev.entryStartMinuteFromOpen,
      entryEndMinuteFromOpen: canonicalRev.entryEndMinuteFromOpen,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.65,
      maximumWeightPerLeg: 0.43,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

export const v4StaggeredTwoPairVariant: V4ShadowVariantConfig = Object.freeze({
  id: 'v4-staggered-2pair',
  kind: 'parameterized-v5',
  equitySymbols: v4ShadowCanonicalPolicy.equitySymbols,
  shadowEquityMicros: '93000000000',
  maxSymbolNotionalMicros: '40000000000',
  maxGrossNotionalMicros: '180000000000',
  entryCollarBps: v4ShadowCanonicalPolicy.entryLimitSlippageBps,
  sleeve1: canonicalSleeve1Config,
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1330',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: canonicalRev.entryStartMinuteFromOpen,
      entryEndMinuteFromOpen: canonicalRev.entryEndMinuteFromOpen,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.325,
      maximumWeightPerLeg: 0.25,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
    Object.freeze({
      turnId: 'afternoon-1430',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: 299,
      entryEndMinuteFromOpen: 304,
      flattenMinuteFromOpen: canonicalRev.flattenMinuteFromOpen,
      minimumSessionBars: 240,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.325,
      maximumWeightPerLeg: 0.25,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: canonicalRev.protectiveStopBps,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

// Isolate the final hour on Jev's single names. One decision after the 14:59 bar,
// with at most a quarter of the independent shadow balance on each leg.
export const jevPowerHourVariant: V4ShadowVariantConfig = Object.freeze({
  ...v4TwoPairScaledVariant,
  id: 'jev-power-hour-100',
  equitySymbols: Object.freeze(
    candidateJevProtocolV54Document.candidateSymbols.filter((s) => v4ShadowCanonicalPolicy.equitySymbols.includes(s)),
  ),
  maxGrossNotionalMicros: v4TwoPairScaledVariant.shadowEquityMicros,
  sleeve1: Object.freeze({ ...canonicalSleeve1Config, enabled: false }),
  sleeve2Turns: Object.freeze([
    Object.freeze({
      turnId: 'afternoon-1500',
      minimumSessionMinutes: 390,
      entryStartMinuteFromOpen: 329,
      entryEndMinuteFromOpen: 329,
      flattenMinuteFromOpen: 385,
      minimumSessionBars: canonicalRev.minimumSessionBars,
      minimumRecent15MinBars: canonicalRev.minimumRecent15MinBars,
      targetPairs: 2,
      sideGrossWeight: 0.5,
      maximumWeightPerLeg: 0.25,
      weightPrevClose: canonicalRev.weightPrevClose,
      weightPrev2Close: canonicalRev.weightPrev2Close,
      weightSessionOpen: canonicalRev.weightSessionOpen,
      protectiveStopBps: 250,
      profitTargetBps: canonicalRev.profitTargetBps,
    }),
  ]),
})

export const v4ShadowVariants: readonly V4ShadowVariantConfig[] = Object.freeze([
  defaultV4ShadowVariant,
  v4TwoPairScaledVariant,
  v4StaggeredTwoPairVariant,
  jevPowerHourVariant,
])

export const controlPrograms = [
  jevPrograms.JEV_V55,
  jevPrograms.JEV_V54,
  jevPrograms.JEV_V53,
  jevPrograms.JEV_V52,
  jevPrograms.JEV_V50,
  jevPrograms.JEV_V49,
] as const

const policyRule = {
  version: 'bayn.intraday-alpha.v4-shadow.v1' as const,
  controls: controlPrograms.map(({ cohort, strategyProtocol }) => ({ cohort, strategyProtocol })),
  candidateSchemaVersion: v4ShadowCanonicalPolicy.schemaVersion,
  candidateParameterHash: v4Identity.strategy.parameterHash,
  candidateProtocol: v4Identity.protocolHash,
  variants: v4ShadowVariants,
  historySessions: historySessionsLimit,
  quoteWindowMs,
  feeModel: intradayExecutionModel.fees.scheduleVersion,
  evaluationScope: 'live-read-only-intraday-shadow' as const,
}

export const v4ShadowPolicy = { ...policyRule, hash: digest(policyRule) } as const
