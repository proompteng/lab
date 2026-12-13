import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import { digest } from '@proompteng/agent-contracts/src/command-history'
import { sample } from '../command-history/model'
import type { CommandHistory } from '../command-history/store'
import { commandTools } from '../command-history/tools'
import { McpRunIdentityError, type MemoryMcpRunIdentity } from '../server/mcp-run-identity'
import { MEMORY_MCP_GATEWAY } from './config'
import type { ResearchExperimentUpsert } from './research-experiments'
import { createMemoryMcpTools, MemoryToolError, type MemoryStore } from './tools'

const providerLabel = (provider: string) => {
  if (provider === 'anypi') return 'agentrun-anypi' as const
  if (provider === 'google' || provider === 'agy-ultra') return 'agentrun-google' as const
  if (['codex', 'codex-smoke', 'agents-primitives-codex'].includes(provider)) return 'agentrun-codex' as const
  return 'agentrun' as const
}

export const maxMemoryMcpRequestBytes = 32 * 1024

const json = (status: number, value: object, headers: Record<string, string> = {}) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } })

const toolError = (code: string, message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
  structuredContent: { error: code },
})

export const createMemoryMcpHandler = (options: {
  verify: (token: string) => Promise<MemoryMcpRunIdentity>
  store: MemoryStore
  history?: CommandHistory
  upsertExperiment?: ResearchExperimentUpsert
}) => {
  const history = options.history
  const tools = [...createMemoryMcpTools(options.upsertExperiment), ...(history ? commandTools(history.read) : [])]
  return async (request: Request) => {
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path === '/healthz') return json(200, { status: 'ok' })
    if (path !== '/mcp' && !(history && path === '/command-events')) return json(404, { error: 'not_found' })
    if (request.headers.has('origin')) return json(403, { error: 'origin_denied' })

    const authenticate = { 'www-authenticate': `Bearer realm="${MEMORY_MCP_GATEWAY}"` }
    const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    if (!token) return json(401, { error: 'invalid_token' }, authenticate)
    let identity: MemoryMcpRunIdentity
    try {
      identity = await options.verify(token)
    } catch (error) {
      if (error instanceof McpRunIdentityError) {
        return json(error.status, { error: error.code }, error.status === 401 ? authenticate : {})
      }
      return json(503, { error: 'identity_unavailable' })
    }

    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return json(415, { error: 'content_type_required' })
    }
    const bodyDeadline = AbortSignal.timeout(5_000)
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(
        await readBoundedText(request, maxMemoryMcpRequestBytes, AbortSignal.any([bodyDeadline, request.signal])),
      )
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json(413, { error: 'request_too_large' })
      if (bodyDeadline.aborted) return json(408, { error: 'request_timeout' })
      return json(400, { error: 'invalid_json' })
    }
    if (history && path === '/command-events') {
      if (identity.memoryReadOnly) return json(403, { error: 'read_only' })
      const result = z.strictObject({ items: z.array(sample).min(1).max(32) }).safeParse(parsedBody)
      if (!result.success) return json(400, { error: 'invalid_examples' })
      const session = digest('agentrun', identity.namespace, identity.agentRunUid)
      const source = providerLabel(identity.providerName)
      const rows = result.data.items.map((item) => ({
        ...item,
        session,
        source,
        id: digest(session, item.id),
      }))
      try {
        return json(200, { added: await history.add(rows) })
      } catch {
        return json(503, { error: 'history_unavailable' })
      }
    }
    // One request per HTTP call keeps authorization and resource use tied to the caller for every tool.
    if (Array.isArray(parsedBody)) return json(400, { error: 'batch_not_supported' })

    const server = new Server({ name: MEMORY_MCP_GATEWAY, version: '1.0.0' }, { capabilities: { tools: {} } })
    const available = identity.memoryReadOnly
      ? tools.filter(({ definition }) => definition.annotations?.readOnlyHint === true)
      : tools
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: available.map(({ definition }) => definition),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (message, { signal }) => {
      const tool = available.find(({ definition }) => definition.name === message.params.name)
      if (!tool) return toolError('tool_not_exposed', 'Requested tool is not exposed.')
      try {
        const result = await tool.call(message.params.arguments ?? {}, {
          store: options.store,
          identity,
          signal: AbortSignal.any([request.signal, signal]),
        })
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
      } catch (error) {
        if (error instanceof MemoryToolError) return toolError(error.code, error.message)
        if (error instanceof z.ZodError) return toolError('argument_denied', 'Tool arguments are not allowed.')
        // Neither database errors nor embedding responses are safe to send back to a Pod.
        return toolError('memory_unavailable', 'Memory operation failed. Check the note IDs or retry the same save.')
      }
    })

    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    try {
      await server.connect(transport)
      const response = await transport.handleRequest(request, { parsedBody })
      response.headers.set('cache-control', 'no-store')
      return response
    } finally {
      await server.close()
    }
  }
}
