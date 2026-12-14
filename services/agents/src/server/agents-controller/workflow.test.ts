import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  normalizeWorkflowStatus,
  parseWorkflowSteps,
  setWorkflowPhase,
  setWorkflowStepPhase,
  shouldRetryStep,
  validateParameters,
  validateWorkflowSteps,
  type WorkflowStatus,
  type WorkflowStepSpec,
} from '~/server/agents-controller/workflow'
import { createWorkflowReconciler } from '~/server/agents-controller/workflow-reconciler'

afterEach(() => {
  vi.useRealTimers()
})

describe('agents controller workflow module', () => {
  it('preserves read-only memory from a step reference or its parent investigation', async () => {
    const { resolveWorkflowStepImplementation } = createWorkflowReconciler({} as never)
    const runner = {
      spec: { workflow: { steps: [{ name: 'evidence', implementationSpecRef: { name: 'evidence' } }] } },
    }
    const [step] = parseWorkflowSteps(runner)
    const text = 'Inspect cluster evidence'
    const readOnly = {
      metadata: { annotations: { 'agents.proompteng.ai/memory-access': 'read-only' } },
      spec: { text },
    }
    const get = vi.fn().mockResolvedValueOnce(readOnly).mockResolvedValueOnce({ spec: { text } })
    const kube = { get } as never
    await expect(resolveWorkflowStepImplementation(kube, runner, 'agents', step!, { text: 'Parent' })).resolves.toEqual(
      { text, memoryReadOnly: true },
    )
    await expect(
      resolveWorkflowStepImplementation(kube, runner, 'agents', step!, { text: 'Parent', memoryReadOnly: true }),
    ).resolves.toEqual({ text, memoryReadOnly: true })
  })

  it('parses workflow steps with normalized numeric fields and string parameters', () => {
    const parsed = parseWorkflowSteps({
      spec: {
        workflow: {
          steps: [
            {
              name: 'build',
              implementationSpecRef: { name: 'impl-build' },
              implementation: { inline: { text: 'do work' } },
              workload: { image: 'ghcr.io/acme/build:1' },
              parameters: {
                keep: 'yes',
                drop: 1,
              },
              retries: -2.7,
              retryBackoffSeconds: 4.9,
              timeoutSeconds: '11',
            },
            {
              implementationSpecRef: { name: 'missing-name' },
            },
          ],
        },
      },
    })

    expect(parsed).toEqual([
      {
        name: 'build',
        implementationSpecRefName: 'impl-build',
        implementationInline: { text: 'do work' },
        parameters: { keep: 'yes' },
        workload: { image: 'ghcr.io/acme/build:1' },
        retries: 0,
        retryBackoffSeconds: 4,
        timeoutSeconds: 11,
        loop: null,
      },
      {
        name: '',
        implementationSpecRefName: 'missing-name',
        implementationInline: null,
        parameters: {},
        workload: null,
        retries: 0,
        retryBackoffSeconds: 0,
        timeoutSeconds: 0,
        loop: null,
      },
    ])

    expect(validateWorkflowSteps(parsed)).toEqual({
      ok: false,
      reason: 'WorkflowStepMissingName',
      message: 'workflow steps must include a name',
    })
  })

  it('validates run parameters bounds and types', () => {
    const tooManyEntries = Object.fromEntries(Array.from({ length: 101 }, (_value, index) => [`k${index}`, 'v']))
    expect(validateParameters(tooManyEntries)).toEqual({
      ok: false,
      reason: 'ParametersTooLarge',
      message: 'spec.parameters exceeds 100 entries',
    })

    expect(validateParameters({ a: 1 })).toEqual({
      ok: false,
      reason: 'ParameterNotString',
      message: 'spec.parameters.a must be a string',
    })

    expect(validateParameters({ a: 'x'.repeat(2049) })).toEqual({
      ok: false,
      reason: 'ParameterValueTooLarge',
      message: 'spec.parameters.a exceeds 2048 bytes',
    })

    expect(validateParameters({ a: 'ok' })).toEqual({ ok: true })
  })

  it('validates workflow step list and duplicate names', () => {
    expect(validateWorkflowSteps([])).toEqual({
      ok: false,
      reason: 'MissingWorkflowSteps',
      message: 'spec.workflow.steps must include at least one step for workflow runtime',
    })

    const duplicate: WorkflowStepSpec[] = [
      {
        name: 'build',
        implementationSpecRefName: null,
        implementationInline: null,
        parameters: {},
        workload: null,
        retries: 0,
        retryBackoffSeconds: 0,
        timeoutSeconds: 0,
        loop: null,
      },
      {
        name: 'build',
        implementationSpecRefName: null,
        implementationInline: null,
        parameters: {},
        workload: null,
        retries: 0,
        retryBackoffSeconds: 0,
        timeoutSeconds: 0,
        loop: null,
      },
    ]

    expect(validateWorkflowSteps(duplicate)).toEqual({
      ok: false,
      reason: 'WorkflowStepDuplicate',
      message: 'workflow step name build is duplicated',
    })
  })

  it('validates loop condition source policies', () => {
    const previousLoopsEnabled = process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED
    process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED = 'true'
    try {
      const steps = parseWorkflowSteps({
        spec: {
          workflow: {
            steps: [
              {
                name: 'loop-step',
                loop: {
                  maxIterations: 2,
                  condition: {
                    type: 'cel',
                    expression: 'iteration.last.control.continue == true',
                    source: {
                      type: 'file',
                      path: '/workspace/.agentrun/loop-control.json',
                      onMissing: 'faill',
                      onInvalid: 'stop',
                    },
                  },
                },
              },
            ],
          },
        },
      })

      expect(validateWorkflowSteps(steps)).toEqual({
        ok: false,
        reason: 'WorkflowLoopConditionOnMissingInvalid',
        message: 'workflow step loop-step: loop.condition.source.onMissing must be stop or fail',
      })
    } finally {
      if (previousLoopsEnabled === undefined) {
        delete process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED
      } else {
        process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED = previousLoopsEnabled
      }
    }
  })

  it('propagates parameter validation failures with step context', () => {
    const steps: WorkflowStepSpec[] = [
      {
        name: 'build',
        implementationSpecRefName: null,
        implementationInline: null,
        parameters: {
          foo: 'ok',
          bar: 'x'.repeat(2049),
        },
        workload: null,
        retries: 0,
        retryBackoffSeconds: 0,
        timeoutSeconds: 0,
        loop: null,
      },
    ]

    expect(validateWorkflowSteps(steps)).toEqual({
      ok: false,
      reason: 'ParameterValueTooLarge',
      message: 'workflow step build: spec.parameters.bar exceeds 2048 bytes',
    })
  })

  it('validates loop state volume requirements for persistence', () => {
    const previousLoopsEnabled = process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED
    process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED = 'true'
    try {
      const validSteps: WorkflowStepSpec[] = [
        {
          name: 'build',
          implementationSpecRefName: null,
          implementationInline: null,
          parameters: {},
          workload: null,
          retries: 0,
          retryBackoffSeconds: 0,
          timeoutSeconds: 0,
          loop: {
            maxIterations: 2,
            condition: null,
            state: { required: true, volumeNames: ['workspace'] },
          },
        },
      ]
      expect(
        validateWorkflowSteps(validSteps, {
          baseWorkload: {
            volumes: [{ type: 'pvc', name: 'workspace', claimName: 'workspace-pvc', mountPath: '/workspace' }],
          },
        }),
      ).toEqual({ ok: true })

      const missingVolume: WorkflowStepSpec[] = [
        {
          ...validSteps[0],
          loop: {
            maxIterations: 2,
            condition: null,
            state: { required: true, volumeNames: ['missing'] },
          },
        },
      ]
      expect(
        validateWorkflowSteps(missingVolume, {
          baseWorkload: {
            volumes: [{ type: 'pvc', name: 'workspace', claimName: 'workspace-pvc', mountPath: '/workspace' }],
          },
        }),
      ).toEqual({
        ok: false,
        reason: 'WorkflowLoopStateVolumeMissing',
        message: 'workflow step build: loop.state.volumeNames references missing volume missing',
      })

      const nonPersistentVolume: WorkflowStepSpec[] = [
        {
          ...validSteps[0],
          loop: {
            maxIterations: 2,
            condition: null,
            state: { required: true, volumeNames: ['workspace'] },
          },
        },
      ]
      expect(
        validateWorkflowSteps(nonPersistentVolume, {
          baseWorkload: {
            volumes: [{ type: 'emptyDir', name: 'workspace', mountPath: '/workspace' }],
          },
        }),
      ).toEqual({
        ok: false,
        reason: 'WorkflowLoopStateVolumeNotPersistent',
        message: 'workflow step build: loop.state.required requires at least one pvc volume with claimName',
      })
    } finally {
      if (previousLoopsEnabled === undefined) {
        delete process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED
      } else {
        process.env.AGENTS_CONTROLLER_WORKFLOW_LOOPS_ENABLED = previousLoopsEnabled
      }
    }
  })

  it('normalizes workflow status from existing values and defaults', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'))

    const steps: WorkflowStepSpec[] = [
      {
        name: 'build',
        implementationSpecRefName: null,
        implementationInline: null,
        parameters: {},
        workload: null,
        retries: 0,
        retryBackoffSeconds: 0,
        timeoutSeconds: 0,
        loop: null,
      },
      {
        name: 'test',
        implementationSpecRefName: null,
        implementationInline: null,
        parameters: {},
        workload: null,
        retries: 0,
        retryBackoffSeconds: 0,
        timeoutSeconds: 0,
        loop: null,
      },
    ]

    const normalized = normalizeWorkflowStatus(
      {
        phase: 'Running',
        lastTransitionTime: '2025-12-01T00:00:00.000Z',
        steps: [
          {
            name: 'build',
            phase: 'Succeeded',
            attempt: 2,
            startedAt: '2025-12-01T00:00:00.000Z',
            finishedAt: '2025-12-01T00:10:00.000Z',
            lastTransitionTime: '2025-12-01T00:10:00.000Z',
            message: 'done',
            jobRef: { type: 'Job', name: 'build-job' },
            jobObservedAt: '2025-12-01T00:10:00.000Z',
            nextRetryAt: '2025-12-01T00:11:00.000Z',
          },
        ],
      },
      steps,
    )

    expect(normalized.phase).toBe('Running')
    expect(normalized.lastTransitionTime).toBe('2025-12-01T00:00:00.000Z')
    expect(normalized.steps).toEqual([
      {
        name: 'build',
        phase: 'Succeeded',
        attempt: 2,
        startedAt: '2025-12-01T00:00:00.000Z',
        finishedAt: '2025-12-01T00:10:00.000Z',
        lastTransitionTime: '2025-12-01T00:10:00.000Z',
        message: 'done',
        jobRef: { type: 'Job', name: 'build-job' },
        jobObservedAt: '2025-12-01T00:10:00.000Z',
        nextRetryAt: '2025-12-01T00:11:00.000Z',
      },
      {
        name: 'test',
        phase: 'Pending',
        attempt: 0,
        startedAt: undefined,
        finishedAt: undefined,
        lastTransitionTime: '2026-01-02T03:04:05.000Z',
        message: undefined,
        jobRef: undefined,
        jobObservedAt: undefined,
        nextRetryAt: undefined,
      },
    ])
  })

  it('updates workflow and step phase transition times only when phase changes', () => {
    vi.useFakeTimers()

    const workflow: WorkflowStatus = {
      phase: 'Pending',
      lastTransitionTime: '2025-01-01T00:00:00.000Z',
      steps: [],
    }

    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'))
    setWorkflowPhase(workflow, 'Running')
    expect(workflow.phase).toBe('Running')
    expect(workflow.lastTransitionTime).toBe('2026-01-02T03:04:05.000Z')

    vi.setSystemTime(new Date('2026-01-03T03:04:05.000Z'))
    setWorkflowPhase(workflow, 'Running')
    expect(workflow.lastTransitionTime).toBe('2026-01-02T03:04:05.000Z')

    const step = {
      name: 'build',
      phase: 'Pending',
      attempt: 0,
      lastTransitionTime: '2025-01-01T00:00:00.000Z',
      message: undefined,
    }

    vi.setSystemTime(new Date('2026-01-04T03:04:05.000Z'))
    setWorkflowStepPhase(step, 'Running', 'started')
    expect(step.phase).toBe('Running')
    expect(step.lastTransitionTime).toBe('2026-01-04T03:04:05.000Z')
    expect(step.message).toBe('started')

    vi.setSystemTime(new Date('2026-01-05T03:04:05.000Z'))
    setWorkflowStepPhase(step, 'Running')
    expect(step.lastTransitionTime).toBe('2026-01-04T03:04:05.000Z')
  })

  it('evaluates retry readiness from nextRetryAt', () => {
    const now = Date.parse('2026-01-02T00:00:00.000Z')

    expect(shouldRetryStep({ name: 'a', phase: 'Retrying', attempt: 1, lastTransitionTime: 'x' }, now)).toBe(true)
    expect(
      shouldRetryStep(
        {
          name: 'a',
          phase: 'Retrying',
          attempt: 1,
          lastTransitionTime: 'x',
          nextRetryAt: 'not-a-date',
        },
        now,
      ),
    ).toBe(true)
    expect(
      shouldRetryStep(
        {
          name: 'a',
          phase: 'Retrying',
          attempt: 1,
          lastTransitionTime: 'x',
          nextRetryAt: '2026-01-02T01:00:00.000Z',
        },
        now,
      ),
    ).toBe(false)
    expect(
      shouldRetryStep(
        {
          name: 'a',
          phase: 'Retrying',
          attempt: 1,
          lastTransitionTime: 'x',
          nextRetryAt: '2026-01-01T23:00:00.000Z',
        },
        now,
      ),
    ).toBe(true)
  })
})
