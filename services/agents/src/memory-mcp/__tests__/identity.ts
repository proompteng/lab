import type { TokenReviewIdentity } from '../../linear-mcp/identity'
import { RESOURCE_MAP } from '../../server/kube-types'
import { createMemoryMcpIdentityVerifier } from '../../server/mcp-run-identity'
import { MEMORY_MCP_AUDIENCE, MEMORY_MCP_MOUNT_PATH } from '../config'

export const memoryIdentityFixture = () => {
  const namespace = 'synthesis'
  const serviceAccount = 'test-runner'
  const providerName = 'custom-provider'
  const runName = 'memory-canary'
  const runUid = 'run-uid'
  const podName = 'memory-pod'
  const podUid = 'pod-uid'
  const jobName = 'memory-job'
  const jobUid = 'job-uid'
  const run = {
    metadata: { uid: runUid },
    spec: { agentRef: { name: 'test-agent' } },
    status: {
      phase: 'Running',
      runtimeRef: { uid: jobUid, name: jobName, namespace, type: 'job' },
      vcs: { repository: 'proompteng/lab' },
    },
  }
  const pod = {
    metadata: { uid: podUid, ownerReferences: [{ kind: 'Job', apiVersion: 'batch/v1', name: jobName, uid: jobUid }] },
    spec: { serviceAccountName: serviceAccount },
    status: { phase: 'Running' },
  }
  const job = {
    metadata: {
      uid: jobUid,
      labels: { 'agents.proompteng.ai/provider': providerName, 'agents.proompteng.ai/agent-run': runName },
      ownerReferences: [{ kind: 'AgentRun', apiVersion: 'agents.proompteng.ai/v1alpha1', name: runName, uid: runUid }],
    },
    spec: {
      template: {
        spec: {
          serviceAccountName: serviceAccount,
          volumes: [
            {
              name: 'memory-token',
              projected: { sources: [{ serviceAccountToken: { audience: MEMORY_MCP_AUDIENCE, path: 'token' } }] },
            },
          ],
          containers: [{ volumeMounts: [{ name: 'memory-token', mountPath: MEMORY_MCP_MOUNT_PATH, readOnly: true }] }],
        },
      },
    },
  }
  const agent = { spec: { providerRef: { name: providerName } } }
  const review: TokenReviewIdentity = {
    authenticated: true,
    audiences: [MEMORY_MCP_AUDIENCE],
    username: `system:serviceaccount:${namespace}:${serviceAccount}`,
    groups: [`system:serviceaccounts:${namespace}`],
    extra: { 'authentication.kubernetes.io/pod-name': [podName], 'authentication.kubernetes.io/pod-uid': [podUid] },
    error: null,
  }
  let currentToken = 'test-projected-token'
  const verify = createMemoryMcpIdentityVerifier(
    ['agents', namespace],
    {
      get: async (kind, name, ns) => {
        if (ns !== namespace) return null
        switch (`${kind}/${name}`) {
          case `pod/${podName}`:
            return pod
          case `job/${jobName}`:
            return job
          case `${RESOURCE_MAP.AgentRun}/${runName}`:
            return run
          case `${RESOURCE_MAP.Agent}/test-agent`:
            return agent
          default:
            return null
        }
      },
    },
    async (token, audience) => {
      if (audience !== MEMORY_MCP_AUDIENCE) throw new Error('wrong audience in TokenReview request')
      return token === currentToken ? review : { ...review, authenticated: false }
    },
  )
  return {
    verify,
    review,
    run,
    job,
    pod,
    agent,
    rotate: (token: string) => {
      currentToken = token
    },
  }
}
