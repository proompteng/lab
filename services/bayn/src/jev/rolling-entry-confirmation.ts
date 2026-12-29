import { Result } from 'effect'

import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { scaledNumber } from '../strategy/execution-model/fixed-point'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import {
  defaultXenonIntradayCorePolicy as policy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import { isXenonMiddayContinuationPlan } from './entry-invalidation'
import { usesRollingXenon } from './protocol-features'
import { isXenonPaperParityV2Protocol } from './xenon-orders'
import { xenonDecisionWindow } from './xenon-signals'

// Keep the originating checkpoint's lookback fixed. Only the end of the return
// advances while a leg waits for admission. Never use a later pricing snapshot.
export const rollingEntryRejection = (
  decision: ProtectedEntryTarget,
  snapshot: Pick<StrategyMarketSnapshot, 'manifest' | 'bars'>,
): string | undefined => {
  if (decision.schemaVersion !== 'bayn.jev-entry-target.v7' || decision.selectedSymbols.length === 0) return undefined
  const protocol = decision.evidence.observation.protocol
  if (!isXenonPaperParityV2Protocol(protocol) || !usesRollingXenon(protocol)) return undefined
  for (const symbol of decision.selectedSymbols) {
    const plan = decision.exitPolicy.plans[symbol]
    if (plan === undefined || !isXenonMiddayContinuationPlan(plan)) continue
    const window = xenonDecisionWindow(snapshot.manifest, protocol, 2)
    if (Result.isFailure(window)) return window.failure.message
    const { open, minute, originatingMinute, totalMinutes } = window.success
    if (originatingMinute === null || !isRollingXenonMinute(originatingMinute, totalMinutes))
      return `Xenon target ${symbol} lacks a valid rolling checkpoint`
    if (minute === originatingMinute) continue

    const startMs = open + (originatingMinute - rollingXenonSchedule.lookbackMinutes) * 60_000
    const endMs = open + minute * 60_000
    let start: bigint | undefined
    let end: bigint | undefined
    for (const bar of snapshot.bars) {
      if (!bar.final || bar.symbol !== symbol) continue
      const at = Date.parse(bar.eventAt)
      if (at !== startMs && at !== endMs) continue
      const close = scaledNumber(bar.close, 'rolling close', 1_000_000_000)
      if (Result.isFailure(close) || close.success <= 0n || (at === startMs ? start : end) !== undefined)
        return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
      if (at === startMs) start = close.success
      else end = close.success
    }
    if (start === undefined || end === undefined) return `Xenon target ${symbol} lacks completed rolling evidence`
    const move = isShortExitPlan(plan) ? start - end : end - start
    if (move * 10_000n < start * BigInt(policy.p2MidMinReturnBps))
      return `Xenon target ${symbol} no longer confirms the ${policy.p2MidMinReturnBps}bp rolling signal during grace`
  }
  return undefined
}
