import { BigDecimal } from 'effect'

import { instrumentMarket, MarketKind } from '../instruments'
import type { NativeChartEvidence } from './chart-evidence'
import { isShortEntryProposal, type NativeEntryProposal } from './native-entry-proposal'

type ObstructionReference =
  | { readonly status: 'PRESENT'; readonly levelUsd: number; readonly barIds: readonly [string, string] }
  | { readonly status: 'ABSENT' }
  | { readonly status: 'UNKNOWN'; readonly reason: 'SOURCE_MISMATCH' | 'INCOMPLETE_WINDOW' | 'OUTSIDE_EQUITY_SCOPE' }

export const hasCompleteObstructionWindow = <T>(
  bars: readonly T[],
  expectedBarCount: number,
  minuteBeforeEnd: (bar: T) => number,
) =>
  expectedBarCount >= 5 &&
  bars.length === expectedBarCount &&
  bars.every((bar, index) => minuteBeforeEnd(bar) === expectedBarCount - index)

/** Repeated interior pivot level, not a label for price reaching that level. */
export const labelTargetObstruction = (
  chart: NativeChartEvidence,
  proposal: NativeEntryProposal,
  expectedBarCount: number,
): ObstructionReference => {
  if (instrumentMarket(chart.symbol) !== MarketKind.Equity) return { status: 'UNKNOWN', reason: 'OUTSIDE_EQUITY_SCOPE' }
  if (
    chart.symbol !== proposal.symbol ||
    chart.barsHash !== proposal.barsHash ||
    chart.windowEndAt !== proposal.sourceEndAt
  )
    return { status: 'UNKNOWN', reason: 'SOURCE_MISMATCH' }
  const { bars } = chart
  if (!hasCompleteObstructionWindow(bars, expectedBarCount, (bar) => bar.minuteBeforeWindowEnd))
    return { status: 'UNKNOWN', reason: 'INCOMPLETE_WINDOW' }

  const target = BigDecimal.make(BigInt(proposal.profitLimitPriceMicros), 6)
  const short = isShortEntryProposal(proposal)
  const entry = BigDecimal.make(BigInt(short ? proposal.minimumEntryPriceMicros : proposal.maximumEntryPriceMicros), 6)
  const [lower, upper] = short ? [target, entry] : [entry, target]
  const firstReaction = new Map<number, string>()
  for (const [index, bar] of bars.entries()) {
    const before = bars[index - 1]
    const after = bars[index + 1]
    if (before === undefined || after === undefined) continue
    const levelUsd = short ? bar.low : bar.high
    const pivot = short
      ? levelUsd < before.low && levelUsd < after.low
      : levelUsd > before.high && levelUsd > after.high
    if (!pivot) continue
    const level = BigDecimal.fromNumberUnsafe(levelUsd)
    if (!BigDecimal.isGreaterThan(level, lower) || !BigDecimal.isLessThan(level, upper)) continue
    const first = firstReaction.get(levelUsd)
    if (first !== undefined) return { status: 'PRESENT', levelUsd, barIds: [first, bar.id] }
    firstReaction.set(levelUsd, bar.id)
  }
  return { status: 'ABSENT' }
}
