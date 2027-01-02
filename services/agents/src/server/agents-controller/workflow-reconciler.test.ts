import { describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP } from '../kube-types'

import { createWorkflowReconciler } from './workflow-reconciler'

const makeDependencies = (overrides: Partial<Parameters<typeof createWorkflowReconciler>[0]> = {}) => ({
  resolveRunnerServiceAccount: vi.fn(() => 'codex-linear-runner'),
  resolveJobImage: vi.fn(() => 'registry.example/runner:latest'),
  validateImplementationContract: vi.fn(() => ({ ok: true as const, requiredKeys: [] })),
  buildContractStatus: vi.fn(() => undefined),
  buildConditions: vi.fn(() => []),
  setStatus: vi.fn(async () => undefined),
  nowIso: () => '2026-07-20T00:00:00.000Z',
  submitJobRun: vi.fn(async () => ({ type: 'workflow' as const, name: 'run-step', namespace: 'agents' })),
  applyJobTtlAfterStatus: vi.fn(async () => undefined),
  normalizeLabelValue: (value: string) => value,
  verifyJobConfigMaps: vi.fn(async () => ({ ok: true as const, names: [] })),
  isJobComplete: vi.fn(() => false),
  isJobFailed: vi.fn(() => false),
  ...overrides,
})

const agent = {
  metadata: { name: 'codex-linear-agent' },
  spec: {
    providerRef: { name: 'codex-linear' },
    defaults: { systemPrompt: 'fixture system prompt' },
    security: {
      allowedSecrets: ['codex-auth'],
      allowedServiceAccounts: ['codex-linear-runner'],
      allowedImplementationSourceProviders: ['linear'],
    },
  },
}

const provider = {
  metadata: { name: 'codex-linear' },
  spec: { workload: { serviceAccountName: 'codex-linear-runner' } },
}

const agentRun = (sourceProvider: string) => ({
  metadata: { name: 'linear-run', namespace: 'agents' },
  spec: {
    agentRef: { name: 'codex-linear-agent' },
    implementation: {
      inline: {
        text: 'Implement the issue.',
        source: { provider: sourceProvider, externalId: 'PROOMPT-123' },
      },
    },
    runtime: { type: 'workflow', config: {} },
    secrets: ['codex-auth'],
  },
})

const kube = {
  get: vi.fn(async (resource: string) => {
    if (resource === RESOURCE_MAP.Agent) return agent
    if (resource === RESOURCE_MAP.AgentProvider) return provider
    return null
  }),
}

describe('workflow source and workload identity policy', () => {
  it('resolves the provider service account when validating a workflow', async () => {
    const dependencies = makeDependencies()
    const reconciler = createWorkflowReconciler(dependencies)

    const result = await reconciler.loadWorkflowDependencies(kube as never, agentRun('linear'), 'agents', [], {})

    expect(result.ok).toBe(true)
    expect(dependencies.resolveRunnerServiceAccount).toHaveBeenCalledWith({}, provider)
  })

  it('rejects a workflow implementation outside the Agent source allowlist', async () => {
    const dependencies = makeDependencies()
    const reconciler = createWorkflowReconciler(dependencies)

    const result = await reconciler.loadWorkflowDependencies(kube as never, agentRun('github'), 'agents', [], {})

    expect(result).toEqual({
      ok: false,
      reason: 'ImplementationSourceProviderNotAllowed',
      message: 'implementation source provider github is not allowlisted',
    })
  })

  it('classifies a workflow step Job with FailureTarget=True, Suspended=True, and terminated worker as failed', async () => {
    const setStatus = vi.fn(async () => undefined)
    const applyJobTtlAfterStatus = vi.fn(async () => undefined)
    const dependencies = makeDependencies({ setStatus, applyJobTtlAfterStatus })
    const reconciler = createWorkflowReconciler(dependencies)
    const stepJob = {
      metadata: { name: 'wf-ft-step-1', namespace: 'agents', uid: 'wf-job-uid-1' },
      spec: { suspend: true },
      status: {
        active: 0,
        terminating: 0,
        failed: 0,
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
    const stepPod = {
      metadata: {
        name: 'wf-ft-step-1-pod',
        uid: 'wf-pod-uid-1',
        labels: { 'job-name': 'wf-ft-step-1' },
        ownerReferences: [{ kind: 'Job', name: 'wf-ft-step-1', uid: 'wf-job-uid-1' }],
      },
      status: {
        phase: 'Failed',
        containerStatuses: [{ name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
      },
    }
    const wfRun = {
      metadata: { name: 'wf-ft', namespace: 'agents', generation: 1 },
      spec: {
        agentRef: { name: 'codex-linear-agent' },
        implementation: {
          inline: {
            text: 'Run step.',
            source: { provider: 'linear', externalId: 'PROOMPT-456' },
          },
        },
        runtime: { type: 'workflow', config: {} },
        secrets: ['codex-auth'],
        workflow: { steps: [{ name: 'step-1', timeoutSeconds: 600, maxAttempts: 1 }] },
      },
      status: {
        phase: 'Running',
        workflow: {
          steps: [
            {
              name: 'step-1',
              phase: 'Running',
              attempt: 1,
              startedAt: '2026-07-19T23:59:00.000Z',
              jobRef: { name: 'wf-ft-step-1', namespace: 'agents' },
            },
          ],
        },
      },
    }
    const wfKube = {
      get: vi.fn(async (resource: string) => {
        if (resource === RESOURCE_MAP.Agent) return agent
        if (resource === RESOURCE_MAP.AgentProvider) return provider
        if (resource === 'job') return stepJob
        return null
      }),
      list: vi.fn(async (resource: string) => (resource === 'pods' ? { items: [stepPod] } : { items: [] })),
      logs: vi.fn(async () => ''),
    }

    await reconciler.reconcileWorkflowRun(wfKube as never, wfRun, 'agents', [])

    expect(setStatus).toHaveBeenCalledWith(
      wfKube,
      wfRun,
      expect.objectContaining({
        phase: 'Failed',
        workflow: expect.objectContaining({
          steps: [expect.objectContaining({ name: 'step-1', phase: 'Failed' })],
        }),
      }),
      expect.anything(),
    )
    expect(applyJobTtlAfterStatus).toHaveBeenCalledTimes(1)
  })
})
