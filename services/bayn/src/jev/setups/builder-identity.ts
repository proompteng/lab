import { Result, Schema } from 'effect'

import {
  EmbeddedSetupBuilderIdentitySchema,
  embeddedSetupBuilderIdentity,
  type EmbeddedSetupBuilderIdentity,
  type EmbeddedSetupBuilderRevisions,
} from '../../build'
import { compareCodePoint } from '../../compare'
import { canonicalHashV1Result } from '../../hash'
import { createInternalSlot } from '../../internal-brand'
import { Sha256Schema, StrictNonEmptyStringSchema, strictParseOptions } from '../../schemas'
import { JevContractError } from '../contract'
import rawBuilderRevisions from './builder-revisions.json'
import type { IncumbentSetupId } from './incumbent-metadata'
import type { AnySetupDefinition, CompiledServingPolicy, VerifiedSetupBuilderIdentity } from './types'

export const SETUP_BUILDER_REVISIONS_SCHEMA_VERSION = 'bayn.setup-builder-revisions.v1' as const
export const SETUP_BUILDER_SOURCE_SCHEMA_VERSION = 'bayn.setup-builder-source.v1' as const
export const SETUP_BUILDER_IDENTITY_SCHEMA_VERSION = 'bayn.setup-builder-identity.v1' as const

export const SetupBuilderRevisionsMapSchema = Schema.Struct({
  'xenon-opening-directional': Sha256Schema,
  'xenon-opening-pair': Sha256Schema,
  'xenon-rolling': Sha256Schema,
})
export type SetupBuilderRevisionsMap = typeof SetupBuilderRevisionsMapSchema.Type

export const SetupBuilderCommitmentSchema = Schema.Struct({
  schemaVersion: Schema.Literal(SETUP_BUILDER_REVISIONS_SCHEMA_VERSION),
  identityHash: Sha256Schema,
  revisions: Schema.Record(StrictNonEmptyStringSchema, Sha256Schema),
}).check(
  Schema.makeFilter((doc) => {
    if (Object.keys(doc.revisions).length === 0) {
      return [{ path: ['revisions'], issue: 'must contain at least one setup builder revision' }]
    }
    const expected = hashSetupBuilderIdentity(doc.revisions)
    if (Result.isFailure(expected) || expected.success !== doc.identityHash) {
      return [{ path: ['identityHash'], issue: 'must match canonical hash of setup builder revisions' }]
    }
    return []
  }),
)
export type SetupBuilderCommitment = typeof SetupBuilderCommitmentSchema.Type

export const SetupBuilderRevisionsSchema = Schema.Struct({
  schemaVersion: Schema.Literal(SETUP_BUILDER_REVISIONS_SCHEMA_VERSION),
  identityHash: Sha256Schema,
  revisions: SetupBuilderRevisionsMapSchema,
}).check(
  Schema.makeFilter((doc) => {
    const expected = hashSetupBuilderIdentity(doc.revisions)
    if (Result.isFailure(expected) || expected.success !== doc.identityHash) {
      return [{ path: ['identityHash'], issue: 'must match canonical hash of setup builder revisions' }]
    }
    return []
  }),
)
export type SetupBuilderRevisions = typeof SetupBuilderRevisionsSchema.Type

export const SetupBuilderSourceSnapshotSchema = Schema.Struct({
  schemaVersion: Schema.Literal(SETUP_BUILDER_SOURCE_SCHEMA_VERSION),
  setupId: StrictNonEmptyStringSchema,
  entrypoints: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1)),
  files: Schema.Record(Schema.String, Sha256Schema),
  builderRevision: Sha256Schema,
})
export type SetupBuilderSourceSnapshot = typeof SetupBuilderSourceSnapshotSchema.Type

export const SetupBuilderIdentityManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(SETUP_BUILDER_IDENTITY_SCHEMA_VERSION),
  identityHash: Sha256Schema,
  builders: Schema.Record(Schema.String, SetupBuilderSourceSnapshotSchema),
})
export type SetupBuilderIdentityManifest = typeof SetupBuilderIdentityManifestSchema.Type

const sortEntries = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).toSorted(([left], [right]) => compareCodePoint(left, right)))

export const hashSetupBuilderSource = (input: {
  readonly setupId: string
  readonly entrypoints: readonly string[]
  readonly files: Readonly<Record<string, string>>
}): Result.Result<string, JevContractError> =>
  canonicalHashV1Result({
    schemaVersion: SETUP_BUILDER_SOURCE_SCHEMA_VERSION,
    setupId: input.setupId,
    entrypoints: [...input.entrypoints].toSorted(compareCodePoint),
    files: sortEntries(input.files),
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Unable to hash setup builder source', cause })))

export const hashSetupBuilderIdentity = (
  revisions: Readonly<Record<string, string>>,
): Result.Result<string, JevContractError> =>
  canonicalHashV1Result({
    schemaVersion: SETUP_BUILDER_IDENTITY_SCHEMA_VERSION,
    revisions: sortEntries(revisions),
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Unable to hash setup builder identity', cause })))

const fail = (message: string, cause?: unknown): Result.Result<never, JevContractError> =>
  Result.fail(new JevContractError({ message, cause }))

export const verifySetupBuilderIdentityManifest = (
  raw: unknown,
  requiredSetupIds?: readonly string[],
): Result.Result<SetupBuilderIdentityManifest, JevContractError> =>
  Result.gen(function* () {
    const manifest = yield* Schema.decodeUnknownResult(
      SetupBuilderIdentityManifestSchema,
      strictParseOptions,
    )(raw).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Setup builder identity manifest is invalid', cause }),
      ),
    )
    const builderEntries = Object.entries(manifest.builders)
    if (builderEntries.length === 0) {
      return yield* fail('Setup builder identity manifest requires at least one builder')
    }
    const revisions: Record<string, string> = {}
    for (const [key, builder] of builderEntries) {
      if (key !== builder.setupId) {
        return yield* fail(`Setup builder identity key ${key} does not match setupId ${builder.setupId}`)
      }
      if (Object.keys(builder.files).length === 0) {
        return yield* fail(`Setup builder ${builder.setupId} requires a non-empty files map`)
      }
      const uniqueEntrypoints = new Set<string>()
      for (const entrypoint of builder.entrypoints) {
        if (uniqueEntrypoints.has(entrypoint)) {
          return yield* fail(`Setup builder ${builder.setupId} has duplicate entrypoint ${entrypoint}`)
        }
        uniqueEntrypoints.add(entrypoint)
        if (!Object.hasOwn(builder.files, entrypoint)) {
          return yield* fail(`Setup builder ${builder.setupId} is missing entrypoint bytes for ${entrypoint}`)
        }
      }
      const expectedRevision = yield* hashSetupBuilderSource({
        setupId: builder.setupId,
        entrypoints: builder.entrypoints,
        files: builder.files,
      })
      if (builder.builderRevision !== expectedRevision) {
        return yield* fail(`Setup builder ${builder.setupId} builderRevision does not match its source files`)
      }
      revisions[builder.setupId] = builder.builderRevision
    }
    const expectedIdentityHash = yield* hashSetupBuilderIdentity(revisions)
    if (manifest.identityHash !== expectedIdentityHash) {
      return yield* fail('Setup builder identityHash does not match builder revisions')
    }
    for (const requiredId of requiredSetupIds ?? []) {
      if (!Object.hasOwn(manifest.builders, requiredId)) {
        return yield* fail(`Setup builder identity manifest is missing required setup ${requiredId}`)
      }
    }
    return manifest
  })

const verifiedSetupBuilderIdentitySlot = createInternalSlot<VerifiedSetupBuilderIdentity>(
  'bayn.jev.verifiedSetupBuilderIdentity',
)

export const decodeVerifiedSetupBuilderIdentity = (raw: unknown, setupId: string): VerifiedSetupBuilderIdentity => {
  const decoded = Schema.decodeUnknownResult(SetupBuilderCommitmentSchema, strictParseOptions)(raw)
  if (Result.isFailure(decoded)) {
    throw new JevContractError({
      message: `Invalid setup builder commitment for ${setupId}`,
      cause: decoded.failure,
    })
  }
  if (!Object.hasOwn(decoded.success.revisions, setupId)) {
    throw new JevContractError({
      message: `Setup builder commitment is missing revision for ${setupId}`,
    })
  }
  const builderRevision = decoded.success.revisions[setupId]!
  const identity: VerifiedSetupBuilderIdentity = {
    setupId,
    builderRevision,
    identityHash: decoded.success.identityHash,
  }
  verifiedSetupBuilderIdentitySlot.attach(identity, {
    setupId,
    builderRevision,
    identityHash: decoded.success.identityHash,
  })
  return Object.freeze(identity)
}

const decodedCommittedRevisions = Schema.decodeUnknownSync(
  SetupBuilderRevisionsSchema,
  strictParseOptions,
)(rawBuilderRevisions)

export const committedIncumbentSetupBuilderRevisions: Readonly<EmbeddedSetupBuilderRevisions> = Object.freeze({
  'xenon-opening-directional': decodedCommittedRevisions.revisions['xenon-opening-directional'],
  'xenon-opening-pair': decodedCommittedRevisions.revisions['xenon-opening-pair'],
  'xenon-rolling': decodedCommittedRevisions.revisions['xenon-rolling'],
})

export const incumbentSetupBuilderIdentityHash: string = decodedCommittedRevisions.identityHash

const incumbentSetupBuilderIdentities: Readonly<Record<IncumbentSetupId, VerifiedSetupBuilderIdentity>> = Object.freeze(
  {
    'xenon-opening-directional': decodeVerifiedSetupBuilderIdentity(rawBuilderRevisions, 'xenon-opening-directional'),
    'xenon-opening-pair': decodeVerifiedSetupBuilderIdentity(rawBuilderRevisions, 'xenon-opening-pair'),
    'xenon-rolling': decodeVerifiedSetupBuilderIdentity(rawBuilderRevisions, 'xenon-rolling'),
  },
)

export const incumbentSetupBuilderIdentity = (setupId: IncumbentSetupId): VerifiedSetupBuilderIdentity =>
  incumbentSetupBuilderIdentities[setupId]

export const verifyEmbeddedSetupBuilderIdentity = (
  embedded: EmbeddedSetupBuilderIdentity | undefined = embeddedSetupBuilderIdentity,
  requirePresent = false,
): Result.Result<void, JevContractError> =>
  Result.gen(function* () {
    if (embedded === undefined) {
      if (requirePresent) {
        return yield* fail('Missing embedded setup builder identity')
      }
      return
    }
    const decoded = yield* Schema.decodeUnknownResult(
      EmbeddedSetupBuilderIdentitySchema,
      strictParseOptions,
    )(embedded).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Embedded setup builder identity is invalid', cause }),
      ),
    )
    if (decoded.setupBuilderIdentityHash !== incumbentSetupBuilderIdentityHash) {
      return yield* fail('Embedded setup builder identity hash differs from compiled commitments')
    }
    for (const setupId of Object.keys(committedIncumbentSetupBuilderRevisions) as readonly IncumbentSetupId[]) {
      if (decoded.setupBuilderRevisions[setupId] !== committedIncumbentSetupBuilderRevisions[setupId]) {
        return yield* fail(`Embedded setup builder revision for ${setupId} differs from compiled commitment`)
      }
    }
  })

const hasAuthenticBuilderIdentity = (
  candidate: VerifiedSetupBuilderIdentity,
  expectedSetupId: string,
  expectedRevision?: string,
  expectedIdentityHash?: string,
): Result.Result<VerifiedSetupBuilderIdentity, JevContractError> => {
  const verified = verifiedSetupBuilderIdentitySlot.get(candidate)
  if (verified === undefined) {
    return fail(`Setup builder identity for ${expectedSetupId} is not verified`)
  }
  if (
    verified.setupId !== expectedSetupId ||
    candidate.setupId !== verified.setupId ||
    candidate.builderRevision !== verified.builderRevision ||
    candidate.identityHash !== verified.identityHash
  ) {
    return fail(`Setup builder identity for ${expectedSetupId} does not match its verified commitment`)
  }
  if (expectedRevision !== undefined && verified.builderRevision !== expectedRevision) {
    return fail(`Setup builder revision for ${expectedSetupId} differs from committed value`)
  }
  if (expectedIdentityHash !== undefined && verified.identityHash !== expectedIdentityHash) {
    return fail(`Setup builder identityHash for ${expectedSetupId} differs from committed value`)
  }
  return Result.succeed(verified)
}

export const lookupVerifiedSetupBuilderRevisionForSetup = (
  setup: Pick<AnySetupDefinition, 'ref' | 'builderIdentity'>,
): Result.Result<string, JevContractError> =>
  Result.gen(function* () {
    yield* verifyEmbeddedSetupBuilderIdentity(embeddedSetupBuilderIdentity, false)
    const { setupId, behaviorHash } = setup.ref
    if (Object.hasOwn(committedIncumbentSetupBuilderRevisions, setupId)) {
      const expected = committedIncumbentSetupBuilderRevisions[setupId as IncumbentSetupId]
      if (setup.builderIdentity !== undefined) {
        yield* hasAuthenticBuilderIdentity(setup.builderIdentity, setupId, expected, incumbentSetupBuilderIdentityHash)
      }
      if (expected === behaviorHash) {
        return yield* fail(`Setup builder revision for ${setupId} must not equal static behaviorHash label`)
      }
      return expected
    }
    if (setup.builderIdentity === undefined) {
      return yield* fail(`Missing verified setup builder identity for ${setupId}`)
    }
    const verified = yield* hasAuthenticBuilderIdentity(setup.builderIdentity, setupId)
    if (verified.builderRevision === behaviorHash) {
      return yield* fail(`Setup builder revision for ${setupId} must not equal static behaviorHash label`)
    }
    return verified.builderRevision
  })

export const verifiedSetupBuilderRevisionForSetup = (
  setup: Pick<AnySetupDefinition, 'ref' | 'builderIdentity'>,
): string => Result.getOrThrow(lookupVerifiedSetupBuilderRevisionForSetup(setup))

export const lookupVerifiedSetupBuilderRevision = (
  setupId: string,
  policy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<string, JevContractError> =>
  Result.gen(function* () {
    if (policy !== undefined) {
      const setup = policy.setupById.get(setupId)
      if (setup === undefined) {
        return yield* fail(`Unknown setup builder id in policy: ${setupId}`)
      }
      return yield* lookupVerifiedSetupBuilderRevisionForSetup(setup)
    }
    yield* verifyEmbeddedSetupBuilderIdentity(embeddedSetupBuilderIdentity, false)
    if (!Object.hasOwn(committedIncumbentSetupBuilderRevisions, setupId)) {
      return yield* fail(`Unknown incumbent setup builder id: ${setupId}`)
    }
    return committedIncumbentSetupBuilderRevisions[setupId as IncumbentSetupId]
  })

export const verifiedSetupBuilderRevision = (
  setupId: string,
  policy?: CompiledServingPolicy<AnySetupDefinition>,
): string => Result.getOrThrow(lookupVerifiedSetupBuilderRevision(setupId, policy))
