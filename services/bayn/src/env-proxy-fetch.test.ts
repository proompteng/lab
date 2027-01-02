import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { envProxyAgentOptions, envProxyFetchLayer } from './env-proxy-fetch'

describe('envProxyFetchLayer hardening (#18028)', () => {
  test('configures allowH2 false, 4500ms connectTimeout, omits top-level headersTimeout, and bounds CONNECT clientFactory', () => {
    const options = envProxyAgentOptions()
    expect(options.allowH2).toBe(false)
    expect(options.connectTimeout).toBe(4_500)
    expect(options.headersTimeout).toBeUndefined()
    expect(options.keepAliveTimeout).toBe(65_000)
    expect(options.keepAliveMaxTimeout).toBe(120_000)
    expect(options.connections).toBe(8)
    expect(typeof options.clientFactory).toBe('function')
  })

  test('falls back cleanly to globalThis.fetch under Bun', async () => {
    const resolved = await Effect.runPromise(
      Effect.scoped(FetchHttpClient.Fetch.pipe(Effect.provide(envProxyFetchLayer))),
    )
    expect(resolved).toBe(globalThis.fetch)
  })

  test('bounds stalled HTTPS CONNECT at 4500ms without capping slow direct NO_PROXY responses in Node 24', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bayn-env-proxy-node-'))
    try {
      await symlink(join(import.meta.dir, '../node_modules'), join(directory, 'node_modules'), 'dir')
      const entry = join(directory, 'probe.ts')
      await writeFile(
        entry,
        `
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { envProxyAgentOptions, envProxyFetchLayer } from ${JSON.stringify(join(import.meta.dir, './env-proxy-fetch.ts'))}

const main = async () => {
  const options = envProxyAgentOptions()
  assert.equal(options.allowH2, false)
  assert.equal(options.connectTimeout, 4_500)
  assert.equal(options.headersTimeout, undefined)
  assert.equal(typeof options.clientFactory, 'function')

  // 1) Stalled HTTPS CONNECT must fail near 4500ms instead of hanging for Undici's 300s default.
  const stalledSockets = new Set<Duplex>()
  let connectCount = 0
  const proxy = createServer()
  proxy.on('connect', (_request, socket) => {
    connectCount += 1
    stalledSockets.add(socket)
    socket.on('close', () => stalledSockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })

  // 2) Slow direct NO_PROXY HTTP response (> 4500ms headers delay) must NOT be aborted by a top-level headersTimeout.
  const directServer = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('direct-slow-ok')
    }, 4_800)
  })
  await new Promise<void>((resolve, reject) => {
    directServer.once('error', reject)
    directServer.listen(0, '127.0.0.1', resolve)
  })

  try {
    const proxyAddress = proxy.address()
    const directAddress = directServer.address()
    assert(proxyAddress !== null && typeof proxyAddress !== 'string')
    assert(directAddress !== null && typeof directAddress !== 'string')

    process.env.HTTPS_PROXY = \`http://127.0.0.1:\${proxyAddress.port}\`
    process.env.HTTP_PROXY = \`http://127.0.0.1:\${proxyAddress.port}\`
    process.env.NO_PROXY = '127.0.0.1'

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const wrappedFetch = yield* FetchHttpClient.Fetch
          assert.notEqual(wrappedFetch, globalThis.fetch)

          const [directBody, connectOutcome] = yield* Effect.promise(() =>
            Promise.all([
              (async () => {
                const response = await wrappedFetch(\`http://127.0.0.1:\${directAddress.port}/slow-query\`)
                assert.equal(response.status, 200)
                return response.text()
              })(),
              (async () => {
                const startedAt = Date.now()
                try {
                  await wrappedFetch('https://stalled-connect.example.invalid/ping')
                  return { failed: false, elapsedMs: Date.now() - startedAt }
                } catch {
                  return { failed: true, elapsedMs: Date.now() - startedAt }
                }
              })(),
            ]),
          )
          return { directBody, ...connectOutcome }
        }).pipe(Effect.provide(envProxyFetchLayer)),
      ),
    )

    assert.equal(outcome.directBody, 'direct-slow-ok')
    assert.equal(outcome.failed, true)
    assert.equal(connectCount, 1)
    assert(outcome.elapsedMs >= 4_000 && outcome.elapsedMs < 7_500, \`expected CONNECT timeout near 4500ms, got \${outcome.elapsedMs}ms\`)
    process.stdout.write(JSON.stringify({ status: 'OK', directBody: outcome.directBody, connectCount, elapsedMs: outcome.elapsedMs }))
  } finally {
    for (const socket of stalledSockets) socket.destroy()
    await Promise.all([
      new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve()))),
      new Promise<void>((resolve, reject) => directServer.close((error) => (error ? reject(error) : resolve()))),
    ])
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        target: 'node',
        outdir: directory,
        naming: 'probe.mjs',
        external: ['tigerbeetle-node', '@platformatic/kafka'],
      })
      if (!built.success) throw new AggregateError(built.logs, 'envProxyFetchLayer Node probe failed to compile')
      const child = Bun.spawn(['node', join(directory, 'probe.mjs')], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
        killSignal: 'SIGKILL',
      })
      try {
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
        const parsed = JSON.parse(stdout) as {
          status: string
          directBody: string
          connectCount: number
          elapsedMs: number
        }
        expect(parsed.status).toBe('OK')
        expect(parsed.directBody).toBe('direct-slow-ok')
        expect(parsed.connectCount).toBe(1)
        expect(parsed.elapsedMs).toBeGreaterThanOrEqual(4_000)
        expect(parsed.elapsedMs).toBeLessThan(7_500)
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
        await child.exited
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 20_000)
})
