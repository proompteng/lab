import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import { orderRequestBody } from '../../broker/alpaca-mutations/decisions'
import { MutationOperation, MutationRoutingSchema } from '../../broker/alpaca-mutations/model'
import type { ExecutionBuild } from '../../build'
import { canonicalHashV1Result } from '../../hash'
import { Sha256Schema, StrictNonEmptyStringSchema, UtcInstantSchema, strictParseOptions } from '../../schemas'
import { nativeOrderSafetyFixture } from '../../system-assessment/operational-safety-orders.test-support'
import { Authority, IntentState, OrderSide } from '../contracts'
import { legacyMutationEventSchemaVersion } from '../legacy-wire'
import { SubmissionDenialReasonSchema } from '../submission-denial'
import { WriterFence } from '../writer-fence'
import {
  decideMutationOutcome,
  decideMutationStart,
  decideMutationStartReplay,
  decodeOutcomeInput,
  decodeStartInput,
  makeEventResult,
  makeMutationExecutionBuildAttributionResult,
  matchedMutationExecutionBuild,
  mutationExecutionBuildDigestResult,
  mutationIdResult,
  verifyMutationEventWithExecutionBuild,
  verifyMutationExecutionBuildAttribution,
} from './decisions'
import {
  ConsistencyDelay,
  HttpStatus,
  MutationEventType,
  mutationExecutionBuildSchemaVersion,
  Sequence,
  type MutationAuthorityBinding,
  type MutationIntentSnapshot,
} from './model'
import { decodeStoredMutationExecutionBuildWitnesses } from './postgres/execution-build'
import { makeNativePostgresMutationStore } from './program'
import { decodeStoredEvents } from './rows'

// Exact pre-PR d8eaaea5b strict MutationEventSchema (used by old system-assessment and Jev readers).
const PrePrStrictMutationEventSchema = Schema.Struct({
  schemaVersion: Schema.Literal(legacyMutationEventSchemaVersion),
  eventId: Sha256Schema,
  mutationId: Sha256Schema,
  intentId: Sha256Schema,
  sequence: Sequence,
  operation: Schema.Enum(MutationOperation),
  eventType: Schema.Enum(MutationEventType),
  requestHash: Sha256Schema,
  consistencyDelayMs: ConsistencyDelay,
  brokerOrderId: Schema.optionalKey(StrictNonEmptyStringSchema),
  requestId: Schema.optionalKey(StrictNonEmptyStringSchema),
  responseStatus: Schema.optionalKey(HttpStatus),
  responseContentHash: Schema.optionalKey(Sha256Schema),
  routing: Schema.optionalKey(MutationRoutingSchema),
  denialReason: Schema.optionalKey(SubmissionDenialReasonSchema),
  occurredAt: UtcInstantSchema,
})

const accountId = 'paper-build-evidence-account'
const generationHash = '1'.repeat(64)
const policyHash = '2'.repeat(64)
const decisionHash = '3'.repeat(64)
const intentId = Result.getOrThrow(canonicalHashV1Result({ fixture: 'execution-build-intent' }))
const requestHash = Result.getOrThrow(canonicalHashV1Result({ fixture: 'execution-build-request' }))
const responseContentHash = Result.getOrThrow(canonicalHashV1Result({ fixture: 'execution-build-response' }))
const brokerOrderId = '11111111-1111-4111-8111-111111111111'
const approvedAt = '2026-12-08T14:30:00.000Z'
const startedAt = '2026-12-08T14:30:01.000Z'
const acceptedAt = '2026-12-08T14:30:01.250Z'
const recoveredAt = '2026-12-08T14:30:05.000Z'

const buildA: ExecutionBuild = {
  sourceRevision: 'a'.repeat(40),
  imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
  imageDigest: `sha256:${'1'.repeat(64)}`,
}
const buildB: ExecutionBuild = {
  sourceRevision: 'b'.repeat(40),
  imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
  imageDigest: `sha256:${'2'.repeat(64)}`,
}
const thirdPartyBuild: ExecutionBuild = {
  sourceRevision: 'c'.repeat(40),
  imageRepository: 'registry.third-party.example/external/bayn',
  imageDigest: `sha256:${'3'.repeat(64)}`,
}

const authority: MutationAuthorityBinding = { accountId, generationHash }
const approvedIntent: MutationIntentSnapshot = {
  accountId,
  authorityGenerationHash: generationHash,
  policyHash,
  state: IntentState.Approved,
  side: OrderSide.Buy,
  strategyName: 'jev',
  updatedAt: approvedAt,
  generationAccountId: accountId,
  generationMaximum: Authority.Execution,
  generationRiskPolicyHash: policyHash,
  generationStrategyName: 'jev',
}
const acceptEvidence = {
  requestId: 'alpaca-req-accept-1',
  status: 200,
  contentHash: responseContentHash,
  observedAt: acceptedAt,
  routing: {
    startedAt: '2026-12-08T14:30:01.050Z',
    requestDispatchedAt: '2026-12-08T14:30:01.080Z',
    completedAt: acceptedAt,
  },
} as const

describe('mutation execution build witness', () => {
  test('keeps eventId stable for legacy readers while binding exact build into a separate attribution digest', () => {
    const unattributedStart = Result.getOrThrow(
      decideMutationStart(
        MutationOperation.Submit,
        Result.getOrThrow(
          decodeStartInput(MutationOperation.Submit, {
            intentId,
            requestHash,
            consistencyDelayMs: 1_000,
            occurredAt: startedAt,
          }),
        ),
        authority,
        approvedIntent,
        undefined,
      ),
    )
    const startInput = Result.getOrThrow(
      decodeStartInput(MutationOperation.Submit, {
        intentId,
        requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
        executionBuild: buildA,
      }),
    )
    const started = Result.getOrThrow(
      decideMutationStart(MutationOperation.Submit, startInput, authority, approvedIntent, undefined),
    )
    expect(started.event).toEqual(unattributedStart.event)
    expect(started.event).not.toHaveProperty('executionBuild')
    expect(Schema.decodeUnknownSync(PrePrStrictMutationEventSchema, strictParseOptions)(started.event)).toEqual(
      started.event,
    )
    const { eventId: startEventId, ...startMaterial } = started.event
    expect(startEventId).toBe(Result.getOrThrow(canonicalHashV1Result(startMaterial)))
    expect(started.executionBuildAttribution).toEqual({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId: startEventId,
      executionBuild: buildA,
      digest: Result.getOrThrow(mutationExecutionBuildDigestResult(startEventId, buildA)),
    })

    const acceptInput = Result.getOrThrow(
      decodeOutcomeInput('record-submit', {
        intentId,
        requestHash,
        occurredAt: acceptedAt,
        brokerOrderId,
        evidence: acceptEvidence,
        executionBuild: buildA,
      }),
    )
    const accepted = Result.getOrThrow(
      decideMutationOutcome(acceptInput, { _tag: 'SubmitAccepted' }, started.event, {
        state: IntentState.IoStarted,
        terminalOutcome: null,
      }),
    )
    expect(accepted._tag).toBe('AppendMutation')
    if (accepted._tag !== 'AppendMutation') throw new Error('expected AppendMutation')
    expect(accepted.event).not.toHaveProperty('executionBuild')
    expect(Schema.decodeUnknownSync(PrePrStrictMutationEventSchema, strictParseOptions)(accepted.event)).toEqual(
      accepted.event,
    )
    const { eventId: acceptEventId, ...acceptMaterial } = accepted.event
    expect(acceptEventId).toBe(Result.getOrThrow(canonicalHashV1Result(acceptMaterial)))
    expect(accepted.executionBuildAttribution).toEqual({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId: acceptEventId,
      executionBuild: buildA,
      digest: Result.getOrThrow(mutationExecutionBuildDigestResult(acceptEventId, buildA)),
    })

    const startWitness = Result.getOrThrow(
      verifyMutationEventWithExecutionBuild(
        started.event,
        started.executionBuildAttribution!.executionBuild,
        started.executionBuildAttribution!.digest,
      ),
    )
    const acceptWitness = Result.getOrThrow(
      verifyMutationEventWithExecutionBuild(
        accepted.event,
        accepted.executionBuildAttribution!.executionBuild,
        accepted.executionBuildAttribution!.digest,
      ),
    )
    expect(matchedMutationExecutionBuild(startWitness, acceptWitness)).toEqual(buildA)
  })

  test('distinguishes third-party, differing writer, and late recovery builds while preserving replay idempotency', () => {
    const startInputA = Result.getOrThrow(
      decodeStartInput(MutationOperation.Submit, {
        intentId,
        requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
        executionBuild: buildA,
      }),
    )
    const startedDecision = Result.getOrThrow(
      decideMutationStart(MutationOperation.Submit, startInputA, authority, approvedIntent, undefined),
    )
    const started = startedDecision.event

    // Replaying start from a newer or third-party build preserves the existing event without a write.
    for (const replayBuild of [buildB, thirdPartyBuild]) {
      const startReplayInput = Result.getOrThrow(
        decodeStartInput(MutationOperation.Submit, {
          intentId,
          requestHash,
          consistencyDelayMs: 1_000,
          occurredAt: startedAt,
          executionBuild: replayBuild,
        }),
      )
      expect(Result.getOrThrow(decideMutationStartReplay(MutationOperation.Submit, startReplayInput, started))).toEqual(
        {
          _tag: 'ReplayMutation',
          receipt: { event: started, started: false },
        },
      )
    }

    // Late recovery on build B attributes seq 2 & seq 3 to build B without copying build A from SUBMIT_STARTED.
    const unknownDecision = Result.getOrThrow(
      decideMutationOutcome(
        Result.getOrThrow(
          decodeOutcomeInput('record-submit', {
            intentId,
            requestHash,
            occurredAt: acceptedAt,
            executionBuild: buildB,
          }),
        ),
        { _tag: 'SubmitUnknown' },
        started,
        { state: IntentState.IoStarted, terminalOutcome: null },
      ),
    )
    expect(unknownDecision._tag).toBe('AppendMutation')
    if (unknownDecision._tag !== 'AppendMutation') throw new Error('expected AppendMutation')
    expect(unknownDecision.executionBuildAttribution?.executionBuild).toEqual(buildB)
    expect(unknownDecision.executionBuildAttribution?.eventId).toBe(unknownDecision.event.eventId)

    const recoveryDecision = Result.getOrThrow(
      decideMutationOutcome(
        Result.getOrThrow(
          decodeOutcomeInput('record-recovery', {
            intentId,
            requestHash,
            occurredAt: recoveredAt,
            brokerOrderId,
            evidence: {
              requestId: 'alpaca-req-recovery-1',
              status: 200,
              contentHash: responseContentHash,
              observedAt: recoveredAt,
            },
            executionBuild: thirdPartyBuild,
          }),
        ),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        unknownDecision.event,
        { state: IntentState.Unknown, terminalOutcome: null },
      ),
    )
    expect(recoveryDecision._tag).toBe('AppendMutation')
    if (recoveryDecision._tag !== 'AppendMutation') throw new Error('expected AppendMutation')
    expect(recoveryDecision.executionBuildAttribution?.executionBuild).toEqual(thirdPartyBuild)
    expect(recoveryDecision.executionBuildAttribution?.eventId).toBe(recoveryDecision.event.eventId)

    // Split writer/outcome pair (buildA start vs thirdPartyBuild or buildB outcome) never matches as one build.
    const startWitness = Result.getOrThrow(
      verifyMutationEventWithExecutionBuild(
        started,
        startedDecision.executionBuildAttribution!.executionBuild,
        startedDecision.executionBuildAttribution!.digest,
      ),
    )
    const recoveryWitness = Result.getOrThrow(
      verifyMutationEventWithExecutionBuild(
        recoveryDecision.event,
        recoveryDecision.executionBuildAttribution!.executionBuild,
        recoveryDecision.executionBuildAttribution!.digest,
      ),
    )
    expect(matchedMutationExecutionBuild(startWitness, recoveryWitness)).toBeNull()

    // Replaying an already-accepted outcome from build B returns ReplayMutation (no write, build A row unchanged).
    const acceptedA = Result.getOrThrow(
      decideMutationOutcome(
        Result.getOrThrow(
          decodeOutcomeInput('record-submit', {
            intentId,
            requestHash,
            occurredAt: acceptedAt,
            brokerOrderId,
            evidence: acceptEvidence,
            executionBuild: buildA,
          }),
        ),
        { _tag: 'SubmitAccepted' },
        started,
        { state: IntentState.IoStarted, terminalOutcome: null },
      ),
    )
    expect(acceptedA._tag).toBe('AppendMutation')
    if (acceptedA._tag !== 'AppendMutation') throw new Error('expected AppendMutation')
    const replayFromB = Result.getOrThrow(
      decideMutationOutcome(
        Result.getOrThrow(
          decodeOutcomeInput('record-submit', {
            intentId,
            requestHash,
            occurredAt: recoveredAt,
            brokerOrderId,
            evidence: acceptEvidence,
            executionBuild: buildB,
          }),
        ),
        { _tag: 'SubmitAccepted' },
        acceptedA.event,
        { state: IntentState.Acknowledged, terminalOutcome: null },
      ),
    )
    expect(replayFromB).toEqual({ _tag: 'ReplayMutation', event: acceptedA.event })
  })

  test('preserves historical unattributed event identity, decoding, and replay without backfilling', () => {
    const historicalStart = Result.getOrThrow(
      makeEventResult('begin-submit', {
        mutationId: Result.getOrThrow(mutationIdResult(intentId, MutationOperation.Submit)),
        intentId,
        sequence: 1,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitStarted,
        requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
      }),
    )
    expect(historicalStart).not.toHaveProperty('executionBuild')
    const { eventId, ...material } = historicalStart
    expect(eventId).toBe(Result.getOrThrow(canonicalHashV1Result(material)))

    const baseRow = {
      schema_version: historicalStart.schemaVersion,
      event_id: historicalStart.eventId,
      mutation_id: historicalStart.mutationId,
      intent_id: historicalStart.intentId,
      sequence: historicalStart.sequence,
      operation: historicalStart.operation,
      event_type: historicalStart.eventType,
      request_hash: historicalStart.requestHash,
      consistency_delay_ms: historicalStart.consistencyDelayMs,
      broker_order_id: null,
      request_id: null,
      response_status: null,
      response_content_hash: null,
      routing: null,
      denial_reason: null,
      occurred_at: historicalStart.occurredAt,
    }
    expect(Result.getOrThrow(decodeStoredEvents([baseRow]))).toEqual([historicalStart])

    const decodedWitnesses = Result.getOrThrow(
      decodeStoredMutationExecutionBuildWitnesses([
        {
          authority_generation_hash: generationHash,
          strategy_decision_hash: decisionHash,
          ...baseRow,
          execution_build: null,
          execution_build_digest: null,
        },
      ]),
    )
    expect(decodedWitnesses).toEqual([
      {
        authorityGenerationHash: generationHash,
        strategyDecisionHash: decisionHash,
        event: historicalStart,
        attribution: null,
      },
    ])

    const replayFromAttributedBuild = Result.getOrThrow(
      decideMutationStartReplay(
        MutationOperation.Submit,
        Result.getOrThrow(
          decodeStartInput(MutationOperation.Submit, {
            intentId,
            requestHash,
            consistencyDelayMs: 1_000,
            occurredAt: startedAt,
            executionBuild: buildA,
          }),
        ),
        historicalStart,
      ),
    )
    expect(replayFromAttributedBuild).toEqual({
      _tag: 'ReplayMutation',
      receipt: { event: historicalStart, started: false },
    })

    const acceptedAfterHistoricalStart = Result.getOrThrow(
      decideMutationOutcome(
        Result.getOrThrow(
          decodeOutcomeInput('record-submit', {
            intentId,
            requestHash,
            occurredAt: acceptedAt,
            brokerOrderId,
            evidence: acceptEvidence,
            executionBuild: buildA,
          }),
        ),
        { _tag: 'SubmitAccepted' },
        historicalStart,
        { state: IntentState.IoStarted, terminalOutcome: null },
      ),
    )
    expect(acceptedAfterHistoricalStart._tag).toBe('AppendMutation')
    if (acceptedAfterHistoricalStart._tag !== 'AppendMutation') throw new Error('expected AppendMutation')
    expect(acceptedAfterHistoricalStart.executionBuildAttribution?.executionBuild).toEqual(buildA)
    const acceptedWitness = Result.getOrThrow(
      verifyMutationEventWithExecutionBuild(
        acceptedAfterHistoricalStart.event,
        acceptedAfterHistoricalStart.executionBuildAttribution!.executionBuild,
        acceptedAfterHistoricalStart.executionBuildAttribution!.digest,
      ),
    )
    expect(matchedMutationExecutionBuild(decodedWitnesses[0]!, acceptedWitness)).toBeNull()
  })

  test('attributed mutation events pass unchanged operational-safety MUTATION_IDENTITY and pre-PR strict decoding', async () => {
    const { scan, source, entry, id, document, intent, authority: safetyAuthority } = await nativeOrderSafetyFixture()
    const orderHash = Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(intent))))
    const safetyStartedAt = entry.at(2)
    const startDecision = Result.getOrThrow(
      decideMutationStart(
        MutationOperation.Submit,
        Result.getOrThrow(
          decodeStartInput(MutationOperation.Submit, {
            intentId: id,
            requestHash: orderHash,
            consistencyDelayMs: 1_000,
            occurredAt: safetyStartedAt,
            executionBuild: buildA,
          }),
        ),
        { accountId: intent.accountId, generationHash: document.bindings.authorityGenerationHash },
        {
          accountId: intent.accountId,
          authorityGenerationHash: document.bindings.authorityGenerationHash,
          policyHash: document.bindings.policyHash,
          state: IntentState.Approved,
          side: intent.side,
          strategyName: intent.strategyName,
          updatedAt: entry.at(1),
          generationAccountId: intent.accountId,
          generationMaximum: Authority.Execution,
          generationRiskPolicyHash: document.bindings.policyHash,
          generationStrategyName: intent.strategyName,
        },
        undefined,
      ),
    )
    expect(startDecision.executionBuildAttribution?.executionBuild).toEqual(buildA)
    // Pre-PR strict parser decodes the event without rejecting any excess executionBuild property.
    const legacyDecoded = Schema.decodeUnknownSync(
      PrePrStrictMutationEventSchema,
      strictParseOptions,
    )(startDecision.event)
    expect(legacyDecoded).toEqual(startDecision.event)

    const audited = scan(
      {
        ...source,
        admissions: [
          {
            eventId: startDecision.event.eventId,
            intentId: id,
            authorityGenerationHash: document.bindings.authorityGenerationHash,
            capturedAt: safetyStartedAt,
            authority: safetyAuthority,
          },
        ],
      },
      [
        {
          authorityGenerationHash: document.bindings.authorityGenerationHash,
          strategyDecisionHash: document.bindings.strategyDecisionHash,
          event: legacyDecoded,
        },
      ],
    )
    expect(audited.checks.some((check) => check.code === 'MUTATION_IDENTITY' && check.status === 'PASS')).toBe(true)
    expect(audited.checks.filter((check) => check.status === 'VIOLATION')).toEqual([])
  })

  test('rejects tampered digests, incomplete attribution pairs, and malformed builds', async () => {
    const startDecision = Result.getOrThrow(
      decideMutationStart(
        MutationOperation.Submit,
        Result.getOrThrow(
          decodeStartInput(MutationOperation.Submit, {
            intentId,
            requestHash,
            consistencyDelayMs: 1_000,
            occurredAt: startedAt,
            executionBuild: buildA,
          }),
        ),
        authority,
        approvedIntent,
        undefined,
      ),
    )
    const attribution = startDecision.executionBuildAttribution!
    const validForBuildB = Result.getOrThrow(
      makeMutationExecutionBuildAttributionResult('begin-submit', startDecision.event.eventId, buildB),
    )

    // Tampered attribution digest / swapped eventId / swapped build / wrong schemaVersion fail closed.
    for (const tampered of [
      { ...attribution, eventId: 'f'.repeat(64) },
      { ...attribution, executionBuild: buildB },
      { ...attribution, digest: validForBuildB.digest },
      { ...attribution, schemaVersion: 'bayn.mutation-execution-build.v2' },
      { ...attribution, extra: 'unexpected' },
    ]) {
      expect(Result.isFailure(verifyMutationExecutionBuildAttribution('read', tampered))).toBe(true)
    }

    // Half-null, mismatched digest, or tampered eventId fail closed on witness verification.
    expect(Result.isFailure(verifyMutationEventWithExecutionBuild(startDecision.event, buildA, null))).toBe(true)
    expect(Result.isFailure(verifyMutationEventWithExecutionBuild(startDecision.event, null, attribution.digest))).toBe(
      true,
    )
    expect(
      Result.isFailure(verifyMutationEventWithExecutionBuild(startDecision.event, buildA, validForBuildB.digest)),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyMutationEventWithExecutionBuild(
          { ...startDecision.event, eventId: 'e'.repeat(64) },
          buildA,
          attribution.digest,
        ),
      ),
    ).toBe(true)

    const invalidBuilds: readonly unknown[] = [
      {},
      { ...buildA, sourceRevision: 'short' },
      { ...buildA, sourceRevision: 'A'.repeat(40) },
      { ...buildA, imageRepository: 'no-registry-slash' },
      { ...buildA, imageDigest: '1'.repeat(64) },
      { ...buildA, extra: 'unexpected' },
    ]
    for (const executionBuild of invalidBuilds) {
      expect(
        Result.isFailure(
          decodeStartInput(MutationOperation.Submit, {
            intentId,
            requestHash,
            consistencyDelayMs: 1_000,
            occurredAt: startedAt,
            executionBuild,
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          decodeOutcomeInput('record-submit', {
            intentId,
            requestHash,
            occurredAt: acceptedAt,
            executionBuild: executionBuild as ExecutionBuild,
          }),
        ),
      ).toBe(true)
      const storeResult = await Effect.runPromise(
        makeNativePostgresMutationStore(executionBuild as ExecutionBuild).pipe(
          Effect.provideService(PgClient.PgClient, {} as PgClient.PgClient),
          Effect.provideService(WriterFence, {
            check: Effect.void,
            transaction: (effect) => effect,
          }),
          Effect.result,
        ),
      )
      expect(storeResult).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'OperationalError',
          component: 'config',
          operation: 'mutation-store',
        },
      })
    }
  })
})
