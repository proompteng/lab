import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Option, Redacted, Result } from 'effect'

import observationWindowIndex from '../../migrations/0163_jev_observation_window_index'
import entryWindowIndex from '../../migrations/0180_jev_entry_window_index'
import {
  candidateJevProtocolV56Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  decodeJevProtocol,
  qualifyingJevProtocolHash,
  retainedJevProtocolV46Document,
  retainedRollingV59Document,
} from '../jev/protocol'
import { nativeJevFixture } from '../jev/native.test-support'
import { loadNativeEntryObservation } from '../jev/runtime'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { formalModelExecutable, runFormalModel } from '../system-assessment/formal-model.test-support'
import { JevPurpose } from '../jev/portfolio'
import { continuousMarketHours, continuousExecutionPolicy, tradingWindow } from '../market-hours'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { makeInitialCycle } from '../cycle/store/decisions'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { entryFeatureFlagsVersion } from '../feature-flags/catalog'
import { jevObservationQuery } from '../jev/runtime'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { makeCandidateObservationStore, latestJevObservationWindowQuery } from './candidate-observation-postgres'
import { PostgresClientLive } from './postgres-client'
import { resetAndMigratePostgresSchema } from '../testing/postgres-schema.test-support'

const session = { date: '2026-09-04', openAt: '2026-09-04T13:30:00.000Z', closeAt: '2026-09-04T20:00:00.000Z' }
const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const retainedRollingV59 = Result.getOrThrow(decodeJevProtocol(retainedRollingV59Document))
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
const v60OrderFlow = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const runtime = ManagedRuntime.make(
  PostgresClientLive({
    operationTimeoutMs: 10_000,
    postgres: {
      url: Redacted.make(baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'),
      tls: false,
      caPath: '/unused',
    },
  }).pipe(Layer.provideMerge(NodeServices.layer)),
)

const cycleId = '1'.repeat(64)
const sibling = '2'.repeat(64)
const second = '3'.repeat(64)
const authority = 'a'.repeat(64)
const intent = 'b'.repeat(64)
const otherIntent = 'c'.repeat(64)
const minuteEnd = (minute: number) => new Date(Date.parse(session.openAt) + (minute + 1) * 60_000).toISOString()
const xenonWindowFixture = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const store = yield* makeCandidateObservationStore
  for (const table of [
    'autonomous_cycles',
    'intraday_candidate_observations',
    'autonomous_cycle_shadow_decisions',
    'intents',
    'fills',
    'orders',
    'broker_events',
    'mutation_events',
  ]) {
    yield* sql`CREATE TEMP TABLE ${sql(table)} ON COMMIT DROP AS SELECT * FROM public.${sql(table)} WITH NO DATA`
  }
  const insertCycle = (id: string, protocolHash: string) =>
    sql`INSERT INTO autonomous_cycles (
      cycle_id, schema_version, identity_schema_version, strategy_name, strategy_protocol_hash, qualification_run_id,
      account_id, execution_policy_hash, execution_calendar_schema_version, execution_calendar_source,
      execution_calendar_hash, execution_session_date, execution_open_at, execution_close_at, state, decision_hash
    ) VALUES (${id}, 'schema', 'identity', 'jev', ${protocolHash},
       'qualification', 'account', 'policy', 'calendar', 'source', 'hash', ${session.date}, ${session.openAt}, ${session.closeAt}, 'ACTIVE', 'decision')`
  const insertObservation = (
    id: string,
    contentHash: string,
    intentId: string,
    symbol: string,
    rangeEndAt: string,
    filled = true,
  ) =>
    Effect.gen(function* () {
      const payload = {
        schemaVersion: 'bayn.jev-observation.v1',
        portfolio: { purpose: 'ENTRY' },
        authorityGenerationHash: authority,
        manifest: { rangeStartAt: session.openAt, rangeEndAt },
      }
      yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
        VALUES (${id}, ${contentHash}, ${sql.json(payload)})`
      const document = {
        mode: 'PAPER',
        orderedIntentIds: [intentId],
        strategyDecision: {
          selectedSymbols: [symbol],
          evidence: { batchPlan: { observationHash: contentHash } },
        },
      }
      yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,decision_hash,document)
        VALUES (${id}, 'decision', ${sql.json(document)})`
      yield* sql`INSERT INTO intents(intent_id,cycle_id,account_id,symbol,side,authority_generation_hash,protection,state,terminal_outcome)
        VALUES (${intentId}, ${id}, 'account', ${symbol}, 'BUY', ${authority}, '{"_tag":"Bracket"}'::jsonb,
          ${filled ? 'TERMINAL' : 'UNKNOWN'}, ${filled ? 'FILLED' : null})`
      if (filled)
        yield* sql`INSERT INTO fills(intent_id,account_id,symbol,side,quantity_atoms)
          VALUES (${intentId}, 'account', ${symbol}, 'BUY', 1000000000)`
    })

  const initialize = (protocol = v59) => {
    const protocolHash = qualifyingJevProtocolHash(protocol)
    if (protocolHash === null) throw new Error(`Expected qualifying protocol hash for ${protocol.schemaVersion}`)
    return Effect.forEach([cycleId, sibling, second], (id) => insertCycle(id, protocolHash))
  }
  const read = (minute: number, protocol = v59, marketSession = session) =>
    store.readXenonWindow!({ cycleId, session: marketSession, protocol, rangeEndAt: minuteEnd(minute) })
  return { sql, initialize, insertObservation, read, store }
})

const withXenonWindow = <E>(check: (fixture: Effect.Success<typeof xenonWindowFixture>) => Effect.Effect<void, E>) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      yield* sql.withTransaction(Effect.flatMap(xenonWindowFixture, check))
    }),
  )

describePostgres('PostgreSQL consumed Jev window lookup', () => {
  beforeAll(async () => {
    const url = new URL(baynTestPostgresUrl ?? '')
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Consumed-window tests require an isolated local _test database')
    await runtime.runPromise(resetAndMigratePostgresSchema)
  }, 30_000)
  afterAll(() => runtime.dispose())

  test('Xenon requires a bound active fill and rejects an unknown observation', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize(v58)
        yield* insertObservation(sibling, 'first', intent, 'AAPL', minuteEnd(1), false)
        expect(yield* read(1, v58)).toBeNull()
        yield* sql`INSERT INTO fills(intent_id,account_id,symbol,side,quantity_atoms)
          VALUES (${intent},'account','AAPL','BUY',1000000000)`
        expect(yield* read(1, v58)).toBeNull()
        yield* sql`UPDATE intents SET state='TERMINAL', terminal_outcome='FILLED' WHERE intent_id=${intent}`
        expect(yield* read(1, v58)).toEqual([
          { cycleId: sibling, authorityGenerationHash: authority, symbol: 'AAPL', protectionIntentIds: [intent] },
        ])
        yield* sql`UPDATE autonomous_cycles SET state='COMPLETED' WHERE cycle_id=${sibling}`
        expect(yield* read(1, v58)).toBeNull()
        yield* sql`UPDATE autonomous_cycles SET state='ACTIVE' WHERE cycle_id=${sibling}`
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
        SELECT ${cycleId}, 'second', payload FROM intraday_candidate_observations WHERE cycle_id=${sibling}`
        expect(yield* read(1, v58)).toBeNull()
      }),
    ))

  test('v58 reads exact decision windows only and isolates protocol identities', () =>
    withXenonWindow(({ initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize(v58)
        yield* insertObservation(sibling, 'obs-m29', intent, 'QQQ', minuteEnd(29))
        yield* insertObservation(second, 'obs-5m', otherIntent, 'NVDA', minuteEnd(4))
        expect(yield* read(29, v58)).toEqual([
          { cycleId: sibling, authorityGenerationHash: authority, symbol: 'QQQ', protectionIntentIds: [intent] },
        ])
        expect(yield* read(29)).toBeNull()
        expect(yield* read(31, v58)).toBeNull()
        expect(yield* read(4, v58)).toBeNull()
      }),
    ))

  for (const origin of [1, 29]) {
    test(`v59 opening minute ${origin} binds both fills through the two-minute grace period`, () =>
      withXenonWindow(({ initialize, insertObservation, read, store }) =>
        Effect.gen(function* () {
          yield* initialize()
          yield* insertObservation(sibling, 'obs-first', intent, 'NVDA', minuteEnd(origin))
          yield* insertObservation(second, 'obs-second', otherIntent, 'INTC', minuteEnd(origin + 2))
          const nvda = {
            cycleId: sibling,
            authorityGenerationHash: authority,
            symbol: 'NVDA',
            protectionIntentIds: [intent],
          }
          expect(yield* read(origin, v58)).toBeNull()
          expect(yield* read(origin)).toEqual([nvda])
          expect(yield* read(origin + 1)).toEqual([nvda])
          expect(yield* read(origin + 2)).toEqual([
            nvda,
            { cycleId: second, authorityGenerationHash: authority, symbol: 'INTC', protectionIntentIds: [otherIntent] },
          ])
          expect(yield* read(origin + 3)).toBeNull()
          expect(
            yield* store.readXenonWindow!({
              cycleId,
              session,
              protocol: v59,
              rangeEndAt: minuteEnd(origin).replace('.000Z', '.001Z'),
            }),
          ).toBeNull()
        }),
      ))
  }

  test('Rolling Xenon covers each scheduled origin and grace minute, respecting early closes', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize()
        yield* insertObservation(sibling, 'obs-first', intent, 'NVDA', minuteEnd(45))
        const halfDay = { ...session, closeAt: '2026-09-04T17:00:00.000Z' }
        expect(yield* read(45, v59, halfDay)).toBeNull()
        for (const marketSession of [session, halfDay]) {
          yield* sql`UPDATE autonomous_cycles SET execution_close_at=${marketSession.closeAt}`
          for (let minute = 45; minute <= 330; minute += 15) {
            yield* sql`UPDATE intraday_candidate_observations SET payload=jsonb_set(payload, '{manifest,rangeEndAt}', ${sql.json(minuteEnd(minute))})
            WHERE cycle_id=${sibling}`
            const eligible = minute <= (marketSession === session ? 315 : 165)
            for (const offset of [0, 1, 2, 3]) {
              const fills = yield* read(minute + offset, v59, marketSession)
              expect(fills).toEqual(
                eligible && offset <= 2
                  ? [
                      {
                        cycleId: sibling,
                        authorityGenerationHash: authority,
                        symbol: 'NVDA',
                        protectionIntentIds: [intent],
                      },
                    ]
                  : null,
              )
            }
          }
        }
      }),
    ))

  test('v59 skips a confirmed zero-fill NFLX cancellation before the NVDA fill and rejects ambiguous predecessors', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read, store }) =>
      Effect.gen(function* () {
        yield* initialize()
        const canceledCycle = second
        const nflx = otherIntent
        yield* insertObservation(canceledCycle, 'obs-nflx', nflx, 'NFLX', minuteEnd(1), false)
        const readGrace = () => read(3)
        expect(yield* readGrace()).toBeNull()
        const native = nativeJevFixture(
          JevPurpose.Entry,
          '2026-09-04T13:33:01.000Z',
          'account',
          candidateJevProtocolV56Document,
        )
        const eligibility = new Error('Next entry reached the eligibility check')
        const nextMinute = (authorityGenerationHash = authority) =>
          loadNativeEntryObservation(
            {
              cycleId,
              authorityGenerationHash,
              protocol: v59,
              portfolio: { ...native.portfolio, concurrentDisjointPositions: true },
            },
            minuteEnd(2),
            Effect.succeed(native.snapshot),
            Effect.fail(eligibility),
          ).pipe(Effect.provideService(CandidateObservationStore, store), Effect.result)
        expect(yield* nextMinute()).toMatchObject({
          _tag: 'Failure',
          failure: {
            _tag: 'JevAwaitingEvidence',
            readiness: DecisionReadinessReason.DecisionPending,
            availableAt: '2026-09-04T13:34:01.000Z',
          },
        })
        yield* sql`UPDATE autonomous_cycles SET state='COMPLETED' WHERE cycle_id = ${canceledCycle}`
        yield* sql`UPDATE intents SET state='TERMINAL', terminal_outcome='CANCELED',
          client_order_id='client', quantity_atoms=1000000000 WHERE intent_id=${nflx}`
        expect(yield* readGrace()).toBeNull()
        yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id) VALUES
          (${nflx}, 'SUBMIT', 2, 'SUBMIT_ACCEPTED', 'root'),
          (${nflx}, 'CANCEL', 2, 'CANCEL_ACCEPTED', 'root')`
        yield* sql`INSERT INTO broker_events (event_id, account_id, source_sequence)
          VALUES ('new', 'account', 1), ('cancel', 'account', 2), ('child', 'account', 3)`
        yield* sql`INSERT INTO orders (event_id, account_id, intent_id, broker_order_id, client_order_id,
          parent_broker_order_id, symbol, side, quantity_atoms, filled_quantity_atoms, status) VALUES
          ('new', 'account', ${nflx}, 'root', 'client', NULL, 'NFLX', 'BUY', 1000000000, 0, 'NEW'),
          ('cancel', 'account', ${nflx}, 'root', 'client', NULL, 'NFLX', 'BUY', 1000000000, 0, 'CANCELED'),
          ('child', 'account', ${nflx}, 'stop', 'child', 'root', 'NFLX', 'SELL', 1000000000, 0, 'CANCELED')`
        expect(yield* readGrace()).toBeNull()
        yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id)
          VALUES (${nflx}, 'CANCEL', 3, 'RECOVERY_FOUND', 'root')`
        expect(yield* readGrace()).toEqual([])
        expect(yield* nextMinute()).toEqual(Result.fail(eligibility))
        expect(yield* nextMinute('d'.repeat(64))).toMatchObject({
          _tag: 'Failure',
          failure: {
            _tag: 'JevAwaitingEvidence',
            readiness: DecisionReadinessReason.DecisionPending,
            availableAt: '2026-09-04T13:34:01.000Z',
          },
        })
        yield* insertObservation(sibling, 'obs-nvda', intent, 'NVDA', minuteEnd(2))
        const held = [
          { cycleId: sibling, authorityGenerationHash: authority, symbol: 'NVDA', protectionIntentIds: [intent] },
        ]
        expect(yield* readGrace()).toEqual(held)
        yield* sql`UPDATE orders SET status='PENDING' WHERE event_id='child'`
        expect(yield* readGrace()).toBeNull()
        yield* sql`UPDATE orders SET status='CANCELED' WHERE event_id='child'`
        yield* sql`UPDATE orders SET filled_quantity_atoms=1 WHERE event_id='cancel'`
        expect(yield* readGrace()).toBeNull()
        yield* sql`UPDATE orders SET filled_quantity_atoms=0 WHERE event_id='cancel'`
        yield* sql`INSERT INTO fills(intent_id,account_id,symbol,side,quantity_atoms)
          VALUES (${nflx},'account','NFLX','BUY',1)`
        expect(yield* readGrace()).toBeNull()
        yield* sql`DELETE FROM fills WHERE intent_id=${nflx}`
        yield* sql`UPDATE mutation_events SET broker_order_id='unbound' WHERE event_type='RECOVERY_FOUND'`
        expect(yield* readGrace()).toBeNull()
        yield* sql`UPDATE mutation_events SET broker_order_id='root' WHERE event_type='RECOVERY_FOUND'`
        expect(yield* readGrace()).toEqual(held)

        yield* sql`UPDATE autonomous_cycles SET execution_close_at=execution_close_at - interval '1 minute' WHERE cycle_id=${canceledCycle}`
        expect(yield* readGrace()).toBeNull()
        yield* sql`UPDATE autonomous_cycles SET execution_close_at=${session.closeAt} WHERE cycle_id=${canceledCycle}`
        yield* sql`UPDATE autonomous_cycles SET qualification_run_id='other-run' WHERE cycle_id=${sibling}`
        expect(yield* readGrace()).toEqual([])
        yield* sql`UPDATE autonomous_cycles SET qualification_run_id='qualification' WHERE cycle_id=${sibling}`
        expect(yield* readGrace()).toEqual(held)
        const differentAuthority = 'd'.repeat(64)
        yield* sql`UPDATE intents SET authority_generation_hash=${differentAuthority} WHERE intent_id=${nflx}`
        yield* sql`UPDATE intraday_candidate_observations SET payload=jsonb_set(payload,'{authorityGenerationHash}',${sql.json(differentAuthority)})
        WHERE cycle_id=${canceledCycle}`
        expect(yield* readGrace()).toBeNull()
      }),
    ))

  test('v59 skips same-cycle NO_ELIGIBLE_CANDIDATE observations on the next bar without looping on the same bar', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize()
        yield* sql`UPDATE autonomous_cycles SET decision_hash = NULL WHERE cycle_id = ${cycleId}`
        const payload = {
          schemaVersion: 'bayn.jev-observation.v1',
          portfolio: { purpose: 'ENTRY' },
          authorityGenerationHash: authority,
          manifest: { rangeStartAt: session.openAt, rangeEndAt: minuteEnd(1) },
        }
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
          VALUES (${cycleId}, 'obs-empty-m1', ${sql.json(payload)})`
        // Same bar must remain blocked; next bar retries cleanly.
        expect(yield* read(1)).toBeNull()
        expect(yield* read(2)).toEqual([])

        // After NVDA fills on sibling at m1, cycleId getting NO_ELIGIBLE_CANDIDATE at m2 must still hedge NVDA at m3.
        yield* insertObservation(sibling, 'obs-nvda-m1', intent, 'NVDA', minuteEnd(1))
        yield* sql`DELETE FROM intraday_candidate_observations WHERE content_hash = 'obs-empty-m1'`
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
          VALUES (${cycleId}, 'obs-empty-m2', ${sql.json({ ...payload, manifest: { rangeStartAt: session.openAt, rangeEndAt: minuteEnd(2) } })})`
        expect(yield* read(2)).toBeNull()
        expect(yield* read(3)).toEqual([
          { cycleId: sibling, authorityGenerationHash: authority, symbol: 'NVDA', protectionIntentIds: [intent] },
        ])
        // Another ACTIVE cycle with decision_hash IS NULL must stay fail-closed.
        yield* sql`UPDATE autonomous_cycles SET decision_hash = NULL WHERE cycle_id = ${second}`
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
          VALUES (${second}, 'obs-other-active', ${sql.json({ ...payload, manifest: { rangeStartAt: session.openAt, rangeEndAt: minuteEnd(2) } })})`
        expect(yield* read(3)).toBeNull()
      }),
    ))

  test('v59 skips superseded empty observations once the same cycle binds a later observation in the window', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize()
        const emptyPayload = {
          schemaVersion: 'bayn.jev-observation.v1',
          portfolio: { purpose: 'ENTRY' },
          authorityGenerationHash: authority,
          manifest: { rangeStartAt: session.openAt, rangeEndAt: minuteEnd(1) },
        }
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
          VALUES (${sibling}, 'obs-superseded-m1', ${sql.json(emptyPayload)})`
        yield* insertObservation(sibling, 'obs-bound-m2', intent, 'NVDA', minuteEnd(2))
        expect(yield* read(1)).toBeNull()
        expect(yield* read(3)).toEqual([
          { cycleId: sibling, authorityGenerationHash: authority, symbol: 'NVDA', protectionIntentIds: [intent] },
        ])
      }),
    ))

  test('v59 skips NO_TRADE and zero-intent BLOCKED predecessors but keeps decided/intent BLOCKED fail-closed', () =>
    withXenonWindow(({ sql, initialize, read }) =>
      Effect.gen(function* () {
        yield* initialize()
        const obs = {
          schemaVersion: 'bayn.jev-observation.v1',
          portfolio: { purpose: 'ENTRY' },
          authorityGenerationHash: authority,
          manifest: { rangeStartAt: session.openAt, rangeEndAt: minuteEnd(1) },
        }
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
          VALUES (${sibling}, 'obs-notrade', ${sql.json(obs)})`
        yield* sql`UPDATE autonomous_cycles SET state='NO_TRADE' WHERE cycle_id = ${sibling}`
        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,decision_hash,document)
          VALUES (${sibling}, 'decision', ${sql.json({
            mode: 'PAPER',
            orderedIntentIds: [],
            strategyDecision: { selectedSymbols: [], evidence: { batchPlan: { observationHash: 'obs-notrade' } } },
          })})`
        expect(yield* read(1)).toBeNull()
        expect(yield* read(2)).toEqual([])

        // Zero-intent BLOCKED with no decision is safely skipped on the next bar.
        yield* sql`INSERT INTO intraday_candidate_observations(cycle_id,content_hash,payload)
          VALUES (${second}, 'obs-blocked', ${sql.json({ ...obs, manifest: { rangeStartAt: session.openAt, rangeEndAt: minuteEnd(1) } })})`
        yield* sql`UPDATE autonomous_cycles SET state='BLOCKED', decision_hash=NULL WHERE cycle_id = ${second}`
        expect(yield* read(1)).toBeNull()
        expect(yield* read(2)).toEqual([])

        // BLOCKED with a shadow decision or intent stays fail-closed.
        yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,decision_hash,document)
          VALUES (${second}, 'decision', ${sql.json({ mode: 'PAPER', orderedIntentIds: [] })})`
        expect(yield* read(2)).toBeNull()
        yield* sql`DELETE FROM autonomous_cycle_shadow_decisions WHERE cycle_id = ${second}`
        yield* sql`INSERT INTO intents(intent_id,cycle_id,account_id,symbol,side,authority_generation_hash,protection,state,terminal_outcome)
          VALUES (${otherIntent}, ${second}, 'account', 'NFLX', 'BUY', ${authority}, '{"_tag":"Bracket"}'::jsonb, 'UNKNOWN', NULL)`
        expect(yield* read(2)).toBeNull()
      }),
    ))

  test('v59 skips pre-broker rejections/denials and terminal zero-fill EXPIRED/REJECTED trees, keeping uncertain/filled fail-closed', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize()
        const failedCycle = second
        const failedIntent = otherIntent
        yield* insertObservation(failedCycle, 'obs-failed', failedIntent, 'NFLX', minuteEnd(1), false)
        yield* sql`UPDATE autonomous_cycles SET state='COMPLETED' WHERE cycle_id = ${failedCycle}`
        yield* sql`UPDATE intents SET state='TERMINAL', terminal_outcome='REJECTED',
          client_order_id='client-r', quantity_atoms=1000000000 WHERE intent_id=${failedIntent}`

        for (const eventType of ['SUBMIT_REJECTED', 'SUBMIT_DENIED'] as const) {
          yield* sql`DELETE FROM mutation_events WHERE intent_id=${failedIntent}`
          yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id)
            VALUES (${failedIntent}, 'SUBMIT', 2, ${eventType}, NULL)`
          expect(yield* read(1)).toBeNull()
          expect(yield* read(2)).toEqual([])
        }

        // Uncertain pre-broker states must fail closed.
        for (const eventType of ['SUBMIT_UNKNOWN', 'RECOVERY_NOT_FOUND'] as const) {
          yield* sql`DELETE FROM mutation_events WHERE intent_id=${failedIntent}`
          yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id)
            VALUES (${failedIntent}, 'SUBMIT', 2, ${eventType}, NULL)`
          expect(yield* read(2)).toBeNull()
        }

        // Terminal broker EXPIRED order tree with 0 fills skips on next bar.
        yield* sql`UPDATE intents SET terminal_outcome='EXPIRED' WHERE intent_id=${failedIntent}`
        yield* sql`DELETE FROM mutation_events WHERE intent_id=${failedIntent}`
        yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id)
          VALUES (${failedIntent}, 'SUBMIT', 2, 'SUBMIT_ACCEPTED', 'root-exp')`
        yield* sql`INSERT INTO broker_events (event_id, account_id, source_sequence)
          VALUES ('exp-root', 'account', 1), ('exp-child', 'account', 2)`
        yield* sql`INSERT INTO orders (event_id, account_id, intent_id, broker_order_id, client_order_id,
          parent_broker_order_id, symbol, side, quantity_atoms, filled_quantity_atoms, status) VALUES
          ('exp-root', 'account', ${failedIntent}, 'root-exp', 'client-r', NULL, 'NFLX', 'BUY', 1000000000, 0, 'EXPIRED'),
          ('exp-child', 'account', ${failedIntent}, 'stop-exp', 'child-r', 'root-exp', 'NFLX', 'SELL', 1000000000, 0, 'EXPIRED')`
        expect(yield* read(1)).toBeNull()
        expect(yield* read(2)).toEqual([])

        // Stopped-out COMPLETED partner with a fill must remain fail-closed.
        yield* sql`INSERT INTO fills(intent_id,account_id,symbol,side,quantity_atoms)
          VALUES (${failedIntent}, 'account', 'NFLX', 'BUY', 1000000000)`
        expect(yield* read(2)).toBeNull()
      }),
    ))

  test('v59 blocks same-bar retry after a second-leg zero-fill cancellation and retries cleanly on the next bar', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize()
        yield* insertObservation(sibling, 'obs-nvda', intent, 'NVDA', minuteEnd(1))
        yield* insertObservation(second, 'obs-msft-cancel', otherIntent, 'MSFT', minuteEnd(1), false)
        yield* sql`UPDATE autonomous_cycles SET state='COMPLETED' WHERE cycle_id = ${second}`
        yield* sql`UPDATE intents SET state='TERMINAL', terminal_outcome='CANCELED',
          client_order_id='client-m', quantity_atoms=1000000000 WHERE intent_id=${otherIntent}`
        yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id) VALUES
          (${otherIntent}, 'SUBMIT', 2, 'SUBMIT_ACCEPTED', 'root-m'),
          (${otherIntent}, 'CANCEL', 2, 'CANCEL_ACCEPTED', 'root-m'),
          (${otherIntent}, 'CANCEL', 3, 'RECOVERY_FOUND', 'root-m')`
        yield* sql`INSERT INTO broker_events (event_id, account_id, source_sequence)
          VALUES ('m-root', 'account', 10), ('m-child', 'account', 11)`
        yield* sql`INSERT INTO orders (event_id, account_id, intent_id, broker_order_id, client_order_id,
          parent_broker_order_id, symbol, side, quantity_atoms, filled_quantity_atoms, status) VALUES
          ('m-root', 'account', ${otherIntent}, 'root-m', 'client-m', NULL, 'MSFT', 'BUY', 1000000000, 0, 'CANCELED'),
          ('m-child', 'account', ${otherIntent}, 'stop-m', 'child-m', 'root-m', 'MSFT', 'SELL', 1000000000, 0, 'CANCELED')`
        // Same bar returns null to prevent an infinite retry loop; next bar keeps NVDA and retries.
        expect(yield* read(1)).toBeNull()
        expect(yield* read(2)).toEqual([
          { cycleId: sibling, authorityGenerationHash: authority, symbol: 'NVDA', protectionIntentIds: [intent] },
        ])
      }),
    ))

  test('V60 carries a held allocation only for a fully filled observed triple-risk order', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize(v60OrderFlow)
        yield* insertObservation(sibling, 'obs-alloc', intent, 'NVDA', minuteEnd(45))
        const base = {
          cycleId: sibling,
          authorityGenerationHash: authority,
          symbol: 'NVDA',
          protectionIntentIds: [intent],
        }
        const flags = { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true, xenonObservedRanking: true }
        const setFlags = (value: Record<string, string | boolean>) =>
          sql`UPDATE autonomous_cycle_shadow_decisions
              SET document = jsonb_set(document, '{strategyDecision,featureFlags}', ${sql.json(value)})
              WHERE cycle_id = ${sibling}`
        const readFill = () => read(46, v60OrderFlow)
        yield* sql`UPDATE intents SET quantity_atoms = 2000000000 WHERE intent_id = ${intent}`
        yield* setFlags(flags)
        expect(yield* readFill()).toEqual([base])
        yield* sql`INSERT INTO fills(intent_id, account_id, symbol, side, quantity_atoms)
          VALUES (${intent}, 'account', 'NVDA', 'BUY', 1000000000)`
        expect(yield* readFill()).toEqual([{ ...base, waterfillAllocatedQuantityAtoms: '2000000000' }])
        yield* sql`UPDATE intents SET terminal_outcome = 'CANCELED' WHERE intent_id = ${intent}`
        expect(yield* readFill()).toEqual([base])
        yield* sql`UPDATE intents SET terminal_outcome = 'FILLED' WHERE intent_id = ${intent}`
        for (const invalid of [
          {},
          { xenonTripleRisk: true, xenonObservedRanking: true },
          { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true },
          { schemaVersion: entryFeatureFlagsVersion, xenonObservedRanking: true },
          { ...flags, xenonTripleRisk: false },
          { ...flags, xenonObservedRanking: false },
          { ...flags, xenonTripleRisk: 'true' },
          { ...flags, xenonObservedRanking: 'true' },
          { ...flags, schemaVersion: 'bayn.jev-entry-feature-flags.v2' },
          { ...flags, unknownFlag: true },
        ]) {
          yield* setFlags(invalid)
          expect(yield* readFill(), JSON.stringify(invalid)).toEqual([base])
        }
      }),
    ))

  test('v60 order-flow resolves initial slots, grace handoff, and zero-fill skips with strict protocol isolation', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read, store }) =>
      Effect.gen(function* () {
        yield* initialize(v60OrderFlow)
        yield* insertObservation(sibling, 'obs-flow-first', intent, 'NVDA', minuteEnd(1))
        yield* insertObservation(second, 'obs-flow-second', otherIntent, 'INTC', minuteEnd(3))
        const nvda = {
          cycleId: sibling,
          authorityGenerationHash: authority,
          symbol: 'NVDA',
          protectionIntentIds: [intent],
        }
        const intc = {
          cycleId: second,
          authorityGenerationHash: authority,
          symbol: 'INTC',
          protectionIntentIds: [otherIntent],
        }
        // Strict isolation against historical V60, V59, rolling V59, V58, and tampered documents.
        expect(yield* read(1, v60)).toBeNull()
        expect(yield* read(1, v59)).toBeNull()
        expect(yield* read(1, retainedRollingV59)).toBeNull()
        expect(yield* read(1, v58)).toBeNull()
        expect(yield* read(1, { ...v60OrderFlow, maximumPositions: 1 })).toBeNull()

        // Initial slot and grace handoff on opening minute 1.
        expect(yield* read(1, v60OrderFlow)).toEqual([nvda])
        expect(yield* read(2, v60OrderFlow)).toEqual([nvda])
        expect(yield* read(3, v60OrderFlow)).toEqual([nvda, intc])
        expect(yield* read(4, v60OrderFlow)).toBeNull()

        // Scheduled opening (29) and rolling slots (45, 180, 315) + half-day close cutoff.
        const halfDay = { ...session, closeAt: '2026-09-04T17:00:00.000Z' }
        for (const origin of [29, 45, 180, 315]) {
          yield* sql`DELETE FROM intraday_candidate_observations WHERE cycle_id = ${second}`
          yield* sql`UPDATE intraday_candidate_observations
            SET payload = jsonb_set(payload, '{manifest,rangeEndAt}', ${sql.json(minuteEnd(origin))})
            WHERE cycle_id = ${sibling}`
          expect(yield* read(origin, v60OrderFlow)).toEqual([nvda])
          expect(yield* read(origin + 1, v60OrderFlow)).toEqual([nvda])
          expect(yield* read(origin + 2, v60OrderFlow)).toEqual([nvda])
          expect(yield* read(origin + 3, v60OrderFlow)).toBeNull()
          if (origin === 180) {
            expect(yield* read(origin, v60OrderFlow, halfDay)).toBeNull()
          }
        }

        // Confirmed zero-fill cancellation skipped on grace handoff and loadNativeEntryObservation advances cleanly.
        yield* sql`DELETE FROM intraday_candidate_observations WHERE cycle_id IN (${sibling}, ${second})`
        yield* sql`DELETE FROM autonomous_cycle_shadow_decisions WHERE cycle_id IN (${sibling}, ${second})`
        yield* sql`DELETE FROM fills WHERE intent_id IN (${intent}, ${otherIntent})`
        yield* sql`DELETE FROM intents WHERE intent_id IN (${intent}, ${otherIntent})`
        yield* insertObservation(second, 'obs-flow-cancel', otherIntent, 'NFLX', minuteEnd(1), false)
        yield* sql`UPDATE autonomous_cycles SET state='COMPLETED' WHERE cycle_id = ${second}`
        yield* sql`UPDATE intents SET state='TERMINAL', terminal_outcome='REJECTED',
          client_order_id='client-flow-r', quantity_atoms=1000000000 WHERE intent_id=${otherIntent}`
        yield* sql`INSERT INTO mutation_events (intent_id, operation, sequence, event_type, broker_order_id)
          VALUES (${otherIntent}, 'SUBMIT', 2, 'SUBMIT_REJECTED', NULL)`
        expect(yield* read(1, v60OrderFlow)).toBeNull()
        expect(yield* read(2, v60OrderFlow)).toEqual([])
        const native = nativeJevFixture(
          JevPurpose.Entry,
          '2026-09-04T13:33:01.000Z',
          'account',
          candidateJevProtocolV56Document,
        )
        const eligibility = new Error('v60OrderFlow reached eligibility check')
        const advanced = yield* loadNativeEntryObservation(
          {
            cycleId,
            authorityGenerationHash: authority,
            protocol: v60OrderFlow,
            portfolio: { ...native.portfolio, concurrentDisjointPositions: true },
          },
          minuteEnd(2),
          Effect.succeed(native.snapshot),
          Effect.fail(eligibility),
        ).pipe(Effect.provideService(CandidateObservationStore, store), Effect.result)
        expect(advanced).toEqual(Result.fail(eligibility))
      }),
    ))

  test('historical v60 and retainedRollingV59 stay strictly isolated from v60 order-flow', () =>
    withXenonWindow(({ sql, initialize, insertObservation, read }) =>
      Effect.gen(function* () {
        yield* initialize(v60)
        yield* insertObservation(sibling, 'obs-hist-v60', intent, 'AAPL', minuteEnd(45))
        const aapl = {
          cycleId: sibling,
          authorityGenerationHash: authority,
          symbol: 'AAPL',
          protectionIntentIds: [intent],
        }
        expect(yield* read(45, v60)).toEqual([aapl])
        expect(yield* read(45, v60OrderFlow)).toBeNull()
        expect(yield* read(45, v59)).toBeNull()

        const rollingHash = qualifyingJevProtocolHash(retainedRollingV59)
        if (rollingHash === null) throw new Error('Expected qualifying hash for retainedRollingV59')
        yield* sql`UPDATE autonomous_cycles SET strategy_protocol_hash = ${rollingHash}`
        expect(yield* read(45, retainedRollingV59)).toEqual([aapl])
        expect(yield* read(45, v59)).toBeNull()
        expect(yield* read(45, v60)).toBeNull()
        expect(yield* read(45, v60OrderFlow)).toBeNull()
      }),
    ))

  test('indexes the exact maximum window without rewriting retained payloads or mixing scopes', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE intraday_candidate_observations (
              content_hash text, cycle_id text, observed_at timestamptz, payload jsonb
            ) ON COMMIT DROP`
            yield* sql`CREATE INDEX probe_cycle_time ON intraday_candidate_observations(cycle_id, observed_at)`
            const cycleId = '1'.repeat(64)
            const otherCycleId = '2'.repeat(64)
            const peerCycleId = '3'.repeat(64)
            const scope = {
              schema_version: 'bayn.autonomous-cycle.v4',
              identity_schema_version: 'bayn.autonomous-cycle-identity.v4',
              strategy_name: 'jev',
              strategy_protocol_hash: '7'.repeat(64),
              qualification_run_id: '8'.repeat(64),
              account_id: 'window-account',
              execution_policy_hash: '9'.repeat(64),
              execution_calendar_schema_version: 'bayn.alpaca-market-calendar-observation.v2',
              execution_calendar_source: 'alpaca-v2-calendar',
              execution_calendar_hash: 'a'.repeat(64),
              execution_session_date: '2026-09-04',
            }
            yield* sql`CREATE TEMP TABLE autonomous_cycles (
              cycle_id text PRIMARY KEY, schema_version text, identity_schema_version text, strategy_name text,
              strategy_protocol_hash text, qualification_run_id text, account_id text, execution_policy_hash text,
              execution_calendar_schema_version text, execution_calendar_source text, execution_calendar_hash text,
              execution_session_date date
            ) ON COMMIT DROP`
            yield* sql`CREATE INDEX probe_cycle_scope ON autonomous_cycles(qualification_run_id,account_id,execution_session_date)`
            const foreignScopes = Object.keys(scope).map((key, index) => ({
              cycle_id: String(index + 5).padStart(64, '0'),
              ...scope,
              [key]:
                key === 'execution_session_date'
                  ? '2026-09-03'
                  : key.endsWith('_hash') || key === 'qualification_run_id'
                    ? 'f'.repeat(64)
                    : `foreign-${key}`,
            }))
            const rollingNative = nativeJevFixture(
              JevPurpose.Entry,
              undefined,
              undefined,
              retainedJevProtocolV46Document,
            )
            const rollingPolicy = Result.getOrThrow(
              makeCycleExecutionPolicyFromModel(rollingNative.protocol.executionModel),
            )
            if (rollingPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
              throw new Error('Expected the current native policy')
            const rolling = ['2026-09-04T23:59:50.000Z', '2026-09-04T23:59:55.000Z', '2026-09-05T00:00:01.000Z'].map(
              (at) => {
                const lease = Result.getOrThrow(
                  tradingWindow(continuousMarketHours, at, {
                    ...continuousExecutionPolicy,
                    sessionEntryCutoffMs: 0,
                  }),
                )
                if (lease === null) throw new Error('Expected a continuous lease')
                const draft = Result.getOrThrow(
                  makeIntradayCycleDraft(
                    {
                      cycleBindingId: scope.qualification_run_id,
                      strategyName: 'jev',
                      strategyProtocolHash: scope.strategy_protocol_hash,
                      accountId: scope.account_id,
                      executionPolicy: rollingPolicy,
                    },
                    continuousMarketHours,
                    lease,
                  ),
                )
                const query = Result.getOrThrow(
                  jevObservationQuery(
                    makeInitialCycle(draft, at),
                    rollingNative.protocol,
                    continuousMarketHours,
                    at,
                    JevPurpose.Entry,
                  ),
                )
                return {
                  at,
                  query,
                  draft,
                  scope: {
                    ...scope,
                    cycle_id: draft.identity.cycleId,
                    execution_calendar_schema_version: draft.identity.executionCalendarSchemaVersion,
                    execution_calendar_source: draft.identity.executionCalendarSource,
                    execution_calendar_hash: draft.identity.executionCalendarHash,
                    execution_session_date: draft.identity.executionSessionDate,
                  },
                }
              },
            )
            expect(new Set(rolling.map((r) => r.scope.execution_calendar_hash)).size).toBe(3)
            expect(rolling.map((r) => r.scope.execution_session_date)).toEqual([
              '2026-09-04',
              '2026-09-04',
              '2026-09-05',
            ])
            expect(rolling.map((r) => r.query.rangeEndAt)).toEqual(Array(3).fill('2026-09-04T23:59:00.000Z'))
            const firstRolling = rolling[0]
            if (firstRolling === undefined) throw new Error('Missing continuous source')
            const cycles = [
              { cycle_id: cycleId, ...scope },
              { cycle_id: peerCycleId, ...scope },
              { cycle_id: otherCycleId, ...scope, account_id: 'different-account' },
              { cycle_id: '4'.repeat(64), ...scope, account_id: 'empty-account' },
              ...foreignScopes,
              ...rolling.map((r) => r.scope),
            ] as const
            yield* sql`INSERT INTO autonomous_cycles ${sql.insert(cycles)}`
            const rows = [
              [cycleId, JevPurpose.Entry, '2026-09-04T14:30:00.000Z', '2026-09-04T14:31:00.000Z'],
              [cycleId, JevPurpose.Entry, '2026-09-04T14:29:00.000Z', '2026-09-04T14:35:00.000Z'],
              [cycleId, JevPurpose.Manage, '2026-09-04T15:00:00.000Z', '2026-09-04T15:01:00.000Z'],
              [otherCycleId, JevPurpose.Entry, '2026-09-04T16:00:00.000Z', '2026-09-04T16:01:00.000Z'],
              [peerCycleId, JevPurpose.Entry, '2026-09-04T14:31:00.000Z', '2026-09-04T14:32:00.000Z'],
              [firstRolling.scope.cycle_id, JevPurpose.Entry, firstRolling.query.rangeEndAt, firstRolling.at],
              [firstRolling.scope.cycle_id, JevPurpose.Manage, firstRolling.query.rangeEndAt, firstRolling.at],
            ] as const
            for (const [index, [scope, purpose, windowEndAt, observedAt]] of rows.entries()) {
              yield* sql`INSERT INTO intraday_candidate_observations
                VALUES (${String(index)}, ${scope}, ${observedAt}, ${sql.json({
                  schemaVersion: 'bayn.jev-observation.v1',
                  portfolio: { purpose },
                  manifest: { rangeEndAt: windowEndAt },
                  sourcePadding: 'retained immutable source '.repeat(10_000),
                })})`
            }
            for (const foreign of foreignScopes)
              yield* sql`INSERT INTO intraday_candidate_observations VALUES (${foreign.cycle_id},${foreign.cycle_id},
                '2026-09-04T18:01:00Z',${sql.json({
                  schemaVersion: 'bayn.jev-observation.v1',
                  portfolio: { purpose: JevPurpose.Entry },
                  manifest: { rangeEndAt: '2026-09-04T18:00:00.000Z' },
                })})`
            yield* sql`INSERT INTO intraday_candidate_observations VALUES ('retired',${cycleId},
              '2026-09-04T17:01:00Z',${sql.json({
                schemaVersion: 'bayn.intraday-candidate-observation.v2',
                portfolio: { purpose: JevPurpose.Entry },
                manifest: { rangeEndAt: '2026-09-04T17:00:00.000Z' },
              })})`
            const store = yield* makeCandidateObservationStore
            const readRequests = [
              { cycleId, purpose: JevPurpose.Entry },
              { cycleId, purpose: JevPurpose.Manage },
              { cycleId: otherCycleId, purpose: JevPurpose.Entry },
              { cycleId: '4'.repeat(64), purpose: JevPurpose.Entry },
              { cycleId: 'e'.repeat(64), purpose: JevPurpose.Entry },
              { cycleId: peerCycleId, purpose: JevPurpose.Entry },
              { cycleId: peerCycleId, purpose: JevPurpose.Manage },
              ...foreignScopes.map((scope) => ({ cycleId: scope.cycle_id, purpose: JevPurpose.Entry })),
              ...rolling.map((r) => ({ cycleId: r.scope.cycle_id, purpose: JevPurpose.Entry })),
              ...rolling.slice(1).map((r) => ({ cycleId: r.scope.cycle_id, purpose: JevPurpose.Manage })),
            ]
            const readWindows = Effect.all(readRequests.map((request) => store.latestJevWindowEnd(request)))
            const expected = [
              Option.some('2026-09-04T14:31:00.000Z'),
              Option.some('2026-09-04T15:00:00.000Z'),
              Option.some('2026-09-04T16:00:00.000Z'),
              Option.none(),
              Option.none(),
              Option.some('2026-09-04T14:31:00.000Z'),
              Option.none(),
              ...foreignScopes.map(() => Option.some('2026-09-04T18:00:00.000Z')),
              ...rolling.map((r) => Option.some(r.query.rangeEndAt)),
              ...rolling.slice(1).map(() => Option.none()),
            ]
            const actualWindows = [...(yield* readWindows)]
            expect(actualWindows).toEqual(expected)
            if (formalModelExecutable !== undefined) {
              const byCycle = new Map(cycles.map((scope) => [scope.cycle_id, scope]))
              const source = (cycle: string, purpose: JevPurpose, end: string, jev = true) => ({
                cycle,
                scope: byCycle.get(cycle),
                entry: purpose === JevPurpose.Entry,
                windowEnd: String(Date.parse(end)),
                jev,
              })
              const sources = [
                ...rows.map(([cycle, purpose, end]) => source(cycle, purpose, end)),
                ...foreignScopes.map((scope) => source(scope.cycle_id, JevPurpose.Entry, '2026-09-04T18:00:00.000Z')),
                source(cycleId, JevPurpose.Entry, '2026-09-04T17:00:00.000Z', false),
              ]
              expect(
                runFormalModel(
                  readRequests.map(({ cycleId, purpose }) => ({
                    operation: 'latestCompatibleEntryWindow',
                    targetExists: byCycle.has(cycleId),
                    targetCycle: cycleId,
                    scope: byCycle.get(cycleId) ?? scope,
                    entry: purpose === JevPurpose.Entry,
                    sources,
                  })),
                ),
              ).toEqual(actualWindows.map((at) => Option.getOrNull(Option.map(at, Date.parse))))
            }
            const native = nativeJevFixture(undefined, '2026-09-04T14:31:02.000Z')
            const input = {
              cycleId,
              authorityGenerationHash: native.observation.payload.authorityGenerationHash,
              protocol: native.protocol,
              portfolio: native.portfolio,
            }
            let snapshotReads = 0
            const marker = new Error('Unconsumed source read reached')
            const snapshot = Effect.sync(() => {
              snapshotReads += 1
            }).pipe(Effect.andThen(Effect.fail(marker)))
            const consumed = yield* loadNativeEntryObservation(input, '2026-09-04T14:31:00.000Z', snapshot).pipe(
              Effect.provideService(CandidateObservationStore, store),
              Effect.result,
            )
            expect(consumed).toMatchObject({
              _tag: 'Failure',
              failure: { _tag: 'JevAwaitingFreshWindow', availableAt: '2026-09-04T14:32:02.000Z' },
            })
            expect(snapshotReads).toBe(0)
            const nextWindow = yield* loadNativeEntryObservation(input, '2026-09-04T14:32:00.000Z', snapshot).pipe(
              Effect.provideService(CandidateObservationStore, store),
              Effect.result,
            )
            if (nextWindow._tag !== 'Failure')
              throw new Error('source-read sentinel must stop before observation construction')
            expect(nextWindow.failure).toBe(marker)
            expect(snapshotReads).toBe(1)
            for (const r of rolling.slice(1)) {
              const repeated = yield* loadNativeEntryObservation(
                { ...input, cycleId: r.scope.cycle_id },
                r.query.rangeEndAt,
                snapshot,
              ).pipe(Effect.provideService(CandidateObservationStore, store), Effect.result)
              expect(repeated).toMatchObject({
                _tag: 'Failure',
                failure: { _tag: 'JevAwaitingFreshWindow', availableAt: '2026-09-05T00:00:02.000Z' },
              })
            }
            expect(snapshotReads).toBe(1)
            const original = yield* sql`SELECT * FROM intraday_candidate_observations ORDER BY content_hash`
            yield* observationWindowIndex
            yield* entryWindowIndex
            expect([...(yield* readWindows)]).toEqual(expected)
            expect(yield* sql`SELECT * FROM intraday_candidate_observations ORDER BY content_hash`).toEqual(original)
            yield* sql`ANALYZE intraday_candidate_observations`
            yield* sql`SET LOCAL enable_seqscan=off`
            const plan = yield* sql`EXPLAIN (ANALYZE,FORMAT JSON)
              ${latestJevObservationWindowQuery(sql, { cycleId, purpose: JevPurpose.Entry })}`
            const actual = JSON.stringify(plan)
            expect(actual).toContain('intraday_candidate_observations_jev_entry_window')
            expect(actual).toContain('"Node Type":"Limit"')
            expect(actual).not.toContain('"Node Type":"Sort"')
            expect(actual).toContain('cycle_id = ANY')
            const alphaEnd = '2026-09-04T19:00:00.000Z'
            yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
              VALUES ('alpha-window', ${cycleId}, ${alphaEnd}, ${sql.json({
                schemaVersion: 'bayn.intraday-alpha-observation.v1',
                manifest: { rangeEndAt: alphaEnd },
                portfolio: { purpose: JevPurpose.Entry },
              })})`
            expect([...(yield* readWindows)]).toEqual(expected)
            expect(
              yield* store.latestJevWindowEnd({
                cycleId,
                purpose: JevPurpose.Entry,
                schemaVersion: 'bayn.intraday-alpha-observation.v1',
              }),
            ).toEqual(Option.some(alphaEnd))
            const alphaV4End = '2026-09-04T19:05:00.000Z'
            yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
              VALUES ('alpha-v4-window', ${cycleId}, ${alphaV4End}, ${sql.json({
                schemaVersion: 'bayn.intraday-alpha-observation.v4',
                manifest: { rangeEndAt: alphaV4End },
                portfolio: { purpose: JevPurpose.Entry },
              })})`
            expect([...(yield* readWindows)]).toEqual(expected)
            expect(
              yield* store.latestJevWindowEnd({
                cycleId,
                purpose: JevPurpose.Entry,
                schemaVersion: 'bayn.intraday-alpha-observation.v4',
              }),
            ).toEqual(Option.some(alphaV4End))
            expect(
              yield* store.latestJevWindowEnd({
                cycleId: peerCycleId,
                purpose: JevPurpose.Entry,
                schemaVersion: 'bayn.intraday-alpha-observation.v4',
              }),
            ).toEqual(Option.some(alphaV4End))
            yield* sql`CREATE INDEX intraday_candidate_observations_alpha_v4_entry_window
              ON intraday_candidate_observations (
                (payload #>> '{portfolio,purpose}'), (payload #>> '{manifest,rangeEndAt}') DESC, cycle_id
              ) WHERE payload ->> 'schemaVersion' = 'bayn.intraday-alpha-observation.v4'`
            yield* sql`ANALYZE intraday_candidate_observations`
            const v4Plan = yield* sql`EXPLAIN (ANALYZE,FORMAT JSON)
              ${latestJevObservationWindowQuery(sql, {
                cycleId,
                purpose: JevPurpose.Entry,
                schemaVersion: 'bayn.intraday-alpha-observation.v4',
              })}`
            expect(JSON.stringify(v4Plan)).toContain('intraday_candidate_observations_alpha_v4_entry_window')
            expect(JSON.stringify(v4Plan)).toContain('"Node Type":"Limit"')
            expect(JSON.stringify(v4Plan)).not.toContain('"Node Type":"Sort"')

            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text, decision_hash text, document jsonb
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES
              (${cycleId}, 'v4-noise', ${sql.json({
                orderedIntentIds: ['intent-qqq'],
                strategyDecision: {
                  schemaVersion: 'bayn.intraday-alpha-target.v4',
                  phase: 'NOISE_AREA_TREND',
                  selectedSymbols: ['QQQ'],
                },
              })}),
              (${peerCycleId}, 'v4-afternoon', ${sql.json({
                orderedIntentIds: ['intent-wdc', 'intent-amd'],
                strategyDecision: {
                  schemaVersion: 'bayn.intraday-alpha-target.v4',
                  phase: 'MIDDAY_REVERSION',
                  selectedSymbols: ['AMD', 'WDC'],
                },
              })})`
            expect(
              yield* store.readIntradayAlphaSessionState({
                cycleId,
                accountId: scope.account_id,
                sessionDate: scope.execution_session_date,
                strategyProtocolHash: scope.strategy_protocol_hash,
              }),
            ).toEqual({
              morningOrbTakenSymbols: [],
              middayReversionCompleted: true,
              noiseAreaTakenSymbols: ['QQQ'],
            })
          }),
        )
      }),
    )
  })
})
