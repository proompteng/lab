import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'
import { parseAllDocuments } from 'yaml'

import { STEERING_AUDIENCE } from '../../steering/schema'
import { RESOURCE_MAP, type KubernetesClient } from '../kube-types'

import { authorizeWorkloadIsolatedSubmissionRequest } from './agent-run-submit'
import type { AgentRunsApiStore } from './agent-run-store'
import { postAgentRunsHandler } from './agent-runs'

const createStoreMock = (): AgentRunsApiStore =>
  ({
    ready: Promise.resolve(),
    close: vi.fn(async () => {}),
    listAgentRuns: vi.fn(async () => []),
    getAgentRunByDeliveryId: vi.fn(async () => null),
    getAgentRunIdempotencyKey: vi.fn(async () => null),
    reserveAgentRunIdempotencyKey: vi.fn(async (input) => ({
      record: {
        namespace: input.namespace,
        agentName: input.agentName,
        idempotencyKey: input.idempotencyKey,
        agentRunName: null,
        agentRunUid: null,
        createdAt: new Date(),
      },
      created: true,
    })),
    deleteAgentRunIdempotencyKey: vi.fn(async () => true),
    assignAgentRunIdempotencyKey: vi.fn(async () => null),
    createAgentRun: vi.fn(async (input) => ({
      id: 'agent-run-record-1',
      agentName: input.agentName,
      deliveryId: input.deliveryId,
      provider: input.provider,
      status: input.status,
      externalRunId: input.externalRunId,
      payload: input.payload,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    createAuditEvent: vi.fn(async () => ({ id: 'audit-event-1' })),
  }) satisfies AgentRunsApiStore

const createKubeMock = (): KubernetesClient => ({
  apply: vi.fn(async (resource) => resource),
  createManifest: vi.fn(async (manifest) => {
    const resource = JSON.parse(manifest)
    return {
      ...resource,
      metadata: {
        ...((resource.metadata ?? {}) as Record<string, unknown>),
        name: 'demo-agent-run-1',
        uid: 'agent-run-uid-1',
      },
      status: { phase: 'Running' },
    }
  }),
  applyManifest: vi.fn(async () => ({})),
  applyStatus: vi.fn(async (resource) => resource),
  delete: vi.fn(async () => ({})),
  patch: vi.fn(async (_resource, _name, _namespace, patch) => patch as Record<string, unknown>),
  get: vi.fn(async (resource, name, namespace) => {
    if (resource === RESOURCE_MAP.Agent && name === 'demo-agent' && namespace === 'agents') {
      return { spec: {} }
    }
    return null
  }),
  list: vi.fn(async () => ({ items: [] })),
  logs: vi.fn(async () => ''),
  listEvents: vi.fn(async () => ({ items: [] })),
})

const buildRequest = (payload: Record<string, unknown>, url = 'http://agents.local/v1/agent-runs') =>
  new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'agent-run-request-1',
    },
    body: JSON.stringify({ agentRef: { name: 'demo-agent' }, namespace: 'agents', ...payload }),
  })

describe('AgentRun v1 API', () => {
  it('creates an AgentRun through injected Agents service dependencies', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    const idGenerator = vi.fn(() => 'policy-audit-id-1')

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        goal: { objective: 'ship the agent harness extraction', tokenBudget: 2048 },
        runtime: { type: 'job', config: { image: 'registry.example.test/lab/agents-codex-runner:test' } },
        parameters: { repository: 'proompteng/lab' },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
        idGenerator,
      },
    )

    expect(response.status).toBe(201)
    const body = (await response.json()) as { resource?: Record<string, unknown>; agentRun?: Record<string, unknown> }
    expect(body.resource?.metadata).toMatchObject({ name: 'demo-agent-run-1', uid: 'agent-run-uid-1' })
    expect(body.agentRun).toMatchObject({
      id: 'agent-run-record-1',
      agentName: 'demo-agent',
      deliveryId: 'agent-run-request-1',
      provider: 'job',
      status: 'Running',
      externalRunId: 'demo-agent-run-1',
    })
    expect(JSON.parse(vi.mocked(kube.createManifest).mock.calls[0]![0])).toEqual(
      expect.objectContaining({
        kind: 'AgentRun',
        spec: expect.objectContaining({
          agentRef: { name: 'demo-agent' },
          goal: { objective: 'ship the agent harness extraction', tokenBudget: 2048 },
          runtime: { type: 'job', config: { image: 'registry.example.test/lab/agents-codex-runner:test' } },
          idempotencyKey: 'agent-run-request-1',
        }),
      }),
    )
    expect(store.assignAgentRunIdempotencyKey).toHaveBeenCalledWith(
      expect.objectContaining({ agentRunName: 'demo-agent-run-1', agentRunUid: 'agent-run-uid-1' }),
    )
    expect(idGenerator).toHaveBeenCalledTimes(1)
    expect(store.createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'PolicyDecision',
        entityId: 'policy-audit-id-1',
        eventType: 'policy.allowed',
      }),
    )
  })

  it('continues AgentRun submissions when audit persistence times out', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(store.createAuditEvent).mockRejectedValue(new Error('Query read timeout'))

    try {
      const response = await postAgentRunsHandler(
        buildRequest({
          implementation: { text: 'Implement the requested change.' },
          runtime: { type: 'job', config: {} },
          parameters: { repository: 'proompteng/lab' },
        }),
        {
          storeFactory: () => store,
          kubeClient: kube,
          validatePolicies: vi.fn(async () => {}),
        },
      )

      expect(response.status).toBe(201)
      expect(kube.createManifest).toHaveBeenCalled()
      expect(store.createAgentRun).toHaveBeenCalled()
      expect(store.createAuditEvent).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('injects runtime config for idempotency instead of reading global process env', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
        runtimeConfig: {
          env: {
            AGENTS_AGENTRUN_IDEMPOTENCY_ENABLED: 'false',
          },
        },
      },
    )

    expect(response.status).toBe(201)
    expect(store.getAgentRunIdempotencyKey).not.toHaveBeenCalled()
    expect(store.reserveAgentRunIdempotencyKey).not.toHaveBeenCalled()
    expect(store.assignAgentRunIdempotencyKey).not.toHaveBeenCalled()
    expect(kube.createManifest).toHaveBeenCalled()
  })

  it.each([
    ['runtime.config.nodeSelector', { nodeSelector: { "'kubernetes.io/hostname'": 'turin' } }, {}, true],
    ['runtime.config.resources.requests', { resources: { requests: { 'bad/key/gpu': '1' } } }, {}, false],
    ['workload.resources.requests', {}, { resources: { requests: { '"nvidia.com/gpu"': '1' } } }, true],
    ['workload.resources.limits', {}, { resources: { limits: { "'nvidia.com/gpu'": '1' } } }, false],
    ['runtime.config.nodeSelector', { nodeSelector: { ['a'.repeat(64)]: 'value' } }, {}, false],
  ] as const)(
    'rejects invalid Kubernetes keys in %s before reserving a run',
    async (path, config, workload, dryRun) => {
      const store = createStoreMock()
      const kube = createKubeMock()
      const response = await postAgentRunsHandler(
        buildRequest(
          { implementation: { text: 'Run tests.' }, runtime: { type: 'job', config }, workload },
          `http://agents.local/v1/agent-runs?dryRun=${dryRun}`,
        ),
        { storeFactory: () => store, kubeClient: kube, validatePolicies: vi.fn(async () => {}) },
      )

      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toContain(path)
      expect(kube.createManifest).not.toHaveBeenCalled()
      expect(store.reserveAgentRunIdempotencyKey).not.toHaveBeenCalled()
      expect(store.createAgentRun).not.toHaveBeenCalled()
    },
  )

  it('rejects invalid resource keys on the affected workflow step', async () => {
    const kube = createKubeMock()
    const response = await postAgentRunsHandler(
      buildRequest({
        implementationSpecRef: { name: 'demo-impl' },
        runtime: { type: 'workflow' },
        workflow: {
          steps: [{ name: 'plan' }, { name: 'train', workload: { resources: { limits: { 'Bad.Prefix/gpu': '1' } } } }],
        },
      }),
      { storeFactory: createStoreMock, kubeClient: kube, validatePolicies: vi.fn(async () => {}) },
    )
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toContain(
      'workflow.steps[1].workload.resources.limits',
    )
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('preserves qualified hardware names and unqualified resource names in the submitted job', async () => {
    const config = { nodeSelector: { 'kubernetes.io/hostname': 'turin', 'Pool.Name_1': 'one' } }
    const workload = { resources: { requests: { 'nvidia.com/gpu': '1', memory: '16Gi', 'hugepages-2Mi': '4Mi' } } }
    const kube = createKubeMock()
    const response = await postAgentRunsHandler(
      buildRequest({ implementation: { text: 'Run tests.' }, runtime: { type: 'job', config }, workload }),
      { storeFactory: createStoreMock, kubeClient: kube, validatePolicies: vi.fn(async () => {}) },
    )
    expect(response.status).toBe(201)
    expect(JSON.parse(vi.mocked(kube.createManifest).mock.calls[0]![0])).toMatchObject({
      spec: { runtime: { config }, workload },
    })
  })

  it('previews AgentRun dry-runs without creating resources or projection records', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    const validatePolicies = vi.fn(async () => {})
    const idGenerator = vi.fn(() => 'policy-audit-id-1')

    const response = await postAgentRunsHandler(
      buildRequest(
        {
          implementation: { text: 'Implement the requested change.' },
          runtime: { type: 'job', config: {} },
          parameters: { repository: 'proompteng/lab' },
        },
        'http://agents.local/v1/agent-runs?dryRun=true',
      ),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies,
        idGenerator,
        runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.example.test/lab/default-runner:test' } },
      },
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      ok: true,
      dryRun: true,
      idempotent: false,
      namespace: 'agents',
      agentName: 'demo-agent',
      resolvedWorkloadImage: 'registry.example.test/lab/default-runner:test',
      resolvedWorkloadImageSource: 'controller-default',
    })
    expect(validatePolicies).toHaveBeenCalledTimes(1)
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(store.reserveAgentRunIdempotencyKey).not.toHaveBeenCalled()
    expect(store.assignAgentRunIdempotencyKey).not.toHaveBeenCalled()
    expect(store.createAgentRun).not.toHaveBeenCalled()
    expect(store.createAuditEvent).not.toHaveBeenCalled()
    expect(idGenerator).not.toHaveBeenCalled()
  })

  it('resolves provider workload image in AgentRun dry-run previews', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.get)
      .mockResolvedValueOnce({
        metadata: { name: 'anypi-agent' },
        spec: { providerRef: { name: 'anypi' } },
      })
      .mockResolvedValueOnce({
        metadata: { name: 'anypi' },
        spec: {
          binary: '/usr/local/bin/anypi-runner',
          workload: {
            image:
              'registry.ide-newton.ts.net/lab/anypi:a5796fc2b@sha256:4e4e7ac9f646c061baaa7478ae42bf3acefc2ab46b2640ffa52b677cb8ed86ca',
          },
        },
      })

    const response = await postAgentRunsHandler(
      buildRequest(
        {
          agentRef: { name: 'anypi-agent' },
          implementation: { text: 'Implement the requested change.' },
          runtime: { type: 'job', config: {} },
          parameters: { repository: 'proompteng/lab' },
        },
        'http://agents.local/v1/agent-runs?dryRun=All',
      ),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
        runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.example.test/lab/default-runner:test' } },
      },
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      ok: true,
      dryRun: true,
      providerName: 'anypi',
      resolvedWorkloadImage:
        'registry.ide-newton.ts.net/lab/anypi:a5796fc2b@sha256:4e4e7ac9f646c061baaa7478ae42bf3acefc2ab46b2640ffa52b677cb8ed86ca',
      resolvedWorkloadImageSource: 'provider',
    })
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(store.createAgentRun).not.toHaveBeenCalled()
  })

  it('admits a provider service account and source that are allowlisted by the Agent', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.get)
      .mockResolvedValueOnce({
        metadata: { name: 'codex-linear-agent' },
        spec: {
          providerRef: { name: 'codex-linear' },
          security: {
            allowedServiceAccounts: ['codex-linear-runner'],
            allowedImplementationSourceProviders: ['linear'],
          },
        },
      })
      .mockResolvedValueOnce({
        metadata: { name: 'codex-linear' },
        spec: { workload: { serviceAccountName: 'codex-linear-runner' } },
      })

    const response = await postAgentRunsHandler(
      buildRequest({
        agentRef: { name: 'codex-linear-agent' },
        implementation: {
          text: 'Implement the issue.',
          source: { provider: 'linear', externalId: 'PROOMPT-123' },
        },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(201)
    expect(kube.createManifest).toHaveBeenCalled()
  })

  it('rejects a source provider outside the Agent allowlist before creating an AgentRun', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.get).mockResolvedValueOnce({
      metadata: { name: 'codex-linear-agent' },
      spec: {
        security: { allowedImplementationSourceProviders: ['linear'] },
      },
    })

    const response = await postAgentRunsHandler(
      buildRequest({
        agentRef: { name: 'codex-linear-agent' },
        implementation: {
          text: 'Implement the issue.',
          source: { provider: 'github', externalId: '123' },
        },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('implementation source provider github is not allowed'),
    })
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(store.createAgentRun).not.toHaveBeenCalled()
  })

  it('rejects a workflow step source outside the Agent allowlist', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.get).mockResolvedValueOnce({
      metadata: { name: 'codex-linear-agent' },
      spec: { security: { allowedImplementationSourceProviders: ['linear'] } },
    })

    const response = await postAgentRunsHandler(
      buildRequest({
        agentRef: { name: 'codex-linear-agent' },
        implementation: {
          text: 'Implement the Linear issue.',
          source: { provider: 'linear', externalId: 'PROOMPT-123' },
        },
        runtime: { type: 'workflow', config: {} },
        workflow: {
          steps: [
            {
              name: 'implement',
              implementation: {
                text: 'Attempt to replace the source.',
                source: { provider: 'github', externalId: 'proompteng/lab#123' },
              },
            },
          ],
        },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('implementation source provider github is not allowed'),
    })
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('rejects invalid AgentRun dry-run values before mutating state', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()

    const response = await postAgentRunsHandler(
      buildRequest(
        {
          implementation: { text: 'Implement the requested change.' },
          runtime: { type: 'job', config: {} },
        },
        'http://agents.local/v1/agent-runs?dryRun=maybe',
      ),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(400)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toContain('dryRun must be true, false, or All')
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(store.createAgentRun).not.toHaveBeenCalled()
    expect(store.createAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    { agent: 'exempt-agent', sharedRunning: true, expectedStatus: 201 },
    { agent: 'demo-agent', sharedRunning: false, expectedStatus: 201 },
    { agent: 'demo-agent', sharedRunning: true, expectedStatus: 429 },
  ])(
    'enforces active admission limits only for capped agents ($agent, $sharedRunning)',
    async ({ agent, sharedRunning, expectedStatus }) => {
      const kube = createKubeMock()
      vi.mocked(kube.get).mockResolvedValue({ spec: {} })
      const running = (name: string) => ({ spec: { agentRef: { name } }, status: { phase: 'Running' } })
      vi.mocked(kube.list).mockResolvedValue({
        items: [running('exempt-agent'), ...(sharedRunning ? [running('demo-agent')] : [])],
      })

      const response = await postAgentRunsHandler(
        buildRequest({
          agentRef: { name: agent },
          implementation: { text: 'Run the requested task.' },
          runtime: { type: 'job' },
        }),
        {
          storeFactory: createStoreMock,
          kubeClient: kube,
          validatePolicies: vi.fn(async () => {}),
          runtimeConfig: {
            env: {
              AGENTS_CONTROLLER_NAMESPACES: 'agents',
              AGENTS_CONTROLLER_CONCURRENCY_UNCAPPED_AGENTS: 'agents/exempt-agent',
              AGENTS_CONTROLLER_CONCURRENCY_NAMESPACE: '1',
              AGENTS_CONTROLLER_CONCURRENCY_CLUSTER: '1',
            },
          },
        },
      )

      expect(response.status).toBe(expectedStatus)
    },
  )

  it('injects runtime config into admission queue limits instead of reading global process env', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.list).mockResolvedValue({
      items: [
        {
          metadata: { name: 'queued-agent-run', namespace: 'agents' },
          spec: { parameters: { repository: 'proompteng/lab' } },
          status: { phase: 'Pending' },
        },
      ],
    })

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
        parameters: { repository: 'proompteng/lab' },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
        runtimeConfig: {
          env: {
            AGENTS_CONTROLLER_QUEUE_NAMESPACE: '1',
          },
        },
      },
    )

    expect(response.status).toBe(429)
    const body = (await response.json()) as {
      error?: string
      details?: { scope?: string; limit?: number; queued?: number }
    }
    expect(body.error).toBe('Namespace agents reached queue limit')
    expect(body.details).toMatchObject({ scope: 'namespace', limit: 1, queued: 1 })
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(store.reserveAgentRunIdempotencyKey).not.toHaveBeenCalled()
    expect(store.deleteAgentRunIdempotencyKey).not.toHaveBeenCalled()
  })

  it('reclaims stale idempotency reservations using injected runtime config and clock', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(store.reserveAgentRunIdempotencyKey)
      .mockResolvedValueOnce({
        record: {
          namespace: 'agents',
          agentName: 'demo-agent',
          idempotencyKey: 'agent-run-request-1',
          agentRunName: null,
          agentRunUid: null,
          createdAt: '2026-01-20T00:00:00.000Z',
        },
        created: false,
      })
      .mockResolvedValueOnce({
        record: {
          namespace: 'agents',
          agentName: 'demo-agent',
          idempotencyKey: 'agent-run-request-1',
          agentRunName: null,
          agentRunUid: null,
          createdAt: '2026-01-20T00:00:11.000Z',
        },
        created: true,
      })

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
        runtimeConfig: {
          env: {
            AGENTS_AGENTRUN_IDEMPOTENCY_RESERVATION_TTL_SECONDS: '10',
          },
          now: () => Date.parse('2026-01-20T00:00:11.000Z'),
        },
      },
    )

    expect(response.status).toBe(201)
    expect(store.deleteAgentRunIdempotencyKey).toHaveBeenCalledWith({
      namespace: 'agents',
      agentName: 'demo-agent',
      idempotencyKey: 'agent-run-request-1',
    })
    expect(store.reserveAgentRunIdempotencyKey).toHaveBeenCalledTimes(2)
    expect(kube.createManifest).toHaveBeenCalled()
  })

  it('uses a deterministic name for an accepted Relay submission and rejects ambiguous or invalid names', async () => {
    for (const metadata of [
      { name: 'relay-original' },
      { name: 'bad/name' },
      { name: 'relay-original', generateName: 'other-' },
    ]) {
      const store = createStoreMock(),
        kube = createKubeMock()
      const response = await postAgentRunsHandler(
        buildRequest({
          metadata,
          implementation: { text: 'Task' },
          runtime: { type: 'job', config: {} },
        }),
        { storeFactory: () => store, kubeClient: kube, validatePolicies: vi.fn(async () => {}) },
      )
      if (metadata.name === 'relay-original' && !metadata.generateName) {
        expect(response.status).toBe(201)
        expect(JSON.parse(vi.mocked(kube.createManifest).mock.calls[0]![0])).toEqual(
          expect.objectContaining({ metadata: expect.objectContaining({ name: 'relay-original' }) }),
        )
      } else {
        expect(response.status).toBe(400)
        expect(kube.createManifest).not.toHaveBeenCalled()
      }
    }
  })

  it('rejects a reused explicit name without replacing the accepted run or creating another projection', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    const resources = new Map<string, Record<string, unknown>>()
    vi.mocked(kube.createManifest).mockImplementation(async (manifest) => {
      const resource = JSON.parse(manifest)
      if (resources.has(resource.metadata.name)) throw Object.assign(new Error('AlreadyExists'), { code: 409 })
      resource.metadata.uid = 'original-uid'
      resources.set(resource.metadata.name, resource)
      return resource
    })
    const submit = (key: string, text: string) => {
      const request = buildRequest({
        metadata: { name: 'relay-original' },
        implementation: { text },
        runtime: { type: 'job', config: {} },
      })
      request.headers.set('idempotency-key', key)
      return postAgentRunsHandler(request, {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      })
    }
    expect((await submit('first-request', 'Original task')).status).toBe(201)
    const original = structuredClone(resources.get('relay-original'))
    const response = await submit('second-request', 'Replacement task')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'AgentRun name already exists' })
    expect(resources.get('relay-original')).toEqual(original)
    expect(kube.apply).not.toHaveBeenCalled()
    expect(store.createAgentRun).toHaveBeenCalledTimes(1)
    expect(store.assignAgentRunIdempotencyKey).toHaveBeenCalledTimes(1)
  })

  it('preserves submitted AgentRun metadata while keeping Agents delivery labels authoritative', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()

    const response = await postAgentRunsHandler(
      buildRequest({
        metadata: {
          generateName: 'domain-owned-run-',
          labels: {
            'domain.example/purpose': 'market-context',
            'agents.proompteng.ai/delivery-id': 'caller-must-not-win',
          },
          annotations: {
            'domain.example/request-id': 'request-1',
          },
        },
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(201)
    expect(JSON.parse(vi.mocked(kube.createManifest).mock.calls[0]![0])).toEqual(
      expect.objectContaining({
        metadata: expect.objectContaining({
          generateName: 'domain-owned-run-',
          namespace: 'agents',
          labels: {
            'domain.example/purpose': 'market-context',
            'agents.proompteng.ai/delivery-id': 'agent-run-request-1',
          },
          annotations: {
            'domain.example/request-id': 'request-1',
          },
        }),
      }),
    )
  })

  it('preserves workflow timeout and loop fields submitted through the Agents API', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()

    const response = await postAgentRunsHandler(
      buildRequest({
        implementationSpecRef: { name: 'demo-impl' },
        runtime: { type: 'workflow', config: {} },
        workflow: {
          steps: [
            {
              name: 'plan',
              timeoutSeconds: 120,
              retries: 2,
              retryBackoffSeconds: 15,
              loop: {
                maxIterations: 3,
                condition: {
                  type: 'cel',
                  expression: 'state.done == true',
                  source: {
                    type: 'file',
                    path: '/workspace/state.json',
                    onMissing: 'stop',
                    onInvalid: 'fail',
                  },
                },
                state: {
                  required: true,
                  volumeNames: ['workflow-state'],
                },
              },
            },
          ],
        },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(201)
    expect(JSON.parse(vi.mocked(kube.createManifest).mock.calls[0]![0])).toEqual(
      expect.objectContaining({
        spec: expect.objectContaining({
          workflow: {
            steps: [
              expect.objectContaining({
                name: 'plan',
                timeoutSeconds: 120,
                retries: 2,
                retryBackoffSeconds: 15,
                loop: {
                  maxIterations: 3,
                  condition: {
                    type: 'cel',
                    expression: 'state.done == true',
                    source: {
                      type: 'file',
                      path: '/workspace/state.json',
                      onMissing: 'stop',
                      onInvalid: 'fail',
                    },
                  },
                  state: {
                    required: true,
                    volumeNames: ['workflow-state'],
                  },
                },
              }),
            ],
          },
        }),
      }),
    )
  })

  it('keeps raw idempotency in storage and spec while normalizing the Kubernetes delivery label', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    const request = new Request('http://agents.local/v1/agent-runs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'domain/request:with spaces and slashes',
      },
      body: JSON.stringify({
        agentRef: { name: 'demo-agent' },
        namespace: 'agents',
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
    })

    const response = await postAgentRunsHandler(request, {
      storeFactory: () => store,
      kubeClient: kube,
      validatePolicies: vi.fn(async () => {}),
    })

    expect(response.status).toBe(201)
    expect(store.reserveAgentRunIdempotencyKey).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'domain/request:with spaces and slashes' }),
    )
    expect(JSON.parse(vi.mocked(kube.createManifest).mock.calls[0]![0])).toEqual(
      expect.objectContaining({
        metadata: expect.objectContaining({
          labels: {
            'agents.proompteng.ai/delivery-id': 'domain-request-with-spaces-and-slashes-a7c31d4acb3e',
          },
        }),
        spec: expect.objectContaining({
          idempotencyKey: 'domain/request:with spaces and slashes',
        }),
      }),
    )
  })

  it('rejects AgentRun prompt overrides in the extracted API package', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Use the implementation text.' },
        runtime: { type: 'job', config: {} },
        parameters: { prompt: 'override implementation text' },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(400)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toContain('parameters.prompt is not allowed')
    expect(kube.createManifest).not.toHaveBeenCalled()
    expect(store.createAgentRun).not.toHaveBeenCalled()
  })

  it('categorizes Kubernetes create failures and closes the store', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.createManifest).mockRejectedValueOnce(new Error('api server refused AgentRun apply'))

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: { image: 'registry.example.test/lab/agents-codex-runner:test' } },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(502)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toContain('kubernetes create-agent-run failed')
    expect(body.error).toContain('api server refused AgentRun apply')
    expect(store.deleteAgentRunIdempotencyKey).toHaveBeenCalledWith({
      namespace: 'agents',
      agentName: 'demo-agent',
      idempotencyKey: 'agent-run-request-1',
    })
    expect(store.createAgentRun).not.toHaveBeenCalled()
    expect(store.close).toHaveBeenCalledTimes(1)
  })

  it('categorizes store open failures as storage failures', async () => {
    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => {
          throw new Error('database pool unavailable')
        },
        kubeClient: createKubeMock(),
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(503)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toContain('agent run storage open-store failed')
    expect(body.error).toContain('database pool unavailable')
  })

  it('keeps policy denials as forbidden when denied-audit persistence fails', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(store.createAuditEvent).mockRejectedValueOnce(new Error('audit store timeout'))

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {
          throw new Error('budget denied')
        }),
      },
    )

    expect(response.status).toBe(403)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toContain('policy denied for Agent agents/demo-agent')
    expect(body.error).toContain('budget denied')
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('preserves the original Kubernetes create failure when idempotency cleanup fails', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.createManifest).mockRejectedValueOnce(new Error('api server refused AgentRun apply'))
    vi.mocked(store.deleteAgentRunIdempotencyKey).mockRejectedValueOnce(new Error('cleanup failed'))

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(502)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toContain('kubernetes create-agent-run failed')
    expect(body.error).toContain('api server refused AgentRun apply')
    expect(body.error).not.toContain('cleanup failed')
  })

  it('returns existing delivery-id submissions as idempotent successes', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(store.getAgentRunByDeliveryId).mockResolvedValueOnce({
      id: 'existing-record-1',
      agentName: 'demo-agent',
      deliveryId: 'agent-run-request-1',
      provider: 'job',
      status: 'Running',
      externalRunId: 'existing-agent-run',
      payload: { request: { namespace: 'agents' } },
    })
    vi.mocked(kube.get).mockResolvedValueOnce({
      kind: 'AgentRun',
      metadata: { name: 'existing-agent-run', namespace: 'agents' },
      status: { phase: 'Running' },
    })

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { idempotent?: boolean; agentRun?: Record<string, unknown> }
    expect(body.idempotent).toBe(true)
    expect(body.agentRun).toMatchObject({ id: 'existing-record-1', externalRunId: 'existing-agent-run' })
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('rejects in-progress idempotency reservations with conflict details', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(store.reserveAgentRunIdempotencyKey).mockResolvedValueOnce({
      record: {
        namespace: 'agents',
        agentName: 'demo-agent',
        idempotencyKey: 'agent-run-request-1',
        agentRunName: null,
        agentRunUid: null,
        createdAt: new Date(),
      },
      created: false,
    })

    const response = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Implement the requested change.' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies: vi.fn(async () => {}),
      },
    )

    expect(response.status).toBe(409)
    const body = (await response.json()) as {
      error?: string
      details?: { namespace?: string; agentName?: string }
    }
    expect(body.error).toBe('AgentRun creation already in progress for idempotency key')
    expect(body.details).toMatchObject({ namespace: 'agents', agentName: 'demo-agent' })
    expect(kube.createManifest).not.toHaveBeenCalled()
  })

  it('requires secretBindingRef for provider secretEnv even when secrets is explicitly empty', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    vi.mocked(kube.get).mockImplementation(async (resource, name, namespace) => {
      if (resource === RESOURCE_MAP.Agent && name === 'google-agent' && namespace === 'agents') {
        return {
          spec: {
            providerRef: { name: 'google' },
            security: { allowedSecrets: ['google-adc-auth'] },
          },
        }
      }
      if (resource === RESOURCE_MAP.AgentProvider && name === 'google' && namespace === 'agents') {
        return {
          spec: {
            binary: '/usr/local/bin/agent-runner',
            adapter: { type: 'agy-cli' },
            secretEnv: [
              { name: 'GOOGLE_APPLICATION_CREDENTIALS_JSON', secretName: 'google-adc-auth', key: 'credentials.json' },
            ],
          },
        }
      }
      return null
    })

    const validatePolicies = vi.fn(async () => {})
    const blocked = await postAgentRunsHandler(
      buildRequest({
        agentRef: { name: 'google-agent' },
        secrets: [],
        implementation: { text: 'Test literal prompt' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies,
      },
    )

    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({
      error: 'secretBindingRef is required when secrets are requested',
    })
    expect(validatePolicies).not.toHaveBeenCalled()
    expect(kube.createManifest).not.toHaveBeenCalled()

    const allowed = await postAgentRunsHandler(
      buildRequest({
        agentRef: { name: 'google-agent' },
        secrets: [],
        policy: { secretBindingRef: 'google-secrets' },
        implementation: { text: 'Test literal prompt' },
        runtime: { type: 'job', config: {} },
      }),
      {
        storeFactory: () => store,
        kubeClient: kube,
        validatePolicies,
      },
    )

    expect(allowed.status).toBe(201)
    expect(validatePolicies).toHaveBeenCalledWith(
      'agents',
      expect.objectContaining({
        secretBindingRef: 'google-secrets',
        requiredSecrets: ['google-adc-auth'],
      }),
      kube,
    )
  })

  it('validates runtime.config.execution at API submission', async () => {
    const store = createStoreMock()
    const kube = createKubeMock()
    const deps = { storeFactory: () => store, kubeClient: kube, validatePolicies: vi.fn(async () => {}) }

    for (const runtime of [
      { type: 'job', config: { execution: 'unknown' } },
      { type: 'workflow', config: { execution: 'restate' } },
      { type: 'job', config: { execution: 'restate', backoffLimit: 1 } },
      { type: 'job', config: 'not-an-object' },
    ]) {
      const rejected = await postAgentRunsHandler(
        buildRequest({
          implementation: { text: 'Test durable execution validation' },
          runtime,
        }),
        deps,
      )
      expect(rejected.status).toBe(400)
    }

    const accepted = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Test valid durable execution' },
        runtime: { type: 'job', config: { execution: 'restate' } },
      }),
      deps,
    )
    expect(accepted.status).toBe(201)

    const acceptedWorkflow = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Test valid durable workflow execution' },
        runtime: { type: 'workflow', config: { execution: 'restate' } },
        workflow: { steps: [{ name: 'step-1' }, { name: 'step-2' }] },
      }),
      deps,
    )
    expect(acceptedWorkflow.status).toBe(201)

    const rejectedLoopedWorkflow = await postAgentRunsHandler(
      buildRequest({
        implementation: { text: 'Test unsupported looped durable workflow execution' },
        runtime: { type: 'workflow', config: { execution: 'restate' } },
        workflow: { steps: [{ name: 'step-1', loop: { maxIterations: 2 } }] },
      }),
      deps,
    )
    expect(rejectedLoopedWorkflow.status).toBe(400)
  })

  it('defaults agy-ultra GitHub VCS SecretBinding strictly for agents/agy-ultra on allowed repos and preserves all denials', async () => {
    const readYaml = (relativePath: string) =>
      parseAllDocuments(readFileSync(new URL(relativePath, import.meta.url), 'utf8')).map(
        (doc) => doc.toJS() as Record<string, unknown>,
      )

    const ultraDocs = readYaml('../../../../../argocd/applications/agents/agy-ultra-agent.yaml')
    const ultraProvider = ultraDocs.find((doc) => doc.kind === 'AgentProvider')!
    const ultraAgent = ultraDocs.find((doc) => doc.kind === 'Agent')!
    const ultraSecretBinding = readYaml('../../../../../argocd/applications/agents/agy-ultra-secretbinding.yaml')[0]!
    const codexSecretBinding = readYaml('../../../../../argocd/applications/agents/codex-secretbinding.yaml')[0]!
    const githubVcsProvider = readYaml(
      '../../../../../argocd/applications/agents/codex-versioncontrolprovider.yaml',
    )[0]!

    // Verify GitOps manifest invariants directly.
    expect(ultraSecretBinding).toEqual({
      apiVersion: 'security.proompteng.ai/v1alpha1',
      kind: 'SecretBinding',
      metadata: { name: 'agy-ultra-github-token' },
      spec: {
        subjects: [{ kind: 'Agent', name: 'agy-ultra', namespace: 'agents' }],
        allowedSecrets: ['github-token'],
      },
    })
    expect((codexSecretBinding.spec as { allowedSecrets: string[] }).allowedSecrets).toHaveLength(6)
    expect(
      (codexSecretBinding.spec as { subjects: Array<{ kind: string; name: string }> }).subjects.some(
        (subject) => subject.name === 'agy-ultra',
      ),
    ).toBe(false)

    const recordsByDeliveryId = new Map<string, Record<string, unknown>>()
    const createdRuns = new Map<string, Record<string, unknown>>()
    let includeUltraBinding = true
    const kube = {
      ...createKubeMock(),
      get: vi.fn(async (resource: string, name: string, namespace: string) => {
        if (resource === RESOURCE_MAP.AgentRun) return createdRuns.get(name) ?? null
        if (resource === RESOURCE_MAP.Agent && name === 'agy-ultra' && namespace === 'agents') return ultraAgent
        if (resource === RESOURCE_MAP.AgentProvider && name === 'agy-ultra' && namespace === 'agents') {
          return ultraProvider
        }
        if (resource === RESOURCE_MAP.Agent && name === 'agy-ultra' && namespace === 'other') return ultraAgent
        if (resource === RESOURCE_MAP.AgentProvider && name === 'agy-ultra' && namespace === 'other') {
          return ultraProvider
        }
        if (resource === RESOURCE_MAP.Agent && name === 'codex-agent' && namespace === 'agents') {
          return { spec: { providerRef: { name: 'codex' } } }
        }
        if (resource === RESOURCE_MAP.AgentProvider && name === 'codex' && namespace === 'agents') {
          return { spec: {} }
        }
        if (resource === RESOURCE_MAP.SecretBinding && name === 'agy-ultra-github-token' && namespace === 'agents') {
          return includeUltraBinding ? ultraSecretBinding : null
        }
        if (resource === RESOURCE_MAP.SecretBinding && name === 'codex-github-token' && namespace === 'agents') {
          return codexSecretBinding
        }
        if (resource === RESOURCE_MAP.VersionControlProvider && name === 'github') {
          return githubVcsProvider
        }
        if (resource === RESOURCE_MAP.VersionControlProvider && name === 'gitlab' && namespace === 'agents') {
          return {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'VersionControlProvider',
            metadata: { name: 'gitlab', namespace: 'agents' },
            spec: {
              provider: 'gitlab',
              auth: { method: 'token', token: { secretRef: { name: 'gitlab-token', key: 'token' } } },
              repositoryPolicy: { allow: ['proompteng/lab'] },
            },
          }
        }
        return null
      }),
      createManifest: vi.fn(async (manifest: string) => {
        const parsed = JSON.parse(manifest) as Record<string, unknown>
        const name = 'agy-ultra-gh-1'
        const resource = {
          ...parsed,
          metadata: { ...(parsed.metadata as Record<string, unknown>), name, uid: 'uid-agy-ultra-gh-1' },
          status: { phase: 'Pending' },
        }
        createdRuns.set(name, resource)
        return resource
      }),
    } as unknown as KubernetesClient

    const store = createStoreMock()
    vi.mocked(store.getAgentRunByDeliveryId).mockImplementation(
      async (deliveryId) => (recordsByDeliveryId.get(deliveryId) as never) ?? null,
    )
    vi.mocked(store.createAgentRun).mockImplementation(async (input) => {
      const record = {
        id: `record-${input.deliveryId}`,
        ...input,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      recordsByDeliveryId.set(input.deliveryId, record)
      return record
    })

    const fakeAuthenticator = {
      review: async (token: string) => {
        if (token === 'operator-token') {
          return {
            authenticated: true,
            username: 'oidc:greg',
            groups: ['system:authenticated'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'denied-token') {
          return {
            authenticated: true,
            username: 'oidc:viewer',
            groups: ['system:authenticated'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'unrelated-sa-token') {
          return {
            authenticated: true,
            username: 'system:serviceaccount:agents:codex-auto-ontology-runner',
            groups: ['system:serviceaccounts:agents'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'runner-token') {
          return {
            authenticated: true,
            username: 'oidc:greg',
            groups: [],
            extra: {},
            audiences: [STEERING_AUDIENCE],
            error: null,
          }
        }
        return { authenticated: false, username: null, groups: [], extra: {}, audiences: [], error: 'invalid token' }
      },
      checkResource: async (reviewIdentity: { username: string | null }) => reviewIdentity.username === 'oidc:greg',
    }

    const deps = {
      storeFactory: () => store,
      kubeClient: kube,
      runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.ide-newton.ts.net/lab/agents-runner:pinned' } },
      authorizeWorkloadIsolatedSubmission: (
        request: Request,
        input: { namespace: string; providerName: string; kube: Pick<KubernetesClient, 'get'> },
      ) => authorizeWorkloadIsolatedSubmissionRequest(request, { ...input, authenticator: fakeAuthenticator }),
    }

    const submit = (
      deliveryId: string,
      payload: Record<string, unknown>,
      opts: { token?: string; dryRun?: boolean } = {},
    ) =>
      postAgentRunsHandler(
        new Request(`http://agents.local/v1/agent-runs${opts.dryRun ? '?dryRun=true' : ''}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': deliveryId,
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          },
          body: JSON.stringify(payload),
        }),
        deps,
      )

    const basePayload = {
      namespace: 'agents',
      agentRef: { name: 'agy-ultra' },
      implementation: { text: 'Open a bounded PR for proompteng/lab.' },
      runtime: { type: 'job' },
      parameters: { repository: 'proompteng/lab' },
      vcsRef: { name: 'github' },
      vcsPolicy: { required: true, mode: 'read-write' },
    }

    // Allowed: dryRun, live create, authenticated replay, explicit agy-ultra-github-token.
    const dryRun = await submit('agy-gh-dry', basePayload, { token: 'operator-token', dryRun: true })
    expect(dryRun.status).toBe(200)
    expect(await dryRun.json()).toMatchObject({
      ok: true,
      dryRun: true,
      policy: {
        secretBindingRef: 'agy-ultra-github-token',
        requiredSecrets: ['github-token'],
        subject: { kind: 'Agent', name: 'agy-ultra', namespace: 'agents' },
      },
    })

    const created = await submit('agy-gh-live', basePayload, { token: 'operator-token' })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      ok: true,
      agentRun: { deliveryId: 'agy-gh-live', externalRunId: 'agy-ultra-gh-1' },
    })

    const replay = await submit('agy-gh-live', basePayload, { token: 'operator-token' })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ ok: true, idempotent: true })

    const explicitAllowed = await submit(
      'agy-gh-explicit',
      { ...basePayload, policy: { secretBindingRef: 'agy-ultra-github-token' } },
      { token: 'operator-token', dryRun: true },
    )
    expect(explicitAllowed.status).toBe(200)

    // Denied: unauthenticated create and unauthenticated replay.
    expect((await submit('agy-gh-unauth', basePayload, { dryRun: true })).status).toBe(401)
    expect((await submit('agy-gh-live', basePayload)).status).toBe(401)

    // Denied: RBAC, unrelated SA, runner steering token.
    for (const badToken of ['denied-token', 'unrelated-sa-token', 'runner-token']) {
      expect((await submit(`agy-gh-${badToken}`, basePayload, { token: badToken, dryRun: true })).status).toBe(403)
    }

    // Denied: workflow runtime and workload.image override.
    expect(
      (
        await submit(
          'agy-gh-workflow',
          { ...basePayload, runtime: { type: 'workflow' }, workflow: { steps: [{ name: 'implement' }] } },
          { token: 'operator-token', dryRun: true },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await submit(
          'agy-gh-image',
          { ...basePayload, workload: { image: 'alpine:3.20' } },
          { token: 'operator-token', dryRun: true },
        )
      ).status,
    ).toBe(403)

    // Denied: missing SecretBinding/agy-ultra-github-token in kube.
    includeUltraBinding = false
    const missingBinding = await submit('agy-gh-missing-binding', basePayload, {
      token: 'operator-token',
      dryRun: true,
    })
    expect(missingBinding.status).toBe(403)
    expect(((await missingBinding.json()) as { error: string }).error).toContain(
      'secret binding not found: agy-ultra-github-token',
    )
    includeUltraBinding = true

    // Denied: explicit codex-github-token omits Agent/agy-ultra.
    const codexBinding = await submit(
      'agy-gh-codex-binding',
      { ...basePayload, policy: { secretBindingRef: 'codex-github-token' } },
      { token: 'operator-token', dryRun: true },
    )
    expect(codexBinding.status).toBe(403)
    expect(((await codexBinding.json()) as { error: string }).error).toContain(
      'does not include subject Agent/agy-ultra',
    )

    // Denied: disallowed repository (both omitted and explicit binding).
    for (const [id, policy] of [
      ['agy-gh-bad-repo-default', undefined],
      ['agy-gh-bad-repo-explicit', { secretBindingRef: 'agy-ultra-github-token' }],
    ] as const) {
      const deniedRepo = await submit(
        id,
        { ...basePayload, parameters: { repository: 'other/repo' }, ...(policy ? { policy } : {}) },
        { token: 'operator-token', dryRun: true },
      )
      expect(deniedRepo.status).toBe(403)
      expect(((await deniedRepo.json()) as { error: string }).error).toContain('not allowed')
    }

    // Denied: missing repository never defaults a binding (fails closed with 403 whether required or optional).
    for (const [id, required] of [
      ['agy-gh-no-repo-req', true],
      ['agy-gh-no-repo-opt', false],
    ] as const) {
      const missingRepo = await submit(
        id,
        { ...basePayload, parameters: {}, vcsPolicy: { required, mode: 'read-write' } },
        { token: 'operator-token', dryRun: true },
      )
      expect(missingRepo.status).toBe(403)
      expect(((await missingRepo.json()) as { error: string }).error).toContain('secretBindingRef is required')
    }

    // Denied: explicit secrets never infer a binding; explicit agy-ultra-github-token rejects extra secrets.
    for (const secrets of [['codex-auth'], ['github-token']]) {
      const res = await submit(
        `agy-gh-secret-${secrets[0]}`,
        { ...basePayload, secrets },
        { token: 'operator-token', dryRun: true },
      )
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toContain('secretBindingRef is required')
    }
    const extraSecretWithBinding = await submit(
      'agy-gh-extra-secret',
      { ...basePayload, secrets: ['codex-auth'], policy: { secretBindingRef: 'agy-ultra-github-token' } },
      { token: 'operator-token', dryRun: true },
    )
    expect(extraSecretWithBinding.status).toBe(403)
    expect(((await extraSecretWithBinding.json()) as { error: string }).error).toContain('missing secrets: codex-auth')

    // Denied: other agent, other namespace, non-GitHub VCS provider.
    const otherAgent = await submit(
      'agy-gh-other-agent',
      { ...basePayload, agentRef: { name: 'codex-agent' } },
      { token: 'operator-token', dryRun: true },
    )
    expect(otherAgent.status).toBe(403)

    const otherNamespace = await submit(
      'agy-gh-other-ns',
      { ...basePayload, namespace: 'other' },
      { token: 'operator-token', dryRun: true },
    )
    expect(otherNamespace.status).toBe(403)

    const nonGithub = await submit(
      'agy-gh-gitlab',
      { ...basePayload, vcsRef: { name: 'gitlab' } },
      { token: 'operator-token', dryRun: true },
    )
    expect(nonGithub.status).toBe(403)
  })

  it('resolves VCS repository with controller semantics for explicit-bound, agy-ultra default, denied, and callback cases', async () => {
    const readYaml = (relativePath: string) =>
      parseAllDocuments(readFileSync(new URL(relativePath, import.meta.url), 'utf8')).map(
        (doc) => doc.toJS() as Record<string, unknown>,
      )

    const ultraDocs = readYaml('../../../../../argocd/applications/agents/agy-ultra-agent.yaml')
    const ultraProvider = ultraDocs.find((doc) => doc.kind === 'AgentProvider')!
    const ultraAgent = ultraDocs.find((doc) => doc.kind === 'Agent')!
    const ultraSecretBinding = readYaml('../../../../../argocd/applications/agents/agy-ultra-secretbinding.yaml')[0]!
    const codexSecretBinding = readYaml('../../../../../argocd/applications/agents/codex-secretbinding.yaml')[0]!
    const githubVcsProvider = readYaml(
      '../../../../../argocd/applications/agents/codex-versioncontrolprovider.yaml',
    )[0]!
    const denyingGithubVcsProvider = {
      ...githubVcsProvider,
      metadata: { name: 'github-deny', namespace: 'agents' },
      spec: {
        ...(githubVcsProvider.spec as Record<string, unknown>),
        repositoryPolicy: { allow: ['proompteng/*'], deny: ['proompteng/secret'] },
      },
    }

    const implementationSpecs: Record<string, Record<string, unknown>> = {
      'gh-issue-impl': {
        spec: {
          text: 'Fix issue from ImplementationSpec source.',
          source: { provider: 'github', externalId: 'proompteng/lab#456' },
        },
      },
      'mapped-impl': {
        spec: {
          text: 'Fix issue from ImplementationSpec mapping.',
          contract: { mappings: [{ from: 'targetRepo', to: 'repository' }] },
        },
      },
      'gh-denied-impl': {
        spec: {
          text: 'Fix issue in disallowed repo.',
          source: { provider: 'github', externalId: 'other/repo#99' },
        },
      },
    }

    const kube = {
      ...createKubeMock(),
      get: vi.fn(async (resource: string, name: string, namespace: string) => {
        if (namespace !== 'agents') return null
        if (resource === RESOURCE_MAP.Agent && name === 'agy-ultra') return ultraAgent
        if (resource === RESOURCE_MAP.AgentProvider && name === 'agy-ultra') return ultraProvider
        if (resource === RESOURCE_MAP.Agent && name === 'codex-agent')
          return { spec: { providerRef: { name: 'codex' } } }
        if (resource === RESOURCE_MAP.AgentProvider && name === 'codex') return { spec: {} }
        if (resource === RESOURCE_MAP.SecretBinding && name === 'agy-ultra-github-token') return ultraSecretBinding
        if (resource === RESOURCE_MAP.SecretBinding && name === 'codex-github-token') return codexSecretBinding
        if (resource === RESOURCE_MAP.VersionControlProvider && name === 'github') return githubVcsProvider
        if (resource === RESOURCE_MAP.VersionControlProvider && name === 'github-deny') return denyingGithubVcsProvider
        if (resource === RESOURCE_MAP.ImplementationSpec) return implementationSpecs[name] ?? null
        return null
      }),
    } as unknown as KubernetesClient

    const fakeAuthenticator = {
      review: async (token: string) =>
        token === 'operator-token'
          ? {
              authenticated: true,
              username: 'oidc:greg',
              groups: ['system:authenticated'],
              extra: {},
              audiences: [],
              error: null,
            }
          : { authenticated: false, username: null, groups: [], extra: {}, audiences: [], error: 'invalid token' },
      checkResource: async (reviewIdentity: { username: string | null }) => reviewIdentity.username === 'oidc:greg',
    }

    const baseDeps = {
      storeFactory: createStoreMock,
      kubeClient: kube,
      runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.ide-newton.ts.net/lab/agents-runner:pinned' } },
      authorizeWorkloadIsolatedSubmission: (
        request: Request,
        input: { namespace: string; providerName: string; kube: Pick<KubernetesClient, 'get'> },
      ) => authorizeWorkloadIsolatedSubmissionRequest(request, { ...input, authenticator: fakeAuthenticator }),
    }

    const submit = (
      deliveryId: string,
      payload: Record<string, unknown>,
      opts: {
        dryRun?: boolean
        deps?: Partial<typeof baseDeps> & {
          validatePolicies?: Parameters<typeof postAgentRunsHandler>[1]['validatePolicies']
          resolveRepositoryFromParameters?: Parameters<
            typeof postAgentRunsHandler
          >[1]['resolveRepositoryFromParameters']
        }
      } = {},
    ) =>
      postAgentRunsHandler(
        new Request(`http://agents.local/v1/agent-runs${opts.dryRun === false ? '' : '?dryRun=true'}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': deliveryId,
            authorization: 'Bearer operator-token',
          },
          body: JSON.stringify(payload),
        }),
        { ...baseDeps, ...opts.deps },
      )

    const codexBase = {
      namespace: 'agents',
      agentRef: { name: 'codex-agent' },
      runtime: { type: 'job' },
      vcsRef: { name: 'github' },
      vcsPolicy: { required: true, mode: 'read-write' },
      policy: { secretBindingRef: 'codex-github-token' },
    }

    // Explicit-bound lossless cases without parameters.repository.
    const explicitCases: Array<[string, Record<string, unknown>]> = [
      [
        'explicit-inline-mapping',
        {
          ...codexBase,
          implementation: {
            text: 'Run mapped task.',
            contract: { mappings: [{ from: 'targetRepo', to: 'repository' }] },
          },
          parameters: { targetRepo: 'proompteng/lab' },
        },
      ],
      [
        'explicit-inline-source',
        {
          ...codexBase,
          implementation: {
            text: 'Run GitHub issue task.',
            source: { provider: 'github', externalId: 'proompteng/lab#123' },
          },
          parameters: {},
        },
      ],
      [
        'explicit-impl-spec-source',
        {
          ...codexBase,
          implementationSpecRef: { name: 'gh-issue-impl' },
          parameters: {},
        },
      ],
      [
        'explicit-impl-spec-mapping',
        {
          ...codexBase,
          implementationSpecRef: { name: 'mapped-impl' },
          parameters: { targetRepo: 'proompteng/lab' },
        },
      ],
      [
        'explicit-workflow-step-repo',
        {
          ...codexBase,
          implementationSpecRef: { name: 'mapped-impl' },
          runtime: { type: 'workflow' },
          parameters: {},
          workflow: {
            steps: [{ name: 'implement', parameters: { repository: 'proompteng/lab' } }],
          },
        },
      ],
    ]
    for (const [id, payload] of explicitCases) {
      const res = await submit(id, payload, { dryRun: true })
      expect(res.status, id).toBe(200)
      expect(await res.json(), id).toMatchObject({
        ok: true,
        dryRun: true,
        policy: { secretBindingRef: 'codex-github-token', requiredSecrets: ['github-token'] },
      })
    }

    // Live create still succeeds for explicit-bound source.externalId.
    const explicitLive = await submit(
      'explicit-inline-source-live',
      {
        ...codexBase,
        implementation: {
          text: 'Run GitHub issue task.',
          source: { provider: 'github', externalId: 'proompteng/lab#123' },
        },
        parameters: {},
      },
      { dryRun: false },
    )
    expect(explicitLive.status).toBe(201)

    // agy-ultra GitHub default with controller-resolved repository.
    const ultraBase = {
      namespace: 'agents',
      agentRef: { name: 'agy-ultra' },
      runtime: { type: 'job' },
      vcsRef: { name: 'github' },
      vcsPolicy: { required: true, mode: 'read-write' },
    }
    const ultraDefaultCases: Array<[string, Record<string, unknown>]> = [
      [
        'ultra-inline-mapping',
        {
          ...ultraBase,
          implementation: {
            text: 'Run mapped task.',
            contract: { mappings: [{ from: 'targetRepo', to: 'repository' }] },
          },
          parameters: { targetRepo: 'proompteng/lab' },
        },
      ],
      [
        'ultra-inline-source',
        {
          ...ultraBase,
          implementation: {
            text: 'Run GitHub issue task.',
            source: { provider: 'github', externalId: 'proompteng/lab#123' },
          },
          parameters: {},
        },
      ],
      [
        'ultra-impl-spec-source',
        {
          ...ultraBase,
          implementationSpecRef: { name: 'gh-issue-impl' },
          parameters: {},
        },
      ],
    ]
    for (const [id, payload] of ultraDefaultCases) {
      const res = await submit(id, payload, { dryRun: true })
      expect(res.status, id).toBe(200)
      expect(await res.json(), id).toMatchObject({
        ok: true,
        dryRun: true,
        policy: {
          secretBindingRef: 'agy-ultra-github-token',
          requiredSecrets: ['github-token'],
          subject: { kind: 'Agent', name: 'agy-ultra', namespace: 'agents' },
        },
      })
    }

    // Denied: unauthorized mapped, inline source, and ImplementationSpec repositories (omitted and explicit).
    const deniedUnauthorizedCases: Array<[string, Record<string, unknown>]> = [
      [
        'deny-ultra-mapping',
        {
          ...ultraBase,
          implementation: {
            text: 'Task',
            contract: { mappings: [{ from: 'targetRepo', to: 'repository' }] },
          },
          parameters: { targetRepo: 'other/repo' },
        },
      ],
      [
        'deny-ultra-source',
        {
          ...ultraBase,
          implementation: { text: 'Task', source: { provider: 'github', externalId: 'other/repo#7' } },
          parameters: {},
        },
      ],
      [
        'deny-ultra-impl-spec',
        {
          ...ultraBase,
          implementationSpecRef: { name: 'gh-denied-impl' },
          parameters: {},
        },
      ],
      [
        'deny-codex-impl-spec-explicit',
        {
          ...codexBase,
          implementationSpecRef: { name: 'gh-denied-impl' },
          parameters: {},
        },
      ],
    ]
    for (const [id, payload] of deniedUnauthorizedCases) {
      const res = await submit(id, payload, { dryRun: true })
      expect(res.status, id).toBe(403)
      expect(((await res.json()) as { error: string }).error, id).toContain('not allowed')
    }

    // Denied: repositoryPolicy.deny match.
    const deniedByPolicy = await submit(
      'deny-policy-pattern',
      {
        ...codexBase,
        vcsRef: { name: 'github-deny' },
        implementation: { text: 'Task' },
        parameters: { repository: 'proompteng/secret' },
      },
      { dryRun: true },
    )
    expect(deniedByPolicy.status).toBe(403)
    expect(((await deniedByPolicy.json()) as { error: string }).error).toContain('denied')

    // Denied: non-GitHub source or malformed GitHub externalId never guess repo or default binding.
    for (const [id, source] of [
      ['deny-linear-source', { provider: 'linear', externalId: 'PROOMPT-123' }],
      ['deny-malformed-github-source', { provider: 'github', externalId: 'proompteng/lab' }],
    ] as const) {
      const res = await submit(
        id,
        { ...ultraBase, implementation: { text: 'Task', source }, parameters: {} },
        { dryRun: true },
      )
      expect(res.status, id).toBe(403)
      expect(((await res.json()) as { error: string }).error, id).toContain('secretBindingRef is required')
    }

    // Callback validation preserved: validatePolicies invoked and failures return 403.
    const validatePoliciesAllow = vi.fn(async () => {})
    const callbackAllowed = await submit(
      'callback-validate-allow',
      {
        ...ultraBase,
        implementation: { text: 'Task', source: { provider: 'github', externalId: 'proompteng/lab#1' } },
        parameters: {},
      },
      { dryRun: true, deps: { validatePolicies: validatePoliciesAllow } },
    )
    expect(callbackAllowed.status).toBe(200)
    expect(validatePoliciesAllow).toHaveBeenCalledWith(
      'agents',
      expect.objectContaining({
        secretBindingRef: 'agy-ultra-github-token',
        requiredSecrets: ['github-token'],
        subject: { kind: 'Agent', name: 'agy-ultra', namespace: 'agents' },
      }),
      kube,
    )

    const validatePoliciesDeny = vi.fn(async () => {
      throw new Error('callback denied')
    })
    const callbackDenied = await submit(
      'callback-validate-deny',
      {
        ...ultraBase,
        implementation: { text: 'Task', source: { provider: 'github', externalId: 'proompteng/lab#1' } },
        parameters: {},
      },
      { dryRun: true, deps: { validatePolicies: validatePoliciesDeny } },
    )
    expect(callbackDenied.status).toBe(403)
    expect(((await callbackDenied.json()) as { error: string }).error).toContain('callback denied')

    // Callback validation preserved: resolveRepositoryFromParameters respected.
    const resolverDenied = await submit(
      'callback-repo-resolver-deny',
      {
        ...ultraBase,
        implementation: { text: 'Task' },
        parameters: { customRepo: 'other/repo' },
      },
      { dryRun: true, deps: { resolveRepositoryFromParameters: () => 'other/repo' } },
    )
    expect(resolverDenied.status).toBe(403)
    expect(((await resolverDenied.json()) as { error: string }).error).toContain('not allowed')

    const resolverAllowed = await submit(
      'callback-repo-resolver-allow',
      {
        ...ultraBase,
        implementation: { text: 'Task' },
        parameters: { customRepo: 'proompteng/lab' },
      },
      { dryRun: true, deps: { resolveRepositoryFromParameters: () => 'proompteng/lab' } },
    )
    expect(resolverAllowed.status).toBe(200)
    expect(await resolverAllowed.json()).toMatchObject({
      ok: true,
      dryRun: true,
      policy: { secretBindingRef: 'agy-ultra-github-token', requiredSecrets: ['github-token'] },
    })
  })
})
