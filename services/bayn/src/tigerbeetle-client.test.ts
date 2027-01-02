import { describe, expect, test } from 'bun:test'

import { Effect, Fiber } from 'effect'
import { ErrorCodes, RequestError } from 'tigerbeetle-node'

import { config as fixtureConfig } from './testing/runtime-fixtures'
import {
  isUnrecoverableTigerBeetleClientError,
  makeTigerBeetleRequestClient,
  ReplicaAddressOperationalError,
  replicaQuorumSize,
  resolveReplicaAddresses,
  tigerBeetleConsecutiveTimeoutRotationThreshold,
  TigerBeetleTransportError,
  unresolvedReplicaPlaceholder,
  type TigerBeetleClient,
} from './tigerbeetle-client'

const makeMockClient = (overrides: Partial<TigerBeetleClient> = {}): TigerBeetleClient => ({
  createAccounts: async () => [],
  createTransfers: async () => [],
  lookupAccounts: async () => [],
  lookupTransfers: async () => [],
  queryAccounts: async () => [],
  queryTransfers: async () => [],
  getAccountTransfers: async () => [],
  getAccountBalances: async () => [],
  destroy: () => undefined,
  ...overrides,
})

describe('TigerBeetle 2-of-3 DNS quorum resolution', () => {
  test('computes VSR majority quorum sizes', () => {
    expect(replicaQuorumSize(1)).toBe(1)
    expect(replicaQuorumSize(2)).toBe(2)
    expect(replicaQuorumSize(3)).toBe(2)
    expect(replicaQuorumSize(4)).toBe(3)
    expect(replicaQuorumSize(5)).toBe(3)
    expect(replicaQuorumSize(6)).toBe(4)
  })

  test('preserves full positional replica slots when 2 of 3 headless replicas resolve on cold start and reconnect', async () => {
    const configured = [
      'ledger-0.ledger-headless.bayn.svc.cluster.local:3000',
      'ledger-1.ledger-headless.bayn.svc.cluster.local:3000',
      'ledger-2.ledger-headless.bayn.svc.cluster.local:3000',
    ] as const

    // Cold start with middle replica 1 failing DNS: preserves length 3 with ip0 at [0], placeholder at [1], ip2 at [2].
    const withDnsError = await Effect.runPromise(
      resolveReplicaAddresses(configured, (hostname) => {
        if (hostname.startsWith('ledger-1.')) {
          return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', `ENOTFOUND ${hostname}`))
        }
        return Effect.succeed([hostname.startsWith('ledger-0.') ? '10.244.1.10' : '10.244.1.12'])
      }),
    )
    expect(withDnsError).toEqual(['10.244.1.10:3000', unresolvedReplicaPlaceholder(1), '10.244.1.12:3000'])

    // Cold start with replica 2 returning IPv6-only: preserves length 3 with placeholder at [2].
    const withMissingIpv4 = await Effect.runPromise(
      resolveReplicaAddresses(configured, (hostname) => {
        if (hostname.startsWith('ledger-2.')) {
          return Effect.succeed(['::1'])
        }
        return Effect.succeed([hostname.startsWith('ledger-0.') ? '10.244.1.10' : '10.244.1.11'])
      }),
    )
    expect(withMissingIpv4).toEqual(['10.244.1.10:3000', '10.244.1.11:3000', unresolvedReplicaPlaceholder(2)])

    // Warm cache: initial healthy resolution caches all 3 slots; losing replica 1 reuses its cached IP at [1];
    // when replica 1 recovers with a new Pod IP, [1] updates to the fresh IP.
    const cache = new Map<string, string>()
    const initial = await Effect.runPromise(
      resolveReplicaAddresses(
        configured,
        (hostname) =>
          Effect.succeed([
            hostname.startsWith('ledger-0.')
              ? '10.244.1.10'
              : hostname.startsWith('ledger-1.')
                ? '10.244.1.11'
                : '10.244.1.12',
          ]),
        cache,
      ),
    )
    expect(initial).toEqual(['10.244.1.10:3000', '10.244.1.11:3000', '10.244.1.12:3000'])

    const degradedWithCache = await Effect.runPromise(
      resolveReplicaAddresses(
        configured,
        (hostname) => {
          if (hostname.startsWith('ledger-1.')) {
            return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', `ENOTFOUND ${hostname}`))
          }
          return Effect.succeed([hostname.startsWith('ledger-0.') ? '10.244.1.10' : '10.244.1.12'])
        },
        cache,
      ),
    )
    expect(degradedWithCache).toEqual(['10.244.1.10:3000', '10.244.1.11:3000', '10.244.1.12:3000'])

    // If Kubernetes reassigns replica 1's old IP to replica 2 while replica 1 is unresolved, fall back to placeholder instead of duplicating.
    const reassignedIp = await Effect.runPromise(
      resolveReplicaAddresses(
        configured,
        (hostname) => {
          if (hostname.startsWith('ledger-1.')) {
            return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', `ENOTFOUND ${hostname}`))
          }
          return Effect.succeed([hostname.startsWith('ledger-0.') ? '10.244.1.10' : '10.244.1.11'])
        },
        cache,
      ),
    )
    expect(reassignedIp).toEqual(['10.244.1.10:3000', unresolvedReplicaPlaceholder(1), '10.244.1.11:3000'])

    // Once replica 1 returns with a new IP, slot 1 resolves back to the fresh IP.
    const recovered = await Effect.runPromise(
      resolveReplicaAddresses(
        configured,
        (hostname) =>
          Effect.succeed([
            hostname.startsWith('ledger-0.')
              ? '10.244.1.10'
              : hostname.startsWith('ledger-1.')
                ? '10.244.1.21'
                : '10.244.1.11',
          ]),
        cache,
      ),
    )
    expect(recovered).toEqual(['10.244.1.10:3000', '10.244.1.21:3000', '10.244.1.11:3000'])
  })

  test('fails when fewer than quorum (1 of 3) replicas resolve', async () => {
    const configured = [
      'ledger-0.ledger-headless.bayn.svc.cluster.local:3000',
      'ledger-1.ledger-headless.bayn.svc.cluster.local:3000',
      'ledger-2.ledger-headless.bayn.svc.cluster.local:3000',
    ] as const

    const failure = await Effect.runPromise(
      Effect.flip(
        resolveReplicaAddresses(configured, (hostname) => {
          if (hostname.startsWith('ledger-0.')) return Effect.succeed(['10.244.1.10'])
          return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', `ENOTFOUND ${hostname}`))
        }),
      ),
    )

    expect(failure).toBeInstanceOf(TigerBeetleTransportError)
    expect(failure.retryable).toBe(true)
    expect(failure.message).toContain('resolved 1 of 3 TigerBeetle replicas (quorum requires 2)')
  })

  test('still rejects duplicate IPs and multi-A misconfigurations even when 2 other replicas resolve', async () => {
    const duplicate = await Effect.runPromise(
      Effect.flip(
        resolveReplicaAddresses(['ledger-0.test:3000', 'ledger-1.test:3000', 'ledger-2.test:3000'], (hostname) => {
          if (hostname === 'ledger-2.test') {
            return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', 'ENOTFOUND'))
          }
          return Effect.succeed(['10.244.1.10'])
        }),
      ),
    )
    expect(duplicate).toBeInstanceOf(ReplicaAddressOperationalError)
    if (duplicate instanceof ReplicaAddressOperationalError) {
      expect(duplicate.validation.reason).toBe('duplicate-address')
    }

    const multiIpv4 = await Effect.runPromise(
      Effect.flip(
        resolveReplicaAddresses(['ledger-0.test:3000', 'ledger-1.test:3000', 'ledger-2.test:3000'], (hostname) => {
          if (hostname === 'ledger-2.test') return Effect.succeed(['10.244.1.10', '10.244.1.11'])
          return Effect.succeed([hostname === 'ledger-0.test' ? '10.244.1.1' : '10.244.1.2'])
        }),
      ),
    )
    expect(multiIpv4).toBeInstanceOf(ReplicaAddressOperationalError)
    if (multiIpv4 instanceof ReplicaAddressOperationalError) {
      expect(multiIpv4.validation.reason).toBe('multiple-ipv4-addresses')
    }
  })
})

describe('TigerBeetle request client lifecycle', () => {
  test('classifies unrecoverable vs recoverable client failures accurately', () => {
    expect(isUnrecoverableTigerBeetleClientError(new RequestError(ErrorCodes.ERR_CLIENT_CLOSED))).toBe(true)
    expect(isUnrecoverableTigerBeetleClientError(new RequestError(ErrorCodes.ERR_CLIENT_EVICTED))).toBe(true)
    expect(isUnrecoverableTigerBeetleClientError(new RequestError(ErrorCodes.ERR_CLIENT_RELEASE_TOO_LOW))).toBe(true)
    expect(isUnrecoverableTigerBeetleClientError(new RequestError(ErrorCodes.ERR_CLIENT_RELEASE_TOO_HIGH))).toBe(true)
    expect(isUnrecoverableTigerBeetleClientError(new RequestError(ErrorCodes.ERR_TOO_MUCH_DATA))).toBe(false)
    expect(
      isUnrecoverableTigerBeetleClientError(
        Object.assign(new Error('too much data'), { code: ErrorCodes.ERR_TOO_MUCH_DATA }),
      ),
    ).toBe(false)
    expect(isUnrecoverableTigerBeetleClientError(new Error('Client was closed.'))).toBe(true)
    expect(isUnrecoverableTigerBeetleClientError(new Error('Client was evicted.'))).toBe(true)
    expect(isUnrecoverableTigerBeetleClientError(new Error('connection lost'))).toBe(true)
  })

  test('does not destroy the shared client on single-request timeout or fiber interruption while concurrent requests finish', async () => {
    let destroys = 0
    let creations = 0
    const slowRequestStarted = Promise.withResolvers<void>()
    const concurrentRelease = Promise.withResolvers<void>()
    const concurrentStarted = Promise.withResolvers<void>()
    const client = makeMockClient({
      lookupAccounts: async (ids) => {
        if (ids[0] === 1n) {
          slowRequestStarted.resolve()
          return await new Promise<never>(() => {})
        }
        if (ids[0] === 2n) {
          concurrentStarted.resolve()
          await concurrentRelease.promise
          return []
        }
        return []
      },
      destroy: () => {
        destroys += 1
      },
    })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const tb = yield* makeTigerBeetleRequestClient(
            { ...fixtureConfig, operationTimeoutMs: 40 },
            {
              createClient: () => {
                creations += 1
                return client
              },
              resolveReplicaAddresses: () => Effect.succeed(['10.0.0.1:3000', '10.0.0.2:3000']),
            },
          )

          // 1) Operation timeout on a slow request must NOT destroy the shared client.
          const timedOut = yield* Effect.flip(tb.request('slow-timeout', (active) => active.lookupAccounts([1n])))
          expect(timedOut.message).toContain('timed out after 40ms')
          expect(destroys).toBe(0)
          expect(tb.generation()).toBe(0)

          // 2) Caller fiber interruption must NOT destroy the shared client or disrupt a concurrent healthy request.
          const healthyFiber = yield* tb
            .request('healthy-concurrent', (active) => active.lookupAccounts([2n]))
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => concurrentStarted.promise)

          const interruptedFiber = yield* tb
            .request('caller-cancelled', (active) => active.lookupAccounts([1n]))
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => slowRequestStarted.promise)
          yield* Fiber.interrupt(interruptedFiber)
          expect(destroys).toBe(0)
          expect(tb.generation()).toBe(0)

          // The concurrent request completes cleanly on the exact same client instance.
          concurrentRelease.resolve()
          expect(yield* Fiber.join(healthyFiber)).toEqual([])
          expect(yield* tb.request('post-timeout-probe', (active) => active.lookupAccounts([3n]))).toEqual([])
          expect(creations).toBe(1)
          expect(destroys).toBe(0)
        }),
      ),
    )

    // Scope exit destroys the client once.
    expect(destroys).toBe(1)
  })

  test('preserves the client on ERR_TOO_MUCH_DATA and replaces it on ERR_CLIENT_EVICTED using 2-of-3 quorum reconnect', async () => {
    const closeCounts = [0, 0]
    const seenReplicaLists: Array<Array<string | number>> = []
    let lookupCalls = 0
    const firstClient = makeMockClient({
      lookupAccounts: async () => {
        lookupCalls += 1
        if (lookupCalls === 1) throw new RequestError(ErrorCodes.ERR_TOO_MUCH_DATA)
        throw new RequestError(ErrorCodes.ERR_CLIENT_EVICTED)
      },
      destroy: () => {
        closeCounts[0] += 1
      },
    })
    const secondClient = makeMockClient({
      lookupAccounts: async () => [],
      destroy: () => {
        closeCounts[1] += 1
      },
    })
    let resolvePass = 0
    const lastKnownAddresses = new Map<string, string>()

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const tb = yield* makeTigerBeetleRequestClient(
            {
              ...fixtureConfig,
              operationTimeoutMs: 500,
              tigerBeetle: {
                ...fixtureConfig.tigerBeetle,
                replicaAddresses: ['ledger-0.test:3000', 'ledger-1.test:3000', 'ledger-2.test:3000'],
              },
            },
            {
              createClient: (options) => {
                seenReplicaLists.push([...options.replica_addresses])
                return seenReplicaLists.length === 1 ? firstClient : secondClient
              },
              resolveReplicaAddresses: (addresses) => {
                resolvePass += 1
                // Second connect simulates pod ledger-1 restarting while quorum (2 of 3) stays up;
                // slot 1 preserves its last known IP rather than shifting slot 2 into index 1.
                return resolveReplicaAddresses(
                  addresses,
                  (hostname) => {
                    if (resolvePass === 2 && hostname === 'ledger-1.test') {
                      return Effect.fail(new TigerBeetleTransportError('resolve-replica-addresses', 'ENOTFOUND'))
                    }
                    const octet = hostname === 'ledger-0.test' ? 1 : hostname === 'ledger-1.test' ? 2 : 3
                    return Effect.succeed([`10.244.0.${octet}`])
                  },
                  lastKnownAddresses,
                )
              },
            },
          )

          // ERR_TOO_MUCH_DATA fails the call without destroying or rotating the client.
          const tooMuchData = yield* Effect.flip(tb.request('batch-read', (active) => active.lookupAccounts([1n])))
          expect(tooMuchData.message).toContain('Too much data')
          expect(closeCounts).toEqual([0, 0])
          expect(tb.generation()).toBe(0)

          // ERR_CLIENT_EVICTED is unrecoverable: invalidates and destroys firstClient, defers reconnect.
          const evicted = yield* Effect.flip(tb.request('evicted-read', (active) => active.lookupAccounts([1n])))
          expect(evicted.message).toContain('Client was evicted')
          expect(closeCounts).toEqual([1, 0])
          expect(tb.generation()).toBe(1)
          expect(seenReplicaLists).toHaveLength(1)

          // Next request reconnects cleanly with full 3-slot positional addresses (reusing cached slot 1).
          expect(yield* tb.request('recovered-read', (active) => active.lookupAccounts([1n]))).toEqual([])
          expect(seenReplicaLists).toEqual([
            ['10.244.0.1:3000', '10.244.0.2:3000', '10.244.0.3:3000'],
            ['10.244.0.1:3000', '10.244.0.2:3000', '10.244.0.3:3000'],
          ])
        }),
      ),
    )

    expect(closeCounts).toEqual([1, 1])
  })

  test('rotates a wedged client after 3 consecutive transport timeouts and resets the streak on any intervening success', async () => {
    expect(tigerBeetleConsecutiveTimeoutRotationThreshold).toBe(3)
    const closeCounts = [0, 0]
    const seenReplicaLists: Array<Array<string | number>> = []
    let resolvePass = 0
    const wedgedClient = makeMockClient({
      lookupAccounts: async (ids) => {
        if (ids[0] === 99n) return []
        return await new Promise<never>(() => {})
      },
      destroy: () => {
        closeCounts[0] += 1
      },
    })
    const rotatedClient = makeMockClient({
      lookupAccounts: async () => [],
      destroy: () => {
        closeCounts[1] += 1
      },
    })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const tb = yield* makeTigerBeetleRequestClient(
            {
              ...fixtureConfig,
              operationTimeoutMs: 25,
              tigerBeetle: {
                ...fixtureConfig.tigerBeetle,
                replicaAddresses: ['ledger-0.test:3000', 'ledger-1.test:3000', 'ledger-2.test:3000'],
              },
            },
            {
              createClient: (options) => {
                seenReplicaLists.push([...options.replica_addresses])
                return seenReplicaLists.length === 1 ? wedgedClient : rotatedClient
              },
              resolveReplicaAddresses: (addresses) => {
                resolvePass += 1
                // After Pod IP rotation, second DNS pass returns fresh Pod IPs.
                const subnet = resolvePass === 1 ? '10.244.1' : '10.244.2'
                return resolveReplicaAddresses(addresses, (hostname) => {
                  const octet = hostname === 'ledger-0.test' ? 1 : hostname === 'ledger-1.test' ? 2 : 3
                  return Effect.succeed([`${subnet}.${octet}`])
                })
              },
            },
          )

          // Two transport timeouts keep the same client alive.
          yield* Effect.flip(tb.request('timeout-1', (active) => active.lookupAccounts([1n])))
          yield* Effect.flip(tb.request('timeout-2', (active) => active.lookupAccounts([1n])))
          expect(closeCounts).toEqual([0, 0])
          expect(tb.generation()).toBe(0)

          // An intervening success resets the consecutive timeout streak back to 0.
          expect(yield* tb.request('healthy-reset', (active) => active.lookupAccounts([99n]))).toEqual([])

          // Two more transport timeouts + a caller interruption still do NOT rotate because streak is 2 (< 3).
          yield* Effect.flip(tb.request('timeout-after-reset-1', (active) => active.lookupAccounts([1n])))
          yield* Effect.flip(tb.request('timeout-after-reset-2', (active) => active.lookupAccounts([1n])))
          const callerCancelled = yield* tb
            .request('caller-interrupt', (active) => active.lookupAccounts([1n]))
            .pipe(Effect.timeout(5), Effect.result)
          expect(callerCancelled._tag).toBe('Failure')
          expect(closeCounts).toEqual([0, 0])
          expect(tb.generation()).toBe(0)

          // The 3rd consecutive transport timeout rotates the wedged client and defers fresh DNS resolution.
          yield* Effect.flip(tb.request('timeout-after-reset-3', (active) => active.lookupAccounts([1n])))
          expect(closeCounts).toEqual([1, 0])
          expect(tb.generation()).toBe(1)
          expect(seenReplicaLists).toHaveLength(1)

          // Next request re-resolves headless DNS and connects to the rotated Pod IPs.
          expect(yield* tb.request('post-rotation-read', (active) => active.lookupAccounts([1n]))).toEqual([])
          expect(resolvePass).toBe(2)
          expect(seenReplicaLists).toEqual([
            ['10.244.1.1:3000', '10.244.1.2:3000', '10.244.1.3:3000'],
            ['10.244.2.1:3000', '10.244.2.2:3000', '10.244.2.3:3000'],
          ])
        }),
      ),
    )

    expect(closeCounts).toEqual([1, 1])
  })
})
