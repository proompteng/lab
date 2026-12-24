import { expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { operationalError } from '../errors'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV59Document, retainedMorningV59Document } from '../jev/protocol'
import { loadPureEtfPolicy } from '../strategy'
import { IsoDateSchema } from '../schemas'
import { CandidateObservationStore } from './candidate-observation'
import { nextEntryWindowReadiness, nextJevEntryWindowDueAt } from './entry-window'

const policy = Result.getOrThrow(loadPureEtfPolicy())
const calendar = (date: typeof IsoDateSchema.Type, close = '16:00') =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult([{ session_open: '0400', session_close: '2000', date, open: '09:30', close }], {
        start: date,
        end: date,
      }),
    ),
  )
const checkpointReadiness = (observedAt: string, consumed?: string, close = '16:00') =>
  nextEntryWindowReadiness(
    'expired-cycle',
    policy.sharedProtocol,
    {
      calendar: calendar(Schema.decodeUnknownSync(IsoDateSchema)(observedAt.slice(0, 10)), close),
      sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(observedAt.slice(0, 10)),
      observedAt,
    },
    policy,
  ).pipe(
    Effect.provideService(CandidateObservationStore, {
      record: () => Effect.die('entry admission must never record market observations'),
      latestJevWindowEnd: () => Effect.succeed(Option.fromUndefinedOr(consumed)),
    }),
  )

test('distinguishes a closed Jev entry window from a scan with no candidates', async () => {
  const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-12-21')
  const check = (
    observedAt: string,
    protocol: typeof candidateJevProtocolV59Document | typeof retainedMorningV59Document = retainedMorningV59Document,
  ) =>
    Effect.runPromise(
      nextEntryWindowReadiness('terminal-cycle', protocol, {
        sessionDate,
        observedAt,
        calendar: calendar(sessionDate),
      }).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('closed windows cannot create observations'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
      ),
    )
  expect(Option.isNone(await check('2026-12-21T17:31:01.000Z'))).toBe(true)
  expect(Option.getOrThrow(await check('2026-12-21T17:35:59.999Z'))).toMatchObject({
    reason: DecisionReadinessReason.EntryWindowClosed,
    availableAt: '2026-12-21T20:55:00.000Z',
  })
  expect(Option.isNone(await check('2026-12-21T19:31:01.000Z', candidateJevProtocolV59Document))).toBe(true)
  expect(Option.getOrThrow(await check('2026-12-21T17:36:00.000Z'))).toMatchObject({
    reason: DecisionReadinessReason.EntryWindowClosed,
    availableAt: '2026-12-21T20:55:00.000Z',
  })
})

test('Xenon gates non-decision minutes to the next scheduled checkpoint while preserving grace and early closes', async () => {
  const regularDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-12-23')
  const earlyDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-12-24')
  const checkXenon = (
    sessionDate: typeof IsoDateSchema.Type,
    observedAt: string,
    close: '16:00' | '13:00',
    consumed?: string,
    protocol:
      | typeof candidateJevProtocolV59Document
      | typeof retainedMorningV59Document = candidateJevProtocolV59Document,
  ) =>
    Effect.runPromise(
      nextEntryWindowReadiness('xenon-cycle', protocol, {
        sessionDate,
        observedAt,
        calendar: calendar(sessionDate, close),
      }).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('xenon checkpoint gate must not write observations'),
          latestJevWindowEnd: () => Effect.succeed(Option.fromUndefinedOr(consumed)),
        }),
      ),
    )

  // Non-decision minutes jump cleanly to the next checkpoint (minute 3 -> 29, 31 -> 45, 48 -> 60).
  expect(Option.getOrThrow(await checkXenon(regularDate, '2026-12-23T14:35:01.000Z', '16:00'))).toMatchObject({
    reason: DecisionReadinessReason.NoEligibleCandidate,
    availableAt: '2026-12-23T15:00:01.000Z',
  })
  expect(Option.getOrThrow(await checkXenon(regularDate, '2026-12-23T15:03:01.000Z', '16:00'))).toMatchObject({
    reason: DecisionReadinessReason.NoEligibleCandidate,
    availableAt: '2026-12-23T15:16:01.000Z',
  })
  expect(Option.getOrThrow(await checkXenon(regularDate, '2026-12-23T15:19:01.000Z', '16:00'))).toMatchObject({
    reason: DecisionReadinessReason.NoEligibleCandidate,
    availableAt: '2026-12-23T15:31:01.000Z',
  })
  // After the last rolling grace minute (minute 317 -> 19:48), wait for the close cutoff.
  expect(Option.getOrThrow(await checkXenon(regularDate, '2026-12-23T19:49:01.000Z', '16:00'))).toMatchObject({
    reason: DecisionReadinessReason.EntryWindowClosed,
    availableAt: '2026-12-23T20:55:00.000Z',
  })
  // Unconsumed grace minutes remain admitted.
  for (const at of [
    '2026-12-23T14:33:01.000Z',
    '2026-12-23T14:34:01.000Z',
    '2026-12-23T15:01:01.000Z',
    '2026-12-23T15:02:01.000Z',
    '2026-12-23T15:17:01.000Z',
    '2026-12-23T15:18:01.000Z',
  ]) {
    expect(Option.isNone(await checkXenon(regularDate, at, '16:00'))).toBe(true)
  }
  // Consumed checkpoint whose next minute IS a grace minute reports SignalWindowObserved.
  expect(
    Option.getOrThrow(await checkXenon(regularDate, '2026-12-23T15:16:05.000Z', '16:00', '2026-12-23T15:16:00.000Z')),
  ).toMatchObject({
    reason: DecisionReadinessReason.SignalWindowObserved,
    availableAt: '2026-12-23T15:17:01.000Z',
  })
  // Early close (2026-12-24, 13:00 ET = 210m): minute 167 (17:18Z) is last grace; minute 168 closes.
  expect(Option.isNone(await checkXenon(earlyDate, '2026-12-24T17:18:01.000Z', '13:00'))).toBe(true)
  expect(Option.getOrThrow(await checkXenon(earlyDate, '2026-12-24T17:19:01.000Z', '13:00'))).toMatchObject({
    reason: DecisionReadinessReason.EntryWindowClosed,
    availableAt: '2026-12-24T17:55:00.000Z',
  })
})

test.each([
  ['2026-11-30T14:32:03.000Z', undefined, '16:00', '2026-11-30T15:00:02.000Z'],
  ['2026-11-30T18:18:03.000Z', undefined, '16:00', '2026-11-30T18:30:02.000Z'],
  ['2026-11-30T18:30:10.000Z', '2026-11-30T18:30:00.000Z', '16:00', '2026-11-30T19:00:02.000Z'],
  ['2026-11-30T20:00:10.000Z', '2026-11-30T20:00:00.000Z', '16:00', '2026-11-30T20:55:00.000Z'],
  ['2026-11-30T20:02:03.000Z', undefined, '16:00', '2026-11-30T20:55:00.000Z'],
  ['2026-11-27T17:31:03.000Z', undefined, '13:00', '2026-11-27T17:55:00.000Z'],
] as const)(
  'waits for the strategy checkpoint before admitting a successor at %s',
  async (observedAt, consumed, close, availableAt) => {
    const readiness = await Effect.runPromise(checkpointReadiness(observedAt, consumed, close))
    expect(Option.getOrThrow(readiness)).toMatchObject({
      reason: DecisionReadinessReason.NoEligibleCandidate,
      availableAt,
    })
  },
)

test('admits an unconsumed checkpoint at its decision delay and preserves late-arrival validation for the decision', async () => {
  const readiness = await Effect.runPromise(checkpointReadiness('2026-11-30T18:30:02.000Z'))
  expect(Option.isNone(readiness)).toBe(true)
})

test('checks the current checkpoint while a prior consumed window remains in storage', async () => {
  const readiness = await Effect.runPromise(checkpointReadiness('2026-11-30T19:00:02.000Z', '2026-11-30T18:30:00.000Z'))
  expect(Option.getOrThrow(readiness).availableAt).toBe('2026-11-30T18:31:02.000Z')
})

test('uses durable ENTRY consumption and the current protocol decision delay', async () => {
  const decisionDelaySeconds = 2
  const reads: { readonly cycleId: string; readonly purpose: JevPurpose }[] = []
  const due = await Effect.runPromise(
    nextJevEntryWindowDueAt('prior-terminal-cycle', { decisionDelaySeconds }).pipe(
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.die('successor discovery must not record a new observation'),
        latestJevWindowEnd: (input) =>
          Effect.sync(() => {
            reads.push(input)
            return Option.some('2026-11-19T20:44:00.000Z')
          }),
      }),
    ),
  )
  expect(reads).toEqual([{ cycleId: 'prior-terminal-cycle', purpose: JevPurpose.Entry }])
  expect(Option.getOrThrow(due)).toBe('2026-11-19T20:45:02.000Z')
})

test('does not invent a source boundary without a retained entry observation', async () => {
  const due = await Effect.runPromise(
    nextJevEntryWindowDueAt('unconsumed-cycle', { decisionDelaySeconds: 2 }).pipe(
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.die('unexpected observation write'),
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }),
    ),
  )
  expect(Option.isNone(due)).toBe(true)
})

test('a failed consumption read remains a failure rather than an absent observation', async () => {
  const failure = operationalError({
    component: 'database',
    operation: 'candidate-observation',
    message: 'read unavailable',
  })
  const result = await Effect.runPromise(
    nextJevEntryWindowDueAt('prior-terminal-cycle', { decisionDelaySeconds: 2 }).pipe(
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.die('unexpected observation write'),
        latestJevWindowEnd: () => Effect.fail(failure),
      }),
      Effect.flip,
    ),
  )
  expect(result).toBe(failure)
})
