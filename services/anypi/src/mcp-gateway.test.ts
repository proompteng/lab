import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, test } from 'vitest'

import { connectMcpGateway } from './mcp-gateway'

test('loads Pi memory tools and refreshes the token on a call', async () => {
  const name = 'agents_memory'
  const toolName = 'retrieve_memory'
  const directory = await mkdtemp(join(tmpdir(), 'anypi-memory-'))
  const tokenPath = join(directory, 'token')
  await writeFile(tokenPath, 'initial')
  let currentToken = 'initial'
  const gateway = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${currentToken}`) {
      response.writeHead(401).end()
      return
    }
    const server = new Server({ name: 'test-gateway', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: toolName, description: 'Check catalog readiness', inputSchema: { type: 'object' } }],
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      expect(params.name).toBe(toolName)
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
    const connection = await connectMcpGateway({
      name,
      tokenPath,
      url: new URL(`http://127.0.0.1:${address.port}/mcp`),
    })
    try {
      const [tool] = connection.tools
      expect(tool?.name).toBe(`${name}_${toolName}`)
      currentToken = 'rotated'
      await writeFile(tokenPath, 'rotated')
      expect(await tool!.execute('test-call', {}, undefined, undefined, {} as never)).toMatchObject({
        content: [{ type: 'text', text: '{"ready":true}' }],
        details: { ready: true },
      })
    } finally {
      await connection.close()
    }
  } finally {
    await new Promise<void>((resolve, reject) => gateway.close((error) => (error ? reject(error) : resolve())))
    await rm(directory, { recursive: true, force: true })
  }
})

test('connects to Deployment MCP gateway with deployment_ tool prefix', async () => {
  const name = 'deployment'
  const toolName = 'get_delivery_status'
  const directory = await mkdtemp(join(tmpdir(), 'anypi-deployment-'))
  const tokenPath = join(directory, 'token')
  await writeFile(tokenPath, 'deploy-token')
  const gateway = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer deploy-token') {
      response.writeHead(401).end()
      return
    }
    const server = new Server({ name: 'test-deployment-gateway', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: toolName, description: 'Read delivery status', inputSchema: { type: 'object' } }],
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      expect(params.name).toBe(toolName)
      return { content: [{ type: 'text', text: '{"verified":true}' }], structuredContent: { verified: true } }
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
    const connection = await connectMcpGateway({
      name,
      tokenPath,
      url: new URL(`http://127.0.0.1:${address.port}/mcp`),
    })
    try {
      const [tool] = connection.tools
      expect(tool?.name).toBe('deployment_get_delivery_status')
      expect(tool?.label).toBe('Deployment MCP: get_delivery_status')
      expect(await tool!.execute('test-call', {}, undefined, undefined, {} as never)).toMatchObject({
        content: [{ type: 'text', text: '{"verified":true}' }],
        details: { verified: true },
      })
    } finally {
      await connection.close()
    }
  } finally {
    await new Promise<void>((resolve, reject) => gateway.close((error) => (error ? reject(error) : resolve())))
    await rm(directory, { recursive: true, force: true })
  }
})
