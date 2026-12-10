import { mock } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Layer } from 'effect'
import { HttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import type { ApplicationPlan } from '../app'
import * as actualHttp from '../broker/alpaca/http'
import * as actualSession from '../broker/alpaca/session'
import type { BrokerReadShape } from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { BrokerEnvironment } from '../broker/identity'
import * as actualPostgres from '../db/postgres-client'
import { ValkeyCache } from '../valkey-cache'
import { valkeyFixture } from '../testing/valkey-fixture'
import { brokerObservationPostgresFixture } from './broker-observation-postgres.test-support'

const mode = process.argv[2] ?? 'predecessor-revision'
const accountId = 'test-account'
const activeRevision = 'b'.repeat(40)
const predecessorRevision = 'a'.repeat(40)
const feeKey = '["FEE","2026-12-08","-20000","0"]'
const capturedAt = '2026-12-09T03:28:50.000Z'

let restFillCalls = 0
let publications = 0
let publishedPendingCashFeeCount: number | null = null
let settlements = 0

const makeEvidence = (requestId: string) => ({
  requestId,
  status: 200,
  contentHash: '0'.repeat(64),
  observedAt: capturedAt,
})

const template = observedBrokerSnapshotFixture(accountId, capturedAt, capturedAt)
const read: BrokerReadShape = {
  account: Effect.succeed(template.snapshot.account),
  accountConfiguration: Effect.succeed(template.configuration),
  assetBySymbol: () => Effect.die('unexpected assetBySymbol'),
  positions: Effect.succeed({ value: [], evidence: makeEvidence('positions') }),
  orders: () => Effect.succeed({ value: [], evidence: makeEvidence('orders') }),
  orderById: () => Effect.die('unexpected orderById'),
  orderByClientId: () => Effect.die('unexpected orderByClientId'),
  fillActivities: () =>
    Effect.sync(() => {
      restFillCalls++
      return { value: { items: [] }, evidence: makeEvidence('fills') }
    }),
  feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: makeEvidence('fees') }),
  marketCalendar: () => Effect.die('unexpected marketCalendar'),
}

const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
  Effect.gen(function* () {
    const query = strings.join('')
    if (query.includes('RETURNING broker_observations.generation')) {
      const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
      return [{ status: 'RESERVED', generation: 1, startedAt, nextPollNotBeforeMs: Number(values.at(-2)) }]
    }
    if (query.includes('FROM broker_activity_cursors')) {
      if (mode === 'db-failure') return yield* Effect.fail(new Error('injected activity cursor query failure'))
      return [
        {
          cursor: '00000000000000000000000002',
          sourceRevision: mode === 'ready' ? activeRevision : predecessorRevision,
          caughtUp: true,
          replayFromId: '00000000000000000000000000',
          replayUntilId: '00000000000000000000000002',
          bootstrapEventCount: 2n,
          bootstrapPrefixHash: '1'.repeat(64),
          rangeRequestHash: '2'.repeat(64),
          completionHash: '3'.repeat(64),
          fillFeeComplete: true,
          fresh: true,
          sessionId: 'activity-session',
          requestId: 'activity-request',
        },
      ]
    }
    if (query.includes("projection.outcome = 'FILL'")) return []
    if (query.includes("projection.outcome = 'FEE'")) {
      return [
        { sourceEventId: '00000000000000000000000001', key: feeKey },
        { sourceEventId: '00000000000000000000000002', key: feeKey },
      ]
    }
    if (query.includes('WITH failed AS')) {
      settlements++
      return []
    }
    if (query.includes('WITH published AS')) {
      publications++
      return [{ account_id: accountId }]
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
    Layer.succeed(actualSession.BrokerSession, { read } as unknown as actualSession.BrokerSession['Service']),
}))

const cache = valkeyFixture()
const { acquireBrokerObservationRuntime } = await import('./broker-observation-runtime')
const result = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(capturedAt))
      const { runtime } = yield* acquireBrokerObservationRuntime({
        config: {
          operationTimeoutMs: 5_000,
          alpaca: { environment: BrokerEnvironment.Sandbox, expectedAccountId: accountId },
          build: { sourceRevision: activeRevision },
        },
      } as unknown as ApplicationPlan)
      const outcome = yield* Effect.promise(() =>
        runtime.poll(new AbortController().signal, { captureId: 'activity-fallback-capture' }),
      )
      for (const [key, entry] of cache.values) {
        if (key.startsWith('bayn:broker:snapshot:')) {
          const parsed = JSON.parse(entry.value) as { pendingCashFeeCount?: number }
          publishedPendingCashFeeCount = parsed.pendingCashFeeCount ?? null
        }
      }
      return {
        pollTag: outcome.poll._tag,
        restFillCalls,
        publications,
        publishedPendingCashFeeCount,
        settlements,
      }
    }),
  ).pipe(Effect.provideService(ValkeyCache, cache.cache), Effect.provide(TestClock.layer())),
)
process.stdout.write(`ACTIVITY_FALLBACK_RESULT=${JSON.stringify(result)}\n`)
