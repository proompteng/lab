import { ObservedFeeActivitySchema } from '../broker/fee-activity'
import {
  NativeProtectionSchema,
  isBracketProtection,
  isEquityShortProtection,
  isOcoProtection,
  isStopProtection,
} from '../execution/contracts'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import { Be30CommandSchema } from '../execution/be30'
import { verifyReplayReplacement } from './be30-broker'
import { replayFeeActivity } from './broker-fees'
import { cryptoTakerFeeSchedule } from '../strategy/execution-model/fees'
import { InstrumentSymbolSchema, instrumentMarket, instrumentQuantityTerms, MarketKind } from '../instruments'
import { jevMarketForSymbol } from '../jev/markets'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { quantityFromNumber } from '../quantity'
import { numberToMicros } from '../strategy/execution-model/fixed-point'
import { MICROS } from '../strategy/execution-model/model'
import { accountTradingDate } from '../time'
import { Data, Result, Schema } from 'effect'
import { AssetClass, OrderClass, TradeActivityType } from '../broker/alpaca/model'
import {
  AlpacaExecutionOrderTypeWireSchema,
  AlpacaExecutionTimeInForceWireSchema,
  AlpacaOrderSideWireSchema,
  AlpacaOrderStatusWireSchema,
  AlpacaReplayOrderStatusWireSchema,
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
  contractOrderStatusToAlpaca,
  type AlpacaOrderSideWire,
} from '../broker/alpaca/wire-adapters'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import {
  OrderSide as DomainSide,
  OrderStatus as DomainOrderStatus,
  OrderType as DomainOrderType,
  TimeInForce as DomainTimeInForce,
} from '../execution/contracts'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { applyReplayFill, createReplayLedger } from './ledger'
import {
  ReplayOrderExecutionSchema,
  replayArrivalQuote,
  replayQuoteRejection,
  type ReplayQuoteProtocol,
} from './broker-execution-evidence'
import { equityStopTradeQuote, sipExecutionFeed } from './equity-execution-tape'
import { simulateIntradayReplayExecution } from './execution-core'
import type { ReplayBrokerConfig, ReplayBrokerFill, ReplayBrokerState, ReplayOrder } from './broker'

const OrderFields = {
  accountId: StrictNonEmptyStringSchema,
  brokerOrderId: StrictNonEmptyStringSchema,
  clientOrderId: StrictNonEmptyStringSchema,
  createdAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  submittedAt: UtcInstantSchema,
  filledAt: Schema.optionalKey(UtcInstantSchema),
  canceledAt: Schema.optionalKey(UtcInstantSchema),
  replacedAt: Schema.optionalKey(UtcInstantSchema),
  replacedBy: Schema.optionalKey(StrictNonEmptyStringSchema),
  replaces: Schema.optionalKey(StrictNonEmptyStringSchema),
  failedAt: Schema.optionalKey(UtcInstantSchema),
  assetId: StrictNonEmptyStringSchema,
  symbol: InstrumentSymbolSchema,
  assetClass: Schema.Literals([AssetClass.UsEquity, AssetClass.Crypto]),
  quantityAtoms: PositiveMicrosSchema,
  filledQuantityAtoms: UnsignedMicrosSchema,
  filledAveragePriceMicros: Schema.optionalKey(PositiveMicrosSchema),
  orderClass: Schema.Literals([OrderClass.Simple, OrderClass.Bracket, OrderClass.OneCancelsOther]),
  status: AlpacaReplayOrderStatusWireSchema,
  extendedHours: Schema.Boolean,
  observedAt: UtcInstantSchema,
  parentBrokerOrderId: Schema.optionalKey(StrictNonEmptyStringSchema),
  nativeProtection: Schema.optionalKey(NativeProtectionSchema),
  firstArrivedAt: Schema.optionalKey(UtcInstantSchema),
  stopTriggeredAt: Schema.optionalKey(UtcInstantSchema),
}
const OrderSchema = Schema.Struct({
  ...OrderFields,
  side: AlpacaOrderSideWireSchema,
  orderType: AlpacaExecutionOrderTypeWireSchema,
  timeInForce: AlpacaExecutionTimeInForceWireSchema,
  limitPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: Schema.optionalKey(PositiveMicrosSchema),
})
const EconomicFillSchema = Schema.Struct({
  inventorySide: Schema.optionalKey(Schema.Literal('SHORT')),
  executionIndex: NonNegativeIntegerSchema,
  symbol: InstrumentSymbolSchema,
  side: AlpacaOrderSideWireSchema,
  observedAt: UtcInstantSchema,
  quantityAtoms: PositiveMicrosSchema,
  priceMicros: PositiveMicrosSchema,
  notionalMicros: PositiveMicrosSchema,
  brokerOrderId: StrictNonEmptyStringSchema,
  clientOrderId: StrictNonEmptyStringSchema,
  quoteSource: Schema.Struct({
    topic: StrictNonEmptyStringSchema,
    partition: NonNegativeIntegerSchema,
    offset: UnsignedMicrosSchema,
    availableAtMs: NonNegativeIntegerSchema,
  }),
})
export const ReplayBrokerCheckpointSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.simulated-broker-checkpoint.v10'),
  configurationHash: Sha256Schema,
  sourceManifestHash: Sha256Schema,
  observedAt: UtcInstantSchema,
  state: Schema.Struct({
    schemaVersion: Schema.Literal('bayn.simulated-broker-state.v7'),
    createdAt: UtcInstantSchema,
    runId: Sha256Schema,
    accountId: StrictNonEmptyStringSchema,
    ledger: Schema.Struct({
      openingCashMicros: PositiveMicrosSchema,
      cashMicros: SignedMicrosSchema,
      executionFeesMicros: UnsignedMicrosSchema,
      positions: Schema.Array(
        Schema.Struct({
          symbol: InstrumentSymbolSchema,
          quantityAtoms: SignedMicrosSchema,
          costBasisMicros: SignedMicrosSchema,
        }),
      ),
      fills: Schema.Array(EconomicFillSchema),
      netRealizedPnlAfterCostsMicros: Schema.NullOr(SignedMicrosSchema),
    }),
    orders: Schema.Array(
      Schema.Struct({
        requestHash: Sha256Schema,
        be30: Schema.optionalKey(Be30CommandSchema),
        order: OrderSchema,
        deliveryFailure: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        executions: Schema.Array(ReplayOrderExecutionSchema),
      }),
    ),
    fills: Schema.Array(
      Schema.Struct({
        accountId: StrictNonEmptyStringSchema,
        activityId: StrictNonEmptyStringSchema,
        cumulativeQuantityAtoms: PositiveMicrosSchema,
        leavesQuantityAtoms: UnsignedMicrosSchema,
        priceAtoms: PositiveMicrosSchema,
        quantityAtoms: PositiveMicrosSchema,
        side: AlpacaOrderSideWireSchema,
        symbol: InstrumentSymbolSchema,
        transactionTime: UtcInstantSchema,
        brokerOrderId: StrictNonEmptyStringSchema,
        type: Schema.Enum(TradeActivityType),
        orderStatus: AlpacaOrderStatusWireSchema,
      }),
    ),
    fees: Schema.Array(ObservedFeeActivitySchema),
    sessionCloses: Schema.Array(
      Schema.Struct({
        sessionDate: IsoDateSchema,
        equityMicros: UnsignedMicrosSchema,
        valuationQualified: Schema.Boolean,
      }),
    ),
  }),
  checkpointHash: Sha256Schema,
})
export type ReplayBrokerCheckpoint = typeof ReplayBrokerCheckpointSchema.Type
export class ReplayCheckpointFailure extends Data.TaggedError('ReplayCheckpointFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}
const fail = (message: string) => Result.fail(new ReplayCheckpointFailure({ message }))
export type ReplayBrokerEvidenceConfig = Pick<
  ReplayBrokerConfig,
  | 'runId'
  | 'sourceManifestHash'
  | 'openingCashMicros'
  | 'protocol'
  | 'equityExecutionTape'
  | 'assumptions'
  | 'fractionalTrading'
  | 'shortingEnabled'
  | 'assets'
  | 'calendar'
>

export const quoteLiquidityKey = (
  symbol: string,
  side: ReplayBrokerFill['side'],
  source: ReplayBrokerFill['quoteSource'],
) => JSON.stringify([symbol, side, source.topic, source.partition, source.offset, source.availableAtMs])

export const replayBrokerQuoteProtocol = (
  config: Pick<ReplayBrokerEvidenceConfig, 'protocol' | 'equityExecutionTape'>,
  symbol: string,
): ReplayQuoteProtocol => ({
  maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
  ...(config.equityExecutionTape !== undefined && instrumentMarket(symbol) === MarketKind.Equity
    ? sipExecutionFeed
    : jevMarketForSymbol(symbol)),
})

export const executeReplayQuote = (
  config: Pick<ReplayBrokerEvidenceConfig, 'assets' | 'assumptions' | 'fractionalTrading' | 'protocol'>,
  side: AlpacaOrderSideWire,
  quantity: string,
  limit: string,
  quote: {
    readonly symbol: string
    readonly askPrice: number
    readonly bidPrice: number
    readonly askSize: number
    readonly bidSize: number
  },
  consumedLiquidityMicros = 0n,
) =>
  Result.gen(function* () {
    const domainSide = alpacaOrderSideToContract(side)
    const displayedQuantityAtoms = yield* quantityFromNumber(
      domainSide === DomainSide.Buy ? quote.askSize : quote.bidSize,
    ).pipe(Result.mapError((cause) => new ReplayCheckpointFailure({ message: 'invalid displayed quantity', cause })))
    const budgetMicros = (displayedQuantityAtoms * BigInt(config.assumptions.availableLiquidityPpm)) / MICROS
    const remainingMicros = budgetMicros > consumedLiquidityMicros ? budgetMicros - consumedLiquidityMicros : 0n
    const metadata = config.assets.find(
      (entry) =>
        entry.symbol === quote.symbol &&
        entry.assetClass ===
          (instrumentMarket(quote.symbol) === MarketKind.Crypto ? AssetClass.Crypto : AssetClass.UsEquity),
    )
    if (metadata === undefined) return yield* fail('Missing frozen instrument metadata')
    const instrument = {
      symbol: quote.symbol,
      market: instrumentMarket(quote.symbol),
      minimumQuantityAtoms: BigInt(metadata.minimumQuantityAtoms),
      quantityIncrementAtoms: BigInt(metadata.quantityIncrementAtoms),
      priceIncrementAtoms: BigInt(metadata.priceIncrementAtoms),
    }
    return yield* simulateIntradayReplayExecution({
      instrument: {
        ...instrument,
        ...instrumentQuantityTerms(instrument, metadata.fractionable && config.fractionalTrading),
      },
      quote: {
        priceMicros: yield* numberToMicros(
          domainSide === DomainSide.Buy ? quote.askPrice : quote.bidPrice,
          'quote.price',
        ),
        displayedQuantityAtoms: remainingMicros,
      },
      executionModel: config.protocol.executionModel,
      assumptions: { ...config.assumptions, availableLiquidityPpm: 1_000_000 },
      order: {
        side: domainSide,
        quantityAtoms: BigInt(quantity),
        limitPriceMicros: BigInt(limit),
      },
    })
  })

export const replayBrokerConfigurationHash = (config: ReplayBrokerEvidenceConfig) =>
  canonicalHashV1Result({
    runId: config.runId,
    sourceManifestHash: config.sourceManifestHash,
    openingCashMicros: config.openingCashMicros,
    protocol: config.protocol,
    ...(config.equityExecutionTape === undefined ? {} : { equityExecutionTapeHash: config.equityExecutionTape.hash }),
    assumptions: config.assumptions,
    cryptoFeeSchedule: cryptoTakerFeeSchedule,
    fractionalTrading: config.fractionalTrading,
    ...(config.shortingEnabled === undefined ? {} : { shortingEnabled: config.shortingEnabled }),
    assets: config.assets,
    calendar: config.calendar,
  })

export const replayQuantityAtFill = (state: ReplayBrokerState, order: ReplayOrder, index: number): bigint => {
  const parent = state.orders.find((entry) => entry.order.brokerOrderId === order.parentBrokerOrderId)?.order
  if (parent === undefined || alpacaOrderTypeToContract(order.orderType) !== DomainOrderType.StopLimit)
    return BigInt(order.quantityAtoms)
  const profitId = isOcoProtection(parent.nativeProtection)
    ? parent.brokerOrderId
    : state.orders.find(
        (entry) =>
          entry.order.parentBrokerOrderId === parent.brokerOrderId &&
          alpacaOrderTypeToContract(entry.order.orderType) === DomainOrderType.Limit,
      )?.order.brokerOrderId
  const disposed = state.ledger.fills
    .slice(0, index)
    .filter((fill) => fill.brokerOrderId === profitId)
    .reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
  return BigInt(parent.quantityAtoms) - disposed
}

/** Recompute exact economics and activities before any restored state can answer a production broker read. */
export const restoreReplayBrokerCheckpoint = (input: unknown, config: ReplayBrokerEvidenceConfig) =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(ReplayBrokerCheckpointSchema, strictParseOptions)(input)
    const { checkpointHash, ...material } = decoded
    if (
      (yield* canonicalHashV1Result(material)) !== checkpointHash ||
      decoded.configurationHash !== (yield* replayBrokerConfigurationHash(config)) ||
      decoded.sourceManifestHash !== config.sourceManifestHash ||
      decoded.state.runId !== config.runId ||
      decoded.state.accountId !== `replay-${config.runId}`
    )
      return yield* fail('Broker checkpoint hash, source or configuration does not match this run')
    const state = decoded.state
    if (
      state.createdAt > decoded.observedAt ||
      state.orders.some(({ order }) => order.submittedAt < state.createdAt) ||
      state.ledger.fills.some((fill) => fill.observedAt < state.createdAt)
    )
      return yield* fail('Broker checkpoint account inception does not bound its activity and observation')
    const normalizedCalendars = yield* Result.all(
      config.calendar.map((session) =>
        normalizeMarketCalendarResult([session], { start: session.date, end: session.date }),
      ),
    )
    const calendarSessions = new Map(
      normalizedCalendars.flatMap((calendar) => {
        const session = calendar.providerSessions[0]
        return session === undefined ? [] : [[session.date, session] as const]
      }),
    )
    const orderIds = new Set<string>(),
      clientIds = new Set<string>()
    for (const { order, requestHash, be30 } of state.orders) {
      const digest = yield* canonicalHashV1Result({ runId: config.runId, clientOrderId: order.clientOrderId })
      const expectedId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
      if (
        orderIds.has(order.brokerOrderId) ||
        clientIds.has(order.clientOrderId) ||
        order.brokerOrderId !== expectedId ||
        order.accountId !== state.accountId ||
        order.observedAt > decoded.observedAt ||
        order.createdAt > order.observedAt ||
        config.assets.find((asset) => asset.symbol === order.symbol)?.assetId !== order.assetId ||
        order.assetClass !== config.assets.find((asset) => asset.symbol === order.symbol)?.assetClass ||
        BigInt(order.filledQuantityAtoms) > BigInt(order.quantityAtoms)
      )
        return yield* fail('Broker checkpoint order identity, time or quantity is invalid')
      const orderSide = alpacaOrderSideToContract(order.side)
      const orderType = alpacaOrderTypeToContract(order.orderType)
      const orderTif = alpacaTimeInForceToContract(order.timeInForce)
      const orderStatus = alpacaOrderStatusToContract(order.status)
      const common = {
        clientOrderId: order.clientOrderId,
        symbol: order.symbol,
        side: orderSide,
        quantityAtoms: order.quantityAtoms,
      }
      const parent = state.orders.find((entry) => entry.order.brokerOrderId === order.parentBrokerOrderId)
      const root = parent?.order ?? order
      const terms = root.nativeProtection
      const superseded = orderStatus === DomainOrderStatus.Replaced
      if (
        superseded !== (order.replacedBy !== undefined) ||
        superseded !== (order.replacedAt !== undefined) ||
        (be30 !== undefined) !== (order.replaces !== undefined) ||
        ((superseded || be30 !== undefined) &&
          (config.protocol.stopReplacement !== 'BE30' ||
            parent === undefined ||
            orderType !== DomainOrderType.StopLimit ||
            order.assetClass !== AssetClass.UsEquity ||
            order.nativeProtection !== undefined))
      )
        return yield* fail('Stop replacement requires a v47 equity protection child and exact links')
      if (
        parent !== undefined &&
        (terms === undefined || isStopProtection(terms) || requestHash !== (be30?.requestHash ?? parent.requestHash))
      )
        return yield* fail('Generated protection child has no matching submitted parent')
      if (order.parentBrokerOrderId !== undefined && parent === undefined)
        return yield* fail('Generated protection child references an absent parent')
      if (
        parent !== undefined &&
        terms !== undefined &&
        order.firstArrivedAt !== undefined &&
        ((isBracketProtection(terms) &&
          (alpacaOrderStatusToContract(parent.order.status) !== DomainOrderStatus.Filled ||
            parent.order.filledAt === undefined ||
            order.firstArrivedAt < parent.order.filledAt)) ||
          (isOcoProtection(terms) &&
            (parent.order.firstArrivedAt === undefined || order.firstArrivedAt < parent.order.firstArrivedAt)))
      )
        return yield* fail('Generated protection child arrived before its parent activated it')
      const body =
        parent !== undefined
          ? null
          : yield* orderRequestBody({
              ...common,
              orderType: orderType === DomainOrderType.StopLimit ? DomainOrderType.StopLimit : DomainOrderType.Limit,
              timeInForce:
                orderTif === DomainTimeInForce.Day
                  ? DomainTimeInForce.Day
                  : orderTif === DomainTimeInForce.GoodUntilCanceled
                    ? DomainTimeInForce.GoodUntilCanceled
                    : DomainTimeInForce.ImmediateOrCancel,
              ...(order.nativeProtection === undefined ? {} : { protection: order.nativeProtection }),
              limitPriceMicros: order.limitPriceMicros,
              notionalLimitMicros: (
                (BigInt(order.limitPriceMicros) * BigInt(order.quantityAtoms) +
                  (orderSide === DomainSide.Buy ? 999999999n : 0n)) /
                1000000000n
              ).toString(),
            })
      if (
        (body !== null &&
          (requestHash !== (yield* canonicalHashV1Result(body)) || order.extendedHours !== body.extended_hours)) ||
        (orderStatus === DomainOrderStatus.Filled && order.filledQuantityAtoms !== order.quantityAtoms) ||
        (orderStatus === DomainOrderStatus.Rejected && order.failedAt === undefined) ||
        ([DomainOrderStatus.Canceled, DomainOrderStatus.Expired].includes(orderStatus) &&
          ((orderStatus === DomainOrderStatus.Canceled && order.canceledAt === undefined) ||
            order.filledQuantityAtoms === order.quantityAtoms)) ||
        [order.updatedAt, order.submittedAt, order.filledAt, order.canceledAt, order.failedAt].some(
          (at) => at !== undefined && (at < order.createdAt || at > decoded.observedAt),
        )
      )
        return yield* fail('Broker checkpoint request or terminal status is inconsistent')
      if (terms !== undefined && !isStopProtection(terms) && parent === undefined) {
        const children = state.orders.filter((entry) => entry.order.parentBrokerOrderId === order.brokerOrderId)
        if (
          children.some(
            (entry) =>
              entry.be30 !== undefined ||
              alpacaOrderStatusToContract(entry.order.status) === DomainOrderStatus.Replaced,
          )
        ) {
          yield* verifyReplayReplacement(order, children)
        } else if (
          Result.isFailure(
            verifyProtectionGroup(
              { ...order, legs: children.map((entry) => entry.order) },
              { symbol: order.symbol, quantityAtoms: order.quantityAtoms, protection: terms },
            ),
          )
        )
          return yield* fail('Broker checkpoint protection group differs from submitted strategy terms')
      }
      const record = state.orders.find((entry) => entry.order.brokerOrderId === order.brokerOrderId)
      const tape = instrumentMarket(order.symbol) === MarketKind.Equity ? config.equityExecutionTape : undefined
      const elections = record?.executions.filter((execution) => execution.stopTradeIndex !== undefined) ?? []
      if (
        elections.length !==
        (tape !== undefined && orderType === DomainOrderType.StopLimit && order.stopTriggeredAt !== undefined ? 1 : 0)
      )
        return yield* fail('Broker checkpoint has unexpected stop-election evidence')
      if (
        orderType === DomainOrderType.StopLimit &&
        (order.stopPriceMicros === undefined ||
          (order.stopTriggeredAt === undefined && (record?.executions.length ?? 0) > 0) ||
          (order.stopTriggeredAt !== undefined &&
            (order.stopTriggeredAt < order.createdAt ||
              order.stopTriggeredAt > order.updatedAt ||
              record?.executions.some((execution) => execution.arrivedAt < (order.stopTriggeredAt ?? '')) === true ||
              (tape !== undefined &&
                (record?.executions[0]?.stopTradeIndex === undefined ||
                  record.executions[0].arrivedAt !== order.stopTriggeredAt)) ||
              record?.executions.some((execution) => {
                const quote = execution.quote
                const stopPrice = order.stopPriceMicros
                if (execution.arrivedAt !== order.stopTriggeredAt || quote === null || stopPrice === undefined)
                  return false
                if (tape === undefined) {
                  return orderSide === DomainSide.Buy
                    ? Math.round(quote.askPrice * 1_000_000) >= Number(stopPrice)
                    : Math.round(quote.bidPrice * 1_000_000) <= Number(stopPrice)
                }
                if (execution.stopTradeIndex === undefined) return false
                const pinnedQuote = equityStopTradeQuote({
                  tape,
                  index: execution.stopTradeIndex,
                  symbol: order.symbol,
                  side: orderSide,
                  stopMicros: stopPrice,
                  atMs: Date.parse(execution.arrivedAt),
                  maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
                })
                return (
                  pinnedQuote !== undefined &&
                  execution.maximumQuoteAgeMs === config.protocol.maximumQuoteAgeMs &&
                  canonicalJsonEqualV1(quote, replayArrivalQuote(pinnedQuote, execution.arrivedAt))
                )
              }) !== true)))
      )
        return yield* fail('Broker checkpoint stop trigger lacks its executable quote')
      if (
        ([DomainOrderStatus.New, DomainOrderStatus.PartiallyFilled, DomainOrderStatus.Filled].includes(orderStatus) ||
          (record?.executions.length ?? 0) > 0) &&
        order.firstArrivedAt === undefined
      )
        return yield* fail('A working or executed order requires its retained broker arrival')
      if (
        order.firstArrivedAt !== undefined &&
        (Date.parse(order.firstArrivedAt) < Date.parse(order.submittedAt) + config.assumptions.latencyMs ||
          order.firstArrivedAt > order.updatedAt ||
          (order.stopTriggeredAt !== undefined && order.stopTriggeredAt < order.firstArrivedAt) ||
          record?.executions.some((execution) => execution.arrivedAt < (order.firstArrivedAt ?? '')) === true)
      )
        return yield* fail('Broker arrival must precede every order execution and follow routing latency')
      if (
        orderTif === DomainTimeInForce.ImmediateOrCancel &&
        ((record?.executions.length ?? 0) > 1 ||
          record?.executions.some((execution) => execution.arrivedAt !== order.firstArrivedAt) === true)
      )
        return yield* fail('Immediate-or-cancel order cannot execute after its first broker arrival')
      if (tape !== undefined && record !== undefined) {
        let previousOffset: bigint | undefined
        for (const execution of record.executions) {
          if (execution.quote === null) continue
          const offset = BigInt(execution.quote.sourceOffset)
          if (previousOffset !== undefined && offset <= previousOffset)
            return yield* fail('Broker checkpoint order executions reverse or repeat tape quote coordinates')
          previousOffset = offset
        }
      }
      orderIds.add(order.brokerOrderId)
      clientIds.add(order.clientOrderId)
    }
    let ledger = yield* createReplayLedger<ReplayBrokerFill>(config.openingCashMicros)
    const expectedFills: (typeof state.fills)[number][] = []
    const expectedFees: (typeof state.fees)[number][] = []
    const consumedLiquidity = new Map<string, bigint>()
    const filledOrders = new Map<
      string,
      { quantity: bigint; notional: bigint; lastFillAt: string; indices: Set<number> }
    >()
    let previousFillAt = ''
    for (const [fillIndex, fill] of state.ledger.fills.entries()) {
      const record = state.orders.find((entry) => entry.order.brokerOrderId === fill.brokerOrderId)
      const order = record?.order
      const prior = filledOrders.get(fill.brokerOrderId)
      const execution = record?.executions[fill.executionIndex - 1]
      const arrivedAtMs = Date.parse(fill.observedAt)
      if (
        order === undefined ||
        fill.executionIndex <= 0 ||
        prior?.indices.has(fill.executionIndex) === true ||
        execution?.outcome.status !== 'filled' ||
        execution.outcome.filledQuantityAtoms !== fill.quantityAtoms ||
        execution.outcome.fillPriceMicros !== fill.priceMicros ||
        execution.outcome.fillNotionalMicros !== fill.notionalMicros ||
        execution.arrivedAt !== fill.observedAt ||
        execution.maximumQuoteAgeMs !== config.protocol.maximumQuoteAgeMs ||
        execution.quote === null ||
        order.firstArrivedAt === undefined ||
        fill.observedAt < order.firstArrivedAt ||
        (alpacaOrderTypeToContract(order.orderType) === DomainOrderType.StopLimit &&
          (order.stopTriggeredAt === undefined || fill.observedAt < order.stopTriggeredAt)) ||
        (alpacaTimeInForceToContract(order.timeInForce) === DomainTimeInForce.ImmediateOrCancel &&
          fill.observedAt !== order.firstArrivedAt) ||
        fill.clientOrderId !== order.clientOrderId ||
        fill.symbol !== order.symbol ||
        fill.side !== order.side ||
        fill.observedAt < order.createdAt ||
        fill.observedAt < previousFillAt ||
        fill.observedAt > decoded.observedAt ||
        fill.quoteSource.availableAtMs > arrivedAtMs ||
        execution.quote.symbol !== fill.symbol ||
        execution.quote.sourceTopic !== fill.quoteSource.topic ||
        execution.quote.sourcePartition !== fill.quoteSource.partition ||
        execution.quote.sourceOffset !== fill.quoteSource.offset ||
        execution.quote.availableAtMs !== fill.quoteSource.availableAtMs ||
        !Schema.is(UtcSourceTimestampSchema)(execution.quote.eventAt) ||
        execution.quote.ageNanos !==
          (BigInt(arrivedAtMs) * 1_000_000n - intradayInstantNanos(execution.quote.eventAt)).toString()
      )
        return yield* fail('Broker checkpoint fill is not bound to its order and quote evaluation')
      const fillOrderType = alpacaOrderTypeToContract(order.orderType)
      const fillOrderTif = alpacaTimeInForceToContract(order.timeInForce)
      if (
        instrumentMarket(order.symbol) === MarketKind.Equity &&
        (fillOrderTif === DomainTimeInForce.Day || fillOrderTif === DomainTimeInForce.ImmediateOrCancel)
      ) {
        const session = calendarSessions.get(accountTradingDate(order.submittedAt))
        const openAt =
          session === undefined ? undefined : order.extendedHours ? session.sessionOpenAt : session.regularOpenAt
        const closeAt =
          session === undefined ? undefined : order.extendedHours ? session.sessionCloseAt : session.regularCloseAt
        if (
          openAt === undefined ||
          closeAt === undefined ||
          arrivedAtMs >= Date.parse(closeAt) ||
          (fillOrderTif === DomainTimeInForce.ImmediateOrCancel && Date.parse(order.submittedAt) < Date.parse(openAt))
        )
          return yield* fail('Broker checkpoint equity fill falls outside its active trading session')
      }
      const tape = instrumentMarket(fill.symbol) === MarketKind.Equity ? config.equityExecutionTape : undefined
      const quoteProtocol = replayBrokerQuoteProtocol(config, fill.symbol)
      let executionQuote: {
        readonly symbol: string
        readonly askPrice: number
        readonly bidPrice: number
        readonly askSize: number
        readonly bidSize: number
      } = execution.quote
      if (tape !== undefined) {
        const authoritativeQuote =
          execution.stopTradeIndex !== undefined
            ? fillOrderType === DomainOrderType.StopLimit &&
              order.stopPriceMicros !== undefined &&
              order.stopTriggeredAt === fill.observedAt
              ? equityStopTradeQuote({
                  tape,
                  index: execution.stopTradeIndex,
                  symbol: fill.symbol,
                  side: alpacaOrderSideToContract(order.side),
                  stopMicros: order.stopPriceMicros,
                  atMs: arrivedAtMs,
                  maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
                })
              : undefined
            : tape.quoteAt(fill.symbol, arrivedAtMs, fill.quoteSource)
        if (
          authoritativeQuote === undefined ||
          replayQuoteRejection(authoritativeQuote, fill.symbol, arrivedAtMs, quoteProtocol) !== null ||
          authoritativeQuote.value.sourceTopic !== fill.quoteSource.topic ||
          authoritativeQuote.value.sourcePartition !== fill.quoteSource.partition ||
          authoritativeQuote.value.sourceOffset !== fill.quoteSource.offset ||
          authoritativeQuote.availableAtMs !== fill.quoteSource.availableAtMs ||
          !canonicalJsonEqualV1(execution.quote, replayArrivalQuote(authoritativeQuote, fill.observedAt))
        )
          return yield* fail('Broker checkpoint fill does not match an executable equity execution tape quote')
        if (execution.stopTradeIndex === undefined) {
          const latestAtArrival =
            fill.observedAt === order.firstArrivedAt ? tape.quoteAt(fill.symbol, arrivedAtMs, null) : undefined
          const matchesInitialArrival =
            latestAtArrival !== undefined &&
            latestAtArrival.value.sourceTopic === authoritativeQuote.value.sourceTopic &&
            latestAtArrival.value.sourcePartition === authoritativeQuote.value.sourcePartition &&
            latestAtArrival.value.sourceOffset === authoritativeQuote.value.sourceOffset &&
            latestAtArrival.availableAtMs === authoritativeQuote.availableAtMs
          const matchesRestingArrival =
            fillOrderTif !== DomainTimeInForce.ImmediateOrCancel && authoritativeQuote.availableAtMs === arrivedAtMs
          const requiresInitialArrival =
            fillOrderTif === DomainTimeInForce.ImmediateOrCancel ||
            (order.parentBrokerOrderId === undefined &&
              fill.executionIndex === 1 &&
              fillOrderType !== DomainOrderType.StopLimit)
          if ((requiresInitialArrival && !matchesInitialArrival) || (!matchesInitialArrival && !matchesRestingArrival))
            return yield* fail('Broker checkpoint fill does not match the point-in-time execution tape quote')
        }
        executionQuote = authoritativeQuote.value
      } else if (
        replayQuoteRejection(
          { availableAtMs: execution.quote.availableAtMs, value: execution.quote },
          fill.symbol,
          arrivedAtMs,
          quoteProtocol,
        ) !== null
      )
        return yield* fail('Broker checkpoint fill quote violates replay freshness or identity rules')
      const quantityAtFill = replayQuantityAtFill(state, order, fillIndex)
      const remainingAtFill = quantityAtFill - (prior?.quantity ?? 0n)
      const liquidityKey = quoteLiquidityKey(fill.symbol, order.side, fill.quoteSource)
      const priorConsumption = consumedLiquidity.get(liquidityKey) ?? 0n
      const outcome = yield* executeReplayQuote(
        config,
        order.side,
        remainingAtFill.toString(),
        order.limitPriceMicros,
        executionQuote,
        priorConsumption,
      )
      if (
        outcome.status !== 'filled' ||
        outcome.filledQuantityAtoms.toString() !== fill.quantityAtoms ||
        outcome.fillPriceMicros.toString() !== fill.priceMicros ||
        outcome.fillNotionalMicros.toString() !== fill.notionalMicros ||
        outcome.remainingQuantityAtoms.toString() !== execution.outcome.remainingQuantityAtoms
      )
        return yield* fail('Broker checkpoint fill differs from replay quote execution rules')
      consumedLiquidity.set(liquidityKey, priorConsumption + BigInt(fill.quantityAtoms))
      const owner =
        order.parentBrokerOrderId === undefined
          ? order
          : state.orders.find((value) => value.order.brokerOrderId === order.parentBrokerOrderId)?.order
      const short =
        isEquityShortProtection(owner?.nativeProtection) ||
        ledger.positions.some((position) => position.symbol === fill.symbol && BigInt(position.quantityAtoms) < 0n)
      if ((fill.inventorySide === 'SHORT') !== short)
        return yield* fail('Broker checkpoint inventory direction differs from its native intent and prior liability')
      const totalQuantity = (prior?.quantity ?? 0n) + BigInt(fill.quantityAtoms)
      const totalNotional = (prior?.notional ?? 0n) + BigInt(fill.notionalMicros)
      const next = yield* applyReplayFill(
        ledger,
        fill,
        remainingAtFill.toString(),
        config.protocol.executionModel,
        config.assumptions.feeMultiplierPpm,
      )
      const fee = replayFeeActivity(
        state.accountId,
        fill,
        ledger.executionFeesMicros,
        next.executionFeesMicros,
        config.assumptions.feeMultiplierPpm,
      )
      if (fee !== null) expectedFees.push({ ...fee, date: yield* Schema.decodeUnknownResult(IsoDateSchema)(fee.date) })
      const complete = totalQuantity === quantityAtFill
      expectedFills.push({
        accountId: state.accountId,
        activityId: `fill::${String(expectedFills.length).padStart(16, '0')}::${fill.brokerOrderId}::${fill.executionIndex}`,
        cumulativeQuantityAtoms: totalQuantity.toString(),
        leavesQuantityAtoms: (quantityAtFill - totalQuantity).toString(),
        priceAtoms: (BigInt(fill.priceMicros) * 1000n).toString(),
        quantityAtoms: fill.quantityAtoms,
        side: fill.side,
        symbol: fill.symbol,
        transactionTime: fill.observedAt,
        brokerOrderId: fill.brokerOrderId,
        type: complete ? TradeActivityType.Fill : TradeActivityType.PartialFill,
        orderStatus: contractOrderStatusToAlpaca(
          complete
            ? DomainOrderStatus.Filled
            : fillOrderTif !== DomainTimeInForce.ImmediateOrCancel
              ? DomainOrderStatus.PartiallyFilled
              : DomainOrderStatus.Canceled,
        ),
      })
      filledOrders.set(fill.brokerOrderId, {
        quantity: totalQuantity,
        notional: totalNotional,
        lastFillAt: fill.observedAt,
        indices: new Set([...(prior?.indices ?? []), fill.executionIndex]),
      })
      previousFillAt = fill.observedAt
      ledger = next
    }
    for (const { order, executions } of state.orders) {
      const fills = filledOrders.get(order.brokerOrderId)
      if (
        BigInt(order.filledQuantityAtoms) !== (fills?.quantity ?? 0n) ||
        (fills !== undefined &&
          (order.filledAt !== fills.lastFillAt ||
            order.filledAveragePriceMicros !==
              ((fills.notional * 1_000_000_000n + fills.quantity / 2n) / fills.quantity).toString())) ||
        (alpacaOrderStatusToContract(order.status) === DomainOrderStatus.New &&
          (order.filledQuantityAtoms !== '0' ||
            (executions.length === 0 &&
              order.parentBrokerOrderId === undefined &&
              alpacaOrderTypeToContract(order.orderType) !== DomainOrderType.StopLimit))) ||
        (alpacaOrderStatusToContract(order.status) === DomainOrderStatus.PartiallyFilled &&
          (fills === undefined || fills.quantity >= BigInt(order.quantityAtoms))) ||
        executions.some(
          (execution, index) =>
            execution.submittedAt !== order.submittedAt ||
            execution.arrivedAt < order.submittedAt ||
            execution.arrivedAt > order.updatedAt ||
            (index > 0 && execution.arrivedAt < (executions[index - 1]?.arrivedAt ?? '')) ||
            (execution.outcome.status === 'filled' && fills?.indices.has(index + 1) !== true),
        )
      )
        return yield* fail('Broker checkpoint order status or execution history does not reconstruct exactly')
    }
    if (
      (yield* canonicalHashV1Result(ledger)) !== (yield* canonicalHashV1Result(state.ledger)) ||
      (yield* canonicalHashV1Result(expectedFills)) !== (yield* canonicalHashV1Result(state.fills)) ||
      (yield* canonicalHashV1Result(expectedFees)) !== (yield* canonicalHashV1Result(state.fees))
    )
      return yield* fail('Broker checkpoint cash, positions, fees or activities do not reconstruct exactly')
    const dates = state.sessionCloses.map((close) => close.sessionDate)
    if (
      new Set(dates).size !== dates.length ||
      dates.some(
        (date, index) =>
          date > decoded.observedAt.slice(0, 10) ||
          (index > 0 && date <= (dates[index - 1] ?? '')) ||
          !config.calendar.some((session) => session.date === date),
      )
    )
      return yield* fail('Broker checkpoint session closes are duplicated or outside its calendar')
    for (const close of state.sessionCloses) {
      const session = calendarSessions.get(close.sessionDate)
      if (
        session === undefined ||
        session.regularCloseAt > decoded.observedAt ||
        session.regularCloseAt < state.createdAt
      )
        return yield* fail('Broker checkpoint records a close before market close')
    }
    return decoded
  }).pipe(
    Result.mapError((cause) => new ReplayCheckpointFailure({ message: 'Broker checkpoint validation failed', cause })),
  )

export const makeReplayBrokerCheckpoint = (
  config: ReplayBrokerEvidenceConfig,
  state: ReplayBrokerState,
  observedAt: string,
) =>
  Result.gen(function* () {
    const material = {
      schemaVersion: 'bayn.simulated-broker-checkpoint.v10' as const,
      configurationHash: yield* replayBrokerConfigurationHash(config),
      sourceManifestHash: config.sourceManifestHash,
      observedAt,
      state,
    }
    return yield* restoreReplayBrokerCheckpoint(
      { ...material, checkpointHash: yield* canonicalHashV1Result(material) },
      config,
    )
  })
