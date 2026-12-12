import { describe, expect, test } from 'bun:test'
import { Effect, Exit, Redacted, Result } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import { makeMutation } from '../broker/alpaca-mutations/interpreter'
import { ReplaceOrderError, ReplaceOrderErrorKind } from '../broker/alpaca/client'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  TimeInForce,
  type Account,
  type BrokerReadShape,
  type Order,
  type Position,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { verifyRatchetedProtectionGroup, type ExpectedProtectionGroup } from '../broker/alpaca/protection-group'
import type { BrokerSessionShape } from '../broker/alpaca/session'
import { BrokerProvider, alpacaSandboxBaseUrl, decodeBrokerConnection } from '../broker/connection'
import { BrokerEnvironment, makeBrokerIdentity } from '../broker/identity'
import { orderObservation } from '../broker/observations'
import { canonicalHashV1Result } from '../hash'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import type { ReconciliationPassResult } from '../reconciler'
import { BrokerMode, type Policy } from '../risk'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  noCapitalAuthority,
  type ExecutionStrategyIdentity,
} from './authority'
import {
  computeCausalPeakFavorablePriceMicros,
  disabledBreakevenRatchetConfig,
  makeRatchetedStopLineageTracker,
  v46OptInBreakevenRatchet15BpsConfig,
  type BreakevenRatchetQuoteObservation,
} from './breakeven-ratchet'
import { cachedBrokerStateFixture, nativeBrokerStateFixture } from './broker-state-cache.fixture'
import { OrderType as DomainOrderType, TimeInForce as DomainTimeInForce } from './contracts'
import { makeAuthorityGuardedBrokerMutation } from './mutation-authority'
import { decidePositionProtection, type ProtectionOrderState } from './position-protection'
import { reconciledOpenProtectionOrders } from './reconciled-protection-orders'
import { makeExecutionProgram, type ExecutionProgramDependencies } from './runtime-program'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const assetId = 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415'
const bracketParentId = '11111111-1111-4111-8111-111111111111'
const stop0Id = '22222222-2222-4222-8222-222222222222'
const stop1Id = '33333333-3333-4333-8333-333333333333'
const tpId = '44444444-4444-4444-8444-444444444444'
const shortOcoParentId = '55555555-5555-4555-8555-555555555555'
const shortStop0Id = '66666666-6666-4666-8666-666666666666'
const shortStop1Id = '77777777-7777-4777-8777-777777777777'

const observedAt = '2026-12-11T15:05:00.000Z'
const entryFilledAt = '2026-12-11T15:00:00.000Z'

const connection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    expectedAccountId: accountId,
    key: Redacted.make('paper-key'),
    secret: Redacted.make('paper-secret'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 1_000,
    retryAttempts: 0,
  }),
)

const strategy: ExecutionStrategyIdentity = {
  name: 'jev',
  behaviorHash: '2'.repeat(64),
  parameterHash: '3'.repeat(64),
  parameterSchemaVersion: 'bayn.jev.protocol.v45',
}

const brokerIdentity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId,
  }),
)

const rawMutationAuthority = Result.getOrThrow(
  makeExecutionAuthority({
    brokerIdentity,
    brokerAccess: BrokerAccess.Mutation,
    capitalAuthority: grantedCapitalAuthority('1'.repeat(64)),
    strategy,
    observedAt,
  }),
)
if (rawMutationAuthority.brokerAccess !== BrokerAccess.Mutation) {
  throw new Error('Test fixture requires mutation execution authority')
}
const mutationAuthority = rawMutationAuthority

const readOnlyAuthority = Result.getOrThrow(
  makeExecutionAuthority({
    brokerIdentity,
    brokerAccess: BrokerAccess.ReadOnly,
    capitalAuthority: noCapitalAuthority,
    strategy,
    observedAt,
  }),
)

const riskPolicy: Policy = {
  schemaVersion: 'bayn.execution-risk-policy.v4',
  accountId,
  brokerMode: BrokerMode.Execution,
  allowedSymbols: ['AAPL', 'NVDA'],
  allowedOrderTypes: [DomainOrderType.Limit, DomainOrderType.StopLimit],
  allowedTimeInForce: [DomainTimeInForce.Day],
  maxOrderNotionalMicros: '50000000000',
  maxSymbolExposureMicros: '50000000000',
  maxGrossExposureMicros: '100000000000',
  maxNetExposureMicros: '100000000000',
  maxDailyTradedNotionalMicros: '200000000000',
  maxDailyLossMicros: '2000000000',
  maxDrawdownMicros: '5000000000',
  maxIntentAgeMs: 300_000,
  maxBrokerStateAgeMs: 300_000,
  maxMarketDataAgeMs: 300_000,
  maxAdverseSlippageBps: 10,
  maxOpenOrders: 10,
  decisionTtlMs: 300_000,
}

const makeRawOrder = (overrides: Record<string, unknown> = {}) => ({
  id: stop0Id,
  client_order_id: 'b1_long_stop_0',
  created_at: entryFilledAt,
  updated_at: '2026-12-11T15:00:01.000Z',
  submitted_at: entryFilledAt,
  filled_at: null,
  expired_at: null,
  canceled_at: null,
  failed_at: null,
  replaced_at: null,
  replaced_by: null,
  replaces: null,
  asset_id: assetId,
  symbol: 'AAPL',
  asset_class: AssetClass.UsEquity,
  notional: null,
  qty: '10',
  filled_qty: '0',
  filled_avg_price: null,
  order_class: OrderClass.Bracket,
  order_type: OrderType.StopLimit,
  type: OrderType.StopLimit,
  side: OrderSide.Sell,
  time_in_force: TimeInForce.Day,
  limit_price: '198.9',
  stop_price: '199',
  status: OrderStatus.Held,
  extended_hours: false,
  legs: null,
  trail_percent: null,
  trail_price: null,
  hwm: null,
  ...overrides,
})

const makeDomainOrder = (overrides: { readonly [K in keyof Order]?: Order[K] | undefined } = {}): Order => {
  const base: Record<string, unknown> = {
    accountId,
    brokerOrderId: stop0Id,
    clientOrderId: 'b1_long_stop_0',
    assetId,
    symbol: 'AAPL',
    assetClass: AssetClass.UsEquity,
    orderClass: OrderClass.Bracket,
    side: OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    extendedHours: false,
    quantityAtoms: '10000000000',
    filledQuantityAtoms: '0',
    stopPriceMicros: '199000000',
    limitPriceMicros: '198900000',
    status: OrderStatus.Held,
    createdAt: entryFilledAt,
    updatedAt: '2026-12-11T15:00:01.000Z',
    submittedAt: entryFilledAt,
    parentBrokerOrderId: bracketParentId,
    observedAt,
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete base[key]
    else base[key] = value
  }
  return base as unknown as Order
}

const jsonHttpResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'req-v46-wiring',
        'x-ratelimit-limit': '200',
        'x-ratelimit-remaining': '195',
        'x-ratelimit-reset': '1782917460',
      },
    }),
  )

const readEvidence: ReadEvidence = {
  requestId: 'req-read',
  status: 200,
  contentHash: 'a'.repeat(64),
  observedAt,
}

const makeLongBracketFixture = () => {
  const profitLeg = makeDomainOrder({
    brokerOrderId: tpId,
    clientOrderId: 'b1_long_tp_0',
    orderType: OrderType.Limit,
    limitPriceMicros: '204000000',
    stopPriceMicros: undefined,
    status: OrderStatus.New,
  })
  const stop0 = makeDomainOrder({
    brokerOrderId: stop0Id,
    clientOrderId: 'b1_long_stop_0',
    orderType: OrderType.StopLimit,
    stopPriceMicros: '199000000',
    limitPriceMicros: '198900000',
    status: OrderStatus.Held,
  })
  const parent = makeDomainOrder({
    brokerOrderId: bracketParentId,
    clientOrderId: 'b1_long_entry_0',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    limitPriceMicros: '200000000',
    stopPriceMicros: undefined,
    filledQuantityAtoms: '10000000000',
    filledAveragePriceMicros: '200000000',
    status: OrderStatus.Filled,
    parentBrokerOrderId: undefined,
    legs: [profitLeg, stop0],
  })
  const expectedGroup: Omit<ExpectedProtectionGroup, 'ratchetedStopLineage'> = {
    symbol: 'AAPL',
    quantityAtoms: '10000000000',
    protection: {
      _tag: 'Bracket',
      stopPriceMicros: '199000000',
      stopLimitPriceMicros: '198900000',
      profitLimitPriceMicros: '204000000',
    },
  }
  const freshQuote: BreakevenRatchetQuoteObservation = {
    bidPriceMicros: 200_320_000n,
    askPriceMicros: 200_340_000n,
    eventAt: '2026-12-11T15:04:58.000Z',
    ingestedAt: '2026-12-11T15:04:59.000Z',
  }
  return { parent, profitLeg, stop0, expectedGroup, freshQuote }
}

const makeExecutionProgramWithHttp = (
  httpHandler: (request: HttpClientRequest.HttpClientRequest) => HttpClientResponse.HttpClientResponse,
) => {
  let cacheInvalidations = 0
  let projectionMutations = 0
  const requests: { readonly method: string; readonly url: string; readonly body?: unknown }[] = []

  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      const bodyText = request.body._tag === 'Uint8Array' ? new TextDecoder().decode(request.body.body) : undefined
      requests.push({
        method: request.method,
        url: request.url,
        ...(bodyText === undefined ? {} : { body: JSON.parse(bodyText) }),
      })
      return httpHandler(request)
    }),
  )

  const readShape: BrokerReadShape = {
    account: Effect.die('unused'),
    positions: Effect.die('unused'),
    accountConfiguration: Effect.die('unused'),
    assetBySymbol: () => Effect.die('unused'),
    orders: () => Effect.die('unused'),
    orderById: () => Effect.die('unused'),
    orderByClientId: () => Effect.die('unused'),
    fillActivities: () => Effect.die('unused'),
    feeActivities: () => Effect.die('unused'),
    marketCalendar: () => Effect.die('unused'),
    projection: {
      healthSnapshot: Effect.die('unused'),
      fresh: {} as BrokerReadShape,
      invalidate: Effect.void,
      reconciliationSnapshot: Effect.die('unused'),
      submissionSnapshot: () => Effect.die('unused'),
      withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.sync(() => {
          projectionMutations += 1
        }).pipe(Effect.andThen(effect)),
    },
  }

  const session: BrokerSessionShape = {
    connection,
    preflight: {
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: alpacaSandboxBaseUrl,
      accountId,
      accountStatus: AccountStatus.Active,
      accountBlocked: false,
      tradingBlocked: false,
      tradeSuspendedByUser: false,
      accountHash: 'a'.repeat(64),
      fractionalTrading: false,
      accountConfigurationHash: 'b'.repeat(64),
      positionCount: 1,
      positionsHash: 'c'.repeat(64),
      openOrderCount: 2,
      recentOrderCount: 3,
      ordersHash: 'd'.repeat(64),
      fillCount: 1,
      fillsHash: 'e'.repeat(64),
      orderById: 'NOT_FOUND',
      orderByClientId: 'NOT_FOUND',
    },
    read: readShape,
  }

  const brokerMutation = Effect.runSync(makeMutation(session, mutationAuthority, httpClient))
  const deps: ExecutionProgramDependencies = {
    brokerStateCache: {
      record: () => Effect.void,
      invalidate: Effect.sync(() => {
        cacheInvalidations += 1
      }),
      take: () => Effect.die('unused'),
    },
    verifyBrokerStateVersion: () => Effect.succeed(null),
    brokerRead: readShape,
    brokerMutation,
    intentStore: {} as ExecutionProgramDependencies['intentStore'],
    mutationStore: {} as ExecutionProgramDependencies['mutationStore'],
    writerFence: {} as ExecutionProgramDependencies['writerFence'],
    persistedCapitalGrants: {
      lockForSubmit: () => Effect.die('unused'),
      read: () => Effect.die('unused'),
    },
    riskPolicy,
    readFinalExecutionRiskContext: () =>
      Effect.succeed({ dailyTradedNotionalMicros: '0', peakEquityMicros: '100000000000' }),
    currentUtcInstant: Effect.succeed(observedAt),
  }

  const program = Result.getOrThrow(makeExecutionProgram(mutationAuthority, deps))
  return {
    program,
    requests,
    counts: () => ({ cacheInvalidations, projectionMutations }),
  }
}

const makeReconciliationResult = (
  parent: Order,
  expectedGroup: Omit<ExpectedProtectionGroup, 'ratchetedStopLineage'>,
  extraOrders: readonly Order[] = [],
): ReconciliationPassResult => {
  const intentId = 'c'.repeat(64)
  const account: Account = {
    id: accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: '98000000000',
    cashReportingQuantumMicros: '1' as const,
    buyingPowerMicros: '98000000000',
    equityMicros: '100000000000',
    lastEquityMicros: '100000000000',
    cryptoStatus: null,
    cryptoFeeTier: null,
    nonMarginableBuyingPowerMicros: '98000000000',
    shortingEnabled: true,
    accountBlocked: false,
    tradingBlocked: false,
    transfersBlocked: false,
    tradeSuspendedByUser: false,
    observedAt,
  }
  const short = expectedGroup.protection._tag === 'EquityShortBracket'
  const position: Position = {
    accountId,
    assetId,
    symbol: expectedGroup.symbol,
    exchange: AssetExchange.Nasdaq,
    assetClass: AssetClass.UsEquity,
    side: short ? PositionSide.Short : PositionSide.Long,
    quantityAtoms: short ? `-${expectedGroup.quantityAtoms}` : expectedGroup.quantityAtoms,
    averageEntryPriceMicros: '200000000',
    costBasisMicros: short ? '-2000000000' : '2000000000',
    marketPriceMicros: '200320000',
    marketValueMicros: short ? '-2003200000' : '2003200000',
    unrealizedPnlMicros: '3200000',
    observedAt,
  }
  const base = nativeBrokerStateFixture(cachedBrokerStateFixture(account, [position]))
  const allBrokerOrders = [parent, ...(parent.legs ?? []), ...extraOrders]
  const normalizedOrders = allBrokerOrders.map((order) => {
    const obs = Result.getOrThrow(orderObservation(order, readEvidence, intentId))
    if (obs._tag !== 'Order') throw new Error('Expected Order observation')
    return obs.order
  })
  return {
    ...base,
    brokerState: {
      ...base.brokerState,
      orders: normalizedOrders,
    },
    protectionGroups: [
      {
        intentId,
        symbol: expectedGroup.symbol,
        quantityAtoms: expectedGroup.quantityAtoms,
        protection: expectedGroup.protection,
        parent: { value: parent, evidence: readEvidence },
      },
    ],
  }
}

describe('v46 live atomic breakeven stop-ratchet execution wiring', () => {
  test('remains completely inactive by default (v45) and when disabled, emitting zero PATCH calls', async () => {
    const { parent, expectedGroup, freshQuote } = makeLongBracketFixture()
    const { program, requests, counts } = makeExecutionProgramWithHttp(() => {
      throw new Error('HTTP must not be called when breakeven ratchet opt-in is disabled')
    })

    for (const config of [undefined, disabledBreakevenRatchetConfig]) {
      const outcome = await Effect.runPromise(
        program.ratchetProtectionStopOrder({
          ...(config === undefined ? {} : { config }),
          parent,
          expectedGroup,
          positionQuantityAtoms: 10_000_000_000n,
          entryPriceMicros: 200_000_000n,
          peakFavorablePriceMicros: 201_000_000n, // +50 bps MFE
          marketQuote: freshQuote,
          observedAt,
          openSymbolStopOrderCount: 1,
        }),
      )
      expect(outcome).toMatchObject({
        _tag: 'Aborted',
        reason: 'OPT_IN_DISABLED',
        existingStopPreserved: true,
      })
    }
    expect(requests).toHaveLength(0)
    expect(counts()).toEqual({ cacheInvalidations: 0, projectionMutations: 0 })
  })

  test('fires atomic PATCH at >= +15 bps causal MFE, tracks replaced_by lineage across ticks, and stays idempotent', async () => {
    const { parent, profitLeg, expectedGroup, freshQuote } = makeLongBracketFixture()
    let replacementClientOrderId = ''

    const { program, requests, counts } = makeExecutionProgramWithHttp((request) => {
      const url = new URL(request.url)
      if (request.method === 'PATCH' && url.pathname === `/v2/orders/${stop0Id}`) {
        const parsed = JSON.parse(
          new TextDecoder().decode(request.body._tag === 'Uint8Array' ? request.body.body : new Uint8Array()),
        ) as {
          readonly stop_price: string
          readonly limit_price: string
          readonly client_order_id: string
        }
        replacementClientOrderId = parsed.client_order_id
        return jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: stop1Id,
            client_order_id: replacementClientOrderId,
            replaces: stop0Id,
            stop_price: parsed.stop_price,
            limit_price: parsed.limit_price,
            status: OrderStatus.New,
            updated_at: observedAt,
          }),
        )
      }
      if (request.method === 'GET' && url.pathname === `/v2/orders/${stop0Id}`) {
        return jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: stop0Id,
            client_order_id: 'b1_long_stop_0',
            status: OrderStatus.Replaced,
            replaced_by: stop1Id,
            replaced_at: observedAt,
            updated_at: observedAt,
          }),
        )
      }
      if (request.method === 'GET' && url.pathname === `/v2/orders/${bracketParentId}`) {
        return jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: bracketParentId,
            client_order_id: 'b1_long_entry_0',
            side: OrderSide.Buy,
            order_type: OrderType.Limit,
            type: OrderType.Limit,
            limit_price: '200',
            stop_price: null,
            filled_qty: '10',
            filled_avg_price: '200',
            status: OrderStatus.Filled,
            legs: [
              makeRawOrder({
                id: tpId,
                client_order_id: 'b1_long_tp_0',
                order_type: OrderType.Limit,
                type: OrderType.Limit,
                limit_price: '204',
                stop_price: null,
                status: OrderStatus.New,
              }),
              makeRawOrder({
                id: stop1Id,
                client_order_id: replacementClientOrderId,
                replaces: stop0Id,
                stop_price: '200',
                limit_price: '199.9',
                status: OrderStatus.New,
                updated_at: observedAt,
              }),
            ],
          }),
        )
      }
      throw new Error(`Unexpected HTTP request: ${request.method} ${request.url}`)
    })

    const tracker = makeRatchetedStopLineageTracker()

    // Tick 1: Causal completed bar only reached +10 bps (< +15 bps threshold); future bar at +40 bps must be ignored!
    const tick1Peak = Result.getOrThrow(
      computeCausalPeakFavorablePriceMicros({
        side: PositionSide.Long,
        entryPriceMicros: 200_000_000n,
        entryOccurredAt: entryFilledAt,
        observedAt: '2026-12-11T15:02:00.000Z',
        completedBars: [
          { barEndAt: '2026-12-11T15:01:00.000Z', highPriceMicros: 200_200_000n, lowPriceMicros: 199_900_000n }, // +10 bps
          { barEndAt: '2026-12-11T15:03:00.000Z', highPriceMicros: 200_800_000n, lowPriceMicros: 200_100_000n }, // future bar!
        ],
      }),
    )
    expect(tick1Peak).toBe(200_200_000n)
    const tick1Lineage = tracker.lineageFor(parent.brokerOrderId)
    const tick1 = await Effect.runPromise(
      program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent,
        expectedGroup,
        ...(tick1Lineage === undefined ? {} : { priorLineage: tick1Lineage }),
        replacedStopBrokerOrderIds: tracker.replacedStopIds(),
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: tick1Peak,
        marketQuote: {
          bidPriceMicros: 200_180_000n,
          askPriceMicros: 200_200_000n,
          eventAt: '2026-12-11T15:01:59.000Z',
        },
        observedAt: '2026-12-11T15:02:00.000Z',
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(tick1).toMatchObject({
      _tag: 'Held',
      reason: 'NO_TIGHTENING_REQUIRED',
      currentStopPriceMicros: 199_000_000n,
      targetStopPriceMicros: 199_000_000n,
      existingStopPreserved: true,
    })
    expect(requests).toHaveLength(0)

    // Tick 2: Completed bar reaches +15 bps ($200.30) -> fires atomic PATCH /v2/orders/{stop0Id} to $200.00 breakeven!
    const tick2Peak = Result.getOrThrow(
      computeCausalPeakFavorablePriceMicros({
        side: PositionSide.Long,
        entryPriceMicros: 200_000_000n,
        entryOccurredAt: entryFilledAt,
        observedAt,
        completedBars: [
          { barEndAt: '2026-12-11T15:01:00.000Z', highPriceMicros: 200_200_000n, lowPriceMicros: 199_900_000n },
          { barEndAt: '2026-12-11T15:04:00.000Z', highPriceMicros: 200_300_000n, lowPriceMicros: 200_050_000n }, // exact +15 bps
        ],
      }),
    )
    expect(tick2Peak).toBe(200_300_000n)
    const tick2Lineage = tracker.lineageFor(parent.brokerOrderId)
    const tick2 = await Effect.runPromise(
      program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent,
        expectedGroup,
        ...(tick2Lineage === undefined ? {} : { priorLineage: tick2Lineage }),
        replacedStopBrokerOrderIds: tracker.replacedStopIds(),
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: tick2Peak,
        marketQuote: freshQuote,
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(tick2._tag).toBe('Replaced')
    if (tick2._tag !== 'Replaced') throw new Error('Expected Replaced outcome')
    expect(tick2.priorStopPriceMicros).toBe(199_000_000n)
    expect(tick2.newStopPriceMicros).toBe(200_000_000n)
    expect(tick2.newStopLimitPriceMicros).toBe(199_900_000n)
    expect(tick2.verifiedGroup.activeStopLeg.brokerOrderId).toBe(stop1Id)
    expect(tick2.verifiedGroup.activeStopLeg.replaces).toBe(stop0Id)
    expect(tick2.verifiedGroup.replacedStopBrokerOrderIds).toEqual([stop0Id])
    expect(requests.map((r) => r.method)).toEqual(['PATCH', 'GET', 'GET'])
    expect(requests[0]?.body).toEqual({
      stop_price: '200',
      limit_price: '199.9',
      client_order_id: replacementClientOrderId,
    })
    expect(counts()).toEqual({ cacheInvalidations: 2, projectionMutations: 1 })

    const lastStep = tick2.updatedLineage.steps[0]!
    tracker.recordReplacement(parent.brokerOrderId, lastStep)

    // Tick 3: Subsequent reconciliation tick reads parent with [tp, stop1] at the reconciliation read timestamp.
    // The replaced prior stop0 is terminal at the broker (not an active open order) and verified via ratchetedStopLineages.
    const reconciledStop1: Order = { ...tick2.receipt.replacementStop, observedAt }
    const parentAfterRatchet: Order = {
      ...parent,
      legs: [profitLeg, reconciledStop1],
    }
    const verifiedTick3 = Result.getOrThrow(tracker.verifyGroup(parentAfterRatchet, expectedGroup))
    expect(verifiedTick3).not.toBeNull()
    expect(verifiedTick3!.activeStopPriceMicros).toBe(200_000_000n)

    // reconciledOpenProtectionOrders admits [tp, stop1] ONLY with verified ratchetedStopLineages!
    const reconciliation = makeReconciliationResult(parentAfterRatchet, expectedGroup)
    expect(reconciledOpenProtectionOrders(reconciliation)).toBeNull()
    expect(
      reconciledOpenProtectionOrders(reconciliation, { ratchetedStopLineages: tracker.lineagesByParent() }),
    ).toEqual([profitLeg, reconciledStop1])

    // Fail-closed: if replaced prior stop0 ever reappears as active/pending in brokerState.orders, reject immediately!
    const staleActiveStop0: Order = { ...tick2.receipt.priorStop, status: OrderStatus.New, observedAt }
    const corruptedReconciliation = makeReconciliationResult(parentAfterRatchet, expectedGroup, [staleActiveStop0])
    expect(
      reconciledOpenProtectionOrders(corruptedReconciliation, { ratchetedStopLineages: tracker.lineagesByParent() }),
    ).toBeNull()

    // decidePositionProtection recognizes verified ratcheted stop as Wait: PROTECTED (does NOT cancel as drift!)
    const jevFixture = nativeJevFixture(JevPurpose.Manage)
    if (jevFixture.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed fixture')
    const basePlan = Result.getOrThrow(jevManagedExitPlan(jevFixture.portfolio))
    if (basePlan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long JEV plan')
    const alignedPlan = {
      ...basePlan,
      maximumQuantityAtoms: '10000000000',
      levels: {
        ...basePlan.levels,
        symbol: 'AAPL',
        stopPriceMicros: '199000000',
        stopLimitPriceMicros: '198900000',
        profitLimitPriceMicros: '204000000',
      },
    }
    const armedAtBreakeven: ProtectionOrderState = {
      _tag: 'Armed',
      intentId: 'protection',
      method: 'BRACKET',
      quantityAtoms: 10_000_000_000n,
      stopPriceMicros: 200_000_000n,
      stopLimitPriceMicros: 199_900_000n,
      profitLimitPriceMicros: 204_000_000n,
    }
    expect(
      decidePositionProtection({
        plan: alignedPlan,
        entry: { _tag: 'Settled' },
        quantityAtoms: 10_000_000_000n,
        protection: armedAtBreakeven,
        exitDue: false,
        observedAt,
        verifiedRatchet: verifiedTick3!,
      }),
    ).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })
    // Without verifiedRatchet, stop drift fails closed to CancelProtection
    expect(
      decidePositionProtection({
        plan: alignedPlan,
        entry: { _tag: 'Settled' },
        quantityAtoms: 10_000_000_000n,
        protection: armedAtBreakeven,
        exitDue: false,
        observedAt,
      }),
    ).toEqual({ _tag: 'CancelProtection', intentId: 'protection' })

    // Re-running ratchet on Tick 3 is idempotent (Held, 0 new HTTP requests!)
    const tick3Lineage = tracker.lineageFor(parent.brokerOrderId)
    const tick3 = await Effect.runPromise(
      program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent: parentAfterRatchet,
        expectedGroup,
        ...(tick3Lineage === undefined ? {} : { priorLineage: tick3Lineage }),
        replacedStopBrokerOrderIds: tracker.replacedStopIds(),
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: 201_000_000n,
        marketQuote: freshQuote,
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(tick3).toMatchObject({
      _tag: 'Held',
      reason: 'NO_TIGHTENING_REQUIRED',
      currentStopPriceMicros: 200_000_000n,
      targetStopPriceMicros: 200_000_000n,
      existingStopPreserved: true,
    })
    expect(requests).toHaveLength(3)

    // Attempting to re-ratchet the stale already-replaced stop0 fails closed with ALREADY_REPLACED_STOP_LEG!
    const replayLineage = tracker.lineageFor(parent.brokerOrderId)
    const staleReplay = await Effect.runPromise(
      program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent,
        expectedGroup,
        ...(replayLineage === undefined ? {} : { priorLineage: replayLineage }),
        replacedStopBrokerOrderIds: tracker.replacedStopIds(),
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: 201_000_000n,
        marketQuote: freshQuote,
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(staleReplay).toMatchObject({
      _tag: 'Aborted',
      reason: 'ALREADY_REPLACED_STOP_LEG',
      existingStopPreserved: true,
    })
    expect(requests).toHaveLength(3)
  })

  test('executes SHORT (RESISTANCE_REJECTION) OCO breakeven ratchet at >= +15 bps favorable move and preserves TP', async () => {
    const shortStop0 = makeDomainOrder({
      brokerOrderId: shortStop0Id,
      clientOrderId: 'b1_short_stop_0',
      symbol: 'NVDA',
      orderClass: OrderClass.OneCancelsOther,
      side: OrderSide.Buy,
      orderType: OrderType.StopLimit,
      stopPriceMicros: '141400000',
      limitPriceMicros: '141470000',
      status: OrderStatus.Held,
      parentBrokerOrderId: shortOcoParentId,
    })
    const shortOcoParent = makeDomainOrder({
      brokerOrderId: shortOcoParentId,
      clientOrderId: 'b1_short_oco_tp_0',
      symbol: 'NVDA',
      orderClass: OrderClass.OneCancelsOther,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      limitPriceMicros: '137200000',
      stopPriceMicros: undefined,
      status: OrderStatus.New,
      parentBrokerOrderId: undefined,
      legs: [shortStop0],
    })
    const expectedShortGroup: Omit<ExpectedProtectionGroup, 'ratchetedStopLineage'> = {
      symbol: 'NVDA',
      quantityAtoms: '10000000000',
      protection: {
        _tag: 'EquityShortOco',
        stopPriceMicros: '141400000',
        stopLimitPriceMicros: '141470000',
        profitLimitPriceMicros: '137200000',
        entryDecisionHash: 'd'.repeat(64),
      },
    }

    let replacementCid = ''
    const { program, requests } = makeExecutionProgramWithHttp((request) => {
      const url = new URL(request.url)
      if (request.method === 'PATCH' && url.pathname === `/v2/orders/${shortStop0Id}`) {
        const parsed = JSON.parse(
          new TextDecoder().decode(request.body._tag === 'Uint8Array' ? request.body.body : new Uint8Array()),
        ) as {
          readonly stop_price: string
          readonly limit_price: string
          readonly client_order_id: string
        }
        replacementCid = parsed.client_order_id
        return jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: shortStop1Id,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            order_class: OrderClass.OneCancelsOther,
            client_order_id: replacementCid,
            replaces: shortStop0Id,
            stop_price: parsed.stop_price,
            limit_price: parsed.limit_price,
            status: OrderStatus.Held,
            updated_at: observedAt,
          }),
        )
      }
      if (request.method === 'GET' && url.pathname === `/v2/orders/${shortStop0Id}`) {
        return jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: shortStop0Id,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            order_class: OrderClass.OneCancelsOther,
            client_order_id: 'b1_short_stop_0',
            stop_price: '141.4',
            limit_price: '141.47',
            status: OrderStatus.Replaced,
            replaced_by: shortStop1Id,
            replaced_at: observedAt,
          }),
        )
      }
      if (request.method === 'GET' && url.pathname === `/v2/orders/${shortOcoParentId}`) {
        return jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: shortOcoParentId,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            order_class: OrderClass.OneCancelsOther,
            order_type: OrderType.Limit,
            type: OrderType.Limit,
            client_order_id: 'b1_short_oco_tp_0',
            limit_price: '137.2',
            stop_price: null,
            status: OrderStatus.New,
            legs: [
              makeRawOrder({
                id: shortStop1Id,
                symbol: 'NVDA',
                side: OrderSide.Buy,
                order_class: OrderClass.OneCancelsOther,
                client_order_id: replacementCid,
                replaces: shortStop0Id,
                stop_price: '140',
                limit_price: '140.07',
                status: OrderStatus.Held,
              }),
            ],
          }),
        )
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`)
    })

    const outcome = await Effect.runPromise(
      program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent: shortOcoParent,
        expectedGroup: expectedShortGroup,
        positionQuantityAtoms: -10_000_000_000n,
        entryPriceMicros: 140_000_000n, // $140.00
        peakFavorablePriceMicros: 139_790_000n, // $139.79 (-15 bps favorable short move)
        marketQuote: {
          bidPriceMicros: 139_780_000n,
          askPriceMicros: 139_800_000n,
          eventAt: '2026-12-11T15:04:59.000Z',
        },
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )

    expect(outcome._tag).toBe('Replaced')
    if (outcome._tag !== 'Replaced') throw new Error('Expected Replaced')
    expect(outcome.newStopPriceMicros).toBe(140_000_000n)
    expect(outcome.newStopLimitPriceMicros).toBe(140_070_000n)
    expect(outcome.verifiedGroup.profitLimitPriceMicros).toBe(137_200_000n)
    expect(requests[0]?.method).toBe('PATCH')
    const reVerified = Result.getOrThrow(
      verifyRatchetedProtectionGroup(
        { ...shortOcoParent, legs: [outcome.receipt.replacementStop] },
        expectedShortGroup,
        outcome.updatedLineage,
      ),
    )
    expect(reVerified.activeStopLeg.brokerOrderId).toBe(shortStop1Id)
  })

  test('aborts safely with zero PATCH traffic on ambiguity, partial fills, stale/future quotes, and unverified groups', async () => {
    const { parent, profitLeg, stop0, expectedGroup, freshQuote } = makeLongBracketFixture()
    const { program, requests } = makeExecutionProgramWithHttp(() => {
      throw new Error('PATCH must never fire when pre-flight safety guards fail')
    })

    const base = {
      config: v46OptInBreakevenRatchet15BpsConfig,
      parent,
      expectedGroup,
      positionQuantityAtoms: 10_000_000_000n,
      entryPriceMicros: 200_000_000n,
      peakFavorablePriceMicros: 200_500_000n,
      marketQuote: freshQuote,
      observedAt,
      openSymbolStopOrderCount: 1,
    }

    // 1. Ambiguous open stop orders (>1 or 0)
    expect(
      await Effect.runPromise(program.ratchetProtectionStopOrder({ ...base, openSymbolStopOrderCount: 2 })),
    ).toMatchObject({ _tag: 'Aborted', reason: 'AMBIGUOUS_PROTECTION_STATE', existingStopPreserved: true })

    // 2. Exit already pending
    expect(await Effect.runPromise(program.ratchetProtectionStopOrder({ ...base, exitPending: true }))).toMatchObject({
      _tag: 'Aborted',
      reason: 'EXIT_PENDING',
      existingStopPreserved: true,
    })

    // 3. Flat or reversed position
    for (const positionQuantityAtoms of [0n, -10_000_000_000n]) {
      expect(
        await Effect.runPromise(program.ratchetProtectionStopOrder({ ...base, positionQuantityAtoms })),
      ).toMatchObject({ _tag: 'Aborted', reason: 'POSITION_FLAT_OR_REVERSED', existingStopPreserved: true })
    }

    // 4. Partial fills (entry partial, stop partial, TP partial, position quantity mismatch)
    expect(
      await Effect.runPromise(
        program.ratchetProtectionStopOrder({
          ...base,
          parent: { ...parent, status: OrderStatus.PartiallyFilled, filledQuantityAtoms: '5000000000' },
          positionQuantityAtoms: 5_000_000_000n,
        }),
      ),
    ).toMatchObject({ _tag: 'Aborted', reason: 'PARTIAL_FILL_PRESENT', existingStopPreserved: true })

    expect(
      await Effect.runPromise(
        program.ratchetProtectionStopOrder({
          ...base,
          parent: { ...parent, legs: [profitLeg, { ...stop0, filledQuantityAtoms: '1000000000' }] },
        }),
      ),
    ).toMatchObject({ _tag: 'Aborted', reason: 'PARTIAL_FILL_PRESENT', existingStopPreserved: true })

    expect(
      await Effect.runPromise(
        program.ratchetProtectionStopOrder({
          ...base,
          parent: { ...parent, legs: [{ ...profitLeg, filledQuantityAtoms: '1000000000' }, stop0] },
        }),
      ),
    ).toMatchObject({ _tag: 'Aborted', reason: 'PARTIAL_FILL_PRESENT', existingStopPreserved: true })

    expect(
      await Effect.runPromise(program.ratchetProtectionStopOrder({ ...base, positionQuantityAtoms: 9_000_000_000n })),
    ).toMatchObject({ _tag: 'Aborted', reason: 'PARTIAL_FILL_PRESENT', existingStopPreserved: true })

    // 5. Stale, future, inverted-provenance, crossed, or missing quotes
    const badQuotes: readonly (BreakevenRatchetQuoteObservation | undefined)[] = [
      undefined,
      { ...freshQuote, eventAt: '2026-12-11T15:04:49.999Z', ingestedAt: '2026-12-11T15:04:50.000Z' }, // 10_001ms old
      { ...freshQuote, eventAt: '2026-12-11T15:05:00.001Z', ingestedAt: '2026-12-11T15:05:00.001Z' }, // future
      { ...freshQuote, eventAt: '2026-12-11T15:04:58.000Z', ingestedAt: '2026-12-11T15:04:57.000Z' }, // ingested < event
      { ...freshQuote, bidPriceMicros: 200_400_000n, askPriceMicros: 200_300_000n }, // crossed
    ]
    const { marketQuote: _baseQuote, ...baseWithoutQuote } = base
    for (const marketQuote of badQuotes) {
      expect(
        await Effect.runPromise(
          program.ratchetProtectionStopOrder(
            marketQuote === undefined ? baseWithoutQuote : { ...baseWithoutQuote, marketQuote },
          ),
        ),
      ).toMatchObject({ _tag: 'Aborted', reason: 'STALE_OR_INVALID_QUOTE', existingStopPreserved: true })
    }

    // 6. Tampered/unverified protection group
    expect(
      await Effect.runPromise(
        program.ratchetProtectionStopOrder({
          ...base,
          parent: { ...parent, legs: [{ ...profitLeg, limitPriceMicros: '205000000' }, stop0] },
        }),
      ),
    ).toMatchObject({ _tag: 'Aborted', reason: 'UNVERIFIED_PROTECTION_GROUP', existingStopPreserved: true })

    expect(requests).toHaveLength(0)
  })

  test('handles market retrace through target stop without canceling existing stop, and enforces authority & market scope', async () => {
    const { parent, expectedGroup, freshQuote } = makeLongBracketFixture()
    const { program, requests } = makeExecutionProgramWithHttp(() => {
      throw new Error('Preflight retrace must not send PATCH')
    })

    // Market retraced to $199.95 (<= $200.00 target stop) -> RetraceExitCheckRequired, stop preserved, 0 PATCH
    const retrace = await Effect.runPromise(
      program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent,
        expectedGroup,
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: 200_400_000n,
        marketQuote: { ...freshQuote, bidPriceMicros: 199_950_000n, askPriceMicros: 199_970_000n },
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(retrace).toMatchObject({
      _tag: 'RetraceExitCheckRequired',
      source: 'PREFLIGHT_MARKET_CHECK',
      existingStopPreserved: true,
      evaluateImmediateProtectiveExit: true,
    })
    expect(requests).toHaveLength(0)

    // Broker HTTP 422 stop-crossed-market also classifies cleanly to RetraceExitCheckRequired without canceling stop
    const broker422 = makeExecutionProgramWithHttp((request) =>
      jsonHttpResponse(request, 422, {
        code: 42210000,
        message: 'stop_price must be below current market price',
      }),
    )
    const brokerRetrace = await Effect.runPromise(
      broker422.program.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent,
        expectedGroup,
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: 200_400_000n,
        marketQuote: freshQuote,
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(brokerRetrace).toMatchObject({
      _tag: 'RetraceExitCheckRequired',
      source: 'BROKER_422_STOP_CROSSED_MARKET',
      existingStopPreserved: true,
      evaluateImmediateProtectiveExit: true,
    })
    expect(broker422.requests.map((r) => r.method)).toEqual(['PATCH'])
    expect(broker422.counts().cacheInvalidations).toBe(2)

    // Read-only authority cannot build ExecutionProgram at all
    const readOnlyProgram = makeExecutionProgram(readOnlyAuthority, {} as ExecutionProgramDependencies)
    expect(Result.isFailure(readOnlyProgram)).toBe(true)

    // makeAuthorityGuardedBrokerMutation forwards replaceStopOrder and blocks crypto symbols fail-closed
    const guarded = makeAuthorityGuardedBrokerMutation(mutationAuthority, {
      brokerMutation: {
        submit: () => Effect.die('unused'),
        cancel: () => Effect.die('unused'),
        replaceStopOrder: () => Effect.die('crypto must be blocked before broker call'),
      },
      finalSubmitAuthorization: (_intent, transmit) => transmit,
    })
    expect(guarded.replaceStopOrder).toBeDefined()
    const cryptoExit = await Effect.runPromiseExit(
      guarded.replaceStopOrder!({
        request: {
          brokerOrderId: stop0Id,
          symbol: 'BTC/USD',
          side: PositionSide.Long,
          currentStopPriceMicros: 90_000_000_000n,
          stopPriceMicros: 91_000_000_000n,
          limitSlippageBps: 5,
          currentClientOrderId: 'b1_btc_stop',
        },
      }),
    )
    expect(Exit.isFailure(cryptoExit)).toBe(true)
    if (Exit.isFailure(cryptoExit)) {
      const failCause = cryptoExit.cause.reasons[0]
      expect(failCause?._tag).toBe('Fail')
      if (failCause?._tag === 'Fail') {
        expect(failCause.error).toBeInstanceOf(ReplaceOrderError)
        expect((failCause.error as ReplaceOrderError).kind).toBe(ReplaceOrderErrorKind.InvalidRequest)
      }
    }

    // Missing replaceStopOrder on brokerMutation fails closed cleanly when ratchet attempts PATCH
    const missingReplacerProgram = Result.getOrThrow(
      makeExecutionProgram(mutationAuthority, {
        brokerStateCache: { record: () => Effect.void, invalidate: Effect.void, take: () => Effect.die('unused') },
        verifyBrokerStateVersion: () => Effect.succeed(null),
        brokerRead: {} as BrokerReadShape,
        brokerMutation: { submit: () => Effect.die('unused'), cancel: () => Effect.die('unused') },
        intentStore: {} as ExecutionProgramDependencies['intentStore'],
        mutationStore: {} as ExecutionProgramDependencies['mutationStore'],
        writerFence: {} as ExecutionProgramDependencies['writerFence'],
        persistedCapitalGrants: { lockForSubmit: () => Effect.die('unused'), read: () => Effect.die('unused') },
        riskPolicy,
        readFinalExecutionRiskContext: () =>
          Effect.succeed({ dailyTradedNotionalMicros: '0', peakEquityMicros: '100000000000' }),
        currentUtcInstant: Effect.succeed(observedAt),
      }),
    )
    const missingExit = await Effect.runPromiseExit(
      missingReplacerProgram.ratchetProtectionStopOrder({
        config: v46OptInBreakevenRatchet15BpsConfig,
        parent,
        expectedGroup,
        positionQuantityAtoms: 10_000_000_000n,
        entryPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: 200_400_000n,
        marketQuote: freshQuote,
        observedAt,
        openSymbolStopOrderCount: 1,
      }),
    )
    expect(Exit.isFailure(missingExit)).toBe(true)
    expect(Result.getOrThrow(canonicalHashV1Result({ verified: true }))).toMatch(/^[0-9a-f]{64}$/)
  })
})
