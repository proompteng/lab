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
import type { AgentProviderOutputArtifact } from './spec'

const RUNNER_UPLOAD_TIMEOUT_MS = 30_000
const MAX_RUNNER_UPLOAD_429_RETRIES = 20
const READ_GROWTH_CHUNK_BYTES = 64 * 1024
const LOG_TAIL_MARKER_RESERVE_BYTES = 384

export type RunnerArtifactUploadOptions = ArtifactUploadOptions & {
  /**
   * Exact path of the runner-generated `runner-log` file eligible for bounded line-aligned
   * tail upload if the local log exceeds `MAX_RUNNER_ARTIFACT_BYTES`. All other artifacts
   * retain strict full-file byte fidelity and fail closed when oversized.
   */
  boundedTailLogPath?: string
}

const normalizeNonEmpty = (value: string | undefined | null) => value?.trim() || null

type RunnerArtifactTransportConfig = {
  baseUrl: string
  tokenPath: string
  runName: string
  namespace: string
  runUid: string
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
  return { baseUrl, tokenPath, runName, namespace, runUid }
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

const readBoundedLogTail = async (
  handle: Awaited<ReturnType<typeof open>>,
  totalBytes: number,
  now: () => Date,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => {
  const buffer = new Uint8Array(MAX_RUNNER_ARTIFACT_BYTES)
  const tailCapacity = MAX_RUNNER_ARTIFACT_BYTES - LOG_TAIL_MARKER_RESERVE_BYTES
  const readStart = Math.max(0, totalBytes - tailCapacity)
  let totalRead = 0
  while (totalRead < tailCapacity) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(
      buffer,
      LOG_TAIL_MARKER_RESERVE_BYTES + totalRead,
      tailCapacity - totalRead,
      readStart + totalRead,
    )
    if (bytesRead === 0) break
    totalRead += bytesRead
  }

  const dataStart = LOG_TAIL_MARKER_RESERVE_BYTES
  const dataEnd = dataStart + totalRead
  if (readStart === 0) {
    buffer.copyWithin(0, dataStart, dataEnd)
    return buffer.subarray(0, totalRead)
  }

  // Align on the first newline byte (0x0a never appears inside a UTF-8 continuation sequence)
  // so retained JSONL starts on both a valid UTF-8 boundary and a complete event line.
  let firstNewline = -1
  for (let i = dataStart; i < dataEnd; i++) {
    if (buffer[i] === 0x0a) {
      firstNewline = i
      break
    }
  }
  const tailStart = firstNewline !== -1 ? firstNewline + 1 : dataEnd
  const retainedBytes = dataEnd - tailStart
  const omittedBytes = readStart + (tailStart - dataStart)
  const marker = Buffer.from(
    `${JSON.stringify({
      ts: now().toISOString(),
      component: 'agent-runner',
      event: {
        type: 'runner_log_truncated',
        totalBytes,
        omittedBytes,
        retainedBytes,
        maxBytes: MAX_RUNNER_ARTIFACT_BYTES,
      },
    })}\n`,
    'utf8',
  )
  if (marker.byteLength > LOG_TAIL_MARKER_RESERVE_BYTES) {
    throw new Error('runner log truncation marker exceeds reserved byte budget')
  }
  const bodyStart = tailStart - marker.byteLength
  buffer.set(marker, bodyStart)
  const bodyLength = dataEnd - bodyStart
  if (bodyStart > 0) {
    buffer.copyWithin(0, bodyStart, dataEnd)
  }
  return buffer.subarray(0, bodyLength)
}

const readStagedArtifactFile = async (
  filePath: string,
  options: { signal?: AbortSignal; allowBoundedTail?: boolean; now: () => Date },
) => {
  const { signal, allowBoundedTail = false, now } = options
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
    let body: Uint8Array<ArrayBuffer>
    if (stats.size > MAX_RUNNER_ARTIFACT_BYTES) {
      if (!allowBoundedTail) {
        throw new Error(`artifact exceeds maximum size of ${MAX_RUNNER_ARTIFACT_BYTES} bytes: ${filePath}`)
      }
      body = await readBoundedLogTail(handle, stats.size, now, signal)
    } else {
      body = await readBoundedHandle(handle, stats.size, filePath, signal)
    }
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
  options: { signal?: AbortSignal; boundedTailLogPath?: string; now: () => Date },
): Promise<AgentProviderOutputArtifact[]> => {
  const { signal, boundedTailLogPath, now } = options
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
    const allowBoundedTail =
      artifact.name === 'runner-log' && Boolean(boundedTailLogPath) && path === boundedTailLogPath
    const { body, sha256 } = await readStagedArtifactFile(path, { signal, allowBoundedTail, now })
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
  options: RunnerArtifactUploadOptions = {},
): Promise<AgentProviderOutputArtifact[]> => {
  if (artifacts.length === 0) return []
  const keyed = artifacts.filter((artifact) => normalizeNonEmpty(artifact.key))
  if (keyed.length === 0) return artifacts

  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? (() => new Date())
  const transport = resolveRunnerArtifactTransportConfig(env)
  const transportOptions = {
    signal: options.signal,
    boundedTailLogPath: normalizeNonEmpty(options.boundedTailLogPath) ?? undefined,
    now,
  }
  let config: ReturnType<typeof resolveArtifactUploadConfig> = null
  try {
    config = resolveArtifactUploadConfig(env)
  } catch (error) {
    if (error instanceof ArtifactUploadConfigurationError && error.missingCredentials && transport) {
      return uploadViaRunnerTransport(artifacts, transport, fetchImpl, transportOptions)
    }
    throw error
  }
  if (!config) {
    if (transport) {
      return uploadViaRunnerTransport(artifacts, transport, fetchImpl, transportOptions)
    }
    throw new Error('artifact upload is required for keyed outputArtifacts but no artifact storage config is set')
  }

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
