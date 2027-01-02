import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { zstdDecompressSync } from 'node:zlib'
import * as Undici from '@effect/platform-node/Undici'
import { Cause, Effect, Exit, Redacted, Result } from 'effect'
import { HttpClient } from 'effect/http'

import { proxyAgentOptions } from '../proxy-http'
import { JevClient, JevClientLive, JevError } from './client'
import { JevFailure, prepareJevRequest } from './contract'
import { JevHttpClientLive } from './http'
import { requestFixture, responseFixture } from './test-support'

await test('sends fresh compressed JSON over a reused Node connection without caching answers', async () => {
  const input = { ...requestFixture, state: 'Volatility Δ'.repeat(100) }
  const expected = Result.getOrThrow(prepareJevRequest(input))
  const uploads: { body: Buffer; encoding?: string | undefined; path?: string | undefined }[] = []
  let connections = 0
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      uploads.push({ body: Buffer.concat(chunks), encoding: request.headers['content-encoding'], path: request.url })
      const reply = responseFixture()
      reply.answers.relevant.noul = uploads.length / 10
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
    })
  })
  server.on('connection', () => {
    connections++
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Local server did not bind a TCP port')
    const replies = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* JevClient
        return [yield* client.evaluate(input, 1000), yield* client.evaluate(input, 1000)]
      }).pipe(
        Effect.provide(JevClientLive(Redacted.make('local-test-key'), 1000)),
        Effect.provide(
          JevHttpClientLive(`http://127.0.0.1:${address.port}`, {
            create: (uri) => new Undici.Client(uri),
            destroy: (dispatcher) => dispatcher.destroy(),
          }),
        ),
      ),
    )
    assert.equal(connections, 1)
    assert.equal(uploads.length, 2)
    for (const upload of uploads) {
      assert.equal(upload.path, '/v1/systemone')
      assert.equal(upload.encoding, 'zstd')
      assert.equal(zstdDecompressSync(upload.body).toString('utf8'), expected.body)
    }
    assert.deepEqual(
      replies.map((reply) => reply.response.answers['relevant']),
      [
        { type: 'noul', noul: 0.1 },
        { type: 'noul', noul: 0.2 },
      ],
    )
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})

await test('routes the fixed TypeSafe endpoint through CONNECT without disclosing its API key to the proxy', async () => {
  const requests: { target: string | undefined; authorization: string | undefined }[] = []
  const proxy = createServer()
  proxy.on('connect', (request, socket) => {
    requests.push({ target: request.url, authorization: request.headers.authorization })
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = proxy.address()
    if (address === null || typeof address === 'string') throw new Error('Proxy did not bind a TCP port')
    const result = await Effect.runPromise(
      JevClient.pipe(
        Effect.flatMap((client) => client.evaluate(requestFixture, 1000)),
        Effect.provide(JevClientLive(Redacted.make('local-test-key'), 1000)),
        Effect.provide(JevHttpClientLive(`http://127.0.0.1:${address.port}`)),
        Effect.result,
      ),
    )
    assert.equal(result._tag, 'Failure')
    if (result._tag === 'Failure') assert.equal(result.failure.failure, JevFailure.Transport)
    assert.deepEqual(requests, [{ target: 'api.typesafe.ai:443', authorization: undefined }])
  } finally {
    await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())))
  }
})

for (const end of ['complete', 'interrupted'] as const)
  await test(`destroys the scoped Jev dispatcher once when ${end}`, async () => {
    let releases = 0
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* HttpClient.HttpClient
        assert.equal(releases, 0)
        if (end === 'interrupted') return yield* Effect.interrupt
      }).pipe(
        Effect.provide(
          JevHttpClientLive('http://127.0.0.1:3128', {
            create: (uri) => new Undici.ProxyAgent({ uri }),
            destroy: async (dispatcher) => {
              releases += 1
              await dispatcher.destroy()
            },
          }),
        ),
      ),
    )
    assert.equal(Exit.isSuccess(exit), end === 'complete')
    assert.equal(releases, 1)
  })

await test('rejects an unsafe proxy before acquiring a dispatcher', async () => {
  let acquired = 0
  const exit = await Effect.runPromiseExit(
    HttpClient.HttpClient.pipe(
      Effect.provide(
        JevHttpClientLive('http://user:secret@proxy.test:3128', {
          create: (uri) => {
            acquired += 1
            return new Undici.ProxyAgent({ uri })
          },
          destroy: (dispatcher) => dispatcher.destroy(),
        }),
      ),
    ),
  )
  assert.equal(acquired, 0)
  assert(Exit.isFailure(exit))
  if (Exit.isFailure(exit)) {
    const cause = Cause.squash(exit.cause)
    assert(cause instanceof JevError)
    assert.equal(cause.failure, JevFailure.Request)
    assert(!JSON.stringify(cause).includes('user:secret'))
  }
})

await test('retains dispatcher acquisition failure in the typed redacted error channel', async () => {
  const cause = new Error('construction failed')
  const exit = await Effect.runPromiseExit(
    HttpClient.HttpClient.pipe(
      Effect.provide(
        JevHttpClientLive('http://127.0.0.1:3128', {
          create: () => {
            throw cause
          },
          destroy: () => Promise.reject(new Error('Unacquired dispatcher must not be released')),
        }),
      ),
    ),
  )
  assert(Exit.isFailure(exit))
  if (Exit.isFailure(exit)) {
    const failure = Cause.squash(exit.cause)
    assert(failure instanceof JevError)
    assert.equal(failure.failure, JevFailure.Transport)
    assert(failure.cause !== undefined)
    assert.equal(Redacted.value(failure.cause), cause)
  }
})

await test('configures warm keep-alive timeouts and caps simultaneous HTTP/1.1 CONNECT tunnels at eight', async () => {
  const options = proxyAgentOptions('http://127.0.0.1:3128')
  assert.equal(options.keepAliveTimeout, 65_000)
  assert.equal(options.keepAliveMaxTimeout, 120_000)
  assert.equal(options.connections, 8)
  assert.equal(options.allowH2, false)
  assert.equal(options.connectTimeout, 4_500)
  assert.equal(typeof options.clientFactory, 'function')

  let activeConnects = 0
  let maxActiveConnects = 0
  let totalConnects = 0
  const proxy = createServer()
  proxy.on('connect', (_request, socket) => {
    totalConnects += 1
    activeConnects += 1
    maxActiveConnects = Math.max(maxActiveConnects, activeConnects)
    setTimeout(() => {
      activeConnects -= 1
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    }, 30)
  })
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = proxy.address()
    if (address === null || typeof address === 'string') throw new Error('Proxy did not bind a TCP port')
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* JevClient
        return yield* Effect.all(
          Array.from({ length: 12 }, () => client.evaluate(requestFixture, 1000).pipe(Effect.result)),
          { concurrency: 'unbounded' },
        )
      }).pipe(
        Effect.provide(JevClientLive(Redacted.make('local-test-key'), 1000)),
        Effect.provide(JevHttpClientLive(`http://127.0.0.1:${address.port}`)),
      ),
    )
    assert.equal(results.length, 12)
    assert.equal(totalConnects, 12)
    assert.equal(maxActiveConnects, 8)
  } finally {
    await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())))
  }
})

await test('bounds stalled HTTP CONNECT responses through clientFactory instead of waiting for Undici defaults', async () => {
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
  try {
    const address = proxy.address()
    if (address === null || typeof address === 'string') throw new Error('Proxy did not bind a TCP port')
    const startedAt = Date.now()
    const result = await Effect.runPromise(
      JevClient.pipe(
        Effect.flatMap((client) => client.evaluate(requestFixture, 10_000)),
        Effect.provide(JevClientLive(Redacted.make('local-test-key'), 10_000)),
        Effect.provide(JevHttpClientLive(`http://127.0.0.1:${address.port}`)),
        Effect.result,
      ),
    )
    const elapsedMs = Date.now() - startedAt
    assert.equal(connectCount, 1)
    assert.equal(result._tag, 'Failure')
    if (result._tag === 'Failure') assert.equal(result.failure.failure, JevFailure.Transport)
    assert(elapsedMs >= 4_000 && elapsedMs < 7_500, `expected CONNECT headersTimeout near 4500ms, got ${elapsedMs}ms`)
  } finally {
    for (const socket of stalledSockets) socket.destroy()
    await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())))
  }
})
