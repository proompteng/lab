import { BodyTooLargeError, readBoundedText } from '../../auto-ontology-mcp/body'
import {
  AGENT_RUN_TOOLS_GATEWAY_NAME,
  AgentRunOperationError,
  MAX_OPERATION_REQUEST_BYTES,
  type CancelOperationRequest,
  type ExecuteOperationRequest,
  type GetReceiptRequest,
  type GetResultRequest,
  type JournalSafeOperationReceipt,
  type OperationDescriptor,
  type OperationExecutionOutcome,
} from './contracts'
import type { AgentRunOperationGateway, CancelOperationOutcome, GetOperationResultOutcome } from './gateway'

export const AGENT_RUN_TOOLS_HEALTH_PATH = '/healthz'
export const AGENT_RUN_TOOLS_OPERATIONS_PATH = '/internal/agent-run-tools/operations'
export const AGENT_RUN_TOOLS_EXECUTE_PATH = '/internal/agent-run-tools/operations/execute'
export const AGENT_RUN_TOOLS_CANCEL_PATH = '/internal/agent-run-tools/operations/cancel'
export const AGENT_RUN_TOOLS_RECEIPT_PATH = '/internal/agent-run-tools/operations/receipt'
export const AGENT_RUN_TOOLS_RESULT_PATH = '/internal/agent-run-tools/operations/result'

const AUTH_CHALLENGE_HEADER = { 'www-authenticate': `Bearer realm="${AGENT_RUN_TOOLS_GATEWAY_NAME}"` }

const jsonResponse = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  Response.json(body, {
    status,
    headers: {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  })

const parseBearerToken = (request: Request): string | null =>
  request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1] ?? null

const outcomeStatusCode = (outcome: OperationExecutionOutcome): number => {
  switch (outcome.outcome) {
    case 'succeeded':
      return 200
    case 'in_flight':
    case 'cancelled':
    case 'indeterminate':
      return 409
    case 'failed':
      return 502
  }
}

const errorToResponse = (error: unknown): Response => {
  if (error instanceof AgentRunOperationError) {
    return jsonResponse(
      error.status,
      {
        error: error.code,
        message: error.message,
        ...(error.details?.receipt ? { receipt: error.details.receipt } : {}),
        ...(error.details?.indeterminateReason ? { indeterminateReason: error.details.indeterminateReason } : {}),
      },
      error.status === 401 ? AUTH_CHALLENGE_HEADER : {},
    )
  }
  return jsonResponse(503, { error: 'gateway_unavailable', message: 'AgentRun operation gateway unavailable' })
}

export const createAgentRunToolsHttpHandler = (
  gateway: AgentRunOperationGateway,
  options: { maxRequestBytes?: number; bodyTimeoutMs?: number } = {},
) => {
  const maxRequestBytes = options.maxRequestBytes ?? MAX_OPERATION_REQUEST_BYTES
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 5_000

  const readJsonBody = async (request: Request): Promise<unknown | Response> => {
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return jsonResponse(415, { error: 'content_type_required', message: 'application/json content-type is required' })
    }
    const timeout = AbortSignal.timeout(bodyTimeoutMs)
    try {
      const text = await readBoundedText(request, maxRequestBytes, AbortSignal.any([timeout, request.signal]))
      const parsed = JSON.parse(text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse(400, { error: 'invalid_json', message: 'Request body must be a JSON object' })
      }
      return parsed
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return jsonResponse(413, { error: 'request_too_large', message: 'Request body exceeds byte limit' })
      }
      if (timeout.aborted) {
        return jsonResponse(408, { error: 'request_timeout', message: 'Request body timed out' })
      }
      return jsonResponse(400, { error: 'invalid_json', message: 'Malformed JSON body' })
    }
  }

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (pathname === AGENT_RUN_TOOLS_HEALTH_PATH) {
      return request.method === 'GET'
        ? jsonResponse(200, { status: 'ok', service: AGENT_RUN_TOOLS_GATEWAY_NAME })
        : new Response(null, { status: 405, headers: { allow: 'GET', 'cache-control': 'no-store' } })
    }
    if (request.headers.has('origin')) {
      return jsonResponse(403, { error: 'origin_denied', message: 'Browser origin header is not permitted' })
    }

    const token = parseBearerToken(request)
    if (!token) {
      return jsonResponse(401, { error: 'invalid_token', message: 'Bearer token is required' }, AUTH_CHALLENGE_HEADER)
    }

    if (pathname === AGENT_RUN_TOOLS_OPERATIONS_PATH) {
      if (request.method !== 'GET') {
        return new Response(null, { status: 405, headers: { allow: 'GET', 'cache-control': 'no-store' } })
      }
      try {
        const operations = await gateway.listOperations(token)
        return jsonResponse(200, { operations })
      } catch (error) {
        return errorToResponse(error)
      }
    }

    const postRoutes = new Set([
      AGENT_RUN_TOOLS_EXECUTE_PATH,
      AGENT_RUN_TOOLS_CANCEL_PATH,
      AGENT_RUN_TOOLS_RECEIPT_PATH,
      AGENT_RUN_TOOLS_RESULT_PATH,
    ])
    if (!postRoutes.has(pathname)) {
      return jsonResponse(404, { error: 'not_found', message: 'AgentRun operation route not found' })
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } })
    }

    const body = await readJsonBody(request)
    if (body instanceof Response) return body

    try {
      if (pathname === AGENT_RUN_TOOLS_EXECUTE_PATH) {
        const outcome = await gateway.execute(token, body as ExecuteOperationRequest, request.signal)
        return jsonResponse(outcomeStatusCode(outcome), outcome as Record<string, unknown>)
      }
      if (pathname === AGENT_RUN_TOOLS_CANCEL_PATH) {
        const result = await gateway.cancel(token, body as CancelOperationRequest, request.signal)
        return jsonResponse(result.indeterminateReason ? 409 : 200, result as Record<string, unknown>)
      }
      if (pathname === AGENT_RUN_TOOLS_RECEIPT_PATH) {
        const receipt = await gateway.getReceipt(token, body as GetReceiptRequest)
        return jsonResponse(200, { receipt })
      }
      const result = await gateway.getResult(token, body as GetResultRequest, request.signal)
      return jsonResponse(200, result as Record<string, unknown>)
    } catch (error) {
      return errorToResponse(error)
    }
  }
}

export type AgentRunToolsHttpClient = {
  listOperations: (signal?: AbortSignal) => Promise<OperationDescriptor[]>
  execute: (
    request: ExecuteOperationRequest,
    signal?: AbortSignal,
  ) => Promise<{ status: number; body: OperationExecutionOutcome }>
  cancel: (
    request: CancelOperationRequest,
    signal?: AbortSignal,
  ) => Promise<{ status: number; body: CancelOperationOutcome }>
  getReceipt: (request: GetReceiptRequest, signal?: AbortSignal) => Promise<JournalSafeOperationReceipt>
  getResult: (request: GetResultRequest, signal?: AbortSignal) => Promise<GetOperationResultOutcome>
}

export const createAgentRunToolsHttpClient = (options: {
  baseUrl: string
  getToken: () => Promise<string> | string
  fetch?: typeof fetch
}): AgentRunToolsHttpClient => {
  const base = new URL(options.baseUrl)
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error('AgentRun tools gateway baseUrl must use http or https')
  }
  const fetchImpl = options.fetch ?? fetch

  const send = async (method: 'GET' | 'POST', path: string, payload?: unknown, signal?: AbortSignal) => {
    const token = await options.getToken()
    const url = new URL(path, base)
    const response = await fetchImpl(url, {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
      signal,
    })
    const json = (await response.json()) as Record<string, unknown>
    return { status: response.status, json }
  }

  const throwIfError = (status: number, json: Record<string, unknown>) => {
    if (typeof json.error === 'string') {
      throw new AgentRunOperationError(
        status as AgentRunOperationError['status'],
        json.error as AgentRunOperationError['code'],
        typeof json.message === 'string' ? json.message : json.error,
        {
          receipt: json.receipt as JournalSafeOperationReceipt | undefined,
          indeterminateReason: typeof json.indeterminateReason === 'string' ? json.indeterminateReason : undefined,
        },
      )
    }
  }

  return {
    listOperations: async (signal) => {
      const { status, json } = await send('GET', AGENT_RUN_TOOLS_OPERATIONS_PATH, undefined, signal)
      throwIfError(status, json)
      return json.operations as OperationDescriptor[]
    },
    execute: async (request, signal) => {
      const { status, json } = await send('POST', AGENT_RUN_TOOLS_EXECUTE_PATH, request, signal)
      if (typeof json.outcome !== 'string') throwIfError(status, json)
      return { status, body: json as OperationExecutionOutcome }
    },
    cancel: async (request, signal) => {
      const { status, json } = await send('POST', AGENT_RUN_TOOLS_CANCEL_PATH, request, signal)
      if (typeof json.cancelled !== 'boolean') throwIfError(status, json)
      return { status, body: json as CancelOperationOutcome }
    },
    getReceipt: async (request, signal) => {
      const { status, json } = await send('POST', AGENT_RUN_TOOLS_RECEIPT_PATH, request, signal)
      throwIfError(status, json)
      return json.receipt as JournalSafeOperationReceipt
    },
    getResult: async (request, signal) => {
      const { status, json } = await send('POST', AGENT_RUN_TOOLS_RESULT_PATH, request, signal)
      throwIfError(status, json)
      return json as GetOperationResultOutcome
    },
  }
}
