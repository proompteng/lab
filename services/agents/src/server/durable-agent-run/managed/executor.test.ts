import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import * as restate from '@restatedev/restate-sdk'
import { SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'

import { ArtifactConflictError, type ArtifactUploadConfig } from '../../../artifact-storage'
import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import { RESOURCE_MAP } from '../../kube-types'
import { RESTATE_EXECUTION_INVOKE_PATH, RESTATE_JWT_V1_HEADER, RESTATE_SIGNATURE_SCHEME_HEADER } from '../auth'
import { runWorkspaceClaimName } from '../workspace'
import {
  createInMemoryManagedCheckpointStore,
  createInMemoryManagedOperationLedger,
  createS3ManagedCheckpointStore,
} from './checkpoint-store'
import {
  CheckpointAccessDeniedError,
  CheckpointBodyMissingError,
  CheckpointDigestMismatchError,
  computeCanonicalInputDigest,
  deriveApprovalId,
  deriveCheckpointRefId,
  deriveManagedOperationId,
  deriveRunInputCheckpointRefId,
  modelLogicalStepId,
  OperationInputConflictError,
  RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
  toolLogicalStepId,
} from './contracts'
import {
  createInMemoryManagedGenerationStore,
  createInMemoryWorkspaceFenceAuthority,
  createKubernetesWorkspaceFenceAuthority,
  createManagedExecutionExecutor,
} from './executor'
import {
  createManagedExecutionControllerHandler,
  createManagedExecutionJwtVerifier,
  createRemoteManagedExecutionClient,
  DURABLE_MANAGED_EXECUTION_BASE_PATH,
} from './http-bridge'
import {
  createManagedProviderRegistry,
  type ManagedProviderAdapter,
  ProviderAmbiguousOutcomeError,
  ProviderOperationInProgressError,
} from './provider-adapter'

const RUN_API = 'agents.proompteng.ai/v1alpha1'
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const RUN_UID = '075d9eab-4230-42d1-80f6-6761f0768d50'
const OTHER_RUN_UID = '11111111-2222-4333-8444-555555555555'
const AUTH_RECEIPT = '33333333-4444-4555-8666-777777777777'
const SPEC_HASH = 'c'.repeat(64)

const encodeBase58 = (bytes: Uint8Array): string => {
  let num = BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
  let out = ''
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out
    num /= 58n
  }
  for (const byte of bytes) {
    if (byte === 0) out = `1${out}`
    else break
  }
  return out
}

const generateRestateIdentityKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return {
    publicKeyV1: `publickeyv1_${encodeBase58(rawPublicKey)}`,
    privateKey,
  }
}

const signRestateJwt = async (privateKey: KeyObject, audience = RESTATE_MANAGED_EXECUTION_INVOKE_PATH) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ aud: audience, nbf: now - 5, exp: now + 60 })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey)
}

describe('managed checkpoint store (in-memory and S3-backed)', () => {
  const scopeA = { namespace: 'agents', name: 'run-a', uid: RUN_UID }
  const scopeB = { namespace: 'agents', name: 'run-b', uid: OTHER_RUN_UID }

  it('enforces immutable writes, readback SHA-256 verification, access scope isolation, and missing-body failure', async () => {
    const store = createInMemoryManagedCheckpointStore()
    const refId = deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH)
    const ref = await store.put(scopeA, {
      refId,
      kind: 'run_input',
      payload: { task: 'sensitive task body stays out of restate' },
    })

    // Idempotent duplicate write succeeds; conflicting write throws ArtifactConflictError.
    expect(
      await store.put(scopeA, {
        refId,
        kind: 'run_input',
        payload: { task: 'sensitive task body stays out of restate' },
      }),
    ).toEqual(ref)
    await expect(
      store.put(scopeA, {
        refId,
        kind: 'run_input',
        payload: { task: 'mutated task body' },
      }),
    ).rejects.toBeInstanceOf(ArtifactConflictError)

    // Verified readback returns original payload for owner scope, denies other scopes.
    expect(await store.read(scopeA, ref)).toEqual({ task: 'sensitive task body stays out of restate' })
    await expect(store.read(scopeB, ref)).rejects.toBeInstanceOf(CheckpointBodyMissingError)

    // Corrupted byte fails SHA-256 verification.
    store.corruptRaw(scopeA, ref, new TextEncoder().encode('{"tampered":true}'))
    await expect(store.read(scopeA, ref)).rejects.toBeInstanceOf(CheckpointDigestMismatchError)

    // Deleting backing object proves a receipt alone cannot restore a missing body.
    store.deleteRaw(scopeA, ref)
    await expect(store.read(scopeA, ref)).rejects.toBeInstanceOf(CheckpointBodyMissingError)
  })

  it('persists and verifies checkpoints via S3 SigV4 PUT (If-None-Match: *) and bounded GET readback', async () => {
    const objects = new Map<string, Uint8Array>()
    const s3Config: ArtifactUploadConfig = {
      endpoint: 'http://rook-ceph-rgw.rook-ceph.svc:80',
      accessKey: 'AKIAEXAMPLENOTREAL',
      secretKey: 'super-secret-s3-key-never-journaled',
      bucket: 'agents-artifacts',
      region: 'us-east-1',
      secure: false,
    }

    const fakeS3Fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /)
      const key = decodeURIComponent(url.pathname.replace(/^\/agents-artifacts\//, ''))
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'PUT') {
        if (headers.get('if-none-match') === '*' && objects.has(key)) {
          return new Response('', { status: 412 })
        }
        const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer())
        objects.set(key, bytes)
        return new Response('', { status: 200 })
      }
      const existing = objects.get(key)
      if (!existing) return new Response('NoSuchKey', { status: 404 })
      return new Response(new Uint8Array(existing), {
        status: 200,
        headers: { 'content-length': String(existing.byteLength) },
      })
    }) as unknown as typeof fetch

    const s3Store = createS3ManagedCheckpointStore({
      resolveConfig: async () => s3Config,
      fetch: fakeS3Fetch,
      now: () => new Date('2026-12-13T22:00:00Z'),
    })

    const refId = deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH)
    const ref = await s3Store.put(scopeA, {
      refId,
      kind: 'run_input',
      payload: { task: 's3 backed prompt body' },
    })
    expect(ref.verifiedReadback).toBe(true)
    expect(await s3Store.read(scopeA, ref)).toEqual({ task: 's3 backed prompt body' })

    // Copying raw bytes into another run's S3 key still fails envelope scope check.
    const [storedKey] = [...objects.keys()]
    const foreignKey = storedKey!.replace(
      `agentruns/${scopeA.namespace}/${scopeA.name}/${scopeA.uid}/`,
      `agentruns/${scopeB.namespace}/${scopeB.name}/${scopeB.uid}/`,
    )
    objects.set(foreignKey, new Uint8Array(objects.get(storedKey!)!))
    await expect(s3Store.read(scopeB, ref)).rejects.toBeInstanceOf(CheckpointAccessDeniedError)

    // Removing the S3 object makes readback fail with CheckpointBodyMissingError.
    objects.delete(storedKey!)
    await expect(s3Store.read(scopeA, ref)).rejects.toBeInstanceOf(CheckpointBodyMissingError)
  })
})

describe('managed execution executor, workspace fencing, unknown-outcome write protection, and signed HTTP bridge', () => {
  const scope = { namespace: 'agents', name: 'managed-run', uid: RUN_UID }
  const baseFence = {
    namespace: 'agents',
    name: 'managed-run',
    uid: RUN_UID,
    workspaceUid: 'pvc-uid-1',
    attemptGeneration: 1,
    invocationId: 'inv_managed_1',
  }

  const setup = (adapterOverrides: Partial<ManagedProviderAdapter> = {}) => {
    const checkpoints = createInMemoryManagedCheckpointStore()
    const ledger = createInMemoryManagedOperationLedger()
    const fence = createInMemoryWorkspaceFenceAuthority([
      {
        namespace: 'agents',
        name: 'managed-run',
        uid: RUN_UID,
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        invocationId: 'inv_managed_1',
        specHash: SPEC_HASH,
      },
    ])
    let allowAuthority = true
    const publishedApprovals: unknown[] = []
    const adapter: ManagedProviderAdapter = {
      provider: 'codex',
      executeModelStep: vi.fn(async () => ({ decision: 'final' as const, text: 'done' })),
      executeToolStep: vi.fn(async () => ({ output: { ok: true } })),
      reconcileOperation: vi.fn(async () => ({ outcome: 'unknown' as const })),
      interruptRun: vi.fn(async () => ({ stopped: true as const, inFlightOutcome: 'stopped' as const })),
      ...adapterOverrides,
    }
    const backend = createManagedExecutionExecutor({
      checkpoints,
      ledger,
      providers: createManagedProviderRegistry([adapter]),
      fence,
      authority: {
        verifyExecution: async ({ action }) =>
          allowAuthority
            ? { allowed: true }
            : { allowed: false, reasonCode: action === 'tool_step' ? 'approval_authority_denied' : 'authority_denied' },
      },
      approvals: {
        publish: async (req) => {
          publishedApprovals.push(req)
        },
      },
    })
    return {
      checkpoints,
      ledger,
      fence,
      adapter,
      backend,
      publishedApprovals,
      setAuthority: (allowed: boolean) => {
        allowAuthority = allowed
      },
    }
  }

  it('detects inputDigest conflicts on operation replay and refuses blind retry of unknown-outcome writes', async () => {
    const executeToolStep = vi.fn(async () => {
      throw new ProviderAmbiguousOutcomeError('lost response after mutating external API')
    })
    const reconcileOperation = vi.fn(async () => ({ outcome: 'unknown' as const }))
    const { checkpoints, backend } = setup({ executeToolStep, reconcileOperation })

    const logicalStepId = toolLogicalStepId(1, 0)
    const operationId = deriveManagedOperationId(RUN_UID, logicalStepId)
    const toolBody = {
      toolName: 'git.push',
      arguments: { branch: 'codex/test' },
      effectClass: 'non_idempotent_write' as const,
    }
    const inputDigest = computeCanonicalInputDigest(toolBody)
    const inputRef = await checkpoints.put(scope, {
      refId: deriveCheckpointRefId(RUN_UID, operationId, 'tool_request'),
      kind: 'tool_request',
      payload: toolBody,
    })

    const call = {
      logicalStepId,
      operationId,
      toolName: 'git.push',
      effectClass: 'non_idempotent_write' as const,
      requiresApproval: false,
      inputDigest,
      inputRef,
    }

    // First attempt loses response -> reconciles -> unknown -> halts as unknown_outcome.
    const first = await backend.executeToolStep({
      fence: baseFence,
      provider: 'codex',
      specHash: SPEC_HASH,
      step: 1,
      call,
    })
    expect(first).toEqual({
      status: 'unknown_outcome',
      operationId,
      logicalStepId,
      toolName: 'git.push',
      effectClass: 'non_idempotent_write',
      inputDigest,
      reasonCode: 'dispatch_outcome_unknown',
    })
    expect(executeToolStep).toHaveBeenCalledTimes(1)

    // Retrying the same operationId NEVER calls executeToolStep again!
    const second = await backend.executeToolStep({
      fence: baseFence,
      provider: 'codex',
      specHash: SPEC_HASH,
      step: 1,
      call,
    })
    expect(second.status).toBe('unknown_outcome')
    expect(executeToolStep).toHaveBeenCalledTimes(1)

    // Attempting to reuse the same operationId with a mutated inputDigest fails with OperationInputConflictError.
    const mutatedBody = {
      toolName: 'git.push',
      arguments: { branch: 'main' },
      effectClass: 'non_idempotent_write' as const,
    }
    const mutatedRef = await checkpoints.put(scope, {
      refId: deriveCheckpointRefId(RUN_UID, deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 1)), 'tool_request'),
      kind: 'tool_request',
      payload: mutatedBody,
    })
    await expect(
      backend.executeToolStep({
        fence: baseFence,
        provider: 'codex',
        specHash: SPEC_HASH,
        step: 1,
        call: {
          ...call,
          inputDigest: computeCanonicalInputDigest(mutatedBody),
          inputRef: mutatedRef,
        },
      }),
    ).rejects.toBeInstanceOf(OperationInputConflictError)
  })

  it('re-verifies fresh authority before executing an approved tool and surfaces in-progress reconciliation as retryable', async () => {
    const executeToolStep = vi.fn(async () => ({ output: { applied: true } }))
    const reconcileOperation = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'in_progress' as const })
      .mockResolvedValueOnce({ outcome: 'completed' as const, toolOutput: { output: { reconciled: true } } })
    const { checkpoints, ledger, backend, setAuthority } = setup({ executeToolStep, reconcileOperation })

    const logicalStepId = toolLogicalStepId(1, 0)
    const operationId = deriveManagedOperationId(RUN_UID, logicalStepId)
    const body = { toolName: 'repo.write', arguments: { file: 'a.ts' }, effectClass: 'idempotent_write' as const }
    const inputDigest = computeCanonicalInputDigest(body)
    const inputRef = await checkpoints.put(scope, {
      refId: deriveCheckpointRefId(RUN_UID, operationId, 'tool_request'),
      kind: 'tool_request',
      payload: body,
    })
    const approvalId = deriveApprovalId(RUN_UID, operationId, inputDigest)
    const call = {
      logicalStepId,
      operationId,
      toolName: 'repo.write',
      effectClass: 'idempotent_write' as const,
      requiresApproval: true,
      inputDigest,
      inputRef,
    }
    const approvalEvidence = {
      approvalId,
      authorizationReceiptId: AUTH_RECEIPT,
      actorRef: 'operator:alice',
      decidedAt: '2026-12-13T22:00:00Z',
      attemptGeneration: 1,
    }

    // Revoked authority blocks execution even with a previously granted approval decision.
    setAuthority(false)
    const revoked = await backend.executeToolStep({
      fence: baseFence,
      provider: 'codex',
      specHash: SPEC_HASH,
      step: 1,
      call,
      approvalEvidence,
    })
    expect(revoked).toEqual({ status: 'authority_revoked', reasonCode: 'approval_authority_denied' })
    expect(executeToolStep).not.toHaveBeenCalled()

    // Restore authority and simulate a prior crashed dispatch -> first retry sees in_progress, second adopts completed!
    setAuthority(true)
    await ledger.reserve({
      agentRunUid: RUN_UID,
      operationId,
      logicalStepId,
      kind: 'tool',
      toolName: 'repo.write',
      effectClass: 'idempotent_write',
      inputDigest,
      workspaceUid: 'pvc-uid-1',
      attemptGeneration: 1,
    })

    await expect(
      backend.executeToolStep({
        fence: baseFence,
        provider: 'codex',
        specHash: SPEC_HASH,
        step: 1,
        call,
        approvalEvidence,
      }),
    ).rejects.toBeInstanceOf(ProviderOperationInProgressError)

    const adopted = await backend.executeToolStep({
      fence: baseFence,
      provider: 'codex',
      specHash: SPEC_HASH,
      step: 1,
      call,
      approvalEvidence,
    })
    expect(adopted.status).toBe('completed')
    if (adopted.status === 'completed') {
      expect(adopted.adoptedFromReconciliation).toBe(true)
      expect(await checkpoints.read(scope, adopted.resultRef)).toEqual({
        toolName: 'repo.write',
        outcome: 'completed',
        output: { reconciled: true },
      })
    }
    expect(executeToolStep).not.toHaveBeenCalled()
  })

  it('fences writers against live Kubernetes AgentRun and RWOP workspace PVC validation', async () => {
    const claimName = runWorkspaceClaimName(RUN_UID)
    const run = {
      apiVersion: RUN_API,
      kind: 'AgentRun',
      metadata: { name: 'managed-run', namespace: 'agents', uid: RUN_UID },
      spec: { agentRef: { name: 'codex-agent' }, runtime: { type: 'job', config: { execution: 'restate' } } },
      status: {
        phase: 'Running',
        runtimeRef: { workspaceUid: 'pvc-uid-1', restateInvocationId: 'inv_managed_1' },
      },
    }
    const liveSpecHash = hashAgentRunImmutableSpec(run)
    const pvc = {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: claimName,
        namespace: 'agents',
        uid: 'pvc-uid-1',
        labels: {
          'agents.proompteng.ai/agent-run': 'managed-run',
          'agents.proompteng.ai/run-uid': RUN_UID,
          'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
        },
        ownerReferences: [
          { apiVersion: RUN_API, kind: 'AgentRun', name: 'managed-run', uid: RUN_UID, controller: true },
        ],
      },
      spec: {
        accessModes: ['ReadWriteOncePod'],
        volumeMode: 'Filesystem',
        storageClassName: 'rook-ceph-block',
        resources: { requests: { storage: '16Gi' } },
      },
      status: { phase: 'Bound' },
    }
    const generations = createInMemoryManagedGenerationStore([
      { agentRunUid: RUN_UID, generation: 1, invocationId: 'inv_managed_1' },
    ])
    const kube = {
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.AgentRun) return structuredClone(run)
        if (kind === RESOURCE_MAP.PersistentVolumeClaim) return structuredClone(pvc)
        return null
      }),
    }
    const kubeFence = createKubernetesWorkspaceFenceAuthority({ kube, namespaces: ['agents'], generations })

    expect(await kubeFence.assertActiveWriter(baseFence, liveSpecHash)).toEqual({ ok: true })
    expect(await kubeFence.assertActiveWriter({ ...baseFence, workspaceUid: 'wrong-pvc' }, liveSpecHash)).toEqual({
      ok: false,
      kind: 'fenced',
      reasonCode: 'workspace_mismatch',
    })
    expect(await kubeFence.assertActiveWriter(baseFence, 'd'.repeat(64))).toEqual({
      ok: false,
      kind: 'authority_revoked',
      reasonCode: 'spec_hash_mismatch',
    })

    // Advancing generation fences generation 1 and is idempotent on lost-ACK retry with same transitionId.
    expect(await kubeFence.advanceAttemptGeneration(baseFence, liveSpecHash, 2, 'resume:tx-1')).toEqual({
      ok: true,
      attemptGeneration: 2,
    })
    expect(await kubeFence.advanceAttemptGeneration(baseFence, liveSpecHash, 2, 'resume:tx-1')).toEqual({
      ok: true,
      attemptGeneration: 2,
    })
    expect(await kubeFence.assertActiveWriter(baseFence, liveSpecHash)).toEqual({
      ok: false,
      kind: 'fenced',
      reasonCode: 'stale_attempt_generation',
    })
    expect(await kubeFence.assertActiveWriter({ ...baseFence, attemptGeneration: 2 }, liveSpecHash)).toEqual({
      ok: true,
    })
  })

  it('authenticates HTTP bridge with dedicated ManagedAgentRunExecution Restate Ed25519 JWT audience', async () => {
    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const { checkpoints, backend } = setup()
    const inputRef = await checkpoints.put(scope, {
      refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
      kind: 'run_input',
      payload: { task: 'hello managed bridge' },
    })

    const handler = createManagedExecutionControllerHandler({
      backend,
      verifyAuth: createManagedExecutionJwtVerifier([publicKeyV1]),
    })

    const logicalStepId = modelLogicalStepId(1)
    const operationId = deriveManagedOperationId(RUN_UID, logicalStepId)
    const modelRequest = {
      fence: baseFence,
      provider: 'codex',
      specHash: SPEC_HASH,
      step: 1,
      logicalStepId,
      operationId,
      inputDigest: computeCanonicalInputDigest({ step: 1, initialInputRef: inputRef, transcriptRefs: [] }),
      initialInputRef: inputRef,
      transcriptRefs: [],
    }

    // Unsigned request rejected with 401 before touching backend.
    const unauth = await handler(
      new Request(`http://agents-controllers:8093${DURABLE_MANAGED_EXECUTION_BASE_PATH}/model-step`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(modelRequest),
      }),
    )
    expect(unauth.status).toBe(401)

    // JWT signed for legacy AgentRunExecution audience is rejected on managed endpoint!
    const wrongAudJwt = await signRestateJwt(privateKey, RESTATE_EXECUTION_INVOKE_PATH)
    const wrongAud = await handler(
      new Request(`http://agents-controllers:8093${DURABLE_MANAGED_EXECUTION_BASE_PATH}/model-step`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: wrongAudJwt,
        },
        body: JSON.stringify(modelRequest),
      }),
    )
    expect(wrongAud.status).toBe(401)

    // Privacy-violating payload (prompt field) rejected with 400.
    const validJwt = await signRestateJwt(privateKey)
    const privacyViolation = await handler(
      new Request(`http://agents-controllers:8093${DURABLE_MANAGED_EXECUTION_BASE_PATH}/model-step`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: validJwt,
        },
        body: JSON.stringify({ ...modelRequest, prompt: 'forbidden raw prompt' }),
      }),
    )
    expect(privacyViolation.status).toBe(400)

    // Remote client -> HTTP bridge -> executor succeeds with valid JWT and returns opaque metadata only.
    const client = createRemoteManagedExecutionClient('http://agents-controllers:8093', ((
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => handler(new Request(input, init))) as typeof fetch)
    const receipt = await client.executeModelStep(modelRequest, { scheme: 'v1', jwt: validJwt })
    expect(receipt.status).toBe('completed')
    expect(JSON.stringify(receipt)).not.toContain(validJwt)
    expect(JSON.stringify(receipt)).not.toContain('hello managed bridge')

    // Missing auth headers stay retryable; 409 input conflict becomes TerminalError(409).
    const missingAuthErr = await client.executeModelStep(modelRequest, null).catch((err) => err)
    expect(missingAuthErr).toBeInstanceOf(Error)
    expect(missingAuthErr).not.toBeInstanceOf(restate.TerminalError)

    await expect(
      client.executeModelStep({ ...modelRequest, inputDigest: 'e'.repeat(64) }, { scheme: 'v1', jwt: validJwt }),
    ).rejects.toBeInstanceOf(restate.TerminalError)
  })
})
