import { X509Certificate } from 'node:crypto'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Config, ConfigProvider, Console, Data, Effect, FileSystem, Option, Result, Schema } from 'effect'

import { compareCodePoint } from '@/src/compare'
import { canonicalHashV1Result } from '@/src/hash'
import { makeResearchStore } from '@/src/research-inference/store'
import { researchCostCoverageSamples, type ResearchCoverageSnapshot } from '@/src/research-inference/telemetry'
import {
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '@/src/schemas'

export const RESEARCH_COST_AUDIT_REPORT_SCHEMA_VERSION = 'bayn.research-cost-coverage-audit.v1' as const
export const RESEARCH_COST_AUDIT_INPUT_SCHEMA_VERSION = 'bayn.research-cost-coverage-audit-input.v1' as const

export const REMEDIATION_BOUNDARY_NOTE =
  'research_inference_runs and research_inference_receipts are cryptographically immutable (migration 0093 reject_evidence_mutation and verify_research_expense_once). This CLI is strictly read-only (READ ONLY transaction, zero DDL, zero writes). Any live persistence repairing BaynResearchCostCoverageIncomplete requires a dedicated reviewed schema migration (0304+) with reject_evidence_mutation() triggers, bayn_research grants, and src/research-inference/store.ts coverage and expense projection wiring.'

export class ResearchCostAuditError extends Data.TaggedError('ResearchCostAuditError')<{
  readonly message: string
  readonly detail?: string
}> {}

export type MimirUnpricedReason = 'missing_allocation' | 'incomplete' | 'unexplained'
export type ResearchContractKind = 'active' | 'historical'

export type WallTimeEstimateStatus =
  | 'AUDIT_ONLY'
  | 'ESTIMATED_WALL_TIME'
  | 'NOT_ESTIMABLE_NON_COMPLETE_OUTCOME'
  | 'NOT_ESTIMABLE_INVALID_TIMESTAMPS'
  | 'NOT_ESTIMABLE_HAS_EXISTING_COST_BASIS'
  | 'NOT_ESTIMABLE_EXCEEDS_LEDGER_BOUND'

export const UnpricedResearchAttemptRowSchema = Schema.Struct({
  runId: Sha256Schema,
  receiptHash: Sha256Schema,
  createdAt: UtcInstantSchema,
  verifiedAt: Schema.NullOr(UtcInstantSchema),
  receiptSchemaVersion: Schema.NullOr(StrictNonEmptyStringSchema),
  outcome: Schema.NullOr(StrictNonEmptyStringSchema),
  hasCostBasis: Schema.Boolean,
  hasRun: Schema.optionalKey(Schema.Boolean),
  runPayload: Schema.Unknown,
  receiptPayload: Schema.Unknown,
})
export type UnpricedResearchAttemptRow = typeof UnpricedResearchAttemptRowSchema.Type

export const ResearchCoverageSnapshotSchema = Schema.Struct({
  unpriced: Schema.Int,
  unallocated: Schema.Int,
  unsuccessful: Schema.Int,
  verified: Schema.Int,
  activeVerified: Schema.Int,
  activePending: Schema.Int,
  activeUnpriced: Schema.Int,
  activeUnallocated: Schema.Int,
  activeUnsuccessful: Schema.Int,
  lastUnpriced: Schema.Finite,
  pending: Schema.Int,
  lag: Schema.Finite,
  ambiguous: Schema.Int,
})

export const ResearchCostAuditInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal(RESEARCH_COST_AUDIT_INPUT_SCHEMA_VERSION),
  storeCoverage: Schema.optionalKey(ResearchCoverageSnapshotSchema),
  rows: Schema.Array(UnpricedResearchAttemptRowSchema),
})
export type ResearchCostAuditInput = typeof ResearchCostAuditInputSchema.Type

export interface WallTimeRateBasis {
  readonly allocation: 'reserved-capacity-wall-time'
  readonly picoUsdPerSecond: string
  readonly sourceEvidenceHash: string
}

export interface AuditedUnpricedAttemptRow {
  readonly runId: string
  readonly receiptHash: string
  readonly createdAt: string
  readonly contract: ResearchContractKind
  readonly mimirReason: MimirUnpricedReason
  readonly outcome: string | null
  readonly hasCostBasis: boolean
  readonly model: string | null
  readonly startedAtMs: number | null
  readonly completedAtMs: number | null
  readonly durationMs: number | null
  readonly status: WallTimeEstimateStatus
  readonly detail: string
  readonly estimatedCostPicoUsd: string | null
  readonly estimatedCostMicros: string | null
  readonly estimatedCostUsd: string | null
}

export interface ResearchCostAuditReport {
  readonly schemaVersion: typeof RESEARCH_COST_AUDIT_REPORT_SCHEMA_VERSION
  readonly readOnly: true
  readonly remediationBoundary: string
  readonly rateBasis: WallTimeRateBasis | null
  readonly storeCoverage: ResearchCoverageSnapshot | null
  readonly mimirSamples: ReturnType<typeof researchCostCoverageSamples> | null
  readonly summary: {
    readonly totalUnpricedAttempts: number
    readonly byContract: { readonly active: number; readonly historical: number }
    readonly byMimirReason: {
      readonly missing_allocation: number
      readonly incomplete: number
      readonly unexplained: number
    }
    readonly byOutcome: Readonly<Record<string, number>>
    readonly completeWithValidDurationCount: number
    readonly totalCompleteDurationMs: string
    readonly estimatedCount: number
    readonly notEstimableCount: number
    readonly estimatedTotalCostPicoUsd: string | null
    readonly estimatedTotalCostMicros: string | null
    readonly estimatedTotalCostUsd: string | null
  }
  readonly rows: readonly AuditedUnpricedAttemptRow[]
  readonly notEstimableRows: readonly AuditedUnpricedAttemptRow[]
  readonly reportHash: string
}

const INCOMPLETE_OUTCOMES = new Set(['REJECTED', 'EXPIRED', 'AMBIGUOUS', 'UNAVAILABLE'])
const LEDGER_AMOUNT_BOUND = 2n ** 128n

export const formatMicrosToUsdString = (micros: bigint): string => {
  const negative = micros < 0n
  const absolute = negative ? -micros : micros
  const whole = absolute / 1_000_000n
  const frac = (absolute % 1_000_000n).toString().padStart(6, '0')
  return `${negative ? '-' : ''}${whole}.${frac}`
}

export const validateWallTimeRateBasis = (input: {
  readonly picoUsdPerSecond: string
  readonly sourceEvidenceHash: string
}): Result.Result<WallTimeRateBasis, ResearchCostAuditError> => {
  if (!Schema.is(UnsignedMicrosSchema)(input.picoUsdPerSecond)) {
    return Result.fail(
      new ResearchCostAuditError({
        message: '--pico-usd-per-second must be an unsigned integer string.',
      }),
    )
  }
  const rate = BigInt(input.picoUsdPerSecond)
  if (rate <= 0n || rate * 180n >= LEDGER_AMOUNT_BOUND) {
    return Result.fail(
      new ResearchCostAuditError({
        message:
          '--pico-usd-per-second must be strictly positive and satisfy picoUsdPerSecond * 180 < 2^128 (matching src/research-inference/contract.ts validResearchCostRate).',
      }),
    )
  }
  if (!Schema.is(Sha256Schema)(input.sourceEvidenceHash)) {
    return Result.fail(
      new ResearchCostAuditError({
        message: '--source-evidence-hash must be a lowercase 64-hex SHA-256 digest.',
      }),
    )
  }
  return Result.succeed({
    allocation: 'reserved-capacity-wall-time',
    picoUsdPerSecond: rate.toString(),
    sourceEvidenceHash: input.sourceEvidenceHash,
  })
}

/** Exact reserved-capacity wall-time formula matching `sealResearchReceipt` in `src/research-inference/contract.ts`. */
export const computeReservedCapacityWallTimePicoUsd = (durationMs: number, picoUsdPerSecond: bigint): bigint =>
  (BigInt(durationMs) * picoUsdPerSecond + 999n) / 1000n

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

const isSafeNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export const classifyMimirUnpricedReason = (row: {
  readonly outcome: string | null
  readonly hasRun: boolean
  readonly hasCostBasis: boolean
}): MimirUnpricedReason => {
  if (row.outcome === 'COMPLETE' && row.hasRun && !row.hasCostBasis) return 'missing_allocation'
  if (row.outcome !== null && INCOMPLETE_OUTCOMES.has(row.outcome)) return 'incomplete'
  return 'unexplained'
}

const extractModel = (receiptPayload: unknown, runPayload: unknown): string | null => {
  const receiptModel =
    isRecord(receiptPayload) && isRecord(receiptPayload['servingIdentity'])
      ? readNonEmptyString(receiptPayload['servingIdentity']['model'])
      : null
  const runModel =
    isRecord(runPayload) && isRecord(runPayload['policy']) ? readNonEmptyString(runPayload['policy']['model']) : null
  return receiptModel ?? runModel
}

const extractTimestamps = (
  receiptPayload: unknown,
): {
  readonly startedAtMs: number | null
  readonly completedAtMs: number | null
  readonly durationMs: number | null
} => {
  if (!isRecord(receiptPayload)) {
    return { startedAtMs: null, completedAtMs: null, durationMs: null }
  }
  const rawStarted = receiptPayload['startedAtMs']
  const rawCompleted = receiptPayload['completedAtMs']
  const startedAtMs = isSafeNonNegativeInt(rawStarted) ? rawStarted : null
  const completedAtMs = isSafeNonNegativeInt(rawCompleted) ? rawCompleted : null
  if (startedAtMs === null || completedAtMs === null || completedAtMs < startedAtMs) {
    return { startedAtMs, completedAtMs, durationMs: null }
  }
  return { startedAtMs, completedAtMs, durationMs: completedAtMs - startedAtMs }
}

export const buildResearchCostAuditReport = (input: {
  readonly rows: readonly UnpricedResearchAttemptRow[]
  readonly storeCoverage?: ResearchCoverageSnapshot | null
  readonly rateBasis?: WallTimeRateBasis | null
}): Result.Result<ResearchCostAuditReport, ResearchCostAuditError> =>
  Result.gen(function* () {
    const rateBasis = input.rateBasis == null ? null : yield* validateWallTimeRateBasis(input.rateBasis)
    const rateBigInt = rateBasis === null ? null : BigInt(rateBasis.picoUsdPerSecond)

    const sortedRows = [...input.rows].sort(
      (left, right) => compareCodePoint(left.createdAt, right.createdAt) || compareCodePoint(left.runId, right.runId),
    )

    let activeCount = 0
    let historicalCount = 0
    const byMimirReason = { missing_allocation: 0, incomplete: 0, unexplained: 0 }
    const outcomeCounts = new Map<string, number>()
    let completeWithValidDurationCount = 0
    let totalCompleteDurationMs = 0n
    let estimatedCount = 0
    let notEstimableCount = 0
    let estimatedTotalCostPicoUsd = 0n

    const auditedRows: AuditedUnpricedAttemptRow[] = []

    for (const row of sortedRows) {
      const hasRun = row.hasRun ?? (row.runPayload !== null && row.runPayload !== undefined)
      const contract: ResearchContractKind =
        row.receiptSchemaVersion === 'bayn.research-receipt.v2' ? 'active' : 'historical'
      if (contract === 'active') activeCount += 1
      else historicalCount += 1

      const mimirReason = classifyMimirUnpricedReason({
        outcome: row.outcome,
        hasRun,
        hasCostBasis: row.hasCostBasis,
      })
      byMimirReason[mimirReason] += 1

      const outcomeKey = row.outcome ?? 'NULL'
      outcomeCounts.set(outcomeKey, (outcomeCounts.get(outcomeKey) ?? 0) + 1)

      const model = extractModel(row.receiptPayload, row.runPayload)
      const { startedAtMs, completedAtMs, durationMs } = extractTimestamps(row.receiptPayload)
      if (row.outcome === 'COMPLETE' && durationMs !== null) {
        completeWithValidDurationCount += 1
        totalCompleteDurationMs += BigInt(durationMs)
      }

      if (rateBigInt === null) {
        auditedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          hasCostBasis: row.hasCostBasis,
          model,
          startedAtMs,
          completedAtMs,
          durationMs,
          status: 'AUDIT_ONLY',
          detail:
            durationMs === null
              ? 'Read-only audit; missing or invalid startedAtMs/completedAtMs.'
              : `Read-only audit; recorded wall-time duration ${durationMs}ms (pass --pico-usd-per-second and --source-evidence-hash to estimate reserved-capacity wall-time cost).`,
          estimatedCostPicoUsd: null,
          estimatedCostMicros: null,
          estimatedCostUsd: null,
        })
        continue
      }

      if (row.outcome !== 'COMPLETE') {
        notEstimableCount += 1
        auditedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          hasCostBasis: row.hasCostBasis,
          model,
          startedAtMs,
          completedAtMs,
          durationMs,
          status: 'NOT_ESTIMABLE_NON_COMPLETE_OUTCOME',
          detail: `Outcome ${outcomeKey} is not COMPLETE; reserved-capacity wall-time estimation applies strictly to COMPLETE attempts.`,
          estimatedCostPicoUsd: null,
          estimatedCostMicros: null,
          estimatedCostUsd: null,
        })
        continue
      }

      if (row.hasCostBasis) {
        notEstimableCount += 1
        auditedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          hasCostBasis: row.hasCostBasis,
          model,
          startedAtMs,
          completedAtMs,
          durationMs,
          status: 'NOT_ESTIMABLE_HAS_EXISTING_COST_BASIS',
          detail:
            'Run already declares costBasis yet receipt has null costPicoUsd (unexplained gap); inspect immutable receipt evidence rather than overwriting.',
          estimatedCostPicoUsd: null,
          estimatedCostMicros: null,
          estimatedCostUsd: null,
        })
        continue
      }

      if (durationMs === null) {
        notEstimableCount += 1
        auditedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          hasCostBasis: row.hasCostBasis,
          model,
          startedAtMs,
          completedAtMs,
          durationMs,
          status: 'NOT_ESTIMABLE_INVALID_TIMESTAMPS',
          detail:
            'Receipt lacks valid non-negative startedAtMs/completedAtMs with completedAtMs >= startedAtMs; refusing to fabricate wall-time duration.',
          estimatedCostPicoUsd: null,
          estimatedCostMicros: null,
          estimatedCostUsd: null,
        })
        continue
      }

      const costPicoUsd = computeReservedCapacityWallTimePicoUsd(durationMs, rateBigInt)
      if (costPicoUsd >= LEDGER_AMOUNT_BOUND) {
        notEstimableCount += 1
        auditedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          hasCostBasis: row.hasCostBasis,
          model,
          startedAtMs,
          completedAtMs,
          durationMs,
          status: 'NOT_ESTIMABLE_EXCEEDS_LEDGER_BOUND',
          detail: 'Computed reserved-capacity cost exceeds the 2^128 ledger bound.',
          estimatedCostPicoUsd: null,
          estimatedCostMicros: null,
          estimatedCostUsd: null,
        })
        continue
      }

      const costMicros = (costPicoUsd + 999_999n) / 1_000_000n
      const costUsd = formatMicrosToUsdString(costMicros)
      estimatedCount += 1
      estimatedTotalCostPicoUsd += costPicoUsd
      auditedRows.push({
        runId: row.runId,
        receiptHash: row.receiptHash,
        createdAt: row.createdAt,
        contract,
        mimirReason,
        outcome: row.outcome,
        hasCostBasis: row.hasCostBasis,
        model,
        startedAtMs,
        completedAtMs,
        durationMs,
        status: 'ESTIMATED_WALL_TIME',
        detail: `Estimated ceil(${durationMs}ms * ${rateBigInt.toString()} / 1000) under reserved-capacity-wall-time.`,
        estimatedCostPicoUsd: costPicoUsd.toString(),
        estimatedCostMicros: costMicros.toString(),
        estimatedCostUsd: costUsd,
      })
    }

    const byOutcome = Object.fromEntries([...outcomeCounts.entries()].sort(([a], [b]) => compareCodePoint(a, b)))
    const notEstimableRows = auditedRows.filter((row) => row.status.startsWith('NOT_ESTIMABLE_'))
    const storeCoverage = input.storeCoverage ?? null
    const mimirSamples = storeCoverage === null ? null : researchCostCoverageSamples(storeCoverage)
    const estimatedTotalCostMicros =
      rateBasis === null ? null : ((estimatedTotalCostPicoUsd + 999_999n) / 1_000_000n).toString()
    const estimatedTotalCostUsd =
      estimatedTotalCostMicros === null ? null : formatMicrosToUsdString(BigInt(estimatedTotalCostMicros))

    const material = {
      schemaVersion: RESEARCH_COST_AUDIT_REPORT_SCHEMA_VERSION,
      readOnly: true as const,
      remediationBoundary: REMEDIATION_BOUNDARY_NOTE,
      rateBasis,
      storeCoverage,
      mimirSamples,
      summary: {
        totalUnpricedAttempts: auditedRows.length,
        byContract: { active: activeCount, historical: historicalCount },
        byMimirReason,
        byOutcome,
        completeWithValidDurationCount,
        totalCompleteDurationMs: totalCompleteDurationMs.toString(),
        estimatedCount,
        notEstimableCount,
        estimatedTotalCostPicoUsd: rateBasis === null ? null : estimatedTotalCostPicoUsd.toString(),
        estimatedTotalCostMicros,
        estimatedTotalCostUsd,
      },
      rows: auditedRows,
      notEstimableRows,
    } as const

    const reportHashResult = canonicalHashV1Result(material)
    if (Result.isFailure(reportHashResult)) {
      return yield* Result.fail(new ResearchCostAuditError({ message: 'Failed hashing research cost audit report.' }))
    }
    return { ...material, reportHash: reportHashResult.success }
  })

const DbUnpricedRowSchema = Schema.Struct({
  runId: Sha256Schema,
  receiptHash: Sha256Schema,
  createdAt: UtcInstantSchema,
  verifiedAt: Schema.NullOr(UtcInstantSchema),
  receiptSchemaVersion: Schema.NullOr(StrictNonEmptyStringSchema),
  outcome: Schema.NullOr(StrictNonEmptyStringSchema),
  hasCostBasis: Schema.Boolean,
  hasRun: Schema.Boolean,
  runPayload: Schema.Unknown,
  receiptPayload: Schema.Unknown,
})

const readUnpricedResearchAttempts = (
  sql: PgClient.PgClient,
): Effect.Effect<readonly UnpricedResearchAttemptRow[], ResearchCostAuditError> =>
  sql`
    SELECT
      receipt.run_id AS "runId",
      receipt.receipt_hash AS "receiptHash",
      to_char(receipt.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      CASE
        WHEN receipt.verified_at IS NULL THEN NULL
        ELSE to_char(receipt.verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS "verifiedAt",
      receipt.schema_version AS "receiptSchemaVersion",
      receipt.outcome AS outcome,
      COALESCE(run.has_cost_basis, FALSE) AS "hasCostBasis",
      (run.run_id IS NOT NULL) AS "hasRun",
      run.payload AS "runPayload",
      receipt.payload AS "receiptPayload"
    FROM research_inference_receipts AS receipt
    LEFT JOIN research_inference_runs AS run USING (run_id)
    WHERE NOT receipt.has_cost_pico_usd
    ORDER BY receipt.created_at ASC, receipt.run_id ASC
  `.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DbUnpricedRowSchema), strictParseOptions)),
    Effect.mapError(
      (cause) =>
        new ResearchCostAuditError({
          message: 'Failed querying unpriced research_inference_receipts.',
          detail: cause._tag,
        }),
    ),
  )

/**
 * Strictly read-only audit of `research_inference_receipts` / `research_inference_runs`.
 * Executes inside `SET TRANSACTION READ ONLY` and calls `makeResearchStore(sql).coverage`.
 * Zero DDL and zero database writes.
 */
export const auditPostgresResearchCostCoverage = (
  sql: PgClient.PgClient,
  options?: { readonly rateBasis?: WallTimeRateBasis | null },
): Effect.Effect<ResearchCostAuditReport, ResearchCostAuditError> =>
  sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION READ ONLY`.pipe(
          Effect.mapError(
            (cause) =>
              new ResearchCostAuditError({
                message: 'Failed opening READ ONLY transaction for research cost-coverage audit.',
                detail: cause._tag,
              }),
          ),
        )
        const store = makeResearchStore(sql)
        const storeCoverage = yield* store.coverage.pipe(
          Effect.mapError(
            (cause) =>
              new ResearchCostAuditError({
                message: 'Failed querying makeResearchStore(sql).coverage.',
                detail: cause._tag,
              }),
          ),
        )
        const rows = yield* readUnpricedResearchAttempts(sql)
        return yield* Effect.fromResult(
          buildResearchCostAuditReport({
            rows,
            storeCoverage,
            rateBasis: options?.rateBasis ?? null,
          }),
        )
      }),
    )
    .pipe(
      Effect.mapError((cause) =>
        cause._tag === 'ResearchCostAuditError'
          ? cause
          : new ResearchCostAuditError({
              message: 'Read-only research cost audit transaction failed.',
              detail: cause._tag,
            }),
      ),
    )

export const renderResearchCostAuditJson = (report: ResearchCostAuditReport): string =>
  `${JSON.stringify(report, null, 2)}\n`

export const renderResearchCostAuditMarkdown = (report: ResearchCostAuditReport): string => {
  const s = report.summary
  const lines: string[] = [
    '# Bayn Research Cost-Coverage Audit (Read-Only)',
    '',
    `- **Read-only**: \`${String(report.readOnly)}\` (zero DDL, zero database writes)`,
    `- **Report hash**: \`${report.reportHash}\``,
    `- **Unpriced attempts scanned**: ${s.totalUnpricedAttempts} (active: ${s.byContract.active}, historical: ${s.byContract.historical})`,
    `- **Mimir reason breakdown**: \`missing_allocation=${s.byMimirReason.missing_allocation}\`, \`incomplete=${s.byMimirReason.incomplete}\`, \`unexplained=${s.byMimirReason.unexplained}\``,
    `- **COMPLETE attempts with valid wall-time duration**: ${s.completeWithValidDurationCount} (${s.totalCompleteDurationMs}ms total)`,
    `- **Reserved-capacity wall-time basis (\`reserved-capacity-wall-time\`)**: ${report.rateBasis === null ? 'not provided (audit-only)' : `\`${report.rateBasis.picoUsdPerSecond}\` picoUSD/s (source evidence \`${report.rateBasis.sourceEvidenceHash}\`)`}`,
    `- **Estimated wall-time total (COMPLETE only)**: ${s.estimatedTotalCostUsd === null ? 'AUDIT_ONLY' : `\`$${s.estimatedTotalCostUsd}\` (${s.estimatedTotalCostMicros} micros / ${s.estimatedTotalCostPicoUsd} picoUSD; estimated=${s.estimatedCount}, not_estimable=${s.notEstimableCount})`}`,
    '',
    '## Attempt Breakdown',
    '',
    '| Run ID | Contract | Mimir Reason | Outcome | Model | Duration (ms) | Status | Estimated Wall-Time Cost (USD / Micros) |',
    '| --- | --- | --- | --- | --- | ---: | --- | ---: |',
    ...report.rows.map(
      (row) =>
        `| \`${row.runId.slice(0, 12)}\` | ${row.contract} | ${row.mimirReason} | ${row.outcome ?? 'NULL'} | ${row.model ?? '—'} | ${row.durationMs === null ? 'INVALID' : String(row.durationMs)} | ${row.status} | ${row.estimatedCostUsd === null ? '—' : `$${row.estimatedCostUsd} (${row.estimatedCostMicros})`} |`,
    ),
    '',
  ]
  if (report.notEstimableRows.length > 0) {
    lines.push('## Fail-Closed Non-Estimable Attempts', '')
    for (const row of report.notEstimableRows) {
      lines.push(`- \`${row.runId}\` (${row.status}): ${row.detail}`)
    }
    lines.push('')
  }
  lines.push('## Remediation Boundary', '', `- ${report.remediationBoundary}`, '')
  return lines.join('\n')
}

const findGitRepoRoot = (startDir: string): string | null => {
  let current = resolve(startDir)
  while (true) {
    if (existsSync(resolve(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

const pathOrSymlinkExists = (candidate: string): boolean => {
  try {
    lstatSync(candidate)
    return true
  } catch {
    return false
  }
}

const resolvePathThroughSymlinks = (targetPath: string, depth = 0): Result.Result<string, ResearchCostAuditError> => {
  if (depth > 32) {
    return Result.fail(
      new ResearchCostAuditError({
        message: 'Refusing --out path with excessive or cyclic symlinks.',
        detail: targetPath,
      }),
    )
  }
  const absolute = resolve(targetPath)
  const segments: string[] = []
  let probe = absolute
  while (!pathOrSymlinkExists(probe)) {
    const parent = dirname(probe)
    if (parent === probe) return Result.succeed(absolute)
    segments.unshift(relative(parent, probe))
    probe = parent
  }
  const stat = lstatSync(probe)
  if (stat.isSymbolicLink()) {
    const linkTarget = readlinkSync(probe)
    const resolvedTarget = resolve(dirname(probe), linkTarget)
    const combined = segments.length === 0 ? resolvedTarget : resolve(resolvedTarget, ...segments)
    return resolvePathThroughSymlinks(combined, depth + 1)
  }
  const realBase = realpathSync(probe)
  return Result.succeed(segments.length === 0 ? realBase : resolve(realBase, ...segments))
}

/** Fails closed if `outPath` resolves inside the git checkout (including through live or dangling symlinks). */
export const assertAuditOutputPathOutsideRepo = (
  outPath: string,
  repoRootHint: string = import.meta.dir,
): Result.Result<string, ResearchCostAuditError> =>
  Result.gen(function* () {
    const resolvedOut = yield* resolvePathThroughSymlinks(outPath)
    const roots = [findGitRepoRoot(repoRootHint), findGitRepoRoot(process.cwd())].filter(
      (root): root is string => root !== null,
    )
    for (const root of roots) {
      const realRoot = realpathSync(root)
      const rel = relative(realRoot, resolvedOut)
      const isOutside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
      if (!isOutside) {
        return yield* Result.fail(
          new ResearchCostAuditError({
            message:
              'Refusing to write audit report inside the git checkout; pass an --out path outside the repository or omit --out for stdout.',
            detail: resolvedOut,
          }),
        )
      }
    }
    return resolvedOut
  })

const usage = [
  'Usage: bun services/bayn/tools/reports/research-cost-coverage-audit.ts',
  '  (--postgres | --input <audit-export.json>)',
  '  [--pico-usd-per-second <positive-bigint> --source-evidence-hash <sha256>]',
  '  [--format json|markdown] [--out <path-outside-repo>]',
  'Strictly read-only (READ ONLY transaction, zero DDL, zero database writes).',
].join('\n')

type AuditCliSource = { readonly kind: 'postgres' } | { readonly kind: 'json'; readonly path: string }

type AuditCliOptions =
  | { readonly kind: 'help' }
  | {
      readonly kind: 'run'
      readonly source: AuditCliSource
      readonly rateBasis: WallTimeRateBasis | null
      readonly format: 'json' | 'markdown'
      readonly outPath: string | undefined
    }

export const parseResearchCostAuditArguments = (
  args: readonly string[],
): Result.Result<AuditCliOptions, ResearchCostAuditError> =>
  Result.gen(function* () {
    if (args.length === 1 && args[0] === '--help') return { kind: 'help' } as const
    const parsed = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            postgres: { type: 'boolean' },
            input: { type: 'string' },
            'pico-usd-per-second': { type: 'string' },
            'source-evidence-hash': { type: 'string' },
            format: { type: 'string', default: 'json' },
            out: { type: 'string' },
          },
          tokens: true,
        }),
      catch: () => new ResearchCostAuditError({ message: usage }),
    })
    const flagNames = parsed.tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
    if (new Set(flagNames).size !== flagNames.length) {
      return yield* Result.fail(new ResearchCostAuditError({ message: `Duplicate CLI flag. ${usage}` }))
    }
    const { values } = parsed
    const usePostgres = values.postgres === true
    const inputPath = values.input
    if (usePostgres === (inputPath !== undefined)) {
      return yield* Result.fail(
        new ResearchCostAuditError({ message: `Specify exactly one of --postgres or --input. ${usage}` }),
      )
    }
    const picoUsdPerSecond = values['pico-usd-per-second']
    const sourceEvidenceHash = values['source-evidence-hash']
    if ((picoUsdPerSecond === undefined) !== (sourceEvidenceHash === undefined)) {
      return yield* Result.fail(
        new ResearchCostAuditError({
          message: `--pico-usd-per-second and --source-evidence-hash must be supplied together. ${usage}`,
        }),
      )
    }
    const rateBasis =
      picoUsdPerSecond !== undefined && sourceEvidenceHash !== undefined
        ? yield* validateWallTimeRateBasis({ picoUsdPerSecond, sourceEvidenceHash })
        : null
    const format = values.format
    if (format !== 'json' && format !== 'markdown') {
      return yield* Result.fail(new ResearchCostAuditError({ message: `Invalid --format. ${usage}` }))
    }
    const outPath = values.out
    if (outPath !== undefined && outPath.trim() === '') {
      return yield* Result.fail(new ResearchCostAuditError({ message: `Invalid --out path. ${usage}` }))
    }
    return {
      kind: 'run',
      source: usePostgres ? { kind: 'postgres' } : { kind: 'json', path: inputPath! },
      rateBasis,
      format,
      outPath,
    } as const
  })

const loadAuditPostgresTls = Effect.gen(function* () {
  const tls = yield* Config.Boolean('BAYN_POSTGRES_TLS').pipe(Config.withDefault(true))
  if (!tls) return false as const
  const caPath = yield* Config.schema(StrictNonEmptyStringSchema, 'BAYN_POSTGRES_CA_PATH').pipe(
    Config.withDefault('/var/run/secrets/bayn/postgres/ca.crt'),
  )
  const servername = yield* Config.option(Config.schema(StrictNonEmptyStringSchema, 'BAYN_POSTGRES_TLS_SERVERNAME'))
  const fs = yield* FileSystem.FileSystem
  const ca = yield* fs.readFileString(caPath)
  yield* Effect.try({
    try: () => new X509Certificate(ca),
    catch: () => new ResearchCostAuditError({ message: 'Invalid PostgreSQL TLS CA certificate.' }),
  })
  return { ca, rejectUnauthorized: true, ...(Option.isSome(servername) ? { servername: servername.value } : {}) }
}).pipe(
  Effect.mapError((cause) =>
    cause._tag === 'ResearchCostAuditError'
      ? cause
      : new ResearchCostAuditError({ message: 'Invalid PostgreSQL TLS configuration.' }),
  ),
)

const auditPostgresLayer = PgClient.layerFrom(
  Effect.gen(function* () {
    const ssl = yield* loadAuditPostgresTls
    const url = yield* Config.Redacted('BAYN_POSTGRES_URL')
    return yield* PgClient.make({
      url,
      ssl,
      transformJson: false,
      maxConnections: 1,
      applicationName: 'bayn-research-cost-coverage-audit',
      connectTimeout: '5 seconds',
    })
  }),
)

export const runResearchCostAudit = (
  args: readonly string[],
): Effect.Effect<void, ResearchCostAuditError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const options = yield* Effect.fromResult(parseResearchCostAuditArguments(args))
    if (options.kind === 'help') {
      return yield* Console.log(usage)
    }
    const validatedOut =
      options.outPath === undefined
        ? undefined
        : yield* Effect.fromResult(assertAuditOutputPathOutsideRepo(options.outPath))

    const fs = yield* FileSystem.FileSystem
    const source = options.source
    const report =
      source.kind === 'json'
        ? yield* Effect.gen(function* () {
            const parsed = yield* fs.readFileString(source.path).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.fromJsonString(ResearchCostAuditInputSchema), strictParseOptions),
              ),
              Effect.mapError(
                (cause) =>
                  new ResearchCostAuditError({
                    message: `Cannot read or validate research cost audit JSON: ${source.path}`,
                    detail: cause._tag,
                  }),
              ),
            )
            return yield* Effect.fromResult(
              buildResearchCostAuditReport({
                rows: parsed.rows,
                storeCoverage: parsed.storeCoverage ?? null,
                rateBasis: options.rateBasis,
              }),
            )
          })
        : yield* Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            return yield* auditPostgresResearchCostCoverage(sql, { rateBasis: options.rateBasis })
          }).pipe(
            // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns its short-lived read-only Postgres pool
            Effect.provide(auditPostgresLayer),
            Effect.mapError((cause) =>
              cause._tag === 'ResearchCostAuditError'
                ? cause
                : new ResearchCostAuditError({
                    message: 'Postgres connection failed for research cost-coverage audit.',
                    detail: cause._tag,
                  }),
            ),
          )

    const rendered =
      options.format === 'json' ? renderResearchCostAuditJson(report) : renderResearchCostAuditMarkdown(report)
    if (validatedOut === undefined) {
      return yield* Console.log(rendered.trimEnd())
    }
    yield* fs.writeFileString(validatedOut, rendered, { mode: 0o600 }).pipe(
      Effect.mapError(
        (cause) =>
          new ResearchCostAuditError({
            message: `Cannot write research cost audit output file: ${validatedOut}`,
            detail: cause._tag,
          }),
      ),
    )
  })

if (import.meta.main) {
  NodeRuntime.runMain(
    runResearchCostAudit(process.argv.slice(2)).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entry point owns platform services
      Effect.provide(NodeServices.layer),
    ),
  )
}
