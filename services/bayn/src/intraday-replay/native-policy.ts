import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import { JevBatchPlanVersion } from '../jev/batch'
import {
  EntryAblationPolicySchema,
  entryAblationStrategyIdentity,
  makeEntryAblationPolicy,
} from '../jev/entry-ablation-policy'
import { JevProtocolSchema, jevBehaviorHashForProtocol, type JevProtocol } from '../jev/protocol'
import { installedJevResearchProtocolDocuments, loadSharedJevProtocol } from '../strategy'
import {
  RepeatedMomentumPolicySchema,
  makeRepeatedMomentumPolicy,
  repeatedMomentumStrategyIdentity,
} from '../strategy/repeated-momentum/policy'
import { Sha256Schema } from '../schemas'
import {
  makeIntradayAlphaPolicy,
  makeIntradayAlphaV4Policy,
  makePureEtfPolicy,
} from '../strategy/intraday-alpha/policy'
import {
  makeResearchStrategyBinding,
  ResearchStrategyEngine,
  researchStrategyEngineMatchesRole,
  resolveExactResearchStrategyBinding,
  validateResearchStrategyBinding,
  type ResearchStrategyBinding,
} from '../system-assessment/strategy-binding'
import { SystemAssessmentError } from '../system-assessment/economics'

const CompiledReplayPolicySchema = Schema.Literals([
  JevResearchPolicy.Candidate,
  JevResearchPolicy.Ablation,
  JevResearchPolicy.Momentum,
])
export const NativeReplayPolicySchema = Schema.Literals([
  ...CompiledReplayPolicySchema.literals,
  JevResearchPolicy.Incumbent,
])
export type NativeReplayPolicy = typeof NativeReplayPolicySchema.Type

export const NativeReplayIdentitySchema = Schema.Struct({
  policy: CompiledReplayPolicySchema,
  strategy: Schema.Struct({
    name: Schema.Literal('jev'),
    behaviorHash: Sha256Schema,
    parameterHash: Sha256Schema,
    parameterSchemaVersion: Schema.Union([
      JevProtocolSchema.fields.schemaVersion,
      EntryAblationPolicySchema.fields.schemaVersion,
      RepeatedMomentumPolicySchema.fields.schemaVersion,
    ]),
  }),
  protocolHash: Sha256Schema,
  planVersion: Schema.NullOr(Schema.Enum(JevBatchPlanVersion)),
})

/** All native policies are compiled into the same replay executable; their economic identities remain distinct. */
export const nativeReplayPolicyIdentity = <ReplayPolicy extends NativeReplayPolicy>(
  policy: ReplayPolicy,
  protocol: JevProtocol,
) =>
  Result.gen(function* () {
    if (policy === JevResearchPolicy.Ablation)
      return {
        policy,
        ...(yield* entryAblationStrategyIdentity(makeEntryAblationPolicy(protocol))),
        planVersion: JevBatchPlanVersion.Ablation,
      }
    if (policy === JevResearchPolicy.Momentum)
      return {
        policy,
        ...(yield* repeatedMomentumStrategyIdentity(makeRepeatedMomentumPolicy(protocol))),
        planVersion: null,
      }
    const strategy = {
      name: 'jev' as const,
      behaviorHash: jevBehaviorHashForProtocol(protocol),
      parameterHash: yield* canonicalHashV1Result(protocol),
      parameterSchemaVersion: protocol.schemaVersion,
    }
    return {
      policy,
      strategy,
      protocolHash: yield* makeStrategyProtocolHashResult(strategy),
      planVersion: JevBatchPlanVersion.V8,
    }
  })

export const nativeReplayPolicyManifest = (protocol: JevProtocol) =>
  Result.all(CompiledReplayPolicySchema.literals.map((policy) => nativeReplayPolicyIdentity(policy, protocol)))

/** The new catalog names implementations; Candidate and Incumbent are economic roles only. */
export const nativeReplayStrategyManifest = (protocol: JevProtocol) =>
  Result.all([
    makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
    makeResearchStrategyBinding({
      engine: ResearchStrategyEngine.IntradayAlpha,
      parameters: makeIntradayAlphaPolicy(protocol),
    }),
    makeResearchStrategyBinding({
      engine: ResearchStrategyEngine.PureEtf,
      parameters: makePureEtfPolicy(protocol),
    }),
    makeResearchStrategyBinding({
      engine: ResearchStrategyEngine.IntradayAlphaV4,
      parameters: makeIntradayAlphaV4Policy(protocol),
    }),
    makeResearchStrategyBinding({
      engine: ResearchStrategyEngine.EntryAblation,
      parameters: makeEntryAblationPolicy(protocol),
    }),
    makeResearchStrategyBinding({
      engine: ResearchStrategyEngine.RepeatedMomentum,
      parameters: makeRepeatedMomentumPolicy(protocol),
    }),
  ])

const deduplicateCompiledBindings = (entries: readonly ResearchStrategyBinding[]) =>
  Result.gen(function* () {
    const unique: ResearchStrategyBinding[] = []
    const digestByProtocolHash = new Map<string, string>()
    for (const entry of entries) {
      const digest = yield* canonicalHashV1Result(entry)
      const existing = digestByProtocolHash.get(entry.protocolHash)
      if (existing !== undefined) {
        if (existing !== digest) {
          return yield* Result.fail(
            new SystemAssessmentError({
              message: 'Compiled strategy manifest contains conflicting duplicate protocolHash entries',
            }),
          )
        }
        continue
      }
      digestByProtocolHash.set(entry.protocolHash, digest)
      unique.push(entry)
    }
    return unique
  })

export const nativeReplayStrategyManifestForProtocols = (protocols: readonly JevProtocol[]) =>
  Result.gen(function* () {
    const baseProtocol = protocols[0]
    if (baseProtocol === undefined)
      return yield* Result.fail(
        new SystemAssessmentError({ message: 'Compiled strategy manifest requires at least one Jev protocol' }),
      )
    const jevBindings = yield* Result.all(
      protocols.map((protocol) =>
        makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
      ),
    )
    const nonJevBindings = yield* Result.all([
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.IntradayAlpha,
        parameters: makeIntradayAlphaPolicy(baseProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.PureEtf,
        parameters: makePureEtfPolicy(baseProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.IntradayAlphaV4,
        parameters: makeIntradayAlphaV4Policy(baseProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.EntryAblation,
        parameters: makeEntryAblationPolicy(baseProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.RepeatedMomentum,
        parameters: makeRepeatedMomentumPolicy(baseProtocol),
      }),
    ])
    const all = [...jevBindings, ...nonJevBindings]
    const seen = new Set<string>()
    for (const entry of all) {
      if (seen.has(entry.protocolHash))
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Compiled strategy manifest contains duplicate protocolHash entries' }),
        )
      seen.add(entry.protocolHash)
    }
    return all
  })

/**
 * Full v6 compiled replay manifest: emits the single authenticated serving root plus distinct
 * installed Jev research definitions sharing `ResearchStrategyEngine.Jev`, and every unrelated
 * research engine built from `loadSharedJevProtocol()`.
 */
export const compiledReplayStrategyManifest = () =>
  Result.gen(function* () {
    const sharedProtocol = yield* loadSharedJevProtocol()
    const jevBindings = yield* Result.all(
      installedJevResearchProtocolDocuments.map((parameters) =>
        makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters }),
      ),
    )
    const nonJevBindings = yield* Result.all([
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.IntradayAlpha,
        parameters: makeIntradayAlphaPolicy(sharedProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.PureEtf,
        parameters: makePureEtfPolicy(sharedProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.IntradayAlphaV4,
        parameters: makeIntradayAlphaV4Policy(sharedProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.EntryAblation,
        parameters: makeEntryAblationPolicy(sharedProtocol),
      }),
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.RepeatedMomentum,
        parameters: makeRepeatedMomentumPolicy(sharedProtocol),
      }),
    ])
    return [...jevBindings, ...nonJevBindings]
  })

const isCompiledCatalog = (
  value: JevProtocol | readonly ResearchStrategyBinding[],
): value is readonly ResearchStrategyBinding[] => Array.isArray(value)

export const nativeReplayStrategyIdentity = (
  policy: NativeReplayPolicy,
  raw: ResearchStrategyBinding,
  protocolOrCompiled: JevProtocol | readonly ResearchStrategyBinding[],
) =>
  Result.gen(function* () {
    const binding = yield* validateResearchStrategyBinding(raw)
    if (!researchStrategyEngineMatchesRole(policy, binding.engine))
      return yield* Result.fail(
        new SystemAssessmentError({ message: 'Replay binding differs from its compiled engine or policy role' }),
      )
    const compiled = isCompiledCatalog(protocolOrCompiled)
      ? protocolOrCompiled
      : yield* deduplicateCompiledBindings([
          ...(yield* nativeReplayStrategyManifest(protocolOrCompiled)),
          ...(yield* compiledReplayStrategyManifest()),
        ])
    const exact = yield* resolveExactResearchStrategyBinding(binding, compiled).pipe(
      Result.mapError(
        (cause) =>
          new SystemAssessmentError({
            message: 'Replay binding differs from its compiled engine or policy role',
            cause,
          }),
      ),
    )
    return {
      policy,
      strategy: exact.strategy,
      protocolHash: exact.protocolHash,
      planVersion:
        exact.engine === ResearchStrategyEngine.Jev
          ? JevBatchPlanVersion.V8
          : exact.engine === ResearchStrategyEngine.EntryAblation
            ? JevBatchPlanVersion.Ablation
            : null,
    }
  })
