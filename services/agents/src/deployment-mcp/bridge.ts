import { AsyncLocalStorage } from 'node:async_hooks'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { createProjectedIdentityFetch } from '../linear-mcp/bridge-auth'
import { DEPLOYMENT_TOOL_TIMEOUT_MS } from './config'

export const connectDeploymentBridge = async (
  stdio: Transport,
  config: { gatewayUrl: URL; tokenPath: string; timeoutMs?: number; fetch?: FetchLike },
) => {
  const info = { name: 'agents-deployment-mcp-bridge', version: '1.0.0' }
  const gateway = new Client(info)
  const authenticated = createProjectedIdentityFetch(config)
  const toolPostSignal = new AsyncLocalStorage<AbortSignal>()
  const timeoutMs = config.timeoutMs ?? DEPLOYMENT_TOOL_TIMEOUT_MS + 15_000
  const transport = new StreamableHTTPClientTransport(config.gatewayUrl, {
    fetch: (input, init) => {
      const request: RequestInit = { ...init, redirect: 'error' }
      const signal = toolPostSignal.getStore()
      if (signal) request.signal = request.signal ? AbortSignal.any([request.signal, signal]) : signal
      return authenticated(input, request)
    },
  })

  const bridge = new Server(info, { capabilities: { tools: {} } })
  bridge.setRequestHandler(ListToolsRequestSchema, (request) => gateway.listTools(request.params, { timeout: 15_000 }))
  bridge.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const post = new AbortController()
    try {
      return await toolPostSignal.run(post.signal, () =>
        gateway.callTool(request.params, CallToolResultSchema, {
          signal,
          timeout: timeoutMs,
        }),
      )
    } catch (error) {
      post.abort()
      throw error
    }
  })
  bridge.onclose = () => void gateway.close().catch(() => undefined)
  const stop = () => Promise.allSettled([bridge.close(), gateway.close()])
  try {
    await gateway.connect(transport, { timeout: 15_000 })
    await bridge.connect(stdio)
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}
