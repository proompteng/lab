import { Result } from 'effect'

import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { isRollingXenonMinute, rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'
import { isXenonMiddayContinuationPlan } from './entry-invalidation'
import { usesRollingXenon } from './protocol-features'
import { isXenonPaperParityV2Protocol } from './xenon-orders'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { observedP2GraceCloseRejection, rollingCloseRejection, xenonDecisionWindow } from './xenon-signals'

// Keep the originating checkpoint's lookback fixed. Only the end of the return
// advances while a leg waits for admission. Never use a later pricing snapshot.
export const rollingEntryRejection = (
  decision: ProtectedEntryTarget,
  snapshot: Pick<StrategyMarketSnapshot, 'manifest' | 'bars'>,
): string | undefined => {
  if (decision.schemaVersion !== 'bayn.jev-entry-target.v7' || decision.selectedSymbols.length === 0) return undefined
  const protocol = decision.evidence.observation.protocol
  if (!isXenonPaperParityV2Protocol(protocol) || !usesRollingXenon(protocol)) return undefined
  const observedExpectancy = isV60PaperXenonProtocol(protocol) && decision.featureFlags?.xenonObservedRanking === true
  for (const symbol of decision.selectedSymbols) {
    const plan = decision.exitPolicy.plans[symbol]
    if (plan === undefined || !isXenonMiddayContinuationPlan(plan)) continue
    const window = xenonDecisionWindow(snapshot.manifest, protocol, 2)
    if (Result.isFailure(window)) return window.failure.message
    const { open, minute, originatingMinute, totalMinutes } = window.success
    if (originatingMinute === null || !isRollingXenonMinute(originatingMinute, totalMinutes))
      return `Xenon target ${symbol} lacks a valid rolling checkpoint`
    if (minute === originatingMinute) continue

    const startMs =
      open +
      (observedExpectancy ? originatingMinute : originatingMinute - rollingXenonSchedule.lookbackMinutes) * 60_000
    const endMs = open + minute * 60_000
    let start: number | undefined
    let end: number | undefined
    for (const bar of snapshot.bars) {
      if (!bar.final || bar.symbol !== symbol) continue
      const at = Date.parse(bar.eventAt)
      if (at !== startMs && at !== endMs) continue
      if ((at === startMs ? start : end) !== undefined)
        return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
      if (at === startMs) start = bar.close
      else end = bar.close
    }
    const side = isShortExitPlan(plan) ? 'SHORT' : 'LONG'
    const rejection = observedExpectancy
      ? observedP2GraceCloseRejection(symbol, side, start, end)
      : rollingCloseRejection(symbol, side, start, end)
    if (rejection !== undefined) return rejection
  }
  return undefined
}
