import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result } from 'effect'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type BrokerReadShape,
  type Order,
  type Position,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { canonicalHashV1Result } from '../hash'
import { v56PortfolioRiskPolicy, v60PortfolioRiskPolicy } from '../jev/v47-equity-policy'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
  type ExecutionStrategyIdentity,
} from './authority'
import { brokerAssetFixture, cachedBrokerStateFixture, submissionProjectionFixture } from './broker-state-cache.fixture'
import {
  IntentState,
  OrderSide,
  OrderType,
  RiskOutcome,
  TimeInForce,
  type Intent,
  type RiskDecision,
} from './contracts'
import type { StoredIntent } from './intents/domain'
import { validateExecutionCapitalLimits, type ExecutionCapitalLimitContext } from './mutation-authority'
import { makeV7PaperExecutionRiskPolicy, makeV8PaperExecutionRiskPolicy } from './risk-policy'
import { authorizeFinalBrokerSubmit, type ExecutionProgramDependencies } from './runtime-program'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const authorityGenerationHash = '1'.repeat(64)
const cycleId = 'b'.repeat(64)
const decisionHash = 'c'.repeat(64)
const activeAt = '2026-12-29T17:20:00.000Z'
const readEvidence: ReadEvidence = {
  requestId: 'v60-triple-risk-fence-test',
  status: 200,
  contentHash: '4'.repeat(64),
  observedAt: activeAt,
}
const readResult = <A>(value: A): ReadResult<A> => ({ value, evidence: readEvidence })

const v8Policy = Result.getOrThrow(
  makeV8PaperExecutionRiskPolicy(accountId, ['AAPL', 'AMD', 'META', 'MU', 'NVDA', 'QQQ']),
)
const v7Policy = Result.getOrThrow(
  makeV7PaperExecutionRiskPolicy(accountId, ['AAPL', 'AMD', 'META', 'MU', 'NVDA', 'QQQ']),
)
const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))
const v7PolicyHash = Result.getOrThrow(canonicalHashV1Result(v7Policy))

const v8Limits: ExecutionCapitalLimits = {
  maxGrossNotionalMicros: v8Policy.maxGrossExposureMicros,
  maxOrderNotionalMicros: v8Policy.maxOrderNotionalMicros,
  maxPositionNotionalMicros: v8Policy.maxSymbolExposureMicros,
  maxDailyLossMicros: v8Policy.maxDailyLossMicros,
  maxOpenOrders: 10,
}

const makeStrategy = (parameterSchemaVersion = 'bayn.jev.protocol.v60'): ExecutionStrategyIdentity => ({
  name: 'jev',
  behaviorHash: '2'.repeat(64),
  parameterHash: '3'.repeat(64),
  parameterSchemaVersion,
})

const makeAuthority = (
  environment: BrokerEnvironment = BrokerEnvironment.Sandbox,
  parameterSchemaVersion = 'bayn.jev.protocol.v60',
  limits: ExecutionCapitalLimits = v8Limits,
  withGrant = false,
) => {
  const strategy = makeStrategy(parameterSchemaVersion)
  const brokerIdentity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment,
      accountId,
    }),
  )
  const capitalAuthority = withGrant
    ? grantedCapitalAuthority(
        Result.getOrThrow(
          makeCapitalGrantRecord({
            schemaVersion: 'bayn.capital-grant.v2',
            brokerIdentity,
            authorityGenerationHash,
            strategy,
            limits,
            validFrom: '2026-12-29T14:00:00.000Z',
            validUntil: '2026-12-29T21:00:00.000Z',
            issuedAt: '2026-12-29T13:00:00.000Z',
            issuedBy: 'operator:test',
          }),
        ),
      )
    : grantedCapitalAuthority(authorityGenerationHash)
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority,
      strategy,
      observedAt: activeAt,
    }),
  )
  if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
  return authority
}

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: '400000000000',
  shortingEnabled: true,
  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: '100000000000',
  equityMicros: '100000000000', // $100,000
  lastEquityMicros: '100000000000',
  buyingPowerMicros: '400000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: activeAt,
  ...overrides,
})

const makePosition = (overrides: Partial<Position> = {}): Position => ({
  accountId,
  assetId: 'asset-id-1',
  symbol: 'NVDA',
  exchange: AssetExchange.Nasdaq,
  assetClass: AssetClass.UsEquity,
  side: PositionSide.Long,
  quantityAtoms: '1000000000000', // 1000 shares
  averageEntryPriceMicros: '100000000',
  costBasisMicros: '100000000000',
  marketPriceMicros: '100000000',
  marketValueMicros: '100000000000',
  unrealizedPnlMicros: '0',
  observedAt: activeAt,
  ...overrides,
})

const makeOrder = (overrides: Partial<Order> = {}): Order => ({
  accountId,
  brokerOrderId: 'order-1',
  clientOrderId: 'client-order-1',
  createdAt: activeAt,
  submittedAt: activeAt,
  assetId: 'asset-id-1',
  symbol: 'AMD',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: '1000000000000',
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Simple,
  orderType: BrokerOrderType.Limit,
  side: BrokerOrderSide.Buy,
  timeInForce: BrokerTimeInForce.Day,
  status: OrderStatus.New,
  extendedHours: false,
  limitPriceMicros: '100000000',
  observedAt: activeAt,
  ...overrides,
})

const makeBracketIntent = (
  overrides: Omit<Partial<Intent>, 'protection'> & { readonly protection?: Intent['protection'] | undefined } = {},
): Intent => {
  const { protection, ...rest } = overrides
  const base: Intent = {
    schemaVersion: 'bayn.execution-intent.v5',
    intentId: 'a'.repeat(64),
    authorityGenerationHash,
    riskDecisionId: '6'.repeat(64),
    strategyName: 'jev',
    cycleId,
    decisionHash,
    policyHash: v8PolicyHash,
    accountId,
    clientOrderId: 'v60-intent-1',
    symbol: 'MU',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000000000',
    limitPriceMicros: '100000000',
    notionalLimitMicros: '100000000000',
    state: IntentState.Approved,
    createdAt: activeAt,
    protection: {
      _tag: 'Bracket',
      profitLimitPriceMicros: '115000000',
      stopPriceMicros: '99500000',
      stopLimitPriceMicros: '99000000',
    },
    ...rest,
  }
  if ('protection' in overrides) {
    if (protection === undefined) {
      const { protection: _omitted, ...unprotected } = base
      return unprotected
    }
    return { ...base, protection }
  }
  return base
}

type ContextOverrides = Omit<
  Partial<ExecutionCapitalLimitContext>,
  'riskPolicySchemaVersion' | 'committedXenonTripleRisk'
> & {
  readonly riskPolicySchemaVersion?: ExecutionCapitalLimitContext['riskPolicySchemaVersion'] | undefined
  readonly committedXenonTripleRisk?: boolean | undefined
}

const baseContext = (overrides: ContextOverrides = {}): ExecutionCapitalLimitContext => {
  const { riskPolicySchemaVersion, committedXenonTripleRisk, ...rest } = overrides
  const base: ExecutionCapitalLimitContext = {
    closeOnly: false,
    maxBrokerStateAgeMs: 300_000,
    maxNetExposureMicros: v8Policy.maxNetExposureMicros,
    currentDailyTradedNotionalMicros: '0',
    maxDailyTradedNotionalMicros: null,
    dayStartEquityMicros: '100000000000',
    peakEquityMicros: '100000000000',
    maxDrawdownMicros: v8Policy.maxDrawdownMicros,
    ...rest,
  }
  const effectivePolicy =
    'riskPolicySchemaVersion' in overrides ? riskPolicySchemaVersion : 'bayn.execution-risk-policy.v8'
  const effectiveTripleRisk = 'committedXenonTripleRisk' in overrides ? committedXenonTripleRisk : true
  return {
    ...base,
    ...(effectivePolicy === undefined ? {} : { riskPolicySchemaVersion: effectivePolicy }),
    ...(effectiveTripleRisk === undefined ? {} : { committedXenonTripleRisk: effectiveTripleRisk }),
  }
}

const makeHeldBracketPair = (input: {
  readonly symbol: string
  readonly shares: bigint
  readonly marketPriceMicros: bigint
  readonly stopLimitMicros: bigint
  readonly profitLimitMicros: bigint
  readonly short?: boolean
  readonly parentId?: string
}): { readonly position: Position; readonly openOrders: Order[]; readonly notionals: [string, bigint][] } => {
  const parentId = input.parentId ?? `${input.symbol.toLowerCase()}-parent`
  const stopId = `${input.symbol.toLowerCase()}-stop`
  const tpId = `${input.symbol.toLowerCase()}-tp`
  const qtyAtoms = input.shares * 1_000_000_000n
  const marketValue = input.shares * input.marketPriceMicros
  const exitSide = input.short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const stopTrigger = input.short ? input.stopLimitMicros - 100_000n : input.stopLimitMicros + 100_000n
  return {
    position: makePosition({
      symbol: input.symbol,
      side: input.short ? PositionSide.Short : PositionSide.Long,
      quantityAtoms: (input.short ? -qtyAtoms : qtyAtoms).toString(),
      averageEntryPriceMicros: input.marketPriceMicros.toString(),
      costBasisMicros: (input.short ? -marketValue : marketValue).toString(),
      marketPriceMicros: input.marketPriceMicros.toString(),
      marketValueMicros: (input.short ? -marketValue : marketValue).toString(),
    }),
    openOrders: [
      makeOrder({
        brokerOrderId: stopId,
        parentBrokerOrderId: parentId,
        clientOrderId: `${stopId}-c`,
        symbol: input.symbol,
        side: exitSide,
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.StopLimit,
        status: OrderStatus.Held,
        quantityAtoms: qtyAtoms.toString(),
        stopPriceMicros: stopTrigger.toString(),
        limitPriceMicros: input.stopLimitMicros.toString(),
      }),
      makeOrder({
        brokerOrderId: tpId,
        parentBrokerOrderId: parentId,
        clientOrderId: `${tpId}-c`,
        symbol: input.symbol,
        side: exitSide,
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.Limit,
        status: OrderStatus.New,
        quantityAtoms: qtyAtoms.toString(),
        limitPriceMicros: input.profitLimitMicros.toString(),
      }),
    ],
    notionals: [
      [stopId, input.short ? input.shares * input.stopLimitMicros : -(input.shares * input.stopLimitMicros)],
      [tpId, input.short ? input.shares * input.profitLimitMicros : -(input.shares * input.profitLimitMicros)],
    ],
  }
}

const failureTag = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const squashed = Cause.squash(exit.cause)
  return typeof squashed === 'object' && squashed !== null && '_tag' in squashed ? String(squashed._tag) : undefined
}

describe('v60 triple-risk final broker submit fence', () => {
  test('admits exact V8 absolute boundaries when PAPER Sandbox v60 + V8 + committedXenonTripleRisk=true and rejects +1 micro', () => {
    const auth = makeAuthority()
    // Two protected long positions totaling $139,358 + $139,358 = $278,716 (with tight stops so open risk is small).
    // Equity $100,000 -> 300% gross/net = $300,000 (> V8 $278,717), 150% symbol = $150,000 (> V8 $139,358).
    const heldA = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 1393n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const heldB = makeHeldBracketPair({
      symbol: 'AMD',
      shares: 1393n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const openOrders = [...heldA.openOrders, ...heldB.openOrders]
    const openNotionals = new Map([...heldA.notionals, ...heldB.notionals])
    const baseGross = 278_600_000_000n
    const exactGrossRemaining = 278_717_000_000n - baseGross // $117

    const grossOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: exactGrossRemaining.toString(),
        notionalLimitMicros: exactGrossRemaining.toString(),
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '130000000',
          stopPriceMicros: '116500000',
          stopLimitPriceMicros: '116000000',
        },
      }),
      { account: makeAccount(), positions: [heldA.position, heldB.position], openOrders },
      exactGrossRemaining,
      exactGrossRemaining,
      openNotionals,
      baseContext(),
    )
    expect(Result.isSuccess(grossOk)).toBe(true)

    const grossOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: (exactGrossRemaining + 1n).toString(),
        notionalLimitMicros: (exactGrossRemaining + 1n).toString(),
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '130000000',
          stopPriceMicros: '116500000',
          stopLimitPriceMicros: '116000000',
        },
      }),
      { account: makeAccount(), positions: [heldA.position, heldB.position], openOrders },
      exactGrossRemaining + 1n,
      exactGrossRemaining + 1n,
      openNotionals,
      baseContext(),
    )
    expect(grossOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'GrossNotionalLimitExceeded',
        limitMicros: '278717000000',
        projectedMicros: '278717000001',
      },
    })

    // Order & symbol exact boundary $139,358 vs +1 micro.
    const symbolOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '139358000000',
        notionalLimitMicros: '139358000000',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '150000000000',
          stopPriceMicros: '139000000000',
          stopLimitPriceMicros: '138900000000',
        },
      }),
      { account: makeAccount(), positions: [], openOrders: [] },
      139_358_000_000n,
      139_358_000_000n,
      new Map(),
      baseContext(),
    )
    expect(Result.isSuccess(symbolOk)).toBe(true)

    const orderOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '139358000001',
        notionalLimitMicros: '139358000001',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '150000000000',
          stopPriceMicros: '139000000000',
          stopLimitPriceMicros: '138900000000',
        },
      }),
      { account: makeAccount(), positions: [], openOrders: [] },
      139_358_000_001n,
      139_358_000_001n,
      new Map(),
      baseContext(),
    )
    expect(orderOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'OrderNotionalLimitExceeded',
        limitMicros: '139358000000',
        proposedMicros: '139358000001',
      },
    })

    // Daily loss exact boundary $12,000 vs +1 micro (equity $100,000, lastEquity $112,000).
    const dailyOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
        protection: undefined,
      }),
      {
        account: makeAccount({ lastEquityMicros: '112000000000' }),
        positions: [],
        openOrders: [],
      },
      100_000_000n,
      100_000_000n,
      new Map(),
      baseContext({ dayStartEquityMicros: '112000000000', peakEquityMicros: '112000000000' }),
    )
    expect(Result.isSuccess(dailyOk)).toBe(true)

    const dailyOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
        protection: undefined,
      }),
      {
        account: makeAccount({ lastEquityMicros: '112000000001' }),
        positions: [],
        openOrders: [],
      },
      100_000_000n,
      100_000_000n,
      new Map(),
      baseContext({ dayStartEquityMicros: '112000000001', peakEquityMicros: '112000000001' }),
    )
    expect(dailyOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'DailyLossLimitExceeded',
        limitMicros: '12000000000',
        observedMicros: '12000000001',
      },
    })

    // Drawdown exact boundary $16,867.37 vs +1 micro.
    const ddOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
        protection: undefined,
      }),
      { account: makeAccount(), positions: [], openOrders: [] },
      100_000_000n,
      100_000_000n,
      new Map(),
      baseContext({ peakEquityMicros: '116867370000' }),
    )
    expect(Result.isSuccess(ddOk)).toBe(true)

    const ddOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
        protection: undefined,
      }),
      { account: makeAccount(), positions: [], openOrders: [] },
      100_000_000n,
      100_000_000n,
      new Map(),
      baseContext({ peakEquityMicros: '116867370001' }),
    )
    expect(ddOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'DrawdownLimitExceeded',
        limitMicros: '16867370000',
        observedMicros: '16867370001',
      },
    })

    // Net exposure exact boundary $278,717 vs +1 micro (using a gross cap higher than V8 to prove net clamp itself).
    const widerLimits = { ...v8Limits, maxGrossNotionalMicros: '400000000000' }
    const heldNet = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 1393n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const heldNetB = makeHeldBracketPair({
      symbol: 'AMD',
      shares: 1393n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const netOver = validateExecutionCapitalLimits(
      auth,
      widerLimits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: (exactGrossRemaining + 1n).toString(),
        notionalLimitMicros: (exactGrossRemaining + 1n).toString(),
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '130000000',
          stopPriceMicros: '116500000',
          stopLimitPriceMicros: '116000000',
        },
      }),
      {
        account: makeAccount(),
        positions: [heldNet.position, heldNetB.position],
        openOrders: [...heldNet.openOrders, ...heldNetB.openOrders],
      },
      exactGrossRemaining + 1n,
      exactGrossRemaining + 1n,
      new Map([...heldNet.notionals, ...heldNetB.notionals]),
      baseContext({ maxNetExposureMicros: '400000000000' }),
    )
    expect(netOver).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'GrossNotionalLimitExceeded', limitMicros: '278717000000' },
    })
  })

  test('fails closed to V7 + v56 baseline when triple-risk proof is absent, false, wrong policy, Live, or v59', () => {
    const cases: readonly {
      readonly label: string
      readonly auth: ReturnType<typeof makeAuthority>
      readonly ctx: ExecutionCapitalLimitContext
    }[] = [
      {
        label: 'v60+V8 committedXenonTripleRisk=false',
        auth: makeAuthority(),
        ctx: baseContext({ committedXenonTripleRisk: false }),
      },
      {
        label: 'v60+V8 committedXenonTripleRisk=undefined',
        auth: makeAuthority(),
        ctx: baseContext({ committedXenonTripleRisk: undefined }),
      },
      {
        label: 'v60+v7 policy with committedXenonTripleRisk=true',
        auth: makeAuthority(),
        ctx: baseContext({ riskPolicySchemaVersion: 'bayn.execution-risk-policy.v7', committedXenonTripleRisk: true }),
      },
      {
        label: 'v60+undefined policy with committedXenonTripleRisk=true',
        auth: makeAuthority(),
        ctx: baseContext({ riskPolicySchemaVersion: undefined, committedXenonTripleRisk: true }),
      },
      {
        label: 'Live+v60+V8 with committedXenonTripleRisk=true',
        auth: makeAuthority(BrokerEnvironment.Live),
        ctx: baseContext({ committedXenonTripleRisk: true }),
      },
      {
        label: 'v59+V8 with committedXenonTripleRisk=true',
        auth: makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
        ctx: baseContext({ committedXenonTripleRisk: true }),
      },
    ]

    for (const c of cases) {
      // Gross > V7 $232,264 must reject at $232,264.
      const heldGross = makeHeldBracketPair({
        symbol: 'NVDA',
        shares: 1390n,
        marketPriceMicros: 100_000_000n,
        stopLimitMicros: 99_500_000n,
        profitLimitMicros: 115_000_000n,
      })
      const grossRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '1000000000000',
          limitPriceMicros: '93265000',
          notionalLimitMicros: '93265000000',
          protection: {
            _tag: 'Bracket',
            profitLimitPriceMicros: '110000000',
            stopPriceMicros: '93000000',
            stopLimitPriceMicros: '92900000',
          },
        }),
        { account: makeAccount(), positions: [heldGross.position], openOrders: heldGross.openOrders },
        93_265_000_000n,
        93_265_000_000n,
        new Map(heldGross.notionals),
        c.ctx,
      )
      expect(grossRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'GrossNotionalLimitExceeded', limitMicros: '232264000000' },
      })

      // Daily loss $4,000.000001 must reject at V7 $4,000.
      const dailyRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '1000000000',
          limitPriceMicros: '100000000',
          notionalLimitMicros: '100000000',
        }),
        {
          account: makeAccount({ lastEquityMicros: '104000000001' }),
          positions: [],
          openOrders: [],
        },
        100_000_000n,
        100_000_000n,
        new Map(),
        { ...c.ctx, dayStartEquityMicros: '104000000001', peakEquityMicros: '104000000001' },
      )
      expect(dailyRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'DailyLossLimitExceeded', limitMicros: '4000000000' },
      })

      // Drawdown $10,000.000001 must reject at V7 $10,000.
      const ddRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '1000000000',
          limitPriceMicros: '100000000',
          notionalLimitMicros: '100000000',
        }),
        { account: makeAccount(), positions: [], openOrders: [] },
        100_000_000n,
        100_000_000n,
        new Map(),
        { ...c.ctx, peakEquityMicros: '110000000001' },
      )
      expect(ddRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'DrawdownLimitExceeded', limitMicros: '10000000000' },
      })

      // Aggregate open bracket risk must reject at 375bp ($3,750 on $100,000 equity).
      const heldRisk = makeHeldBracketPair({
        symbol: 'NVDA',
        shares: 1000n,
        marketPriceMicros: 100_000_000n,
        stopLimitMicros: 96_250_000n, // $3,750 held risk == 375bp of $100,000
        profitLimitMicros: 120_000_000n,
      })
      const openRiskRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '1000000000',
          limitPriceMicros: '100000000',
          notionalLimitMicros: '100000000',
          protection: {
            _tag: 'Bracket',
            profitLimitPriceMicros: '115000000',
            stopPriceMicros: '99999999',
            stopLimitPriceMicros: '99999999', // 1 micro entry risk -> $3,750.000001 total
          },
        }),
        { account: makeAccount(), positions: [heldRisk.position], openOrders: heldRisk.openOrders },
        100_000_000n,
        100_000_000n,
        new Map(heldRisk.notionals),
        c.ctx,
      )
      expect(openRiskRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'ProjectedEntryRiskExceeded',
          budget: 'open',
          remainingMicros: '3750000000',
        },
      })

      // Bracket risk daily budget also clamps to V7 $4,000 (not V8 $12,000).
      const dailyBudgetRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '1000000000000',
          limitPriceMicros: '100000000',
          notionalLimitMicros: '100000000000',
          protection: {
            _tag: 'Bracket',
            profitLimitPriceMicros: '115000000',
            stopPriceMicros: '96000000',
            stopLimitPriceMicros: '95999999', // $4,000.001 risk > $4,000 daily budget
          },
        }),
        { account: makeAccount({ lastEquityMicros: '100000000000' }), positions: [], openOrders: [] },
        100_000_000_000n,
        100_000_000_000n,
        new Map(),
        { ...c.ctx, dayStartEquityMicros: '100000000000', peakEquityMicros: '100000000000' },
      )
      expect(dailyBudgetRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'ProjectedEntryRiskExceeded',
          budget: 'open',
          remainingMicros: '3750000000',
        },
      })

      // With equity $100,000 and prior loss of $3,000, remaining V7 daily budget is $1,000 (< $3,750 open budget).
      const dailyBudgetTightRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '100000000000',
          limitPriceMicros: '100000000',
          notionalLimitMicros: '10000000000',
          protection: {
            _tag: 'Bracket',
            profitLimitPriceMicros: '115000000',
            stopPriceMicros: '90000000',
            stopLimitPriceMicros: '89999999', // $1,000.0001 risk > $1,000 remaining daily
          },
        }),
        { account: makeAccount({ lastEquityMicros: '103000000000' }), positions: [], openOrders: [] },
        10_000_000_000n,
        10_000_000_000n,
        new Map(),
        { ...c.ctx, dayStartEquityMicros: '103000000000', peakEquityMicros: '103000000000' },
      )
      expect(dailyBudgetTightRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'ProjectedEntryRiskExceeded',
          budget: 'daily',
          remainingMicros: '1000000000',
        },
      })

      // Net cap clamps to V7 $154,873 when equity is $100,000 (166.7% equity = $166,700 > $154,873).
      const heldLong = makeHeldBracketPair({
        symbol: 'NVDA',
        shares: 1000n,
        marketPriceMicros: 100_000_000n,
        stopLimitMicros: 99_500_000n,
        profitLimitMicros: 115_000_000n,
      })
      const netRes = validateExecutionCapitalLimits(
        c.auth,
        v8Limits,
        makeBracketIntent({
          quantityAtoms: '1000000000000',
          limitPriceMicros: '54874000',
          notionalLimitMicros: '54874000000',
          protection: {
            _tag: 'Bracket',
            profitLimitPriceMicros: '70000000',
            stopPriceMicros: '54500000',
            stopLimitPriceMicros: '54400000',
          },
        }),
        { account: makeAccount(), positions: [heldLong.position], openOrders: heldLong.openOrders },
        54_874_000_000n,
        54_874_000_000n,
        new Map(heldLong.notionals),
        c.ctx,
      )
      expect(netRes, c.label).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'NetExposureLimitExceeded', limitMicros: '154873000000' },
      })
    }
  })

  test('enforces dynamic current-equity 300%/300%/150% caps when ON and v56 250%/166.7%/150% when OFF', () => {
    const auth = makeAuthority()
    const equity80k = makeAccount({
      equityMicros: '80000000000',
      lastEquityMicros: '80000000000',
      buyingPowerMicros: '400000000000',
    })
    const ctx80kOn = baseContext({
      dayStartEquityMicros: '80000000000',
      peakEquityMicros: '80000000000',
    })
    const ctx80kOff = baseContext({
      dayStartEquityMicros: '80000000000',
      peakEquityMicros: '80000000000',
      committedXenonTripleRisk: false,
    })

    // ON @ $80k equity: 150% symbol = $120,000 (< V8 $139,358).
    const symOnOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '120000000000',
        notionalLimitMicros: '120000000000',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '130000000000',
          stopPriceMicros: '119500000000',
          stopLimitPriceMicros: '119400000000',
        },
      }),
      { account: equity80k, positions: [], openOrders: [] },
      120_000_000_000n,
      120_000_000_000n,
      new Map(),
      ctx80kOn,
    )
    expect(Result.isSuccess(symOnOk)).toBe(true)

    const symOnOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '120000000001',
        notionalLimitMicros: '120000000001',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '130000000000',
          stopPriceMicros: '119500000000',
          stopLimitPriceMicros: '119400000000',
        },
      }),
      { account: equity80k, positions: [], openOrders: [] },
      120_000_000_001n,
      120_000_000_001n,
      new Map(),
      ctx80kOn,
    )
    expect(symOnOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'PositionNotionalLimitExceeded',
        limitMicros: '120000000000',
        projectedMicros: '120000000001',
      },
    })

    // ON @ $80k equity: 300% gross = $240,000 (< V8 $278,717).
    const heldA = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 1200n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const heldB = makeHeldBracketPair({
      symbol: 'AMD',
      shares: 1100n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const grossOnOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '10000000000',
        notionalLimitMicros: '10000000000',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '11000000000',
          stopPriceMicros: '9950000000',
          stopLimitPriceMicros: '9940000000',
        },
      }),
      {
        account: equity80k,
        positions: [heldA.position, heldB.position],
        openOrders: [...heldA.openOrders, ...heldB.openOrders],
      },
      10_000_000_000n,
      10_000_000_000n,
      new Map([...heldA.notionals, ...heldB.notionals]),
      ctx80kOn,
    )
    expect(Result.isSuccess(grossOnOk)).toBe(true)

    const grossOnOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '10000000001',
        notionalLimitMicros: '10000000001',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '11000000000',
          stopPriceMicros: '9950000000',
          stopLimitPriceMicros: '9940000000',
        },
      }),
      {
        account: equity80k,
        positions: [heldA.position, heldB.position],
        openOrders: [...heldA.openOrders, ...heldB.openOrders],
      },
      10_000_000_001n,
      10_000_000_001n,
      new Map([...heldA.notionals, ...heldB.notionals]),
      ctx80kOn,
    )
    expect(grossOnOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'GrossNotionalLimitExceeded',
        limitMicros: '240000000000',
        projectedMicros: '240000000001',
      },
    })

    // OFF @ $80k equity: v56 250% gross = $200,000, 166.7% net = $133,360.
    const heldOff = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 1000n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const netOffOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '33360000001',
        notionalLimitMicros: '33360000001',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '40000000000',
          stopPriceMicros: '33300000000',
          stopLimitPriceMicros: '33290000000',
        },
      }),
      { account: equity80k, positions: [heldOff.position], openOrders: heldOff.openOrders },
      33_360_000_001n,
      33_360_000_001n,
      new Map(heldOff.notionals),
      ctx80kOff,
    )
    expect(netOffOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'NetExposureLimitExceeded',
        limitMicros: '133360000000',
        projectedMicros: '133360000001',
      },
    })

    const heldOffGrossA = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 1000n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const heldOffGrossB = makeHeldBracketPair({
      symbol: 'AMD',
      shares: 900n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
      short: true,
    })
    const grossOffOver = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '10000000001',
        notionalLimitMicros: '10000000001',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '11000000000',
          stopPriceMicros: '9950000000',
          stopLimitPriceMicros: '9940000000',
        },
      }),
      {
        account: equity80k,
        positions: [heldOffGrossA.position, heldOffGrossB.position],
        openOrders: [...heldOffGrossA.openOrders, ...heldOffGrossB.openOrders],
      },
      10_000_000_001n,
      10_000_000_001n,
      new Map([...heldOffGrossA.notionals, ...heldOffGrossB.notionals]),
      ctx80kOff,
    )
    expect(grossOffOver).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'GrossNotionalLimitExceeded',
        limitMicros: '200000000000',
        projectedMicros: '200000000001',
      },
    })

    // Non-positive equity fails closed.
    const zeroEquity = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '1000000',
        notionalLimitMicros: '1000000',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '2000000',
          stopPriceMicros: '900000',
          stopLimitPriceMicros: '850000',
        },
      }),
      { account: makeAccount({ equityMicros: '0', lastEquityMicros: '0' }), positions: [], openOrders: [] },
      1_000_000n,
      1_000_000n,
      new Map(),
      baseContext({ dayStartEquityMicros: '0', peakEquityMicros: '0' }),
    )
    expect(Result.isFailure(zeroEquity)).toBe(true)

    // Tighter persisted grant wins over V8 and dynamic equity caps.
    const tightLimits: ExecutionCapitalLimits = {
      ...v8Limits,
      maxGrossNotionalMicros: '50000000000',
      maxPositionNotionalMicros: '50000000000',
      maxOrderNotionalMicros: '50000000000',
    }
    const tightRes = validateExecutionCapitalLimits(
      makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v60', tightLimits, true),
      tightLimits,
      makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '50000000001',
        notionalLimitMicros: '50000000001',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '60000000000',
          stopPriceMicros: '49500000000',
          stopLimitPriceMicros: '49400000000',
        },
      }),
      { account: makeAccount(), positions: [], openOrders: [] },
      50_000_000_001n,
      50_000_000_001n,
      new Map(),
      baseContext(),
    )
    expect(tightRes).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'OrderNotionalLimitExceeded', limitMicros: '50000000000' },
    })

    expect(v60PortfolioRiskPolicy.maxPortfolioGrossWeightBps).toBe(30_000)
    expect(v56PortfolioRiskPolicy.maxPortfolioGrossWeightBps).toBe(25_000)
  })

  test('enforces aggregate buying power and 1.5x short collateral including existing uncovered open orders on v60', () => {
    const auth = makeAuthority()
    const openBuy = makeOrder({
      brokerOrderId: 'open-buy-amd',
      symbol: 'AMD',
      side: BrokerOrderSide.Buy,
      orderClass: OrderClass.Simple,
      orderType: BrokerOrderType.Limit,
      quantityAtoms: '1000000000000',
      limitPriceMicros: '100000000', // $100,000 open buy
    })
    const shortMu = makeBracketIntent({
      symbol: 'MU',
      side: OrderSide.Sell,
      quantityAtoms: '1000000000000',
      limitPriceMicros: '100000000',
      notionalLimitMicros: '100000000000', // $100,000 short -> $150,000 collateral
      protection: {
        _tag: 'EquityShortBracket',
        profitLimitPriceMicros: '85000000',
        stopPriceMicros: '100500000',
        stopLimitPriceMicros: '101000000',
      },
    })

    // Need $100k (existing open buy) + $150k (short 1.5x collateral) = $250k.
    const shortBpFail = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      shortMu,
      {
        account: makeAccount({ buyingPowerMicros: '249999999999' }),
        positions: [],
        openOrders: [openBuy],
      },
      100_000_000_000n,
      100_000_000_000n,
      new Map([['open-buy-amd', 100_000_000_000n]]),
      baseContext(),
    )
    expect(shortBpFail).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'BuyingPowerExceeded',
        availableMicros: '249999999999',
        proposedMicros: '250000000000',
      },
    })

    // Existing uncovered open buy $120k + new buy $100k = $220k required buying power.
    const openBuy120 = makeOrder({
      brokerOrderId: 'open-buy-amd-120',
      symbol: 'AMD',
      side: BrokerOrderSide.Buy,
      orderClass: OrderClass.Simple,
      orderType: BrokerOrderType.Limit,
      quantityAtoms: '1200000000000',
      limitPriceMicros: '100000000',
    })
    const buyBpFail = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        symbol: 'MU',
        side: OrderSide.Buy,
        quantityAtoms: '1000000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000000',
      }),
      {
        account: makeAccount({ buyingPowerMicros: '219999999999' }),
        positions: [],
        openOrders: [openBuy120],
      },
      100_000_000_000n,
      100_000_000_000n,
      new Map([['open-buy-amd-120', 120_000_000_000n]]),
      baseContext(),
    )
    expect(buyBpFail).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'BuyingPowerExceeded',
        availableMicros: '219999999999',
        proposedMicros: '220000000000',
      },
    })

    // Covered exit OCO legs on held long & held short contribute 0 funding.
    const heldLong = makeHeldBracketPair({
      symbol: 'NVDA',
      shares: 500n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 99_500_000n,
      profitLimitMicros: 115_000_000n,
    })
    const heldShort = makeHeldBracketPair({
      symbol: 'AMD',
      shares: 500n,
      marketPriceMicros: 100_000_000n,
      stopLimitMicros: 100_500_000n,
      profitLimitMicros: 85_000_000n,
      short: true,
    })
    const coveredOk = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        symbol: 'MU',
        side: OrderSide.Buy,
        quantityAtoms: '1000000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000000',
      }),
      {
        account: makeAccount({ buyingPowerMicros: '100000000000' }),
        positions: [heldLong.position, heldShort.position],
        openOrders: [...heldLong.openOrders, ...heldShort.openOrders],
      },
      100_000_000_000n,
      100_000_000_000n,
      new Map([...heldLong.notionals, ...heldShort.notionals]),
      baseContext(),
    )
    expect(Result.isSuccess(coveredOk)).toBe(true)

    // Over-covering BUY against held short charges funding conservatively.
    const overCoverBuy = makeOrder({
      brokerOrderId: 'over-cover-amd',
      symbol: 'AMD',
      side: BrokerOrderSide.Buy,
      orderClass: OrderClass.Simple,
      orderType: BrokerOrderType.Limit,
      quantityAtoms: '600000000000', // > 500 held short
      limitPriceMicros: '100000000', // $60,000 uncovered opening buy
    })
    const overCoverFail = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      makeBracketIntent({
        symbol: 'MU',
        side: OrderSide.Buy,
        quantityAtoms: '1000000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000000',
      }),
      {
        account: makeAccount({ buyingPowerMicros: '159999999999' }),
        positions: [heldShort.position],
        openOrders: [overCoverBuy],
      },
      100_000_000_000n,
      100_000_000_000n,
      new Map([['over-cover-amd', 60_000_000_000n]]),
      baseContext(),
    )
    expect(overCoverFail).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'BuyingPowerExceeded',
        availableMicros: '159999999999',
        proposedMicros: '160000000000',
      },
    })
  })

  test('never blocks close-only flatten, cover, or protective OCO re-arm when every limit is exceeded', () => {
    const auth = makeAuthority()
    const distressedAccount = makeAccount({
      equityMicros: '85000000000',
      lastEquityMicros: '100000000000', // $15k daily loss > V8 $12k & V7 $4k
      buyingPowerMicros: '0',
    })
    const distressedCtx = baseContext({
      closeOnly: true,
      committedXenonTripleRisk: false,
      peakEquityMicros: '105000000000', // $20k drawdown > V8 $16,867.37 & V7 $10k
    })
    const largeLong = makePosition({
      symbol: 'NVDA',
      side: PositionSide.Long,
      quantityAtoms: '1600000000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '160000000000',
    })
    const largeShort = makePosition({
      symbol: 'AMD',
      side: PositionSide.Short,
      quantityAtoms: '-1600000000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '-160000000000',
    })
    const positions = [largeLong, largeShort]

    const closeLong = makeBracketIntent({
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '1600000000000',
      limitPriceMicros: '99000000',
      notionalLimitMicros: '158400000000',
      protection: undefined,
    })
    const closeShort = makeBracketIntent({
      symbol: 'AMD',
      side: OrderSide.Buy,
      quantityAtoms: '1600000000000',
      limitPriceMicros: '101000000',
      notionalLimitMicros: '161600000000',
      protection: undefined,
    })
    const ocoLong = makeBracketIntent({
      symbol: 'NVDA',
      side: OrderSide.Sell,
      quantityAtoms: '1600000000000',
      limitPriceMicros: '99000000',
      notionalLimitMicros: '158400000000',
      protection: {
        _tag: 'Oco',
        entryDecisionHash: 'd'.repeat(64),
        stopPriceMicros: '95000000',
        stopLimitPriceMicros: '94000000',
        profitLimitPriceMicros: '110000000',
      },
    })
    const ocoShort = makeBracketIntent({
      symbol: 'AMD',
      side: OrderSide.Buy,
      quantityAtoms: '1600000000000',
      limitPriceMicros: '101000000',
      notionalLimitMicros: '161600000000',
      protection: {
        _tag: 'EquityShortOco',
        entryDecisionHash: 'e'.repeat(64),
        stopPriceMicros: '105000000',
        stopLimitPriceMicros: '106000000',
        profitLimitPriceMicros: '90000000',
      },
    })

    for (const intent of [closeLong, closeShort, ocoLong, ocoShort]) {
      const res = validateExecutionCapitalLimits(
        auth,
        v8Limits,
        intent,
        { account: distressedAccount, positions, openOrders: [] },
        BigInt(intent.notionalLimitMicros),
        BigInt(intent.notionalLimitMicros),
        new Map(),
        distressedCtx,
      )
      expect(Result.isSuccess(res), intent.protection?._tag ?? intent.side).toBe(true)
    }
  })

  describe('authorizeFinalBrokerSubmit integration', () => {
    const makeRuntimeSetup = (input: {
      readonly auth: ReturnType<typeof makeAuthority>
      readonly policy?: typeof v8Policy | typeof v7Policy
      readonly intent: Intent
      readonly storedIntent?: Intent
      readonly account: Account
      readonly positions?: readonly Position[]
      readonly openOrders?: readonly Order[]
      readonly committedXenonTripleRisk?: boolean
      readonly closeOnly?: boolean
    }) => {
      const policy = input.policy ?? v8Policy
      const positions = input.positions ?? []
      const openOrders = input.openOrders ?? []
      const riskContextCalls: (string | undefined)[] = []
      const storedIntent = { ...(input.storedIntent ?? input.intent), state: IntentState.IoStarted }
      const decision: RiskDecision = {
        schemaVersion: 'bayn.paper-risk-decision.v1',
        decisionId: storedIntent.riskDecisionId ?? '6'.repeat(64),
        inputHash: '7'.repeat(64),
        intentId: storedIntent.intentId,
        policyHash: storedIntent.policyHash,
        outcome: RiskOutcome.Approved,
        reasonCodes: [],
        decidedAt: activeAt,
        expiresAt: '2026-12-29T18:00:00.000Z',
      }
      const stored: StoredIntent = {
        intent: storedIntent,
        decision,
        stateVersion: 1,
        updatedAt: activeAt,
      }
      const brokerRead: BrokerReadShape = submissionProjectionFixture({
        account: Effect.succeed(readResult(input.account)),
        accountConfiguration: Effect.succeed(
          readResult({
            noShorting: false,
            shortingEnabled: true,
            observedAt: activeAt,
          } as never),
        ),
        assetBySymbol: (symbol) =>
          Effect.succeed(
            readResult({
              ...brokerAssetFixture(symbol, activeAt),
              equityShort: { marginable: true, shortable: true, easyToBorrow: true },
            }),
          ),
        positions: Effect.succeed(readResult(positions)),
        orders: () => Effect.succeed(readResult(openOrders)),
        orderById: () => Effect.die('unused'),
        orderByClientId: () => Effect.die('unused'),
        feeActivities: () => Effect.die('unused'),
        fillActivities: () => Effect.die('unused'),
        marketCalendar: () => Effect.die('unused'),
      })
      const deps: ExecutionProgramDependencies = {
        brokerStateCache: {
          record: () => Effect.void,
          invalidate: Effect.void,
          take: () => Effect.succeed(cachedBrokerStateFixture(input.account, positions, openOrders)),
        },
        verifyBrokerStateVersion: () => Effect.succeed(null),
        brokerRead,
        brokerMutation: {
          submit: () => Effect.die('unused'),
          cancel: () => Effect.die('unused'),
        },
        intentStore: {
          read: () => Effect.succeed(Option.some(stored)),
        } as unknown as ExecutionProgramDependencies['intentStore'],
        mutationStore: {
          authorizeSubmit: () => Effect.void,
        } as unknown as ExecutionProgramDependencies['mutationStore'],
        writerFence: { check: Effect.void, transaction: (effect) => effect },
        riskPolicy: policy,
        readFinalExecutionRiskContext: (_observedAt, committedTripleRiskIntentId) => {
          riskContextCalls.push(committedTripleRiskIntentId)
          return Effect.succeed({
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: input.account.lastEquityMicros,
            peakEquityMicros: input.account.lastEquityMicros,
            ...(input.committedXenonTripleRisk === undefined
              ? {}
              : { committedXenonTripleRisk: input.committedXenonTripleRisk }),
          })
        },
        persistedCapitalGrants: {
          lockForSubmit: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
        },
        currentUtcInstant: Effect.succeed(activeAt),
        entrySubmitExpiresAt: '2026-12-29T18:00:00.000Z',
        closeSubmitExpiresAt: '2026-12-29T18:00:00.000Z',
      }
      return { deps, riskContextCalls }
    }

    test('Sandbox v60 + V8 admits elevated 3x submit only when committedXenonTripleRisk=true and passes intentId to DB reader', async () => {
      const held = makeHeldBracketPair({
        symbol: 'NVDA',
        shares: 1000n,
        marketPriceMicros: 100_000_000n,
        stopLimitMicros: 95_000_000n, // $5,000 open risk = 500bp (> 375bp V7, < 1125bp V8)
        profitLimitMicros: 115_000_000n,
      })
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
        protection: {
          _tag: 'Bracket',
          profitLimitPriceMicros: '115000000',
          stopPriceMicros: '99500000',
          stopLimitPriceMicros: '99000000',
        },
      })
      let posts = 0
      const onSetup = makeRuntimeSetup({
        auth: makeAuthority(),
        intent,
        account: makeAccount(),
        positions: [held.position],
        openOrders: held.openOrders,
        committedXenonTripleRisk: true,
      })
      const onExit = await Effect.runPromiseExit(
        authorizeFinalBrokerSubmit(
          makeAuthority(),
          intent,
          Effect.sync(() => {
            posts += 1
          }),
          onSetup.deps,
        ),
      )
      expect(Exit.isSuccess(onExit)).toBe(true)
      expect(posts).toBe(1)
      expect(onSetup.riskContextCalls).toEqual([intent.intentId])

      for (const flagValue of [false, undefined] as const) {
        let deniedPosts = 0
        const offSetup = makeRuntimeSetup({
          auth: makeAuthority(),
          intent,
          account: makeAccount(),
          positions: [held.position],
          openOrders: held.openOrders,
          ...(flagValue === undefined ? {} : { committedXenonTripleRisk: flagValue }),
        })
        const offExit = await Effect.runPromiseExit(
          authorizeFinalBrokerSubmit(
            makeAuthority(),
            intent,
            Effect.sync(() => {
              deniedPosts += 1
            }),
            offSetup.deps,
          ),
        )
        expect(failureTag(offExit)).toBe('ProjectedEntryRiskExceeded')
        expect(deniedPosts).toBe(0)
        expect(offSetup.riskContextCalls).toEqual([intent.intentId])
      }
    })

    test('skips DB committed triple-risk lookup on closeOnly and non-v60 V7 submits', async () => {
      const heldLong = makePosition({
        symbol: 'NVDA',
        side: PositionSide.Long,
        quantityAtoms: '1000000000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '100000000000',
      })
      const closeIntent = makeBracketIntent({
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '1000000000000',
        limitPriceMicros: '99000000',
        notionalLimitMicros: '99000000000',
        protection: undefined,
      })
      const closeSetup = makeRuntimeSetup({
        auth: makeAuthority(),
        intent: closeIntent,
        account: makeAccount({ lastEquityMicros: '115000000000', buyingPowerMicros: '0' }),
        positions: [heldLong],
        committedXenonTripleRisk: false,
      })
      let closePosts = 0
      const closeExit = await Effect.runPromiseExit(
        authorizeFinalBrokerSubmit(
          makeAuthority(),
          closeIntent,
          Effect.sync(() => {
            closePosts += 1
          }),
          closeSetup.deps,
          undefined,
          true,
        ),
      )
      expect(Exit.isSuccess(closeExit)).toBe(true)
      expect(closePosts).toBe(1)
      expect(closeSetup.riskContextCalls).toEqual([undefined])

      const v59Intent = makeBracketIntent({
        policyHash: v7PolicyHash,
        quantityAtoms: '100000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '10000000000',
      })
      const v59Setup = makeRuntimeSetup({
        auth: makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
        policy: v7Policy,
        intent: v59Intent,
        account: makeAccount(),
      })
      const v59Exit = await Effect.runPromiseExit(
        authorizeFinalBrokerSubmit(
          makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
          v59Intent,
          Effect.void,
          v59Setup.deps,
        ),
      )
      expect(Exit.isSuccess(v59Exit)).toBe(true)
      expect(v59Setup.riskContextCalls).toEqual([undefined])
    })

    test('rejects Live + V8 and v59 + V8 immediately before broker IO', async () => {
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
      })
      for (const auth of [
        makeAuthority(BrokerEnvironment.Live, 'bayn.jev.protocol.v60'),
        makeAuthority(BrokerEnvironment.Sandbox, 'bayn.jev.protocol.v59'),
      ]) {
        const setup = makeRuntimeSetup({ auth, intent, account: makeAccount() })
        let posts = 0
        const exit = await Effect.runPromiseExit(
          authorizeFinalBrokerSubmit(
            auth,
            intent,
            Effect.sync(() => {
              posts += 1
            }),
            setup.deps,
          ),
        )
        expect(failureTag(exit)).toBe('ExecutionRiskPolicyInvalid')
        expect(posts).toBe(0)
        expect(setup.riskContextCalls).toEqual([])
      }
    })

    test('does not read or admit 3x when in-memory intent disagrees with startedIntent', async () => {
      const held = makeHeldBracketPair({
        symbol: 'NVDA',
        shares: 1000n,
        marketPriceMicros: 100_000_000n,
        stopLimitMicros: 95_000_000n, // $5,000 open risk = 500bp
        profitLimitMicros: 115_000_000n,
      })
      const intent = makeBracketIntent({
        quantityAtoms: '1000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '100000000',
      })
      const mismatchedStoredIntent = {
        ...intent,
        decisionHash: 'f'.repeat(64),
      }
      const setup = makeRuntimeSetup({
        auth: makeAuthority(),
        intent,
        storedIntent: mismatchedStoredIntent,
        account: makeAccount(),
        positions: [held.position],
        openOrders: held.openOrders,
        committedXenonTripleRisk: true,
      })
      let posts = 0
      const exit = await Effect.runPromiseExit(
        authorizeFinalBrokerSubmit(
          makeAuthority(),
          intent,
          Effect.sync(() => {
            posts += 1
          }),
          setup.deps,
        ),
      )
      expect(failureTag(exit)).toBe('ProjectedEntryRiskExceeded')
      expect(posts).toBe(0)
      expect(setup.riskContextCalls).toEqual([undefined])
    })
  })
})
