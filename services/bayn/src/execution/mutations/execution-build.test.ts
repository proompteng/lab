import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import { MutationOperation } from '../../broker/alpaca-mutations/model'
import type { ExecutionBuild } from '../../build'
import { canonicalHashV1Result } from '../../hash'
import { Authority, IntentState, OrderSide } from '../contracts'
import { WriterFence } from '../writer-fence'
import {
  decideMutationOutcome,
  decideMutationStart,
  decideMutationStartReplay,
  decodeOutcomeInput,
  decodeStartInput,
  makeEventResult,
  mutationIdResult,
} from './decisions'
import { MutationEventType, type MutationAuthorityBinding, type MutationIntentSnapshot } from './model'
import { makeNativePostgresMutationStore } from './program'
import { decodeStoredEvents } from './rows'

const accountId = 'paper-build-evidence-account'
const generationHash = '1'.repeat(64)
const policyHash = '2'.repeat(64)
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
  test('binds exact sourceRevision, imageRepository, and imageDigest across a native start/accept pair', () => {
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
    expect(started.event.executionBuild).toEqual(buildA)
    const { eventId: startEventId, ...startMaterial } = started.event
    expect(startEventId).toBe(Result.getOrThrow(canonicalHashV1Result(startMaterial)))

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
    expect(accepted.event.executionBuild).toEqual(buildA)
    const { eventId: acceptEventId, ...acceptMaterial } = accepted.event
    expect(acceptEventId).toBe(Result.getOrThrow(canonicalHashV1Result(acceptMaterial)))
  })

  test('distinguishes differing writer and late recovery builds while preserving original emission on replay', () => {
    const startInputA = Result.getOrThrow(
      decodeStartInput(MutationOperation.Submit, {
        intentId,
        requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
        executionBuild: buildA,
      }),
    )
    const started = Result.getOrThrow(
      decideMutationStart(MutationOperation.Submit, startInputA, authority, approvedIntent, undefined),
    ).event

    // Replaying start from a newer image preserves original writer build A.
    const startReplayInputB = Result.getOrThrow(
      decodeStartInput(MutationOperation.Submit, {
        intentId,
        requestHash,
        consistencyDelayMs: 1_000,
        occurredAt: startedAt,
        executionBuild: buildB,
      }),
    )
    expect(Result.getOrThrow(decideMutationStartReplay(MutationOperation.Submit, startReplayInputB, started))).toEqual({
      _tag: 'ReplayMutation',
      receipt: { event: started, started: false },
    })

    // Late recovery on build B records build B without copying build A from SUBMIT_STARTED.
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
    expect(unknownDecision.event.executionBuild).toEqual(buildB)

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
            executionBuild: buildB,
          }),
        ),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        unknownDecision.event,
        { state: IntentState.Unknown, terminalOutcome: null },
      ),
    )
    expect(recoveryDecision._tag).toBe('AppendMutation')
    if (recoveryDecision._tag !== 'AppendMutation') throw new Error('expected AppendMutation')
    expect(started.executionBuild).toEqual(buildA)
    expect(recoveryDecision.event.executionBuild).toEqual(buildB)

    // Replaying an already-accepted outcome from build B preserves build A on SUBMIT_ACCEPTED.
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
    expect(replayFromB.event.executionBuild).toEqual(buildA)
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

    const decodedRows = Result.getOrThrow(
      decodeStoredEvents([
        {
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
          execution_build: null,
          occurred_at: historicalStart.occurredAt,
        },
      ]),
    )
    expect(decodedRows).toEqual([historicalStart])
    expect(decodedRows[0]).not.toHaveProperty('executionBuild')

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
    if (replayFromAttributedBuild._tag !== 'ReplayMutation') throw new Error('expected ReplayMutation')
    expect(replayFromAttributedBuild.receipt.event).not.toHaveProperty('executionBuild')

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
    expect(historicalStart.executionBuild).toBeUndefined()
    expect(acceptedAfterHistoricalStart.event.executionBuild).toEqual(buildA)
  })

  test('rejects malformed or incomplete execution builds at decode and native store boundaries', async () => {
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
