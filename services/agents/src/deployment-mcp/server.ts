import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import { McpRunIdentityError, type McpRunLineage } from '../server/mcp-run-identity'
import { DEPLOYMENT_MAX_REQUEST_BYTES, DEPLOYMENT_MCP_GATEWAY } from './config'
import { DeliveryBackendError } from './k8s-delivery'
import { redactSensitiveText } from './redact'
import { DeploymentScopeError } from './scope'
import {
  DeploymentPolicyError,
  GetDeliveryReceiptArgsSchema,
  InspectKargoStageArgsSchema,
  InspectReleaseStatusArgsSchema,
  InspectScopedWorkloadArgsSchema,
  ListDeliveryReceiptsArgsSchema,
  RetryKargoPromotionArgsSchema,
  RunApplicationChecksArgsSchema,
  SyncArgoApplicationArgsSchema,
  type DeploymentCallContext,
  type DeploymentMcpService,
} from './service'

export const GATEWAY_NAME = DEPLOYMENT_MCP_GATEWAY

const json = (status: number, value: Record<string, unknown>, headers: Record<string, string> = {}) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } })

const toolError = (code: string, message: string, extra: Record<string, unknown> = {}): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: redactSensitiveText(message, 400) }],
  structuredContent: { error: code, ...extra },
})

const makeToolDef = (name: string, description: string, schema: z.ZodObject): Tool => ({
  name,
  description,
  inputSchema: ToolSchema.shape.inputSchema.parse(z.toJSONSchema(schema, { io: 'input', target: 'draft-07' })),
})

export const DEPLOYMENT_MCP_TOOLS: readonly Tool[] = [
  makeToolDef(
    'inspect_release_status',
    'Inspect scoped Argo CD desired revision, live diff digest, sync/health status, Kargo Stage/Freight/Promotion evidence, workload rollout digests, and explicit delivery lifecycle stages.',
    InspectReleaseStatusArgsSchema,
  ),
  makeToolDef(
    'inspect_scoped_workload',
    'Inspect a scoped Kubernetes workload owned by the authorized Argo CD Application, including controller owner UID chain, running image digests, bounded Events, and bounded sanitized container logs.',
    InspectScopedWorkloadArgsSchema,
  ),
  makeToolDef(
    'inspect_kargo_stage',
    'Inspect the authorized Kargo Stage, selected eligible Freight, OCI build receipts, recent Promotions, and safe retry eligibility for a scoped Kargo-managed application.',
    InspectKargoStageArgsSchema,
  ),
  makeToolDef(
    'sync_argo_application',
    'Execute an authorized, narrow Argo CD sync for a reviewed, merged, exact eligible revision after server-side revalidation of intent, caller, CI gates, live diff, and selected Kargo Freight. Preserves manual sync policies and forbids destructive pruning.',
    SyncArgoApplicationArgsSchema,
  ),
  makeToolDef(
    'retry_kargo_promotion',
    'Safely retry an authorized failed Kargo Promotion using only the Stage selected Freight and PromotionTemplate steps after server-side revalidation of CI, Freight eligibility, and concurrent promotions.',
    RetryKargoPromotionArgsSchema,
  ),
  makeToolDef(
    'run_application_checks',
    'Run approved application-specific bounded internal readiness and functional checks (no arbitrary URLs or shell) and persist verified runtime acceptance evidence onto a durable delivery receipt.',
    RunApplicationChecksArgsSchema,
  ),
  makeToolDef(
    'get_delivery_receipt',
    'Read one durable deployment receipt belonging to the calling AgentRun, including source commit, CI evidence, Freight/image digests, Argo revision, workload health, acceptance checks, lifecycle stages, and blockers.',
    GetDeliveryReceiptArgsSchema,
  ),
  makeToolDef(
    'list_delivery_receipts',
    'List durable deployment receipts recorded for the calling AgentRun, optionally filtered to one scoped application.',
    ListDeliveryReceiptsArgsSchema,
  ),
]

export const createDeploymentGatewayHandler = (options: {
  verify: (token: string) => Promise<McpRunLineage>
  service: DeploymentMcpService
  checkReady?: (signal: AbortSignal) => Promise<void>
  maxRequestBytes?: number
  audit?: (event: Record<string, unknown>) => void
}) => {
  const maxRequestBytes = options.maxRequestBytes ?? DEPLOYMENT_MAX_REQUEST_BYTES

  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path === '/healthz') return json(200, { status: 'ok' })
    if (request.method === 'GET' && path === '/readyz') {
      try {
        await options.checkReady?.(request.signal)
        return json(200, { status: 'ok' })
      } catch {
        return json(503, { status: 'degraded' })
      }
    }
    if (path !== '/mcp') return json(404, { error: 'not_found' })
    if (request.headers.has('origin')) return json(403, { error: 'origin_denied' })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return json(415, { error: 'content_type_required' })
    }

    const authenticate = { 'www-authenticate': `Bearer realm="${GATEWAY_NAME}"` }
    const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    if (!token) return json(401, { error: 'invalid_token' }, authenticate)

    let identity: McpRunLineage
    try {
      identity = await options.verify(token)
    } catch (error) {
      if (error instanceof McpRunIdentityError) {
        return json(error.status, { error: error.code }, error.status === 401 ? authenticate : {})
      }
      return json(503, { error: 'identity_unavailable' })
    }

    let parsedBody: unknown
    const bodyDeadline = AbortSignal.timeout(5_000)
    try {
      parsedBody = JSON.parse(
        await readBoundedText(request, maxRequestBytes, AbortSignal.any([bodyDeadline, request.signal])),
      )
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json(413, { error: 'request_too_large' })
      if (bodyDeadline.aborted) return json(408, { error: 'request_timeout' })
      return json(400, { error: 'invalid_json' })
    }

    const server = new Server({ name: GATEWAY_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...DEPLOYMENT_MCP_TOOLS],
    }))
    server.setRequestHandler(CallToolRequestSchema, async (message, { signal }) => {
      const name = message.params.name
      const args = message.params.arguments ?? {}
      const started = performance.now()
      const context: DeploymentCallContext = {
        identity,
        revalidateIdentity: () => options.verify(token),
        signal: AbortSignal.any([request.signal, signal]),
      }

      const dispatch = async (): Promise<Record<string, unknown>> => {
        switch (name) {
          case 'inspect_release_status':
            return options.service.inspectReleaseStatus(args, context)
          case 'inspect_scoped_workload':
            return options.service.inspectScopedWorkload(args, context)
          case 'inspect_kargo_stage':
            return options.service.inspectKargoStage(args, context)
          case 'sync_argo_application':
            return options.service.syncArgoApplication(args, context)
          case 'retry_kargo_promotion':
            return options.service.retryKargoPromotion(args, context)
          case 'run_application_checks':
            return options.service.runApplicationChecks(args, context)
          case 'get_delivery_receipt':
            return options.service.getDeliveryReceipt(args, context)
          case 'list_delivery_receipts':
            return options.service.listDeliveryReceipts(args, context)
          default:
            throw new DeploymentPolicyError('tool_not_exposed', 'Requested tool is not exposed')
        }
      }

      try {
        const result = await dispatch()
        options.audit?.({
          event: 'deployment_mcp_call',
          tool: name,
          outcome: 'success',
          agentRun: identity.agentRun,
          agentRunUid: identity.agentRunUid,
          namespace: identity.namespace,
          provider: identity.providerName,
          durationMs: Math.round(performance.now() - started),
        })
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        }
      } catch (error) {
        const durationMs = Math.round(performance.now() - started)
        if (error instanceof z.ZodError) {
          options.audit?.({
            event: 'deployment_mcp_call',
            tool: name,
            outcome: 'denied',
            code: 'argument_denied',
            durationMs,
          })
          return toolError('argument_denied', 'Tool arguments failed strict schema validation')
        }
        if (error instanceof McpRunIdentityError) {
          options.audit?.({ event: 'deployment_mcp_call', tool: name, outcome: 'denied', code: error.code, durationMs })
          return toolError(error.code, 'Caller AgentRun identity is no longer valid')
        }
        if (error instanceof DeploymentScopeError) {
          options.audit?.({ event: 'deployment_mcp_call', tool: name, outcome: 'denied', code: error.code, durationMs })
          return toolError(error.code, error.message)
        }
        if (error instanceof DeploymentPolicyError) {
          options.audit?.({
            event: 'deployment_mcp_call',
            tool: name,
            outcome: 'denied',
            code: error.code,
            receiptId: error.receiptId ?? null,
            durationMs,
          })
          return toolError(error.code, error.message, {
            ...(error.blockers.length > 0 ? { blockers: error.blockers } : {}),
            ...(error.receiptId ? { receiptId: error.receiptId } : {}),
          })
        }
        if (error instanceof DeliveryBackendError) {
          options.audit?.({ event: 'deployment_mcp_call', tool: name, outcome: 'error', code: error.code, durationMs })
          return toolError(error.code, error.message)
        }
        options.audit?.({
          event: 'deployment_mcp_call',
          tool: name,
          outcome: 'error',
          code: 'request_failed',
          durationMs,
        })
        return toolError('request_failed', 'Deployment MCP request failed')
      }
    })

    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    try {
      await server.connect(transport)
      const response = await transport.handleRequest(request, { parsedBody })
      response.headers.set('cache-control', 'no-store')
      response.headers.set('x-content-type-options', 'nosniff')
      return response
    } finally {
      await server.close()
    }
  }
}
