import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { intradayExecutionModel } from '../strategy/intraday-market'
import { desiredQuantityAtoms, notionalMicros } from '../strategy/execution-model/fixed-point'
import { reconciliationIncompleteRestrictionReason } from './authority'
import { pendingExposureBySymbol } from './pending-exposure'
import {
  decideExecutionMandateAuthority,
  executionAuthorityDisposition,
  decideExecutionMandateCycleTerminalization,
  constrainExecutionTargetAllocationCapitalMicros,
  executionActivationExpiredRestrictionReason,
  executionMandateAllocationCapitalMicros,
  executionMandateCompletedRestrictionReason,
  executionMandateFailureRestrictionPrefix,
  isExecutionCyclePreflightStoreRestriction,
  isExecutionMandateFailureRestriction,
  isExecutionMandateRecoveryRestriction,
  legacyExecutionActivationExpiredRestrictionReason,
  legacyV1CompletedRestrictionReason,
  capitalGrantFromLegacyGeneration,
  capitalGrantKey,
  strategyProtocolCutoverRestrictionReason,
} from './mandate'

test.each([
  ['OBSERVE', 'OBSERVE', 'CLEAR', undefined, 'ObserveClear'],
  ['OBSERVE', 'OBSERVE', 'ACTIVE', reconciliationIncompleteRestrictionReason, 'ObserveIncomplete'],
  ['OBSERVE', 'OBSERVE', 'ACTIVE', 'operator emergency stop', 'ObserveHeld'],
  ['OBSERVE', 'OBSERVE', 'ACTIVE', `reconciliation discrepancy ${'b'.repeat(64)}`, 'ObserveHeld'],
  ['PAPER', 'PAPER', 'CLEAR', undefined, 'ExecutionClear'],
  ['PAPER', 'OBSERVE', 'ACTIVE', 'operator emergency stop', 'ExecutionHeld'],
  ['PAPER', 'OBSERVE', 'ACTIVE', 'reconciliation discrepancy invalid', 'ExecutionHeld'],
  ['PAPER', 'OBSERVE', 'ACTIVE', `reconciliation discrepancy ${'b'.repeat(64)}`, 'ExecutionRecovery'],
  ['PAPER', 'OBSERVE', 'ACTIVE', reconciliationIncompleteRestrictionReason, 'ExecutionRecovery'],
  ['PAPER', 'OBSERVE', 'ACTIVE', legacyV1CompletedRestrictionReason, 'ExecutionRetired'],
  ['PAPER', 'OBSERVE', 'CLEAR', undefined, 'Unbound'],
  ['OBSERVE', 'PAPER', 'CLEAR', undefined, 'Unbound'],
  ['PAPER', 'PAPER', 'ACTIVE', 'operator emergency stop', 'Unbound'],
] as const)('classifies %s %s %s %s as %s', (maximum, effective, kill, reason, expected) => {
  expect(executionAuthorityDisposition({ maximum, effective, kill, ...(reason === undefined ? {} : { reason }) })).toBe(
    expected,
  )
})

describe('executionMandateAllocationCapitalMicros', () => {
  const disjoint = {
    accountEquityMicros: 1_000_000_000n,
    dailyTradedNotionalMicros: 0n,
    maxGrossExposureMicros: 1_100_000_000n,
    maxNetExposureMicros: 1_000_000_000n,
    maxDailyTradedNotionalMicros: null,
    maxAdverseSlippageBps: 0n,
    disjointEntry: true,
    targetWeights: { AMD: 1 },
    signedTargetWeights: { AMD: 1 },
    referencePriceMicros: { AMD: '100000000' },
  }

  test.each([false, true])(
    'prices a fully covered exit at held value across bracket and normalized OCO groups (short=%s)',
    (short) => {
      const positions = [
        {
          symbol: 'NVDA',
          quantityAtoms: short ? '-1000000000' : '1000000000',
          marketValueMicros: short ? '-100000000' : '100000000',
        },
      ]
      const terms = {
        symbol: 'NVDA',
        side: short ? ('BUY' as const) : ('SELL' as const),
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '0',
        intentId: 'a'.repeat(64),
      }
      for (const oco of [false, true]) {
        const openOrders = [
          {
            ...terms,
            brokerOrderId: 'tp',
            ...(oco ? {} : { parentBrokerOrderId: 'parent' }),
            status: 'NEW',
            limitPriceMicros: short ? '85000000' : '115000000',
          },
          {
            ...terms,
            brokerOrderId: 'sl',
            parentBrokerOrderId: oco ? 'tp' : 'parent',
            status: 'PENDING',
            limitPriceMicros: short ? '103000000' : '97000000',
            stopPriceMicros: short ? '102000000' : '98000000',
          },
        ]
        const facts = { ...disjoint, positions, openOrders, signedTargetWeights: { AMD: short ? 1 : -1 } }
        expect(Result.getOrThrow(executionMandateAllocationCapitalMicros(facts))).toBe(1_000_000_000n)
        expect(
          Result.getOrThrow(
            executionMandateAllocationCapitalMicros({ ...facts, maxGrossExposureMicros: 990_000_000n }),
          ),
        ).toBe(890_000_000n)
      }
    },
  )

  test('reserves only the unfilled opening quantity against disjoint gross headroom', () => {
    const working = {
      symbol: 'NVDA',
      side: 'BUY' as const,
      quantityAtoms: '5000000000',
      filledQuantityAtoms: '2000000000',
      limitPriceMicros: '101000000',
      brokerOrderId: 'entry',
      status: 'PARTIALLY_FILLED',
    }
    const facts = {
      ...disjoint,
      maxNetExposureMicros: 2_000_000_000n,
      positions: [{ symbol: 'NVDA', quantityAtoms: '2000000000', marketValueMicros: '200000000' }],
    }
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, openOrders: [working] }))).toBe(
      597_000_000n,
    )
    expect(
      Result.getOrThrow(
        executionMandateAllocationCapitalMicros({ ...facts, openOrders: [{ ...working, status: 'CANCELED' }] }),
      ),
    ).toBe(900_000_000n)
  })

  test('refuses unbounded working commitments and counts independently executable orders under one intent', () => {
    const working = {
      symbol: 'NVDA',
      side: 'BUY' as const,
      filledQuantityAtoms: '0',
      brokerOrderId: 'a',
      status: 'NEW',
      intentId: 'retained-intent',
    }
    const facts = { ...disjoint, positions: [] }
    for (const order of [working, { ...working, quantityAtoms: '1000000000' }]) {
      expect(executionMandateAllocationCapitalMicros({ ...facts, openOrders: [order] })).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'OpenOrderNotionalUnavailable', brokerOrderId: 'a', symbol: 'NVDA' },
      })
    }
    const openOrders = [
      { ...working, notionalMicros: '120000000' },
      { ...working, brokerOrderId: 'b', quantityAtoms: '1000000000', limitPriceMicros: '90000000' },
    ]
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, openOrders }))).toBe(790_000_000n)
  })

  test('prices ungrouped covered simple exits at held mark value and falls back when sum exceeds held', () => {
    const longPos = [{ symbol: 'NVDA', quantityAtoms: '1000000000', marketValueMicros: '100000000' }]
    const covered = pendingExposureBySymbol(longPos, [
      { symbol: 'NVDA', side: 'SELL', group: undefined, amount: 150_000_000n, remainingAtoms: 600_000_000n },
      { symbol: 'NVDA', side: 'SELL', group: undefined, amount: 120_000_000n, remainingAtoms: 400_000_000n },
    ])
    expect(covered.get('NVDA')).toEqual({ buyMicros: 0n, sellMicros: 100_000_000n, openingGrossMicros: 0n })

    const exceeded = pendingExposureBySymbol(longPos, [
      { symbol: 'NVDA', side: 'SELL', group: undefined, amount: 150_000_000n, remainingAtoms: 600_000_000n },
      { symbol: 'NVDA', side: 'SELL', group: undefined, amount: 120_000_000n, remainingAtoms: 500_000_000n },
    ])
    expect(exceeded.get('NVDA')).toEqual({ buyMicros: 0n, sellMicros: 270_000_000n, openingGrossMicros: 270_000_000n })

    const shortPos = [{ symbol: 'QQQ', quantityAtoms: '-1000000000', marketValueMicros: '-100000000' }]
    const shortCovered = pendingExposureBySymbol(shortPos, [
      { symbol: 'QQQ', side: 'BUY', group: undefined, amount: 130_000_000n, remainingAtoms: 1_000_000_000n },
    ])
    expect(shortCovered.get('QQQ')).toEqual({ buyMicros: 100_000_000n, sellMicros: 0n, openingGrossMicros: 0n })
  })

  test('does not double-subtract existing position gross exposure from remaining turnover on disjoint entries', () => {
    const facts = {
      ...disjoint,
      maxDailyTradedNotionalMicros: 1_000_000_000n,
      dailyTradedNotionalMicros: 400_000_000n, // $600 remaining turnover
      positions: [
        {
          symbol: 'NVDA',
          quantityAtoms: '8000000000',
          marketValueMicros: '800000000', // $800 held > $600 remaining turnover
        },
      ],
      referencePriceMicros: { NVDA: '100000000', AMD: '100000000' },
      maxGrossExposureMicros: 2_000_000_000n,
      maxNetExposureMicros: 2_000_000_000n,
      targetWeights: { AMD: 0.5 },
      signedTargetWeights: { AMD: 0.5 },
    }
    // Disjoint entry does not close NVDA, so full $600 remaining turnover funds AMD (up to equity $1000).
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros(facts))).toBe(1_000_000_000n)

    // With tighter remaining turnover ($400), AMD weight 0.5 gets $800 capital (= $400 order notional).
    expect(
      Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, dailyTradedNotionalMicros: 600_000_000n })),
    ).toBe(800_000_000n)

    // Non-disjoint rebalance still rejects held exposure exceeding remaining turnover.
    expect(
      executionMandateAllocationCapitalMicros({
        ...facts,
        disjointEntry: false,
      }),
    ).toEqual(
      Result.fail({
        _tag: 'CurrentExposureExceedsRemainingTurnover',
        currentReferenceGrossExposureMicros: 800_000_000n,
        remainingReferenceTurnoverMicros: 600_000_000n,
      }),
    )
  })

  test('uncapped turnover ignores cumulative volume but retains equity, exposure and position validation', () => {
    const facts = {
      accountEquityMicros: 100_000_000_000n,
      dailyTradedNotionalMicros: 1_018_000_000_000n,
      maxGrossExposureMicros: 100_000_000_000n,
      maxNetExposureMicros: 100_000_000_000n,
      maxDailyTradedNotionalMicros: null,
      maxAdverseSlippageBps: 10n,
      positions: [],
      referencePriceMicros: {},
      targetWeights: { NVDA: 0.2 },
    }
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros(facts))).toBe(100_000_000_000n)
    expect(
      Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, maxNetExposureMicros: 10_000_000_000n })),
    ).toBe(50_000_000_000n)
    expect(
      Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, maxGrossExposureMicros: 8_000_000_000n })),
    ).toBe(40_000_000_000n)
    expect(
      Result.isFailure(
        executionMandateAllocationCapitalMicros({
          ...facts,
          positions: [{ symbol: 'NVDA', quantityAtoms: '1000000000' }],
        }),
      ),
    ).toBe(true)
  })

  test('keeps the recorded partial target at its account weight while the complete order fits remaining turnover', () => {
    const facts = {
      accountEquityMicros: 99_766_030_000n,
      dailyTradedNotionalMicros: 118_742_840_000n,
      maxGrossExposureMicros: 100_000_000_000n,
      maxNetExposureMicros: 100_000_000_000n,
      maxDailyTradedNotionalMicros: 200_000_000_000n,
      maxAdverseSlippageBps: 10n,
      positions: [],
      referencePriceMicros: { AAPL: '335000000' },
      targetWeights: { AAPL: 0.2 },
    }
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros(facts))).toBe(99_766_030_000n)
    expect(
      Result.getOrThrow(
        executionMandateAllocationCapitalMicros({ ...facts, dailyTradedNotionalMicros: 190_000_000_000n }),
      ),
    ).toBe(49_950_049_950n)
    expect(
      Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, maxGrossExposureMicros: 10_000_000_000n })),
    ).toBe(50_000_000_000n)
    expect(
      Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, maxNetExposureMicros: 8_000_000_000n })),
    ).toBe(40_000_000_000n)
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...facts, targetWeights: {} }))).toBe(0n)
    expect(Result.isFailure(executionMandateAllocationCapitalMicros({ ...facts, targetWeights: { AAPL: -0.2 } }))).toBe(
      true,
    )
  })

  test('selects the smallest account, exposure, and remaining-turnover bound', () => {
    const common = {
      accountEquityMicros: 100_000_000_000n,
      dailyTradedNotionalMicros: 0n,
      maxGrossExposureMicros: 1_000_000_000n,
      maxNetExposureMicros: 1_000_000_000n,
      maxDailyTradedNotionalMicros: 1_000_000_000n,
      maxAdverseSlippageBps: 0n,
      positions: [],
      referencePriceMicros: {},
      targetWeights: { SPY: 1 },
    }

    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros(common))).toBe(1_000_000_000n)
    expect(
      Result.getOrThrow(
        executionMandateAllocationCapitalMicros({ ...common, dailyTradedNotionalMicros: 750_000_000n }),
      ),
    ).toBe(250_000_000n)
    expect(
      Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...common, accountEquityMicros: 200_000_000n })),
    ).toBe(200_000_000n)
    expect(
      Result.getOrThrow(
        executionMandateAllocationCapitalMicros({ ...common, dailyTradedNotionalMicros: 1_000_000_001n }),
      ),
    ).toBe(0n)
    expect(Result.getOrThrow(executionMandateAllocationCapitalMicros({ ...common, maxAdverseSlippageBps: 10n }))).toBe(
      999_000_999n,
    )
  })

  test('bounds both sides of a rebalance and rejects exposure that cannot fit the remaining turnover', () => {
    const common = {
      accountEquityMicros: 100_000_000_000n,
      dailyTradedNotionalMicros: 750_000_000n,
      maxGrossExposureMicros: 1_000_000_000n,
      maxNetExposureMicros: 1_000_000_000n,
      maxDailyTradedNotionalMicros: 1_000_000_000n,
      maxAdverseSlippageBps: 0n,
      referencePriceMicros: { SPY: '100000000' },
      targetWeights: { SPY: 1 },
    }
    const scalable = Result.getOrThrow(
      executionMandateAllocationCapitalMicros({
        ...common,
        positions: [{ symbol: 'SPY', quantityAtoms: '1000000000' }],
      }),
    )
    const rejected = executionMandateAllocationCapitalMicros({
      ...common,
      positions: [{ symbol: 'SPY', quantityAtoms: '10000000000' }],
    })

    expect(scalable).toBe(150_000_000n)
    expect(rejected).toEqual(
      Result.fail({
        _tag: 'CurrentExposureExceedsRemainingTurnover',
        currentReferenceGrossExposureMicros: 1_000_000_000n,
        remainingReferenceTurnoverMicros: 250_000_000n,
      }),
    )
  })

  test('caps portfolio capital before planning so each target fits order and symbol limits', () => {
    expect(
      Result.getOrThrow(
        constrainExecutionTargetAllocationCapitalMicros({
          allocationCapitalMicros: 100_000_000_000n,
          maxOrderNotionalMicros: 40_000_000_000n,
          maxSymbolExposureMicros: 50_000_000_000n,
          maxAdverseSlippageBps: 0n,
          targetWeights: { AMD: 0.5, NVDA: 0.5 },
        }),
      ),
    ).toBe(80_000_000_000n)
    expect(
      Result.isFailure(
        constrainExecutionTargetAllocationCapitalMicros({
          allocationCapitalMicros: 100_000_000_000n,
          maxOrderNotionalMicros: 40_000_000_000n,
          maxSymbolExposureMicros: 40_000_000_000n,
          maxAdverseSlippageBps: 0n,
          targetWeights: { AMD: Number.NaN },
        }),
      ),
    ).toBe(true)
  })

  test('uses the planner weight precision when enforcing the actual target notional limit', () => {
    const weight = 0.20000049
    const capital = Result.getOrThrow(
      constrainExecutionTargetAllocationCapitalMicros({
        allocationCapitalMicros: 100_000_000_000n,
        maxOrderNotionalMicros: 20_000_000_000n,
        maxSymbolExposureMicros: 40_000_000_000n,
        maxAdverseSlippageBps: 0n,
        targetWeights: { AAPL: weight },
      }),
    )
    const quantity = Result.getOrThrow(
      desiredQuantityAtoms(capital, weight, 1_000_000n, {
        precision: { ...intradayExecutionModel.precision, quantityIncrementAtoms: '1000' },
      }),
    )
    expect(Result.getOrThrow(notionalMicros(quantity, 1_000_000n))).toBeLessThanOrEqual(20_000_000_000n)
  })
})

describe('execution mandate decisions', () => {
  test('recognizes only canonical and exact legacy system failure restrictions', () => {
    expect(isExecutionMandateFailureRestriction('reconciliation discrepancy ' + 'a'.repeat(64))).toBe(true)
    expect(isExecutionMandateFailureRestriction('reconciliation discrepancy unknown')).toBe(false)
    expect(isExecutionMandateFailureRestriction('reconciliation discrepancy ' + 'a'.repeat(64) + ' extra')).toBe(false)
    const cycleId = 'a'.repeat(64)
    const intentId = 'b'.repeat(64)

    expect(
      isExecutionMandateFailureRestriction(
        `${executionMandateFailureRestrictionPrefix} bound cycle blocked: BLOCKED_RISK`,
      ),
    ).toBe(true)
    expect(
      isExecutionMandateFailureRestriction(
        'PAPER autonomous cycle loop restricted effective authority: bound cycle blocked: BLOCKED_RISK',
      ),
    ).toBe(true)
    expect(
      isExecutionMandateFailureRestriction(
        `bound PAPER cycle ${cycleId} restricted effective authority: intent ${intentId} submit settled denied`,
      ),
    ).toBe(true)
    expect(
      isExecutionMandateFailureRestriction(
        `bound PAPER cycle ${cycleId} restricted effective authority: intent ${intentId} ended REJECTED`,
      ),
    ).toBe(true)
    expect(isExecutionMandateFailureRestriction('operator requested PAPER stop')).toBe(false)
    expect(
      isExecutionMandateFailureRestriction(
        `bound PAPER cycle ${cycleId} restricted effective authority: intent ${intentId} ended FILLED`,
      ),
    ).toBe(false)
    expect(
      isExecutionMandateFailureRestriction(
        `bound PAPER cycle ${cycleId.slice(1)} restricted effective authority: intent ${intentId} submit settled denied`,
      ),
    ).toBe(false)
    expect(isExecutionMandateRecoveryRestriction(reconciliationIncompleteRestrictionReason)).toBe(true)
    expect(isExecutionMandateRecoveryRestriction('operator requested PAPER stop')).toBe(false)
    expect(
      isExecutionCyclePreflightStoreRestriction(
        `${executionMandateFailureRestrictionPrefix} recover-cycle: oldest unfinished mutation cycle read failed`,
      ),
    ).toBe(true)
    expect(
      isExecutionCyclePreflightStoreRestriction(
        `${executionMandateFailureRestrictionPrefix} recover-cycle: durable submit recovery read failed`,
      ),
    ).toBe(false)
  })

  test('adapts legacy qualification history and research history to one grant boundary', () => {
    const qualified = capitalGrantFromLegacyGeneration({
      schemaVersion: 'bayn.paper-authority-generation.v2',
      qualificationRunId: 'a'.repeat(64),
      qualificationLockId: 'b'.repeat(64),
      qualificationResultHash: 'c'.repeat(64),
    })
    const research = capitalGrantFromLegacyGeneration({
      schemaVersion: 'bayn.paper-authority-generation.v3',
      grant: { _tag: 'Research', planHash: 'd'.repeat(64) },
    })

    expect(qualified).toEqual({
      _tag: 'Qualified',
      qualification: {
        runId: 'a'.repeat(64),
        lockId: 'b'.repeat(64),
        resultHash: 'c'.repeat(64),
      },
    })
    expect(capitalGrantKey(qualified)).toBe('a'.repeat(64))
    expect(capitalGrantKey(research)).toBe('d'.repeat(64))
  })

  test('keeps the entry cycle active through holding and terminalizes only after close evidence', () => {
    const cutoff = '2026-09-01T13:00:00.000Z'
    expect(
      decideExecutionMandateCycleTerminalization({
        closeOnly: false,
        observedAt: '2026-08-31T20:00:00.000Z',
        entryCutoffAt: cutoff,
        entryHasUnsuccessfulIntent: true,
        entrySettledWithoutFill: false,
      }),
    ).toEqual({ _tag: 'WaitForClose' })
    expect(
      decideExecutionMandateCycleTerminalization({
        closeOnly: false,
        observedAt: '2026-08-31T20:00:00.000Z',
        entryCutoffAt: cutoff,
        entryHasUnsuccessfulIntent: false,
        entrySettledWithoutFill: true,
      }),
    ).toEqual({ _tag: 'Complete' })
    expect(
      decideExecutionMandateCycleTerminalization({
        closeOnly: true,
        observedAt: cutoff,
        entryCutoffAt: cutoff,
        entryHasUnsuccessfulIntent: false,
        entrySettledWithoutFill: false,
      }),
    ).toEqual({ _tag: 'Complete' })
    expect(
      decideExecutionMandateCycleTerminalization({
        closeOnly: true,
        observedAt: cutoff,
        entryCutoffAt: cutoff,
        entryHasUnsuccessfulIntent: true,
        entrySettledWithoutFill: false,
      }),
    ).toEqual({ _tag: 'Block' })
    expect(
      decideExecutionMandateCycleTerminalization({
        closeOnly: false,
        observedAt: cutoff,
        entryCutoffAt: cutoff,
        entryHasUnsuccessfulIntent: true,
        entrySettledWithoutFill: false,
      }),
    ).toEqual({ _tag: 'Block' })
  })

  test('activates, rearms, and resumes only from their exact durable authority states', () => {
    const common = {
      sourceGenerationHash: 'a'.repeat(64),
      currentGenerationMatchesRequest: false,
    }
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: common.sourceGenerationHash,
        maximum: 'OBSERVE',
        effective: 'OBSERVE',
        kill: 'CLEAR',
      }),
    ).toEqual(Result.succeed({ _tag: 'Activate' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'PAPER',
        kill: 'CLEAR',
        currentGenerationMatchesRequest: true,
      }),
    ).toEqual(Result.succeed({ _tag: 'Resume' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'OBSERVE',
        kill: 'ACTIVE',
        reason: 'PAPER autonomous cycle loop restricted effective authority: build-decision failed',
      }),
    ).toEqual(Result.succeed({ _tag: 'Rearm' }))
    for (const reason of [
      'reconciliation discrepancy ' + 'a'.repeat(64),
      executionActivationExpiredRestrictionReason,
      executionMandateCompletedRestrictionReason,
      legacyExecutionActivationExpiredRestrictionReason,
      legacyV1CompletedRestrictionReason,
    ]) {
      expect(
        decideExecutionMandateAuthority({
          ...common,
          generationHash: 'b'.repeat(64),
          maximum: 'PAPER',
          effective: 'OBSERVE',
          kill: 'ACTIVE',
          reason,
        }),
      ).toEqual(Result.succeed({ _tag: 'Rearm' }))
    }
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'OBSERVE',
        kill: 'ACTIVE',
        currentGenerationMatchesRequest: true,
        reason: 'reconciliation discrepancy ' + 'a'.repeat(64),
      }),
    ).toEqual(Result.succeed({ _tag: 'ResumeRestricted' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'OBSERVE',
        kill: 'ACTIVE',
        currentGenerationMatchesRequest: true,
        reason: `${executionMandateFailureRestrictionPrefix} recover-cycle: oldest unfinished mutation cycle read failed`,
      }),
    ).toEqual(Result.succeed({ _tag: 'Rearm' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'OBSERVE',
        kill: 'ACTIVE',
        reason: reconciliationIncompleteRestrictionReason,
      }),
    ).toEqual(Result.succeed({ _tag: 'Rearm' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'OBSERVE',
        kill: 'ACTIVE',
        currentGenerationMatchesRequest: true,
        reason: reconciliationIncompleteRestrictionReason,
      }),
    ).toEqual(Result.succeed({ _tag: 'Rearm' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'b'.repeat(64),
        maximum: 'PAPER',
        effective: 'OBSERVE',
        kill: 'ACTIVE',
        currentGenerationMatchesRequest: true,
        reason: `bound PAPER cycle ${'c'.repeat(64)} restricted effective authority: intent ${'d'.repeat(64)} submit settled denied`,
      }),
    ).toEqual(Result.succeed({ _tag: 'ResumeRestricted' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        generationHash: 'c'.repeat(64),
        maximum: 'PAPER',
        effective: 'PAPER',
        kill: 'CLEAR',
      }),
    ).toEqual(Result.succeed({ _tag: 'Rearm' }))
  })

  test('rearms only the exact retired-generation protocol cutover clamp', () => {
    const cutover = {
      generationHash: 'b'.repeat(64),
      sourceGenerationHash: 'a'.repeat(64),
      maximum: 'PAPER' as const,
      effective: 'OBSERVE' as const,
      kill: 'ACTIVE' as const,
      currentGenerationMatchesRequest: false,
      reason: strategyProtocolCutoverRestrictionReason,
    }
    expect(decideExecutionMandateAuthority(cutover)).toEqual(Result.succeed({ _tag: 'Rearm' }))
    for (const rejected of [
      { ...cutover, reason: 'operator kill' },
      { ...cutover, reason: `${strategyProtocolCutoverRestrictionReason} extra` },
      { ...cutover, currentGenerationMatchesRequest: true },
      { ...cutover, sourceGenerationHash: cutover.generationHash },
      { ...cutover, maximum: 'OBSERVE' as const },
      { ...cutover, kill: 'CLEAR' as const },
    ]) {
      expect(decideExecutionMandateAuthority(rejected)).toEqual(Result.fail({ _tag: 'IdentityDrift' }))
    }
  })

  test('does not rearm an operator kill, an unchanged source generation, or unknown authority state', () => {
    const common = {
      generationHash: 'b'.repeat(64),
      sourceGenerationHash: 'a'.repeat(64),
      maximum: 'PAPER' as const,
      effective: 'OBSERVE' as const,
      kill: 'ACTIVE' as const,
      currentGenerationMatchesRequest: false,
    }
    expect(decideExecutionMandateAuthority({ ...common, reason: 'operator kill' })).toEqual(
      Result.fail({ _tag: 'IdentityDrift' }),
    )
    expect(
      decideExecutionMandateAuthority({
        ...common,
        sourceGenerationHash: common.generationHash,
        reason: 'PAPER autonomous cycle loop restricted effective authority: build-decision failed',
      }),
    ).toEqual(Result.fail({ _tag: 'IdentityDrift' }))
    expect(
      decideExecutionMandateAuthority({
        ...common,
        sourceGenerationHash: common.generationHash,
        maximum: 'PAPER',
        effective: 'PAPER',
        kill: 'CLEAR',
      }),
    ).toEqual(Result.fail({ _tag: 'IdentityDrift' }))
    expect(decideExecutionMandateAuthority(common)).toEqual(Result.fail({ _tag: 'IdentityDrift' }))
  })

  test('rejects source-generation drift instead of activating over unknown OBSERVE history', () => {
    const result = decideExecutionMandateAuthority({
      generationHash: 'c'.repeat(64),
      sourceGenerationHash: 'a'.repeat(64),
      maximum: 'OBSERVE',
      effective: 'OBSERVE',
      kill: 'CLEAR',
      currentGenerationMatchesRequest: false,
    })
    expect(result).toEqual(Result.fail({ _tag: 'IdentityDrift' }))
  })

  test('rearms a matching OBSERVE generation only for an incomplete reconciliation', () => {
    const facts = {
      generationHash: 'a'.repeat(64),
      sourceGenerationHash: 'a'.repeat(64),
      maximum: 'OBSERVE' as const,
      effective: 'OBSERVE' as const,
      kill: 'ACTIVE' as const,
      currentGenerationMatchesRequest: false,
      reason: reconciliationIncompleteRestrictionReason,
    }
    expect(decideExecutionMandateAuthority(facts)).toEqual(Result.succeed({ _tag: 'Rearm' }))
    for (const change of [
      { reason: 'operator hold' },
      { reason: 'unknown restriction' },
      { sourceGenerationHash: 'b'.repeat(64) },
    ]) {
      expect(decideExecutionMandateAuthority({ ...facts, ...change })).toEqual(Result.fail({ _tag: 'IdentityDrift' }))
    }
  })
})

test('the approved fee hold can only request one mandate-bound OBSERVE successor', () => {
  const held = {
    maximum: 'OBSERVE',
    effective: 'OBSERVE',
    kill: 'ACTIVE',
    version: 2006,
    generationHash: 'e5c4f69f351df391be18f300567f1eaa1dede32b28a01894231adb1213edb7d7',
    sourceGenerationHash: 'e5c4f69f351df391be18f300567f1eaa1dede32b28a01894231adb1213edb7d7',
    reason: 'reconciliation discrepancy cf9a4fb90ac94c80dadf4d702be8e6fd9e557e19c799fd4595b97337a9097f80',
    requestHash: 'e9cdb9e2063adc8804b3d7bebfa90a86d960168426c035cc22fbabcef542b8dc',
    currentGenerationMatchesRequest: false,
  } as const
  expect(executionAuthorityDisposition(held)).toBe('ObserveFeeRecovery')
  expect(decideExecutionMandateAuthority(held)).toEqual(
    Result.succeed({
      _tag: 'Rearm',
      feeRecoveryGenerationHash: '6160f6a01eddd81c26b2da9c582469e485c247ee169e303eaeb57dec2bdfee8b',
    }),
  )
  for (const change of [
    { version: 2007 },
    { generationHash: 'a'.repeat(64) },
    { reason: 'operator hold' },
    { reason: 'reconciliation discrepancy ' + 'b'.repeat(64) },
    { requestHash: 'c'.repeat(64) },
    { sourceGenerationHash: 'd'.repeat(64) },
    { effective: 'PAPER' },
  ] as const) {
    expect(Result.isFailure(decideExecutionMandateAuthority({ ...held, ...change }))).toBe(true)
  }
  const { requestHash: _request, ...unconfigured } = held
  expect(executionAuthorityDisposition(unconfigured)).toBe('ObserveHeld')
  expect(Result.isFailure(decideExecutionMandateAuthority(unconfigured))).toBe(true)
})
