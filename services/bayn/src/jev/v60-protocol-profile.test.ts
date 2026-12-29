import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result, Schema } from 'effect'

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
import { canonicalHashV1Result } from '../hash'
import { OrderSide, OrderType, RiskOutcome, TimeInForce, IntentState, type Intent } from '../execution/contracts'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../execution/authority'
import { validateExecutionCapitalLimits } from '../execution/mutation-authority'
import { authorizeFinalBrokerSubmit } from '../execution/runtime-program'
import {
  brokerAssetFixture,
  cachedBrokerStateFixture,
  nativeBrokerStateFixture,
  submissionProjectionFixture,
} from '../execution/broker-state-cache.fixture'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import type { ReadEvidence } from '../broker/alpaca/model'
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
  candidateJevProtocolV60Identity,
  decodeJevProtocol,
  hasPostStopCooldownProtocol,
  isJevProtocolV59,
  isJevProtocolV59OrNewer,
  isJevProtocolV60,
  isXenonProtocol,
  isXenonTripleRiskRequested,
  jevDocumentsByVersion,
  jevProtocolExecutionRiskEnvelope,
  matchesQualifyingJevProtocolIdentity,
  reconciledXenonEquityPolicyHashes,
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
  effectiveProtocolExposureWeights,
  equityRiskParityMode,
  executionRiskParityMode,
  portfolioRiskPolicyForProtocol,
  v56ExecutionRiskParityPolicy,
  v56PortfolioRiskPolicy,
  v56RiskParityPolicy,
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
    },
    protectionGroups: normalized.protectionGroups,
  }
}

const makeEntryDecision = (
  symbol: string,
  entryPriceMicros: string,
  stopPriceMicros: string,
  stopLimitPriceMicros: string,
) =>
  ({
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
  test('decodes v60 with exact leveraged Xenon limits and rejects invalid mutations', () => {
    const decoded = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    expect(decoded).toEqual(candidateJevProtocolV60Document)
    expect(jevDocumentsByVersion['bayn.jev.protocol.v60']).toBe(candidateJevProtocolV60Document)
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
    expect(descriptor?.executionRiskEnvelope).toBe('v8')
    expect(jevProtocolExecutionRiskEnvelope(decoded)).toBe('v8')
    expect(jevProtocolExecutionRiskEnvelope(candidateJevProtocolV59Document)).toBe('v7')
    expect(jevProtocolExecutionRiskEnvelope({ schemaVersion: 'bayn.jev.protocol.v55' })).toBe('standard')
    expect(jevProtocolExecutionRiskEnvelope()).toBe('standard')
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
    expect(reconciledXenonEquityPolicyHashes).toEqual([v59EquityPolicyHash, v60EquityPolicyHash])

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

    // Fail-closed selector predicate: omitted, null, false, baseline, and contradictory values keep 1x.
    expect(isXenonTripleRiskRequested(undefined)).toBe(false)
    expect(isXenonTripleRiskRequested(null)).toBe(false)
    expect(isXenonTripleRiskRequested(false)).toBe(false)
    expect(isXenonTripleRiskRequested('BASELINE_1X')).toBe(false)
    expect(isXenonTripleRiskRequested(xenonBaselineRiskSelection)).toBe(false)
    expect(isXenonTripleRiskRequested({ profile: 'TRIPLE_3X', flagEnabled: false })).toBe(false)
    expect(isXenonTripleRiskRequested({ profile: 'BASELINE_1X', flagEnabled: true })).toBe(false)
    expect(isXenonTripleRiskRequested(true)).toBe(true)
    expect(isXenonTripleRiskRequested('TRIPLE_3X')).toBe(true)
    expect(isXenonTripleRiskRequested(xenonTripleRiskSelection)).toBe(true)
    expect(resolveXenonRiskScaleSelection(v60, { profile: 'TRIPLE_3X', flagEnabled: false })).toEqual(
      xenonBaselineRiskSelection,
    )
    expect(resolveXenonRiskScaleSelection(v60, null)).toEqual(xenonBaselineRiskSelection)
  })

  test('defines exact v60 portfolio risk and risk-parity profiles with fail-closed 1x default', () => {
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
    // Default / omitted / OFF / contradictory selector on v60 stays on 1x baseline (no automatic 3x bypass).
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV60Document)).toEqual(v56PortfolioRiskPolicy)
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV60Document, false)).toEqual(v56PortfolioRiskPolicy)
    expect(
      portfolioRiskPolicyForProtocol(candidateJevProtocolV60Document, { profile: 'TRIPLE_3X', flagEnabled: false }),
    ).toEqual(v56PortfolioRiskPolicy)
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV60Document, xenonTripleRiskSelection)).toEqual(
      v60PortfolioRiskPolicy,
    )
    expect(portfolioRiskPolicyForProtocol(candidateJevProtocolV59Document, xenonTripleRiskSelection)).toEqual(
      v56PortfolioRiskPolicy,
    )
    expect(effectiveProtocolExposureWeights(candidateJevProtocolV60Document)).toEqual({
      maximumGrossWeight: 2.5,
      maximumSymbolWeight: 1.5,
    })
    expect(effectiveProtocolExposureWeights(candidateJevProtocolV60Document, xenonTripleRiskSelection)).toEqual({
      maximumGrossWeight: 3.0,
      maximumSymbolWeight: 1.5,
    })
    expect(v60RiskParityPolicy).toMatchObject({
      schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v2',
      riskBudgetBps: 210,
      maximumWeightBps: 15_000,
    })
    const offEquityMode = equityRiskParityMode(candidateJevProtocolV60Document)
    const onEquityMode = equityRiskParityMode(candidateJevProtocolV60Document, undefined, xenonTripleRiskSelection)
    expect(offEquityMode.mode).toBe('risk-parity')
    expect(onEquityMode.mode).toBe('risk-parity')
    if (offEquityMode.mode === 'risk-parity') expect(offEquityMode.policy).toEqual(v56RiskParityPolicy)
    if (onEquityMode.mode === 'risk-parity') expect(onEquityMode.policy).toEqual(v60RiskParityPolicy)
    const offMode = executionRiskParityMode(candidateJevProtocolV60Document)
    const onMode = executionRiskParityMode(candidateJevProtocolV60Document, xenonTripleRiskSelection)
    expect(offMode.mode).toBe('risk-parity')
    expect(onMode.mode).toBe('risk-parity')
    if (offMode.mode === 'risk-parity') expect(offMode.policy).toEqual(v56ExecutionRiskParityPolicy)
    if (onMode.mode === 'risk-parity') expect(onMode.policy).toEqual(v60RiskParityPolicy)
    expect(shortLiquidityGateForSizingMode(offMode)).toBe(v57ShortLiquidityGatePolicy)
    expect(shortLiquidityGateForSizingMode(onMode)).toBe(v57ShortLiquidityGatePolicy)
  })

  test('propagates fail-closed 1x vs explicit 3x v60 portfolio limits through entryCapacity', () => {
    const fixture = xenonEntryFixture(false, 1, 1000, 'acct-v60')
    const basePortfolio = fixture.portfolio
    const emptyBrokerState = {
      ...basePortfolio.brokerState,
      account: {
        ...basePortfolio.brokerState.account,
        equityMicros: '100000000000', // $100,000
        buyingPowerMicros: '400000000000', // $400,000
      },
      positions: [],
      orders: [],
    }
    const capOff = entryCapacity({
      protocol: candidateJevProtocolV60Document,
      portfolio: { ...basePortfolio, brokerState: emptyBrokerState },
    })
    expect(capOff).not.toBeNull()
    expect(capOff!.portfolioRiskPolicy).toEqual(v56PortfolioRiskPolicy)
    expect(capOff!.remainingGrossMicros).toBe(250_000_000_000n)
    expect(capOff!.maxPortfolioNetMicros).toBe(166_700_000_000n)
    expect(capOff!.remainingOpenRiskMicros).toBe(3_750_000_000n) // 375 bp of $100,000

    const capForgedOn = entryCapacity(
      {
        protocol: { ...candidateJevProtocolV60Document, equityPolicyHash: '0'.repeat(64) },
        portfolio: { ...basePortfolio, brokerState: emptyBrokerState },
      },
      { xenonRiskScale: xenonTripleRiskSelection },
    )
    expect(capForgedOn).not.toBeNull()
    expect(capForgedOn!.portfolioRiskPolicy).toEqual(v56PortfolioRiskPolicy)
    expect(capForgedOn!.remainingOpenRiskMicros).toBe(3_750_000_000n)

    const capOn = entryCapacity(
      {
        protocol: candidateJevProtocolV60Document,
        portfolio: { ...basePortfolio, brokerState: emptyBrokerState },
      },
      { xenonRiskScale: xenonTripleRiskSelection },
    )
    expect(capOn).not.toBeNull()
    expect(capOn!.portfolioRiskPolicy).toEqual(v60PortfolioRiskPolicy)
    expect(capOn!.remainingGrossMicros).toBe(300_000_000_000n)
    expect(capOn!.maxPortfolioNetMicros).toBe(300_000_000_000n)
    expect(capOn!.remainingOpenRiskMicros).toBe(11_250_000_000n) // 1,125 bp of $100,000

    const uncoveredOn = entryCapacity(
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
      { xenonRiskScale: xenonTripleRiskSelection },
    )
    expect(uncoveredOn).not.toBeNull()
    // Uncovered fallback risk per position = 210 bp ($2,100) of $100,000 -> remaining = $9,150
    expect(uncoveredOn!.remainingOpenRiskMicros).toBe(9_150_000_000n)
    expect(uncoveredOn!.heldClusterDirectionCounts.get('SEMICONDUCTORS:LONG')).toBe(1)

    const uncoveredOff = entryCapacity({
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
    })
    expect(uncoveredOff).not.toBeNull()
    // OFF fallback risk per position = 167 bp ($1,670) of $100,000 inside 375 bp ($3,750) -> remaining = $2,080
    expect(uncoveredOff!.remainingOpenRiskMicros).toBe(2_080_000_000n)
  })

  test('propagates fail-closed 375bp vs explicit 1,125bp open risk budget through composition constrainAllocationCapitalByBracketRisk', () => {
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
    const v60OffCapital = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({ ...common, protocolSchemaVersion: 'bayn.jev.protocol.v60' }),
    )
    const v60OnCapital = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        ...common,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        xenonRiskScale: xenonTripleRiskSelection,
      }),
    )
    // v59 and v60 OFF cap: 375bp of $10,000 = $375 - $15 held = $360 -> 36 shares
    expect(
      Result.getOrThrow(desiredQuantityAtoms(v59Capital, 1.0, 100_000_000n, { precision: common.precision })),
    ).toBe(36_000_000_000n)
    expect(
      Result.getOrThrow(desiredQuantityAtoms(v60OffCapital, 1.0, 100_000_000n, { precision: common.precision })),
    ).toBe(36_000_000_000n)
    // v60 ON cap: 1,125bp of $10,000 = $1,125 - $15 held = $1,110 -> 100 shares (capped by 1.0 weight)
    expect(
      Result.getOrThrow(desiredQuantityAtoms(v60OnCapital, 1.0, 100_000_000n, { precision: common.precision })),
    ).toBe(100_000_000_000n)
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
      xenonRiskScale?:
        | boolean
        | typeof xenonTripleRiskSelection
        | { readonly profile: 'TRIPLE_3X'; readonly flagEnabled: false },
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
        100_000_000n,
        100_000_000n,
        new Map([
          ['stop-1', -BigInt(stopLimitMicros)],
          ['tp-1', -150_000_000n],
        ]),
        {
          closeOnly: false,
          maxBrokerStateAgeMs: 300_000,
          maxNetExposureMicros: '3000000000',
          currentDailyTradedNotionalMicros: '0',
          maxDailyTradedNotionalMicros: null,
          dayStartEquityMicros: '1000000000',
          peakEquityMicros: '1000000000',
          maxDrawdownMicros: '200000000',
          ...(xenonRiskScale === undefined ? {} : { xenonRiskScale }),
        },
      )
    }

    // Held risk = $130.50 - $20.00 = $110.50; plus MU $2.00 = $112.50 == 1,125bp of $1,000.
    expect(Result.isFailure(evalFence('bayn.jev.protocol.v59', '20000000', xenonTripleRiskSelection))).toBe(true)
    // Omitted, OFF, or contradictory selector on v60 MUST stay on 375bp ($37.50) baseline — no 3x bypass!
    expect(evalFence('bayn.jev.protocol.v60', '20000000')).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'open',
        remainingMicros: '37500000',
        projectedMicros: '112500000',
      },
    })
    expect(evalFence('bayn.jev.protocol.v60', '20000000', false)).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'open',
        remainingMicros: '37500000',
        projectedMicros: '112500000',
      },
    })
    expect(evalFence('bayn.jev.protocol.v60', '20000000', { profile: 'TRIPLE_3X', flagEnabled: false })).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'open',
        remainingMicros: '37500000',
        projectedMicros: '112500000',
      },
    })
    // Explicit 3x selector unlocks up to exactly 1,125bp ($112.50).
    expect(Result.isSuccess(evalFence('bayn.jev.protocol.v60', '20000000', xenonTripleRiskSelection))).toBe(true)
    // One micro over 1,125bp must reject on v60 even with 3x enabled.
    expect(evalFence('bayn.jev.protocol.v60', '19999999', xenonTripleRiskSelection)).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'open',
        remainingMicros: '112500000',
        projectedMicros: '112500001',
      },
    })
  })

  test('fails closed to 1x 375bp open risk at final writer fence when readXenonRiskScale errors or dies', async () => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const activeAt = '2026-12-29T15:00:00.000Z'
    const policy = Result.getOrThrow(
      makeExecutionRiskPolicy(accountId, ['AMD', 'MU', 'MSFT', 'AAPL', 'NVDA'], BrokerEnvironment.Sandbox),
    )
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const strat = {
      name: 'jev',
      behaviorHash: '2'.repeat(64),
      parameterHash: '3'.repeat(64),
      parameterSchemaVersion: 'bayn.jev.protocol.v60',
    }
    const brokerIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId,
      }),
    )
    const limits: ExecutionCapitalLimits = {
      maxGrossNotionalMicros: policy.maxGrossExposureMicros,
      maxOrderNotionalMicros: policy.maxOrderNotionalMicros,
      maxPositionNotionalMicros: policy.maxSymbolExposureMicros,
      maxDailyLossMicros: policy.maxDailyLossMicros,
      maxOpenOrders: policy.maxOpenOrders + 4,
    }
    const grant = Result.getOrThrow(
      makeCapitalGrantRecord({
        schemaVersion: 'bayn.capital-grant.v2',
        brokerIdentity,
        authorityGenerationHash: '1'.repeat(64),
        strategy: strat,
        limits: { ...limits, maxOpenOrders: policy.maxOpenOrders },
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
    const intent: Intent = {
      schemaVersion: 'bayn.execution-intent.v5',
      intentId: 'a'.repeat(64),
      authorityGenerationHash: '1'.repeat(64),
      riskDecisionId: '6'.repeat(64),
      strategyName: 'jev',
      cycleId: 'b'.repeat(64),
      decisionHash: 'c'.repeat(64),
      policyHash,
      accountId,
      clientOrderId: `b1_${'C'.repeat(43)}`,
      symbol: 'MU',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      notionalLimitMicros: '100000000',
      limitPriceMicros: '100000000',
      state: IntentState.IoStarted,
      createdAt: activeAt,
      protection: {
        _tag: 'Bracket',
        profitLimitPriceMicros: '115000000',
        stopPriceMicros: '99000000',
        stopLimitPriceMicros: '98000000', // $2 risk on MU
      },
    }
    const readEv: ReadEvidence = {
      requestId: 'v60-fail-closed-test',
      status: 200,
      contentHash: '4'.repeat(64),
      observedAt: activeAt,
    }
    const heldAccount = {
      cryptoStatus: null,
      cryptoFeeTier: null,
      cashReportingQuantumMicros: '1' as const,
      nonMarginableBuyingPowerMicros: null,
      id: accountId,
      status: AccountStatus.Active,
      currency: 'USD' as const,
      cashMicros: '1000000000',
      equityMicros: '1000000000', // $1,000
      lastEquityMicros: '1000000000',
      buyingPowerMicros: '4000000000',
      accountBlocked: false,
      tradingBlocked: false,
      tradeSuspendedByUser: false,
      observedAt: activeAt,
    }
    const heldPositions: readonly Position[] = [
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
    ]
    const heldOrders: readonly Order[] = [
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
        stopPriceMicros: '21000000',
        limitPriceMicros: '20000000', // $110.50 risk + $2.00 MU = $112.50 (1,125bp)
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
    ]
    const baseBrokerRead = {
      account: Effect.succeed({ value: heldAccount, evidence: readEv }),
      positions: Effect.succeed({ value: heldPositions, evidence: readEv }),
      orders: () => Effect.succeed({ value: heldOrders, evidence: readEv }),
      assetBySymbol: (symbol: string) =>
        Effect.succeed({ value: brokerAssetFixture(symbol, activeAt), evidence: readEv }),
      accountConfiguration: Effect.die('unused'),
    } as never
    const runWithSelector = async (readXenonRiskScale: () => Effect.Effect<boolean, Error>) => {
      let posts = 0
      const stored = {
        intent,
        decision: {
          schemaVersion: 'bayn.paper-risk-decision.v1' as const,
          intentId: intent.intentId,
          policyHash: intent.policyHash,
          outcome: RiskOutcome.Approved,
          reasonCodes: [],
          decidedAt: '2026-12-29T14:59:00.001Z',
          expiresAt: '2026-12-29T15:30:00.000Z',
          decisionId: '6'.repeat(64),
          inputHash: 'a'.repeat(64),
        },
        stateVersion: 4,
        updatedAt: activeAt,
      }
      const exit = await Effect.runPromise(
        authorizeFinalBrokerSubmit(
          authority,
          intent,
          Effect.sync(() => {
            posts += 1
          }),
          {
            brokerStateCache: {
              record: () => Effect.void,
              invalidate: Effect.void,
              take: () => Effect.succeed(cachedBrokerStateFixture(heldAccount, heldPositions, heldOrders)),
            },
            verifyBrokerStateVersion: () => Effect.succeed(null),
            brokerRead: submissionProjectionFixture(baseBrokerRead),
            brokerMutation: { submit: () => Effect.die('unused'), cancel: () => Effect.die('unused') },
            intentStore: { read: () => Effect.succeed(Option.some(stored)) } as never,
            mutationStore: { authorizeSubmit: () => Effect.void } as never,
            writerFence: { check: Effect.void, transaction: (eff) => eff },
            persistedCapitalGrants: {
              read: () => Effect.die('unused'),
              lockForSubmit: () => Effect.succeed(grantedCapitalAuthority(grant)),
            },
            riskPolicy: policy,
            readFinalExecutionRiskContext: () =>
              Effect.succeed({
                dailyTradedNotionalMicros: '0',
                dayStartEquityMicros: '1000000000',
                peakEquityMicros: '1000000000',
              }),
            currentUtcInstant: Effect.succeed(activeAt),
            readXenonRiskScale,
          },
        ).pipe(Effect.exit),
      )
      return { exit, posts }
    }

    const failureDetail = (exit: Exit.Exit<unknown, unknown>) => {
      if (Exit.isSuccess(exit)) return undefined
      return exit.cause.reasons.find(Cause.isFailReason)?.error
    }

    const fliptError = await runWithSelector(() => Effect.fail(new Error('flipt unavailable')))
    expect(Exit.isFailure(fliptError.exit)).toBe(true)
    expect(fliptError.posts).toBe(0)
    expect(failureDetail(fliptError.exit)).toMatchObject({
      _tag: 'ProjectedEntryRiskExceeded',
      budget: 'open',
      remainingMicros: '37500000',
    })

    const fliptDefect = await runWithSelector(() => Effect.die(new Error('flipt boom')))
    expect(Exit.isFailure(fliptDefect.exit)).toBe(true)
    expect(fliptDefect.posts).toBe(0)
    expect(failureDetail(fliptDefect.exit)).toMatchObject({
      _tag: 'ProjectedEntryRiskExceeded',
      budget: 'open',
      remainingMicros: '37500000',
    })

    const fliptOn = await runWithSelector(() => Effect.succeed(true))
    expect(Exit.isSuccess(fliptOn.exit)).toBe(true)
    expect(fliptOn.posts).toBe(1)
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
