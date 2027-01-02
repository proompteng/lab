import { jevProtocolDescriptor, jevProtocolSessionSchedule } from './protocol-registry'

type Version = { readonly schemaVersion: string }
export type ProtocolVersionInput = string | Version

const JEV_PROTOCOL_VERSION_PATTERN = /^bayn\.jev\.protocol\.v(\d+)$/

const schemaVersionOf = (protocol: ProtocolVersionInput): string =>
  typeof protocol === 'string' ? protocol : protocol.schemaVersion

const parsedProtocolVersionNumber = (schemaVersion: string): number => {
  const match = JEV_PROTOCOL_VERSION_PATTERN.exec(schemaVersion)
  if (match === null) return -1
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) ? parsed : -1
}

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
export const isJevProtocolV61 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v61'
export const isJevProtocolV62 = (protocol: ProtocolVersionInput) =>
  schemaVersionOf(protocol) === 'bayn.jev.protocol.v62'

export const usesRollingXenon = (protocol: Version & { readonly entryMaxMinutesFromOpen?: number }) =>
  jevProtocolSessionSchedule(protocol) === 'ROLLING_15M'

export const isXenonProtocol = (protocol: Version) => jevProtocolDescriptor(protocol)?.capabilities.xenon === true
export const usesXenonJevSystemOneFilter = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.xenonJevSystemOneFilter === true
export const usesXenonExecutionParityV2 = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.xenonExecutionParityV2 === true
export const supportsXenonTripleRiskSizing = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.xenonTripleRiskSizing === true
export const usesSetupPolicyBinding = (protocol: Version) =>
  jevProtocolDescriptor(protocol)?.capabilities.setupPolicyBound === true

export const isJevProtocolV62OrNewer = (protocol: ProtocolVersionInput): boolean => {
  const version = schemaVersionOf(protocol)
  const registered = jevProtocolDescriptor({ schemaVersion: version })?.versionNumber
  if (registered !== undefined) return registered >= 62
  return parsedProtocolVersionNumber(version) >= 62
}
export const isJevProtocolV61OrNewer = (protocol: ProtocolVersionInput): boolean => {
  const version = schemaVersionOf(protocol)
  const registered = jevProtocolDescriptor({ schemaVersion: version })?.versionNumber
  if (registered !== undefined) return registered >= 61
  return parsedProtocolVersionNumber(version) >= 62
}
export const isJevProtocolV60OrNewer = (protocol: Version) => versionNumber(protocol) >= 60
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
