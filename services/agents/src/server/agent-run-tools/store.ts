import { createHmac, randomUUID } from 'node:crypto'

import {
  ArtifactConflictError,
  ArtifactStorageError,
  ArtifactVerificationError,
  normalizeArtifactKey,
  putAndVerifyS3Object,
  type ArtifactUploadConfig,
} from '../../artifact-storage'
import { isRunScopedArtifactKey, runScopedArtifactPrefix, type RunArtifactScope } from '../../runner-artifacts'
import type { KubernetesClient } from '../kube-types'
import { ArtifactStorageUnavailableError, readNamespaceArtifactStorage } from '../run-artifact-storage'
import {
  AgentRunOperationError,
  MAX_OPERATION_RESULT_BYTES,
  deriveOpaqueResultRefId,
  effectPoliciesEqual,
  opaqueResultRefSchema,
  sha256Hex,
  toJournalSafeReceipt,
  type OpaqueResultRef,
  type OperationEffectPolicy,
  type OperationReceipt,
  type OperationState,
  type ReceiptFence,
  type RegisteredOperationName,
  type RelayReceiptRef,
  type ShellExecutionReceiptRef,
} from './contracts'

export type ReserveOperationInput = {
  agentRunUid: string
  agentRun: string
  namespace: string
  logicalStepId: string
  operationId: string
  operation: RegisteredOperationName
  inputDigest: string
  effectPolicy: OperationEffectPolicy
  authorityDigest: string
  fence: ReceiptFence
}

export type CompleteOperationInput = {
  state: 'succeeded' | 'failed' | 'indeterminate'
  resultRef?: OpaqueResultRef | null
  relayReceipt?: RelayReceiptRef | null
  shellReceipt?: ShellExecutionReceiptRef | null
  errorCode?: string | null
  indeterminateReason?: string | null
}

export type CancelOperationStoreInput = {
  state: 'cancelled' | 'indeterminate'
  shellReceipt?: ShellExecutionReceiptRef | null
  errorCode?: string | null
  indeterminateReason?: string | null
}

export type OperationReceiptStore = {
  reserve: (input: ReserveOperationInput) => Promise<{ created: boolean; receipt: OperationReceipt }>
  get: (agentRunUid: string, operationId: string) => Promise<OperationReceipt | null>
  getByResultRef: (agentRunUid: string, refId: string) => Promise<OperationReceipt | null>
  assertFence: (agentRunUid: string, fence: ReceiptFence) => Promise<void>
  claim: (
    agentRunUid: string,
    operationId: string,
    fence: ReceiptFence,
    options?: { allowRetryFromStates?: readonly OperationState[] },
  ) => Promise<OperationReceipt>
  updateMetadata: (
    agentRunUid: string,
    operationId: string,
    fence: ReceiptFence,
    patch: { relayReceipt?: RelayReceiptRef | null; shellReceipt?: ShellExecutionReceiptRef | null },
  ) => Promise<OperationReceipt>
  complete: (
    agentRunUid: string,
    operationId: string,
    fence: ReceiptFence,
    update: CompleteOperationInput,
  ) => Promise<OperationReceipt>
  markCancelled: (
    agentRunUid: string,
    operationId: string,
    fence: ReceiptFence,
    update: CancelOperationStoreInput,
  ) => Promise<OperationReceipt>
}

export type ResultStoreReadOutcome =
  | { ok: true; body: Uint8Array; verified: true }
  | { ok: false; reason: 'missing' | 'digest_mismatch' | 'size_mismatch' | 'scope_denied' }

export type OperationResultStore = {
  put: (input: {
    scope: RunArtifactScope
    operationId: string
    contentType: string
    body: Uint8Array
    signal?: AbortSignal
  }) => Promise<OpaqueResultRef>
  get: (input: {
    scope: RunArtifactScope
    ref: OpaqueResultRef
    signal?: AbortSignal
  }) => Promise<ResultStoreReadOutcome>
}

type RunFenceWatermark = {
  workspaceUid: string
  attemptGeneration: number
}

const receiptKey = (agentRunUid: string, operationId: string) => `${agentRunUid}\0${operationId}`

const assertRunFence = (
  watermarks: Map<string, RunFenceWatermark>,
  agentRunUid: string,
  fence: ReceiptFence,
  advance: boolean,
) => {
  const current = watermarks.get(agentRunUid)
  if (!current) {
    if (advance) {
      watermarks.set(agentRunUid, {
        workspaceUid: fence.workspaceUid,
        attemptGeneration: fence.attemptGeneration,
      })
    }
    return
  }
  if (current.workspaceUid !== fence.workspaceUid) {
    throw new AgentRunOperationError(
      409,
      'workspace_fenced',
      'Operation workspace UID does not match the AgentRun pinned workspace',
    )
  }
  if (fence.attemptGeneration < current.attemptGeneration) {
    throw new AgentRunOperationError(
      409,
      'stale_attempt',
      `Attempt generation ${fence.attemptGeneration} is superseded by ${current.attemptGeneration}`,
    )
  }
  if (advance && fence.attemptGeneration > current.attemptGeneration) {
    watermarks.set(agentRunUid, {
      workspaceUid: current.workspaceUid,
      attemptGeneration: fence.attemptGeneration,
    })
  }
}

export const createInMemoryOperationReceiptStore = (options: { now?: () => Date } = {}): OperationReceiptStore => {
  const now = options.now ?? (() => new Date())
  const receipts = new Map<string, OperationReceipt>()
  const byResultRef = new Map<string, string>()
  const watermarks = new Map<string, RunFenceWatermark>()

  const getExistingOrThrow = (agentRunUid: string, operationId: string) => {
    const existing = receipts.get(receiptKey(agentRunUid, operationId))
    if (!existing) {
      throw new AgentRunOperationError(404, 'receipt_not_found', 'Operation receipt not found')
    }
    return existing
  }

  return {
    assertFence: async (agentRunUid, fence) => {
      assertRunFence(watermarks, agentRunUid, fence, false)
    },
    reserve: async (input) => {
      assertRunFence(watermarks, input.agentRunUid, input.fence, true)
      const key = receiptKey(input.agentRunUid, input.operationId)
      const existing = receipts.get(key)
      if (existing) {
        if (
          existing.operation !== input.operation ||
          existing.logicalStepId !== input.logicalStepId ||
          existing.inputDigest !== input.inputDigest ||
          !effectPoliciesEqual(existing.effectPolicy, input.effectPolicy)
        ) {
          throw new AgentRunOperationError(
            409,
            'idempotency_conflict',
            'Logical operationId is already bound to a different step, operation, input digest, or effect policy',
            { receipt: toJournalSafeReceipt(existing) },
          )
        }
        return { created: false, receipt: structuredClone(existing) }
      }
      const timestamp = now().toISOString()
      const created: OperationReceipt = toJournalSafeReceipt({
        receiptId: randomUUID(),
        agentRunUid: input.agentRunUid,
        agentRun: input.agentRun,
        namespace: input.namespace,
        logicalStepId: input.logicalStepId,
        operationId: input.operationId,
        operation: input.operation,
        inputDigest: input.inputDigest,
        effectPolicy: structuredClone(input.effectPolicy),
        authorityDigest: input.authorityDigest,
        fence: structuredClone(input.fence),
        state: 'reserved',
        attempts: 0,
        resultRef: null,
        relayReceipt: null,
        shellReceipt: null,
        errorCode: null,
        indeterminateReason: null,
        createdAt: timestamp,
        startedAt: null,
        completedAt: null,
        updatedAt: timestamp,
      })
      receipts.set(key, created)
      return { created: true, receipt: structuredClone(created) }
    },
    get: async (agentRunUid, operationId) => {
      const value = receipts.get(receiptKey(agentRunUid, operationId))
      return value ? structuredClone(value) : null
    },
    getByResultRef: async (agentRunUid, refId) => {
      const key = byResultRef.get(refId)
      if (!key) return null
      const value = receipts.get(key)
      if (!value || value.agentRunUid !== agentRunUid) return null
      return structuredClone(value)
    },
    claim: async (agentRunUid, operationId, fence, options = {}) => {
      assertRunFence(watermarks, agentRunUid, fence, true)
      const key = receiptKey(agentRunUid, operationId)
      const existing = getExistingOrThrow(agentRunUid, operationId)
      const allowed = new Set<OperationState>(['reserved', ...(options.allowRetryFromStates ?? [])])
      if (!allowed.has(existing.state)) {
        if (existing.state === 'in_flight') {
          throw new AgentRunOperationError(409, 'operation_in_progress', 'Operation is already in flight', {
            receipt: toJournalSafeReceipt(existing),
          })
        }
        throw new AgentRunOperationError(
          409,
          existing.state === 'indeterminate' ? 'indeterminate_outcome' : 'idempotency_conflict',
          `Cannot claim operation in state ${existing.state}`,
          { receipt: toJournalSafeReceipt(existing) },
        )
      }
      const timestamp = now().toISOString()
      const updated = toJournalSafeReceipt({
        ...existing,
        fence: structuredClone(fence),
        state: 'in_flight',
        attempts: existing.attempts + 1,
        startedAt: timestamp,
        completedAt: null,
        errorCode: null,
        indeterminateReason: null,
        updatedAt: timestamp,
      })
      receipts.set(key, updated)
      return structuredClone(updated)
    },
    updateMetadata: async (agentRunUid, operationId, fence, patch) => {
      assertRunFence(watermarks, agentRunUid, fence, false)
      const key = receiptKey(agentRunUid, operationId)
      const existing = getExistingOrThrow(agentRunUid, operationId)
      if (existing.fence.attemptGeneration > fence.attemptGeneration) {
        throw new AgentRunOperationError(409, 'stale_attempt', 'Operation is owned by a newer attempt generation')
      }
      if (existing.fence.workspaceUid !== fence.workspaceUid) {
        throw new AgentRunOperationError(409, 'workspace_fenced', 'Operation workspace UID mismatch')
      }
      if (existing.fence.attemptGeneration === fence.attemptGeneration && existing.fence.podUid !== fence.podUid) {
        throw new AgentRunOperationError(409, 'stale_attempt', 'Operation is owned by a different Pod instance')
      }
      const updated = toJournalSafeReceipt({
        ...existing,
        fence: structuredClone(fence),
        ...(patch.relayReceipt !== undefined ? { relayReceipt: patch.relayReceipt } : {}),
        ...(patch.shellReceipt !== undefined ? { shellReceipt: patch.shellReceipt } : {}),
        updatedAt: now().toISOString(),
      })
      receipts.set(key, updated)
      return structuredClone(updated)
    },
    complete: async (agentRunUid, operationId, fence, update) => {
      assertRunFence(watermarks, agentRunUid, fence, false)
      const key = receiptKey(agentRunUid, operationId)
      const existing = getExistingOrThrow(agentRunUid, operationId)
      if (existing.fence.workspaceUid !== fence.workspaceUid) {
        throw new AgentRunOperationError(409, 'workspace_fenced', 'Operation workspace UID mismatch')
      }
      if (existing.fence.attemptGeneration > fence.attemptGeneration) {
        throw new AgentRunOperationError(409, 'stale_attempt', 'Operation completion rejected for stale attempt')
      }
      if (existing.fence.attemptGeneration === fence.attemptGeneration && existing.fence.podUid !== fence.podUid) {
        throw new AgentRunOperationError(409, 'stale_attempt', 'Operation completion rejected for replaced Pod')
      }
      if (existing.state === 'cancelled') {
        throw new AgentRunOperationError(409, 'operation_cancelled', 'Cancelled operation cannot complete', {
          receipt: toJournalSafeReceipt(existing),
        })
      }
      const timestamp = now().toISOString()
      const nextResultRef = update.resultRef !== undefined ? update.resultRef : existing.resultRef
      const updated = toJournalSafeReceipt({
        ...existing,
        fence: structuredClone(fence),
        state: update.state,
        resultRef: nextResultRef,
        relayReceipt: update.relayReceipt !== undefined ? update.relayReceipt : existing.relayReceipt,
        shellReceipt: update.shellReceipt !== undefined ? update.shellReceipt : existing.shellReceipt,
        errorCode: update.errorCode ?? null,
        indeterminateReason: update.indeterminateReason ?? null,
        completedAt: timestamp,
        updatedAt: timestamp,
      })
      receipts.set(key, updated)
      if (updated.resultRef) {
        byResultRef.set(updated.resultRef.refId, key)
      }
      return structuredClone(updated)
    },
    markCancelled: async (agentRunUid, operationId, fence, update) => {
      assertRunFence(watermarks, agentRunUid, fence, true)
      const key = receiptKey(agentRunUid, operationId)
      const existing = getExistingOrThrow(agentRunUid, operationId)
      if (existing.fence.workspaceUid !== fence.workspaceUid) {
        throw new AgentRunOperationError(409, 'workspace_fenced', 'Operation workspace UID mismatch')
      }
      if (existing.state === 'succeeded' || existing.state === 'failed') {
        return structuredClone(existing)
      }
      if (existing.state === 'cancelled') {
        return structuredClone(existing)
      }
      const timestamp = now().toISOString()
      const updated = toJournalSafeReceipt({
        ...existing,
        fence: structuredClone(fence),
        state: update.state,
        shellReceipt: update.shellReceipt !== undefined ? update.shellReceipt : existing.shellReceipt,
        errorCode: update.errorCode ?? (update.state === 'cancelled' ? 'operation_cancelled' : 'indeterminate_outcome'),
        indeterminateReason: update.indeterminateReason ?? null,
        completedAt: timestamp,
        updatedAt: timestamp,
      })
      receipts.set(key, updated)
      return structuredClone(updated)
    },
  }
}

export type InMemoryOperationResultStore = OperationResultStore & {
  deleteBodyForTest: (refId: string) => boolean
  corruptBodyForTest: (refId: string, bytes: Uint8Array) => void
}

export const createInMemoryOperationResultStore = (
  options: { maxBytes?: number } = {},
): InMemoryOperationResultStore => {
  const maxBytes = options.maxBytes ?? MAX_OPERATION_RESULT_BYTES
  const entries = new Map<string, { scope: RunArtifactScope; contentType: string; body: Uint8Array }>()

  return {
    put: async ({ scope, operationId, contentType, body }) => {
      if (body.byteLength > maxBytes) {
        throw new AgentRunOperationError(413, 'storage_unavailable', `Operation result exceeds ${maxBytes} bytes`)
      }
      const refId = deriveOpaqueResultRefId(scope.uid, operationId)
      const digest = sha256Hex(body)
      const existing = entries.get(refId)
      if (existing) {
        if (
          existing.scope.uid !== scope.uid ||
          existing.scope.namespace !== scope.namespace ||
          existing.scope.name !== scope.name
        ) {
          throw new AgentRunOperationError(403, 'authority_denied', 'Result reference scope conflict')
        }
        if (existing.body.byteLength !== body.byteLength || sha256Hex(existing.body) !== digest) {
          throw new AgentRunOperationError(
            409,
            'idempotency_conflict',
            'Stored operation result already exists with different bytes',
          )
        }
      } else {
        entries.set(refId, { scope: { ...scope }, contentType, body: Uint8Array.from(body) })
      }
      return opaqueResultRefSchema.parse({
        refId,
        sha256: digest,
        bytes: body.byteLength,
        contentType,
        verifiedReadback: true,
      })
    },
    get: async ({ scope, ref }) => {
      const entry = entries.get(ref.refId)
      if (!entry) return { ok: false, reason: 'missing' }
      if (
        entry.scope.uid !== scope.uid ||
        entry.scope.namespace !== scope.namespace ||
        entry.scope.name !== scope.name
      ) {
        return { ok: false, reason: 'scope_denied' }
      }
      if (entry.body.byteLength !== ref.bytes) return { ok: false, reason: 'size_mismatch' }
      if (sha256Hex(entry.body) !== ref.sha256) return { ok: false, reason: 'digest_mismatch' }
      return { ok: true, body: Uint8Array.from(entry.body), verified: true }
    },
    deleteBodyForTest: (refId) => entries.delete(refId),
    corruptBodyForTest: (refId, bytes) => {
      const entry = entries.get(refId)
      if (entry) entry.body = Uint8Array.from(bytes)
    },
  }
}

const awsEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

const encodeS3Path = (path: string) =>
  path
    .split('/')
    .map((segment) => awsEncode(segment))
    .join('/')
    .replace(/\/+/g, '/')

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest()
const hmacHex = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest('hex')

const readSignedS3ObjectBytes = async (input: {
  config: ArtifactUploadConfig
  key: string
  maxBytes: number
  fetch: typeof fetch
  now: Date
  timeoutMs: number
  signal?: AbortSignal
}): Promise<Uint8Array | null> => {
  input.signal?.throwIfAborted()
  const key = normalizeArtifactKey(input.key)
  const iso = input.now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const datestamp = iso.slice(0, 8)
  const endpoint = new URL(input.config.endpoint)
  const basePath = endpoint.pathname === '/' ? '' : endpoint.pathname.replace(/\/$/, '')
  const canonicalUri = encodeS3Path(`${basePath}/${input.config.bucket}/${key}`)
  endpoint.pathname = canonicalUri
  endpoint.search = ''
  const host = endpoint.host
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${iso}\n`
  const canonicalRequest = ['GET', canonicalUri, '', canonicalHeaders, signedHeaders, EMPTY_SHA256].join('\n')
  const scope = `${datestamp}/${input.config.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', iso, scope, sha256Hex(canonicalRequest)].join('\n')
  const dateKey = hmac(`AWS4${input.config.secretKey}`, datestamp)
  const regionKey = hmac(dateKey, input.config.region)
  const serviceKey = hmac(regionKey, 's3')
  const signingKey = hmac(serviceKey, 'aws4_request')
  const signature = hmacHex(signingKey, stringToSign)
  const authorization = `AWS4-HMAC-SHA256 Credential=${input.config.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const timeout = AbortSignal.timeout(input.timeoutMs)
  const response = await input.fetch(endpoint.toString(), {
    method: 'GET',
    redirect: 'error',
    headers: {
      Authorization: authorization,
      'x-amz-content-sha256': EMPTY_SHA256,
      'x-amz-date': iso,
    },
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  })
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new ArtifactStorageError(response.status, `Operation result read failed with HTTP ${response.status}`)
  }
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  let ended = false
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) {
        ended = true
        break
      }
      total += part.value.byteLength
      if (total > input.maxBytes) {
        throw new ArtifactVerificationError('Operation result exceeds configured byte budget')
      }
      chunks.push(part.value)
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

export const operationResultObjectKey = (scope: RunArtifactScope, refId: string) => {
  const key = `${runScopedArtifactPrefix(scope)}operations/${refId}.bin`
  if (!isRunScopedArtifactKey(key, scope)) {
    throw new AgentRunOperationError(400, 'invalid_arguments', 'Invalid operation result artifact scope')
  }
  return key
}

export const createS3OperationResultStore = (options: {
  kube: Pick<KubernetesClient, 'get'>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  maxBytes?: number
  timeoutMs?: number
}): OperationResultStore => {
  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const maxBytes = options.maxBytes ?? MAX_OPERATION_RESULT_BYTES
  const timeoutMs = options.timeoutMs ?? 15_000

  const resolveConfig = async (namespace: string) => {
    try {
      return await readNamespaceArtifactStorage(options.kube, namespace, env)
    } catch (error) {
      if (error instanceof ArtifactStorageUnavailableError) {
        throw new AgentRunOperationError(503, 'storage_unavailable', error.message, undefined, { cause: error })
      }
      throw new AgentRunOperationError(503, 'storage_unavailable', 'Artifact storage is unavailable', undefined, {
        cause: error,
      })
    }
  }

  return {
    put: async ({ scope, operationId, contentType, body, signal }) => {
      if (body.byteLength > maxBytes) {
        throw new AgentRunOperationError(413, 'storage_unavailable', `Operation result exceeds ${maxBytes} bytes`)
      }
      const config = await resolveConfig(scope.namespace)
      const refId = deriveOpaqueResultRefId(scope.uid, operationId)
      const key = operationResultObjectKey(scope, refId)
      const bodySha256 = sha256Hex(body)
      try {
        const receipt = await putAndVerifyS3Object({
          config,
          key,
          body,
          bodySha256,
          expectedSha256: bodySha256,
          ifNoneMatch: '*',
          maxBytes,
          fetch: fetchImpl,
          now: now(),
          timeoutMs,
          signal,
        })
        return opaqueResultRefSchema.parse({
          refId,
          sha256: receipt.sha256,
          bytes: receipt.bytes,
          contentType,
          verifiedReadback: true,
        })
      } catch (error) {
        if (error instanceof ArtifactConflictError) {
          throw new AgentRunOperationError(
            409,
            'idempotency_conflict',
            'Stored operation result already exists with different content',
            undefined,
            { cause: error },
          )
        }
        if (error instanceof ArtifactVerificationError || error instanceof ArtifactStorageError) {
          throw new AgentRunOperationError(
            502,
            'storage_unavailable',
            'Operation result upload or SHA-256 readback failed',
            undefined,
            { cause: error },
          )
        }
        throw new AgentRunOperationError(503, 'storage_unavailable', 'Operation result storage failed', undefined, {
          cause: error,
        })
      }
    },
    get: async ({ scope, ref, signal }) => {
      const config = await resolveConfig(scope.namespace)
      const key = operationResultObjectKey(scope, ref.refId)
      try {
        const bytes = await readSignedS3ObjectBytes({
          config,
          key,
          maxBytes: Math.min(maxBytes, ref.bytes),
          fetch: fetchImpl,
          now: now(),
          timeoutMs,
          signal,
        })
        if (bytes === null) return { ok: false, reason: 'missing' }
        if (bytes.byteLength !== ref.bytes) return { ok: false, reason: 'size_mismatch' }
        if (sha256Hex(bytes) !== ref.sha256) return { ok: false, reason: 'digest_mismatch' }
        return { ok: true, body: bytes, verified: true }
      } catch (error) {
        if (error instanceof ArtifactVerificationError) {
          return { ok: false, reason: 'size_mismatch' }
        }
        throw new AgentRunOperationError(
          503,
          'storage_unavailable',
          'Operation result storage read failed',
          undefined,
          { cause: error },
        )
      }
    },
  }
}
