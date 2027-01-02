import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import jevSetupPolicyCutover from '../../migrations/0300_jev_setup_policy_cutover'
import { makeStrategyProtocolHashResult } from '../contracts'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
} from '../jev/protocol'
import { incumbentJevServingPolicy } from '../jev/serving-policy'
import { verifiedSetupBuilderRevision } from '../jev/setups/builder-identity'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'
import { prepareClonedPostgres, type PostgresTestTemplate } from '../testing/postgres-template.test-support'
import { migrationLoader } from './migrations'
import { postgresMigrations } from './postgres-migrations'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const url = baynTestPostgresUrl ?? 'postgres://postgres@127.0.0.1:55432/bayn_test'

const makePostgres = (databaseUrl: string) =>
  PgClient.layer({ url: Redacted.make(databaseUrl), maxConnections: 1 }).pipe(Layer.provideMerge(NodeServices.layer))

const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const v61 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV61Document))
const accountId = 'paper-v61-cutover-acct'

const extractSqlFailure = (error: unknown): { code?: string; detail?: string | undefined; message: string } => {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === null || current === undefined || seen.has(current)) continue
    seen.add(current)
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>
      if (typeof rec['code'] === 'string' && rec['code'].length === 5) {
        return {
          code: rec['code'],
          detail: typeof rec['detail'] === 'string' ? rec['detail'] : undefined,
          message: typeof rec['message'] === 'string' ? rec['message'] : String(error),
        }
      }
      if (Array.isArray(rec['reasons'])) {
        for (const r of rec['reasons']) queue.push(r)
      }
      if (rec['error'] !== undefined) queue.push(rec['error'])
      if (rec['defect'] !== undefined) queue.push(rec['defect'])
      if (rec['cause'] !== undefined) queue.push(rec['cause'])
      if (rec['reason'] !== undefined) queue.push(rec['reason'])
    }
  }
  return { message: String(error) }
}

const seedGenerationRow = (input: {
  readonly generationHash: string
  readonly previousGenerationHash?: string
  readonly accountId: string
  readonly maximum: 'OBSERVE' | 'PAPER'
  readonly authorityVersion: number
  readonly activatedAt: string
  readonly protocol?: typeof v60 | typeof v61
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    if (input.maximum === 'OBSERVE') {
      yield* sql`INSERT INTO authority_generations (
        generation_hash, schema_version, maximum, authority_version, activated_at
      ) VALUES (
        ${input.generationHash},
        'bayn.authority-generation-history.v1',
        'OBSERVE',
        ${input.authorityVersion},
        ${input.activatedAt}
      )`
      return
    }
    const prev = input.previousGenerationHash ?? sha256(`observe-root-${input.generationHash}`)
    const rootActivatedAt = new Date(Date.parse(input.activatedAt) - 2000).toISOString()
    if (input.previousGenerationHash === undefined) {
      yield* sql`INSERT INTO authority_generations (
        generation_hash, schema_version, maximum, authority_version, activated_at
      ) VALUES (
        ${prev},
        'bayn.authority-generation-history.v1',
        'OBSERVE',
        1,
        ${rootActivatedAt}
      ) ON CONFLICT DO NOTHING`
    }
    const protocol = input.protocol ?? v61
    const behaviorHash =
      protocol.schemaVersion === 'bayn.jev.protocol.v61'
        ? candidateJevProtocolV61Identity.behaviorHash
        : candidateJevProtocolV60OrderFlowIdentity.behaviorHash
    const parameterHash = yield* Effect.fromResult(canonicalHashV1Result(protocol))
    const protocolHash = yield* Effect.fromResult(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash,
        parameterHash,
        parameterSchemaVersion: protocol.schemaVersion,
      }),
    )
    const riskPolicy = yield* Effect.fromResult(makeV8PaperExecutionRiskPolicy(input.accountId, protocol.universe))
    const riskPolicyHash = yield* Effect.fromResult(canonicalHashV1Result(riskPolicy))
    const recId = sha256(`rec-${input.generationHash}`)
    const recHash = sha256(`rec-hash-${input.generationHash}`)
    const recContentHash = sha256(`content-${recId}`)
    yield* sql`INSERT INTO reconciliations (
      reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at
    ) VALUES (
      ${recId}, 'bayn.paper-reconciliation.v1', ${input.accountId}, ${recHash}, ${recHash},
      ${recContentHash}, 'EXACT', '[]'::jsonb, ${input.activatedAt}
    ) ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO authority_generations (
      generation_hash, schema_version, activation_schema_version, previous_generation_hash,
      maximum, authority_version,
      activation_source_revision, activation_image_repository, activation_image_digest,
      strategy_name, strategy_behavior_hash, strategy_parameter_hash,
      strategy_parameter_schema_version, account_id, risk_policy_hash, proof_plan_hash,
      reconciliation_id, reconciliation_content_hash, activated_at,
      broker_identity_schema_version, broker_identity_hash, broker_provider,
      broker_environment, research_plan_hash, strategy_protocol_hash
    ) VALUES (
      ${input.generationHash},
      'bayn.authority-generation-history.v1',
      'bayn.paper-authority-generation.v3',
      ${prev},
      'PAPER',
      ${input.authorityVersion},
      ${'a'.repeat(40)},
      'registry.ide-newton.ts.net/lab/bayn',
      ${`sha256:${'b'.repeat(64)}`},
      'jev',
      ${behaviorHash},
      ${parameterHash},
      ${protocol.schemaVersion},
      ${input.accountId},
      ${riskPolicyHash},
      ${sha256(`proof-${input.generationHash}`)},
      ${recId},
      ${recContentHash},
      ${input.activatedAt},
      'bayn.broker-identity.v2',
      ${sha256(`broker-${input.accountId}`)},
      'alpaca',
      'sandbox',
      ${sha256(`research-plan-${input.generationHash}`)},
      ${protocolHash}
    )`
  })

const seedAuthorityState = (input: {
  readonly observeRootHash: string
  readonly generationHash: string
  readonly maximum: 'OBSERVE' | 'PAPER'
  readonly effective: 'OBSERVE' | 'PAPER'
  readonly killState: 'CLEAR' | 'ACTIVE'
  readonly reason: string | null
  readonly updatedAt: string
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const startAt = new Date(Date.parse(input.updatedAt) - 2000).toISOString()
    const midAt = input.updatedAt
    const blockAt = new Date(Date.parse(input.updatedAt) + 1000).toISOString()
    yield* sql`INSERT INTO authority_state (
      singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
    ) VALUES (true, 'bayn.paper-authority.v1', ${input.observeRootHash}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${startAt})`
    yield* sql`UPDATE authority_state SET
      generation_hash = ${input.generationHash},
      maximum = ${input.maximum},
      effective = ${input.maximum},
      kill_state = 'CLEAR',
      reason = NULL,
      version = 2,
      updated_at = ${midAt}
    WHERE singleton`
    if (input.killState === 'ACTIVE') {
      yield* sql`UPDATE authority_state SET
        effective = ${input.effective},
        kill_state = 'ACTIVE',
        reason = ${input.reason},
        version = 3,
        updated_at = ${blockAt}
      WHERE singleton`
    }
  })

const seedReconciliationRow = (input: {
  readonly id: string
  readonly accountId: string
  readonly ageInterval?: string
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const hash = sha256(`reconcile-${input.id}`)
    const age = input.ageInterval ?? '0 seconds'
    yield* sql.unsafe(
      `INSERT INTO reconciliations (
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at
      ) VALUES (
        $1, 'bayn.paper-reconciliation.v1', $2, $3, $3,
        $4, 'EXACT', '[]'::jsonb, clock_timestamp() - interval '${age}'
      )`,
      [input.id, input.accountId, hash, sha256(`content-${input.id}`)],
    )
  })

const makeV60EntryRequestPayload = (input: {
  readonly requestId: string
  readonly cycleId: string
  readonly generationHash: string
  readonly symbol: string
  readonly observedAt: string
  readonly expiresAt: string
}) => ({
  schemaVersion: 'bayn.jev-evaluation-request.v3',
  requestId: input.requestId,
  cycleId: input.cycleId,
  authorityGenerationHash: input.generationHash,
  symbol: input.symbol,
  observedAt: input.observedAt,
  expiresAt: input.expiresAt,
  requestHash: sha256(`req-${input.requestId}`),
  request: {
    schemaVersion: 'bayn.entry-inference-input.v8',
    chartSource: { symbol: input.symbol },
    protocol: {
      schemaVersion: 'bayn.jev.protocol.v60',
      model: 'jev-1.16.0',
      inputDefinition: 'bayn.jev-entry-state.v24',
      lookbackMinutes: { crypto: 120, equity: 30 },
      candidateEvidencePolicy: 'bayn.candidate-evidence.market-quotes.v2',
      entryQuestionPolicyHash: '836eb1573d05f48e004cf3efaa78d61e10d295e54b6e559170b9200811946fe4',
      equityPolicyHash: candidateJevProtocolV60OrderFlowIdentity.equityPolicyHash,
    },
    numericalState: {
      schemaVersion: 'bayn.jev-entry-state.v24',
      webullContext: null,
      entryEconomics: {
        maximumEntryQuoteDriftBps: 10,
        maximumEntryLimitSlippageBps: 10,
      },
    },
  },
})

const makeV61EntryRequestPayload = (input: {
  readonly requestId: string
  readonly cycleId: string
  readonly generationHash: string
  readonly symbol: string
  readonly observedAt: string
  readonly expiresAt: string
  readonly setupBinding?: Record<string, unknown> | null
}) => {
  const directionalSetup = incumbentJevServingPolicy.orderedSetups[0]!
  const defaultBinding = {
    schemaVersion: 'bayn.jev-setup-proposal-binding.v1',
    setupId: directionalSetup.ref.setupId,
    setupFamily: directionalSetup.ref.family,
    setupVersion: directionalSetup.ref.version,
    setupVersionHash: directionalSetup.ref.versionHash,
    builderRevision: verifiedSetupBuilderRevision(directionalSetup.ref.setupId),
    compiledServingPolicyHash: incumbentJevServingPolicy.compiledPolicyVersionHash,
    servingPolicyHash: incumbentJevServingPolicy.policyHash,
    protocolHash: candidateJevProtocolV61Identity.protocolHash,
    authorityGenerationHash: input.generationHash,
    observationHash: sha256(`obs-${input.cycleId}`),
    availableAt: input.observedAt,
    expiresAt: input.expiresAt,
    proposalHash: sha256(`prop-${input.requestId}`),
    companionSetHash: sha256(`comp-${input.cycleId}`),
    questionSetHash: sha256(`qset-${input.cycleId}`),
    recordedFlagsHash: sha256('flags'),
    symbol: input.symbol,
    side: 'LONG',
    groupTag: 'F1_DIR_SEMI',
  }
  const xenonCandidate = input.setupBinding === null ? {} : { setupBinding: input.setupBinding ?? defaultBinding }
  return {
    schemaVersion: 'bayn.jev-evaluation-request.v3',
    requestId: input.requestId,
    cycleId: input.cycleId,
    authorityGenerationHash: input.generationHash,
    symbol: input.symbol,
    observedAt: input.observedAt,
    expiresAt: input.expiresAt,
    requestHash: sha256(`req-${input.requestId}`),
    request: {
      schemaVersion: 'bayn.entry-inference-input.v8',
      chartSource: { symbol: input.symbol },
      protocol: {
        schemaVersion: 'bayn.jev.protocol.v61',
        model: 'jev-1.16.0',
        inputDefinition: 'bayn.jev-entry-state.v24',
        lookbackMinutes: { crypto: 120, equity: 30 },
        candidateEvidencePolicy: 'bayn.candidate-evidence.market-quotes.v2',
        entryQuestionPolicyHash: '836eb1573d05f48e004cf3efaa78d61e10d295e54b6e559170b9200811946fe4',
        equityPolicyHash: candidateJevProtocolV61Identity.equityPolicyHash,
      },
      numericalState: {
        schemaVersion: 'bayn.jev-entry-state.v24',
        webullContext: null,
        entryEconomics: {
          maximumEntryQuoteDriftBps: 10,
          maximumEntryLimitSlippageBps: 10,
        },
        xenonCandidate,
      },
    },
  }
}

const seedCycleRow = (input: {
  readonly cycleId: string
  readonly accountId: string
  readonly protocolHash: string
  readonly state?: 'ACTIVE' | 'BLOCKED'
  readonly sessionDate?: string
  readonly ordinal?: number
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const sessionDate = input.sessionDate ?? '2026-10-01'
    const execOpen = `${sessionDate}T13:30:00.000Z`
    const execClose = `${sessionDate}T20:00:00.000Z`
    const subCutoff = `${sessionDate}T19:55:00.000Z`
    const windowMs = Date.parse(subCutoff) - Date.parse(execOpen)
    const state = input.state ?? 'BLOCKED'
    yield* sql`INSERT INTO autonomous_cycles (
      cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
      strategy_protocol_hash, account_id, execution_policy_schema_version, execution_policy_hash,
      strategy_execution_model_hash, submission_window_ms, window_schema_version,
      execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
      execution_session_date, submission_open_at, execution_open_at, execution_close_at,
      submission_cutoff_at, warmup_after_open_ms, submission_cutoff_before_close_ms,
      entry_attempt_ordinal, state, state_version, created_at, updated_at
    ) VALUES (
      ${input.cycleId},
      'bayn.autonomous-cycle.v4',
      'bayn.autonomous-cycle-identity.v4',
      'jev',
      ${sha256(`qual-${input.accountId}`)},
      ${input.protocolHash},
      ${input.accountId},
      'bayn.autonomous-cycle-execution-policy.v3',
      ${sha256(`exec-policy-${input.accountId}`)},
      ${sha256(`exec-model-${input.accountId}`)},
      ${windowMs},
      'bayn.autonomous-cycle-window.v3',
      'bayn.alpaca-market-calendar-observation.v2',
      'alpaca-v2-calendar',
      ${sha256(`cal-${sessionDate}`)},
      ${sessionDate},
      ${execOpen},
      ${execOpen},
      ${execClose},
      ${subCutoff},
      0,
      300000,
      ${input.ordinal ?? 1},
      'PENDING',
      1,
      ${execOpen},
      ${execOpen}
    )`
    if (state === 'ACTIVE' || state === 'BLOCKED') {
      yield* sql`UPDATE autonomous_cycles
        SET state = 'ACTIVE', state_version = 2, updated_at = ${execOpen}
        WHERE cycle_id = ${input.cycleId}`
      if (state === 'BLOCKED') {
        yield* sql`UPDATE autonomous_cycles
          SET state = 'BLOCKED', state_version = 3, terminal_reason = 'BLOCKED_RECONCILIATION',
              terminal_at = ${execOpen}, updated_at = ${execOpen}
          WHERE cycle_id = ${input.cycleId}`
      }
    }
  })

describePostgres('migration 0300 Jev setup policy cutover, recovery and fencing', () => {
  let template296: PostgresTestTemplate
  let template299: PostgresTestTemplate

  beforeAll(async () => {
    template296 = await prepareClonedPostgres(url, (databaseUrl) =>
      Effect.runPromise(
        resetAndMigratePostgresSchemaWhere((id) => id <= 296).pipe(Effect.provide(makePostgres(databaseUrl))),
      ),
    )
    template299 = await prepareClonedPostgres(url, (databaseUrl) =>
      Effect.runPromise(
        resetAndMigratePostgresSchemaWhere((id) => id <= 299).pipe(Effect.provide(makePostgres(databaseUrl))),
      ),
    )
  }, 60_000)

  afterAll(async () => {
    await template299?.dispose()
    await template296?.dispose()
  })

  const withDbAt296 = async <A>(
    body: Effect.Effect<A, unknown, Layer.Success<ReturnType<typeof makePostgres>>>,
  ): Promise<A> => {
    const database = await template296.clone()
    try {
      const runtime = ManagedRuntime.make(makePostgres(database.url))
      try {
        return await runtime.runPromise(body)
      } finally {
        await runtime.dispose()
      }
    } finally {
      await database.dispose()
    }
  }

  const withDbAt299 = async <A>(
    body: Effect.Effect<A, unknown, Layer.Success<ReturnType<typeof makePostgres>>>,
  ): Promise<A> => {
    const database = await template299.clone()
    try {
      const runtime = ManagedRuntime.make(makePostgres(database.url))
      try {
        return await runtime.runPromise(body)
      } finally {
        await runtime.dispose()
      }
    } finally {
      await database.dispose()
    }
  }

  test('clean empty bootstrap migrates to 300 without inventing an account', async () => {
    await withDbAt296(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* PgMigrator.run({ loader: migrationLoader, table: 'schema_migrations' })
        const [meta] = yield* sql<{
          max_id: number
        }>`SELECT max(migration_id)::integer AS max_id FROM schema_migrations`
        const [cutoverRow] = yield* sql<{ name: string }>`
          SELECT name FROM schema_migrations WHERE migration_id = 300
        `
        const [stateCount] = yield* sql<{ cnt: number }>`SELECT count(*)::integer AS cnt FROM authority_state`
        const [genCount] = yield* sql<{ cnt: number }>`SELECT count(*)::integer AS cnt FROM authority_generations`
        expect(meta?.max_id).toBeGreaterThanOrEqual(300)
        expect(cutoverRow?.name).toBe('jev_setup_policy_cutover')
        expect(stateCount?.cnt).toBe(0)
        expect(genCount?.cnt).toBe(0)
      }),
    )
  })

  test('rejects skipping PR4 when authority_state is still in active PAPER', async () => {
    await withDbAt299(
      Effect.gen(function* () {
        const genHash = sha256('gen-v60-paper')
        const now = new Date().toISOString()
        const obsRoot = sha256(`observe-root-${genHash}`)
        yield* seedGenerationRow({
          generationHash: genHash,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 2,
          activatedAt: now,
          protocol: v60,
        })
        yield* seedAuthorityState({
          observeRootHash: obsRoot,
          generationHash: genHash,
          maximum: 'PAPER',
          effective: 'PAPER',
          killState: 'CLEAR',
          reason: null,
          updatedAt: now,
        })
        yield* seedReconciliationRow({ id: sha256('rec-paper-1'), accountId })
        const exit = yield* Effect.exit(jevSetupPolicyCutover)
        expect(exit._tag).toBe('Failure')
        if (exit._tag === 'Failure') {
          const failure = extractSqlFailure(exit.cause)
          expect(failure.code).toBe('55000')
          expect(failure.message).toContain('cannot skip PR4')
        }
      }),
    )
  })

  test('rejects unsettled state and stale reconciliation with BAYN_STALE_CUTOVER_RECONCILIATION', async () => {
    await withDbAt299(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const genHash = sha256('gen-v60-obs-blockers')
        const staleAt = new Date(Date.now() - 120_000).toISOString()
        const now = new Date().toISOString()
        const future = new Date(Date.now() + 60 * 60_000).toISOString()
        const cycleId = sha256('cycle-active-1')
        const obsRoot = sha256(`observe-root-${genHash}`)
        yield* seedGenerationRow({
          generationHash: genHash,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 2,
          activatedAt: staleAt,
          protocol: v60,
        })
        yield* seedAuthorityState({
          observeRootHash: obsRoot,
          generationHash: genHash,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          killState: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          updatedAt: staleAt,
        })

        // (a) Stale reconciliation (>60s)
        const staleExit = yield* Effect.exit(jevSetupPolicyCutover)
        expect(staleExit._tag).toBe('Failure')
        if (staleExit._tag === 'Failure') {
          const f = extractSqlFailure(staleExit.cause)
          expect(f.code).toBe('55000')
          expect(f.detail).toBe('BAYN_STALE_CUTOVER_RECONCILIATION')
        }

        // Append a fresh reconciliation row to test (b) active cycle and (c) unexpired unresolved batch plan
        yield* seedReconciliationRow({ id: sha256('rec-fresh-after-stale'), accountId })
        yield* seedCycleRow({
          cycleId,
          accountId,
          protocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
          state: 'ACTIVE',
          ordinal: 1,
        })
        const activeCycleExit = yield* Effect.exit(jevSetupPolicyCutover)
        expect(activeCycleExit._tag).toBe('Failure')
        if (activeCycleExit._tag === 'Failure') {
          expect(extractSqlFailure(activeCycleExit.cause).code).toBe('55000')
        }
        yield* sql`UPDATE autonomous_cycles SET state = 'BLOCKED', state_version = 3, terminal_reason = 'BLOCKED_RECONCILIATION', terminal_at = updated_at WHERE cycle_id = ${cycleId}`

        // (c) Unexpired unresolved jev_batch_plans
        const openBatchId = sha256('batch-open')
        const openObsHash = sha256('obs')
        yield* sql`INSERT INTO intraday_candidate_observations (
          content_hash, cycle_id, observed_at, payload, schema_version, authority_generation_hash, account_id
        ) VALUES (
          ${openObsHash}, ${cycleId}, ${now},
          ${JSON.stringify({ schemaVersion: 'bayn.jev-observation.v1', cycleId, observedAt: now })}::jsonb,
          'bayn.jev-observation.v1', ${genHash}, ${accountId}
        )`
        yield* sql`INSERT INTO jev_batch_plans (
          batch_id, cycle_id, authority_generation_hash, observation_hash,
          payload, schema_version, observed_at, expires_at
        ) VALUES (
          ${openBatchId}, ${cycleId}, ${genHash}, ${openObsHash},
          ${JSON.stringify({
            schemaVersion: 'bayn.jev-batch-plan.v8',
            batchId: openBatchId,
            cycleId,
            authorityGenerationHash: genHash,
            observationHash: openObsHash,
            snapshotId: sha256('snap-1'),
            expiresAt: future,
          })}::jsonb,
          'bayn.jev-batch-plan.v8', ${now}, ${future}
        )`
        const openBatchExit = yield* Effect.exit(jevSetupPolicyCutover)
        expect(openBatchExit._tag).toBe('Failure')
        if (openBatchExit._tag === 'Failure') {
          expect(extractSqlFailure(openBatchExit.cause).code).toBe('55000')
        }
      }),
    )
  })

  test('upgrades settled v60 OBSERVE preserving signed history, supports idempotent startup, fences stale v60 & gen1 writers, recovers interrupted cutover, and serves full v61 write path', async () => {
    await withDbAt299(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const pastObs = '2026-10-01T14:00:01.000Z'
        const pastExp = '2026-10-01T14:01:00.000Z'
        const v60Gen = sha256('gen-v60-hist')
        const v60Cycle = sha256('cycle-v60-hist')
        const v60ReqId = sha256('req-v60-hist')
        const v60Payload = makeV60EntryRequestPayload({
          requestId: v60ReqId,
          cycleId: v60Cycle,
          generationHash: v60Gen,
          symbol: 'NVDA',
          observedAt: pastObs,
          expiresAt: pastExp,
        })

        // Seed settled OBSERVE database with signed v60 history.
        const obsRoot = sha256(`observe-root-${v60Gen}`)
        yield* seedGenerationRow({
          generationHash: v60Gen,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 2,
          activatedAt: pastObs,
          protocol: v60,
        })
        yield* seedAuthorityState({
          observeRootHash: obsRoot,
          generationHash: v60Gen,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          killState: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          updatedAt: pastObs,
        })
        yield* seedReconciliationRow({ id: sha256('rec-settled-1'), accountId })
        yield* seedCycleRow({
          cycleId: v60Cycle,
          accountId,
          protocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
          state: 'BLOCKED',
          sessionDate: '2026-10-01',
          ordinal: 1,
        })
        yield* sql`INSERT INTO jev_evaluation_requests (
          request_id, cycle_id, authority_generation_hash, payload
        ) VALUES (
          ${v60ReqId}, ${v60Cycle}, ${v60Gen},
          ${JSON.stringify({ ...v60Payload, snapshotId: sha256('snap-v60') })}::jsonb
        )`
        const [beforeRow] = yield* sql<{ raw: string }>`
          SELECT payload::text AS raw FROM jev_evaluation_requests WHERE request_id = ${v60ReqId}
        `

        // Scenario 8a: Pre-commit rollback leaves DB cleanly at 299.
        const rolledBack = yield* Effect.exit(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* jevSetupPolicyCutover
              return yield* Effect.fail(new Error('simulated crash before commit'))
            }),
          ),
        )
        expect(rolledBack._tag).toBe('Failure')
        const [preCommitMax] = yield* sql<{ max_id: number }>`
          SELECT max(migration_id)::integer AS max_id FROM schema_migrations
        `
        expect(preCommitMax?.max_id).toBe(299)

        // Scenario 4: Apply 0300 cleanly; historical v60 payload stays byte-for-byte identical.
        yield* PgMigrator.run({ loader: migrationLoader, table: 'schema_migrations' })
        const [afterRow] = yield* sql<{ raw: string }>`
          SELECT payload::text AS raw FROM jev_evaluation_requests WHERE request_id = ${v60ReqId}
        `
        expect(afterRow?.raw).toBe(beforeRow?.raw)

        // Attempted rewrite of historical v60 request payload must fail constraint checks.
        const tamperExit = yield* Effect.exit(
          sql`UPDATE jev_evaluation_requests SET payload = jsonb_set(payload, '{request,protocol,equityPolicyHash}', '"0000000000000000000000000000000000000000000000000000000000000000"'::jsonb) WHERE request_id = ${v60ReqId}`,
        )
        expect(tamperExit._tag).toBe('Failure')

        // Scenario 5 & 8b: Repeated startup / lost-ack recovery is idempotent.
        yield* postgresMigrations
        yield* postgresMigrations

        // Scenario 6: Stale v60 process fencing.
        const staleV60Gen = sha256('gen-v60-stale')
        const genFenceExit = yield* Effect.exit(
          seedGenerationRow({
            generationHash: staleV60Gen,
            previousGenerationHash: v60Gen,
            accountId,
            maximum: 'PAPER',
            authorityVersion: 3,
            activatedAt: new Date().toISOString(),
            protocol: v60,
          }),
        )
        expect(genFenceExit._tag).toBe('Failure')
        if (genFenceExit._tag === 'Failure') {
          expect(extractSqlFailure(genFenceExit.cause).detail).toBe('BAYN_SUPERSEDED_GENERATION_FENCED')
        }

        const reactivateExit = yield* Effect.exit(
          sql`UPDATE authority_state SET effective = 'PAPER', kill_state = 'CLEAR', reason = NULL, version = version + 1, updated_at = updated_at + interval '1 second' WHERE singleton`,
        )
        expect(reactivateExit._tag).toBe('Failure')
        if (reactivateExit._tag === 'Failure') {
          const failure = extractSqlFailure(reactivateExit.cause)
          expect(failure.code).toBe('23514')
          expect(failure.message).toContain('authority can only decrease')
        }

        const staleCycleExit = yield* Effect.exit(
          seedCycleRow({
            cycleId: sha256('cycle-v60-stale'),
            accountId,
            protocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
            state: 'BLOCKED',
            sessionDate: '2026-10-01',
            ordinal: 2,
          }),
        )
        expect(staleCycleExit._tag).toBe('Failure')
        if (staleCycleExit._tag === 'Failure') {
          expect(extractSqlFailure(staleCycleExit.cause).detail).toBe('BAYN_STALE_GENERATION_WRITE_FENCED')
        }

        const staleReqId = sha256('req-v60-stale')
        const staleReqExit = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (
            request_id, cycle_id, authority_generation_hash, payload
          ) VALUES (
            ${staleReqId}, ${v60Cycle}, ${v60Gen},
            ${JSON.stringify({
              ...makeV60EntryRequestPayload({
                requestId: staleReqId,
                cycleId: v60Cycle,
                generationHash: v60Gen,
                symbol: 'NVDA',
                observedAt: pastObs,
                expiresAt: pastExp,
              }),
              snapshotId: sha256('snap-stale'),
            })}::jsonb
          )`,
        )
        expect(staleReqExit._tag).toBe('Failure')
        if (staleReqExit._tag === 'Failure') {
          expect(extractSqlFailure(staleReqExit.cause).detail).toBe('BAYN_STALE_GENERATION_WRITE_FENCED')
        }

        // Scenario 7 & 9: Rotate v60 (blocked OBSERVE) -> v61 gen1 (via OBSERVE) -> v61 gen2 (via OBSERVE);
        // verify gen1 stale worker is fenced while gen2 serves full path.
        const v61Obs1 = sha256('gen-v61-obs-1')
        const v61Gen1 = sha256('gen-v61-1')
        const v61Obs2 = sha256('gen-v61-obs-2')
        const v61Gen2 = sha256('gen-v61-2')
        const t4 = '2026-10-02T14:00:01.000Z'
        const t5 = '2026-10-02T14:00:02.000Z'
        const t6 = '2026-10-02T14:00:03.000Z'
        const t7 = '2026-10-02T14:00:04.000Z'
        const t8 = '2026-10-02T14:00:05.000Z'
        const now = t8
        const exp = '2026-10-02T14:01:00.000Z'

        // First rotate from blocked v60 PAPER to clear OBSERVE (via a fresh OBSERVE generation or directly in test setup).
        yield* sql`INSERT INTO authority_generations (
          generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at
        ) VALUES (${v61Obs1}, 'bayn.authority-generation-history.v1', ${v60Gen}, 'OBSERVE', 4, ${t4})`
        // Disable only enforce_authority_transition inside the test setup step to model PR4's clear OBSERVE handoff.
        yield* sql`UPDATE authority_state SET generation_hash = ${v61Obs1}, maximum = 'OBSERVE', effective = 'OBSERVE', kill_state = 'ACTIVE', reason = 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER', version = 4, updated_at = ${t4} WHERE singleton`
        yield* sql`ALTER TABLE authority_state DISABLE TRIGGER authority_transition_only`
        yield* sql`UPDATE authority_state SET kill_state = 'CLEAR', reason = NULL, version = 5, updated_at = ${t5} WHERE singleton`
        yield* sql`ALTER TABLE authority_state ENABLE TRIGGER authority_transition_only`
        yield* seedGenerationRow({
          generationHash: v61Gen1,
          previousGenerationHash: v61Obs1,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 6,
          activatedAt: t6,
          protocol: v61,
        })
        yield* sql`UPDATE authority_state SET generation_hash = ${v61Gen1}, maximum = 'PAPER', effective = 'PAPER', kill_state = 'CLEAR', reason = NULL, version = 6, updated_at = ${t6} WHERE singleton`

        yield* sql`INSERT INTO authority_generations (
          generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at
        ) VALUES (${v61Obs2}, 'bayn.authority-generation-history.v1', ${v61Gen1}, 'OBSERVE', 7, ${t7})`
        yield* sql`UPDATE authority_state SET generation_hash = ${v61Obs2}, maximum = 'OBSERVE', effective = 'OBSERVE', kill_state = 'CLEAR', reason = NULL, version = 7, updated_at = ${t7} WHERE singleton`
        yield* seedGenerationRow({
          generationHash: v61Gen2,
          previousGenerationHash: v61Obs2,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 8,
          activatedAt: t8,
          protocol: v61,
        })
        yield* sql`UPDATE authority_state SET generation_hash = ${v61Gen2}, maximum = 'PAPER', effective = 'PAPER', kill_state = 'CLEAR', reason = NULL, version = 8, updated_at = ${t8} WHERE singleton`

        const gen1Cycle = sha256('cycle-v61-gen1')
        yield* seedCycleRow({
          cycleId: gen1Cycle,
          accountId,
          protocolHash: candidateJevProtocolV61Identity.protocolHash,
          state: 'BLOCKED',
          sessionDate: '2026-10-02',
          ordinal: 1,
        })

        // Delayed gen1 worker writes must be rejected with BAYN_STALE_GENERATION_WRITE_FENCED.
        const gen1ReqId = sha256('req-v61-gen1')
        const gen1ReqExit = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (
            request_id, cycle_id, authority_generation_hash, payload
          ) VALUES (
            ${gen1ReqId}, ${gen1Cycle}, ${v61Gen1},
            ${JSON.stringify({
              ...makeV61EntryRequestPayload({
                requestId: gen1ReqId,
                cycleId: gen1Cycle,
                generationHash: v61Gen1,
                symbol: 'NVDA',
                observedAt: now,
                expiresAt: exp,
              }),
              snapshotId: sha256('snap-gen1'),
            })}::jsonb
          )`,
        )
        expect(gen1ReqExit._tag).toBe('Failure')
        if (gen1ReqExit._tag === 'Failure') {
          expect(extractSqlFailure(gen1ReqExit.cause).detail).toBe('BAYN_STALE_GENERATION_WRITE_FENCED')
        }

        const gen1IntentExit = yield* Effect.exit(
          sql`INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
            time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
            created_at, updated_at, strategy_name, cycle_id, decision_hash, policy_hash,
            authority_generation_hash
          ) VALUES (
            ${sha256('intent-gen1')}, 'bayn.execution-intent.v5', ${accountId}, 'coid-gen1', 'NVDA', 'BUY', 'LIMIT',
            'DAY', 1000000000, 100000000, 100000000, 'PLANNED',
            ${now}, ${now}, 'jev', ${gen1Cycle}, ${sha256('dec-gen1')}, ${sha256('pol-gen1')},
            ${v61Gen1}
          )`,
        )
        expect(gen1IntentExit._tag).toBe('Failure')
        if (gen1IntentExit._tag === 'Failure') {
          expect(extractSqlFailure(gen1IntentExit.cause).detail).toBe('BAYN_STALE_GENERATION_WRITE_FENCED')
        }

        // Gen2 serving write path succeeds; missing setupBinding rejected by jev_v61_session_schedule.
        const gen2Cycle = sha256('cycle-v61-gen2')
        yield* seedCycleRow({
          cycleId: gen2Cycle,
          accountId,
          protocolHash: candidateJevProtocolV61Identity.protocolHash,
          state: 'BLOCKED',
          sessionDate: '2026-10-02',
          ordinal: 2,
        })
        const missingBindingReqId = sha256('req-v61-no-binding')
        const missingBindingExit = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (
            request_id, cycle_id, authority_generation_hash, payload
          ) VALUES (
            ${missingBindingReqId}, ${gen2Cycle}, ${v61Gen2},
            ${JSON.stringify({
              ...makeV61EntryRequestPayload({
                requestId: missingBindingReqId,
                cycleId: gen2Cycle,
                generationHash: v61Gen2,
                symbol: 'NVDA',
                observedAt: now,
                expiresAt: exp,
                setupBinding: null,
              }),
              snapshotId: sha256('snap-gen2'),
            })}::jsonb
          )`,
        )
        expect(missingBindingExit._tag).toBe('Failure')

        const gen2ReqId = sha256('req-v61-gen2')
        yield* sql`INSERT INTO jev_evaluation_requests (
          request_id, cycle_id, authority_generation_hash, payload
        ) VALUES (
          ${gen2ReqId}, ${gen2Cycle}, ${v61Gen2},
          ${JSON.stringify({
            ...makeV61EntryRequestPayload({
              requestId: gen2ReqId,
              cycleId: gen2Cycle,
              generationHash: v61Gen2,
              symbol: 'NVDA',
              observedAt: now,
              expiresAt: exp,
            }),
            snapshotId: sha256('snap-gen2'),
          })}::jsonb
        )`

        // MANAGE exit advice request is admitted for v61 as well.
        const manageReqId = sha256('req-v61-manage')
        yield* sql`INSERT INTO jev_evaluation_requests (
          request_id, cycle_id, authority_generation_hash, payload
        ) VALUES (
          ${manageReqId}, ${gen2Cycle}, ${v61Gen2},
          ${JSON.stringify({
            schemaVersion: 'bayn.jev-evaluation-request.v1',
            requestId: manageReqId,
            cycleId: gen2Cycle,
            authorityGenerationHash: v61Gen2,
            snapshotId: sha256('snap-manage'),
            symbol: 'NVDA',
            observedAt: now,
            expiresAt: exp,
            requestHash: sha256('manage-hash'),
            request: {
              model: 'jev-1.16.0',
              state: {
                schemaVersion: 'bayn.jev-exit-advice-state.v2',
                symbol: 'NVDA',
                chart: 'UNAVAILABLE',
                task: { decisionPurpose: 'MANAGE' },
              },
              questions: {},
            },
          })}::jsonb
        )`

        const rows = yield* sql<{ request_id: string }>`
          SELECT request_id FROM jev_evaluation_requests ORDER BY request_id
        `
        expect(rows.map((r) => r.request_id).sort()).toEqual([gen2ReqId, manageReqId, v60ReqId].sort())

        // Wrong setupBinding fields must be rejected by jev_v61_session_schedule.
        const directional = incumbentJevServingPolicy.orderedSetups[0]!
        for (const [label, override] of [
          ['wrong compiledServingPolicyHash', { compiledServingPolicyHash: '0'.repeat(64) }],
          ['wrong servingPolicyHash', { servingPolicyHash: '0'.repeat(64) }],
          ['wrong setupId', { setupId: 'unknown-setup' }],
          ['wrong authorityGenerationHash', { authorityGenerationHash: v61Gen1 }],
        ] as const) {
          const badReqId = sha256(`req-v61-bad-${label}`)
          const badBinding = {
            schemaVersion: 'bayn.jev-setup-proposal-binding.v1',
            setupId: directional.ref.setupId,
            setupFamily: directional.ref.family,
            setupVersion: directional.ref.version,
            setupVersionHash: directional.ref.versionHash,
            builderRevision: verifiedSetupBuilderRevision(directional.ref.setupId),
            compiledServingPolicyHash: incumbentJevServingPolicy.compiledPolicyVersionHash,
            servingPolicyHash: incumbentJevServingPolicy.policyHash,
            protocolHash: candidateJevProtocolV61Identity.protocolHash,
            authorityGenerationHash: v61Gen2,
            observationHash: sha256(`obs-${gen2Cycle}`),
            availableAt: now,
            expiresAt: exp,
            proposalHash: sha256(`prop-${badReqId}`),
            companionSetHash: sha256(`comp-${gen2Cycle}`),
            questionSetHash: sha256(`qset-${gen2Cycle}`),
            recordedFlagsHash: sha256('flags'),
            symbol: 'NVDA',
            side: 'LONG',
            groupTag: 'F1_DIR_SEMI',
            ...override,
          }
          const badExit = yield* Effect.exit(
            sql`INSERT INTO jev_evaluation_requests (
              request_id, cycle_id, authority_generation_hash, payload
            ) VALUES (
              ${badReqId}, ${gen2Cycle}, ${v61Gen2},
              ${JSON.stringify({
                ...makeV61EntryRequestPayload({
                  requestId: badReqId,
                  cycleId: gen2Cycle,
                  generationHash: v61Gen2,
                  symbol: 'NVDA',
                  observedAt: now,
                  expiresAt: exp,
                  setupBinding: badBinding,
                }),
                snapshotId: sha256(`snap-bad-${label}`),
              })}::jsonb
            )`,
          )
          expect(badExit._tag, label).toBe('Failure')
        }
      }),
    )
  })

  test('accepts realistic populated settled OBSERVE preconditions and rejects unsettled orders or reconciliation discrepancies', async () => {
    await withDbAt299(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const pastObs = '2026-10-01T14:00:01.000Z'
        const v60Gen = sha256('gen-v60-populated')
        const obsRoot = sha256(`observe-root-${v60Gen}`)
        const v60Cycle = sha256('cycle-v60-populated')
        const intentId = sha256('intent-v60-populated')
        const orderEventId = sha256('evt-order-populated')
        const fillEventId = sha256('evt-fill-populated')
        const txId = sha256('tx-populated')
        const receiptId = sha256('rcpt-populated')
        const snapId = sha256('snap-flat-populated')

        yield* seedGenerationRow({
          generationHash: v60Gen,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 2,
          activatedAt: pastObs,
          protocol: v60,
        })
        yield* seedAuthorityState({
          observeRootHash: obsRoot,
          generationHash: v60Gen,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          killState: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          updatedAt: pastObs,
        })
        yield* seedCycleRow({
          cycleId: v60Cycle,
          accountId,
          protocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
          state: 'BLOCKED',
          sessionDate: '2026-10-01',
          ordinal: 1,
        })
        const riskDecisionId = sha256('risk-dec-pop-1')
        const riskDecidedAt = '2026-10-01T14:00:02.000Z'
        const riskExpiresAt = new Date(Date.now() + 3_600_000).toISOString()
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
          created_at, updated_at, strategy_name, cycle_id, decision_hash, policy_hash,
          authority_generation_hash
        ) VALUES (
          ${intentId}, 'bayn.execution-intent.v5', ${accountId}, 'coid-pop-1', 'NVDA', 'BUY', 'LIMIT',
          'DAY', 1000000000, 100000000, 100000000, 'PLANNED',
          ${pastObs}, ${pastObs}, 'jev', ${v60Cycle}, ${sha256('dec-pop')}, ${sha256('pol-pop')},
          ${v60Gen}
        )`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO risk_decisions (
              decision_id, schema_version, input_hash, intent_id, policy_hash,
              outcome, reason_codes, decided_at, expires_at
            ) VALUES (
              ${riskDecisionId}, 'bayn.paper-risk-decision.v1', ${sha256('risk-in-pop')}, ${intentId},
              ${sha256('pol-pop')}, 'BLOCKED', ARRAY['SETTLED_FIXTURE']::text[], ${riskDecidedAt}, ${riskExpiresAt}
            )`
            yield* sql`UPDATE intents SET
              state = 'TERMINAL',
              risk_decision_id = ${riskDecisionId},
              terminal_outcome = 'BLOCKED',
              state_version = 2,
              updated_at = ${riskDecidedAt}
            WHERE intent_id = ${intentId}`
          }),
        )
        const fillSellEventId = sha256('evt-fill-sell-populated')
        const txSellId = sha256('tx-sell-populated')
        const receiptSellId = sha256('rcpt-sell-populated')
        // Seed an unsettled NEW order and balanced BUY+SELL fills inside one transaction (deferred broker_events payload trigger).
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events (
              event_id, schema_version, content_hash, event_kind, broker,
              account_id, source_event_id, source_sequence, occurred_at, observed_at, normalized_content_hash
            ) VALUES
              (${orderEventId}, 'bayn.paper-broker-event.v1', ${orderEventId}, 'ORDER', 'ALPACA',
               ${accountId}, 'order:brk-ord-pop-1:2026-10-01T14:00:01.000000000Z', 1, ${pastObs}, ${pastObs}, ${orderEventId}),
              (${fillEventId}, 'bayn.paper-broker-event.v1', ${fillEventId}, 'FILL', 'ALPACA',
               ${accountId}, 'src-fill-pop-1', 2, ${pastObs}, ${pastObs}, ${fillEventId}),
              (${fillSellEventId}, 'bayn.paper-broker-event.v1', ${fillSellEventId}, 'FILL', 'ALPACA',
               ${accountId}, 'src-fill-pop-2', 3, ${pastObs}, ${pastObs}, ${fillSellEventId})`
            yield* sql`INSERT INTO orders (
              event_id, account_id, schema_version, broker_order_id, client_order_id, symbol, side, order_type,
              time_in_force, status, quantity_atoms, filled_quantity_atoms, limit_price_micros, intent_id
            ) VALUES (
              ${orderEventId}, ${accountId}, 'bayn.order.v3', 'brk-ord-pop-1', 'coid-pop-1', 'NVDA', 'BUY', 'LIMIT',
              'DAY', 'NEW', 1000000000, 0, 100000000, ${intentId}
            )`
            yield* sql`INSERT INTO fills (
              event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id, intent_id,
              symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
            ) VALUES
              (${fillEventId}, ${accountId}, 'bayn.fill.v2', 'fill-pop-1', 'brk-ord-pop-1', 'coid-pop-1', ${intentId},
               'NVDA', 'BUY', 1000000000, 100000000, 0, '2026-10-01T14:00:01.000000000Z'),
              (${fillSellEventId}, ${accountId}, 'bayn.fill.v2', 'fill-pop-2', 'brk-ord-pop-1', 'coid-pop-1', ${intentId},
               'NVDA', 'SELL', 1000000000, 100000000, 0, '2026-10-01T14:00:01.500000000Z')`
          }),
        )
        yield* sql`INSERT INTO accounting_transactions (
          transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol, side,
          quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
          quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
        ) VALUES
          (${txId}, 'bayn.accounting-transaction.v2', ${fillEventId}, ${intentId}, ${accountId}, 'NVDA', 'BUY',
           1000000000, 100000000, 100000000, 0, 100000000, 0,
           1000000000, 100000000, -100000000, ${sha256('plan-pop-1')}, ${sha256('tx-content-pop')}, ${pastObs}),
          (${txSellId}, 'bayn.accounting-transaction.v2', ${fillSellEventId}, ${intentId}, ${accountId}, 'NVDA', 'SELL',
           1000000000, 100000000, 100000000, 0, 100000000, 0,
           -1000000000, -100000000, 100000000, ${sha256('plan-pop-2')}, ${sha256('tx-content-pop-2')}, ${pastObs})`
        yield* sql`INSERT INTO accounting_receipts (
          receipt_id, schema_version, intent_id, broker_event_id, tigerbeetle_cluster_id,
          tigerbeetle_ledger, account_ids, transfer_ids, debit_micros, credit_micros,
          content_hash, recorded_at
        ) VALUES
          (${receiptId}, 'bayn.paper-accounting-receipt.v1', ${intentId}, ${fillEventId}, 1,
           1, ARRAY[1,2]::numeric[], ARRAY[1]::numeric[], 100000000, 100000000,
           ${sha256('rcpt-content-pop')}, ${pastObs}),
          (${receiptSellId}, 'bayn.paper-accounting-receipt.v1', ${intentId}, ${fillSellEventId}, 1,
           1, ARRAY[1,2]::numeric[], ARRAY[2]::numeric[], 100000000, 100000000,
           ${sha256('rcpt-content-pop-2')}, ${pastObs})`
        yield* sql`INSERT INTO position_snapshots (
          snapshot_id, schema_version, account_id, source_hash, observed_at,
          position_count, content_hash, ingestion_order_trusted
        ) VALUES (
          ${snapId}, 'bayn.paper-position-snapshot.v1', ${accountId}, ${sha256('pos-src-pop')}, ${pastObs},
          0, ${sha256('pos-content-pop')}, true
        )`
        yield* seedReconciliationRow({ id: sha256('rec-pop-ok'), accountId })

        // Unsettled NEW order must fail.
        const unsettledOrderExit = yield* Effect.exit(jevSetupPolicyCutover)
        expect(unsettledOrderExit._tag).toBe('Failure')
        if (unsettledOrderExit._tag === 'Failure') {
          expect(extractSqlFailure(unsettledOrderExit.cause).code).toBe('55000')
        }

        // Terminal order event settles the order.
        const filledOrderEventId = sha256('evt-order-filled-populated')
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events (
              event_id, schema_version, content_hash, event_kind, broker,
              account_id, source_event_id, source_sequence, occurred_at, observed_at, normalized_content_hash
            ) VALUES (
              ${filledOrderEventId}, 'bayn.paper-broker-event.v1', ${filledOrderEventId}, 'ORDER', 'ALPACA',
              ${accountId}, 'order:brk-ord-pop-1:2026-10-01T14:00:02.000000000Z', 4, ${pastObs}, ${pastObs}, ${filledOrderEventId}
            )`
            yield* sql`INSERT INTO orders (
              event_id, account_id, schema_version, broker_order_id, client_order_id, symbol, side, order_type,
              time_in_force, status, quantity_atoms, filled_quantity_atoms, limit_price_micros, intent_id
            ) VALUES (
              ${filledOrderEventId}, ${accountId}, 'bayn.order.v3', 'brk-ord-pop-1', 'coid-pop-1', 'NVDA', 'BUY', 'LIMIT',
              'DAY', 'FILLED', 1000000000, 1000000000, 100000000, ${intentId}
            )`
          }),
        )

        // Reconciliation with non-empty discrepancies must fail.
        const discRecId = sha256('rec-pop-discrepancy')
        yield* sql`INSERT INTO reconciliations (
          reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
          content_hash, status, discrepancies, reconciled_at
        ) VALUES (
          ${discRecId}, 'bayn.paper-reconciliation.v1', ${accountId},
          ${sha256('exp-pop')}, ${sha256('obs-pop')}, ${sha256('disc-content-pop')},
          'DISCREPANCY', '[{"kind":"TEST_DISCREPANCY"}]'::jsonb, clock_timestamp()
        )`
        const discExit = yield* Effect.exit(jevSetupPolicyCutover)
        expect(discExit._tag).toBe('Failure')
        if (discExit._tag === 'Failure') {
          expect(extractSqlFailure(discExit.cause).code).toBe('55000')
        }

        // Fresh exact reconciliation with zero discrepancies passes 0300.
        yield* seedReconciliationRow({ id: sha256('rec-pop-final-exact'), accountId })
        yield* sql.withTransaction(jevSetupPolicyCutover)
      }),
    )
  })

  test('runs cleanly after real migrations 0297..0299 and admits v61 ENTRY + v2 MANAGE while rejecting v1 MANAGE', async () => {
    await withDbAt299(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Apply 0300 directly on top of the real 0297..0299 migration chain.
        yield* sql.withTransaction(jevSetupPolicyCutover)

        const t1 = '2026-10-02T14:00:00.000Z'
        const t2 = '2026-10-02T14:00:02.000Z'
        const exp = '2026-10-02T14:01:00.000Z'
        const obsRoot = sha256('gen-obs-after-0297')
        const v61Gen = sha256('gen-v61-after-0297')
        const cycleId = sha256('cycle-v61-after-0297')
        yield* seedGenerationRow({
          generationHash: obsRoot,
          accountId,
          maximum: 'OBSERVE',
          authorityVersion: 1,
          activatedAt: t1,
        })
        yield* seedGenerationRow({
          generationHash: v61Gen,
          previousGenerationHash: obsRoot,
          accountId,
          maximum: 'PAPER',
          authorityVersion: 2,
          activatedAt: t2,
          protocol: v61,
        })
        yield* seedAuthorityState({
          observeRootHash: obsRoot,
          generationHash: v61Gen,
          maximum: 'PAPER',
          effective: 'PAPER',
          killState: 'CLEAR',
          reason: null,
          updatedAt: t2,
        })
        yield* seedCycleRow({
          cycleId,
          accountId,
          protocolHash: candidateJevProtocolV61Identity.protocolHash,
          state: 'BLOCKED',
          sessionDate: '2026-10-02',
          ordinal: 1,
        })

        // v61 ENTRY succeeds.
        const entryId = sha256('req-entry-after-0297')
        yield* sql`INSERT INTO jev_evaluation_requests (
          request_id, cycle_id, authority_generation_hash, payload
        ) VALUES (
          ${entryId}, ${cycleId}, ${v61Gen},
          ${JSON.stringify({
            ...makeV61EntryRequestPayload({
              requestId: entryId,
              cycleId,
              generationHash: v61Gen,
              symbol: 'NVDA',
              observedAt: t2,
              expiresAt: exp,
            }),
            snapshotId: sha256('snap-entry-0297'),
          })}::jsonb
        )`

        // v2 MANAGE (UNAVAILABLE chart) succeeds.
        const manageV2Id = sha256('req-manage-v2-after-0297')
        yield* sql`INSERT INTO jev_evaluation_requests (
          request_id, cycle_id, authority_generation_hash, payload
        ) VALUES (
          ${manageV2Id}, ${cycleId}, ${v61Gen},
          ${JSON.stringify({
            schemaVersion: 'bayn.jev-evaluation-request.v1',
            requestId: manageV2Id,
            cycleId,
            authorityGenerationHash: v61Gen,
            snapshotId: sha256('snap-manage-v2'),
            symbol: 'NVDA',
            observedAt: t2,
            expiresAt: exp,
            requestHash: sha256('manage-v2-hash'),
            request: {
              model: 'jev-1.16.0',
              state: {
                schemaVersion: 'bayn.jev-exit-advice-state.v2',
                symbol: 'NVDA',
                chart: 'UNAVAILABLE',
                task: { decisionPurpose: 'MANAGE' },
              },
              questions: {},
            },
          })}::jsonb
        )`

        // v1 MANAGE must be rejected.
        const manageV1Id = sha256('req-manage-v1-after-0297')
        const v1Exit = yield* Effect.exit(
          sql`INSERT INTO jev_evaluation_requests (
            request_id, cycle_id, authority_generation_hash, payload
          ) VALUES (
            ${manageV1Id}, ${cycleId}, ${v61Gen},
            ${JSON.stringify({
              schemaVersion: 'bayn.jev-evaluation-request.v1',
              requestId: manageV1Id,
              cycleId,
              authorityGenerationHash: v61Gen,
              snapshotId: sha256('snap-manage-v1'),
              symbol: 'NVDA',
              observedAt: t2,
              expiresAt: exp,
              requestHash: sha256('manage-v1-hash'),
              request: {
                model: 'jev-1.16.0',
                state: {
                  schemaVersion: 'bayn.jev-exit-advice-state.v1',
                  symbol: 'NVDA',
                  task: { decisionPurpose: 'MANAGE' },
                },
                questions: {},
              },
            })}::jsonb
          )`,
        )
        expect(v1Exit._tag).toBe('Failure')
      }),
    )
  })

  test('migrates pinned incumbent v60 PAPER cleanly through real 0297 -> 0298 -> 0299 -> 0300 chain into settled OBSERVE', async () => {
    await withDbAt296(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const pinnedGenHash = 'ef3d045821960d7db599b6e30aba8751ec56cdb13b00960f7245976a802a57a0'
        const pinnedVersion = 2116
        const obsRoot = sha256(`observe-root-${pinnedGenHash}`)
        const nowMs = Date.now()
        const baseAt = new Date(nowMs - 10_000).toISOString()
        const incumbentAt = new Date(nowMs - 9_500).toISOString()
        const posAt = new Date(nowMs - 4_000).toISOString()
        const reconAt = new Date(nowMs - 1_000).toISOString()
        const pastObs = '2026-10-01T14:00:01.000Z'
        const pastExp = '2026-10-01T14:01:00.000Z'
        const cycleId = sha256('cycle-pinned-chain-300')
        const reqId = sha256('req-pinned-chain-300')

        yield* sql`INSERT INTO authority_generations (
          generation_hash, schema_version, maximum, authority_version, activated_at
        ) VALUES (
          ${obsRoot}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${baseAt}::timestamptz
        )`
        yield* seedGenerationRow({
          generationHash: pinnedGenHash,
          previousGenerationHash: obsRoot,
          accountId,
          maximum: 'PAPER',
          authorityVersion: pinnedVersion,
          activatedAt: incumbentAt,
          protocol: v60,
        })
        yield* sql`ALTER TABLE authority_state DISABLE TRIGGER USER`
        yield* sql`INSERT INTO authority_state (
          singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
        ) VALUES (
          true, 'bayn.paper-authority.v1', ${pinnedGenHash}, 'PAPER', 'PAPER', 'CLEAR', NULL,
          ${pinnedVersion}, ${incumbentAt}::timestamptz
        )`
        yield* sql`ALTER TABLE authority_state ENABLE TRIGGER USER`
        const posSnapId = sha256('pos-snap-pinned-chain-300')
        yield* sql`INSERT INTO position_snapshots (
          snapshot_id, schema_version, account_id, source_hash, content_hash, position_count, observed_at, ingestion_order_trusted
        ) VALUES (
          ${posSnapId}, 'bayn.paper-position-snapshot.v1', ${accountId}, ${posSnapId}, ${posSnapId},
          0, ${posAt}::timestamptz, true
        )`
        const reconId = sha256('recon-pinned-chain-300')
        yield* sql`INSERT INTO reconciliations (
          reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
          content_hash, status, discrepancies, reconciled_at
        ) VALUES (
          ${reconId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${reconId}, ${reconId},
          ${reconId}, 'EXACT', '[]'::jsonb, ${reconAt}::timestamptz
        )`
        yield* seedCycleRow({
          cycleId,
          accountId,
          protocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
          state: 'BLOCKED',
          sessionDate: '2026-10-01',
          ordinal: 1,
        })
        yield* sql`INSERT INTO jev_evaluation_requests (
          request_id, cycle_id, authority_generation_hash, payload
        ) VALUES (
          ${reqId}, ${cycleId}, ${pinnedGenHash},
          ${JSON.stringify({
            ...makeV60EntryRequestPayload({
              requestId: reqId,
              cycleId,
              generationHash: pinnedGenHash,
              symbol: 'NVDA',
              observedAt: pastObs,
              expiresAt: pastExp,
            }),
            snapshotId: sha256('snap-pinned-chain-300'),
          })}::jsonb
        )`
        const [beforeRow] = yield* sql<{ raw: string }>`
          SELECT payload::text AS raw FROM jev_evaluation_requests WHERE request_id = ${reqId}
        `

        // Execute the complete real migration sequence 297 -> 298 -> 299 -> 300.
        yield* PgMigrator.run({ loader: migrationLoader, table: 'schema_migrations' })

        const applied = yield* sql<{ migration_id: number; name: string }>`
          SELECT migration_id::integer, name FROM schema_migrations WHERE migration_id >= 297 AND migration_id <= 300 ORDER BY migration_id
        `
        expect(applied).toEqual([
          { migration_id: 297, name: 'jev_exit_advice_v2' },
          { migration_id: 298, name: 'jev_exit_advice_recovery' },
          { migration_id: 299, name: 'v60_protocol_observe_settlement' },
          { migration_id: 300, name: 'jev_setup_policy_cutover' },
        ])
        const [state] = yield* sql<{
          generation_hash: string
          maximum: string
          effective: string
          kill_state: string
          reason: string | null
          version: number
        }>`
          SELECT generation_hash, maximum, effective, kill_state, reason, version::integer
          FROM authority_state WHERE singleton
        `
        expect(state).toEqual({
          generation_hash: pinnedGenHash,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          kill_state: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version: pinnedVersion + 1,
        })
        const [afterRow] = yield* sql<{ raw: string }>`
          SELECT payload::text AS raw FROM jev_evaluation_requests WHERE request_id = ${reqId}
        `
        expect(afterRow?.raw).toBe(beforeRow?.raw)
      }),
    )
  })
})
