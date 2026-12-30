import { Result, Schema } from 'effect'

import { OrderSide, OrderType, type Fill } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { instrumentMarket } from '../instruments'
import type { IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions, type MarketHours } from '../market-hours'
import { quantityScale } from '../quantity'
import { reportedPositionBasis } from '../reconciliation/position-cost-reporting'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import {
  evaluateObservedP2CounterDirectionCandidate,
  type XenonObservedBarWindowStats,
  type XenonObservedQuote,
} from '../strategy/xenon-intraday-core/observed-ranking'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import { XenonIntradayCorePlanner, type XenonOrderSide } from '../strategy/xenon-intraday-core/signals'
import { parseUtcMillis } from '../time'
import { roundUnsignedHalfUp } from '../unsigned-round-half-up'
import { JevContractError } from './contract'
import { jevExitLimitValue, jevLiquidationValue } from './liquidation-economics'
import { be30CommandForPlan, isTerminalJevOrder, type JevManagedPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { usesXenonRollingThesisInvalidation } from './protocol-schema'
import type { JevProtocolMaterial } from './retained-protocol-schemas'
import { shortCoverCostMicros } from './short-entry'
import { v52CandidateSymbols } from './v47-equity-policy'
import { XenonHistorySchema } from './xenon-history'
import {
  extractObservedQuote,
  extractObservedWindowStats,
  indexXenonBarsBySymbol,
  parseUtcNanos,
} from './xenon-signals'

const symbols = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
})

const validHistory = Schema.is(XenonHistorySchema)

export type XenonRollingThesisProtocol = {
  readonly schemaVersion?: string
  readonly equityPolicyHash?: string
  readonly decisionDelaySeconds?: number
  readonly maximumQuoteAgeMs: number
  readonly maximumEntryLimitSlippageBps?: number
  readonly executionModel?: JevProtocolMaterial['executionModel']
}

export interface XenonRollingThesisEvaluation {
  readonly invalidated: boolean
  readonly reason: string
  readonly symbolQuote?: IntradayQuote
}

const noExit = (reason: string): XenonRollingThesisEvaluation => ({ invalidated: false, reason })

const isXenonP2Plan = (plan: FundedEntryExitPlan): boolean => {
  const { source } = plan.levels
  return 'setup' in source && source.setup === 'XENON_V2D' && source.tag.startsWith('P2_')
}

const resolveHeldSymbolInventory = (
  portfolio: JevManagedPortfolio,
  plan: FundedEntryExitPlan,
  sessionDate: string,
  symbol: string,
):
  | {
      readonly ok: true
      readonly absQty: bigint
      readonly absCostBasisMicros: bigint
      readonly entryFeesMicros: bigint
      readonly symbolFills: readonly Fill[]
    }
  | { readonly ok: false; readonly reason: string } => {
  if (plan.levels.symbol !== symbol) return { ok: false, reason: 'plan-symbol-mismatch' }
  const short = isShortExitPlan(plan)
  const expectedEntrySide = short ? OrderSide.Sell : OrderSide.Buy
  const position = portfolio.brokerState.positions.find(
    (entry) => entry.symbol === symbol && BigInt(entry.quantityAtoms) !== 0n,
  )
  if (position === undefined) return { ok: false, reason: 'missing-held-position' }
  const rawQty = BigInt(position.quantityAtoms)
  if (short ? rawQty >= 0n : rawQty <= 0n) return { ok: false, reason: 'position-side-mismatch' }
  const absQty = rawQty < 0n ? -rawQty : rawQty
  const rawCostBasis = BigInt(position.costBasisMicros)
  if (short ? rawCostBasis >= 0n : rawCostBasis <= 0n) return { ok: false, reason: 'invalid-cost-basis' }
  const absCostBasisMicros = rawCostBasis < 0n ? -rawCostBasis : rawCostBasis

  const symbolFills = portfolio.entryFills.filter((fill) => fill.symbol === symbol)
  if (symbolFills.length === 0) return { ok: false, reason: 'missing-symbol-fills' }

  const accountId = portfolio.brokerState.account.accountId
  const positionsObservedAt = portfolio.brokerState.positionsObservedAt
  for (const fill of symbolFills) {
    if (
      fill.accountId !== accountId ||
      fill.side !== expectedEntrySide ||
      fill.intentId === undefined ||
      !portfolio.entryIntentIds.includes(fill.intentId) ||
      fill.occurredAt < plan.levels.sourceEndAt ||
      fill.occurredAt.slice(0, 10) !== sessionDate ||
      fill.occurredAt > positionsObservedAt ||
      BigInt(fill.quantityAtoms) <= 0n ||
      BigInt(fill.priceAtoms) <= 0n ||
      BigInt(fill.feeMicros) < 0n ||
      !portfolio.brokerState.orders.some(
        (order) =>
          order.accountId === fill.accountId &&
          order.intentId === fill.intentId &&
          order.brokerOrderId === fill.brokerOrderId &&
          order.clientOrderId === fill.clientOrderId &&
          order.symbol === fill.symbol &&
          order.side === fill.side,
      )
    ) {
      return { ok: false, reason: 'invalid-symbol-fills' }
    }
  }

  if (
    portfolio.brokerState.orders.some(
      (order) => !isTerminalJevOrder(order.status) && order.symbol === symbol && order.side === expectedEntrySide,
    )
  ) {
    return { ok: false, reason: 'unsettled-entry-order' }
  }

  const totalFillQtyAtoms = symbolFills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
  if (totalFillQtyAtoms <= 0n || absQty > totalFillQtyAtoms) {
    return { ok: false, reason: 'fill-quantity-mismatch' }
  }

  let totalPlannedFillQty = 0n
  let totalPlannedHeldQty = 0n
  for (const plannedSymbol of Object.keys(portfolio.exitPolicy.plans)) {
    const pFillQty = portfolio.entryFills
      .filter((fill) => fill.symbol === plannedSymbol)
      .reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
    const heldEntry = portfolio.brokerState.positions.find(
      (entry) => entry.symbol === plannedSymbol && BigInt(entry.quantityAtoms) !== 0n,
    )
    const rawHeld = heldEntry === undefined ? 0n : BigInt(heldEntry.quantityAtoms)
    const pHeldQty = rawHeld < 0n ? -rawHeld : rawHeld
    if (pHeldQty > pFillQty) return { ok: false, reason: 'inventory-mismatch' }
    totalPlannedFillQty += pFillQty
    totalPlannedHeldQty += pHeldQty
  }
  if (
    totalPlannedFillQty -
      BigInt(portfolio.entryInventoryDebit.quantityAtoms) -
      BigInt(portfolio.protectionDisposals.quantityAtoms) !==
    totalPlannedHeldQty
  ) {
    return { ok: false, reason: 'inventory-mismatch' }
  }

  let totalFillNotionalMicros = 0n
  let weightedNumerator = 0n
  let runningQty = 0n
  let runningAvgMicros = 0n
  for (const fill of symbolFills) {
    const qty = BigInt(fill.quantityAtoms)
    const price = BigInt(fill.priceAtoms)
    const notional = roundUnsignedHalfUp(qty * price, 1_000_000_000_000n)
    if (Result.isFailure(notional)) return { ok: false, reason: 'cost-basis-mismatch' }
    totalFillNotionalMicros += notional.success
    weightedNumerator += qty * price
    const nextQty = runningQty + qty
    const denominator = nextQty * 1_000n
    const numerator = runningAvgMicros * runningQty * 1_000n + qty * price
    runningAvgMicros = (numerator * 2n + denominator) / (denominator * 2n)
    runningQty = nextQty
  }
  const expectedFillCostResult =
    absQty === totalFillQtyAtoms
      ? Result.succeed(totalFillNotionalMicros)
      : roundUnsignedHalfUp(totalFillNotionalMicros * absQty, totalFillQtyAtoms)
  if (Result.isFailure(expectedFillCostResult)) return { ok: false, reason: 'cost-basis-mismatch' }
  const basis = reportedPositionBasis(weightedNumerator, totalFillQtyAtoms, absQty)
  const seqBasis = reportedPositionBasis(runningAvgMicros * 1_000n, 1n, absQty)
  const allowedCostBases = [
    expectedFillCostResult.success,
    basis.weightedCost,
    basis.microAverageCost,
    basis.atomAverageCost,
    seqBasis.weightedCost,
    seqBasis.microAverageCost,
    seqBasis.atomAverageCost,
  ]
  if (!allowedCostBases.includes(absCostBasisMicros)) {
    return { ok: false, reason: 'cost-basis-mismatch' }
  }

  const totalFillFeeMicros = symbolFills.reduce((sum, fill) => sum + BigInt(fill.feeMicros), 0n)
  const entryFeesMicros = (totalFillFeeMicros * absQty) / totalFillQtyAtoms
  return { ok: true, absQty, absCostBasisMicros, entryFeesMicros, symbolFills }
}

export const isEligibleXenonRollingThesisCheckpoint = (input: {
  readonly protocol: XenonRollingThesisProtocol
  readonly plan: FundedEntryExitPlan
  readonly portfolio: JevManagedPortfolio
  readonly calendar: MarketHours
  readonly sessionDate: string
  readonly observedAt: string
  readonly symbol: string
}): boolean => {
  const { protocol, plan, portfolio, calendar, sessionDate, observedAt, symbol } = input
  if (
    protocol.schemaVersion === undefined ||
    !usesXenonRollingThesisInvalidation({
      schemaVersion: protocol.schemaVersion,
      ...(protocol.equityPolicyHash === undefined ? {} : { equityPolicyHash: protocol.equityPolicyHash }),
    }) ||
    !isXenonP2Plan(plan) ||
    isContinuousMarket(calendar)
  ) {
    return false
  }
  const session = regularEquitySessions(calendar).find(({ date }) => date === sessionDate)
  if (session === undefined || observedAt >= session.closeAt) return false
  const observedMs = parseUtcMillis(observedAt)
  const openMs = parseUtcMillis(session.openAt)
  const closeMs = parseUtcMillis(session.closeAt)
  const sourceEndMs = parseUtcMillis(plan.levels.sourceEndAt)
  if (observedMs === undefined || openMs === undefined || closeMs === undefined || sourceEndMs === undefined) {
    return false
  }
  const rangeEndMs = Math.floor(observedMs / 60_000) * 60_000
  const decisionDelayMs = (protocol.decisionDelaySeconds ?? 1) * 1_000
  if (observedMs < rangeEndMs + decisionDelayMs || rangeEndMs <= sourceEndMs) return false
  const totalMinutes = (closeMs - openMs) / 60_000
  if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return false
  const minute = (rangeEndMs - openMs) / 60_000 - 1
  if (!isRollingXenonMinute(minute, totalMinutes)) return false
  const inventory = resolveHeldSymbolInventory(portfolio, plan, sessionDate, symbol)
  if (!inventory.ok) return false
  return inventory.symbolFills.every((fill) => {
    const fillMs = parseUtcMillis(fill.occurredAt)
    return fillMs !== undefined && fillMs < rangeEndMs
  })
}

export const evaluateXenonRollingThesisInvalidation = (input: {
  readonly protocol: XenonRollingThesisProtocol
  readonly plan: FundedEntryExitPlan
  readonly portfolio: JevManagedPortfolio
  readonly snapshot: StrategyMarketSnapshot
  readonly sessionDate: string
  readonly observedAt: string
  readonly symbol: string
}): Result.Result<XenonRollingThesisEvaluation, JevContractError> =>
  Result.gen(function* () {
    const { protocol, plan, portfolio, snapshot, sessionDate, observedAt, symbol } = input
    const { manifest } = snapshot
    if (
      !isEligibleXenonRollingThesisCheckpoint({
        protocol,
        plan,
        portfolio,
        calendar: manifest.calendar,
        sessionDate,
        observedAt,
        symbol,
      })
    ) {
      return noExit('not-eligible-checkpoint')
    }
    if (isContinuousMarket(manifest.calendar)) return noExit('not-eligible-checkpoint')
    const session = regularEquitySessions(manifest.calendar).find(({ date }) => date === sessionDate)
    if (session === undefined || manifest.rangeStartAt !== session.openAt) {
      return noExit('invalid-session-range')
    }
    const observedMs = parseUtcMillis(observedAt)
    const openMs = parseUtcMillis(session.openAt)
    const closeMs = parseUtcMillis(session.closeAt)
    const rangeEndMs = parseUtcMillis(manifest.rangeEndAt)
    const sourceEndMs = parseUtcMillis(plan.levels.sourceEndAt)
    if (
      observedMs === undefined ||
      openMs === undefined ||
      closeMs === undefined ||
      rangeEndMs === undefined ||
      sourceEndMs === undefined ||
      rangeEndMs !== Math.floor(observedMs / 60_000) * 60_000
    ) {
      return noExit('invalid-checkpoint-timestamps')
    }
    const totalMinutes = (closeMs - openMs) / 60_000
    const minute = (rangeEndMs - openMs) / 60_000 - 1
    const entrySignalMinute = (sourceEndMs - openMs) / 60_000 - 1
    const lookbackStartMinute = minute - rollingXenonSchedule.lookbackMinutes
    if (
      !Number.isInteger(entrySignalMinute) ||
      entrySignalMinute < 0 ||
      entrySignalMinute >= minute ||
      !Number.isInteger(lookbackStartMinute) ||
      lookbackStartMinute < 0
    ) {
      return noExit('invalid-checkpoint-minute-bounds')
    }
    if (protocol.executionModel === undefined || protocol.maximumEntryLimitSlippageBps === undefined) {
      return yield* Result.fail(
        new JevContractError({ message: 'Rolling thesis invalidation requires execution economics fields' }),
      )
    }

    const xenonHistory = portfolio.xenonHistory
    if (!validHistory(xenonHistory)) return noExit('missing-xenon-history')
    const histCloses: number[][] = []
    const histRanges: number[][] = []
    const histDvols: number[][] = []
    for (const day of xenonHistory) {
      if (day.sessionDate >= sessionDate) return noExit('incomplete-xenon-history')
      const closes: number[] = []
      const ranges: number[] = []
      const dollarVolumes: number[] = []
      for (const meta of symbols) {
        const stats = day.symbols[meta.symbol]
        if (stats === undefined) return noExit('missing-symbol-history')
        closes.push(stats.close)
        ranges.push(stats.rangeBps)
        dollarVolumes.push(stats.volume * stats.close)
      }
      histCloses.push(closes)
      histRanges.push(ranges)
      histDvols.push(dollarVolumes)
    }

    const cutoffNanos = parseUtcNanos(observedAt)
    const openNanos = parseUtcNanos(session.openAt)
    if (cutoffNanos === null || openNanos === null) return noExit('invalid-nanos-clock')

    const indexedBars = indexXenonBarsBySymbol(snapshot.bars, openMs, openNanos, minute, cutoffNanos)
    if (Result.isFailure(indexedBars)) return noExit('ambiguous-bars')
    const bySymbol = indexedBars.success

    const symbolBars = bySymbol.get(symbol)
    const entrySignalBar = symbolBars?.get(entrySignalMinute)
    const checkpointBar = symbolBars?.get(minute)
    if (
      entrySignalBar === undefined ||
      checkpointBar === undefined ||
      !Number.isFinite(entrySignalBar.close) ||
      entrySignalBar.close <= 0 ||
      !Number.isFinite(checkpointBar.close) ||
      checkpointBar.close <= 0
    ) {
      return noExit('missing-post-entry-bars')
    }

    const short = isShortExitPlan(plan)
    const heldSide: XenonOrderSide = short ? 'SHORT' : 'LONG'
    const counterSide: 1 | -1 = short ? 1 : -1
    if (counterSide * (checkpointBar.close - entrySignalBar.close) <= 0) {
      return noExit('no-post-entry-adverse-move')
    }

    const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
    const rawSymbolQuote = snapshot.latestQuotes[symbol]
    const observedQuotes: (XenonObservedQuote | null)[] = symbols.map((meta) => {
      const candidateQuote = snapshot.latestQuotes[meta.symbol]
      if (candidateQuote !== undefined && candidateQuote.feed !== 'iex') return null
      return extractObservedQuote(
        meta.symbol,
        candidateQuote,
        cutoffNanos,
        openNanos,
        protocol.maximumQuoteAgeMs,
        excludedSymbols.has(meta.symbol),
      )
    })
    const targetIndex = symbols.findIndex((meta) => meta.symbol === symbol)
    if (
      targetIndex < 0 ||
      rawSymbolQuote === undefined ||
      rawSymbolQuote.feed !== 'iex' ||
      rawSymbolQuote.symbol !== symbol ||
      observedQuotes[targetIndex] === null
    ) {
      return noExit('unverified-symbol-quote')
    }
    const windowStats: (XenonObservedBarWindowStats | null)[] = symbols.map((meta) => {
      const bars = bySymbol.get(meta.symbol)
      return bars === undefined ? null : extractObservedWindowStats(bars, lookbackStartMinute, minute)
    })

    const planner = new XenonIntradayCorePlanner(policy)
    planner.importHistory({ histCloses, histRanges, histDvols, lastSymbols: v52CandidateSymbols })
    planner.onSessionStart({
      date: sessionDate,
      equityUsd: Number(portfolio.brokerState.account.equityMicros) / 1_000_000,
      totalMinutes,
      flattenBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
      symbols,
      hasPrevDay: true,
      prevDay: { close: histCloses.at(-1) ?? null, rangeBps: histRanges.at(-1) ?? null },
    })
    const signalMetrics = planner.exportSignalMetrics()
    const rows = symbols.map((meta) => bySymbol.get(meta.symbol))
    const counterEvaluation = evaluateObservedP2CounterDirectionCandidate({
      policy,
      symbols,
      targetSymbol: symbol,
      heldSide,
      cm: rows.map((row) => row?.get(minute)?.close ?? Number.NaN),
      c150: rows.map((row) => row?.get(lookbackStartMinute)?.close ?? Number.NaN),
      valM: rows.map((row) => row?.has(minute) === true),
      val150: rows.map((row) => row?.has(lookbackStartMinute) === true),
      atr: planner.exportObservedAtr10Bps(),
      dvol: signalMetrics.dvol10Usd,
      observed: { quotes: observedQuotes, windowStats },
    })
    if (!counterEvaluation.qualified) {
      return noExit(counterEvaluation.reason ?? 'counter-direction-not-qualified')
    }

    const inventory = resolveHeldSymbolInventory(portfolio, plan, sessionDate, symbol)
    if (!inventory.ok) return noExit(inventory.reason)
    const { absQty, absCostBasisMicros, entryFeesMicros } = inventory

    const legBe30 = be30CommandForPlan(plan.levels, portfolio)
    const activeStopPriceMicros = BigInt(legBe30?.stopPriceMicros ?? plan.levels.stopPriceMicros)
    const activeStopLimitPriceMicros = BigInt(legBe30?.stopLimitPriceMicros ?? plan.levels.stopLimitPriceMicros)
    const fullProtocol = {
      executionModel: protocol.executionModel,
      maximumEntryLimitSlippageBps: protocol.maximumEntryLimitSlippageBps,
    } as JevProtocolMaterial

    if (!short) {
      const bidMicros = yield* priceNumberToMicros(rawSymbolQuote.bidPrice, 'bid', 'DOWN').pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Invalid bid price for thesis exit', cause })),
      )
      if (bidMicros <= activeStopPriceMicros) return noExit('stop-already-crossed')
      if ((bidMicros * absQty) / quantityScale >= absCostBasisMicros) return noExit('not-underwater-gross')
      const heldAcquisitionCostMicros = absCostBasisMicros + entryFeesMicros
      const atQuote = yield* jevExitLimitValue({
        feeAt: observedAt,
        protocol: fullProtocol,
        symbol,
        quantityAtoms: absQty,
        limitPriceMicros: bidMicros,
      })
      const executable = yield* jevLiquidationValue({
        feeAt: observedAt,
        protocol: fullProtocol,
        symbol,
        quantityAtoms: absQty,
        bidMicros,
      })
      const stopLimit = yield* jevExitLimitValue({
        feeAt: observedAt,
        protocol: fullProtocol,
        symbol,
        quantityAtoms: absQty,
        limitPriceMicros: activeStopLimitPriceMicros,
      })
      if (atQuote.netMicros >= heldAcquisitionCostMicros) return noExit('not-underwater-net-at-quote')
      if (executable.conservativeNetMicros >= heldAcquisitionCostMicros) return noExit('not-underwater-executable')
      if (executable.conservativeNetMicros <= stopLimit.conservativeNetMicros) {
        return noExit('no-loss-reduction-vs-stop-limit')
      }
      return { invalidated: true, reason: 'thesis-invalidated', symbolQuote: rawSymbolQuote }
    }

    const askMicros = yield* priceNumberToMicros(rawSymbolQuote.askPrice, 'ask', 'UP').pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid ask price for thesis exit', cause })),
    )
    if (askMicros >= activeStopPriceMicros) return noExit('stop-already-crossed')
    if ((askMicros * absQty) / quantityScale <= absCostBasisMicros) return noExit('not-underwater-gross')
    const heldNetSaleProceedsMicros = absCostBasisMicros - entryFeesMicros
    const pricing = yield* deriveExecutionIntentPricing({
      symbol,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(symbol)),
      quantityAtoms: absQty,
      referencePriceMicros: askMicros,
      limitSlippageBps: BigInt(protocol.maximumEntryLimitSlippageBps),
    }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Short cover limit pricing failed for thesis exit', cause }),
      ),
    )
    const atQuoteCoverCostMicros = yield* shortCoverCostMicros({
      protocol: fullProtocol,
      symbol,
      feeAt: observedAt,
      quantityAtoms: absQty,
      priceMicros: askMicros,
    }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Short cover cost estimation failed for thesis exit', cause }),
      ),
    )
    const executableCoverCostMicros = yield* shortCoverCostMicros({
      protocol: fullProtocol,
      symbol,
      feeAt: observedAt,
      quantityAtoms: absQty,
      priceMicros: pricing.expectedExecutionPriceMicros,
    }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Short cover cost estimation failed for thesis exit', cause }),
      ),
    )
    const stopLimitCoverCostMicros = yield* shortCoverCostMicros({
      protocol: fullProtocol,
      symbol,
      feeAt: observedAt,
      quantityAtoms: absQty,
      priceMicros: activeStopLimitPriceMicros,
    }).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Short cover cost estimation failed for thesis exit', cause }),
      ),
    )
    if (atQuoteCoverCostMicros <= heldNetSaleProceedsMicros) return noExit('not-underwater-net-at-quote')
    if (executableCoverCostMicros <= heldNetSaleProceedsMicros) return noExit('not-underwater-executable')
    if (executableCoverCostMicros >= stopLimitCoverCostMicros) {
      return noExit('no-loss-reduction-vs-stop-limit')
    }
    return { invalidated: true, reason: 'thesis-invalidated', symbolQuote: rawSymbolQuote }
  })
