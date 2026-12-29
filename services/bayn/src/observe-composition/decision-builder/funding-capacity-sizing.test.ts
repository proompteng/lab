import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { AccountStatus as BrokerAccountStatus, type Account } from '../../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../../broker/identity'
import { atTestTime } from '../../effect-test-support'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
} from '../../execution/authority'
import { cachedBrokerStateFixture, nativeBrokerStateFixture } from '../../execution/broker-state-cache.fixture'
import {
  Authority,
  executionIntentSchemaVersion,
  IntentState,
  OrderSide,
  OrderType,
  TimeInForce,
  type Intent,
} from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { validateExecutionCapitalLimits } from '../../execution/mutation-authority'
import { canonicalHashV1Result } from '../../hash'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { checkProperty } from '../../testing/property-test-support'
import { planTargets, quoteBoundTargetPlannerInputSchemaVersion, TargetPlanStatus } from '../../target-planner/index'
import { constrainAllocationCapitalByBuyingPower, type FundingCapacityAllocationInput } from './funding-capacity-sizing'
import { buildMutationShadowCycleDecision } from './planning'
import {
  account,
  calendarRead,
  currentIntradayProtocol,
  currentIntradayRuntime,
  cycle,
  evaluatedAt,
  executionLifecycleFixture,
  generationHash,
  provideDecisionServices,
  reconciliationResult,
} from '../observe-composition-harness.test-support'

const precision = {
  quantityIncrementAtoms: '1000000',
  priceIncrementMicros: '10000',
  minimumBuyNotionalMicros: '1000000',
}

const makeReferencePrices = (
  bidPriceMicros: Readonly<Record<string, string>>,
  askPriceMicros: Readonly<Record<string, string>>,
  snapshotId = '1'.repeat(64),
  snapshotContentHash = '2'.repeat(64),
  signalDate = '2026-12-28',
  observedAt = '2026-12-28T15:30:00.000Z',
) => {
  const material = {
    schemaVersion: 'bayn.intraday-snapshot-reference-prices.v1' as const,
    signalDate,
    observedAt,
    snapshotId,
    snapshotContentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: { ...askPriceMicros },
    bidPriceMicros: { ...bidPriceMicros },
    askPriceMicros: { ...askPriceMicros },
  }
  return { ...material, contentHash: Result.getOrThrow(canonicalHashV1Result(material)) }
}

const makeBrokerAccount = (overrides: {
  readonly id: string
  readonly equityMicros: string
  readonly buyingPowerMicros: string
  readonly shortingEnabled?: boolean
  readonly observedAt?: string
}): Account => ({
  id: overrides.id,
  status: BrokerAccountStatus.Active,
  currency: account.currency,
  cashMicros: account.cashMicros,
  cryptoStatus: null,
  cryptoFeeTier: account.cryptoFeeTier,
  cashReportingQuantumMicros: '1',
  nonMarginableBuyingPowerMicros: null,
  lastEquityMicros: overrides.equityMicros,
  equityMicros: overrides.equityMicros,
  buyingPowerMicros: overrides.buyingPowerMicros,
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: overrides.observedAt ?? account.observedAt,
  ...(overrides.shortingEnabled === undefined ? {} : { shortingEnabled: overrides.shortingEnabled }),
})

const makeReconciledSeed = (overrides: {
  readonly id: string
  readonly equityMicros: string
  readonly buyingPowerMicros: string
  readonly shortingEnabled?: boolean
}) => {
  const seed = nativeBrokerStateFixture(cachedBrokerStateFixture(makeBrokerAccount(overrides), []))
  const stateHash = Result.getOrThrow(reconciledStateHash(seed.brokerState))
  return {
    ...seed,
    brokerState: {
      ...seed.brokerState,
      reconciliation: {
        ...seed.brokerState.reconciliation,
        expectedHash: stateHash,
        observedHash: stateHash,
      },
    },
  }
}

const makeBaseInput = (overrides: Partial<FundingCapacityAllocationInput> = {}): FundingCapacityAllocationInput => ({
  allocationCapitalMicros: 93_005_280_000n,
  availableBuyingPowerMicros: 200_000_000_000n,
  positions: [],
  planningTargetWeights: { QQQ: 0.33 },
  bidPriceMicros: { QQQ: '677100000' },
  askPriceMicros: { QQQ: '677130000' },
  maximumBuyQuantityAtoms: { QQQ: '1000000000000' },
  maximumSellQuantityAtoms: { QQQ: '1000000000000' },
  entryLimitSlippageBps: 0,
  precision,
  ...overrides,
})

describe('constrainAllocationCapitalByBuyingPower', () => {
  test('leaves allocation capital unchanged when funding fits or no opening exposure is required', () => {
    const base = makeBaseInput()
    expect(constrainAllocationCapitalByBuyingPower(base)).toEqual(Result.succeed(base.allocationCapitalMicros))

    // Zero or flat target weights.
    expect(
      constrainAllocationCapitalByBuyingPower(
        makeBaseInput({ planningTargetWeights: {}, availableBuyingPowerMicros: 0n }),
      ),
    ).toEqual(Result.succeed(93_005_280_000n))

    // Multi-leg long + short well within buying power.
    expect(
      constrainAllocationCapitalByBuyingPower(
        makeBaseInput({
          planningTargetWeights: { NVDA: 0.2, QQQ: -0.2 },
          bidPriceMicros: { NVDA: '140000000', QQQ: '677000000' },
          askPriceMicros: { NVDA: '140020000', QQQ: '677050000' },
          maximumBuyQuantityAtoms: { NVDA: '1000000000000', QQQ: '0' },
          maximumSellQuantityAtoms: { NVDA: '0', QQQ: '1000000000000' },
          availableBuyingPowerMicros: 100_000_000_000n,
        }),
      ),
    ).toEqual(Result.succeed(93_005_280_000n))

    // Pure close-only sale of an existing long position needs zero buying power.
    expect(
      constrainAllocationCapitalByBuyingPower(
        makeBaseInput({
          positions: [{ symbol: 'QQQ', quantityAtoms: '10000000000' }],
          planningTargetWeights: { QQQ: 0 },
          availableBuyingPowerMicros: 0n,
        }),
      ),
    ).toEqual(Result.succeed(93_005_280_000n))
  })

  test('scales whole-share buy entries to fit tight buying power on concurrent slot reuse', () => {
    // Desired at $93,005.28 * 0.33 = $30,691.74 -> 45 shares of QQQ ($30,470.85).
    // Tight remaining buying power: $20,000 -> fits floor(20000 / 677.13) = 29 shares ($19,636.77).
    const bpMicros = 20_000_000_000n
    const sized = constrainAllocationCapitalByBuyingPower(makeBaseInput({ availableBuyingPowerMicros: bpMicros }))
    expect(Result.isSuccess(sized)).toBe(true)
    const capital = Result.getOrThrow(sized)

    const seed = makeReconciledSeed({
      id: 'acct-test',
      equityMicros: '93005280000',
      buyingPowerMicros: bpMicros.toString(),
    })
    const observedAt = seed.brokerState.reconciliation.reconciledAt
    const signalDate = observedAt.slice(0, 10)
    const snapshotId = '1'.repeat(64)
    const snapshotContentHash = '2'.repeat(64)
    const plan = Result.getOrThrow(
      planTargets({
        schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
        strategyName: 'jev',
        cycleId: '3'.repeat(64),
        decisionHash: '4'.repeat(64),
        policyHash: '5'.repeat(64),
        accountId: seed.brokerState.account.accountId,
        signalDate,
        targetWeights: { QQQ: 0.33 },
        referencePrices: makeReferencePrices(
          { QQQ: '677100000' },
          { QQQ: '677130000' },
          snapshotId,
          snapshotContentHash,
          signalDate,
          observedAt,
        ),
        brokerState: seed.brokerState,
        precision,
        maximumInputAgeMs: 300_000,
        submissionCutoffAt: `${signalDate}T20:55:00.000Z`,
        observedAt,
        allocationCapitalMicros: capital.toString(),
        executionTerms: {
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          priceReference: 'verified-adverse-quote-boundary',
          snapshotId,
          snapshotContentHash,
          maximumBuyQuantityAtoms: { QQQ: '1000000000000' },
          maximumSellQuantityAtoms: { QQQ: '1000000000000' },
        },
      }),
    )
    expect(plan.status).toBe(TargetPlanStatus.Planned)
    expect(plan.intentTargets).toHaveLength(1)
    expect(BigInt(plan.intentTargets[0]!.quantityAtoms)).toBe(29_000_000_000n)
    expect(BigInt(plan.requiredReferenceBuyNotionalMicros) <= bpMicros).toBe(true)

    const brokerIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: seed.brokerState.account.accountId,
      }),
    )
    const grantStrategy = {
      name: 'jev',
      behaviorHash: '7'.repeat(64),
      parameterHash: '8'.repeat(64),
      parameterSchemaVersion: 'bayn.jev.protocol.v59',
    }
    const limits = {
      maxOrderNotionalMicros: '139358000000',
      maxPositionNotionalMicros: '139358000000',
      maxGrossNotionalMicros: '232264000000',
      maxDailyLossMicros: '4000000000',
      maxOpenOrders: 10,
    }
    const grant = Result.getOrThrow(
      makeCapitalGrantRecord({
        schemaVersion: 'bayn.capital-grant.v2',
        brokerIdentity,
        authorityGenerationHash: 'd'.repeat(64),
        strategy: grantStrategy,
        limits,
        validFrom: observedAt,
        validUntil: `${signalDate}T21:00:00.000Z`,
        issuedAt: observedAt,
        issuedBy: 'operator:test',
      }),
    )
    const constructed = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity,
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(grant),
        strategy: grantStrategy,
        observedAt,
      }),
    )
    if (constructed.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
    const authority = constructed
    const qty = BigInt(plan.intentTargets[0]!.quantityAtoms)
    const notional = (qty * 677_130_000n + 999_999_999n) / 1_000_000_000n
    const intent: Intent = {
      schemaVersion: executionIntentSchemaVersion,
      intentId: '6'.repeat(64),
      strategyName: 'jev',
      cycleId: '3'.repeat(64),
      decisionHash: '4'.repeat(64),
      policyHash: '5'.repeat(64),
      accountId: seed.brokerState.account.accountId,
      authorityGenerationHash: 'd'.repeat(64),
      clientOrderId: 'client-qqq-1',
      symbol: 'QQQ',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: qty.toString(),
      limitPriceMicros: '677130000',
      notionalLimitMicros: notional.toString(),
      state: IntentState.Planned,
      createdAt: observedAt,
    }
    const fence = validateExecutionCapitalLimits(
      authority,
      limits,
      intent,
      {
        account: makeBrokerAccount({
          id: seed.brokerState.account.accountId,
          equityMicros: '93005280000',
          buyingPowerMicros: bpMicros.toString(),
          observedAt,
        }),
        positions: [],
        openOrders: [],
      },
      notional,
      notional,
      new Map(),
      {
        closeOnly: false,
        maxBrokerStateAgeMs: 300_000,
        maxNetExposureMicros: '154873000000',
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: null,
        dayStartEquityMicros: '93005280000',
        peakEquityMicros: '93005280000',
        maxDrawdownMicros: '10000000000',
      },
    )
    expect(Result.isSuccess(fence)).toBe(true)
  })

  test('scales short entries cleanly under 150% Reg-T collateral budget', () => {
    // At $93,005.28 * 0.33 = $30,691.74 -> 219 shares of NVDA @ $140.00 -> notional $30,660 -> collateral $45,990.
    // Remaining BP = $21,000 -> max short notional $14,000 -> floor(14000 / 140) = 100 shares ($21,000 collateral).
    const bpMicros = 21_000_000_000n
    const sized = constrainAllocationCapitalByBuyingPower(
      makeBaseInput({
        planningTargetWeights: { NVDA: -0.33 },
        bidPriceMicros: { NVDA: '140000000' },
        askPriceMicros: { NVDA: '140020000' },
        maximumBuyQuantityAtoms: { NVDA: '0' },
        maximumSellQuantityAtoms: { NVDA: '1000000000000' },
        availableBuyingPowerMicros: bpMicros,
      }),
    )
    expect(Result.isSuccess(sized)).toBe(true)
    const capital = Result.getOrThrow(sized)

    const seed = makeReconciledSeed({
      id: 'acct-short',
      equityMicros: '93005280000',
      buyingPowerMicros: bpMicros.toString(),
      shortingEnabled: true,
    })
    const observedAt = seed.brokerState.reconciliation.reconciledAt
    const signalDate = observedAt.slice(0, 10)
    const snapshotId = '1'.repeat(64)
    const snapshotContentHash = '2'.repeat(64)
    const plan = Result.getOrThrow(
      planTargets({
        schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
        strategyName: 'jev',
        cycleId: '3'.repeat(64),
        decisionHash: '4'.repeat(64),
        policyHash: '5'.repeat(64),
        accountId: seed.brokerState.account.accountId,
        signalDate,
        targetWeights: { NVDA: -0.33 },
        referencePrices: makeReferencePrices(
          { NVDA: '140000000' },
          { NVDA: '140020000' },
          snapshotId,
          snapshotContentHash,
          signalDate,
          observedAt,
        ),
        brokerState: seed.brokerState,
        precision,
        maximumInputAgeMs: 300_000,
        submissionCutoffAt: `${signalDate}T20:55:00.000Z`,
        observedAt,
        allocationCapitalMicros: capital.toString(),
        executionTerms: {
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          priceReference: 'verified-adverse-quote-boundary',
          snapshotId,
          snapshotContentHash,
          maximumBuyQuantityAtoms: { NVDA: '0' },
          maximumSellQuantityAtoms: { NVDA: '1000000000000' },
          equityShortEntries: {
            NVDA: {
              schemaVersion: 'bayn.equity-short-eligibility.v1',
              accountId: seed.brokerState.account.accountId,
              symbol: 'NVDA',
              accountHash: 'a'.repeat(64),
              configurationHash: 'b'.repeat(64),
              assetHash: 'c'.repeat(64),
              accountObservedAt: observedAt,
              configurationObservedAt: observedAt,
              assetObservedAt: observedAt,
              accountActive: true,
              shortingEnabled: true,
              noShorting: false,
              assetActive: true,
              tradable: true,
              marginable: true,
              shortable: true,
              easyToBorrow: true,
            },
          },
        },
      }),
    )
    expect(plan.status).toBe(TargetPlanStatus.Planned)
    expect(BigInt(plan.intentTargets[0]!.quantityAtoms)).toBe(100_000_000_000n)
    expect(BigInt(plan.requiredShortCollateralMicros ?? '0')).toBeLessThanOrEqual(bpMicros)
  })

  test('accounts for positive entryLimitSlippageBps so executable buy limits do not trip BuyingPowerExceeded', () => {
    // 1 share @ ask $100.00, +100bp slippage -> executable limit $101.00.
    // BP = $100.50 fits reference ($100.00) but exceeds executable limit ($101.00).
    const bpMicros = 100_500_000n
    const singleTooTight = constrainAllocationCapitalByBuyingPower(
      makeBaseInput({
        allocationCapitalMicros: 1_000_000_000n,
        planningTargetWeights: { NVDA: 0.5 },
        bidPriceMicros: { NVDA: '99990000' },
        askPriceMicros: { NVDA: '100000000' },
        maximumBuyQuantityAtoms: { NVDA: '1000000000000' },
        maximumSellQuantityAtoms: { NVDA: '0' },
        entryLimitSlippageBps: 100,
        availableBuyingPowerMicros: bpMicros,
      }),
    )
    expect(singleTooTight).toEqual(Result.fail('Available buying power cannot fund a minimum whole-share entry'))

    // With BP = $203.00 and target 3 shares ($300 ref, $303 limit), scales cleanly to 2 shares ($202 limit <= $203 BP).
    const scaled = constrainAllocationCapitalByBuyingPower(
      makeBaseInput({
        allocationCapitalMicros: 600_000_000n,
        planningTargetWeights: { NVDA: 0.5 },
        bidPriceMicros: { NVDA: '99990000' },
        askPriceMicros: { NVDA: '100000000' },
        maximumBuyQuantityAtoms: { NVDA: '1000000000000' },
        maximumSellQuantityAtoms: { NVDA: '0' },
        entryLimitSlippageBps: 100,
        availableBuyingPowerMicros: 203_000_000n,
      }),
    )
    expect(Result.isSuccess(scaled)).toBe(true)
    const capital = Result.getOrThrow(scaled)
    const pricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: 'NVDA',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: 2_000_000_000n,
        referencePriceMicros: 100_000_000n,
        limitSlippageBps: 100n,
      }),
    )
    expect(pricing.expectedExecutionPriceMicros).toBe(101_000_000n)
    // Floor(capital * 0.5 / 100) must be exactly 2 whole shares.
    expect((capital * 500_000_000n) / (1_000_000_000n * 100_000_000n)).toBe(2n)
  })

  test('rejects zero, negative, below-minimum-buy-notional, and zero-share-short-collapse budgets', () => {
    expect(constrainAllocationCapitalByBuyingPower(makeBaseInput({ availableBuyingPowerMicros: 0n }))).toEqual(
      Result.fail('Available buying power cannot fund a minimum whole-share entry'),
    )
    expect(constrainAllocationCapitalByBuyingPower(makeBaseInput({ availableBuyingPowerMicros: -5_000_000n }))).toEqual(
      Result.fail('Available buying power cannot fund a minimum whole-share entry'),
    )
    expect(
      constrainAllocationCapitalByBuyingPower(
        makeBaseInput({
          availableBuyingPowerMicros: 500_000_000n, // < $677.13 for 1 share of QQQ
        }),
      ),
    ).toEqual(Result.fail('Available buying power cannot fund a minimum whole-share entry'))
    expect(
      constrainAllocationCapitalByBuyingPower(
        makeBaseInput({
          planningTargetWeights: { NVDA: 0.5 },
          bidPriceMicros: { NVDA: '990000' },
          askPriceMicros: { NVDA: '1000000' },
          maximumBuyQuantityAtoms: { NVDA: '1000000000000' },
          maximumSellQuantityAtoms: { NVDA: '0' },
          precision: { ...precision, minimumBuyNotionalMicros: '5000000' },
          availableBuyingPowerMicros: 4_000_000n, // fits 4 shares ($4) < $5 min buy notional
        }),
      ),
    ).toEqual(Result.fail('Available buying power cannot fund a minimum whole-share entry'))
    // Short leg that collapses to 0 shares when scaled down is rejected instead of dropped.
    expect(
      constrainAllocationCapitalByBuyingPower(
        makeBaseInput({
          planningTargetWeights: { NVDA: 0.5, QQQ: -0.1 },
          bidPriceMicros: { NVDA: '100000000', QQQ: '677000000' },
          askPriceMicros: { NVDA: '100010000', QQQ: '677100000' },
          maximumBuyQuantityAtoms: { NVDA: '1000000000000', QQQ: '0' },
          maximumSellQuantityAtoms: { NVDA: '0', QQQ: '1000000000000' },
          availableBuyingPowerMicros: 500_000_000n,
        }),
      ),
    ).toEqual(Result.fail('Available buying power cannot fund a minimum whole-share entry'))
  })

  test('covering an existing short position consumes zero buy buying power', () => {
    const sized = constrainAllocationCapitalByBuyingPower(
      makeBaseInput({
        positions: [{ symbol: 'NVDA', quantityAtoms: '-10000000000' }],
        planningTargetWeights: { NVDA: 0 },
        bidPriceMicros: { NVDA: '140000000' },
        askPriceMicros: { NVDA: '140020000' },
        availableBuyingPowerMicros: 0n,
      }),
    )
    expect(sized).toEqual(Result.succeed(93_005_280_000n))
  })

  test('does not block a reducing long leg when an entry buy ceiling is below ask', () => {
    const sized = constrainAllocationCapitalByBuyingPower(
      makeBaseInput({
        allocationCapitalMicros: 100_000_000_000n,
        availableBuyingPowerMicros: 0n,
        positions: [{ symbol: 'QQQ', quantityAtoms: '100000000000' }], // 100 shares held
        planningTargetWeights: { QQQ: 0.33 }, // ~48 shares target -> reducing sell
        bidPriceMicros: { QQQ: '677100000' },
        askPriceMicros: { QQQ: '677130000' },
        buyCeilings: { QQQ: 600_000_000n }, // below ask; must not be evaluated for a reducing leg
      }),
    )
    expect(sized).toEqual(Result.succeed(100_000_000_000n))
  })

  test('property: constrained capital always funds every leg within available buying power at reference and limit prices', () => {
    checkProperty(
      'funding-capacity-sizing-within-buying-power',
      fc.property(
        fc.integer({ min: 5_000, max: 150_000 }), // equity USD
        fc.integer({ min: 0, max: 200_000 }), // buying power USD
        fc.integer({ min: 20, max: 700 }), // NVDA price USD
        fc.integer({ min: 10, max: 100 }), // weight pct
        fc.integer({ min: 0, max: 100 }), // slippage bps
        fc.boolean(), // short?
        (equityUsd, bpUsd, priceUsd, weightPct, slippageBps, isShort) => {
          const equity = BigInt(equityUsd) * 1_000_000n
          const bp = BigInt(bpUsd) * 1_000_000n
          const bid = BigInt(priceUsd) * 1_000_000n
          const ask = bid + 20_000n
          const absWeight = weightPct / 100
          const weight = isShort ? -absWeight : absWeight
          const res = constrainAllocationCapitalByBuyingPower({
            allocationCapitalMicros: equity,
            availableBuyingPowerMicros: bp,
            positions: [],
            planningTargetWeights: { NVDA: weight },
            bidPriceMicros: { NVDA: bid.toString() },
            askPriceMicros: { NVDA: ask.toString() },
            maximumBuyQuantityAtoms: { NVDA: isShort ? '0' : '1000000000000000' },
            maximumSellQuantityAtoms: { NVDA: isShort ? '1000000000000000' : '0' },
            entryLimitSlippageBps: slippageBps,
            precision,
          })
          if (Result.isFailure(res)) return
          const cap = res.success
          expect(cap > 0n && cap <= equity).toBe(true)
          const refPrice = isShort ? bid : ask
          const shares = (cap * BigInt(Math.round(absWeight * 1_000_000_000))) / (1_000_000_000n * refPrice)
          const refNotional = shares * refPrice
          const refRequired = isShort ? (refNotional * 3n + 1n) / 2n : refNotional
          expect(refRequired <= bp).toBe(true)
          const pricing = Result.getOrThrow(
            deriveExecutionIntentPricing({
              symbol: 'NVDA',
              side: isShort ? OrderSide.Sell : OrderSide.Buy,
              orderType: OrderType.Limit,
              timeInForce: TimeInForce.Day,
              quantityAtoms: shares * 1_000_000_000n,
              referencePriceMicros: refPrice,
              limitSlippageBps: BigInt(slippageBps),
            }),
          )
          const limitNotional = shares * pricing.expectedExecutionPriceMicros
          const limitRequired = isShort ? (limitNotional * 3n + 1n) / 2n : limitNotional
          expect(limitRequired <= bp).toBe(true)
        },
      ),
    )
  })
})

describe('buildMutationShadowCycleDecision end-to-end buying-power alignment', () => {
  test('plans an eligible order without InsufficientBuyingPower when BP is tighter than equity', async () => {
    const fixture = await executionLifecycleFixture()
    const baseRecon = reconciliationResult(generationHash, Authority.Execution)
    const tightBp = '12000000000' // $12,000 BP on a $100,000 equity account
    const tightBrokerState = {
      ...baseRecon.brokerState,
      account: {
        ...baseRecon.brokerState.account,
        buyingPowerMicros: tightBp,
      },
    }
    const tightHash = Result.getOrThrow(reconciledStateHash(tightBrokerState))
    const tightRecon = {
      ...baseRecon,
      brokerState: {
        ...tightBrokerState,
        reconciliation: {
          ...tightBrokerState.reconciliation,
          expectedHash: tightHash,
          observedHash: tightHash,
        },
      },
    }
    const result = await Effect.runPromise(
      Effect.result(
        atTestTime(Date.parse(evaluatedAt), () =>
          buildMutationShadowCycleDecision({
            authorityGenerationHash: generationHash,
            cycle: { ...cycle, identity: fixture.boundCycle.identity },
            executionModel: currentIntradayProtocol.executionModel,
            policy: fixture.policy,
            reconcile: Effect.succeed(tightRecon),
            strategy: currentIntradayRuntime,
            intradayMarketData: fixture.input.intradayMarketData,
          }),
        ),
      ).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
    )
    expect(Result.isSuccess(result)).toBe(true)
    const doc = Result.getOrThrow(result)
    expect(doc.targetPlan.status).toBe(TargetPlanStatus.Planned)
    expect(doc.targetPlan.reason).toBeNull()
    expect(doc.targetPlan.intentTargets.length).toBeGreaterThan(0)
    expect(BigInt(doc.targetPlan.requiredReferenceBuyNotionalMicros)).toBeLessThanOrEqual(BigInt(tightBp))
  })

  test('validates trade-anchored zero-slippage capital is not shaved by policy maxAdverseSlippageBps', () => {
    // At maxOrderNotional=$139,358, weight=1.5:
    //   100bp slippage -> floor(139358 / 1.01) / 1.5 = $91,985.47 (shaves ~$920!)
    //   0bp slippage   -> 139358 / 1.5 = $92,905.33 (preserves full cap)
    const input = makeBaseInput({
      allocationCapitalMicros: 93_005_280_000n,
      availableBuyingPowerMicros: 200_000_000_000n,
      planningTargetWeights: { QQQ: 1.5 },
      maximumSymbolWeight: 1.5,
      entryLimitSlippageBps: 0,
    })
    expect(constrainAllocationCapitalByBuyingPower(input)).toEqual(Result.succeed(93_005_280_000n))
  })
})
