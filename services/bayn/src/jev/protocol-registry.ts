export const JEV_PROTOCOL_VERSIONS = Object.freeze([
  'bayn.jev.protocol.v40',
  'bayn.jev.protocol.v41',
  'bayn.jev.protocol.v42',
  'bayn.jev.protocol.v43',
  'bayn.jev.protocol.v44',
  'bayn.jev.protocol.v45',
  'bayn.jev.protocol.v46',
  'bayn.jev.protocol.v47',
  'bayn.jev.protocol.v49',
  'bayn.jev.protocol.v50',
  'bayn.jev.protocol.v51',
  'bayn.jev.protocol.v52',
  'bayn.jev.protocol.v53',
  'bayn.jev.protocol.v54',
  'bayn.jev.protocol.v55',
  'bayn.jev.protocol.v56',
  'bayn.jev.protocol.v57',
  'bayn.jev.protocol.v58',
  'bayn.jev.protocol.v59',
  'bayn.jev.protocol.v60',
  'bayn.jev.protocol.v61',
] as const)

export type JevProtocolVersion = (typeof JEV_PROTOCOL_VERSIONS)[number]
export type JevSessionSchedule = 'MORNING_ONLY' | 'ROLLING_15M' | 'CONTINUOUS'
export type JevProtocolFamily = 'legacy-chart' | 'composite-equity' | 'xenon'
export type JevModelGeneration = 'jev-1.15' | 'jev-1.16'
export type JevQuestionPolicyKind =
  | 'entry'
  | 'long-short'
  | 'symmetric'
  | 'composite'
  | 'retained-verified-stop'
  | 'verified-stop'
export type JevEquityPolicyProfile =
  | 'none'
  | 'v47'
  | 'v51'
  | 'v52'
  | 'v53'
  | 'v54'
  | 'v55'
  | 'v56'
  | 'v57'
  | 'v58'
  | 'v59'
  | 'v60'
  | 'v61'
export type JevPortfolioRiskProfile = 'v52' | 'v53' | 'v54' | 'v56' | 'v60'
export type JevAlphaFilterProfile = 'v47' | 'v51' | 'v52' | 'v54'
export type JevTradeAnchoredProfile = 'default' | 'v52' | 'v57' | 'v59'
export type JevBreakevenProfile = 'be30' | 'v52-be20' | 'v55-unchoked' | 'v61-close-trail-50'
export type JevRiskParityProfile = 'none' | 'v47' | 'v52' | 'v53' | 'v54' | 'v56' | 'v60'
export type JevExecutionRiskParityProfile = 'inherit' | 'v55' | 'v56' | 'v57' | 'v60'
export type JevMarketProfileKind = 'legacy' | 'current' | 'equity-only' | 'v52-equity-only'
export type JevUniverseKind = 'legacy' | 'current' | 'equity-only'
export type JevCandidateSymbolRule = 'universe-subset' | 'current-subset' | 'equity-subset' | 'v51-exact' | 'v52-exact'

export interface JevProtocolCapabilities {
  readonly boxChart: boolean
  readonly equityShort: boolean
  readonly riskSymmetry: boolean
  readonly retainedObstructionNoul: boolean
  readonly postStopCooldown: boolean
  readonly shortBidDepthGate: boolean
  readonly timedAlphaFilter: boolean
  readonly compositeEntry: boolean
  readonly verifiedStop: boolean
  readonly breakevenRatchet: boolean
  readonly jev116: boolean
  readonly xenon: boolean
  readonly xenonJevSystemOneFilter: boolean
  readonly xenonExecutionParityV2: boolean
  readonly shortLiquidityGateV2: boolean
  readonly hftOfiGate: boolean
  readonly adaptiveStopCollar: boolean
  readonly probabilityCalibration: boolean
  readonly flowExhaustionGate: boolean
  readonly intradayRegime: boolean
  readonly xenonTripleRiskSizing: boolean
}

export type JevProtocolCapabilityKey = keyof JevProtocolCapabilities

export interface JevProtocolPolicyProfiles {
  readonly portfolioRisk: JevPortfolioRiskProfile
  readonly alphaFilter: JevAlphaFilterProfile
  readonly tradeAnchored: JevTradeAnchoredProfile
  readonly breakeven: JevBreakevenProfile
  readonly riskParity: JevRiskParityProfile
  readonly executionRiskParity: JevExecutionRiskParityProfile
}

export type JevExecutionRiskEnvelope = 'standard' | 'v7' | 'v8'

export interface JevProtocolDescriptor {
  readonly schemaVersion: JevProtocolVersion
  readonly versionNumber: number
  readonly family: JevProtocolFamily
  readonly sessionSchedule: JevSessionSchedule
  readonly qualifyingForLiveAdmission: boolean
  readonly sandboxOnly: boolean
  readonly executionRiskEnvelope: JevExecutionRiskEnvelope
  readonly modelGeneration: JevModelGeneration
  readonly positionPolicy: 'long-only' | 'equity-long-short'
  readonly questionPolicyKind: JevQuestionPolicyKind
  readonly equityPolicyProfile: JevEquityPolicyProfile
  readonly marketProfileKind: JevMarketProfileKind
  readonly universeKind: JevUniverseKind
  readonly candidateSymbolRule: JevCandidateSymbolRule
  readonly decisionDelaySeconds: 1 | 2
  readonly entryCutoffMinutesBeforeClose: 5 | 60 | 240
  readonly defaultEntryMaxMinutesFromOpen: number | undefined
  readonly morningEntryMaxMinutesFromOpen: number | undefined
  readonly maximumPositions: 1 | 4
  readonly maximumEntryQuoteDriftBps: 5 | 10
  readonly maximumEntryLimitSlippageBps: 5 | 10
  readonly protectiveStopLimitSlippageBps: number | null
  readonly targetExtensionMultiplierBps: 10_000 | 15_000
  readonly exactGrossWeight: number | null
  readonly exactSymbolWeight: number | null
  readonly maxGrossWeight: number
  readonly maxSymbolWeight: number
  readonly exactHorizonMinutes: number | null
  readonly shortestLookbackOverrideMinutes: number | null
  readonly capabilities: JevProtocolCapabilities
  readonly policyProfiles: JevProtocolPolicyProfiles
}

const freezeDescriptor = (descriptor: JevProtocolDescriptor): JevProtocolDescriptor =>
  Object.freeze({
    ...descriptor,
    capabilities: Object.freeze({ ...descriptor.capabilities }),
    policyProfiles: Object.freeze({ ...descriptor.policyProfiles }),
  })

const baseCapabilities: JevProtocolCapabilities = Object.freeze({
  boxChart: true,
  equityShort: false,
  riskSymmetry: false,
  retainedObstructionNoul: false,
  postStopCooldown: false,
  shortBidDepthGate: false,
  timedAlphaFilter: false,
  compositeEntry: false,
  verifiedStop: false,
  breakevenRatchet: false,
  jev116: false,
  xenon: false,
  xenonJevSystemOneFilter: false,
  xenonExecutionParityV2: false,
  shortLiquidityGateV2: false,
  hftOfiGate: false,
  adaptiveStopCollar: false,
  probabilityCalibration: false,
  flowExhaustionGate: false,
  intradayRegime: false,
  xenonTripleRiskSizing: false,
})

const baseProfiles: JevProtocolPolicyProfiles = Object.freeze({
  portfolioRisk: 'v52',
  alphaFilter: 'v47',
  tradeAnchored: 'default',
  breakeven: 'be30',
  riskParity: 'none',
  executionRiskParity: 'inherit',
})

const v40Descriptor = freezeDescriptor({
  schemaVersion: 'bayn.jev.protocol.v40',
  versionNumber: 40,
  family: 'legacy-chart',
  sessionSchedule: 'CONTINUOUS',
  qualifyingForLiveAdmission: false,
  sandboxOnly: false,
  executionRiskEnvelope: 'standard',
  modelGeneration: 'jev-1.15',
  positionPolicy: 'long-only',
  questionPolicyKind: 'entry',
  equityPolicyProfile: 'none',
  marketProfileKind: 'legacy',
  universeKind: 'legacy',
  candidateSymbolRule: 'universe-subset',
  decisionDelaySeconds: 2,
  entryCutoffMinutesBeforeClose: 5,
  defaultEntryMaxMinutesFromOpen: undefined,
  morningEntryMaxMinutesFromOpen: undefined,
  maximumPositions: 1,
  maximumEntryQuoteDriftBps: 10,
  maximumEntryLimitSlippageBps: 10,
  protectiveStopLimitSlippageBps: null,
  targetExtensionMultiplierBps: 10_000,
  exactGrossWeight: null,
  exactSymbolWeight: null,
  maxGrossWeight: 1,
  maxSymbolWeight: 1,
  exactHorizonMinutes: null,
  shortestLookbackOverrideMinutes: null,
  capabilities: baseCapabilities,
  policyProfiles: baseProfiles,
})

const v41Descriptor = freezeDescriptor({
  ...v40Descriptor,
  schemaVersion: 'bayn.jev.protocol.v41',
  versionNumber: 41,
  positionPolicy: 'equity-long-short',
  questionPolicyKind: 'long-short',
  marketProfileKind: 'current',
  universeKind: 'current',
  candidateSymbolRule: 'current-subset',
  capabilities: { ...v40Descriptor.capabilities, equityShort: true },
})

const v42Descriptor = freezeDescriptor({
  ...v41Descriptor,
  schemaVersion: 'bayn.jev.protocol.v42',
  versionNumber: 42,
  questionPolicyKind: 'symmetric',
  maximumEntryQuoteDriftBps: 5,
  maximumEntryLimitSlippageBps: 5,
  capabilities: {
    ...v41Descriptor.capabilities,
    riskSymmetry: true,
    retainedObstructionNoul: true,
  },
})

const v43Descriptor = freezeDescriptor({
  ...v42Descriptor,
  schemaVersion: 'bayn.jev.protocol.v43',
  versionNumber: 43,
})

const v44Descriptor = freezeDescriptor({
  ...v43Descriptor,
  schemaVersion: 'bayn.jev.protocol.v44',
  versionNumber: 44,
})

const v45Descriptor = freezeDescriptor({
  ...v44Descriptor,
  schemaVersion: 'bayn.jev.protocol.v45',
  versionNumber: 45,
  shortestLookbackOverrideMinutes: 60,
  capabilities: {
    ...v44Descriptor.capabilities,
    postStopCooldown: true,
    shortBidDepthGate: true,
  },
})

const v46Descriptor = freezeDescriptor({
  ...v45Descriptor,
  schemaVersion: 'bayn.jev.protocol.v46',
  versionNumber: 46,
  capabilities: {
    ...v45Descriptor.capabilities,
    timedAlphaFilter: true,
  },
})

const v47Descriptor = freezeDescriptor({
  ...v46Descriptor,
  schemaVersion: 'bayn.jev.protocol.v47',
  versionNumber: 47,
  family: 'composite-equity',
  questionPolicyKind: 'composite',
  equityPolicyProfile: 'v47',
  marketProfileKind: 'equity-only',
  universeKind: 'equity-only',
  candidateSymbolRule: 'equity-subset',
  maxGrossWeight: 0.2,
  exactHorizonMinutes: 45,
  capabilities: {
    ...v46Descriptor.capabilities,
    retainedObstructionNoul: false,
    compositeEntry: true,
    breakevenRatchet: true,
  },
  policyProfiles: {
    ...v46Descriptor.policyProfiles,
    riskParity: 'v47',
  },
})

const v49Descriptor = freezeDescriptor({
  ...v47Descriptor,
  schemaVersion: 'bayn.jev.protocol.v49',
  versionNumber: 49,
  questionPolicyKind: 'retained-verified-stop',
  capabilities: {
    ...v47Descriptor.capabilities,
    verifiedStop: true,
  },
})

const v50Descriptor = freezeDescriptor({
  ...v49Descriptor,
  schemaVersion: 'bayn.jev.protocol.v50',
  versionNumber: 50,
  qualifyingForLiveAdmission: true,
  modelGeneration: 'jev-1.16',
  questionPolicyKind: 'verified-stop',
  capabilities: {
    ...v49Descriptor.capabilities,
    jev116: true,
  },
})

const v51Descriptor = freezeDescriptor({
  ...v50Descriptor,
  schemaVersion: 'bayn.jev.protocol.v51',
  versionNumber: 51,
  qualifyingForLiveAdmission: false,
  equityPolicyProfile: 'v51',
  candidateSymbolRule: 'v51-exact',
  entryCutoffMinutesBeforeClose: 60,
  protectiveStopLimitSlippageBps: 20,
  policyProfiles: {
    ...v50Descriptor.policyProfiles,
    alphaFilter: 'v51',
  },
})

const v52Descriptor = freezeDescriptor({
  ...v50Descriptor,
  schemaVersion: 'bayn.jev.protocol.v52',
  versionNumber: 52,
  qualifyingForLiveAdmission: true,
  equityPolicyProfile: 'v52',
  marketProfileKind: 'v52-equity-only',
  candidateSymbolRule: 'v52-exact',
  entryCutoffMinutesBeforeClose: 240,
  maximumPositions: 4,
  protectiveStopLimitSlippageBps: 20,
  targetExtensionMultiplierBps: 15_000,
  exactGrossWeight: 1.5,
  exactSymbolWeight: 0.5,
  maxGrossWeight: 1.5,
  maxSymbolWeight: 1,
  policyProfiles: {
    ...v50Descriptor.policyProfiles,
    portfolioRisk: 'v52',
    alphaFilter: 'v52',
    tradeAnchored: 'v52',
    breakeven: 'v52-be20',
    riskParity: 'v52',
  },
})

const v53Descriptor = freezeDescriptor({
  ...v52Descriptor,
  schemaVersion: 'bayn.jev.protocol.v53',
  versionNumber: 53,
  sessionSchedule: 'MORNING_ONLY',
  equityPolicyProfile: 'v53',
  entryCutoffMinutesBeforeClose: 5,
  defaultEntryMaxMinutesFromOpen: 150,
  exactGrossWeight: 1.8,
  exactSymbolWeight: 0.8,
  maxGrossWeight: 1.8,
  policyProfiles: {
    ...v52Descriptor.policyProfiles,
    portfolioRisk: 'v53',
    riskParity: 'v53',
  },
})

const v54Descriptor = freezeDescriptor({
  ...v53Descriptor,
  schemaVersion: 'bayn.jev.protocol.v54',
  versionNumber: 54,
  equityPolicyProfile: 'v54',
  exactGrossWeight: 1.8,
  exactSymbolWeight: 1.0,
  maxGrossWeight: 1.8,
  policyProfiles: {
    ...v53Descriptor.policyProfiles,
    portfolioRisk: 'v54',
    alphaFilter: 'v54',
    riskParity: 'v54',
  },
})

const v55Descriptor = freezeDescriptor({
  ...v54Descriptor,
  schemaVersion: 'bayn.jev.protocol.v55',
  versionNumber: 55,
  equityPolicyProfile: 'v55',
  exactHorizonMinutes: 385,
  shortestLookbackOverrideMinutes: 385,
  capabilities: {
    ...v54Descriptor.capabilities,
    breakevenRatchet: false,
    probabilityCalibration: true,
    flowExhaustionGate: true,
    intradayRegime: true,
  },
  policyProfiles: {
    ...v54Descriptor.policyProfiles,
    breakeven: 'v55-unchoked',
    executionRiskParity: 'v55',
  },
})

const v56Descriptor = freezeDescriptor({
  ...v55Descriptor,
  schemaVersion: 'bayn.jev.protocol.v56',
  versionNumber: 56,
  sandboxOnly: true,
  executionRiskEnvelope: 'v7',
  equityPolicyProfile: 'v56',
  decisionDelaySeconds: 1,
  exactGrossWeight: 2.5,
  exactSymbolWeight: 1.5,
  maxGrossWeight: 2.5,
  maxSymbolWeight: 1.5,
  capabilities: {
    ...v55Descriptor.capabilities,
    hftOfiGate: true,
    adaptiveStopCollar: true,
  },
  policyProfiles: {
    ...v55Descriptor.policyProfiles,
    portfolioRisk: 'v56',
    riskParity: 'v56',
    executionRiskParity: 'v56',
  },
})

const v57Descriptor = freezeDescriptor({
  ...v56Descriptor,
  schemaVersion: 'bayn.jev.protocol.v57',
  versionNumber: 57,
  equityPolicyProfile: 'v57',
  capabilities: {
    ...v56Descriptor.capabilities,
    shortLiquidityGateV2: true,
  },
  policyProfiles: {
    ...v56Descriptor.policyProfiles,
    tradeAnchored: 'v57',
    executionRiskParity: 'v57',
  },
})

const v58Descriptor = freezeDescriptor({
  ...v56Descriptor,
  schemaVersion: 'bayn.jev.protocol.v58',
  versionNumber: 58,
  family: 'xenon',
  sessionSchedule: 'MORNING_ONLY',
  sandboxOnly: true,
  equityPolicyProfile: 'v58',
  defaultEntryMaxMinutesFromOpen: 186,
  exactHorizonMinutes: 149,
  shortestLookbackOverrideMinutes: 385,
  capabilities: {
    ...v56Descriptor.capabilities,
    xenon: true,
    hftOfiGate: false,
    adaptiveStopCollar: false,
    probabilityCalibration: false,
    flowExhaustionGate: false,
    intradayRegime: false,
  },
  policyProfiles: {
    ...v56Descriptor.policyProfiles,
    tradeAnchored: 'v52',
    executionRiskParity: 'v56',
  },
})

const v59Descriptor = freezeDescriptor({
  ...v58Descriptor,
  schemaVersion: 'bayn.jev.protocol.v59',
  versionNumber: 59,
  family: 'xenon',
  sessionSchedule: 'ROLLING_15M',
  sandboxOnly: true,
  equityPolicyProfile: 'v59',
  defaultEntryMaxMinutesFromOpen: undefined,
  morningEntryMaxMinutesFromOpen: 186,
  maximumEntryQuoteDriftBps: 10,
  maximumEntryLimitSlippageBps: 10,
  capabilities: {
    ...v58Descriptor.capabilities,
    boxChart: false,
    timedAlphaFilter: false,
    xenonJevSystemOneFilter: true,
    xenonExecutionParityV2: true,
    shortLiquidityGateV2: true,
  },
  policyProfiles: {
    ...v58Descriptor.policyProfiles,
    tradeAnchored: 'v59',
    executionRiskParity: 'v57',
  },
})

const v60Descriptor = freezeDescriptor({
  ...v59Descriptor,
  schemaVersion: 'bayn.jev.protocol.v60',
  executionRiskEnvelope: 'v8',
  versionNumber: 60,
  family: 'xenon',
  sessionSchedule: 'ROLLING_15M',
  qualifyingForLiveAdmission: true,
  sandboxOnly: true,
  equityPolicyProfile: 'v60',
  defaultEntryMaxMinutesFromOpen: undefined,
  morningEntryMaxMinutesFromOpen: undefined,
  exactGrossWeight: 3.0,
  exactSymbolWeight: 1.5,
  maxGrossWeight: 3.0,
  maxSymbolWeight: 1.5,
  capabilities: {
    ...v59Descriptor.capabilities,
    xenonTripleRiskSizing: true,
  },
  policyProfiles: {
    ...v59Descriptor.policyProfiles,
    portfolioRisk: 'v60',
    riskParity: 'v60',
    executionRiskParity: 'v60',
  },
})

const v61Descriptor = freezeDescriptor({
  ...v60Descriptor,
  schemaVersion: 'bayn.jev.protocol.v61',
  versionNumber: 61,
  equityPolicyProfile: 'v61',
  capabilities: {
    ...v60Descriptor.capabilities,
    breakevenRatchet: true,
  },
  policyProfiles: {
    ...v60Descriptor.policyProfiles,
    breakeven: 'v61-close-trail-50',
  },
})

export const jevProtocolRegistry: Readonly<Record<JevProtocolVersion, JevProtocolDescriptor>> = Object.freeze({
  'bayn.jev.protocol.v40': v40Descriptor,
  'bayn.jev.protocol.v41': v41Descriptor,
  'bayn.jev.protocol.v42': v42Descriptor,
  'bayn.jev.protocol.v43': v43Descriptor,
  'bayn.jev.protocol.v44': v44Descriptor,
  'bayn.jev.protocol.v45': v45Descriptor,
  'bayn.jev.protocol.v46': v46Descriptor,
  'bayn.jev.protocol.v47': v47Descriptor,
  'bayn.jev.protocol.v49': v49Descriptor,
  'bayn.jev.protocol.v50': v50Descriptor,
  'bayn.jev.protocol.v51': v51Descriptor,
  'bayn.jev.protocol.v52': v52Descriptor,
  'bayn.jev.protocol.v53': v53Descriptor,
  'bayn.jev.protocol.v54': v54Descriptor,
  'bayn.jev.protocol.v55': v55Descriptor,
  'bayn.jev.protocol.v56': v56Descriptor,
  'bayn.jev.protocol.v57': v57Descriptor,
  'bayn.jev.protocol.v58': v58Descriptor,
  'bayn.jev.protocol.v59': v59Descriptor,
  'bayn.jev.protocol.v60': v60Descriptor,
  'bayn.jev.protocol.v61': v61Descriptor,
})

export const isRegisteredJevProtocolVersion = (version: string): version is JevProtocolVersion =>
  Object.hasOwn(jevProtocolRegistry, version)

export const jevProtocolDescriptor = (protocol: {
  readonly schemaVersion: string
}): JevProtocolDescriptor | undefined =>
  isRegisteredJevProtocolVersion(protocol.schemaVersion) ? jevProtocolRegistry[protocol.schemaVersion] : undefined

export const jevProtocolExecutionRiskEnvelope = (protocol?: {
  readonly schemaVersion: string
}): JevExecutionRiskEnvelope => {
  if (protocol === undefined) return 'standard'
  return jevProtocolDescriptor(protocol)?.executionRiskEnvelope ?? 'standard'
}

export const jevProtocolSessionSchedule = (protocol: {
  readonly schemaVersion: string
  readonly entryMaxMinutesFromOpen?: number | undefined
}): JevSessionSchedule => {
  const descriptor = jevProtocolDescriptor(protocol)
  if (descriptor === undefined) return 'CONTINUOUS'
  if (descriptor.sessionSchedule === 'ROLLING_15M' && protocol.entryMaxMinutesFromOpen !== undefined) {
    return 'MORNING_ONLY'
  }
  return descriptor.sessionSchedule
}

export const jevProtocolVersionsWithCapability = (
  capability: JevProtocolCapabilityKey,
): readonly JevProtocolVersion[] =>
  Object.freeze(JEV_PROTOCOL_VERSIONS.filter((version) => jevProtocolRegistry[version].capabilities[capability]))

export const qualifyingJevProtocolVersions: readonly JevProtocolVersion[] = Object.freeze(
  JEV_PROTOCOL_VERSIONS.filter((version) => jevProtocolRegistry[version].qualifyingForLiveAdmission),
)
