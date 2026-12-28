import { brokerObservationPostgresFixture } from './broker-observation-postgres.test-support'
import { mock } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Cause, Clock, Effect, Exit, Fiber, Layer, Logger, Metric, References, Tracer } from 'effect'
import { HttpClient } from 'effect/http'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import type { ApplicationPlan } from '../app'
import * as actualHttp from '../broker/alpaca/http'
import * as actualSession from '../broker/alpaca/session'
import * as actualCapture from '../broker/alpaca/snapshot-cache'
import * as actualPostgres from '../db/postgres-client'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { observationUnavailable } from '../broker/alpaca/observed-snapshot'
import { snapshotFailure } from '../reconciliation/broker-reconciler-model'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'
import { ValkeyCache } from '../valkey-cache'
import { valkeyFixture } from '../testing/valkey-fixture'

const mode = process.argv[2] ?? 'retryable'
const windowArg = process.argv[3] ?? 'first_90s'
const startIso = windowArg === 'outside' ? '2026-11-09T14:35:00.000Z' : '2026-11-09T14:30:00.000Z'
let acquisitions = 0
let disposed = 0
let captures = 0
let finalized = 0
let settlements = 0
let publications = 0
let startedAt = ''
let generation = 0
const entered = Promise.withResolvers<void>()
const polls: Tracer.NativeSpan[] = []
const tracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    if (span.name === 'bayn.broker.observation.poll') polls.push(span)
    return span
  },
})
const logs: { message: unknown; annotations: unknown }[] = []
const logger = Logger.make(({ message, fiber }) => {
  logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) })
})
const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
  Effect.gen(function* () {
    const query = strings.join('')
    if (query.includes('RETURNING broker_observations.generation')) {
      generation++
      startedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
      return [{ status: 'RESERVED', generation, startedAt, nextPollNotBeforeMs: Number(values.at(-2)) }]
    }
    if (query.includes('WITH failed AS')) settlements++
    if (query.includes('WITH published AS')) {
      publications++
      return mode === 'invalidated' ? [] : [{ account_id: 'test-account' }]
    }
    return []
  })

await mock.module('../db/postgres-client', () => ({
  ...actualPostgres,
  PostgresClientLive: () => Layer.succeed(PgClient.PgClient, brokerObservationPostgresFixture(sql)),
}))
await mock.module('../broker/alpaca/http', () => ({
  ...actualHttp,
  alpacaHttpLayer: () =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die('no HTTP expected')),
    ),
}))
await mock.module('../broker/alpaca/session', () => ({
  ...actualSession,
  layer: () =>
    Layer.effect(
      actualSession.BrokerSession,
      Effect.acquireRelease(
        Effect.gen(function* () {
          acquisitions++
          if (mode === 'acquisition' && acquisitions === 1)
            return yield* new actualSession.BrokerSessionAcquisitionError({
              stage: actualSession.BrokerSessionAcquisitionStage.ReadSurface,
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              baseUrl: 'https://paper-api.alpaca.markets',
              expectedAccountId: 'test-account',
              cause: observationUnavailable('unavailable startup'),
            })
          return { read: {} } as unknown as actualSession.BrokerSession['Service']
        }),
        () => Effect.sync(() => disposed++),
      ),
    ),
}))
await mock.module('../broker/alpaca/snapshot-cache', () => ({
  ...actualCapture,
  makeBrokerObservationCapture: (pages: ReturnType<typeof actualCapture.makeBrokerPageHints>) =>
    Effect.succeed(() =>
      Effect.gen(function* () {
        captures++
        if (captures === 1 && mode !== 'acquisition' && mode !== 'invalidated') {
          entered.resolve()
          if (mode === 'timeout') return yield* Effect.never
          if (mode === 'defect') return yield* Effect.die(new Error('capture fixture defect'))
          if (mode === 'interruption') return yield* Effect.interrupt
          if (mode === 'provider-timeout' || mode === 'transport')
            return yield* new BrokerReadError({
              operation: 'fill-activities',
              kind: mode === 'provider-timeout' ? BrokerReadErrorKind.Timeout : BrokerReadErrorKind.Transport,
              retryable: true,
              message: 'synthetic stalled transport',
            })
          if (mode === 'retryable')
            return yield* observationUnavailable(
              'private wrapper',
              snapshotFailure('OpenProtectionChildTimeMismatch', 'private detail'),
              BrokerPollFailureReason.SnapshotRejected,
            )
          const failure = new BrokerReadError({
            operation: 'account',
            kind: mode === 'identity' ? BrokerReadErrorKind.AccountMismatch : BrokerReadErrorKind.Forbidden,
            retryable: false,
            message: 'broker authority unavailable',
          })
          return yield* mode === 'mixed'
            ? Effect.failCause(Cause.combine(Cause.fail(observationUnavailable('retryable read')), Cause.fail(failure)))
            : Effect.fail(failure)
        }
        if (mode === 'transport') {
          if (pages.orders[0] !== '2026-11-01T12:00:00.040722800Z') throw new Error('missing prior order boundary')
          pages.orders = ['2026-11-09T14:20:00.000Z']
        }
        return observedBrokerSnapshotFixture('test-account', startedAt)
      }).pipe(Effect.ensuring(Effect.sync(() => finalized++))),
    ),
}))

const { acquireBrokerObservationRuntime } = await import('./broker-observation-runtime')
const result = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(startIso))
      const { runtime } = yield* acquireBrokerObservationRuntime({
        config: {
          operationTimeoutMs: 1_000,
          alpaca: { expectedAccountId: 'test-account' },
          build: { sourceRevision: 'b'.repeat(40) },
        },
      } as unknown as ApplicationPlan)
      const first = yield* Effect.promise(() =>
        runtime.poll(new AbortController().signal, { captureId: 'first-capture' }),
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      if (mode === 'timeout') {
        yield* Effect.promise(() => entered.promise)
        yield* TestClock.adjust(1_000)
      }
      const failed = yield* Fiber.join(first)
      const disposedAfterFirst = disposed
      const secondRun =
        mode === 'invalidated'
          ? undefined
          : yield* Effect.gen(function* () {
              yield* TestClock.adjust(60_000)
              return yield* Effect.promise(() =>
                runtime.poll(new AbortController().signal, {
                  captureId: 'second-capture',
                  ...(mode === 'transport' ? { orderPageHints: ['2026-11-01T12:00:00.040722800Z'] } : {}),
                }),
              )
            })
      const metrics = yield* PrometheusMetrics.format()
      return {
        first: Exit.isSuccess(failed) ? failed.value.poll._tag : 'Failed',
        recovered: secondRun?.poll._tag,
        hints: secondRun?.poll._tag === 'Published' ? secondRun.poll.orderPageHints : undefined,
        acquisitions,
        disposedAfterFirst,
        captures,
        finalized,
        settlements,
        publications,
        metrics,
        snapshotReasons: polls.map((span) => span.attributes.get('broker.snapshot_failure_reason')),
      }
    }),
  ).pipe(
    Effect.provideService(ValkeyCache, valkeyFixture().cache),
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    Effect.provide(TestClock.layer()),
  ),
)
process.stdout.write(`BROKER_RECOVERY_RESULT=${JSON.stringify({ ...result, disposed, logs })}\n`)
