import { readFile } from 'node:fs/promises'

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'

export const connectMcpGateway = async ({
  name,
  tokenPath,
  url,
}: {
  name: 'agents_memory' | 'auto_ontology' | 'deployment'
  tokenPath: string
  url: URL
}) => {
  if (
    url.pathname !== '/mcp' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname.endsWith('.svc.cluster.local') || url.hostname.endsWith('.svc') || url.hostname === '127.0.0.1'))
    )
  )
    throw new Error('Expected a credential-free cluster-local or HTTPS MCP URL')
  const client = new Client({ name: `anypi-${name.replaceAll('_', '-')}`, version: '1.0.0' })
  const label =
    name === 'auto_ontology' ? 'Auto Ontology' : name === 'deployment' ? 'Deployment MCP' : 'AgentRun memory'
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: async (input, init) => {
      const token = (await readFile(tokenPath, 'utf8')).trim()
      if (!token || token.length > 16_384) throw new Error('Invalid projected MCP token')
      const headers = new Headers(init?.headers)
      headers.set('authorization', `Bearer ${token}`)
      return fetch(input, { ...init, headers, redirect: 'error' })
    },
  })
  try {
    await client.connect(transport, { timeout: 10_000 })
    const { tools: catalog } = await client.listTools(undefined, { timeout: 10_000 })
    const timeoutMs = name === 'agents_memory' ? 150_000 : name === 'deployment' ? 135_000 : 120_000
    const tools: ToolDefinition[] = catalog.map(({ name: toolName, description, inputSchema }) => ({
      name: `${name}_${toolName}`,
      label: `${label}: ${toolName}`,
      description: description ?? toolName,
      parameters: inputSchema as ToolDefinition['parameters'],
      execute: async (_id, args, signal) => {
        const result = (await client.callTool(
          { name: toolName, arguments: args as Record<string, unknown> },
          CallToolResultSchema,
          { signal, timeout: timeoutMs },
        )) as CallToolResult
        const content = result.content.filter((item) => item.type === 'text')
        if (result.isError) throw new Error(content.map((item) => item.text).join('\n') || 'MCP tool failed')
        return { content, details: result.structuredContent ?? null }
      },
    }))
    return { tools, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}
