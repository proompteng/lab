import { isSwarmPrimitiveEnabled, resolveSupportingControllerConfig } from '../server/controller-runtime-config'
import { createKubernetesClient } from '../server/kube-types'
import { resolveAgentsDatabaseConfig } from '../server/storage-config'
import { createSteeringAuthenticator } from '../server/v1/steering-auth'
import { createSwarmHttpHandler, SWARM_MAX_BODY_BYTES } from './http'
import { getSwarmStore } from './resources'
import { MAX_WAIT_SECONDS, SwarmError } from './schema'
import { createSwarmSignals } from './signals'

export const startSwarmServer = () => {
  const port = process.env.AGENTS_SWARM_RUNNER_PORT
  if (!port || !isSwarmPrimitiveEnabled()) return
  const url = resolveAgentsDatabaseConfig().url
  if (!url) throw new SwarmError(503, 'Swarm requires DATABASE_URL')

  const signals = createSwarmSignals(url)
  let auth: ReturnType<typeof createSteeringAuthenticator> | undefined
  const authenticator = () => (auth ??= createSteeringAuthenticator())
  const handle = createSwarmHttpHandler({
    kube: createKubernetesClient(),
    review: (token, audience) => authenticator().review(token, audience),
    checkResource: (review, target) => authenticator().checkResource(review, target),
    store: getSwarmStore,
    signals,
    namespaces: resolveSupportingControllerConfig().namespaces,
  })
  const server = Bun.serve({
    port: Number(port),
    hostname: '0.0.0.0',
    idleTimeout: MAX_WAIT_SECONDS + 20,
    maxRequestBodySize: SWARM_MAX_BODY_BYTES,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === 'GET' && path === '/healthz') return new Response('ok')
      if (request.method === 'GET' && path === '/readyz') {
        try {
          await (await getSwarmStore()).ready()
          return new Response('ok')
        } catch {
          return new Response('swarm database unavailable', { status: 503 })
        }
      }
      return handle(request)
    },
  })
  console.info(`[agents] swarm listener on port ${server.port}`)
  const stop = () => {
    void server.stop(true)
    void signals.close()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  return server
}
