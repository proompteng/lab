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

const modes = process.argv[2] === '--batch' ? process.argv.slice(3) : [process.argv[2] ?? 'retryable']
const specs = modes.map((entry) => {
  const [mode = 'retryable', windowArg = 'first_90s'] = entry.split(':')
  return { key: entry, mode, windowArg }
})
let state = {
  mode: 'retryable',
  windowArg: 'first_90s',
  startIso: '2026-11-09T14:30:00.000Z',
  acquisitions: 0,
  disposed: 0,
  captures: 0,
  finalized: 0,
  settlements: 0,
  publications: 0,
  startedAt: '',
  generation: 0,
  entered: Promise.withResolvers<void>(),
  polls: [] as Tracer.NativeSpan[],
  logs: [] as { message: unknown; annotations: unknown }[],
}
const tracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    if (span.name === 'bayn.broker.observation.poll') state.polls.push(span)
    return span
  },
})
const logger = Logger.make(({ message, fiber }) => {
  state.logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) })
})
const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
  Effect.gen(function* () {
    const query = strings.join('')
    if (query.includes('RETURNING broker_observations.generation')) {
      state.generation++
      state.startedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
      return [
        {
          status: 'RESERVED',
          generation: state.generation,
          startedAt: state.startedAt,
          nextPollNotBeforeMs: Number(values.at(-2)),
        },
      ]
    }
    if (query.includes('WITH failed AS')) state.settlements++
    if (query.includes('UPDATE broker_observations SET available = true')) {
      state.publications++
      return state.mode === 'invalidated' ? [] : [{ account_id: 'test-account' }]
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
          state.acquisitions++
          if (state.mode === 'acquisition' && state.acquisitions === 1)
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
        () => Effect.sync(() => state.disposed++),
      ),
    ),
}))
await mock.module('../broker/alpaca/snapshot-cache', () => ({
  ...actualCapture,
  makeBrokerObservationCapture: (pages: ReturnType<typeof actualCapture.makeBrokerPageHints>) =>
    Effect.succeed(() =>
      Effect.gen(function* () {
        const s = state
        s.captures++
        if (s.captures === 1 && s.mode !== 'acquisition' && s.mode !== 'invalidated') {
          s.entered.resolve()
          if (s.mode === 'timeout') return yield* Effect.never
          if (s.mode === 'defect') return yield* Effect.die(new Error('capture fixture defect'))
          if (s.mode === 'interruption') return yield* Effect.interrupt
          if (s.mode === 'provider-timeout' || s.mode === 'transport')
            return yield* new BrokerReadError({
              operation: 'fill-activities',
              kind: s.mode === 'provider-timeout' ? BrokerReadErrorKind.Timeout : BrokerReadErrorKind.Transport,
              retryable: true,
              message: 'synthetic stalled transport',
            })
          if (s.mode === 'retryable')
            return yield* observationUnavailable(
              'private wrapper',
              snapshotFailure('OpenProtectionChildTimeMismatch', 'private detail'),
              BrokerPollFailureReason.SnapshotRejected,
            )
          const failure = new BrokerReadError({
            operation: 'account',
            kind: s.mode === 'identity' ? BrokerReadErrorKind.AccountMismatch : BrokerReadErrorKind.Forbidden,
            retryable: false,
            message: 'broker authority unavailable',
          })
          return yield* s.mode === 'mixed'
            ? Effect.failCause(Cause.combine(Cause.fail(observationUnavailable('retryable read')), Cause.fail(failure)))
            : Effect.fail(failure)
        }
        if (s.mode === 'transport') {
          if (pages.orders[0] !== '2026-11-01T12:00:00.040722800Z') throw new Error('missing prior order boundary')
          pages.orders = ['2026-11-09T14:20:00.000Z']
        }
        return observedBrokerSnapshotFixture('test-account', s.startedAt)
      }).pipe(Effect.ensuring(Effect.sync(() => state.finalized++))),
    ),
}))

const { acquireBrokerObservationRuntime } = await import('./broker-observation-runtime')
const results: Record<string, unknown> = {}
for (const spec of specs) {
  state = {
    mode: spec.mode,
    windowArg: spec.windowArg,
    startIso: spec.windowArg === 'outside' ? '2026-11-09T14:35:00.000Z' : '2026-11-09T14:30:00.000Z',
    acquisitions: 0,
    disposed: 0,
    captures: 0,
    finalized: 0,
    settlements: 0,
    publications: 0,
    startedAt: '',
    generation: 0,
    entered: Promise.withResolvers<void>(),
    polls: [],
    logs: [],
  }
  const s = state
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(s.startIso))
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
        if (s.mode === 'timeout') {
          yield* Effect.promise(() => s.entered.promise)
          yield* TestClock.adjust(1_000)
        }
        const failed = yield* Fiber.join(first)
        const disposedAfterFirst = s.disposed
        const secondRun =
          s.mode === 'invalidated'
            ? undefined
            : yield* Effect.gen(function* () {
                yield* TestClock.adjust(60_000)
                return yield* Effect.promise(() =>
                  runtime.poll(new AbortController().signal, {
                    captureId: 'second-capture',
                    ...(s.mode === 'transport' ? { orderPageHints: ['2026-11-01T12:00:00.040722800Z'] } : {}),
                  }),
                )
              })
        const metrics = yield* PrometheusMetrics.format()
        return {
          first: Exit.isSuccess(failed) ? failed.value.poll._tag : 'Failed',
          recovered: secondRun?.poll._tag,
          hints: secondRun?.poll._tag === 'Published' ? secondRun.poll.orderPageHints : undefined,
          acquisitions: s.acquisitions,
          disposedAfterFirst,
          captures: s.captures,
          finalized: s.finalized,
          settlements: s.settlements,
          publications: s.publications,
          metrics,
          snapshotReasons: s.polls.map((span) => span.attributes.get('broker.snapshot_failure_reason')),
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
  results[spec.key] = { ...result, disposed: s.disposed, logs: s.logs }
}
if (process.argv[2] === '--batch') {
  process.stdout.write(`BROKER_RECOVERY_BATCH=${JSON.stringify(results)}\n`)
} else {
  const only = specs[0]!.key
  process.stdout.write(`BROKER_RECOVERY_RESULT=${JSON.stringify(results[only])}\n`)
}
