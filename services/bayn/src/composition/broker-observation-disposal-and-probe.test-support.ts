import { brokerObservationPostgresFixture } from './broker-observation-postgres.test-support'
import { mock } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Fiber, Layer, Logger, Metric } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import type { ApplicationPlan } from '../app'
import * as actualHttp from '../broker/alpaca/http'
import * as actualSession from '../broker/alpaca/session'
import * as actualCapture from '../broker/alpaca/snapshot-cache'
import * as actualPostgres from '../db/postgres-client'
import * as actualProtectionReleaseDb from '../db/protection-release'
import * as actualProtectionRelease from '../execution/protection-release'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { BrokerEnvironment } from '../broker/identity'
import { ValkeyCache } from '../valkey-cache'
import { valkeyFixture } from '../testing/valkey-fixture'

const modes = process.argv[2] === '--batch' ? process.argv.slice(3) : [process.argv[2] ?? 'hung-disposal']
const startIso = '2026-11-09T14:30:00.000Z'
let state = {
  mode: 'hung-disposal',
  events: [] as string[],
  acquisitions: 0,
  captures: 0,
  settlements: 0,
  publications: 0,
  reservations: 0,
  startedAt: '',
  generation: 0,
  restoredAllowanceMs: null as number | null,
  preservedCutTimestamps: null as boolean | null,
  pendingDiscoveryCalls: 0,
  committedClaimId: null as string | null,
  committedProof: null as { readonly proofId: string; readonly cycleId: string; readonly checkedAt: string } | null,
}

const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
  Effect.gen(function* () {
    const s = state
    const query = strings.join('')
    if (query.includes('WITH eligible AS MATERIALIZED')) {
      if (s.mode === 'invalidated-allowance' && s.restoredAllowanceMs === null) {
        return []
      }
      s.reservations++
      return [{ paidAtMs: (yield* Clock.currentTimeMillis) + 2_400 }]
    }
    if (query.includes('RETURNING broker_observations.generation')) {
      s.generation++
      s.restoredAllowanceMs = null
      s.startedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
      return [
        {
          status: 'RESERVED',
          generation: s.generation,
          startedAt: s.startedAt,
          nextPollNotBeforeMs: Number(values.at(-2)),
        },
      ]
    }
    if (query.includes('WITH failed AS')) {
      s.settlements++
      s.events.push('persistence.failed')
      s.preservedCutTimestamps =
        typeof values[2] === 'boolean' && typeof values[5] === 'boolean' ? values[2] && values[5] : null
      const idx = strings.findIndex((part) => part.includes('protection_read_expires_at'))
      if (idx >= 0) {
        const expiresAt = values[idx]
        s.restoredAllowanceMs = typeof expiresAt === 'number' ? expiresAt : null
      } else {
        s.restoredAllowanceMs = null
      }
    }
    if (query.includes('UPDATE broker_observations SET available = true')) {
      if (s.mode === 'invalidated-allowance') {
        return []
      }
      s.publications++
      return [{ account_id: 'test-account' }]
    }
    return []
  })

await mock.module('../db/postgres-client', () => ({
  ...actualPostgres,
  PostgresClientLive: () => Layer.succeed(PgClient.PgClient, brokerObservationPostgresFixture(sql)),
}))

await mock.module('../db/protection-release', () => ({
  ...actualProtectionReleaseDb,
  readPendingProtectionReleaseCycleId: () => {
    const s = state
    s.pendingDiscoveryCalls++
    if (s.mode === 'pending-probe-retry') {
      return Effect.succeed(s.committedProof === null ? 'cycle-1' : undefined)
    }
    return Effect.succeed('cycle-1')
  },
  readProtectionReleaseReferenceByClaim: (accountId: string, claimId: string) => {
    const s = state
    if (
      s.mode === 'pending-probe-retry' &&
      accountId === 'test-account' &&
      s.committedClaimId === claimId &&
      s.committedProof !== null
    ) {
      return Effect.succeed(s.committedProof)
    }
    return Effect.void
  },
  readProtectionReleaseReference: (accountId: string, cycleId: string, claimId: string) => {
    const s = state
    if (
      s.mode === 'pending-probe-retry' &&
      accountId === 'test-account' &&
      s.committedClaimId === claimId &&
      s.committedProof?.cycleId === cycleId
    ) {
      return Effect.succeed(s.committedProof)
    }
    return Effect.void
  },
  readProtectionReleaseBasis: (
    _accountId: string,
    _cycleId: string,
    probe?: { readonly onRejection?: (reason: string) => void },
  ) => {
    const s = state
    if (s.mode === 'pending-permanent-reject') {
      probe?.onRejection?.('broker-fill')
      return Effect.void
    }
    if (s.mode === 'pending-cancel-pair') {
      probe?.onRejection?.('cancel-pair')
      return Effect.void
    }
    const requestedAt = s.mode === 'probe-late-request' ? '2026-11-09T14:30:10.000Z' : startIso
    return Effect.succeed({
      acceptedAt: s.mode === 'probe-slow-cancel' ? '2026-11-09T14:30:07.300Z' : startIso,
      retainedIntents: [],
      command: {
        accountId: 'test-account',
        intentId: 'intent-1',
        brokerOrderId: 'order-1',
        requestedAt,
      },
      trigger: {
        cycleId: 'cycle-1',
        commitDeadlineAt: '2026-11-09T14:30:10.000Z',
      },
    })
  },
  recordProtectionReleaseProof: (_basis: unknown, _proof: unknown, _maxAgeMs: number, claimId: string) => {
    const s = state
    if (s.mode === 'pending-probe-retry') {
      const proofId = '1'.repeat(64)
      s.committedClaimId = claimId
      s.committedProof = { proofId, cycleId: 'cycle-1', checkedAt: startIso }
      return Effect.succeed(proofId)
    }
    return Effect.void
  },
}))

await mock.module('../execution/protection-release', () => ({
  ...actualProtectionRelease,
  readProtectionRelease: (read: { account: Effect.Effect<unknown, unknown> }) =>
    state.mode === 'pending-probe-retry'
      ? read.account.pipe(Effect.ignore, Effect.as({ _tag: 'VerifiedProtectionRelease' as const, checkedAt: startIso }))
      : read.account.pipe(Effect.ignore, Effect.as({ _tag: 'PendingProtectionRelease' as const })),
}))

await mock.module('../broker/alpaca/http', () => ({
  ...actualHttp,
  alpacaHttpLayer: () =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        if (
          state.mode === 'invalidated-allowance' ||
          state.mode === 'transport-no-allowance' ||
          state.mode === 'pending-probe-retry'
        ) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('{"id":"test-account"}', {
                status: 200,
                headers: {
                  'x-ratelimit-limit': '200',
                  'x-ratelimit-remaining': '180',
                  'x-ratelimit-reset': String(Math.floor((Date.parse(startIso) + 60_000) / 1_000)),
                  'x-request-id': 'attested-headroom',
                },
              }),
            ),
          )
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response('{"code":42910000,"message":"rate limited"}', {
              status: 429,
              headers: { 'retry-after': '45', 'x-request-id': 'probe-429' },
            }),
          ),
        )
      }),
    ),
  make: () =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      return {
        account: http.get('https://paper-api.alpaca.markets/v2/account'),
      } as unknown as Effect.Success<ReturnType<typeof actualHttp.make>>
    }),
}))

await mock.module('../broker/alpaca/session', () => ({
  ...actualSession,
  layer: () =>
    Layer.effect(
      actualSession.BrokerSession,
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient
        return yield* Effect.acquireRelease(
          Effect.sync(() => {
            state.acquisitions++
            return {
              read: {
                account: http.get('https://paper-api.alpaca.markets/v2/account'),
              },
            } as unknown as actualSession.BrokerSession['Service']
          }),
          () =>
            Effect.suspend(() => {
              const s = state
              s.events.push(`pool.dispose.start:${s.acquisitions}`)
              if (s.mode === 'hung-disposal' && s.acquisitions === 1) {
                // Simulate a permanently hung Undici ProxyAgent.destroy() socket!
                return Effect.never
              }
              s.events.push(`pool.dispose.done:${s.acquisitions}`)
              return Effect.void
            }),
        )
      }),
    ),
}))

await mock.module('../broker/alpaca/snapshot-cache', () => ({
  ...actualCapture,
  makeBrokerObservationCapture: () =>
    Effect.succeed((read: { account: Effect.Effect<unknown, unknown> }) =>
      Effect.gen(function* () {
        const s = state
        s.captures++
        if (s.mode === 'invalidated-allowance') {
          yield* read.account.pipe(Effect.ignore)
          return observedBrokerSnapshotFixture('test-account', s.startedAt)
        }
        if (s.mode === 'transport-no-allowance') {
          yield* read.account.pipe(Effect.ignore)
          return yield* new BrokerReadError({
            operation: 'positions',
            kind: BrokerReadErrorKind.Transport,
            retryable: true,
            message: 'synthetic transport failure',
          })
        }
        if (s.mode === 'hung-disposal' && s.captures === 1) {
          return yield* new BrokerReadError({
            operation: 'positions',
            kind: BrokerReadErrorKind.Transport,
            retryable: true,
            message: 'synthetic stalled socket',
          })
        }
        return observedBrokerSnapshotFixture('test-account', s.startedAt)
      }),
    ),
}))

const { acquireBrokerObservationRuntime } = await import('./broker-observation-runtime')
const results: Record<string, unknown> = {}
for (const mode of modes) {
  state = {
    mode,
    events: [],
    acquisitions: 0,
    captures: 0,
    settlements: 0,
    publications: 0,
    reservations: 0,
    startedAt: '',
    generation: 0,
    restoredAllowanceMs: null,
    preservedCutTimestamps: null,
    pendingDiscoveryCalls: 0,
    committedClaimId: null,
    committedProof: null,
  }
  const s = state
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(
          Date.parse(
            s.mode === 'probe-slow-cancel'
              ? '2026-11-09T14:30:15.000Z'
              : s.mode === 'probe-stale-acceptance'
                ? '2026-11-09T14:31:00.000Z'
                : startIso,
          ),
        )
        const { runtime } = yield* acquireBrokerObservationRuntime({
          config: {
            operationTimeoutMs: s.mode === 'hung-disposal' ? 500 : 60_000,
            alpaca: {
              environment: BrokerEnvironment.Sandbox,
              expectedAccountId: 'test-account',
            },
            build: { sourceRevision: 'b'.repeat(40) },
          },
        } as unknown as ApplicationPlan)
        if (s.mode === 'hung-disposal') {
          const firstFiber = yield* Effect.promise(() =>
            runtime.poll(new AbortController().signal, { captureId: 'hung-1' }),
          ).pipe(Effect.forkChild({ startImmediately: true }))
          // Advance virtual time to let bounded pool disposal timeout (500ms) fire.
          for (let i = 0; i < 10; i++) yield* Effect.yieldNow
          const failedRecordedBeforeDisposeTimeout = s.events.includes('persistence.failed')
          yield* TestClock.adjust(500)
          const first = yield* Fiber.join(firstFiber)
          yield* TestClock.adjust(1_000)
          const second = yield* Effect.promise(() =>
            runtime.poll(new AbortController().signal, { captureId: 'hung-2' }),
          )
          return {
            mode: s.mode,
            first: first.poll._tag,
            second: second.poll._tag,
            failedRecordedBeforeDisposeTimeout,
            events: s.events,
            settlements: s.settlements,
            publications: s.publications,
            acquisitions: s.acquisitions,
          }
        }
        if (s.mode === 'invalidated-allowance' || s.mode === 'transport-no-allowance') {
          const poll = yield* Effect.promise(() =>
            runtime.poll(new AbortController().signal, { captureId: `claim-${s.mode}` }),
          )
          const probe =
            s.mode === 'invalidated-allowance'
              ? yield* Effect.promise(() =>
                  runtime.probeProtection(new AbortController().signal, 'cycle-1', 'after-invalidated'),
                )
              : undefined
          return {
            mode: s.mode,
            pollTag: poll.poll._tag,
            restoredAllowanceMs: s.restoredAllowanceMs,
            preservedCutTimestamps: s.preservedCutTimestamps,
            reservations: s.reservations,
            probeNextPollNotBeforeMs: probe?.nextPollNotBeforeMs ?? null,
          }
        }
        if (s.mode === 'pending-probe-retry') {
          const probePending = runtime.probePendingProtection
          if (probePending === undefined) throw new Error('Expected probePendingProtection')
          const first = yield* Effect.promise(() => probePending(new AbortController().signal, 'claim-pending-retry'))
          const second = yield* Effect.promise(() => probePending(new AbortController().signal, 'claim-pending-retry'))
          const pendingDiscoveryCallsAfterRetry = s.pendingDiscoveryCalls
          const wrongClaim = yield* Effect.promise(() => probePending(new AbortController().signal, 'claim-other'))
          return {
            mode: s.mode,
            firstProofId: first?.proof?.proofId ?? null,
            secondProofId: second?.proof?.proofId ?? null,
            wrongClaimProofId: wrongClaim?.proof?.proofId ?? null,
            pendingDiscoveryCallsAfterRetry,
            pendingDiscoveryCalls: s.pendingDiscoveryCalls,
            reservations: s.reservations,
          }
        }
        if (s.mode === 'pending-permanent-reject' || s.mode === 'pending-cancel-pair') {
          const pending = yield* Effect.promise(
            () =>
              runtime.probePendingProtection?.(new AbortController().signal, `claim-${s.mode}`) ??
              Promise.resolve(undefined),
          )
          return {
            mode: s.mode,
            reservations: s.reservations,
            pendingResult: pending ?? null,
          }
        }
        if (s.mode === 'probe-slow-cancel' || s.mode === 'probe-stale-acceptance' || s.mode === 'probe-late-request') {
          const probe = yield* Effect.promise(() =>
            runtime.probeProtection(new AbortController().signal, 'cycle-1', `claim-${s.mode}`),
          )
          return {
            mode: s.mode,
            reservations: s.reservations,
            probeNextPollNotBeforeMs: probe?.nextPollNotBeforeMs ?? null,
          }
        }
        // mode === 'probe-429': probeProtection gets 429 Retry-After=45s and MUST update shared budget!
        const probe = yield* Effect.promise(() =>
          runtime.probeProtection(new AbortController().signal, 'cycle-1', 'claim-1'),
        )
        const pollFiber = yield* Effect.promise(() =>
          runtime.poll(new AbortController().signal, { captureId: 'after-probe-429' }),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(44_999)
        const capturesBeforeBackoffEnds = s.captures
        yield* TestClock.adjust(1)
        const pollResult = yield* Fiber.join(pollFiber)
        return {
          mode: s.mode,
          probeNextPollNotBeforeMs: probe?.nextPollNotBeforeMs ?? null,
          capturesBeforeBackoffEnds,
          capturesAfterBackoff: s.captures,
          pollTag: pollResult.poll._tag,
        }
      }),
    ).pipe(
      Effect.provideService(ValkeyCache, valkeyFixture().cache),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provide(Logger.layer([])),
      Effect.provide(TestClock.layer()),
    ),
  )
  results[mode] = result
}
if (process.argv[2] === '--batch') {
  process.stdout.write(`DISPOSAL_PROBE_BATCH=${JSON.stringify(results)}\n`)
} else {
  process.stdout.write(`DISPOSAL_PROBE_RESULT=${JSON.stringify(results[modes[0]!])}\n`)
}
