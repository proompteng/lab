import { blockedTargetPlanReasons } from '../../target-planner/index'
import { cycleTerminalReasonForBlockedTargetPlan } from '../recovery-decisions'
import { unusedEntryExpiresAt } from '../entry-admission'
import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Option, Redacted, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import type { Statement } from 'effect/sql/Statement'

import { BrokerRead, type BrokerReadShape } from '../../broker/alpaca/model'
import { discoverAutonomousCyclePass } from '../runner/program'
import { DecisionReadinessReason } from '../runner/readiness'
import { selectCycleRecovery } from '../runner/recovery-selection'

import { CycleState, CycleTerminalReason, type CycleDraft } from '../model'
import {
  makeCycleDraft,
  makeCycleExecutionPolicyFromModel,
  makeCycleIdentity,
  makeExecutionCalendarObservation,
  makeIntradayCycleWindow,
} from '../construction'
import { PostgresClientLive } from '../../db/postgres-client'
import { postgresMigrations } from '../../db/postgres-migrations'
import { Authority, KillState } from '../../execution/contracts'
import { WriterFence, WriterFenceLive } from '../../execution/writer-fence'
import {
  executionActivationExpiredRestrictionReason,
  legacyExecutionActivationExpiredRestrictionReason,
} from '../../execution/mandate'
import { BlockedCycleIntentStore } from '../../execution/intents/blocked-cycle'
import { BlockedCycleIntentStoreLive } from '../../execution/intents/blocked-cycle-postgres'
import { canonicalHashV1Result } from '../../hash'
import type { ExecutionDecisionDocument } from '../../shadow-decision-contract'
import { intradayMomentumExecutionModel } from '../../strategy/intraday-momentum/protocol'
import { candidateJevProtocolV61Identity } from '../../jev/protocol'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../../testing/runtime-fixtures'
import { CycleStore } from './model'
import { CycleStoreLive, withWriterFenceCycleStore } from './postgres'
import { makeCycleQueries } from './queries'
import { DecisionEvidenceMismatch } from './model'
import { makeAuthorityPostgres } from '../../db/execution-store/authority-shared'
import { makeObserveAuthorityInterpreter } from '../../db/execution-store/observe-authority'
import { databaseUtcInstant, postgresWallClock } from '../../db/clock'
import type { SimulatedExecutionClock } from '../../intraday-replay/clock'
import { decideJevEntry } from '../../jev/decision'
import { nativeJevDecisionEvidence, nativeJevFixture, nativeJevBatchResult } from '../../jev/native.test-support'
import { decideEntryAblation } from '../../jev/entry-ablation'
import { JevBatchPlanVersion } from '../../jev/batch'
import { makeJevTradingSignalBatch } from '../../jev/trading-signals'
import { decideRepeatedMomentumEntry } from '../../strategy/repeated-momentum/decision'
import { makeRepeatedMomentumPolicy } from '../../strategy/repeated-momentum/policy'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const accountId = 'paper-account-intraday-store'
const qualificationRunId = '1'.repeat(64)
const sessionDate = '2026-08-28' as const
const acquiredAt = '2026-08-28T13:00:00.000Z'
const activatedAt = '2026-08-28T14:31:00.000Z'
const blockedAt = '2026-08-28T15:00:00.000Z'
const value = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

const draft = (
  strategyProtocolHash = Result.getOrThrow(canonicalHashV1Result({ strategy: 'jev', version: 1 })),
  executionModel = intradayMomentumExecutionModel,
  entryAttemptOrdinal = 1,
) => {
  const calendar = value(
    makeExecutionCalendarObservation({
      schemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
      source: 'alpaca-v2-calendar',
      date: sessionDate,
      openAt: '2026-08-28T13:30:00.000Z',
      closeAt: '2026-08-28T20:00:00.000Z',
    }),
  )
  const executionPolicy = value(makeCycleExecutionPolicyFromModel(executionModel))
  const identity = value(
    makeCycleIdentity({
      schemaVersion: 'bayn.autonomous-cycle-identity.v4',
      strategyName: 'jev',
      qualificationRunId,
      strategyProtocolHash,
      accountId,
      entryAttemptOrdinal,
      executionSessionDate: sessionDate,
      executionCalendarSchemaVersion: calendar.executionCalendarSchemaVersion,
      executionCalendarSource: calendar.executionCalendarSource,
      executionCalendarHash: calendar.executionCalendarHash,
      executionPolicy,
    }),
  )
  const candidate = value(makeCycleDraft(identity, value(makeIntradayCycleWindow(calendar, executionPolicy))))
  return candidate satisfies CycleDraft
}

const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    CycleStoreLive.pipe(
      Layer.provideMerge(
        PostgresClientLive({
          ...fixtureConfig,
          operationTimeoutMs: 5_000,
          postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  )

const sourceTargetsFixture = () => {
  const source = nativeJevFixture()
  const observation = source.observation.payload
  const decidedAt = new Date(Date.parse(observation.observedAt) + 100).toISOString()
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation,
      expiresAt: new Date(Date.parse(observation.observedAt) + source.protocol.inferenceValidityMs).toISOString(),
      planVersion: JevBatchPlanVersion.Ablation,
    }),
  )
  return {
    candidate: Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence())),
    ablation: Result.getOrThrow(
      decideEntryAblation({
        observation,
        batchPlan,
        batchResult: nativeJevBatchResult(batchPlan, decidedAt),
        decidedAt,
      }),
    ),
    momentum: Result.getOrThrow(
      decideRepeatedMomentumEntry(
        {
          schemaVersion: 'bayn.repeated-momentum-evidence.v1',
          observation,
          decidedAt,
        },
        makeRepeatedMomentumPolicy(source.protocol),
      ),
    ),
  }
}

describePostgres('PostgreSQL intraday cycle store', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  let sourceTargets: ReturnType<typeof sourceTargetsFixture>

  beforeAll(async () => {
    sourceTargets = sourceTargetsFixture()
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const initializer = makeRuntime(url)
      try {
        await initializer.runPromise(postgresMigrations)
      } finally {
        await initializer.dispose()
      }
    })
  }, 30_000)

  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url)
  })

  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })

  afterAll(async () => template?.dispose())

  test('unused entry expiry is persisted after its lease and rejected early by PostgreSQL', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const sql = yield* PgClient.PgClient
        const at = '2026-08-28T14:31:00.000Z'
        const cycle = (yield* store.acquire(draft(), at)).cycle
        yield* store.activate(cycle.identity.cycleId, at)
        const early = yield* sql`UPDATE autonomous_cycles SET state='BLOCKED',
        terminal_reason='BLOCKED_UNUSED_ENTRY_EXPIRED',state_version=state_version+1,
        updated_at='2026-08-28T14:31:59.999Z',terminal_at='2026-08-28T14:31:59.999Z'
        WHERE cycle_id=${cycle.identity.cycleId}`.pipe(Effect.result)
        expect(Result.isFailure(early)).toBe(true)
        if (Result.isSuccess(early) || early.failure.reason._tag !== 'ConstraintError')
          throw new Error('Expected the database admission deadline guard')
        expect(String(early.failure.reason.cause)).toContain('unused entry admission must expire')
        expect(Option.getOrThrow(yield* store.read(cycle.identity.cycleId)).state).toBe(CycleState.Active)
        const expired = yield* store.block(
          cycle.identity.cycleId,
          CycleTerminalReason.UnusedEntryExpired,
          '2026-08-28T14:32:00.000Z',
        )
        expect(expired.cycle).toMatchObject({
          state: CycleState.Blocked,
          terminalReason: CycleTerminalReason.UnusedEntryExpired,
        })
      }),
    )
  })

  test('converges concurrent acquisition on one immutable intraday cycle', async () => {
    const candidate = draft()
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const receipts = yield* Effect.all(
          [store.acquire(candidate, acquiredAt), store.acquire(candidate, acquiredAt)],
          { concurrency: 'unbounded' },
        )
        return {
          receipts,
          stored: yield* store.read(candidate.identity.cycleId),
          slot: yield* store.readAuthoritySlot({
            qualificationRunId,
            accountId,
            executionSessionDate: sessionDate,
          }),
        }
      }),
    )

    expect(result.receipts.filter(({ created }) => created)).toHaveLength(1)
    expect(result.receipts.map(({ cycle }) => cycle.identity.cycleId)).toEqual([
      candidate.identity.cycleId,
      candidate.identity.cycleId,
    ])
    expect(Option.getOrThrow(result.stored)).toMatchObject({ state: CycleState.Pending, stateVersion: 1 })
    expect(Option.getOrThrow(result.slot).identity.cycleId).toBe(candidate.identity.cycleId)
  })

  test('commits an immediately admissible cycle active and converges concurrent retries', async () => {
    const candidate = draft()
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const receipts = yield* Effect.all(
          [store.acquire(candidate, activatedAt), store.acquire(candidate, activatedAt)],
          { concurrency: 'unbounded' },
        )
        return { receipts, stored: yield* store.read(candidate.identity.cycleId) }
      }),
    )

    expect(result.receipts.filter(({ created }) => created)).toHaveLength(1)
    expect(result.receipts.map(({ cycle }) => cycle)).toEqual([
      expect.objectContaining({ state: CycleState.Active, stateVersion: 2, bindings: {} }),
      expect.objectContaining({ state: CycleState.Active, stateVersion: 2, bindings: {} }),
    ])
    expect(Option.getOrThrow(result.stored)).toEqual(result.receipts[0]?.cycle)
  })

  test('rolls back new acquisition when its immediate activation fails', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const sql = yield* PgClient.PgClient
        yield* sql`CREATE FUNCTION reject_test_cycle_activation() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'activation failed'; END;
          $$ LANGUAGE plpgsql`
        yield* sql`CREATE TRIGGER reject_test_cycle_activation BEFORE UPDATE OF state ON autonomous_cycles
          FOR EACH ROW WHEN (NEW.state = 'ACTIVE') EXECUTE FUNCTION reject_test_cycle_activation()`
        const candidate = draft()
        const acquired = yield* store.acquire(candidate, activatedAt).pipe(Effect.result)
        expect(Result.isFailure(acquired)).toBe(true)
        expect(Option.isNone(yield* store.read(candidate.identity.cycleId))).toBe(true)
      }),
    )
  })

  test('inserts and activates immediate admission in one real writer-fenced transaction', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = withWriterFenceCycleStore(yield* CycleStore, yield* WriterFence, {
          commit: () => Effect.die('cycle acquisition cannot commit an intent'),
        })
        const sql = yield* PgClient.PgClient
        yield* sql`CREATE TABLE test_cycle_admission_transactions (
          ordinal bigint GENERATED ALWAYS AS IDENTITY, operation text, transaction_id xid8
        )`
        yield* sql`CREATE FUNCTION record_test_cycle_admission_transaction() RETURNS trigger AS $$
          BEGIN
            INSERT INTO test_cycle_admission_transactions (operation, transaction_id)
            VALUES (TG_OP, pg_current_xact_id());
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql`
        yield* sql`CREATE TRIGGER record_test_cycle_admission_transaction
          AFTER INSERT OR UPDATE OF state ON autonomous_cycles
          FOR EACH ROW EXECUTE FUNCTION record_test_cycle_admission_transaction()`
        const receipt = yield* store.acquire(draft(), activatedAt)
        const transactions = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              operation: Schema.Literals(['INSERT', 'UPDATE']),
              transaction_id: Schema.NonEmptyString,
            }),
          ),
        )(
          yield* sql`SELECT operation, transaction_id::text
          FROM test_cycle_admission_transactions ORDER BY ordinal`,
        )
        expect(receipt.cycle.state).toBe(CycleState.Active)
        expect(transactions.map((row) => row.operation)).toEqual(['INSERT', 'UPDATE'])
        expect(new Set(transactions.map((row) => row.transaction_id)).size).toBe(1)
      }).pipe(Effect.provide(WriterFenceLive)),
    )
  })

  test('activation at the equity cutoff persists unused expiry without binding evidence', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const candidate = draft()
        const acquiredAt = candidate.window.submissionCutoffAt
        yield* store.acquire(candidate, acquiredAt)
        const receipt = yield* store.activate(candidate.identity.cycleId, candidate.window.submissionCutoffAt)
        expect(receipt.cycle).toMatchObject({
          state: CycleState.Blocked,
          terminalReason: CycleTerminalReason.UnusedEntryExpired,
          bindings: {},
          terminalAt: candidate.window.submissionCutoffAt,
        })
        expect(Option.isNone(yield* store.readDecisionDocument(candidate.identity.cycleId))).toBe(true)
        expect(Option.getOrThrow(yield* store.read(candidate.identity.cycleId))).toEqual(receipt.cycle)
      }),
    )
  })

  test('an immediately activated entry still expires at its original cutoff before decision construction', async () => {
    const candidate = draft()
    const receipt = await runtime.runPromise(
      Effect.flatMap(CycleStore, (store) => store.acquire(candidate, '2026-08-28T19:54:59.999Z')),
    )
    expect(receipt.cycle.state).toBe(CycleState.Active)
    expect(
      Result.getOrThrow(
        selectCycleRecovery({
          cycleBindingId: qualificationRunId,
          accountId,
          strategyProtocolHash: candidate.identity.strategyProtocolHash,
          observedAt: candidate.window.submissionCutoffAt,
          cycle: receipt.cycle,
        }),
      ),
    ).toEqual({
      action: 'BLOCK',
      cycleId: candidate.identity.cycleId,
      observedAt: candidate.window.submissionCutoffAt,
      reason: CycleTerminalReason.UnusedEntryExpired,
    })
  })

  test('stores successive immutable attempts in one session and converges retries on the latest authority slot', async () => {
    const first = draft(undefined, undefined, 1)
    const second = draft(undefined, undefined, 2)
    const third = draft(undefined, undefined, 3)
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const firstReceipt = yield* store.acquire(first, acquiredAt)
        const secondReceipt = yield* store.acquire(second, '2026-08-28T15:01:00.000Z')
        const secondReplay = yield* store.acquire(second, '2026-08-28T15:01:00.000Z')
        const thirdReceipts = yield* Effect.all(
          [store.acquire(third, '2026-08-28T15:02:00.000Z'), store.acquire(third, '2026-08-28T15:02:00.000Z')],
          { concurrency: 'unbounded' },
        )
        return {
          firstReceipt,
          secondReceipt,
          secondReplay,
          thirdReceipts,
          first: yield* store.read(first.identity.cycleId),
          second: yield* store.read(second.identity.cycleId),
          slot: yield* store.readAuthoritySlot({ qualificationRunId, accountId, executionSessionDate: sessionDate }),
        }
      }),
    )

    expect(first.identity.cycleId).not.toBe(second.identity.cycleId)
    expect(result.firstReceipt.created).toBeTrue()
    expect(result.secondReceipt.created).toBeTrue()
    expect(result.secondReplay.created).toBeFalse()
    expect(result.thirdReceipts.filter(({ created }) => created)).toHaveLength(1)
    expect(result.thirdReceipts.every(({ cycle }) => cycle.identity.cycleId === third.identity.cycleId)).toBeTrue()
    expect(Option.getOrThrow(result.first).identity).toMatchObject({ entryAttemptOrdinal: 1 })
    expect(Option.getOrThrow(result.second).identity).toMatchObject({ entryAttemptOrdinal: 2 })
    expect(Option.getOrThrow(result.slot).identity).toMatchObject({
      cycleId: third.identity.cycleId,
      entryAttemptOrdinal: 3,
    })
  })

  test.each([
    {
      name: 'pre-open block with no consumed entry window',
      acquiredAt,
      blockedAt: '2026-08-28T13:10:00.000Z',
      reason: CycleTerminalReason.ProvenanceMismatch,
      observedAt: '2026-08-28T14:12:00.000Z',
      nextWindowDueAt: undefined,
      expiresAt: '2026-08-28T14:13:00.000Z',
    },
    {
      name: 'expired entry whose current signal window is consumed',
      acquiredAt: '2026-08-28T14:11:11.612Z',
      blockedAt: '2026-08-28T14:12:13.040Z',
      reason: CycleTerminalReason.UnusedEntryExpired,
      observedAt: '2026-08-28T14:12:13.236Z',
      nextWindowDueAt: '2026-08-28T14:13:02.000Z',
      expiresAt: '2026-08-28T14:14:02.000Z',
    },
  ])('discovery preserves $name and converges on one new unbound attempt', async (timing) => {
    const candidate = draft()
    const executionPolicy = value(makeCycleExecutionPolicyFromModel(intradayMomentumExecutionModel))
    if (executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') throw new Error('invalid policy')
    const forbidden = () => Effect.die(new Error('unexpected recovery-side broker or decision operation'))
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
          value: withProviderSessions({
            schemaVersion: 'bayn.alpaca-market-calendar-observation.v2',
            source: 'alpaca-v2-calendar',
            timeZone: 'UTC',
            requestedRange: { start: sessionDate, end: sessionDate },
            normalizedResponseHash: '8'.repeat(64),
            sessions: [{ date: sessionDate, openAt: '2026-08-28T13:30:00.000Z', closeAt: '2026-08-28T20:00:00.000Z' }],
          }),
          evidence: {
            requestId: 'recovery-calendar',
            status: 200,
            contentHash: '9'.repeat(64),
            observedAt: '2026-08-28T13:11:00.000Z',
          },
        }),
    }
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, timing.acquiredAt)
        const blocked = yield* store.block(candidate.identity.cycleId, timing.reason, timing.blockedAt)
        yield* TestClock.setTime(Date.parse(timing.observedAt))
        const discover = discoverAutonomousCyclePass({
          cycleBindingId: qualificationRunId,
          accountId,
          strategyName: 'jev',
          strategyProtocolHash: candidate.identity.strategyProtocolHash,
          authorityGenerationHash: '7'.repeat(64),
          executionPolicy,
          nextEntryWindowReadiness: () =>
            Effect.succeed(
              Option.map(Option.fromUndefinedOr(timing.nextWindowDueAt), (availableAt) => ({
                reason: DecisionReadinessReason.SignalWindowObserved as const,
                message: 'The current entry window is already consumed',
                availableAt,
              })),
            ),
          buildDecision: forbidden,
          buildDecisionEvidence: forbidden,
        })
        if (timing.nextWindowDueAt !== undefined) {
          expect(yield* discover).toMatchObject({
            outcome: 'ALREADY_TERMINAL',
            cycle: blocked.cycle,
            readiness: {
              reason: DecisionReadinessReason.SignalWindowObserved,
              availableAt: timing.nextWindowDueAt,
            },
          })
          expect(Option.getOrThrow(yield* store.read(candidate.identity.cycleId))).toEqual(blocked.cycle)
          const sql = yield* PgClient.PgClient
          expect(yield* sql`SELECT count(*)::integer AS count FROM autonomous_cycles`).toEqual([{ count: 1 }])
          yield* TestClock.setTime(Date.parse(timing.nextWindowDueAt))
        }
        const attempts = yield* Effect.all([discover, discover], { concurrency: 'unbounded' })
        const sql = yield* PgClient.PgClient
        const [intents] = yield* sql<{ count: string }>`SELECT count(*)::text AS count FROM intents`
        return {
          blocked: blocked.cycle,
          previous: yield* store.read(candidate.identity.cycleId),
          current: yield* store.readAuthoritySlot({
            qualificationRunId,
            accountId,
            executionSessionDate: sessionDate,
          }),
          attempts,
          intentCount: intents?.count,
        }
      }).pipe(Effect.provideService(BrokerRead, broker), Effect.provide(TestClock.layer())),
    )
    expect(Option.getOrThrow(result.previous)).toEqual(result.blocked)
    const current = Option.getOrThrow(result.current)
    expect(current.identity).toMatchObject({ entryAttemptOrdinal: 2, executionSessionDate: sessionDate })
    expect(current.identity.cycleId).not.toBe(candidate.identity.cycleId)
    expect(current).toMatchObject({ state: CycleState.Active, stateVersion: 2 })
    expect(current.bindings).toEqual({})
    expect(current.window.executionCalendarSchemaVersion).toBe('bayn.alpaca-market-calendar-observation.v2')
    expect(current.window.submissionCutoffAt).toBe('2026-08-28T19:55:00.000Z')
    expect(current.createdAt).toBe(timing.nextWindowDueAt ?? timing.observedAt)
    expect(unusedEntryExpiresAt(current)).toBe(Date.parse(timing.expiresAt))
    expect(result.attempts.filter((attempt) => attempt.outcome === 'ACQUIRED')).toHaveLength(1)
    expect(result.intentCount).toBe('0')
  })

  test('persists and reloads an exact full-session cycle with zero boundary offsets', async () => {
    const candidate = draft(
      Result.getOrThrow(canonicalHashV1Result({ strategy: 'jev', boundaries: 'regular-session' })),
      {
        ...intradayMomentumExecutionModel,
        order: { ...intradayMomentumExecutionModel.order, warmupAfterOpenMs: 0, submissionCutoffBeforeCloseMs: 0 },
      },
    )
    const stored = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        return Option.getOrThrow(yield* store.read(candidate.identity.cycleId))
      }),
    )
    expect(stored.identity).toEqual(candidate.identity)
    expect(stored.window).toEqual(candidate.window)
    expect(stored.window.submissionOpenAt).toBe(stored.window.executionOpenAt)
    expect(stored.window.submissionCutoffAt).toBe(stored.window.executionCloseAt)
  })

  test('recovers the oldest active cycle and releases it after terminal blocking', async () => {
    const candidate = draft()
    const scope = { qualificationRunId, accountId }
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        const activated = yield* store.activate(candidate.identity.cycleId, activatedAt)
        const recovered = yield* store.readOldestUnfinished(scope)
        const blocked = yield* store.block(candidate.identity.cycleId, CycleTerminalReason.DataUnavailable, blockedAt)
        const replayed = yield* store.block(candidate.identity.cycleId, CycleTerminalReason.DataUnavailable, blockedAt)
        return {
          activated,
          recovered,
          blocked,
          replayed,
          after: yield* store.readOldestUnfinished(scope),
        }
      }),
    )

    expect(result.activated).toMatchObject({ changed: true, cycle: { state: CycleState.Active, stateVersion: 2 } })
    expect(Option.getOrThrow(result.recovered).identity.cycleId).toBe(candidate.identity.cycleId)
    expect(result.blocked).toMatchObject({
      changed: true,
      cycle: {
        state: CycleState.Blocked,
        terminalReason: CycleTerminalReason.DataUnavailable,
        stateVersion: 3,
      },
    })
    expect(result.replayed).toMatchObject({ changed: false, cycle: { state: CycleState.Blocked } })
    expect(Option.isNone(result.after)).toBeTrue()
  })

  test.each([...blockedTargetPlanReasons, 'UNKNOWN_PLAN_REASON'] as const)(
    'the lifecycle trigger enforces the recovery reason for %s',
    async (reason) => {
      const expected = reason === 'UNKNOWN_PLAN_REASON' ? undefined : cycleTerminalReasonForBlockedTargetPlan(reason)
      await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* CycleStore
          const sql = yield* PgClient.PgClient
          const id = (yield* store.acquire(draft(), acquiredAt)).cycle.identity.cycleId
          yield* store.activate(id, activatedAt)
          yield* sql.withTransaction(
            Effect.gen(function* () {
              // Exercise the installed trigger on an already-bound cycle without creating broker orders.
              yield* sql`CREATE TEMP TABLE bound_cycle ON COMMIT DROP AS SELECT * FROM autonomous_cycles WHERE cycle_id=${id}`
              yield* sql`UPDATE bound_cycle SET snapshot_id=repeat('a',64),decision_hash=repeat('b',64)`
              yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions ON COMMIT DROP AS
            SELECT cycle_id,decision_hash,jsonb_build_object(
              'schemaVersion','bayn.paper-cycle-decision.v2','mode','PAPER',
              'targetPlan',jsonb_build_object('status','BLOCKED','reason',${reason}::text)
            ) AS document FROM bound_cycle`
              yield* sql`CREATE TRIGGER verify_lifecycle BEFORE UPDATE ON bound_cycle
            FOR EACH ROW EXECUTE FUNCTION enforce_autonomous_cycle_lifecycle()`
              const block = (
                terminal: CycleTerminalReason,
              ) => sql`UPDATE bound_cycle SET state='BLOCKED',terminal_reason=${terminal},
            state_version=state_version+1,updated_at=submission_cutoff_at,terminal_at=submission_cutoff_at
            RETURNING state,terminal_reason`
              const wrong =
                expected === CycleTerminalReason.Risk ? CycleTerminalReason.DataInvalid : CycleTerminalReason.Risk
              const rejected = yield* sql.withTransaction(block(wrong)).pipe(Effect.result)
              if (Result.isSuccess(rejected) || rejected.failure.reason._tag !== 'ConstraintError')
                throw new Error(`Expected a lifecycle constraint for ${reason}`)
              expect(String(rejected.failure.reason.cause)).toContain('autonomous cycle blocked reason does not match')
              if (expected !== undefined)
                expect(yield* block(expected)).toEqual([{ state: CycleState.Blocked, terminal_reason: expected }])
            }),
          )
        }),
      )
    },
  )

  test('after restart, unfinished releases precede protected siblings even when the older entry is first', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const sql = yield* PgClient.PgClient
        for (const ordinal of [1, 2, 3]) {
          const candidate = draft(undefined, undefined, ordinal)
          yield* store.acquire(candidate, acquiredAt)
          yield* store.activate(candidate.identity.cycleId, activatedAt)
        }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE autonomous_cycles ON COMMIT DROP AS SELECT * FROM public.autonomous_cycles`
            yield* sql`UPDATE autonomous_cycles SET snapshot_id=repeat('a',64),decision_hash=repeat('b',64)`
            yield* sql`CREATE TEMP TABLE execution_shadow_decision_metadata ON COMMIT DROP AS
              SELECT cycle_id, decision_hash, 'bayn.paper-cycle-decision.v2' AS schema_version, 'PAPER' AS mode,
                'PLANNED' AS target_plan_status, jsonb_build_array(cycle_id) AS ordered_intent_ids,
                decision_hash AS strategy_decision_hash FROM autonomous_cycles`
            yield* sql`CREATE TEMP TABLE intents ON COMMIT DROP AS
              SELECT account_id, cycle_id, cycle_id AS intent_id, decision_hash, 'TERMINAL' AS state,
                'FILLED' AS terminal_outcome FROM autonomous_cycles`
            yield* sql`CREATE TEMP TABLE mutation_events ON COMMIT DROP AS
              SELECT intent_id, 'SUBMIT' AS operation, 'SUBMIT_ACCEPTED' AS event_type, 1 AS sequence FROM intents`
            yield* sql`CREATE TEMP TABLE native_protection_cancel_commands
              (LIKE public.native_protection_cancel_commands INCLUDING DEFAULTS) ON COMMIT DROP`
            const read = () =>
              makeCycleQueries(sql)
                .selectUnfinishedCycles({ qualificationRunId, accountId })
                .pipe(Effect.map((cycles) => cycles.map((cycle) => cycle.identity.entryAttemptOrdinal)))
            const cancel = (ordinal: number, at: string, reanchor = false) => sql`
              INSERT INTO native_protection_cancel_commands(intent_id, account_id, broker_order_id, requested_at, reanchor)
              SELECT cycle_id, account_id, 'child', ${at}, ${reanchor} FROM autonomous_cycles
              WHERE entry_attempt_ordinal = ${ordinal}`
            yield* cancel(3, '2026-08-28T18:59:00Z', true)
            expect(yield* read()).toEqual([1, 2, 3])
            yield* cancel(2, '2026-08-28T19:00:01Z')
            expect(yield* read()).toEqual([2, 1, 3])
            yield* cancel(1, '2026-08-28T19:00:56Z')
            yield* cancel(2, '2026-08-28T19:00:59Z')
            expect(yield* read()).toEqual([2, 1, 3])
            yield* sql`UPDATE autonomous_cycles SET state='COMPLETED' WHERE entry_attempt_ordinal=2`
            expect(yield* read()).toEqual([1, 3])
          }),
        )
      }),
    )
  })

  test('unfinished recovery avoids historical decision payload reads', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        const sql = yield* PgClient.PgClient
        const candidate = draft()
        yield* store.acquire(candidate, acquiredAt)
        yield* store.activate(candidate.identity.cycleId, activatedAt)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text PRIMARY KEY, decision_hash text NOT NULL, document jsonb NOT NULL
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions
              SELECT md5(n::text) || md5('cycle-' || n::text),
                md5('decision-' || n::text) || md5(n::text),
                jsonb_build_object(
                  'schemaVersion', 'bayn.paper-cycle-decision.v2', 'mode', 'PAPER',
                  'targetPlan', jsonb_build_object('status', 'PLANNED'),
                  'retainedEvidence', (SELECT jsonb_agg(md5(k::text)) FROM generate_series(1, 512) AS k)
                )
              FROM generate_series(1, 128) AS n`
            yield* sql`ANALYZE autonomous_cycle_shadow_decisions`
            let lookup: Statement<Record<string, unknown>> | undefined
            const monitored = new Proxy(sql, {
              apply(target, receiver, argumentsList) {
                const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
                if (statement.compile()[0].includes('WITH cycle_candidates AS')) lookup = statement
                return statement
              },
            })
            const cycles = yield* makeCycleQueries(monitored).selectOldestUnfinishedCycle({
              qualificationRunId,
              accountId,
            })
            expect(cycles.map((cycle) => cycle.identity.cycleId)).toEqual([candidate.identity.cycleId])
            if (lookup === undefined) throw new Error('Recovery did not read unfinished cycles')
            const [query, parameters] = lookup.compile()
            const explanation = yield* sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, parameters)
            const plans = yield* Schema.decodeUnknownEffect(
              Schema.Array(
                Schema.Struct({
                  'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Record(Schema.String, Schema.Unknown) })),
                }),
              ),
            )(explanation)
            const root = plans[0]?.['QUERY PLAN'][0]?.Plan
            if (root === undefined) throw new Error('PostgreSQL did not return the recovery query plan')
            const touchedBlocks = [
              'Shared Hit Blocks',
              'Shared Read Blocks',
              'Local Hit Blocks',
              'Local Read Blocks',
            ].reduce((sum, key) => sum + Number(root[key] ?? 0), 0)
            expect(touchedBlocks).toBeLessThan(32)
          }),
        )
      }),
    )
  })

  test('rejects conflicting authority-slot content and invalid lifecycle transitions', async () => {
    const candidate = draft()
    const conflicting = draft('f'.repeat(64))
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* CycleStore
        yield* store.acquire(candidate, acquiredAt)
        const authorityConflict = yield* store.acquire(conflicting, acquiredAt).pipe(Effect.flip)
        const backwardActivation = yield* store
          .activate(candidate.identity.cycleId, '2026-08-28T12:59:59.000Z')
          .pipe(Effect.flip)
        yield* store.activate(candidate.identity.cycleId, activatedAt)
        const prematureCompletion = yield* store
          .finish(candidate.identity.cycleId, CycleState.NoTrade, blockedAt)
          .pipe(Effect.flip)
        return { authorityConflict, backwardActivation, prematureCompletion }
      }),
    )

    expect(result.authorityConflict).toMatchObject({ operation: 'acquire', failure: 'conflict' })
    expect(result.backwardActivation).toMatchObject({ operation: 'activate', failure: 'conflict' })
    expect(result.prematureCompletion).toMatchObject({ operation: 'finish', failure: 'invariant' })
  })

  test('admits persisted execution evidence only against the exact durable authority and risk context', async () => {
    const parentAuthorityGenerationHash = '1'.repeat(64)
    const authorityGenerationHash = '2'.repeat(64)
    const policyHash = 'a'.repeat(64)
    const parentAuthorityUpdatedAt = '2026-08-28T14:57:30.000Z'
    const authorityUpdatedAt = '2026-08-28T14:58:00.038402Z'
    const forgedReconciledAt = '2026-08-28T14:57:00.000Z'
    const reconciledAt = '2026-08-28T14:59:00.000Z'
    const observedAt = '2026-08-28T15:00:00.000Z'
    const stateHash = '3'.repeat(64)
    const reconciliationId = '4'.repeat(64)
    const reconciliationHash = '5'.repeat(64)
    const snapshotId = '6'.repeat(64)
    const snapshotContentHash = '7'.repeat(64)
    const equityMicros = '100000000000'
    const riskContext = {
      authority: {
        schemaVersion: 'bayn.paper-authority.v1' as const,
        generationHash: authorityGenerationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 2,
        updatedAt: authorityUpdatedAt,
      },
      authorityObservedAt: reconciledAt,
      unknownMutationCount: 1,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: equityMicros,
      peakEquityMicros: equityMicros,
    }
    const document = {
      mode: 'PAPER',
      createdAt: observedAt,
      bindings: {
        accountId,
        snapshotId,
        snapshotContentHash,
        snapshotFinalizedAt: observedAt,
        planningBrokerStateHash: stateHash,
        reconciliationId,
        reconciliationHash,
        policyHash,
        decisionMarketData: {
          schemaVersion: 'bayn.execution-market-data-binding.v3',
          snapshotId,
          contentHash: snapshotContentHash,
          observedAt,
        },
        riskContext,
      },
      deltaRisk: [{ facts: { state: { reconciliation: { reconciledAt } } } }],
    } as unknown as ExecutionDecisionDocument

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`
          INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at
          ) VALUES (
            ${reconciliationId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${stateHash}, ${stateHash},
            ${reconciliationHash}, 'EXACT', ${sql.json([])}, ${reconciledAt}
          )
        `
        yield* sql`
          INSERT INTO authority_generations (
            generation_hash, schema_version, previous_generation_hash, maximum,
            authority_version, activated_at
          ) VALUES (
            ${parentAuthorityGenerationHash}, 'bayn.authority-generation-history.v1', NULL,
            ${Authority.Observe}, 1, ${parentAuthorityUpdatedAt}
          )
        `
        yield* sql`
          INSERT INTO authority_generations (
            generation_hash, schema_version, activation_schema_version, previous_generation_hash,
            maximum, authority_version, activation_source_revision, activation_image_repository,
            activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
            strategy_parameter_schema_version, strategy_protocol_hash, account_id,
            broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
            risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
            research_plan_hash, activated_at
          ) VALUES (
            ${authorityGenerationHash}, 'bayn.authority-generation-history.v1',
            'bayn.paper-authority-generation.v3', ${parentAuthorityGenerationHash}, ${Authority.Execution}, 2,
            ${'3'.repeat(40)}, 'registry.example.test/lab/bayn', ${`sha256:${'4'.repeat(64)}`},
            'jev', ${candidateJevProtocolV61Identity.behaviorHash}, ${'6'.repeat(64)},
            'bayn.jev.protocol.v61', ${'7'.repeat(64)}, ${accountId},
            'bayn.broker-identity.v2', ${'8'.repeat(64)}, 'alpaca', 'sandbox', ${policyHash},
            ${'9'.repeat(64)}, ${reconciliationId}, ${reconciliationHash}, ${'b'.repeat(64)},
            ${authorityUpdatedAt}
          )
        `
        yield* sql`
          INSERT INTO authority_state (
            schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
          ) VALUES (
            'bayn.paper-authority.v1', ${parentAuthorityGenerationHash}, ${Authority.Observe}, ${Authority.Observe},
            ${KillState.Clear}, NULL, 1, ${parentAuthorityUpdatedAt}
          )
        `
        yield* sql`
          UPDATE authority_state
          SET
            generation_hash = ${authorityGenerationHash},
            maximum = ${Authority.Execution},
            effective = ${Authority.Execution},
            version = 2,
            updated_at = ${authorityUpdatedAt}
          WHERE singleton
        `
        const intentId = 'c'.repeat(64)
        const riskDecisionId = 'f'.repeat(64)
        const submitMutationId = 'd'.repeat(64)
        const cancelMutationId = 'e'.repeat(64)
        const submitRequestHash = '8'.repeat(64)
        const cancelRequestHash = '9'.repeat(64)
        const brokerOrderId = 'risk-cutoff-order'
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, authority_generation_hash, risk_decision_id, strategy_name, cycle_id,
            decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, state, terminal_outcome, state_version, created_at, updated_at
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${authorityGenerationHash}, NULL, 'jev',
            ${'f'.repeat(64)}, ${'0'.repeat(64)}, ${policyHash}, ${accountId}, 'bayn-risk-cutoff-test',
            'SPY', 'BUY', 'LIMIT', 'DAY', 1000000, 1000000, 1000000000, 'PLANNED', NULL, 1,
            '2026-08-28T14:58:30.000Z', '2026-08-28T14:58:30.000Z'
          )
        `
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO risk_decisions (
                decision_id, schema_version, input_hash, intent_id, policy_hash, outcome,
                reason_codes, decided_at, expires_at
              ) VALUES (
                ${riskDecisionId}, 'bayn.paper-risk-decision.v1', ${'b'.repeat(64)}, ${intentId},
                ${policyHash}, 'APPROVED', ARRAY[]::text[],
                '2026-08-28T14:58:31.000Z', '2099-01-01T00:00:00.000Z'
              )
            `
            yield* sql`
              UPDATE intents
              SET
                risk_decision_id = ${riskDecisionId}, state = 'APPROVED', state_version = 2,
                updated_at = '2026-08-28T14:58:31.000Z'
              WHERE intent_id = ${intentId}
            `
          }),
        )
        yield* sql`
          UPDATE intents
          SET state = 'IO_STARTED', state_version = 3, updated_at = '2026-08-28T14:58:32.000Z'
          WHERE intent_id = ${intentId}
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${'0'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${submitMutationId}, ${intentId}, 1,
            'SUBMIT', 'SUBMIT_STARTED', ${submitRequestHash}, 1000, NULL, NULL, NULL, NULL,
            '2026-08-28T14:58:33.000Z'
          )
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${'1'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${submitMutationId}, ${intentId}, 2,
            'SUBMIT', 'SUBMIT_ACCEPTED', ${submitRequestHash}, 1000, ${brokerOrderId},
            'risk-cutoff-submit', 200, ${'a'.repeat(64)}, '2026-08-28T14:58:34.000Z'
          )
        `
        yield* sql`
          UPDATE intents
          SET state = 'ACKNOWLEDGED', state_version = 4, updated_at = '2026-08-28T14:58:35.000Z'
          WHERE intent_id = ${intentId}
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${'2'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${cancelMutationId}, ${intentId}, 1,
            'CANCEL', 'CANCEL_STARTED', ${cancelRequestHash}, 1000, ${brokerOrderId}, NULL, NULL, NULL,
            '2026-08-28T14:58:36.000Z'
          )
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${'3'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${cancelMutationId}, ${intentId}, 2,
            'CANCEL', 'CANCEL_ACCEPTED', ${cancelRequestHash}, 1000, ${brokerOrderId},
            'risk-cutoff-cancel', 204, ${'b'.repeat(64)}, '2026-08-28T14:58:37.000Z'
          )
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, consistency_delay_ms, broker_order_id, request_id, response_status,
            response_content_hash, occurred_at
          ) VALUES (
            ${'4'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${cancelMutationId}, ${intentId}, 3,
            'CANCEL', 'RECOVERY_FOUND', ${cancelRequestHash}, 1000, ${brokerOrderId},
            'risk-cutoff-recovery', 200, ${'c'.repeat(64)}, '2026-08-28T14:58:38.000Z'
          )
        `
        yield* sql`
          UPDATE intents
          SET
            state = 'TERMINAL', terminal_outcome = 'CANCELED', state_version = 5,
            updated_at = '2026-08-28T15:00:30.000Z'
          WHERE intent_id = ${intentId}
        `
        yield* sql`
          INSERT INTO valuations (
            valuation_id, schema_version, account_id, source_hash, cash_micros,
            long_market_value_micros, short_market_value_micros, equity_micros, as_of
          ) VALUES
            (
              ${'a'.repeat(64)}, 'bayn.paper-valuation.v1', ${accountId}, ${'b'.repeat(64)},
              ${equityMicros}, 0, 0, ${equityMicros}, ${forgedReconciledAt}
            ),
            (
              ${'8'.repeat(64)}, 'bayn.paper-valuation.v1', ${accountId}, ${'9'.repeat(64)},
              ${equityMicros}, 0, 0, ${equityMicros}, ${reconciledAt}
            )
        `
        let liveEvidenceStatement: Statement<Record<string, unknown>> | undefined
        const monitoredLiveSql = new Proxy(sql, {
          apply(target, receiver, argumentsList) {
            const result = Reflect.apply(target, receiver, argumentsList)
            if (
              typeof result === 'object' &&
              result !== null &&
              'compile' in result &&
              typeof result.compile === 'function'
            ) {
              const statement = result as Statement<Record<string, unknown>>
              if (statement.compile()[0].includes('AS mismatch')) liveEvidenceStatement = statement
            }
            return result
          },
        })
        const queries = makeCycleQueries(monitoredLiveSql)
        const missingStreamReference = yield* queries.decisionEvidenceMismatch(document)
        if (liveEvidenceStatement === undefined) throw new Error('Expected live decision evidence SQL statement')
        const [liveEvidenceQuery] = liveEvidenceStatement.compile()
        expect(liveEvidenceQuery).toContain('SELECT max(valuation.equity_micros)::text')
        expect(liveEvidenceQuery).not.toContain('simulated_execution_clocks')
        expect(liveEvidenceQuery).not.toContain('greatest(')
        yield* sql`
          INSERT INTO streaming_snapshot_references (
            snapshot_id, schema_version, content_hash, observed_at, manifest
          ) VALUES (
            ${snapshotId}, 'bayn.streaming-snapshot-reference.v1', ${snapshotContentHash}, ${observedAt},
            ${sql.json({
              schemaVersion: 'bayn.streaming-market-snapshot.v1',
              streaming: { schemaVersion: 'bayn.streaming-input-cut.v1' },
              snapshotId,
              contentHash: snapshotContentHash,
              observedAt,
            })}
          )
        `
        // Exercise the production PostgreSQL read/decoder: Date conversion used to truncate this identity.
        const storedAuthority = yield* makeObserveAuthorityInterpreter(sql, makeAuthorityPostgres(sql), undefined)
          .readAuthorityState
        expect(storedAuthority.updatedAt).toBe(authorityUpdatedAt)
        const exact = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: { ...document.bindings, riskContext: { ...riskContext, authority: storedAuthority } },
        })
        const changedTimestamp = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            riskContext: {
              ...riskContext,
              authority: { ...storedAuthority, updatedAt: '2026-08-28T14:58:00.038403Z' },
            },
          },
        })
        const truncatedTimestamp = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            riskContext: {
              ...riskContext,
              authority: { ...storedAuthority, updatedAt: new Date(authorityUpdatedAt).toISOString() },
            },
          },
        })
        const missingReconciliation = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: { ...document.bindings, reconciliationId: '9'.repeat(64) },
        })
        const prematureDecision = yield* queries.decisionEvidenceMismatch({
          ...document,
          createdAt: forgedReconciledAt,
        })
        const unverifiedSnapshotId = 'd'.repeat(64)
        const unverifiedSnapshotContentHash = 'e'.repeat(64)
        const marketData = document.bindings.decisionMarketData
        if (marketData?.schemaVersion !== 'bayn.execution-market-data-binding.v3')
          throw new Error('Fixture requires a streaming decision binding')
        const missingPricing = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            executionMarketData: {
              ...marketData,
              snapshotId: unverifiedSnapshotId,
              contentHash: unverifiedSnapshotContentHash,
            },
          },
        })
        const missingJev = yield* queries.decisionEvidenceMismatch({
          ...document,
          strategyDecision: sourceTargets.candidate,
        })
        const missingAblation = yield* queries.decisionEvidenceMismatch({
          ...document,
          strategyDecision: sourceTargets.ablation,
        })
        const missingMomentum = yield* queries.decisionEvidenceMismatch({
          ...document,
          strategyDecision: sourceTargets.momentum,
        })
        const unverifiedStreamReference = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            snapshotId: unverifiedSnapshotId,
            snapshotContentHash: unverifiedSnapshotContentHash,
            decisionMarketData: {
              schemaVersion: 'bayn.execution-market-data-binding.v3',
              snapshotId: unverifiedSnapshotId,
              contentHash: unverifiedSnapshotContentHash,
              observedAt,
            },
          },
        } as unknown as ExecutionDecisionDocument)
        const forgedAuthority = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            riskContext: {
              ...riskContext,
              authority: { ...riskContext.authority, version: riskContext.authority.version + 1 },
            },
          },
        })
        const forgedEquity = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            riskContext: { ...riskContext, dayStartEquityMicros: (BigInt(equityMicros) + 1n).toString() },
          },
        })
        const forgedPeak = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: {
            ...document.bindings,
            riskContext: { ...riskContext, peakEquityMicros: (BigInt(equityMicros) + 1n).toString() },
          },
        })
        const forgedPeakDocument = {
          ...document,
          bindings: {
            ...document.bindings,
            riskContext: {
              ...riskContext,
              authority: storedAuthority,
              peakEquityMicros: (BigInt(equityMicros) + 1n).toString(),
            },
          },
        }
        const nonReplayOverride = yield* makeCycleQueries(sql, {
          clock: {
            accountId,
            sourceManifestHash: 'a'.repeat(64),
            now: sql`execution_account_now(${accountId})`,
          } as unknown as SimulatedExecutionClock,
          openingPeakEquityMicros: (BigInt(equityMicros) + 1n).toString(),
        }).decisionEvidenceMismatch(forgedPeakDocument)
        const wallClockOverride = yield* makeCycleQueries(sql, {
          clock: postgresWallClock(sql) as unknown as SimulatedExecutionClock,
          openingPeakEquityMicros: (BigInt(equityMicros) + 1n).toString(),
        }).decisionEvidenceMismatch(forgedPeakDocument)
        const explicitWallClockForgedPeak = yield* makeCycleQueries(
          sql,
          postgresWallClock(sql),
        ).decisionEvidenceMismatch(forgedPeakDocument)
        const forgedReconciliationCutoff = yield* queries.decisionEvidenceMismatch({
          ...document,
          deltaRisk: [{ facts: { state: { reconciliation: { reconciledAt: forgedReconciledAt } } } }],
        } as unknown as ExecutionDecisionDocument)
        const forgedPolicyHash = yield* queries.decisionEvidenceMismatch({
          ...document,
          bindings: { ...document.bindings, policyHash: 'c'.repeat(64) },
        } as unknown as ExecutionDecisionDocument)
        const nonemptyPlanMissingRiskFacts = yield* queries.decisionEvidenceMismatch({
          ...document,
          deltaRisk: [],
          targetPlan: { intentTargets: [{}] },
        } as unknown as ExecutionDecisionDocument)
        return {
          missingStreamReference,
          exact,
          changedTimestamp,
          truncatedTimestamp,
          missingReconciliation,
          prematureDecision,
          missingPricing,
          missingJev,
          missingAblation,
          missingMomentum,
          unverifiedStreamReference,
          forgedAuthority,
          forgedEquity,
          forgedPeak,
          nonReplayOverride,
          wallClockOverride,
          explicitWallClockForgedPeak,
          forgedPolicyHash,
          forgedReconciliationCutoff,
          nonemptyPlanMissingRiskFacts,
        }
      }),
    )

    expect(result).toEqual({
      missingStreamReference: DecisionEvidenceMismatch.DecisionMarketData,
      exact: null,
      changedTimestamp: DecisionEvidenceMismatch.RiskContext,
      truncatedTimestamp: DecisionEvidenceMismatch.RiskContext,
      missingReconciliation: DecisionEvidenceMismatch.Reconciliation,
      prematureDecision: DecisionEvidenceMismatch.Reconciliation,
      missingPricing: DecisionEvidenceMismatch.ExecutionMarketData,
      missingJev: DecisionEvidenceMismatch.Jev,
      missingAblation: DecisionEvidenceMismatch.Jev,
      missingMomentum: DecisionEvidenceMismatch.Jev,
      unverifiedStreamReference: DecisionEvidenceMismatch.DecisionMarketData,
      forgedAuthority: DecisionEvidenceMismatch.RiskContext,
      forgedEquity: DecisionEvidenceMismatch.RiskContext,
      forgedPeak: DecisionEvidenceMismatch.RiskContext,
      nonReplayOverride: DecisionEvidenceMismatch.RiskContext,
      wallClockOverride: DecisionEvidenceMismatch.RiskContext,
      explicitWallClockForgedPeak: DecisionEvidenceMismatch.RiskContext,
      forgedPolicyHash: DecisionEvidenceMismatch.RiskContext,
      forgedReconciliationCutoff: DecisionEvidenceMismatch.RiskContext,
      nonemptyPlanMissingRiskFacts: DecisionEvidenceMismatch.RiskContext,
    })
  })

  test('reads exact PostgreSQL authority instants in UTC without changing historical millisecond encodings', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`
            for (const [stored, expected] of [
              ['2026-08-28T14:58:00.038402Z', '2026-08-28T14:58:00.038402Z'],
              ['2026-08-28T14:58:00.038000Z', '2026-08-28T14:58:00.038Z'],
              ['2026-08-28T14:58:00.000000Z', '2026-08-28T14:58:00.000Z'],
            ]) {
              const [row] = yield* sql<{ value: string; exact: boolean }>`
                SELECT ${databaseUtcInstant(sql, sql`${stored}::timestamptz`)} AS value,
                  ${databaseUtcInstant(sql, sql`${stored}::timestamptz`)}::timestamptz = ${stored}::timestamptz AS exact
              `
              expect(row).toEqual({ value: expected, exact: true })
            }
          }),
        )
      }),
    )
  })

  test('uses bounded account-time reads for reconciliation and every broker event kind', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Copy the migrated table/index definitions without the unrelated typed-payload triggers.
            yield* sql`CREATE TEMP TABLE broker_events (LIKE public.broker_events INCLUDING INDEXES) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE reconciliations (LIKE public.reconciliations INCLUDING INDEXES) ON COMMIT DROP`
            yield* sql`
          INSERT INTO broker_events (
            event_id, schema_version, content_hash, normalized_content_hash, event_kind, broker, account_id,
            source_event_id, source_sequence, occurred_at, observed_at
          )
          SELECT lpad(to_hex(sequence), 64, '0'), 'bayn.paper-broker-event.v1', repeat('a', 64), repeat('a', 64),
            'ORDER', 'ALPACA', CASE WHEN sequence % 2 = 0 THEN 'account' ELSE 'other' END,
            sequence::text, sequence, '2026-09-08T17:00:00Z'::timestamptz,
            '2026-09-08T17:00:00Z'::timestamptz + sequence * interval '1 millisecond'
          FROM generate_series(1, 20000) AS sequence
        `
            yield* sql`
          INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at
          )
          SELECT lpad(to_hex(sequence), 64, '0'), 'bayn.paper-reconciliation.v1',
            CASE WHEN sequence % 2 = 0 THEN 'account' ELSE 'other' END,
            repeat('a', 64), repeat('a', 64), repeat('b', 64), 'EXACT', '[]'::jsonb,
            '2026-09-08T17:00:00Z'::timestamptz + sequence * interval '1 millisecond'
          FROM generate_series(1, 20000) AS sequence
        `
            yield* sql`ANALYZE broker_events`
            yield* sql`ANALYZE reconciliations`

            const cutoff = '2026-09-08T17:00:19.999Z'
            const decodeInstants = Schema.decodeUnknownEffect(
              Schema.Tuple([Schema.Struct({ observed_at: Schema.String })]),
            )
            const broker = yield* sql`
          SELECT to_char(max(observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
          FROM broker_events WHERE account_id = 'account' AND observed_at <= ${cutoff}::timestamptz
        `.pipe(Effect.flatMap(decodeInstants))
            const reconciliation = yield* sql`
          SELECT to_char(reconciled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
          FROM reconciliations
          WHERE account_id = 'account' AND reconciled_at <= ${cutoff}::timestamptz
          ORDER BY reconciled_at DESC LIMIT 1
        `.pipe(Effect.flatMap(decodeInstants))
            expect(broker).toEqual([{ observed_at: '2026-09-08T17:00:19.998Z' }])
            expect(reconciliation).toEqual(broker)

            const brokerPlan = yield* sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT max(observed_at) FROM broker_events
          WHERE account_id = 'account' AND observed_at <= ${cutoff}::timestamptz
        `
            const reconciliationPlan = yield* sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT reconciled_at FROM reconciliations
          WHERE account_id = 'account' AND reconciled_at <= ${cutoff}::timestamptz
          ORDER BY reconciled_at DESC LIMIT 1
        `
            for (const plan of [brokerPlan, reconciliationPlan]) {
              expect(JSON.stringify(plan)).not.toContain('Seq Scan')
              expect(JSON.stringify(plan)).toContain('Index Only Scan')
            }
          }),
        )
      }),
    )
  }, 30_000)

  test('bounds terminal recovery reads over a large history without admitting stale or incomplete evidence', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Isolate the read predicate from write-admission triggers. Both completion and
            // unresolved-mutation functions are the real functions installed by migrations.
            const generationHash = '1'.repeat(64)
            const researchPlanHash = '2'.repeat(64)
            yield* sql`CREATE TEMP TABLE autonomous_cycles (
              cycle_id text, decision_hash text, account_id text, updated_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text, decision_hash text, document jsonb,
              created_at timestamptz DEFAULT '2026-09-08T17:00:00Z'
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE intents (
              intent_id text, account_id text, cycle_id text, strategy_name text, decision_hash text,
              policy_hash text, authority_generation_hash text, risk_decision_id text, state text,
              terminal_outcome text, order_type text, time_in_force text, client_order_id text,
              symbol text, side text, quantity_atoms numeric, updated_at timestamptz, protection jsonb
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE mutation_events (
              intent_id text, operation text, event_type text, sequence bigint,
              broker_order_id text, occurred_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE orders (
              event_id text, account_id text, broker_order_id text, client_order_id text,
              intent_id text, symbol text, side text, order_type text, time_in_force text,
              quantity_atoms numeric, filled_quantity_atoms numeric, status text
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_events (
              event_id text, source_sequence bigint, observed_at timestamptz,
              account_id text DEFAULT 'account'
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE fills (
              account_id text, broker_order_id text, intent_id text,
              client_order_id text DEFAULT 'client', symbol text DEFAULT 'AMZN', side text DEFAULT 'BUY',
              quantity_atoms numeric DEFAULT 1000000
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE position_snapshots (
              snapshot_id text, account_id text, position_count integer, observed_at timestamptz,
              ingestion_sequence bigint GENERATED ALWAYS AS IDENTITY,
              ingestion_order_trusted boolean DEFAULT true
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE reconciliations (
              account_id text, status text, expected_hash text, observed_hash text,
              discrepancies jsonb, reconciled_at timestamptz
            ) ON COMMIT DROP`

            yield* sql`INSERT INTO autonomous_cycles VALUES (
              'cycle', 'document', 'account', '2026-09-08T17:00:00Z'
            )`
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
              'cycle', 'document', ${sql.json({
                schemaVersion: 'bayn.paper-cycle-decision.v2',
                mode: 'PAPER',
                createdAt: '2026-09-08T17:00:00.000Z',
                dispatchable: true,
                targetPlan: { status: 'PLANNED' },
                orderedIntentIds: ['intent'],
                bindings: {
                  strategyName: 'jev',
                  strategyDecisionHash: 'strategy',
                  policyHash: 'policy',
                  authorityGenerationHash: generationHash,
                },
                deltaRisk: [
                  {
                    evaluation: {
                      input: { intentId: 'intent' },
                      decision: { outcome: 'APPROVED', decisionId: 'risk' },
                    },
                  },
                ],
                contentHash: 'document',
                retainedEvidence: Array.from({ length: 2_000 }, (_, index) =>
                  Result.getOrThrow(canonicalHashV1Result({ index })),
                ),
              })}
            )`
            yield* sql`INSERT INTO intents VALUES (
              'intent', 'account', 'cycle', 'jev', 'strategy', 'policy', ${generationHash}, 'risk',
              'TERMINAL', 'CANCELED', 'LIMIT', 'IOC', 'client', 'AMZN', 'BUY', 38000000,
              '2026-09-08T17:01:00Z', NULL
            )`
            yield* sql`INSERT INTO mutation_events
              SELECT 'intent', 'SUBMIT', 'RECOVERY_FOUND', sequence, 'broker-order',
                '2026-09-08T17:01:00Z'::timestamptz
              FROM generate_series(1, 350) AS sequence`
            yield* sql`INSERT INTO orders VALUES (
              'event', 'account', 'broker-order', 'client', 'intent', 'AMZN', 'BUY',
              'LIMIT', 'IOC', 38000000, 0, 'CANCELED'
            )`
            yield* sql`INSERT INTO broker_events(event_id,source_sequence,observed_at) VALUES ('event', 1, '2026-09-08T17:02:00Z')`
            yield* sql`INSERT INTO reconciliations
              SELECT 'account', 'EXACT', 'state', 'state', '[]'::jsonb,
                '2026-09-08T17:00:00Z'::timestamptz - sequence * interval '1 second'
              FROM generate_series(1, 100000) AS sequence`
            yield* sql`ANALYZE reconciliations`
            yield* sql`ANALYZE mutation_events`
            yield* sql`SET LOCAL statement_timeout = '2s'`

            const completionMatches = (observedAt = '2026-09-08T17:04:00.000Z') =>
              sql`SELECT paper_cycle_completion_evidence_matches(
                'cycle', 'document', ${observedAt}::timestamptz
              ) AS matches`.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ matches: Schema.Boolean })]))),
                Effect.map(([row]) => row.matches),
              )

            expect(yield* completionMatches()).toBe(false)
            yield* sql`INSERT INTO reconciliations VALUES (
              'account', 'EXACT', 'state', 'state', '[]'::jsonb, '2026-09-08T17:03:00Z'
            )`
            expect(yield* completionMatches()).toBe(true)
            expect(yield* completionMatches('2026-09-08T17:02:00.000Z')).toBe(false)

            // Observe the migrated function directly. This private one-row table has no indexes;
            // transaction-local counters avoid cumulative statistics, plan text and timing assertions.
            // PostgreSQL reports a NULL idx_scan for relations without indexes.
            const decisionScans = sql`SELECT (seq_scan + COALESCE(idx_scan, 0))::integer AS scans
              FROM pg_stat_xact_user_tables
              WHERE relid = 'pg_temp.autonomous_cycle_shadow_decisions'::regclass
            `.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ scans: Schema.Number })]))),
              Effect.map(([row]) => row.scans),
            )

            // Exercise the currently installed predicate, not a historical function copy. Each
            // mutation must independently refuse completion and its restoration must admit it.
            for (const timeInForce of ['DAY', 'IOC']) {
              yield* sql`UPDATE intents SET time_in_force = ${timeInForce}`
              yield* sql`UPDATE orders SET time_in_force = ${timeInForce}`
              // A second invocation must advance the counter again, not reuse a stale snapshot.
              for (const calls of [1, 2]) {
                const before = yield* decisionScans
                for (let call = 0; call < calls; call++)
                  expect(yield* completionMatches(), `${timeInForce}: valid evidence`).toBe(true)
                const after = yield* decisionScans
                expect(after - before, `${timeInForce}: one decision scan per call (${calls} calls)`).toBe(calls)
              }
              for (const [column, original] of [
                ['account_id', 'account'],
                ['cycle_id', 'cycle'],
                ['strategy_name', 'jev'],
                ['decision_hash', 'strategy'],
                ['policy_hash', 'policy'],
                ['authority_generation_hash', generationHash],
                ['risk_decision_id', 'risk'],
              ] as const) {
                yield* sql`UPDATE intents SET ${sql(column)} = 'wrong-binding' WHERE intent_id = 'intent'`
                expect(yield* completionMatches(), `${timeInForce}: mismatched ${column}`).toBe(false)
                yield* sql`UPDATE intents SET ${sql(column)} = ${original} WHERE intent_id = 'intent'`
                expect(yield* completionMatches(), `${timeInForce}: restored ${column}`).toBe(true)
              }
            }

            const [originalDecision] = yield* sql`SELECT document FROM autonomous_cycle_shadow_decisions`.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Tuple([Schema.Struct({ document: Schema.Record(Schema.String, Schema.Unknown) })]),
                ),
              ),
            )
            const replaceDecision = (patch: Record<string, unknown>) =>
              sql`UPDATE autonomous_cycle_shadow_decisions
                SET document = ${sql.json({ ...originalDecision.document, ...patch })}`
            yield* replaceDecision({ createdAt: 'not-a-time' })
            yield* sql`DO $malformed_created_at$
              BEGIN
                PERFORM paper_cycle_completion_evidence_matches('cycle', 'document', '2026-09-08T17:04:00Z');
                RAISE EXCEPTION 'Completion must reject malformed createdAt';
              EXCEPTION WHEN SQLSTATE '22007' THEN NULL;
              END
            $malformed_created_at$`
            yield* replaceDecision({})
            expect(yield* completionMatches(), 'restored after malformed createdAt').toBe(true)

            for (const patch of [
              { orderedIntentIds: null },
              { orderedIntentIds: 'intent' },
              { orderedIntentIds: [] },
              { orderedIntentIds: ['intent', 'missing'] },
              { deltaRisk: null },
              { deltaRisk: {} },
              { deltaRisk: [] },
              { deltaRisk: [{}] },
            ]) {
              yield* replaceDecision(patch)
              expect(yield* completionMatches(), JSON.stringify(patch)).toBe(false)
              yield* replaceDecision({})
              expect(yield* completionMatches(), `restored after ${JSON.stringify(patch)}`).toBe(true)
            }

            yield* sql`INSERT INTO intents
              SELECT 'second', account_id, cycle_id, strategy_name, decision_hash, policy_hash,
                authority_generation_hash, 'second-risk', state, 'FILLED', order_type,
                time_in_force, 'second-client', symbol, side, quantity_atoms, updated_at, NULL
              FROM intents WHERE intent_id = 'intent'`
            const orderedRisk = [
              { evaluation: { input: { intentId: 'intent' }, decision: { outcome: 'APPROVED', decisionId: 'risk' } } },
              {
                evaluation: {
                  input: { intentId: 'second' },
                  decision: { outcome: 'APPROVED', decisionId: 'second-risk' },
                },
              },
            ]
            yield* replaceDecision({ orderedIntentIds: ['intent', 'second'], deltaRisk: orderedRisk })
            expect(yield* completionMatches()).toBe(true)
            yield* replaceDecision({ orderedIntentIds: ['intent', 'second'], deltaRisk: [...orderedRisk].reverse() })
            expect(yield* completionMatches()).toBe(false)
            yield* replaceDecision({ orderedIntentIds: ['intent', 'second'], deltaRisk: orderedRisk })
            expect(yield* completionMatches()).toBe(true)
            yield* replaceDecision({ orderedIntentIds: ['second', 'intent'], deltaRisk: orderedRisk })
            expect(yield* completionMatches()).toBe(false)
            yield* replaceDecision({ orderedIntentIds: ['second', 'intent'], deltaRisk: [...orderedRisk].reverse() })
            expect(yield* completionMatches()).toBe(true)
            yield* sql`DELETE FROM intents WHERE intent_id = 'second'`
            yield* replaceDecision({})
            expect(yield* completionMatches()).toBe(true)

            yield* sql`INSERT INTO intents
              SELECT 'protection', account_id, cycle_id, strategy_name, decision_hash, policy_hash,
                authority_generation_hash, risk_decision_id, state, terminal_outcome, order_type,
                time_in_force, 'protect-client', symbol, 'SELL', quantity_atoms, updated_at, NULL
              FROM intents WHERE intent_id = 'intent'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE intents SET protection = '{"_tag":"Oco","entryDecisionHash":"wrong"}' WHERE intent_id = 'protection'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE intents SET protection = '{"_tag":"Oco","entryDecisionHash":"document"}' WHERE intent_id = 'protection'`
            expect(yield* completionMatches()).toBe(true)
            yield* sql`UPDATE intents SET updated_at = '2026-09-08T17:03:00Z' WHERE intent_id = 'protection'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`DELETE FROM intents WHERE intent_id = 'protection'`

            yield* sql`UPDATE intents SET updated_at = '2026-09-08T17:03:00Z'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE intents SET updated_at = '2026-09-08T17:01:00Z'`
            yield* sql`UPDATE mutation_events SET occurred_at = '2026-09-08T17:03:00Z' WHERE sequence = 350`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE mutation_events SET occurred_at = '2026-09-08T17:01:00Z' WHERE sequence = 350`
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:03:00Z'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:02:00Z'`

            yield* sql`UPDATE orders SET filled_quantity_atoms = 1000000`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`INSERT INTO fills(account_id,broker_order_id,intent_id)
              VALUES ('account', 'broker-order', 'intent')`
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
              VALUES ('partial-close', 'account', 1, '2026-09-08T17:02:30Z')`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE position_snapshots SET position_count = 0`
            expect(yield* completionMatches()).toBe(true)
            yield* sql`UPDATE fills SET quantity_atoms = 500000`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE fills SET quantity_atoms = 1000000, client_order_id = 'wrong-client'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE fills SET client_order_id = 'client'`
            yield* sql`UPDATE position_snapshots SET ingestion_order_trusted = false`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE position_snapshots SET ingestion_order_trusted = true,
              observed_at = '2026-09-08T17:03:30Z'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE position_snapshots SET observed_at = '2026-09-08T17:02:30Z'`
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:03:00Z'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:02:00Z'`
            yield* sql`UPDATE orders SET filled_quantity_atoms = quantity_atoms`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE orders SET filled_quantity_atoms = 1000000`
            expect(yield* completionMatches()).toBe(true)
            yield* sql`DELETE FROM fills`
            yield* sql`DELETE FROM position_snapshots`
            yield* sql`UPDATE orders SET filled_quantity_atoms = 0`
            yield* sql`INSERT INTO fills(account_id,broker_order_id,intent_id) VALUES ('account', 'broker-order', 'intent')`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`DELETE FROM fills`
            yield* sql`UPDATE orders SET client_order_id = 'wrong-client'`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE orders SET client_order_id = 'client'`
            yield* sql`UPDATE mutation_events SET event_type = 'SUBMIT_STARTED' WHERE sequence = 350`
            expect(yield* completionMatches()).toBe(false)
            yield* sql`UPDATE mutation_events SET event_type = 'RECOVERY_FOUND' WHERE sequence = 350`
            expect(yield* completionMatches()).toBe(true)

            yield* sql`ALTER TABLE autonomous_cycles
              ADD state text DEFAULT 'COMPLETED',
              ADD terminal_at timestamptz DEFAULT '2026-09-08T17:03:30Z',
              ADD submission_cutoff_at timestamptz,
              ADD submission_open_at timestamptz,
              ADD qualification_run_id text,
              ADD strategy_name text DEFAULT 'jev',
              ADD strategy_protocol_hash text,
              ADD schema_version text,
              ADD identity_schema_version text,
              ADD snapshot_id text,
              ADD created_at timestamptz DEFAULT '2026-09-08T17:00:00Z'`
            yield* sql`ALTER TABLE intents ADD state_version integer DEFAULT 1`
            yield* sql`CREATE TEMP TABLE authority_generations (
              generation_hash text, account_id text, maximum text, activation_schema_version text,
              qualification_run_id text, research_plan_hash text, strategy_protocol_hash text,
              broker_environment text DEFAULT 'sandbox',
              previous_generation_hash text, proof_plan_hash text, authority_version bigint, activated_at timestamptz,
              broker_identity_schema_version text DEFAULT 'bayn.broker-identity.v2',
              broker_identity_hash text DEFAULT 'identity', broker_provider text DEFAULT 'alpaca'
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO authority_generations (
              generation_hash,account_id,maximum,activation_schema_version,
              qualification_run_id,research_plan_hash,strategy_protocol_hash,broker_environment
            ) VALUES (
              ${generationHash}, 'account', 'PAPER', 'bayn.paper-authority-generation.v3',
              NULL, ${researchPlanHash}, 'protocol', 'sandbox'
            )`
            yield* sql`CREATE TEMP TABLE authority_state (
              singleton boolean, generation_hash text, maximum text, effective text, kill_state text,
              reason text, version integer, updated_at timestamptz
            ) ON COMMIT DROP`
            const restriction = 'execution cycle loop restricted effective authority: run-cycle-pass: timeout'
            yield* sql`INSERT INTO authority_state VALUES (
              true, ${generationHash}, 'PAPER', 'OBSERVE', 'ACTIVE', ${restriction}, 3,
              '2026-09-08T17:01:30Z'
            )`
            const store = yield* BlockedCycleIntentStore
            const settle = store.settleCurrentTerminalGeneration({
              accountId: 'account',
              observedAt: '2026-09-08T17:04:00.000Z',
            })
            expect(yield* settle).toMatchObject({
              _tag: 'TerminalGenerationSettled',
              authorityGenerationHash: generationHash,
              blockedCycleCount: 0,
              terminalIntentCount: 1,
            })
            yield* sql`INSERT INTO fills(account_id,broker_order_id,intent_id) VALUES ('account', 'broker-order', 'intent')`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`DELETE FROM fills`
            yield* sql`UPDATE orders SET filled_quantity_atoms = 1000000`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE orders SET filled_quantity_atoms = 0`
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:03:00Z'`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:02:00Z'`
            yield* sql`UPDATE autonomous_cycles SET terminal_at = '2026-09-08T17:01:00Z'`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE autonomous_cycles SET terminal_at = '2026-09-08T17:05:00Z'`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE autonomous_cycles SET terminal_at = '2026-09-08T17:03:30Z'`
            yield* sql`UPDATE intents SET terminal_outcome = 'REJECTED'`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE intents SET terminal_outcome = 'CANCELED'`
            yield* sql`UPDATE orders SET filled_quantity_atoms = 1000000`
            yield* sql`INSERT INTO fills(account_id,broker_order_id,intent_id)
              VALUES ('account', 'broker-order', 'intent')`
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
              VALUES ('closed-partial-entry', 'account', 0, '2026-09-08T17:02:30Z')`
            expect(yield* settle).toMatchObject({
              _tag: 'TerminalGenerationSettled',
              authorityGenerationHash: generationHash,
              blockedCycleCount: 0,
              terminalIntentCount: 1,
            })
            yield* sql`UPDATE position_snapshots SET position_count = 1`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE position_snapshots SET position_count = 0`
            yield* sql`UPDATE fills SET quantity_atoms = 500000`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE fills SET quantity_atoms = 1000000`
            yield* sql`UPDATE authority_state SET updated_at = '2026-09-08T17:03:40Z'`
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
              VALUES ('flat-after-idle-timeout', 'account', 0, '2026-09-08T17:03:45Z')`
            yield* sql`INSERT INTO reconciliations VALUES (
              'account', 'EXACT', 'state', 'state', '[]'::jsonb, '2026-09-08T17:03:50Z'
            )`
            expect(yield* settle, 'a fully evidenced trade before an idle timeout remains recoverable').toMatchObject({
              _tag: 'TerminalGenerationSettled',
              authorityGenerationHash: generationHash,
              terminalIntentCount: 1,
            })
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,decision_hash,document) VALUES (
              'incomplete-cycle', 'incomplete-decision',
              ${sql.json({ bindings: { authorityGenerationHash: generationHash } })}
            )`
            expect(yield* settle, 'one completed trade cannot hide another incomplete decision').toEqual({
              _tag: 'NoTerminalGeneration',
            })
            yield* sql`DELETE FROM autonomous_cycle_shadow_decisions WHERE cycle_id = 'incomplete-cycle'`
            yield* sql`UPDATE position_snapshots SET ingestion_order_trusted = false WHERE snapshot_id = 'flat-after-idle-timeout'`
            expect(yield* settle, 'an untrusted later position cannot authorize idle recovery').toEqual({
              _tag: 'NoTerminalGeneration',
            })
            yield* sql`UPDATE position_snapshots SET ingestion_order_trusted = true WHERE snapshot_id = 'flat-after-idle-timeout'`
            expect(yield* settle).toMatchObject({ _tag: 'TerminalGenerationSettled' })
            yield* sql`UPDATE autonomous_cycles SET state = 'ACTIVE'`
            expect(yield* settle, 'an active cycle still owns recovery').toEqual({ _tag: 'NoTerminalGeneration' })
            yield* sql`UPDATE autonomous_cycles SET state = 'COMPLETED'`
            yield* sql`UPDATE authority_state SET updated_at = '2026-09-08T17:01:30Z'`
            yield* sql`UPDATE authority_state SET reason = 'operator kill switch'`
            expect(yield* settle).toEqual({ _tag: 'NoTerminalGeneration' })
            const authority = yield* sql`SELECT effective, kill_state FROM authority_state`
            expect(authority).toEqual([{ effective: 'OBSERVE', kill_state: 'ACTIVE' }])

            yield* sql`UPDATE authority_generations SET proof_plan_hash = ${researchPlanHash}`
            yield* sql`INSERT INTO authority_generations (
              generation_hash, previous_generation_hash, maximum, authority_version, activated_at, account_id
            ) VALUES ('successor', ${generationHash}, 'OBSERVE', 4, '2026-09-08T17:05:00Z', 'account')`
            yield* sql`UPDATE authority_state SET reason = ${restriction}`
            yield* sql`ALTER TABLE reconciliations ADD reconciliation_id text DEFAULT 'reconciliation'`
            yield* sql`TRUNCATE position_snapshots`
            yield* sql`CREATE INDEX ON position_snapshots (account_id, observed_at DESC)`
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at)
              SELECT sequence::text, 'account', 0,
                '2026-09-08T17:00:00Z'::timestamptz - sequence * interval '1 second'
              FROM generate_series(1, 100000) AS sequence`
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at) VALUES (
              'current', 'account', 0, '2026-09-08T17:02:00Z'
            )`
            yield* sql`ANALYZE position_snapshots`
            const rearmEligible = sql`SELECT research_paper_rearm_eligible(
              'successor', 4, '2026-09-08T17:05:00Z'::timestamptz
            ) AS eligible`.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ eligible: Schema.Boolean })]))),
              Effect.map(([row]) => row.eligible),
            )
            expect(yield* rearmEligible).toBe(true)
            yield* sql`UPDATE authority_state SET reason = ${'reconciliation discrepancy ' + 'a'.repeat(64)}`
            expect(yield* rearmEligible).toBe(true)
            yield* sql`UPDATE position_snapshots SET position_count = 1 WHERE snapshot_id = 'current'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE position_snapshots SET position_count = 0,
              observed_at = '2026-09-08T17:04:00Z' WHERE snapshot_id = 'current'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE position_snapshots SET observed_at = '2026-09-08T17:02:00Z'
              WHERE snapshot_id = 'current'`
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at) VALUES (
              'z-tied', 'account', 1, '2026-09-08T17:02:00Z'
            )`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE position_snapshots SET position_count = 0 WHERE snapshot_id = 'z-tied'`
            expect(yield* rearmEligible).toBe(true)
            yield* sql`INSERT INTO position_snapshots(snapshot_id,account_id,position_count,observed_at) VALUES (
              'foreign', 'other-account', 1, '2026-09-08T17:04:00Z'
            )`
            expect(yield* rearmEligible).toBe(true)
            yield* sql`UPDATE mutation_events SET event_type = 'SUBMIT_STARTED' WHERE sequence = 350`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE mutation_events SET event_type = 'RECOVERY_FOUND' WHERE sequence = 350`
            yield* sql`UPDATE authority_state SET reason = 'operator kill switch'`
            expect(yield* rearmEligible).toBe(false)

            // Expiry with zero executions has no qualified performance receipt. The real migrated
            // rearm predicate must accept a settled empty/NO_TRADE mandate, without weakening
            // account settlement or treating the missing performance as profitable.
            yield* sql`CREATE TEMP TABLE accounting_transactions (intent_id text) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_forward_performance_receipts (
              authority_generation_hash text
            ) ON COMMIT DROP`
            yield* sql`DELETE FROM fills`
            yield* sql`UPDATE orders SET filled_quantity_atoms = 0`
            yield* sql`UPDATE autonomous_cycles SET qualification_run_id = ${researchPlanHash},
              strategy_protocol_hash = 'protocol'`
            for (const expiry of [
              executionActivationExpiredRestrictionReason,
              legacyExecutionActivationExpiredRestrictionReason,
            ]) {
              yield* sql`UPDATE authority_state SET reason = ${expiry}`
              expect(yield* rearmEligible).toBe(true)
              yield* sql`UPDATE autonomous_cycles SET state = 'NO_TRADE'`
              expect(yield* rearmEligible).toBe(true)
            }
            const expiredState = yield* sql`SELECT * FROM authority_state`
            yield* sql`INSERT INTO fills(account_id,broker_order_id,intent_id) VALUES ('account','broker-order','intent')`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`DELETE FROM fills`
            yield* sql`UPDATE orders SET filled_quantity_atoms = 1`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE orders SET filled_quantity_atoms = 0`
            yield* sql`INSERT INTO accounting_transactions VALUES ('intent')`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`DELETE FROM accounting_transactions`
            yield* sql`UPDATE intents SET state = 'SUBMITTING'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE intents SET state = 'TERMINAL'`
            yield* sql`UPDATE mutation_events SET event_type = 'SUBMIT_STARTED' WHERE sequence = 350`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE mutation_events SET event_type = 'RECOVERY_FOUND' WHERE sequence = 350`
            yield* sql`UPDATE autonomous_cycles SET state = 'ACTIVE'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE autonomous_cycles SET state = 'NO_TRADE'`
            yield* sql`UPDATE orders SET status = 'NEW'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE orders SET status = 'CANCELED', intent_id = NULL`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE orders SET intent_id = 'intent'`
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:04:00Z'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE broker_events SET observed_at = '2026-09-08T17:02:00Z'`
            yield* sql`UPDATE position_snapshots SET position_count = 1 WHERE snapshot_id = 'z-tied'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE position_snapshots SET position_count = 0 WHERE snapshot_id = 'z-tied'`
            expect(yield* rearmEligible).toBe(true)
            expect(yield* sql`SELECT * FROM authority_state`).toEqual(expiredState)
            expect(yield* sql`SELECT * FROM autonomous_forward_performance_receipts`).toHaveLength(0)

            // A mandate that expired before creating any cycle/intent must also be able to retire.
            yield* sql`DELETE FROM autonomous_cycle_shadow_decisions`
            yield* sql`DELETE FROM autonomous_cycles`
            yield* sql`DELETE FROM mutation_events`
            yield* sql`DELETE FROM orders`
            yield* sql`DELETE FROM broker_events`
            yield* sql`DELETE FROM intents`
            expect(yield* rearmEligible).toBe(true)
            yield* sql`UPDATE position_snapshots SET position_count = 1 WHERE snapshot_id = 'z-tied'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE position_snapshots SET position_count = 0 WHERE snapshot_id = 'z-tied'`
            yield* sql`UPDATE authority_state SET updated_at = '2026-09-08T17:04:00Z'`
            expect(yield* rearmEligible).toBe(false)
            yield* sql`UPDATE authority_state SET updated_at = '2026-09-08T17:01:30Z', reason = 'operator kill switch'`
            expect(yield* rearmEligible).toBe(false)
          }),
        )
      }).pipe(Effect.provide(BlockedCycleIntentStoreLive)),
    )
  }, 15_000)
})
