import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { getDb } from '../db'
import { createKubernetesClient } from '../kube-types'
import { createPrimitivesStore } from '../primitives-store'
import { resolveAgentRunsApiDependencies } from '../v1/runtime'
import { invocationSchema, isRelayRunTool, relayRunToolDefinitions, targetSchema, type Target } from './contract'
import { createRelayRunsService, createRelayRunsDependencies } from './service'
import { createSubmissionStore } from './store'
import { relayRequest, verifyRelayToken } from './transport'

const json = (status: number, error: string) => Response.json({ error }, { status })

export const createRelayMcpHandler =
  (options: {
    targets: Record<string, Target>
    verify: (token: string) => Promise<void>
    service: ReturnType<typeof createRelayRunsService>
  }) =>
  async (request: Request, targetName: string) => {
    const target = options.targets[targetName]
    if (!target) return json(404, 'target_not_found')
    return relayRequest(request, {
      verify: options.verify,
      title: target.name,
      tools: relayRunToolDefinitions(),
      call: async (name, input, metadata) => {
        if (!isRelayRunTool(name)) throw new Error('tool is not registered')
        const invocation = invocationSchema.parse(metadata)
        const value = await options.service.call(name, input, invocation, target)
        return { kind: 'agent-run', targetId: target.id, run: value }
      },
    })
  }

let handler: ReturnType<typeof createRelayMcpHandler> | undefined
export const handleRelayMcpRequest = async (request: Request, targetName: string) => {
  if (!handler) {
    const path = process.env.AGENTS_RELAY_TARGETS_FILE
    if (!path) return json(404, 'relay_not_configured')
    const targets = z
      .record(z.string().regex(/^[a-z0-9-]{1,64}$/), targetSchema)
      .parse(JSON.parse(await readFile(path, 'utf8')))
    const db = getDb()
    const submission = await resolveAgentRunsApiDependencies()
    if (!db || !submission.ok) return json(503, 'agents_unavailable')
    handler = createRelayMcpHandler({
      targets,
      verify: verifyRelayToken,
      service: createRelayRunsService(
        createRelayRunsDependencies({
          submissions: createSubmissionStore(db),
          primitives: createPrimitivesStore,
          kube: createKubernetesClient(),
          submission: submission.value,
        }),
      ),
    })
  }
  return handler(request, targetName)
}
