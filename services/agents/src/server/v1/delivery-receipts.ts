import { createPostgresDeploymentReceiptStore, type DeploymentReceiptStore } from '../../deployment-mcp/receipts'
import { redactStructuredValue } from '../../deployment-mcp/redact'
import { getDb } from '../db'
import { errorResponse, okResponse } from '../http'
import { createKubernetesClient, RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { asString, normalizeNamespace, readNested } from '../primitives'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type DeliveryReceiptsReadDependencies = {
  kube?: Pick<KubernetesClient, 'get'>
  receiptStore?: Pick<DeploymentReceiptStore, 'listByAgentRun'>
}

const parseLimit = (raw: string | null): number => {
  if (!raw) return 25
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isInteger(parsed) || parsed < 1) return 25
  return Math.min(parsed, 100)
}

export const getAgentRunDeliveryReceiptsHandler = async (
  id: string,
  request: Request,
  deps: DeliveryReceiptsReadDependencies = {},
): Promise<Response> => {
  const url = new URL(request.url)
  const namespace = normalizeNamespace(url.searchParams.get('namespace') ?? 'agents')
  const limit = parseLimit(url.searchParams.get('limit'))
  const store =
    deps.receiptStore ??
    (() => {
      const db = getDb()
      return db ? createPostgresDeploymentReceiptStore(db) : null
    })()

  if (!store) {
    const response = errorResponse('Durable deployment receipt store is not configured', 503)
    response.headers.set('cache-control', 'no-store')
    return response
  }

  const kube = deps.kube ?? createKubernetesClient()
  let runName: string | null = null
  let runUid: string | null = null
  let runPhase: string | null = null

  try {
    const liveRun = await kube.get(RESOURCE_MAP.AgentRun, id, namespace)
    if (liveRun) {
      runName = asString(readNested(liveRun, ['metadata', 'name'])) ?? id
      runUid = asString(readNested(liveRun, ['metadata', 'uid'])) ?? null
      runPhase = asString(readNested(liveRun, ['status', 'phase'])) ?? null
    }
  } catch {
    if (!UUID_PATTERN.test(id)) {
      const response = errorResponse('Could not look up AgentRun in Kubernetes', 502)
      response.headers.set('cache-control', 'no-store')
      return response
    }
  }

  if (!runUid && UUID_PATTERN.test(id)) {
    runUid = id
  }

  if (!runUid) {
    const response = errorResponse(`AgentRun "${id}" not found in namespace "${namespace}"`, 404)
    response.headers.set('cache-control', 'no-store')
    return response
  }

  try {
    const receipts = await store.listByAgentRun(runUid, limit)
    const deliveryVerified = receipts.some(
      (receipt) =>
        (receipt.state === 'succeeded' || receipt.state === 'already_satisfied') &&
        receipt.lifecycleStages.reconciliation.status === 'verified' &&
        receipt.lifecycleStages.rollout.status === 'verified' &&
        receipt.lifecycleStages.runtimeAcceptance.status === 'verified',
    )
    const response = okResponse({
      ok: true,
      agentRun: {
        name: runName ?? receipts[0]?.agentRunName ?? null,
        namespace: receipts[0]?.agentRunNamespace ?? namespace,
        uid: runUid,
        phase: runPhase,
      },
      deliveryVerified,
      receipts: receipts.map((receipt) => redactStructuredValue(receipt)),
    })
    response.headers.set('cache-control', 'no-store')
    return response
  } catch {
    const response = errorResponse('Failed to read durable deployment receipts', 502)
    response.headers.set('cache-control', 'no-store')
    return response
  }
}
