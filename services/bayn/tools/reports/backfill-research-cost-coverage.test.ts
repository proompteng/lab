import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
  assertBackfillOutputPathOutsideRepo,
  defaultResearchTariffSchedule,
  executePostgresResearchCostBackfill,
  parseBackfillArguments,
  planResearchCostBackfill,
  prepareResearchTariffSchedule,
  renderBackfillReportMarkdown,
  RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION,
  runResearchCostBackfill,
  type ResearchTariffSchedule,
  type UnpricedResearchAttemptRow,
} from './backfill-research-cost-coverage'

const testTariffSchedule: ResearchTariffSchedule = {
  schemaVersion: RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION,
  tariffs: [
    ...defaultResearchTariffSchedule.tariffs,
    {
      tariffId: 'flamingo:qwen38-flamingo:2026-10-01',
      provider: 'flamingo',
      model: 'qwen38-flamingo',
      currency: 'USD',
      source: 'Reviewed self-hosted Flamingo 2026 Q4 allocation tariff.',
      sourceEvidenceHash: sha256('flamingo-2026-q4-tariff'),
      effectiveFrom: '2026-10-01T00:00:00.000Z',
      effectiveUntil: '2027-01-01T00:00:00.000Z',
      inputMicrosPerMillionTokens: '50000', // $0.05/M prompt tokens
      outputMicrosPerMillionTokens: '150000', // $0.15/M completion tokens
    },
    {
      tariffId: 'flamingo:qwen38-flash-next-flamingo:2026-10-01',
      provider: 'flamingo',
      model: 'qwen38-flash-next-flamingo',
      currency: 'USD',
      source: 'Reviewed self-hosted Flamingo flash-next allocation tariff.',
      sourceEvidenceHash: sha256('flamingo-flash-next-tariff'),
      effectiveFrom: '2026-10-01T00:00:00.000Z',
      effectiveUntil: '2027-06-01T00:00:00.000Z',
      inputMicrosPerMillionTokens: '42000',
      outputMicrosPerMillionTokens: '100000',
    },
  ],
}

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
    registeredAt: '2026-11-15T17:59:50.000Z',
    policy: { model: 'qwen38-flamingo' },
    costBasis: null,
  },
  receiptPayload: {
    schemaVersion: 'bayn.research-receipt.v1',
    outcome: 'COMPLETE',
    startedAtMs: Date.parse('2026-11-15T17:59:55.000Z'),
    servingIdentity: { model: 'qwen38-flamingo' },
    usage: { prompt_tokens: 1_000_000, completion_tokens: 200_000, total_tokens: 1_200_000 },
    costPicoUsd: null,
  },
  ...overrides,
})

describe('research cost-coverage backfill planner & CLI', () => {
  test('defaults to --dry-run, rejects conflicting flags, and forbids --out inside git checkout', () => {
    const defaultParsed = Result.getOrThrow(parseBackfillArguments(['--postgres']))
    expect(defaultParsed.kind).toBe('run')
    if (defaultParsed.kind === 'run') {
      expect(defaultParsed.mode).toBe('dry-run')
      expect(defaultParsed.source.kind).toBe('postgres')
    }

    expect(Result.isFailure(parseBackfillArguments(['--postgres', '--dry-run', '--apply']))).toBe(true)
    expect(Result.isFailure(parseBackfillArguments(['--input', '/tmp/a.json', '--apply']))).toBe(true)
    expect(Result.isFailure(parseBackfillArguments(['--postgres', '--input', '/tmp/a.json']))).toBe(true)
    expect(Result.isFailure(assertBackfillOutputPathOutsideRepo(resolve(import.meta.dir, 'forbidden-out.json')))).toBe(
      true,
    )
  })

  test('rejects overlapping dated tariff schedules fail-closed', () => {
    const overlapping: ResearchTariffSchedule = {
      schemaVersion: RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION,
      tariffs: [
        {
          tariffId: 't1',
          provider: 'flamingo',
          model: 'qwen38-flamingo',
          currency: 'USD',
          source: 'a',
          effectiveFrom: '2026-10-01T00:00:00.000Z',
          effectiveUntil: '2026-12-01T00:00:00.000Z',
          inputMicrosPerMillionTokens: '50000',
          outputMicrosPerMillionTokens: '100000',
        },
        {
          tariffId: 't2',
          provider: 'flamingo',
          model: 'qwen38-flamingo',
          currency: 'USD',
          source: 'b',
          effectiveFrom: '2026-11-15T00:00:00.000Z',
          effectiveUntil: '2027-01-01T00:00:00.000Z',
          inputMicrosPerMillionTokens: '60000',
          outputMicrosPerMillionTokens: '120000',
        },
      ],
    }
    expect(Result.isFailure(prepareResearchTariffSchedule(overlapping))).toBe(true)
  })

  test('computes exact pico/micro/USD costs from recorded tokens and fails closed on missing/invalid usage, model mismatch, or missing tariff', () => {
    const validFlamingo = makeAttemptRow('valid-flamingo')
    const validJev2027 = makeAttemptRow('valid-jev-2027', {
      createdAt: '2027-01-05T15:00:00.000Z',
      receiptSchemaVersion: 'bayn.research-receipt.v2',
      runPayload: {
        schemaVersion: 'bayn.jev-editor.v1',
        registeredAt: '2027-01-05T14:59:50.000Z',
        policy: { model: 'jev-1.16.0' },
        costBasis: null,
      },
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v2',
        outcome: 'COMPLETE',
        startedAtMs: Date.parse('2027-01-05T14:59:55.000Z'),
        servingIdentity: { model: 'jev-1.16.0' },
        usage: { prompt_tokens: 500_000, completion_tokens: 1_000, total_tokens: 501_000 },
        costPicoUsd: null,
      },
    })
    const missingUsage = makeAttemptRow('missing-usage', {
      outcome: 'EXPIRED',
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v1',
        outcome: 'EXPIRED',
        startedAtMs: Date.parse('2026-11-15T18:01:00.000Z'),
        servingIdentity: { model: 'qwen38-flamingo' },
        usage: null,
        costPicoUsd: null,
      },
    })
    const badTotalTokens = makeAttemptRow('bad-totals', {
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v1',
        outcome: 'COMPLETE',
        startedAtMs: Date.parse('2026-11-15T18:02:00.000Z'),
        servingIdentity: { model: 'qwen38-flamingo' },
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 999 },
        costPicoUsd: null,
      },
    })
    const modelMismatch = makeAttemptRow('model-mismatch', {
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v1',
        outcome: 'COMPLETE',
        startedAtMs: Date.parse('2026-11-15T18:03:00.000Z'),
        servingIdentity: { model: 'qwen36-flamingo' },
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        costPicoUsd: null,
      },
    })
    const missingTariff = makeAttemptRow('missing-tariff', {
      runPayload: {
        schemaVersion: 'bayn.research-run.v1',
        registeredAt: '2026-11-15T18:04:00.000Z',
        policy: { model: 'unpriced-model-v9' },
        costBasis: null,
      },
      receiptPayload: {
        schemaVersion: 'bayn.research-receipt.v1',
        outcome: 'COMPLETE',
        startedAtMs: Date.parse('2026-11-15T18:04:05.000Z'),
        servingIdentity: { model: 'unpriced-model-v9' },
        usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
        costPicoUsd: null,
      },
    })

    const plan = Result.getOrThrow(
      planResearchCostBackfill({
        mode: 'dry-run',
        rows: [validFlamingo, validJev2027, missingUsage, badTotalTokens, modelMismatch, missingTariff],
        tariffSchedule: testTariffSchedule,
      }),
    )

    expect(plan.summary.totalUnpricedAttempts).toBe(6)
    expect(plan.summary.byContract).toEqual({ active: 1, historical: 5 })
    expect(plan.summary.byMimirReason).toEqual({ missing_allocation: 5, incomplete: 1, unexplained: 0 })
    expect(plan.summary.priceableCount).toBe(2)
    expect(plan.summary.unpriceableCount).toBe(4)

    const byRunId = new Map(plan.rows.map((row) => [row.runId, row]))
    // Flamingo: 1,000,000 * 50,000 + 200,000 * 150,000 = 80,000,000,000 picoUSD = 80,000 micros = $0.080000
    expect(byRunId.get(validFlamingo.runId)?.status).toBe('PRICEABLE')
    expect(byRunId.get(validFlamingo.runId)?.computedCostPicoUsd).toBe('80000000000')
    expect(byRunId.get(validFlamingo.runId)?.computedCostMicros).toBe('80000')
    expect(byRunId.get(validFlamingo.runId)?.computedCostUsd).toBe('0.080000')

    // Jev 2027: 500,000 * 42,000 + 1,000 * 0 = 21,000,000,000 picoUSD = 21,000 micros = $0.021000
    expect(byRunId.get(validJev2027.runId)?.status).toBe('PRICEABLE')
    expect(byRunId.get(validJev2027.runId)?.computedCostPicoUsd).toBe('21000000000')
    expect(byRunId.get(validJev2027.runId)?.computedCostMicros).toBe('21000')
    expect(byRunId.get(validJev2027.runId)?.computedCostUsd).toBe('0.021000')

    // Total computed: 80,000 + 21,000 = 101,000 micros = $0.101000
    expect(plan.summary.totalComputedCostMicros).toBe('101000')
    expect(plan.summary.totalComputedCostUsd).toBe('0.101000')

    // Fail-closed classifications
    expect(byRunId.get(missingUsage.runId)?.status).toBe('UNPRICEABLE_MISSING_TOKEN_USAGE')
    expect(byRunId.get(missingUsage.runId)?.computedCostPicoUsd).toBeNull()
    expect(byRunId.get(badTotalTokens.runId)?.status).toBe('UNPRICEABLE_INVALID_TOKEN_USAGE')
    expect(byRunId.get(modelMismatch.runId)?.status).toBe('UNPRICEABLE_MODEL_MISMATCH')
    expect(byRunId.get(missingTariff.runId)?.status).toBe('UNPRICEABLE_MISSING_TARIFF')

    const md = renderBackfillReportMarkdown(plan)
    expect(md).toContain('Fail-Closed Unpriceable Rows (Never Fabricated)')
    expect(md).toContain('UNPRICEABLE_MISSING_TOKEN_USAGE')
    expect(md).toContain('$0.101000')
  })

  test('runs offline JSON dry-run CLI and writes report cleanly to external --out path', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-research-backfill-cli-'))
    try {
      const inputPath = join(tempDir, 'attempts.json')
      const tariffPath = join(tempDir, 'tariffs.json')
      const outPath = join(tempDir, 'dry-run-report.json')
      await Bun.write(
        inputPath,
        JSON.stringify({
          schemaVersion: 'bayn.research-unpriced-attempts-export.v1',
          rows: [makeAttemptRow('cli-1')],
        }),
      )
      await Bun.write(tariffPath, JSON.stringify(testTariffSchedule))

      await Effect.runPromise(
        runResearchCostBackfill(['--input', inputPath, '--tariff-file', tariffPath, '--out', outPath]).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point provides local filesystem layer
          Effect.provide(NodeFileSystem.layer),
        ),
      )

      const report = JSON.parse(readFileSync(outPath, 'utf8')) as {
        readonly mode: string
        readonly summary: { readonly priceableCount: number; readonly totalComputedCostMicros: string }
      }
      expect(report.mode).toBe('dry-run')
      expect(report.summary.priceableCount).toBe(1)
      expect(report.summary.totalComputedCostMicros).toBe('80000')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe
integration('research cost-coverage backfill against real PostgreSQL migrations & immutability triggers', () => {
  const schema = `bayn_research_backfill_${crypto.randomUUID().replaceAll('-', '')}_test`
  let runtime: ManagedRuntime.ManagedRuntime<PgClient.PgClient | SqlClient.SqlClient, unknown>

  beforeAll(async () => {
    const url = new URL(baynTestPostgresUrl ?? '')
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test')) {
      throw new Error('Backfill integration tests require an isolated local _test PostgreSQL database')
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

  test('proves read-only dry-run, immutable receipt preservation, idempotent apply, and fail-closed conflict/incomplete handling', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const runPriceable1 = sha256('pg-priceable-1')
        const runPriceable2 = sha256('pg-priceable-2')
        const runNoTokens = sha256('pg-no-tokens')
        const runExpired = sha256('pg-expired')
        const runAlreadyPriced = sha256('pg-already-priced')

        const seedRow = (input: {
          readonly runId: string
          readonly model: string
          readonly outcome: string
          readonly costPicoUsd: string | null
          readonly usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null
          readonly startedAtMs: number
        }) =>
          Effect.gen(function* () {
            const receiptHash = sha256(`receipt-${input.runId}`)
            const runPayload = {
              schemaVersion: 'bayn.jev-editor.v1',
              purpose: 'prompt-edit',
              registeredAt: '2026-11-20T12:00:00.000Z',
              policy: { model: input.model },
              costBasis: null,
            }
            const receiptPayload = {
              schemaVersion: 'bayn.research-receipt.v2',
              runId: input.runId,
              receiptHash,
              qualification: 'UNQUALIFIED',
              outcome: input.outcome,
              startedAtMs: input.startedAtMs,
              servingIdentity: { model: input.model },
              usage: input.usage,
              costPicoUsd: input.costPicoUsd,
            }
            yield* sql`
              INSERT INTO research_inference_runs (run_id, payload)
              VALUES (${input.runId}, ${sql.json(runPayload)})
            `
            yield* sql`
              INSERT INTO research_inference_receipts (run_id, receipt_hash, payload)
              VALUES (${input.runId}, ${receiptHash}, ${sql.json(receiptPayload)})
            `
          })

        yield* seedRow({
          runId: runPriceable1,
          model: 'qwen38-flash-next-flamingo',
          outcome: 'COMPLETE',
          costPicoUsd: null,
          usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 },
          startedAtMs: Date.parse('2026-11-20T12:00:05.000Z'),
        })
        yield* seedRow({
          runId: runPriceable2,
          model: 'qwen38-flash-next-flamingo',
          outcome: 'COMPLETE',
          costPicoUsd: null,
          usage: { prompt_tokens: 500_000, completion_tokens: 50_000, total_tokens: 550_000 },
          startedAtMs: Date.parse('2026-11-20T12:01:05.000Z'),
        })
        yield* seedRow({
          runId: runNoTokens,
          model: 'qwen38-flash-next-flamingo',
          outcome: 'COMPLETE',
          costPicoUsd: null,
          usage: null,
          startedAtMs: Date.parse('2026-11-20T12:02:05.000Z'),
        })
        yield* seedRow({
          runId: runExpired,
          model: 'qwen38-flash-next-flamingo',
          outcome: 'EXPIRED',
          costPicoUsd: null,
          usage: null,
          startedAtMs: Date.parse('2026-11-20T12:03:05.000Z'),
        })
        yield* seedRow({
          runId: runAlreadyPriced,
          model: 'qwen38-flash-next-flamingo',
          outcome: 'COMPLETE',
          costPicoUsd: '999999',
          usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
          startedAtMs: Date.parse('2026-11-20T12:04:05.000Z'),
        })

        // Capture immutable receipt bytes before any backfill run.
        const beforeReceipts = yield* sql`
          SELECT run_id, payload::text AS bytes FROM research_inference_receipts ORDER BY run_id
        `

        // 1. Dry-run is read-only: creates NO companion table, writes NO rows.
        const dryRun = yield* executePostgresResearchCostBackfill(sql, {
          mode: 'dry-run',
          tariffSchedule: testTariffSchedule,
        })
        expect(dryRun.summary.totalUnpricedAttempts).toBe(4) // excludes runAlreadyPriced
        expect(dryRun.summary.priceableCount).toBe(2)
        expect(dryRun.summary.unpriceableCount).toBe(2)
        expect(dryRun.summary.appliedCount).toBe(0)
        // runPriceable1: 1M*42000 + 100k*100000 = 52B pico = 52,000 micros
        // runPriceable2: 500k*42000 + 50k*100000 = 26B pico = 26,000 micros
        // total = 78,000 micros = $0.078000
        expect(dryRun.summary.totalComputedCostMicros).toBe('78000')
        expect(dryRun.summary.totalComputedCostUsd).toBe('0.078000')

        const [tableCheckAfterDryRun] = yield* sql`
          SELECT (to_regclass('research_inference_cost_backfills') IS NOT NULL) AS exists
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ exists: Schema.Boolean })]))))
        expect(tableCheckAfterDryRun.exists).toBe(false)

        // 2. --apply with --require-complete fails closed and rolls back completely when unpriceable rows exist.
        const strictApply = yield* executePostgresResearchCostBackfill(sql, {
          mode: 'apply',
          tariffSchedule: testTariffSchedule,
          requireComplete: true,
        }).pipe(Effect.result)
        expect(Result.isFailure(strictApply)).toBe(true)

        // 3. First --apply writes ONLY the 2 priceable rows and leaves unpriceable rows unfabricated.
        const apply1 = yield* executePostgresResearchCostBackfill(sql, {
          mode: 'apply',
          tariffSchedule: testTariffSchedule,
        })
        expect(apply1.summary.appliedCount).toBe(2)
        expect(apply1.summary.priceableCount).toBe(2)
        expect(apply1.summary.unpriceableCount).toBe(2)
        expect(apply1.unpriceableRows.map((row) => row.runId).sort()).toEqual([runExpired, runNoTokens].sort())

        // Verify immutable research_inference_receipts bytes are 100% untouched!
        const afterReceipts = yield* sql`
          SELECT run_id, payload::text AS bytes FROM research_inference_receipts ORDER BY run_id
        `
        expect(afterReceipts).toEqual(beforeReceipts)

        // 4. Second --apply is 100% idempotent: 0 new writes, 2 ALREADY_BACKFILLED, 2 still unpriceable.
        const apply2 = yield* executePostgresResearchCostBackfill(sql, {
          mode: 'apply',
          tariffSchedule: testTariffSchedule,
        })
        expect(apply2.summary.appliedCount).toBe(0)
        expect(apply2.summary.priceableCount).toBe(0)
        expect(apply2.summary.alreadyBackfilledCount).toBe(2)
        expect(apply2.summary.unpriceableCount).toBe(2)
        expect(apply2.summary.newBackfillCostMicros).toBe('0')
        expect(apply2.summary.totalComputedCostMicros).toBe('78000')

        // 5. Re-applying with a conflicting tariff fails closed without mutating existing rows.
        const alteredSchedule: ResearchTariffSchedule = {
          schemaVersion: RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION,
          tariffs: testTariffSchedule.tariffs.map((tariff) =>
            tariff.model === 'qwen38-flash-next-flamingo'
              ? { ...tariff, inputMicrosPerMillionTokens: '99999' }
              : tariff,
          ),
        }
        const conflictApply = yield* executePostgresResearchCostBackfill(sql, {
          mode: 'apply',
          tariffSchedule: alteredSchedule,
        }).pipe(Effect.result)
        expect(Result.isFailure(conflictApply)).toBe(true)
        if (Result.isFailure(conflictApply)) {
          expect(conflictApply.failure.message).toContain('conflict')
        }
      }),
    )
  })
})
