import { readFile } from 'node:fs/promises'

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'

const gateway = new URL('http://agents-auto-ontology-mcp-gateway.agents.svc.cluster.local:8080/mcp')

export const connectAutoOntology = async (tokenPath: string, url = gateway) => {
  const client = new Client({ name: 'anypi-auto-ontology', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: async (input, init) => {
      const token = (await readFile(tokenPath, 'utf8')).trim()
      const headers = new Headers(init?.headers)
      headers.set('authorization', `Bearer ${token}`)
      return fetch(input, { ...init, headers, redirect: 'error' })
    },
  })
  try {
    await client.connect(transport, { timeout: 10_000 })
    const { tools: catalog } = await client.listTools(undefined, { timeout: 10_000 })
    const tools: ToolDefinition[] = catalog.map(({ name, description, inputSchema }) => ({
      name: `auto_ontology_${name}`,
      label: `Auto Ontology: ${name}`,
      description: description ?? name,
      parameters: inputSchema as ToolDefinition['parameters'],
      execute: async (_id, args, signal) => {
        const result = (await client.callTool(
          { name, arguments: args as Record<string, unknown> },
          CallToolResultSchema,
          { signal, timeout: 120_000 },
        )) as CallToolResult
        const content = result.content.filter((item) => item.type === 'text')
        if (result.isError) throw new Error(content.map((item) => item.text).join('\n') || 'Auto Ontology tool failed')
        return { content, details: result.structuredContent ?? null }
      },
    }))
    return { tools, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}
