import { z } from 'zod'

import { getDb } from '../server/db'
import { ensureMigrations } from '../server/kysely-migrations'
import { RESOURCE_MAP, type KubernetesClient } from '../server/kube-types'
import { asRecord, asString, readNested } from '../server/primitives'
import {
  parseProviderAuthorization,
  resolveEffectiveProviderModel,
  type AgentProviderAuthorizationConfig,
} from '../server/provider-auth/contract'
import { isAssigned } from './member-machine'
import {
  coordinationSchema,
  monitorSchema,
  SwarmError,
  SWARM_API_VERSION,
  SWARM_MEMBER,
  SWARM_LABEL,
  SWARM_RUN_CONFIG,
  swarmMemberLabel,
  swarmRunConfig,
  modelName,
  type Coordination,
  type SwarmKey,
} from './schema'
import type { Member } from './state'
import { createSwarmStore } from './store'

export const getSwarmStore = async () => {
  const db = getDb()
  if (!db) throw new SwarmError(503, 'Swarm requires the Agents database')
  await ensureMigrations(db)
  return createSwarmStore(db)
}

export const objects = (list: Record<string, unknown>) =>
  (Array.isArray(list.items) ? list.items : []).map(asRecord).filter((item) => item !== null)

const swarmResource = z.object({
  metadata: z.object({
    name: z.string(),
    namespace: z.string(),
    uid: z.string().min(1),
    resourceVersion: z.string().min(1),
    generation: z.number().optional(),
    deletionTimestamp: z.string().nullish(),
  }),
  spec: z.object({ coordination: coordinationSchema, monitor: monitorSchema.optional() }),
})

export const parseSwarm = (resource: unknown) => {
  const result = swarmResource.safeParse(resource)
  if (!result.success) throw new SwarmError(409, 'Swarm has no valid coordination spec')
  if (result.data.metadata.deletionTimestamp) throw new SwarmError(404, 'Swarm no longer exists')
  return result.data
}
export type Swarm = ReturnType<typeof parseSwarm>

export const readSwarm = async (kube: Pick<KubernetesClient, 'get'>, namespace: string, name: string) => {
  const resource = await kube.get(RESOURCE_MAP.Swarm, name, namespace)
  if (!resource) throw new SwarmError(404, 'Swarm not found')
  const swarm = parseSwarm(resource)
  if (swarm.metadata.name !== name || swarm.metadata.namespace !== namespace)
    throw new SwarmError(502, 'Swarm identity does not match')
  return swarm
}

const owner = (candidate: unknown) => {
  const owners = readNested(candidate, ['metadata', 'ownerReferences'])
  return Array.isArray(owners)
    ? owners.map(asRecord).find((value) => value?.apiVersion === SWARM_API_VERSION && value.kind === 'Swarm')
    : undefined
}

export const belongsTo = (run: unknown, key: SwarmKey, member: Member) => {
  const ref = owner(run)
  return (
    ref?.name === key.name &&
    ref.uid === key.uid &&
    readNested(run, ['metadata', 'namespace']) === key.namespace &&
    readNested(run, ['metadata', 'labels', SWARM_LABEL]) === key.uid &&
    readNested(run, ['metadata', 'labels', SWARM_MEMBER]) === swarmMemberLabel(member.name) &&
    readNested(run, ['metadata', 'annotations', SWARM_RUN_CONFIG]) === member.run?.nonce &&
    readNested(run, ['metadata', 'name']) === member.run?.name &&
    (!member.run?.uid || readNested(run, ['metadata', 'uid']) === member.run.uid)
  )
}

export const validateSwarmLaunch = async (kube: Pick<KubernetesClient, 'get'>, run: Record<string, unknown>) => {
  // A label or annotation alone cannot cause the controller to mount another member's storage.
  const ref = owner(run)
  const tagged = readNested(run, ['metadata', 'labels', SWARM_LABEL])
  if (!tagged && !ref) return null
  const namespace = asString(readNested(run, ['metadata', 'namespace']))
  const name = asString(ref?.name)
  const memberLabel = asString(readNested(run, ['metadata', 'labels', SWARM_MEMBER]))
  if (!namespace || !name || !memberLabel) throw new SwarmError(403, 'Invalid swarm run binding')
  const swarm = await readSwarm(kube, namespace, name)
  const store = await getSwarmStore()
  const member = (await store.snapshot(swarm.metadata)).roster.members.find(
    ({ name }) => swarmMemberLabel(name) === memberLabel,
  )
  if (!member || !isAssigned(member) || !belongsTo(run, swarm.metadata, member))
    throw new SwarmError(403, 'AgentRun is not the active swarm assignment')
  return {
    key: swarm.metadata,
    workspaceMode: member.workspaceMode,
    leaseId: member.run?.leaseId,
    runNonce: member.run?.nonce,
    attempt: member.attempt,
    agentRef: member.agentRef,
    config: swarmRunConfig.parse({
      member: member.name,
      provider: member.provider,
      model: member.model,
      claim: member.workspaceClaim,
      sessionId: member.session?.provider === member.provider ? member.session?.id : undefined,
    }),
  } as {
    key: typeof swarm.metadata
    workspaceMode: typeof member.workspaceMode
    leaseId?: string
    runNonce?: string
    attempt?: number
    agentRef?: string
    config: ReturnType<typeof swarmRunConfig.parse>
  }
}

const configuredModel = (resource: Record<string, unknown>) => {
  const selection = modelName.safeParse(
    readNested(resource, ['spec', 'adapter', 'codex', 'model']) ??
      readNested(resource, ['spec', 'adapter', 'agy', 'model']) ??
      readNested(resource, ['spec', 'envTemplate', 'AGENTS_SWARM_MODEL']) ??
      readNested(resource, ['spec', 'envTemplate', 'ANYPI_MODEL']),
  )
  return selection.data
}

export const resolveProfile = async (
  kube: Pick<KubernetesClient, 'get'>,
  key: SwarmKey,
  config: Coordination,
  provider: string,
  requestedModel?: string,
) => {
  const choice = config.providers.find((entry) => entry.name === provider)
  if (!choice || (requestedModel && !choice.models?.includes(requestedModel))) {
    throw new SwarmError(403, 'Provider or model is not authorized for this swarm')
  }
  const [agent, resource] = await Promise.all([
    kube.get(RESOURCE_MAP.Agent, choice.agentRef, key.namespace),
    kube.get(RESOURCE_MAP.AgentProvider, provider, key.namespace),
  ])
  if (!resource || readNested(agent, ['spec', 'providerRef', 'name']) !== provider)
    throw new SwarmError(409, 'Configured swarm Agent or AgentProvider is unavailable or does not match')
  const authorization = parseProviderAuthorization(resource, key.namespace)
  return {
    provider,
    agentRef: choice.agentRef,
    model: requestedModel ?? choice.models?.[0] ?? configuredModel(resource),
    effectiveModel: resolveEffectiveProviderModel(resource, requestedModel ?? choice.models?.[0]),
    authorization,
  }
}

export const resolveSwarmProtectedProviders = async (
  kube: Pick<KubernetesClient, 'get'>,
  swarm: Swarm,
): Promise<AgentProviderAuthorizationConfig[]> => {
  const byKey = new Map<string, AgentProviderAuthorizationConfig>()
  for (const entry of swarm.spec.coordination.providers) {
    const provider = await kube.get(RESOURCE_MAP.AgentProvider, entry.name, swarm.metadata.namespace)
    if (!provider) {
      throw new SwarmError(409, `Configured swarm AgentProvider "${entry.name}" is unavailable`)
    }
    const auth = parseProviderAuthorization(provider, swarm.metadata.namespace)
    if (auth) {
      byKey.set(`${auth.resourceId}#${auth.account}`, auth)
    }
  }
  return [...byKey.values()]
}

export const swarmModels = async (
  kube: Pick<KubernetesClient, 'list'>,
  { metadata: { namespace }, spec: { coordination } }: Swarm,
  all: boolean,
) => {
  const providers = objects(await kube.list(RESOURCE_MAP.AgentProvider, namespace))
  return providers
    .flatMap((resource) => {
      const name = asString(readNested(resource, ['metadata', 'name']))
      const authorized = coordination.providers.find((entry) => entry.name === name)
      if (!name || (!all && !authorized)) return []
      const fallback = configuredModel(resource)
      return [{ name, authorized: !!authorized, models: authorized?.models ?? (fallback ? [fallback] : []) }]
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}
