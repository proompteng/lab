import { Result, Schema } from 'effect'

import { OrderSide, OrderType } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { instrumentMarket } from '../instruments'
import type { IntradayQuote } from '../market-data/intraday/model'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions, type MarketHours } from '../market-hours'
import { quantityScale } from '../quantity'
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
import { JevContractError } from './contract'
import { jevExitLimitValue, jevLiquidationValue } from './liquidation-economics'
import type { JevManagedPortfolio } from './portfolio'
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
  const symbolFills = portfolio.entryFills.filter((fill) => fill.symbol === symbol)
  if (symbolFills.length === 0) return false
  return symbolFills.every((fill) => {
    const fillMs = parseUtcMillis(fill.occurredAt)
    return fillMs !== undefined && fillMs < rangeEndMs
  })
}

const isFreshTwoSidedIexQuote = (
  quote: IntradayQuote | undefined,
  symbol: string,
  observedAt: string,
  sessionOpenAt: string,
  maximumQuoteAgeMs: number,
  excluded: boolean,
): quote is IntradayQuote => {
  if (excluded || quote === undefined || quote.symbol !== symbol || quote.feed !== 'iex') return false
  const { bidPrice, askPrice, bidSize, askSize } = quote
  if (
    !Number.isFinite(bidPrice) ||
    bidPrice <= 0 ||
    !Number.isFinite(askPrice) ||
    askPrice < bidPrice ||
    !Number.isFinite(bidSize) ||
    bidSize <= 0 ||
    !Number.isFinite(askSize) ||
    askSize <= 0
  ) {
    return false
  }
  const cutoffNanos = parseUtcNanos(observedAt)
  const openNanos = parseUtcNanos(sessionOpenAt)
  const eventNanos = parseUtcNanos(quote.eventAt)
  const ingestedNanos = parseUtcNanos(quote.ingestedAt)
  if (cutoffNanos === null || openNanos === null || eventNanos === null || ingestedNanos === null) return false
  if (eventNanos < openNanos || ingestedNanos > cutoffNanos) return false
  const ageNanos = intradayAgeNanos(observedAt, quote.eventAt)
  return ageNanos >= 0n && ageNanos <= millisecondsAsNanos(maximumQuoteAgeMs)
}

const computeObservedAtr10Bps = (
  histRanges: readonly (readonly number[])[],
  lookback: number,
  symbolCount: number,
): number[] => {
  const tail = histRanges.slice(-lookback)
  const out = Array.from({ length: symbolCount }, () => Number.NaN)
  if (tail.length !== lookback || tail.some((row) => row.length !== symbolCount)) return out
  const latest = tail.at(-1)
  for (let si = 0; si < symbolCount; si++) {
    const last = latest?.[si]
    if (last === undefined || !Number.isFinite(last) || last <= 0) continue
    const ranges: number[] = []
    for (const row of tail) {
      const value = row[si]
      if (value !== undefined && Number.isFinite(value) && value > 0) ranges.push(value)
    }
    if (ranges.length < Math.ceil(lookback / 2)) continue
    ranges.sort((a, b) => a - b)
    const mid = Math.floor(ranges.length / 2)
    const hi = ranges[mid]
    const lo = ranges[mid - 1]
    const med = hi === undefined ? Number.NaN : ranges.length % 2 === 1 ? hi : lo === undefined ? hi : 0.5 * (lo + hi)
    if (Number.isFinite(med) && med > 20) out[si] = med
  }
  return out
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
    if (
      !isFreshTwoSidedIexQuote(
        rawSymbolQuote,
        symbol,
        observedAt,
        session.openAt,
        protocol.maximumQuoteAgeMs,
        excludedSymbols.has(symbol),
      )
    ) {
      return noExit('unverified-symbol-quote')
    }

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
      atr: computeObservedAtr10Bps(histRanges, policy.atrLookbackSessions, symbols.length),
      dvol: signalMetrics.dvol10Usd,
      observed: { quotes: observedQuotes, windowStats },
    })
    if (!counterEvaluation.qualified) {
      return noExit(counterEvaluation.reason ?? 'counter-direction-not-qualified')
    }

    const position = portfolio.brokerState.positions.find(
      (entry) => entry.symbol === symbol && BigInt(entry.quantityAtoms) !== 0n,
    )
    if (position === undefined) return noExit('missing-held-position')
    const rawQty = BigInt(position.quantityAtoms)
    if (short ? rawQty >= 0n : rawQty <= 0n) return noExit('position-side-mismatch')
    const absQty = rawQty < 0n ? -rawQty : rawQty
    const rawCostBasis = BigInt(position.costBasisMicros)
    if (short ? rawCostBasis >= 0n : rawCostBasis <= 0n) return noExit('invalid-cost-basis')
    const absCostBasisMicros = rawCostBasis < 0n ? -rawCostBasis : rawCostBasis

    const symbolFills = portfolio.entryFills.filter((fill) => fill.symbol === symbol)
    const totalFillQtyAtoms = symbolFills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
    if (totalFillQtyAtoms <= 0n || totalFillQtyAtoms < absQty) return noExit('fill-quantity-mismatch')
    const totalFillFeeMicros = symbolFills.reduce((sum, fill) => sum + BigInt(fill.feeMicros), 0n)
    const entryFeesMicros = (totalFillFeeMicros * absQty) / totalFillQtyAtoms

    const activeStopPriceMicros = BigInt(portfolio.be30Command?.stopPriceMicros ?? plan.levels.stopPriceMicros)
    const activeStopLimitPriceMicros = BigInt(
      portfolio.be30Command?.stopLimitPriceMicros ?? plan.levels.stopLimitPriceMicros,
    )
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
