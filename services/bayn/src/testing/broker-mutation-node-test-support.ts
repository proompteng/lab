import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'

import * as Undici from '@effect/platform-node/Undici'
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Redacted, References, Result, Tracer } from 'effect'
import { HttpClient } from 'effect/http'

import { makeMutation } from '../broker/alpaca-mutations/interpreter'
import { MutationFailure, MutationOperation, type BrokerMutationError } from '../broker/alpaca-mutations/model'
import { alpacaHttpLayer } from '../broker/alpaca/http'
import { type BrokerReadShape, type ReadPreflight } from '../broker/alpaca/model'
import { contractAccountStatusToAlpaca } from '../broker/alpaca/wire-adapters'
import { AccountStatus } from '../execution/contracts'
import { type BrokerSessionShape } from '../broker/alpaca/session'
import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../broker/connection'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'
import type { ExecutionBuild } from '../build'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  type ExecutionStrategyIdentity,
} from '../execution/authority'
import { IntentState, MutationOutcome, OrderSide, OrderType, TimeInForce, type Intent } from '../execution/contracts'
import {
  makeEventResult,
  makeMutationExecutionBuildAttributionResult,
  matchedMutationExecutionBuild,
  mutationIdResult,
  verifyMutationEventWithExecutionBuild,
} from '../execution/mutations/decisions'
import { MutationEventType } from '../execution/mutations/model'
import { canonicalHashV1Result } from '../hash'
import { ObservedStageOutcome, observedStageOutcomeAttribute, traceResourceAttributes } from '../telemetry'

const derLength = (length: number): Buffer =>
  length < 0x80
    ? Buffer.from([length])
    : length < 0x100
      ? Buffer.from([0x81, length])
      : Buffer.from([0x82, (length >> 8) & 0xff, length & 0xff])

const der = (tag: number, ...parts: readonly Buffer[]): Buffer => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body])
}

const derSeq = (...parts: readonly Buffer[]): Buffer => der(0x30, ...parts)
const derSet = (...parts: readonly Buffer[]): Buffer => der(0x31, ...parts)
const derInt = (bytes: Buffer): Buffer =>
  der(0x02, (bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes)
const derOid = (bytes: readonly number[]): Buffer => der(0x06, Buffer.from(bytes))
const derBitString = (bytes: Buffer): Buffer => der(0x03, Buffer.from([0]), bytes)
const derOctetString = (bytes: Buffer): Buffer => der(0x04, bytes)
const derUtcTime = (value: string): Buffer => der(0x17, Buffer.from(value, 'ascii'))

const createEphemeralLoopbackTls = (hostname: string): { readonly key: string; readonly cert: string } => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const ecdsaSha256 = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]))
  const subject = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), der(0x0c, Buffer.from(hostname, 'utf8')))))
  const basicConstraints = derSeq(
    derOid([0x55, 0x1d, 0x13]),
    Buffer.from([0x01, 0x01, 0xff]),
    derOctetString(derSeq(Buffer.from([0x01, 0x01, 0xff]))),
  )
  const subjectAltName = derSeq(
    derOid([0x55, 0x1d, 0x11]),
    derOctetString(derSeq(der(0x82, Buffer.from(hostname, 'ascii')))),
  )
  const tbs = derSeq(
    der(0xa0, derInt(Buffer.from([2]))),
    derInt(Buffer.from([1])),
    ecdsaSha256,
    subject,
    derSeq(derUtcTime('200101000000Z'), derUtcTime('400101000000Z')),
    subject,
    spki,
    der(0xa3, derSeq(basicConstraints, subjectAltName)),
  )
  const signature = sign('sha256', tbs, privateKey)
  const certDer = derSeq(tbs, ecdsaSha256, derBitString(signature))
  const base64 =
    certDer
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? ''
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
  }
}

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const orderId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const assetId = 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415'
const authorityGenerationHash = 'f'.repeat(64)
const strategyIdentity: ExecutionStrategyIdentity = {
  name: 'risk-balanced-trend',
  behaviorHash: '8'.repeat(64),
  parameterHash: '9'.repeat(64),
  parameterSchemaVersion: 'bayn.risk-balanced-trend.protocol.v4',
}

const intent: Intent = {
  schemaVersion: 'bayn.execution-intent.v5',
  intentId: 'a'.repeat(64),
  authorityGenerationHash,
  riskDecisionId: 'b'.repeat(64),
  strategyName: strategyIdentity.name,
  cycleId: 'c'.repeat(64),
  decisionHash: 'd'.repeat(64),
  policyHash: 'e'.repeat(64),
  accountId,
  clientOrderId: `b1_${'A'.repeat(43)}`,
  symbol: 'AMD',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1250000000',
  notionalLimitMicros: '200000000',
  limitPriceMicros: '160000000',
  state: IntentState.IoStarted,
  createdAt: '2026-07-22T12:00:00.000Z',
}

const orderResponse = {
  id: orderId,
  client_order_id: intent.clientOrderId,
  created_at: '2026-07-22T12:00:01.100Z',
  updated_at: '2026-07-22T12:00:01.100Z',
  submitted_at: '2026-07-22T12:00:01.000Z',
  filled_at: null,
  expired_at: null,
  canceled_at: null,
  failed_at: null,
  replaced_at: null,
  replaced_by: null,
  replaces: null,
  asset_id: assetId,
  symbol: intent.symbol,
  asset_class: 'us_equity',
  notional: null,
  qty: '1.25',
  filled_qty: '0',
  filled_avg_price: null,
  order_class: '',
  order_type: 'limit',
  type: 'limit',
  side: 'buy',
  time_in_force: 'day',
  limit_price: '160',
  stop_price: null,
  status: 'accepted',
  extended_hours: true,
  legs: null,
  trail_percent: null,
  trail_price: null,
  hwm: null,
}

const preflight: ReadPreflight = {
  provider: BrokerProvider.Alpaca,
  environment: BrokerEnvironment.Sandbox,
  baseUrl: alpacaSandboxBaseUrl,
  accountId,
  accountStatus: contractAccountStatusToAlpaca(AccountStatus.Active),
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  accountHash: '1'.repeat(64),
  fractionalTrading: true,
  accountConfigurationHash: '2'.repeat(64),
  positionCount: 0,
  positionsHash: '3'.repeat(64),
  openOrderCount: 0,
  recentOrderCount: 0,
  ordersHash: '4'.repeat(64),
  fillCount: 0,
  fillsHash: '5'.repeat(64),
  orderById: 'NOT_FOUND',
  orderByClientId: 'NOT_FOUND',
}

const unexpectedRead = <A>(label: string): Effect.Effect<A> => Effect.die(new Error(`unexpected ${label}`))

const tls = createEphemeralLoopbackTls('paper-api.alpaca.markets')
const openSockets = new Set<Duplex>()
const trackSocket = (socket: Duplex) => {
  openSockets.add(socket)
  socket.on('close', () => openSockets.delete(socket))
}

type BrokerResponder = (req: IncomingMessage, res: ServerResponse) => void
let currentResponder: BrokerResponder = (_req, res) => {
  res.writeHead(500).end('unconfigured responder')
}
const receivedRequests: Array<{ readonly method: string; readonly url: string }> = []

const brokerServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
  receivedRequests.push({ method: req.method ?? '', url: req.url ?? '' })
  req.resume()
  req.on('end', () => currentResponder(req, res))
})
brokerServer.on('connection', trackSocket)

let withholdConnect = false
let proxyConnects = 0
const proxyServer = createHttpServer()
proxyServer.on('connection', trackSocket)
proxyServer.on('connect', (req, clientSocket, head) => {
  proxyConnects++
  trackSocket(clientSocket)
  assert.equal(req.url, 'paper-api.alpaca.markets:443')
  if (withholdConnect) return
  const brokerAddress = brokerServer.address()
  assert(brokerAddress && typeof brokerAddress !== 'string')
  const upstream = connect(brokerAddress.port, '127.0.0.1', () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    upstream.pipe(clientSocket)
    clientSocket.pipe(upstream)
  })
  trackSocket(upstream)
  upstream.on('error', () => clientSocket.destroy())
  clientSocket.on('error', () => upstream.destroy())
})

await new Promise<void>((resolve) => brokerServer.listen(0, '127.0.0.1', resolve))
await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))

const proxyAddress = proxyServer.address()
assert(proxyAddress && typeof proxyAddress !== 'string')
const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`

const makeConnection = (operationTimeoutMs = 2_000) =>
  Result.getOrThrow(
    decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: alpacaSandboxBaseUrl,
      expectedAccountId: accountId,
      key: Redacted.make('fixture-key'),
      secret: Redacted.make('fixture-secret'),
      proxyUrl,
      operationTimeoutMs,
      retryAttempts: 0,
    }),
  )

const makeSession = (
  connection: ReturnType<typeof makeConnection>,
  invalidate: (phase: 'begin' | 'end') => Effect.Effect<void> = () => Effect.void,
): BrokerSessionShape => {
  const baseRead: BrokerReadShape = {
    account: unexpectedRead('account'),
    accountConfiguration: unexpectedRead('accountConfiguration'),
    assetBySymbol: () => unexpectedRead('assetBySymbol'),
    positions: unexpectedRead('positions'),
    orders: () => unexpectedRead('orders'),
    orderById: () => unexpectedRead('orderById'),
    orderByClientId: () => unexpectedRead('orderByClientId'),
    feeActivities: () => unexpectedRead('feeActivities'),
    fillActivities: () => unexpectedRead('fillActivities'),
    marketCalendar: () => unexpectedRead('marketCalendar'),
  }
  return {
    connection,
    read: {
      ...baseRead,
      projection: {
        fresh: baseRead,
        reconciliationSnapshot: unexpectedRead('reconciliationSnapshot'),
        submissionSnapshot: () => unexpectedRead('submissionSnapshot'),
        invalidate: unexpectedRead('direct invalidate'),
        withMutation: (effect) => invalidate('begin').pipe(Effect.andThen(effect), Effect.ensuring(invalidate('end'))),
      },
    },
    preflight,
  }
}

const makeAuthority = (connection: ReturnType<typeof makeConnection>) =>
  Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity: connection.identity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy: strategyIdentity,
      observedAt: '2026-07-28T08:00:00.000Z',
    }),
  )

const makeLoopbackHttpLayer = (connection: ReturnType<typeof makeConnection>, intercepted = true) => {
  let destroyed = 0
  const layer = alpacaHttpLayer(connection, {
    create: (url) => {
      const dispatcher = new Undici.ProxyAgent({
        uri: url.toString(),
        requestTls: { ca: tls.cert, servername: 'paper-api.alpaca.markets' },
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 30_000,
      })
      if (!intercepted) Object.defineProperty(dispatcher, 'compose', { value: undefined })
      return dispatcher
    },
    destroy: async (dispatcher) => {
      destroyed++
      await dispatcher.destroy()
    },
  })
  return { layer, destroyed: () => destroyed }
}

const runObserved = async <A, E>(
  connection: ReturnType<typeof makeConnection>,
  program: (client: HttpClient.HttpClient) => Effect.Effect<A, E>,
  intercepted = true,
) => {
  const spans: Tracer.Span[] = []
  const logs: Readonly<Record<string, unknown>>[] = []
  const http = makeLoopbackHttpLayer(connection, intercepted)
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const underlying = yield* Tracer.Tracer
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient
          return yield* program(client).pipe(Effect.exit)
        }).pipe(
          Effect.provide(http.layer),
          Effect.provideService(Tracer.Tracer, {
            span(options) {
              const span = underlying.span(options)
              spans.push(span)
              return span
            },
          }),
        ),
      )
    }).pipe(
      Effect.provide(
        Logger.layer([Logger.make(({ fiber }) => logs.push(fiber.getRef(References.CurrentLogAnnotations)))]),
      ),
    ),
  )
  assert.equal(http.destroyed(), 1)
  for (const forbidden of ['fixture-key', 'fixture-secret']) {
    for (const span of spans) assert(!JSON.stringify(Object.fromEntries(span.attributes)).includes(forbidden))
    for (const log of logs) assert(!JSON.stringify(log).includes(forbidden))
  }
  return { exit, spans, logs }
}

const spanByName = (spans: readonly Tracer.Span[], name: string) => {
  const matches = spans.filter((span) => span.name === name)
  assert.equal(matches.length, 1, `expected exactly one ${name} span, got ${matches.length}`)
  const found = matches[0]
  assert(found)
  return found
}

try {
  // 1) Successful SUBMIT over real Node Undici + ProxyAgent + loopback TLS broker
  const submitConnection = makeConnection(2_000)
  currentResponder = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'loopback-submit-1' })
    res.end(JSON.stringify(orderResponse))
  }
  const submitRun = await runObserved(submitConnection, (client) =>
    makeMutation(
      makeSession(submitConnection, (phase) => (phase === 'end' ? Effect.sleep('20 millis') : Effect.void)),
      makeAuthority(submitConnection),
      client,
    ).pipe(Effect.flatMap((mutation) => mutation.submit(intent))),
  )
  assert(Exit.isSuccess(submitRun.exit))
  const submitReceipt = submitRun.exit.value
  const submitHeaders = spanByName(submitRun.spans, 'bayn.alpaca.mutation.headers')
  assert.equal(submitHeaders.attributes.get('broker.transport.interceptor_available'), true)
  assert.equal(submitHeaders.attributes.get('broker.transport.interceptor_installed'), true)
  assert.equal(submitHeaders.attributes.get('broker.transport.phase'), 'headers_received')
  assert.equal(submitHeaders.attributes.get('broker.transport.attempts'), 1)
  assert.equal(submitHeaders.attributes.get('broker.transport.started'), 1)
  assert(Number(submitHeaders.attributes.get('broker.transport.last_pre_dispatch_ms')) >= 0)
  assert(Number(submitHeaders.attributes.get('broker.transport.last_response_wait_ms')) >= 0)
  spanByName(submitRun.spans, 'bayn.alpaca.mutation.body')
  const submitSpan = spanByName(submitRun.spans, 'bayn.alpaca.mutation')
  assert.equal(submitSpan.attributes.get(observedStageOutcomeAttribute), ObservedStageOutcome.Succeeded)
  assert.equal(submitSpan.attributes.get('broker.operation'), MutationOperation.Submit)
  assert.equal(submitSpan.attributes.get('broker.mutation.request_hash'), submitReceipt.requestHash)
  assert.equal(submitSpan.attributes.get('broker.status'), 200)
  assert.equal(submitSpan.attributes.get('broker.request_id'), 'loopback-submit-1')
  assert.equal(submitSpan.attributes.get('broker.content_hash'), submitReceipt.evidence.contentHash)
  assert.equal(submitSpan.attributes.get('broker.mutation.response_observed_at'), submitReceipt.order.observedAt)
  assert(Number(submitSpan.attributes.get('broker.mutation.after_response_ms')) >= 5)

  // 2) Repeated CANCEL attempts on identical brokerOrderId (identical request_hash!) + #16961 build provenance
  const cancelConnection = makeConnection(2_000)
  const cancelResponses = [
    { status: 500, requestId: 'loopback-cancel-1', body: JSON.stringify({ code: 50010000, message: 'retryable' }) },
    { status: 204, requestId: 'loopback-cancel-2', body: undefined },
    { status: 204, requestId: 'loopback-cancel-3', body: undefined },
  ] as const
  let cancelIndex = 0
  currentResponder = (_req, res) => {
    const next = cancelResponses[cancelIndex++]
    assert(next)
    res.writeHead(next.status, {
      ...(next.body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-request-id': next.requestId,
    })
    res.end(next.body)
  }
  const cancelRun = await runObserved(cancelConnection, (client) =>
    makeMutation(makeSession(cancelConnection), makeAuthority(cancelConnection), client).pipe(
      Effect.flatMap((mutation) =>
        Effect.all([mutation.cancel(orderId).pipe(Effect.flip), mutation.cancel(orderId), mutation.cancel(orderId)]),
      ),
    ),
  )
  assert(Exit.isSuccess(cancelRun.exit))
  const [cancelFail, cancelOk1, cancelOk2] = cancelRun.exit.value
  const cancelSpans = cancelRun.spans.filter((span) => span.name === 'bayn.alpaca.mutation')
  assert.equal(cancelSpans.length, 3)
  assert.equal(cancelFail.requestHash, cancelOk1.requestHash)
  assert.equal(cancelOk1.requestHash, cancelOk2.requestHash)
  assert.equal(cancelOk1.evidence.contentHash, cancelOk2.evidence.contentHash)
  assert(cancelFail.requestHash !== undefined)
  assert(cancelFail.evidence?.requestId !== undefined)
  assert(cancelFail.evidence.status !== undefined)
  assert(cancelFail.evidence.contentHash !== undefined)
  assert(cancelFail.evidence.observedAt !== undefined)
  const cancelReceipts = [
    {
      requestHash: cancelFail.requestHash,
      requestId: cancelFail.evidence.requestId,
      status: cancelFail.evidence.status,
      contentHash: cancelFail.evidence.contentHash,
      observedAt: cancelFail.evidence.observedAt,
    },
    {
      requestHash: cancelOk1.requestHash,
      requestId: cancelOk1.evidence.requestId,
      status: cancelOk1.evidence.status,
      contentHash: cancelOk1.evidence.contentHash,
      observedAt: cancelOk1.evidence.observedAt,
    },
    {
      requestHash: cancelOk2.requestHash,
      requestId: cancelOk2.evidence.requestId,
      status: cancelOk2.evidence.status,
      contentHash: cancelOk2.evidence.contentHash,
      observedAt: cancelOk2.evidence.observedAt,
    },
  ]
  for (const receipt of cancelReceipts) {
    const matched = cancelSpans.filter(
      (span) =>
        span.attributes.get('broker.operation') === MutationOperation.Cancel &&
        span.attributes.get('broker.mutation.request_hash') === receipt.requestHash &&
        span.attributes.get('broker.request_id') === receipt.requestId &&
        span.attributes.get('broker.status') === receipt.status &&
        span.attributes.get('broker.content_hash') === receipt.contentHash,
    )
    assert.equal(matched.length, 1, `expected unique span match for ${receipt.requestId}`)
  }
  const executionBuild: ExecutionBuild = {
    sourceRevision: 'a'.repeat(40),
    imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
    imageDigest: `sha256:${'4'.repeat(64)}`,
  }
  const traceAttrs = traceResourceAttributes({
    serviceName: 'bayn-execution-controller',
    serviceVersion: executionBuild.sourceRevision,
    executionBuild,
  })
  assert.equal(traceAttrs['bayn.execution_build.source_revision'], executionBuild.sourceRevision)
  assert.equal(traceAttrs['bayn.execution_build.image_repository'], executionBuild.imageRepository)
  assert.equal(traceAttrs['bayn.execution_build.image_digest'], executionBuild.imageDigest)
  assert(cancelOk2.evidence.routing !== undefined)
  const cancelMutationId = Result.getOrThrow(mutationIdResult(intent.intentId, MutationOperation.Cancel))
  const startEvent = Result.getOrThrow(
    makeEventResult('begin-cancel', {
      mutationId: cancelMutationId,
      intentId: intent.intentId,
      sequence: 1,
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelStarted,
      requestHash: cancelOk2.requestHash,
      brokerOrderId: orderId,
      consistencyDelayMs: 1_000,
      occurredAt: cancelOk2.evidence.routing.startedAt,
    }),
  )
  const outcomeEvent = Result.getOrThrow(
    makeEventResult('record-cancel', {
      mutationId: cancelMutationId,
      intentId: intent.intentId,
      sequence: 2,
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelAccepted,
      requestHash: cancelOk2.requestHash,
      brokerOrderId: orderId,
      requestId: cancelOk2.evidence.requestId,
      responseStatus: cancelOk2.evidence.status,
      responseContentHash: cancelOk2.evidence.contentHash,
      routing: cancelOk2.evidence.routing,
      consistencyDelayMs: 1_000,
      occurredAt: cancelOk2.evidence.observedAt,
    }),
  )
  const startAttribution = Result.getOrThrow(
    makeMutationExecutionBuildAttributionResult('begin-cancel', startEvent.eventId, executionBuild),
  )
  const outcomeAttribution = Result.getOrThrow(
    makeMutationExecutionBuildAttributionResult('record-cancel', outcomeEvent.eventId, executionBuild),
  )
  const startWitness = Result.getOrThrow(
    verifyMutationEventWithExecutionBuild(startEvent, startAttribution.executionBuild, startAttribution.digest),
  )
  const outcomeWitness = Result.getOrThrow(
    verifyMutationEventWithExecutionBuild(outcomeEvent, outcomeAttribution.executionBuild, outcomeAttribution.digest),
  )
  assert.deepEqual(matchedMutationExecutionBuild(startWitness, outcomeWitness), executionBuild)
  const unattributedStart = Result.getOrThrow(verifyMutationEventWithExecutionBuild(startEvent, null, null))
  assert.equal(matchedMutationExecutionBuild(unattributedStart, outcomeWitness), null)

  // 3) Post-response PostgreSQL defect (Effect.orDie) after real HTTP 200 over Node Undici
  const pgDefect = new Error('postgres failover during broker_observations invalidate')
  const defectConnection = makeConnection(2_000)
  const requestsBeforeDefect = receivedRequests.length
  currentResponder = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'loopback-submit-defect' })
    res.end(JSON.stringify(orderResponse))
  }
  const defectRun = await runObserved(defectConnection, (client) =>
    makeMutation(
      makeSession(defectConnection, (phase) =>
        phase === 'end'
          ? Effect.sleep('15 millis').pipe(Effect.andThen(Effect.fail(pgDefect)), Effect.orDie)
          : Effect.void,
      ),
      makeAuthority(defectConnection),
      client,
    ).pipe(Effect.flatMap((mutation) => mutation.submit(intent))),
  )
  assert(Exit.isFailure(defectRun.exit))
  assert.equal(Cause.squash(defectRun.exit.cause), pgDefect)
  assert.equal(receivedRequests.length - requestsBeforeDefect, 1)
  const defectSpan = spanByName(defectRun.spans, 'bayn.alpaca.mutation')
  assert.equal(defectSpan.attributes.get(observedStageOutcomeAttribute), ObservedStageOutcome.Failed)
  assert.equal(defectSpan.attributes.get('broker.status'), 200)
  assert.equal(defectSpan.attributes.get('broker.request_id'), 'loopback-submit-defect')
  assert.equal(
    defectSpan.attributes.get('broker.content_hash'),
    Result.getOrThrow(canonicalHashV1Result(orderResponse)),
  )
  assert.equal(typeof defectSpan.attributes.get('broker.mutation.response_observed_at'), 'string')
  assert(Number(defectSpan.attributes.get('broker.mutation.after_response_ms')) >= 5)

  // 4) Post-response external fiber interruption after real HTTP 200 over Node Undici
  const interruptConnection = makeConnection(2_000)
  const requestsBeforeInterrupt = receivedRequests.length
  currentResponder = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'loopback-submit-interrupt' })
    res.end(JSON.stringify(orderResponse))
  }
  const interruptRun = await runObserved(interruptConnection, (client) =>
    Effect.gen(function* () {
      const enteredCleanup = yield* Deferred.make<void>()
      const releaseCleanup = yield* Deferred.make<void>()
      const mutation = yield* makeMutation(
        makeSession(interruptConnection, (phase) =>
          phase === 'end'
            ? Deferred.succeed(enteredCleanup, undefined).pipe(Effect.andThen(Deferred.await(releaseCleanup)))
            : Effect.void,
        ),
        makeAuthority(interruptConnection),
        client,
      )
      const fiber = yield* mutation.submit(intent).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(enteredCleanup)
      const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.sleep('15 millis')
      yield* Deferred.succeed(releaseCleanup, undefined)
      yield* Fiber.join(interrupting)
      return yield* Fiber.join(fiber)
    }),
  )
  assert(Exit.isFailure(interruptRun.exit))
  assert.equal(Cause.hasInterruptsOnly(interruptRun.exit.cause), true)
  assert.equal(receivedRequests.length - requestsBeforeInterrupt, 1)
  const interruptSpan = spanByName(interruptRun.spans, 'bayn.alpaca.mutation')
  assert.equal(interruptSpan.attributes.get(observedStageOutcomeAttribute), ObservedStageOutcome.Interrupted)
  assert.equal(interruptSpan.attributes.get('broker.status'), 200)
  assert.equal(interruptSpan.attributes.get('broker.request_id'), 'loopback-submit-interrupt')
  assert.equal(
    interruptSpan.attributes.get('broker.content_hash'),
    Result.getOrThrow(canonicalHashV1Result(orderResponse)),
  )
  assert.equal(typeof interruptSpan.attributes.get('broker.mutation.response_observed_at'), 'string')
  assert(Number(interruptSpan.attributes.get('broker.mutation.after_response_ms')) >= 5)

  // 5) Cancellation before dispatch: Proxy withholds CONNECT until deadline
  withholdConnect = true
  const connectsBefore = proxyConnects
  const requestsBeforeConnectTimeout = receivedRequests.length
  const connectTimeoutConnection = makeConnection(120)
  const connectTimeoutRun = await runObserved(connectTimeoutConnection, (client) =>
    makeMutation(makeSession(connectTimeoutConnection), makeAuthority(connectTimeoutConnection), client).pipe(
      Effect.flatMap((mutation) => mutation.submit(intent)),
    ),
  )
  withholdConnect = false
  assert(Exit.isFailure(connectTimeoutRun.exit))
  const connectError = Cause.squash(connectTimeoutRun.exit.cause) as BrokerMutationError
  assert.equal(connectError.failure, MutationFailure.Unknown)
  assert.equal(connectError.outcome, MutationOutcome.Unknown)
  assert.notEqual(connectError.evidence?.routing?.requestDispatchedAt ?? null, null)
  assert.equal(proxyConnects - connectsBefore, 1)
  assert.equal(receivedRequests.length - requestsBeforeConnectTimeout, 0)
  const connectHeaders = spanByName(connectTimeoutRun.spans, 'bayn.alpaca.mutation.headers')
  assert.equal(connectHeaders.attributes.get('broker.transport.interceptor_installed'), true)
  assert.equal(connectHeaders.attributes.get('broker.transport.phase'), 'before_dispatch')
  assert.equal(connectHeaders.attributes.get('broker.transport.attempts'), 1)
  assert.equal(connectHeaders.attributes.get('broker.transport.started'), 0)
  const connectSpan = spanByName(connectTimeoutRun.spans, 'bayn.alpaca.mutation')
  assert.equal(connectSpan.attributes.get(observedStageOutcomeAttribute), ObservedStageOutcome.Failed)
  assert.equal(connectSpan.attributes.has('broker.status'), false)
  assert.equal(connectSpan.attributes.has('broker.request_id'), false)
  assert.equal(connectSpan.attributes.has('broker.content_hash'), false)
  assert.equal(connectSpan.attributes.has('broker.mutation.response_observed_at'), false)
  assert.equal(connectSpan.attributes.has('broker.mutation.after_response_ms'), false)

  // 6) Cancellation waiting for headers: Broker accepts POST and withholds response headers
  const requestsBeforeHeadersTimeout = receivedRequests.length
  const headersTimeoutConnection = makeConnection(150)
  currentResponder = () => {
    // Hold open until the client deadline aborts the request.
  }
  const headersTimeoutRun = await runObserved(headersTimeoutConnection, (client) =>
    makeMutation(makeSession(headersTimeoutConnection), makeAuthority(headersTimeoutConnection), client).pipe(
      Effect.flatMap((mutation) => mutation.submit(intent)),
    ),
  )
  assert(Exit.isFailure(headersTimeoutRun.exit))
  assert.equal(receivedRequests.length - requestsBeforeHeadersTimeout, 1)
  const waitingHeaders = spanByName(headersTimeoutRun.spans, 'bayn.alpaca.mutation.headers')
  assert.equal(waitingHeaders.attributes.get('broker.transport.phase'), 'waiting_response')
  assert.equal(waitingHeaders.attributes.get('broker.transport.attempts'), 1)
  assert.equal(waitingHeaders.attributes.get('broker.transport.started'), 1)
  const waitingSpan = spanByName(headersTimeoutRun.spans, 'bayn.alpaca.mutation')
  assert.equal(waitingSpan.attributes.has('broker.status'), false)
  assert.equal(waitingSpan.attributes.has('broker.request_id'), false)
  assert.equal(waitingSpan.attributes.has('broker.content_hash'), false)
  assert.equal(waitingSpan.attributes.has('broker.mutation.response_observed_at'), false)
  assert.equal(waitingSpan.attributes.has('broker.mutation.after_response_ms'), false)

  // 7) Cancellation mid-body after HTTP 200 headers flushed: retains status+request_id, omits completion fields
  const stalledBodyConnection = makeConnection(200)
  currentResponder = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'loopback-stalled-body' })
    res.flushHeaders()
    res.write('{"id":')
  }
  const stalledBodyRun = await runObserved(stalledBodyConnection, (client) =>
    makeMutation(makeSession(stalledBodyConnection), makeAuthority(stalledBodyConnection), client).pipe(
      Effect.flatMap((mutation) => mutation.submit(intent)),
    ),
  )
  assert(Exit.isFailure(stalledBodyRun.exit))
  const stalledHeaders = spanByName(stalledBodyRun.spans, 'bayn.alpaca.mutation.headers')
  assert.equal(stalledHeaders.attributes.get('broker.transport.phase'), 'headers_received')
  const stalledSpan = spanByName(stalledBodyRun.spans, 'bayn.alpaca.mutation')
  assert.equal(stalledSpan.attributes.get('broker.status'), 200)
  assert.equal(stalledSpan.attributes.get('broker.request_id'), 'loopback-stalled-body')
  assert.equal(stalledSpan.attributes.has('broker.content_hash'), false)
  assert.equal(stalledSpan.attributes.has('broker.mutation.response_observed_at'), false)
  assert.equal(stalledSpan.attributes.has('broker.mutation.after_response_ms'), false)

  // 8) Missing x-request-id header: retains status=200, omits request_id/content_hash/response_observed_at/after_response_ms
  const missingHeaderConnection = makeConnection(2_000)
  currentResponder = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(orderResponse))
  }
  const missingHeaderRun = await runObserved(missingHeaderConnection, (client) =>
    makeMutation(makeSession(missingHeaderConnection), makeAuthority(missingHeaderConnection), client).pipe(
      Effect.flatMap((mutation) => mutation.submit(intent)),
    ),
  )
  assert(Exit.isFailure(missingHeaderRun.exit))
  const missingHeaderSpan = spanByName(missingHeaderRun.spans, 'bayn.alpaca.mutation')
  assert.equal(missingHeaderSpan.attributes.get('broker.status'), 200)
  assert.equal(missingHeaderSpan.attributes.has('broker.request_id'), false)
  assert.equal(missingHeaderSpan.attributes.has('broker.content_hash'), false)
  assert.equal(missingHeaderSpan.attributes.has('broker.mutation.response_observed_at'), false)
  assert.equal(missingHeaderSpan.attributes.has('broker.mutation.after_response_ms'), false)

  // 9) Unintercepted fallback dispatcher reports interceptor_installed=false and unobserved transport while retaining receipt identity
  const uninterceptedConnection = makeConnection(2_000)
  currentResponder = (_req, res) => {
    res.writeHead(204, { 'x-request-id': 'loopback-cancel-unintercepted' })
    res.end()
  }
  const uninterceptedRun = await runObserved(
    uninterceptedConnection,
    (client) =>
      makeMutation(makeSession(uninterceptedConnection), makeAuthority(uninterceptedConnection), client).pipe(
        Effect.flatMap((mutation) => mutation.cancel(orderId)),
      ),
    false,
  )
  assert(Exit.isSuccess(uninterceptedRun.exit))
  const uninterceptedHeaders = spanByName(uninterceptedRun.spans, 'bayn.alpaca.mutation.headers')
  assert.equal(uninterceptedHeaders.attributes.get('broker.transport.interceptor_available'), false)
  assert.equal(uninterceptedHeaders.attributes.get('broker.transport.interceptor_installed'), false)
  assert.equal(uninterceptedHeaders.attributes.get('broker.transport.phase'), 'unobserved')
  assert.equal(uninterceptedHeaders.attributes.get('broker.transport.attempts'), 0)
  assert.equal(uninterceptedHeaders.attributes.get('broker.transport.started'), 0)
  const uninterceptedSpan = spanByName(uninterceptedRun.spans, 'bayn.alpaca.mutation')
  assert.equal(uninterceptedSpan.attributes.get('broker.status'), 204)
  assert.equal(uninterceptedSpan.attributes.get('broker.request_id'), 'loopback-cancel-unintercepted')
  assert.equal(
    uninterceptedSpan.attributes.get('broker.content_hash'),
    uninterceptedRun.exit.value.evidence.contentHash,
  )
  assert.equal(typeof uninterceptedSpan.attributes.get('broker.mutation.response_observed_at'), 'string')

  process.stdout.write('broker mutation node loopback passed\n')
} finally {
  for (const socket of openSockets) socket.destroy()
  await Promise.all([
    new Promise<void>((resolve) => proxyServer.close(() => resolve())),
    new Promise<void>((resolve) => brokerServer.close(() => resolve())),
  ])
}
