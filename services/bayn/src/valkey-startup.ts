import { isNativeError } from 'node:util/types'
import { Effect, Exit, Fiber, Layer, Logger, Result, Scope } from 'effect'
import { RedisError } from 'effect/persistence/Redis'
import { ConnectionTimeoutError } from 'redis'

const startupEndpointAttempts = 60
const startupHandshakeAttempts = 6
const startupLogFields = { dependency: 'valkey', operation: 'connect' }

const startupRetryCode = ({ cause }: RedisError) => {
  if (!isNativeError(cause)) return undefined
  if (Object.getPrototypeOf(cause) === ConnectionTimeoutError.prototype) return 'CONNECTION_TIMEOUT'
  if (Object.getOwnPropertyDescriptor(cause, 'code')?.value === 'ECONNREFUSED') return 'ECONNREFUSED'
  return undefined
}

export const withValkeyStartupRetry = <A, R>(makeLayer: (signal: AbortSignal) => Layer.Layer<A, RedisError, R>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const parent = yield* Effect.scope
      const loggers = yield* Logger.CurrentLoggers
      const acquire = Effect.gen(function* () {
        const controller = new AbortController()
        const scope = yield* Scope.fork(parent)
        // NodeRedis captures the logger for the lifetime of the client. Only acquisition
        // errors are reported below instead of logging the same raw socket failure twice.
        let ready = false
        const clientLogger = Logger.make((event) => {
          if (!ready && Array.isArray(event.message) && event.message[0] === 'NodeRedis client error') return
          for (const logger of loggers) logger.log(event)
        })
        const context = yield* Effect.acquireUseRelease(
          // Own the build in the attempt scope so cancellation can abort the socket before joining finalizers.
          Layer.buildWithScope(Layer.fresh(makeLayer(controller.signal)), scope).pipe(
            Effect.provideService(Logger.CurrentLoggers, new Set([clientLogger])),
            Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
          ),
          (build) =>
            Fiber.join(build).pipe(
              // Bound the complete TCP/TLS/RESP acquisition without timing out healthy idle sockets.
              Effect.timeoutOrElse({
                duration: '2 seconds',
                orElse: () => Effect.fail(new RedisError({ cause: new ConnectionTimeoutError() })),
              }),
            ),
          (build, exit) =>
            Exit.isFailure(exit)
              ? Effect.sync(() => controller.abort()).pipe(
                  // Native abort must flush the handshake before NodeRedis's graceful finalizer runs.
                  Effect.andThen(Fiber.await(build)),
                  Effect.andThen(Scope.close(scope, exit)),
                )
              : Effect.void,
        )
        ready = true
        return context
      })
      let handshakeTimeouts = 0
      for (let attempt = 1; ; attempt++) {
        const result = yield* Effect.result(acquire)
        if (Result.isSuccess(result)) {
          if (attempt > 1)
            yield* Effect.logInfo('Valkey startup connection recovered').pipe(
              Effect.annotateLogs({ ...startupLogFields, attempt }),
            )
          return result.success
        }
        const code = startupRetryCode(result.failure)
        if (code === 'CONNECTION_TIMEOUT') handshakeTimeouts++
        if (code === undefined || attempt >= startupEndpointAttempts || handshakeTimeouts >= startupHandshakeAttempts) {
          yield* Effect.logWarning('Valkey startup connection failed').pipe(
            Effect.annotateLogs({ ...startupLogFields, code: code ?? 'NON_RETRYABLE', attempt }),
          )
          return yield* result.failure
        }
        const retryInMs = code === 'ECONNREFUSED' ? Math.min(100 * 2 ** (attempt - 1), 1_000) : 1_000
        if (attempt === 1)
          yield* Effect.logInfo('Retrying Valkey startup connection').pipe(
            Effect.annotateLogs({ ...startupLogFields, code, attempt, retryInMs }),
          )
        yield* Effect.sleep(retryInMs)
      }
    }),
  )
