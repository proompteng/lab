import { Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { equityClockSession } from '../equity-hours'
import { equityShortIsEligible, type EquityShortEligibility } from '../execution/equity-short'
import { canonicalHashV1Result } from '../hash'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { quantityFromNumber, quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import {
  type XenonPlannedEnterOrder,
  planXenonProtectiveBracket,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { AlphaGateSide, evaluateShortDisplayedBidDepthGate } from './alpha-gates'
import { JevContractError } from './contract'
import { jevExitLimitValue } from './liquidation-economics'
import { JevPurpose, type JevPortfolio } from './portfolio'
import type { JevProtocolMaterial } from './protocol'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { shortCoverCostMicros } from './short-entry'
import { ShortFundedExitPlanSchema, type ShortFundedExitPlan } from './short-exit-plan'
import { JevFundedExitPlanSchema, type JevFundedExitPlan } from './strategy-exit-plan'
import { protectiveStopLimitSlippageBps, v57SafetyTakeProfitBps } from './v47-equity-policy'

type XenonFundingObservation = {
  readonly protocol: JevProtocolMaterial
  readonly snapshot: StrategyMarketSnapshot
  readonly portfolio?: JevPortfolio
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
}

type FundedXenonEntry = {
  readonly symbol: string
  readonly weight: number
  readonly exitPlan: JevFundedExitPlan | ShortFundedExitPlan
}

/** Bayn's PAPER bracket requires a take-profit leg even for time-based Xenon exits. */
export const fundXenonEntry = (
  observation: XenonFundingObservation,
  order: XenonPlannedEnterOrder,
  availableSharesFor: (
    side: XenonPlannedEnterOrder['side'],
    entryPriceMicros: bigint,
    stopLimitPriceMicros: bigint,
  ) => bigint,
): Result.Result<FundedXenonEntry | null, JevContractError> =>
  Result.gen(function* () {
    const { symbol, side, bracketMicros, maxHoldMinutes } = order
    const { protocol, snapshot, portfolio } = observation
    const { observedAt, rangeStartAt, rangeEndAt, snapshotId } = snapshot.manifest
    const quote = snapshot.latestQuotes[symbol]
    if (
      portfolio?.purpose !== JevPurpose.Entry ||
      quote === undefined ||
      maxHoldMinutes > protocol.maximumHoldingMinutes ||
      isSideInPostStopCooldown(
        portfolio.sessionStoppedSides,
        symbol,
        side,
        postStopCooldownWindowForProtocol(protocol, observedAt),
      )
    )
      return null
    const lastBar = snapshot.bars.findLast(
      (bar) => bar.symbol === symbol && bar.final && Date.parse(bar.eventAt) === Date.parse(rangeEndAt) - 60_000,
    )
    if (lastBar === undefined) return null
    const bracket = planXenonProtectiveBracket({
      symbol,
      side,
      refPriceMicros: usdToMicros(lastBar.close),
      stopBps: bracketMicros.stopDistanceBps,
      stopLimitSlippageBps: protectiveStopLimitSlippageBps(protocol),
      entryLimitSlippageBps: protocol.maximumEntryLimitSlippageBps,
      safetyTakeProfitBps: v57SafetyTakeProfitBps,
    })
    if (
      bracket === null ||
      bracket.safetyTakeProfitPriceMicros === null ||
      bracket.stopPriceMicros !== bracketMicros.stopPriceMicros ||
      bracket.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros
    )
      return null
    const {
      entryLimitPriceMicros: entry,
      stopPriceMicros,
      stopLimitPriceMicros,
      safetyTakeProfitPriceMicros: target,
    } = bracket
    const availableShares = availableSharesFor(side, entry, stopLimitPriceMicros)
    const account = portfolio.brokerState.account
    const equity = BigInt(account.equityMicros)
    const short = side === 'SHORT'
    const requestedShares = usdToMicros(order.notionalUsd) / entry
    const shares = requestedShares < availableShares ? requestedShares : availableShares
    if (shares <= 0n || equity <= 0n) return null
    const quantityAtoms = shares * quantityScale
    if (short) {
      if (
        equityClockSession(observedAt) !== 'regular' ||
        !equityShortIsEligible(observation.equityShortEligibility?.[symbol], account.accountId, symbol, observedAt)
      )
        return null
      const depth = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: quantityAtoms,
        displayedBidQuantityAtoms: yield* quantityFromNumber(quote.bidSize),
      })
      if (!depth.admitted) return null
    }
    const notionalMicros = shares * entry
    const weight = Number((notionalMicros * 1_000_000_000n + equity - 1n) / equity) / 1_000_000_000
    const fees = yield* calculateSessionFees(
      [{ symbol, side: short ? 'sell' : 'buy', quantityAtoms, notionalMicros }],
      protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      rangeEndAt,
    )
    const terms = {
      symbol,
      source: { setup: 'XENON_V2D', tag: order.tag, targetBasis: 'PROTECTIVE_BRACKET' },
      sourceStartAt: rangeStartAt,
      sourceEndAt: rangeEndAt,
      maximumHoldingMinutes: maxHoldMinutes,
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: stopLimitPriceMicros.toString(),
      profitLimitPriceMicros: target.toString(),
      rule: 'source-anchored-complete-plan',
    } as const
    const maximumQuantityAtoms = quantityAtoms.toString()
    const proposalId = yield* canonicalHashV1Result({
      ...terms,
      snapshotId,
      side,
      entry: entry.toString(),
      maximumQuantityAtoms,
      protocol: protocol.schemaVersion,
    })
    const economics = { protocol, symbol, feeAt: rangeEndAt, quantityAtoms }
    if (short) {
      const proceeds = notionalMicros - fees.cashMicros
      const stopCost = yield* shortCoverCostMicros({ ...economics, priceMicros: stopLimitPriceMicros })
      const profitCost = yield* shortCoverCostMicros({ ...economics, priceMicros: target })
      const exitPlan = yield* Schema.decodeUnknownResult(ShortFundedExitPlanSchema)({
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
        levels: {
          ...terms,
          proposalId,
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
          positionSide: 'SHORT',
          minimumEntryPriceMicros: entry.toString(),
        },
        maximumQuantityAtoms,
        saleNetProceedsMicros: proceeds.toString(),
        collateralMicros: ((notionalMicros * 3n + 1n) / 2n).toString(),
        estimatedStopPnlMicros: (proceeds - stopCost).toString(),
        estimatedTargetPnlMicros: (proceeds - profitCost).toString(),
      })
      return { symbol, weight: -weight, exitPlan }
    }
    const stop = yield* jevExitLimitValue({ ...economics, limitPriceMicros: stopLimitPriceMicros })
    const profit = yield* jevExitLimitValue({ ...economics, limitPriceMicros: target })
    const exitPlan = yield* Schema.decodeUnknownResult(JevFundedExitPlanSchema)({
      schemaVersion: 'bayn.jev-funded-exit-plan.v4',
      levels: {
        ...terms,
        proposalId,
        schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
        maximumEntryPriceMicros: entry.toString(),
      },
      maximumQuantityAtoms,
      acquisitionCostMicros: (notionalMicros + fees.cashMicros).toString(),
      estimatedStopNetMicros: stop.conservativeNetMicros.toString(),
      estimatedTargetNetMicros: profit.conservativeNetMicros.toString(),
    })
    return { symbol, weight, exitPlan }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not fund Xenon protective bracket', cause })),
  )
