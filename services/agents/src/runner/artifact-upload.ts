import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'

import {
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
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw new Error(`artifact staging path is not a regular file: ${filePath}`)
    }
    if (stats.size > MAX_RUNNER_ARTIFACT_BYTES) {
      throw new Error(`artifact exceeds maximum size of ${MAX_RUNNER_ARTIFACT_BYTES} bytes: ${filePath}`)
    }
    const body = await handle.readFile({ signal })
    if (body.byteLength > MAX_RUNNER_ARTIFACT_BYTES) {
      throw new Error(`artifact exceeds maximum size of ${MAX_RUNNER_ARTIFACT_BYTES} bytes: ${filePath}`)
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
    // Read the kubelet-rotated Pod-bound token on demand; never log it or follow redirects.
    const token = (await readFile(transport.tokenPath, { encoding: 'utf8', signal: deadline })).trim()
    if (!token) {
      throw new Error(`runner artifact upload token at ${transport.tokenPath} is empty`)
    }
    const uploadUrl = new URL(
      runnerArtifactUploadPath(transport.runName, transport.namespace, artifact.name),
      transport.baseUrl,
    )
    const response = await fetchImpl(uploadUrl, {
      method: 'PUT',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
        'x-agent-run-uid': transport.runUid,
        [RUNNER_ARTIFACT_SHA256_HEADER]: sha256,
      },
      body: new Uint8Array(body).buffer,
      signal: deadline,
    })
    if (!response.ok) {
      const detail = await readErrorDetail(response)
      throw new Error(
        `runner artifact upload failed for ${artifact.name}: HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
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
  const config = resolveArtifactUploadConfig(env)
  if (!config) {
    const transport = resolveRunnerArtifactTransportConfig(env)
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
