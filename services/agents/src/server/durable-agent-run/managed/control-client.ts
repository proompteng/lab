import { asString, readNested } from '../../primitives'
import { RestateDispatchError } from '../launch'
import {
  assertJournalSafePayload,
  MANAGED_WORKFLOW_NAME,
  managedApprovalDecisionSchema,
  managedInterruptCommandSchema,
  managedReconcileResolutionSchema,
  managedResumeCommandSchema,
  managedRunInputSchema,
  managedWorkflowStateSchema,
  type ManagedApprovalDecision,
  type ManagedInterruptCommand,
  type ManagedReconcileResolution,
  type ManagedResumeCommand,
  type ManagedRunInput,
  type ManagedWorkflowState,
} from './contracts'

const DEFAULT_CONTROL_TIMEOUT_MS = 10_000

const resolveRestateIngress = (override?: string): string => {
  const ingress = (override ?? process.env.AGENTS_RESTATE_INGRESS_URL)?.trim()
  if (!ingress) {
    throw new RestateDispatchError('Restate execution ingress is unavailable on this controller', false)
  }
  return ingress
}

const buildWorkflowUrl = (ingress: string, uid: string, handlerPath: string): URL => {
  try {
    return new URL(`/${MANAGED_WORKFLOW_NAME}/${encodeURIComponent(uid)}/${handlerPath}`, ingress)
  } catch (error) {
    throw new RestateDispatchError('Configured AGENTS_RESTATE_INGRESS_URL is invalid', false, { cause: error })
  }
}

/**
 * Idempotently starts ManagedAgentRunExecution keyed by immutable AgentRun UID.
 * Enforces assertJournalSafePayload before transmission so zero auth material or prompts enter Restate.
 */
export const sendManagedExecution = async (
  rawInput: ManagedRunInput,
  options: { ingressUrl?: string; fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<string> => {
  const input = assertJournalSafePayload(managedRunInputSchema.parse(rawInput), 'sendManagedExecution')
  const ingress = resolveRestateIngress(options.ingressUrl)
  const url = buildWorkflowUrl(ingress, input.uid, 'run/send')
  const fetchImpl = options.fetch ?? fetch
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS),
    })
  } catch (error) {
    throw new RestateDispatchError(
      `Restate managed execution dispatch failed before receipt: ${error instanceof Error ? error.message : String(error)}`,
      true,
      { cause: error },
    )
  }
  if (response.status !== 202) {
    await response.body?.cancel().catch(() => undefined)
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500
    throw new RestateDispatchError(`Restate managed execution dispatch returned HTTP ${response.status}`, retryable)
  }
  let receipt: unknown
  try {
    receipt = await response.json()
  } catch (error) {
    throw new RestateDispatchError('Restate managed execution receipt was lost before decoding', true, { cause: error })
  }
  const invocationId = asString(readNested(receipt, ['invocationId']))
  const status = readNested(receipt, ['status'])
  if (!invocationId || (status !== 'Accepted' && status !== 'PreviouslyAccepted')) {
    throw new RestateDispatchError('Restate did not accept the managed execution', false)
  }
  return invocationId
}

export type ManagedControlClientOptions = {
  ingressUrl?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

const invokeSharedHandler = async <TRes>(
  uid: string,
  handler: 'decideApproval' | 'interrupt' | 'resume' | 'reconcileUnknownOutcome' | 'status',
  payload: unknown,
  options: ManagedControlClientOptions = {},
): Promise<{ status: number; data: TRes }> => {
  const ingress = resolveRestateIngress(options.ingressUrl)
  const url = buildWorkflowUrl(ingress, uid, handler)
  const fetchImpl = options.fetch ?? fetch
  const body =
    payload === undefined ? undefined : JSON.stringify(assertJournalSafePayload(payload, `managed:${handler}`))
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body } : { body: 'null' }),
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(
      text.slice(0, 256) || `Restate managed ${handler} returned HTTP ${response.status}`,
    ) as Error & {
      status?: number
    }
    error.status = response.status
    throw error
  }
  const data = (text.trim() ? JSON.parse(text) : null) as TRes
  return { status: response.status, data }
}

export const createManagedWorkflowControlClient = (options: ManagedControlClientOptions = {}) => ({
  getStatus: async (uid: string): Promise<ManagedWorkflowState | null> => {
    const { data } = await invokeSharedHandler<unknown>(uid, 'status', undefined, options)
    if (data === null || data === undefined) return null
    return assertJournalSafePayload(managedWorkflowStateSchema.parse(data), 'managedStatus')
  },
  decideApproval: async (uid: string, rawDecision: ManagedApprovalDecision) => {
    const decision = managedApprovalDecisionSchema.parse(rawDecision)
    const { data } = await invokeSharedHandler<{ accepted: true; duplicate: boolean; approvalId: string }>(
      uid,
      'decideApproval',
      decision,
      options,
    )
    return data
  },
  interrupt: async (uid: string, rawCommand: ManagedInterruptCommand) => {
    const command = managedInterruptCommandSchema.parse(rawCommand)
    const { data } = await invokeSharedHandler<{
      accepted: true
      duplicate: boolean
      commandId: string
      mode: 'pause' | 'cancel'
    }>(uid, 'interrupt', command, options)
    return data
  },
  resume: async (uid: string, rawCommand: ManagedResumeCommand) => {
    const command = managedResumeCommandSchema.parse(rawCommand)
    const { data } = await invokeSharedHandler<{
      accepted: true
      duplicate: boolean
      commandId: string
      nextAttemptGeneration: number
    }>(uid, 'resume', command, options)
    return data
  },
  reconcileUnknownOutcome: async (uid: string, rawResolution: ManagedReconcileResolution) => {
    const resolution = managedReconcileResolutionSchema.parse(rawResolution)
    const { data } = await invokeSharedHandler<{
      accepted: true
      duplicate: boolean
      operationId: string
    }>(uid, 'reconcileUnknownOutcome', resolution, options)
    return data
  },
})
