import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Exit, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import { marketCalendarSchemaVersion, marketCalendarSource } from '../broker/alpaca/model'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { OrderSide } from '../execution/contracts'
import {
  ExecutionControllerOutcome,
  ExecutionControllerStatusStore,
  ExecutionControllerStatusStoreError,
} from '../execution/controller-status'
import { decideExecutionControllerDeactivation, type ExecutionControllerState } from '../execution/controller'
import { executeNativeExecutionAdvance, projectExecutionControllerState } from '../composition/native-execution-runtime'
import { TransientExecutionFailure } from '../execution/advance'
import { executionControllerPlanHash } from '../execution/controller-plan'
import { canonicalHashV1Result } from '../hash'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceSnapshotId,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
  type ExitAdviceStepDispatch,
} from '../jev/exit-advice'
import { decideJevPositionHold } from '../jev/hold'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { decodeJevProtocol } from '../jev/protocol'
import { jevPricingQuery } from '../jev/runtime'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { isProtectedEntryTarget } from '../strategy/runtime-decision'
import { readSystemControllerPasses } from '../system-assessment/capture-queries'
import { persistenceDocumentFixture } from '../system-assessment/decision-persistence.test-support'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { ExecutionControllerStatusStoreLive } from './execution-controller-status-postgres'
import { PostgresClientLive } from './postgres-client'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { makeCycleStore } from '../cycle/store/postgres'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { candidateObservationFixture } from '../testing/candidate-observation-fixture'
import { CandidateObservationStoreLive } from './candidate-observation-postgres'
import { defaultJevProtocolDocument } from '../jev/protocol'
import {
  migratePostgresSchemaWhere,
  resetAndMigratePostgresSchema,
  resetAndMigratePostgresSchemaWhere,
} from '../testing/postgres-schema.test-support'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const config = {
  ...fixtureConfig,
  operationTimeoutMs: 5_000,
  postgres: { url: Redacted.make(testUrl), tls: false, caPath: '/unused' },
}

const makeRuntime = () =>
  ManagedRuntime.make(
    Layer.mergeAll(ExecutionControllerStatusStoreLive, CandidateObservationStoreLive).pipe(
      Layer.provideMerge(PostgresClientLive(config)),
      Layer.provideMerge(NodeServices.layer),
    ),
  )

const resetDatabase = resetAndMigratePostgresSchema

describePostgres('PostgreSQL execution controller diagnostics', () => {
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(() => {
    const parsed = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test')) {
      throw new Error('BAYN_TEST_POSTGRES_URL must target a local database whose name ends in _test')
    }
    runtime = makeRuntime()
  })

  beforeEach(async () => {
    await runtime.runPromise(resetDatabase)
  })

  afterAll(async () => {
    await runtime?.dispose()
  })

  test('records exact candidate evidence once and rejects conflicting replay, mutation, and orphaned cycles', async () => {
    const fixture = candidateObservationFixture()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* CandidateObservationStore
        const cycles = yield* makeCycleStore()
        const orphan = yield* Effect.exit(store.record(fixture.observation))
        expect(orphan._tag).toBe('Failure')
        yield* cycles.acquire(fixture.draft, fixture.cycle.createdAt)
        yield* store.record(fixture.observation)
        yield* store.record(fixture.observation)
        const persisted =
          yield* sql`SELECT content_hash, candidate_observation_payload(payload) AS payload FROM intraday_candidate_observations`
        expect(persisted).toEqual([
          { content_hash: fixture.observation.contentHash, payload: fixture.observation.payload },
        ])
        const altered = yield* Effect.exit(
          store.record({
            ...fixture.observation,
            payload: { ...fixture.observation.payload, authorityGenerationHash: 'c'.repeat(64) },
          }),
        )
        const update = yield* Effect.exit(
          sql`UPDATE intraday_candidate_observations SET content_hash = ${'d'.repeat(64)}`,
        )
        const remove = yield* Effect.exit(sql`DELETE FROM intraday_candidate_observations`)
        const truncate = yield* Effect.exit(sql`TRUNCATE intraday_candidate_observations`)
        for (const failure of [altered, update, remove, truncate]) expect(failure._tag).toBe('Failure')
        expect(yield* sql`SELECT count(*)::integer AS count FROM intraday_candidate_observations`).toEqual([
          { count: 1 },
        ])
      }),
    )
  })

  test('applies, replays, advances, and rejects conflicting controller projections', async () => {
    const activation = {
      schemaVersion: 1 as const,
      controllerKey: 'primary',
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 3,
      nextSequence: 8,
    }
    const completion = {
      ...activation,
      nextSequence: 9,
      lastSequence: 8,
      lastOutcome: ExecutionControllerOutcome.Waiting,
      lastReceiptHash: 'a'.repeat(64),
      completedAt: '2026-08-13T17:00:00.000Z',
      nextDueAt: '2026-08-13T17:00:30.000Z',
      lastPass: {
        result: 'SUCCESS' as const,
        observedAt: '2026-08-13T17:00:00.000Z',
        outcome: 'RECOVERED' as const,
        recoveryAction: 'WAITING' as const,
        readiness: {
          reason: DecisionReadinessReason.SnapshotUnavailable as const,
          message: 'missing range-completion bar',
          symbol: 'IWM',
        },
      },
    }

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ExecutionControllerStatusStore
        const applied = yield* store.project(activation)
        const replayed = yield* store.project(activation)
        const conflict = yield* store.project({ ...activation, planHash: 'e'.repeat(64) }).pipe(Effect.flip)
        const completed = yield* store.project(completion)
        const altered = yield* store
          .project({
            ...completion,
            lastPass: { ...completion.lastPass, readiness: { ...completion.lastPass.readiness, symbol: 'SMH' } },
          })
          .pipe(Effect.flip)
        const stale = yield* store.project(activation)
        return { applied, replayed, conflict, completed, altered, stale, stored: yield* store.read('primary') }
      }),
    )

    expect(result.applied).toEqual({ _tag: 'Applied', status: activation })
    expect(result.replayed).toEqual({ _tag: 'Replayed', status: activation })
    expect(result.conflict).toMatchObject({ operation: 'project', failure: 'conflict' })
    expect(result.completed).toEqual({ _tag: 'Applied', status: completion })
    expect(result.altered).toMatchObject({ failure: 'conflict' })
    expect(result.stale).toEqual({ _tag: 'Stale', status: completion })
    expect(result.stored).toEqual(completion)
  })

  test('retains the broker opening across failed passes and replaces it only with new calendar evidence', async () => {
    const policy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(defaultJevProtocolDocument.executionModel))
    const evaluatedAt = '2026-11-27T14:20:00.000Z'
    const date = '2026-11-27'
    const openAt = '2026-11-27T14:30:00.000Z'
    const closeAt = '2026-11-27T18:00:00.000Z'
    const calendar = {
      schemaVersion: marketCalendarSchemaVersion,
      source: marketCalendarSource,
      requestedRange: { start: date, end: date },
      timeZone: 'UTC' as const,
      sessions: [{ date, openAt, closeAt }],
      providerSessions: [
        { date, regularOpenAt: openAt, regularCloseAt: closeAt, sessionOpenAt: openAt, sessionCloseAt: closeAt },
      ],
      normalizedResponseHash: 'a'.repeat(64),
    } as const
    const proof = {
      schemaVersion: 'bayn.closed-entry-window.v1' as const,
      accountId: 'paper-account',
      authorityGenerationHash: 'b'.repeat(64),
      strategyProtocolHash: 'c'.repeat(64),
      evaluatedAt,
      decidedAt: evaluatedAt,
      executionPolicy: policy,
      calendar,
      calendarRead: { requestId: 'calendar', status: 200, contentHash: 'a'.repeat(64), observedAt: evaluatedAt },
    }
    const completion = {
      schemaVersion: 1 as const,
      controllerKey: 'primary',
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 1,
      nextSequence: 2,
      lastSequence: 1,
      lastOutcome: ExecutionControllerOutcome.Waiting,
      lastReceiptHash: 'd'.repeat(64),
      completedAt: evaluatedAt,
      lastPass: {
        result: 'SUCCESS' as const,
        outcome: 'WINDOW_CLOSED' as const,
        observedAt: evaluatedAt,
        closedEntryWindow: proof,
      },
    }
    const expectedSession = {
      date,
      submissionOpenAt: '2026-11-27T14:30:00.000Z',
      firstObservationAt: '2026-11-27T14:31:02.000Z',
      submissionCutoffAt: '2026-11-27T17:55:00.000Z',
    } as const
    const failure = {
      ...completion,
      nextSequence: 3,
      lastSequence: 2,
      lastOutcome: ExecutionControllerOutcome.Blocked,
      lastReceiptHash: 'e'.repeat(64),
      completedAt: '2026-11-27T14:32:00.000Z',
      lastPass: {
        result: 'FAILURE' as const,
        operation: 'acquire-cycle' as const,
        failure: 'database' as const,
        observedAt: '2026-11-27T14:32:00.000Z',
        message: 'failed to create the first cycle',
      },
    }
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ExecutionControllerStatusStore
        yield* store.project(completion)
        yield* store.project(failure)
        expect(yield* store.read('primary')).toEqual({ ...failure, expectedSession })
        expect(yield* store.project(completion)).toMatchObject({ _tag: 'Stale', status: { expectedSession } })

        yield* store.project({
          ...completion,
          nextSequence: 4,
          lastSequence: 3,
          lastPass: {
            ...completion.lastPass,
            closedEntryWindow: { ...proof, calendar: { ...calendar, sessions: [], providerSessions: [] } },
          },
        })
        expect(yield* store.read('primary')).not.toHaveProperty('expectedSession')

        yield* store.project({ ...completion, nextSequence: 5, lastSequence: 4 })
        yield* store.project({
          schemaVersion: 1,
          controllerKey: completion.controllerKey,
          active: true,
          epoch: 2,
          planHash: '1'.repeat(64),
          nextSequence: 5,
        })
        expect(yield* store.read('primary')).not.toHaveProperty('expectedSession')
      }),
    )
  })

  test.each([false, true])(
    'replays deactivation without rewriting an existing projection (retained pass: %s)',
    async (retainedPass) => {
      const controllerKey = 'a'.repeat(64)
      const completion = {
        schemaVersion: 1 as const,
        controllerKey,
        planHash: 'f'.repeat(64),
        active: true,
        epoch: 3,
        nextSequence: 9,
        lastSequence: 8,
        lastOutcome: ExecutionControllerOutcome.Waiting,
        lastReceiptHash: 'b'.repeat(64),
        completedAt: '2026-08-13T17:00:00.000Z',
        nextDueAt: '2026-08-13T17:00:30.000Z',
        lastPass: {
          result: 'SUCCESS' as const,
          observedAt: '2026-08-13T17:00:00.000Z',
          outcome: 'WINDOW_CLOSED' as const,
        },
      }
      const state: ExecutionControllerState = {
        schemaVersion: 1,
        active: true,
        epoch: completion.epoch,
        planHash: completion.planHash,
        sourceRevision: 'c'.repeat(40),
        initialSequence: 8,
        nextSequence: completion.nextSequence,
        nextDueAt: completion.nextDueAt,
        lastCompletion: {
          sequence: completion.lastSequence,
          outcome: completion.lastOutcome,
          receiptHash: completion.lastReceiptHash,
          completedAt: completion.completedAt,
        },
      }
      const request = {
        schemaVersion: 'bayn.execution-controller-deactivation.v1' as const,
        controllerKey,
        epoch: state.epoch,
        planHash: state.planHash,
        sourceRevision: state.sourceRevision,
      }
      const deactivated = Result.getOrThrow(decideExecutionControllerDeactivation(state, request))
      const replayed = Result.getOrThrow(decideExecutionControllerDeactivation(deactivated.state, request))
      expect(replayed._tag).toBe('Replayed')
      await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* ExecutionControllerStatusStore
          yield* store.project(completion)
          if (retainedPass) {
            const { nextDueAt: _nextDueAt, ...withoutDue } = completion
            yield* store.project({ ...withoutDue, active: false, epoch: deactivated.state.epoch })
          } else {
            yield* projectExecutionControllerState(controllerKey, deactivated.state, store)
          }
          const before = yield* store.read(controllerKey)
          expect(before).toMatchObject({ active: false, epoch: 4 })
          if (retainedPass) expect(before).toHaveProperty('lastPass', completion.lastPass)
          else expect(before).not.toHaveProperty('lastPass')
          yield* projectExecutionControllerState(controllerKey, replayed.state, store)
          expect(yield* store.read(controllerKey)).toEqual(before)
          const passes = yield* readSystemControllerPasses(
            controllerKey,
            state.planHash,
            '2026-08-13T16:59:00.000Z',
            '2026-08-13T17:01:00.000Z',
            '2026-08-13T17:02:00.000Z',
          )
          expect(passes).toHaveLength(1)
          expect(passes[0]).toMatchObject({ epoch: state.epoch, receiptHash: completion.lastReceiptHash })
        }),
      )
    },
  )

  test('supports explicit inactive plan activation and clears inherited completion evidence', async () => {
    const old = {
      schemaVersion: 1 as const,
      controllerKey: 'primary',
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 3,
      nextSequence: 9,
      lastSequence: 8,
      lastOutcome: ExecutionControllerOutcome.Blocked,
      lastReceiptHash: 'a'.repeat(64),
      completedAt: '2026-08-13T17:00:00.000Z',
      nextDueAt: '2026-08-13T17:00:30.000Z',
    }
    const { nextDueAt: _nextDueAt, ...withoutDue } = old
    const inactive = { ...withoutDue, active: false, epoch: 4 }
    const next = {
      schemaVersion: 1 as const,
      controllerKey: 'primary',
      planHash: 'd'.repeat(64),
      active: true,
      epoch: 4,
      nextSequence: 9,
    }

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ExecutionControllerStatusStore
        yield* store.project(old)
        const deactivated = yield* store.project(inactive)
        const inherited = yield* store.project({ ...inactive, planHash: next.planHash, active: true }).pipe(Effect.flip)
        const activated = yield* store.project(next)
        return { deactivated, inherited, activated, stored: yield* store.read('primary') }
      }),
    )

    expect(result.deactivated).toEqual({ _tag: 'Applied', status: inactive })
    expect(result.inherited).toMatchObject({ operation: 'project', failure: 'conflict' })
    expect(result.activated).toEqual({ _tag: 'Applied', status: next })
    expect(result.stored).toEqual(next)
  })

  test('atomically projects a changed controller plan once without an inactive or inherited completion state', async () => {
    const controllerKey = 'a'.repeat(64)
    const old = {
      schemaVersion: 1 as const,
      controllerKey,
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 3,
      nextSequence: 9,
      lastSequence: 8,
      lastOutcome: ExecutionControllerOutcome.Waiting,
      lastReceiptHash: 'b'.repeat(64),
      completedAt: '2026-11-09T18:00:00.000Z',
      nextDueAt: '2026-11-09T18:00:30.000Z',
    }
    const successor: ExecutionControllerState = {
      schemaVersion: 1,
      active: true,
      epoch: 4,
      planHash: 'd'.repeat(64),
      sourceRevision: 'c'.repeat(40),
      initialSequence: 9,
      nextSequence: 9,
    }
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* ExecutionControllerStatusStore
        yield* store.project(old)
        yield* sql`
          CREATE TABLE controller_test_updates (
            active boolean NOT NULL,
            epoch bigint NOT NULL,
            plan_hash text NOT NULL,
            has_completion boolean NOT NULL
          )
        `
        yield* sql`
          CREATE FUNCTION record_controller_test_update() RETURNS trigger LANGUAGE plpgsql AS $function$
          BEGIN
            INSERT INTO controller_test_updates(active, epoch, plan_hash, has_completion)
            VALUES (
              NEW.active, NEW.epoch, NEW.plan_hash,
              NEW.last_sequence IS NOT NULL OR NEW.last_outcome IS NOT NULL OR NEW.last_receipt_hash IS NOT NULL
                OR NEW.completed_at IS NOT NULL OR NEW.next_due_at IS NOT NULL OR NEW.last_pass IS NOT NULL
            );
            RETURN NEW;
          END
          $function$
        `
        yield* sql`
          CREATE TRIGGER controller_test_update
          AFTER UPDATE ON execution_controller_status
          FOR EACH ROW EXECUTE FUNCTION record_controller_test_update()
        `
        yield* projectExecutionControllerState(controllerKey, successor, store)
        const expected = {
          schemaVersion: 1 as const,
          controllerKey,
          planHash: successor.planHash,
          active: true,
          epoch: 4,
          nextSequence: 9,
        }
        expect(yield* store.read(controllerKey)).toEqual(expected)
        yield* projectExecutionControllerState(controllerKey, successor, store)
        expect(yield* store.project(old)).toEqual({ _tag: 'Stale', status: expected })
        expect(
          yield* sql`SELECT active, epoch::integer AS epoch, plan_hash, has_completion FROM controller_test_updates`,
        ).toEqual([{ active: true, epoch: 4, plan_hash: successor.planHash, has_completion: false }])
      }),
    )
  })

  test('the database rejects plan rotations that skip epochs, move sequence, or retain completion evidence', async () => {
    const old = {
      schemaVersion: 1 as const,
      controllerKey: 'primary',
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 3,
      nextSequence: 9,
      lastSequence: 8,
      lastOutcome: ExecutionControllerOutcome.Waiting,
      lastReceiptHash: 'a'.repeat(64),
      completedAt: '2026-11-09T18:00:00.000Z',
      nextDueAt: '2026-11-09T18:00:30.000Z',
    }
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* ExecutionControllerStatusStore
        yield* store.project(old)
        for (const candidate of [
          { epoch: 3, nextSequence: 9, active: true, retainCompletion: false },
          { epoch: 5, nextSequence: 9, active: true, retainCompletion: false },
          { epoch: 4, nextSequence: 8, active: true, retainCompletion: false },
          { epoch: 4, nextSequence: 10, active: true, retainCompletion: false },
          { epoch: 4, nextSequence: 9, active: false, retainCompletion: false },
          { epoch: 4, nextSequence: 9, active: true, retainCompletion: true },
        ]) {
          const rejected = yield* Effect.exit(sql`
            UPDATE execution_controller_status SET
              plan_hash = ${'d'.repeat(64)},
              active = ${candidate.active},
              epoch = ${candidate.epoch},
              next_sequence = ${candidate.nextSequence},
              last_sequence = ${candidate.retainCompletion ? old.lastSequence : null},
              last_outcome = ${candidate.retainCompletion ? old.lastOutcome : null},
              last_receipt_hash = ${candidate.retainCompletion ? old.lastReceiptHash : null},
              completed_at = ${candidate.retainCompletion ? old.completedAt : null}::timestamptz,
              next_due_at = ${candidate.retainCompletion ? old.nextDueAt : null}::timestamptz,
              last_pass = NULL
            WHERE controller_key = ${old.controllerKey}
          `)
          expect(rejected._tag).toBe('Failure')
          expect(yield* store.read(old.controllerKey)).toEqual(old)
        }
      }),
    )
  })

  test('does not silently rebind a retired unbound plan at the same epoch and sequence', async () => {
    const retired = {
      schemaVersion: 1 as const,
      controllerKey: 'retired',
      planHash: '0'.repeat(64),
      active: true,
      epoch: 3,
      nextSequence: 9,
      lastSequence: 8,
      lastOutcome: ExecutionControllerOutcome.Blocked,
      lastReceiptHash: 'a'.repeat(64),
      completedAt: '2026-08-13T17:00:00.000Z',
      nextDueAt: '2026-08-13T17:00:30.000Z',
    }
    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ExecutionControllerStatusStore
        yield* store.project(retired)
        const rebound = yield* store.project({ ...retired, planHash: 'f'.repeat(64) }).pipe(Effect.flip)
        return { rebound, stored: yield* store.read('retired') }
      }),
    )
    expect(result.rebound).toMatchObject({ operation: 'project', failure: 'conflict' })
    expect(result.stored).toEqual(retired)
  })

  test('normalizes the exact pre-cutover every-session pass observation at the persistence boundary', async () => {
    const stored = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`
          INSERT INTO execution_controller_status (
            controller_key,
            plan_hash,
            active,
            epoch,
            next_sequence,
            last_sequence,
            last_outcome,
            last_receipt_hash,
            completed_at,
            next_due_at,
            last_pass
          ) VALUES (
            'historical',
            ${'f'.repeat(64)},
            true,
            3,
            9,
            8,
            'Blocked',
            ${'a'.repeat(64)},
            '2026-08-13T17:00:00.000Z',
            '2026-08-13T17:00:30.000Z',
            ${sql.json({
              result: 'SUCCESS',
              observedAt: '2026-08-13T17:00:00.000Z',
              outcome: 'RECOVERED',
              cadence: 'EVERY_SESSION',
            })}
          )
        `
        return yield* (yield* ExecutionControllerStatusStore).read('historical')
      }),
    )

    expect(stored).toEqual({
      schemaVersion: 1,
      controllerKey: 'historical',
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 3,
      nextSequence: 9,
      lastSequence: 8,
      lastOutcome: ExecutionControllerOutcome.Blocked,
      lastReceiptHash: 'a'.repeat(64),
      completedAt: '2026-08-13T17:00:00.000Z',
      nextDueAt: '2026-08-13T17:00:30.000Z',
      lastPass: {
        result: 'SUCCESS',
        observedAt: '2026-08-13T17:00:00.000Z',
        outcome: 'RECOVERED',
      },
    })
  })

  test('deduplicates unchanged positionHold orders via verified references, supports readForAdvance, and rejects forged refs', async () => {
    const entryDoc = await Effect.runPromise(persistenceDocumentFixture)
    const entryStrategy = entryDoc.strategyDecision
    if (!isProtectedEntryTarget(entryStrategy)) throw new Error('Expected protected entry target')
    const symbol = entryStrategy.selectedSymbols[0]!
    const plan = entryStrategy.exitPolicy.plans[symbol]!
    const accountId = entryDoc.bindings.accountId
    const entryObservedAt = entryStrategy.evidence.observation.observedAt
    const holdObservedAt = new Date(Date.parse(entryObservedAt) + 60_000).toISOString()
    const managed = nativeJevFixture(JevPurpose.Manage, holdObservedAt, accountId)
    if (managed.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const entryPrice =
      'maximumEntryPriceMicros' in plan.levels
        ? BigInt(plan.levels.maximumEntryPriceMicros)
        : BigInt(plan.levels.minimumEntryPriceMicros)
    const safePrice = (BigInt(plan.levels.stopPriceMicros) + BigInt(plan.levels.profitLimitPriceMicros)) / 2n
    const previous = managed.portfolio.brokerState
    const state = {
      ...previous,
      positions: previous.positions.map((p) => ({
        ...p,
        symbol,
        quantityAtoms: '5000000000',
        averageEntryPriceMicros: entryPrice.toString(),
        costBasisMicros: (entryPrice * 5n).toString(),
        marketPriceMicros: safePrice.toString(),
        marketValueMicros: (safePrice * 5n).toString(),
        unrealizedPnlMicros: ((safePrice - entryPrice) * 5n).toString(),
      })),
      orders: previous.orders.map((o) => ({ ...o, symbol, side: OrderSide.Buy })),
    }
    const stateHash = Result.getOrThrow(reconciledStateHash(state))
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...managed.portfolio,
        entryDecisionHash: entryDoc.contentHash,
        exitPolicy: entryStrategy.exitPolicy,
        entryFills: managed.portfolio.entryFills.map((f) => ({
          ...f,
          symbol,
          side: OrderSide.Buy,
          priceAtoms: (entryPrice * 1000n).toString(),
          occurredAt: entryObservedAt,
        })),
        brokerState: {
          ...state,
          reconciliation: { ...previous.reconciliation, expectedHash: stateHash, observedHash: stateHash },
        },
      }),
    )
    const query = Result.getOrThrow(
      jevPricingQuery(
        managed.draft,
        managed.protocol,
        managed.snapshot.manifest.calendar,
        holdObservedAt,
        [symbol],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const raw = makeIntradayMomentumTestSnapshot(managed.protocol, { ...query, archiveWatermarks: [] })
    const bid = Number(safePrice) / 1e6
    const snapshot = streamingFixtureFromRaw(
      { ...raw, quotes: raw.quotes.map((q) => ({ ...q, bidPrice: bid, askPrice: bid + 0.01 })) },
      query,
    ).snapshot
    const hold = Result.getOrThrow(
      decideJevPositionHold({
        cycleId: entryDoc.bindings.cycleId,
        sessionDate: managed.snapshot.manifest.sessionDate,
        protocol: managed.protocol,
        portfolio,
        observedAt: holdObservedAt,
        authorityGenerationHash: entryDoc.bindings.authorityGenerationHash,
        source: { manifest: snapshot.manifest, rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)) },
      }),
    )
    const makeCompletion = (seq: number, receiptChar: string, cloneHold = false) => ({
      schemaVersion: 1 as const,
      controllerKey: 'primary',
      planHash: 'f'.repeat(64),
      active: true,
      epoch: 1,
      nextSequence: seq + 1,
      lastSequence: seq,
      lastOutcome: ExecutionControllerOutcome.Waiting,
      lastReceiptHash: receiptChar.repeat(64),
      completedAt: new Date(Date.parse(holdObservedAt) + seq * 1_000).toISOString(),
      nextDueAt: new Date(Date.parse(holdObservedAt) + (seq + 10) * 1_000).toISOString(),
      lastPass: {
        result: 'SUCCESS' as const,
        outcome: 'RECOVERED' as const,
        recoveryAction: 'WAITING' as const,
        waitReason: 'JEV_POSITION_HELD' as const,
        observedAt: new Date(Date.parse(holdObservedAt) + seq * 1_000).toISOString(),
        positionHold: cloneHold ? structuredClone(hold) : hold,
      },
    })

    const first = makeCompletion(1, 'a')
    const second = makeCompletion(2, 'b')
    const thirdCloned = makeCompletion(3, 'c', true)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* ExecutionControllerStatusStore

        const aborted = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              expect((yield* store.project(first))._tag).toBe('Applied')
              return yield* Effect.fail('rollback')
            }),
          )
          .pipe(Effect.flip)
        expect(aborted).toBe('rollback')
        expect(yield* store.read(first.controllerKey)).toBeNull()

        expect((yield* sql.withTransaction(store.project(first)))._tag).toBe('Applied')
        const [afterFirst] = yield* sql<{ has_inline: boolean; blob_sha_hex: string | null }>`
          SELECT
            last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL AS has_inline,
            encode(last_pass_orders_blob_sha256, 'hex') AS blob_sha_hex
          FROM execution_controller_status WHERE controller_key = 'primary'
        `
        expect(afterFirst?.has_inline).toBe(false)
        expect(afterFirst?.blob_sha_hex).toMatch(/^[0-9a-f]{64}$/)
        expect(yield* store.read('primary')).toEqual(first)
        const statusVersion = sql`SELECT ctid::text, xmin::text FROM execution_controller_status WHERE controller_key='primary'`
        const beforeWitness = yield* statusVersion
        yield* sql`UPDATE execution_controller_status SET last_receipt_hash = last_receipt_hash
          WHERE controller_key = 'primary'`
        expect(yield* statusVersion).toEqual(beforeWitness)

        // 2nd projection (same orders reference) and 3rd (deep-cloned identical orders) both take the orders_blob_sha256 fast path.
        expect((yield* store.project(second))._tag).toBe('Applied')
        const [afterSecond] = yield* sql<{ has_inline: boolean; blob_sha_hex: string | null }>`
          SELECT
            last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL AS has_inline,
            encode(last_pass_orders_blob_sha256, 'hex') AS blob_sha_hex
          FROM execution_controller_status WHERE controller_key = 'primary'
        `
        expect(afterSecond).toEqual(afterFirst)

        expect((yield* store.project(thirdCloned))._tag).toBe('Applied')
        expect(yield* store.read('primary')).toEqual(thirdCloned)
        expect((yield* store.project(thirdCloned))._tag).toBe('Replayed')

        // readForAdvance omits lastPass on a fresh advance and reconstructs full lastPass on an exact replay.
        const freshAdvance = yield* store.readForAdvance!('primary', 1, 4)
        expect(freshAdvance).not.toBeNull()
        expect(freshAdvance).not.toHaveProperty('lastPass')
        const exactReplay = yield* store.readForAdvance!('primary', 1, 3)
        expect(exactReplay).toEqual(thirdCloned)

        // All 3 retained observations slim orders into a single content-addressed blob row and replay byte-identically.
        const [obsStats] = yield* sql<{
          total: number
          slimmed: number
          inline_orders: number
          replayed_orders: number
          order_blobs: number
        }>`
          SELECT
            count(*)::int AS total,
            count(orders_blob_sha256)::int AS slimmed,
            count(*) FILTER (
              WHERE status #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL
            )::int AS inline_orders,
            count(*) FILTER (
              WHERE replay_controller_status(o) #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}'
                = ${sql.json(hold.evidence.portfolio.brokerState.orders)}
            )::int AS replayed_orders,
            (SELECT count(*)::int FROM execution_controller_blob_sources WHERE kind = 'ORDERS') AS order_blobs
          FROM execution_controller_observations o
          WHERE controller_key = 'primary'
        `
        expect(obsStats).toEqual({ total: 3, slimmed: 3, inline_orders: 0, replayed_orders: 3, order_blobs: 1 })

        // Forged, wrong-kind, inline+ref, and direct observation blob-ref inserts are all rejected by PostgreSQL.
        const [sourceMeta] = yield* sql<{ sha_hex: string }>`
          SELECT encode(orders_blob_sha256, 'hex') AS sha_hex
          FROM execution_controller_observations
          WHERE controller_key = 'primary' AND orders_blob_sha256 IS NOT NULL
          LIMIT 1
        `
        // Seed a non-ORDERS blob so we can prove kind='ORDERS' is enforced on last_pass_orders_blob_sha256.
        yield* sql`INSERT INTO execution_controller_observations (controller_key, status)
          VALUES ('calendar-seed', '{"last_pass":{"closedEntryWindow":{"calendar":{"sessions":["2026-08-13"]}}}}'::jsonb)`
        const [calendarMeta] = yield* sql<{ sha_hex: string }>`
          SELECT encode(calendar_blob_sha256, 'hex') AS sha_hex
          FROM execution_controller_observations
          WHERE controller_key = 'calendar-seed'
        `
        for (const invalid of [
          sql`INSERT INTO execution_controller_status (
            controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
            last_receipt_hash, completed_at, last_pass, last_pass_orders_blob_sha256
          ) VALUES (
            'wrong-kind', ${'f'.repeat(64)}, true, 1, 2, 1, 'Waiting', ${'d'.repeat(64)},
            '2026-08-13T17:00:00.000Z', '{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}'::jsonb,
            decode(${calendarMeta!.sha_hex}, 'hex')
          )`,
          sql`INSERT INTO execution_controller_status (
            controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
            last_receipt_hash, completed_at, last_pass, last_pass_orders_blob_sha256
          ) VALUES (
            'bad-ref', ${'f'.repeat(64)}, true, 1, 2, 1, 'Waiting', ${'d'.repeat(64)},
            '2026-08-13T17:00:00.000Z', '{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}'::jsonb,
            decode(${'0'.repeat(64)}, 'hex')
          )`,
          sql`INSERT INTO execution_controller_observations (
            controller_key, status, orders_blob_sha256
          ) VALUES (
            'primary', '{"last_pass":{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}}'::jsonb,
            decode(${sourceMeta!.sha_hex}, 'hex')
          )`,
          sql`INSERT INTO execution_controller_observations (
            controller_key, status, calendar_blob_sha256
          ) VALUES (
            'primary', '{"last_pass":{"closedEntryWindow":{}}}'::jsonb,
            decode(${calendarMeta!.sha_hex}, 'hex')
          )`,
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(invalid))).toBe(true)
        }

        // Database reset while reusing the same store instance invalidates the cached blob hash and falls back cleanly.
        yield* resetDatabase
        expect((yield* store.project(first))._tag).toBe('Applied')
        expect(yield* store.read('primary')).toEqual(first)
      }),
    )
  })

  test('slims all 4 blob paths by >90% with lossless SHA-256 rehydration, fails closed on tamper, and enforces xid8 promoted-column guard', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const controllerKey = 'a'.repeat(64)
        const planHash = 'b'.repeat(64)
        const rev = '1234567890abcdef1234567890abcdef12345678'
        const digest = `sha256:${'c'.repeat(64)}`
        const completedAt = '2026-12-10T15:00:00.000Z'
        const executionIssuedAt = '2026-12-10T14:59:58.000Z'

        const makeLargeBlob = (prefix: string, count: number) =>
          Array.from({ length: count }, (_, idx) => ({
            id: `${prefix}-${idx}`,
            payload: `${prefix}-${idx}-${'x'.repeat(240)}`,
          }))

        const closedEntryWindowStatus = {
          controller_key: controllerKey,
          plan_hash: planHash,
          active: true,
          epoch: 1,
          last_sequence: 1,
          last_receipt_hash: '1'.repeat(64),
          completed_at: completedAt,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'WINDOW_CLOSED',
            observedAt: completedAt,
            executionIssuedAt,
            executionBuild: { sourceRevision: rev, imageDigest: digest },
            closedEntryWindow: {
              schemaVersion: 'bayn.closed-entry-window.v1',
              accountId: 'paper-test',
              calendar: { sessions: makeLargeBlob('cal', 400) },
            },
          },
        }
        const entryAbstentionStatus = {
          controller_key: controllerKey,
          plan_hash: planHash,
          active: true,
          epoch: 1,
          last_sequence: 2,
          last_receipt_hash: '2'.repeat(64),
          completed_at: completedAt,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            observedAt: completedAt,
            executionIssuedAt,
            executionBuild: { sourceRevision: rev, imageDigest: digest },
            entryAbstention: {
              selectedSymbols: [],
              evidence: { candidates: makeLargeBlob('abs', 800) },
            },
          },
        }
        const positionHoldStatus = {
          controller_key: controllerKey,
          plan_hash: planHash,
          active: true,
          epoch: 1,
          last_sequence: 3,
          last_receipt_hash: '3'.repeat(64),
          completed_at: completedAt,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'JEV_POSITION_HELD',
            observedAt: completedAt,
            executionIssuedAt,
            executionBuild: { sourceRevision: rev, imageDigest: digest },
            positionHold: {
              evidence: {
                portfolio: {
                  brokerState: {
                    cash: '100000',
                    orders: makeLargeBlob('ord', 400),
                  },
                },
                source: {
                  bars: makeLargeBlob('src', 400),
                },
              },
            },
          },
        }
        const ordinaryStatus = {
          controller_key: controllerKey,
          plan_hash: planHash,
          active: true,
          epoch: 1,
          last_sequence: 4,
          last_receipt_hash: '4'.repeat(64),
          completed_at: completedAt,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'ALREADY_ACQUIRED',
            observedAt: completedAt,
            executionIssuedAt,
            executionBuild: { sourceRevision: rev, imageDigest: digest },
          },
        }

        const cases = [
          { label: 'closedEntryWindow', original: closedEntryWindowStatus, expectSlimRatio: 0.1 },
          { label: 'entryAbstention', original: entryAbstentionStatus, expectSlimRatio: 0.1 },
          { label: 'positionHold', original: positionHoldStatus, expectSlimRatio: 0.1 },
          { label: 'ordinary', original: ordinaryStatus, expectSlimRatio: 1.0 },
        ] as const

        for (const item of cases) {
          yield* sql`INSERT INTO public.execution_controller_observations (controller_key, status)
            VALUES (${controllerKey}, ${sql.json(item.original)})`
        }

        const rows = yield* sql<{
          last_sequence: string
          slim_bytes: number
          replayed_bytes: number
          replayed: Record<string, unknown>
          trusted: boolean
          plan_hash: string | null
          active: boolean | null
          epoch: string | null
          last_receipt_hash: string | null
          execution_build_source_revision: string | null
          execution_build_image_digest: string | null
          has_last_pass_object: boolean | null
          has_cal: boolean
          has_abs: boolean
          has_ord: boolean
          has_src: boolean
        }>`
          SELECT
            o.last_sequence::text,
            pg_column_size(o.status)::int AS slim_bytes,
            pg_column_size(replay_controller_status(o))::int AS replayed_bytes,
            replay_controller_status(o) AS replayed,
            (o.inserted_xid IS NOT NULL AND o.xmin <> '2'::xid AND o.xmin = o.inserted_xid::xid) AS trusted,
            o.plan_hash,
            o.active,
            o.epoch::text,
            o.last_receipt_hash,
            o.execution_build_source_revision,
            o.execution_build_image_digest,
            o.has_last_pass_object,
            o.calendar_blob_sha256 IS NOT NULL AS has_cal,
            o.entry_abstention_blob_sha256 IS NOT NULL AS has_abs,
            o.orders_blob_sha256 IS NOT NULL AS has_ord,
            o.hold_source_blob_sha256 IS NOT NULL AS has_src
          FROM public.execution_controller_observations AS o
          WHERE o.controller_key = ${controllerKey}
          ORDER BY o.observation_id
        `
        expect(rows).toHaveLength(4)
        for (let i = 0; i < cases.length; i += 1) {
          const item = cases[i]!
          const row = rows[i]!
          expect(row.replayed).toEqual(item.original)
          expect(row.trusted).toBe(true)
          expect(row.plan_hash).toBe(planHash)
          expect(row.active).toBe(true)
          expect(row.epoch).toBe('1')
          expect(row.execution_build_source_revision).toBe(rev)
          expect(row.execution_build_image_digest).toBe(digest)
          expect(row.has_last_pass_object).toBe(true)
          if (item.expectSlimRatio < 1) {
            expect(row.slim_bytes / row.replayed_bytes).toBeLessThan(item.expectSlimRatio)
          }
        }
        expect(rows[0]).toMatchObject({ has_cal: true, has_abs: false, has_ord: false, has_src: false })
        expect(rows[1]).toMatchObject({ has_cal: false, has_abs: true, has_ord: false, has_src: false })
        expect(rows[2]).toMatchObject({ has_cal: false, has_abs: false, has_ord: true, has_src: true })
        expect(rows[3]).toMatchObject({ has_cal: false, has_abs: false, has_ord: false, has_src: false })

        // Verify tampering with each of the 4 blob kinds fails closed in replay_controller_status(o).
        for (const kind of ['CALENDAR', 'ENTRY_ABSTENTION', 'ORDERS', 'HOLD_SOURCE'] as const) {
          const rollback = Symbol(`tamper-${kind}`)
          const outcome = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`ALTER TABLE public.execution_controller_blob_sources
                  DISABLE TRIGGER execution_controller_blob_sources_immutable`
                yield* sql`UPDATE public.execution_controller_blob_sources
                  SET payload = '{"tampered":true}'::jsonb
                  WHERE kind = ${kind}`
                const failedReplay = yield* Effect.exit(
                  sql`SELECT replay_controller_status(o)
                    FROM public.execution_controller_observations AS o
                    WHERE o.controller_key = ${controllerKey}`,
                )
                expect(Exit.isFailure(failedReplay)).toBe(true)
                return yield* Effect.fail(rollback)
              }),
            )
            .pipe(Effect.flip)
          expect(outcome).toBe(rollback)
        }

        // Verify subtransaction (SAVEPOINT) sets xmin <> inserted_xid::xid and promoted-column tamper
        // in a subsequent transaction triggers safe fallback to status JSONB.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SAVEPOINT sub_obs`
            yield* sql`INSERT INTO public.execution_controller_observations (controller_key, status)
              VALUES (${controllerKey}, ${sql.json({
                ...ordinaryStatus,
                last_sequence: 5,
                last_receipt_hash: '5'.repeat(64),
              })})`
            yield* sql`RELEASE SAVEPOINT sub_obs`
          }),
        )
        const [subRow] = yield* sql<{ trusted: boolean }>`
          SELECT (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS trusted
          FROM public.execution_controller_observations
          WHERE controller_key = ${controllerKey} AND last_sequence = 5
        `
        expect(subRow?.trusted).toBe(false)

        // Tamper a promoted column in a new transaction (bypassing immutability trigger): xmin changes,
        // so the tamper guard rejects the promoted column and reads the true value from status JSONB.
        const tamperRollback = Symbol('tamper-promoted')
        const tamperResult = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`ALTER TABLE public.execution_controller_observations
                DISABLE TRIGGER execution_controller_observations_immutable`
              yield* sql`UPDATE public.execution_controller_observations
                SET plan_hash = ${'e'.repeat(64)}, execution_build_source_revision = '0000000000000000000000000000000000000000'
                WHERE controller_key = ${controllerKey} AND last_sequence = 4`
              const [checked] = yield* sql<{
                trusted: boolean
                effective_plan_hash: string
                effective_rev: string
              }>`
                SELECT
                  (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS trusted,
                  CASE
                    WHEN inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid
                    THEN plan_hash
                    ELSE status->>'plan_hash'
                  END AS effective_plan_hash,
                  CASE
                    WHEN inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid
                    THEN execution_build_source_revision
                    ELSE status #>> '{last_pass,executionBuild,sourceRevision}'
                  END AS effective_rev
                FROM public.execution_controller_observations
                WHERE controller_key = ${controllerKey} AND last_sequence = 4
              `
              expect(checked).toEqual({
                trusted: false,
                effective_plan_hash: planHash,
                effective_rev: rev,
              })
              return yield* Effect.fail(tamperRollback)
            }),
          )
          .pipe(Effect.flip)
        expect(tamperResult).toBe(tamperRollback)
      }),
    )
  })

  test('upgrades pre-0292 rows + status refs via zero-rewrite ATTACH PARTITION, prunes weekly partitions, and enforces partition immutability', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* ExecutionControllerStatusStore

        // 1. Seed pre-0292 schema with legacy deduplicated observations and a live execution_controller_status row
        //    holding last_pass_orders_source_id.
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 291)
        const legacyOrders = [{ id: 'legacy-ord-1', qty: '5.00' }]
        const makeLegacyStatus = (seq: number, receiptChar: string) => ({
          controller_key: 'legacy-ctrl',
          plan_hash: 'f'.repeat(64),
          active: true,
          epoch: 1,
          last_sequence: seq,
          last_receipt_hash: receiptChar.repeat(64),
          completed_at: '2026-06-01T15:00:00.000Z',
          last_pass: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'JEV_POSITION_HELD',
            observedAt: '2026-06-01T15:00:00.000Z',
            positionHold: {
              evidence: {
                portfolio: { brokerState: { orders: legacyOrders, cash: '100' } },
              },
            },
          },
        })
        yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
          VALUES
            ('legacy-ctrl', '2026-06-01T15:00:00Z'::timestamptz, ${sql.json(makeLegacyStatus(1, 'a'))}),
            ('legacy-ctrl', '2026-06-01T15:01:00Z'::timestamptz, ${sql.json(makeLegacyStatus(2, 'b'))})`
        const [legacyAnchor] = yield* sql<{ observation_id: string; sha_hex: string }>`
          SELECT observation_id::text, encode(orders_sha256, 'hex') AS sha_hex
          FROM public.execution_controller_observations
          WHERE controller_key = 'legacy-ctrl' AND orders_source_id IS NULL
        `
        yield* sql`INSERT INTO public.execution_controller_status (
          controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
          last_receipt_hash, completed_at, last_pass, last_pass_orders_sha256, last_pass_orders_source_id
        ) VALUES (
          'legacy-ctrl', ${'f'.repeat(64)}, true, 1, 3, 2, 'Waiting', ${'b'.repeat(64)},
          '2026-06-01T15:01:00.000Z',
          '{"result":"SUCCESS","outcome":"RECOVERED","recoveryAction":"WAITING","waitReason":"JEV_POSITION_HELD","observedAt":"2026-06-01T15:00:00.000Z","positionHold":{"evidence":{"portfolio":{"brokerState":{"cash":"100"}}}}}'::jsonb,
          decode(${legacyAnchor!.sha_hex}, 'hex'),
          ${legacyAnchor!.observation_id}::bigint
        )`

        // 2. Apply migration 0292 on top of the populated pre-0292 database.
        yield* migratePostgresSchemaWhere((id) => id === 292)

        // Pre-existing rows live in public.execution_controller_observations_legacy and replay losslessly.
        const legacyReplayed = yield* sql<{
          part: string
          observation_id: string
          orders: unknown
        }>`
          SELECT
            tableoid::regclass::text AS part,
            observation_id::text,
            replay_controller_status(o) #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}' AS orders
          FROM public.execution_controller_observations AS o
          WHERE controller_key = 'legacy-ctrl'
          ORDER BY observation_id
        `
        expect(legacyReplayed.length).toBeGreaterThanOrEqual(2)
        for (const row of legacyReplayed) {
          expect(row.part).toBe('execution_controller_observations_legacy')
          expect(row.orders).toEqual(legacyOrders)
        }

        // Pre-existing execution_controller_status row was migrated to last_pass_orders_blob_sha256.
        const [migratedStatus] = yield* sql<{ blob_sha_hex: string | null }>`
          SELECT encode(last_pass_orders_blob_sha256, 'hex') AS blob_sha_hex
          FROM public.execution_controller_status
          WHERE controller_key = 'legacy-ctrl'
        `
        expect(migratedStatus?.blob_sha_hex).toBe(legacyAnchor!.sha_hex)

        // 3. Insert rows across current weekly partition (post-cutover), next weekly partition, an on-demand future
        //    weekly partition, and a far-future timestamp routed to the DEFAULT partition (proving writes never fail).
        const [times] = yield* sql<{
          w0: string
          w1: string
          w1End: string
          wFuture: string
          wDefault: string
        }>`
          WITH base AS (
            SELECT
              clock_timestamp() AS now_ts,
              date_trunc('week', clock_timestamp() AT TIME ZONE 'UTC') AS monday_utc
          )
          SELECT
            to_char((now_ts + interval '5 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS w0,
            to_char(monday_utc + interval '8 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS w1,
            to_char(monday_utc + interval '13 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "w1End",
            to_char(monday_utc + interval '140 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "wFuture",
            to_char(monday_utc + interval '365 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "wDefault"
          FROM base
        `
        const ensured = yield* sql<{ part: string }>`
          SELECT public.ensure_execution_controller_observation_partition(${times!.wFuture}::timestamptz)::text AS part
        `
        // Calling helper twice is idempotent.
        expect(
          yield* sql<{ part: string }>`
            SELECT public.ensure_execution_controller_observation_partition(${times!.wFuture}::timestamptz)::text AS part
          `,
        ).toEqual(ensured)

        for (const ts of [times!.w0, times!.w1, times!.wFuture, times!.wDefault]) {
          yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
            VALUES ('part-ctrl', ${ts}::timestamptz, '{"last_pass":{"result":"SUCCESS"}}'::jsonb)`
        }

        const routed = yield* sql<{ part: string }>`
          SELECT tableoid::regclass::text AS part
          FROM public.execution_controller_observations
          WHERE controller_key = 'part-ctrl'
          ORDER BY recorded_at
        `
        expect(routed).toHaveLength(4)
        expect(new Set(routed.map((r) => r.part)).size).toBe(4)
        expect(routed[0]!.part).toMatch(/^execution_controller_observations_w\d{4}_\d{2}_\d{2}$/)
        expect(routed[1]!.part).toMatch(/^execution_controller_observations_w\d{4}_\d{2}_\d{2}$/)
        expect(routed[2]!.part).toBe(ensured[0]!.part)
        expect(routed[3]!.part).toBe('execution_controller_observations_default')

        // 4. EXPLAIN (FORMAT JSON) proves partition pruning: querying w1 touches ONLY w1's partition.
        const explainRows = yield* sql`
          EXPLAIN (FORMAT JSON)
          SELECT observation_id
          FROM public.execution_controller_observations
          WHERE controller_key = 'part-ctrl'
            AND recorded_at >= ${times!.w1}::timestamptz
            AND recorded_at <  ${times!.w1End}::timestamptz
        `
        const collectRelations = (node: unknown, out: string[] = []): string[] => {
          if (node === null || node === undefined || typeof node !== 'object') return out
          const rec = node as Record<string, unknown>
          if (typeof rec['Relation Name'] === 'string') out.push(rec['Relation Name'])
          if (Array.isArray(rec['Plans'])) {
            for (const child of rec['Plans']) collectRelations(child, out)
          }
          return out
        }
        const scannedParts = collectRelations(
          (explainRows[0] as { readonly 'QUERY PLAN': readonly [{ readonly Plan: unknown }] })['QUERY PLAN'][0].Plan,
        )
        expect(scannedParts).toEqual([routed[1]!.part])

        // 5. Immutability holds on parent and every child partition (including direct TRUNCATE).
        for (const mutation of [
          sql`UPDATE public.execution_controller_observations SET controller_key = 'x' WHERE controller_key = 'part-ctrl'`,
          sql`DELETE FROM public.execution_controller_observations WHERE controller_key = 'part-ctrl'`,
          sql`TRUNCATE public.execution_controller_observations`,
          sql`TRUNCATE public.execution_controller_observations_legacy`,
          sql`TRUNCATE public.execution_controller_observations_default`,
          sql.unsafe(`TRUNCATE public.${ensured[0]!.part}`),
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(mutation))).toBe(true)
        }

        // 6. After applying the remaining migrations (including 0304), the current store reads cleanly.
        yield* migratePostgresSchemaWhere((id) => id === 304)
        expect(yield* store.read('nonexistent')).toBeNull()
      }),
    )
  })

  test('preserves historical failures and linked orders alongside compact controller passes', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 242)
        yield* sql`INSERT INTO execution_controller_observations(controller_key, recorded_at, status)
          VALUES ('history', '2025-06-01T00:00Z', '{"last_pass":{"result":"FAILURE","error":"offline"}}')`
        yield* migratePostgresSchemaWhere((id) => id >= 242 && id < 292)
        const recordHolds = (
          day: string,
        ) => sql`INSERT INTO execution_controller_observations(controller_key, recorded_at, status)
          SELECT 'history', ${day}::timestamptz + n * interval '1 second', jsonb_build_object(
            'last_sequence', n, 'last_pass', '{
              "closedEntryWindow":{"calendar":{"day":"Monday"}},
              "entryAbstention":{"result":"SKIPPED"},
              "positionHold":{"evidence":{"source":{"rows":[1,2]},
                "portfolio":{"brokerState":{"orders":[{"amount":1.00}]}}}}
            }'::jsonb)
          FROM generate_series(1,3) n`
        yield* recordHolds('2025-06-02T00:00Z')
        yield* migratePostgresSchemaWhere((id) => id >= 292)
        const history = sql`SELECT observation_id, recorded_at::text, controller_key, replay_controller_status(o)::text
          FROM execution_controller_observations o WHERE recorded_at < '2025-06-03T00:00Z' ORDER BY observation_id`
        const before = yield* history
        expect(before).toHaveLength(4)
        expect(before[0]).toMatchObject({
          replay_controller_status: '{"last_pass": {"error": "offline", "result": "FAILURE"}}',
        })
        yield* recordHolds('2025-06-03T00:00Z')
        yield* sql`INSERT INTO execution_controller_observations(controller_key, recorded_at, status)
          VALUES ('history', '2025-06-04T00:00Z', '{"last_pass":{"entryAbstention":{"result":"LATE"}}}'),
                 ('current', clock_timestamp(), '{}'), ('future', clock_timestamp() + interval '1 year', '{}')`
        expect(
          yield* sql`SELECT count(*)::int AS passes,
            count(inserted_xid) FILTER (WHERE recorded_at < '2025-06-03T00:00Z')::int AS historical_xids,
            count(orders_source_id)::int AS legacy_links, count(orders_blob_sha256)::int AS orders,
            count(DISTINCT orders_blob_sha256)::int AS arrays, count(calendar_blob_sha256)::int AS calendars,
            count(entry_abstention_blob_sha256)::int AS skips, count(hold_source_blob_sha256)::int AS sources
          FROM execution_controller_observations_legacy`,
        ).toEqual([
          { passes: 8, historical_xids: 0, legacy_links: 2, orders: 3, arrays: 1, calendars: 3, skips: 4, sources: 3 },
        ])
        expect(
          yield* sql`SELECT count(*)::int AS matches, count(old.orders_source_id)::int AS resolved,
            bool_and(replay_controller_status(current_pass)::text = replay_controller_status(old)::text) AS exact,
            bool_and(replay_controller_status(current_pass) #>> '{last_pass,positionHold,evidence,portfolio,brokerState,orders,0,amount}' = '1.00') AS precise
          FROM execution_controller_observations old
          JOIN execution_controller_observations current_pass
            ON current_pass.controller_key = old.controller_key
            AND current_pass.recorded_at = old.recorded_at + interval '24 hours'
          JOIN execution_controller_order_sources s ON s.controller_key = old.controller_key
            AND s.orders_sha256 = old.orders_sha256 AND s.orders_sha256 = current_pass.orders_blob_sha256
            AND s.observation_id = coalesce(old.orders_source_id,old.observation_id)
          WHERE current_pass.orders_source_id IS NULL AND current_pass.orders_sha256 IS NULL`,
        ).toEqual([{ matches: 3, resolved: 2, exact: true, precise: true }])
        const forged = sql`INSERT INTO execution_controller_observations(controller_key, status, orders_source_id, orders_sha256)
          SELECT controller_key, status, orders_source_id, orders_sha256 FROM execution_controller_observations_legacy
          WHERE orders_source_id IS NOT NULL LIMIT 1`
        expect(yield* Effect.flip(forged)).toMatchObject({ reason: { cause: { code: '23514' } } })
        for (const mutation of [
          sql`DELETE FROM execution_controller_observations_legacy`,
          sql`UPDATE execution_controller_observations_legacy SET status = '{}'`,
          sql`TRUNCATE execution_controller_observations_legacy`,
        ])
          expect(yield* Effect.flip(mutation)).toMatchObject({ reason: { cause: { code: '55000' } } })
        expect(yield* history).toEqual(before)
        yield* sql`INSERT INTO execution_controller_observations(controller_key, status) VALUES ('after', '{}')`
        expect(
          yield* sql`SELECT count(*)::int AS passes,
            count(*) FILTER (WHERE tableoid='execution_controller_observations_default'::regclass)::int AS future
          FROM execution_controller_observations`,
        ).toEqual([{ passes: 11, future: 1 }])
      }),
    )
  }, 30_000)

  test('ensure_execution_controller_observation_partition atomically splits already-populated DEFAULT ranges without losing data or mutability guards', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        // Pick a week beyond the 13 pre-created weekly partitions (>14 weeks ahead) so inserts land in DEFAULT.
        const [window] = yield* sql<{
          weekStart: string
          weekEnd: string
          ts1: string
          ts2: string
          tsSub: string
          otherDefaultTs: string
        }>`
          WITH base AS (
            SELECT date_trunc('week', clock_timestamp() AT TIME ZONE 'UTC') + interval '168 days' AS target_monday_utc
          )
          SELECT
            to_char(target_monday_utc, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "weekStart",
            to_char(target_monday_utc + interval '7 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "weekEnd",
            to_char(target_monday_utc + interval '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ts1,
            to_char(target_monday_utc + interval '2 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ts2,
            to_char(target_monday_utc + interval '3 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "tsSub",
            to_char(target_monday_utc + interval '21 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "otherDefaultTs"
          FROM base
        `

        const status1 = {
          controller_key: 'split-ctrl',
          plan_hash: 'a'.repeat(64),
          active: true,
          epoch: 1,
          last_sequence: 11,
          last_receipt_hash: '1'.repeat(64),
          completed_at: window!.ts1,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'WINDOW_CLOSED',
            observedAt: window!.ts1,
            closedEntryWindow: {
              schemaVersion: 'bayn.closed-entry-window.v1',
              calendar: { sessions: [{ date: '2027-06-15', open: '09:30', close: '16:00' }] },
            },
          },
        }
        const status2 = {
          controller_key: 'split-ctrl',
          plan_hash: 'a'.repeat(64),
          active: true,
          epoch: 1,
          last_sequence: 12,
          last_receipt_hash: '2'.repeat(64),
          completed_at: window!.ts2,
          last_pass: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'JEV_POSITION_HELD',
            observedAt: window!.ts2,
            positionHold: {
              evidence: {
                portfolio: { brokerState: { cash: '500', orders: [{ id: 'ord-split', qty: '3.00' }] } },
                source: { bars: [{ t: 1, c: 100 }] },
              },
            },
          },
        }
        const statusSub = {
          controller_key: 'split-ctrl',
          plan_hash: 'a'.repeat(64),
          active: true,
          epoch: 1,
          last_sequence: 13,
          last_receipt_hash: '3'.repeat(64),
          completed_at: window!.tsSub,
          last_pass: { result: 'SUCCESS', outcome: 'ALREADY_ACQUIRED', observedAt: window!.tsSub },
        }
        const statusOtherDefault = {
          controller_key: 'split-ctrl',
          plan_hash: 'a'.repeat(64),
          active: true,
          epoch: 1,
          last_sequence: 14,
          last_receipt_hash: '4'.repeat(64),
          completed_at: window!.otherDefaultTs,
          last_pass: { result: 'SUCCESS', outcome: 'ALREADY_ACQUIRED', observedAt: window!.otherDefaultTs },
        }

        yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
          VALUES
            ('split-ctrl', ${window!.ts1}::timestamptz, ${sql.json(status1)}),
            ('split-ctrl', ${window!.ts2}::timestamptz, ${sql.json(status2)}),
            ('split-ctrl', ${window!.otherDefaultTs}::timestamptz, ${sql.json(statusOtherDefault)})`

        // Also include a SAVEPOINT subtransaction row in DEFAULT (untrusted inserted_xid) to verify
        // split preserves untrusted status without promoting it to trusted.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SAVEPOINT split_sub`
            yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
              VALUES ('split-ctrl', ${window!.tsSub}::timestamptz, ${sql.json(statusSub)})`
            yield* sql`RELEASE SAVEPOINT split_sub`
          }),
        )

        const beforeRows = yield* sql<{
          observation_id: string
          last_sequence: string
          part: string
          replayed: Record<string, unknown>
        }>`
          SELECT
            observation_id::text,
            last_sequence::text,
            tableoid::regclass::text AS part,
            replay_controller_status(o) AS replayed
          FROM public.execution_controller_observations AS o
          WHERE controller_key = 'split-ctrl'
          ORDER BY observation_id
        `
        expect(beforeRows).toHaveLength(4)
        for (const row of beforeRows) {
          expect(row.part).toBe('execution_controller_observations_default')
        }

        // Direct DELETE/UPDATE on DEFAULT remains rejected before split.
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              sql`DELETE FROM public.execution_controller_observations_default WHERE controller_key = 'split-ctrl'`,
            ),
          ),
        ).toBe(true)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              sql`UPDATE public.execution_controller_observations_default SET controller_key = 'x' WHERE controller_key = 'split-ctrl'`,
            ),
          ),
        ).toBe(true)

        // Split the populated week out of DEFAULT into its dedicated weekly partition.
        const [created] = yield* sql<{ part: string }>`
          SELECT public.ensure_execution_controller_observation_partition(${window!.ts1}::timestamptz)::text AS part
        `
        expect(created?.part).toMatch(/^execution_controller_observations_w\d{4}_\d{2}_\d{2}$/)

        // Zero rows remain in DEFAULT for the split week; the unrelated later-week row remains in DEFAULT.
        expect(
          yield* sql<{ count: number }>`
            SELECT count(*)::int AS count
            FROM public.execution_controller_observations_default
            WHERE recorded_at >= ${window!.weekStart}::timestamptz
              AND recorded_at < ${window!.weekEnd}::timestamptz
          `,
        ).toEqual([{ count: 0 }])

        const afterRows = yield* sql<{
          observation_id: string
          last_sequence: string
          part: string
          trusted: boolean
          replayed: Record<string, unknown>
        }>`
          SELECT
            observation_id::text,
            last_sequence::text,
            tableoid::regclass::text AS part,
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS trusted,
            replay_controller_status(o) AS replayed
          FROM public.execution_controller_observations AS o
          WHERE controller_key = 'split-ctrl'
          ORDER BY observation_id
        `
        expect(afterRows.map((r) => r.observation_id)).toEqual(beforeRows.map((r) => r.observation_id))
        expect(afterRows.map((r) => r.replayed)).toEqual(beforeRows.map((r) => r.replayed))
        const moved = afterRows.filter((r) => r.last_sequence !== '14')
        const untouched = afterRows.find((r) => r.last_sequence === '14')
        expect(moved).toHaveLength(3)
        for (const row of moved) {
          expect(row.part).toBe(created!.part)
        }
        // Top-level rows stay trusted after move; subtransaction row stays untrusted (falls back to status JSONB).
        expect(moved.find((r) => r.last_sequence === '11')?.trusted).toBe(true)
        expect(moved.find((r) => r.last_sequence === '12')?.trusted).toBe(true)
        expect(moved.find((r) => r.last_sequence === '13')?.trusted).toBe(false)
        expect(untouched?.part).toBe('execution_controller_observations_default')

        // Direct DELETE/UPDATE/TRUNCATE on both DEFAULT and the new weekly partition still fail closed after split.
        for (const blocked of [
          sql`DELETE FROM public.execution_controller_observations_default WHERE controller_key = 'split-ctrl'`,
          sql`UPDATE public.execution_controller_observations_default SET controller_key = 'x' WHERE controller_key = 'split-ctrl'`,
          sql.unsafe(`DELETE FROM public.${created!.part} WHERE controller_key = 'split-ctrl'`),
          sql.unsafe(`UPDATE public.${created!.part} SET controller_key = 'x' WHERE controller_key = 'split-ctrl'`),
          sql.unsafe(`TRUNCATE public.${created!.part}`),
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(blocked))).toBe(true)
        }
      }),
    )
  })

  test('persists winning exitAdviceDispatches atomically for projected replay without copying them into observations', async () => {
    const makeDispatch = (minuteOffset: number): ExitAdviceStepDispatch => {
      const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
      const fillAt = '2026-09-04T14:31:00.000Z'
      const checkpointMs = Date.parse('2026-09-04T14:47:00.000Z') + minuteOffset * 60_000
      const checkpointMinuteEndAt = new Date(checkpointMs).toISOString()
      const observedAt = new Date(checkpointMs + 10_000).toISOString()
      const expiresAt = new Date(checkpointMs + 20_000).toISOString()
      const exitAt = '2026-09-04T17:00:00.000Z'
      const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', defaultJevProtocolDocument)
      if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
      const symbol = native.portfolio.entryFills[0]!.symbol
      const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
      const short = isShortExitPlan(exitPlan)
      const entryPrice =
        Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
        1_000_000
      const closes = Array.from({ length: 16 + minuteOffset }, (_, i) =>
        short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
      )
      const bars: IntradayBar[] = closes.map((close, idx) => {
        const open = idx === 0 ? close : closes[idx - 1]!
        const high = Math.max(open, close) + 0.05
        const low = Math.min(open, close) - 0.05
        const eventAt = new Date(Date.parse(fillAt) + idx * 60_000).toISOString()
        return {
          provider: 'alpaca',
          universeId: 'test',
          universeSymbolHash: '0'.repeat(64),
          feed: 'iex',
          marketSession: 'regular',
          delayClass: 'real_time_exchange_only',
          symbol,
          eventAt,
          ingestedAt: new Date(Date.parse(fillAt) + (idx + 1) * 60_000).toISOString(),
          sourceTopic: 'bars',
          sourcePartition: 0,
          sourceOffset: String(idx + 1),
          schemaVersion: 1,
          channel: 'bars',
          final: true,
          open,
          high,
          low,
          close,
          volume: 1000,
          vwap: (high + low + close) / 3,
          tradeCount: '10',
        }
      })
      const lastClose = closes.at(-1)!
      const quote: IntradayQuote = {
        provider: 'alpaca',
        universeId: 'test',
        universeSymbolHash: '0'.repeat(64),
        feed: 'iex',
        marketSession: 'regular',
        delayClass: 'real_time_exchange_only',
        symbol,
        eventAt: observedAt,
        ingestedAt: observedAt,
        sourceTopic: 'quotes',
        sourcePartition: 0,
        sourceOffset: '1',
        schemaVersion: 1,
        bidPrice: lastClose - 0.01,
        bidSize: 500,
        askPrice: lastClose + 0.01,
        askSize: 500,
      }
      const contextSnapshotId = '9'.repeat(64)
      const contextSnapshot = {
        bars,
        quotes: [quote],
        trades: [],
        latestQuotes: { [symbol]: quote },
        manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: contextSnapshotId },
      } as unknown as StrategyMarketSnapshot
      const facts = Result.getOrThrow(
        prepareJevExitAdviceQuote({
          portfolio: native.portfolio,
          exitPlan,
          protocol,
          symbol,
          observedAt,
          exitAt,
          quote,
        }),
      ).withMarketContext(contextSnapshot)
      const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
      const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
      const cycleId = '1'.repeat(64)
      const authorityGenerationHash = '2'.repeat(64)
      const snapshotId = Result.getOrThrow(
        computeJevExitAdviceSnapshotId({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          checkpointMinuteEndAt,
          contextSnapshotId,
          factsHash,
        }),
      )
      const evaluation = Result.getOrThrow(
        makeJevExitAdviceEvaluationRequest({
          cycleId,
          authorityGenerationHash,
          snapshotId,
          symbol,
          observedAt,
          expiresAt,
          requestHash: built.requestHash,
          request: built.request,
        }),
      )
      return {
        schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
        cycleId,
        entryDecisionHash: native.portfolio.entryDecisionHash,
        authorityGenerationHash,
        symbol,
        checkpointMinuteEndAt,
        observedAt,
        requestId: evaluation.requestId,
        requestHash: evaluation.requestHash,
        expiresAt: evaluation.expiresAt,
        optionalCutoffAt: expiresAt,
        safetyDeadlineAt: '2026-09-04T16:59:00.000Z',
        holdValidUntil: '2026-09-04T14:55:00.000Z',
        contextSnapshotId,
        factsHash,
        policyHash: jevExitAdvicePolicyHash,
        facts,
      }
    }

    const winnerDispatch = makeDispatch(0)
    const loserDispatch = makeDispatch(1)
    const controllerKey = 'a'.repeat(64)
    const sourceRevision = 'b'.repeat(40)
    const observedAt = '2026-09-04T14:47:10.000Z'
    const baseCommand = {
      controllerKey,
      epoch: 1,
      sequence: 1,
      issuedAt: observedAt,
      sourceRevision,
    }
    const baseObservation = {
      result: 'SUCCESS' as const,
      observedAt,
      outcome: 'WINDOW_CLOSED' as const,
    }
    const restartedRuntime = makeRuntime()
    try {
      const winnerResult = await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* ExecutionControllerStatusStore
          let advances = 0
          const postCommitErrorStore = {
            ...store,
            project: (candidate: Parameters<typeof store.project>[0]) =>
              store.project(candidate).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ExecutionControllerStatusStoreError({
                      operation: 'project',
                      failure: 'query',
                      message: 'simulated connection drop after commit',
                    }),
                  ),
                ),
              ),
          }
          const driver = {
            advance: Effect.sync(() => {
              advances += 1
              return { observation: baseObservation, exitAdviceDispatches: [winnerDispatch] }
            }),
            nextDelayMs: 30_000,
          }
          const first = yield* executeNativeExecutionAdvance(
            baseCommand,
            driver,
            postCommitErrorStore,
            executionControllerPlanHash,
          )
          expect(advances).toBe(1)
          expect(first.exitAdviceDispatches).toEqual([winnerDispatch])
          return first
        }),
      )

      // Simulate a restarted process with a brand-new runtime/store instance.
      await restartedRuntime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const store = yield* ExecutionControllerStatusStore

          const replayed = yield* executeNativeExecutionAdvance(
            { ...baseCommand, issuedAt: '2026-09-04T14:47:12.000Z' },
            {
              advance: Effect.die('restarted replay must not advance execution again'),
              nextDelayMs: 30_000,
            },
            store,
            executionControllerPlanHash,
          )
          expect(replayed).toEqual(winnerResult)
          expect(replayed.exitAdviceDispatches).toEqual([winnerDispatch])

          // Losing race candidate at the same (epoch, sequence) with different dispatches conflicts and adopts only the winner.
          const loserResult = yield* executeNativeExecutionAdvance(
            baseCommand,
            {
              advance: Effect.succeed({ observation: baseObservation, exitAdviceDispatches: [loserDispatch] }),
              nextDelayMs: 30_000,
            },
            store,
            executionControllerPlanHash,
          )
          expect(loserResult).toEqual(winnerResult)
          expect(loserResult.exitAdviceDispatches).toEqual([winnerDispatch])

          // readForAdvance returns dispatches only for exact replay; fresh advance and stale epoch omit them.
          const fresh = yield* store.readForAdvance!(controllerKey, 1, 2)
          expect(fresh).not.toBeNull()
          expect(fresh).not.toHaveProperty('lastExitAdviceDispatches')
          const staleRead = yield* store.readForAdvance!(controllerKey, 0, 1)
          expect(staleRead).not.toHaveProperty('lastExitAdviceDispatches')
          const staleEpochFail = yield* executeNativeExecutionAdvance(
            { ...baseCommand, epoch: 0 },
            { advance: Effect.die('must not advance stale epoch'), nextDelayMs: 30_000 },
            store,
            executionControllerPlanHash,
          ).pipe(Effect.flip)
          expect(staleEpochFail).toBeInstanceOf(TransientExecutionFailure)
          const staleSeqFail = yield* executeNativeExecutionAdvance(
            { ...baseCommand, sequence: 0 },
            { advance: Effect.die('must not advance stale sequence'), nextDelayMs: 30_000 },
            store,
            executionControllerPlanHash,
          ).pipe(Effect.flip)
          expect(staleSeqFail).toBeInstanceOf(TransientExecutionFailure)

          // Next tick with NO dispatches overwrites last_exit_advice_dispatches to NULL.
          const seq2 = yield* executeNativeExecutionAdvance(
            { ...baseCommand, sequence: 2 },
            {
              advance: Effect.succeed({ observation: baseObservation }),
              nextDelayMs: 30_000,
            },
            store,
            executionControllerPlanHash,
          )
          expect(seq2).not.toHaveProperty('exitAdviceDispatches')
          const loserOnNoDispatch = yield* executeNativeExecutionAdvance(
            { ...baseCommand, sequence: 2 },
            {
              advance: Effect.succeed({ observation: baseObservation, exitAdviceDispatches: [loserDispatch] }),
              nextDelayMs: 30_000,
            },
            store,
            executionControllerPlanHash,
          )
          expect(loserOnNoDispatch).not.toHaveProperty('exitAdviceDispatches')

          // Even when a loser retries directly against store.project, it conflicts rather than overwriting NULL.
          const storedSeq2 = yield* store.read(controllerKey)
          expect(storedSeq2).not.toBeNull()
          expect(storedSeq2).not.toHaveProperty('lastExitAdviceDispatches')
          if (storedSeq2 === null) throw new Error('missing seq2 status')
          expect(
            (yield* store.project({ ...storedSeq2, lastExitAdviceDispatches: [loserDispatch] }).pipe(Effect.flip))
              .failure,
          ).toBe('conflict')

          // No dispatch payloads or chart copies ever enter execution_controller_observations.
          const obsRows = yield* sql<{ has_raw: boolean; has_replayed: boolean }>`
            SELECT
              status ? 'last_exit_advice_dispatches' AS has_raw,
              replay_controller_status(o) ? 'last_exit_advice_dispatches' AS has_replayed
            FROM public.execution_controller_observations AS o
            WHERE controller_key = ${controllerKey}
          `
          expect(obsRows).toHaveLength(2)
          for (const row of obsRows) {
            expect(row).toEqual({ has_raw: false, has_replayed: false })
          }

          // PostgreSQL CHECK and transition triggers enforce bounds and rotation/activation clearing.
          const nineDispatches = Array.from({ length: 9 }, () => winnerDispatch)
          for (const invalid of [
            sql`INSERT INTO public.execution_controller_status (
              controller_key, plan_hash, active, epoch, next_sequence, last_exit_advice_dispatches
            ) VALUES (
              'no-comp-dispatch', ${'f'.repeat(64)}, true, 1, 1, ${sql.json([winnerDispatch])}
            )`,
            sql`INSERT INTO public.execution_controller_status (
              controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
              last_receipt_hash, completed_at, last_exit_advice_dispatches
            ) VALUES (
              'empty-dispatch', ${'f'.repeat(64)}, true, 1, 2, 1, 'Waiting', ${'d'.repeat(64)},
              ${observedAt}::timestamptz, '[]'::jsonb
            )`,
            sql`INSERT INTO public.execution_controller_status (
              controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
              last_receipt_hash, completed_at, last_exit_advice_dispatches
            ) VALUES (
              'too-many-dispatch', ${'f'.repeat(64)}, true, 1, 2, 1, 'Waiting', ${'d'.repeat(64)},
              ${observedAt}::timestamptz, ${sql.json(nineDispatches)}
            )`,
            sql`UPDATE public.execution_controller_status SET
              plan_hash = ${'d'.repeat(64)},
              active = true,
              epoch = 2,
              next_sequence = 3,
              last_sequence = NULL,
              last_outcome = NULL,
              last_receipt_hash = NULL,
              completed_at = NULL,
              next_due_at = NULL,
              last_pass = NULL,
              last_pass_orders_blob_sha256 = NULL,
              last_exit_advice_dispatches = ${sql.json([winnerDispatch])}
            WHERE controller_key = ${controllerKey}`,
          ]) {
            expect(Exit.isFailure(yield* Effect.exit(invalid))).toBe(true)
          }
          // Inactive -> active activation with inherited last_exit_advice_dispatches is rejected.
          const deactivated = yield* store.project({
            schemaVersion: 1,
            controllerKey,
            planHash: executionControllerPlanHash,
            active: false,
            epoch: 2,
            nextSequence: 3,
          })
          expect(deactivated._tag).toBe('Applied')
          expect(
            Exit.isFailure(
              yield* Effect.exit(sql`
                UPDATE public.execution_controller_status SET
                  active = true,
                  last_exit_advice_dispatches = ${sql.json([winnerDispatch])}
                WHERE controller_key = ${controllerKey}
              `),
            ),
          ).toBe(true)
        }),
      )
    } finally {
      await restartedRuntime.dispose()
    }
  })
})
