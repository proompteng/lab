import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { checkAsyncProperty } from '../testing/property-test-support'
import { SubmissionDenialReason } from './submission-denial'
import { brokerAssetFixture, cachedBrokerStateFixture, submissionProjectionFixture } from './broker-state-cache.fixture'

import { Cause, Clock, Effect, Exit, Fiber, Result } from 'effect'
import { fixedCapitalPricing } from '../testing/execution-capital.test-support'
import { TestClock } from 'effect/testing'

import {
  AccountStatus,
  AssetClass,
  AssetReadPurpose,
  AssetStatus,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  type Account,
  type AccountConfigurationObservation,
  type BrokerReadShape,
  type Order,
  type Position,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { normalizeAccountConfigurationResult, normalizeAssetResult } from '../broker/alpaca/normalizers'
import type { BrokerMutationShape } from '../broker/alpaca-mutations/model'
import { MutationOperation, invalidRequest } from '../broker/alpaca-mutations/model'
import type { CancelReceipt, SubmitReceipt } from '../broker/alpaca-mutations/model'
import { IntentState, OrderSide, OrderType, TimeInForce, type Intent } from './contracts'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  makeCapitalGrantRecord,
  type ExecutionStrategyIdentity,
  type GrantedCapitalAuthority,
  type ExecutionCapitalLimits,
  type MutationExecutionAuthority,
} from './authority'
import { bracketEntryRisk } from './mutation-authority/bracket-risk'
import {
  isPersistedGrantExecutionAuthority,
  makeAuthorityGuardedBrokerMutation,
  confirmExecutionBrokerState,
  validateExecutionBrokerSubmitSnapshot,
  validateExecutionCapitalLimits,
  validatePersistedCapitalGrantForSubmit,
  type FinalSubmitAuthorization,
} from './mutation-authority'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const authorityGenerationHash = '1'.repeat(64)
const activeAt = '2026-07-28T08:00:00.000Z'
const strategy: ExecutionStrategyIdentity = {
  name: 'risk-balanced-trend',
  behaviorHash: '2'.repeat(64),
  parameterHash: '3'.repeat(64),
  parameterSchemaVersion: 'bayn.risk-balanced-trend.protocol.v4',
}
const defaultLimits: ExecutionCapitalLimits = {
  maxGrossNotionalMicros: '1000000000',
  maxOrderNotionalMicros: '500000000',
  maxPositionNotionalMicros: '750000000',
  maxDailyLossMicros: '100000000',
  maxOpenOrders: 5,
}
const evidence: ReadEvidence = {
  requestId: 'mutation-authority-test',
  status: 200,
  contentHash: '4'.repeat(64),
  observedAt: activeAt,
}
const readResult = <A>(value: A, observedAt: string = evidence.observedAt): ReadResult<A> => ({
  value,
  evidence: { ...evidence, observedAt },
})

const account = (overrides: Partial<Account> = {}): Account => ({
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: null,

  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: '1000000000',
  equityMicros: '1000000000',
  lastEquityMicros: '1000000000',
  buyingPowerMicros: '1000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: activeAt,
  ...overrides,
})

const position = (overrides: Partial<Position> = {}): Position => ({
  accountId,
  assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
  symbol: 'AMD',
  exchange: AssetExchange.Nasdaq,
  assetClass: AssetClass.UsEquity,
  side: PositionSide.Long,
  quantityAtoms: '1000000000',
  averageEntryPriceMicros: '100000000',
  costBasisMicros: '100000000',
  marketPriceMicros: '100000000',
  marketValueMicros: '100000000',
  unrealizedPnlMicros: '0',
  observedAt: activeAt,
  ...overrides,
})

type OmittedOrderField =
  | 'filledAveragePriceMicros'
  | 'limitPriceMicros'
  | 'notionalMicros'
  | 'quantityAtoms'
  | 'stopPriceMicros'

const order = (overrides: Partial<Order> = {}, omitted: readonly OmittedOrderField[] = []): Order => {
  const value: Order = {
    accountId,
    brokerOrderId: '61e69015-8549-4bfd-b9c3-01e75843f47d',
    clientOrderId: 'open-order-1',
    createdAt: activeAt,
    submittedAt: activeAt,
    assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
    symbol: 'AMD',
    assetClass: AssetClass.UsEquity,
    quantityAtoms: '1000000000',
    notionalMicros: '100000000',
    filledQuantityAtoms: '0',
    orderClass: OrderClass.Simple,
    orderType: BrokerOrderType.Market,
    side: BrokerOrderSide.Buy,
    timeInForce: BrokerTimeInForce.Day,
    status: OrderStatus.New,
    extendedHours: false,
    observedAt: activeAt,
    ...overrides,
  }
  for (const field of omitted) Reflect.deleteProperty(value, field)
  return value
}

const intent = (overrides: Partial<Intent> = {}): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId: '5'.repeat(64),
  authorityGenerationHash,
  riskDecisionId: '6'.repeat(64),
  strategyName: strategy.name,
  cycleId: '7'.repeat(64),
  decisionHash: '8'.repeat(64),
  policyHash: '9'.repeat(64),
  accountId,
  clientOrderId: 'mutation-authority-intent',
  symbol: 'AMD',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1000000000',
  notionalLimitMicros: '100000000',
  limitPriceMicros: '100000000',
  state: IntentState.Approved,
  createdAt: activeAt,
  ...overrides,
})

const identity = (environment: BrokerEnvironment) =>
  Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment,
      accountId,
    }),
  )

const persistedGrantRecord = (
  limits: ExecutionCapitalLimits = defaultLimits,
  environment: BrokerEnvironment = BrokerEnvironment.Live,
  grantStrategy: ExecutionStrategyIdentity = strategy,
) =>
  Result.getOrThrow(
    makeCapitalGrantRecord({
      schemaVersion: 'bayn.capital-grant.v2',
      brokerIdentity: identity(environment),
      authorityGenerationHash,
      strategy: grantStrategy,
      limits,
      validFrom: '2026-07-28T07:00:00.000Z',
      validUntil: '2026-07-28T09:00:00.000Z',
      issuedAt: '2026-07-28T06:00:00.000Z',
      issuedBy: 'operator:test',
    }),
  )

const mutationAuthority = (
  environment: BrokerEnvironment,
  capitalAuthority: GrantedCapitalAuthority,
  grantStrategy: ExecutionStrategyIdentity = strategy,
): MutationExecutionAuthority => {
  const constructed = makeExecutionAuthority({
    brokerIdentity: identity(environment),
    brokerAccess: BrokerAccess.Mutation,
    capitalAuthority,
    strategy: grantStrategy,
    observedAt: activeAt,
  })
  if (Result.isFailure(constructed) || constructed.success.brokerAccess !== BrokerAccess.Mutation) {
    throw new Error('mutation authority fixture must construct')
  }
  return constructed.success
}

const submitReceipt: SubmitReceipt = {
  requestHash: 'a'.repeat(64),
  order: order({ status: OrderStatus.Accepted }),
  evidence: {
    requestId: 'submit-receipt',
    status: 200,
    contentHash: 'b'.repeat(64),
    observedAt: activeAt,
  },
}
const cancelReceipt: CancelReceipt = {
  requestHash: 'c'.repeat(64),
  brokerOrderId: order().brokerOrderId,
  evidence: {
    requestId: 'cancel-receipt',
    status: 204,
    contentHash: 'd'.repeat(64),
    observedAt: activeAt,
  },
}

interface ScenarioInput {
  readonly environment?: BrokerEnvironment
  readonly grant?: ReturnType<typeof persistedGrantRecord>
  readonly persisted?: GrantedCapitalAuthority | undefined
  readonly observedAt?: string
  readonly accountObservedAt?: string
  readonly positionsObservedAt?: string
  readonly ordersObservedAt?: string
  readonly positionsConfirmedAt?: string
  readonly ordersConfirmedAt?: string
  readonly assetOverrides?: Partial<ReturnType<typeof brokerAssetFixture>>
  readonly shortConfiguration?: AccountConfigurationObservation
  readonly brokerAccount?: Account
  readonly freshShortAccount?: Account
  readonly brokerAccountAtRead?: (orderReads: number) => Account
  readonly positions?: readonly Position[]
  readonly positionSnapshots?: readonly (readonly Position[])[]
  readonly openOrders?: readonly Order[]
  readonly orderSnapshots?: readonly (readonly Order[])[]
  readonly proposedIntent?: Intent
  readonly persistedAtRead?: (positionReads: number) => GrantedCapitalAuthority | undefined
  readonly finalSubmitAuthorization?: FinalSubmitAuthorization
  readonly maxNetExposureMicros?: string
  readonly currentDailyTradedNotionalMicros?: string
  readonly maxDailyTradedNotionalMicros?: string | null
  readonly peakEquityMicros?: string
  readonly maxDrawdownMicros?: string
  readonly closeOnly?: boolean
  readonly maximumCryptoEntryTakerFeeBps?: 18 | 25 | null
}

const runLiveSubmit = async (input: ScenarioInput = {}) => {
  const environment = input.environment ?? BrokerEnvironment.Live
  const grant = input.grant ?? persistedGrantRecord(defaultLimits, environment)
  const trace: string[] = []
  let submits = 0
  let grantReads = 0
  let positionReads = 0
  let orderReads = 0
  let orderLimit: number | undefined
  const unusedRead = Effect.die(new Error('unused broker read in mutation authority test'))
  const brokerRead: BrokerReadShape = {
    account: Effect.sync(() => {
      trace.push('account')
      return readResult(
        input.brokerAccountAtRead?.(orderReads) ?? input.brokerAccount ?? account(),
        input.accountObservedAt,
      )
    }),
    accountConfiguration:
      input.shortConfiguration === undefined ? unusedRead : Effect.succeed(readResult(input.shortConfiguration)),
    assetBySymbol: (symbol) =>
      Effect.succeed(readResult({ ...brokerAssetFixture(symbol, activeAt), ...input.assetOverrides })),
    positions: Effect.sync(() => {
      trace.push('positions')
      const snapshots = input.positionSnapshots
      const positions = snapshots?.[Math.min(positionReads, snapshots.length - 1)] ?? input.positions ?? []
      positionReads += 1
      return readResult(positions, input.positionsConfirmedAt ?? input.positionsObservedAt)
    }),
    orders: (query) =>
      Effect.sync(() => {
        trace.push('orders')
        orderLimit = query?.limit
        const snapshots = input.orderSnapshots
        const orders = snapshots?.[Math.min(orderReads, snapshots.length - 1)] ?? input.openOrders ?? []
        orderReads += 1
        return readResult(orders, input.ordersConfirmedAt ?? input.ordersObservedAt)
      }),
    orderById: () => unusedRead,
    orderByClientId: () => unusedRead,
    feeActivities: () => unusedRead,
    fillActivities: () => unusedRead,
    marketCalendar: () => unusedRead,
  }
  const brokerMutation: BrokerMutationShape = {
    submit: () =>
      Effect.sync(() => {
        trace.push('submit')
        submits += 1
        return submitReceipt
      }),
    cancel: () => Effect.succeed(cancelReceipt),
  }
  const authority = mutationAuthority(environment, grantedCapitalAuthority(grant))
  if (!isPersistedGrantExecutionAuthority(authority)) {
    throw new Error('persisted submit fixture requires persisted-grant authority')
  }
  const persistedCapitalGrants = {
    read: () =>
      Effect.sync(() => {
        trace.push('grant')
        grantReads += 1
        if (input.persistedAtRead !== undefined) return input.persistedAtRead(positionReads)
        return input.persisted === undefined && !('persisted' in input)
          ? grantedCapitalAuthority(grant)
          : input.persisted
      }),
  }
  const currentUtcInstant = Effect.sync(() => {
    trace.push('clock')
    return input.observedAt ?? activeAt
  })
  const finalSubmitAuthorization: FinalSubmitAuthorization =
    input.finalSubmitAuthorization ??
    ((proposedIntent, transmit) =>
      Effect.gen(function* () {
        const cachedPositions = input.positionSnapshots?.[0] ?? input.positions ?? []
        const cachedOrders = input.orderSnapshots?.[0] ?? input.openOrders ?? []
        // Earlier native reconciliation supplies the cache; the live read supplies its next observation.
        positionReads = input.positionSnapshots === undefined ? 0 : 1
        orderReads = input.orderSnapshots === undefined ? 0 : 1
        const cached = cachedBrokerStateFixture(input.brokerAccount ?? account(), cachedPositions, cachedOrders)
        const read = submissionProjectionFixture(brokerRead)
        const freshShortAccount = input.freshShortAccount
        const shortRead =
          freshShortAccount === undefined || read.projection === undefined
            ? read
            : {
                ...read,
                projection: {
                  ...read.projection,
                  fresh: {
                    ...brokerRead,
                    account: Effect.succeed(readResult(freshShortAccount, freshShortAccount.observedAt)),
                  },
                },
              }
        const snapshot = yield* confirmExecutionBrokerState(
          {
            ...cached,
            state: {
              ...cached.state,
              positionsObservedAt: input.positionsObservedAt ?? cached.state.positionsObservedAt,
              ordersObservedAt: input.ordersObservedAt ?? cached.state.ordersObservedAt,
            },
          },
          proposedIntent,
          shortRead,
        )
        const persisted = yield* persistedCapitalGrants.read()
        if (persisted === undefined) return yield* Effect.fail({ _tag: 'PersistedCapitalGrantMissing' as const })
        const observedAt = yield* currentUtcInstant
        const freshAuthority = validatePersistedCapitalGrantForSubmit(authority, persisted, observedAt)
        if (Result.isFailure(freshAuthority)) return yield* Effect.fail(freshAuthority.failure)
        const validation = validateExecutionBrokerSubmitSnapshot(
          freshAuthority.success,
          freshAuthority.success.capitalAuthority.persistedGrant.grant.limits,
          proposedIntent,
          snapshot,
          observedAt,
          {
            closeOnly: input.closeOnly ?? false,
            hardCloseLimits: freshAuthority.success.capitalAuthority.persistedGrant.grant.limits,
            maximumCryptoEntryTakerFeeBps:
              input.maximumCryptoEntryTakerFeeBps === undefined ? 25 : input.maximumCryptoEntryTakerFeeBps,
            maxBrokerStateAgeMs: 300_000,
            maxNetExposureMicros: input.maxNetExposureMicros ?? '1000000000',
            currentDailyTradedNotionalMicros: input.currentDailyTradedNotionalMicros ?? '0',
            maxDailyTradedNotionalMicros:
              input.maxDailyTradedNotionalMicros === undefined ? '1000000000' : input.maxDailyTradedNotionalMicros,
            dayStartEquityMicros: '1000000000',
            peakEquityMicros: input.peakEquityMicros ?? '1000000000',
            maxDrawdownMicros: input.maxDrawdownMicros ?? '1000000000',
          },
        )
        if (Result.isFailure(validation)) return yield* Effect.fail(validation.failure)
        trace.push('authorize')
        return yield* transmit
      }))
  const guarded = makeAuthorityGuardedBrokerMutation(authority, {
    brokerMutation,
    finalSubmitAuthorization,
  })
  const exit = await Effect.runPromiseExit(guarded.submit(input.proposedIntent ?? intent()))
  return { exit, grant, grantReads, orderLimit, orderReads, positionReads, submits, trace }
}

const failureTag = (exit: Awaited<ReturnType<typeof runLiveSubmit>>['exit']): string | undefined => {
  if (exit._tag !== 'Failure') return undefined
  const failure = exit.cause.reasons.find(Cause.isFailReason)?.error
  return failure?.cause?.['tag']
}

test.each([
  'eligible',
  'covered-long',
  'borrow-revoked',
  'shorting-disabled',
  'configuration-disabled',
  'stale-account',
  'fresh-account-with-older-projection',
  'cash-changed-after-projection',
  'stale-asset',
  'stale-configuration',
  'collateral',
  'cover-after-revocation',
] as const)('native equity short final transmission: %s', async (scenario) => {
  const at = '2026-07-28T14:30:00.000Z'
  const stale = '2026-07-28T14:29:45.000Z'
  const original = persistedGrantRecord(defaultLimits, BrokerEnvironment.Sandbox)
  const { grantHash: _hash, ...material } = original
  const grant = Result.getOrThrow(makeCapitalGrantRecord({ ...material, validUntil: '2026-07-28T15:00:00.000Z' }))
  const covering = scenario === 'cover-after-revocation'
  const refreshAccount =
    scenario === 'fresh-account-with-older-projection' || scenario === 'cash-changed-after-projection'
  const projectedAt = refreshAccount ? '2026-07-28T14:29:27.976Z' : scenario === 'stale-account' ? stale : at
  const expectedSubmit =
    scenario === 'eligible' ||
    scenario === 'covered-long' ||
    scenario === 'fresh-account-with-older-projection' ||
    covering
  const observed = await runLiveSubmit({
    environment: BrokerEnvironment.Sandbox,
    grant,
    observedAt: at,
    accountObservedAt: projectedAt,
    positionsObservedAt: at,
    ordersObservedAt: at,
    brokerAccount: account({
      shortingEnabled: scenario !== 'shorting-disabled' && !covering,
      observedAt: projectedAt,
      buyingPowerMicros: scenario === 'collateral' ? '149999999' : '1000000000',
    }),
    ...(refreshAccount
      ? {
          freshShortAccount: account({
            shortingEnabled: true,
            observedAt: at,
            cashMicros: scenario === 'cash-changed-after-projection' ? '990000000' : '1000000000',
          }),
        }
      : {}),
    shortConfiguration: Result.getOrThrow(
      normalizeAccountConfigurationResult(
        { fractional_trading: true, no_shorting: scenario === 'configuration-disabled' || covering },
        scenario === 'stale-configuration' ? stale : at,
      ),
    ),
    assetOverrides: Result.getOrThrow(
      normalizeAssetResult(
        {
          id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
          symbol: 'AMD',
          class: AssetClass.UsEquity,
          exchange: AssetExchange.Nasdaq,
          status: AssetStatus.Active,
          tradable: true,
          fractionable: true,
          marginable: true,
          shortable: scenario !== 'borrow-revoked' && !covering,
          borrow_status: scenario !== 'borrow-revoked' && !covering ? 'easy_to_borrow' : 'hard_to_borrow',
        },
        'AMD',
        scenario === 'stale-asset' ? stale : at,
      ),
    ),
    ...(scenario === 'covered-long'
      ? {
          positions: [position({ symbol: 'NVDA', observedAt: at })],
          maxNetExposureMicros: '100000000',
          openOrders: [
            order(
              {
                symbol: 'NVDA',
                side: BrokerOrderSide.Sell,
                brokerOrderId: 'profit',
                parentBrokerOrderId: 'parent',
                orderType: BrokerOrderType.Limit,
                limitPriceMicros: '115000000',
                observedAt: at,
              },
              ['notionalMicros'],
            ),
            order(
              {
                symbol: 'NVDA',
                side: BrokerOrderSide.Sell,
                brokerOrderId: 'stop',
                clientOrderId: 'stop',
                parentBrokerOrderId: 'parent',
                orderType: BrokerOrderType.StopLimit,
                status: OrderStatus.Held,
                stopPriceMicros: '98000000',
                limitPriceMicros: '97000000',
                observedAt: at,
              },
              ['notionalMicros'],
            ),
          ],
        }
      : {}),
    ...(covering
      ? {
          positions: [
            position({
              side: PositionSide.Short,
              quantityAtoms: '-1000000000',
              costBasisMicros: '-100000000',
              marketValueMicros: '-100000000',
              observedAt: at,
            }),
          ],
          closeOnly: true,
        }
      : {}),
    proposedIntent: intent({
      side: covering ? OrderSide.Buy : OrderSide.Sell,
      createdAt: at,
      ...(covering
        ? {}
        : {
            protection: {
              _tag: 'EquityShortBracket',
              stopPriceMicros: '102000000',
              stopLimitPriceMicros: '103000000',
              profitLimitPriceMicros: '97000000',
            },
          }),
    }),
  })
  expect(observed.submits).toBe(expectedSubmit ? 1 : 0)
  expect(observed.exit._tag).toBe(expectedSubmit ? 'Success' : 'Failure')
})

test.each([
  [4, 18, 0],
  [3, 18, 0],
  [null, 18, 0],
  [5, 18, 0],
  [4, null, 0],
  [null, 25, 0],
] as const)('disabled crypto entry tier %s with fee ceiling %s transmits %s times', async (tier, ceiling, expected) => {
  const result = await runLiveSubmit({
    maximumCryptoEntryTakerFeeBps: ceiling,
    brokerAccount: account({
      cryptoStatus: 'ACTIVE',
      cryptoFeeTier: tier,
      nonMarginableBuyingPowerMicros: '1000000000',
    }),
    proposedIntent: intent({
      symbol: 'BTC/USD',
      quantityAtoms: '1000000',
      limitPriceMicros: '80000000000',
      notionalLimitMicros: '80000000',
      timeInForce: TimeInForce.ImmediateOrCancel,
    }),
  })
  expect(result.submits).toBe(expected)
  expect(Exit.isSuccess(result.exit)).toBe(false)
})

test('a cached crypto fee discount cannot re-enable crypto entries', async () => {
  const result = await runLiveSubmit({
    maximumCryptoEntryTakerFeeBps: 18,
    brokerAccount: account({
      cryptoStatus: 'ACTIVE',
      cryptoFeeTier: 4,
      nonMarginableBuyingPowerMicros: '1000000000',
      observedAt: '2026-07-28T07:59:59.000Z',
    }),
    proposedIntent: intent({
      symbol: 'BTC/USD',
      quantityAtoms: '1000000',
      limitPriceMicros: '80000000000',
      notionalLimitMicros: '80000000',
      timeInForce: TimeInForce.ImmediateOrCancel,
    }),
  })
  expect(result.submits).toBe(0)
  expect(Exit.isFailure(result.exit)).toBe(true)
  if (Exit.isFailure(result.exit)) expect(Cause.pretty(result.exit.cause)).toContain('crypto entries are disabled')
})

test('final submission admits a covered crypto protective stop through all capital and instrument checks', async () => {
  const scenario: ScenarioInput = {
    proposedIntent: intent({
      symbol: 'BTC/USD',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.GoodUntilCanceled,
      quantityAtoms: '1500000',
      limitPriceMicros: '81016592310',
      notionalLimitMicros: '121524888',
      protection: { _tag: 'StopLimit', stopPriceMicros: '81097690000', entryDecisionHash: '8'.repeat(64) },
    }),
    closeOnly: true,
    brokerAccount: account({ cryptoStatus: 'ACTIVE', nonMarginableBuyingPowerMicros: '1000000000' }),
    positions: [
      position({
        symbol: 'BTC/USD',
        assetClass: AssetClass.Crypto,
        exchange: AssetExchange.Crypto,
        quantityAtoms: '1500000',
        averageEntryPriceMicros: '81143760000',
        costBasisMicros: '121715640',
        marketPriceMicros: '81100000000',
        marketValueMicros: '121650000',
      }),
    ],
  }
  const result = await runLiveSubmit(scenario)
  expect(result.submits).toBe(1)
  expect(Exit.isSuccess(result.exit)).toBe(true)
  for (const changed of [{ positions: [] }, { assetOverrides: { tradable: false } }, { persisted: undefined }]) {
    const denied = await runLiveSubmit({ ...scenario, ...changed })
    expect(denied.submits, Object.keys(changed).join(',')).toBe(0)
    expect(Exit.isFailure(denied.exit)).toBe(true)
  }
})

describe('final broker mutation authority', () => {
  test('property: native fractional BUY and SELL orders obey the exact final money ceiling', async () => {
    await checkAsyncProperty(
      'native-final-order-ceiling',
      fc.asyncProperty(
        fc.constantFrom('AMD', 'BTC/USD', 'ETH/USD', 'SOL/USD'),
        fc.constantFrom(OrderSide.Buy, OrderSide.Sell),
        fc.bigInt({ min: 1n, max: 999999999n }),
        fc.bigInt({ min: 10000n, max: 20000n }),
        async (symbol, side, fraction, priceTicks) => {
          const quantity = 1000000000n + fraction
          const price = priceTicks * 10000n
          const numerator = quantity * price
          const ceiling = (numerator + 999999999n) / 1000000000n
          const proposedIntent = intent({
            symbol,
            side,
            quantityAtoms: quantity.toString(),
            limitPriceMicros: price.toString(),
            timeInForce: symbol.includes('/') ? TimeInForce.ImmediateOrCancel : TimeInForce.Day,
            notionalLimitMicros: ((numerator + (side === OrderSide.Buy ? 999999999n : 0n)) / 1000000000n).toString(),
          })
          const common = {
            environment: BrokerEnvironment.Sandbox,
            brokerAccount: account({ cryptoStatus: 'ACTIVE', nonMarginableBuyingPowerMicros: '1000000000' }),
            proposedIntent,
            positions:
              side === OrderSide.Buy
                ? []
                : [
                    position({
                      symbol,
                      quantityAtoms: quantity.toString(),
                      marketPriceMicros: price.toString(),
                      averageEntryPriceMicros: price.toString(),
                      marketValueMicros: ceiling.toString(),
                      costBasisMicros: ceiling.toString(),
                      unrealizedPnlMicros: '0',
                    }),
                  ],
          }
          const atCap = await runLiveSubmit({
            ...common,
            grant: persistedGrantRecord(
              { ...defaultLimits, maxOrderNotionalMicros: ceiling.toString() },
              BrokerEnvironment.Sandbox,
            ),
          })
          const entryAllowed = !symbol.includes('/') || side === OrderSide.Sell
          expect(atCap.exit._tag).toBe(entryAllowed ? 'Success' : 'Failure')
          expect(atCap.submits).toBe(entryAllowed ? 1 : 0)
          const overCap = await runLiveSubmit({
            ...common,
            grant: persistedGrantRecord(
              { ...defaultLimits, maxOrderNotionalMicros: (ceiling - 1n).toString() },
              BrokerEnvironment.Sandbox,
            ),
          })
          expect(failureTag(overCap.exit)).toBe(entryAllowed ? 'OrderNotionalLimitExceeded' : 'InstrumentError')
          expect(overCap.submits).toBe(0)
        },
      ),
    )
  })

  for (const symbol of ['BTC/USD', 'ETH/USD', 'SOL/USD'])
    test(`${symbol} cannot enter despite valid native precision and PAPER cash authority`, async () => {
      const cryptoAccount = account({ cryptoStatus: 'ACTIVE', nonMarginableBuyingPowerMicros: '1000000000' })
      const proposedIntent = intent({
        symbol,
        quantityAtoms: '31234567',
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.ImmediateOrCancel,
        notionalLimitMicros: '3123457',
      })
      const common = { environment: BrokerEnvironment.Sandbox, brokerAccount: cryptoAccount, proposedIntent }
      const submitted = await runLiveSubmit(common)
      expect(Exit.isFailure(submitted.exit)).toBe(true)
      expect(failureTag(submitted.exit)).toBe('InstrumentError')
      expect(submitted.submits).toBe(0)
      for (const changed of [
        { brokerAccount: { ...cryptoAccount, cryptoStatus: 'INACTIVE' } },
        { brokerAccount: { ...cryptoAccount, nonMarginableBuyingPowerMicros: '1' } },
        { assetOverrides: { minimumQuantityAtoms: '40000000' } },
        { assetOverrides: { quantityIncrementAtoms: '10' } },
      ]) {
        const rejected = await runLiveSubmit({ ...common, ...changed })
        expect(Exit.isFailure(rejected.exit)).toBe(true)
        expect(rejected.submits).toBe(0)
      }
    })

  test('uses one coherent submission projection and never its direct reader', async () => {
    const unusedRead = Effect.die('Unexpected broker GET during submission')
    const fresh: BrokerReadShape = {
      account: unusedRead,
      positions: unusedRead,
      orders: () => unusedRead,
      accountConfiguration: unusedRead,
      assetBySymbol: (symbol) => Effect.succeed(readResult(brokerAssetFixture(symbol, activeAt))),
      orderById: () => unusedRead,
      orderByClientId: () => unusedRead,
      fillActivities: () => unusedRead,
      feeActivities: () => unusedRead,
      marketCalendar: () => unusedRead,
    }
    let reads = 0
    const cached: BrokerReadShape = {
      ...fresh,
      projection: {
        fresh,
        reconciliationSnapshot: unusedRead,
        invalidate: Effect.void,
        withMutation: (effect) => effect,
        submissionSnapshot: (id) =>
          Effect.sync(() => {
            expect(id).toBe(intent().intentId)
            reads += 1
            return { account: readResult(account()), positions: readResult([position()]), openOrders: readResult([]) }
          }),
      },
    }
    const snapshot = await Effect.runPromise(
      confirmExecutionBrokerState(cachedBrokerStateFixture(account(), [position()]), intent(), cached),
    )
    expect(snapshot.positions).toEqual([position()])
    expect(snapshot.account).toEqual(account())
    expect(reads).toBe(1)
  })

  test('confirms non-short equity instrument from projection.fresh rather than outer brokerRead', async () => {
    const unusedRead = Effect.die('unexpected read')
    let outerAssetCalls = 0
    const freshPurposes: AssetReadPurpose[] = []
    const fresh: BrokerReadShape = {
      account: unusedRead,
      positions: unusedRead,
      orders: () => unusedRead,
      accountConfiguration: unusedRead,
      assetBySymbol: (symbol, purpose) =>
        Effect.sync(() => {
          freshPurposes.push(purpose)
          return readResult({ ...brokerAssetFixture(symbol, activeAt), tradable: false })
        }),
      orderById: () => unusedRead,
      orderByClientId: () => unusedRead,
      fillActivities: () => unusedRead,
      feeActivities: () => unusedRead,
      marketCalendar: () => unusedRead,
    }
    const cached: BrokerReadShape = {
      ...fresh,
      assetBySymbol: (symbol) =>
        Effect.sync(() => {
          outerAssetCalls += 1
          return readResult({ ...brokerAssetFixture(symbol, activeAt), tradable: true })
        }),
      projection: {
        fresh,
        reconciliationSnapshot: unusedRead,
        invalidate: Effect.void,
        withMutation: (effect) => effect,
        submissionSnapshot: () =>
          Effect.succeed({
            account: readResult(account()),
            positions: readResult([position()]),
            openOrders: readResult([]),
          }),
      },
    }
    const snapshot = await Effect.runPromise(
      confirmExecutionBrokerState(cachedBrokerStateFixture(account(), [position()]), intent(), cached),
    )
    expect(outerAssetCalls).toBe(0)
    expect(freshPurposes).toEqual([AssetReadPurpose.ExecutionAuthorization])
    expect(snapshot.asset.tradable).toBe(false)
  })

  test('denies submission when its observation projection is absent', async () => {
    const raw = submissionProjectionFixture({} as BrokerReadShape).projection!.fresh
    const failure = await Effect.runPromise(
      confirmExecutionBrokerState(cachedBrokerStateFixture(account()), intent(), raw).pipe(Effect.flip),
    )
    expect(failure.denialReason).toBe(SubmissionDenialReason.ProjectionRequired)
  })

  test.each([BrokerEnvironment.Sandbox, BrokerEnvironment.Live])(
    'revalidates the same persisted grant contract for %s submission',
    async (environment) => {
      const observed = await runLiveSubmit({ environment })

      expect(observed.exit._tag).toBe('Success')
      expect(observed.grantReads).toBe(1)
      expect(observed.submits).toBe(1)
    },
  )

  test('overlaps the three broker confirmations instead of adding their network delays', async () => {
    const starts: number[] = []
    const delayedRead = <A>(value: A) =>
      Effect.gen(function* () {
        starts.push(yield* Clock.currentTimeMillis)
        yield* Effect.sleep('100 millis')
        return readResult(value)
      })
    const unused = Effect.die('unrelated read during confirmation')
    const read: BrokerReadShape = {
      account: delayedRead(account()),
      positions: delayedRead([]),
      orders: () => delayedRead([]),
      accountConfiguration: unused,
      assetBySymbol: (symbol) => Effect.succeed(readResult(brokerAssetFixture(symbol, activeAt))),
      orderById: () => unused,
      orderByClientId: () => unused,
      feeActivities: () => unused,
      fillActivities: () => unused,
      marketCalendar: () => unused,
    }
    const elapsed = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(activeAt))
        const operation = yield* confirmExecutionBrokerState(
          cachedBrokerStateFixture(account()),
          intent(),
          submissionProjectionFixture(read),
        ).pipe(Effect.andThen(Clock.currentTimeMillis), Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust('100 millis')
        return (yield* Fiber.join(operation)) - Date.parse(activeAt)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(elapsed).toBe(100)
    expect(starts).toEqual([Date.parse(activeAt), Date.parse(activeAt), Date.parse(activeAt)])
  })

  test('overlaps submissionSnapshot with fresh assetBySymbol and short account/configuration in one RTT', async () => {
    const starts: { readonly op: string; readonly at: number }[] = []
    const delayed = <A>(op: string, value: A) =>
      Effect.gen(function* () {
        starts.push({ op, at: yield* Clock.currentTimeMillis })
        yield* Effect.sleep('100 millis')
        return value
      })
    const unused = Effect.die('unrelated read during short submit confirmation')
    const shortConfig = {
      schemaVersion: accountConfigurationObservationSchemaVersion,
      source: accountConfigurationObservationSource,
      requestHash: 'b'.repeat(64),
      fractionalTrading: true,
      noShorting: false,
      observedAt: activeAt,
      normalizedResponseHash: 'c'.repeat(64),
    } satisfies AccountConfigurationObservation
    const fresh: BrokerReadShape = {
      account: delayed('fresh.account', readResult(account())),
      accountConfiguration: delayed('fresh.accountConfiguration', readResult(shortConfig)),
      assetBySymbol: (symbol, purpose) => {
        expect(purpose).toBe(AssetReadPurpose.ExecutionAuthorization)
        return delayed('fresh.assetBySymbol', readResult(brokerAssetFixture(symbol, activeAt)))
      },
      positions: unused,
      orders: () => unused,
      orderById: () => unused,
      orderByClientId: () => unused,
      feeActivities: () => unused,
      fillActivities: () => unused,
      marketCalendar: () => unused,
    }
    const projected: BrokerReadShape = {
      ...fresh,
      projection: {
        fresh,
        reconciliationSnapshot: unused,
        invalidate: Effect.void,
        withMutation: (effect) => effect,
        submissionSnapshot: () =>
          delayed('projection.submissionSnapshot', {
            account: readResult(account()),
            positions: readResult([]),
            openOrders: readResult([]),
          }),
      },
    }
    const shortIntent = intent({
      side: OrderSide.Sell,
      protection: {
        _tag: 'EquityShortBracket',
        stopPriceMicros: '102000000',
        stopLimitPriceMicros: '103000000',
        profitLimitPriceMicros: '97000000',
      },
    })
    const { elapsed, snapshot } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(activeAt))
        const fiber = yield* confirmExecutionBrokerState(
          cachedBrokerStateFixture(account()),
          shortIntent,
          projected,
        ).pipe(
          Effect.flatMap((snapshot) =>
            Clock.currentTimeMillis.pipe(Effect.map((now) => ({ elapsed: now - Date.parse(activeAt), snapshot }))),
          ),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust('100 millis')
        return yield* Fiber.join(fiber)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(elapsed).toBe(100)
    expect(starts.map((entry) => entry.op).sort()).toEqual([
      'fresh.account',
      'fresh.accountConfiguration',
      'fresh.assetBySymbol',
      'projection.submissionSnapshot',
    ])
    expect(starts.every((entry) => entry.at === Date.parse(activeAt))).toBe(true)
    expect(snapshot.asset.symbol).toBe(shortIntent.symbol)
    expect(snapshot.shortConfiguration?.noShorting).toBe(false)
  })

  test('confirms the reconciled exposure once and revalidates the immutable grant before submit', async () => {
    const observed = await runLiveSubmit()

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
    expect(observed.grantReads).toBe(1)
    expect(observed.positionReads).toBe(1)
    expect(observed.orderReads).toBe(1)
    expect(observed.orderLimit).toBe(1)
    expect(observed.trace.indexOf('grant')).toBeGreaterThan(observed.trace.lastIndexOf('positions'))
    expect(observed.trace.indexOf('clock')).toBeGreaterThan(observed.trace.indexOf('grant'))
    expect(observed.trace.indexOf('authorize')).toBeGreaterThan(observed.trace.indexOf('clock'))
    expect(observed.trace.at(-1)).toBe('submit')
  })

  test('rejects a fill that changes positions after the cached reconciliation', async () => {
    const filledPosition = position()
    const observed = await runLiveSubmit({
      positionSnapshots: [[], [filledPosition]],
      openOrders: [],
    })

    expect(failureTag(observed.exit)).toBe('BrokerPositionSnapshotChanged')
    expect(observed.positionReads).toBe(2)
    expect(observed.grantReads).toBe(0)
    expect(observed.submits).toBe(0)
    expect(observed.trace).toEqual(['positions', 'orders', 'account'])
  })

  test('rejects an open order that appears while the final broker snapshot is collected', async () => {
    const competingOrder = order({
      brokerOrderId: '1d2811f4-f118-40a6-871f-7f1f0ac1fa1f',
      clientOrderId: 'external-order',
    })
    const observed = await runLiveSubmit({ orderSnapshots: [[], [competingOrder]] })

    expect(failureTag(observed.exit)).toBe('BrokerOpenOrderSnapshotChanged')
    expect(observed.orderReads).toBe(2)
    expect(observed.grantReads).toBe(0)
    expect(observed.submits).toBe(0)
  })

  test.each(['tradingBlocked', 'accountBlocked', 'tradeSuspendedByUser'] as const)(
    'rejects a live submit when final confirmation reports %s',
    async (restriction) => {
      const observed = await runLiveSubmit({
        brokerAccountAtRead: (orderReads) => (orderReads >= 1 ? account({ [restriction]: true }) : account()),
      })

      expect(failureTag(observed.exit)).toBe('BrokerAccountUnavailable')
      expect(observed.orderReads).toBe(1)
      expect(observed.grantReads).toBe(1)
      expect(observed.submits).toBe(0)
    },
  )

  test('rejects a buy when refreshed broker buying power falls below the durable order cap', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ buyingPowerMicros: '99999999' }),
    })

    expect(failureTag(observed.exit)).toBe('BuyingPowerExceeded')
    expect(observed.grantReads).toBe(1)
    expect(observed.submits).toBe(0)
  })

  test('rejects a buy when refreshed broker positions exceed the policy net-exposure cap', async () => {
    const observed = await runLiveSubmit({
      positions: [position()],
      maxNetExposureMicros: '199999999',
    })

    expect(failureTag(observed.exit)).toBe('NetExposureLimitExceeded')
    expect(observed.grantReads).toBe(1)
    expect(observed.submits).toBe(0)
  })

  test('rejects a buy when durable daily turnover plus the candidate exceeds the policy cap', async () => {
    const observed = await runLiveSubmit({
      currentDailyTradedNotionalMicros: '150000000',
      maxDailyTradedNotionalMicros: '249999999',
    })

    expect(failureTag(observed.exit)).toBe('DailyTradedNotionalLimitExceeded')
    expect(observed.submits).toBe(0)
  })

  test('an explicitly uncapped turnover policy does not reject final submission above the former paper cap', async () => {
    const observed = await runLiveSubmit({
      currentDailyTradedNotionalMicros: '1018000000000',
      maxDailyTradedNotionalMicros: null,
    })
    expect(Exit.isSuccess(observed.exit)).toBe(true)
    expect(observed.submits).toBe(1)
    const blocked = await runLiveSubmit({
      currentDailyTradedNotionalMicros: '1018000000000',
      maxDailyTradedNotionalMicros: null,
      brokerAccount: account({ buyingPowerMicros: '99999999' }),
    })
    expect(failureTag(blocked.exit)).toBe('BuyingPowerExceeded')
    expect(blocked.submits).toBe(0)
  })

  test('rejects a buy when refreshed broker equity exceeds the durable drawdown limit', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ equityMicros: '899999999', lastEquityMicros: '899999999' }),
      peakEquityMicros: '1000000000',
      maxDrawdownMicros: '100000000',
    })

    expect(failureTag(observed.exit)).toBe('DrawdownLimitExceeded')
    expect(observed.submits).toBe(0)
  })

  test('keeps a strictly exposure-reducing close eligible above the drawdown policy cap', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ equityMicros: '899999999', lastEquityMicros: '899999999' }),
      positions: [position()],
      proposedIntent: intent({ side: OrderSide.Sell }),
      peakEquityMicros: '1000000000',
      maxDrawdownMicros: '100000000',
      closeOnly: true,
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('keeps a strictly exposure-reducing close eligible above the daily turnover policy cap', async () => {
    const observed = await runLiveSubmit({
      positions: [position()],
      proposedIntent: intent({ side: OrderSide.Sell }),
      currentDailyTradedNotionalMicros: '250000000',
      maxDailyTradedNotionalMicros: '249999999',
      closeOnly: true,
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('keeps a net-exposure-reducing sell eligible while the account remains above the policy cap', async () => {
    const observed = await runLiveSubmit({
      positions: [position({ quantityAtoms: '3000000000', marketValueMicros: '300000000' })],
      maxNetExposureMicros: '150000000',
      proposedIntent: intent({ side: OrderSide.Sell }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('includes stable pending buys in the final policy net-exposure bound', async () => {
    const observed = await runLiveSubmit({
      openOrders: [order()],
      maxNetExposureMicros: '199999999',
    })

    expect(failureTag(observed.exit)).toBe('NetExposureLimitExceeded')
    expect(observed.submits).toBe(0)
  })

  test.each([false, true])(
    'a covered short closes to flat at any exit price without consuming extra buying power (OCO=%s)',
    async (oco) => {
      const held = position({
        symbol: 'NVDA',
        side: PositionSide.Short,
        quantityAtoms: '-1000000000',
        marketValueMicros: '-100000000',
        costBasisMicros: '-100000000',
      })
      const profit = order(
        {
          symbol: held.symbol,
          brokerOrderId: 'tp',
          orderType: BrokerOrderType.Limit,
          ...(oco ? { orderClass: OrderClass.OneCancelsOther } : { parentBrokerOrderId: 'parent' }),
          limitPriceMicros: '85000000',
        },
        ['notionalMicros'],
      )
      const stop = order(
        {
          symbol: held.symbol,
          brokerOrderId: 'sl',
          clientOrderId: 'stop',
          orderType: BrokerOrderType.StopLimit,
          parentBrokerOrderId: oco ? 'tp' : 'parent',
          status: OrderStatus.Held,
          limitPriceMicros: '103000000',
          stopPriceMicros: '102000000',
        },
        ['notionalMicros'],
      )
      const input = {
        environment: BrokerEnvironment.Sandbox,
        brokerAccount: account({ buyingPowerMicros: '100000000', shortingEnabled: true }),
        assetOverrides: { equityShort: { marginable: true, shortable: true, easyToBorrow: true } },
        positions: [held],
        openOrders: [profit, stop],
        maxNetExposureMicros: '100000000',
      }
      expect((await runLiveSubmit(input)).submits).toBe(1)
      const aboveCap = await runLiveSubmit({ ...input, maxNetExposureMicros: '99999999' })
      expect(failureTag(aboveCap.exit)).toBe('NetExposureLimitExceeded')
      expect(aboveCap.submits).toBe(0)
      const noFunding = await runLiveSubmit({ ...input, brokerAccount: account({ buyingPowerMicros: '99999999' }) })
      expect(failureTag(noFunding.exit)).toBe('BuyingPowerExceeded')
    },
  )

  test('keeps a reducing sell eligible when refreshed broker buying power is exhausted', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ buyingPowerMicros: '0' }),
      positions: [position()],
      proposedIntent: intent({ side: OrderSide.Sell }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('keeps an exact short cover eligible with exhausted buying power in close-only mode', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ buyingPowerMicros: '0' }),
      positions: [
        position({
          side: PositionSide.Short,
          quantityAtoms: '-1000000000',
          marketValueMicros: '-100000000',
        }),
      ],
      proposedIntent: intent({ side: OrderSide.Buy }),
      closeOnly: true,
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('does not charge buying power to a strict short cover in a mixed portfolio', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ buyingPowerMicros: '0' }),
      positions: [
        position({
          side: PositionSide.Short,
          quantityAtoms: '-1000000000',
          marketValueMicros: '-100000000',
        }),
        position({
          assetId: '7781125b-04ba-4fcb-903f-ad4c34eb6832',
          symbol: 'NVDA',
          quantityAtoms: '1000000000',
          marketValueMicros: '100000000',
        }),
      ],
      proposedIntent: intent({ side: OrderSide.Buy }),
      closeOnly: true,
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('keeps a gross-reducing hard close eligible for a mixed-sign account above ordinary caps', async () => {
    const close: ScenarioInput = {
      brokerAccount: account({
        buyingPowerMicros: '0',
        equityMicros: '899999999',
        lastEquityMicros: '1000000000',
      }),
      positions: [
        position({
          side: PositionSide.Short,
          quantityAtoms: '-1000000000',
          marketValueMicros: '-100000000',
        }),
        position({
          assetId: '7781125b-04ba-4fcb-903f-ad4c34eb6832',
          symbol: 'NVDA',
          quantityAtoms: '1000000000',
          marketValueMicros: '100000000',
        }),
      ],
      proposedIntent: intent({ side: OrderSide.Buy }),
      currentDailyTradedNotionalMicros: '250000000',
      maxDailyTradedNotionalMicros: '249999999',
      peakEquityMicros: '1000000000',
      maxDrawdownMicros: '100000000',
      closeOnly: true,
    }
    const submit = (maxOrderNotionalMicros: string, maxDailyLossMicros: string) =>
      runLiveSubmit({
        ...close,
        grant: persistedGrantRecord({ ...defaultLimits, maxOrderNotionalMicros, maxDailyLossMicros }),
      })
    const overOrder = await submit('99999999', '100000000')
    expect(failureTag(overOrder.exit)).toBe('OrderNotionalLimitExceeded')
    expect(overOrder.submits).toBe(0)
    const overLoss = await submit('100000000', '100000000')
    expect(failureTag(overLoss.exit)).toBe('DailyLossLimitExceeded')
    expect(overLoss.submits).toBe(0)
    const atGrant = await submit('100000000', '100000001')
    expect(atGrant.exit._tag).toBe('Success')
    expect(atGrant.submits).toBe(1)
  })

  test('keeps a gross-reducing hedge close eligible when temporary net exposure exceeds the cap', async () => {
    const observed = await runLiveSubmit({
      brokerAccount: account({ buyingPowerMicros: '0' }),
      positions: [
        position({
          side: PositionSide.Short,
          quantityAtoms: '-1500000000',
          marketValueMicros: '-150000000',
        }),
        position({
          assetId: '7781125b-04ba-4fcb-903f-ad4c34eb6832',
          symbol: 'NVDA',
          quantityAtoms: '1500000000',
          marketValueMicros: '150000000',
        }),
      ],
      proposedIntent: intent({
        side: OrderSide.Buy,
        quantityAtoms: '1500000000',
        notionalLimitMicros: '150000000',
      }),
      maxNetExposureMicros: '100000000',
      closeOnly: true,
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test.each([OrderSide.Sell, OrderSide.Buy])(
    'a %s close preserves every possible fill of a pending partial exit',
    async (side) => {
      const covering = side === OrderSide.Buy
      const pending = order(
        {
          side: covering ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
          orderType: BrokerOrderType.Limit,
          quantityAtoms: '2000000000',
          filledQuantityAtoms: '1000000000',
          status: OrderStatus.PartiallyFilled,
          limitPriceMicros: '110000000',
        },
        ['notionalMicros'],
      )
      const submit = (shares: bigint) =>
        runLiveSubmit({
          closeOnly: true,
          positions: [
            position({
              side: covering ? PositionSide.Short : PositionSide.Long,
              quantityAtoms: covering ? '-2000000000' : '2000000000',
              marketPriceMicros: '40000000',
              marketValueMicros: covering ? '-80000000' : '80000000',
            }),
          ],
          openOrders: [pending],
          proposedIntent: intent({
            side,
            quantityAtoms: (shares * 1_000_000_000n).toString(),
            notionalLimitMicros: (shares * 100_000_000n).toString(),
          }),
        })
      expect((await submit(1n)).submits).toBe(1)
      const overshoot = await submit(2n)
      expect(failureTag(overshoot.exit)).toBe('CloseOnlyOrderNotReducing')
      expect(overshoot.submits).toBe(0)
    },
  )

  test('rejects a close-only buy that is not a strictly reducing short cover', async () => {
    const observed = await runLiveSubmit({
      positions: [],
      proposedIntent: intent({ side: OrderSide.Buy }),
      closeOnly: true,
    })

    expect(failureTag(observed.exit)).toBe('CloseOnlyOrderNotReducing')
    expect(observed.submits).toBe(0)
  })

  test('rejects exposure drift from the cached reconciliation', async () => {
    const observed = await runLiveSubmit({
      positionSnapshots: [[], [position()]],
    })

    expect(failureTag(observed.exit)).toBe('BrokerPositionSnapshotChanged')
    expect(observed.positionReads).toBe(2)
    expect(observed.grantReads).toBe(0)
    expect(observed.submits).toBe(0)
  })

  test('rejects open-order drift from the cached reconciliation', async () => {
    const competingOrder = order({
      brokerOrderId: 'fd3123e2-97bd-4cb8-821b-934ecad616ba',
      clientOrderId: 'post-account-external-order',
    })
    const observed = await runLiveSubmit({
      orderSnapshots: [[], [competingOrder]],
    })

    expect(failureTag(observed.exit)).toBe('BrokerOpenOrderSnapshotChanged')
    expect(observed.orderReads).toBe(2)
    expect(observed.grantReads).toBe(0)
    expect(observed.submits).toBe(0)
  })

  test('accepts a stable open-order set when the broker changes response ordering', async () => {
    const first = order({ brokerOrderId: '1d2811f4-f118-40a6-871f-7f1f0ac1fa1f', clientOrderId: 'external-a' })
    const second = order({ brokerOrderId: '7df7fb90-5d60-472e-9c67-a6a1664d7b44', clientOrderId: 'external-b' })
    const observed = await runLiveSubmit({
      orderSnapshots: [
        [first, second],
        [second, first],
      ],
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.orderReads).toBe(2)
    expect(observed.submits).toBe(1)
  })

  test.each([
    ['parent identity', { parentBrokerOrderId: 'another-parent' }],
    ['group class', { orderClass: OrderClass.OneCancelsOther }],
    ['client identity', { clientOrderId: 'another-client' }],
    ['duration', { timeInForce: BrokerTimeInForce.GoodUntilCanceled }],
    ['extended hours', { extendedHours: true }],
  ] as const)('rejects a reshaped open-order %s before risk grouping or transmission', async (_name, change) => {
    const before = order({ parentBrokerOrderId: 'verified-parent' })
    const observed = await runLiveSubmit({ orderSnapshots: [[before], [{ ...before, ...change }]] })
    expect(failureTag(observed.exit)).toBe('BrokerOpenOrderSnapshotChanged')
    expect(observed.grantReads).toBe(0)
    expect(observed.submits).toBe(0)
  })

  test.each([
    ['account', { brokerAccount: account({ observedAt: '2026-07-28T07:54:59.999Z' }) }],
    ['position', { positions: [position({ observedAt: '2026-07-28T07:54:59.999Z' })] }],
    ['open order', { openOrders: [order({ observedAt: '2026-07-28T07:54:59.999Z' })] }],
    ['empty positions collection', { positionsObservedAt: '2026-07-28T07:54:59.999Z' }],
    ['empty orders collection', { ordersObservedAt: '2026-07-28T07:54:59.999Z' }],
  ] as const)('rejects stale final %s state before broker transmission', async (_name, snapshot) => {
    const observed = await runLiveSubmit(snapshot)

    expect(failureTag(observed.exit)).toBe('BrokerStateStale')
    expect(observed.submits).toBe(0)
  })

  test('rejects final broker observations from the future', async () => {
    const observed = await runLiveSubmit({ brokerAccount: account({ observedAt: '2026-07-28T08:00:00.001Z' }) })

    expect(failureTag(observed.exit)).toBe('BrokerStateObservationInFuture')
    expect(observed.submits).toBe(0)
  })

  test.each([
    ['positions', { positionsConfirmedAt: '2026-07-28T08:00:00.001Z' }, 'BrokerStateObservationInFuture'],
    ['orders', { ordersConfirmedAt: '2026-07-28T08:00:00.001Z' }, 'BrokerStateObservationInFuture'],
    ['positions', { positionsConfirmedAt: 'invalid' }, 'BrokerStateObservationInvalid'],
    ['orders', { ordersConfirmedAt: 'invalid' }, 'BrokerStateObservationInvalid'],
    ['positions', { positionsConfirmedAt: '2026-07-28T07:54:59.999Z' }, 'BrokerStateStale'],
    ['orders', { ordersConfirmedAt: '2026-07-28T07:54:59.999Z' }, 'BrokerStateStale'],
  ] as const)('rejects empty %s confirmations with invalid clocks (%s)', async (_name, snapshot, tag) => {
    const observed = await runLiveSubmit(snapshot)

    expect(failureTag(observed.exit)).toBe(tag)
    expect(observed.submits).toBe(0)
  })

  test.each([
    ['expired', { observedAt: '2026-07-28T09:00:00.000Z' }, 'PersistedGrantExpired'],
    [
      'missing',
      {
        persisted: undefined,
      },
      'PersistedCapitalGrantMissing',
    ],
  ] as const)('blocks a %s grant after startup with no broker submit', async (_name, overrides, tag) => {
    const observed = await runLiveSubmit(overrides)

    expect(observed.exit._tag).toBe('Failure')
    expect(failureTag(observed.exit)).toBe(tag)
    expect(observed.submits).toBe(0)
  })

  test('blocks an immutable revocation reread after startup with no broker submit', async () => {
    const grant = persistedGrantRecord()
    const observed = await runLiveSubmit({
      grant,
      persisted: grantedCapitalAuthority(grant, {
        schemaVersion: 'bayn.capital-grant-revocation.v2',
        revokedAt: '2026-07-28T08:00:00.000Z',
        revokedBy: 'operator:test',
        reason: 'containment',
      }),
    })

    expect(failureTag(observed.exit)).toBe('PersistedGrantRevoked')
    expect(observed.submits).toBe(0)
  })

  test('observes a revocation that lands while broker state is collected', async () => {
    const grant = persistedGrantRecord()
    const active = grantedCapitalAuthority(grant)
    const revoked = grantedCapitalAuthority(grant, {
      schemaVersion: 'bayn.capital-grant-revocation.v2',
      revokedAt: activeAt,
      revokedBy: 'operator:test',
      reason: 'containment',
    })
    const observed = await runLiveSubmit({
      grant,
      persistedAtRead: (positionReads) => (positionReads < 1 ? active : revoked),
    })

    expect(observed.trace.indexOf('grant')).toBeGreaterThan(observed.trace.lastIndexOf('positions'))
    expect(failureTag(observed.exit)).toBe('PersistedGrantRevoked')
    expect(observed.submits).toBe(0)
  })

  test('delegates final-submit rejection before any broker preflight', async () => {
    const observed = await runLiveSubmit({
      finalSubmitAuthorization: () => Effect.fail({ _tag: 'ExpiredRiskDecision' as const }),
    })

    expect(failureTag(observed.exit)).toBe('ExpiredRiskDecision')
    expect(observed.grantReads).toBe(0)
    expect(observed.positionReads).toBe(0)
    expect(observed.submits).toBe(0)
  })

  test.each([
    ['order notional', { maxOrderNotionalMicros: '99999999' }, {}, 'OrderNotionalLimitExceeded'],
    [
      'position notional',
      { maxPositionNotionalMicros: '150000000' },
      { positions: [position()] },
      'PositionNotionalLimitExceeded',
    ],
    [
      'gross notional',
      { maxGrossNotionalMicros: '150000000' },
      { positions: [position()] },
      'GrossNotionalLimitExceeded',
    ],
    [
      'daily loss',
      { maxDailyLossMicros: '99999999' },
      { brokerAccount: account({ lastEquityMicros: '1100000000', equityMicros: '1000000000' }) },
      'DailyLossLimitExceeded',
    ],
    ['open orders', { maxOpenOrders: 1 }, { openOrders: [order()] }, 'OpenOrderLimitExceeded'],
  ] as const)(
    'enforces the live %s limit at the final boundary',
    async (_name, limitOverride, snapshotOverride, tag) => {
      const grant = persistedGrantRecord({ ...defaultLimits, ...limitOverride })
      const observed = await runLiveSubmit({ grant, ...snapshotOverride })

      expect(failureTag(observed.exit)).toBe(tag)
      expect(observed.submits).toBe(0)
    },
  )

  test('fails closed when an open order has no defensible notional', async () => {
    const observed = await runLiveSubmit({
      openOrders: [order({}, ['notionalMicros', 'quantityAtoms'])],
    })

    expect(failureTag(observed.exit)).toBe('OpenOrderNotionalUnavailable')
    expect(observed.submits).toBe(0)
  })

  test('rejects a queued stop order whose triggered market fill has no enforceable price bound', async () => {
    const observed = await runLiveSubmit({
      openOrders: [
        order(
          {
            orderType: BrokerOrderType.Stop,
            quantityAtoms: '1000000000',
            stopPriceMicros: '100000000',
          },
          ['notionalMicros', 'limitPriceMicros', 'filledAveragePriceMicros'],
        ),
      ],
    })

    expect(failureTag(observed.exit)).toBe('OpenOrderNotionalUnavailable')
    expect(observed.submits).toBe(0)
  })

  test('rejects a queued quantity market order whose future fill has no enforceable ceiling', async () => {
    const queued = order(
      {
        brokerOrderId: 'c14cb7fb-0890-47dd-bbca-7778cfc61ec6',
        symbol: 'NVDA',
        quantityAtoms: '1000000000',
      },
      ['notionalMicros', 'limitPriceMicros', 'stopPriceMicros', 'filledAveragePriceMicros'],
    )
    const observed = await runLiveSubmit({ openOrders: [queued] })

    expect(failureTag(observed.exit)).toBe('OpenOrderMarketPriceUnbounded')
    expect(observed.submits).toBe(0)
  })

  test('admits an ordinary sell exit using its durable notional cap', async () => {
    const observed = await runLiveSubmit({
      positions: [position()],
      proposedIntent: intent({ side: OrderSide.Sell, limitPriceMicros: '99000000', notionalLimitMicros: '99000000' }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('nets a reducing sell by symbol before applying the gross-exposure ceiling', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxGrossNotionalMicros: '100000000' })
    const observed = await runLiveSubmit({
      grant,
      positions: [position({ quantityAtoms: '900000000', marketValueMicros: '90000000' })],
      proposedIntent: intent({
        side: OrderSide.Sell,
        quantityAtoms: '200000000',
        notionalLimitMicros: '20000000',
      }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('rejects a sell that would increase exposure through a short position', async () => {
    const observed = await runLiveSubmit({
      positions: [position({ quantityAtoms: '100000000', marketValueMicros: '10000000' })],
      proposedIntent: intent({
        side: OrderSide.Sell,
        quantityAtoms: '200000000',
        notionalLimitMicros: '20000000',
      }),
    })

    expect(failureTag(observed.exit)).toBe('IncreasingSellUnsupported')
    expect(observed.submits).toBe(0)
  })

  test('does not let a queued buy hide an overshort that can fill first', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxOrderNotionalMicros: '200000000' })
    const queuedBuy = order({
      brokerOrderId: '5ea242d9-9fa2-423b-908d-d2cccfcd5a5c',
      side: BrokerOrderSide.Buy,
      quantityAtoms: '1000000000',
      notionalMicros: '100000000',
    })
    const observed = await runLiveSubmit({
      grant,
      positions: [position()],
      openOrders: [queuedBuy],
      proposedIntent: intent({
        side: OrderSide.Sell,
        quantityAtoms: '1500000000',
        notionalLimitMicros: '150000000',
      }),
    })

    expect(failureTag(observed.exit)).toBe('IncreasingSellUnsupported')
    expect(observed.submits).toBe(0)
  })

  test('does not let a queued reducing sell subsidize a new symbol gross exposure', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxGrossNotionalMicros: '150000000' })
    const queuedSell = order({
      brokerOrderId: 'ee49ed03-d957-45f7-b725-a32d9c215cd5',
      symbol: 'NVDA',
      side: BrokerOrderSide.Sell,
      quantityAtoms: '1000000000',
      notionalMicros: '100000000',
    })
    const observed = await runLiveSubmit({
      grant,
      positions: [position({ symbol: 'NVDA' })],
      openOrders: [queuedSell],
    })

    expect(failureTag(observed.exit)).toBe('GrossNotionalLimitExceeded')
    expect(observed.submits).toBe(0)
  })

  test('rejects an uncovered pending sell on another symbol before authorizing a candidate buy', async () => {
    const uncoveredSell = order(
      {
        brokerOrderId: 'c87ed037-a814-4e28-aef4-57f23831a54b',
        symbol: 'NVDA',
        side: BrokerOrderSide.Sell,
        quantityAtoms: '1000000000',
        limitPriceMicros: '1000000',
      },
      ['notionalMicros'],
    )
    const observed = await runLiveSubmit({ openOrders: [uncoveredSell] })

    expect(failureTag(observed.exit)).toBe('PendingSellUncovered')
    expect(observed.submits).toBe(0)
  })

  test('prices only the unfilled remainder of a partially filled queued buy', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxPositionNotionalMicros: '120000000' })
    const partialBuy = order(
      {
        brokerOrderId: '2a9722db-503f-47ad-82ef-6ba5a444be52',
        side: BrokerOrderSide.Buy,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '500000000',
        limitPriceMicros: '100000000',
        status: OrderStatus.PartiallyFilled,
      },
      ['notionalMicros'],
    )
    const observed = await runLiveSubmit({
      grant,
      positions: [position({ quantityAtoms: '500000000', marketValueMicros: '50000000' })],
      openOrders: [partialBuy],
      proposedIntent: intent({ quantityAtoms: '100000000', notionalLimitMicros: '10000000' }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('rejects a partially filled market-order remainder whose future fill remains unbounded', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxPositionNotionalMicros: '150000000' })
    const partialMarketBuy = order(
      {
        brokerOrderId: 'baf250d8-f7ac-48e8-b54b-1ed2fc870bf0',
        side: BrokerOrderSide.Buy,
        orderType: BrokerOrderType.Market,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '500000000',
        filledAveragePriceMicros: '100000000',
        status: OrderStatus.PartiallyFilled,
      },
      ['notionalMicros', 'limitPriceMicros', 'stopPriceMicros'],
    )
    const observed = await runLiveSubmit({
      grant,
      positions: [position({ quantityAtoms: '500000000', marketValueMicros: '50000000' })],
      openOrders: [partialMarketBuy],
      proposedIntent: intent({
        quantityAtoms: '50000000',
        limitPriceMicros: '200000000',
        notionalLimitMicros: '10000000',
      }),
    })

    expect(failureTag(observed.exit)).toBe('OpenOrderMarketPriceUnbounded')
    expect(observed.submits).toBe(0)
  })

  test('uses only the unfilled remainder of a partially filled queued sell for overshort protection', async () => {
    const partialSell = order(
      {
        brokerOrderId: '318a5a2b-b976-4df3-9fbd-1030ab46e937',
        side: BrokerOrderSide.Sell,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '500000000',
        limitPriceMicros: '100000000',
        status: OrderStatus.PartiallyFilled,
      },
      ['notionalMicros'],
    )
    const observed = await runLiveSubmit({
      positions: [position()],
      openOrders: [partialSell],
      proposedIntent: intent({
        side: OrderSide.Sell,
        quantityAtoms: '400000000',
        notionalLimitMicros: '40000000',
      }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('applies the immutable order-notional ceiling to a reducing sell', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxOrderNotionalMicros: '98999999' })
    const observed = await runLiveSubmit({
      grant,
      positions: [position()],
      proposedIntent: intent({ side: OrderSide.Sell, limitPriceMicros: '99000000', notionalLimitMicros: '99000000' }),
    })

    expect(failureTag(observed.exit)).toBe('OrderNotionalLimitExceeded')
    expect(observed.submits).toBe(0)
  })

  test('uses the durable notional cap rather than an unavailable broker quote', async () => {
    const grant = persistedGrantRecord({ ...defaultLimits, maxOrderNotionalMicros: '100000000' })
    const observed = await runLiveSubmit({
      grant,
      positions: [position()],
      proposedIntent: intent({ side: OrderSide.Sell, limitPriceMicros: '90000000', notionalLimitMicros: '90000000' }),
    })

    expect(observed.exit._tag).toBe('Success')
    expect(observed.submits).toBe(1)
  })

  test('rounds a fractional sell outward at the immutable order ceiling', async () => {
    const observed = await runLiveSubmit({
      grant: persistedGrantRecord({ ...defaultLimits, maxOrderNotionalMicros: '100000000' }),
      positions: [position({ quantityAtoms: '1000000001', marketValueMicros: '100000001' })],
      proposedIntent: intent({ side: OrderSide.Sell, quantityAtoms: '1000000001', notionalLimitMicros: '100000000' }),
    })
    expect(observed.exit._tag).toBe('Failure')
    expect(failureTag(observed.exit)).toBe('OrderNotionalLimitExceeded')
    expect(observed.submits).toBe(0)
  })

  test.each([
    ['account', { accountId: 'other-account' }, 'IntentAccountMismatch'],
    ['strategy', { strategyName: 'other-strategy' }, 'IntentStrategyMismatch'],
    ['authority generation', { authorityGenerationHash: 'e'.repeat(64) }, 'IntentAuthorityGenerationMismatch'],
  ] as const)('rejects intent %s drift before any broker or grant I/O', async (_name, override, tag) => {
    const observed = await runLiveSubmit({ proposedIntent: intent(override) })

    expect(failureTag(observed.exit)).toBe(tag)
    expect(observed.trace).toEqual([])
    expect(observed.grantReads).toBe(0)
    expect(observed.submits).toBe(0)
  })

  test('sandbox uses the same guard without live reads and still binds the generation', async () => {
    let reads = 0
    let grantReads = 0
    let submits = 0
    const mutation: BrokerMutationShape = {
      submit: () =>
        Effect.sync(() => {
          submits += 1
          return submitReceipt
        }),
      cancel: () => Effect.succeed(cancelReceipt),
    }
    const guarded = makeAuthorityGuardedBrokerMutation(
      mutationAuthority(BrokerEnvironment.Sandbox, grantedCapitalAuthority(authorityGenerationHash)),
      {
        brokerMutation: mutation,
        finalSubmitAuthorization: (_intent, transmit) => transmit,
      },
    )

    await Effect.runPromise(guarded.submit(intent()))
    const mismatched = await Effect.runPromiseExit(guarded.submit(intent({ authorityGenerationHash: 'e'.repeat(64) })))

    expect(submits).toBe(1)
    expect(reads).toBe(0)
    expect(grantReads).toBe(0)
    expect(mismatched._tag).toBe('Failure')
  })

  test.each(['failure', 'defect', 'interruption'] as const)(
    'preserves compound authorization failure with %s',
    async (kind) => {
      const denied = invalidRequest({ operation: MutationOperation.Submit, message: 'injected denial' })
      const cleanup =
        kind === 'failure'
          ? Cause.fail({ _tag: 'WriterFenceError' })
          : kind === 'defect'
            ? Cause.die(new Error('injected cleanup defect'))
            : Cause.interrupt()
      const guarded = makeAuthorityGuardedBrokerMutation(
        mutationAuthority(BrokerEnvironment.Sandbox, grantedCapitalAuthority(authorityGenerationHash)),
        {
          brokerMutation: {
            submit: () => Effect.die('must not transmit'),
            cancel: () => Effect.succeed(cancelReceipt),
          },
          finalSubmitAuthorization: () => Effect.failCause(Cause.combine(Cause.fail(denied), cleanup)),
        },
      )
      const exit = await Effect.runPromiseExit(guarded.submit(intent()))
      if (Exit.isSuccess(exit)) throw new Error('compound authorization failure must propagate')
      expect(exit.cause.reasons).toHaveLength(2)
      expect(exit.cause.reasons[0]).toMatchObject({ _tag: 'Fail', error: denied })
      if (kind === 'failure') {
        expect(exit.cause.reasons[1]).toMatchObject({
          _tag: 'Fail',
          error: { denialReason: SubmissionDenialReason.WriterFenceError },
        })
      } else {
        const reason = cleanup.reasons[0]
        if (reason === undefined || Cause.isFailReason(reason))
          throw new Error('expected cleanup defect or interruption')
        expect(exit.cause.reasons[1]).toEqual(reason)
      }
    },
  )

  test('keeps cancellation available for containment after grant revocation', async () => {
    const grant = persistedGrantRecord()
    let cancels = 0
    let grantReads = 0
    const mutation: BrokerMutationShape = {
      submit: () => Effect.succeed(submitReceipt),
      cancel: () =>
        Effect.sync(() => {
          cancels += 1
          return cancelReceipt
        }),
    }
    const guarded = makeAuthorityGuardedBrokerMutation(
      mutationAuthority(BrokerEnvironment.Live, grantedCapitalAuthority(grant)),
      {
        brokerMutation: mutation,
        finalSubmitAuthorization: () => Effect.die(new Error('cancellation must not authorize submit')),
      },
    )

    await Effect.runPromise(guarded.cancel(order().brokerOrderId))

    expect(cancels).toBe(1)
    expect(grantReads).toBe(0)
  })
})

test.each(['Bracket', 'Oco'] as const)('final capital limits reserve every order in a native %s request', (kind) => {
  const authority = mutationAuthority(BrokerEnvironment.Live, grantedCapitalAuthority(persistedGrantRecord()))
  const existing = Array.from({ length: kind === 'Bracket' ? 3 : 4 }, (_, index) =>
    order({ brokerOrderId: `pending-${index}`, clientOrderId: `pending-client-${index}` }),
  )
  const levels = { stopPriceMicros: '99000000', stopLimitPriceMicros: '98900000', profitLimitPriceMicros: '102000000' }
  const protection =
    kind === 'Bracket'
      ? { _tag: 'Bracket' as const, ...levels }
      : { _tag: 'Oco' as const, ...levels, entryDecisionHash: 'a'.repeat(64) }
  const requested = intent({
    side: kind === 'Bracket' ? OrderSide.Buy : OrderSide.Sell,
    limitPriceMicros: kind === 'Bracket' ? '100000000' : '102000000',
    notionalLimitMicros: kind === 'Bracket' ? '100000000' : '102000000',
    protection,
  })
  const result = validateExecutionCapitalLimits(
    authority,
    defaultLimits,
    requested,
    { account: account(), positions: kind === 'Oco' ? [position()] : [], openOrders: existing },
    fixedCapitalPricing(BigInt(requested.notionalLimitMicros), BigInt(requested.notionalLimitMicros), new Map()),
    {
      closeOnly: kind === 'Oco',
      maxBrokerStateAgeMs: 300000,
      maxNetExposureMicros: '1000000000',
      currentDailyTradedNotionalMicros: '0',
      maxDailyTradedNotionalMicros: '1000000000',
      dayStartEquityMicros: '1000000000',
      peakEquityMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
    },
  )
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isSuccess(result)) throw new Error('Native group exceeded the order limit')
  expect(result.failure).toEqual({ _tag: 'OpenOrderLimitExceeded', limit: 5, observed: 6 })
})

test('multi-leg openingShort allows co-held positions on other symbols while still rejecting increasing an existing short', () => {
  const shortLimits: ExecutionCapitalLimits = {
    ...defaultLimits,
    maxGrossNotionalMicros: '1000000000',
    maxOpenOrders: 10,
  }
  const authority = mutationAuthority(
    BrokerEnvironment.Sandbox,
    grantedCapitalAuthority(persistedGrantRecord(shortLimits, BrokerEnvironment.Sandbox)),
  )
  const coHeldPosition = position({
    symbol: 'SMH',
    side: PositionSide.Long,
    quantityAtoms: '1000000000',
    marketValueMicros: '100000000',
  })
  const coHeldOrder = order({
    brokerOrderId: 'smh-prot',
    clientOrderId: 'smh-prot-c',
    symbol: 'SMH',
    side: BrokerOrderSide.Sell,
    orderType: BrokerOrderType.Limit,
    orderClass: OrderClass.OneCancelsOther,
    quantityAtoms: '1000000000',
    limitPriceMicros: '110000000',
  })
  const shortIntent = intent({
    symbol: 'MU',
    side: OrderSide.Sell,
    limitPriceMicros: '100000000',
    notionalLimitMicros: '100000000',
    protection: {
      _tag: 'EquityShortBracket',
      stopPriceMicros: '105000000',
      stopLimitPriceMicros: '105100000',
      profitLimitPriceMicros: '92000000',
    },
  })
  const marginAccount = account({ buyingPowerMicros: '4000000000' })
  const baseInput = {
    closeOnly: false,
    maxBrokerStateAgeMs: 300000,
    maxNetExposureMicros: '1000000000',
    currentDailyTradedNotionalMicros: '0',
    maxDailyTradedNotionalMicros: null,
    dayStartEquityMicros: '1000000000',
    peakEquityMicros: '1000000000',
    maxDrawdownMicros: '1000000000',
  } as const

  // Opening short on flat MU succeeds alongside co-held SMH position and open order!
  const allowed = validateExecutionCapitalLimits(
    authority,
    shortLimits,
    shortIntent,
    { account: marginAccount, positions: [coHeldPosition], openOrders: [coHeldOrder] },
    fixedCapitalPricing(100_000_000n, 100_000_000n, new Map([['smh-prot', -110_000_000n]])),
    baseInput,
  )
  expect(Result.isSuccess(allowed)).toBe(true)

  // Increasing an existing short on the same symbol MU is still rejected!
  const existingShortMu = position({
    symbol: 'MU',
    side: PositionSide.Short,
    quantityAtoms: '-1000000000',
    marketValueMicros: '-100000000',
  })
  const blocked = validateExecutionCapitalLimits(
    authority,
    shortLimits,
    shortIntent,
    { account: marginAccount, positions: [coHeldPosition, existingShortMu], openOrders: [] },
    fixedCapitalPricing(100_000_000n, 100_000_000n, new Map()),
    baseInput,
  )
  expect(Result.isFailure(blocked)).toBe(true)
  if (Result.isSuccess(blocked)) throw new Error('expected increasing short to fail')
  expect(blocked.failure._tag).toBe('IncreasingSellUnsupported')
})

test('OCO child legs sharing parentBrokerOrderId are grouped instead of double-counted in sell coverage and gross exposure', () => {
  const ocoLimits: ExecutionCapitalLimits = {
    ...defaultLimits,
    maxGrossNotionalMicros: '250000000',
    maxOpenOrders: 10,
  }
  const authority = mutationAuthority(
    BrokerEnvironment.Sandbox,
    grantedCapitalAuthority(persistedGrantRecord(ocoLimits, BrokerEnvironment.Sandbox)),
  )
  const heldLong = position({
    symbol: 'COHR',
    side: PositionSide.Long,
    quantityAtoms: '1000000000',
    marketValueMicros: '100000000',
  })
  const ocoTakeProfit = order({
    brokerOrderId: 'oco-tp',
    clientOrderId: 'oco-tp-c',
    parentBrokerOrderId: 'oco-parent',
    symbol: 'COHR',
    side: BrokerOrderSide.Sell,
    orderType: BrokerOrderType.Limit,
    orderClass: OrderClass.OneCancelsOther,
    quantityAtoms: '1000000000',
    limitPriceMicros: '108000000',
  })
  const ocoStopLoss = order({
    brokerOrderId: 'oco-sl',
    clientOrderId: 'oco-sl-c',
    parentBrokerOrderId: 'oco-parent',
    symbol: 'COHR',
    side: BrokerOrderSide.Sell,
    orderType: BrokerOrderType.StopLimit,
    orderClass: OrderClass.OneCancelsOther,
    quantityAtoms: '1000000000',
    stopPriceMicros: '95000000',
    limitPriceMicros: '94900000',
  })
  const newBuy = intent({
    symbol: 'LITE',
    side: OrderSide.Buy,
    limitPriceMicros: '100000000',
    notionalLimitMicros: '100000000',
  })
  const result = validateExecutionCapitalLimits(
    authority,
    { ...defaultLimits, maxGrossNotionalMicros: '250000000', maxOpenOrders: 10 },
    newBuy,
    {
      account: account({ buyingPowerMicros: '4000000000' }),
      positions: [heldLong],
      openOrders: [ocoTakeProfit, ocoStopLoss],
    },
    fixedCapitalPricing(
      100_000_000n,
      100_000_000n,
      new Map([
        ['oco-tp', -108_000_000n],
        ['oco-sl', -94_900_000n],
      ]),
    ),
    {
      closeOnly: false,
      maxBrokerStateAgeMs: 300000,
      maxNetExposureMicros: '1000000000',
      currentDailyTradedNotionalMicros: '0',
      maxDailyTradedNotionalMicros: null,
      dayStartEquityMicros: '1000000000',
      peakEquityMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
    },
  )
  // Without OCO grouping, 2x 1 share sells would fail PendingSellUncovered against 1 share long!
  expect(Result.isSuccess(result)).toBe(true)
})

test('marginable equities use margin buyingPowerMicros when cash is deployed, while non-marginable assets remain cash-capped', async () => {
  const lowCashMarginAccount = account({
    cashMicros: '50000000', // $50 cash left
    buyingPowerMicros: '300000000', // $300 margin BP available
    nonMarginableBuyingPowerMicros: '50000000',
    shortingEnabled: true,
  })
  const marginableOk = await runLiveSubmit({
    environment: BrokerEnvironment.Sandbox,
    brokerAccount: lowCashMarginAccount,
    assetOverrides: { equityShort: { marginable: true, shortable: true, easyToBorrow: true } },
  })
  expect(Exit.isSuccess(marginableOk.exit)).toBe(true)
  expect(marginableOk.submits).toBe(1)

  const nonMarginableBlocked = await runLiveSubmit({
    environment: BrokerEnvironment.Sandbox,
    brokerAccount: lowCashMarginAccount,
    assetOverrides: { equityShort: { marginable: false, shortable: false, easyToBorrow: false } },
  })
  expect(failureTag(nonMarginableBlocked.exit)).toBe('BuyingPowerExceeded')
  expect(nonMarginableBlocked.submits).toBe(0)
})

test('validateExecutionBrokerSubmitSnapshot rejects native equity protection after an early regular close while allowing close-only flatten', () => {
  const earlyCloseAt = '2026-12-24T18:00:00.000Z'
  const afterEarlyClose = '2026-12-24T18:01:00.000Z'
  const auth = mutationAuthority(BrokerEnvironment.Sandbox, grantedCapitalAuthority(authorityGenerationHash))
  const baseAccount = account({
    observedAt: afterEarlyClose,
    buyingPowerMicros: '4000000000',
    cashMicros: '4000000000',
    equityMicros: '4000000000',
    lastEquityMicros: '4000000000',
  })
  const baseAsset = brokerAssetFixture('AAPL', afterEarlyClose)
  const commonContext = {
    maxBrokerStateAgeMs: 300_000,
    maxNetExposureMicros: '1000000000',
    currentDailyTradedNotionalMicros: '0',
    maxDailyTradedNotionalMicros: '1000000000',
    dayStartEquityMicros: '4000000000',
    peakEquityMicros: '4000000000',
    maxDrawdownMicros: '1000000000',
    maximumCryptoEntryTakerFeeBps: null,
    regularEquityCloseAt: earlyCloseAt,
  }
  const protectedEntry = intent({
    symbol: 'AAPL',
    side: OrderSide.Buy,
    quantityAtoms: '1000000000',
    limitPriceMicros: '100000000',
    notionalLimitMicros: '100000000',
    createdAt: afterEarlyClose,
    protection: {
      _tag: 'Bracket',
      stopPriceMicros: '98000000',
      stopLimitPriceMicros: '97900000',
      profitLimitPriceMicros: '104000000',
    },
  })
  const rejected = validateExecutionBrokerSubmitSnapshot(
    auth,
    defaultLimits,
    protectedEntry,
    {
      account: baseAccount,
      asset: baseAsset,
      positions: [],
      openOrders: [],
      accountObservedAt: afterEarlyClose,
      positionsObservedAt: afterEarlyClose,
      ordersObservedAt: afterEarlyClose,
      positionsConfirmedAt: afterEarlyClose,
      ordersConfirmedAt: afterEarlyClose,
    },
    afterEarlyClose,
    { ...commonContext, closeOnly: false },
  )
  expect(Result.isFailure(rejected)).toBe(true)
  if (Result.isFailure(rejected)) {
    expect('message' in rejected.failure ? rejected.failure.message : '').toContain('regular session')
  }
  const closeIntent = intent({
    symbol: 'AAPL',
    side: OrderSide.Sell,
    quantityAtoms: '1000000000',
    limitPriceMicros: '100000000',
    notionalLimitMicros: '100000000',
    createdAt: afterEarlyClose,
  })
  const allowedClose = validateExecutionBrokerSubmitSnapshot(
    auth,
    defaultLimits,
    closeIntent,
    {
      account: baseAccount,
      asset: baseAsset,
      positions: [
        position({
          symbol: 'AAPL',
          side: PositionSide.Long,
          quantityAtoms: '1000000000',
          marketValueMicros: '100000000',
          observedAt: afterEarlyClose,
        }),
      ],
      openOrders: [],
      accountObservedAt: afterEarlyClose,
      positionsObservedAt: afterEarlyClose,
      ordersObservedAt: afterEarlyClose,
      positionsConfirmedAt: afterEarlyClose,
      ordersConfirmedAt: afterEarlyClose,
    },
    afterEarlyClose,
    { ...commonContext, closeOnly: true },
  )
  expect(allowedClose).toMatchObject({ _tag: 'Success' })
})

describe('Jev concurrent entry loss budget at the broker fence', () => {
  const jev = { ...strategy, name: 'jev', parameterSchemaVersion: 'bayn.jev.protocol.v59' }
  const authority = mutationAuthority(
    BrokerEnvironment.Sandbox,
    grantedCapitalAuthority(persistedGrantRecord(defaultLimits, BrokerEnvironment.Sandbox, jev)),
    jev,
  )
  const bracket = intent({
    symbol: 'MU',
    strategyName: jev.name,
    protection: {
      _tag: 'Bracket',
      profitLimitPriceMicros: '115000000',
      stopPriceMicros: '99000000',
      stopLimitPriceMicros: '98000000',
    },
  })
  const stop = order(
    {
      brokerOrderId: 'protect',
      parentBrokerOrderId: 'entry',
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.StopLimit,
      side: BrokerOrderSide.Sell,
      status: OrderStatus.Held,
      stopPriceMicros: '96000000',
      limitPriceMicros: '95000000',
    },
    ['notionalMicros'],
  )
  const profit = order(
    {
      brokerOrderId: 'target',
      parentBrokerOrderId: 'entry',
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.Limit,
      side: BrokerOrderSide.Sell,
      limitPriceMicros: '140000000',
    },
    ['notionalMicros'],
  )
  const check = (
    held: Position[],
    orders: Order[],
    balances: Partial<Account> = {},
    peak = '1000000000',
    proposed = bracket,
    closeOnly = false,
    dayStartEquityMicros: string | null = '1000000000',
  ) =>
    validateExecutionCapitalLimits(
      authority,
      defaultLimits,
      proposed,
      { account: account(balances), positions: held, openOrders: orders },
      fixedCapitalPricing(
        BigInt(proposed.notionalLimitMicros),
        BigInt(proposed.notionalLimitMicros),
        new Map(
          orders.map((o) => [
            o.brokerOrderId,
            (o.side === BrokerOrderSide.Sell ? -1n : 1n) * BigInt(o.limitPriceMicros!),
          ]),
        ),
      ),
      {
        closeOnly,
        maxBrokerStateAgeMs: 300000,
        maxNetExposureMicros: '1000000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros,
        peakEquityMicros: peak,
        maxDrawdownMicros: '200000000',
      },
    )
  test('reserves the current mark through the stop limit, including unrealized gains, exactly once', () => {
    // $1,000 equity × 375 bp = $37.50. At a $130.50 mark the held leg risks $35.50 and MU risks $2.
    const held = (mark: string) =>
      position({
        marketPriceMicros: mark,
        marketValueMicros: mark,
        unrealizedPnlMicros: (BigInt(mark) - 100_000_000n).toString(),
      })
    expect(Result.isSuccess(check([held('130500000')], [profit, stop]))).toBe(true)
    expect(check([held('130500001')], [stop, profit])).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'open',
        remainingMicros: '37500000',
        projectedMicros: '37500001',
      },
    })
  })
  test('checks the tighter remaining daily loss and high-water drawdown without double charging unrealized losses', () => {
    const held = position({
      marketPriceMicros: '98000000',
      marketValueMicros: '98000000',
      unrealizedPnlMicros: '-2000000',
    })
    const orders = [profit, stop]
    expect(Result.isSuccess(check([held], orders, { lastEquityMicros: '1095000000' }, '1195000000'))).toBe(true)
    for (const [lastEquityMicros, peak, budget] of [
      ['1095000001', '1195000000', 'daily'],
      ['1095000000', '1195000001', 'drawdown'],
    ] as const)
      expect(check([held], orders, { lastEquityMicros }, peak)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'ProjectedEntryRiskExceeded', budget, remainingMicros: '4999999', projectedMicros: '5000000' },
      })
  })
  test('uses the tighter of session opening equity and broker prior close only for new risk', () => {
    const admit = (opening: string | null) => check([], [], {}, '1100000000', bracket, false, opening)
    expect(Result.isSuccess(admit('1098000000'))).toBe(true)
    expect(admit('1098000001')).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'daily',
        remainingMicros: '1999999',
        projectedMicros: '2000000',
      },
    })
    expect(admit(null)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'EntryProtectionUnverified' } })
    const close = intent({ strategyName: jev.name, side: OrderSide.Sell })
    expect(Result.isSuccess(check([position()], [], {}, '1000000000', close, true, null))).toBe(true)
  })
  test('mirrors the remaining distance for short exposures and rejects crossed stops', () => {
    const held = position({
      side: PositionSide.Short,
      quantityAtoms: '-1000000000',
      marketValueMicros: '-100000000',
      costBasisMicros: '-100000000',
    })
    const buy = { ...stop, side: BrokerOrderSide.Buy, stopPriceMicros: '104000000', limitPriceMicros: '105000000' }
    const pair = { ...profit, side: BrokerOrderSide.Buy, limitPriceMicros: '85000000' }
    const short = intent({
      symbol: 'MU',
      strategyName: jev.name,
      side: OrderSide.Sell,
      protection: {
        _tag: 'EquityShortBracket',
        stopPriceMicros: '101000000',
        stopLimitPriceMicros: '102000000',
        profitLimitPriceMicros: '85000000',
      },
    })
    expect(Result.isSuccess(check([held], [buy, pair], {}, '1193000000', short))).toBe(true)
    expect(check([held], [buy, pair], {}, '1193000001', short)).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'drawdown', projectedMicros: '7000000' },
    })
    expect(check([held], [{ ...buy, stopPriceMicros: '106000000' }, pair])).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified' },
    })
  })
  test('an unfilled or partial buy cannot spend the same remaining loss budget twice', () => {
    const pending = order(
      {
        brokerOrderId: 'opening',
        symbol: 'NVDA',
        side: BrokerOrderSide.Buy,
        orderType: BrokerOrderType.Limit,
        orderClass: OrderClass.Simple,
        limitPriceMicros: '100000000',
      },
      ['notionalMicros', 'stopPriceMicros'],
    )
    for (const opening of [
      pending,
      { ...pending, status: OrderStatus.PartiallyFilled, filledQuantityAtoms: '500000000' },
    ]) {
      expect(check([], [opening], {}, '1198000000')).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'EntryProtectionUnverified', symbol: 'NVDA' },
      })
    }
    const activeStop = { ...stop, status: OrderStatus.New }
    expect(Result.isSuccess(check([position()], [activeStop]))).toBe(true)
    expect(check([position()], [activeStop, { ...pending, symbol: stop.symbol }])).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified', symbol: stop.symbol },
    })
  })

  test('unknown protection and through-limit marks cannot free new entry capacity', () => {
    for (const orders of [
      [],
      [profit],
      [stop],
      [profit, { ...stop, status: OrderStatus.PendingCancel }],
      [{ ...profit, status: OrderStatus.PendingCancel }, stop],
      [
        { ...stop, status: OrderStatus.New },
        { ...stop, status: OrderStatus.New, brokerOrderId: 'another-stop' },
      ],

      [profit, { ...stop, filledQuantityAtoms: '1' }],
    ]) {
      expect(check([position()], orders)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'EntryProtectionUnverified', symbol: 'AMD' },
      })
    }
    expect(
      check([position({ marketPriceMicros: '94000000', marketValueMicros: '94000000' })], [profit, stop]),
    ).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified', symbol: 'AMD' },
    })
    for (const orders of [
      [{ ...profit, parentBrokerOrderId: 'other' }, stop],
      [profit, { ...stop, quantityAtoms: '1000000001' }],
    ]) {
      expect(check([position()], orders)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'PendingSellUncovered', symbol: 'AMD' },
      })
    }
    const close = intent({ strategyName: jev.name, side: OrderSide.Sell })
    expect(Result.isSuccess(check([position()], [], {}, '1000000000', close, true))).toBe(true)
  })

  test('admits Alpaca Accepted status on profit sibling and stop leg for long and short positions', () => {
    const acceptedProfit = { ...profit, status: OrderStatus.Accepted }
    const acceptedStop = { ...stop, status: OrderStatus.Accepted }
    // Long: Accepted profit sibling paired with Held stop, and Accepted active stop alone.
    expect(Result.isSuccess(check([position()], [acceptedProfit, stop]))).toBe(true)
    expect(Result.isSuccess(check([position()], [acceptedProfit, acceptedStop]))).toBe(true)
    expect(Result.isSuccess(check([position()], [acceptedStop]))).toBe(true)

    // Short: mirrored Accepted profit sibling paired with Held stop, and Accepted active stop.
    const shortHeld = position({
      side: PositionSide.Short,
      quantityAtoms: '-1000000000',
      marketValueMicros: '-100000000',
      costBasisMicros: '-100000000',
    })
    const shortStop = {
      ...stop,
      side: BrokerOrderSide.Buy,
      stopPriceMicros: '104000000',
      limitPriceMicros: '105000000',
    }
    const shortProfit = {
      ...profit,
      side: BrokerOrderSide.Buy,
      limitPriceMicros: '85000000',
    }
    expect(Result.isSuccess(check([shortHeld], [{ ...shortProfit, status: OrderStatus.Accepted }, shortStop]))).toBe(
      true,
    )
    expect(Result.isSuccess(check([shortHeld], [{ ...shortStop, status: OrderStatus.Accepted }]))).toBe(true)

    // Still rejects PendingCancel, PendingNew, Held profit leg, and crossed new-entry stop trigger/limit.
    for (const orders of [
      [{ ...profit, status: OrderStatus.PendingNew }, stop],
      [profit, { ...stop, status: OrderStatus.PendingNew }],
      [{ ...profit, status: OrderStatus.PendingCancel }, stop],
      [{ ...profit, status: OrderStatus.Held }, stop],
    ]) {
      expect(check([position()], orders)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'EntryProtectionUnverified', symbol: 'AMD' },
      })
    }
    const crossedLong = intent({
      symbol: 'MU',
      strategyName: jev.name,
      protection: {
        _tag: 'Bracket',
        profitLimitPriceMicros: '115000000',
        stopPriceMicros: '97000000',
        stopLimitPriceMicros: '98000000',
      },
    })
    expect(check([], [], {}, '1000000000', crossedLong)).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified', symbol: 'MU' },
    })
    const crossedShort = intent({
      symbol: 'MU',
      strategyName: jev.name,
      side: OrderSide.Sell,
      protection: {
        _tag: 'EquityShortBracket',
        profitLimitPriceMicros: '85000000',
        stopPriceMicros: '103000000',
        stopLimitPriceMicros: '102000000',
      },
    })
    expect(check([], [], {}, '1000000000', crossedShort)).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified', symbol: 'MU' },
    })
  })

  test('credits unrealized gains above the daily anchor in the daily floor budget without weakening losing days', () => {
    const dailyLimits: ExecutionCapitalLimits = { ...defaultLimits, maxDailyLossMicros: '10000000' }
    const dailyAuth = mutationAuthority(
      BrokerEnvironment.Sandbox,
      grantedCapitalAuthority(persistedGrantRecord(dailyLimits, BrokerEnvironment.Sandbox, jev)),
      jev,
    )
    const checkDaily = (
      held: Position[],
      orders: Order[],
      balances: Partial<Account>,
      peak: string,
      proposed: Intent,
    ) =>
      validateExecutionCapitalLimits(
        dailyAuth,
        dailyLimits,
        proposed,
        { account: account(balances), positions: held, openOrders: orders },
        fixedCapitalPricing(
          BigInt(proposed.notionalLimitMicros),
          BigInt(proposed.notionalLimitMicros),
          new Map(
            orders.map((o) => [
              o.brokerOrderId,
              (o.side === BrokerOrderSide.Sell ? -1n : 1n) * BigInt(o.limitPriceMicros!),
            ]),
          ),
        ),
        {
          closeOnly: false,
          maxBrokerStateAgeMs: 300000,
          maxNetExposureMicros: '1000000000',
          currentDailyTradedNotionalMicros: '0',
          maxDailyTradedNotionalMicros: null,
          dayStartEquityMicros: '1000000000',
          peakEquityMicros: peak,
          maxDrawdownMicros: '200000000',
        },
      )

    // Day anchor = $1,000, maxDailyLoss = $10 -> daily floor is $990.
    // Winning day: equity = $1,015 (+$15 unrealized gain on held AMD at $115 mark).
    // Held AMD mark-to-stop-limit ($115 -> $95) = $20.
    // Exact daily remaining = $10 + ($1,015 - $1,000) = $25.
    const heldWinner = position({
      marketPriceMicros: '115000000',
      marketValueMicros: '115000000',
      unrealizedPnlMicros: '15000000',
    })
    const winningBalances = { equityMicros: '1015000000', lastEquityMicros: '1000000000' }
    expect(Result.isSuccess(checkDaily([heldWinner], [profit, stop], winningBalances, '1015000000', bracket))).toBe(
      true,
    )

    const exactFit = intent({
      ...bracket,
      protection: {
        _tag: 'Bracket',
        profitLimitPriceMicros: '115000000',
        stopPriceMicros: '96000000',
        stopLimitPriceMicros: '95000000',
      },
    })
    expect(Result.isSuccess(checkDaily([heldWinner], [profit, stop], winningBalances, '1015000000', exactFit))).toBe(
      true,
    )
    const oneMicroOver = intent({
      ...bracket,
      protection: {
        _tag: 'Bracket',
        profitLimitPriceMicros: '115000000',
        stopPriceMicros: '96000000',
        stopLimitPriceMicros: '94999999',
      },
    })
    expect(checkDaily([heldWinner], [profit, stop], winningBalances, '1015000000', oneMicroOver)).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'daily',
        remainingMicros: '25000000',
        projectedMicros: '25000001',
      },
    })

    // Losing day: equity $995 < anchor $1,000 -> daily room is $10 - $5 = $5.
    const losingBalances = { equityMicros: '995000000', lastEquityMicros: '1000000000' }
    const heldLoser = position({
      marketPriceMicros: '98000000',
      marketValueMicros: '98000000',
      unrealizedPnlMicros: '-2000000',
    })
    expect(Result.isSuccess(checkDaily([heldLoser], [profit, stop], losingBalances, '1000000000', bracket))).toBe(true)
    const losingOver = intent({
      ...bracket,
      protection: {
        _tag: 'Bracket',
        profitLimitPriceMicros: '115000000',
        stopPriceMicros: '99000000',
        stopLimitPriceMicros: '97999999',
      },
    })
    expect(checkDaily([heldLoser], [profit, stop], losingBalances, '1000000000', losingOver)).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'daily',
        remainingMicros: '5000000',
        projectedMicros: '5000001',
      },
    })

    // Winning short day: equity $1,015, short held mark $85 (gain +$15), stop-limit $105 (risk $20).
    const shortWinner = position({
      side: PositionSide.Short,
      quantityAtoms: '-1000000000',
      marketPriceMicros: '85000000',
      marketValueMicros: '-85000000',
      costBasisMicros: '-100000000',
      unrealizedPnlMicros: '15000000',
    })
    const shortStop = {
      ...stop,
      side: BrokerOrderSide.Buy,
      stopPriceMicros: '104000000',
      limitPriceMicros: '105000000',
    }
    const shortProfit = {
      ...profit,
      side: BrokerOrderSide.Buy,
      limitPriceMicros: '70000000',
    }
    expect(
      Result.isSuccess(checkDaily([shortWinner], [shortProfit, shortStop], winningBalances, '1015000000', exactFit)),
    ).toBe(true)
  })

  test('prices ungrouped covered simple exit orders at held mark value without phantom opposite-side net exposure', () => {
    const simpleLimits: ExecutionCapitalLimits = {
      ...defaultLimits,
      maxGrossNotionalMicros: '300000000',
      maxPositionNotionalMicros: '200000000',
      maxOpenOrders: 10,
    }
    const simpleAuthority = mutationAuthority(
      BrokerEnvironment.Sandbox,
      grantedCapitalAuthority(persistedGrantRecord(simpleLimits, BrokerEnvironment.Sandbox)),
    )
    // Held long 1 NVDA at $100 with an ungrouped simple SELL limit at $150 (no parentBrokerOrderId, OrderClass.Simple).
    // If mispriced as opening sell, pending sell would be -$150 -> net lower bound = $100 - $150 = -$50 (phantom short).
    // With net cap = $100 and proposing short MU $60:
    //   correct: held $100, pending sell covers $100 -> lower bound = $0 - $60 = -$60 (|net| = $60 <= $100).
    //   buggy:   held $100, pending sell $150 -> lower bound = -$50 - $60 = -$110 (|net| = $110 > $100 -> REJECTED).
    const heldNvda = position({
      symbol: 'NVDA',
      side: PositionSide.Long,
      quantityAtoms: '1000000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
    })
    const simpleSell = order(
      {
        brokerOrderId: 'simple-sell',
        symbol: 'NVDA',
        side: BrokerOrderSide.Sell,
        orderType: BrokerOrderType.Limit,
        orderClass: OrderClass.Simple,
        quantityAtoms: '1000000000',
        limitPriceMicros: '150000000',
      },
      ['notionalMicros', 'stopPriceMicros'],
    )
    const shortMu = intent({
      symbol: 'MU',
      side: OrderSide.Sell,
      quantityAtoms: '600000000',
      limitPriceMicros: '100000000',
      notionalLimitMicros: '60000000',
      protection: {
        _tag: 'EquityShortBracket',
        stopPriceMicros: '104000000',
        stopLimitPriceMicros: '105000000',
        profitLimitPriceMicros: '85000000',
      },
    })
    const res = validateExecutionCapitalLimits(
      simpleAuthority,
      simpleLimits,
      shortMu,
      { account: account({ buyingPowerMicros: '1000000000' }), positions: [heldNvda], openOrders: [simpleSell] },
      fixedCapitalPricing(60_000_000n, 60_000_000n, new Map([['simple-sell', -150_000_000n]])),
      {
        closeOnly: false,
        maxBrokerStateAgeMs: 300000,
        maxNetExposureMicros: '100000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros: '1000000000',
        peakEquityMicros: '1000000000',
        maxDrawdownMicros: '200000000',
      },
    )
    expect(Result.isSuccess(res)).toBe(true)

    // Multiple ungrouped sells summing above held quantity still fail PendingSellUncovered on non-closeOnly.
    const secondSell = { ...simpleSell, brokerOrderId: 'simple-sell-2', clientOrderId: 'simple-sell-2-c' }
    const uncovered = validateExecutionCapitalLimits(
      simpleAuthority,
      simpleLimits,
      shortMu,
      {
        account: account({ buyingPowerMicros: '1000000000' }),
        positions: [heldNvda],
        openOrders: [simpleSell, secondSell],
      },
      fixedCapitalPricing(
        60_000_000n,
        60_000_000n,
        new Map([
          ['simple-sell', -150_000_000n],
          ['simple-sell-2', -150_000_000n],
        ]),
      ),
      {
        closeOnly: false,
        maxBrokerStateAgeMs: 300000,
        maxNetExposureMicros: '100000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros: '1000000000',
        peakEquityMicros: '1000000000',
        maxDrawdownMicros: '200000000',
      },
    )
    expect(uncovered).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'PendingSellUncovered', symbol: 'NVDA' },
    })
  })

  test('closeOnly flatten on one symbol succeeds despite an open short opening sell on another symbol', () => {
    const closeLimits: ExecutionCapitalLimits = {
      ...defaultLimits,
      maxGrossNotionalMicros: '500000000',
      maxPositionNotionalMicros: '200000000',
      maxOpenOrders: 10,
    }
    const closeAuthority = mutationAuthority(
      BrokerEnvironment.Sandbox,
      grantedCapitalAuthority(persistedGrantRecord(closeLimits, BrokerEnvironment.Sandbox)),
    )
    const heldNvda = position({
      symbol: 'NVDA',
      side: PositionSide.Long,
      quantityAtoms: '1000000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
    })
    const openShortQqq = order(
      {
        brokerOrderId: 'qqq-short-open',
        symbol: 'QQQ',
        side: BrokerOrderSide.Sell,
        orderType: BrokerOrderType.Limit,
        orderClass: OrderClass.Bracket,
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
      },
      ['notionalMicros', 'stopPriceMicros'],
    )
    const flattenNvda = intent({
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '1000000000',
      limitPriceMicros: '99000000',
      notionalLimitMicros: '99000000',
    })
    const allowedClose = validateExecutionCapitalLimits(
      closeAuthority,
      closeLimits,
      flattenNvda,
      { account: account(), positions: [heldNvda], openOrders: [openShortQqq] },
      fixedCapitalPricing(99_000_000n, 99_000_000n, new Map([['qqq-short-open', -100_000_000n]])),
      {
        closeOnly: true,
        maxBrokerStateAgeMs: 300000,
        maxNetExposureMicros: '500000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros: '1000000000',
        peakEquityMicros: '1000000000',
        maxDrawdownMicros: '200000000',
      },
    )
    expect(Result.isSuccess(allowedClose)).toBe(true)

    // Partial short on QQQ with remaining opening sell: buy-to-cover on QQQ also passes closeOnly.
    const partialShortQqq = position({
      symbol: 'QQQ',
      side: PositionSide.Short,
      quantityAtoms: '-400000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '-40000000',
      costBasisMicros: '-40000000',
    })
    const partialOpenShortQqq = {
      ...openShortQqq,
      status: OrderStatus.PartiallyFilled,
      filledQuantityAtoms: '400000000',
    }
    const coverQqq = intent({
      symbol: 'QQQ',
      side: OrderSide.Buy,
      quantityAtoms: '400000000',
      limitPriceMicros: '101000000',
      notionalLimitMicros: '40400000',
    })
    const allowedCover = validateExecutionCapitalLimits(
      closeAuthority,
      closeLimits,
      coverQqq,
      { account: account(), positions: [partialShortQqq], openOrders: [partialOpenShortQqq] },
      fixedCapitalPricing(40_400_000n, 40_400_000n, new Map([['qqq-short-open', -60_000_000n]])),
      {
        closeOnly: true,
        maxBrokerStateAgeMs: 300000,
        maxNetExposureMicros: '500000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros: '1000000000',
        peakEquityMicros: '1000000000',
        maxDrawdownMicros: '200000000',
      },
    )
    expect(Result.isSuccess(allowedCover)).toBe(true)

    // Overselling NVDA on closeOnly is still rejected by CloseOnlyOrderNotReducing.
    const oversellNvda = intent({
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '1000000001',
      limitPriceMicros: '99000000',
      notionalLimitMicros: '99000000',
    })
    const deniedOversell = validateExecutionCapitalLimits(
      closeAuthority,
      closeLimits,
      oversellNvda,
      { account: account(), positions: [heldNvda], openOrders: [openShortQqq] },
      fixedCapitalPricing(99_000_000n, 99_000_000n, new Map([['qqq-short-open', -100_000_000n]])),
      {
        closeOnly: true,
        maxBrokerStateAgeMs: 300000,
        maxNetExposureMicros: '500000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros: '1000000000',
        peakEquityMicros: '1000000000',
        maxDrawdownMicros: '200000000',
      },
    )
    expect(deniedOversell).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'CloseOnlyOrderNotReducing', symbol: 'NVDA' },
    })
  })

  test('bracketEntryRisk rejects non-positive quantity or entry limit micros and closeOnly allows ungrouped covered exit', () => {
    const validProtection = {
      _tag: 'Bracket' as const,
      stopPriceMicros: '99000000',
      stopLimitPriceMicros: '98000000',
      profitLimitPriceMicros: '115000000',
    }
    for (const bad of [
      { symbol: 'MU', quantityAtoms: '0', limitPriceMicros: '100000000' },
      { symbol: 'MU', quantityAtoms: '-1', limitPriceMicros: '100000000' },
      { symbol: 'MU', quantityAtoms: '1000000000', limitPriceMicros: '0' },
      { symbol: 'MU', quantityAtoms: '1000000000', limitPriceMicros: '-1000000' },
    ]) {
      expect(bracketEntryRisk(bad, validProtection)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'EntryProtectionUnverified', symbol: 'MU' },
      })
    }
    expect(
      bracketEntryRisk({ symbol: 'MU', quantityAtoms: '1000000000', limitPriceMicros: '100000000' }, validProtection),
    ).toEqual(Result.succeed(2_000_000n))

    const shortProtection = {
      _tag: 'EquityShortBracket' as const,
      stopPriceMicros: '101000000',
      stopLimitPriceMicros: '102000000',
      profitLimitPriceMicros: '85000000',
    }
    expect(
      bracketEntryRisk({ symbol: 'MU', quantityAtoms: '0', limitPriceMicros: '100000000' }, shortProtection),
    ).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified', symbol: 'MU' },
    })
    expect(
      bracketEntryRisk({ symbol: 'MU', quantityAtoms: '1000000000', limitPriceMicros: '100000000' }, shortProtection),
    ).toEqual(Result.succeed(2_000_000n))

    // closeOnly flatten on NVDA succeeds alongside an ungrouped covered simple SELL on AMD with Accepted status.
    const heldNvda = position({
      symbol: 'NVDA',
      side: PositionSide.Long,
      quantityAtoms: '1000000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
    })
    const heldAmd = position({
      symbol: 'AMD',
      side: PositionSide.Long,
      quantityAtoms: '1000000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
    })
    const acceptedSimpleSell = order(
      {
        brokerOrderId: 'amd-simple-sell',
        symbol: 'AMD',
        side: BrokerOrderSide.Sell,
        orderType: BrokerOrderType.Limit,
        orderClass: OrderClass.Simple,
        status: OrderStatus.Accepted,
        quantityAtoms: '1000000000',
        limitPriceMicros: '110000000',
      },
      ['notionalMicros', 'stopPriceMicros'],
    )
    const flattenNvda = intent({
      symbol: 'NVDA',
      strategyName: jev.name,
      side: OrderSide.Sell,
      quantityAtoms: '1000000000',
      limitPriceMicros: '99000000',
      notionalLimitMicros: '99000000',
    })
    expect(
      Result.isSuccess(check([heldNvda, heldAmd], [acceptedSimpleSell], {}, '1000000000', flattenNvda, true)),
    ).toBe(true)
  })
})
