import type { TokenReviewIdentity } from '../linear-mcp/identity'
import type { KubernetesClient } from './kube-types'
import { McpRunIdentityError, parseMcpBindings } from './mcp-run-identity'
import { asRecord, asString, readNested } from './primitives'

export const deploymentBindings = (value?: string) => {
  const bindings = new Map<string, { namespace: string; serviceAccount: string; deployment: string }>()
  for (const [namespace, accounts] of Object.entries(parseMcpBindings(value))) {
    for (const [serviceAccount, deployment] of Object.entries(accounts)) {
      bindings.set(`system:serviceaccount:${namespace}:${serviceAccount}`, { namespace, serviceAccount, deployment })
    }
  }
  return bindings
}

export type DeploymentBindings = ReturnType<typeof deploymentBindings>

const deny = (): never => {
  throw new McpRunIdentityError(403, 'identity_denied')
}

const controller = (resource: Record<string, unknown>, kind: 'ReplicaSet' | 'Deployment') => {
  const refs = readNested(resource, ['metadata', 'ownerReferences'])
  if (!Array.isArray(refs)) return deny()
  const owners = refs.map(asRecord).filter((ref) => ref?.controller === true)
  const owner = owners[0]
  const name = asString(owner?.name)
  const uid = asString(owner?.uid)
  if (owners.length !== 1 || owner?.apiVersion !== 'apps/v1' || owner.kind !== kind || !name || !uid) return deny()
  return { name, uid }
}

// The service account alone is insufficient. Resolve the bound pod and both live owner UIDs on every request.
export const verifyDeploymentIdentity = async (
  bindings: DeploymentBindings,
  review: TokenReviewIdentity,
  audience: string,
  kube: Pick<KubernetesClient, 'get'>,
) => {
  const binding = bindings.get(review.username ?? '')
  if (!binding) return deny()
  const { namespace, serviceAccount } = binding
  const lookup = async (kind: string, name: string, uid: string) => {
    const item = await kube.get(kind, name, namespace)
    if (!item || readNested(item, ['metadata', 'uid']) !== uid || readNested(item, ['metadata', 'deletionTimestamp']))
      return deny()
    return item
  }
  if (!review.authenticated || review.error || !review.audiences.includes(audience))
    throw new McpRunIdentityError(401, 'invalid_token')
  const podName = asString(review.extra['authentication.kubernetes.io/pod-name']?.[0])
  const podUid = asString(review.extra['authentication.kubernetes.io/pod-uid']?.[0])
  if (!podName || !podUid || !review.groups.includes(`system:serviceaccounts:${namespace}`)) return deny()
  const pod = await lookup('pod', podName, podUid)
  if (
    readNested(pod, ['spec', 'serviceAccountName']) !== serviceAccount ||
    readNested(pod, ['metadata', 'labels', 'app.kubernetes.io/name']) !== binding.deployment ||
    readNested(pod, ['status', 'phase']) !== 'Running'
  )
    return deny()
  const rs = controller(pod, 'ReplicaSet')
  const deployment = controller(await lookup('replicasets', rs.name, rs.uid), 'Deployment')
  if (deployment.name !== binding.deployment) return deny()
  const owner = await lookup('deployment', deployment.name, deployment.uid)
  if (readNested(owner, ['spec', 'template', 'spec', 'serviceAccountName']) !== serviceAccount) return deny()
  return { namespace, serviceAccount, podName, podUid } as const
}
