import { asRecord } from '../primitives'

export const addAgyMcpServer = (
  entries: { path: string; content: string }[],
  name: string,
  server: Record<string, unknown>,
) => {
  const path = '/root/.gemini/config/mcp_config.json'
  const existing = entries.find((entry) => entry.path === path)
  const previous = asRecord(existing ? JSON.parse(existing.content) : {})
  if (!previous) throw new Error('Expected an object in AgentProvider Antigravity MCP config')
  const content = JSON.stringify({
    ...previous,
    mcpServers: { ...asRecord(previous.mcpServers), [name]: server },
  })
  if (existing) existing.content = content
  else entries.push({ path, content })
}
