type Version = { readonly schemaVersion: string }

export const isJevProtocolV45 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v45'
export const isJevProtocolV46 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v46'
export const isJevProtocolV47 = (protocol: Version) => protocol.schemaVersion === 'bayn.jev.protocol.v47'

export const isJevProtocolV48 = (protocol: Version): protocol is { readonly schemaVersion: 'bayn.jev.protocol.v48' } =>
  protocol.schemaVersion === 'bayn.jev.protocol.v48'

export const usesTimedAlphaFilter = (protocol: Version) => isJevProtocolV46(protocol) || isJevProtocolV47(protocol)

export const hasPostStopCooldownProtocol = (protocol: Version) =>
  isJevProtocolV45(protocol) || usesTimedAlphaFilter(protocol)

export const hasShortBidDepthGateProtocol = hasPostStopCooldownProtocol

export const hasRiskSymmetryProtocol = (protocol: Version) =>
  protocol.schemaVersion === 'bayn.jev.protocol.v42' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v44' ||
  hasPostStopCooldownProtocol(protocol)

export const usesRetainedObstructionNoul = (protocol: Version) =>
  hasRiskSymmetryProtocol(protocol) && !isJevProtocolV47(protocol)

export const hasEquityShortProtocol = (protocol: Version) =>
  protocol.schemaVersion === 'bayn.jev.protocol.v41' || hasRiskSymmetryProtocol(protocol) || isJevProtocolV48(protocol)

export const hasBoxChartProtocol = (protocol: Version) =>
  !isJevProtocolV48(protocol) &&
  (protocol.schemaVersion === 'bayn.jev.protocol.v40' || hasEquityShortProtocol(protocol))
