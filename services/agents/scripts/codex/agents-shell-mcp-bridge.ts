import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { connectProjectedMcpBridge } from '../../src/server/projected-mcp-bridge'

try {
  const stop = await connectProjectedMcpBridge(new StdioServerTransport(), {
    name: 'agents-shell',
    gatewayUrl: new URL('http://agents-shell.agents.svc.cluster.local/mcp/openresearch'),
    tokenPath: '/var/run/secrets/agents-shell/token',
    timeoutMs: 1_830_000,
  })
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
} catch {
  console.error('Could not connect to Agents Shell.')
  process.exitCode = 1
}
