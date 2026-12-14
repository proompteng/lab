import { type SpanData, TracerProvider, SpanStatusCode } from '@proompteng/otel/sdk-trace'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseRunnerTelemetry } from '../runner-telemetry'
import { createRunnerSteering } from './steering'
import { createRunnerTelemetry, createTelemetryPublisher, redactBoundedPrefix } from './telemetry'

describe('runner telemetry', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('separates liveness from activity and keeps cumulative usage without double counting', async () => {
    let date = new Date('2026-11-01T00:00:00Z')
    const lines: string[] = []
    const publish = vi.fn(async () => {})
    const telemetry = createRunnerTelemetry({
      model: 'gpt-6.3-astra',
      effort: 'ultra',
      now: () => date,
      publish,
      write: (line) => lines.push(line),
    })
    telemetry.observe({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn' } } })
    telemetry.observe({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { type: 'commandExecution', id: 'command', command: 'cargo test' },
      },
    })
    const total = {
      totalTokens: 120,
      inputTokens: 100,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 0,
      outputTokens: 20,
      reasoningOutputTokens: 5,
    }
    telemetry.observe({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', tokenUsage: { total } } })
    telemetry.observe({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', tokenUsage: { total } } })
    date = new Date('2026-11-01T00:01:00Z')
    await telemetry.flush()
    expect(telemetry.snapshot()).toMatchObject({
      heartbeatAt: date.toISOString(),
      lastActivityAt: '2026-11-01T00:00:00.000Z',
      usage: total,
      effort: 'ultra',
      activeToolCount: 1,
    })
    telemetry.observe({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { type: 'commandExecution', id: 'command', command: 'cargo test', exitCode: 0 },
      },
    })
    await telemetry.finish()
    expect(telemetry.snapshot()).toMatchObject({ state: 'finished', activeTools: [], activeToolCount: 0 })
    expect(publish).toHaveBeenCalledTimes(2)
    expect(lines.join('')).toContain('"exitCode":0')
  })

  it('publishes effort changes during an in-flight PUT and retains the last effort at completion', async () => {
    const pending = Promise.withResolvers<void>()
    const publish = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
    const write = vi.fn()
    const telemetry = createRunnerTelemetry({ effort: 'high', publish, write })
    const initial = telemetry.start()
    telemetry.setEffort('max')
    telemetry.setEffort('persistent')
    expect(telemetry.snapshot().effort).toBe('persistent')
    expect(JSON.parse(write.mock.lastCall![0]).event.telemetry.effort).toBe('persistent')
    expect(publish).toHaveBeenCalledTimes(1)
    pending.resolve()
    await initial
    expect(publish.mock.calls.map(([snapshot]) => snapshot.effort)).toEqual(['high', 'persistent'])
    expect(await telemetry.finish()).toMatchObject({ state: 'finished', effort: 'persistent' })
    expect(publish.mock.lastCall![0]).toMatchObject({ state: 'finished', effort: 'persistent' })
  })

  it('captures continuation turns while omitting authentication and MCP argument values', async () => {
    const lines: string[] = []
    const telemetry = createRunnerTelemetry({ write: (line) => lines.push(line) })
    telemetry.observe({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'first' } } })
    telemetry.observe({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'first', status: 'completed' } },
    })
    telemetry.observe({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'second' } } })
    telemetry.observe({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'second',
        item: { type: 'mcpToolCall', id: 'call', tool: 'search', arguments: { token: 'never-log-me' } },
      },
    })
    telemetry.observe({ method: 'account/login/completed', params: { token: 'never-log-me' } })
    telemetry.observe({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          primary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1234 },
          secondary: null,
          credentials: 'never-log-me',
        },
      },
    })
    await telemetry.finish()
    expect(telemetry.snapshot()).toMatchObject({ turnId: 'second', quota: { primary: { usedPercent: 61 } } })
    expect(lines.join('')).toContain('"turnId":"second"')
    expect(lines.join('')).not.toContain('never-log-me')
  })

  it('makes publication failures observable and retries without failing execution', async () => {
    const publish = vi.fn().mockRejectedValueOnce(new Error('HTTP 503')).mockResolvedValue(undefined)
    const lines: string[] = []
    const telemetry = createRunnerTelemetry({ publish, write: (line) => lines.push(line) })
    await telemetry.flush()
    await telemetry.finish()
    expect(telemetry.snapshot().publishErrors).toBe(1)
    expect(lines.join('')).toContain('telemetry_error')
    expect(publish).toHaveBeenCalledTimes(2)
  })

  it('reports missing optional artifact credentials once and continues heartbeats and terminal status', async () => {
    vi.useFakeTimers()
    const write = vi.fn<(line: string) => void>()
    const fetch = vi.fn<typeof globalThis.fetch>()
    const publish = createTelemetryPublisher(
      {
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: 'run-uid',
        AGENTS_ARTIFACTS_ENDPOINT: 'http://object-store.test',
        AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
      },
      fetch,
      write,
    )
    const telemetry = createRunnerTelemetry({ publish, write })
    expect(publish).toBeUndefined()
    await telemetry.start()
    vi.advanceTimersByTime(3 * 30_000)
    await expect(telemetry.finish()).resolves.toMatchObject({ state: 'finished', publishErrors: 0 })
    expect(fetch).not.toHaveBeenCalled()
    const events = write.mock.calls.map(([line]) => JSON.parse(line))
    expect(events[0]).toMatchObject({ level: 'info', event: { type: 'artifact_upload_disabled_missing_credentials' } })
    expect(events.slice(1).map(({ event }) => event.type)).toEqual(Array(5).fill('heartbeat'))
  })

  it('keeps steering poll and acknowledgement health separate from execution errors', async () => {
    const lines: string[] = []
    const write = (line: string) => lines.push(line)
    let clock = Date.parse('2026-11-01T00:00:00Z')
    const telemetry = createRunnerTelemetry({ write, now: () => new Date(clock) })
    const unavailable = Object.assign(new Error('do-not-log-this-url.example'), { status: 503 })
    const directive = {
      id: crypto.randomUUID(),
      seq: 1,
      mode: 'steer' as const,
      status: 'queued' as const,
      sender: 'supervisor',
      message: 'private directive',
      createdAt: new Date().toISOString(),
    }
    const list = vi.fn(async () => [] as (typeof directive)[])
    const steering = createRunnerSteering(telemetry.forSteering({ list, ack: vi.fn().mockRejectedValue(unavailable) }))
    try {
      for (let i = 0; i < 25; i++) {
        list.mockRejectedValueOnce(unavailable)
        await steering.boundary()
        await steering.boundary()
      }
      expect(lines).toHaveLength(0)
      expect(telemetry.snapshot()).toMatchObject({ errors: 0, lastActivityAt: null })
      expect(telemetry.snapshot()).not.toHaveProperty('lastError')

      telemetry.observe({ method: 'error', params: { error: { message: 'provider failed' } } })
      list.mockRejectedValue(unavailable)
      for (let i = 0; i < 10; i++) await steering.boundary()
      list.mockResolvedValue([directive])
      await steering.boundary()
      await steering.boundary()
      clock += 60_000
      list.mockRejectedValue(unavailable)
      for (let i = 0; i < 4; i++) await steering.boundary()
      expect(lines.map((line) => JSON.parse(line)).filter(({ level }) => level === 'warn')).toEqual([
        expect.objectContaining({ event: { type: 'steering_unavailable', operation: 'poll', httpStatus: 503 } }),
        expect.objectContaining({ event: { type: 'steering_unavailable', operation: 'ack', httpStatus: 503 } }),
      ])
      clock += 5 * 60_000
      await steering.boundary()
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({
        level: 'warn',
        event: { type: 'steering_unavailable', operation: 'poll' },
      })
      expect(await telemetry.finish()).toMatchObject({ errors: 1, lastError: 'provider failed' })
      expect(lines.join('')).not.toMatch(/do-not-log-this-url|private directive/)
    } finally {
      await steering.close()
    }
  })

  it('includes trajectory totals in heartbeats and gives each turn its own completed trace root', async () => {
    const spans: SpanData[] = []
    const provider = new TracerProvider()
    provider.addSpanProcessor({
      onStart() {},
      onEnd: (span) => {
        spans.push(span)
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    })
    const write = vi.fn<(line: string) => void>()
    let clock = Date.parse('2026-11-01T00:00:00Z')
    const telemetry = createRunnerTelemetry({
      write,
      effort: 'max',
      now: () => new Date(clock),
      trajectory: { readDisk: async () => 800, diskLimitBytes: 1000 },
      tracer: provider.getTracer('fixture'),
      run: { name: 'codex-fixture', provider: 'codex' },
    })
    telemetry.observe({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } })
    const tool = (method: string, item: Record<string, unknown>) =>
      telemetry.observe({ method, params: { turnId: 'turn-1', item }, inferredTurn: method === 'item/started' })
    const command = { type: 'commandExecution', id: 'cmd', command: 'do-not-export-this-command' }
    tool('item/started', command)
    clock += 58
    tool('item/completed', { ...command, exitCode: 2, durationMs: 58 })
    tool('item/completed', { ...command, exitCode: 2, durationMs: 58 })
    const mcp = {
      type: 'mcpToolCall',
      id: 'mcp',
      server: 'auto_ontology',
      tool: 'check_answerable',
      arguments: { question: 'do-not-export-this-question' },
    }
    tool('item/started', mcp)
    clock += 183
    tool('item/completed', { ...mcp, result: { isError: true } })
    tool('item/completed', { ...mcp, result: { isError: true } })
    const usage = (turnId: string, inputTokens: number, cachedInputTokens: number) =>
      telemetry.observe({
        method: 'thread/tokenUsage/updated',
        params: {
          turnId,
          tokenUsage: {
            total: {
              inputTokens,
              cachedInputTokens,
              outputTokens: 2,
              reasoningOutputTokens: 0,
              cacheWriteInputTokens: 0,
              totalTokens: inputTokens + 2,
            },
          },
        },
      })
    usage('turn-1', 10, 7)
    telemetry.setEffort('persistent')
    telemetry.observe({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })
    await telemetry.refreshDisk()
    await telemetry.flush()
    const expected = {
      diskUsedBytes: 800,
      diskLimitBytes: 1000,
      diskWarnAt75Pct: true,
      commandTotal: 1,
      commandFailed: 1,
      mcpCallErrors: 1,
      slowestToolMs: 183,
      tokenCacheHitRatio: 0.7,
      inferredTurns: 1,
    }
    expect(JSON.parse(write.mock.lastCall![0])).toMatchObject({
      agent_run: 'codex-fixture',
      provider: 'codex',
      event: { type: 'heartbeat', telemetry: { trajectory: expected } },
    })
    telemetry.observe({ method: 'turn/started', params: { turn: { id: 'turn-2' } } })
    usage('turn-2', 30, 9)
    telemetry.observe({ method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } })
    const terminal = parseRunnerTelemetry(await telemetry.finish())
    expect(terminal).toMatchObject({
      state: 'finished',
      trajectory: { ...expected, tokenCacheHitRatio: 0.3 },
      mcpTools: [{ server: 'auto_ontology', calls: 1, errors: 1 }],
    })
    telemetry.finishTrace('succeeded')
    const [runRoot, firstRoot, commandSpan, mcpSpan, firstTurn, secondRoot, secondTurn, summarySpan] = spans
    expect(spans.map(({ name }) => name)).toEqual([
      'agent.run.start',
      'codex.turn.start',
      'codex.tool',
      'codex.mcp.call',
      'codex.turn',
      'codex.turn.start',
      'codex.turn',
      'agents.agentrun',
    ])
    expect(new Set([runRoot?.traceId, firstRoot?.traceId, secondRoot?.traceId]).size).toBe(3)
    expect(runRoot?.traceId).toBe(terminal?.traceId)
    expect(firstRoot?.attributes['agentrun.reasoning_effort']).toBe('max')
    expect(secondRoot?.attributes['agentrun.reasoning_effort']).toBe('persistent')
    expect(spans.filter(({ parentSpanId }) => !parentSpanId)).toEqual([runRoot, firstRoot, secondRoot])
    expect(commandSpan).toMatchObject({
      parentSpanId: firstRoot?.spanId,
      attributes: { 'tool.kind': 'commandExecution', 'tool.exit_code': 2 },
      status: { code: SpanStatusCode.ERROR },
    })
    expect(mcpSpan).toMatchObject({
      parentSpanId: firstRoot?.spanId,
      attributes: { 'mcp.server': 'auto_ontology', 'mcp.tool': 'check_answerable' },
      status: { code: SpanStatusCode.ERROR },
    })
    expect(firstTurn).toMatchObject({
      traceId: firstRoot?.traceId,
      parentSpanId: firstRoot?.spanId,
      attributes: {
        'agent.run.name': 'codex-fixture',
        'agent.run.trace_id': runRoot?.traceId,
        'agent.provider': 'codex',
        'agent.turn.index': 1,
        'agentrun.reasoning_effort': 'persistent',
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.cached_input_tokens': 7,
        'gen_ai.usage.cache_hit_ratio': 0.7,
        'tool.failure_count': 2,
        'command.failure_count': 1,
        'mcp.failure_count': 1,
        'tool.consecutive_errors': 2,
        'trajectory.repeated_command_count': 0,
        'trajectory.stuck_reason': 'none',
      },
    })
    expect(secondTurn).toMatchObject({
      traceId: secondRoot?.traceId,
      parentSpanId: secondRoot?.spanId,
      attributes: {
        'agent.turn.index': 2,
        'agentrun.reasoning_effort': 'persistent',
        'gen_ai.usage.input_tokens': 20,
        'gen_ai.usage.cached_input_tokens': 2,
        'gen_ai.usage.cache_hit_ratio': 0.1,
        'tool.failure_count': 0,
      },
    })
    expect(summarySpan).toMatchObject({
      traceId: terminal?.traceId,
      parentSpanId: runRoot?.spanId,
      attributes: {
        'agent.run.outcome': 'succeeded',
        'agentrun.reasoning_effort': 'persistent',
        'gen_ai.usage.cache_hit_ratio': 0.3,
        'tool.consecutive_errors': 2,
        'trajectory.repeated_command_count': 0,
        'trajectory.stuck_reason': 'disk_pressure',
      },
    })
    expect(
      write.mock.calls.map(([line]) => JSON.parse(line)).filter(({ event }) => event.type === 'turn_started'),
    ).toEqual([
      expect.objectContaining({ trace_id: firstRoot?.traceId }),
      expect.objectContaining({ trace_id: secondRoot?.traceId }),
    ])
    expect(JSON.stringify(spans)).not.toContain('do-not-export')
  })

  it('distinguishes repeated attempts from independent failures and clears the streak on recovery', async () => {
    let clock = Date.parse('2026-11-01T00:00:00Z')
    const telemetry = createRunnerTelemetry({ write: vi.fn(), now: () => new Date(clock) })
    const complete = (command: string, exitCode = 1) => {
      const item = { type: 'commandExecution', id: String(++clock), command, exitCode, durationMs: exitCode + 3 }
      telemetry.observe({ method: 'item/completed', params: { item } })
      telemetry.observe({ method: 'item/completed', params: { item } })
    }
    complete('make test', 0)
    const progressed = new Date(clock).toISOString()
    complete('one')
    complete('two')
    expect(telemetry.snapshot().trajectory?.stuckReason).toBeNull()
    complete('three', 2)
    const errors = telemetry.snapshot().trajectory
    expect(errors).toMatchObject({
      consecutiveToolErrors: 3,
      lastMeaningfulProgressAt: progressed,
      stuckReason: 'repeated_tool_errors',
      toolStats: [{ tool: 'commandExecution', calls: 4, errors: 3, maxDurationMs: 5, lastErrorCode: 'EXIT_2' }],
    })
    complete('  check   result ')
    complete('check result')
    complete('check\tresult')
    expect(telemetry.snapshot().trajectory).toMatchObject({
      stuckReason: 'repeated_command_loop',
      consecutiveToolErrors: 6,
      repeatedCommandCount: 3,
      lastMeaningfulProgressAt: progressed,
    })
    complete('check result', 0)
    expect(telemetry.snapshot().trajectory).toMatchObject({
      stuckReason: null,
      consecutiveToolErrors: 0,
      repeatedCommandCount: 0,
      lastMeaningfulProgressAt: new Date(clock).toISOString(),
    })
    const recovered = new Date(clock).toISOString()
    complete('check result', 0)
    complete('check result', 0)
    expect(telemetry.snapshot().trajectory).toMatchObject({
      stuckReason: 'repeated_command_loop',
      lastMeaningfulProgressAt: recovered,
    })
    clock++
    telemetry.observe({
      method: 'item/completed',
      params: { item: { type: 'fileChange', id: 'patch', status: 'completed' } },
    })
    expect((await telemetry.finish()).trajectory).toMatchObject({
      stuckReason: null,
      repeatedCommandCount: 0,
      lastMeaningfulProgressAt: new Date(clock).toISOString(),
    })
    expect(errors?.toolStats?.[0]?.calls).toBe(4)
  })

  it('uses MCP input identity without exporting arguments or raw errors and warns only on entry to disk pressure', async () => {
    let disk = 749
    const events: string[] = []
    const telemetry = createRunnerTelemetry({
      write: (line) => events.push(line),
      trajectory: { diskLimitBytes: 1000, readDisk: async () => disk },
    })
    const item = { type: 'mcpToolCall', server: 'colab', tool: 'execute_code' }
    const args = { session: 'private-session', code: 'private-code' }
    const fail = (id: string, input: object) => {
      telemetry.observe({ method: 'item/started', params: { item: { ...item, id, arguments: input } } })
      telemetry.observe({
        method: 'item/completed',
        params: {
          item: {
            type: 'mcpToolCall',
            id,
            durationMs: 20,
            status: 'failed',
            error: { message: 'HTTP 429 Authorization: Bearer private-token ghp_secret' },
          },
        },
      })
    }
    fail('one', args)
    fail('two', { code: args.code, session: args.session })
    fail('three', args)
    await telemetry.refreshDisk()
    expect(telemetry.snapshot().trajectory).toMatchObject({
      stuckReason: 'mcp_throttle_loop',
      consecutiveToolErrors: 3,
      repeatedCommandCount: 3,
      diskWarnAt75Pct: false,
      lastMeaningfulProgressAt: null,
      toolStats: [
        { tool: 'colab/execute_code', errors: 3, calls: 3, maxDurationMs: 20, lastErrorCode: 'RATE_LIMITED' },
      ],
    })
    disk = 750
    await telemetry.refreshDisk()
    await telemetry.refreshDisk()
    expect(telemetry.snapshot().trajectory?.stuckReason).toBe('disk_pressure')
    expect(events.map((line) => JSON.parse(line)).filter(({ level }) => level === 'warn')).toEqual([
      expect.objectContaining({ event: { type: 'disk_pressure', diskUsedBytes: 750, diskLimitBytes: 1000 } }),
    ])
    disk = 700
    await telemetry.refreshDisk()
    expect(telemetry.snapshot().trajectory?.stuckReason).toBe('mcp_throttle_loop')
    fail('four', { ...args, code: 'different' })
    expect(telemetry.snapshot().trajectory?.repeatedCommandCount).toBe(0)
    telemetry.observe({ method: 'item/completed', params: { item: { ...item, id: 'recovered', status: 'completed' } } })
    const terminal = await telemetry.finish()
    expect(terminal.trajectory?.stuckReason).toBeNull()
    expect(terminal.mcpTools).toEqual([{ server: 'colab', calls: 5, errors: 4 }])
    expect(events.map((line) => JSON.parse(line).event)).toContainEqual({
      type: 'trajectory_summary',
      trajectory: terminal.trajectory,
    })
    expect(events.join('') + JSON.stringify(terminal)).not.toMatch(/private-|ghp_secret/)
  })

  it('retains the most error-prone tools after many distinct calls and accepts old v1 trajectories', async () => {
    const telemetry = createRunnerTelemetry({ write: vi.fn() })
    for (let i = 0; i < 150; i++) {
      const item = {
        type: 'mcpToolCall',
        id: String(i),
        server: 'colab',
        tool: i < 4 ? 'execute_code' : `tool_${i}`,
        durationMs: i,
        result: i < 4 ? { isError: true, content: [{ type: 'text', text: 'HTTP 413 ghp_secret' }] } : {},
      }
      telemetry.observe({ method: 'item/completed', params: { item } })
    }
    const snapshot = await telemetry.finish()
    expect(snapshot.trajectory?.toolStats).toHaveLength(8)
    expect(snapshot.trajectory?.toolStats?.[0]).toEqual({
      tool: 'colab/execute_code',
      calls: 4,
      errors: 4,
      maxDurationMs: 3,
      lastErrorCode: 'PAYLOAD_TOO_LARGE',
    })
    expect(snapshot.trajectory?.toolStats?.[1]?.maxDurationMs).toBe(149)
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(4096)
    expect(parseRunnerTelemetry(snapshot)).toEqual(snapshot)
    const old = {
      ...snapshot,
      trajectory: {
        diskUsedBytes: null,
        diskLimitBytes: null,
        diskWarnAt75Pct: null,
        commandTotal: 0,
        commandFailed: 0,
        mcpCallErrors: 0,
        slowestToolMs: null,
        tokenCacheHitRatio: null,
        inferredTurns: 0,
      },
    }
    expect(parseRunnerTelemetry(old)).toEqual(old)
    const untrusted = {
      ...snapshot,
      trajectory: {
        ...old.trajectory,
        toolStats: [
          {
            tool: 'server/ghp_private',
            calls: 1,
            errors: 1,
            maxDurationMs: null,
            lastErrorCode: 'Authorization: Bearer private-token',
          },
        ],
      },
    }
    expect(parseRunnerTelemetry(untrusted)?.trajectory?.toolStats).toMatchObject([
      { tool: 'server/[REDACTED]', lastErrorCode: 'Authorization: Bearer [REDACTED]' },
    ])
  })

  it('redacts before publishing snapshots or emitting complete and split notifications', async () => {
    const lines: string[] = []
    const publish = vi.fn(async () => {})
    const telemetry = createRunnerTelemetry({ publish, write: (line) => lines.push(line) })
    telemetry.observe({
      method: 'item/started',
      params: {
        item: {
          type: 'commandExecution',
          id: 'git',
          command: `git clone https://opaque-user:${'x'.repeat(256)}@github.com/org/repo`,
        },
      },
    })
    await telemetry.flush()
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'git', delta: 'Fetching https://secret-fragment' },
    })
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'git', delta: '@github.com/org/repo\nAuthorization: Bear' },
    })
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'git', delta: 'er opaque-bearer' },
    })
    telemetry.observe({
      method: 'item/completed',
      params: { item: { type: 'commandExecution', id: 'git', aggregatedOutput: 'ghp_completeButAlreadyStreamed' } },
    })
    telemetry.observe({ method: 'error', params: { error: { message: 'auth failure ghs_fixtureToken' } } })
    await telemetry.finish()

    const log = lines.join('')
    expect(log).toContain('Fetching https://[REDACTED]@github.com/org/repo')
    expect(log).toContain('Authorization: Bearer [REDACTED]')
    expect(log).toContain('auth failure [REDACTED]')
    expect(log).not.toMatch(/opaque-user|secret-fragment|opaque-bearer|ghp_complete|ghs_fixture/)
    expect(publish).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        activeTools: [expect.objectContaining({ title: 'git clone https://[REDACTED]@github.com/org/repo' })],
      }),
      undefined,
    )
  })

  it('logs 30-second heartbeats without queueing overlapping PUTs and awaits one final PUT', async () => {
    vi.useFakeTimers()
    const periodic = Promise.withResolvers<void>()
    const final = Promise.withResolvers<void>()
    const finalStarted = Promise.withResolvers<void>()
    const publish = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(periodic.promise)
      .mockImplementationOnce(() => {
        finalStarted.resolve()
        return final.promise
      })
    const lines: string[] = []
    const telemetry = createRunnerTelemetry({ publish, write: (line) => lines.push(line) })

    await telemetry.start()
    vi.advanceTimersByTime(29_999)
    expect(lines).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(publish).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(60_000)
    expect(publish).toHaveBeenCalledTimes(2)
    expect(lines).toHaveLength(4)
    expect(lines.slice(1).every((line) => JSON.parse(line).event.type === 'heartbeat')).toBe(true)

    const finished = telemetry.finish()
    expect(telemetry.finish()).toBe(finished)
    expect(publish).toHaveBeenCalledTimes(2)
    periodic.resolve()
    await finalStarted.promise
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'finished', publishErrors: 0 }),
      undefined,
    )

    let returned = false
    void finished.then(() => {
      returned = true
    })
    await Promise.resolve()
    expect(returned).toBe(false)
    final.resolve()
    await expect(finished).resolves.toMatchObject({ state: 'finished', publishErrors: 0 })

    vi.advanceTimersByTime(60_000)
    expect(publish).toHaveBeenCalledTimes(3)
    expect(lines).toHaveLength(5)
  })

  it('aborts a stalled periodic S3 PUT and still writes terminal telemetry', async () => {
    vi.useFakeTimers()
    const periodic = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(new AbortController().signal)
    timeout.mockReturnValueOnce(periodic.signal).mockReturnValueOnce(new AbortController().signal)
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(null, { status: 200 }))
      .mockImplementationOnce(async () => new Response(null, { status: 200 }))
      .mockImplementationOnce(
        async (_, init) =>
          new Promise((_, reject) => {
            const signal = init?.signal
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      )
    const publish = createTelemetryPublisher(
      {
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: 'run-uid',
        AGENTS_ARTIFACTS_ENDPOINT: 'http://storage.test',
        AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
        AWS_ACCESS_KEY_ID: 'test-access',
        AWS_SECRET_ACCESS_KEY: 'test-secret',
      },
      fetch,
    )
    const lines: string[] = []
    const telemetry = createRunnerTelemetry({
      heartbeatIntervalMs: 100,
      publish,
      write: (line) => lines.push(line),
    })
    await telemetry.start()
    vi.advanceTimersByTime(100)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(timeout).toHaveBeenNthCalledWith(2, 8_000)
    expect(fetch.mock.calls[1]?.[1]?.signal).toBe(periodic.signal)

    const finished = telemetry.finish()
    periodic.abort(new DOMException('The operation timed out.', 'TimeoutError'))
    await expect(finished).resolves.toMatchObject({ state: 'finished', publishErrors: 1 })
    expect(fetch).toHaveBeenCalledTimes(3)
    const body = fetch.mock.calls[2]?.[1]?.body as ArrayBuffer
    expect(JSON.parse(new TextDecoder().decode(body))).toMatchObject({ state: 'finished', publishErrors: 1 })
    expect(lines.join('')).toContain('"type":"telemetry_error","message":"The operation timed out."')
  })

  it('bounds large prefix redaction without splitting credentials across the cutoff', () => {
    const limit = 65_536
    const pad = 'a'.repeat(limit - 16)
    const longTail = `\n${'tail line\n'.repeat(20_000)}`

    // All five credential forms straddling the cutoff must be redacted without scanning the full tail.
    const boundaryCases = [
      {
        label: 'url',
        secret: 'superSecretUrlPass',
        raw: `${pad} https://user:superSecretUrlPass@github.com/org/repo${longTail}`,
      },
      {
        label: 'bearer',
        secret: 'superSecretBearerTok',
        raw: `${pad} Authorization: Bearer superSecretBearerTok${longTail}`,
      },
      {
        label: 'x-access-token',
        secret: 'superSecretAccessTok',
        raw: `${pad} x-access-token:superSecretAccessTok${longTail}`,
      },
      { label: 'github', secret: 'SecretGithubToken12345', raw: `${pad} ghp_SecretGithubToken12345${longTail}` },
      {
        label: 'jwt',
        secret: 'SecretJwtPayloadPart',
        raw: `${pad} eyJhbGciOiJIUzI1NiJ9.SecretJwtPayloadPart.signature123456${longTail}`,
      },
    ]
    for (const entry of boundaryCases) {
      const bounded = redactBoundedPrefix(entry.raw, limit)
      expect(bounded.truncated, entry.label).toBe(true)
      expect(bounded.text.length, entry.label).toBeLessThanOrEqual(limit)
      expect(bounded.text, entry.label).not.toContain(entry.secret)
    }

    // Single quotes and non-whitespace control characters (e.g. ANSI escapes) can appear inside URL userinfo
    // and must never act as cut delimiters before the trailing '@'.
    const quotedLongUrl = `git clone https://user:quotedSecret'${'x'.repeat(5_000)}@github.com/org/repo`
    const boundedQuoted = redactBoundedPrefix(quotedLongUrl, 256)
    expect(boundedQuoted.truncated).toBe(true)
    expect(boundedQuoted.text).toBe('git clone ')
    expect(boundedQuoted.text).not.toContain('quotedSecret')

    const ansiLongUrl = `git clone https://user:ansiSecret\x1b[0m${'x'.repeat(5_000)}@github.com/org/repo`
    const boundedAnsi = redactBoundedPrefix(ansiLongUrl, 256)
    expect(boundedAnsi.truncated).toBe(true)
    expect(boundedAnsi.text).toBe('git clone ')
    expect(boundedAnsi.text).not.toContain('ansiSecret')

    // A giant uninterrupted credential with no safe delimiters discards safely instead of leaking.
    const giantSecret = `https://giant-user:${'x'.repeat(80_000)}@github.com/org/repo`
    expect(redactBoundedPrefix(giantSecret, limit)).toEqual({ text: '', truncated: true })

    // A giant uninterrupted token on line 2 after a newline must be dropped cleanly while keeping line 1.
    expect(redactBoundedPrefix(`  check\tghp_reasoningSecret\n${'r'.repeat(70_000)}\n`, limit)).toEqual({
      text: '  check\t[REDACTED]\n',
      truncated: true,
    })

    // A secret within limit + lookahead that shrinks below limit preserves truncated: false parity.
    const shrinkable = `prefix https://user:${'x'.repeat(2_000)}@github.com/org/repo suffix`
    expect(redactBoundedPrefix(shrinkable, 256)).toEqual({
      text: 'prefix https://[REDACTED]@github.com/org/repo suffix',
      truncated: false,
    })
  })

  it('skips discarded aggregatedOutput, buffers chunked deltas in O(N), and preserves redaction on hot paths', async () => {
    const lines: string[] = []
    const telemetry = createRunnerTelemetry({
      write: (line) => lines.push(line),
      run: { name: 'run-ghp_runNameSecret123', provider: 'codex' },
    })
    telemetry.observe({ method: 'turn/started', params: { threadId: 't-1', turnId: 'turn-1' } })

    const pad = 'a'.repeat(65_520)
    const straddlingOutput = `${pad} https://user:straddlingPass@github.com/org/repo\n${'tail\n'.repeat(20_000)}`
    telemetry.observe({
      method: 'item/completed',
      params: {
        threadId: 't-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-1',
          command: 'dump',
          exitCode: 0,
          aggregatedOutput: straddlingOutput,
        },
      },
    })

    // Streamed item must redact split credentials across chunks, handle over-limit lines, and discard aggregatedOutput.
    const chunks = [
      'Authorization: Be',
      'arer ',
      'splitChunkSecret',
      '\n',
      'b'.repeat(40_000),
      'c'.repeat(30_000),
      'still-over\nafter-over\n',
    ]
    for (const delta of chunks) {
      telemetry.observe({
        method: 'item/commandExecution/outputDelta',
        params: { threadId: 't-1', turnId: 'turn-1', itemId: 'cmd-2', delta },
      })
    }
    // Pending carry joined with a multi-line chunk exceeding MAX_DELTA_CHARS + lookahead.
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 't-1', turnId: 'turn-1', itemId: 'cmd-2', delta: 'carry https://u:carrySec' },
    })
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 't-1',
        turnId: 'turn-1',
        itemId: 'cmd-2',
        delta: `ret@github.com/r\n${'z'.repeat(80_000)}\n`,
      },
    })
    telemetry.observe({
      method: 'item/completed',
      params: {
        threadId: 't-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-2',
          command: 'streamed',
          exitCode: 0,
          aggregatedOutput: `ghp_ignoredStreamedSecret\n${'z'.repeat(100_000)}`,
        },
      },
    })

    // Large reasoning delta keeps redacted 400-char recentEvents preview with control chars scrubbed.
    telemetry.observe({
      method: 'item/reasoning/summaryTextDelta',
      params: {
        threadId: 't-1',
        turnId: 'turn-1',
        itemId: 'reason-1',
        delta: `  check\tghp_reasoningSecret\n${'reason '.repeat(10_000)}\n`,
      },
    })
    // Secret itemId must never leak or bypass redaction on subsequent deltas.
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 't-1', turnId: 'turn-1', itemId: 'ghp_itemIdSecret', delta: 'ok\n' },
    })
    telemetry.observe({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 't-1', turnId: 'turn-1', itemId: 'ghp_itemIdSecret', delta: 'ok2\n' },
    })

    const terminal = await telemetry.finish()
    const rawLog = lines.join('')
    const parsed = lines.map((line) => JSON.parse(line))
    const events = parsed.map((entry) => entry.event)

    expect(events.find((e) => e.type === 'tool' && e.id === 'cmd-1')).toMatchObject({ outputTruncated: true })
    expect(events.find((e) => e.type === 'tool' && e.id === 'cmd-2')).not.toHaveProperty('output')
    expect(events.filter((e) => e.type === 'output' && e.id === 'cmd-2')).toEqual([
      { type: 'output', id: 'cmd-2', delta: 'Authorization: Bearer [REDACTED]\n', truncated: false },
      { type: 'output', id: 'cmd-2', delta: '', truncated: true },
      { type: 'output', id: 'cmd-2', delta: 'after-over\n', truncated: false },
      expect.objectContaining({
        type: 'output',
        id: 'cmd-2',
        truncated: true,
        delta: expect.stringMatching(/^carry https:\/\/\[REDACTED\]@github\.com\/r\n/),
      }),
    ])
    expect(parsed.every((entry) => entry.agent_run === 'run-[REDACTED]')).toBe(true)
    expect(terminal.recentEvents?.find((entry) => entry.type === 'reasoning')?.text).toMatch(
      /^check \[REDACTED\] reason /,
    )
    expect(terminal.recentEvents?.find((entry) => entry.type === 'reasoning')?.text.length).toBe(400)
    expect(rawLog).not.toMatch(
      /straddlingPass|splitChunkSecret|carrySecret|ignoredStreamedSecret|reasoningSecret|runNameSecret|itemIdSecret/,
    )
  })
})
