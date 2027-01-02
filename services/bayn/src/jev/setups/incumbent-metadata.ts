import { Result } from 'effect'

import { sha256 } from '../../hash'
import {
  defaultXenonIntradayCorePolicy as policy,
  rollingXenonSchedule,
  xenonFlattenMinute,
  xenonP2ExitMinute,
} from '../../strategy/xenon-intraday-core/policy'
import type { XenonOrderSide, XenonOrderTag } from '../../strategy/xenon-intraday-core/signals'
import { JevContractError } from '../contract'
import type { XenonBasketRole, XenonSessionWindow, XenonSleeveFamily } from '../v59-xenon-features'
import type { SessionSchedule } from './types'

export type IncumbentSetupFamilyId = 'OPENING_DIRECTIONAL' | 'OPENING_PAIR' | 'ROLLING'
export type XenonRawSignalMetricKey = 'mac' | 'bar0Sc' | 'mktEr' | 'rqBps'
export type XenonShortLiquidityTierRule = 'STANDARD' | 'F3_W1A_SHORT' | 'P2_MID_SHORT'
export type XenonShortPeerScope = 'MEGA_HEDGE' | 'SEMI' | 'ETF' | 'NONE'

export interface XenonLegDefinition {
  readonly tag: XenonOrderTag
  readonly role: XenonBasketRole
  readonly sleeveFamily: XenonSleeveFamily
  readonly baseSessionWindow: XenonSessionWindow
  readonly baseHoldMinutes: number
  readonly stopBps: number
  readonly shortLiquidityTierRule: XenonShortLiquidityTierRule
  readonly shortPeerScope: XenonShortPeerScope
  readonly rawSignalKey: XenonRawSignalMetricKey
  readonly requiresObservedFacts: boolean
  readonly requiresOpeningWindowMinute: 1 | 29 | 'ROLLING'
  readonly isHedgeLeg: boolean
  readonly isPairLeg: boolean
}

export interface OpeningPrecommitEvaluation {
  readonly pairable: boolean
  readonly needPrimary: boolean
  readonly needCompanion: boolean
}

export interface OpeningPrecommitLeg {
  readonly symbol: string
  readonly tag: string
  readonly side: XenonOrderSide
}

export const INCUMBENT_SETUP_IDS = Object.freeze({
  openingDirectional: 'xenon-opening-directional',
  openingPair: 'xenon-opening-pair',
  rolling: 'xenon-rolling',
} as const)

export type IncumbentSetupId = (typeof INCUMBENT_SETUP_IDS)[keyof typeof INCUMBENT_SETUP_IDS]

export const OPENING_DIRECTIONAL_LEGS: readonly XenonLegDefinition[] = Object.freeze([
  Object.freeze({
    tag: 'F1_DIR_SEMI',
    role: 'DIRECTIONAL_CORE',
    sleeveFamily: 'OPENING_TREND_BASKET',
    baseSessionWindow: 'MARKET_OPEN',
    baseHoldMinutes: policy.preNoonHoldMinutes,
    stopBps: policy.f1StopBps,
    shortLiquidityTierRule: 'STANDARD',
    shortPeerScope: 'SEMI',
    rawSignalKey: 'mac',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 1,
    isHedgeLeg: false,
    isPairLeg: false,
  }),
  Object.freeze({
    tag: 'F1_DIR_ETF',
    role: 'INDEX_ANCHOR',
    sleeveFamily: 'OPENING_TREND_BASKET',
    baseSessionWindow: 'MARKET_OPEN',
    baseHoldMinutes: policy.preNoonHoldMinutes,
    stopBps: policy.etfStopBps,
    shortLiquidityTierRule: 'STANDARD',
    shortPeerScope: 'ETF',
    rawSignalKey: 'mac',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 1,
    isHedgeLeg: false,
    isPairLeg: false,
  }),
  Object.freeze({
    tag: 'F1_MEGA_HEDGE',
    role: 'COUNTER_HEDGE',
    sleeveFamily: 'OPENING_TREND_BASKET',
    baseSessionWindow: 'MARKET_OPEN',
    baseHoldMinutes: policy.preNoonHoldMinutes,
    stopBps: policy.f1StopBps,
    shortLiquidityTierRule: 'STANDARD',
    shortPeerScope: 'MEGA_HEDGE',
    rawSignalKey: 'mac',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 1,
    isHedgeLeg: true,
    isPairLeg: false,
  }),
])

export const OPENING_PAIR_LEGS: readonly XenonLegDefinition[] = Object.freeze([
  Object.freeze({
    tag: 'F3_W1A_L',
    role: 'NEUTRAL_PAIR_LEG',
    sleeveFamily: 'OPENING_MEAN_REVERSION_PAIR',
    baseSessionWindow: 'MARKET_OPEN',
    baseHoldMinutes: policy.preNoonHoldMinutes,
    stopBps: policy.f3StopBps,
    shortLiquidityTierRule: 'STANDARD',
    shortPeerScope: 'NONE',
    rawSignalKey: 'bar0Sc',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 1,
    isHedgeLeg: false,
    isPairLeg: true,
  }),
  Object.freeze({
    tag: 'F3_W1A_S',
    role: 'NEUTRAL_PAIR_LEG',
    sleeveFamily: 'OPENING_MEAN_REVERSION_PAIR',
    baseSessionWindow: 'MARKET_OPEN',
    baseHoldMinutes: policy.preNoonHoldMinutes,
    stopBps: policy.f3StopBps,
    shortLiquidityTierRule: 'F3_W1A_SHORT',
    shortPeerScope: 'NONE',
    rawSignalKey: 'bar0Sc',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 1,
    isHedgeLeg: false,
    isPairLeg: true,
  }),
  Object.freeze({
    tag: 'F3_W1B_ETF',
    role: 'INDEX_ANCHOR',
    sleeveFamily: 'MORNING_EFFICIENCY_OVERLAY',
    baseSessionWindow: 'MORNING_SETTLE',
    baseHoldMinutes: 90,
    stopBps: policy.etfStopBps,
    shortLiquidityTierRule: 'STANDARD',
    shortPeerScope: 'ETF',
    rawSignalKey: 'mktEr',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 29,
    isHedgeLeg: false,
    isPairLeg: false,
  }),
])

export const ROLLING_LEGS: readonly XenonLegDefinition[] = Object.freeze([
  Object.freeze({
    tag: 'P2_MID_SEMI',
    role: 'DIRECTIONAL_CORE',
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    baseSessionWindow: 'MIDDAY_SESSION',
    baseHoldMinutes: policy.p2MidHoldMinutes,
    stopBps: policy.p2StopBps,
    shortLiquidityTierRule: 'P2_MID_SHORT',
    shortPeerScope: 'SEMI',
    rawSignalKey: 'rqBps',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 'ROLLING',
    isHedgeLeg: false,
    isPairLeg: false,
  }),
  Object.freeze({
    tag: 'P2_MID_MEGA',
    role: 'DIRECTIONAL_CORE',
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    baseSessionWindow: 'MIDDAY_SESSION',
    baseHoldMinutes: policy.p2MidHoldMinutes,
    stopBps: policy.p2StopBps,
    shortLiquidityTierRule: 'P2_MID_SHORT',
    shortPeerScope: 'NONE',
    rawSignalKey: 'rqBps',
    requiresObservedFacts: true,
    requiresOpeningWindowMinute: 'ROLLING',
    isHedgeLeg: false,
    isPairLeg: false,
  }),
  Object.freeze({
    tag: 'P2_MID_ETF',
    role: 'INDEX_ANCHOR',
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    baseSessionWindow: 'MIDDAY_SESSION',
    baseHoldMinutes: policy.p2MidHoldMinutes,
    stopBps: policy.etfStopBps,
    shortLiquidityTierRule: 'P2_MID_SHORT',
    shortPeerScope: 'ETF',
    rawSignalKey: 'rqBps',
    requiresObservedFacts: false,
    requiresOpeningWindowMinute: 'ROLLING',
    isHedgeLeg: false,
    isPairLeg: false,
  }),
])

export const OPENING_DIRECTIONAL_SCHEDULE: SessionSchedule = Object.freeze({
  fixedMinutes: Object.freeze([Object.freeze({ minute: 1, requireOpenBeforeMax: 150 })]),
  rolling: null,
  graceMinutes: 2,
  hardFlatBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
  concurrentWindowRule: 'SAME_WINDOW_ONLY',
})

export const OPENING_PAIR_SCHEDULE: SessionSchedule = Object.freeze({
  fixedMinutes: Object.freeze([
    Object.freeze({ minute: 1, requireOpenBeforeMax: 150 }),
    Object.freeze({ minute: 29, requireFlattenMarginAtLeast: 45 }),
  ]),
  rolling: null,
  graceMinutes: 2,
  hardFlatBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
  concurrentWindowRule: 'ALLOW_PRIOR_OPENING_FOR_REBALANCE',
  allowConcurrentWhenOriginMinutes: Object.freeze([29]),
})

export const ROLLING_SCHEDULE: SessionSchedule = Object.freeze({
  fixedMinutes: Object.freeze([Object.freeze({ minute: policy.p2MidEntryMinute, blockIfRollingPastLimit: true })]),
  rolling: Object.freeze({
    firstMinute: rollingXenonSchedule.firstMinute,
    intervalMinutes: rollingXenonSchedule.intervalMinutes,
    lookbackMinutes: rollingXenonSchedule.lookbackMinutes,
    minimumMinutesBeforeFlatten: rollingXenonSchedule.minimumMinutesBeforeFlatten,
    latestExitMinute: policy.p2MidExitMinute,
  }),
  graceMinutes: 2,
  hardFlatBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
  concurrentWindowRule: 'ALWAYS_ALLOW_ROLLING',
})

export const incumbentLegByTag: ReadonlyMap<string, XenonLegDefinition> = new Map(
  [...OPENING_DIRECTIONAL_LEGS, ...OPENING_PAIR_LEGS, ...ROLLING_LEGS].map((leg) => [leg.tag, leg]),
)

export const lookupIncumbentLeg = (tag: string): Result.Result<XenonLegDefinition, JevContractError> => {
  const leg = incumbentLegByTag.get(tag)
  if (leg === undefined) {
    return Result.fail(new JevContractError({ message: `Unknown Xenon order tag: ${tag}` }))
  }
  return Result.succeed(leg)
}

export const requireIncumbentLeg = (tag: string): XenonLegDefinition => {
  const leg = incumbentLegByTag.get(tag)
  if (leg === undefined) {
    throw new JevContractError({ message: `Unknown Xenon order tag: ${tag}` })
  }
  return leg
}

export const incumbentFamilyForTag = (tag: string): 'OPENING_DIRECTIONAL' | 'OPENING_PAIR' | 'ROLLING' => {
  const leg = requireIncumbentLeg(tag)
  if (leg.sleeveFamily === 'OPENING_TREND_BASKET') return 'OPENING_DIRECTIONAL'
  if (leg.sleeveFamily === 'MIDDAY_CONTINUATION_BASKET') return 'ROLLING'
  return 'OPENING_PAIR'
}

export const incumbentEffectiveHoldMinutes = (input: {
  readonly tag: string
  readonly effectiveMinute: number
  readonly totalMinutes: number
}): number => {
  const leg = requireIncumbentLeg(input.tag)
  if (!Number.isInteger(input.effectiveMinute) || !Number.isInteger(input.totalMinutes) || input.totalMinutes <= 0) {
    return 0
  }
  const exitMinute =
    leg.requiresOpeningWindowMinute === 'ROLLING'
      ? xenonP2ExitMinute(input.totalMinutes)
      : xenonFlattenMinute(input.totalMinutes) - 1
  return Math.max(0, Math.min(leg.baseHoldMinutes, exitMinute - input.effectiveMinute))
}

export const evaluateOpeningDirectionalPrecommit = (input: {
  readonly legs: readonly OpeningPrecommitLeg[]
  readonly hedgeHeld: boolean
  readonly dirHeld: boolean
}): OpeningPrecommitEvaluation => {
  let hasHedge = false
  let hasDir = false
  for (const leg of input.legs) {
    const resolved = incumbentLegByTag.get(leg.tag)
    if (resolved === undefined || resolved.sleeveFamily !== 'OPENING_TREND_BASKET') continue
    if (resolved.isHedgeLeg) hasHedge = true
    else hasDir = true
  }
  return {
    pairable: (hasHedge || hasDir) && (input.hedgeHeld || hasHedge) && (input.dirHeld || hasDir),
    needPrimary: !input.dirHeld && !hasDir,
    needCompanion: !input.hedgeHeld && !hasHedge,
  }
}

export const evaluateOpeningPairPrecommit = (input: {
  readonly legs: readonly OpeningPrecommitLeg[]
  readonly filledLongs: number
  readonly filledShorts: number
}): OpeningPrecommitEvaluation => {
  let longs = 0
  let shorts = 0
  for (const leg of input.legs) {
    const resolved = incumbentLegByTag.get(leg.tag)
    if (resolved === undefined || !resolved.isPairLeg) continue
    if (leg.side === 'LONG') longs += 1
    else shorts += 1
  }
  const needLong = input.filledLongs <= input.filledShorts && longs === 0
  const needShort = input.filledShorts <= input.filledLongs && shorts === 0
  return {
    pairable: longs + shorts > 0 && !needLong && !needShort,
    needPrimary: needLong,
    needCompanion: needShort,
  }
}

/**
 * Retained v61 policy-contract markers pinned by applied migration 0300 and active v61 PAPER authority.
 * These are NOT builder source identities; see `./builder-identity.ts` for source-derived builder revisions.
 */
export const incumbentMetadataHashes = Object.freeze({
  openingDirectionalBehaviorHash: sha256('bayn.setup.xenon-opening-directional.behavior.v1'),
  openingPairBehaviorHash: sha256('bayn.setup.xenon-opening-pair.behavior.v1'),
  rollingBehaviorHash: sha256('bayn.setup.xenon-rolling.behavior.v1'),
})

export type { XenonOrderTag }
