import { createHash } from 'node:crypto'

import {
  ArtifactConflictError,
  ArtifactStorageError,
  ArtifactVerificationError,
  putAndVerifyS3Object,
  readS3ObjectBytes,
} from '../../artifact-storage'
import {
  CheckpointVersionConflictError,
  IdentityMismatchError,
  MAX_ARTIFACT_REFS_PER_CHECKPOINT,
  RunCancellingError,
  StaleAttemptError,
  TerminalStateConflictError,
  type AgentRunIdentity,
  type DurableRunCheckpoint,
  type OpaqueResultRef,
  type OpaqueResultRefInput,
  type ProviderCapabilities,
} from '../../durable-execution/contract'
import type { createKubernetesTokenReviewer } from '../../linear-mcp/identity'
import {
  isRunScopedArtifactKey,
  MAX_RUNNER_ARTIFACT_BYTES,
  RUNNER_ARTIFACT_SHA256_HEADER,
  RUNNER_ARTIFACT_SHA256_RE,
  runScopedArtifactPrefix,
} from '../../runner-artifacts'
import { STEERING_AUDIENCE } from '../../steering/schema'
import { loadSteeringRun, STEERING_RUN_RESOURCE, SteeringError } from '../../steering/store'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { getDb, type Db } from '../db'
import { createDurableCheckpointStore, type DurableCheckpointStore } from '../durable-agent-run/checkpoints'
import { parseAttemptGeneration } from '../durable-agent-run/workspace'
import { errorResponse, okResponse } from '../http'
import { createKubernetesClient, type KubernetesClient } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import {
  ArtifactStorageUnavailableError,
  readNamespaceArtifactStorage,
  resolveArtifactAllowedNamespaces,
} from '../run-artifact-storage'
import {
  createSteeringAuthenticator,
  extractRunnerFenceHeaders,
  parseBoundedContentLength,
  steeringBearer,
  steeringTarget,
  verifySteeringRunner,
} from './steering-auth'

export const RUNNER_CHECKPOINT_MAX_BODY_BYTES = 256 * 1024
const CHECKPOINT_READ_TIMEOUT_MS = 15_000
const CHECKPOINT_S3_TIMEOUT_MS = 30_000
const EMPTY_BYTES = new Uint8Array(0)
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const SAFE_CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i
const SESSION_CHECKPOINT_SCHEMA_VERSION = 'agents.proompteng.ai/session-checkpoint/v1' as const
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const SESSION_PROVIDERS = new Set(['agy-cli', 'codex-app-server', 'anypi'] as const)
const SESSION_CHECKPOINT_STATUSES = new Set([
  'idle',
  'starting',
  'running',
  'waiting_for_approval',
  'paused',
  'completed',
  'failed',
  'cancelled',
  'needs_reconciliation',
] as const)
const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  'accesstoken',
  'apikey',
  'arguments',
  'authorization',
  'baseinstructions',
  'content',
  'credentials',
  'developerinstructions',
  'message',
  'messages',
  'modeltext',
  'oauth',
  'output',
  'password',
  'prompt',
  'refreshtoken',
  'response',
  'responsetext',
  'secret',
  'stderr',
  'stdout',
  'systemprompt',
  'text',
  'thinking',
  'token',
])
const FORBIDDEN_CREDENTIAL_PATH_RE =
  /(?:antigravity-oauth-token|\/var\/run\/agy-ultra-session|\/var\/run\/secrets|google_application_credentials|\.codex\/auth\.json|(?:^|\/)auth\.json$|(?:^|\/)models\.json$|credentials\.json)/i
const FORBIDDEN_SECRET_VALUE_RE =
  /(?:\bbearer\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bhf_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|-----BEGIN [A-Z ]+PRIVATE KEY-----)/i

type SessionProviderKind = 'agy-cli' | 'codex-app-server' | 'anypi'
type SessionCheckpointStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting_for_approval'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'needs_reconciliation'

type SessionArtifactReference = {
  readonly ref: string
  readonly sha256: string
  readonly bytes: number
  readonly contentType?: string
  readonly accessScope?: string
}

type SessionCheckpointTurn = {
  readonly operationId: string
  readonly inputDigest: string
  readonly status: string
  readonly resultRef?: SessionArtifactReference
}

type SessionCheckpoint = {
  readonly schemaVersion: typeof SESSION_CHECKPOINT_SCHEMA_VERSION
  readonly provider: SessionProviderKind
  readonly fence: {
    readonly agentRunUid: string
    readonly workspaceUid: string
    readonly attemptGeneration: number
  }
  readonly conversationId?: string
  readonly status: SessionCheckpointStatus
  readonly stateRef?: SessionArtifactReference
  readonly resultRef?: SessionArtifactReference
  readonly currentOperation?: {
    readonly operationId: string
    readonly inputDigest: string
  }
  readonly turns: readonly SessionCheckpointTurn[]
  readonly steering: {
    readonly checkpointAfterSeq: number
    readonly gateSeq: number
    readonly paused: boolean
  }
  readonly refusalReason?: string
  readonly [key: string]: unknown
}

type RunnerCheckpointErrorCode =
  | 'unsafe_checkpoint_payload'
  | 'fence_agent_run_mismatch'
  | 'fence_workspace_mismatch'
  | 'stale_writer_fence'
  | 'checkpoint_conflict'

class RunnerCheckpointValidationError extends Error {
  readonly code: RunnerCheckpointErrorCode

  constructor(code: RunnerCheckpointErrorCode, message: string) {
    super(message)
    this.name = 'RunnerCheckpointValidationError'
    this.code = code
  }
}

const assertSafeArtifactReference = (raw: unknown, label: string): SessionArtifactReference => {
  const ref = asRecord(raw)
  if (!ref || typeof ref.ref !== 'string' || !ref.ref.trim() || ref.ref.length > 512) {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', `${label} requires a non-empty ref`)
  }
  if (FORBIDDEN_CREDENTIAL_PATH_RE.test(ref.ref) || FORBIDDEN_SECRET_VALUE_RE.test(ref.ref)) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      `${label} cannot reference credential paths or contain secret material`,
    )
  }
  if (typeof ref.sha256 !== 'string' || !SHA256_HEX_RE.test(ref.sha256)) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      `${label} requires a lowercase 64-hex sha256`,
    )
  }
  if (typeof ref.bytes !== 'number' || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      `${label} requires a non-negative byte length`,
    )
  }
  return {
    ref: ref.ref,
    sha256: ref.sha256,
    bytes: ref.bytes,
    ...(typeof ref.contentType === 'string' ? { contentType: ref.contentType } : {}),
    ...(typeof ref.accessScope === 'string' ? { accessScope: ref.accessScope } : {}),
  }
}

const scanForForbiddenPayload = (value: unknown, path: string, seen = new Set<unknown>()): void => {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return
  if (typeof value === 'string') {
    if (FORBIDDEN_CREDENTIAL_PATH_RE.test(value) || FORBIDDEN_SECRET_VALUE_RE.test(value)) {
      throw new RunnerCheckpointValidationError(
        'unsafe_checkpoint_payload',
        `Checkpoint field ${path} contains forbidden credential path or secret material`,
      )
    }
    return
  }
  if (typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanForForbiddenPayload(value[i], `${path}[${i}]`, seen)
    }
    return
  }
  for (const [key, nested] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replaceAll('_', '')
    if (FORBIDDEN_CHECKPOINT_KEYS.has(normalizedKey)) {
      throw new RunnerCheckpointValidationError(
        'unsafe_checkpoint_payload',
        `Checkpoint field ${path}.${key} is forbidden in journal-safe checkpoints`,
      )
    }
    scanForForbiddenPayload(nested, `${path}.${key}`, seen)
  }
}

const parseJournalSafeSessionCheckpoint = (raw: unknown): SessionCheckpoint => {
  const checkpoint = asRecord(raw)
  if (!checkpoint) {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'Session checkpoint must be a JSON object')
  }
  if (checkpoint.schemaVersion !== SESSION_CHECKPOINT_SCHEMA_VERSION) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      `Unsupported session checkpoint schemaVersion: ${String(checkpoint.schemaVersion)}`,
    )
  }
  if (typeof checkpoint.provider !== 'string' || !SESSION_PROVIDERS.has(checkpoint.provider as SessionProviderKind)) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      `Unsupported session checkpoint provider: ${String(checkpoint.provider)}`,
    )
  }
  if (
    typeof checkpoint.status !== 'string' ||
    !SESSION_CHECKPOINT_STATUSES.has(checkpoint.status as SessionCheckpointStatus)
  ) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      `Unsupported session checkpoint status: ${String(checkpoint.status)}`,
    )
  }
  const fence = asRecord(checkpoint.fence)
  const agentRunUid = typeof fence?.agentRunUid === 'string' ? fence.agentRunUid.trim() : ''
  const workspaceUid = typeof fence?.workspaceUid === 'string' ? fence.workspaceUid.trim() : ''
  const attemptGeneration = fence?.attemptGeneration
  if (!agentRunUid || !SAFE_ID_RE.test(agentRunUid)) {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'Writer fence requires a valid agentRunUid')
  }
  if (!workspaceUid || !SAFE_ID_RE.test(workspaceUid)) {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'Writer fence requires a valid workspaceUid')
  }
  if (typeof attemptGeneration !== 'number' || !Number.isSafeInteger(attemptGeneration) || attemptGeneration < 1) {
    throw new RunnerCheckpointValidationError(
      'unsafe_checkpoint_payload',
      'Writer fence requires a positive integer attemptGeneration',
    )
  }
  if (checkpoint.stateRef !== undefined) assertSafeArtifactReference(checkpoint.stateRef, 'stateRef')
  if (checkpoint.resultRef !== undefined) assertSafeArtifactReference(checkpoint.resultRef, 'resultRef')
  if (checkpoint.currentOperation !== undefined) {
    const op = asRecord(checkpoint.currentOperation)
    if (!op || typeof op.operationId !== 'string' || !op.operationId.trim()) {
      throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'currentOperation requires operationId')
    }
    if (typeof op.inputDigest !== 'string' || !SHA256_HEX_RE.test(op.inputDigest)) {
      throw new RunnerCheckpointValidationError(
        'unsafe_checkpoint_payload',
        'currentOperation requires a lowercase 64-hex inputDigest',
      )
    }
  }
  if (!Array.isArray(checkpoint.turns)) {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'Checkpoint turns must be an array')
  }
  for (const rawTurn of checkpoint.turns) {
    const turn = asRecord(rawTurn)
    if (
      !turn ||
      typeof turn.operationId !== 'string' ||
      !turn.operationId.trim() ||
      typeof turn.inputDigest !== 'string' ||
      !SHA256_HEX_RE.test(turn.inputDigest)
    ) {
      throw new RunnerCheckpointValidationError(
        'unsafe_checkpoint_payload',
        'Every checkpoint turn requires operationId and lowercase 64-hex inputDigest',
      )
    }
    if (turn.resultRef !== undefined) assertSafeArtifactReference(turn.resultRef, 'turn.resultRef')
  }
  const steering = asRecord(checkpoint.steering)
  if (
    !steering ||
    typeof steering.checkpointAfterSeq !== 'number' ||
    !Number.isSafeInteger(steering.checkpointAfterSeq) ||
    steering.checkpointAfterSeq < 0 ||
    typeof steering.gateSeq !== 'number' ||
    !Number.isSafeInteger(steering.gateSeq) ||
    steering.gateSeq < 0 ||
    typeof steering.paused !== 'boolean'
  ) {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'Checkpoint steering state is invalid')
  }
  if (checkpoint.refusalReason !== undefined && typeof checkpoint.refusalReason !== 'string') {
    throw new RunnerCheckpointValidationError('unsafe_checkpoint_payload', 'Checkpoint refusalReason must be a string')
  }
  scanForForbiddenPayload(checkpoint, 'checkpoint')
  return checkpoint as SessionCheckpoint
}

export type RunnerCheckpointBlobKind = 'state' | 'result'

export type RunnerCheckpointsDependencies = {
  kube: Pick<KubernetesClient, 'get'> & Partial<Pick<KubernetesClient, 'list'>>
  review: ReturnType<typeof createKubernetesTokenReviewer>
  getDb?: () => Db | null
  checkpointStore?: DurableCheckpointStore
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  namespaces?: readonly string[]
  maxBlobBytes?: number
}

const mapProviderCapabilities = (
  provider: SessionProviderKind,
  runRaw: Record<string, unknown>,
): ProviderCapabilities => {
  const providerName = asString(readNested(runRaw, ['spec', 'agentRef', 'name'])) ?? provider
  if (provider === 'codex-app-server') {
    return {
      provider: providerName,
      adapter: 'codex-app-server',
      durableWorkspaceResume: true,
      sessionResume: 'checkpoint_ref',
      perTurnCheckpoints: true,
      steering: 'live_and_boundary',
      supportsReasoningEffortUpdate: true,
      supportsPauseResume: true,
      supportsInterrupt: true,
      verifiableCancellationCleanup: true,
      supportsResumableStepArtifacts: true,
      externalEffectGuarantee: 'unknown_after_interrupt',
    }
  }
  if (provider === 'agy-cli') {
    return {
      provider: providerName,
      adapter: 'agy-cli',
      durableWorkspaceResume: true,
      sessionResume: 'checkpoint_ref',
      perTurnCheckpoints: true,
      steering: 'interrupt_and_boundary',
      supportsReasoningEffortUpdate: false,
      supportsPauseResume: true,
      supportsInterrupt: true,
      verifiableCancellationCleanup: true,
      supportsResumableStepArtifacts: true,
      externalEffectGuarantee: 'unknown_after_interrupt',
    }
  }
  return {
    provider: providerName,
    adapter: 'custom',
    durableWorkspaceResume: true,
    sessionResume: 'checkpoint_ref',
    perTurnCheckpoints: true,
    steering: 'live_and_boundary',
    supportsReasoningEffortUpdate: false,
    supportsPauseResume: true,
    supportsInterrupt: true,
    verifiableCancellationCleanup: true,
    supportsResumableStepArtifacts: true,
    externalEffectGuarantee: 'unknown_after_interrupt',
  }
}

const durableCheckpointPrefix = (scope: { namespace: string; name: string; uid: string }) =>
  `${runScopedArtifactPrefix(scope)}durable/checkpoints/`

const durableSubtreePrefix = (scope: { namespace: string; name: string; uid: string }) =>
  `${runScopedArtifactPrefix(scope)}durable/`

const normalizeContentType = (raw: string | null | undefined, fallback: string) => {
  const candidate = raw?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return SAFE_CONTENT_TYPE_RE.test(candidate) ? candidate : fallback
}

const readBoundedBytes = async (request: Request, maxBytes: number, contentLength: number | null) => {
  const reader = request.body?.getReader()
  if (!reader) {
    if (contentLength !== null && contentLength > 0) {
      throw new SteeringError(400, 'Request body length does not match Content-Length')
    }
    return { body: EMPTY_BYTES, sha256: EMPTY_SHA256 }
  }
  const timeout = AbortSignal.timeout(CHECKPOINT_READ_TIMEOUT_MS)
  const signal = AbortSignal.any([request.signal, timeout])
  const cancel = () => void reader.cancel().catch(() => undefined)
  signal.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  const hash = createHash('sha256')
  let size = 0
  let ended = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const part = await reader.read()
      if (part.done) {
        ended = true
        break
      }
      const chunk = part.value
      const nextSize = size + chunk.byteLength
      if (nextSize > maxBytes) {
        throw new SteeringError(413, `Payload exceeds maximum size of ${maxBytes} bytes`)
      }
      if (contentLength !== null && nextSize > contentLength) {
        throw new SteeringError(400, 'Request body length does not match Content-Length')
      }
      hash.update(chunk)
      if (chunk.byteLength > 0) chunks.push(chunk)
      size = nextSize
    }
    signal.throwIfAborted()
    if (contentLength !== null && size !== contentLength) {
      throw new SteeringError(400, 'Request body length does not match Content-Length')
    }
    return {
      body: size === 0 ? EMPTY_BYTES : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size),
      sha256: hash.digest('hex'),
    }
  } catch (error) {
    if (error instanceof SteeringError) throw error
    if (timeout.aborted) throw new SteeringError(408, 'Request body timed out')
    throw new SteeringError(400, 'Request body could not be read')
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

const selectLatestSessionCheckpointRef = (
  row: DurableRunCheckpoint,
  scope: { namespace: string; name: string; uid: string },
) => {
  const prefix = durableCheckpointPrefix(scope)
  const candidates = [...(row.turn.stateRef ? [row.turn.stateRef] : []), ...[...row.artifactRefs].reverse()]
  return candidates.find((entry) => entry.kind === 'artifact_store' && entry.ref.startsWith(prefix)) ?? null
}

const buildArtifactRefsForCheckpoint = (
  checkpointBlobRef: OpaqueResultRefInput,
  checkpoint: SessionCheckpoint,
  scope: { namespace: string; name: string; uid: string },
): OpaqueResultRefInput[] => {
  const refs: OpaqueResultRefInput[] = [checkpointBlobRef]
  const seen = new Set<string>([checkpointBlobRef.ref])
  const maybePush = (ref: SessionCheckpoint['stateRef']) => {
    if (!ref || seen.has(ref.ref) || !isRunScopedArtifactKey(ref.ref, scope)) return
    seen.add(ref.ref)
    refs.push({
      kind: 'artifact_store',
      ref: ref.ref,
      sha256: ref.sha256,
      bytes: ref.bytes,
      ...(ref.contentType && SAFE_CONTENT_TYPE_RE.test(ref.contentType) ? { contentType: ref.contentType } : {}),
      accessControl: 'agent_run_private',
      verifiedReadback: true,
    })
  }
  maybePush(checkpoint.stateRef)
  maybePush(checkpoint.resultRef)
  return refs.slice(0, MAX_ARTIFACT_REFS_PER_CHECKPOINT)
}

const mapCheckpointTurnStatus = (
  status: SessionCheckpoint['status'],
): 'idle' | 'running' | 'paused' | 'interrupted' | 'completed' | 'failed' => {
  switch (status) {
    case 'idle':
      return 'idle'
    case 'paused':
      return 'paused'
    case 'starting':
    case 'running':
    case 'waiting_for_approval':
      return 'running'
    case 'needs_reconciliation':
    case 'cancelled':
      return 'interrupted'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
  }
}

export const createRunnerCheckpointHandlers = (dependencies: RunnerCheckpointsDependencies) => {
  const { kube, review } = dependencies
  const env = dependencies.env ?? process.env
  const fetchImpl = dependencies.fetch ?? fetch
  const now = dependencies.now ?? (() => new Date())
  const allowedNamespaces = resolveArtifactAllowedNamespaces(env, dependencies.namespaces)
  const maxBlobBytes = dependencies.maxBlobBytes ?? MAX_RUNNER_ARTIFACT_BYTES
  let cachedStore: DurableCheckpointStore | null = dependencies.checkpointStore ?? null

  const resolveStore = (): DurableCheckpointStore => {
    if (cachedStore) return cachedStore
    const db = (dependencies.getDb ?? getDb)()
    if (!db) throw new SteeringError(503, 'Durable checkpoint database is unavailable')
    cachedStore = createDurableCheckpointStore(db, { now })
    return cachedStore
  }

  const authenticateDurableRunner = async (request: Request, rawRunName: string) => {
    if (request.headers.has('origin')) {
      throw new SteeringError(403, 'Browser origin is not allowed')
    }
    const url = new URL(request.url)
    let decodedRunName: string
    try {
      decodedRunName = decodeURIComponent(rawRunName)
    } catch {
      throw new SteeringError(400, 'Invalid durable checkpoint path')
    }
    const target = steeringTarget(decodedRunName, url.searchParams.get('namespace'))
    if (!allowedNamespaces.includes('*') && !allowedNamespaces.includes(target.namespace)) {
      throw new SteeringError(403, 'Namespace is outside controller durable checkpoint scope')
    }
    const token = steeringBearer(request)
    let caller: Awaited<ReturnType<typeof review>>
    try {
      caller = await review(token, STEERING_AUDIENCE)
    } catch {
      throw new SteeringError(503, 'Durable checkpoint could not verify runner identity')
    }
    if (!caller.authenticated || caller.error || !caller.audiences.includes(STEERING_AUDIENCE)) {
      throw new SteeringError(401, 'Invalid runner token')
    }
    const run = await loadSteeringRun(target, (name, namespace) => kube.get(STEERING_RUN_RESOURCE, name, namespace))
    await verifySteeringRunner(
      caller,
      kube,
      run,
      request.headers.get('x-agent-run-uid'),
      extractRunnerFenceHeaders(request.headers),
    )

    const ref = run.status?.runtimeRef
    const workspaceUid = asString(ref?.workspaceUid)?.trim() ?? ''
    const attemptGeneration = parseAttemptGeneration(ref?.attemptGeneration)
    if (!workspaceUid || attemptGeneration === null) {
      throw new SteeringError(403, 'Durable checkpoints require a fenced durable AgentRun')
    }

    const runRaw = asRecord(run.raw) ?? {}
    const specHash = asString(readNested(runRaw, ['status', 'specHash']))?.trim() || hashAgentRunImmutableSpec(runRaw)
    const invocationId = asString(readNested(runRaw, ['status', 'runtimeRef', 'restateInvocationId']))?.trim() ?? null
    const identity: AgentRunIdentity = {
      agentRunUid: run.identity.uid,
      namespace: run.identity.namespace,
      name: run.identity.name,
      specHash,
      workspaceUid,
    }
    return { url, run, runRaw, identity, workspaceUid, attemptGeneration, invocationId }
  }

  const withHeaders = (response: Response) => {
    response.headers.set('cache-control', 'no-store')
    response.headers.set('x-content-type-options', 'nosniff')
    return response
  }

  const handleError = (request: Request, bodyConsumed: boolean, error: unknown): Response => {
    if (!bodyConsumed) {
      void request.body?.cancel().catch(() => undefined)
    }
    if (error instanceof SteeringError) {
      return withHeaders(errorResponse(error.message, error.status))
    }
    if (error instanceof RunnerCheckpointValidationError) {
      const status =
        error.code === 'stale_writer_fence' || error.code === 'checkpoint_conflict'
          ? 409
          : error.code === 'fence_agent_run_mismatch' || error.code === 'fence_workspace_mismatch'
            ? 403
            : 400
      return withHeaders(Response.json({ error: error.code, message: error.message }, { status }))
    }
    if (error instanceof StaleAttemptError) {
      return withHeaders(Response.json({ error: 'stale_writer_fence', message: error.message }, { status: 409 }))
    }
    if (error instanceof CheckpointVersionConflictError) {
      return withHeaders(Response.json({ error: 'checkpoint_conflict', message: error.message }, { status: 409 }))
    }
    if (error instanceof IdentityMismatchError) {
      return withHeaders(Response.json({ error: 'fence_workspace_mismatch', message: error.message }, { status: 403 }))
    }
    if (error instanceof TerminalStateConflictError || error instanceof RunCancellingError) {
      return withHeaders(Response.json({ error: 'checkpoint_conflict', message: error.message }, { status: 409 }))
    }
    if (error instanceof ArtifactConflictError) {
      return withHeaders(errorResponse(error.message, 409))
    }
    if (error instanceof ArtifactVerificationError) {
      return withHeaders(Response.json({ error: 'state_digest_mismatch', message: error.message }, { status: 502 }))
    }
    if (error instanceof ArtifactStorageUnavailableError || error instanceof ArtifactStorageError) {
      return withHeaders(errorResponse(error.message, 503))
    }
    return withHeaders(errorResponse('Durable checkpoint service is unavailable', 503))
  }

  return {
    getCheckpoint: async (request: Request, rawRunName: string): Promise<Response> => {
      try {
        const { run, identity } = await authenticateDurableRunner(request, rawRunName)
        const store = resolveStore()
        const row = await store.getVerifiedCheckpoint(identity)
        if (!row) {
          return withHeaders(okResponse({ ok: true, revision: null, checkpoint: null }))
        }
        const blobRef = selectLatestSessionCheckpointRef(row, run.identity)
        if (!blobRef) {
          return withHeaders(okResponse({ ok: true, revision: String(row.version), checkpoint: null }))
        }
        const storageConfig = await readNamespaceArtifactStorage(kube, run.identity.namespace, env)
        let readback: Awaited<ReturnType<typeof readS3ObjectBytes>>
        try {
          readback = await readS3ObjectBytes({
            config: storageConfig,
            key: blobRef.ref,
            maxBytes: RUNNER_CHECKPOINT_MAX_BODY_BYTES,
            fetch: fetchImpl,
            now: now(),
            timeoutMs: CHECKPOINT_S3_TIMEOUT_MS,
            signal: request.signal,
          })
        } catch (error) {
          if (error instanceof ArtifactStorageError && error.status === 404) {
            return withHeaders(
              Response.json(
                { error: 'missing_state_body', message: `Checkpoint body missing for ${blobRef.ref}` },
                { status: 502 },
              ),
            )
          }
          throw error
        }
        if (readback.sha256 !== blobRef.sha256 || readback.bytes !== blobRef.bytes) {
          return withHeaders(
            Response.json(
              { error: 'state_digest_mismatch', message: `Checkpoint body digest mismatch for ${blobRef.ref}` },
              { status: 502 },
            ),
          )
        }
        let parsed: SessionCheckpoint
        try {
          parsed = parseJournalSafeSessionCheckpoint(JSON.parse(new TextDecoder().decode(readback.body)))
        } catch {
          return withHeaders(
            Response.json(
              { error: 'native_state_corrupted', message: 'Stored session checkpoint is invalid' },
              { status: 502 },
            ),
          )
        }
        return withHeaders(okResponse({ ok: true, revision: String(row.version), checkpoint: parsed }))
      } catch (error) {
        return handleError(request, false, error)
      }
    },

    saveCheckpoint: async (request: Request, rawRunName: string): Promise<Response> => {
      let bodyConsumed = false
      try {
        const contentLength = parseBoundedContentLength(
          request,
          RUNNER_CHECKPOINT_MAX_BODY_BYTES,
          `Checkpoint payload exceeds maximum size of ${RUNNER_CHECKPOINT_MAX_BODY_BYTES} bytes`,
        )
        const { run, runRaw, identity, workspaceUid, attemptGeneration, invocationId } =
          await authenticateDurableRunner(request, rawRunName)
        bodyConsumed = true
        const { body } = await readBoundedBytes(request, RUNNER_CHECKPOINT_MAX_BODY_BYTES, contentLength)
        let rawPayload: unknown
        try {
          rawPayload = JSON.parse(new TextDecoder().decode(body))
        } catch {
          throw new SteeringError(400, 'Checkpoint payload must be valid JSON')
        }
        const payload = asRecord(rawPayload)
        if (!payload || !asRecord(payload.checkpoint)) {
          throw new SteeringError(400, 'Checkpoint request must include a checkpoint object')
        }
        const expectedRevisionRaw = payload.expectedRevision
        if (
          expectedRevisionRaw !== undefined &&
          expectedRevisionRaw !== null &&
          (typeof expectedRevisionRaw !== 'string' || !/^[1-9]\d*$/.test(expectedRevisionRaw))
        ) {
          throw new SteeringError(400, 'expectedRevision must be a positive integer string or null')
        }
        const expectedRevision = typeof expectedRevisionRaw === 'string' ? Number(expectedRevisionRaw) : null

        const checkpoint = parseJournalSafeSessionCheckpoint(payload.checkpoint)

        if (checkpoint.fence.agentRunUid !== run.identity.uid) {
          throw new RunnerCheckpointValidationError(
            'fence_agent_run_mismatch',
            'Checkpoint fence agentRunUid does not match authenticated AgentRun',
          )
        }
        if (checkpoint.fence.workspaceUid !== workspaceUid) {
          throw new RunnerCheckpointValidationError(
            'fence_workspace_mismatch',
            'Checkpoint fence workspaceUid does not match pinned AgentRun workspace',
          )
        }
        if (checkpoint.fence.attemptGeneration !== attemptGeneration) {
          throw new RunnerCheckpointValidationError(
            'stale_writer_fence',
            `Checkpoint fence attemptGeneration ${checkpoint.fence.attemptGeneration} does not match active attempt ${attemptGeneration}`,
          )
        }

        const serializedCheckpoint = new TextEncoder().encode(`${JSON.stringify(checkpoint)}\n`)
        const checkpointSha256 = createHash('sha256').update(serializedCheckpoint).digest('hex')
        const checkpointKey = `${durableCheckpointPrefix(run.identity)}a${attemptGeneration}-${checkpointSha256.slice(0, 16)}.json`
        const storageConfig = await readNamespaceArtifactStorage(kube, run.identity.namespace, env)
        const receipt = await putAndVerifyS3Object({
          config: storageConfig,
          key: checkpointKey,
          body: serializedCheckpoint,
          bodySha256: checkpointSha256,
          expectedSha256: checkpointSha256,
          ifNoneMatch: '*',
          maxBytes: RUNNER_CHECKPOINT_MAX_BODY_BYTES,
          fetch: fetchImpl,
          now: now(),
          timeoutMs: CHECKPOINT_S3_TIMEOUT_MS,
          signal: request.signal,
        })

        const checkpointBlobRef: OpaqueResultRef = {
          kind: 'artifact_store',
          ref: receipt.key,
          sha256: receipt.sha256,
          bytes: receipt.bytes,
          contentType: 'application/json',
          accessControl: 'agent_run_private',
          verifiedReadback: true,
        }
        const artifactRefs = buildArtifactRefsForCheckpoint(checkpointBlobRef, checkpoint, run.identity)
        const store = resolveStore()
        const attemptOwnerId = `attempt-${attemptGeneration}`
        const capabilities = mapProviderCapabilities(checkpoint.provider, runRaw)

        let currentRow = await store.getVerifiedCheckpoint(identity)
        if (!currentRow) {
          if (expectedRevision !== null) {
            throw new CheckpointVersionConflictError(expectedRevision, 0, 'checkpoint')
          }
          const opened = await store.openOrResumeAttempt({
            identity,
            attempt: attemptGeneration,
            attemptOwnerId,
            invocationId,
            capabilities,
          })
          currentRow = opened.checkpoint
        } else if (expectedRevision !== null && currentRow.version !== expectedRevision) {
          throw new CheckpointVersionConflictError(expectedRevision, currentRow.version, 'checkpoint')
        }

        const completedTurns = Math.max(
          currentRow.turn.completedTurns,
          checkpoint.turns.filter((turn) => turn.status === 'completed').length,
        )
        const turnIndex = Math.max(currentRow.turn.turnIndex, checkpoint.turns.length, completedTurns)
        const turnStatus = mapCheckpointTurnStatus(checkpoint.status)
        const paused = checkpoint.steering.paused || checkpoint.status === 'paused'
        const lastAckedSeq = Math.max(currentRow.steering.lastAckedSeq, checkpoint.steering.checkpointAfterSeq)
        const gateSeq = Math.max(currentRow.steering.gateSeq, checkpoint.steering.gateSeq)
        const lastObservedSeq = Math.max(currentRow.steering.lastObservedSeq, lastAckedSeq, gateSeq)

        const turnPatch = {
          turnIndex,
          completedTurns,
          status: turnStatus,
          providerSessionHandle: checkpoint.conversationId ?? currentRow.turn.providerSessionHandle,
          activeOperationId: checkpoint.currentOperation?.operationId ?? currentRow.turn.activeOperationId,
          // Clear turn.stateRef on needs_reconciliation so recovery inspection cannot resume blindly,
          // while preserving checkpointBlobRef inside artifactRefs for inspection/audit.
          stateRef: checkpoint.status === 'needs_reconciliation' ? null : checkpointBlobRef,
        }
        const steeringPatch = {
          lastObservedSeq,
          lastAckedSeq,
          gateSeq,
          paused,
        }

        let updated: DurableRunCheckpoint
        if (checkpoint.status === 'completed' || checkpoint.status === 'failed' || checkpoint.status === 'cancelled') {
          const resultRefInput: OpaqueResultRefInput =
            checkpoint.resultRef && isRunScopedArtifactKey(checkpoint.resultRef.ref, run.identity)
              ? {
                  kind: 'artifact_store',
                  ref: checkpoint.resultRef.ref,
                  sha256: checkpoint.resultRef.sha256,
                  bytes: checkpoint.resultRef.bytes,
                  contentType: normalizeContentType(checkpoint.resultRef.contentType, 'application/json'),
                  accessControl: 'agent_run_private',
                  verifiedReadback: true,
                }
              : checkpointBlobRef
          const committed = await store.commitTerminal({
            identity,
            attempt: attemptGeneration,
            attemptOwnerId,
            expectedVersion: currentRow.version,
            status:
              checkpoint.status === 'completed'
                ? 'succeeded'
                : checkpoint.status === 'cancelled'
                  ? 'cancelled'
                  : 'failed',
            operationId: checkpoint.currentOperation?.operationId ?? null,
            reason: checkpoint.refusalReason ?? null,
            errorCode: checkpoint.refusalReason ?? null,
            resultRef: resultRefInput,
            cleanupVerified: checkpoint.status === 'cancelled',
            processesStopped: checkpoint.status === 'cancelled',
            turn: turnPatch,
            steering: steeringPatch,
            artifactRefs,
          })
          updated = committed.checkpoint
        } else {
          updated = await store.saveCheckpoint({
            scope: { ...identity, attempt: attemptGeneration },
            expectedVersion: currentRow.version,
            attemptOwnerId,
            status: paused ? 'paused' : 'running',
            turn: turnPatch,
            steering: steeringPatch,
            artifactRefs,
          })
        }

        return withHeaders(
          okResponse({
            ok: true,
            revision: String(updated.version),
            checkpoint,
          }),
        )
      } catch (error) {
        return handleError(request, bodyConsumed, error)
      }
    },

    putBlob: async (request: Request, rawRunName: string, kind: RunnerCheckpointBlobKind): Promise<Response> => {
      let bodyConsumed = false
      try {
        const expectedSha256 = request.headers.get(RUNNER_ARTIFACT_SHA256_HEADER)?.trim().toLowerCase() ?? ''
        if (!RUNNER_ARTIFACT_SHA256_RE.test(expectedSha256)) {
          throw new SteeringError(400, `Valid ${RUNNER_ARTIFACT_SHA256_HEADER} header is required`)
        }
        const contentLength = parseBoundedContentLength(
          request,
          maxBlobBytes,
          `Durable ${kind} blob exceeds maximum size of ${maxBlobBytes} bytes`,
        )
        const { run } = await authenticateDurableRunner(request, rawRunName)
        const storageConfig = await readNamespaceArtifactStorage(kube, run.identity.namespace, env)

        bodyConsumed = true
        const { body, sha256: computedSha256 } = await readBoundedBytes(request, maxBlobBytes, contentLength)
        if (computedSha256 !== expectedSha256) {
          throw new SteeringError(400, 'Durable blob body SHA-256 does not match declared header')
        }

        const key = `${durableSubtreePrefix(run.identity)}${kind}/${computedSha256}.bin`
        const receipt = await putAndVerifyS3Object({
          config: storageConfig,
          key,
          body,
          bodySha256: computedSha256,
          expectedSha256,
          ifNoneMatch: '*',
          maxBytes: maxBlobBytes,
          fetch: fetchImpl,
          now: now(),
          timeoutMs: CHECKPOINT_S3_TIMEOUT_MS,
          signal: request.signal,
        })
        const contentType = normalizeContentType(request.headers.get('content-type'), 'application/octet-stream')
        return withHeaders(
          okResponse({
            ok: true,
            ref: {
              ref: receipt.key,
              sha256: receipt.sha256,
              bytes: receipt.bytes,
              contentType,
              accessScope: 'agent_run_private',
            },
          }),
        )
      } catch (error) {
        return handleError(request, bodyConsumed, error)
      }
    },

    getBlob: async (request: Request, rawRunName: string): Promise<Response> => {
      try {
        const { url, run } = await authenticateDurableRunner(request, rawRunName)
        const refKey = url.searchParams.get('ref')?.trim() ?? ''
        if (
          !refKey ||
          !isRunScopedArtifactKey(refKey, run.identity) ||
          !refKey.startsWith(durableSubtreePrefix(run.identity))
        ) {
          throw new SteeringError(403, 'Requested durable blob reference is outside this AgentRun durable scope')
        }
        const storageConfig = await readNamespaceArtifactStorage(kube, run.identity.namespace, env)
        let readback: Awaited<ReturnType<typeof readS3ObjectBytes>>
        try {
          readback = await readS3ObjectBytes({
            config: storageConfig,
            key: refKey,
            maxBytes: maxBlobBytes,
            fetch: fetchImpl,
            now: now(),
            timeoutMs: CHECKPOINT_S3_TIMEOUT_MS,
            signal: request.signal,
          })
        } catch (error) {
          if (error instanceof ArtifactStorageError && error.status === 404) {
            return withHeaders(errorResponse('Durable blob not found', 404))
          }
          throw error
        }
        const responseBytes =
          readback.body.buffer instanceof ArrayBuffer
            ? new Uint8Array(readback.body.buffer, readback.body.byteOffset, readback.body.byteLength)
            : new Uint8Array(readback.body)
        return withHeaders(
          new Response(responseBytes, {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              [RUNNER_ARTIFACT_SHA256_HEADER]: readback.sha256,
              'content-length': String(readback.bytes),
            },
          }),
        )
      } catch (error) {
        return handleError(request, false, error)
      }
    },
  }
}

let checkpointHandlers: ReturnType<typeof createRunnerCheckpointHandlers> | undefined
let checkpointAuth: ReturnType<typeof createSteeringAuthenticator> | undefined

export const runnerCheckpointHandlers = () =>
  (checkpointHandlers ??= createRunnerCheckpointHandlers({
    kube: createKubernetesClient(),
    review: (token, audience) => (checkpointAuth ??= createSteeringAuthenticator()).review(token, audience),
  }))
