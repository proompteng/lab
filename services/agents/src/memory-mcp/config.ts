export const MEMORY_MCP_AUDIENCE = 'agents.proompteng.ai/memory-mcp'
export const MEMORY_MCP_MOUNT_PATH = '/var/run/secrets/agents-memory-mcp'
export const MEMORY_MCP_TOKEN_PATH = `${MEMORY_MCP_MOUNT_PATH}/token`
export const MEMORY_MCP_GATEWAY = 'agents-memory-mcp-gateway'
export const MEMORY_MCP_SERVER = 'agents_memory'
export const MEMORY_MCP_BRIDGE = '/usr/local/bin/agents-memory-mcp-bridge'

export const memoryMcpUrl = (value: string) => {
  const url = new URL(value)
  if (
    url.pathname !== '/mcp' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname.endsWith('.svc.cluster.local') || url.hostname.endsWith('.svc') || url.hostname === '127.0.0.1'))
    )
  )
    throw new Error('Memory MCP requires a credential-free HTTPS or cluster-local /mcp URL')
  return url
}
