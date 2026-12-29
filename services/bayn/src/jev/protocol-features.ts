import { jevProtocolDescriptor, jevProtocolSessionSchedule } from './protocol-registry'

type Version = { readonly schemaVersion: string }

const versionNumber = (protocol: Version): number => jevProtocolDescriptor(protocol)?.versionNumber ?? -1

export const isJevProtocolV45 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v45'
export const isJevProtocolV46 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v46'
export const isJevProtocolV50 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v50'
export const isJevProtocolV51 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v51'
export const isJevProtocolV52 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v52'
export const isJevProtocolV53 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v53'
export const isJevProtocolV54 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v54'
export const isJevProtocolV55 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v55'
export const isJevProtocolV56 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v56'
export const isJevProtocolV57 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v57'
export const isJevProtocolV58 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v58'
export const isJevProtocolV59 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v59'
export const isJevProtocolV60 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v60'

export const XENON_TRIPLE_RISK_FLAG_KEY = 'bayn_xenon_triple_risk_enabled' as const
export const XENON_V60_BASELINE_RISK_MULTIPLIER = 1 as const
export const XENON_V60_TRIPLE_RISK_MULTIPLIER = 3 as const
export const XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS = 70 as const
export const XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS = 210 as const

export type XenonRiskScaleProfile = 'BASELINE_1X' | 'TRIPLE_3X'

export interface XenonRiskScaleSelection {
  readonly profile: XenonRiskScaleProfile
  readonly flagKey: typeof XENON_TRIPLE_RISK_FLAG_KEY
  readonly flagEnabled: boolean
  readonly targetScaleFactor: typeof XENON_V60_BASELINE_RISK_MULTIPLIER | typeof XENON_V60_TRIPLE_RISK_MULTIPLIER
  readonly entryRiskBudgetBps:
    | typeof XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS
    | typeof XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS
}

export type XenonRiskScaleInput =
  | boolean
  | XenonRiskScaleProfile
  | Pick<XenonRiskScaleSelection, 'profile' | 'flagEnabled'>
  | null
  | undefined

export const xenonBaselineRiskSelection: XenonRiskScaleSelection = Object.freeze({
  profile: 'BASELINE_1X',
  flagKey: XENON_TRIPLE_RISK_FLAG_KEY,
  flagEnabled: false,
  targetScaleFactor: XENON_V60_BASELINE_RISK_MULTIPLIER,
  entryRiskBudgetBps: XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS,
})

export const xenonTripleRiskSelection: XenonRiskScaleSelection = Object.freeze({
  profile: 'TRIPLE_3X',
  flagKey: XENON_TRIPLE_RISK_FLAG_KEY,
  flagEnabled: true,
  targetScaleFactor: XENON_V60_TRIPLE_RISK_MULTIPLIER,
  entryRiskBudgetBps: XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS,
})

/**
 * Fail-closed selector predicate: returns true only when 3x risk is explicitly enabled.
 * Any omitted, null, false, baseline, or contradictory input keeps 1x baseline.
 */
export const isXenonTripleRiskRequested = (riskScale?: XenonRiskScaleInput): boolean => {
  if (riskScale === true || riskScale === 'TRIPLE_3X') return true
  return (
    typeof riskScale === 'object' &&
    riskScale !== null &&
    riskScale.profile === 'TRIPLE_3X' &&
    riskScale.flagEnabled === true
  )
}

export const usesRollingXenon = (protocol: Version & { readonly entryMaxMinutesFromOpen?: number }) =>
  jevProtocolSessionSchedule(protocol) === 'ROLLING_15M'

export const isXenonProtocol = (protocol: Version) => jevProtocolDescriptor(protocol)?.capabilities.xenon === true
export const usesXenonJevSystemOneFilter = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.xenonJevSystemOneFilter === true
export const usesXenonExecutionParityV2 = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.xenonExecutionParityV2 === true
export const supportsXenonTripleRiskSizing = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.xenonTripleRiskSizing === true

export const isJevProtocolV59OrNewer = (protocol: Version) => versionNumber(protocol) >= 59
export const isJevProtocolV57OrNewer = (protocol: Version) => versionNumber(protocol) >= 57
export const isJevProtocolV56OrNewer = (protocol: Version) => versionNumber(protocol) >= 56
export const isJevProtocolV55OrNewer = (protocol: Version) => versionNumber(protocol) >= 55
export const isJevProtocolV54OrNewer = (protocol: Version) => versionNumber(protocol) >= 54
export const isJevProtocolV53OrNewer = (protocol: Version) => versionNumber(protocol) >= 53
export const isJevProtocolV52OrNewer = (protocol: Version) => versionNumber(protocol) >= 52

export const usesJev116 = (protocol: Version) => jevProtocolDescriptor(protocol)?.capabilities.jev116 === true
export const hasVerifiedStopProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.verifiedStop === true
export const hasCompositeEntryProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.compositeEntry === true
export const hasBreakevenRatchetProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.breakevenRatchet === true
export const usesTimedAlphaFilter = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.timedAlphaFilter === true
export const hasPostStopCooldownProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.postStopCooldown === true
export const hasShortBidDepthGateProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.shortBidDepthGate === true
export const hasRiskSymmetryProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.riskSymmetry === true
export const usesRetainedObstructionNoul = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.retainedObstructionNoul === true
export const hasEquityShortProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.equityShort === true
export const hasBoxChartProtocol = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.boxChart === true
