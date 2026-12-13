import { createHash, createHmac } from 'node:crypto'
import { z } from 'zod'

import {
  ArtifactConflictError,
  ArtifactStorageError,
  ArtifactVerificationError,
  type ArtifactUploadConfig,
  normalizeArtifactKey,
  putAndVerifyS3Object,
} from '../../../artifact-storage'
import {
  isRunScopedArtifactKey,
  MAX_RUNNER_ARTIFACT_BYTES,
  type RunArtifactScope,
  runScopedArtifactPrefix,
} from '../../../runner-artifacts'
import { steeringNamespaceSchema, steeringRunNameSchema } from '../../../steering/schema'
import { stableJsonStringifyForHash } from '../../agents-controller/template-hash'
import {
  CheckpointAccessDeniedError,
  CheckpointBodyMissingError,
  CheckpointDigestMismatchError,
  type CheckpointKind,
  checkpointKindSchema,
  type CheckpointRef,
  checkpointRefIdSchema,
  checkpointRefSchema,
  type EffectClass,
  OperationInputConflictError,
} from './contracts'

const DEFAULT_CHECKPOINT_TIMEOUT_MS = 30_000
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const scopeSchema = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
})

const envelopeSchema = z.strictObject({
  version: z.literal(1),
  scope: scopeSchema,
  refId: checkpointRefIdSchema,
  kind: checkpointKindSchema,
  payload: z.unknown(),
})

const sha256BytesHex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const sha256StringHex = (value: string): string => createHash('sha256').update(value).digest('hex')

const awsEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

const encodeS3Path = (path: string) =>
  path
    .split('/')
    .map((segment) => awsEncode(segment))
    .join('/')
    .replace(/\/+/g, '/')

const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest()
const hmacHex = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest('hex')

const toAmzDates = (date: Date) => {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    datestamp: iso.slice(0, 8),
  }
}

const signingKey = (secretKey: string, datestamp: string, region: string) => {
  const dateKey = hmac(`AWS4${secretKey}`, datestamp)
  const regionKey = hmac(dateKey, region)
  const serviceKey = hmac(regionKey, 's3')
  return hmac(serviceKey, 'aws4_request')
}

const buildS3ObjectUrl = (config: ArtifactUploadConfig, key: string) => {
  const endpoint = new URL(config.endpoint)
  const basePath = endpoint.pathname === '/' ? '' : endpoint.pathname.replace(/\/$/, '')
  const canonicalUri = encodeS3Path(`${basePath}/${config.bucket}/${key}`)
  endpoint.pathname = canonicalUri
  endpoint.search = ''
  return { url: endpoint.toString(), canonicalUri, host: endpoint.host }
}

const validateScope = (scope: RunArtifactScope): RunArtifactScope => {
  const parsed = scopeSchema.safeParse(scope)
  if (!parsed.success) {
    throw new CheckpointAccessDeniedError('Invalid AgentRun artifact access scope')
  }
  return parsed.data
}

export const deriveManagedCheckpointKey = (scope: RunArtifactScope, kind: CheckpointKind, refId: string): string => {
  const validScope = validateScope(scope)
  const validKind = checkpointKindSchema.parse(kind)
  const validRefId = checkpointRefIdSchema.parse(refId)
  const key = normalizeArtifactKey(`${runScopedArtifactPrefix(validScope)}managed/${validKind}/${validRefId}.json`)
  if (!isRunScopedArtifactKey(key, validScope)) {
    throw new CheckpointAccessDeniedError('Derived checkpoint key escapes AgentRun scope')
  }
  return key
}

const encodeEnvelope = (scope: RunArtifactScope, kind: CheckpointKind, refId: string, payload: unknown): Uint8Array => {
  const encoded = stableJsonStringifyForHash({
    version: 1,
    scope,
    refId,
    kind,
    payload,
  })
  return new TextEncoder().encode(encoded)
}

const verifyAndDecodeEnvelope = <T>(rawBytes: Uint8Array, scope: RunArtifactScope, ref: CheckpointRef): T => {
  if (rawBytes.byteLength !== ref.bytes) {
    throw new CheckpointDigestMismatchError(
      ref.refId,
      `Checkpoint ${ref.refId} byte length mismatch: expected ${ref.bytes}, got ${rawBytes.byteLength}`,
    )
  }
  const actualSha256 = sha256BytesHex(rawBytes)
  if (actualSha256 !== ref.sha256) {
    throw new CheckpointDigestMismatchError(
      ref.refId,
      `Checkpoint ${ref.refId} SHA-256 mismatch: expected ${ref.sha256}, got ${actualSha256}`,
    )
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes))
  } catch {
    throw new CheckpointDigestMismatchError(ref.refId, `Checkpoint ${ref.refId} body is not valid UTF-8 JSON`)
  }
  const parsed = envelopeSchema.safeParse(decoded)
  if (!parsed.success) {
    throw new CheckpointDigestMismatchError(ref.refId, `Checkpoint ${ref.refId} envelope failed schema validation`)
  }
  if (
    parsed.data.scope.namespace !== scope.namespace ||
    parsed.data.scope.name !== scope.name ||
    parsed.data.scope.uid !== scope.uid
  ) {
    throw new CheckpointAccessDeniedError(`Checkpoint ${ref.refId} belongs to another AgentRun scope`)
  }
  if (parsed.data.refId !== ref.refId || parsed.data.kind !== ref.kind) {
    throw new CheckpointDigestMismatchError(ref.refId, `Checkpoint ${ref.refId} metadata mismatch`)
  }
  return parsed.data.payload as T
}

export interface ManagedCheckpointStore {
  put<T>(
    scope: RunArtifactScope,
    input: { refId: string; kind: CheckpointKind; payload: T },
    signal?: AbortSignal,
  ): Promise<CheckpointRef>
  read<T>(scope: RunArtifactScope, ref: CheckpointRef, signal?: AbortSignal): Promise<T>
  verifyExists(scope: RunArtifactScope, ref: CheckpointRef, signal?: AbortSignal): Promise<void>
}

const getS3ObjectBytes = async (input: {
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
  const { amzDate, datestamp } = toAmzDates(input.now)
  const { url, canonicalUri, host } = buildS3ObjectUrl(input.config, key)
  const signedHeaderEntries: Array<[string, string]> = [
    ['host', host],
    ['x-amz-content-sha256', EMPTY_SHA256],
    ['x-amz-date', amzDate],
  ]
  const signedHeaders = signedHeaderEntries.map(([name]) => name).join(';')
  const canonicalHeaders = `${signedHeaderEntries.map(([name, value]) => `${name}:${value}`).join('\n')}\n`
  const canonicalRequest = ['GET', canonicalUri, '', canonicalHeaders, signedHeaders, EMPTY_SHA256].join('\n')
  const scope = `${datestamp}/${input.config.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256StringHex(canonicalRequest)].join('\n')
  const signature = hmacHex(signingKey(input.config.secretKey, datestamp, input.config.region), stringToSign)
  const authorization = [
    `AWS4-HMAC-SHA256 Credential=${input.config.accessKey}/${scope}`,
    `SignedHeaders=${signedHeaders}`,
    `Signature=${signature}`,
  ].join(', ')

  const timeout = AbortSignal.timeout(input.timeoutMs)
  const response = await input.fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers: {
      Authorization: authorization,
      'x-amz-content-sha256': EMPTY_SHA256,
      'x-amz-date': amzDate,
    },
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  })

  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined)
    throw new ArtifactStorageError(
      response.status,
      `checkpoint read failed for s3://${input.config.bucket}/${key}: HTTP ${response.status}`,
    )
  }

  const contentLengthHeader = response.headers.get('content-length')?.trim()
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader) && Number(contentLengthHeader) > input.maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new ArtifactVerificationError('checkpoint readback exceeds its byte budget')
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
        throw new ArtifactVerificationError('checkpoint readback exceeds its byte budget')
      }
      chunks.push(part.value)
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export const createS3ManagedCheckpointStore = (options: {
  resolveConfig: (namespace: string) => Promise<ArtifactUploadConfig>
  fetch?: typeof fetch
  now?: () => Date
  maxBytes?: number
  timeoutMs?: number
}): ManagedCheckpointStore => {
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const maxBytes = options.maxBytes ?? MAX_RUNNER_ARTIFACT_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECKPOINT_TIMEOUT_MS

  const store: ManagedCheckpointStore = {
    put: async (scope, input, signal) => {
      const validScope = validateScope(scope)
      const validKind = checkpointKindSchema.parse(input.kind)
      const validRefId = checkpointRefIdSchema.parse(input.refId)
      const key = deriveManagedCheckpointKey(validScope, validKind, validRefId)
      const body = encodeEnvelope(validScope, validKind, validRefId, input.payload)
      if (body.byteLength < 1 || body.byteLength > maxBytes) {
        throw new ArtifactVerificationError(`Checkpoint ${validRefId} exceeds byte budget (${maxBytes})`)
      }
      const expectedSha256 = sha256BytesHex(body)
      const config = await options.resolveConfig(validScope.namespace)
      const receipt = await putAndVerifyS3Object({
        config,
        key,
        body,
        bodySha256: expectedSha256,
        expectedSha256,
        ifNoneMatch: '*',
        maxBytes,
        fetch: fetchImpl,
        now: now(),
        timeoutMs,
        signal,
      })
      return checkpointRefSchema.parse({
        version: 1,
        refId: validRefId,
        kind: validKind,
        sha256: receipt.sha256,
        bytes: receipt.bytes,
        contentType: 'application/json',
        verifiedReadback: true,
      })
    },
    read: async (scope, ref, signal) => {
      const validScope = validateScope(scope)
      const validRef = checkpointRefSchema.parse(ref)
      const key = deriveManagedCheckpointKey(validScope, validRef.kind, validRef.refId)
      const config = await options.resolveConfig(validScope.namespace)
      let bytes: Uint8Array | null
      try {
        bytes = await getS3ObjectBytes({
          config,
          key,
          maxBytes: Math.min(maxBytes, validRef.bytes),
          fetch: fetchImpl,
          now: now(),
          timeoutMs,
          signal,
        })
      } catch (error) {
        if (error instanceof ArtifactVerificationError) {
          throw new CheckpointDigestMismatchError(validRef.refId, error.message)
        }
        throw error
      }
      if (bytes === null) {
        throw new CheckpointBodyMissingError(validRef.refId)
      }
      return verifyAndDecodeEnvelope(bytes, validScope, validRef)
    },
    verifyExists: async (scope, ref, signal) => {
      await store.read(scope, ref, signal)
    },
  }
  return store
}

export interface InMemoryManagedCheckpointStore extends ManagedCheckpointStore {
  deleteRaw(scope: RunArtifactScope, ref: CheckpointRef): boolean
  corruptRaw(scope: RunArtifactScope, ref: CheckpointRef, replacement: Uint8Array): void
  keys(): string[]
}

export const createInMemoryManagedCheckpointStore = (options?: {
  maxBytes?: number
}): InMemoryManagedCheckpointStore => {
  const maxBytes = options?.maxBytes ?? MAX_RUNNER_ARTIFACT_BYTES
  const objects = new Map<string, Uint8Array>()

  const store: InMemoryManagedCheckpointStore = {
    put: async (scope, input) => {
      const validScope = validateScope(scope)
      const validKind = checkpointKindSchema.parse(input.kind)
      const validRefId = checkpointRefIdSchema.parse(input.refId)
      const key = deriveManagedCheckpointKey(validScope, validKind, validRefId)
      const body = encodeEnvelope(validScope, validKind, validRefId, input.payload)
      if (body.byteLength < 1 || body.byteLength > maxBytes) {
        throw new ArtifactVerificationError(`Checkpoint ${validRefId} exceeds byte budget (${maxBytes})`)
      }
      const sha256 = sha256BytesHex(body)
      const existing = objects.get(key)
      if (existing) {
        if (existing.byteLength !== body.byteLength || sha256BytesHex(existing) !== sha256) {
          throw new ArtifactConflictError(
            `Checkpoint ${validRefId} already exists in ${validScope.namespace}/${validScope.name} with different content`,
          )
        }
      } else {
        objects.set(key, new Uint8Array(body))
      }
      // Always read back from the backing map and re-verify SHA-256 before issuing receipt.
      const readback = objects.get(key)
      if (!readback || readback.byteLength !== body.byteLength || sha256BytesHex(readback) !== sha256) {
        throw new ArtifactVerificationError(`Checkpoint ${validRefId} readback verification failed`)
      }
      return checkpointRefSchema.parse({
        version: 1,
        refId: validRefId,
        kind: validKind,
        sha256,
        bytes: readback.byteLength,
        contentType: 'application/json',
        verifiedReadback: true,
      })
    },
    read: async (scope, ref) => {
      const validScope = validateScope(scope)
      const validRef = checkpointRefSchema.parse(ref)
      const key = deriveManagedCheckpointKey(validScope, validRef.kind, validRef.refId)
      const raw = objects.get(key)
      if (!raw) {
        throw new CheckpointBodyMissingError(validRef.refId)
      }
      return verifyAndDecodeEnvelope(raw, validScope, validRef)
    },
    verifyExists: async (scope, ref) => {
      await store.read(scope, ref)
    },
    deleteRaw: (scope, ref) => {
      const key = deriveManagedCheckpointKey(scope, ref.kind, ref.refId)
      return objects.delete(key)
    },
    corruptRaw: (scope, ref, replacement) => {
      const key = deriveManagedCheckpointKey(scope, ref.kind, ref.refId)
      objects.set(key, new Uint8Array(replacement))
    },
    keys: () => [...objects.keys()],
  }
  return store
}

export type ManagedOperationState = 'dispatched' | 'retry_authorized' | 'completed' | 'denied' | 'unknown_outcome'

export type ManagedOperationRecord = {
  agentRunUid: string
  operationId: string
  logicalStepId: string
  kind: 'model' | 'tool'
  toolName?: string
  effectClass?: EffectClass
  inputDigest: string
  workspaceUid: string
  attemptGeneration: number
  state: ManagedOperationState
  responseRef?: CheckpointRef
  decision?: 'final' | 'tool_calls'
  toolCalls?: Array<{
    logicalStepId: string
    operationId: string
    toolName: string
    effectClass: EffectClass
    requiresApproval: boolean
    inputDigest: string
    inputRef: CheckpointRef
  }>
  usage?: {
    inputTokens: number
    cachedInputTokens?: number
    cacheWriteInputTokens?: number
    outputTokens: number
    reasoningOutputTokens?: number
    totalTokens: number
  }
  resultRef?: CheckpointRef
  deniedReasonCode?: 'approval_denied' | 'approval_expired' | 'policy_denied'
  unknownReasonCode?: 'dispatch_outcome_unknown' | 'reconciliation_inconclusive'
  adoptedFromReconciliation?: boolean
}

export type ManagedOperationReservation =
  | { created: true; record: ManagedOperationRecord }
  | { created: false; record: ManagedOperationRecord }

export interface ManagedOperationLedger {
  get(agentRunUid: string, operationId: string): Promise<ManagedOperationRecord | null>
  reserve(input: {
    agentRunUid: string
    operationId: string
    logicalStepId: string
    kind: 'model' | 'tool'
    toolName?: string
    effectClass?: EffectClass
    inputDigest: string
    workspaceUid: string
    attemptGeneration: number
  }): Promise<ManagedOperationReservation>
  markCompleted(
    agentRunUid: string,
    operationId: string,
    update: Partial<
      Pick<
        ManagedOperationRecord,
        'responseRef' | 'decision' | 'toolCalls' | 'usage' | 'resultRef' | 'adoptedFromReconciliation'
      >
    > & { attemptGeneration: number },
  ): Promise<ManagedOperationRecord>
  markDenied(
    agentRunUid: string,
    operationId: string,
    update: {
      resultRef: CheckpointRef
      deniedReasonCode: 'approval_denied' | 'approval_expired' | 'policy_denied'
      attemptGeneration: number
    },
  ): Promise<ManagedOperationRecord>
  markUnknownOutcome(
    agentRunUid: string,
    operationId: string,
    update: {
      unknownReasonCode: 'dispatch_outcome_unknown' | 'reconciliation_inconclusive'
      attemptGeneration: number
    },
  ): Promise<ManagedOperationRecord>
  resetForVerifiedNotStartedRetry(
    agentRunUid: string,
    operationId: string,
    nextAttemptGeneration: number,
  ): Promise<ManagedOperationRecord>
}

const assertRecordMatchesIdentity = (
  existing: ManagedOperationRecord,
  incoming: {
    agentRunUid: string
    operationId: string
    logicalStepId: string
    kind: 'model' | 'tool'
    toolName?: string
    effectClass?: EffectClass
    inputDigest: string
  },
) => {
  if (
    existing.logicalStepId !== incoming.logicalStepId ||
    existing.kind !== incoming.kind ||
    existing.toolName !== incoming.toolName ||
    existing.effectClass !== incoming.effectClass ||
    existing.inputDigest !== incoming.inputDigest
  ) {
    throw new OperationInputConflictError(incoming.agentRunUid, incoming.operationId)
  }
}

export const createInMemoryManagedOperationLedger = (): ManagedOperationLedger => {
  const entries = new Map<string, ManagedOperationRecord>()
  const keyFor = (agentRunUid: string, operationId: string) => `${agentRunUid}\0${operationId}`

  const requireExisting = (agentRunUid: string, operationId: string): ManagedOperationRecord => {
    const record = entries.get(keyFor(agentRunUid, operationId))
    if (!record) {
      throw new Error(`Managed operation ${operationId} for AgentRun ${agentRunUid} was not reserved`)
    }
    return record
  }

  return {
    get: async (agentRunUid, operationId) => {
      const existing = entries.get(keyFor(agentRunUid, operationId))
      return existing ? structuredClone(existing) : null
    },
    reserve: async (input) => {
      const key = keyFor(input.agentRunUid, input.operationId)
      const existing = entries.get(key)
      if (existing) {
        assertRecordMatchesIdentity(existing, input)
        if (existing.state === 'retry_authorized' && existing.attemptGeneration === input.attemptGeneration) {
          const claimed: ManagedOperationRecord = {
            ...existing,
            state: 'dispatched',
          }
          entries.set(key, claimed)
          return { created: true, record: structuredClone(claimed) }
        }
        return { created: false, record: structuredClone(existing) }
      }
      const created: ManagedOperationRecord = {
        agentRunUid: input.agentRunUid,
        operationId: input.operationId,
        logicalStepId: input.logicalStepId,
        kind: input.kind,
        ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
        ...(input.effectClass !== undefined ? { effectClass: input.effectClass } : {}),
        inputDigest: input.inputDigest,
        workspaceUid: input.workspaceUid,
        attemptGeneration: input.attemptGeneration,
        state: 'dispatched',
      }
      entries.set(key, created)
      return { created: true, record: structuredClone(created) }
    },
    markCompleted: async (agentRunUid, operationId, update) => {
      const existing = requireExisting(agentRunUid, operationId)
      const updated: ManagedOperationRecord = {
        ...existing,
        state: 'completed',
        attemptGeneration: Math.max(existing.attemptGeneration, update.attemptGeneration),
        ...(update.responseRef !== undefined ? { responseRef: update.responseRef } : {}),
        ...(update.decision !== undefined ? { decision: update.decision } : {}),
        ...(update.toolCalls !== undefined ? { toolCalls: structuredClone(update.toolCalls) } : {}),
        ...(update.usage !== undefined ? { usage: structuredClone(update.usage) } : {}),
        ...(update.resultRef !== undefined ? { resultRef: update.resultRef } : {}),
        ...(update.adoptedFromReconciliation !== undefined
          ? { adoptedFromReconciliation: update.adoptedFromReconciliation }
          : {}),
      }
      delete updated.unknownReasonCode
      entries.set(keyFor(agentRunUid, operationId), updated)
      return structuredClone(updated)
    },
    markDenied: async (agentRunUid, operationId, update) => {
      const existing = requireExisting(agentRunUid, operationId)
      const updated: ManagedOperationRecord = {
        ...existing,
        state: 'denied',
        attemptGeneration: Math.max(existing.attemptGeneration, update.attemptGeneration),
        resultRef: update.resultRef,
        deniedReasonCode: update.deniedReasonCode,
      }
      delete updated.unknownReasonCode
      entries.set(keyFor(agentRunUid, operationId), updated)
      return structuredClone(updated)
    },
    markUnknownOutcome: async (agentRunUid, operationId, update) => {
      const existing = requireExisting(agentRunUid, operationId)
      const updated: ManagedOperationRecord = {
        ...existing,
        state: 'unknown_outcome',
        attemptGeneration: Math.max(existing.attemptGeneration, update.attemptGeneration),
        unknownReasonCode: update.unknownReasonCode,
      }
      entries.set(keyFor(agentRunUid, operationId), updated)
      return structuredClone(updated)
    },
    resetForVerifiedNotStartedRetry: async (agentRunUid, operationId, nextAttemptGeneration) => {
      const existing = requireExisting(agentRunUid, operationId)
      if (existing.state === 'retry_authorized' && existing.attemptGeneration === nextAttemptGeneration) {
        return structuredClone(existing)
      }
      if (existing.state !== 'unknown_outcome') {
        throw new Error(`Cannot reset operation ${operationId} in state ${existing.state} for retry`)
      }
      if (nextAttemptGeneration <= existing.attemptGeneration) {
        throw new Error('Retry after unknown outcome requires an incremented attemptGeneration')
      }
      const updated: ManagedOperationRecord = {
        ...existing,
        state: 'retry_authorized',
        attemptGeneration: nextAttemptGeneration,
      }
      delete updated.unknownReasonCode
      entries.set(keyFor(agentRunUid, operationId), updated)
      return structuredClone(updated)
    },
  }
}
