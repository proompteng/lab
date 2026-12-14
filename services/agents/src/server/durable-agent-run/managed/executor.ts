import type { RunArtifactScope } from '../../../runner-artifacts'
import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import { type KubernetesClient, RESOURCE_MAP } from '../../kube-types'
import { asRecord, asString } from '../../primitives'
import { runWorkspaceClaimName, validateRunWorkspaceClaim } from '../workspace'
import type { ManagedCheckpointStore, ManagedOperationLedger } from './checkpoint-store'
import {
  assertJournalSafePayload,
  type AuthorityReasonCode,
  CheckpointAccessDeniedError,
  CheckpointBodyMissingError,
  CheckpointDigestMismatchError,
  type CheckpointRef,
  computeCanonicalInputDigest,
  deriveApprovalId,
  deriveCheckpointRefId,
  deriveManagedOperationId,
  type EffectClass,
  type FenceReasonCode,
  type ManagedAdvanceFenceReceipt,
  managedAdvanceFenceReceiptSchema,
  type ManagedAdvanceFenceRequest,
  managedAdvanceFenceRequestSchema,
  type ManagedApplyReconcileReceipt,
  managedApplyReconcileReceiptSchema,
  type ManagedApplyReconcileRequest,
  managedApplyReconcileRequestSchema,
  type ManagedApprovalEvidence,
  type ManagedApprovalPublishReceipt,
  managedApprovalPublishReceiptSchema,
  type ManagedApprovalPublishRequest,
  managedApprovalPublishRequestSchema,
  type ManagedDeniedToolRecordRequest,
  managedDeniedToolRecordRequestSchema,
  type ManagedModelStepReceipt,
  managedModelStepReceiptSchema,
  type ManagedModelStepRequest,
  managedModelStepRequestSchema,
  type ManagedStopReceipt,
  managedStopReceiptSchema,
  type ManagedStopRequest,
  managedStopRequestSchema,
  type ManagedToolCallDescriptor,
  type ManagedToolStepReceipt,
  managedToolStepReceiptSchema,
  type ManagedToolStepRequest,
  managedToolStepRequestSchema,
  type ManagedWriterFence,
  OperationInputConflictError,
  toolLogicalStepId,
} from './contracts'
import {
  type HydratedTranscriptEntry,
  type ManagedModelResponseBody,
  type ManagedProviderRegistry,
  type ManagedRunInputBody,
  type ManagedToolRequestBody,
  type ManagedToolResultBody,
  ProviderAmbiguousOutcomeError,
  ProviderOperationInProgressError,
} from './provider-adapter'

export type FenceCheckResult =
  | { ok: true }
  | { ok: false; kind: 'fenced'; reasonCode: FenceReasonCode }
  | { ok: false; kind: 'authority_revoked'; reasonCode: AuthorityReasonCode }

export type FenceAdvanceResult = { ok: true; attemptGeneration: number } | { ok: false; reasonCode: FenceReasonCode }

export interface ManagedWorkspaceFenceAuthority {
  assertActiveWriter(fence: ManagedWriterFence, specHash: string): Promise<FenceCheckResult>
  advanceAttemptGeneration(
    fence: ManagedWriterFence,
    specHash: string,
    nextAttemptGeneration: number,
    transitionId: string,
  ): Promise<FenceAdvanceResult>
}

export interface ManagedGenerationStore {
  getGeneration(
    agentRunUid: string,
  ): Promise<{ generation: number; invocationId: string; lastTransitionId?: string } | null>
  advanceGeneration(input: {
    agentRunUid: string
    expectedGeneration: number
    nextGeneration: number
    invocationId: string
    transitionId: string
  }): Promise<boolean>
}

export const createInMemoryManagedGenerationStore = (
  initial: ReadonlyArray<{ agentRunUid: string; generation: number; invocationId: string }> = [],
): ManagedGenerationStore => {
  const map = new Map<string, { generation: number; invocationId: string; lastTransitionId?: string }>(
    initial.map((entry) => [entry.agentRunUid, { generation: entry.generation, invocationId: entry.invocationId }]),
  )
  return {
    getGeneration: async (agentRunUid) => {
      const current = map.get(agentRunUid)
      return current ? { ...current } : null
    },
    advanceGeneration: async ({ agentRunUid, expectedGeneration, nextGeneration, invocationId, transitionId }) => {
      const current = map.get(agentRunUid)
      if (!current) {
        if (nextGeneration <= expectedGeneration) return false
        map.set(agentRunUid, { generation: nextGeneration, invocationId, lastTransitionId: transitionId })
        return true
      }
      if (
        current.generation === nextGeneration &&
        current.invocationId === invocationId &&
        current.lastTransitionId === transitionId
      ) {
        return true
      }
      if (
        current.generation !== expectedGeneration ||
        current.invocationId !== invocationId ||
        nextGeneration <= expectedGeneration
      ) {
        return false
      }
      map.set(agentRunUid, { generation: nextGeneration, invocationId, lastTransitionId: transitionId })
      return true
    },
  }
}

export type InMemoryFencedRunState = {
  namespace: string
  name: string
  uid: string
  workspaceUid: string
  attemptGeneration: number
  invocationId: string
  specHash: string
  deleting?: boolean
  superseded?: boolean
  lastTransitionId?: string
}

export const createInMemoryWorkspaceFenceAuthority = (
  initialRuns: readonly InMemoryFencedRunState[],
): ManagedWorkspaceFenceAuthority & {
  updateRun(uid: string, patch: Partial<InMemoryFencedRunState>): void
  getRun(uid: string): InMemoryFencedRunState | undefined
} => {
  const runs = new Map<string, InMemoryFencedRunState>(initialRuns.map((run) => [run.uid, { ...run }]))

  return {
    assertActiveWriter: async (fence, specHash) => {
      const run = runs.get(fence.uid)
      if (!run || run.namespace !== fence.namespace || run.name !== fence.name || run.superseded) {
        return { ok: false, kind: 'fenced', reasonCode: 'run_superseded' }
      }
      if (run.deleting) {
        return { ok: false, kind: 'fenced', reasonCode: 'run_deleting' }
      }
      if (run.specHash !== specHash) {
        return { ok: false, kind: 'authority_revoked', reasonCode: 'spec_hash_mismatch' }
      }
      if (run.workspaceUid !== fence.workspaceUid) {
        return { ok: false, kind: 'fenced', reasonCode: 'workspace_mismatch' }
      }
      if (run.invocationId !== fence.invocationId) {
        return { ok: false, kind: 'fenced', reasonCode: 'run_superseded' }
      }
      if (run.attemptGeneration !== fence.attemptGeneration) {
        return { ok: false, kind: 'fenced', reasonCode: 'stale_attempt_generation' }
      }
      return { ok: true }
    },
    advanceAttemptGeneration: async (fence, specHash, nextAttemptGeneration, transitionId) => {
      const run = runs.get(fence.uid)
      if (!run || run.namespace !== fence.namespace || run.name !== fence.name || run.superseded) {
        return { ok: false, reasonCode: 'run_superseded' }
      }
      if (run.deleting) {
        return { ok: false, reasonCode: 'run_deleting' }
      }
      if (run.specHash !== specHash || run.invocationId !== fence.invocationId) {
        return { ok: false, reasonCode: 'run_superseded' }
      }
      if (run.workspaceUid !== fence.workspaceUid) {
        return { ok: false, reasonCode: 'workspace_mismatch' }
      }
      if (run.attemptGeneration === nextAttemptGeneration && run.lastTransitionId === transitionId) {
        return { ok: true, attemptGeneration: nextAttemptGeneration }
      }
      if (run.attemptGeneration !== fence.attemptGeneration || nextAttemptGeneration <= fence.attemptGeneration) {
        return { ok: false, reasonCode: 'stale_attempt_generation' }
      }
      run.attemptGeneration = nextAttemptGeneration
      run.lastTransitionId = transitionId
      return { ok: true, attemptGeneration: nextAttemptGeneration }
    },
    updateRun: (uid, patch) => {
      const existing = runs.get(uid)
      if (!existing) throw new Error(`Unknown fenced run ${uid}`)
      runs.set(uid, { ...existing, ...patch })
    },
    getRun: (uid) => {
      const existing = runs.get(uid)
      return existing ? { ...existing } : undefined
    },
  }
}

/**
 * Kubernetes-backed workspace fence authority reusing existing workspace PVC validation
 * and immutable AgentRun spec hash checks without duplicating policy storage.
 */
export const createKubernetesWorkspaceFenceAuthority = ({
  kube,
  namespaces,
  generations,
}: {
  kube: Pick<KubernetesClient, 'get'>
  namespaces: readonly string[]
  generations: ManagedGenerationStore
}): ManagedWorkspaceFenceAuthority => {
  const verifyKubeRunAndWorkspace = async (
    fence: ManagedWriterFence,
    specHash: string,
    idempotentTransition?: { nextGeneration: number; transitionId: string },
  ): Promise<FenceCheckResult> => {
    if (!namespaces.includes(fence.namespace)) {
      return { ok: false, kind: 'fenced', reasonCode: 'run_superseded' }
    }
    const run = await kube.get(RESOURCE_MAP.AgentRun, fence.name, fence.namespace)
    const meta = asRecord(run?.metadata)
    if (!run || meta?.uid !== fence.uid || meta.namespace !== fence.namespace || meta.name !== fence.name) {
      return { ok: false, kind: 'fenced', reasonCode: 'run_superseded' }
    }
    if (meta.deletionTimestamp) {
      return { ok: false, kind: 'fenced', reasonCode: 'run_deleting' }
    }
    if (hashAgentRunImmutableSpec(run) !== specHash) {
      return { ok: false, kind: 'authority_revoked', reasonCode: 'spec_hash_mismatch' }
    }
    const status = asRecord(run.status)
    const ref = asRecord(status?.runtimeRef)
    if (
      asString(ref?.workspaceUid) !== fence.workspaceUid ||
      asString(ref?.restateInvocationId) !== fence.invocationId
    ) {
      return { ok: false, kind: 'fenced', reasonCode: 'workspace_mismatch' }
    }
    const claimName = runWorkspaceClaimName(fence.uid)
    const claim = await kube.get(RESOURCE_MAP.PersistentVolumeClaim, claimName, fence.namespace)
    try {
      validateRunWorkspaceClaim(claim, run, fence.workspaceUid)
    } catch {
      return { ok: false, kind: 'fenced', reasonCode: 'workspace_mismatch' }
    }
    const activeGen = await generations.getGeneration(fence.uid)
    if (activeGen) {
      const sameCompletedTransition =
        idempotentTransition !== undefined &&
        activeGen.invocationId === fence.invocationId &&
        activeGen.generation === idempotentTransition.nextGeneration &&
        activeGen.lastTransitionId === idempotentTransition.transitionId
      if (
        !sameCompletedTransition &&
        (activeGen.invocationId !== fence.invocationId || activeGen.generation !== fence.attemptGeneration)
      ) {
        return { ok: false, kind: 'fenced', reasonCode: 'stale_attempt_generation' }
      }
    }
    return { ok: true }
  }

  return {
    assertActiveWriter: (fence, specHash) => verifyKubeRunAndWorkspace(fence, specHash),
    advanceAttemptGeneration: async (fence, specHash, nextAttemptGeneration, transitionId) => {
      const check = await verifyKubeRunAndWorkspace(fence, specHash, {
        nextGeneration: nextAttemptGeneration,
        transitionId,
      })
      if (!check.ok) {
        return {
          ok: false,
          reasonCode: check.kind === 'fenced' ? check.reasonCode : 'run_superseded',
        }
      }
      const advanced = await generations.advanceGeneration({
        agentRunUid: fence.uid,
        expectedGeneration: fence.attemptGeneration,
        nextGeneration: nextAttemptGeneration,
        invocationId: fence.invocationId,
        transitionId,
      })
      if (!advanced) {
        return { ok: false, reasonCode: 'stale_attempt_generation' }
      }
      return { ok: true, attemptGeneration: nextAttemptGeneration }
    },
  }
}

export type ManagedAuthorityAction = 'model_step' | 'tool_step' | 'publish_approval' | 'resume' | 'reconcile'

export interface ManagedAuthorityVerifier {
  verifyExecution(input: {
    fence: ManagedWriterFence
    provider: string
    specHash: string
    action: ManagedAuthorityAction
    toolName?: string
    effectClass?: EffectClass
    approvalEvidence?: ManagedApprovalEvidence
    authorizationReceiptId?: string
  }): Promise<{ allowed: true } | { allowed: false; reasonCode: AuthorityReasonCode }>
}

export interface ManagedApprovalPublisher {
  publish(
    request: {
      fence: ManagedWriterFence
      provider: string
      approvalId: string
      call: ManagedToolCallDescriptor
      timeoutMs: number
    },
    signal?: AbortSignal,
  ): Promise<void>
}

export interface ManagedExecutionBackend {
  executeModelStep(request: ManagedModelStepRequest, signal?: AbortSignal): Promise<ManagedModelStepReceipt>
  publishApproval(request: ManagedApprovalPublishRequest, signal?: AbortSignal): Promise<ManagedApprovalPublishReceipt>
  recordDeniedTool(request: ManagedDeniedToolRecordRequest, signal?: AbortSignal): Promise<ManagedToolStepReceipt>
  executeToolStep(request: ManagedToolStepRequest, signal?: AbortSignal): Promise<ManagedToolStepReceipt>
  stopRun(request: ManagedStopRequest, signal?: AbortSignal): Promise<ManagedStopReceipt>
  advanceFenceForResume(request: ManagedAdvanceFenceRequest, signal?: AbortSignal): Promise<ManagedAdvanceFenceReceipt>
  applyReconcileResolution(
    request: ManagedApplyReconcileRequest,
    signal?: AbortSignal,
  ): Promise<ManagedApplyReconcileReceipt>
}

const toArtifactScope = (fence: ManagedWriterFence): RunArtifactScope => ({
  namespace: fence.namespace,
  name: fence.name,
  uid: fence.uid,
})

const mapCheckpointReadError = (
  error: unknown,
  fallbackRefId: string,
): {
  status: 'checkpoint_unreadable'
  reasonCode: 'checkpoint_body_missing' | 'checkpoint_digest_mismatch'
  missingRefId: string
} | null => {
  if (error instanceof CheckpointBodyMissingError) {
    return { status: 'checkpoint_unreadable', reasonCode: 'checkpoint_body_missing', missingRefId: error.refId }
  }
  if (error instanceof CheckpointDigestMismatchError) {
    return { status: 'checkpoint_unreadable', reasonCode: 'checkpoint_digest_mismatch', missingRefId: error.refId }
  }
  if (error instanceof CheckpointAccessDeniedError) {
    return { status: 'checkpoint_unreadable', reasonCode: 'checkpoint_body_missing', missingRefId: fallbackRefId }
  }
  return null
}

/**
 * Privileged managed execution engine.
 * Runs on the authenticated controller/worker side (never inside the unprivileged Restate worker),
 * keeping prompts, model text, tool bodies, S3 credentials, and native provider credentials out of Restate.
 */
export const createManagedExecutionExecutor = (deps: {
  checkpoints: ManagedCheckpointStore
  ledger: ManagedOperationLedger
  providers: ManagedProviderRegistry
  fence: ManagedWorkspaceFenceAuthority
  authority: ManagedAuthorityVerifier
  approvals: ManagedApprovalPublisher
}): ManagedExecutionBackend => {
  const verifyRefsReadable = async (
    scope: RunArtifactScope,
    refs: readonly CheckpointRef[],
    signal?: AbortSignal,
  ): Promise<
    | { ok: true }
    | {
        ok: false
        receipt: {
          status: 'checkpoint_unreadable'
          reasonCode: 'checkpoint_body_missing' | 'checkpoint_digest_mismatch'
          missingRefId: string
        }
      }
  > => {
    for (const ref of refs) {
      try {
        await deps.checkpoints.verifyExists(scope, ref, signal)
      } catch (error) {
        const mapped = mapCheckpointReadError(error, ref.refId)
        if (mapped) return { ok: false, receipt: mapped }
        throw error
      }
    }
    return { ok: true }
  }

  const persistModelOutput = async (input: {
    scope: RunArtifactScope
    step: number
    logicalStepId: string
    operationId: string
    inputDigest: string
    attemptGeneration: number
    output: {
      decision: 'final' | 'tool_calls'
      text?: string
      output?: unknown
      reasoning?: unknown
      toolCalls?: Array<{
        toolName: string
        arguments: unknown
        effectClass: EffectClass
        requiresApproval: boolean
      }>
      usage?: {
        inputTokens: number
        cachedInputTokens?: number
        cacheWriteInputTokens?: number
        outputTokens: number
        reasoningOutputTokens?: number
        totalTokens: number
      }
    }
    signal?: AbortSignal
  }): Promise<ManagedModelStepReceipt> => {
    const rawToolCalls = input.output.decision === 'tool_calls' ? (input.output.toolCalls ?? []) : []
    if (input.output.decision === 'tool_calls' && rawToolCalls.length === 0) {
      throw new Error(`Provider returned decision="tool_calls" with an empty toolCalls array at ${input.logicalStepId}`)
    }
    const responseBody: ManagedModelResponseBody = {
      decision: input.output.decision,
      ...(input.output.text !== undefined ? { text: input.output.text } : {}),
      ...(input.output.output !== undefined ? { output: input.output.output } : {}),
      ...(input.output.reasoning !== undefined ? { reasoning: input.output.reasoning } : {}),
      toolCalls: rawToolCalls,
      ...(input.output.usage !== undefined ? { usage: input.output.usage } : {}),
    }
    const responseRef = await deps.checkpoints.put(
      input.scope,
      {
        refId: deriveCheckpointRefId(input.scope.uid, input.operationId, 'model_response'),
        kind: 'model_response',
        payload: responseBody,
      },
      input.signal,
    )

    const descriptors: ManagedToolCallDescriptor[] = []
    for (let index = 0; index < rawToolCalls.length; index += 1) {
      const rawCall = rawToolCalls[index]!
      const callStepId = toolLogicalStepId(input.step, index)
      const callOperationId = deriveManagedOperationId(input.scope.uid, callStepId)
      const toolRequestBody: ManagedToolRequestBody = {
        toolName: rawCall.toolName,
        arguments: rawCall.arguments,
        effectClass: rawCall.effectClass,
      }
      const callInputDigest = computeCanonicalInputDigest(toolRequestBody)
      const inputRef = await deps.checkpoints.put(
        input.scope,
        {
          refId: deriveCheckpointRefId(input.scope.uid, callOperationId, 'tool_request'),
          kind: 'tool_request',
          payload: toolRequestBody,
        },
        input.signal,
      )
      descriptors.push({
        logicalStepId: callStepId,
        operationId: callOperationId,
        toolName: rawCall.toolName,
        effectClass: rawCall.effectClass,
        requiresApproval: rawCall.requiresApproval,
        inputDigest: callInputDigest,
        inputRef,
      })
    }

    await deps.ledger.markCompleted(input.scope.uid, input.operationId, {
      attemptGeneration: input.attemptGeneration,
      responseRef,
      decision: input.output.decision,
      toolCalls: descriptors,
      ...(input.output.usage !== undefined ? { usage: input.output.usage } : {}),
    })

    return assertJournalSafePayload(
      managedModelStepReceiptSchema.parse({
        status: 'completed',
        operationId: input.operationId,
        logicalStepId: input.logicalStepId,
        inputDigest: input.inputDigest,
        responseRef,
        decision: input.output.decision,
        toolCalls: descriptors,
        ...(input.output.usage !== undefined ? { usage: input.output.usage } : {}),
      }),
      'modelStepReceipt',
    )
  }

  const persistToolOutput = async (input: {
    scope: RunArtifactScope
    call: ManagedToolCallDescriptor
    attemptGeneration: number
    output: unknown
    adoptedFromReconciliation?: boolean
    signal?: AbortSignal
  }): Promise<ManagedToolStepReceipt> => {
    const resultBody: ManagedToolResultBody = {
      toolName: input.call.toolName,
      outcome: 'completed',
      output: input.output,
    }
    const resultRef = await deps.checkpoints.put(
      input.scope,
      {
        refId: deriveCheckpointRefId(input.scope.uid, input.call.operationId, 'tool_result'),
        kind: 'tool_result',
        payload: resultBody,
      },
      input.signal,
    )
    await deps.ledger.markCompleted(input.scope.uid, input.call.operationId, {
      attemptGeneration: input.attemptGeneration,
      resultRef,
      ...(input.adoptedFromReconciliation ? { adoptedFromReconciliation: true } : {}),
    })
    return assertJournalSafePayload(
      managedToolStepReceiptSchema.parse({
        status: 'completed',
        operationId: input.call.operationId,
        logicalStepId: input.call.logicalStepId,
        toolName: input.call.toolName,
        effectClass: input.call.effectClass,
        inputDigest: input.call.inputDigest,
        resultRef,
        ...(input.adoptedFromReconciliation ? { adoptedFromReconciliation: true } : {}),
      }),
      'toolStepReceipt',
    )
  }

  return {
    executeModelStep: async (rawRequest, signal) => {
      const request = managedModelStepRequestSchema.parse(rawRequest)
      const expectedOperationId = deriveManagedOperationId(request.fence.uid, request.logicalStepId)
      if (expectedOperationId !== request.operationId) {
        throw new OperationInputConflictError(
          request.fence.uid,
          request.operationId,
          `Model step operationId does not match logical step ${request.logicalStepId}`,
        )
      }
      const expectedInputDigest = computeCanonicalInputDigest({
        step: request.step,
        initialInputRef: request.initialInputRef,
        transcriptRefs: request.transcriptRefs,
      })
      if (expectedInputDigest !== request.inputDigest) {
        throw new OperationInputConflictError(
          request.fence.uid,
          request.operationId,
          'Model step inputDigest does not match canonical checkpoint references',
        )
      }

      const fenceCheck = await deps.fence.assertActiveWriter(request.fence, request.specHash)
      if (!fenceCheck.ok) {
        return assertJournalSafePayload(
          fenceCheck.kind === 'fenced'
            ? { status: 'fenced' as const, reasonCode: fenceCheck.reasonCode }
            : { status: 'authority_revoked' as const, reasonCode: fenceCheck.reasonCode },
          'modelStepFence',
        )
      }

      const authCheck = await deps.authority.verifyExecution({
        fence: request.fence,
        provider: request.provider,
        specHash: request.specHash,
        action: 'model_step',
      })
      if (!authCheck.allowed) {
        return assertJournalSafePayload(
          { status: 'authority_revoked' as const, reasonCode: authCheck.reasonCode },
          'modelStepAuth',
        )
      }

      const scope = toArtifactScope(request.fence)
      const reservation = await deps.ledger.reserve({
        agentRunUid: request.fence.uid,
        operationId: request.operationId,
        logicalStepId: request.logicalStepId,
        kind: 'model',
        inputDigest: request.inputDigest,
        workspaceUid: request.fence.workspaceUid,
        attemptGeneration: request.fence.attemptGeneration,
      })

      if (!reservation.created && reservation.record.state === 'completed') {
        const record = reservation.record
        if (!record.responseRef || !record.decision) {
          throw new Error(`Corrupted completed model ledger record for ${request.operationId}`)
        }
        const toolCalls = record.toolCalls ?? []
        const refsToCheck: CheckpointRef[] = [record.responseRef, ...toolCalls.map((call) => call.inputRef)]
        const readable = await verifyRefsReadable(scope, refsToCheck, signal)
        if (!readable.ok) {
          return assertJournalSafePayload(readable.receipt, 'modelStepUnreadable')
        }
        return assertJournalSafePayload(
          managedModelStepReceiptSchema.parse({
            status: 'completed',
            operationId: record.operationId,
            logicalStepId: record.logicalStepId,
            inputDigest: record.inputDigest,
            responseRef: record.responseRef,
            decision: record.decision,
            toolCalls,
            ...(record.usage !== undefined ? { usage: record.usage } : {}),
          }),
          'modelStepReplayReceipt',
        )
      }

      const adapter = deps.providers.resolve(request.provider)

      if (!reservation.created && reservation.record.state === 'dispatched') {
        const reconciled = await adapter.reconcileOperation(
          {
            fence: request.fence,
            logicalStepId: request.logicalStepId,
            operationId: request.operationId,
            inputDigest: request.inputDigest,
            kind: 'model',
          },
          signal,
        )
        if (reconciled.outcome === 'in_progress') {
          throw new ProviderOperationInProgressError(request.operationId)
        }
        if (reconciled.outcome === 'completed' && reconciled.modelOutput) {
          return persistModelOutput({
            scope,
            step: request.step,
            logicalStepId: request.logicalStepId,
            operationId: request.operationId,
            inputDigest: request.inputDigest,
            attemptGeneration: request.fence.attemptGeneration,
            output: reconciled.modelOutput,
            signal,
          })
        }
      }

      // Hydrate all prior checkpoint bodies from access-controlled storage with full SHA-256 verification.
      let runInput: ManagedRunInputBody
      try {
        runInput = await deps.checkpoints.read<ManagedRunInputBody>(scope, request.initialInputRef, signal)
      } catch (error) {
        const mapped = mapCheckpointReadError(error, request.initialInputRef.refId)
        if (mapped) return assertJournalSafePayload(mapped, 'modelInputUnreadable')
        throw error
      }

      const transcript: HydratedTranscriptEntry[] = []
      for (const ref of request.transcriptRefs) {
        try {
          if (ref.kind === 'model_response') {
            const body = await deps.checkpoints.read<ManagedModelResponseBody>(scope, ref, signal)
            transcript.push({ kind: 'model_response', refId: ref.refId, body })
          } else if (ref.kind === 'tool_result') {
            const body = await deps.checkpoints.read<ManagedToolResultBody>(scope, ref, signal)
            transcript.push({ kind: 'tool_result', refId: ref.refId, body })
          } else {
            return assertJournalSafePayload(
              {
                status: 'checkpoint_unreadable' as const,
                reasonCode: 'checkpoint_digest_mismatch' as const,
                missingRefId: ref.refId,
              },
              'modelTranscriptInvalidKind',
            )
          }
        } catch (error) {
          const mapped = mapCheckpointReadError(error, ref.refId)
          if (mapped) return assertJournalSafePayload(mapped, 'modelTranscriptUnreadable')
          throw error
        }
      }

      const output = await adapter.executeModelStep(
        {
          fence: request.fence,
          step: request.step,
          logicalStepId: request.logicalStepId,
          operationId: request.operationId,
          inputDigest: request.inputDigest,
          runInput,
          transcript,
        },
        signal,
      )

      return persistModelOutput({
        scope,
        step: request.step,
        logicalStepId: request.logicalStepId,
        operationId: request.operationId,
        inputDigest: request.inputDigest,
        attemptGeneration: request.fence.attemptGeneration,
        output,
        signal,
      })
    },

    publishApproval: async (rawRequest, signal) => {
      const request = managedApprovalPublishRequestSchema.parse(rawRequest)
      const expectedApprovalId = deriveApprovalId(request.fence.uid, request.call.operationId, request.call.inputDigest)
      if (expectedApprovalId !== request.approvalId) {
        throw new OperationInputConflictError(
          request.fence.uid,
          request.call.operationId,
          'Approval ID does not match AgentRun UID, operationId, and inputDigest',
        )
      }
      const fenceCheck = await deps.fence.assertActiveWriter(request.fence, request.specHash)
      if (!fenceCheck.ok) {
        return assertJournalSafePayload(
          fenceCheck.kind === 'fenced'
            ? { status: 'fenced' as const, reasonCode: fenceCheck.reasonCode }
            : { status: 'authority_revoked' as const, reasonCode: fenceCheck.reasonCode },
          'publishApprovalFence',
        )
      }
      const authCheck = await deps.authority.verifyExecution({
        fence: request.fence,
        provider: request.provider,
        specHash: request.specHash,
        action: 'publish_approval',
        toolName: request.call.toolName,
        effectClass: request.call.effectClass,
      })
      if (!authCheck.allowed) {
        return assertJournalSafePayload(
          { status: 'authority_revoked' as const, reasonCode: authCheck.reasonCode },
          'publishApprovalAuth',
        )
      }
      await deps.checkpoints.verifyExists(toArtifactScope(request.fence), request.call.inputRef, signal)
      await deps.approvals.publish(
        {
          fence: request.fence,
          provider: request.provider,
          approvalId: request.approvalId,
          call: request.call,
          timeoutMs: request.timeoutMs,
        },
        signal,
      )
      return assertJournalSafePayload(
        managedApprovalPublishReceiptSchema.parse({
          status: 'published',
          approvalId: request.approvalId,
        }),
        'publishApprovalReceipt',
      )
    },

    recordDeniedTool: async (rawRequest, signal) => {
      const request = managedDeniedToolRecordRequestSchema.parse(rawRequest)
      const expectedOp = deriveManagedOperationId(request.fence.uid, request.call.logicalStepId)
      if (expectedOp !== request.call.operationId) {
        throw new OperationInputConflictError(request.fence.uid, request.call.operationId)
      }
      const fenceCheck = await deps.fence.assertActiveWriter(request.fence, request.specHash)
      if (!fenceCheck.ok) {
        return assertJournalSafePayload(
          fenceCheck.kind === 'fenced'
            ? { status: 'fenced' as const, reasonCode: fenceCheck.reasonCode }
            : { status: 'authority_revoked' as const, reasonCode: fenceCheck.reasonCode },
          'deniedToolFence',
        )
      }
      const scope = toArtifactScope(request.fence)
      const reservation = await deps.ledger.reserve({
        agentRunUid: request.fence.uid,
        operationId: request.call.operationId,
        logicalStepId: request.call.logicalStepId,
        kind: 'tool',
        toolName: request.call.toolName,
        effectClass: request.call.effectClass,
        inputDigest: request.call.inputDigest,
        workspaceUid: request.fence.workspaceUid,
        attemptGeneration: request.fence.attemptGeneration,
      })
      if (!reservation.created && reservation.record.state === 'denied' && reservation.record.resultRef) {
        const readable = await verifyRefsReadable(scope, [reservation.record.resultRef], signal)
        if (!readable.ok) return assertJournalSafePayload(readable.receipt, 'deniedToolUnreadable')
        return assertJournalSafePayload(
          managedToolStepReceiptSchema.parse({
            status: 'denied',
            operationId: request.call.operationId,
            logicalStepId: request.call.logicalStepId,
            toolName: request.call.toolName,
            effectClass: request.call.effectClass,
            inputDigest: request.call.inputDigest,
            resultRef: reservation.record.resultRef,
            reasonCode: reservation.record.deniedReasonCode ?? request.reasonCode,
          }),
          'deniedToolReplayReceipt',
        )
      }
      const resultBody: ManagedToolResultBody = {
        toolName: request.call.toolName,
        outcome: 'denied',
        reasonCode: request.reasonCode,
      }
      const resultRef = await deps.checkpoints.put(
        scope,
        {
          refId: deriveCheckpointRefId(scope.uid, request.call.operationId, 'tool_result'),
          kind: 'tool_result',
          payload: resultBody,
        },
        signal,
      )
      await deps.ledger.markDenied(scope.uid, request.call.operationId, {
        resultRef,
        deniedReasonCode: request.reasonCode,
        attemptGeneration: request.fence.attemptGeneration,
      })
      return assertJournalSafePayload(
        managedToolStepReceiptSchema.parse({
          status: 'denied',
          operationId: request.call.operationId,
          logicalStepId: request.call.logicalStepId,
          toolName: request.call.toolName,
          effectClass: request.call.effectClass,
          inputDigest: request.call.inputDigest,
          resultRef,
          reasonCode: request.reasonCode,
        }),
        'deniedToolReceipt',
      )
    },

    executeToolStep: async (rawRequest, signal) => {
      const request = managedToolStepRequestSchema.parse(rawRequest)
      const expectedOp = deriveManagedOperationId(request.fence.uid, request.call.logicalStepId)
      if (expectedOp !== request.call.operationId) {
        throw new OperationInputConflictError(request.fence.uid, request.call.operationId)
      }

      const fenceCheck = await deps.fence.assertActiveWriter(request.fence, request.specHash)
      if (!fenceCheck.ok) {
        return assertJournalSafePayload(
          fenceCheck.kind === 'fenced'
            ? { status: 'fenced' as const, reasonCode: fenceCheck.reasonCode }
            : { status: 'authority_revoked' as const, reasonCode: fenceCheck.reasonCode },
          'toolStepFence',
        )
      }

      if (request.call.requiresApproval) {
        const expectedApprovalId = deriveApprovalId(
          request.fence.uid,
          request.call.operationId,
          request.call.inputDigest,
        )
        if (
          !request.approvalEvidence ||
          request.approvalEvidence.approvalId !== expectedApprovalId ||
          request.approvalEvidence.attemptGeneration !== request.fence.attemptGeneration
        ) {
          return assertJournalSafePayload(
            { status: 'authority_revoked' as const, reasonCode: 'approval_authority_denied' as const },
            'toolStepMissingApproval',
          )
        }
      }

      const authCheck = await deps.authority.verifyExecution({
        fence: request.fence,
        provider: request.provider,
        specHash: request.specHash,
        action: 'tool_step',
        toolName: request.call.toolName,
        effectClass: request.call.effectClass,
        approvalEvidence: request.approvalEvidence,
        authorizationReceiptId: request.approvalEvidence?.authorizationReceiptId,
      })
      if (!authCheck.allowed) {
        return assertJournalSafePayload(
          { status: 'authority_revoked' as const, reasonCode: authCheck.reasonCode },
          'toolStepAuth',
        )
      }

      const scope = toArtifactScope(request.fence)
      let toolInputBody: ManagedToolRequestBody
      try {
        toolInputBody = await deps.checkpoints.read<ManagedToolRequestBody>(scope, request.call.inputRef, signal)
      } catch (error) {
        const mapped = mapCheckpointReadError(error, request.call.inputRef.refId)
        if (mapped) return assertJournalSafePayload(mapped, 'toolInputUnreadable')
        throw error
      }
      if (computeCanonicalInputDigest(toolInputBody) !== request.call.inputDigest) {
        throw new OperationInputConflictError(
          request.fence.uid,
          request.call.operationId,
          'Verified tool input body digest does not match descriptor inputDigest',
        )
      }

      const reservation = await deps.ledger.reserve({
        agentRunUid: request.fence.uid,
        operationId: request.call.operationId,
        logicalStepId: request.call.logicalStepId,
        kind: 'tool',
        toolName: request.call.toolName,
        effectClass: request.call.effectClass,
        inputDigest: request.call.inputDigest,
        workspaceUid: request.fence.workspaceUid,
        attemptGeneration: request.fence.attemptGeneration,
      })

      if (!reservation.created) {
        const existing = reservation.record
        if (existing.state === 'completed' && existing.resultRef) {
          const readable = await verifyRefsReadable(scope, [existing.resultRef], signal)
          if (!readable.ok) return assertJournalSafePayload(readable.receipt, 'toolReplayUnreadable')
          return assertJournalSafePayload(
            managedToolStepReceiptSchema.parse({
              status: 'completed',
              operationId: request.call.operationId,
              logicalStepId: request.call.logicalStepId,
              toolName: request.call.toolName,
              effectClass: request.call.effectClass,
              inputDigest: request.call.inputDigest,
              resultRef: existing.resultRef,
              ...(existing.adoptedFromReconciliation ? { adoptedFromReconciliation: true } : {}),
            }),
            'toolReplayReceipt',
          )
        }
        if (existing.state === 'denied' && existing.resultRef) {
          const readable = await verifyRefsReadable(scope, [existing.resultRef], signal)
          if (!readable.ok) return assertJournalSafePayload(readable.receipt, 'toolDeniedReplayUnreadable')
          return assertJournalSafePayload(
            managedToolStepReceiptSchema.parse({
              status: 'denied',
              operationId: request.call.operationId,
              logicalStepId: request.call.logicalStepId,
              toolName: request.call.toolName,
              effectClass: request.call.effectClass,
              inputDigest: request.call.inputDigest,
              resultRef: existing.resultRef,
              reasonCode: existing.deniedReasonCode ?? 'policy_denied',
            }),
            'toolDeniedReplayReceipt',
          )
        }
        if (existing.state === 'unknown_outcome') {
          return assertJournalSafePayload(
            managedToolStepReceiptSchema.parse({
              status: 'unknown_outcome',
              operationId: request.call.operationId,
              logicalStepId: request.call.logicalStepId,
              toolName: request.call.toolName,
              effectClass: request.call.effectClass,
              inputDigest: request.call.inputDigest,
              reasonCode: existing.unknownReasonCode ?? 'reconciliation_inconclusive',
            }),
            'toolAlreadyUnknown',
          )
        }

        // Previously dispatched before a crash or lost reply: MUST reconcile before deciding whether to re-run.
        const adapter = deps.providers.resolve(request.provider)
        const reconciled = await adapter.reconcileOperation(
          {
            fence: request.fence,
            logicalStepId: request.call.logicalStepId,
            operationId: request.call.operationId,
            inputDigest: request.call.inputDigest,
            kind: 'tool',
            toolName: request.call.toolName,
            effectClass: request.call.effectClass,
          },
          signal,
        )
        if (reconciled.outcome === 'completed' && reconciled.toolOutput !== undefined) {
          return persistToolOutput({
            scope,
            call: request.call,
            attemptGeneration: request.fence.attemptGeneration,
            output: reconciled.toolOutput.output,
            adoptedFromReconciliation: true,
            signal,
          })
        }
        if (reconciled.outcome === 'in_progress') {
          throw new ProviderOperationInProgressError(request.call.operationId)
        }
        if (reconciled.outcome === 'unknown' && request.call.effectClass !== 'read_only') {
          await deps.ledger.markUnknownOutcome(request.fence.uid, request.call.operationId, {
            unknownReasonCode: 'reconciliation_inconclusive',
            attemptGeneration: request.fence.attemptGeneration,
          })
          return assertJournalSafePayload(
            managedToolStepReceiptSchema.parse({
              status: 'unknown_outcome',
              operationId: request.call.operationId,
              logicalStepId: request.call.logicalStepId,
              toolName: request.call.toolName,
              effectClass: request.call.effectClass,
              inputDigest: request.call.inputDigest,
              reasonCode: 'reconciliation_inconclusive',
            }),
            'toolReconcileUnknown',
          )
        }
      }

      const adapter = deps.providers.resolve(request.provider)
      try {
        const result = await adapter.executeToolStep(
          {
            fence: request.fence,
            step: request.step,
            logicalStepId: request.call.logicalStepId,
            operationId: request.call.operationId,
            inputDigest: request.call.inputDigest,
            toolName: request.call.toolName,
            effectClass: request.call.effectClass,
            arguments: toolInputBody.arguments,
            approvalId: request.approvalEvidence?.approvalId,
            authorizationReceiptId: request.approvalEvidence?.authorizationReceiptId,
          },
          signal,
        )
        return persistToolOutput({
          scope,
          call: request.call,
          attemptGeneration: request.fence.attemptGeneration,
          output: result.output,
          signal,
        })
      } catch (error) {
        if (request.call.effectClass === 'read_only' && !(error instanceof ProviderAmbiguousOutcomeError)) {
          throw error
        }
        // Any post-dispatch ambiguity on a write MUST reconcile first and never blindly repeat.
        let reconciled: Awaited<ReturnType<typeof adapter.reconcileOperation>>
        try {
          reconciled = await adapter.reconcileOperation(
            {
              fence: request.fence,
              logicalStepId: request.call.logicalStepId,
              operationId: request.call.operationId,
              inputDigest: request.call.inputDigest,
              kind: 'tool',
              toolName: request.call.toolName,
              effectClass: request.call.effectClass,
            },
            signal,
          )
        } catch {
          reconciled = { outcome: 'unknown' }
        }
        if (reconciled.outcome === 'completed' && reconciled.toolOutput !== undefined) {
          return persistToolOutput({
            scope,
            call: request.call,
            attemptGeneration: request.fence.attemptGeneration,
            output: reconciled.toolOutput.output,
            adoptedFromReconciliation: true,
            signal,
          })
        }
        if (reconciled.outcome === 'in_progress') {
          throw new ProviderOperationInProgressError(request.call.operationId)
        }
        if (reconciled.outcome === 'not_started') {
          throw error
        }
        await deps.ledger.markUnknownOutcome(request.fence.uid, request.call.operationId, {
          unknownReasonCode: 'dispatch_outcome_unknown',
          attemptGeneration: request.fence.attemptGeneration,
        })
        return assertJournalSafePayload(
          managedToolStepReceiptSchema.parse({
            status: 'unknown_outcome',
            operationId: request.call.operationId,
            logicalStepId: request.call.logicalStepId,
            toolName: request.call.toolName,
            effectClass: request.call.effectClass,
            inputDigest: request.call.inputDigest,
            reasonCode: 'dispatch_outcome_unknown',
          }),
          'toolDispatchUnknown',
        )
      }
    },

    stopRun: async (rawRequest, signal) => {
      const request = managedStopRequestSchema.parse(rawRequest)
      const nextGeneration = request.fence.attemptGeneration + 1
      const transitionId = `stop:${request.command.commandId}`
      const advanced = await deps.fence.advanceAttemptGeneration(
        request.fence,
        request.specHash,
        nextGeneration,
        transitionId,
      )
      if (!advanced.ok) {
        return assertJournalSafePayload(
          { status: 'fenced' as const, reasonCode: advanced.reasonCode },
          'stopRunAdvanceFence',
        )
      }
      const adapter = deps.providers.resolve(request.provider)
      const providerStop = await adapter.interruptRun(
        {
          fence: request.fence,
          command: request.command,
          inFlightOperationId: request.inFlightOperationId,
        },
        signal,
      )
      if (!providerStop.stopped) {
        return assertJournalSafePayload(
          managedStopReceiptSchema.parse({
            status: 'stop_unverified',
            fencedGeneration: advanced.attemptGeneration,
            ...(request.inFlightOperationId ? { inFlightOperationId: request.inFlightOperationId } : {}),
            inFlightOutcome: providerStop.inFlightOutcome,
          }),
          'stopRunUnverified',
        )
      }
      return assertJournalSafePayload(
        managedStopReceiptSchema.parse({
          status: 'stopped',
          fencedGeneration: advanced.attemptGeneration,
          ...(request.inFlightOperationId ? { inFlightOperationId: request.inFlightOperationId } : {}),
          inFlightOutcome: providerStop.inFlightOutcome,
        }),
        'stopRunReceipt',
      )
    },

    advanceFenceForResume: async (rawRequest, signal) => {
      const request = managedAdvanceFenceRequestSchema.parse(rawRequest)
      const authCheck = await deps.authority.verifyExecution({
        fence: request.fence,
        provider: request.provider,
        specHash: request.specHash,
        action: 'resume',
        authorizationReceiptId: request.authorizationReceiptId,
      })
      if (!authCheck.allowed) {
        return assertJournalSafePayload(
          { status: 'authority_revoked' as const, reasonCode: authCheck.reasonCode },
          'resumeAuthCheck',
        )
      }
      // Resuming requires verifying that every referenced checkpoint body is actually readable and intact.
      const readable = await verifyRefsReadable(toArtifactScope(request.fence), request.checkpointRefsToVerify, signal)
      if (!readable.ok) {
        return assertJournalSafePayload(readable.receipt, 'resumeCheckpointUnreadable')
      }
      const transitionId = `resume:${request.authorizationReceiptId}:${request.nextAttemptGeneration}`
      const advanced = await deps.fence.advanceAttemptGeneration(
        request.fence,
        request.specHash,
        request.nextAttemptGeneration,
        transitionId,
      )
      if (!advanced.ok) {
        return assertJournalSafePayload(
          { status: 'fenced' as const, reasonCode: advanced.reasonCode },
          'resumeAdvanceFence',
        )
      }
      return assertJournalSafePayload(
        managedAdvanceFenceReceiptSchema.parse({
          status: 'advanced',
          attemptGeneration: advanced.attemptGeneration,
        }),
        'resumeAdvancedReceipt',
      )
    },

    applyReconcileResolution: async (rawRequest, signal) => {
      const request = managedApplyReconcileRequestSchema.parse(rawRequest)
      if (
        request.resolution.operationId !== request.call.operationId ||
        request.resolution.inputDigest !== request.call.inputDigest ||
        request.resolution.attemptGeneration !== request.fence.attemptGeneration
      ) {
        throw new OperationInputConflictError(
          request.fence.uid,
          request.call.operationId,
          'Reconciliation resolution identity does not match unknown-outcome operation',
        )
      }
      const authCheck = await deps.authority.verifyExecution({
        fence: request.fence,
        provider: request.provider,
        specHash: request.specHash,
        action: 'reconcile',
        toolName: request.call.toolName,
        effectClass: request.call.effectClass,
        authorizationReceiptId: request.resolution.authorizationReceiptId,
      })
      if (!authCheck.allowed) {
        return assertJournalSafePayload(
          { status: 'authority_revoked' as const, reasonCode: authCheck.reasonCode },
          'reconcileAuthCheck',
        )
      }

      const scope = toArtifactScope(request.fence)
      const transitionId = `reconcile:${request.call.operationId}:${request.resolution.authorizationReceiptId}`
      if (request.resolution.action === 'adopt_verified_result') {
        const resultRef = request.resolution.resultRef
        if (!resultRef || resultRef.kind !== 'tool_result') {
          throw new OperationInputConflictError(
            request.fence.uid,
            request.call.operationId,
            'adopt_verified_result requires a verified tool_result CheckpointRef',
          )
        }
        const readable = await verifyRefsReadable(scope, [resultRef], signal)
        if (!readable.ok) {
          return assertJournalSafePayload(readable.receipt, 'reconcileAdoptUnreadable')
        }
        const advanced = await deps.fence.advanceAttemptGeneration(
          request.fence,
          request.specHash,
          request.resolution.nextAttemptGeneration,
          transitionId,
        )
        if (!advanced.ok) {
          return assertJournalSafePayload(
            { status: 'fenced' as const, reasonCode: advanced.reasonCode },
            'reconcileAdoptFence',
          )
        }
        await deps.ledger.markCompleted(request.fence.uid, request.call.operationId, {
          attemptGeneration: advanced.attemptGeneration,
          resultRef,
          adoptedFromReconciliation: true,
        })
        return assertJournalSafePayload(
          managedApplyReconcileReceiptSchema.parse({
            status: 'adopted',
            attemptGeneration: advanced.attemptGeneration,
            resultRef,
          }),
          'reconcileAdoptedReceipt',
        )
      }

      const advanced = await deps.fence.advanceAttemptGeneration(
        request.fence,
        request.specHash,
        request.resolution.nextAttemptGeneration,
        transitionId,
      )
      if (!advanced.ok) {
        return assertJournalSafePayload(
          { status: 'fenced' as const, reasonCode: advanced.reasonCode },
          'reconcileFenceAdvance',
        )
      }

      if (request.resolution.action === 'confirm_not_started_retry') {
        await deps.ledger.resetForVerifiedNotStartedRetry(
          request.fence.uid,
          request.call.operationId,
          advanced.attemptGeneration,
        )
        return assertJournalSafePayload(
          managedApplyReconcileReceiptSchema.parse({
            status: 'retry_allowed',
            attemptGeneration: advanced.attemptGeneration,
          }),
          'reconcileRetryAllowedReceipt',
        )
      }

      return assertJournalSafePayload(
        managedApplyReconcileReceiptSchema.parse({
          status: 'aborted',
          attemptGeneration: advanced.attemptGeneration,
        }),
        'reconcileAbortedReceipt',
      )
    },
  }
}
