import { ArtifactStorageError, getS3ObjectTail } from '../artifact-storage'
import {
  isRunScopedArtifactKey,
  MAX_RUNNER_ARTIFACT_BYTES,
  parseDeclaredOutputArtifactsParameter,
  RUNNER_ARTIFACT_PARAM_KEY,
  RUNNER_ARTIFACT_SHA256_RE,
  type RunArtifactScope,
  verifiedRunnerArtifactReceiptSchema,
  type VerifiedArtifactReceipt,
} from '../runner-artifacts'
import { RUNNER_LOG_SUFFIX } from '../runner-telemetry'

import type { KubernetesClient } from './kube-types'
import { asRecord, asString, readNested } from './primitives'
import {
  hasRunArtifactStorage,
  readControllerRetainedArtifactStorage,
  readRunArtifactStorage,
} from './run-artifact-storage'
import type { AgentRunRecord } from './v1/agent-run-store'

export class RetainedRunLogsNotFound extends Error {}

const resolveRunArtifactScope = (
  resource: Record<string, unknown>,
  record: AgentRunRecord,
  namespace: string,
  requestedName?: string,
): RunArtifactScope | null => {
  const resourceName = asString(readNested(resource, ['metadata', 'name']))?.trim() || null
  const externalRunId = asString(record.externalRunId)?.trim() || null
  if (resourceName && externalRunId && resourceName !== externalRunId) return null
  const name = resourceName ?? externalRunId ?? ''
  if (requestedName && name !== requestedName) return null
  const uid = asString(readNested(resource, ['metadata', 'uid']))?.trim() ?? ''
  if (!namespace || !name || !uid) return null
  return { namespace, name, uid }
}

const resolveControllerRetainedLogReceipt = (input: {
  resource: Record<string, unknown>
  record: AgentRunRecord
  scope: RunArtifactScope
  bucket: string
  artifacts: Record<string, unknown>[]
}): VerifiedArtifactReceipt | null => {
  const rawRunnerArtifacts = readNested(input.resource, ['status', 'runner', 'artifacts', 'outputArtifacts'])
  const runnerArtifacts = Array.isArray(rawRunnerArtifacts)
    ? rawRunnerArtifacts.map(asRecord).filter((item): item is Record<string, unknown> => item !== null)
    : []
  const runnerLogEntries = runnerArtifacts.filter((item) => item.name === 'runner-log')
  const verifiedReceipts: VerifiedArtifactReceipt[] = []
  for (const entry of runnerLogEntries) {
    const parsed = verifiedRunnerArtifactReceiptSchema.safeParse(entry)
    if (parsed.success) verifiedReceipts.push(parsed.data)
  }
  if (verifiedReceipts.length === 0) return null
  const receipt = verifiedReceipts[0]!
  if (
    verifiedReceipts.some((entry) => entry.key !== receipt.key || entry.url !== receipt.url) ||
    runnerLogEntries.some((entry) => {
      const entryKey = asString(entry.key)?.trim()
      const entryUrl = asString(entry.url)?.trim()
      return Boolean((entryKey && entryKey !== receipt.key) || (entryUrl && entryUrl !== receipt.url))
    })
  ) {
    return null
  }
  if (!isRunScopedArtifactKey(receipt.key, input.scope)) return null
  if (receipt.url !== `s3://${input.bucket}/${receipt.key}`) return null

  let matchesSubmitDeclaredLog = false
  for (const entry of input.artifacts) {
    const entryName = asString(entry.name)?.trim()
    const entryKey = asString(entry.key)?.trim()
    const entryUrl = asString(entry.url)?.trim()
    if (entryName === 'runner-log') {
      if ((entryKey && entryKey !== receipt.key) || (entryUrl && entryUrl !== receipt.url)) return null
      if (entryKey === receipt.key && !entryUrl) matchesSubmitDeclaredLog = true
    } else if (entryKey === receipt.key || entryUrl === receipt.url) {
      return null
    }
  }
  for (const entry of runnerArtifacts) {
    if (asString(entry.name)?.trim() === 'runner-log') continue
    if (asString(entry.key)?.trim() === receipt.key || asString(entry.url)?.trim() === receipt.url) return null
  }

  const isWorkflowRun =
    readNested(input.resource, ['spec', 'runtime', 'type']) === 'workflow' ||
    readNested(input.resource, ['status', 'runtimeRef', 'type']) === 'workflow'
  if (!isWorkflowRun) {
    const specParams = asRecord(readNested(input.resource, ['spec', 'parameters']))
    const requestParams = asRecord(readNested(input.record.payload, ['request', 'parameters']))
    const rawOutputArtifacts =
      asString(specParams?.[RUNNER_ARTIFACT_PARAM_KEY]) ?? asString(requestParams?.[RUNNER_ARTIFACT_PARAM_KEY])
    let hasDeclaredLog = false
    let hasDeclaredResult = false
    if (rawOutputArtifacts && rawOutputArtifacts.trim() !== '') {
      let parameterArtifacts: ReturnType<typeof parseDeclaredOutputArtifactsParameter>
      try {
        parameterArtifacts = parseDeclaredOutputArtifactsParameter(rawOutputArtifacts, input.scope)
      } catch {
        return null
      }
      const declaredLog = parameterArtifacts.find((entry) => entry.name === 'runner-log')
      if (declaredLog) {
        hasDeclaredLog = true
        if (declaredLog.key !== receipt.key) return null
      }
      if (parameterArtifacts.some((entry) => entry.name !== 'runner-log' && entry.key === receipt.key)) return null
      const declaredResult = parameterArtifacts.find((entry) => entry.name === 'runner-result')
      if (declaredResult) {
        hasDeclaredResult = true
        if (!declaredLog && receipt.key !== `${declaredResult.key}${RUNNER_LOG_SUFFIX}` && !matchesSubmitDeclaredLog) {
          return null
        }
      }
    }
    const rawArtifactKey = asString(specParams?.artifactKey)?.trim() ?? asString(requestParams?.artifactKey)?.trim()
    if (rawArtifactKey) {
      if (rawArtifactKey === receipt.key) return null
      if (
        !hasDeclaredLog &&
        !hasDeclaredResult &&
        isRunScopedArtifactKey(rawArtifactKey, input.scope) &&
        receipt.key !== `${rawArtifactKey}${RUNNER_LOG_SUFFIX}` &&
        !matchesSubmitDeclaredLog
      ) {
        return null
      }
    }
  }

  return receipt
}

export const readRetainedRunLogs = async (input: {
  record: AgentRunRecord
  name?: string
  namespace: string
  kube: KubernetesClient
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  tailLines: number | null
  maxBytes?: number
  pod: string | null
  container: string | null
}) => {
  const resource = asRecord(input.record.payload.resource) ?? {}
  const resourceNamespace = asString(readNested(resource, ['metadata', 'namespace']))
  const requestNamespace = asString(readNested(input.record.payload, ['request', 'namespace']))
  const namespace = resourceNamespace ?? requestNamespace
  if (
    namespace !== input.namespace ||
    (resourceNamespace && requestNamespace && resourceNamespace !== requestNamespace)
  ) {
    throw new RetainedRunLogsNotFound('run logs not found in this namespace')
  }
  const podName = asString(readNested(resource, ['status', 'runner', 'telemetry', 'podName']))
  if (input.pod && input.pod !== podName) throw new RetainedRunLogsNotFound('retained pod logs not found')
  if (input.container && input.container !== 'agent-runner')
    throw new RetainedRunLogsNotFound('retained container logs not found')
  const values = readNested(resource, ['status', 'artifacts'])
  const artifacts = Array.isArray(values)
    ? values.map(asRecord).filter((item): item is Record<string, unknown> => item !== null)
    : []
  const env = input.env ?? process.env
  const bucket = env.AGENTS_ARTIFACTS_BUCKET?.trim()
  const secrets = readNested(input.record.payload, ['request', 'secrets']) ?? readNested(resource, ['spec', 'secrets'])
  const directStorageAuthorized = hasRunArtifactStorage(secrets)
  const observed = artifacts.find((item) => item.name === 'runner-log' && Boolean(asString(item.url)?.trim()))

  let artifact: Record<string, unknown> | null
  let controllerScope: RunArtifactScope | null = null
  let verifiedReceipt: VerifiedArtifactReceipt | null = null
  if (directStorageAuthorized) {
    const resultKey = asString(
      artifacts.find((item) => item.name === 'runner-result' && typeof item.key === 'string')?.key,
    )
    artifact =
      observed ??
      (resultKey && bucket ? { name: 'runner-log', url: `s3://${bucket}/${resultKey}${RUNNER_LOG_SUFFIX}` } : null)
  } else {
    const scope = resolveRunArtifactScope(resource, input.record, input.namespace, input.name)
    const receipt =
      scope && bucket
        ? resolveControllerRetainedLogReceipt({
            resource,
            record: input.record,
            scope,
            bucket,
            artifacts,
          })
        : null
    if (receipt) {
      verifiedReceipt = receipt
      artifact = observed ? { ...receipt, ...observed, sha256: receipt.sha256, bytes: receipt.bytes } : receipt
      controllerScope = scope
    } else if (observed) {
      artifact = observed
    } else {
      artifact = null
    }
  }

  if (!artifact) throw new RetainedRunLogsNotFound('no live or retained runner logs are available')
  let reference: URL
  try {
    reference = new URL(asString(artifact.url) ?? '')
  } catch {
    throw new Error('retained log artifact does not match the configured storage bucket')
  }
  if (
    reference.protocol !== 's3:' ||
    !bucket ||
    reference.hostname !== bucket ||
    reference.search ||
    reference.hash ||
    reference.username ||
    reference.password ||
    reference.port
  ) {
    throw new Error('retained log artifact does not match the configured storage bucket')
  }
  let key: string
  try {
    key = decodeURIComponent(reference.pathname.slice(1))
  } catch {
    throw new Error('invalid retained log object key')
  }
  if (!key || key.split('/').some((part) => part === '.' || part === '..'))
    throw new Error('invalid retained log object key')
  const rawArtifactSha256 = asString(artifact.sha256)?.trim().toLowerCase() ?? null
  const expectedSha256 =
    verifiedReceipt?.sha256 ??
    (rawArtifactSha256 && RUNNER_ARTIFACT_SHA256_RE.test(rawArtifactSha256) ? rawArtifactSha256 : undefined)
  const expectedBytes =
    verifiedReceipt?.bytes ??
    (typeof artifact.bytes === 'number' && Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0
      ? artifact.bytes
      : undefined)
  const config = directStorageAuthorized
    ? await readRunArtifactStorage(input.kube, input.namespace, secrets, env)
    : await readControllerRetainedArtifactStorage(input.kube, input.namespace, key, controllerScope, env)
  const tail = await getS3ObjectTail({
    config,
    key,
    fetch: input.fetch ?? fetch,
    now: new Date(),
    // Leave room for the trailing newline returned below.
    maxBytes: input.maxBytes === undefined ? undefined : input.maxBytes - 1,
    expectedSha256,
    expectedBytes,
    maxVerifiedBytes: MAX_RUNNER_ARTIFACT_BYTES,
  }).catch((error: unknown) => {
    if (error instanceof ArtifactStorageError && error.status === 404)
      throw new RetainedRunLogsNotFound('retained log artifact is unavailable')
    throw error
  })
  const all = tail.text.trimEnd().split('\n')
  const limit = input.tailLines ?? 5000
  const lines = all.slice(-limit)
  return {
    logs: `${lines.join('\n')}\n`,
    artifact,
    truncated: tail.truncated || all.length > limit,
    pod: podName,
  }
}
