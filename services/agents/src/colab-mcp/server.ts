import {
  CallToolRequestSchema,
  ErrorCode,
  InitializeRequestSchema,
  InitializeResultSchema,
  JSONRPCNotificationSchema,
  JSONRPCRequestSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js'

import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import {
  colabReapReasons,
  recordColabMcpToolCall,
  recordColabRuntimeReaped,
  renderAgentsPrometheusMetrics,
} from '../server/metrics'
import { McpRunIdentityError } from '../server/mcp-run-identity'
import type { ColabIdentity } from './identity'
import { COLAB_GATEWAY_NAME, COLAB_QUOTA_WAIT_TIMEOUT_MS, COLAB_TOOL_TIMEOUT_MS } from './config'
import {
  ColabError,
  type ColabErrorCode,
  colabRpcErrorCodes,
  colabToolErrorCodes,
  type ColabToolCallStatus,
} from './errors'
import { colabCaller, createColabRuntimePolicy, type ColabRateLimitOptions } from './policy'
import { COLAB_TOOLS, colabRetryAfterSeconds, colabToolErrorCode, toolPayload, type ColabUpstream } from './upstream'

export const COLAB_MAX_REQUEST_BYTES = 4 * 1024 * 1024

type AuditEvent = ColabIdentity & {
  tool: string
  status: ColabToolCallStatus
  errorCode: ColabErrorCode | 'NONE'
  durationMs: number
  upstream429s?: number
}

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
  })

const rpcError = (
  id: RequestId | null,
  code: number,
  message: string,
  data?: { code: string; errorCode?: ColabErrorCode; retryAfterSeconds?: number },
) =>
  json(
    { jsonrpc: '2.0', id, error: { code, message, data } },
    200,
    data?.retryAfterSeconds ? { 'retry-after': String(data.retryAfterSeconds) } : {},
  )

export const createColabGatewayHandler = (options: {
  verify: (token: string) => Promise<ColabIdentity>
  rememberOwner?: (identity: ColabIdentity) => void
  upstream: ColabUpstream
  credentialsReady: () => Promise<boolean>
  maxConcurrentRuntimes: number
  rateLimits?: ColabRateLimitOptions
  audit?: (event: AuditEvent) => void
}) => {
  const callTool = createColabRuntimePolicy(
    options.upstream,
    options.maxConcurrentRuntimes,
    options.rateLimits ? { rateLimits: options.rateLimits } : undefined,
  )
  // Seed only the fixed labels so Prometheus can measure the first occurrence of each failure.
  for (const reason of colabReapReasons) recordColabRuntimeReaped(reason, 0)
  recordColabMcpToolCall('tools/call', 'invalid_params', 'INVALID_ARGUMENT', 0)
  for (const tool of COLAB_TOOLS) {
    recordColabMcpToolCall(tool, 'ok', 'NONE', 0)
    for (const code of colabToolErrorCodes) recordColabMcpToolCall(tool, 'tool_error', code, 0)
    for (const code of colabRpcErrorCodes) recordColabMcpToolCall(tool, 'rpc_error', code, 0)
  }
  const authenticate = { 'www-authenticate': `Bearer realm="${COLAB_GATEWAY_NAME}"` }
  return async (request: Request) => {
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path === '/healthz') return json({ status: 'ok' })
    if (request.method === 'GET' && path === '/metrics') {
      return new Response(renderAgentsPrometheusMetrics(), {
        headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    if (request.method === 'GET' && path === '/readyz') {
      const credentialsReady = await options.credentialsReady()
      return json({ credentialsReady }, credentialsReady ? 200 : 503)
    }
    if (path !== '/mcp') return json({ error: 'not_found' }, 404)
    if (request.headers.has('origin')) return json({ error: 'origin_denied' }, 403)
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return json({ error: 'content_type_required' }, 415)
    }
    const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    if (!token) return json({ error: 'invalid_token' }, 401, authenticate)
    let identity: ColabIdentity
    try {
      identity = await options.verify(token)
    } catch (error) {
      if (error instanceof McpRunIdentityError) {
        return json({ error: error.code }, error.status, error.status === 401 ? authenticate : undefined)
      }
      return json({ error: 'identity_unavailable' }, 503)
    }

    let body: unknown
    const deadline = AbortSignal.timeout(15_000)
    try {
      body = JSON.parse(
        await readBoundedText(request, COLAB_MAX_REQUEST_BYTES, AbortSignal.any([request.signal, deadline])),
      )
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json({ error: 'request_too_large' }, 413)
      if (deadline.aborted) return json({ error: 'request_timeout' }, 408)
      return rpcError(null, ErrorCode.ParseError, 'Invalid JSON')
    }

    const notification = JSONRPCNotificationSchema.safeParse(body)
    if (notification.success) {
      // The hosted server is stateless. Don't relay cancellation that could interrupt another run's kernel.
      return new Response(null, { status: 202 })
    }
    const rpc = JSONRPCRequestSchema.safeParse(body)
    if (!rpc.success) return rpcError(null, ErrorCode.InvalidRequest, 'Expected one JSON-RPC request')

    const { id, method } = rpc.data
    const protocolVersion = request.headers.get('mcp-protocol-version') ?? undefined
    if (protocolVersion && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
      return json({ error: 'unsupported_protocol_version' }, 400)
    }
    let upstream429s = 0
    const context = {
      onHttp429: () => {
        upstream429s++
      },
      signal:
        method === 'tools/call'
          ? AbortSignal.any([request.signal, AbortSignal.timeout(COLAB_TOOL_TIMEOUT_MS + COLAB_QUOTA_WAIT_TIMEOUT_MS)])
          : request.signal,
      protocolVersion,
    }
    const reply = (result: unknown, headers?: Record<string, string>) =>
      json({ jsonrpc: '2.0', id, result }, 200, headers)
    if (method === 'ping') return reply({})
    if (method !== 'initialize' && method !== 'tools/list' && method !== 'tools/call') {
      return rpcError(id, ErrorCode.MethodNotFound, 'Method is not exposed by the Colab gateway')
    }

    let tool: string = method
    let status: ColabToolCallStatus = 'ok'
    let errorCode: AuditEvent['errorCode'] = 'NONE'
    const started = performance.now()
    try {
      if (method === 'initialize') {
        const input = InitializeRequestSchema.safeParse(rpc.data)
        if (!input.success) {
          status = 'invalid_params'
          errorCode = 'INVALID_ARGUMENT'
          return rpcError(id, ErrorCode.InvalidParams, 'Invalid initialize parameters')
        }
        const result = InitializeResultSchema.parse(
          await options.upstream.initialize(
            {
              protocolVersion: input.data.params.protocolVersion,
              capabilities: {},
              clientInfo: { name: COLAB_GATEWAY_NAME, version: '1.0.0' },
            },
            context,
          ),
        )
        return reply({ ...result, capabilities: { tools: {} } })
      }
      if (method === 'tools/list') {
        const input = ListToolsRequestSchema.safeParse(rpc.data)
        if (!input.success) {
          status = 'invalid_params'
          errorCode = 'INVALID_ARGUMENT'
          return rpcError(id, ErrorCode.InvalidParams, 'Invalid tools/list parameters')
        }
        const result = ListToolsResultSchema.parse(
          await options.upstream.listTools({ cursor: input.data.params?.cursor }, context),
        )
        return reply({ ...result, tools: result.tools.filter((entry) => COLAB_TOOLS.has(entry.name)) })
      }

      const input = CallToolRequestSchema.safeParse(rpc.data)
      if (!input.success || input.data.params.task || !COLAB_TOOLS.has(input.data.params.name)) {
        status = 'invalid_params'
        errorCode = 'INVALID_ARGUMENT'
        return rpcError(id, ErrorCode.InvalidParams, 'Tool or parameters are not exposed by the Colab gateway')
      }
      tool = input.data.params.name
      const caller = colabCaller(identity)
      if (caller) options.rememberOwner?.(identity)
      const result = await callTool(tool, input.data.params.arguments ?? {}, context, caller)
      if (result.isError) {
        status = 'tool_error'
        errorCode = colabToolErrorCode(result)
        if (errorCode === 'RATE_LIMITED') {
          const retryAfterSeconds = colabRetryAfterSeconds(toolPayload(result))
          return reply(
            { ...result, structuredContent: { ...result.structuredContent, errorCode, retryAfterSeconds } },
            { 'retry-after': String(retryAfterSeconds) },
          )
        }
      }
      return reply(result)
    } catch (error) {
      status = 'rpc_error'
      if (error instanceof ColabError) {
        errorCode = error.errorCode
        return rpcError(id, -32000, error.message, {
          code: error.code,
          errorCode: error.errorCode,
          retryAfterSeconds:
            error.retryAfterSeconds ?? (errorCode === 'RATE_LIMITED' ? colabRetryAfterSeconds() : undefined),
        })
      }
      errorCode = context.signal.aborted
        ? context.signal.reason?.name === 'TimeoutError'
          ? 'DEADLINE_EXCEEDED'
          : 'CANCELLED'
        : 'UPSTREAM_ERROR'
      return rpcError(id, -32000, 'Colab MCP request failed.', { code: 'colab_request_failed' })
    } finally {
      if (method === 'tools/call') recordColabMcpToolCall(tool, status, errorCode)
      options.audit?.({
        ...identity,
        tool,
        status,
        errorCode,
        durationMs: Math.round(performance.now() - started),
        ...(upstream429s ? { upstream429s } : {}),
      })
    }
  }
}
