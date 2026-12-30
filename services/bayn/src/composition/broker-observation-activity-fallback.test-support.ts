import { mock } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Fiber, Layer } from 'effect'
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

const modes = process.argv[2] === '--batch' ? process.argv.slice(3) : [process.argv[2] ?? 'predecessor-revision']
const accountId = 'test-account'
const activeRevision = 'b'.repeat(40)
const predecessorRevision = 'a'.repeat(40)
const feeKey = '["FEE","2026-12-08","-20000","0"]'
const capturedAt = '2026-12-09T03:28:50.000Z'

let state = {
  mode: 'predecessor-revision',
  handoff: false,
  firstCursor: Promise.withResolvers<void>(),
  claimAtMs: undefined as number | undefined,
  cursorReadsAfterClaim: 0,
  restFillCalls: 0,
  publications: 0,
  publishedPendingCashFeeCount: null as number | null,
  settlements: 0,
}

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
      state.restFillCalls++
      return { value: { items: [] }, evidence: makeEvidence('fills') }
    }),
  feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: makeEvidence('fees') }),
  marketCalendar: () => Effect.die('unexpected marketCalendar'),
}

const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
  Effect.gen(function* () {
    const s = state
    const query = strings.join('')
    if (query.includes('RETURNING broker_observations.generation')) {
      s.claimAtMs = (yield* Clock.currentTimeMillis) - Date.parse(capturedAt)
      const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
      return [{ status: 'RESERVED', generation: 1, startedAt, nextPollNotBeforeMs: Number(values.at(-2)) }]
    }
    if (query.includes('FROM broker_activity_cursors')) {
      s.firstCursor.resolve()
      if (s.claimAtMs !== undefined) s.cursorReadsAfterClaim += 1
      if (s.mode === 'handoff-absent') return []
      const elapsed = (yield* Clock.currentTimeMillis) - Date.parse(capturedAt)
      const arrived =
        (s.mode === 'handoff-arrives' && elapsed >= 12_000) ||
        (s.mode === 'handoff-subsecond' && elapsed >= 10_100) ||
        (s.mode === 'handoff-reconnect' && elapsed >= 27_873) ||
        (s.mode === 'handoff-lost-after-claim' && elapsed >= 17_411)
      const reconnectedMidCapture = s.mode === 'handoff-session-changed' && s.cursorReadsAfterClaim >= 2
      if (s.mode === 'db-failure') return yield* Effect.fail(new Error('injected activity cursor query failure'))
      return [
        {
          cursor: '00000000000000000000000002',
          sourceRevision:
            s.mode === 'ready' ||
            s.mode === 'handoff-ready' ||
            s.mode === 'handoff-session-changed' ||
            arrived ||
            s.mode === 'handoff-stale'
              ? activeRevision
              : predecessorRevision,
          caughtUp: s.mode !== 'handoff-incomplete',
          replayFromId: '00000000000000000000000000',
          replayUntilId: '00000000000000000000000002',
          bootstrapEventCount: 2n,
          bootstrapPrefixHash: '1'.repeat(64),
          rangeRequestHash: '2'.repeat(64),
          completionHash: s.mode === 'handoff-unverified' ? null : '3'.repeat(64),
          fillFeeComplete: s.mode !== 'handoff-missing-fees',
          fresh:
            s.mode !== 'handoff-stale' &&
            !(s.mode === 'handoff-expires' && elapsed >= 22_000) &&
            !(s.mode === 'handoff-lost-after-claim' && s.claimAtMs !== undefined),
          sessionId: reconnectedMidCapture ? 'reconnected-activity-session' : 'activity-session',
          requestId: reconnectedMidCapture ? 'reconnected-activity-request' : 'activity-request',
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
      s.settlements++
      return []
    }
    if (query.includes('UPDATE broker_observations SET available = true')) {
      s.publications++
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

const { acquireBrokerObservationRuntime } = await import('./broker-observation-runtime')
const results: Record<string, unknown> = {}
for (const mode of modes) {
  state = {
    mode,
    handoff: mode.startsWith('handoff-'),
    firstCursor: Promise.withResolvers<void>(),
    claimAtMs: undefined,
    cursorReadsAfterClaim: 0,
    restFillCalls: 0,
    publications: 0,
    publishedPendingCashFeeCount: null,
    settlements: 0,
  }
  const s = state
  const cache = valkeyFixture()
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(capturedAt))
        const { runtime } = yield* acquireBrokerObservationRuntime({
          config: {
            operationTimeoutMs: s.mode === 'handoff-short-timeout' ? 8_000 : 30_000,
            alpaca: { environment: BrokerEnvironment.Sandbox, expectedAccountId: accountId },
            build: { sourceRevision: activeRevision },
          },
        } as unknown as ApplicationPlan)
        const pending = yield* Effect.promise(() =>
          runtime.poll(new AbortController().signal, { captureId: 'activity-fallback-capture', handoff: s.handoff }),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        if (s.handoff) {
          yield* Effect.promise(() => s.firstCursor.promise)
          yield* TestClock.adjust(30_000)
        }
        const outcome = yield* Fiber.join(pending)
        for (const [key, entry] of cache.values) {
          if (key.startsWith('bayn:broker:snapshot:')) {
            const parsed = JSON.parse(entry.value) as { pendingCashFeeCount?: number }
            s.publishedPendingCashFeeCount = parsed.pendingCashFeeCount ?? null
          }
        }
        return {
          claimAtMs: s.claimAtMs,
          pollTag: outcome.poll._tag,
          activityEvidence: outcome.poll._tag === 'Published' ? (outcome.poll.activityEvidence ?? null) : null,
          restFillCalls: s.restFillCalls,
          publications: s.publications,
          publishedPendingCashFeeCount: s.publishedPendingCashFeeCount,
          settlements: s.settlements,
        }
      }),
    ).pipe(Effect.provideService(ValkeyCache, cache.cache), Effect.provide(TestClock.layer())),
  )
  results[mode] = result
}
if (process.argv[2] === '--batch') {
  process.stdout.write(`ACTIVITY_FALLBACK_BATCH=${JSON.stringify(results)}\n`)
} else {
  process.stdout.write(`ACTIVITY_FALLBACK_RESULT=${JSON.stringify(results[modes[0]!])}\n`)
}
