import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import type { AgentRunSteeringDirective, SteeringAck } from '../steering/schema'
import { createRunnerSteering, createSteeringTransport } from './steering'

it('releases a held boundary after resume even with duplicate deliveries, an uncertain ack and a 404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'steering-transport-'))
  const tokenPath = join(dir, 'token')
  const directive = (mode: AgentRunSteeringDirective['mode'], seq: number): AgentRunSteeringDirective => ({
    id: crypto.randomUUID(),
    mode,
    seq,
    status: 'queued',
    createdAt: new Date().toISOString(),
    sender: 'supervisor',
  })
  const pause = directive('pause', 1)
  const missing = { ...directive('steer', 2), message: 'stale list entry' }
  const resume = directive('resume', 3)
  const telemetry = { setPaused: vi.fn(), steeringEvent: vi.fn(), observe: vi.fn() }
  const transport = createSteeringTransport({
    AGENTS_STEERING_RUNNER_URL: 'http://runner.test',
    AGENTS_STEERING_TOKEN_PATH: tokenPath,
    AGENT_RUN_NAME: 'test-run',
    AGENT_RUN_NAMESPACE: 'agents',
    AGENT_RUN_UID: 'test-uid',
  })!
  const runner = createRunnerSteering({ transport, telemetry, pollIntervalMs: 1 })
  let outstanding = [pause]
  let pauseAckAttempts = 0
  const delivered: string[] = []
  try {
    await writeFile(tokenPath, 'fixture')
    vi.stubGlobal('fetch', async (url: URL, request: RequestInit) => {
      if (request.method === 'GET') return Response.json({ directives: outstanding })
      const id = url.pathname.split('/').at(-2)!
      const entry = [pause, missing, resume].find((item) => item.id === id)!
      if (typeof request.body !== 'string') throw new Error('Expected a steering acknowledgement body')
      const ack = JSON.parse(request.body) as SteeringAck
      if (entry === missing) return new Response(null, { status: 404 })
      if (entry === pause && ack.status === 'applied') {
        pauseAckAttempts++
        if (pauseAckAttempts < 3) throw new DOMException('Terminal acknowledgement timed out', 'TimeoutError')
        return new Response(null, { status: 404 })
      }
      if (ack.status === 'delivered') delivered.push(id)
      return Response.json({ directive: { ...entry, status: ack.status } })
    })
    const boundary = runner.boundary()
    await vi.waitFor(() => expect(telemetry.setPaused).toHaveBeenCalledWith(true))
    outstanding = [resume, missing, pause, resume]
    await expect(boundary).resolves.toEqual([])
    // Poll again to confirm the evicted terminal ack is forgotten, without replaying a delivery.
    await runner.boundary()
    await runner.boundary()
    expect(pauseAckAttempts).toBe(3)
    expect(delivered).toEqual([pause.id, resume.id])
    expect(telemetry.setPaused.mock.calls).toEqual([[true], [false]])
    expect(telemetry.steeringEvent.mock.calls.map(([{ id }, status]) => [id, status])).toEqual([
      [pause.id, 'delivered'],
      [pause.id, 'applied'],
      [resume.id, 'delivered'],
      [resume.id, 'applied'],
    ])
  } finally {
    await runner.close()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})
