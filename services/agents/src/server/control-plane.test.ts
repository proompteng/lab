import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('crossws/adapters/bun', () => ({
  default: vi.fn(() => ({
    handleUpgrade: vi.fn(async () => null),
    websocket: {},
  })),
}))

import { resetAgentsV1RuntimeForTests } from './v1/runtime'
import { createAgentsControlPlaneRuntime } from './control-plane'
import { recordAgentRunOutcome, __private as metricsTest } from './metrics'

const previousEnv = {
  AGENTS_CONTROLLER_ENABLED: process.env.AGENTS_CONTROLLER_ENABLED,
  AGENTS_PROMETHEUS_METRICS_ENABLED: process.env.AGENTS_PROMETHEUS_METRICS_ENABLED,
  AGENTS_MIGRATIONS: process.env.AGENTS_MIGRATIONS,
  DATABASE_URL: process.env.DATABASE_URL,
}

afterEach(() => {
  resetAgentsV1RuntimeForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
})

describe('Agents control-plane runtime', () => {
  it('exposes Prometheus text on /metrics when enabled', async () => {
    process.env.AGENTS_PROMETHEUS_METRICS_ENABLED = 'true'
    try {
      recordAgentRunOutcome('Succeeded', { runtime: 'job' })
      const runtime = await createAgentsControlPlaneRuntime({ routeModules: [] })
      const response = await runtime.handleHttpRequest(new Request('http://agents.test/metrics'))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/plain')
      expect(await response.text()).toContain('agents_agent_run_outcomes_total{outcome="Succeeded",runtime="job"} 1')
    } finally {
      metricsTest.resetMetricsForTest()
    }
  })
  it('registers the exact-note read route in the production runtime', async () => {
    process.env.AGENTS_CONTROLLER_ENABLED = '0'
    const runtime = await createAgentsControlPlaneRuntime()
    const response = await runtime.handleHttpRequest(new Request('http://agents.test/v1/memory-notes/invalid'))
    expect(response.status).toBe(400)
    expect(await response.json()).toHaveProperty('error', 'id must be a UUID.')
  })
  it.each(['/v1/context', '/v1/memory-notes/retire'])('registers %s in the production route list', async (path) => {
    process.env.AGENTS_CONTROLLER_ENABLED = '0'
    const runtime = await createAgentsControlPlaneRuntime()
    const response = await runtime.handleHttpRequest(
      new Request(`http://agents.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toHaveProperty('error', expect.any(String))
  })

  it('serves verified code with an unavailable-memory state through the production runtime', async () => {
    process.env.AGENTS_CONTROLLER_ENABLED = '0'
    delete process.env.DATABASE_URL
    const commit = 'a'.repeat(40)
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        ok: true,
        indexHealth: { status: 'ok', indexedCommit: commit },
        items: [],
      }),
    )
    try {
      const runtime = await createAgentsControlPlaneRuntime()
      const response = await runtime.handleHttpRequest(
        new Request('http://agents.test/v1/context', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'memory tools', expectedCommit: commit }),
        }),
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        snapshotVerified: true,
        code: { state: 'ready' },
        memory: { state: 'unavailable' },
      })
    } finally {
      fetcher.mockRestore()
    }
  })

  it('serves health from the Agents runtime without external route modules', async () => {
    process.env.AGENTS_CONTROLLER_ENABLED = '0'
    const runtime = await createAgentsControlPlaneRuntime()

    const response = await runtime.handleHttpRequest(new Request('http://agents.test/health'))
    const body = (await response.json()) as { status: string; service: string }

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ status: 'ok', service: 'agents' })
  })

  it('routes steering HTTP requests and requires authentication before Kubernetes access', async () => {
    process.env.AGENTS_CONTROLLER_ENABLED = '0'
    const runtime = await createAgentsControlPlaneRuntime()
    const prefix = 'http://agents.test/v1/agent-runs/demo'
    const id = crypto.randomUUID()
    for (const [method, path] of [
      ['POST', '/steer'],
      ['GET', '/steering'],
      ['POST', '/steering/' + id + '/ack'],
    ]) {
      const response = await runtime.handleHttpRequest(new Request(prefix + path, { method }))
      expect(response.status).toBe(401)
    }
  })

  it('serves v1 AgentRun routes through configured Agents dependencies', async () => {
    process.env.AGENTS_CONTROLLER_ENABLED = '0'
    delete process.env.DATABASE_URL
    process.env.AGENTS_MIGRATIONS = 'skip'
    const runtime = await createAgentsControlPlaneRuntime()

    const response = await runtime.handleHttpRequest(new Request('http://agents.test/v1/agent-runs?agentName=demo'))
    const body = (await response.json()) as { error?: string }

    expect(response.status).toBe(503)
    expect(body.error).toContain('DATABASE_URL is required for Agents primitives storage')
  })
})
