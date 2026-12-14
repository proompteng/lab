import * as restate from '@restatedev/restate-sdk'
import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'

import {
  parseRestateIdentityKeys,
  RESTATE_JWT_V1_HEADER,
  RESTATE_SIGNATURE_SCHEME_HEADER,
  type RestateAttemptAuth,
} from './auth'
import { createManagedAgentRunExecution, createRemoteManagedExecutionClient } from './managed'
import {
  agentRunExecutionDecisionSchema,
  createAgentRunExecution,
  type AgentRunExecutionDecision,
  type AgentRunExecutionIdentity,
} from './workflow'

const RECONCILE_TIMEOUT_MS = 15_000

const parseControllerUrl = (raw: string | undefined): string => {
  const trimmed = raw?.trim()
  if (!trimmed) throw new Error('AGENTS_EXECUTION_CONTROLLER_URL is required')
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('AGENTS_EXECUTION_CONTROLLER_URL must use http or https')
  }
  return parsed.toString()
}

export const createRemoteExecutionReconciler = (
  controllerUrl: string,
  fetchImpl: typeof fetch = fetch,
): ((
  run: AgentRunExecutionIdentity,
  invocationId: string,
  auth: RestateAttemptAuth | null,
) => Promise<AgentRunExecutionDecision>) => {
  const endpoint = parseControllerUrl(controllerUrl)
  return async (run, invocationId, auth) => {
    if (!auth || auth.scheme !== 'v1' || !auth.jwt) {
      throw new Error('Missing signed Restate attempt headers for execution reconcile')
    }
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [RESTATE_SIGNATURE_SCHEME_HEADER]: auth.scheme,
        [RESTATE_JWT_V1_HEADER]: auth.jwt,
      },
      body: JSON.stringify({ ...run, invocationId }),
      signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS),
    })
    if (response.status === 400) {
      throw new restate.TerminalError('Execution controller rejected AgentRun identity', { errorCode: 400 })
    }
    if (!response.ok) {
      throw new Error(`Execution controller reconcile returned HTTP ${response.status}`)
    }
    const parsed = agentRunExecutionDecisionSchema.safeParse(await response.json())
    if (!parsed.success) {
      throw new Error('Execution controller returned invalid reconcile decision')
    }
    return parsed.data
  }
}

export const executionService = (
  reconcile: (
    run: AgentRunExecutionIdentity,
    invocationId: string,
    auth: RestateAttemptAuth | null,
  ) => Promise<AgentRunExecutionDecision>,
) => createAgentRunExecution({ reconcile })

export const createExecutionEndpointServices = ({
  controllerUrl,
  managedControllerUrl,
  fetchImpl = fetch,
}: {
  controllerUrl: string
  managedControllerUrl?: string | null
  fetchImpl?: typeof fetch
}) => {
  const services: Array<ReturnType<typeof executionService> | ReturnType<typeof createManagedAgentRunExecution>> = [
    executionService(createRemoteExecutionReconciler(controllerUrl, fetchImpl)),
  ]
  const trimmedManagedUrl = managedControllerUrl?.trim()
  if (trimmedManagedUrl) {
    services.push(
      createManagedAgentRunExecution({
        client: createRemoteManagedExecutionClient(trimmedManagedUrl, fetchImpl),
      }),
    )
  }
  return services
}

if (import.meta.main) {
  const identityKeys = parseRestateIdentityKeys(process.env.RESTATE_REQUEST_IDENTITY_KEYS)
  const controllerUrl = parseControllerUrl(process.env.AGENTS_EXECUTION_CONTROLLER_URL)
  const managedControllerUrl = process.env.AGENTS_MANAGED_EXECUTION_CONTROLLER_URL?.trim() || undefined
  const handler = createEndpointHandler({
    services: createExecutionEndpointServices({ controllerUrl, managedControllerUrl }),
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
