import { Duration, Effect, Option, Result } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { PositionSide } from '../broker/alpaca/model'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import {
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  contractOrderStatusToAlpaca,
  isAlpacaWorkingLegStatus,
} from '../broker/alpaca/wire-adapters'
import type { AutonomousCycle } from '../cycle/model'
import { be30Config, be30ConfigForProtocol, be30CostBuffer, makeBe30Command } from '../execution/be30'
import { computeCausalPeakFavorablePriceMicros } from '../execution/breakeven-ratchet'
import {
  isBracketProtection,
  isEquityShortProtection,
  isStopProtection,
  OrderStatus,
  OrderType,
} from '../execution/contracts'
import type { ExecutionProgram } from '../execution/runtime-program'
import { verifiedPositionQuote } from '../jev/exit'
import type { JevPositionHold } from '../jev/hold'
import { JevPurpose } from '../jev/portfolio'
import { hasBreakevenRatchetProtocol, isJevProtocolV52OrNewer } from '../jev/protocol-features'
import { jevPricingQuery } from '../jev/runtime'
import type { MarketHours } from '../market-hours'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { isIntradaySnapshotPending } from '../market-data/intraday/pending'
import { intradayInstantNanos } from '../market-data/intraday/time'
import type { ReconciledProtectionGroup } from '../simulation-reconciliation/broker-reconciler-model'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { loadIntradaySnapshot } from './intraday-market-data'
import type { PostMutationReconciliation } from './model'

export type Be30EvaluationOutcome =
  | {
      readonly _tag: 'NotTriggered'
      readonly reason: 'ineligible-group' | 'ineligible-orders' | 'window-not-ready' | 'below-threshold'
    }
  | {
      readonly _tag: 'StaleQuote'
      readonly reason: 'stale-protection-observation' | 'excursion-unavailable' | 'stale-quote'
    }
  | {
      readonly _tag: 'Expired'
      readonly reason: 'expired-before-plan' | 'expired-before-dispatch'
    }
  | {
      readonly _tag: 'Aborted'
      readonly intentId: string
      readonly requestHash: string
    }
  | {
      readonly _tag: 'Triggered'
      readonly reconciliation: PostMutationReconciliation
    }

type Be30EvaluationEvent =
  | { readonly type: 'PRECONDITIONS_EVALUATED'; readonly eligible: boolean }
  | { readonly type: 'EXCURSION_EVALUATED'; readonly freshEvidence: boolean }
  | { readonly type: 'COMMAND_EVALUATED'; readonly expired: boolean; readonly commandReady: boolean }
  | { readonly type: 'DISPATCH_EVALUATED'; readonly expired: boolean; readonly aborted: boolean }

export const be30EvaluationMachine = setup({
  types: { events: {} as Be30EvaluationEvent },
  guards: {
    eligible: ({ event }) => event.type === 'PRECONDITIONS_EVALUATED' && event.eligible,
    freshEvidence: ({ event }) => event.type === 'EXCURSION_EVALUATED' && event.freshEvidence,
    expired: ({ event }) =>
      (event.type === 'COMMAND_EVALUATED' || event.type === 'DISPATCH_EVALUATED') && event.expired,
    commandReady: ({ event }) => event.type === 'COMMAND_EVALUATED' && event.commandReady,
    aborted: ({ event }) => event.type === 'DISPATCH_EVALUATED' && event.aborted,
  },
}).createMachine({
  id: 'be30Evaluation',
  initial: 'CheckingPreconditions',
  states: {
    CheckingPreconditions: {
      on: {
        PRECONDITIONS_EVALUATED: [{ guard: 'eligible', target: 'CheckingExcursion' }, { target: 'NotTriggered' }],
      },
    },
    CheckingExcursion: {
      on: {
        EXCURSION_EVALUATED: [{ guard: 'freshEvidence', target: 'CheckingCommand' }, { target: 'StaleQuote' }],
      },
    },
    CheckingCommand: {
      on: {
        COMMAND_EVALUATED: [
          { guard: 'expired', target: 'Expired' },
          { guard: 'commandReady', target: 'Dispatching' },
          { target: 'NotTriggered' },
        ],
      },
    },
    Dispatching: {
      on: {
        DISPATCH_EVALUATED: [
          { guard: 'expired', target: 'Expired' },
          { guard: 'aborted', target: 'Aborted' },
          { target: 'Triggered' },
        ],
      },
    },
    NotTriggered: { type: 'final' },
    StaleQuote: { type: 'final' },
    Expired: { type: 'final' },
    Aborted: { type: 'final' },
    Triggered: { type: 'final' },
  },
})

const minute = 60_000_000_000n
export const firstFullMinute = (at: string) => Number((intradayInstantNanos(at) + minute - 1n) / minute) * 60_000

export const advanceBe30 = (input: {
  readonly openSymbolStopOrderCount: number
  readonly cycle: AutonomousCycle
  readonly calendar: MarketHours
  readonly hold: JevPositionHold
  readonly group: ReconciledProtectionGroup
  readonly marketData: IntradayMarketDataService
  readonly replace: NonNullable<ExecutionProgram['ratchetProtectionStopOrder']>
}) =>
  Effect.gen(function* () {
    let phase = initialTransition(be30EvaluationMachine)[0]
    const advancePhase = (event: Be30EvaluationEvent) => {
      phase = getNextSnapshot(be30EvaluationMachine, phase, event)
      return phase.value
    }
    const { cycle, group, hold } = input
    const { portfolio, protocol, observedAt } = hold.evidence
    const { symbol, protection, intentId } = group
    const parent = group.parent.value
    if (
      input.openSymbolStopOrderCount !== 1 ||
      group.be30 !== undefined ||
      !hasBreakevenRatchetProtocol(protocol) ||
      portfolio.purpose !== JevPurpose.Manage ||
      portfolio.exitRequestedAt !== null ||
      isStopProtection(protection) ||
      !portfolio.protectionIntentIds.includes(intentId) ||
      Result.isFailure(verifyProtectionGroup(parent, group))
    ) {
      advancePhase({ type: 'PRECONDITIONS_EVALUATED', eligible: false })
      return { _tag: 'NotTriggered', reason: 'ineligible-group' } as const
    }
    const short = isEquityShortProtection(protection)
    const profit = isBracketProtection(protection)
      ? parent.legs?.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.Limit)
      : parent
    const stop = parent.legs?.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit)
    const state = portfolio.brokerState
    const position = state.positions.find((p) => p.symbol === symbol)
    const fills = portfolio.entryFills.filter((fill) => fill.symbol === symbol)
    const last = fills.at(-1)
    const entry = state.orders.find((order) => order.brokerOrderId === last?.brokerOrderId)
    if (
      position === undefined ||
      last === undefined ||
      stop === undefined ||
      profit === undefined ||
      ![stop, profit].every((leg) => isAlpacaWorkingLegStatus(leg.status)) ||
      profit.replaces !== undefined ||
      stop.replaces !== undefined ||
      stop.replacedBy !== undefined ||
      profit.replacedBy !== undefined ||
      stop.quantityAtoms !== group.quantityAtoms ||
      profit.quantityAtoms !== group.quantityAtoms ||
      stop.filledQuantityAtoms !== '0' ||
      profit.filledQuantityAtoms !== '0' ||
      entry?.status !== OrderStatus.Filled ||
      entry.filledQuantityAtoms !== group.quantityAtoms ||
      entry.quantityAtoms !== group.quantityAtoms ||
      fills.some((fill) => fill.brokerOrderId !== entry.brokerOrderId) ||
      (isBracketProtection(protection) &&
        (entry.brokerOrderId !== parent.brokerOrderId ||
          alpacaOrderStatusToContract(parent.status) !== OrderStatus.Filled)) ||
      BigInt(position.quantityAtoms) !== (short ? -1n : 1n) * BigInt(group.quantityAtoms)
    ) {
      advancePhase({ type: 'PRECONDITIONS_EVALUATED', eligible: false })
      return { _tag: 'NotTriggered', reason: 'ineligible-orders' } as const
    }

    const start = firstFullMinute(last.occurredAt)
    const end = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
    if (end <= start || end === Date.parse(observedAt)) {
      advancePhase({ type: 'PRECONDITIONS_EVALUATED', eligible: false })
      return { _tag: 'NotTriggered', reason: 'window-not-ready' } as const
    }
    advancePhase({ type: 'PRECONDITIONS_EVALUATED', eligible: true })
    const query = yield* Effect.fromResult(
      jevPricingQuery(
        cycle,
        protocol,
        input.calendar,
        observedAt,
        [symbol],
        IntradaySnapshotPurpose.ProtectionExcursion,
      ),
    )
    const asOf = intradayInstantNanos(observedAt)
    const earliest = asOf - BigInt(be30Config.maxQuoteAgeMs) * 1_000_000n
    const fresh = (at: bigint) => at >= BigInt(end) * 1_000_000n && at >= earliest && at <= asOf
    if (!fresh(intradayInstantNanos(group.parent.evidence.observedAt))) {
      advancePhase({ type: 'EXCURSION_EVALUATED', freshEvidence: false })
      return { _tag: 'StaleQuote', reason: 'stale-protection-observation' } as const
    }
    const allowSparseBars = isJevProtocolV52OrNewer(protocol)
    const read = yield* loadIntradaySnapshot(input.marketData, {
      ...query,
      rangeStartAt: utcInstantFromEpochMillis(start),
      ...(allowSparseBars ? { allowSparseExcursionBars: true as const } : {}),
    }).pipe(
      Effect.catch((error) => (isIntradaySnapshotPending(error.cause) ? Effect.void : Effect.fail(error))),
      Effect.timeoutOption(Duration.seconds(1)),
    )
    const excursion = Option.getOrUndefined(read)
    const barsValid =
      excursion !== undefined &&
      (allowSparseBars
        ? excursion.bars.length > 0 &&
          excursion.bars.every((bar, index) => {
            const eventMs = Date.parse(bar.eventAt)
            const prevMs = index > 0 ? Date.parse(excursion.bars[index - 1]!.eventAt) : -Infinity
            return (
              bar.symbol === symbol &&
              eventMs >= start &&
              eventMs < end &&
              (eventMs - start) % 60_000 === 0 &&
              eventMs > prevMs
            )
          })
        : excursion.bars.length === (end - start) / 60_000 &&
          excursion.bars.every(
            (bar, index) => bar.symbol === symbol && Date.parse(bar.eventAt) === start + index * 60_000,
          ))
    if (
      excursion === undefined ||
      excursion.manifest.purpose !== IntradaySnapshotPurpose.ProtectionExcursion ||
      excursion.manifest.observedAt !== observedAt ||
      excursion.manifest.rangeEndAt !== query.rangeEndAt ||
      excursion.manifest.rangeStartAt !== utcInstantFromEpochMillis(start) ||
      excursion.manifest.feed !== 'iex' ||
      !barsValid
    ) {
      advancePhase({ type: 'EXCURSION_EVALUATED', freshEvidence: false })
      return { _tag: 'StaleQuote', reason: 'excursion-unavailable' } as const
    }

    const price = BigInt(position.averageEntryPriceMicros)
    const bars = yield* Effect.forEach(excursion.bars, (bar) =>
      Effect.gen(function* () {
        return {
          barEndAt: utcInstantFromEpochMillis(Date.parse(bar.eventAt) + 60_000),
          highPriceMicros: yield* Effect.fromResult(priceNumberToMicros(bar.high, 'bar high', 'DOWN')),
          lowPriceMicros: yield* Effect.fromResult(priceNumberToMicros(bar.low, 'bar low', 'UP')),
        }
      }),
    )
    const peak = yield* Effect.fromResult(
      computeCausalPeakFavorablePriceMicros({
        side: short ? PositionSide.Short : PositionSide.Long,
        entryPriceMicros: price,
        entryOccurredAt: last.occurredAt,
        observedAt,
        completedBars: bars,
      }),
    )
    const { bid, ask, quote } = yield* Effect.fromResult(
      verifiedPositionQuote(
        { ...hold.evidence, symbol, ...(short ? { positionSide: 'SHORT' as const } : {}) },
        hold.evidence.source,
      ),
    )
    if (!fresh(intradayInstantNanos(quote.eventAt))) {
      advancePhase({ type: 'EXCURSION_EVALUATED', freshEvidence: false })
      return { _tag: 'StaleQuote', reason: 'stale-quote' } as const
    }
    advancePhase({ type: 'EXCURSION_EVALUATED', freshEvidence: true })
    const quantity = BigInt(group.quantityAtoms)
    const validUntil = utcInstantFromEpochMillis(
      Math.min(
        Date.parse(hold.validUntil),
        end + 60_000,
        Date.parse(group.parent.evidence.observedAt) + be30Config.maxQuoteAgeMs,
      ),
    )
    if ((yield* currentUtcInstant) >= validUntil) {
      advancePhase({ type: 'COMMAND_EVALUATED', expired: true, commandReady: false })
      return { _tag: 'Expired', reason: 'expired-before-plan' } as const
    }
    const command = yield* Effect.fromResult(
      makeBe30Command(
        {
          intentId,
          accountId: parent.accountId,
          cycleId: cycle.identity.cycleId,
          entryDecisionHash: hold.entryDecisionHash,
          authorityGenerationHash: hold.evidence.authorityGenerationHash,
          reconciliationId: state.reconciliation.reconciliationId,
          excursionContentHash: excursion.manifest.contentHash,
          validUntil,
          parentBrokerOrderId: parent.brokerOrderId,
          profitBrokerOrderId: profit.brokerOrderId,
          profitClientOrderId: profit.clientOrderId,
        },
        {
          symbol,
          side: short ? 'SHORT' : 'LONG',
          asOf: observedAt,
          feeSlippageBufferMicros: be30CostBuffer(price),
          entry: {
            filledAt: last.occurredAt,
            priceMicros: price,
            status: contractOrderStatusToAlpaca(OrderStatus.Filled),
            orderedQuantityAtoms: quantity,
            filledQuantityAtoms: quantity,
          },
          protection: {
            observedAt: group.parent.evidence.observedAt,
            openQuantityAtoms: quantity,
            stopQuantityAtoms: quantity,
            stopFilledQuantityAtoms: 0n,
            stopStatus: stop.status,
            initialStopPriceMicros: BigInt(protection.stopPriceMicros),
            stopPriceMicros: BigInt(protection.stopPriceMicros),
            stopLimitPriceMicros: BigInt(protection.stopLimitPriceMicros),
            takeProfit: {
              priceMicros: BigInt(protection.profitLimitPriceMicros),
              quantityAtoms: quantity,
              filledQuantityAtoms: 0n,
              status: profit.status,
            },
            identity: {
              brokerOrderId: stop.brokerOrderId,
              currentClientOrderId: stop.clientOrderId,
              existingClientOrderIds: [...new Set([parent.clientOrderId, profit.clientOrderId])],
            },
          },
          quote: { symbol, observedAt: quote.eventAt, bidMicros: bid, askMicros: ask },
          completedBarMfe: { throughAt: query.rangeEndAt, peakPriceMicros: peak },
        },
        be30ConfigForProtocol(protocol).limitSlippageBps,
        be30ConfigForProtocol(protocol).policy.breakevenRatchet.activateFavorableBps,
      ),
    )
    if (command === null) {
      advancePhase({ type: 'COMMAND_EVALUATED', expired: false, commandReady: false })
      return { _tag: 'NotTriggered', reason: 'below-threshold' } as const
    }
    advancePhase({ type: 'COMMAND_EVALUATED', expired: false, commandReady: true })
    const now = yield* currentUtcInstant
    if (now >= validUntil) {
      advancePhase({ type: 'DISPATCH_EVALUATED', expired: true, aborted: false })
      return { _tag: 'Expired', reason: 'expired-before-dispatch' } as const
    }
    const outcome = yield* input.replace({
      config: be30ConfigForProtocol(protocol),
      be30: command,
      parent,
      expectedGroup: group,
      observedAt: now,
      positionQuantityAtoms: BigInt(position.quantityAtoms),
      entryPriceMicros: price,
      peakFavorablePriceMicros: peak,
      marketQuote: {
        bidPriceMicros: bid,
        askPriceMicros: ask,
        eventAt: quote.eventAt,
        ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
      },
      openSymbolStopOrderCount: input.openSymbolStopOrderCount,
      timeoutMs: Math.min(5000, Date.parse(validUntil) - Date.parse(now)),
    })
    yield* Effect.logInfo('BE30 protective stop dispatch').pipe(
      Effect.annotateLogs({
        intentId,
        requestHash: command.requestHash,
        outcome: outcome._tag,
      }),
    )
    if (outcome._tag === 'Aborted') {
      advancePhase({ type: 'DISPATCH_EVALUATED', expired: false, aborted: true })
      return { _tag: 'Aborted', intentId, requestHash: command.requestHash } as const
    }
    advancePhase({ type: 'DISPATCH_EVALUATED', expired: false, aborted: false })
    return {
      _tag: 'Triggered',
      reconciliation: {
        _tag: 'PostMutationReconciliation',
        cycle,
        observedAt: now,
        delayMs: 0,
        logContext: {
          cycleId: cycle.identity.cycleId,
          intentId,
          mutationAction: 'REPLACE_STOP',
          mutationPhase: 'CLOSE',
        },
      } satisfies PostMutationReconciliation,
    } as const
  })
