import { createKyselyDb } from '../server/db'
import { createKubernetesClient } from '../server/kube-types'
import { createMcpRunLineageVerifier, resolveMcpRunnerBindings } from '../server/mcp-run-identity'
import { RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS } from '../server/provider-auth/contract'
import { getProviderAuthorizer } from '../server/provider-auth/ofz-client'
import { resolveAgentsDatabaseConfig } from '../server/storage-config'
import { createBoundedAppCheckRunner } from './checks'
import { createGitHubCiVerifier } from './ci-verifier'
import { DEPLOYMENT_MCP_MOUNT_PATH, resolveDeploymentGatewayConfig } from './config'
import { createKubernetesDeliveryBackend } from './k8s-delivery'
import { createPostgresDeploymentReceiptStore } from './receipts'
import { createDeploymentGatewayHandler, GATEWAY_NAME } from './server'
import { createDeploymentMcpService } from './service'

export const resolveDeploymentRunnerBindings = (
  config: Pick<
    ReturnType<typeof resolveDeploymentGatewayConfig>,
    'namespace' | 'serviceAccountsByProvider' | 'additionalRunnerBindings'
  >,
) => resolveMcpRunnerBindings(config.namespace, config.serviceAccountsByProvider, config.additionalRunnerBindings)

if (import.meta.main) {
  const config = resolveDeploymentGatewayConfig()
  const dbUrl = resolveAgentsDatabaseConfig().url
  if (!dbUrl) {
    throw new Error(`[${GATEWAY_NAME}] DATABASE_URL is required for durable deployment receipts`)
  }
  const db = createKyselyDb(dbUrl)
  const receipts = createPostgresDeploymentReceiptStore(db)
  const kube = createKubernetesClient()
  const backend = createKubernetesDeliveryBackend({
    argocdApi: config.argocd,
  })
  const ciVerifier = createGitHubCiVerifier({
    apiBaseUrl: config.github.apiUrl,
    tokenPath: config.github.tokenPath,
  })
  const checkRunner = createBoundedAppCheckRunner()
  const runnerBindings = resolveDeploymentRunnerBindings(config)
  const verify = createMcpRunLineageVerifier(
    {
      audience: config.audience,
      namespaces: config.namespaces,
      runnerBindings,
      deniedServiceAccounts: [...RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS],
      requireCurrentJob: true,
      requireRunningPod: true,
      projectedTokenMountPath: DEPLOYMENT_MCP_MOUNT_PATH,
      verifyProviderWorkload: true,
      distinguishRunCancellation: true,
      distinguishStaleJob: true,
    },
    kube,
  )
  const providerAuthorizer = process.env.AGENTS_PROVIDER_AUTH_OFZ_ENDPOINT ? getProviderAuthorizer() : undefined
  const service = createDeploymentMcpService({
    policy: config.policy,
    backend,
    ciVerifier,
    checkRunner,
    receipts,
    providerAuthorizer,
  })
  const handler = createDeploymentGatewayHandler({
    verify,
    service,
    maxRequestBytes: config.maxRequestBytes,
    checkReady: async (signal) => {
      await Promise.all([receipts.ping(), backend.ping(signal)])
    },
    audit: (event) => console.info(JSON.stringify({ component: GATEWAY_NAME, ...event })),
  })

  const server = Bun.serve({
    port: config.port,
    idleTimeout: 150,
    maxRequestBodySize: config.maxRequestBytes,
    fetch: handler,
  })
  console.info(`[${GATEWAY_NAME}] listening on port ${server.port}`)

  const stop = async () => {
    await server.stop(false)
    await db.destroy()
  }
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
}
