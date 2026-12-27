import { z } from 'zod'

import { RUNNER_LOG_SUFFIX } from './runner-telemetry'

export const RUNNER_ARTIFACT_PREFIX = 'agentruns'
export const RUNNER_ARTIFACT_PARAM_KEY = 'outputArtifacts'
export const RUNNER_ARTIFACT_SHA256_HEADER = 'x-artifact-sha256'
export const MAX_RUNNER_ARTIFACT_ENTRIES = 20
export const MAX_RUNNER_ARTIFACT_BYTES = 16 * 1024 * 1024
export const RUNNER_ARTIFACT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const RUNNER_ARTIFACT_SHA256_RE = /^[a-f0-9]{64}$/

const SAFE_ARTIFACT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,511}$/
const MAX_STAGING_PATH_LENGTH = 1024
const FORBIDDEN_STAGING_PREFIXES = [
  '/var/run',
  '/run',
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/root/.gemini',
  '/root/.codex',
] as const

export type RunArtifactScope = {
  namespace: string
  name: string
  uid: string
}

export type DeclaredOutputArtifact = {
  name: string
  path?: string
  key?: string
  url?: string
}

const declaredArtifactEntrySchema = z.strictObject({
  name: z.string().regex(RUNNER_ARTIFACT_NAME_RE, 'artifact name must match [a-z0-9][a-z0-9._-]{0,63}'),
  path: z.string().min(1).max(MAX_STAGING_PATH_LENGTH),
  key: z.string().min(1).max(512).optional(),
})

const verifiedArtifactReceiptFields = {
  name: z.string().regex(RUNNER_ARTIFACT_NAME_RE),
  key: z.string().min(1).max(512),
  url: z.string().min(1).max(2048),
  sha256: z.string().regex(RUNNER_ARTIFACT_SHA256_RE),
  bytes: z.number().int().min(0).max(MAX_RUNNER_ARTIFACT_BYTES),
  verifiedReadback: z.literal(true),
}

export const runnerArtifactUploadResponseSchema = z.strictObject({
  ok: z.literal(true),
  artifact: z.strictObject(verifiedArtifactReceiptFields),
})

export const verifiedRunnerArtifactReceiptSchema = z.object(verifiedArtifactReceiptFields)

export type VerifiedArtifactReceipt = z.output<typeof runnerArtifactUploadResponseSchema>['artifact']

export const runScopedArtifactPrefix = ({ namespace, name, uid }: RunArtifactScope) =>
  `${RUNNER_ARTIFACT_PREFIX}/${namespace}/${name}/${uid}/`

export const isSafeArtifactKey = (raw: string): boolean => {
  if (!raw || raw.length > 512 || raw.trim() !== raw) return false
  if (!SAFE_ARTIFACT_KEY_RE.test(raw)) return false
  if (raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) return false
  if (raw.startsWith('runner-telemetry/')) return false
  const segments = raw.split('/')
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

export const isRunScopedArtifactKey = (raw: string, scope: RunArtifactScope): boolean => {
  if (
    !scope.namespace ||
    !scope.name ||
    !scope.uid ||
    scope.namespace.includes('/') ||
    scope.name.includes('/') ||
    scope.uid.includes('/')
  ) {
    return false
  }
  if (!isSafeArtifactKey(raw)) return false
  const prefix = runScopedArtifactPrefix(scope)
  return raw.startsWith(prefix) && raw.length > prefix.length
}

export const isForbiddenStagingPath = (path: string): boolean =>
  FORBIDDEN_STAGING_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))

export const isSafeArtifactStagingPath = (raw: string): boolean => {
  if (!raw || raw.length > MAX_STAGING_PATH_LENGTH || raw.trim() !== raw) return false
  if (!raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) return false
  if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) return false
  if (raw.includes('{{') || raw.includes('}}')) return false
  const segments = raw.slice(1).split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return false
  return !isForbiddenStagingPath(raw)
}

export const parseDeclaredOutputArtifactsParameter = (
  raw: string | undefined,
  scope: RunArtifactScope | null,
): Array<{ name: string; path: string; key: string }> => {
  if (raw === undefined || raw.trim() === '') return []
  if (!scope || !scope.namespace.trim() || !scope.name.trim() || !scope.uid.trim()) {
    throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} requires AgentRun namespace, name, and uid`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} must be valid JSON`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} must be a JSON array`)
  }
  if (parsed.length > MAX_RUNNER_ARTIFACT_ENTRIES) {
    throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} exceeds maximum of ${MAX_RUNNER_ARTIFACT_ENTRIES} entries`)
  }

  const prefix = runScopedArtifactPrefix(scope)
  const seenNames = new Set<string>()
  const seenKeys = new Set<string>()
  const output: Array<{ name: string; path: string; key: string }> = []

  for (const item of parsed) {
    const validated = declaredArtifactEntrySchema.safeParse(item)
    if (!validated.success) {
      throw new Error(
        `parameters.${RUNNER_ARTIFACT_PARAM_KEY} entry is invalid: ${validated.error.issues[0]?.message ?? 'invalid entry'}`,
      )
    }
    const { name, path, key: rawKey } = validated.data
    if (seenNames.has(name)) {
      throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} contains duplicate artifact name "${name}"`)
    }
    seenNames.add(name)
    if (!isSafeArtifactStagingPath(path)) {
      throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} artifact "${name}" has an unsafe staging path`)
    }
    const candidateKey = rawKey ?? name
    if (!isSafeArtifactKey(candidateKey)) {
      throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} artifact "${name}" has an invalid object key`)
    }

    let scopedKey: string
    if (candidateKey.startsWith(prefix)) {
      if (candidateKey.length <= prefix.length) {
        throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} artifact "${name}" key is missing a relative suffix`)
      }
      scopedKey = candidateKey
    } else if (candidateKey.startsWith(`${RUNNER_ARTIFACT_PREFIX}/`)) {
      throw new Error(
        `parameters.${RUNNER_ARTIFACT_PARAM_KEY} artifact "${name}" key cannot target another AgentRun prefix`,
      )
    } else {
      scopedKey = `${prefix}${candidateKey}`
    }
    if (!isRunScopedArtifactKey(scopedKey, scope)) {
      throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} artifact "${name}" resolved key is invalid or too long`)
    }
    if (seenKeys.has(scopedKey)) {
      throw new Error(`parameters.${RUNNER_ARTIFACT_PARAM_KEY} contains duplicate object key for "${name}"`)
    }
    seenKeys.add(scopedKey)
    output.push({ name, path, key: scopedKey })
  }

  return output
}

export const mergeDeclaredOutputArtifacts = <T extends DeclaredOutputArtifact>(
  providerArtifacts: readonly T[],
  parameterArtifacts: readonly DeclaredOutputArtifact[],
): DeclaredOutputArtifact[] => {
  if (parameterArtifacts.length === 0) return [...providerArtifacts]
  const overrides = new Map(parameterArtifacts.map((artifact) => [artifact.name, artifact]))
  const merged: DeclaredOutputArtifact[] = []
  const included = new Set<string>()

  for (const artifact of providerArtifacts) {
    const override = overrides.get(artifact.name)
    if (override) {
      merged.push(override)
      included.add(artifact.name)
    } else {
      merged.push(artifact)
    }
  }
  for (const artifact of parameterArtifacts) {
    if (!included.has(artifact.name)) {
      merged.push(artifact)
    }
  }
  return merged
}

export const withDerivedRunnerLogKey = <T extends DeclaredOutputArtifact>(
  artifacts: readonly T[],
  hasLogPath: boolean,
): T[] => {
  if (!hasLogPath) return [...artifacts]
  const resultKey = artifacts.find((artifact) => artifact.name === 'runner-result')?.key?.trim()
  if (!resultKey) return [...artifacts]
  return artifacts.map((artifact) =>
    artifact.name === 'runner-log' && !artifact.key?.trim()
      ? { ...artifact, key: `${resultKey}${RUNNER_LOG_SUFFIX}` }
      : artifact,
  )
}

export const runnerArtifactUploadPath = (runName: string, namespace: string, artifactName: string) =>
  `/v1/agent-runs/${encodeURIComponent(runName)}/artifacts/${encodeURIComponent(artifactName)}?namespace=${encodeURIComponent(namespace)}`
