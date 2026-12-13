import type {
  CodexApprovalLifecycleEvent,
  CodexApprovalRequestMethod,
  CodexThreadRecoveryState,
  ThreadItem,
} from '@proompteng/codex'

import { redactCredentials } from '../runner-redact'
import type { CodexAppServerRunnerClient } from './codex-app-server'
import {
  CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
  DurableSessionRecoveryError,
  type NativeSessionInspection,
  type PendingApprovalKind,
  type PendingApprovalRecord,
  type RunnerSessionRecoveryOptions,
  type ToolCallIdentity,
} from './session-recovery'
import { waitWithSignal } from './shutdown'
import { asNumber, asString, isRecord } from './spec'

const MAX_RECONCILED_RESPONSE_CHARS = 64_000

export type CodexSessionRecoveryOptions = RunnerSessionRecoveryOptions & {
  readonly inspectNativeSession?: (input: {
    readonly client: CodexAppServerRunnerClient
    readonly threadId: string
    readonly signal?: AbortSignal
  }) => Promise<NativeSessionInspection>
}

export const buildCodexClientCorrelationId = (agentRunUid: string, operationId: string): string =>
  `agentrun:${agentRunUid}:op:${operationId}`

export const mapCodexApprovalMethodToKind = (method: CodexApprovalRequestMethod): PendingApprovalKind => {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'execCommandApproval':
      return 'command'
    case 'item/fileChange/requestApproval':
    case 'applyPatchApproval':
      return 'file_change'
    case 'item/permissions/requestApproval':
      return 'permissions'
    case 'item/tool/requestUserInput':
      return 'user_input'
    case 'mcpServer/elicitation/request':
      return 'mcp_elicitation'
    default:
      return 'unknown'
  }
}

export const applyCodexApprovalLifecycle = (
  records: PendingApprovalRecord[],
  event: CodexApprovalLifecycleEvent,
  context: {
    readonly attemptGeneration: number
    readonly operationId?: string
    readonly nowIso: string
  },
): PendingApprovalRecord[] => {
  const approvalId = `codex-req:${context.attemptGeneration}:${String(event.requestId)}`
  const existingIndex = records.findIndex((entry) => entry.approvalId === approvalId)
  if (event.phase === 'requested') {
    const next: PendingApprovalRecord = {
      approvalId,
      kind: mapCodexApprovalMethodToKind(event.method),
      ...(event.turnId ? { turnId: event.turnId } : {}),
      ...(event.itemId ? { itemId: event.itemId } : {}),
      ...(context.operationId ? { operationId: context.operationId } : {}),
      processGeneration: context.attemptGeneration,
      status: 'pending',
      recordedAt: context.nowIso,
    }
    if (existingIndex >= 0) {
      const copy = [...records]
      copy[existingIndex] = next
      return copy
    }
    return [...records, next]
  }

  const nextStatus: PendingApprovalRecord['status'] =
    event.decision === 'approved' ? 'approved' : event.decision === 'declined' ? 'declined' : 'expired'
  if (existingIndex >= 0) {
    const copy = [...records]
    copy[existingIndex] = {
      ...copy[existingIndex]!,
      status: nextStatus,
      recordedAt: context.nowIso,
    }
    return copy
  }
  return [
    ...records,
    {
      approvalId,
      kind: mapCodexApprovalMethodToKind(event.method),
      ...(event.turnId ? { turnId: event.turnId } : {}),
      ...(event.itemId ? { itemId: event.itemId } : {}),
      ...(context.operationId ? { operationId: context.operationId } : {}),
      processGeneration: context.attemptGeneration,
      status: nextStatus,
      recordedAt: context.nowIso,
    },
  ]
}

const mapThreadStatus = (status: CodexThreadRecoveryState['status']): NativeSessionInspection['threadStatus'] => {
  if (!status) return 'unknown'
  switch (status.type) {
    case 'idle':
      return 'idle'
    case 'active':
      return 'active'
    case 'notLoaded':
      return 'not_loaded'
    case 'systemError':
      return 'system_error'
    default:
      return 'unknown'
  }
}

const mapCodexTurnStatus = (
  status: NonNullable<CodexThreadRecoveryState['latestTurn']>['status'],
): NonNullable<NativeSessionInspection['lastTurn']>['status'] => {
  switch (status) {
    case 'completed':
      return 'completed'
    case 'interrupted':
      return 'interrupted'
    case 'failed':
      return 'failed'
    case 'inProgress':
      return 'in_progress'
    default:
      return 'unknown'
  }
}

export const toNativeCodexInspection = (state: CodexThreadRecoveryState): NativeSessionInspection => ({
  provider: 'codex-app-server',
  available: state.available,
  ...(state.unavailableReason ? { unavailableReason: state.unavailableReason } : {}),
  conversationId: state.threadId,
  sessionExists: state.sessionExists,
  threadStatus: mapThreadStatus(state.status),
  waitingOnApproval: state.waitingOnApproval,
  waitingOnUserInput: state.waitingOnUserInput,
  ...(state.latestTurn?.status === 'inProgress' ? { activeTurnId: state.latestTurn.id } : {}),
  ...(state.latestTurn
    ? {
        lastTurn: {
          turnId: state.latestTurn.id,
          ...(state.latestTurn.clientTurnId ? { clientCorrelationId: state.latestTurn.clientTurnId } : {}),
          status: mapCodexTurnStatus(state.latestTurn.status),
          hasAssistantResponse: state.latestTurn.hasAssistantResponse,
          toolCalls: state.latestTurn.toolCalls.map((tool) => ({
            toolCallId: tool.itemId,
            toolName: tool.toolName,
            kind: tool.kind,
            status: tool.status,
            ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
          })),
        },
      }
    : {}),
  unresolvedToolCallIds: [...state.unresolvedToolCallIds],
  observedOperationCorrelationIds: [...state.observedClientUserMessageIds],
})

export const inspectCodexNativeSession = async ({
  client,
  threadId,
  signal,
}: {
  readonly client: CodexAppServerRunnerClient
  readonly threadId: string
  readonly signal?: AbortSignal
}): Promise<NativeSessionInspection> => {
  signal?.throwIfAborted()
  if (!client.inspectThreadState) {
    return {
      provider: 'codex-app-server',
      available: false,
      unavailableReason: 'codex_client_inspection_unavailable',
      conversationId: threadId,
      sessionExists: false,
      threadStatus: 'unknown',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }
  const state = await waitWithSignal(client.inspectThreadState(threadId), signal)
  return toNativeCodexInspection(state)
}

export const extractCodexToolCallFromNotification = ({
  method,
  params,
}: {
  readonly method: string
  readonly params?: unknown
}): ToolCallIdentity | null => {
  if (method !== 'item/started' && method !== 'item/completed') return null
  if (!isRecord(params) || !isRecord(params.item)) return null
  const item = params.item
  const id = asString(item.id)
  const type = asString(item.type)
  if (!id || !type) return null

  const rawStatus = asString(item.status)
  const status: ToolCallIdentity['status'] =
    method === 'item/started'
      ? 'in_progress'
      : rawStatus === 'declined'
        ? 'declined'
        : rawStatus === 'failed'
          ? 'failed'
          : rawStatus === 'inProgress'
            ? 'in_progress'
            : 'completed'

  switch (type) {
    case 'commandExecution':
      return {
        toolCallId: id,
        toolName: 'commandExecution',
        kind: 'commandExecution',
        status,
        exitCode: asNumber(item.exitCode),
      }
    case 'fileChange':
      return {
        toolCallId: id,
        toolName: 'fileChange',
        kind: 'fileChange',
        status,
      }
    case 'mcpToolCall': {
      const server = asString(item.server) ?? 'mcp'
      const tool = asString(item.tool) ?? 'tool'
      return {
        toolCallId: id,
        toolName: `${server}:${tool}`,
        kind: 'mcpToolCall',
        status,
      }
    }
    case 'dynamicToolCall':
      return {
        toolCallId: id,
        toolName: asString(item.tool) ?? 'dynamicTool',
        kind: 'dynamicToolCall',
        status,
      }
    case 'webSearch':
      return {
        toolCallId: id,
        toolName: 'webSearch',
        kind: 'webSearch',
        status,
      }
    default:
      return null
  }
}

export const summarizeCodexTurnItems = (
  items: readonly ThreadItem[],
): {
  readonly responseText: string
  readonly responseTruncated: boolean
  readonly toolCalls: readonly ToolCallIdentity[]
} => {
  const messages = items.flatMap((item) =>
    item.type === 'agentMessage' && item.phase !== 'commentary' ? [item.text] : [],
  )
  const redacted = redactCredentials(messages.join('\n'))
  const toolCalls: ToolCallIdentity[] = []
  for (const item of items) {
    const extracted = extractCodexToolCallFromNotification({ method: 'item/completed', params: { item } })
    if (extracted) toolCalls.push(extracted)
  }
  return {
    responseText: redacted.slice(0, MAX_RECONCILED_RESPONSE_CHARS),
    responseTruncated: redacted.length > MAX_RECONCILED_RESPONSE_CHARS,
    toolCalls,
  }
}

export const reconcileCodexCompletedTurnResult = async ({
  client,
  threadId,
  turnId,
  signal,
}: {
  readonly client: CodexAppServerRunnerClient
  readonly threadId: string
  readonly turnId: string
  readonly signal?: AbortSignal
}) => {
  if (!client.getTurnItems) {
    throw new DurableSessionRecoveryError(
      'capability_unavailable',
      `Codex client cannot read authoritative items for completed turn ${turnId}`,
    )
  }
  const items = await waitWithSignal(client.getTurnItems(threadId, turnId), signal)
  return summarizeCodexTurnItems(items)
}

export const resolveCodexRecoveryCapabilities = (options?: CodexSessionRecoveryOptions) => ({
  ...CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
  ...(options?.capabilitiesOverride ?? {}),
  provider: 'codex-app-server' as const,
})
