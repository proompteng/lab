import { vi } from 'vitest'

import type { TokenReviewIdentity } from '../../linear-mcp/identity'
import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import { RESTATE_INVOCATION, WORKSPACE_UID } from '../durable-agent-run/launch'
import { runWorkspaceClaimName } from '../durable-agent-run/workspace'
import { RESOURCE_MAP } from '../kube-types'
import {
  AGENT_RUN_TOOLS_AUDIENCE,
  AGENT_RUN_TOOLS_MOUNT_PATH,
  ATTEMPT_GENERATION_ANNOTATION,
  RELAY_ALLOWED_ACTIONS_ANNOTATION,
  WORKSPACE_ACCESS_ANNOTATION,
} from './contracts'
import { createAgentRunOperationIdentityVerifier, type AgentRunOperationIdentityConfig } from './identity'

export type RunFixtureOptions = {
  namespace?: string
  runName?: string
  runUid?: string
  serviceAccount?: string
  agentName?: string
  providerName?: string
  podName?: string
  podUid?: string
  jobName?: string
  jobUid?: string
  workspaceUid?: string
  attemptGeneration?: number
  restateInvocationId?: string
  allowedRelayActions?: string[]
  workspaceAccess?: 'read-only' | 'read-write'
  token?: string
  identityConfig?: Partial<AgentRunOperationIdentityConfig>
}

export const createAgentRunToolsFixture = (options: RunFixtureOptions = {}) => {
  const namespace = options.namespace ?? 'agents'
  const runName = options.runName ?? 'durable-run-1'
  const runUid = options.runUid ?? '11111111-2222-4333-8444-555555555555'
  const serviceAccount = options.serviceAccount ?? 'codex-runner'
  const agentName = options.agentName ?? 'codex-agent'
  const providerName = options.providerName ?? 'codex'
  const podName = options.podName ?? `${runName}-pod-1`
  const podUid = options.podUid ?? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const jobName = options.jobName ?? `${runName}-job`
  const jobUid = options.jobUid ?? '99999999-8888-4777-8666-555555555555'
  const workspaceUid = options.workspaceUid ?? 'ws-uid-11111111-2222-4333'
  const attemptGeneration = options.attemptGeneration ?? 1
  const restateInvocationId = options.restateInvocationId ?? 'inv_durable_001'
  const token = options.token ?? `projected-token-${runUid}`
  const claimName = runWorkspaceClaimName(runUid)

  const run: Record<string, unknown> = {
    apiVersion: 'agents.proompteng.ai/v1alpha1',
    kind: 'AgentRun',
    metadata: {
      name: runName,
      namespace,
      uid: runUid,
      deletionTimestamp: null as string | null,
      annotations: {
        ...(options.allowedRelayActions
          ? { [RELAY_ALLOWED_ACTIONS_ANNOTATION]: JSON.stringify(options.allowedRelayActions) }
          : {}),
        ...(options.workspaceAccess ? { [WORKSPACE_ACCESS_ANNOTATION]: options.workspaceAccess } : {}),
      } as Record<string, string | undefined>,
    },
    spec: {
      agentRef: { name: agentName },
      runtime: { type: 'job', config: { execution: 'restate' } },
      vcsPolicy: { mode: options.workspaceAccess ?? 'read-write' },
    },
    status: {
      phase: 'Running',
      specHash: '',
      vcs: { repository: 'proompteng/lab' },
      runtimeRef: {
        type: 'job',
        name: jobName,
        namespace,
        uid: jobUid,
        podUid,
        workspaceUid,
        attemptGeneration,
        restateInvocationId,
      },
    },
  }
  const specHash = hashAgentRunImmutableSpec(run)
  ;(run.status as Record<string, unknown>).specHash = specHash

  const pod: Record<string, unknown> = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: podName,
      namespace,
      uid: podUid,
      deletionTimestamp: null as string | null,
      annotations: {
        [ATTEMPT_GENERATION_ANNOTATION]: String(attemptGeneration),
      } as Record<string, string | undefined>,
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: jobName, uid: jobUid }],
    },
    spec: {
      serviceAccountName: serviceAccount,
    },
    status: {
      phase: 'Running',
    },
  }

  const job: Record<string, unknown> = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: jobName,
      namespace,
      uid: jobUid,
      deletionTimestamp: null as string | null,
      labels: {
        'agents.proompteng.ai/agent-run': runName,
        'agents.proompteng.ai/run-uid': runUid,
        'agents.proompteng.ai/provider': providerName,
      } as Record<string, string | undefined>,
      annotations: {
        [WORKSPACE_UID]: workspaceUid,
        [ATTEMPT_GENERATION_ANNOTATION]: String(attemptGeneration),
        [RESTATE_INVOCATION]: restateInvocationId,
        [AGENT_RUN_SPEC_HASH_ANNOTATION]: specHash,
      } as Record<string, string | undefined>,
      ownerReferences: [{ apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: runName, uid: runUid }],
    },
    spec: {
      template: {
        spec: {
          serviceAccountName: serviceAccount,
          volumes: [
            {
              name: 'agent-run-tools-token',
              projected: {
                sources: [{ serviceAccountToken: { audience: AGENT_RUN_TOOLS_AUDIENCE, path: 'token' } }],
              },
            },
          ],
          containers: [
            {
              name: 'agent-runner',
              volumeMounts: [
                {
                  name: 'agent-run-tools-token',
                  mountPath: AGENT_RUN_TOOLS_MOUNT_PATH,
                  readOnly: true,
                },
              ],
            },
          ],
        },
      },
    },
  }

  const pvc: Record<string, unknown> = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: claimName,
      namespace,
      uid: workspaceUid,
      deletionTimestamp: null as string | null,
      labels: {
        'agents.proompteng.ai/agent-run': runName,
        'agents.proompteng.ai/run-uid': runUid,
        'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
      },
      ownerReferences: [
        {
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          name: runName,
          uid: runUid,
          controller: true,
        },
      ],
    },
    spec: {
      accessModes: ['ReadWriteOncePod'],
      volumeMode: 'Filesystem',
      storageClassName: 'rook-ceph-block',
      resources: { requests: { storage: '16Gi' } },
    },
    status: { phase: 'Bound' },
  }

  const agent: Record<string, unknown> = {
    apiVersion: 'agents.proompteng.ai/v1alpha1',
    kind: 'Agent',
    metadata: { name: agentName, namespace },
    spec: {
      providerRef: { name: providerName },
      security: {
        allowedServiceAccounts: [serviceAccount],
      },
    },
  }

  const provider: Record<string, unknown> = {
    apiVersion: 'agents.proompteng.ai/v1alpha1',
    kind: 'AgentProvider',
    metadata: { name: providerName, namespace },
    spec: {
      workload: {
        serviceAccountName: serviceAccount,
        serviceAccountToken: { audience: AGENT_RUN_TOOLS_AUDIENCE },
      },
    },
  }

  const extraPods = new Map<string, Record<string, unknown>>()
  const extraJobs = new Map<string, Record<string, unknown>>()
  const configMaps = new Map<string, Record<string, unknown>>()

  const tokenReviews = new Map<string, TokenReviewIdentity>([
    [
      token,
      {
        authenticated: true,
        audiences: [AGENT_RUN_TOOLS_AUDIENCE],
        username: `system:serviceaccount:${namespace}:${serviceAccount}`,
        groups: [`system:serviceaccounts:${namespace}`],
        extra: {
          'authentication.kubernetes.io/pod-name': [podName],
          'authentication.kubernetes.io/pod-uid': [podUid],
        },
        error: null,
      },
    ],
  ])

  const get = vi.fn(async (kind: string, name: string, ns: string) => {
    if (ns !== namespace) return null
    if (kind === 'pod') {
      if (name === podName) return structuredClone(pod)
      const extra = extraPods.get(name)
      return extra ? structuredClone(extra) : null
    }
    if (kind === 'job') {
      if (name === jobName) return structuredClone(job)
      const extra = extraJobs.get(name)
      return extra ? structuredClone(extra) : null
    }
    if (kind === RESOURCE_MAP.AgentRun && name === runName) return structuredClone(run)
    if (kind === RESOURCE_MAP.PersistentVolumeClaim && name === claimName) return structuredClone(pvc)
    if (kind === RESOURCE_MAP.Agent && name === agentName) return structuredClone(agent)
    if (kind === RESOURCE_MAP.AgentProvider && name === providerName) return structuredClone(provider)
    if (kind === 'configmap') {
      const cm = configMaps.get(name)
      return cm ? structuredClone(cm) : null
    }
    return null
  })

  const reviewToken = vi.fn(async (rawToken: string, audience: string): Promise<TokenReviewIdentity> => {
    const entry = tokenReviews.get(rawToken)
    if (!entry) {
      return {
        authenticated: false,
        audiences: [],
        username: null,
        groups: [],
        extra: {},
        error: 'invalid token',
      }
    }
    return {
      ...entry,
      audiences: entry.audiences.includes(audience) ? entry.audiences : [],
    }
  })

  const verifier = createAgentRunOperationIdentityVerifier(
    {
      namespaces: [namespace],
      ...options.identityConfig,
    },
    { get },
    reviewToken,
  )

  // Helper to advance the AgentRun to a new attempt generation with a new Job, Pod, and projected token.
  const promoteAttempt = (nextGeneration: number) => {
    const nextJobName = `${runName}-job-${nextGeneration}`
    const nextJobUid = `99999999-8888-4777-8666-${String(nextGeneration).padStart(12, '0')}`
    const nextPodName = `${runName}-pod-${nextGeneration}`
    const nextPodUid = `aaaaaaaa-bbbb-4ccc-8ddd-${String(nextGeneration).padStart(12, '0')}`
    const nextToken = `projected-token-${runUid}-attempt-${nextGeneration}`

    const nextJob = structuredClone(job)
    ;(nextJob.metadata as Record<string, unknown>).name = nextJobName
    ;(nextJob.metadata as Record<string, unknown>).uid = nextJobUid
    ;(nextJob.metadata as { annotations: Record<string, string> }).annotations[ATTEMPT_GENERATION_ANNOTATION] =
      String(nextGeneration)
    extraJobs.set(nextJobName, nextJob)

    const nextPod = structuredClone(pod)
    ;(nextPod.metadata as Record<string, unknown>).name = nextPodName
    ;(nextPod.metadata as Record<string, unknown>).uid = nextPodUid
    ;(nextPod.metadata as { annotations: Record<string, string> }).annotations[ATTEMPT_GENERATION_ANNOTATION] =
      String(nextGeneration)
    ;(nextPod.metadata as { ownerReferences: Array<Record<string, unknown>> }).ownerReferences = [
      { apiVersion: 'batch/v1', kind: 'Job', name: nextJobName, uid: nextJobUid },
    ]
    extraPods.set(nextPodName, nextPod)

    const runtimeRef = (run.status as { runtimeRef: Record<string, unknown> }).runtimeRef
    runtimeRef.name = nextJobName
    runtimeRef.uid = nextJobUid
    runtimeRef.podUid = nextPodUid
    runtimeRef.attemptGeneration = nextGeneration

    tokenReviews.set(nextToken, {
      authenticated: true,
      audiences: [AGENT_RUN_TOOLS_AUDIENCE],
      username: `system:serviceaccount:${namespace}:${serviceAccount}`,
      groups: [`system:serviceaccounts:${namespace}`],
      extra: {
        'authentication.kubernetes.io/pod-name': [nextPodName],
        'authentication.kubernetes.io/pod-uid': [nextPodUid],
      },
      error: null,
    })

    return { nextJobName, nextJobUid, nextPodName, nextPodUid, nextToken, nextGeneration }
  }

  return {
    namespace,
    runName,
    runUid,
    serviceAccount,
    agentName,
    providerName,
    podName,
    podUid,
    jobName,
    jobUid,
    workspaceUid,
    attemptGeneration,
    restateInvocationId,
    claimName,
    token,
    run,
    pod,
    job,
    pvc,
    agent,
    provider,
    extraPods,
    extraJobs,
    configMaps,
    tokenReviews,
    get,
    reviewToken,
    verifier,
    promoteAttempt,
  }
}
