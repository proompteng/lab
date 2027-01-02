import { describe, expect, test } from 'bun:test'

import { Data, Deferred, Effect, Exit, Fiber, Layer, Redacted, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { ErrorCodes, RequestError } from 'tigerbeetle-node'

import { BrokerObservations } from './broker/alpaca/observed-snapshot'
import { AlpacaBrokerResourcesLive } from './broker/alpaca/composition'
import { BrokerProvider, decodeBrokerConnection, type BrokerConnection } from './broker/connection'
import { BrokerSession } from './broker/alpaca/session'
import { AlpacaHttpClient } from './broker/alpaca/http'
import { BrokerEnvironment } from './broker/identity'
import type { RuntimeConfig } from './config/model'
import { Journal, JournalLive, type TigerBeetleClient } from './ledger'
import { config as fixtureConfig } from './testing/runtime-fixtures'
import {
  parseReplicaEndpoints,
  resolveReplicaAddresses,
  TigerBeetleTransportError,
  unresolvedReplicaPlaceholder,
  validateResolvedReplicaAddresses,
  validateResolvedReplicaEndpoint,
  type ReplicaAddressValidationError,
} from './tigerbeetle-client'

class TestFailure extends Data.TaggedError('TestFailure')<{ readonly message: string }> {}

const config: RuntimeConfig = {
  ...fixtureConfig,
  operationTimeoutMs: 20,
}

const makeTigerBeetleClient = (overrides: Partial<TigerBeetleClient> = {}): TigerBeetleClient => ({
  createAccounts: async () => [],
  createTransfers: async () => [],
  lookupAccounts: async () => [],
  lookupTransfers: async () => [],
  queryAccounts: async () => [],
  queryTransfers: async () => [],
  getAccountTransfers: async () => {
    throw new Error('unexpected account transfer history read')
  },
  getAccountBalances: async () => {
    throw new Error('unexpected account balance history read')
  },
  destroy: () => undefined,
  ...overrides,
})

const resultSuccess = <A>(decision: Result.Result<A, ReplicaAddressValidationError>): A => {
  expect(Result.isSuccess(decision)).toBeTrue()
  if (Result.isFailure(decision)) throw decision.failure
  return decision.success
}

const resultFailure = <A>(decision: Result.Result<A, ReplicaAddressValidationError>): ReplicaAddressValidationError => {
  expect(Result.isFailure(decision)).toBeTrue()
  if (Result.isSuccess(decision)) throw new Error('replica address decision unexpectedly succeeded')
  return decision.failure
}

describe('TigerBeetle replica address decisions', () => {
  test('parses configured endpoints synchronously while preserving request order', () => {
    expect(
      resultSuccess(parseReplicaEndpoints([' 3000 ', '127.0.0.1', '127.0.0.2:3001', 'replica-0.test:3002'])),
    ).toEqual([
      { _tag: 'DirectReplicaAddress', configuredAddress: ' 3000 ', address: '3000' },
      { _tag: 'DirectReplicaAddress', configuredAddress: '127.0.0.1', address: '127.0.0.1' },
      { _tag: 'DirectReplicaAddress', configuredAddress: '127.0.0.2:3001', address: '127.0.0.2:3001' },
      {
        _tag: 'ReplicaHostname',
        configuredAddress: 'replica-0.test:3002',
        hostname: 'replica-0.test',
        port: 3002,
      },
    ])

    for (const [configuredAddresses, reason] of [
      [[], 'empty-addresses'],
      [['missing-port'], 'invalid-address'],
      [['replica.test:not-a-port'], 'invalid-address'],
      [['replica.test:70000'], 'invalid-port'],
      [['::1'], 'ipv6-unsupported'],
    ] as const) {
      expect(resultFailure(parseReplicaEndpoints(configuredAddresses))).toMatchObject({ reason })
    }
  })

  test('validates DNS answers and the final exact address set synchronously', () => {
    const [endpoint] = resultSuccess(parseReplicaEndpoints(['replica-0.test:3000']))
    expect(resultSuccess(validateResolvedReplicaEndpoint(endpoint, ['::1', '10.0.0.1', 'not-an-address']))).toBe(
      '10.0.0.1:3000',
    )
    expect(resultFailure(validateResolvedReplicaEndpoint(endpoint, ['::1']))).toMatchObject({
      reason: 'no-ipv4-address',
    })
    expect(resultFailure(validateResolvedReplicaEndpoint(endpoint, ['10.0.0.1', '10.0.0.2']))).toMatchObject({
      reason: 'multiple-ipv4-addresses',
    })
    expect(resultSuccess(validateResolvedReplicaAddresses(['10.0.0.1:3000', '10.0.0.2:3000']))).toEqual([
      '10.0.0.1:3000',
      '10.0.0.2:3000',
    ])
    expect(resultFailure(validateResolvedReplicaAddresses(['10.0.0.1:3000', '10.0.0.1:3000']))).toMatchObject({
      reason: 'duplicate-address',
      material: { duplicateAddress: '10.0.0.1:3000' },
    })
  })

  test('preflights every endpoint before DNS and interrupts an in-flight lookup', async () => {
    let lookups = 0
    const invalidExit = await Effect.runPromiseExit(
      resolveReplicaAddresses(['replica-0.test:3000', 'missing-port'], () => {
        lookups += 1
        return Effect.succeed(['10.0.0.1'])
      }),
    )
    expect(Exit.isFailure(invalidExit)).toBeTrue()
    expect(lookups).toBe(0)

    let interrupted = false
    const interruptedExit = await Effect.runPromiseExit(
      resolveReplicaAddresses(['replica-0.test:3000'], () =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true)))),
      ).pipe(Effect.timeout(5)),
    )
    expect(Exit.isFailure(interruptedExit)).toBeTrue()
    expect(interrupted).toBeTrue()
  })

  test('resolves whenever at least 2 of 3 headless replicas succeed and fails below quorum', async () => {
    const configured = ['replica-0.test:3000', 'replica-1.test:3000', 'replica-2.test:3000']
    const quorum = await Effect.runPromise(
      resolveReplicaAddresses(configured, (hostname) => {
        if (hostname === 'replica-1.test') {
          return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', 'ENOTFOUND'))
        }
        return Effect.succeed([hostname === 'replica-0.test' ? '10.0.0.1' : '10.0.0.3'])
      }),
    )
    expect(quorum).toEqual(['10.0.0.1:3000', unresolvedReplicaPlaceholder(1), '10.0.0.3:3000'])

    const belowQuorum = await Effect.runPromise(
      Effect.flip(
        resolveReplicaAddresses(configured, (hostname) => {
          if (hostname === 'replica-0.test') return Effect.succeed(['10.0.0.1'])
          return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', 'ENOTFOUND'))
        }),
      ),
    )
    expect(belowQuorum).toBeInstanceOf(TigerBeetleTransportError)
  })
})

describe('Bayn resource lifecycle', () => {
  test('shares one Alpaca HTTP client between the session and mutation capability and finalizes it once', async () => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const connectionResult = decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: 'https://paper-api.alpaca.markets',
      expectedAccountId: accountId,
      key: Redacted.make('paper-key'),
      secret: Redacted.make('paper-secret'),
      proxyUrl: 'http://bayn-egress-proxy:3128',
      operationTimeoutMs: 1_000,
      retryAttempts: 0,
    })
    const connection = Result.getOrThrow(connectionResult) as BrokerConnection
    let acquisitions = 0
    let finalizations = 0
    const responseHeaders = {
      'content-type': 'application/json',
      'x-request-id': 'resource-lifecycle',
      'x-ratelimit-limit': '200',
      'x-ratelimit-remaining': '199',
      'x-ratelimit-reset': '1784664000',
    }
    const accountResponse = {
      id: accountId,
      account_number: '010203ABCD',
      status: 'ACTIVE',
      currency: 'USD',
      cash: '1000',
      equity: '1000',
      last_equity: '1000',
      buying_power: '1000',
      account_blocked: false,
      trading_blocked: false,
      trade_suspended_by_user: false,
      options_buying_power: '0',
    }
    const client = HttpClient.make((request, target) => {
      const url = new URL(target)
      const body =
        url.pathname === '/v2/account'
          ? accountResponse
          : url.pathname === '/v2/account/configurations'
            ? { fractional_trading: true, no_shorting: true, suspend_trade: false }
            : url.pathname === '/v2/orders' ||
                url.pathname === '/v2/positions' ||
                url.pathname === '/v2/account/activities/FILL' ||
                url.pathname === '/v2/account/activities' ||
                url.pathname === '/v2/calendar'
              ? []
              : { code: 40410000, message: 'order not found' }
      const status =
        url.pathname.startsWith('/v2/orders/') || url.pathname === '/v2/orders:by_client_order_id' ? 404 : 200
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status, headers: responseHeaders })),
      )
    })
    const http = Layer.effect(
      HttpClient.HttpClient,
      Effect.acquireRelease(
        Effect.sync(() => {
          acquisitions += 1
          return client
        }),
        () => Effect.sync(() => void (finalizations += 1)),
      ),
    )

    const services = await Effect.runPromise(
      Effect.scoped(
        Effect.all({ session: BrokerSession, httpClient: AlpacaHttpClient }).pipe(
          Effect.provide(AlpacaBrokerResourcesLive(connection, http)),
          Effect.provideService(BrokerObservations, {
            read: Effect.die('not read by acquisition'),
            readForReconciliation: Effect.die('not reconciled by acquisition'),
            readState: Effect.die('not read by acquisition'),
            readForSubmit: () => Effect.die('not submitted by acquisition'),
            invalidate: Effect.void,
          }),
        ),
      ),
    )

    expect(services.httpClient).toBe(client)
    expect(services.session.read).toBeDefined()
    expect(services.session.read.projection).toBeDefined()
    expect(acquisitions).toBe(1)
    expect(finalizations).toBe(1)
  })

  test('isolates dedicated Alpaca mutation HTTP client from session read pool when provided separately', async () => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const connection = Result.getOrThrow(
      decodeBrokerConnection({
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        baseUrl: 'https://paper-api.alpaca.markets',
        expectedAccountId: accountId,
        key: Redacted.make('paper-key'),
        secret: Redacted.make('paper-secret'),
        proxyUrl: 'http://bayn-egress-proxy:3128',
        operationTimeoutMs: 1_000,
        retryAttempts: 0,
      }),
    ) as BrokerConnection
    let readAcquisitions = 0
    let readFinalizations = 0
    let mutationAcquisitions = 0
    let mutationFinalizations = 0
    let readRequests = 0
    let mutationRequests = 0
    const responseHeaders = {
      'content-type': 'application/json',
      'x-request-id': 'resource-lifecycle-dedicated',
      'x-ratelimit-limit': '200',
      'x-ratelimit-remaining': '199',
      'x-ratelimit-reset': '1784664000',
    }
    const accountResponse = {
      id: accountId,
      account_number: '010203ABCD',
      status: 'ACTIVE',
      currency: 'USD',
      cash: '1000',
      equity: '1000',
      last_equity: '1000',
      buying_power: '1000',
      account_blocked: false,
      trading_blocked: false,
      trade_suspended_by_user: false,
      options_buying_power: '0',
    }
    const readClient = HttpClient.make((request, target) => {
      readRequests += 1
      const url = new URL(target)
      const body =
        url.pathname === '/v2/account'
          ? accountResponse
          : url.pathname === '/v2/account/configurations'
            ? { fractional_trading: true, no_shorting: true, suspend_trade: false }
            : url.pathname === '/v2/orders' ||
                url.pathname === '/v2/positions' ||
                url.pathname === '/v2/account/activities/FILL' ||
                url.pathname === '/v2/account/activities' ||
                url.pathname === '/v2/calendar'
              ? []
              : { code: 40410000, message: 'order not found' }
      const status =
        url.pathname.startsWith('/v2/orders/') || url.pathname === '/v2/orders:by_client_order_id' ? 404 : 200
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status, headers: responseHeaders })),
      )
    })
    const mutationClient = HttpClient.make((request) => {
      mutationRequests += 1
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response('{}', { status: 200 })))
    })
    const readHttp = Layer.effect(
      HttpClient.HttpClient,
      Effect.acquireRelease(
        Effect.sync(() => {
          readAcquisitions += 1
          return readClient
        }),
        () => Effect.sync(() => void (readFinalizations += 1)),
      ),
    )
    const mutationHttp = Layer.effect(
      HttpClient.HttpClient,
      Effect.acquireRelease(
        Effect.sync(() => {
          mutationAcquisitions += 1
          return mutationClient
        }),
        () => Effect.sync(() => void (mutationFinalizations += 1)),
      ),
    )

    const services = await Effect.runPromise(
      Effect.scoped(
        Effect.all({ session: BrokerSession, httpClient: AlpacaHttpClient }).pipe(
          Effect.provide(AlpacaBrokerResourcesLive(connection, readHttp, mutationHttp)),
          Effect.provideService(BrokerObservations, {
            read: Effect.die('not read by acquisition'),
            readForReconciliation: Effect.die('not reconciled by acquisition'),
            readState: Effect.die('not read by acquisition'),
            readForSubmit: () => Effect.die('not submitted by acquisition'),
            invalidate: Effect.void,
          }),
        ),
      ),
    )

    expect(services.httpClient).toBe(mutationClient)
    expect(services.httpClient).not.toBe(readClient)
    expect(readRequests).toBeGreaterThan(0)
    expect(mutationRequests).toBe(0)
    expect(readAcquisitions).toBe(1)
    expect(readFinalizations).toBe(1)
    expect(mutationAcquisitions).toBe(1)
    expect(mutationFinalizations).toBe(1)
  })

  test('finalizes the shared Alpaca HTTP layer once when session acquisition is interrupted', async () => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const connectionResult = decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: 'https://paper-api.alpaca.markets',
      expectedAccountId: accountId,
      key: Redacted.make('paper-key'),
      secret: Redacted.make('paper-secret'),
      proxyUrl: 'http://bayn-egress-proxy:3128',
      operationTimeoutMs: 1_000,
      retryAttempts: 0,
    })
    const connection = Result.getOrThrow(connectionResult) as BrokerConnection
    const started = await Effect.runPromise(Deferred.make<void>())
    let acquisitions = 0
    let finalizations = 0
    let requestInterrupted = false
    const client = HttpClient.make(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            requestInterrupted = true
          }),
        ),
      ),
    )
    const http = Layer.effect(
      HttpClient.HttpClient,
      Effect.acquireRelease(
        Effect.sync(() => {
          acquisitions += 1
          return client
        }),
        () => Effect.sync(() => void (finalizations += 1)),
      ),
    )

    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* BrokerSession.pipe(
            Effect.provide(AlpacaBrokerResourcesLive(connection, http)),
            Effect.provideService(BrokerObservations, {
              read: Effect.die('not read by acquisition'),
              readForReconciliation: Effect.die('not reconciled by acquisition'),
              readState: Effect.die('not read by acquisition'),
              readForSubmit: () => Effect.die('not submitted by acquisition'),
              invalidate: Effect.void,
            }),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.await(started)
          yield* Fiber.interrupt(fiber)
          return yield* Fiber.await(fiber)
        }),
      ),
    )

    expect(Exit.isFailure(exit)).toBeTrue()
    expect(requestInterrupted).toBeTrue()
    expect(acquisitions).toBe(1)
    expect(finalizations).toBe(1)
  })

  test('closes the TigerBeetle client exactly once when its scope exits', async () => {
    let tigerBeetleCloseCount = 0
    const tigerBeetleClient = makeTigerBeetleClient({
      destroy: () => void (tigerBeetleCloseCount += 1),
    })

    await Effect.runPromise(
      Effect.scoped(
        Journal.pipe(
          Effect.provide(
            JournalLive(config, {
              createClient: () => tigerBeetleClient,
              resolveReplicaAddresses: () => Effect.succeed(['3000']),
            }),
          ),
        ),
      ),
    )

    expect(tigerBeetleCloseCount).toBe(1)
  })

  test('replaces a failed TigerBeetle client so the next probe recovers', async () => {
    const closeCounts = [0, 0]
    const lookupCounts = [0, 0]
    const clients = [
      makeTigerBeetleClient({
        lookupAccounts: async () => {
          lookupCounts[0] += 1
          throw new Error('Client was closed.')
        },
        destroy: () => void (closeCounts[0] += 1),
      }),
      makeTigerBeetleClient({
        lookupAccounts: async () => {
          lookupCounts[1] += 1
          return []
        },
        destroy: () => void (closeCounts[1] += 1),
      }),
    ]
    let clientIndex = 0
    const createClient = (): TigerBeetleClient => {
      const client = clients[clientIndex]
      if (client === undefined) throw new Error('unexpected TigerBeetle client acquisition')
      clientIndex += 1
      return client
    }

    const firstError = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* Journal
          const error = yield* Effect.flip(journal.check)
          yield* journal.check
          return error
        }).pipe(
          Effect.provide(
            JournalLive(config, {
              createClient,
              resolveReplicaAddresses: () => Effect.succeed(['3000']),
            }),
          ),
        ),
      ),
    )

    expect(firstError.message).toContain('Client was closed')
    expect(clientIndex).toBe(2)
    expect(lookupCounts).toEqual([1, 1])
    expect(closeCounts).toEqual([1, 1])
  })

  test('runs independent TigerBeetle reconciliation reads concurrently', async () => {
    const gate = Promise.withResolvers<void>()
    let active = 0
    let maximumConcurrency = 0
    const query = async <A>(result: A): Promise<A> => {
      active += 1
      maximumConcurrency = Math.max(maximumConcurrency, active)
      if (maximumConcurrency === 2) gate.resolve()
      await gate.promise
      active -= 1
      return result
    }
    const client = makeTigerBeetleClient({
      queryAccounts: () => query([]),
      queryTransfers: () => query([]),
      getAccountTransfers: async () => {
        throw new Error('unexpected account transfer history read')
      },
      getAccountBalances: async () => {
        throw new Error('unexpected account balance history read')
      },
      destroy: () => undefined,
    })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* Journal
          yield* journal.checkRun({ runId: 'a'.repeat(64), accountCount: 0, transferCount: 0, exact: true }).pipe(
            Effect.timeoutOrElse({
              duration: 250,
              orElse: () => Effect.fail(new TestFailure({ message: 'paired TigerBeetle queries were serialized' })),
            }),
          )
        }).pipe(
          Effect.provide(
            JournalLive(config, {
              createClient: () => client,
              resolveReplicaAddresses: () => Effect.succeed(['3000']),
            }),
          ),
        ),
      ),
    )

    expect(maximumConcurrency).toBe(2)
  })

  test.each(['caller', 'transport'] as const)(
    'keeps the shared TigerBeetle client alive after a single %s deadline and only replaces on unrecoverable failure',
    async (deadline) => {
      const closeCounts = [0, 0]
      let firstClientCalls = 0
      const pendingLookup = Deferred.makeUnsafe<never, TestFailure>()
      const activeClient = makeTigerBeetleClient({
        lookupAccounts: () => {
          firstClientCalls += 1
          if (firstClientCalls === 1) return Effect.runPromise(Deferred.await(pendingLookup))
          if (firstClientCalls === 2) return Promise.resolve([])
          return Promise.reject(new RequestError(ErrorCodes.ERR_CLIENT_CLOSED))
        },
        getAccountTransfers: async () => {
          throw new Error('unexpected account transfer history read')
        },
        getAccountBalances: async () => {
          throw new Error('unexpected account balance history read')
        },
        destroy: () => {
          closeCounts[0] += 1
          Effect.runSync(Deferred.fail(pendingLookup, new TestFailure({ message: 'client closed' })))
        },
      })
      const recoveredClient = makeTigerBeetleClient({
        lookupAccounts: async () => [],
        destroy: () => void (closeCounts[1] += 1),
      })
      let clientAcquisitions = 0
      const createClient = (): TigerBeetleClient => {
        clientAcquisitions += 1
        if (clientAcquisitions === 1) return activeClient
        if (clientAcquisitions === 2) throw new Error('replacement unavailable')
        if (clientAcquisitions === 3) return recoveredClient
        throw new Error('unexpected TigerBeetle client acquisition')
      }
      let acquisitionsAfterDeadline = 0
      let acquisitionsAfterEviction = 0
      let acquisitionsAfterReplacementFailure = 0

      const replacementError = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const journal = yield* Journal
            const timeout = yield* Effect.flip(
              deadline === 'caller' ? journal.check.pipe(Effect.timeout(5)) : journal.check,
            )
            if (deadline === 'transport')
              expect(timeout.message).toContain('TigerBeetle connectivity-check timed out after 5ms')
            acquisitionsAfterDeadline = clientAcquisitions
            expect(closeCounts).toEqual([0, 0])

            // Next request reuses the intact shared client without recreating it.
            yield* journal.check
            expect(clientAcquisitions).toBe(1)
            expect(closeCounts).toEqual([0, 0])

            // An unrecoverable client error invalidates and defers replacement to the next request.
            const closedError = yield* Effect.flip(journal.check)
            expect(closedError.message).toContain('Client was closed')
            acquisitionsAfterEviction = clientAcquisitions
            const error = yield* Effect.flip(journal.check)
            acquisitionsAfterReplacementFailure = clientAcquisitions
            yield* journal.check
            return error
          }).pipe(
            Effect.provide(
              JournalLive(
                { ...config, operationTimeoutMs: deadline === 'transport' ? 5 : config.operationTimeoutMs },
                {
                  createClient,
                  resolveReplicaAddresses: () => Effect.succeed(['3000']),
                },
              ),
            ),
          ),
        ),
      )

      expect(acquisitionsAfterDeadline).toBe(1)
      expect(acquisitionsAfterEviction).toBe(1)
      expect(acquisitionsAfterReplacementFailure).toBe(2)
      expect(clientAcquisitions).toBe(3)
      expect(closeCounts).toEqual([1, 1])
      expect(replacementError.message).toContain('replacement unavailable')
    },
  )

  test('rotates a wedged TigerBeetle client after 3 consecutive transport timeouts and re-resolves headless DNS', async () => {
    const closeCounts = [0, 0]
    let resolveCalls = 0
    const wedgedClient = makeTigerBeetleClient({
      lookupAccounts: () => new Promise<never>(() => {}),
      destroy: () => void (closeCounts[0] += 1),
    })
    const rotatedClient = makeTigerBeetleClient({
      lookupAccounts: async () => [],
      destroy: () => void (closeCounts[1] += 1),
    })
    let clientAcquisitions = 0

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* Journal
          yield* Effect.flip(journal.check)
          yield* Effect.flip(journal.check)
          expect(closeCounts).toEqual([0, 0])
          expect(clientAcquisitions).toBe(1)

          yield* Effect.flip(journal.check)
          expect(closeCounts).toEqual([1, 0])
          expect(clientAcquisitions).toBe(1)

          yield* journal.check
          expect(clientAcquisitions).toBe(2)
          expect(resolveCalls).toBe(2)
        }).pipe(
          Effect.provide(
            JournalLive(
              { ...config, operationTimeoutMs: 5 },
              {
                createClient: () => (++clientAcquisitions === 1 ? wedgedClient : rotatedClient),
                resolveReplicaAddresses: () => Effect.sync(() => [`10.0.0.${++resolveCalls}:3000`]),
              },
            ),
          ),
        ),
      ),
    )

    expect(closeCounts).toEqual([1, 1])
  })
})
