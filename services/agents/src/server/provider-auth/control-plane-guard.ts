import { parseAllDocuments } from 'yaml'

import { findForbiddenDeploymentAuthorityParameters, hasAgentRunDeploymentScope } from '../../deployment-mcp/scope'
import { RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'
import { parseProviderAuthorization, ProviderAuthorizationError } from './contract'

const resolveAgentProtectedProvider = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  agentName: string,
) => {
  const agent = await kube.get(RESOURCE_MAP.Agent, agentName, namespace)
  if (!agent) return null
  const providerName = asString(readNested(agent, ['spec', 'providerRef', 'name']))?.trim()
  if (!providerName) return null
  const provider = await kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace)
  if (!provider) return null
  return parseProviderAuthorization(provider, namespace)
}

export const assertProviderAllowedForControlPlaneSubmission = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  agentName: string,
  provider?: Record<string, unknown> | null,
) => {
  const auth = provider
    ? parseProviderAuthorization(provider, namespace)
    : await resolveAgentProtectedProvider(kube, namespace, agentName)
  if (auth) {
    throw new ProviderAuthorizationError(
      403,
      `Provider "${auth.providerName}" requires Ofz authorization via direct Kubernetes identity or an owner-authorized Swarm; shared control-plane submission is denied`,
      'ProviderAuthorizationRequired',
    )
  }
}

export const assertDeploymentScopeAllowedForControlPlaneSubmission = (resource: Record<string, unknown>) => {
  const forbiddenParams = findForbiddenDeploymentAuthorityParameters(resource)
  if (forbiddenParams.length > 0) {
    throw new ProviderAuthorizationError(
      403,
      `AgentRun spec.parameters may not grant or expand deployment authority (${forbiddenParams.join(', ')})`,
      'DeploymentAuthorityEscalation',
    )
  }
  if (hasAgentRunDeploymentScope(resource)) {
    throw new ProviderAuthorizationError(
      403,
      'Deployment-scoped AgentRuns require direct authenticated owner submission; shared control-plane submission is denied',
      'DeploymentScopeOwnerRequired',
    )
  }
}

export const assertControlPlaneResourceMutationAllowed = async (
  kube: Pick<KubernetesClient, 'get'>,
  resource: Record<string, unknown>,
  fallbackNamespace = 'agents',
) => {
  const kind = asString(resource.kind)?.trim() ?? ''
  const namespace = asString(readNested(resource, ['metadata', 'namespace']))?.trim() || fallbackNamespace
  const name = asString(readNested(resource, ['metadata', 'name']))?.trim() ?? ''

  if (kind === 'AgentProvider') {
    if (parseProviderAuthorization(resource, namespace)) {
      throw new ProviderAuthorizationError(
        403,
        `Ofz-authorized AgentProvider "${name || '<unnamed>'}" cannot be mutated through the shared control-plane API`,
      )
    }
    if (name) {
      const existing = await kube.get(RESOURCE_MAP.AgentProvider, name, namespace)
      if (existing && parseProviderAuthorization(existing, namespace)) {
        throw new ProviderAuthorizationError(
          403,
          `Existing Ofz-authorized AgentProvider "${name}" cannot be modified through the shared control-plane API`,
        )
      }
    }
    return
  }

  if (kind === 'Agent') {
    const providerNames = new Set<string>()
    const nextProvider = asString(readNested(resource, ['spec', 'providerRef', 'name']))?.trim()
    if (nextProvider) providerNames.add(nextProvider)
    if (name) {
      const existing = await kube.get(RESOURCE_MAP.Agent, name, namespace)
      const prevProvider = asString(readNested(existing, ['spec', 'providerRef', 'name']))?.trim()
      if (prevProvider) providerNames.add(prevProvider)
    }
    for (const providerName of providerNames) {
      const provider = await kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace)
      if (provider && parseProviderAuthorization(provider, namespace)) {
        throw new ProviderAuthorizationError(
          403,
          `Agent "${name || '<unnamed>'}" references Ofz-authorized provider "${providerName}" and cannot be mutated via the shared control-plane API`,
        )
      }
    }
    return
  }

  if (kind === 'AgentRun') {
    assertDeploymentScopeAllowedForControlPlaneSubmission(resource)
    const agentName = asString(readNested(resource, ['spec', 'agentRef', 'name']))?.trim()
    if (agentName) {
      await assertProviderAllowedForControlPlaneSubmission(kube, namespace, agentName)
    }
    return
  }

  if (kind === 'Swarm') {
    const providers = readNested(resource, ['spec', 'coordination', 'providers'])
    if (Array.isArray(providers)) {
      for (const entry of providers) {
        const record = asRecord(entry)
        const agentRef = asString(record?.agentRef)?.trim()
        const providerName = asString(record?.name)?.trim()
        if (agentRef) {
          await assertProviderAllowedForControlPlaneSubmission(kube, namespace, agentRef)
        }
        if (providerName) {
          const provider = await kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace)
          if (provider && parseProviderAuthorization(provider, namespace)) {
            throw new ProviderAuthorizationError(
              403,
              `Swarm referencing Ofz-authorized provider "${providerName}" must be submitted directly via authenticated Kubernetes identity`,
            )
          }
        }
      }
    }
    return
  }
}

export const assertControlPlaneManifestYamlAllowed = async (
  kube: Pick<KubernetesClient, 'get'>,
  manifestYaml: string,
  fallbackNamespace = 'agents',
) => {
  const docs = parseAllDocuments(manifestYaml)
  for (const doc of docs) {
    const obj = asRecord(doc.toJS())
    if (!obj) continue
    await assertControlPlaneResourceMutationAllowed(kube, obj, fallbackNamespace)
  }
}
