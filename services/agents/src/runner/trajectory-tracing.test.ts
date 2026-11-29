import { createServer } from 'node:http'
import { once } from 'node:events'

import { expect, it, vi } from 'vitest'

import { createTrajectoryTracing } from './trajectory-tracing'

it('exports completed spans to an OTLP HTTP receiver only after buffering', async () => {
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
    const tracing = createTrajectoryTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}/` }, warn)!
    tracing.tracer.startSpan('agents.agentrun', { attributes: { 'agent.run': 'codex-fixture' } }).end()
    expect(received).not.toHaveBeenCalled()
    await tracing.close()
    expect(warn).not.toHaveBeenCalled()
    expect(received).toHaveBeenCalledWith(
      'POST',
      '/v1/traces',
      'application/x-protobuf',
      expect.stringContaining('codex-fixture'),
    )
  } finally {
    receiver.closeAllConnections()
    await new Promise<void>((resolve) => receiver.close(() => resolve()))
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
