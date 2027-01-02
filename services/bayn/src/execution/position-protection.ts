import { Result } from 'effect'
import { getNextSnapshot, setup } from 'xstate'

import { compareCodePoint } from '../compare'
import { OrderStatus, OrderType, type Order } from './contracts'
import type { VerifiedRatchetedProtectionGroup } from '../broker/alpaca/protection-group'
import { JevPurpose } from '../jev/portfolio'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from '../jev/protocol-features'
import { v62AdaptiveStopCollarPolicyForProtocol } from '../jev/v62-risk-policy'
import { JevExitReason, jevProtectiveStopCrossed, type JevExitTarget } from '../jev/exit'
import { decodeIntradayQuoteRows } from '../market-data/intraday/rows'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { equityClockSession } from '../equity-hours'
import { instrumentMarket, MarketKind } from '../instruments'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { quantityScale } from '../quantity'
import {
  resolveProtectiveStopLimitPrices,
  type AdaptiveStopCollarContext,
  type GuardedExitPricingError,
} from './exit-pricing'

export type BrokerProtectionMethod = 'BRACKET' | 'OCO' | 'STOP_LIMIT' | 'APPLICATION'

export const alpacaEntryProtectionMethod = (
  symbol: string,
  quantityAtoms: bigint,
  observedAt: string,
  regularCloseAt?: string,
): Exclude<BrokerProtectionMethod, 'OCO'> => {
  if (instrumentMarket(symbol) === MarketKind.Crypto) return 'STOP_LIMIT'
  if (equityClockSession(observedAt, regularCloseAt) !== 'regular') return 'APPLICATION'
  return quantityAtoms % quantityScale === 0n ? 'BRACKET' : 'STOP_LIMIT'
}

export type ProtectionOrderState =
  | { readonly _tag: 'Absent' }
  | { readonly _tag: 'Overlapping' }
  | {
      readonly _tag: 'Orphaned'
      readonly intentId: string
      readonly bracketOwner: boolean
      readonly stopPartiallyFilled?: boolean
    }
  | { readonly _tag: 'Unknown'; readonly intentId: string }
  | { readonly _tag: 'Canceling'; readonly intentId: string }
  | {
      readonly _tag: 'Armed'
      readonly intentId: string
      readonly method: Exclude<BrokerProtectionMethod, 'APPLICATION'>
      readonly quantityAtoms: bigint
      readonly stopPriceMicros: bigint
      readonly stopLimitPriceMicros: bigint
      readonly profitLimitPriceMicros: bigint | null
      readonly stopPartiallyFilled?: boolean
    }

export type ProtectedEntryState = { readonly _tag: 'Working'; readonly intentId: string } | { readonly _tag: 'Settled' }

export type PositionProtectionAction =
  | {
      readonly _tag: 'Wait'
      readonly reason: 'ENTRY_UNFILLED' | 'CANCEL_PENDING' | 'PROTECTED' | 'APPLICATION_ONLY' | 'IEX_STOP_UNCONFIRMED'
    }
  | { readonly _tag: 'Recover'; readonly intentId: string }
  | { readonly _tag: 'CancelEntry'; readonly intentId: string }
  | { readonly _tag: 'CancelProtection'; readonly intentId: string }
  | { readonly _tag: 'ReanchorProtection'; readonly intentId: string }
  | { readonly _tag: 'Arm'; readonly method: 'OCO' | 'STOP_LIMIT'; readonly quantityAtoms: bigint }
  | { readonly _tag: 'Liquidate'; readonly quantityAtoms: bigint }
  | { readonly _tag: 'Block'; readonly reason: 'NEGATIVE_POSITION' | 'UNBOUND_POSITION' }
  | { readonly _tag: 'Complete' }

export interface PositionProtectionObservation {
  readonly plan: FundedEntryExitPlan
  readonly entry: ProtectedEntryState
  readonly quantityAtoms: bigint
  readonly protection: ProtectionOrderState
  readonly exitDue: boolean
  readonly exitTarget?: JevExitTarget
  readonly fillAnchored?: boolean
  readonly minimumProtectionQuantityAtoms?: bigint
  readonly fractionalProtectionSupported?: boolean
  readonly observedAt: string
  readonly regularCloseAt?: string
  readonly prices?: Pick<
    FundedEntryExitPlan['levels'],
    'stopPriceMicros' | 'stopLimitPriceMicros' | 'profitLimitPriceMicros'
  >
  /**
   * Optional verified atomic stop-ratchet state from `verifyRatchetedProtectionGroup`.
   * Unset on v45 and unratcheted positions; when present, coverage verification matches the
   * audited tightened stop leg while still proving the sealed initial stop and untouched take-profit.
   */
  readonly verifiedRatchet?: VerifiedRatchetedProtectionGroup
}

const latestIexStopQuote = (target: JevExitTarget, plan: FundedEntryExitPlan) => {
  if (target.reason !== JevExitReason.ProtectiveStop) return undefined
  const trigger = target.evidence.trigger
  if (trigger.reason !== JevExitReason.ProtectiveStop || trigger.manifest['feed'] !== 'iex') return undefined
  const decodedQuotes = decodeIntradayQuoteRows(trigger.rows.quotes)
  if (Result.isFailure(decodedQuotes)) return undefined
  const quotes = decodedQuotes.success.filter((row) => row.symbol === plan.levels.symbol)
  if (quotes.length === 0 || quotes.some((row) => row.feed !== 'iex')) return undefined
  let latest = quotes[0]
  if (latest === undefined) return undefined
  for (const row of quotes) {
    if (compareIntradayInstants(row.event_at, latest.event_at) >= 0) latest = row
  }
  return latest
}

const executableSideBreachesStopLimit = (
  latest: NonNullable<ReturnType<typeof latestIexStopQuote>>,
  target: JevExitTarget,
  plan: FundedEntryExitPlan,
  armedStopLimitPriceMicros?: bigint,
): boolean => {
  const short = isShortExitPlan(plan)
  const { portfolio } = target.evidence
  const stopLimitMicros =
    armedStopLimitPriceMicros !== undefined && armedStopLimitPriceMicros > 0n
      ? armedStopLimitPriceMicros
      : BigInt(
          portfolio.purpose === JevPurpose.Manage && portfolio.be30Command !== undefined
            ? portfolio.be30Command.stopLimitPriceMicros
            : plan.levels.stopLimitPriceMicros,
        )
  if (stopLimitMicros <= 0n) return false
  const execSize = Number(short ? latest.ask_size : latest.bid_size)
  if (!Number.isFinite(execSize) || execSize <= 0) return false
  const execPrice = Number(short ? latest.ask_price : latest.bid_price)
  const execMicros = priceNumberToMicros(execPrice, short ? 'ask' : 'bid', short ? 'UP' : 'DOWN')
  if (Result.isFailure(execMicros)) return false
  return short ? execMicros.success > stopLimitMicros : execMicros.success < stopLimitMicros
}

/**
 * Returns true when a fresh IEX ProtectiveStop liquidation quote's executable side
 * (LONG bid, SHORT ask, finite positive size) strictly crosses stopLimitPriceMicros.
 */
export const hasExecutableStopLimitGapBreach = (
  target: JevExitTarget,
  plan: FundedEntryExitPlan,
  armedStopLimitPriceMicros?: bigint,
): boolean => {
  const latest = latestIexStopQuote(target, plan)
  return latest !== undefined && executableSideBreachesStopLimit(latest, target, plan, armedStopLimitPriceMicros)
}

/**
 * Single-exchange IEX quotes frequently widen one side past stop while Alpaca's already-armed consolidated
 * STOP_LIMIT/OCO/BRACKET remains valid. Only cancel healthy native broker protection for ProtectiveStop when
 * non-IEX evidence, the opposite side of the quote crossing stop, or a dual-source gap-through strictly past
 * stopLimitPriceMicros (confirmed by BOTH fresh IEX executable side and broker consolidated mark) is observed.
 */
export const armedNativeProtectionRequiresStopCancellation = (
  target: JevExitTarget,
  plan: FundedEntryExitPlan,
  armedStopLimitPriceMicros?: bigint,
): boolean => {
  if (target.reason !== JevExitReason.ProtectiveStop) return true
  const trigger = target.evidence.trigger
  if (trigger.reason !== JevExitReason.ProtectiveStop) return false
  if (trigger.manifest['feed'] !== 'iex') return true
  const latest = latestIexStopQuote(target, plan)
  if (latest === undefined) return false
  const short = isShortExitPlan(plan)
  const { portfolio } = target.evidence
  const oppositeSize = Number(short ? latest.bid_size : latest.ask_size)
  if (Number.isFinite(oppositeSize) && oppositeSize > 0) {
    const oppositePrice = Number(short ? latest.bid_price : latest.ask_price)
    const oppositeMicros = priceNumberToMicros(oppositePrice, short ? 'bid' : 'ask', short ? 'DOWN' : 'UP')
    if (
      Result.isSuccess(oppositeMicros) &&
      jevProtectiveStopCrossed(
        oppositeMicros.success,
        plan.levels,
        portfolio.purpose === JevPurpose.Manage ? portfolio : undefined,
      )
    ) {
      return true
    }
  }
  if (!executableSideBreachesStopLimit(latest, target, plan, armedStopLimitPriceMicros)) return false
  const stopLimitMicros =
    armedStopLimitPriceMicros !== undefined && armedStopLimitPriceMicros > 0n
      ? armedStopLimitPriceMicros
      : BigInt(
          portfolio.purpose === JevPurpose.Manage && portfolio.be30Command !== undefined
            ? portfolio.be30Command.stopLimitPriceMicros
            : plan.levels.stopLimitPriceMicros,
        )
  const position = portfolio.brokerState.positions.find((entry) => entry.symbol === plan.levels.symbol)
  if (position === undefined) return false
  const qty = BigInt(position.quantityAtoms)
  if (!(short ? qty < 0n : qty > 0n)) return false
  const markMicros = BigInt(position.marketPriceMicros)
  return markMicros > 0n && (short ? markMicros > stopLimitMicros : markMicros < stopLimitMicros)
}

type ProtectionEvent =
  | {
      readonly type: 'OBSERVE'
      readonly facts: PositionProtectionObservation
      readonly exposure: bigint
      readonly method: ReturnType<typeof alpacaEntryProtectionMethod>
    }
  | { readonly type: 'CHECK_LOOKUP'; readonly due: boolean }

const exitRequested = (facts: PositionProtectionObservation): boolean => facts.exitDue || facts.exitTarget !== undefined
const nonViableProtection = (facts: PositionProtectionObservation, exposure: bigint): boolean => {
  if (exposure <= 0n) return false
  if (facts.minimumProtectionQuantityAtoms !== undefined && exposure < facts.minimumProtectionQuantityAtoms) {
    return true
  }
  if (
    instrumentMarket(facts.plan.levels.symbol) === MarketKind.Equity &&
    exposure % quantityScale !== 0n &&
    (isShortExitPlan(facts.plan) || facts.fractionalProtectionSupported === false)
  ) {
    return true
  }
  const prices = facts.prices ?? facts.plan.levels
  const limit = BigInt(
    alpacaEntryProtectionMethod(facts.plan.levels.symbol, exposure, facts.observedAt, facts.regularCloseAt) ===
      'BRACKET'
      ? prices.profitLimitPriceMicros
      : prices.stopLimitPriceMicros,
  )
  const notional = (exposure * limit + (isShortExitPlan(facts.plan) ? quantityScale - 1n : 0n)) / quantityScale
  return notional <= 0n
}
const unconfirmedIexStop = (facts: PositionProtectionObservation): boolean =>
  !facts.exitDue &&
  facts.exitTarget !== undefined &&
  !armedNativeProtectionRequiresStopCancellation(
    facts.exitTarget,
    facts.plan,
    facts.protection._tag === 'Armed' ? facts.protection.stopLimitPriceMicros : undefined,
  )

const coverageMatches = ({
  facts,
  exposure,
  method,
}: Extract<ProtectionEvent, { readonly type: 'OBSERVE' }>): boolean => {
  const { protection, plan, prices = plan.levels, verifiedRatchet } = facts
  if (protection._tag !== 'Armed' || protection.stopPartiallyFilled === true) return false
  // A native group can retain fractional inventory after a partial fill even if new orders cannot use it.
  const methodMatches =
    protection.method === 'STOP_LIMIT'
      ? method === 'STOP_LIMIT'
      : instrumentMarket(plan.levels.symbol) === MarketKind.Equity &&
        equityClockSession(facts.observedAt, facts.regularCloseAt) === 'regular'
  if (verifiedRatchet !== undefined) {
    if (
      protection.method === 'STOP_LIMIT' ||
      verifiedRatchet.sealedStopPriceMicros !== BigInt(prices.stopPriceMicros) ||
      verifiedRatchet.profitLimitPriceMicros !== BigInt(prices.profitLimitPriceMicros)
    ) {
      return false
    }
    return (
      methodMatches &&
      protection.quantityAtoms === exposure &&
      protection.stopPriceMicros === verifiedRatchet.activeStopPriceMicros &&
      protection.stopLimitPriceMicros === verifiedRatchet.activeStopLimitPriceMicros &&
      protection.profitLimitPriceMicros === verifiedRatchet.profitLimitPriceMicros
    )
  }
  return (
    methodMatches &&
    protection.quantityAtoms === exposure &&
    protection.stopPriceMicros === BigInt(prices.stopPriceMicros) &&
    protection.stopLimitPriceMicros === BigInt(prices.stopLimitPriceMicros) &&
    protection.profitLimitPriceMicros ===
      (protection.method === 'STOP_LIMIT' ? null : BigInt(prices.profitLimitPriceMicros))
  )
}

const entryTransitions = [
  { guard: 'shouldCancelEntry', target: 'CancelEntry' },
  { guard: 'entryWorking', target: 'WaitEntry' },
] as const

export const positionProtectionMachine = setup({
  types: { events: {} as ProtectionEvent },
  guards: {
    recoveryDue: ({ event }) => event.type === 'CHECK_LOOKUP' && event.due,
    shouldCancelEntry: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.facts.entry._tag === 'Working' &&
      (event.exposure !== 0n || exitRequested(event.facts)),
    entryWorking: ({ event }) => event.type === 'OBSERVE' && event.facts.entry._tag === 'Working',
    reversed: ({ event }) => event.type === 'OBSERVE' && event.exposure < 0n,
    flat: ({ event }) => event.type === 'OBSERVE' && event.exposure === 0n,
    flatOrReversed: ({ event }) => event.type === 'OBSERVE' && event.exposure <= 0n,
    exceedsPlan: ({ event }) =>
      event.type === 'OBSERVE' && event.exposure > BigInt(event.facts.plan.maximumQuantityAtoms),
    exitRequested: ({ event }) => event.type === 'OBSERVE' && exitRequested(event.facts),
    nonViableProtection: ({ event }) => event.type === 'OBSERVE' && nonViableProtection(event.facts, event.exposure),
    reanchorBracket: ({ event }) => {
      if (event.type !== 'OBSERVE') return false
      const { facts, exposure } = event
      if (
        (facts.protection._tag === 'Orphaned' || facts.protection._tag === 'Armed') &&
        facts.protection.stopPartiallyFilled === true
      )
        return false
      return (
        facts.fillAnchored === true &&
        !exitRequested(facts) &&
        exposure > 0n &&
        exposure <= BigInt(facts.plan.maximumQuantityAtoms) &&
        (facts.protection._tag === 'Orphaned'
          ? facts.protection.bracketOwner
          : facts.protection._tag === 'Armed' && facts.protection.method === 'BRACKET' && !coverageMatches(event))
      )
    },
    cancelForDriftOrConfirmedExit: ({ event }) =>
      event.type === 'OBSERVE' &&
      (!coverageMatches(event) || (exitRequested(event.facts) && !unconfirmedIexStop(event.facts))),
    unconfirmedIexStop: ({ event }) => event.type === 'OBSERVE' && unconfirmedIexStop(event.facts),
    applicationOnly: ({ event }) => event.type === 'OBSERVE' && event.method === 'APPLICATION',
    nativePairAvailable: ({ event }) => event.type === 'OBSERVE' && event.method === 'BRACKET',
  },
}).createMachine({
  id: 'positionProtection',
  initial: 'Absent',
  states: {
    Absent: {
      on: {
        OBSERVE: [
          ...entryTransitions,
          { guard: 'reversed', target: 'BlockReversed' },
          { guard: 'flat', target: 'Complete' },
          { guard: 'exceedsPlan', target: 'BlockUnbound' },
          { guard: 'exitRequested', target: 'LiquidateResidual' },
          { guard: 'nonViableProtection', target: 'LiquidateResidual' },
          { guard: 'applicationOnly', target: 'WaitApplication' },
          { guard: 'nativePairAvailable', target: 'ArmOco' },
          { target: 'ArmStop' },
        ],
      },
    },
    Armed: {
      on: {
        OBSERVE: [
          ...entryTransitions,
          { guard: 'flatOrReversed', target: 'CancelProtection' },
          { guard: 'exceedsPlan', target: 'BlockUnbound' },
          { guard: 'reanchorBracket', target: 'ReanchorProtection' },
          { guard: 'cancelForDriftOrConfirmedExit', target: 'CancelProtection' },
          { guard: 'unconfirmedIexStop', target: 'WaitIex' },
          { target: 'WaitProtected' },
        ],
      },
    },
    Orphaned: {
      on: {
        OBSERVE: [
          ...entryTransitions,
          { guard: 'reanchorBracket', target: 'ReanchorProtection' },
          { target: 'CancelProtection' },
        ],
      },
    },
    Overlapping: { on: { OBSERVE: 'BlockUnbound' } },
    Unknown: {
      on: { OBSERVE: 'Recover', CHECK_LOOKUP: [{ guard: 'recoveryDue', target: 'Recover' }, { target: 'WaitCancel' }] },
    },
    Canceling: {
      on: {
        OBSERVE: 'WaitCancel',
        CHECK_LOOKUP: [{ guard: 'recoveryDue', target: 'Recover' }, { target: 'WaitCancel' }],
      },
    },
    Recover: { type: 'final' },
    WaitCancel: { type: 'final' },
    WaitProtected: { type: 'final' },
    WaitIex: { type: 'final' },
    WaitApplication: { type: 'final' },
    WaitEntry: { type: 'final' },
    CancelEntry: { type: 'final' },
    CancelProtection: { type: 'final' },
    ReanchorProtection: { type: 'final' },
    ArmOco: { type: 'final' },
    ArmStop: { type: 'final' },
    LiquidateResidual: { type: 'final' },
    BlockReversed: { type: 'final' },
    BlockUnbound: { type: 'final' },
    Complete: { type: 'final' },
  },
})

export const decidePositionProtection = (facts: PositionProtectionObservation): PositionProtectionAction => {
  const { plan, protection, entry } = facts
  const exposure = isShortExitPlan(plan) ? -facts.quantityAtoms : facts.quantityAtoms
  const current = positionProtectionMachine.resolveState({ value: protection._tag })
  const next = getNextSnapshot(positionProtectionMachine, current, {
    type: 'OBSERVE',
    facts,
    exposure,
    method: alpacaEntryProtectionMethod(plan.levels.symbol, exposure, facts.observedAt, facts.regularCloseAt),
  })
  switch (next.value) {
    case 'Recover':
      if (protection._tag === 'Unknown') return { _tag: 'Recover', intentId: protection.intentId }
      break
    case 'CancelEntry':
      if (entry._tag === 'Working') return { _tag: 'CancelEntry', intentId: entry.intentId }
      break
    case 'CancelProtection':
    case 'ReanchorProtection':
      if (protection._tag === 'Armed' || protection._tag === 'Orphaned')
        return { _tag: next.value, intentId: protection.intentId }
      break
    case 'WaitCancel':
      return { _tag: 'Wait', reason: 'CANCEL_PENDING' }
    case 'WaitProtected':
      return { _tag: 'Wait', reason: 'PROTECTED' }
    case 'WaitIex':
      return { _tag: 'Wait', reason: 'IEX_STOP_UNCONFIRMED' }
    case 'WaitApplication':
      return { _tag: 'Wait', reason: 'APPLICATION_ONLY' }
    case 'WaitEntry':
      return { _tag: 'Wait', reason: 'ENTRY_UNFILLED' }
    case 'ArmOco':
    case 'ArmStop':
      return { _tag: 'Arm', method: next.value === 'ArmOco' ? 'OCO' : 'STOP_LIMIT', quantityAtoms: exposure }
    case 'LiquidateResidual':
      return { _tag: 'Liquidate', quantityAtoms: exposure }
    case 'BlockReversed':
      return { _tag: 'Block', reason: 'NEGATIVE_POSITION' }
    case 'Complete':
      return { _tag: 'Complete' }
  }
  return { _tag: 'Block', reason: 'UNBOUND_POSITION' }
}

export const selectProtectionCancelOrder = (open: readonly Order[], intentId: string): Order | undefined => {
  const candidates = open.filter((candidate) => candidate.intentId === intentId)
  if (candidates.length <= 1) return candidates[0]
  const rank = (order: Order): number => {
    const partial = BigInt(order.filledQuantityAtoms) > 0n || order.status === OrderStatus.PartiallyFilled
    const isStop = order.orderType === OrderType.StopLimit
    if (partial) return isStop ? 0 : 1
    // Prefer active working legs over Pending (e.g. PendingCancel/Held), then LIMIT before STOP_LIMIT.
    const pending = order.status === OrderStatus.Pending
    if (!pending) return isStop ? 3 : 2
    return isStop ? 5 : 4
  }
  return candidates.reduce((best, candidate) => {
    const bestRank = rank(best)
    const candidateRank = rank(candidate)
    if (candidateRank !== bestRank) return candidateRank < bestRank ? candidate : best
    return compareCodePoint(candidate.brokerOrderId, best.brokerOrderId) < 0 ? candidate : best
  })
}

export const protectionLookupAllowed = (state: 'Unknown' | 'Canceling', due: boolean): boolean =>
  getNextSnapshot(positionProtectionMachine, positionProtectionMachine.resolveState({ value: state }), {
    type: 'CHECK_LOOKUP',
    due,
  }).matches('Recover')

export const entryBracketProtection = (
  symbol: string,
  quantityAtoms: string,
  observedAt: string,
  plan: FundedEntryExitPlan | undefined,
  regularCloseAt?: string,
) => {
  if (
    plan === undefined ||
    alpacaEntryProtectionMethod(symbol, BigInt(quantityAtoms), observedAt, regularCloseAt) !== 'BRACKET'
  )
    return undefined
  return {
    _tag: isShortExitPlan(plan) ? ('EquityShortBracket' as const) : ('Bracket' as const),
    stopPriceMicros: plan.levels.stopPriceMicros,
    stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
    profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
  }
}

/**
 * Opt-in adaptive stop-limit collar variant of `entryBracketProtection`.
 * When `adaptiveCollar` is omitted, returns the exact static bracket terms unchanged.
 * When provided, updates only `stopLimitPriceMicros` via `deriveAdaptiveStopLimitCollar`
 * while keeping `stopPriceMicros` and `profitLimitPriceMicros` strictly invariant.
 */
export const resolveEntryBracketProtection = (
  symbol: string,
  quantityAtoms: string,
  observedAt: string,
  plan: FundedEntryExitPlan | undefined,
  adaptiveCollar?: AdaptiveStopCollarContext,
  regularCloseAt?: string,
): Result.Result<ReturnType<typeof entryBracketProtection>, GuardedExitPricingError> => {
  if (
    plan === undefined ||
    alpacaEntryProtectionMethod(symbol, BigInt(quantityAtoms), observedAt, regularCloseAt) !== 'BRACKET'
  ) {
    return Result.succeed(undefined)
  }
  return Result.map(
    resolveProtectiveStopLimitPrices({
      symbol,
      positionSide: isShortExitPlan(plan) ? 'SHORT' : 'LONG',
      stopPriceMicros: plan.levels.stopPriceMicros,
      staticStopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
      ...(adaptiveCollar === undefined ? {} : { adaptive: adaptiveCollar }),
    }),
    (resolved) => ({
      _tag: isShortExitPlan(plan) ? ('EquityShortBracket' as const) : ('Bracket' as const),
      stopPriceMicros: plan.levels.stopPriceMicros,
      stopLimitPriceMicros: resolved.stopLimitPriceMicros,
      profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
    }),
  )
}

/**
 * Protocol-gated wrapper around `resolveEntryBracketProtection`:
 * - Under `v61` and earlier: returns the exact static `entryBracketProtection` unchanged.
 * - Under dormant `v62` (when `atr14Bps` is provided): computes `stopLimitPriceMicros` using the
 *   ATR14-scaled `8–35 bp` `v62AdaptiveStopCollarPolicy` while keeping `stopPriceMicros` invariant.
 */
export const resolveProtocolEntryBracketProtection = (input: {
  readonly protocol: ProtocolVersionInput
  readonly symbol: string
  readonly quantityAtoms: string
  readonly observedAt: string
  readonly plan: FundedEntryExitPlan | undefined
  readonly atr14Bps?: number
  readonly displayedSpreadBps?: number
  readonly regularCloseAt?: string
}): Result.Result<ReturnType<typeof entryBracketProtection>, GuardedExitPricingError> => {
  const policy = v62AdaptiveStopCollarPolicyForProtocol(input.protocol)
  if (!isJevProtocolV62OrNewer(input.protocol) || policy === undefined || input.atr14Bps === undefined) {
    return Result.succeed(
      entryBracketProtection(input.symbol, input.quantityAtoms, input.observedAt, input.plan, input.regularCloseAt),
    )
  }
  const priorBarRangeBps = Number.isFinite(input.atr14Bps)
    ? Math.max(0, Math.min(10_000, Math.ceil(input.atr14Bps)))
    : 0
  const displayedSpreadBps =
    input.displayedSpreadBps !== undefined && Number.isFinite(input.displayedSpreadBps)
      ? Math.max(0, Math.min(10_000, Math.ceil(input.displayedSpreadBps)))
      : 0
  return resolveEntryBracketProtection(
    input.symbol,
    input.quantityAtoms,
    input.observedAt,
    input.plan,
    { policy, priorBarRangeBps, displayedSpreadBps },
    input.regularCloseAt,
  )
}
