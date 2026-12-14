import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  ArtifactUploadConfigurationError,
  normalizeArtifactKey,
  putS3Object,
  resolveArtifactUploadConfig,
  type ArtifactUploadOptions,
} from '../artifact-storage'
import {
  isForbiddenStagingPath,
  isSafeArtifactStagingPath,
  MAX_RUNNER_ARTIFACT_BYTES,
  RUNNER_ARTIFACT_SHA256_HEADER,
  runnerArtifactUploadPath,
  runnerArtifactUploadResponseSchema,
} from '../runner-artifacts'
import { STEERING_ATTEMPT_GENERATION_HEADER, STEERING_WORKSPACE_UID_HEADER } from '../steering/schema'
import type { AgentProviderOutputArtifact } from './spec'

const RUNNER_UPLOAD_TIMEOUT_MS = 30_000
const MAX_RUNNER_UPLOAD_429_RETRIES = 20
const READ_GROWTH_CHUNK_BYTES = 64 * 1024

const normalizeNonEmpty = (value: string | undefined | null) => value?.trim() || null

type RunnerArtifactTransportConfig = {
  baseUrl: string
  tokenPath: string
  runName: string
  namespace: string
  runUid: string
  workspaceUid?: string
  attemptGeneration?: string
}

const resolveRunnerArtifactTransportConfig = (
  env: Record<string, string | undefined>,
): RunnerArtifactTransportConfig | null => {
  const baseUrl = normalizeNonEmpty(env.AGENTS_STEERING_RUNNER_URL)
  const tokenPath = normalizeNonEmpty(env.AGENTS_STEERING_TOKEN_PATH)
  const runName = normalizeNonEmpty(env.AGENT_RUN_NAME)
  const namespace = normalizeNonEmpty(env.AGENT_RUN_NAMESPACE)
  const runUid = normalizeNonEmpty(env.AGENT_RUN_UID)
  if (!baseUrl || !tokenPath || !runName || !namespace || !runUid) return null
  const workspaceUid = normalizeNonEmpty(env.AGENTS_DURABLE_WORKSPACE_UID) ?? undefined
  const attemptGeneration = normalizeNonEmpty(env.AGENTS_DURABLE_ATTEMPT_GENERATION) ?? undefined
  return { baseUrl, tokenPath, runName, namespace, runUid, workspaceUid, attemptGeneration }
}

const readBoundedHandle = async (
  handle: Awaited<ReturnType<typeof open>>,
  initialSize: number,
  filePath: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => {
  const initial = new Uint8Array(Math.min(Math.max(0, initialSize), MAX_RUNNER_ARTIFACT_BYTES))
  let offset = 0
  while (offset < initial.byteLength) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(initial, offset, initial.byteLength - offset, null)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  if (offset < initial.byteLength) {
    return initial.subarray(0, offset)
  }

  // Probe boundedly beyond stat.size so a concurrently growing file cannot bypass the byte ceiling.
  const extras: Uint8Array[] = []
  let total = offset
  for (;;) {
    signal?.throwIfAborted()
    const remaining = MAX_RUNNER_ARTIFACT_BYTES - total
    const chunk = new Uint8Array(Math.min(READ_GROWTH_CHUNK_BYTES, remaining + 1))
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null)
    if (bytesRead === 0) break
    total += bytesRead
    if (total > MAX_RUNNER_ARTIFACT_BYTES) {
      throw new Error(`artifact exceeds maximum size of ${MAX_RUNNER_ARTIFACT_BYTES} bytes: ${filePath}`)
    }
    extras.push(chunk.subarray(0, bytesRead))
  }
  if (extras.length === 0) return initial

  const merged = new Uint8Array(total)
  merged.set(initial, 0)
  let writeOffset = initial.byteLength
  for (const part of extras) {
    merged.set(part, writeOffset)
    writeOffset += part.byteLength
  }
  return merged
}

const readStagedArtifactFile = async (filePath: string, signal?: AbortSignal) => {
  signal?.throwIfAborted()
  if (!isSafeArtifactStagingPath(filePath)) {
    throw new Error(`artifact staging path is not allowed: ${filePath}`)
  }
  const linkStats = await lstat(filePath)
  if (linkStats.isSymbolicLink()) {
    throw new Error(`artifact staging path cannot be a symlink: ${filePath}`)
  }
  if (!linkStats.isFile()) {
    throw new Error(`artifact staging path is not a regular file: ${filePath}`)
  }
  const resolved = await realpath(filePath)
  if (isForbiddenStagingPath(resolved)) {
    throw new Error(`artifact staging path resolves to a forbidden location: ${filePath}`)
  }
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw new Error(`artifact staging path is not a regular file: ${filePath}`)
    }
    if (stats.dev !== linkStats.dev || stats.ino !== linkStats.ino) {
      throw new Error(`artifact staging file changed while opening: ${filePath}`)
    }
    if (stats.size > MAX_RUNNER_ARTIFACT_BYTES) {
      throw new Error(`artifact exceeds maximum size of ${MAX_RUNNER_ARTIFACT_BYTES} bytes: ${filePath}`)
    }
    const body = await readBoundedHandle(handle, stats.size, filePath, signal)
    const sha256 = createHash('sha256').update(body).digest('hex')
    return { body, sha256 }
  } finally {
    await handle.close()
  }
}

const readErrorDetail = async (response: Response) => {
  try {
    const payload = (await response.json()) as { error?: unknown }
    if (typeof payload?.error === 'string' && payload.error.trim()) return payload.error.trim()
  } catch {
    await response.body?.cancel().catch(() => undefined)
  }
  return null
}

const uploadViaRunnerTransport = async (
  artifacts: AgentProviderOutputArtifact[],
  transport: RunnerArtifactTransportConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<AgentProviderOutputArtifact[]> => {
  const uploaded: AgentProviderOutputArtifact[] = []
  for (const artifact of artifacts) {
    signal?.throwIfAborted()
    const key = normalizeNonEmpty(artifact.key)
    if (!key) {
      uploaded.push(artifact)
      continue
    }
    const path = normalizeNonEmpty(artifact.path)
    if (!path) {
      throw new Error(`outputArtifact ${artifact.name} declares key ${key} but no path`)
    }
    const { body, sha256 } = await readStagedArtifactFile(path, signal)
    const timeout = AbortSignal.timeout(RUNNER_UPLOAD_TIMEOUT_MS)
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    const uploadUrl = new URL(
      runnerArtifactUploadPath(transport.runName, transport.namespace, artifact.name),
      transport.baseUrl,
    )
    let response: Response | null = null
    for (let attempt = 0; attempt <= MAX_RUNNER_UPLOAD_429_RETRIES; attempt++) {
      deadline.throwIfAborted()
      // Read the kubelet-rotated Pod-bound token on demand; never log it or follow redirects.
      const token = (await readFile(transport.tokenPath, { encoding: 'utf8', signal: deadline })).trim()
      if (!token) {
        throw new Error(`runner artifact upload token at ${transport.tokenPath} is empty`)
      }
      response = await fetchImpl(uploadUrl, {
        method: 'PUT',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-agent-run-uid': transport.runUid,
          ...(transport.workspaceUid ? { [STEERING_WORKSPACE_UID_HEADER]: transport.workspaceUid } : {}),
          ...(transport.attemptGeneration ? { [STEERING_ATTEMPT_GENERATION_HEADER]: transport.attemptGeneration } : {}),
          [RUNNER_ARTIFACT_SHA256_HEADER]: sha256,
        },
        body,
        signal: deadline,
      })
      if (response.status !== 429 || attempt === MAX_RUNNER_UPLOAD_429_RETRIES) {
        break
      }
      await response.body?.cancel().catch(() => undefined)
      const backoffMs = Math.min(1_000, 50 * Math.min(attempt + 1, 6)) + Math.floor(Math.random() * 75)
      await sleep(backoffMs, undefined, { signal: deadline })
    }
    if (!response || !response.ok) {
      const detail = response ? await readErrorDetail(response) : null
      throw new Error(
        `runner artifact upload failed for ${artifact.name}: HTTP ${response?.status ?? 0}${detail ? `: ${detail}` : ''}`,
      )
    }
    const parsed = runnerArtifactUploadResponseSchema.safeParse(await response.json())
    if (!parsed.success) {
      throw new Error(`runner artifact upload returned an invalid receipt for ${artifact.name}`)
    }
    const receipt = parsed.data.artifact
    const expectedKey = normalizeArtifactKey(key)
    if (
      receipt.name !== artifact.name ||
      receipt.key !== expectedKey ||
      receipt.sha256 !== sha256 ||
      receipt.bytes !== body.byteLength ||
      receipt.verifiedReadback !== true
    ) {
      throw new Error(`runner artifact readback verification mismatch for ${artifact.name}`)
    }
    uploaded.push({
      ...artifact,
      key: receipt.key,
      url: receipt.url,
      sha256: receipt.sha256,
      bytes: receipt.bytes,
      verifiedReadback: true,
    })
  }
  return uploaded
}

export const uploadOutputArtifacts = async (
  artifacts: AgentProviderOutputArtifact[],
  options: ArtifactUploadOptions = {},
): Promise<AgentProviderOutputArtifact[]> => {
  if (artifacts.length === 0) return []
  const keyed = artifacts.filter((artifact) => normalizeNonEmpty(artifact.key))
  if (keyed.length === 0) return artifacts

  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? fetch
  const transport = resolveRunnerArtifactTransportConfig(env)
  let config: ReturnType<typeof resolveArtifactUploadConfig> = null
  try {
    config = resolveArtifactUploadConfig(env)
  } catch (error) {
    if (error instanceof ArtifactUploadConfigurationError && error.missingCredentials && transport) {
      return uploadViaRunnerTransport(artifacts, transport, fetchImpl, options.signal)
    }
    throw error
  }
  if (!config) {
    if (transport) {
      return uploadViaRunnerTransport(artifacts, transport, fetchImpl, options.signal)
    }
    throw new Error('artifact upload is required for keyed outputArtifacts but no artifact storage config is set')
  }

  const now = options.now ?? (() => new Date())
  const uploaded: AgentProviderOutputArtifact[] = []
  for (const artifact of artifacts) {
    options.signal?.throwIfAborted()
    const key = normalizeNonEmpty(artifact.key)
    if (!key) {
      uploaded.push(artifact)
      continue
    }
    const path = normalizeNonEmpty(artifact.path)
    if (!path) {
      throw new Error(`outputArtifact ${artifact.name} declares key ${key} but no path`)
    }
    const body = await readFile(path, { signal: options.signal })
    await putS3Object({ config, key, body, fetch: fetchImpl, now: now(), signal: options.signal })
    uploaded.push({
      ...artifact,
      key: normalizeArtifactKey(key),
      url: `s3://${config.bucket}/${normalizeArtifactKey(key)}`,
    })
  }
  return uploaded
}
