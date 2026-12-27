import { createKubernetesClient } from '../server/kube-types'
import { deploymentBindings } from '../server/mcp-deployment-identity'
import { resolveMcpRunnerBindings } from '../server/mcp-run-identity'
import { COLAB_GATEWAY_NAME, resolveColabGatewayConfig } from './config'
import { createColabRuntimeReaper } from './expiry'
import { createColabIdentityVerifier } from './identity'
import { createColabTokenProvider } from './oauth'
import { COLAB_MAX_REQUEST_BYTES, createColabGatewayHandler } from './server'
import { createColabUpstream } from './upstream'

const config = resolveColabGatewayConfig()
const tokens = createColabTokenProvider(config.adcPath)
const upstream = createColabUpstream({ tokens, quotaProject: config.quotaProject })
const kube = createKubernetesClient()
const reaper = createColabRuntimeReaper(upstream, kube)
const handle = createColabGatewayHandler({
  verify: createColabIdentityVerifier(
    resolveMcpRunnerBindings(config.namespace, config.serviceAccountsByProvider, config.additionalRunnerBindings),
    deploymentBindings(config.deployments),
    kube,
  ),
  rememberOwner: reaper.rememberOwner,
  upstream,
  credentialsReady: tokens.credentialsReady,
  maxConcurrentRuntimes: config.maxConcurrentRuntimes,
  rateLimits: {
    createRuntimePerMinute: config.createRuntimePerMinute,
    executeCodePerMinute: config.executeCodePerMinute,
  },
  audit: (event) => console.info(JSON.stringify({ component: COLAB_GATEWAY_NAME, ...event })),
})
const server = Bun.serve({
  port: config.port,
  maxRequestBodySize: COLAB_MAX_REQUEST_BYTES,
  fetch(request, server) {
    // execute_code can run for 600s. The upstream request has its own deadline.
    if (request.method === 'POST' && new URL(request.url).pathname === '/mcp') server.timeout(request, 0)
    return handle(request)
  },
})
console.info(`[${COLAB_GATEWAY_NAME}] listening on port ${server.port}`)

const expiryAbort = new AbortController()
let sweeping = false
const expire = async () => {
  if (sweeping || expiryAbort.signal.aborted) return
  sweeping = true
  try {
    const reaped = await reaper.sweep(expiryAbort.signal)
    if (reaped) console.info(JSON.stringify({ component: COLAB_GATEWAY_NAME, reapedRuntimes: reaped }))
  } catch {
    if (!expiryAbort.signal.aborted) console.warn(`[${COLAB_GATEWAY_NAME}] Colab runtime sweep incomplete`)
  } finally {
    sweeping = false
  }
}
const sweep = setInterval(() => void expire(), 60_000)
void expire()
const stop = () => {
  clearInterval(sweep)
  expiryAbort.abort()
  void server.stop(false)
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
