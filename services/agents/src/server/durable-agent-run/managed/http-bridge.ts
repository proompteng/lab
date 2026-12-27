import * as restate from '@restatedev/restate-sdk'
import type { z } from 'zod'

import { ArtifactConflictError } from '../../../artifact-storage'
import {
  createRestateJwtVerifier,
  RESTATE_JWT_V1_HEADER,
  RESTATE_SIGNATURE_SCHEME_HEADER,
  type RestateAttemptAuth,
} from '../auth'
import {
  assertJournalSafePayload,
  JournalPrivacyViolationError,
  type ManagedAdvanceFenceReceipt,
  managedAdvanceFenceReceiptSchema,
  type ManagedAdvanceFenceRequest,
  managedAdvanceFenceRequestSchema,
  type ManagedApplyReconcileReceipt,
  managedApplyReconcileReceiptSchema,
  type ManagedApplyReconcileRequest,
  managedApplyReconcileRequestSchema,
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
  type ManagedToolStepReceipt,
  managedToolStepReceiptSchema,
  type ManagedToolStepRequest,
  managedToolStepRequestSchema,
  OperationInputConflictError,
  RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
} from './contracts'
import type { ManagedExecutionBackend } from './executor'
import { ProviderOperationInProgressError } from './provider-adapter'

export const DURABLE_MANAGED_EXECUTION_BASE_PATH = '/internal/durable-agent-run/managed'
export const DURABLE_MANAGED_EXECUTION_MAX_BODY_BYTES = 16_384
const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000

const ROUTES = {
  modelStep: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/model-step`,
  publishApproval: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/publish-approval`,
  recordDeniedTool: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/record-denied-tool`,
  toolStep: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/tool-step`,
  stopRun: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/stop-run`,
  advanceFence: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/advance-fence`,
  applyReconcile: `${DURABLE_MANAGED_EXECUTION_BASE_PATH}/apply-reconcile`,
} as const

export interface ManagedExecutionClient {
  executeModelStep(request: ManagedModelStepRequest, auth: RestateAttemptAuth | null): Promise<ManagedModelStepReceipt>
  publishApproval(
    request: ManagedApprovalPublishRequest,
    auth: RestateAttemptAuth | null,
  ): Promise<ManagedApprovalPublishReceipt>
  recordDeniedTool(
    request: ManagedDeniedToolRecordRequest,
    auth: RestateAttemptAuth | null,
  ): Promise<ManagedToolStepReceipt>
  executeToolStep(request: ManagedToolStepRequest, auth: RestateAttemptAuth | null): Promise<ManagedToolStepReceipt>
  stopRun(request: ManagedStopRequest, auth: RestateAttemptAuth | null): Promise<ManagedStopReceipt>
  advanceFenceForResume(
    request: ManagedAdvanceFenceRequest,
    auth: RestateAttemptAuth | null,
  ): Promise<ManagedAdvanceFenceReceipt>
  applyReconcileResolution(
    request: ManagedApplyReconcileRequest,
    auth: RestateAttemptAuth | null,
  ): Promise<ManagedApplyReconcileReceipt>
}

export const createDirectManagedExecutionClient = (backend: ManagedExecutionBackend): ManagedExecutionClient => ({
  executeModelStep: async (request) =>
    assertJournalSafePayload(managedModelStepReceiptSchema.parse(await backend.executeModelStep(request))),
  publishApproval: async (request) =>
    assertJournalSafePayload(managedApprovalPublishReceiptSchema.parse(await backend.publishApproval(request))),
  recordDeniedTool: async (request) =>
    assertJournalSafePayload(managedToolStepReceiptSchema.parse(await backend.recordDeniedTool(request))),
  executeToolStep: async (request) =>
    assertJournalSafePayload(managedToolStepReceiptSchema.parse(await backend.executeToolStep(request))),
  stopRun: async (request) => assertJournalSafePayload(managedStopReceiptSchema.parse(await backend.stopRun(request))),
  advanceFenceForResume: async (request) =>
    assertJournalSafePayload(managedAdvanceFenceReceiptSchema.parse(await backend.advanceFenceForResume(request))),
  applyReconcileResolution: async (request) =>
    assertJournalSafePayload(managedApplyReconcileReceiptSchema.parse(await backend.applyReconcileResolution(request))),
})

const jsonResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })

const readBoundedBody = async (
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false; status: number }> => {
  const rawLength = request.headers.get('content-length')
  if (rawLength !== null) {
    const trimmed = rawLength.trim()
    if (!/^\d+$/.test(trimmed)) return { ok: false, status: 400 }
    const length = Number(trimmed)
    if (!Number.isSafeInteger(length) || length > DURABLE_MANAGED_EXECUTION_MAX_BODY_BYTES) {
      return { ok: false, status: 413 }
    }
  }
  const reader = request.body?.getReader()
  if (!reader) return { ok: false, status: 400 }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > DURABLE_MANAGED_EXECUTION_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, status: 413 }
      }
      chunks.push(part.value)
    }
  } finally {
    reader.releaseLock()
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

const parseBridgeBaseUrl = (raw: string): string => {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Managed execution controller base URL is required')
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Managed execution controller base URL must use http or https')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export const createManagedExecutionJwtVerifier = (identityKeys: readonly string[]) =>
  createRestateJwtVerifier(identityKeys, RESTATE_MANAGED_EXECUTION_INVOKE_PATH)

export const createManagedExecutionControllerHandler = ({
  backend,
  verifyAuth,
}: {
  backend: ManagedExecutionBackend
  verifyAuth: (headers: Headers) => Promise<boolean>
}) => {
  const handleJsonRoute = async <TReq, TRes extends Record<string, unknown>>(
    request: Request,
    requestSchema: z.ZodType<TReq>,
    responseSchema: z.ZodType<TRes>,
    execute: (payload: TReq, signal: AbortSignal) => Promise<TRes>,
  ): Promise<Response> => {
    const body = await readBoundedBody(request)
    if (!body.ok) {
      return jsonResponse(body.status, {
        error: body.status === 413 ? 'Request body too large' : 'Invalid request body',
      })
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(body.text)
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' })
    }
    try {
      assertJournalSafePayload(parsedJson, 'managedBridgeRequest')
    } catch (error) {
      if (error instanceof JournalPrivacyViolationError) {
        return jsonResponse(400, { error: 'Request payload violated journal privacy boundary' })
      }
      throw error
    }
    const parsed = requestSchema.safeParse(parsedJson)
    if (!parsed.success) {
      return jsonResponse(400, { error: 'Invalid managed execution payload' })
    }
    try {
      const result = await execute(parsed.data, request.signal)
      const safeResult = assertJournalSafePayload(responseSchema.parse(result), 'managedBridgeResponse')
      return jsonResponse(200, safeResult)
    } catch (error) {
      if (error instanceof OperationInputConflictError || error instanceof ArtifactConflictError) {
        return jsonResponse(409, { error: error.message })
      }
      if (error instanceof JournalPrivacyViolationError) {
        return jsonResponse(400, { error: 'Response payload violated journal privacy boundary' })
      }
      if (error instanceof ProviderOperationInProgressError) {
        return jsonResponse(503, { error: 'Operation still in progress', retryable: true })
      }
      return jsonResponse(503, { error: 'Managed execution step temporarily unavailable' })
    }
  }

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (pathname === '/health/readiness') {
      return request.method === 'GET' ? new Response('ready') : jsonResponse(405, { error: 'Method not allowed' })
    }
    if (!Object.values(ROUTES).includes(pathname as (typeof ROUTES)[keyof typeof ROUTES])) {
      return jsonResponse(404, { error: 'Not found' })
    }
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' })
    }
    if (!(await verifyAuth(request.headers))) {
      return jsonResponse(401, { error: 'Unauthorized' })
    }

    switch (pathname) {
      case ROUTES.modelStep:
        return handleJsonRoute(
          request,
          managedModelStepRequestSchema,
          managedModelStepReceiptSchema,
          (payload, signal) => backend.executeModelStep(payload, signal),
        )
      case ROUTES.publishApproval:
        return handleJsonRoute(
          request,
          managedApprovalPublishRequestSchema,
          managedApprovalPublishReceiptSchema,
          (payload, signal) => backend.publishApproval(payload, signal),
        )
      case ROUTES.recordDeniedTool:
        return handleJsonRoute(
          request,
          managedDeniedToolRecordRequestSchema,
          managedToolStepReceiptSchema,
          (payload, signal) => backend.recordDeniedTool(payload, signal),
        )
      case ROUTES.toolStep:
        return handleJsonRoute(request, managedToolStepRequestSchema, managedToolStepReceiptSchema, (payload, signal) =>
          backend.executeToolStep(payload, signal),
        )
      case ROUTES.stopRun:
        return handleJsonRoute(request, managedStopRequestSchema, managedStopReceiptSchema, (payload, signal) =>
          backend.stopRun(payload, signal),
        )
      case ROUTES.advanceFence:
        return handleJsonRoute(
          request,
          managedAdvanceFenceRequestSchema,
          managedAdvanceFenceReceiptSchema,
          (payload, signal) => backend.advanceFenceForResume(payload, signal),
        )
      case ROUTES.applyReconcile:
        return handleJsonRoute(
          request,
          managedApplyReconcileRequestSchema,
          managedApplyReconcileReceiptSchema,
          (payload, signal) => backend.applyReconcileResolution(payload, signal),
        )
      default:
        return jsonResponse(404, { error: 'Not found' })
    }
  }
}

export const createRemoteManagedExecutionClient = (
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS,
): ManagedExecutionClient => {
  const normalizedBaseUrl = parseBridgeBaseUrl(baseUrl)

  const post = async <TReq, TRes>(
    routePath: string,
    payload: TReq,
    responseSchema: z.ZodType<TRes>,
    auth: RestateAttemptAuth | null,
  ): Promise<TRes> => {
    if (!auth || auth.scheme !== 'v1' || !auth.jwt) {
      throw new Error('Missing signed Restate attempt headers for managed execution call')
    }
    assertJournalSafePayload(payload, 'remoteManagedRequest')
    const response = await fetchImpl(`${normalizedBaseUrl}${routePath}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        [RESTATE_SIGNATURE_SCHEME_HEADER]: auth.scheme,
        [RESTATE_JWT_V1_HEADER]: auth.jwt,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status === 400 || response.status === 409) {
      let detail = `Managed execution controller rejected request with HTTP ${response.status}`
      try {
        const parsedErr = (await response.json()) as { error?: unknown }
        if (typeof parsedErr.error === 'string' && parsedErr.error.trim()) {
          detail = parsedErr.error.trim().slice(0, 200)
        }
      } catch {
        // Use bounded default error message without echoing untrusted body.
      }
      throw new restate.TerminalError(detail, { errorCode: response.status })
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Managed execution controller returned HTTP ${response.status}`)
    }
    const rawJson: unknown = await response.json()
    const parsed = responseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new restate.TerminalError('Managed execution controller returned an invalid receipt', { errorCode: 502 })
    }
    return assertJournalSafePayload(parsed.data, 'remoteManagedResponse')
  }

  return {
    executeModelStep: (request, auth) => post(ROUTES.modelStep, request, managedModelStepReceiptSchema, auth),
    publishApproval: (request, auth) =>
      post(ROUTES.publishApproval, request, managedApprovalPublishReceiptSchema, auth),
    recordDeniedTool: (request, auth) => post(ROUTES.recordDeniedTool, request, managedToolStepReceiptSchema, auth),
    executeToolStep: (request, auth) => post(ROUTES.toolStep, request, managedToolStepReceiptSchema, auth),
    stopRun: (request, auth) => post(ROUTES.stopRun, request, managedStopReceiptSchema, auth),
    advanceFenceForResume: (request, auth) =>
      post(ROUTES.advanceFence, request, managedAdvanceFenceReceiptSchema, auth),
    applyReconcileResolution: (request, auth) =>
      post(ROUTES.applyReconcile, request, managedApplyReconcileReceiptSchema, auth),
  }
}
