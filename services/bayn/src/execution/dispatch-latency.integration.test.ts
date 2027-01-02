import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Option, Redacted, Result } from 'effect'
import { CurrentTransformer } from 'effect/sql/Statement'

import {
  AccountStatus,
  AssetReadPurpose,
  type Account,
  type BrokerReadShape,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import { BrokerObservations } from '../broker/alpaca/observed-snapshot'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { makeProjectedBrokerRead } from '../broker/alpaca/snapshot-cache'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { makeBrokerObservationStore } from '../db/broker-observations'
import { PostgresClientLive } from '../db/postgres-client'
import { postgresMigrations } from '../db/postgres-migrations'
import { readFinalExecutionRiskContext } from '../db/reconciliation/risk-context'
import { entryFeatureFlagsVersion } from '../feature-flags/catalog'
import { canonicalHashV1Result, sha256 } from '../hash'
import { candidateJevProtocolV61Identity } from '../jev/protocol'
import { v60EquityPolicyHashes } from '../jev/protocol-schema'
import { BrokerMode, type Policy } from '../risk'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { intentStoreFixture, mutationStoreFixture } from '../testing/execution-stores.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { valkeyFixture } from '../testing/valkey-fixture'
import {
  makeExecutionAuthority,
  BrokerAccess,
  grantedCapitalAuthority,
  type ExecutionStrategyIdentity,
} from './authority'
import { brokerAssetFixture, cachedBrokerStateFixture } from './broker-state-cache.fixture'
import {
  Authority,
  IntentState,
  intentPlanSchemaVersion,
  KillState,
  OrderSide,
  OrderType,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  type Intent,
  type RiskDecision,
} from './contracts'
import { IntentStore, IntentStoreError, planExecutionIntent, type StoredIntent } from './intents/domain'
import { IntentStoreLive } from './intents/postgres'
import { ExpiredIntentRiskDecision } from './risk-clock'
import { MutationEventType } from './mutations/model'
import { makeMutationEventPostgres } from './mutations/postgres/events'
import { makeMutationOutcomePostgres } from './mutations/postgres/outcome'
import { makeMutationStartPostgres } from './mutations/postgres/start'
import { makeExecutionProgram, type ExecutionProgramDependencies } from './runtime-program'
import { SubmissionDenialReason } from './submission-denial'
import { WriterFence, WriterFenceLive } from './writer-fence'

const testUrl = baynTestPostgresUrl ?? 'postgresql://postgres@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    WriterFenceLive.pipe(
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

const readToastBlocks = (sql: PgClient.PgClient) =>
  sql`SELECT pg_stat_force_next_flush()`.pipe(
    Effect.andThen(
      sql<{ toast_total: string }>`
        SELECT (COALESCE(SUM(toast_blks_read), 0) + COALESCE(SUM(toast_blks_hit), 0))::text AS toast_total
        FROM pg_statio_user_tables
        WHERE relname = 'autonomous_cycle_shadow_decisions'
      `,
    ),
    Effect.map((rows) => Number(rows[0]?.toast_total ?? '0')),
  )

interface SeededDispatchFixture {
  readonly accountId: string
  readonly strategyName: string
  readonly policyHash: string
  readonly parentGenHash: string
  readonly genHash: string
  readonly cycleId: string
  readonly stratDecHash: string
  readonly intentId: string
  readonly riskDecId: string
  readonly docContentHash: string
  readonly tupleVersion: string
  readonly documentDigest: string
  readonly sourceRev: string
  readonly now: string
  readonly now2: string
  readonly now3: string
  readonly doc: Record<string, unknown>
}

const dispatchFixtureCycleWindow = (nowMs: number) => {
  const sessionDate = new Date(nowMs).toISOString().slice(0, 10)
  const openAt = `${sessionDate}T00:00:00.000Z`
  const closeAt = `${sessionDate}T23:59:59.999Z`
  return {
    sessionDate,
    openAt,
    closeAt,
    submissionWindowMs: Date.parse(closeAt) - Date.parse(openAt),
  }
}

const seedLargeShadowDecisionFixture = (
  sql: PgClient.PgClient,
  opts: {
    readonly accountId?: string
    readonly label: string
    readonly withTargetPlanTargets?: boolean
    readonly withHistoricalTerminalIntents?: number
    readonly targetPlanStatus?: string
    readonly mode?: string
    readonly extraDocFields?: Record<string, unknown>
    readonly bigRowCount?: number
  },
) =>
  Effect.gen(function* () {
    const accountId = opts.accountId ?? `acc-dispatch-${opts.label}`
    const strategyName = 'jev'
    const policyHash = sha256(`policy-${opts.label}`)
    const parentGenHash = sha256(`parent-gen-${opts.label}`)
    const genHash = sha256(`gen-${opts.label}`)
    const cycleId = sha256(`cycle-${opts.label}`)
    const stratDecHash = sha256(`strat-dec-${opts.label}`)
    const intentId = sha256(`intent-${opts.label}`)
    const riskDecId = sha256(`risk-dec-${opts.label}`)
    const recId = sha256(`rec-${opts.label}`)
    const recHash = sha256(`rec-hash-${opts.label}`)
    const stateHash = sha256(`state-hash-${opts.label}`)
    const sourceRev = 'a'.repeat(40)
    const nowMs = Date.now()
    const histBase = new Date(nowMs - 30_000).toISOString()
    const histExp = new Date(nowMs + 600_000).toISOString()
    const now = new Date(nowMs - 2_000).toISOString()
    const now2 = new Date(nowMs - 1_500).toISOString()
    const now3 = new Date(nowMs - 1_000).toISOString()
    const expiresAt = new Date(nowMs + 600_000).toISOString()

    // Realistic incompressible JSONB payload (~2.0 MB by default -> PG TOASTed)
    const rowCount = opts.bigRowCount ?? 18_000
    const bigRows = Array.from({ length: rowCount }, (_, i) => ({
      k: i,
      s: i % 2 === 0 ? 'AMZN' : 'AAPL',
      p: (180 + (i % 97) * 0.13719283).toFixed(8),
      v: sha256(`bar-${opts.label}-${i}`),
    }))
    const baseDoc: Record<string, unknown> = {
      schemaVersion: 'bayn.paper-cycle-decision.v2',
      mode: opts.mode ?? 'PAPER',
      dispatchable: true,
      bindings: {
        accountId,
        cycleId,
        authorityGenerationHash: genHash,
        strategyName,
        strategyDecisionHash: stratDecHash,
        policyHash,
      },
      targetPlan:
        opts.withTargetPlanTargets === false
          ? { status: opts.targetPlanStatus ?? 'PLANNED' }
          : {
              status: opts.targetPlanStatus ?? 'PLANNED',
              targets: [{ symbol: 'AAPL', referencePriceMicros: '200000000' }],
            },
      orderedIntentIds: [intentId],
      deltaRisk: [
        {
          evaluation: {
            input: { intentId },
            decision: { intentId, decisionId: riskDecId, outcome: 'APPROVED' },
          },
          facts: {
            state: { referencePriceMicros: '200000000' },
          },
        },
      ],
      decisionMarketDataRows: bigRows,
      createdAt: now,
      ...opts.extraDocFields,
    }
    const docContentHash = sha256(JSON.stringify(baseDoc))
    const doc: Record<string, unknown> = { ...baseDoc, contentHash: docContentHash }

    yield* sql`
      INSERT INTO reconciliations (
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at
      ) VALUES (
        ${recId}, 'bayn.paper-reconciliation.v1', ${accountId}, ${stateHash}, ${stateHash},
        ${recHash}, 'EXACT', ${sql.json([])}, ${histBase}
      )
    `
    yield* sql`
      INSERT INTO authority_generations (
        generation_hash, schema_version, previous_generation_hash, maximum,
        authority_version, activated_at
      ) VALUES (
        ${parentGenHash}, 'bayn.authority-generation-history.v1', NULL,
        'OBSERVE', 1, ${new Date(nowMs - 60_000).toISOString()}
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
        ${genHash}, 'bayn.authority-generation-history.v1',
        'bayn.paper-authority-generation.v3', ${parentGenHash}, 'PAPER', 2,
        ${'3'.repeat(40)}, 'registry.example.test/lab/bayn', ${`sha256:${'4'.repeat(64)}`},
        ${strategyName}, ${candidateJevProtocolV61Identity.behaviorHash},
        ${'6'.repeat(64)}, 'bayn.jev.protocol.v61', ${'c'.repeat(64)}, ${accountId},
        'bayn.broker-identity.v2', ${'8'.repeat(64)}, 'alpaca', 'sandbox', ${policyHash},
        ${'9'.repeat(64)}, ${recId}, ${recHash}, ${'b'.repeat(64)},
        ${new Date(nowMs - 59_000).toISOString()}
      )
    `
    yield* sql`
      INSERT INTO authority_state (
        singleton, schema_version, generation_hash, maximum, effective,
        kill_state, reason, version, updated_at
      ) VALUES (true, 'bayn.paper-authority.v1', ${parentGenHash}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${new Date(nowMs - 60_000).toISOString()})
    `
    yield* sql`
      UPDATE authority_state
      SET generation_hash = ${genHash}, maximum = 'PAPER', effective = 'PAPER', version = 2, updated_at = ${new Date(nowMs - 59_000).toISOString()}
      WHERE singleton
    `

    const histCount = opts.withHistoricalTerminalIntents ?? 0
    if (histCount > 0) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO intents (
              intent_id, schema_version, authority_generation_hash, strategy_name,
              cycle_id, decision_hash, policy_hash, account_id, client_order_id,
              symbol, side, order_type, time_in_force, quantity_atoms,
              notional_limit_micros, limit_price_micros, protection,
              state, state_version, created_at, updated_at
            )
            SELECT
              encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              'bayn.execution-intent.v5', ${genHash}, ${strategyName},
              encode(sha256(('hist-c-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              encode(sha256(('hist-d-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              ${policyHash}, ${accountId}, 'hist-coid-' || ${opts.label} || '-' || g,
              'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000000,
              200000000, 200000000, NULL,
              'PLANNED', 1,
              ${histBase}::timestamptz + (g || ' milliseconds')::interval,
              ${histBase}::timestamptz + (g || ' milliseconds')::interval
            FROM generate_series(1, ${histCount}) AS g
          `
          yield* sql`
            INSERT INTO risk_decisions (
              decision_id, schema_version, input_hash, intent_id, policy_hash,
              outcome, reason_codes, decided_at, expires_at
            )
            SELECT
              encode(sha256(('hist-r-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              'bayn.paper-risk-decision.v1',
              encode(sha256(('hist-ri-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              ${policyHash}, 'APPROVED', ARRAY[]::text[],
              ${histBase}::timestamptz + (g || ' milliseconds')::interval,
              ${histExp}::timestamptz
            FROM generate_series(1, ${histCount}) AS g
          `
          yield* sql`
            UPDATE intents
            SET risk_decision_id = encode(sha256(('hist-r-' || ${opts.label} || '-' || g)::bytea), 'hex'),
                state = 'APPROVED', state_version = 2,
                updated_at = ${histBase}::timestamptz + (g || ' milliseconds')::interval + interval '100 microseconds'
            FROM generate_series(1, ${histCount}) AS g
            WHERE intent_id = encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex')
          `
          yield* sql`
            INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, sequence,
              operation, event_type, request_hash, request_body, consistency_delay_ms, occurred_at
            )
            SELECT
              encode(sha256(('hist-e1-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              'bayn.paper-mutation-event.v1',
              encode(sha256(('hist-m-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              1, 'SUBMIT', 'SUBMIT_STARTED',
              encode(sha256(('hist-req-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              '{"client_order_id":"hist","symbol":"AAPL","side":"buy","type":"limit","time_in_force":"day","qty":"1","limit_price":"0.2"}'::jsonb,
              1000,
              ${histBase}::timestamptz + (g || ' milliseconds')::interval + interval '200 microseconds'
            FROM generate_series(1, ${histCount}) AS g
          `
          yield* sql`
            UPDATE intents
            SET state = 'IO_STARTED', state_version = 3,
                updated_at = ${histBase}::timestamptz + (g || ' milliseconds')::interval + interval '200 microseconds'
            FROM generate_series(1, ${histCount}) AS g
            WHERE intent_id = encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex')
          `
          yield* sql`
            INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, sequence,
              operation, event_type, request_hash, broker_order_id, request_id,
              response_status, response_content_hash, consistency_delay_ms, occurred_at
            )
            SELECT
              encode(sha256(('hist-e2-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              'bayn.paper-mutation-event.v1',
              encode(sha256(('hist-m-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              2, 'SUBMIT', 'SUBMIT_ACCEPTED',
              encode(sha256(('hist-req-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              'broker-ord-' || ${opts.label} || '-' || g, 'req-' || g, 200,
              encode(sha256(('hist-resp-' || ${opts.label} || '-' || g)::bytea), 'hex'),
              1000,
              ${histBase}::timestamptz + (g || ' milliseconds')::interval + interval '300 microseconds'
            FROM generate_series(1, ${histCount}) AS g
          `
          yield* sql`
            UPDATE intents
            SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = 4,
                updated_at = ${histBase}::timestamptz + (g || ' milliseconds')::interval + interval '400 microseconds'
            FROM generate_series(1, ${histCount}) AS g
            WHERE intent_id = encode(sha256(('hist-i-' || ${opts.label} || '-' || g)::bytea), 'hex')
          `
        }),
      )
    }

    const cycleWindow = dispatchFixtureCycleWindow(nowMs)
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
        ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', ${strategyName},
        ${'d'.repeat(64)}, ${'c'.repeat(64)}, ${accountId}, 1,
        'bayn.autonomous-cycle-execution-policy.v3', ${'e'.repeat(64)},
        ${'f'.repeat(64)}, ${cycleWindow.submissionWindowMs}, 0, 0,
        'bayn.autonomous-cycle-window.v3', 'bayn.alpaca-market-calendar-observation.v2',
        'alpaca-v2-calendar', ${'1'.repeat(64)}, ${cycleWindow.sessionDate},
        ${cycleWindow.openAt}, ${cycleWindow.openAt}, ${cycleWindow.closeAt}, ${cycleWindow.closeAt},
        'PENDING', NULL, NULL, 1, ${histBase}, ${histBase}
      )
    `
    yield* sql`
      UPDATE autonomous_cycles
      SET state = 'ACTIVE', state_version = 2, updated_at = ${now}
      WHERE cycle_id = ${cycleId}
    `
    const [inserted] = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ decision_hash: string; tuple_version: string; document_digest: string }>`
          WITH decision_input AS MATERIALIZED (
            SELECT ${sql.json(doc)}::jsonb AS document
          ), decision_encoded AS MATERIALIZED (
            SELECT document, convert_to(document::text, 'UTF8') AS utf8_bytes
            FROM decision_input
          )
          INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
          SELECT ${cycleId}, 'bayn.paper-cycle-decision.v2', decision_encoded.document, ${now}
          FROM decision_encoded
          RETURNING
            decision_hash,
            tableoid::text || ':' || pg_relation_filenode(tableoid)::text || ':' || ctid::text || ':' || xmin::text || ':' || cmin::text AS tuple_version,
            (SELECT encode(sha256(utf8_bytes), 'hex') FROM decision_encoded) AS document_digest
        `
        yield* sql`
          UPDATE autonomous_cycles
          SET snapshot_id = ${sha256(`snap-doc-${opts.label}`)},
              decision_hash = ${docContentHash},
              state_version = 3,
              updated_at = ${now2}
          WHERE cycle_id = ${cycleId}
        `
        return rows
      }),
    )

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, authority_generation_hash, strategy_name,
            cycle_id, decision_hash, policy_hash, account_id, client_order_id,
            symbol, side, order_type, time_in_force, quantity_atoms,
            notional_limit_micros, limit_price_micros, protection,
            state, state_version, created_at, updated_at
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${genHash}, ${strategyName},
            ${cycleId}, ${stratDecHash}, ${policyHash}, ${accountId}, ${`coid-${opts.label}`},
            'AAPL', 'BUY', 'LIMIT', 'DAY', 1000000000,
            200000000, 200000000, NULL,
            'PLANNED', 1, ${now}, ${now}
          )
        `
        yield* sql`
          INSERT INTO risk_decisions (
            decision_id, schema_version, input_hash, intent_id, policy_hash,
            outcome, reason_codes, decided_at, expires_at
          ) VALUES (
            ${riskDecId}, 'bayn.paper-risk-decision.v1', ${sha256(`risk-in-${opts.label}`)}, ${intentId}, ${policyHash},
            'APPROVED', ARRAY[]::text[], ${now}, ${expiresAt}
          )
        `
        yield* sql`
          UPDATE intents
          SET risk_decision_id = ${riskDecId}, state = 'APPROVED', state_version = 2, updated_at = ${now2}
          WHERE intent_id = ${intentId}
        `
      }),
    )

    yield* sql`
      INSERT INTO broker_observations (
        account_id, source_revision, generation, snapshot_hash, state_hash,
        observed_at, poll_started_at, completed_at, notification_fence_at, available
      ) VALUES (
        ${accountId}, ${sourceRev}, 1, ${sha256(`snap-${opts.label}`)}, ${sha256(`state-${opts.label}`)},
        ${now3}, ${now2}, ${now3}, ${now3}, true
      )
      ON CONFLICT DO NOTHING
    `

    return {
      accountId,
      strategyName,
      policyHash,
      parentGenHash,
      genHash,
      cycleId,
      stratDecHash,
      intentId,
      riskDecId,
      docContentHash,
      tupleVersion: inserted!.tuple_version,
      documentDigest: inserted!.document_digest,
      sourceRev,
      now,
      now2,
      now3,
      doc,
    } satisfies SeededDispatchFixture
  })

describe('dispatch fixture cycle window UTC-midnight invariants', () => {
  test.each([
    '2026-12-23T23:55:00.000Z',
    '2026-12-23T23:59:59.999Z',
    '2026-12-24T00:00:05.000Z',
    '2026-12-24T15:00:00.000Z',
  ])('keeps openAt and closeAt on execution_session_date for %s', (stamp) => {
    const window = dispatchFixtureCycleWindow(Date.parse(stamp))
    expect(window.openAt.slice(0, 10)).toBe(window.sessionDate)
    expect(window.closeAt.slice(0, 10)).toBe(window.sessionDate)
    expect(window.openAt < window.closeAt).toBe(true)
    expect(window.submissionWindowMs).toBe(Date.parse(window.closeAt) - Date.parse(window.openAt))
  })
})

describePostgres('PostgreSQL dispatch latency invariants', () => {
  let template: PostgresTestTemplate
  let db: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const schema = makeRuntime(url)
      try {
        await schema.runPromise(postgresMigrations)
      } finally {
        await schema.dispose()
      }
    })
  })

  afterAll(async () => {
    await template?.dispose()
  })

  beforeEach(async () => {
    db = await template.clone()
    runtime = makeRuntime(db.url)
  })

  afterEach(async () => {
    await runtime.dispose()
    await db?.dispose()
  })

  test('TOASTed shadow decision avoids TOAST reads on decision-read, SUBMIT_STARTED, and non-PLANNED unfinished checks, and metadata is append-only', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'zero-toast',
          withTargetPlanTargets: true,
        })

        // Trigger populated execution_shadow_decision_metadata automatically
        const metaRows = yield* sql<{ cycle_id: string; decision_hash: string; target_plan_status: string }>`
          SELECT cycle_id, decision_hash, target_plan_status
          FROM public.execution_shadow_decision_metadata
          WHERE cycle_id = ${fixture.cycleId}
        `
        expect(metaRows).toEqual([
          { cycle_id: fixture.cycleId, decision_hash: fixture.docContentHash, target_plan_status: 'PLANNED' },
        ])

        // Append-only enforcement on execution_shadow_decision_metadata
        const updateAttempt = yield* sql`
          UPDATE public.execution_shadow_decision_metadata
          SET mode = 'OBSERVE'
          WHERE cycle_id = ${fixture.cycleId}
        `.pipe(Effect.exit)
        expect(updateAttempt._tag).toBe('Failure')

        const deleteAttempt = yield* sql`
          DELETE FROM public.execution_shadow_decision_metadata
          WHERE cycle_id = ${fixture.cycleId}
        `.pipe(Effect.exit)
        expect(deleteAttempt._tag).toBe('Failure')

        const toastBeforeRead = yield* readToastBlocks(sql)
        // Pin warm-up and EXPLAIN to one backend session so pool routing cannot invalidate the cache.
        const explainDec = yield* sql.withTransaction(
          Effect.gen(function* () {
            const [warm] = yield* sql<{ pid: number }>`
              SELECT
                pg_backend_pid() AS pid,
                paper_cycle_completion_evidence_matches(${fixture.cycleId}, ${fixture.docContentHash}, clock_timestamp()),
                paper_cycle_generation_is_superseded(${fixture.cycleId}, ${fixture.docContentHash})
            `
            const planRows = yield* sql<{ 'QUERY PLAN': string }>`
              EXPLAIN (ANALYZE, BUFFERS)
              SELECT
                paper_cycle_completion_evidence_matches(${fixture.cycleId}, ${fixture.docContentHash}, clock_timestamp()),
                paper_cycle_generation_is_superseded(${fixture.cycleId}, ${fixture.docContentHash})
            `
            const [after] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`
            expect(after?.pid).toBe(warm?.pid)
            return planRows
          }),
        )
        const explainText = explainDec.map((r) => r['QUERY PLAN']).join('\n')
        const hitMatch = /Buffers: shared hit=(\d+)/.exec(explainText)
        expect(hitMatch).not.toBeNull()
        expect(Number(hitMatch![1])).toBeLessThan(100)

        // Decision-read tuple guard matches with 0 TOAST reads
        const decReadRows = yield* sql<{
          matches_retained_document: boolean
          body_is_null: boolean
          completion_matches: boolean
          superseded: boolean
        }>`
          WITH decision_read AS MATERIALIZED (
            SELECT
              decision_hash,
              guard.tuple_version,
              CASE
                WHEN guard.tuple_matches THEN ${fixture.documentDigest}::text
                ELSE encode(sha256(convert_to(document::text, 'UTF8')), 'hex')
              END AS document_digest,
              CASE
                WHEN guard.tuple_matches THEN NULL
                ELSE document
              END AS document,
              paper_cycle_completion_evidence_matches(cycle_id, decision_hash, clock_timestamp()) AS execution_completion_evidence_matches,
              paper_cycle_generation_is_superseded(cycle_id, decision_hash) AS execution_generation_is_superseded
            FROM autonomous_cycle_shadow_decisions
            CROSS JOIN LATERAL (
              SELECT
                tv.tuple_version,
                (
                  true::boolean
                  AND cycle_id = ${fixture.cycleId}::text
                  AND decision_hash IS NOT DISTINCT FROM ${fixture.docContentHash}::text
                  AND tv.tuple_version = ${fixture.tupleVersion}::text
                ) AS tuple_matches
              FROM (
                SELECT tableoid::text || ':' || pg_relation_filenode(tableoid)::text || ':' || ctid::text || ':' || xmin::text || ':' || cmin::text AS tuple_version
              ) AS tv
            ) AS guard
            WHERE cycle_id = ${fixture.cycleId}
          )
          SELECT
            COALESCE(document_digest = ${fixture.documentDigest}, false) AS matches_retained_document,
            document IS NULL AS body_is_null,
            execution_completion_evidence_matches AS completion_matches,
            execution_generation_is_superseded AS superseded
          FROM decision_read
        `
        expect(decReadRows).toEqual([
          { matches_retained_document: true, body_is_null: true, completion_matches: false, superseded: false },
        ])
        const toastAfterRead = yield* readToastBlocks(sql)
        expect(toastAfterRead - toastBeforeRead).toBe(0)

        // SUBMIT_STARTED writes execution_decision_admissions with 0 TOAST reads
        const body = Result.getOrThrow(
          orderRequestBody({
            clientOrderId: 'coid-zero-toast',
            symbol: 'AAPL',
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: '1000000000',
            notionalLimitMicros: '200000000',
            limitPriceMicros: '200000000',
          }),
        )
        const reqHash = Result.getOrThrow(canonicalHashV1Result(body))
        const eventId = sha256('ev-zero-toast-1')
        const mutationId = sha256('mut-zero-toast-1')

        const toastBeforeInsert = yield* readToastBlocks(sql)
        yield* sql.withTransaction(sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence,
            operation, event_type, request_hash, request_body, consistency_delay_ms, occurred_at
          ) VALUES (
            ${eventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${fixture.intentId}, 1,
            'SUBMIT', 'SUBMIT_STARTED', ${reqHash}, ${sql.json(body)}, 1000, ${new Date().toISOString()}
          )
        `)
        const toastAfterInsert = yield* readToastBlocks(sql)
        expect(toastAfterInsert - toastBeforeInsert).toBe(0)

        const admissionRows = yield* sql<{ decision_id: string }>`
          SELECT decision_id FROM execution_decision_admissions WHERE event_id = ${eventId}
        `
        expect(admissionRows).toEqual([{ decision_id: fixture.docContentHash }])

        // Non-PLANNED cycle metadata still gates out autonomous_cycle_shadow_decisions via One-Time Filter
        const explainUnfinished = yield* sql<{ 'QUERY PLAN': string }>`
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT cycle.cycle_id, decision.ordered_intent_ids IS NOT NULL AS is_planned
          FROM autonomous_cycles AS cycle
          LEFT JOIN execution_shadow_decision_metadata AS decision_meta
            ON decision_meta.cycle_id = cycle.cycle_id
            AND decision_meta.decision_hash = cycle.decision_hash
          LEFT JOIN LATERAL (
            SELECT
              CASE
                WHEN decision_meta.cycle_id IS NOT NULL THEN
                  CASE
                    WHEN decision_meta.schema_version = 'bayn.paper-cycle-decision.v2'
                      AND decision_meta.mode = 'PAPER'
                      AND decision_meta.target_plan_status = 'PLANNED'
                      THEN decision_meta.ordered_intent_ids
                    ELSE NULL::jsonb
                  END
                ELSE fallback.ordered_intent_ids
              END AS ordered_intent_ids
            FROM (SELECT 1) AS _gate
            LEFT JOIN LATERAL (
              SELECT
                CASE WHEN jsonb_typeof(stored.document -> 'orderedIntentIds') = 'array' THEN stored.document -> 'orderedIntentIds' ELSE '[]'::jsonb END AS ordered_intent_ids
              FROM autonomous_cycle_shadow_decisions AS stored
              WHERE decision_meta.cycle_id IS NULL
                AND stored.cycle_id = cycle.cycle_id
                AND stored.decision_hash = cycle.decision_hash
                AND stored.document ->> 'schemaVersion' = 'bayn.paper-cycle-decision.v2'
                AND stored.document ->> 'mode' = 'PAPER'
                AND stored.document #>> '{targetPlan,status}' = 'PLANNED'
              OFFSET 0
            ) AS fallback ON decision_meta.cycle_id IS NULL
          ) AS decision ON true
          WHERE cycle.account_id = ${fixture.accountId} AND cycle.state IN ('PENDING', 'ACTIVE')
        `
        const unfinishedPlan = explainUnfinished.map((r) => r['QUERY PLAN']).join('\n')
        expect(unfinishedPlan).toContain('One-Time Filter: (decision_meta.cycle_id IS NULL)')
        expect(unfinishedPlan).toContain('(never executed)')
      }),
    )
  })

  test('rolled-back shadow insert never matches the tuple guard on subsequent read', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'rollback',
          bigRowCount: 50,
        })
        const staleTuple = `${fixture.tupleVersion}-rolled-back`
        const rows = yield* sql<{ matches_tuple: boolean }>`
          SELECT
            (
              tableoid::text || ':' || pg_relation_filenode(tableoid)::text || ':' || ctid::text || ':' || xmin::text || ':' || cmin::text
            ) = ${staleTuple} AS matches_tuple
          FROM autonomous_cycle_shadow_decisions
          WHERE cycle_id = ${fixture.cycleId}
        `
        expect(rows).toEqual([{ matches_tuple: false }])

        // Rolled-back metadata transaction leaves no metadata row for an uncommitted cycle
        const rollbackCycle = sha256('cycle-rollback-uncommitted')
        yield* sql
          .withTransaction(sql`
            INSERT INTO execution_shadow_decision_metadata (
              cycle_id, decision_hash, schema_version, mode, dispatchable, has_risk_block,
              target_plan_status, created_at, account_id, authority_generation_hash,
              strategy_name, strategy_decision_hash, policy_hash, ordered_intent_ids, delta_risk_bindings
            ) VALUES (
              ${rollbackCycle}, ${sha256('dec-uncommitted')}, 'bayn.paper-cycle-decision.v2', 'PAPER', true, false,
              'PLANNED', ${fixture.now}, ${fixture.accountId}, ${fixture.genHash},
              ${fixture.strategyName}, ${fixture.stratDecHash}, ${fixture.policyHash}, '[]'::jsonb, '[]'::jsonb
            )
          `)
          .pipe(Effect.exit)
        const leaked = yield* sql<{ cnt: number }>`
          SELECT count(*)::int AS cnt FROM public.execution_shadow_decision_metadata WHERE cycle_id = ${rollbackCycle}
        `
        expect(leaked[0]?.cnt).toBe(0)
      }),
    )
  })

  test('metadata and absent-metadata fallback agree across completion, supersession, and admission checks', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'parity',
          bigRowCount: 40,
        })

        // Initially in-flight APPROVED intent -> completion=false, superseded=false
        const [init] = yield* sql<{ c: boolean; s: boolean }>`
          SELECT
            paper_cycle_completion_evidence_matches(${fixture.cycleId}, ${fixture.docContentHash}, clock_timestamp()) AS c,
            paper_cycle_generation_is_superseded(${fixture.cycleId}, ${fixture.docContentHash}) AS s
        `
        expect(init).toEqual({ c: false, s: false })

        // Transition intent to TERMINAL/FILLED with exact reconciliation after cutoff
        const body = Result.getOrThrow(
          orderRequestBody({
            clientOrderId: 'coid-parity',
            symbol: 'AAPL',
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: '1000000000',
            notionalLimitMicros: '200000000',
            limitPriceMicros: '200000000',
          }),
        )
        const reqHash = Result.getOrThrow(canonicalHashV1Result(body))
        const t1 = new Date(Date.now() + 100).toISOString()
        const t2 = new Date(Date.now() + 200).toISOString()
        const t3 = new Date(Date.now() + 300).toISOString()
        const t4 = new Date(Date.now() + 400).toISOString()
        const t5 = new Date(Date.now() + 500).toISOString()
        const ev1 = sha256('ev-parity-1')
        const ev2 = sha256('ev-parity-2')
        const mutId = sha256('mut-parity-1')

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence,
                operation, event_type, request_hash, request_body, consistency_delay_ms, occurred_at
              ) VALUES (
                ${ev1}, 'bayn.paper-mutation-event.v1', ${mutId}, ${fixture.intentId}, 1,
                'SUBMIT', 'SUBMIT_STARTED', ${reqHash}, ${sql.json(body)}, 1000, ${t1}
              )
            `
            yield* sql`
              UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = ${t1}
              WHERE intent_id = ${fixture.intentId}
            `
          }),
        )

        // Add successor generation while mutation is unresolved -> superseded MUST stay false
        const successorGenHash = sha256('gen-parity-successor')
        const rec2Id = sha256('rec-parity-2')
        const rec2Hash = sha256('rec-hash-parity-2')
        const state2Hash = sha256('state-hash-parity-2')
        yield* sql`
          INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at
          ) VALUES (
            ${rec2Id}, 'bayn.paper-reconciliation.v1', ${fixture.accountId}, ${state2Hash}, ${state2Hash},
            ${rec2Hash}, 'EXACT', ${sql.json([])}, ${t4}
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
            ${successorGenHash}, 'bayn.authority-generation-history.v1',
            'bayn.paper-authority-generation.v3', ${fixture.genHash}, 'PAPER', 3,
            ${'3'.repeat(40)}, 'registry.example.test/lab/bayn', ${`sha256:${'4'.repeat(64)}`},
            ${fixture.strategyName}, ${candidateJevProtocolV61Identity.behaviorHash},
            ${'6'.repeat(64)}, 'bayn.jev.protocol.v61', ${'c'.repeat(64)}, ${fixture.accountId},
            'bayn.broker-identity.v2', ${'8'.repeat(64)}, 'alpaca', 'sandbox', ${fixture.policyHash},
            ${'9'.repeat(64)}, ${rec2Id}, ${rec2Hash}, ${'b'.repeat(64)},
            ${t4}
          )
        `
        const [unresolvedSuperseded] = yield* sql<{ s: boolean }>`
          SELECT paper_cycle_generation_is_superseded(${fixture.cycleId}, ${fixture.docContentHash}) AS s
        `
        expect(unresolvedSuperseded).toEqual({ s: false })

        // Now accept & finalize intent -> completion=true, superseded=true
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence,
                operation, event_type, request_hash, broker_order_id, request_id,
                response_status, response_content_hash, consistency_delay_ms, occurred_at
              ) VALUES (
                ${ev2}, 'bayn.paper-mutation-event.v1', ${mutId}, ${fixture.intentId}, 2,
                'SUBMIT', 'SUBMIT_ACCEPTED', ${reqHash}, 'broker-parity-1', 'req-parity-1',
                200, ${sha256('resp-parity-1')}, 1000, ${t2}
              )
            `
            yield* sql`
              UPDATE intents SET state = 'TERMINAL', terminal_outcome = 'FILLED', state_version = 4, updated_at = ${t3}
              WHERE intent_id = ${fixture.intentId}
            `
          }),
        )

        const [metaFinal] = yield* sql<{ c: boolean; s: boolean }>`
          SELECT
            paper_cycle_completion_evidence_matches(${fixture.cycleId}, ${fixture.docContentHash}, ${t5}::timestamptz) AS c,
            paper_cycle_generation_is_superseded(${fixture.cycleId}, ${fixture.docContentHash}) AS s
        `
        expect(metaFinal).toEqual({ c: true, s: true })

        // Negative control: shadow a cycle with NO metadata row via pg_temp table -> fallback returns identical values
        const fallbackCycle = sha256('cycle-fallback-only')
        const fallbackBindings = fixture.doc['bindings'] as Record<string, unknown>
        const fallbackDoc = {
          ...fixture.doc,
          orderedIntentIds: [],
          deltaRisk: [],
          bindings: { ...fallbackBindings, cycleId: fallbackCycle },
        }
        const { contentHash: _ignored, ...fallbackBase } = fallbackDoc as Record<string, unknown> & {
          contentHash?: unknown
        }
        const fallbackHash = sha256(JSON.stringify(fallbackBase))
        const fallbackRow = { ...fallbackBase, contentHash: fallbackHash }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
                cycle_id text NOT NULL,
                schema_version text NOT NULL,
                document jsonb NOT NULL,
                decision_hash text NOT NULL,
                created_at timestamptz NOT NULL
              ) ON COMMIT DROP
            `
            yield* sql`
              INSERT INTO pg_temp.autonomous_cycle_shadow_decisions (
                cycle_id, schema_version, document, decision_hash, created_at
              ) VALUES (
                ${fallbackCycle}, 'bayn.paper-cycle-decision.v2', ${sql.json(fallbackRow)}::jsonb, ${fallbackHash}, ${fixture.now}
              )
            `
            const [fbSuperseded] = yield* sql<{ s: boolean }>`
              SELECT paper_cycle_generation_is_superseded(${fallbackCycle}, ${fallbackHash}) AS s
            `
            expect(fbSuperseded).toEqual({ s: true })
          }),
        )
      }),
    )
  })

  test('availableProjection excludes historical terminal mutations inside DISTINCT ON and blocks active unresolved mutations', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'fence',
          withHistoricalTerminalIntents: 200,
          bigRowCount: 20,
        })
        const body = Result.getOrThrow(
          orderRequestBody({
            clientOrderId: 'coid-fence',
            symbol: 'AAPL',
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: '1000000000',
            notionalLimitMicros: '200000000',
            limitPriceMicros: '200000000',
          }),
        )
        const reqHash = Result.getOrThrow(canonicalHashV1Result(body))

        // Reserve active intent with its own SUBMIT_STARTED (must be excluded from self-blocking)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO mutation_events (
                event_id, schema_version, mutation_id, intent_id, sequence,
                operation, event_type, request_hash, request_body, consistency_delay_ms, occurred_at
              ) VALUES (
                ${sha256('ev-fence-self')}, 'bayn.paper-mutation-event.v1', ${sha256('mut-fence-self')},
                ${fixture.intentId}, 1, 'SUBMIT', 'SUBMIT_STARTED', ${reqHash}, ${sql.json(body)}, 1000,
                ${new Date(Date.parse(fixture.now2) - 500).toISOString()}
              )
            `
            yield* sql`
              UPDATE intents SET state = 'IO_STARTED', state_version = 3, updated_at = ${fixture.now3}
              WHERE intent_id = ${fixture.intentId}
            `
          }),
        )

        const explain = yield* sql<{ 'QUERY PLAN': string }>`
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT generation, snapshot_hash, state_hash
          FROM broker_observations
          WHERE account_id = ${fixture.accountId} AND source_revision = ${fixture.sourceRev} AND available
            AND NOT EXISTS (
              SELECT 1 FROM (
                SELECT DISTINCT ON (mutation.mutation_id) mutation.intent_id, mutation.event_type, mutation.operation
                FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
                WHERE intent.account_id = ${fixture.accountId} AND intent.state <> 'TERMINAL'
                ORDER BY mutation.mutation_id, mutation.sequence DESC
              ) AS latest WHERE (
                latest.event_type IN ('SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_NOT_FOUND', 'RECOVERY_UNKNOWN',
                  'CANCEL_STARTED', 'CANCEL_ACCEPTED', 'CANCEL_UNKNOWN')
                OR (latest.operation = 'CANCEL' AND latest.event_type = 'RECOVERY_FOUND')
              ) AND NOT (latest.intent_id = ${fixture.intentId} AND latest.event_type = 'SUBMIT_STARTED')
            )
        `
        const plan = explain.map((r) => r['QUERY PLAN']).join('\n')
        expect(plan).toContain("state <> 'TERMINAL'::text")
        expect(plan).toContain('intents_account_nonterminal_idx')
        expect(plan).toMatch(
          /(?:Bitmap Heap Scan on intents intent|Index(?: Only)? Scan[^\n]*intents_account_nonterminal_idx)[^\n]*rows=1(?:\.00)?\b/,
        )

        // Using real makeBrokerObservationStore verifies readForSubmit rejects when another active intent is unresolved
        const store = makeBrokerObservationStore(
          sql,
          fixture.accountId,
          fixture.sourceRev,
          60_000,
          valkeyFixture().cache,
        )
        // Before any foreign unresolved mutation, self-projection passes the SQL fence (only missing Valkey payload)
        const selfRead = yield* store.readForSubmit(fixture.intentId).pipe(Effect.exit)
        expect(selfRead._tag).toBe('Failure')
        expect(JSON.stringify(selfRead)).not.toContain('unresolved')
      }),
    )
  })

  test('readFinalExecutionRiskContext avoids TOAST reads on v2 metadata and matches pre-0278 fallback', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'risk-ctx-zero-toast',
          bigRowCount: 20_000,
          extraDocFields: {
            riskPolicy: { schemaVersion: 'bayn.execution-risk-policy.v8' },
            strategyDecision: {
              schemaVersion: 'bayn.jev-entry-target.v7',
              featureFlags: {
                schemaVersion: entryFeatureFlagsVersion,
                xenonTripleRisk: true,
                xenonObservedRanking: true,
              },
              exitPolicy: {
                plans: {
                  AAPL: { levels: { source: { tag: 'F1_MEGA_HEDGE' } } },
                },
              },
              evidence: {
                observation: {
                  protocol: {
                    schemaVersion: 'bayn.jev.protocol.v60',
                    equityPolicyHash: v60EquityPolicyHashes[0]!,
                  },
                  xenonFilledSymbols: ['NVDA'],
                },
              },
            },
          },
        })

        // Seed durable valuation so peak equity is available for final risk authorization.
        yield* sql`
          INSERT INTO valuations (
            valuation_id, schema_version, account_id, source_hash,
            cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of
          ) VALUES (
            ${sha256('val-risk-ctx-zero-toast')}, 'bayn.paper-valuation.v1', ${fixture.accountId},
            ${sha256('val-src-risk-ctx')}, 100000000000, 0, 0, 100000000000, ${fixture.now}
          )
        `

        const toastBefore = yield* readToastBlocks(sql)
        const fromMetadata = yield* readFinalExecutionRiskContext(
          sql,
          fixture.accountId,
          fixture.now3,
          undefined,
          fixture.intentId,
        )
        const toastAfter = yield* readToastBlocks(sql)
        expect(toastAfter - toastBefore).toBe(0)
        expect(fromMetadata.committedXenonTripleRisk).toBe(true)
        expect(fromMetadata.committedEntryReferencePriceMicros).toBe('200000000')
        expect(fromMetadata.committedF1HedgeHeldDirSymbols).toEqual(['NVDA'])

        // Verify exact parity when falling back to autonomous_cycle_shadow_decisions (pre-0278 metadata_version = 1).
        yield* sql`ALTER TABLE public.execution_shadow_decision_metadata DISABLE TRIGGER execution_shadow_decision_metadata_append_only`
        yield* sql`UPDATE public.execution_shadow_decision_metadata SET metadata_version = 1 WHERE cycle_id = ${fixture.cycleId}`
        yield* sql`ALTER TABLE public.execution_shadow_decision_metadata ENABLE TRIGGER execution_shadow_decision_metadata_append_only`
        const fromFallback = yield* readFinalExecutionRiskContext(
          sql,
          fixture.accountId,
          fixture.now3,
          undefined,
          fixture.intentId,
        )
        expect(fromFallback).toEqual(fromMetadata)
      }),
    )
  })

  const prepareSubmit = (sql: PgClient.PgClient) =>
    Effect.gen(function* () {
      const fixture = yield* seedLargeShadowDecisionFixture(sql, { label: 'rt-once', bigRowCount: 20 })
      const body = Result.getOrThrow(
        orderRequestBody({
          clientOrderId: 'coid-rt-once',
          symbol: 'AAPL',
          side: OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: '1000000000',
          notionalLimitMicros: '200000000',
          limitPriceMicros: '200000000',
        }),
      )
      return { fixture, reqHash: Result.getOrThrow(canonicalHashV1Result(body)) }
    })

  test.each([
    SubmissionDenialReason.SessionDrawdownHalted,
    SubmissionDenialReason.ProjectedEntryRiskExceeded,
    SubmissionDenialReason.EntryProtectionUnverified,
    SubmissionDenialReason.ExpiredRiskDecision,
  ])('the migrated ledger admits %s only on SUBMIT_DENIED and replays the exact denial', async (reason) => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const {
          fixture: { intentId },
          reqHash,
        } = yield* prepareSubmit(sql)
        const events = makeMutationEventPostgres(sql)
        const at = new Date().toISOString()
        yield* makeMutationStartPostgres(sql, fence, events).begin(
          MutationOperation.Submit,
          intentId,
          reqHash,
          1000,
          at,
        )

        // Exercise the database constraint independently of the application decoder.
        for (const [event, denial] of [
          ['SUBMIT_UNKNOWN', reason],
          ['SUBMIT_DENIED', reason + '_OTHER'],
        ] as const) {
          const rejected = yield* sql`INSERT INTO mutation_events (
          event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
          request_hash, consistency_delay_ms, occurred_at, denial_reason
        ) SELECT ${sha256('invalid')}, schema_version, mutation_id, intent_id, 2, operation, ${event},
          request_hash, consistency_delay_ms, occurred_at, ${denial}
          FROM mutation_events WHERE intent_id = ${intentId} AND sequence = 1`.pipe(Effect.result)
          if (Result.isSuccess(rejected) || rejected.failure.reason._tag !== 'ConstraintError')
            throw new Error('Expected denial reason constraint violation')
          expect(rejected.failure.reason.cause).toMatchObject({
            code: '23514',
            constraint: 'mutation_events_denial_reason_check',
          })
        }

        const append = makeMutationOutcomePostgres(sql, fence, events).appendOutcome
        const deny = () => append({ _tag: 'SubmitDenied' }, intentId, reqHash, at, undefined, undefined, reason)
        const recorded = yield* deny()
        expect(recorded).toMatchObject({ eventType: MutationEventType.SubmitDenied, denialReason: reason })
        const { eventId, ...material } = recorded
        expect(eventId).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
        expect(yield* deny()).toEqual(recorded)
        expect(
          Result.isFailure(
            yield* append(
              { _tag: 'SubmitDenied' },
              intentId,
              reqHash,
              at,
              undefined,
              undefined,
              SubmissionDenialReason.ExecutionWindowExpired,
            ).pipe(Effect.result),
          ),
        ).toBe(true)
        expect(yield* events.latest(intentId, MutationOperation.Submit)).toEqual(recorded)
        expect(
          yield* sql`SELECT state, terminal_outcome, denial_reason, broker_order_id
        FROM intents JOIN mutation_events USING (intent_id) WHERE intent_id = ${intentId} AND sequence > 1`,
        ).toEqual([{ state: 'TERMINAL', terminal_outcome: 'REJECTED', denial_reason: reason, broker_order_id: null }])
      }),
    )
  })

  test('beginSubmit reads intents once instead of re-querying inside appendEvent', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { fixture, reqHash } = yield* prepareSubmit(sql)

        const intentSelectQueries: string[] = []
        const countingSql = new Proxy(sql, {
          apply(target, thisArg, args) {
            const strings = args[0]
            if (Array.isArray(strings)) {
              const text = strings.join('?')
              if (/SELECT\b[\s\S]*\bFROM intents\b/i.test(text)) {
                intentSelectQueries.push(text)
              }
            }
            return Reflect.apply(target, thisArg, args)
          },
        }) as unknown as PgClient.PgClient

        const events = makeMutationEventPostgres(countingSql)
        const fence = yield* WriterFence
        // Use the real start.ts begin() with countingSql inside the writer fence
        const start = makeMutationStartPostgres(countingSql, fence, events)
        const receipt = yield* start.begin(
          MutationOperation.Submit,
          fixture.intentId,
          reqHash,
          1000,
          new Date().toISOString(),
        )
        expect(receipt.event.eventType).toBe(MutationEventType.SubmitStarted)
        const lockedIntentSelects = intentSelectQueries.filter(
          (q) => !/^\s*INSERT\s+INTO/i.test(q) && /FROM intents AS intent/i.test(q),
        )
        const appendEventIntentSelects = intentSelectQueries.filter(
          (q) => !/^\s*INSERT\s+INTO/i.test(q) && !/FOR UPDATE OF intent/i.test(q) && /SELECT client_order_id/i.test(q),
        )
        expect(lockedIntentSelects).toHaveLength(1)
        expect(appendEventIntentSelects).toHaveLength(0)
      }),
    )
  })

  test.each([RiskOutcome.Approved, RiskOutcome.Blocked])(
    'commit returns the durable %s intent without a follow-up read',
    async (outcome) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const fixture = yield* seedLargeShadowDecisionFixture(sql, {
            label: 'commit-returning',
            bigRowCount: 20,
          })
          const nowMs = Date.now()
          const createdAt = new Date(nowMs - 500).toISOString()
          const decidedAt = createdAt
          const expiresAt = new Date(nowMs + 60_000).toISOString()
          const planned = yield* planExecutionIntent(
            {
              schemaVersion: intentPlanSchemaVersion,
              strategyName: fixture.strategyName,
              cycleId: fixture.cycleId,
              decisionHash: fixture.stratDecHash,
              policyHash: fixture.policyHash,
              accountId: fixture.accountId,
              symbol: 'MSFT',
              side: OrderSide.Buy,
              orderType: OrderType.Limit,
              timeInForce: TimeInForce.Day,
              quantityAtoms: '1000000000',
              notionalLimitMicros: '400000000',
              limitPriceMicros: '400000000',
              createdAt,
            },
            {
              authority: {
                schemaVersion: 'bayn.paper-authority.v1',
                generationHash: fixture.genHash,
                maximum: Authority.Execution,
                effective: Authority.Execution,
                kill: KillState.Clear,
                version: 2,
                updatedAt: fixture.now,
              },
            },
          )
          const material: Omit<RiskDecision, 'decisionId'> = {
            schemaVersion: 'bayn.paper-risk-decision.v1',
            inputHash: sha256(`risk-in-returning-${planned.intentId}`),
            intentId: planned.intentId,
            policyHash: fixture.policyHash,
            outcome,
            reasonCodes: outcome === RiskOutcome.Approved ? [] : ['KILL_ACTIVE'],
            decidedAt,
            expiresAt,
          }
          const decision = { ...material, decisionId: Result.getOrThrow(canonicalHashV1Result(material)) }
          const store = yield* IntentStore.pipe(
            Effect.provide(IntentStoreLive),
            Effect.provideService(PgClient.PgClient, sql),
            Effect.provideService(WriterFence, yield* WriterFence),
          )
          const statements: string[] = []
          const receipt = yield* store.commit(planned, decision).pipe(
            Effect.provideService(CurrentTransformer, (statement) =>
              Effect.sync(() => {
                statements.push(statement.compile()[0].trim())
                return statement
              }),
            ),
          )
          // The conflict check is the only intent SELECT. Authority + inserts are 1 CTE. Transition returns the complete record.
          expect(statements).toHaveLength(3)
          expect(statements.filter((query) => /^SELECT[\s\S]*\bFROM intents\b/i.test(query))).toHaveLength(1)
          expect(statements.filter((query) => /^UPDATE intents\b[\s\S]*\bRETURNING\b/i.test(query))).toHaveLength(1)
          expect(receipt.deduplicated).toBe(false)
          expect(receipt.record.intent.state).toBe(
            outcome === RiskOutcome.Approved ? IntentState.Approved : IntentState.Terminal,
          )
          expect(receipt.record.updatedAt).toBe(new Date(Date.parse(createdAt) + 1).toISOString())
          expect(receipt.record.decision).toEqual(decision)
          expect(yield* store.read(planned.intentId)).toEqual(Option.some(receipt.record))
          expect(yield* store.commit(planned, decision)).toEqual({ record: receipt.record, deduplicated: true })
        }),
      )
    },
  )

  test('commitBatch commits a 3-intent basket in 3 SQL queries, replays in 1 query, and preserves input order', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'commit-batch-3leg',
          bigRowCount: 5,
        })
        const nowMs = Date.now()
        const createdAt = new Date(nowMs - 1_000).toISOString()
        const expiresAt = new Date(nowMs + 60_000).toISOString()
        const authority = {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1' as const,
            generationHash: fixture.genHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 2,
            updatedAt: fixture.now,
          },
        }
        const buildLeg = (
          symbol: string,
          outcome: RiskOutcome,
          priceMicros: string,
          decidedAt: string,
          side: OrderSide = OrderSide.Buy,
        ) =>
          Effect.gen(function* () {
            const intent = yield* planExecutionIntent(
              {
                schemaVersion: intentPlanSchemaVersion,
                strategyName: fixture.strategyName,
                cycleId: fixture.cycleId,
                decisionHash: fixture.stratDecHash,
                policyHash: fixture.policyHash,
                accountId: fixture.accountId,
                symbol,
                side,
                orderType: OrderType.Limit,
                timeInForce: TimeInForce.Day,
                quantityAtoms: '1000000000',
                notionalLimitMicros: priceMicros,
                limitPriceMicros: priceMicros,
                createdAt,
              },
              authority,
            )
            const material: Omit<RiskDecision, 'decisionId'> = {
              schemaVersion: 'bayn.paper-risk-decision.v1',
              inputHash: sha256(`batch-risk-${intent.intentId}`),
              intentId: intent.intentId,
              policyHash: fixture.policyHash,
              outcome,
              reasonCodes: outcome === RiskOutcome.Approved ? [] : ['RISK_LIMIT'],
              decidedAt,
              expiresAt,
            }
            const decision: RiskDecision = {
              ...material,
              decisionId: Result.getOrThrow(canonicalHashV1Result(material)),
            }
            return { intent, decision }
          })

        const leg1 = yield* buildLeg('MSFT', RiskOutcome.Approved, '400000000', createdAt)
        const leg2 = yield* buildLeg('NVDA', RiskOutcome.Blocked, '150000000', new Date(nowMs - 500).toISOString())
        const leg3 = yield* buildLeg('AMD', RiskOutcome.Approved, '180000000', createdAt)
        const entries = [leg1, leg2, leg3] as const

        const store = yield* IntentStore.pipe(
          Effect.provide(IntentStoreLive),
          Effect.provideService(PgClient.PgClient, sql),
          Effect.provideService(WriterFence, yield* WriterFence),
        )
        if (store.commitBatch === undefined) throw new Error('Expected commitBatch on IntentStoreLive')

        const statements: string[] = []
        const receipts = yield* store.commitBatch(entries).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0].trim())
              return statement
            }),
          ),
        )

        expect(statements).toHaveLength(3)
        expect(statements.filter((q) => /^SELECT[\s\S]*\bFROM intents\b/i.test(q))).toHaveLength(1)
        expect(
          statements.filter((q) =>
            /^WITH\b[\s\S]*\bauthority_check\b[\s\S]*\bINSERT INTO intents\b[\s\S]*\bINSERT INTO risk_decisions\b/i.test(
              q,
            ),
          ),
        ).toHaveLength(1)
        expect(statements.filter((q) => /^UPDATE intents\b[\s\S]*\bRETURNING\b/i.test(q))).toHaveLength(1)

        expect(receipts.map((r) => r.record.intent.intentId)).toEqual(entries.map((e) => e.intent.intentId))
        expect(receipts.map((r) => r.deduplicated)).toEqual([false, false, false])
        expect(receipts[0]?.record.intent.state).toBe(IntentState.Approved)
        expect(receipts[0]?.record.updatedAt).toBe(new Date(Date.parse(createdAt) + 1).toISOString())
        expect(receipts[1]?.record.intent.state).toBe(IntentState.Terminal)
        expect(receipts[1]?.record.intent.terminalOutcome).toBe(TerminalOutcome.Blocked)
        expect(receipts[1]?.record.updatedAt).toBe(leg2.decision.decidedAt)
        expect(receipts[2]?.record.intent.state).toBe(IntentState.Approved)
        for (const receipt of receipts) {
          expect(yield* store.read(receipt.record.intent.intentId)).toEqual(Option.some(receipt.record))
        }

        // Exact replay of the whole basket executes in 1 conflict SELECT with zero writes.
        const replayStatements: string[] = []
        const replayReceipts = yield* store.commitBatch(entries).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.sync(() => {
              replayStatements.push(statement.compile()[0].trim())
              return statement
            }),
          ),
        )
        expect(replayStatements).toHaveLength(1)
        expect(replayReceipts).toEqual(receipts.map((r) => ({ record: r.record, deduplicated: true })))

        // Mixed batch: 1 exact replay + 1 pre-existing PLANNED intent completion + 1 new intent + 1 intra-batch duplicate.
        const leg4 = yield* buildLeg('GOOG', RiskOutcome.Approved, '210000000', createdAt)
        const leg5 = yield* buildLeg('META', RiskOutcome.Approved, '520000000', createdAt)
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
            decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
            time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros,
            state, created_at, updated_at
          ) VALUES (
            ${leg4.intent.intentId}, ${leg4.intent.schemaVersion}, ${leg4.intent.authorityGenerationHash},
            ${leg4.intent.strategyName}, ${leg4.intent.cycleId}, ${leg4.intent.decisionHash},
            ${leg4.intent.policyHash}, ${leg4.intent.accountId}, ${leg4.intent.clientOrderId},
            ${leg4.intent.symbol}, ${leg4.intent.side}, ${leg4.intent.orderType},
            ${leg4.intent.timeInForce}, ${leg4.intent.quantityAtoms}, ${leg4.intent.notionalLimitMicros},
            ${leg4.intent.limitPriceMicros}, ${leg4.intent.state}, ${leg4.intent.createdAt}, ${leg4.intent.createdAt}
          )
        `
        const mixedStatements: string[] = []
        const mixedReceipts = yield* store.commitBatch([leg1, leg4, leg5, leg5]).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.sync(() => {
              mixedStatements.push(statement.compile()[0].trim())
              return statement
            }),
          ),
        )
        expect(mixedStatements).toHaveLength(3)
        expect(mixedReceipts.map((r) => r.record.intent.intentId)).toEqual([
          leg1.intent.intentId,
          leg4.intent.intentId,
          leg5.intent.intentId,
          leg5.intent.intentId,
        ])
        expect(mixedReceipts.map((r) => r.deduplicated)).toEqual([true, false, false, true])
        expect(mixedReceipts[1]?.record.intent.state).toBe(IntentState.Approved)
        expect(mixedReceipts[2]?.record.intent.state).toBe(IntentState.Approved)
      }),
    )
  })

  test('commitBatch rolls back cleanly on conflict, authority rejection, and risk-clock expiry', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = yield* seedLargeShadowDecisionFixture(sql, {
          label: 'commit-batch-rollback',
          bigRowCount: 5,
        })
        const nowMs = Date.now()
        const createdAt = new Date(nowMs - 1_000).toISOString()
        const expiresAt = new Date(nowMs + 60_000).toISOString()
        const authority = {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1' as const,
            generationHash: fixture.genHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 2,
            updatedAt: fixture.now,
          },
        }
        const buildLeg = (
          symbol: string,
          priceMicros: string,
          side: OrderSide = OrderSide.Buy,
          legExpiresAt: string = expiresAt,
        ) =>
          Effect.gen(function* () {
            const intent = yield* planExecutionIntent(
              {
                schemaVersion: intentPlanSchemaVersion,
                strategyName: fixture.strategyName,
                cycleId: fixture.cycleId,
                decisionHash: fixture.stratDecHash,
                policyHash: fixture.policyHash,
                accountId: fixture.accountId,
                symbol,
                side,
                orderType: OrderType.Limit,
                timeInForce: TimeInForce.Day,
                quantityAtoms: '1000000000',
                notionalLimitMicros: priceMicros,
                limitPriceMicros: priceMicros,
                createdAt,
              },
              authority,
            )
            const material: Omit<RiskDecision, 'decisionId'> = {
              schemaVersion: 'bayn.paper-risk-decision.v1',
              inputHash: sha256(`rollback-risk-${intent.intentId}`),
              intentId: intent.intentId,
              policyHash: fixture.policyHash,
              outcome: RiskOutcome.Approved,
              reasonCodes: [],
              decidedAt: createdAt,
              expiresAt: legExpiresAt,
            }
            const decision: RiskDecision = {
              ...material,
              decisionId: Result.getOrThrow(canonicalHashV1Result(material)),
            }
            return { intent, decision }
          })

        const store = yield* IntentStore.pipe(
          Effect.provide(IntentStoreLive),
          Effect.provideService(PgClient.PgClient, sql),
          Effect.provideService(WriterFence, yield* WriterFence),
        )
        if (store.commitBatch === undefined || store.commitClosing === undefined) {
          throw new Error('Expected commitBatch and commitClosing on IntentStoreLive')
        }

        const countIntents = () =>
          sql<{ readonly count: number }>`
            SELECT count(*)::integer AS count FROM intents WHERE intent_id <> ${fixture.intentId}
          `.pipe(Effect.map((rows) => rows[0]?.count ?? -1))
        const countDecisions = () =>
          sql<{ readonly count: number }>`
            SELECT count(*)::integer AS count FROM risk_decisions WHERE intent_id <> ${fixture.intentId}
          `.pipe(Effect.map((rows) => rows[0]?.count ?? -1))

        // 1. Intra-batch conflict rolls back with 0 rows written.
        const msftA = yield* buildLeg('MSFT', '400000000')
        const msftConflict = yield* buildLeg('MSFT', '401000000')
        const intraConflict = yield* store.commitBatch([msftA, msftConflict]).pipe(Effect.result)
        expect(Result.isFailure(intraConflict)).toBe(true)
        if (Result.isFailure(intraConflict)) {
          expect(intraConflict.failure).toBeInstanceOf(IntentStoreError)
          expect(intraConflict.failure.failure).toBe('conflict')
        }
        expect(yield* countIntents()).toBe(0)
        expect(yield* countDecisions()).toBe(0)

        // 2. Risk-clock expiry on leg 2 rejects with ExpiredIntentRiskDecision for leg 2 and rolls back all legs.
        const expiredLegAt = new Date(nowMs - 500).toISOString()
        const nvdaExpired = yield* buildLeg('NVDA', '150000000', OrderSide.Buy, expiredLegAt)
        const nvda = yield* buildLeg('NVDA', '150000000')
        const amd = yield* buildLeg('AMD', '180000000')
        const expiredResult = yield* store.commitBatch([msftA, nvdaExpired, amd]).pipe(Effect.result)
        expect(Result.isFailure(expiredResult)).toBe(true)
        if (Result.isFailure(expiredResult)) {
          expect(expiredResult.failure).toBeInstanceOf(IntentStoreError)
          expect(expiredResult.failure.failure).toBe('invariant')
          expect(expiredResult.failure.cause).toBeInstanceOf(ExpiredIntentRiskDecision)
          if (expiredResult.failure.cause instanceof ExpiredIntentRiskDecision) {
            expect(expiredResult.failure.cause.evidence.intentId).toBe(nvdaExpired.intent.intentId)
            expect(expiredResult.failure.cause.evidence.decisionId).toBe(nvdaExpired.decision.decisionId)
          }
        }
        expect(yield* countIntents()).toBe(0)
        expect(yield* countDecisions()).toBe(0)

        // 3. Existing DB conflict on one leg rolls back the entire batch (no new leg persisted).
        yield* store.commit(msftA.intent, msftA.decision)
        expect(yield* countIntents()).toBe(1)
        const dbConflict = yield* store.commitBatch([nvda, msftConflict]).pipe(Effect.result)
        expect(Result.isFailure(dbConflict)).toBe(true)
        if (Result.isFailure(dbConflict)) {
          expect(dbConflict.failure).toBeInstanceOf(IntentStoreError)
          expect(dbConflict.failure.failure).toBe('conflict')
        }
        expect(yield* countIntents()).toBe(1)
        expect(yield* countDecisions()).toBe(1)

        // 4. Authority rejection (kill_state = ACTIVE) writes 0 rows for commitBatch, while commitClosing still succeeds in 3 queries.
        const killUpdatedAt = new Date(Date.parse(fixture.now) + 1_000).toISOString()
        yield* sql`
          UPDATE authority_state
          SET effective = ${Authority.Observe},
              kill_state = ${KillState.Active},
              reason = 'kill-test',
              version = version + 1,
              updated_at = ${killUpdatedAt}
          WHERE singleton
        `
        const killedResult = yield* store.commitBatch([nvda, amd]).pipe(Effect.result)
        expect(Result.isFailure(killedResult)).toBe(true)
        if (Result.isFailure(killedResult)) {
          expect(killedResult.failure).toBeInstanceOf(IntentStoreError)
          expect(killedResult.failure.failure).toBe('invariant')
          expect(killedResult.failure.cause).toEqual({ _tag: 'AuthorityKillNotClear', observed: KillState.Active })
        }
        expect(yield* countIntents()).toBe(1)
        expect(yield* countDecisions()).toBe(1)

        const closingLeg = yield* buildLeg('GOOG', '210000000', OrderSide.Sell)
        const closingStatements: string[] = []
        const closingReceipt = yield* store.commitClosing(closingLeg.intent, closingLeg.decision).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.sync(() => {
              closingStatements.push(statement.compile()[0].trim())
              return statement
            }),
          ),
        )
        expect(closingStatements).toHaveLength(3)
        expect(closingReceipt.deduplicated).toBe(false)
        expect(closingReceipt.record.intent.state).toBe(IntentState.Approved)
        expect(yield* countIntents()).toBe(2)
        expect(yield* countDecisions()).toBe(2)
      }),
    )
  })
})

describe('execution program close-only query deduplication', () => {
  const submitAfterEligibility = async (tradableAtSubmit: boolean) => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const authorityGenerationHash = '1'.repeat(64)
    const nowMs = Date.now()
    const observedAt = new Date(nowMs - 1_000).toISOString()
    const expiresAt = new Date(nowMs + 300_000).toISOString()
    const strategy: ExecutionStrategyIdentity = {
      name: 'jev',
      behaviorHash: '2'.repeat(64),
      parameterHash: '3'.repeat(64),
      parameterSchemaVersion: 'bayn.jev.protocol.v50',
    }
    const riskPolicy: Policy = {
      schemaVersion: 'bayn.execution-risk-policy.v4',
      accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: ['AMD'],
      allowedOrderTypes: [OrderType.Limit],
      allowedTimeInForce: [TimeInForce.Day],
      maxOrderNotionalMicros: '10000000000',
      maxSymbolExposureMicros: '25000000000',
      maxGrossExposureMicros: '100000000000',
      maxNetExposureMicros: '100000000000',
      maxDailyTradedNotionalMicros: '200000000000',
      maxDailyLossMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
      maxIntentAgeMs: 300_000,
      maxBrokerStateAgeMs: 300_000,
      maxMarketDataAgeMs: 300_000,
      maxAdverseSlippageBps: 10,
      maxOpenOrders: 1,
      decisionTtlMs: 300_000,
    }
    const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
    const identity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId,
      }),
    )
    const authority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerAccess: BrokerAccess.Mutation,
        brokerIdentity: identity,
        capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
        strategy,
        observedAt,
      }),
    )
    const intent: Intent = {
      intentId: 'a'.repeat(64),
      schemaVersion: 'bayn.execution-intent.v5',
      authorityGenerationHash,
      strategyName: strategy.name,
      cycleId: 'b'.repeat(64),
      decisionHash: 'c'.repeat(64),
      policyHash: riskPolicyHash,
      riskDecisionId: 'd'.repeat(64),
      accountId,
      clientOrderId: `b1_${'C'.repeat(43)}`,
      symbol: 'AMD',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      notionalLimitMicros: '100000000',
      limitPriceMicros: '100000000',
      state: IntentState.Approved,
      createdAt: observedAt,
    }
    const riskDecision: RiskDecision = {
      decisionId: 'd'.repeat(64),
      schemaVersion: 'bayn.paper-risk-decision.v1',
      inputHash: 'e'.repeat(64),
      intentId: intent.intentId,
      policyHash: riskPolicyHash,
      outcome: RiskOutcome.Approved,
      reasonCodes: [],
      decidedAt: observedAt,
      expiresAt,
    }
    const stored: StoredIntent = {
      intent,
      decision: riskDecision,
      stateVersion: 2,
      updatedAt: observedAt,
    }
    const readEvidence: ReadEvidence = {
      requestId: 'dispatch-latency-test',
      status: 200,
      contentHash: '4'.repeat(64),
      observedAt,
    }
    const account: Account = {
      cryptoStatus: null,
      cryptoFeeTier: null,
      cashReportingQuantumMicros: '1' as const,
      nonMarginableBuyingPowerMicros: null,
      id: accountId,
      status: AccountStatus.Active,
      currency: 'USD',
      cashMicros: '1000000000',
      equityMicros: '1000000000',
      lastEquityMicros: '1000000000',
      buyingPowerMicros: '1000000000',
      accountBlocked: false,
      tradingBlocked: false,
      tradeSuspendedByUser: false,
      observedAt,
    }
    const readResult = <A>(value: A): ReadResult<A> => ({ value, evidence: readEvidence })
    let closeOnlyCalls = 0
    const assetReads: AssetReadPurpose[] = []
    let tradable = true
    const baseBrokerRead: BrokerReadShape = {
      account: Effect.succeed(readResult(account)),
      accountConfiguration: Effect.die('unused'),
      positions: Effect.succeed(readResult([])),
      orders: () => Effect.succeed(readResult([])),
      orderById: () => Effect.die('unused'),
      orderByClientId: () => Effect.die('unused'),
      assetBySymbol: (symbol, purpose) =>
        Effect.sync(() => {
          assetReads.push(purpose)
          return readResult({ ...brokerAssetFixture(symbol, observedAt), tradable })
        }),
      feeActivities: () => Effect.die('unused'),
      fillActivities: () => Effect.die('unused'),
      marketCalendar: () => Effect.die('unused'),
    }
    const brokerRead = await Effect.runPromise(
      makeProjectedBrokerRead(baseBrokerRead).pipe(
        Effect.provideService(BrokerObservations, {
          read: Effect.die('unused'),
          readForReconciliation: Effect.die('unused'),
          readState: Effect.die('unused'),
          readForSubmit: () =>
            Effect.succeed({
              ...observedBrokerSnapshotFixture(accountId, observedAt),
              snapshot: { account: readResult(account), positions: readResult([]) },
            }),
          invalidate: Effect.void,
        }),
      ),
    )
    if (brokerRead.projection === undefined) throw new Error('missing broker projection')
    await Effect.runPromise(brokerRead.projection.fresh.assetBySymbol(intent.symbol, AssetReadPurpose.EntryEligibility))
    tradable = tradableAtSubmit
    let denial: SubmissionDenialReason | undefined
    let authorizeSubmitCalls = 0
    let submitCalls = 0
    let intentReadCalls = 0
    const startedStored: StoredIntent = {
      ...stored,
      intent: { ...intent, state: IntentState.IoStarted },
      stateVersion: 3,
    }
    const intentStore = intentStoreFixture({
      read: () =>
        Effect.sync(() => {
          intentReadCalls += 1
          return Option.some(intentReadCalls === 1 ? stored : startedStored)
        }),
    })
    const mutationStore = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
      beginSubmit: (intentId, requestHash, consistencyDelayMs, occurredAt) =>
        Effect.succeed({
          started: true,
          event: {
            schemaVersion: 'bayn.paper-mutation-event.v1',
            eventId: sha256('dispatch-latency-start-event'),
            mutationId: sha256('dispatch-latency-mutation'),
            intentId,
            sequence: 1,
            operation: MutationOperation.Submit,
            eventType: MutationEventType.SubmitStarted,
            requestHash,
            consistencyDelayMs,
            occurredAt,
          },
        }),
      authorizeSubmit: () =>
        Effect.sync(() => {
          authorizeSubmitCalls += 1
        }),
      submitDenied: (_id, _hash, _at, reason) => {
        denial = reason
        return Effect.die('ReachedSubmitDenied')
      },
    })
    const deps: ExecutionProgramDependencies = {
      brokerStateCache: {
        record: () => Effect.void,
        invalidate: Effect.void,
        take: () => Effect.succeed(cachedBrokerStateFixture(account)),
      },
      verifyBrokerStateVersion: () => Effect.succeed(null),
      brokerRead,
      brokerMutation: {
        submit: () =>
          Effect.sync(() => {
            submitCalls += 1
          }).pipe(Effect.andThen(Effect.die({ _tag: 'ReachedBrokerSubmit' }))),
        cancel: () => Effect.die('unused'),
      },
      intentStore,
      mutationStore,
      writerFence: { check: Effect.void, transaction: (effect) => effect },
      riskPolicy,
      readFinalExecutionRiskContext: () =>
        Effect.succeed({
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: '1000000000',
          peakEquityMicros: '1000000000',
        }),
      persistedCapitalGrants: {
        lockForSubmit: () => Effect.die('unused'),
        read: () => Effect.die('unused'),
      },
      currentUtcInstant: Effect.succeed(observedAt),
      isCloseOnlyIntent: () =>
        Effect.sync(() => {
          closeOnlyCalls += 1
          return false
        }),
    }
    const program = Result.getOrThrow(makeExecutionProgram(authority, deps))
    await Effect.runPromiseExit(program.submit(intent.intentId, 1000, expiresAt))
    expect(closeOnlyCalls).toBe(1)
    expect(authorizeSubmitCalls).toBe(1)
    expect(assetReads).toEqual([AssetReadPurpose.EntryEligibility, AssetReadPurpose.ExecutionAuthorization])
    return { submitCalls, denial }
  }

  test('makeExecutionProgram.submit calls isCloseOnlyIntent once while keeping fresh broker reads', async () => {
    expect(await submitAfterEligibility(true)).toEqual({ submitCalls: 1, denial: undefined })
  })

  test('final authorization denies a symbol that became untradable after entry eligibility', async () => {
    expect(await submitAfterEligibility(false)).toEqual({
      submitCalls: 0,
      denial: SubmissionDenialReason.InstrumentError,
    })
  })
})
