import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as Undici from '@effect/platform-node/Undici'
import { Effect, Logger, Redacted, Result } from 'effect'

import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../connection'
import { BrokerEnvironment, BrokerProvider } from '../identity'
import { BrokerReadError, BrokerReadErrorKind } from './failures'
import { alpacaHttpLayer, alpacaProxyAgentOptions, alpacaProxyConnectTimeoutMs, make } from './http'

const testKey = 'paper-key-proxy-outage-test'
const testSecret = 'paper-secret-proxy-outage-test'
const expectedAccountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'

const createEphemeralTlsCert = () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-alpaca-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=paper-api.alpaca.markets',
      '-addext',
      'subjectAltName=DNS:paper-api.alpaca.markets',
    ],
    { stdio: 'ignore' },
  )
  return {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const listen = async (server: {
  listen: (port: number, host: string, cb: () => void) => void
  address: () => unknown
}) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { readonly port: number }
  return address.port
}

const closeServer = (server: { close: (cb: () => void) => void }) =>
  new Promise<void>((resolve) => server.close(() => resolve()))

const makeConnection = (proxyUrl: string, retryAttempts: number, operationTimeoutMs = 30_000) =>
  Result.getOrThrow(
    decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: alpacaSandboxBaseUrl,
      expectedAccountId,
      key: Redacted.make(testKey),
      secret: Redacted.make(testSecret),
      proxyUrl,
      operationTimeoutMs,
      retryAttempts,
    }),
  )

type ProxyMode = '503' | 'blackhole' | 'forward'

await test('real Undici ProxyAgent fails closed on Squid-style 503 CONNECT, recovers cleanly, and bounds blackholed CONNECT', async () => {
  const tls = createEphemeralTlsCert()
  let upstreamRequests = 0
  const upstream = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    upstreamRequests += 1
    assert.equal(req.headers['apca-api-key-id'], testKey)
    assert.equal(req.headers['apca-api-secret-key'], testSecret)
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-request-id': `alpaca-ok-${upstreamRequests}`,
    })
    res.end('{"fractional_trading":true,"no_shorting":false}')
  })
  const upstreamPort = await listen(upstream)

  let mode: ProxyMode = '503'
  const connectSeen: { target: string | undefined; hasAuth: boolean }[] = []
  const openSockets = new Set<Socket>()
  const proxy = createServer()
  proxy.on('connection', (socket) => {
    openSockets.add(socket)
    socket.on('close', () => openSockets.delete(socket))
  })
  proxy.on('connect', (req, clientSocket, head) => {
    connectSeen.push({
      target: req.url,
      hasAuth:
        req.headers['apca-api-key-id'] !== undefined ||
        req.headers['apca-api-secret-key'] !== undefined ||
        req.headers.authorization !== undefined,
    })
    if (mode === '503') {
      clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    if (mode === 'blackhole') {
      // Simulate Squid/upstream stalling without answering CONNECT.
      return
    }
    const targetSocket = connect(upstreamPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) targetSocket.write(head)
      targetSocket.pipe(clientSocket)
      clientSocket.pipe(targetSocket)
    })
    targetSocket.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => targetSocket.destroy())
  })
  const proxyPort = await listen(proxy)
  const proxyUrl = `http://127.0.0.1:${proxyPort}`

  const observedOptions: Undici.ProxyAgent.Options[] = []
  const deps = {
    create: (url: URL) => {
      const opts = alpacaProxyAgentOptions(url)
      observedOptions.push(opts)
      return new Undici.ProxyAgent({ ...opts, requestTls: { ca: tls.cert } })
    },
    destroy: (dispatcher: Undici.Dispatcher) => dispatcher.destroy(),
  }

  try {
    // 1. Proxy returns 503 on CONNECT (no fallback, no credential leak, retryable Transport error).
    const conn = makeConnection(proxyUrl, 0)
    const outageResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make(conn)
          return yield* broker.accountConfiguration.pipe(Effect.result)
        }).pipe(Effect.provide(alpacaHttpLayer(conn, deps)), Effect.provide(Logger.layer([]))),
      ),
    )
    assert.equal(outageResult._tag, 'Failure')
    assert(outageResult.failure instanceof BrokerReadError)
    assert.equal(outageResult.failure.kind, BrokerReadErrorKind.Transport)
    assert.equal(outageResult.failure.retryable, true)
    assert(!outageResult.failure.message.includes(testKey))
    assert(!outageResult.failure.message.includes(testSecret))
    assert.equal(upstreamRequests, 0)
    assert.equal(observedOptions[0]?.allowH2, false)
    assert.equal(observedOptions[0]?.connections, 16)
    assert.equal(typeof observedOptions[0]?.clientFactory, 'function')
    const connectPool = observedOptions[0]!.clientFactory!(new URL(proxyUrl), {})
    try {
      assert(connectPool instanceof Undici.Pool)
    } finally {
      await connectPool.destroy()
    }
    assert.equal(observedOptions[0]?.connectTimeout, alpacaProxyConnectTimeoutMs)
    assert.deepEqual(connectSeen, [{ target: 'paper-api.alpaca.markets:443', hasAuth: false }])

    // 2. Proxy restores forwarding -> next read succeeds immediately with valid evidence.
    mode = 'forward'
    const recovered = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make(conn)
          const first = yield* broker.accountConfiguration
          const second = yield* broker.accountConfiguration
          return { first, second }
        }).pipe(Effect.provide(alpacaHttpLayer(conn, deps)), Effect.provide(Logger.layer([]))),
      ),
    )
    assert.equal(recovered.first.value.noShorting, false)
    assert.equal(recovered.first.evidence.status, 200)
    assert.equal(recovered.first.evidence.requestId, 'alpaca-ok-1')
    assert.match(recovered.first.evidence.contentHash, /^[a-f0-9]{64}$/)
    assert.equal(recovered.second.evidence.requestId, 'alpaca-ok-2')

    // 3. Proxy blackholes CONNECT -> bounded below Undici's 10s default per attempt and recovers on fresh attempt.
    mode = 'blackhole'
    const retryConn = makeConnection(proxyUrl, 1, 12_000)
    const blackholeResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make(retryConn)
          const firstStarted = performance.now()
          const first = yield* broker.accountConfiguration.pipe(Effect.result)
          const firstElapsedMs = performance.now() - firstStarted
          mode = 'forward'
          const secondStarted = performance.now()
          const second = yield* broker.accountConfiguration
          const secondElapsedMs = performance.now() - secondStarted
          return { first, firstElapsedMs, second, secondElapsedMs }
        }).pipe(Effect.provide(alpacaHttpLayer(retryConn, deps)), Effect.provide(Logger.layer([]))),
      ),
    )
    assert.equal(blackholeResult.first._tag, 'Failure')
    if (blackholeResult.first._tag === 'Failure') {
      assert.equal(blackholeResult.first.failure.kind, BrokerReadErrorKind.Transport)
      assert.equal(blackholeResult.first.failure.retryable, true)
    }
    assert(
      blackholeResult.firstElapsedMs < 11_500,
      `expected 2x5s blackhole failure under 11.5s, got ${blackholeResult.firstElapsedMs}ms`,
    )
    assert(
      blackholeResult.secondElapsedMs < 6_500,
      `expected post-blackhole recovery under 6.5s, got ${blackholeResult.secondElapsedMs}ms`,
    )
    assert.equal(blackholeResult.second.evidence.status, 200)
    assert.equal(blackholeResult.second.evidence.requestId, 'alpaca-ok-3')
  } finally {
    for (const socket of openSockets) socket.destroy()
    await Promise.all([closeServer(proxy), closeServer(upstream)])
    tls.cleanup()
  }
})
