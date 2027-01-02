import { isNativeError } from 'node:util/types'
import { NodeRedis, NodeServices } from '@effect/platform-node'
import {
  Clock,
  Config,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Metric,
  Option,
  Redacted,
  Schema,
  Semaphore,
} from 'effect'
import { ConnectionTimeoutError, SocketClosedUnexpectedlyError, SocketTimeoutError, TimeoutError } from 'redis'
import { withObservedStage } from './telemetry'
import { withValkeyStartupRetry } from './valkey-startup'

const reads = Metric.counter('bayn_valkey_reads_total', { incremental: true })
const failures = Metric.counter('bayn_valkey_failures_total', { incremental: true })
const lastFailure = Metric.gauge('bayn_valkey_last_failure_timestamp_seconds')
const replicaWaits = Metric.counter('bayn_valkey_unacknowledged_waits_total', { incremental: true })
type CacheOperation = 'get' | 'exists' | 'put' | 'remove'

type VersionedRead =
  | { readonly _tag: 'Missing' }
  | { readonly _tag: 'Unchanged' }
  | { readonly _tag: 'Value'; readonly value: string; readonly version: symbol }

export enum ValkeyFailureCategory {
  ReplicaAcknowledgement = 'replica_acknowledgement',
  OperationDeadline = 'operation_deadline',
  NativeTimeout = 'native_timeout',
  Transport = 'transport',
  CommandFailed = 'command_failed',
}

class ReplicaAcknowledgementError extends Error {}

const commandFailureCategory = (cause: unknown): ValkeyFailureCategory => {
  // Native identity avoids reading messages, accessors or hostile prototype chains.
  if (!isNativeError(cause)) return ValkeyFailureCategory.CommandFailed
  const prototype = Object.getPrototypeOf(cause)
  if (prototype === ReplicaAcknowledgementError.prototype) return ValkeyFailureCategory.ReplicaAcknowledgement
  if (
    prototype === TimeoutError.prototype ||
    prototype === ConnectionTimeoutError.prototype ||
    prototype === SocketTimeoutError.prototype
  )
    return ValkeyFailureCategory.NativeTimeout
  if (prototype === SocketClosedUnexpectedlyError.prototype) return ValkeyFailureCategory.Transport
  return ValkeyFailureCategory.CommandFailed
}

export class ValkeyCacheError extends Data.TaggedError('ValkeyCacheError')<{
  readonly operation: string
  readonly category?: ValkeyFailureCategory
  readonly causeCategory?: ValkeyFailureCategory
  readonly message: string
  readonly cause?: unknown
}> {}

export class ValkeyCacheInputError extends Data.TaggedError('ValkeyCacheInputError')<{
  readonly operation: string
  readonly message: string
}> {}

export const maximumValkeyValueLength = 8 * 1024 * 1024
export const ValkeyKey = Schema.String.check(Schema.isPattern(/^bayn:.{1,250}$/))
export const ValkeyWrite = Schema.Struct({
  key: ValkeyKey,
  value: Schema.String.check(Schema.isMaxLength(maximumValkeyValueLength)),
  ttlMs: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(300_000)),
})
const ValkeyWriteBatch = Schema.NonEmptyArray(ValkeyWrite).check(Schema.isMaxLength(3))
const ValkeyExistsBatch = Schema.NonEmptyArray(ValkeyKey).check(Schema.isMaxLength(16))

export class ValkeyCache extends Context.Service<
  ValkeyCache,
  {
    readonly get: (key: string) => Effect.Effect<Option.Option<string>, ValkeyCacheError | ValkeyCacheInputError>
    readonly getVersioned: (
      key: string,
      version?: symbol,
    ) => Effect.Effect<VersionedRead, ValkeyCacheError | ValkeyCacheInputError>
    readonly existsAll: (
      keys: readonly string[],
      expectedVersions?: readonly (symbol | undefined)[],
    ) => Effect.Effect<boolean, ValkeyCacheError | ValkeyCacheInputError>
    readonly put: (input: typeof ValkeyWrite.Type) => Effect.Effect<void, ValkeyCacheError | ValkeyCacheInputError>
    readonly putAll: (
      input: readonly (typeof ValkeyWrite.Type)[],
    ) => Effect.Effect<void, ValkeyCacheError | ValkeyCacheInputError>
    readonly remove: (key: string) => Effect.Effect<void, ValkeyCacheError | ValkeyCacheInputError>
  }
>()('bayn/ValkeyCache') {}

export const valkeyConfig = Config.all({
  host: Config.NonEmptyString('VALKEY_HOST'),
  port: Config.Port('VALKEY_PORT').pipe(Config.withDefault(6379)),
  username: Config.NonEmptyString('VALKEY_USERNAME').pipe(Config.withDefault('default')),
  password: Config.Redacted('VALKEY_PASSWORD'),
  serverName: Config.NonEmptyString('VALKEY_TLS_SERVER_NAME'),
  tlsDirectory: Config.NonEmptyString('BAYN_VALKEY_TLS_DIRECTORY').pipe(
    Config.withDefault('/var/run/secrets/bayn/valkey'),
  ),
})

type ValkeyClientOptions = NonNullable<Parameters<typeof NodeRedis.layer>[0]>

export const makeValkeyCache = Effect.gen(function* () {
  const { client: readClient } = yield* NodeRedis.NodeRedis
  const tracking = readClient.options?.emitInvalidate === true
  const versions = new Map<string, symbol>()
  const clearVersions = () => versions.clear()
  const invalidateVersion = (key: string | Buffer | null) => {
    if (key === null) clearVersions()
    else versions.delete(key.toString())
  }
  const touchVersion = (key: string, version: symbol) => {
    if (versions.get(key) !== version) return
    versions.delete(key)
    versions.set(key, version)
  }
  if (tracking) {
    readClient
      .on('invalidate', invalidateVersion)
      .on('connect', clearVersions)
      .on('end', clearVersions)
      .on('error', clearVersions)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        readClient
          .off('invalidate', invalidateVersion)
          .off('connect', clearVersions)
          .off('end', clearVersions)
          .off('error', clearVersions)
      }),
    )
  }

  const makeLane = (getClient: () => NodeRedis.NodeRedis['Service']['client'], destroyClient: () => void) =>
    Effect.gen(function* () {
      const commands = yield* Semaphore.make(1)
      const destroy = Effect.sync(destroyClient)
      // Native close waits for replies; cache scope exit and cancellation must abort stalled sockets.
      yield* Effect.addFinalizer(() => destroy)
      let wireInFlight = false
      const invoke = <A>(operation: CacheOperation, run: (signal: AbortSignal) => Promise<A>) =>
        Effect.tryPromise({
          try: (signal) => {
            wireInFlight = true
            return run(signal).finally(() => {
              wireInFlight = false
            })
          },
          catch: (cause) =>
            new ValkeyCacheError({
              operation,
              category: commandFailureCategory(cause),
              message: 'Valkey command failed',
              cause,
            }),
        })
      const command = <A>(
        operation: CacheOperation,
        run: Effect.Effect<A, ValkeyCacheError>,
        deadlineCause?: () => Error | undefined,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            // Register release before observing acquisition; diagnostics cannot strand a permit.
            yield* Effect.acquireRelease(commands.take(1), () => commands.release(1), { interruptible: true }).pipe(
              withObservedStage('bayn.valkey.queue', { dependency: 'valkey', operation, diagnosticOnly: true }),
            )
            return yield* invoke(operation, async () => {
              const client = getClient()
              if (!client.isOpen) await client.connect()
            }).pipe(
              withObservedStage('bayn.valkey.connect', { dependency: 'valkey', operation, diagnosticOnly: true }),
              Effect.andThen(run),
              Effect.onInterrupt(() =>
                Effect.suspend(() => (wireInFlight || deadlineCause?.() === undefined ? destroy : Effect.void)),
              ),
              Effect.tapError(() => destroy),
            )
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: '1 second',
            orElse: () => {
              const cause = deadlineCause?.()
              return Effect.fail(
                new ValkeyCacheError({
                  operation,
                  category: ValkeyFailureCategory.OperationDeadline,
                  ...(cause === undefined ? {} : { causeCategory: commandFailureCategory(cause) }),
                  message: 'Valkey command exceeded its deadline',
                  cause,
                }),
              )
            },
          }),
          Effect.tapError((error) => {
            const attributes = {
              namespace: 'bayn',
              operation: error.operation,
              category: error.category ?? ValkeyFailureCategory.CommandFailed,
              cause_category: error.causeCategory ?? error.category ?? ValkeyFailureCategory.CommandFailed,
            }
            return Effect.gen(function* () {
              yield* Metric.update(failures.pipe(Metric.withAttributes(attributes)), 1)
              // The first exported counter sample can already be one; retain its event time without needing a prior zero.
              const now = yield* Clock.currentTimeMillis
              yield* Metric.update(lastFailure.pipe(Metric.withAttributes(attributes)), now / 1000)
            })
          }),
          withObservedStage(`bayn.valkey.${operation}`, { dependency: 'valkey', slowAfterMs: 250 }),
        )
      return { invoke, command }
    })

  const readLane = yield* makeLane(
    () => readClient,
    () => {
      clearVersions()
      if (readClient.isOpen) readClient.destroy()
    },
  )

  const hasDedicatedWriteClient = typeof readClient.duplicate === 'function'
  let writeClient: NodeRedis.NodeRedis['Service']['client'] | undefined
  let closingWrite = false
  const runSync = Effect.runSyncWith(yield* Effect.context())
  const getWriteClient = (): NodeRedis.NodeRedis['Service']['client'] => {
    if (!hasDedicatedWriteClient) return readClient
    if (writeClient === undefined) {
      const duplicated = readClient.duplicate({ emitInvalidate: false })
      duplicated.on('error', (cause) => {
        if (closingWrite) return
        try {
          runSync(Effect.logWarning('NodeRedis write client error', cause))
        } catch {
          // Never throw from an EventEmitter error listener.
        }
      })
      writeClient = duplicated
    }
    return writeClient
  }

  const writeLane = hasDedicatedWriteClient
    ? yield* makeLane(getWriteClient, () => {
        if (writeClient !== undefined && writeClient.isOpen) writeClient.destroy()
      })
    : readLane

  if (hasDedicatedWriteClient) {
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closingWrite = true
        if (writeClient !== undefined && writeClient.isOpen) writeClient.destroy()
      }),
    )
  }

  const key = (operation: string, input: string) =>
    Schema.decodeUnknownEffect(ValkeyKey)(input).pipe(
      Effect.mapError(() => new ValkeyCacheInputError({ operation, message: 'Cache keys must use the bayn: prefix' })),
    )

  const get = (key: string) => readLane.invoke('get', (signal) => readClient.withAbortSignal(signal).get(key))
  const recordRead = (hit: boolean) =>
    Metric.update(reads.pipe(Metric.withAttributes({ namespace: 'bayn', outcome: hit ? 'hit' : 'miss' })), 1)

  const loadVersioned = (key: string) =>
    Effect.gen(function* () {
      // Readers sharing this connection can reuse the same token until an invalidation or reconnect.
      const version = versions.get(key) ?? Symbol()
      // Bound the local tracking table. Dropping a token only forces another verified GET.
      versions.delete(key)
      if (versions.size >= 16) {
        const oldest = versions.keys().next().value
        if (oldest !== undefined) versions.delete(oldest)
      }
      versions.set(key, version)
      const value = yield* get(key)
      if (value !== null) return { _tag: 'Value', value, version } as const
      versions.delete(key)
      return { _tag: 'Missing' } as const
    })

  const getVersioned: ValkeyCache['Service']['getVersioned'] = (input, version) =>
    key('get', input).pipe(
      Effect.flatMap((key) =>
        Effect.suspend(() => {
          if (!tracking)
            return Effect.fail(
              new ValkeyCacheError({ operation: 'get', message: 'Versioned reads require Valkey tracking' }),
            )
          if (version === undefined) return readLane.command('get', loadVersioned(key))
          return readLane.command(
            'exists',
            Effect.gen(function* () {
              if (versions.get(key) === version) {
                const exists = yield* readLane.invoke('exists', (signal) =>
                  readClient.withAbortSignal(signal).exists(key),
                )
                if (exists === 0) {
                  versions.delete(key)
                  return { _tag: 'Missing' } as const
                }
                // EXISTS alone would accept overwritten bytes. RESP3 invalidations for prior
                // writes arrive on this same socket; a reconnect also revokes every version.
                if (exists === 1 && versions.get(key) === version) {
                  touchVersion(key, version)
                  return { _tag: 'Unchanged' } as const
                }
              }
              // Reverification still owns the same connection and one-second command budget.
              return yield* loadVersioned(key).pipe(
                withObservedStage('bayn.valkey.get', { dependency: 'valkey', slowAfterMs: 250 }),
              )
            }),
          )
        }),
      ),
      Effect.tap((result) => recordRead(result._tag !== 'Missing')),
    )

  const existsAll: ValkeyCache['Service']['existsAll'] = (input, expectedVersions) =>
    Effect.gen(function* () {
      const keys = yield* Schema.decodeUnknownEffect(ValkeyExistsBatch)(input).pipe(
        Effect.mapError(
          () =>
            new ValkeyCacheInputError({
              operation: 'exists',
              message: 'Cache existence checks require one to sixteen bayn: keys',
            }),
        ),
      )
      if (expectedVersions !== undefined && expectedVersions.length !== keys.length) {
        return yield* new ValkeyCacheInputError({
          operation: 'exists',
          message: 'Cache versioned existence checks require one version per key',
        })
      }
      if (expectedVersions !== undefined && !tracking) {
        return yield* new ValkeyCacheError({ operation: 'exists', message: 'Versioned reads require Valkey tracking' })
      }
      const uniqueKeys = Array.from(new Set(keys))
      const allVersionsMatch = () => {
        if (expectedVersions === undefined) return true
        for (let index = 0; index < keys.length; index++) {
          const expected = expectedVersions[index]
          if (expected === undefined || versions.get(keys[index]!) !== expected) return false
        }
        return true
      }
      if (!allVersionsMatch()) return false
      const matched = yield* readLane.command(
        'exists',
        Effect.gen(function* () {
          if (!allVersionsMatch()) return false
          const existingCount = yield* readLane.invoke('exists', (signal) =>
            readClient.withAbortSignal(signal).exists(uniqueKeys),
          )
          if (existingCount === 0) {
            for (let index = 0; index < uniqueKeys.length; index++) versions.delete(uniqueKeys[index]!)
            return false
          }
          // Multi-key EXISTS proves every distinct key exists in one RTT; rechecking
          // RESP3 versions ensures no tracked key was overwritten before the reply.
          if (existingCount !== uniqueKeys.length || !allVersionsMatch()) return false
          if (expectedVersions !== undefined) {
            for (let index = 0; index < keys.length; index++) {
              const expected = expectedVersions[index]
              if (expected !== undefined) touchVersion(keys[index]!, expected)
            }
          }
          return true
        }),
      )
      if (expectedVersions === undefined || matched) yield* recordRead(matched)
      return matched
    })

  const putAll = (input: readonly (typeof ValkeyWrite.Type)[]) =>
    Schema.decodeUnknownEffect(ValkeyWriteBatch)(input).pipe(
      Effect.mapError(
        () =>
          new ValkeyCacheInputError({
            operation: 'put',
            message: 'Cache writes require one to three bayn: keys, bounded values and TTLs of 1–300000 ms',
          }),
      ),
      Effect.flatMap((writes) => {
        let acknowledgementFailure: Error | undefined
        return writeLane.command(
          'put',
          // Dedicated write connection owns the batch writes and the WAIT barrier acknowledging
          // its latest write offset so concurrent reads never stall behind replica acks.
          // A failed or interrupted SET is never replayed, even when its outcome is uncertain.
          Effect.forEach(
            writes,
            ({ key, value, ttlMs }) =>
              Effect.sync(() => versions.delete(key)).pipe(
                Effect.andThen(
                  writeLane.invoke('put', (signal) =>
                    getWriteClient().withAbortSignal(signal).set(key, value, { PX: ttlMs }),
                  ),
                ),
                Effect.ensuring(Effect.sync(() => versions.delete(key))),
              ),
            { concurrency: 3, discard: true },
          ).pipe(
            withObservedStage('bayn.valkey.set', { dependency: 'valkey', slowAfterMs: 250 }),
            Effect.andThen(
              Effect.gen(function* () {
                while (
                  (yield* writeLane.invoke('put', (signal) => getWriteClient().withAbortSignal(signal).wait(1, 250))) <
                  1
                ) {
                  acknowledgementFailure ??= new ReplicaAcknowledgementError(
                    'Valkey replica did not acknowledge publication',
                  )
                  yield* Metric.update(replicaWaits.pipe(Metric.withAttributes({ namespace: 'bayn' })), 1)
                }
              }).pipe(withObservedStage('bayn.valkey.replica-ack', { dependency: 'valkey', slowAfterMs: 250 })),
            ),
          ),
          () => acknowledgementFailure,
        )
      }),
      Effect.asVoid,
    )

  return ValkeyCache.of({
    get: (input) =>
      key('get', input).pipe(
        Effect.flatMap((key) => readLane.command('get', get(key))),
        Effect.map(Option.fromNullishOr),
        Effect.tap((value) => recordRead(Option.isSome(value))),
      ),
    getVersioned,
    existsAll,
    put: (input) => putAll([input]),
    putAll,
    remove: (input) =>
      key('remove', input).pipe(
        Effect.flatMap((key) =>
          writeLane.command(
            'remove',
            Effect.sync(() => versions.delete(key)).pipe(
              Effect.andThen(writeLane.invoke('remove', (signal) => getWriteClient().withAbortSignal(signal).del(key))),
              Effect.ensuring(Effect.sync(() => versions.delete(key))),
            ),
          ),
        ),
        Effect.asVoid,
      ),
  })
})

export const valkeyClientOptions = Effect.gen(function* () {
  const config = yield* valkeyConfig.pipe(
    Effect.mapError(
      (cause) =>
        new ValkeyCacheError({ operation: 'configure', message: 'Valkey configuration is unavailable', cause }),
    ),
  )
  const files = yield* FileSystem.FileSystem
  const readTls = (name: string) =>
    files
      .readFileString(`${config.tlsDirectory}/${name}`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ValkeyCacheError({ operation: 'configure', message: 'Cannot read Valkey TLS material', cause }),
        ),
      )
  const { ca, cert, key } = yield* Effect.all({
    ca: readTls('ca.crt'),
    cert: readTls('tls.crt'),
    key: readTls('tls.key'),
  })
  return {
    RESP: 3,
    emitInvalidate: true,
    username: config.username,
    password: Redacted.value(config.password),
    disableOfflineQueue: true,
    commandOptions: { timeout: 500 },
    socket: {
      host: config.host,
      port: config.port,
      tls: true,
      servername: config.serverName,
      ca,
      cert,
      key,
      connectTimeout: 1000,
      reconnectStrategy: false,
    },
  } satisfies ValkeyClientOptions
})

export const ValkeyRedisLive = Layer.unwrap(
  Effect.map(valkeyClientOptions, (options) =>
    withValkeyStartupRetry((signal) => {
      const socket = { ...options.socket, signal }
      return NodeRedis.layer({ ...options, socket })
    }),
  ),
).pipe(
  Layer.provide(NodeServices.layer),
  Layer.catch((cause) =>
    Layer.effect(
      NodeRedis.NodeRedis,
      Effect.fail(
        cause instanceof ValkeyCacheError
          ? cause
          : new ValkeyCacheError({ operation: 'connect', message: 'Cannot acquire required Valkey connection', cause }),
      ),
    ),
  ),
)

export const ValkeyCacheLive = Layer.effect(ValkeyCache, makeValkeyCache).pipe(Layer.provide(ValkeyRedisLive))
