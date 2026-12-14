import { AuthorizationV1Api, type V1ResourceAttributes } from '@kubernetes/client-node'

import {
  STEERING_ATTEMPT_GENERATION_HEADER,
  STEERING_AUDIENCE,
  STEERING_WORKSPACE_UID_HEADER,
  steeringNamespaceSchema,
  steeringRunNameSchema,
} from '../../steering/schema'
import { createKubernetesTokenReviewer, type TokenReviewIdentity } from '../../linear-mcp/identity'
import { SteeringError, type RunIdentity, type SteeringTarget } from '../../steering/store'
import {
  ATTEMPT_GENERATION,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  WORKSPACE_UID,
} from '../durable-agent-run/launch'
import { parseAttemptGeneration } from '../durable-agent-run/workspace'
import { getNativeKubeClients, type KubernetesClient } from '../kube-types'
import { makeApiClientWithTransport, shouldUseBunKubernetesTransport } from '../kubernetes-bun-transport'
import { asRecord, asString, readNested } from '../primitives'

export const steeringTarget = (name: unknown, namespace: unknown): SteeringTarget => {
  const parsedName = steeringRunNameSchema.safeParse(name)
  const parsedNamespace = steeringNamespaceSchema.safeParse(namespace ?? process.env.AGENTS_NAMESPACE ?? 'agents')
  if (!parsedName.success || !parsedNamespace.success)
    throw new SteeringError(400, 'Invalid AgentRun name or namespace')
  return { name: parsedName.data, namespace: parsedNamespace.data }
}

export const steeringBearer = (request: Request) => {
  const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
  if (!token || token.length > 16_384) throw new SteeringError(401, 'Steering bearer token required')
  return token
}

export const parseBoundedContentLength = (
  request: Request,
  maxBytes: number,
  tooLargeMessage: string,
  invalidMessage = 'Invalid Content-Length header',
): number | null => {
  const raw = request.headers.get('content-length')
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    void request.body?.cancel().catch(() => undefined)
    throw new SteeringError(400, invalidMessage)
  }
  const bytes = Number(trimmed)
  if (!Number.isSafeInteger(bytes) || bytes > maxBytes) {
    void request.body?.cancel().catch(() => undefined)
    throw new SteeringError(413, tooLargeMessage)
  }
  return bytes
}

type Run = {
  identity: RunIdentity
  status?: {
    phase?: string
    runtimeRef?: {
      name?: string
      namespace?: string
      uid?: string
      type: string
      workspaceUid?: string
      attemptGeneration?: number
    }
  }
}

export type VerifySteeringRunnerOptions = {
  audience?: string
  workspaceUid?: string | null
  attemptGeneration?: string | null
}

export const extractRunnerFenceHeaders = (headers: Headers) => ({
  workspaceUid: headers.get(STEERING_WORKSPACE_UID_HEADER)?.trim() || null,
  attemptGeneration: headers.get(STEERING_ATTEMPT_GENERATION_HEADER)?.trim() || null,
})

const readPodContainerEnv = (pod: unknown, envName: string): string | null => {
  const containers = readNested(pod, ['spec', 'containers'])
  if (!Array.isArray(containers)) return null
  const runner = containers.map(asRecord).find((entry) => entry?.name === 'agent-runner') ?? asRecord(containers[0])
  const env = runner?.env
  if (!Array.isArray(env)) return null
  for (const raw of env) {
    const entry = asRecord(raw)
    if (entry?.name === envName) return asString(entry.value)
  }
  return null
}

const requireReview = (review: TokenReviewIdentity) => {
  if (!review.authenticated || !review.username || review.error)
    throw new SteeringError(401, 'Invalid steering bearer token')
  return review.username
}

export const verifySteeringRunner = async (
  review: TokenReviewIdentity,
  kube: Pick<KubernetesClient, 'get'> & Partial<Pick<KubernetesClient, 'list'>>,
  run: Run,
  expectedUid: string | null,
  audienceOrOptions: string | VerifySteeringRunnerOptions = STEERING_AUDIENCE,
) => {
  const options: VerifySteeringRunnerOptions =
    typeof audienceOrOptions === 'string' ? { audience: audienceOrOptions } : audienceOrOptions
  const audience = options.audience ?? STEERING_AUDIENCE
  const username = requireReview(review)
  if (!review.audiences.includes(audience)) throw new SteeringError(401, 'Invalid runner token audience')
  const denied = () => new SteeringError(403, 'Runner identity does not match this AgentRun')
  const { name, namespace, uid } = run.identity
  const ref = run.status?.runtimeRef
  if (
    expectedUid !== uid ||
    run.status?.phase !== 'Running' ||
    !ref?.uid ||
    !ref.name ||
    (ref.namespace ?? namespace) !== namespace ||
    !['job', 'workflow'].includes(ref.type)
  )
    throw denied()
  if (!review.groups.includes(`system:serviceaccounts:${namespace}`)) throw denied()

  const podName = review.extra['authentication.kubernetes.io/pod-name']?.[0]
  const podUid = review.extra['authentication.kubernetes.io/pod-uid']?.[0]
  if (!podName || !podUid) throw denied()
  const [pod, job] = await Promise.all([kube.get('pod', podName, namespace), kube.get('job', ref.name, namespace)])
  const hasOwner = (value: unknown, apiVersion: string, kind: string, ownerName: string, ownerUid: string) => {
    const owners = readNested(value, ['metadata', 'ownerReferences'])
    return (
      Array.isArray(owners) &&
      owners.some((entry: unknown) => {
        const owner = asRecord(entry)
        return (
          owner?.apiVersion === apiVersion && owner.kind === kind && owner.name === ownerName && owner.uid === ownerUid
        )
      })
    )
  }
  const podAccount = asString(readNested(pod, ['spec', 'serviceAccountName']))
  if (
    !podAccount ||
    username !== `system:serviceaccount:${namespace}:${podAccount}` ||
    readNested(pod, ['metadata', 'uid']) !== podUid ||
    readNested(pod, ['metadata', 'deletionTimestamp']) ||
    readNested(pod, ['status', 'phase']) !== 'Running' ||
    !hasOwner(pod, 'batch/v1', 'Job', ref.name, ref.uid) ||
    readNested(job, ['metadata', 'uid']) !== ref.uid ||
    readNested(job, ['metadata', 'deletionTimestamp']) ||
    !hasOwner(job, 'agents.proompteng.ai/v1alpha1', 'AgentRun', name, uid)
  )
    throw denied()

  // Live writer fencing for durable runs: enforce pinned workspaceUid, monotonic attemptGeneration,
  // and single active Running writer Pod ownership before permitting steering or artifact writes.
  const expectedWorkspaceUid = asString(ref.workspaceUid)
  const expectedAttemptGeneration =
    ref.attemptGeneration === undefined ? null : parseAttemptGeneration(ref.attemptGeneration)
  if (ref.attemptGeneration !== undefined && expectedAttemptGeneration === null) {
    throw denied()
  }

  if (expectedWorkspaceUid) {
    const jobWorkspaceUid = asString(readNested(job, ['metadata', 'annotations', WORKSPACE_UID]))
    if (jobWorkspaceUid !== expectedWorkspaceUid) {
      throw new SteeringError(403, 'Runner workspace fence does not match pinned AgentRun workspace UID')
    }
    const podWorkspaceUid = readPodContainerEnv(pod, DURABLE_WORKSPACE_UID_ENV)
    if (podWorkspaceUid !== null && podWorkspaceUid !== expectedWorkspaceUid) {
      throw new SteeringError(403, 'Runner Pod workspace UID does not match pinned AgentRun workspace UID')
    }
    if (options.workspaceUid && options.workspaceUid !== expectedWorkspaceUid) {
      throw new SteeringError(403, 'Runner request workspace UID does not match pinned AgentRun workspace UID')
    }
  } else if (options.workspaceUid) {
    const jobWorkspaceUid = asString(readNested(job, ['metadata', 'annotations', WORKSPACE_UID]))
    if (jobWorkspaceUid && jobWorkspaceUid !== options.workspaceUid) {
      throw new SteeringError(403, 'Runner request workspace UID does not match Job workspace UID')
    }
  }

  if (expectedAttemptGeneration !== null) {
    const jobAttemptGeneration = parseAttemptGeneration(
      readNested(job, ['metadata', 'annotations', ATTEMPT_GENERATION]),
    )
    if (jobAttemptGeneration !== expectedAttemptGeneration) {
      throw new SteeringError(409, 'Runner attempt generation is stale or unfenced for this AgentRun')
    }
    const podAttemptEnv = readPodContainerEnv(pod, DURABLE_ATTEMPT_GENERATION_ENV)
    if (podAttemptEnv !== null && parseAttemptGeneration(podAttemptEnv) !== expectedAttemptGeneration) {
      throw new SteeringError(409, 'Runner Pod attempt generation does not match active AgentRun attempt')
    }
    if (options.attemptGeneration !== undefined && options.attemptGeneration !== null) {
      if (parseAttemptGeneration(options.attemptGeneration) !== expectedAttemptGeneration) {
        throw new SteeringError(409, 'Runner request attempt generation does not match active AgentRun attempt')
      }
    }
  } else if (options.attemptGeneration !== undefined && options.attemptGeneration !== null) {
    const parsedHeader = parseAttemptGeneration(options.attemptGeneration)
    if (parsedHeader === null) {
      throw new SteeringError(400, 'Invalid runner attempt generation header')
    }
    const jobAttemptGeneration = parseAttemptGeneration(
      readNested(job, ['metadata', 'annotations', ATTEMPT_GENERATION]),
    )
    if (jobAttemptGeneration !== null && jobAttemptGeneration !== parsedHeader) {
      throw new SteeringError(409, 'Runner request attempt generation does not match Job attempt generation')
    }
  }

  if ((expectedWorkspaceUid || expectedAttemptGeneration !== null) && kube.list) {
    const listed = await kube.list('pods', namespace, `job-name=${ref.name}`)
    const items = Array.isArray(listed.items) ? listed.items : []
    const activeWriterUids = new Set<string>()
    for (const rawPod of items) {
      const candidate = asRecord(rawPod)
      if (!candidate) continue
      const candidateUid = asString(readNested(candidate, ['metadata', 'uid']))
      if (!candidateUid) continue
      if (readNested(candidate, ['metadata', 'deletionTimestamp'])) continue
      if (readNested(candidate, ['status', 'phase']) !== 'Running') continue
      if (!hasOwner(candidate, 'batch/v1', 'Job', ref.name, ref.uid)) continue
      activeWriterUids.add(candidateUid)
    }
    if (activeWriterUids.size > 1) {
      throw new SteeringError(409, 'Multiple concurrent writer Pods detected for fenced durable AgentRun')
    }
  }

  return podUid
}

// The regular Kubernetes token mounted for read-only triage must not turn a runner into an operator.
export const rejectRunnerOperator = async (review: TokenReviewIdentity, kube: Pick<KubernetesClient, 'get'>) => {
  const username = requireReview(review)
  const namespace = /^system:serviceaccount:([^:]+):[^:]+$/.exec(username)?.[1]
  const podName = review.extra['authentication.kubernetes.io/pod-name']?.[0]
  if (!namespace || !podName) return
  const pod = await kube.get('pod', podName, namespace)
  if (
    !pod ||
    readNested(pod, ['metadata', 'deletionTimestamp']) ||
    readNested(pod, ['metadata', 'uid']) !== review.extra['authentication.kubernetes.io/pod-uid']?.[0]
  ) {
    throw new SteeringError(403, 'Operator Pod identity could not be verified')
  }
  const owners = readNested(pod, ['metadata', 'ownerReferences'])
  const jobRef = Array.isArray(owners) ? owners.map(asRecord).find((ref) => ref?.kind === 'Job') : null
  const jobName = asString(jobRef?.name)
  if (!jobName) return
  const job = await kube.get('job', jobName, namespace)
  const jobOwners = readNested(job, ['metadata', 'ownerReferences'])
  if (
    !job ||
    readNested(job, ['metadata', 'uid']) !== jobRef?.uid ||
    (Array.isArray(jobOwners) && jobOwners.some((ref: unknown) => asRecord(ref)?.kind === 'AgentRun'))
  ) {
    throw new SteeringError(403, 'AgentRun runner credentials cannot act as operators')
  }
}

export type ReviewAccess = (
  review: TokenReviewIdentity,
  target: SteeringTarget,
  verb: 'get' | 'patch',
) => Promise<boolean>
export const authorizeSteeringOperator = async (
  review: TokenReviewIdentity,
  checkAccess: ReviewAccess,
  target: SteeringTarget,
  mutation: boolean,
) => {
  const username = requireReview(review)
  if (review.audiences.includes(STEERING_AUDIENCE))
    throw new SteeringError(403, 'Runner tokens cannot act as operators')
  if (!(await checkAccess(review, target, 'get')) || (mutation && !(await checkAccess(review, target, 'patch')))) {
    throw new SteeringError(403, 'Kubernetes RBAC denied access to this AgentRun')
  }
  return username
}

export const createSteeringAuthenticator = () => {
  const { kubeConfig } = getNativeKubeClients()
  let reviewer: ReturnType<typeof createKubernetesTokenReviewer> | undefined
  let api: AuthorizationV1Api | undefined
  const checkResource = async (review: TokenReviewIdentity, resourceAttributes: V1ResourceAttributes) => {
    api ??= shouldUseBunKubernetesTransport()
      ? makeApiClientWithTransport(kubeConfig, AuthorizationV1Api)
      : kubeConfig.makeApiClient(AuthorizationV1Api)
    const result = await api.createSubjectAccessReview({
      body: {
        spec: {
          user: review.username ?? undefined,
          groups: review.groups,
          extra: review.extra,
          resourceAttributes,
        },
      },
    })
    return result.status?.allowed === true && result.status.denied !== true && !result.status.evaluationError
  }
  return {
    review: (token: string, audience?: string) =>
      (reviewer ??= createKubernetesTokenReviewer({ kubeConfig }))(token, audience),
    checkResource,
    checkAccess: ((review, { name, namespace }, verb) =>
      checkResource(review, {
        namespace,
        name,
        verb,
        group: 'agents.proompteng.ai',
        resource: 'agentruns',
      })) satisfies ReviewAccess,
  }
}
