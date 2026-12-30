import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'
import { OrderSide } from '../execution/contracts'
import { WriterFence } from '../execution/writer-fence'
import { JevPurpose } from '../jev/portfolio'
import { ExecutionCycleClosureStore } from './execution-cycle-closure'
import { describeNativeJevPostgres, seedManagedPosition } from './jev-native-postgres.test-support'
import { nativeExitPersistence } from './jev-native-exit-postgres.test-support'
import { readProtectionEvidence, verifyJevPortfolioSources } from './jev-position-postgres'
import { onlyOpeningEntryFills, readOnlyOpeningEntry } from './xenon-opening'

setDefaultTimeout(30_000)

describeNativeJevPostgres((postgres) => {
  test('a late second fill preserves the original opening evidence and prevents protection cancellation', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition()
        const sql = yield* PgClient.PgClient
        const base = portfolio.exitPolicy.plans['AAPL']
        if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected a funded entry')
        const { accountId, reconciledAt } = portfolio.brokerState.reconciliation
        const openAt = new Date(Date.parse(reconciledAt) - 6 * 60_000).toISOString()
        const plan = {
          ...base,
          levels: {
            ...base.levels,
            source: { setup: 'XENON_V2D', tag: 'F3_W1A_L', targetBasis: 'PROTECTIVE_BRACKET' } as const,
            sourceStartAt: openAt,
          },
        }
        const opening = { ...portfolio, exitPolicy: { ...portfolio.exitPolicy, plans: { AAPL: plan } } }
        expect(portfolio.entryFills).toHaveLength(2)
        expect(yield* readOnlyOpeningEntry(sql, opening)).toBe(true)
        const cancel = onlyOpeningEntryFills(sql, opening)
        if (cancel === undefined) throw new Error('Expected an opening cancellation guard')
        expect(yield* sql`SELECT ${cancel} AS eligible`).toEqual([{ eligible: true }])
        const lateAt = new Date(Date.parse(reconciledAt) + 1).toISOString()
        const id = '7'.repeat(64)
        yield* sql`WITH event AS (INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
        source_event_id, source_sequence, occurred_at, observed_at) VALUES (${id}, 'bayn.paper-broker-event.v1',
        ${id}, 'FILL', 'ALPACA', ${accountId}, 'late-fill', 20, ${reconciledAt}, ${lateAt}) RETURNING event_id)
        INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
        intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
        SELECT event_id, ${accountId}, 'bayn.fill.v2', 'late-fill', 'late-order', 'late-client', NULL,
        'AMZN', 'SELL', 1000000000, 100000000000, 0, ${reconciledAt.replace('Z', '000000Z')} FROM event`
        expect(yield* readOnlyOpeningEntry(sql, opening)).toBe(true)
        expect(yield* sql`SELECT ${cancel} AS eligible`).toEqual([{ eligible: false }])
        const state = opening.brokerState
        expect(
          yield* readOnlyOpeningEntry(sql, {
            ...opening,
            brokerState: { ...state, reconciliation: { ...state.reconciliation, reconciledAt: lateAt } },
          }),
        ).toBe(false)
      }),
    )
  })

  test.each([
    'fee-source',
    'recovery',
    'timed-recovery',
    'protection-committed-ack-loss',
    'protection-receipt-missing',
    'protection-native-tp-keeps-coverage',
    'protection-partial-stop-lost-receipt',
    'protection-partial-stop-lease-exhausted',
    'protection-partial-target-lost-receipt',
    'protection-partial-target-lease-exhausted',
  ])('native exit persistence: %s', (scenario) => nativeExitPersistence(postgres, scenario), 30_000)
})

describeNativeJevPostgres((postgres) => {
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-target %s with a canceled stop closes only the reconciled residual after a late fill',
    (side) => nativeExitPersistence(postgres, 'protection-partial-target-late-fill', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-stop %s cancels once and closes the reconciled residual after contention and restart',
    (side) => nativeExitPersistence(postgres, 'protection-partial-stop', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-stop %s sees a late disposal and refuses a lagging position at the close',
    (side) => nativeExitPersistence(postgres, 'protection-partial-stop-late-fill', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'BE30 %s reserves one PATCH, proves broker lineage and protects the position after restart',
    (side) => nativeExitPersistence(postgres, 'protection-be30', side),
    30_000,
  )
}, true)

const toastReadsFor = (sql: PgClient.PgClient, tables: readonly string[]) =>
  Effect.gen(function* () {
    yield* sql`SELECT pg_stat_force_next_flush()`
    yield* sql`SELECT pg_stat_clear_snapshot()`
    const rows = yield* sql<{ readonly relname: string; readonly toast_blocks: string }>`
      SELECT relname, (COALESCE(toast_blks_read, 0) + COALESCE(toast_blks_hit, 0))::text AS toast_blocks
      FROM pg_statio_user_tables
      WHERE schemaname = 'public' AND relname = ANY(${tables}::text[])
      ORDER BY relname
    `
    return new Map(rows.map((row) => [row.relname, BigInt(row.toast_blocks)]))
  })

const diffToastReads = (before: ReadonlyMap<string, bigint>, after: ReadonlyMap<string, bigint>) =>
  Object.fromEntries([...after.entries()].map(([table, count]) => [table, Number(count - (before.get(table) ?? 0n))]))

const closeMetaTables = [
  'autonomous_cycle_shadow_decisions',
  'autonomous_cycle_paper_closures',
  'autonomous_cycle_paper_close_replans',
  'protection_release_close_plans',
] as const

const cloneAutonomousCycle = (
  sql: PgClient.PgClient,
  sourceCycleId: string,
  newCycleId: string,
  newRunId: string,
  createdAt: string,
) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO autonomous_cycles (
        cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
        strategy_protocol_hash, account_id, signal_session_date, signal_calendar_version,
        execution_policy_schema_version, execution_policy_hash, strategy_execution_model_hash,
        submission_window_ms, submission_cutoff_before_open_ms, window_schema_version,
        execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
        execution_session_date, signal_close_at, publication_deadline_at, submission_open_at,
        execution_open_at, execution_close_at, submission_cutoff_at, state, snapshot_id,
        decision_hash, terminal_reason, state_version, created_at, updated_at, terminal_at,
        submission_cutoff_after_open_ms, warmup_after_open_ms, submission_cutoff_before_close_ms,
        entry_attempt_ordinal
      )
      SELECT
        ${newCycleId}, schema_version, identity_schema_version, strategy_name, ${newRunId},
        strategy_protocol_hash, account_id, signal_session_date, signal_calendar_version,
        execution_policy_schema_version, execution_policy_hash, strategy_execution_model_hash,
        submission_window_ms, submission_cutoff_before_open_ms, window_schema_version,
        execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
        execution_session_date, signal_close_at, publication_deadline_at, submission_open_at,
        execution_open_at, execution_close_at, submission_cutoff_at, 'PENDING', NULL,
        NULL, NULL, 1, ${createdAt}, ${createdAt}, NULL,
        submission_cutoff_after_open_ms, warmup_after_open_ms, submission_cutoff_before_close_ms,
        entry_attempt_ordinal
      FROM autonomous_cycles
      WHERE cycle_id = ${sourceCycleId}
    `
    yield* sql`
      UPDATE autonomous_cycles
      SET state = 'ACTIVE', state_version = 2, updated_at = ${createdAt}
      WHERE cycle_id = ${newCycleId}
    `
  })

const makeClosureRowPayload = (input: {
  readonly contentHash: string
  readonly cycleId: string
  readonly accountId: string
  readonly authorityGenerationHash?: string
  readonly entryDecisionHash: string
  readonly closeDecisionHash: string
  readonly strategyDecisionHash: string
  readonly policyHash: string
  readonly intentId: string
  readonly riskDecisionId: string
  readonly inputHash: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly deadlineAt: string
  readonly padding: string
}) => ({
  schemaVersion: 'bayn.paper-cycle-closure.v1',
  contentHash: input.contentHash,
  cycleId: input.cycleId,
  createdAt: input.createdAt,
  expiresAt: input.expiresAt,
  entryDecisionHash: input.entryDecisionHash,
  document: {
    schemaVersion: 'bayn.paper-cycle-decision.v2',
    mode: 'PAPER',
    contentHash: input.closeDecisionHash,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    submissionCutoffAt: input.expiresAt,
    orderedIntentIds: [input.intentId],
    bindings: {
      cycleId: input.cycleId,
      accountId: input.accountId,
      authorityGenerationHash: input.authorityGenerationHash ?? 'a'.repeat(64),
      strategyDecisionHash: input.strategyDecisionHash,
      policyHash: input.policyHash,
    },
    deltaRisk: [
      {
        evaluation: {
          input: { intentId: input.intentId },
          decision: {
            decisionId: input.riskDecisionId,
            inputHash: input.inputHash,
            decidedAt: input.createdAt,
            expiresAt: input.expiresAt,
          },
        },
      },
    ],
    plannerInput: {
      maximumInputAgeMs: 30_000,
    },
    strategyDecision: {
      schemaVersion: 'bayn.jev-exit-target.v5',
      commitDeadlineAt: input.deadlineAt,
      padding: input.padding,
    },
  },
})

describeNativeJevPostgres((postgres) => {
  test('0279 close-binding metadata tables are append-only and hidden from bayn_audit_ro', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition()
        if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
        const sql = yield* PgClient.PgClient
        const r = portfolio.brokerState.reconciliation
        const [{ cycle_id: sourceCycleId }] = yield* sql<{ readonly cycle_id: string }>`
          SELECT cycle_id FROM autonomous_cycles LIMIT 1
        `
        const createdAt = new Date(Date.parse(r.reconciledAt) + 1_000).toISOString()
        const expiresAt = new Date(Date.parse(createdAt) + 60_000).toISOString()
        const deadlineAt = new Date(Date.parse(createdAt) + 30_000).toISOString()
        const closeCycleId = 'c'.repeat(64)
        const closeContentHash = 'e'.repeat(64)
        const replanHash = '6'.repeat(64)
        yield* cloneAutonomousCycle(sql, sourceCycleId, closeCycleId, 'c'.repeat(64), createdAt)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${createdAt} WHERE account_id = ${r.accountId}`

        const closurePayload = makeClosureRowPayload({
          contentHash: closeContentHash,
          cycleId: closeCycleId,
          accountId: r.accountId,
          entryDecisionHash: portfolio.entryDecisionHash,
          closeDecisionHash: closeContentHash,
          strategyDecisionHash: 'f'.repeat(64),
          policyHash: '3'.repeat(64),
          intentId: 'd'.repeat(64),
          riskDecisionId: '9'.repeat(64),
          inputHash: '8'.repeat(64),
          createdAt,
          expiresAt,
          deadlineAt,
          padding: 'small',
        })
        yield* sql`
          INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
          VALUES (${closeCycleId}, ${sql.json(closurePayload)}, ${createdAt}, ${expiresAt})
        `
        const replanCreatedAt = new Date(Date.parse(createdAt) + 100).toISOString()
        yield* sql`
          INSERT INTO autonomous_cycle_paper_close_replans (content_hash, cycle_id, document, created_at, expires_at)
          VALUES (
            ${replanHash},
            ${closeCycleId},
            ${sql.json({ ...closurePayload, contentHash: replanHash, createdAt: replanCreatedAt })},
            ${replanCreatedAt},
            ${expiresAt}
          )
        `

        const populatedMetaTables = [
          'execution_cycle_closure_metadata',
          'execution_cycle_close_replan_metadata',
        ] as const
        for (const table of populatedMetaTables) {
          const updateRes = yield* Effect.result(sql.unsafe(`UPDATE public.${table} SET cycle_id = cycle_id`))
          expect(Result.isFailure(updateRes)).toBe(true)
          const deleteRes = yield* Effect.result(sql.unsafe(`DELETE FROM public.${table}`))
          expect(Result.isFailure(deleteRes)).toBe(true)
        }

        const allMetaTables = [
          'execution_cycle_closure_metadata',
          'execution_cycle_close_replan_metadata',
          'protection_release_close_plan_metadata',
        ] as const
        for (const table of allMetaTables) {
          const truncateRes = yield* Effect.result(sql.unsafe(`TRUNCATE TABLE public.${table}`))
          expect(Result.isFailure(truncateRes)).toBe(true)
          const [priv] = yield* sql<{ readonly grant_count: string }>`
            SELECT count(*)::text AS grant_count
            FROM information_schema.role_table_grants
            WHERE table_schema = 'public'
              AND table_name = ${table}
              AND grantee = 'bayn_audit_ro'
          `
          expect(Number(priv?.grant_count)).toBe(0)
          const [trig] = yield* sql<{ readonly count: string }>`
            SELECT count(*)::text AS count
            FROM pg_trigger t
            JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE t.tgrelid = ${`public.${table}`}::regclass
              AND NOT t.tgisinternal
              AND p.proname = 'reject_evidence_mutation'
          `
          expect(Number(trig?.count)).toBeGreaterThanOrEqual(2)
        }
      }),
    )
  })

  test('0279 close-binding metadata paths perform zero TOAST reads on 4MB documents and preserve atomic commit & admission', async () => {
    const pad4Mb = 'z'.repeat(4 * 1024 * 1024)
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition()
        if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const closureStore = yield* ExecutionCycleClosureStore
        const r = portfolio.brokerState.reconciliation
        const [{ cycle_id: sourceCycleId }] = yield* sql<{ readonly cycle_id: string }>`
          SELECT cycle_id FROM autonomous_cycles LIMIT 1
        `
        const [{ generation_hash: authorityGenerationHash }] = yield* sql<{ readonly generation_hash: string }>`
          SELECT generation_hash FROM authority_generations LIMIT 1
        `
        const createdAt = new Date(Date.parse(r.reconciledAt) + 1_000).toISOString()
        const expiresAt = new Date(Date.parse(createdAt) + 60_000).toISOString()
        const deadlineAt = new Date(Date.parse(createdAt) + 30_000).toISOString()
        const closeCycleId = 'c'.repeat(64)
        const closeIntentId = 'd'.repeat(64)
        const closeDecisionHash = 'e'.repeat(64)
        const strategyDecisionHash = 'f'.repeat(64)
        const policyHash = '3'.repeat(64)
        const riskDecisionId = '9'.repeat(64)
        const inputHash = '8'.repeat(64)
        const replanHash = '6'.repeat(64)
        const submitEventId = '4'.repeat(64)
        const mutationId = '7'.repeat(64)

        yield* cloneAutonomousCycle(sql, sourceCycleId, closeCycleId, 'c'.repeat(64), createdAt)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${createdAt} WHERE account_id = ${r.accountId}`

        const closurePayload = makeClosureRowPayload({
          contentHash: closeDecisionHash,
          cycleId: closeCycleId,
          accountId: r.accountId,
          authorityGenerationHash,
          entryDecisionHash: portfolio.entryDecisionHash,
          closeDecisionHash,
          strategyDecisionHash,
          policyHash,
          intentId: closeIntentId,
          riskDecisionId,
          inputHash,
          createdAt,
          expiresAt,
          deadlineAt,
          padding: pad4Mb,
        })

        // Coalesced single-transaction bind + commitClosing on a 4MB non-protection close.
        // Note: pg_statio_user_tables flushes at transaction commit, so INSERT's TOAST allocation
        // cannot be separated from the deferred trigger via statio; verify every post-commit read
        // and SUBMIT_STARTED trigger performs 0 TOAST reads below.
        yield* fence.transaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
              VALUES (${closeCycleId}, ${sql.json(closurePayload)}, ${createdAt}, ${expiresAt})
            `
            yield* sql`
              INSERT INTO intents (
                intent_id, schema_version, account_id, client_order_id, symbol, side, order_type,
                time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros, state,
                created_at, updated_at, cycle_id, strategy_name, decision_hash, policy_hash,
                authority_generation_hash
              ) VALUES (
                ${closeIntentId}, 'bayn.execution-intent.v5', ${r.accountId}, 'close-client-0279', 'AAPL', 'SELL',
                'LIMIT', 'DAY', '1000000000', '100000000', '100000000', 'PLANNED',
                ${createdAt}, ${createdAt}, ${closeCycleId}, 'jev', ${strategyDecisionHash}, ${policyHash},
                ${authorityGenerationHash}
              )
            `
            yield* sql`
              INSERT INTO risk_decisions (
                decision_id, schema_version, input_hash, intent_id, policy_hash, outcome,
                reason_codes, decided_at, expires_at
              ) VALUES (
                ${riskDecisionId}, 'bayn.paper-risk-decision.v1', ${inputHash}, ${closeIntentId}, ${policyHash},
                'APPROVED', ARRAY[]::text[], ${createdAt}, ${expiresAt}
              )
            `
            yield* sql`
              UPDATE intents SET state = 'APPROVED', risk_decision_id = ${riskDecisionId}, state_version = 2,
                updated_at = ${new Date(Date.parse(createdAt) + 1).toISOString()}
              WHERE intent_id = ${closeIntentId}
            `
          }),
        )

        // Prove closure, intent, and risk_decision share the exact same committed xmin.
        const [xids] = yield* sql<{ readonly same_xid: boolean }>`
          SELECT (c.xmin = i.xmin AND i.xmin = r.xmin) AS same_xid
          FROM autonomous_cycle_paper_closures c
          JOIN intents i ON i.cycle_id = c.cycle_id
          JOIN risk_decisions r ON r.intent_id = i.intent_id
          WHERE c.cycle_id = ${closeCycleId}
        `
        expect(xids?.same_xid).toBe(true)

        // Insert a 4MB replan too.
        const replanCreatedAt = new Date(Date.parse(createdAt) + 100).toISOString()
        yield* sql`
          INSERT INTO autonomous_cycle_paper_close_replans (content_hash, cycle_id, document, created_at, expires_at)
          VALUES (
            ${replanHash},
            ${closeCycleId},
            ${sql.json({ ...closurePayload, contentHash: replanHash, createdAt: replanCreatedAt })},
            ${replanCreatedAt},
            ${expiresAt}
          )
        `

        // Check zero TOAST reads across containsIntent, verifyJevPortfolioSources, readProtectionEvidence,
        // and SUBMIT_STARTED triggers (retain_submission_decision_admission + retain_protection_close_decision_admission).
        const beforeReads = yield* toastReadsFor(sql, closeMetaTables)
        expect(yield* closureStore.containsIntent(closeIntentId)).toBe(true)
        yield* verifyJevPortfolioSources(sql, sourceCycleId, portfolio)
        const protEvidence = yield* readProtectionEvidence(sql, sourceCycleId, portfolio.entryDecisionHash)
        expect(Array.isArray(protEvidence.protectionIntentIds)).toBe(true)
        yield* sql`
          UPDATE intents SET state = 'IO_STARTED', state_version = 3,
            updated_at = ${new Date(Date.parse(createdAt) + 2).toISOString()}
          WHERE intent_id = ${closeIntentId}
        `
        yield* sql`
          INSERT INTO mutation_events (
            event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
            request_hash, request_body, consistency_delay_ms, occurred_at
          ) VALUES (
            ${submitEventId}, 'bayn.paper-mutation-event.v1', ${mutationId}, ${closeIntentId}, 1,
            'SUBMIT', 'SUBMIT_STARTED', ${submitEventId}, '{}'::jsonb, 1000,
            ${new Date(Date.parse(createdAt) + 200).toISOString()}
          )
        `
        const afterReads = yield* toastReadsFor(sql, closeMetaTables)
        expect(diffToastReads(beforeReads, afterReads)).toEqual({
          autonomous_cycle_paper_close_replans: 0,
          autonomous_cycle_paper_closures: 0,
          autonomous_cycle_shadow_decisions: 0,
          protection_release_close_plans: 0,
        })

        // Verify system_evidence_source_committed(xmin) admitted the close decision in execution_decision_admissions.
        const admissions = yield* sql<{ readonly decision_id: string }>`
          SELECT decision_id FROM execution_decision_admissions WHERE event_id = ${submitEventId}
        `
        expect(admissions.map((row) => row.decision_id)).toContain(closeDecisionHash)

        // Verify rollback atomicity: failing inside fence.transaction leaves 0 orphaned rows in base or metadata tables.
        const rollbackCycleId = '1'.repeat(64)
        yield* cloneAutonomousCycle(sql, sourceCycleId, rollbackCycleId, '1'.repeat(64), createdAt)
        const failed = yield* Effect.result(
          fence.transaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                VALUES (
                  ${rollbackCycleId},
                  ${sql.json(
                    makeClosureRowPayload({
                      contentHash: '2'.repeat(64),
                      cycleId: rollbackCycleId,
                      accountId: r.accountId,
                      entryDecisionHash: portfolio.entryDecisionHash,
                      closeDecisionHash: '2'.repeat(64),
                      strategyDecisionHash,
                      policyHash,
                      intentId: '0'.repeat(64),
                      riskDecisionId: '5'.repeat(64),
                      inputHash,
                      createdAt,
                      expiresAt,
                      deadlineAt,
                      padding: pad4Mb,
                    }),
                  )},
                  ${createdAt},
                  ${expiresAt}
                )
              `
              return yield* Effect.fail(new Error('injected commitClosing failure'))
            }),
          ),
        )
        expect(Result.isFailure(failed)).toBe(true)
        const [orphans] = yield* sql<{ readonly base: string; readonly meta: string }>`
          SELECT
            (SELECT count(*)::text FROM autonomous_cycle_paper_closures WHERE cycle_id = ${rollbackCycleId}) AS base,
            (SELECT count(*)::text FROM execution_cycle_closure_metadata WHERE cycle_id = ${rollbackCycleId}) AS meta
        `
        expect(orphans).toEqual({ base: '0', meta: '0' })
      }),
    )
  }, 60_000)
})
