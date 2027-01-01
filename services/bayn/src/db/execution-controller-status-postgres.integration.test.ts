import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Exit, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import { marketCalendarSchemaVersion, marketCalendarSource } from '../broker/alpaca/model'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { OrderSide } from '../execution/contracts'
import { ExecutionControllerOutcome, ExecutionControllerStatusStore } from '../execution/controller-status'
import { decideExecutionControllerDeactivation, type ExecutionControllerState } from '../execution/controller'
import { projectExecutionControllerState } from '../composition/native-execution-runtime'
import { decideJevPositionHold } from '../jev/hold'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { jevPricingQuery } from '../jev/runtime'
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
import { resetAndMigratePostgresSchema } from '../testing/postgres-schema.test-support'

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
        const persisted = yield* sql`SELECT content_hash, payload FROM intraday_candidate_observations`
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

        // 1st projection stores inline orders and warms the per-controller orders reference cache.
        expect((yield* sql.withTransaction(store.project(first)))._tag).toBe('Applied')
        const [afterFirst] = yield* sql<{ has_inline: boolean; source_id: string | null }>`
          SELECT
            last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL AS has_inline,
            last_pass_orders_source_id::text AS source_id
          FROM execution_controller_status WHERE controller_key = 'primary'
        `
        expect(afterFirst).toEqual({ has_inline: true, source_id: null })

        // 2nd projection (same orders reference) and 3rd (deep-cloned identical orders) both take the orders_ref fast path.
        expect((yield* store.project(second))._tag).toBe('Applied')
        const [afterSecond] = yield* sql<{ has_inline: boolean; source_id: string | null }>`
          SELECT
            last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL AS has_inline,
            last_pass_orders_source_id::text AS source_id
          FROM execution_controller_status WHERE controller_key = 'primary'
        `
        expect(afterSecond?.has_inline).toBe(false)
        expect(afterSecond?.source_id).not.toBeNull()

        expect((yield* store.project(thirdCloned))._tag).toBe('Applied')
        expect(yield* store.read('primary')).toEqual(thirdCloned)
        expect((yield* store.project(thirdCloned))._tag).toBe('Replayed')

        // readForAdvance omits lastPass on a fresh advance and reconstructs full lastPass on an exact replay.
        const freshAdvance = yield* store.readForAdvance!('primary', 1, 4)
        expect(freshAdvance).not.toBeNull()
        expect(freshAdvance).not.toHaveProperty('lastPass')
        const exactReplay = yield* store.readForAdvance!('primary', 1, 3)
        expect(exactReplay).toEqual(thirdCloned)

        // All 3 retained observations replay byte-identically and only 1 source row retains inline orders.
        const [obsStats] = yield* sql<{ total: number; reused: number; replayed_orders: number }>`
          SELECT
            count(*)::int AS total,
            count(orders_source_id)::int AS reused,
            count(*) FILTER (
              WHERE replay_controller_status(o) #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}'
                = ${sql.json(hold.evidence.portfolio.brokerState.orders)}
            )::int AS replayed_orders
          FROM execution_controller_observations o
          WHERE controller_key = 'primary'
        `
        expect(obsStats).toEqual({ total: 3, reused: 2, replayed_orders: 3 })

        // Forged, cross-controller, inline+ref, and direct observation ref inserts are all rejected by PostgreSQL.
        const [sourceMeta] = yield* sql<{ observation_id: string; sha_hex: string }>`
          SELECT observation_id::text, encode(orders_sha256, 'hex') AS sha_hex
          FROM execution_controller_observations
          WHERE controller_key = 'primary' AND orders_source_id IS NULL
        `
        for (const invalid of [
          sql`INSERT INTO execution_controller_status (
            controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
            last_receipt_hash, completed_at, last_pass, last_pass_orders_sha256, last_pass_orders_source_id
          ) VALUES (
            'other', ${'f'.repeat(64)}, true, 1, 2, 1, 'Waiting', ${'d'.repeat(64)},
            '2026-08-13T17:00:00.000Z', '{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}'::jsonb,
            decode(${sourceMeta!.sha_hex}, 'hex'), ${sourceMeta!.observation_id}::bigint
          )`,
          sql`INSERT INTO execution_controller_status (
            controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
            last_receipt_hash, completed_at, last_pass, last_pass_orders_sha256, last_pass_orders_source_id
          ) VALUES (
            'bad-ref', ${'f'.repeat(64)}, true, 1, 2, 1, 'Waiting', ${'d'.repeat(64)},
            '2026-08-13T17:00:00.000Z', '{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}'::jsonb,
            decode(${'0'.repeat(64)}, 'hex'), 999999::bigint
          )`,
          sql`INSERT INTO execution_controller_observations (
            controller_key, status, orders_sha256, orders_source_id
          ) VALUES (
            'primary', '{"last_pass":{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}}'::jsonb,
            decode(${sourceMeta!.sha_hex}, 'hex'), ${sourceMeta!.observation_id}::bigint
          )`,
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(invalid))).toBe(true)
        }

        // Database reset while reusing the same store instance invalidates the cached source ID and falls back cleanly.
        yield* resetDatabase
        expect((yield* store.project(first))._tag).toBe('Applied')
        expect(yield* store.read('primary')).toEqual(first)
      }),
    )
  })
})
