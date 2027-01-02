import { strictParseOptions } from '../../schemas'
import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { describe, expect, test } from 'bun:test'

import { Deferred, Effect, Fiber, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead, type BrokerReadShape, type MarketCalendarObservation } from '../../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { Authority } from '../../execution/contracts'
import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import { makeCycleExecutionPolicy, makeCycleIdentity } from '../construction'
import { CycleState, CycleTerminalReason, type AutonomousCycle, AutonomousCycleSchema } from '../model'
import { CycleStore, CycleStoreError, type CycleStoreShape } from '../store/model'
import { makeInitialCycle } from '../store/decisions'
import { unusedEntryExpiresAt } from '../entry-admission'
import { continuousMarketHours } from '../../market-hours'
import { makeIntradayCycleDraft, selectIntradayExecutionSession } from './calendar-decisions'
import { CycleDecisionBuildError, type CycleRunContext, type EntryWindowReadiness } from './model'
import { loadPureEtfPolicy } from '../../strategy'
import { CandidateObservationStore } from '../../observe-composition/candidate-observation'
import { nextEntryWindowReadiness } from '../../observe-composition/entry-window'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { discoverAutonomousCyclePass } from './program'
import { currentUtcInstant } from '../../time'
import { retainAutonomousCyclePassObservation } from './pass-decisions'
import { RetainedAutonomousCyclePassObservationSchema } from './pass-observation'
import { DecisionReadinessReason } from './readiness'

const forbidden = () => Effect.die(new Error('unexpected discovery side effect'))
const consumedWindow = (availableAt: string): EntryWindowReadiness => ({
  reason: DecisionReadinessReason.SignalWindowObserved,
  message: 'The current entry window is already consumed',
  availableAt,
})
const policy = Result.getOrThrow(
  makeCycleExecutionPolicy({
    schemaVersion: 'bayn.autonomous-cycle-execution-policy.v3',
    strategyExecutionModelHash: '1'.repeat(64),
    warmupAfterOpenMs: 0,
    submissionCutoffBeforeCloseMs: 300_000,
  }),
)
if (policy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') throw new Error('invalid fixture policy')
const changedPolicy = Result.getOrThrow(
  makeCycleExecutionPolicy({
    schemaVersion: policy.schemaVersion,
    strategyExecutionModelHash: policy.strategyExecutionModelHash,
    warmupAfterOpenMs: 60_000,
    submissionCutoffBeforeCloseMs: 300_000,
  }),
)
if (changedPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
  throw new Error('invalid changed policy')
const context: CycleRunContext = {
  cycleBindingId: '2'.repeat(64),
  strategyName: 'jev',
  strategyProtocolHash: '3'.repeat(64),
  accountId: 'sandbox-recovery-account',
  authorityGenerationHash: '4'.repeat(64),
  executionPolicy: policy,
  nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
  buildDecision: forbidden,
  buildDecisionEvidence: forbidden,
}
const session = { date: '2026-09-18', openAt: '2026-09-18T13:30:00.000Z', closeAt: '2026-09-18T20:00:00.000Z' }
const calendar: MarketCalendarObservation = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
  source: 'alpaca-v2-calendar',
  requestedRange: { start: session.date, end: session.date },
  timeZone: 'UTC',
  sessions: [session],
  normalizedResponseHash: '5'.repeat(64),
})
const blockedAt = '2026-09-18T13:05:00.000Z'
const rearmAt = '2026-09-18T14:06:00.000Z'
const blockedCycle = (ordinal = 1, overrides: Record<string, unknown> = {}): AutonomousCycle =>
  Effect.runSync(
    Schema.decodeUnknownEffect(
      AutonomousCycleSchema,
      strictParseOptions,
    )({
      ...Result.getOrThrow(makeIntradayCycleDraft(context, calendar, session, ordinal)),
      state: CycleState.Blocked,
      bindings: {},
      stateVersion: 3,
      createdAt: '2026-09-18T13:00:00.000Z',
      updatedAt: blockedAt,
      terminalAt: blockedAt,
      terminalReason: CycleTerminalReason.ProvenanceMismatch,
      ...overrides,
    }),
  )

const fixture = (
  cycle: AutonomousCycle | null = blockedCycle(),
  observation = calendar,
  readDecisionDocument: CycleStoreShape['readDecisionDocument'] = () => Effect.succeed(Option.none()),
) => {
  const cycles = new Map<string, AutonomousCycle>(cycle === null ? [] : [[cycle.identity.cycleId, cycle]])
  let latest = cycle
  let acquisitions = 0
  const broker: BrokerReadShape = {
    account: forbidden(),
    accountConfiguration: forbidden(),
    positions: forbidden(),
    assetBySymbol: forbidden,
    orders: forbidden,
    orderById: forbidden,
    orderByClientId: forbidden,
    fillActivities: forbidden,
    feeActivities: forbidden,
    marketCalendar: () =>
      Effect.succeed({
        value: observation,
        evidence: {
          requestId: 'calendar-recovery',
          status: 200,
          contentHash: '6'.repeat(64),
          observedAt: rearmAt,
        },
      }),
  }
  const store: CycleStoreShape = {
    read: (id) => Effect.sync(() => Option.fromUndefinedOr(cycles.get(id))),
    readAuthoritySlot: () => Effect.sync(() => (latest === null ? Option.none() : Option.some(latest))),
    readDecisionDocument,
    readOldestUnfinished: forbidden,
    activate: forbidden,
    bindDecision: forbidden,
    finish: forbidden,
    block: forbidden,
    acquire: (draft, observedAt) =>
      Effect.sync(() => {
        acquisitions += 1
        const existing = cycles.get(draft.identity.cycleId)
        if (existing !== undefined) return { cycle: existing, created: false }
        latest = makeInitialCycle(draft, observedAt)
        cycles.set(latest.identity.cycleId, latest)
        return { cycle: latest, created: true }
      }),
  }
  const run = (candidate = context, at = rearmAt) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        return yield* discoverAutonomousCyclePass(candidate)
      }).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CycleStore, store),
        Effect.provide(TestClock.layer()),
      ),
    )
  return { run, broker, store, cycles, acquisitions: () => acquisitions }
}

describe('unbound pre-submission cycle recovery', () => {
  test('keeps an expired Pure ETF lease terminal through 28 early wakes and admits at the checkpoint', async () => {
    const prior = blockedCycle(7, {
      createdAt: '2026-09-18T14:00:03.000Z',
      updatedAt: '2026-09-18T14:01:03.000Z',
      terminalAt: '2026-09-18T14:01:03.000Z',
      terminalReason: CycleTerminalReason.UnusedEntryExpired,
    })
    const alpha = Result.getOrThrow(loadPureEtfPolicy())
    const candidate: CycleRunContext = {
      ...context,
      nextEntryWindowReadiness: (cycleId, window) =>
        nextEntryWindowReadiness(cycleId, alpha.sharedProtocol, window, alpha).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: forbidden,
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.mapError(
            (cause) => new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause }),
          ),
        ),
    }
    const f = fixture(prior)
    for (let minute = 2; minute < 30; minute += 1) {
      const deferred = await f.run(candidate, `2026-09-18T14:${String(minute).padStart(2, '0')}:03.000Z`)
      expect(deferred).toMatchObject({
        outcome: 'ALREADY_TERMINAL',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate, availableAt: '2026-09-18T14:30:02.000Z' },
      })
      const retained = retainAutonomousCyclePassObservation({
        outcome: 'SUCCEEDED',
        result: deferred,
        observedAt: deferred.observedAt,
      })
      expect(Schema.decodeUnknownSync(RetainedAutonomousCyclePassObservationSchema)(retained)).toMatchObject({
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
    expect(f.acquisitions()).toBe(0)
    expect(f.cycles.get(prior.identity.cycleId)).toEqual(prior)
    expect(unusedEntryExpiresAt(prior)).toBe(Date.parse('2026-09-18T14:01:03.000Z'))
    const acquired = await f.run(candidate, '2026-09-18T14:30:02.000Z')
    expect(acquired.outcome).toBe('ACQUIRED')
    if (acquired.outcome !== 'ACQUIRED') throw new Error('checkpoint did not admit its successor')
    expect(f.acquisitions()).toBe(1)
    expect(unusedEntryExpiresAt(acquired.receipt.cycle)).toBe(Date.parse('2026-09-18T14:31:02.000Z'))
  })

  test('defers an expired successor until its next unconsumed source window without spending the new lease', async () => {
    const prior = blockedCycle(7, {
      createdAt: '2026-09-18T14:43:11.612Z',
      updatedAt: '2026-09-18T14:44:13.040Z',
      terminalAt: '2026-09-18T14:44:13.040Z',
      terminalReason: CycleTerminalReason.UnusedEntryExpired,
    })
    const dueAt = '2026-09-18T14:45:02.000Z'
    const reads: (string | undefined)[] = []
    const candidate = {
      ...context,
      nextEntryWindowReadiness: (cycleId: string | undefined) =>
        Effect.sync(() => {
          reads.push(cycleId)
          return Option.some(consumedWindow(dueAt))
        }),
    }
    const f = fixture(prior)
    const deferred = await f.run(candidate, '2026-09-18T14:44:13.236Z')
    expect(deferred).toMatchObject({
      outcome: 'ALREADY_TERMINAL',
      cycle: prior,
      readiness: { reason: DecisionReadinessReason.SignalWindowObserved, availableAt: dueAt },
    })
    expect(f.acquisitions()).toBe(0)
    expect(reads).toEqual([prior.identity.cycleId])
    expect(unusedEntryExpiresAt(prior)).toBe(Date.parse('2026-09-18T14:44:11.612Z'))
    const acquired = await f.run(candidate, dueAt)
    expect(acquired.outcome).toBe('ACQUIRED')
    if (acquired.outcome !== 'ACQUIRED') throw new Error('next source window did not admit its successor')
    expect(acquired.receipt.cycle.identity.entryAttemptOrdinal).toBe(8)
    expect(acquired.receipt.cycle.createdAt).toBe(dueAt)
    expect(unusedEntryExpiresAt(acquired.receipt.cycle)).toBe(Date.parse('2026-09-18T14:46:02.000Z'))
    expect(f.cycles.get(prior.identity.cycleId)).toEqual(prior)
    expect(f.acquisitions()).toBe(1)
  })

  test.each([undefined, rearmAt, '2026-09-18T14:05:02.000Z'])(
    'admits a successor when its source window is unconsumed: %s',
    async (dueAt) => {
      let reads = 0
      const f = fixture()
      const result = await f.run({
        ...context,
        nextEntryWindowReadiness: () =>
          Effect.sync(() => {
            reads += 1
            return Option.map(Option.fromUndefinedOr(dueAt), consumedWindow)
          }),
      })
      expect(result.outcome).toBe('ACQUIRED')
      expect(reads).toBe(1)
      expect(f.acquisitions()).toBe(1)
    },
  )

  test('does not defer or reset an already acquired lease', async () => {
    const prior = makeInitialCycle(Result.getOrThrow(makeIntradayCycleDraft(context, calendar, session)), rearmAt)
    const f = fixture(prior)
    expect(await f.run({ ...context, nextEntryWindowReadiness: forbidden })).toMatchObject({
      outcome: 'ALREADY_ACQUIRED',
      cycle: prior,
    })
    expect(f.acquisitions()).toBe(0)
    expect(unusedEntryExpiresAt(prior)).toBe(Date.parse(rearmAt) + 60_000)
  })

  test.each([
    ['protocol', { ...context, strategyProtocolHash: '9'.repeat(64) }],
    ['mandate', { ...context, cycleBindingId: '9'.repeat(64) }],
    ['account', { ...context, accountId: 'another-sandbox-account' }],
    ['policy', { ...context, executionPolicy: changedPolicy }],
  ] as const)('does not inherit consumed windows from a completed cycle with changed %s', async (_name, candidate) => {
    const { terminalReason: _, ...prior } = blockedCycle()
    const f = fixture({ ...prior, state: CycleState.Completed })
    const reads: (string | undefined)[] = []
    const result = await f.run({
      ...candidate,
      nextEntryWindowReadiness: (cycleId) =>
        Effect.sync(() => {
          reads.push(cycleId)
          return Option.none()
        }),
    })
    expect(result.outcome).toBe('ACQUIRED')
    expect(reads).toEqual([undefined])
    expect(f.acquisitions()).toBe(1)
  })

  test('does not inherit a completed entry window across changed exchange-calendar evidence', async () => {
    const { terminalReason: _, ...prior } = blockedCycle()
    const f = fixture(
      { ...prior, state: CycleState.Completed },
      withProviderSessions({ ...calendar, sessions: [{ ...session, closeAt: '2026-09-18T19:00:00.000Z' }] }),
    )
    const reads: (string | undefined)[] = []
    const result = await f.run({
      ...context,
      nextEntryWindowReadiness: (cycleId) =>
        Effect.sync(() => {
          reads.push(cycleId)
          return Option.none()
        }),
    })
    expect(result.outcome).toBe('ACQUIRED')
    expect(reads).toEqual([undefined])
    expect(f.acquisitions()).toBe(1)
  })

  test('defers mismatched-lineage opening rollover at 09:31:02 to 09:32:01 without inheriting prior consumption', async () => {
    const { terminalReason: _, ...prior } = blockedCycle(1, {
      createdAt: '2026-09-18T13:00:00.000Z',
      updatedAt: '2026-09-18T13:05:00.000Z',
      terminalAt: '2026-09-18T13:05:00.000Z',
    })
    const f = fixture({ ...prior, state: CycleState.Completed })
    const reads: (string | undefined)[] = []
    const candidate: CycleRunContext = {
      ...context,
      strategyProtocolHash: '9'.repeat(64),
      nextEntryWindowReadiness: (cycleId, window) => {
        reads.push(cycleId)
        return nextEntryWindowReadiness(cycleId, candidateJevProtocolV60Document, window).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: forbidden,
            latestJevWindowEnd: forbidden,
          }),
          Effect.mapError(
            (cause) => new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause }),
          ),
        )
      },
    }
    const deferred = await f.run(candidate, '2026-09-18T13:31:02.000Z')
    expect(deferred).toMatchObject({
      outcome: 'WINDOW_CLOSED',
      observedAt: '2026-09-18T13:31:02.000Z',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: '2026-09-18T13:32:01.000Z',
      },
    })
    expect(reads).toEqual([undefined])
    expect(f.acquisitions()).toBe(0)

    const acquired = await f.run(candidate, '2026-09-18T13:32:01.000Z')
    expect(acquired.outcome).toBe('ACQUIRED')
    expect(reads).toEqual([undefined, undefined])
    expect(f.acquisitions()).toBe(1)
  })

  test.each(['2026-09-18T19:55:00.000Z', '2026-09-18T19:55:02.000Z'])(
    'rechecks the unchanged exchange cutoff before admitting a source window due at %s',
    async (dueAt) => {
      const prior = blockedCycle(7, {
        createdAt: '2026-09-18T19:53:11.612Z',
        updatedAt: '2026-09-18T19:54:13.040Z',
        terminalAt: '2026-09-18T19:54:13.040Z',
        terminalReason: CycleTerminalReason.UnusedEntryExpired,
      })
      const f = fixture(prior)
      const candidate = {
        ...context,
        nextEntryWindowReadiness: () => Effect.succeed(Option.some(consumedWindow(dueAt))),
      }
      expect(await f.run(candidate, '2026-09-18T19:54:13.236Z')).toMatchObject({
        outcome: 'ALREADY_TERMINAL',
        readiness: { availableAt: dueAt },
      })
      expect((await f.run(candidate, dueAt)).outcome).toBe('WINDOW_CLOSED')
      expect(f.acquisitions()).toBe(0)
      expect(f.cycles.get(prior.identity.cycleId)).toEqual(prior)
    },
  )

  test('fails closed before acquisition when durable entry consumption is unavailable', async () => {
    const f = fixture()
    const failure = await f
      .run({
        ...context,
        nextEntryWindowReadiness: () =>
          Effect.fail(new CycleDecisionBuildError({ failure: 'store', message: 'entry consumption read failed' })),
      })
      .catch((cause: unknown) => cause)
    expect(failure).toMatchObject({ operation: 'build-decision', failure: 'store' })
    expect(f.acquisitions()).toBe(0)
    expect(f.cycles.size).toBe(1)
  })

  test('retains the original admission clock and actual calendar arrival through a closed-window read', async () => {
    const f = fixture(null)
    const start = '2026-09-18T13:30:00.000Z'
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(start))
        const entered = yield* Deferred.make<void>()
        const attempt = yield* discoverAutonomousCyclePass(context).pipe(
          Effect.provideService(BrokerRead, {
            ...f.broker,
            marketCalendar: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined)
                yield* Effect.sleep(3500)
                return {
                  value: calendar,
                  evidence: {
                    requestId: 'delayed-calendar',
                    status: 200,
                    contentHash: '6'.repeat(64),
                    observedAt: yield* currentUtcInstant,
                  },
                }
              }),
          }),
          Effect.provideService(CycleStore, f.store),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(entered)
        yield* TestClock.adjust(3500)
        return yield* Fiber.join(attempt)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(result.outcome).toBe('WINDOW_CLOSED')
    if (result.outcome !== 'WINDOW_CLOSED') throw new Error('Expected closed entry window')
    expect(result.observedAt).toBe(start)
    expect(result.closedEntryWindow?.calendarRead.observedAt).toBe('2026-09-18T13:30:03.500Z')
    expect(result.closedEntryWindow?.decidedAt).toBe('2026-09-18T13:30:03.500Z')
    const retained = retainAutonomousCyclePassObservation({
      outcome: 'SUCCEEDED',
      observedAt: '2026-09-18T13:30:03.501Z',
      result,
    })
    expect(Schema.is(RetainedAutonomousCyclePassObservationSchema)(retained)).toBe(true)
    expect(retained).toMatchObject({
      closedEntryWindow: {
        evaluatedAt: start,
        accountId: context.accountId,
        authorityGenerationHash: context.authorityGenerationHash,
        calendar,
      },
    })
    expect(f.acquisitions()).toBe(0)
  })

  test.each([
    BrokerReadErrorKind.Timeout,
    BrokerReadErrorKind.Transport,
    BrokerReadErrorKind.RateLimited,
    BrokerReadErrorKind.Server,
  ])('retains an equity calendar outage without admitting crypto: %s', async (kind) => {
    const input = fixture(null)
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(rearmAt))
        return yield* discoverAutonomousCyclePass(context).pipe(Effect.flip)
      }).pipe(
        Effect.provideService(BrokerRead, {
          ...input.broker,
          marketCalendar: () =>
            Effect.fail(
              new BrokerReadError({
                operation: 'market-calendar',
                kind,
                retryable: true,
                message: 'Calendar unavailable',
              }),
            ),
        }),
        Effect.provideService(CycleStore, input.store),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(result).toMatchObject({ operation: 'market-calendar', failure: 'calendar-read', cause: { kind } })
    expect(input.acquisitions()).toBe(0)
  })

  test.each([
    BrokerReadErrorKind.Authentication,
    BrokerReadErrorKind.Forbidden,
    BrokerReadErrorKind.InvalidResponse,
    BrokerReadErrorKind.AccountMismatch,
  ])('retains fatal equity calendar failures without admitting either market: %s', async (kind) => {
    const input = fixture(null)
    const failure = await Effect.runPromise(
      discoverAutonomousCyclePass(context).pipe(
        Effect.provideService(BrokerRead, {
          ...input.broker,
          marketCalendar: () =>
            Effect.fail(
              new BrokerReadError({
                operation: 'market-calendar',
                kind,
                retryable: false,
                message: 'Invalid calendar authority',
              }),
            ),
        }),
        Effect.provideService(CycleStore, input.store),
        Effect.flip,
      ),
    )
    expect(failure).toMatchObject({ operation: 'market-calendar', failure: 'calendar-read', cause: { kind } })
    expect(input.acquisitions()).toBe(0)
  })

  test('cancels a stalled equity calendar read at its original deadline without admitting crypto', async () => {
    const input = fixture(null)
    let canceled = false
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(rearmAt))
        const entered = yield* Deferred.make<void>()
        const attempt = yield* discoverAutonomousCyclePass(context).pipe(
          Effect.provideService(BrokerRead, {
            ...input.broker,
            marketCalendar: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    canceled = true
                  }),
                ),
              ),
          }),
          Effect.provideService(CycleStore, input.store),
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(entered)
        yield* TestClock.adjust(5_000)
        return yield* Fiber.join(attempt)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(canceled).toBe(true)
    expect(result).toMatchObject({
      operation: 'market-calendar',
      failure: 'calendar-read',
      cause: { kind: BrokerReadErrorKind.Timeout },
    })
    expect(input.acquisitions()).toBe(0)
  })

  test.each([
    { at: '2026-09-18T13:29:59.999Z', equityReady: false },
    { at: '2026-09-18T13:30:00.000Z', equityReady: false },
    { at: '2026-09-18T13:30:59.999Z', equityReady: false },
    { at: '2026-09-18T13:31:01.999Z', equityReady: false },
    { at: '2026-09-18T13:31:02.000Z', equityReady: true },
  ])('starts the equity entry lease only when a completed minute can be observed: $at', async ({ at, equityReady }) => {
    const result = await fixture(null).run(context, at)
    if (!equityReady) {
      expect(result.outcome).toBe('WINDOW_CLOSED')
      return
    }
    expect(result.outcome).toBe('ACQUIRED')
    if (result.outcome !== 'ACQUIRED') throw new Error('entry cycle not acquired')
    expect(result.receipt.cycle.window.executionCalendarSchemaVersion).toBe(
      'bayn.alpaca-market-calendar-observation.v2',
    )
    expect(unusedEntryExpiresAt(result.receipt.cycle)).toBe(Date.parse(at) + 60_000)
  })

  test('starts only equity after a settled historical crypto attempt', async () => {
    const createdAt = '2026-09-18T13:28:00.000Z'
    const previousSession = selectIntradayExecutionSession(continuousMarketHours, policy, createdAt)
    if (previousSession === undefined) throw new Error('continuous fixture session missing')
    const previous = makeInitialCycle(
      Result.getOrThrow(makeIntradayCycleDraft(context, continuousMarketHours, previousSession, 2)),
      createdAt,
    )
    const result = await fixture({
      ...previous,
      state: CycleState.NoTrade,
      bindings: { snapshotId: '7'.repeat(64), decisionHash: '8'.repeat(64) },
      stateVersion: 4,
      updatedAt: '2026-09-18T13:28:05.000Z',
      terminalAt: '2026-09-18T13:28:05.000Z',
    }).run(context, '2026-09-18T13:31:02.000Z')
    expect(result).toMatchObject({
      outcome: 'ACQUIRED',
      receipt: {
        cycle: {
          identity: { entryAttemptOrdinal: 3 },
          window: { executionCalendarSchemaVersion: 'bayn.alpaca-market-calendar-observation.v2' },
        },
      },
    })
  })

  test('completed attempts remain in the equity market regardless of ordinal parity', async () => {
    const { terminalReason: _, ...prior } = blockedCycle(1, {
      bindings: { snapshotId: '7'.repeat(64), decisionHash: '8'.repeat(64) },
      terminalAt: '2026-09-18T14:05:00.000Z',
      updatedAt: '2026-09-18T14:05:00.000Z',
    })
    const result = await fixture({ ...prior, state: CycleState.Completed }).run()
    expect(result).toMatchObject({
      outcome: 'ACQUIRED',
      receipt: {
        cycle: {
          identity: { entryAttemptOrdinal: 2 },
          window: { executionCalendarSchemaVersion: 'bayn.alpaca-market-calendar-observation.v2' },
        },
      },
    })
  })

  test('rejects constructing a retired strategy cycle under the current execution contract', () => {
    const current = Result.getOrThrow(makeIntradayCycleDraft(context, calendar, session))
    const { cycleId: _id, schemaVersion: _schema, entryAttemptOrdinal: _ordinal, ...material } = current.identity
    expect(
      Result.isFailure(
        makeCycleIdentity({
          ...material,
          schemaVersion: 'bayn.autonomous-cycle-identity.v3',
          strategyName: 'intraday-momentum',
        }),
      ),
    ).toBe(true)
  })

  test('acquires a distinct same-session successor without changing the blocked historical cycle', async () => {
    const prior = blockedCycle()
    const f = fixture(prior)
    const result = await f.run()
    expect(result.outcome).toBe('ACQUIRED')
    if (result.outcome !== 'ACQUIRED') throw new Error('successor not acquired')
    expect(result.receipt.cycle.identity).toMatchObject({ entryAttemptOrdinal: 2, executionSessionDate: session.date })
    expect(result.receipt.cycle.identity.cycleId).not.toBe(prior.identity.cycleId)
    expect(result.receipt.cycle.bindings).toEqual({})
    expect(result.receipt.cycle.window.executionCalendarSchemaVersion).toBe(
      'bayn.alpaca-market-calendar-observation.v2',
    )
    expect(f.cycles.get(prior.identity.cycleId)).toEqual(prior)
    expect((await f.run()).outcome).toBe('ALREADY_ACQUIRED')
    expect(f.acquisitions()).toBe(1)
  })

  test('recovers later untouched ordinals without reusing the first attempt identity', async () => {
    const result = await fixture(blockedCycle(3)).run()
    expect(result.outcome).toBe('ACQUIRED')
    if (result.outcome !== 'ACQUIRED') throw new Error('successor not acquired')
    expect(result.receipt.cycle.identity).toMatchObject({ entryAttemptOrdinal: 4 })
  })

  test('keeps equity closed before its first usable bar and at its entry cutoff without switching to crypto', async () => {
    const f = fixture()
    expect((await f.run(context, '2026-09-18T13:05:59.999Z')).outcome).toBe('WINDOW_CLOSED')
    expect((await f.run(context, '2026-09-18T19:55:00.000Z')).outcome).toBe('WINDOW_CLOSED')
    expect(f.acquisitions()).toBe(0)
  })

  test('cannot recover without current execution authority', async () => {
    const { authorityGenerationHash: _, ...observe } = context
    const f = fixture()
    expect((await f.run(observe)).outcome).toBe('ALREADY_TERMINAL')
    expect(f.acquisitions()).toBe(0)
  })

  for (const reason of Object.values(CycleTerminalReason).filter((r) => r !== CycleTerminalReason.ProvenanceMismatch)) {
    test(`does not bypass ${reason}`, async () => {
      const f = fixture(blockedCycle(1, { terminalReason: reason }))
      expect((await f.run()).outcome).toBe('ALREADY_TERMINAL')
      expect(f.acquisitions()).toBe(0)
    })
  }

  for (const bindings of [
    { snapshotId: '7'.repeat(64) },
    { snapshotId: '7'.repeat(64), decisionHash: '8'.repeat(64) },
  ]) {
    test(`does not reinterpret a cycle with existing ${bindings.decisionHash ? 'decision' : 'snapshot'} evidence`, async () => {
      const f = fixture(blockedCycle(1, { bindings }))
      expect((await f.run()).outcome).toBe('ALREADY_TERMINAL')
      expect(f.acquisitions()).toBe(0)
    })
  }

  for (const [name, candidate] of [
    ['protocol', { ...context, strategyProtocolHash: '9'.repeat(64) }],
    ['mandate', { ...context, cycleBindingId: '9'.repeat(64) }],
    ['account', { ...context, accountId: 'another-sandbox-account' }],
    ['policy', { ...context, executionPolicy: changedPolicy }],
  ] as const) {
    test(`does not replace changed immutable ${name}`, async () => {
      const f = fixture()
      expect((await f.run(candidate)).outcome).toBe('ALREADY_TERMINAL')
      expect(f.acquisitions()).toBe(0)
    })
  }

  test('rejects changed exchange-calendar evidence', async () => {
    const f = fixture(
      blockedCycle(2),
      withProviderSessions({ ...calendar, sessions: [{ ...session, closeAt: '2026-09-18T19:00:00.000Z' }] }),
    )
    expect((await f.run()).outcome).toBe('ALREADY_TERMINAL')
    expect(f.acquisitions()).toBe(0)
  })

  test('does not reinterpret a provenance block applied at or after submission open', async () => {
    const f = fixture(blockedCycle(1, { terminalAt: session.openAt, updatedAt: session.openAt }))
    expect((await f.run(context, '2026-09-18T13:31:02.000Z')).outcome).toBe('ALREADY_TERMINAL')
    expect(f.acquisitions()).toBe(0)
  })

  test('a failed evidence read cannot be treated as an absent decision', async () => {
    const f = fixture(blockedCycle(), calendar, () =>
      Effect.fail(
        new CycleStoreError({
          operation: 'read-decision-document',
          failure: 'query',
          message: 'fixture read unavailable',
        }),
      ),
    )
    const failure = await f.run().catch((cause: unknown) => cause)
    expect(failure).toMatchObject({ operation: 'read-authority-slot', failure: 'store' })
    expect(f.acquisitions()).toBe(0)
  })

  test('overlaps authority slot read and market calendar read concurrently', async () => {
    const f = fixture(null)
    let inFlight = 0
    let maxInFlight = 0
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(rearmAt))
        const fiber = yield* discoverAutonomousCyclePass(context).pipe(
          Effect.provideService(BrokerRead, {
            ...f.broker,
            marketCalendar: () =>
              Effect.suspend(() => {
                inFlight += 1
                maxInFlight = Math.max(maxInFlight, inFlight)
                return Effect.sleep(120).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      inFlight -= 1
                      return {
                        value: calendar,
                        evidence: {
                          requestId: 'calendar-parallel',
                          status: 200,
                          contentHash: '6'.repeat(64),
                          observedAt: rearmAt,
                        },
                      }
                    }),
                  ),
                )
              }),
          }),
          Effect.provideService(CycleStore, {
            ...f.store,
            readAuthoritySlot: () =>
              Effect.suspend(() => {
                inFlight += 1
                maxInFlight = Math.max(maxInFlight, inFlight)
                return Effect.sleep(40).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      inFlight -= 1
                      return Option.none()
                    }),
                  ),
                )
              }),
          }),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(120)
        return yield* Fiber.join(fiber)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(maxInFlight).toBe(2)
    expect(result.outcome).toBe('ACQUIRED')
  })

  test('same-generation blocked bound cycle rearms with SIGNAL_WINDOW_OBSERVED readiness only when hook proves eligibility', async () => {
    const decisionHash = '8'.repeat(64)
    const prior = blockedCycle(1, {
      terminalReason: CycleTerminalReason.Risk,
      bindings: { snapshotId: '7'.repeat(64), decisionHash },
      terminalAt: '2026-09-18T14:05:00.000Z',
      updatedAt: '2026-09-18T14:05:00.000Z',
    })
    const sameGenerationDoc = {
      mode: Authority.Execution,
      contentHash: decisionHash,
      bindings: { authorityGenerationHash: context.authorityGenerationHash },
    } as unknown as CycleDecisionDocument
    const dueAt = '2026-09-18T14:07:02.000Z'
    const readDoc: CycleStoreShape['readDecisionDocument'] = () => Effect.succeed(Option.some(sameGenerationDoc))

    // Without hook (or when hook returns false), same-generation blocked bound cycle fails closed with no readiness.
    const defaultResult = await fixture(prior, calendar, readDoc).run({
      ...context,
      nextEntryWindowReadiness: () => Effect.succeed(Option.some(consumedWindow(dueAt))),
    })
    expect(defaultResult).toEqual({ outcome: 'ALREADY_TERMINAL', observedAt: rearmAt, cycle: prior })

    const deniedResult = await fixture(prior, calendar, readDoc).run({
      ...context,
      nextEntryWindowReadiness: () => Effect.succeed(Option.some(consumedWindow(dueAt))),
      canRearmSameGenerationBlockedCycle: () => Effect.succeed(false),
    })
    expect(deniedResult).toEqual({ outcome: 'ALREADY_TERMINAL', observedAt: rearmAt, cycle: prior })

    // When hook proves zero-exposure expiry eligibility, consumed window returns ALREADY_TERMINAL + readiness...
    const waitingResult = await fixture(prior, calendar, readDoc).run({
      ...context,
      nextEntryWindowReadiness: () => Effect.succeed(Option.some(consumedWindow(dueAt))),
      canRearmSameGenerationBlockedCycle: () => Effect.succeed(true),
    })
    expect(waitingResult).toEqual({
      outcome: 'ALREADY_TERMINAL',
      observedAt: rearmAt,
      cycle: prior,
      readiness: consumedWindow(dueAt),
    })

    // ...and once the next entry window opens, successor ordinal 2 is acquired on the same authority generation.
    const acquiredResult = await fixture(prior, calendar, readDoc).run({
      ...context,
      nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
      canRearmSameGenerationBlockedCycle: () => Effect.succeed(true),
    })
    expect(acquiredResult).toMatchObject({
      outcome: 'ACQUIRED',
      receipt: { cycle: { identity: { entryAttemptOrdinal: 2 } } },
    })
  })
})
