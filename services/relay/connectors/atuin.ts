import { readFile } from 'node:fs/promises'
import { historyAction, historyAudience, historyTarget, historyTools } from '../../agents/src/command-history/relay'
import type { ConnectorRegistration } from '../onboarding'

const { lab } = JSON.parse(
  await readFile(new URL('../../../argocd/applications/agents/relay-targets.json', import.meta.url), 'utf8'),
)

export default {
  connector: {
    type: 'mcp',
    id: 'atuin',
    transport: {
      type: 'http',
      endpoint: historyAudience,
      authentication: { type: 'spiffe_jwt', audience: historyAudience },
    },
    operations: historyTools.map((tool) => ({
      operation: {
        name: tool.name,
        description: tool.description,
        action: historyAction(tool.name),
        target: historyTarget,
        input_schema: tool.inputSchema,
        read_only: tool.annotations?.readOnlyHint === true,
      },
      tool: tool.name,
      relay_context: true,
    })),
  },
  policy: {
    kind: historyTarget.kind,
    nativeType: 'atuin_history',
    actions: [
      {
        id: 'atuin.commands.read',
        permission: 'read',
        grantRelation: 'reader',
        workspaceGrantRelation: 'reader_workspace',
      },
      {
        id: 'atuin.commands.contribute',
        permission: 'contribute',
        grantRelation: 'contributor',
        workspaceGrantRelation: 'contributor_workspace',
      },
    ],
  },
  targets: [{ workspaceId: lab.workspaceId, id: historyTarget.id, name: historyTarget.name }],
} satisfies ConnectorRegistration
