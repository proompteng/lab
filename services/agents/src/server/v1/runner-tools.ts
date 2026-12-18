import type { TokenReviewer } from '../../linear-mcp/identity'
import { STEERING_AUDIENCE, STEERING_TOKEN_PATH } from '../../steering/schema'
import {
  createAgentRunOperationGateway,
  createAgentRunOperationIdentityVerifier,
  createAgentRunToolsHttpHandler,
  createIsolatedWorkspaceRootResolver,
  createPostgresOperationReceiptStore,
  createS3OperationResultStore,
  createSteeringRunnerBoundary,
  createWorkspaceExecutor,
  type AuthorityEvaluator,
  type OperationReceiptStore,
  type OperationResultStore,
  type RelayBoundary,
  type SteeringRunnerBoundary,
  type WorkspaceExecutor,
} from '../agent-run-tools'
import { getDb, type Db } from '../db'
import { createKubernetesClient, type KubernetesClient } from '../kube-types'
import { resolveArtifactAllowedNamespaces } from '../run-artifact-storage'
import { createSteeringAuthenticator } from './steering-auth'

export const RUNNER_TOOLS_TOKEN_MOUNT_PATH = STEERING_TOKEN_PATH.slice(0, -'/token'.length)

export type RunnerToolsDependencies = {
  kube: Pick<KubernetesClient, 'get' | 'list' | 'logs' | 'createManifest' | 'patch'>
  review: TokenReviewer
  getDb?: () => Db | null
  receipts?: OperationReceiptStore
  results?: OperationResultStore
  steering?: SteeringRunnerBoundary
  workspace?: WorkspaceExecutor
  relay?: RelayBoundary
  evaluateAuthority?: AuthorityEvaluator
  audience?: string
  projectedTokenMountPath?: string
  namespaces?: readonly string[]
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  runMigrations?: boolean
}

const unavailableResponse = (error: string, message: string) =>
  Response.json(
    { error, message },
    {
      status: 503,
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  )

export const createRunnerToolsHandler = (dependencies: RunnerToolsDependencies) => {
  const { kube, review } = dependencies
  const env = dependencies.env ?? process.env
  const now = dependencies.now ?? (() => new Date())
  const allowedNamespaces = resolveArtifactAllowedNamespaces(env, dependencies.namespaces)
  let cachedHandler: ((request: Request) => Promise<Response>) | null = null

  const resolveHandler = (): ((request: Request) => Promise<Response>) | Response => {
    if (cachedHandler) return cachedHandler
    if (allowedNamespaces.length === 0 || allowedNamespaces.includes('*')) {
      return unavailableResponse(
        'gateway_unavailable',
        'AgentRun operation gateway requires an explicit namespace allowlist',
      )
    }

    let receipts = dependencies.receipts
    if (!receipts) {
      const db = (dependencies.getDb ?? getDb)()
      if (!db) {
        return unavailableResponse('storage_unavailable', 'AgentRun operation receipt database is unavailable')
      }
      receipts = createPostgresOperationReceiptStore(db, {
        now,
        runMigrations: dependencies.runMigrations,
      })
    }

    const results =
      dependencies.results ??
      createS3OperationResultStore({
        kube,
        env,
        fetch: dependencies.fetch,
        now,
      })

    const workspaceRoot = env.AGENTS_RUN_TOOLS_WORKSPACE_ROOT?.trim()
    const workspace =
      dependencies.workspace ??
      (workspaceRoot
        ? createWorkspaceExecutor({
            resolveWorkspaceRoot: createIsolatedWorkspaceRootResolver(workspaceRoot),
          })
        : undefined)

    const identity = createAgentRunOperationIdentityVerifier(
      {
        namespaces: allowedNamespaces,
        audience: dependencies.audience ?? STEERING_AUDIENCE,
        projectedTokenMountPath: dependencies.projectedTokenMountPath ?? RUNNER_TOOLS_TOKEN_MOUNT_PATH,
        verifyProviderWorkload: true,
        requireWorkspaceUid: true,
        validateWorkspaceClaim: true,
        requireAttemptGeneration: true,
        verifySpecHash: true,
        evaluateAuthority: dependencies.evaluateAuthority,
      },
      kube,
      review,
    )

    const gateway = createAgentRunOperationGateway({
      identity,
      receipts,
      results,
      steering: dependencies.steering ?? createSteeringRunnerBoundary(kube),
      ...(workspace ? { workspace } : {}),
      ...(dependencies.relay ? { relay: dependencies.relay } : {}),
    })

    cachedHandler = createAgentRunToolsHttpHandler(gateway)
    return cachedHandler
  }

  return async (request: Request): Promise<Response> => {
    const resolved = resolveHandler()
    if (resolved instanceof Response) {
      void request.body?.cancel().catch(() => undefined)
      return resolved
    }
    return resolved(request)
  }
}

let toolsHandler: ((request: Request) => Promise<Response>) | undefined
let toolsAuth: ReturnType<typeof createSteeringAuthenticator> | undefined

export const runnerToolsHandler = () =>
  (toolsHandler ??= createRunnerToolsHandler({
    kube: createKubernetesClient(),
    review: (token, audience) => (toolsAuth ??= createSteeringAuthenticator()).review(token, audience),
  }))
