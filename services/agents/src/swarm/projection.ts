import { projectAgySwarmModelOverride } from '../agy-model'
import { addAgyMcpServer } from '../server/agents-controller/provider-mcp'
import { asRecord } from '../server/primitives'
import { SWARM_BRIDGE_PATH, SWARM_WORKSPACE_PATH, type SwarmRunConfig } from './schema'
import { swarmRunnerScript } from './runner-script'

export const SWARM_BRIDGE_ENV = [
  'AGENTS_SWARM_URL',
  'AGENTS_SWARM_NAME',
  'AGENTS_SWARM_UID',
  'AGENTS_SWARM_TOKEN_PATH',
  'AGENTS_SWARM_WORKSPACE_UID',
  'AGENTS_SWARM_ATTEMPT',
  'AGENTS_SWARM_OPERATION_ID',
  'AGENT_RUN_NAME',
  'AGENT_RUN_UID',
  'AGENT_RUN_NAMESPACE',
]

export const swarmDurableEnvVars = (input: {
  workspaceUid: string
  attemptGeneration: number
  logicalOperationId: string
}) => [
  { name: 'AGENTS_SWARM_WORKSPACE_UID', value: input.workspaceUid },
  { name: 'AGENTS_SWARM_ATTEMPT', value: String(input.attemptGeneration) },
  { name: 'AGENTS_SWARM_OPERATION_ID', value: input.logicalOperationId },
]
const command = { command: 'bun', args: [SWARM_BRIDGE_PATH] }

export const projectSwarmAdapter = (
  provider: Record<string, unknown>,
  adapterType: 'codex-app-server' | 'agy-cli' | 'exec',
  swarm: SwarmRunConfig,
) => {
  if (adapterType === 'exec') return provider
  const adapter = asRecord(provider.adapter) ?? {}
  const key = adapterType === 'agy-cli' ? 'agy' : 'codex'
  const base = asRecord(adapter[key]) ?? {}
  const modelBase = key === 'agy' ? projectAgySwarmModelOverride(base, swarm.model) : base
  const next = {
    ...modelBase,
    cwd: SWARM_WORKSPACE_PATH,
    prompt: undefined,
    threadId: swarm.sessionId,
    ...(key !== 'agy' && swarm.model ? { model: swarm.model } : {}),
  }
  const threadConfig = asRecord(base.threadConfig) ?? {}
  return {
    ...provider,
    adapter: {
      ...adapter,
      [key]:
        key === 'codex'
          ? {
              ...next,
              persistExtendedHistory: true,
              threadConfig: {
                ...threadConfig,
                mcp_servers: {
                  ...asRecord(threadConfig.mcp_servers),
                  swarm: { ...command, env_vars: SWARM_BRIDGE_ENV, startup_timeout_sec: 30, tool_timeout_sec: 86400 },
                },
              },
            }
          : next,
    },
  }
}

export const addSwarmRunnerFiles = (
  entries: { path: string; content: string }[],
  adapterType: 'codex-app-server' | 'agy-cli' | 'exec',
) => {
  if (entries.some(({ path }) => path === SWARM_BRIDGE_PATH)) throw new Error('Swarm MCP bridge path is reserved')
  entries.push({ path: SWARM_BRIDGE_PATH, content: swarmRunnerScript })
  if (adapterType === 'agy-cli') addAgyMcpServer(entries, 'swarm', { ...command, timeoutSeconds: 86400 })
}
