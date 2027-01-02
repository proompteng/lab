import type { RuntimeProvenance } from './contracts'
import type { EntryAblationPolicy } from './jev/entry-ablation-policy'
import { makeJevDefinition, type JevDecisionEvidence } from './jev/decision'
import type { JevContractError } from './jev/contract'
import type { StrategyDefinition } from './strategy/core'
import type { ChartEntryTarget } from './strategy/runtime-decision'
import {
  activeJevProtocolDocument,
  candidateJevProtocolV60OrderFlowDocument,
  decodeJevProtocol,
  defaultJevProtocolDocument,
  jevBehaviorHashForProtocol,
  jevServingBehaviorHash,
  type JevProtocol,
} from './jev/protocol'
import { isJevProtocolV52OrNewer } from './jev/protocol-features'
import { makeStrategyProtocolHashResult } from './contracts'
import { canonicalHashV1Result } from './hash'
import { Result } from 'effect'
import type { makeRepeatedMomentumDefinition } from './strategy/repeated-momentum/decision'
import type { makeIntradayAlphaDefinition } from './strategy/intraday-alpha/decision'
import {
  decodeIntradayAlphaV4Policy,
  decodePureEtfPolicy,
  makeIntradayAlphaV4Policy,
  makePureEtfPolicy,
} from './strategy/intraday-alpha/policy'

/** Shared Jev protocol supplying execution-model, market-profile, and session bounds. */
export const loadSharedJevProtocol = () => decodeJevProtocol(defaultJevProtocolDocument)

export const makeJevStrategyRuntime = (protocol: JevProtocol, provenance: RuntimeProvenance) =>
  ({
    definition: makeJevDefinition(protocol),
    provenance,
  }) satisfies StrategyRuntime

export const loadPureEtfPolicy = () =>
  loadSharedJevProtocol().pipe(Result.flatMap((shared) => decodePureEtfPolicy(makePureEtfPolicy(shared))))

export const loadIntradayAlphaV4Policy = () =>
  loadSharedJevProtocol().pipe(
    Result.flatMap((shared) => decodeIntradayAlphaV4Policy(makeIntradayAlphaV4Policy(shared))),
  )

/** The application root composes exactly one ordered serving strategy set. */
export const activeStrategyName = 'jev' as const
export const activeStrategyBehaviorHash = jevServingBehaviorHash
export const loadActiveStrategyProtocol = () => decodeJevProtocol(activeJevProtocolDocument)

/** Ordered serving definitions eligible to authorize live/paper account writes. */
export const servingJevProtocolDocuments = Object.freeze([activeJevProtocolDocument] as const)

/**
 * Installed Jev definitions resolvable for offline research/replay verification.
 * Only members of `servingJevProtocolDocuments` are eligible for serving.
 */
export const installedJevResearchProtocolDocuments = Object.freeze([
  activeJevProtocolDocument,
  candidateJevProtocolV60OrderFlowDocument,
  defaultJevProtocolDocument,
] as const)

const jevProtocolHashForDocument = (document: (typeof installedJevResearchProtocolDocuments)[number]) =>
  Result.gen(function* () {
    const protocol = yield* decodeJevProtocol(document)
    const parameterHash = yield* canonicalHashV1Result(protocol)
    const protocolHash = yield* makeStrategyProtocolHashResult({
      name: activeStrategyName,
      behaviorHash: jevBehaviorHashForProtocol(protocol),
      parameterHash,
      parameterSchemaVersion: protocol.schemaVersion,
    })
    return { protocol, protocolHash }
  })

const servingEligibleProtocolHashes: ReadonlySet<string> = new Set(
  servingJevProtocolDocuments.map((doc) => Result.getOrThrow(jevProtocolHashForDocument(doc)).protocolHash),
)

const installedResearchProtocolsByHash: ReadonlyMap<string, JevProtocol> = new Map(
  installedJevResearchProtocolDocuments.map((doc) => {
    const resolved = Result.getOrThrow(jevProtocolHashForDocument(doc))
    return [resolved.protocolHash, resolved.protocol]
  }),
)

export const isServingEligibleJevProtocolHash = (protocolHash: string): boolean =>
  servingEligibleProtocolHashes.has(protocolHash)

export const resolveInstalledJevProtocolByHash = (protocolHash: string): JevProtocol | undefined =>
  installedResearchProtocolsByHash.get(protocolHash)

interface ChartStrategyRuntime {
  readonly definition: StrategyDefinition<
    JevDecisionEvidence,
    JevContractError,
    ChartEntryTarget,
    JevProtocol | EntryAblationPolicy
  >
  readonly provenance: RuntimeProvenance
}

interface MomentumStrategyRuntime {
  readonly definition: ReturnType<typeof makeRepeatedMomentumDefinition>
  readonly provenance: RuntimeProvenance
}

interface IntradayAlphaStrategyRuntime {
  readonly definition: ReturnType<typeof makeIntradayAlphaDefinition>
  readonly provenance: RuntimeProvenance
}
export type StrategyRuntime = ChartStrategyRuntime | MomentumStrategyRuntime | IntradayAlphaStrategyRuntime

export const isRepeatedMomentumRuntime = (runtime: StrategyRuntime): runtime is MomentumStrategyRuntime =>
  runtime.definition.parameters.schemaVersion === 'bayn.repeated-momentum-policy.v1'

export const isIntradayAlphaRuntime = (runtime: StrategyRuntime): runtime is IntradayAlphaStrategyRuntime =>
  runtime.definition.parameters.schemaVersion === 'bayn.intraday-alpha-policy.v2' ||
  runtime.definition.parameters.schemaVersion === 'bayn.intraday-alpha-policy.v3' ||
  runtime.definition.parameters.schemaVersion === 'bayn.intraday-alpha-policy.v4'

export const strategyTradingProtocol = (runtime: StrategyRuntime): JevProtocol => {
  const parameters = runtime.definition.parameters
  return 'sharedProtocol' in parameters ? parameters.sharedProtocol : parameters
}

export const supportsConcurrentDisjointPositions = (runtime: StrategyRuntime): boolean =>
  isIntradayAlphaRuntime(runtime) || isJevProtocolV52OrNewer(strategyTradingProtocol(runtime))

export const maximumConcurrentCycles = (runtime: StrategyRuntime): number => {
  if (!supportsConcurrentDisjointPositions(runtime)) return 1
  return isIntradayAlphaRuntime(runtime) ? Number.POSITIVE_INFINITY : strategyTradingProtocol(runtime).maximumPositions
}
