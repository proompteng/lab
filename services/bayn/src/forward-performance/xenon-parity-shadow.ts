import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { portfolioRiskClusterForSymbol } from '../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import {
  XenonIntradayCorePlanner,
  type XenonHistorySnapshot,
  type XenonOpenPosition,
  type XenonPlannedEnterOrder,
  type XenonSymbolMeta,
} from '../strategy/xenon-intraday-core/signals'
import { compareCodePoint } from '../compare'

const BPS_SCALE = 10_000n
const PRICE_MICROS_SCALE = 1_000_000n

export const defaultXenonParitySymbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

export interface XenonMinuteBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

export interface XenonLiveLegObservation {
  readonly entryId: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string | null
  readonly filledShares: number
  readonly entryVwapMicros: string | null
  readonly exitVwapMicros: string | null
  readonly netPnlMicros: string | null
  readonly feesMicros: string
  readonly signalMicros: string | null
}

export interface XenonLiveSkipObservation {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string | null
  readonly reason: string
}

export interface XenonParityInput {
  readonly sessionDate: string
  readonly totalMinutes: 210 | 390
  readonly openingEquityMicros: string
  readonly symbols?: readonly XenonSymbolMeta[]
  readonly priorHistory: XenonHistorySnapshot
  readonly prevDayClose?: readonly (number | null)[] | null
  readonly prevDayRangeBps?: readonly (number | null)[] | null
  readonly minuteBarsBySymbol: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>
  /** Adverse slippage applied per side in basis points (e.g. 0 = frictionless, 2 = friction-parity). */
  readonly slippageBps: number
  /** Optional fee rate applied per side in basis points (defaults to 0 for commission-free equities). */
  readonly feeBpsPerSide?: number
  readonly liveLegs: readonly XenonLiveLegObservation[]
  readonly liveSkips?: readonly XenonLiveSkipObservation[]
}

export interface XenonTheoreticalLeg {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly entryMinute: number
  readonly entryPriceSource: 'NEXT_OPEN' | 'SIGNAL_CLOSE_FALLBACK'
  readonly exitMinute: number
  readonly exitReason: 'STOP' | 'MAX_HOLD' | 'F3_W1B_DROP' | 'P2_EXIT' | 'EOD_FLATTEN'
  readonly shares: string
  readonly entryPriceMicros: string
  readonly signalPriceMicros: string | null
  readonly entryVsSignalBps: number | null
  readonly exitPriceMicros: string
  readonly exitBenchmarkMicros: string
  readonly exitVsBenchmarkBps: number | null
  readonly roundTripBps: number | null
  readonly grossPnlMicros: string
  readonly feesMicros: string
  readonly netPnlMicros: string
  readonly notionalMicros: string
}

export interface XenonParityLegComparison {
  readonly key: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly matchStatus: 'MATCHED' | 'MISSED' | 'EXTRA_LIVE'
  readonly skipReason: string | null
  readonly theoreticalNetPnlMicros: string | null
  readonly liveNetPnlMicros: string | null
  readonly entrySlippageShortfallMicros: string | null
  readonly exitParityShortfallMicros: string | null
}

export interface XenonParityShadowReceipt {
  readonly schemaVersion: 'bayn.xenon-parity-shadow.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly sessionDate: string
  readonly variant: 'v2d_2phase'
  readonly slippageBps: number
  readonly feeBpsPerSide: number
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly theoreticalLegCount: number
  readonly liveLegCount: number
  readonly matchedLegCount: number
  readonly missedLegCount: number
  readonly extraLiveLegCount: number
  readonly coverageGaps: readonly string[]
  readonly theoreticalGrossPnlMicros: string
  readonly theoreticalFeesMicros: string
  readonly theoreticalNetPnlMicros: string
  readonly theoreticalNotionalMicros: string
  readonly liveNetPnlMicros: string | null
  readonly totalShortfallMicros: string | null
  readonly entrySlippageShortfallMicros: string
  readonly exitParityShortfallMicros: string
  readonly missedLegOpportunityMicros: string
  readonly extraLiveLegPnlMicros: string
  readonly missedByReason: Readonly<Record<string, string>>
  readonly missedByTag: Readonly<Record<string, string>>
  readonly theoreticalLegs: readonly XenonTheoreticalLeg[]
  readonly comparisons: readonly XenonParityLegComparison[]
  readonly contentHash: string
}

export interface XenonShadowChallengerReceipt {
  readonly schemaVersion: 'bayn.shadow-challenger-session.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly challengerId: 'xenon-v2d-theoretical-parity'
  readonly strategyName: 'xenon-intraday-core'
  readonly protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  readonly sessionDate: string
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly entries: number
  readonly fills: number
  readonly grossPnlMicros: string | null
  readonly feesMicros: string
  readonly netPnlMicros: string | null
  readonly tradedNotionalMicros: string
  readonly entryFillRate: number | null
  readonly entryVsSignalMedianBps: number | null
  readonly entryVsReferenceMedianBps: number | null
  readonly roundTrip: {
    readonly samples: number
    readonly meanBps: number | null
    readonly medianBps: number | null
  }
  readonly contentHash: string
}

const toMicros = (price: number): bigint => BigInt(Math.max(1, Math.round(price * 1_000_000)))

const applyAdverseSlippage = (priceMicros: bigint, buy: boolean, slippageBps: number): bigint => {
  if (slippageBps <= 0) return priceMicros
  const slip = BigInt(Math.round(slippageBps * 100))
  const scale = BPS_SCALE * 100n
  return buy ? (priceMicros * (scale + slip) + scale - 1n) / scale : (priceMicros * (scale - slip)) / scale
}

const computeSideFeeMicros = (notionalMicros: bigint, feeBpsPerSide: number): bigint => {
  if (feeBpsPerSide <= 0 || notionalMicros <= 0n) return 0n
  const feeScaled = BigInt(Math.round(feeBpsPerSide * 100))
  const scale = BPS_SCALE * 100n
  return (notionalMicros * feeScaled + scale - 1n) / scale
}

const legKey = (symbol: string, side: 'LONG' | 'SHORT', tag: string) => `${symbol}|${side}|${tag}`

interface ActiveSimPosition {
  readonly order: XenonPlannedEnterOrder
  readonly entryMinute: number
  readonly entryPriceSource: 'NEXT_OPEN' | 'SIGNAL_CLOSE_FALLBACK'
  readonly shares: bigint
  readonly entryPriceMicros: bigint
  readonly signalPriceMicros: bigint | null
  readonly stopPriceMicros: bigint
  readonly exitDeadlineMinute: number
}

const closeSimPosition = (
  position: ActiveSimPosition,
  exitMinute: number,
  rawExitPriceMicros: bigint,
  exitBenchmarkMicros: bigint,
  exitReason: XenonTheoreticalLeg['exitReason'],
  slippageBps: number,
  feeBpsPerSide: number,
): XenonTheoreticalLeg => {
  const isLong = position.order.side === 'LONG'
  const exitPriceMicros = applyAdverseSlippage(rawExitPriceMicros, !isLong, slippageBps)
  const entryNotionalMicros = position.shares * position.entryPriceMicros
  const exitNotionalMicros = position.shares * exitPriceMicros
  const grossPnlMicros = isLong
    ? (exitPriceMicros - position.entryPriceMicros) * position.shares
    : (position.entryPriceMicros - exitPriceMicros) * position.shares
  const entryFeeMicros = computeSideFeeMicros(entryNotionalMicros, feeBpsPerSide)
  const exitFeeMicros = computeSideFeeMicros(exitNotionalMicros, feeBpsPerSide)
  const feesMicros = entryFeeMicros + exitFeeMicros
  const netPnlMicros = grossPnlMicros - feesMicros
  const entryVsSignalBpsRaw =
    position.signalPriceMicros !== null && position.signalPriceMicros > 0n
      ? (((isLong ? 1 : -1) * Number(position.entryPriceMicros - position.signalPriceMicros)) /
          Number(position.signalPriceMicros)) *
        10_000
      : null
  const exitVsBenchmarkBpsRaw =
    exitBenchmarkMicros > 0n
      ? (((isLong ? -1 : 1) * Number(exitPriceMicros - exitBenchmarkMicros)) / Number(exitBenchmarkMicros)) * 10_000
      : null
  const roundTripBpsRaw =
    entryVsSignalBpsRaw !== null && exitVsBenchmarkBpsRaw !== null ? entryVsSignalBpsRaw + exitVsBenchmarkBpsRaw : null
  return {
    symbol: position.order.symbol,
    side: position.order.side,
    tag: position.order.tag,
    entryMinute: position.entryMinute,
    entryPriceSource: position.entryPriceSource,
    exitMinute,
    exitReason,
    shares: position.shares.toString(),
    entryPriceMicros: position.entryPriceMicros.toString(),
    signalPriceMicros: position.signalPriceMicros?.toString() ?? null,
    entryVsSignalBps: entryVsSignalBpsRaw === null ? null : Number(entryVsSignalBpsRaw.toFixed(6)),
    exitPriceMicros: exitPriceMicros.toString(),
    exitBenchmarkMicros: exitBenchmarkMicros.toString(),
    exitVsBenchmarkBps: exitVsBenchmarkBpsRaw === null ? null : Number(exitVsBenchmarkBpsRaw.toFixed(6)),
    roundTripBps: roundTripBpsRaw === null ? null : Number(roundTripBpsRaw.toFixed(6)),
    grossPnlMicros: grossPnlMicros.toString(),
    feesMicros: feesMicros.toString(),
    netPnlMicros: netPnlMicros.toString(),
    notionalMicros: (entryNotionalMicros + exitNotionalMicros).toString(),
  }
}

const toOpenPositions = (
  positions: ReadonlyMap<string, ActiveSimPosition>,
  bars: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>,
  minute: number,
): XenonOpenPosition[] => {
  const result: XenonOpenPosition[] = []
  for (const pos of positions.values()) {
    const bar = bars[pos.order.symbol]?.[minute]
    const markPrice =
      bar !== undefined && bar !== null ? bar.close : Number(pos.entryPriceMicros) / Number(PRICE_MICROS_SCALE)
    result.push({
      symbol: pos.order.symbol,
      side: pos.order.side,
      shares: Number(pos.shares),
      markPrice,
    })
  }
  return result
}

const finitePositive = (value: number | undefined | null): value is number =>
  value !== undefined && value !== null && Number.isFinite(value) && value > 0

interface PricedSchedule {
  readonly theoreticalLegs: readonly XenonTheoreticalLeg[]
  readonly coverageGaps: readonly string[]
  readonly feeBpsPerSide: number
  readonly theoreticalNet: bigint
}

type ParityError = { readonly _tag: 'XenonParityError'; readonly message: string }

const simulateSchedule = (
  input: XenonParityInput,
  variant: 'v2d_2phase' | 'rolling',
): Result.Result<PricedSchedule, ParityError> => {
  const openingEquity = BigInt(input.openingEquityMicros)
  if (openingEquity <= 0n) {
    return Result.fail({ _tag: 'XenonParityError', message: 'openingEquityMicros must be strictly positive' })
  }
  if (!Number.isFinite(input.slippageBps) || input.slippageBps < 0) {
    return Result.fail({ _tag: 'XenonParityError', message: 'slippageBps must be finite and non-negative' })
  }
  const feeBpsPerSide = input.feeBpsPerSide ?? 0
  if (!Number.isFinite(feeBpsPerSide) || feeBpsPerSide < 0) {
    return Result.fail({ _tag: 'XenonParityError', message: 'feeBpsPerSide must be finite and non-negative' })
  }

  const symbols = input.symbols ?? defaultXenonParitySymbols
  const policy = defaultXenonIntradayCorePolicy
  const equityUsd = Number(openingEquity) / Number(PRICE_MICROS_SCALE)
  const flattenMinute = input.totalMinutes - policy.hardFlatBeforeCloseMinutes
  const planner = new XenonIntradayCorePlanner(policy)
  planner.importHistory(input.priorHistory)
  planner.onSessionStart({
    date: input.sessionDate,
    equityUsd,
    totalMinutes: input.totalMinutes,
    flattenBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
    symbols,
    hasPrevDay: true,
    prevDay: {
      close: input.prevDayClose ?? input.priorHistory.histCloses.at(-1) ?? null,
      rangeBps: input.prevDayRangeBps ?? input.priorHistory.histRanges.at(-1) ?? null,
    },
  })

  const openPositions = new Map<string, ActiveSimPosition>()
  const theoreticalLegs: XenonTheoreticalLeg[] = []
  const coverageGaps: string[] = []
  if (variant === 'rolling') {
    const { histCloses, histRanges, histDvols, lastSymbols } = input.priorHistory
    const minimumHistory = Math.max(policy.atrLookbackSessions, policy.dvolLookbackSessions)
    if (
      lastSymbols === null ||
      lastSymbols.length !== symbols.length ||
      symbols.some((s, i) => s.symbol !== lastSymbols[i]) ||
      [histCloses, histRanges, histDvols].some(
        (history) =>
          history.length !== histCloses.length ||
          history.length < minimumHistory ||
          history
            .slice(-minimumHistory)
            .some(
              (row) =>
                row.length !== symbols.length ||
                row.some((v) => !Number.isFinite(v) || (history === histCloses ? v <= 0 : v < 0)),
            ),
      )
    ) {
      coverageGaps.push('INCOMPLETE_ROLLING_HISTORY')
    }
  }
  const lastKnownClose = new Map<string, number>()
  const closes0to29: (number | null)[][] = symbols.map(() => Array.from({ length: 30 }, () => null))

  const barAt = (symbol: string, minute: number): XenonMinuteBar | null => {
    const row = input.minuteBarsBySymbol[symbol]
    const bar = row !== undefined ? row[minute] : undefined
    return bar !== undefined && bar !== null ? bar : null
  }

  for (let m = 0; m < input.totalMinutes; m += 1) {
    for (let i = 0; i < symbols.length; i += 1) {
      const sym = symbols[i]
      if (sym === undefined) continue
      const bar = barAt(sym.symbol, m)
      if (bar !== null && finitePositive(bar.close)) {
        lastKnownClose.set(sym.symbol, bar.close)
      }
      if (m < 30) {
        const series = closes0to29[i]
        if (series !== undefined) {
          if (variant === 'rolling' && m > 1 && m < 29 && !finitePositive(bar?.close)) {
            coverageGaps.push(`MISSING_OPENING_BAR:${sym.symbol}:m${m}`)
          }
          series[m] = lastKnownClose.get(sym.symbol) ?? null
        }
      }
    }

    // 1. Check stop, max-hold, and EOD flatten exits on active positions causally at minute m.
    for (const [symbol, pos] of openPositions.entries()) {
      if (m < pos.entryMinute) continue
      const bar = barAt(symbol, m)
      if (bar === null) {
        coverageGaps.push(`MISSING_ACTIVE_BAR:${symbol}:m${m}`)
        if (m >= flattenMinute) {
          const fallbackClose = lastKnownClose.get(symbol)
          if (fallbackClose !== undefined && finitePositive(fallbackClose)) {
            coverageGaps.push(`MISSING_FLATTEN_BAR:${symbol}:m${m}`)
            const fallbackMicros = toMicros(fallbackClose)
            theoreticalLegs.push(
              closeSimPosition(pos, m, fallbackMicros, fallbackMicros, 'EOD_FLATTEN', input.slippageBps, feeBpsPerSide),
            )
            openPositions.delete(symbol)
          }
        }
        continue
      }
      const isLong = pos.order.side === 'LONG'
      const stopMicros = pos.stopPriceMicros
      const barLowMicros = toMicros(bar.low)
      const barHighMicros = toMicros(bar.high)
      const stopHit = isLong ? barLowMicros <= stopMicros : barHighMicros >= stopMicros
      if (stopHit) {
        const barOpenMicros = toMicros(bar.open)
        const fillBase = isLong
          ? barOpenMicros < stopMicros
            ? barOpenMicros
            : stopMicros
          : barOpenMicros > stopMicros
            ? barOpenMicros
            : stopMicros
        theoreticalLegs.push(closeSimPosition(pos, m, fillBase, stopMicros, 'STOP', input.slippageBps, feeBpsPerSide))
        openPositions.delete(symbol)
        continue
      }
      if (m >= flattenMinute) {
        const closeMicros = toMicros(bar.close)
        theoreticalLegs.push(
          closeSimPosition(pos, m, closeMicros, closeMicros, 'EOD_FLATTEN', input.slippageBps, feeBpsPerSide),
        )
        openPositions.delete(symbol)
        continue
      }
      if (m >= pos.exitDeadlineMinute) {
        const closeMicros = toMicros(bar.close)
        theoreticalLegs.push(
          closeSimPosition(pos, m, closeMicros, closeMicros, 'MAX_HOLD', input.slippageBps, feeBpsPerSide),
        )
        openPositions.delete(symbol)
      }
    }

    const p2ExitMinute = Math.min(policy.p2MidExitMinute, flattenMinute - 5)
    const rollingEntry = variant === 'rolling' && isRollingXenonMinute(m, input.totalMinutes)
    const midEntry = variant === 'rolling' ? rollingEntry : m === policy.p2MidEntryMinute
    const lookback = m - rollingXenonSchedule.lookbackMinutes
    const needsBars = m === 0 || m === 1 || m === 29 || midEntry
    if (!needsBars && m !== p2ExitMinute && m !== flattenMinute) continue

    if (needsBars) {
      for (const meta of symbols) {
        if (!finitePositive(barAt(meta.symbol, m)?.close)) {
          coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${m}`)
        }
        if (midEntry && !finitePositive(barAt(meta.symbol, lookback)?.close)) {
          coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${lookback}`)
        }
      }
    }

    const o0 = symbols.map((meta) => barAt(meta.symbol, 0)?.open ?? null)
    const c0 = symbols.map((meta) => barAt(meta.symbol, 0)?.close ?? null)
    const val0 = symbols.map((meta) => barAt(meta.symbol, 0) !== null)
    const cm = symbols.map((meta) => barAt(meta.symbol, m)?.close ?? null)
    const vm = symbols.map((meta) => barAt(meta.symbol, m)?.volume ?? 0)
    const valM = symbols.map((meta) => barAt(meta.symbol, m) !== null)
    const c150 = midEntry ? symbols.map((meta) => barAt(meta.symbol, lookback)?.close ?? null) : undefined
    const val150 = midEntry ? symbols.map((meta) => barAt(meta.symbol, lookback) !== null) : undefined

    const orders = planner.onBar(m, {
      rollingEntry,
      totalMinutes: input.totalMinutes,
      positions: toOpenPositions(openPositions, input.minuteBarsBySymbol, m),
      o0,
      c0,
      val0,
      cm,
      vm,
      valM,
      ...(m === 29 ? { closes0to29 } : {}),
      ...(c150 === undefined ? {} : { c150 }),
      ...(val150 === undefined ? {} : { val150 }),
    })

    for (const order of orders) {
      if (order.action === 'EXIT') {
        const active = openPositions.get(order.symbol)
        if (active === undefined) continue
        const nextBar = m + 1 < input.totalMinutes ? barAt(order.symbol, m + 1) : null
        const currBar = barAt(order.symbol, m)
        const hasNextOpen = nextBar !== null && finitePositive(nextBar.open)
        const rawExit = hasNextOpen
          ? toMicros(nextBar.open)
          : currBar !== null && finitePositive(currBar.close)
            ? toMicros(currBar.close)
            : null
        if (rawExit === null) {
          coverageGaps.push(`MISSING_EXIT_BAR:${order.symbol}:m${m}`)
          continue
        }
        if (!hasNextOpen) {
          coverageGaps.push(`EXIT_CLOSE_FALLBACK:${order.symbol}:m${m}`)
        }
        const exitBenchmark = currBar !== null && finitePositive(currBar.close) ? toMicros(currBar.close) : rawExit
        const reason = order.tag === 'F3_W1B_DROP' ? 'F3_W1B_DROP' : order.tag === 'P2_EXIT' ? 'P2_EXIT' : 'EOD_FLATTEN'
        theoreticalLegs.push(
          closeSimPosition(
            active,
            hasNextOpen ? m + 1 : m,
            rawExit,
            exitBenchmark,
            reason,
            input.slippageBps,
            feeBpsPerSide,
          ),
        )
        openPositions.delete(order.symbol)
        continue
      }

      if (openPositions.has(order.symbol)) continue
      const nextBar = m + 1 < input.totalMinutes ? barAt(order.symbol, m + 1) : null
      const currBar = barAt(order.symbol, m)
      const entrySource: 'NEXT_OPEN' | 'SIGNAL_CLOSE_FALLBACK' =
        nextBar !== null && finitePositive(nextBar.open) ? 'NEXT_OPEN' : 'SIGNAL_CLOSE_FALLBACK'
      const rawEntry =
        entrySource === 'NEXT_OPEN' && nextBar !== null
          ? toMicros(nextBar.open)
          : currBar !== null && finitePositive(currBar.close)
            ? toMicros(currBar.close)
            : null
      if (rawEntry === null) {
        coverageGaps.push(`MISSING_ENTRY_BAR:${order.symbol}:m${m}`)
        continue
      }
      if (entrySource === 'SIGNAL_CLOSE_FALLBACK') {
        coverageGaps.push(`ENTRY_CLOSE_FALLBACK:${order.symbol}:m${m}`)
      }
      const isLong = order.side === 'LONG'
      const entryPriceMicros = applyAdverseSlippage(rawEntry, isLong, input.slippageBps)
      const requestedShares = toMicros(order.notionalUsd) / entryPriceMicros
      if (requestedShares <= 0n) continue
      const signalPriceMicros = currBar !== null && finitePositive(currBar.close) ? toMicros(currBar.close) : null
      openPositions.set(order.symbol, {
        order,
        entryMinute: entrySource === 'NEXT_OPEN' ? m + 1 : m,
        entryPriceSource: entrySource,
        shares: requestedShares,
        entryPriceMicros,
        signalPriceMicros,
        stopPriceMicros: order.bracketMicros.stopPriceMicros,
        exitDeadlineMinute: Math.min(flattenMinute, m + order.maxHoldMinutes),
      })
    }
  }

  // Close any remaining open positions at final available bar.
  for (const [symbol, pos] of openPositions.entries()) {
    const fallbackClose = lastKnownClose.get(symbol)
    if (fallbackClose !== undefined && finitePositive(fallbackClose)) {
      coverageGaps.push(`FORCE_CLOSE_EOD:${symbol}`)
      const fallbackMicros = toMicros(fallbackClose)
      theoreticalLegs.push(
        closeSimPosition(
          pos,
          input.totalMinutes - 1,
          fallbackMicros,
          fallbackMicros,
          'EOD_FLATTEN',
          input.slippageBps,
          feeBpsPerSide,
        ),
      )
    } else {
      coverageGaps.push(`UNCLOSED_POSITION:${symbol}`)
    }
  }

  const theoreticalNet = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros), 0n)
  return Result.succeed({
    theoreticalLegs,
    coverageGaps: [...new Set(coverageGaps)].sort(),
    feeBpsPerSide,
    theoreticalNet,
  })
}

// Separate deterministic paths with identical prices and costs. This diagnostic never attributes Jev answers.
export const compareXenonSchedules = (input: XenonParityInput) =>
  Result.gen(function* () {
    const scheduled = yield* simulateXenonParityShadow(input)
    const { theoreticalLegs, coverageGaps, theoreticalNet } = yield* simulateSchedule(input, 'rolling')
    const incomplete = coverageGaps.length > 0
    const rolling = {
      variant: 'rolling' as const,
      grantsLiveCapitalAuthority: false as const,
      status: incomplete
        ? ('INCOMPLETE' as const)
        : theoreticalLegs.length === 0
          ? ('NO_FILLS' as const)
          : ('MEASURED' as const),
      coverageGaps,
      theoreticalLegs,
      theoreticalLegCount: theoreticalLegs.length,
      theoreticalNetPnlMicros: incomplete ? null : theoreticalNet.toString(),
    }
    const netDeltaMicros =
      scheduled.coverageGaps.length > 0 || incomplete
        ? null
        : (theoreticalNet - BigInt(scheduled.theoreticalNetPnlMicros)).toString()
    return { scheduled, comparison: { rolling, netDeltaMicros } }
  })

export type XenonScheduleComparison = Result.Result.Success<ReturnType<typeof compareXenonSchedules>>['comparison']

export const simulateXenonParityShadow = (
  input: XenonParityInput,
): Result.Result<XenonParityShadowReceipt, ParityError> => {
  const path = simulateSchedule(input, 'v2d_2phase')
  if (Result.isFailure(path)) return Result.fail(path.failure)
  const { theoreticalLegs, coverageGaps, feeBpsPerSide, theoreticalNet } = path.success

  // Pair theoretical vs live legs by (symbol, side, tag) deterministically.
  const liveByKey = new Map<string, XenonLiveLegObservation[]>()
  for (const leg of input.liveLegs) {
    const key = legKey(leg.symbol, leg.side, leg.tag ?? 'UNTAGGED')
    const list = liveByKey.get(key)
    if (list === undefined) liveByKey.set(key, [leg])
    else list.push(leg)
  }
  const skipReasonByKey = new Map<string, string>()
  const skipReasonBySymbolSide = new Map<string, string>()
  for (const skip of input.liveSkips ?? []) {
    if (skip.tag !== null) {
      skipReasonByKey.set(legKey(skip.symbol, skip.side, skip.tag), skip.reason)
    }
    skipReasonBySymbolSide.set(`${skip.symbol}|${skip.side}`, skip.reason)
  }

  const comparisons: XenonParityLegComparison[] = []
  let matchedLegCount = 0
  let missedLegCount = 0
  let entrySlippageShortfallMicros = 0n
  let exitParityShortfallMicros = 0n
  let missedLegOpportunityMicros = 0n
  const missedByReasonBig = new Map<string, bigint>()
  const missedByTagBig = new Map<string, bigint>()

  for (const theo of theoreticalLegs) {
    const key = legKey(theo.symbol, theo.side, theo.tag)
    const bucket = liveByKey.get(key)
    const live = bucket?.shift()
    const theoNet = BigInt(theo.netPnlMicros)
    if (live !== undefined) {
      matchedLegCount += 1
      const sign = theo.side === 'LONG' ? 1n : -1n
      const shares = BigInt(Math.max(0, Math.round(live.filledShares)))
      let entryShortfall: bigint | null = null
      if (live.entryVwapMicros !== null && shares > 0n) {
        entryShortfall = sign * (BigInt(live.entryVwapMicros) - BigInt(theo.entryPriceMicros)) * shares
        entrySlippageShortfallMicros += entryShortfall
      }
      let exitShortfall: bigint | null = null
      if (live.exitVwapMicros !== null && shares > 0n) {
        exitShortfall = sign * (BigInt(theo.exitPriceMicros) - BigInt(live.exitVwapMicros)) * shares
        exitParityShortfallMicros += exitShortfall
      }
      comparisons.push({
        key,
        symbol: theo.symbol,
        side: theo.side,
        tag: theo.tag,
        matchStatus: 'MATCHED',
        skipReason: null,
        theoreticalNetPnlMicros: theo.netPnlMicros,
        liveNetPnlMicros: live.netPnlMicros,
        entrySlippageShortfallMicros: entryShortfall?.toString() ?? null,
        exitParityShortfallMicros: exitShortfall?.toString() ?? null,
      })
    } else {
      missedLegCount += 1
      missedLegOpportunityMicros += theoNet
      const reason =
        skipReasonByKey.get(key) ?? skipReasonBySymbolSide.get(`${theo.symbol}|${theo.side}`) ?? 'UNATTRIBUTED_SKIP'
      missedByReasonBig.set(reason, (missedByReasonBig.get(reason) ?? 0n) + theoNet)
      missedByTagBig.set(theo.tag, (missedByTagBig.get(theo.tag) ?? 0n) + theoNet)
      comparisons.push({
        key,
        symbol: theo.symbol,
        side: theo.side,
        tag: theo.tag,
        matchStatus: 'MISSED',
        skipReason: reason,
        theoreticalNetPnlMicros: theo.netPnlMicros,
        liveNetPnlMicros: null,
        entrySlippageShortfallMicros: null,
        exitParityShortfallMicros: null,
      })
    }
  }

  let extraLiveLegCount = 0
  let extraLiveLegPnlMicros = 0n
  for (const [key, remaining] of [...liveByKey.entries()].toSorted(([a], [b]) => compareCodePoint(a, b))) {
    for (const live of remaining) {
      extraLiveLegCount += 1
      if (live.netPnlMicros !== null) {
        extraLiveLegPnlMicros += BigInt(live.netPnlMicros)
      }
      comparisons.push({
        key,
        symbol: live.symbol,
        side: live.side,
        tag: live.tag ?? 'UNTAGGED',
        matchStatus: 'EXTRA_LIVE',
        skipReason: null,
        theoreticalNetPnlMicros: null,
        liveNetPnlMicros: live.netPnlMicros,
        entrySlippageShortfallMicros: null,
        exitParityShortfallMicros: null,
      })
    }
  }

  const theoreticalGross = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.grossPnlMicros), 0n)
  const theoreticalFees = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.feesMicros), 0n)
  const theoreticalNotional = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.notionalMicros), 0n)
  const liveNetComplete = input.liveLegs.every((leg) => leg.netPnlMicros !== null)
  const liveNet = liveNetComplete
    ? input.liveLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros ?? '0'), 0n)
    : null
  const totalShortfall = liveNet === null ? null : theoreticalNet - liveNet

  const status: XenonParityShadowReceipt['status'] =
    coverageGaps.length > 0 || liveNet === null
      ? 'INCOMPLETE'
      : theoreticalLegs.length === 0 && input.liveLegs.length === 0
        ? 'NO_FILLS'
        : 'MEASURED'

  const material = {
    schemaVersion: 'bayn.xenon-parity-shadow.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    sessionDate: input.sessionDate,
    variant: 'v2d_2phase' as const,
    slippageBps: input.slippageBps,
    feeBpsPerSide,
    status,
    theoreticalLegCount: theoreticalLegs.length,
    liveLegCount: input.liveLegs.length,
    matchedLegCount,
    missedLegCount,
    extraLiveLegCount,
    coverageGaps,
    theoreticalGrossPnlMicros: theoreticalGross.toString(),
    theoreticalFeesMicros: theoreticalFees.toString(),
    theoreticalNetPnlMicros: theoreticalNet.toString(),
    theoreticalNotionalMicros: theoreticalNotional.toString(),
    liveNetPnlMicros: liveNet?.toString() ?? null,
    totalShortfallMicros: totalShortfall?.toString() ?? null,
    entrySlippageShortfallMicros: entrySlippageShortfallMicros.toString(),
    exitParityShortfallMicros: exitParityShortfallMicros.toString(),
    missedLegOpportunityMicros: missedLegOpportunityMicros.toString(),
    extraLiveLegPnlMicros: extraLiveLegPnlMicros.toString(),
    missedByReason: Object.fromEntries(
      [...missedByReasonBig.entries()]
        .toSorted(([a], [b]) => compareCodePoint(a, b))
        .map(([k, v]) => [k, v.toString()]),
    ),
    missedByTag: Object.fromEntries(
      [...missedByTagBig.entries()].toSorted(([a], [b]) => compareCodePoint(a, b)).map(([k, v]) => [k, v.toString()]),
    ),
    theoreticalLegs,
    comparisons,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash Xenon parity shadow receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

const medianOrNull = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[Math.floor((sorted.length - 1) / 2)]
  const upper = sorted[Math.floor(sorted.length / 2)]
  return lower === undefined || upper === undefined ? null : Number(((lower + upper) / 2).toFixed(6))
}

const meanOrNull = (values: readonly number[]): number | null =>
  values.length === 0 ? null : Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(6))

export const xenonParityToShadowChallengerReceipt = (
  receipt: XenonParityShadowReceipt,
): Result.Result<XenonShadowChallengerReceipt, { readonly _tag: 'XenonParityError'; readonly message: string }> => {
  const signalSlippages = receipt.theoreticalLegs.flatMap((leg) =>
    leg.entryVsSignalBps === null ? [] : [leg.entryVsSignalBps],
  )
  const roundTripSlippages = receipt.theoreticalLegs.flatMap((leg) =>
    leg.roundTripBps === null ? [] : [leg.roundTripBps],
  )
  const material = {
    schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    challengerId: 'xenon-v2d-theoretical-parity' as const,
    strategyName: 'xenon-intraday-core' as const,
    protocolSchemaVersion: 'bayn.jev.protocol.v58' as const,
    sessionDate: receipt.sessionDate,
    status: receipt.status,
    entries: receipt.theoreticalLegCount,
    fills: receipt.theoreticalLegCount * 2,
    grossPnlMicros: receipt.theoreticalGrossPnlMicros,
    feesMicros: receipt.theoreticalFeesMicros,
    netPnlMicros: receipt.theoreticalNetPnlMicros,
    tradedNotionalMicros: receipt.theoreticalNotionalMicros,
    entryFillRate: receipt.theoreticalLegCount > 0 ? 1 : null,
    entryVsSignalMedianBps: medianOrNull(signalSlippages),
    entryVsReferenceMedianBps: null,
    roundTrip: {
      samples: roundTripSlippages.length,
      meanBps: meanOrNull(roundTripSlippages),
      medianBps: medianOrNull(roundTripSlippages),
    },
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash shadow challenger receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}
