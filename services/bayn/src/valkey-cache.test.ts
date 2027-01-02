import { describe, expect, test } from 'bun:test'
import { NodeRedis } from '@effect/platform-node'
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Metric, Option, Result } from 'effect'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'
import { ConnectionTimeoutError, SocketClosedUnexpectedlyError, SocketTimeoutError, TimeoutError } from 'redis'

import {
  makeValkeyCache,
  maximumValkeyTtlMs,
  maximumValkeyValueLength,
  ValkeyCache,
  ValkeyCacheError,
  ValkeyCacheInputError,
  ValkeyCacheLive,
  ValkeyFailureCategory,
  ValkeyReplicaRedis,
  valkeyReplicaClientOptions,
} from './valkey-cache'

const transportFixture = async (
  mode:
    | 'miss'
    | 'hold'
    | 'error'
    | 'handshake-hold'
    | 'write'
    | 'unreplicated'
    | 'delayed-replica'
    | 'replica-timeout'
    | 'first-wait-timeout'
    | 'set-timeout'
    | 'partial-write-error'
    | 'disconnect'
    | 'tracking'
    | 'wait-barrier',
) => {
  const { createServer } = await import('node:net')
  const outerDeadline = [
    'replica-timeout',
    'unreplicated',
    'first-wait-timeout',
    'set-timeout',
    'wait-barrier',
  ].includes(mode)
  let response = mode
  const received = Promise.withResolvers<void>()
  const secondWriteReceived = Promise.withResolvers<void>()
  let waitReceived = Promise.withResolvers<void>()
  const pendingWaitReleases: PromiseWithResolvers<number>[] = []
  const closedPromises: Promise<void>[] = []
  let connections = 0
  let closes = 0
  let writes = 0
  const waits: string[][] = []
  const values = new Map<string, string>()
  const trackedCommands: string[] = []
  const existsCommands: string[][] = []
  const getCommands: string[] = []
  const mgetCommands: string[][] = []
  let nextExists: { readonly reply: string; readonly value?: string } | undefined
  let nextReadError: string | undefined
  let nextWriteError: string | undefined
  const server = createServer((socket) => {
    connections++
    const connectionClosed = Promise.withResolvers<void>()
    closedPromises.push(connectionClosed.promise)
    let buffer = ''
    socket.on('data', (data) => {
      buffer += data.toString()
      while (buffer.length > 0) {
        const head = buffer.indexOf('\r\n')
        if (head < 0) return
        const count = Number(buffer.slice(1, head))
        const args: string[] = []
        let offset = head + 2
        for (let i = 0; i < count; i++) {
          const end = buffer.indexOf('\r\n', offset)
          if (end < 0) return
          const length = Number(buffer.slice(offset + 1, end))
          if (buffer.length < end + 2 + length + 2) return
          args.push(buffer.slice(end + 2, end + 2 + length))
          offset = end + 2 + length + 2
        }
        buffer = buffer.slice(offset)
        if (args[0] === 'HELLO' && (mode === 'tracking' || mode === 'wait-barrier')) {
          socket.write('%2\r\n+proto\r\n:3\r\n+id\r\n:1\r\n')
        } else if (args[0]?.toUpperCase() === 'CLIENT') {
          if (args[1] === 'TRACKING') trackedCommands.push(args.join(' '))
          if (response === 'handshake-hold') received.resolve()
          else socket.write('+OK\r\n')
        } else if (args[0]?.toUpperCase() === 'GET') {
          received.resolve()
          getCommands.push(args[1] ?? '')
          if (nextReadError !== undefined) {
            const errorReply = nextReadError
            nextReadError = undefined
            socket.write(errorReply)
          } else if (response === 'miss') socket.write('$-1\r\n')
          else if (
            response === 'write' ||
            response === 'unreplicated' ||
            response === 'delayed-replica' ||
            mode === 'tracking' ||
            mode === 'wait-barrier'
          ) {
            const value = values.get(args[1] ?? '')
            if (mode === 'tracking' || mode === 'wait-barrier') trackedCommands.push('GET')
            socket.write(
              value === undefined
                ? mode === 'tracking' || mode === 'wait-barrier'
                  ? '_\r\n'
                  : '$-1\r\n'
                : `$${Buffer.byteLength(value)}\r\n${value}\r\n`,
            )
          } else if (response === 'error') socket.write('-WRONGTYPE fixture\r\n')
          else if (response === 'disconnect') socket.end()
        } else if (args[0]?.toUpperCase() === 'MGET') {
          received.resolve()
          const keys = args.slice(1)
          mgetCommands.push(keys)
          if (nextReadError !== undefined) {
            const errorReply = nextReadError
            nextReadError = undefined
            socket.write(errorReply)
          } else if (response === 'error') {
            socket.write('-WRONGTYPE fixture\r\n')
          } else if (response === 'disconnect') {
            socket.end()
          } else {
            const parts = [`*${keys.length}\r\n`]
            for (const key of keys) {
              const value = values.get(key)
              parts.push(
                value === undefined
                  ? mode === 'tracking' || mode === 'wait-barrier'
                    ? '_\r\n'
                    : '$-1\r\n'
                  : `$${Buffer.byteLength(value)}\r\n${value}\r\n`,
              )
            }
            socket.write(parts.join(''))
          }
        } else if (args[0]?.toUpperCase() === 'EXISTS') {
          const keys = args.slice(1)
          existsCommands.push(keys)
          if (mode === 'tracking' || mode === 'wait-barrier') trackedCommands.push('EXISTS')
          if (nextExists !== undefined) {
            if (nextExists.value !== undefined && keys[0] !== undefined) values.set(keys[0], nextExists.value)
            socket.write(nextExists.reply)
            nextExists = undefined
          } else {
            let existing = 0
            for (const key of keys) {
              if (values.has(key)) existing++
            }
            socket.write(`:${existing}\r\n`)
          }
        } else if (args[0]?.toUpperCase() === 'SET') {
          writes++
          if (writes === 2) secondWriteReceived.resolve()
          values.set(args[1] ?? '', args[2] ?? '')
          if (nextWriteError !== undefined) {
            const errorReply = nextWriteError
            nextWriteError = undefined
            socket.write(errorReply)
          } else if (response === 'error' || (response === 'partial-write-error' && writes === 2))
            socket.write('-WRONGTYPE fixture\r\n')
          else if (response !== 'set-timeout') socket.write('+OK\r\n')
        } else if (args[0]?.toUpperCase() === 'DEL') {
          values.delete(args[1] ?? '')
          socket.write(':1\r\n')
        } else if (args[0]?.toUpperCase() === 'WAIT') {
          waits.push(args.slice(1))
          if (mode === 'wait-barrier') {
            const currentRelease = Promise.withResolvers<number>()
            pendingWaitReleases.push(currentRelease)
            const currentWait = waitReceived
            waitReceived = Promise.withResolvers<void>()
            currentWait.resolve()
            void currentRelease.promise.then((acked) => {
              if (!socket.destroyed) socket.write(`:${acked}\r\n`)
            })
          } else if (response !== 'first-wait-timeout' && (response !== 'replica-timeout' || waits.length === 1))
            socket.write(
              response === 'unreplicated' ||
                response === 'replica-timeout' ||
                (response === 'delayed-replica' && waits.length <= 2)
                ? ':0\r\n'
                : ':1\r\n',
            )
        } else if (args[0]?.toUpperCase() === 'PING') {
          if (
            response !== 'hold' &&
            response !== 'handshake-hold' &&
            response !== 'replica-timeout' &&
            response !== 'first-wait-timeout' &&
            response !== 'set-timeout' &&
            response !== 'wait-barrier'
          )
            socket.write('+PONG\r\n')
        } else socket.write('-ERR unsupported fixture command\r\n')
      }
    })
    socket.on('close', () => {
      closes++
      connectionClosed.resolve()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP test listener')
  const redisLayer = NodeRedis.layer({
    ...(mode === 'tracking' || mode === 'wait-barrier' ? { RESP: 3, emitInvalidate: true } : { RESP: 2 }),
    disableOfflineQueue: true,
    commandOptions: { timeout: outerDeadline ? 2000 : 100 },
    pingInterval: 100,
    socket: {
      host: '127.0.0.1',
      port: address.port,
      reconnectStrategy: false,
      connectTimeout: 100,
      socketTimeout: outerDeadline ? 3000 : 250,
    },
  })
  return {
    received: received.promise,
    secondWriteReceived: secondWriteReceived.promise,
    nextWaitReceived: () => waitReceived.promise,
    releaseWait: (acked = 1) => {
      const next = pendingWaitReleases.shift()
      if (next === undefined) throw new Error('No pending WAIT command to release')
      next.resolve(acked)
    },
    closed: () => Promise.all(closedPromises).then(() => undefined),
    connections: () => connections,
    closes: () => closes,
    writes: () => writes,
    waits: () => waits,
    trackedCommands,
    existsCommands,
    getCommands,
    mgetCommands,
    setValue: (key: string, value: string) => values.set(key, value),
    replyToNextExists: (reply: string, value?: string) => {
      nextExists = { reply, ...(value === undefined ? {} : { value }) }
    },
    failNextRead: (reply = '-ERR fixture read failure\r\n') => {
      nextReadError = reply
    },
    failNextWrite: (reply = '-ERR fixture write failure\r\n') => {
      nextWriteError = reply
    },
    resumeReads: () => {
      response = 'miss'
    },
    stop: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
    redisLayer,
    replicaLayer: Layer.effect(
      ValkeyReplicaRedis,
      Effect.map(NodeRedis.NodeRedis, ({ client }) => ValkeyReplicaRedis.of({ client })),
    ).pipe(Layer.provide(redisLayer)),
    layer: Layer.effect(ValkeyCache, makeValkeyCache).pipe(Layer.provide(redisLayer)),
  }
}

const runTransport = async <A, E>(
  mode: 'miss' | 'hold' | 'error' | 'handshake-hold' | 'write' | 'unreplicated' | 'delayed-replica' | 'disconnect',
  effect: Effect.Effect<A, E, ValkeyCache>,
  expectedCloses?: number,
) => {
  const fixture = await transportFixture(mode)
  try {
    const result = await effect.pipe(
      Effect.provide(fixture.layer),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.result,
      Effect.runPromise,
    )
    await fixture.closed()
    expect(fixture.closes()).toBe(expectedCloses ?? fixture.connections())
    return result
  } finally {
    await fixture.stop()
  }
}

const operation = <A, E>(f: (cache: ValkeyCache['Service']) => Effect.Effect<A, E>) => Effect.flatMap(ValkeyCache, f)

describe('required native Effect Valkey binding', () => {
  test('uses EXISTS until a tracking push, missing key or socket failure revokes the matching payload version', async () => {
    const fixture = await transportFixture('tracking')
    const key = 'bayn:tracked'
    fixture.setValue(key, 'original')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          const original = yield* cache.getVersioned(key)
          if (original._tag !== 'Value') throw new Error('expected the first payload')
          expect(yield* cache.getVersioned(key, original.version)).toEqual({ _tag: 'Unchanged' })
          expect(fixture.trackedCommands).toEqual(['CLIENT TRACKING ON', 'GET', 'EXISTS'])

          // An independent reader sharing this client must not evict the publisher's tracked version.
          expect(yield* cache.getVersioned(key)).toMatchObject({ _tag: 'Value', version: original.version })
          expect(yield* cache.getVersioned(key, original.version)).toEqual({ _tag: 'Unchanged' })

          // The key still exists, but a peer overwrote it before the server handled EXISTS.
          fixture.replyToNextExists(`>2\r\n+invalidate\r\n*1\r\n$${key.length}\r\n${key}\r\n:1\r\n`, 'changed')
          const changed = yield* cache.getVersioned(key, original.version)
          if (changed._tag !== 'Value') throw new Error('expected the overwritten payload')
          expect(changed.value).toBe('changed')
          expect(changed.version).not.toBe(original.version)
          expect(fixture.trackedCommands.slice(-2)).toEqual(['EXISTS', 'GET'])

          fixture.replyToNextExists(':0\r\n')
          expect(yield* cache.getVersioned(key, changed.version)).toEqual({ _tag: 'Missing' })
          expect(fixture.trackedCommands.at(-1)).toBe('EXISTS')
          const reloaded = yield* cache.getVersioned(key)
          if (reloaded._tag !== 'Value') throw new Error('expected a new payload version')
          fixture.replyToNextExists('-ERR fixture connection failure\r\n')
          expect(yield* cache.getVersioned(key, reloaded.version).pipe(Effect.flip)).toMatchObject({
            operation: 'exists',
            category: ValkeyFailureCategory.CommandFailed,
          })
          fixture.setValue(key, 'new connection')
          const reconnected = yield* cache.getVersioned(key, reloaded.version)
          expect(reconnected).toMatchObject({ _tag: 'Value', value: 'new connection' })
          expect(fixture.trackedCommands.slice(-3)).toEqual(['EXISTS', 'CLIENT TRACKING ON', 'GET'])
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })

  test('verifies multiple distinct keys in one EXISTS RTT and enforces RESP3 tracking on existsAll', async () => {
    const fixture = await transportFixture('tracking')
    const snapshotKey = 'bayn:snapshot:v2'
    const historyKey = 'bayn:history:v1'
    fixture.setValue(snapshotKey, 'envelope')
    fixture.setValue(historyKey, 'gz1:core')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          // Deduplicates repeated keys so EXISTS returning count === uniqueKeys.length is exact.
          expect(yield* cache.existsAll([snapshotKey, 'bayn:missing', snapshotKey])).toBe(false)
          expect(fixture.existsCommands.at(-1)).toEqual([snapshotKey, 'bayn:missing'])
          expect(yield* cache.existsAll([snapshotKey, historyKey, snapshotKey])).toBe(true)
          expect(fixture.existsCommands.at(-1)).toEqual([snapshotKey, historyKey])

          const snap = yield* cache.getVersioned(snapshotKey)
          const hist = yield* cache.getVersioned(historyKey)
          if (snap._tag !== 'Value' || hist._tag !== 'Value') throw new Error('expected both payloads')
          const existsBefore = fixture.existsCommands.length
          const trackedBefore = fixture.trackedCommands.length

          expect(yield* cache.existsAll([snapshotKey, historyKey], [snap.version, hist.version])).toBe(true)
          expect(fixture.existsCommands.slice(existsBefore)).toEqual([[snapshotKey, historyKey]])
          expect(fixture.trackedCommands.slice(trackedBefore)).toEqual(['EXISTS'])

          // Touching tracked versions via existsAll keeps long-lived keys hot in the 16-entry LRU.
          for (let index = 0; index < 15; index++) {
            const rotatingKey = `bayn:rotating:${index}`
            fixture.setValue(rotatingKey, `v-${index}`)
            yield* cache.getVersioned(rotatingKey)
            expect(yield* cache.existsAll([snapshotKey, historyKey], [snap.version, hist.version])).toBe(true)
          }

          // A RESP3 invalidation push for the history key revokes existsAll even when both keys still exist.
          fixture.replyToNextExists(`>2\r\n+invalidate\r\n*1\r\n$${historyKey.length}\r\n${historyKey}\r\n:2\r\n`)
          expect(yield* cache.existsAll([snapshotKey, historyKey], [snap.version, hist.version])).toBe(false)

          // Subsequent check with the now-revoked version short-circuits in 0 RTTs.
          const countAfterInvalidation = fixture.existsCommands.length
          expect(yield* cache.existsAll([snapshotKey, historyKey], [snap.version, hist.version])).toBe(false)
          expect(fixture.existsCommands.length).toBe(countAfterInvalidation)
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      await fixture.closed()
      expect(fixture.closes()).toBe(1)
    } finally {
      await fixture.stop()
    }
  })

  test('isolates read commands from in-flight putAll WAIT barriers and preserves read-your-own-writes', async () => {
    const fixture = await transportFixture('wait-barrier')
    const trackedKey = 'bayn:tracked-state'
    const writeKey = 'bayn:written-snapshot'
    fixture.setValue(trackedKey, 'state-v1')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          const initial = yield* cache.getVersioned(trackedKey)
          if (initial._tag !== 'Value') throw new Error('expected initial tracked value')

          // Start a write batch that commits SET and then blocks on WAIT 1 250.
          const firstWait = fixture.nextWaitReceived()
          const writeFiber = yield* cache
            .putAll([
              { key: writeKey, value: 'snap-v1', ttlMs: 60_000 },
              { key: 'bayn:written-state', value: 'state-v2', ttlMs: 60_000 },
            ])
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => firstWait)

          // Concurrent reads MUST complete on the read lane while the write lane is blocked on WAIT.
          expect(Option.getOrNull(yield* cache.get(writeKey))).toBe('snap-v1')
          expect(yield* cache.getVersioned(trackedKey, initial.version)).toEqual({ _tag: 'Unchanged' })
          expect(yield* cache.existsAll([trackedKey], [initial.version])).toBe(true)

          // Complete the blocked WAIT barrier cleanly.
          fixture.releaseWait(1)
          yield* Fiber.join(writeFiber)
          expect(fixture.connections()).toBe(2)

          // Read-your-own-writes: overwriting a tracked key via the write lane invalidates its read-lane version.
          const secondWait = fixture.nextWaitReceived()
          const overwriteFiber = yield* cache
            .put({ key: trackedKey, value: 'state-v2', ttlMs: 60_000 })
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => secondWait)
          fixture.releaseWait(1)
          yield* Fiber.join(overwriteFiber)
          expect(yield* cache.existsAll([trackedKey], [initial.version])).toBe(false)
          const updated = yield* cache.getVersioned(trackedKey, initial.version)
          expect(updated).toMatchObject({ _tag: 'Value', value: 'state-v2' })
          if (updated._tag !== 'Value') throw new Error('expected updated payload')

          // Removing a tracked key via the write lane also revokes its read-lane version immediately.
          yield* cache.remove(trackedKey)
          expect(yield* cache.getVersioned(trackedKey, updated.version)).toEqual({ _tag: 'Missing' })
          expect(Option.isNone(yield* cache.get(trackedKey))).toBe(true)
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      await fixture.closed()
      expect(fixture.closes()).toBe(fixture.connections())
      // Only the read connection enabled CLIENT TRACKING ON; the duplicated write connection did not.
      expect(fixture.trackedCommands.filter((cmd) => cmd === 'CLIENT TRACKING ON')).toHaveLength(1)
    } finally {
      await fixture.stop()
    }
  })

  test('write and read connection faults stay isolated across lanes and reconnect independently', async () => {
    const fixture = await transportFixture('wait-barrier')
    const trackedKey = 'bayn:isolated-read'
    fixture.setValue(trackedKey, 'stable')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          const initial = yield* cache.getVersioned(trackedKey)
          if (initial._tag !== 'Value') throw new Error('expected tracked read')

          // A write failure destroys only the write socket; the read socket keeps its tracked version.
          fixture.failNextWrite()
          const failedWrite = yield* cache.put({ key: 'bayn:other-key', value: 'x', ttlMs: 60_000 }).pipe(Effect.result)
          expect(Result.isFailure(failedWrite)).toBe(true)
          expect(yield* cache.getVersioned(trackedKey, initial.version)).toEqual({ _tag: 'Unchanged' })

          // Reconnect write lane and hold it on WAIT while a read failure destroys and reconnects only the read lane.
          const waitReady = fixture.nextWaitReceived()
          const writeFiber = yield* cache
            .put({ key: 'bayn:other-key', value: 'recovered', ttlMs: 60_000 })
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => waitReady)

          fixture.failNextRead()
          expect(Result.isFailure(yield* cache.get(trackedKey).pipe(Effect.result))).toBe(true)
          expect(Option.getOrNull(yield* cache.get(trackedKey))).toBe('stable')

          fixture.releaseWait(1)
          yield* Fiber.join(writeFiber)
          expect(Option.getOrNull(yield* cache.get('bayn:other-key'))).toBe('recovered')
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      await fixture.closed()
      expect(fixture.closes()).toBe(fixture.connections())
    } finally {
      await fixture.stop()
    }
  })

  test('missing configuration fails startup without an operation', async () => {
    const result = await Effect.void.pipe(
      Effect.provide(ValkeyCacheLive),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      Effect.result,
      Effect.runPromise,
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(ValkeyCacheError)
  })
  test('shares the native scoped connection across concurrent reads', async () => {
    const result = await runTransport(
      'miss',
      operation((cache) => Effect.all([cache.get('bayn:first'), cache.get('bayn:second')], { concurrency: 2 })),
    )
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) expect(result.success.every(Option.isNone)).toBe(true)
  })
  test('publishes and reads real broker-sized values after replica acknowledgement', async () => {
    const result = await runTransport(
      'write',
      operation((cache) =>
        Effect.gen(function* () {
          const value = 'x'.repeat(768_935)
          yield* cache.put({ key: 'bayn:large', value, ttlMs: 60_000 })
          expect(Option.getOrNull(yield* cache.get('bayn:large'))).toBe(value)
          yield* cache.remove('bayn:large')
          expect(Option.isNone(yield* cache.get('bayn:large'))).toBe(true)
          return yield* PrometheusMetrics.format()
        }),
      ),
    )
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      for (const stage of ['put', 'set', 'replica-ack'])
        expect(result.success).toMatch(
          new RegExp(`bayn_operation_duration_seconds_count\\{[^\\n]*stage="bayn.valkey.${stage}"[^\\n]*\\} 1`),
        )
      expect(result.success).toMatch(/bayn_valkey_reads_total\{[^\n]*outcome="hit"[^\n]*\} 1/)
      expect(result.success).toMatch(/bayn_valkey_reads_total\{[^\n]*outcome="miss"[^\n]*\} 1/)
      expect(result.success).not.toContain('bayn:large')
      expect(result.success).not.toContain('x'.repeat(100))
      expect(result.success).not.toContain('bayn_valkey_last_failure_timestamp_seconds')
    }
  })
  test.each(['write', 'delayed-replica'] as const)(
    'a payload pair shares the native %s acknowledgement without replaying either SET',
    async (mode) => {
      const fixture = await transportFixture(mode)
      try {
        await operation((cache) =>
          Effect.gen(function* () {
            yield* cache.putAll([
              { key: 'bayn:snapshot', value: 'snapshot', ttlMs: 60_000 },
              { key: 'bayn:state', value: 'state', ttlMs: 60_000 },
            ])
            expect(Option.getOrNull(yield* cache.get('bayn:snapshot'))).toBe('snapshot')
            expect(Option.getOrNull(yield* cache.get('bayn:state'))).toBe('state')
          }),
        ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
        expect(fixture.writes()).toBe(2)
        expect(fixture.waits()).toHaveLength(mode === 'write' ? 1 : 3)
        expect(fixture.waits().every((args) => args[0] === '1' && args[1] === '250')).toBe(true)
        await fixture.closed()
        expect(fixture.closes()).toBe(2)
      } finally {
        await fixture.stop()
      }
    },
  )
  test('a failed batch cannot acknowledge or replay uncertain writes when the next command reconnects', async () => {
    const fixture = await transportFixture('partial-write-error')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          const result = yield* cache
            .putAll([
              { key: 'bayn:snapshot', value: 'snapshot', ttlMs: 60_000 },
              { key: 'bayn:state', value: 'state', ttlMs: 60_000 },
            ])
            .pipe(Effect.result)
          expect(Result.isFailure(result)).toBe(true)
          fixture.resumeReads()
          expect(Option.isNone(yield* cache.get('bayn:next'))).toBe(true)
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      expect(fixture.writes()).toBe(2)
      expect(fixture.waits()).toHaveLength(0)
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test('interrupting a batch cancels both native SET requests without acknowledging partial publication', async () => {
    const fixture = await transportFixture('set-timeout')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          const fiber = yield* cache
            .putAll([
              { key: 'bayn:snapshot', value: 'snapshot', ttlMs: 60_000 },
              { key: 'bayn:state', value: 'state', ttlMs: 60_000 },
            ])
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => fixture.secondWriteReceived)
          expect(fixture.writes()).toBe(2)
          yield* Fiber.interrupt(fiber)
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      expect(fixture.waits()).toHaveLength(0)
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test('the first put failure exports its event time without a prior counter sample', async () => {
    const result = await runTransport(
      'error',
      operation((cache) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(60_000)
          expect(yield* PrometheusMetrics.format()).not.toContain('bayn_valkey_last_failure_timestamp_seconds')
          yield* cache.put({ key: 'invalid', value: 'value', ttlMs: 1000 }).pipe(Effect.exit)
          expect(yield* PrometheusMetrics.format()).not.toContain('bayn_valkey_last_failure_timestamp_seconds')
          yield* cache.put({ key: 'bayn:private-key', value: 'value', ttlMs: 1000 }).pipe(Effect.exit)
          yield* TestClock.setTime(120_000)
          return yield* PrometheusMetrics.format()
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      expect(result.success).toMatch(
        /bayn_valkey_last_failure_timestamp_seconds\{(?=[^\n]*category="command_failed")(?=[^\n]*cause_category="command_failed")(?=[^\n]*operation="put")[^\n]*\} 60/,
      )
      expect(result.success).toMatch(/bayn_valkey_failures_total\{[^\n]*operation="put"[^\n]*\} 1/)
      expect(result.success).not.toContain('bayn:private-key')
      expect(result.success).not.toContain('WRONGTYPE')
    }
  })
  test('exports bounded failure categories without keys or native error text', async () => {
    const result = await runTransport(
      'error',
      operation((cache) =>
        Effect.gen(function* () {
          yield* cache.get('bayn:private-key').pipe(Effect.exit)
          return yield* PrometheusMetrics.format()
        }),
      ),
    )
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      expect(result.success).toMatch(
        /bayn_valkey_failures_total\{(?=[^\n]*category="command_failed")(?=[^\n]*operation="get")[^\n]*\} 1/,
      )
      expect(result.success).not.toContain('bayn:private-key')
      expect(result.success).not.toContain('WRONGTYPE')
      expect(result.success).not.toContain('bayn_valkey_reads_total')
    }
  })
  test('replica acknowledgement uses the remaining command budget without replaying the write', async () => {
    const fixture = await transportFixture('delayed-replica')
    try {
      const result = await operation((cache) =>
        cache.put({ key: 'bayn:test', value: 'value', ttlMs: 1000 }).pipe(Effect.andThen(cache.get('bayn:test'))),
      ).pipe(Effect.provide(fixture.layer), Effect.result, Effect.runPromise)
      expect(Result.isSuccess(result)).toBe(true)
      if (Result.isSuccess(result)) expect(Option.getOrNull(result.success)).toBe('value')
      expect(fixture.writes()).toBe(1)
      expect(fixture.waits()).toEqual([
        ['1', '250'],
        ['1', '250'],
        ['1', '250'],
      ])
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test('a connection lost after SET cannot acknowledge the publication on a new connection', async () => {
    let open = true
    let connections = 0
    let writes = 0
    let waits = 0
    const closed = new SocketClosedUnexpectedlyError()
    const client = {
      get isOpen() {
        return open
      },
      connect: async () => {
        connections++
        open = true
      },
      destroy: () => {
        open = false
      },
      withAbortSignal: () => ({
        set: async () => {
          writes++
          open = false
          return 'OK'
        },
        wait: async () => {
          waits++
          if (!open) throw closed
          return 1
        },
      }),
    } as unknown as NodeRedis.NodeRedis['Service']['client']
    const result = await operation((cache) => cache.put({ key: 'bayn:test', value: 'value', ttlMs: 1000 })).pipe(
      Effect.provide(
        Layer.effect(ValkeyCache, makeValkeyCache).pipe(
          Layer.provide(Layer.succeed(NodeRedis.NodeRedis, { client, use: () => Effect.die('unused') })),
        ),
      ),
      Effect.result,
      Effect.runPromise,
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ValkeyCacheError)
      if (result.failure instanceof ValkeyCacheError) {
        expect(result.failure.category).toBe(ValkeyFailureCategory.Transport)
        expect(result.failure.cause).toBe(closed)
      }
    }
    expect(writes).toBe(1)
    expect(waits).toBe(1)
    expect(connections).toBe(0)
  })
  test('a missing replica acknowledgement fails at the command deadline with a separate typed cause', async () => {
    const fixture = await transportFixture('unreplicated')
    try {
      const result = await operation((cache) => cache.put({ key: 'bayn:test', value: 'value', ttlMs: 1000 })).pipe(
        Effect.provide(fixture.layer),
        Effect.result,
        Effect.runPromise,
      )
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result) && result.failure instanceof ValkeyCacheError) {
        expect(String(result.failure.cause)).toContain('replica')
        expect(result.failure.message).toBe('Valkey command exceeded its deadline')
        expect(result.failure.category).toBe(ValkeyFailureCategory.OperationDeadline)
        expect(result.failure.causeCategory).toBe(ValkeyFailureCategory.ReplicaAcknowledgement)
      }
      expect(fixture.writes()).toBe(1)
      expect(fixture.waits().length).toBeGreaterThan(2)
      expect(fixture.waits().every((args) => args.length === 2 && args[0] === '1' && args[1] === '250')).toBe(true)
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test('replica acknowledgement retry cannot outlive the command deadline', async () => {
    const fixture = await transportFixture('replica-timeout')
    try {
      const result = await operation((cache) => cache.put({ key: 'bayn:test', value: 'value', ttlMs: 1000 })).pipe(
        Effect.provide(fixture.layer),
        Effect.result,
        Effect.runPromise,
      )
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result) && result.failure instanceof ValkeyCacheError) {
        expect(result.failure.message).toBe('Valkey command exceeded its deadline')
        expect(result.failure.category).toBe(ValkeyFailureCategory.OperationDeadline)
        expect(result.failure.causeCategory).toBe(ValkeyFailureCategory.ReplicaAcknowledgement)
        expect(String(result.failure.cause)).toContain('replica')
      }
      expect(fixture.writes()).toBe(1)
      expect(fixture.waits()).toEqual([
        ['1', '250'],
        ['1', '250'],
      ])
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test.each(['first-wait-timeout', 'set-timeout'] as const)(
    '%s cannot invent a missing acknowledgement cause',
    async (mode) => {
      const fixture = await transportFixture(mode)
      try {
        const result = await operation((cache) => cache.put({ key: 'bayn:test', value: 'value', ttlMs: 1000 })).pipe(
          Effect.provide(fixture.layer),
          Effect.result,
          Effect.runPromise,
        )
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure).toBeInstanceOf(ValkeyCacheError)
          if (result.failure instanceof ValkeyCacheError) {
            expect(result.failure.category).toBe(ValkeyFailureCategory.OperationDeadline)
            expect(result.failure.causeCategory).toBeUndefined()
            expect(result.failure.cause).toBeUndefined()
          }
        }
        expect(fixture.writes()).toBe(1)
        expect(fixture.waits()).toEqual(mode === 'set-timeout' ? [] : [['1', '250']])
        await fixture.closed()
        expect(fixture.closes()).toBe(2)
      } finally {
        await fixture.stop()
      }
    },
  )
  test('the next operation reconnects after an aborted command without a legacy client', async () => {
    const fixture = await transportFixture('hold')
    try {
      const result = await operation((cache) =>
        Effect.gen(function* () {
          expect(Result.isFailure(yield* cache.get('bayn:first').pipe(Effect.result))).toBe(true)
          fixture.resumeReads()
          return yield* cache.get('bayn:second')
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      expect(Option.isNone(result)).toBe(true)
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test('concurrent operations reconnect together after an aborted command', async () => {
    const fixture = await transportFixture('hold')
    try {
      const values = await operation((cache) =>
        Effect.gen(function* () {
          expect(Result.isFailure(yield* cache.get('bayn:first').pipe(Effect.result))).toBe(true)
          fixture.resumeReads()
          return yield* Effect.all([cache.get('bayn:second'), cache.get('bayn:third')], { concurrency: 2 })
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      expect(values.every(Option.isNone)).toBe(true)
      await fixture.closed()
      expect(fixture.closes()).toBe(2)
    } finally {
      await fixture.stop()
    }
  })
  test('interrupting a queued command leaves the active connection alone', async () => {
    const fixture = await transportFixture('hold')
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          const active = yield* cache
            .get('bayn:active')
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => fixture.received)
          const queued = yield* cache.get('bayn:queued').pipe(Effect.forkChild({ startImmediately: true }))
          yield* Fiber.interrupt(queued)
          yield* Effect.sleep('10 millis')
          expect(fixture.closes()).toBe(0)
          expect(Result.isFailure(yield* Fiber.join(active))).toBe(true)
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      await fixture.closed()
      expect(fixture.closes()).toBe(1)
    } finally {
      await fixture.stop()
    }
  })
  test('a server command error remains unclassified and retains its cause', async () => {
    const result = await runTransport(
      'error',
      operation((cache) => cache.get('bayn:test')),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result) && result.failure instanceof ValkeyCacheError) {
      expect(result.failure.operation).toBe('get')
      expect(result.failure.category).toBe(ValkeyFailureCategory.CommandFailed)
      expect(String(result.failure.cause)).toContain('WRONGTYPE')
    }
  })
  test('a stalled command fails and native scope release closes the socket', async () => {
    const result = await runTransport(
      'hold',
      operation((cache) => cache.get('bayn:test')),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result) && result.failure instanceof ValkeyCacheError) {
      expect(result.failure.category).toBe(ValkeyFailureCategory.NativeTimeout)
      expect(result.failure.cause).toBeInstanceOf(SocketTimeoutError)
    }
  })
  test('an actual socket close has the verified native transport category', async () => {
    const result = await runTransport(
      'disconnect',
      operation((cache) => cache.get('bayn:test')),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result) && result.failure instanceof ValkeyCacheError) {
      expect(result.failure.category).toBe(ValkeyFailureCategory.Transport)
      expect(result.failure.cause).toBeInstanceOf(SocketClosedUnexpectedlyError)
    }
  })
  test('a stalled startup handshake fails and closes the socket', async () => {
    const result = await runTransport(
      'handshake-hold',
      Effect.void.pipe(
        Effect.provideService(ValkeyCache, {
          get: () => Effect.die('startup must fail'),
          getVersioned: () => Effect.die('startup must fail'),
          existsAll: () => Effect.die('startup must fail'),
          put: () => Effect.die('startup must fail'),
          putAll: () => Effect.die('startup must fail'),
          remove: () => Effect.die('startup must fail'),
        }),
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
  })

  test('classification uses native identities and never reads unknown cause details', async () => {
    let detailReads = 0
    const hostile = Object.defineProperties(
      {},
      Object.fromEntries(
        ['name', 'message', 'stack', 'code', 'cause', 'toString'].map((name) => [
          name,
          {
            get: () => {
              detailReads++
              throw new Error('private fixture detail')
            },
          },
        ]),
      ),
    )
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    const hostilePrototype = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          detailReads++
          throw new Error('private prototype detail')
        },
        get: () => {
          detailReads++
          throw new Error('private property detail')
        },
      },
    )
    const cases = [
      [new TimeoutError(), ValkeyFailureCategory.NativeTimeout],
      [new ConnectionTimeoutError(), ValkeyFailureCategory.NativeTimeout],
      [new SocketTimeoutError(100), ValkeyFailureCategory.NativeTimeout],
      [new SocketClosedUnexpectedlyError(), ValkeyFailureCategory.Transport],
      [new Error('Valkey replica did not acknowledge publication'), ValkeyFailureCategory.CommandFailed],
      [
        { name: 'TimeoutError', code: 'ETIMEDOUT', message: 'private fixture detail' },
        ValkeyFailureCategory.CommandFailed,
      ],
      ['private fixture detail', ValkeyFailureCategory.CommandFailed],
      [hostile, ValkeyFailureCategory.CommandFailed],
      [revoked.proxy, ValkeyFailureCategory.CommandFailed],
      [hostilePrototype, ValkeyFailureCategory.CommandFailed],
      [
        Object.setPrototypeOf(new Error('private native detail'), hostilePrototype),
        ValkeyFailureCategory.CommandFailed,
      ],
    ] as const
    for (const [cause, category] of cases) {
      const client = {
        isOpen: true,
        destroy: () => {},
        withAbortSignal: () => ({ get: () => Promise.reject(cause) }),
      } as unknown as NodeRedis.NodeRedis['Service']['client']
      const result = await operation((cache) => cache.get('bayn:private-fixture')).pipe(
        Effect.provide(
          Layer.effect(ValkeyCache, makeValkeyCache).pipe(
            Layer.provide(Layer.succeed(NodeRedis.NodeRedis, { client, use: () => Effect.die('unused') })),
          ),
        ),
        Effect.result,
        Effect.runPromise,
      )
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result) && result.failure instanceof ValkeyCacheError) {
        expect(result.failure.category).toBe(category)
        expect(result.failure.cause).toBe(cause)
      }
    }
    expect(detailReads).toBe(0)
  })
  test('interruption unwinds the native scope and cancels pending work', async () => {
    const fixture = await transportFixture('hold')
    try {
      await Effect.gen(function* () {
        const cache = yield* ValkeyCache
        const fiber = yield* Effect.forkScoped(cache.get('bayn:test'))
        yield* Effect.promise(() => fixture.received)
        yield* Fiber.interrupt(fiber)
      }).pipe(Effect.scoped, Effect.provide(fixture.layer), Effect.runPromise)
      await fixture.closed()
      expect(fixture.closes()).toBe(1)
    } finally {
      await fixture.stop()
    }
  })
})

describe('Valkey command boundary', () => {
  const rejected = async (
    f: (cache: ValkeyCache['Service']) => Effect.Effect<unknown, ValkeyCacheInputError | ValkeyCacheError>,
  ) => {
    const result = await runTransport('miss', operation(f))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(ValkeyCacheInputError)
  }
  test('rejects foreign, empty and multiline keys', async () => {
    for (const key of ['other:private', 'bayn:', 'bayn:\n']) await rejected((cache) => cache.get(key))
    await rejected((cache) => cache.getVersioned('other:private'))
    await rejected((cache) => cache.existsAll([]))
    await rejected((cache) => cache.existsAll(['other:private']))
    await rejected((cache) => cache.existsAll(Array.from({ length: 17 }, (_, index) => `bayn:k${index}`)))
    await rejected((cache) => cache.existsAll(['bayn:a', 'bayn:b'], [Symbol()]))
    await rejected((cache) => cache.remove('other:private'))
  })
  test('requires finite positive bounded expiry', async () => {
    const accepted = await runTransport(
      'write',
      operation((cache) => cache.put({ key: 'bayn:test', value: 'bounded-24h', ttlMs: maximumValkeyTtlMs })),
    )
    expect(Result.isSuccess(accepted)).toBe(true)
    for (const ttlMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, maximumValkeyTtlMs + 1])
      await rejected((cache) => cache.put({ key: 'bayn:test', value: 'private-value', ttlMs }))
  })
  test('bounds actual broker-sized payloads without raising memory without limit', async () => {
    const accepted = await runTransport(
      'write',
      operation((cache) => cache.put({ key: 'bayn:test', value: 'x'.repeat(4_334_349), ttlMs: 1000 })),
    )
    expect(Result.isSuccess(accepted)).toBe(true)
    await rejected((cache) =>
      cache.put({ key: 'bayn:test', value: 'x'.repeat(maximumValkeyValueLength + 1), ttlMs: 1000 }),
    )
  })
  test('validates every bounded batch member before issuing any write', async () => {
    const fixture = await transportFixture('write')
    const valid = { key: 'bayn:valid', value: 'value', ttlMs: 1000 }
    try {
      await operation((cache) =>
        Effect.gen(function* () {
          for (const writes of [
            [],
            [valid, valid, valid, valid],
            [valid, { ...valid, key: 'foreign:key' }],
            [valid, { ...valid, ttlMs: 0 }],
            [valid, { ...valid, value: 'x'.repeat(maximumValkeyValueLength + 1) }],
          ]) {
            const result = yield* cache.putAll(writes).pipe(Effect.result)
            expect(Result.isFailure(result)).toBe(true)
            if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(ValkeyCacheInputError)
          }
        }),
      ).pipe(Effect.provide(fixture.layer), Effect.runPromise)
      expect(fixture.writes()).toBe(0)
      expect(fixture.waits()).toHaveLength(0)
      await fixture.closed()
      expect(fixture.closes()).toBe(1)
    } finally {
      await fixture.stop()
    }
  })
})

describe('Valkey replica routing, concurrency counter, and healthy-timeout preservation', () => {
  test('routes read-only get and getAll to replica, falls back to primary on miss or error, and preserves read-your-writes', async () => {
    const primary = await transportFixture('write')
    const replica = await transportFixture('write')
    primary.setValue('bayn:shared', 'from-primary')
    replica.setValue('bayn:shared', 'from-replica')
    primary.setValue('bayn:primary-only', 'only-on-primary')
    primary.setValue('bayn:batch-a', 'primary-a')
    primary.setValue('bayn:batch-b', 'primary-b')
    replica.setValue('bayn:batch-a', 'replica-a')
    try {
      const layer = Layer.effect(ValkeyCache, makeValkeyCache).pipe(
        Layer.provide(Layer.merge(primary.redisLayer, replica.replicaLayer)),
      )
      const metrics = await operation((cache) =>
        Effect.gen(function* () {
          // 1) Read-only get hits replica directly without touching primary.
          expect(Option.getOrNull(yield* cache.get('bayn:shared'))).toBe('from-replica')
          expect(replica.getCommands).toEqual(['bayn:shared'])
          expect(primary.getCommands).toEqual([])

          // 2) Replica miss falls back cleanly to primary.
          expect(Option.getOrNull(yield* cache.get('bayn:primary-only'))).toBe('only-on-primary')
          expect(replica.getCommands).toEqual(['bayn:shared', 'bayn:primary-only'])
          expect(primary.getCommands).toEqual(['bayn:primary-only'])

          // 3) Replica error falls back cleanly to primary without failing the caller or incrementing primary failures.
          replica.failNextRead('-ERR replica restarting\r\n')
          expect(Option.getOrNull(yield* cache.get('bayn:shared'))).toBe('from-primary')
          expect(primary.getCommands).toEqual(['bayn:primary-only', 'bayn:shared'])

          // 4) getAll fetches hits from replica and only missed keys from primary.
          const getAll = cache.getAll
          if (getAll === undefined) throw new Error('expected getAll on ValkeyCache')
          const batch = yield* getAll(['bayn:batch-a', 'bayn:batch-b'])
          expect(batch.map(Option.getOrNull)).toEqual(['replica-a', 'primary-b'])
          expect(replica.mgetCommands).toEqual([['bayn:batch-a', 'bayn:batch-b']])
          expect(primary.mgetCommands).toEqual([['bayn:batch-b']])

          // 5) Read-your-writes: local put/remove fence the key to primary so stale replica bytes are never served.
          replica.setValue('bayn:ryow', 'stale-replica-value')
          yield* cache.put({ key: 'bayn:ryow', value: 'fresh-primary-value', ttlMs: 60_000 })
          expect(Option.getOrNull(yield* cache.get('bayn:ryow'))).toBe('fresh-primary-value')
          expect(replica.getCommands).not.toContain('bayn:ryow')

          const batchWithRyow = yield* getAll(['bayn:batch-a', 'bayn:ryow'])
          expect(batchWithRyow.map(Option.getOrNull)).toEqual(['primary-a', 'fresh-primary-value'])

          yield* cache.remove('bayn:ryow')
          expect(Option.isNone(yield* cache.get('bayn:ryow'))).toBe(true)
          expect(replica.getCommands).not.toContain('bayn:ryow')

          return yield* PrometheusMetrics.format()
        }),
      ).pipe(Effect.provide(layer), Effect.provideService(Metric.MetricRegistry, new Map()), Effect.runPromise)
      expect(metrics).toMatch(/bayn_valkey_replica_fallbacks_total\{(?=[^\n]*reason="miss")[^\n]*\} 2/)
      expect(metrics).toMatch(/bayn_valkey_replica_fallbacks_total\{(?=[^\n]*reason="error")[^\n]*\} 1/)
      expect(metrics).not.toContain('bayn_valkey_failures_total')
      await Promise.all([primary.closed(), replica.closed()])
    } finally {
      await Promise.all([primary.stop(), replica.stop()])
    }
  })

  test('valkeyReplicaClientOptions resolves None when unset or matching primary and Some when configured', async () => {
    const readOptions = (env: Record<string, unknown>) =>
      valkeyReplicaClientOptions.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
        Effect.provide(FileSystem.layerNoop({ readFileString: () => Effect.succeed('tls-material') })),
        Effect.runPromise,
      )

    const base = {
      VALKEY_HOST: 'valkey-primary.bayn.svc.cluster.local',
      VALKEY_PORT: 6379,
      VALKEY_PASSWORD: 'secret',
      VALKEY_TLS_SERVER_NAME: 'valkey.bayn.svc.cluster.local',
    }
    expect(Option.isNone(await readOptions(base))).toBe(true)
    expect(Option.isNone(await readOptions({ ...base, VALKEY_REPLICA_HOST: base.VALKEY_HOST }))).toBe(true)

    const configured = await readOptions({
      ...base,
      VALKEY_REPLICA_HOST: 'valkey-replica.bayn.svc.cluster.local',
      VALKEY_REPLICA_PORT: 6380,
      VALKEY_REPLICA_TLS_SERVER_NAME: 'valkey-ro.bayn.svc.cluster.local',
    })
    expect(Option.isSome(configured)).toBe(true)
    if (Option.isSome(configured)) {
      expect(configured.value.emitInvalidate).toBe(false)
      expect(configured.value.socket.host).toBe('valkey-replica.bayn.svc.cluster.local')
      expect(configured.value.socket.port).toBe(6380)
      expect(configured.value.socket.servername).toBe('valkey-ro.bayn.svc.cluster.local')
    }
  })

  test('tracks concurrent putAll in-flight SETs with a counter so partial completion cannot hide stuck writes on interrupt', async () => {
    const allThreeStarted = Promise.withResolvers<void>()
    const firstCompleted = Promise.withResolvers<void>()
    let started = 0
    let destroys = 0
    let open = true
    const client = {
      get isOpen() {
        return open
      },
      get isReady() {
        return open
      },
      connect: async () => {
        open = true
      },
      destroy: () => {
        open = false
        destroys += 1
      },
      withAbortSignal: () => ({
        set: async (key: string) => {
          started += 1
          if (started === 3) allThreeStarted.resolve()
          if (key === 'bayn:k1') {
            await allThreeStarted.promise
            queueMicrotask(() => firstCompleted.resolve())
            return 'OK'
          }
          return await new Promise<never>(() => {})
        },
        wait: async () => 1,
      }),
    } as unknown as NodeRedis.NodeRedis['Service']['client']

    await operation((cache) =>
      Effect.gen(function* () {
        const fiber = yield* cache
          .putAll([
            { key: 'bayn:k1', value: 'v1', ttlMs: 60_000 },
            { key: 'bayn:k2', value: 'v2', ttlMs: 60_000 },
            { key: 'bayn:k3', value: 'v3', ttlMs: 60_000 },
          ])
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => firstCompleted.promise)
        // k1 settled, but k2 and k3 remain on the wire; interrupting MUST still destroy the stuck socket.
        yield* Fiber.interrupt(fiber)
        expect(destroys).toBe(1)
      }),
    ).pipe(
      Effect.provide(
        Layer.effect(ValkeyCache, makeValkeyCache).pipe(
          Layer.provide(Layer.succeed(NodeRedis.NodeRedis, { client, use: () => Effect.die('unused') })),
        ),
      ),
      Effect.runPromise,
    )
  })

  test('preserves the shared socket and RESP3 tracking table on a healthy single-command TimeoutError', async () => {
    let open = true
    let destroys = 0
    let getCalls = 0
    let existsCalls = 0
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const client = {
      options: { emitInvalidate: true },
      get isOpen() {
        return open
      },
      get isReady() {
        return open
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
        return this
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(listener)
        return this
      },
      connect: async () => {
        open = true
      },
      destroy: () => {
        open = false
        destroys += 1
      },
      withAbortSignal: () => ({
        get: async (key: string) => {
          getCalls += 1
          if (key === 'bayn:slow-command') throw new TimeoutError()
          return 'tracked-value'
        },
        exists: async () => {
          existsCalls += 1
          return 1
        },
      }),
    } as unknown as NodeRedis.NodeRedis['Service']['client']

    await operation((cache) =>
      Effect.gen(function* () {
        const loaded = yield* cache.getVersioned('bayn:tracked')
        if (loaded._tag !== 'Value') throw new Error('expected initial tracked value')
        expect(getCalls).toBe(1)

        // Single-command queue TimeoutError while socket is open & ready must NOT destroy the socket or tracking table.
        const timedOut = yield* cache.get('bayn:slow-command').pipe(Effect.flip)
        expect(timedOut).toBeInstanceOf(ValkeyCacheError)
        if (timedOut instanceof ValkeyCacheError) {
          expect(timedOut.category).toBe(ValkeyFailureCategory.NativeTimeout)
        }
        expect(destroys).toBe(0)
        expect(open).toBe(true)

        // RESP3 tracking version survives intact: next getVersioned verifies via EXISTS without reloading GET.
        expect(yield* cache.getVersioned('bayn:tracked', loaded.version)).toEqual({ _tag: 'Unchanged' })
        expect(existsCalls).toBe(1)
        expect(getCalls).toBe(2)
      }),
    ).pipe(
      Effect.provide(
        Layer.effect(ValkeyCache, makeValkeyCache).pipe(
          Layer.provide(Layer.succeed(NodeRedis.NodeRedis, { client, use: () => Effect.die('unused') })),
        ),
      ),
      Effect.runPromise,
    )
    // Scope teardown destroys once at exit.
    expect(destroys).toBe(1)
  })
})
