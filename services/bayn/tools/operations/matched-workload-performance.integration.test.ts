import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted } from 'effect'

import { postgresMigrations } from '@/src/db/postgres-migrations'
import { WriterFence, WriterFenceLive } from '@/src/execution/writer-fence'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { prepareClonedPostgres } from '@/src/testing/postgres-template.test-support'
import { runComparePayload } from '@/tools/operations/execution-performance'
import { makeCountingPgLayer, runFillToConfirmationScenario } from '@/tools/operations/matched-workload-arm'
import {
  ALL_MATCHED_WORKLOAD_LOADS,
  ALL_MATCHED_WORKLOAD_SCENARIOS,
  type MatchedArmRunOutput,
} from '@/tools/operations/matched-workload-core'
import { runMatchedWorkloadBenchmark } from '@/tools/operations/matched-workload-performance'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const baynDir = resolve(import.meta.dir, '../..')

const withMigratedDb = async <A>(fn: (dbUrl: string) => Promise<A>): Promise<A> => {
  const template = await prepareClonedPostgres(baynTestPostgresUrl!, async (url) => {
    const rt = ManagedRuntime.make(
      PgClient.layer({ url: Redacted.make(url), maxConnections: 1 }).pipe(Layer.provideMerge(NodeServices.layer)),
    )
    try {
      await rt.runPromise(postgresMigrations)
    } finally {
      await rt.dispose()
    }
  })
  const db = await template.clone()
  try {
    return await fn(db.url)
  } finally {
    await db.dispose().catch(() => {})
    await template.dispose().catch(() => {})
  }
}

describePostgres('matched-workload PostgreSQL integration', () => {
  test('counts executed statements at the connection boundary (ignoring fragments, capturing WriterFence & withTransaction)', async () => {
    const pg = makeCountingPgLayer(baynTestPostgresUrl!, 2)
    const runtime = ManagedRuntime.make(WriterFenceLive.pipe(Layer.provideMerge(pg.layer)))
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const fence = yield* WriterFence
          const c = pg.get()

          // Nested SQL fragment must add 0; only the outer executed statement counts.
          c.reset()
          c.resume()
          const frag = sql`true`
          expect(c.snapshot().count).toBe(0)
          yield* sql`SELECT 1 WHERE ${frag}`
          c.pause()
          expect(c.snapshot().count).toBe(1)

          // WriterFence.transaction runs BEGIN + pg_try_advisory_xact_lock + pg_locks check + body + COMMIT = 5.
          c.reset()
          c.resume()
          yield* fence.transaction(sql`SELECT 1`)
          c.pause()
          expect(c.snapshot().count).toBe(5)

          // Top-level withTransaction runs BEGIN + body + COMMIT = 3.
          c.reset()
          c.resume()
          yield* sql.withTransaction(sql`SELECT 1`)
          c.pause()
          expect(c.snapshot().count).toBe(3)
        }),
      )
    } finally {
      await runtime.dispose()
    }
  })

  test('exercises all 3 scenarios at observed and double arrival rates with real close recovery and independent PG readback', async () => {
    const report = await runMatchedWorkloadBenchmark(
      {
        scenarios: ALL_MATCHED_WORKLOAD_SCENARIOS,
        loads: ALL_MATCHED_WORKLOAD_LOADS,
        pairs: 1,
        warmUnits: 4,
        coldUnits: 1,
        warmupUnits: 1,
        tailFloor: 1000,
        referenceDir: baynDir,
        candidateDir: baynDir,
      },
      baynTestPostgresUrl!,
    )

    expect(report.schemaVersion).toBe('bayn.matched-workload-performance.v1')
    expect(report.comparisons).toHaveLength(
      ALL_MATCHED_WORKLOAD_SCENARIOS.length * ALL_MATCHED_WORKLOAD_LOADS.length * 2,
    )
    expect(report.armRuns).toHaveLength(ALL_MATCHED_WORKLOAD_SCENARIOS.length * ALL_MATCHED_WORKLOAD_LOADS.length * 2)
    expect(report.unmeasuredLimitations.length).toBeGreaterThanOrEqual(5)

    for (const run of report.armRuns) {
      expect(run.errorCount).toBe(0)
      if (run.scenario === 'fill-to-confirmation') {
        expect(run.boundaryKind).toBe('local-controller-pg-boundary')
      } else {
        expect(run.boundaryKind).toBe('component-only')
      }
      for (const phase of [run.cold, run.warm]) {
        expect(phase.completeness.lostEligibleWork).toBe(0)
        expect(phase.completeness.extraOrders).toBe(0)
        expect(phase.completeness.duplicatePaidCalls).toBe(0)
        expect(phase.completeness.financialMismatches).toBe(0)
        expect(phase.metrics.latency.tailStatus).toBe('INCONCLUSIVE_BELOW_FLOOR')
        expect(phase.totalSqlStatements).toBeGreaterThan(0)
        expect(phase.totalWalBytes).toBeGreaterThan(0)
        expect(phase.totalWallMs).toBeGreaterThan(0)
        expect(phase.arrivalSchedule.scheduledUnits).toBe(phase.completeness.eligibleUnits)
        expect(phase.arrivalSchedule.serviceMs.count).toBe(phase.arrivalSchedule.startedUnits)
        expect(phase.arrivalSchedule.achievedRatePerSec).toBeCloseTo(
          phase.arrivalSchedule.startedUnits > 0 ? (phase.arrivalSchedule.startedUnits * 1_000) / phase.totalWallMs : 0,
          6,
        )
        if (run.scenario === 'entry-due-to-submit' || run.scenario === 'managed-positions-exit-advice') {
          expect(phase.totalJevCalls).toBeGreaterThan(0)
        }
        if (run.scenario === 'fill-to-confirmation') {
          expect(phase.fillBoundaries).toBeDefined()
          expect(phase.fillBoundaries!.unverifiedTransferCount).toBe(0)
          expect(phase.fillBoundaries!.invalidClockCount).toBe(0)
          expect(phase.fillBoundaries!.fillToReceiptLatency.count).toBe(phase.completeness.completedUnits)
          expect(phase.fillBoundaries!.finalFillToConfirmationLatency.count).toBe(phase.completeness.completedUnits)
          expect(phase.closeRecovery).toBeDefined()
          expect(phase.closeRecovery!.completedCyclesVerified).toBe(phase.completeness.completedUnits)
          // On HEAD (including #18064), full-fill close recovery settles in 1 pass with 0 extra refreshes.
          expect(phase.closeRecovery!.totalControllerPasses).toBe(phase.completeness.completedUnits)
          expect(phase.closeRecovery!.totalReconciliationRefreshes).toBe(0)
          expect(phase.closeRecovery!.totalPostMutationWaits).toBe(0)
        }
      }
    }

    for (const cmp of report.comparisons) {
      expect(
        cmp.comparison.failures.every((f) =>
          /^(CPU|RSS|WAL)_GROWTH_EXCEEDED:pair-\d+$|^P9[59]_REGRESSION_EXCEEDED$/.test(f),
        ),
      ).toBe(true)
      expect(cmp.comparison.inconclusiveReasons).toContain('TAIL_BELOW_FLOOR:pair-0')
      expect(runComparePayload(cmp.comparePayload)).toEqual(cmp.comparison)
    }
  }, 180_000)

  test('persists verified close-recovery rows readable directly from PostgreSQL tables', async () => {
    await withMigratedDb(async (dbUrl) => {
      const armScriptPath = resolve(import.meta.dir, 'matched-workload-arm.ts')
      const proc = Bun.spawnSync(
        [
          process.execPath,
          armScriptPath,
          '--arm',
          'candidate',
          '--pair-index',
          '0',
          '--scenario',
          'fill-to-confirmation',
          '--load',
          'observed',
          '--bayn-root',
          baynDir,
          '--cold-units',
          '1',
          '--warmup-units',
          '1',
          '--warm-units',
          '2',
          '--tail-floor',
          '1000',
        ],
        {
          env: { ...process.env, BAYN_TEST_POSTGRES_URL: dbUrl },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
      const marked = proc.stdout
        .toString()
        .trim()
        .split('\n')
        .findLast((line) => line.startsWith('MATCHED_WORKLOAD_ARM_JSON:'))
      expect(marked).toBeDefined()
      const output = JSON.parse(marked!.slice('MATCHED_WORKLOAD_ARM_JSON:'.length)) as MatchedArmRunOutput
      const expectedTotal = 1 + 1 + 2
      expect(output.errorCount).toBe(0)
      expect(output.cold.completeness.completedUnits).toBe(1)
      expect(output.warm.completeness.completedUnits).toBe(2)

      const rt = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(dbUrl), maxConnections: 1 }))
      try {
        const readback = await rt.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const [cycles] = yield* sql<{ readonly count: string }>`
              SELECT count(*)::text AS count FROM autonomous_cycles
              WHERE state = 'COMPLETED' AND terminal_at IS NOT NULL
            `
            const [closeIntents] = yield* sql<{ readonly count: string }>`
              SELECT count(*)::text AS count FROM intents
              WHERE state = 'TERMINAL' AND terminal_outcome = 'FILLED' AND client_order_id IS NOT NULL
                AND protection IS NULL
            `
            const [orders] = yield* sql<{ readonly count: string }>`
              SELECT count(*)::text AS count FROM orders
              WHERE status = 'FILLED' AND filled_quantity_atoms = quantity_atoms AND broker_order_id LIKE 'mw-close-ord-%'
            `
            const [recoveryEvents] = yield* sql<{ readonly count: string }>`
              SELECT count(*)::text AS count FROM mutation_events
              WHERE operation = 'SUBMIT' AND event_type = 'RECOVERY_FOUND' AND broker_order_id LIKE 'mw-close-ord-%'
            `
            const [receipts] = yield* sql<{ readonly count: string }>`
              SELECT count(*)::text AS count FROM accounting_receipts
              WHERE cardinality(transfer_ids) > 0
            `
            return {
              cycles: Number(cycles!.count),
              closeIntents: Number(closeIntents!.count),
              orders: Number(orders!.count),
              recoveryEvents: Number(recoveryEvents!.count),
              receipts: Number(receipts!.count),
            }
          }),
        )
        expect(readback.cycles).toBe(expectedTotal)
        expect(readback.closeIntents).toBe(expectedTotal)
        expect(readback.orders).toBe(expectedTotal)
        expect(readback.recoveryEvents).toBe(expectedTotal)
        expect(readback.receipts).toBe(expectedTotal * 2)
      } finally {
        await rt.dispose()
      }
    })
  }, 120_000)

  test('executes rolled-over fill sessions past day 0 (unitIndex=2000) with real PostgreSQL persistence', async () => {
    await withMigratedDb(async (dbUrl) => {
      const result = await runFillToConfirmationScenario(
        {
          arm: 'candidate',
          pairIndex: 0,
          scenario: 'fill-to-confirmation',
          load: 'observed',
          baynRoot: baynDir,
          postgresUrl: dbUrl,
          coldUnits: 1,
          warmupUnits: 0,
          warmUnits: 2,
          tailFloor: 1000,
        },
        2_000,
      )
      expect(result.errorCount).toBe(0)
      for (const phase of [result.cold, result.warm]) {
        expect(phase.completeness.lostEligibleWork).toBe(0)
        expect(phase.fillBoundaries?.unverifiedTransferCount).toBe(0)
        expect(phase.closeRecovery?.completedCyclesVerified).toBe(phase.completeness.completedUnits)
      }

      const rt = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(dbUrl), maxConnections: 1 }))
      try {
        const rows = await rt.runPromise(
          Effect.flatMap(
            PgClient.PgClient,
            (sql) =>
              sql<{ readonly session_date: string; readonly state: string }>`
                SELECT execution_session_date::text AS session_date, state
                FROM autonomous_cycles
                ORDER BY execution_session_date, entry_attempt_ordinal
              `,
          ),
        )
        expect(rows).toHaveLength(3)
        expect(rows.every((r) => r.state === 'COMPLETED' && r.session_date > '2026-09-04')).toBe(true)
      } finally {
        await rt.dispose()
      }
    })
  }, 120_000)

  test('loads the selected arm checkout directly without fallback and reports honest FAIL verdicts', async () => {
    const tempDirs: string[] = []
    try {
      // Negative: directory missing postgres-migrations.ts must fail closed, never fall back.
      const brokenDir = mkdtempSync(join(tmpdir(), 'bayn-mw-broken-'))
      tempDirs.push(brokenDir)
      await expect(
        runMatchedWorkloadBenchmark(
          {
            scenarios: ['managed-positions-exit-advice'],
            loads: ['observed'],
            pairs: 1,
            warmUnits: 1,
            coldUnits: 1,
            warmupUnits: 0,
            tailFloor: 1000,
            referenceDir: brokenDir,
            candidateDir: baynDir,
          },
          baynTestPostgresUrl!,
        ),
      ).rejects.toThrow(/postgres-migrations|Cannot find/)

      // Positive: symlinked candidate checkout with 1 extra SQL query inside readPositionHistory.
      const candidateDir = mkdtempSync(join(tmpdir(), 'bayn-mw-cand-'))
      tempDirs.push(candidateDir)
      for (const entry of readdirSync(baynDir)) {
        if (entry === 'src') continue
        symlinkSync(join(baynDir, entry), join(candidateDir, entry))
      }
      mkdirSync(join(candidateDir, 'src', 'db'), { recursive: true })
      for (const entry of readdirSync(join(baynDir, 'src'))) {
        if (entry === 'db') continue
        symlinkSync(join(baynDir, 'src', entry), join(candidateDir, 'src', entry))
      }
      for (const entry of readdirSync(join(baynDir, 'src', 'db'))) {
        if (entry === 'jev-exit-advice-postgres.ts') continue
        symlinkSync(join(baynDir, 'src', 'db', entry), join(candidateDir, 'src', 'db', entry))
      }
      const origSource = readFileSync(join(baynDir, 'src', 'db', 'jev-exit-advice-postgres.ts'), 'utf8')
      const needle = 'yield* setReadTxTimeout(sql, timeouts.statementTimeoutMs)'
      expect(origSource).toContain(needle)
      const patched = origSource.replace(needle, `${needle}\n          yield* sql\`SELECT 1\``)
      writeFileSync(join(candidateDir, 'src', 'db', 'jev-exit-advice-postgres.ts'), patched, 'utf8')

      const report = await runMatchedWorkloadBenchmark(
        {
          scenarios: ['managed-positions-exit-advice'],
          loads: ['observed'],
          pairs: 1,
          warmUnits: 2,
          coldUnits: 1,
          warmupUnits: 0,
          tailFloor: 1000,
          referenceDir: baynDir,
          candidateDir,
        },
        baynTestPostgresUrl!,
      )
      const refRun = report.armRuns.find((r) => r.arm === 'reference')!
      const candRun = report.armRuns.find((r) => r.arm === 'candidate')!
      expect(refRun.errorCount).toBe(0)
      expect(candRun.errorCount).toBe(0)
      expect(refRun.warm.completeness.lostEligibleWork).toBe(0)
      expect(candRun.warm.completeness.lostEligibleWork).toBe(0)
      expect(candRun.warm.totalSqlStatements).toBeGreaterThan(refRun.warm.totalSqlStatements)

      const warmCmp = report.comparisons.find((c) => c.phase === 'warm')!
      expect(warmCmp.comparison.verdict).toBe('FAIL')
      expect(warmCmp.comparison.failures).toContain('EXTRA_SQL_ROUND_TRIPS:pair-0')
      expect(report.overallVerdict).toBe('FAIL')
    } finally {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
