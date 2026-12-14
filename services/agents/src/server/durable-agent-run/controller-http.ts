import { z } from 'zod'

import { steeringNamespaceSchema, steeringRunNameSchema } from '../../steering/schema'
import { createSwarmDurableAssignmentLoader } from '../../swarm/durable-hooks'
import { getSwarmStore } from '../../swarm/resources'
import { isSwarmPrimitiveEnabled } from '../controller-runtime-config'
import { getDb } from '../db'
import { createKubernetesClient } from '../kube-types'
import { parseNamespaceScopeEnv } from '../namespace-scope'
import { createRestateJwtVerifier, parseRestateIdentityKeys } from './auth'
import { createCheckpointRecoveryBridge } from './checkpoint-recovery-bridge'
import { createDurableCheckpointStore } from './checkpoints'
import {
  createDefaultManagedExecutionBackend,
  createManagedExecutionControllerHandler,
  createManagedExecutionJwtVerifier,
  DURABLE_MANAGED_EXECUTION_BASE_PATH,
  DURABLE_MANAGED_EXECUTION_MAX_BODY_BYTES,
  isManagedExecutionEnabled,
  type ManagedExecutionBackend,
} from './managed'
import {
  reconcileExecution,
  type DurableCheckpointStore,
  type DurableExecutionKubeClient,
  type SwarmDurableAssignmentLoader,
} from './reconcile'
import type { AgentRunExecutionDecision } from './workflow'

export const DURABLE_EXECUTION_RECONCILE_PATH = '/internal/durable-agent-run/reconcile'
export const DURABLE_EXECUTION_MAX_BODY_BYTES = 4_096

const reconcileRequestSchema = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
  invocationId: z.string().trim().min(1).max(256),
})

const jsonResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const readBoundedBody = async (
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false; status: number }> => {
  const rawLength = request.headers.get('content-length')
  if (rawLength !== null) {
    const trimmed = rawLength.trim()
    if (!/^\d+$/.test(trimmed)) return { ok: false, status: 400 }
    const length = Number(trimmed)
    if (!Number.isSafeInteger(length) || length > DURABLE_EXECUTION_MAX_BODY_BYTES) return { ok: false, status: 413 }
  }
  const reader = request.body?.getReader()
  if (!reader) return { ok: false, status: 400 }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > DURABLE_EXECUTION_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, status: 413 }
      }
      chunks.push(part.value)
    }
  } finally {
    reader.releaseLock()
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

export const toExecutionDecision = (
  decision: Awaited<ReturnType<typeof reconcileExecution>>,
): AgentRunExecutionDecision => {
  if (typeof decision === 'number') return { outcome: 'wait', delayMs: decision }
  if (typeof decision === 'object') {
    return { outcome: 'needs_reconciliation', reason: decision.reason }
  }
  if (decision === 'Superseded') return { outcome: 'stopped', reason: 'superseded' }
  return { outcome: 'completed', phase: decision }
}

export const createExecutionControllerHandler = ({
  kube,
  namespaces,
  verifyAuth,
  checkpointStore,
  loadSwarmAssignment,
  managedBackend,
  verifyManagedAuth,
  nowIso,
}: {
  kube: DurableExecutionKubeClient
  namespaces: readonly string[]
  verifyAuth: (headers: Headers) => Promise<boolean>
  checkpointStore?: DurableCheckpointStore
  loadSwarmAssignment?: SwarmDurableAssignmentLoader
  managedBackend?: ManagedExecutionBackend
  verifyManagedAuth?: (headers: Headers) => Promise<boolean>
  nowIso?: () => string
}) => {
  const managedHandler =
    managedBackend && verifyManagedAuth
      ? createManagedExecutionControllerHandler({
          backend: managedBackend,
          verifyAuth: verifyManagedAuth,
        })
      : null

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (pathname === '/health/readiness') {
      return request.method === 'GET' ? new Response('ready') : jsonResponse(405, { error: 'Method not allowed' })
    }
    if (managedHandler && pathname.startsWith(`${DURABLE_MANAGED_EXECUTION_BASE_PATH}/`)) {
      return managedHandler(request)
    }
    if (pathname !== DURABLE_EXECUTION_RECONCILE_PATH) {
      return jsonResponse(404, { error: 'Not found' })
    }
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' })
    }
    if (!(await verifyAuth(request.headers))) {
      return jsonResponse(401, { error: 'Unauthorized' })
    }
    const body = await readBoundedBody(request)
    if (!body.ok) {
      return jsonResponse(body.status, {
        error: body.status === 413 ? 'Request body too large' : 'Invalid request body',
      })
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(body.text)
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' })
    }
    const parsed = reconcileRequestSchema.safeParse(parsedJson)
    if (!parsed.success) {
      return jsonResponse(400, { error: 'Invalid reconcile payload' })
    }
    try {
      const decision = await reconcileExecution(
        kube,
        namespaces,
        {
          namespace: parsed.data.namespace,
          name: parsed.data.name,
          uid: parsed.data.uid,
        },
        parsed.data.invocationId,
        { checkpointStore, loadSwarmAssignment, nowIso },
      )
      return jsonResponse(200, toExecutionDecision(decision))
    } catch (error) {
      console.error('[agents-controller] durable execution reconcile failed', error)
      return jsonResponse(503, { error: 'Execution reconcile temporarily unavailable' })
    }
  }
}

export type ExecutionControllerServerOptions = {
  kube?: DurableExecutionKubeClient
  checkpointStore?: DurableCheckpointStore
  loadSwarmAssignment?: SwarmDurableAssignmentLoader
  managedBackend?: ManagedExecutionBackend
  nowIso?: () => string
}

export const startExecutionControllerServer = (options: ExecutionControllerServerOptions = {}) => {
  const rawPort = process.env.AGENTS_EXECUTION_CONTROLLER_PORT?.trim()
  const port = rawPort ? Number(rawPort) : Number.NaN
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('AGENTS_EXECUTION_CONTROLLER_PORT must be a valid TCP port')
  }
  const identityKeys = parseRestateIdentityKeys(process.env.RESTATE_REQUEST_IDENTITY_KEYS)
  const namespaces = parseNamespaceScopeEnv('AGENTS_CONTROLLER_NAMESPACES', {
    fallback: [],
    label: 'Restate AgentRun',
  })
  if (!namespaces.length || namespaces.includes('*')) {
    throw new Error('Restate execution controller requires an explicit controller namespace list')
  }
  const kube = options.kube ?? createKubernetesClient()
  const db = getDb()
  const checkpointStore =
    options.checkpointStore ??
    (db
      ? createCheckpointRecoveryBridge({
          store: createDurableCheckpointStore(db),
          kube,
          env: process.env,
        })
      : undefined)
  const loadSwarmAssignment =
    options.loadSwarmAssignment ??
    (isSwarmPrimitiveEnabled() && db
      ? createSwarmDurableAssignmentLoader({
          kube,
          getStore: getSwarmStore,
        })
      : undefined)
  const managedBackend =
    options.managedBackend ??
    (isManagedExecutionEnabled(process.env) && db
      ? createDefaultManagedExecutionBackend({
          kube,
          db,
          namespaces,
          env: process.env,
        }).backend
      : undefined)
  const handler = createExecutionControllerHandler({
    kube,
    namespaces,
    verifyAuth: createRestateJwtVerifier(identityKeys),
    checkpointStore,
    loadSwarmAssignment,
    managedBackend,
    verifyManagedAuth: managedBackend ? createManagedExecutionJwtVerifier(identityKeys) : undefined,
    nowIso: options.nowIso,
  })
  const server = Bun.serve({
    port,
    hostname: '0.0.0.0',
    maxRequestBodySize: managedBackend ? DURABLE_MANAGED_EXECUTION_MAX_BODY_BYTES : DURABLE_EXECUTION_MAX_BODY_BYTES,
    fetch: handler,
  })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void server.stop(true)
    })
  }
  return server
}
