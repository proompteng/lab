import { X509Certificate } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Config, ConfigProvider, Console, Data, Effect, FileSystem, Option, Result, Schema } from 'effect'

import { compareCodePoint } from '@/src/compare'
import { canonicalHashV1Result } from '@/src/hash'
import { inferenceExpenseRateCard } from '@/src/inference-expense'
import {
  NonNegativeIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '@/src/schemas'
import { utcInstantFromEpochMillis } from '@/src/time'

export const RESEARCH_COST_BACKFILL_RECORD_SCHEMA_VERSION = 'bayn.research-cost-backfill.v1' as const
export const RESEARCH_COST_BACKFILL_REPORT_SCHEMA_VERSION = 'bayn.research-cost-backfill-report.v1' as const
export const RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION = 'bayn.research-cost-tariff-schedule.v1' as const

export class ResearchCostBackfillError extends Data.TaggedError('ResearchCostBackfillError')<{
  readonly message: string
  readonly detail?: string
}> {}

export type MimirUnpricedReason = 'missing_allocation' | 'incomplete' | 'unexplained'
export type ResearchContractKind = 'active' | 'historical'

export type BackfillRowStatus =
  | 'PRICEABLE'
  | 'ALREADY_BACKFILLED'
  | 'UNPRICEABLE_MISSING_TOKEN_USAGE'
  | 'UNPRICEABLE_INVALID_TOKEN_USAGE'
  | 'UNPRICEABLE_MISSING_MODEL'
  | 'UNPRICEABLE_MODEL_MISMATCH'
  | 'UNPRICEABLE_MISSING_TARIFF'
  | 'CONFLICT'

export const ResearchTariffEntrySchema = Schema.Struct({
  tariffId: StrictNonEmptyStringSchema,
  provider: StrictNonEmptyStringSchema,
  model: StrictNonEmptyStringSchema,
  currency: Schema.Literal('USD'),
  source: StrictNonEmptyStringSchema,
  sourceEvidenceHash: Schema.optionalKey(Sha256Schema),
  effectiveFrom: UtcInstantSchema,
  effectiveUntil: UtcInstantSchema,
  inputMicrosPerMillionTokens: UnsignedMicrosSchema,
  outputMicrosPerMillionTokens: UnsignedMicrosSchema,
})
export type ResearchTariffEntry = typeof ResearchTariffEntrySchema.Type

export const ResearchTariffScheduleSchema = Schema.Struct({
  schemaVersion: Schema.Literal(RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION),
  tariffs: Schema.Array(ResearchTariffEntrySchema),
})
export type ResearchTariffSchedule = typeof ResearchTariffScheduleSchema.Type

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

export const ExistingBackfillRecordSchema = Schema.Struct({
  runId: Sha256Schema,
  receiptHash: Sha256Schema,
  tariffId: StrictNonEmptyStringSchema,
  tariffHash: Sha256Schema,
  computedCostPicoUsd: UnsignedMicrosSchema,
  computedCostMicros: UnsignedMicrosSchema,
  backfillHash: Sha256Schema,
})
export type ExistingBackfillRecord = typeof ExistingBackfillRecordSchema.Type

export const BackfillInputFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.research-unpriced-attempts-export.v1'),
  rows: Schema.Array(UnpricedResearchAttemptRowSchema),
  existingBackfills: Schema.optionalKey(Schema.Array(ExistingBackfillRecordSchema)),
})
export type BackfillInputFile = typeof BackfillInputFileSchema.Type

interface PreparedTariff {
  readonly entry: ResearchTariffEntry
  readonly tariffHash: string
}

/** Built-in dated tariff table derived from Bayn's canonical `inferenceExpenseRateCard`. */
export const defaultResearchTariffSchedule: ResearchTariffSchedule = {
  schemaVersion: RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION,
  tariffs: inferenceExpenseRateCard.rates.map((rate) => ({
    tariffId: `${rate.provider}:${rate.model}:${rate.effectiveFrom}`,
    provider: rate.provider,
    model: rate.model,
    currency: rate.currency,
    source: rate.source,
    effectiveFrom: rate.effectiveFrom,
    effectiveUntil: rate.effectiveUntil,
    inputMicrosPerMillionTokens: rate.inputMicrosPerMillionTokens,
    outputMicrosPerMillionTokens: rate.outputMicrosPerMillionTokens,
  })),
}

export const prepareResearchTariffSchedule = (
  rawSchedule: unknown,
): Result.Result<
  { readonly tariffs: readonly PreparedTariff[]; readonly scheduleHash: string },
  ResearchCostBackfillError
> =>
  Result.gen(function* () {
    const decoded = Schema.decodeUnknownResult(ResearchTariffScheduleSchema, strictParseOptions)(rawSchedule)
    if (Result.isFailure(decoded)) {
      return yield* Result.fail(
        new ResearchCostBackfillError({ message: 'Invalid research cost tariff schedule schema.' }),
      )
    }
    const tariffs = decoded.success.tariffs
    const seenIds = new Set<string>()
    for (let i = 0; i < tariffs.length; i += 1) {
      const current = tariffs[i]!
      if (seenIds.has(current.tariffId)) {
        return yield* Result.fail(
          new ResearchCostBackfillError({ message: `Duplicate tariffId in tariff schedule: ${current.tariffId}` }),
        )
      }
      seenIds.add(current.tariffId)
      if (current.effectiveFrom >= current.effectiveUntil) {
        return yield* Result.fail(
          new ResearchCostBackfillError({
            message: `Tariff ${current.tariffId} must have effectiveFrom < effectiveUntil.`,
          }),
        )
      }
      for (let j = 0; j < i; j += 1) {
        const earlier = tariffs[j]!
        if (
          earlier.model === current.model &&
          earlier.effectiveFrom < current.effectiveUntil &&
          current.effectiveFrom < earlier.effectiveUntil
        ) {
          return yield* Result.fail(
            new ResearchCostBackfillError({
              message: `Overlapping dated tariff intervals for model ${current.model}: ${earlier.tariffId} and ${current.tariffId}.`,
            }),
          )
        }
      }
    }
    const prepared: PreparedTariff[] = []
    for (const entry of tariffs) {
      const hashed = canonicalHashV1Result(entry)
      if (Result.isFailure(hashed)) {
        return yield* Result.fail(
          new ResearchCostBackfillError({ message: `Failed hashing tariff entry ${entry.tariffId}.` }),
        )
      }
      prepared.push({ entry, tariffHash: hashed.success })
    }
    const sorted = [...prepared].sort((left, right) => compareCodePoint(left.tariffHash, right.tariffHash))
    const scheduleHashResult = canonicalHashV1Result({
      schemaVersion: RESEARCH_COST_TARIFF_SCHEDULE_SCHEMA_VERSION,
      tariffs: sorted.map((item) => item.entry),
    })
    if (Result.isFailure(scheduleHashResult)) {
      return yield* Result.fail(new ResearchCostBackfillError({ message: 'Failed hashing tariff schedule.' }))
    }
    return { tariffs: sorted, scheduleHash: scheduleHashResult.success }
  })

export const formatMicrosToUsdString = (micros: bigint): string => {
  const negative = micros < 0n
  const absolute = negative ? -micros : micros
  const whole = absolute / 1_000_000n
  const frac = (absolute % 1_000_000n).toString().padStart(6, '0')
  return `${negative ? '-' : ''}${whole}.${frac}`
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

const isSafeNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const INCOMPLETE_OUTCOMES = new Set(['REJECTED', 'EXPIRED', 'AMBIGUOUS', 'UNAVAILABLE'])

export const classifyMimirUnpricedReason = (row: {
  readonly outcome: string | null
  readonly hasRun: boolean
  readonly hasCostBasis: boolean
}): MimirUnpricedReason => {
  if (row.outcome === 'COMPLETE' && row.hasRun && !row.hasCostBasis) return 'missing_allocation'
  if (row.outcome !== null && INCOMPLETE_OUTCOMES.has(row.outcome)) return 'incomplete'
  return 'unexplained'
}

type ExtractedUsageResult =
  | {
      readonly kind: 'OK'
      readonly promptTokens: number
      readonly completionTokens: number
      readonly totalTokens: number
      readonly usageFormat: 'prompt_completion' | 'input_output'
    }
  | { readonly kind: 'MISSING'; readonly detail: string }
  | { readonly kind: 'INVALID'; readonly detail: string }

const extractAuthoritativeUsage = (receiptPayload: unknown): ExtractedUsageResult => {
  if (!isRecord(receiptPayload)) {
    return { kind: 'MISSING', detail: 'Receipt payload is not a JSON object.' }
  }
  const usage = receiptPayload['usage']
  if (usage === undefined || usage === null) {
    return { kind: 'MISSING', detail: 'Receipt usage is null or absent; refusing to fabricate token counts.' }
  }
  if (!isRecord(usage)) {
    return { kind: 'INVALID', detail: 'Receipt usage is not a JSON object.' }
  }

  const hasPromptShape = 'prompt_tokens' in usage || 'completion_tokens' in usage
  const hasInputShape = 'input_tokens' in usage || 'output_tokens' in usage
  if (hasPromptShape) {
    const promptTokens = usage['prompt_tokens']
    const completionTokens = usage['completion_tokens']
    const totalTokens = usage['total_tokens']
    if (!isSafeNonNegativeInt(promptTokens) || !isSafeNonNegativeInt(completionTokens)) {
      return { kind: 'INVALID', detail: 'Receipt prompt_tokens/completion_tokens must be non-negative safe integers.' }
    }
    const expectedTotal = promptTokens + completionTokens
    if (totalTokens !== undefined && (!isSafeNonNegativeInt(totalTokens) || totalTokens !== expectedTotal)) {
      return {
        kind: 'INVALID',
        detail: `Receipt total_tokens (${String(totalTokens)}) disagrees with prompt_tokens + completion_tokens (${expectedTotal}).`,
      }
    }
    if (expectedTotal === 0) {
      return {
        kind: 'INVALID',
        detail: 'Receipt recorded zero total tokens; refusing to treat zero-token usage as priced.',
      }
    }
    return {
      kind: 'OK',
      promptTokens,
      completionTokens,
      totalTokens: expectedTotal,
      usageFormat: 'prompt_completion',
    }
  }

  if (hasInputShape) {
    const inputTokens = usage['input_tokens']
    const outputTokens = usage['output_tokens']
    if (!isSafeNonNegativeInt(inputTokens) || !isSafeNonNegativeInt(outputTokens)) {
      return { kind: 'INVALID', detail: 'Receipt input_tokens/output_tokens must be non-negative safe integers.' }
    }
    const totalTokens = inputTokens + outputTokens
    if (totalTokens === 0) {
      return {
        kind: 'INVALID',
        detail: 'Receipt recorded zero total tokens; refusing to treat zero-token usage as priced.',
      }
    }
    return {
      kind: 'OK',
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens,
      usageFormat: 'input_output',
    }
  }

  return { kind: 'INVALID', detail: 'Receipt usage lacks recognized token count fields.' }
}

const extractEffectiveAt = (
  row: UnpricedResearchAttemptRow,
): {
  readonly effectiveAt: string
  readonly source: 'receipt.startedAtMs' | 'run.registeredAt' | 'receipt.created_at'
} => {
  if (isRecord(row.receiptPayload)) {
    const startedAtMs = row.receiptPayload['startedAtMs']
    if (typeof startedAtMs === 'number' && Number.isSafeInteger(startedAtMs) && startedAtMs > 0) {
      return { effectiveAt: utcInstantFromEpochMillis(startedAtMs), source: 'receipt.startedAtMs' }
    }
  }
  if (isRecord(row.runPayload)) {
    const registeredAt = row.runPayload['registeredAt']
    if (typeof registeredAt === 'string' && Schema.is(UtcInstantSchema)(registeredAt)) {
      return { effectiveAt: registeredAt, source: 'run.registeredAt' }
    }
  }
  return { effectiveAt: row.createdAt, source: 'receipt.created_at' }
}

const extractModel = (
  receiptPayload: unknown,
  runPayload: unknown,
):
  | { readonly kind: 'OK'; readonly model: string }
  | { readonly kind: 'MISSING'; readonly detail: string }
  | { readonly kind: 'MISMATCH'; readonly detail: string } => {
  const receiptModel =
    isRecord(receiptPayload) && isRecord(receiptPayload['servingIdentity'])
      ? readNonEmptyString(receiptPayload['servingIdentity']['model'])
      : null
  const runModel =
    isRecord(runPayload) && isRecord(runPayload['policy']) ? readNonEmptyString(runPayload['policy']['model']) : null
  if (receiptModel !== null && runModel !== null && receiptModel !== runModel) {
    return {
      kind: 'MISMATCH',
      detail: `Receipt servingIdentity.model (${receiptModel}) disagrees with run policy.model (${runModel}).`,
    }
  }
  const resolved = receiptModel ?? runModel
  if (resolved === null) {
    return { kind: 'MISSING', detail: 'Neither receipt.servingIdentity.model nor run.policy.model is recorded.' }
  }
  return { kind: 'OK', model: resolved }
}

export interface PlannedBackfillPayload {
  readonly schemaVersion: typeof RESEARCH_COST_BACKFILL_RECORD_SCHEMA_VERSION
  readonly runId: string
  readonly receiptHash: string
  readonly contract: ResearchContractKind
  readonly mimirReason: MimirUnpricedReason
  readonly outcome: string | null
  readonly model: string
  readonly effectiveAt: string
  readonly effectiveAtSource: 'receipt.startedAtMs' | 'run.registeredAt' | 'receipt.created_at'
  readonly usage: {
    readonly promptTokens: number
    readonly completionTokens: number
    readonly totalTokens: number
    readonly usageFormat: 'prompt_completion' | 'input_output'
  }
  readonly tariff: {
    readonly tariffId: string
    readonly tariffHash: string
    readonly provider: string
    readonly model: string
    readonly source: string
    readonly sourceEvidenceHash?: string
    readonly effectiveFrom: string
    readonly effectiveUntil: string
    readonly inputMicrosPerMillionTokens: string
    readonly outputMicrosPerMillionTokens: string
  }
  readonly computedCostPicoUsd: string
  readonly computedCostMicros: string
  readonly computedCostUsd: string
}

export interface PlannedBackfillRow {
  readonly runId: string
  readonly receiptHash: string
  readonly createdAt: string
  readonly contract: ResearchContractKind
  readonly mimirReason: MimirUnpricedReason
  readonly outcome: string | null
  readonly model: string | null
  readonly effectiveAt: string
  readonly effectiveAtSource: 'receipt.startedAtMs' | 'run.registeredAt' | 'receipt.created_at'
  readonly status: BackfillRowStatus
  readonly detail: string
  readonly usage: {
    readonly promptTokens: number
    readonly completionTokens: number
    readonly totalTokens: number
  } | null
  readonly tariffId: string | null
  readonly tariffHash: string | null
  readonly computedCostPicoUsd: string | null
  readonly computedCostMicros: string | null
  readonly computedCostUsd: string | null
  readonly backfillHash: string | null
  readonly payload: PlannedBackfillPayload | null
}

export interface ResearchCostBackfillPlan {
  readonly schemaVersion: typeof RESEARCH_COST_BACKFILL_REPORT_SCHEMA_VERSION
  readonly mode: 'dry-run' | 'apply'
  readonly tariffScheduleHash: string
  readonly summary: {
    readonly totalUnpricedAttempts: number
    readonly byContract: { readonly active: number; readonly historical: number }
    readonly byMimirReason: {
      readonly missing_allocation: number
      readonly incomplete: number
      readonly unexplained: number
    }
    readonly priceableCount: number
    readonly alreadyBackfilledCount: number
    readonly unpriceableCount: number
    readonly conflictCount: number
    readonly appliedCount: number
    readonly totalComputedCostPicoUsd: string
    readonly totalComputedCostMicros: string
    readonly totalComputedCostUsd: string
    readonly newBackfillCostPicoUsd: string
    readonly newBackfillCostMicros: string
    readonly newBackfillCostUsd: string
  }
  readonly rows: readonly PlannedBackfillRow[]
  readonly unpriceableRows: readonly PlannedBackfillRow[]
  readonly conflictRows: readonly PlannedBackfillRow[]
  readonly reportHash: string
}

export const planResearchCostBackfill = (input: {
  readonly mode: 'dry-run' | 'apply'
  readonly rows: readonly UnpricedResearchAttemptRow[]
  readonly tariffSchedule: ResearchTariffSchedule
  readonly existingBackfills?: readonly ExistingBackfillRecord[]
  readonly appliedRunIds?: ReadonlySet<string>
}): Result.Result<ResearchCostBackfillPlan, ResearchCostBackfillError> =>
  Result.gen(function* () {
    const { tariffs, scheduleHash } = yield* prepareResearchTariffSchedule(input.tariffSchedule)
    const existingByRunId = new Map((input.existingBackfills ?? []).map((record) => [record.runId, record]))
    const sortedRows = [...input.rows].sort(
      (left, right) => compareCodePoint(left.createdAt, right.createdAt) || compareCodePoint(left.runId, right.runId),
    )

    const plannedRows: PlannedBackfillRow[] = []
    let activeCount = 0
    let historicalCount = 0
    const byMimirReason = { missing_allocation: 0, incomplete: 0, unexplained: 0 }
    let priceableCount = 0
    let alreadyBackfilledCount = 0
    let unpriceableCount = 0
    let conflictCount = 0
    let totalComputedCostPicoUsd = 0n
    let newBackfillCostPicoUsd = 0n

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

      const { effectiveAt, source: effectiveAtSource } = extractEffectiveAt(row)
      const modelResult = extractModel(row.receiptPayload, row.runPayload)
      const usageResult = extractAuthoritativeUsage(row.receiptPayload)
      const existing = existingByRunId.get(row.runId)

      if (usageResult.kind !== 'OK') {
        const status: BackfillRowStatus =
          usageResult.kind === 'MISSING' ? 'UNPRICEABLE_MISSING_TOKEN_USAGE' : 'UNPRICEABLE_INVALID_TOKEN_USAGE'
        if (existing !== undefined) {
          conflictCount += 1
          plannedRows.push({
            runId: row.runId,
            receiptHash: row.receiptHash,
            createdAt: row.createdAt,
            contract,
            mimirReason,
            outcome: row.outcome,
            model: modelResult.kind === 'OK' ? modelResult.model : null,
            effectiveAt,
            effectiveAtSource,
            status: 'CONFLICT',
            detail: `Existing backfill ${existing.backfillHash} found for row now failing usage verification: ${usageResult.detail}`,
            usage: null,
            tariffId: existing.tariffId,
            tariffHash: existing.tariffHash,
            computedCostPicoUsd: existing.computedCostPicoUsd,
            computedCostMicros: existing.computedCostMicros,
            computedCostUsd: formatMicrosToUsdString(BigInt(existing.computedCostMicros)),
            backfillHash: existing.backfillHash,
            payload: null,
          })
          continue
        }
        unpriceableCount += 1
        plannedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          model: modelResult.kind === 'OK' ? modelResult.model : null,
          effectiveAt,
          effectiveAtSource,
          status,
          detail: usageResult.detail,
          usage: null,
          tariffId: null,
          tariffHash: null,
          computedCostPicoUsd: null,
          computedCostMicros: null,
          computedCostUsd: null,
          backfillHash: null,
          payload: null,
        })
        continue
      }

      if (modelResult.kind !== 'OK') {
        const status: BackfillRowStatus =
          modelResult.kind === 'MISSING' ? 'UNPRICEABLE_MISSING_MODEL' : 'UNPRICEABLE_MODEL_MISMATCH'
        unpriceableCount += 1
        plannedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          model: null,
          effectiveAt,
          effectiveAtSource,
          status,
          detail: modelResult.detail,
          usage: {
            promptTokens: usageResult.promptTokens,
            completionTokens: usageResult.completionTokens,
            totalTokens: usageResult.totalTokens,
          },
          tariffId: null,
          tariffHash: null,
          computedCostPicoUsd: null,
          computedCostMicros: null,
          computedCostUsd: null,
          backfillHash: null,
          payload: null,
        })
        continue
      }

      const matchedTariff = tariffs.find(
        ({ entry }) =>
          entry.model === modelResult.model && entry.effectiveFrom <= effectiveAt && effectiveAt < entry.effectiveUntil,
      )
      if (matchedTariff === undefined) {
        unpriceableCount += 1
        plannedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          model: modelResult.model,
          effectiveAt,
          effectiveAtSource,
          status: 'UNPRICEABLE_MISSING_TARIFF',
          detail: `No dated tariff covers model ${modelResult.model} at ${effectiveAt}; refusing to substitute zero.`,
          usage: {
            promptTokens: usageResult.promptTokens,
            completionTokens: usageResult.completionTokens,
            totalTokens: usageResult.totalTokens,
          },
          tariffId: null,
          tariffHash: null,
          computedCostPicoUsd: null,
          computedCostMicros: null,
          computedCostUsd: null,
          backfillHash: null,
          payload: null,
        })
        continue
      }

      const costPicoUsd =
        BigInt(usageResult.promptTokens) * BigInt(matchedTariff.entry.inputMicrosPerMillionTokens) +
        BigInt(usageResult.completionTokens) * BigInt(matchedTariff.entry.outputMicrosPerMillionTokens)
      const costMicros = (costPicoUsd + 999_999n) / 1_000_000n
      const costUsd = formatMicrosToUsdString(costMicros)

      const payload: PlannedBackfillPayload = {
        schemaVersion: RESEARCH_COST_BACKFILL_RECORD_SCHEMA_VERSION,
        runId: row.runId,
        receiptHash: row.receiptHash,
        contract,
        mimirReason,
        outcome: row.outcome,
        model: modelResult.model,
        effectiveAt,
        effectiveAtSource,
        usage: {
          promptTokens: usageResult.promptTokens,
          completionTokens: usageResult.completionTokens,
          totalTokens: usageResult.totalTokens,
          usageFormat: usageResult.usageFormat,
        },
        tariff: {
          tariffId: matchedTariff.entry.tariffId,
          tariffHash: matchedTariff.tariffHash,
          provider: matchedTariff.entry.provider,
          model: matchedTariff.entry.model,
          source: matchedTariff.entry.source,
          ...(matchedTariff.entry.sourceEvidenceHash === undefined
            ? {}
            : { sourceEvidenceHash: matchedTariff.entry.sourceEvidenceHash }),
          effectiveFrom: matchedTariff.entry.effectiveFrom,
          effectiveUntil: matchedTariff.entry.effectiveUntil,
          inputMicrosPerMillionTokens: matchedTariff.entry.inputMicrosPerMillionTokens,
          outputMicrosPerMillionTokens: matchedTariff.entry.outputMicrosPerMillionTokens,
        },
        computedCostPicoUsd: costPicoUsd.toString(),
        computedCostMicros: costMicros.toString(),
        computedCostUsd: costUsd,
      }

      const hashResult = canonicalHashV1Result(payload)
      if (Result.isFailure(hashResult)) {
        return yield* Result.fail(
          new ResearchCostBackfillError({ message: `Failed hashing backfill record for ${row.runId}.` }),
        )
      }
      const backfillHash = hashResult.success

      if (existing !== undefined) {
        const matches =
          existing.backfillHash === backfillHash &&
          existing.receiptHash === row.receiptHash &&
          existing.tariffHash === matchedTariff.tariffHash &&
          existing.computedCostPicoUsd === costPicoUsd.toString()
        if (!matches) {
          conflictCount += 1
          plannedRows.push({
            runId: row.runId,
            receiptHash: row.receiptHash,
            createdAt: row.createdAt,
            contract,
            mimirReason,
            outcome: row.outcome,
            model: modelResult.model,
            effectiveAt,
            effectiveAtSource,
            status: 'CONFLICT',
            detail: `Existing backfill ${existing.backfillHash} (costPicoUsd=${existing.computedCostPicoUsd}) conflicts with computed ${backfillHash} (costPicoUsd=${costPicoUsd.toString()}).`,
            usage: {
              promptTokens: usageResult.promptTokens,
              completionTokens: usageResult.completionTokens,
              totalTokens: usageResult.totalTokens,
            },
            tariffId: matchedTariff.entry.tariffId,
            tariffHash: matchedTariff.tariffHash,
            computedCostPicoUsd: costPicoUsd.toString(),
            computedCostMicros: costMicros.toString(),
            computedCostUsd: costUsd,
            backfillHash,
            payload,
          })
          continue
        }
        alreadyBackfilledCount += 1
        totalComputedCostPicoUsd += costPicoUsd
        plannedRows.push({
          runId: row.runId,
          receiptHash: row.receiptHash,
          createdAt: row.createdAt,
          contract,
          mimirReason,
          outcome: row.outcome,
          model: modelResult.model,
          effectiveAt,
          effectiveAtSource,
          status: 'ALREADY_BACKFILLED',
          detail: `Idempotent match with existing backfill ${existing.backfillHash}.`,
          usage: {
            promptTokens: usageResult.promptTokens,
            completionTokens: usageResult.completionTokens,
            totalTokens: usageResult.totalTokens,
          },
          tariffId: matchedTariff.entry.tariffId,
          tariffHash: matchedTariff.tariffHash,
          computedCostPicoUsd: costPicoUsd.toString(),
          computedCostMicros: costMicros.toString(),
          computedCostUsd: costUsd,
          backfillHash,
          payload,
        })
        continue
      }

      priceableCount += 1
      totalComputedCostPicoUsd += costPicoUsd
      newBackfillCostPicoUsd += costPicoUsd
      plannedRows.push({
        runId: row.runId,
        receiptHash: row.receiptHash,
        createdAt: row.createdAt,
        contract,
        mimirReason,
        outcome: row.outcome,
        model: modelResult.model,
        effectiveAt,
        effectiveAtSource,
        status: 'PRICEABLE',
        detail: `Priced from recorded usage (${usageResult.promptTokens} in / ${usageResult.completionTokens} out) under tariff ${matchedTariff.entry.tariffId}.`,
        usage: {
          promptTokens: usageResult.promptTokens,
          completionTokens: usageResult.completionTokens,
          totalTokens: usageResult.totalTokens,
        },
        tariffId: matchedTariff.entry.tariffId,
        tariffHash: matchedTariff.tariffHash,
        computedCostPicoUsd: costPicoUsd.toString(),
        computedCostMicros: costMicros.toString(),
        computedCostUsd: costUsd,
        backfillHash,
        payload,
      })
    }

    const totalComputedCostMicros = (totalComputedCostPicoUsd + 999_999n) / 1_000_000n
    const newBackfillCostMicros = (newBackfillCostPicoUsd + 999_999n) / 1_000_000n
    const unpriceableRows = plannedRows.filter((row) => row.status.startsWith('UNPRICEABLE_'))
    const conflictRows = plannedRows.filter((row) => row.status === 'CONFLICT')

    const material = {
      schemaVersion: RESEARCH_COST_BACKFILL_REPORT_SCHEMA_VERSION,
      mode: input.mode,
      tariffScheduleHash: scheduleHash,
      summary: {
        totalUnpricedAttempts: plannedRows.length,
        byContract: { active: activeCount, historical: historicalCount },
        byMimirReason,
        priceableCount,
        alreadyBackfilledCount,
        unpriceableCount,
        conflictCount,
        appliedCount: input.appliedRunIds?.size ?? 0,
        totalComputedCostPicoUsd: totalComputedCostPicoUsd.toString(),
        totalComputedCostMicros: totalComputedCostMicros.toString(),
        totalComputedCostUsd: formatMicrosToUsdString(totalComputedCostMicros),
        newBackfillCostPicoUsd: newBackfillCostPicoUsd.toString(),
        newBackfillCostMicros: newBackfillCostMicros.toString(),
        newBackfillCostUsd: formatMicrosToUsdString(newBackfillCostMicros),
      },
      rows: plannedRows,
      unpriceableRows,
      conflictRows,
    } as const

    const reportHashResult = canonicalHashV1Result(material)
    if (Result.isFailure(reportHashResult)) {
      return yield* Result.fail(new ResearchCostBackfillError({ message: 'Failed hashing backfill plan report.' }))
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
): Effect.Effect<readonly UnpricedResearchAttemptRow[], ResearchCostBackfillError> =>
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
        new ResearchCostBackfillError({
          message: 'Failed querying unpriced research_inference_receipts.',
          detail: cause._tag,
        }),
    ),
  )

const readExistingBackfillsIfPresent = (
  sql: PgClient.PgClient,
): Effect.Effect<readonly ExistingBackfillRecord[], ResearchCostBackfillError> =>
  Effect.gen(function* () {
    const [existsRow] = yield* sql`
      SELECT (to_regclass('research_inference_cost_backfills') IS NOT NULL) AS present
    `.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ present: Schema.Boolean })]))),
      Effect.mapError(
        (cause) =>
          new ResearchCostBackfillError({
            message: 'Failed checking research_inference_cost_backfills table existence.',
            detail: cause._tag,
          }),
      ),
    )
    if (!existsRow.present) return []
    return yield* sql`
      SELECT
        run_id AS "runId",
        receipt_hash AS "receiptHash",
        tariff_id AS "tariffId",
        tariff_hash AS "tariffHash",
        computed_cost_pico_usd AS "computedCostPicoUsd",
        computed_cost_micros AS "computedCostMicros",
        backfill_hash AS "backfillHash"
      FROM research_inference_cost_backfills
      ORDER BY run_id ASC
    `.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ExistingBackfillRecordSchema), strictParseOptions)),
      Effect.mapError(
        (cause) =>
          new ResearchCostBackfillError({
            message: 'Failed reading existing research_inference_cost_backfills.',
            detail: cause._tag,
          }),
      ),
    )
  })

const ensureBackfillTable = (sql: PgClient.PgClient): Effect.Effect<void, ResearchCostBackfillError> =>
  sql`
    CREATE TABLE IF NOT EXISTS research_inference_cost_backfills (
      run_id text PRIMARY KEY REFERENCES research_inference_receipts (run_id),
      receipt_hash text NOT NULL CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
      schema_version text NOT NULL CHECK (schema_version = 'bayn.research-cost-backfill.v1'),
      tariff_id text NOT NULL,
      tariff_hash text NOT NULL CHECK (tariff_hash ~ '^[0-9a-f]{64}$'),
      effective_at timestamptz NOT NULL,
      model text NOT NULL,
      prompt_tokens bigint NOT NULL CHECK (prompt_tokens >= 0),
      completion_tokens bigint NOT NULL CHECK (completion_tokens >= 0),
      total_tokens bigint NOT NULL CHECK (total_tokens = prompt_tokens + completion_tokens),
      computed_cost_pico_usd text NOT NULL CHECK (computed_cost_pico_usd ~ '^[0-9]+$'),
      computed_cost_micros text NOT NULL CHECK (computed_cost_micros ~ '^[0-9]+$'),
      backfill_hash text NOT NULL CHECK (backfill_hash ~ '^[0-9a-f]{64}$'),
      payload jsonb NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT transaction_timestamp()
    )
  `.pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) =>
        new ResearchCostBackfillError({
          message: 'Failed ensuring append-only companion table research_inference_cost_backfills.',
          detail: cause._tag,
        }),
    ),
  )

const InsertedRunRowSchema = Schema.Struct({ runId: Sha256Schema })
const VerifiedBackfillRowSchema = Schema.Struct({ runId: Sha256Schema, backfillHash: Sha256Schema })

/**
 * Runs the research cost-coverage backfill against PostgreSQL.
 * - `mode: 'dry-run'` executes strictly inside a READ ONLY transaction with zero DDL or writes.
 * - `mode: 'apply'` writes ONLY to the append-only companion table `research_inference_cost_backfills`,
 *   preserving immutable `research_inference_runs` and `research_inference_receipts` untouched,
 *   skipping unpriceable rows fail-closed (or aborting on `--require-complete` / any conflict).
 */
export const executePostgresResearchCostBackfill = (
  sql: PgClient.PgClient,
  options: {
    readonly mode: 'dry-run' | 'apply'
    readonly tariffSchedule: ResearchTariffSchedule
    readonly requireComplete?: boolean
  },
): Effect.Effect<ResearchCostBackfillPlan, ResearchCostBackfillError> => {
  if (options.mode === 'dry-run') {
    return sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET TRANSACTION READ ONLY`.pipe(
            Effect.mapError(
              (cause) =>
                new ResearchCostBackfillError({
                  message: 'Failed setting READ ONLY transaction for dry-run.',
                  detail: cause._tag,
                }),
            ),
          )
          const rows = yield* readUnpricedResearchAttempts(sql)
          const existing = yield* readExistingBackfillsIfPresent(sql)
          return yield* Effect.fromResult(
            planResearchCostBackfill({
              mode: 'dry-run',
              rows,
              tariffSchedule: options.tariffSchedule,
              existingBackfills: existing,
            }),
          )
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === 'ResearchCostBackfillError'
            ? cause
            : new ResearchCostBackfillError({ message: 'Dry-run transaction failed.', detail: cause._tag }),
        ),
      )
  }

  return sql
    .withTransaction(
      Effect.gen(function* () {
        yield* ensureBackfillTable(sql)
        const rows = yield* readUnpricedResearchAttempts(sql)
        const existing = yield* readExistingBackfillsIfPresent(sql)
        const plan = yield* Effect.fromResult(
          planResearchCostBackfill({
            mode: 'apply',
            rows,
            tariffSchedule: options.tariffSchedule,
            existingBackfills: existing,
          }),
        )

        if (plan.conflictRows.length > 0) {
          return yield* new ResearchCostBackfillError({
            message: `Refusing to apply backfill: ${plan.conflictRows.length} existing backfill conflict(s) detected.`,
            detail: plan.conflictRows.map((row) => row.runId).join(','),
          })
        }
        if (options.requireComplete === true && plan.unpriceableRows.length > 0) {
          return yield* new ResearchCostBackfillError({
            message: `Refusing to apply backfill under --require-complete: ${plan.unpriceableRows.length} unpriceable row(s) lack authoritative token usage or dated tariff coverage.`,
            detail: plan.unpriceableRows.map((row) => `${row.runId}:${row.status}`).join(','),
          })
        }

        const priceable = plan.rows.filter(
          (
            row,
          ): row is PlannedBackfillRow & { readonly payload: PlannedBackfillPayload; readonly backfillHash: string } =>
            row.status === 'PRICEABLE' && row.payload !== null && row.backfillHash !== null,
        )

        const appliedRunIds = new Set<string>()
        for (const row of priceable) {
          const { payload, backfillHash } = row
          const inserted = yield* sql`
            INSERT INTO research_inference_cost_backfills (
              run_id,
              receipt_hash,
              schema_version,
              tariff_id,
              tariff_hash,
              effective_at,
              model,
              prompt_tokens,
              completion_tokens,
              total_tokens,
              computed_cost_pico_usd,
              computed_cost_micros,
              backfill_hash,
              payload
            ) VALUES (
              ${payload.runId},
              ${payload.receiptHash},
              ${payload.schemaVersion},
              ${payload.tariff.tariffId},
              ${payload.tariff.tariffHash},
              ${payload.effectiveAt}::timestamptz,
              ${payload.model},
              ${payload.usage.promptTokens},
              ${payload.usage.completionTokens},
              ${payload.usage.totalTokens},
              ${payload.computedCostPicoUsd},
              ${payload.computedCostMicros},
              ${backfillHash},
              ${sql.json(payload)}
            )
            ON CONFLICT (run_id) DO NOTHING
            RETURNING run_id AS "runId"
          `.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(InsertedRunRowSchema), strictParseOptions)),
            Effect.mapError(
              (cause) =>
                new ResearchCostBackfillError({
                  message: `Failed inserting backfill record for run ${payload.runId}.`,
                  detail: cause._tag,
                }),
            ),
          )
          if (inserted.length === 1) appliedRunIds.add(payload.runId)

          const [verified] = yield* sql`
            SELECT run_id AS "runId", backfill_hash AS "backfillHash"
            FROM research_inference_cost_backfills
            WHERE run_id = ${payload.runId}
          `.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(VerifiedBackfillRowSchema), strictParseOptions)),
            Effect.mapError(
              (cause) =>
                new ResearchCostBackfillError({
                  message: `Failed verifying persisted backfill record for run ${payload.runId}.`,
                  detail: cause._tag,
                }),
            ),
          )
          if (verified === undefined || verified.backfillHash !== backfillHash) {
            return yield* new ResearchCostBackfillError({
              message: `Concurrent backfill hash mismatch detected for run ${payload.runId}; aborting transaction.`,
            })
          }
        }

        return yield* Effect.fromResult(
          planResearchCostBackfill({
            mode: 'apply',
            rows,
            tariffSchedule: options.tariffSchedule,
            existingBackfills: existing,
            appliedRunIds,
          }),
        )
      }),
    )
    .pipe(
      Effect.mapError((cause) =>
        cause._tag === 'ResearchCostBackfillError'
          ? cause
          : new ResearchCostBackfillError({ message: 'Apply backfill transaction failed.', detail: cause._tag }),
      ),
    )
}

export const renderBackfillReportJson = (plan: ResearchCostBackfillPlan): string => `${JSON.stringify(plan, null, 2)}\n`

export const renderBackfillReportMarkdown = (plan: ResearchCostBackfillPlan): string => {
  const s = plan.summary
  const lines: string[] = [
    '# Bayn Research Cost-Coverage Backfill Report',
    '',
    `- **Mode**: \`${plan.mode}\``,
    `- **Tariff schedule hash**: \`${plan.tariffScheduleHash}\``,
    `- **Report hash**: \`${plan.reportHash}\``,
    `- **Unpriced attempts scanned**: ${s.totalUnpricedAttempts} (active: ${s.byContract.active}, historical: ${s.byContract.historical})`,
    `- **Mimir reason breakdown**: \`missing_allocation=${s.byMimirReason.missing_allocation}\`, \`incomplete=${s.byMimirReason.incomplete}\`, \`unexplained=${s.byMimirReason.unexplained}\``,
    `- **Plan disposition**: priceable=${s.priceableCount}, already_backfilled=${s.alreadyBackfilledCount}, unpriceable=${s.unpriceableCount}, conflicts=${s.conflictCount}, applied=${s.appliedCount}`,
    `- **Computed total cost (priceable + already backfilled)**: \`$${s.totalComputedCostUsd}\` (${s.totalComputedCostMicros} micros / ${s.totalComputedCostPicoUsd} picoUSD)`,
    `- **New backfill delta cost**: \`$${s.newBackfillCostUsd}\` (${s.newBackfillCostMicros} micros / ${s.newBackfillCostPicoUsd} picoUSD)`,
    '',
    '## Attempt Breakdown',
    '',
    '| Run ID | Contract | Mimir Reason | Outcome | Model | Tokens (In / Out) | Status | Tariff ID | Computed Cost (USD / Micros) |',
    '| --- | --- | --- | --- | --- | ---: | --- | --- | ---: |',
    ...plan.rows.map(
      (row) =>
        `| \`${row.runId.slice(0, 12)}\` | ${row.contract} | ${row.mimirReason} | ${row.outcome ?? 'NULL'} | ${row.model ?? '—'} | ${row.usage === null ? 'MISSING' : `${row.usage.promptTokens} / ${row.usage.completionTokens}`} | ${row.status} | ${row.tariffId ?? '—'} | ${row.computedCostUsd === null ? 'UNPRICED' : `$${row.computedCostUsd} (${row.computedCostMicros})`} |`,
    ),
    '',
  ]
  if (plan.unpriceableRows.length > 0) {
    lines.push('## Fail-Closed Unpriceable Rows (Never Fabricated)', '')
    for (const row of plan.unpriceableRows) {
      lines.push(`- \`${row.runId}\` (${row.status}): ${row.detail}`)
    }
    lines.push('')
  }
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

const resolvePathThroughExistingParent = (targetPath: string): string => {
  const absolute = resolve(targetPath)
  const segments: string[] = []
  let probe = absolute
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) return absolute
    segments.unshift(relative(parent, probe))
    probe = parent
  }
  const realBase = realpathSync(probe)
  return segments.length === 0 ? realBase : resolve(realBase, ...segments)
}

export const assertBackfillOutputPathOutsideRepo = (
  outPath: string,
  repoRootHint: string = import.meta.dir,
): Result.Result<string, ResearchCostBackfillError> => {
  const resolvedOut = resolvePathThroughExistingParent(outPath)
  const roots = [findGitRepoRoot(repoRootHint), findGitRepoRoot(process.cwd())].filter(
    (root): root is string => root !== null,
  )
  for (const root of roots) {
    const realRoot = realpathSync(root)
    const rel = relative(realRoot, resolvedOut)
    const isOutside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    if (!isOutside) {
      return Result.fail(
        new ResearchCostBackfillError({
          message:
            'Refusing to write backfill report inside the git checkout; pass an --out path outside the repository or omit --out for stdout.',
          detail: resolvedOut,
        }),
      )
    }
  }
  return Result.succeed(resolvedOut)
}

const usage = [
  'Usage: bun services/bayn/tools/reports/backfill-research-cost-coverage.ts',
  '  (--postgres | --input <unpriced-attempts.json>)',
  '  [--dry-run | --apply] [--require-complete] [--tariff-file <tariffs.json>]',
  '  [--format json|markdown] [--out <path-outside-repo>]',
  'Defaults to --dry-run. Never modifies immutable research_inference_runs or research_inference_receipts.',
].join('\n')

type BackfillCliSource = { readonly kind: 'postgres' } | { readonly kind: 'json'; readonly path: string }

type BackfillCliOptions =
  | { readonly kind: 'help' }
  | {
      readonly kind: 'run'
      readonly source: BackfillCliSource
      readonly mode: 'dry-run' | 'apply'
      readonly requireComplete: boolean
      readonly tariffFile: string | undefined
      readonly format: 'json' | 'markdown'
      readonly outPath: string | undefined
    }

export const parseBackfillArguments = (
  args: readonly string[],
): Result.Result<BackfillCliOptions, ResearchCostBackfillError> =>
  Result.gen(function* () {
    if (args.length === 1 && args[0] === '--help') return { kind: 'help' } as const
    const parsed = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            postgres: { type: 'boolean' },
            input: { type: 'string' },
            'dry-run': { type: 'boolean' },
            apply: { type: 'boolean' },
            'require-complete': { type: 'boolean' },
            'tariff-file': { type: 'string' },
            format: { type: 'string', default: 'json' },
            out: { type: 'string' },
          },
          tokens: true,
        }),
      catch: () => new ResearchCostBackfillError({ message: usage }),
    })
    const flagNames = parsed.tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
    if (new Set(flagNames).size !== flagNames.length) {
      return yield* Result.fail(new ResearchCostBackfillError({ message: `Duplicate CLI flag. ${usage}` }))
    }
    const { values } = parsed
    if (values['dry-run'] === true && values.apply === true) {
      return yield* Result.fail(
        new ResearchCostBackfillError({ message: `--dry-run and --apply are mutually exclusive. ${usage}` }),
      )
    }
    const mode: 'dry-run' | 'apply' = values.apply === true ? 'apply' : 'dry-run'
    const usePostgres = values.postgres === true
    const inputPath = values.input
    if (usePostgres === (inputPath !== undefined)) {
      return yield* Result.fail(
        new ResearchCostBackfillError({ message: `Specify exactly one of --postgres or --input. ${usage}` }),
      )
    }
    if (!usePostgres && mode === 'apply') {
      return yield* Result.fail(
        new ResearchCostBackfillError({
          message: `--apply requires --postgres (cannot mutate a static --input file). ${usage}`,
        }),
      )
    }
    const format = values.format
    if (format !== 'json' && format !== 'markdown') {
      return yield* Result.fail(new ResearchCostBackfillError({ message: `Invalid --format. ${usage}` }))
    }
    const outPath = values.out
    if (outPath !== undefined && outPath.trim() === '') {
      return yield* Result.fail(new ResearchCostBackfillError({ message: `Invalid --out path. ${usage}` }))
    }
    const tariffFile = values['tariff-file']
    if (tariffFile !== undefined && tariffFile.trim() === '') {
      return yield* Result.fail(new ResearchCostBackfillError({ message: `Invalid --tariff-file path. ${usage}` }))
    }
    return {
      kind: 'run',
      source: usePostgres ? { kind: 'postgres' } : { kind: 'json', path: inputPath! },
      mode,
      requireComplete: values['require-complete'] === true,
      tariffFile,
      format,
      outPath,
    } as const
  })

const loadBackfillPostgresTls = Effect.gen(function* () {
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
    catch: () => new ResearchCostBackfillError({ message: 'Invalid PostgreSQL TLS CA certificate.' }),
  })
  return { ca, rejectUnauthorized: true, ...(Option.isSome(servername) ? { servername: servername.value } : {}) }
}).pipe(
  Effect.mapError((cause) =>
    cause._tag === 'ResearchCostBackfillError'
      ? cause
      : new ResearchCostBackfillError({ message: 'Invalid PostgreSQL TLS configuration.' }),
  ),
)

const backfillPostgresLayer = PgClient.layerFrom(
  Effect.gen(function* () {
    const ssl = yield* loadBackfillPostgresTls
    const url = yield* Config.Redacted('BAYN_POSTGRES_URL')
    return yield* PgClient.make({
      url,
      ssl,
      transformJson: false,
      maxConnections: 1,
      applicationName: 'bayn-research-cost-backfill',
      connectTimeout: '5 seconds',
    })
  }),
)

const readTariffSchedule = (
  fs: FileSystem.FileSystem,
  tariffFile: string | undefined,
): Effect.Effect<ResearchTariffSchedule, ResearchCostBackfillError> => {
  if (tariffFile === undefined) return Effect.succeed(defaultResearchTariffSchedule)
  return fs.readFileString(tariffFile).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ResearchTariffScheduleSchema), strictParseOptions)),
    Effect.mapError(
      (cause) =>
        new ResearchCostBackfillError({
          message: `Cannot read or validate tariff schedule file: ${tariffFile}`,
          detail: cause._tag,
        }),
    ),
  )
}

export const runResearchCostBackfill = (
  args: readonly string[],
): Effect.Effect<void, ResearchCostBackfillError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const options = yield* Effect.fromResult(parseBackfillArguments(args))
    if (options.kind === 'help') {
      return yield* Console.log(usage)
    }
    const validatedOut =
      options.outPath === undefined
        ? undefined
        : yield* Effect.fromResult(assertBackfillOutputPathOutsideRepo(options.outPath))

    const fs = yield* FileSystem.FileSystem
    const tariffSchedule = yield* readTariffSchedule(fs, options.tariffFile)

    const source = options.source
    const plan =
      source.kind === 'json'
        ? yield* Effect.gen(function* () {
            const parsed = yield* fs.readFileString(source.path).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.fromJsonString(BackfillInputFileSchema), strictParseOptions),
              ),
              Effect.mapError(
                (cause) =>
                  new ResearchCostBackfillError({
                    message: `Cannot read or validate unpriced attempts JSON: ${source.path}`,
                    detail: cause._tag,
                  }),
              ),
            )
            return yield* Effect.fromResult(
              planResearchCostBackfill({
                mode: 'dry-run',
                rows: parsed.rows,
                tariffSchedule,
                ...(parsed.existingBackfills === undefined ? {} : { existingBackfills: parsed.existingBackfills }),
              }),
            )
          })
        : yield* Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            return yield* executePostgresResearchCostBackfill(sql, {
              mode: options.mode,
              tariffSchedule,
              requireComplete: options.requireComplete,
            })
          }).pipe(
            // @effect-diagnostics-next-line strictEffectProvide:off -- CLI owns its short-lived Postgres connection pool
            Effect.provide(backfillPostgresLayer),
            Effect.mapError((cause) =>
              cause._tag === 'ResearchCostBackfillError'
                ? cause
                : new ResearchCostBackfillError({
                    message: 'Postgres connection failed for research cost backfill.',
                    detail: cause._tag,
                  }),
            ),
          )

    const rendered = options.format === 'json' ? renderBackfillReportJson(plan) : renderBackfillReportMarkdown(plan)
    if (validatedOut === undefined) {
      return yield* Console.log(rendered.trimEnd())
    }
    yield* fs.writeFileString(validatedOut, rendered, { mode: 0o600 }).pipe(
      Effect.mapError(
        (cause) =>
          new ResearchCostBackfillError({
            message: `Cannot write backfill report file: ${validatedOut}`,
            detail: cause._tag,
          }),
      ),
    )
  })

export const validateTokenCount = Schema.is(NonNegativeIntegerSchema)

if (import.meta.main) {
  NodeRuntime.runMain(
    runResearchCostBackfill(process.argv.slice(2)).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entry point owns platform services
      Effect.provide(NodeServices.layer),
    ),
  )
}
