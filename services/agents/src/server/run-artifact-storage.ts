import { ArtifactUploadConfigurationError, resolveArtifactUploadConfig } from '../artifact-storage'
import { isRunScopedArtifactKey, type RunArtifactScope } from '../runner-artifacts'
import type { KubernetesClient } from './kube-types'
import { parseNamespaceScopeEnv } from './namespace-scope'
import { asRecord, asString } from './primitives'

export class ArtifactStorageUnavailableError extends Error {}

export const hasRunArtifactStorage = (secrets: unknown) =>
  Array.isArray(secrets) && secrets.includes('agents-artifacts')

export const resolveArtifactAllowedNamespaces = (env: NodeJS.ProcessEnv, explicit?: readonly string[]) => {
  if (explicit) return explicit
  const fallbackNamespace = env.AGENTS_NAMESPACE?.trim() || 'agents'
  return parseNamespaceScopeEnv(
    'AGENTS_CONTROLLER_NAMESPACES',
    { fallback: [fallbackNamespace], label: 'runner artifacts' },
    env,
  )
}

export const isNamespaceInArtifactScope = (namespace: string, env: NodeJS.ProcessEnv, explicit?: readonly string[]) => {
  const allowedNamespaces = resolveArtifactAllowedNamespaces(env, explicit)
  return allowedNamespaces.includes('*') || allowedNamespaces.includes(namespace)
}

export const readNamespaceArtifactStorage = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  env: NodeJS.ProcessEnv,
) => {
  if (!env.AGENTS_ARTIFACTS_ENDPOINT?.trim() || !env.AGENTS_ARTIFACTS_BUCKET?.trim()) {
    throw new ArtifactStorageUnavailableError('artifact storage is not configured')
  }
  const secret = await kube.get('secret', 'agents-artifacts', namespace)
  const data = asRecord(secret?.data) ?? {}
  const access = asString(data.AWS_ACCESS_KEY_ID)
  const secretKey = asString(data.AWS_SECRET_ACCESS_KEY)
  if (!access || !secretKey) {
    throw new ArtifactStorageUnavailableError('artifact storage credentials are unavailable')
  }
  try {
    const config = resolveArtifactUploadConfig({
      AGENTS_ARTIFACTS_ENDPOINT: env.AGENTS_ARTIFACTS_ENDPOINT,
      AGENTS_ARTIFACTS_BUCKET: env.AGENTS_ARTIFACTS_BUCKET,
      AGENTS_ARTIFACTS_REGION: env.AGENTS_ARTIFACTS_REGION,
      AGENTS_ARTIFACTS_SECURE: env.AGENTS_ARTIFACTS_SECURE,
      AGENTS_ARTIFACTS_ACCESS_KEY_ID: Buffer.from(access, 'base64').toString('utf8'),
      AGENTS_ARTIFACTS_SECRET_ACCESS_KEY: Buffer.from(secretKey, 'base64').toString('utf8'),
    })
    if (!config) throw new ArtifactStorageUnavailableError('artifact storage is not configured')
    return config
  } catch (error) {
    if (error instanceof ArtifactStorageUnavailableError) throw error
    if (error instanceof ArtifactUploadConfigurationError) {
      throw new ArtifactStorageUnavailableError('artifact storage is not configured')
    }
    throw error
  }
}

export const readRunArtifactStorage = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  secrets: unknown,
  env: NodeJS.ProcessEnv,
) => {
  if (!hasRunArtifactStorage(secrets)) throw new Error('run did not authorize artifact storage')
  return readNamespaceArtifactStorage(kube, namespace, env)
}

export const readControllerRetainedArtifactStorage = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  key: string,
  scope: RunArtifactScope | null,
  env: NodeJS.ProcessEnv,
) => {
  if (!scope || scope.namespace !== namespace || !isRunScopedArtifactKey(key, scope)) {
    throw new Error('run did not authorize artifact storage')
  }
  if (!isNamespaceInArtifactScope(namespace, env)) {
    throw new Error('Namespace is outside controller artifact scope')
  }
  return readNamespaceArtifactStorage(kube, namespace, env)
}
