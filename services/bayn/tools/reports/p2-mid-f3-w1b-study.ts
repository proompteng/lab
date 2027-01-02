import { X509Certificate } from 'node:crypto'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Config, ConfigProvider, Console, Data, Effect, FileSystem, Option, Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { BrokerEnvironmentSchema, type BrokerEnvironment } from '@/src/broker/identity'
import { compareCodePoint } from '@/src/compare'
import { OrderSide } from '@/src/execution/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import { priceInferenceUsage } from '@/src/inference-costs'
import { inferenceExpenseRateCard } from '@/src/inference-expense'
import { compareIntradayInstants } from '@/src/market-data/intraday/time'
import {
  IsoDateSchema,
  PositiveMicrosSchema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { calculateSessionFees, equityFeeScheduleAt, type FeeInput } from '@/src/strategy/execution-model/fees'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import { utcInstantFromEpochMillis } from '@/src/time'
import {
  AuditInput,
  XenonEntryTagSchema,
  type AuditEntry,
  type AuditFill,
  type AuditInput as LiveProfitabilityAuditInput,
  type AuditOrder,
  type AuditSession,
  type XenonEntryTag,
} from '@/tools/reports/live-profitability/evidence'
import { basketFamily, notionalPerMicro, usdMicros } from '@/tools/reports/live-profitability/fill-economics'
import { readProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-postgres'
import { dollars } from '@/tools/reports/live-profitability/render'

export const STUDY_SCHEMA_VERSION = 'bayn.p2-mid-f3-w1b-study.v1' as const
export const STUDY_INPUT_SCHEMA_VERSION = 'bayn.p2-mid-f3-w1b-study-input.v1' as const
/** First 2027 regular US equity trading session where FINRA TAF resumes at $0.000195/sh (capped at $9.79/order). */
export const STUDY_2027_FEE_DATE = '2027-01-04' as const
export const STUDY_2027_JEV_TARIFF_EFFECTIVE_AT = '2027-01-04T00:00:00.000Z' as const
/** 10:05 America/New_York in minutes after midnight. */
export const OPENING_CUTOFF_NY_MINUTE = 10 * 60 + 5
/** 12:30 America/New_York in minutes after midnight. */
export const AFTERNOON_P2_START_NY_MINUTE = 12 * 60 + 30

export class SleeveStudyError extends Data.TaggedError('SleeveStudyError')<{
  readonly message: string
  readonly detail?: string
}> {}

export type StudySleeveId = 'OPENING_PRE_1005' | 'MID_MORNING_P2' | 'AFTERNOON_P2' | 'UNATTRIBUTED'
export type StudyFamilyId = 'F1' | 'F3_W1A' | 'F3_W1B' | 'P2_MID' | 'UNATTRIBUTED'
export type InferenceCoverageStatus = 'COMPLETE' | 'INCOMPLETE_TOKENS' | 'UNAVAILABLE' | 'UNATTRIBUTED_FAMILY'
export type CounterfactualScenarioId =
  | 'BASELINE'
  | 'RETIRE_P2_MID_MORNING'
  | 'RETIRE_ALL_P2_MID'
  | 'RETIRE_F3_W1B'
  | 'RETIRE_P2_MID_AND_F3_W1B'
  | 'RETIRE_P2_MID_MORNING_AND_F3_W1B'

export const STUDY_SLEEVE_ORDER: readonly StudySleeveId[] = [
  'OPENING_PRE_1005',
  'MID_MORNING_P2',
  'AFTERNOON_P2',
  'UNATTRIBUTED',
] as const

export const OPENING_SUBFAMILY_ORDER: readonly ('F1' | 'F3_W1A' | 'F3_W1B')[] = ['F1', 'F3_W1A', 'F3_W1B'] as const

const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const StudyFillSchema = Schema.Struct({
  id: StrictNonEmptyStringSchema,
  orderId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  at: UtcSourceTimestampSchema,
  quantityAtoms: PositiveMicrosSchema,
  priceAtoms: PositiveMicrosSchema,
  realizedMicros: Schema.NullOr(SignedMicrosSchema),
})
export type StudyFill = typeof StudyFillSchema.Type

export const StudyEntrySchema = Schema.Struct({
  id: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: Schema.Enum(OrderSide),
  xenonTag: Schema.optionalKey(XenonEntryTagSchema),
  originatingMinute: Schema.optionalKey(NonNegativeIntSchema),
  entryAt: UtcSourceTimestampSchema,
  filled: Schema.Boolean,
  fills: Schema.Array(StudyFillSchema),
})
export type StudyEntry = typeof StudyEntrySchema.Type

export const StudyInferenceCallSchema = Schema.Struct({
  requestId: StrictNonEmptyStringSchema,
  at: UtcSourceTimestampSchema,
  entryClockAt: Schema.optionalKey(UtcSourceTimestampSchema),
  symbol: Schema.optionalKey(SymbolSchema),
  cycleId: Schema.optionalKey(StrictNonEmptyStringSchema),
  requestHash: Schema.optionalKey(StrictNonEmptyStringSchema),
  xenonTag: Schema.optionalKey(XenonEntryTagSchema),
  originatingMinute: Schema.optionalKey(NonNegativeIntSchema),
  model: StrictNonEmptyStringSchema,
  purpose: Schema.optionalKey(Schema.Literals(['ENTRY', 'MANAGE', 'OTHER'])),
  inputTokens: Schema.NullOr(UnsignedMicrosSchema),
  outputTokens: Schema.NullOr(UnsignedMicrosSchema),
})
export type StudyInferenceCall = typeof StudyInferenceCallSchema.Type

export const StudySessionSchema = Schema.Struct({
  date: IsoDateSchema,
  sessionOpenAt: Schema.optionalKey(UtcInstantSchema),
  inferenceCoverage: Schema.optionalKey(Schema.Literals(['COMPLETE_EXPORT', 'UNAVAILABLE'])),
  unquotedInferenceRequests: Schema.optionalKey(NonNegativeIntSchema),
  missingFillEvents: Schema.optionalKey(NonNegativeIntSchema),
  entries: Schema.Array(StudyEntrySchema),
  unattributedFills: Schema.optionalKey(Schema.Array(StudyFillSchema)),
  inferenceCalls: Schema.Array(StudyInferenceCallSchema),
})
export type StudySession = typeof StudySessionSchema.Type

export const SleeveStudyInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal(STUDY_INPUT_SCHEMA_VERSION),
  sessions: Schema.Array(StudySessionSchema),
})
export type SleeveStudyInput = typeof SleeveStudyInputSchema.Type

const decodeStudyInput = Schema.decodeUnknownResult(SleeveStudyInputSchema, strictParseOptions)
const decodeAuditInput = Schema.decodeUnknownResult(AuditInput, strictParseOptions)

const nyHourMinuteFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
})

/** Returns local America/New_York minutes since midnight [0..1439], DST-aware. */
export const newYorkMinuteOfDay = (isoTimestamp: string): number | null => {
  const millis = Date.parse(isoTimestamp)
  if (!Number.isFinite(millis)) return null
  const parts = nyHourMinuteFormatter.formatToParts(new Date(millis))
  const hourPart = parts.find((part) => part.type === 'hour')?.value
  const minutePart = parts.find((part) => part.type === 'minute')?.value
  if (hourPart === undefined || minutePart === undefined) return null
  const hour = Number.parseInt(hourPart, 10)
  const minute = Number.parseInt(minutePart, 10)
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  return (hour % 24) * 60 + minute
}

const resolveEffectiveTimestamp = (
  fallbackAt: string,
  sessionOpenAt: string | undefined,
  originatingMinute: number | undefined,
): string => {
  if (originatingMinute === undefined || sessionOpenAt === undefined) return fallbackAt
  const openMillis = Date.parse(sessionOpenAt)
  if (!Number.isFinite(openMillis)) return fallbackAt
  return utcInstantFromEpochMillis(openMillis + originatingMinute * 60_000)
}

export const classifyEntrySleeve = (input: {
  readonly xenonTag: XenonEntryTag | undefined
  readonly at: string
  readonly sessionOpenAt?: string
  readonly originatingMinute?: number
}): { readonly sleeve: StudySleeveId; readonly family: StudyFamilyId; readonly nyMinuteOfDay: number | null } => {
  const effectiveAt = resolveEffectiveTimestamp(input.at, input.sessionOpenAt, input.originatingMinute)
  const nyMinute = newYorkMinuteOfDay(effectiveAt)
  const family: StudyFamilyId = input.xenonTag === undefined ? 'UNATTRIBUTED' : basketFamily[input.xenonTag]
  if (nyMinute === null) return { sleeve: 'UNATTRIBUTED', family, nyMinuteOfDay: null }
  if (family === 'F1' || family === 'F3_W1A' || family === 'F3_W1B') {
    return {
      sleeve: nyMinute < OPENING_CUTOFF_NY_MINUTE ? 'OPENING_PRE_1005' : 'UNATTRIBUTED',
      family,
      nyMinuteOfDay: nyMinute,
    }
  }
  if (family === 'P2_MID') {
    if (nyMinute >= AFTERNOON_P2_START_NY_MINUTE) {
      return { sleeve: 'AFTERNOON_P2', family, nyMinuteOfDay: nyMinute }
    }
    if (nyMinute >= OPENING_CUTOFF_NY_MINUTE) {
      return { sleeve: 'MID_MORNING_P2', family, nyMinuteOfDay: nyMinute }
    }
    return { sleeve: 'UNATTRIBUTED', family, nyMinuteOfDay: nyMinute }
  }
  return { sleeve: 'UNATTRIBUTED', family: 'UNATTRIBUTED', nyMinuteOfDay: nyMinute }
}

/**
 * Classifies an inference call strictly from proven `xenonTag` + originating clock.
 * Never guesses sleeve/family from wall-clock time alone when `xenonTag` is absent (for example,
 * a post-10:05 MANAGE call on an opening position must never be misattributed to Mid-morning P2).
 */
export const classifyInferenceCallSleeve = (input: {
  readonly xenonTag: XenonEntryTag | undefined
  readonly at: string
  readonly entryClockAt?: string
  readonly sessionOpenAt?: string
  readonly originatingMinute?: number
}): { readonly sleeve: StudySleeveId; readonly family: StudyFamilyId; readonly nyMinuteOfDay: number | null } => {
  const clockAt = input.entryClockAt ?? input.at
  if (input.xenonTag === undefined) {
    return {
      sleeve: 'UNATTRIBUTED',
      family: 'UNATTRIBUTED',
      nyMinuteOfDay: newYorkMinuteOfDay(
        resolveEffectiveTimestamp(clockAt, input.sessionOpenAt, input.originatingMinute),
      ),
    }
  }
  return classifyEntrySleeve({
    xenonTag: input.xenonTag,
    at: clockAt,
    ...(input.sessionOpenAt === undefined ? {} : { sessionOpenAt: input.sessionOpenAt }),
    ...(input.originatingMinute === undefined ? {} : { originatingMinute: input.originatingMinute }),
  })
}

const resolveJev2027Rate = () => {
  const matched = inferenceExpenseRateCard.rates.find(
    (rate) =>
      rate.provider === 'typesafe' &&
      rate.model === 'jev-1.16.0' &&
      rate.effectiveFrom <= STUDY_2027_JEV_TARIFF_EFFECTIVE_AT &&
      STUDY_2027_JEV_TARIFF_EFFECTIVE_AT < rate.effectiveUntil,
  )
  if (matched === undefined) {
    return Result.fail(
      new SleeveStudyError({
        message: 'Bayn inferenceExpenseRateCard lacks an active 2027 TypeSafe jev-1.16.0 tariff',
      }),
    )
  }
  return Result.succeed(matched)
}

const aggregateFillsByOrderForFees = (fills: readonly StudyFill[]): readonly FeeInput[] => {
  const grouped = new Map<
    string,
    { symbol: string; side: 'buy' | 'sell'; quantityAtoms: bigint; rawNotional: bigint }
  >()
  for (const fill of fills) {
    const side: 'buy' | 'sell' = fill.side === OrderSide.Buy ? 'buy' : 'sell'
    const key = `${fill.orderId}|${fill.symbol}|${side}`
    const quantityAtoms = BigInt(fill.quantityAtoms)
    const rawNotional = BigInt(fill.priceAtoms) * quantityAtoms
    const existing = grouped.get(key)
    if (existing === undefined) {
      grouped.set(key, { symbol: fill.symbol, side, quantityAtoms, rawNotional })
    } else {
      existing.quantityAtoms += quantityAtoms
      existing.rawNotional += rawNotional
    }
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => compareCodePoint(left, right))
    .map(([, row]) => ({
      symbol: row.symbol,
      side: row.side,
      quantityAtoms: row.quantityAtoms,
      notionalMicros: usdMicros(row.rawNotional),
    }))
}

export interface CostedEconomics {
  readonly sessions: number
  readonly entries: number
  readonly filledEntries: number
  readonly fills: number
  readonly tradedNotionalMicros: string
  readonly totalSharesAtoms: string
  readonly sellSharesAtoms: string
  readonly grossRealizedMicros: string | null
  readonly completeGross: boolean
  readonly missingFillEvents: number
  readonly incompleteGrossReason: 'MISSING_FILL_EVENTS' | 'NULL_REALIZED_MICROS' | null
  readonly fees2027: {
    readonly commissionMicros: string
    readonly secMicros: string
    readonly tafMicros: string
    readonly catMicros: string
    readonly cryptoMicros: string
    readonly totalTradingFeesMicros: string
  }
  readonly inference2027: {
    readonly coverageStatus: InferenceCoverageStatus
    readonly unavailableReason: 'MISSING_INFERENCE_EXPORT' | 'PENDING_UNQUOTED_REQUESTS' | null
    readonly unquotedRequests: number
    readonly calls: number
    readonly pricedCalls: number
    readonly unpricedCalls: number
    readonly inputTokens: string | null
    readonly outputTokens: string | null
    readonly costPicoUsd: string | null
    readonly costMicros: string | null
    readonly complete: boolean
  }
  readonly netAfter2027TradingFeesMicros: string | null
  readonly netAfterAll2027CostsMicros: string | null
}

export interface SleeveAttributionRow extends CostedEconomics {
  readonly sleeve: StudySleeveId
  readonly label: string
  readonly windowEt: string
  readonly tags: readonly XenonEntryTag[]
}

export interface OpeningSubfamilyRow extends CostedEconomics {
  readonly family: 'F1' | 'F3_W1A' | 'F3_W1B'
  readonly tags: readonly XenonEntryTag[]
}

export interface CounterfactualScenarioRow extends CostedEconomics {
  readonly scenario: CounterfactualScenarioId
  readonly description: string
  readonly excludedEntries: number
  readonly excludedFills: number
  readonly excludedInferenceCalls: number
  readonly deltaVsBaseline: {
    readonly grossRealizedMicros: string | null
    readonly totalTradingFeesMicros: string
    readonly jevInferenceCostMicros: string | null
    readonly netAfter2027TradingFeesMicros: string | null
    readonly netAfterAll2027CostsMicros: string | null
  }
}

export interface SleeveStudyReport {
  readonly schemaVersion: typeof STUDY_SCHEMA_VERSION
  readonly feeBasis: {
    readonly effectiveDate: string
    readonly scheduleVersion: string
    readonly commissionBps: number
    readonly secSellBps: number
    readonly tafSellPerShareMicros: string
    readonly tafMaximumPerOrderMicros: string
    readonly catPerShareMicros: string
    readonly roundingIncrementMicros: string
    readonly jevModel: string
    readonly jevInputMicrosPerMillionTokens: string
    readonly jevOutputMicrosPerMillionTokens: string
    readonly jevTariffSource: string
  }
  readonly dateRange: {
    readonly from: string | null
    readonly to: string | null
    readonly sessionCount: number
    readonly sessions: readonly string[]
  }
  readonly inferenceCoverage: 'COMPLETE_EXPORT' | 'UNAVAILABLE'
  readonly unquotedInferenceRequests: number
  readonly unattributedInferenceCalls: number
  readonly missingFillEvents: number
  readonly totals: CostedEconomics
  readonly sleeveFeeRoundingDeltaMicros: string
  readonly sleeves: readonly SleeveAttributionRow[]
  readonly openingSubfamilies: readonly OpeningSubfamilyRow[]
  readonly counterfactuals: readonly CounterfactualScenarioRow[]
  readonly methodologyNotes: readonly string[]
  readonly reportHash: string
}

const SLEEVE_METADATA: Readonly<Record<StudySleeveId, { readonly label: string; readonly windowEt: string }>> = {
  OPENING_PRE_1005: { label: 'Opening < 10:05 (F1, F3, F3_W1B)', windowEt: '< 10:05 ET' },
  MID_MORNING_P2: { label: 'Mid-morning P2 (10:05-12:30, P2_MID)', windowEt: '10:05-12:30 ET' },
  AFTERNOON_P2: { label: 'Afternoon P2 (>= 12:30, P2_MID)', windowEt: '>= 12:30 ET' },
  UNATTRIBUTED: { label: 'Unattributed / Outside Target Windows', windowEt: 'other' },
}

interface TaggedEntry {
  readonly sessionDate: string
  readonly entry: StudyEntry
  readonly sleeve: StudySleeveId
  readonly family: StudyFamilyId
}

interface TaggedFill {
  readonly sessionDate: string
  readonly fill: StudyFill
  readonly sleeve: StudySleeveId
  readonly family: StudyFamilyId
}

interface TaggedInferenceCall {
  readonly sessionDate: string
  readonly call: StudyInferenceCall
  readonly sleeve: StudySleeveId
  readonly family: StudyFamilyId
}

const evaluateCostedBucket = (input: {
  readonly feeDate: string
  readonly jevRate: Result.Result.Success<ReturnType<typeof resolveJev2027Rate>>
  readonly entries: readonly TaggedEntry[]
  readonly fills: readonly TaggedFill[]
  readonly calls: readonly TaggedInferenceCall[]
  readonly missingFillEvents: number
  readonly unquotedInferenceRequests: number
  readonly inferenceEvidenceUnavailable: boolean
  readonly inferenceAttributionIncomplete: boolean
}): Result.Result<CostedEconomics, SleeveStudyError> =>
  Result.gen(function* () {
    const activeSessions = new Set<string>()
    for (const item of input.entries) activeSessions.add(item.sessionDate)
    for (const item of input.fills) activeSessions.add(item.sessionDate)
    for (const item of input.calls) activeSessions.add(item.sessionDate)

    const fillsBySession = new Map<string, StudyFill[]>()
    let rawNotionalSum = 0n
    let totalSharesAtoms = 0n
    let sellSharesAtoms = 0n
    let hasNullRealizedFill = false
    let grossRealized: bigint | null = input.missingFillEvents === 0 ? 0n : null
    for (const item of input.fills) {
      const list = fillsBySession.get(item.sessionDate) ?? []
      list.push(item.fill)
      fillsBySession.set(item.sessionDate, list)
      const qty = BigInt(item.fill.quantityAtoms)
      rawNotionalSum += BigInt(item.fill.priceAtoms) * qty
      totalSharesAtoms += qty
      if (item.fill.side === OrderSide.Sell) sellSharesAtoms += qty
      if (item.fill.realizedMicros === null) {
        hasNullRealizedFill = true
        grossRealized = null
      } else if (grossRealized !== null) {
        grossRealized += BigInt(item.fill.realizedMicros)
      }
    }
    const incompleteGrossReason: CostedEconomics['incompleteGrossReason'] =
      input.missingFillEvents > 0 ? 'MISSING_FILL_EVENTS' : hasNullRealizedFill ? 'NULL_REALIZED_MICROS' : null

    let commissionMicros = 0n
    let secMicros = 0n
    let tafMicros = 0n
    let catMicros = 0n
    let cryptoMicros = 0n
    let totalTradingFeesMicros = 0n

    const sortedSessionDates = [...fillsBySession.keys()].sort(compareCodePoint)
    for (const sessionDate of sortedSessionDates) {
      const sessionFills = fillsBySession.get(sessionDate) ?? []
      const orderInputs = aggregateFillsByOrderForFees(sessionFills)
      const feeResult = calculateSessionFees(
        orderInputs,
        intradayExecutionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        input.feeDate,
      )
      if (Result.isFailure(feeResult)) {
        return yield* Result.fail(
          new SleeveStudyError({
            message: `Failed computing 2027 trading fees for session ${sessionDate}`,
            detail: feeResult.failure._tag,
          }),
        )
      }
      const fees = feeResult.success
      commissionMicros += fees.commissionMicros
      secMicros += fees.secMicros
      tafMicros += fees.tafMicros
      catMicros += fees.catMicros
      cryptoMicros += fees.cryptoMicros
      totalTradingFeesMicros += fees.totalMicros
    }

    let pricedCalls = 0
    let unpricedCalls = 0
    let totalInputTokens = 0n
    let totalOutputTokens = 0n
    let totalInferencePicoUsd = 0n

    for (const item of input.calls) {
      const { inputTokens, outputTokens } = item.call
      if (inputTokens === null || outputTokens === null) {
        unpricedCalls += 1
        continue
      }
      const inBig = BigInt(inputTokens)
      const outBig = BigInt(outputTokens)
      const priced = priceInferenceUsage(
        { inputTokens: inBig, outputTokens: outBig, cachedInputTokens: 0n, cacheWriteInputTokens: 0n },
        input.jevRate,
      )
      if (Result.isFailure(priced)) {
        return yield* Result.fail(
          new SleeveStudyError({
            message: `Failed pricing Jev inference call ${item.call.requestId}`,
            detail: priced.failure.message,
          }),
        )
      }
      pricedCalls += 1
      totalInputTokens += inBig
      totalOutputTokens += outBig
      totalInferencePicoUsd += priced.success
    }

    let coverageStatus: InferenceCoverageStatus
    let unavailableReason: CostedEconomics['inference2027']['unavailableReason'] = null
    if (input.unquotedInferenceRequests > 0) {
      coverageStatus = 'UNAVAILABLE'
      unavailableReason = 'PENDING_UNQUOTED_REQUESTS'
    } else if (input.inferenceEvidenceUnavailable) {
      coverageStatus = 'UNAVAILABLE'
      unavailableReason = 'MISSING_INFERENCE_EXPORT'
    } else if (input.inferenceAttributionIncomplete) {
      coverageStatus = 'UNATTRIBUTED_FAMILY'
    } else if (unpricedCalls > 0) {
      coverageStatus = 'INCOMPLETE_TOKENS'
    } else {
      coverageStatus = 'COMPLETE'
    }

    const inferenceComplete = coverageStatus === 'COMPLETE'
    const withholdInferenceCost = coverageStatus === 'UNAVAILABLE' || coverageStatus === 'UNATTRIBUTED_FAMILY'
    const inferenceCostMicros = withholdInferenceCost ? null : (totalInferencePicoUsd + 999_999n) / 1_000_000n
    const tradedNotionalMicros = (rawNotionalSum / notionalPerMicro).toString()
    const netAfter2027TradingFees = grossRealized === null ? null : grossRealized - totalTradingFeesMicros
    const netAfterAll2027Costs =
      netAfter2027TradingFees === null || !inferenceComplete || inferenceCostMicros === null
        ? null
        : netAfter2027TradingFees - inferenceCostMicros

    return {
      sessions: activeSessions.size,
      entries: input.entries.length,
      filledEntries: input.entries.filter((item) => item.entry.filled).length,
      fills: input.fills.length,
      tradedNotionalMicros,
      totalSharesAtoms: totalSharesAtoms.toString(),
      sellSharesAtoms: sellSharesAtoms.toString(),
      grossRealizedMicros: grossRealized?.toString() ?? null,
      completeGross: grossRealized !== null,
      missingFillEvents: input.missingFillEvents,
      incompleteGrossReason,
      fees2027: {
        commissionMicros: commissionMicros.toString(),
        secMicros: secMicros.toString(),
        tafMicros: tafMicros.toString(),
        catMicros: catMicros.toString(),
        cryptoMicros: cryptoMicros.toString(),
        totalTradingFeesMicros: totalTradingFeesMicros.toString(),
      },
      inference2027: {
        coverageStatus,
        unavailableReason,
        unquotedRequests: input.unquotedInferenceRequests,
        calls: input.calls.length,
        pricedCalls,
        unpricedCalls,
        inputTokens: withholdInferenceCost ? null : totalInputTokens.toString(),
        outputTokens: withholdInferenceCost ? null : totalOutputTokens.toString(),
        costPicoUsd: withholdInferenceCost ? null : totalInferencePicoUsd.toString(),
        costMicros: inferenceCostMicros?.toString() ?? null,
        complete: inferenceComplete,
      },
      netAfter2027TradingFeesMicros: netAfter2027TradingFees?.toString() ?? null,
      netAfterAll2027CostsMicros: netAfterAll2027Costs?.toString() ?? null,
    }
  })

const subtractNullableMicros = (candidate: string | null, baseline: string | null): string | null =>
  candidate === null || baseline === null ? null : (BigInt(candidate) - BigInt(baseline)).toString()

interface OpenPositionInterval {
  readonly startAt: string
  readonly endAt: string | null
  readonly entry: AuditEntry
}

/**
 * Reproduces Bayn's flat-to-flat inventory fill ownership from `live-profitability-audit-core.ts:560-655`
 * so standalone exits (`entryId: null, parentId: null` — exit-advice closes, max-hold exits, EOD flattens)
 * bind cleanly to their owning entry while reversals and carry-ins stay fail-closed in `UNATTRIBUTED`.
 */
const computeAuditFillOwnership = (
  session: AuditSession,
): {
  readonly ownerByFill: ReadonlyMap<string, AuditEntry>
  readonly openIntervalsBySymbol: ReadonlyMap<string, readonly OpenPositionInterval[]>
} => {
  const orderById = new Map<string, AuditOrder>(session.orders.map((order) => [order.id, order]))
  const entryById = new Map<string, AuditEntry>(session.entries.map((entry) => [entry.id, entry]))
  const openingQty = new Map<string, bigint>(
    session.openingPositions.map(({ symbol, quantityAtoms }) => [symbol, BigInt(quantityAtoms)]),
  )

  const boundOrder = (fill: AuditFill): AuditOrder | undefined => {
    const order = orderById.get(fill.orderId)
    return order !== undefined && order.symbol === fill.symbol && order.side === fill.side ? order : undefined
  }

  const entryFor = (order: AuditOrder | undefined): AuditEntry | undefined => {
    if (order === undefined || order.entryId === null || order.parentId !== null || order.protective) return undefined
    const entry = entryById.get(order.entryId)
    return entry?.symbol === order.symbol && entry.side === order.side ? entry : undefined
  }

  const sortedFills = [...session.fills].sort(
    (left, right) => compareIntradayInstants(left.at, right.at) || compareCodePoint(left.id, right.id),
  )
  const fillsBySymbol = new Map<string, AuditFill[]>()
  for (const fill of sortedFills) {
    const list = fillsBySymbol.get(fill.symbol) ?? []
    list.push(fill)
    fillsBySymbol.set(fill.symbol, list)
  }

  const ownerByFill = new Map<string, AuditEntry>()
  const claimedEntries = new Set<string>()
  const openIntervalsBySymbol = new Map<string, OpenPositionInterval[]>()

  const deltaOf = (fill: AuditFill): bigint =>
    fill.side === OrderSide.Buy ? BigInt(fill.quantityAtoms) : -BigInt(fill.quantityAtoms)

  for (const [symbol, rows] of fillsBySymbol) {
    let inventory = openingQty.get(symbol) ?? 0n
    let owner: AuditEntry | undefined
    let entered: AuditFill[] = []
    let exited: AuditFill[] = []

    const finish = (open: boolean) => {
      const firstFill = entered[0]
      const lastExit = exited.at(-1)
      if (owner === undefined || firstFill === undefined) return
      for (const fill of [...entered, ...exited]) ownerByFill.set(fill.id, owner)
      claimedEntries.add(owner.id)
      const intervals = openIntervalsBySymbol.get(symbol) ?? []
      intervals.push({
        startAt: firstFill.at,
        endAt: open ? null : (lastExit?.at ?? null),
        entry: owner,
      })
      openIntervalsBySymbol.set(symbol, intervals)
    }

    for (const fill of rows) {
      const change = deltaOf(fill)
      const next = inventory + change
      const order = boundOrder(fill)
      const entry = entryFor(order)
      if (inventory === 0n) {
        owner = entry !== undefined && !claimedEntries.has(entry.id) ? entry : undefined
        entered = [fill]
        exited = []
      } else if (inventory > 0n === change > 0n) {
        if (entry !== owner) owner = undefined
        entered.push(fill)
      } else {
        const parent = order?.parentId == null ? undefined : orderById.get(order.parentId)
        if (
          (next !== 0n && inventory > 0n !== next > 0n) ||
          entry !== undefined ||
          order === undefined ||
          (order.entryId !== null && order.entryId !== owner?.id) ||
          (order.parentId !== null && (parent?.entryId !== owner?.id || parent?.symbol !== symbol))
        ) {
          owner = undefined
        }
        exited.push(fill)
      }
      inventory = next
      if (inventory === 0n) finish(false)
    }
    if (inventory !== 0n) finish(true)
  }

  return { ownerByFill, openIntervalsBySymbol }
}

const recoverInferenceCallAttribution = (
  session: AuditSession,
  openIntervalsBySymbol: ReadonlyMap<string, readonly OpenPositionInterval[]>,
  calls: readonly StudyInferenceCall[],
): readonly StudyInferenceCall[] => {
  const evals = session.jevEvaluations ?? []
  const evalByRequestHash = new Map<string, (typeof evals)[number]>()
  const tagsByCycleSymbol = new Map<string, Set<XenonEntryTag>>()
  const barCloseByCycleSymbol = new Map<string, Set<string>>()

  for (const row of evals) {
    if (row.requestHash !== undefined && !evalByRequestHash.has(row.requestHash)) {
      evalByRequestHash.set(row.requestHash, row)
    }
    const csKey = `${row.cycleId}|${row.symbol}`
    const tagSet = tagsByCycleSymbol.get(csKey) ?? new Set<XenonEntryTag>()
    tagSet.add(row.xenonTag)
    tagsByCycleSymbol.set(csKey, tagSet)
    if (row.barCloseAt !== undefined) {
      const bcSet = barCloseByCycleSymbol.get(csKey) ?? new Set<string>()
      bcSet.add(row.barCloseAt)
      barCloseByCycleSymbol.set(csKey, bcSet)
    }
  }

  const originatingMinuteFor = (
    symbol: string,
    xenonTag: XenonEntryTag,
    barCloseAt: string | undefined,
  ): number | undefined => {
    const matches = session.entries.filter(
      (entry) =>
        entry.symbol === symbol &&
        entry.xenonTag === xenonTag &&
        entry.originatingMinute !== undefined &&
        (barCloseAt === undefined || entry.barCloseAt === undefined || entry.barCloseAt === barCloseAt),
    )
    const minutes = new Set(matches.map((entry) => entry.originatingMinute!))
    return minutes.size === 1 ? [...minutes][0] : undefined
  }

  return calls.map((call) => {
    if (call.xenonTag !== undefined) return call

    // 1. Exact requestHash binding to verified JevEvaluation
    const hashKey = call.requestHash ?? call.requestId
    const byHash = evalByRequestHash.get(hashKey)
    if (byHash !== undefined) {
      const minute = originatingMinuteFor(byHash.symbol, byHash.xenonTag, byHash.barCloseAt)
      const clockAt = byHash.barCloseAt ?? byHash.decidedAt
      return {
        ...call,
        xenonTag: byHash.xenonTag,
        entryClockAt: clockAt,
        ...(minute === undefined ? {} : { originatingMinute: minute }),
      }
    }

    // 2. Unambiguous (cycleId, symbol) binding for ENTRY calls
    if (
      (call.purpose === undefined || call.purpose === 'ENTRY') &&
      call.cycleId !== undefined &&
      call.symbol !== undefined
    ) {
      const csKey = `${call.cycleId}|${call.symbol}`
      const tagSet = tagsByCycleSymbol.get(csKey)
      if (tagSet !== undefined && tagSet.size === 1) {
        const xenonTag = [...tagSet][0]!
        const bcSet = barCloseByCycleSymbol.get(csKey)
        const barCloseAt = bcSet !== undefined && bcSet.size === 1 ? [...bcSet][0] : undefined
        const minute = originatingMinuteFor(call.symbol, xenonTag, barCloseAt)
        return {
          ...call,
          xenonTag,
          ...(barCloseAt === undefined ? {} : { entryClockAt: barCloseAt }),
          ...(minute === undefined ? {} : { originatingMinute: minute }),
        }
      }
    }

    // 3. Open flat-to-flat position owner binding for MANAGE calls (preserving owner's entry clock!)
    if (call.purpose === 'MANAGE' && call.symbol !== undefined) {
      const intervals = openIntervalsBySymbol.get(call.symbol) ?? []
      const active = intervals.filter(
        (interval) =>
          compareIntradayInstants(interval.startAt, call.at) <= 0 &&
          (interval.endAt === null || compareIntradayInstants(call.at, interval.endAt) <= 0),
      )
      if (active.length === 1) {
        const interval = active[0]
        const owner = interval?.entry
        const ownerTag = owner?.xenonTag
        if (interval !== undefined && owner !== undefined && ownerTag !== undefined) {
          const ownerEntryClockAt = owner.barCloseAt ?? owner.decidedAt ?? interval.startAt
          return {
            ...call,
            xenonTag: ownerTag,
            entryClockAt: ownerEntryClockAt,
            ...(owner.originatingMinute === undefined ? {} : { originatingMinute: owner.originatingMinute }),
          }
        }
      }
    }

    // Unproven attribution stays untagged -> UNATTRIBUTED (never fabricated from wall clock)
    return call
  })
}

/**
 * Normalizes Bayn's live-profitability evidence (`bayn.live-profitability-evidence.v3`) into study input.
 * Uses flat-to-flat inventory fill ownership so standalone exits bind to their owning entry.
 * When `inferenceBySession` is omitted, marks sessions `inferenceCoverage: 'UNAVAILABLE'` (never fabricating `$0`).
 */
export const studyInputFromAuditInput = (
  audit: LiveProfitabilityAuditInput,
  inferenceBySession?: ReadonlyMap<string, readonly StudyInferenceCall[]>,
  unquotedRequestsBySession?: ReadonlyMap<string, number>,
): SleeveStudyInput => ({
  schemaVersion: STUDY_INPUT_SCHEMA_VERSION,
  sessions: [...audit.sessions]
    .sort((left, right) => compareCodePoint(left.date, right.date))
    .map((session) => {
      const { ownerByFill, openIntervalsBySymbol } = computeAuditFillOwnership(session)
      const fillsByEntryId = new Map<string, StudyFill[]>()
      const unattributedFills: StudyFill[] = []

      for (const fill of session.fills) {
        const studyFill: StudyFill = {
          id: fill.id,
          orderId: fill.orderId,
          symbol: fill.symbol,
          side: fill.side,
          at: fill.at,
          quantityAtoms: fill.quantityAtoms,
          priceAtoms: fill.priceAtoms,
          realizedMicros: fill.realizedMicros,
        }
        const owner = ownerByFill.get(fill.id)
        if (owner !== undefined) {
          const list = fillsByEntryId.get(owner.id) ?? []
          list.push(studyFill)
          fillsByEntryId.set(owner.id, list)
        } else {
          unattributedFills.push(studyFill)
        }
      }

      const entries: StudyEntry[] = session.entries.map((entry) => {
        const entryFills = (fillsByEntryId.get(entry.id) ?? []).sort(
          (left, right) => compareIntradayInstants(left.at, right.at) || compareCodePoint(left.id, right.id),
        )
        const earliestFillAt = entryFills[0]?.at
        const entryAt = entry.barCloseAt ?? entry.decidedAt ?? earliestFillAt ?? session.dayStartAt
        return {
          id: entry.id,
          symbol: entry.symbol,
          side: entry.side,
          ...(entry.xenonTag === undefined ? {} : { xenonTag: entry.xenonTag }),
          ...(entry.originatingMinute === undefined ? {} : { originatingMinute: entry.originatingMinute }),
          entryAt,
          filled: entryFills.length > 0,
          fills: entryFills,
        }
      })

      const hasInferenceMap = inferenceBySession !== undefined
      const unquotedCount = unquotedRequestsBySession?.get(session.date) ?? 0
      const rawCalls = inferenceBySession?.get(session.date) ?? []
      const attributedCalls = hasInferenceMap
        ? recoverInferenceCallAttribution(session, openIntervalsBySymbol, rawCalls)
        : []

      return {
        date: session.date,
        ...(session.calendar === null ? {} : { sessionOpenAt: session.calendar.openAt }),
        inferenceCoverage:
          hasInferenceMap && unquotedCount === 0 ? ('COMPLETE_EXPORT' as const) : ('UNAVAILABLE' as const),
        ...(unquotedCount === 0 ? {} : { unquotedInferenceRequests: unquotedCount }),
        missingFillEvents: session.missingFillEvents,
        entries,
        ...(unattributedFills.length === 0 ? {} : { unattributedFills }),
        inferenceCalls: [...attributedCalls],
      }
    }),
})

export const buildSleeveAttributionReport = (
  rawInput: unknown,
  options?: { readonly feeDate?: string },
): Result.Result<SleeveStudyReport, SleeveStudyError> =>
  Result.gen(function* () {
    const feeDate = options?.feeDate ?? STUDY_2027_FEE_DATE
    const scheduleResult = equityFeeScheduleAt(intradayExecutionModel, feeDate)
    if (Result.isFailure(scheduleResult)) {
      return yield* Result.fail(
        new SleeveStudyError({
          message: `Unsupported equity fee date: ${feeDate}`,
          detail: scheduleResult.failure._tag,
        }),
      )
    }
    const feeSchedule = scheduleResult.success
    const jevRate = yield* resolveJev2027Rate()

    const parsedStudy = decodeStudyInput(rawInput)
    let studyInput: SleeveStudyInput
    if (Result.isSuccess(parsedStudy)) {
      studyInput = parsedStudy.success
    } else {
      const parsedAudit = decodeAuditInput(rawInput)
      if (Result.isFailure(parsedAudit)) {
        return yield* Result.fail(
          new SleeveStudyError({
            message: `Input must match ${STUDY_INPUT_SCHEMA_VERSION} or bayn.live-profitability-evidence.v3`,
          }),
        )
      }
      studyInput = studyInputFromAuditInput(parsedAudit.success)
    }

    const seenDates = new Set<string>()
    const sortedSessions = [...studyInput.sessions].sort((left, right) => compareCodePoint(left.date, right.date))
    for (const session of sortedSessions) {
      if (seenDates.has(session.date)) {
        return yield* Result.fail(new SleeveStudyError({ message: `Duplicate session date: ${session.date}` }))
      }
      seenDates.add(session.date)
    }

    const totalUnquotedInferenceRequests = sortedSessions.reduce(
      (sum, session) => sum + (session.unquotedInferenceRequests ?? 0),
      0,
    )
    const inferenceEvidenceUnavailable =
      totalUnquotedInferenceRequests > 0 ||
      sortedSessions.some((session) => session.inferenceCoverage === 'UNAVAILABLE')
    const totalMissingFillEvents = sortedSessions.reduce((sum, session) => sum + (session.missingFillEvents ?? 0), 0)
    const allEntries: TaggedEntry[] = []
    const allFills: TaggedFill[] = []
    const allCalls: TaggedInferenceCall[] = []

    for (const session of sortedSessions) {
      for (const entry of session.entries) {
        const { sleeve, family } = classifyEntrySleeve({
          xenonTag: entry.xenonTag,
          at: entry.entryAt,
          ...(session.sessionOpenAt === undefined ? {} : { sessionOpenAt: session.sessionOpenAt }),
          ...(entry.originatingMinute === undefined ? {} : { originatingMinute: entry.originatingMinute }),
        })
        allEntries.push({ sessionDate: session.date, entry, sleeve, family })
        for (const fill of entry.fills) {
          allFills.push({ sessionDate: session.date, fill, sleeve, family })
        }
      }
      for (const fill of session.unattributedFills ?? []) {
        allFills.push({ sessionDate: session.date, fill, sleeve: 'UNATTRIBUTED', family: 'UNATTRIBUTED' })
      }
      for (const call of session.inferenceCalls) {
        const { sleeve, family } = classifyInferenceCallSleeve({
          xenonTag: call.xenonTag,
          at: call.at,
          ...(call.entryClockAt === undefined ? {} : { entryClockAt: call.entryClockAt }),
          ...(session.sessionOpenAt === undefined ? {} : { sessionOpenAt: session.sessionOpenAt }),
          ...(call.originatingMinute === undefined ? {} : { originatingMinute: call.originatingMinute }),
        })
        allCalls.push({ sessionDate: session.date, call, sleeve, family })
      }
    }

    const unattributedInferenceCalls = allCalls.filter((item) => item.family === 'UNATTRIBUTED').length
    const hasUnattributedInference = unattributedInferenceCalls > 0

    // Portfolio-wide totals still know exact total inference cost when all calls have tokens (even if family is unattributed).
    const totals = yield* evaluateCostedBucket({
      feeDate,
      jevRate,
      entries: allEntries,
      fills: allFills,
      calls: allCalls,
      missingFillEvents: totalMissingFillEvents,
      unquotedInferenceRequests: totalUnquotedInferenceRequests,
      inferenceEvidenceUnavailable,
      inferenceAttributionIncomplete: false,
    })

    const sleeves: SleeveAttributionRow[] = []
    let sumSleeveTradingFees = 0n
    for (const sleeve of STUDY_SLEEVE_ORDER) {
      const sEntries = allEntries.filter((item) => item.sleeve === sleeve)
      const sFills = allFills.filter((item) => item.sleeve === sleeve)
      const sCalls = allCalls.filter((item) => item.sleeve === sleeve)
      const economics = yield* evaluateCostedBucket({
        feeDate,
        jevRate,
        entries: sEntries,
        fills: sFills,
        calls: sCalls,
        missingFillEvents: totalMissingFillEvents,
        unquotedInferenceRequests: totalUnquotedInferenceRequests,
        inferenceEvidenceUnavailable,
        inferenceAttributionIncomplete: sleeve !== 'UNATTRIBUTED' && hasUnattributedInference,
      })
      sumSleeveTradingFees += BigInt(economics.fees2027.totalTradingFeesMicros)
      const tags = [
        ...new Set(sEntries.flatMap((item) => (item.entry.xenonTag === undefined ? [] : [item.entry.xenonTag]))),
      ].sort(compareCodePoint)
      sleeves.push({
        sleeve,
        label: SLEEVE_METADATA[sleeve].label,
        windowEt: SLEEVE_METADATA[sleeve].windowEt,
        tags,
        ...economics,
      })
    }

    const openingSubfamilies: OpeningSubfamilyRow[] = []
    for (const family of OPENING_SUBFAMILY_ORDER) {
      const fEntries = allEntries.filter((item) => item.sleeve === 'OPENING_PRE_1005' && item.family === family)
      const fFills = allFills.filter((item) => item.sleeve === 'OPENING_PRE_1005' && item.family === family)
      const fCalls = allCalls.filter((item) => item.sleeve === 'OPENING_PRE_1005' && item.family === family)
      const economics = yield* evaluateCostedBucket({
        feeDate,
        jevRate,
        entries: fEntries,
        fills: fFills,
        calls: fCalls,
        missingFillEvents: totalMissingFillEvents,
        unquotedInferenceRequests: totalUnquotedInferenceRequests,
        inferenceEvidenceUnavailable,
        inferenceAttributionIncomplete: hasUnattributedInference,
      })
      const tags = [
        ...new Set(fEntries.flatMap((item) => (item.entry.xenonTag === undefined ? [] : [item.entry.xenonTag]))),
      ].sort(compareCodePoint)
      openingSubfamilies.push({ family, tags, ...economics })
    }

    const counterfactualSpecs: readonly {
      readonly scenario: CounterfactualScenarioId
      readonly description: string
      readonly retiresAnySleeve: boolean
      readonly retireEntry: (item: TaggedEntry) => boolean
      readonly retireFill: (item: TaggedFill) => boolean
      readonly retireCall: (item: TaggedInferenceCall) => boolean
    }[] = [
      {
        scenario: 'BASELINE',
        description: 'Observed book across all sleeves under exact 2027 trading and Jev inference tariffs.',
        retiresAnySleeve: false,
        retireEntry: () => false,
        retireFill: () => false,
        retireCall: () => false,
      },
      {
        scenario: 'RETIRE_P2_MID_MORNING',
        description:
          'Retire Mid-morning P2 (10:05-12:30 ET) while retaining Opening < 10:05 and Afternoon P2 (>= 12:30).',
        retiresAnySleeve: true,
        retireEntry: (item) => item.sleeve === 'MID_MORNING_P2',
        retireFill: (item) => item.sleeve === 'MID_MORNING_P2',
        retireCall: (item) => item.sleeve === 'MID_MORNING_P2',
      },
      {
        scenario: 'RETIRE_ALL_P2_MID',
        description: 'Retire all P2_MID rolling sleeves (both Mid-morning 10:05-12:30 and Afternoon >= 12:30 ET).',
        retiresAnySleeve: true,
        retireEntry: (item) =>
          item.family === 'P2_MID' || item.sleeve === 'MID_MORNING_P2' || item.sleeve === 'AFTERNOON_P2',
        retireFill: (item) =>
          item.family === 'P2_MID' || item.sleeve === 'MID_MORNING_P2' || item.sleeve === 'AFTERNOON_P2',
        retireCall: (item) =>
          item.family === 'P2_MID' || item.sleeve === 'MID_MORNING_P2' || item.sleeve === 'AFTERNOON_P2',
      },
      {
        scenario: 'RETIRE_F3_W1B',
        description: 'Retire F3_W1B morning ETF overlay while retaining F1, F3_W1A, and P2_MID.',
        retiresAnySleeve: true,
        retireEntry: (item) => item.family === 'F3_W1B',
        retireFill: (item) => item.family === 'F3_W1B',
        retireCall: (item) => item.family === 'F3_W1B',
      },
      {
        scenario: 'RETIRE_P2_MID_AND_F3_W1B',
        description: 'Retire both all P2_MID and F3_W1B (retaining Opening F1 + F3_W1A core).',
        retiresAnySleeve: true,
        retireEntry: (item) =>
          item.family === 'F3_W1B' ||
          item.family === 'P2_MID' ||
          item.sleeve === 'MID_MORNING_P2' ||
          item.sleeve === 'AFTERNOON_P2',
        retireFill: (item) =>
          item.family === 'F3_W1B' ||
          item.family === 'P2_MID' ||
          item.sleeve === 'MID_MORNING_P2' ||
          item.sleeve === 'AFTERNOON_P2',
        retireCall: (item) =>
          item.family === 'F3_W1B' ||
          item.family === 'P2_MID' ||
          item.sleeve === 'MID_MORNING_P2' ||
          item.sleeve === 'AFTERNOON_P2',
      },
      {
        scenario: 'RETIRE_P2_MID_MORNING_AND_F3_W1B',
        description:
          'Retire Mid-morning P2 (10:05-12:30 ET) and F3_W1B while retaining F1, F3_W1A, and Afternoon P2 (>= 12:30 ET).',
        retiresAnySleeve: true,
        retireEntry: (item) => item.sleeve === 'MID_MORNING_P2' || item.family === 'F3_W1B',
        retireFill: (item) => item.sleeve === 'MID_MORNING_P2' || item.family === 'F3_W1B',
        retireCall: (item) => item.sleeve === 'MID_MORNING_P2' || item.family === 'F3_W1B',
      },
    ]

    const counterfactuals: CounterfactualScenarioRow[] = []
    for (const spec of counterfactualSpecs) {
      const keptEntries = allEntries.filter((item) => !spec.retireEntry(item))
      const keptFills = allFills.filter((item) => !spec.retireFill(item))
      const keptCalls = allCalls.filter((item) => !spec.retireCall(item))
      const economics = yield* evaluateCostedBucket({
        feeDate,
        jevRate,
        entries: keptEntries,
        fills: keptFills,
        calls: keptCalls,
        missingFillEvents: totalMissingFillEvents,
        unquotedInferenceRequests: totalUnquotedInferenceRequests,
        inferenceEvidenceUnavailable,
        inferenceAttributionIncomplete: spec.retiresAnySleeve && hasUnattributedInference,
      })
      counterfactuals.push({
        scenario: spec.scenario,
        description: spec.description,
        excludedEntries: allEntries.length - keptEntries.length,
        excludedFills: allFills.length - keptFills.length,
        excludedInferenceCalls: allCalls.length - keptCalls.length,
        ...economics,
        deltaVsBaseline: {
          grossRealizedMicros: subtractNullableMicros(economics.grossRealizedMicros, totals.grossRealizedMicros),
          totalTradingFeesMicros: (
            BigInt(economics.fees2027.totalTradingFeesMicros) - BigInt(totals.fees2027.totalTradingFeesMicros)
          ).toString(),
          jevInferenceCostMicros: subtractNullableMicros(
            economics.inference2027.costMicros,
            totals.inference2027.costMicros,
          ),
          netAfter2027TradingFeesMicros: subtractNullableMicros(
            economics.netAfter2027TradingFeesMicros,
            totals.netAfter2027TradingFeesMicros,
          ),
          netAfterAll2027CostsMicros: subtractNullableMicros(
            economics.netAfterAll2027CostsMicros,
            totals.netAfterAll2027CostsMicros,
          ),
        },
      })
    }

    const sessionDates = sortedSessions.map((session) => session.date)
    const material = {
      schemaVersion: STUDY_SCHEMA_VERSION,
      feeBasis: {
        effectiveDate: feeDate,
        scheduleVersion: feeSchedule.scheduleVersion,
        commissionBps: feeSchedule.commissionBps,
        secSellBps: feeSchedule.secSellBps,
        tafSellPerShareMicros: feeSchedule.tafSellPerShareMicros,
        tafMaximumPerOrderMicros: feeSchedule.tafMaximumPerOrderMicros,
        catPerShareMicros: feeSchedule.catPerShareMicros,
        roundingIncrementMicros: feeSchedule.roundingIncrementMicros,
        jevModel: jevRate.model,
        jevInputMicrosPerMillionTokens: jevRate.inputMicrosPerMillionTokens,
        jevOutputMicrosPerMillionTokens: jevRate.outputMicrosPerMillionTokens,
        jevTariffSource: jevRate.source,
      },
      dateRange: {
        from: sessionDates[0] ?? null,
        to: sessionDates.at(-1) ?? null,
        sessionCount: sessionDates.length,
        sessions: sessionDates,
      },
      inferenceCoverage: inferenceEvidenceUnavailable ? ('UNAVAILABLE' as const) : ('COMPLETE_EXPORT' as const),
      unquotedInferenceRequests: totalUnquotedInferenceRequests,
      unattributedInferenceCalls,
      missingFillEvents: totalMissingFillEvents,
      totals,
      sleeveFeeRoundingDeltaMicros: (sumSleeveTradingFees - BigInt(totals.fees2027.totalTradingFeesMicros)).toString(),
      sleeves,
      openingSubfamilies,
      counterfactuals,
      methodologyNotes: [
        'Trading fees recomputed deterministically via Bayn calculateSessionFees at 2027-01-04 (FINRA TAF $0.000195/sh sell capped at $9.79/order, SEC 0.206 bps sell, CAT $0.000003/sh, $0.01 ceiling per fee type per session).',
        'Standalone exits (entryId=null, parentId=null) bind to their owning entry via flat-to-flat inventory episodes matching live-profitability-audit-core.ts.',
        'Jev inference costs recomputed deterministically via Bayn priceInferenceUsage using the 2027 TypeSafe jev-1.16.0 tariff ($0.042/M input tokens, $0/M output tokens, ceiling to micro-USD).',
        'When inference evidence is absent (such as bayn.live-profitability-evidence.v3 without supplemental inference quotes) or when any call lacks proven family attribution, affected sleeve/counterfactual inference savings and all-cost nets are withheld (null) rather than fabricated as $0.',
        'When any session reports missingFillEvents > 0, gross realized P&L and net totals are withheld (completeGross=false, incompleteGrossReason=MISSING_FILL_EVENTS) matching fillEconomics in live-profitability-audit-core.ts.',
        'Counterfactual retirements drop the retired sleeve entries, fills, and attributed inference calls without re-simulating freed buying-power reallocation to surviving sleeves.',
      ],
    } as const

    const hashResult = canonicalHashV1Result(material)
    if (Result.isFailure(hashResult)) {
      return yield* Result.fail(new SleeveStudyError({ message: 'Failed hashing sleeve attribution study report' }))
    }
    return { ...material, reportHash: hashResult.success }
  })

const fmtMoney = (micros: string | null): string => (micros === null ? 'UNAVAILABLE' : dollars(micros))

export const renderSleeveStudyJson = (report: SleeveStudyReport): string => `${JSON.stringify(report, null, 2)}\n`

export const renderSleeveStudyMarkdown = (report: SleeveStudyReport): string => {
  const lines: string[] = [
    '# Bayn #17886 2027-Cost Sleeve Attribution Study',
    '',
    `- **Date range**: ${report.dateRange.from ?? 'none'} to ${report.dateRange.to ?? 'none'} (${report.dateRange.sessionCount} sessions)`,
    `- **Missing fill events**: ${report.missingFillEvents}${report.missingFillEvents > 0 ? ' (gross & net totals withheld fail-closed)' : ''}`,
    `- **Inference coverage**: \`${report.inferenceCoverage}\` (unquoted requests: ${report.unquotedInferenceRequests}, unattributed calls: ${report.unattributedInferenceCalls})`,
    `- **2027 equity fee basis (${report.feeBasis.effectiveDate})**: FINRA TAF \`$${(Number(report.feeBasis.tafSellPerShareMicros) / 1_000_000).toFixed(6)}/sh\` sell (cap \`${dollars(report.feeBasis.tafMaximumPerOrderMicros)}/order\`), SEC \`${report.feeBasis.secSellBps} bps\` sell, CAT \`$${(Number(report.feeBasis.catPerShareMicros) / 1_000_000).toFixed(6)}/sh\``,
    `- **2027 Jev inference basis**: \`${report.feeBasis.jevModel}\` at \`$${(Number(report.feeBasis.jevInputMicrosPerMillionTokens) / 1_000_000).toFixed(3)}/M\` input tokens`,
    `- **Report hash**: \`${report.reportHash}\``,
    '',
    '## Sleeve Attribution (2027 Cost Basis)',
    '',
    '| Sleeve | Window (ET) | Entries (Filled) | Fills | Gross P&L | 2027 Trading Fees (TAF / SEC / CAT) | 2027 Jev Cost | Net After All 2027 Costs |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.sleeves.map(
      (row) =>
        `| ${row.label} | ${row.windowEt} | ${row.entries} (${row.filledEntries}) | ${row.fills} | ${fmtMoney(row.grossRealizedMicros)} | ${dollars(row.fees2027.totalTradingFeesMicros)} (${dollars(row.fees2027.tafMicros)} / ${dollars(row.fees2027.secMicros)} / ${dollars(row.fees2027.catMicros)}) | ${fmtMoney(row.inference2027.costMicros)} | ${fmtMoney(row.netAfterAll2027CostsMicros)} |`,
    ),
    `| **Total (Pooled Session Rounding)** | all | **${report.totals.entries} (${report.totals.filledEntries})** | **${report.totals.fills}** | **${fmtMoney(report.totals.grossRealizedMicros)}** | **${dollars(report.totals.fees2027.totalTradingFeesMicros)}** | **${fmtMoney(report.totals.inference2027.costMicros)}** | **${fmtMoney(report.totals.netAfterAll2027CostsMicros)}** |`,
    '',
    `- Per-sleeve vs pooled $0.01 ceiling fee rounding delta: ${dollars(report.sleeveFeeRoundingDeltaMicros)}`,
    '',
    '## Opening < 10:05 ET Sub-Family Breakdown',
    '',
    '| Family | Entries (Filled) | Fills | Gross P&L | 2027 Trading Fees | 2027 Jev Cost | Net After All 2027 Costs |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.openingSubfamilies.map(
      (row) =>
        `| ${row.family} | ${row.entries} (${row.filledEntries}) | ${row.fills} | ${fmtMoney(row.grossRealizedMicros)} | ${dollars(row.fees2027.totalTradingFeesMicros)} | ${fmtMoney(row.inference2027.costMicros)} | ${fmtMoney(row.netAfterAll2027CostsMicros)} |`,
    ),
    '',
    '## Counterfactual Retirement Scenarios',
    '',
    '| Scenario | Excluded Entries / Calls | Gross P&L | 2027 Trading Fees | 2027 Jev Cost | Net After All 2027 Costs | Delta Net vs Baseline |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.counterfactuals.map(
      (row) =>
        `| ${row.scenario} | ${row.excludedEntries} / ${row.excludedInferenceCalls} | ${fmtMoney(row.grossRealizedMicros)} | ${dollars(row.fees2027.totalTradingFeesMicros)} | ${fmtMoney(row.inference2027.costMicros)} | ${fmtMoney(row.netAfterAll2027CostsMicros)} | ${fmtMoney(row.deltaVsBaseline.netAfterAll2027CostsMicros)} |`,
    ),
    '',
    '## Methodology Notes',
    '',
    ...report.methodologyNotes.map((note) => `- ${note}`),
    '',
  ]
  return lines.join('\n')
}

/** Finds the enclosing git repository root by walking upward from `startDir`. */
export const findGitRepoRoot = (startDir: string): string | null => {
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

const resolvePathThroughSymlinks = (targetPath: string, depth = 0): Result.Result<string, SleeveStudyError> => {
  if (depth > 32) {
    return Result.fail(
      new SleeveStudyError({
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
export const assertOutputPathOutsideRepo = (
  outPath: string,
  repoRootHint: string = import.meta.dir,
): Result.Result<string, SleeveStudyError> =>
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
          new SleeveStudyError({
            message:
              'Refusing to write report output inside the git checkout; pass an --out path outside the repository or omit --out for stdout.',
            detail: resolvedOut,
          }),
        )
      }
    }
    return resolvedOut
  })

const usage = [
  'Usage: bun services/bayn/tools/reports/p2-mid-f3-w1b-study.ts',
  '  (--input <study-or-audit.json> | --postgres (--session YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD) --broker-environment <sandbox|live>)',
  '  [--format json|markdown] [--fee-date YYYY-MM-DD] [--out <path-outside-repo>]',
].join('\n')

type CliSource =
  | { readonly kind: 'json'; readonly path: string }
  | { readonly kind: 'postgres'; readonly dates: readonly string[]; readonly environment: BrokerEnvironment }

type CliOptions =
  | { readonly kind: 'help' }
  | {
      readonly kind: 'run'
      readonly source: CliSource
      readonly format: 'json' | 'markdown'
      readonly feeDate: string
      readonly outPath: string | undefined
    }

const dayMs = 86_400_000

const expandDateRange = (from: string, to: string): Result.Result<readonly string[], SleeveStudyError> => {
  const fromMs = Date.parse(`${from}T00:00:00.000Z`)
  const toMs = Date.parse(`${to}T00:00:00.000Z`)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
    return Result.fail(new SleeveStudyError({ message: 'Date range must be ascending YYYY-MM-DD dates.' }))
  }
  const count = Math.floor((toMs - fromMs) / dayMs) + 1
  if (count < 1 || count > 93) {
    return Result.fail(new SleeveStudyError({ message: 'Select between 1 and 93 calendar dates.' }))
  }
  return Result.succeed(
    Array.from({ length: count }, (_, index) => utcInstantFromEpochMillis(fromMs + index * dayMs).slice(0, 10)),
  )
}

export const parseStudyArguments = (args: readonly string[]): Result.Result<CliOptions, SleeveStudyError> =>
  Result.gen(function* () {
    if (args.length === 1 && args[0] === '--help') return { kind: 'help' } as const
    const parsed = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            input: { type: 'string' },
            postgres: { type: 'boolean' },
            session: { type: 'string' },
            from: { type: 'string' },
            to: { type: 'string' },
            'broker-environment': { type: 'string' },
            format: { type: 'string', default: 'json' },
            'fee-date': { type: 'string', default: STUDY_2027_FEE_DATE },
            out: { type: 'string' },
          },
          tokens: true,
        }),
      catch: () => new SleeveStudyError({ message: usage }),
    })
    const flagNames = parsed.tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
    if (new Set(flagNames).size !== flagNames.length) {
      return yield* Result.fail(new SleeveStudyError({ message: `Duplicate CLI flag. ${usage}` }))
    }
    const { values } = parsed
    const format = values.format
    if (format !== 'json' && format !== 'markdown') {
      return yield* Result.fail(new SleeveStudyError({ message: `Invalid --format. ${usage}` }))
    }
    const feeDate = Schema.decodeUnknownResult(IsoDateSchema)(values['fee-date'])
    if (Result.isFailure(feeDate)) {
      return yield* Result.fail(new SleeveStudyError({ message: `Invalid --fee-date. ${usage}` }))
    }
    const outPath = values.out
    if (outPath !== undefined && outPath.trim() === '') {
      return yield* Result.fail(new SleeveStudyError({ message: `Invalid --out path. ${usage}` }))
    }

    const usePostgres = values.postgres === true
    const inputPath = values.input
    if (usePostgres === (inputPath !== undefined)) {
      return yield* Result.fail(
        new SleeveStudyError({ message: `Specify exactly one of --input or --postgres. ${usage}` }),
      )
    }

    if (!usePostgres) {
      if (
        values.session !== undefined ||
        values.from !== undefined ||
        values.to !== undefined ||
        values['broker-environment'] !== undefined
      ) {
        return yield* Result.fail(
          new SleeveStudyError({ message: `--session/--from/--to/--broker-environment require --postgres. ${usage}` }),
        )
      }
      if (inputPath === undefined || inputPath.trim() === '') {
        return yield* Result.fail(new SleeveStudyError({ message: `Missing --input path. ${usage}` }))
      }
      return {
        kind: 'run',
        source: { kind: 'json', path: inputPath },
        format,
        feeDate: feeDate.success,
        outPath,
      } as const
    }

    if (values.session !== undefined && (values.from !== undefined || values.to !== undefined)) {
      return yield* Result.fail(new SleeveStudyError({ message: `Use either --session or --from/--to. ${usage}` }))
    }
    const bounds = Schema.decodeUnknownResult(Schema.Tuple([IsoDateSchema, IsoDateSchema]))([
      values.session ?? values.from,
      values.session ?? values.to,
    ])
    if (Result.isFailure(bounds)) {
      return yield* Result.fail(new SleeveStudyError({ message: `Invalid Postgres date bounds. ${usage}` }))
    }
    const env = Schema.decodeUnknownResult(BrokerEnvironmentSchema)(values['broker-environment'])
    if (Result.isFailure(env)) {
      return yield* Result.fail(new SleeveStudyError({ message: `Missing or invalid --broker-environment. ${usage}` }))
    }
    const dates = yield* expandDateRange(bounds.success[0], bounds.success[1])
    return {
      kind: 'run',
      source: { kind: 'postgres', dates, environment: env.success },
      format,
      feeDate: feeDate.success,
      outPath,
    } as const
  })

export interface RawInferenceQuoteRow {
  readonly quoteHash: string
  readonly sessionDate: string
  readonly requestId: string
  readonly providerStage: string
  readonly cycleId: string | null
  readonly symbol: string | null
  readonly requestHash: string | null
  readonly model: string | null
  readonly purpose: 'ENTRY' | 'MANAGE' | 'OTHER' | null
  readonly usageStatus: string | null
  readonly inputTokens: string | null
  readonly outputTokens: string | null
  readonly hasTerminalProof: boolean
  readonly hasResolution: boolean
  readonly verified: boolean
  readonly createdAt: string
  readonly observedAt: string
}

const usageStatusTerminalRank = (usageStatus: string | null): number => {
  if (
    usageStatus === 'RECEIVED_USAGE' ||
    usageStatus === 'REJECTED_RESPONSE_USAGE' ||
    usageStatus === 'NOT_DISPATCHED'
  ) {
    return 2
  }
  if (usageStatus === 'UNKNOWN_USAGE') return 1
  return 0
}

const compareQuoteTerminalPrecedence = (left: RawInferenceQuoteRow, right: RawInferenceQuoteRow): number => {
  const rankDiff = usageStatusTerminalRank(right.usageStatus) - usageStatusTerminalRank(left.usageStatus)
  if (rankDiff !== 0) return rankDiff
  const termDiff = Number(right.hasTerminalProof) - Number(left.hasTerminalProof)
  if (termDiff !== 0) return termDiff
  const resDiff = Number(right.hasResolution) - Number(left.hasResolution)
  if (resDiff !== 0) return resDiff
  const verDiff = Number(right.verified) - Number(left.verified)
  if (verDiff !== 0) return verDiff
  const timeDiff = compareIntradayInstants(right.createdAt, left.createdAt)
  if (timeDiff !== 0) return timeDiff
  return compareCodePoint(right.quoteHash, left.quoteHash)
}

/**
 * Deduplicates append-only `inference_expense_quotes` rows to the terminal quote per `(requestId, providerStage)`
 * BEFORE filtering out terminal `NOT_DISPATCHED` rows, so superseded interim `UNKNOWN_USAGE` rows never poison
 * `unpricedCalls` or double-count token usage.
 */
export const deduplicateInferenceQuoteRows = (
  rows: readonly RawInferenceQuoteRow[],
): readonly RawInferenceQuoteRow[] => {
  const bestByStage = new Map<string, RawInferenceQuoteRow>()
  for (const row of rows) {
    const key = `${row.requestId}|${row.providerStage}`
    const existing = bestByStage.get(key)
    if (existing === undefined || compareQuoteTerminalPrecedence(row, existing) < 0) {
      bestByStage.set(key, row)
    }
  }
  return [...bestByStage.values()]
    .filter((row) => row.usageStatus !== 'NOT_DISPATCHED')
    .sort(
      (left, right) =>
        compareCodePoint(left.sessionDate, right.sessionDate) ||
        compareIntradayInstants(left.observedAt, right.observedAt) ||
        compareCodePoint(left.requestId, right.requestId) ||
        compareCodePoint(left.providerStage, right.providerStage),
    )
}

const InferenceQuoteQueryRowSchema = Schema.Struct({
  quoteHash: StrictNonEmptyStringSchema,
  sessionDate: IsoDateSchema,
  requestId: StrictNonEmptyStringSchema,
  providerStage: StrictNonEmptyStringSchema,
  cycleId: Schema.NullOr(StrictNonEmptyStringSchema),
  symbol: Schema.NullOr(SymbolSchema),
  requestHash: Schema.NullOr(StrictNonEmptyStringSchema),
  model: Schema.NullOr(StrictNonEmptyStringSchema),
  purpose: Schema.NullOr(Schema.Literals(['ENTRY', 'MANAGE', 'OTHER'])),
  usageStatus: Schema.NullOr(StrictNonEmptyStringSchema),
  inputTokens: Schema.NullOr(UnsignedMicrosSchema),
  outputTokens: Schema.NullOr(UnsignedMicrosSchema),
  hasTerminalProof: Schema.Boolean,
  hasResolution: Schema.Boolean,
  verified: Schema.Boolean,
  createdAt: UtcSourceTimestampSchema,
  observedAt: UtcSourceTimestampSchema,
})

const loadStudyPostgresTls = Effect.gen(function* () {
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
    catch: () => new SleeveStudyError({ message: 'Invalid PostgreSQL TLS CA certificate.' }),
  })
  return { ca, rejectUnauthorized: true, ...(Option.isSome(servername) ? { servername: servername.value } : {}) }
}).pipe(
  Effect.mapError((cause) =>
    cause._tag === 'SleeveStudyError'
      ? cause
      : new SleeveStudyError({ message: 'Invalid PostgreSQL TLS configuration.' }),
  ),
)

const studyPostgresLayer = PgClient.layerFrom(
  Effect.gen(function* () {
    const ssl = yield* loadStudyPostgresTls
    const url = yield* Config.Redacted('BAYN_POSTGRES_URL')
    return yield* PgClient.make({
      url,
      ssl,
      maxConnections: 1,
      applicationName: 'bayn-p2-mid-f3-w1b-study',
      connectTimeout: '5 seconds',
    })
  }),
)

/**
 * Reads deduplicated terminal Jev inference quotes per `(request_id, provider_stage)` from
 * `inference_expense_quotes` joined with `jev_evaluation_requests` so interim `UNKNOWN_USAGE`
 * rows superseded by terminal `RECEIVED_USAGE` / `NOT_DISPATCHED` quotes are excluded cleanly.
 */
export const readSessionJevInferenceCalls = (
  sql: PgClient.PgClient,
  accountId: string,
  dates: readonly string[],
): Effect.Effect<ReadonlyMap<string, readonly StudyInferenceCall[]>, SleeveStudyError> =>
  Effect.gen(function* () {
    if (dates.length === 0) return new Map<string, readonly StudyInferenceCall[]>()
    const rawRows = yield* sql`
      WITH latest_quotes AS (
        SELECT DISTINCT ON (quote.request_id, COALESCE(quote.provider_stage, quote.payload #>> '{line,stage}', 'JEV'))
          quote.quote_hash AS "quoteHash",
          quote.session_date::text AS "sessionDate",
          quote.request_id AS "requestId",
          COALESCE(quote.provider_stage, quote.payload #>> '{line,stage}', 'JEV') AS "providerStage",
          request.cycle_id AS "cycleId",
          request.symbol AS symbol,
          COALESCE(
            request.payload->>'requestHash',
            request.payload #>> '{request,requestHash}',
            quote.request_id
          ) AS "requestHash",
          quote.payload #>> '{line,model}' AS model,
          quote.payload #>> '{line,purpose}' AS purpose,
          quote.payload #>> '{line,usageStatus}' AS "usageStatus",
          quote.payload #>> '{line,inputTokens}' AS "inputTokens",
          quote.payload #>> '{line,outputTokens}' AS "outputTokens",
          (
            quote.receipt_hash IS NOT NULL
            OR (quote.payload #>> '{line,stageTerminalHash}') IS NOT NULL
            OR (quote.payload #>> '{line,notDispatchedByTerminalHash}') IS NOT NULL
            OR (quote.payload #>> '{line,stageSkipHash}') IS NOT NULL
          ) AS "hasTerminalProof",
          ((quote.payload #>> '{line,resolutionHash}') IS NOT NULL) AS "hasResolution",
          (quote.verified_at IS NOT NULL) AS verified,
          to_char(quote.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
          to_char(
            COALESCE((request.payload->>'observedAt')::timestamptz, quote.created_at) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
          ) AS "observedAt"
        FROM inference_expense_quotes AS quote
        LEFT JOIN jev_evaluation_requests AS request ON request.request_id = quote.request_id
        WHERE quote.account_id = ${accountId}
          AND quote.session_date = ANY(${[...dates]}::date[])
        ORDER BY
          quote.request_id,
          COALESCE(quote.provider_stage, quote.payload #>> '{line,stage}', 'JEV'),
          CASE
            WHEN quote.payload #>> '{line,usageStatus}' IN ('RECEIVED_USAGE', 'REJECTED_RESPONSE_USAGE', 'NOT_DISPATCHED') THEN 2
            WHEN quote.payload #>> '{line,usageStatus}' = 'UNKNOWN_USAGE' THEN 1
            ELSE 0
          END DESC,
          (
            quote.receipt_hash IS NOT NULL
            OR (quote.payload #>> '{line,stageTerminalHash}') IS NOT NULL
            OR (quote.payload #>> '{line,notDispatchedByTerminalHash}') IS NOT NULL
            OR (quote.payload #>> '{line,stageSkipHash}') IS NOT NULL
          ) DESC,
          ((quote.payload #>> '{line,resolutionHash}') IS NOT NULL) DESC,
          (quote.verified_at IS NOT NULL) DESC,
          quote.created_at DESC,
          quote.quote_hash COLLATE "C" DESC
      )
      SELECT *
      FROM latest_quotes
      WHERE COALESCE("usageStatus", '') <> 'NOT_DISPATCHED'
      ORDER BY "sessionDate" ASC, "observedAt" ASC, "requestId" ASC, "providerStage" ASC
    `.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(InferenceQuoteQueryRowSchema), strictParseOptions)),
      Effect.mapError(
        (cause) =>
          new SleeveStudyError({
            message: 'Failed reading deduplicated inference_expense_quotes for sleeve study',
            detail: cause._tag,
          }),
      ),
    )

    const deduped = deduplicateInferenceQuoteRows(rawRows)
    const bySession = new Map<string, StudyInferenceCall[]>()
    for (const row of deduped) {
      if (row.model === null || !row.model.startsWith('jev-')) continue
      const list = bySession.get(row.sessionDate) ?? []
      list.push({
        requestId: row.requestId,
        at: row.observedAt,
        ...(row.symbol === null ? {} : { symbol: row.symbol }),
        ...(row.cycleId === null ? {} : { cycleId: row.cycleId }),
        ...(row.requestHash === null ? {} : { requestHash: row.requestHash }),
        model: row.model,
        ...(row.purpose === null ? {} : { purpose: row.purpose }),
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
      })
      bySession.set(row.sessionDate, list)
    }
    return bySession
  })

const UnquotedInferenceCountRowSchema = Schema.Struct({
  sessionDate: IsoDateSchema,
  unquotedRequestCount: NonNegativeIntSchema,
})

/**
 * Counts dispatched Jev requests still awaiting quote projection for the selected account/sessions
 * via `inference_expense_source_pending` + `inference_expense_source_needs_quotes(...)` (matching
 * `src/inference-expense-postgres.ts`) as well as any `jev_evaluation_requests` with zero quote rows.
 */
export const readSessionUnquotedInferenceCounts = (
  sql: PgClient.PgClient,
  accountId: string,
  dates: readonly string[],
): Effect.Effect<ReadonlyMap<string, number>, SleeveStudyError> =>
  Effect.gen(function* () {
    if (dates.length === 0) return new Map<string, number>()
    const rows = yield* sql`
      WITH unquoted AS (
        SELECT
          pending.execution_session_date::text AS session_date,
          pending.request_id
        FROM inference_expense_source_pending AS pending
        WHERE pending.account_id = ${accountId}
          AND pending.execution_session_date = ANY(${[...dates]}::date[])
          AND inference_expense_source_needs_quotes(pending.request_id)
        UNION
        SELECT
          cycle.execution_session_date::text AS session_date,
          request.request_id
        FROM jev_evaluation_requests AS request
        JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
        WHERE cycle.account_id = ${accountId}
          AND cycle.execution_session_date = ANY(${[...dates]}::date[])
          AND NOT EXISTS (
            SELECT 1
            FROM inference_expense_quotes AS quote
            WHERE quote.request_id = request.request_id
          )
      )
      SELECT session_date AS "sessionDate", count(*)::int AS "unquotedRequestCount"
      FROM unquoted
      GROUP BY session_date
      ORDER BY session_date ASC
    `.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(UnquotedInferenceCountRowSchema), strictParseOptions)),
      Effect.mapError(
        (cause) =>
          new SleeveStudyError({
            message: 'Failed checking unquoted inference sources for sleeve study',
            detail: cause._tag,
          }),
      ),
    )
    return new Map(rows.map((row) => [row.sessionDate, row.unquotedRequestCount]))
  })

const loadStudyFromPostgres = (
  dates: readonly string[],
  environment: BrokerEnvironment,
): Effect.Effect<SleeveStudyInput, SleeveStudyError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const accountId = yield* Config.schema(StrictNonEmptyStringSchema, 'BAYN_AUDIT_ACCOUNT_ID').pipe(
      Effect.mapError(() => new SleeveStudyError({ message: 'Missing or invalid BAYN_AUDIT_ACCOUNT_ID.' })),
    )
    const sql = yield* PgClient.PgClient
    const rawAudit = yield* readProfitability(sql, accountId, dates, environment).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(AuditInput, strictParseOptions)),
      Effect.mapError(
        (cause) =>
          new SleeveStudyError({
            message: 'Read-only Postgres profitability load failed; check BAYN_POSTGRES_URL and BAYN_AUDIT_ACCOUNT_ID.',
            detail: cause._tag,
          }),
      ),
    )
    const inferenceBySession = yield* readSessionJevInferenceCalls(sql, accountId, dates)
    const unquotedBySession = yield* readSessionUnquotedInferenceCounts(sql, accountId, dates)
    return studyInputFromAuditInput(rawAudit, inferenceBySession, unquotedBySession)
  }).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off -- the CLI owns its short-lived read-only pool
    Effect.provide(studyPostgresLayer),
    Effect.mapError((cause) =>
      cause._tag === 'SleeveStudyError'
        ? cause
        : new SleeveStudyError({ message: 'Failed connecting to Postgres for sleeve study.', detail: cause._tag }),
    ),
  )

export const runSleeveStudy = (args: readonly string[]): Effect.Effect<void, SleeveStudyError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const options = yield* Effect.fromResult(parseStudyArguments(args))
    if (options.kind === 'help') {
      return yield* Console.log(usage)
    }
    const validatedOut =
      options.outPath === undefined ? undefined : yield* Effect.fromResult(assertOutputPathOutsideRepo(options.outPath))

    const fs = yield* FileSystem.FileSystem
    const source = options.source
    const rawInput: unknown =
      source.kind === 'json'
        ? yield* fs.readFileString(source.path).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))),
            Effect.mapError(
              (cause) =>
                new SleeveStudyError({
                  message: `Cannot read or parse study input JSON: ${source.path}`,
                  detail: cause._tag,
                }),
            ),
          )
        : yield* loadStudyFromPostgres(source.dates, source.environment)

    const report = yield* Effect.fromResult(buildSleeveAttributionReport(rawInput, { feeDate: options.feeDate }))
    const rendered = options.format === 'json' ? renderSleeveStudyJson(report) : renderSleeveStudyMarkdown(report)

    if (validatedOut === undefined) {
      return yield* Console.log(rendered.trimEnd())
    }
    yield* fs.writeFileString(validatedOut, rendered, { mode: 0o600 }).pipe(
      Effect.mapError(
        (cause) =>
          new SleeveStudyError({
            message: `Cannot write study output file: ${validatedOut}`,
            detail: cause._tag,
          }),
      ),
    )
  })

if (import.meta.main) {
  NodeRuntime.runMain(
    runSleeveStudy(process.argv.slice(2)).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entry point owns platform services
      Effect.provide(NodeServices.layer),
    ),
  )
}
