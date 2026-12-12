import { afterEach, describe, expect, it, vi } from 'vitest'

const featureFlagsMocks = vi.hoisted(() => ({
  resolveBooleanFeatureToggle: vi.fn(async () => true),
}))

const kubeWatchMocks = vi.hoisted(() => ({
  startResourceWatch: vi.fn(() => ({ stop: vi.fn() })),
}))

import { __test, startPrimitivesReconciler, stopPrimitivesReconciler } from './primitives-reconciler'

vi.mock('./feature-flags', () => featureFlagsMocks)
vi.mock('./kube-watch', () => kubeWatchMocks)

vi.mock('./primitives-store', () => {
  return {
    createPrimitivesStore: () => ({
      ready: Promise.resolve(),
      close: vi.fn(async () => {}),
      createAgentRun: vi.fn(async (input) => ({ id: 'agent-run-1', ...input })),
      updateAgentRunDetails: vi.fn(async (input) => ({ id: input.id, ...input })),
      listUnsettledAgentRuns: vi.fn(async () => []),
      getAgentRunByDeliveryId: vi.fn(async () => null),
      getAgentRunByExternalRunId: vi.fn(async () => null),
      createOrchestrationRun: vi.fn(async (input) => ({ id: 'orchestration-run-1', ...input })),
      updateOrchestrationRunDetails: vi.fn(async (input) => ({ id: input.id, ...input })),
      getOrchestrationRunByDeliveryId: vi.fn(async () => null),
      getOrchestrationRunByExternalRunId: vi.fn(async () => null),
      upsertMemoryResource: vi.fn(async (input) => ({ id: 'memory-1', ...input })),
      getAgentRunIdempotencyKey: vi.fn(async () => null),
      reserveAgentRunIdempotencyKey: vi.fn(async () => ({
        record: {
          id: 'idempotency-1',
          namespace: 'agents',
          agentName: 'agent',
          idempotencyKey: 'key',
          agentRunName: null,
          agentRunUid: null,
          terminalPhase: null,
          terminalAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        created: true,
      })),
      assignAgentRunIdempotencyKey: vi.fn(async () => null),
      markAgentRunIdempotencyKeyTerminal: vi.fn(async () => null),
      deleteAgentRunIdempotencyKey: vi.fn(async () => true),
      pruneAgentRunIdempotencyKeys: vi.fn(async () => 0),
    }),
  }
})

vi.mock('./kube-types', () => {
  return {
    RESOURCE_MAP: {
      Agent: 'agents.agents.proompteng.ai',
      AgentRun: 'agentruns.agents.proompteng.ai',
      AgentProvider: 'agentproviders.agents.proompteng.ai',
      ImplementationSpec: 'implementationspecs.agents.proompteng.ai',
      ImplementationSource: 'implementationsources.agents.proompteng.ai',
      VersionControlProvider: 'versioncontrolproviders.agents.proompteng.ai',
      Memory: 'memories.agents.proompteng.ai',
      Orchestration: 'orchestrations.orchestration.proompteng.ai',
      OrchestrationRun: 'orchestrationruns.orchestration.proompteng.ai',
      ApprovalPolicy: 'approvalpolicies.approvals.proompteng.ai',
      Budget: 'budgets.budgets.proompteng.ai',
      SecretBinding: 'secretbindings.security.proompteng.ai',
      SignalDelivery: 'signaldeliveries.signals.proompteng.ai',
    },
    createKubernetesClient: () => ({
      list: vi.fn(async () => ({ items: [] })),
      listEvents: vi.fn(async () => ({ items: [] })),
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource) => resource),
      applyStatus: vi.fn(async (resource) => resource),
      patch: vi.fn(async (_resource, _name, _namespace, patch) => patch as Record<string, unknown>),
    }),
  }
})

vi.mock('./primitives-memory', () => {
  return {
    hydrateMemoryRecord: vi.fn(async () => ({ id: 'memory-1' })),
  }
})

afterEach(() => {
  stopPrimitivesReconciler()
  vi.clearAllMocks()
})

describe('primitives reconciler', () => {
  it('starts and stops without throwing', () => {
    expect(() => startPrimitivesReconciler()).not.toThrow()
    expect(() => stopPrimitivesReconciler()).not.toThrow()
  })

  it('does not duplicate startup while flag lookup is pending', async () => {
    const previousNodeEnv = process.env.NODE_ENV
    const previousVitest = process.env.VITEST
    const previousVitestPoolId = process.env.VITEST_POOL_ID
    const previousVitestWorkerId = process.env.VITEST_WORKER_ID
    process.env.NODE_ENV = 'development'
    delete process.env.VITEST
    delete process.env.VITEST_POOL_ID
    delete process.env.VITEST_WORKER_ID
    try {
      let resolveFlag!: (value: boolean) => void
      const flagPromise = new Promise<boolean>((resolve) => {
        resolveFlag = resolve
      })
      featureFlagsMocks.resolveBooleanFeatureToggle.mockReturnValueOnce(flagPromise)

      startPrimitivesReconciler()
      startPrimitivesReconciler()

      expect(featureFlagsMocks.resolveBooleanFeatureToggle).toHaveBeenCalledTimes(1)

      resolveFlag(true)

      await vi.waitFor(() => {
        expect(kubeWatchMocks.startResourceWatch).toHaveBeenCalledTimes(3)
      })
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = previousNodeEnv
      }
      if (previousVitest === undefined) {
        delete process.env.VITEST
      } else {
        process.env.VITEST = previousVitest
      }
      if (previousVitestPoolId === undefined) {
        delete process.env.VITEST_POOL_ID
      } else {
        process.env.VITEST_POOL_ID = previousVitestPoolId
      }
      if (previousVitestWorkerId === undefined) {
        delete process.env.VITEST_WORKER_ID
      } else {
        process.env.VITEST_WORKER_ID = previousVitestWorkerId
      }
    }
  })

  it('prefers raw AgentRun idempotency fields over normalized delivery labels', () => {
    expect(
      __test.resolveDeliveryId({
        metadata: {
          labels: {
            'agents.proompteng.ai/delivery-id': 'domain-request-with-spaces-and-slashes-a7c31d4acb3e',
          },
        },
        spec: {
          idempotencyKey: 'domain/request:with spaces and slashes',
        },
      }),
    ).toBe('domain/request:with spaces and slashes')

    expect(
      __test.resolveDeliveryId({
        metadata: {
          labels: {
            'agents.proompteng.ai/delivery-id': 'orchestration-request-with-spaces-a305b',
          },
        },
        spec: {
          deliveryId: 'orchestration/request with spaces',
        },
      }),
    ).toBe('orchestration/request with spaces')
  })
})
