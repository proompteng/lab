import { Effect, Schema } from 'effect'

import { getAgentRunMcpToolDefinitions, invokeAgentRunMcpTool } from '../../mcp'
import { READ_SCOPES, ADMIN_SCOPES, openReadOnlyAnnotations, writeAnnotations } from '../constants'
import { agentsShellErrorFromUnknown } from '../errors'
import type { EffectTool } from '../mcp-adapter'

const toolAccess = new Map([
  ['get_agent_run', READ_SCOPES],
  ['get_agent_run_logs', READ_SCOPES],
  ['inspect_agent_run', READ_SCOPES],
  ['create_agent_run', ADMIN_SCOPES],
  ['cancel_agent_run', ADMIN_SCOPES],
  ['steer_agent_run', ADMIN_SCOPES],
])

export const createAgentRunTools = (): EffectTool[] =>
  getAgentRunMcpToolDefinitions()
    .filter((tool) => toolAccess.has(tool.name))
    .map((tool) => {
      const scopes = toolAccess.get(tool.name)!
      const readOnly = scopes === READ_SCOPES
      return {
        name: tool.name,
        title: tool.name.replaceAll('_', ' '),
        description: tool.description,
        inputSchema: Schema.Record(Schema.String, Schema.Unknown),
        inputJsonSchema: tool.inputSchema,
        auditResult: false,
        ...(tool.name === 'steer_agent_run' ? { auditArguments: false } : {}),
        annotations: readOnly
          ? openReadOnlyAnnotations
          : {
              ...writeAnnotations,
              destructiveHint: tool.name === 'cancel_agent_run' || tool.name === 'steer_agent_run',
              idempotentHint: tool.name !== 'steer_agent_run',
              openWorldHint: true,
            },
        scopes,
        handler: (args: Record<string, unknown>, { config, auth }) =>
          Effect.tryPromise({
            try: () =>
              invokeAgentRunMcpTool(tool.name, args, config.resource, {
                sender: auth.username ?? auth.subject,
                namespaces: config.allowedK8sNamespaces,
              }),
            catch: agentsShellErrorFromUnknown,
          }),
      }
    })
