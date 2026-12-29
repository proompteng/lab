import { Data, Schema } from 'effect'

import { OrderType, TimeInForce, UnsignedMicrosSchema } from '../execution/contracts'
import {
  StrictNonEmptyStringSchema as NonEmptyString,
  SymbolSchema as SymbolName,
  UtcInstantSchema as UtcInstant,
  UtcOrderTimestampSchema,
  strictParseOptions as StrictParseOptions,
} from '../schemas'

export const MAX_POLICY_MICROS = 9_223_372_036_854_775_807n
export const MAX_AGE_MS = 86_400_000
export const MAX_UNKNOWN_MUTATIONS = 1_000
export const BASIS_POINTS = 10_000n
export const QUANTITY_SCALE = 1_000_000_000n

const LimitMicros = UnsignedMicrosSchema.check(
  Schema.makeFilter((value: string) => BigInt(value) <= MAX_POLICY_MICROS, {
    expected: `canonical micros not exceeding ${MAX_POLICY_MICROS}`,
  }),
)
const AgeMilliseconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_AGE_MS }))
export const MutationCount = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_UNKNOWN_MUTATIONS }))
const BasisPointLimit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number(BASIS_POINTS) }))

export const isSorted = (values: ReadonlyArray<string>): boolean => {
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1]
    const current = values[index]
    if (previous === undefined || current === undefined || previous >= current) return false
  }
  return true
}

const SortedUniqueStrings = Schema.makeFilter((values: ReadonlyArray<string>) => isSorted(values), {
  expected: 'a strictly sorted unique array',
})

export enum BrokerMode {
  /** Durable wire value retained for compatibility with stored evaluations. */
  Execution = 'PAPER',
}

export enum Gate {
  IntentState = 'intent_state',
  IntentTime = 'intent_time',
  IntentFreshness = 'intent_freshness',
  Account = 'account',
  AccountStatus = 'account_status',
  Equity = 'equity',
  Symbol = 'symbol',
  MarketDataSymbol = 'market_data_symbol',
  OrderType = 'order_type',
  TimeInForce = 'time_in_force',
  Authority = 'authority',
  Kill = 'kill',
  Reconciliation = 'reconciliation',
  BrokerStateFreshness = 'broker_state_freshness',
  MarketDataFreshness = 'market_data_freshness',
  Session = 'session',
  UnknownMutations = 'unknown_mutations',
  UnresolvedOrders = 'unresolved_orders',
  IntentNotional = 'intent_notional',
  OrderNotional = 'order_notional',
  BuyingPower = 'buying_power',
  AdverseSlippage = 'adverse_slippage',
  LongOnly = 'long_only',
  SymbolExposure = 'symbol_exposure',
  GrossExposure = 'gross_exposure',
  NetExposure = 'net_exposure',
  DailyTradedNotional = 'daily_traded_notional',
  DailyLoss = 'daily_loss',
  Drawdown = 'drawdown',
}

export enum Reason {
  IntentNotPlanned = 'INTENT_NOT_PLANNED',
  IntentTimeInvalid = 'INTENT_TIME_INVALID',
  IntentStale = 'INTENT_STALE',
  AccountMismatch = 'ACCOUNT_MISMATCH',
  AccountNotActive = 'ACCOUNT_NOT_ACTIVE',
  EquityNotPositive = 'EQUITY_NOT_POSITIVE',
  SymbolNotAllowed = 'SYMBOL_NOT_ALLOWED',
  MarketDataSymbolMismatch = 'MARKET_DATA_SYMBOL_MISMATCH',
  OrderTypeNotAllowed = 'ORDER_TYPE_NOT_ALLOWED',
  TimeInForceNotAllowed = 'TIME_IN_FORCE_NOT_ALLOWED',
  AuthorityNotGranted = 'AUTHORITY_NOT_GRANTED',
  /** Historical reason code retained only for decoding hash-bound risk evidence. */
  LegacyAuthorityNotGranted = 'AUTHORITY_NOT_PAPER',
  KillActive = 'KILL_ACTIVE',
  ReconciliationNotExact = 'RECONCILIATION_NOT_EXACT',
  BrokerStateStale = 'BROKER_STATE_STALE',
  MarketDataStale = 'MARKET_DATA_STALE',
  OutsideSession = 'OUTSIDE_SESSION',
  UnknownMutation = 'UNKNOWN_MUTATION',
  UnresolvedOrdersExceeded = 'UNRESOLVED_ORDERS_EXCEEDED',
  IntentNotionalExceeded = 'INTENT_NOTIONAL_EXCEEDED',
  OrderNotionalExceeded = 'ORDER_NOTIONAL_EXCEEDED',
  BuyingPowerExceeded = 'BUYING_POWER_EXCEEDED',
  AdverseSlippageExceeded = 'ADVERSE_SLIPPAGE_EXCEEDED',
  ShortPositionNotAllowed = 'SHORT_POSITION_NOT_ALLOWED',
  SymbolExposureExceeded = 'SYMBOL_EXPOSURE_EXCEEDED',
  GrossExposureExceeded = 'GROSS_EXPOSURE_EXCEEDED',
  NetExposureExceeded = 'NET_EXPOSURE_EXCEEDED',
  DailyTradedNotionalExceeded = 'DAILY_TRADED_NOTIONAL_EXCEEDED',
  DailyLossExceeded = 'DAILY_LOSS_EXCEEDED',
  DrawdownExceeded = 'DRAWDOWN_EXCEEDED',
}

export const isAuthorityNotGrantedReason = (reason: string): boolean =>
  reason === Reason.AuthorityNotGranted || reason === Reason.LegacyAuthorityNotGranted

export interface RiskGateDefinition {
  readonly name: Gate
  readonly reason: Reason
}

type RiskGateDefinitionByName = {
  readonly [Name in Gate]: {
    readonly name: Name
    readonly reason: Reason
  }
}

const riskGateDefinitionByName: RiskGateDefinitionByName = {
  [Gate.IntentState]: { name: Gate.IntentState, reason: Reason.IntentNotPlanned },
  [Gate.IntentTime]: { name: Gate.IntentTime, reason: Reason.IntentTimeInvalid },
  [Gate.IntentFreshness]: { name: Gate.IntentFreshness, reason: Reason.IntentStale },
  [Gate.Account]: { name: Gate.Account, reason: Reason.AccountMismatch },
  [Gate.AccountStatus]: { name: Gate.AccountStatus, reason: Reason.AccountNotActive },
  [Gate.Equity]: { name: Gate.Equity, reason: Reason.EquityNotPositive },
  [Gate.Symbol]: { name: Gate.Symbol, reason: Reason.SymbolNotAllowed },
  [Gate.MarketDataSymbol]: { name: Gate.MarketDataSymbol, reason: Reason.MarketDataSymbolMismatch },
  [Gate.OrderType]: { name: Gate.OrderType, reason: Reason.OrderTypeNotAllowed },
  [Gate.TimeInForce]: { name: Gate.TimeInForce, reason: Reason.TimeInForceNotAllowed },
  [Gate.Authority]: { name: Gate.Authority, reason: Reason.AuthorityNotGranted },
  [Gate.Kill]: { name: Gate.Kill, reason: Reason.KillActive },
  [Gate.Reconciliation]: { name: Gate.Reconciliation, reason: Reason.ReconciliationNotExact },
  [Gate.BrokerStateFreshness]: { name: Gate.BrokerStateFreshness, reason: Reason.BrokerStateStale },
  [Gate.MarketDataFreshness]: { name: Gate.MarketDataFreshness, reason: Reason.MarketDataStale },
  [Gate.Session]: { name: Gate.Session, reason: Reason.OutsideSession },
  [Gate.UnknownMutations]: { name: Gate.UnknownMutations, reason: Reason.UnknownMutation },
  [Gate.UnresolvedOrders]: { name: Gate.UnresolvedOrders, reason: Reason.UnresolvedOrdersExceeded },
  [Gate.IntentNotional]: { name: Gate.IntentNotional, reason: Reason.IntentNotionalExceeded },
  [Gate.OrderNotional]: { name: Gate.OrderNotional, reason: Reason.OrderNotionalExceeded },
  [Gate.BuyingPower]: { name: Gate.BuyingPower, reason: Reason.BuyingPowerExceeded },
  [Gate.AdverseSlippage]: { name: Gate.AdverseSlippage, reason: Reason.AdverseSlippageExceeded },
  [Gate.LongOnly]: { name: Gate.LongOnly, reason: Reason.ShortPositionNotAllowed },
  [Gate.SymbolExposure]: { name: Gate.SymbolExposure, reason: Reason.SymbolExposureExceeded },
  [Gate.GrossExposure]: { name: Gate.GrossExposure, reason: Reason.GrossExposureExceeded },
  [Gate.NetExposure]: { name: Gate.NetExposure, reason: Reason.NetExposureExceeded },
  [Gate.DailyTradedNotional]: {
    name: Gate.DailyTradedNotional,
    reason: Reason.DailyTradedNotionalExceeded,
  },
  [Gate.DailyLoss]: { name: Gate.DailyLoss, reason: Reason.DailyLossExceeded },
  [Gate.Drawdown]: { name: Gate.Drawdown, reason: Reason.DrawdownExceeded },
}

export const orderedRiskGateDefinitions: ReadonlyArray<RiskGateDefinition> = Object.values(riskGateDefinitionByName)

export const GateResultSchema = Schema.Struct({
  name: Schema.Enum(Gate),
  passed: Schema.Boolean,
  reason: Schema.Enum(Reason),
  actual: NonEmptyString,
  required: NonEmptyString,
})
export type GateResult = typeof GateResultSchema.Type

export const makeGate = (
  name: Gate,
  passed: boolean,
  actual: string | number | bigint,
  required: string | number | bigint,
): GateResult => ({
  name,
  reason: riskGateDefinitionByName[name].reason,
  passed,
  actual: String(actual),
  required: String(required),
})

const RiskPolicyFields = {
  accountId: NonEmptyString,
  brokerMode: Schema.Literal(BrokerMode.Execution),
  allowedSymbols: Schema.Array(SymbolName).check(Schema.isMinLength(1), Schema.isUnique(), SortedUniqueStrings),
  allowedTimeInForce: Schema.Array(Schema.Enum(TimeInForce)).check(
    Schema.isMinLength(1),
    Schema.isUnique(),
    SortedUniqueStrings,
  ),
  maxOrderNotionalMicros: LimitMicros,
  maxSymbolExposureMicros: LimitMicros,
  maxGrossExposureMicros: LimitMicros,
  maxNetExposureMicros: LimitMicros,
  maxDailyTradedNotionalMicros: LimitMicros,
  maxDailyLossMicros: LimitMicros,
  maxDrawdownMicros: LimitMicros,
  maxIntentAgeMs: AgeMilliseconds,
  maxBrokerStateAgeMs: AgeMilliseconds,
  maxMarketDataAgeMs: AgeMilliseconds,
  maxAdverseSlippageBps: BasisPointLimit,
  maxOpenOrders: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  decisionTtlMs: AgeMilliseconds,
} as const

export const executionRiskPolicySchemaVersion = 'bayn.execution-risk-policy.v4' as const

export const ExecutionRiskPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(executionRiskPolicySchemaVersion),
  ...RiskPolicyFields,
  allowedOrderTypes: Schema.Array(Schema.Literals([OrderType.Limit, OrderType.StopLimit])).check(
    Schema.isMinLength(1),
    Schema.isUnique(),
  ),
})

/** An explicit unlimited turnover contract; retained v4 policies keep their original finite limits and hashes. */
export const UncappedTurnoverRiskPolicySchema = Schema.Struct({
  ...ExecutionRiskPolicySchema.fields,
  schemaVersion: Schema.Literal('bayn.execution-risk-policy.v5'),
  maxDailyTradedNotionalMicros: Schema.Null,
})

export const MultiSleevePaperRiskPolicySchema = Schema.Struct({
  ...ExecutionRiskPolicySchema.fields,
  schemaVersion: Schema.Literal('bayn.execution-risk-policy.v6'),
  maxDailyTradedNotionalMicros: Schema.Null,
})

/** Certified Wave 5 leveraged paper policy (`V7_2.5X_CAPPED`, Sandbox only). */
export const V7LeveragedPaperRiskPolicySchema = Schema.Struct({
  ...ExecutionRiskPolicySchema.fields,
  schemaVersion: Schema.Literal('bayn.execution-risk-policy.v7'),
  maxDailyTradedNotionalMicros: Schema.Null,
})

/** Approved 3× leveraged paper policy (`V8_3X_PAPER`, Sandbox only). */
export const V8LeveragedPaperRiskPolicySchema = Schema.Struct({
  ...ExecutionRiskPolicySchema.fields,
  schemaVersion: Schema.Literal('bayn.execution-risk-policy.v8'),
  maxDailyTradedNotionalMicros: Schema.Null,
})
export type V8LeveragedPaperRiskPolicy = typeof V8LeveragedPaperRiskPolicySchema.Type

export const PolicySchema = Schema.Union([
  ExecutionRiskPolicySchema,
  UncappedTurnoverRiskPolicySchema,
  MultiSleevePaperRiskPolicySchema,
  V7LeveragedPaperRiskPolicySchema,
  V8LeveragedPaperRiskPolicySchema,
])
export type Policy = typeof PolicySchema.Type

export const decodePolicy = Schema.decodeUnknownEffect(PolicySchema, StrictParseOptions)

export const EntryQuoteFreshnessSchema = Schema.Struct({
  eventAt: Schema.Union([UtcInstant, UtcOrderTimestampSchema]),
  maximumAgeMs: AgeMilliseconds,
})
export type EntryQuoteFreshness = typeof EntryQuoteFreshnessSchema.Type

// Stored risk deadlines have millisecond precision; truncate toward an earlier deadline.
export const entryQuoteExpiresAtMillis = (quote: EntryQuoteFreshness): number =>
  Date.parse(quote.eventAt) + quote.maximumAgeMs

interface BindRiskAuthorityIssue {
  readonly operation: 'bind-authority'
  readonly reason: 'authority-contract' | 'authority-generation' | 'authority-maximum'
}

interface CanonicalizeRiskInputIssue {
  readonly operation: 'canonicalize-input'
  readonly reason: 'evidence' | 'reconciliation'
}

interface DecodeRiskInputIssue {
  readonly operation: 'decode-input'
  readonly reason: 'intent' | 'policy' | 'positions' | 'state'
}

interface DecodeRiskOutputIssue {
  readonly operation: 'decode-output'
  readonly reason: 'decision' | 'evaluation' | 'input'
}

interface ComputeRiskMetricsIssue {
  readonly operation: 'compute-metrics'
  readonly reason: 'order-notional'
}

type RiskEvaluationIssue =
  | BindRiskAuthorityIssue
  | CanonicalizeRiskInputIssue
  | ComputeRiskMetricsIssue
  | DecodeRiskInputIssue
  | DecodeRiskOutputIssue

interface RiskEvaluationFailureDetails {
  readonly message: string
  readonly facts: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

export const RiskEvaluationFailure = Data.TaggedError('RiskEvaluationFailure')<
  RiskEvaluationIssue & RiskEvaluationFailureDetails
>
export type RiskEvaluationFailure = InstanceType<typeof RiskEvaluationFailure>

type RiskEvaluationReason<Operation extends RiskEvaluationIssue['operation']> = Extract<
  RiskEvaluationIssue,
  { readonly operation: Operation }
>['reason']

export const bindRiskAuthorityFailure = (
  reason: RiskEvaluationReason<'bind-authority'>,
  message: string,
  facts: Readonly<Record<string, unknown>> = {},
  cause?: unknown,
): RiskEvaluationFailure => new RiskEvaluationFailure({ operation: 'bind-authority', reason, message, facts, cause })

export const canonicalizeRiskInputFailure = (
  reason: RiskEvaluationReason<'canonicalize-input'>,
  message: string,
  facts: Readonly<Record<string, unknown>> = {},
  cause?: unknown,
): RiskEvaluationFailure =>
  new RiskEvaluationFailure({ operation: 'canonicalize-input', reason, message, facts, cause })

export const decodeRiskInputFailure = (
  reason: RiskEvaluationReason<'decode-input'>,
  message: string,
  facts: Readonly<Record<string, unknown>> = {},
  cause?: unknown,
): RiskEvaluationFailure => new RiskEvaluationFailure({ operation: 'decode-input', reason, message, facts, cause })

export const decodeRiskOutputFailure = (
  reason: RiskEvaluationReason<'decode-output'>,
  message: string,
  facts: Readonly<Record<string, unknown>> = {},
  cause?: unknown,
): RiskEvaluationFailure => new RiskEvaluationFailure({ operation: 'decode-output', reason, message, facts, cause })

export const computeRiskMetricsFailure = (
  reason: RiskEvaluationReason<'compute-metrics'>,
  message: string,
  facts: Readonly<Record<string, unknown>> = {},
  cause?: unknown,
): RiskEvaluationFailure => new RiskEvaluationFailure({ operation: 'compute-metrics', reason, message, facts, cause })
