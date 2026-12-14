import { randomUUID } from 'node:crypto'

import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CallToolResultSchema, JSONRPCResponseSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import { readBoundedText } from '../auto-ontology-mcp/body'
import { asRecord, asString } from '../server/primitives'
import { retryAfterSeconds } from '../server/retry-after'
import { COLAB_DISCOVERY_TIMEOUT_MS, COLAB_RATE_WINDOW_MS, COLAB_TOOL_TIMEOUT_MS } from './config'
import { classifyColabUpstreamError, ColabError, type ColabErrorCode, ColabThrottleError } from './errors'
import type { createColabTokenProvider } from './oauth'

const ENDPOINT = 'https://colaboratory.googleapis.com/mcp'
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_ERROR_BYTES = 64 * 1024

export const COLAB_TOOLS = new Set([
  'list_runtime_specs',
  'get_subscription',
  'list_runtimes',
  'get_runtime',
  'create_runtime',
  'delete_runtime',
  'list_sessions',
  'create_session',
  'delete_session',
  'execute_code',
])

export const toolPayload = (result: CallToolResult): unknown => {
  if (result.structuredContent) return result.structuredContent
  const [content] = result.content
  if (result.content.length !== 1 || content?.type !== 'text') return undefined
  try {
    return JSON.parse(content.text) as unknown
  } catch {
    return undefined
  }
}

const rejectedStatuses = new Set([
  'INVALID_ARGUMENT',
  'UNAUTHENTICATED',
  'PERMISSION_DENIED',
  'FAILED_PRECONDITION',
  'RESOURCE_EXHAUSTED',
  'ALREADY_EXISTS',
  'UNIMPLEMENTED',
  'NOT_FOUND',
])

const REJECTED_TEXT_PATTERNS = [
  /\b(?:INVALID_ARGUMENT|UNAUTHENTICATED|PERMISSION_DENIED|FAILED_PRECONDITION|RESOURCE_EXHAUSTED|ALREADY_EXISTS|UNIMPLEMENTED|NOT_FOUND)\b/,
  /\b(?:precondition check failed|cannot assign|no available (?:gpu|tpu|backend|runtime)|quota exceeded|insufficient compute units|usage limit|rate limit(?:ed| exceeded)?|too many requests)\b/i,
]

export const upstreamErrorStatus = (result: unknown) =>
  asString(asRecord(asRecord(result)?.error)?.status) ?? asString(asRecord(result)?.status)

export const colabRetryAfterSeconds = (payload?: unknown) => {
  const record = asRecord(payload)
  const hint = record?.retryAfterSeconds ?? asRecord(record?.error)?.retryAfterSeconds
  return typeof hint === 'number' && Number.isSafeInteger(hint) && hint > 0 ? hint : COLAB_RATE_WINDOW_MS / 1000
}

const errorFromPayload = (payload: unknown) =>
  classifyColabUpstreamError(
    upstreamErrorStatus(payload) ?? asString(asRecord(payload)?.errorCode),
    asString(asRecord(asRecord(payload)?.error)?.message) ?? asString(asRecord(payload)?.message) ?? undefined,
  )

export const colabToolErrorCode = (result: CallToolResult): ColabErrorCode => {
  const structured = errorFromPayload(toolPayload(result))
  if (structured) return structured
  for (const block of result.content) {
    if (block.type !== 'text') continue
    const code = classifyColabUpstreamError(null, block.text)
    if (code) return code
  }
  return 'UPSTREAM_ERROR'
}

const httpErrorCode = (status: number): ColabErrorCode => {
  switch (status) {
    case 400:
      return 'INVALID_ARGUMENT'
    case 401:
      return 'UNAUTHENTICATED'
    case 403:
      return 'PERMISSION_DENIED'
    case 404:
      return 'NOT_FOUND'
    case 408:
    case 504:
      return 'DEADLINE_EXCEEDED'
    case 429:
      return 'RATE_LIMITED'
    case 503:
      return 'UNAVAILABLE'
    default:
      return 'UPSTREAM_ERROR'
  }
}

const classifyHttpError = async (response: Response, signal: AbortSignal) => {
  if (response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json') {
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(500)])
      const body = await readBoundedText(response, MAX_ERROR_BYTES, deadline)
      return errorFromPayload(JSON.parse(body)) ?? httpErrorCode(response.status)
    } catch {
      // An unreadable error body cannot override the transport-level status.
    }
  } else {
    void response.body?.cancel().catch(() => undefined)
  }
  return httpErrorCode(response.status)
}

export const creationRejected = (result: unknown) => {
  const status = upstreamErrorStatus(result)
  if (status === null) return false
  return rejectedStatuses.has(status)
}

export const creationRejectedResult = (result: CallToolResult): boolean => {
  if (!result.isError) return false
  if (creationRejected(toolPayload(result))) return true
  for (const block of result.content) {
    if (block.type !== 'text') continue
    if (REJECTED_TEXT_PATTERNS.some((pattern) => pattern.test(block.text))) return true
  }
  return false
}

export const isNotFoundResult = (result: CallToolResult): boolean => {
  if (!result.isError) return false
  if (upstreamErrorStatus(toolPayload(result)) === 'NOT_FOUND') return true
  return result.content.some((block) => block.type === 'text' && /\bNOT_FOUND\b/.test(block.text))
}

const responseFor = (text: string, contentType: string | undefined, id: string) => {
  if (contentType === 'application/json') {
    const response = JSONRPCResponseSchema.parse(JSON.parse(text))
    if (response.id === id) return response
  }
  if (contentType === 'text/event-stream') {
    for (const frame of text.replace(/\r\n?/g, '\n').split('\n\n')) {
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!data) continue
      const response = JSONRPCResponseSchema.safeParse(JSON.parse(data))
      if (response.success && response.data.id === id) return response.data
    }
  }
  throw new ColabError('colab_upstream_error', 'Colab did not return a matching MCP response.')
}

export const createColabUpstream = (options: {
  quotaProject: string
  tokens: ReturnType<typeof createColabTokenProvider>
  fetch?: FetchLike
}) => {
  const fetchImpl = options.fetch ?? fetch
  const metadataToken = async () => {
    try {
      return await options.tokens.getToken()
    } catch (error) {
      // The hosted server allows anonymous discovery. Tools always require working credentials.
      if (error instanceof ColabError && error.code === 'colab_credentials_unavailable') return undefined
      throw error
    }
  }

  const request = async (
    method: 'initialize' | 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    token: string | undefined,
    {
      signal,
      protocolVersion,
      onHttp429,
      timeoutMs = COLAB_DISCOVERY_TIMEOUT_MS,
    }: UpstreamContext & { timeoutMs?: number },
  ) => {
    const id = randomUUID()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    try {
      const headers = new Headers({
        'x-goog-user-project': options.quotaProject,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      })
      if (token) headers.set('authorization', `Bearer ${token}`)
      if (protocolVersion) headers.set('mcp-protocol-version', protocolVersion)
      // Let the operation deadline outlive Bun's default 300s response-header timeout.
      const init: RequestInit & { timeout: false } = {
        method: 'POST',
        headers,
        redirect: 'error',
        timeout: false,
        signal: deadline,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      }
      const response = await fetchImpl(ENDPOINT, init)
      if (!response.ok) {
        if (token && response.status === 401) options.tokens.invalidate(token)
        const errorCode = await classifyHttpError(response, deadline)
        const retry = Math.max(1, retryAfterSeconds(response.headers) ?? colabRetryAfterSeconds())
        if (response.status === 429) {
          onHttp429?.()
          throw new ColabThrottleError(errorCode, retry)
        }
        const rejected = [400, 401, 403, 404].includes(response.status)
        throw new ColabError(
          'colab_upstream_error',
          `Colab returned HTTP ${response.status}.`,
          rejected,
          errorCode,
          errorCode === 'RATE_LIMITED' ? retry : undefined,
        )
      }
      const body = await readBoundedText(response, MAX_RESPONSE_BYTES, deadline)
      const result = responseFor(body, response.headers.get('content-type')?.split(';', 1)[0]?.trim(), id)
      if ('error' in result) {
        const rejected = [-32600, -32601, -32602].includes(result.error.code) || creationRejected(result.error.data)
        const errorCode =
          errorFromPayload(result.error.data) ??
          classifyColabUpstreamError(null, result.error.message) ??
          ([-32600, -32601, -32602].includes(result.error.code) ? 'INVALID_ARGUMENT' : 'UPSTREAM_ERROR')
        throw new ColabError(
          'colab_upstream_error',
          'Colab rejected the MCP request.',
          rejected,
          errorCode,
          errorCode === 'RATE_LIMITED' ? colabRetryAfterSeconds(result.error.data) : undefined,
        )
      }
      return result.result
    } catch (error) {
      if (error instanceof ColabError) throw error
      if (deadline.aborted) {
        throw new ColabError(
          'colab_upstream_timeout',
          'Colab did not finish the request before the deadline.',
          false,
          deadline.reason?.name === 'TimeoutError' ? 'DEADLINE_EXCEEDED' : 'CANCELLED',
        )
      }
      throw new ColabError('colab_upstream_error', 'Could not read a valid response from Colab.')
    }
  }

  return {
    initialize: async (params: Record<string, unknown>, context: UpstreamContext) =>
      request('initialize', params, await metadataToken(), context),
    listTools: async (params: Record<string, unknown>, context: UpstreamContext) =>
      request('tools/list', params, await metadataToken(), context),
    getToken: options.tokens.getToken,
    callTool: async (
      name: string,
      args: Record<string, unknown>,
      token: string,
      context: UpstreamContext,
      timeoutMs = COLAB_TOOL_TIMEOUT_MS,
    ) => {
      const result = await request('tools/call', { name, arguments: args }, token, { ...context, timeoutMs })
      const parsed = CallToolResultSchema.safeParse(result)
      if (!parsed.success) throw new ColabError('colab_upstream_error', 'Colab returned an invalid tool result.')
      return parsed.data
    },
  }
}

export type UpstreamContext = { signal: AbortSignal; protocolVersion?: string; onHttp429?: () => void }
export type ColabUpstream = ReturnType<typeof createColabUpstream>
