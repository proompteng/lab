import { expect, it, vi } from 'vitest'

import type { TokenReviewIdentity } from '../linear-mcp/identity'
import { RESOURCE_MAP } from '../server/kube-types'
import { McpRunIdentityError, resolveMcpRunnerBindings } from '../server/mcp-run-identity'
import { COLAB_AUDIENCE, resolveColabGatewayConfig } from './config'
import { deploymentBindings } from '../server/mcp-deployment-identity'
import { createColabIdentityVerifier } from './identity'

const gateway = resolveColabGatewayConfig({
  AGENTS_MCP_ADDITIONAL_RUNNER_BINDINGS: '{"agents":{"agy-ultra":"agy-ultra"},"private":{"external":"private-runner"}}',
})
const config = {
  runnerBindings: resolveMcpRunnerBindings(
    gateway.namespace,
    gateway.serviceAccountsByProvider,
    gateway.additionalRunnerBindings,
  ),
  audience: COLAB_AUDIENCE,
}

it('extends primary namespace bindings without trusting retired google-triage-runner or replacing primaries', () => {
  expect(gateway.serviceAccountsByProvider).toEqual({ codex: 'codex-auto-ontology-runner' })
  expect(config.runnerBindings.agents).toEqual({
    codex: 'codex-auto-ontology-runner',
    'agy-ultra': 'agy-ultra',
  })
  expect(config.runnerBindings.agents?.google).toBeUndefined()
  const defaults = resolveColabGatewayConfig({})
  expect(
    resolveMcpRunnerBindings(defaults.namespace, defaults.serviceAccountsByProvider, defaults.additionalRunnerBindings),
  ).toEqual({
    agents: { codex: 'codex-auto-ontology-runner' },
  })
  expect(() =>
    resolveMcpRunnerBindings('agents', gateway.serviceAccountsByProvider, '{"agents":{"codex":"replacement"}}'),
  ).toThrow('cannot replace a primary provider')
})
const fixture = (
  providerName: string,
  review: Partial<TokenReviewIdentity> = {},
  namespace = 'agents',
  serviceAccountOverride?: string,
) => {
  const serviceAccount = serviceAccountOverride ?? config.runnerBindings[namespace]![providerName]!
  const pod = {
    metadata: {
      uid: 'pod-uid',
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'run-job', uid: 'job-uid' }],
    },
    spec: { serviceAccountName: serviceAccount },
  }
  const job = {
    metadata: {
      uid: 'job-uid',
      ownerReferences: [{ apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: 'run', uid: 'run-uid' }],
      labels: { 'agents.proompteng.ai/agent-run': 'run', 'agents.proompteng.ai/provider': providerName },
    },
  }
  const run = {
    metadata: { uid: 'run-uid' },
    spec: { agentRef: { name: 'agent' } },
    status: { phase: 'Running' },
  }
  const provider = {
    spec: {
      workload: {
        serviceAccountName: serviceAccount,
        serviceAccountToken: { audience: 'agents.proompteng.ai/auto-ontology-mcp' },
        additionalServiceAccountTokens: [{ audience: COLAB_AUDIENCE }],
      },
    },
  }
  const resources: Record<string, Record<string, unknown>> = {
    'pod/run-pod': pod,
    'job/run-job': job,
    [`${RESOURCE_MAP.AgentRun}/run`]: run,
    [`${RESOURCE_MAP.Agent}/agent`]: { spec: { providerRef: { name: providerName } } },
    [`${RESOURCE_MAP.AgentProvider}/${providerName}`]: provider,
  }
  const get = vi.fn(async (resource: string, name: string, requestNamespace: string) => {
    expect(requestNamespace).toBe(namespace)
    return resources[`${resource}/${name}`] ?? null
  })
  const reviewToken = vi.fn(
    async (): Promise<TokenReviewIdentity> => ({
      authenticated: true,
      audiences: [COLAB_AUDIENCE],
      username: `system:serviceaccount:${namespace}:${serviceAccount}`,
      groups: [`system:serviceaccounts:${namespace}`],
      error: null,
      extra: {
        'authentication.kubernetes.io/pod-name': ['run-pod'],
        'authentication.kubernetes.io/pod-uid': ['pod-uid'],
      },
      ...review,
    }),
  )
  return {
    verify: createColabIdentityVerifier(config.runnerBindings, deploymentBindings(), { get }, reviewToken),
    reviewToken,
    get,
    run,
    pod,
    job,
    provider,
  }
}

it.each(['codex', 'agy-ultra'] as const)(
  'validates the projected token and active %s owner chain',
  async (provider) => {
    const { verify, reviewToken, run } = fixture(provider)
    await expect(verify('projected-token')).resolves.toEqual({
      agentRun: 'run',
      agentRunUid: 'run-uid',
      namespace: 'agents',
      serviceAccount: config.runnerBindings.agents![provider],
    })
    expect(reviewToken).toHaveBeenCalledWith('projected-token', COLAB_AUDIENCE)
    run.status.phase = 'Succeeded'
    await expect(verify('projected-token')).rejects.toMatchObject({ code: 'agent_run_inactive' })
    expect(reviewToken).toHaveBeenCalledTimes(2)
  },
)

it('denies the retired google-triage-runner identity even when fake cluster objects exist', async () => {
  const { verify, get } = fixture('google', {}, 'agents', 'google-triage-runner')
  await expect(verify('projected-token')).rejects.toMatchObject({ status: 403, code: 'identity_denied' })
  expect(get).not.toHaveBeenCalled()
})

it('accepts an explicit second namespace and rejects cross-namespace account combinations', async () => {
  const privateRun = fixture('external', {}, 'private')
  await expect(privateRun.verify('projected-token')).resolves.toMatchObject({
    namespace: 'private',
    serviceAccount: 'private-runner',
  })
  const mixed = fixture('external', { username: 'system:serviceaccount:private:agy-ultra' }, 'private')
  await expect(mixed.verify('projected-token')).rejects.toMatchObject({ status: 403 })
  expect(mixed.get).not.toHaveBeenCalled()
})

it.each([
  [{ authenticated: false }, 401],
  [{ audiences: ['agents.proompteng.ai/auto-ontology-mcp'] }, 401],
  [{ username: 'system:serviceaccount:other:agy-ultra' }, 403],
  [{ extra: {} }, 403],
] satisfies [Partial<TokenReviewIdentity>, number][])(
  'rejects invalid TokenReview identity %j',
  async (review, status) => {
    const { verify, get } = fixture('agy-ultra', review)
    await expect(verify('projected-token')).rejects.toMatchObject({ status })
    expect(get).not.toHaveBeenCalled()
  },
)

it('rejects a recycled Pod, provider/account mismatch, or revoked projection', async () => {
  const { verify, pod, job, provider } = fixture('agy-ultra')
  pod.metadata.uid = 'recycled-pod'
  await expect(verify('projected-token')).rejects.toMatchObject({ code: 'identity_denied' })
  pod.metadata.uid = 'pod-uid'
  job.metadata.labels['agents.proompteng.ai/provider'] = 'codex'
  await expect(verify('projected-token')).rejects.toMatchObject({ code: 'identity_denied' })
  job.metadata.labels['agents.proompteng.ai/provider'] = 'agy-ultra'
  provider.spec.workload.additionalServiceAccountTokens = []
  await expect(verify('projected-token')).rejects.toMatchObject({ code: 'identity_denied' })
})

const research = (enabled = true) => {
  const account = 'openresearch-colab'
  const owner = (kind: string, name: string) => ({
    apiVersion: 'apps/v1',
    kind,
    name,
    uid: name + '-uid',
    controller: true,
  })
  const review: TokenReviewIdentity = {
    authenticated: true,
    error: null,
    audiences: [COLAB_AUDIENCE],
    username: 'system:serviceaccount:openresearch:openresearch-colab',
    groups: ['system:serviceaccounts:openresearch'],
    extra: {
      'authentication.kubernetes.io/pod-name': ['dashboard'],
      'authentication.kubernetes.io/pod-uid': ['pod-uid'],
    },
  }
  const pod = {
    metadata: {
      uid: 'pod-uid',
      labels: { 'app.kubernetes.io/name': 'openresearch' },
      ownerReferences: [owner('ReplicaSet', 'rs')],
    },
    spec: { serviceAccountName: account },
    status: { phase: 'Running' },
  }
  const rs = { metadata: { uid: 'rs-uid', ownerReferences: [owner('Deployment', 'openresearch')] } }
  const deployment = {
    metadata: { uid: 'openresearch-uid' },
    spec: { template: { spec: { serviceAccountName: account } } },
  }
  const objects: Record<string, Record<string, unknown>> = {
    'pod/dashboard': pod,
    'replicasets/rs': rs,
    'deployment/openresearch': deployment,
  }
  const get = vi.fn(async (kind: string, name: string, ns: string) =>
    ns === 'openresearch' ? (objects[kind + '/' + name] ?? null) : null,
  )
  const reviewToken = vi.fn(async () => review)
  const bindings = deploymentBindings(
    enabled ? JSON.stringify({ openresearch: { [account]: 'openresearch' } }) : undefined,
  )
  const verify = createColabIdentityVerifier(config.runnerBindings, bindings, { get }, reviewToken)
  return { verify, review, reviewToken, pod, rs, deployment, get }
}

it('checks the audience and running Pod, ReplicaSet and Deployment before granting a pod-scoped Colab identity', async () => {
  const { verify, get, reviewToken } = research()
  await expect(verify('scoped')).resolves.toEqual({
    namespace: 'openresearch',
    serviceAccount: 'openresearch-colab',
    podName: 'dashboard',
    podUid: 'pod-uid',
  })
  expect(reviewToken).toHaveBeenCalledExactlyOnceWith('scoped', COLAB_AUDIENCE)
  expect(get.mock.calls).toEqual([
    ['pod', 'dashboard', 'openresearch'],
    ['replicasets', 'rs', 'openresearch'],
    ['deployment', 'openresearch', 'openresearch'],
  ])
  expect(deploymentBindings(resolveColabGatewayConfig({}).deployments).size).toBe(0)
  await expect(research(false).verify('scoped')).rejects.toMatchObject({ status: 403 })
})

it.each([
  [
    'wrong audience',
    (x) => {
      x.review.audiences = ['other']
    },
  ],
  [
    'unverified',
    (x) => {
      x.review.authenticated = false
    },
  ],
  [
    'unbound',
    (x) => {
      x.review.extra = {}
    },
  ],
  [
    'wrong group',
    (x) => {
      x.review.groups = []
    },
  ],
  [
    'generic service account',
    (x) => {
      x.review.username = 'system:serviceaccount:openresearch:default'
    },
  ],
  [
    'stale pod',
    (x) => {
      x.pod.metadata.uid = 'new'
    },
  ],
  [
    'completed pod',
    (x) => {
      x.pod.status.phase = 'Succeeded'
    },
  ],
  [
    'different account',
    (x) => {
      x.pod.spec.serviceAccountName = 'default'
    },
  ],
  [
    'forged owner',
    (x) => {
      x.pod.metadata.ownerReferences[0]!.controller = false
    },
  ],
  [
    'stale ReplicaSet',
    (x) => {
      x.rs.metadata.uid = 'new'
    },
  ],
  [
    'different deployment',
    (x) => {
      x.rs.metadata.ownerReferences[0]!.name = 'unrelated'
    },
  ],
  [
    'deleting deployment',
    (x) => {
      Object.assign(x.deployment.metadata, { deletionTimestamp: 'now' })
    },
  ],
  [
    'retired service account',
    (x) => {
      x.deployment.spec.template.spec.serviceAccountName = 'default'
    },
  ],
] satisfies [string, (x: ReturnType<typeof research>) => void][])('rejects OpenResearch with %s', async (_, mutate) => {
  const fixture = research()
  mutate(fixture)
  await expect(fixture.verify('scoped')).rejects.toBeInstanceOf(McpRunIdentityError)
})
