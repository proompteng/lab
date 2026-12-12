import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import { resolveAutoOntologyBridgeConfig } from '../../src/auto-ontology-mcp/config'
import {
  createFleetReader,
  createFlinkReaders,
  createTemporalReader,
  FleetReadError,
  fleetToolDefinition,
  fleetToolName,
  flinkToolDefinition,
  flinkToolName,
  inspectWorkload,
  podLogCoverageToolDefinition,
  podLogCoverageToolName,
  readFleetEvidence,
  readFlinkEvidence,
  readPodLogCoverage,
  readTemporalEvidence,
  temporalToolDefinition,
  temporalToolName,
  workloadToolDefinition,
  workloadToolName,
} from '../../src/auto-ontology-mcp/fleet'
import { createObservabilityClient } from '../../src/auto-ontology-mcp/observability'
import {
  podSignalInventoryDefinition,
  podSignalInventoryName,
  readPodSignalInventory,
} from '../../src/auto-ontology-mcp/pod-signal-inventory'
import { createProjectedIdentityFetch } from '../../src/linear-mcp/bridge-auth'

const config = resolveAutoOntologyBridgeConfig()
const name = 'agents-auto-ontology-mcp-bridge'
const gateway = new Client({ name, version: '1.0.0' })
const fetchIdentity = createProjectedIdentityFetch({ tokenPath: config.tokenPath })
const transport = new StreamableHTTPClientTransport(config.gatewayUrl, {
  fetch: (input, init) => fetchIdentity(input, { ...init, redirect: 'error' }),
})
await gateway.connect(transport, { timeout: config.timeoutMs })

const bridge = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } })
const readFleet = createFleetReader()
const readTemporal = createTemporalReader()
const readFlink = createFlinkReaders(readFleet)
const readObservability = createObservabilityClient()
const localTools = new Map([
  [
    fleetToolName,
    {
      definition: fleetToolDefinition,
      call: (args: unknown, signal: AbortSignal) => readFleetEvidence(args, readFleet, signal),
    },
  ],
  [
    temporalToolName,
    {
      definition: temporalToolDefinition,
      call: (args: unknown, signal: AbortSignal) => readTemporalEvidence(args, readTemporal, signal),
    },
  ],
  [
    workloadToolName,
    {
      definition: workloadToolDefinition,
      call: (args: unknown, signal: AbortSignal) => inspectWorkload(args, readFleet, signal),
    },
  ],
  [
    podLogCoverageToolName,
    {
      definition: podLogCoverageToolDefinition,
      call: (args: unknown, signal: AbortSignal) => readPodLogCoverage(args, readFleet, signal),
    },
  ],
  [
    podSignalInventoryName,
    {
      definition: podSignalInventoryDefinition,
      call: (args: unknown, signal: AbortSignal) =>
        readPodSignalInventory(args, { kube: readFleet, telemetry: readObservability }, signal),
    },
  ],
  [
    flinkToolName,
    {
      definition: flinkToolDefinition,
      call: (args: unknown, signal: AbortSignal) => readFlinkEvidence(args, readFlink, signal),
    },
  ],
])
// The gateway advertises observability only after verifying the existing triage AgentRun identity.
const hasTriageAccess = (tools: { name: string }[]) => tools.some(({ name: toolName }) => toolName === 'query_metrics')
bridge.setRequestHandler(ListToolsRequestSchema, async (message, { signal }) => {
  const result = await gateway.listTools(message.params, { signal, timeout: config.timeoutMs })
  if (hasTriageAccess(result.tools))
    result.tools.push(...Array.from(localTools.values(), ({ definition }) => definition))
  return result
})
bridge.setRequestHandler(CallToolRequestSchema, async (message, { signal }) => {
  try {
    const local = localTools.get(message.params.name)
    if (local) {
      const { tools } = await gateway.listTools(undefined, { signal, timeout: config.timeoutMs })
      if (!hasTriageAccess(tools)) throw new FleetReadError('tool_not_exposed', 'Requested tool is not exposed.')
      const data = await local.call(message.params.arguments ?? {}, signal)
      const content = JSON.stringify(data)
      if (Buffer.byteLength(content) > 128 * 1024) {
        throw new FleetReadError('fleet_response_too_large', 'Narrow the selection to a namespace or lower page size.')
      }
      return { content: [{ type: 'text', text: content }], structuredContent: data }
    }
    return await gateway.callTool(message.params, CallToolResultSchema, {
      signal,
      timeout: config.timeoutMs,
      maxTotalTimeout: config.timeoutMs,
    })
  } catch (error) {
    if (error instanceof FleetReadError || error instanceof z.ZodError) {
      return {
        isError: true,
        content: [
          { type: 'text', text: error instanceof FleetReadError ? error.message : 'Tool arguments are not allowed.' },
        ],
        structuredContent: { error: error instanceof FleetReadError ? error.code : 'argument_denied' },
      }
    }
    if (!signal.aborted && error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Auto Ontology MCP gateway did not respond within ${config.timeoutMs}ms` }],
        structuredContent: { error: 'gateway_timeout' },
      }
    }
    return { isError: true, content: [{ type: 'text', text: 'Auto Ontology MCP gateway request failed' }] }
  }
})

const stop = async () => {
  await Promise.allSettled([gateway.close(), bridge.close()])
}
await bridge.connect(new StdioServerTransport())
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
