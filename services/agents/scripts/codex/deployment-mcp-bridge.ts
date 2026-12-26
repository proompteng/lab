import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { connectDeploymentBridge } from '../../src/deployment-mcp/bridge'
import { resolveDeploymentBridgeConfig } from '../../src/deployment-mcp/config'

try {
  const stop = await connectDeploymentBridge(new StdioServerTransport(), resolveDeploymentBridgeConfig())
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
} catch {
  console.error('Could not connect the Deployment MCP bridge to its gateway.')
  process.exitCode = 1
}
