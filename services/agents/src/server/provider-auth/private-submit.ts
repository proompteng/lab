import { AsyncLocalStorage } from 'node:async_hooks'

import type { KubernetesClient } from '../kube-types'
import { asRecord, readNested } from '../primitives'
import { AGENTS_CONTROLLER_SA, type AgentProviderAuthorizationConfig } from './contract'

// Preserve the actual TCP peer through the in-process MCP -> v1 call. Headers and
// AgentRun fields are supplied by clients and cannot establish a private origin.
export const submissionPeer = new AsyncLocalStorage<string>()

export const isUltraJob = (
  namespace: string,
  agent: string,
  runtime: unknown,
  auth: AgentProviderAuthorizationConfig,
) =>
  namespace === 'agents' &&
  agent === 'agy-ultra' &&
  runtime === 'job' &&
  auth.namespace === namespace &&
  auth.providerName === agent &&
  auth.resourceId === 'agents/agy-ultra' &&
  auth.account === 'personal-google-ai'

const privateClients = [
  {
    namespace: 'agents',
    selector: 'app.kubernetes.io/component=agents-shell,app.kubernetes.io/instance=agents',
    account: /^agents-shell$/,
  },
  {
    namespace: 'tailscale',
    selector:
      'tailscale.com/managed=true,tailscale.com/parent-resource=agents-tailscale,tailscale.com/parent-resource-ns=agents,tailscale.com/parent-resource-type=svc',
    account: /^ts-agents-tailscale-[a-z0-9]{5}$/,
  },
]

export const isPrivateSubmitter = async (kube: Pick<KubernetesClient, 'list'>) => {
  const peer = submissionPeer.getStore()?.replace(/^::ffff:/, '')
  if (!peer) return false
  for (const { namespace, selector, account } of privateClients) {
    const { items } = await kube.list('pods', namespace, selector)
    if (!Array.isArray(items)) continue
    for (const item of items) {
      const pod = asRecord(item)
      if (
        pod &&
        readNested(pod, ['status', 'podIP']) === peer &&
        readNested(pod, ['status', 'phase']) === 'Running' &&
        !readNested(pod, ['metadata', 'deletionTimestamp']) &&
        !readNested(pod, ['spec', 'hostNetwork']) &&
        account.test(String(readNested(pod, ['spec', 'serviceAccountName'])))
      )
        return true
    }
  }
  return false
}

// The API and controller share an SA. Only the API's bound pod credential
// may submit a standalone run. The workload VAP reserves its ReplicaSets.
export const isApiPod = async (
  kube: Pick<KubernetesClient, 'get'>,
  user: { username?: string; extra?: Record<string, string[]> } | undefined,
) => {
  const name = user?.extra?.['authentication.kubernetes.io/pod-name']?.[0]
  const uid = user?.extra?.['authentication.kubernetes.io/pod-uid']?.[0]
  if (user?.username !== AGENTS_CONTROLLER_SA || !name || !uid || !/^agents-[a-z0-9]{8,10}-[a-z0-9]{5}$/.test(name))
    return false
  const pod = await kube.get('pods', name, 'agents')
  if (!pod) return false
  const owners = readNested(pod, ['metadata', 'ownerReferences'])
  return (
    readNested(pod, ['metadata', 'uid']) === uid &&
    !readNested(pod, ['metadata', 'deletionTimestamp']) &&
    readNested(pod, ['status', 'phase']) === 'Running' &&
    readNested(pod, ['spec', 'serviceAccountName']) === 'agents-sa' &&
    Array.isArray(owners) &&
    owners.some(
      (owner) =>
        owner?.controller === true &&
        owner.apiVersion === 'apps/v1' &&
        owner.kind === 'ReplicaSet' &&
        owner.name === name.slice(0, -6),
    )
  )
}
