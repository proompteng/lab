import { readFile } from 'node:fs/promises'

import { RUNNER_ARTIFACT_SHA256_HEADER } from '../runner-artifacts'
import { STEERING_ATTEMPT_GENERATION_HEADER, STEERING_WORKSPACE_UID_HEADER } from '../steering/schema'

import {
  assertJournalSafeCheckpoint,
  assertSafeArtifactReference,
  computeSha256Hex,
  DurableSessionRecoveryError,
  resolveDurableWriterFenceFromEnv,
  type CheckpointLoadResult,
  type CheckpointWriteResult,
  type DurableWriterFence,
  type OpaqueArtifactReference,
  type RunnerSessionRecoveryOptions,
  type SessionCheckpoint,
  type SessionCheckpointStore,
  type SessionRecoveryRefusalCode,
} from './session-recovery'

const DEFAULT_CHECKPOINT_HTTP_TIMEOUT_MS = 15_000
const DEFAULT_BLOB_HTTP_TIMEOUT_MS = 30_000

const KNOWN_REFUSAL_CODES = new Set<SessionRecoveryRefusalCode>([
  'capability_unavailable',
  'fence_agent_run_mismatch',
  'fence_workspace_mismatch',
  'stale_writer_fence',
  'provider_mismatch',
  'input_digest_conflict',
  'pending_approval_requires_reconciliation',
  'unconfirmed_steering_delivery',
  'ambiguous_turn_start',
  'unresolved_tool_calls',
  'active_turn_in_progress',
  'native_state_unavailable',
  'native_state_corrupted',
  'missing_native_session',
  'missing_state_body',
  'state_digest_mismatch',
  'missing_result_body',
  'result_digest_mismatch',
  'needs_reconciliation',
  'unsafe_checkpoint_payload',
  'checkpoint_conflict',
])

const isKnownRefusalCode = (value: unknown): value is SessionRecoveryRefusalCode =>
  typeof value === 'string' && KNOWN_REFUSAL_CODES.has(value as SessionRecoveryRefusalCode)

const toFetchBody = (body: Uint8Array): BodyInit => {
  if (body.buffer instanceof ArrayBuffer) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  }
  return new Uint8Array(body)
}

const buildDurablePath = (runName: string, namespace: string, suffix: string, extraQuery?: Record<string, string>) => {
  const params = new URLSearchParams({ namespace, ...extraQuery })
  return `/v1/agent-runs/${encodeURIComponent(runName)}/durable/${suffix}?${params.toString()}`
}

const mapErrorResponse = async (response: Response, fallbackOperation: string): Promise<Error> => {
  let code: string | undefined
  let message: string | undefined
  try {
    const parsed = (await response.json()) as Record<string, unknown>
    if (typeof parsed.error === 'string') code = parsed.error
    if (typeof parsed.message === 'string') message = parsed.message
  } catch {
    // Non-JSON error response falls back to HTTP status.
  }
  const detail =
    message ?? (code && !isKnownRefusalCode(code) ? code : `${fallbackOperation} failed with HTTP ${response.status}`)
  if (isKnownRefusalCode(code)) {
    return new DurableSessionRecoveryError(code, detail)
  }
  if (response.status === 409) {
    const isStale = /attempt|stale|writer|fence/i.test(detail)
    return new DurableSessionRecoveryError(isStale ? 'stale_writer_fence' : 'checkpoint_conflict', detail)
  }
  if (response.status === 403) {
    if (/runner identity does not match/i.test(detail)) {
      return new DurableSessionRecoveryError('stale_writer_fence', detail)
    }
    if (/workspace|fence/i.test(detail)) {
      return new DurableSessionRecoveryError('fence_workspace_mismatch', detail)
    }
  }
  return new Error(detail)
}

export type HttpSessionCheckpointStoreOptions = {
  readonly fetch?: typeof fetch
  readonly checkpointTimeoutMs?: number
  readonly blobTimeoutMs?: number
}

export const createHttpSessionCheckpointStore = (
  env: Record<string, string | undefined> = process.env,
  options: HttpSessionCheckpointStoreOptions = {},
): SessionCheckpointStore | undefined => {
  const baseUrl = env.AGENTS_STEERING_RUNNER_URL?.trim()
  const tokenPath = env.AGENTS_STEERING_TOKEN_PATH?.trim()
  const runName = env.AGENT_RUN_NAME?.trim()
  const namespace = env.AGENT_RUN_NAMESPACE?.trim()
  const runUid = env.AGENT_RUN_UID?.trim()
  const workspaceUid = env.AGENTS_DURABLE_WORKSPACE_UID?.trim() || env.AGENT_RUN_WORKSPACE_UID?.trim()
  if (!baseUrl || !tokenPath || !runName || !namespace || !runUid || !workspaceUid) {
    return undefined
  }

  const fetchImpl = options.fetch ?? fetch
  const checkpointTimeoutMs = options.checkpointTimeoutMs ?? DEFAULT_CHECKPOINT_HTTP_TIMEOUT_MS
  const blobTimeoutMs = options.blobTimeoutMs ?? DEFAULT_BLOB_HTTP_TIMEOUT_MS

  const send = async ({
    path,
    method,
    fence,
    headers,
    body,
    timeoutMs,
    signal,
  }: {
    path: string
    method: 'GET' | 'PUT'
    fence: DurableWriterFence
    headers?: Record<string, string>
    body?: BodyInit
    timeoutMs: number
    signal?: AbortSignal
  }) => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const token = (await readFile(tokenPath, { encoding: 'utf8', signal: combined })).trim()
    return fetchImpl(new URL(path, baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-agent-run-uid': fence.agentRunUid,
        [STEERING_WORKSPACE_UID_HEADER]: fence.workspaceUid,
        [STEERING_ATTEMPT_GENERATION_HEADER]: String(fence.attemptGeneration),
        ...headers,
      },
      ...(body !== undefined ? { body } : {}),
      signal: combined,
      redirect: 'error',
    })
  }

  const putBlob = async (
    kind: 'state' | 'result',
    fence: DurableWriterFence,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<OpaqueArtifactReference> => {
    const sha256 = computeSha256Hex(body)
    const response = await send({
      path: buildDurablePath(runName, namespace, `blobs/${kind}`),
      method: 'PUT',
      fence,
      headers: {
        'content-type': contentType || 'application/octet-stream',
        [RUNNER_ARTIFACT_SHA256_HEADER]: sha256,
      },
      body: toFetchBody(body),
      timeoutMs: blobTimeoutMs,
      signal,
    })
    if (!response.ok) {
      throw await mapErrorResponse(response, `Durable ${kind} blob upload`)
    }
    const parsed = (await response.json()) as { ref?: OpaqueArtifactReference }
    if (!parsed.ref) {
      throw new DurableSessionRecoveryError('unsafe_checkpoint_payload', `Durable ${kind} blob response missing ref`)
    }
    assertSafeArtifactReference(parsed.ref, `${kind} blob ref`)
    if (parsed.ref.sha256 !== sha256 || parsed.ref.bytes !== body.byteLength) {
      throw new DurableSessionRecoveryError(
        kind === 'result' ? 'result_digest_mismatch' : 'state_digest_mismatch',
        `Durable ${kind} blob receipt digest or size mismatch`,
      )
    }
    return parsed.ref
  }

  const getBlob = async (
    kind: 'state' | 'result',
    fence: DurableWriterFence,
    ref: OpaqueArtifactReference,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> => {
    assertSafeArtifactReference(ref, `${kind} blob ref`)
    const response = await send({
      path: buildDurablePath(runName, namespace, 'blob', { ref: ref.ref }),
      method: 'GET',
      fence,
      timeoutMs: blobTimeoutMs,
      signal,
    })
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    if (!response.ok) {
      throw await mapErrorResponse(response, `Durable ${kind} blob read`)
    }
    return new Uint8Array(await response.arrayBuffer())
  }

  return {
    load: async (fence, signal): Promise<CheckpointLoadResult> => {
      const response = await send({
        path: buildDurablePath(runName, namespace, 'checkpoint'),
        method: 'GET',
        fence,
        timeoutMs: checkpointTimeoutMs,
        signal,
      })
      if (!response.ok) {
        throw await mapErrorResponse(response, 'Durable checkpoint load')
      }
      const parsed = (await response.json()) as { revision?: string | null; checkpoint?: SessionCheckpoint | null }
      if (!parsed.checkpoint || !parsed.revision) return null
      assertJournalSafeCheckpoint(parsed.checkpoint)
      return { revision: parsed.revision, checkpoint: parsed.checkpoint }
    },

    save: async (checkpoint, saveOptions): Promise<CheckpointWriteResult> => {
      assertJournalSafeCheckpoint(checkpoint)
      const response = await send({
        path: buildDurablePath(runName, namespace, 'checkpoint'),
        method: 'PUT',
        fence: checkpoint.fence,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: saveOptions?.expectedRevision ?? null,
          checkpoint,
        }),
        timeoutMs: checkpointTimeoutMs,
        signal: saveOptions?.signal,
      })
      if (!response.ok) {
        throw await mapErrorResponse(response, 'Durable checkpoint save')
      }
      const parsed = (await response.json()) as { revision?: string; checkpoint?: SessionCheckpoint }
      if (!parsed.revision || !parsed.checkpoint) {
        throw new DurableSessionRecoveryError(
          'unsafe_checkpoint_payload',
          'Durable checkpoint save response incomplete',
        )
      }
      assertJournalSafeCheckpoint(parsed.checkpoint)
      return { revision: parsed.revision, checkpoint: parsed.checkpoint }
    },

    putStateBlob: (input, signal) => putBlob('state', input.fence, input.body, input.contentType, signal),
    getStateBlob: (input, signal) => getBlob('state', input.fence, input.ref, signal),
    putResultBlob: (input, signal) => putBlob('result', input.fence, input.body, input.contentType, signal),
    getResultBlob: (input, signal) => getBlob('result', input.fence, input.ref, signal),
  }
}

export const resolveRunnerRecoveryOptions = (
  env: Record<string, string | undefined> = process.env,
  options: HttpSessionCheckpointStoreOptions = {},
): RunnerSessionRecoveryOptions | undefined => {
  const checkpointStore = createHttpSessionCheckpointStore(env, options)
  if (!checkpointStore) return undefined
  const fence = resolveDurableWriterFenceFromEnv(env)
  const operationId = env.AGENTS_DURABLE_OPERATION_ID?.trim() || undefined
  return {
    checkpointStore,
    fence,
    ...(operationId ? { operationId } : {}),
  }
}
