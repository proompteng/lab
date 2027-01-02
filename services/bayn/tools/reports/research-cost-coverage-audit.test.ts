import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { NodeFileSystem } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import researchMigration from '@/migrations/0093_research_inference'
import harnessMigration from '@/migrations/0129_harness2_research'
import jevHarnessMigration from '@/migrations/0132_jev_harness2'
import jevEditorMigration from '@/migrations/0135_jev_editor_identity'
import structuredEditorMigration from '@/migrations/0138_jev_editor_structured_output'
import gepaEditorMigration from '@/migrations/0139_jev_gepa_editor'
import researchDetoastMigration from '@/migrations/0281_research_inference_detoast'
import { sha256 } from '@/src/hash'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import {
  assertAuditOutputPathOutsideRepo,
  auditPostgresResearchCostCoverage,
  buildResearchCostAuditReport,
  computeReservedCapacityWallTimePicoUsd,
  parseResearchCostAuditArguments,
  renderResearchCostAuditMarkdown,
  RESEARCH_COST_AUDIT_INPUT_SCHEMA_VERSION,
  runResearchCostAudit,
  validateWallTimeRateBasis,
  type UnpricedResearchAttemptRow,
} from './research-cost-coverage-audit'

const EVIDENCE_HASH = sha256('reviewed-reserved-capacity-evidence-2026-q4')

const makeAttemptRow = (seed: string, overrides?: Partial<UnpricedResearchAttemptRow>): UnpricedResearchAttemptRow => ({
  runId: sha256(`run-${seed}`),
  receiptHash: sha256(`receipt-${seed}`),
  createdAt: '2026-11-15T18:00:00.000Z',
  verifiedAt: null,
  receiptSchemaVersion: 'bayn.research-receipt.v1',
  outcome: 'COMPLETE',
  hasCostBasis: false,
  hasRun: true,
  runPayload: {
    schemaVersion: 'bayn.research-run.v1',
    policy: { model: 'qwen38-flamingo' },
    costBasis: null,
  },
  receiptPayload: {
    schemaVersion: 'bayn.research-receipt.v1',
    outcome: 'COMPLETE',
    startedAtMs: 1_794_765_595_000,
    completedAtMs: 1_794_765_596_001, // 1001ms
    servingIdentity: { model: 'qwen38-flamingo' },
    costPicoUsd: null,
  },
  ...overrides,
})

describe('read-only research cost-coverage audit & reserved-capacity wall-time estimator', () => {
  test('validates CLI arguments strictly, rejects write flags, and guards live & dangling symlinks into repo', () => {
    const parsed = Result.getOrThrow(parseResearchCostAuditArguments(['--postgres']))
    expect(parsed.kind).toBe('run')
    if (parsed.kind === 'run') {
      expect(parsed.source.kind).toBe('postgres')
      expect(parsed.rateBasis).toBeNull()
    }

    // Rejects unknown write flag (--apply) and half-specified rate basis
    expect(Result.isFailure(parseResearchCostAuditArguments(['--postgres', '--apply']))).toBe(true)
    expect(Result.isFailure(parseResearchCostAuditArguments(['--postgres', '--pico-usd-per-second', '1000']))).toBe(
      true,
    )
    expect(
      Result.isFailure(parseResearchCostAuditArguments(['--postgres', '--source-evidence-hash', EVIDENCE_HASH])),
    ).toBe(true)
    expect(
      Result.isFailure(validateWallTimeRateBasis({ picoUsdPerSecond: '0', sourceEvidenceHash: EVIDENCE_HASH })),
    ).toBe(true)

    // Output path guard rejects paths inside repo AND dangling symlinks pointing inside repo
    expect(Result.isFailure(assertAuditOutputPathOutsideRepo(resolve(import.meta.dir, 'forbidden.json')))).toBe(true)
    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-research-audit-symlink-'))
    try {
      const danglingToRepo = join(tempDir, 'dangling-into-repo.json')
      symlinkSync(resolve(import.meta.dir, 'does-not-exist-yet.json'), danglingToRepo)
      expect(Result.isFailure(assertAuditOutputPathOutsideRepo(danglingToRepo))).toBe(true)

      const danglingDirToRepo = join(tempDir, 'dangling-dir-into-repo')
      symlinkSync(resolve(import.meta.dir, 'nonexistent-subdir'), danglingDirToRepo)
      expect(Result.isFailure(assertAuditOutputPathOutsideRepo(join(danglingDirToRepo, 'report.json')))).toBe(true)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('computes exact reserved-capacity wall-time estimates strictly for COMPLETE unallocated rows and fails closed otherwise', () => {
    // Matches sealResearchReceipt: ceil(1001ms * 1_000_000_001 / 1000) = 1_001_000_002 picoUSD
    expect(computeReservedCapacityWallTimePicoUsd(1001, 1_000_000_001n)).toBe(1_001_000_002n)

    const completeValid = makeAttemptRow('complete-valid')
    const completeInvertedTs = makeAttemptRow('complete-inverted-ts', {
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v1',
        outcome: 'COMPLETE',
        startedAtMs: 2_000,
        completedAtMs: 1_000,
        servingIdentity: { model: 'qwen38-flamingo' },
        costPicoUsd: null,
      },
    })
    const completeHasBasis = makeAttemptRow('complete-has-basis', {
      hasCostBasis: true,
    })
    const expiredWithDuration = makeAttemptRow('expired-with-duration', {
      outcome: 'EXPIRED',
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v1',
        outcome: 'EXPIRED',
        startedAtMs: 1_000,
        completedAtMs: 181_000,
        servingIdentity: { model: 'qwen38-flamingo' },
        costPicoUsd: null,
      },
    })

    const auditOnly = Result.getOrThrow(
      buildResearchCostAuditReport({
        rows: [completeValid, completeInvertedTs, completeHasBasis, expiredWithDuration],
      }),
    )
    expect(auditOnly.readOnly).toBe(true)
    expect(auditOnly.summary.totalUnpricedAttempts).toBe(4)
    expect(auditOnly.summary.byMimirReason).toEqual({ missing_allocation: 2, incomplete: 1, unexplained: 1 })
    expect(auditOnly.summary.estimatedTotalCostPicoUsd).toBeNull()

    const rateBasis = Result.getOrThrow(
      validateWallTimeRateBasis({
        picoUsdPerSecond: '1000000001',
        sourceEvidenceHash: EVIDENCE_HASH,
      }),
    )
    const estimated = Result.getOrThrow(
      buildResearchCostAuditReport({
        rows: [completeValid, completeInvertedTs, completeHasBasis, expiredWithDuration],
        rateBasis,
      }),
    )
    expect(estimated.summary.estimatedCount).toBe(1)
    expect(estimated.summary.notEstimableCount).toBe(3)
    expect(estimated.summary.estimatedTotalCostPicoUsd).toBe('1001000002')
    expect(estimated.summary.estimatedTotalCostMicros).toBe('1002')
    expect(estimated.summary.estimatedTotalCostUsd).toBe('0.001002')

    const byRunId = new Map(estimated.rows.map((row) => [row.runId, row]))
    expect(byRunId.get(completeValid.runId)?.status).toBe('ESTIMATED_WALL_TIME')
    expect(byRunId.get(completeInvertedTs.runId)?.status).toBe('NOT_ESTIMABLE_INVALID_TIMESTAMPS')
    expect(byRunId.get(completeHasBasis.runId)?.status).toBe('NOT_ESTIMABLE_HAS_EXISTING_COST_BASIS')
    expect(byRunId.get(expiredWithDuration.runId)?.status).toBe('NOT_ESTIMABLE_NON_COMPLETE_OUTCOME')
    expect(byRunId.get(expiredWithDuration.runId)?.estimatedCostPicoUsd).toBeNull()

    const md = renderResearchCostAuditMarkdown(estimated)
    expect(md).toContain('Read-Only')
    expect(md).toContain('reserved-capacity-wall-time')
    expect(md).toContain('migration (0304+)')
  })

  test('runs offline JSON audit CLI and writes report cleanly to external --out path', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-research-audit-cli-'))
    try {
      const inputPath = join(tempDir, 'export.json')
      const outPath = join(tempDir, 'audit.json')
      await Bun.write(
        inputPath,
        JSON.stringify({
          schemaVersion: RESEARCH_COST_AUDIT_INPUT_SCHEMA_VERSION,
          rows: [makeAttemptRow('cli-1')],
        }),
      )

      await Effect.runPromise(
        runResearchCostAudit([
          '--input',
          inputPath,
          '--pico-usd-per-second',
          '1000000001',
          '--source-evidence-hash',
          EVIDENCE_HASH,
          '--out',
          outPath,
        ]).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point provides local filesystem layer
          Effect.provide(NodeFileSystem.layer),
        ),
      )

      const written = JSON.parse(readFileSync(outPath, 'utf8')) as {
        readonly readOnly: boolean
        readonly summary: { readonly estimatedCount: number; readonly estimatedTotalCostPicoUsd: string }
      }
      expect(written.readOnly).toBe(true)
      expect(written.summary.estimatedCount).toBe(1)
      expect(written.summary.estimatedTotalCostPicoUsd).toBe('1001000002')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe
integration('read-only research cost-coverage audit against real PostgreSQL migrations', () => {
  const schema = `bayn_research_audit_${crypto.randomUUID().replaceAll('-', '')}_test`
  let runtime: ManagedRuntime.ManagedRuntime<PgClient.PgClient | SqlClient.SqlClient, unknown>

  beforeAll(async () => {
    const url = new URL(baynTestPostgresUrl ?? '')
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test')) {
      throw new Error('Research audit integration tests require an isolated local _test PostgreSQL database')
    }
    url.searchParams.set('options', `-c search_path=${schema}`)
    runtime = ManagedRuntime.make(
      Layer.mergeAll(PgClient.layer({ url: Redacted.make(url.toString()), transformJson: false, maxConnections: 2 })),
    )
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
        yield* sql`CREATE SCHEMA ${sql(schema)}`
        yield* sql`SET search_path TO ${sql(schema)}`
        yield* sql`CREATE FUNCTION reject_evidence_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'immutable evidence'; END; $$`
        yield* researchMigration
        yield* harnessMigration
        yield* jevHarnessMigration
        yield* jevEditorMigration
        yield* structuredEditorMigration
        yield* gepaEditorMigration
        yield* researchDetoastMigration
      }),
    )
  })

  afterAll(async () => {
    if (runtime !== undefined) {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
        }),
      )
      await runtime.dispose()
    }
  })

  test('executes inside READ ONLY transaction, reconciles makeResearchStore(sql).coverage, and leaves database untouched', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const seedRow = (input: {
          readonly runId: string
          readonly outcome: string
          readonly costPicoUsd: string | null
          readonly startedAtMs: number | null
          readonly completedAtMs: number | null
        }) =>
          Effect.gen(function* () {
            const receiptHash = sha256(`receipt-${input.runId}`)
            const runPayload = {
              schemaVersion: 'bayn.jev-editor.v1',
              purpose: 'prompt-edit',
              policy: { model: 'qwen38-flash-next-flamingo' },
              costBasis: null,
            }
            const receiptPayload = {
              schemaVersion: 'bayn.research-receipt.v2',
              runId: input.runId,
              receiptHash,
              qualification: 'UNQUALIFIED',
              outcome: input.outcome,
              startedAtMs: input.startedAtMs,
              completedAtMs: input.completedAtMs,
              servingIdentity: { model: 'qwen38-flash-next-flamingo' },
              costPicoUsd: input.costPicoUsd,
            }
            yield* sql`INSERT INTO research_inference_runs (run_id, payload) VALUES (${input.runId}, ${sql.json(runPayload)})`
            yield* sql`INSERT INTO research_inference_receipts (run_id, receipt_hash, payload) VALUES (${input.runId}, ${receiptHash}, ${sql.json(receiptPayload)})`
          })

        const complete1 = sha256('pg-audit-complete-1')
        const complete2 = sha256('pg-audit-complete-2')
        const completeMissingTs = sha256('pg-audit-missing-ts')
        const expired = sha256('pg-audit-expired')
        const alreadyPriced = sha256('pg-audit-priced')

        yield* seedRow({
          runId: complete1,
          outcome: 'COMPLETE',
          costPicoUsd: null,
          startedAtMs: 1000,
          completedAtMs: 3500,
        }) // 2500ms
        yield* seedRow({
          runId: complete2,
          outcome: 'COMPLETE',
          costPicoUsd: null,
          startedAtMs: 5000,
          completedAtMs: 6500,
        }) // 1500ms
        yield* seedRow({
          runId: completeMissingTs,
          outcome: 'COMPLETE',
          costPicoUsd: null,
          startedAtMs: null,
          completedAtMs: null,
        })
        yield* seedRow({
          runId: expired,
          outcome: 'EXPIRED',
          costPicoUsd: null,
          startedAtMs: 1000,
          completedAtMs: 181000,
        })
        yield* seedRow({
          runId: alreadyPriced,
          outcome: 'COMPLETE',
          costPicoUsd: '999999',
          startedAtMs: 1000,
          completedAtMs: 2000,
        })

        const tablesBefore = yield* sql`
          SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} ORDER BY table_name
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ table_name: Schema.String })))))

        const rateBasis = Result.getOrThrow(
          validateWallTimeRateBasis({ picoUsdPerSecond: '2000000000', sourceEvidenceHash: EVIDENCE_HASH }),
        )
        const report = yield* auditPostgresResearchCostCoverage(sql, { rateBasis })

        // Verify storeCoverage and Mimir samples reconcile directly with makeResearchStore(sql).coverage
        expect(report.storeCoverage?.unpriced).toBe(4)
        expect(report.storeCoverage?.unallocated).toBe(3)
        expect(report.storeCoverage?.unsuccessful).toBe(1)
        expect(report.storeCoverage?.activePending).toBe(1)
        expect(report.mimirSamples?.byReason).toEqual([
          { reason: 'missing_allocation', value: 3 },
          { reason: 'incomplete', value: 1 },
          { reason: 'unexplained', value: 0 },
        ])

        // Verify reserved-capacity wall-time estimates: (2500ms + 1500ms) * 2_000_000_000 / 1000 = 8_000_000_000 picoUSD = 8_000 micros = $0.008000
        expect(report.summary.estimatedCount).toBe(2)
        expect(report.summary.notEstimableCount).toBe(2)
        expect(report.summary.totalCompleteDurationMs).toBe('4000')
        expect(report.summary.estimatedTotalCostPicoUsd).toBe('8000000000')
        expect(report.summary.estimatedTotalCostMicros).toBe('8000')
        expect(report.summary.estimatedTotalCostUsd).toBe('0.008000')

        // Verify ZERO DDL / ZERO new tables created
        const tablesAfter = yield* sql`
          SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} ORDER BY table_name
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ table_name: Schema.String })))))
        expect(tablesAfter).toEqual(tablesBefore)
      }),
    )
  })
})
