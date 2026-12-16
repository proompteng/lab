import type { RunArtifactScope } from '../../runner-artifacts'
import {
  AgentRunOperationError,
  BUILTIN_OPERATION_EFFECT_POLICIES,
  DISALLOWED_OPERATOR_OPERATIONS,
  cancelOperationRequestSchema,
  computeCanonicalInputDigest,
  effectPoliciesEqual,
  executeOperationRequestSchema,
  getReceiptRequestSchema,
  getResultRequestSchema,
  registeredOperationNameSchema,
  relayExecuteInputSchema,
  steeringAckOperationInputSchema,
  steeringPollInputSchema,
  toJournalSafeReceipt,
  workspaceApplyPatchInputSchema,
  workspaceExecInputSchema,
  workspaceGitArgsInputSchema,
  workspaceReadFileInputSchema,
  workspaceSearchInputSchema,
  type CancelOperationRequest,
  type ExecuteOperationRequest,
  type ExecutionFence,
  type GetReceiptRequest,
  type GetResultRequest,
  type JournalSafeOperationReceipt,
  type OpaqueResultRef,
  type OperationDescriptor,
  type OperationEffectPolicy,
  type OperationExecutionOutcome,
  type OperationReceipt,
  type ReceiptFence,
  type RegisteredOperationName,
  type RelayReceiptRef,
  type ShellExecutionReceiptRef,
  type SteeringAckOperationInput,
  type SteeringPollInput,
  type VerifiedAgentRunExecution,
  type WorkspaceApplyPatchInput,
  type WorkspaceExecInput,
  type WorkspaceGitArgsInput,
  type WorkspaceReadFileInput,
  type WorkspaceSearchInput,
} from './contracts'
import type { AgentRunOperationIdentityVerifier, VerifyExecutionOptions } from './identity'
import type { RelayBoundary, RelayPreparedExecution } from './relay-boundary'
import type { SteeringRunnerBoundary } from './steering-boundary'
import type { OperationReceiptStore, OperationResultStore } from './store'
import type { WorkspaceExecOutcome, WorkspaceExecutor } from './workspace-executor'

export type AgentRunOperationGatewayDependencies = {
  identity: AgentRunOperationIdentityVerifier
  receipts: OperationReceiptStore
  results: OperationResultStore
  workspace?: WorkspaceExecutor
  steering?: SteeringRunnerBoundary
  relay?: RelayBoundary
}

export type CancelOperationOutcome = {
  receipt: JournalSafeOperationReceipt
  cancelled: boolean
  indeterminateReason: string | null
}

export type GetOperationResultOutcome = {
  receipt: JournalSafeOperationReceipt
  resultRef: OpaqueResultRef
  result: unknown
}

export type AgentRunOperationGateway = {
  listOperations: (token: string, options?: VerifyExecutionOptions) => Promise<OperationDescriptor[]>
  execute: (token: string, request: ExecuteOperationRequest, signal?: AbortSignal) => Promise<OperationExecutionOutcome>
  cancel: (token: string, request: CancelOperationRequest, signal?: AbortSignal) => Promise<CancelOperationOutcome>
  getReceipt: (token: string, request: GetReceiptRequest) => Promise<JournalSafeOperationReceipt>
  getResult: (token: string, request: GetResultRequest, signal?: AbortSignal) => Promise<GetOperationResultOutcome>
}

type ActiveExecutionHandle = {
  fence: ReceiptFence
  abortController: AbortController
  done: Promise<void>
  terminalShellReceipt?: ShellExecutionReceiptRef | null
  terminalIndeterminateReason?: string | null
}

type ParsedOperationPayload =
  | { operation: 'workspace.read_file'; input: WorkspaceReadFileInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'workspace.search'; input: WorkspaceSearchInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'workspace.git_read'; input: WorkspaceGitArgsInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'workspace.apply_patch'; input: WorkspaceApplyPatchInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'workspace.git_write'; input: WorkspaceGitArgsInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'workspace.exec'; input: WorkspaceExecInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'steering.poll'; input: SteeringPollInput; effectPolicy: OperationEffectPolicy }
  | { operation: 'steering.ack'; input: SteeringAckOperationInput; effectPolicy: OperationEffectPolicy }
  | {
      operation: 'relay.execute'
      input: { actionId: string; arguments: Record<string, unknown> }
      effectPolicy: OperationEffectPolicy
      relayPrepared: RelayPreparedExecution
    }

const activeKey = (agentRunUid: string, operationId: string) => `${agentRunUid}\0${operationId}`

const toReceiptFence = (fence: ExecutionFence): ReceiptFence => ({
  workspaceUid: fence.workspaceUid,
  attemptGeneration: fence.attemptGeneration,
  jobUid: fence.jobUid,
  podUid: fence.podUid,
  restateInvocationId: fence.restateInvocationId,
})

const toArtifactScope = (fence: ExecutionFence): RunArtifactScope => ({
  namespace: fence.namespace,
  name: fence.agentRun,
  uid: fence.agentRunUid,
})

const encodeJsonBody = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value), 'utf8')

const decodeStoredBody = (bytes: Uint8Array, contentType: string): unknown => {
  const text = Buffer.from(bytes).toString('utf8')
  if (contentType.toLowerCase().includes('json')) {
    return JSON.parse(text) as unknown
  }
  return { contentType, text }
}

const parseSchemaOrThrow = <T>(
  schema: {
    safeParse: (
      v: unknown,
    ) => { success: true; data: T } | { success: false; error: { issues: Array<{ message?: string }> } }
  },
  value: unknown,
): T => {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new AgentRunOperationError(
      400,
      'invalid_arguments',
      parsed.error.issues[0]?.message ?? 'Invalid operation arguments',
    )
  }
  return parsed.data
}

const OPERATION_DESCRIPTIONS: Record<RegisteredOperationName, string> = {
  'workspace.read_file': 'Read a bounded UTF-8 file slice inside the isolated AgentRun workspace.',
  'workspace.search': 'Search text inside the isolated AgentRun workspace using bounded ripgrep output.',
  'workspace.git_read': 'Run read-only local Git inspection inside the isolated AgentRun workspace.',
  'workspace.apply_patch': 'Apply a Codex patch inside the isolated AgentRun workspace.',
  'workspace.git_write': 'Run a mutating Git command inside the isolated AgentRun workspace.',
  'workspace.exec': 'Run a shell command inside the isolated AgentRun workspace with explicit indeterminate tracking.',
  'steering.poll': 'Poll queued steering directives for the authenticated active AgentRun and Pod.',
  'steering.ack': 'Acknowledge a steering directive for the authenticated active AgentRun and Pod.',
  'relay.execute': 'Dispatch a registered, authorized external action through the typed Relay boundary.',
}

export const createAgentRunOperationGateway = (
  deps: AgentRunOperationGatewayDependencies,
): AgentRunOperationGateway => {
  const active = new Map<string, ActiveExecutionHandle>()

  const loadVerifiedResultBody = async (
    scope: RunArtifactScope,
    receipt: OperationReceipt,
    signal?: AbortSignal,
  ): Promise<{ resultRef: OpaqueResultRef; result: unknown }> => {
    const safeReceipt = toJournalSafeReceipt(receipt)
    if (!receipt.resultRef) {
      throw new AgentRunOperationError(
        410,
        'result_body_unavailable',
        'Operation receipt has no stored result reference; a receipt alone cannot restore a missing body',
        { receipt: safeReceipt },
      )
    }
    const stored = await deps.results.get({ scope, ref: receipt.resultRef, signal })
    if (!stored.ok) {
      if (stored.reason === 'scope_denied') {
        throw new AgentRunOperationError(403, 'authority_denied', 'Result reference does not belong to this AgentRun')
      }
      if (stored.reason === 'missing') {
        throw new AgentRunOperationError(
          410,
          'result_body_unavailable',
          'Stored operation result body is missing; a receipt alone cannot restore a missing body',
          { receipt: safeReceipt },
        )
      }
      throw new AgentRunOperationError(
        502,
        'result_body_corrupted',
        `Stored operation result body failed integrity verification (${stored.reason})`,
        { receipt: safeReceipt },
      )
    }
    try {
      return {
        resultRef: receipt.resultRef,
        result: decodeStoredBody(stored.body, receipt.resultRef.contentType),
      }
    } catch (error) {
      throw new AgentRunOperationError(
        502,
        'result_body_corrupted',
        'Stored operation result JSON could not be decoded',
        { receipt: safeReceipt },
        { cause: error },
      )
    }
  }

  const parseOperationPayload = (
    operationName: string,
    rawInput: Record<string, unknown>,
    operationId: string,
    verified: VerifiedAgentRunExecution,
  ): ParsedOperationPayload => {
    if (DISALLOWED_OPERATOR_OPERATIONS.has(operationName)) {
      throw new AgentRunOperationError(
        403,
        'operator_proxy_denied',
        `Operator operation "${operationName}" is not exposed by the AgentRun operation gateway`,
      )
    }
    const parsedName = registeredOperationNameSchema.safeParse(operationName)
    if (!parsedName.success) {
      throw new AgentRunOperationError(
        403,
        'operation_not_registered',
        `Operation "${operationName}" is not registered`,
      )
    }
    const operation = parsedName.data
    switch (operation) {
      case 'workspace.read_file':
        if (!deps.workspace) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Workspace boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(workspaceReadFileInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'workspace.search':
        if (!deps.workspace) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Workspace boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(workspaceSearchInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'workspace.git_read':
        if (!deps.workspace) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Workspace boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(workspaceGitArgsInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'workspace.apply_patch':
        if (!deps.workspace) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Workspace boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(workspaceApplyPatchInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'workspace.git_write':
        if (!deps.workspace) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Workspace boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(workspaceGitArgsInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'workspace.exec':
        if (!deps.workspace) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Workspace boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(workspaceExecInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'steering.poll':
        if (!deps.steering) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Steering boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(steeringPollInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'steering.ack':
        if (!deps.steering) {
          throw new AgentRunOperationError(403, 'operation_not_registered', 'Steering boundary is not configured')
        }
        return {
          operation,
          input: parseSchemaOrThrow(steeringAckOperationInputSchema, rawInput),
          effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[operation],
        }
      case 'relay.execute': {
        if (!deps.relay) {
          throw new AgentRunOperationError(403, 'relay_action_not_registered', 'Relay boundary is not configured')
        }
        const relayInput = parseSchemaOrThrow(relayExecuteInputSchema, rawInput)
        const relayPrepared = deps.relay.prepare(verified.fence, verified.authority, operationId, relayInput)
        return {
          operation,
          input: {
            actionId: relayPrepared.action.actionId,
            arguments: relayPrepared.normalizedArguments,
          },
          effectPolicy: relayPrepared.effectPolicy,
          relayPrepared,
        }
      }
    }
  }

  const persistAndCompleteSuccess = async (params: {
    verified: VerifiedAgentRunExecution
    receiptFence: ReceiptFence
    operationId: string
    effectPolicy: OperationEffectPolicy
    contentType: string
    bodyBytes: Uint8Array
    decodedResult: unknown
    relayReceipt?: RelayReceiptRef | null
    shellReceipt?: ShellExecutionReceiptRef | null
    signal?: AbortSignal
  }): Promise<OperationExecutionOutcome> => {
    const scope = toArtifactScope(params.verified.fence)
    if (params.effectPolicy.mode !== 'read_only') {
      await params.verified.reverify()
      await deps.receipts.assertFence(params.verified.fence.agentRunUid, params.receiptFence)
    }

    let resultRef: OpaqueResultRef
    try {
      resultRef = await deps.results.put({
        scope,
        operationId: params.operationId,
        contentType: params.contentType,
        body: params.bodyBytes,
        signal: params.signal,
      })
    } catch (error) {
      if (params.effectPolicy.mode !== 'read_only') {
        const indeterminate = await deps.receipts.complete(
          params.verified.fence.agentRunUid,
          params.operationId,
          params.receiptFence,
          {
            state: 'indeterminate',
            relayReceipt: params.relayReceipt ?? null,
            shellReceipt: params.shellReceipt ?? null,
            errorCode: 'storage_unavailable',
            indeterminateReason: 'result_store_write_failed',
          },
        )
        return {
          outcome: 'indeterminate',
          replayed: false,
          receipt: toJournalSafeReceipt(indeterminate),
          error: {
            code: 'indeterminate_outcome',
            message:
              'Operation executed, but its resumable result body could not be stored; refusing to repeat the write.',
            reason: 'result_store_write_failed',
          },
        }
      }
      throw error
    }

    const completed = await deps.receipts.complete(
      params.verified.fence.agentRunUid,
      params.operationId,
      params.receiptFence,
      {
        state: 'succeeded',
        resultRef,
        relayReceipt: params.relayReceipt ?? null,
        shellReceipt: params.shellReceipt ?? null,
      },
    )
    return {
      outcome: 'succeeded',
      replayed: false,
      receipt: toJournalSafeReceipt(completed),
      resultRef,
      result: params.decodedResult,
    }
  }

  const handleWorkspaceExecOutcome = async (params: {
    verified: VerifiedAgentRunExecution
    receiptFence: ReceiptFence
    operationId: string
    effectPolicy: OperationEffectPolicy
    execOutcome: WorkspaceExecOutcome & { changedFiles?: string[] }
    activeHandle?: ActiveExecutionHandle
    signal?: AbortSignal
  }): Promise<OperationExecutionOutcome> => {
    const { verified, receiptFence, operationId, effectPolicy, execOutcome, activeHandle, signal } = params
    if (activeHandle) {
      activeHandle.terminalShellReceipt = execOutcome.shellReceipt
      activeHandle.terminalIndeterminateReason = execOutcome.kind === 'indeterminate' ? execOutcome.reason : null
    }
    if (execOutcome.kind === 'cancelled') {
      const cancelled = await deps.receipts.markCancelled(verified.fence.agentRunUid, operationId, receiptFence, {
        state: 'cancelled',
        shellReceipt: execOutcome.shellReceipt,
        errorCode: 'operation_cancelled',
      })
      return {
        outcome: 'cancelled',
        replayed: false,
        receipt: toJournalSafeReceipt(cancelled),
        error: {
          code: 'operation_cancelled',
          message: 'Operation was cancelled and process group termination was confirmed.',
        },
      }
    }
    if (execOutcome.kind === 'indeterminate') {
      const indeterminate = await deps.receipts.complete(verified.fence.agentRunUid, operationId, receiptFence, {
        state: 'indeterminate',
        shellReceipt: execOutcome.shellReceipt,
        errorCode: 'indeterminate_outcome',
        indeterminateReason: execOutcome.reason,
      })
      return {
        outcome: 'indeterminate',
        replayed: false,
        receipt: toJournalSafeReceipt(indeterminate),
        error: {
          code: 'indeterminate_outcome',
          message: `Shell execution outcome is indeterminate (${execOutcome.reason}); do not blindly repeat.`,
          reason: execOutcome.reason,
        },
      }
    }
    const payload =
      execOutcome.changedFiles !== undefined
        ? { ...execOutcome.result, changedFiles: execOutcome.changedFiles }
        : execOutcome.result
    return persistAndCompleteSuccess({
      verified,
      receiptFence,
      operationId,
      effectPolicy,
      contentType: 'application/json',
      bodyBytes: encodeJsonBody(payload),
      decodedResult: payload,
      shellReceipt: execOutcome.shellReceipt,
      signal,
    })
  }

  return {
    listOperations: async (token, options) => {
      const verified = await deps.identity.verify(token, options)
      const list: OperationDescriptor[] = []
      if (deps.workspace) {
        for (const op of ['workspace.read_file', 'workspace.search', 'workspace.git_read'] as const) {
          list.push({
            operation: op,
            description: OPERATION_DESCRIPTIONS[op],
            effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[op],
          })
        }
        if (verified.authority.workspaceMode === 'read-write') {
          for (const op of ['workspace.apply_patch', 'workspace.git_write', 'workspace.exec'] as const) {
            list.push({
              operation: op,
              description: OPERATION_DESCRIPTIONS[op],
              effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[op],
            })
          }
        }
      }
      if (deps.steering) {
        for (const op of ['steering.poll', 'steering.ack'] as const) {
          list.push({
            operation: op,
            description: OPERATION_DESCRIPTIONS[op],
            effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES[op],
          })
        }
      }
      if (deps.relay) {
        const relayActions = deps.relay.listAuthorizedActions(verified.authority)
        if (relayActions.length > 0) {
          list.push({
            operation: 'relay.execute',
            description: OPERATION_DESCRIPTIONS['relay.execute'],
            effectPolicy: {
              mode: 'non_idempotent_write',
              retryPolicy: 'reconcile_only',
              requiresWorkspaceFence: false,
              requiresBodyForResume: true,
            },
            relayActions: relayActions.map((action) => ({
              actionId: action.actionId,
              connectorId: action.connectorId,
              operation: action.operation,
              ofzAction: action.ofzAction,
              readOnly: action.readOnly,
              effectPolicy: {
                mode: action.readOnly ? 'read_only' : 'non_idempotent_write',
                retryPolicy: action.readOnly ? 'safe_retry' : 'reconcile_only',
                requiresWorkspaceFence: false,
                requiresBodyForResume: true,
              },
            })),
          })
        }
      }
      return list
    },

    execute: async (token, rawRequest, signal) => {
      const req = parseSchemaOrThrow(executeOperationRequestSchema, rawRequest)
      if (DISALLOWED_OPERATOR_OPERATIONS.has(req.operation)) {
        throw new AgentRunOperationError(
          403,
          'operator_proxy_denied',
          `Operator operation "${req.operation}" is not exposed by the AgentRun operation gateway`,
        )
      }
      const verified = await deps.identity.verify(token, {
        expectedWorkspaceUid: req.workspaceUid,
        expectedAttemptGeneration: req.attemptGeneration,
      })
      const parsed = parseOperationPayload(req.operation, req.input, req.operationId, verified)

      if (parsed.effectPolicy.requiresWorkspaceFence && parsed.effectPolicy.mode !== 'read_only') {
        if (verified.authority.workspaceMode !== 'read-write') {
          throw new AgentRunOperationError(
            403,
            'authority_denied',
            `Operation "${parsed.operation}" requires read-write workspace authority`,
          )
        }
      }
      if (req.expectedEffectPolicy && !effectPoliciesEqual(req.expectedEffectPolicy, parsed.effectPolicy)) {
        throw new AgentRunOperationError(
          422,
          'effect_policy_mismatch',
          `Requested effect policy does not match registered policy for "${parsed.operation}"`,
        )
      }

      const inputDigest = computeCanonicalInputDigest(parsed.operation, req.logicalStepId, parsed.input)
      const receiptFence = toReceiptFence(verified.fence)
      const scope = toArtifactScope(verified.fence)
      const reserved = await deps.receipts.reserve({
        agentRunUid: verified.fence.agentRunUid,
        agentRun: verified.fence.agentRun,
        namespace: verified.fence.namespace,
        logicalStepId: req.logicalStepId,
        operationId: req.operationId,
        operation: parsed.operation,
        inputDigest,
        effectPolicy: parsed.effectPolicy,
        authorityDigest: verified.authority.authorityDigest,
        fence: receiptFence,
      })

      const key = activeKey(verified.fence.agentRunUid, req.operationId)
      let allowRetryFromStates: Array<'in_flight' | 'failed'> = []

      if (!reserved.created) {
        const existing = reserved.receipt
        if (existing.state === 'succeeded') {
          const { resultRef, result } = await loadVerifiedResultBody(scope, existing, signal)
          return {
            outcome: 'succeeded',
            replayed: true,
            receipt: toJournalSafeReceipt(existing),
            resultRef,
            result,
          }
        }
        if (existing.state === 'cancelled') {
          return {
            outcome: 'cancelled',
            replayed: true,
            receipt: toJournalSafeReceipt(existing),
            error: {
              code: 'operation_cancelled',
              message: 'Operation was previously cancelled and will not be re-executed.',
            },
          }
        }
        if (existing.state === 'indeterminate') {
          if (
            parsed.operation === 'relay.execute' &&
            deps.relay &&
            (existing.relayReceipt?.recordedOutcome === 'started' ||
              existing.relayReceipt?.recordedOutcome === 'unknown' ||
              existing.relayReceipt === null)
          ) {
            const reconciled = await deps.relay.reconcile(parsed.relayPrepared, signal)
            if (reconciled.kind === 'failed') {
              const updated = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
                state: 'failed',
                relayReceipt: reconciled.relayReceipt,
                errorCode: reconciled.errorCode,
              })
              return {
                outcome: 'failed',
                replayed: true,
                receipt: toJournalSafeReceipt(updated),
                error: { code: reconciled.errorCode, message: reconciled.message },
              }
            }
            const updated = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
              state: 'indeterminate',
              relayReceipt: reconciled.relayReceipt,
              errorCode: 'indeterminate_outcome',
              indeterminateReason: reconciled.kind === 'indeterminate' ? reconciled.reason : 'relay_unknown',
            })
            return {
              outcome: 'indeterminate',
              replayed: true,
              receipt: toJournalSafeReceipt(updated),
              error: {
                code: 'indeterminate_outcome',
                message:
                  reconciled.kind === 'indeterminate'
                    ? reconciled.message
                    : 'Previous Relay operation outcome remains indeterminate.',
                reason: reconciled.kind === 'indeterminate' ? reconciled.reason : 'relay_unknown',
              },
            }
          }
          return {
            outcome: 'indeterminate',
            replayed: true,
            receipt: toJournalSafeReceipt(existing),
            error: {
              code: 'indeterminate_outcome',
              message: 'Previous operation outcome is indeterminate; refusing to blindly repeat it.',
              reason: existing.indeterminateReason ?? 'unknown',
            },
          }
        }
        if (existing.state === 'in_flight') {
          const liveHandle = active.get(key)
          if (
            liveHandle &&
            liveHandle.fence.attemptGeneration === receiptFence.attemptGeneration &&
            liveHandle.fence.podUid === receiptFence.podUid
          ) {
            return {
              outcome: 'in_flight',
              replayed: true,
              receipt: toJournalSafeReceipt(existing),
              error: {
                code: 'operation_in_progress',
                message: 'Operation is currently in flight for this attempt.',
              },
            }
          }
          // If a stale attempt's local handle is still running in this process, abort it before fencing.
          if (liveHandle) {
            liveHandle.abortController.abort(new Error('stale_attempt_superseded'))
            await liveHandle.done
          }
          // Orphaned in-flight operation from a lost attempt or gateway restart.
          if (parsed.effectPolicy.mode === 'read_only' && parsed.effectPolicy.retryPolicy === 'safe_retry') {
            allowRetryFromStates = ['in_flight']
          } else if (parsed.operation === 'relay.execute' && deps.relay) {
            const reconciled = await deps.relay.reconcile(parsed.relayPrepared, signal)
            if (reconciled.kind === 'succeeded') {
              await verified.reverify()
              await deps.receipts.claim(verified.fence.agentRunUid, req.operationId, receiptFence, {
                allowRetryFromStates: ['in_flight'],
              })
              return await persistAndCompleteSuccess({
                verified,
                receiptFence,
                operationId: req.operationId,
                effectPolicy: parsed.effectPolicy,
                contentType: reconciled.contentType,
                bodyBytes: reconciled.resultBytes,
                decodedResult: decodeStoredBody(reconciled.resultBytes, reconciled.contentType),
                relayReceipt: reconciled.relayReceipt,
                signal,
              })
            }
            if (reconciled.kind === 'failed') {
              const updated = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
                state: 'failed',
                relayReceipt: reconciled.relayReceipt,
                errorCode: reconciled.errorCode,
              })
              return {
                outcome: 'failed',
                replayed: true,
                receipt: toJournalSafeReceipt(updated),
                error: { code: reconciled.errorCode, message: reconciled.message },
              }
            }
            const reason = reconciled.kind === 'indeterminate' ? reconciled.reason : 'attempt_lost_while_in_flight'
            const updated = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
              state: 'indeterminate',
              relayReceipt: reconciled.relayReceipt,
              errorCode: 'indeterminate_outcome',
              indeterminateReason: reason,
            })
            return {
              outcome: 'indeterminate',
              replayed: true,
              receipt: toJournalSafeReceipt(updated),
              error: {
                code: 'indeterminate_outcome',
                message:
                  reconciled.kind === 'indeterminate'
                    ? reconciled.message
                    : 'Previous attempt was lost while Relay operation was in flight; Execute was not resent.',
                reason,
              },
            }
          } else {
            const updated = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
              state: 'indeterminate',
              errorCode: 'indeterminate_outcome',
              indeterminateReason: 'attempt_lost_while_in_flight',
            })
            return {
              outcome: 'indeterminate',
              replayed: true,
              receipt: toJournalSafeReceipt(updated),
              error: {
                code: 'indeterminate_outcome',
                message:
                  'Previous attempt was lost while write operation was in flight; refusing to blindly repeat it.',
                reason: 'attempt_lost_while_in_flight',
              },
            }
          }
        }
        if (existing.state === 'failed') {
          if (parsed.effectPolicy.mode === 'read_only' && parsed.effectPolicy.retryPolicy === 'safe_retry') {
            allowRetryFromStates = ['failed']
          } else {
            return {
              outcome: 'failed',
              replayed: true,
              receipt: toJournalSafeReceipt(existing),
              error: {
                code: existing.errorCode ?? 'operation_failed',
                message: 'Operation previously failed and cannot be blindly repeated.',
              },
            }
          }
        }
      }

      if (signal?.aborted) {
        const cancelled = await deps.receipts.markCancelled(verified.fence.agentRunUid, req.operationId, receiptFence, {
          state: 'cancelled',
          errorCode: 'operation_cancelled',
        })
        return {
          outcome: 'cancelled',
          replayed: false,
          receipt: toJournalSafeReceipt(cancelled),
          error: { code: 'operation_cancelled', message: 'Operation was cancelled before execution.' },
        }
      }

      // Re-verify live identity and authority immediately before claiming and dispatching any write.
      if (parsed.effectPolicy.mode !== 'read_only') {
        await verified.reverify()
      }

      await deps.receipts.claim(verified.fence.agentRunUid, req.operationId, receiptFence, { allowRetryFromStates })

      const abortController = new AbortController()
      const combinedSignal = signal ? AbortSignal.any([signal, abortController.signal]) : abortController.signal
      let resolveDone!: () => void
      const done = new Promise<void>((resolvePromise) => {
        resolveDone = resolvePromise
      })
      const handle: ActiveExecutionHandle = { fence: receiptFence, abortController, done }
      active.set(key, handle)

      try {
        switch (parsed.operation) {
          case 'workspace.read_file': {
            const result = await deps.workspace!.readFile(verified.fence, parsed.input)
            return await persistAndCompleteSuccess({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              contentType: 'application/json',
              bodyBytes: encodeJsonBody(result),
              decodedResult: result,
              signal: combinedSignal,
            })
          }
          case 'workspace.search': {
            const result = await deps.workspace!.search(verified.fence, parsed.input, combinedSignal)
            return await persistAndCompleteSuccess({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              contentType: 'application/json',
              bodyBytes: encodeJsonBody(result),
              decodedResult: result,
              signal: combinedSignal,
            })
          }
          case 'workspace.git_read': {
            const result = await deps.workspace!.gitRead(verified.fence, parsed.input, combinedSignal)
            return await persistAndCompleteSuccess({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              contentType: 'application/json',
              bodyBytes: encodeJsonBody(result),
              decodedResult: result,
              signal: combinedSignal,
            })
          }
          case 'workspace.apply_patch': {
            const execOutcome = await deps.workspace!.applyPatch(verified.fence, parsed.input, combinedSignal)
            return await handleWorkspaceExecOutcome({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              execOutcome,
              activeHandle: handle,
              signal: combinedSignal,
            })
          }
          case 'workspace.git_write': {
            const execOutcome = await deps.workspace!.gitWrite(verified.fence, parsed.input, combinedSignal)
            return await handleWorkspaceExecOutcome({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              execOutcome,
              activeHandle: handle,
              signal: combinedSignal,
            })
          }
          case 'workspace.exec': {
            const execOutcome = await deps.workspace!.exec(verified.fence, parsed.input, combinedSignal)
            return await handleWorkspaceExecOutcome({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              execOutcome,
              activeHandle: handle,
              signal: combinedSignal,
            })
          }
          case 'steering.poll': {
            const result = await deps.steering!.poll(verified.fence, parsed.input)
            return await persistAndCompleteSuccess({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              contentType: 'application/json',
              bodyBytes: encodeJsonBody(result),
              decodedResult: result,
              signal: combinedSignal,
            })
          }
          case 'steering.ack': {
            const result = await deps.steering!.ack(verified.fence, parsed.input)
            return await persistAndCompleteSuccess({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              contentType: 'application/json',
              bodyBytes: encodeJsonBody(result),
              decodedResult: result,
              signal: combinedSignal,
            })
          }
          case 'relay.execute': {
            const dispatch = await deps.relay!.execute(parsed.relayPrepared, combinedSignal)
            if (dispatch.kind === 'failed') {
              const failed = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
                state: 'failed',
                relayReceipt: dispatch.relayReceipt,
                errorCode: dispatch.errorCode,
              })
              return {
                outcome: 'failed',
                replayed: false,
                receipt: toJournalSafeReceipt(failed),
                error: { code: dispatch.errorCode, message: dispatch.message },
              }
            }
            if (dispatch.kind === 'indeterminate') {
              const indeterminate = await deps.receipts.complete(
                verified.fence.agentRunUid,
                req.operationId,
                receiptFence,
                {
                  state: 'indeterminate',
                  relayReceipt: dispatch.relayReceipt,
                  errorCode: 'indeterminate_outcome',
                  indeterminateReason: dispatch.reason,
                },
              )
              return {
                outcome: 'indeterminate',
                replayed: false,
                receipt: toJournalSafeReceipt(indeterminate),
                error: {
                  code: 'indeterminate_outcome',
                  message: dispatch.message,
                  reason: dispatch.reason,
                },
              }
            }
            const decodedResult = decodeStoredBody(dispatch.resultBytes, dispatch.contentType)
            return await persistAndCompleteSuccess({
              verified,
              receiptFence,
              operationId: req.operationId,
              effectPolicy: parsed.effectPolicy,
              contentType: dispatch.contentType,
              bodyBytes: dispatch.resultBytes,
              decodedResult,
              relayReceipt: dispatch.relayReceipt,
              signal: combinedSignal,
            })
          }
        }
      } catch (error) {
        if (error instanceof AgentRunOperationError) {
          if (
            error.code === 'stale_attempt' ||
            error.code === 'workspace_fenced' ||
            error.code === 'agent_run_cancelled' ||
            error.code === 'agent_run_inactive'
          ) {
            throw error
          }
          if (error.code === 'operation_cancelled') {
            const cancelled = await deps.receipts.markCancelled(
              verified.fence.agentRunUid,
              req.operationId,
              receiptFence,
              { state: 'cancelled', errorCode: 'operation_cancelled' },
            )
            return {
              outcome: 'cancelled',
              replayed: false,
              receipt: toJournalSafeReceipt(cancelled),
              error: { code: 'operation_cancelled', message: error.message },
            }
          }
          if (parsed.effectPolicy.mode === 'read_only') {
            await deps.receipts
              .complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
                state: 'failed',
                errorCode: error.code,
              })
              .catch(() => undefined)
          }
          throw error
        }
        // Unexpected failure during a write leaves outcome uncertain; mark indeterminate so retries never blindly repeat.
        if (parsed.effectPolicy.mode !== 'read_only') {
          const indeterminate = await deps.receipts.complete(
            verified.fence.agentRunUid,
            req.operationId,
            receiptFence,
            {
              state: 'indeterminate',
              errorCode: 'indeterminate_outcome',
              indeterminateReason: 'unexpected_execution_error',
            },
          )
          return {
            outcome: 'indeterminate',
            replayed: false,
            receipt: toJournalSafeReceipt(indeterminate),
            error: {
              code: 'indeterminate_outcome',
              message: 'Write operation failed with an uncertain outcome; refusing to repeat.',
              reason: 'unexpected_execution_error',
            },
          }
        }
        const failed = await deps.receipts.complete(verified.fence.agentRunUid, req.operationId, receiptFence, {
          state: 'failed',
          errorCode: 'workspace_error',
        })
        return {
          outcome: 'failed',
          replayed: false,
          receipt: toJournalSafeReceipt(failed),
          error: {
            code: 'workspace_error',
            message: error instanceof Error ? error.message : 'Operation failed',
          },
        }
      } finally {
        active.delete(key)
        resolveDone()
      }
    },

    cancel: async (token, rawRequest) => {
      const req = parseSchemaOrThrow(cancelOperationRequestSchema, rawRequest)
      const verified = await deps.identity.verify(token, {
        expectedWorkspaceUid: req.workspaceUid,
        expectedAttemptGeneration: req.attemptGeneration,
      })
      const receiptFence = toReceiptFence(verified.fence)
      await deps.receipts.assertFence(verified.fence.agentRunUid, receiptFence)
      const existing = await deps.receipts.get(verified.fence.agentRunUid, req.operationId)
      if (!existing) {
        throw new AgentRunOperationError(404, 'receipt_not_found', 'Operation receipt not found')
      }
      if (existing.state === 'cancelled') {
        return { receipt: toJournalSafeReceipt(existing), cancelled: true, indeterminateReason: null }
      }
      if (existing.state === 'succeeded' || existing.state === 'failed') {
        return { receipt: toJournalSafeReceipt(existing), cancelled: false, indeterminateReason: null }
      }
      if (existing.state === 'indeterminate') {
        return {
          receipt: toJournalSafeReceipt(existing),
          cancelled: false,
          indeterminateReason: existing.indeterminateReason,
        }
      }

      const key = activeKey(verified.fence.agentRunUid, req.operationId)
      const liveHandle = active.get(key)
      if (liveHandle) {
        liveHandle.abortController.abort(new Error(req.reason ?? 'operation_cancelled'))
        await liveHandle.done
        let finalReceipt = await deps.receipts.get(verified.fence.agentRunUid, req.operationId)
        if (!finalReceipt) {
          throw new AgentRunOperationError(404, 'receipt_not_found', 'Operation receipt disappeared after cancellation')
        }
        // If the aborted handle belonged to a superseded attempt, commit the confirmed outcome under the current fence.
        if (finalReceipt.state === 'in_flight') {
          const stopped = liveHandle.terminalShellReceipt?.processesStopped ?? false
          const reason = liveHandle.terminalIndeterminateReason ?? (stopped ? null : 'shell_cancel_unconfirmed')
          finalReceipt = await deps.receipts.markCancelled(verified.fence.agentRunUid, req.operationId, receiptFence, {
            state: stopped && !reason ? 'cancelled' : 'indeterminate',
            shellReceipt: liveHandle.terminalShellReceipt ?? finalReceipt.shellReceipt,
            errorCode: stopped && !reason ? 'operation_cancelled' : 'indeterminate_outcome',
            indeterminateReason: reason,
          })
        }
        return {
          receipt: toJournalSafeReceipt(finalReceipt),
          cancelled: finalReceipt.state === 'cancelled',
          indeterminateReason: finalReceipt.indeterminateReason,
        }
      }

      if (existing.state === 'reserved') {
        const cancelled = await deps.receipts.markCancelled(verified.fence.agentRunUid, req.operationId, receiptFence, {
          state: 'cancelled',
          errorCode: 'operation_cancelled',
        })
        return { receipt: toJournalSafeReceipt(cancelled), cancelled: true, indeterminateReason: null }
      }

      // In-flight without a live handle in this process: process cleanup cannot be confirmed.
      const indeterminate = await deps.receipts.markCancelled(
        verified.fence.agentRunUid,
        req.operationId,
        receiptFence,
        {
          state: 'indeterminate',
          errorCode: 'indeterminate_outcome',
          indeterminateReason: 'cancel_process_unobservable',
        },
      )
      return {
        receipt: toJournalSafeReceipt(indeterminate),
        cancelled: false,
        indeterminateReason: 'cancel_process_unobservable',
      }
    },

    getReceipt: async (token, rawRequest) => {
      const req = parseSchemaOrThrow(getReceiptRequestSchema, rawRequest)
      const verified = await deps.identity.verify(token, {
        expectedWorkspaceUid: req.workspaceUid,
        expectedAttemptGeneration: req.attemptGeneration,
      })
      await deps.receipts.assertFence(verified.fence.agentRunUid, toReceiptFence(verified.fence))
      const existing = await deps.receipts.get(verified.fence.agentRunUid, req.operationId)
      if (!existing) {
        throw new AgentRunOperationError(404, 'receipt_not_found', 'Operation receipt not found')
      }
      return toJournalSafeReceipt(existing)
    },

    getResult: async (token, rawRequest, signal) => {
      const req = parseSchemaOrThrow(getResultRequestSchema, rawRequest)
      const verified = await deps.identity.verify(token, {
        expectedWorkspaceUid: req.workspaceUid,
        expectedAttemptGeneration: req.attemptGeneration,
      })
      await deps.receipts.assertFence(verified.fence.agentRunUid, toReceiptFence(verified.fence))
      const existing = await deps.receipts.getByResultRef(verified.fence.agentRunUid, req.refId)
      if (!existing) {
        throw new AgentRunOperationError(404, 'receipt_not_found', 'Result reference not found for this AgentRun')
      }
      if (req.operationId && existing.operationId !== req.operationId) {
        throw new AgentRunOperationError(
          403,
          'authority_denied',
          'Result reference does not match requested operationId',
        )
      }
      if (existing.operation === 'relay.execute' && existing.relayReceipt && deps.relay) {
        const authorized = deps.relay
          .listAuthorizedActions(verified.authority)
          .some(
            (action) =>
              action.connectorId === existing.relayReceipt!.connectorId &&
              action.operation === existing.relayReceipt!.connectorOperation,
          )
        if (!authorized) {
          throw new AgentRunOperationError(
            403,
            'authority_denied',
            'Current authority no longer permits reading this Relay operation result',
          )
        }
      }
      const { resultRef, result } = await loadVerifiedResultBody(toArtifactScope(verified.fence), existing, signal)
      return {
        receipt: toJournalSafeReceipt(existing),
        resultRef,
        result,
      }
    },
  }
}
