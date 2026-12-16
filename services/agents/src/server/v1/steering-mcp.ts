import { z } from 'zod'

import {
  steeringInputSchema,
  steeringNamespaceSchema,
  steeringPath,
  steeringRunNameSchema,
} from '../../steering/schema'
import { SteeringError } from '../../steering/store'
import { createSteeringOperations, steeringHandlers, steeringTarget } from './steering'

const inspectSchema = z.strictObject({
  name: steeringRunNameSchema.describe('AgentRun Kubernetes resource name'),
  namespace: steeringNamespaceSchema.optional().describe('Kubernetes namespace (defaults to agents)'),
})
const steerSchema = steeringInputSchema.safeExtend(inspectSchema.shape)

export const steeringMcpDefinitions = [
  {
    name: 'inspect_agent_run',
    description:
      'Inspect AgentRun phase, tool errors and latency, retry loops, disk pressure, workspace diff, usage, events, and steering acknowledgements.',
    inputSchema: z.toJSONSchema(inspectSchema),
  },
  {
    name: 'steer_agent_run',
    description:
      'Steer or interrupt with a message, reasoning effort, or both. Change Codex effort mid-run without restarting. Pause applies between turns.',
    inputSchema: z.toJSONSchema(steerSchema),
  },
]

export type SteeringMcpActor = { sender: string; namespaces: ReadonlySet<string> }

export const invokeSteeringMcp = async (
  tool: 'inspect_agent_run' | 'steer_agent_run',
  args: Record<string, unknown>,
  request: Request,
  actor?: SteeringMcpActor,
) => {
  const isSteer = tool === 'steer_agent_run'
  const parsed = (isSteer ? steerSchema : inspectSchema).safeParse(args)
  if (!parsed.success) throw new SteeringError(400, parsed.error.issues[0]?.message ?? 'Invalid steering arguments')
  const { name, namespace, ...input } = parsed.data
  const target = steeringTarget(name, namespace)

  if (actor) {
    // The private Agents Shell has already authenticated and scoped the caller.
    if (actor.namespaces.size > 0 && !actor.namespaces.has(target.namespace)) {
      throw new SteeringError(403, 'Namespace is outside the Agents Shell scope')
    }
    const operations = createSteeringOperations()
    return isSteer ? { directive: await operations.enqueue(target, input, actor.sender) } : operations.inspect(target)
  }

  // The control-plane /mcp route is not the private Agents Shell. It must not borrow the server's credentials.
  const authorization = request.headers.get('authorization')
  const forwarded = new Request(
    new URL(steeringPath(target.name, target.namespace, isSteer ? 'steer' : 'steering'), request.url),
    {
      method: isSteer ? 'POST' : 'GET',
      headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json' },
      ...(isSteer ? { body: JSON.stringify(input) } : {}),
      signal: request.signal,
    },
  )
  const handler = steeringHandlers()
  const result = await (isSteer ? handler.steer(forwarded, target.name) : handler.get(forwarded, target.name))
  const body = await result.json()
  if (!result.ok) throw new SteeringError(result.status, body.error ?? 'AgentRun steering is unavailable')
  return body
}
