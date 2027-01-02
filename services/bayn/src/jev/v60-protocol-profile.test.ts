import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { fixedCapitalPricing } from '../testing/execution-capital.test-support'
import { BAYN_XENON_OBSERVED_RANKING_FLAG_KEY } from '../feature-flags/catalog'
import { OBSERVED_P2_RANKING_CONFIG } from '../strategy/xenon-intraday-core/observed-ranking'
import { defaultSessionReentryPolicy } from './session-reentry-policy'
import { ObservedMarketSchema } from './xenon-observed-market'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  MarketCalendarObservationSchema,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Order,
  type Position,
} from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { OrderSide, OrderType, TimeInForce, IntentState, type Intent } from '../execution/contracts'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../execution/authority'
import { validateExecutionCapitalLimits } from '../execution/mutation-authority'
import { cachedBrokerStateFixture, nativeBrokerStateFixture } from '../execution/broker-state-cache.fixture'
import { isXenonEntryEligibilityRequired } from '../observe-composition/entry-observation'
import { constrainAllocationCapitalByBracketRisk } from '../observe-composition/decision-builder/bracket-risk-sizing'
import { retainPositionMarks } from '../observe-composition/recovery-driver/position-marks'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import type { ReconciliationPassResult } from '../reconciler'
import { IsoDateSchema } from '../schemas'
import { desiredQuantityAtoms } from '../strategy/execution-model/fixed-point'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { JevContractError } from './contract'
import { entryCapacity } from './entry-capacity'
import { currentEquityMarketProfile } from './markets'
import { JevPurpose } from './portfolio'
import { portfolioRiskPolicyHash } from './portfolio-risk-allocator'
import {
  XENON_TRIPLE_RISK_FLAG_KEY,
  XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS,
  XENON_V60_BASELINE_RISK_MULTIPLIER,
  XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS,
  XENON_V60_TRIPLE_RISK_MULTIPLIER,
  canSelectXenonTripleRisk,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  sourceJevProtocolDocument,
  candidateJevProtocolV60Identity,
  decodeJevProtocol,
  hasPostStopCooldownProtocol,
  isJevProtocolV59,
  isJevProtocolV59OrNewer,
  isJevProtocolV60,
  isXenonProtocol,
  jevDocumentsByVersion,
  matchesQualifyingJevProtocolIdentity,
  reconciledXenonEquityPolicyHashes,
  v60OrderFlowEquityPolicyHash,
  requireXenonRiskScaleSelection,
  resolveXenonRiskScaleSelection,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
  supportsXenonTripleRiskSizing,
  usesReconciledXenonBaskets,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
  usesXenonVetoes,
  v59EquityPolicyHash,
  v60EquityPolicy,
  v60EquityPolicyHash,
  v61EquityPolicyHash,
  v60XenonScaledSizingPolicy,
  xenonBaselineRiskSelection,
  xenonTripleRiskSelection,
} from './protocol'
import { usesRollingXenon } from './protocol-features'
import { jevProtocolDescriptor, jevProtocolSessionSchedule } from './protocol-registry'
import {
  morningV59EquityPolicyHash,
  retainedRollingV59EquityPolicyHash,
  retainedVetoV59EquityPolicyHash,
} from './protocol-schema'
import {
  executionRiskParityMode,
  portfolioRiskPolicyForProtocol,
  v56PortfolioRiskPolicy,
  v57ShortLiquidityGatePolicy,
  v60MaximumGrossWeight,
  v60MaximumPositions,
  v60MaximumSymbolWeight,
  v60PortfolioRiskPolicy,
  v60RiskParityPolicy,
} from './v47-equity-policy'
import { xenonEntryFixture } from './xenon-entry.test-support'
import { nextXenonEntryWindowDueAtMs, xenonEntryWindow } from './xenon-window'
import { shortLiquidityGateForSizingMode } from './short-liquidity-gate'

const makeHeldReconciliation = (input: {
  readonly equityMicros: string
  readonly dayStartEquityMicros: string
  readonly peakEquityMicros: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
}): ReconciliationPassResult => {
  const seed = normalizationFixture(1)
  const bindings = seed.bindings.map((binding) => ({
    ...binding,
    symbol: 'NVDA',
    protection: {
      _tag: 'Bracket' as const,
      stopPriceMicros: input.stopPriceMicros,
      stopLimitPriceMicros: input.stopLimitPriceMicros,
      profitLimitPriceMicros: '161050000',
    },
  }))
  const rows = seed.snapshot.history.orders.rows.map((observed) => {
    const children = (observed.value.legs ?? []).map((child, j) => ({
      ...child,
      symbol: 'NVDA',
      side: BrokerOrderSide.Sell,
      status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
      limitPriceMicros: j === 0 ? input.stopLimitPriceMicros : '161050000',
      ...(j === 0 ? { stopPriceMicros: input.stopPriceMicros } : {}),
    }))
    return {
      ...observed,
      value: { ...observed.value, symbol: 'NVDA', side: BrokerOrderSide.Buy, legs: children },
    }
  })
  const snapshot = {
    ...seed.snapshot,
    history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
  }
  const normalized = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
  const account = {
    ...snapshot.account.value,
    equityMicros: input.equityMicros,
    lastEquityMicros: input.dayStartEquityMicros,
  }
  const positions: readonly Position[] = [
    {
      accountId: account.id,
      assetId: 'asset-0',
      symbol: 'NVDA',
      exchange: AssetExchange.Nasdaq,
      assetClass: AssetClass.UsEquity,
      side: PositionSide.Long,
      quantityAtoms: '1000000000',
      averageEntryPriceMicros: '140000000',
      costBasisMicros: '140000000',
      marketPriceMicros: '140000000',
      marketValueMicros: '140000000',
      unrealizedPnlMicros: '0',
      observedAt: account.observedAt,
    },
  ]
  const base = nativeBrokerStateFixture(cachedBrokerStateFixture(account, positions))
  return {
    ...base,
    brokerState: {
      ...base.brokerState,
      orders: normalized.orderEvents.map((event) => event.order),
    },
    riskContext: {
      ...base.riskContext,
      dayStartEquityMicros: input.dayStartEquityMicros,
      peakEquityMicros: input.peakEquityMicros,
      sessionDrawdown: {
        highWaterEquityMicros:
          BigInt(input.dayStartEquityMicros) > BigInt(input.equityMicros)
            ? input.dayStartEquityMicros
            : input.equityMicros,
        maxDrawdownBpsFloor: 0,
        priorDenial: false,
      },
    },
    protectionGroups: normalized.protectionGroups,
  }
}

const tripleRiskFlags = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })

const makeEntryDecision = (
  symbol: string,
  entryPriceMicros: string,
  stopPriceMicros: string,
  stopLimitPriceMicros: string,
  triple = false,
) =>
  ({
    schemaVersion: 'bayn.jev-entry-target.v7',
    ...(triple ? { featureFlags: tripleRiskFlags } : {}),
    evidence: { observation: { protocol: candidateJevProtocolV60Document } },
    selectedSymbols: [symbol],
    exitPolicy: {
      plans: {
        [symbol]: {
          levels: {
            symbol,
            maximumEntryPriceMicros: entryPriceMicros,
            stopPriceMicros,
            stopLimitPriceMicros,
            profitLimitPriceMicros: '780000000',
          },
        },
      },
    },
  }) as unknown as ProtectedEntryTarget

const makeEquityCalendar = (date: typeof IsoDateSchema.Type, close = '16:00') =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult([{ session_open: '0400', session_close: '2000', date, open: '09:30', close }], {
        start: date,
        end: date,
      }),
    ),
  )

describe('bayn.jev.protocol.v60 PAPER-only 3x risk contract', () => {
  test('the signed v60 identity binds admission, drift, session reentry and observed selection', () => {
    expect(v60EquityPolicy.admission).toEqual({ opening: 'VETO_ONLY', rolling: 'CONVICTION' })
    expect(v60EquityPolicy.entryDrift).toMatchObject({
      maximumChaseDriftBps: 10,
      maximumReversalDriftBps: 10,
      reversalScope: 'xenon_p2_midday_only',
    })
    expect(v60EquityPolicy.sessionReentry).toBe(defaultSessionReentryPolicy)
    expect(v60EquityPolicy.observedRanking).toEqual({
      flagKey: BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
      defaultFlagEnabled: false,
      selection: OBSERVED_P2_RANKING_CONFIG,
      marketFacts: Object.keys(ObservedMarketSchema.fields).sort(),
    })
  })

  test('decodes v60 with exact leveraged Xenon limits and rejects invalid mutations', () => {
    const decoded = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    expect(decoded).toEqual(candidateJevProtocolV60Document)
    expect(jevDocumentsByVersion['bayn.jev.protocol.v60']).toBe(candidateJevProtocolV60OrderFlowDocument)
    expect(sourceJevProtocolDocument(decoded)).toBe(candidateJevProtocolV60Document)
    expect(sourceJevProtocolDocument(candidateJevProtocolV60OrderFlowDocument)).toBe(
      candidateJevProtocolV60OrderFlowDocument,
    )
    expect(decoded.schemaVersion).toBe('bayn.jev.protocol.v60')
    expect(decoded.equityPolicyHash).toBe(v60EquityPolicyHash)
    expect(decoded.maximumPositions).toBe(4)
    expect(decoded.maximumGrossWeight).toBe(3.0)
    expect(decoded.maximumSymbolWeight).toBe(1.5)
    expect(decoded.entryMaxMinutesFromOpen).toBeUndefined()
    expect(decoded.maximumHoldingMinutes).toBe(149)
    expect(decoded.maximumEntryQuoteDriftBps).toBe(10)
    expect(decoded.maximumEntryLimitSlippageBps).toBe(10)

    expect(candidateJevProtocolV60Identity.schemaVersion).toBe('bayn.jev.protocol.v60')
    expect(candidateJevProtocolV60Identity.equityPolicyHash).toBe(v60EquityPolicyHash)
    expect(matchesQualifyingJevProtocolIdentity(decoded, candidateJevProtocolV60Identity.protocolHash)).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(decoded, candidateJevProtocolV59Identity.protocolHash)).toBe(false)

    const descriptor = jevProtocolDescriptor(decoded)
    expect(descriptor?.sandboxOnly).toBe(true)
    expect(descriptor?.qualifyingForLiveAdmission).toBe(true)
    expect(descriptor?.sessionSchedule).toBe('ROLLING_15M')
    expect(descriptor?.capabilities.xenonTripleRiskSizing).toBe(true)
    expect(descriptor?.policyProfiles.portfolioRisk).toBe('v60')
    expect(descriptor?.policyProfiles.riskParity).toBe('v60')
    expect(descriptor?.policyProfiles.executionRiskParity).toBe('v60')

    for (const mutation of [
      { entryMaxMinutesFromOpen: 186 },
      { equityPolicyHash: v59EquityPolicyHash },
      { maximumGrossWeight: 2.5 },
      { maximumSymbolWeight: 2.0 },
      { maximumPositions: 1 },
      { maximumHoldingMinutes: 385, horizonMinutes: 385 },
      { maximumEntryQuoteDriftBps: 5 },
      { maximumEntryLimitSlippageBps: 5 },
    ]) {
      expect(Result.isFailure(decodeJevProtocol({ ...candidateJevProtocolV60Document, ...mutation }))).toBe(true)
    }
  })

  test('binds optional scaled sizing contract to v60 equity policy and gates typed selection', () => {
    expect(XENON_TRIPLE_RISK_FLAG_KEY).toBe('bayn_xenon_triple_risk_enabled')
    expect(XENON_V60_BASELINE_RISK_MULTIPLIER).toBe(1)
    expect(XENON_V60_TRIPLE_RISK_MULTIPLIER).toBe(3)
    expect(XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS).toBe(70)
    expect(XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS).toBe(210)

    expect(v60XenonScaledSizingPolicy).toEqual({
      schemaVersion: 'bayn.xenon-scaled-sizing-policy.v1',
      flagKey: 'bayn_xenon_triple_risk_enabled',
      defaultFlagEnabled: false,
      defaultProfile: 'BASELINE_1X',
      allowedProfiles: ['BASELINE_1X', 'TRIPLE_3X'],
      baselineTargetScaleFactor: 1,
      scaledTargetScaleFactor: 3,
      baselineEntryRiskBudgetBps: 70,
      maximumEntryRiskBudgetBps: 210,
      stopDistancesUnchanged: true,
      scalePreFundingBaseTargetsIncludingHedgeOnceOnly: true,
    })
    expect(v60EquityPolicy.schemaVersion).toBe('bayn.v60-equity-policy.v1')
    expect(v60EquityPolicy.scaledSizing).toBe(v60XenonScaledSizingPolicy)
    expect(v60EquityPolicy.portfolioRisk).toBe(v60PortfolioRiskPolicy)
    expect(v60EquityPolicyHash).toBe(Result.getOrThrow(canonicalHashV1Result(v60EquityPolicy)))
    expect(reconciledXenonEquityPolicyHashes).toEqual([
      v59EquityPolicyHash,
      v60EquityPolicyHash,
      v60OrderFlowEquityPolicyHash,
      v61EquityPolicyHash,
    ])

    const v59 = candidateJevProtocolV59Document
    const v60 = candidateJevProtocolV60Document
    const forgedV60 = { schemaVersion: 'bayn.jev.protocol.v60', equityPolicyHash: '0'.repeat(64) }

    expect(supportsXenonTripleRiskSizing(v59)).toBe(false)
    expect(supportsXenonTripleRiskSizing(v60)).toBe(true)
    expect(canSelectXenonTripleRisk(v59)).toBe(false)
    expect(canSelectXenonTripleRisk(v60)).toBe(true)
    expect(canSelectXenonTripleRisk(forgedV60)).toBe(false)

    expect(resolveXenonRiskScaleSelection(v60)).toEqual(xenonBaselineRiskSelection)
    expect(resolveXenonRiskScaleSelection(v60, false)).toEqual({
      profile: 'BASELINE_1X',
      flagKey: 'bayn_xenon_triple_risk_enabled',
      flagEnabled: false,
      targetScaleFactor: 1,
      entryRiskBudgetBps: 70,
    })
    expect(resolveXenonRiskScaleSelection(v60, true)).toEqual(xenonTripleRiskSelection)
    expect(xenonTripleRiskSelection).toEqual({
      profile: 'TRIPLE_3X',
      flagKey: 'bayn_xenon_triple_risk_enabled',
      flagEnabled: true,
      targetScaleFactor: 3,
      entryRiskBudgetBps: 210,
    })
    expect(resolveXenonRiskScaleSelection(v59, true)).toEqual(xenonBaselineRiskSelection)
    expect(resolveXenonRiskScaleSelection(forgedV60, true)).toEqual(xenonBaselineRiskSelection)

    const rejectedV59 = requireXenonRiskScaleSelection(v59, 'TRIPLE_3X')
    expect(Result.isFailure(rejectedV59)).toBe(true)
    if (Result.isFailure(rejectedV59)) expect(rejectedV59.failure).toBeInstanceOf(JevContractError)
    expect(Result.isFailure(requireXenonRiskScaleSelection(forgedV60, 'TRIPLE_3X'))).toBe(true)
    expect(requireXenonRiskScaleSelection(v60, 'TRIPLE_3X')).toEqual(Result.succeed(xenonTripleRiskSelection))
    expect(requireXenonRiskScaleSelection(v60, 'BASELINE_1X')).toEqual(Result.succeed(xenonBaselineRiskSelection))
  })

  test('defines exact v60 portfolio risk and risk-parity profiles', () => {
    expect(v60MaximumPositions).toBe(4)
    expect(v60MaximumGrossWeight).toBe(3.0)
    expect(v60MaximumSymbolWeight).toBe(1.5)
    expect(v60PortfolioRiskPolicy).toEqual({
      schemaVersion: 'bayn.jev-portfolio-risk-policy.v2',
      maxConcurrentPositions: 4,
      maxPortfolioGrossWeightBps: 30_000,
      maxPortfolioNetDirectionalWeightBps: 30_000,
      maxAggregateOpenRiskBps: 1_125,
      maxPerPositionWeightBps: 15_000,
      maxSameDirectionPerCluster: 2,
      riskBudgetBps: 210,
      hardHaltDrawdownBps: 400,
    })
    expect(Result.isSuccess(portfolioRiskPolicyHash(v60PortfolioRiskPolicy))).toBe(true)
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV60Document)).toEqual(v56PortfolioRiskPolicy)
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV60Document, true)).toEqual(v60PortfolioRiskPolicy)
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV59Document, true)).toEqual(v56PortfolioRiskPolicy)
    expect(executionRiskParityMode(candidateJevProtocolV60Document)).toEqual(
      executionRiskParityMode(candidateJevProtocolV59Document),
    )
    expect(executionRiskParityMode(candidateJevProtocolV60Document, true)).toMatchObject({
      policy: v60RiskParityPolicy,
    })
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV59Document)).toEqual(v56PortfolioRiskPolicy)
    expect(v60RiskParityPolicy).toMatchObject({
      schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v2',
      riskBudgetBps: 210,
      maximumWeightBps: 15_000,
    })
    expect(shortLiquidityGateForSizingMode(executionRiskParityMode(candidateJevProtocolV60Document))).toBe(
      v57ShortLiquidityGatePolicy,
    )
  })

  test('propagates v60 portfolio limits through entryCapacity', () => {
    const fixture = xenonEntryFixture(false, 1, 1000, 'acct-v60')
    const basePortfolio = fixture.portfolio
    const flatAccount = {
      protocol: candidateJevProtocolV60Document,
      portfolio: {
        ...basePortfolio,
        brokerState: {
          ...basePortfolio.brokerState,
          account: {
            ...basePortfolio.brokerState.account,
            equityMicros: '100000000000', // $100,000
            buyingPowerMicros: '400000000000', // $400,000
          },
          positions: [],
          orders: [],
        },
      },
    }
    const baseline = entryCapacity(flatAccount)
    expect(baseline?.portfolioRiskPolicy).toEqual(v56PortfolioRiskPolicy)
    expect(baseline?.remainingOpenRiskMicros).toBe(3_750_000_000n)
    expect(baseline?.remainingGrossMicros).toBe(232_264_000_000n)
    expect(baseline?.maxPortfolioNetMicros).toBe(154_873_000_000n)
    const cap = entryCapacity(flatAccount, { featureFlags: tripleRiskFlags })
    expect(cap).not.toBeNull()
    expect(cap!.portfolioRiskPolicy).toEqual(v60PortfolioRiskPolicy)
    expect(cap!.remainingGrossMicros).toBe(278_717_000_000n)
    expect(cap!.maxPortfolioNetMicros).toBe(278_717_000_000n)
    expect(cap!.remainingOpenRiskMicros).toBe(11_250_000_000n) // 1,125 bp of $100,000

    const uncovered = entryCapacity(
      {
        protocol: candidateJevProtocolV60Document,
        portfolio: {
          ...basePortfolio,
          brokerState: {
            ...basePortfolio.brokerState,
            account: {
              ...basePortfolio.brokerState.account,
              equityMicros: '100000000000',
              buyingPowerMicros: '400000000000',
            },
            positions: [
              {
                schemaVersion: 'bayn.position.v2',
                accountId: 'acct-v60',
                symbol: 'NVDA',
                quantityAtoms: '10000000000',
                averageEntryPriceMicros: '100000000',
                costBasisMicros: '1000000000',
                marketPriceMicros: '100000000',
                marketValueMicros: '1000000000',
                unrealizedPnlMicros: '0',
                observedAt: basePortfolio.brokerState.account.observedAt,
              },
            ],
            orders: [],
          },
        },
      },
      { featureFlags: tripleRiskFlags },
    )
    // An unprotected position has no bounded loss to reserve against the open budget.
    expect(uncovered).toBeNull()
  })

  test('constrains V60 allocation by the committed per-order budget, held risk and rounded fees', () => {
    const reconciliation = makeHeldReconciliation({
      equityMicros: '10000000000', // $10,000
      dayStartEquityMicros: '10000000000',
      peakEquityMicros: '10000000000',
      stopPriceMicros: '130000000',
      stopLimitPriceMicros: '125000000', // held 1 NVDA @ $140 -> $15 risk
    })
    const entryDecision = makeEntryDecision('QQQ', '100000000', '91000000', '90000000') // $10 risk/share
    const common = {
      allocationCapitalMicros: 10_000_000_000n,
      equityMicros: 10_000_000_000n,
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      entryDecision,
      planningTargetWeights: { QQQ: 1.0 },
      bidPriceMicros: { QQQ: '99990000' },
      askPriceMicros: { QQQ: '100000000' },
      maximumBuyQuantityAtoms: { QQQ: '200000000000' },
      maximumSellQuantityAtoms: { QQQ: '0' },
      entryLimitSlippageBps: 0,
      precision: {
        quantityIncrementAtoms: '1000000000',
        priceIncrementMicros: '10000',
        minimumBuyNotionalMicros: '1000000',
      },
    }
    const v59Capital = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({ ...common, protocolSchemaVersion: 'bayn.jev.protocol.v59' }),
    )
    const v60Off = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({ ...common, protocolSchemaVersion: 'bayn.jev.protocol.v60' }),
    )
    const v60Capital = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        ...common,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        entryDecision: makeEntryDecision('QQQ', '100000000', '91000000', '90000000', true),
      }),
    )
    // v59 cap: 375bp of $10,000 = $375 - $15 held = $360 -> 36 shares
    expect(
      Result.getOrThrow(desiredQuantityAtoms(v59Capital, 1.0, 100_000_000n, { precision: common.precision })),
    ).toBe(36_000_000_000n)
    const atoms = (capital: bigint) =>
      Result.getOrThrow(desiredQuantityAtoms(capital, 1, 100_000_000n, { precision: common.precision }))
    // Price-only sizing would admit 7 and 21 shares; both exceed the budget after fees.
    expect(atoms(v60Off)).toBe(6_000_000_000n)
    expect(atoms(v60Capital)).toBe(20_000_000_000n)
    // With $65 of daily room, a $15 held stop and a $50 new loss fit only before exit costs.
    const daily = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        ...common,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        lastEquityMicros: '13935000000',
      }),
    )
    expect(atoms(daily)).toBe(4_000_000_000n)
  })

  test('pre-commit V60 prices each side at its own adverse funding boundary and never drops a leg', () => {
    const reconciliation = makeHeldReconciliation({
      equityMicros: '10000000000',
      dayStartEquityMicros: '10000000000',
      peakEquityMicros: '10000000000',
      stopPriceMicros: '130000000',
      stopLimitPriceMicros: '125000000',
    })
    const long = makeEntryDecision('QQQ', '101000000', '98500000', '98300000', true)
    const decision = {
      ...long,
      selectedSymbols: ['QQQ', 'AMD'],
      exitPolicy: {
        plans: {
          ...long.exitPolicy.plans,
          AMD: {
            schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
            levels: {
              symbol: 'AMD',
              minimumEntryPriceMicros: '99000000',
              stopPriceMicros: '101500000',
              stopLimitPriceMicros: '101700000',
              profitLimitPriceMicros: '85000000',
            },
          },
        },
      },
    } as unknown as ProtectedEntryTarget
    const precision = {
      quantityIncrementAtoms: '1000000000',
      priceIncrementMicros: '10000',
      minimumBuyNotionalMicros: '1000000',
    }
    const size = (buyingPowerMicros: string, maxBuy = '10000000000', maxSell = '10000000000') =>
      constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 10_000_000_000n,
        equityMicros: 10_000_000_000n,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        maxDailyLossMicros: '12000000000',
        maxDrawdownMicros: '16867370000',
        reconciliation: {
          ...reconciliation,
          brokerState: {
            ...reconciliation.brokerState,
            account: {
              ...reconciliation.brokerState.account,
              buyingPowerMicros,
              observedAt: '2026-12-29T15:00:00.000Z',
            },
          },
        },
        entryDecision: decision,
        planningTargetWeights: { QQQ: 0.1, AMD: -0.1 },
        bidPriceMicros: { QQQ: '99990000', AMD: '100000000' },
        askPriceMicros: { QQQ: '100000000', AMD: '100010000' },
        maximumBuyQuantityAtoms: { QQQ: maxBuy, AMD: '0' },
        maximumSellQuantityAtoms: { QQQ: '0', AMD: maxSell },
        entryLimitSlippageBps: 10,
        precision,
      })
    // Long uses $100.10 limit, short uses $100 bid for collateral, plus $0.05 in entry fees.
    expect(Result.getOrThrow(size('2501050000'))).toBe(10_000_000_000n)
    const clipped = Result.getOrThrow(size('2501049999'))
    expect(Result.getOrThrow(desiredQuantityAtoms(clipped, 0.1, 100_000_000n, { precision }))).toBe(9_000_000_000n)
    expect(Result.isFailure(size('2501050000', '0'))).toBe(true)
    expect(Result.isFailure(size('2501050000', '10000000000', '0'))).toBe(true)
  })

  test('propagates v60 1,125bp open risk budget through mutation fence validateExecutionCapitalLimits', () => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const activeAt = '2026-12-29T15:00:00.000Z'
    const limits: ExecutionCapitalLimits = {
      maxGrossNotionalMicros: '3000000000',
      maxOrderNotionalMicros: '1500000000',
      maxPositionNotionalMicros: '1500000000',
      maxDailyLossMicros: '200000000',
      maxOpenOrders: 5,
    }
    const mkAuthority = (parameterSchemaVersion: 'bayn.jev.protocol.v59' | 'bayn.jev.protocol.v60') => {
      const strat = {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion,
      }
      const brokerIdentity = Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId,
        }),
      )
      const grant = Result.getOrThrow(
        makeCapitalGrantRecord({
          schemaVersion: 'bayn.capital-grant.v2',
          brokerIdentity,
          authorityGenerationHash: '1'.repeat(64),
          strategy: strat,
          limits,
          validFrom: '2026-12-29T14:00:00.000Z',
          validUntil: '2026-12-29T16:00:00.000Z',
          issuedAt: '2026-12-29T13:00:00.000Z',
          issuedBy: 'operator:test',
        }),
      )
      const authority = Result.getOrThrow(
        makeExecutionAuthority({
          brokerIdentity,
          brokerAccess: BrokerAccess.Mutation,
          capitalAuthority: grantedCapitalAuthority(grant),
          strategy: strat,
          observedAt: activeAt,
        }),
      )
      if (authority.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
      return authority
    }
    const proposed: Intent = {
      schemaVersion: 'bayn.execution-intent.v5',
      intentId: 'a'.repeat(64),
      authorityGenerationHash: '1'.repeat(64),
      riskDecisionId: '6'.repeat(64),
      strategyName: 'jev',
      cycleId: 'b'.repeat(64),
      decisionHash: 'c'.repeat(64),
      policyHash: '9'.repeat(64),
      accountId,
      clientOrderId: 'v60-mutation-fence-intent',
      symbol: 'MU',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      notionalLimitMicros: '100000000',
      limitPriceMicros: '100000000',
      state: IntentState.Approved,
      createdAt: activeAt,
      protection: {
        _tag: 'Bracket',
        profitLimitPriceMicros: '115000000',
        stopPriceMicros: '99000000',
        stopLimitPriceMicros: '98000000', // $2 risk on MU
      },
    }
    const makeHeld = (stopLimitMicros: string): { readonly positions: Position[]; readonly openOrders: Order[] } => ({
      positions: [
        {
          accountId,
          assetId: 'asset-amd',
          symbol: 'AMD',
          exchange: AssetExchange.Nasdaq,
          assetClass: AssetClass.UsEquity,
          side: PositionSide.Long,
          quantityAtoms: '1000000000',
          averageEntryPriceMicros: '100000000',
          costBasisMicros: '100000000',
          marketPriceMicros: '130500000',
          marketValueMicros: '130500000',
          unrealizedPnlMicros: '30500000',
          observedAt: activeAt,
        },
      ],
      openOrders: [
        {
          accountId,
          brokerOrderId: 'stop-1',
          parentBrokerOrderId: 'entry-1',
          clientOrderId: 'stop-client',
          createdAt: activeAt,
          submittedAt: activeAt,
          assetId: 'asset-amd',
          symbol: 'AMD',
          assetClass: AssetClass.UsEquity,
          quantityAtoms: '1000000000',
          filledQuantityAtoms: '0',
          orderClass: OrderClass.Bracket,
          orderType: BrokerOrderType.StopLimit,
          side: BrokerOrderSide.Sell,
          timeInForce: BrokerTimeInForce.Day,
          status: BrokerOrderStatus.Held,
          extendedHours: false,
          stopPriceMicros: (BigInt(stopLimitMicros) + 1_000_000n).toString(),
          limitPriceMicros: stopLimitMicros,
          observedAt: activeAt,
        },
        {
          accountId,
          brokerOrderId: 'tp-1',
          parentBrokerOrderId: 'entry-1',
          clientOrderId: 'tp-client',
          createdAt: activeAt,
          submittedAt: activeAt,
          assetId: 'asset-amd',
          symbol: 'AMD',
          assetClass: AssetClass.UsEquity,
          quantityAtoms: '1000000000',
          filledQuantityAtoms: '0',
          orderClass: OrderClass.Bracket,
          orderType: BrokerOrderType.Limit,
          side: BrokerOrderSide.Sell,
          timeInForce: BrokerTimeInForce.Day,
          status: BrokerOrderStatus.New,
          extendedHours: false,
          limitPriceMicros: '150000000',
          observedAt: activeAt,
        },
      ],
    })
    const evalFence = (
      version: 'bayn.jev.protocol.v59' | 'bayn.jev.protocol.v60',
      stopLimitMicros: string,
      options?: {
        readonly riskPolicySchemaVersion?: 'bayn.execution-risk-policy.v7' | 'bayn.execution-risk-policy.v8'
        readonly committedXenonTripleRisk?: boolean
      },
    ) => {
      const held = makeHeld(stopLimitMicros)
      return validateExecutionCapitalLimits(
        mkAuthority(version),
        limits,
        proposed,
        {
          account: {
            cryptoStatus: null,
            cryptoFeeTier: null,
            cashReportingQuantumMicros: '1',
            nonMarginableBuyingPowerMicros: null,
            id: accountId,
            status: AccountStatus.Active,
            currency: 'USD',
            cashMicros: '1000000000',
            equityMicros: '1000000000', // $1,000
            lastEquityMicros: '1000000000',
            buyingPowerMicros: '4000000000',
            accountBlocked: false,
            tradingBlocked: false,
            tradeSuspendedByUser: false,
            observedAt: activeAt,
          },
          positions: held.positions,
          openOrders: held.openOrders,
        },
        fixedCapitalPricing(
          100_000_000n,
          100_000_000n,
          new Map([
            ['stop-1', -BigInt(stopLimitMicros)],
            ['tp-1', -150_000_000n],
          ]),
        ),
        {
          closeOnly: false,
          maxBrokerStateAgeMs: 300_000,
          maxNetExposureMicros: '3000000000',
          currentDailyTradedNotionalMicros: '0',
          maxDailyTradedNotionalMicros: null,
          dayStartEquityMicros: '1000000000',
          sessionDrawdown: { highWaterEquityMicros: '1000000000', priorDenial: false, maxDrawdownBpsFloor: 0 },
          peakEquityMicros: '1000000000',
          maxDrawdownMicros: '200000000',
          ...(options?.riskPolicySchemaVersion === undefined
            ? {}
            : { riskPolicySchemaVersion: options.riskPolicySchemaVersion }),
          ...(options?.committedXenonTripleRisk === undefined
            ? {}
            : { committedXenonTripleRisk: options.committedXenonTripleRisk }),
        },
      )
    }

    // Held risk = $130.50 - $20.00 = $110.50; plus MU $2.00 = $112.50 == 1,125bp of $1,000.
    expect(Result.isFailure(evalFence('bayn.jev.protocol.v59', '20000000'))).toBe(true)
    // Without verified V8 + committedXenonTripleRisk=true, v60 fails closed to 375bp baseline.
    expect(evalFence('bayn.jev.protocol.v60', '20000000')).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'open',
        remainingMicros: '37500000',
        projectedMicros: '112552430',
      },
    })
    // Entitled v60 + V8 binds on the tighter 400bp session high-water budget ($39.999999 on $1,000 equity)
    // instead of the 1,125bp open cap.
    expect(
      evalFence('bayn.jev.protocol.v60', '20052431', {
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        committedXenonTripleRisk: true,
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'session',
        remainingMicros: '39999999',
      },
    })
  })

  test('inherits all v59 operational semantics on v60 and preserves retained v59 receipts bit-for-bit', () => {
    const v60 = candidateJevProtocolV60Document
    expect(isJevProtocolV60(v60)).toBe(true)
    expect(isJevProtocolV59(v60)).toBe(false)
    expect(isJevProtocolV59OrNewer(v60)).toBe(true)
    expect(isJevProtocolV59OrNewer(candidateJevProtocolV59Document)).toBe(true)
    expect(isXenonProtocol(v60)).toBe(true)
    expect(usesReconciledXenonBaskets(v60)).toBe(true)
    expect(usesXenonVetoes(v60)).toBe(true)
    expect(usesRollingXenon(v60)).toBe(true)
    expect(usesXenonJevSystemOneFilter(v60)).toBe(true)
    expect(usesXenonExecutionParityV2(v60)).toBe(true)
    expect(hasPostStopCooldownProtocol(v60)).toBe(true)
    expect(jevProtocolSessionSchedule(v60)).toBe('ROLLING_15M')

    const x = xenonEntryFixture(true, 1)
    const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
    const sessionDate = x.draft.identity.executionSessionDate
    const session = calendar.sessions.find((s) => s.date === sessionDate)!
    const openMs = Date.parse(session.openAt)
    expect(
      isXenonEntryEligibilityRequired({
        calendar,
        sessionDate,
        query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: new Date(openMs + 3 * 60_000).toISOString() },
        observation: { ...x.observation.payload, protocol: v60 },
      }),
    ).toBe(true)
    expect(
      isXenonEntryEligibilityRequired({
        calendar,
        sessionDate,
        query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: new Date(openMs + 5 * 60_000).toISOString() },
        observation: { ...x.observation.payload, protocol: v60 },
      }),
    ).toBe(false)

    const regularSession = makeEquityCalendar(Schema.decodeUnknownSync(IsoDateSchema)('2026-12-29'), '16:00')
      .sessions[0]!
    const windowV59 = xenonEntryWindow(regularSession, candidateJevProtocolV59Document, '2026-12-29T15:18:00.000Z')
    const windowV60 = xenonEntryWindow(regularSession, v60, '2026-12-29T15:18:00.000Z')
    expect(windowV60).toEqual(windowV59)
    expect(nextXenonEntryWindowDueAtMs(regularSession, v60, Date.parse('2026-12-29T15:19:01.000Z'))).toBe(
      nextXenonEntryWindowDueAtMs(
        regularSession,
        candidateJevProtocolV59Document,
        Date.parse('2026-12-29T15:19:01.000Z'),
      ),
    )

    const observedAt = '2026-12-29T15:00:01.000Z'
    const retained = retainPositionMarks(
      { result: 'SUCCESS', observedAt, cycleId: 'cycle-v60', authorityVersion: 1 } as never,
      [
        {
          cycle: { identity: { cycleId: 'cycle-v60' } },
          waitReason: 'JEV_POSITION_HELD',
          positionHold: {
            evidence: {
              protocol: v60,
              cycleId: 'cycle-v60',
              symbol: 'NVDA',
              observedAt,
              portfolio: {
                purpose: JevPurpose.Manage,
                entryFills: [{ symbol: 'NVDA', intentId: 'd'.repeat(64), side: OrderSide.Buy }],
              },
              source: {
                rows: {
                  quotes: [
                    {
                      provider: 'alpaca',
                      symbol: 'NVDA',
                      event_at: observedAt,
                      ingested_at: observedAt,
                      bid_price: 100.1,
                      ask_price: 100.2,
                      bid_size: 10,
                      ask_size: 10,
                      feed: currentEquityMarketProfile.feed,
                      delay_class: 'real_time_exchange_only',
                      source_topic: currentEquityMarketProfile.sourceTopics.quotes,
                      source_partition: 0,
                      source_offset: '1',
                      schema_version: 1,
                      market_session: 'regular',
                      universe_id: currentEquityMarketProfile.universeId,
                      universe_symbol_hash: currentEquityMarketProfile.universeSymbolHash,
                    },
                  ],
                },
              },
            },
          },
        } as never,
      ],
    )
    expect(retained.result).toBe('SUCCESS')
    if (retained.result === 'SUCCESS') expect(retained.positionMarks?.length).toBe(1)

    // Retained v59 hashes stay bit-for-bit intact and decodable.
    expect(morningV59EquityPolicyHash).toBe('642be0d56a5c8a2080d7dc3482a95297c0c725b92270c21075a59bfcf67a9790')
    expect(retainedRollingV59EquityPolicyHash).toBe('68d44dd4c3f38217fc4bd53dc9fef30493e2230242a890ce3018a070f955f33d')
    expect(retainedVetoV59EquityPolicyHash).toBe('a1bd657e426ec3752d5575b1e3360bd29722c9c5c53278c4cdeb97eaf82f17a8')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
    for (const doc of [
      retainedMorningV59Document,
      retainedRollingV59Document,
      retainedVetoV59Document,
      candidateJevProtocolV59Document,
    ]) {
      expect(Result.isSuccess(decodeJevProtocol(doc))).toBe(true)
    }
    const isoDate = Schema.decodeUnknownSync(IsoDateSchema)('2026-12-29')
    expect(isoDate).toBe('2026-12-29')
  })
})
