import type Undici from '@effect/platform-node/Undici'
import { Context, DateTime, Effect, Option, Result, Schema, SchemaTransformation } from 'effect'

import type { BrokerEnvironment } from '../../execution/authority'
import {
  IsoDateSchema as IsoDate,
  StrictNonEmptyStringSchema as NonEmptyString,
  SymbolSchema as SymbolName,
  UtcInstantSchema,
  Sha256Schema,
} from '../../schemas'
import type { BrokerProvider } from '../connection'
import type { EquityProviderSession } from '../../equity-hours'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../../hash'
import { parseUtcMillis } from '../../time'
import { BrokerReadError } from './failures'
import type { BrokerObservationCut, ObservedBrokerState } from './observed-snapshot'
import type { BrokerStateVersion } from '../../execution/broker-state-cache'

import type { CashReportingQuantum } from './cash-reporting'
import { CryptoFeeTierSchema, type CryptoFeeTier } from '../crypto-fees'
import { compareCodePoint } from '../../compare'

export const defaultFillActivitiesPageSize = 100
const maxMarketCalendarRangeDays = 31
const millisecondsPerDay = 86_400_000
export const accountConfigurationObservationSchemaVersion = 'bayn.alpaca-account-configuration-observation.v1' as const
export const accountConfigurationObservationSource = 'alpaca-v2-account-configurations' as const
export const assetObservationSchemaVersion = 'bayn.alpaca-asset-observation.v1' as const
export const assetObservationSource = 'alpaca-v2-asset' as const
export const marketCalendarSchemaVersion = 'bayn.alpaca-market-calendar-observation.v2' as const
export const marketCalendarSource = 'alpaca-v2-calendar' as const
export const marketCalendarTimeZone = 'America/New_York' as const
export const readPreflightTimeoutMs = 45_000
export const responseParseOptions = { onExcessProperty: 'ignore' } as const
export const inputParseOptions = { onExcessProperty: 'error' } as const
const ResponseSymbol = Schema.Union([SymbolName, Schema.Literals(['BTCUSD', 'ETHUSD', 'SOLUSD'])]).pipe(
  Schema.decodeTo(
    SymbolName,
    SchemaTransformation.transform({
      decode: (symbol) => {
        switch (symbol) {
          case 'BTCUSD':
            return 'BTC/USD'
          case 'ETHUSD':
            return 'ETH/USD'
          case 'SOLUSD':
            return 'SOL/USD'
          default:
            return symbol
        }
      },
      encode: (symbol) => symbol,
    }),
  ),
)
export const redactedHeaders = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'apca-api-key-id',
  'apca-api-secret-key',
] as const

export const U128_MAX = 340_282_366_920_938_463_463_374_607_431_768_211_455n
export const I128_MIN = -170_141_183_460_469_231_731_687_303_715_884_105_728n
export const I128_MAX = 170_141_183_460_469_231_731_687_303_715_884_105_727n

const Uuid = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
)
const Decimal = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$|^-[1-9][0-9]*(?:\.[0-9]+)?$|^-0\.[0-9]*[1-9][0-9]*$/),
)
const isUtcTimestamp = (value: string): boolean => {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/.exec(value)
  if (match === null) return false
  const year = match[1]
  if (year === undefined || Number(year) < 100) return false
  const seconds = value.slice(0, 19)
  const date = DateTime.make(`${seconds}.000Z`)
  return Option.isSome(date) && DateTime.formatIso(date.value).slice(0, 19) === seconds
}
const Timestamp = Schema.String.check(Schema.makeFilter(isUtcTimestamp, { expected: 'an RFC 3339 UTC timestamp' }))
const ExternalClientOrderId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.makeFilter((value: string) => value.trim() === value, {
    expected: 'a non-empty client order ID without surrounding whitespace',
  }),
)
const ActivityId = Schema.String.check(
  Schema.isPattern(/^[^:]+::[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
)
const RequestId = NonEmptyString.check(Schema.isMaxLength(256))
const ErrorCode = Schema.Union([NonEmptyString.check(Schema.isMaxLength(64)), Schema.Int])
const ErrorMessage = NonEmptyString.check(Schema.isMaxLength(1_000))

export enum AccountStatus {
  AccountClosed = 'ACCOUNT_CLOSED',
  AccountUpdated = 'ACCOUNT_UPDATED',
  ActionRequired = 'ACTION_REQUIRED',
  Active = 'ACTIVE',
  AmlReview = 'AML_REVIEW',
  ApprovalPending = 'APPROVAL_PENDING',
  Approved = 'APPROVED',
  Disabled = 'DISABLED',
  DisablePending = 'DISABLE_PENDING',
  Edited = 'EDITED',
  Inactive = 'INACTIVE',
  KycSubmitted = 'KYC_SUBMITTED',
  Limited = 'LIMITED',
  Onboarding = 'ONBOARDING',
  SandboxOnly = 'PAPER_ONLY',
  ReapprovalPending = 'REAPPROVAL_PENDING',
  Rejected = 'REJECTED',
  Resubmitted = 'RESUBMITTED',
  SignedUp = 'SIGNED_UP',
  SubmissionFailed = 'SUBMISSION_FAILED',
  Submitted = 'SUBMITTED',
}

export enum AssetClass {
  UsEquity = 'us_equity',
  UsOption = 'us_option',
  Crypto = 'crypto',
  CryptoPerpetual = 'crypto_perp',
}

export enum AssetExchange {
  Amex = 'AMEX',
  Arca = 'ARCA',
  Ascx = 'ASCX',
  Bats = 'BATS',
  Nyse = 'NYSE',
  Nasdaq = 'NASDAQ',
  NyseArca = 'NYSEARCA',
  Ftxu = 'FTXU',
  Coinbase = 'CBSE',
  Gnss = 'GNSS',
  Erisx = 'ERSX',
  Otc = 'OTC',
  Crypto = 'CRYPTO',
  Empty = '',
}

export enum AssetStatus {
  Active = 'active',
  Inactive = 'inactive',
}

export enum AssetBorrowStatus {
  EasyToBorrow = 'easy_to_borrow',
  HardToBorrow = 'hard_to_borrow',
}

export type AssetObservationExchange = Exclude<AssetExchange, AssetExchange.Empty>

export enum PositionSide {
  Long = 'long',
  Short = 'short',
}

export enum OrderClass {
  Simple = 'simple',
  MultiLeg = 'mleg',
  Bracket = 'bracket',
  OneCancelsOther = 'oco',
  OneTriggersOther = 'oto',
}

export enum OrderType {
  Market = 'market',
  Limit = 'limit',
  Stop = 'stop',
  StopLimit = 'stop_limit',
  TrailingStop = 'trailing_stop',
}

export enum OrderSide {
  Buy = 'buy',
  Sell = 'sell',
}

export enum TradeActivitySide {
  Buy = 'buy',
  Sell = 'sell',
  SellShort = 'sell_short',
}

export enum TimeInForce {
  Day = 'day',
  GoodUntilCanceled = 'gtc',
  Opening = 'opg',
  Closing = 'cls',
  ImmediateOrCancel = 'ioc',
  FillOrKill = 'fok',
}

export enum OrderStatus {
  New = 'new',
  PartiallyFilled = 'partially_filled',
  Filled = 'filled',
  DoneForDay = 'done_for_day',
  Canceled = 'canceled',
  Expired = 'expired',
  Replaced = 'replaced',
  PendingCancel = 'pending_cancel',
  PendingReplace = 'pending_replace',
  PendingReview = 'pending_review',
  Accepted = 'accepted',
  PendingNew = 'pending_new',
  AcceptedForBidding = 'accepted_for_bidding',
  Stopped = 'stopped',
  Rejected = 'rejected',
  Suspended = 'suspended',
  Calculated = 'calculated',
  Held = 'held',
}

export enum OrderCollection {
  Open = 'open',
  Closed = 'closed',
  All = 'all',
}

export enum SortDirection {
  Ascending = 'asc',
  Descending = 'desc',
}

export enum TradeActivityType {
  Fill = 'fill',
  PartialFill = 'partial_fill',
}

export interface ProxyDispatcherDependencies {
  readonly create: (url: URL) => InstanceType<typeof Undici.Dispatcher>
  readonly destroy: (dispatcher: InstanceType<typeof Undici.Dispatcher>) => Promise<void>
}

export interface RateLimitEvidence {
  readonly limit?: string | undefined
  readonly remaining?: string | undefined
  readonly reset?: string | undefined
  readonly retryAfter?: string | undefined
}

export interface ReadEvidence {
  readonly requestId: string
  readonly status: number
  readonly contentHash: string
  readonly observedAt: string
  readonly rateLimit?: RateLimitEvidence | undefined
}

export interface ReadResult<A> {
  readonly value: A
  readonly evidence: ReadEvidence
}

export interface Account {
  readonly id: string
  readonly status: AccountStatus
  readonly currency: 'USD'
  readonly cashMicros: string
  readonly cashReportingQuantumMicros: CashReportingQuantum
  readonly equityMicros: string
  readonly lastEquityMicros: string
  readonly cryptoStatus: string | null
  readonly cryptoFeeTier: CryptoFeeTier | null
  readonly nonMarginableBuyingPowerMicros: string | null
  readonly buyingPowerMicros: string
  readonly accountBlocked: boolean
  readonly tradingBlocked: boolean
  readonly transfersBlocked?: boolean
  readonly tradeSuspendedByUser: boolean
  readonly shortingEnabled?: boolean
  readonly observedAt: string
}

export interface AccountConfigurationObservation {
  readonly schemaVersion: typeof accountConfigurationObservationSchemaVersion
  readonly source: typeof accountConfigurationObservationSource
  readonly requestHash: string
  readonly fractionalTrading: boolean
  readonly noShorting?: boolean
  readonly observedAt: string
  readonly normalizedResponseHash: string
}

export interface Position {
  readonly accountId: string
  readonly assetId: string
  readonly symbol: string
  readonly exchange: AssetExchange
  readonly assetClass: AssetClass.UsEquity | AssetClass.Crypto
  readonly side: PositionSide
  readonly quantityAtoms: string
  readonly averageEntryPriceMicros: string
  readonly costBasisMicros: string
  readonly marketPriceMicros: string
  readonly marketValueMicros: string
  readonly unrealizedPnlMicros: string
  readonly observedAt: string
}

export interface Order {
  readonly accountId: string
  readonly brokerOrderId: string
  readonly clientOrderId: string
  readonly createdAt: string
  readonly updatedAt?: string
  readonly submittedAt?: string
  readonly filledAt?: string
  readonly expiredAt?: string
  readonly canceledAt?: string
  readonly failedAt?: string
  readonly replacedAt?: string
  readonly replacedBy?: string
  readonly replaces?: string
  readonly assetId: string
  readonly symbol: string
  readonly assetClass: AssetClass.UsEquity | AssetClass.Crypto
  readonly quantityAtoms?: string
  readonly notionalMicros?: string
  readonly filledQuantityAtoms: string
  readonly filledAveragePriceMicros?: string
  readonly parentBrokerOrderId?: string
  readonly legs?: readonly Order[]
  readonly orderClass: OrderClass
  readonly orderType: OrderType
  readonly side: OrderSide
  readonly timeInForce: TimeInForce
  readonly limitPriceMicros?: string
  readonly stopPriceMicros?: string
  readonly status: OrderStatus
  readonly extendedHours: boolean
  readonly trailPercentMicros?: string
  readonly trailPriceMicros?: string
  readonly highWaterMarkMicros?: string
  readonly observedAt: string
}

export interface FeeActivity {
  readonly sourceCreatedAt?: string
  readonly cryptoCashFee?: true
  readonly coinDebit?: { readonly symbol: string; readonly quantityAtoms: string; readonly priceAtoms: string }
  readonly accountId: string
  readonly activityId: string
  readonly date: string
  readonly netAmountMicros: string
}

export interface FeeActivityPage {
  readonly items: readonly FeeActivity[]
  readonly nextPageToken?: string
}

export interface FillActivity {
  readonly accountId: string
  readonly activityId: string
  readonly cumulativeQuantityAtoms: string
  readonly leavesQuantityAtoms: string
  readonly priceAtoms: string
  readonly quantityAtoms: string
  readonly side: OrderSide
  readonly symbol: string
  readonly transactionTime: string
  readonly brokerOrderId: string
  readonly type: TradeActivityType
  readonly orderStatus?: OrderStatus
}

export interface FillActivityPage {
  readonly items: readonly FillActivity[]
  readonly nextPageToken?: string
}

export interface MarketCalendarQuery {
  readonly start: string
  readonly end: string
}

export enum AssetReadPurpose {
  EntryEligibility = 'entry-eligibility',
  ExecutionAuthorization = 'execution-authorization',
}

export interface AssetObservation {
  readonly schemaVersion: typeof assetObservationSchemaVersion
  readonly source: typeof assetObservationSource
  readonly requestedSymbol: string
  readonly requestHash: string
  readonly assetId: string
  readonly symbol: string
  readonly assetClass: AssetClass
  readonly exchange: AssetObservationExchange
  readonly status: AssetStatus
  readonly tradable: boolean
  readonly fractionable: boolean
  readonly minimumQuantityAtoms: string
  readonly quantityIncrementAtoms: string
  readonly priceIncrementAtoms: string
  readonly attributes: readonly string[]
  readonly equityShort?: { readonly marginable: boolean; readonly shortable: boolean; readonly easyToBorrow: boolean }
  readonly observedAt: string
  readonly normalizedResponseHash: string
}

export const MarketCalendarProviderSessionSchema = Schema.Struct({
  date: IsoDate,
  regularOpenAt: UtcInstantSchema,
  regularCloseAt: UtcInstantSchema,
  sessionOpenAt: UtcInstantSchema,
  sessionCloseAt: UtcInstantSchema,
})

export const MarketCalendarObservationSchema = Schema.Struct({
  schemaVersion: Schema.Literal(marketCalendarSchemaVersion),
  source: Schema.Literal(marketCalendarSource),
  requestedRange: Schema.Struct({ start: IsoDate, end: IsoDate }),
  timeZone: Schema.Literal('UTC'),
  sessions: Schema.Array(Schema.Struct({ date: IsoDate, openAt: UtcInstantSchema, closeAt: UtcInstantSchema })),
  providerSessions: Schema.Array(MarketCalendarProviderSessionSchema),
  normalizedResponseHash: Sha256Schema,
})
export interface MarketCalendarSession {
  readonly date: string
  readonly openAt: string
  readonly closeAt: string
}
export interface MarketCalendarObservation {
  readonly schemaVersion: typeof marketCalendarSchemaVersion
  readonly source: typeof marketCalendarSource
  readonly requestedRange: { readonly start: string; readonly end: string }
  readonly timeZone: 'UTC'
  readonly sessions: readonly MarketCalendarSession[]
  readonly providerSessions: readonly EquityProviderSession[]
  readonly normalizedResponseHash: string
}

export interface OrdersQuery {
  readonly status?: OrderCollection
  readonly limit?: number
  readonly after?: string
  readonly until?: string
  readonly direction?: SortDirection
  readonly side?: OrderSide
  readonly symbols?: readonly string[]
}

export interface FillActivitiesQuery {
  readonly date?: string
  readonly after?: string
  readonly until?: string
  readonly direction?: SortDirection
  readonly pageSize?: number
  readonly pageToken?: string
}

export type FeeActivitiesQuery = Pick<FillActivitiesQuery, 'date' | 'direction' | 'pageSize' | 'pageToken'>

export interface Observed<A> {
  readonly value: A
  readonly evidence: ReadEvidence
}

export interface OrderRead {
  readonly rows: readonly Observed<Order>[]
  readonly observedAt: string
}

export interface BrokerHistory {
  readonly orders: OrderRead
  readonly fills: readonly Observed<FillActivity>[]
  readonly fees: readonly Observed<FeeActivity>[]
}

export interface StableBrokerSnapshot {
  readonly account: ReadResult<Account>
  readonly positions: ReadResult<readonly Position[]>
  readonly history: BrokerHistory
}

export const mutationConsistencyDelayMs = 1_000

export interface BrokerSubmissionSnapshot {
  readonly account: ReadResult<Account>
  readonly positions: ReadResult<readonly Position[]>
  readonly openOrders: ReadResult<readonly Order[]>
}

/** Replay brokers retain their observation cut in process. */
export type BrokerReconciliationCut = BrokerObservationCut | symbol

export interface BrokerReadProjection {
  readonly healthSnapshot?: Effect.Effect<ObservedBrokerState, BrokerReadError>
  readonly reconciliationSnapshot: Effect.Effect<
    {
      readonly snapshot: StableBrokerSnapshot
      readonly complete: Effect.Effect<void, BrokerReadError>
      readonly cut?: BrokerReconciliationCut
    },
    BrokerReadError
  >
  readonly isReconciliationCurrent?: (
    cut: BrokerReconciliationCut,
    version: BrokerStateVersion,
  ) => Effect.Effect<boolean, BrokerReadError>
  readonly submissionSnapshot: (intentId: string) => Effect.Effect<BrokerSubmissionSnapshot, BrokerReadError>
  readonly prefetchAsset?: (symbol: string) => Effect.Effect<void>
  readonly fresh: BrokerReadShape
  readonly invalidate: Effect.Effect<void>
  readonly withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export interface BrokerReadShape {
  readonly projection?: BrokerReadProjection
  readonly account: Effect.Effect<ReadResult<Account>, BrokerReadError>
  readonly accountConfiguration: Effect.Effect<ReadResult<AccountConfigurationObservation>, BrokerReadError>
  readonly assetBySymbol: (
    symbol: string,
    purpose: AssetReadPurpose,
  ) => Effect.Effect<ReadResult<AssetObservation>, BrokerReadError>
  readonly positions: Effect.Effect<ReadResult<readonly Position[]>, BrokerReadError>
  readonly orders: (query?: OrdersQuery) => Effect.Effect<ReadResult<readonly Order[]>, BrokerReadError>
  readonly orderById: (orderId: string) => Effect.Effect<ReadResult<Order>, BrokerReadError>
  readonly orderByClientId: (clientOrderId: string) => Effect.Effect<ReadResult<Order>, BrokerReadError>
  readonly feeActivities: (query?: FeeActivitiesQuery) => Effect.Effect<ReadResult<FeeActivityPage>, BrokerReadError>
  readonly fillActivities: (query?: FillActivitiesQuery) => Effect.Effect<ReadResult<FillActivityPage>, BrokerReadError>
  readonly accountActivity?: Effect.Effect<import('../activities').AccountActivityCut, BrokerReadError>
  readonly retainedFeeWitnesses?: Effect.Effect<import('../activities').RetainedFeeWitnesses, BrokerReadError>
  readonly marketCalendar: (
    query: MarketCalendarQuery,
  ) => Effect.Effect<ReadResult<MarketCalendarObservation>, BrokerReadError>
}

export interface FillExecution extends Omit<FillActivity, 'activityId'> {
  readonly executionId: string
}

export class BrokerRead extends Context.Service<BrokerRead, BrokerReadShape>()(
  '@proompteng/bayn/broker/alpaca/model/BrokerRead',
) {}

export interface ReadPreflight {
  readonly provider: BrokerProvider
  readonly environment: BrokerEnvironment
  readonly baseUrl: string
  readonly accountId: string
  readonly accountStatus: AccountStatus.Active
  readonly accountBlocked: false
  readonly tradingBlocked: false
  readonly tradeSuspendedByUser: false
  readonly accountHash: string
  readonly fractionalTrading: boolean
  readonly accountConfigurationHash: string
  readonly positionCount: number
  readonly positionsHash: string
  readonly openOrderCount: number
  readonly recentOrderCount: number
  readonly ordersHash: string
  readonly fillCount: number
  readonly fillsHash: string
  readonly orderById: 'MATCHED' | 'NOT_FOUND'
  readonly orderByClientId: 'MATCHED' | 'NOT_FOUND'
}

export const AccountResponseSchema = Schema.Struct({
  id: Uuid,
  account_number: NonEmptyString,
  status: Schema.Enum(AccountStatus),
  currency: Schema.Literal('USD'),
  cash: Decimal,
  equity: Decimal,
  last_equity: Decimal,
  buying_power: Decimal,
  non_marginable_buying_power: Schema.optionalKey(Decimal),
  crypto_status: Schema.optionalKey(Schema.String),
  crypto_tier: Schema.optionalKey(Schema.NullOr(CryptoFeeTierSchema)),
  account_blocked: Schema.Boolean,
  trading_blocked: Schema.Boolean,
  transfers_blocked: Schema.optionalKey(Schema.Boolean),
  trade_suspended_by_user: Schema.Boolean,
  shorting_enabled: Schema.optionalKey(Schema.Boolean),
})

export const AccountConfigurationResponseSchema = Schema.Struct({
  fractional_trading: Schema.Boolean,
  no_shorting: Schema.optionalKey(Schema.Boolean),
})

export const PositionResponseSchema = Schema.Struct({
  asset_id: Uuid,
  symbol: ResponseSymbol,
  exchange: Schema.Enum(AssetExchange),
  asset_class: Schema.Enum(AssetClass),
  avg_entry_price: Decimal,
  cost_basis: Decimal,
  qty: Decimal,
  side: Schema.Enum(PositionSide),
  market_value: Decimal,
  unrealized_pl: Decimal,
  current_price: Decimal,
})

export const AssetResponseSchema = Schema.Struct({
  id: Uuid,
  class: Schema.Enum(AssetClass),
  exchange: Schema.Union([
    Schema.Literal(AssetExchange.Amex),
    Schema.Literal(AssetExchange.Arca),
    Schema.Literal(AssetExchange.Ascx),
    Schema.Literal(AssetExchange.Bats),
    Schema.Literal(AssetExchange.Nyse),
    Schema.Literal(AssetExchange.Nasdaq),
    Schema.Literal(AssetExchange.NyseArca),
    Schema.Literal(AssetExchange.Ftxu),
    Schema.Literal(AssetExchange.Coinbase),
    Schema.Literal(AssetExchange.Gnss),
    Schema.Literal(AssetExchange.Erisx),
    Schema.Literal(AssetExchange.Otc),
    Schema.Literal(AssetExchange.Crypto),
  ]),
  symbol: ResponseSymbol,
  status: Schema.Enum(AssetStatus),
  tradable: Schema.Boolean,
  fractionable: Schema.Boolean,
  marginable: Schema.optionalKey(Schema.Boolean),
  shortable: Schema.optionalKey(Schema.Boolean),
  borrow_status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  min_order_size: Schema.optionalKey(Decimal),
  min_trade_increment: Schema.optionalKey(Decimal),
  price_increment: Schema.optionalKey(Decimal),
  attributes: Schema.optionalKey(Schema.NullOr(Schema.Array(NonEmptyString))),
})

export const RetainedAssetResponseSchema = Schema.Struct({
  ...AssetResponseSchema.fields,
  easy_to_borrow: Schema.optionalKey(Schema.Boolean),
})

const OrderLeafResponseSchema = Schema.Struct({
  id: Uuid,
  client_order_id: ExternalClientOrderId,
  created_at: Timestamp,
  updated_at: Schema.optionalKey(Schema.NullOr(Timestamp)),
  submitted_at: Schema.optionalKey(Schema.NullOr(Timestamp)),
  filled_at: Schema.NullOr(Timestamp),
  expired_at: Schema.NullOr(Timestamp),
  canceled_at: Schema.NullOr(Timestamp),
  failed_at: Schema.NullOr(Timestamp),
  replaced_at: Schema.NullOr(Timestamp),
  replaced_by: Schema.NullOr(Uuid),
  replaces: Schema.NullOr(Uuid),
  asset_id: Uuid,
  symbol: ResponseSymbol,
  asset_class: Schema.Enum(AssetClass),
  notional: Schema.NullOr(Decimal),
  qty: Schema.NullOr(Decimal),
  filled_qty: Decimal,
  filled_avg_price: Schema.NullOr(Decimal),
  order_class: Schema.Union([Schema.Literal(''), Schema.Enum(OrderClass)]),
  order_type: Schema.optionalKey(Schema.Enum(OrderType)),
  type: Schema.Enum(OrderType),
  side: Schema.Enum(OrderSide),
  time_in_force: Schema.Enum(TimeInForce),
  limit_price: Schema.NullOr(Decimal),
  stop_price: Schema.NullOr(Decimal),
  status: Schema.Enum(OrderStatus),
  extended_hours: Schema.Boolean,
  legs: Schema.Null,
  trail_percent: Schema.NullOr(Decimal),
  trail_price: Schema.NullOr(Decimal),
  hwm: Schema.NullOr(Decimal),
})

export const OrderResponseSchema = Schema.Struct({
  ...OrderLeafResponseSchema.fields,
  legs: Schema.NullOr(Schema.Array(OrderLeafResponseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2))),
})

const FeeActivityResponseBase = {
  id: ActivityId,
  account_id: Schema.optionalKey(Uuid),
  date: IsoDate,
  net_amount: Decimal,
}
export const FeeActivityResponseSchema = Schema.Union([
  Schema.Struct({ ...FeeActivityResponseBase, activity_type: Schema.Literal('FEE') }),
  Schema.Struct({
    ...FeeActivityResponseBase,
    activity_type: Schema.Literal('CFEE'),
    created_at: Timestamp,
    symbol: ResponseSymbol,
    qty: Decimal,
    price: Decimal,
  }),
  Schema.Struct({
    ...FeeActivityResponseBase,
    activity_type: Schema.Literal('CFEE'),
    created_at: Timestamp,
    symbol: Schema.optionalKey(Schema.Literal('USD')),
    qty: Schema.optionalKey(Schema.Never),
    price: Schema.optionalKey(Schema.Never),
  }),
])
export const decodeFeeActivities = Schema.decodeUnknownResult(
  Schema.Array(FeeActivityResponseSchema),
  responseParseOptions,
)

// Preserve unfamiliar non-trade activity types so a financial proof can reject unsupported movements.
const decodeNonTradeActivities = Schema.decodeUnknownResult(
  Schema.Array(
    Schema.Struct({
      id: ActivityId,
      account_id: Schema.optionalKey(Uuid),
      activity_type: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z_0-9]{0,31}$/)),
      date: Schema.optionalKey(Schema.Union([IsoDate, Timestamp])),
      created_at: Schema.optionalKey(Timestamp),
      net_amount: Schema.optionalKey(Schema.NullOr(Decimal)),
    }),
  ).check(Schema.isMaxLength(defaultFillActivitiesPageSize)),
  responseParseOptions,
)

const ActivityPageBody = Schema.Array(Schema.Unknown).check(Schema.isMaxLength(defaultFillActivitiesPageSize))
const decodeActivityPageBody = Schema.decodeUnknownResult(ActivityPageBody)
export const decodeNonTradeActivityPage = (input: unknown) =>
  Result.gen(function* () {
    const body = yield* decodeActivityPageBody(input)
    const rows = yield* decodeNonTradeActivities(body)
    return { body, rows }
  })

const NonTradeActivityWindow = Schema.Struct({ after: UtcInstantSchema, until: UtcInstantSchema }).check(
  Schema.makeFilter((window) => window.after < window.until || 'must be an ordered creation-time window'),
)
export const decodeNonTradeActivityWindow = Schema.decodeUnknownResult(NonTradeActivityWindow, inputParseOptions)

const ActivityRead = Schema.Struct({
  requestId: RequestId,
  status: Schema.Literal(200),
  contentHash: Sha256Schema,
  observedAt: UtcInstantSchema,
  rateLimit: Schema.optionalKey(
    Schema.Struct({
      limit: Schema.optionalKey(Schema.String),
      remaining: Schema.optionalKey(Schema.String),
      reset: Schema.optionalKey(Schema.String),
      retryAfter: Schema.optionalKey(Schema.String),
    }),
  ),
})

const ActivityPass = Schema.NonEmptyArray(
  Schema.Struct({
    pageToken: Schema.NullOr(ActivityId),
    evidence: ActivityRead,
    body: ActivityPageBody,
  }),
).check(Schema.isMaxLength(100))

export const NonTradeActivityStatementSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.alpaca-non-trade-activity-statement.v2'),
  accountIdentityHash: Sha256Schema,
  window: NonTradeActivityWindow,
  accountRead: ActivityRead,
  accountBody: Schema.Unknown,
  firstPass: ActivityPass,
  secondPass: ActivityPass,
  observedAt: UtcInstantSchema,
})
const decodeStatementAccount = Schema.decodeUnknownResult(Schema.Struct({ id: NonEmptyString }))

export const nonTradeActivityInScope = (
  row: Result.Result.Success<ReturnType<typeof decodeNonTradeActivities>>[number],
  accountId: string,
  window: typeof NonTradeActivityWindow.Type,
) => {
  const createdAt = row.created_at === undefined ? null : parseUtcMillis(row.created_at)
  const afterMs = parseUtcMillis(window.after)
  const untilMs = parseUtcMillis(window.until)
  return (
    row.activity_type !== 'FILL' &&
    (row.account_id === undefined || row.account_id === accountId) &&
    (createdAt === null ||
      (createdAt !== undefined &&
        afterMs !== undefined &&
        untilMs !== undefined &&
        createdAt >= afterMs &&
        createdAt < untilMs))
  )
}

export const verifyNonTradeActivityStatement = (
  statement: typeof NonTradeActivityStatementSchema.Type,
  accountId: string,
) =>
  Result.gen(function* () {
    const account = decodeStatementAccount(statement.accountBody)
    const accountBodyHash = canonicalHashV1Result(statement.accountBody)
    if (
      Result.isFailure(account) ||
      account.success.id !== accountId ||
      Result.isFailure(accountBodyHash) ||
      accountBodyHash.success !== statement.accountRead.contentHash
    )
      return yield* Result.fail('Alpaca account body differs from its recorded response or registered account')
    if (statement.accountRead.observedAt < statement.window.until)
      return yield* Result.fail('Alpaca account read predates the activity window')
    let observedAt = statement.accountRead.observedAt
    const scan = (pass: typeof ActivityPass.Type) => {
      const seen = new Set<string>()
      const activities = []
      let token: string | null = null
      for (const [index, page] of pass.entries()) {
        const hash = canonicalHashV1Result(page.body)
        const rows = decodeNonTradeActivities(page.body)
        if (Result.isFailure(hash) || hash.success !== page.evidence.contentHash || Result.isFailure(rows))
          return Result.fail('Alpaca activity page body differs from its recorded response')
        const last = rows.success.at(-1)
        if (
          page.pageToken !== token ||
          page.evidence.observedAt < observedAt ||
          page.evidence.observedAt > statement.observedAt ||
          (last === undefined) !== (index === pass.length - 1)
        )
          return Result.fail('Alpaca activity page cursors, clocks or terminal page differ')
        observedAt = page.evidence.observedAt
        token = last?.id ?? null
        for (const row of rows.success) {
          if (seen.has(row.id) || !nonTradeActivityInScope(row, accountId, statement.window))
            return Result.fail('Alpaca activity page contains an out-of-scope or repeated activity')
          seen.add(row.id)
          activities.push({
            activityId: row.id,
            activityType: row.activity_type,
            date: row.date ?? null,
            netAmount: row.net_amount ?? null,
            createdAt: row.created_at ?? null,
          })
        }
      }
      return Result.succeed(activities.sort((left, right) => compareCodePoint(left.activityId, right.activityId)))
    }
    const activities = yield* scan(statement.firstPass)
    const descending = yield* scan(statement.secondPass)
    if (!canonicalJsonEqualV1(activities, descending))
      return yield* Result.fail('Alpaca activity history changed between pagination passes')
    const sourceHash = yield* Result.mapError(
      canonicalHashV1Result(statement),
      () => 'Alpaca activity statement cannot be canonically hashed',
    )
    return {
      accountIdentityHash: statement.accountIdentityHash,
      window: statement.window,
      observedAt: statement.observedAt,
      sourceHash,
      activities,
    }
  })

export const FillActivityResponseSchema = Schema.Struct({
  activity_type: Schema.Literal('FILL'),
  id: ActivityId,
  account_id: Schema.optionalKey(Uuid),
  cum_qty: Decimal,
  leaves_qty: Decimal,
  price: Decimal,
  qty: Decimal,
  side: Schema.Enum(TradeActivitySide),
  symbol: ResponseSymbol,
  transaction_time: Timestamp,
  order_id: Uuid,
  type: Schema.Enum(TradeActivityType),
  order_status: Schema.optionalKey(Schema.Enum(OrderStatus)),
})

const MarketTimeSchema = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/))
const FullSessionTimeSchema = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3])[0-5]\d$/))
export const MarketCalendarResponseSchema = Schema.Array(
  Schema.Struct({
    date: IsoDate,
    open: MarketTimeSchema,
    close: MarketTimeSchema,
    session_open: FullSessionTimeSchema,
    session_close: FullSessionTimeSchema,
  }),
)

export const ResponseHeadersSchema = Schema.Struct({
  'x-request-id': RequestId,
  'x-ratelimit-limit': Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/))),
  'x-ratelimit-remaining': Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/))),
  'x-ratelimit-reset': Schema.optionalKey(NonEmptyString),
  'retry-after': Schema.optionalKey(NonEmptyString),
})

export const ErrorResponseSchema = Schema.Struct({
  code: ErrorCode,
  message: ErrorMessage,
})

const OrdersQuerySchema = Schema.Struct({
  status: Schema.optionalKey(Schema.Enum(OrderCollection)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  after: Schema.optionalKey(Timestamp),
  until: Schema.optionalKey(Timestamp),
  direction: Schema.optionalKey(Schema.Enum(SortDirection)),
  side: Schema.optionalKey(Schema.Enum(OrderSide)),
  symbols: Schema.optionalKey(
    Schema.Array(SymbolName).check(Schema.isMinLength(1), Schema.isUnique(), Schema.isMaxLength(500)),
  ),
})

const FillActivitiesQueryBase = Schema.Struct({
  date: Schema.optionalKey(IsoDate),
  after: Schema.optionalKey(Timestamp),
  until: Schema.optionalKey(Timestamp),
  direction: Schema.optionalKey(Schema.Enum(SortDirection)),
  pageSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  pageToken: Schema.optionalKey(ActivityId),
})
const FillActivitiesQuerySchema = FillActivitiesQueryBase.check(
  Schema.makeFilter((query: typeof FillActivitiesQueryBase.Type) =>
    query.date !== undefined && (query.after !== undefined || query.until !== undefined)
      ? [{ path: ['date'], issue: 'cannot be combined with after or until' }]
      : [],
  ),
)
const FeeActivitiesQuerySchema = Schema.Struct({
  date: FillActivitiesQueryBase.fields.date,
  direction: FillActivitiesQueryBase.fields.direction,
  pageSize: FillActivitiesQueryBase.fields.pageSize,
  pageToken: FillActivitiesQueryBase.fields.pageToken,
})

export const MarketCalendarQueryBase = Schema.Struct({
  start: IsoDate,
  end: IsoDate,
})
const MarketCalendarQuerySchema = MarketCalendarQueryBase.check(
  Schema.makeFilter((query: typeof MarketCalendarQueryBase.Type) => {
    if (query.start > query.end) {
      return [{ path: ['end'], issue: 'must be on or after start' }]
    }
    const inclusiveDays =
      (Date.parse(`${query.end}T00:00:00.000Z`) - Date.parse(`${query.start}T00:00:00.000Z`)) / millisecondsPerDay + 1
    return inclusiveDays > maxMarketCalendarRangeDays
      ? [{ path: ['end'], issue: `range must not exceed ${maxMarketCalendarRangeDays} inclusive calendar days` }]
      : []
  }),
)

export type Decoder<A> = (input: unknown) => Result.Result<A, Schema.SchemaError>

export const decodeAccount = Schema.decodeUnknownResult(AccountResponseSchema, responseParseOptions)

export const decodeAccountConfiguration = Schema.decodeUnknownResult(
  AccountConfigurationResponseSchema,
  responseParseOptions,
)

export const decodeAsset = Schema.decodeUnknownResult(AssetResponseSchema, responseParseOptions)

export const decodePositions = Schema.decodeUnknownResult(Schema.Array(PositionResponseSchema), responseParseOptions)

export const decodeOrders = Schema.decodeUnknownResult(Schema.Array(OrderResponseSchema), responseParseOptions)

export const decodeOrder = Schema.decodeUnknownResult(OrderResponseSchema, responseParseOptions)

export const decodeFillActivities = Schema.decodeUnknownResult(
  Schema.Array(FillActivityResponseSchema),
  responseParseOptions,
)

export const decodeMarketCalendar = Schema.decodeUnknownResult(MarketCalendarResponseSchema, responseParseOptions)

export const decodeErrorResponse = Schema.decodeUnknownResult(ErrorResponseSchema, responseParseOptions)

export const decodeOrdersQuery = Schema.decodeUnknownResult(OrdersQuerySchema, inputParseOptions)

export const decodeFillActivitiesQuery = Schema.decodeUnknownResult(FillActivitiesQuerySchema, inputParseOptions)
export const decodeFeeActivitiesQuery = Schema.decodeUnknownResult(FeeActivitiesQuerySchema, inputParseOptions)

export const decodeMarketCalendarQuery = Schema.decodeUnknownResult(MarketCalendarQuerySchema, inputParseOptions)

export const decodeAssetSymbol = Schema.decodeUnknownResult(SymbolName)

export const decodeOrderId = Schema.decodeUnknownResult(Uuid)

export const decodeExternalClientOrderId = Schema.decodeUnknownResult(ExternalClientOrderId)
