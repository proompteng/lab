import { createMcpRunIdentityVerifier, resolveMcpRunnerBindings } from '../server/mcp-run-identity'
import { resolveAutoOntologyGatewayConfig } from './config'
import { createObservabilityClient } from './observability'
import { createAutoOntologyGatewayHandler, GATEWAY_NAME } from './server'
import { createAutoOntologyUpstream } from './upstream'

const config = resolveAutoOntologyGatewayConfig()
const triageAccounts = { codex: config.expectedServiceAccount, google: 'google-triage-runner' }
const server = Bun.serve({
  port: config.port,
  idleTimeout: Math.ceil(Math.max(config.upstream.chatTimeoutMs, config.upstream.timeoutMs * 2) / 1000) + 10,
  maxRequestBodySize: config.maxRequestBytes,
  fetch: createAutoOntologyGatewayHandler({
    verify: createMcpRunIdentityVerifier({
      audience: config.audience,
      runnerBindings: resolveMcpRunnerBindings(
        config.namespace,
        { ...triageAccounts, anypi: 'anypi-auto-ontology-runner' },
        config.additionalRunnerBindings,
      ),
    }),
    upstream: createAutoOntologyUpstream(config.upstream),
    observability: createObservabilityClient(),
    canReadObservability: ({ namespace, serviceAccount }) =>
      namespace === config.namespace && Object.values(triageAccounts).includes(serviceAccount),
    maxRequestBytes: config.maxRequestBytes,
    observeQuestionCall: (call) => console.log(JSON.stringify({ event: { type: 'auto_ontology_mcp_call', ...call } })),
  }),
})
console.info(`[${GATEWAY_NAME}] listening on port ${server.port}`)

const stop = () => void server.stop(false)
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
