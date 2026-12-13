import { posix as posixPath } from 'node:path'

import type { KubernetesClient } from '../kube-types'
import { asString, readNested } from '../primitives'
import { DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH, ensureRunWorkspace } from './workspace'

export const RESTATE_EXECUTION_MODE = 'restate'
export const WORKSPACE_UID = 'agents.proompteng.ai/workspace-uid'
export const RESTATE_INVOCATION = 'agents.proompteng.ai/restate-invocation'
export const DISPATCHED_BY = 'agents.proompteng.ai/restate-dispatch'
export const DURABLE_CHECKOUT_MOUNT_PATH = '/workspace/lab'
export const DURABLE_CHECKOUT_VOLUME = 'durable-checkout'
export const DURABLE_WORKSPACE_ENV = 'AGENTS_DURABLE_WORKSPACE'

export class RestateDispatchError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RestateDispatchError'
    this.retryable = retryable
  }
}

export const isRetryableRestateDispatchError = (error: unknown) =>
  error instanceof RestateDispatchError && error.retryable

export const validateExecutionConfig = (input: {
  runtimeType: string
  runtimeConfig?: Record<string, unknown> | null
  hasWorkflow?: boolean
  isSwarm?: boolean
  nameSuffix?: string
}): boolean => {
  const raw = input.runtimeConfig?.execution
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'string' || raw !== RESTATE_EXECUTION_MODE) {
    throw new Error(`Unsupported runtime.config.execution value; only "${RESTATE_EXECUTION_MODE}" is supported`)
  }
  if (
    input.runtimeType !== 'job' ||
    input.hasWorkflow ||
    input.isSwarm ||
    input.nameSuffix ||
    input.runtimeConfig?.backoffLimit != null
  ) {
    throw new Error(
      'Restate execution requires a standalone Job runtime without workflow, swarm, or custom backoffLimit',
    )
  }
  return true
}

const normalizeMountPath = (raw: unknown): string | null => {
  const value = asString(raw)
  if (!value) return null
  if (!value.startsWith('/')) return null
  const normalized = posixPath.normalize(value).replace(/\/+$/, '')
  return normalized || '/'
}

const collidesWithDurableCheckout = (entry: Record<string, unknown>): boolean => {
  const normalized = normalizeMountPath(entry.mountPath)
  if (!normalized) return false
  if (normalized === DURABLE_CHECKOUT_MOUNT_PATH || normalized.startsWith(`${DURABLE_CHECKOUT_MOUNT_PATH}/`)) {
    return true
  }
  // A read-only parent mount covering /workspace/lab would block mounting the writable checkout volume underneath it.
  if (entry.readOnly === true && (normalized === '/' || DURABLE_CHECKOUT_MOUNT_PATH.startsWith(`${normalized}/`))) {
    return true
  }
  return false
}

export const prepareDurableJob = async (
  kube: Pick<KubernetesClient, 'get' | 'createManifest'>,
  run: Record<string, unknown>,
  pod: {
    mounts: Record<string, unknown>[]
    volumes: { name: string; spec: Record<string, unknown> }[]
    env: { name: string; value?: string }[]
  },
) => {
  if (
    pod.volumes.some((entry) => entry.name === DURABLE_CHECKOUT_VOLUME) ||
    pod.mounts.some(collidesWithDurableCheckout) ||
    pod.env.some((entry) => entry.name === DURABLE_WORKSPACE_ENV)
  ) {
    throw new Error('The durable checkout mount and environment are reserved')
  }

  const workspace = await ensureRunWorkspace(kube, run)
  pod.volumes.push({
    name: DURABLE_CHECKOUT_VOLUME,
    spec: { persistentVolumeClaim: { claimName: workspace.claimName } },
  })
  pod.mounts.push({
    name: DURABLE_CHECKOUT_VOLUME,
    mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
    subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
  })
  pod.env.push({ name: DURABLE_WORKSPACE_ENV, value: DURABLE_CHECKOUT_MOUNT_PATH })
  return workspace
}

// Only the Job controller replaces Pods. A failed command is terminal even when the Job
// still has a replacement available for a node eviction or other infrastructure loss.
export const durableJobPolicy = {
  suspend: true,
  backoffLimit: 1,
  podReplacementPolicy: 'Failed',
  podFailurePolicy: {
    rules: [
      { action: 'Count', onPodConditions: [{ type: 'DisruptionTarget', status: 'True' }] },
      { action: 'FailJob', onExitCodes: { operator: 'NotIn', values: [0] } },
    ],
  },
}

export const executionIdentity = (run: Record<string, unknown>) => {
  const name = asString(readNested(run, ['metadata', 'name']))
  const namespace = asString(readNested(run, ['metadata', 'namespace']))
  const uid = asString(readNested(run, ['metadata', 'uid']))
  if (!name || !namespace || !uid) throw new Error('Durable execution requires an assigned AgentRun identity')
  return { name, namespace, uid }
}

export const sendExecution = async (run: Record<string, unknown>): Promise<string> => {
  const ingress = process.env.AGENTS_RESTATE_INGRESS_URL?.trim()
  if (!ingress) throw new RestateDispatchError('Restate execution is unavailable on this controller', false)
  const id = executionIdentity(run)
  let url: URL
  try {
    // Workflow identity keyed by immutable AgentRun UID makes retry after a lost receipt idempotent.
    url = new URL('/AgentRunExecution/' + encodeURIComponent(id.uid) + '/run/send', ingress)
  } catch (error) {
    throw new RestateDispatchError('Configured AGENTS_RESTATE_INGRESS_URL is invalid', false, { cause: error })
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(id),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    throw new RestateDispatchError(
      `Restate execution dispatch failed before receipt: ${error instanceof Error ? error.message : String(error)}`,
      true,
      { cause: error },
    )
  }

  if (response.status !== 202) {
    await response.body?.cancel()
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500
    throw new RestateDispatchError('Restate execution dispatch returned HTTP ' + response.status, retryable)
  }

  let receipt: unknown
  try {
    receipt = await response.json()
  } catch (error) {
    throw new RestateDispatchError('Restate execution receipt was lost before decoding', true, { cause: error })
  }

  const invocationId = asString(readNested(receipt, ['invocationId']))
  const status = readNested(receipt, ['status'])
  if (!invocationId || (status !== 'Accepted' && status !== 'PreviouslyAccepted')) {
    throw new RestateDispatchError('Restate did not accept the execution', false)
  }
  return invocationId
}

export const durableJobReference = (job: Record<string, unknown>) => {
  const invocation = asString(readNested(job, ['metadata', 'annotations', RESTATE_INVOCATION]))
  const workspaceUid = asString(readNested(job, ['metadata', 'annotations', WORKSPACE_UID]))
  return invocation && workspaceUid ? { restateInvocationId: invocation, workspaceUid } : {}
}
