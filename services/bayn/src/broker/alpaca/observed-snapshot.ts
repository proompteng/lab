import { types } from 'node:util'
import { ObservedFeeActivitySchema } from '../fee-activity'
import { Context, Effect, Result, Schema } from 'effect'

import {
  Sha256Schema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  isIsoDate,
  isUtcInstant,
  isUtcOrderTimestamp,
  isUtcSourceTimestamp,
  strictParseOptions,
} from '../../schemas'
import { yieldToEventLoop } from '../../event-loop-yield'
import { freezeMaterialization, freezeMaterializationEffect, isFrozenEvidence } from '../../immutable-evidence'
import { createInternalFlag, createInternalSlot, hasOnlyInternalNonEnumerableDataSymbols } from '../../internal-brand'
import { parseUtcMillis } from '../../time'
import { BrokerReadError, BrokerReadErrorKind, cashFeesPending, type BrokerPollFailureReason } from './failures'
import { CashReportingQuantumSchema } from './cash-reporting'
import { CryptoFeeTierSchema } from '../crypto-fees'
import type { BrokerStateVersion } from '../../execution/broker-state-cache'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderType,
  OrderSide,
  OrderStatus,
  PositionSide,
  TimeInForce,
  TradeActivityType,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  type StableBrokerSnapshot,
  type ReadResult,
  type AccountConfigurationObservation,
  type Order,
  type FillActivityPage,
} from './model'

export const maximumBrokerObservationAgeMs = 60_000

const micros = Schema.String.check(Schema.isPattern(/^-?\d+$/))
const evidence = Schema.Struct({
  requestId: Schema.String,
  status: Schema.Int,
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
const observed = <S extends Schema.Top>(value: S) => Schema.Struct({ value, evidence })
const account = Schema.Struct({
  id: Schema.String,
  status: Schema.Enum(AccountStatus),
  currency: Schema.Literal('USD'),
  cashMicros: micros,
  cashReportingQuantumMicros: CashReportingQuantumSchema,
  equityMicros: micros,
  lastEquityMicros: micros,
  cryptoStatus: Schema.NullOr(Schema.String),
  cryptoFeeTier: Schema.NullOr(CryptoFeeTierSchema),
  nonMarginableBuyingPowerMicros: Schema.NullOr(micros),
  buyingPowerMicros: micros,
  accountBlocked: Schema.Boolean,
  tradingBlocked: Schema.Boolean,
  transfersBlocked: Schema.optionalKey(Schema.Boolean),
  tradeSuspendedByUser: Schema.Boolean,
  shortingEnabled: Schema.optionalKey(Schema.Boolean),
  observedAt: UtcInstantSchema,
})
const position = Schema.Struct({
  accountId: Schema.String,
  assetId: Schema.String,
  symbol: Schema.String,
  exchange: Schema.Enum(AssetExchange),
  assetClass: Schema.Literals([AssetClass.UsEquity, AssetClass.Crypto]),
  side: Schema.Enum(PositionSide),
  quantityAtoms: micros,
  averageEntryPriceMicros: micros,
  costBasisMicros: micros,
  marketPriceMicros: micros,
  marketValueMicros: micros,
  unrealizedPnlMicros: micros,
  observedAt: UtcInstantSchema,
})
const orderLeaf = Schema.Struct({
  accountId: Schema.String,
  brokerOrderId: Schema.String,
  parentBrokerOrderId: Schema.optionalKey(Schema.String),
  clientOrderId: Schema.String,
  createdAt: UtcSourceTimestampSchema,
  updatedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  submittedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  filledAt: Schema.optionalKey(UtcSourceTimestampSchema),
  expiredAt: Schema.optionalKey(UtcSourceTimestampSchema),
  canceledAt: Schema.optionalKey(UtcSourceTimestampSchema),
  failedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  replacedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  replacedBy: Schema.optionalKey(Schema.String),
  replaces: Schema.optionalKey(Schema.String),
  assetId: Schema.String,
  symbol: Schema.String,
  assetClass: Schema.Literals([AssetClass.UsEquity, AssetClass.Crypto]),
  quantityAtoms: Schema.optionalKey(micros),
  notionalMicros: Schema.optionalKey(micros),
  filledQuantityAtoms: micros,
  filledAveragePriceMicros: Schema.optionalKey(micros),
  orderClass: Schema.Enum(OrderClass),
  orderType: Schema.Enum(OrderType),
  side: Schema.Enum(OrderSide),
  timeInForce: Schema.Enum(TimeInForce),
  limitPriceMicros: Schema.optionalKey(micros),
  stopPriceMicros: Schema.optionalKey(micros),
  status: Schema.Enum(OrderStatus),
  extendedHours: Schema.Boolean,
  trailPercentMicros: Schema.optionalKey(micros),
  trailPriceMicros: Schema.optionalKey(micros),
  highWaterMarkMicros: Schema.optionalKey(micros),
  observedAt: UtcInstantSchema,
})
const order = Schema.Struct({
  ...orderLeaf.fields,
  legs: Schema.optionalKey(Schema.Array(orderLeaf).check(Schema.isMaxLength(2))),
})
export const BrokerOrderReadResultSchema = observed(order)
const fill = Schema.Struct({
  accountId: Schema.String,
  activityId: Schema.String,
  cumulativeQuantityAtoms: micros,
  leavesQuantityAtoms: micros,
  priceAtoms: micros,
  quantityAtoms: micros,
  side: Schema.Enum(OrderSide),
  symbol: Schema.String,
  transactionTime: UtcSourceTimestampSchema,
  brokerOrderId: Schema.String,
  type: Schema.Enum(TradeActivityType),
  orderStatus: Schema.optionalKey(Schema.Enum(OrderStatus)),
})
const configuration = Schema.Struct({
  schemaVersion: Schema.Literal(accountConfigurationObservationSchemaVersion),
  source: Schema.Literal(accountConfigurationObservationSource),
  requestHash: Sha256Schema,
  fractionalTrading: Schema.Boolean,
  noShorting: Schema.optionalKey(Schema.Boolean),
  observedAt: UtcInstantSchema,
  normalizedResponseHash: Sha256Schema,
})

export interface ObservedBrokerSnapshot {
  readonly snapshot: StableBrokerSnapshot
  readonly configuration: ReadResult<AccountConfigurationObservation>
  readonly openOrders: ReadResult<readonly Order[]>
  readonly recentOrders: ReadResult<readonly Order[]>
  readonly recentFills: ReadResult<FillActivityPage>
  readonly pendingCashFeeCount: number
  readonly startedAt: string
  readonly completedAt: string
  readonly observedAt: string
}

export const ObservedBrokerSnapshotSchema = Schema.Struct({
  snapshot: Schema.Struct({
    account: observed(account),
    positions: observed(Schema.Array(position)),
    history: Schema.Struct({
      orders: Schema.Struct({ rows: Schema.Array(observed(order)), observedAt: UtcInstantSchema }),
      fills: Schema.Array(observed(fill)),
      fees: Schema.Array(observed(ObservedFeeActivitySchema)),
    }),
  }),
  configuration: observed(configuration),
  openOrders: observed(Schema.Array(order)),
  recentOrders: observed(Schema.Array(order)),
  recentFills: observed(Schema.Struct({ items: Schema.Array(fill), nextPageToken: Schema.optionalKey(Schema.String) })),
  pendingCashFeeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  observedAt: UtcInstantSchema,
}) satisfies Schema.Schema<ObservedBrokerSnapshot>

export const ObservedBrokerStateSchema = Schema.Struct({
  ...ObservedBrokerSnapshotSchema.fields,
  snapshot: Schema.Struct({
    account: ObservedBrokerSnapshotSchema.fields.snapshot.fields.account,
    positions: ObservedBrokerSnapshotSchema.fields.snapshot.fields.positions,
  }),
}) satisfies Schema.Schema<ObservedBrokerState>
export type ObservedBrokerState = Omit<ObservedBrokerSnapshot, 'snapshot'> & {
  readonly snapshot: Pick<StableBrokerSnapshot, 'account' | 'positions'>
}

export const observedBrokerState = (value: ObservedBrokerSnapshot): ObservedBrokerState => ({
  snapshot: { account: value.snapshot.account, positions: value.snapshot.positions },
  configuration: value.configuration,
  openOrders: value.openOrders,
  recentOrders: value.recentOrders,
  recentFills: value.recentFills,
  pendingCashFeeCount: value.pendingCashFeeCount,
  startedAt: value.startedAt,
  completedAt: value.completedAt,
  observedAt: value.observedAt,
})

const decodeObservedBrokerSnapshotSchema = Schema.decodeUnknownResult(ObservedBrokerSnapshotSchema, strictParseOptions)

const microsPattern = /^-?\d+$/
const canonicalSignedIntegerPattern = /^(?:0|-?[1-9][0-9]*)$/
const positiveMicrosPattern = /^[1-9][0-9]*$/
const sha256Pattern = /^[a-f0-9]{64}$/
const instrumentSymbolPattern = /^(?!(?:BTCUSD|ETHUSD|SOLUSD)$)(?:[A-Z][A-Z0-9.-]{0,15}|(?:BTC|ETH|SOL)\/USD)$/
const cashReportingQuantumValues = new Set<unknown>(['1', '10', '100', '1000', '10000'])
const accountStatusValues = new Set<unknown>(Object.values(AccountStatus))
const assetExchangeValues = new Set<unknown>(Object.values(AssetExchange))
const positionSideValues = new Set<unknown>(Object.values(PositionSide))
const orderClassValues = new Set<unknown>(Object.values(OrderClass))
const orderTypeValues = new Set<unknown>(Object.values(OrderType))
const orderSideValues = new Set<unknown>(Object.values(OrderSide))
const timeInForceValues = new Set<unknown>(Object.values(TimeInForce))
const orderStatusValues = new Set<unknown>(Object.values(OrderStatus))
const tradeActivityTypeValues = new Set<unknown>(Object.values(TradeActivityType))

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) && hasOnlyInternalNonEnumerableDataSymbols(value)
}

const ownKeyCount = (value: Record<string, unknown>): number => Object.keys(value).length

const isWellFormedString = (value: unknown): value is string => typeof value === 'string' && value.isWellFormed()

const isStrictNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.trim() === value && value.isWellFormed()

const isMicrosString = (value: unknown): value is string => typeof value === 'string' && microsPattern.test(value)

const isSha256String = (value: unknown): value is string => typeof value === 'string' && sha256Pattern.test(value)

interface FastInstantMemo {
  lastUtcInstant: string | undefined
  lastUtcSource: string | undefined
  prevUtcSource: string | undefined
}

const makeFastInstantMemo = (): FastInstantMemo => ({
  lastUtcInstant: undefined,
  lastUtcSource: undefined,
  prevUtcSource: undefined,
})

const checkUtcInstant = (value: unknown, memo: FastInstantMemo): value is string => {
  if (typeof value !== 'string') return false
  if (value === memo.lastUtcInstant) return true
  if (!isUtcInstant(value)) return false
  memo.lastUtcInstant = value
  return true
}

const checkUtcSource = (value: unknown, memo: FastInstantMemo): value is string => {
  if (typeof value !== 'string') return false
  if (value === memo.lastUtcSource || value === memo.prevUtcSource) return true
  if (!isUtcSourceTimestamp(value)) return false
  memo.prevUtcSource = memo.lastUtcSource
  memo.lastUtcSource = value
  return true
}

const isAssetClass = (value: unknown): boolean => value === AssetClass.UsEquity || value === AssetClass.Crypto

const isCryptoFeeTier = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 8

const isValidEvidence = (value: unknown, memo: FastInstantMemo): boolean => {
  if (!isPlainRecord(value)) return false
  if (!isWellFormedString(value['requestId'])) return false
  const status = value['status']
  if (typeof status !== 'number' || !Number.isSafeInteger(status)) return false
  if (!isSha256String(value['contentHash'])) return false
  if (!checkUtcInstant(value['observedAt'], memo)) return false
  let expectedKeys = 4
  if (Object.hasOwn(value, 'rateLimit')) {
    expectedKeys = 5
    const rateLimit = value['rateLimit']
    if (!isPlainRecord(rateLimit)) return false
    let rateKeys = 0
    if (Object.hasOwn(rateLimit, 'limit')) {
      if (!isWellFormedString(rateLimit['limit'])) return false
      rateKeys++
    }
    if (Object.hasOwn(rateLimit, 'remaining')) {
      if (!isWellFormedString(rateLimit['remaining'])) return false
      rateKeys++
    }
    if (Object.hasOwn(rateLimit, 'reset')) {
      if (!isWellFormedString(rateLimit['reset'])) return false
      rateKeys++
    }
    if (Object.hasOwn(rateLimit, 'retryAfter')) {
      if (!isWellFormedString(rateLimit['retryAfter'])) return false
      rateKeys++
    }
    if (ownKeyCount(rateLimit) !== rateKeys) return false
  }
  return ownKeyCount(value) === expectedKeys
}

const isValidObserved = (value: unknown, checkValue: (inner: unknown) => boolean, memo: FastInstantMemo): boolean =>
  isPlainRecord(value) &&
  ownKeyCount(value) === 2 &&
  Object.hasOwn(value, 'value') &&
  Object.hasOwn(value, 'evidence') &&
  isValidEvidence(value['evidence'], memo) &&
  checkValue(value['value'])

const isValidAccount = (value: unknown, memo: FastInstantMemo): boolean => {
  if (!isPlainRecord(value)) return false
  if (
    !isWellFormedString(value['id']) ||
    !accountStatusValues.has(value['status']) ||
    value['currency'] !== 'USD' ||
    !isMicrosString(value['cashMicros']) ||
    !cashReportingQuantumValues.has(value['cashReportingQuantumMicros']) ||
    !isMicrosString(value['equityMicros']) ||
    !isMicrosString(value['lastEquityMicros']) ||
    (value['cryptoStatus'] !== null && !isWellFormedString(value['cryptoStatus'])) ||
    (value['cryptoFeeTier'] !== null && !isCryptoFeeTier(value['cryptoFeeTier'])) ||
    (value['nonMarginableBuyingPowerMicros'] !== null && !isMicrosString(value['nonMarginableBuyingPowerMicros'])) ||
    !isMicrosString(value['buyingPowerMicros']) ||
    typeof value['accountBlocked'] !== 'boolean' ||
    typeof value['tradingBlocked'] !== 'boolean' ||
    typeof value['tradeSuspendedByUser'] !== 'boolean' ||
    !checkUtcInstant(value['observedAt'], memo)
  ) {
    return false
  }
  let expectedKeys = 15
  if (Object.hasOwn(value, 'transfersBlocked')) {
    if (typeof value['transfersBlocked'] !== 'boolean') return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'shortingEnabled')) {
    if (typeof value['shortingEnabled'] !== 'boolean') return false
    expectedKeys++
  }
  return ownKeyCount(value) === expectedKeys
}

const isValidPosition = (value: unknown, memo: FastInstantMemo): boolean =>
  isPlainRecord(value) &&
  ownKeyCount(value) === 13 &&
  isWellFormedString(value['accountId']) &&
  isWellFormedString(value['assetId']) &&
  isWellFormedString(value['symbol']) &&
  assetExchangeValues.has(value['exchange']) &&
  isAssetClass(value['assetClass']) &&
  positionSideValues.has(value['side']) &&
  isMicrosString(value['quantityAtoms']) &&
  isMicrosString(value['averageEntryPriceMicros']) &&
  isMicrosString(value['costBasisMicros']) &&
  isMicrosString(value['marketPriceMicros']) &&
  isMicrosString(value['marketValueMicros']) &&
  isMicrosString(value['unrealizedPnlMicros']) &&
  checkUtcInstant(value['observedAt'], memo)

const isValidOrderLeaf = (
  value: unknown,
  memo: FastInstantMemo,
  allowLegs: boolean,
  requireObservedAt = true,
): boolean => {
  if (!isPlainRecord(value)) return false
  if (
    !isWellFormedString(value['accountId']) ||
    !isWellFormedString(value['brokerOrderId']) ||
    !isWellFormedString(value['clientOrderId']) ||
    !checkUtcSource(value['createdAt'], memo) ||
    !isWellFormedString(value['assetId']) ||
    !isWellFormedString(value['symbol']) ||
    !isAssetClass(value['assetClass']) ||
    !isMicrosString(value['filledQuantityAtoms']) ||
    !orderClassValues.has(value['orderClass']) ||
    !orderTypeValues.has(value['orderType']) ||
    !orderSideValues.has(value['side']) ||
    !timeInForceValues.has(value['timeInForce']) ||
    !orderStatusValues.has(value['status']) ||
    typeof value['extendedHours'] !== 'boolean' ||
    (requireObservedAt ? !checkUtcInstant(value['observedAt'], memo) : Object.hasOwn(value, 'observedAt'))
  ) {
    return false
  }
  let expectedKeys = requireObservedAt ? 15 : 14
  if (Object.hasOwn(value, 'parentBrokerOrderId')) {
    if (!isWellFormedString(value['parentBrokerOrderId'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'updatedAt')) {
    if (!checkUtcSource(value['updatedAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'submittedAt')) {
    if (!checkUtcSource(value['submittedAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'filledAt')) {
    if (!checkUtcSource(value['filledAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'expiredAt')) {
    if (!checkUtcSource(value['expiredAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'canceledAt')) {
    if (!checkUtcSource(value['canceledAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'failedAt')) {
    if (!checkUtcSource(value['failedAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'replacedAt')) {
    if (!checkUtcSource(value['replacedAt'], memo)) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'replacedBy')) {
    if (!isWellFormedString(value['replacedBy'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'replaces')) {
    if (!isWellFormedString(value['replaces'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'quantityAtoms')) {
    if (!isMicrosString(value['quantityAtoms'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'notionalMicros')) {
    if (!isMicrosString(value['notionalMicros'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'filledAveragePriceMicros')) {
    if (!isMicrosString(value['filledAveragePriceMicros'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'limitPriceMicros')) {
    if (!isMicrosString(value['limitPriceMicros'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'stopPriceMicros')) {
    if (!isMicrosString(value['stopPriceMicros'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'trailPercentMicros')) {
    if (!isMicrosString(value['trailPercentMicros'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'trailPriceMicros')) {
    if (!isMicrosString(value['trailPriceMicros'])) return false
    expectedKeys++
  }
  if (Object.hasOwn(value, 'highWaterMarkMicros')) {
    if (!isMicrosString(value['highWaterMarkMicros'])) return false
    expectedKeys++
  }
  if (allowLegs && Object.hasOwn(value, 'legs')) {
    const legs = value['legs']
    if (!isValidArray(legs, (item) => isValidOrderLeaf(item, memo, false, requireObservedAt)) || legs.length > 2)
      return false
    expectedKeys++
  }
  return ownKeyCount(value) === expectedKeys
}

const isValidFill = (value: unknown, memo: FastInstantMemo): boolean => {
  if (!isPlainRecord(value)) return false
  if (
    !isWellFormedString(value['accountId']) ||
    !isWellFormedString(value['activityId']) ||
    !isMicrosString(value['cumulativeQuantityAtoms']) ||
    !isMicrosString(value['leavesQuantityAtoms']) ||
    !isMicrosString(value['priceAtoms']) ||
    !isMicrosString(value['quantityAtoms']) ||
    !orderSideValues.has(value['side']) ||
    !isWellFormedString(value['symbol']) ||
    !checkUtcSource(value['transactionTime'], memo) ||
    !isWellFormedString(value['brokerOrderId']) ||
    !tradeActivityTypeValues.has(value['type'])
  ) {
    return false
  }
  let expectedKeys = 11
  if (Object.hasOwn(value, 'orderStatus')) {
    if (!orderStatusValues.has(value['orderStatus'])) return false
    expectedKeys++
  }
  return ownKeyCount(value) === expectedKeys
}

const isValidObservedFeeActivity = (value: unknown): boolean => {
  if (!isPlainRecord(value)) return false
  const date = value['date']
  const netAmountMicros = value['netAmountMicros']
  if (
    !isStrictNonEmptyString(value['accountId']) ||
    !isStrictNonEmptyString(value['activityId']) ||
    typeof date !== 'string' ||
    !isIsoDate(date) ||
    typeof netAmountMicros !== 'string' ||
    !canonicalSignedIntegerPattern.test(netAmountMicros)
  ) {
    return false
  }
  let expectedKeys = 4
  const hasCryptoCashFee = Object.hasOwn(value, 'cryptoCashFee')
  if (hasCryptoCashFee) {
    if (value['cryptoCashFee'] !== true) return false
    expectedKeys++
  }
  const hasCoinDebit = Object.hasOwn(value, 'coinDebit')
  if (hasCoinDebit) {
    const coinDebit = value['coinDebit']
    if (
      !isPlainRecord(coinDebit) ||
      ownKeyCount(coinDebit) !== 3 ||
      typeof coinDebit['symbol'] !== 'string' ||
      !instrumentSymbolPattern.test(coinDebit['symbol']) ||
      typeof coinDebit['quantityAtoms'] !== 'string' ||
      !positiveMicrosPattern.test(coinDebit['quantityAtoms']) ||
      typeof coinDebit['priceAtoms'] !== 'string' ||
      !positiveMicrosPattern.test(coinDebit['priceAtoms'])
    ) {
      return false
    }
    expectedKeys++
  }
  const hasSourceCreatedAt = Object.hasOwn(value, 'sourceCreatedAt')
  if (hasSourceCreatedAt) {
    const sourceCreatedAt = value['sourceCreatedAt']
    if (typeof sourceCreatedAt !== 'string' || !isUtcOrderTimestamp(sourceCreatedAt)) return false
    expectedKeys++
  }
  if (ownKeyCount(value) !== expectedKeys) return false
  if (hasCryptoCashFee && (hasCoinDebit || BigInt(netAmountMicros) >= 0n)) return false
  if (hasSourceCreatedAt && !hasCryptoCashFee && !hasCoinDebit) return false
  return true
}

const isValidConfiguration = (value: unknown, memo: FastInstantMemo): boolean => {
  if (!isPlainRecord(value)) return false
  if (
    value['schemaVersion'] !== accountConfigurationObservationSchemaVersion ||
    value['source'] !== accountConfigurationObservationSource ||
    !isSha256String(value['requestHash']) ||
    typeof value['fractionalTrading'] !== 'boolean' ||
    !checkUtcInstant(value['observedAt'], memo) ||
    !isSha256String(value['normalizedResponseHash'])
  ) {
    return false
  }
  let expectedKeys = 6
  if (Object.hasOwn(value, 'noShorting')) {
    if (typeof value['noShorting'] !== 'boolean') return false
    expectedKeys++
  }
  return ownKeyCount(value) === expectedKeys
}

const isValidArray = (value: unknown, checkElement: (item: unknown) => boolean): value is unknown[] => {
  if (!Array.isArray(value) || types.isProxy(value)) return false
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index) || !checkElement(value[index])) return false
  }
  return true
}

const isValidRecentFills = (value: unknown, memo: FastInstantMemo): boolean => {
  if (!isPlainRecord(value)) return false
  if (!isValidArray(value['items'], (item) => isValidFill(item, memo))) return false
  let expectedKeys = 1
  if (Object.hasOwn(value, 'nextPageToken')) {
    if (!isWellFormedString(value['nextPageToken'])) return false
    expectedKeys++
  }
  return ownKeyCount(value) === expectedKeys
}

const isValidObservedBrokerCommon = (value: Record<string, unknown>, memo: FastInstantMemo): boolean => {
  const pendingCashFeeCount = value['pendingCashFeeCount']
  return (
    ownKeyCount(value) === 9 &&
    typeof pendingCashFeeCount === 'number' &&
    Number.isSafeInteger(pendingCashFeeCount) &&
    pendingCashFeeCount >= 0 &&
    checkUtcInstant(value['startedAt'], memo) &&
    checkUtcInstant(value['completedAt'], memo) &&
    checkUtcInstant(value['observedAt'], memo) &&
    isValidObserved(value['configuration'], (inner) => isValidConfiguration(inner, memo), memo) &&
    isValidObserved(
      value['openOrders'],
      (inner) => isValidArray(inner, (item) => isValidOrderLeaf(item, memo, true)),
      memo,
    ) &&
    isValidObserved(
      value['recentOrders'],
      (inner) => isValidArray(inner, (item) => isValidOrderLeaf(item, memo, true)),
      memo,
    ) &&
    isValidObserved(value['recentFills'], (inner) => isValidRecentFills(inner, memo), memo)
  )
}

export const isValidObservedBrokerState = (value: unknown): value is typeof ObservedBrokerStateSchema.Type => {
  if (!isPlainRecord(value)) return false
  const memo = makeFastInstantMemo()
  if (!isValidObservedBrokerCommon(value, memo)) return false
  const snapshot = value['snapshot']
  if (!isPlainRecord(snapshot) || ownKeyCount(snapshot) !== 2) return false
  return (
    isValidObserved(snapshot['account'], (inner) => isValidAccount(inner, memo), memo) &&
    isValidObserved(snapshot['positions'], (inner) => isValidArray(inner, (item) => isValidPosition(item, memo)), memo)
  )
}

export const isValidReadEvidence = (value: unknown): boolean => isValidEvidence(value, makeFastInstantMemo())

export const isValidBrokerHistoryCoreEffect = (value: unknown): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!isPlainRecord(value) || ownKeyCount(value) !== 4 || value['schemaVersion'] !== 'bayn.broker-history-core.v1') {
      return false
    }
    const memo = makeFastInstantMemo()
    if (!(yield* isValidArrayEffect(value['orders'], (item) => isValidOrderLeaf(item, memo, true, false)))) {
      return false
    }
    if (!(yield* isValidArrayEffect(value['fills'], (item) => isValidFill(item, memo)))) {
      return false
    }
    return yield* isValidArrayEffect(value['fees'], isValidObservedFeeActivity)
  })

export const isValidObservedBrokerEnvelopeBase = (
  envelope: Record<string, unknown>,
  snapshotAccount: unknown,
  snapshotPositions: unknown,
): boolean => {
  const memo = makeFastInstantMemo()
  const pendingCashFeeCount = envelope['pendingCashFeeCount']
  return (
    typeof pendingCashFeeCount === 'number' &&
    Number.isSafeInteger(pendingCashFeeCount) &&
    pendingCashFeeCount >= 0 &&
    checkUtcInstant(envelope['startedAt'], memo) &&
    checkUtcInstant(envelope['completedAt'], memo) &&
    checkUtcInstant(envelope['observedAt'], memo) &&
    isValidObserved(envelope['configuration'], (inner) => isValidConfiguration(inner, memo), memo) &&
    isValidObserved(
      envelope['openOrders'],
      (inner) => isValidArray(inner, (item) => isValidOrderLeaf(item, memo, true)),
      memo,
    ) &&
    isValidObserved(
      envelope['recentOrders'],
      (inner) => isValidArray(inner, (item) => isValidOrderLeaf(item, memo, true)),
      memo,
    ) &&
    isValidObserved(envelope['recentFills'], (inner) => isValidRecentFills(inner, memo), memo) &&
    isValidObserved(snapshotAccount, (inner) => isValidAccount(inner, memo), memo) &&
    isValidObserved(snapshotPositions, (inner) => isValidArray(inner, (item) => isValidPosition(item, memo)), memo)
  )
}

export const isValidObservedBrokerSnapshot = (value: unknown): value is typeof ObservedBrokerSnapshotSchema.Type => {
  if (!isPlainRecord(value)) return false
  const memo = makeFastInstantMemo()
  if (!isValidObservedBrokerCommon(value, memo)) return false
  const snapshot = value['snapshot']
  if (!isPlainRecord(snapshot) || ownKeyCount(snapshot) !== 3) return false
  if (
    !isValidObserved(snapshot['account'], (inner) => isValidAccount(inner, memo), memo) ||
    !isValidObserved(snapshot['positions'], (inner) => isValidArray(inner, (item) => isValidPosition(item, memo)), memo)
  ) {
    return false
  }
  const history = snapshot['history']
  if (!isPlainRecord(history) || ownKeyCount(history) !== 3) return false
  const orders = history['orders']
  if (!isPlainRecord(orders) || ownKeyCount(orders) !== 2 || !checkUtcInstant(orders['observedAt'], memo)) return false
  return (
    isValidArray(orders['rows'], (item) =>
      isValidObserved(item, (inner) => isValidOrderLeaf(inner, memo, true), memo),
    ) &&
    isValidArray(history['fills'], (item) => isValidObserved(item, (inner) => isValidFill(inner, memo), memo)) &&
    isValidArray(history['fees'], (item) => isValidObserved(item, isValidObservedFeeActivity, memo))
  )
}

export const decodeObservedBrokerSnapshot = (value: unknown) =>
  isValidObservedBrokerSnapshot(value) ? Result.succeed(value) : decodeObservedBrokerSnapshotSchema(value)

// Validation checks existing values. Freezing yields more often because it traverses each child.
const snapshotAsyncChunkSize = 1024

const isValidArrayEffect = (value: unknown, checkElement: (item: unknown) => boolean): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!Array.isArray(value) || types.isProxy(value)) return false
    if (value.length < snapshotAsyncChunkSize) return isValidArray(value, checkElement)
    for (let start = 0; start < value.length; start += snapshotAsyncChunkSize) {
      const end = Math.min(start + snapshotAsyncChunkSize, value.length)
      for (let index = start; index < end; index++) {
        if (!Object.hasOwn(value, index) || !checkElement(value[index])) return false
      }
      if (end < value.length) yield* yieldToEventLoop
    }
    return true
  })

const isValidObservedEffect = (
  value: unknown,
  checkValue: (inner: unknown) => Effect.Effect<boolean>,
  memo: FastInstantMemo,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (
      !isPlainRecord(value) ||
      ownKeyCount(value) !== 2 ||
      !Object.hasOwn(value, 'value') ||
      !Object.hasOwn(value, 'evidence') ||
      !isValidEvidence(value['evidence'], memo)
    ) {
      return false
    }
    return yield* checkValue(value['value'])
  })

const isValidObservedBrokerCommonEffect = (
  value: Record<string, unknown>,
  memo: FastInstantMemo,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const pendingCashFeeCount = value['pendingCashFeeCount']
    if (
      ownKeyCount(value) !== 9 ||
      typeof pendingCashFeeCount !== 'number' ||
      !Number.isSafeInteger(pendingCashFeeCount) ||
      pendingCashFeeCount < 0 ||
      !checkUtcInstant(value['startedAt'], memo) ||
      !checkUtcInstant(value['completedAt'], memo) ||
      !checkUtcInstant(value['observedAt'], memo) ||
      !isValidObserved(value['configuration'], (inner) => isValidConfiguration(inner, memo), memo)
    ) {
      return false
    }
    if (
      !(yield* isValidObservedEffect(
        value['openOrders'],
        (inner) => isValidArrayEffect(inner, (item) => isValidOrderLeaf(item, memo, true)),
        memo,
      ))
    ) {
      return false
    }
    if (
      !(yield* isValidObservedEffect(
        value['recentOrders'],
        (inner) => isValidArrayEffect(inner, (item) => isValidOrderLeaf(item, memo, true)),
        memo,
      ))
    ) {
      return false
    }
    return yield* isValidObservedEffect(
      value['recentFills'],
      (inner) =>
        Effect.gen(function* () {
          if (!isPlainRecord(inner)) return false
          let expectedKeys = 1
          if (Object.hasOwn(inner, 'nextPageToken')) {
            if (!isWellFormedString(inner['nextPageToken'])) return false
            expectedKeys++
          }
          if (ownKeyCount(inner) !== expectedKeys) return false
          return yield* isValidArrayEffect(inner['items'], (item) => isValidFill(item, memo))
        }),
      memo,
    )
  })

export const isValidObservedBrokerSnapshotEffect = (value: unknown): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!isPlainRecord(value)) return false
    const memo = makeFastInstantMemo()
    if (!(yield* isValidObservedBrokerCommonEffect(value, memo))) return false
    const snapshot = value['snapshot']
    if (!isPlainRecord(snapshot) || ownKeyCount(snapshot) !== 3) return false
    if (
      !isValidObserved(snapshot['account'], (inner) => isValidAccount(inner, memo), memo) ||
      !isValidObserved(
        snapshot['positions'],
        (inner) => isValidArray(inner, (item) => isValidPosition(item, memo)),
        memo,
      )
    ) {
      return false
    }
    const history = snapshot['history']
    if (!isPlainRecord(history) || ownKeyCount(history) !== 3) return false
    const orders = history['orders']
    if (!isPlainRecord(orders) || ownKeyCount(orders) !== 2 || !checkUtcInstant(orders['observedAt'], memo)) {
      return false
    }
    if (
      !(yield* isValidArrayEffect(orders['rows'], (item) =>
        isValidObserved(item, (inner) => isValidOrderLeaf(inner, memo, true), memo),
      ))
    ) {
      return false
    }
    if (
      !(yield* isValidArrayEffect(history['fills'], (item) =>
        isValidObserved(item, (inner) => isValidFill(inner, memo), memo),
      ))
    ) {
      return false
    }
    return yield* isValidArrayEffect(history['fees'], (item) => isValidObserved(item, isValidObservedFeeActivity, memo))
  })

export const decodeObservedBrokerSnapshotEffect = (value: unknown) =>
  isValidObservedBrokerSnapshotEffect(value).pipe(
    Effect.map((valid) =>
      valid ? Result.succeed(value as ObservedBrokerSnapshot) : decodeObservedBrokerSnapshotSchema(value),
    ),
  )

const immutableSnapshotFlag = createInternalFlag('bayn.broker.immutableSnapshot')
export const isVerifiedImmutableBrokerSnapshot = (snapshot: StableBrokerSnapshot): boolean =>
  isFrozenEvidence(snapshot) && immutableSnapshotFlag.has(snapshot)

export const requireSettledCashFees = ({
  pendingCashFeeCount,
}: Pick<ObservedBrokerState, 'pendingCashFeeCount'>): Effect.Effect<void, BrokerReadError> =>
  pendingCashFeeCount === 0
    ? Effect.void
    : Effect.fail(cashFeesPending('Broker observation is awaiting cash fee settlement'))

export const observationUnavailable = (
  message: string,
  cause?: unknown,
  pollFailureReason?: BrokerPollFailureReason,
): BrokerReadError =>
  new BrokerReadError({
    operation: 'preflight',
    kind: BrokerReadErrorKind.Timeout,
    retryable: true,
    message,
    ...(pollFailureReason === undefined ? {} : { pollFailureReason }),
    ...(cause === undefined ? {} : { cause }),
  })

export const observationTimes = (value: ObservedBrokerState): readonly string[] => [
  value.startedAt,
  value.completedAt,
  value.observedAt,
  value.snapshot.account.evidence.observedAt,
  value.snapshot.account.value.observedAt,
  value.snapshot.positions.evidence.observedAt,
  value.configuration.evidence.observedAt,
  value.configuration.value.observedAt,
  value.openOrders.evidence.observedAt,
  value.recentOrders.evidence.observedAt,
  value.recentFills.evidence.observedAt,
  ...value.snapshot.positions.value.map((row) => row.observedAt),
  ...value.openOrders.value.map((row) => row.observedAt),
]

const stateAccounts = (value: ObservedBrokerState): readonly string[] => [
  value.snapshot.account.value.id,
  ...value.snapshot.positions.value.map((row) => row.accountId),
  ...value.openOrders.value.map((row) => row.accountId),
  ...value.recentOrders.value.map((row) => row.accountId),
  ...value.recentFills.value.items.map((row) => row.accountId),
]

const cutFacts = (value: ObservedBrokerState, observedTimes: readonly string[], accountMatches: boolean) => {
  const times = observedTimes.map((at) => parseUtcMillis(at) ?? Number.NaN)
  const oldestAt = Math.min(...times)
  const newestAt = Math.max(...times)
  const completedAt = parseUtcMillis(value.completedAt)
  const startedAt = parseUtcMillis(value.startedAt)
  const observedAt = parseUtcMillis(value.observedAt)
  return {
    oldestAt,
    newestAt,
    accountMatches,
    validChronology:
      completedAt !== undefined &&
      startedAt !== undefined &&
      observedAt !== undefined &&
      completedAt >= startedAt &&
      observedAt === oldestAt,
  }
}

const snapshotFacts = (value: ObservedBrokerSnapshot) => {
  const accountId = value.snapshot.account.value.id
  const { orders, fills, fees } = value.snapshot.history
  let oldestAt = Number.POSITIVE_INFINITY
  let newestAt = Number.NEGATIVE_INFINITY
  const visitTime = (at: string) => {
    const ms = parseUtcMillis(at) ?? Number.NaN
    if (Number.isNaN(ms)) {
      oldestAt = Number.NaN
      newestAt = Number.NaN
      return
    }
    if (ms < oldestAt) oldestAt = ms
    if (ms > newestAt) newestAt = ms
  }
  visitTime(value.startedAt)
  visitTime(value.completedAt)
  visitTime(value.observedAt)
  visitTime(value.snapshot.account.evidence.observedAt)
  visitTime(value.snapshot.account.value.observedAt)
  visitTime(value.snapshot.positions.evidence.observedAt)
  visitTime(value.configuration.evidence.observedAt)
  visitTime(value.configuration.value.observedAt)
  visitTime(value.openOrders.evidence.observedAt)
  visitTime(value.recentOrders.evidence.observedAt)
  visitTime(value.recentFills.evidence.observedAt)
  visitTime(orders.observedAt)
  const positions = value.snapshot.positions.value
  for (let i = 0; i < positions.length; i++) visitTime(positions[i]!.observedAt)
  const openOrders = value.openOrders.value
  for (let i = 0; i < openOrders.length; i++) visitTime(openOrders[i]!.observedAt)
  const accountMatches =
    positions.every((row) => row.accountId === accountId) &&
    openOrders.every((row) => row.accountId === accountId) &&
    value.recentOrders.value.every((row) => row.accountId === accountId) &&
    value.recentFills.value.items.every((row) => row.accountId === accountId) &&
    orders.rows.every(({ value: row }) => row.accountId === accountId) &&
    fills.every(({ value: row }) => row.accountId === accountId) &&
    fees.every(({ value: row }) => row.accountId === accountId)
  const completedAt = parseUtcMillis(value.completedAt)
  const startedAt = parseUtcMillis(value.startedAt)
  const observedAt = parseUtcMillis(value.observedAt)
  return {
    oldestAt,
    newestAt,
    accountMatches,
    validChronology:
      completedAt !== undefined &&
      startedAt !== undefined &&
      observedAt !== undefined &&
      completedAt >= startedAt &&
      observedAt === oldestAt,
  }
}

const retainedSnapshotFactsSlot = createInternalSlot<{ facts?: ReturnType<typeof snapshotFacts> }>(
  'bayn.broker.retainedSnapshotFacts',
)

const prepareSnapshotRetention = (value: ObservedBrokerSnapshot) => {
  if (!retainedSnapshotFactsSlot.has(value) && Object.isExtensible(value)) {
    retainedSnapshotFactsSlot.attach(value, {})
  }
  if (!immutableSnapshotFlag.has(value.snapshot) && Object.isExtensible(value.snapshot)) {
    immutableSnapshotFlag.mark(value.snapshot)
  }
}

const retainSnapshotFacts = (value: ObservedBrokerSnapshot) => {
  const slot = retainedSnapshotFactsSlot.get(value)
  if (slot !== undefined && isFrozenEvidence(value)) slot.facts ??= snapshotFacts(value)
}

export const freezeVerifiedBrokerObservation = (value: ObservedBrokerSnapshot): void => {
  prepareSnapshotRetention(value)
  freezeMaterialization(value)
  retainSnapshotFacts(value)
}

export const freezeVerifiedBrokerObservationEffect = (value: ObservedBrokerSnapshot): Effect.Effect<void> =>
  Effect.gen(function* () {
    prepareSnapshotRetention(value)
    yield* freezeMaterializationEffect(value)
    retainSnapshotFacts(value)
  })

const validateObservedBrokerCut = <A extends ObservedBrokerState>(
  value: A,
  facts: ReturnType<typeof cutFacts>,
  accountId: string,
  now: string,
  maximumAgeMs: number,
): Effect.Effect<A, BrokerReadError> =>
  Effect.suspend(() => {
    const current = parseUtcMillis(now) ?? Number.NaN
    const ageMs = current - facts.oldestAt
    const reason =
      !Number.isFinite(current) ||
      !Number.isFinite(maximumAgeMs) ||
      maximumAgeMs <= 0 ||
      !Number.isFinite(facts.oldestAt)
        ? 'invalid-clock'
        : !facts.accountMatches || value.snapshot.account.value.id !== accountId
          ? 'account-mismatch'
          : facts.newestAt > current
            ? 'future-observation'
            : !facts.validChronology
              ? 'invalid-chronology'
              : ageMs >= maximumAgeMs
                ? 'stale-observation'
                : undefined
    if (reason !== undefined)
      return Effect.logWarning('Broker observation rejected').pipe(
        Effect.annotateLogs({ reason, observedAt: value.observedAt, checkedAt: now, ageMs, maximumAgeMs }),
        Effect.andThen(Effect.fail(observationUnavailable(`Broker observation rejected: ${reason}`))),
      )
    return Effect.succeed(value)
  })

export const validateObservedBrokerState = (
  value: ObservedBrokerState,
  accountId: string,
  now: string,
  maximumAgeMs: number,
) =>
  validateObservedBrokerCut(
    value,
    cutFacts(
      value,
      observationTimes(value),
      stateAccounts(value).every((id) => id === value.snapshot.account.value.id),
    ),
    accountId,
    now,
    maximumAgeMs,
  )

export const validateObservedBrokerSnapshot = (
  value: ObservedBrokerSnapshot,
  accountId: string,
  now: string,
  maximumAgeMs: number,
) =>
  validateObservedBrokerCut(
    value,
    retainedSnapshotFactsSlot.get(value)?.facts ?? snapshotFacts(value),
    accountId,
    now,
    maximumAgeMs,
  )

export interface BrokerObservationTicket {
  readonly generation: number
  readonly startedAt: string
}
export interface BrokerObservationCut {
  readonly generation: number
  readonly snapshotHash: string
}

export interface ReconciliableBrokerObservation {
  readonly observation: ObservedBrokerSnapshot
  readonly complete: Effect.Effect<void, BrokerReadError>
  readonly cut?: BrokerObservationCut
}
export interface BrokerObservationsShape {
  readonly read: Effect.Effect<ObservedBrokerSnapshot, BrokerReadError>
  readonly readForReconciliation: Effect.Effect<ReconciliableBrokerObservation, BrokerReadError>
  readonly isReconciliationCurrent?: (
    cut: BrokerObservationCut,
    version: BrokerStateVersion,
  ) => Effect.Effect<boolean, BrokerReadError>
  readonly readState: Effect.Effect<ObservedBrokerState, BrokerReadError>
  readonly readForSubmit: (intentId: string) => Effect.Effect<ObservedBrokerState, BrokerReadError>
  readonly invalidate: Effect.Effect<void, BrokerReadError>
}
export class BrokerObservations extends Context.Service<BrokerObservations, BrokerObservationsShape>()(
  '@proompteng/bayn/broker/alpaca/BrokerObservations',
) {}
