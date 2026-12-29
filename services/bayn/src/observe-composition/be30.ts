import { Duration, Effect, Option, Result } from 'effect'

import { PositionSide } from '../broker/alpaca/model'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import {
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  contractOrderStatusToAlpaca,
  isAlpacaWorkingLegStatus,
} from '../broker/alpaca/wire-adapters'
import type { AutonomousCycle } from '../cycle/model'
import { be30ConfigForProtocol, be30CostBuffer, makeBe30Command } from '../execution/be30'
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
import type { ReconciledProtectionGroup } from '../reconciliation/broker-reconciler-model'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { loadIntradaySnapshot } from './intraday-market-data'
import type { PostMutationReconciliation } from './model'

export type Be30EvaluationOutcome =
  | {
      readonly _tag: 'NotTriggered'
      readonly reason:
        | 'already-ratcheted'
        | 'ineligible-group'
        | 'ineligible-orders'
        | 'window-not-ready'
        | 'below-threshold'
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
    const { cycle, group, hold } = input
    const { portfolio, protocol, observedAt } = hold.evidence
    const { symbol, protection, intentId } = group
    const parent = group.parent.value
    const stop = parent.legs?.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit)
    if (
      group.be30 !== undefined ||
      group.verifiedRatchet !== undefined ||
      (portfolio.purpose === JevPurpose.Manage && portfolio.be30Command?.intentId === intentId) ||
      stop?.replaces !== undefined ||
      stop?.replacedBy !== undefined
    ) {
      return { _tag: 'NotTriggered', reason: 'already-ratcheted' } as const
    }
    if (
      input.openSymbolStopOrderCount !== 1 ||
      !hasBreakevenRatchetProtocol(protocol) ||
      portfolio.purpose !== JevPurpose.Manage ||
      portfolio.exitRequestedAt !== null ||
      isStopProtection(protection) ||
      !portfolio.protectionIntentIds.includes(intentId) ||
      Result.isFailure(verifyProtectionGroup(parent, group))
    ) {
      return { _tag: 'NotTriggered', reason: 'ineligible-group' } as const
    }
    const short = isEquityShortProtection(protection)
    const profit = isBracketProtection(protection)
      ? parent.legs?.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.Limit)
      : parent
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
      return { _tag: 'NotTriggered', reason: 'ineligible-orders' } as const
    }

    const start = firstFullMinute(last.occurredAt)
    const end = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
    if (end <= start || end === Date.parse(observedAt)) {
      return { _tag: 'NotTriggered', reason: 'window-not-ready' } as const
    }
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
    const config = be30ConfigForProtocol(protocol)
    const asOf = intradayInstantNanos(observedAt)
    const earliest = asOf - BigInt(config.maxQuoteAgeMs) * 1_000_000n
    const fresh = (at: bigint) => at >= BigInt(end) * 1_000_000n && at >= earliest && at <= asOf
    if (!fresh(intradayInstantNanos(group.parent.evidence.observedAt))) {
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
      return { _tag: 'StaleQuote', reason: 'excursion-unavailable' } as const
    }

    const isCloseTrail = config.policy.trailingStop.mode === 'peak_favorable'
    const price = BigInt(position.averageEntryPriceMicros)
    const bars = yield* Effect.forEach(excursion.bars, (bar) =>
      Effect.gen(function* () {
        if (isCloseTrail) {
          const closeMicros = yield* Effect.fromResult(
            priceNumberToMicros(bar.close, 'bar close', short ? 'UP' : 'DOWN'),
          )
          return {
            barEndAt: utcInstantFromEpochMillis(Date.parse(bar.eventAt) + 60_000),
            highPriceMicros: closeMicros,
            lowPriceMicros: closeMicros,
          }
        }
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
      return { _tag: 'StaleQuote', reason: 'stale-quote' } as const
    }
    const quantity = BigInt(group.quantityAtoms)
    const validUntil = utcInstantFromEpochMillis(
      Math.min(
        Date.parse(hold.validUntil),
        end + 60_000,
        Date.parse(group.parent.evidence.observedAt) + config.maxQuoteAgeMs,
      ),
    )
    if ((yield* currentUtcInstant) >= validUntil) {
      return { _tag: 'Expired', reason: 'expired-before-plan' } as const
    }
    const beBasis = {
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
    }
    const beSnapshot = {
      symbol,
      side: short ? ('SHORT' as const) : ('LONG' as const),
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
    }
    const command = yield* Effect.fromResult(
      config.policy.trailingStop.mode === 'peak_favorable'
        ? makeBe30Command(
            beBasis,
            beSnapshot,
            config.limitSlippageBps,
            config.policy.trailingStop.activateFavorableBps,
            'CLOSE_TRAIL_BPS',
            config.policy.trailingStop.trailDistanceBps,
          )
        : config.policy.breakevenRatchet.mode === 'entry_breakeven'
          ? makeBe30Command(
              beBasis,
              beSnapshot,
              config.limitSlippageBps,
              config.policy.breakevenRatchet.activateFavorableBps,
            )
          : Result.succeed(null),
    )
    if (command === null) {
      return { _tag: 'NotTriggered', reason: 'below-threshold' } as const
    }
    const now = yield* currentUtcInstant
    if (now >= validUntil) {
      return { _tag: 'Expired', reason: 'expired-before-dispatch' } as const
    }
    const outcome = yield* input.replace({
      config,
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
      return { _tag: 'Aborted', intentId, requestHash: command.requestHash } as const
    }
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
