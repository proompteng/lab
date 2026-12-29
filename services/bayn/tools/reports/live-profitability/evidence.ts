import { Schema } from 'effect'

import { OrderSide, OrderStatus, OrderType, TerminalOutcome } from '@/src/execution/contracts'
import { ExpectedExecutionSessionSchema } from '@/src/execution/controller-status'
import { compareIntradayInstants } from '@/src/market-data/intraday/time'
import {
  IsoDateSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'

export const before = (left: string, right: string) => compareIntradayInstants(left, right) < 0
export const atOrBefore = (left: string, right: string) => compareIntradayInstants(left, right) <= 0

const Id = StrictNonEmptyStringSchema
const At = UtcInstantSchema
const Signed = SignedMicrosSchema.check(Schema.isMaxLength(40))
const Positive = PositiveMicrosSchema.check(Schema.isMaxLength(39))
const Price = Schema.NullOr(Positive)
const NonNegative = Schema.String.check(Schema.isPattern(/^\d{1,39}$/))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Side = Schema.Enum(OrderSide)
const Feed = Schema.Literals(['iex', 'sip'])

const Calendar = Schema.Struct({ openAt: At, closeAt: At })
const jevSleeves = {
  'bayn.jev.protocol.v38': 'JEV_V38',
  'bayn.jev.protocol.v39': 'JEV_V39',
  'bayn.jev.protocol.v40': 'JEV_V40',
  'bayn.jev.protocol.v41': 'JEV_V41',
  'bayn.jev.protocol.v42': 'JEV_V42',
  'bayn.jev.protocol.v43': 'JEV_V43',
  'bayn.jev.protocol.v44': 'JEV_V44',
  'bayn.jev.protocol.v45': 'JEV_V45',
  'bayn.jev.protocol.v46': 'JEV_V46',
  'bayn.jev.protocol.v47': 'JEV_V47',
  'bayn.jev.protocol.v49': 'JEV_V49',
  'bayn.jev.protocol.v50': 'JEV_V50',
  'bayn.jev.protocol.v51': 'JEV_V51',
  'bayn.jev.protocol.v52': 'JEV_V52',
  'bayn.jev.protocol.v53': 'JEV_V53',
  'bayn.jev.protocol.v54': 'JEV_V54',
  'bayn.jev.protocol.v55': 'JEV_V55',
  'bayn.jev.protocol.v56': 'JEV_V56',
  'bayn.jev.protocol.v57': 'JEV_V57',
  'bayn.jev.protocol.v58': 'JEV_V58',
  'bayn.jev.protocol.v59': 'JEV_V59',
} as const
const jevByProtocol = new Map(Object.entries(jevSleeves))
const jevSleeveSet = new Set<string>(Object.values(jevSleeves))
export const jevAuditSleeve = (protocol: string) => jevByProtocol.get(protocol)
export const isJevAuditSleeve = (sleeve: string) => jevSleeveSet.has(sleeve)

export const XenonEntryTagSchema = Schema.Literals([
  'F1_MEGA_HEDGE',
  'F1_DIR_ETF',
  'F1_DIR_SEMI',
  'F3_W1A_L',
  'F3_W1A_S',
  'F3_W1B_ETF',
  'P2_MID_SEMI',
  'P2_MID_ETF',
])
export type XenonEntryTag = typeof XenonEntryTagSchema.Type

export enum EntrySkipReason {
  ShortBidDepth = 'SHORT_BID_DEPTH',
  ShortIneligible = 'SHORT_INELIGIBLE',
  PostStopCooldown = 'POST_STOP_COOLDOWN',
  ClusterCap = 'CLUSTER_CAP',
  SourceNotReady = 'SOURCE_NOT_READY',
  SourceStale = 'SOURCE_STALE',
  QuoteDrift = 'QUOTE_DRIFT',
  SpreadGate = 'SPREAD_GATE',
  DisplayedSize = 'DISPLAYED_SIZE',
  CollarMiss = 'COLLAR_MISS',
  WindowExpiry = 'WINDOW_EXPIRY',
  BrokerRejected = 'BROKER_REJECTED',
  OrderCanceled = 'ORDER_CANCELED',
  InsufficientHeadroom = 'INSUFFICIENT_HEADROOM',
  AlreadyHeld = 'ALREADY_HELD',
  JevVeto = 'JEV_VETO',
  JevUnavailable = 'JEV_UNAVAILABLE',
  BasketUnpaired = 'BASKET_UNPAIRED',
  OtherUnfunded = 'OTHER_UNFUNDED',
}
export const EntrySkipReasonSchema = Schema.Enum(EntrySkipReason)

const JevEvaluation = Schema.Struct({
  id: Id,
  cycleId: Id,
  decisionHash: Id,
  decisionStatus: Schema.Literals(['PLANNED', 'BLOCKED', 'NO_TRADE']),
  symbol: SymbolSchema,
  side: Side,
  xenonTag: XenonEntryTagSchema,
  admissionMode: Schema.Literals(['VETO_ONLY', 'CONVICTION']),
  usable: Schema.Boolean,
  activeAdmitted: Schema.Boolean,
  activeReason: Schema.NullOr(Id),
  convictionAdmitted: Schema.Boolean,
  convictionReason: Schema.NullOr(Id),
  basketDroppedReason: Schema.NullOr(Id),
  barCloseAt: Schema.optionalKey(UtcSourceTimestampSchema),
  decidedAt: UtcSourceTimestampSchema,
  requestHash: Schema.optionalKey(Id),
  // Legacy read-only fields retained for strictParseOptions decoding of older AuditInput files; ignored by analyzeProfitability.
  p2SingleLegShadowSelected: Schema.optionalKey(Schema.Boolean),
  p2SingleLegShadowPolicyHash: Schema.optionalKey(Id),
  p2SingleLegShadowRevisitedFilledWindow: Schema.optionalKey(Schema.Boolean),
})

export const EvidenceDriftShadowCandidateIdSchema = Schema.Literals([
  'jev-v59-evidence-drift-p2-reversal.v1',
  'jev-composite-reversal-drift.v1',
])
export const EvidenceDriftRejectionKindSchema = Schema.Literals([
  'POST_OBSERVATION_CHASE',
  'POST_OBSERVATION_REVERSAL',
  'SIGNAL_BAR_REVERSAL',
])
export const EvidenceDriftAnchorKindSchema = Schema.Literals(['tight-quote-midpoint', 'fresh-trade'])
export const EntryEvidenceDriftShadowSchema = Schema.Struct({
  candidateId: EvidenceDriftShadowCandidateIdSchema,
  policyHash: Id,
  comparisonHash: Id,
  admitted: Schema.Boolean,
  rejectionKind: Schema.NullOr(EvidenceDriftRejectionKindSchema),
  rejectedSymbol: Schema.NullOr(SymbolSchema),
  observationAnchorKind: Schema.NullOr(EvidenceDriftAnchorKindSchema),
  pricingAnchorKind: Schema.NullOr(EvidenceDriftAnchorKindSchema),
  originatingSignalMinute: Schema.NullOr(Count),
})
export type EntryEvidenceDriftShadow = typeof EntryEvidenceDriftShadowSchema.Type

export const AuditEntrySleeve = Schema.Union([
  Schema.Enum(IntradayAlphaPhase).check(Schema.makeFilter((phase) => phase !== IntradayAlphaPhase.OutsideWindow)),
  Schema.Enum(jevSleeves),
])
export const FeeSettlementStatusSchema = Schema.Literals([
  'PENDING',
  'UNSETTLED_EOD',
  'AWAITING_POSTING',
  'UNVERIFIED_FEES',
  'SETTLED_NO_POSTED_FEES',
  'SETTLED_POSTED_FEES',
])
export type FeeSettlementStatus = typeof FeeSettlementStatusSchema.Type

export const unpostedFeeStatus = (fills: number, modeledMicros: string | null): FeeSettlementStatus => {
  if (fills === 0) return 'SETTLED_NO_POSTED_FEES'
  if (modeledMicros === null) return 'UNVERIFIED_FEES'
  return BigInt(modeledMicros) > 0n ? 'AWAITING_POSTING' : 'SETTLED_NO_POSTED_FEES'
}

export const feesSettled = (status: FeeSettlementStatus) =>
  status === 'SETTLED_POSTED_FEES' || status === 'SETTLED_NO_POSTED_FEES'

const Entry = Schema.Struct({
  id: Id,
  sleeve: AuditEntrySleeve,
  symbol: SymbolSchema,
  side: Side,
  quantityAtoms: Positive,
  signalMicros: Price,
  referenceMicros: Price,
  planEntryLimitMicros: Schema.optionalKey(Price),
  holdMinutes: Schema.NullOr(Count.check(Schema.isBetween({ minimum: 1, maximum: 390 }))),
  xenonTag: Schema.optionalKey(XenonEntryTagSchema),
  barCloseAt: Schema.optionalKey(UtcSourceTimestampSchema),
  decidedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  // Legacy read-only fields retained for strictParseOptions decoding of older AuditInput files; ignored by analyzeProfitability.
  p2SingleLegShadowSelected: Schema.optionalKey(Schema.Boolean),
  p2SingleLegShadowPolicyHash: Schema.optionalKey(Id),
  p2SingleLegShadowRevisitedFilledWindow: Schema.optionalKey(Schema.Boolean),
  intentTerminalOutcome: Schema.optionalKey(Schema.NullOr(Schema.Enum(TerminalOutcome))),
  riskExpiresAt: Schema.optionalKey(At),
  evidenceDriftShadow: Schema.optionalKey(EntryEvidenceDriftShadowSchema),
})
const SkippedEntry = Schema.Struct({
  id: Id,
  sleeve: AuditEntrySleeve,
  symbol: SymbolSchema,
  side: Side,
  xenonTag: Schema.optionalKey(XenonEntryTagSchema),
  reason: EntrySkipReasonSchema,
  plannedNotionalMicros: Schema.optionalKey(Positive),
  barCloseAt: Schema.optionalKey(UtcSourceTimestampSchema),
  decidedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  detail: Schema.optionalKey(StrictNonEmptyStringSchema),
})
const Order = Schema.Struct({
  id: Id,
  entryId: Schema.NullOr(Id),
  parentId: Schema.NullOr(Id),
  symbol: SymbolSchema,
  side: Side,
  type: Schema.Enum(OrderType),
  status: Schema.Enum(OrderStatus),
  quantityAtoms: Schema.NullOr(Positive),
  limitMicros: Price,
  stopMicros: Price,
  exitReferenceMicros: Price,
  openedAt: UtcSourceTimestampSchema,
  terminalAt: Schema.NullOr(UtcSourceTimestampSchema),
  submitStartedAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
  brokerAckAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
  protective: Schema.Boolean,
}).check(
  Schema.makeFilter(
    (row) => {
      const working =
        row.status === OrderStatus.New ||
        row.status === OrderStatus.Pending ||
        row.status === OrderStatus.PartiallyFilled
      if (working !== (row.terminalAt === null) || row.id === row.parentId) return false
      if (row.type === OrderType.Market) return row.limitMicros === null && row.stopMicros === null
      if (row.quantityAtoms === null || row.limitMicros === null) return false
      if (row.type === OrderType.Limit) return row.stopMicros === null
      return (
        row.stopMicros !== null &&
        (row.side === OrderSide.Buy
          ? BigInt(row.limitMicros) >= BigInt(row.stopMicros)
          : BigInt(row.limitMicros) <= BigInt(row.stopMicros))
      )
    },
    { expected: 'coherent broker order terms and terminal status' },
  ),
)
const Fill = Schema.Struct({
  id: Id,
  orderId: Id,
  symbol: SymbolSchema,
  side: Side,
  at: UtcSourceTimestampSchema,
  quantityAtoms: Positive,
  priceAtoms: Positive,
  feeMicros: NonNegative,
  realizedMicros: Schema.NullOr(Signed),
})
const Position = Schema.Struct({ symbol: SymbolSchema, quantityAtoms: Signed, unrealizedMicros: Signed })
const Reconciliation = Schema.Struct({
  at: At,
  positionsAt: Schema.NullOr(At),
  exact: Schema.Boolean,
  coversActivity: Schema.Boolean,
  positionCount: Schema.NullOr(Count),
  positions: Schema.Array(Position),
}).check(
  Schema.makeFilter(
    (row) =>
      row.positionsAt === null
        ? row.positionCount === null && row.positions.length === 0
        : row.positionsAt <= row.at &&
          row.positions.length === row.positionCount &&
          new Set(row.positions.map((position) => position.symbol)).size === row.positionCount,
    { expected: 'complete, unique positions from the bound snapshot' },
  ),
)

export const MarketEvidence = Schema.Struct({
  quotes: Schema.Array(
    Schema.Struct({
      symbol: SymbolSchema,
      at: UtcSourceTimestampSchema,
      ingestedAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
      feed: Feed,
      bidMicros: Price,
      askMicros: Price,
      bidShares: Count,
      askShares: Count,
    }).check(
      Schema.makeFilter(
        (row) =>
          (row.bidMicros === null) === (row.bidShares === 0) &&
          (row.askMicros === null) === (row.askShares === 0) &&
          (row.bidMicros === null || row.askMicros === null || BigInt(row.bidMicros) <= BigInt(row.askMicros)),
        { expected: 'uncrossed quote with whole shares and zero size for each withdrawn side' },
      ),
    ),
  ),
  bars: Schema.Array(
    Schema.Struct({
      symbol: SymbolSchema,
      at: At.check(
        Schema.makeFilter((at) => Date.parse(at) % 60_000 === 0, {
          expected: 'completed minute bar start',
        }),
      ),
      feed: Feed,
      closeMicros: Positive,
    }),
  ),
})

export const quoteArrival = (quote?: typeof MarketEvidence.fields.quotes.value.Type) =>
  quote?.ingestedAt != null && atOrBefore(quote.at, quote.ingestedAt) ? quote.ingestedAt : null

const Controller = Schema.Struct({
  id: Id,
  at: At,
  noAdmissibleCut: Schema.Boolean,
  closeMarketDataUnavailable: Schema.Boolean,
  closeWindowExpired: Schema.Boolean,
})
const Session = Schema.Struct({
  date: IsoDateSchema,
  dayStartAt: At,
  asOf: At,
  calendar: Schema.NullOr(Calendar),
  expectedSession: Schema.NullOr(ExpectedExecutionSessionSchema),
  openingEquityMicros: Price,
  positionMarks: Schema.Array(
    Schema.Struct({
      symbol: SymbolSchema,
      at: UtcSourceTimestampSchema,
      quantityAtoms: Signed,
      priceMicros: Positive,
    }),
  ),
  openingPositions: Schema.Array(Schema.Struct({ symbol: SymbolSchema, quantityAtoms: Signed })),
  reconciliation: Schema.NullOr(Reconciliation),
  entries: Schema.Array(Entry),
  skippedEntries: Schema.optionalKey(Schema.Array(SkippedEntry)),
  jevEvaluations: Schema.optionalKey(Schema.Array(JevEvaluation)),
  orders: Schema.Array(Order),
  fills: Schema.Array(Fill),
  controller: Schema.Array(Controller),
  market: MarketEvidence,
  postedFeeDebitMicros: Signed,
  pendingFees: Count,
  missingFillEvents: Count,
  unverifiedDecisions: Count,
  strategyProtocolHashes: Schema.optionalKey(Schema.Array(Sha256Schema)),
}).check(
  Schema.makeFilter(
    (row) =>
      row.dayStartAt.startsWith(row.date) &&
      row.dayStartAt <= row.asOf &&
      (row.calendar === null ||
        (row.calendar.openAt < row.calendar.closeAt &&
          row.calendar.openAt.startsWith(row.date) &&
          row.calendar.closeAt.startsWith(row.date))) &&
      (row.expectedSession === null ||
        (row.expectedSession.date === row.date &&
          row.expectedSession.submissionOpenAt.startsWith(row.date) &&
          row.expectedSession.submissionCutoffAt.startsWith(row.date) &&
          row.expectedSession.submissionOpenAt <= row.expectedSession.firstObservationAt &&
          row.expectedSession.firstObservationAt < row.expectedSession.submissionCutoffAt)) &&
      (row.reconciliation === null || row.reconciliation.at <= row.asOf) &&
      row.fills.every((fill) => atOrBefore(row.dayStartAt, fill.at) && atOrBefore(fill.at, row.asOf)) &&
      row.controller.every((pass) => pass.at <= row.asOf) &&
      row.orders.every(
        (order) =>
          atOrBefore(order.openedAt, row.asOf) &&
          (order.terminalAt === null ||
            (atOrBefore(order.openedAt, order.terminalAt) && atOrBefore(order.terminalAt, row.asOf))),
      ) &&
      unique(row.entries.map(({ id }) => id)) &&
      (row.skippedEntries === undefined || unique(row.skippedEntries.map(({ id }) => id))) &&
      (row.jevEvaluations === undefined || unique(row.jevEvaluations.map(({ id }) => id))) &&
      unique(row.orders.map(({ id }) => id)) &&
      unique(row.fills.map(({ id }) => id)) &&
      unique(row.controller.map(({ id }) => id)) &&
      unique(row.openingPositions.map(({ symbol }) => symbol)) &&
      (row.strategyProtocolHashes === undefined ||
        (row.strategyProtocolHashes.length > 0 && unique(row.strategyProtocolHashes))),
    { expected: 'one consistent time cut with unique durable row identities' },
  ),
)
const unique = (keys: readonly string[]) => new Set(keys).size === keys.length

export const AuditInput = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.live-profitability-evidence.v3'),
  sessions: Schema.Array(Session),
}).check(Schema.makeFilter((row) => unique(row.sessions.map(({ date }) => date)), { expected: 'unique session dates' }))
export const decodeAuditInput = Schema.decodeUnknownResult(AuditInput, strictParseOptions)
export type AuditInput = typeof AuditInput.Type
export type AuditSession = typeof Session.Type
export type AuditFill = typeof Fill.Type
export type AuditOrder = typeof Order.Type
export type AuditEntry = typeof Entry.Type
export type AuditSkippedEntry = typeof SkippedEntry.Type
export type AuditJevEvaluation = typeof JevEvaluation.Type
