import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import { resolveDurableWriterFenceFromEnv, type DurableWriterFence } from './session-recovery'

export const RUNNER_TOOLS_OPERATIONS_PATH = '/internal/agent-run-tools/operations'
export const RUNNER_TOOLS_EXECUTE_PATH = '/internal/agent-run-tools/operations/execute'
export const RUNNER_TOOLS_CANCEL_PATH = '/internal/agent-run-tools/operations/cancel'
export const RUNNER_TOOLS_RECEIPT_PATH = '/internal/agent-run-tools/operations/receipt'
export const RUNNER_TOOLS_RESULT_PATH = '/internal/agent-run-tools/operations/result'

const DEFAULT_HTTP_TIMEOUT_MS = 15_000
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_DELAY_MS = 150

export type RunnerToolEffectPolicy = {
  readonly mode: 'read_only' | 'idempotent_write' | 'non_idempotent_write'
  readonly retryPolicy: 'safe_retry' | 'reconcile_only' | 'never_repeat'
  readonly requiresWorkspaceFence: boolean
  readonly requiresBodyForResume: boolean
}

export const STEERING_ACK_EFFECT_POLICY: RunnerToolEffectPolicy = Object.freeze({
  mode: 'idempotent_write',
  retryPolicy: 'reconcile_only',
  requiresWorkspaceFence: false,
  requiresBodyForResume: true,
})

export const steeringAckOperationId = (directiveId: string, status: string) => `steering-ack:${directiveId}:${status}`
export const steeringAckLogicalStepId = (directiveId: string) => `steering-ack:${directiveId}`

export type RunnerToolOpaqueResultRef = {
  readonly refId: string
  readonly sha256: string
  readonly bytes: number
  readonly contentType: string
  readonly verifiedReadback: true
}

export type RunnerToolsExecuteRequest = {
  readonly operationId: string
  readonly logicalStepId: string
  readonly operation: string
  readonly input: Record<string, unknown>
  readonly expectedEffectPolicy?: RunnerToolEffectPolicy
}

export type RunnerToolsExecuteOutcome =
  | {
      readonly outcome: 'succeeded'
      readonly replayed: boolean
      readonly receipt: Record<string, unknown>
      readonly resultRef: RunnerToolOpaqueResultRef
      readonly result: unknown
    }
  | {
      readonly outcome: 'in_flight' | 'cancelled' | 'indeterminate' | 'failed'
      readonly replayed: boolean
      readonly receipt: Record<string, unknown>
      readonly error: { readonly code: string; readonly message: string; readonly reason?: string }
    }

export type RunnerToolsSucceededOutcome = Extract<RunnerToolsExecuteOutcome, { outcome: 'succeeded' }>

export class RunnerToolsRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly indeterminateReason?: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'RunnerToolsRequestError'
  }
}

export type RunnerToolsTransportOptions = {
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
}

export type RunnerToolsRecoveryOptions = {
  readonly signal?: AbortSignal
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
}

export type RunnerToolsTransport = {
  readonly fence: DurableWriterFence
  listOperations: (signal?: AbortSignal) => Promise<unknown[]>
  execute: (
    request: RunnerToolsExecuteRequest,
    signal?: AbortSignal,
  ) => Promise<{ status: number; body: RunnerToolsExecuteOutcome }>
  executeWithRecovery: (
    request: RunnerToolsExecuteRequest,
    options?: RunnerToolsRecoveryOptions,
  ) => Promise<RunnerToolsSucceededOutcome>
  getReceipt: (operationId: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  getResult: (
    refId: string,
    operationId?: string,
    signal?: AbortSignal,
  ) => Promise<{ receipt: Record<string, unknown>; resultRef: RunnerToolOpaqueResultRef; result: unknown }>
  cancel: (operationId: string, reason?: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isValidResultRef = (value: unknown): value is RunnerToolOpaqueResultRef =>
  isRecord(value) &&
  typeof value.refId === 'string' &&
  value.refId.length > 0 &&
  typeof value.sha256 === 'string' &&
  /^[a-f0-9]{64}$/.test(value.sha256) &&
  typeof value.bytes === 'number' &&
  Number.isSafeInteger(value.bytes) &&
  value.bytes >= 0 &&
  typeof value.contentType === 'string' &&
  value.contentType.length > 0 &&
  value.verifiedReadback === true

const parseErrorFromJson = (status: number, json: Record<string, unknown>): RunnerToolsRequestError => {
  if (typeof json.error === 'string') {
    return new RunnerToolsRequestError(
      status,
      json.error,
      typeof json.message === 'string' ? json.message : json.error,
      typeof json.indeterminateReason === 'string' ? json.indeterminateReason : null,
    )
  }
  if (isRecord(json.error) && typeof json.error.code === 'string') {
    return new RunnerToolsRequestError(
      status,
      json.error.code,
      typeof json.error.message === 'string' ? json.error.message : json.error.code,
      typeof json.error.reason === 'string' ? json.error.reason : null,
    )
  }
  return new RunnerToolsRequestError(status, 'gateway_error', `AgentRun tools gateway returned HTTP ${status}`)
}

const isRetryableHttpFailure = (status: number, json: Record<string, unknown> | null): boolean => {
  if (status === 409 && json?.outcome === 'in_flight') return true
  if (status !== 502 && status !== 503) return false
  if (!json) return true
  if (json.outcome === 'failed') return false
  if (json.error === 'result_body_corrupted') return false
  return true
}

export const createRunnerToolsTransport = (
  env: Record<string, string | undefined> = process.env,
  options: RunnerToolsTransportOptions = {},
): RunnerToolsTransport | undefined => {
  const baseUrl = env.AGENTS_STEERING_RUNNER_URL?.trim()
  const tokenPath = env.AGENTS_STEERING_TOKEN_PATH?.trim()
  const runUid = env.AGENT_RUN_UID?.trim()
  const workspaceUid =
    env.AGENTS_DURABLE_WORKSPACE_UID?.trim() || env.AGENT_RUN_WORKSPACE_UID?.trim() || env.AGENTS_WORKSPACE_UID?.trim()
  if (!baseUrl || !tokenPath || !runUid || !workspaceUid) return undefined

  const fence = resolveDurableWriterFenceFromEnv(env)
  const getFetch = () => options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const defaultMaxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
  const defaultRetryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)

  const sendRaw = async (
    method: 'GET' | 'POST',
    path: string,
    payload: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<{ status: number; ok: boolean; json: Record<string, unknown> | null }> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    // Read the kubelet-rotated Pod-bound token fresh on every call; never log it or allow redirects.
    const token = (await readFile(tokenPath, { encoding: 'utf8', signal: combined })).trim()
    const response = await getFetch()(new URL(path, baseUrl), {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
      signal: combined,
    })
    const text = await response.text()
    let parsed: unknown = null
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        if (response.ok) {
          // Truncated or corrupted JSON on a 2xx response is a lost-response transport fault.
          throw new Error('AgentRun tools gateway returned a truncated response body', { cause: error })
        }
        return { status: response.status, ok: response.ok, json: null }
      }
    }
    return { status: response.status, ok: response.ok, json: isRecord(parsed) ? parsed : null }
  }

  const withFence = (payload: Record<string, unknown>) => ({
    ...payload,
    workspaceUid: fence.workspaceUid,
    attemptGeneration: fence.attemptGeneration,
  })

  const executeOnce = async (
    request: RunnerToolsExecuteRequest,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: Record<string, unknown> | null }> => {
    const payload = withFence({
      operationId: request.operationId,
      logicalStepId: request.logicalStepId,
      operation: request.operation,
      input: request.input,
      ...(request.expectedEffectPolicy ? { expectedEffectPolicy: request.expectedEffectPolicy } : {}),
    })
    return sendRaw('POST', RUNNER_TOOLS_EXECUTE_PATH, payload, signal)
  }

  return {
    fence,
    listOperations: async (signal) => {
      const { status, ok, json } = await sendRaw('GET', RUNNER_TOOLS_OPERATIONS_PATH, undefined, signal)
      if (!ok || !json || !Array.isArray(json.operations)) {
        throw parseErrorFromJson(status, json ?? {})
      }
      return json.operations
    },
    execute: async (request, signal) => {
      const { status, json } = await executeOnce(request, signal)
      if (!json || typeof json.outcome !== 'string') {
        throw parseErrorFromJson(status, json ?? {})
      }
      return { status, body: json as RunnerToolsExecuteOutcome }
    },
    executeWithRecovery: async (request, recoveryOptions = {}) => {
      const signal = recoveryOptions.signal
      const maxAttempts = Math.max(1, recoveryOptions.maxAttempts ?? defaultMaxAttempts)
      const retryDelayMs = Math.max(0, recoveryOptions.retryDelayMs ?? defaultRetryDelayMs)

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        signal?.throwIfAborted()
        try {
          const { status, json } = await executeOnce(request, signal)
          if (status === 200 && json?.outcome === 'succeeded') {
            if (!isRecord(json.receipt) || !isValidResultRef(json.resultRef)) {
              throw new RunnerToolsRequestError(
                502,
                'result_body_corrupted',
                'AgentRun tools gateway succeeded response is missing a verified resultRef',
              )
            }
            return {
              outcome: 'succeeded',
              replayed: Boolean(json.replayed),
              receipt: json.receipt,
              resultRef: json.resultRef,
              result: json.result,
            }
          }
          if (attempt < maxAttempts && isRetryableHttpFailure(status, json)) {
            if (retryDelayMs > 0) await sleep(retryDelayMs * attempt, undefined, { signal })
            continue
          }
          throw parseErrorFromJson(status, json ?? {})
        } catch (error) {
          if (signal?.aborted) throw error
          if (error instanceof RunnerToolsRequestError) throw error
          if (attempt >= maxAttempts) {
            throw new RunnerToolsRequestError(
              503,
              'gateway_unavailable',
              error instanceof Error ? error.message : 'AgentRun tools gateway transport failed',
              null,
              { cause: error },
            )
          }
          if (retryDelayMs > 0) await sleep(retryDelayMs * attempt, undefined, { signal })
        }
      }
      throw new RunnerToolsRequestError(503, 'gateway_unavailable', 'AgentRun tools gateway exhausted retries')
    },
    getReceipt: async (operationId, signal) => {
      const { status, ok, json } = await sendRaw('POST', RUNNER_TOOLS_RECEIPT_PATH, withFence({ operationId }), signal)
      if (!ok || !json || !isRecord(json.receipt)) {
        throw parseErrorFromJson(status, json ?? {})
      }
      return json.receipt
    },
    getResult: async (refId, operationId, signal) => {
      const { status, ok, json } = await sendRaw(
        'POST',
        RUNNER_TOOLS_RESULT_PATH,
        withFence({ refId, ...(operationId ? { operationId } : {}) }),
        signal,
      )
      if (!ok || !json || !isRecord(json.receipt) || !isValidResultRef(json.resultRef)) {
        throw parseErrorFromJson(status, json ?? {})
      }
      return {
        receipt: json.receipt,
        resultRef: json.resultRef,
        result: json.result,
      }
    },
    cancel: async (operationId, reason, signal) => {
      const { status, ok, json } = await sendRaw(
        'POST',
        RUNNER_TOOLS_CANCEL_PATH,
        withFence({ operationId, ...(reason ? { reason } : {}) }),
        signal,
      )
      if (!ok || !json) {
        throw parseErrorFromJson(status, json ?? {})
      }
      return json
    },
  }
}
