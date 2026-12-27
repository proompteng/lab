import { createMcpRunIdentityVerifier, resolveMcpRunnerBindings } from '../server/mcp-run-identity'
import { resolveAutoOntologyGatewayConfig } from './config'
import { createObservabilityClient } from './observability'
import { createAutoOntologyGatewayHandler, GATEWAY_NAME } from './server'
import { createAutoOntologyUpstream } from './upstream'

export const resolveAutoOntologyRunnerPolicy = (
  config: Pick<
    ReturnType<typeof resolveAutoOntologyGatewayConfig>,
    'namespace' | 'expectedServiceAccount' | 'additionalRunnerBindings'
  >,
) => {
  const runnerBindings = resolveMcpRunnerBindings(
    config.namespace,
    { codex: config.expectedServiceAccount, anypi: 'anypi-auto-ontology-runner' },
    config.additionalRunnerBindings,
  )
  const triageAccounts = [config.expectedServiceAccount, runnerBindings[config.namespace]?.['agy-ultra']].filter(
    (account): account is string => Boolean(account),
  )
  return {
    runnerBindings,
    canReadObservability: ({ namespace, serviceAccount }: { namespace: string; serviceAccount: string }) =>
      namespace === config.namespace && triageAccounts.includes(serviceAccount),
  }
}

if (import.meta.main) {
  const config = resolveAutoOntologyGatewayConfig()
  const { runnerBindings, canReadObservability } = resolveAutoOntologyRunnerPolicy(config)
  const server = Bun.serve({
    port: config.port,
    idleTimeout: Math.ceil(Math.max(config.upstream.chatTimeoutMs, config.upstream.timeoutMs * 2) / 1000) + 10,
    maxRequestBodySize: config.maxRequestBytes,
    fetch: createAutoOntologyGatewayHandler({
      verify: createMcpRunIdentityVerifier({
        audience: config.audience,
        runnerBindings,
      }),
      upstream: createAutoOntologyUpstream(config.upstream),
      observability: createObservabilityClient(),
      canReadObservability,
      maxRequestBytes: config.maxRequestBytes,
      observeQuestionCall: (call) =>
        console.log(JSON.stringify({ event: { type: 'auto_ontology_mcp_call', ...call } })),
    }),
  })
  console.info(`[${GATEWAY_NAME}] listening on port ${server.port}`)

  const stop = () => void server.stop(false)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
