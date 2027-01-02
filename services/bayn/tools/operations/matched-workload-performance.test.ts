import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import { DEFAULT_TAIL_SAMPLE_FLOOR } from '../../src/system-assessment/execution-performance'
import { runComparePayload } from './execution-performance'
import { runScheduledPhase } from './matched-workload-arm'
import {
  aggregateVerdict,
  ALL_MATCHED_WORKLOAD_LOADS,
  ALL_MATCHED_WORKLOAD_SCENARIOS,
  buildAlternatingSchedule,
  buildArmPhaseReport,
  compareMatchedArmSeries,
  computeAchievedRatePerSec,
  evaluateArrivalSlot,
  LOCAL_WORKLOAD_LIMITATIONS,
  parseMatchedWorkloadArgs,
  planFillUnitSessionSlot,
  SCENARIO_PROFILES,
  summarizeFillBoundaries,
  UNMEASURED_FILL_STAGES,
  validateLocalTestPostgresUrl,
  verifyTransferIdMatch,
} from './matched-workload-core'

const makeSyntheticArmPhase = (overrides: {
  readonly scenario: (typeof ALL_MATCHED_WORKLOAD_SCENARIOS)[number]
  readonly load: (typeof ALL_MATCHED_WORKLOAD_LOADS)[number]
  readonly phase: 'cold' | 'warm'
  readonly eligibleUnits: number
  readonly observedLatenciesMs: readonly number[]
  readonly workIds?: readonly string[]
  readonly sqlStatements?: number
  readonly jevCalls?: number
  readonly cpuMs?: number
  readonly walBytes?: number
  readonly lostEligibleWork?: number
  readonly incompleteCycles?: number
  readonly financialMismatches?: number
  readonly missedBeforeStart?: number
}) => {
  const workIds = overrides.workIds ?? Array.from({ length: overrides.eligibleUnits }, (_, i) => `work-${i}`)
  const lostEligibleWork = overrides.lostEligibleWork ?? overrides.eligibleUnits - overrides.observedLatenciesMs.length
  const spec = SCENARIO_PROFILES[overrides.scenario].arrival[overrides.load]
  const emptyLatency = {
    count: 0,
    totalEligible: overrides.eligibleUnits,
    censoredCount: overrides.eligibleUnits,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    tailStatus: 'INCONCLUSIVE_BELOW_FLOOR' as const,
  }
  return buildArmPhaseReport({
    scenario: overrides.scenario,
    load: overrides.load,
    phase: overrides.phase,
    eligibleUnits: overrides.eligibleUnits,
    observedUnitLatenciesMs: overrides.observedLatenciesMs,
    workIds,
    stageSamples: new Map([['stageA', overrides.observedLatenciesMs]]),
    observedStages: new Map(),
    arrivalSchedule: {
      targetRatePerSec: spec.targetRatePerSec,
      interArrivalMs: spec.interArrivalMs,
      achievedRatePerSec: spec.targetRatePerSec,
      scheduledUnits: overrides.eligibleUnits,
      startedUnits: overrides.eligibleUnits - (overrides.missedBeforeStart ?? 0),
      missedBeforeStart: overrides.missedBeforeStart ?? 0,
      releasedPreparedUnits: 0,
      lateStarts: 0,
      maxQueueWaitMs: 0,
      queueWaitMs: emptyLatency,
      serviceMs: emptyLatency,
    },
    totalWallMs: overrides.observedLatenciesMs.reduce((a, b) => a + b, 0),
    totalSqlStatements: overrides.sqlStatements ?? overrides.eligibleUnits * 2,
    totalJevCalls: overrides.jevCalls ?? 0,
    totalCpuMs: overrides.cpuMs ?? overrides.eligibleUnits * 0.5,
    peakRssBytes: 128 * 1024 * 1024,
    totalWalBytes: overrides.walBytes ?? overrides.eligibleUnits * 512,
    sqlStatementsByOperation: { op: overrides.sqlStatements ?? overrides.eligibleUnits * 2 },
    deadlineBudgetMs: 1000,
    stallThresholdMs: 250,
    tailFloor: DEFAULT_TAIL_SAMPLE_FLOOR,
    completeness: {
      eligibleUnits: overrides.eligibleUnits,
      completedUnits: overrides.observedLatenciesMs.length,
      missedUnits: overrides.eligibleUnits - overrides.observedLatenciesMs.length,
      missedBeforeStart: overrides.missedBeforeStart ?? 0,
      lostEligibleWork,
      incompleteCycles: overrides.incompleteCycles ?? 0,
      deadlineMisses: 0,
      stalledUnits: 0,
      duplicatePaidCalls: 0,
      extraOrders: 0,
      financialMismatches: overrides.financialMismatches ?? 0,
      verifiedReceipts: overrides.observedLatenciesMs.length,
      transferIdsVerifiedCount: 0,
    },
  })
}

describe('matched-workload-core', () => {
  test('alternating schedule flips order on every pair', () => {
    expect(buildAlternatingSchedule(5)).toEqual([
      { pairIndex: 0, order: ['reference', 'candidate'] },
      { pairIndex: 1, order: ['candidate', 'reference'] },
      { pairIndex: 2, order: ['reference', 'candidate'] },
      { pairIndex: 3, order: ['candidate', 'reference'] },
      { pairIndex: 4, order: ['reference', 'candidate'] },
    ])
    expect(() => buildAlternatingSchedule(0)).toThrow()
  })

  test('validates local _test PostgreSQL URLs and rejects remote/production targets', () => {
    expect(validateLocalTestPostgresUrl('postgresql://nobody@127.0.0.1:5432/bayn_test').pathname).toBe('/bayn_test')
    expect(validateLocalTestPostgresUrl('postgres://nobody@localhost:5432/my_unit_test').hostname).toBe('localhost')
    expect(() => validateLocalTestPostgresUrl(undefined)).toThrow()
    expect(() => validateLocalTestPostgresUrl('postgresql://user@prod.db.internal:5432/bayn_test')).toThrow()
    expect(() => validateLocalTestPostgresUrl('postgresql://user@127.0.0.1:5432/bayn')).toThrow()
    expect(() => validateLocalTestPostgresUrl('postgresql://user@127.0.0.1:5432/bayn_test?host=/tmp')).toThrow()
    expect(() => validateLocalTestPostgresUrl('postgresql://user@127.0.0.1:5432/bayn_test?dbname=prod')).toThrow()
  })

  test('parses CLI args with defaults and rejects invalid flags', () => {
    const parsed = parseMatchedWorkloadArgs([], '/workspace/lab/services/bayn')
    expect(parsed.help).toBe(false)
    if (!parsed.help) {
      expect(parsed.config.scenarios).toEqual(ALL_MATCHED_WORKLOAD_SCENARIOS)
      expect(parsed.config.loads).toEqual(ALL_MATCHED_WORKLOAD_LOADS)
      expect(parsed.config.pairs).toBe(5)
      expect(parsed.config.warmUnits).toBe(1000)
      expect(parsed.config.coldUnits).toBe(1)
      expect(parsed.config.tailFloor).toBe(DEFAULT_TAIL_SAMPLE_FLOOR)
    }
    expect(() => parseMatchedWorkloadArgs(['--bogus'], '/tmp')).toThrow()
    expect(() => parseMatchedWorkloadArgs(['--pairs', '0'], '/tmp')).toThrow()
    expect(() => parseMatchedWorkloadArgs(['--scenarios', 'unknown'], '/tmp')).toThrow()
  })

  test('arm and orchestrator have zero static runtime imports from ../../src/', () => {
    for (const file of ['matched-workload-arm.ts', 'matched-workload-performance.ts']) {
      const source = readFileSync(join(import.meta.dir, file), 'utf8')
      const importLines = [...source.matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map(
        (m) => m[1]!,
      )
      const staticSrcImports = importLines.filter((spec) => spec.startsWith('../../src/'))
      expect(staticSrcImports, `${file} must dynamically load all measured modules from --bayn-root`).toEqual([])
    }
  })

  test('enforces real arrival-rate semantics with queue wait and missed-before-start counting', () => {
    for (const scenario of ALL_MATCHED_WORKLOAD_SCENARIOS) {
      const profile = SCENARIO_PROFILES[scenario]
      expect(profile.arrival.double.interArrivalMs).toBe(profile.arrival.observed.interArrivalMs / 2)
      expect(profile.arrival.double.targetRatePerSec).toBeCloseTo(profile.arrival.observed.targetRatePerSec * 2, 6)
    }
    // Component scenarios must be explicitly labeled component-only, never end-to-end.
    expect(SCENARIO_PROFILES['entry-due-to-submit'].boundaryKind).toBe('component-only')
    expect(SCENARIO_PROFILES['entry-due-to-submit'].boundaryDescription).toContain('NOT end-to-end')
    expect(SCENARIO_PROFILES['managed-positions-exit-advice'].boundaryKind).toBe('component-only')
    expect(SCENARIO_PROFILES['managed-positions-exit-advice'].boundaryDescription).toContain('NOT end-to-end')
    expect(SCENARIO_PROFILES['fill-to-confirmation'].boundaryKind).toBe('local-controller-pg-boundary')

    const onTime = evaluateArrivalSlot({ unitIndex: 2, interArrivalMs: 100, elapsedMs: 120, deadlineBudgetMs: 500 })
    expect(onTime).toEqual({
      scheduledArrivalMs: 200,
      sleepMs: 80,
      effectiveStartMs: 200,
      queueWaitMs: 0,
      lateStart: false,
      missedBeforeStart: false,
    })

    const queued = evaluateArrivalSlot({ unitIndex: 2, interArrivalMs: 100, elapsedMs: 350, deadlineBudgetMs: 500 })
    expect(queued).toEqual({
      scheduledArrivalMs: 200,
      sleepMs: 0,
      effectiveStartMs: 350,
      queueWaitMs: 150,
      lateStart: true,
      missedBeforeStart: false,
    })

    const missed = evaluateArrivalSlot({ unitIndex: 2, interArrivalMs: 100, elapsedMs: 700, deadlineBudgetMs: 500 })
    expect(missed.missedBeforeStart).toBe(true)
    expect(missed.queueWaitMs).toBe(500)
    expect(computeAchievedRatePerSec(4, 1_000)).toBe(4)
    expect(computeAchievedRatePerSec(0, 1_000)).toBe(0)
    expect(computeAchievedRatePerSec(4, 0)).toBe(0)
  })

  test('runScheduledPhase uses real monotonic elapsed time across prep delays, WAL reads, and sleep overruns', async () => {
    const makeStubSql = (onQueryMs: () => number, advance: (ms: number) => void) =>
      ((strings: TemplateStringsArray) => {
        const text = strings.join(' ')
        return Effect.sync(() => {
          const delay = onQueryMs()
          if (delay > 0) advance(delay)
          return text.includes('pg_wal_lsn_diff') ? [{ bytes: '128' }] : [{ lsn: '0/100' }]
        })
      }) as unknown as PgClient.PgClient

    const makeStubCounter = () => ({
      sql: {} as PgClient.PgClient,
      rawSql: {} as PgClient.PgClient,
      reset: () => {},
      resume: () => {},
      pause: () => {},
      setOp: () => {},
      snapshot: () => ({ count: 2, byOp: { op: 2 } }),
    })

    const makeStageRec = () => {
      const samples = new Map<string, number[]>()
      return {
        samples,
        record: (stage: string, ms: number) => {
          const list = samples.get(stage)
          if (list !== undefined) list.push(ms)
          else samples.set(stage, [ms])
        },
      }
    }

    // 1. Preparation delay (fill-to-confirmation double: interArrivalMs = 75ms, deadlineBudgetMs = 2000ms)
    {
      let clock = 1_000
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'fill-to-confirmation',
          load: 'double',
          phase: 'warm',
          units: 3,
          tailFloor: 1000,
          counter: makeStubCounter(),
          baseSql: makeStubSql(
            () => 0,
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
          prepareUnit: () => Effect.sync(() => void (clock += 120)),
          executeUnit: () => Effect.sync(() => ((clock += 10), { ok: true })),
        }),
      )
      expect(res.errorCount).toBe(0)
      expect(res.report.arrivalSchedule.startedUnits).toBe(3)
      expect(res.report.arrivalSchedule.lateStarts).toBe(3)
      expect(res.report.arrivalSchedule.queueWaitMs.minMs).toBe(120)
      expect(res.report.totalWallMs).toBe(390)
      expect(res.report.arrivalSchedule.achievedRatePerSec).toBeCloseTo((3 * 1_000) / 390, 6)
      expect(res.report.arrivalSchedule.achievedRatePerSec).toBeLessThan(res.report.arrivalSchedule.targetRatePerSec)
    }

    // 2. WAL collection delay causing late starts and eventual missedBeforeStart
    {
      let clock = 500
      let walCalls = 0
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'fill-to-confirmation',
          load: 'double',
          phase: 'warm',
          units: 3,
          tailFloor: 1000,
          counter: makeStubCounter(),
          baseSql: makeStubSql(
            () => {
              walCalls += 1
              return walCalls === 2 ? 2_200 : 10
            },
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
          executeUnit: () => Effect.sync(() => ((clock += 5), { ok: true })),
        }),
      )
      expect(res.errorCount).toBe(0)
      expect(res.report.arrivalSchedule.startedUnits).toBe(1)
      expect(res.report.arrivalSchedule.missedBeforeStart).toBe(2)
      expect(res.report.completeness.lostEligibleWork).toBe(2)
      expect(res.report.completeness.deadlineMisses).toBe(2)
      expect(res.report.totalWallMs).toBe(2_225)
      expect(res.report.arrivalSchedule.achievedRatePerSec).toBeCloseTo((1 * 1_000) / 2_225, 6)
    }

    // 3. Sleep overrun shows up in queue wait, total latency, achieved rate, and comparison verdict
    {
      let clock = 0
      let sleeps = 0
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'entry-due-to-submit',
          load: 'double',
          phase: 'warm',
          units: 3,
          tailFloor: 1000,
          counter: makeStubCounter(),
          baseSql: makeStubSql(
            () => 0,
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) =>
            Effect.sync(() => {
              sleeps += 1
              clock += ms + (sleeps === 1 ? 60 : 2_100)
            }),
          executeUnit: () => Effect.sync(() => ((clock += 15), { ok: true })),
        }),
      )
      expect(res.errorCount).toBe(0)
      expect(res.report.arrivalSchedule.startedUnits).toBe(2)
      expect(res.report.arrivalSchedule.missedBeforeStart).toBe(1)
      expect(res.report.arrivalSchedule.lateStarts).toBe(2)
      expect(res.report.metrics.latency.maxMs).toBe(75)
      expect(res.report.completeness.lostEligibleWork).toBe(1)
      expect(res.report.arrivalSchedule.achievedRatePerSec).toBeLessThan(res.report.arrivalSchedule.targetRatePerSec)

      const base = makeSyntheticArmPhase({
        scenario: 'entry-due-to-submit',
        load: 'double',
        phase: 'warm',
        eligibleUnits: 3,
        observedLatenciesMs: [15, 15, 15],
        workIds: res.report.metrics.workIds,
      })
      const cmp = compareMatchedArmSeries({
        scenario: 'entry-due-to-submit',
        load: 'double',
        phase: 'warm',
        basePhases: [base],
        candidatePhases: [res.report],
        tailFloor: 1000,
      })
      expect(cmp.comparison.verdict).toBe('FAIL')
      expect(cmp.comparison.failures).toContain('LOST_ELIGIBLE_WORK:pair-0')
      expect(cmp.comparison.failures).toContain('NEW_DEADLINE_MISS:pair-0')
    }

    // 4. prepareUnit failure is captured into errorCount + lostEligibleWork instead of aborting
    {
      let clock = 0
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'fill-to-confirmation',
          load: 'observed',
          phase: 'warm',
          units: 2,
          tailFloor: 1000,
          counter: makeStubCounter(),
          baseSql: makeStubSql(
            () => 0,
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
          prepareUnit: (u) => (u === 0 ? Effect.fail(new Error('boom') as never) : Effect.succeed(u)),
          executeUnit: () => Effect.sync(() => ((clock += 5), { ok: true })),
        }),
      )
      expect(res.errorCount).toBe(1)
      expect(res.report.completeness.completedUnits).toBe(1)
      expect(res.report.completeness.lostEligibleWork).toBe(1)
    }

    // 5. Post-prepare misses (postWaitSlot and startSlot) release prepared units without polluting SQL counter;
    //    beforePrepSlot misses never prepare or release; release failures fail closed into errorCount.
    {
      let clock = 0
      let counterPaused = true
      const events: string[] = []
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'fill-to-confirmation',
          load: 'double',
          phase: 'warm',
          units: 5,
          tailFloor: 1000,
          counter: {
            sql: {} as PgClient.PgClient,
            rawSql: {} as PgClient.PgClient,
            reset: () => (counterPaused = true),
            resume: () => (counterPaused = false),
            pause: () => (counterPaused = true),
            setOp: () => {},
            snapshot: () => ({ count: 2, byOp: { op: 2 } }),
          },
          baseSql: makeStubSql(
            () => 0,
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
          prepareUnit: (u) =>
            Effect.sync(() => {
              events.push(`prep:${u}`)
              if (u === 1) clock += 2_200 // triggers postWaitSlot.missedBeforeStart (2200 - 75 >= 2000)
              return u
            }),
          onBeforeWalStart: (u) => {
            events.push(`beforeWal:${u}`)
            if (u === 3) clock += 50 // triggers startSlot.missedBeforeStart (2255 - 225 >= 2000), while unit 4 (2255 - 300 < 2000) still starts
          },
          releasePreparedUnit: (u) =>
            Effect.sync(() => {
              events.push(`release:${u}:paused=${counterPaused}`)
            }),
          executeUnit: (u) =>
            Effect.sync(() => {
              events.push(`exec:${u}`)
              clock += 5
              return { ok: true }
            }),
        }),
      )
      expect(events).toEqual([
        'prep:0',
        'beforeWal:0',
        'exec:0',
        'prep:1',
        'release:1:paused=true',
        'prep:3',
        'beforeWal:3',
        'release:3:paused=true',
        'prep:4',
        'beforeWal:4',
        'exec:4',
      ])
      expect(res.errorCount).toBe(0)
      expect(res.report.arrivalSchedule.startedUnits).toBe(2)
      expect(res.report.arrivalSchedule.missedBeforeStart).toBe(3)
      expect(res.report.arrivalSchedule.releasedPreparedUnits).toBe(2)
      expect(res.report.completeness.completedUnits).toBe(2)
      expect(res.report.completeness.lostEligibleWork).toBe(3)
      expect(res.report.completeness.deadlineMisses).toBe(3)
      expect(res.report.totalWallMs).toBe(2_260)
    }

    // 6. releasePreparedUnit failure increments errorCount without marking unit released
    {
      let clock = 0
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'fill-to-confirmation',
          load: 'double',
          phase: 'warm',
          units: 1,
          tailFloor: 1000,
          counter: makeStubCounter(),
          baseSql: makeStubSql(
            () => 0,
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
          prepareUnit: (u) => Effect.sync(() => ((clock += 2_100), u)),
          releasePreparedUnit: () => Effect.fail(new Error('release-failed') as never),
          executeUnit: () => Effect.sync(() => ({ ok: true })),
        }),
      )
      expect(res.errorCount).toBe(1)
      expect(res.report.arrivalSchedule.missedBeforeStart).toBe(1)
      expect(res.report.arrivalSchedule.releasedPreparedUnits).toBe(0)
      expect(res.report.completeness.lostEligibleWork).toBe(1)
    }

    // 7. Separates incompleteCycles from financialMismatches in reports and comparison failures
    {
      let clock = 0
      const res = await Effect.runPromise(
        runScheduledPhase({
          scenario: 'fill-to-confirmation',
          load: 'observed',
          phase: 'warm',
          units: 2,
          tailFloor: 1000,
          counter: makeStubCounter(),
          baseSql: makeStubSql(
            () => 0,
            (ms) => (clock += ms),
          ),
          stageRec: makeStageRec(),
          nowMs: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
          executeUnit: (u) =>
            Effect.sync(() => {
              clock += 5
              return u === 0
                ? {
                    ok: false,
                    verifiedReceipts: 1,
                    transferIdsVerifiedCount: 1,
                    incompleteCycles: 1,
                    financialMismatches: 0,
                  }
                : {
                    ok: false,
                    verifiedReceipts: 0,
                    transferIdsVerifiedCount: 0,
                    incompleteCycles: 0,
                    financialMismatches: 1,
                  }
            }),
        }),
      )
      expect(res.report.completeness.incompleteCycles).toBe(1)
      expect(res.report.completeness.financialMismatches).toBe(1)
      expect(res.report.completeness.lostEligibleWork).toBe(2)

      const base = makeSyntheticArmPhase({
        scenario: 'fill-to-confirmation',
        load: 'observed',
        phase: 'warm',
        eligibleUnits: 2,
        observedLatenciesMs: [5, 5],
        workIds: res.report.metrics.workIds,
      })
      const incompleteOnly = makeSyntheticArmPhase({
        scenario: 'fill-to-confirmation',
        load: 'observed',
        phase: 'warm',
        eligibleUnits: 2,
        observedLatenciesMs: [5],
        workIds: res.report.metrics.workIds,
        incompleteCycles: 1,
        financialMismatches: 0,
      })
      const cmpIncomplete = compareMatchedArmSeries({
        scenario: 'fill-to-confirmation',
        load: 'observed',
        phase: 'warm',
        basePhases: [base],
        candidatePhases: [incompleteOnly],
        tailFloor: 1000,
      })
      expect(cmpIncomplete.candidateCompleteness.incompleteCycles).toBe(1)
      expect(cmpIncomplete.candidateCompleteness.financialMismatches).toBe(0)
      expect(cmpIncomplete.comparison.verdict).toBe('FAIL')
      expect(cmpIncomplete.comparison.failures).toContain('LOST_ELIGIBLE_WORK:pair-0')
      expect(cmpIncomplete.comparison.failures).not.toContain('FINANCIAL_MISMATCH:pair-0')

      const mismatchOnly = makeSyntheticArmPhase({
        scenario: 'fill-to-confirmation',
        load: 'observed',
        phase: 'warm',
        eligibleUnits: 2,
        observedLatenciesMs: [5],
        workIds: res.report.metrics.workIds,
        incompleteCycles: 0,
        financialMismatches: 1,
      })
      const cmpMismatch = compareMatchedArmSeries({
        scenario: 'fill-to-confirmation',
        load: 'observed',
        phase: 'warm',
        basePhases: [base],
        candidatePhases: [mismatchOnly],
        tailFloor: 1000,
      })
      expect(cmpMismatch.candidateCompleteness.incompleteCycles).toBe(0)
      expect(cmpMismatch.candidateCompleteness.financialMismatches).toBe(1)
      expect(cmpMismatch.comparison.verdict).toBe('FAIL')
      expect(cmpMismatch.comparison.failures).toContain('LOST_ELIGIBLE_WORK:pair-0')
      expect(cmpMismatch.comparison.failures).toContain('FINANCIAL_MISMATCH:pair-0')
    }
  })

  test('planFillUnitSessionSlot keeps independent fill units on valid weekday sessions across all supported counts', () => {
    const base = {
      firstSessionDate: '2026-09-04',
      firstSessionOpenAt: '2026-09-04T14:00:00.000Z',
      firstSessionCloseAt: '2026-09-04T20:30:00.000Z',
      firstSessionStartAt: '2026-09-04T16:45:32.000Z',
      warmupAfterOpenMs: 60_000,
      submissionCutoffBeforeCloseMs: 60_000,
      flattenBeforeCloseMs: 120_000,
      stepMs: 10_000,
      unitDurationMs: 2_700,
    }
    const seenKeys = new Set<string>()
    let prevEntryAtMs = -1
    for (const unitIndex of [0, 1, 1_328, 1_329, 1_999, 2_000, 10_000, 50_000, 55_100]) {
      const slot = planFillUnitSessionSlot({ ...base, unitIndex })
      expect(slot.entryAtMs).toBeGreaterThan(prevEntryAtMs)
      prevEntryAtMs = slot.entryAtMs
      expect(slot.entryAtMs).toBeGreaterThanOrEqual(Date.parse(slot.submissionOpenAt))
      expect(slot.entryAtMs + base.unitDurationMs).toBeLessThan(Date.parse(slot.submissionCutoffAt))
      expect(slot.entryAtMs + base.unitDurationMs).toBeLessThan(
        Date.parse(slot.executionCloseAt) - base.flattenBeforeCloseMs,
      )
      expect(slot.executionOpenAt.startsWith(slot.sessionDate)).toBe(true)
      expect(slot.executionCloseAt.startsWith(slot.sessionDate)).toBe(true)
      const day = new Date(`${slot.sessionDate}T00:00:00.000Z`).getUTCDay()
      expect(day).not.toBe(0)
      expect(day).not.toBe(6)
      const prevDay = new Date(`${slot.previousSessionDate}T00:00:00.000Z`).getUTCDay()
      expect(prevDay).not.toBe(0)
      expect(prevDay).not.toBe(6)
      const key = `${slot.sessionDate}:${slot.entryAttemptOrdinal}`
      expect(seenKeys.has(key)).toBe(false)
      seenKeys.add(key)
    }
    // Friday 2026-09-04 rolls to Monday 2026-09-07 (never Saturday 2026-09-05 / Sunday 2026-09-06).
    const rolledSlot = planFillUnitSessionSlot({ ...base, unitIndex: 2_000 })
    expect(rolledSlot.dayOffset).toBeGreaterThanOrEqual(1)
    expect(rolledSlot.sessionDate).toBe('2026-09-07')

    // Late start past day 0 cutoff rolls cleanly to Monday 2026-09-07.
    const rolled = planFillUnitSessionSlot({
      ...base,
      firstSessionStartAt: '2026-09-04T20:29:00.000Z',
      unitIndex: 0,
    })
    expect(rolled.dayOffset).toBe(1)
    expect(rolled.sessionDate).toBe('2026-09-07')

    // Reject impossible session geometry, weekend start date, or invalid step.
    expect(() => planFillUnitSessionSlot({ ...base, unitIndex: -1 })).toThrow()
    expect(() => planFillUnitSessionSlot({ ...base, firstSessionDate: '2026-09-05', unitIndex: 0 })).toThrow()
    expect(() => planFillUnitSessionSlot({ ...base, stepMs: 2_700, unitIndex: 0 })).toThrow()
    expect(() =>
      planFillUnitSessionSlot({
        ...base,
        firstSessionCloseAt: '2026-09-04T14:02:00.000Z',
        unitIndex: 0,
      }),
    ).toThrow()
  })

  test('independent transfer ID verification rejects missing or mismatched journal posts even when receipt matches persisted row', () => {
    expect(
      verifyTransferIdMatch({
        capturedJournalTransferIds: ['10', '20'],
        receiptTransferIds: ['20', '10'],
        persistedTransferIds: ['10', '20'],
      }),
    ).toBe(true)
    expect(
      verifyTransferIdMatch({
        capturedJournalTransferIds: [],
        receiptTransferIds: ['10'],
        persistedTransferIds: ['10'],
      }),
    ).toBe(false)
    expect(
      verifyTransferIdMatch({
        capturedJournalTransferIds: ['99'],
        receiptTransferIds: ['10'],
        persistedTransferIds: ['10'],
      }),
    ).toBe(false)
    expect(
      verifyTransferIdMatch({
        capturedJournalTransferIds: ['10'],
        receiptTransferIds: ['10'],
        persistedTransferIds: ['11'],
      }),
    ).toBe(false)
  })

  test('summarizes real fill boundaries honestly and discloses unmeasured stages', () => {
    const summary = summarizeFillBoundaries(
      [
        {
          fillToReceiptMs: 12,
          finalFillToConfirmationMs: 28,
          measuredStagesMs: {
            orderAndFillIngest: 4,
            accountingPrepare: 5,
            ledgerPost: 1,
            receiptPersist: 2,
            closeRecoveryAndReconcile: 11,
            cycleFinish: 5,
          },
          transferIdsVerified: true,
          invalidClock: false,
        },
        {
          fillToReceiptMs: 15,
          finalFillToConfirmationMs: null,
          measuredStagesMs: {
            orderAndFillIngest: 5,
            accountingPrepare: 6,
            ledgerPost: 1,
            receiptPersist: 3,
            closeRecoveryAndReconcile: 14,
            cycleFinish: 0,
          },
          transferIdsVerified: false,
          invalidClock: false,
        },
      ],
      3,
      DEFAULT_TAIL_SAMPLE_FLOOR,
    )
    expect(summary.totalFills).toBe(2)
    expect(summary.fillToReceiptLatency.count).toBe(2)
    expect(summary.fillToReceiptLatency.censoredCount).toBe(1)
    expect(summary.finalFillToConfirmationLatency.count).toBe(1)
    expect(summary.finalFillToConfirmationLatency.censoredCount).toBe(2)
    expect(summary.unverifiedTransferCount).toBe(1)
    expect(summary.unmeasuredStages).toEqual(UNMEASURED_FILL_STAGES)
    expect(summary.measuredStagesMs.ledgerPost.p50Ms).toBe(1)
    expect(summary.measuredStagesMs.receiptPersist.maxMs).toBe(3)
    expect(summary.fillToReceiptLatency.tailStatus).toBe('INCONCLUSIVE_BELOW_FLOOR')
  })

  test('emitted comparePayload matches execution-performance.ts runComparePayload and marks insufficient tails INCONCLUSIVE', () => {
    const samples = Array.from({ length: 1000 }, (_, i) => i + 1)
    const faster = samples.map((v) => Math.max(1, Math.round(v * 0.9)))
    const basePhases = Array.from({ length: 5 }, () =>
      makeSyntheticArmPhase({
        scenario: 'managed-positions-exit-advice',
        load: 'observed',
        phase: 'warm',
        eligibleUnits: 1000,
        observedLatenciesMs: samples,
      }),
    )
    const candPhases = Array.from({ length: 5 }, () =>
      makeSyntheticArmPhase({
        scenario: 'managed-positions-exit-advice',
        load: 'observed',
        phase: 'warm',
        eligibleUnits: 1000,
        observedLatenciesMs: faster,
      }),
    )
    const compared = compareMatchedArmSeries({
      scenario: 'managed-positions-exit-advice',
      load: 'observed',
      phase: 'warm',
      basePhases,
      candidatePhases: candPhases,
      tailFloor: DEFAULT_TAIL_SAMPLE_FLOOR,
    })
    expect(compared.comparison.verdict).toBe('PASS')
    expect(runComparePayload(compared.comparePayload)).toEqual(compared.comparison)

    const coldCompared = compareMatchedArmSeries({
      scenario: 'managed-positions-exit-advice',
      load: 'observed',
      phase: 'cold',
      basePhases: [
        makeSyntheticArmPhase({
          scenario: 'managed-positions-exit-advice',
          load: 'observed',
          phase: 'cold',
          eligibleUnits: 1,
          observedLatenciesMs: [40],
        }),
      ],
      candidatePhases: [
        makeSyntheticArmPhase({
          scenario: 'managed-positions-exit-advice',
          load: 'observed',
          phase: 'cold',
          eligibleUnits: 1,
          observedLatenciesMs: [35],
        }),
      ],
      tailFloor: DEFAULT_TAIL_SAMPLE_FLOOR,
    })
    expect(coldCompared.comparison.verdict).toBe('INCONCLUSIVE')
    expect(coldCompared.comparison.inconclusiveReasons).toContain('TAIL_BELOW_FLOOR:pair-0')

    const dropped = compareMatchedArmSeries({
      scenario: 'entry-due-to-submit',
      load: 'double',
      phase: 'warm',
      basePhases: [
        makeSyntheticArmPhase({
          scenario: 'entry-due-to-submit',
          load: 'double',
          phase: 'warm',
          eligibleUnits: 1000,
          observedLatenciesMs: samples,
        }),
      ],
      candidatePhases: [
        makeSyntheticArmPhase({
          scenario: 'entry-due-to-submit',
          load: 'double',
          phase: 'warm',
          eligibleUnits: 1000,
          observedLatenciesMs: faster.slice(0, 999),
          lostEligibleWork: 1,
        }),
      ],
      tailFloor: DEFAULT_TAIL_SAMPLE_FLOOR,
    })
    expect(dropped.comparison.verdict).toBe('FAIL')
    expect(dropped.comparison.failures).toContain('LOST_ELIGIBLE_WORK:pair-0')
    expect(aggregateVerdict([compared, coldCompared])).toBe('INCONCLUSIVE')
    expect(aggregateVerdict([compared, dropped])).toBe('FAIL')
    expect(LOCAL_WORKLOAD_LIMITATIONS.length).toBeGreaterThanOrEqual(5)
  })

  test('CLI --help exits 0 and missing DB URL fails closed', () => {
    const cliPath = join(import.meta.dir, 'matched-workload-performance.ts')
    const help = Bun.spawnSync([process.execPath, cliPath, '--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString()).toContain('--scenarios')

    const noDb = Bun.spawnSync([process.execPath, cliPath, '--pairs', '1', '--units', '1'], {
      env: { ...process.env, BAYN_TEST_POSTGRES_URL: '' },
    })
    expect(noDb.exitCode).toBe(1)
    expect(noDb.stderr.toString()).toContain('BAYN_TEST_POSTGRES_URL')
  })
})
