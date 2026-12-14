import { describe, expect, it } from 'vitest'

import {
  assessSessionResume,
  assertDistinctOperationIdAndInputDigest,
  canApplySteeringMode,
  CheckpointValidationError,
  computeBytesSha256,
  computeCanonicalInputDigest,
  containsAuthOrSecretMaterial,
  defaultProviderCapabilities,
  DURABLE_CHECKPOINT_CONTRACT_VERSION,
  durableCheckpointStateSchema,
  durableOperationRecordSchema,
  durableRunCheckpointSchema,
  evaluateOperationReplayPolicy,
  evaluateProviderCapabilities,
  fromVerifiedArtifactReceipt,
  IdentityMismatchError,
  initialSteeringCursor,
  initialTurnCursor,
  InvalidStateTransitionError,
  makeLogicalOperationId,
  MAX_CHECKPOINT_PAYLOAD_BYTES,
  MissingResultBodyError,
  opaqueResultRefSchema,
  providerCapabilitiesSchema,
  resolveProviderCapabilities,
  restoreResumableStepBody,
  ResultBodyDigestMismatchError,
  steeringCursorSchema,
  toJournalCheckpointSummary,
  turnCursorSchema,
  type DurableOperationRecord,
  type DurableRunCheckpoint,
} from './contract'

const runIdentity = {
  agentRunUid: '075d9eab-4230-42d1-80f6-6761f0768d50',
  namespace: 'agents',
  name: 'durable-run-1',
  specHash: 'a'.repeat(64),
  workspaceUid: 'pvc-uid-0001',
} as const

const makeRef = (
  body: Uint8Array,
  ref = 'agentruns/agents/durable-run-1/075d9eab-4230-42d1-80f6-6761f0768d50/step-1.json',
) =>
  opaqueResultRefSchema.parse({
    kind: 'artifact_store',
    ref,
    sha256: computeBytesSha256(body),
    bytes: body.byteLength,
    contentType: 'application/json',
    accessControl: 'agent_run_private',
    verifiedReadback: true,
  })

describe('durable AgentRun checkpoint contract', () => {
  describe('canonical input digest and distinct logical operation IDs', () => {
    it('computes identical SHA-256 digests regardless of key ordering or undefined properties', () => {
      const digestA = computeCanonicalInputDigest({
        b: 2,
        a: { z: true, y: [1, undefined, -0], omitted: undefined },
      })
      const digestB = computeCanonicalInputDigest({
        a: { y: [1, null, 0], z: true },
        b: 2,
      })

      expect(digestA).toBe(digestB)
      expect(digestA).toMatch(/^[a-f0-9]{64}$/)
      expect(computeCanonicalInputDigest({ a: [1, 2] })).not.toBe(computeCanonicalInputDigest({ a: [2, 1] }))
    })

    it('rejects non-deterministic, non-finite, non-plain, and circular inputs', () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular

      for (const bad of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        1n,
        () => {},
        Symbol('x'),
        new Date(),
        new Map(),
        circular,
      ]) {
        expect(() => computeCanonicalInputDigest(bad)).toThrow(CheckpointValidationError)
      }
    })

    it('enforces logical operation IDs distinct from input digests and free of traversal or auth material', () => {
      const digest = computeCanonicalInputDigest({ step: 'test', command: 'vitest' })
      const opId = makeLogicalOperationId('turn', '1', 'tool/call-1')
      expect(opId).toBe('turn:1:tool/call-1')
      expect(() => assertDistinctOperationIdAndInputDigest(opId, digest)).not.toThrow()

      expect(() => assertDistinctOperationIdAndInputDigest(digest, digest)).toThrow(CheckpointValidationError)
      expect(() => assertDistinctOperationIdAndInputDigest(`sha256:${digest}`, digest)).toThrow(
        CheckpointValidationError,
      )
      expect(() => assertDistinctOperationIdAndInputDigest('turn/../escape', digest)).toThrow(CheckpointValidationError)
      expect(() => assertDistinctOperationIdAndInputDigest('turn:with spaces', digest)).toThrow(
        CheckpointValidationError,
      )
      expect(() => assertDistinctOperationIdAndInputDigest('ghp_1234567890abcdef123456', digest)).toThrow(
        CheckpointValidationError,
      )
    })
  })

  describe('bounded reference-only checkpoints and auth/model-text hygiene', () => {
    it('rejects presigned URLs, query parameters, userinfo, JWTs, tokens, and private keys in opaque refs', () => {
      const digest = 'b'.repeat(64)
      for (const badRef of [
        's3://bucket/key?X-Amz-Signature=deadbeef',
        'https://user:pass@storage.internal/bucket/key',
        'agentruns/agents/run/uid/step#frag',
        'agentruns/agents/../other/key',
        'agentruns/agents/run/Bearer eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234',
        'agentruns/agents/run/ghp_secretTokenValue1234567890',
        'agentruns/agents/run/key\nwith-newline',
        ' agentruns/agents/run/padded',
      ]) {
        expect(
          opaqueResultRefSchema.safeParse({
            kind: 'artifact_store',
            ref: badRef,
            sha256: digest,
            bytes: 12,
          }).success,
        ).toBe(false)
      }

      expect(containsAuthOrSecretMaterial('-----BEGIN PRIVATE KEY-----\nabc')).toBe(true)
      expect(containsAuthOrSecretMaterial('sk-live-secret-token-value-1234')).toBe(true)
      expect(containsAuthOrSecretMaterial('AKIAIOSFODNN7EXAMPLE')).toBe(true)
      expect(containsAuthOrSecretMaterial('agentruns/agents/run-1/uid/turn-1.json')).toBe(false)
    })

    it('enforces strict schemas, duplicate ref rejection, and the 8 KiB checkpoint payload budget', () => {
      const caps = defaultProviderCapabilities('codex-app-server', 'codex')
      const baseState = {
        contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
        turn: initialTurnCursor(),
        steering: initialSteeringCursor(),
        capabilities: caps,
        artifactRefs: [],
        workspaceCommitSha: null,
        cancellation: null,
        terminal: null,
      }
      expect(durableCheckpointStateSchema.safeParse(baseState).success).toBe(true)

      // Rejects unknown fields that could carry prompts or model text.
      expect(
        durableCheckpointStateSchema.safeParse({
          ...baseState,
          prompt: 'must never enter checkpoint state',
        }).success,
      ).toBe(false)

      // Rejects duplicate refs.
      const dupRef = makeRef(Buffer.from('ok'))
      expect(
        durableCheckpointStateSchema.safeParse({
          ...baseState,
          artifactRefs: [dupRef, dupRef],
        }).success,
      ).toBe(false)

      // Rejects payloads exceeding the 8 KiB byte budget even when individual fields are valid.
      const oversizedRefs = Array.from({ length: 16 }, (_, index) => ({
        kind: 'artifact_store' as const,
        ref: `agentruns/agents/run-1/${'x'.repeat(460)}/${index}`,
        sha256: 'c'.repeat(64),
        bytes: 42,
        contentType: 'application/vnd.agents.durable-checkpoint-artifact+json',
        accessControl: 'agent_run_private' as const,
        verifiedReadback: true,
      }))
      const oversizedState = {
        ...baseState,
        artifactRefs: oversizedRefs,
      }
      expect(Buffer.byteLength(JSON.stringify(oversizedState), 'utf8')).toBeGreaterThan(MAX_CHECKPOINT_PAYLOAD_BYTES)
      const parsedOversized = durableCheckpointStateSchema.safeParse(oversizedState)
      expect(parsedOversized.success).toBe(false)
      if (!parsedOversized.success) {
        expect(parsedOversized.error.issues.some((issue) => issue.message.includes('byte budget'))).toBe(true)
      }
    })

    it('projects a Restate-journal-safe summary with zero auth material or text payloads', () => {
      const now = '2026-12-13T21:00:00.000Z'
      const body = Buffer.from('{"summary":"private model output"}')
      const resultRef = fromVerifiedArtifactReceipt(
        {
          key: 'agentruns/agents/durable-run-1/075d9eab-4230-42d1-80f6-6761f0768d50/result.json',
          sha256: computeBytesSha256(body),
          bytes: body.byteLength,
          verifiedReadback: true,
        },
        { contentType: 'application/json' },
      )
      const checkpoint: DurableRunCheckpoint = durableRunCheckpointSchema.parse({
        contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
        identity: runIdentity,
        invocationId: 'inv_123',
        currentAttempt: 2,
        attemptOwnerId: 'pod-uid-2',
        version: 4,
        status: 'succeeded',
        turn: {
          turnIndex: 3,
          completedTurns: 3,
          status: 'completed',
          providerSessionHandle: 'thread_abc',
          providerTurnHandle: 'turn_3',
          activeOperationId: 'turn:3:dispatch',
          stateRef: resultRef,
        },
        steering: {
          lastObservedSeq: 5,
          lastAckedSeq: 5,
          gateSeq: 2,
          paused: false,
          lastDirectiveId: '11111111-2222-4333-8444-555555555555',
        },
        capabilities: defaultProviderCapabilities('codex-app-server', 'codex'),
        artifactRefs: [resultRef],
        workspaceCommitSha: 'e'.repeat(40),
        cancellation: null,
        terminal: {
          status: 'succeeded',
          operationId: 'finalize:1',
          reason: 'Completed cleanly',
          errorCode: null,
          resultRef,
          committedAt: now,
          committedAttempt: 2,
        },
        createdAt: now,
        updatedAt: now,
      })

      const summary = toJournalCheckpointSummary(checkpoint)
      expect(summary).toEqual({
        contractVersion: 1,
        agentRunUid: runIdentity.agentRunUid,
        specHash: runIdentity.specHash,
        workspaceUid: runIdentity.workspaceUid,
        attempt: 2,
        version: 4,
        status: 'succeeded',
        turnIndex: 3,
        completedTurns: 3,
        steeringObservedSeq: 5,
        steeringAckedSeq: 5,
        steeringPaused: false,
        activeOperationId: 'turn:3:dispatch',
        terminalStatus: 'succeeded',
        terminalResultSha256: resultRef.sha256,
      })
      expect(JSON.stringify(summary)).not.toContain('Completed cleanly')
      expect(JSON.stringify(summary)).not.toContain('private model output')
    })

    it('enforces cursor cross-field bounds', () => {
      expect(
        turnCursorSchema.safeParse({
          ...initialTurnCursor(),
          turnIndex: 1,
          completedTurns: 2,
        }).success,
      ).toBe(false)

      expect(
        steeringCursorSchema.safeParse({
          ...initialSteeringCursor(),
          lastObservedSeq: 3,
          lastAckedSeq: 4,
        }).success,
      ).toBe(false)

      expect(
        steeringCursorSchema.safeParse({
          ...initialSteeringCursor(),
          lastObservedSeq: 3,
          gateSeq: 4,
        }).success,
      ).toBe(false)
    })
  })

  describe('resumable step result body restoration', () => {
    const body = Buffer.from('{"filesChanged":["a.ts"]}', 'utf8')
    const now = '2026-12-13T21:00:00.000Z'

    const succeededOp = (overrides: Partial<DurableOperationRecord> = {}): DurableOperationRecord =>
      durableOperationRecordSchema.parse({
        agentRunUid: runIdentity.agentRunUid,
        operationId: 'turn:1:model',
        inputDigest: computeCanonicalInputDigest({ turn: 1 }),
        kind: 'provider_turn',
        effectClass: 'non_idempotent_write',
        resumable: true,
        status: 'succeeded',
        outcomeCertainty: 'confirmed_applied',
        version: 3,
        createdAttempt: 1,
        fencedAttempt: 1,
        dispatchCount: 1,
        resultRef: makeRef(body),
        errorCode: null,
        errorSummary: null,
        retryable: false,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...overrides,
      })

    it('restores and verifies externalized body bytes against ref digest and size', async () => {
      const restored = await restoreResumableStepBody(succeededOp(), runIdentity, async () => body)
      expect(Buffer.from(restored).toString('utf8')).toBe('{"filesChanged":["a.ts"]}')
    })

    it('fails with MissingResultBodyError when the external body is missing (receipt alone cannot restore it)', async () => {
      await expect(restoreResumableStepBody(succeededOp(), runIdentity, async () => null)).rejects.toBeInstanceOf(
        MissingResultBodyError,
      )

      const nonResumableWithoutRef = succeededOp({ resumable: false, resultRef: null })
      await expect(
        restoreResumableStepBody(nonResumableWithoutRef, runIdentity, async () => body),
      ).rejects.toBeInstanceOf(MissingResultBodyError)
    })

    it('fails with ResultBodyDigestMismatchError on tampered or truncated body bytes', async () => {
      await expect(
        restoreResumableStepBody(succeededOp(), runIdentity, async () => Buffer.from('{"filesChanged":["b.ts"]}')),
      ).rejects.toBeInstanceOf(ResultBodyDigestMismatchError)

      await expect(
        restoreResumableStepBody(succeededOp(), runIdentity, async () => body.subarray(0, 4)),
      ).rejects.toBeInstanceOf(ResultBodyDigestMismatchError)
    })

    it('fails on mismatched AgentRun UID or non-succeeded operation', async () => {
      await expect(
        restoreResumableStepBody(
          succeededOp(),
          { ...runIdentity, agentRunUid: '11111111-2222-4333-8444-555555555555' },
          async () => body,
        ),
      ).rejects.toBeInstanceOf(IdentityMismatchError)

      const inFlight = durableOperationRecordSchema.parse({
        ...succeededOp(),
        status: 'in_flight',
        outcomeCertainty: 'unknown',
        resultRef: null,
        completedAt: null,
      })
      await expect(restoreResumableStepBody(inFlight, runIdentity, async () => body)).rejects.toBeInstanceOf(
        InvalidStateTransitionError,
      )
    })
  })

  describe('operation replay policy and unknown-outcome safety', () => {
    it('never advises blind re-execution of interrupted writes and allows safe retry only for confirmed non-applied or read-only ops', () => {
      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'pending',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'confirmed_not_applied',
            retryable: false,
          },
          1,
        ),
      ).toBe('execute')

      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'succeeded',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'confirmed_applied',
            retryable: false,
          },
          2,
        ),
      ).toBe('reuse_verified_result')

      // Interrupted write from prior attempt MUST reconcile.
      for (const effectClass of ['idempotent_write', 'non_idempotent_write'] as const) {
        expect(
          evaluateOperationReplayPolicy(
            {
              status: 'in_flight',
              effectClass,
              fencedAttempt: 1,
              outcomeCertainty: 'unknown',
              retryable: false,
            },
            2,
          ),
        ).toBe('reconcile_required')
      }

      // Interrupted pure read from prior attempt may retry preserving operationId.
      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'in_flight',
            effectClass: 'read_only',
            fencedAttempt: 1,
            outcomeCertainty: 'unknown',
            retryable: false,
          },
          2,
        ),
      ).toBe('retry_with_same_operation_id')

      // Same-attempt in-flight belongs to active owner.
      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'in_flight',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 2,
            outcomeCertainty: 'unknown',
            retryable: false,
          },
          2,
        ),
      ).toBe('wait_active_owner')

      // Unknown outcome always requires reconciliation.
      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'unknown_outcome',
            effectClass: 'idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'unknown',
            retryable: false,
          },
          2,
        ),
      ).toBe('reconcile_required')

      // Confirmed-not-applied retryable failure can retry with same logical operationId.
      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'failed',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'confirmed_not_applied',
            retryable: true,
          },
          2,
        ),
      ).toBe('retry_with_same_operation_id')

      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'failed',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'confirmed_not_applied',
            retryable: false,
          },
          2,
        ),
      ).toBe('terminal_failure')

      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'failed',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'unknown',
            retryable: false,
          },
          2,
        ),
      ).toBe('reconcile_required')

      expect(
        evaluateOperationReplayPolicy(
          {
            status: 'cancelled',
            effectClass: 'non_idempotent_write',
            fencedAttempt: 1,
            outcomeCertainty: 'confirmed_not_applied',
            retryable: false,
          },
          2,
        ),
      ).toBe('already_cancelled')
    })
  })

  describe('testable provider capabilities', () => {
    it('defines self-consistent default profiles across built-in adapters and rejects contradictory overrides', () => {
      const codex = defaultProviderCapabilities('codex-app-server', 'codex')
      const agy = defaultProviderCapabilities('agy-cli', 'agy-ultra')
      const exec = defaultProviderCapabilities('exec', 'anypi')
      const custom = defaultProviderCapabilities('custom', 'future-provider')

      expect(canApplySteeringMode(codex, 'steer', { hasEffort: true })).toEqual({ supported: true, delivery: 'live' })
      expect(canApplySteeringMode(agy, 'steer')).toEqual({ supported: true, delivery: 'boundary' })
      expect(canApplySteeringMode(agy, 'steer', { hasEffort: true }).supported).toBe(false)
      expect(canApplySteeringMode(agy, 'interrupt')).toEqual({ supported: true, delivery: 'live' })
      expect(canApplySteeringMode(exec, 'pause').supported).toBe(false)
      expect(canApplySteeringMode(custom, 'steer').supported).toBe(false)

      expect(
        evaluateProviderCapabilities(codex, {
          durableWorkspaceResume: true,
          perTurnCheckpoints: true,
          steering: 'live_and_boundary',
          verifiableCancellationCleanup: true,
        }),
      ).toEqual({ satisfied: true, unsatisfied: [] })

      const execCheck = evaluateProviderCapabilities(exec, {
        durableWorkspaceResume: true,
        perTurnCheckpoints: true,
        steering: 'boundary_only',
      })
      expect(execCheck.satisfied).toBe(false)
      expect(execCheck.unsatisfied).toEqual([
        'perTurnCheckpoints required',
        'steering >= boundary_only required (actual: none)',
      ])

      // Contradictory capability matrices fail strict schema validation.
      expect(() =>
        resolveProviderCapabilities('exec', 'broken', { steering: 'none', supportsPauseResume: true }),
      ).toThrow()
      expect(() =>
        resolveProviderCapabilities('exec', 'broken', { steering: 'boundary_only', supportsInterrupt: true }),
      ).toThrow()
      expect(() =>
        resolveProviderCapabilities('exec', 'broken', { steering: 'live_and_boundary', supportsInterrupt: false }),
      ).toThrow()
      expect(() =>
        resolveProviderCapabilities('custom', 'broken', {
          durableWorkspaceResume: false,
          sessionResume: 'workspace_local',
        }),
      ).toThrow()
      expect(() =>
        providerCapabilitiesSchema.parse({
          ...custom,
          sessionResume: 'checkpoint_ref',
          supportsResumableStepArtifacts: false,
        }),
      ).toThrow()
    })

    it('assesses provider session resume safely across workspace UID, lifecycle, and resume scopes', () => {
      const now = '2026-12-13T21:00:00.000Z'
      const codex = defaultProviderCapabilities('codex-app-server', 'codex')
      const refCaps = resolveProviderCapabilities('custom', 'checkpoint-provider', {
        durableWorkspaceResume: true,
        sessionResume: 'checkpoint_ref',
        supportsResumableStepArtifacts: true,
        perTurnCheckpoints: true,
      })
      const stateRef = makeRef(Buffer.from('state-bytes'))

      const activeCheckpoint = durableRunCheckpointSchema.parse({
        contractVersion: DURABLE_CHECKPOINT_CONTRACT_VERSION,
        identity: runIdentity,
        invocationId: 'inv_1',
        currentAttempt: 1,
        attemptOwnerId: 'pod-1',
        version: 2,
        status: 'running',
        turn: {
          turnIndex: 1,
          completedTurns: 0,
          status: 'interrupted',
          providerSessionHandle: 'thread_1',
          providerTurnHandle: 'turn_1',
          activeOperationId: 'turn:1:dispatch',
          stateRef,
        },
        steering: initialSteeringCursor(),
        capabilities: codex,
        artifactRefs: [],
        workspaceCommitSha: null,
        cancellation: null,
        terminal: null,
        createdAt: now,
        updatedAt: now,
      })

      expect(assessSessionResume(codex, activeCheckpoint, runIdentity.workspaceUid)).toEqual({
        resumable: true,
        mode: 'workspace_local',
        handle: 'thread_1',
        stateRef,
      })
      expect(assessSessionResume(codex, activeCheckpoint, 'different-pvc-uid').resumable).toBe(false)
      expect(assessSessionResume(refCaps, activeCheckpoint, runIdentity.workspaceUid)).toEqual({
        resumable: true,
        mode: 'checkpoint_ref',
        handle: 'thread_1',
        stateRef,
      })
      expect(
        assessSessionResume(
          refCaps,
          { ...activeCheckpoint, turn: { ...activeCheckpoint.turn, stateRef: null } },
          runIdentity.workspaceUid,
        ).resumable,
      ).toBe(false)
      expect(
        assessSessionResume(
          codex,
          {
            ...activeCheckpoint,
            status: 'cancelling',
            cancellation: {
              requestedAt: now,
              requestedBy: 'operator',
              reason: 'stop',
              operationId: 'cancel:1',
              cleanupVerified: false,
              processesStopped: false,
              finalizedAt: null,
            },
          },
          runIdentity.workspaceUid,
        ).resumable,
      ).toBe(false)
    })
  })
})
