import { type SpanData, TracerProvider, SpanStatusCode } from '@proompteng/otel/sdk-trace'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseRunnerTelemetry } from '../runner-telemetry'
import { createRunnerTelemetry, createTelemetryPublisher } from './telemetry'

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
      model: 'gpt-6.2-sol',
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

  it('includes a compact trajectory in live and terminal beats and parents tool spans under the turn', async () => {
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
      now: () => new Date(clock),
      trajectory: { readDisk: async () => 800, diskLimitBytes: 1000 },
      trace: { tracer: provider.getTracer('fixture'), run: 'codex-fixture' },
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
    telemetry.observe({
      method: 'thread/tokenUsage/updated',
      params: {
        tokenUsage: {
          total: {
            inputTokens: 10,
            cachedInputTokens: 7,
            outputTokens: 2,
            reasoningOutputTokens: 0,
            cacheWriteInputTokens: 0,
            totalTokens: 12,
          },
        },
      },
    })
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
      event: { type: 'heartbeat', telemetry: { trajectory: expected } },
    })
    const terminal = parseRunnerTelemetry(await telemetry.finish())
    expect(terminal).toMatchObject({ state: 'finished', trajectory: expected })
    telemetry.finishTrace('succeeded')
    const [commandSpan, mcpSpan, turnSpan, rootSpan] = spans
    expect(spans.map(({ name }) => name)).toEqual(['codex.tool', 'codex.mcp.call', 'codex.turn', 'agents.agentrun'])
    expect(spans.every(({ traceId }) => traceId === terminal?.traceId)).toBe(true)
    expect(commandSpan).toMatchObject({
      parentSpanId: turnSpan?.spanId,
      attributes: { 'tool.kind': 'commandExecution', 'tool.exit_code': 2 },
      status: { code: SpanStatusCode.ERROR },
    })
    expect(mcpSpan).toMatchObject({
      parentSpanId: turnSpan?.spanId,
      attributes: { 'mcp.server': 'auto_ontology', 'mcp.tool': 'check_answerable' },
      status: { code: SpanStatusCode.ERROR },
    })
    expect(turnSpan).toMatchObject({ parentSpanId: rootSpan?.spanId, attributes: { 'tokens.cache_hit_ratio': 0.7 } })
    expect(rootSpan).toMatchObject({ attributes: { 'agent.run': 'codex-fixture', 'tokens.cache_hit_ratio': 0.7 } })
    expect(JSON.stringify(spans)).not.toContain('do-not-export')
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
})
