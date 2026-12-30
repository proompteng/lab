import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBoundedAppCheckRunner, listApprovedChecksForApplication } from './checks'

describe('Bounded internal application checks', () => {
  let server: Server
  let baseUrl: string
  let mode: 'healthy' | 'bad_dim' | 'redirect' | 'oversized' | 'leak_error' = 'healthy'

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (mode === 'redirect') {
        res.writeHead(302, { location: 'https://evil.example.com/ssrf' }).end()
        return
      }
      if (mode === 'oversized') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(200 * 1024))
        return
      }
      if (mode === 'leak_error') {
        res.writeHead(500, { 'content-type': 'text/plain' }).end('upstream failure Bearer supersecrettoken1234567890')
        return
      }
      if (path === '/readyz' || path === '/health' || path === '/ready' || path === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }))
        return
      }
      if (path === '/v1/models') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data: [{ id: 'qwen3-embedding-saigak:8b' }] }))
        return
      }
      if (path === '/v1/embeddings') {
        const vector = Array.from({ length: mode === 'bad_dim' ? 4096 : 1024 }, (_, idx) => (idx + 1) * 0.001)
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data: [{ object: 'embedding', index: 0, embedding: vector }] }))
        return
      }
      if (path === '/metrics') {
        res
          .writeHead(200, { 'content-type': 'text/plain' })
          .end(
            'saigak_embedding_requests_total{class="interactive",outcome="ok"} 5\nsaigak_embedding_cache_hits_total{kind="prefix"} 2\n',
          )
        return
      }
      res.writeHead(404).end('not found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('passes all approved Saigak and Agents checks against healthy internal services', async () => {
    mode = 'healthy'
    const saigakIds = listApprovedChecksForApplication('saigak').map((check) => check.id)
    const agentsIds = listApprovedChecksForApplication('agents').map((check) => check.id)
    const overrides = Object.fromEntries([...saigakIds, ...agentsIds].map((id) => [id, baseUrl]))
    const runner = createBoundedAppCheckRunner({ testBaseUrlOverrides: overrides })

    const saigakResults = await runner.runChecks('saigak', saigakIds, AbortSignal.timeout(10_000))
    expect(saigakResults).toHaveLength(5)
    expect(saigakResults.every((result) => result.status === 'passed')).toBe(true)

    const agentsResults = await runner.runChecks('agents', agentsIds, AbortSignal.timeout(10_000))
    expect(agentsResults).toHaveLength(5)
    expect(agentsResults.every((result) => result.status === 'passed')).toBe(true)
  })

  it('fails closed on wrong Saigak embedding dimension, redirects, oversized bodies, and unknown check IDs', async () => {
    const runner = createBoundedAppCheckRunner({
      testBaseUrlOverrides: {
        saigak_interactive_embedding_smoke: baseUrl,
        saigak_readyz_default: baseUrl,
      },
    })

    mode = 'bad_dim'
    const badDim = await runner.runChecks('saigak', ['saigak_interactive_embedding_smoke'], AbortSignal.timeout(10_000))
    expect(badDim[0]?.status).toBe('failed')
    expect(badDim[0]?.summary).toContain('length=4096')

    mode = 'redirect'
    const redirected = await runner.runChecks('saigak', ['saigak_readyz_default'], AbortSignal.timeout(10_000))
    expect(redirected[0]?.status).toBe('failed')

    mode = 'oversized'
    const oversized = await runner.runChecks('saigak', ['saigak_readyz_default'], AbortSignal.timeout(10_000))
    expect(oversized[0]?.status).toBe('failed')
    expect(oversized[0]?.summary).toContain('exceeded')

    await expect(
      runner.runChecks('saigak', ['http://evil.example.com/check'], AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/not in the approved catalog/)
  })

  it('rejects non-internal URL overrides even if misconfigured', async () => {
    const runner = createBoundedAppCheckRunner({
      testBaseUrlOverrides: {
        saigak_readyz_default: 'https://external.example.com',
      },
    })
    await expect(runner.runChecks('saigak', ['saigak_readyz_default'], AbortSignal.timeout(5_000))).rejects.toThrow(
      /non-internal destination/,
    )
  })
})
