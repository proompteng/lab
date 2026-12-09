import { createHash } from 'node:crypto'

import {
  ArtifactConflictError,
  ArtifactStorageError,
  ArtifactVerificationError,
  putAndVerifyS3Object,
} from '../../artifact-storage'
import type { createKubernetesTokenReviewer } from '../../linear-mcp/identity'
import {
  isRunScopedArtifactKey,
  MAX_RUNNER_ARTIFACT_BYTES,
  RUNNER_ARTIFACT_NAME_RE,
  RUNNER_ARTIFACT_SHA256_HEADER,
  RUNNER_ARTIFACT_SHA256_RE,
  withDerivedRunnerLogKey,
} from '../../runner-artifacts'
import { STEERING_AUDIENCE } from '../../steering/schema'
import { loadSteeringRun, STEERING_RUN_RESOURCE, SteeringError } from '../../steering/store'
import { buildRunSpecContext, resolveRunOutputArtifacts } from '../agents-controller/job-runtime'
import { resolveParameters } from '../agents-controller/run-utils'
import { errorResponse, okResponse } from '../http'
import { createKubernetesClient, RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { parseNamespaceScopeEnv } from '../namespace-scope'
import { asRecord, asString, readNested } from '../primitives'
import { ArtifactStorageUnavailableError, readNamespaceArtifactStorage } from '../run-artifact-storage'
import {
  createSteeringAuthenticator,
  parseBoundedContentLength,
  steeringBearer,
  steeringTarget,
  verifySteeringRunner,
} from './steering-auth'

const UPLOAD_READ_TIMEOUT_MS = 30_000
const UPLOAD_S3_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_CONCURRENT_RUNNER_UPLOADS = 4
export const DEFAULT_MAX_IN_FLIGHT_RUNNER_UPLOAD_BYTES = 32 * 1024 * 1024

const EMPTY_BYTES = new Uint8Array(0)
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

type RunnerArtifactsDependencies = {
  kube: Pick<KubernetesClient, 'get'>
  review: ReturnType<typeof createKubernetesTokenReviewer>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  namespaces?: readonly string[]
  maxBytes?: number
  maxConcurrentUploads?: number
  maxInFlightBytes?: number
}

const resolveAllowedNamespaces = (env: NodeJS.ProcessEnv, explicit?: readonly string[]) => {
  if (explicit) return explicit
  const fallbackNamespace = env.AGENTS_NAMESPACE?.trim() || 'agents'
  return parseNamespaceScopeEnv(
    'AGENTS_CONTROLLER_NAMESPACES',
    { fallback: [fallbackNamespace], label: 'runner artifacts' },
    env,
  )
}

const resolveActiveRunParameters = (
  runRaw: Record<string, unknown>,
  runtimeRef: Record<string, unknown> | undefined,
) => {
  const base = resolveParameters(runRaw)
  if (asString(runtimeRef?.type) !== 'workflow') return base
  const jobUid = asString(runtimeRef?.uid)
  if (!jobUid) return base
  const statusSteps = readNested(runRaw, ['status', 'workflow', 'steps'])
  const specSteps = readNested(runRaw, ['spec', 'workflow', 'steps'])
  if (!Array.isArray(statusSteps) || !Array.isArray(specSteps)) return base
  const activeStep = statusSteps.map(asRecord).find((step) => asString(readNested(step, ['jobRef', 'uid'])) === jobUid)
  const stepName = asString(activeStep?.name)
  if (!stepName) return base
  const specStep = specSteps.map(asRecord).find((step) => asString(step?.name) === stepName)
  const stepParamsRecord = asRecord(specStep?.parameters)
  if (!stepParamsRecord) return base
  const merged = { ...base }
  for (const [key, value] of Object.entries(stepParamsRecord)) {
    if (typeof value === 'string') merged[key] = value
  }
  return merged
}

const assembleChunks = (chunks: Uint8Array[], size: number): Uint8Array => {
  if (size === 0) return EMPTY_BYTES
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(size)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    out.set(chunk, offset)
    offset += chunk.byteLength
    chunks[i] = EMPTY_BYTES
  }
  chunks.length = 0
  return out
}

const readBoundedBody = async (request: Request, maxBytes: number, contentLength: number | null) => {
  const reader = request.body?.getReader()
  if (!reader) {
    if (contentLength !== null && contentLength > 0) {
      throw new SteeringError(400, 'Artifact upload body length does not match Content-Length')
    }
    return { body: EMPTY_BYTES, sha256: EMPTY_SHA256 }
  }
  const timeout = AbortSignal.timeout(UPLOAD_READ_TIMEOUT_MS)
  const signal = AbortSignal.any([request.signal, timeout])
  const cancel = () => void reader.cancel().catch(() => undefined)
  signal.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  let fixedBuffer: Uint8Array<ArrayBuffer> | null = null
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
        throw new SteeringError(413, `Artifact exceeds maximum size of ${maxBytes} bytes`)
      }
      if (contentLength !== null && nextSize > contentLength) {
        throw new SteeringError(400, 'Artifact upload body length does not match Content-Length')
      }
      hash.update(chunk)
      if (contentLength !== null) {
        if (chunk.byteLength > 0) {
          // Allocate the single target buffer only once bytes arrive so aborted headers cannot pin memory.
          fixedBuffer ??= new Uint8Array(contentLength)
          fixedBuffer.set(chunk, size)
        }
      } else if (chunk.byteLength > 0) {
        chunks.push(chunk)
      }
      size = nextSize
    }
    signal.throwIfAborted()
    if (contentLength !== null && size !== contentLength) {
      throw new SteeringError(400, 'Artifact upload body length does not match Content-Length')
    }
    return {
      body: fixedBuffer ?? assembleChunks(chunks, size),
      sha256: hash.digest('hex'),
    }
  } catch (error) {
    if (error instanceof SteeringError) throw error
    if (timeout.aborted) throw new SteeringError(408, 'Artifact upload request timed out')
    throw new SteeringError(400, 'Artifact upload body could not be read')
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

export const createRunnerArtifactHandlers = (dependencies: RunnerArtifactsDependencies) => {
  const { kube, review } = dependencies
  const env = dependencies.env ?? process.env
  const fetchImpl = dependencies.fetch ?? fetch
  const now = dependencies.now ?? (() => new Date())
  const allowedNamespaces = resolveAllowedNamespaces(env, dependencies.namespaces)
  const maxBytes = dependencies.maxBytes ?? MAX_RUNNER_ARTIFACT_BYTES
  const maxConcurrentUploads = Math.max(1, dependencies.maxConcurrentUploads ?? DEFAULT_MAX_CONCURRENT_RUNNER_UPLOADS)
  const maxInFlightBytes = Math.max(
    maxBytes,
    dependencies.maxInFlightBytes ?? DEFAULT_MAX_IN_FLIGHT_RUNNER_UPLOAD_BYTES,
  )
  let activeUploads = 0
  let inFlightBytes = 0

  return {
    upload: async (request: Request, rawRunName: string, rawArtifactName: string): Promise<Response> => {
      let bodyConsumed = false
      const finalize = (response: Response) => {
        if (!bodyConsumed) {
          void request.body?.cancel().catch(() => undefined)
        }
        response.headers.set('cache-control', 'no-store')
        response.headers.set('x-content-type-options', 'nosniff')
        return response
      }
      try {
        if (request.headers.has('origin')) {
          return finalize(errorResponse('Browser origin is not allowed', 403))
        }
        const url = new URL(request.url)
        let decodedRunName: string
        let decodedArtifactName: string
        try {
          decodedRunName = decodeURIComponent(rawRunName)
          decodedArtifactName = decodeURIComponent(rawArtifactName)
        } catch {
          return finalize(errorResponse('Invalid artifact upload path', 400))
        }
        const target = steeringTarget(decodedRunName, url.searchParams.get('namespace'))
        if (!RUNNER_ARTIFACT_NAME_RE.test(decodedArtifactName)) {
          return finalize(errorResponse('Invalid artifact name', 400))
        }
        if (!allowedNamespaces.includes('*') && !allowedNamespaces.includes(target.namespace)) {
          return finalize(errorResponse('Namespace is outside controller artifact scope', 403))
        }
        const expectedSha256 = request.headers.get(RUNNER_ARTIFACT_SHA256_HEADER)?.trim().toLowerCase() ?? ''
        if (!RUNNER_ARTIFACT_SHA256_RE.test(expectedSha256)) {
          return finalize(errorResponse(`Valid ${RUNNER_ARTIFACT_SHA256_HEADER} header is required`, 400))
        }
        const contentLength = parseBoundedContentLength(
          request,
          maxBytes,
          `Artifact exceeds maximum size of ${maxBytes} bytes`,
          'Invalid artifact Content-Length header',
        )
        const token = steeringBearer(request)

        const reservedBytes = contentLength ?? maxBytes
        if (activeUploads >= maxConcurrentUploads || inFlightBytes + reservedBytes > maxInFlightBytes) {
          const busy = finalize(errorResponse('Artifact upload concurrency budget reached; retry shortly', 429))
          busy.headers.set('retry-after', '1')
          return busy
        }

        activeUploads += 1
        inFlightBytes += reservedBytes
        try {
          let caller: Awaited<ReturnType<typeof review>>
          try {
            caller = await review(token, STEERING_AUDIENCE)
          } catch {
            return finalize(errorResponse('Artifact upload could not verify runner identity', 503))
          }
          if (!caller.authenticated || caller.error || !caller.audiences.includes(STEERING_AUDIENCE)) {
            return finalize(errorResponse('Invalid runner token', 401))
          }

          let run: Awaited<ReturnType<typeof loadSteeringRun>>
          try {
            run = await loadSteeringRun(target, (name, namespace) => kube.get(STEERING_RUN_RESOURCE, name, namespace))
            await verifySteeringRunner(caller, kube, run, request.headers.get('x-agent-run-uid'))
          } catch (error) {
            if (error instanceof SteeringError) return finalize(errorResponse(error.message, error.status))
            return finalize(errorResponse('Artifact upload could not verify AgentRun ownership', 503))
          }

          const runRaw = asRecord(run.raw) ?? {}
          const agentName = asString(readNested(runRaw, ['spec', 'agentRef', 'name']))?.trim()
          if (!agentName) {
            return finalize(errorResponse('AgentRun is missing agentRef', 403))
          }
          let agent: Record<string, unknown> | null
          let provider: Record<string, unknown> | null
          try {
            agent = await kube.get(RESOURCE_MAP.Agent, agentName, target.namespace)
            const providerName = asString(readNested(agent, ['spec', 'providerRef', 'name']))?.trim()
            provider =
              agent && !readNested(agent, ['metadata', 'deletionTimestamp']) && providerName
                ? await kube.get(RESOURCE_MAP.AgentProvider, providerName, target.namespace)
                : null
          } catch {
            return finalize(errorResponse('Artifact upload could not resolve AgentProvider configuration', 503))
          }
          if (!agent || !provider || readNested(provider, ['metadata', 'deletionTimestamp'])) {
            return finalize(errorResponse('AgentProvider for this AgentRun is unavailable', 403))
          }

          const parameters = resolveActiveRunParameters(runRaw, asRecord(run.status?.runtimeRef) ?? undefined)
          const context = buildRunSpecContext(
            runRaw,
            agent,
            {},
            parameters,
            null,
            asRecord(readNested(runRaw, ['status', 'vcs'])),
          )
          let declaredKey: string | null = null
          try {
            const { declaredArtifacts } = resolveRunOutputArtifacts(asRecord(provider.spec) ?? {}, context, parameters)
            const authorizedArtifacts = withDerivedRunnerLogKey(
              declaredArtifacts.map((entry) => ({
                name: asString(entry.name) ?? '',
                path: asString(entry.path) ?? undefined,
                key: asString(entry.key) ?? undefined,
                url: asString(entry.url) ?? undefined,
              })),
              true,
            )
            const match = authorizedArtifacts.find((entry) => entry.name === decodedArtifactName)
            const candidateKey = match?.key?.trim() ?? ''
            if (candidateKey && isRunScopedArtifactKey(candidateKey, run.identity)) {
              declaredKey = candidateKey
            }
          } catch {
            return finalize(errorResponse('AgentRun artifact declaration is invalid', 403))
          }
          if (!declaredKey) {
            return finalize(errorResponse(`Artifact "${decodedArtifactName}" is not authorized for this AgentRun`, 403))
          }

          let storageConfig: Awaited<ReturnType<typeof readNamespaceArtifactStorage>>
          try {
            storageConfig = await readNamespaceArtifactStorage(kube, target.namespace, env)
          } catch (error) {
            if (error instanceof ArtifactStorageUnavailableError) {
              return finalize(errorResponse(error.message, 503))
            }
            return finalize(errorResponse('Artifact storage is unavailable', 503))
          }

          bodyConsumed = true
          const { body, sha256: computedSha256 } = await readBoundedBody(request, maxBytes, contentLength)
          if (computedSha256 !== expectedSha256) {
            return finalize(errorResponse('Artifact body SHA-256 does not match declared header', 400))
          }

          try {
            const receipt = await putAndVerifyS3Object({
              config: storageConfig,
              key: declaredKey,
              body,
              bodySha256: computedSha256,
              expectedSha256,
              ifNoneMatch: '*',
              maxBytes,
              fetch: fetchImpl,
              now: now(),
              timeoutMs: UPLOAD_S3_TIMEOUT_MS,
              signal: request.signal,
            })
            return finalize(
              okResponse({
                ok: true,
                artifact: {
                  name: decodedArtifactName,
                  ...receipt,
                },
              }),
            )
          } catch (error) {
            if (error instanceof ArtifactConflictError) {
              return finalize(errorResponse(error.message, 409))
            }
            if (error instanceof ArtifactVerificationError) {
              return finalize(errorResponse('Artifact readback SHA-256 verification failed', 502))
            }
            if (error instanceof ArtifactStorageError) {
              return finalize(errorResponse('Artifact storage upload or readback failed', 503))
            }
            return finalize(errorResponse('Artifact storage is unavailable', 503))
          }
        } finally {
          activeUploads -= 1
          inFlightBytes -= reservedBytes
        }
      } catch (error) {
        if (error instanceof SteeringError) {
          return finalize(errorResponse(error.message, error.status))
        }
        return finalize(errorResponse('Artifact upload is unavailable', 503))
      }
    },
  }
}

let artifactHandlers: ReturnType<typeof createRunnerArtifactHandlers> | undefined
let artifactAuth: ReturnType<typeof createSteeringAuthenticator> | undefined

export const runnerArtifactHandlers = () =>
  (artifactHandlers ??= createRunnerArtifactHandlers({
    kube: createKubernetesClient(),
    review: (token, audience) => (artifactAuth ??= createSteeringAuthenticator()).review(token, audience),
  }))
