import { createServer } from 'node:http'
import { once } from 'node:events'

import { expect, it, vi } from 'vitest'

import { createRunnerTelemetry } from './telemetry'
import { createTrajectoryTracing } from './trajectory-tracing'

it('exports a completed trace root immediately while the trajectory is still running', async () => {
  const received = vi.fn()
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    received(req.method, req.url, req.headers['content-type'], Buffer.concat(chunks).toString('utf8'))
    res.writeHead(200)
    res.end()
  })
  receiver.listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const address = receiver.address()
  if (!address || typeof address === 'string') throw new Error('no receiver address')
  const warn = vi.fn()
  try {
    const tracing = createTrajectoryTracing(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}/`,
        AGENTS_POD_NAMESPACE: 'agents',
        AGENTS_POD_NAME: 'agents-codex-runner-fixture',
        AGENTS_POD_UID: '30593454-a2df-4b21-a94b-f97d0b89305b',
      },
      warn,
    )!
    const telemetry = createRunnerTelemetry({
      run: { name: 'codex-fixture', provider: 'codex', namespace: 'agents-ultra' },
      tracer: tracing.tracer,
      write: vi.fn(),
    })
    try {
      await vi.waitFor(() =>
        expect(received).toHaveBeenCalledWith(
          'POST',
          '/v1/traces',
          'application/x-protobuf',
          expect.stringContaining('codex-fixture'),
        ),
      )
      expect(received.mock.calls[0]?.[3]).toContain('agent.run.start')
      for (const text of [
        'k8s.namespace.name',
        'k8s.pod.name',
        'agents-codex-runner-fixture',
        'k8s.pod.uid',
        '30593454-a2df-4b21-a94b-f97d0b89305b',
        'agent.run.namespace',
        'agents-ultra',
      ]) {
        expect(received.mock.calls[0]?.[3]).toContain(text)
      }
      expect(received.mock.calls[0]?.[3]).not.toContain('agents.agentrun')
      telemetry.observe({ method: 'turn/started', params: { turn: { id: 'fixture-turn' } } })
      await vi.waitFor(() => expect(received.mock.calls[1]?.[3]).toContain('codex.turn.start'))
      telemetry.observe({ method: 'turn/completed', params: { turn: { id: 'fixture-turn', status: 'completed' } } })
      await vi.waitFor(() => expect(received.mock.calls[2]?.[3]).toContain('tool.failure_count'))
      expect(received.mock.calls.some((call) => call[3].includes('agents.agentrun'))).toBe(false)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      await telemetry.finish()
      telemetry.finishTrace('succeeded')
      await tracing.close()
    }
  } finally {
    receiver.closeAllConnections()
    await new Promise<void>((resolve) => receiver.close(() => resolve()))
  }
})

it('does not export orphan turn spans when the collector rejects their root', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 400 }))
  const warn = vi.fn()
  const tracing = createTrajectoryTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://tempo.test:4318' }, warn)!
  try {
    const root = tracing.tracer.startSpan('codex.turn.start')
    root.end()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
    tracing.tracer.startSpan('codex.tool', { parentSpan: root }).end()
    await tracing.close()
    expect(fetch).toHaveBeenCalledOnce()
  } finally {
    await tracing.close()
    fetch.mockRestore()
  }
})

it('bounds shutdown when the collector stalls and never throws into run completion', async () => {
  const warn = vi.fn()
  const tracing = createTrajectoryTracing({}, warn)
  expect(tracing).toBeUndefined()
  expect(warn).not.toHaveBeenCalled()
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (_, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      }),
  )
  try {
    const enabled = createTrajectoryTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://tempo.test:4318' }, warn)!
    for (let i = 0; i < 400; i++) enabled.tracer.startSpan('codex.tool').end()
    const started = performance.now()
    await expect(enabled.close()).resolves.toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1500)
    expect(fetch).toHaveBeenCalledOnce()
  } finally {
    fetch.mockRestore()
  }
})
