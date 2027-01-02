import { evaluateRecordedJevBatch, verifyJevBatchAdmission } from '../jev/batch-admission.test-support'
import { makePostgresFixture } from '../testing/postgres-fixture.test-support'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { entryInferenceFixtureLayer } from '../jev/entry-inference.test-support'
import { expect, spyOn, test } from 'bun:test'
import * as zlib from 'node:zlib'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Exit, Logger, References, Result } from 'effect'
import { Reactivity } from 'effect/reactivity'
import type { Statement } from 'effect/sql/Statement'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '../hash'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevSourceExclusion,
  jevBatchQuestionSetHash,
  makeJevBatchPlan,
  makeJevBatchResult,
  usableEntryBatchInferences,
} from '../jev/batch'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { JevEvaluationStore } from '../jev/evaluation'
import { makeJevTradingSignalBatch, prepareJevTradingSignalBatch } from '../jev/trading-signals'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeScaleFixture, OBSERVED_TRIPLE_RISK_FLAGS } from '../jev/xenon-risk.test-support'
import { streamingSnapshotReference } from '../market-data/streaming/reference'
import { utcInstantFromEpochMillis } from '../time'
import { activeJevProtocolDocument } from '../jev/protocol'
import { incumbentXenonServingPolicy } from '../jev/setups/incumbent'
import {
  compileResearchOpeningRangePolicy,
  createOpeningRangeBreakoutSetup,
} from '../jev/setups/opening-range-breakout/registration'
import { makeObservedEntryFixture } from '../jev/xenon-observed.test-support'
import {
  makeJevBatchStore,
  makeJevBatchStoreWithOptions,
  makeJevTerminalBatchSettlementCursor,
  settleExpiredTerminalJevBatches,
} from './jev-batch-postgres'
import { ExecutionStageTimings, type ExecutionStageTiming } from '../telemetry'

const databaseInstant = (epochMillis: number) => `${utcInstantFromEpochMillis(epochMillis).slice(0, -1)}000Z`

test.each(['success', 'validation', 'lock', 'receipts', 'evidence', 'result'])(
  'completion phases retain transaction outcome and attribute interruption at %s',
  async (interrupted) => {
    const fixture = nativeJevFixture()
    const { batchPlan: plan, batchResult: result } = nativeJevDecisionEvidence(fixture)
    const timings = new Map<string, ExecutionStageTiming>()
    const order: string[] = []
    const phase = (name: string) =>
      Effect.sync(() => order.push(name)).pipe(
        Effect.andThen(TestClock.adjust(1100)),
        Effect.andThen(name === interrupted ? Effect.interrupt : Effect.void),
      )
    const logger = Logger.make(({ fiber }) => {
      if (fiber.getRef(References.CurrentLogAnnotations)['stage'] === 'bayn.jev.batch-completion.phase')
        throw new Error('phase logger failed')
    })
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('Completion phase test must not connect to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query] = statement.compile()
              if (query.includes('WITH locked_plan AS MATERIALIZED'))
                return phase('lock').pipe(Effect.as([{ matches: true }]))
              if (query.includes('INSERT INTO jev_evaluation_receipts'))
                return phase('receipts').pipe(
                  Effect.as([{ all_fresh: false, result_inserted: false, result_matches: true }]),
                )
              if (query.includes('SELECT NOT EXISTS')) return phase('evidence').pipe(Effect.as([{ matches: true }]))
              if (query.includes('INSERT INTO jev_batch_results'))
                return phase('result').pipe(Effect.as([{ matches: true }]))
              return statement
            },
            get(target, property, receiver) {
              if (property === 'withTransaction')
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.sync(() => order.push('begin')).pipe(
                    Effect.andThen(effect),
                    Effect.onExit((exit) =>
                      Effect.sync(() => order.push(Exit.isSuccess(exit) ? 'commit' : 'rollback')),
                    ),
                  )
              if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
              return Reflect.get(target, property, receiver)
            },
          })
          const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
          return yield* store.complete(
            plan,
            interrupted === 'validation'
              ? {
                  ...fixture.observation.payload,
                  observedAt: utcInstantFromEpochMillis(Date.parse(plan.observedAt) + 1),
                }
              : fixture.observation.payload,
            result,
          )
        }),
      ).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provide(Reactivity.layer),
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(ExecutionStageTimings, timings),
      ),
    )
    expect(Exit.isSuccess(exit)).toBe(interrupted === 'success')
    if (interrupted === 'validation') {
      expect(order).toEqual([])
      expect(timings.get('bayn.jev.batch-completion.phase:validation')?.failures).toBe(1)
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons).toHaveLength(1)
        expect(exit.cause.reasons[0]?._tag).toBe('Fail')
      }
      return
    }
    expect(order.at(-1)).toBe(interrupted === 'success' ? 'commit' : 'rollback')
    const phases = ['lock', 'receipts', 'evidence', 'result']
    const visited = interrupted === 'success' ? phases : phases.slice(0, phases.indexOf(interrupted) + 1)
    expect(order).toEqual(['begin', ...visited, interrupted === 'success' ? 'commit' : 'rollback'])
    expect(timings.get('bayn.jev.batch-completion.phase:validation')?.count).toBe(1)
    for (const name of visited) {
      const timing = timings.get('bayn.jev.batch-completion.phase:' + name)
      expect(timing?.count).toBe(1)
      expect(timing?.interruptions).toBe(name === interrupted ? 1 : 0)
    }
    if (Exit.isFailure(exit)) expect(exit.cause.reasons.every((reason) => reason._tag === 'Interrupt')).toBe(true)
  },
)

test.each(['success', 'receipts'])(
  'fresh-insert completion collapses receipts, resolutions, and batch result into one CTE and retains outcome at %s',
  async (interrupted) => {
    const fixture = nativeJevFixture()
    const { batchPlan: plan, batchResult: result } = nativeJevDecisionEvidence(fixture)
    const order: string[] = []
    const completionQueries: string[] = []
    const phase = (name: string) =>
      Effect.sync(() => order.push(name)).pipe(Effect.andThen(name === interrupted ? Effect.interrupt : Effect.void))
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('Fresh completion test must not connect to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query] = statement.compile()
              if (query.includes('WITH locked_plan AS MATERIALIZED'))
                return phase('lock').pipe(Effect.as([{ matches: true }]))
              if (query.includes('INSERT INTO jev_evaluation_receipts')) {
                completionQueries.push(query)
                return phase('receipts').pipe(
                  Effect.as([{ all_fresh: true, result_inserted: true, result_matches: true }]),
                )
              }
              if (query.includes('SELECT NOT EXISTS')) return phase('evidence').pipe(Effect.as([{ matches: true }]))
              if (query.includes('INSERT INTO jev_batch_results'))
                return phase('result').pipe(Effect.as([{ matches: true }]))
              return statement
            },
            get(target, property, receiver) {
              if (property === 'withTransaction')
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.sync(() => order.push('begin')).pipe(
                    Effect.andThen(effect),
                    Effect.onExit((exit) =>
                      Effect.sync(() => order.push(Exit.isSuccess(exit) ? 'commit' : 'rollback')),
                    ),
                  )
              if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
              return Reflect.get(target, property, receiver)
            },
          })
          const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
          return yield* store.complete(plan, fixture.observation.payload, result)
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Reactivity.layer)),
    )
    expect(Exit.isSuccess(exit)).toBe(interrupted === 'success')
    expect(order).toEqual(['begin', 'lock', 'receipts', interrupted === 'success' ? 'commit' : 'rollback'])
    expect(completionQueries).toHaveLength(1)
    expect(completionQueries[0]).toContain('INSERT INTO jev_evaluation_receipts')
    expect(completionQueries[0]).toContain('INSERT INTO jev_evaluation_resolutions')
    expect(completionQueries[0]).toContain('INSERT INTO jev_batch_results')
    if (Exit.isFailure(exit)) expect(exit.cause.reasons.every((reason) => reason._tag === 'Interrupt')).toBe(true)
  },
)

test('fresh-insert completion falls back to read when a competing batch result already committed', async () => {
  const fixture = nativeJevFixture()
  const { batchPlan: plan, batchResult: result } = nativeJevDecisionEvidence(fixture)
  const order: string[] = []
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Competing result completion test must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            const [query] = statement.compile()
            if (query.includes('WITH locked_plan AS MATERIALIZED')) {
              order.push('lock')
              return Effect.succeed([{ matches: true }])
            }
            if (query.includes('INSERT INTO jev_evaluation_receipts')) {
              order.push('receipts')
              return Effect.succeed([{ all_fresh: true, result_inserted: false, result_matches: true }])
            }
            if (query.includes('FROM jev_batch_plans AS plan')) {
              order.push('read')
              return Effect.succeed([
                {
                  plan,
                  plan_pg_sha256: 'a'.repeat(64),
                  plan_tuple_version: '1:1:(0,1):1:0',
                  plan_matches: false,
                  result: null,
                },
              ])
            }
            return statement
          },
          get(target, property, receiver) {
            if (property === 'withTransaction')
              return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.sync(() => order.push('begin')).pipe(
                  Effect.andThen(effect),
                  Effect.onExit((exit) => Effect.sync(() => order.push(Exit.isSuccess(exit) ? 'commit' : 'rollback'))),
                )
            if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
            return Reflect.get(target, property, receiver)
          },
        })
        const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
        return yield* store.complete(plan, fixture.observation.payload, result)
      }),
    ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Reactivity.layer)),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(order).toEqual(['begin', 'lock', 'receipts', 'read', 'rollback'])
})

test.each([
  { commitDelayMs: 0, sourceMatches: true, usable: true },
  { commitDelayMs: 2000, sourceMatches: true, usable: false },
  { commitDelayMs: 0, sourceMatches: false, usable: false },
])(
  'recorded batch finalization preserves freshness with $commitDelayMs ms commit and source=$sourceMatches',
  async (scenario) => {
    const fixture = nativeJevFixture()
    const { batchPlan: plan, batchResult } = nativeJevDecisionEvidence(fixture)
    const observed = Date.parse(plan.observedAt)
    const requests = plan.candidates.flatMap((candidate) =>
      candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
    )
    const rows = requests.map((request) => {
      const candidate = batchResult.candidates.find(
        (candidate) => 'requestId' in candidate && candidate.requestId === request.requestId,
      )
      if (candidate === undefined || !('receipt' in candidate)) throw new Error('Missing committed fixture evidence')
      return {
        request_id: request.requestId,
        request,
        receipt: candidate.receipt,
        resolution: candidate.resolution,
        handoff:
          candidate.receipt?.outcome.status === 'COMPLETED' ? candidate.receipt.outcome.completion.handoff : null,
      }
    })
    let persisted: unknown = null
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('The finalization contract must not connect to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            apply(target, receiver, argumentsList) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
              const [query, parameters] = statement.compile()
              if (query.startsWith('observation.cycle_id =') || query.trimStart().startsWith('scoped_observations AS'))
                return statement
              if (query.includes('FROM jev_batch_plans AS plan'))
                return Effect.succeed([
                  {
                    plan,
                    plan_pg_sha256: 'a'.repeat(64),
                    plan_tuple_version: '1:1:(0,1):1:0',
                    plan_matches: false,
                    result: persisted,
                  },
                ])
              if (query.includes('SELECT batch_id FROM jev_batch_plans'))
                return Effect.succeed([{ batch_id: plan.batchId }])
              if (query.includes('SELECT payload FROM intraday_candidate_observations'))
                return Effect.succeed([{ payload: fixture.observation.payload }])
              if (query.includes('AS matching_request_ids') || query.includes('AS matching_symbols'))
                return Effect.succeed([
                  {
                    content_hash: scenario.sourceMatches ? plan.observationHash : 'f'.repeat(64),
                    payload: fixture.observation.payload,
                    ...(query.includes('observation_pg_sha256')
                      ? {
                          observation_pg_sha256: 'b'.repeat(64),
                          observation_tuple_version: '2:2:(0,1):1:0',
                          seal_verified: false,
                        }
                      : {}),
                    ...(query.includes('AS matching_request_ids')
                      ? { matching_request_ids: requests.map((request) => request.requestId) }
                      : { matching_symbols: requests.map((request) => request.symbol) }),
                  },
                ])
              if (query.includes('FROM jev_evaluation_requests')) return Effect.succeed(rows)
              if (query.includes('INSERT INTO jev_batch_results')) {
                const encoded = parameters.at(-1)
                if (typeof encoded !== 'string') throw new Error('Expected the parameterized result JSON')
                return TestClock.adjust(scenario.commitDelayMs).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      persisted = JSON.parse(encoded)
                      return [{ matches: true }]
                    }),
                  ),
                )
              }
              throw new Error(`Unexpected finalization query: ${query}`)
            },
            get(target, property, receiver) {
              if (property === 'withTransaction')
                return <A, E, R>(effect: Effect.Effect<A, E, R>) => TestClock.adjust(2000).pipe(Effect.andThen(effect))
              if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
              return Reflect.get(target, property, receiver)
            },
          })
          yield* TestClock.setTime(observed + 9000)
          const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
          const finalized = yield* store.finish(plan.batchId).pipe(Effect.result)
          expect(Result.isSuccess(finalized)).toBe(scenario.sourceMatches)
          if (Result.isSuccess(finalized)) {
            expect(finalized.success.result).not.toBeNull()
            if (finalized.success.result === null) throw new Error('Committed receipts must produce a complete result')
            expect(
              Result.isSuccess(
                usableEntryBatchInferences(
                  plan,
                  finalized.success.result,
                  yield* Clock.currentTimeMillis,
                  JevBatchPlanVersion.V8,
                ),
              ),
            ).toBe(scenario.usable)
          } else expect(persisted).toBeNull()
        }),
      ).pipe(
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Reactivity.layer),
      ),
    )
  },
)

test.each([
  {
    cycleMatches: true,
    admitted: true,
    checks: 1,
    source: 'stored',
    mutate: false,
    readDelayMs: 250,
  },
  { cycleMatches: false, admitted: false, checks: 1, source: 'stored', mutate: false },
  { cycleMatches: true, admitted: true, checks: 1, source: 'supplied', mutate: true },
  { cycleMatches: true, admitted: true, checks: 1, source: 'stored', mutate: true },
  { cycleMatches: true, admitted: false, checks: 0, source: 'copied proof', mutate: false },
])('admission $source mutate=$mutate cycle=$cycleMatches', async (scenario) => {
  const fixture = nativeJevFixture()
  const suppliedObservation = structuredClone(fixture.observation.payload)
  const storedObservation = structuredClone(fixture.observation.payload)
  const observed = Date.parse(fixture.observation.payload.observedAt)
  const plan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: fixture.observation.payload,
      expiresAt: utcInstantFromEpochMillis(observed + fixture.protocol.inferenceValidityMs),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const statements: string[] = []
  let admitted = false
  let mutatedStored = false
  let recordedObservation: unknown
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Admission contract must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            const [query, parameters] = statement.compile()
            statements.push(query)
            if (query.includes('AS observation_payload') && query.includes('AS batch_exists')) {
              if (!admitted && scenario.mutate && scenario.source === 'supplied') {
                // The source owner can change its graph while admission awaits this read.
                const quote = suppliedObservation.rows.quotes[0]
                if (typeof quote !== 'object' || quote === null) throw new Error('Expected a fixture quote to mutate')
                Object.assign(quote, { ask_price: 999999 })
              }
              return Effect.succeed([
                {
                  observation_payload: scenario.source === 'stored' ? storedObservation : null,
                  observation_tuple_matches: false,
                  batch_exists: admitted,
                },
              ])
            }
            if (query.includes('SELECT payload FROM intraday_candidate_observations'))
              return Effect.succeed(scenario.source === 'stored' ? [{ payload: storedObservation }] : [])
            if (query.includes('FROM jev_batch_plans AS plan')) {
              if (!admitted && scenario.mutate) {
                // The source owner can change its graph while admission awaits this read.
                const selected = scenario.source === 'stored' ? storedObservation : suppliedObservation
                const quote = selected.rows.quotes[0]
                if (typeof quote !== 'object' || quote === null) throw new Error('Expected a fixture quote to mutate')
                Object.assign(quote, { ask_price: 999999 })
              }
              return Effect.succeed(
                admitted
                  ? [
                      {
                        plan,
                        plan_pg_sha256: 'a'.repeat(64),
                        plan_tuple_version: '1:1:(0,1):1:0',
                        plan_matches: false,
                        result: null,
                      },
                    ]
                  : [],
              )
            }
            if (query.includes('AS matches')) {
              if (!admitted && scenario.mutate && scenario.source === 'stored' && !mutatedStored) {
                mutatedStored = true
                const quote = storedObservation.rows.quotes[0]
                if (typeof quote !== 'object' || quote === null) throw new Error('Expected a fixture quote to mutate')
                Object.assign(quote, { ask_price: 999999 })
              }
              return Effect.succeed([{ matches: scenario.cycleMatches }])
            }
            if (query.includes('INSERT INTO intraday_candidate_observations')) {
              const encoded = parameters.at(-1)
              if (typeof encoded !== 'string') throw new Error('Expected the parameterized observation JSON')
              recordedObservation = JSON.parse(encoded)
              return Effect.succeed([{ content_hash: plan.observationHash }])
            }
            if (query.includes('INSERT INTO jev_batch_plans')) {
              admitted = true
              return Effect.succeed([{ batch_id: plan.batchId }])
            }
            if (query.includes('INSERT INTO jev_evaluation_requests')) return Effect.succeed([])
            if (query.includes('SELECT payload FROM jev_evaluation_requests')) {
              const candidate = plan.candidates.find(
                (candidate) =>
                  candidate.status === JevCandidatePlanStatus.Requested &&
                  candidate.request.requestId === parameters[0],
              )
              if (candidate?.status !== JevCandidatePlanStatus.Requested) throw new Error('Unknown admission request')
              return TestClock.adjust('readDelayMs' in scenario ? scenario.readDelayMs : 0).pipe(
                Effect.as([{ payload: candidate.request }]),
              )
            }
            if (query.includes('SELECT payload FROM jev_staged_'))
              return TestClock.adjust('readDelayMs' in scenario ? scenario.readDelayMs : 0).pipe(Effect.as([]))
            if (query.includes('INSERT INTO jev_staged_dispatch_claims')) {
              const encoded = parameters[0]
              if (typeof encoded !== 'string') throw new Error('Expected parameterized visual claims JSON')
              const claims = JSON.parse(encoded) as { readonly request_id: string }[]
              return Effect.succeed(claims.map(({ request_id }) => ({ request_id })))
            }
            throw new Error(`Unexpected admission query: ${query}`)
          },
          get(target, property, receiver) {
            if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
            if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
            return Reflect.get(target, property, receiver)
          },
        })
        yield* TestClock.setTime(observed)
        const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
        const prepared = Result.getOrThrow(verifyJevBatchAdmission(plan, suppliedObservation))
        const admission = scenario.source === 'copied proof' ? { ...prepared } : prepared
        const saved = yield* store.begin(admission).pipe(Effect.result)
        expect(Result.isSuccess(saved)).toBe(scenario.admitted)
        if (Result.isSuccess(saved)) {
          expect(saved.success.dispatches).toHaveLength(
            plan.candidates.filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested).length,
          )
          // Newly inserted request/checkpoint rows must not consume the inference window in reloads.
          expect(yield* Clock.currentTimeMillis).toBeLessThan(Date.parse(plan.expiresAt))
        }
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
    ),
  )
  if (scenario.source === 'copied proof') expect(statements).toEqual([])
  expect(admitted).toBe(scenario.admitted)
  expect(recordedObservation).toEqual(scenario.admitted ? fixture.observation.payload : undefined)
  if (scenario.admitted) {
    expect(Result.getOrThrow(canonicalHashV1Result(recordedObservation))).toBe(plan.observationHash)
    if (scenario.mutate) {
      const selected = scenario.source === 'stored' ? storedObservation : suppliedObservation
      expect(Result.getOrThrow(canonicalHashV1Result(selected))).not.toBe(plan.observationHash)
    }
  }
  expect(statements.filter((query) => query.includes('AS matches'))).toHaveLength(scenario.checks)
})

test.each([
  { elapsedMs: 10000, corrupt: false, batchExists: false, expectedTag: 'JevBatchExpired', queries: 1 },
  { elapsedMs: 10001, corrupt: false, batchExists: false, expectedTag: 'JevBatchExpired', queries: 1 },
  { elapsedMs: 16000, corrupt: false, batchExists: false, expectedTag: 'JevBatchExpired', queries: 1 },
  { elapsedMs: -1, corrupt: false, batchExists: false, expectedTag: 'OperationalError', queries: 1 },
  { elapsedMs: 16000, corrupt: true, batchExists: false, expectedTag: 'OperationalError', queries: 1 },
  { elapsedMs: 16000, corrupt: true, batchExists: true, expectedTag: 'OperationalError', queries: 1 },
])(
  'unrecorded batch admission at $elapsedMs ms preserves $expectedTag (corrupt=$corrupt, batchExists=$batchExists)',
  async (scenario) => {
    const fixture = nativeJevFixture()
    const observed = Date.parse(fixture.observation.payload.observedAt)
    const plan = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: fixture.observation.payload,
        expiresAt: utcInstantFromEpochMillis(observed + fixture.protocol.inferenceValidityMs),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    const statements: string[] = []
    let providerCalls = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('Admission must not connect to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            apply(target, receiver, argumentsList) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
              const [query] = statement.compile()
              statements.push(query)
              if (query.includes('AS observation_payload') && query.includes('AS batch_exists'))
                return Effect.succeed([
                  {
                    observation_payload: scenario.corrupt
                      ? { ...fixture.observation.payload, observedAt: plan.expiresAt }
                      : fixture.observation.payload,
                    observation_tuple_matches: false,
                    batch_exists: scenario.batchExists,
                  },
                ])
              if (query.includes('SELECT payload FROM intraday_candidate_observations'))
                return Effect.succeed([
                  {
                    payload: scenario.corrupt
                      ? { ...fixture.observation.payload, observedAt: plan.expiresAt }
                      : fixture.observation.payload,
                  },
                ])
              if (query.includes('FROM jev_batch_plans AS plan')) return Effect.succeed([])
              throw new Error(`Unexpected admission query: ${query}`)
            },
          })
          yield* TestClock.setTime(observed + scenario.elapsedMs)
          const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
          const result = yield* evaluateRecordedJevBatch(plan, fixture.observation.payload).pipe(
            Effect.provideService(JevBatchStore, store),
            Effect.result,
          )
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) {
            expect(result.failure).toMatchObject({ _tag: scenario.expectedTag })
            if (scenario.expectedTag === 'JevBatchExpired')
              expect(result.failure).toMatchObject({
                batchId: plan.batchId,
                cycleId: plan.cycleId,
                observedAt: plan.observedAt,
                expiresAt: plan.expiresAt,
                checkedAt: utcInstantFromEpochMillis(observed + scenario.elapsedMs),
              })
          }
        }),
      ).pipe(
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.die('Admission must not read a candidate request'),
          recordAll: () => Effect.die('Admission must not record inference'),
          abandon: () => Effect.die('Admission must not abandon inference'),
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provideService(
          JevClient,
          entryProviderFixture({
            evaluate: () =>
              Effect.sync(() => {
                providerCalls += 1
              }).pipe(Effect.andThen(Effect.die('Admission must not call the provider'))),
          }),
        ),

        Effect.provide(TestClock.layer()),
        Effect.provide(Reactivity.layer),
      ),
    )
    expect(statements).toHaveLength(scenario.queries)
    expect(statements.every((query) => query.trimStart().startsWith('SELECT'))).toBe(true)
    expect(providerCalls).toBe(0)
  },
)

test('batch finalization binds its observation lookup to the indexed cycle and millisecond timestamp', async () => {
  const fixture = nativeJevFixture()
  const observed = Date.parse(fixture.observation.payload.observedAt)
  const plan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: fixture.observation.payload,
      expiresAt: utcInstantFromEpochMillis(observed + fixture.protocol.inferenceValidityMs),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const symbols = plan.candidates.flatMap((candidate) =>
    candidate.status === JevCandidatePlanStatus.Requested ? [candidate.symbol] : [],
  )
  const statements: { query: string; parameters: readonly unknown[] }[] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('The query contract test must never connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          apply(target, receiver, argumentsList) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, argumentsList)
            const [query, parameters] = statement.compile()
            statements.push({ query, parameters })
            if (query.includes('SELECT batch_id FROM jev_batch_plans'))
              return Effect.succeed([{ batch_id: plan.batchId }])
            if (query.includes('FROM jev_batch_plans AS plan'))
              return Effect.succeed([
                {
                  plan,
                  plan_pg_sha256: 'a'.repeat(64),
                  plan_tuple_version: '1:1:(0,1):1:0',
                  plan_matches: false,
                  result: null,
                },
              ])
            if (query.includes('WHERE observation.content_hash =') && query.includes('AS tuple_matches'))
              return Effect.succeed([{ payload: fixture.observation.payload, tuple_matches: false }])
            if (query.includes('AS matching_symbols'))
              return Effect.succeed([
                {
                  content_hash: fixture.observation.contentHash,
                  payload: fixture.observation.payload,
                  tuple_matches: false,
                  matching_symbols: symbols,
                },
              ])
            if (query.includes('FROM jev_evaluation_requests')) return Effect.succeed([])
            throw new Error(`Unexpected finalization query: ${query}`)
          },
          get(target, property, receiver) {
            if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
            return Reflect.get(target, property, receiver)
          },
        })
        yield* TestClock.setTime(observed)
        const store = yield* makeJevBatchStore.pipe(
          Effect.provideService(PgClient.PgClient, sql),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.die('Finalization must use its bulk evidence read'),

            recordAll: () => Effect.die('Finalization must not record inference'),
            abandon: () => Effect.die('Finalization must not call the independent abandonment writer'),
          }),
        )
        expect((yield* store.finish(plan.batchId)).result).toBeNull()
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
    ),
  )
  const lookup = statements.find((statement) => statement.query.includes('AS matching_symbols'))
  if (lookup === undefined) throw new Error('Batch finalization did not query matching observations')
  const cycle = /observation\.cycle_id\s*=\s*\$(\d+)/.exec(lookup.query)
  const time = /observation\.observed_at\s*=\s*\$(\d+)::timestamptz/.exec(lookup.query)
  expect(cycle).not.toBeNull()
  expect(time).not.toBeNull()
  expect(lookup.parameters[Number(cycle?.[1]) - 1]).toBe(plan.cycleId)
  expect(lookup.parameters[Number(time?.[1]) - 1]).toBe(plan.observedAt)
})

test('terminal settlement walks past a full page of unexpired batches', async () => {
  const fixture = nativeJevFixture()
  const source = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: fixture.observation.payload,
      expiresAt: utcInstantFromEpochMillis(Date.parse(fixture.observation.payload.observedAt) + 10_000),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const { batchId: _, ...sourceMaterial } = source
  const candidates = source.candidates.map((candidate) => ({
    status: JevCandidatePlanStatus.Excluded as const,
    symbol: candidate.symbol,
    reason: JevSourceExclusion.NotReady,
    message: 'fairness test exclusion',
  }))
  const questionSetHash = Result.getOrThrow(jevBatchQuestionSetHash(candidates))
  const makePlan = (snapshotId: string, expiresAt: string) =>
    Result.getOrThrow(
      makeJevBatchPlan({
        ...sourceMaterial,
        snapshotId,
        expiresAt,
        candidates,
        questionSetHash,
      }),
    )
  const pendingPlans = Array.from({ length: 64 }, (_, index) =>
    makePlan(`${index.toString(16).padStart(2, '0')}${'a'.repeat(62)}`, source.expiresAt),
  )
  const expiredPlan = makePlan(`${'f'.repeat(62)}01`, utcInstantFromEpochMillis(Date.parse(source.observedAt) + 1_000))
  const expiredResult = Result.getOrThrow(
    makeJevBatchResult(expiredPlan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: expiredPlan.batchId,
      completedAt: expiredPlan.expiresAt,
      candidates: expiredPlan.candidates.map(({ symbol }) => ({
        symbol,
        status: JevCandidateResultStatus.Excluded,
      })),
    }),
  )
  const plans = new Map([...pendingPlans, expiredPlan].map((plan) => [plan.batchId, plan]))

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Fairness test must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        let metadataPage = 0
        let expiredReads = 0
        const sql = new Proxy(client, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            const [query, parameters] = statement.compile()
            if (query.trim() === '' || query.trimStart().startsWith('AND (')) return statement
            if (query.includes('WITH metadata_candidates')) {
              metadataPage += 1
              return Effect.succeed(
                metadataPage === 1
                  ? pendingPlans.map((plan, index) => ({
                      batch_id: plan.batchId,
                      terminal_at: databaseInstant(Date.parse(source.observedAt) + index),
                    }))
                  : metadataPage === 2
                    ? [
                        {
                          batch_id: expiredPlan.batchId,
                          terminal_at: databaseInstant(Date.parse(source.observedAt) + 64),
                        },
                      ]
                    : [],
              )
            }
            if (query.includes('FROM jev_batch_plans AS plan')) {
              const batchId = parameters.find(
                (parameter): parameter is string => typeof parameter === 'string' && plans.has(parameter),
              )
              const plan = batchId === undefined ? undefined : plans.get(batchId)
              if (plan === undefined) return Effect.succeed([])
              if (plan.batchId === expiredPlan.batchId) {
                expiredReads += 1
                return Effect.succeed([
                  {
                    plan,
                    plan_pg_sha256: 'a'.repeat(64),
                    plan_tuple_version: '1:1:(0,1):1:0',
                    plan_matches: false,
                    result: expiredReads > 1 ? expiredResult : null,
                  },
                ])
              }
              return Effect.succeed([
                {
                  plan,
                  plan_pg_sha256: 'a'.repeat(64),
                  plan_tuple_version: '1:1:(0,1):1:0',
                  plan_matches: false,
                  result: null,
                },
              ])
            }
            if (query.includes('SELECT batch_id FROM jev_batch_plans WHERE batch_id'))
              return Effect.succeed([{ batch_id: expiredPlan.batchId }])
            throw new Error(`Unexpected settlement query: ${query}`)
          },
          get(target, property, receiver) {
            if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
            return Reflect.get(target, property, receiver)
          },
        })
        yield* TestClock.setTime(Date.parse(source.observedAt) + 5_000)
        const summary = yield* settleExpiredTerminalJevBatches(sql, 'fairness-account')
        expect(summary).toEqual({ candidates: 65, sealed: 1, pending: 64, failed: 0 })
        expect(metadataPage).toBe(2)
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
    ),
  )
})

test('terminal settlement carries bounded progress across passes and retries after wrap', async () => {
  const fixture = nativeJevFixture()
  const observed = Date.parse(fixture.observation.payload.observedAt)
  const source = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: fixture.observation.payload,
      expiresAt: utcInstantFromEpochMillis(observed + 10_000),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const { batchId: _, ...sourceMaterial } = source
  const candidates = source.candidates.map((candidate) => ({
    status: JevCandidatePlanStatus.Excluded as const,
    symbol: candidate.symbol,
    reason: JevSourceExclusion.NotReady,
    message: 'cursor fairness test exclusion',
  }))
  const questionSetHash = Result.getOrThrow(jevBatchQuestionSetHash(candidates))
  const makePlan = (snapshotId: string, expiresAt: string) =>
    Result.getOrThrow(
      makeJevBatchPlan({
        ...sourceMaterial,
        snapshotId,
        expiresAt,
        candidates,
        questionSetHash,
      }),
    )
  const pendingPlans = Array.from({ length: 257 }, (_, index) =>
    makePlan(index.toString(16).padStart(64, '0'), source.expiresAt),
  )
  const expiredPlan = makePlan('f'.repeat(64), utcInstantFromEpochMillis(observed + 1_000))
  const expiredResult = Result.getOrThrow(
    makeJevBatchResult(expiredPlan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: expiredPlan.batchId,
      completedAt: expiredPlan.expiresAt,
      candidates: expiredPlan.candidates.map(({ symbol }) => ({
        symbol,
        status: JevCandidateResultStatus.Excluded,
      })),
    }),
  )
  const ordered = [...pendingPlans, expiredPlan]
  const accountId = 'cursor-fairness-account'
  const cursor = makeJevTerminalBatchSettlementCursor(accountId)
  const readCounts = new Map<string, number>()
  const denseMillisecond = databaseInstant(observed + 2_255).replace(/000Z$/, '')
  const terminalAt = (index: number) => {
    if (index === 255) return `${denseMillisecond}123Z`
    if (index === 256) return `${denseMillisecond}456Z`
    return databaseInstant(observed + 2_000 + index)
  }

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Cursor fairness test must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const orderedIds = new Set(ordered.map((plan) => plan.batchId))
        const sql = new Proxy(client, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            const [query, parameters] = statement.compile()
            if (query.trim() === '' || query.trimStart().startsWith('AND (')) return statement
            if (query.includes('WITH metadata_candidates')) {
              const afterId = parameters.find(
                (parameter): parameter is string => typeof parameter === 'string' && orderedIds.has(parameter),
              )
              const start = afterId === undefined ? 0 : ordered.findIndex((plan) => plan.batchId === afterId) + 1
              if (afterId !== undefined) {
                const timestamp = parameters.find(
                  (parameter): parameter is string =>
                    typeof parameter === 'string' && parameter.endsWith('Z') && parameter.includes('T'),
                )
                expect(timestamp).toBe(terminalAt(start - 1))
              }
              return Effect.succeed(
                ordered.slice(start, start + 64).map((plan, offset) => ({
                  batch_id: plan.batchId,
                  terminal_at: terminalAt(start + offset),
                })),
              )
            }
            if (query.includes('FROM jev_batch_plans AS plan')) {
              const batchId = parameters.find(
                (parameter): parameter is string => typeof parameter === 'string' && orderedIds.has(parameter),
              )
              if (batchId === undefined) throw new Error('Settlement read did not bind a batch id')
              const plan = ordered.find((candidate) => candidate.batchId === batchId)
              if (plan === undefined) throw new Error('Settlement plan is absent from the fixture')
              const reads = (readCounts.get(batchId) ?? 0) + 1
              readCounts.set(batchId, reads)
              if (pendingPlans.slice(0, 2).some((candidate) => candidate.batchId === batchId)) return Effect.succeed([])
              return Effect.succeed([
                {
                  plan,
                  plan_pg_sha256: 'a'.repeat(64),
                  plan_tuple_version: '1:1:(0,1):1:0',
                  plan_matches: false,
                  result: batchId === expiredPlan.batchId && reads > 1 ? expiredResult : null,
                },
              ])
            }
            throw new Error(`Unexpected cursor fairness query: ${query}`)
          },
          get(target, property, receiver) {
            if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
            return Reflect.get(target, property, receiver)
          },
        })
        yield* TestClock.setTime(observed + 5_000)
        expect(yield* settleExpiredTerminalJevBatches(sql, accountId, cursor)).toEqual({
          candidates: 256,
          sealed: 0,
          pending: 254,
          failed: 2,
        })
        expect(cursor.position?.batchId).toBe(pendingPlans[255]?.batchId)
        expect(cursor.position?.terminalAt).toBe(terminalAt(255))

        expect(yield* settleExpiredTerminalJevBatches(sql, accountId, cursor)).toEqual({
          candidates: 2,
          sealed: 1,
          pending: 1,
          failed: 0,
        })
        expect(cursor.position).toBeNull()

        expect(yield* settleExpiredTerminalJevBatches(sql, accountId, cursor)).toEqual({
          candidates: 256,
          sealed: 0,
          pending: 254,
          failed: 2,
        })
        expect(readCounts.get(pendingPlans[0]?.batchId ?? '')).toBe(2)
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test('terminal settlement progress is isolated by account', async () => {
  const fixture = nativeJevFixture()
  const observed = Date.parse(fixture.observation.payload.observedAt)
  const source = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: fixture.observation.payload,
      expiresAt: utcInstantFromEpochMillis(observed + 10_000),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const { batchId: _, ...sourceMaterial } = source
  const candidates = source.candidates.map((candidate) => ({
    status: JevCandidatePlanStatus.Excluded as const,
    symbol: candidate.symbol,
    reason: JevSourceExclusion.NotReady,
    message: 'account cursor isolation test exclusion',
  }))
  const questionSetHash = Result.getOrThrow(jevBatchQuestionSetHash(candidates))
  const makePlan = (snapshotId: string) =>
    Result.getOrThrow(
      makeJevBatchPlan({
        ...sourceMaterial,
        snapshotId,
        expiresAt: source.expiresAt,
        candidates,
        questionSetHash,
      }),
    )
  const accountA = 'cursor-account-a'
  const accountB = 'cursor-account-b'
  const planA = makePlan('a'.repeat(64))
  const planB = makePlan('b'.repeat(64))
  const cursorA = makeJevTerminalBatchSettlementCursor(accountA)
  const cursorB = makeJevTerminalBatchSettlementCursor(accountB)
  const firstBatchByAccount = new Map<string, string>()

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Account cursor isolation test must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            const [query, parameters] = statement.compile()
            if (query.trim() === '' || query.trimStart().startsWith('AND (')) return statement
            if (query.includes('WITH metadata_candidates')) {
              const account = parameters.find(
                (parameter): parameter is string => parameter === accountA || parameter === accountB,
              )
              if (account === undefined) throw new Error('Settlement metadata query lost its account binding')
              const plan = account === accountA ? planA : planB
              firstBatchByAccount.set(account, plan.batchId)
              return Effect.succeed([{ batch_id: plan.batchId, terminal_at: databaseInstant(observed) }])
            }
            if (query.includes('FROM jev_batch_plans AS plan')) return Effect.succeed([])
            throw new Error(`Unexpected account isolation query: ${query}`)
          },
        })
        yield* TestClock.setTime(observed + 5_000)
        expect(yield* settleExpiredTerminalJevBatches(sql, accountA, cursorA)).toEqual({
          candidates: 1,
          sealed: 0,
          pending: 0,
          failed: 1,
        })
        const mismatched = yield* settleExpiredTerminalJevBatches(sql, accountB, cursorA).pipe(Effect.result)
        expect(Result.isFailure(mismatched)).toBe(true)
        expect(yield* settleExpiredTerminalJevBatches(sql, accountB, cursorB)).toEqual({
          candidates: 1,
          sealed: 0,
          pending: 0,
          failed: 1,
        })
        expect(firstBatchByAccount).toEqual(
          new Map([
            [accountA, planA.batchId],
            [accountB, planB.batchId],
          ]),
        )
        expect(cursorA.accountId).toBe(accountA)
        expect(cursorB.accountId).toBe(accountB)
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
      Effect.provide(Logger.layer([])),
    ),
  )
})

test.each([
  {
    label: 'flat deferred admission skips duplicate reconciliation check and visual claims',
    held: false,
    cycleMatches: true,
    externalIntentsMatch: true,
    corruptReference: false,
    elapsedMs: 0,
    expectedTag: 'Success' as const,
    expectedChecks: 1,
  },
  {
    label: 'concurrent open protective order still enforces external-intent check (valid)',
    held: true,
    cycleMatches: true,
    externalIntentsMatch: true,
    corruptReference: false,
    elapsedMs: 0,
    expectedTag: 'Success' as const,
    expectedChecks: 2,
  },
  {
    label: 'concurrent open protective order fails closed when external-intent check fails',
    held: true,
    cycleMatches: true,
    externalIntentsMatch: false,
    corruptReference: false,
    elapsedMs: 0,
    expectedTag: 'OperationalError' as const,
    expectedChecks: 2,
  },
  {
    label: 'deferred Xenon admission fails closed when cycle+reconciliation check fails',
    held: false,
    cycleMatches: false,
    externalIntentsMatch: true,
    corruptReference: false,
    elapsedMs: 0,
    expectedTag: 'OperationalError' as const,
    expectedChecks: 1,
  },
  {
    label: 'deferred Xenon admission fails closed on expired claim window',
    held: false,
    cycleMatches: true,
    externalIntentsMatch: true,
    corruptReference: false,
    elapsedMs: 10_000,
    expectedTag: 'JevBatchExpired' as const,
    expectedChecks: 0,
  },
  {
    label: 'deferred Xenon admission fails closed on mismatched sourceReference manifest',
    held: false,
    cycleMatches: true,
    externalIntentsMatch: true,
    corruptReference: true,
    elapsedMs: 0,
    expectedTag: 'OperationalError' as const,
    expectedChecks: 1,
  },
])('deferred V60 Xenon admission: $label', async (scenario) => {
  const fixture = makeScaleFixture({
    minute: 120,
    shortAllowed: true,
    trending: true,
    ...(scenario.held
      ? {
          heldPositions: [
            {
              symbol: 'AAPL',
              quantityAtoms: '100000000000',
              marketPriceMicros: '100200000',
              stopPriceMicros: '99500000',
              stopLimitPriceMicros: '99400000',
              profitLimitPriceMicros: '101500000',
            },
          ],
        }
      : {}),
  })
  const observed = Date.parse(fixture.observedAt)
  const expiresAt = utcInstantFromEpochMillis(observed + fixture.protocol.inferenceValidityMs)
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
    }),
  )
  const requested = prepared.plan.candidates.flatMap((candidate) =>
    candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
  )
  expect(requested.length).toBeGreaterThanOrEqual(2)
  const baseReference = streamingSnapshotReference(fixture.snapshot)
  const sourceReference = scenario.corruptReference
    ? {
        ...baseReference,
        manifest: { ...baseReference.manifest, snapshotId: '0'.repeat(64) },
      }
    : baseReference

  const statements: string[] = []
  let sourceChecks = 0
  let recordedDispatches: unknown
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Deferred V60 admission test must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            if (typeof statement?.compile !== 'function') return statement
            const [query, parameters] = statement.compile()
            statements.push(query)
            if (query.includes('AS observation_payload') && query.includes('AS batch_exists')) {
              return Effect.succeed([
                {
                  observation_payload: null,
                  observation_tuple_matches: false,
                  batch_exists: false,
                },
              ])
            }
            if (query.includes('AS matches')) {
              const matches = sourceChecks === 0 ? scenario.cycleMatches : scenario.externalIntentsMatch
              sourceChecks += 1
              return Effect.succeed([{ matches }])
            }
            if (query.includes('INSERT INTO intraday_candidate_observations')) {
              return Effect.succeed([{ content_hash: prepared.plan.observationHash }])
            }
            if (query.includes('INSERT INTO jev_batch_plans')) {
              return Effect.succeed([{ batch_id: prepared.plan.batchId }])
            }
            if (query.includes('INSERT INTO jev_evaluation_requests')) return Effect.succeed([])
            if (query.includes('INSERT INTO') && query.includes('streaming_snapshot_references')) {
              return Effect.succeed([{ snapshot_id: prepared.plan.snapshotId }])
            }
            if (query.includes('INSERT INTO jev_inference_work')) {
              const jsonParam = parameters.find(
                (parameter): parameter is string => typeof parameter === 'string' && parameter.startsWith('['),
              )
              if (jsonParam !== undefined) recordedDispatches = JSON.parse(jsonParam)
              return Effect.succeed([
                {
                  notified: null,
                  observation_pg_sha256: 'a'.repeat(64),
                  observation_tuple_version: '1:1:(0,1):1:0',
                  plan_tuple_version: '2:2:(0,1):1:0',
                  plan_pg_sha256: 'b'.repeat(64),
                },
              ])
            }
            throw new Error(`Unexpected deferred V60 admission query: ${query}`)
          },
          get(target, property, receiver) {
            if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
            if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
            return Reflect.get(target, property, receiver)
          },
        })
        yield* TestClock.setTime(observed + scenario.elapsedMs)
        const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
        const outcome = yield* store
          .begin(prepared, { deferProviderDispatch: true, sourceReference })
          .pipe(Effect.result)
        if (scenario.expectedTag === 'Success') {
          expect(Result.isSuccess(outcome)).toBe(true)
          if (Result.isSuccess(outcome)) {
            expect(outcome.success.dispatches).toBeNull()
            expect(outcome.success.plan.batchId).toBe(prepared.plan.batchId)
          }
          expect(recordedDispatches).toEqual(
            requested.map((req) => ({
              requestId: req.requestId,
              claimedAt: fixture.observedAt,
              visualClaim: null,
            })),
          )
        } else {
          expect(Result.isFailure(outcome)).toBe(true)
          if (Result.isFailure(outcome)) {
            expect(outcome.failure).toMatchObject({ _tag: scenario.expectedTag })
          }
        }
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(statements.filter((query) => query.includes('AS matches'))).toHaveLength(scenario.expectedChecks)
  expect(statements.some((query) => query.includes('jev_staged_dispatch_claims'))).toBe(false)
})

test('deferred V60 Xenon prepareJevTradingSignalBatch + begin(..., { deferProviderDispatch: true }) perform zero PNG renders', async () => {
  const deflateSyncSpy = spyOn(zlib, 'deflateSync')
  const deflateSpy = spyOn(zlib, 'deflate')
  try {
    // Minute 150 is unused by earlier tests so xenonChartCache is cold for these bars.
    const fixture = makeScaleFixture({ minute: 150, shortAllowed: true, trending: true })
    const observed = Date.parse(fixture.observedAt)
    const expiresAt = utcInstantFromEpochMillis(observed + fixture.protocol.inferenceValidityMs)
    const prepared = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const requested = prepared.plan.candidates.flatMap((candidate) =>
      candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
    )
    expect(requested.length).toBeGreaterThanOrEqual(2)
    expect(deflateSyncSpy).not.toHaveBeenCalled()
    expect(deflateSpy).not.toHaveBeenCalled()

    const sourceReference = streamingSnapshotReference(fixture.snapshot)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('Zero-PNG deferred admission test must not connect to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              if (typeof statement?.compile !== 'function') return statement
              const [query] = statement.compile()
              if (query.includes('AS observation_payload') && query.includes('AS batch_exists')) {
                return Effect.succeed([
                  { observation_payload: null, observation_tuple_matches: false, batch_exists: false },
                ])
              }
              if (query.includes('AS matches')) return Effect.succeed([{ matches: true }])
              if (query.includes('INSERT INTO intraday_candidate_observations')) {
                return Effect.succeed([{ content_hash: prepared.plan.observationHash }])
              }
              if (query.includes('INSERT INTO jev_batch_plans')) {
                return Effect.succeed([{ batch_id: prepared.plan.batchId }])
              }
              if (query.includes('INSERT INTO jev_evaluation_requests')) return Effect.succeed([])
              if (query.includes('INSERT INTO') && query.includes('streaming_snapshot_references')) {
                return Effect.succeed([{ snapshot_id: prepared.plan.snapshotId }])
              }
              if (query.includes('INSERT INTO jev_inference_work')) {
                return Effect.succeed([
                  {
                    notified: null,
                    observation_pg_sha256: 'a'.repeat(64),
                    observation_tuple_version: '1:1:(0,1):1:0',
                    plan_tuple_version: '2:2:(0,1):1:0',
                    plan_pg_sha256: 'b'.repeat(64),
                  },
                ])
              }
              throw new Error(`Unexpected deferred zero-PNG query: ${query}`)
            },
            get(target, property, receiver) {
              if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
              if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
              return Reflect.get(target, property, receiver)
            },
          })
          yield* TestClock.setTime(observed)
          const store = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
          const admitted = yield* store.begin(prepared, { deferProviderDispatch: true, sourceReference })
          expect(admitted.dispatches).toBeNull()
          expect(admitted.plan.batchId).toBe(prepared.plan.batchId)
          expect(admitted.plan.questionSetHash).toBe(prepared.plan.questionSetHash)
        }),
      ).pipe(
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Reactivity.layer),
        Effect.provide(Logger.layer([])),
      ),
    )

    expect(deflateSyncSpy).not.toHaveBeenCalled()
    expect(deflateSpy).not.toHaveBeenCalled()
  } finally {
    deflateSyncSpy.mockRestore()
    deflateSpy.mockRestore()
  }
})

test('makeJevBatchStoreWithOptions preserves servingPolicy across deferred/direct begin, cold read, and rejects mismatches', async () => {
  const baseOrb = createOpeningRangeBreakoutSetup({
    candidateSymbols: ['AAPL', 'MSFT'],
    protectiveStopBps: 120,
    profitTargetBps: 240,
  })
  const orbPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: baseOrb })
  const fixture = makeObservedEntryFixture({
    minute: 16,
    protocolDocument: activeJevProtocolDocument as unknown as Exclude<
      NonNullable<Parameters<typeof makeObservedEntryFixture>[0]>['protocolDocument'],
      undefined
    >,
    shortAllowed: true,
    closeAtMinute: (symbol, t) =>
      t <= 14 ? (t % 2 === 0 ? 100.05 : 99.95) : symbol === 'AAPL' ? 100.8 + (t - 15) * 0.1 : 100.0,
    transformBar: (bar, t) =>
      t <= 14
        ? { ...bar, open: 100, high: 100.2, low: 99.8, close: t % 2 === 0 ? 100.05 : 99.95, volume: 10_000, vwap: 100 }
        : bar.symbol === 'AAPL'
          ? (() => {
              const close = 100.8 + (t - 15) * 0.1
              const open = close - 0.15
              return { ...bar, open, high: close + 0.05, low: open - 0.05, close, volume: 25_000, vwap: close }
            })()
          : { ...bar, open: 100, high: 100.1, low: 99.9, close: 100, volume: 8_000, vwap: 100 },
    transformQuote: (q, c) => ({ ...q, bidPrice: c - 0.01, askPrice: c + 0.01, bidSize: 500, askSize: 500 }),
  })
  const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, { servingPolicy: orbPolicy }),
  )
  const coldPlanJson = JSON.parse(JSON.stringify(prepared.plan))
  const sourceReference = streamingSnapshotReference(fixture.snapshot)
  const observed = Date.parse(prepared.plan.observedAt)

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('ORB batch store test must not connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            if (typeof statement?.compile !== 'function') return statement
            const [query] = statement.compile()
            if (query.includes('AS observation_payload') && query.includes('AS batch_exists')) {
              return Effect.succeed([
                { observation_payload: null, observation_tuple_matches: false, batch_exists: false },
              ])
            }
            if (query.includes('AS matches')) return Effect.succeed([{ matches: true }])
            if (query.includes('INSERT INTO intraday_candidate_observations')) {
              return Effect.succeed([{ content_hash: prepared.plan.observationHash }])
            }
            if (query.includes('INSERT INTO jev_batch_plans')) {
              return Effect.succeed([{ batch_id: prepared.plan.batchId }])
            }
            if (query.includes('INSERT INTO jev_evaluation_requests')) return Effect.succeed([])
            if (query.includes('INSERT INTO') && query.includes('streaming_snapshot_references')) {
              return Effect.succeed([{ snapshot_id: prepared.plan.snapshotId }])
            }
            if (query.includes('INSERT INTO jev_inference_work')) {
              return Effect.succeed([
                {
                  notified: null,
                  observation_pg_sha256: 'a'.repeat(64),
                  observation_tuple_version: '1:1:(0,1):1:0',
                  plan_tuple_version: '2:2:(0,1):1:0',
                  plan_pg_sha256: 'b'.repeat(64),
                },
              ])
            }
            if (query.includes('FROM jev_batch_plans AS plan')) {
              return Effect.succeed([
                {
                  plan: coldPlanJson,
                  plan_pg_sha256: 'c'.repeat(64),
                  plan_tuple_version: '3:3:(0,1):1:0',
                  plan_matches: false,
                  result: null,
                },
              ])
            }
            throw new Error(`Unexpected ORB batch store query: ${query}`)
          },
          get(target, property, receiver) {
            if (property === 'withTransaction') return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
            if (property === 'json') return (value: unknown) => client`${JSON.stringify(value)}::jsonb`
            return Reflect.get(target, property, receiver)
          },
        })
        yield* TestClock.setTime(observed)
        const orbStore = yield* makeJevBatchStoreWithOptions({ servingPolicy: orbPolicy }).pipe(
          Effect.provideService(PgClient.PgClient, sql),
        )
        // 1. Deferred begin verifies deferred Xenon/setup dispatch with orbPolicy.
        const deferred = yield* orbStore.begin(prepared, { deferProviderDispatch: true, sourceReference })
        expect(deferred.dispatches).toBeNull()
        expect(deferred.plan.batchId).toBe(prepared.plan.batchId)
        expect(deferred.plan.questionSetHash).toBe(prepared.plan.questionSetHash)

        // 2. Direct begin creates a verified dispatch with orbPolicy.
        const direct = yield* orbStore.begin(prepared)
        expect(direct.dispatches).toHaveLength(1)
        expect(direct.plan.batchId).toBe(prepared.plan.batchId)

        // 3. Cold read from a fresh store instance (empty verifiedPlans cache) reproduces the ORB plan.
        const coldOrbStore = yield* makeJevBatchStoreWithOptions({ servingPolicy: orbPolicy }).pipe(
          Effect.provideService(PgClient.PgClient, sql),
        )
        const reread = yield* coldOrbStore.read(prepared.plan.batchId)
        expect(reread?.plan.batchId).toBe(prepared.plan.batchId)
        expect(reread?.plan.questionSetHash).toBe(prepared.plan.questionSetHash)

        // 4. Conflicting policy overrides fail closed on read and begin.
        expect(
          Result.isFailure(
            yield* Effect.result(orbStore.read(prepared.plan.batchId, { servingPolicy: incumbentXenonServingPolicy })),
          ),
        ).toBe(true)
        expect(
          Result.isFailure(
            yield* Effect.result(orbStore.begin(prepared, { servingPolicy: incumbentXenonServingPolicy })),
          ),
        ).toBe(true)

        // 5. Default incumbent store fails closed on ORB begin and cold read.
        const defaultStore = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
        expect(Result.isFailure(yield* Effect.result(defaultStore.begin(prepared)))).toBe(true)
        expect(Result.isFailure(yield* Effect.result(defaultStore.read(prepared.plan.batchId)))).toBe(true)
      }),
    ).pipe(
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Reactivity.layer),
      Effect.provide(Logger.layer([])),
    ),
  )
})
