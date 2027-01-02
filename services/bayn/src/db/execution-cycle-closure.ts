import { Context, Data, Effect, Option, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { legacyCycleClosureSchemaVersion, legacyExecutionAuthorityToken } from '../execution/legacy-wire'
import type { JevProtocol } from '../jev/protocol'
import { incumbentXenonPolicyDescriptor } from '../jev/setups/incumbent-policy'
import {
  decodeRegisteredJevExecutionDecisionDocument,
  makeExecutionDecisionDocumentSchema,
  type DecisionValidationPolicyOptions,
} from '../shadow-decision-contract'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'

const makeExecutionCycleClosureMaterialSchema = (options?: DecisionValidationPolicyOptions) =>
  Schema.Struct({
    schemaVersion: Schema.Literal(legacyCycleClosureSchemaVersion),
    cycleId: Sha256Schema,
    entryDecisionHash: Sha256Schema,
    document: makeExecutionDecisionDocumentSchema(options),
    createdAt: UtcInstantSchema,
    expiresAt: UtcInstantSchema,
  }).check(
    Schema.makeFilter(
      (closure) =>
        closure.document.mode === legacyExecutionAuthorityToken &&
        closure.document.dispatchable &&
        closure.document.bindings.cycleId === closure.cycleId &&
        closure.document.submissionCutoffAt === closure.expiresAt &&
        closure.document.expiresAt === closure.expiresAt &&
        closure.document.createdAt === closure.createdAt &&
        (closure.document.strategyDecision?.schemaVersion !== 'bayn.jev-exit-target.v5' ||
          closure.document.strategyDecision.entryDecisionHash === closure.entryDecisionHash),
    ),
  )

const ExecutionCycleClosureMaterialSchema = makeExecutionCycleClosureMaterialSchema()

export const ExecutionCycleClosureSchema = Schema.Struct({
  ...ExecutionCycleClosureMaterialSchema.fields,
  contentHash: Sha256Schema,
}).check(
  Schema.makeFilter((closure) => {
    const { contentHash: _contentHash, ...material } = closure
    const expected = canonicalHashV1Result(material)
    return Result.isSuccess(expected) && expected.success === closure.contentHash
  }),
)

const makeExecutionCycleClosureSchema = (options?: DecisionValidationPolicyOptions) =>
  options?.servingPolicy !== undefined &&
  options.servingPolicy.policyVersionHash !== incumbentXenonPolicyDescriptor.policyVersionHash
    ? Schema.Struct({
        ...makeExecutionCycleClosureMaterialSchema(options).fields,
        contentHash: Sha256Schema,
      }).check(
        Schema.makeFilter((closure) => {
          const { contentHash: _contentHash, ...material } = closure
          const expected = canonicalHashV1Result(material)
          return Result.isSuccess(expected) && expected.success === closure.contentHash
        }),
      )
    : ExecutionCycleClosureSchema

export type ExecutionCycleClosureMaterial = typeof ExecutionCycleClosureMaterialSchema.Type
export type ExecutionCycleClosure = typeof ExecutionCycleClosureSchema.Type

export const makeExecutionCycleClosure = (
  material: ExecutionCycleClosureMaterial,
): Result.Result<ExecutionCycleClosure, 'ExecutionCycleClosureCanonicalizationFailed'> =>
  Result.map(canonicalHashV1Result(material), (contentHash) => ({ ...material, contentHash })).pipe(
    Result.mapError(() => 'ExecutionCycleClosureCanonicalizationFailed' as const),
  )

export class ExecutionCycleClosureStoreError extends Data.TaggedError('ExecutionCycleClosureStoreError')<{
  readonly operation: 'bind' | 'read' | 'bind-replan' | 'read-replan' | 'contains-intent'
  readonly failure: 'conflict' | 'decode' | 'invariant' | 'query'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface ExecutionCycleClosureStoreShape {
  readonly stageProtectionClose?: (
    closure: ExecutionCycleClosure,
  ) => Effect.Effect<boolean, ExecutionCycleClosureStoreError>
  readonly readStagedProtectionClose?: (
    proofId: string,
    cycleId: string,
  ) => Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError>
  readonly bind: (
    closure: ExecutionCycleClosure,
  ) => Effect.Effect<ExecutionCycleClosure, ExecutionCycleClosureStoreError>
  readonly read: (
    cycleId: string,
  ) => Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError>
  /** Appends a durable replacement close plan without mutating the first close plan. */
  readonly bindReplan: (
    closure: ExecutionCycleClosure,
  ) => Effect.Effect<ExecutionCycleClosure, ExecutionCycleClosureStoreError>
  readonly readLatestReplan: (
    cycleId: string,
  ) => Effect.Effect<Option.Option<ExecutionCycleClosure>, ExecutionCycleClosureStoreError>
  readonly containsIntent: (intentId: string) => Effect.Effect<boolean, ExecutionCycleClosureStoreError>
}

export class ExecutionCycleClosureStore extends Context.Service<
  ExecutionCycleClosureStore,
  ExecutionCycleClosureStoreShape
>()('@proompteng/bayn/db/execution-cycle-closure/ExecutionCycleClosureStore') {}

export const decodeExecutionCycleClosureResult = (
  input: unknown,
  options?: DecisionValidationPolicyOptions,
): Result.Result<ExecutionCycleClosure, Schema.SchemaError> =>
  Schema.decodeUnknownResult(makeExecutionCycleClosureSchema(options), strictParseOptions)(input) as Result.Result<
    ExecutionCycleClosure,
    Schema.SchemaError
  >

const RegisteredExecutionCycleClosureEnvelopeSchema = Schema.Struct({
  schemaVersion: Schema.Literal(legacyCycleClosureSchemaVersion),
  cycleId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  document: Schema.Unknown,
  createdAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  contentHash: Sha256Schema,
})

/** Offline cross-build verifier: reproduce every closure check against one preregistered Jev protocol. */
export const decodeRegisteredJevExecutionCycleClosureResult = (
  input: unknown,
  expectedProtocol: JevProtocol,
  options?: DecisionValidationPolicyOptions,
): Result.Result<ExecutionCycleClosure, ExecutionCycleClosureStoreError> =>
  Result.gen(function* () {
    const envelope = yield* Result.mapError(
      Schema.decodeUnknownResult(RegisteredExecutionCycleClosureEnvelopeSchema, strictParseOptions)(input),
      (cause) =>
        new ExecutionCycleClosureStoreError({
          operation: 'read',
          failure: 'decode',
          message: 'Registered Jev execution cycle closure envelope is malformed',
          cause,
        }),
    )
    const document = yield* Result.mapError(
      decodeRegisteredJevExecutionDecisionDocument(envelope.document, expectedProtocol, options),
      (cause) =>
        new ExecutionCycleClosureStoreError({
          operation: 'read',
          failure: 'decode',
          message: 'Registered Jev execution cycle closure decision failed its durable contract',
          cause,
        }),
    )
    const { contentHash, ...material } = { ...envelope, document }
    const expectedHash = yield* Result.mapError(
      canonicalHashV1Result(material),
      (cause) =>
        new ExecutionCycleClosureStoreError({
          operation: 'read',
          failure: 'invariant',
          message: 'Registered Jev execution cycle closure could not be hashed',
          cause,
        }),
    )
    if (
      document.mode !== legacyExecutionAuthorityToken ||
      !document.dispatchable ||
      document.bindings.cycleId !== envelope.cycleId ||
      document.submissionCutoffAt !== envelope.expiresAt ||
      document.expiresAt !== envelope.expiresAt ||
      document.createdAt !== envelope.createdAt ||
      (document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' &&
        document.strategyDecision.entryDecisionHash !== envelope.entryDecisionHash) ||
      expectedHash !== contentHash
    )
      return yield* Result.fail(
        new ExecutionCycleClosureStoreError({
          operation: 'read',
          failure: 'invariant',
          message: 'Registered Jev execution cycle closure differs from its bound decision or content hash',
        }),
      )
    return { ...material, contentHash } as ExecutionCycleClosure
  })
