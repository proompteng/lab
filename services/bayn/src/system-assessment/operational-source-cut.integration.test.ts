import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { NodeServices } from '@effect/platform-node'
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'

import { postgresMigrations } from '../db/postgres-migrations'
import { marketCalendarQueryFromSession } from '../cycle/runner/calendar-decisions'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { ControllerPassEvidenceSchema } from './decision-work'
import { testHash } from './fixtures.test-support'
import { bindOperationalObligations, bindOperationalWork } from './operational-obligations'
import { operationalRegistrationFixture } from './operational-period.test-support'
import { OperationalSourceCutSchema, replayOperationalSourceRecords } from './operational-source-cut'
import { emptySourceCutFixture } from './source-cut.test-support'
import { makeSystemSourceRecord, persistSystemSourceRecord, SystemSourceRecordKind } from './source-records'
import { makeOperationalSourceSpool } from './operational-capture'
import { persistenceDocumentFixture } from './decision-persistence.test-support'
import { replacementProtectionFixture } from './protection-evidence.test-support'
import { decisionAdmissionWitnesses, indexDecisionAdmissionMutations } from './decision-admissions'
import { MutationEventSchema, MutationEventType } from '../execution/mutations/model'
import { readSystemControllerPasses, systemControllerPassQuery } from './capture-queries'
import {
  makeOperationalSafetyAudit,
  evaluateOperationalAssessment,
  verifyStoredOperationalAssessment,
} from './operational-assessment'
import { qualificationDeadlines } from './configuration'

const postgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(url), maxConnections: 4 }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
const fixture = (status = 200) => {
  const registration = operationalRegistrationFixture()
  const candidate = registration.policies[0]
  const at = (offset: number) =>
    new Date(Date.parse(registration.calendar.sessions[0]!.openAt) + 2000 + offset).toISOString()
  const { normalizedResponseHash: _hash, ...originalCalendar } = registration.calendar.marketCalendar
  const material = {
    ...originalCalendar,
    requestedRange: Result.getOrThrow(marketCalendarQueryFromSession(at(0).slice(0, 10))),
  }
  const calendar = { ...material, normalizedResponseHash: testHash(material) }
  const pass = Schema.decodeUnknownSync(ControllerPassEvidenceSchema)({
    controllerKey: candidate.capitalAuthorization!.request.broker.identityHash,
    planHash: registration.obligations.configuration.controllerPlanHash,
    epoch: 1,
    sequence: 1,
    receiptHash: testHash('retained closed pass'),
    completedAt: at(3),
    observation: {
      result: 'SUCCESS',
      outcome: 'WINDOW_CLOSED',
      executionIssuedAt: at(-1),
      observedAt: at(2),
      executionBuild: {
        sourceRevision: candidate.sourceRevision,
        imageRepository: 'registry.example.test/lab/bayn',
        imageDigest: `sha256:${candidate.imageDigest}`,
      },
      closedEntryWindow: {
        schemaVersion: 'bayn.closed-entry-window.v1',
        accountId: candidate.riskPolicy.accountId,
        authorityGenerationHash: candidate.authorityGenerationHash,
        strategyProtocolHash: candidate.protocolHash,
        evaluatedAt: at(0),
        decidedAt: at(1),
        calendar,
        executionPolicy: Result.getOrThrow(
          makeCycleExecutionPolicyFromModel(registration.obligations.configuration.protocol.executionModel),
        ),
        calendarRead: {
          requestId: 'synthetic-calendar-read',
          status,
          contentHash: testHash(calendar),
          observedAt: at(1),
        },
      },
    },
  })
  const { cut: base } = emptySourceCutFixture()
  const legacy = {
    ...base,
    registrationHash: testHash(registration),
    asOf: at(180000),
    runtimeConfigurationHash: registration.obligations.runtimeConfigurationHash,
    financial: [],
    controllerPasses: [pass],
    durableObservations: [
      {
        kind: 'CONTROLLER' as const,
        sourceHash: pass.receiptHash,
        sourceAt: pass.completedAt,
        witnessedAt: at(4),
        correct: true,
      },
    ],
  }
  const record = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, pass))
  const cut = Schema.decodeUnknownSync(OperationalSourceCutSchema)({
    ...legacy,
    schemaVersion: 'bayn.operational-source-cut.v1',
    records: [{ kind: record.kind, sourceId: pass.receiptHash, recordHash: record.recordHash }],
  })
  return { registration, legacy, cut, record, pass }
}

const assessmentFixture = (
  cut: typeof OperationalSourceCutSchema.Type,
  registration: ReturnType<typeof operationalRegistrationFixture>,
) => {
  const safety = Result.getOrThrow(
    makeOperationalSafetyAudit({
      schemaVersion: 'bayn.operational-safety-audit.v1',
      coverage: 'COMPLETE',
      auditEvidenceHash: testHash('compact source safety evidence'),
      registrationHash: cut.registrationHash,
      asOf: cut.asOf,
      violations: [],
    }),
  )
  return {
    input: {
      schemaVersion: 'bayn.operational-assessment-input.v2',
      registration,
      sourceCutHash: testHash(cut),
      safety,
    },
    sources: new Set([
      registration.calendar.sourceHash,
      ...registration.retainedIncidentSources,
      safety.sourceHash,
      safety.auditEvidenceHash,
    ]),
  }
}

postgres('replayed operational source records', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  beforeAll(async () => {
    template = await prepareClonedPostgres(baynTestPostgresUrl ?? '', async (url) => {
      const schema = makeRuntime(url)
      try {
        await schema.runPromise(postgresMigrations)
      } finally {
        await schema.dispose()
      }
    })
  }, 30000)
  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url)
  }, 30000)
  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })
  afterAll(async () => {
    await template?.dispose()
  })

  test('deduplicates ordered broker evidence while replaying each distinct pass exactly', async () => {
    const f = fixture()
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const controller = f.pass.controllerKey
        const orders = [
          { id: 'a', qty: '1.0100' },
          { id: 'b', qty: '9007199254740993' },
        ]
        const variants = [orders, orders, orders.toReversed(), [orders[0]!, orders[0]!], [], null, undefined]
        const passes = variants.map((orders, sequence) => ({
          ...f.pass.observation,
          sequence,
          positionHold: {
            evidence: { portfolio: { brokerState: { ...(orders === undefined ? {} : { orders }), cash: '42' } } },
          },
        }))
        yield* Effect.forEach(
          passes,
          (last_pass, last_sequence) => {
            const status = {
              controller_key: controller,
              plan_hash: f.pass.planHash,
              epoch: f.pass.epoch,
              active: true,
              last_sequence,
              completed_at: f.pass.completedAt,
              last_receipt_hash: testHash(last_pass),
              last_pass,
            }
            return sql`INSERT INTO execution_controller_observations(controller_key, status) VALUES (${controller}, ${sql.json(status)})`
          },
          { concurrency: 4 },
        )
        const at = f.pass.completedAt
        const rows = yield* systemControllerPassQuery(sql, controller, f.pass.planHash, at, at, at)
        expect(
          rows.toSorted((a, b) => Number(a['sequence']) - Number(b['sequence'])).map((row) => row['observation']),
        ).toEqual(passes)
        expect(
          yield* sql`SELECT count(*)::int AS observations, count(orders_blob_sha256)::int AS references,
          count(DISTINCT orders_blob_sha256)::int AS arrays,
          (SELECT count(*)::int FROM execution_controller_blob_sources WHERE kind = 'ORDERS') AS stored_blobs
          FROM execution_controller_observations`,
        ).toEqual([{ observations: 7, references: 4, arrays: 3, stored_blobs: 3 }])
      }),
    )
  })

  test('verifies order bytes and rejects forged, missing and mutable evidence', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const path = '{last_pass,positionHold,evidence,portfolio,brokerState,orders}'
        yield* sql`INSERT INTO execution_controller_observations(controller_key, status)
          SELECT 'test', jsonb_set('{"last_pass":{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}}',
            ${path}::text[], payload)
          FROM (VALUES ('[1.00, 2]'::jsonb), ('[1, 2]'::jsonb)) AS inputs(payload)`
        expect(
          yield* sql`SELECT (replay_controller_status(o) #> ${path}::text[])::text AS orders
          FROM execution_controller_observations o ORDER BY observation_id`,
        ).toEqual([{ orders: '[1.00, 2]' }, { orders: '[1, 2]' }])
        // Re-inserting rehydrated statuses deduplicates across controllers via content-addressed blob sources.
        yield* sql`INSERT INTO execution_controller_observations(controller_key,status)
          SELECT 'other', replay_controller_status(o) FROM execution_controller_observations o WHERE controller_key='test'
          UNION ALL
          SELECT 'test', replay_controller_status(o) FROM execution_controller_observations o WHERE controller_key='test'`
        expect(
          yield* sql`SELECT controller_key, count(orders_blob_sha256)::int AS slimmed,
            count(*) FILTER (WHERE status #> ${path}::text[] IS NOT NULL)::int AS inline_orders
          FROM execution_controller_observations GROUP BY controller_key ORDER BY controller_key`,
        ).toEqual([
          { controller_key: 'other', slimmed: 2, inline_orders: 0 },
          { controller_key: 'test', slimmed: 4, inline_orders: 0 },
        ])
        expect(
          yield* sql`SELECT count(*)::int AS blobs FROM execution_controller_blob_sources WHERE kind = 'ORDERS'`,
        ).toEqual([{ blobs: 2 }])
        expect(
          yield* sql`SELECT replay_controller_status(jsonb_populate_record(NULL::execution_controller_observations,
          '{"status":{"last_pass":{"result":"retained"}}}')) AS status`,
        ).toEqual([{ status: { last_pass: { result: 'retained' } } }])
        for (const invalid of [
          sql`INSERT INTO execution_controller_observations(controller_key, status, orders_blob_sha256)
            SELECT 'copy', status, orders_blob_sha256 FROM execution_controller_observations LIMIT 1`,
          sql`INSERT INTO execution_controller_observations(controller_key, status, orders_sha256)
            SELECT 'copy', status, orders_blob_sha256 FROM execution_controller_observations LIMIT 1`,
          sql`SELECT replay_controller_status(jsonb_populate_record(o, '{"status":{}}'))
            FROM execution_controller_observations o WHERE orders_blob_sha256 IS NOT NULL LIMIT 1`,
          sql`SELECT replay_controller_status(jsonb_populate_record(o, '{"orders_blob_sha256":"\\\\x0000000000000000000000000000000000000000000000000000000000000000"}'))
            FROM execution_controller_observations o WHERE orders_blob_sha256 IS NOT NULL LIMIT 1`,
          sql`SELECT replay_controller_status(jsonb_populate_record(NULL::execution_controller_observations,
            '{"controller_key":"test","status":{"last_pass":{"positionHold":{"evidence":{"portfolio":{"brokerState":{}}}}}},"orders_source_id":-1,"orders_sha256":"\\\\x0000000000000000000000000000000000000000000000000000000000000000"}'))`,
          sql`UPDATE execution_controller_blob_sources SET payload = payload`,
          sql`DELETE FROM execution_controller_blob_sources`,
          sql`TRUNCATE execution_controller_blob_sources`,
          sql`TRUNCATE execution_controller_order_sources`,
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(invalid))).toBe(true)
        }
      }),
    )
  })

  test('retains the real pass across deactivation without hiding contradictory active evidence', async () => {
    const f = fixture()
    await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const status = {
            controller_key: f.pass.controllerKey,
            plan_hash: f.pass.planHash,
            active: true,
            epoch: f.pass.epoch,
            last_sequence: f.pass.sequence,
            last_receipt_hash: f.pass.receiptHash,
            completed_at: f.pass.completedAt,
            last_pass: f.pass.observation,
          }
          for (const value of [status, { ...status, active: false, epoch: status.epoch + 1 }])
            yield* sql`INSERT INTO execution_controller_observations(controller_key, status)
          VALUES (${f.pass.controllerKey}, ${sql.json(value)})`
          const read = readSystemControllerPasses(
            f.pass.controllerKey,
            f.pass.planHash,
            f.registration.calendar.sessions[0]!.openAt,
            f.cut.asOf,
            f.cut.asOf,
          )
          const retained = yield* read
          expect(retained).toEqual([f.pass])
          for (const pass of retained)
            yield* persistSystemSourceRecord(
              Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, pass)),
            )
          const replayed = yield* replayOperationalSourceRecords(f.cut, f.registration)
          expect(replayed.work.controllerWork.get(f.pass.receiptHash)?.correct).toBe(true)
          expect(yield* sql`SELECT count(*)::integer AS count FROM execution_controller_observations`).toEqual([
            { count: 2 },
          ])

          yield* sql`INSERT INTO execution_controller_observations(controller_key, status)
        VALUES (${f.pass.controllerKey}, ${sql.json({ ...status, last_pass: { ...f.pass.observation, observedAt: f.pass.completedAt } })})`
          const conflicting = yield* read
          expect(conflicting).toHaveLength(2)
          const archive = yield* makeOperationalSourceSpool
          const result = yield* Effect.exit(
            Effect.forEach(conflicting, (pass) =>
              archive.spool(SystemSourceRecordKind.Controller, pass.receiptHash, pass),
            ),
          )
          expect(Exit.isFailure(result)).toBe(true)
        }),
      ),
    )
  })

  test.each([200, 429])(
    'preserves positive work and retained operational failure for calendar status %i',
    async (status) => {
      const f = fixture(status)
      const replayed = await runtime.runPromise(
        Effect.gen(function* () {
          yield* persistSystemSourceRecord(f.record)
          return yield* replayOperationalSourceRecords(f.cut, f.registration)
        }),
      )
      const work = replayed.work.controllerWork.get(f.pass.receiptHash)
      expect(work).toBeDefined()
      expect(work?.correct).toBe(status === 200)
      const hash = testHash('same logical evidence for equivalence')
      const full = Result.getOrThrow(bindOperationalObligations(f.legacy, f.registration, hash))
      const compact = Result.getOrThrow(bindOperationalWork(f.cut, f.registration, hash, replayed.work))
      expect(compact).toEqual(full)
      expect(compact.reliability.completions).toHaveLength(1)
    },
  )

  test('rejects missing, substituted and invented correctness evidence before creating verified work', async () => {
    const f = fixture()
    await runtime.runPromise(
      Effect.gen(function* () {
        expect(Exit.isFailure(yield* replayOperationalSourceRecords(f.cut, f.registration).pipe(Effect.exit))).toBe(
          true,
        )
        yield* persistSystemSourceRecord(f.record)
        const substituted = { ...f.cut, records: [{ ...f.cut.records[0]!, sourceId: testHash('another native pass') }] }
        expect(
          Exit.isFailure(yield* replayOperationalSourceRecords(substituted, f.registration).pipe(Effect.exit)),
        ).toBe(true)
        const fake = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, { correct: true }))
        yield* persistSystemSourceRecord(fake)
        const invented = { ...f.cut, records: [{ ...f.cut.records[0]!, recordHash: fake.recordHash }] }
        expect(Exit.isFailure(yield* replayOperationalSourceRecords(invented, f.registration).pipe(Effect.exit))).toBe(
          true,
        )
        expect(
          Exit.isFailure(
            yield* replayOperationalSourceRecords(
              { ...f.cut, records: [...f.cut.records, ...f.cut.records] },
              f.registration,
            ).pipe(Effect.exit),
          ),
        ).toBe(true)
      }),
    )
  })

  test('compact current assessments check unwitnessed builds and retain the exact deadline-tail boundary', async () => {
    const f = fixture()
    const bound = Result.getOrThrow(bindOperationalObligations(f.legacy, f.registration, testHash(f.legacy)))
    const through = Math.max(
      Date.parse(f.registration.calendar.sessions.at(-1)!.closeAt),
      ...bound.reliability.schedule.map((row) => Date.parse(row.deadlineAt)),
    )
    const at = (offset: number) => new Date(through + offset).toISOString()
    const badBuild = {
      ...f.pass.observation.executionBuild!,
      sourceRevision: testHash('unregistered worker').slice(0, 40),
    }
    const cases = [
      {
        name: 'in-period',
        issued: f.pass.observation.executionIssuedAt,
        observed: f.pass.observation.observedAt,
        completed: f.pass.completedAt,
        missing: true,
      },
      { name: 'deadline-overlap', issued: at(-1), observed: at(1), completed: at(2), missing: true },
      { name: 'known-later', issued: at(1), observed: at(2), completed: at(3), missing: false },
      { name: 'unknown-issued', issued: undefined, observed: at(2), completed: at(3), missing: true },
      { name: 'issued-after-observed', issued: at(3), observed: at(2), completed: at(4), missing: true },
      { name: 'observed-after-completed', issued: at(1), observed: at(3), completed: at(2), missing: true },
      { name: 'completed-after-cut', issued: at(1), observed: at(2), completed: at(11), missing: true },
    ]
    for (const row of cases) {
      const { executionIssuedAt: _issued, ...observation } = f.pass.observation
      const pass = Schema.decodeUnknownSync(ControllerPassEvidenceSchema)({
        ...f.pass,
        receiptHash: testHash(row.name),
        completedAt: row.completed,
        observation: {
          ...observation,
          ...(row.issued === undefined ? {} : { executionIssuedAt: row.issued }),
          observedAt: row.observed,
          executionBuild: badBuild,
        },
      })
      const record = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, pass))
      const cut = {
        ...f.cut,
        asOf: at(10),
        durableObservations: [],
        records: [{ kind: record.kind, sourceId: pass.receiptHash, recordHash: record.recordHash }],
      }
      const replayed = await runtime.runPromise(
        Effect.gen(function* () {
          yield* persistSystemSourceRecord(record)
          return yield* replayOperationalSourceRecords(cut, f.registration)
        }),
      )
      expect(replayed.work.controllerWork.size).toBe(0)
      expect(replayed.unboundControllerBuilds).toHaveLength(1)
      const { input, sources } = assessmentFixture(cut, f.registration)
      const result = Result.getOrThrow(verifyStoredOperationalAssessment(input, replayed, sources))
      expect(result.missing.includes(`UNBOUND_CONTROLLER_BUILD:${pass.receiptHash}`)).toBe(row.missing)
    }
  })

  test('compact replay preserves historical work and rejects mismatched evaluation policies', async () => {
    const f = fixture()
    const pass = {
      ...f.pass,
      observation: {
        ...f.pass.observation,
        executionBuild: { ...f.pass.observation.executionBuild!, imageRepository: 'example.test/foreign/worker' },
      },
    }
    expect(pass.observation.executionBuild.imageRepository).not.toBe(
      f.registration.policies[0].capitalAuthorization!.buildLineage.activation.imageRepository,
    )
    const record = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Controller, pass))
    const cut = {
      ...f.cut,
      records: [{ kind: record.kind, sourceId: pass.receiptHash, recordHash: record.recordHash }],
    }
    const [current, retained] = await runtime.runPromise(
      Effect.gen(function* () {
        yield* persistSystemSourceRecord(record)
        return [
          yield* replayOperationalSourceRecords(cut, f.registration),
          yield* replayOperationalSourceRecords(cut, f.registration, 'RETAINED_OPERATIONAL_V1'),
        ] as const
      }),
    )
    expect(retained.work.controllerWork.get(f.pass.receiptHash)?.correct).toBe(true)
    expect(current.work.controllerWork.get(f.pass.receiptHash)?.correct).toBe(false)
    expect(current.unboundControllerBuilds.map((row) => row.receiptHash)).toEqual([f.pass.receiptHash])
    const { input, sources } = assessmentFixture(cut, f.registration)
    const legacyInput = { ...input, schemaVersion: 'bayn.operational-assessment-input.v1' }
    expect(Result.isFailure(verifyStoredOperationalAssessment(input, retained, sources))).toBe(true)
    expect(Result.isFailure(verifyStoredOperationalAssessment(legacyInput, current, sources))).toBe(true)
    expect(Result.isFailure(evaluateOperationalAssessment(legacyInput, retained, sources))).toBe(true)
    const legacy = Result.getOrThrow(verifyStoredOperationalAssessment(legacyInput, retained, sources))
    expect(legacy).not.toHaveProperty('evaluationPolicy')
    expect(legacy.missing.some((row) => row.startsWith('UNBOUND_CONTROLLER_BUILD:'))).toBe(false)
    expect(Result.getOrThrow(verifyStoredOperationalAssessment(input, current, sources)).missing).toContain(
      `UNBOUND_CONTROLLER_BUILD:${f.pass.receiptHash}`,
    )
    expect(Result.getOrThrow(verifyStoredOperationalAssessment(input, current, sources)).evaluationPolicy).toBe(
      'bayn.operational-build-binding.v1',
    )
  })

  test('replays immutable decision context outside the reporting period without adding completions', async () => {
    const document = await runtime.runPromise(persistenceDocumentFixture)
    const session = document.executionSession?.executionSession
    if (session === undefined) throw new Error('Expected a native equity session')
    const f = fixture()
    const openAt = new Date(Date.parse(document.createdAt) + 60_000).toISOString()
    const closeAt = new Date(Date.parse(openAt) + 60_000).toISOString()
    const registration = {
      ...f.registration,
      calendar: {
        ...f.registration.calendar,
        sessions: [{ sessionDate: session.date, openAt, closeAt }],
      },
    }
    const record = Result.getOrThrow(
      makeSystemSourceRecord(SystemSourceRecordKind.Decision, { sessionDate: session.date, document }),
    )
    const cut = {
      ...f.cut,
      asOf: new Date(Date.parse(closeAt) + 120_000).toISOString(),
      registrationHash: testHash(registration),
      durableObservations: [],
      records: [{ kind: record.kind, sourceId: document.contentHash, recordHash: record.recordHash }],
    }
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* persistSystemSourceRecord(record)
        const replayed = yield* replayOperationalSourceRecords(cut, registration)
        const work = Result.getOrThrow(bindOperationalWork(cut, registration, testHash(cut), replayed.work))
        expect(work.reliability.schedule.length).toBeGreaterThan(0)
        expect(work.reliability.completions).toEqual([])
        const sql = yield* PgClient.PgClient
        expect(yield* sql`SELECT record_hash, payload_text FROM system_source_records`).toEqual([
          { record_hash: record.recordHash, payload_text: record.payloadText },
        ])
      }),
    )
  }, 30000)

  test('a compact cut with no controller passes still withholds a null-plan current claim', async () => {
    const f = fixture()
    const configuration = { ...f.registration.obligations.configuration, controllerPlanHash: null }
    const registration = {
      ...f.registration,
      obligations: {
        ...f.registration.obligations,
        configuration,
        ...Result.getOrThrow(qualificationDeadlines(configuration)),
      },
    }
    const cut = {
      ...f.cut,
      registrationHash: testHash(registration),
      runtimeConfigurationHash: registration.obligations.runtimeConfigurationHash,
      records: [],
      durableObservations: [],
    }
    const replayed = await runtime.runPromise(replayOperationalSourceRecords(cut, registration))
    const { input, sources } = assessmentFixture(cut, registration)
    expect(Result.getOrThrow(verifyStoredOperationalAssessment(input, replayed, sources)).missing).toContain(
      'UNBOUND_CONTROLLER_PLAN',
    )
  })

  test.each(['Oco', 'StopLimit'] as const)(
    'replays the full owned %s decision and its durable admission',
    async (kind) => {
      const document = await Effect.runPromise(persistenceDocumentFixture)
      const f = replacementProtectionFixture(document, kind)
      const base = operationalRegistrationFixture()
      const session = document.executionSession?.executionSession
      if (session === undefined) throw new Error('Expected a native equity session')
      const registration = {
        ...base,
        calendar: {
          ...base.calendar,
          sessions: [{ sessionDate: session.date, openAt: session.openAt, closeAt: session.closeAt }],
        },
        policies: [{ ...base.policies[0], authorityGenerationHash: document.bindings.authorityGenerationHash }],
      } satisfies typeof base
      const entryOutcome = f.cut.mutations[0]!
      const { routing: _routing, brokerOrderId: _order, ...entryEvent } = entryOutcome.event
      const entryStart = {
        ...entryOutcome,
        event: Schema.decodeUnknownSync(MutationEventSchema)({
          ...entryEvent,
          eventId: testHash('streamed native entry admission'),
          sequence: 1,
          eventType: MutationEventType.SubmitStarted,
          occurredAt: f.at(1),
        }),
      }
      const receipt = { eventId: entryStart.event.eventId, decisionId: document.contentHash, observedAt: f.at(1) }
      const legacy = {
        ...f.cut,
        mutations: [entryStart, ...f.cut.mutations],
        decisionAdmissions: [{ ...receipt, sourceHash: testHash(receipt) }, ...f.cut.decisionAdmissions],
      }
      const record = Result.getOrThrow(makeSystemSourceRecord(SystemSourceRecordKind.Decision, f.cut.decisions[0]))
      const cut = Schema.decodeUnknownSync(OperationalSourceCutSchema)({
        ...legacy,
        schemaVersion: 'bayn.operational-source-cut.v1',
        records: [{ kind: record.kind, sourceId: document.contentHash, recordHash: record.recordHash }],
      })
      let mutationTraversals = 0
      const mutations = new Proxy(cut.mutations, {
        get(target, key, receiver) {
          if (key === Symbol.iterator)
            return function* () {
              mutationTraversals++
              yield* target
            }
          return Reflect.get(target, key, receiver)
        },
      })
      const replayed = await runtime.runPromise(
        Effect.gen(function* () {
          yield* persistSystemSourceRecord(record)
          return yield* replayOperationalSourceRecords({ ...cut, mutations }, registration)
        }),
      )
      expect(mutationTraversals).toBe(1)
      const expected = Result.getOrThrow(
        decisionAdmissionWitnesses(
          legacy,
          document.bindings.authorityGenerationHash,
          indexDecisionAdmissionMutations(legacy.mutations),
        ),
      )
      expect(replayed.admissions).toEqual(expected)
      expect(replayed.admissions.witnesses.some((w) => w.sourceHash === f.evidence.intentId)).toBe(true)
      const hash = testHash('same logical evidence for protected entry')
      expect(Result.getOrThrow(bindOperationalWork(cut, registration, hash, replayed.work))).toEqual(
        Result.getOrThrow(bindOperationalObligations(legacy, registration, hash)),
      )
      const missing = { ...cut, records: [] }
      expect(Exit.isFailure(await runtime.runPromiseExit(replayOperationalSourceRecords(missing, registration)))).toBe(
        true,
      )
    },
    // Full native document construction and canonical replay must finish before the next schema reset.
    30000,
  )

  test.each(['success', 'failure', 'interruption'] as const)('removes private spool files after %s', async (mode) => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        let directory: string | undefined
        const observedFs = {
          ...fs,
          makeTempDirectoryScoped: (...args: Parameters<typeof fs.makeTempDirectoryScoped>) =>
            fs.makeTempDirectoryScoped(...args).pipe(
              Effect.tap((path) =>
                Effect.sync(() => {
                  directory = path
                }),
              ),
            ),
        }
        const written = yield* Deferred.make<void>()
        const operation = Effect.scoped(
          Effect.gen(function* () {
            const archive = yield* makeOperationalSourceSpool
            yield* archive.spool(SystemSourceRecordKind.Controller, testHash('spooled source'), {
              retained: 'full raw bytes',
            })
            expect(directory).toBeDefined()
            const files = yield* fs.readDirectory(directory!)
            expect(files).toHaveLength(1)
            const stat = yield* fs.stat(`${directory}/${files[0]}`)
            expect(stat.mode & 0o777).toBe(0o600)
            expect((yield* fs.stat(directory!)).mode & 0o777).toBe(0o700)
            if (mode === 'success') {
              yield* archive.persist
              expect(yield* fs.readDirectory(directory!)).toEqual([])
              return
            }
            yield* Deferred.succeed(written, undefined)
            return yield* mode === 'failure' ? Effect.fail('capture failed') : Effect.never
          }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, observedFs))
        if (mode === 'interruption') {
          const running = yield* Effect.forkChild(operation)
          yield* Deferred.await(written)
          yield* Fiber.interrupt(running)
        } else expect(Exit.isSuccess(yield* Effect.exit(operation))).toBe(mode === 'success')
        expect(yield* fs.exists(directory!)).toBe(false)
        const rows = yield* (yield* PgClient.PgClient)`SELECT count(*)::integer AS count FROM system_source_records`
        expect(rows).toEqual([{ count: mode === 'success' ? 1 : 0 }])
      }).pipe(Effect.scoped),
    )
  })
})
