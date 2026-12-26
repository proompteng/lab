import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { connectProjectedMcpBridge } from '../../src/server/projected-mcp-bridge'

try {
  const [endpoint, tokenPath] = process.argv.slice(2)
  if (!endpoint || !tokenPath) throw new Error('expected MCP endpoint and projected token path')
  const stop = await connectProjectedMcpBridge(new StdioServerTransport(), {
    name: 'agents-shell',
    gatewayUrl: new URL(endpoint),
    tokenPath,
    timeoutMs: 1_830_000,
  })
  process.stdin.once('end', () => void stop())
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
} catch {
  console.error('Could not connect to Agents Shell.')
  process.exitCode = 1
}
