import { expect, it, vi } from 'vitest'

import { runSupervisionSchema } from '../runner-telemetry'
import { createRunnerTelemetry } from '../runner/telemetry'
import { loadSteeringRun } from './store'
import { inspectRun } from './supervision'

it('shows a bounded, UID-scoped view of live stalls, quota, tool errors, reasoning, and diff', async () => {
  const lines: string[] = []
  const telemetry = createRunnerTelemetry({
    model: 'gpt-6.3-astra',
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
    model: 'gpt-6.3-astra',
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
  expect(runSupervisionSchema.parse(snapshot).trajectory).toMatchObject({
    stuckReason: null,
    consecutiveToolErrors: 0,
    toolStats: [
      { tool: 'colab/search', calls: 1, errors: 1, lastErrorCode: 'TOOL_ERROR' },
      { tool: 'auto_ontology/search', calls: 1, errors: 0, lastErrorCode: null },
    ],
  })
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
    trajectory: snapshot.trajectory,
  })
  expect(list).toHaveBeenCalledTimes(1)
})

it('inspects anypi mixed plain-text + JSONL telemetry, paused state, diff, and plain-text-only fallback', async () => {
  const raw = {
    metadata: { name: 'anypi-run', namespace: 'agents', uid: 'anypi-uid' },
    status: {
      phase: 'Running',
      startedAt: '2026-11-28T00:00:00Z',
      runtimeRef: { type: 'job', uid: 'anypi-job-uid' },
    },
  }
  const run = await loadSteeringRun({ name: 'anypi-run', namespace: 'agents' }, async () => raw)
  const list = vi.fn(async () => [
    {
      metadata: { name: 'anypi-pod', ownerReferences: [{ kind: 'Job', uid: 'anypi-job-uid' }] },
      status: { phase: 'Running' },
    },
  ])

  const anypiLogs = [
    '2026-11-28T00:00:01.000Z INFO starting Anypi for anypi-run',
    JSON.stringify({
      ts: '2026-11-28T00:00:10.000Z',
      event: {
        type: 'heartbeat',
        telemetry: {
          version: 1,
          state: 'running',
          startedAt: '2026-11-28T00:00:00.000Z',
          heartbeatAt: '2026-11-28T00:00:10.000Z',
          lastActivityAt: '2026-11-28T00:00:09.000Z',
          podName: 'anypi-pod',
          model: 'qwen38-flamingo',
          effort: 'medium',
          threadId: 'session-1',
          turnId: 'turn-1',
          activeTools: [],
          activeToolCount: 0,
          usage: {
            inputTokens: 1200,
            cachedInputTokens: 200,
            cacheWriteInputTokens: 0,
            outputTokens: 350,
            reasoningOutputTokens: 0,
            totalTokens: 1750,
          },
          quota: null,
          publishErrors: 0,
          paused: false,
          recentEvents: [{ at: '2026-11-28T00:00:09.000Z', type: 'tool', text: 'Completed edit' }],
          mcpTools: [],
          errors: 0,
          diff: {
            at: '2026-11-28T00:00:10.000Z',
            files: [{ path: 'services/anypi/src/steering.ts', change: '?' }],
            truncated: false,
          },
        },
      },
    }),
    '2026-11-28T00:00:11.000Z INFO tool start: bash command="bun test"',
    JSON.stringify({
      ts: '2026-11-28T00:00:12.000Z',
      event: {
        type: 'tool',
        id: 'call-1',
        kind: 'commandExecution',
        title: 'bash command="echo secret"',
        status: 'started',
      },
    }),
    JSON.stringify({
      ts: '2026-11-28T00:00:13.000Z',
      event: {
        type: 'workspace_diff',
        diff: {
          at: '2026-11-28T00:00:13.000Z',
          files: [
            { path: 'services/anypi/src/steering.ts', change: '?' },
            { path: 'services/anypi/src/run.ts', change: 'M' },
          ],
          truncated: false,
        },
      },
    }),
    JSON.stringify({
      ts: '2026-11-28T00:00:14.000Z',
      event: {
        type: 'steering_directive',
        id: '00000000-0000-4000-8000-000000000001',
        seq: 1,
        mode: 'pause',
        status: 'applied',
        paused: true,
      },
    }),
  ].join('\n')

  const inspected = await inspectRun(run, { list, logs: async () => anypiLogs }, Date.parse('2026-11-28T00:01:00.000Z'))
  expect(inspected).toMatchObject({
    telemetrySource: 'pod',
    model: 'qwen38-flamingo',
    effort: 'medium',
    paused: true,
    usage: { inputTokens: 1200, outputTokens: 350, totalTokens: 1750 },
    activeTools: [{ kind: 'commandExecution', title: 'commandExecution', stalled: false }],
    diff: {
      files: [
        { path: 'services/anypi/src/steering.ts', change: '?' },
        { path: 'services/anypi/src/run.ts', change: 'M' },
      ],
    },
  })
  expect(JSON.stringify(inspected)).not.toContain('echo secret')

  const plainOnly = await inspectRun(
    run,
    { list, logs: async () => 'plain text line 1\n{not-valid-json\nplain text line 2\n' },
    Date.parse('2026-11-28T00:01:00.000Z'),
  )
  expect(plainOnly).toMatchObject({
    telemetrySource: 'unavailable',
    telemetryError: null,
    activeTools: [],
    diff: null,
  })
})
