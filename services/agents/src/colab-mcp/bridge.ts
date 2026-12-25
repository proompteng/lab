import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

import { connectProjectedMcpBridge } from '../server/projected-mcp-bridge'
import { COLAB_QUOTA_WAIT_TIMEOUT_MS, COLAB_TOOL_TIMEOUT_MS } from './config'

export const connectColabBridge = (
  stdio: Transport,
  config: { gatewayUrl: URL; tokenPath: string; fetch?: FetchLike },
) =>
  connectProjectedMcpBridge(stdio, {
    ...config,
    name: 'agents-colab-mcp-bridge',
    timeoutMs: COLAB_TOOL_TIMEOUT_MS + COLAB_QUOTA_WAIT_TIMEOUT_MS + 30_000,
  })
