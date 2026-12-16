import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { NodeHttpClient } from '@effect/platform-node'
import * as Undici from '@effect/platform-node/Undici'
import { Effect, Logger, Redacted, Result } from 'effect'

import { brokerTransportInterceptor, withBrokerTransportDiagnostics } from '../broker/alpaca/transport-diagnostics'
import { OrderCollection } from '../broker/alpaca/model'
import { alpacaHttpLayer, make } from '../broker/alpaca/http'
import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../broker/connection'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'

const agent = new Undici.MockAgent()
agent.disableNetConnect()
agent.get('https://broker.invalid').intercept({ path: '/private', method: 'GET' }).reply(200, { ok: true })
try {
  await Effect.runPromise(
    Effect.gen(function* () {
      const span = yield* Effect.currentSpan
      const client = yield* NodeHttpClient.makeUndici
      const response = yield* client
        .get('https://broker.invalid/private')
        .pipe(withBrokerTransportDiagnostics('account'))
      assert.equal(response.status, 200)
      assert.deepEqual(yield* response.json, { ok: true })
      assert.equal(span.attributes.get('broker.transport.phase'), 'headers_received')
      assert.equal(span.attributes.get('broker.transport.attempts'), 1)
      assert.equal(span.attributes.get('broker.transport.started'), 1)
    }).pipe(
      Effect.withSpan('node-transport'),
      Effect.provideService(NodeHttpClient.Dispatcher, agent.compose(brokerTransportInterceptor)),
      Effect.provide(Logger.layer([])),
    ),
  )
  agent.assertNoPendingInterceptors()
  const brokerAgent = new Undici.MockAgent()
  brokerAgent.disableNetConnect()
  brokerAgent
    .get(alpacaSandboxBaseUrl)
    .intercept({ path: '/v2/account/configurations', method: 'GET' })
    .reply(200, { fractional_trading: true }, { headers: { 'x-request-id': 'private-request-id' } })
  brokerAgent
    .get(alpacaSandboxBaseUrl)
    .intercept({
      path: '/v2/orders?nested=true&status=all&limit=500',
      method: 'GET',
      headers: { 'accept-encoding': 'gzip' },
    })
    .reply(200, gzipSync('[]'), { headers: { 'x-request-id': 'compressed-orders', 'content-encoding': 'gzip' } })
  const connection = Result.getOrThrow(
    decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: alpacaSandboxBaseUrl,
      expectedAccountId: 'e6fe16f3-64a4-4921-8928-cadf02f92f98',
      key: Redacted.make('private-key'),
      secret: Redacted.make('private-secret'),
      proxyUrl: 'http://proxy.invalid:3128',
      operationTimeoutMs: 1000,
      retryAttempts: 0,
    }),
  )
  let destroyed = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const result = yield* broker.accountConfiguration
        assert.equal(result.value.fractionalTrading, true)
        const orders = yield* broker.orders({ status: OrderCollection.All, limit: 500 })
        assert.deepEqual(orders.value, [])
        assert.equal(orders.evidence.requestId, 'compressed-orders')
        assert.equal(destroyed, 0)
      }).pipe(
        Effect.provide(
          alpacaHttpLayer(connection, {
            create: () => brokerAgent,
            destroy: async (dispatcher) => {
              destroyed++
              await dispatcher.close()
            },
          }),
        ),
        Effect.provide(Logger.layer([])),
      ),
    ),
  )
  assert.equal(destroyed, 1)
  brokerAgent.assertNoPendingInterceptors()
  // A cancelled read can leave the Undici pool waiting for the first TLS handshake.
  const proxy = createServer()
  const pending = new Set<Duplex>()
  let tunnels = 0
  proxy.on('connect', (_request, socket) => {
    tunnels++
    pending.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => pending.delete(socket))
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    const address = proxy.address()
    assert.ok(address && typeof address === 'object')
    const calendar = {
      ...connection,
      operationTimeoutMs: 7500,
      retryAttempts: 1,
      proxyUrl: `http://127.0.0.1:${address.port}`,
    }
    const recovered = new Undici.MockAgent()
    recovered.disableNetConnect()
    recovered
      .get(alpacaSandboxBaseUrl)
      .intercept({
        path: '/v2/calendar?start=2026-11-06&end=2026-11-06&date_type=TRADING',
        method: 'GET',
      })
      .reply(
        200,
        [{ date: '2026-11-06', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' }],
        { headers: { 'x-request-id': 'calendar-recovered' } },
      )
      .times(2)
    recovered
      .get(alpacaSandboxBaseUrl)
      .intercept({ path: '/v2/account', method: 'GET' })
      .reply(
        200,
        {
          id: connection.expectedAccountId,
          account_number: '010203ABCD',
          status: 'ACTIVE',
          currency: 'USD',
          cash: '10000',
          equity: '10000',
          last_equity: '10000',
          buying_power: '10000',
          options_buying_power: '0',
          account_blocked: false,
          trading_blocked: false,
          trade_suspended_by_user: false,
        },
        { headers: { 'x-request-id': 'account-recovered' } },
      )
    let created = 0
    let released = 0
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const broker = yield* make(calendar)
        const read = broker.marketCalendar({ start: '2026-11-06', end: '2026-11-06' })
        assert.equal((yield* read).evidence.requestId, 'calendar-recovered')
        assert.equal(released, 0)
        const [session, account] = yield* Effect.all([read, broker.account], { concurrency: 2 })
        assert.equal(account.evidence.requestId, 'account-recovered')
        return session
      }).pipe(
        Effect.provide(
          alpacaHttpLayer(calendar, {
            create: (url) => {
              assert.equal(url.origin, calendar.proxyUrl)
              return ++created === 1 ? new Undici.ProxyAgent({ uri: url.toString() }) : recovered
            },
            destroy: async (dispatcher) => {
              released++
              for (const socket of pending) socket.destroy()
              if (dispatcher === recovered) await recovered.close()
              else await dispatcher.destroy()
            },
          }),
        ),
        Effect.provide(Logger.layer([])),
      ),
    )
    assert.equal(result.evidence.requestId, 'calendar-recovered')
    assert.equal(tunnels, 1)
    assert.equal(created, 2)
    assert.equal(released, 2)
    recovered.assertNoPendingInterceptors()
  } finally {
    for (const socket of pending) socket.destroy()
    proxy.close()
  }
  process.stdout.write('broker transport node passed\n')
} finally {
  await agent.close()
}
