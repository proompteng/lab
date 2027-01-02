import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Option, Redacted, Result } from 'effect'
import type { Statement } from 'effect/sql/Statement'

import { makeCycleDraft } from '../construction'
import { CycleState, CycleTerminalReason } from '../model'
import {
  CycleStore,
  attachCycleDecisionStoreEvidence,
  cycleDecisionStoreEvidence,
  type CycleStoreShape,
  type ReadDecisionDocumentOptions,
} from './model'
import { makeCycleQueries } from './queries'
import { makeCycleReadPrograms } from './read-program'
import { makeCycleLifecyclePrograms } from './lifecycle-program'
import { makeCycleMutationPrimitives } from './mutations'
import { withWriterFenceCycleStore } from './postgres'
import { validateBlockedDecision, validateCompletionDocument, decideBlock, decideCompletion } from './decisions'
import { PostgresClientLive } from '../../db/postgres-client'
import { postgresMigrations } from '../../db/postgres-migrations'
import { sha256 } from '../../hash'
import { compileJevEntry } from '../../jev/runtime'
import { decideJevEntry } from '../../jev/decision'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_TRIPLE_RISK_FLAGS,
} from '../../jev/xenon-risk.test-support'
import {
  readBoundMutationDocument,
  readFreshBoundMutationDocument,
  withPassCycleDecisionDocumentRead,
} from '../../observe-composition/execution-cycle/contracts'
import type { ExecutionDecisionDocument } from '../../shadow-decision-contract'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../../testing/runtime-fixtures'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'

const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    PostgresClientLive({
      ...fixtureConfig,
      operationTimeoutMs: 10_000,
      postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  )

const buildV60Fixture = async (options?: {
  readonly minute?: number
  readonly heldPositions?: NonNullable<Parameters<typeof makeScaleFixture>[0]>['heldPositions']
  readonly xenonFilledSymbols?: NonNullable<Parameters<typeof makeScaleFixture>[0]>['xenonFilledSymbols']
}) => {
  const fixture = makeScaleFixture({
    minute: options?.minute ?? 120,
    shortAllowed: true,
    trending: true,
    ...(options?.heldPositions === undefined ? {} : { heldPositions: options.heldPositions }),
    ...(options?.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
  })
  const batchResult = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
  const target = Result.getOrThrow(decideJevEntry(batchResult.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
  const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
  const compiled = Result.getOrThrow(
    compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
  )
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  return { fixture, doc }
}

const seedBoundCycle = (
  sql: PgClient.PgClient,
  draft: ReturnType<typeof makeScaleFixture>['draft'],
  doc: ExecutionDecisionDocument,
) =>
  Effect.gen(function* () {
    const docJson = JSON.stringify(doc)
    const cycleId = doc.bindings.cycleId
    const accountId = doc.bindings.accountId
    const createdAt = doc.createdAt
    yield* sql`ALTER TABLE autonomous_cycle_shadow_decisions DISABLE TRIGGER ALL`
    yield* sql`ALTER TABLE autonomous_cycles DISABLE TRIGGER ALL`
    yield* sql`ALTER TABLE execution_shadow_decision_metadata DISABLE TRIGGER ALL`
    yield* sql`
      INSERT INTO autonomous_cycles (
        cycle_id, schema_version, identity_schema_version, strategy_name,
        qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
        execution_policy_schema_version, execution_policy_hash,
        strategy_execution_model_hash, submission_window_ms,
        warmup_after_open_ms, submission_cutoff_before_close_ms,
        window_schema_version, execution_calendar_schema_version,
        execution_calendar_source, execution_calendar_hash, execution_session_date,
        submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
        state, snapshot_id, decision_hash, state_version, created_at, updated_at
      ) VALUES (
        ${cycleId}, ${draft.schemaVersion}, ${draft.identity.schemaVersion}, ${draft.identity.strategyName},
        ${draft.identity.qualificationRunId}, ${draft.identity.strategyProtocolHash}, ${accountId},
        ${draft.identity.entryAttemptOrdinal},
        ${draft.identity.executionPolicy.schemaVersion}, ${draft.identity.executionPolicy.executionPolicyHash},
        ${draft.identity.executionPolicy.strategyExecutionModelHash},
        ${Date.parse(draft.window.submissionCutoffAt) - Date.parse(draft.window.submissionOpenAt)},
        ${draft.identity.executionPolicy.warmupAfterOpenMs},
        ${draft.identity.executionPolicy.submissionCutoffBeforeCloseMs},
        ${draft.window.schemaVersion}, ${draft.window.executionCalendarSchemaVersion},
        ${draft.window.executionCalendarSource}, ${draft.window.executionCalendarHash},
        ${draft.window.executionSessionDate},
        ${draft.window.submissionOpenAt}, ${draft.window.executionOpenAt},
        ${draft.window.executionCloseAt}, ${draft.window.submissionCutoffAt},
        'ACTIVE', ${doc.bindings.snapshotId}, ${doc.contentHash}, 3, ${createdAt}, ${createdAt}
      )
    `
    yield* sql`
      INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
      VALUES (${cycleId}, ${doc.schemaVersion}, ${docJson}::jsonb, ${createdAt})
    `
    yield* sql`SELECT insert_execution_shadow_decision_metadata(${cycleId}, ${doc.contentHash}, ${doc.schemaVersion}, ${createdAt}::timestamptz, ${docJson}::jsonb)`
    yield* sql`ALTER TABLE autonomous_cycle_shadow_decisions ENABLE TRIGGER ALL`
    yield* sql`ALTER TABLE autonomous_cycles ENABLE TRIGGER ALL`
    yield* sql`ALTER TABLE execution_shadow_decision_metadata ENABLE TRIGGER ALL`
  })

const captureSql = (base: PgClient.PgClient) => {
  const statements: string[] = []
  const rowsSeen: ReadonlyArray<Record<string, unknown>>[] = []
  const sql = new Proxy(base, {
    apply(target, receiver, args) {
      const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
      const [query] = statement.compile()
      const trimmed = query.trimStart().toUpperCase()
      const isTopLevelQuery =
        trimmed.startsWith('SELECT') ||
        trimmed.startsWith('WITH') ||
        trimmed.startsWith('INSERT') ||
        trimmed.startsWith('UPDATE') ||
        trimmed.startsWith('DELETE') ||
        trimmed.startsWith('ALTER')
      if (!isTopLevelQuery) return statement
      statements.push(query)
      return statement.pipe(
        Effect.tap((rows) =>
          Effect.sync(() => {
            rowsSeen.push(rows)
          }),
        ),
      )
    },
  })
  return { sql, statements, rowsSeen }
}

describe('decision-read pass cache evidence isolation', () => {
  test('never serves evidence-less cached doc to default callers and always bypasses cache when includeStoreEvidence=true', async () => {
    const { doc, fixture } = await buildV60Fixture({ minute: 120 })
    const cycle = {
      ...Result.getOrThrow(makeCycleDraft(fixture.draft.identity, fixture.draft.window)),
      state: CycleState.Active as const,
      bindings: { snapshotId: doc.bindings.snapshotId, decisionHash: doc.contentHash },
      stateVersion: 3,
      createdAt: doc.createdAt,
      updatedAt: doc.createdAt,
    }
    const calls: (ReadDecisionDocumentOptions | undefined)[] = []
    const store: CycleStoreShape = {
      acquire: () => Effect.die('unused'),
      read: () => Effect.die('unused'),
      readAuthoritySlot: () => Effect.die('unused'),
      readDecisionDocument: (_cycleId, options) =>
        Effect.sync(() => {
          calls.push(options)
          return Option.some(doc)
        }),
      readOldestUnfinished: () => Effect.die('unused'),
      activate: () => Effect.die('unused'),
      bindDecision: () => Effect.die('unused'),
      finish: () => Effect.die('unused'),
      block: () => Effect.die('unused'),
    }

    await Effect.runPromise(
      withPassCycleDecisionDocumentRead(
        Effect.gen(function* () {
          const s = yield* CycleStore
          // Document-only read populates document-only cache.
          yield* readBoundMutationDocument(cycle)
          yield* readBoundMutationDocument(cycle)
          expect(calls).toEqual([{ includeStoreEvidence: false }])

          // Default read MUST NOT reuse document-only cache entry.
          yield* s.readDecisionDocument(cycle.identity.cycleId)
          expect(calls).toEqual([{ includeStoreEvidence: false }, undefined])

          // Repeated default read reuses evidence cache entry.
          yield* s.readDecisionDocument(cycle.identity.cycleId)
          expect(calls).toEqual([{ includeStoreEvidence: false }, undefined])

          // Fresh read always bypasses both caches with includeStoreEvidence: 'completion-only'.
          yield* readFreshBoundMutationDocument(cycle)
          expect(calls).toEqual([
            { includeStoreEvidence: false },
            undefined,
            { includeStoreEvidence: 'completion-only' },
          ])

          // Direct completion-only read also bypasses both caches and does not poison full-evidence cache.
          yield* s.readDecisionDocument(cycle.identity.cycleId, { includeStoreEvidence: 'completion-only' })
          expect(calls).toEqual([
            { includeStoreEvidence: false },
            undefined,
            { includeStoreEvidence: 'completion-only' },
            { includeStoreEvidence: 'completion-only' },
          ])

          // Direct includeStoreEvidence: true still bypasses both caches.
          yield* s.readDecisionDocument(cycle.identity.cycleId, { includeStoreEvidence: true })
          expect(calls).toEqual([
            { includeStoreEvidence: false },
            undefined,
            { includeStoreEvidence: 'completion-only' },
            { includeStoreEvidence: 'completion-only' },
            { includeStoreEvidence: true },
          ])

          // Default read still reuses its retained full-evidence cache entry.
          yield* s.readDecisionDocument(cycle.identity.cycleId)
          expect(calls).toEqual([
            { includeStoreEvidence: false },
            undefined,
            { includeStoreEvidence: 'completion-only' },
            { includeStoreEvidence: 'completion-only' },
            { includeStoreEvidence: true },
          ])
        }),
      ).pipe(Effect.provideService(CycleStore, store)),
    )
  })
})

describePostgres('PostgreSQL decision-read latency and integrity guarantees', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  let v60: Awaited<ReturnType<typeof buildV60Fixture>>

  beforeAll(async () => {
    v60 = await buildV60Fixture({ minute: 120 })
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const init = makeRuntime(url)
      try {
        await init.runPromise(postgresMigrations)
      } finally {
        await init.dispose()
      }
    })
  }, 60_000)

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

  afterAll(async () => {
    await template?.dispose()
  })

  test('skips completion/supersession SQL on document-only reads, avoids JSON.stringify sizing, fails closed when evidence omitted, and preserves live evidence on fresh/default reads', async () => {
    const { doc, fixture } = v60
    const cycleId = doc.bindings.cycleId
    const cycle = {
      ...Result.getOrThrow(makeCycleDraft(fixture.draft.identity, fixture.draft.window)),
      state: CycleState.Active as const,
      bindings: { snapshotId: doc.bindings.snapshotId, decisionHash: doc.contentHash },
      stateVersion: 3,
      createdAt: doc.createdAt,
      updatedAt: doc.createdAt,
    }

    await runtime.runPromise(
      Effect.gen(function* () {
        const baseSql = yield* PgClient.PgClient
        yield* seedBoundCycle(baseSql, fixture.draft, doc)
        const observed = captureSql(baseSql)
        const queries = makeCycleQueries(observed.sql)
        const reads = makeCycleReadPrograms(queries)

        // 1. Cold document-only read uses SQL document_bytes without JS JSON.stringify and skips evidence SQL.
        const origStringify = JSON.stringify
        let docStringifyCalls = 0
        JSON.stringify = ((value: unknown, replacer?: unknown, space?: unknown) => {
          if (
            typeof value === 'object' &&
            value !== null &&
            'contentHash' in value &&
            (value as { contentHash?: unknown }).contentHash === doc.contentHash
          ) {
            docStringifyCalls += 1
          }
          return origStringify(value, replacer as never, space as never)
        }) as typeof JSON.stringify
        let coldDoc
        try {
          coldDoc = Option.getOrThrow(yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: false }))
        } finally {
          JSON.stringify = origStringify
        }
        expect(coldDoc.contentHash).toBe(doc.contentHash)
        expect(docStringifyCalls).toBe(0)
        expect(cycleDecisionStoreEvidence(coldDoc)).toBeUndefined()
        const coldSql = observed.statements.at(-1)!
        expect(coldSql).not.toContain('paper_cycle_completion_evidence_matches')
        expect(coldSql).not.toContain('paper_cycle_generation_is_superseded')
        expect(coldSql).toContain('octet_length')
        const [expectedPgBytes] = yield* baseSql<{ bytes: number }>`
          SELECT octet_length(convert_to(document::text, 'UTF8'))::integer AS bytes
          FROM autonomous_cycle_shadow_decisions
          WHERE cycle_id = ${cycleId}
        `
        expect(observed.rowsSeen.at(-1)?.[0]?.['document_bytes']).toBe(expectedPgBytes?.bytes)

        // 2. Warm document-only read hits tuple guard, skips evidence SQL, returns detached frozen doc with no evidence slot.
        const warmDoc = Option.getOrThrow(yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: false }))
        expect(warmDoc.contentHash).toBe(doc.contentHash)
        expect(warmDoc).not.toBe(coldDoc)
        expect(Object.isFrozen(warmDoc)).toBe(true)
        expect(Object.isFrozen(warmDoc.bindings)).toBe(true)
        expect(cycleDecisionStoreEvidence(warmDoc)).toBeUndefined()
        const warmSql = observed.statements.at(-1)!
        expect(warmSql).not.toContain('paper_cycle_completion_evidence_matches')
        expect(warmSql).not.toContain('paper_cycle_generation_is_superseded')
        expect(observed.rowsSeen.at(-1)?.[0]?.['document']).toBeNull()
        expect(observed.rowsSeen.at(-1)?.[0]?.['matches_retained_document']).toBe(true)

        // 3. Fail-closed safety: omitting evidence must never satisfy completion or supersession validation.
        const completeDecision = Result.getOrThrow(decideCompletion(cycle, CycleState.Completed, doc.createdAt))
        if (completeDecision._tag !== 'VerifyDecision') throw new Error('expected VerifyDecision')
        expect(Result.isFailure(validateCompletionDocument(completeDecision, [warmDoc]))).toBe(true)

        const blockDecision = Result.getOrThrow(
          decideBlock(cycle, CycleTerminalReason.ProvenanceMismatch, doc.createdAt),
        )
        if (blockDecision._tag !== 'VerifyDecision') throw new Error('expected VerifyDecision')
        expect(Result.isFailure(validateBlockedDecision(blockDecision, [warmDoc]))).toBe(true)

        // 4. Default / explicit includeStoreEvidence: true evaluates live evidence functions and attaches slot.
        const freshDoc = Option.getOrThrow(yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: true }))
        expect(cycleDecisionStoreEvidence(freshDoc)).toEqual({
          executionCompletionEvidenceMatches: false,
          executionGenerationIsSuperseded: false,
        })
        const freshSql = observed.statements.at(-1)!
        expect(freshSql).toContain('paper_cycle_completion_evidence_matches')
        expect(freshSql).toContain('paper_cycle_generation_is_superseded')

        // 5. Default readDecisionDocument(cycleId) preserves full live evidence semantics.
        const defaultDoc = Option.getOrThrow(yield* reads.readDecisionDocument(cycleId))
        expect(cycleDecisionStoreEvidence(defaultDoc)).toEqual({
          executionCompletionEvidenceMatches: false,
          executionGenerationIsSuperseded: false,
        })
        expect(observed.statements.at(-1)!).toContain('paper_cycle_completion_evidence_matches')
      }),
    )
  }, 30_000)

  test('completion-only reads omit supersession SQL, verify completion evidence, and fail closed in validateBlockedDecision', async () => {
    const { doc, fixture } = v60
    const cycleId = doc.bindings.cycleId
    const cycle = {
      ...Result.getOrThrow(makeCycleDraft(fixture.draft.identity, fixture.draft.window)),
      state: CycleState.Active as const,
      bindings: { snapshotId: doc.bindings.snapshotId, decisionHash: doc.contentHash },
      stateVersion: 3,
      createdAt: doc.createdAt,
      updatedAt: doc.createdAt,
    }

    await runtime.runPromise(
      Effect.gen(function* () {
        const baseSql = yield* PgClient.PgClient
        yield* seedBoundCycle(baseSql, fixture.draft, doc)
        const observed = captureSql(baseSql)
        const queries = makeCycleQueries(observed.sql)
        const reads = makeCycleReadPrograms(queries)

        // 1. Cold completion-only read evaluates completion evidence ONLY, never supersession.
        const coldCompletion = Option.getOrThrow(
          yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: 'completion-only' }),
        )
        const coldEvidence = cycleDecisionStoreEvidence(coldCompletion)
        expect(coldEvidence).toEqual({ executionCompletionEvidenceMatches: false })
        expect(coldEvidence !== undefined && 'executionGenerationIsSuperseded' in coldEvidence).toBe(false)
        const coldSql = observed.statements.at(-1)!
        expect(coldSql).toContain('paper_cycle_completion_evidence_matches')
        expect(coldSql).not.toContain('paper_cycle_generation_is_superseded')

        // 2. Warm completion-only read hits tuple guard while still refreshing completion evidence only.
        const warmCompletion = Option.getOrThrow(
          yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: 'completion-only' }),
        )
        expect(cycleDecisionStoreEvidence(warmCompletion)).toEqual({ executionCompletionEvidenceMatches: false })
        expect(observed.rowsSeen.at(-1)?.[0]?.['document']).toBeNull()
        expect(observed.rowsSeen.at(-1)?.[0]?.['matches_retained_document']).toBe(true)
        expect(observed.rowsSeen.at(-1)?.[0]?.['execution_generation_is_superseded']).toBeNull()
        const warmSql = observed.statements.at(-1)!
        expect(warmSql).toContain('paper_cycle_completion_evidence_matches')
        expect(warmSql).not.toContain('paper_cycle_generation_is_superseded')

        // 3. Fail-closed safety in validateBlockedDecision & completion verification in validateCompletionDocument.
        const completeDecision = Result.getOrThrow(decideCompletion(cycle, CycleState.Completed, doc.createdAt))
        if (completeDecision._tag !== 'VerifyDecision') throw new Error('expected VerifyDecision')
        expect(Result.isFailure(validateCompletionDocument(completeDecision, [warmCompletion]))).toBe(true)
        const completionMatchedDoc = attachCycleDecisionStoreEvidence(warmCompletion, {
          executionCompletionEvidenceMatches: true,
        })
        expect(Result.isSuccess(validateCompletionDocument(completeDecision, [completionMatchedDoc]))).toBe(true)

        const blockDecision = Result.getOrThrow(
          decideBlock(cycle, CycleTerminalReason.ProvenanceMismatch, doc.createdAt),
        )
        if (blockDecision._tag !== 'VerifyDecision') throw new Error('expected VerifyDecision')
        expect(Result.isFailure(validateBlockedDecision(blockDecision, [warmCompletion]))).toBe(true)
        expect(Result.isFailure(validateBlockedDecision(blockDecision, [completionMatchedDoc]))).toBe(true)

        // 4. readFreshBoundMutationDocument inside withPassCycleDecisionDocumentRead bypasses pass cache with completion-only.
        observed.statements.length = 0
        const store: CycleStoreShape = {
          acquire: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
          readAuthoritySlot: () => Effect.die('unused'),
          readDecisionDocument: reads.readDecisionDocument,
          readOldestUnfinished: () => Effect.die('unused'),
          activate: () => Effect.die('unused'),
          bindDecision: () => Effect.die('unused'),
          finish: () => Effect.die('unused'),
          block: () => Effect.die('unused'),
        }
        yield* withPassCycleDecisionDocumentRead(
          Effect.gen(function* () {
            const boundDoc = yield* readBoundMutationDocument(cycle)
            expect(cycleDecisionStoreEvidence(boundDoc)).toBeUndefined()
            const freshDoc = yield* readFreshBoundMutationDocument(cycle)
            expect(cycleDecisionStoreEvidence(freshDoc)).toEqual({ executionCompletionEvidenceMatches: false })
          }),
        ).pipe(Effect.provideService(CycleStore, store))
        expect(observed.statements).toHaveLength(2)
        expect(observed.statements[0]!).not.toContain('paper_cycle_completion_evidence_matches')
        expect(observed.statements[0]!).not.toContain('paper_cycle_generation_is_superseded')
        expect(observed.statements[1]!).toContain('paper_cycle_completion_evidence_matches')
        expect(observed.statements[1]!).not.toContain('paper_cycle_generation_is_superseded')
      }),
    )
  }, 30_000)

  test('finish() evaluates completion evidence once and block() evaluates supersession only for ProvenanceMismatch', async () => {
    const { doc, fixture } = v60
    const cycleId = doc.bindings.cycleId
    await runtime.runPromise(
      Effect.gen(function* () {
        const baseSql = yield* PgClient.PgClient
        yield* seedBoundCycle(baseSql, fixture.draft, doc)
        const observed = captureSql(baseSql)
        const queries = makeCycleQueries(observed.sql)
        const mutations = makeCycleMutationPrimitives(observed.sql, queries)
        const lifecycle = makeCycleLifecyclePrograms(observed.sql, queries, mutations)

        // finish() fails closed when completion evidence is unmet, calling paper_cycle_completion_evidence_matches ONCE
        // and verifying via execution_shadow_decision_metadata without expanding cycle_decision_document().
        const finishRes = yield* lifecycle.finish(cycleId, CycleState.Completed, doc.createdAt).pipe(Effect.result)
        expect(Result.isFailure(finishRes)).toBe(true)
        const finishCompCalls = observed.statements.filter((q) => q.includes('paper_cycle_completion_evidence_matches'))
        expect(finishCompCalls).toHaveLength(1)
        const finishSupCalls = observed.statements.filter((q) => q.includes('paper_cycle_generation_is_superseded'))
        expect(finishSupCalls).toHaveLength(0)
        expect(observed.statements.filter((q) => q.includes('cycle_decision_document'))).toHaveLength(0)
        expect(observed.statements.filter((q) => q.includes('execution_shadow_decision_metadata'))).toHaveLength(1)

        // block(ProvenanceMismatch) never calls completion evidence and calls supersession once, rejecting non-superseded block.
        observed.statements.length = 0
        const blockSupRes = yield* lifecycle
          .block(cycleId, CycleTerminalReason.ProvenanceMismatch, doc.createdAt)
          .pipe(Effect.result)
        expect(Result.isFailure(blockSupRes)).toBe(true)
        expect(observed.statements.filter((q) => q.includes('paper_cycle_completion_evidence_matches'))).toHaveLength(0)
        expect(observed.statements.filter((q) => q.includes('paper_cycle_generation_is_superseded'))).toHaveLength(1)

        // block(MissedSubmission) calls neither evidence function.
        observed.statements.length = 0
        const afterCutoff = new Date(Date.parse(fixture.draft.window.submissionCutoffAt) + 1_000).toISOString()
        const blockExpRes = yield* lifecycle
          .block(cycleId, CycleTerminalReason.MissedSubmission, afterCutoff)
          .pipe(Effect.result)
        expect(Result.isSuccess(blockExpRes)).toBe(true)
        expect(observed.statements.filter((q) => q.includes('paper_cycle_completion_evidence_matches'))).toHaveLength(0)
        expect(observed.statements.filter((q) => q.includes('paper_cycle_generation_is_superseded'))).toHaveLength(0)
      }),
    )
  }, 30_000)

  test('rejects corrupted rows (same hash), deleted rows, and Proxy poisoning on both cold and warm document-only reads', async () => {
    const { doc, fixture } = v60
    const cycleId = doc.bindings.cycleId
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedBoundCycle(sql, fixture.draft, doc)
        const queries = makeCycleQueries(sql)
        const reads = makeCycleReadPrograms(queries)

        // Warm the retained entry with a valid document-only read.
        const warm = Option.getOrThrow(yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: false }))
        expect(warm.contentHash).toBe(doc.contentHash)

        // Corrupt row in shadow temp table with identical decision_hash: warm read must detect tuple change & reject!
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text PRIMARY KEY, decision_hash text, document jsonb NOT NULL
            ) ON COMMIT DROP`
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions
              SELECT cycle_id, decision_hash, document FROM public.autonomous_cycle_shadow_decisions
              WHERE cycle_id = ${cycleId}`
            yield* sql`UPDATE autonomous_cycle_shadow_decisions
              SET document = jsonb_set(document, '{bindings,accountId}', '"corrupt-same-hash"'::jsonb)
              WHERE cycle_id = ${cycleId}`

            const warmCorrupt = yield* reads
              .readDecisionDocument(cycleId, { includeStoreEvidence: false })
              .pipe(Effect.result)
            expect(Result.isFailure(warmCorrupt)).toBe(true)

            const coldQueries = makeCycleQueries(sql)
            const coldReads = makeCycleReadPrograms(coldQueries)
            const coldCorrupt = yield* coldReads
              .readDecisionDocument(cycleId, { includeStoreEvidence: false })
              .pipe(Effect.result)
            expect(Result.isFailure(coldCorrupt)).toBe(true)

            // Deleted row must return None (never resurrect from retained LRU).
            yield* sql`DELETE FROM autonomous_cycle_shadow_decisions WHERE cycle_id = ${cycleId}`
            const missing = yield* reads.readDecisionDocument(cycleId, { includeStoreEvidence: false })
            expect(Option.isNone(missing)).toBe(true)
          }),
        )

        // Unrelated cycle id returns None.
        expect(
          Option.isNone(yield* reads.readDecisionDocument(sha256('missing'), { includeStoreEvidence: false })),
        ).toBe(true)

        // Proxy toJSON poisoning must be rejected by strict canonical validation.
        const proxyDoc = structuredClone(doc)
        const poisonedBindings = new Proxy(proxyDoc.bindings, {
          get(target, key, receiver) {
            if (key === 'toJSON') return () => ({ ...target, accountId: 'proxy-poison' })
            return Reflect.get(target, key, receiver)
          },
        })
        Object.defineProperty(proxyDoc, 'bindings', { value: poisonedBindings })
        const proxyQueries = makeCycleQueries(
          new Proxy(sql, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query] = statement.compile()
              if (query.includes('WITH decision_read')) {
                return Effect.succeed([
                  {
                    document: proxyDoc,
                    matches_retained_document: false,
                    document_digest: sha256('proxy-doc'),
                    document_bytes: 1024,
                    decision_hash: doc.contentHash,
                    tuple_version: '1:1:(0,1):1:0',
                    execution_completion_evidence_matches: null,
                    execution_generation_is_superseded: null,
                  },
                ])
              }
              return statement
            },
          }),
        )
        const proxyDecoded = yield* makeCycleReadPrograms(proxyQueries)
          .readDecisionDocument(cycleId, { includeStoreEvidence: false })
          .pipe(Effect.result)
        // Strict decode strips the Proxy via schema reconstruction, so the returned document must
        // carry the exact canonical bindings (never 'proxy-poison') and be non-Proxy frozen data.
        expect(Result.isSuccess(proxyDecoded)).toBe(true)
        if (Result.isSuccess(proxyDecoded)) {
          const decoded = Option.getOrThrow(proxyDecoded.success)
          expect(decoded.bindings.accountId).toBe(doc.bindings.accountId)
          expect(JSON.parse(JSON.stringify(decoded)).bindings.accountId).toBe(doc.bindings.accountId)
          expect(decoded.contentHash).toBe(doc.contentHash)
        }
      }),
    )
  }, 30_000)

  test('keeps 3 concurrent active V60 cycles warm inside one pass without calling evidence SQL', async () => {
    const { doc, fixture } = v60
    const cycleIds = [doc.bindings.cycleId, sha256('concurrent-cycle-2'), sha256('concurrent-cycle-3')]
    await runtime.runPromise(
      Effect.gen(function* () {
        const baseSql = yield* PgClient.PgClient
        yield* baseSql`ALTER TABLE autonomous_cycle_shadow_decisions DROP CONSTRAINT autonomous_cycle_decisions_document_check`
        yield* baseSql`ALTER TABLE autonomous_cycle_shadow_decisions DISABLE TRIGGER ALL`
        yield* baseSql`ALTER TABLE autonomous_cycles DISABLE TRIGGER ALL`
        yield* baseSql`ALTER TABLE execution_shadow_decision_metadata DISABLE TRIGGER ALL`
        const docJson = JSON.stringify(doc)
        for (let i = 0; i < cycleIds.length; i++) {
          const cid = cycleIds[i]!
          yield* baseSql`
            INSERT INTO autonomous_cycles (
              cycle_id, schema_version, identity_schema_version, strategy_name,
              qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
              execution_policy_schema_version, execution_policy_hash,
              strategy_execution_model_hash, submission_window_ms,
              warmup_after_open_ms, submission_cutoff_before_close_ms,
              window_schema_version, execution_calendar_schema_version,
              execution_calendar_source, execution_calendar_hash, execution_session_date,
              submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
              state, snapshot_id, decision_hash, state_version, created_at, updated_at
            ) VALUES (
              ${cid}, ${fixture.draft.schemaVersion}, ${fixture.draft.identity.schemaVersion},
              ${fixture.draft.identity.strategyName}, ${fixture.draft.identity.qualificationRunId},
              ${fixture.draft.identity.strategyProtocolHash}, ${doc.bindings.accountId},
              ${i + 1},
              ${fixture.draft.identity.executionPolicy.schemaVersion},
              ${fixture.draft.identity.executionPolicy.executionPolicyHash},
              ${fixture.draft.identity.executionPolicy.strategyExecutionModelHash},
              ${Date.parse(fixture.draft.window.submissionCutoffAt) - Date.parse(fixture.draft.window.submissionOpenAt)},
              ${fixture.draft.identity.executionPolicy.warmupAfterOpenMs},
              ${fixture.draft.identity.executionPolicy.submissionCutoffBeforeCloseMs},
              ${fixture.draft.window.schemaVersion},
              ${fixture.draft.window.executionCalendarSchemaVersion},
              ${fixture.draft.window.executionCalendarSource},
              ${fixture.draft.window.executionCalendarHash},
              ${fixture.draft.window.executionSessionDate},
              ${fixture.draft.window.submissionOpenAt}, ${fixture.draft.window.executionOpenAt},
              ${fixture.draft.window.executionCloseAt}, ${fixture.draft.window.submissionCutoffAt},
              'ACTIVE', ${doc.bindings.snapshotId}, ${doc.contentHash}, 3, ${doc.createdAt}, ${doc.createdAt}
            )
          `
          yield* baseSql`
            INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
            VALUES (${cid}, ${doc.schemaVersion}, ${docJson}::jsonb, ${doc.createdAt})
          `
        }
        yield* baseSql`ALTER TABLE autonomous_cycle_shadow_decisions ENABLE TRIGGER ALL`
        yield* baseSql`ALTER TABLE autonomous_cycles ENABLE TRIGGER ALL`
        yield* baseSql`ALTER TABLE execution_shadow_decision_metadata ENABLE TRIGGER ALL`

        const observed = captureSql(baseSql)
        const queries = makeCycleQueries(observed.sql)
        const reads = makeCycleReadPrograms(queries)
        // Cold pass seeds all 3 cycles in the LRU.
        for (const cid of cycleIds) {
          const loaded = Option.getOrThrow(yield* reads.readDecisionDocument(cid, { includeStoreEvidence: false }))
          expect(loaded.contentHash).toBe(doc.contentHash)
        }
        observed.statements.length = 0
        observed.rowsSeen.length = 0
        // Warm pass reads all 3 cycles: every read must hit tuple guard and skip evidence SQL.
        const store: CycleStoreShape = {
          acquire: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
          readAuthoritySlot: () => Effect.die('unused'),
          readDecisionDocument: reads.readDecisionDocument,
          readOldestUnfinished: () => Effect.die('unused'),
          activate: () => Effect.die('unused'),
          bindDecision: () => Effect.die('unused'),
          finish: () => Effect.die('unused'),
          block: () => Effect.die('unused'),
        }
        yield* withPassCycleDecisionDocumentRead(
          Effect.gen(function* () {
            for (const cid of cycleIds) {
              const fakeCycle = {
                ...Result.getOrThrow(makeCycleDraft(fixture.draft.identity, fixture.draft.window)),
                identity: { ...fixture.draft.identity, cycleId: cid },
                state: CycleState.Active as const,
                bindings: { snapshotId: doc.bindings.snapshotId, decisionHash: doc.contentHash },
                stateVersion: 3,
                createdAt: doc.createdAt,
                updatedAt: doc.createdAt,
              }
              const loaded = yield* readBoundMutationDocument(fakeCycle)
              expect(loaded.contentHash).toBe(doc.contentHash)
              expect(cycleDecisionStoreEvidence(loaded)).toBeUndefined()
            }
          }),
        ).pipe(Effect.provideService(CycleStore, store))
        expect(observed.statements).toHaveLength(3)
        for (let i = 0; i < 3; i++) {
          expect(observed.statements[i]!).not.toContain('paper_cycle_completion_evidence_matches')
          expect(observed.statements[i]!).not.toContain('paper_cycle_generation_is_superseded')
          expect(observed.rowsSeen[i]?.[0]?.['document']).toBeNull()
          expect(observed.rowsSeen[i]?.[0]?.['matches_retained_document']).toBe(true)
        }
      }),
    )
  }, 30_000)

  test('finish() falls back to full document decode when pg_temp shadows decisions or metadata is missing, and uses UPDATE RETURNING without re-read', async () => {
    const { doc, fixture } = v60
    const cycleId = doc.bindings.cycleId
    await runtime.runPromise(
      Effect.gen(function* () {
        const baseSql = yield* PgClient.PgClient
        yield* seedBoundCycle(baseSql, fixture.draft, doc)

        // 1. pg_temp shadow corruption with matching decision_hash bypasses metadata and fails closed in finish().
        yield* baseSql.withTransaction(
          Effect.gen(function* () {
            yield* baseSql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text PRIMARY KEY, decision_hash text, document jsonb NOT NULL
            ) ON COMMIT DROP`
            yield* baseSql`INSERT INTO autonomous_cycle_shadow_decisions
              SELECT cycle_id, decision_hash, document FROM public.autonomous_cycle_shadow_decisions
              WHERE cycle_id = ${cycleId}`
            yield* baseSql`UPDATE autonomous_cycle_shadow_decisions
              SET document = jsonb_set(document, '{bindings,accountId}', '"corrupt-same-hash"'::jsonb)
              WHERE cycle_id = ${cycleId}`
            const observed = captureSql(baseSql)
            const queries = makeCycleQueries(observed.sql)
            const lifecycle = makeCycleLifecyclePrograms(
              observed.sql,
              queries,
              makeCycleMutationPrimitives(observed.sql, queries),
            )
            const res = yield* lifecycle.finish(cycleId, CycleState.Completed, doc.createdAt).pipe(Effect.result)
            expect(Result.isFailure(res)).toBe(true)
            expect(observed.statements.some((q) => q.includes('WITH decision_read'))).toBe(true)
          }),
        )

        // 2. Missing execution_shadow_decision_metadata row falls back to full document decode and still evaluates completion evidence once.
        yield* baseSql`ALTER TABLE execution_shadow_decision_metadata DISABLE TRIGGER execution_shadow_decision_metadata_append_only`
        yield* baseSql`DELETE FROM execution_shadow_decision_metadata WHERE cycle_id = ${cycleId}`
        yield* baseSql`ALTER TABLE execution_shadow_decision_metadata ENABLE TRIGGER execution_shadow_decision_metadata_append_only`
        const observedMissing = captureSql(baseSql)
        const queriesMissing = makeCycleQueries(observedMissing.sql)
        const lifecycleMissing = makeCycleLifecyclePrograms(
          observedMissing.sql,
          queriesMissing,
          makeCycleMutationPrimitives(observedMissing.sql, queriesMissing),
        )
        const resMissing = yield* lifecycleMissing
          .finish(cycleId, CycleState.Completed, doc.createdAt)
          .pipe(Effect.result)
        expect(Result.isFailure(resMissing)).toBe(true)
        const metaCheckIdx = observedMissing.statements.findIndex((q) =>
          q.includes('execution_shadow_decision_metadata'),
        )
        expect(metaCheckIdx).toBeGreaterThanOrEqual(0)
        expect(observedMissing.rowsSeen[metaCheckIdx]?.[0]?.['has_metadata']).toBe(false)
        expect(observedMissing.rowsSeen[metaCheckIdx]?.[0]?.['execution_completion_evidence_matches']).toBeNull()
        expect(observedMissing.statements.some((q) => q.includes('WITH decision_read'))).toBe(true)
        expect(
          observedMissing.statements.filter((q) =>
            q.trimStart().startsWith('SELECT paper_cycle_completion_evidence_matches'),
          ),
        ).toHaveLength(1)

        // 3. Re-seed metadata for a valid NO_TRADE transition via WriterFencedCycleStore:
        //    verifies WriterFence acquisition, no cycle_decision_document expansion, single UPDATE ... RETURNING (no post-UPDATE FOR UPDATE re-read), and idempotent replay.
        const docJson = JSON.stringify(doc)
        yield* baseSql`SELECT insert_execution_shadow_decision_metadata(${cycleId}, ${doc.contentHash}, ${doc.schemaVersion}, ${doc.createdAt}::timestamptz, ${docJson}::jsonb)`
        const noTradeDoc = {
          ...doc,
          targetPlan: { ...doc.targetPlan, status: 'NO_TRADE' },
        }
        yield* baseSql`ALTER TABLE execution_shadow_decision_metadata DISABLE TRIGGER execution_shadow_decision_metadata_append_only`
        yield* baseSql`UPDATE execution_shadow_decision_metadata SET target_plan_status = 'NO_TRADE' WHERE cycle_id = ${cycleId}`
        yield* baseSql`ALTER TABLE execution_shadow_decision_metadata ENABLE TRIGGER execution_shadow_decision_metadata_append_only`
        yield* baseSql`ALTER TABLE autonomous_cycle_shadow_decisions DISABLE TRIGGER ALL`
        yield* baseSql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(noTradeDoc)}::jsonb WHERE cycle_id = ${cycleId}`
        yield* baseSql`ALTER TABLE autonomous_cycle_shadow_decisions ENABLE TRIGGER ALL`

        const observedFinish = captureSql(baseSql)
        const queriesFinish = makeCycleQueries(observedFinish.sql)
        const lifecycleFinish = makeCycleLifecyclePrograms(
          observedFinish.sql,
          queriesFinish,
          makeCycleMutationPrimitives(observedFinish.sql, queriesFinish),
        )
        let fenceCalls = 0
        const fenced = withWriterFenceCycleStore(
          {
            ...lifecycleFinish,
            read: () => Effect.die('unused'),
            readAuthoritySlot: () => Effect.die('unused'),
            readDecisionDocument: () => Effect.die('unused'),
            readOldestUnfinished: () => Effect.die('unused'),
            bindDecision: () => Effect.die('unused'),
          },
          {
            check: Effect.void,
            transaction: (eff) =>
              Effect.sync(() => {
                fenceCalls += 1
              }).pipe(Effect.andThen(eff)),
          },
          { commit: () => Effect.die('unused'), commitBatch: () => Effect.die('unused') },
        )
        const finished = yield* fenced.finish(cycleId, CycleState.NoTrade, doc.createdAt)
        expect(fenceCalls).toBe(1)
        expect(finished.changed).toBe(true)
        expect(finished.cycle.state).toBe(CycleState.NoTrade)
        expect(observedFinish.statements.filter((q) => q.includes('cycle_decision_document'))).toHaveLength(0)
        const noTradeMetaIdx = observedFinish.statements.findIndex((q) =>
          q.includes('execution_shadow_decision_metadata'),
        )
        expect(noTradeMetaIdx).toBeGreaterThanOrEqual(0)
        expect(observedFinish.rowsSeen[noTradeMetaIdx]?.[0]?.['has_metadata']).toBe(true)
        expect(observedFinish.rowsSeen[noTradeMetaIdx]?.[0]?.['execution_completion_evidence_matches']).toBeNull()
        expect(
          observedFinish.statements.filter((q) =>
            q.trimStart().startsWith('SELECT paper_cycle_completion_evidence_matches'),
          ),
        ).toHaveLength(0)
        expect(observedFinish.statements.filter((q) => q.includes('FOR UPDATE'))).toHaveLength(1)
        expect(
          observedFinish.statements.some((q) => q.includes('UPDATE autonomous_cycles') && q.includes('decision_hash')),
        ).toBe(true)

        const replayed = yield* fenced.finish(cycleId, CycleState.NoTrade, doc.createdAt)
        expect(fenceCalls).toBe(2)
        expect(replayed.changed).toBe(false)
        expect(replayed.cycle.state).toBe(CycleState.NoTrade)
      }),
    )
  }, 30_000)
})
