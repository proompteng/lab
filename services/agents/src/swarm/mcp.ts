import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import type { createSwarmOperations } from './operations'
import type { Swarm } from './resources'
import { boardRead, parseInput, postInput, SwarmError, swarmAction, waitInput } from './schema'
import type { Actor } from './state'

const actionProperties = Object.assign(
  {},
  ...swarmAction.options.map((option) => z.toJSONSchema(option, { io: 'input' }).properties),
  {
    action: { type: 'string', enum: swarmAction.options.map((option) => option.shape.action.value) },
  },
)

export const swarmTools = [
  {
    name: 'swarm',
    description:
      'Show the roster or model catalog, set the title, delegate slices, switch an idle model, or kill a member.',
    inputSchema: { type: 'object', properties: actionProperties, required: ['action'], additionalProperties: false },
  },
  {
    name: 'post_message',
    description:
      'Post on the shared board. @name and @all address members. Use kind=handoff when your assignment is done.',
    inputSchema: z.toJSONSchema(postInput, { io: 'input' }),
  },
  {
    name: 'read_board',
    description: 'Read recent messages, the next page after since, exact seqs, or the compact roster with status=true.',
    inputSchema: z.toJSONSchema(boardRead, { io: 'input' }),
  },
  {
    name: 'swarm_wait',
    description:
      'Park until addressed, then receive every new post after since. Pass the highest sequence you have read.',
    inputSchema: z.toJSONSchema(waitInput, { io: 'input' }),
  },
]

export const serveSwarmMcp = async (
  request: Request,
  body: unknown,
  operations: ReturnType<typeof createSwarmOperations>,
  swarm: Swarm,
  actor: Actor,
) => {
  const server = new Server({ name: 'agents-swarm', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: swarmTools }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const args = params.arguments ?? {}
    try {
      let result: Record<string, unknown>
      switch (params.name) {
        case 'swarm':
          result = await operations.action(swarm, actor, parseInput(swarmAction, args))
          break
        case 'post_message':
          result = await operations.post(swarm, actor, parseInput(postInput, args))
          break
        case 'read_board':
          result = await operations.read(swarm, actor, parseInput(boardRead, args))
          break
        case 'swarm_wait':
          result = await operations.wait(
            swarm,
            actor,
            parseInput(waitInput, args),
            AbortSignal.any([request.signal, signal]),
          )
          break
        default:
          throw new SwarmError(404, 'Swarm tool not found')
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    } catch (error) {
      const text = error instanceof SwarmError ? error.message : 'Swarm operation unavailable'
      return {
        isError: true,
        content: [{ type: 'text', text }],
        structuredContent: { error: text, status: error instanceof SwarmError ? error.status : 503 },
      }
    }
  })
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request, { parsedBody: body })
  } finally {
    await server.close()
  }
}
