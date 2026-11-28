import { expect, it, vi } from 'vitest'

import { createRunnerTelemetry } from '../runner/telemetry'
import { loadSteeringRun } from './store'
import { inspectRun } from './supervision'

it('shows a bounded, UID-scoped view of live stalls, quota, tool errors, reasoning, and diff', async () => {
  const lines: string[] = []
  const telemetry = createRunnerTelemetry({
    model: 'gpt-6.2-sol',
    effort: 'high',
    now: () => new Date('2026-11-28T00:00:00Z'),
    write: (line) => lines.push(line),
    readDiff: async () => ({
      at: '2026-11-28T00:00:00Z',
      files: [{ path: 'tracked.ts', change: 'M' }],
      truncated: false,
    }),
  })
  for (const [server, status] of [
    ['colab', 'failed'],
    ['auto_ontology', 'completed'],
  ]) {
    const item = { id: server, type: 'mcpToolCall', server, tool: 'search', arguments: { token: 'never-emit' } }
    telemetry.observe({ method: 'item/started', params: { item } })
    telemetry.observe({ method: 'item/completed', params: { item: { ...item, status } } })
  }
  telemetry.observe({ method: 'item/reasoning/summaryTextDelta', params: { delta: 'Looking at changes\n' } })
  telemetry.observe({
    method: 'item/started',
    params: { item: { id: 'running', type: 'commandExecution', command: 'echo private argument' } },
  })
  telemetry.observe({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_000 }, secondary: null },
    },
  })
  await telemetry.refreshDiff()
  await telemetry.flush()
  const raw = {
    metadata: { name: 'run', namespace: 'agents', uid: 'run-uid' },
    status: {
      phase: 'Running',
      runtimeRef: { type: 'workflow', uid: 'job-uid' },
      runner: { finishedAt: '2026-11-27T23:30:00Z' },
    },
  }
  const run = await loadSteeringRun({ name: 'run', namespace: 'agents' }, async () => raw)
  const log = vi.fn(async () => lines.join(''))
  const list = vi.fn(async () => [
    {
      metadata: { name: 'old-pod', ownerReferences: [{ kind: 'Job', uid: 'old-job-uid' }] },
      status: { phase: 'Running' },
    },
    { metadata: { name: 'pod', ownerReferences: [{ kind: 'Job', uid: 'job-uid' }] }, status: { phase: 'Running' } },
  ])
  const snapshot = await inspectRun(run, { list, logs: log }, Date.parse('2026-11-28T00:05:01Z'))
  expect(list).toHaveBeenCalledWith('agents', 'agents.proompteng.ai/run-uid=run-uid')
  expect(log).toHaveBeenCalledWith('agents', 'pod', 200, 262144)
  expect(snapshot).toMatchObject({
    elapsedMs: 301_000,
    telemetrySource: 'pod',
    model: 'gpt-6.2-sol',
    effort: 'high',
    errors: 1,
    activeTools: [{ ageMs: 301_000, stalled: true, title: 'commandExecution' }],
    quota: { primary: { usedPercent: 12 } },
    mcpTools: [
      { server: 'colab', calls: 1, errors: 1 },
      { server: 'auto_ontology', calls: 1, errors: 0 },
    ],
    diff: { files: [{ path: 'tracked.ts', change: 'M' }] },
  })
  expect(snapshot.recentEvents).toHaveLength(5)
  expect(snapshot.recentEvents.some(({ text }) => text === 'Looking at changes')).toBe(true)
  expect(JSON.stringify(snapshot)).not.toContain('never-emit')
  expect(JSON.stringify(snapshot)).not.toContain('private argument')

  await telemetry.finish()
  const terminal = await loadSteeringRun(run.identity, async () => ({
    ...raw,
    status: { phase: 'Succeeded', finishedAt: '2026-11-28T00:03:00Z', runner: { telemetry: telemetry.snapshot() } },
  }))
  const completed = await inspectRun(terminal, { list, logs: log }, Date.parse('2026-11-28T00:06:00Z'))
  expect(completed).toMatchObject({
    phase: 'Succeeded',
    elapsedMs: 180_000,
    telemetrySource: 'status',
    activeTools: [],
  })
  expect(list).toHaveBeenCalledTimes(1)
})
