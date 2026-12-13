import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'

export const RELAY_ID = 'spiffe://proompteng.ai/ns/relay/sa/relay'
export const RELAY_AUDIENCE = 'https://agents.k8s.proompteng.ai/mcp/relay'
const jwks = createRemoteJWKSet(new URL('https://oidc.proompteng.ai/keys'), { timeoutDuration: 3000 })
export const verifyRelayToken = async (
  token: string,
  keys: Parameters<typeof jwtVerify>[1] = jwks,
  audience = RELAY_AUDIENCE,
) => {
  if (!token || token.length > 16_384) throw new Error('invalid workload token')
  await jwtVerify(token, keys, {
    audience,
    subject: RELAY_ID,
    algorithms: ['ES256', 'RS256'],
    requiredClaims: ['sub', 'aud', 'exp'],
  })
}
const json = (status: number, error: string) => Response.json({ error }, { status })

const boundedRequest = async (request: Request) => {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new Error('JSON required')
  const reader = request.body?.getReader()
  if (!reader) throw new Error('request body required')
  const chunks: Uint8Array[] = []
  let bytes = 0
  const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  deadline.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      const item = await reader.read()
      deadline.throwIfAborted()
      if (item.done) break
      bytes += item.value.byteLength
      if (bytes > 65_536) throw new Error('request body too large')
      chunks.push(item.value)
    }
  } finally {
    deadline.removeEventListener('abort', cancel)
    await reader.cancel()
  }
  return new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: Buffer.concat(chunks),
    signal: request.signal,
  })
}

export const relayRequest = async (
  request: Request,
  options: {
    verify: (token: string) => Promise<void>
    title: string
    tools: Tool[]
    call: (name: string, input: Record<string, unknown>, invocation: unknown) => Promise<Record<string, unknown>>
  },
) => {
  const authorization = request.headers.get('authorization')
  if (!authorization?.startsWith('Bearer ')) return json(401, 'workload_identity_required')
  const token = authorization.slice(7)
  try {
    await options.verify(token)
  } catch {
    return json(401, 'invalid_workload_identity')
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  let bounded: Request
  try {
    bounded = await boundedRequest(request)
  } catch {
    return json(400, 'invalid_mcp_request')
  }
  const server = new Server({ name: 'agents-relay', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: options.tools }))
  server.setRequestHandler(CallToolRequestSchema, async (message) => {
    try {
      await options.verify(token)
      const result = await options.call(
        message.params.name,
        message.params.arguments ?? {},
        message.params._meta?.['io.proompteng.relay'],
      )
      await options.verify(token)
      const text = JSON.stringify(result)
      if (Buffer.byteLength(text) > 240_000) throw new Error('tool response exceeds its byte budget')
      return { content: [{ type: 'text', text: options.title }], structuredContent: result }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              error instanceof z.ZodError
                ? 'Invalid tool arguments or invocation context'
                : error instanceof Error
                  ? error.message
                  : 'Relay request failed',
          },
        ],
      }
    }
  })
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  try {
    await server.connect(transport)
    const response = await transport.handleRequest(bounded)
    response.headers.set('cache-control', 'no-store')
    return response
  } finally {
    await transport.close()
    await server.close()
  }
}
