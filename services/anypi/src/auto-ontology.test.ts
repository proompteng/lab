import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, test, vi } from 'vitest'

import * as ontology from './auto-ontology'
import { resolveConfig } from './config'
import { runPiAgent } from './pi-session'

test('a Pi model can call a discovered gateway tool after the workload token rotates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'anypi-ontology-'))
  const tokenPath = join(directory, 'token')
  await writeFile(tokenPath, 'initial')
  let currentToken = 'initial'
  let advertisedTools: string[] = []
  let toolResult: string | undefined
  const calledTools: string[] = []
  const gateway = createServer(async (request, response) => {
    if (request.url === '/v1/chat/completions') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
        tools: { function: { name: string } }[]
        messages: { role: string; content: string }[]
      }
      advertisedTools = payload.tools.map((tool) => tool.function.name)
      toolResult = payload.messages.find((message) => message.role === 'tool')?.content
      currentToken = 'rotated'
      await writeFile(tokenPath, currentToken)
      const delta = toolResult
        ? { role: 'assistant', content: 'Catalog is ready.' }
        : {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'readiness',
                type: 'function',
                function: { name: 'auto_ontology_check_readiness', arguments: '{}' },
              },
            ],
          }
      const event = (delta: unknown, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: 'reply', model: 'qwen38-flash-next-flamingo', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(event(delta, null) + event({}, toolResult ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
      return
    }
    if (request.headers.authorization !== `Bearer ${currentToken}`) {
      response.writeHead(401).end()
      return
    }
    const server = new Server({ name: 'test-gateway', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'check_readiness', description: 'Check catalog readiness', inputSchema: { type: 'object' } }],
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      calledTools.push(params.name)
      return { content: [{ type: 'text', text: '{"ready":true}' }], structuredContent: { ready: true } }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    try {
      await transport.handleRequest(request, response)
    } finally {
      await server.close()
    }
  })
  try {
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
    const address = gateway.address()
    if (!address || typeof address === 'string') throw new Error('Test gateway has no TCP address')
    const origin = `http://127.0.0.1:${address.port}`
    const connect = ontology.connectAutoOntology
    const mock = vi
      .spyOn(ontology, 'connectAutoOntology')
      .mockImplementation((path) => connect(path, new URL('/mcp', origin)))
    try {
      const config = resolveConfig({
        ANYPI_WORKSPACE: directory,
        ANYPI_WORKTREE: directory,
        ANYPI_BASE_URL: `${origin}/v1`,
        ANYPI_TOOLS: 'read',
        AGENTS_MCP_IDENTITY_TOKEN_PATH: tokenPath,
      })
      const result = await runPiAgent(config, 'Check Auto Ontology readiness.', async () => {})
      expect(advertisedTools.sort()).toEqual(['auto_ontology_check_readiness', 'read'])
      expect(calledTools).toEqual(['check_readiness'])
      expect(toolResult).toContain('"ready":true')
      expect(result.text).toContain('Catalog is ready.')
    } finally {
      mock.mockRestore()
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      gateway.close((error) => (error ? reject(error) : resolve()))
      gateway.closeAllConnections()
    })
    await rm(directory, { recursive: true, force: true })
  }
})
