import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { getNextSnapshot } from 'xstate'

import { decideJevExit, JevExitReason } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { jevPricingQuery } from '../jev/runtime'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { quantityScale } from '../quantity'
import {
  alpacaEntryProtectionMethod,
  decidePositionProtection,
  entryBracketProtection,
  hasExecutableStopLimitGapBreach,
  positionProtectionMachine,
  protectionLookupAllowed,
  resolveEntryBracketProtection,
  selectProtectionCancelOrder,
  type ProtectionOrderState,
} from './position-protection'
import { legacyOrderV2SchemaVersion } from './legacy-wire'
import { OrderSide, OrderStatus, OrderType, TimeInForce, type Order } from './contracts'

const fixture = nativeJevFixture(JevPurpose.Manage)
if (fixture.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected a held position')
const plan = Result.getOrThrow(jevManagedExitPlan(fixture.portfolio))
if (plan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected a current JEV exit plan')
const observedAt = '2026-10-19T15:00:00.000Z'
const armed: ProtectionOrderState = {
  _tag: 'Armed',
  intentId: 'protection',
  method: 'OCO',
  quantityAtoms: 5_000_000_000n,
  stopPriceMicros: BigInt(plan.levels.stopPriceMicros),
  stopLimitPriceMicros: BigInt(plan.levels.stopLimitPriceMicros),
  profitLimitPriceMicros: BigInt(plan.levels.profitLimitPriceMicros),
}
const input = {
  plan,
  entry: { _tag: 'Settled' as const },
  quantityAtoms: 5_000_000_000n,
  protection: armed,
  exitDue: false,
  observedAt,
}

test('broker capabilities distinguish crypto, regular whole shares, fractions and extended hours', () => {
  expect(alpacaEntryProtectionMethod('BTC/USD', 1n, observedAt)).toBe('STOP_LIMIT')
  expect(alpacaEntryProtectionMethod('AAPL', 5_000_000_000n, observedAt)).toBe('BRACKET')
  expect(alpacaEntryProtectionMethod('AAPL', 500_000_000n, observedAt)).toBe('STOP_LIMIT')
  expect(alpacaEntryProtectionMethod('AAPL', 5_000_000_000n, '2026-10-19T22:00:00.000Z')).toBe('APPLICATION')
})

test('a verified native group keeps exact fractional inventory after a partial profit fill', () => {
  const quantityAtoms = 4_500_000_000n
  for (const method of ['BRACKET', 'OCO'] as const) {
    expect(
      decidePositionProtection({
        ...input,
        quantityAtoms,
        protection: { ...armed, method, quantityAtoms },
      }),
    ).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })
  }
  expect(decidePositionProtection({ ...input, quantityAtoms, protection: { _tag: 'Absent' } })).toEqual({
    _tag: 'Arm',
    method: 'STOP_LIMIT',
    quantityAtoms,
  })
})

test('fractional native coverage still requires exact healthy terms, equity regular hours and no exit latch', () => {
  const quantityAtoms = 4_500_000_000n
  for (const method of ['BRACKET', 'OCO'] as const) {
    const fractional = { ...input, quantityAtoms, protection: { ...armed, method, quantityAtoms } }
    for (const changed of [
      { ...fractional, protection: { ...fractional.protection, quantityAtoms: quantityAtoms - 1n } },
      { ...fractional, protection: { ...fractional.protection, stopPriceMicros: 1n } },
      { ...fractional, protection: { ...fractional.protection, stopLimitPriceMicros: 1n } },
      { ...fractional, protection: { ...fractional.protection, profitLimitPriceMicros: null } },
      { ...fractional, observedAt: '2026-10-19T22:00:00.000Z' },
      { ...fractional, plan: { ...plan, levels: { ...plan.levels, symbol: 'BTC/USD' } } },
      { ...fractional, exitDue: true },
    ]) {
      expect(decidePositionProtection(changed)).toEqual({ _tag: 'CancelProtection', intentId: 'protection' })
    }
    expect(
      decidePositionProtection({ ...fractional, protection: { _tag: 'Unknown', intentId: 'protection' } }),
    ).toEqual({ _tag: 'Recover', intentId: 'protection' })
  }
})

test('an unknown submission or cancellation prevents every new sell', () => {
  expect(decidePositionProtection({ ...input, exitDue: true, protection: { _tag: 'Unknown', intentId: 'p' } })).toEqual(
    { _tag: 'Recover', intentId: 'p' },
  )
  expect(
    decidePositionProtection({ ...input, exitDue: true, protection: { _tag: 'Canceling', intentId: 'p' } }),
  ).toEqual({ _tag: 'Wait', reason: 'CANCEL_PENDING' })
})

test('a partial entry is canceled before protection is sized to its confirmed inventory', () => {
  expect(
    decidePositionProtection({
      ...input,
      entry: { _tag: 'Working', intentId: 'entry' },
      protection: { _tag: 'Absent' },
    }),
  ).toEqual({ _tag: 'CancelEntry', intentId: 'entry' })
  expect(decidePositionProtection({ ...input, protection: { _tag: 'Absent' } })).toEqual({
    _tag: 'Arm',
    method: 'OCO',
    quantityAtoms: 5_000_000_000n,
  })
})

test('a profit or time exit must settle existing protection before it can sell', () => {
  expect(decidePositionProtection({ ...input, exitDue: true })).toEqual({
    _tag: 'CancelProtection',
    intentId: 'protection',
  })
  expect(decidePositionProtection({ ...input, exitDue: true, protection: { _tag: 'Absent' } })).toEqual({
    _tag: 'Liquidate',
    quantityAtoms: 5_000_000_000n,
  })
})

test('fills racing a cancellation change the residual quantity instead of causing a duplicate full close', () => {
  expect(
    decidePositionProtection({
      ...input,
      exitDue: true,
      quantityAtoms: 2_000_000_000n,
      protection: { _tag: 'Absent' },
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: 2_000_000_000n })
  expect(
    decidePositionProtection({ ...input, exitDue: true, quantityAtoms: 0n, protection: { _tag: 'Absent' } }),
  ).toEqual({ _tag: 'Complete' })
})

test('price tampering, quantity drift and the end of regular hours invalidate the armed claim', () => {
  expect(decidePositionProtection(input)).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })
  expect(decidePositionProtection({ ...input, quantityAtoms: 4_000_000_000n })).toEqual({
    _tag: 'CancelProtection',
    intentId: 'protection',
  })
  expect(decidePositionProtection({ ...input, protection: { ...armed, stopPriceMicros: 1n } })).toEqual({
    _tag: 'CancelProtection',
    intentId: 'protection',
  })
  expect(decidePositionProtection({ ...input, observedAt: '2026-10-19T22:00:00.000Z' })).toEqual({
    _tag: 'CancelProtection',
    intentId: 'protection',
  })
})

test('a negative or unbound position never becomes completed or authorizes an extra sell', () => {
  expect(decidePositionProtection({ ...input, quantityAtoms: -1n, protection: { _tag: 'Absent' } })).toEqual({
    _tag: 'Block',
    reason: 'NEGATIVE_POSITION',
  })
  expect(decidePositionProtection({ ...input, quantityAtoms: BigInt(plan.maximumQuantityAtoms) + 1n })).toEqual({
    _tag: 'Block',
    reason: 'UNBOUND_POSITION',
  })
})

test('only a fill-anchored bracket with bounded residual and no exit can re-anchor', () => {
  const bracket = { ...armed, method: 'BRACKET' as const, stopPriceMicros: 1n }
  const orphan = { _tag: 'Orphaned' as const, intentId: 'protection', bracketOwner: true }
  for (const protection of [bracket, orphan]) {
    const facts = { ...input, fillAnchored: true, protection }
    expect(decidePositionProtection(facts)).toEqual({ _tag: 'ReanchorProtection', intentId: 'protection' })
    for (const change of [{ fillAnchored: false }, { exitDue: true }, { quantityAtoms: 0n }]) {
      expect(decidePositionProtection({ ...facts, ...change })).toEqual({
        _tag: 'CancelProtection',
        intentId: 'protection',
      })
    }
  }
  expect(
    decidePositionProtection({ ...input, fillAnchored: true, protection: { ...orphan, bracketOwner: false } })._tag,
  ).toBe('CancelProtection')
})

test('overlapping owners block and an orphan order cannot reach arm, completion, or liquidation', () => {
  for (const quantityAtoms of [0n, input.quantityAtoms]) {
    for (const exitDue of [true, false]) {
      expect(
        decidePositionProtection({ ...input, quantityAtoms, exitDue, protection: { _tag: 'Overlapping' } })._tag,
      ).toBe('Block')
      expect(
        decidePositionProtection({
          ...input,
          quantityAtoms,
          exitDue,
          protection: {
            _tag: 'Orphaned',
            intentId: 'protection',
            bracketOwner: false,
          },
        })._tag,
      ).toBe('CancelProtection')
    }
  }
})

test('application-only protection waits and an unsettled entry cannot arm new coverage', () => {
  const facts = { ...input, protection: { _tag: 'Absent' as const } }
  expect(decidePositionProtection({ ...facts, observedAt: '2026-10-19T22:00:00.000Z' })).toEqual({
    _tag: 'Wait',
    reason: 'APPLICATION_ONLY',
  })
  for (const protection of [
    facts.protection,
    armed,
    { _tag: 'Orphaned', intentId: 'protection', bracketOwner: false },
  ] as const) {
    const waiting = { ...facts, entry: { _tag: 'Working' as const, intentId: 'entry' }, quantityAtoms: 0n, protection }
    expect(decidePositionProtection(waiting)).toEqual({ _tag: 'Wait', reason: 'ENTRY_UNFILLED' })
    expect(decidePositionProtection({ ...waiting, exitDue: true })).toEqual({ _tag: 'CancelEntry', intentId: 'entry' })
  }
})

test('lookup is due only after the consistency delay, and arm/terminal decisions cannot consume lookup events', () => {
  for (const phase of ['Unknown', 'Canceling'] as const) {
    expect(protectionLookupAllowed(phase, false)).toBe(false)
    expect(protectionLookupAllowed(phase, true)).toBe(true)
  }
  const check = { type: 'CHECK_LOOKUP', due: true } as const
  const observe = { type: 'OBSERVE', facts: input, exposure: input.quantityAtoms, method: 'BRACKET' } as const
  for (const state of Object.values(positionProtectionMachine.states)) {
    const current = positionProtectionMachine.resolveState({ value: state.key })
    if (state.type === 'final') {
      expect(getNextSnapshot(positionProtectionMachine, current, observe)).toBe(current)
      expect(current.can(observe)).toBe(false)
    }
    if (state.key !== 'Unknown' && state.key !== 'Canceling') {
      expect(getNextSnapshot(positionProtectionMachine, current, check)).toBe(current)
      expect(current.can(check)).toBe(false)
    }
  }
})

test('resolveEntryBracketProtection preserves static terms when omitted and adapts only stopLimitPriceMicros for LONG and SHORT', () => {
  const staticLong = entryBracketProtection('AAPL', '5000000000', observedAt, plan)
  expect(Result.getOrThrow(resolveEntryBracketProtection('AAPL', '5000000000', observedAt, plan))).toEqual(staticLong)

  const adaptiveLong = Result.getOrThrow(
    resolveEntryBracketProtection('AAPL', '5000000000', observedAt, plan, {
      priorBarRangeBps: 40,
      displayedSpreadBps: 2,
    }),
  )
  expect(adaptiveLong?._tag).toBe('Bracket')
  expect(adaptiveLong?.stopPriceMicros).toBe(plan.levels.stopPriceMicros)
  expect(adaptiveLong?.profitLimitPriceMicros).toBe(plan.levels.profitLimitPriceMicros)
  expect(BigInt(adaptiveLong!.stopLimitPriceMicros)).toBeLessThanOrEqual(BigInt(adaptiveLong!.stopPriceMicros))
  expect(adaptiveLong?.stopLimitPriceMicros).not.toBe(plan.levels.stopLimitPriceMicros)

  const opening = Result.getOrThrow(shortNativeEntryFixture('jev-native-test'))
  const shortPlan = opening.decision.exitPolicy.plans['AAPL']
  if (shortPlan === undefined) throw new Error('Expected short exit plan')
  const staticShort = entryBracketProtection('AAPL', '-5000000000', observedAt, shortPlan)
  expect(Result.getOrThrow(resolveEntryBracketProtection('AAPL', '-5000000000', observedAt, shortPlan))).toEqual(
    staticShort,
  )
  const adaptiveShort = Result.getOrThrow(
    resolveEntryBracketProtection('AAPL', '-5000000000', observedAt, shortPlan, {
      priorBarRangeBps: 20,
      displayedSpreadBps: 50,
    }),
  )
  expect(adaptiveShort?._tag).toBe('EquityShortBracket')
  expect(adaptiveShort?.stopPriceMicros).toBe(shortPlan.levels.stopPriceMicros)
  expect(adaptiveShort?.profitLimitPriceMicros).toBe(shortPlan.levels.profitLimitPriceMicros)
  expect(BigInt(adaptiveShort!.stopLimitPriceMicros)).toBeGreaterThanOrEqual(BigInt(adaptiveShort!.stopPriceMicros))

  // Fails closed on invalid policy or non-whole/extended-hours returns undefined.
  expect(
    Result.isFailure(
      resolveEntryBracketProtection('AAPL', '5000000000', observedAt, plan, {
        priorBarRangeBps: -1,
        displayedSpreadBps: 2,
      }),
    ),
  ).toBe(true)
  expect(
    Result.getOrThrow(
      resolveEntryBracketProtection('AAPL', '500000000', observedAt, plan, {
        priorBarRangeBps: 40,
        displayedSpreadBps: 2,
      }),
    ),
  ).toBeUndefined()
})

test('whole-share long and short partial residuals arm exact-quantity OCO protection', () => {
  const shortOpening = Result.getOrThrow(shortNativeEntryFixture('short-partial-protection-test'))
  const shortPlan = shortOpening.decision.exitPolicy.plans['AAPL']
  if (shortPlan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short exit plan')
  const longPlan = { ...plan, maximumQuantityAtoms: (300n * quantityScale).toString() }
  const wideShortPlan = { ...shortPlan, maximumQuantityAtoms: (300n * quantityScale).toString() }

  expect(
    decidePositionProtection({
      plan: longPlan,
      entry: { _tag: 'Settled' },
      quantityAtoms: 277n * quantityScale,
      protection: { _tag: 'Absent' },
      exitDue: false,
      minimumProtectionQuantityAtoms: quantityScale,
      fractionalProtectionSupported: false,
      observedAt,
    }),
  ).toEqual({
    _tag: 'Arm',
    method: 'OCO',
    quantityAtoms: 277n * quantityScale,
  })

  expect(
    decidePositionProtection({
      plan: wideShortPlan,
      entry: { _tag: 'Settled' },
      quantityAtoms: -297n * quantityScale,
      protection: { _tag: 'Absent' },
      exitDue: false,
      minimumProtectionQuantityAtoms: quantityScale,
      fractionalProtectionSupported: false,
      observedAt,
    }),
  ).toEqual({
    _tag: 'Arm',
    method: 'OCO',
    quantityAtoms: 297n * quantityScale,
  })
})

test('sub-minimum, fractional non-viable, and zero-notional dust residuals liquidate immediately', () => {
  const shortOpening = Result.getOrThrow(shortNativeEntryFixture('short-nonviable-protection-test'))
  const shortPlan = shortOpening.decision.exitPolicy.plans['AAPL']
  if (shortPlan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short exit plan')

  // Sub-minimum explicit threshold
  expect(
    decidePositionProtection({
      ...input,
      quantityAtoms: 500_000_000n,
      protection: { _tag: 'Absent' },
      minimumProtectionQuantityAtoms: quantityScale,
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: 500_000_000n })

  // Fractional SHORT equity fails closed even when caller omits fractionalProtectionSupported
  for (const qty of [500_000_000n, 1_500_000_000n]) {
    expect(
      decidePositionProtection({
        plan: shortPlan,
        entry: { _tag: 'Settled' },
        quantityAtoms: -qty,
        protection: { _tag: 'Absent' },
        exitDue: false,
        observedAt,
      }),
    ).toEqual({ _tag: 'Liquidate', quantityAtoms: qty })
  }

  // Fractional LONG equity with fractionalProtectionSupported: false fails closed
  expect(
    decidePositionProtection({
      ...input,
      quantityAtoms: 1_500_000_000n,
      protection: { _tag: 'Absent' },
      fractionalProtectionSupported: false,
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: 1_500_000_000n })

  // Zero-notional dust fill fails closed (cannot satisfy PositiveMicros)
  expect(
    decidePositionProtection({
      ...input,
      quantityAtoms: 1n,
      protection: { _tag: 'Absent' },
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: 1n })
})

test('breach-on-partial exits immediately to LiquidateResidual for long and short absent protection', () => {
  const held = nativeJevFixture(JevPurpose.Manage, '2026-09-04T14:30:32.000Z')
  if (held.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const heldPlan = Result.getOrThrow(jevManagedExitPlan(held.portfolio))
  const triggerAt = held.observation.payload.observedAt
  const query = Result.getOrThrow(
    jevPricingQuery(
      held.draft,
      held.protocol,
      held.snapshot.manifest.calendar,
      triggerAt,
      ['AAPL'],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeIntradayMomentumTestSnapshot(held.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 })
  const stopPrice = Number(heldPlan.levels.stopPriceMicros) / 1_000_000
  const iexSingleSided = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) => ({
        ...quote,
        feed: 'iex' as const,
        bidPrice: stopPrice - 0.1,
        askPrice: stopPrice + 0.1,
        bidSize: 100,
        askSize: 100,
      })),
    },
    query,
  ).snapshot
  const exitTarget = Result.getOrThrow(
    decideJevExit({
      cycleId: held.draft.identity.cycleId,
      sessionDate: held.snapshot.manifest.sessionDate,
      protocol: held.protocol,
      portfolio: held.portfolio,
      observedAt: triggerAt,
      trigger: {
        reason: JevExitReason.ProtectiveStop,
        manifest: iexSingleSided.manifest,
        rows: Result.getOrThrow(persistIntradayRecordRows(iexSingleSided)),
      },
    }),
  )

  // Absent protection on a breached partial fill liquidates immediately even for single-sided IEX quote.
  expect(
    decidePositionProtection({
      plan: heldPlan,
      entry: { _tag: 'Settled' },
      quantityAtoms: 2n * quantityScale,
      protection: { _tag: 'Absent' },
      exitDue: false,
      exitTarget,
      observedAt,
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: 2n * quantityScale })

  const shortOpening = Result.getOrThrow(shortNativeEntryFixture('short-breach-absent-test'))
  const shortPlan = shortOpening.decision.exitPolicy.plans['AAPL']
  if (shortPlan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short exit plan')
  expect(
    decidePositionProtection({
      plan: shortPlan,
      entry: { _tag: 'Settled' },
      quantityAtoms: -2n * quantityScale,
      protection: { _tag: 'Absent' },
      exitDue: false,
      exitTarget,
      observedAt,
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: 2n * quantityScale })
})

test('selectProtectionCancelOrder deterministically prioritizes partial fills then LIMIT regardless of UUID order', () => {
  const baseOrder = (overrides: Partial<Order> & Pick<Order, 'brokerOrderId' | 'orderType'>): Order => ({
    schemaVersion: legacyOrderV2SchemaVersion,
    accountId: 'paper-1',
    clientOrderId: `client-${overrides.brokerOrderId}`,
    intentId: 'intent-1',
    symbol: 'AAPL',
    side: OrderSide.Sell,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '5000000000',
    filledQuantityAtoms: '0',
    limitPriceMicros: '150000000',
    status: OrderStatus.New,
    observedAt,
    ...overrides,
  })
  const limitLow = baseOrder({ brokerOrderId: '0000-limit', orderType: OrderType.Limit })
  const stopHigh = baseOrder({
    brokerOrderId: 'ffff-stop',
    orderType: OrderType.StopLimit,
    stopPriceMicros: '140000000',
  })
  expect(selectProtectionCancelOrder([limitLow, stopHigh], 'intent-1')?.brokerOrderId).toBe('0000-limit')
  expect(selectProtectionCancelOrder([stopHigh, limitLow], 'intent-1')?.brokerOrderId).toBe('0000-limit')

  const stopLow = baseOrder({
    brokerOrderId: '0000-stop',
    orderType: OrderType.StopLimit,
    stopPriceMicros: '140000000',
  })
  const limitHigh = baseOrder({ brokerOrderId: 'ffff-limit', orderType: OrderType.Limit })
  expect(selectProtectionCancelOrder([stopLow, limitHigh], 'intent-1')?.brokerOrderId).toBe('ffff-limit')
  expect(selectProtectionCancelOrder([limitHigh, stopLow], 'intent-1')?.brokerOrderId).toBe('ffff-limit')

  const partialLimit = {
    ...limitLow,
    status: OrderStatus.PartiallyFilled,
    filledQuantityAtoms: '1000000000',
  }
  expect(selectProtectionCancelOrder([stopHigh, partialLimit], 'intent-1')?.brokerOrderId).toBe('0000-limit')
  expect(selectProtectionCancelOrder([partialLimit, stopHigh], 'intent-1')?.brokerOrderId).toBe('0000-limit')

  const partialStop = {
    ...stopHigh,
    status: OrderStatus.PartiallyFilled,
    filledQuantityAtoms: '1000000000',
  }
  expect(selectProtectionCancelOrder([partialLimit, partialStop], 'intent-1')?.brokerOrderId).toBe('ffff-stop')
  expect(selectProtectionCancelOrder([partialStop, partialLimit], 'intent-1')?.brokerOrderId).toBe('ffff-stop')

  // Orphaned limit-only leg or unrelated intent.
  expect(selectProtectionCancelOrder([limitLow], 'intent-1')?.brokerOrderId).toBe('0000-limit')
  expect(selectProtectionCancelOrder([limitLow, stopHigh], 'other-intent')).toBeUndefined()

  // When LIMIT is Pending (e.g. PendingCancel/Held) and StopLimit is active New, cancel StopLimit first.
  const pendingLimit = { ...limitLow, status: OrderStatus.Pending }
  const pendingStop = { ...stopHigh, status: OrderStatus.Pending }
  expect(selectProtectionCancelOrder([pendingLimit, stopHigh], 'intent-1')?.brokerOrderId).toBe('ffff-stop')
  expect(selectProtectionCancelOrder([stopHigh, pendingLimit], 'intent-1')?.brokerOrderId).toBe('ffff-stop')
  // Preserve LIMIT-first when both are active New or both are Pending.
  expect(selectProtectionCancelOrder([limitLow, pendingStop], 'intent-1')?.brokerOrderId).toBe('0000-limit')
  expect(selectProtectionCancelOrder([pendingLimit, pendingStop], 'intent-1')?.brokerOrderId).toBe('0000-limit')
})

test('partially filled StopLimit is never reported Armed/PROTECTED, IEX_STOP_UNCONFIRMED, or ReanchorProtection', () => {
  const shortOpening = Result.getOrThrow(shortNativeEntryFixture('short-partial-stop-protection-test'))
  const shortPlan = shortOpening.decision.exitPolicy.plans['AAPL']
  if (shortPlan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short exit plan')
  const held = nativeJevFixture(JevPurpose.Manage, '2026-09-04T14:30:32.000Z')
  if (held.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const heldPlan = Result.getOrThrow(jevManagedExitPlan(held.portfolio))
  const triggerAt = held.observation.payload.observedAt
  const query = Result.getOrThrow(
    jevPricingQuery(
      held.draft,
      held.protocol,
      held.snapshot.manifest.calendar,
      triggerAt,
      ['AAPL'],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeIntradayMomentumTestSnapshot(held.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 })
  const stopPrice = Number(heldPlan.levels.stopPriceMicros) / 1_000_000
  const iexSingleSided = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) => ({
        ...quote,
        feed: 'iex' as const,
        bidPrice: stopPrice - 0.1,
        askPrice: stopPrice + 0.1,
        bidSize: 100,
        askSize: 100,
      })),
    },
    query,
  ).snapshot
  const iexExitTarget = Result.getOrThrow(
    decideJevExit({
      cycleId: held.draft.identity.cycleId,
      sessionDate: held.snapshot.manifest.sessionDate,
      protocol: held.protocol,
      portfolio: held.portfolio,
      observedAt: triggerAt,
      trigger: {
        reason: JevExitReason.ProtectiveStop,
        manifest: iexSingleSided.manifest,
        rows: Result.getOrThrow(persistIntradayRecordRows(iexSingleSided)),
      },
    }),
  )

  for (const [label, currentPlan, qty] of [
    ['LONG', heldPlan, 3n * quantityScale],
    ['SHORT', shortPlan, -3n * quantityScale],
  ] as const) {
    const absQty = qty < 0n ? -qty : qty
    for (const method of ['BRACKET', 'OCO', 'STOP_LIMIT'] as const) {
      const partialArmed: ProtectionOrderState = {
        _tag: 'Armed',
        intentId: 'partial-stop-intent',
        method,
        quantityAtoms: absQty,
        stopPriceMicros: BigInt(currentPlan.levels.stopPriceMicros),
        stopLimitPriceMicros: BigInt(currentPlan.levels.stopLimitPriceMicros),
        profitLimitPriceMicros: method === 'STOP_LIMIT' ? null : BigInt(currentPlan.levels.profitLimitPriceMicros),
        stopPartiallyFilled: true,
      }
      expect(
        decidePositionProtection({
          plan: currentPlan,
          entry: { _tag: 'Settled' },
          quantityAtoms: qty,
          protection: partialArmed,
          exitDue: false,
          observedAt,
        }),
        `${label} ${method} must cancel stalled partial stop instead of Wait(PROTECTED)`,
      ).toEqual({ _tag: 'CancelProtection', intentId: 'partial-stop-intent' })

      expect(
        decidePositionProtection({
          plan: currentPlan,
          entry: { _tag: 'Settled' },
          quantityAtoms: qty,
          protection: partialArmed,
          exitDue: false,
          exitTarget: iexExitTarget,
          observedAt,
        }),
        `${label} ${method} must cancel stalled partial stop instead of Wait(IEX_STOP_UNCONFIRMED)`,
      ).toEqual({ _tag: 'CancelProtection', intentId: 'partial-stop-intent' })

      if (method === 'BRACKET') {
        expect(
          decidePositionProtection({
            plan: currentPlan,
            entry: { _tag: 'Settled' },
            quantityAtoms: qty,
            protection: partialArmed,
            fillAnchored: true,
            exitDue: false,
            observedAt,
          }),
          `${label} fillAnchored BRACKET must cancel stalled partial stop instead of ReanchorProtection`,
        ).toEqual({ _tag: 'CancelProtection', intentId: 'partial-stop-intent' })
      }
    }
    const partialOrphan: ProtectionOrderState = {
      _tag: 'Orphaned',
      intentId: 'partial-orphan-intent',
      bracketOwner: true,
      stopPartiallyFilled: true,
    }
    expect(
      decidePositionProtection({
        plan: currentPlan,
        entry: { _tag: 'Settled' },
        quantityAtoms: qty,
        protection: partialOrphan,
        fillAnchored: true,
        exitDue: false,
        observedAt,
      }),
      `${label} fillAnchored Orphaned must cancel stalled partial stop instead of ReanchorProtection`,
    ).toEqual({ _tag: 'CancelProtection', intentId: 'partial-orphan-intent' })
  }
})

test('early regular close disables native equity protection before 16:00 ET and forces stale RTH brackets to cancel', () => {
  const earlyCloseAt = '2026-12-24T18:00:00.000Z'
  const afterEarlyClose = '2026-12-24T18:01:00.000Z'
  expect(alpacaEntryProtectionMethod('AAPL', 5n * quantityScale, afterEarlyClose)).toBe('BRACKET')
  expect(alpacaEntryProtectionMethod('AAPL', 5n * quantityScale, afterEarlyClose, earlyCloseAt)).toBe('APPLICATION')
  expect(entryBracketProtection('AAPL', '5000000000', afterEarlyClose, plan, earlyCloseAt)).toBeUndefined()
  expect(
    decidePositionProtection({
      ...input,
      observedAt: afterEarlyClose,
      regularCloseAt: earlyCloseAt,
      protection: { _tag: 'Absent' },
    }),
  ).toEqual({ _tag: 'Wait', reason: 'APPLICATION_ONLY' })
  expect(
    decidePositionProtection({
      ...input,
      observedAt: afterEarlyClose,
      regularCloseAt: earlyCloseAt,
      protection: { _tag: 'Absent' },
      exitDue: true,
    }),
  ).toEqual({ _tag: 'Liquidate', quantityAtoms: input.quantityAtoms })
  expect(
    decidePositionProtection({
      ...input,
      observedAt: afterEarlyClose,
      regularCloseAt: earlyCloseAt,
      protection: armed,
    }),
  ).toEqual({ _tag: 'CancelProtection', intentId: 'protection' })
})

test('hasExecutableStopLimitGapBreach detects strict executable-side stop-limit breaches for LONG and SHORT', () => {
  const buildLong = (bidPrice: number, askPrice: number, bidSize = 100, askSize = 0) => {
    const held = nativeJevFixture(JevPurpose.Manage, '2026-09-04T14:30:32.000Z')
    if (held.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const heldPlan = Result.getOrThrow(jevManagedExitPlan(held.portfolio))
    const triggerAt = held.observation.payload.observedAt
    const query = Result.getOrThrow(
      jevPricingQuery(
        held.draft,
        held.protocol,
        held.snapshot.manifest.calendar,
        triggerAt,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const raw = makeIntradayMomentumTestSnapshot(held.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 })
    const snapshot = streamingFixtureFromRaw(
      {
        ...raw,
        quotes: raw.quotes.map((quote) => ({
          ...quote,
          feed: 'iex' as const,
          bidPrice,
          askPrice,
          bidSize,
          askSize,
        })),
      },
      query,
    ).snapshot
    const target = Result.getOrThrow(
      decideJevExit({
        cycleId: held.draft.identity.cycleId,
        sessionDate: held.snapshot.manifest.sessionDate,
        protocol: held.protocol,
        portfolio: held.portfolio,
        observedAt: triggerAt,
        trigger: {
          reason: JevExitReason.ProtectiveStop,
          manifest: snapshot.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
        },
      }),
    )
    return { plan: heldPlan, target, query, raw, held, triggerAt }
  }

  const longRef = nativeJevFixture(JevPurpose.Manage, '2026-09-04T14:30:32.000Z')
  if (longRef.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const longPlan = Result.getOrThrow(jevManagedExitPlan(longRef.portfolio))
  const longStopMicros = BigInt(longPlan.levels.stopPriceMicros)
  const longLimitMicros = BigInt(longPlan.levels.stopLimitPriceMicros)
  const longStop = Number(longStopMicros) / 1_000_000
  const longLimit = Number(longLimitMicros) / 1_000_000

  const longGap = buildLong(longLimit - 0.05, longStop + 1.0, 100, 0)
  expect(hasExecutableStopLimitGapBreach(longGap.target, longGap.plan)).toBe(true)
  expect(hasExecutableStopLimitGapBreach(longGap.target, longGap.plan, longLimitMicros - 100_000n)).toBe(false)
  expect(hasExecutableStopLimitGapBreach(longGap.target, longGap.plan, longLimitMicros)).toBe(true)

  const longAtLimit = buildLong(longLimit, longStop + 1.0, 100, 0)
  expect(hasExecutableStopLimitGapBreach(longAtLimit.target, longAtLimit.plan)).toBe(false)
  expect(hasExecutableStopLimitGapBreach(longAtLimit.target, longAtLimit.plan, longLimitMicros + 10_000n)).toBe(true)

  const longGapTrigger = longGap.target.evidence.trigger
  if (longGapTrigger.reason !== JevExitReason.ProtectiveStop) throw new Error('Expected protective stop trigger')
  const longZeroBid = {
    ...longGap.target,
    evidence: {
      ...longGap.target.evidence,
      trigger: {
        ...longGapTrigger,
        rows: {
          ...longGapTrigger.rows,
          quotes: longGapTrigger.rows.quotes.map((row) => ({ ...(row as Record<string, unknown>), bid_size: 0 })),
        },
      },
    },
  }
  expect(hasExecutableStopLimitGapBreach(longZeroBid, longGap.plan)).toBe(false)

  const nonStopTarget = Result.getOrThrow(
    decideJevExit({
      ...longGap.target.evidence,
      portfolio: { ...longRef.portfolio, exitRequestedAt: longGap.triggerAt },
      trigger: { reason: JevExitReason.ProtectionReleased },
    }),
  )
  expect(hasExecutableStopLimitGapBreach(nonStopTarget, longGap.plan)).toBe(false)

  const shortOpening = Result.getOrThrow(shortNativeEntryFixture('short-gap-breach-helper-test'))
  const shortPlan = shortOpening.decision.exitPolicy.plans['AAPL']
  if (shortPlan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short exit plan')
  const shortLimitMicros = BigInt(shortPlan.levels.stopLimitPriceMicros)
  const shortStop = Number(shortPlan.levels.stopPriceMicros) / 1_000_000
  const shortLimit = Number(shortLimitMicros) / 1_000_000
  const shortAt = new Date(Date.parse(shortOpening.observation.observedAt) + 60_000).toISOString()
  const shortBase = nativeJevFixture(JevPurpose.Manage, shortAt)
  if (shortBase.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const shortEntryPrice = BigInt(shortPlan.levels.minimumEntryPriceMicros)
  const shortVal = shortEntryPrice * 5n
  const shortPrev = shortBase.portfolio.brokerState
  const shortState = {
    ...shortPrev,
    account: { ...shortPrev.account, cashMicros: (BigInt(shortPrev.account.equityMicros) + shortVal).toString() },
    positions: shortPrev.positions.map((pos) => ({
      ...pos,
      quantityAtoms: '-5000000000',
      averageEntryPriceMicros: shortEntryPrice.toString(),
      costBasisMicros: (-shortVal).toString(),
      marketPriceMicros: shortEntryPrice.toString(),
      marketValueMicros: (-shortVal).toString(),
      unrealizedPnlMicros: '0',
    })),
    orders: shortPrev.orders.map((ord) => ({ ...ord, side: OrderSide.Sell })),
  }
  const { canonicalHashV1Result } = require('../hash') as typeof import('../hash')
  const { reconciledStateHash } =
    require('../reconciliation/broker-model') as typeof import('../reconciliation/broker-model')
  const { decodeJevPortfolio } = require('../jev/portfolio') as typeof import('../jev/portfolio')
  const shortHash = Result.getOrThrow(reconciledStateHash(shortState))
  const shortPortfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...shortBase.portfolio,
      entryDecisionHash: Result.getOrThrow(canonicalHashV1Result(shortOpening.decision)),
      exitPolicy: shortOpening.decision.exitPolicy,
      entryFills: shortBase.portfolio.entryFills.map((fill) => ({
        ...fill,
        side: OrderSide.Sell,
        priceAtoms: (shortEntryPrice * 1000n).toString(),
        occurredAt: shortOpening.observation.observedAt,
      })),
      brokerState: {
        ...shortState,
        reconciliation: { ...shortPrev.reconciliation, expectedHash: shortHash, observedHash: shortHash },
      },
    }),
  )
  const buildShort = (bidPrice: number, askPrice: number, askSize = 100) => {
    const query = Result.getOrThrow(
      jevPricingQuery(
        shortBase.draft,
        shortBase.protocol,
        shortBase.snapshot.manifest.calendar,
        shortAt,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const raw = makeIntradayMomentumTestSnapshot(
      shortBase.protocol,
      { ...query, archiveWatermarks: [] },
      { AAPL: 0.05 },
    )
    const snapshot = streamingFixtureFromRaw(
      {
        ...raw,
        quotes: raw.quotes.map((quote) => ({
          ...quote,
          feed: 'iex' as const,
          bidPrice,
          askPrice,
          bidSize: 0,
          askSize,
        })),
      },
      query,
    ).snapshot
    return Result.getOrThrow(
      decideJevExit({
        cycleId: shortBase.draft.identity.cycleId,
        sessionDate: shortBase.snapshot.manifest.sessionDate,
        protocol: shortBase.protocol,
        portfolio: shortPortfolio,
        observedAt: shortAt,
        trigger: {
          reason: JevExitReason.ProtectiveStop,
          manifest: snapshot.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
        },
      }),
    )
  }
  const shortGap = buildShort(shortStop - 1.0, shortLimit + 0.05, 100)
  expect(hasExecutableStopLimitGapBreach(shortGap, shortPlan)).toBe(true)
  expect(hasExecutableStopLimitGapBreach(shortGap, shortPlan, shortLimitMicros + 100_000n)).toBe(false)
  expect(hasExecutableStopLimitGapBreach(shortGap, shortPlan, shortLimitMicros)).toBe(true)
  const shortAtLimit = buildShort(shortStop - 1.0, shortLimit, 100)
  expect(hasExecutableStopLimitGapBreach(shortAtLimit, shortPlan)).toBe(false)
  expect(hasExecutableStopLimitGapBreach(shortAtLimit, shortPlan, shortLimitMicros - 10_000n)).toBe(true)
  const shortGapTrigger = shortGap.evidence.trigger
  if (shortGapTrigger.reason !== JevExitReason.ProtectiveStop) throw new Error('Expected protective stop trigger')
  const shortZeroAsk = {
    ...shortGap,
    evidence: {
      ...shortGap.evidence,
      trigger: {
        ...shortGapTrigger,
        rows: {
          ...shortGapTrigger.rows,
          quotes: shortGapTrigger.rows.quotes.map((row) => ({ ...(row as Record<string, unknown>), ask_size: 0 })),
        },
      },
    },
  }
  expect(hasExecutableStopLimitGapBreach(shortZeroAsk, shortPlan)).toBe(false)
})
