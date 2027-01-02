import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createAgentRunReconciler,
  isRetryableKubernetesSubmitError,
  resolveProviderReadinessBlock,
} from './agent-run-reconciler'
import { ProviderAuthorizationError } from '../provider-auth/contract'
import { normalizeConditions } from './conditions'
import { hashAgentRunImmutableSpec } from './immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION, buildRunSpec, makeName, submitJobRun } from './job-runtime'
import {
  ATTEMPT_GENERATION_LABEL,
  defaultDurableOperationId,
  DISPATCHED_BY,
  RESTATE_INVOCATION,
  RestateDispatchError,
  WORKSPACE_UID,
} from '../durable-agent-run/launch'
import {
  DURABLE_NEEDS_RECONCILIATION_PHASE,
  reconcileExecution,
  type DurableCheckpointStore,
} from '../durable-agent-run/reconcile'
import { runWorkspaceClaimName } from '../durable-agent-run/workspace'
import { PROVIDER_CAPACITY_EXHAUSTED_REASON } from './provider-capacity'
import { isKubeConflict, RESOURCE_MAP } from '../kube-types'
import { AgentRunIndex } from './queue-state'
import { resolveParameters } from './run-utils'
import { createTemporalRuntimeTools } from './temporal-runtime'

const concurrency = {
  perNamespace: 10,
  perAgent: 10,
  cluster: 10,
  uncappedAgents: new Set<string>(),
  repoConcurrency: { enabled: false, defaultLimit: 0, overrides: new Map<string, number>() },
}

const reconcileRun = (
  reconciler: ReturnType<typeof createAgentRunReconciler>,
  kube: unknown,
  run: Record<string, unknown>,
) => reconciler.reconcileAgentRun(kube as never, run, 'agents', [], new AgentRunIndex(), concurrency)

const readConditions = (resource: Record<string, unknown>) =>
  normalizeConditions((resource.status as Record<string, unknown> | undefined)?.conditions)

const NOW = '2026-05-18T14:00:00.000Z'

describe('agents controller agent-run reconciler', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  const createBaseDependencies = (overrides: Partial<Parameters<typeof createAgentRunReconciler>[0]> = {}) => ({
    setStatus: vi.fn(async () => undefined),
    nowIso: () => NOW,
    isKubeNotFoundError: () => false,
    resolveJobImage: () => 'registry.example/runner:latest',
    getAgentRunRetentionDecision: () => ({ eligible: false }),
    getPrimitivesStore: async () => null,
    getTemporalClient: async () => ({}),
    reconcileWorkflowRun: vi.fn(),
    submitJobRun: vi.fn(),
    submitCustomRun: vi.fn(),
    submitTemporalRun: vi.fn(),
    reconcileTemporalRun: vi.fn(),
    buildConditions: () => [],
    isAgentRunImmutabilityEnforced: () => true,
    isAgentRunIdempotencyEnabled: () => false,
    parseQueueLimits: () => ({ perNamespace: 0, perRepo: 0, cluster: 0 }),
    parseRateLimits: () => ({ perNamespace: 0, perRepo: 0, cluster: 0, windowSeconds: 60 }),
    getControllerRateState: () => ({
      cluster: { count: 0, resetAt: 0 },
      perNamespace: new Map(),
      perRepo: new Map(),
    }),
    validateImplementationContract: () => ({ ok: true as const, requiredKeys: [] }),
    buildContractStatus: () => undefined,
    resolveRunnerServiceAccount: () => null,
    applyJobTtlAfterStatus: vi.fn(),
    verifyJobConfigMaps: vi.fn(async () => ({ ok: true as const, names: [] })),
    isJobComplete: () => false,
    isJobFailed: () => false,
    ...overrides,
  })

  it('recognizes provider capacity readiness blocks', () => {
    expect(
      resolveProviderReadinessBlock({
        metadata: { name: 'codex-spark' },
        status: {
          conditions: [
            {
              type: 'Ready',
              status: 'False',
              reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
              message: 'provider capacity exhausted: Quota exceeded.',
            },
          ],
        },
      }),
    ).toEqual({
      reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
      message: 'agent provider codex-spark is not ready: provider capacity exhausted: Quota exceeded.',
    })

    expect(
      resolveProviderReadinessBlock({
        metadata: { name: 'codex-spark' },
        status: { conditions: [{ type: 'Ready', status: 'False', reason: 'MissingBinary' }] },
      }),
    ).toBeNull()
  })

  it('blocks a new AgentRun without submitting a Job when provider capacity is exhausted', async () => {
    const setStatus = vi.fn(async () => undefined)
    const submitJobRun = vi.fn()
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name: 'codex-agent' },
            spec: { providerRef: { name: 'codex-spark' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) {
          return {
            metadata: { name: 'codex-spark' },
            status: {
              conditions: [
                {
                  type: 'Ready',
                  status: 'False',
                  reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
                  message: 'provider capacity exhausted: Quota exceeded.',
                },
              ],
            },
          }
        }
        return null
      }),
    }
    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun,
      }),
    )

    await reconciler.reconcileAgentRun(
      kube as never,
      {
        metadata: { name: 'run-1', namespace: 'agents', generation: 1 },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job' },
          parameters: {},
          workload: {},
        },
      },
      'agents',
      [],
      new AgentRunIndex(),
      concurrency,
    )

    expect(submitJobRun).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenLastCalledWith(
      kube,
      expect.any(Object),
      expect.objectContaining({
        phase: 'Pending',
        reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
        message: expect.stringContaining('provider capacity exhausted'),
      }),
    )
  })

  it('uses AgentProvider workload image when a job AgentRun omits its workload image', async () => {
    const submitJobRun = vi.fn(async () => ({
      type: 'job',
      name: 'run-1-job',
      namespace: 'agents',
    }))
    const resolveJobImage = vi.fn((_workload: Record<string, unknown>, provider?: Record<string, unknown> | null) => {
      const workload = provider?.spec as Record<string, unknown> | undefined
      return ((workload?.workload as Record<string, unknown> | undefined)?.image as string | undefined) ?? null
    })
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name: 'anypi-agent' },
            spec: {
              providerRef: { name: 'anypi' },
              defaults: { systemPrompt: 'You are a production coding agent.' },
            },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) {
          return {
            metadata: { name: 'anypi' },
            spec: {
              binary: '/usr/local/bin/anypi-runner',
              workload: {
                image:
                  'registry.ide-newton.ts.net/lab/anypi:9cd6ed580@sha256:b6f90e286832458ee228472a066ba1249536bef2d53618014164f70b85e01990',
              },
            },
          }
        }
        return null
      }),
    }
    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        resolveJobImage,
        submitJobRun,
      }),
    )

    await reconciler.reconcileAgentRun(
      kube as never,
      {
        metadata: { name: 'run-1', namespace: 'agents', generation: 1 },
        spec: {
          agentRef: { name: 'anypi-agent' },
          runtime: { type: 'job' },
          implementation: { inline: { text: 'Implement the requested change.' } },
          parameters: {},
          workload: {},
        },
      },
      'agents',
      [],
      new AgentRunIndex(),
      concurrency,
    )

    expect(resolveJobImage).toHaveBeenCalledWith({}, expect.objectContaining({ metadata: { name: 'anypi' } }))
    expect(submitJobRun).toHaveBeenCalledWith(
      kube,
      expect.any(Object),
      expect.objectContaining({ metadata: { name: 'anypi-agent' } }),
      expect.objectContaining({ metadata: { name: 'anypi' } }),
      expect.any(Object),
      null,
      'agents',
      'registry.ide-newton.ts.net/lab/anypi:9cd6ed580@sha256:b6f90e286832458ee228472a066ba1249536bef2d53618014164f70b85e01990',
      'job',
      expect.any(Object),
    )
  })

  it('rejects a direct AgentRun whose implementation source is not allowed by the Agent', async () => {
    const setStatus = vi.fn(async () => undefined)
    const submitJobRun = vi.fn()
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name: 'codex-linear-agent' },
            spec: {
              providerRef: { name: 'codex-linear' },
              security: { allowedImplementationSourceProviders: ['linear'] },
            },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) {
          return { metadata: { name: 'codex-linear' }, spec: {} }
        }
        return null
      }),
    }
    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun,
      }),
    )

    await reconciler.reconcileAgentRun(
      kube as never,
      {
        metadata: { name: 'run-1', namespace: 'agents', generation: 1 },
        spec: {
          agentRef: { name: 'codex-linear-agent' },
          runtime: { type: 'job' },
          implementation: {
            inline: {
              source: { provider: 'github', externalId: '123' },
              text: 'Implement the issue.',
            },
          },
          parameters: {},
          workload: {},
        },
      },
      'agents',
      [],
      new AgentRunIndex(),
      concurrency,
    )

    expect(submitJobRun).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenLastCalledWith(
      kube,
      expect.any(Object),
      expect.objectContaining({
        phase: 'Failed',
        conditions: expect.arrayContaining([
          expect.objectContaining({
            type: 'InvalidSpec',
            reason: 'ImplementationSourceProviderNotAllowed',
          }),
        ]),
      }),
    )
  })

  it('finalizes a running job AgentRun from stored terminal runner status when the Job was already pruned', async () => {
    const setStatus = vi.fn(async () => undefined)
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async () => null),
    }
    const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus }))

    await reconciler.reconcileAgentRun(
      kube as never,
      {
        metadata: {
          name: 'run-1',
          namespace: 'agents',
          generation: 1,
          finalizers: ['agents.proompteng.ai/runtime-cleanup'],
        },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job' },
          parameters: {},
          workload: {},
        },
        status: {
          phase: 'Running',
          startedAt: '2026-05-18T13:00:00.000Z',
          runtimeRef: {
            type: 'job',
            name: 'run-1-job',
            namespace: 'agents',
            jobObservedAt: '2026-05-18T13:00:01.000Z',
          },
          runner: {
            status: 'succeeded',
            provider: 'codex-app-server',
            exitCode: 0,
            startedAt: '2026-05-18T13:00:02.000Z',
            finishedAt: '2026-05-18T13:08:00.000Z',
            artifacts: {
              outputArtifacts: [{ name: 'runner-log', path: '/workspace/.agent/runner.log' }],
            },
          },
        },
      },
      'agents',
      [],
      new AgentRunIndex(),
      concurrency,
    )

    expect(kube.get).toHaveBeenCalledWith('job', 'run-1-job', 'agents')
    expect(setStatus).toHaveBeenCalledWith(
      kube,
      expect.any(Object),
      expect.objectContaining({
        phase: 'Succeeded',
        reason: undefined,
        message: undefined,
        finishedAt: '2026-05-18T13:08:00.000Z',
        runner: expect.objectContaining({ status: 'succeeded', exitCode: 0 }),
        artifacts: [{ name: 'runner-log', path: '/workspace/.agent/runner.log' }],
        conditions: expect.arrayContaining([
          expect.objectContaining({ type: 'Warning', status: 'True', reason: 'JobMissing' }),
          expect.objectContaining({ type: 'Succeeded', status: 'True', reason: 'Completed' }),
        ]),
      }),
    )
  })

  it('returns terminal preserved AgentRuns without normal reconcile logging or runtime reconciliation', async () => {
    const setStatus = vi.fn(async () => undefined)
    const reconcileWorkflowRun = vi.fn()
    const kube = {
      patch: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
    }
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus, reconcileWorkflowRun }))

    try {
      await reconciler.reconcileAgentRun(
        kube as never,
        {
          metadata: {
            name: 'old-workflow-run',
            namespace: 'agents',
            generation: 1,
            finalizers: ['agents.proompteng.ai/runtime-cleanup'],
          },
          spec: {
            agentRef: { name: 'codex-agent' },
            runtime: { type: 'workflow' },
            ttlSecondsAfterFinished: 0,
            parameters: {},
          },
          status: {
            observedGeneration: 1,
            phase: 'Succeeded',
            finishedAt: '2026-05-18T13:08:00.000Z',
            runtimeRef: {
              type: 'workflow',
              name: 'old-workflow-run-workflow',
              namespace: 'agents',
            },
          },
        },
        'agents',
        [],
        new AgentRunIndex(),
        concurrency,
      )
    } finally {
      infoSpy.mockRestore()
    }

    expect(kube.patch).not.toHaveBeenCalled()
    expect(kube.delete).not.toHaveBeenCalled()
    expect(setStatus).not.toHaveBeenCalled()
    expect(reconcileWorkflowRun).not.toHaveBeenCalled()
    expect(infoSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('reconcile_started'),
      expect.objectContaining({ runName: 'old-workflow-run' }),
    )
  })

  it('terminalizes a job AgentRun when the Job is missing without stored runner status', async () => {
    const setStatus = vi.fn(async () => undefined)
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async () => null),
    }
    const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus }))

    await reconciler.reconcileAgentRun(
      kube as never,
      {
        metadata: {
          name: 'run-1',
          namespace: 'agents',
          generation: 1,
          finalizers: ['agents.proompteng.ai/runtime-cleanup'],
        },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job' },
          parameters: {},
          workload: {},
        },
        status: {
          phase: 'Running',
          startedAt: '2026-05-18T13:00:00.000Z',
          runtimeRef: {
            type: 'job',
            name: 'run-1-job',
            namespace: 'agents',
            jobObservedAt: '2026-05-18T13:00:01.000Z',
          },
        },
      },
      'agents',
      [],
      new AgentRunIndex(),
      concurrency,
    )

    expect(kube.get).toHaveBeenCalledWith('job', 'run-1-job', 'agents')
    expect(setStatus).toHaveBeenCalledWith(
      kube,
      expect.any(Object),
      expect.objectContaining({
        phase: 'Failed',
        reason: 'JobMissing',
        finishedAt: '2026-05-18T14:00:00.000Z',
        runtimeRef: expect.objectContaining({ type: 'job', name: 'run-1-job' }),
        conditions: expect.arrayContaining([
          expect.objectContaining({ type: 'Warning', status: 'True', reason: 'JobMissing' }),
          expect.objectContaining({ type: 'Failed', status: 'True', reason: 'JobMissing' }),
        ]),
      }),
    )
  })

  it('returns without updating when Job is missing and jobObservedAt is not set', async () => {
    const setStatus = vi.fn(async () => undefined)
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async () => null),
    }
    const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus }))

    await reconciler.reconcileAgentRun(
      kube as never,
      {
        metadata: {
          name: 'run-1',
          namespace: 'agents',
          generation: 1,
          finalizers: ['agents.proompteng.ai/runtime-cleanup'],
        },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job' },
          parameters: {},
          workload: {},
        },
        status: {
          phase: 'Running',
          startedAt: '2026-05-18T13:00:00.000Z',
          runtimeRef: {
            type: 'job',
            name: 'run-1-job',
            namespace: 'agents',
          },
        },
      },
      'agents',
      [],
      new AgentRunIndex(),
      concurrency,
    )

    expect(kube.get).toHaveBeenCalledWith('job', 'run-1-job', 'agents')
    expect(setStatus).not.toHaveBeenCalled()
  })

  it('recovers a custom runtime start on HTTP 409 status conflict without repeating the endpoint POST', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: vi.fn().mockResolvedValue({ accepted: true, executionId: 'exec-1' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const initialRun = {
      metadata: {
        name: 'custom-run',
        namespace: 'agents',
        uid: 'custom-uid-1',
        generation: 1,
        resourceVersion: '10',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'custom-agent' },
        runtime: { type: 'custom', config: { endpoint: 'https://runner.internal/submit' } },
        implementation: { inline: { text: 'Run custom action' } },
        parameters: {},
      },
      status: { phase: 'Pending' },
    }
    const refreshedRun = {
      ...initialRun,
      metadata: {
        ...initialRun.metadata,
        resourceVersion: '11',
        annotations: { 'example.com/updated-in-flight': 'true' },
      },
    }
    const expectedSpecHash = hashAgentRunImmutableSpec(initialRun)

    const setStatus = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('resourceVersion conflict'), { code: 409 }))
      .mockResolvedValueOnce(undefined)

    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.Agent && name === 'custom-agent') {
          return {
            metadata: { name: 'custom-agent' },
            spec: { providerRef: { name: 'custom-provider' }, defaults: { systemPrompt: 'system' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider && name === 'custom-provider') {
          return { metadata: { name: 'custom-provider' }, spec: {} }
        }
        if (kind === RESOURCE_MAP.AgentRun && name === 'custom-run') {
          return refreshedRun
        }
        return null
      }),
    }

    const temporalTools = createTemporalRuntimeTools({
      getTemporalClient: async () => ({}),
      resolveParameters,
      buildRunSpec,
      makeName,
      buildConditions: readConditions,
      nowIso: () => NOW,
      setStatus: setStatus as never,
    })

    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitCustomRun: temporalTools.submitCustomRun,
        buildConditions: readConditions,
      }),
    )

    await reconcileRun(reconciler, kube, initialRun)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(kube.get).toHaveBeenCalledWith(RESOURCE_MAP.AgentRun, 'custom-run', 'agents')
    expect(setStatus).toHaveBeenCalledTimes(2)
    expect(setStatus).toHaveBeenNthCalledWith(
      2,
      kube,
      refreshedRun,
      expect.objectContaining({
        observedGeneration: 1,
        phase: 'Running',
        specHash: expectedSpecHash,
        runtimeRef: {
          type: 'custom',
          name: 'https://runner.internal/submit',
          namespace: 'external',
          response: { accepted: true, executionId: 'exec-1' },
        },
        conditions: expect.arrayContaining([
          expect.objectContaining({ type: 'Accepted', status: 'True', reason: 'Submitted' }),
          expect.objectContaining({ type: 'InProgress', status: 'True', reason: 'Running' }),
        ]),
      }),
    )
  })

  it('recovers a temporal runtime start on HTTP 409 status conflict without repeating workflow.start', async () => {
    const start = vi.fn().mockResolvedValue({
      workflowId: 'temporal-run-temporal',
      namespace: 'temporal',
      runId: 'wf-run-1',
    })
    const temporalClient = {
      workflow: {
        start,
        result: vi.fn(),
        cancel: vi.fn(async () => undefined),
      },
    }

    const initialRun = {
      metadata: {
        name: 'temporal-run',
        namespace: 'agents',
        uid: 'temporal-uid-1',
        generation: 1,
        resourceVersion: '20',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'temporal-agent' },
        runtime: {
          type: 'temporal',
          config: { workflowType: 'AgentWorkflow', taskQueue: 'agents-queue', namespace: 'temporal' },
        },
        implementation: { inline: { text: 'Run temporal workflow' } },
        parameters: {},
      },
      status: { phase: 'Pending' },
    }
    const refreshedRun = {
      ...initialRun,
      metadata: {
        ...initialRun.metadata,
        resourceVersion: '21',
        labels: { 'example.com/touched': '1' },
      },
    }
    const expectedSpecHash = hashAgentRunImmutableSpec(initialRun)

    const setStatus = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('resourceVersion conflict'), { code: 409 }))
      .mockResolvedValueOnce(undefined)

    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.Agent && name === 'temporal-agent') {
          return {
            metadata: { name: 'temporal-agent' },
            spec: { providerRef: { name: 'temporal-provider' }, defaults: { systemPrompt: 'system' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider && name === 'temporal-provider') {
          return { metadata: { name: 'temporal-provider' }, spec: {} }
        }
        if (kind === RESOURCE_MAP.AgentRun && name === 'temporal-run') {
          return refreshedRun
        }
        return null
      }),
    }

    const temporalTools = createTemporalRuntimeTools({
      getTemporalClient: async () => temporalClient,
      resolveParameters,
      buildRunSpec,
      makeName,
      buildConditions: readConditions,
      nowIso: () => NOW,
      setStatus: setStatus as never,
    })

    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        getTemporalClient: async () => temporalClient,
        submitTemporalRun: temporalTools.submitTemporalRun,
        buildConditions: readConditions,
      }),
    )

    await reconcileRun(reconciler, kube, initialRun)

    expect(start).toHaveBeenCalledTimes(1)
    expect(temporalClient.workflow.cancel).not.toHaveBeenCalled()
    expect(kube.get).toHaveBeenCalledWith(RESOURCE_MAP.AgentRun, 'temporal-run', 'agents')
    expect(setStatus).toHaveBeenCalledTimes(2)
    expect(setStatus).toHaveBeenNthCalledWith(
      2,
      kube,
      refreshedRun,
      expect.objectContaining({
        observedGeneration: 1,
        phase: 'Running',
        specHash: expectedSpecHash,
        runtimeRef: {
          type: 'temporal',
          name: 'temporal-run-temporal',
          namespace: 'temporal',
          workflowId: 'temporal-run-temporal',
          runId: 'wf-run-1',
          taskQueue: 'agents-queue',
        },
      }),
    )
  })

  it('cancels an orphaned temporal start when the refreshed AgentRun transitioned to Cancelled during a 409 conflict', async () => {
    const cancel = vi.fn(async () => undefined)
    const submitTemporalRun = vi.fn(async () => ({
      type: 'temporal',
      name: 'temporal-run-temporal',
      namespace: 'temporal',
      workflowId: 'temporal-run-temporal',
      runId: 'wf-run-2',
      taskQueue: 'agents-queue',
    }))
    const setStatus = vi.fn().mockRejectedValueOnce(Object.assign(new Error('resourceVersion conflict'), { code: 409 }))

    const initialRun = {
      metadata: {
        name: 'temporal-cancelled',
        namespace: 'agents',
        uid: 'temporal-uid-2',
        generation: 1,
        resourceVersion: '30',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'temporal-agent' },
        runtime: { type: 'temporal', config: { workflowType: 'AgentWorkflow', taskQueue: 'agents-queue' } },
        implementation: { inline: { text: 'Run temporal workflow' } },
        parameters: {},
      },
      status: { phase: 'Pending' },
    }
    const cancelledRun = {
      ...initialRun,
      metadata: { ...initialRun.metadata, resourceVersion: '31' },
      status: { phase: 'Cancelled', finishedAt: '2026-05-18T14:00:00.000Z' },
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name },
            spec: { providerRef: { name: 'temporal-provider' }, defaults: { systemPrompt: 'system' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) return { metadata: { name }, spec: {} }
        if (kind === RESOURCE_MAP.AgentRun) return cancelledRun
        return null
      }),
    }

    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitTemporalRun,
        getTemporalClient: async () => ({ workflow: { cancel } }),
      }),
    )

    await reconcileRun(reconciler, kube, initialRun)

    expect(submitTemporalRun).toHaveBeenCalledTimes(1)
    expect(setStatus).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledExactlyOnceWith({
      workflowId: 'temporal-run-temporal',
      runId: 'wf-run-2',
      namespace: 'temporal',
    })
  })

  it('bounds status conflict retries for non-Job runs and avoids bubbling a 409 that would resubmit', async () => {
    const submitCustomRun = vi.fn(async () => ({
      type: 'custom',
      name: 'https://runner.internal/submit',
      namespace: 'external',
      response: { accepted: true },
    }))
    const setStatus = vi.fn(async () => {
      throw Object.assign(new Error('resourceVersion conflict'), { code: 409 })
    })
    let version = 40
    const baseRun = {
      metadata: {
        name: 'custom-busy',
        namespace: 'agents',
        uid: 'custom-uid-busy',
        generation: 1,
        resourceVersion: String(version),
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'custom-agent' },
        runtime: { type: 'custom', config: { endpoint: 'https://runner.internal/submit' } },
        implementation: { inline: { text: 'Run custom action' } },
        parameters: {},
      },
      status: { phase: 'Pending' },
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name },
            spec: { providerRef: { name: 'custom-provider' }, defaults: { systemPrompt: 'system' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) return { metadata: { name }, spec: {} }
        if (kind === RESOURCE_MAP.AgentRun) {
          version += 1
          return { ...baseRun, metadata: { ...baseRun.metadata, resourceVersion: String(version) } }
        }
        return null
      }),
    }

    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitCustomRun,
      }),
    )

    let caught: unknown
    try {
      await reconcileRun(reconciler, kube, baseRun)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('after 6 conflict attempts')
    expect(isKubeConflict(caught)).toBe(false)
    expect(submitCustomRun).toHaveBeenCalledTimes(1)
    expect(setStatus).toHaveBeenCalledTimes(6)
  })

  it('restores acceptance specHash from the orphaned Job annotation and enforces immutability on subsequent mutation', async () => {
    const persistedStatuses: Record<string, unknown>[] = []
    const setStatus = vi.fn(async (_kube, _resource, status: Record<string, unknown>) => {
      persistedStatuses.push(status)
    })
    const originalRun = {
      metadata: {
        name: 'adopted-run',
        namespace: 'agents',
        uid: 'adopted-uid-1',
        generation: 1,
        resourceVersion: '50',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { mode: 'original' } },
        implementation: { inline: { text: 'Original implementation' } },
        secrets: ['secret-a'],
        parameters: {},
        workload: {},
      },
      status: { phase: 'Pending' },
    }
    const originalAcceptanceHash = hashAgentRunImmutableSpec(originalRun)
    const orphanedJob = {
      metadata: {
        name: 'adopted-run-job',
        namespace: 'agents',
        uid: 'adopted-job-uid-1',
        labels: {
          'agents.proompteng.ai/agent-run': 'adopted-run',
          'agents.proompteng.ai/run-uid': 'adopted-uid-1',
        },
        annotations: {
          [AGENT_RUN_SPEC_HASH_ANNOTATION]: originalAcceptanceHash,
        },
      },
      status: { active: 1 },
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) =>
        kind === 'job' && name === 'adopted-run-job' ? orphanedJob : null,
      ),
    }
    const submitJobRun = vi.fn()
    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun,
        buildConditions: readConditions,
      }),
    )

    // Step 1: Initial Running status write was lost; reconciler adopts the orphaned Job and restores status.specHash.
    await reconcileRun(reconciler, kube, originalRun)

    expect(submitJobRun).not.toHaveBeenCalled()
    expect(persistedStatuses).toHaveLength(1)
    expect(persistedStatuses[0]).toMatchObject({
      phase: 'Running',
      specHash: originalAcceptanceHash,
      runtimeRef: {
        type: 'job',
        name: 'adopted-run-job',
        namespace: 'agents',
        uid: 'adopted-job-uid-1',
      },
      conditions: expect.arrayContaining([
        expect.objectContaining({ type: 'Accepted', status: 'True', reason: 'JobAdopted' }),
      ]),
    })

    // Step 2: Mutate immutable spec fields after adoption; immutability enforcement must reject and cancel the Job.
    const mutatedRun = {
      ...originalRun,
      metadata: { ...originalRun.metadata, generation: 2, resourceVersion: '51' },
      spec: {
        ...originalRun.spec,
        implementation: { inline: { text: 'Tampered implementation' } },
        secrets: ['secret-a', 'secret-b'],
      },
      status: persistedStatuses[0],
    }

    await reconcileRun(reconciler, kube, mutatedRun)

    expect(kube.delete).toHaveBeenCalledWith('job', 'adopted-run-job', 'agents', { wait: false })
    expect(persistedStatuses).toHaveLength(2)
    expect(persistedStatuses[1]).toMatchObject({
      phase: 'Failed',
      conditions: expect.arrayContaining([
        expect.objectContaining({ type: 'Failed', status: 'True', reason: 'SpecImmutableViolation' }),
      ]),
    })
  })

  it('falls back to hashing the current spec when adopting a legacy orphaned Job without a spec-hash annotation', async () => {
    const setStatus = vi.fn(async () => undefined)
    const run = {
      metadata: {
        name: 'legacy-adopted',
        namespace: 'agents',
        uid: 'legacy-uid-1',
        generation: 1,
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job' },
        implementation: { inline: { text: 'Legacy implementation' } },
        parameters: {},
        workload: {},
      },
      status: { phase: 'Pending' },
    }
    const legacyOrphanedJob = {
      metadata: {
        name: 'legacy-adopted-job',
        namespace: 'agents',
        uid: 'legacy-job-uid-1',
        labels: {
          'agents.proompteng.ai/agent-run': 'legacy-adopted',
          'agents.proompteng.ai/run-uid': 'legacy-uid-1',
        },
      },
      status: { active: 1 },
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) =>
        kind === 'job' && name === 'legacy-adopted-job' ? legacyOrphanedJob : null,
      ),
    }

    const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus }))

    await reconcileRun(reconciler, kube, run)

    expect(setStatus).toHaveBeenCalledWith(
      kube,
      run,
      expect.objectContaining({
        phase: 'Running',
        specHash: hashAgentRunImmutableSpec(run),
      }),
    )
  })

  it('rejects unsupported runtime.config.execution and incompatible runtimes without silent fallback', async () => {
    for (const badRun of [
      {
        metadata: { name: 'bad-exec', namespace: 'agents', uid: '11111111-2222-4333-8444-555555555551', generation: 1 },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job', config: { execution: 'unknown' } },
          implementation: { inline: { text: 'test' } },
        },
      },
      {
        metadata: { name: 'bad-wf', namespace: 'agents', uid: '11111111-2222-4333-8444-555555555552', generation: 1 },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'workflow', config: { execution: 'restate' } },
          workflow: { steps: [{ name: 'step-1' }] },
          implementation: { inline: { text: 'test' } },
        },
      },
    ]) {
      const setStatus = vi.fn(async () => undefined)
      const submitJobRun = vi.fn()
      const kube = { patch: vi.fn(async () => ({})), get: vi.fn(async () => null) }
      const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus, submitJobRun }))

      await reconcileRun(reconciler, kube, badRun)

      expect(submitJobRun).not.toHaveBeenCalled()
      expect(setStatus).toHaveBeenCalledWith(
        kube,
        badRun,
        expect.objectContaining({
          phase: 'Failed',
          conditions: expect.arrayContaining([
            expect.objectContaining({ type: 'InvalidSpec', status: 'True', reason: 'InvalidExecutionConfig' }),
          ]),
        }),
      )
    }
  })

  it('keeps Pending and schedules retry on transient Restate dispatch outage, while failing on permanent 4xx', async () => {
    const baseRun = {
      metadata: {
        name: 'durable-retry',
        namespace: 'agents',
        uid: '11111111-2222-4333-8444-555555555555',
        generation: 1,
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        implementation: { inline: { text: 'run task' } },
      },
      status: { phase: 'Pending' },
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name: 'codex-agent' },
            spec: { providerRef: { name: 'codex-runner' }, defaults: { systemPrompt: 'default system prompt' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) {
          return {
            metadata: { name: 'codex-runner' },
            spec: { adapter: { type: 'codex-app-server' } },
            status: { conditions: [{ type: 'Ready', status: 'True' }] },
          }
        }
        return null
      }),
    }

    const retrySetStatus = vi.fn(async () => undefined)
    const retryReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: retrySetStatus,
        submitJobRun: vi.fn(async () => {
          throw new RestateDispatchError('Restate dispatch failed: 503', true)
        }),
      }),
    )
    const retryAt = await reconcileRun(retryReconciler, kube, baseRun)
    expect(typeof retryAt).toBe('number')
    expect(retryAt as number).toBeGreaterThan(Date.now())
    expect(retrySetStatus).toHaveBeenCalledWith(
      kube,
      baseRun,
      expect.objectContaining({
        phase: 'Pending',
        conditions: expect.arrayContaining([
          expect.objectContaining({ type: 'Blocked', status: 'True', reason: 'RestateDispatchUnavailable' }),
        ]),
      }),
    )

    const permSetStatus = vi.fn(async () => undefined)
    const permReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: permSetStatus,
        submitJobRun: vi.fn(async () => {
          throw new RestateDispatchError('Restate dispatch failed: 400', false)
        }),
      }),
    )
    const permResult = await reconcileRun(permReconciler, kube, baseRun)
    expect(permResult).toBeUndefined()
    expect(permSetStatus).toHaveBeenCalledWith(
      kube,
      baseRun,
      expect.objectContaining({
        phase: 'Failed',
        conditions: expect.arrayContaining([
          expect.objectContaining({ type: 'Failed', status: 'True', reason: 'SubmitFailed' }),
        ]),
      }),
    )
  })

  it('preserves restateInvocationId and workspaceUid when recovering an existing durable Job', async () => {
    const setStatus = vi.fn(async () => undefined)
    const run = {
      metadata: {
        name: 'durable-adopted',
        namespace: 'agents',
        uid: '11111111-2222-4333-8444-555555555559',
        generation: 1,
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        implementation: { inline: { text: 'Durable implementation' } },
      },
      status: { phase: 'Pending' },
    }
    const durableJob = {
      metadata: {
        name: 'durable-adopted-job',
        namespace: 'agents',
        uid: 'durable-job-uid-1',
        labels: {
          'agents.proompteng.ai/agent-run': 'durable-adopted',
          'agents.proompteng.ai/run-uid': run.metadata.uid,
        },
        annotations: {
          [AGENT_RUN_SPEC_HASH_ANNOTATION]: hashAgentRunImmutableSpec(run),
          [RESTATE_INVOCATION]: 'inv_1recovered',
          [WORKSPACE_UID]: 'pvc-uid-recovered',
        },
      },
      spec: { suspend: true },
      status: {},
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) =>
        kind === 'job' && name === 'durable-adopted-job' ? durableJob : null,
      ),
    }

    const reconciler = createAgentRunReconciler(createBaseDependencies({ setStatus }))
    await reconcileRun(reconciler, kube, run)

    expect(setStatus).toHaveBeenCalledWith(
      kube,
      run,
      expect.objectContaining({
        phase: 'Running',
        runtimeRef: expect.objectContaining({
          type: 'job',
          name: 'durable-adopted-job',
          namespace: 'agents',
          uid: 'durable-job-uid-1',
          restateInvocationId: 'inv_1recovered',
          workspaceUid: 'pvc-uid-recovered',
        }),
      }),
    )
  })

  it('defers durable infrastructure loss to RecoveryPending while failing provider terminal errors immediately', async () => {
    const runUid = '11111111-2222-4333-8444-555555555561'
    const baseRun = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'durable-fail-class',
        namespace: 'agents',
        uid: runUid,
        generation: 1,
        resourceVersion: '12',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        implementation: { inline: { text: 'Durable task' } },
      },
      status: {
        phase: 'Running',
        specHash: '',
        runtimeRef: {
          type: 'job',
          name: 'durable-fail-class-job',
          namespace: 'agents',
          uid: 'job-uid-1',
          restateInvocationId: 'inv_1cls',
          workspaceUid: 'pvc-uid-1',
          attemptGeneration: 1,
          operationId: defaultDurableOperationId(runUid),
        },
      },
    }
    baseRun.status.specHash = hashAgentRunImmutableSpec(baseRun)

    // 1. Infrastructure eviction -> keeps Running + RecoveryPending (not Failed).
    const evictedJob = {
      metadata: { name: 'durable-fail-class-job', namespace: 'agents', uid: 'job-uid-1' },
      status: {
        failed: 1,
        conditions: [{ type: 'Failed', status: 'True', reason: 'PodFailurePolicy', message: 'DisruptionTarget' }],
      },
    }
    const evictedPod = {
      metadata: {
        name: 'durable-fail-class-job-pod-1',
        uid: 'pod-uid-1',
        labels: { 'job-name': 'durable-fail-class-job', 'agents.proompteng.ai/run-uid': runUid },
        ownerReferences: [{ kind: 'Job', name: 'durable-fail-class-job', uid: 'job-uid-1' }],
      },
      status: {
        phase: 'Failed',
        reason: 'Evicted',
        conditions: [{ type: 'DisruptionTarget', status: 'True' }],
        containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143 } } }],
      },
    }
    const infraSetStatus = vi.fn(async () => undefined)
    const infraReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: infraSetStatus,
        isJobFailed: () => true,
      }),
    )
    await reconcileRun(
      infraReconciler,
      {
        get: vi.fn(async (kind: string) => (kind === 'job' ? evictedJob : null)),
        list: vi.fn(async () => ({ items: [evictedPod] })),
        logs: vi.fn(async () => ''),
      },
      baseRun,
    )
    expect(infraSetStatus).toHaveBeenCalledWith(
      expect.anything(),
      baseRun,
      expect.objectContaining({
        phase: 'Running',
        conditions: expect.arrayContaining([
          expect.objectContaining({ type: 'RecoveryPending', status: 'True', reason: 'DisruptionTarget' }),
        ]),
      }),
    )

    // 2. Provider quota exhaustion -> terminal Failed immediately + TTL applied.
    const quotaSetStatus = vi.fn(async () => undefined)
    const applyJobTtlAfterStatus = vi.fn(async () => undefined)
    const quotaReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: quotaSetStatus,
        applyJobTtlAfterStatus,
        isJobFailed: () => true,
      }),
    )
    await reconcileRun(
      quotaReconciler,
      {
        get: vi.fn(async (kind: string) => (kind === 'job' ? evictedJob : null)),
        list: vi.fn(async () => ({ items: [evictedPod] })),
        logs: vi.fn(async () => 'usage limit reached: insufficient_quota'),
      },
      baseRun,
    )
    expect(quotaSetStatus).toHaveBeenCalledWith(
      expect.anything(),
      baseRun,
      expect.objectContaining({
        phase: 'Failed',
        reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
      }),
    )
    expect(applyJobTtlAfterStatus).toHaveBeenCalledTimes(1)
  })

  it('orchestrates full end-to-end replacement recovery across controller and Restate, survives lost replacement ACK, and preserves NeedsReconciliation/cancellation', async () => {
    vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc.cluster.local:8080')
    const runUid = '11111111-2222-4333-8444-555555555562'
    const claimName = runWorkspaceClaimName(runUid)
    const invocationId = 'inv_1e2erecovery'
    const resultDigest = 'c'.repeat(64)
    const resultRef = `artifact://agents/${runUid}/checkpoints/cp-1`

    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ invocationId, status: 'Accepted' }), { status: 202 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    let rvSeq = 1
    let run: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'durable-e2e',
        namespace: 'agents',
        uid: runUid,
        generation: 1,
        resourceVersion: String(rvSeq),
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate', maxRecoveryAttempts: 2 } },
        implementation: { inline: { text: 'End-to-end durable execution' } },
      },
      status: { phase: 'Pending' },
    }
    const jobs = new Map<string, Record<string, unknown>>()
    const pvcs = new Map<string, Record<string, unknown>>()
    const pods: Record<string, unknown>[] = []
    const deletedJobs: string[] = []
    let jobUidSeq = 0

    const kube = {
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.AgentRun && name === 'durable-e2e') return structuredClone(run)
        if (kind === RESOURCE_MAP.Agent && name === 'codex-agent') {
          return {
            metadata: { name: 'codex-agent', namespace: 'agents' },
            spec: {
              providerRef: { name: 'codex-runner' },
              defaults: { systemPrompt: 'default system prompt' },
            },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider && name === 'codex-runner') {
          return {
            metadata: { name: 'codex-runner', namespace: 'agents' },
            spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'codex-app-server' } },
            status: { conditions: [{ type: 'Ready', status: 'True' }] },
          }
        }
        if (kind === 'job') return jobs.has(name) ? structuredClone(jobs.get(name)!) : null
        if (kind === RESOURCE_MAP.PersistentVolumeClaim) return pvcs.has(name) ? structuredClone(pvcs.get(name)!) : null
        return null
      }),
      apply: vi.fn(async (resource: Record<string, unknown>) => resource),
      createManifest: vi.fn(async (manifestText: string) => {
        const parsed = JSON.parse(manifestText) as Record<string, unknown>
        const meta = parsed.metadata as Record<string, unknown>
        if (parsed.kind === 'PersistentVolumeClaim') {
          const created = {
            ...parsed,
            metadata: { ...meta, uid: 'pvc-uid-e2e', resourceVersion: '10' },
            spec: { ...(parsed.spec as Record<string, unknown>), storageClassName: 'rook-ceph-block' },
            status: { phase: 'Bound' },
          }
          pvcs.set(String(meta.name), created)
          return structuredClone(created)
        }
        jobUidSeq += 1
        rvSeq += 1
        const created = {
          ...parsed,
          metadata: { ...meta, uid: `job-uid-${jobUidSeq}`, resourceVersion: String(rvSeq) },
          status: {},
        }
        jobs.set(String(meta.name), created)
        return structuredClone(created)
      }),
      patch: vi.fn(async (kind: string, name: string, _ns: string, body: Record<string, unknown>) => {
        if (kind === 'job') {
          const existing = jobs.get(name)
          if (!existing) throw new Error(`missing job ${name}`)
          const existingMeta = existing.metadata as Record<string, unknown>
          const patchMeta = (body.metadata ?? {}) as Record<string, unknown>
          existingMeta.annotations = {
            ...(existingMeta.annotations as Record<string, unknown> | undefined),
            ...(patchMeta.annotations as Record<string, unknown> | undefined),
          }
          if (body.spec) {
            existing.spec = {
              ...(existing.spec as Record<string, unknown> | undefined),
              ...(body.spec as Record<string, unknown>),
            }
          }
          rvSeq += 1
          existingMeta.resourceVersion = String(rvSeq)
          return structuredClone(existing)
        }
        if (kind === RESOURCE_MAP.AgentRun) {
          const patchMeta = (body.metadata ?? {}) as Record<string, unknown>
          if (patchMeta.finalizers) (run.metadata as Record<string, unknown>).finalizers = patchMeta.finalizers
        }
        return structuredClone(run)
      }),
      applyStatus: vi.fn(async (resource: Record<string, unknown>) => {
        const meta = resource.metadata as Record<string, unknown>
        const runMeta = run.metadata as Record<string, unknown>
        if (meta.resourceVersion !== runMeta.resourceVersion) {
          throw Object.assign(new Error('conflict'), { code: 409 })
        }
        const nextStatus = structuredClone(resource.status as Record<string, unknown>)
        const nextRef = nextStatus.runtimeRef as Record<string, unknown> | undefined
        if (nextRef) {
          if (nextRef.recovery === null) delete nextRef.recovery
          if (nextRef.jobObservedAt === null) delete nextRef.jobObservedAt
        }
        run = { ...run, status: nextStatus }
        rvSeq += 1
        ;(run.metadata as Record<string, unknown>).resourceVersion = String(rvSeq)
        return structuredClone(run)
      }),
      list: vi.fn(async (kind: string) => (kind === 'pods' ? { items: structuredClone(pods) } : { items: [] })),
      logs: vi.fn(async () => ''),
      delete: vi.fn(async (kind: string, name: string) => {
        if (kind === 'job') {
          deletedJobs.push(name)
          jobs.delete(name)
        }
        return null
      }),
    }

    const setStatus = vi.fn(
      async (_k: unknown, resource: Record<string, unknown>, nextStatus: Record<string, unknown>) => {
        await kube.applyStatus({
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          metadata: {
            name: (resource.metadata as Record<string, unknown>).name,
            namespace: (resource.metadata as Record<string, unknown>).namespace,
            resourceVersion: (resource.metadata as Record<string, unknown>).resourceVersion,
          },
          status: nextStatus,
        })
      },
    )
    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun: submitJobRun as never,
        isJobComplete: (job) => Number((job.status as Record<string, unknown> | undefined)?.succeeded ?? 0) > 0,
        isJobFailed: (job) =>
          Array.isArray((job.status as Record<string, unknown> | undefined)?.conditions) &&
          ((job.status as Record<string, unknown>).conditions as Array<Record<string, unknown>>).some(
            (c) => c.type === 'Failed' && c.status === 'True',
          ),
      }),
    )

    const identity = { namespace: 'agents', name: 'durable-e2e', uid: runUid }
    const fencedGenerations: number[] = []
    const checkpointStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async ({ inputDigest }) => ({
        kind: 'resumable',
        checkpoint: {
          checkpointId: 'cp-1',
          replayIdentity: { agentRunUid: runUid, operationId: defaultDurableOperationId(runUid) },
          inputDigest,
          fence: { agentRunUid: runUid, workspaceUid: 'pvc-uid-e2e', attemptGeneration: 1 },
          result: { ref: resultRef, digest: resultDigest, bodyAvailable: true },
          committedAt: '2026-12-13T21:10:00Z',
        },
        nextOperationId: 'op-step-2',
        nextInputDigest: inputDigest,
      })),
      verifyResultBody: vi.fn(async () => true),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(async (req) => {
        fencedGenerations.push(req.nextAttemptGeneration)
        return {
          ok: true,
          fence: {
            agentRunUid: req.agentRunUid,
            workspaceUid: req.workspaceUid,
            attemptGeneration: req.nextAttemptGeneration,
          },
        }
      }),
    }

    // 1. Controller submits attempt 1 (suspended Job + RWOP PVC + single Restate dispatch).
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(pvcs.has(claimName)).toBe(true)
    expect(jobs.get('durable-e2e-job')?.spec).toMatchObject({ suspend: true, backoffLimit: 0 })

    // 2. Restate unsuspends attempt 1 once.
    expect(await reconcileExecution(kube as never, ['agents'], identity, invocationId, { checkpointStore })).toBe(5000)
    expect(jobs.get('durable-e2e-job')?.spec).toMatchObject({ suspend: false })
    expect(
      ((jobs.get('durable-e2e-job')!.metadata as Record<string, unknown>).annotations as Record<string, unknown>)[
        DISPATCHED_BY
      ],
    ).toBe(invocationId)

    // 3. Infrastructure loss evicts attempt 1 pod -> controller marks RecoveryPending (keeps Running).
    const job1 = jobs.get('durable-e2e-job')!
    job1.status = {
      failed: 1,
      active: 0,
      conditions: [{ type: 'Failed', status: 'True', reason: 'PodFailurePolicy', message: 'DisruptionTarget' }],
    }
    pods.push({
      metadata: {
        name: 'durable-e2e-job-pod-1',
        uid: 'pod-e2e-1',
        labels: {
          'job-name': 'durable-e2e-job',
          'agents.proompteng.ai/run-uid': runUid,
          [ATTEMPT_GENERATION_LABEL]: '1',
        },
        ownerReferences: [{ kind: 'Job', name: 'durable-e2e-job', uid: 'job-uid-1' }],
      },
      status: {
        phase: 'Failed',
        reason: 'Evicted',
        conditions: [{ type: 'DisruptionTarget', status: 'True' }],
        containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143 } } }],
      },
    })
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect((run.status as Record<string, unknown>).phase).toBe('Running')

    // 4. Restate verifies stop proof + checkpoint + body, fences attempt 2, commits runtimeRef.recovery.
    expect(await reconcileExecution(kube as never, ['agents'], identity, invocationId, { checkpointStore })).toBe(1000)
    expect(fencedGenerations).toEqual([2])
    expect(((run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>).recovery).toMatchObject({
      fromAttemptGeneration: 1,
      targetAttemptGeneration: 2,
      operationId: 'op-step-2',
      checkpointId: 'cp-1',
    })

    // 5. Controller creates suspended attempt 2 Job, simulates lost status ACK, then adopts existing attempt 2 Job on retry!
    const realApplyStatus = kube.applyStatus.getMockImplementation()!
    kube.applyStatus.mockImplementationOnce(async () => {
      throw new Error('controller lost status ACK after creating attempt 2 job')
    })
    await expect(reconcileRun(reconciler, kube, structuredClone(run))).rejects.toThrow('controller lost status ACK')
    expect(jobs.has('durable-e2e-job-a2')).toBe(true)
    const createCountAfterAttempt2 = kube.createManifest.mock.calls.length

    kube.applyStatus.mockImplementation(realApplyStatus)
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(kube.createManifest).toHaveBeenCalledTimes(createCountAfterAttempt2) // Adopted without duplicate Job creation!
    expect(fetchMock).toHaveBeenCalledTimes(1) // Never re-dispatched Restate!
    expect((run.status as Record<string, unknown>).runtimeRef).toMatchObject({
      name: 'durable-e2e-job-a2',
      uid: 'job-uid-2',
      attemptGeneration: 2,
      operationId: 'op-step-2',
      resumeCheckpointId: 'cp-1',
      resumeResultRef: resultRef,
      resumeResultDigest: resultDigest,
      recoveryAttempts: 1,
      workspaceUid: 'pvc-uid-e2e',
      restateInvocationId: invocationId,
    })
    expect(((run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>).recovery).toBeUndefined()

    // 6. Restate verifies attempt 2 fencing + checkpoint bindings and unsuspends attempt 2 Job once.
    expect(await reconcileExecution(kube as never, ['agents'], identity, invocationId, { checkpointStore })).toBe(5000)
    expect(jobs.get('durable-e2e-job-a2')?.spec).toMatchObject({ suspend: false })

    // 7. Attempt 2 succeeds -> controller commits Succeeded -> Restate completes cleanly!
    jobs.get('durable-e2e-job-a2')!.status = { succeeded: 1 }
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect((run.status as Record<string, unknown>).phase).toBe('Succeeded')
    expect(await reconcileExecution(kube as never, ['agents'], identity, invocationId, { checkpointStore })).toBe(
      'Succeeded',
    )

    // 8. Verify NeedsReconciliation runs never re-submit and deletion during pending recovery cleans up BOTH Jobs!
    const submitSpy = vi.fn()
    const guardReconciler = createAgentRunReconciler(createBaseDependencies({ submitJobRun: submitSpy }))
    await reconcileRun(guardReconciler, kube, {
      ...run,
      status: { phase: DURABLE_NEEDS_RECONCILIATION_PHASE, reason: 'InterruptedTurnNeedsReconciliation' },
    })
    expect(submitSpy).not.toHaveBeenCalled()

    const deletingSpecHash = hashAgentRunImmutableSpec(run)
    const deletingDuringRecovery = {
      ...run,
      metadata: { ...(run.metadata as Record<string, unknown>), deletionTimestamp: '2026-12-13T21:20:00Z' },
      status: {
        phase: 'Running',
        specHash: deletingSpecHash,
        runtimeRef: {
          type: 'job',
          name: 'durable-e2e-job',
          namespace: 'agents',
          uid: 'job-uid-1',
          restateInvocationId: invocationId,
          workspaceUid: 'pvc-uid-e2e',
          attemptGeneration: 1,
          recovery: {
            fromAttemptGeneration: 1,
            targetAttemptGeneration: 2,
            operationId: 'op-step-2',
            inputDigest: deletingSpecHash,
            checkpointId: 'cp-1',
            resultRef,
            resultDigest,
            workspaceUid: 'pvc-uid-e2e',
            restateInvocationId: invocationId,
            reason: 'DisruptionTarget',
            authorizedAt: '2026-12-13T21:15:00Z',
          },
        },
      },
    }
    await reconcileRun(guardReconciler, kube, deletingDuringRecovery)
    expect(deletedJobs).toEqual(expect.arrayContaining(['durable-e2e-job', 'durable-e2e-job-a2']))
  })

  it('launches, observes, reconciles, and cancels opt-in managed Restate runs without creating Kubernetes Jobs', async () => {
    const statuses: Record<string, unknown>[] = []
    const setStatus = vi.fn(async (_kube, _resource, status: Record<string, unknown>) => {
      statuses.push(structuredClone(status))
    })
    const submitJobRun = vi.fn()
    const runUid = '44444444-5555-4666-8777-888888888801'
    const baseRun: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'managed-demo',
        namespace: 'agents',
        uid: runUid,
        generation: 1,
        resourceVersion: '1',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'managed-agent' },
        runtime: { type: 'job', config: { execution: 'restate', managed: true } },
        implementation: { inline: { text: 'Execute managed workflow' } },
        parameters: {},
      },
      status: { phase: 'Pending' },
    }
    const kube = {
      patch: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name, namespace: 'agents' },
            spec: { providerRef: { name: 'api-provider' }, defaults: { systemPrompt: 'managed system prompt' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) {
          return { metadata: { name, namespace: 'agents' }, spec: {} }
        }
        return null
      }),
    }

    // 1. Default disabled rejects managed: true cleanly without falling back to Job submission.
    const disabledReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun,
        resolveJobImage: () => null,
      }),
    )
    await reconcileRun(disabledReconciler, kube, structuredClone(baseRun))
    expect(submitJobRun).not.toHaveBeenCalled()
    expect(statuses.at(-1)).toMatchObject({
      phase: 'Failed',
      conditions: expect.arrayContaining([
        expect.objectContaining({ type: 'InvalidSpec', status: 'True', reason: 'InvalidExecutionConfig' }),
      ]),
    })

    // 2. Enabled managed reconciler launches without workloadImage or K8s Job, observes WaitingApproval -> NeedsReconciliation -> Succeeded, and cancels on deletion.
    const submitManagedRun = vi.fn(async () => ({
      type: 'job',
      name: 'managed-demo-managed',
      namespace: 'agents',
      uid: runUid,
      workspaceUid: 'pvc-managed-1',
      restateInvocationId: 'inv_managed_e2e',
      attemptGeneration: 1,
      managed: true,
    }))
    let observedPhase: 'WaitingApproval' | 'NeedsReconciliation' | 'Running' | 'Succeeded' = 'WaitingApproval'
    const observeManagedRun = vi.fn(async () => ({
      namespace: 'agents',
      name: 'managed-demo',
      uid: runUid,
      provider: 'api-provider',
      workspaceUid: 'pvc-managed-1',
      attemptGeneration: observedPhase === 'Succeeded' ? 2 : 1,
      phase: observedPhase,
      step: 1,
      pauseEpoch: 0,
      toolCallsExecuted: 1,
      transcriptRefs: [],
      pendingApproval:
        observedPhase === 'WaitingApproval'
          ? {
              approvalId: 'apr_0123456789abcdef0123456789abcdef',
              operationId: 'op_0123456789abcdef0123456789abcdef',
              logicalStepId: 'step-0001-tool-000',
              toolName: 'deploy_patch',
              effectClass: 'non_idempotent_write' as const,
              inputDigest: 'a'.repeat(64),
              inputRef: {
                refId: 'chk_0123456789abcdef0123456789abcdef',
                kind: 'tool_request' as const,
                version: 1 as const,
                sha256: 'a'.repeat(64),
                bytes: 48,
                contentType: 'application/json' as const,
                verifiedReadback: true as const,
              },
              attemptGeneration: 1,
            }
          : null,
      unknownOutcome:
        observedPhase === 'NeedsReconciliation'
          ? {
              operationId: 'op_0123456789abcdef0123456789abcdef',
              logicalStepId: 'step-0001-tool-000',
              toolName: 'deploy_patch',
              effectClass: 'non_idempotent_write' as const,
              inputDigest: 'a'.repeat(64),
              attemptGeneration: 1,
              reasonCode: 'dispatch_outcome_unknown' as const,
            }
          : null,
      finalOutputRef:
        observedPhase === 'Succeeded'
          ? {
              refId: 'chk_0123456789abcdef0123456789abcdef',
              kind: 'model_response' as const,
              version: 1 as const,
              sha256: 'b'.repeat(64),
              bytes: 64,
              contentType: 'application/json' as const,
              verifiedReadback: true as const,
            }
          : null,
      terminalReasonCode:
        observedPhase === 'NeedsReconciliation'
          ? ('unknown_write_outcome' as const)
          : observedPhase === 'Succeeded'
            ? ('completed' as const)
            : null,
    }))
    const cancelManagedRun = vi.fn(async () => undefined)

    const enabledReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun,
        resolveJobImage: () => null,
        buildConditions: readConditions,
        managedDurableEnabled: true,
        submitManagedRun,
        observeManagedRun,
        cancelManagedRun,
      }),
    )

    await reconcileRun(enabledReconciler, kube, structuredClone(baseRun))
    expect(submitJobRun).not.toHaveBeenCalled()
    expect(submitManagedRun).toHaveBeenCalledTimes(1)
    const submittedStatus = statuses.at(-1)!
    expect(submittedStatus).toMatchObject({
      phase: 'Running',
      runtimeRef: { managed: true, restateInvocationId: 'inv_managed_e2e' },
    })

    // WaitingApproval
    await reconcileRun(enabledReconciler, kube, { ...baseRun, status: submittedStatus })
    expect(statuses.at(-1)).toMatchObject({
      phase: 'Running',
      conditions: expect.arrayContaining([
        expect.objectContaining({ type: 'WaitingApproval', status: 'True', reason: 'deploy_patch' }),
      ]),
    })

    // NeedsReconciliation
    observedPhase = 'NeedsReconciliation'
    await reconcileRun(enabledReconciler, kube, { ...baseRun, status: statuses.at(-1)! })
    const needsReconStatus = statuses.at(-1)!
    expect(needsReconStatus).toMatchObject({
      phase: DURABLE_NEEDS_RECONCILIATION_PHASE,
      reason: 'unknown_write_outcome',
    })

    // Resolved reconciliation -> Succeeded (must observe from NeedsReconciliation!)
    observedPhase = 'Succeeded'
    await reconcileRun(enabledReconciler, kube, { ...baseRun, status: needsReconStatus })
    expect(statuses.at(-1)).toMatchObject({
      phase: 'Succeeded',
      runtimeRef: {
        attemptGeneration: 2,
        resumeResultRef: 'chk_0123456789abcdef0123456789abcdef',
        resumeResultDigest: 'b'.repeat(64),
      },
    })

    // Deleting a running managed run sends cancelManagedRun and never tries to delete a Kubernetes Job!
    await reconcileRun(enabledReconciler, kube, {
      ...baseRun,
      metadata: { ...(baseRun.metadata as Record<string, unknown>), deletionTimestamp: '2026-12-14T01:15:00Z' },
      status: submittedStatus,
    })
    expect(cancelManagedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: 'agents',
        reasonCode: 'run_deleting',
      }),
    )
    expect(kube.delete).not.toHaveBeenCalled()
  })

  it('retries Attempt 2 recovery on transient Ofz 503 and surfaces ProviderAuthorizationDenied on 403', async () => {
    const statuses: Record<string, unknown>[] = []
    const setStatus = vi.fn(async (_kube, _resource, status: Record<string, unknown>) => {
      statuses.push(structuredClone(status))
    })
    const { ProviderAuthorizationError } = await import('../provider-auth/contract')
    let submitCalls = 0
    const submitJobRun = vi.fn(async () => {
      submitCalls += 1
      if (submitCalls === 1) {
        throw new ProviderAuthorizationError(503, 'Ofz temporarily unavailable', 'ProviderAuthUnavailable')
      }
      throw new ProviderAuthorizationError(403, 'Grant revoked before attempt 2', 'ProviderAuthorizationDenied')
    })

    const baseRun = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: 'ofz-a2-run', namespace: 'agents', uid: '22222222-2222-4222-8222-222222222222', generation: 1 },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        implementation: { inline: { text: 'Test Ofz Attempt 2 recovery errors' } },
      },
    }
    const specHash = hashAgentRunImmutableSpec(baseRun)
    const runWithRecovery = {
      ...baseRun,
      status: {
        phase: 'Running',
        specHash,
        runtimeRef: {
          type: 'job',
          name: 'ofz-a2-run-job',
          namespace: 'agents',
          uid: 'job-uid-a1',
          restateInvocationId: 'inv_ofz_a2',
          workspaceUid: 'pvc-uid-a2',
          attemptGeneration: 1,
          recovery: {
            fromAttemptGeneration: 1,
            targetAttemptGeneration: 2,
            operationId: 'op-a2',
            inputDigest: specHash,
            checkpointId: 'cp-1',
            resultRef: 'agentruns/agents/ofz-a2-run/22222222-2222-4222-8222-222222222222/cp-1.json',
            resultDigest: 'c'.repeat(64),
            workspaceUid: 'pvc-uid-a2',
            restateInvocationId: 'inv_ofz_a2',
            reason: 'DisruptionTarget',
            authorizedAt: '2026-12-14T00:00:00Z',
          },
        },
      },
    }
    const kube = {
      get: vi.fn(async (resource: string) => {
        if (resource === RESOURCE_MAP.Agent) {
          return {
            metadata: { name: 'agy-ultra', namespace: 'agents' },
            spec: { providerRef: { name: 'agy-ultra' }, defaults: { systemPrompt: 'You are a test agent.' } },
          }
        }
        if (resource === RESOURCE_MAP.AgentProvider) {
          return {
            metadata: { name: 'agy-ultra', namespace: 'agents' },
            spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'agy-cli', agy: {} } },
          }
        }
        return null
      }),
      list: vi.fn(async () => ({ items: [] })),
      patch: vi.fn(),
      delete: vi.fn(),
      apply: vi.fn(),
      createManifest: vi.fn(),
      applyStatus: vi.fn(),
    }

    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus,
        submitJobRun,
        resolveJobImage: () => 'registry.example/runner:latest',
      }),
    )

    // 1. Transient Ofz 503 MUST schedule retry instead of wedging into NeedsReconciliation (CheckpointInputConflict).
    const retryAt = await reconcileRun(reconciler, kube, structuredClone(runWithRecovery))
    expect(typeof retryAt).toBe('number')
    expect(statuses).toHaveLength(0)

    // 2. Explicit 403 ProviderAuthorizationDenied transitions cleanly to Failed with ProviderAuthorization: False.
    await reconcileRun(reconciler, kube, structuredClone(runWithRecovery))
    expect(statuses.at(-1)).toMatchObject({
      phase: 'Failed',
      runtimeRef: { recovery: null },
      conditions: expect.arrayContaining([
        expect.objectContaining({
          type: 'ProviderAuthorization',
          status: 'False',
          reason: 'ProviderAuthorizationDenied',
        }),
        expect.objectContaining({ type: 'Failed', status: 'True', reason: 'ProviderAuthorizationDenied' }),
      ]),
    })
  })

  it('classifies only transient webhook/k8s/Ofz 503 errors as retryable submit errors', () => {
    // Transient errors
    expect(
      isRetryableKubernetesSubmitError(new ProviderAuthorizationError(503, 'Ofz unavailable', 'Unavailable')),
    ).toBe(true)
    expect(
      isRetryableKubernetesSubmitError(
        Object.assign(
          new Error(
            'HTTP 500: failed calling webhook "provider-authorization.agents.proompteng.ai": context deadline exceeded',
          ),
          { code: 500 },
        ),
      ),
    ).toBe(true)
    expect(isRetryableKubernetesSubmitError(Object.assign(new Error('gateway error'), { statusCode: 502 }))).toBe(true)
    expect(isRetryableKubernetesSubmitError(Object.assign(new Error('unavailable'), { code: 503 }))).toBe(true)
    expect(isRetryableKubernetesSubmitError(Object.assign(new Error('gateway timeout'), { code: 504 }))).toBe(true)
    expect(isRetryableKubernetesSubmitError(Object.assign(new Error('rate limited'), { code: 429 }))).toBe(true)
    expect(
      isRetryableKubernetesSubmitError(
        new Error(
          'HTTP-Code: 500 failed calling webhook "provider-authorization.agents.proompteng.ai": Post "https://agents-provider-admission.agents.svc:443/validate?timeout=10s": context deadline exceeded',
        ),
      ),
    ).toBe(true)
    expect(
      isRetryableKubernetesSubmitError({
        message: 'request failed',
        body: JSON.stringify({ reason: 'ServiceUnavailable', message: 'apiserver restarting' }),
      }),
    ).toBe(true)
    expect(isRetryableKubernetesSubmitError(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))).toBe(
      true,
    )
    expect(isRetryableKubernetesSubmitError(new Error('connection refused: ECONNREFUSED'))).toBe(true)
    expect(isRetryableKubernetesSubmitError(new Error('connect ETIMEDOUT 10.96.0.1:443'))).toBe(true)

    // Permanent client / policy errors MUST fail closed immediately
    expect(
      isRetryableKubernetesSubmitError(new ProviderAuthorizationError(400, 'Bad policy', 'InvalidAuthPolicy')),
    ).toBe(false)
    expect(
      isRetryableKubernetesSubmitError(new ProviderAuthorizationError(401, 'Unauthenticated', 'Unauthenticated')),
    ).toBe(false)
    expect(
      isRetryableKubernetesSubmitError(
        new ProviderAuthorizationError(403, 'context deadline exceeded while denied', 'ProviderAuthorizationDenied'),
      ),
    ).toBe(false)
    expect(
      isRetryableKubernetesSubmitError(Object.assign(new Error('admission webhook denied the request'), { code: 403 })),
    ).toBe(false)
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(isRetryableKubernetesSubmitError(Object.assign(new Error('client error'), { code: status }))).toBe(false)
    }
    expect(isRetryableKubernetesSubmitError(new Error('InvalidSpec: missing container image'))).toBe(false)
    expect(isRetryableKubernetesSubmitError(new RestateDispatchError('Restate 503', true))).toBe(false)
    expect(
      isRetryableKubernetesSubmitError({
        message: 'failed calling webhook "provider-authorization.agents.proompteng.ai": denied the request',
      }),
    ).toBe(false)
  })

  it('retries transient webhook 500 and Ofz 503 submits with bounded ceiling while failing 403 immediately', async () => {
    const createRun = (uid: string, name: string, extraConditions: Record<string, unknown>[] = []) => ({
      metadata: {
        name,
        namespace: 'agents',
        uid,
        generation: 1,
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        implementation: { inline: { text: 'run task' } },
      },
      status: { phase: 'Pending', conditions: extraConditions },
    })
    const createKube = () => ({
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.Agent) {
          return {
            metadata: { name: 'agy-ultra', namespace: 'agents' },
            spec: { providerRef: { name: 'agy-ultra' }, defaults: { systemPrompt: 'default system prompt' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider) {
          return {
            metadata: { name: 'agy-ultra', namespace: 'agents' },
            spec: { adapter: { type: 'agy-cli', agy: {} } },
            status: { conditions: [{ type: 'Ready', status: 'True' }] },
          }
        }
        return null
      }),
    })

    // (a) Transient webhook 500 context deadline exceeded stays Pending, enforces 5s backoff, and succeeds on retry
    {
      let nowMs = Date.parse('2026-05-18T14:00:00.000Z')
      const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
      try {
        const kube = createKube()
        const run = createRun('uid-webhook-retry', 'webhook-retry')
        const setStatus = vi.fn(async () => undefined)
        let attempt = 0
        const submitJobRun = vi.fn(async () => {
          attempt += 1
          if (attempt === 1) {
            throw Object.assign(
              new Error(
                'HTTP 500: failed calling webhook "provider-authorization.agents.proompteng.ai": Post "https://agents-provider-admission.agents.svc:443/validate?timeout=10s": context deadline exceeded',
              ),
              { code: 500 },
            )
          }
          return { type: 'job', name: 'webhook-retry-job', namespace: 'agents', uid: 'job-uid-1' }
        })
        const reconciler = createAgentRunReconciler(
          createBaseDependencies({
            setStatus,
            submitJobRun,
          }),
        )

        const retryAt = await reconcileRun(reconciler, kube, run)
        expect(retryAt).toBe(nowMs + 5_000)
        expect(submitJobRun).toHaveBeenCalledTimes(1)
        expect(setStatus).toHaveBeenLastCalledWith(
          kube,
          run,
          expect.objectContaining({
            phase: 'Pending',
            conditions: expect.arrayContaining([
              expect.objectContaining({ type: 'Blocked', status: 'True', reason: 'SubmitTransientError' }),
            ]),
          }),
        )

        // Immediate watch re-enqueue before backoff expires must NOT re-submit
        nowMs += 1_000
        const earlyRetryAt = await reconcileRun(reconciler, kube, run)
        expect(earlyRetryAt).toBe(retryAt)
        expect(submitJobRun).toHaveBeenCalledTimes(1)
        expect(setStatus).toHaveBeenCalledTimes(1)

        // After backoff elapses, retry executes and transitions cleanly to Running
        nowMs += 4_000
        const secondResult = await reconcileRun(reconciler, kube, run)
        expect(secondResult).toBeUndefined()
        expect(submitJobRun).toHaveBeenCalledTimes(2)
        expect(setStatus).toHaveBeenLastCalledWith(
          kube,
          run,
          expect.objectContaining({
            phase: 'Running',
            runtimeRef: expect.objectContaining({ name: 'webhook-retry-job' }),
          }),
        )
      } finally {
        dateNowSpy.mockRestore()
      }
    }

    // (b) ProviderAuthorizationError(503) stays Pending and retries cleanly
    {
      const kube = createKube()
      const run = createRun('uid-ofz-503', 'ofz-503-retry')
      const setStatus = vi.fn(async () => undefined)
      const reconciler = createAgentRunReconciler(
        createBaseDependencies({
          setStatus,
          submitJobRun: vi.fn(async () => {
            throw new ProviderAuthorizationError(503, 'Ofz temporarily unavailable', 'ProviderAuthUnavailable')
          }),
        }),
      )

      const retryAt = await reconcileRun(reconciler, kube, run)
      expect(typeof retryAt).toBe('number')
      expect(retryAt as number).toBeGreaterThan(Date.now())
      expect(setStatus).toHaveBeenLastCalledWith(
        kube,
        run,
        expect.objectContaining({
          phase: 'Pending',
          conditions: expect.arrayContaining([
            expect.objectContaining({ type: 'Blocked', status: 'True', reason: 'ProviderAuthorizationUnavailable' }),
          ]),
        }),
      )
    }

    // (c) ProviderAuthorizationError(403) fails immediately with zero retry
    {
      const kube = createKube()
      const run = createRun('uid-ofz-403', 'ofz-403-deny')
      const setStatus = vi.fn(async () => undefined)
      const submitJobRun = vi.fn(async () => {
        throw new ProviderAuthorizationError(403, 'Grant denied by Ofz', 'ProviderAuthorizationDenied')
      })
      const reconciler = createAgentRunReconciler(
        createBaseDependencies({
          setStatus,
          submitJobRun,
        }),
      )

      const result = await reconcileRun(reconciler, kube, run)
      expect(result).toBeUndefined()
      expect(submitJobRun).toHaveBeenCalledTimes(1)
      expect(setStatus).toHaveBeenLastCalledWith(
        kube,
        run,
        expect.objectContaining({
          phase: 'Failed',
          conditions: expect.arrayContaining([
            expect.objectContaining({
              type: 'ProviderAuthorization',
              status: 'False',
              reason: 'ProviderAuthorizationDenied',
            }),
            expect.objectContaining({ type: 'Failed', status: 'True', reason: 'ProviderAuthorizationDenied' }),
          ]),
        }),
      )
    }

    // (d) Exhausted transient retry ceiling (count > 5) and expired 60s window both fail closed to Failed
    {
      let nowMs = Date.parse('2026-05-18T14:00:00.000Z')
      const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
      try {
        const kube = createKube()
        const run = createRun('uid-webhook-exhausted', 'webhook-exhausted')
        const setStatus = vi.fn(async () => undefined)
        const reconciler = createAgentRunReconciler(
          createBaseDependencies({
            setStatus,
            submitJobRun: vi.fn(async () => {
              throw Object.assign(
                new Error(
                  'failed calling webhook "provider-authorization.agents.proompteng.ai": context deadline exceeded',
                ),
                { code: 500 },
              )
            }),
          }),
        )

        for (let i = 1; i <= 5; i += 1) {
          const retryAt = await reconcileRun(reconciler, kube, run)
          expect(retryAt).toBe(nowMs + 5_000)
          expect(setStatus).toHaveBeenLastCalledWith(
            kube,
            run,
            expect.objectContaining({
              phase: 'Pending',
              conditions: expect.arrayContaining([
                expect.objectContaining({ type: 'Blocked', status: 'True', reason: 'SubmitTransientError' }),
              ]),
            }),
          )
          nowMs += 5_000
        }

        const exhaustedResult = await reconcileRun(reconciler, kube, run)
        expect(exhaustedResult).toBeUndefined()
        expect(setStatus).toHaveBeenLastCalledWith(
          kube,
          run,
          expect.objectContaining({
            phase: 'Failed',
            conditions: expect.arrayContaining([
              expect.objectContaining({ type: 'Failed', status: 'True', reason: 'SubmitFailed' }),
            ]),
          }),
        )
      } finally {
        dateNowSpy.mockRestore()
      }
    }

    // (e) Non-Kubernetes custom runtimes are NOT retried on ambiguous network resets
    {
      const kube = createKube()
      const customRun = {
        ...createRun('uid-custom-econnreset', 'custom-econnreset'),
        spec: {
          agentRef: { name: 'agy-ultra' },
          runtime: { type: 'custom', config: { endpoint: 'https://example.invalid/run' } },
          implementation: { inline: { text: 'run external task' } },
        },
      }
      const setStatus = vi.fn(async () => undefined)
      const submitCustomRun = vi.fn(async () => {
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
      })
      const reconciler = createAgentRunReconciler(
        createBaseDependencies({
          setStatus,
          submitCustomRun,
        }),
      )

      const result = await reconcileRun(reconciler, kube, customRun)
      expect(result).toBeUndefined()
      expect(submitCustomRun).toHaveBeenCalledTimes(1)
      expect(setStatus).toHaveBeenLastCalledWith(
        kube,
        customRun,
        expect.objectContaining({
          phase: 'Failed',
          conditions: expect.arrayContaining([
            expect.objectContaining({ type: 'Failed', status: 'True', reason: 'SubmitFailed' }),
          ]),
        }),
      )
    }

    {
      const kube = createKube()
      const run = createRun('uid-webhook-window', 'webhook-window', [
        {
          type: 'Blocked',
          status: 'True',
          reason: 'SubmitTransientError',
          message: 'earlier timeout',
          lastTransitionTime: '2026-05-18T13:58:59.000Z',
        },
      ])
      const setStatus = vi.fn(async () => undefined)
      const reconciler = createAgentRunReconciler(
        createBaseDependencies({
          setStatus,
          nowIso: () => '2026-05-18T14:00:00.000Z',
          buildConditions: (resource) => readConditions(resource),
          submitJobRun: vi.fn(async () => {
            throw Object.assign(
              new Error(
                'failed calling webhook "provider-authorization.agents.proompteng.ai": context deadline exceeded',
              ),
              { code: 500 },
            )
          }),
        }),
      )

      const windowExhaustedResult = await reconcileRun(reconciler, kube, run)
      expect(windowExhaustedResult).toBeUndefined()
      expect(setStatus).toHaveBeenLastCalledWith(
        kube,
        run,
        expect.objectContaining({
          phase: 'Failed',
          conditions: expect.arrayContaining([
            expect.objectContaining({ type: 'Failed', status: 'True', reason: 'SubmitFailed' }),
          ]),
        }),
      )
    }
  })

  it('classifies FailureTarget=True + Suspended=True with exit-143 terminated pod on standalone durable and non-durable Jobs', async () => {
    const runUid = '11111111-2222-4333-8444-555555555590'
    const durableRun: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'agy-bayn5-1228-allocedge',
        namespace: 'agents',
        uid: runUid,
        generation: 1,
        resourceVersion: '12',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job', config: { execution: 'restate' } },
        implementation: { inline: { text: 'Allocedge durable job' } },
      },
      status: {
        phase: 'Running',
        specHash: '',
        runtimeRef: {
          type: 'job',
          name: 'agy-bayn5-1228-allocedge-job',
          namespace: 'agents',
          uid: 'job-uid-allocedge',
          restateInvocationId: 'inv_allocedge',
          workspaceUid: 'pvc-uid-allocedge',
          attemptGeneration: 1,
          operationId: defaultDurableOperationId(runUid),
          jobObservedAt: '2026-12-28T22:09:00.000Z',
        },
      },
    }
    ;(durableRun.status as Record<string, unknown>).specHash = hashAgentRunImmutableSpec(durableRun)

    const allocedgeJob = {
      metadata: {
        name: 'agy-bayn5-1228-allocedge-job',
        namespace: 'agents',
        uid: 'job-uid-allocedge',
        annotations: { [DISPATCHED_BY]: 'inv_allocedge' },
      },
      spec: { suspend: true },
      status: {
        active: 0,
        terminating: 0,
        conditions: [
          {
            type: 'FailureTarget',
            status: 'True',
            reason: 'PodFailurePolicy',
            message: 'Pod matched FailJob on exit code 143',
          },
          { type: 'Suspended', status: 'True', reason: 'JobSuspended' },
        ],
      },
    }
    const allocedgePod = {
      metadata: {
        name: 'agy-bayn5-1228-allocedge-job-xztw2',
        uid: 'pod-uid-allocedge',
        labels: { 'job-name': 'agy-bayn5-1228-allocedge-job', 'agents.proompteng.ai/run-uid': runUid },
        ownerReferences: [{ kind: 'Job', name: 'agy-bayn5-1228-allocedge-job', uid: 'job-uid-allocedge' }],
      },
      status: {
        phase: 'Failed',
        containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
      },
    }
    const durableSetStatus = vi.fn(async () => undefined)
    const applyJobTtlAfterStatus = vi.fn(async () => undefined)
    const durableReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: durableSetStatus,
        applyJobTtlAfterStatus,
        isJobFailed: () => false,
      }),
    )
    await reconcileRun(
      durableReconciler,
      {
        get: vi.fn(async (kind: string) => (kind === 'job' ? allocedgeJob : null)),
        list: vi.fn(async () => ({ items: [allocedgePod] })),
        logs: vi.fn(async () => ''),
      },
      durableRun,
    )
    expect(durableSetStatus).toHaveBeenCalledWith(
      expect.anything(),
      durableRun,
      expect.objectContaining({
        phase: 'Failed',
        reason: 'PodFailurePolicy',
        message: 'Pod matched FailJob on exit code 143',
      }),
    )
    expect(applyJobTtlAfterStatus).toHaveBeenCalledTimes(1)

    // Non-durable Job: waits with 2s retry while pod is still Running, then fails terminally once pod stops.
    const nonDurableRun: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'nondurable-ft',
        namespace: 'agents',
        uid: '11111111-2222-4333-8444-555555555591',
        generation: 1,
        resourceVersion: '2',
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: { agentRef: { name: 'codex-agent' }, runtime: { type: 'job' } },
      status: {
        phase: 'Running',
        runtimeRef: {
          type: 'job',
          name: 'nondurable-ft-job',
          namespace: 'agents',
          uid: 'job-uid-nd',
          jobObservedAt: '2026-12-28T22:09:00.000Z',
        },
      },
    }
    const ndJob = {
      metadata: { name: 'nondurable-ft-job', namespace: 'agents', uid: 'job-uid-nd' },
      spec: { suspend: true },
      status: {
        active: 0,
        terminating: 0,
        conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy', message: 'exit 143' }],
      },
    }
    const ndSetStatus = vi.fn(async () => undefined)
    const ndReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: ndSetStatus,
        isJobFailed: () => false,
      }),
    )
    const retryAt = await reconcileRun(
      ndReconciler,
      {
        get: vi.fn(async (kind: string) => (kind === 'job' ? ndJob : null)),
        list: vi.fn(async () => ({ items: [] })),
        logs: vi.fn(async () => ''),
      },
      nonDurableRun,
    )
    expect(typeof retryAt).toBe('number')
    expect(ndSetStatus).not.toHaveBeenCalled()

    // Operator-suspended dispatched Job WITHOUT FailureTarget stays Running and never patches or fails.
    const suspendedOnlyJob = {
      metadata: {
        name: 'agy-bayn5-1228-allocedge-job',
        namespace: 'agents',
        uid: 'job-uid-allocedge',
        annotations: { [DISPATCHED_BY]: 'inv_allocedge' },
      },
      spec: { suspend: true },
      status: {
        active: 0,
        terminating: 0,
        conditions: [{ type: 'Suspended', status: 'True', reason: 'JobSuspended' }],
      },
    }
    const patchSpy = vi.fn(async () => ({}))
    const fallbackSpy = vi.fn(async () => 5000)
    const suspendedSetStatus = vi.fn(async () => undefined)
    const suspendedReconciler = createAgentRunReconciler(
      createBaseDependencies({
        setStatus: suspendedSetStatus,
        isJobFailed: () => false,
        reconcileDurableExecution: fallbackSpy,
      }),
    )
    const suspendedResult = await reconcileRun(
      suspendedReconciler,
      {
        get: vi.fn(async (kind: string) => (kind === 'job' ? suspendedOnlyJob : null)),
        list: vi.fn(async () => ({ items: [allocedgePod] })),
        patch: patchSpy,
      },
      durableRun,
    )
    expect(suspendedResult).toBeUndefined()
    expect(suspendedSetStatus).not.toHaveBeenCalled()
    expect(fallbackSpy).not.toHaveBeenCalled()
    expect(patchSpy).not.toHaveBeenCalled()
  })

  it('converges standalone durable recovery, dispatch fallback, JobDeleted, JobMissing, and transient errors when pinned Restate worker is paused', async () => {
    vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc.cluster.local:8080')
    const runUid = '11111111-2222-4333-8444-555555555592'
    const claimName = runWorkspaceClaimName(runUid)
    const invocationId = 'inv_paused_pinned'
    const resultDigest = 'e'.repeat(64)
    const resultRef = `artifact://agents/${runUid}/checkpoints/cp-1`
    let nowMs = Date.parse('2026-12-28T23:44:00.000Z')
    const nowIso = () => new Date(nowMs).toISOString()

    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ invocationId, status: 'Accepted' }), { status: 202 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    let rvSeq = 1
    let run: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'durable-paused',
        namespace: 'agents',
        uid: runUid,
        generation: 1,
        resourceVersion: String(rvSeq),
        finalizers: ['agents.proompteng.ai/runtime-cleanup'],
      },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate', maxRecoveryAttempts: 2 } },
        implementation: { inline: { text: 'Paused invocation recovery' } },
      },
      status: { phase: 'Pending' },
    }
    const jobs = new Map<string, Record<string, unknown>>()
    const pvcs = new Map<string, Record<string, unknown>>()
    const pods: Record<string, unknown>[] = []
    let jobUidSeq = 0

    const kube = {
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === RESOURCE_MAP.AgentRun && name === 'durable-paused') return structuredClone(run)
        if (kind === RESOURCE_MAP.Agent && name === 'codex-agent') {
          return {
            metadata: { name: 'codex-agent', namespace: 'agents' },
            spec: { providerRef: { name: 'codex-runner' }, defaults: { systemPrompt: 'default system prompt' } },
          }
        }
        if (kind === RESOURCE_MAP.AgentProvider && name === 'codex-runner') {
          return {
            metadata: { name: 'codex-runner', namespace: 'agents' },
            spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'codex-app-server' } },
            status: { conditions: [{ type: 'Ready', status: 'True' }] },
          }
        }
        if (kind === 'job') return jobs.has(name) ? structuredClone(jobs.get(name)!) : null
        if (kind === RESOURCE_MAP.PersistentVolumeClaim) return pvcs.has(name) ? structuredClone(pvcs.get(name)!) : null
        return null
      }),
      apply: vi.fn(async (resource: Record<string, unknown>) => resource),
      createManifest: vi.fn(async (manifestText: string) => {
        const parsed = JSON.parse(manifestText) as Record<string, unknown>
        const meta = parsed.metadata as Record<string, unknown>
        if (parsed.kind === 'PersistentVolumeClaim') {
          const created = {
            ...parsed,
            metadata: { ...meta, uid: 'pvc-uid-paused', resourceVersion: '10' },
            spec: { ...(parsed.spec as Record<string, unknown>), storageClassName: 'rook-ceph-block' },
            status: { phase: 'Bound' },
          }
          pvcs.set(String(meta.name), created)
          return structuredClone(created)
        }
        jobUidSeq += 1
        rvSeq += 1
        const created = {
          ...parsed,
          metadata: {
            ...meta,
            uid: `job-uid-${jobUidSeq}`,
            resourceVersion: String(rvSeq),
            creationTimestamp: nowIso(),
          },
          status: {},
        }
        jobs.set(String(meta.name), created)
        return structuredClone(created)
      }),
      patch: vi.fn(async (kind: string, name: string, _ns: string, body: Record<string, unknown>) => {
        if (kind === 'job') {
          const existing = jobs.get(name)
          if (!existing) throw new Error(`missing job ${name}`)
          const existingMeta = existing.metadata as Record<string, unknown>
          const patchMeta = (body.metadata ?? {}) as Record<string, unknown>
          existingMeta.annotations = {
            ...(existingMeta.annotations as Record<string, unknown> | undefined),
            ...(patchMeta.annotations as Record<string, unknown> | undefined),
          }
          if (body.spec) {
            existing.spec = {
              ...(existing.spec as Record<string, unknown> | undefined),
              ...(body.spec as Record<string, unknown>),
            }
          }
          rvSeq += 1
          existingMeta.resourceVersion = String(rvSeq)
          return structuredClone(existing)
        }
        return structuredClone(run)
      }),
      applyStatus: vi.fn(async (resource: Record<string, unknown>) => {
        const meta = resource.metadata as Record<string, unknown>
        const runMeta = run.metadata as Record<string, unknown>
        if (meta.resourceVersion !== runMeta.resourceVersion) {
          throw Object.assign(new Error('conflict'), { code: 409 })
        }
        const nextStatus = structuredClone(resource.status as Record<string, unknown>)
        const nextRef = nextStatus.runtimeRef as Record<string, unknown> | undefined
        if (nextRef) {
          if (nextRef.recovery === null) delete nextRef.recovery
          if (nextRef.jobObservedAt === null) delete nextRef.jobObservedAt
        }
        run = { ...run, status: nextStatus }
        rvSeq += 1
        ;(run.metadata as Record<string, unknown>).resourceVersion = String(rvSeq)
        return structuredClone(run)
      }),
      list: vi.fn(async (kind: string) => (kind === 'pods' ? { items: structuredClone(pods) } : { items: [] })),
      logs: vi.fn(async () => ''),
      delete: vi.fn(async () => null),
    }

    let failInspectOnce = true
    const checkpointStore: DurableCheckpointStore = {
      inspectRecovery: vi.fn<DurableCheckpointStore['inspectRecovery']>(async ({ inputDigest }) => {
        if (failInspectOnce) {
          failInspectOnce = false
          throw new Error('postgres temporarily unavailable')
        }
        return {
          kind: 'resumable',
          checkpoint: {
            checkpointId: 'cp-1',
            replayIdentity: { agentRunUid: runUid, operationId: defaultDurableOperationId(runUid) },
            inputDigest,
            fence: { agentRunUid: runUid, workspaceUid: 'pvc-uid-paused', attemptGeneration: 1 },
            result: { ref: resultRef, digest: resultDigest, bodyAvailable: true },
            committedAt: '2026-12-28T23:44:00.000Z',
          },
          nextOperationId: 'op-step-2',
          nextInputDigest: inputDigest,
        }
      }),
      verifyResultBody: vi.fn(async () => true),
      fenceAttempt: vi.fn<DurableCheckpointStore['fenceAttempt']>(async (req) => ({
        ok: true,
        fence: {
          agentRunUid: req.agentRunUid,
          workspaceUid: req.workspaceUid,
          attemptGeneration: req.nextAttemptGeneration,
        },
      })),
    }

    const reconciler = createAgentRunReconciler(
      createBaseDependencies({
        nowIso,
        buildConditions: (resource) => readConditions(resource),
        setStatus: async (_k, resource, nextStatus) => {
          await kube.applyStatus({
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            metadata: {
              name: (resource.metadata as Record<string, unknown>).name,
              namespace: (resource.metadata as Record<string, unknown>).namespace,
              resourceVersion: (resource.metadata as Record<string, unknown>).resourceVersion,
            },
            status: nextStatus,
          })
        },
        submitJobRun: submitJobRun as never,
        isJobComplete: (job) => Number((job.status as Record<string, unknown> | undefined)?.succeeded ?? 0) > 0,
        isJobFailed: (job) =>
          Array.isArray((job.status as Record<string, unknown> | undefined)?.conditions) &&
          ((job.status as Record<string, unknown>).conditions as Array<Record<string, unknown>>).some(
            (c) => c.type === 'Failed' && c.status === 'True',
          ),
        durableDispatchFallbackMs: 15_000,
        durableRecoveryFallbackMs: 45_000,
        reconcileDurableExecution: async (client, agentRun, runtimeRef) =>
          reconcileExecution(
            client as never,
            ['agents'],
            {
              namespace: 'agents',
              name: 'durable-paused',
              uid: String((agentRun.metadata as Record<string, unknown>).uid),
            },
            String(runtimeRef.restateInvocationId),
            { checkpointStore, nowIso },
          ),
      }),
    )

    // 1. Controller submits attempt 1 (suspended Job); pinned Restate invocation never answers.
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(pvcs.has(claimName)).toBe(true)

    // Advance past jobObservedAt + dispatch fallback grace -> controller fallback unsuspends attempt 1 once.
    await reconcileRun(reconciler, kube, structuredClone(run))
    nowMs += 16_000
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(jobs.get('durable-paused-job')?.spec).toMatchObject({ suspend: false })
    expect(kube.patch).toHaveBeenCalledTimes(1)

    // 2. Attempt 1 evicted -> controller sets RecoveryPending; before grace elapses, fallback does not fire.
    const job1 = jobs.get('durable-paused-job')!
    job1.status = {
      failed: 1,
      active: 0,
      conditions: [{ type: 'Failed', status: 'True', reason: 'PodFailurePolicy', message: 'DisruptionTarget' }],
    }
    pods.push({
      metadata: {
        name: 'durable-paused-job-pod-1',
        uid: 'pod-paused-1',
        labels: {
          'job-name': 'durable-paused-job',
          'agents.proompteng.ai/run-uid': runUid,
          [ATTEMPT_GENERATION_LABEL]: '1',
        },
        ownerReferences: [{ kind: 'Job', name: 'durable-paused-job', uid: 'job-uid-1' }],
      },
      status: {
        phase: 'Failed',
        reason: 'Evicted',
        conditions: [{ type: 'DisruptionTarget', status: 'True' }],
        containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143 } } }],
      },
    })
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(checkpointStore.inspectRecovery).not.toHaveBeenCalled()

    // 3. Past recovery grace: first fallback hits transient DB error and returns 5s retry without failing the run.
    nowMs += 46_000
    const transientRetry = await reconcileRun(reconciler, kube, structuredClone(run))
    expect(typeof transientRetry).toBe('number')
    expect(checkpointStore.inspectRecovery).toHaveBeenCalledTimes(1)
    expect((run.status as Record<string, unknown>).phase).toBe('Running')

    // 4. Next fallback fences Attempt 2 and commits runtimeRef.recovery -> controller creates suspended Attempt 2 Job.
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(((run.status as Record<string, unknown>).runtimeRef as Record<string, unknown>).recovery).toMatchObject({
      fromAttemptGeneration: 1,
      targetAttemptGeneration: 2,
      checkpointId: 'cp-1',
    })
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(jobs.get('durable-paused-job-a2')?.spec).toMatchObject({ suspend: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 5. Pinned Restate still paused -> dispatch fallback records jobObservedAt, then unsuspends Attempt 2 once.
    await reconcileRun(reconciler, kube, structuredClone(run))
    nowMs += 16_000
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect(jobs.get('durable-paused-job-a2')?.spec).toMatchObject({ suspend: false })
    expect(kube.patch).toHaveBeenCalledTimes(2)

    // 6. Attempt 2 succeeds -> controller commits Succeeded; zero duplicate Jobs or Restate re-sends.
    jobs.get('durable-paused-job-a2')!.status = { succeeded: 1 }
    await reconcileRun(reconciler, kube, structuredClone(run))
    expect((run.status as Record<string, unknown>).phase).toBe('Succeeded')
    expect(
      kube.createManifest.mock.calls.filter(([manifest]) => JSON.parse(String(manifest)).kind === 'Job'),
    ).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 7. JobDeleted and JobMissing converge via recovery fallback when no checkpoint is available.
    for (const scenario of ['JobDeleted', 'JobMissing'] as const) {
      let sRv = 1
      let sRun: Record<string, unknown> = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: {
          name: `paused-${scenario.toLowerCase()}`,
          namespace: 'agents',
          uid:
            scenario === 'JobDeleted' ? '11111111-2222-4333-8444-555555555593' : '11111111-2222-4333-8444-555555555594',
          generation: 1,
          resourceVersion: String(sRv),
          finalizers: ['agents.proompteng.ai/runtime-cleanup'],
        },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job', config: { execution: 'restate' } },
          implementation: { inline: { text: scenario } },
        },
        status: {
          phase: 'Running',
          specHash: '',
          runtimeRef: {
            type: 'job',
            name: `paused-${scenario.toLowerCase()}-job`,
            namespace: 'agents',
            uid: `job-${scenario}`,
            restateInvocationId: `inv_${scenario}`,
            workspaceUid: `pvc-${scenario}`,
            attemptGeneration: 1,
            operationId: defaultDurableOperationId(
              scenario === 'JobDeleted'
                ? '11111111-2222-4333-8444-555555555593'
                : '11111111-2222-4333-8444-555555555594',
            ),
            jobObservedAt: '2026-12-28T23:00:00.000Z',
          },
        },
      }
      ;(sRun.status as Record<string, unknown>).specHash = hashAgentRunImmutableSpec(sRun)
      const deletingJob = {
        metadata: {
          name: `paused-${scenario.toLowerCase()}-job`,
          namespace: 'agents',
          uid: `job-${scenario}`,
          deletionTimestamp: '2026-12-28T23:01:00.000Z',
          ownerReferences: [
            {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              name: (sRun.metadata as Record<string, unknown>).name,
              uid: (sRun.metadata as Record<string, unknown>).uid,
            },
          ],
          labels: {
            'agents.proompteng.ai/agent-run': (sRun.metadata as Record<string, unknown>).name,
            'agents.proompteng.ai/run-uid': (sRun.metadata as Record<string, unknown>).uid,
          },
          annotations: {
            'agents.proompteng.ai/spec-hash': (sRun.status as Record<string, unknown>).specHash,
            'agents.proompteng.ai/workspace-uid': `pvc-${scenario}`,
            'agents.proompteng.ai/restate-invocation': `inv_${scenario}`,
            [DISPATCHED_BY]: `inv_${scenario}`,
          },
        },
        status: {},
      }
      const sClaimName = runWorkspaceClaimName(String((sRun.metadata as Record<string, unknown>).uid))
      const sPvc = {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: sClaimName,
          namespace: 'agents',
          uid: `pvc-${scenario}`,
          labels: {
            'agents.proompteng.ai/agent-run': (sRun.metadata as Record<string, unknown>).name,
            'agents.proompteng.ai/run-uid': (sRun.metadata as Record<string, unknown>).uid,
            'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
          },
          ownerReferences: [
            {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              name: (sRun.metadata as Record<string, unknown>).name,
              uid: (sRun.metadata as Record<string, unknown>).uid,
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
      const sKube = {
        get: vi.fn(async (kind: string, name: string) => {
          if (kind === RESOURCE_MAP.AgentRun && name === (sRun.metadata as Record<string, unknown>).name) {
            return structuredClone(sRun)
          }
          if (kind === 'job') return scenario === 'JobDeleted' ? structuredClone(deletingJob) : null
          if (kind === RESOURCE_MAP.PersistentVolumeClaim && name === sClaimName) return structuredClone(sPvc)
          return null
        }),
        list: vi.fn(async () => ({ items: [] })),
        logs: vi.fn(async () => ''),
        applyStatus: vi.fn(async (resource: Record<string, unknown>) => {
          sRun = { ...sRun, status: structuredClone(resource.status as Record<string, unknown>) }
          sRv += 1
          ;(sRun.metadata as Record<string, unknown>).resourceVersion = String(sRv)
          return structuredClone(sRun)
        }),
      }
      const sReconciler = createAgentRunReconciler(
        createBaseDependencies({
          nowIso,
          buildConditions: (resource) => readConditions(resource),
          setStatus: async (_k, resource, nextStatus) => {
            await sKube.applyStatus({
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              metadata: {
                name: (resource.metadata as Record<string, unknown>).name,
                namespace: (resource.metadata as Record<string, unknown>).namespace,
                resourceVersion: (resource.metadata as Record<string, unknown>).resourceVersion,
              },
              status: nextStatus,
            })
          },
          durableRecoveryFallbackMs: 45_000,
          reconcileDurableExecution: async (client, agentRun, runtimeRef) =>
            reconcileExecution(
              client as never,
              ['agents'],
              {
                namespace: 'agents',
                name: String((agentRun.metadata as Record<string, unknown>).name),
                uid: String((agentRun.metadata as Record<string, unknown>).uid),
              },
              String(runtimeRef.restateInvocationId),
              {
                checkpointStore: { inspectRecovery: async () => ({ kind: 'none' }), fenceAttempt: vi.fn() },
                nowIso,
              },
            ),
        }),
      )
      await reconcileRun(sReconciler, sKube, structuredClone(sRun))
      expect(readConditions(sRun)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'RecoveryPending', status: 'True', reason: scenario }),
        ]),
      )
      nowMs += 46_000
      await reconcileRun(sReconciler, sKube, structuredClone(sRun))
      if (scenario === 'JobMissing') {
        expect((sRun.status as Record<string, unknown>).phase).toBe(DURABLE_NEEDS_RECONCILIATION_PHASE)
        expect((sRun.status as Record<string, unknown>).reason).toBe('NoCommittedCheckpoint')
      } else {
        // JobDeleted still has deletionTimestamp on the Job, so stop proof honestly stays pending (JobStillDeleting).
        expect((sRun.status as Record<string, unknown>).phase).toBe('Running')
      }
    }
  })
})
