import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import type { AgentRunSteeringDirective, SteeringAck } from '../steering/schema'
import { createRunnerSteering, createSteeringTransport } from './steering'
import { RUNNER_TOOLS_EXECUTE_PATH } from './tools-transport'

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

it('routes durable steering acks through agent-run-tools with lost-response recovery and fails closed on indeterminate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'steering-durable-tools-'))
  const tokenPath = join(dir, 'token')
  const directiveId = crypto.randomUUID()
  const directive: AgentRunSteeringDirective = {
    id: directiveId,
    mode: 'steer',
    message: 'Apply fix cleanly',
    seq: 1,
    status: 'queued',
    createdAt: new Date().toISOString(),
    sender: 'supervisor',
  }
  const seenRequests: Array<{ pathname: string; body: Record<string, unknown> | null; headers: Headers }> = []
  let executeAttempts = 0
  let applySideEffects = 0

  try {
    await writeFile(tokenPath, 'durable-runner-jwt\n', 'utf8')
    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const parsedUrl = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
      seenRequests.push({ pathname: parsedUrl.pathname, body, headers })

      if (parsedUrl.pathname === RUNNER_TOOLS_EXECUTE_PATH) {
        executeAttempts += 1
        const opId = String(body?.operationId ?? '')
        if (opId.endsWith(':delivered')) {
          if (executeAttempts === 1) {
            applySideEffects += 1
            throw new TypeError('connection reset after commit')
          }
          return Response.json({
            outcome: 'succeeded',
            replayed: true,
            receipt: { operationId: opId, state: 'succeeded' },
            resultRef: {
              refId: 'opres_0123456789abcdef0123456789abcdef01234567',
              sha256: 'a'.repeat(64),
              bytes: 128,
              contentType: 'application/json',
              verifiedReadback: true,
            },
            result: { directive: { ...directive, status: 'delivered' } },
          })
        }
        return Response.json(
          {
            outcome: 'indeterminate',
            replayed: true,
            receipt: { operationId: opId, state: 'indeterminate' },
            error: {
              code: 'indeterminate_outcome',
              message: 'Previous attempt was lost while write operation was in flight',
              reason: 'attempt_lost_while_in_flight',
            },
          },
          { status: 409 },
        )
      }
      return Response.json({ directives: [directive] })
    }) as typeof fetch

    const transport = createSteeringTransport(
      {
        AGENTS_STEERING_RUNNER_URL: 'http://runner.test:8091',
        AGENTS_STEERING_TOKEN_PATH: tokenPath,
        AGENT_RUN_NAME: 'durable-run',
        AGENT_RUN_NAMESPACE: 'agents',
        AGENT_RUN_UID: 'run-uid-1',
        AGENTS_DURABLE_WORKSPACE_UID: 'ws-uid-1',
        AGENTS_DURABLE_ATTEMPT_GENERATION: '2',
      },
      { fetch: fetchMock, retryDelayMs: 0 },
    )!

    const controller = new AbortController()
    const listed = await transport.list(0, controller.signal)
    expect(listed).toHaveLength(1)
    expect(seenRequests[0]?.headers.get('x-agent-run-workspace-uid')).toBe('ws-uid-1')
    expect(seenRequests[0]?.headers.get('x-agent-run-attempt-generation')).toBe('2')

    const acked = await transport.ack(directiveId, { status: 'delivered' }, controller.signal)
    expect(acked.status).toBe('delivered')
    expect(applySideEffects).toBe(1)
    expect(executeAttempts).toBe(2)
    expect(seenRequests[1]?.pathname).toBe(RUNNER_TOOLS_EXECUTE_PATH)
    expect(seenRequests[2]?.pathname).toBe(RUNNER_TOOLS_EXECUTE_PATH)
    expect(seenRequests[1]?.body).toEqual(seenRequests[2]?.body)
    expect(seenRequests[1]?.body).toMatchObject({
      operationId: `steering-ack:${directiveId}:delivered`,
      logicalStepId: `steering-ack:${directiveId}`,
      operation: 'steering.ack',
      workspaceUid: 'ws-uid-1',
      attemptGeneration: 2,
    })

    // Indeterminate 409 must fail closed immediately without retrying.
    await expect(transport.ack(directiveId, { status: 'applied' }, controller.signal)).rejects.toMatchObject({
      status: 409,
      code: 'indeterminate_outcome',
    })
    expect(executeAttempts).toBe(3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
