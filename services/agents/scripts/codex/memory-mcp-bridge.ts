import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { createProjectedIdentityFetch } from '../../src/linear-mcp/bridge-auth'
import { MEMORY_MCP_GATEWAY, MEMORY_MCP_TOKEN_PATH, memoryMcpUrl } from '../../src/memory-mcp/config'

const url = memoryMcpUrl(
  process.env.AGENTS_MEMORY_MCP_URL ?? `http://${MEMORY_MCP_GATEWAY}.agents.svc.cluster.local:8080/mcp`,
)
const name = 'agents-memory-mcp-bridge'
const gateway = new Client({ name, version: '1.0.0' })
const fetchIdentity = createProjectedIdentityFetch({
  tokenPath: process.env.AGENTS_MEMORY_MCP_TOKEN_PATH ?? MEMORY_MCP_TOKEN_PATH,
})
await gateway.connect(
  new StreamableHTTPClientTransport(url, {
    fetch: (input, init) => fetchIdentity(input, { ...init, redirect: 'error' }),
  }),
  { timeout: 10_000 },
)

const bridge = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } })
bridge.setRequestHandler(ListToolsRequestSchema, (_message, { signal }) =>
  gateway.listTools(undefined, { signal, timeout: 10_000 }),
)
bridge.setRequestHandler(CallToolRequestSchema, async (message, { signal }) => {
  try {
    return await gateway.callTool(message.params, CallToolResultSchema, { signal, timeout: 150_000 })
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Memory MCP gateway request failed.' }] }
  }
})

await bridge.connect(new StdioServerTransport())
const stop = () => void Promise.allSettled([gateway.close(), bridge.close()])
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
