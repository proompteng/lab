import { Metric, Result, Schema } from 'effect'

import { compareCodePoint } from '../compare'
import { canonicalHashV1Result } from '../hash'
import {
  NonNegativeIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
} from '../schemas'
import { parseUtcMillis } from '../time'
import { decodeJevResponse, JevContractError, JevFailure, JevResponseSchema, type JevRequest } from './contract'
import type { JevExitAdviceEvaluationReceipt } from './exit-advice'

export const JevExitConsultationOutcomeSchema = Schema.Literals([
  'VALID_HOLD',
  'VALID_EXIT',
  'FAILED_HTTP',
  'INVALID_ANSWER',
  'EXPIRED',
  'PENDING',
  'SKIPPED',
])
export type JevExitConsultationOutcome = typeof JevExitConsultationOutcomeSchema.Type

export const JevConsultationUsageStatusSchema = Schema.Literals([
  'RECEIVED_USAGE',
  'REJECTED_RESPONSE_USAGE',
  'NOT_DISPATCHED',
  'UNKNOWN_USAGE',
])
export type JevConsultationUsageStatus = typeof JevConsultationUsageStatusSchema.Type

export const JevConsultationPurposeSchema = Schema.Literals(['ENTRY', 'MANAGE', 'OTHER'])
export type JevConsultationPurpose = typeof JevConsultationPurposeSchema.Type

export const JevConsultationOutcomeRecordSchema = Schema.Struct({
  requestId: Sha256Schema,
  symbol: SymbolSchema,
  checkpointMinuteEndAt: Schema.NullOr(UtcInstantSchema),
  outcome: JevExitConsultationOutcomeSchema,
  safeAction: Schema.NullOr(Schema.Literals(['HOLD', 'EXIT'])),
  subreason: Schema.NullOr(Schema.Literals(['FAILED_THESIS', 'PROTECT_WINNER'])),
  actionTaken: Schema.Boolean,
  httpStatus: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))),
  failure: Schema.NullOr(Schema.Enum(JevFailure)),
  usageStatus: JevConsultationUsageStatusSchema,
  inputTokens: Schema.NullOr(UnsignedMicrosSchema),
  outputTokens: Schema.NullOr(UnsignedMicrosSchema),
})
export type JevConsultationOutcomeRecord = typeof JevConsultationOutcomeRecordSchema.Type

export const JevConsultationSummarySchema = Schema.Struct({
  total: NonNegativeIntegerSchema,
  validHold: NonNegativeIntegerSchema,
  validExit: NonNegativeIntegerSchema,
  failedHttp: NonNegativeIntegerSchema,
  invalidAnswer: NonNegativeIntegerSchema,
  expired: NonNegativeIntegerSchema,
  pending: NonNegativeIntegerSchema,
  skipped: NonNegativeIntegerSchema,
  actionTaken: NonNegativeIntegerSchema,
  metered: NonNegativeIntegerSchema,
  notDispatched: NonNegativeIntegerSchema,
  unknownUsage: NonNegativeIntegerSchema,
  inputTokens: UnsignedMicrosSchema,
  outputTokens: UnsignedMicrosSchema,
  httpStatuses: Schema.Record(StrictNonEmptyStringSchema, NonNegativeIntegerSchema),
})
export type JevConsultationSummary = typeof JevConsultationSummarySchema.Type

export const JevHttpStatusPurposeBucketSchema = Schema.Struct({
  total: NonNegativeIntegerSchema,
  received: NonNegativeIntegerSchema,
  failed: NonNegativeIntegerSchema,
  notDispatched: NonNegativeIntegerSchema,
  metered: NonNegativeIntegerSchema,
  unknownUsage: NonNegativeIntegerSchema,
  inputTokens: UnsignedMicrosSchema,
  outputTokens: UnsignedMicrosSchema,
  byStatus: Schema.Record(StrictNonEmptyStringSchema, NonNegativeIntegerSchema),
})
export type JevHttpStatusPurposeBucket = typeof JevHttpStatusPurposeBucketSchema.Type

export const JevHttpStatusByPurposeSummarySchema = Schema.Struct({
  ENTRY: JevHttpStatusPurposeBucketSchema,
  MANAGE: JevHttpStatusPurposeBucketSchema,
  OTHER: JevHttpStatusPurposeBucketSchema,
})
export type JevHttpStatusByPurposeSummary = typeof JevHttpStatusByPurposeSummarySchema.Type

export const JevConsultationUnavailableSchema = Schema.Struct({
  status: Schema.Literal('UNAVAILABLE'),
  reason: Schema.Literal('INSUFFICIENT_PRIVILEGES'),
})
export type JevConsultationUnavailable = typeof JevConsultationUnavailableSchema.Type

export const JevConsultationReportSchema = Schema.Union([
  JevConsultationSummarySchema,
  JevConsultationUnavailableSchema,
])
export type JevConsultationReport = typeof JevConsultationReportSchema.Type

export const JevHttpStatusByPurposeReportSchema = Schema.Union([
  JevHttpStatusByPurposeSummarySchema,
  JevConsultationUnavailableSchema,
])
export type JevHttpStatusByPurposeReport = typeof JevHttpStatusByPurposeReportSchema.Type

export const isJevConsultationUnavailable = (
  value: JevConsultationReport | JevHttpStatusByPurposeReport,
): value is JevConsultationUnavailable => 'status' in value && value.status === 'UNAVAILABLE'

const MeteredUsageSchema = Schema.Struct({
  model: StrictNonEmptyStringSchema,
  usage: JevResponseSchema.fields.usage,
})
const decodeMeteredUsage = Schema.decodeUnknownResult(MeteredUsageSchema)

const verifyRejectedUsage = (
  expectedModel: string,
  responseHash: string | null,
  rejectedResponse: unknown,
): { readonly inputTokens: string; readonly outputTokens: string } | null => {
  if (responseHash === null) return null
  const computed = canonicalHashV1Result(rejectedResponse)
  if (Result.isFailure(computed) || computed.success !== responseHash) return null
  const parsed = decodeMeteredUsage(rejectedResponse)
  if (Result.isFailure(parsed) || parsed.success.model !== expectedModel) return null
  return {
    inputTokens: String(parsed.success.usage.input_tokens),
    outputTokens: String(parsed.success.usage.output_tokens),
  }
}

const sortRecord = (counts: ReadonlyMap<string, number>): Record<string, number> =>
  Object.fromEntries([...counts.entries()].toSorted(([left], [right]) => compareCodePoint(left, right)))

const parseCutoffMillis = (value: Date | string): number | undefined => {
  if (value instanceof Date) {
    const millis = value.getTime()
    return Number.isFinite(millis) ? millis : undefined
  }
  return parseUtcMillis(value)
}

/** Derive truthful MANAGE consultation outcome strictly from joined request, receipt, and evaluation. */
export const deriveJevExitConsultationOutcome = (input: {
  readonly request: {
    readonly requestId: string
    readonly symbol: string
    readonly expiresAt: string
    readonly request: JevRequest
  }
  readonly checkpointMinuteEndAt?: string | null
  readonly receipt: JevExitAdviceEvaluationReceipt | null
  readonly evaluation: {
    readonly requestId: string
    readonly action: 'HOLD' | 'EXIT'
    readonly subreason: 'FAILED_THESIS' | 'PROTECT_WINNER' | null
  } | null
  readonly actionTaken?: boolean
  readonly asOf?: Date | string
}): Result.Result<JevConsultationOutcomeRecord, JevContractError> => {
  const { request, receipt, evaluation } = input
  if (receipt !== null && receipt.requestId !== request.requestId) {
    return Result.fail(new JevContractError({ message: 'Exit consultation receipt requestId does not match request' }))
  }
  if (evaluation !== null && evaluation.requestId !== request.requestId) {
    return Result.fail(
      new JevContractError({ message: 'Exit consultation evaluation requestId does not match request' }),
    )
  }

  const expiresAtMs = parseUtcMillis(request.expiresAt)
  if (expiresAtMs === undefined) {
    return Result.fail(new JevContractError({ message: 'Exit consultation request expiresAt is invalid' }))
  }
  let asOfMs: number | undefined
  if (input.asOf !== undefined) {
    asOfMs = parseCutoffMillis(input.asOf)
    if (asOfMs === undefined) {
      return Result.fail(new JevContractError({ message: 'Exit consultation asOf cutoff is invalid' }))
    }
  }
  let receiptCompletedAtMs: number | undefined
  if (receipt !== null) {
    receiptCompletedAtMs = parseUtcMillis(receipt.completedAt)
    if (receiptCompletedAtMs === undefined) {
      return Result.fail(new JevContractError({ message: 'Exit consultation receipt completedAt is invalid' }))
    }
  }

  const afterCutoff = receipt !== null && asOfMs !== undefined && receiptCompletedAtMs! >= asOfMs
  const effectiveReceipt = afterCutoff ? null : receipt
  const effectiveEvaluation = afterCutoff ? null : evaluation

  const checkpointMinuteEndAt = input.checkpointMinuteEndAt ?? null
  const safeAction = effectiveEvaluation?.action ?? null
  const subreason = effectiveEvaluation?.subreason ?? null

  if (effectiveReceipt === null) {
    const outcome: JevExitConsultationOutcome = asOfMs !== undefined && asOfMs < expiresAtMs ? 'PENDING' : 'EXPIRED'
    return Result.succeed({
      requestId: request.requestId,
      symbol: request.symbol,
      checkpointMinuteEndAt,
      outcome,
      safeAction,
      subreason,
      actionTaken: false,
      httpStatus: null,
      failure: null,
      usageStatus: 'UNKNOWN_USAGE',
      inputTokens: null,
      outputTokens: null,
    })
  }

  if (effectiveReceipt.outcome.status === 'RECEIVED') {
    const decoded = decodeJevResponse(request.request, effectiveReceipt.outcome.inference.response)
    const usage = effectiveReceipt.outcome.inference.response.usage
    const base = {
      requestId: request.requestId,
      symbol: request.symbol,
      checkpointMinuteEndAt,
      safeAction,
      subreason,
      httpStatus: 200,
      failure: null,
      usageStatus: 'RECEIVED_USAGE' as const,
      inputTokens: String(usage.input_tokens),
      outputTokens: String(usage.output_tokens),
    }
    if (Result.isFailure(decoded) || effectiveEvaluation === null) {
      return Result.succeed({
        ...base,
        outcome: 'INVALID_ANSWER',
        actionTaken: false,
      })
    }
    if (receiptCompletedAtMs! >= expiresAtMs) {
      return Result.succeed({
        ...base,
        outcome: 'EXPIRED',
        actionTaken: false,
      })
    }
    if (effectiveEvaluation.action === 'EXIT') {
      return Result.succeed({
        ...base,
        outcome: 'VALID_EXIT',
        actionTaken: input.actionTaken === true,
      })
    }
    return Result.succeed({
      ...base,
      outcome: 'VALID_HOLD',
      actionTaken: false,
    })
  }

  const { failure, httpStatus, responseHash, rejectedResponse } = effectiveReceipt.outcome
  let usageStatus: JevConsultationUsageStatus = 'UNKNOWN_USAGE'
  let inputTokens: string | null = null
  let outputTokens: string | null = null

  if (failure === JevFailure.NotDispatched) {
    usageStatus = 'NOT_DISPATCHED'
    inputTokens = '0'
    outputTokens = '0'
  } else {
    const metered = verifyRejectedUsage(request.request.model, responseHash, rejectedResponse)
    if (metered !== null) {
      usageStatus = 'REJECTED_RESPONSE_USAGE'
      inputTokens = metered.inputTokens
      outputTokens = metered.outputTokens
    }
  }

  let outcome: JevExitConsultationOutcome
  let derivedHttpStatus: number | null = httpStatus
  if (
    failure === JevFailure.Status ||
    failure === JevFailure.Transport ||
    (httpStatus !== null && failure !== JevFailure.Response && failure !== JevFailure.Timeout)
  ) {
    outcome = 'FAILED_HTTP'
  } else if (failure === JevFailure.Response) {
    outcome = 'INVALID_ANSWER'
    derivedHttpStatus = httpStatus ?? 200
  } else if (
    failure === JevFailure.Timeout ||
    ((failure === JevFailure.NotDispatched || failure === JevFailure.Request) && receiptCompletedAtMs! >= expiresAtMs)
  ) {
    outcome = 'EXPIRED'
  } else {
    outcome = 'SKIPPED'
  }

  return Result.succeed({
    requestId: request.requestId,
    symbol: request.symbol,
    checkpointMinuteEndAt,
    outcome,
    safeAction,
    subreason,
    actionTaken: false,
    httpStatus: derivedHttpStatus,
    failure,
    usageStatus,
    inputTokens,
    outputTokens,
  })
}

export const emptyJevConsultationSummary = (): JevConsultationSummary => ({
  total: 0,
  validHold: 0,
  validExit: 0,
  failedHttp: 0,
  invalidAnswer: 0,
  expired: 0,
  pending: 0,
  skipped: 0,
  actionTaken: 0,
  metered: 0,
  notDispatched: 0,
  unknownUsage: 0,
  inputTokens: '0',
  outputTokens: '0',
  httpStatuses: {},
})

export const summarizeJevConsultations = (records: readonly JevConsultationOutcomeRecord[]): JevConsultationSummary => {
  let validHold = 0
  let validExit = 0
  let failedHttp = 0
  let invalidAnswer = 0
  let expired = 0
  let pending = 0
  let skipped = 0
  let actionTaken = 0
  let metered = 0
  let notDispatched = 0
  let unknownUsage = 0
  let inputTokens = 0n
  let outputTokens = 0n
  const httpStatuses = new Map<string, number>()

  for (const record of records) {
    switch (record.outcome) {
      case 'VALID_HOLD':
        validHold += 1
        break
      case 'VALID_EXIT':
        validExit += 1
        break
      case 'FAILED_HTTP':
        failedHttp += 1
        break
      case 'INVALID_ANSWER':
        invalidAnswer += 1
        break
      case 'EXPIRED':
        expired += 1
        break
      case 'PENDING':
        pending += 1
        break
      case 'SKIPPED':
        skipped += 1
        break
    }
    if (record.actionTaken) actionTaken += 1
    if (record.usageStatus === 'RECEIVED_USAGE' || record.usageStatus === 'REJECTED_RESPONSE_USAGE') {
      metered += 1
      inputTokens += BigInt(record.inputTokens ?? '0')
      outputTokens += BigInt(record.outputTokens ?? '0')
    } else if (record.usageStatus === 'NOT_DISPATCHED') {
      notDispatched += 1
    } else {
      unknownUsage += 1
    }
    if (record.httpStatus !== null) {
      const key = String(record.httpStatus)
      httpStatuses.set(key, (httpStatuses.get(key) ?? 0) + 1)
    }
  }

  return {
    total: records.length,
    validHold,
    validExit,
    failedHttp,
    invalidAnswer,
    expired,
    pending,
    skipped,
    actionTaken,
    metered,
    notDispatched,
    unknownUsage,
    inputTokens: inputTokens.toString(),
    outputTokens: outputTokens.toString(),
    httpStatuses: sortRecord(httpStatuses),
  }
}

export const mergeJevConsultationSummaries = (summaries: readonly JevConsultationSummary[]): JevConsultationSummary => {
  let total = 0
  let validHold = 0
  let validExit = 0
  let failedHttp = 0
  let invalidAnswer = 0
  let expired = 0
  let pending = 0
  let skipped = 0
  let actionTaken = 0
  let metered = 0
  let notDispatched = 0
  let unknownUsage = 0
  let inputTokens = 0n
  let outputTokens = 0n
  const httpStatuses = new Map<string, number>()

  for (const s of summaries) {
    total += s.total
    validHold += s.validHold
    validExit += s.validExit
    failedHttp += s.failedHttp
    invalidAnswer += s.invalidAnswer
    expired += s.expired
    pending += s.pending
    skipped += s.skipped
    actionTaken += s.actionTaken
    metered += s.metered
    notDispatched += s.notDispatched
    unknownUsage += s.unknownUsage
    inputTokens += BigInt(s.inputTokens)
    outputTokens += BigInt(s.outputTokens)
    for (const [status, count] of Object.entries(s.httpStatuses)) {
      httpStatuses.set(status, (httpStatuses.get(status) ?? 0) + count)
    }
  }

  return {
    total,
    validHold,
    validExit,
    failedHttp,
    invalidAnswer,
    expired,
    pending,
    skipped,
    actionTaken,
    metered,
    notDispatched,
    unknownUsage,
    inputTokens: inputTokens.toString(),
    outputTokens: outputTokens.toString(),
    httpStatuses: sortRecord(httpStatuses),
  }
}

export interface JevHttpStatusRow {
  readonly purpose: JevConsultationPurpose
  readonly statusKey: string
  readonly received: boolean
  readonly failed: boolean
  readonly notDispatched: boolean
  readonly usageStatus: JevConsultationUsageStatus
  readonly inputTokens: string | null
  readonly outputTokens: string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readPurpose = (requestPayload: Record<string, unknown>): JevConsultationPurpose => {
  const schemaVersion = requestPayload['schemaVersion']
  if (schemaVersion === 'bayn.jev-evaluation-request.v2' || schemaVersion === 'bayn.jev-evaluation-request.v3') {
    return 'ENTRY'
  }
  const inner = isRecord(requestPayload['request']) ? requestPayload['request'] : undefined
  const state = inner !== undefined && isRecord(inner['state']) ? inner['state'] : undefined
  const task = state !== undefined && isRecord(state['task']) ? state['task'] : undefined
  const purpose = task?.['decisionPurpose']
  if (purpose === 'ENTRY' || purpose === 'MANAGE') return purpose
  return 'OTHER'
}

const readExpectedModel = (requestPayload: Record<string, unknown>): string | null => {
  const inner = isRecord(requestPayload['request']) ? requestPayload['request'] : undefined
  if (typeof inner?.['model'] === 'string') return inner['model']
  const protocol = inner !== undefined && isRecord(inner['protocol']) ? inner['protocol'] : undefined
  return typeof protocol?.['model'] === 'string' ? protocol['model'] : null
}

/** Derive a single HTTP status & metering row for any v1/v2/v3 Jev evaluation request + receipt pair. */
export const deriveJevHttpStatusRow = (input: {
  readonly request: unknown
  readonly receipt: unknown
}): JevHttpStatusRow | null => {
  if (!isRecord(input.request)) return null
  const purpose = readPurpose(input.request)
  const expectedModel = readExpectedModel(input.request)
  const schemaVersion = input.request['schemaVersion']

  if (!isRecord(input.receipt)) {
    return {
      purpose,
      statusKey: 'NONE',
      received: false,
      failed: false,
      notDispatched: false,
      usageStatus: 'UNKNOWN_USAGE',
      inputTokens: null,
      outputTokens: null,
    }
  }

  const outcome = isRecord(input.receipt['outcome']) ? input.receipt['outcome'] : undefined
  const outcomeStatus = outcome?.['status']

  // v1 MANAGE / legacy requests
  if (schemaVersion === 'bayn.jev-evaluation-request.v1') {
    if (outcomeStatus === 'RECEIVED') {
      const inference = isRecord(outcome?.['inference']) ? outcome['inference'] : undefined
      const response = inference !== undefined ? inference['response'] : undefined
      const parsed = decodeMeteredUsage(response)
      const metered =
        Result.isSuccess(parsed) && (expectedModel === null || parsed.success.model === expectedModel)
          ? {
              inputTokens: String(parsed.success.usage.input_tokens),
              outputTokens: String(parsed.success.usage.output_tokens),
            }
          : null
      return {
        purpose,
        statusKey: '200',
        received: true,
        failed: false,
        notDispatched: false,
        usageStatus: metered === null ? 'UNKNOWN_USAGE' : 'RECEIVED_USAGE',
        inputTokens: metered?.inputTokens ?? null,
        outputTokens: metered?.outputTokens ?? null,
      }
    }
    const failure = outcome?.['failure']
    if (failure === JevFailure.NotDispatched) {
      return {
        purpose,
        statusKey: 'NOT_DISPATCHED',
        received: false,
        failed: true,
        notDispatched: true,
        usageStatus: 'NOT_DISPATCHED',
        inputTokens: '0',
        outputTokens: '0',
      }
    }
    const httpStatus = outcome?.['httpStatus']
    const statusKey =
      typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
        ? String(httpStatus)
        : failure === JevFailure.Response
          ? '200'
          : 'NONE'
    const responseHash = typeof outcome?.['responseHash'] === 'string' ? outcome['responseHash'] : null
    const metered =
      expectedModel === null ? null : verifyRejectedUsage(expectedModel, responseHash, outcome?.['rejectedResponse'])
    return {
      purpose,
      statusKey,
      received: false,
      failed: true,
      notDispatched: false,
      usageStatus: metered === null ? 'UNKNOWN_USAGE' : 'REJECTED_RESPONSE_USAGE',
      inputTokens: metered?.inputTokens ?? null,
      outputTokens: metered?.outputTokens ?? null,
    }
  }

  // v2 / v3 ENTRY requests
  if (outcomeStatus === 'COMPLETED') {
    const completion = isRecord(outcome?.['completion']) ? outcome['completion'] : undefined
    const jev = completion !== undefined && isRecord(completion['jev']) ? completion['jev'] : undefined
    const jevStatus = jev?.['status']
    if (jevStatus === 'RECEIVED') {
      const inference = isRecord(jev?.['inference']) ? jev['inference'] : undefined
      const parsed = decodeMeteredUsage(inference?.['response'])
      const metered =
        Result.isSuccess(parsed) && (expectedModel === null || parsed.success.model === expectedModel)
          ? {
              inputTokens: String(parsed.success.usage.input_tokens),
              outputTokens: String(parsed.success.usage.output_tokens),
            }
          : null
      return {
        purpose: 'ENTRY',
        statusKey: '200',
        received: true,
        failed: false,
        notDispatched: false,
        usageStatus: metered === null ? 'UNKNOWN_USAGE' : 'RECEIVED_USAGE',
        inputTokens: metered?.inputTokens ?? null,
        outputTokens: metered?.outputTokens ?? null,
      }
    }
    if (jevStatus === 'FAILED') {
      const jevFailure = jev?.['failure']
      const httpStatus = jev?.['httpStatus']
      const statusKey =
        typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
          ? String(httpStatus)
          : jevFailure === JevFailure.Response
            ? '200'
            : 'NONE'
      const rawUsage = isRecord(jev?.['usage']) ? jev['usage'] : undefined
      const parsedUsage =
        rawUsage !== undefined &&
        typeof rawUsage['input_tokens'] === 'number' &&
        Number.isInteger(rawUsage['input_tokens']) &&
        rawUsage['input_tokens'] >= 0 &&
        typeof rawUsage['output_tokens'] === 'number' &&
        Number.isInteger(rawUsage['output_tokens']) &&
        rawUsage['output_tokens'] >= 0
          ? { inputTokens: String(rawUsage['input_tokens']), outputTokens: String(rawUsage['output_tokens']) }
          : null
      return {
        purpose: 'ENTRY',
        statusKey,
        received: false,
        failed: true,
        notDispatched: false,
        usageStatus: parsedUsage === null ? 'UNKNOWN_USAGE' : 'REJECTED_RESPONSE_USAGE',
        inputTokens: parsedUsage?.inputTokens ?? null,
        outputTokens: parsedUsage?.outputTokens ?? null,
      }
    }
    return {
      purpose: 'ENTRY',
      statusKey: 'NOT_DISPATCHED',
      received: false,
      failed: false,
      notDispatched: true,
      usageStatus: 'NOT_DISPATCHED',
      inputTokens: '0',
      outputTokens: '0',
    }
  }

  const failure = outcome?.['failure']
  const notDispatched = failure === JevFailure.NotDispatched
  return {
    purpose: 'ENTRY',
    statusKey: notDispatched ? 'NOT_DISPATCHED' : 'NONE',
    received: false,
    failed: true,
    notDispatched,
    usageStatus: notDispatched ? 'NOT_DISPATCHED' : 'UNKNOWN_USAGE',
    inputTokens: notDispatched ? '0' : null,
    outputTokens: notDispatched ? '0' : null,
  }
}

export const emptyJevHttpStatusPurposeBucket = (): JevHttpStatusPurposeBucket => ({
  total: 0,
  received: 0,
  failed: 0,
  notDispatched: 0,
  metered: 0,
  unknownUsage: 0,
  inputTokens: '0',
  outputTokens: '0',
  byStatus: {},
})

export const emptyJevHttpStatusByPurposeSummary = (): JevHttpStatusByPurposeSummary => ({
  ENTRY: emptyJevHttpStatusPurposeBucket(),
  MANAGE: emptyJevHttpStatusPurposeBucket(),
  OTHER: emptyJevHttpStatusPurposeBucket(),
})

export const summarizeJevHttpStatusByPurpose = (rows: readonly JevHttpStatusRow[]): JevHttpStatusByPurposeSummary => {
  const buildBucket = (purpose: JevConsultationPurpose): JevHttpStatusPurposeBucket => {
    let total = 0
    let received = 0
    let failed = 0
    let notDispatched = 0
    let metered = 0
    let unknownUsage = 0
    let inputTokens = 0n
    let outputTokens = 0n
    const byStatus = new Map<string, number>()

    for (const row of rows) {
      if (row.purpose !== purpose) continue
      total += 1
      if (row.received) received += 1
      if (row.failed) failed += 1
      if (row.notDispatched) notDispatched += 1
      if (row.usageStatus === 'RECEIVED_USAGE' || row.usageStatus === 'REJECTED_RESPONSE_USAGE') {
        metered += 1
        inputTokens += BigInt(row.inputTokens ?? '0')
        outputTokens += BigInt(row.outputTokens ?? '0')
      } else if (row.usageStatus === 'UNKNOWN_USAGE') {
        unknownUsage += 1
      }
      byStatus.set(row.statusKey, (byStatus.get(row.statusKey) ?? 0) + 1)
    }

    return {
      total,
      received,
      failed,
      notDispatched,
      metered,
      unknownUsage,
      inputTokens: inputTokens.toString(),
      outputTokens: outputTokens.toString(),
      byStatus: sortRecord(byStatus),
    }
  }

  return {
    ENTRY: buildBucket('ENTRY'),
    MANAGE: buildBucket('MANAGE'),
    OTHER: buildBucket('OTHER'),
  }
}

export const mergeJevHttpStatusByPurposeSummaries = (
  summaries: readonly JevHttpStatusByPurposeSummary[],
): JevHttpStatusByPurposeSummary => {
  const mergeBucket = (purpose: JevConsultationPurpose): JevHttpStatusPurposeBucket => {
    let total = 0
    let received = 0
    let failed = 0
    let notDispatched = 0
    let metered = 0
    let unknownUsage = 0
    let inputTokens = 0n
    let outputTokens = 0n
    const byStatus = new Map<string, number>()

    for (const summary of summaries) {
      const bucket = summary[purpose]
      total += bucket.total
      received += bucket.received
      failed += bucket.failed
      notDispatched += bucket.notDispatched
      metered += bucket.metered
      unknownUsage += bucket.unknownUsage
      inputTokens += BigInt(bucket.inputTokens)
      outputTokens += BigInt(bucket.outputTokens)
      for (const [status, count] of Object.entries(bucket.byStatus)) {
        byStatus.set(status, (byStatus.get(status) ?? 0) + count)
      }
    }

    return {
      total,
      received,
      failed,
      notDispatched,
      metered,
      unknownUsage,
      inputTokens: inputTokens.toString(),
      outputTokens: outputTokens.toString(),
      byStatus: sortRecord(byStatus),
    }
  }

  return {
    ENTRY: mergeBucket('ENTRY'),
    MANAGE: mergeBucket('MANAGE'),
    OTHER: mergeBucket('OTHER'),
  }
}

export const jevExitConsultationOutcomesTotal = Metric.counter('bayn_jev_exit_consultation_outcomes_total', {
  description: 'Truthful outcomes of Jev MANAGE exit consultations derived from receipt and evaluation.',
  incremental: true,
})

export const jevExitConsultationActionsTakenTotal = Metric.counter('bayn_jev_exit_consultation_actions_taken_total', {
  description: 'Number of Jev MANAGE exit consultations that produced an actionable EXIT target.',
  incremental: true,
})

export const recordJevExitConsultationOutcomeMetric = (
  outcome: JevExitConsultationOutcome,
  httpStatus: number | null = null,
) =>
  Metric.update(
    jevExitConsultationOutcomesTotal.pipe(
      Metric.withAttributes({
        outcome,
        purpose: 'MANAGE',
        http_status: httpStatus === null ? 'none' : String(httpStatus),
      }),
    ),
    1,
  )

export const recordJevExitConsultationActionTakenMetric = (subreason: 'FAILED_THESIS' | 'PROTECT_WINNER') =>
  Metric.update(
    jevExitConsultationActionsTakenTotal.pipe(
      Metric.withAttributes({
        subreason,
        purpose: 'MANAGE',
      }),
    ),
    1,
  )
