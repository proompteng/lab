import { describe, expect, it, vi } from 'vitest'

import { extractJobFailureDetail, isJobTerminallyFailed, isJobTerminallyFailedWithPods } from './job-status'

const makeJob = (
  overrides: {
    name?: string
    uid?: string
    active?: number
    terminating?: number
    succeeded?: number
    failed?: number
    uncountedTerminatedPods?: { succeeded?: string[]; failed?: string[] }
    conditions?: Array<{ type: string; status: string; reason?: string; message?: string }>
  } = {},
): Record<string, unknown> => ({
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {
    name: overrides.name ?? 'allocedge-job',
    namespace: 'agents',
    uid: overrides.uid ?? 'job-uid-1',
  },
  spec: { suspend: true },
  status: {
    active: overrides.active ?? 0,
    terminating: overrides.terminating ?? 0,
    ...(overrides.succeeded !== undefined ? { succeeded: overrides.succeeded } : {}),
    ...(overrides.failed !== undefined ? { failed: overrides.failed } : {}),
    ...(overrides.uncountedTerminatedPods ? { uncountedTerminatedPods: overrides.uncountedTerminatedPods } : {}),
    conditions: overrides.conditions ?? [],
  },
})

const makePod = (
  overrides: {
    name?: string
    uid?: string
    jobName?: string
    jobUid?: string
    phase?: string
    deletionTimestamp?: string
    conditions?: Array<{ type: string; status: string; reason?: string }>
    containerStatuses?: Array<Record<string, unknown>>
  } = {},
): Record<string, unknown> => ({
  metadata: {
    name: overrides.name ?? 'allocedge-job-xztw2',
    uid: overrides.uid ?? 'pod-uid-1',
    namespace: 'agents',
    ...(overrides.deletionTimestamp ? { deletionTimestamp: overrides.deletionTimestamp } : {}),
    labels: {
      'job-name': overrides.jobName ?? 'allocedge-job',
      'batch.kubernetes.io/job-name': overrides.jobName ?? 'allocedge-job',
    },
    ownerReferences: [
      { kind: 'Job', name: overrides.jobName ?? 'allocedge-job', uid: overrides.jobUid ?? 'job-uid-1' },
    ],
  },
  status: {
    phase: overrides.phase ?? 'Failed',
    ...(overrides.conditions ? { conditions: overrides.conditions } : {}),
    containerStatuses: overrides.containerStatuses ?? [
      { name: 'agent-runner', state: { terminated: { exitCode: 143, reason: 'Error' } } },
    ],
  },
})

describe('job-status FailureTarget classification', () => {
  it('prefers Failed=True over FailureTarget=True and falls back to FailureTarget=True detail', () => {
    const both = makeJob({
      conditions: [
        { type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy', message: 'matched exit 143' },
        { type: 'Failed', status: 'True', reason: 'DeadlineExceeded', message: 'deadline reached' },
      ],
    })
    expect(extractJobFailureDetail(both, { reason: 'JobFailed', message: 'fallback' })).toEqual({
      reason: 'DeadlineExceeded',
      message: 'deadline reached',
    })

    const failureTargetOnly = makeJob({
      conditions: [
        { type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy', message: 'Pod failed rule 1 (exit 143)' },
        { type: 'Suspended', status: 'True', reason: 'JobSuspended' },
      ],
    })
    expect(extractJobFailureDetail(failureTargetOnly, { reason: 'JobFailed', message: 'fallback' })).toEqual({
      reason: 'PodFailurePolicy',
      message: 'Pod failed rule 1 (exit 143)',
    })

    const suspendedOnly = makeJob({
      conditions: [{ type: 'Suspended', status: 'True', reason: 'JobSuspended' }],
    })
    expect(extractJobFailureDetail(suspendedOnly, { reason: 'JobFailed', message: 'fallback' })).toEqual({
      reason: 'JobFailed',
      message: 'fallback',
    })
  })

  it('classifies FailureTarget=True + Suspended=True with zero active/terminating and stopped Failed pod as terminally failed', async () => {
    const job = makeJob({
      conditions: [
        { type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy', message: 'Pod matched FailJob' },
        { type: 'Suspended', status: 'True', reason: 'JobSuspended' },
      ],
    })
    const pod = makePod({ phase: 'Failed' })
    const list = vi.fn(async () => ({ items: [pod] }))

    expect(isJobTerminallyFailedWithPods(job, [pod])).toBe(true)
    expect(await isJobTerminallyFailed({ list }, 'agents', job)).toBe(true)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('uses a suspended policy failure after Pod GC only with complete, empty observations', async () => {
    const job = makeJob({
      conditions: [
        { type: 'Suspended', status: 'True', reason: 'JobSuspended' },
        {
          type: 'FailureTarget',
          status: 'True',
          reason: 'PodFailurePolicy',
          message: 'agent-runner failed with exit code 143 matching FailJob rule at index 1',
        },
      ],
      uncountedTerminatedPods: {},
    })
    const empty = vi.fn(async () => ({ items: [] }))
    expect(await isJobTerminallyFailed({ list: empty }, 'agents', job)).toBe(true)
    expect(await isJobTerminallyFailed(undefined, 'agents', job)).toBe(false)
    expect(isJobTerminallyFailedWithPods({ ...job, spec: { suspend: false } }, [])).toBe(false)
    for (const counters of [
      { ready: 1 },
      { active: 1 },
      { terminating: 1 },
      { uncountedTerminatedPods: { failed: ['unseen'] } },
    ]) {
      expect(isJobTerminallyFailedWithPods({ ...job, status: { ...(job.status as object), ...counters } }, [])).toBe(
        false,
      )
    }
    const partial = vi.fn(async () => ({ items: [], metadata: { continue: 'more' } }))
    await expect(isJobTerminallyFailed({ list: partial }, 'agents', job)).rejects.toThrow('Incomplete pod listing')
    const split = vi
      .fn()
      .mockResolvedValueOnce({ items: [makePod({ phase: 'Failed', uid: 'gone' })] })
      .mockResolvedValueOnce({ items: [makePod({ phase: 'Running', uid: 'live' })] })
    expect(await isJobTerminallyFailed({ list: split }, 'agents', job)).toBe(false)
  })

  it('never treats suspension alone or Complete Jobs as terminally failed', async () => {
    const suspendedOnly = makeJob({
      conditions: [{ type: 'Suspended', status: 'True', reason: 'JobSuspended' }],
    })
    const completeWithFailureTarget = makeJob({
      succeeded: 1,
      conditions: [
        { type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' },
        { type: 'Complete', status: 'True' },
      ],
    })
    const list = vi.fn(async () => ({ items: [makePod({ phase: 'Failed' })] }))

    expect(await isJobTerminallyFailed({ list }, 'agents', suspendedOnly)).toBe(false)
    expect(await isJobTerminallyFailed({ list }, 'agents', completeWithFailureTarget)).toBe(false)
    expect(list).not.toHaveBeenCalled()
  })

  it('never races active, terminating, unobserved, running, unknown, or deleting-sandbox pods', async () => {
    const failureTarget = makeJob({
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
    })
    const activeJob = makeJob({
      active: 1,
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
    })
    const terminatingJob = makeJob({
      terminating: 1,
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
    })
    const listFailed = vi.fn(async () => ({ items: [makePod({ phase: 'Failed' })] }))
    const listEmpty = vi.fn(async () => ({ items: [] }))

    expect(await isJobTerminallyFailed({ list: listFailed }, 'agents', activeJob)).toBe(false)
    expect(await isJobTerminallyFailed({ list: listFailed }, 'agents', terminatingJob)).toBe(false)
    expect(await isJobTerminallyFailed(undefined, 'agents', failureTarget)).toBe(false)
    expect(await isJobTerminallyFailed({ list: listEmpty }, 'agents', failureTarget)).toBe(false)
    expect(listFailed).not.toHaveBeenCalled()

    expect(isJobTerminallyFailedWithPods(failureTarget, [makePod({ phase: 'Pending', containerStatuses: [] })])).toBe(
      false,
    )
    expect(
      isJobTerminallyFailedWithPods(failureTarget, [
        makePod({ phase: 'Running', containerStatuses: [{ name: 'agent-runner', state: { running: {} } }] }),
      ]),
    ).toBe(false)
    expect(isJobTerminallyFailedWithPods(failureTarget, [makePod({ phase: 'Unknown' })])).toBe(false)
    expect(
      isJobTerminallyFailedWithPods(failureTarget, [
        makePod({
          phase: 'Failed',
          containerStatuses: [{ name: 'agent-runner', state: { terminated: { reason: 'ContainerStatusUnknown' } } }],
        }),
      ]),
    ).toBe(false)
    expect(
      isJobTerminallyFailedWithPods(failureTarget, [
        makePod({
          phase: 'Failed',
          deletionTimestamp: '2026-12-28T23:44:45Z',
          conditions: [{ type: 'PodReadyToStartContainers', status: 'True' }],
        }),
      ]),
    ).toBe(false)

    // Deleting Failed pod whose sandbox has already torn down is proven stopped.
    expect(
      isJobTerminallyFailedWithPods(failureTarget, [
        makePod({
          phase: 'Failed',
          deletionTimestamp: '2026-12-28T23:44:45Z',
          conditions: [{ type: 'PodReadyToStartContainers', status: 'False' }],
        }),
      ]),
    ).toBe(true)
  })

  it('checks uncountedTerminatedPods for succeeded or unobserved failed pod UIDs', () => {
    const withUncountedSucceeded = makeJob({
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
      uncountedTerminatedPods: { succeeded: ['pod-uid-ok'] },
    })
    expect(
      isJobTerminallyFailedWithPods(withUncountedSucceeded, [makePod({ uid: 'pod-uid-1', phase: 'Failed' })]),
    ).toBe(false)

    const withUnobservedFailed = makeJob({
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
      uncountedTerminatedPods: { failed: ['pod-uid-missing'] },
    })
    expect(isJobTerminallyFailedWithPods(withUnobservedFailed, [makePod({ uid: 'pod-uid-1', phase: 'Failed' })])).toBe(
      false,
    )

    const withObservedFailed = makeJob({
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
      uncountedTerminatedPods: { failed: ['pod-uid-1'] },
    })
    expect(isJobTerminallyFailedWithPods(withObservedFailed, [makePod({ uid: 'pod-uid-1', phase: 'Failed' })])).toBe(
      true,
    )

    // Only Succeeded pods without any Failed pod should not classify as failed.
    const onlySucceededPod = makeJob({
      conditions: [{ type: 'FailureTarget', status: 'True', reason: 'PodFailurePolicy' }],
    })
    expect(isJobTerminallyFailedWithPods(onlySucceededPod, [makePod({ uid: 'pod-uid-1', phase: 'Succeeded' })])).toBe(
      false,
    )
  })
})
