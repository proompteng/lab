import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { Data, Effect } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { sha256 } from '@/src/hash'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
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
import { readBoundedControllerBuildEvidence } from '@/tools/operations/postclose-controller-evidence/postgres'

class FakePgError extends Data.TaggedError('FakePgError')<{
  readonly code: string
  readonly message: string
}> {}

const mainKey = sha256('paper-main-controller-key')
const foreignKey = sha256('paper-macro-controller-key')
const revA = '3cee2b71a641363c11bca664642ebd9ce75a822f'
const revB = 'd8eaaea5b7f8fcb97169dc8e2b045d242dcc0ecf'
const digestA = `sha256:${sha256('image-a')}`
const digestB = `sha256:${sha256('image-b')}`

const makeRef = (id: number, sec: number, statusDiskBytes: number): ControllerObservationRef => ({
  observationId: String(id),
  version: String(500 + id),
  recordedAt: `2026-12-08T14:30:${String(sec).padStart(2, '0')}.000000Z`,
  statusDiskBytes,
})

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

  test('detects only PostgreSQL 57014 statement_timeout, not 42501 permission denials', () => {
    expect(isStatementTimeoutError({ code: '57014', message: 'query_canceled' })).toBe(true)
    expect(
      isStatementTimeoutError({
        cause: { reason: { message: 'ERROR: canceling statement due to statement timeout' } },
      }),
    ).toBe(true)
    expect(
      isStatementTimeoutError({ code: '42501', message: 'permission denied for table native_arrival_events' }),
    ).toBe(false)
  })
})

describe('post-close bounded controller evidence mock SQL failure modes', () => {
  const makeMockSql = (options: {
    readonly isInRecovery?: boolean
    readonly refs: readonly ControllerObservationRef[]
    readonly onChunk: (ids: readonly string[]) => Effect.Effect<readonly ControllerBuildGroup[], FakePgError>
  }) => {
    const handler = (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
      const statement = parts.join('?').trimStart()
      if (statement.startsWith('SET ')) return Effect.succeed([])
      if (statement.includes('pg_is_in_recovery')) {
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
      if (statement.includes('FROM public.authority_generations')) {
        return Effect.succeed([{ key: mainKey }])
      }
      if (statement.includes('pg_column_size(status)')) {
        return Effect.succeed(options.refs)
      }
      if (statement.includes('FROM unnest(')) {
        const ids = values[0] as readonly string[]
        return options.onChunk(ids)
      }
      return Effect.die(`Unexpected SQL in mock: ${statement}`)
    }
    return postgresQueryFixture(
      Object.assign(handler, {
        unsafe: () => Effect.succeed([]),
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      }),
    )
  }

  test('adaptively halves a timed-out chunk on SQLSTATE 57014 and finishes losslessly', async () => {
    const refs = [makeRef(1, 1, 10_000), makeRef(2, 2, 10_000), makeRef(3, 3, 10_000), makeRef(4, 4, 10_000)]
    const attemptedSizes: number[] = []
    const sql = makeMockSql({
      refs,
      onChunk: (ids) => {
        attemptedSizes.push(ids.length)
        if (ids.length > 2) {
          return Effect.fail(
            new FakePgError({ code: '57014', message: 'canceling statement due to statement timeout' }),
          )
        }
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
      readBoundedControllerBuildEvidence(sql, {
        accountId: 'paper-main-0001',
        brokerEnvironment: BrokerEnvironment.Sandbox,
        startAt: '2026-12-08T14:30:00Z',
        endAtExclusive: '2026-12-08T21:00:00Z',
        maxRowsPerChunk: 4,
        maxDiskBytesPerChunk: 1_000_000,
      }),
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

  test('returns structured TRUNCATED with exact cursor when a single row times out', async () => {
    const refs = [makeRef(1, 1, 10_000), makeRef(2, 2, 900_000)]
    const sql = makeMockSql({
      refs,
      onChunk: (ids) => {
        if (ids.includes('2')) {
          return Effect.fail(
            new FakePgError({ code: '57014', message: 'canceling statement due to statement timeout' }),
          )
        }
        return Effect.succeed([{ rev: revA, digest: digestA, n: 1, lo: refs[0]!.recordedAt, hi: refs[0]!.recordedAt }])
      },
    })
    const result = await Effect.runPromise(
      readBoundedControllerBuildEvidence(sql, {
        accountId: 'paper-main-0001',
        brokerEnvironment: BrokerEnvironment.Sandbox,
        startAt: '2026-12-08T14:30:00Z',
        endAtExclusive: '2026-12-08T21:00:00Z',
        maxRowsPerChunk: 2,
        maxDiskBytesPerChunk: 2_000_000,
      }),
    )
    expect(result.status).toBe(ControllerBuildCoverageStatus.Truncated)
    expect(result.complete).toBe(false)
    expect(result.truncationReason).toBe(ControllerBuildTruncationReason.SingleRowStatementTimeout)
    expect(result.coverage.coveredThroughObservationId).toBe('1')
    expect(result.coverage.nextObservationId).toBe('2')
    expect(result.coverage.remainingObservations).toBe(1)
  })

  test('fails closed on non-timeout 42501 errors, foreign keys, primary targets, and xmin integrity mismatch', async () => {
    const refs = [makeRef(1, 1, 10_000)]

    const deniedSql = makeMockSql({
      refs,
      onChunk: () => Effect.fail(new FakePgError({ code: '42501', message: 'permission denied' })),
    })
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
    })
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
        readBoundedControllerBuildEvidence(makeMockSql({ refs, onChunk: () => Effect.succeed([]) }), {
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
        readBoundedControllerBuildEvidence(makeMockSql({ refs, onChunk: () => Effect.succeed([]) }), {
          accountId: 'paper-main-0001',
          brokerEnvironment: BrokerEnvironment.Sandbox,
          startAt: '2026-12-08T14:30:00Z',
          endAtExclusive: '2026-12-08T21:00:00Z',
        }),
      ),
    )
    expect(mismatchErr.code).toBe('INTEGRITY_MISMATCH')
  })

  test('writes standby-witness atomically, preserves SHA-256 readback, and refuses overwrite of existing files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-postclose-atomic-'))
    try {
      const target = join(dir, 'standby-witness.json')
      const payload: PostcloseStandbyWitness = {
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
          sealedBindingSha256: sha256('dec8-binding'),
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
      }

      const receipt = await Effect.runPromise(writeAtomicJsonArtifact(target, payload))
      expect(receipt.bytes).toBeGreaterThan(0)
      expect(readdirSync(dir)).toEqual(['standby-witness.json'])
      expect(JSON.parse(readFileSync(target, 'utf8')).scope.promotionEligible).toBe(false)

      // Refuses to overwrite existing file (including a pre-existing 0-byte sealed failure artifact)
      const sealedZeroByte = join(dir, 'orig-zero.json')
      writeFileSync(sealedZeroByte, '')
      const overwriteErr = await Effect.runPromise(Effect.flip(writeAtomicJsonArtifact(sealedZeroByte, payload)))
      expect(overwriteErr.code).toBe('OUTPUT_EXISTS')
      expect(readFileSync(sealedZeroByte).byteLength).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
