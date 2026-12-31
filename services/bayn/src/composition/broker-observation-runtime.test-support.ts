import { brokerObservationPostgresFixture } from './broker-observation-postgres.test-support'
import { ValkeyCache } from '../valkey-cache'
import { valkeyFixture } from '../testing/valkey-fixture'
import { mock } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Exit, Layer, Logger, References, Tracer } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import type { ApplicationPlan } from '../app'
import * as actualHttp from '../broker/alpaca/http'
import * as actualSession from '../broker/alpaca/session'
import * as actualPostgres from '../db/postgres-client'
import * as actualRestateTelemetry from '../restate/restate-telemetry'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'

const modes = process.argv[2] === '--batch' ? process.argv.slice(3) : [process.argv[2] ?? 'timeout']
let state = {
  mode: 'timeout',
  attempts: 0,
  settlements: 0,
  mutationInvalidations: 0,
  interruptedCaptures: [] as {
    readonly accountId: unknown
    readonly sourceRevision: unknown
    readonly captureId: unknown
  }[],
  spans: [] as Tracer.NativeSpan[],
  logs: [] as { message: string; annotations: Readonly<Record<string, unknown>> }[],
  persistenceTelemetry: undefined as { loggerInherited: boolean; tracerInherited: boolean } | undefined,
  brokerTelemetry: undefined as { loggerInherited: boolean; tracerInherited: boolean } | undefined,
  acquisitionStarted: Promise.withResolvers<void>(),
  releaseAcquisition: Promise.withResolvers<void>(),
  acquisitionFinished: Promise.withResolvers<void>(),
}
const tracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    state.spans.push(span)
    return span
  },
})
const logger = Logger.make(({ message, fiber }) => {
  state.logs.push({
    message: Array.isArray(message) && typeof message[0] === 'string' ? message[0] : '',
    annotations: fiber.getRef(References.CurrentLogAnnotations),
  })
})
const loggers = new Set([logger])
const telemetry = Layer.mergeAll(Layer.succeed(Logger.CurrentLoggers, loggers), Layer.succeed(Tracer.Tracer, tracer))
const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
  Effect.suspend<readonly unknown[], Error, never>(() => {
    const query = strings.join('')
    if (query.includes('RETURNING broker_observations.generation'))
      return Clock.currentTimeMillis.pipe(
        Effect.map((now) => [
          {
            status: 'RESERVED',
            generation: 1,
            startedAt: new Date(now).toISOString(),
            nextPollNotBeforeMs: Number(values.at(-2)),
          },
        ]),
      )
    if (query.includes('WITH failed AS')) {
      state.settlements += 1
      return state.mode === 'timeout'
        ? Effect.fail(new Error('injected completed persistence failure'))
        : Effect.succeed([])
    }
    if (query.includes('unfinished AS'))
      state.interruptedCaptures.push({ accountId: values[0], sourceRevision: values[1], captureId: values[2] })
    else if (query.includes('SET generation = generation + 1, available = false')) state.mutationInvalidations += 1
    return Effect.succeed([])
  })

await mock.module('../restate/restate-telemetry', () => ({
  ...actualRestateTelemetry,
  currentOpenTelemetryParentSpan: () =>
    Tracer.externalSpan({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }),
}))

await mock.module('../db/postgres-client', () => ({
  ...actualPostgres,
  PostgresClientLive: () =>
    Layer.effect(
      PgClient.PgClient,
      Effect.gen(function* () {
        state.persistenceTelemetry = {
          loggerInherited: (yield* Logger.CurrentLoggers) === loggers,
          tracerInherited: (yield* Tracer.Tracer) === tracer,
        }
        return brokerObservationPostgresFixture(sql)
      }),
    ),
}))
await mock.module('../broker/alpaca/http', () => ({
  ...actualHttp,
  alpacaHttpLayer: () =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          state.attempts += 1
          return HttpClientResponse.fromWeb(request, new Response('{}'))
        }),
      ),
    ),
}))
await mock.module('../broker/alpaca/session', () => ({
  ...actualSession,
  layer: () =>
    Layer.effect(
      actualSession.BrokerSession,
      Effect.gen(function* () {
        const s = state
        s.brokerTelemetry = {
          loggerInherited: (yield* Logger.CurrentLoggers) === loggers,
          tracerInherited: (yield* Tracer.Tracer) === tracer,
        }
        const http = yield* HttpClient.HttpClient
        yield* http.get('https://example.invalid/fake')
        if (s.mode === 'invalid-response')
          return yield* new actualSession.BrokerSessionAcquisitionError({
            stage: actualSession.BrokerSessionAcquisitionStage.ReadSurface,
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            baseUrl: 'https://paper-api.alpaca.markets',
            expectedAccountId: 'test-account',
            cause: new BrokerReadError({
              operation: 'positions',
              kind: BrokerReadErrorKind.InvalidResponse,
              retryable: false,
              status: 200,
              message: 'synthetic private response detail',
            }),
          })
        if (s.mode === 'defect') return yield* Effect.die(new Error('synthetic capture defect'))
        if (s.mode === 'interruption') return yield* Effect.interrupt
        s.acquisitionStarted.resolve()
        yield* Effect.promise(() => s.releaseAcquisition.promise)
        yield* http.get('https://example.invalid/fake')
        return { read: {} } as unknown as typeof actualSession.BrokerSession.Service
      }).pipe(Effect.ensuring(Effect.sync(() => state.acquisitionFinished.resolve()))),
    ),
}))

const { acquireBrokerObservationRuntime } = await import('./broker-observation-runtime')
const results: Record<string, unknown> = {}
for (const mode of modes) {
  state = {
    mode,
    attempts: 0,
    settlements: 0,
    mutationInvalidations: 0,
    interruptedCaptures: [],
    spans: [],
    logs: [],
    persistenceTelemetry: undefined,
    brokerTelemetry: undefined,
    acquisitionStarted: Promise.withResolvers<void>(),
    releaseAcquisition: Promise.withResolvers<void>(),
    acquisitionFinished: Promise.withResolvers<void>(),
  }
  const s = state
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const expiresDuringAcquisition = s.mode === 'timeout' || s.mode === 'acquisition-deadline'
        const operationTimeoutMs = expiresDuringAcquisition ? 25 : 5000
        const { runtime } = yield* acquireBrokerObservationRuntime({
          config: {
            operationTimeoutMs,
            alpaca: { expectedAccountId: 'test-account' },
            build: { sourceRevision: 'b'.repeat(40) },
          },
        } as unknown as ApplicationPlan)
        const signal = new AbortController().signal
        const pending = runtime.poll(signal, { captureId: 'test-capture' })
        if (expiresDuringAcquisition) {
          // Expire the acquisition itself, independent of time spent scheduling the reservation.
          yield* Effect.promise(() => Promise.race([s.acquisitionStarted.promise, pending]))
          yield* TestClock.adjust(operationTimeoutMs)
        }
        const poll = yield* Effect.exit(Effect.promise(() => pending))
        const attemptsAtReturn = s.attempts
        if (attemptsAtReturn === 0) throw new Error(`Broker poll returned before acquisition in ${mode}`)
        s.releaseAcquisition.resolve()
        yield* Effect.promise(() => s.acquisitionFinished.promise)
        return {
          poll: Exit.isSuccess(poll) ? poll.value.poll : undefined,
          failed: Exit.isFailure(poll),
          settlements: s.settlements,
          mutationInvalidations: s.mutationInvalidations,
          interruptedCaptures: s.interruptedCaptures,
          attemptsAtReturn,
          attemptsAfterReturn: s.attempts,
          persistenceTelemetry: s.persistenceTelemetry,
          brokerTelemetry: s.brokerTelemetry,
        }
      }),
    ).pipe(
      Effect.provideService(ValkeyCache, valkeyFixture().cache),
      Effect.provide(telemetry),
      Effect.provide(TestClock.layer()),
    ),
  )
  results[mode] = {
    ...result,
    logs: s.logs,
    spans: s.spans.map((span) => ({
      name: span.name,
      spanId: span.spanId,
      traceId: span.traceId,
      parentSpanId: span.parent._tag === 'Some' ? span.parent.value.spanId : undefined,
      sourceRevision: span.attributes.get('bayn.source.revision'),
    })),
  }
}
if (process.argv[2] === '--batch') {
  process.stdout.write(`BROKER_POLL_BATCH=${JSON.stringify(results)}\n`)
} else {
  process.stdout.write(`BROKER_POLL_RESULT=${JSON.stringify(results[modes[0]!])}\n`)
}
