import { Result, Schema } from 'effect'

import { compareCodePoint } from '../compare'
import {
  AccountStatus,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  type Order,
  type Position,
} from '../execution/contracts'
import { legacyOrderV2SchemaVersion } from '../execution/legacy-wire'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  applyReplayFill,
  createReplayLedger,
  type EconomicReplayFill,
  type ReplayLedger,
} from '../intraday-replay/ledger'
import { jevMaximumHoldDueAt, jevProtectiveStopCrossed } from '../jev/exit'
import { entryCapacity } from '../jev/entry-capacity'
import { jevExitLimitValue } from '../jev/liquidation-economics'
import { reproduceJevCandidateObservation } from '../jev/observation'
import { JevObservationSchema } from '../jev/observation-contract'
import { JevPurpose } from '../jev/portfolio'
import { portfolioRiskClusterForSymbol } from '../jev/portfolio-risk-allocator'
import type { JevProtocolMaterial } from '../jev/protocol'
import { usesXenonExecutionParityV2 } from '../jev/protocol-features'
import { resolveXenonRiskScaleSelection } from '../jev/protocol-schema'
import type { SessionClosedRoundTrip } from '../jev/session-reentry-policy'
import { shortCoverCostMicros } from '../jev/short-entry'
import {
  isSideInPostStopCooldown,
  postStopCooldownWindowForProtocol,
  type SessionStoppedSide,
} from '../jev/session-stop-cooldown'
import { resolveXenonV59LiveSignalOptions, xenonV59RequestFromObservation } from '../jev/trading-signals'
import { portfolioRiskPolicyForProtocol, tradeAnchoredEntryPolicyForProtocol } from '../jev/v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from '../jev/v59-xenon-candidate-request'
import {
  evaluateV59XenonJevFilter,
  V59XenonJevResponseSchema,
  type V59XenonJevRequest,
} from '../jev/v59-xenon-jev-questions'
import { resolveV59XenonAdmissionMode, selectFundedXenonBasket } from '../jev/xenon-basket'
import { maxExecutableV60Shares } from '../jev/xenon-economics'
import { isPaperXenonV60OrNewerProtocol } from '../jev/xenon-rolling-flags'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from '../jev/xenon-signals'
import type { ObservedP2SelectionExclusion } from '../strategy/xenon-intraday-core/observed-ranking'
import { xenonFlattenMinute, xenonP2ExitMinute } from '../strategy/xenon-intraday-core/policy'
import type { XenonOrderTag } from '../strategy/xenon-intraday-core/signals'
import type { IntradayQuote } from '../market-data/intraday/model'
import { decodeIntradayQuoteRows, type IntradayQuoteRow } from '../market-data/intraday/rows'
import {
  compareIntradayInstants,
  intradayAgeNanos,
  intradayInstantNanos,
  millisecondsAsNanos,
} from '../market-data/intraday/time'
import { normalizeQuote } from '../market-data/intraday/verification'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { OperatingCostEvidenceSchema } from '../operating-costs'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { notionalMicros, numberToMicros } from '../strategy/execution-model/fixed-point'
import { SystemAssessmentError } from './economics'
import {
  assessPolicyComparison,
  ComparisonArmIdSchema,
  DelayedFeeEvidenceSchema,
  ExclusionDisposition,
  NoXenonProposalReason,
  PolicyComparisonRegistrationSchema,
  validatePolicyComparisonRegistration,
  verifyJudgmentReceiptArtifact,
  type ComparisonArmEvidence,
  type ComparisonArmId,
  type ComparisonArmRegistration,
  type PolicyComparisonEvidence,
} from './policy-comparison'
import { ResearchStrategyEngine } from './strategy-binding'

export const POLICY_COMPARISON_REPLAY_SCHEMA_VERSION = 'bayn.jev-policy-comparison-replay.v1' as const

const RollingSideSchema = Schema.Literals(['LONG', 'SHORT'])

const ReplayCheckpointSchema = Schema.Struct({
  opportunityKey: StrictNonEmptyStringSchema,
  observation: JevObservationSchema,
  exitPricesMicros: Schema.Record(SymbolSchema, PositiveMicrosSchema),
  exitAt: UtcInstantSchema,
  adverseExcursionMicrosBySymbol: Schema.optionalKey(Schema.Record(SymbolSchema, UnsignedMicrosSchema)),
})

const ArmOperatingCostsSchema = Schema.Struct({
  control: OperatingCostEvidenceSchema,
  treatment: OperatingCostEvidenceSchema,
  rankOnly: Schema.optionalKey(OperatingCostEvidenceSchema),
})

const ArmDelayedFeesSchema = Schema.Struct({
  control: Schema.Array(DelayedFeeEvidenceSchema),
  treatment: Schema.Array(DelayedFeeEvidenceSchema),
  rankOnly: Schema.optionalKey(Schema.Array(DelayedFeeEvidenceSchema)),
})

const ReplaySessionSchema = Schema.Struct({
  sessionDate: IsoDateSchema,
  checkpoints: Schema.Array(ReplayCheckpointSchema),
  operatingCosts: ArmOperatingCostsSchema,
  delayedFees: Schema.optionalKey(ArmDelayedFeesSchema),
})

const RetainedResponseEntrySchema = Schema.Struct({
  armId: ComparisonArmIdSchema,
  sessionDate: IsoDateSchema,
  opportunityKey: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: RollingSideSchema,
  protocolHash: Sha256Schema,
  requestHash: Schema.optionalKey(Sha256Schema),
  receiptHash: Schema.optionalKey(Sha256Schema),
  response: V59XenonJevResponseSchema,
  startedAt: UtcInstantSchema,
  completedAt: Schema.optionalKey(UtcInstantSchema),
  executedAt: Schema.optionalKey(UtcInstantSchema),
  executionPriceMicros: Schema.optionalKey(PositiveMicrosSchema),
  executionPriceObservedAt: Schema.optionalKey(UtcInstantSchema),
  paid: Schema.optionalKey(Schema.Boolean),
})

export const PolicyComparisonReplayInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal(POLICY_COMPARISON_REPLAY_SCHEMA_VERSION),
  registration: PolicyComparisonRegistrationSchema,
  asOf: UtcInstantSchema,
  openingCashMicros: PositiveMicrosSchema,
  feeMultiplierPpm: Schema.optionalKey(PositiveIntegerSchema),
  slippageBps: Schema.optionalKey(NonNegativeIntegerSchema),
  incumbentServingDigestAfter: Schema.optionalKey(Sha256Schema),
  sessions: Schema.Array(ReplaySessionSchema),
  retainedResponses: Schema.Array(RetainedResponseEntrySchema),
})
export type PolicyComparisonReplayInput = typeof PolicyComparisonReplayInputSchema.Type

export const isPolicyComparisonReplayInput = (input: unknown): boolean =>
  typeof input === 'object' &&
  input !== null &&
  'schemaVersion' in input &&
  (input as { readonly schemaVersion?: unknown }).schemaVersion === POLICY_COMPARISON_REPLAY_SCHEMA_VERSION

const fail = (message: string, cause?: unknown) => Result.fail(new SystemAssessmentError({ message, cause }))

const OBSERVED_RANKING_FLAGS = Object.freeze({
  xenonTripleRisk: false,
  xenonObservedRanking: true,
})

interface OpenReplayTrade {
  readonly sessionDate: string
  readonly legOpportunityKey: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly quantityAtoms: bigint
  readonly entryPriceMicros: bigint
  readonly entryNotionalMicros: bigint
  readonly entryFeeDeltaMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly exitPriceMicros: bigint | null
  readonly enteredAt: string
  readonly exitAt: string
  readonly entryOrderId: string
  readonly stopOrderId: string
  lastKnownMarkPriceMicros: bigint
  lastAppliedMarkQuote: IntradayQuoteRow | null
}

type EntryObservationPortfolio = Extract<
  (typeof JevObservationSchema.Type)['portfolio'],
  { readonly purpose: JevPurpose.Entry }
>

type XenonPlanResult = Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>

interface AdmittedBasketCandidate {
  readonly ctx: XenonPlanResult['featureContexts'][number]
  readonly slotIndex: number
  readonly legOpportunityKey: string
  readonly decisionId: string
  readonly request: V59XenonJevRequest
  readonly rawResponse: unknown
  readonly requestHash: string
  readonly responseHash: string
  readonly responseAvailableAt: string
  readonly explicitExecutedAt: string | undefined
  readonly observationRefEntryMicros: bigint
  readonly explicitRefEntryMicros: bigint | undefined
  readonly executionPriceObservedAt: string | undefined
  readonly exitPriceMicros: bigint | null
}

interface PendingBasketWindow {
  readonly sessionDate: string
  readonly checkpointKey: string
  readonly decisionCutoffAt: string
  readonly exitAt: string
  readonly observation: typeof JevObservationSchema.Type
  readonly basePortfolio: EntryObservationPortfolio
  readonly planResult: XenonPlanResult
  readonly adverseExcursionMicrosBySymbol: Readonly<Record<string, string>> | undefined
  readonly admittedBySymbol: Map<string, AdmittedBasketCandidate>
  readonly admissionTimes: string[]
  readonly filledThisWindow: string[]
  readonly selectedSymbols: Set<string>
  readonly rejectedBasketSymbols: Set<string>
  readonly deferredVirtualEntries: Map<string, { readonly trade: OpenReplayTrade; readonly cashDelta: bigint }>
}

interface PendingReplayEntry {
  readonly sessionDate: string
  readonly checkpointKey: string
  readonly slotIndex: number
  readonly legOpportunityKey: string
  readonly decisionId: string
  readonly decisionCutoffAt: string
  readonly responseAvailableAt: string
  readonly executedAt: string
  readonly exitAt: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly orderTag: XenonOrderTag
  readonly maxHoldMinutes: number
  readonly plannedNotionalMicros: bigint
  readonly fundedMaxShares?: bigint
  readonly observationRefEntryMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly exitPriceMicros: bigint | null
  readonly adverseExcursionMicros: string | undefined
  readonly explicitRefEntryMicros: bigint | undefined
  readonly basePortfolio: EntryObservationPortfolio
  readonly sourceWindow?: PendingBasketWindow
}

const profitTargetCrossed = (
  markMicros: bigint,
  trade: Pick<OpenReplayTrade, 'side' | 'profitLimitPriceMicros'>,
): boolean =>
  trade.side === 'SHORT' ? markMicros <= trade.profitLimitPriceMicros : markMicros >= trade.profitLimitPriceMicros

const computeNativeExitDeadlineAt = (input: {
  readonly executedAt: string
  readonly orderTag: XenonOrderTag
  readonly orderMaxHoldMinutes: number
  readonly protocol: {
    readonly maximumHoldingMinutes: number
    readonly hardFlatBeforeCloseMinutes: number
    readonly flattenBeforeCloseMinutes: number
  }
  readonly calendarSession: { readonly openAt: string; readonly closeAt: string }
}): string => {
  const openMs = Date.parse(input.calendarSession.openAt)
  const closeMs = Date.parse(input.calendarSession.closeAt)
  const totalMinutes = (closeMs - openMs) / 60_000
  const effectiveHoldMinutes = Math.min(input.orderMaxHoldMinutes, input.protocol.maximumHoldingMinutes)
  const candidatesMs: number[] = [
    Date.parse(jevMaximumHoldDueAt(input.executedAt, effectiveHoldMinutes)),
    closeMs - input.protocol.hardFlatBeforeCloseMinutes * 60_000,
    closeMs - input.protocol.flattenBeforeCloseMinutes * 60_000,
  ]
  if (Number.isInteger(totalMinutes) && totalMinutes > 0) {
    candidatesMs.push(openMs + xenonFlattenMinute(totalMinutes) * 60_000)
    if (input.orderTag.startsWith('P2_')) {
      candidatesMs.push(openMs + (xenonP2ExitMinute(totalMinutes) + 1) * 60_000)
    }
  }
  return new Date(Math.min(...candidatesMs)).toISOString()
}

const quoteObservableAt = (quote: IntradayQuoteRow): string =>
  compareIntradayInstants(quote.ingested_at, quote.event_at) > 0 ? quote.ingested_at : quote.event_at

const quoteMarkPriceNumber = (quote: IntradayQuoteRow, side: 'LONG' | 'SHORT'): number | null => {
  const price = Number(side === 'LONG' ? quote.bid_price : quote.ask_price)
  const size = Number(side === 'LONG' ? quote.bid_size : quote.ask_size)
  return price > 0 && size > 0 ? price : null
}

const quoteEntryPriceNumber = (quote: IntradayQuoteRow, side: 'LONG' | 'SHORT'): number | null => {
  const price = Number(side === 'LONG' ? quote.ask_price : quote.bid_price)
  const size = Number(side === 'LONG' ? quote.ask_size : quote.bid_size)
  return price > 0 && size > 0 ? price : null
}

const compareQuoteOffsets = (left: string, right: string): number => {
  if (left === right) return 0
  const leftOffset = BigInt(left)
  const rightOffset = BigInt(right)
  return leftOffset < rightOffset ? -1 : leftOffset > rightOffset ? 1 : 0
}

const compareQuoteRows = (a: IntradayQuoteRow, b: IntradayQuoteRow): number =>
  compareIntradayInstants(a.event_at, b.event_at) ||
  compareCodePoint(a.symbol, b.symbol) ||
  compareCodePoint(a.source_topic, b.source_topic) ||
  Number(a.source_partition) - Number(b.source_partition) ||
  compareQuoteOffsets(a.source_offset, b.source_offset)

const quoteIdentityKey = (quote: IntradayQuote): string =>
  `${quote.symbol}|${intradayInstantNanos(quote.eventAt)}|${quote.sourceTopic}|${quote.sourcePartition}|${BigInt(quote.sourceOffset)}`

const quotesHaveIdenticalPayload = (a: IntradayQuote, b: IntradayQuote): boolean =>
  a.provider === b.provider &&
  a.universeId === b.universeId &&
  a.universeSymbolHash === b.universeSymbolHash &&
  a.feed === b.feed &&
  a.marketSession === b.marketSession &&
  a.delayClass === b.delayClass &&
  a.symbol === b.symbol &&
  a.eventAt === b.eventAt &&
  a.ingestedAt === b.ingestedAt &&
  a.sourceTopic === b.sourceTopic &&
  a.sourcePartition === b.sourcePartition &&
  compareQuoteOffsets(a.sourceOffset, b.sourceOffset) === 0 &&
  a.schemaVersion === b.schemaVersion &&
  a.nativePayload === b.nativePayload &&
  a.bidPrice === b.bidPrice &&
  a.bidSize === b.bidSize &&
  a.askPrice === b.askPrice &&
  a.askSize === b.askSize

const findFreshCausalQuote = (
  quotes: readonly IntradayQuoteRow[] | undefined,
  at: string,
  maxAgeMs: number,
  strictlyAfterEventAt?: string,
): IntradayQuoteRow | undefined => {
  if (quotes === undefined || quotes.length === 0) return undefined
  const maxAgeNanos = millisecondsAsNanos(maxAgeMs)
  let best: IntradayQuoteRow | undefined
  for (const q of quotes) {
    if (compareIntradayInstants(q.event_at, at) > 0 || compareIntradayInstants(q.ingested_at, at) > 0) continue
    if (strictlyAfterEventAt !== undefined && compareIntradayInstants(q.event_at, strictlyAfterEventAt) <= 0) continue
    if (intradayAgeNanos(at, q.event_at) > maxAgeNanos) continue
    if (best === undefined || compareQuoteRows(q, best) >= 0) best = q
  }
  return best
}

const openTradeMarketValueMicros = (trade: OpenReplayTrade): bigint => {
  const signedQty = trade.side === 'LONG' ? trade.quantityAtoms : -trade.quantityAtoms
  return (signedQty * trade.lastKnownMarkPriceMicros) / quantityScale
}

const sumOpenMarketValueMicros = (openTrades: readonly OpenReplayTrade[]): bigint => {
  let total = 0n
  for (const trade of openTrades) total += openTradeMarketValueMicros(trade)
  return total
}

const sumShortCollateralReserveMicros = (openTrades: readonly OpenReplayTrade[]): bigint => {
  let reserve = 0n
  for (const trade of openTrades) {
    if (trade.side === 'SHORT') {
      const absMarkValue = -openTradeMarketValueMicros(trade)
      reserve += trade.entryNotionalMicros + (absMarkValue * 3n + 1n) / 2n
    }
  }
  return reserve
}

const computeIsolatedBuyingPowerMicros = (
  effectiveCashMicros: bigint,
  openTrades: readonly OpenReplayTrade[],
  isolatedEquityMicros: bigint,
): bigint => {
  if (isolatedEquityMicros <= 0n) return 0n
  const available = effectiveCashMicros - sumShortCollateralReserveMicros(openTrades)
  return available > 0n ? available : 0n
}

const responseLookupKey = (
  armId: ComparisonArmId,
  sessionDate: string,
  opportunityKey: string,
  symbol: string,
  side: 'LONG' | 'SHORT',
) => `${armId}:${sessionDate}:${opportunityKey}:${symbol}:${side}`

const validateExecutionPriceObservation = (input: {
  readonly pxObsAt: string
  readonly executedAt: string
  readonly decisionCutoffAt: string
  readonly maxQuoteAgeMs: number
  readonly contextLabel: string
}): Result.Result<void, SystemAssessmentError> => {
  if (compareIntradayInstants(input.pxObsAt, input.executedAt) > 0) {
    return fail(
      `Retained response executionPriceObservedAt ${input.pxObsAt} exceeds executedAt ${input.executedAt} for ${input.contextLabel}`,
    )
  }
  if (
    compareIntradayInstants(input.executedAt, input.decisionCutoffAt) > 0 &&
    compareIntradayInstants(input.pxObsAt, input.decisionCutoffAt) <= 0
  ) {
    return fail(
      `Delayed entry at ${input.executedAt} cannot reuse stale executionPriceObservedAt ${input.pxObsAt} <= ${input.decisionCutoffAt} for ${input.contextLabel}`,
    )
  }
  if (intradayAgeNanos(input.executedAt, input.pxObsAt) > millisecondsAsNanos(input.maxQuoteAgeMs)) {
    return fail(
      `Retained response executionPriceObservedAt ${input.pxObsAt} is stale at ${input.executedAt} for ${input.contextLabel}`,
    )
  }
  return Result.void
}

const armSlotKey = (armId: ComparisonArmId): 'control' | 'treatment' | 'rankOnly' =>
  armId === 'CONTROL' ? 'control' : armId === 'TREATMENT' ? 'treatment' : 'rankOnly'

const computeNextSessionDrawdownState = (input: {
  readonly equityMicros: bigint
  readonly sessionHighWaterEquityMicros: bigint
  readonly sessionMaxDrawdownBpsFloor: number
  readonly sessionDrawdownPriorDenial: boolean
  readonly hardHaltDrawdownBps: number
}): {
  readonly nextSessionHighWater: bigint
  readonly nextSessionMaxDrawdownBpsFloor: number
  readonly nextSessionDrawdownPriorDenial: boolean
} => {
  const nextSessionHighWater =
    input.equityMicros > input.sessionHighWaterEquityMicros ? input.equityMicros : input.sessionHighWaterEquityMicros
  const drawdownMicros =
    input.equityMicros <= 0n
      ? nextSessionHighWater
      : nextSessionHighWater > input.equityMicros
        ? nextSessionHighWater - input.equityMicros
        : 0n
  const currentBpsFloor =
    input.equityMicros <= 0n
      ? 10_000
      : nextSessionHighWater > 0n
        ? Math.min(10_000, Number((drawdownMicros * 10_000n) / nextSessionHighWater))
        : 0
  const nextSessionMaxDrawdownBpsFloor = Math.max(input.sessionMaxDrawdownBpsFloor, currentBpsFloor)
  const limitBpsBig = BigInt(input.hardHaltDrawdownBps)
  const exceedsHardHalt =
    input.equityMicros <= 0n ||
    nextSessionMaxDrawdownBpsFloor >= input.hardHaltDrawdownBps ||
    (nextSessionHighWater > 0n && drawdownMicros * 10_000n >= nextSessionHighWater * limitBpsBig)
  const nextSessionDrawdownPriorDenial = input.sessionDrawdownPriorDenial || exceedsHardHalt
  return {
    nextSessionHighWater,
    nextSessionMaxDrawdownBpsFloor,
    nextSessionDrawdownPriorDenial,
  }
}

type VerifiedReboundObservation =
  ReturnType<typeof reproduceJevCandidateObservation> extends Result.Result<infer T, infer _E> ? T : never

type RebindObservationResult = {
  readonly verified: VerifiedReboundObservation
  readonly nextCumulativePeak: bigint
  readonly nextSessionHighWater: bigint
  readonly nextSessionMaxDrawdownBpsFloor: number
  readonly nextSessionDrawdownPriorDenial: boolean
  readonly isolatedEquity: bigint
}

type IsolatedEntryPortfolioResult = {
  readonly reboundBrokerStateBase: Omit<EntryObservationPortfolio['brokerState'], 'reconciliation' | 'settledOrderTail'>
  readonly baseReconciliation: EntryObservationPortfolio['brokerState']['reconciliation']
  readonly portfolioWithoutReconciledHash: Omit<EntryObservationPortfolio, 'brokerState' | 'protectionActivity'>
  readonly nextCumulativePeak: bigint
  readonly nextSessionHighWater: bigint
  readonly nextSessionMaxDrawdownBpsFloor: number
  readonly nextSessionDrawdownPriorDenial: boolean
  readonly isolatedEquity: bigint
}

const nonNegativeMicros = (value: bigint): string => (value > 0n ? value : 0n).toString()

const buildIsolatedEntryPortfolio = (input: {
  readonly basePortfolio: EntryObservationPortfolio
  readonly accountId: string
  readonly riskPolicy: ComparisonArmRegistration['riskPolicy']
  readonly isV60Paper: boolean
  readonly cutoffAt: string
  readonly observedAtOverride?: string
  readonly openTrades: readonly OpenReplayTrade[]
  readonly effectiveCashMicros: bigint
  readonly sessionOpeningEquityMicros: bigint
  readonly cumulativePeakEquityMicros: bigint
  readonly sessionHighWaterEquityMicros: bigint
  readonly sessionMaxDrawdownBpsFloor: number
  readonly sessionDrawdownPriorDenial: boolean
  readonly sessionHardHaltDrawdownBps: number
  readonly sessionStoppedSides: readonly SessionStoppedSide[]
}): IsolatedEntryPortfolioResult => {
  const { basePortfolio, accountId, openTrades, effectiveCashMicros } = input

  const {
    reconciliation: baseReconciliation,
    settledOrderTail: _sourceSettledOrderTail,
    ...brokerStateWithoutRec
  } = basePortfolio.brokerState
  const accountObservedAt = input.observedAtOverride ?? brokerStateWithoutRec.account.observedAt
  const positionsObservedAt = input.observedAtOverride ?? brokerStateWithoutRec.positionsObservedAt
  const ordersObservedAt = input.observedAtOverride ?? brokerStateWithoutRec.ordersObservedAt

  const rebuiltPositions: Position[] = [...openTrades]
    .toSorted((a, b) => compareCodePoint(a.symbol, b.symbol))
    .map((trade) => {
      const signedQty = trade.side === 'LONG' ? trade.quantityAtoms : -trade.quantityAtoms
      const signedCostBasis = trade.side === 'LONG' ? trade.entryNotionalMicros : -trade.entryNotionalMicros
      const marketValue = (signedQty * trade.lastKnownMarkPriceMicros) / quantityScale
      return {
        schemaVersion: 'bayn.position.v2',
        accountId,
        symbol: trade.symbol,
        quantityAtoms: signedQty.toString(),
        averageEntryPriceMicros: trade.entryPriceMicros.toString(),
        costBasisMicros: signedCostBasis.toString(),
        marketPriceMicros: trade.lastKnownMarkPriceMicros.toString(),
        marketValueMicros: marketValue.toString(),
        unrealizedPnlMicros: (marketValue - signedCostBasis).toString(),
        observedAt: positionsObservedAt,
      }
    })

  const rebuiltOrders: Order[] = [...openTrades]
    .toSorted((a, b) => compareCodePoint(a.stopOrderId, b.stopOrderId))
    .map((trade) => ({
      schemaVersion: legacyOrderV2SchemaVersion,
      accountId,
      brokerOrderId: trade.stopOrderId,
      clientOrderId: `cli-${trade.stopOrderId}`,
      intentId: sha256(trade.stopOrderId),
      symbol: trade.symbol,
      side: trade.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: trade.quantityAtoms.toString(),
      filledQuantityAtoms: '0',
      stopPriceMicros: trade.stopPriceMicros.toString(),
      limitPriceMicros: trade.stopLimitPriceMicros.toString(),
      status: OrderStatus.New,
      observedAt: ordersObservedAt,
    }))

  const openMarketValue = rebuiltPositions.reduce((sum, pos) => sum + BigInt(pos.marketValueMicros), 0n)
  const isolatedEquity = effectiveCashMicros + openMarketValue
  const effectiveBuyingPower = computeIsolatedBuyingPowerMicros(effectiveCashMicros, openTrades, isolatedEquity)
  const nextCumulativePeak =
    isolatedEquity > input.cumulativePeakEquityMicros ? isolatedEquity : input.cumulativePeakEquityMicros
  const { nextSessionHighWater, nextSessionMaxDrawdownBpsFloor, nextSessionDrawdownPriorDenial } =
    computeNextSessionDrawdownState({
      equityMicros: isolatedEquity,
      sessionHighWaterEquityMicros: input.sessionHighWaterEquityMicros,
      sessionMaxDrawdownBpsFloor: input.sessionMaxDrawdownBpsFloor,
      sessionDrawdownPriorDenial: input.sessionDrawdownPriorDenial,
      hardHaltDrawdownBps: input.sessionHardHaltDrawdownBps,
    })

  const reboundBrokerStateBase = {
    ...brokerStateWithoutRec,
    positionsObservedAt,
    ordersObservedAt,
    account: {
      ...brokerStateWithoutRec.account,
      accountId,
      status: AccountStatus.Active,
      cashMicros: effectiveCashMicros.toString(),
      equityMicros: isolatedEquity.toString(),
      buyingPowerMicros: effectiveBuyingPower.toString(),
      observedAt: accountObservedAt,
    },
    orders: rebuiltOrders,
    positions: rebuiltPositions,
  }
  const {
    protectionActivity: _sourceProtectionActivity,
    sessionStoppedSides: _sourceSessionStoppedSides,
    entryRiskBudget: _sourceEntryRiskBudget,
    brokerState: _sourceBrokerState,
    ...basePortfolioWithoutSourceState
  } = basePortfolio
  const reboundStoppedSides = input.sessionStoppedSides
    .filter((entry) => entry.stoppedAt === undefined || compareIntradayInstants(entry.stoppedAt, input.cutoffAt) <= 0)
    .toSorted((a, b) => compareCodePoint(a.symbol, b.symbol) || compareCodePoint(a.side, b.side))
  const bindEntryRiskBudget =
    basePortfolio.entryRiskBudget !== undefined ||
    (input.isV60Paper && input.riskPolicy.schemaVersion === 'bayn.execution-risk-policy.v8')
  const portfolioWithoutReconciledHash = {
    ...basePortfolioWithoutSourceState,
    ...(openTrades.length > 0 ? { concurrentDisjointPositions: true as const } : {}),
    ...(reboundStoppedSides.length > 0 ? { sessionStoppedSides: reboundStoppedSides } : {}),
    ...(bindEntryRiskBudget
      ? {
          entryRiskBudget: {
            dayStartEquityMicros: nonNegativeMicros(input.sessionOpeningEquityMicros),
            peakEquityMicros: nonNegativeMicros(nextCumulativePeak),
            lastEquityMicros: nonNegativeMicros(isolatedEquity),
            maxDailyLossMicros: input.riskPolicy.maxDailyLossMicros,
            maxDrawdownMicros: input.riskPolicy.maxDrawdownMicros,
            sessionDrawdown: {
              highWaterEquityMicros: nonNegativeMicros(nextSessionHighWater),
              maxDrawdownBpsFloor: nextSessionMaxDrawdownBpsFloor,
              priorDenial: nextSessionDrawdownPriorDenial,
            },
          },
        }
      : {}),
  }
  return {
    reboundBrokerStateBase,
    baseReconciliation,
    portfolioWithoutReconciledHash,
    nextCumulativePeak,
    nextSessionHighWater,
    nextSessionMaxDrawdownBpsFloor,
    nextSessionDrawdownPriorDenial,
    isolatedEquity,
  }
}

const rebindObservationToArm = (
  rawObservation: typeof JevObservationSchema.Type,
  armReg: ComparisonArmRegistration,
  openTrades: readonly OpenReplayTrade[],
  effectiveCashMicros: bigint,
  sessionOpeningEquityMicros: bigint,
  cumulativePeakEquityMicros: bigint,
  sessionHighWaterEquityMicros: bigint,
  sessionMaxDrawdownBpsFloor: number,
  sessionDrawdownPriorDenial: boolean,
  sessionHardHaltDrawdownBps: number,
  sessionStoppedSides: readonly SessionStoppedSide[],
): Result.Result<RebindObservationResult, SystemAssessmentError> =>
  Result.gen(function* () {
    if (armReg.strategyBinding.engine !== ResearchStrategyEngine.Jev) {
      return yield* fail(`Arm ${armReg.armId} must bind an exact Jev strategy protocol for replay`)
    }
    const basePortfolio = rawObservation.portfolio
    if (basePortfolio.purpose !== JevPurpose.Entry) {
      return yield* fail(`Arm ${armReg.armId} replay observation must have purpose ENTRY`)
    }
    const built = buildIsolatedEntryPortfolio({
      basePortfolio,
      accountId: armReg.accountId,
      riskPolicy: armReg.riskPolicy,
      isV60Paper: isPaperXenonV60OrNewerProtocol(armReg.strategyBinding.parameters),
      cutoffAt: rawObservation.observedAt,
      openTrades,
      effectiveCashMicros,
      sessionOpeningEquityMicros,
      cumulativePeakEquityMicros,
      sessionHighWaterEquityMicros,
      sessionMaxDrawdownBpsFloor,
      sessionDrawdownPriorDenial,
      sessionHardHaltDrawdownBps,
      sessionStoppedSides,
    })
    const stateHash = yield* reconciledStateHash(built.reboundBrokerStateBase).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash rebound broker state', cause })),
    )
    const reboundPortfolio = {
      ...built.portfolioWithoutReconciledHash,
      brokerState: {
        ...built.reboundBrokerStateBase,
        reconciliation: {
          ...built.baseReconciliation,
          accountId: armReg.accountId,
          expectedHash: stateHash,
          observedHash: stateHash,
        },
      },
    }
    const {
      nextCumulativePeak,
      nextSessionHighWater,
      nextSessionMaxDrawdownBpsFloor,
      nextSessionDrawdownPriorDenial,
      isolatedEquity,
    } = built
    const reboundShortEligibility =
      rawObservation.equityShortEligibility === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(rawObservation.equityShortEligibility).map(([symbol, entry]) => [
              symbol,
              { ...entry, accountId: armReg.accountId },
            ]),
          )
    const {
      xenonFilledSymbols: _sourceFilledSymbols,
      xenonFilledWaterfillQuantities: _sourceWaterfill,
      ...rawObservationWithoutSourceFills
    } = rawObservation
    const reboundPayload = {
      ...rawObservationWithoutSourceFills,
      authorityGenerationHash: armReg.authorityGenerationHash,
      protocol: armReg.strategyBinding.parameters,
      portfolio: reboundPortfolio,
      ...(reboundShortEligibility === undefined ? {} : { equityShortEligibility: reboundShortEligibility }),
    }
    const verified = yield* reproduceJevCandidateObservation(reboundPayload).pipe(
      Result.mapError(
        (cause) =>
          new SystemAssessmentError({
            message: `Failed to verify rebound observation for arm ${armReg.armId}`,
            cause,
          }),
      ),
    )
    return {
      verified,
      nextCumulativePeak,
      nextSessionHighWater,
      nextSessionMaxDrawdownBpsFloor,
      nextSessionDrawdownPriorDenial,
      isolatedEquity,
    }
  })

const buildSymbolChecks = (
  planId: string,
  candidateSymbols: readonly string[],
  exclusions: readonly { readonly symbol: string; readonly reason: string; readonly message: string }[],
  selectionExclusions: readonly ObservedP2SelectionExclusion[],
  heldSymbols: ReadonlySet<string>,
  requestedSymbols: ReadonlySet<string>,
  outsideWindow: boolean,
  hasAnyProposal: boolean,
) => {
  const exclusionBySymbol = new Map<string, { readonly reason: string; readonly message: string }>()
  for (const entry of exclusions) {
    exclusionBySymbol.set(entry.symbol, { reason: entry.reason, message: entry.message })
  }
  const selectionExclusionBySymbol = new Map<string, ObservedP2SelectionExclusion>()
  for (const entry of selectionExclusions) {
    if (!selectionExclusionBySymbol.has(entry.symbol)) {
      selectionExclusionBySymbol.set(entry.symbol, entry)
    }
  }
  return candidateSymbols.map((symbol) => {
    const exclusion = exclusionBySymbol.get(symbol)
    if (exclusion !== undefined) {
      const isFreshness = /stale|fresh/i.test(`${exclusion.reason} ${exclusion.message}`)
      return {
        planId,
        symbol,
        disposition: isFreshness ? ExclusionDisposition.FreshnessFailure : ExclusionDisposition.InputsUnavailable,
        message: exclusion.message,
      }
    }
    if (heldSymbols.has(symbol)) {
      return {
        planId,
        symbol,
        disposition: ExclusionDisposition.AlreadyOccupied,
        message: 'Symbol already occupied in portfolio',
      }
    }
    if (requestedSymbols.has(symbol)) {
      return {
        planId,
        symbol,
        disposition: ExclusionDisposition.ReachedJev,
        message: 'Reached Jev evaluation',
      }
    }
    const sel = selectionExclusionBySymbol.get(symbol)
    if (sel !== undefined) {
      switch (sel.category) {
        case 'MISSING_DATA': {
          const isFreshness = /stale|fresh/i.test(`${sel.stage} ${sel.detail}`)
          return {
            planId,
            symbol,
            disposition: isFreshness ? ExclusionDisposition.FreshnessFailure : ExclusionDisposition.InputsUnavailable,
            message: sel.detail,
          }
        }
        case 'OCCUPIED_SYMBOL':
          return {
            planId,
            symbol,
            disposition: ExclusionDisposition.AlreadyOccupied,
            message: sel.detail,
          }
        case 'EXECUTION_CONSTRAINT': {
          const noProposalReason = /borrow|short/i.test(sel.detail)
            ? NoXenonProposalReason.BorrowUnavailable
            : /reentry|re-entry/i.test(sel.detail)
              ? NoXenonProposalReason.SessionReentryBlocked
              : /cooldown/i.test(sel.detail)
                ? NoXenonProposalReason.Cooldown
                : NoXenonProposalReason.RiskOrClusterCap
          return {
            planId,
            symbol,
            disposition: ExclusionDisposition.NoXenonProposal,
            noProposalReason,
            message: sel.detail,
          }
        }
        case 'WEAK_ECONOMICS': {
          const noProposalReason =
            sel.stage === 'SPREAD_CAP' || sel.stage === 'SIDE_LIQUIDITY'
              ? NoXenonProposalReason.SpreadOrLiquidity
              : NoXenonProposalReason.NoSignal
          return {
            planId,
            symbol,
            disposition: ExclusionDisposition.NoXenonProposal,
            noProposalReason,
            message: sel.detail,
          }
        }
        case 'NO_SIGNAL':
          return {
            planId,
            symbol,
            disposition: ExclusionDisposition.NoXenonProposal,
            noProposalReason:
              sel.stage === 'BENCHMARK_GATE' ? NoXenonProposalReason.RegimeFilter : NoXenonProposalReason.NoSignal,
            message: sel.detail,
          }
        case 'RANK_DISPLACED':
        case 'FUNDING_REJECTION':
          return {
            planId,
            symbol,
            disposition: ExclusionDisposition.NoXenonProposal,
            noProposalReason: NoXenonProposalReason.RiskOrClusterCap,
            message: sel.detail,
          }
      }
    }
    const noProposalReason = outsideWindow
      ? NoXenonProposalReason.OutsideDecisionWindow
      : hasAnyProposal
        ? NoXenonProposalReason.RiskOrClusterCap
        : NoXenonProposalReason.NoSignal
    return {
      planId,
      symbol,
      disposition: ExclusionDisposition.NoXenonProposal,
      noProposalReason,
      message: outsideWindow
        ? 'Outside rolling Xenon decision window'
        : hasAnyProposal
          ? 'Not selected after ranking or cluster cap'
          : 'No Xenon proposal in window',
    }
  })
}

const applyAdverseSlippage = (priceMicros: bigint, side: 'LONG' | 'SHORT', slippageBps: number): bigint => {
  if (slippageBps === 0) return priceMicros
  const factor = side === 'LONG' ? 10_000n + BigInt(slippageBps) : 10_000n - BigInt(slippageBps)
  const adjusted = (priceMicros * factor) / 10_000n
  return adjusted > 0n ? adjusted : 1n
}

const isValidExecutedEntryPricing = (input: {
  readonly side: 'LONG' | 'SHORT'
  readonly protocol: JevProtocolMaterial
  readonly refEntryMicros: bigint
  readonly entryPriceMicros: bigint
  readonly observationRefEntryMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly quoteBidMicros?: bigint
  readonly quoteAskMicros?: bigint
}): boolean => {
  const {
    side,
    protocol,
    refEntryMicros,
    entryPriceMicros,
    observationRefEntryMicros,
    stopPriceMicros,
    stopLimitPriceMicros,
    profitLimitPriceMicros,
    quoteBidMicros,
    quoteAskMicros,
  } = input
  if (refEntryMicros <= 0n || entryPriceMicros <= 0n) return false
  const validBracket =
    side === 'LONG'
      ? stopLimitPriceMicros > 0n &&
        stopLimitPriceMicros <= stopPriceMicros &&
        refEntryMicros > stopPriceMicros &&
        entryPriceMicros > stopPriceMicros &&
        refEntryMicros < profitLimitPriceMicros &&
        entryPriceMicros < profitLimitPriceMicros &&
        (quoteBidMicros === undefined || (quoteBidMicros > stopPriceMicros && quoteBidMicros < profitLimitPriceMicros))
      : profitLimitPriceMicros > 0n &&
        stopPriceMicros <= stopLimitPriceMicros &&
        refEntryMicros < stopPriceMicros &&
        entryPriceMicros < stopPriceMicros &&
        refEntryMicros > profitLimitPriceMicros &&
        entryPriceMicros > profitLimitPriceMicros &&
        (quoteAskMicros === undefined || (quoteAskMicros < stopPriceMicros && quoteAskMicros > profitLimitPriceMicros))
  if (!validBracket) return false
  if (isPaperXenonV60OrNewerProtocol(protocol)) {
    const minStopBps = BigInt(tradeAnchoredEntryPolicyForProtocol(protocol).minimumEffectiveStopDistanceBps)
    for (const price of [refEntryMicros, entryPriceMicros]) {
      const stopDistance = side === 'SHORT' ? stopPriceMicros - price : price - stopPriceMicros
      if (stopDistance <= 0n || stopDistance * 10_000n < minStopBps * price) return false
    }
  }
  if (usesXenonExecutionParityV2(protocol)) {
    // Check quote drift on pre-slippage refEntryMicros only; slippageBps models fill slippage rather than drift.
    const adverseDrift =
      side === 'SHORT' ? observationRefEntryMicros - refEntryMicros : refEntryMicros - observationRefEntryMicros
    if (adverseDrift * 10_000n > observationRefEntryMicros * BigInt(protocol.maximumEntryQuoteDriftBps)) return false
  }
  return true
}

/**
 * Execute an isolated offline policy comparison replay across registered arms using the real
 * Xenon rolling planner (`evaluateXenonPlanWithFullBasket` wired to `selectRollingSlotAlternative`),
 * real V59/V60 Jev request serialization and response filtering, chronological entry/exit/fee
 * scheduling on independent per-arm ledgers with rebuilt holdings, and assessment via
 * `assessPolicyComparison`.
 */
export const runPolicyComparisonReplay = (
  rawInput: unknown,
  expectedRegistrationHash: string,
  artifacts: ReadonlyMap<string, Uint8Array>,
) =>
  Result.gen(function* () {
    const replay = yield* Schema.decodeUnknownResult(
      PolicyComparisonReplayInputSchema,
      strictParseOptions,
    )(rawInput).pipe(
      Result.mapError(
        (cause) => new SystemAssessmentError({ message: 'Invalid policy comparison replay input', cause }),
      ),
    )
    const feeMultiplierPpm = replay.feeMultiplierPpm ?? 1_000_000
    const slippageBps = replay.slippageBps ?? 0
    if (feeMultiplierPpm < 1_000_000 || feeMultiplierPpm > 10_000_000) {
      return yield* fail(`feeMultiplierPpm (${feeMultiplierPpm}) must lie in [1000000, 10000000]`)
    }
    if (slippageBps < 0 || slippageBps > 10_000) {
      return yield* fail(`slippageBps (${slippageBps}) must lie in [0, 10000]`)
    }
    const {
      registration,
      registrationHash,
      sessions: calendarSessions,
    } = yield* validatePolicyComparisonRegistration(replay.registration)
    if (registrationHash !== expectedRegistrationHash) {
      return yield* fail('Policy comparison replay registration differs from its pinned registration hash')
    }
    if (replay.sessions.length !== calendarSessions.length) {
      return yield* fail('Policy comparison replay sessions differ from the registered calendar length')
    }
    for (let i = 0; i < calendarSessions.length; i++) {
      if (replay.sessions[i]?.sessionDate !== calendarSessions[i]?.sessionDate) {
        return yield* fail(
          `Policy comparison replay session at index ${i} (${replay.sessions[i]?.sessionDate}) differs from registered calendar (${calendarSessions[i]?.sessionDate})`,
        )
      }
    }

    const armRegs: ComparisonArmRegistration[] = [registration.arms.control, registration.arms.treatment]
    if (registration.arms.rankOnly !== undefined) armRegs.push(registration.arms.rankOnly)
    const armById = new Map<ComparisonArmId, ComparisonArmRegistration>(armRegs.map((arm) => [arm.armId, arm]))

    const retainedByKey = new Map<
      string,
      { readonly entry: typeof RetainedResponseEntrySchema.Type; readonly digest: string }
    >()
    for (const entry of replay.retainedResponses) {
      const armReg = armById.get(entry.armId)
      if (armReg === undefined) {
        return yield* fail(`Retained response references unregistered arm ${entry.armId}`)
      }
      if (entry.protocolHash !== armReg.policyMaterialHashes.protocolHash) {
        return yield* fail(
          `Wrong-arm retained response protocolHash ${entry.protocolHash} for arm ${entry.armId} on ${entry.sessionDate}/${entry.opportunityKey}/${entry.symbol}`,
        )
      }
      const key = responseLookupKey(entry.armId, entry.sessionDate, entry.opportunityKey, entry.symbol, entry.side)
      const digest = yield* canonicalHashV1Result(entry).pipe(
        Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash retained response', cause })),
      )
      const existing = retainedByKey.get(key)
      if (existing !== undefined) {
        if (existing.digest !== digest) {
          return yield* fail(`Conflicting duplicate retained response for ${key}`)
        }
        continue
      }
      retainedByKey.set(key, { entry, digest })
    }

    const combinedArtifacts = new Map<string, Uint8Array>(artifacts)
    const frozenMaxPaid = registration.comparisonRule.maxPaidRequestsPerOpportunity
    const servingAccountId = registration.arms.control.accountId

    const deriveArmEvidence = (armReg: ComparisonArmRegistration) =>
      Result.gen(function* () {
        if (armReg.strategyBinding.engine !== ResearchStrategyEngine.Jev) {
          return yield* fail(`Arm ${armReg.armId} must bind an exact Jev strategy protocol for replay`)
        }
        const armProtocol = armReg.strategyBinding.parameters
        const sessionHardHaltDrawdownBps = portfolioRiskPolicyForProtocol(
          armProtocol,
          resolveXenonRiskScaleSelection(armProtocol, OBSERVED_RANKING_FLAGS.xenonTripleRisk).flagEnabled,
        ).hardHaltDrawdownBps
        const isTreatmentSelectionArm =
          registration.experimentKind === 'SELECTION_ALTERNATIVE' && armReg.armId === 'TREATMENT'
        const runId = yield* canonicalHashV1Result({
          schemaVersion: 'bayn.policy-comparison-replay-run.v1',
          registrationHash,
          armId: armReg.armId,
          accountId: armReg.accountId,
        }).pipe(
          Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash replay runId', cause })),
        )

        let ledger: ReplayLedger<EconomicReplayFill> = yield* createReplayLedger(replay.openingCashMicros).pipe(
          Result.mapError(
            (cause) => new SystemAssessmentError({ message: 'Failed to initialize isolated arm ledger', cause }),
          ),
        )
        const openTrades: OpenReplayTrade[] = []
        const pendingEntries: PendingReplayEntry[] = []
        const pendingBasketWindows: PendingBasketWindow[] = []
        const pendingDelayedFees: (typeof DelayedFeeEvidenceSchema.Type)[] = []
        const seenDelayedFeeIds = new Set<string>()
        let cumulativeAppliedDelayedFeesMicros = 0n
        let hasUnpricedPosition = false
        let cumulativePeakEquityMicros: bigint = BigInt(replay.openingCashMicros)
        let sessionHighWaterEquityMicros: bigint = cumulativePeakEquityMicros
        let sessionMaxDrawdownBpsFloor: number = 0
        let sessionDrawdownPriorDenial: boolean = false
        let sessionClosedRoundTrips: SessionClosedRoundTrip[] = []
        let sessionUnpricedClosedSymbols = new Set<string>()
        let sessionStoppedSidesByKey = new Map<string, SessionStoppedSide>()
        const effectiveCashMicros = (): bigint => BigInt(ledger.cashMicros) - cumulativeAppliedDelayedFeesMicros
        const updateHighWater = (equity: bigint) => {
          if (equity > cumulativePeakEquityMicros) cumulativePeakEquityMicros = equity
          const nextDd = computeNextSessionDrawdownState({
            equityMicros: equity,
            sessionHighWaterEquityMicros,
            sessionMaxDrawdownBpsFloor,
            sessionDrawdownPriorDenial,
            hardHaltDrawdownBps: sessionHardHaltDrawdownBps,
          })
          sessionHighWaterEquityMicros = nextDd.nextSessionHighWater
          sessionMaxDrawdownBpsFloor = nextDd.nextSessionMaxDrawdownBpsFloor
          sessionDrawdownPriorDenial = nextDd.nextSessionDrawdownPriorDenial
        }

        const pushEquityMark = (
          marks: ComparisonArmEvidence['sessions'][number]['marks'][number][],
          markId: string,
          at: string,
          forceMissing = false,
        ) => {
          if (forceMissing || hasUnpricedPosition) {
            marks.push({ markId, at, equityMicros: null, missingMark: true })
            return
          }
          const equity = effectiveCashMicros() + sumOpenMarketValueMicros(openTrades)
          updateHighWater(equity)
          marks.push({ markId, at, equityMicros: equity.toString() })
        }

        const executeAdmittedEntry = (
          entry: PendingReplayEntry,
          calendarSession: { readonly openAt: string; readonly closeAt: string },
          sessionQuotesBySymbol: ReadonlyMap<string, readonly IntradayQuoteRow[]>,
          orders: ComparisonArmEvidence['sessions'][number]['orders'][number][],
          executions: ComparisonArmEvidence['sessions'][number]['executions'][number][],
          decisions: ComparisonArmEvidence['sessions'][number]['decisions'][number][],
          sessionOpeningEquityMicros: bigint,
          withdrawnOpenMark = false,
        ) =>
          Result.gen(function* () {
            const isDeferred = compareIntradayInstants(entry.executedAt, entry.decisionCutoffAt) > 0
            const recordNoTrade = () => {
              decisions.push({
                decisionId: entry.decisionId,
                opportunityKey: entry.legOpportunityKey,
                armId: armReg.armId,
                protocolHash: armReg.policyMaterialHashes.protocolHash,
                action: 'NO_TRADE',
              })
              return { filled: false }
            }

            if (hasUnpricedPosition || withdrawnOpenMark) {
              return recordNoTrade()
            }

            const nativeExitDeadlineAt = computeNativeExitDeadlineAt({
              executedAt: entry.executedAt,
              orderTag: entry.orderTag,
              orderMaxHoldMinutes: entry.maxHoldMinutes,
              protocol: armProtocol,
              calendarSession,
            })
            if (compareIntradayInstants(entry.executedAt, nativeExitDeadlineAt) >= 0) {
              if (isDeferred) return recordNoTrade()
              return yield* fail(
                `Entry for ${entry.symbol} at ${entry.executedAt} exceeds native exit deadline ${nativeExitDeadlineAt} in arm ${armReg.armId}`,
              )
            }
            if (compareIntradayInstants(entry.exitAt, nativeExitDeadlineAt) > 0) {
              return yield* fail(
                `Checkpoint ${entry.checkpointKey} exitAt ${entry.exitAt} exceeds native exit deadline ${nativeExitDeadlineAt} for ${entry.symbol} (${entry.orderTag}, maxHoldMinutes=${entry.maxHoldMinutes}) in arm ${armReg.armId}`,
              )
            }

            if (openTrades.some((trade) => trade.symbol === entry.symbol)) {
              if (!isDeferred) {
                return yield* fail(
                  `Arm ${armReg.armId} attempted duplicate open entry for occupied symbol ${entry.symbol} on ${entry.sessionDate}/${entry.checkpointKey}`,
                )
              }
              return recordNoTrade()
            }
            if (openTrades.length >= armProtocol.maximumPositions) {
              return recordNoTrade()
            }

            let causalQuote: IntradayQuoteRow | undefined
            let causalBidMicros: bigint | undefined
            let causalAskMicros: bigint | undefined
            let refEntryMicros: bigint
            if (entry.explicitRefEntryMicros !== undefined) {
              refEntryMicros = entry.explicitRefEntryMicros
            } else {
              causalQuote = findFreshCausalQuote(
                sessionQuotesBySymbol.get(entry.symbol),
                entry.executedAt,
                armProtocol.maximumQuoteAgeMs,
                entry.decisionCutoffAt,
              )
              const entryPriceNumber = causalQuote === undefined ? null : quoteEntryPriceNumber(causalQuote, entry.side)
              if (causalQuote === undefined || entryPriceNumber === null) {
                return yield* fail(
                  `Delayed entry for ${entry.symbol} at ${entry.executedAt} in arm ${armReg.armId} lacks causal executable quote evidence after ${entry.decisionCutoffAt}`,
                )
              }
              refEntryMicros = yield* numberToMicros(entryPriceNumber, `entry quote for ${entry.symbol}`).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({ message: 'Failed to convert delayed entry quote price', cause }),
                ),
              )
              if (refEntryMicros <= 0n) {
                return yield* fail(
                  `Non-positive executable quote price for ${entry.symbol} at ${entry.executedAt} in arm ${armReg.armId}`,
                )
              }
              if (!(Number(causalQuote.bid_size) > 0 && Number(causalQuote.ask_size) > 0)) {
                return recordNoTrade()
              }
              causalBidMicros = yield* numberToMicros(
                Number(causalQuote.bid_price),
                `delayed bid quote for ${entry.symbol}`,
              ).pipe(
                Result.mapError(
                  (cause) => new SystemAssessmentError({ message: 'Failed to convert delayed entry bid price', cause }),
                ),
              )
              causalAskMicros = yield* numberToMicros(
                Number(causalQuote.ask_price),
                `delayed ask quote for ${entry.symbol}`,
              ).pipe(
                Result.mapError(
                  (cause) => new SystemAssessmentError({ message: 'Failed to convert delayed entry ask price', cause }),
                ),
              )
              if (causalBidMicros <= 0n || causalAskMicros < causalBidMicros) {
                return recordNoTrade()
              }
            }

            const entryPriceMicros = applyAdverseSlippage(refEntryMicros, entry.side, slippageBps)
            if (
              !isValidExecutedEntryPricing({
                side: entry.side,
                protocol: armProtocol,
                refEntryMicros,
                entryPriceMicros,
                observationRefEntryMicros: entry.observationRefEntryMicros,
                stopPriceMicros: entry.stopPriceMicros,
                stopLimitPriceMicros: entry.stopLimitPriceMicros,
                profitLimitPriceMicros: entry.profitLimitPriceMicros,
                ...(causalBidMicros === undefined ? {} : { quoteBidMicros: causalBidMicros }),
                ...(causalAskMicros === undefined ? {} : { quoteAskMicros: causalAskMicros }),
              })
            ) {
              return recordNoTrade()
            }

            // Enforce execution-time post-stop cooldown, arm drawdown halt, capacity, bracket economics, and sizing for every fill.
            const activeStoppedSides = [...sessionStoppedSidesByKey.values()].filter(
              (stopped) =>
                stopped.stoppedAt === undefined || compareIntradayInstants(stopped.stoppedAt, entry.executedAt) <= 0,
            )
            if (
              isSideInPostStopCooldown(
                activeStoppedSides,
                entry.symbol,
                entry.side,
                postStopCooldownWindowForProtocol(armProtocol, entry.executedAt),
              )
            ) {
              return recordNoTrade()
            }
            const cashNow = effectiveCashMicros()
            const liveEquityMicros = cashNow + sumOpenMarketValueMicros(openTrades)
            if (liveEquityMicros <= 0n) {
              updateHighWater(liveEquityMicros)
              return recordNoTrade()
            }
            const isV60Paper = isPaperXenonV60OrNewerProtocol(armProtocol)
            const executionBuilt: IsolatedEntryPortfolioResult = buildIsolatedEntryPortfolio({
              basePortfolio: entry.basePortfolio,
              accountId: armReg.accountId,
              riskPolicy: armReg.riskPolicy,
              isV60Paper,
              cutoffAt: entry.executedAt,
              observedAtOverride: entry.executedAt,
              openTrades,
              effectiveCashMicros: cashNow,
              sessionOpeningEquityMicros,
              cumulativePeakEquityMicros,
              sessionHighWaterEquityMicros,
              sessionMaxDrawdownBpsFloor,
              sessionDrawdownPriorDenial,
              sessionHardHaltDrawdownBps,
              sessionStoppedSides: activeStoppedSides,
            })
            cumulativePeakEquityMicros = executionBuilt.nextCumulativePeak
            sessionHighWaterEquityMicros = executionBuilt.nextSessionHighWater
            sessionMaxDrawdownBpsFloor = executionBuilt.nextSessionMaxDrawdownBpsFloor
            sessionDrawdownPriorDenial = executionBuilt.nextSessionDrawdownPriorDenial
            const executionPortfolio: EntryObservationPortfolio = {
              ...executionBuilt.portfolioWithoutReconciledHash,
              brokerState: {
                ...executionBuilt.reboundBrokerStateBase,
                reconciliation: {
                  ...executionBuilt.baseReconciliation,
                  accountId: armReg.accountId,
                },
              },
            }
            const execCapacity = entryCapacity(
              { protocol: armProtocol, portfolio: executionPortfolio },
              { featureFlags: OBSERVED_RANKING_FLAGS },
            )
            if (execCapacity === null) {
              return recordNoTrade()
            }
            const cluster = portfolioRiskClusterForSymbol(entry.symbol)
            if (
              cluster !== undefined &&
              (execCapacity.heldClusterDirectionCounts.get(`${cluster}:${entry.side}`) ?? 0) >=
                execCapacity.portfolioRiskPolicy.maxSameDirectionPerCluster
            ) {
              return recordNoTrade()
            }
            let exposurePriceMicros = refEntryMicros > entryPriceMicros ? refEntryMicros : entryPriceMicros
            if (entry.side === 'SHORT' && causalBidMicros !== undefined && causalBidMicros > exposurePriceMicros) {
              exposurePriceMicros = causalBidMicros
            } else if (
              entry.side === 'LONG' &&
              causalAskMicros !== undefined &&
              causalAskMicros > exposurePriceMicros
            ) {
              exposurePriceMicros = causalAskMicros
            }
            const freeCapital = execCapacity.buyingPowerMicros
            const capacityShares = execCapacity.availableSharesFor(
              entry.side,
              entryPriceMicros,
              entry.stopLimitPriceMicros,
              exposurePriceMicros,
            )
            const maxSymbolWeightBps = BigInt(Math.round(armProtocol.maximumSymbolWeight * 10_000))
            const maxSymbolWeightShares = (liveEquityMicros * maxSymbolWeightBps) / (10_000n * exposurePriceMicros)
            const plannedShares = entry.plannedNotionalMicros / entryPriceMicros
            let upperShares = capacityShares < maxSymbolWeightShares ? capacityShares : maxSymbolWeightShares
            if (plannedShares < upperShares) upperShares = plannedShares
            if (entry.fundedMaxShares !== undefined && entry.fundedMaxShares < upperShares) {
              upperShares = entry.fundedMaxShares
            }
            if (upperShares < 1n) {
              return recordNoTrade()
            }
            const minimumBuyNotionalMicros = BigInt(armProtocol.executionModel.precision.minimumBuyNotionalMicros)
            let shares = upperShares
            if (isV60Paper) {
              const effectiveRemainingOpenRiskMicros = execCapacity.isTripleRisk
                ? execCapacity.remainingOpenRiskMicros < execCapacity.remainingSessionRiskMicros
                  ? execCapacity.remainingOpenRiskMicros
                  : execCapacity.remainingSessionRiskMicros
                : execCapacity.remainingOpenRiskMicros
              const riskBudgetMicros =
                execCapacity.perOrderRiskBudgetMicros < effectiveRemainingOpenRiskMicros
                  ? execCapacity.perOrderRiskBudgetMicros
                  : effectiveRemainingOpenRiskMicros
              const maxSymbolExposureMicros =
                execCapacity.maxSymbolExposureMicros ?? execCapacity.maxPortfolioGrossMicros
              const netHeadroomMicros =
                entry.side === 'LONG'
                  ? execCapacity.maxPortfolioNetMicros > execCapacity.heldNetMicros
                    ? execCapacity.maxPortfolioNetMicros - execCapacity.heldNetMicros
                    : 0n
                  : execCapacity.maxPortfolioNetMicros + execCapacity.heldNetMicros > 0n
                    ? execCapacity.maxPortfolioNetMicros + execCapacity.heldNetMicros
                    : 0n
              let effectiveExposureCapMicros = maxSymbolExposureMicros
              if (execCapacity.remainingGrossMicros < effectiveExposureCapMicros) {
                effectiveExposureCapMicros = execCapacity.remainingGrossMicros
              }
              if (netHeadroomMicros < effectiveExposureCapMicros) {
                effectiveExposureCapMicros = netHeadroomMicros
              }
              const v60Sized = yield* maxExecutableV60Shares({
                protocol: armProtocol,
                symbol: entry.symbol,
                side: entry.side,
                feeAt: entry.executedAt,
                entryPriceMicros,
                exposurePriceMicros,
                stopLimitPriceMicros: entry.stopLimitPriceMicros,
                upperShares,
                maxSymbolExposureMicros: effectiveExposureCapMicros,
                riskBudgetMicros,
                buyingPowerMicros: freeCapital,
                minimumBuyNotionalMicros,
              }).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({
                      message: `Failed to size entry for ${entry.symbol} in arm ${armReg.armId}`,
                      cause,
                    }),
                ),
              )
              if (v60Sized.shares < 1n || v60Sized.econ === undefined) {
                return recordNoTrade()
              }
              if (v60Sized.econ.side === 'SHORT') {
                const profitCostMicros = yield* shortCoverCostMicros({
                  protocol: armProtocol,
                  symbol: entry.symbol,
                  feeAt: entry.executedAt,
                  quantityAtoms: v60Sized.econ.quantityAtoms,
                  priceMicros: entry.profitLimitPriceMicros,
                }).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({
                        message: `Failed to price SHORT target economics for ${entry.symbol} in arm ${armReg.armId}`,
                        cause,
                      }),
                  ),
                )
                if (
                  v60Sized.econ.saleNetProceedsMicros >= v60Sized.econ.stopCoverCostMicros ||
                  v60Sized.econ.saleNetProceedsMicros <= profitCostMicros
                ) {
                  return recordNoTrade()
                }
              } else {
                const profitExit = yield* jevExitLimitValue({
                  protocol: armProtocol,
                  symbol: entry.symbol,
                  feeAt: entry.executedAt,
                  quantityAtoms: v60Sized.econ.quantityAtoms,
                  limitPriceMicros: entry.profitLimitPriceMicros,
                }).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({
                        message: `Failed to price LONG target economics for ${entry.symbol} in arm ${armReg.armId}`,
                        cause,
                      }),
                  ),
                )
                if (
                  v60Sized.econ.stopExit.conservativeNetMicros >= v60Sized.econ.acquisitionCostMicros ||
                  profitExit.conservativeNetMicros <= v60Sized.econ.acquisitionCostMicros
                ) {
                  return recordNoTrade()
                }
              }
              shares = v60Sized.shares
            }
            if (shares < 1n) return recordNoTrade()

            let entered:
              | {
                  readonly qtyAtoms: bigint
                  readonly entryNotional: bigint
                  readonly entryFeeDelta: bigint
                  readonly nextLedger: ReplayLedger<EconomicReplayFill>
                }
              | undefined

            for (let attempt = 0; attempt < 2; attempt++) {
              if (shares < 1n) break
              const qtyAtoms = shares * quantityScale
              const entryNotional = yield* notionalMicros(qtyAtoms, entryPriceMicros).pipe(
                Result.mapError(
                  (cause) => new SystemAssessmentError({ message: 'Failed to compute entry notional', cause }),
                ),
              )
              const entryFill: EconomicReplayFill =
                entry.side === 'LONG'
                  ? {
                      symbol: entry.symbol,
                      side: 'buy',
                      observedAt: entry.executedAt,
                      quantityAtoms: qtyAtoms.toString(),
                      priceMicros: entryPriceMicros.toString(),
                      notionalMicros: entryNotional.toString(),
                    }
                  : {
                      inventorySide: 'SHORT',
                      symbol: entry.symbol,
                      side: 'sell',
                      observedAt: entry.executedAt,
                      quantityAtoms: qtyAtoms.toString(),
                      priceMicros: entryPriceMicros.toString(),
                      notionalMicros: entryNotional.toString(),
                    }
              const ledgerAttempt = applyReplayFill(
                ledger,
                entryFill,
                qtyAtoms.toString(),
                armProtocol.executionModel,
                feeMultiplierPpm,
              )
              if (Result.isFailure(ledgerAttempt)) {
                if (ledgerAttempt.failure._tag === 'IntradayReplayLedgerInsufficientCash' && attempt === 0) {
                  shares -= 1n
                  continue
                }
                return yield* fail('Isolated ledger rejected entry fill', ledgerAttempt.failure)
              }
              const ledgerAfterEntry = ledgerAttempt.success
              const entryFeeDelta = BigInt(ledgerAfterEntry.executionFeesMicros) - BigInt(ledger.executionFeesMicros)
              if (isV60Paper) {
                if (entry.side === 'LONG' && entryNotional < minimumBuyNotionalMicros) {
                  break
                }
                if (entry.side === 'SHORT' && entryNotional <= entryFeeDelta) {
                  break
                }
              }
              const requiredBuyingPower =
                (entry.side === 'SHORT' ? (entryNotional * 3n + 1n) / 2n : entryNotional) + entryFeeDelta
              if (requiredBuyingPower > freeCapital) {
                if (attempt === 0) {
                  shares -= 1n
                  continue
                }
                break
              }
              const entryCashDelta = BigInt(ledgerAfterEntry.cashMicros) - BigInt(ledger.cashMicros)
              const expectedEntryCashDelta =
                entry.side === 'LONG' ? -entryNotional - entryFeeDelta : entryNotional - entryFeeDelta
              if (entryCashDelta !== expectedEntryCashDelta) {
                return yield* fail(
                  `Isolated ledger entry cash conservation mismatch for ${entry.symbol} in arm ${armReg.armId}`,
                )
              }
              entered = { qtyAtoms, entryNotional, entryFeeDelta, nextLedger: ledgerAfterEntry }
              break
            }

            if (entered === undefined) return recordNoTrade()
            ledger = entered.nextLedger

            const entryOrderId = `${armReg.armId}-${entry.sessionDate}-${entry.legOpportunityKey}-entry`
            const stopOrderId = `${armReg.armId}-${entry.sessionDate}-${entry.legOpportunityKey}-stop`
            openTrades.push({
              sessionDate: entry.sessionDate,
              legOpportunityKey: entry.legOpportunityKey,
              symbol: entry.symbol,
              side: entry.side,
              quantityAtoms: entered.qtyAtoms,
              entryPriceMicros,
              entryNotionalMicros: entered.entryNotional,
              entryFeeDeltaMicros: entered.entryFeeDelta,
              stopPriceMicros: entry.stopPriceMicros,
              stopLimitPriceMicros: entry.stopLimitPriceMicros,
              profitLimitPriceMicros: entry.profitLimitPriceMicros,
              exitPriceMicros: entry.exitPriceMicros,
              enteredAt: entry.executedAt,
              exitAt: entry.exitAt,
              entryOrderId,
              stopOrderId,
              lastKnownMarkPriceMicros: entryPriceMicros,
              lastAppliedMarkQuote: null,
            })

            decisions.push({
              decisionId: entry.decisionId,
              opportunityKey: entry.legOpportunityKey,
              armId: armReg.armId,
              protocolHash: armReg.policyMaterialHashes.protocolHash,
              action: 'TRADE',
            })
            orders.push({
              brokerOrderId: entryOrderId,
              armId: armReg.armId,
              accountId: armReg.accountId,
              symbol: entry.symbol,
              side: entry.side,
              requestedQuantityAtoms: entered.qtyAtoms.toString(),
              filledQuantityAtoms: entered.qtyAtoms.toString(),
              status: 'FILLED',
            })
            executions.push({
              brokerEventId: `${entryOrderId}-fill`,
              brokerOrderId: entryOrderId,
              armId: armReg.armId,
              accountId: armReg.accountId,
              symbol: entry.symbol,
              side: entry.side,
              quantityAtoms: entered.qtyAtoms.toString(),
              priceMicros: entryPriceMicros.toString(),
              referencePriceMicros: refEntryMicros.toString(),
              executionFeeMicros: entered.entryFeeDelta.toString(),
              feeVerified: true,
              realizedPnlMicros: '0',
              ...(entry.adverseExcursionMicros === undefined
                ? {}
                : { adverseExcursionMicros: entry.adverseExcursionMicros }),
              executedAt: entry.executedAt,
            })
            return { filled: true }
          })

        const closeOpenTradeAt = (
          trade: OpenReplayTrade,
          executedAt: string,
          refExitPriceMicros: bigint | null,
          orders: ComparisonArmEvidence['sessions'][number]['orders'][number][],
          executions: ComparisonArmEvidence['sessions'][number]['executions'][number][],
          exitTag: 'exit' | 'stop' | 'target' | 'rebalance' = 'exit',
        ) =>
          Result.gen(function* () {
            const exitOrderId = `${armReg.armId}-${trade.sessionDate}-${trade.legOpportunityKey}-${exitTag}`
            const exitSide: 'LONG' | 'SHORT' = trade.side === 'LONG' ? 'SHORT' : 'LONG'
            if (exitTag === 'stop') {
              const stopKey = `${trade.symbol}:${trade.side}`
              const existingStop = sessionStoppedSidesByKey.get(stopKey)
              if (
                existingStop?.stoppedAt === undefined ||
                compareIntradayInstants(executedAt, existingStop.stoppedAt) >= 0
              ) {
                sessionStoppedSidesByKey.set(stopKey, {
                  symbol: trade.symbol,
                  side: trade.side,
                  stoppedAt: executedAt,
                })
              }
            }
            if (refExitPriceMicros === null) {
              const tradeIdx = openTrades.indexOf(trade)
              if (tradeIdx >= 0) openTrades.splice(tradeIdx, 1)
              hasUnpricedPosition = true
              sessionUnpricedClosedSymbols.add(trade.symbol)
              orders.push({
                brokerOrderId: exitOrderId,
                armId: armReg.armId,
                accountId: armReg.accountId,
                symbol: trade.symbol,
                side: exitSide,
                requestedQuantityAtoms: trade.quantityAtoms.toString(),
                filledQuantityAtoms: trade.quantityAtoms.toString(),
                status: 'FILLED',
              })
              executions.push({
                brokerEventId: `${exitOrderId}-fill`,
                brokerOrderId: exitOrderId,
                armId: armReg.armId,
                accountId: armReg.accountId,
                symbol: trade.symbol,
                side: exitSide,
                quantityAtoms: trade.quantityAtoms.toString(),
                priceMicros: null,
                referencePriceMicros: null,
                executionFeeMicros: '0',
                feeVerified: true,
                realizedPnlMicros: null,
                executedAt,
              })
              return
            }

            const exitPriceMicros = applyAdverseSlippage(refExitPriceMicros, exitSide, slippageBps)
            const exitNotional = yield* notionalMicros(trade.quantityAtoms, exitPriceMicros).pipe(
              Result.mapError(
                (cause) => new SystemAssessmentError({ message: 'Failed to compute exit notional', cause }),
              ),
            )
            const exitFill: EconomicReplayFill =
              trade.side === 'LONG'
                ? {
                    symbol: trade.symbol,
                    side: 'sell',
                    observedAt: executedAt,
                    quantityAtoms: trade.quantityAtoms.toString(),
                    priceMicros: exitPriceMicros.toString(),
                    notionalMicros: exitNotional.toString(),
                  }
                : {
                    inventorySide: 'SHORT',
                    symbol: trade.symbol,
                    side: 'buy',
                    observedAt: executedAt,
                    quantityAtoms: trade.quantityAtoms.toString(),
                    priceMicros: exitPriceMicros.toString(),
                    notionalMicros: exitNotional.toString(),
                  }
            const ledgerAfterExit = yield* applyReplayFill(
              ledger,
              exitFill,
              trade.quantityAtoms.toString(),
              armProtocol.executionModel,
              feeMultiplierPpm,
            ).pipe(
              Result.mapError(
                (cause) => new SystemAssessmentError({ message: 'Isolated ledger rejected exit fill', cause }),
              ),
            )
            const exitFeeDelta = BigInt(ledgerAfterExit.executionFeesMicros) - BigInt(ledger.executionFeesMicros)
            const exitCashDelta = BigInt(ledgerAfterExit.cashMicros) - BigInt(ledger.cashMicros)
            const expectedExitCashDelta =
              trade.side === 'LONG' ? exitNotional - exitFeeDelta : -exitNotional - exitFeeDelta
            if (exitCashDelta !== expectedExitCashDelta) {
              return yield* fail(
                `Isolated ledger exit cash conservation mismatch for ${trade.symbol} in arm ${armReg.armId}`,
              )
            }
            const signedPriceDelta =
              trade.side === 'LONG'
                ? exitPriceMicros - trade.entryPriceMicros
                : trade.entryPriceMicros - exitPriceMicros
            const grossRealized = (trade.quantityAtoms * signedPriceDelta) / quantityScale
            const tradeIdx = openTrades.indexOf(trade)
            if (tradeIdx >= 0) openTrades.splice(tradeIdx, 1)
            ledger = ledgerAfterExit
            const netRealizedMicros = grossRealized - trade.entryFeeDeltaMicros - exitFeeDelta
            sessionClosedRoundTrips.push({
              symbol: trade.symbol,
              side: trade.side,
              netPnlMicros: netRealizedMicros.toString(),
              closedAt: executedAt,
            })

            orders.push({
              brokerOrderId: exitOrderId,
              armId: armReg.armId,
              accountId: armReg.accountId,
              symbol: trade.symbol,
              side: exitSide,
              requestedQuantityAtoms: trade.quantityAtoms.toString(),
              filledQuantityAtoms: trade.quantityAtoms.toString(),
              status: 'FILLED',
            })
            executions.push({
              brokerEventId: `${exitOrderId}-fill`,
              brokerOrderId: exitOrderId,
              armId: armReg.armId,
              accountId: armReg.accountId,
              symbol: trade.symbol,
              side: exitSide,
              quantityAtoms: trade.quantityAtoms.toString(),
              priceMicros: exitPriceMicros.toString(),
              referencePriceMicros: refExitPriceMicros.toString(),
              executionFeeMicros: exitFeeDelta.toString(),
              feeVerified: true,
              realizedPnlMicros: grossRealized.toString(),
              executedAt,
            })
          })

        const applyExactQuoteSnapshotAt = (
          qTime: string,
          sessionQuotesBySymbol: ReadonlyMap<string, readonly IntradayQuoteRow[]>,
          orders: ComparisonArmEvidence['sessions'][number]['orders'][number][],
          executions: ComparisonArmEvidence['sessions'][number]['executions'][number][],
        ) =>
          Result.gen(function* () {
            let sawUpdate = false
            let sawWithdrawn = false
            let sawStopExit = false
            const tradesAtTime = [...openTrades].toSorted((a, b) => compareCodePoint(a.stopOrderId, b.stopOrderId))
            for (const trade of tradesAtTime) {
              const symQuotes = sessionQuotesBySymbol.get(trade.symbol)
              if (symQuotes === undefined) continue
              let latestAtTime: IntradayQuoteRow | undefined
              for (const q of symQuotes) {
                const obsAt = quoteObservableAt(q)
                if (compareIntradayInstants(obsAt, qTime) !== 0) continue
                if (
                  compareIntradayInstants(q.event_at, trade.enteredAt) < 0 ||
                  compareIntradayInstants(obsAt, trade.enteredAt) <= 0
                ) {
                  continue
                }
                if (latestAtTime === undefined || compareQuoteRows(q, latestAtTime) >= 0) latestAtTime = q
              }
              if (latestAtTime === undefined) continue
              if (
                trade.lastAppliedMarkQuote !== null &&
                compareQuoteRows(latestAtTime, trade.lastAppliedMarkQuote) < 0
              ) {
                continue
              }
              trade.lastAppliedMarkQuote = latestAtTime
              const markNumber = quoteMarkPriceNumber(latestAtTime, trade.side)
              if (markNumber === null) {
                sawWithdrawn = true
                continue
              }
              const markMicros = yield* numberToMicros(markNumber, `mark quote for ${trade.symbol}`).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({ message: 'Failed to convert open position mark quote', cause }),
                ),
              )
              if (markMicros <= 0n) {
                sawWithdrawn = true
                continue
              }
              trade.lastKnownMarkPriceMicros = markMicros
              const stopCrossed = jevProtectiveStopCrossed(markMicros, {
                stopPriceMicros: trade.stopPriceMicros.toString(),
                ...(trade.side === 'SHORT' ? { positionSide: 'SHORT' as const } : {}),
              })
              const targetCrossed = !stopCrossed && profitTargetCrossed(markMicros, trade)
              if (stopCrossed || targetCrossed) {
                const exitTag = stopCrossed ? 'stop' : 'target'
                const isFresh =
                  intradayAgeNanos(qTime, latestAtTime.event_at) <= millisecondsAsNanos(armProtocol.maximumQuoteAgeMs)
                if (isFresh) {
                  yield* closeOpenTradeAt(trade, qTime, markMicros, orders, executions, exitTag)
                  sawStopExit = true
                } else {
                  yield* closeOpenTradeAt(trade, qTime, null, orders, executions, exitTag)
                  sawWithdrawn = true
                }
                continue
              }
              sawUpdate = true
            }
            return { sawUpdate, sawWithdrawn, sawStopExit }
          })

        const finalizeWindowIfDrained = (
          window: PendingBasketWindow,
          decisions: ComparisonArmEvidence['sessions'][number]['decisions'][number][],
        ) => {
          if (window.admissionTimes.length > 0) return
          for (const candidate of window.admittedBySymbol.values()) {
            if (window.selectedSymbols.has(candidate.ctx.order.symbol)) continue
            decisions.push({
              decisionId: candidate.decisionId,
              opportunityKey: candidate.legOpportunityKey,
              armId: armReg.armId,
              protocolHash: armReg.policyMaterialHashes.protocolHash,
              action: 'NO_TRADE',
            })
          }
          const idx = pendingBasketWindows.indexOf(window)
          if (idx >= 0) pendingBasketWindows.splice(idx, 1)
        }

        const processBasketWindowAt = (
          window: PendingBasketWindow,
          admissionAt: string,
          initialVerified: VerifiedReboundObservation | undefined,
          calendarSession: { readonly openAt: string; readonly closeAt: string },
          sessionQuotesBySymbol: ReadonlyMap<string, readonly IntradayQuoteRow[]>,
          orders: ComparisonArmEvidence['sessions'][number]['orders'][number][],
          executions: ComparisonArmEvidence['sessions'][number]['executions'][number][],
          decisions: ComparisonArmEvidence['sessions'][number]['decisions'][number][],
          sessionOpeningEquityMicros: bigint,
          withdrawnOpenMark = false,
        ) =>
          Result.gen(function* () {
            if (hasUnpricedPosition || withdrawnOpenMark) {
              return { filledAny: false }
            }
            let filledAny = false
            const causalLookup = (symbol: string) => {
              if (window.rejectedBasketSymbols.has(symbol)) return undefined
              const candidate = window.admittedBySymbol.get(symbol)
              if (candidate === undefined) return undefined
              if (compareIntradayInstants(candidate.responseAvailableAt, admissionAt) > 0) return undefined
              return {
                request: candidate.request,
                rawResponse: candidate.rawResponse,
                requestHash: candidate.requestHash,
                responseHash: candidate.responseHash,
              }
            }
            const maxIterations = window.planResult.featureContexts.length
            for (let iteration = 0; iteration < maxIterations; iteration++) {
              const virtualTrades: OpenReplayTrade[] = [...openTrades]
              let deferredVirtualCashDelta = 0n
              for (const deferred of window.deferredVirtualEntries.values()) {
                virtualTrades.push(deferred.trade)
                deferredVirtualCashDelta += deferred.cashDelta
              }
              let basketVerified: VerifiedReboundObservation
              if (iteration === 0 && initialVerified !== undefined && window.deferredVirtualEntries.size === 0) {
                basketVerified = initialVerified
              } else {
                const rebound = yield* rebindObservationToArm(
                  window.observation,
                  armReg,
                  virtualTrades,
                  effectiveCashMicros() + deferredVirtualCashDelta,
                  sessionOpeningEquityMicros,
                  cumulativePeakEquityMicros,
                  sessionHighWaterEquityMicros,
                  sessionMaxDrawdownBpsFloor,
                  sessionDrawdownPriorDenial,
                  sessionHardHaltDrawdownBps,
                  [...sessionStoppedSidesByKey.values()],
                )
                basketVerified = rebound.verified
              }
              const capacity = entryCapacity(basketVerified, { featureFlags: OBSERVED_RANKING_FLAGS })
              if (capacity === null) break
              const filledThisWindowSet = new Set(window.filledThisWindow)
              const externallyHeldSymbols = new Set(
                openTrades.filter((trade) => !filledThisWindowSet.has(trade.symbol)).map((trade) => trade.symbol),
              )
              const effectivePlan =
                externallyHeldSymbols.size === 0
                  ? window.planResult
                  : {
                      ...window.planResult,
                      featureContexts: window.planResult.featureContexts.filter(
                        (ctx) => !externallyHeldSymbols.has(ctx.order.symbol),
                      ),
                    }
              const basketResult = yield* selectFundedXenonBasket(
                {
                  ...basketVerified,
                  ...(window.filledThisWindow.length > 0 ? { xenonFilledSymbols: [...window.filledThisWindow] } : {}),
                },
                capacity,
                effectivePlan,
                causalLookup,
                { featureFlags: OBSERVED_RANKING_FLAGS },
              ).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({
                      message: `Native basket selection failed for arm ${armReg.armId} on ${window.sessionDate}/${window.checkpointKey}`,
                      cause,
                    }),
                ),
              )
              const picked = basketResult.selected[0]
              if (picked === undefined) break
              const candidate = window.admittedBySymbol.get(picked.symbol)
              if (candidate === undefined || window.selectedSymbols.has(picked.symbol)) break

              if (
                candidate.explicitExecutedAt !== undefined &&
                compareIntradayInstants(candidate.explicitExecutedAt, admissionAt) < 0
              ) {
                return yield* fail(
                  `Retained response executedAt ${candidate.explicitExecutedAt} precedes causal basket admission time ${admissionAt} for arm ${armReg.armId} on ${window.sessionDate}/${window.checkpointKey}/${picked.symbol}`,
                )
              }
              const effectiveExecutedAt = candidate.explicitExecutedAt ?? admissionAt
              if (
                intradayAgeNanos(effectiveExecutedAt, window.decisionCutoffAt) >=
                millisecondsAsNanos(armProtocol.inferenceValidityMs)
              ) {
                return yield* fail(
                  `Retained response executedAt ${effectiveExecutedAt} exceeds inference validity window for arm ${armReg.armId} on ${window.sessionDate}/${window.checkpointKey}/${picked.symbol}`,
                )
              }
              if (
                candidate.explicitExecutedAt === undefined &&
                compareIntradayInstants(effectiveExecutedAt, candidate.responseAvailableAt) > 0 &&
                candidate.executionPriceObservedAt !== undefined
              ) {
                yield* validateExecutionPriceObservation({
                  pxObsAt: candidate.executionPriceObservedAt,
                  executedAt: effectiveExecutedAt,
                  decisionCutoffAt: window.decisionCutoffAt,
                  maxQuoteAgeMs: armProtocol.maximumQuoteAgeMs,
                  contextLabel: `arm ${armReg.armId} on ${window.sessionDate}/${window.checkpointKey}/${picked.symbol}`,
                })
              }

              const fundedMaxShares = BigInt(picked.exitPlan.maximumQuantityAtoms) / quantityScale
              const levels = picked.exitPlan.levels
              const stopPriceMicros =
                levels.stopPriceMicros !== undefined
                  ? BigInt(levels.stopPriceMicros)
                  : candidate.ctx.order.bracketMicros.stopPriceMicros
              const stopLimitPriceMicros =
                levels.stopLimitPriceMicros !== undefined
                  ? BigInt(levels.stopLimitPriceMicros)
                  : candidate.ctx.order.bracketMicros.stopLimitPriceMicros
              const profitLimitPriceMicros = BigInt(levels.profitLimitPriceMicros)
              const pendingEntry: PendingReplayEntry = {
                sessionDate: window.sessionDate,
                checkpointKey: window.checkpointKey,
                slotIndex: candidate.slotIndex,
                legOpportunityKey: candidate.legOpportunityKey,
                decisionId: candidate.decisionId,
                decisionCutoffAt: window.decisionCutoffAt,
                responseAvailableAt: candidate.responseAvailableAt,
                executedAt: effectiveExecutedAt,
                exitAt: window.exitAt,
                symbol: candidate.ctx.order.symbol,
                side: candidate.ctx.order.side,
                orderTag: candidate.ctx.order.tag,
                maxHoldMinutes: candidate.ctx.order.maxHoldMinutes,
                plannedNotionalMicros: candidate.ctx.order.notionalMicros,
                fundedMaxShares,
                observationRefEntryMicros: candidate.observationRefEntryMicros,
                stopPriceMicros,
                stopLimitPriceMicros,
                profitLimitPriceMicros,
                exitPriceMicros: candidate.exitPriceMicros,
                adverseExcursionMicros: window.adverseExcursionMicrosBySymbol?.[candidate.ctx.order.symbol],
                explicitRefEntryMicros: candidate.explicitRefEntryMicros,
                basePortfolio: window.basePortfolio,
                sourceWindow: window,
              }

              if (compareIntradayInstants(effectiveExecutedAt, admissionAt) === 0) {
                const isImmediateAtCutoff = compareIntradayInstants(effectiveExecutedAt, window.decisionCutoffAt) === 0
                const immediateRefEntryMicros = isImmediateAtCutoff
                  ? (candidate.explicitRefEntryMicros ?? candidate.observationRefEntryMicros)
                  : candidate.explicitRefEntryMicros
                const outcome = yield* executeAdmittedEntry(
                  { ...pendingEntry, explicitRefEntryMicros: immediateRefEntryMicros },
                  calendarSession,
                  sessionQuotesBySymbol,
                  orders,
                  executions,
                  decisions,
                  sessionOpeningEquityMicros,
                  false,
                )
                window.selectedSymbols.add(picked.symbol)
                if (!outcome.filled) {
                  window.rejectedBasketSymbols.add(picked.symbol)
                  continue
                }
                filledAny = true
                window.filledThisWindow.push(picked.symbol)
              } else {
                pendingEntries.push(pendingEntry)
                window.selectedSymbols.add(picked.symbol)
                window.filledThisWindow.push(picked.symbol)
                const virtualQtyAtoms = fundedMaxShares * quantityScale
                const virtualNotional = yield* notionalMicros(
                  virtualQtyAtoms,
                  candidate.observationRefEntryMicros,
                ).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({ message: 'Failed to compute virtual deferred notional', cause }),
                  ),
                )
                const cashDelta = candidate.ctx.order.side === 'LONG' ? -virtualNotional : virtualNotional
                window.deferredVirtualEntries.set(candidate.legOpportunityKey, {
                  cashDelta,
                  trade: {
                    sessionDate: window.sessionDate,
                    legOpportunityKey: candidate.legOpportunityKey,
                    symbol: candidate.ctx.order.symbol,
                    side: candidate.ctx.order.side,
                    quantityAtoms: virtualQtyAtoms,
                    entryPriceMicros: candidate.observationRefEntryMicros,
                    entryNotionalMicros: virtualNotional,
                    entryFeeDeltaMicros: 0n,
                    stopPriceMicros,
                    stopLimitPriceMicros,
                    profitLimitPriceMicros,
                    exitPriceMicros: candidate.exitPriceMicros,
                    enteredAt: effectiveExecutedAt,
                    exitAt: window.exitAt,
                    entryOrderId: `${armReg.armId}-${window.sessionDate}-${candidate.legOpportunityKey}-v-entry`,
                    stopOrderId: `${armReg.armId}-${window.sessionDate}-${candidate.legOpportunityKey}-v-stop`,
                    lastKnownMarkPriceMicros: candidate.observationRefEntryMicros,
                    lastAppliedMarkQuote: null,
                  },
                })
              }

              const hasRemaining = [...window.admittedBySymbol.values()].some(
                (entry) =>
                  !window.selectedSymbols.has(entry.ctx.order.symbol) &&
                  !window.rejectedBasketSymbols.has(entry.ctx.order.symbol) &&
                  compareIntradayInstants(entry.responseAvailableAt, admissionAt) <= 0,
              )
              if (!hasRemaining) break
            }
            return { filledAny }
          })

        const sessionEvidences: ComparisonArmEvidence['sessions'][number][] = []
        const slotKey = armSlotKey(armReg.armId)

        for (let sessionIndex = 0; sessionIndex < calendarSessions.length; sessionIndex++) {
          const calendarSession = calendarSessions[sessionIndex]
          const nextCalendarSession = calendarSessions[sessionIndex + 1]
          const sessionInput = replay.sessions[sessionIndex]
          if (calendarSession === undefined || sessionInput === undefined) {
            return yield* fail(`Replay session alignment failed at index ${sessionIndex}`)
          }
          const sessionDate = calendarSession.sessionDate
          const operatingCosts = sessionInput.operatingCosts[slotKey]
          if (operatingCosts === undefined) {
            return yield* fail(`Missing operating cost evidence for arm ${armReg.armId} on ${sessionDate}`)
          }
          // Apply prior-session delayed fees incurred at or before this session's open before recording
          // the new session baseline, keeping current-session same-clock fees separate.
          for (let i = pendingDelayedFees.length - 1; i >= 0; i--) {
            const fee = pendingDelayedFees[i]!
            if (compareIntradayInstants(fee.incurredAt, calendarSession.openAt) <= 0) {
              pendingDelayedFees.splice(i, 1)
              cumulativeAppliedDelayedFeesMicros += BigInt(fee.amountMicros)
            }
          }
          const delayedFees = sessionInput.delayedFees?.[slotKey] ?? []
          for (const fee of delayedFees) {
            if (fee.armId !== armReg.armId || fee.accountId !== armReg.accountId) {
              return yield* fail(`Wrong-arm delayed fee ${fee.feeEventId} in arm ${armReg.armId}`)
            }
            if (
              compareIntradayInstants(fee.incurredAt, calendarSession.openAt) < 0 ||
              compareIntradayInstants(fee.incurredAt, replay.asOf) > 0
            ) {
              return yield* fail(
                `Delayed fee ${fee.feeEventId} incurredAt ${fee.incurredAt} falls outside [${calendarSession.openAt}, ${replay.asOf}]`,
              )
            }
            if (seenDelayedFeeIds.has(fee.feeEventId)) {
              return yield* fail(`Duplicate delayed fee ${fee.feeEventId} in arm ${armReg.armId}`)
            }
            seenDelayedFeeIds.add(fee.feeEventId)
            pendingDelayedFees.push(fee)
          }

          const scheduledWork: ComparisonArmEvidence['sessions'][number]['scheduledWork'][number][] = []
          const attempts: ComparisonArmEvidence['sessions'][number]['attempts'][number][] = []
          const plans: ComparisonArmEvidence['sessions'][number]['plans'][number][] = []
          const judgments: ComparisonArmEvidence['sessions'][number]['judgments'][number][] = []
          const decisions: ComparisonArmEvidence['sessions'][number]['decisions'][number][] = []
          const orders: ComparisonArmEvidence['sessions'][number]['orders'][number][] = []
          const executions: ComparisonArmEvidence['sessions'][number]['executions'][number][] = []
          const inferenceCalls: ComparisonArmEvidence['sessions'][number]['inferenceCalls'][number][] = []

          const sessionOpeningPositionCount = ledger.positions.length
          const sessionOpeningHasUnpriced = hasUnpricedPosition
          const sessionOpeningEquityMicros = effectiveCashMicros() + sumOpenMarketValueMicros(openTrades)
          sessionHighWaterEquityMicros = sessionOpeningEquityMicros
          sessionMaxDrawdownBpsFloor = 0
          sessionDrawdownPriorDenial = false
          sessionClosedRoundTrips = []
          sessionUnpricedClosedSymbols = new Set<string>()
          sessionStoppedSidesByKey = new Map<string, SessionStoppedSide>()
          const marks: ComparisonArmEvidence['sessions'][number]['marks'][number][] = []
          pushEquityMark(
            marks,
            `${armReg.armId}-${sessionDate}-open`,
            calendarSession.openAt,
            sessionOpeningHasUnpriced,
          )

          const chronologicalCheckpoints = [...sessionInput.checkpoints].toSorted(
            (a, b) =>
              compareCodePoint(a.observation.observedAt, b.observation.observedAt) ||
              compareCodePoint(a.opportunityKey, b.opportunityKey),
          )
          const seenCheckpointKeys = new Set<string>()
          const sessionQuotesBySymbol = new Map<string, IntradayQuoteRow[]>()
          const seenQuotesByIdentity = new Map<
            string,
            { readonly normalized: IntradayQuote; readonly checkpointKey: string }
          >()
          for (const checkpoint of chronologicalCheckpoints) {
            if (seenCheckpointKeys.has(checkpoint.opportunityKey)) {
              return yield* fail(
                `Duplicate checkpoint opportunityKey ${checkpoint.opportunityKey} on ${sessionDate} in arm ${armReg.armId}`,
              )
            }
            seenCheckpointKeys.add(checkpoint.opportunityKey)
            const obsAt = checkpoint.observation.observedAt
            if (obsAt < calendarSession.openAt || obsAt > calendarSession.closeAt || obsAt > replay.asOf) {
              return yield* fail(
                `Checkpoint ${checkpoint.opportunityKey} observedAt ${obsAt} falls outside [${calendarSession.openAt}, ${calendarSession.closeAt}] or exceeds asOf ${replay.asOf}`,
              )
            }
            if (
              checkpoint.exitAt < obsAt ||
              checkpoint.exitAt > calendarSession.closeAt ||
              checkpoint.exitAt > replay.asOf
            ) {
              return yield* fail(
                `Checkpoint ${checkpoint.opportunityKey} exitAt ${checkpoint.exitAt} falls outside [${obsAt}, ${calendarSession.closeAt}] or exceeds asOf ${replay.asOf}`,
              )
            }
            const decodedQuotes = yield* decodeIntradayQuoteRows(checkpoint.observation.rows.quotes).pipe(
              Result.mapError(
                (cause) =>
                  new SystemAssessmentError({
                    message: `Failed to decode quote rows at ${obsAt} in arm ${armReg.armId}`,
                    cause,
                  }),
              ),
            )
            for (const q of decodedQuotes) {
              const normalized = yield* normalizeQuote(q).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({
                      message: `Failed to normalize quote row for ${q.symbol} at ${q.event_at} in arm ${armReg.armId}`,
                      cause,
                    }),
                ),
              )
              const idKey = quoteIdentityKey(normalized)
              const existing = seenQuotesByIdentity.get(idKey)
              if (existing !== undefined) {
                if (!quotesHaveIdenticalPayload(existing.normalized, normalized)) {
                  return yield* fail(
                    `Conflicting quote payload for ${normalized.symbol} at ${normalized.eventAt} (${normalized.sourceTopic}:${normalized.sourcePartition}:${normalized.sourceOffset}) on ${sessionDate} in arm ${armReg.armId} between checkpoints ${existing.checkpointKey} and ${checkpoint.opportunityKey}`,
                  )
                }
                continue
              }
              seenQuotesByIdentity.set(idKey, { normalized, checkpointKey: checkpoint.opportunityKey })
              const bucket = sessionQuotesBySymbol.get(q.symbol)
              if (bucket === undefined) sessionQuotesBySymbol.set(q.symbol, [q])
              else bucket.push(q)
            }
          }
          for (const bucket of sessionQuotesBySymbol.values()) {
            bucket.sort(compareQuoteRows)
          }

          let lastQuoteMarkCursor = calendarSession.openAt
          let lastQuoteMarkInclusive = true

          const emitQuoteMarksUpTo = (upToAt: string, inclusive: boolean) =>
            Result.gen(function* () {
              const isAfterCursor = (t: string): boolean => {
                const cmp = compareIntradayInstants(t, lastQuoteMarkCursor)
                return cmp > 0 || (cmp === 0 && !lastQuoteMarkInclusive)
              }
              const isBeforeTarget = (t: string): boolean => {
                const cmp = compareIntradayInstants(t, upToAt)
                return inclusive ? cmp <= 0 : cmp < 0
              }

              if (openTrades.length > 0 && !hasUnpricedPosition) {
                const timeByNanos = new Map<bigint, string>()
                for (const trade of openTrades) {
                  const symQuotes = sessionQuotesBySymbol.get(trade.symbol)
                  if (symQuotes === undefined) continue
                  for (const q of symQuotes) {
                    const obsAt = quoteObservableAt(q)
                    if (!isAfterCursor(obsAt) || !isBeforeTarget(obsAt)) continue
                    if (
                      compareIntradayInstants(q.event_at, trade.enteredAt) < 0 ||
                      compareIntradayInstants(obsAt, trade.enteredAt) <= 0
                    ) {
                      continue
                    }
                    const obsNanos = intradayInstantNanos(obsAt)
                    const prevTime = timeByNanos.get(obsNanos)
                    if (prevTime === undefined || obsAt.length < prevTime.length) {
                      timeByNanos.set(obsNanos, obsAt)
                    }
                  }
                }
                const orderedTimes = [...timeByNanos.entries()]
                  .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                  .map(([, time]) => time)
                for (const qTime of orderedTimes) {
                  const { sawUpdate, sawWithdrawn, sawStopExit } = yield* applyExactQuoteSnapshotAt(
                    qTime,
                    sessionQuotesBySymbol,
                    orders,
                    executions,
                  )
                  if (sawWithdrawn) {
                    pushEquityMark(marks, `${armReg.armId}-${sessionDate}-qmark-${qTime}-${marks.length}`, qTime, true)
                  } else if (sawUpdate || sawStopExit) {
                    pushEquityMark(marks, `${armReg.armId}-${sessionDate}-qmark-${qTime}-${marks.length}`, qTime)
                  }
                }
              }

              const cursorCmp = compareIntradayInstants(upToAt, lastQuoteMarkCursor)
              if (cursorCmp > 0) {
                lastQuoteMarkCursor = upToAt
                lastQuoteMarkInclusive = inclusive
              } else if (cursorCmp === 0 && inclusive) {
                lastQuoteMarkInclusive = true
              }
            })

          const flushScheduledEventsUpTo = (
            targetAt: string,
            options: {
              readonly includeExits: boolean
              readonly includePendingEntries: boolean
              readonly markQuotes?: boolean
              readonly feePredicate?: (fee: typeof DelayedFeeEvidenceSchema.Type) => boolean
            },
          ) =>
            Result.gen(function* () {
              const markQuotes = options.markQuotes ?? true
              const feeEligible = (fee: typeof DelayedFeeEvidenceSchema.Type): boolean =>
                options.feePredicate !== undefined
                  ? options.feePredicate(fee)
                  : compareIntradayInstants(fee.incurredAt, targetAt) <= 0

              while (true) {
                let eventTime: string | undefined
                if (options.includeExits) {
                  for (const trade of openTrades) {
                    if (trade.exitAt <= targetAt && (eventTime === undefined || trade.exitAt < eventTime)) {
                      eventTime = trade.exitAt
                    }
                  }
                }
                for (const fee of pendingDelayedFees) {
                  if (
                    feeEligible(fee) &&
                    (eventTime === undefined || compareIntradayInstants(fee.incurredAt, eventTime) < 0)
                  ) {
                    eventTime = fee.incurredAt
                  }
                }
                if (options.includePendingEntries) {
                  for (const entry of pendingEntries) {
                    if (entry.executedAt <= targetAt && (eventTime === undefined || entry.executedAt < eventTime)) {
                      eventTime = entry.executedAt
                    }
                  }
                  for (const window of pendingBasketWindows) {
                    const nextAt = window.admissionTimes[0]
                    if (
                      nextAt !== undefined &&
                      compareIntradayInstants(nextAt, targetAt) <= 0 &&
                      (eventTime === undefined || compareIntradayInstants(nextAt, eventTime) < 0)
                    ) {
                      eventTime = nextAt
                    }
                  }
                }
                if (eventTime === undefined) break

                if (markQuotes) {
                  yield* emitQuoteMarksUpTo(eventTime, false)
                }

                // Phase 1: exits at eventTime free symbols and capital before same-clock entries.
                const exitsAtTime = options.includeExits
                  ? openTrades
                      .filter((trade) => trade.exitAt === eventTime)
                      .toSorted((a, b) => compareCodePoint(a.stopOrderId, b.stopOrderId))
                  : []
                let didExitOrFee = false
                for (const trade of exitsAtTime) {
                  didExitOrFee = true
                  yield* closeOpenTradeAt(trade, trade.exitAt, trade.exitPriceMicros, orders, executions, 'exit')
                }

                // Phase 2: delayed fees incurred at eventTime.
                const feesAtTime = pendingDelayedFees
                  .filter((fee) => compareIntradayInstants(fee.incurredAt, eventTime) === 0 && feeEligible(fee))
                  .toSorted((a, b) => compareCodePoint(a.feeEventId, b.feeEventId))
                for (const fee of feesAtTime) {
                  didExitOrFee = true
                  const feeIdx = pendingDelayedFees.indexOf(fee)
                  if (feeIdx >= 0) pendingDelayedFees.splice(feeIdx, 1)
                  cumulativeAppliedDelayedFeesMicros += BigInt(fee.amountMicros)
                }

                let withdrawnOpenMarkAtEventTime = false
                if (didExitOrFee) {
                  let forceMissing = false
                  if (markQuotes && openTrades.length > 0 && !hasUnpricedPosition) {
                    const { sawWithdrawn } = yield* applyExactQuoteSnapshotAt(
                      eventTime,
                      sessionQuotesBySymbol,
                      orders,
                      executions,
                    )
                    forceMissing = sawWithdrawn
                  }
                  withdrawnOpenMarkAtEventTime = forceMissing
                  pushEquityMark(
                    marks,
                    `${armReg.armId}-${sessionDate}-evt-${eventTime}-${marks.length}`,
                    eventTime,
                    forceMissing,
                  )
                }

                // Phase 3: deferred entries and causal basket admissions at eventTime.
                const entriesAtTime = options.includePendingEntries
                  ? pendingEntries
                      .filter((entry) => entry.executedAt === eventTime)
                      .toSorted(
                        (a, b) =>
                          compareCodePoint(a.decisionCutoffAt, b.decisionCutoffAt) ||
                          compareCodePoint(a.checkpointKey, b.checkpointKey) ||
                          a.slotIndex - b.slotIndex ||
                          compareCodePoint(a.legOpportunityKey, b.legOpportunityKey),
                      )
                  : []
                const windowsAtTime = options.includePendingEntries
                  ? pendingBasketWindows
                      .filter(
                        (window) =>
                          window.admissionTimes[0] !== undefined &&
                          compareIntradayInstants(window.admissionTimes[0], eventTime) === 0,
                      )
                      .toSorted(
                        (a, b) =>
                          compareIntradayInstants(a.decisionCutoffAt, b.decisionCutoffAt) ||
                          compareCodePoint(a.checkpointKey, b.checkpointKey),
                      )
                  : []
                if (
                  !didExitOrFee &&
                  (entriesAtTime.length > 0 || windowsAtTime.length > 0) &&
                  markQuotes &&
                  openTrades.length > 0 &&
                  !hasUnpricedPosition
                ) {
                  const { sawUpdate, sawWithdrawn, sawStopExit } = yield* applyExactQuoteSnapshotAt(
                    eventTime,
                    sessionQuotesBySymbol,
                    orders,
                    executions,
                  )
                  if (sawWithdrawn) {
                    withdrawnOpenMarkAtEventTime = true
                    pushEquityMark(
                      marks,
                      `${armReg.armId}-${sessionDate}-pre-entry-${eventTime}-${marks.length}`,
                      eventTime,
                      true,
                    )
                  } else if (sawUpdate || sawStopExit) {
                    pushEquityMark(
                      marks,
                      `${armReg.armId}-${sessionDate}-pre-entry-${eventTime}-${marks.length}`,
                      eventTime,
                    )
                  }
                }
                let filledAtEventTime = false
                for (const entry of entriesAtTime) {
                  const entryIdx = pendingEntries.indexOf(entry)
                  if (entryIdx >= 0) pendingEntries.splice(entryIdx, 1)
                  entry.sourceWindow?.deferredVirtualEntries.delete(entry.legOpportunityKey)
                  const outcome = yield* executeAdmittedEntry(
                    entry,
                    calendarSession,
                    sessionQuotesBySymbol,
                    orders,
                    executions,
                    decisions,
                    sessionOpeningEquityMicros,
                    withdrawnOpenMarkAtEventTime,
                  )
                  if (!outcome.filled && entry.sourceWindow !== undefined) {
                    const filledIdx = entry.sourceWindow.filledThisWindow.indexOf(entry.symbol)
                    if (filledIdx >= 0) entry.sourceWindow.filledThisWindow.splice(filledIdx, 1)
                    entry.sourceWindow.rejectedBasketSymbols.add(entry.symbol)
                  }
                  if (outcome.filled) filledAtEventTime = true
                }
                for (const window of windowsAtTime) {
                  window.admissionTimes.shift()
                  const res = yield* processBasketWindowAt(
                    window,
                    eventTime,
                    undefined,
                    calendarSession,
                    sessionQuotesBySymbol,
                    orders,
                    executions,
                    decisions,
                    sessionOpeningEquityMicros,
                    withdrawnOpenMarkAtEventTime,
                  )
                  if (res.filledAny) filledAtEventTime = true
                  finalizeWindowIfDrained(window, decisions)
                }
                if (filledAtEventTime) {
                  pushEquityMark(
                    marks,
                    `${armReg.armId}-${sessionDate}-post-entry-${eventTime}-${marks.length}`,
                    eventTime,
                  )
                }
              }
            })

          for (const checkpoint of chronologicalCheckpoints) {
            const decisionCutoffAt = checkpoint.observation.observedAt
            yield* flushScheduledEventsUpTo(decisionCutoffAt, {
              includeExits: true,
              includePendingEntries: true,
            })
            yield* emitQuoteMarksUpTo(decisionCutoffAt, false)

            const workId = `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-work`
            scheduledWork.push({ workId, completedOnTime: true })
            attempts.push({ attemptId: `${workId}-attempt`, workId, succeeded: true })

            if (hasUnpricedPosition) {
              pushEquityMark(
                marks,
                `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-checkpoint`,
                decisionCutoffAt,
                true,
              )
              lastQuoteMarkCursor = decisionCutoffAt
              lastQuoteMarkInclusive = true
              continue
            }

            if (openTrades.length > 0) {
              let checkpointMarkMissing = false
              const checkpointTrades = [...openTrades].toSorted((a, b) =>
                compareCodePoint(a.stopOrderId, b.stopOrderId),
              )
              for (const trade of checkpointTrades) {
                const latestQuoteForSym = findFreshCausalQuote(
                  sessionQuotesBySymbol.get(trade.symbol),
                  decisionCutoffAt,
                  armProtocol.maximumQuoteAgeMs,
                )
                const markNumber =
                  latestQuoteForSym === undefined ? null : quoteMarkPriceNumber(latestQuoteForSym, trade.side)
                if (markNumber === null) {
                  checkpointMarkMissing = true
                  break
                }
                const markMicros = yield* numberToMicros(markNumber, `mark quote for ${trade.symbol}`).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({ message: 'Failed to convert open position mark quote', cause }),
                  ),
                )
                if (markMicros <= 0n) {
                  checkpointMarkMissing = true
                  break
                }
                if (
                  latestQuoteForSym !== undefined &&
                  (trade.lastAppliedMarkQuote === null ||
                    compareQuoteRows(latestQuoteForSym, trade.lastAppliedMarkQuote) >= 0)
                ) {
                  trade.lastKnownMarkPriceMicros = markMicros
                  trade.lastAppliedMarkQuote = latestQuoteForSym
                  const stopCrossed = jevProtectiveStopCrossed(markMicros, {
                    stopPriceMicros: trade.stopPriceMicros.toString(),
                    ...(trade.side === 'SHORT' ? { positionSide: 'SHORT' as const } : {}),
                  })
                  const targetCrossed = !stopCrossed && profitTargetCrossed(markMicros, trade)
                  if (stopCrossed || targetCrossed) {
                    yield* closeOpenTradeAt(
                      trade,
                      decisionCutoffAt,
                      markMicros,
                      orders,
                      executions,
                      stopCrossed ? 'stop' : 'target',
                    )
                  }
                }
              }
              if (checkpointMarkMissing) {
                pushEquityMark(
                  marks,
                  `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-checkpoint`,
                  decisionCutoffAt,
                  true,
                )
                lastQuoteMarkCursor = decisionCutoffAt
                lastQuoteMarkInclusive = true
                continue
              }
            }

            const currentSessionStoppedSides = [...sessionStoppedSidesByKey.values()]
            let rebound: RebindObservationResult = yield* rebindObservationToArm(
              checkpoint.observation,
              armReg,
              openTrades,
              effectiveCashMicros(),
              sessionOpeningEquityMicros,
              cumulativePeakEquityMicros,
              sessionHighWaterEquityMicros,
              sessionMaxDrawdownBpsFloor,
              sessionDrawdownPriorDenial,
              sessionHardHaltDrawdownBps,
              currentSessionStoppedSides,
            )
            cumulativePeakEquityMicros = rebound.nextCumulativePeak
            sessionHighWaterEquityMicros = rebound.nextSessionHighWater
            sessionMaxDrawdownBpsFloor = rebound.nextSessionMaxDrawdownBpsFloor
            sessionDrawdownPriorDenial = rebound.nextSessionDrawdownPriorDenial
            let verified = rebound.verified
            marks.push({
              markId: `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-checkpoint`,
              at: decisionCutoffAt,
              equityMicros: rebound.isolatedEquity.toString(),
            })
            lastQuoteMarkCursor = decisionCutoffAt
            lastQuoteMarkInclusive = true

            const buildSessionReentryOptions = () => {
              const priorClosedRoundTrips = sessionClosedRoundTrips.filter(
                (trip) => trip.closedAt !== undefined && compareIntradayInstants(trip.closedAt, decisionCutoffAt) < 0,
              )
              const sameClockClosedSymbols = sessionClosedRoundTrips
                .filter(
                  (trip) =>
                    trip.closedAt !== undefined && compareIntradayInstants(trip.closedAt, decisionCutoffAt) >= 0,
                )
                .map((trip) => trip.symbol)
              const sessionIncompleteSymbols = [
                ...new Set([...sessionUnpricedClosedSymbols, ...sameClockClosedSymbols]),
              ].toSorted(compareCodePoint)
              return {
                sessionClosedRoundTrips: priorClosedRoundTrips,
                ...(sessionIncompleteSymbols.length > 0 ? { sessionIncompleteSymbols } : {}),
              }
            }

            const evaluateCheckpointPlan = (obs: VerifiedReboundObservation) =>
              Result.gen(function* () {
                const sessionReentryOptions = buildSessionReentryOptions()
                const signalOptions = yield* resolveXenonV59LiveSignalOptions(
                  obs,
                  undefined,
                  { featureFlags: OBSERVED_RANKING_FLAGS, ...sessionReentryOptions },
                  'verified',
                ).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({
                        message: `Failed to resolve Xenon signal options for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}`,
                        cause,
                      }),
                  ),
                )
                return yield* evaluateXenonPlanWithFullBasket(obs, {
                  ...signalOptions,
                  ...sessionReentryOptions,
                  featureFlags: OBSERVED_RANKING_FLAGS,
                  ...(isTreatmentSelectionArm
                    ? {
                        rollingSlotAlternative: {
                          servingAccountId,
                          researchAccountId: armReg.accountId,
                          questionPolicyHash: armReg.policyMaterialHashes.promptsHash,
                          maxPaidRequestsPerOpportunity: frozenMaxPaid,
                        },
                      }
                    : {}),
                }).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({
                        message: `Xenon planning failed for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}`,
                        cause,
                      }),
                  ),
                )
              })

            let planResult = yield* evaluateCheckpointPlan(verified)
            let rebalanceIncomplete = false
            const maxRebalancePasses = openTrades.length + 1
            for (let rebalancePass = 0; rebalancePass < maxRebalancePasses; rebalancePass++) {
              const rebalanceDrops = planResult.fullOriginatingOrders
                .filter((order) => order.action === 'EXIT' && order.tag === 'F3_W1B_DROP')
                .toSorted((a, b) => compareCodePoint(a.symbol, b.symbol))
              if (rebalanceDrops.length === 0) break
              if (rebalancePass === maxRebalancePasses - 1) {
                return yield* fail(
                  `Arm ${armReg.armId} did not converge after executing W1B rebalance exits on ${sessionDate}/${checkpoint.opportunityKey}`,
                )
              }
              for (const dropOrder of rebalanceDrops) {
                const dropTrade = openTrades.find((trade) => trade.symbol === dropOrder.symbol)
                if (dropTrade === undefined) {
                  return yield* fail(
                    `Arm ${armReg.armId} planned W1B rebalance exit for non-open symbol ${dropOrder.symbol} on ${sessionDate}/${checkpoint.opportunityKey}`,
                  )
                }
                const rebalanceQuote = findFreshCausalQuote(
                  sessionQuotesBySymbol.get(dropTrade.symbol),
                  decisionCutoffAt,
                  armProtocol.maximumQuoteAgeMs,
                )
                const rebalancePriceNumber =
                  rebalanceQuote === undefined ? null : quoteMarkPriceNumber(rebalanceQuote, dropTrade.side)
                if (rebalancePriceNumber === null) {
                  yield* closeOpenTradeAt(dropTrade, decisionCutoffAt, null, orders, executions, 'rebalance')
                  rebalanceIncomplete = true
                  continue
                }
                const rebalancePriceMicros = yield* numberToMicros(
                  rebalancePriceNumber,
                  `rebalance quote for ${dropTrade.symbol}`,
                ).pipe(
                  Result.mapError(
                    (cause) =>
                      new SystemAssessmentError({ message: 'Failed to convert W1B rebalance exit quote', cause }),
                  ),
                )
                if (rebalancePriceMicros <= 0n) {
                  yield* closeOpenTradeAt(dropTrade, decisionCutoffAt, null, orders, executions, 'rebalance')
                  rebalanceIncomplete = true
                  continue
                }
                yield* closeOpenTradeAt(
                  dropTrade,
                  decisionCutoffAt,
                  rebalancePriceMicros,
                  orders,
                  executions,
                  'rebalance',
                )
              }
              if (rebalanceIncomplete) {
                pushEquityMark(
                  marks,
                  `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-post-rebalance`,
                  decisionCutoffAt,
                  true,
                )
                break
              }
              rebound = yield* rebindObservationToArm(
                checkpoint.observation,
                armReg,
                openTrades,
                effectiveCashMicros(),
                sessionOpeningEquityMicros,
                cumulativePeakEquityMicros,
                sessionHighWaterEquityMicros,
                sessionMaxDrawdownBpsFloor,
                sessionDrawdownPriorDenial,
                sessionHardHaltDrawdownBps,
                currentSessionStoppedSides,
              )
              cumulativePeakEquityMicros = rebound.nextCumulativePeak
              sessionHighWaterEquityMicros = rebound.nextSessionHighWater
              sessionMaxDrawdownBpsFloor = rebound.nextSessionMaxDrawdownBpsFloor
              sessionDrawdownPriorDenial = rebound.nextSessionDrawdownPriorDenial
              verified = rebound.verified
              marks.push({
                markId: `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-post-rebalance-${rebalancePass}`,
                at: decisionCutoffAt,
                equityMicros: rebound.isolatedEquity.toString(),
              })
              planResult = yield* evaluateCheckpointPlan(verified)
            }
            if (rebalanceIncomplete) {
              continue
            }

            if (planResult.featureContexts.length > frozenMaxPaid) {
              return yield* fail(
                `Arm ${armReg.armId} planned ${planResult.featureContexts.length} Jev requests exceeding frozen limit ${frozenMaxPaid} for ${checkpoint.opportunityKey}`,
              )
            }

            const planId = `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-plan`
            const manifest = verified.snapshot.manifest
            const regularSession = isContinuousMarket(manifest.calendar)
              ? undefined
              : regularEquitySessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
            const outsideWindow =
              regularSession === undefined
                ? true
                : originatingXenonDecisionMinute(
                    (Date.parse(manifest.rangeEndAt) - Date.parse(regularSession.openAt)) / 60_000 - 1,
                    2,
                    armProtocol,
                    (Date.parse(regularSession.closeAt) - Date.parse(regularSession.openAt)) / 60_000,
                  ) === null
            const heldSymbols = new Set(openTrades.map((trade) => trade.symbol))
            const requestedSymbols = new Set(planResult.featureContexts.map((ctx) => ctx.order.symbol))
            const symbolChecks = buildSymbolChecks(
              planId,
              armProtocol.candidateSymbols,
              manifest.candidateExclusions ?? [],
              planResult.selectionExclusions ?? [],
              heldSymbols,
              requestedSymbols,
              outsideWindow,
              planResult.featureContexts.length > 0,
            )
            plans.push({
              planId,
              opportunityKey: checkpoint.opportunityKey,
              maxPaidRequestsPerOpportunity: frozenMaxPaid,
              symbolChecks,
              ...(planResult.rollingSlotSelection === undefined
                ? {}
                : { slotSelection: planResult.rollingSlotSelection }),
            })

            const evidenceCutoffAt = manifest.rangeEndAt <= decisionCutoffAt ? manifest.rangeEndAt : decisionCutoffAt
            let enteredAtCheckpoint = false

            const admittedBySymbol = new Map<string, AdmittedBasketCandidate>()
            const inferenceValidityNanos = millisecondsAsNanos(armProtocol.inferenceValidityMs)

            // Phase A: serialize requests, validate retained responses/receipts, emit judgments & per-leg vetoes.
            for (let slotIndex = 0; slotIndex < planResult.featureContexts.length; slotIndex++) {
              const ctx = planResult.featureContexts[slotIndex]
              if (ctx === undefined) continue
              const legOpportunityKey = `${checkpoint.opportunityKey}#slot-${slotIndex}`
              const entryInput = yield* xenonV59RequestFromObservation(verified, ctx, {
                companionContexts: planResult.featureContexts,
                featureFlags: OBSERVED_RANKING_FLAGS,
              }).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({
                      message: `Failed to build Xenon entry input for ${ctx.order.symbol} in arm ${armReg.armId}`,
                      cause,
                    }),
                ),
              )
              const built = yield* buildV59XenonJevRequestFromEntryInput(entryInput.input).pipe(
                Result.mapError(
                  (cause) =>
                    new SystemAssessmentError({
                      message: `Failed to serialize Xenon Jev request for ${ctx.order.symbol} in arm ${armReg.armId}`,
                      cause,
                    }),
                ),
              )
              const questionsHash = yield* canonicalHashV1Result(built.jevRequest.questions).pipe(
                Result.mapError(
                  (cause) => new SystemAssessmentError({ message: 'Failed to hash Jev questions', cause }),
                ),
              )
              const stateHash = yield* canonicalHashV1Result(built.jevRequest.state).pipe(
                Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash Jev state', cause })),
              )
              const imageReferences = Object.keys(built.jevRequest.assets).toSorted(compareCodePoint)
              const judgmentId = `${armReg.armId}-${sessionDate}-${legOpportunityKey}-j`
              const decisionId = `${armReg.armId}-${sessionDate}-${legOpportunityKey}-d`
              const retainedEntry = retainedByKey.get(
                responseLookupKey(
                  armReg.armId,
                  sessionDate,
                  checkpoint.opportunityKey,
                  ctx.order.symbol,
                  ctx.order.side,
                ),
              )?.entry

              if (retainedEntry === undefined) {
                judgments.push({
                  judgmentId,
                  opportunityKey: legOpportunityKey,
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  requestHash: built.jevRequestHash,
                  questionsHash,
                  stateHash,
                  imageReferences,
                  decisionCutoffAt,
                  evidenceCutoffAt,
                  receiptArmId: null,
                  receiptRequestHash: null,
                  receiptHash: null,
                  decisionOutcome: 'PASS',
                })
                decisions.push({
                  decisionId,
                  opportunityKey: legOpportunityKey,
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  action: 'NO_TRADE',
                })
                continue
              }

              if (retainedEntry.response.model !== armProtocol.model) {
                return yield* fail(
                  `Retained response model ${retainedEntry.response.model} differs from arm ${armReg.armId} frozen model ${armProtocol.model} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                )
              }
              if (
                retainedEntry.startedAt < decisionCutoffAt ||
                retainedEntry.startedAt > checkpoint.exitAt ||
                retainedEntry.startedAt > calendarSession.closeAt ||
                retainedEntry.startedAt > replay.asOf
              ) {
                return yield* fail(
                  `Retained response startedAt ${retainedEntry.startedAt} falls outside [${decisionCutoffAt}, ${checkpoint.exitAt}] for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                )
              }
              if (
                retainedEntry.completedAt !== undefined &&
                (retainedEntry.completedAt < retainedEntry.startedAt ||
                  retainedEntry.completedAt > checkpoint.exitAt ||
                  retainedEntry.completedAt > calendarSession.closeAt ||
                  retainedEntry.completedAt > replay.asOf)
              ) {
                return yield* fail(
                  `Retained response completedAt ${retainedEntry.completedAt} falls outside [${retainedEntry.startedAt}, ${checkpoint.exitAt}] for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                )
              }
              const responseAvailableAt = retainedEntry.completedAt ?? retainedEntry.startedAt
              if (
                retainedEntry.executedAt !== undefined &&
                (retainedEntry.executedAt < responseAvailableAt ||
                  retainedEntry.executedAt > checkpoint.exitAt ||
                  retainedEntry.executedAt > calendarSession.closeAt ||
                  retainedEntry.executedAt > replay.asOf)
              ) {
                return yield* fail(
                  `Retained response executedAt ${retainedEntry.executedAt} falls outside [${responseAvailableAt}, ${checkpoint.exitAt}] for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                )
              }
              const effectiveExecutedAt = retainedEntry.executedAt ?? responseAvailableAt
              if (
                (retainedEntry.executionPriceMicros !== undefined) !==
                (retainedEntry.executionPriceObservedAt !== undefined)
              ) {
                return yield* fail(
                  `Retained response executionPriceMicros and executionPriceObservedAt must both be provided or both omitted for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                )
              }
              if (retainedEntry.executionPriceObservedAt !== undefined) {
                yield* validateExecutionPriceObservation({
                  pxObsAt: retainedEntry.executionPriceObservedAt,
                  executedAt: effectiveExecutedAt,
                  decisionCutoffAt,
                  maxQuoteAgeMs: armProtocol.maximumQuoteAgeMs,
                  contextLabel: `arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                })
              }
              if (retainedEntry.requestHash !== undefined && retainedEntry.requestHash !== built.jevRequestHash) {
                return yield* fail(
                  `Retained response requestHash mismatch for arm ${armReg.armId} ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                )
              }

              const responseHash = yield* canonicalHashV1Result(retainedEntry.response).pipe(
                Result.mapError(
                  (cause) => new SystemAssessmentError({ message: 'Failed to hash retained Jev response', cause }),
                ),
              )
              let receiptDigest: string
              if (retainedEntry.receiptHash !== undefined) {
                const verifiedReceipt = yield* verifyJudgmentReceiptArtifact({
                  receiptHash: retainedEntry.receiptHash,
                  artifacts,
                  expected: {
                    armId: armReg.armId,
                    protocolHash: armReg.policyMaterialHashes.protocolHash,
                    requestHash: built.jevRequestHash,
                    responseHash,
                    opportunityKey: legOpportunityKey,
                    judgmentId,
                  },
                })
                if (verifiedReceipt.status === 'MISSING') {
                  return yield* fail(
                    `Missing retained receipt artifact ${retainedEntry.receiptHash} for arm ${armReg.armId} on ${sessionDate}/${checkpoint.opportunityKey}/${ctx.order.symbol}`,
                  )
                }
                receiptDigest = retainedEntry.receiptHash
              } else {
                const receiptPayload = {
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  requestHash: built.jevRequestHash,
                  responseHash,
                  opportunityKey: legOpportunityKey,
                  judgmentId,
                }
                const receiptBytes = new TextEncoder().encode(JSON.stringify(receiptPayload))
                receiptDigest = sha256(receiptBytes)
                combinedArtifacts.set(receiptDigest, receiptBytes)
              }

              inferenceCalls.push({
                callId: `${armReg.armId}-${sessionDate}-${legOpportunityKey}-call`,
                opportunityKey: legOpportunityKey,
                armId: armReg.armId,
                accountId: armReg.accountId,
                protocolHash: armReg.policyMaterialHashes.protocolHash,
                requestHash: built.jevRequestHash,
                provider: 'typesafe',
                model: retainedEntry.response.model,
                startedAt: retainedEntry.startedAt,
                ...(retainedEntry.completedAt === undefined ? {} : { completedAt: retainedEntry.completedAt }),
                inputTokens: retainedEntry.response.usage.input_tokens,
                outputTokens: retainedEntry.response.usage.output_tokens,
                paid: retainedEntry.paid ?? true,
              })

              const isExpired =
                intradayAgeNanos(responseAvailableAt, decisionCutoffAt) >= inferenceValidityNanos ||
                (retainedEntry.executedAt !== undefined &&
                  intradayAgeNanos(retainedEntry.executedAt, decisionCutoffAt) >= inferenceValidityNanos)
              if (isExpired) {
                judgments.push({
                  judgmentId,
                  opportunityKey: legOpportunityKey,
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  requestHash: built.jevRequestHash,
                  responseHash,
                  questionsHash,
                  stateHash,
                  imageReferences,
                  decisionCutoffAt,
                  evidenceCutoffAt,
                  receiptArmId: armReg.armId,
                  receiptRequestHash: built.jevRequestHash,
                  receiptHash: receiptDigest,
                  decisionOutcome: 'PASS',
                })
                decisions.push({
                  decisionId,
                  opportunityKey: legOpportunityKey,
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  action: 'NO_TRADE',
                })
                continue
              }

              const filterDecision = evaluateV59XenonJevFilter({
                admission: resolveV59XenonAdmissionMode({ protocol: armProtocol, tag: ctx.order.tag }),
                protocol: armProtocol,
                request: built.jevRequest,
                rawResponse: retainedEntry.response,
                symbol: ctx.order.symbol,
                tag: ctx.order.tag,
                side: ctx.order.side,
              })

              if (!filterDecision.admitted) {
                judgments.push({
                  judgmentId,
                  opportunityKey: legOpportunityKey,
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  requestHash: built.jevRequestHash,
                  responseHash,
                  questionsHash,
                  stateHash,
                  imageReferences,
                  decisionCutoffAt,
                  evidenceCutoffAt,
                  receiptArmId: armReg.armId,
                  receiptRequestHash: built.jevRequestHash,
                  receiptHash: receiptDigest,
                  decisionOutcome: filterDecision.rejectionReason === 'RED_FLAG_VETO' ? 'VETO' : 'PASS',
                })
                decisions.push({
                  decisionId,
                  opportunityKey: legOpportunityKey,
                  armId: armReg.armId,
                  protocolHash: armReg.policyMaterialHashes.protocolHash,
                  action: 'NO_TRADE',
                })
                continue
              }

              judgments.push({
                judgmentId,
                opportunityKey: legOpportunityKey,
                armId: armReg.armId,
                protocolHash: armReg.policyMaterialHashes.protocolHash,
                requestHash: built.jevRequestHash,
                responseHash,
                questionsHash,
                stateHash,
                imageReferences,
                decisionCutoffAt,
                evidenceCutoffAt,
                receiptArmId: armReg.armId,
                receiptRequestHash: built.jevRequestHash,
                receiptHash: receiptDigest,
                decisionOutcome: ctx.order.side === 'LONG' ? 'ENTER_LONG' : 'ENTER_SHORT',
              })

              const exitPriceRaw = checkpoint.exitPricesMicros[ctx.order.symbol]
              const exitPriceMicros = exitPriceRaw === undefined ? null : BigInt(exitPriceRaw)
              const obsQuote = verified.snapshot.latestQuotes[ctx.order.symbol]
              if (obsQuote === undefined) {
                return yield* fail(`Missing quote for admitted symbol ${ctx.order.symbol} in arm ${armReg.armId}`)
              }
              const obsRefEntryNumber = ctx.order.side === 'LONG' ? obsQuote.askPrice : obsQuote.bidPrice
              const obsRefEntrySize = ctx.order.side === 'LONG' ? obsQuote.askSize : obsQuote.bidSize
              if (!(obsRefEntryNumber > 0 && obsRefEntrySize > 0)) {
                return yield* fail(
                  `Withdrawn executable quote for admitted symbol ${ctx.order.symbol} in arm ${armReg.armId}`,
                )
              }
              const observationRefEntryMicros = yield* numberToMicros(
                obsRefEntryNumber,
                `quote for ${ctx.order.symbol}`,
              ).pipe(
                Result.mapError(
                  (cause) => new SystemAssessmentError({ message: 'Failed to convert entry quote price', cause }),
                ),
              )
              if (observationRefEntryMicros <= 0n) {
                return yield* fail(
                  `Non-positive executable quote price for admitted symbol ${ctx.order.symbol} in arm ${armReg.armId}`,
                )
              }
              const explicitRefEntryMicros =
                retainedEntry.executionPriceMicros === undefined
                  ? undefined
                  : BigInt(retainedEntry.executionPriceMicros)
              admittedBySymbol.set(ctx.order.symbol, {
                ctx,
                slotIndex,
                legOpportunityKey,
                decisionId,
                request: built.jevRequest,
                rawResponse: retainedEntry.response,
                requestHash: built.jevRequestHash,
                responseHash,
                responseAvailableAt,
                explicitExecutedAt: retainedEntry.executedAt,
                observationRefEntryMicros,
                explicitRefEntryMicros,
                executionPriceObservedAt: retainedEntry.executionPriceObservedAt,
                exitPriceMicros,
              })
            }

            // Phase B: admit basket legs causally at each distinct responseAvailableAt timestamp.
            if (admittedBySymbol.size > 0) {
              const checkpointBasePortfolio = checkpoint.observation.portfolio
              if (checkpointBasePortfolio.purpose !== JevPurpose.Entry) {
                return yield* fail(`Arm ${armReg.armId} replay observation must have purpose ENTRY`)
              }
              const admissionTimesByNanos = new Map<bigint, string>()
              for (const candidate of admittedBySymbol.values()) {
                const nanos = intradayInstantNanos(candidate.responseAvailableAt)
                if (!admissionTimesByNanos.has(nanos)) {
                  admissionTimesByNanos.set(nanos, candidate.responseAvailableAt)
                }
              }
              const admissionTimes = [...admissionTimesByNanos.entries()]
                .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([, at]) => at)
              const window: PendingBasketWindow = {
                sessionDate,
                checkpointKey: checkpoint.opportunityKey,
                decisionCutoffAt,
                exitAt: checkpoint.exitAt,
                observation: checkpoint.observation,
                basePortfolio: checkpointBasePortfolio,
                planResult,
                adverseExcursionMicrosBySymbol: checkpoint.adverseExcursionMicrosBySymbol,
                admittedBySymbol,
                admissionTimes,
                filledThisWindow: [],
                selectedSymbols: new Set<string>(),
                rejectedBasketSymbols: new Set<string>(),
                deferredVirtualEntries: new Map(),
              }
              if (
                window.admissionTimes[0] !== undefined &&
                compareIntradayInstants(window.admissionTimes[0], decisionCutoffAt) === 0
              ) {
                window.admissionTimes.shift()
                const res = yield* processBasketWindowAt(
                  window,
                  decisionCutoffAt,
                  verified,
                  calendarSession,
                  sessionQuotesBySymbol,
                  orders,
                  executions,
                  decisions,
                  sessionOpeningEquityMicros,
                  false,
                )
                if (res.filledAny) enteredAtCheckpoint = true
              }
              if (window.admissionTimes.length > 0) {
                pendingBasketWindows.push(window)
              } else {
                finalizeWindowIfDrained(window, decisions)
              }
            }

            if (enteredAtCheckpoint) {
              pushEquityMark(
                marks,
                `${armReg.armId}-${sessionDate}-${checkpoint.opportunityKey}-post-entry`,
                decisionCutoffAt,
              )
              yield* flushScheduledEventsUpTo(decisionCutoffAt, {
                includeExits: true,
                includePendingEntries: true,
              })
            }
          }

          yield* flushScheduledEventsUpTo(calendarSession.closeAt, {
            includeExits: true,
            includePendingEntries: true,
          })
          yield* emitQuoteMarksUpTo(calendarSession.closeAt, true)
          pushEquityMark(marks, `${armReg.armId}-${sessionDate}-close`, calendarSession.closeAt)

          // Flush post-close delayed fees incurred strictly before the next session open.
          yield* flushScheduledEventsUpTo(
            nextCalendarSession === undefined ? replay.asOf : nextCalendarSession.openAt,
            {
              includeExits: false,
              includePendingEntries: false,
              markQuotes: false,
              feePredicate: (fee) =>
                compareIntradayInstants(fee.incurredAt, calendarSession.closeAt) > 0 &&
                (nextCalendarSession === undefined
                  ? compareIntradayInstants(fee.incurredAt, replay.asOf) <= 0
                  : compareIntradayInstants(fee.incurredAt, nextCalendarSession.openAt) < 0),
            },
          )

          sessionEvidences.push({
            sessionDate,
            scheduledWork,
            attempts,
            plans,
            judgments,
            decisions,
            orders,
            executions,
            delayedFees,
            transfers: [],
            marks,
            inferenceCalls,
            operatingCosts,
            openingPositionCount: sessionOpeningPositionCount,
            closingPositionCount: ledger.positions.length,
            openingUnrealizedPnlMicros: sessionOpeningHasUnpriced ? null : '0',
            closingUnrealizedPnlMicros: hasUnpricedPosition ? null : '0',
          })
        }

        const armEvidence: ComparisonArmEvidence = {
          armId: armReg.armId,
          accountId: armReg.accountId,
          authorityGenerationHash: armReg.authorityGenerationHash,
          protocolHash: armReg.policyMaterialHashes.protocolHash,
          runId,
          sessions: sessionEvidences,
        }
        return armEvidence
      })

    const controlEvidence = yield* deriveArmEvidence(registration.arms.control)
    const treatmentEvidence = yield* deriveArmEvidence(registration.arms.treatment)
    const rankOnlyEvidence =
      registration.arms.rankOnly === undefined ? undefined : yield* deriveArmEvidence(registration.arms.rankOnly)

    const derivedEvidence: PolicyComparisonEvidence = {
      schemaVersion: 'bayn.jev-policy-comparison-evidence.v1',
      registration,
      asOf: replay.asOf,
      ...(replay.incumbentServingDigestAfter === undefined
        ? {}
        : { incumbentServingDigestAfter: replay.incumbentServingDigestAfter }),
      arms: {
        control: controlEvidence,
        treatment: treatmentEvidence,
        ...(rankOnlyEvidence === undefined ? {} : { rankOnly: rankOnlyEvidence }),
      },
    }
    return yield* assessPolicyComparison(derivedEvidence, expectedRegistrationHash, combinedArtifacts)
  })
