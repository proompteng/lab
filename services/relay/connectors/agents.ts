import { readFile } from 'node:fs/promises'
import {
  targetSchema,
  relayRunToolDefinitions,
  relayRunTools,
  isRelayRunTool,
} from '../../agents/src/server/relay/contract'
import type { ConnectorRegistration } from '../onboarding'

const profile = JSON.parse(
  await readFile(new URL('../../../argocd/applications/agents/relay-targets.json', import.meta.url), 'utf8'),
)
const target = targetSchema.parse(profile.lab)

const RESULT_RECOVERY_POLICY = {
  retention_seconds: 900,
  max_result_bytes: 262_144,
} as const

const RESULT_RECOVERY_OPERATIONS = new Set(['start_run', 'get_run', 'get_result'])

export default {
  connector: {
    type: 'mcp',
    id: 'agents',
    transport: {
      type: 'http',
      endpoint: 'https://agents.k8s.proompteng.ai/mcp/relay/lab',
      authentication: { type: 'spiffe_jwt', audience: 'https://agents.k8s.proompteng.ai/mcp/relay' },
    },
    operations: relayRunToolDefinitions().map((tool) => {
      if (!isRelayRunTool(tool.name)) throw new Error('Unregistered AgentRun tool')
      return {
        operation: {
          name: tool.name,
          description: tool.description,
          action: relayRunTools[tool.name].action,
          target: { name: target.name, kind: 'agents.target', id: target.id },
          input_schema: tool.inputSchema,
          read_only: tool.annotations.readOnlyHint,
          ...(RESULT_RECOVERY_OPERATIONS.has(tool.name) ? { result_recovery: RESULT_RECOVERY_POLICY } : {}),
        },
        tool: tool.name,
        relay_context: true,
        ...(tool.name === 'start_run' ? { reconcile: { kind: 'agents_start_run', tool: 'get_run' } } : {}),
      }
    }),
  },
  policy: {
    kind: 'agents.target',
    nativeType: 'agents_target',
    actions: [
      {
        id: 'agents.runs.read',
        permission: 'read',
        grantRelation: 'reader',
        workspaceGrantRelation: 'reader_workspace',
      },
      {
        id: 'agents.runs.logs',
        permission: 'read_logs',
        grantRelation: 'log_reader',
        workspaceGrantRelation: 'log_reader_workspace',
      },
      {
        id: 'agents.runs.start',
        permission: 'start',
        grantRelation: 'starter',
        workspaceGrantRelation: 'starter_workspace',
      },
      {
        id: 'agents.runs.cancel',
        permission: 'cancel',
        grantRelation: 'canceller',
        workspaceGrantRelation: 'canceller_workspace',
      },
    ],
  },
  targets: [{ workspaceId: target.workspaceId, id: target.id, name: target.name }],
} satisfies ConnectorRegistration
