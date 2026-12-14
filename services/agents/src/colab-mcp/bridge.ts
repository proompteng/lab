import { AsyncLocalStorage } from 'node:async_hooks'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { createProjectedIdentityFetch } from '../linear-mcp/bridge-auth'
import { COLAB_QUOTA_WAIT_TIMEOUT_MS, COLAB_TOOL_TIMEOUT_MS } from './config'

export const connectColabBridge = async (
  stdio: Transport,
  config: { gatewayUrl: URL; tokenPath: string; fetch?: FetchLike },
) => {
  const info = { name: 'agents-colab-mcp-bridge', version: '1.0.0' }
  const gateway = new Client(info)
  const authenticated = createProjectedIdentityFetch(config)
  // The SDK rejects a cancelled or timed-out call but only aborts HTTP requests when the whole transport closes.
  const toolPostSignal = new AsyncLocalStorage<AbortSignal>()
  const transport = new StreamableHTTPClientTransport(config.gatewayUrl, {
    fetch: (input, init) => {
      const request: RequestInit & { timeout: false } = { ...init, redirect: 'error', timeout: false }
      const signal = toolPostSignal.getStore()
      if (signal) request.signal = request.signal ? AbortSignal.any([request.signal, signal]) : signal
      return authenticated(input, request)
    },
  })
  const bridge = new Server(info, { capabilities: { tools: {} } })
  bridge.setRequestHandler(ListToolsRequestSchema, (request) => gateway.listTools(request.params, { timeout: 25_000 }))
  bridge.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const post = new AbortController()
    try {
      return await toolPostSignal.run(post.signal, () =>
        gateway.callTool(request.params, CallToolResultSchema, {
          signal,
          timeout: COLAB_TOOL_TIMEOUT_MS + COLAB_QUOTA_WAIT_TIMEOUT_MS + 30_000,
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
    await gateway.connect(transport, { timeout: 25_000 })
    await bridge.connect(stdio)
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}
