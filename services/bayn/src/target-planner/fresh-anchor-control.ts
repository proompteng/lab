import { DateTime, Option, Result, Schema } from 'effect'

import { intradayInstantNanos } from '../market-data/intraday/time'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcDatabaseInstantSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  type IsoDate,
} from '../schemas'
import { resolveSessionRuleCutoffEpochMs } from './entry-sizing-control'
import { compareCodePoint } from '../compare'

export const replayFreshAnchorControlSchemaVersion = 'bayn.replay-fresh-anchor-control.v1' as const
export const replayFreshAnchorStopWitnessSchemaVersion = 'bayn.replay-fresh-anchor-stop-witness.v1' as const
export const replayFreshAnchorEvaluationSchemaVersion = 'bayn.replay-fresh-anchor-evaluation.v1' as const

/** Frozen definition SHA-256 for the Jev post-stop fresh-anchor research candidate. */
export const frozenFreshAnchorDefinitionSha256 =
  '45e08ae2b321db71cb33af510b19bc4036a43da1ec4d3e4bbe6ba4fa94be9446' as const
export const frozenFreshAnchorTimeZone = 'America/New_York' as const
export const frozenFreshAnchorEffectiveFromLocalTime = '12:00:00.000' as const

const NANOS_PER_MILLISECOND = 1_000_000n

const floorMillisecondNanos = (instant: string): bigint =>
  (intradayInstantNanos(instant) / NANOS_PER_MILLISECOND) * NANOS_PER_MILLISECOND

const localIsoDateInTimeZone = (instant: string, timeZone: string): string | undefined => {
  const millis = Number(intradayInstantNanos(instant) / NANOS_PER_MILLISECOND)
  if (!Number.isSafeInteger(millis)) return undefined
  const zoned = DateTime.makeZoned(millis, { timeZone })
  return Option.isSome(zoned) ? DateTime.formatIsoDate(zoned.value) : undefined
}

const isStrictlyAscendingUnique = (values: readonly string[]): boolean => {
  for (let index = 1; index < values.length; index++) {
    const previous = values[index - 1]
    const current = values[index]
    if (previous === undefined || current === undefined || current <= previous) return false
  }
  return true
}

const ReplayFreshAnchorControlBase = Schema.Struct({
  schemaVersion: Schema.Literal(replayFreshAnchorControlSchemaVersion),
  definitionSha256: Schema.Literal(frozenFreshAnchorDefinitionSha256),
  timeZone: Schema.Literal(frozenFreshAnchorTimeZone),
  effectiveFromLocalTime: Schema.Literal(frozenFreshAnchorEffectiveFromLocalTime),
  sessions: Schema.Array(IsoDateSchema).check(Schema.isMinLength(1)),
})

const replayFreshAnchorControlIssues = (
  control: typeof ReplayFreshAnchorControlBase.Type,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  let previousDate: string | undefined
  for (const [index, sessionDate] of control.sessions.entries()) {
    if (previousDate !== undefined && sessionDate <= previousDate) {
      issues.push({
        path: ['sessions', index],
        issue: 'fresh-anchor sessions must be strictly increasing unique ISO dates',
      })
    }
    previousDate = sessionDate
    if (Option.isNone(resolveSessionRuleCutoffEpochMs(sessionDate, control.effectiveFromLocalTime, control.timeZone))) {
      issues.push({
        path: ['sessions', index],
        issue: 'fresh-anchor session cutoff must resolve unambiguously in America/New_York',
      })
    }
  }
  return issues
}

export const ReplayFreshAnchorControlSchema = ReplayFreshAnchorControlBase.check(
  Schema.makeFilter(replayFreshAnchorControlIssues),
)
export type ReplayFreshAnchorControl = typeof ReplayFreshAnchorControlSchema.Type

export const FreshAnchorSetupSchema = Schema.Literals([
  'BASE_BREAKDOWN',
  'BASE_BREAKOUT',
  'RESISTANCE_REJECTION',
  'SUPPORT_RECOVERY',
])
export type FreshAnchorSetup = typeof FreshAnchorSetupSchema.Type

export const FreshAnchorDefiningBarKeySchema = Schema.Literals([
  'BASE_BREAKDOWN.firstBarId',
  'BASE_BREAKOUT.firstBarId',
  'RESISTANCE_REJECTION.resistanceBarId',
  'SUPPORT_RECOVERY.supportBarId',
])
export type FreshAnchorDefiningBarKey = typeof FreshAnchorDefiningBarKeySchema.Type

const expectedBarKeyForSetup = (setup: FreshAnchorSetup): FreshAnchorDefiningBarKey => {
  switch (setup) {
    case 'BASE_BREAKDOWN':
      return 'BASE_BREAKDOWN.firstBarId'
    case 'BASE_BREAKOUT':
      return 'BASE_BREAKOUT.firstBarId'
    case 'RESISTANCE_REJECTION':
      return 'RESISTANCE_REJECTION.resistanceBarId'
    case 'SUPPORT_RECOVERY':
      return 'SUPPORT_RECOVERY.supportBarId'
  }
}

const FreshAnchorDefiningBarBase = Schema.Struct({
  symbol: SymbolSchema,
  setup: FreshAnchorSetupSchema,
  barKey: FreshAnchorDefiningBarKeySchema,
  barId: StrictNonEmptyStringSchema,
  barStartAt: UtcInstantSchema,
})

export const FreshAnchorDefiningBarSchema = FreshAnchorDefiningBarBase.check(
  Schema.makeFilter((bar) => {
    const issues: Schema.FilterIssue[] = []
    if (bar.barKey !== expectedBarKeyForSetup(bar.setup)) {
      issues.push({ path: ['barKey'], issue: 'defining bar key must match its setup' })
    }
    if (bar.barId !== `bar_${bar.barStartAt}`) {
      issues.push({ path: ['barId'], issue: 'defining bar ID must match bar_<barStartAt>' })
    }
    return issues
  }),
)
export type FreshAnchorDefiningBar = typeof FreshAnchorDefiningBarSchema.Type

export const FreshAnchorStopSourceSchema = Schema.Literals([
  'NATIVE_STOP_LIMIT',
  'PROTECTIVE_STOP_CLOSURE',
  'PROTECTION_RELEASED_AFTER_STOP',
  'MIXED_STOP_AND_RELEASE',
])
export type FreshAnchorStopSource = typeof FreshAnchorStopSourceSchema.Type

const FreshAnchorStopWitnessBase = Schema.Struct({
  schemaVersion: Schema.Literal(replayFreshAnchorStopWitnessSchemaVersion),
  accountId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  sessionDate: IsoDateSchema,
  cycleId: Sha256Schema,
  stopSource: FreshAnchorStopSourceSchema,
  fillEventIds: Schema.Array(Sha256Schema).check(Schema.isMinLength(1)),
  accountingTransactionIds: Schema.Array(Sha256Schema).check(Schema.isMinLength(1)),
  accountingReceiptIds: Schema.Array(Sha256Schema).check(Schema.isMinLength(1)),
  lastStopFillAt: UtcOrderTimestampSchema,
  lastFillObservedAt: UtcDatabaseInstantSchema,
  lastAccountingRecordedAt: UtcDatabaseInstantSchema,
  flatReconciliationId: Sha256Schema,
  flatReconciliationContentHash: Sha256Schema,
  flatPositionSnapshotId: Sha256Schema,
  flatPositionObservedAt: UtcDatabaseInstantSchema,
  flatReconciledAt: UtcDatabaseInstantSchema,
  grossRealizedPnlMicros: SignedMicrosSchema,
  feeMicros: UnsignedMicrosSchema,
  netRealizedPnlMicros: SignedMicrosSchema,
})

const freshAnchorStopWitnessIssues = (
  witness: typeof FreshAnchorStopWitnessBase.Type,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  if (!witness.accountId.startsWith('replay-')) {
    issues.push({ path: ['accountId'], issue: 'fresh-anchor stop witness applies only to synthetic replay accounts' })
  }
  if (
    !isStrictlyAscendingUnique(witness.fillEventIds) ||
    !isStrictlyAscendingUnique(witness.accountingTransactionIds) ||
    !isStrictlyAscendingUnique(witness.accountingReceiptIds) ||
    witness.fillEventIds.length !== witness.accountingTransactionIds.length ||
    witness.fillEventIds.length !== witness.accountingReceiptIds.length
  ) {
    issues.push({
      path: ['fillEventIds'],
      issue: 'stop witness fill, transaction and receipt IDs must be strictly ascending, unique and equal length',
    })
  }
  const gross = BigInt(witness.grossRealizedPnlMicros)
  const fee = BigInt(witness.feeMicros)
  const net = BigInt(witness.netRealizedPnlMicros)
  if (gross - fee !== net || net >= 0n) {
    issues.push({
      path: ['netRealizedPnlMicros'],
      issue: 'stop witness must prove strictly losing exact accounting (gross - fee < 0)',
    })
  }
  const fillMsNanos = floorMillisecondNanos(witness.lastStopFillAt)
  const observedNanos = intradayInstantNanos(witness.lastFillObservedAt)
  const recordedNanos = intradayInstantNanos(witness.lastAccountingRecordedAt)
  const positionObservedNanos = intradayInstantNanos(witness.flatPositionObservedAt)
  const reconciledNanos = intradayInstantNanos(witness.flatReconciledAt)
  if (
    observedNanos < fillMsNanos ||
    positionObservedNanos < fillMsNanos ||
    reconciledNanos < positionObservedNanos ||
    reconciledNanos < observedNanos ||
    reconciledNanos < recordedNanos ||
    reconciledNanos < fillMsNanos
  ) {
    issues.push({
      path: ['flatReconciledAt'],
      issue: 'exact flat reconciliation must follow the stop fill, broker observation and exact accounting receipt',
    })
  }
  if (
    localIsoDateInTimeZone(witness.lastStopFillAt, frozenFreshAnchorTimeZone) !== witness.sessionDate ||
    localIsoDateInTimeZone(witness.flatReconciledAt, frozenFreshAnchorTimeZone) !== witness.sessionDate
  ) {
    issues.push({
      path: ['sessionDate'],
      issue: 'stop witness fill and flat reconciliation must belong to the declared America/New_York session date',
    })
  }
  return issues
}

export const FreshAnchorStopWitnessSchema = FreshAnchorStopWitnessBase.check(
  Schema.makeFilter(freshAnchorStopWitnessIssues),
)
export type FreshAnchorStopWitness = typeof FreshAnchorStopWitnessSchema.Type

export const ReplayFreshAnchorOutcomeSchema = Schema.Literals([
  'BEFORE_NOON_UNCHANGED',
  'NO_STOP_WITNESS',
  'FRESH_ANCHOR_ALLOWED',
  'STALE_ANCHOR_SKIPPED',
])
export type ReplayFreshAnchorOutcome = typeof ReplayFreshAnchorOutcomeSchema.Type

const ReplayFreshAnchorEvaluationBase = Schema.Struct({
  schemaVersion: Schema.Literal(replayFreshAnchorEvaluationSchemaVersion),
  selectionAt: UtcInstantSchema,
  sessionDate: IsoDateSchema,
  cutoffAt: Schema.NullOr(UtcInstantSchema),
  gateActive: Schema.Boolean,
  definingBar: FreshAnchorDefiningBarSchema,
  stopWitness: Schema.NullOr(FreshAnchorStopWitnessSchema),
  outcome: ReplayFreshAnchorOutcomeSchema,
})

const isStopWitnessCausalForSelection = (
  witness: typeof FreshAnchorStopWitnessBase.Type,
  symbol: string,
  sessionDate: IsoDate,
  selectionAt: string,
): boolean => {
  const selectionNanos = intradayInstantNanos(selectionAt)
  return (
    witness.symbol === symbol &&
    witness.sessionDate === sessionDate &&
    intradayInstantNanos(witness.lastStopFillAt) < selectionNanos &&
    intradayInstantNanos(witness.lastFillObservedAt) < selectionNanos &&
    intradayInstantNanos(witness.lastAccountingRecordedAt) < selectionNanos &&
    intradayInstantNanos(witness.flatReconciledAt) < selectionNanos
  )
}

const outcomeForStopWitness = (
  definingBar: FreshAnchorDefiningBar,
  witness: typeof FreshAnchorStopWitnessBase.Type,
): ReplayFreshAnchorOutcome =>
  intradayInstantNanos(definingBar.barStartAt) > intradayInstantNanos(witness.lastStopFillAt)
    ? 'FRESH_ANCHOR_ALLOWED'
    : 'STALE_ANCHOR_SKIPPED'

const replayFreshAnchorEvaluationIssues = (
  evaluation: typeof ReplayFreshAnchorEvaluationBase.Type,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  if (!evaluation.gateActive) {
    if (evaluation.stopWitness !== null || evaluation.outcome !== 'BEFORE_NOON_UNCHANGED') {
      issues.push({
        path: ['outcome'],
        issue: 'inactive pre-cutoff evaluation must report BEFORE_NOON_UNCHANGED with no stop witness',
      })
    }
    if (
      evaluation.cutoffAt !== null &&
      intradayInstantNanos(evaluation.selectionAt) >= intradayInstantNanos(evaluation.cutoffAt)
    ) {
      issues.push({
        path: ['gateActive'],
        issue: 'gateActive must be true at or after the resolved session cutoff',
      })
    }
    return issues
  }
  if (
    evaluation.cutoffAt === null ||
    intradayInstantNanos(evaluation.selectionAt) < intradayInstantNanos(evaluation.cutoffAt)
  ) {
    issues.push({
      path: ['cutoffAt'],
      issue: 'active gate requires selectionAt at or after its resolved session cutoff',
    })
    return issues
  }
  if (evaluation.stopWitness === null) {
    if (evaluation.outcome !== 'NO_STOP_WITNESS') {
      issues.push({ path: ['outcome'], issue: 'absent stop witness must report NO_STOP_WITNESS' })
    }
    return issues
  }
  const witness = evaluation.stopWitness
  if (
    !isStopWitnessCausalForSelection(
      witness,
      evaluation.definingBar.symbol,
      evaluation.sessionDate,
      evaluation.selectionAt,
    )
  ) {
    issues.push({
      path: ['stopWitness'],
      issue: 'stop witness must match symbol and session and be observed strictly before selection',
    })
    return issues
  }
  const expectedOutcome = outcomeForStopWitness(evaluation.definingBar, witness)
  if (evaluation.outcome !== expectedOutcome) {
    issues.push({
      path: ['outcome'],
      issue: `fresh-anchor outcome must be ${expectedOutcome} for defining bar vs stop witness timestamps`,
    })
  }
  return issues
}

export const ReplayFreshAnchorEvaluationSchema = ReplayFreshAnchorEvaluationBase.check(
  Schema.makeFilter(replayFreshAnchorEvaluationIssues),
)
export type ReplayFreshAnchorEvaluation = typeof ReplayFreshAnchorEvaluationSchema.Type

export const resolveFreshAnchorSessionCutoff = (
  control: ReplayFreshAnchorControl,
  sessionDate: IsoDate,
): string | null => {
  if (!control.sessions.includes(sessionDate)) return null
  const cutoffMs = resolveSessionRuleCutoffEpochMs(sessionDate, control.effectiveFromLocalTime, control.timeZone)
  return Option.isSome(cutoffMs) ? new Date(cutoffMs.value).toISOString() : null
}

export const isReplayFreshAnchorGateActive = (
  control: ReplayFreshAnchorControl,
  sessionDate: IsoDate,
  selectionAt: string,
): { readonly active: boolean; readonly cutoffAt: string | null } => {
  const cutoffAt = resolveFreshAnchorSessionCutoff(control, sessionDate)
  if (cutoffAt === null) return { active: false, cutoffAt: null }
  return {
    active: intradayInstantNanos(selectionAt) >= intradayInstantNanos(cutoffAt),
    cutoffAt,
  }
}

export const evaluateReplayFreshAnchor = (input: {
  readonly control: ReplayFreshAnchorControl
  readonly sessionDate: IsoDate
  readonly selectionAt: string
  readonly definingBar: FreshAnchorDefiningBar
  readonly stopWitness: FreshAnchorStopWitness | null
}): Result.Result<ReplayFreshAnchorEvaluation, string> => {
  const { active, cutoffAt } = isReplayFreshAnchorGateActive(input.control, input.sessionDate, input.selectionAt)
  if (!active) {
    return Result.succeed({
      schemaVersion: replayFreshAnchorEvaluationSchemaVersion,
      selectionAt: input.selectionAt,
      sessionDate: input.sessionDate,
      cutoffAt,
      gateActive: false,
      definingBar: input.definingBar,
      stopWitness: null,
      outcome: 'BEFORE_NOON_UNCHANGED',
    })
  }
  if (input.stopWitness === null) {
    return Result.succeed({
      schemaVersion: replayFreshAnchorEvaluationSchemaVersion,
      selectionAt: input.selectionAt,
      sessionDate: input.sessionDate,
      cutoffAt,
      gateActive: true,
      definingBar: input.definingBar,
      stopWitness: null,
      outcome: 'NO_STOP_WITNESS',
    })
  }
  const witness = input.stopWitness
  if (!isStopWitnessCausalForSelection(witness, input.definingBar.symbol, input.sessionDate, input.selectionAt)) {
    return Result.fail('Stop witness violates symbol, session or strict pre-selection causality')
  }
  const outcome = outcomeForStopWitness(input.definingBar, witness)
  return Result.succeed({
    schemaVersion: replayFreshAnchorEvaluationSchemaVersion,
    selectionAt: input.selectionAt,
    sessionDate: input.sessionDate,
    cutoffAt,
    gateActive: true,
    definingBar: input.definingBar,
    stopWitness: witness,
    outcome,
  })
}

export type JevEntryDefiningBarSource =
  | { readonly setup: 'XENON_V2D' }
  | { readonly setup: 'INSTALLED_SETUP' }
  | { readonly setup: 'SUPPORT_RECOVERY'; readonly supportBarId: string }
  | { readonly setup: 'BASE_BREAKOUT'; readonly firstBarId: string }
  | { readonly setup: 'RESISTANCE_REJECTION'; readonly resistanceBarId: string }
  | { readonly setup: 'BASE_BREAKDOWN'; readonly firstBarId: string }

export interface JevEntryDefiningBarInput {
  readonly selectedSymbols: readonly string[]
  readonly exitPolicy: {
    readonly plans: Readonly<
      Record<
        string,
        {
          readonly levels: {
            readonly symbol: string
            readonly source: JevEntryDefiningBarSource
            readonly sourceStartAt: string
            readonly sourceEndAt: string
          }
        }
      >
    >
  }
  readonly evidence: {
    readonly batchPlan: {
      readonly candidates: readonly (
        | {
            readonly status: 'REQUESTED'
            readonly symbol: string
            readonly request: {
              readonly request: {
                readonly chartSource: {
                  readonly symbol: string
                  readonly windowEndAt: string
                  readonly bars: readonly { readonly minuteBeforeWindowEnd: number }[]
                }
              }
            }
          }
        | { readonly status: 'EXCLUDED'; readonly symbol: string }
      )[]
    }
  }
}

export const extractJevEntryDefiningBar = (
  decision: JevEntryDefiningBarInput,
  snapshotBars?: readonly { readonly symbol: string; readonly eventAt: string }[],
): Result.Result<FreshAnchorDefiningBar, string> => {
  if (decision.selectedSymbols.length !== 1) {
    return Result.fail('Fresh-anchor defining bar extraction requires exactly one selected symbol')
  }
  const symbol = decision.selectedSymbols[0]
  if (symbol === undefined) {
    return Result.fail('Fresh-anchor defining bar extraction requires a selected symbol')
  }
  const planEntries = Object.entries(decision.exitPolicy.plans)
  if (planEntries.length !== 1 || planEntries[0]?.[0] !== symbol) {
    return Result.fail(`Exit policy plans do not uniquely bind selected symbol ${symbol}`)
  }
  const plan = decision.exitPolicy.plans[symbol]
  if (plan === undefined || plan.levels.symbol !== symbol) {
    return Result.fail(`Selected symbol ${symbol} lacks its matching exit plan`)
  }
  const source = plan.levels.source
  let barKey: FreshAnchorDefiningBarKey
  let barId: string
  switch (source.setup) {
    case 'XENON_V2D':
      return Result.fail('Xenon entries have no chart anchor')
    case 'INSTALLED_SETUP':
      return Result.fail('Installed setup entries have no chart anchor')
    case 'SUPPORT_RECOVERY':
      barKey = 'SUPPORT_RECOVERY.supportBarId'
      barId = source.supportBarId
      break
    case 'BASE_BREAKOUT':
      barKey = 'BASE_BREAKOUT.firstBarId'
      barId = source.firstBarId
      break
    case 'RESISTANCE_REJECTION':
      barKey = 'RESISTANCE_REJECTION.resistanceBarId'
      barId = source.resistanceBarId
      break
    case 'BASE_BREAKDOWN':
      barKey = 'BASE_BREAKDOWN.firstBarId'
      barId = source.firstBarId
      break
  }
  const requested = decision.evidence.batchPlan.candidates.filter(
    (candidate) => candidate.status === 'REQUESTED' && candidate.symbol === symbol,
  )
  if (requested.length !== 1 || requested[0]?.status !== 'REQUESTED') {
    return Result.fail(`Selected symbol ${symbol} lacks a unique requested chart source in batchPlan`)
  }
  const chartSource = requested[0].request.request.chartSource
  if (chartSource.symbol !== symbol || chartSource.windowEndAt !== plan.levels.sourceEndAt) {
    return Result.fail(`Chart source symbol or windowEndAt disagrees with selected exit plan for ${symbol}`)
  }
  const windowEndMs = Date.parse(chartSource.windowEndAt)
  if (!Number.isSafeInteger(windowEndMs)) {
    return Result.fail(`Chart source windowEndAt is invalid for ${symbol}`)
  }
  const matchedStarts: string[] = []
  for (const bar of chartSource.bars) {
    if (!Number.isSafeInteger(bar.minuteBeforeWindowEnd) || bar.minuteBeforeWindowEnd <= 0) {
      return Result.fail(`Chart source bar offset is invalid for ${symbol}`)
    }
    const barStartAt = new Date(windowEndMs - bar.minuteBeforeWindowEnd * 60_000).toISOString()
    if (`bar_${barStartAt}` === barId) {
      matchedStarts.push(barStartAt)
    }
  }
  if (matchedStarts.length !== 1) {
    return Result.fail(`Defining bar ${barKey}=${barId} did not resolve uniquely in chartSource for ${symbol}`)
  }
  const barStartAt = matchedStarts[0]
  if (barStartAt === undefined) {
    return Result.fail(`Defining bar ${barKey}=${barId} is missing its resolved bar start`)
  }
  if (
    intradayInstantNanos(barStartAt) < intradayInstantNanos(plan.levels.sourceStartAt) ||
    intradayInstantNanos(barStartAt) >= intradayInstantNanos(plan.levels.sourceEndAt)
  ) {
    return Result.fail(`Defining bar start ${barStartAt} falls outside exit plan source window`)
  }
  if (snapshotBars !== undefined) {
    const snapshotMatches = snapshotBars.filter((bar) => bar.symbol === symbol && bar.eventAt === barStartAt)
    if (snapshotMatches.length !== 1) {
      return Result.fail(`Defining bar start ${barStartAt} is missing or duplicated in snapshot.bars for ${symbol}`)
    }
  }
  return Result.succeed({
    symbol,
    setup: source.setup,
    barKey,
    barId,
    barStartAt,
  })
}

export const FreshAnchorWitnessProtectionSchema = Schema.Struct({
  _tag: Schema.Literals([
    'Bracket',
    'EquityShortBracket',
    'Oco',
    'EquityShortOco',
    'StopLimit',
    'EquityShortStopLimit',
  ]),
  stopPriceMicros: UnsignedMicrosSchema,
  stopLimitPriceMicros: Schema.optionalKey(UnsignedMicrosSchema),
  profitLimitPriceMicros: Schema.optionalKey(UnsignedMicrosSchema),
})
export type FreshAnchorWitnessProtection = typeof FreshAnchorWitnessProtectionSchema.Type

export const FreshAnchorWitnessFillFactSchema = Schema.Struct({
  eventId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: Schema.Literals(['BUY', 'SELL']),
  brokerOrderId: StrictNonEmptyStringSchema,
  clientOrderId: StrictNonEmptyStringSchema,
  intentId: Schema.NullOr(Sha256Schema),
  cycleId: Schema.NullOr(Sha256Schema),
  cycleSessionDate: Schema.NullOr(IsoDateSchema),
  intentQuantityAtoms: Schema.NullOr(UnsignedMicrosSchema),
  intentSide: Schema.NullOr(Schema.Literals(['BUY', 'SELL'])),
  intentClientOrderId: Schema.NullOr(StrictNonEmptyStringSchema),
  intentLimitPriceMicros: Schema.NullOr(UnsignedMicrosSchema),
  intentProtection: Schema.NullOr(FreshAnchorWitnessProtectionSchema),
  quantityAtoms: UnsignedMicrosSchema,
  priceAtoms: UnsignedMicrosSchema,
  feeMicros: UnsignedMicrosSchema,
  sourceTimestamp: UtcOrderTimestampSchema,
  occurredAt: UtcDatabaseInstantSchema,
  observedAt: UtcDatabaseInstantSchema,
  accountingTransaction: Schema.NullOr(
    Schema.Struct({
      transactionId: Sha256Schema,
      schemaVersion: Schema.Literals(['bayn.accounting-transaction.v2', 'bayn.equity-short-accounting-transaction.v1']),
      brokerEventId: Sha256Schema,
      intentId: Schema.NullOr(Sha256Schema),
      accountId: StrictNonEmptyStringSchema,
      symbol: SymbolSchema,
      side: Schema.Literals(['BUY', 'SELL']),
      quantityAtoms: UnsignedMicrosSchema,
      priceAtoms: UnsignedMicrosSchema,
      feeMicros: UnsignedMicrosSchema,
      realizedPnlMicros: SignedMicrosSchema,
      quantityDeltaAtoms: SignedMicrosSchema,
      occurredAt: UtcDatabaseInstantSchema,
    }),
  ),
  accountingReceipt: Schema.NullOr(
    Schema.Struct({
      receiptId: Sha256Schema,
      brokerEventId: Sha256Schema,
      intentId: Schema.NullOr(Sha256Schema),
      debitMicros: UnsignedMicrosSchema,
      creditMicros: UnsignedMicrosSchema,
      recordedAt: UtcDatabaseInstantSchema,
    }),
  ),
})
export type FreshAnchorWitnessFillFact = typeof FreshAnchorWitnessFillFactSchema.Type

export const FreshAnchorWitnessOrderFactSchema = Schema.Struct({
  eventId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  brokerOrderId: StrictNonEmptyStringSchema,
  clientOrderId: StrictNonEmptyStringSchema,
  parentBrokerOrderId: Schema.NullOr(StrictNonEmptyStringSchema),
  intentId: Schema.NullOr(Sha256Schema),
  symbol: SymbolSchema,
  side: Schema.Literals(['BUY', 'SELL']),
  orderType: Schema.Literals(['MARKET', 'LIMIT', 'STOP_LIMIT']),
  timeInForce: Schema.Literals(['DAY', 'GTC', 'IOC', 'FOK']),
  quantityAtoms: UnsignedMicrosSchema,
  filledQuantityAtoms: UnsignedMicrosSchema,
  limitPriceMicros: Schema.NullOr(UnsignedMicrosSchema),
  stopPriceMicros: Schema.NullOr(UnsignedMicrosSchema),
  occurredAt: UtcDatabaseInstantSchema,
  observedAt: UtcDatabaseInstantSchema,
})
export type FreshAnchorWitnessOrderFact = typeof FreshAnchorWitnessOrderFactSchema.Type

export const FreshAnchorWitnessClosureFactSchema = Schema.Struct({
  cycleId: Sha256Schema,
  decisionHash: Sha256Schema,
  orderedIntentIds: Schema.Array(Sha256Schema),
  strategySchemaVersion: Schema.NullOr(StrictNonEmptyStringSchema),
  exitReason: Schema.NullOr(StrictNonEmptyStringSchema),
})
export type FreshAnchorWitnessClosureFact = typeof FreshAnchorWitnessClosureFactSchema.Type

export const FreshAnchorWitnessProtectionCancelFactSchema = Schema.Struct({
  cycleId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  intentId: Sha256Schema,
  reanchor: Schema.Boolean,
  requestedAt: UtcDatabaseInstantSchema,
  exitTargetReason: Schema.NullOr(StrictNonEmptyStringSchema),
})
export type FreshAnchorWitnessProtectionCancelFact = typeof FreshAnchorWitnessProtectionCancelFactSchema.Type

export const FreshAnchorWitnessReconciliationFactSchema = Schema.Struct({
  reconciliationId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  expectedHash: Sha256Schema,
  observedHash: Sha256Schema,
  contentHash: Sha256Schema,
  status: Schema.Literals(['EXACT', 'DISCREPANCY']),
  discrepancyCount: NonNegativeIntegerSchema,
  reconciledAt: UtcDatabaseInstantSchema,
  positionSnapshotId: Schema.NullOr(Sha256Schema),
  positionSnapshotObservedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  positionCount: Schema.NullOr(NonNegativeIntegerSchema),
  openPositionRowCount: NonNegativeIntegerSchema,
  symbolQuantityAtoms: SignedMicrosSchema,
})
export type FreshAnchorWitnessReconciliationFact = typeof FreshAnchorWitnessReconciliationFactSchema.Type

export interface FreshAnchorWitnessQueryFacts {
  readonly accountId: string
  readonly symbol: string
  readonly sessionDate: IsoDate
  readonly selectionAt: string
  readonly fills: readonly FreshAnchorWitnessFillFact[]
  readonly orders: readonly FreshAnchorWitnessOrderFact[]
  readonly closures: readonly FreshAnchorWitnessClosureFact[]
  readonly protectionCancels: readonly FreshAnchorWitnessProtectionCancelFact[]
  readonly reconciliations: readonly FreshAnchorWitnessReconciliationFact[]
}

type InitialFillClassification =
  | 'OPENING'
  | 'NON_STOP'
  | 'NATIVE_STOP_LIMIT'
  | 'PROTECTIVE_STOP_CLOSURE'
  | 'PENDING_PROTECTION_RELEASE'

const isShortProtectionTag = (tag: FreshAnchorWitnessProtection['_tag']): boolean =>
  tag === 'EquityShortBracket' || tag === 'EquityShortOco' || tag === 'EquityShortStopLimit'

const isPrimaryNonStopReason = (reason: string | null): boolean =>
  reason === 'PROFIT_TARGET' ||
  reason === 'MAXIMUM_HOLD' ||
  reason === 'OPPOSITE_BAND_EXIT' ||
  reason === 'JEV_EXIT_ADVICE'

const isKnownCancelReason = (reason: string): boolean =>
  reason === 'PROTECTIVE_STOP' || reason === 'PROTECTION_RELEASED' || isPrimaryNonStopReason(reason)

const maxInstantByNanos = (values: readonly string[]): string => {
  let latest = values[0] ?? ''
  let latestNanos = intradayInstantNanos(latest)
  for (let index = 1; index < values.length; index++) {
    const candidate = values[index]
    if (candidate === undefined) continue
    const candidateNanos = intradayInstantNanos(candidate)
    if (candidateNanos > latestNanos) {
      latest = candidate
      latestNanos = candidateNanos
    }
  }
  return latest
}

const matchesParentOrder = (
  orders: readonly FreshAnchorWitnessOrderFact[],
  parentBrokerOrderId: string | null,
  fill: FreshAnchorWitnessFillFact,
  selectionNanos: bigint,
): boolean => {
  if (parentBrokerOrderId === null || fill.intentId === null || fill.intentClientOrderId === null) return false
  if (fill.intentQuantityAtoms === null || fill.intentSide === null) return false
  return orders.some(
    (parent) =>
      parent.brokerOrderId === parentBrokerOrderId &&
      parent.accountId === fill.accountId &&
      parent.intentId === fill.intentId &&
      parent.clientOrderId === fill.intentClientOrderId &&
      parent.symbol === fill.symbol &&
      parent.side === fill.intentSide &&
      parent.quantityAtoms === fill.intentQuantityAtoms &&
      parent.orderType === 'LIMIT' &&
      parent.timeInForce === 'DAY' &&
      parent.parentBrokerOrderId === null &&
      parent.stopPriceMicros === null &&
      intradayInstantNanos(parent.observedAt) < selectionNanos &&
      intradayInstantNanos(parent.occurredAt) < selectionNanos,
  )
}

const classifyNativeProtectionFill = (
  fill: FreshAnchorWitnessFillFact,
  orders: readonly FreshAnchorWitnessOrderFact[],
  selectionNanos: bigint,
): Result.Result<'NATIVE_STOP_LIMIT' | 'NON_STOP', string> => {
  const protection = fill.intentProtection
  if (protection === null || fill.intentId === null || fill.intentQuantityAtoms === null) {
    return Result.fail(`Fill ${fill.eventId} lacks required native protection intent metadata`)
  }
  const intentQty = BigInt(fill.intentQuantityAtoms)
  const fillQty = BigInt(fill.quantityAtoms)
  const matchingOrders = orders.filter(
    (order) =>
      order.brokerOrderId === fill.brokerOrderId &&
      order.accountId === fill.accountId &&
      order.intentId === fill.intentId &&
      order.symbol === fill.symbol &&
      order.side === fill.side &&
      intradayInstantNanos(order.observedAt) < selectionNanos &&
      intradayInstantNanos(order.occurredAt) < selectionNanos,
  )
  const expectedStopLimitPriceMicros =
    protection._tag === 'StopLimit' || protection._tag === 'EquityShortStopLimit'
      ? fill.intentLimitPriceMicros
      : (protection.stopLimitPriceMicros ?? null)
  const isNativeStop = matchingOrders.some((stop) => {
    const orderQty = BigInt(stop.quantityAtoms)
    const filledQty = BigInt(stop.filledQuantityAtoms)
    if (
      stop.orderType !== 'STOP_LIMIT' ||
      stop.timeInForce !== 'DAY' ||
      stop.stopPriceMicros !== protection.stopPriceMicros ||
      expectedStopLimitPriceMicros === null ||
      stop.limitPriceMicros !== expectedStopLimitPriceMicros ||
      orderQty <= 0n ||
      orderQty > intentQty ||
      filledQty < fillQty ||
      filledQty > orderQty
    )
      return false
    if (
      protection._tag === 'Bracket' ||
      protection._tag === 'EquityShortBracket' ||
      protection._tag === 'Oco' ||
      protection._tag === 'EquityShortOco'
    ) {
      return matchesParentOrder(orders, stop.parentBrokerOrderId, fill, selectionNanos)
    }
    return stop.clientOrderId === fill.intentClientOrderId && stop.parentBrokerOrderId === null
  })
  const isNativeProfit =
    protection.profitLimitPriceMicros !== undefined &&
    (protection._tag === 'Bracket' ||
      protection._tag === 'EquityShortBracket' ||
      protection._tag === 'Oco' ||
      protection._tag === 'EquityShortOco') &&
    matchingOrders.some((profit) => {
      const orderQty = BigInt(profit.quantityAtoms)
      const filledQty = BigInt(profit.filledQuantityAtoms)
      const fillPriceAtoms = BigInt(fill.priceAtoms)
      const profitPriceAtoms = BigInt(protection.profitLimitPriceMicros ?? '0') * 1000n
      const priceMatches =
        protection._tag === 'EquityShortBracket' || protection._tag === 'EquityShortOco'
          ? fillPriceAtoms <= profitPriceAtoms
          : fillPriceAtoms >= profitPriceAtoms
      if (
        !priceMatches ||
        profit.orderType !== 'LIMIT' ||
        profit.timeInForce !== 'DAY' ||
        profit.stopPriceMicros !== null ||
        profit.limitPriceMicros !== protection.profitLimitPriceMicros ||
        orderQty <= 0n ||
        orderQty > intentQty ||
        filledQty < fillQty ||
        filledQty > orderQty
      )
        return false
      if (protection._tag === 'Bracket' || protection._tag === 'EquityShortBracket') {
        return matchesParentOrder(orders, profit.parentBrokerOrderId, fill, selectionNanos)
      }
      return profit.clientOrderId === fill.intentClientOrderId && profit.parentBrokerOrderId === null
    })
  if (isNativeStop && isNativeProfit) {
    return Result.fail(`Contradictory order evidence: fill ${fill.eventId} matches both native stop and profit legs`)
  }
  if (!isNativeStop && !isNativeProfit) {
    return Result.fail(
      `Missing or unproven native protection order evidence for closing fill ${fill.eventId} on ${fill.symbol}`,
    )
  }
  return Result.succeed(isNativeStop ? 'NATIVE_STOP_LIMIT' : 'NON_STOP')
}

const classifyInitialFill = (
  fill: FreshAnchorWitnessFillFact,
  orders: readonly FreshAnchorWitnessOrderFact[],
  closures: readonly FreshAnchorWitnessClosureFact[],
  selectionNanos: bigint,
): Result.Result<InitialFillClassification, string> => {
  const tx = fill.accountingTransaction
  if (tx === null) {
    return Result.fail(`Closing fill ${fill.eventId} is missing accounting transaction`)
  }
  const isClosing =
    (tx.schemaVersion === 'bayn.accounting-transaction.v2' && tx.side === 'SELL') ||
    (tx.schemaVersion === 'bayn.equity-short-accounting-transaction.v1' && tx.side === 'BUY')
  if (!isClosing) return Result.succeed('OPENING')

  if (fill.intentProtection !== null) {
    const expectedClosingSide = isShortProtectionTag(fill.intentProtection._tag) ? 'BUY' : 'SELL'
    if (fill.side !== expectedClosingSide) {
      return Result.fail(`Closing fill ${fill.eventId} side disagrees with native protection tag`)
    }
    return classifyNativeProtectionFill(fill, orders, selectionNanos)
  }

  if (fill.cycleId === null || fill.intentId === null) {
    return Result.fail(`Closing fill ${fill.eventId} lacks cycle or intent linkage`)
  }
  const matchingClosures = closures.filter(
    (closure) => closure.cycleId === fill.cycleId && closure.orderedIntentIds.includes(fill.intentId ?? ''),
  )
  if (matchingClosures.length === 0) {
    return Result.fail(`Closing fill ${fill.eventId} lacks a persisted closing decision`)
  }
  const distinctSignatures = new Set(
    matchingClosures.map((closure) => `${closure.strategySchemaVersion ?? ''}:${closure.exitReason ?? ''}`),
  )
  if (distinctSignatures.size !== 1) {
    return Result.fail(`Closing fill ${fill.eventId} has conflicting persisted closing decision reasons`)
  }
  const closure = matchingClosures[0]
  if (closure === undefined) {
    return Result.fail(`Closing fill ${fill.eventId} lacks closing decision metadata`)
  }
  if (closure.strategySchemaVersion === 'bayn.execution-flat-target.v1') {
    return Result.succeed('NON_STOP')
  }
  if (closure.strategySchemaVersion !== 'bayn.jev-exit-target.v5') {
    return Result.fail(
      `Closing fill ${fill.eventId} has unsupported closing strategy schema ${closure.strategySchemaVersion ?? '<null>'}`,
    )
  }
  if (isPrimaryNonStopReason(closure.exitReason)) return Result.succeed('NON_STOP')
  switch (closure.exitReason) {
    case 'PROTECTIVE_STOP':
      return Result.succeed('PROTECTIVE_STOP_CLOSURE')
    case 'PROTECTION_RELEASED':
      return Result.succeed('PENDING_PROTECTION_RELEASE')
    default:
      return Result.fail(`Closing fill ${fill.eventId} has unrecognized exit reason ${closure.exitReason ?? '<null>'}`)
  }
}

const classifyProtectionReleasedFill = (
  fill: FreshAnchorWitnessFillFact,
  nativeStopFills: readonly FreshAnchorWitnessFillFact[],
  protectionCancels: readonly FreshAnchorWitnessProtectionCancelFact[],
  selectionNanos: bigint,
): Result.Result<'PROTECTION_RELEASED_AFTER_STOP' | 'NON_STOP', string> => {
  const fillSourceNanos = intradayInstantNanos(fill.sourceTimestamp)
  const fillOccurredNanos = intradayInstantNanos(fill.occurredAt)
  const fillObservedNanos = intradayInstantNanos(fill.observedAt)
  const hasPrecedingNativeStop = nativeStopFills.some(
    (stopFill) =>
      stopFill.eventId !== fill.eventId &&
      stopFill.accountingTransaction !== null &&
      stopFill.accountingReceipt !== null &&
      intradayInstantNanos(stopFill.sourceTimestamp) <= fillSourceNanos &&
      intradayInstantNanos(stopFill.occurredAt) <= fillOccurredNanos &&
      intradayInstantNanos(stopFill.accountingTransaction.occurredAt) <= fillOccurredNanos &&
      intradayInstantNanos(stopFill.observedAt) <= fillOccurredNanos &&
      intradayInstantNanos(stopFill.observedAt) <= fillObservedNanos &&
      intradayInstantNanos(stopFill.accountingReceipt.recordedAt) <= fillOccurredNanos,
  )
  const cancels = protectionCancels.filter((cancel) => {
    if (
      cancel.cycleId !== fill.cycleId ||
      cancel.accountId !== fill.accountId ||
      cancel.symbol !== fill.symbol ||
      cancel.reanchor
    )
      return false
    const requestedNanos = intradayInstantNanos(cancel.requestedAt)
    return (
      requestedNanos < selectionNanos &&
      requestedNanos <= fillSourceNanos &&
      requestedNanos <= fillOccurredNanos &&
      requestedNanos <= fillObservedNanos
    )
  })
  const reasons = new Set(cancels.map((cancel) => cancel.exitTargetReason).filter((reason) => reason !== null))
  const unknownReasons = [...reasons].filter((reason) => !isKnownCancelReason(reason))
  if (unknownReasons.length > 0) {
    return Result.fail(
      `PROTECTION_RELEASED closing fill ${fill.eventId} has unrecognized cancel exit_target reason (${unknownReasons.join(',')})`,
    )
  }
  const hasExplicitStopCancel = reasons.has('PROTECTIVE_STOP')
  const nonStopReasons = [...reasons].filter(isPrimaryNonStopReason)
  if ((hasExplicitStopCancel || hasPrecedingNativeStop) && nonStopReasons.length > 0) {
    return Result.fail(
      `PROTECTION_RELEASED closing fill ${fill.eventId} has conflicting stop and non-stop cancel reasons (${[...reasons].join(',')})`,
    )
  }
  if (hasExplicitStopCancel || hasPrecedingNativeStop) {
    return Result.succeed('PROTECTION_RELEASED_AFTER_STOP')
  }
  if (nonStopReasons.length > 0) {
    return Result.succeed('NON_STOP')
  }
  return Result.fail(
    `PROTECTION_RELEASED closing fill ${fill.eventId} lacks a causal primary cancel reason or preceding verified native stop`,
  )
}

const combineStopSources = (
  kinds: readonly ('NATIVE_STOP_LIMIT' | 'PROTECTIVE_STOP_CLOSURE' | 'PROTECTION_RELEASED_AFTER_STOP')[],
): FreshAnchorStopSource => {
  const unique = new Set(kinds)
  if (unique.size === 1) {
    const only = kinds[0]
    if (only !== undefined) return only
  }
  return 'MIXED_STOP_AND_RELEASE'
}

/**
 * Pure causal resolver for the latest losing filled protective stop witness strictly before selectionAt.
 * Shared across live replay PostgreSQL reads and offline sizing-research report verification.
 */
export const resolveFreshAnchorStopWitnessFromFacts = (
  facts: FreshAnchorWitnessQueryFacts,
): Result.Result<FreshAnchorStopWitness | null, string> => {
  if (!facts.accountId.startsWith('replay-')) {
    return Result.fail('Fresh-anchor witness resolution is restricted to synthetic replay accounts')
  }
  const selectionNanos = intradayInstantNanos(facts.selectionAt)

  // Validate reconciliation rows scoped to this account & session observed strictly before selection.
  const exactFlatReconciliations: (FreshAnchorWitnessReconciliationFact & {
    readonly positionSnapshotId: string
    readonly positionSnapshotObservedAt: string
    readonly positionCount: number
  })[] = []
  for (const rec of facts.reconciliations) {
    if (rec.accountId !== facts.accountId) continue
    if (intradayInstantNanos(rec.reconciledAt) >= selectionNanos) continue
    if (localIsoDateInTimeZone(rec.reconciledAt, frozenFreshAnchorTimeZone) !== facts.sessionDate) continue
    if (rec.status !== 'EXACT') continue
    if (rec.expectedHash !== rec.observedHash || rec.discrepancyCount !== 0) {
      return Result.fail(
        `Contradictory EXACT reconciliation ${rec.reconciliationId} has hash mismatch or discrepancies`,
      )
    }
    if (rec.positionSnapshotId === null || rec.positionSnapshotObservedAt === null || rec.positionCount === null) {
      continue
    }
    if (rec.openPositionRowCount !== rec.positionCount) {
      return Result.fail(
        `Contradictory position snapshot ${rec.positionSnapshotId}: position_count=${rec.positionCount} vs rows=${rec.openPositionRowCount}`,
      )
    }
    if (BigInt(rec.symbolQuantityAtoms) === 0n) {
      exactFlatReconciliations.push({
        ...rec,
        positionSnapshotId: rec.positionSnapshotId,
        positionSnapshotObservedAt: rec.positionSnapshotObservedAt,
        positionCount: rec.positionCount,
      })
    }
  }
  exactFlatReconciliations.sort(
    (left, right) =>
      (intradayInstantNanos(left.reconciledAt) < intradayInstantNanos(right.reconciledAt)
        ? -1
        : intradayInstantNanos(left.reconciledAt) > intradayInstantNanos(right.reconciledAt)
          ? 1
          : 0) || compareCodePoint(left.reconciliationId, right.reconciliationId),
  )

  const latestExactFlatReconciledNanos =
    exactFlatReconciliations.length === 0
      ? null
      : intradayInstantNanos(exactFlatReconciliations[exactFlatReconciliations.length - 1]?.reconciledAt ?? '')

  // Filter fills to (accountId, symbol, sessionDate) strictly observed before selectionAt and verify consistency.
  const fillsByCycle = new Map<string, FreshAnchorWitnessFillFact[]>()
  for (const fill of facts.fills) {
    if (fill.accountId !== facts.accountId || fill.symbol !== facts.symbol) continue
    const fillSourceNanos = intradayInstantNanos(fill.sourceTimestamp)
    const fillOccurredNanos = intradayInstantNanos(fill.occurredAt)
    const fillObservedNanos = intradayInstantNanos(fill.observedAt)
    // Late or tie fills observed at or after selectionAt are causally invisible.
    if (
      fillSourceNanos >= selectionNanos ||
      fillOccurredNanos >= selectionNanos ||
      fillObservedNanos >= selectionNanos
    ) {
      continue
    }
    const fillSessionDate = localIsoDateInTimeZone(fill.sourceTimestamp, frozenFreshAnchorTimeZone)
    if (fill.cycleSessionDate !== null && fill.cycleSessionDate !== facts.sessionDate) {
      continue
    }
    if (fill.cycleSessionDate === null && fillSessionDate !== facts.sessionDate) {
      continue
    }
    if (fillSessionDate !== facts.sessionDate) {
      return Result.fail(
        `Contradictory fill ${fill.eventId}: cycle session ${fill.cycleSessionDate ?? '<null>'} disagrees with fill date ${fillSessionDate ?? '<invalid>'}`,
      )
    }
    if (fill.intentId === null || fill.cycleId === null) {
      return Result.fail(`Unlinked fill ${fill.eventId} on ${fill.symbol} lacks intent or cycle provenance`)
    }
    if (fillObservedNanos < floorMillisecondNanos(fill.sourceTimestamp)) {
      return Result.fail(`Contradictory fill ${fill.eventId}: observed_at precedes source_timestamp`)
    }
    const tx = fill.accountingTransaction
    const receipt = fill.accountingReceipt
    if (tx !== null) {
      if (
        tx.brokerEventId !== fill.eventId ||
        tx.accountId !== fill.accountId ||
        tx.symbol !== fill.symbol ||
        tx.side !== fill.side ||
        tx.quantityAtoms !== fill.quantityAtoms ||
        tx.priceAtoms !== fill.priceAtoms ||
        tx.feeMicros !== fill.feeMicros ||
        tx.intentId !== fill.intentId
      ) {
        return Result.fail(
          `Contradictory accounting transaction ${tx.transactionId} disagrees with fill ${fill.eventId}`,
        )
      }
    }
    if (receipt !== null) {
      if (
        tx === null ||
        receipt.brokerEventId !== fill.eventId ||
        receipt.intentId !== tx.intentId ||
        receipt.debitMicros !== receipt.creditMicros
      ) {
        return Result.fail(
          `Contradictory accounting receipt ${receipt.receiptId} disagrees with accounting transaction for fill ${fill.eventId}`,
        )
      }
    }
    // If an EXACT flat reconciliation exists at/after this fill's observation strictly before selection,
    // missing accounting transaction or missing receipt (or receipt recorded after that reconciliation) is contradictory.
    if (
      latestExactFlatReconciledNanos !== null &&
      fillObservedNanos <= latestExactFlatReconciledNanos &&
      (tx === null || receipt === null)
    ) {
      return Result.fail(
        `Missing exact accounting transaction or receipt for fill ${fill.eventId} despite subsequent exact flat reconciliation`,
      )
    }
    const list = fillsByCycle.get(fill.cycleId)
    if (list === undefined) fillsByCycle.set(fill.cycleId, [fill])
    else list.push(fill)
  }

  let latestWitness: FreshAnchorStopWitness | null = null

  for (const [cycleId, cycleFills] of fillsByCycle) {
    // Require exact accounting + receipt observed strictly before selectionAt for every fill of this cycle.
    let allAccountedStrictlyBeforeSelection = true
    for (const fill of cycleFills) {
      if (
        fill.accountingTransaction === null ||
        fill.accountingReceipt === null ||
        intradayInstantNanos(fill.accountingReceipt.recordedAt) >= selectionNanos
      ) {
        allAccountedStrictlyBeforeSelection = false
        break
      }
    }
    if (!allAccountedStrictlyBeforeSelection) continue

    const stopEntries: {
      readonly fill: FreshAnchorWitnessFillFact
      readonly tx: NonNullable<FreshAnchorWitnessFillFact['accountingTransaction']>
      readonly receipt: NonNullable<FreshAnchorWitnessFillFact['accountingReceipt']>
      readonly kind: 'NATIVE_STOP_LIMIT' | 'PROTECTIVE_STOP_CLOSURE' | 'PROTECTION_RELEASED_AFTER_STOP'
    }[] = []
    const nativeStopFills: FreshAnchorWitnessFillFact[] = []
    const pendingReleaseEntries: {
      readonly fill: FreshAnchorWitnessFillFact
      readonly tx: NonNullable<FreshAnchorWitnessFillFact['accountingTransaction']>
      readonly receipt: NonNullable<FreshAnchorWitnessFillFact['accountingReceipt']>
    }[] = []
    let cycleNetQuantityAtoms = 0n

    for (const fill of cycleFills) {
      const tx = fill.accountingTransaction
      const receipt = fill.accountingReceipt
      if (tx === null || receipt === null) continue
      cycleNetQuantityAtoms += BigInt(tx.quantityDeltaAtoms)
      const classified = classifyInitialFill(fill, facts.orders, facts.closures, selectionNanos)
      if (Result.isFailure(classified)) return Result.fail(classified.failure)
      if (classified.success === 'NATIVE_STOP_LIMIT') {
        nativeStopFills.push(fill)
        stopEntries.push({ fill, tx, receipt, kind: 'NATIVE_STOP_LIMIT' })
      } else if (classified.success === 'PROTECTIVE_STOP_CLOSURE') {
        stopEntries.push({ fill, tx, receipt, kind: 'PROTECTIVE_STOP_CLOSURE' })
      } else if (classified.success === 'PENDING_PROTECTION_RELEASE') {
        pendingReleaseEntries.push({ fill, tx, receipt })
      }
    }
    for (const entry of pendingReleaseEntries) {
      const releaseKind = classifyProtectionReleasedFill(
        entry.fill,
        nativeStopFills,
        facts.protectionCancels,
        selectionNanos,
      )
      if (Result.isFailure(releaseKind)) return Result.fail(releaseKind.failure)
      if (releaseKind.success === 'PROTECTION_RELEASED_AFTER_STOP') {
        stopEntries.push({ ...entry, kind: 'PROTECTION_RELEASED_AFTER_STOP' })
      }
    }
    if (stopEntries.length === 0) continue

    const latestCycleSourceMsNanos = floorMillisecondNanos(
      maxInstantByNanos(cycleFills.map((fill) => fill.sourceTimestamp)),
    )
    const latestCycleOccurredAt = maxInstantByNanos(cycleFills.map((fill) => fill.occurredAt))
    const latestCycleObservedAt = maxInstantByNanos(cycleFills.map((fill) => fill.observedAt))
    const latestCycleRecordedAt = maxInstantByNanos(
      cycleFills.map((fill) => fill.accountingReceipt?.recordedAt ?? fill.observedAt),
    )
    const latestCycleOccurredNanos = intradayInstantNanos(latestCycleOccurredAt)
    const latestCycleObservedNanos = intradayInstantNanos(latestCycleObservedAt)
    const latestCycleRecordedNanos = intradayInstantNanos(latestCycleRecordedAt)

    const subsequentFlatRec = exactFlatReconciliations.find((rec) => {
      const recNanos = intradayInstantNanos(rec.reconciledAt)
      const snapObsNanos = intradayInstantNanos(rec.positionSnapshotObservedAt)
      return (
        recNanos >= latestCycleSourceMsNanos &&
        recNanos >= latestCycleOccurredNanos &&
        recNanos >= latestCycleObservedNanos &&
        recNanos >= latestCycleRecordedNanos &&
        recNanos >= snapObsNanos &&
        snapObsNanos >= latestCycleSourceMsNanos &&
        snapObsNanos >= latestCycleOccurredNanos
      )
    })

    if (cycleNetQuantityAtoms !== 0n) {
      if (subsequentFlatRec !== undefined) {
        return Result.fail(
          `Contradictory state for cycle ${cycleId}: exact flat reconciliation ${subsequentFlatRec.reconciliationId} claims flat ${facts.symbol} while accounted cycle net quantity is ${cycleNetQuantityAtoms.toString()}`,
        )
      }
      // Partial stop fill not yet flat before selectionAt -> no witness yet.
      continue
    }
    if (subsequentFlatRec === undefined) {
      // No subsequent exact flat reconciliation strictly before selectionAt -> no witness yet.
      continue
    }

    const grossRealizedPnlMicros = stopEntries.reduce((sum, entry) => sum + BigInt(entry.tx.realizedPnlMicros), 0n)
    const feeMicros = stopEntries.reduce((sum, entry) => sum + BigInt(entry.tx.feeMicros), 0n)
    const netRealizedPnlMicros = grossRealizedPnlMicros - feeMicros
    if (netRealizedPnlMicros >= 0n) {
      // Profitable or breakeven protective stop does not create a losing stop witness.
      continue
    }

    const lastStopFillAt = maxInstantByNanos(stopEntries.map((entry) => entry.fill.sourceTimestamp))
    const lastFillObservedAt = maxInstantByNanos(stopEntries.map((entry) => entry.fill.observedAt))
    const lastAccountingRecordedAt = maxInstantByNanos(stopEntries.map((entry) => entry.receipt.recordedAt))

    const witness: FreshAnchorStopWitness = {
      schemaVersion: replayFreshAnchorStopWitnessSchemaVersion,
      accountId: facts.accountId,
      symbol: facts.symbol,
      sessionDate: facts.sessionDate,
      cycleId,
      stopSource: combineStopSources(stopEntries.map((entry) => entry.kind)),
      fillEventIds: stopEntries.map((entry) => entry.fill.eventId).toSorted((a, b) => compareCodePoint(a, b)),
      accountingTransactionIds: stopEntries
        .map((entry) => entry.tx.transactionId)
        .toSorted((a, b) => compareCodePoint(a, b)),
      accountingReceiptIds: stopEntries
        .map((entry) => entry.receipt.receiptId)
        .toSorted((a, b) => compareCodePoint(a, b)),
      lastStopFillAt,
      lastFillObservedAt,
      lastAccountingRecordedAt,
      flatReconciliationId: subsequentFlatRec.reconciliationId,
      flatReconciliationContentHash: subsequentFlatRec.contentHash,
      flatPositionSnapshotId: subsequentFlatRec.positionSnapshotId,
      flatPositionObservedAt: subsequentFlatRec.positionSnapshotObservedAt,
      flatReconciledAt: subsequentFlatRec.reconciledAt,
      grossRealizedPnlMicros: grossRealizedPnlMicros.toString(),
      feeMicros: feeMicros.toString(),
      netRealizedPnlMicros: netRealizedPnlMicros.toString(),
    }

    if (latestWitness === null) {
      latestWitness = witness
    } else {
      const candidateFillNanos = intradayInstantNanos(witness.lastStopFillAt)
      const currentFillNanos = intradayInstantNanos(latestWitness.lastStopFillAt)
      const candidateRecNanos = intradayInstantNanos(witness.flatReconciledAt)
      const currentRecNanos = intradayInstantNanos(latestWitness.flatReconciledAt)
      if (
        candidateFillNanos > currentFillNanos ||
        (candidateFillNanos === currentFillNanos && candidateRecNanos > currentRecNanos) ||
        (candidateFillNanos === currentFillNanos &&
          candidateRecNanos === currentRecNanos &&
          compareCodePoint(witness.cycleId, latestWitness.cycleId) > 0)
      ) {
        latestWitness = witness
      }
    }
  }

  return Result.succeed(latestWitness)
}
