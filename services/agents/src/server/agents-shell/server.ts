import { randomUUID } from 'node:crypto'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

import type { AuthContext } from './auth'
import { agentInstructions, createGuideTools } from './tools/guide'
import type { AgentsShellConfig } from './config'
import { installEffectToolHandlers } from './mcp-adapter'
import type { AgentsShellRunner } from './runner'
import { createAgentsShellTools } from './tools'

export const createAgentsShellServer = (
  config: AgentsShellConfig,
  runner: AgentsShellRunner,
  auth: AuthContext,
  requestId: string = randomUUID(),
) => {
  const tools = createAgentsShellTools(config)
  const visible = tools.filter((tool) => tool.scopes.some((scope) => auth.scopes.has(scope)))
  const names = new Set(visible.map((tool) => tool.name))
  tools.push(...createGuideTools(config, names))
  const server = new McpServer(
    {
      name: config.name,
      version: config.version,
    },
    {
      instructions: agentInstructions(config, names),
      capabilities: {
        tools: {},
      },
    },
  )

  installEffectToolHandlers(server, tools, { config, runner, auth, requestId })

  return server
}
