import type { KubernetesClient } from '../kube-types'
import { asRecord, asString, readNested } from '../primitives'

type FailureFallback = {
  reason: string
  message: string
}

export const hasJobCondition = (job: Record<string, unknown>, conditionType: string): boolean => {
  const conditions = readNested(job, ['status', 'conditions'])
  if (!Array.isArray(conditions)) return false
  return conditions.some((entry) => {
    const record = asRecord(entry)
    return asString(record?.type) === conditionType && asString(record?.status) === 'True'
  })
}

export const isJobComplete = (job: Record<string, unknown>): boolean =>
  Number(readNested(job, ['status', 'succeeded']) ?? 0) > 0 || hasJobCondition(job, 'Complete')

export const isJobFailed = (job: Record<string, unknown>): boolean => hasJobCondition(job, 'Failed')

export const podContainerStatuses = (pod: Record<string, unknown>): Record<string, unknown>[] => {
  const containers = readNested(pod, ['status', 'containerStatuses'])
  const initContainers = readNested(pod, ['status', 'initContainerStatuses'])
  return [...(Array.isArray(containers) ? containers : []), ...(Array.isArray(initContainers) ? initContainers : [])]
    .map(asRecord)
    .filter((entry): entry is Record<string, unknown> => entry !== null)
}

export const podBelongsToJob = (pod: Record<string, unknown>, jobName: string, jobUid: string | null): boolean => {
  const owners = readNested(pod, ['metadata', 'ownerReferences'])
  if (Array.isArray(owners)) {
    const jobOwners = owners.map(asRecord).filter((owner) => owner?.kind === 'Job')
    if (jobOwners.length > 0 && jobUid) {
      return jobOwners.some((owner) => owner?.uid === jobUid)
    }
  }
  const labels = asRecord(readNested(pod, ['metadata', 'labels']))
  return Boolean(jobName) && (labels?.['job-name'] === jobName || labels?.['batch.kubernetes.io/job-name'] === jobName)
}

export const isPodProvenStopped = (pod: Record<string, unknown>): boolean => {
  const phase = asString(readNested(pod, ['status', 'phase']))
  if (phase !== 'Failed' && phase !== 'Succeeded') return false
  const statuses = podContainerStatuses(pod)
  const hasRunningContainer = statuses.some((entry) => Boolean(asRecord(readNested(entry, ['state', 'running']))))
  if (hasRunningContainer) return false
  const hasUnknownContainer = statuses.some(
    (entry) => asString(readNested(entry, ['state', 'terminated', 'reason'])) === 'ContainerStatusUnknown',
  )
  if (hasUnknownContainer) return false
  const deleting = Boolean(readNested(pod, ['metadata', 'deletionTimestamp']))
  const podConditions = readNested(pod, ['status', 'conditions'])
  const sandboxStillReady =
    Array.isArray(podConditions) &&
    podConditions.some((raw) => {
      const condition = asRecord(raw)
      return asString(condition?.type) === 'PodReadyToStartContainers' && asString(condition?.status) === 'True'
    })
  return !(deleting && sandboxStillReady)
}

export const isJobTerminallyFailedWithPods = (
  job: Record<string, unknown>,
  pods: readonly Record<string, unknown>[],
): boolean => {
  if (isJobComplete(job)) return false
  if (hasJobCondition(job, 'Failed')) return true
  if (!hasJobCondition(job, 'FailureTarget')) return false

  const status = asRecord(job.status) ?? {}
  if (Number(status.active ?? 0) > 0 || Number(status.terminating ?? 0) > 0 || Number(status.ready ?? 0) > 0)
    return false

  const uncounted = asRecord(status.uncountedTerminatedPods)
  if (Array.isArray(uncounted?.succeeded) && uncounted.succeeded.length > 0) return false
  const uncountedFailedUids = Array.isArray(uncounted?.failed)
    ? uncounted.failed.filter((uid): uid is string => typeof uid === 'string' && uid.trim().length > 0)
    : []

  const jobName = asString(readNested(job, ['metadata', 'name'])) ?? ''
  const jobUid = asString(readNested(job, ['metadata', 'uid']))
  const jobPods = pods.filter((pod) => podBelongsToJob(pod, jobName, jobUid))
  if (jobPods.length === 0) {
    // Suspension can remove the failed Pod before the Job controller publishes Failed.
    // A policy failure is recorded on the Job itself and survives Pod garbage collection.
    return Boolean(
      jobUid &&
      jobName &&
      readNested(job, ['spec', 'suspend']) === true &&
      hasJobCondition(job, 'Suspended') &&
      uncountedFailedUids.length === 0 &&
      Array.isArray(status.conditions) &&
      status.conditions.some((raw) => {
        const condition = asRecord(raw)
        return (
          condition?.type === 'FailureTarget' && condition.status === 'True' && condition.reason === 'PodFailurePolicy'
        )
      }),
    )
  }

  if (uncountedFailedUids.length > 0) {
    const observedUids = new Set(
      jobPods.map((pod) => asString(readNested(pod, ['metadata', 'uid']))).filter((uid): uid is string => Boolean(uid)),
    )
    if (uncountedFailedUids.some((uid) => !observedUids.has(uid))) return false
  }

  if (jobPods.some((pod) => !isPodProvenStopped(pod))) return false
  return jobPods.some((pod) => asString(readNested(pod, ['status', 'phase'])) === 'Failed')
}

export const listPodsForJob = async (
  kube: Pick<KubernetesClient, 'list'>,
  namespace: string,
  jobName: string,
  jobUid: string | null,
): Promise<Record<string, unknown>[]> => {
  const byKey = new Map<string, Record<string, unknown>>()
  for (const selector of [`job-name=${jobName}`, `batch.kubernetes.io/job-name=${jobName}`]) {
    const listed = await kube.list('pods', namespace, selector)
    if (!Array.isArray(listed.items) || readNested(listed, ['metadata', 'continue'])) {
      throw new Error('Incomplete pod listing for Job failure classification')
    }
    for (const raw of listed.items) {
      const pod = asRecord(raw)
      if (!pod || !podBelongsToJob(pod, jobName, jobUid)) continue
      const key =
        asString(readNested(pod, ['metadata', 'uid'])) ?? asString(readNested(pod, ['metadata', 'name'])) ?? 'unknown'
      byKey.set(key, pod)
    }
  }
  return Array.from(byKey.values())
}

export const isJobTerminallyFailed = async (
  kube: Partial<Pick<KubernetesClient, 'list'>> | null | undefined,
  namespace: string,
  job: Record<string, unknown>,
): Promise<boolean> => {
  if (isJobComplete(job)) return false
  if (hasJobCondition(job, 'Failed')) return true
  if (!hasJobCondition(job, 'FailureTarget')) return false

  const status = asRecord(job.status) ?? {}
  if (Number(status.active ?? 0) > 0 || Number(status.terminating ?? 0) > 0 || Number(status.ready ?? 0) > 0)
    return false

  const jobName = asString(readNested(job, ['metadata', 'name']))
  if (!kube?.list || !jobName) return false

  const pods = await listPodsForJob(
    { list: kube.list },
    namespace,
    jobName,
    asString(readNested(job, ['metadata', 'uid'])),
  )
  return isJobTerminallyFailedWithPods(job, pods)
}

export const extractJobFailureDetail = (job: Record<string, unknown>, fallback: FailureFallback) => {
  const status = asRecord(job.status) ?? {}
  const conditions = Array.isArray(status.conditions) ? status.conditions : []
  for (const targetType of ['Failed', 'FailureTarget'] as const) {
    for (let index = conditions.length - 1; index >= 0; index -= 1) {
      const condition = asRecord(conditions[index])
      if (!condition) continue
      if (asString(condition.type) !== targetType || asString(condition.status) !== 'True') continue
      const reason = asString(condition.reason) ?? fallback.reason
      const message = asString(condition.message) ?? asString(condition.reason) ?? fallback.message
      return { reason, message }
    }
  }

  const statusReason = asString(status.reason)
  const statusMessage = asString(status.message)
  if (statusReason || statusMessage) {
    return {
      reason: statusReason ?? fallback.reason,
      message: statusMessage ?? statusReason ?? fallback.message,
    }
  }

  return fallback
}
