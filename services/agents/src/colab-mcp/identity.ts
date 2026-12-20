import { createKubernetesTokenReviewer, type TokenReviewer } from '../linear-mcp/identity'
import type { KubernetesClient } from '../server/kube-types'
import {
  createMcpRunIdentityVerifier,
  McpRunIdentityError,
  type McpRunIdentity,
  type RunnerBindings,
} from '../server/mcp-run-identity'
import { asRecord, asString, readNested } from '../server/primitives'
import { COLAB_AUDIENCE } from './config'

export type ColabIdentity =
  | McpRunIdentity
  | {
      namespace: 'openresearch'
      serviceAccount: 'openresearch-colab'
      podName: string
      podUid: string
    }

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

// The dashboard is a Deployment. Its token must never be accepted as an AgentRun or by any other gateway.
export const createColabIdentityVerifier = (
  runnerBindings: RunnerBindings,
  allowOpenResearch: boolean,
  kube: Pick<KubernetesClient, 'get'>,
  reviewToken: TokenReviewer = createKubernetesTokenReviewer(),
) => {
  const config = { audience: COLAB_AUDIENCE, runnerBindings }
  if (!allowOpenResearch) return createMcpRunIdentityVerifier(config, kube, reviewToken)
  const namespace = 'openresearch'
  const serviceAccount = 'openresearch-colab'
  const lookup = async (kind: string, name: string, uid: string) => {
    const item = await kube.get(kind, name, namespace)
    if (!item || readNested(item, ['metadata', 'uid']) !== uid || readNested(item, ['metadata', 'deletionTimestamp']))
      return deny()
    return item
  }
  return async (token: string): Promise<ColabIdentity> => {
    if (!token || token.length > 16_384) throw new McpRunIdentityError(401, 'invalid_token')
    const review = await reviewToken(token, COLAB_AUDIENCE)
    if (review.username !== 'system:serviceaccount:openresearch:openresearch-colab') {
      return createMcpRunIdentityVerifier(config, kube, async () => review)(token)
    }
    if (!review.authenticated || review.error || !review.audiences.includes(COLAB_AUDIENCE))
      throw new McpRunIdentityError(401, 'invalid_token')
    const podName = asString(review.extra['authentication.kubernetes.io/pod-name']?.[0])
    const podUid = asString(review.extra['authentication.kubernetes.io/pod-uid']?.[0])
    if (!podName || !podUid || !review.groups.includes('system:serviceaccounts:openresearch')) return deny()
    const pod = await lookup('pod', podName, podUid)
    if (
      readNested(pod, ['spec', 'serviceAccountName']) !== serviceAccount ||
      readNested(pod, ['metadata', 'labels', 'app.kubernetes.io/name']) !== 'openresearch' ||
      readNested(pod, ['status', 'phase']) !== 'Running'
    )
      return deny()
    const rs = controller(pod, 'ReplicaSet')
    const deployment = controller(await lookup('replicasets', rs.name, rs.uid), 'Deployment')
    if (deployment.name !== 'openresearch') return deny()
    const dashboard = await lookup('deployment', deployment.name, deployment.uid)
    if (readNested(dashboard, ['spec', 'template', 'spec', 'serviceAccountName']) !== serviceAccount) return deny()
    return { namespace, serviceAccount, podName, podUid }
  }
}
