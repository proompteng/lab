import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import { z } from 'zod'

import { createKubernetesClient, type KubernetesClient } from '../kube-types'
import { parseNamespaceScopeEnv } from '../namespace-scope'
import { reconcileExecution } from './reconcile'
import { createAgentRunExecution } from './workflow'

export const executionService = (kube: Pick<KubernetesClient, 'get' | 'patch'>, namespaces: readonly string[]) =>
  createAgentRunExecution({
    reconcile: async (input, invocationId) => {
      const decision = await reconcileExecution(kube, namespaces, input, invocationId)
      if (typeof decision === 'number') return { outcome: 'wait', delayMs: decision }
      if (decision === 'Superseded') return { outcome: 'stopped', reason: 'superseded' }
      return { outcome: 'completed', phase: decision }
    },
  })

if (import.meta.main) {
  const identityKeys = z
    .array(z.string().regex(/^publickeyv1_[1-9A-HJ-NP-Za-km-z]{43,44}$/))
    .min(1)
    .parse(
      process.env.RESTATE_REQUEST_IDENTITY_KEYS?.split(',')
        .map((key) => key.trim())
        .filter(Boolean),
    )
  const namespaces = parseNamespaceScopeEnv('AGENTS_CONTROLLER_NAMESPACES', { fallback: [], label: 'Restate AgentRun' })
  if (!namespaces.length || namespaces.includes('*')) {
    throw new Error('Restate needs an explicit controller namespace list')
  }
  const handler = createEndpointHandler({
    services: [executionService(createKubernetesClient(), namespaces)],
    identityKeys,
  })
  const server = Bun.serve({
    port: 9080,
    hostname: '0.0.0.0',
    idleTimeout: 120,
    fetch: (request) =>
      new URL(request.url).pathname === '/health/readiness' ? new Response('ready') : handler(request),
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void server.stop()
    })
  }
}
