import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted } from 'effect'
import type { SqlClient } from 'effect/sql'

import { WriterFence, WriterFenceLive } from '@/src/execution/writer-fence'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { runComparePayload } from '@/tools/operations/execution-performance'
import { createConnectionCountingSql } from '@/tools/operations/matched-workload-arm'
import { ALL_MATCHED_WORKLOAD_LOADS, ALL_MATCHED_WORKLOAD_SCENARIOS } from '@/tools/operations/matched-workload-core'
import { runMatchedWorkloadBenchmark } from '@/tools/operations/matched-workload-performance'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

describePostgres('matched-workload PostgreSQL integration', () => {
  test('counts executed statements at the connection boundary (ignoring fragments, capturing WriterFence & withTransaction)', async () => {
    let counter: ReturnType<typeof createConnectionCountingSql> | undefined
    const basePgLayer = PgClient.layer({ url: Redacted.make(baynTestPostgresUrl!), maxConnections: 2 }).pipe(
      Layer.provideMerge(NodeServices.layer),
    )
    const countingPgLayer = Layer.effect(
      PgClient.PgClient,
      Effect.map(PgClient.PgClient, (base) => {
        counter = createConnectionCountingSql(base)
        return counter.sql as PgClient.PgClient & SqlClient.SqlClient
      }),
    ).pipe(Layer.provide(basePgLayer))

    const runtime = ManagedRuntime.make(WriterFenceLive.pipe(Layer.provideMerge(countingPgLayer)))
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const fence = yield* WriterFence
          const c = counter!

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
    const baynDir = resolve(import.meta.dir, '../..')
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
        expect(phase.arrivalSchedule.scheduledUnits).toBe(phase.completeness.eligibleUnits)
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
})
