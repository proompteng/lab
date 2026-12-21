type Version = { readonly schemaVersion: string }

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
export const usesRollingXenon = (protocol: Version & { readonly entryMaxMinutesFromOpen?: number }) =>
  isJevProtocolV59(protocol) && protocol.entryMaxMinutesFromOpen === undefined
export const isXenonProtocol = (protocol: Version) => isJevProtocolV58(protocol) || isJevProtocolV59(protocol)
export const usesXenonJevSystemOneFilter = (protocol: Version) => isJevProtocolV59(protocol)
export const usesXenonExecutionParityV2 = (protocol: Version) => isJevProtocolV59(protocol)
export const isJevProtocolV57OrNewer = (protocol: Version) =>
  isJevProtocolV57(protocol) || isJevProtocolV58(protocol) || isJevProtocolV59(protocol)
export const isJevProtocolV56OrNewer = (protocol: Version) =>
  isJevProtocolV56(protocol) || isJevProtocolV57OrNewer(protocol)
export const isJevProtocolV55OrNewer = (protocol: Version) =>
  isJevProtocolV55(protocol) || isJevProtocolV56OrNewer(protocol)
export const isJevProtocolV54OrNewer = (protocol: Version) =>
  isJevProtocolV54(protocol) || isJevProtocolV55OrNewer(protocol)
export const isJevProtocolV53OrNewer = (protocol: Version) =>
  isJevProtocolV53(protocol) || isJevProtocolV54OrNewer(protocol)
export const isJevProtocolV52OrNewer = (protocol: Version) =>
  isJevProtocolV52(protocol) || isJevProtocolV53OrNewer(protocol)
export const usesJev116 = (protocol: Version) =>
  isJevProtocolV50(protocol) || isJevProtocolV51(protocol) || isJevProtocolV52OrNewer(protocol)
export const hasVerifiedStopProtocol = (protocol: Version) =>
  protocol.schemaVersion === 'bayn.jev.protocol.v49' || usesJev116(protocol)
export const hasCompositeEntryProtocol = (protocol: Version) =>
  protocol.schemaVersion === 'bayn.jev.protocol.v47' || hasVerifiedStopProtocol(protocol)

export const hasBreakevenRatchetProtocol = (protocol: Version) =>
  hasCompositeEntryProtocol(protocol) && !isJevProtocolV55OrNewer(protocol)

export const isJevProtocolV48 = (protocol: Version): protocol is { readonly schemaVersion: 'bayn.jev.protocol.v48' } =>
  protocol.schemaVersion === 'bayn.jev.protocol.v48'

export const usesTimedAlphaFilter = (protocol: Version) =>
  !isJevProtocolV59(protocol) && (isJevProtocolV46(protocol) || hasCompositeEntryProtocol(protocol))

export const hasPostStopCooldownProtocol = (protocol: Version) =>
  isJevProtocolV45(protocol) || isJevProtocolV59(protocol) || usesTimedAlphaFilter(protocol)

export const hasShortBidDepthGateProtocol = hasPostStopCooldownProtocol

export const hasRiskSymmetryProtocol = (protocol: Version) =>
  protocol.schemaVersion === 'bayn.jev.protocol.v42' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v44' ||
  hasPostStopCooldownProtocol(protocol)

export const usesRetainedObstructionNoul = (protocol: Version) =>
  hasRiskSymmetryProtocol(protocol) && !hasCompositeEntryProtocol(protocol)

export const hasEquityShortProtocol = (protocol: Version) =>
  protocol.schemaVersion === 'bayn.jev.protocol.v41' || hasRiskSymmetryProtocol(protocol) || isJevProtocolV48(protocol)

export const hasBoxChartProtocol = (protocol: Version) =>
  !isJevProtocolV48(protocol) &&
  !isJevProtocolV59(protocol) &&
  (protocol.schemaVersion === 'bayn.jev.protocol.v40' || hasEquityShortProtocol(protocol))
