import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { JevContractError } from '../../jev/contract'
import type { StrategyDefinition, TargetPortfolio, VerifiedStrategyContext } from '../core'
import { xenonIntradayCoreStrategyName, type XenonIntradayCorePolicy } from './policy'
import {
  XenonIntradayCorePlanner,
  type XenonBarInput,
  type XenonHistorySnapshot,
  type XenonPlannedOrder,
  type XenonSessionStartInput,
  type XenonSessionStateSnapshot,
} from './signals'

export interface XenonDecisionMarket {
  readonly sessionStart: XenonSessionStartInput
  readonly priorHistory: XenonHistorySnapshot
  readonly sessionState: XenonSessionStateSnapshot | null
  readonly minuteIndex: number
  readonly bar: XenonBarInput
}

export interface XenonTargetPortfolio extends TargetPortfolio {
  readonly orderedSymbols: readonly string[]
  readonly orders: readonly XenonPlannedOrder[]
  readonly nextSessionState: XenonSessionStateSnapshot
  readonly evidenceHash: string
}

const toEvidencePayload = (orders: readonly XenonPlannedOrder[]) =>
  orders.map((order) =>
    order.action === 'EXIT'
      ? { action: order.action, symbol: order.symbol, tag: order.tag }
      : {
          action: order.action,
          symbol: order.symbol,
          side: order.side,
          notionalUsd: order.notionalUsd,
          stopPrice: order.stopPrice,
          maxHoldMinutes: order.maxHoldMinutes,
          tag: order.tag,
          entryLimitPriceMicros: order.bracketMicros.entryLimitPriceMicros.toString(),
          stopPriceMicros: order.bracketMicros.stopPriceMicros.toString(),
          stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros.toString(),
        },
  )

/**
 * Pure opt-in Bayn `StrategyDefinition` adapter for `XenonIntradayCorePlanner`.
 *
 * Caller contract:
 * - Supply causally forward-filled minute prices paired with explicit per-minute validity masks
 *   (matching `jev_harness_v2` forward-fill semantics for interior missing bars such as `m=0..29`).
 * - Supply strategy-owned open positions in `bar.positions`; non-allowlisted symbols (such as `SPY`)
 *   are ignored at the planner boundary so unrelated benchmark holdings cannot suppress entries or
 *   trigger `P2_EXIT` liquidations.
 * - Persist end-of-day history via `XenonIntradayCorePlanner.onSessionEnd` and pass `nextSessionState`
 *   sequentially across decision minutes (`m = 0, 1, 29, 180, p2Exit`).
 * - `orderedSymbols` communicates requested OPP-first submission priority and `targetWeights` gives
 *   sparse signed fractional weights; downstream execution owns batch submission semantics and must
 *   enforce `enforceTargetWeightCap: true`.
 */
export const makeXenonIntradayCoreDefinition = (
  policy: XenonIntradayCorePolicy,
): StrategyDefinition<XenonDecisionMarket, JevContractError, XenonTargetPortfolio, XenonIntradayCorePolicy> => ({
  name: xenonIntradayCoreStrategyName,
  holdingPeriod: 'INTRADAY',
  parameters: policy,
  decide: (context: VerifiedStrategyContext<XenonDecisionMarket>) => {
    const { market } = context
    if (!Number.isFinite(market.sessionStart.equityUsd) || market.sessionStart.equityUsd <= 0) {
      return Result.fail(new JevContractError({ message: 'Xenon intraday core equity must be positive finite' }))
    }
    if (!Number.isInteger(market.minuteIndex) || market.minuteIndex < 0) {
      return Result.fail(
        new JevContractError({ message: 'Xenon intraday core minuteIndex must be a non-negative integer' }),
      )
    }

    const planner = new XenonIntradayCorePlanner(policy)
    planner.importHistory(market.priorHistory)
    planner.onSessionStart(market.sessionStart)
    if (market.sessionState !== null) {
      planner.importSessionState(market.sessionState)
    }

    const orders = planner.onBar(market.minuteIndex, market.bar)
    const targetWeights: Record<string, number> = {}
    const orderedSymbols: string[] = []
    for (const order of orders) {
      orderedSymbols.push(order.symbol)
      if (order.action === 'EXIT') {
        targetWeights[order.symbol] = 0
      } else {
        const sign = order.side === 'LONG' ? 1 : -1
        targetWeights[order.symbol] = (sign * order.notionalUsd) / market.sessionStart.equityUsd
      }
    }

    const nextSessionState = planner.exportSessionState()
    return canonicalHashV1Result({
      schemaVersion: policy.schemaVersion,
      variant: policy.variant,
      date: market.sessionStart.date,
      minuteIndex: market.minuteIndex,
      orders: toEvidencePayload(orders),
    }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Failed to hash Xenon decision evidence', cause })),
      Result.map((evidenceHash) => ({
        targetWeights,
        orderedSymbols,
        orders,
        nextSessionState,
        evidenceHash,
      })),
    )
  },
})
