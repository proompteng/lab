import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import {
  AccountStatus,
  Authority,
  IntentSchema,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  TimeInForce,
  type Intent,
} from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { candidateJevProtocolV59Document, candidateJevProtocolV59Identity, jevBehaviorHash } from '../jev/protocol'
import { jevProtocolRegistry, type JevProtocolDescriptor } from '../jev/protocol-registry'
import { reconciledStateHash } from '../reconciliation/broker-model'
import {
  BrokerMode,
  PolicySchema,
  Reason,
  StateSchema,
  V8LeveragedPaperRiskPolicySchema,
  evaluate,
  type Policy,
  type State,
} from '../risk'
import { strictParseOptions } from '../schemas'
import { activeStrategyName, makeJevStrategyRuntime, type StrategyRuntime } from '../strategy'
import { withProviderSessions } from '../testing/market-calendar-fixture'
import { fixtureProtocol, fixtureRuntime, provenance } from '../testing/runtime-fixtures'
import {
  approvedExecutionRiskPolicyHashes,
  makeBuildContractRiskPolicy,
  makeBuildContractRiskPolicyForEnvelope,
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  makeV8PaperExecutionRiskPolicy,
  resolveExecutionRiskPolicy,
  strategyExecutionRiskPolicy,
  strategyExecutionRiskPolicyForDescriptor,
} from './risk-policy'

const accountId = 'paper-account-1'
const hash = (char: string) => char.repeat(64)
const observedAt = '2026-07-21T19:29:50.000Z'
const evaluatedAt = '2026-07-21T19:30:00.000Z'

const rehashExecutionSession = (material: Record<string, unknown>) => ({
  ...material,
  bindingHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const makeV59Runtime = () =>
  makeJevStrategyRuntime(
    candidateJevProtocolV59Document,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...provenance,
        strategy: {
          name: activeStrategyName,
          behaviorHash: jevBehaviorHash,
          parameterHash: candidateJevProtocolV59Identity.parameterHash,
          parameterSchemaVersion: candidateJevProtocolV59Document.schemaVersion,
        },
      }),
    ),
  )

const makeScenario = (input: {
  readonly policy: Policy
  readonly symbol?: string
  readonly positions?: ReadonlyArray<{
    readonly symbol: string
    readonly quantityAtoms: string
    readonly marketValueMicros: string
    readonly costBasisMicros?: string
    readonly priceMicros?: string
  }>
  readonly orderNotionalMicros: bigint
  readonly referencePriceMicros?: bigint
  readonly equityMicros?: bigint
  readonly dayStartEquityMicros?: bigint
  readonly peakEquityMicros?: bigint
  readonly dailyLossMicros?: bigint
  readonly drawdownMicros?: bigint
  readonly buyingPowerMicros?: bigint
}) => {
  const symbol = input.symbol ?? 'NVDA'
  const referencePriceMicros = input.referencePriceMicros ?? 100_000_000n
  const orderQuantityAtoms = (input.orderNotionalMicros * 1_000_000_000n) / referencePriceMicros
  const dailyLossMicros = input.dailyLossMicros ?? 0n
  const drawdownMicros = input.drawdownMicros ?? dailyLossMicros
  const equityMicros = input.equityMicros ?? 92_905_770_000n
  const dayStartEquityMicros = input.dayStartEquityMicros ?? equityMicros + dailyLossMicros
  const peakEquityMicros = input.peakEquityMicros ?? equityMicros + drawdownMicros
  const buyingPowerMicros = input.buyingPowerMicros ?? 400_000_000_000n

  const account = {
    schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD' as const,
    cashMicros: equityMicros.toString(),
    equityMicros: equityMicros.toString(),
    buyingPowerMicros: buyingPowerMicros.toString(),
    observedAt,
  }

  const positions = (input.positions ?? []).map((position) => ({
    schemaVersion: 'bayn.position.v2' as const,
    accountId,
    symbol: position.symbol,
    quantityAtoms: position.quantityAtoms,
    averageEntryPriceMicros: position.priceMicros ?? '100000000',
    costBasisMicros: position.costBasisMicros ?? position.marketValueMicros,
    marketPriceMicros: position.priceMicros ?? '100000000',
    marketValueMicros: position.marketValueMicros,
    unrealizedPnlMicros: '0',
    observedAt,
  }))

  const orders = [] as const
  const accountingHash = hash('a')
  const reconciledStateHashValue = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders,
      ordersObservedAt: observedAt,
      accountingHash,
    }),
  )
  const calendar = withProviderSessions({
    schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
    source: 'alpaca-v2-calendar' as const,
    requestedRange: { start: '2026-07-21' as const, end: '2026-07-31' as const },
    timeZone: 'UTC' as const,
    sessions: [
      {
        date: '2026-07-21' as const,
        openAt: '2026-07-21T13:30:00.000Z',
        closeAt: '2026-07-21T20:00:00.000Z',
      },
    ],
  })
  const executionSession = rehashExecutionSession({
    schemaVersion: 'bayn.execution-session-binding.v3',
    planningBrokerState: { observedAt, contentHash: reconciledStateHashValue },
    calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
    executionSession: calendar.sessions[0],
    submissionOpenAt: observedAt,
    submissionCutoffAt: '2026-07-21T19:55:00.000Z',
    decisionAfterOpenMs: Date.parse(observedAt) - Date.parse('2026-07-21T13:30:00.000Z'),
    submissionCutoffAfterOpenMs: Date.parse('2026-07-21T19:55:00.000Z') - Date.parse('2026-07-21T13:30:00.000Z'),
  })

  const state: State = Schema.decodeUnknownSync(StateSchema, strictParseOptions)({
    schemaVersion: 'bayn.paper-risk-state.v2',
    brokerMode: BrokerMode.Execution,
    account,
    positions,
    positionsObservedAt: observedAt,
    orders,
    ordersObservedAt: observedAt,
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1',
      reconciliationId: hash('1'),
      accountId,
      expectedHash: reconciledStateHashValue,
      observedHash: reconciledStateHashValue,
      contentHash: hash('3'),
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: observedAt,
    },
    authority: {
      schemaVersion: 'bayn.paper-authority.v1',
      generationHash: hash('4'),
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: observedAt,
    },
    authorityObservedAt: observedAt,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: '0',
    dayStartEquityMicros: dayStartEquityMicros.toString(),
    peakEquityMicros: peakEquityMicros.toString(),
    accountingHash,
    marketDataSymbol: symbol,
    marketDataHash: hash('5'),
    executionMarketDataHash: hash('5'),
    referencePriceMicros: referencePriceMicros.toString(),
    expectedExecutionPriceMicros: referencePriceMicros.toString(),
    marketDataObservedAt: observedAt,
    executionSession,
    reservedBuyingPowerMicros: '0',
    evaluatedAt,
  })

  const intentMaterial = {
    schemaVersion: 'bayn.execution-intent.v5' as const,
    intentId: hash('6'),
    authorityGenerationHash: hash('4'),
    strategyName: 'jev',
    cycleId: hash('7'),
    decisionHash: hash('8'),
    policyHash: Result.getOrThrow(canonicalHashV1Result(input.policy)),
    accountId,
    clientOrderId: 'v8-risk-test-order-1',
    symbol,
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: orderQuantityAtoms.toString(),
    notionalLimitMicros: input.orderNotionalMicros.toString(),
    limitPriceMicros: referencePriceMicros.toString(),
    state: IntentState.Planned,
    createdAt: '2026-07-21T19:29:52.000Z',
  }
  const intent: Intent = Schema.decodeUnknownSync(IntentSchema, strictParseOptions)(intentMaterial)

  return { intent, state, policy: input.policy }
}

describe('V8 sandbox paper execution risk policy', () => {
  test('decodes V8LeveragedPaperRiskPolicySchema strictly and rejects invalid variants', () => {
    const policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, ['QQQ', 'NVDA', 'SMH']))
    expect(policy).toEqual({
      schemaVersion: 'bayn.execution-risk-policy.v8',
      accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: ['NVDA', 'QQQ', 'SMH'],
      allowedOrderTypes: [OrderType.Limit, OrderType.StopLimit],
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.GoodUntilCanceled, TimeInForce.ImmediateOrCancel],
      maxOrderNotionalMicros: '139358000000',
      maxSymbolExposureMicros: '139358000000',
      maxGrossExposureMicros: '278717000000',
      maxNetExposureMicros: '278717000000',
      maxDailyTradedNotionalMicros: null,
      maxDailyLossMicros: '12000000000',
      maxDrawdownMicros: '16867370000',
      maxIntentAgeMs: 300_000,
      maxBrokerStateAgeMs: 300_000,
      maxMarketDataAgeMs: 300_000,
      maxAdverseSlippageBps: 25,
      maxOpenOrders: 3,
      decisionTtlMs: 300_000,
    })

    expect(
      Result.isSuccess(Schema.decodeUnknownResult(V8LeveragedPaperRiskPolicySchema, strictParseOptions)(policy)),
    ).toBe(true)
    expect(Schema.decodeUnknownSync(PolicySchema, strictParseOptions)(policy)).toEqual(policy)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(PolicySchema, strictParseOptions)({
          ...policy,
          maxDailyTradedNotionalMicros: '200000000000',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(V8LeveragedPaperRiskPolicySchema, strictParseOptions)({
          ...policy,
          schemaVersion: 'bayn.execution-risk-policy.v7',
        }),
      ),
    ).toBe(true)
    const { maxDrawdownMicros: _omitted, ...missingField } = policy
    expect(Result.isFailure(Schema.decodeUnknownResult(PolicySchema, strictParseOptions)(missingField))).toBe(true)
  })

  test('risk engine approves real-valuation 3x NVDA/SMH/QQQ snapshot under V8 where V7 blocks, and enforces exact V8 ceilings', () => {
    const symbols = ['NVDA', 'QQQ', 'SMH'] as const
    const v7 = Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, symbols))
    const v8 = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, symbols))

    // Official peakEquityQuery = $100,080.975, last settled opening equity = $93,514.66.
    // Incurred drawdown = $6,566.315; V7 remaining headroom = $3,433.685; V8 remaining = 3 * $3,433.685 = $10,301.055.
    // Existing: QQQ $135,000.00 + SMH $23,388.09 = $158,388.09. New BUY NVDA $108,000.00 -> total $266,388.09 gross & net.
    const peakEquityMicros = 100_080_975_000n
    const openingEquityMicros = 93_514_660_000n
    const remainingBuyingPowerMicros = 215_670_550_000n
    const basePositions = [
      { symbol: 'QQQ', quantityAtoms: '1350000000000', marketValueMicros: '135000000000' },
      { symbol: 'SMH', quantityAtoms: '233880900000', marketValueMicros: '23388090000' },
    ]

    // 1) At opening equity ($93,514.66, dd=$6,566.315): V7 blocks gross+net; V8 approves.
    const v7OpenEval = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v7,
          symbol: 'NVDA',
          positions: basePositions,
          orderNotionalMicros: 108_000_000_000n,
          equityMicros: openingEquityMicros,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
          buyingPowerMicros: remainingBuyingPowerMicros,
        }),
      ),
    )
    expect(v7OpenEval.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(v7OpenEval.decision.reasonCodes).toEqual([Reason.GrossExposureExceeded, Reason.NetExposureExceeded])

    const v8OpenEval = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'NVDA',
          positions: basePositions,
          orderNotionalMicros: 108_000_000_000n,
          equityMicros: openingEquityMicros,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
          buyingPowerMicros: remainingBuyingPowerMicros,
        }),
      ),
    )
    expect(v8OpenEval.decision.outcome).toBe(RiskOutcome.Approved)
    expect(v8OpenEval.decision.reasonCodes).toEqual([])

    // 2) Buying power guard stays strict under V8.
    const v8InsufficientBp = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'NVDA',
          positions: basePositions,
          orderNotionalMicros: 108_000_000_000n,
          equityMicros: openingEquityMicros,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
          buyingPowerMicros: 107_999_999_999n,
        }),
      ),
    )
    expect(v8InsufficientBp.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(v8InsufficientBp.decision.reasonCodes).toEqual([Reason.BuyingPowerExceeded])

    // 3) After $4,555.47 planned risk ($88,959.19 equity, daily loss $4,555.47, dd $11,121.785):
    // V7 blocks ALL FOUR caps; V8 approves.
    const afterRiskEquityMicros = openingEquityMicros - 4_555_470_000n
    const v7Eval = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v7,
          symbol: 'NVDA',
          positions: basePositions,
          orderNotionalMicros: 108_000_000_000n,
          equityMicros: afterRiskEquityMicros,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
          buyingPowerMicros: remainingBuyingPowerMicros,
        }),
      ),
    )
    expect(v7Eval.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(v7Eval.decision.reasonCodes).toEqual([
      Reason.GrossExposureExceeded,
      Reason.NetExposureExceeded,
      Reason.DailyLossExceeded,
      Reason.DrawdownExceeded,
    ])

    const v8Eval = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'NVDA',
          positions: basePositions,
          orderNotionalMicros: 108_000_000_000n,
          equityMicros: afterRiskEquityMicros,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
          buyingPowerMicros: remainingBuyingPowerMicros,
        }),
      ),
    )
    expect(v8Eval.decision.outcome).toBe(RiskOutcome.Approved)
    expect(v8Eval.decision.reasonCodes).toEqual([])

    // Exact gross/net ceiling: $278,717 passes; $278,717.000001 blocks both gross and net.
    const atGrossNetCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'NVDA',
          positions: [
            { symbol: 'QQQ', quantityAtoms: '1393580000000', marketValueMicros: '139358000000' },
            { symbol: 'SMH', quantityAtoms: '1000000000000', marketValueMicros: '100000000000' },
          ],
          orderNotionalMicros: 39_359_000_000n,
        }),
      ),
    )
    expect(atGrossNetCap.decision.outcome).toBe(RiskOutcome.Approved)

    const overGrossNetCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'NVDA',
          positions: [
            { symbol: 'QQQ', quantityAtoms: '1393580000000', marketValueMicros: '139358000000' },
            { symbol: 'SMH', quantityAtoms: '1000000000000', marketValueMicros: '100000000000' },
          ],
          orderNotionalMicros: 39_359_000_001n,
          referencePriceMicros: 1_000_000n,
        }),
      ),
    )
    expect(overGrossNetCap.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(overGrossNetCap.decision.reasonCodes).toEqual([Reason.GrossExposureExceeded, Reason.NetExposureExceeded])

    // Exact order/symbol ceiling: $139,358 passes; $139,358.000001 blocks both order and symbol.
    const atSymbolCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'QQQ',
          orderNotionalMicros: 139_358_000_000n,
        }),
      ),
    )
    expect(atSymbolCap.decision.outcome).toBe(RiskOutcome.Approved)

    const overSymbolCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          symbol: 'QQQ',
          orderNotionalMicros: 139_358_000_001n,
          referencePriceMicros: 1_000_000n,
        }),
      ),
    )
    expect(overSymbolCap.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(overSymbolCap.decision.reasonCodes).toEqual([Reason.OrderNotionalExceeded, Reason.SymbolExposureExceeded])

    // Exact daily loss ceiling: $12,000 passes; $12,000.000001 blocks daily loss alone.
    const atDailyLossCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          orderNotionalMicros: 10_000_000_000n,
          dailyLossMicros: 12_000_000_000n,
          drawdownMicros: 12_000_000_000n,
        }),
      ),
    )
    expect(atDailyLossCap.decision.outcome).toBe(RiskOutcome.Approved)

    const overDailyLossCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          orderNotionalMicros: 10_000_000_000n,
          dailyLossMicros: 12_000_000_001n,
          drawdownMicros: 12_000_000_000n,
        }),
      ),
    )
    expect(overDailyLossCap.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(overDailyLossCap.decision.reasonCodes).toEqual([Reason.DailyLossExceeded])

    // Exact drawdown ceiling: $16,867.37 from $100,080.975 peak (equity $83,213.605, daily loss $10,301.055) passes;
    // $16,867.370001 blocks drawdown alone.
    const atDrawdownCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          orderNotionalMicros: 10_000_000_000n,
          equityMicros: peakEquityMicros - 16_867_370_000n,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
        }),
      ),
    )
    expect(atDrawdownCap.decision.outcome).toBe(RiskOutcome.Approved)

    const overDrawdownCap = Result.getOrThrow(
      evaluate(
        makeScenario({
          policy: v8,
          orderNotionalMicros: 10_000_000_000n,
          equityMicros: peakEquityMicros - 16_867_370_001n,
          dayStartEquityMicros: openingEquityMicros,
          peakEquityMicros,
        }),
      ),
    )
    expect(overDrawdownCap.decision.outcome).toBe(RiskOutcome.Blocked)
    expect(overDrawdownCap.decision.reasonCodes).toEqual([Reason.DrawdownExceeded])
  })

  test('enforces strict off/on protocol selection, live rejection, no mixing, and no blind trusted hash', () => {
    const v59Runtime = makeV59Runtime()
    const universe = candidateJevProtocolV59Document.universe
    const v4Live = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Live))
    const v4LiveHash = Result.getOrThrow(canonicalHashV1Result(v4Live))
    const v6Paper = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox))
    const v6PaperHash = Result.getOrThrow(canonicalHashV1Result(v6Paper))
    const v6Etf = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox, true))
    const v6EtfHash = Result.getOrThrow(canonicalHashV1Result(v6Etf))
    const v7 = Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, universe))
    const v7Hash = Result.getOrThrow(canonicalHashV1Result(v7))
    const v8 = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, universe))
    const v8Hash = Result.getOrThrow(canonicalHashV1Result(v8))
    const v8BuildHash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(makeBuildContractRiskPolicyForEnvelope(universe, 'v8'))),
    )
    const v8ForeignHash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(makeV8PaperExecutionRiskPolicy('foreign-account', universe))),
    )

    // Active v59 stays on V7 and rejects V8 and Live.
    expect(Result.getOrThrow(strategyExecutionRiskPolicy(accountId, v59Runtime, BrokerEnvironment.Sandbox)).schemaVersion).toBe(
      'bayn.execution-risk-policy.v7',
    )
    expect(
      Result.getOrThrow(strategyExecutionRiskPolicy(accountId, v59Runtime, BrokerEnvironment.Sandbox, v7Hash))
        .schemaVersion,
    ).toBe('bayn.execution-risk-policy.v7')
    expect(Result.isFailure(strategyExecutionRiskPolicy(accountId, v59Runtime, BrokerEnvironment.Sandbox, v8Hash))).toBe(
      true,
    )
    for (const candidateHash of [undefined, v7Hash, v8Hash]) {
      expect(
        Result.isFailure(strategyExecutionRiskPolicy(accountId, v59Runtime, BrokerEnvironment.Live, candidateHash)),
      ).toBe(true)
    }

    // Legacy v40 runtime retains v4/v5/v6/v7 replay and rejects V8 in Sandbox and Live.
    const legacyUniverse = fixtureProtocol.universe
    const legacyV8Hash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, legacyUniverse))),
    )
    const legacyV7Hash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, legacyUniverse))),
    )
    expect(Result.getOrThrow(strategyExecutionRiskPolicy(accountId, fixtureRuntime, BrokerEnvironment.Live)).schemaVersion).toBe(
      'bayn.execution-risk-policy.v4',
    )
    expect(
      Result.getOrThrow(strategyExecutionRiskPolicy(accountId, fixtureRuntime, BrokerEnvironment.Sandbox, legacyV7Hash))
        .schemaVersion,
    ).toBe('bayn.execution-risk-policy.v7')
    expect(
      Result.isFailure(strategyExecutionRiskPolicy(accountId, fixtureRuntime, BrokerEnvironment.Sandbox, legacyV8Hash)),
    ).toBe(true)
    expect(
      Result.isFailure(strategyExecutionRiskPolicy(accountId, fixtureRuntime, BrokerEnvironment.Live, legacyV8Hash)),
    ).toBe(true)

    // Synthetic V8 descriptors (both xenon: true and xenon: false) select V8 exclusively.
    const v59Descriptor = jevProtocolRegistry['bayn.jev.protocol.v59']
    for (const xenon of [true, false]) {
      const v8Descriptor: JevProtocolDescriptor = {
        ...v59Descriptor,
        sandboxOnly: true,
        executionRiskEnvelope: 'v8',
        capabilities: { ...v59Descriptor.capabilities, xenon },
      }
      expect(
        Result.getOrThrow(
          strategyExecutionRiskPolicyForDescriptor(accountId, universe, v8Descriptor, BrokerEnvironment.Sandbox),
        ).schemaVersion,
      ).toBe('bayn.execution-risk-policy.v8')
      expect(
        Result.getOrThrow(
          strategyExecutionRiskPolicyForDescriptor(
            accountId,
            universe,
            v8Descriptor,
            BrokerEnvironment.Sandbox,
            v8Hash,
          ),
        ),
      ).toEqual(v8)
      for (const rejectedHash of [v7Hash, v6PaperHash, v6EtfHash, v4LiveHash, v8BuildHash, v8ForeignHash, hash('f')]) {
        expect(
          Result.isFailure(
            strategyExecutionRiskPolicyForDescriptor(
              accountId,
              universe,
              v8Descriptor,
              BrokerEnvironment.Sandbox,
              rejectedHash,
            ),
          ),
        ).toBe(true)
      }
      for (const liveHash of [undefined, v8Hash, v4LiveHash]) {
        expect(
          Result.isFailure(
            strategyExecutionRiskPolicyForDescriptor(
              accountId,
              universe,
              v8Descriptor,
              BrokerEnvironment.Live,
              liveHash,
            ),
          ),
        ).toBe(true)
      }
    }

    // Misconfigured V8 descriptor without sandboxOnly fails closed in both Sandbox and Live.
    const unsafeDescriptor: JevProtocolDescriptor = {
      ...v59Descriptor,
      sandboxOnly: false,
      executionRiskEnvelope: 'v8',
    }
    expect(
      Result.isFailure(
        strategyExecutionRiskPolicyForDescriptor(accountId, universe, unsafeDescriptor, BrokerEnvironment.Sandbox),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        strategyExecutionRiskPolicyForDescriptor(accountId, universe, unsafeDescriptor, BrokerEnvironment.Live),
      ),
    ).toBe(true)

    // Direct resolveExecutionRiskPolicy enforces explicit envelope discriminator.
    expect(Result.isFailure(resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox, v8Hash))).toBe(true)
    expect(
      Result.isFailure(resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox, v8Hash, true, 'v7')),
    ).toBe(true)
    expect(
      Result.isFailure(resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox, v7Hash, true, 'v8')),
    ).toBe(true)
    expect(
      Result.isFailure(resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Live, undefined, true, 'v8')),
    ).toBe(true)
    expect(
      Result.isFailure(resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Live, v8Hash, true, 'v8')),
    ).toBe(true)
    expect(
      Result.getOrThrow(resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox, v8Hash, true, 'v8')),
    ).toEqual(v8)
    expect(
      Result.getOrThrow(
        resolveExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox, undefined, true, 'v8'),
      ),
    ).toEqual(v8)
  })

  test('build contract helpers preserve V7 hash for v59 and compute distinct V8 hash, and approved hashes include V8', () => {
    const universe = candidateJevProtocolV59Document.universe
    const v7Contract = Result.getOrThrow(makeBuildContractRiskPolicy(universe, candidateJevProtocolV59Document))
    const v7DefaultContract = Result.getOrThrow(makeBuildContractRiskPolicy(universe))
    const v8Contract = Result.getOrThrow(makeBuildContractRiskPolicyForEnvelope(universe, 'v8'))

    const v7Hash = Result.getOrThrow(canonicalHashV1Result(v7Contract))
    const v8Hash = Result.getOrThrow(canonicalHashV1Result(v8Contract))
    expect(v7Contract.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    expect(v7DefaultContract).toEqual(v7Contract)
    expect(v7Hash).toBe('c073e713f357c757a4cbaf86e85a04d9a3473dabf7cb46b6e1465f41c03d198a')
    expect(v8Contract.schemaVersion).toBe('bayn.execution-risk-policy.v8')
    expect(v8Contract.accountId).toBe('build-contract')
    expect(v8Hash).not.toBe(v7Hash)

    const approved = Result.getOrThrow(approvedExecutionRiskPolicyHashes(accountId, universe))
    const accountV8Hash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, universe))),
    )
    const accountV7Hash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, universe))),
    )
    expect(approved).toContain(accountV8Hash)
    expect(approved).toContain(accountV7Hash)

    // bayn.jev.protocol.v60 selects V8 for build contract and Sandbox runtime, rejects Live and old V7 hash.
    const v60Contract = Result.getOrThrow(makeBuildContractRiskPolicy(universe, { schemaVersion: 'bayn.jev.protocol.v60' }))
    expect(v60Contract).toEqual(v8Contract)
    expect(
      Result.getOrThrow(
        strategyExecutionRiskPolicyForDescriptor(
          accountId,
          universe,
          undefined,
          BrokerEnvironment.Sandbox,
          undefined,
          'bayn.jev.protocol.v60',
        ),
      ).schemaVersion,
    ).toBe('bayn.execution-risk-policy.v8')
    expect(
      Result.getOrThrow(
        strategyExecutionRiskPolicyForDescriptor(
          accountId,
          universe,
          undefined,
          BrokerEnvironment.Sandbox,
          accountV8Hash,
          'bayn.jev.protocol.v60',
        ),
      ).schemaVersion,
    ).toBe('bayn.execution-risk-policy.v8')
    for (const rejectedHash of [accountV7Hash, v8Hash, hash('f')]) {
      expect(
        Result.isFailure(
          strategyExecutionRiskPolicyForDescriptor(
            accountId,
            universe,
            undefined,
            BrokerEnvironment.Sandbox,
            rejectedHash,
            'bayn.jev.protocol.v60',
          ),
        ),
      ).toBe(true)
    }
    expect(
      Result.isFailure(
        strategyExecutionRiskPolicyForDescriptor(
          accountId,
          universe,
          undefined,
          BrokerEnvironment.Live,
          undefined,
          'bayn.jev.protocol.v60',
        ),
      ),
    ).toBe(true)

    const v59Runtime = makeV59Runtime()
    const syntheticV60Runtime = {
      ...v59Runtime,
      definition: {
        ...v59Runtime.definition,
        parameters: {
          ...v59Runtime.definition.parameters,
          schemaVersion: 'bayn.jev.protocol.v60',
        },
      },
    } as unknown as StrategyRuntime
    expect(
      Result.getOrThrow(strategyExecutionRiskPolicy(accountId, syntheticV60Runtime, BrokerEnvironment.Sandbox))
        .schemaVersion,
    ).toBe('bayn.execution-risk-policy.v8')
    expect(
      Result.isFailure(strategyExecutionRiskPolicy(accountId, syntheticV60Runtime, BrokerEnvironment.Live)),
    ).toBe(true)
    expect(
      Result.isFailure(
        strategyExecutionRiskPolicy(accountId, syntheticV60Runtime, BrokerEnvironment.Sandbox, accountV7Hash),
      ),
    ).toBe(true)
  })
})
