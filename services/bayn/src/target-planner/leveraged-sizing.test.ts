import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import {
  AccountStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type AccountSnapshot,
  type Position,
  type Reconciliation,
} from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import {
  TargetPlanReason,
  TargetPlanStatus,
  decodeTargetPlanResult,
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  type TargetPlanResult,
  type TargetPlannerInput,
} from './index'

const hash = (digit: string): string => digit.repeat(64)
const accountId = 'paper-account-1'
const signalDate = '2026-07-22'
const observedAt = '2026-07-23T13:29:00.000Z'
const brokerObservedAt = '2026-07-23T13:28:30.000Z'
const pricesObservedAt = '2026-07-23T13:28:00.000Z'
const reconciledAt = '2026-07-23T13:28:45.000Z'
const submissionCutoffAt = '2026-07-23T13:30:00.000Z'
const accountingHash = hash('a')

const reconciliation = (
  account: AccountSnapshot,
  positions: readonly Position[],
  positionsObservedAt: string,
  ordersObservedAt: string,
): Reconciliation => {
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt,
      orders: [],
      ordersObservedAt,
      accountingHash,
    }),
  )
  const material = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: account.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.paper-reconciliation-id.v1',
      material,
    }),
  )
  return {
    ...material,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...material, reconciliationId })),
  }
}

interface LeveragedFixtureOptions {
  readonly targetWeights: Readonly<Record<string, number>>
  readonly priceMicros?: Readonly<Record<string, string>>
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly maximumSymbolWeight?: number
  readonly maximumGrossWeight?: number
  readonly shortSymbols?: readonly string[]
}

const makeFixture = (options: LeveragedFixtureOptions): TargetPlannerInput => {
  const prices =
    options.priceMicros ?? Object.fromEntries(Object.keys(options.targetWeights).map((s) => [s, '100000000']))
  const account: AccountSnapshot = {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: options.equityMicros ?? '100000000000',
    equityMicros: options.equityMicros ?? '100000000000',
    buyingPowerMicros: options.buyingPowerMicros ?? '400000000000',
    observedAt: brokerObservedAt,
  }
  const snapshotId = hash('7')
  const snapshotContentHash = hash('8')
  const priceMaterial = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate,
    observedAt: pricesObservedAt,
    snapshotId,
    snapshotContentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: prices,
    bidPriceMicros: prices,
    askPriceMicros: prices,
  } as const
  const shortEntries =
    options.shortSymbols === undefined || options.shortSymbols.length === 0
      ? undefined
      : Object.fromEntries(
          options.shortSymbols.map((symbol) => [symbol, shortEligibilityFixture(accountId, symbol, observedAt)]),
        )
  return {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: 'jev',
    cycleId: hash('1'),
    decisionHash: hash('2'),
    policyHash: hash('3'),
    accountId,
    signalDate,
    targetWeights: options.targetWeights,
    ...(options.maximumSymbolWeight === undefined ? {} : { maximumSymbolWeight: options.maximumSymbolWeight }),
    ...(options.maximumGrossWeight === undefined ? {} : { maximumGrossWeight: options.maximumGrossWeight }),
    referencePrices: { ...priceMaterial, contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)) },
    brokerState: {
      account,
      positions: [],
      positionsObservedAt: brokerObservedAt,
      orders: [],
      ordersObservedAt: brokerObservedAt,
      accountingHash,
      reconciliation: reconciliation(account, [], brokerObservedAt, brokerObservedAt),
      unknownOrderCount: 0,
    },
    allocationCapitalMicros: account.equityMicros,
    precision: {
      quantityIncrementAtoms: '1000000000',
      priceIncrementMicros: '10000',
      minimumBuyNotionalMicros: '1000000',
    },
    executionTerms: {
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.ImmediateOrCancel,
      priceReference: 'verified-adverse-quote-boundary',
      snapshotId,
      snapshotContentHash,
      maximumBuyQuantityAtoms: Object.fromEntries(Object.keys(prices).map((symbol) => [symbol, '1000000000000000'])),
      maximumSellQuantityAtoms: Object.fromEntries(Object.keys(prices).map((symbol) => [symbol, '1000000000000000'])),
      ...(shortEntries === undefined ? {} : { equityShortEntries: shortEntries }),
    },
    maximumInputAgeMs: 120_000,
    submissionCutoffAt,
    observedAt,
  }
}

const planSuccess = (input: TargetPlannerInput): TargetPlanResult => {
  const result = planTargets(input)
  expect(Result.isSuccess(result)).toBe(true)
  if (Result.isFailure(result)) throw new Error(`${result.failure.operation}:${result.failure.message}`)
  return result.success
}

describe('target-planner protocol-bounded leveraged sizing', () => {
  test('keeps strict <= 1 defaults when maximum bounds are omitted', () => {
    const singleOverOne = planTargets(makeFixture({ targetWeights: { AMD: 1.25 } }))
    expect(Result.isFailure(singleOverOne)).toBe(true)
    if (Result.isFailure(singleOverOne)) {
      expect(singleOverOne.failure.operation).toBe('decode-input')
    }

    const grossOverOne = planSuccess(makeFixture({ targetWeights: { AMD: 0.75, NVDA: 0.75 } }))
    expect(grossOverOne.status).toBe(TargetPlanStatus.Blocked)
    expect(grossOverOne.reason).toBe(TargetPlanReason.InputMismatch)

    const symbolWithoutGross = planTargets(makeFixture({ targetWeights: { AMD: 1.25 }, maximumSymbolWeight: 1.25 }))
    expect(Result.isFailure(symbolWithoutGross)).toBe(true)
    if (Result.isFailure(symbolWithoutGross)) {
      expect(symbolWithoutGross.failure.operation).toBe('decode-input')
    }
  })

  test('plans leveraged v54-style single-symbol long with 4x buying power and round-trips outputHash', () => {
    const plan = planSuccess(
      makeFixture({
        targetWeights: { AMD: 1.25 },
        maximumSymbolWeight: 1.25,
        maximumGrossWeight: 3.8,
        equityMicros: '100000000000',
        buyingPowerMicros: '400000000000',
      }),
    )
    expect(plan.status).toBe(TargetPlanStatus.Planned)
    expect(plan.targets[0]?.targetWeight).toBe(1.25)
    expect(plan.targets[0]?.targetQuantityAtoms).toBe('1250000000000')
    expect(plan.intentTargets[0]?.quantityAtoms).toBe('1250000000000')
    expect(plan.requiredReferenceBuyNotionalMicros).toBe('125000000000')
    expect(plan.residualBuyingPowerMicros).toBe('275000000000')
    const decoded = decodeTargetPlanResult(JSON.parse(JSON.stringify(plan)))
    expect(Result.isSuccess(decoded)).toBe(true)
  })

  test('blocks leveraged entry when buying power is insufficient', () => {
    const plan = planSuccess(
      makeFixture({
        targetWeights: { AMD: 1.25 },
        maximumSymbolWeight: 1.25,
        maximumGrossWeight: 3.8,
        equityMicros: '100000000000',
        buyingPowerMicros: '100000000000',
      }),
    )
    expect(plan.status).toBe(TargetPlanStatus.Blocked)
    expect(plan.reason).toBe(TargetPlanReason.InsufficientBuyingPower)
  })

  test('supports multi-symbol leveraged weights and blocks gross sum exceeding maximumGrossWeight', () => {
    const planned = planSuccess(
      makeFixture({
        targetWeights: { AMD: 1.25, NVDA: 1.25 },
        maximumSymbolWeight: 1.25,
        maximumGrossWeight: 3.8,
      }),
    )
    expect(planned.status).toBe(TargetPlanStatus.Planned)
    expect(planned.requiredReferenceBuyNotionalMicros).toBe('250000000000')

    const overGross = planSuccess(
      makeFixture({
        targetWeights: { AMD: 1.25, NVDA: 1.25 },
        maximumSymbolWeight: 1.25,
        maximumGrossWeight: 2.0,
      }),
    )
    expect(overGross.status).toBe(TargetPlanStatus.Blocked)
    expect(overGross.reason).toBe(TargetPlanReason.InputMismatch)
  })

  test('enforces 150% short collateral on leveraged short targets', () => {
    const plan = planSuccess(
      makeFixture({
        targetWeights: { AMD: -1.25 },
        maximumSymbolWeight: 1.25,
        maximumGrossWeight: 3.8,
        equityMicros: '100000000000',
        buyingPowerMicros: '400000000000',
        shortSymbols: ['AMD'],
      }),
    )
    expect(plan.status).toBe(TargetPlanStatus.Planned)
    expect(plan.targets[0]?.targetQuantityAtoms).toBe('-1250000000000')
    expect(plan.requiredShortCollateralMicros).toBe('187500000000')
    expect(plan.residualBuyingPowerMicros).toBe('212500000000')
    expect(Result.isSuccess(decodeTargetPlanResult(JSON.parse(JSON.stringify(plan))))).toBe(true)

    const insufficient = planSuccess(
      makeFixture({
        targetWeights: { AMD: -1.25 },
        maximumSymbolWeight: 1.25,
        maximumGrossWeight: 3.8,
        equityMicros: '100000000000',
        buyingPowerMicros: '187499999999',
        shortSymbols: ['AMD'],
      }),
    )
    expect(insufficient.status).toBe(TargetPlanStatus.Blocked)
    expect(insufficient.reason).toBe(TargetPlanReason.InsufficientBuyingPower)
  })

  test('preserves byte-for-byte inputHash and outputHash for unleveraged inputs without new fields', () => {
    const input = makeFixture({
      targetWeights: { AMD: 0.5 },
      equityMicros: '100000000000',
      buyingPowerMicros: '100000000000',
    })
    expect('maximumSymbolWeight' in input).toBe(false)
    expect('maximumGrossWeight' in input).toBe(false)
    const plan = planSuccess(input)
    expect(plan.inputHash).toBe(Result.getOrThrow(canonicalHashV1Result(input)))
    const { outputHash, ...material } = plan
    expect(outputHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  })
})
