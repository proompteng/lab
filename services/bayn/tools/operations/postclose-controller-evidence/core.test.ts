import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Stream } from 'effect'
import { Reactivity } from 'effect/reactivity'
import type { Connection } from 'effect/sql/SqlConnection'
import { AuthorizationError, SqlError, StatementTimeoutError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '@/src/broker/identity'
import { atTestTime, provideTestLayer } from '@/src/effect-test-support'
import { sha256 } from '@/src/hash'
import { makePostgresFixture } from '@/src/testing/postgres-fixture.test-support'
import { writeAtomicJsonArtifact } from '@/tools/operations/postclose-controller-evidence/cli'
import {
  ControllerBuildCoverageStatus,
  ControllerBuildTruncationReason,
  DiagnosticEvidenceClass,
  buildControllerEvidenceResult,
  defaultOmittedAndUnmeasuredSources,
  isStatementTimeoutError,
  mergeBuildGroups,
  planByteBudgetedChunks,
  sortedBuildGroups,
  type ControllerBuildGroup,
  type ControllerObservationRef,
  type PostcloseStandbyWitness,
} from '@/tools/operations/postclose-controller-evidence/core'
import {
  readBoundedControllerBuildEvidence,
  readPostcloseStandbyWitness,
} from '@/tools/operations/postclose-controller-evidence/postgres'

const mainKey = sha256('paper-main-controller-key')
const foreignKey = sha256('paper-macro-controller-key')
const revA = '3cee2b71a641363c11bca664642ebd9ce75a822f'
const revB = 'd8eaaea5b7f8fcb97169dc8e2b045d242dcc0ecf'
const digestA = `sha256:${sha256('image-a')}`
const digestB = `sha256:${sha256('image-b')}`

const makeTimeoutSqlError = (): SqlError =>
  new SqlError({
    reason: new StatementTimeoutError({
      message: 'canceling statement due to statement timeout',
      cause: { code: '57014', message: 'canceling statement due to statement timeout' },
    }),
  })

const makePermissionSqlError = (): SqlError =>
  new SqlError({
    reason: new AuthorizationError({
      message: 'permission denied',
      cause: { code: '42501', message: 'permission denied' },
    }),
  })

const makeRef = (id: number, sec: number, statusDiskBytes: number): ControllerObservationRef => ({
  observationId: String(id),
  version: String(500 + id),
  recordedAt: `2026-12-08T14:30:${String(sec).padStart(2, '0')}.000000Z`,
  statusDiskBytes,
})

const makeWitnessPayload = (sealedLabel: string): PostcloseStandbyWitness => ({
  schemaVersion: 'bayn.postclose-standby-witness.v1',
  queriedAt: '2026-12-08T21:15:00.000000Z',
  standbyVerified: true,
  standby: { dbUser: 'bayn_audit_ro', isInRecovery: true, transactionReadOnly: true, replayLagSeconds: 0.2 },
  scope: {
    accountId: 'paper-main-0001',
    brokerEnvironment: BrokerEnvironment.Sandbox,
    sessionDate: '2026-12-08',
    startAt: '2026-12-08T14:30:00Z',
    endAtExclusive: '2026-12-08T21:00:00Z',
    controllerKeys: [mainKey],
    promotionEligible: false,
    evidenceClass: DiagnosticEvidenceClass.DiagnosticOnlyNonQualifying,
    sealedBindingSha256: sha256(sealedLabel),
  },
  brokerObs: [],
  controllerBuilds: buildControllerEvidenceResult({
    scope: {
      accountId: 'paper-main-0001',
      brokerEnvironment: BrokerEnvironment.Sandbox,
      controllerKeys: [mainKey],
      startAt: '2026-12-08T14:30:00Z',
      endAtExclusive: '2026-12-08T21:00:00Z',
    },
    refs: [],
    scannedCount: 0,
    chunksCompleted: 0,
    chunksTimedOutAndSplit: 0,
    truncationReason: null,
    builds: new Map(),
  }),
  reconciliations: [],
  orderChurn: [],
  fillSlippage: [],
  omittedAndUnmeasuredSources: [...defaultOmittedAndUnmeasuredSources],
})

interface RecordedStatementTimeout {
  readonly statementTimeoutMs: number
  readonly lockTimeoutMs: number
  readonly stage: string
}

const makeMockSql = (options: {
  readonly isInRecovery?: boolean
  readonly refs: readonly ControllerObservationRef[]
  readonly onChunk: (
    ids: readonly string[],
    statementTimeoutMs: number,
  ) => Effect.Effect<readonly ControllerBuildGroup[], SqlError>
  readonly onQuery?: (
    stage: string,
    statementTimeoutMs: number,
    query: string,
    params: readonly unknown[],
  ) => Effect.Effect<void>
}) => {
  const recordedTimeouts: RecordedStatementTimeout[] = []
  let activeTimeout: { statementTimeoutMs: number; lockTimeoutMs: number } | null = null
  let identityQueryCount = 0

  const classifyStage = (query: string): string => {
    if (query.includes('pg_is_in_recovery')) return 'standbyIdentity'
    if (query.includes('FROM public.broker_observations')) return 'brokerObs'
    if (query.includes('FROM public.reconciliations')) return 'reconciliations'
    if (query.includes('FROM public.execution_order_churn_daily')) return 'orderChurn'
    if (query.includes('FROM public.execution_fill_slippage_daily')) return 'fillSlippage'
    if (query.includes('FROM public.authority_generations')) return 'controllerKeys'
    if (query.includes('pg_column_size(status)')) return 'observationRefs'
    if (query.includes('FROM unnest(')) return 'chunk'
    return 'other'
  }

  const execute = (query: string, params: readonly unknown[]): Effect.Effect<readonly unknown[], SqlError> => {
    const trimmed = query.trimStart()
    if (
      trimmed === 'BEGIN' ||
      trimmed === 'COMMIT' ||
      trimmed === 'ROLLBACK' ||
      trimmed.startsWith('SET TRANSACTION')
    ) {
      if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') activeTimeout = null
      return Effect.succeed([])
    }
    if (trimmed.includes('pg_catalog.set_config')) {
      const lockRaw = typeof params[0] === 'string' ? params[0] : ''
      const stmtRaw = typeof params[1] === 'string' ? params[1] : ''
      activeTimeout = {
        lockTimeoutMs: Number(lockRaw.replace(/ms$/, '')),
        statementTimeoutMs: Number(stmtRaw.replace(/ms$/, '')),
      }
      return Effect.succeed([])
    }

    const stage = classifyStage(trimmed)
    const timeoutMs = activeTimeout?.statementTimeoutMs ?? -1
    if (activeTimeout !== null) {
      recordedTimeouts.push({
        statementTimeoutMs: activeTimeout.statementTimeoutMs,
        lockTimeoutMs: activeTimeout.lockTimeoutMs,
        stage,
      })
    }

    const hook = options.onQuery === undefined ? Effect.void : options.onQuery(stage, timeoutMs, trimmed, params)

    return hook.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<readonly unknown[], SqlError> => {
          if (stage === 'standbyIdentity') {
            identityQueryCount += 1
            return Effect.succeed([
              {
                dbUser: 'bayn_audit_ro',
                isInRecovery: options.isInRecovery ?? true,
                transactionReadOnly: true,
                replayLagSeconds: 0.1,
                queriedAt: '2026-12-08T21:15:00.000000Z',
              },
            ])
          }
          if (stage === 'brokerObs') {
            return Effect.succeed([
              {
                account_id: 'paper-main-0001',
                source_revision: revB,
                available: true,
                completed_at: '2026-12-08T21:05:02.000000Z',
              },
            ])
          }
          if (stage === 'reconciliations') {
            return Effect.succeed([
              {
                account_id: 'paper-main-0001',
                status: 'EXACT',
                n: 1,
                hi: '2026-12-08T14:34:00.000000Z',
              },
            ])
          }
          if (stage === 'orderChurn' || stage === 'fillSlippage') {
            return Effect.succeed([])
          }
          if (stage === 'controllerKeys') {
            return Effect.succeed([{ key: mainKey }])
          }
          if (stage === 'observationRefs') {
            return Effect.succeed(options.refs)
          }
          if (stage === 'chunk') {
            const ids = params[0] as readonly string[]
            return options.onChunk(ids, timeoutMs)
          }
          return Effect.die(`Unexpected SQL in mock: ${trimmed}`)
        }),
      ),
    )
  }

  const connection: Connection = {
    execute: (sql, params) => execute(sql, params),
    executeRaw: (sql, params) => execute(sql, params),
    executeStream: () => Stream.die('executeStream is unused in postclose-controller-evidence'),
    executeValues: () => Effect.die('executeValues is unused in postclose-controller-evidence'),
    executeValuesUnprepared: () => Effect.die('executeValuesUnprepared is unused in postclose-controller-evidence'),
    executeUnprepared: (sql, params) => execute(sql, params),
  }

  const sql = Effect.runSync(
    provideTestLayer(
      makePostgresFixture({
        acquirer: Effect.succeed(connection),
        compiler: PgClient.makeCompiler(undefined, false),
        spanAttributes: [],
      }),
      Reactivity.layer,
    ),
  )

  return {
    sql,
    recordedTimeouts,
    getIdentityQueryCount: () => identityQueryCount,
  }
}

describe('post-close bounded controller evidence core', () => {
  test('packs byte-budgeted contiguous chunks and isolates oversized TOAST rows cleanly', () => {
    const refs = [
      makeRef(1, 1, 100_000),
      makeRef(2, 2, 150_000),
      makeRef(3, 3, 500_000), // exceeds 300_000 budget on its own -> isolated 1-row chunk
      makeRef(4, 4, 120_000),
      makeRef(5, 5, 120_000),
      makeRef(6, 6, 120_000),
    ]
    const chunks = planByteBudgetedChunks(refs, { maxRowsPerChunk: 4, maxDiskBytesPerChunk: 300_000 })
    expect(chunks.map((chunk) => chunk.map((row) => row.observationId))).toEqual([['1', '2'], ['3'], ['4', '5'], ['6']])
  })

  test('merges interleaved rolling-deploy build groups associatively and preserves MISSING', () => {
    const acc = new Map<string, ControllerBuildGroup>()
    mergeBuildGroups(acc, [
      { rev: revA, digest: digestA, n: 10, lo: '2026-12-08T14:30:01.000000Z', hi: '2026-12-08T15:00:00.000000Z' },
    ])
    mergeBuildGroups(acc, [
      { rev: revB, digest: digestB, n: 5, lo: '2026-12-08T15:00:05.000000Z', hi: '2026-12-08T15:05:00.000000Z' },
      { rev: revA, digest: digestA, n: 2, lo: '2026-12-08T15:01:00.000000Z', hi: '2026-12-08T15:02:00.000000Z' },
    ])
    mergeBuildGroups(acc, [
      { rev: 'MISSING', digest: 'MISSING', n: 1, lo: '2026-12-08T20:59:55.000000Z', hi: '2026-12-08T20:59:55.000000Z' },
    ])
    expect(sortedBuildGroups(acc)).toEqual([
      { rev: revA, digest: digestA, n: 12, lo: '2026-12-08T14:30:01.000000Z', hi: '2026-12-08T15:02:00.000000Z' },
      { rev: revB, digest: digestB, n: 5, lo: '2026-12-08T15:00:05.000000Z', hi: '2026-12-08T15:05:00.000000Z' },
      { rev: 'MISSING', digest: 'MISSING', n: 1, lo: '2026-12-08T20:59:55.000000Z', hi: '2026-12-08T20:59:55.000000Z' },
    ])
  })

  test('never marks partial coverage complete and exposes exact truncation cursor', () => {
    const refs = [makeRef(10, 1, 1000), makeRef(11, 2, 2000), makeRef(12, 3, 3000)]
    const acc = new Map<string, ControllerBuildGroup>()
    mergeBuildGroups(acc, [{ rev: revA, digest: digestA, n: 2, lo: refs[0]!.recordedAt, hi: refs[1]!.recordedAt }])
    const result = buildControllerEvidenceResult({
      scope: {
        accountId: 'paper-main-0001',
        brokerEnvironment: BrokerEnvironment.Sandbox,
        controllerKeys: [mainKey],
        startAt: '2026-12-08T14:30:00Z',
        endAtExclusive: '2026-12-08T21:00:00Z',
      },
      refs,
      scannedCount: 2,
      chunksCompleted: 1,
      chunksTimedOutAndSplit: 0,
      truncationReason: ControllerBuildTruncationReason.ChunkLimitExceeded,
      builds: acc,
    })
    expect(result.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(result.complete).toBe(false)
    expect(result.truncationReason).toBe(ControllerBuildTruncationReason.ChunkLimitExceeded)
    expect(result.coverage).toEqual({
      totalObservations: 3,
      scannedObservations: 2,
      remainingObservations: 1,
      totalStatusDiskBytes: 6000,
      scannedStatusDiskBytes: 3000,
      coveredThroughObservationId: '11',
      coveredThroughRecordedAt: refs[1]!.recordedAt,
      nextObservationId: '12',
      chunksCompleted: 1,
      chunksTimedOutAndSplit: 0,
    })
  })

  test('detects only PostgreSQL 57014 / StatementTimeoutError, not 42501 permission denials', () => {
    expect(isStatementTimeoutError(makeTimeoutSqlError())).toBe(true)
    expect(isStatementTimeoutError({ code: '57014', message: 'query_canceled' })).toBe(true)
    expect(
      isStatementTimeoutError({
        cause: { reason: { message: 'ERROR: canceling statement due to statement timeout' } },
      }),
    ).toBe(true)
    expect(isStatementTimeoutError(makePermissionSqlError())).toBe(false)
    expect(
      isStatementTimeoutError({ code: '42501', message: 'permission denied for table native_arrival_events' }),
    ).toBe(false)
  })
})

describe('post-close bounded controller evidence failure modes and monotonic budget regressions', () => {
  test('adaptively halves a timed-out chunk on SQLSTATE 57014 and finishes losslessly', async () => {
    const refs = [makeRef(1, 1, 10_000), makeRef(2, 2, 10_000), makeRef(3, 3, 10_000), makeRef(4, 4, 10_000)]
    const attemptedSizes: number[] = []
    const { sql } = makeMockSql({
      refs,
      onChunk: (ids) => {
        attemptedSizes.push(ids.length)
        if (ids.length > 2) return Effect.fail(makeTimeoutSqlError())
        const matched = refs.filter((ref) => ids.includes(ref.observationId))
        return Effect.succeed([
          {
            rev: revB,
            digest: digestB,
            n: matched.length,
            lo: matched[0]!.recordedAt,
            hi: matched[matched.length - 1]!.recordedAt,
          },
        ])
      },
    })
    const result = await Effect.runPromise(
      provideTestLayer(
        readBoundedControllerBuildEvidence(sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          maxRowsPerChunk: 4,
          maxDiskBytesPerChunk: 1_000_000,
        }),
        TestClock.layer(),
      ),
    )
    expect(attemptedSizes).toEqual([4, 2, 2])
    expect(result.status).toBe(ControllerBuildCoverageStatus.Complete)
    expect(result.complete).toBe(true)
    expect(result.coverage.chunksTimedOutAndSplit).toBe(1)
    expect(result.coverage.chunksCompleted).toBe(2)
    expect(result.coverage.scannedObservations).toBe(4)
    expect(result.builds).toEqual([
      { rev: revB, digest: digestB, n: 4, lo: refs[0]!.recordedAt, hi: refs[3]!.recordedAt },
    ])
  })

  test('returns structured TRUNCATED with exact cursor when a single row exhausts full chunkTimeoutMs', async () => {
    const refs = [makeRef(1, 1, 10_000), makeRef(2, 2, 900_000)]
    const { sql } = makeMockSql({
      refs,
      onChunk: (ids) => {
        if (ids.includes('2')) return Effect.fail(makeTimeoutSqlError())
        return Effect.succeed([{ rev: revA, digest: digestA, n: 1, lo: refs[0]!.recordedAt, hi: refs[0]!.recordedAt }])
      },
    })
    const result = await Effect.runPromise(
      provideTestLayer(
        readBoundedControllerBuildEvidence(sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          maxRowsPerChunk: 2,
          maxDiskBytesPerChunk: 2_000_000,
          chunkTimeoutMs: 2_000,
          maxTotalDurationMs: 20_000,
        }),
        TestClock.layer(),
      ),
    )
    expect(result.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(result.complete).toBe(false)
    expect(result.truncationReason).toBe(ControllerBuildTruncationReason.SingleRowStatementTimeout)
    expect(result.coverage.coveredThroughObservationId).toBe('1')
    expect(result.coverage.nextObservationId).toBe('2')
    expect(result.coverage.remainingObservations).toBe(1)
  })

  test('clamps every PG statement_timeout to remaining monotonic budget and checks deadline after the last query', async () => {
    const refs = [makeRef(1, 1, 10_000), makeRef(2, 2, 10_000)]
    const makeScenario = (lastChunkElapsedMs: number, jumpWallClockBackward: boolean) => {
      const mock = makeMockSql({
        refs,
        onQuery: (stage) =>
          Effect.gen(function* () {
            if (stage === 'standbyIdentity') yield* TestClock.adjust(10)
            else if (stage === 'controllerKeys') yield* TestClock.adjust(15)
            else if (stage === 'observationRefs') yield* TestClock.adjust(15)
          }),
        onChunk: (ids) =>
          Effect.gen(function* () {
            if (ids[0] === '1') {
              yield* TestClock.adjust(30)
              if (jumpWallClockBackward) {
                // Backward NTP jump on wall clock must NOT inflate remaining monotonic budget.
                yield* TestClock.setTime(0)
              }
            } else {
              yield* TestClock.adjust(lastChunkElapsedMs)
            }
            const matched = refs.filter((ref) => ids.includes(ref.observationId))
            return [
              {
                rev: revB,
                digest: digestB,
                n: matched.length,
                lo: matched[0]!.recordedAt,
                hi: matched[matched.length - 1]!.recordedAt,
              },
            ]
          }),
      })
      return mock
    }

    // 1. Last chunk hits exact 100ms deadline (10 + 15 + 15 + 30 + 30 = 100ms) -> MUST NOT claim COMPLETE.
    const exhaustedMock = makeScenario(30, true)
    const exhausted = await Effect.runPromise(
      provideTestLayer(
        atTestTime(1_000_000, () =>
          readBoundedControllerBuildEvidence(exhaustedMock.sql, {
            accountId: 'paper-main-0001',
            brokerEnvironment: BrokerEnvironment.Sandbox,
            startAt: '2026-12-08T14:30:00Z',
            endAtExclusive: '2026-12-08T21:00:00Z',
            maxRowsPerChunk: 1,
            chunkTimeoutMs: 2_000,
            maxTotalDurationMs: 100,
          }),
        ),
        TestClock.layer(),
      ),
    )
    expect(exhaustedMock.recordedTimeouts).toEqual([
      { stage: 'standbyIdentity', statementTimeoutMs: 100, lockTimeoutMs: 100 },
      { stage: 'controllerKeys', statementTimeoutMs: 90, lockTimeoutMs: 90 },
      { stage: 'observationRefs', statementTimeoutMs: 75, lockTimeoutMs: 75 },
      { stage: 'chunk', statementTimeoutMs: 60, lockTimeoutMs: 60 },
      { stage: 'chunk', statementTimeoutMs: 30, lockTimeoutMs: 30 },
    ])
    expect(exhausted.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(exhausted.complete).toBe(false)
    expect(exhausted.truncationReason).toBe(ControllerBuildTruncationReason.WallClockBudgetExceeded)
    expect(exhausted.coverage.scannedObservations).toBe(2)

    // 2. Last chunk finishes strictly before 100ms deadline (10 + 15 + 15 + 30 + 29 = 99ms) -> COMPLETE.
    const withinBudgetMock = makeScenario(29, true)
    const withinBudget = await Effect.runPromise(
      provideTestLayer(
        atTestTime(1_000_000, () =>
          readBoundedControllerBuildEvidence(withinBudgetMock.sql, {
            accountId: 'paper-main-0001',
            brokerEnvironment: BrokerEnvironment.Sandbox,
            startAt: '2026-12-08T14:30:00Z',
            endAtExclusive: '2026-12-08T21:00:00Z',
            maxRowsPerChunk: 1,
            chunkTimeoutMs: 2_000,
            maxTotalDurationMs: 100,
          }),
        ),
        TestClock.layer(),
      ),
    )
    expect(withinBudgetMock.recordedTimeouts.map((item) => item.statementTimeoutMs)).toEqual([100, 90, 75, 60, 30])
    expect(withinBudget.status).toBe(ControllerBuildCoverageStatus.Complete)
    expect(withinBudget.complete).toBe(true)
    expect(withinBudget.truncationReason).toBeNull()

    // 3. A single-row 57014 timeout caused by budget clamping reports WALL_CLOCK_BUDGET_EXCEEDED, not SINGLE_ROW_STATEMENT_TIMEOUT.
    const clampedTimeoutMock = makeMockSql({
      refs: [makeRef(1, 1, 10_000)],
      onQuery: (stage) => (stage === 'standbyIdentity' ? TestClock.adjust(70) : Effect.void),
      onChunk: (_ids, statementTimeoutMs) => {
        expect(statementTimeoutMs).toBe(30)
        return TestClock.adjust(30).pipe(Effect.andThen(Effect.fail(makeTimeoutSqlError())))
      },
    })
    const clampedTimeout = await Effect.runPromise(
      provideTestLayer(
        readBoundedControllerBuildEvidence(clampedTimeoutMock.sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          maxRowsPerChunk: 1,
          chunkTimeoutMs: 2_000,
          maxTotalDurationMs: 100,
        }),
        TestClock.layer(),
      ),
    )
    expect(clampedTimeout.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(clampedTimeout.complete).toBe(false)
    expect(clampedTimeout.truncationReason).toBe(ControllerBuildTruncationReason.WallClockBudgetExceeded)
    expect(clampedTimeout.coverage.nextObservationId).toBe('1')

    // 4. Empty interval that finishes at/past total budget must NOT claim EMPTY/complete=true.
    const emptyOverBudgetMock = makeMockSql({
      refs: [],
      onQuery: (stage) => (stage === 'observationRefs' ? TestClock.adjust(100) : Effect.void),
      onChunk: () => Effect.succeed([]),
    })
    const emptyOverBudget = await Effect.runPromise(
      provideTestLayer(
        readBoundedControllerBuildEvidence(emptyOverBudgetMock.sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          chunkTimeoutMs: 2_000,
          maxTotalDurationMs: 100,
        }),
        TestClock.layer(),
      ),
    )
    expect(emptyOverBudget.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(emptyOverBudget.complete).toBe(false)
    expect(emptyOverBudget.truncationReason).toBe(ControllerBuildTruncationReason.WallClockBudgetExceeded)

    // 5. Sub-millisecond remaining budget (<1ms) stops before launching another PG query (never sends 0ms or over-budget 1ms).
    const subMsMock = makeMockSql({
      refs,
      onChunk: (ids) => {
        if (ids[0] === '1') {
          return TestClock.adjust('99500 micros').pipe(
            Effect.as([{ rev: revA, digest: digestA, n: 1, lo: refs[0]!.recordedAt, hi: refs[0]!.recordedAt }]),
          )
        }
        return Effect.die('Second chunk must not run when <1ms monotonic budget remains')
      },
    })
    const subMsResult = await Effect.runPromise(
      provideTestLayer(
        readBoundedControllerBuildEvidence(subMsMock.sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          maxRowsPerChunk: 1,
          chunkTimeoutMs: 2_000,
          maxTotalDurationMs: 100,
        }),
        TestClock.layer(),
      ),
    )
    expect(subMsResult.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(subMsResult.complete).toBe(false)
    expect(subMsResult.truncationReason).toBe(ControllerBuildTruncationReason.WallClockBudgetExceeded)
    expect(subMsResult.coverage.scannedObservations).toBe(1)
    expect(subMsResult.coverage.nextObservationId).toBe('2')

    // 6. Budget exhausted before required setup stage fails closed instead of issuing 0ms statement_timeout.
    const setupExhaustedMock = makeMockSql({
      refs,
      onQuery: (stage) => (stage === 'standbyIdentity' ? TestClock.adjust(100) : Effect.void),
      onChunk: () => Effect.die('Chunk query must not run after setup exhausts budget'),
    })
    const setupExhaustedErr = await Effect.runPromise(
      provideTestLayer(
        Effect.flip(
          readBoundedControllerBuildEvidence(setupExhaustedMock.sql, {
            accountId: 'paper-main-0001',
            brokerEnvironment: BrokerEnvironment.Sandbox,
            startAt: '2026-12-08T14:30:00Z',
            endAtExclusive: '2026-12-08T21:00:00Z',
            chunkTimeoutMs: 2_000,
            maxTotalDurationMs: 100,
          }),
        ),
        TestClock.layer(),
      ),
    )
    expect(setupExhaustedErr.code).toBe('QUERY_FAILED')
    expect(setupExhaustedErr.message).toContain('Monotonic total budget exhausted before controller key resolution')
  })

  test('shares one monotonic budget and single standby identity probe across readPostcloseStandbyWitness', async () => {
    const refs = [makeRef(1, 1, 10_000)]
    const stageLatenciesMs: Record<string, number> = {
      standbyIdentity: 10,
      brokerObs: 15,
      reconciliations: 15,
      orderChurn: 10,
      fillSlippage: 10,
      controllerKeys: 10,
      observationRefs: 10,
    }
    const mock = makeMockSql({
      refs,
      onQuery: (stage) => {
        const delay = stageLatenciesMs[stage]
        return delay === undefined ? Effect.void : TestClock.adjust(delay)
      },
      onChunk: (ids, statementTimeoutMs) => {
        expect(statementTimeoutMs).toBe(20)
        return TestClock.adjust(25).pipe(
          Effect.as([{ rev: revA, digest: digestA, n: ids.length, lo: refs[0]!.recordedAt, hi: refs[0]!.recordedAt }]),
        )
      },
    })

    const witness = await Effect.runPromise(
      provideTestLayer(
        readPostcloseStandbyWitness(mock.sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          sessionDate: '2026-12-08',
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          subsectionTimeoutMs: 2_000,
          chunkTimeoutMs: 2_000,
          maxTotalDurationMs: 100,
        }),
        TestClock.layer(),
      ),
    )

    expect(mock.getIdentityQueryCount()).toBe(1)
    expect(mock.recordedTimeouts.map((item) => [item.stage, item.statementTimeoutMs])).toEqual([
      ['standbyIdentity', 100],
      ['brokerObs', 90],
      ['reconciliations', 75],
      ['orderChurn', 60],
      ['fillSlippage', 50],
      ['controllerKeys', 40],
      ['observationRefs', 30],
      ['chunk', 20],
    ])
    expect(witness.scope.promotionEligible).toBe(false)
    expect(witness.controllerBuilds.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(witness.controllerBuilds.complete).toBe(false)
    expect(witness.controllerBuilds.truncationReason).toBe(ControllerBuildTruncationReason.WallClockBudgetExceeded)
  })

  test('fails closed on non-timeout 42501 errors, foreign keys, primary targets, invalid timeouts, and xmin integrity mismatch', async () => {
    const refs = [makeRef(1, 1, 10_000)]

    const deniedSql = makeMockSql({
      refs,
      onChunk: () => Effect.fail(makePermissionSqlError()),
    }).sql
    const deniedErr = await Effect.runPromise(
      Effect.flip(
        readBoundedControllerBuildEvidence(deniedSql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
        }),
      ),
    )
    expect(deniedErr.code).toBe('QUERY_FAILED')

    const primarySql = makeMockSql({
      isInRecovery: false,
      refs,
      onChunk: () => Effect.succeed([]),
    }).sql
    const primaryErr = await Effect.runPromise(
      Effect.flip(
        readBoundedControllerBuildEvidence(primarySql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          requireStandby: true,
        }),
      ),
    )
    expect(primaryErr.code).toBe('STANDBY_REQUIRED')

    const unboundErr = await Effect.runPromise(
      Effect.flip(
        readBoundedControllerBuildEvidence(makeMockSql({ refs, onChunk: () => Effect.succeed([]) }).sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          explicitControllerKey: foreignKey,
        }),
      ),
    )
    expect(unboundErr.code).toBe('UNBOUND_CONTROLLER_KEY')

    const mismatchErr = await Effect.runPromise(
      Effect.flip(
        readBoundedControllerBuildEvidence(makeMockSql({ refs, onChunk: () => Effect.succeed([]) }).sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
        }),
      ),
    )
    expect(mismatchErr.code).toBe('INTEGRITY_MISMATCH')

    const invalidTimeoutErr = await Effect.runPromise(
      Effect.flip(
        readBoundedControllerBuildEvidence(makeMockSql({ refs, onChunk: () => Effect.succeed([]) }).sql, {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
          chunkTimeoutMs: 0,
        }),
      ),
    )
    expect(invalidTimeoutErr.code).toBe('INVALID_INPUT')
  })

  test('publishes standby-witness atomically with no-replace EEXIST semantics under concurrent writers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-postclose-atomic-'))
    try {
      // 1. Concurrent same-process writers racing on the exact same brand-new output path.
      const concurrentTarget = join(dir, 'concurrent-standby-witness.json')
      const payloads = Array.from({ length: 8 }, (_, index) => makeWitnessPayload(`concurrent-writer-${index}`))
      const outcomes = await Effect.runPromise(
        Effect.all(
          payloads.map((payload) => writeAtomicJsonArtifact(concurrentTarget, payload).pipe(Effect.result)),
          { concurrency: 'unbounded' },
        ),
      )
      const successes = outcomes.filter(Result.isSuccess)
      const failures = outcomes.filter(Result.isFailure)
      expect(successes).toHaveLength(1)
      expect(failures).toHaveLength(payloads.length - 1)

      const winner = successes[0]!.success
      for (const failed of failures) {
        expect(failed.failure.code).toBe('OUTPUT_EXISTS')
        expect((failed.failure.cause as { readonly code?: string } | undefined)?.code).toBe('EEXIST')
      }

      const publishedBytes = readFileSync(concurrentTarget)
      expect(publishedBytes.byteLength).toBe(winner.bytes)
      expect(sha256(publishedBytes)).toBe(winner.sha256)
      const publishedStat = statSync(concurrentTarget)
      expect(publishedStat.nlink).toBe(1)
      expect(publishedStat.mode & 0o777).toBe(0o600)
      const publishedJson = JSON.parse(publishedBytes.toString('utf8')) as PostcloseStandbyWitness
      expect(publishedJson.scope.promotionEligible).toBe(false)
      expect(payloads.map((p) => p.scope.sealedBindingSha256)).toContain(publishedJson.scope.sealedBindingSha256)
      expect(readdirSync(dir)).toEqual(['concurrent-standby-witness.json'])

      // 2. Real multi-process OS race via separate Bun worker processes targeting the same output path.
      const multiProcTarget = join(dir, 'multiproc-standby-witness.json')
      const workerScript = `
        import { Effect, Result } from 'effect'
        import { writeAtomicJsonArtifact } from './tools/operations/postclose-controller-evidence/cli'
        const target = process.argv[1]
        const payload = JSON.parse(process.argv[2])
        const outcome = await Effect.runPromise(writeAtomicJsonArtifact(target, payload).pipe(Effect.result))
        if (Result.isSuccess(outcome)) {
          process.stdout.write(JSON.stringify({ ok: true, receipt: outcome.success }) + '\\n')
        } else {
          process.stdout.write(JSON.stringify({
            ok: false,
            code: outcome.failure.code,
            errno: outcome.failure.cause?.code ?? null,
          }) + '\\n')
        }
      `
      const procPayloads = [makeWitnessPayload('proc-a'), makeWitnessPayload('proc-b'), makeWitnessPayload('proc-c')]
      const procs = procPayloads.map((payload) =>
        Bun.spawn([process.execPath, '-e', workerScript, multiProcTarget, JSON.stringify(payload)], {
          cwd: join(import.meta.dir, '../../..'),
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      const procOutputs = await Promise.all(
        procs.map(async (proc) => {
          const exitCode = await proc.exited
          const stdout = await new Response(proc.stdout).text()
          const stderr = await new Response(proc.stderr).text()
          expect(stderr).toBe('')
          expect(exitCode).toBe(0)
          return JSON.parse(stdout) as
            | {
                readonly ok: true
                readonly receipt: { readonly path: string; readonly sha256: string; readonly bytes: number }
              }
            | { readonly ok: false; readonly code: string; readonly errno: string | null }
        }),
      )
      const procWinners = procOutputs.filter((item) => item.ok)
      const procLosers = procOutputs.filter((item) => !item.ok)
      expect(procWinners).toHaveLength(1)
      expect(procLosers).toHaveLength(procPayloads.length - 1)
      for (const loser of procLosers) {
        expect(loser.code).toBe('OUTPUT_EXISTS')
        expect(loser.errno).toBe('EEXIST')
      }
      const multiProcBytes = readFileSync(multiProcTarget)
      expect(sha256(multiProcBytes)).toBe(procWinners[0]!.receipt.sha256)
      expect(statSync(multiProcTarget).nlink).toBe(1)

      // 3. Refuses to overwrite a pre-existing 0-byte sealed failure artifact and a dangling symlink.
      const sealedZeroByte = join(dir, 'orig-zero.json')
      writeFileSync(sealedZeroByte, '')
      const zeroStatBefore = statSync(sealedZeroByte)
      const overwriteErr = await Effect.runPromise(Effect.flip(writeAtomicJsonArtifact(sealedZeroByte, payloads[0]!)))
      expect(overwriteErr.code).toBe('OUTPUT_EXISTS')
      expect((overwriteErr.cause as { readonly code?: string } | undefined)?.code).toBe('EEXIST')
      expect(readFileSync(sealedZeroByte).byteLength).toBe(0)
      expect(statSync(sealedZeroByte).ino).toBe(zeroStatBefore.ino)

      const danglingLink = join(dir, 'dangling-witness.json')
      symlinkSync(join(dir, 'does-not-exist.json'), danglingLink)
      const symlinkErr = await Effect.runPromise(Effect.flip(writeAtomicJsonArtifact(danglingLink, payloads[0]!)))
      expect(symlinkErr.code).toBe('OUTPUT_EXISTS')
      expect((symlinkErr.cause as { readonly code?: string } | undefined)?.code).toBe('EEXIST')
      expect(lstatSync(danglingLink).isSymbolicLink()).toBe(true)

      expect(readdirSync(dir).sort()).toEqual([
        'concurrent-standby-witness.json',
        'dangling-witness.json',
        'multiproc-standby-witness.json',
        'orig-zero.json',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
