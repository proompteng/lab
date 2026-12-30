import { Result } from 'effect'

import { equityShortIsEligible } from '../execution/equity-short'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { isRollingXenonMinute, rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'
import { isXenonMiddayContinuationPlan } from './entry-invalidation'
import { JevPurpose } from './portfolio'
import { hasPostStopCooldownProtocol } from './protocol'
import { usesRollingXenon } from './protocol-features'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { isXenonPaperParityV2Protocol } from './xenon-orders'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { observedRollingContinuationRejection, rollingCloseRejection, xenonDecisionWindow } from './xenon-signals'

// Keep the originating checkpoint's lookback fixed. Only the end of the return
// advances while a leg waits for admission. Never use a later pricing snapshot.
export const rollingEntryRejection = (
  decision: ProtectedEntryTarget,
  snapshot: Pick<StrategyMarketSnapshot, 'manifest' | 'bars'> & Partial<Pick<StrategyMarketSnapshot, 'latestQuotes'>>,
): string | undefined => {
  if (decision.schemaVersion !== 'bayn.jev-entry-target.v7' || decision.selectedSymbols.length === 0) return undefined
  const protocol = decision.evidence.observation.protocol
  if (!isXenonPaperParityV2Protocol(protocol) || !usesRollingXenon(protocol)) return undefined
  const observedRankingEnabled =
    isV60PaperXenonProtocol(protocol) && decision.featureFlags?.xenonObservedRanking === true
  for (const symbol of decision.selectedSymbols) {
    const plan = decision.exitPolicy.plans[symbol]
    if (plan === undefined || !isXenonMiddayContinuationPlan(plan)) continue
    const window = xenonDecisionWindow(snapshot.manifest, protocol, 2)
    if (Result.isFailure(window)) return window.failure.message
    const { open, minute, originatingMinute, totalMinutes } = window.success
    if (originatingMinute === null || !isRollingXenonMinute(originatingMinute, totalMinutes))
      return `Xenon target ${symbol} lacks a valid rolling checkpoint`
    if (minute === originatingMinute) continue

    const side = isShortExitPlan(plan) ? 'SHORT' : 'LONG'
    if (observedRankingEnabled) {
      const obs = decision.evidence.observation
      const graceAt = snapshot.manifest.observedAt ?? snapshot.manifest.rangeEndAt
      const cooldownWindow =
        hasPostStopCooldownProtocol(protocol) && obs.portfolio.purpose === JevPurpose.Entry
          ? postStopCooldownWindowForProtocol(protocol, graceAt)
          : undefined
      const sessionStoppedSides =
        obs.portfolio.purpose === JevPurpose.Entry ? obs.portfolio.sessionStoppedSides : undefined
      const pinnedSymbols =
        obs.xenonFilledSymbols !== undefined && obs.xenonFilledSymbols.length > 0
          ? new Set(obs.xenonFilledSymbols)
          : undefined
      const eligibleCandidate = (candidateSymbol: string, candidateSide: 'LONG' | 'SHORT'): boolean => {
        if (
          cooldownWindow !== undefined &&
          isSideInPostStopCooldown(sessionStoppedSides, candidateSymbol, candidateSide, cooldownWindow)
        ) {
          return false
        }
        if (
          candidateSide === 'SHORT' &&
          obs.equityShortEligibility !== undefined &&
          !equityShortIsEligible(
            obs.equityShortEligibility[candidateSymbol],
            obs.portfolio.brokerState.account.accountId,
            candidateSymbol,
            obs.observedAt,
          )
        ) {
          return false
        }
        return true
      }
      const rejection = observedRollingContinuationRejection({
        symbol,
        side,
        protocol,
        manifest: snapshot.manifest,
        bars: snapshot.bars,
        ...(snapshot.latestQuotes === undefined ? {} : { latestQuotes: snapshot.latestQuotes }),
        ...(obs.xenonHistory === undefined ? {} : { xenonHistory: obs.xenonHistory }),
        open,
        minute,
        originatingMinute,
        eligibleCandidate,
        ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
      })
      if (rejection !== undefined) return rejection
      continue
    }

    const startMs = open + (originatingMinute - rollingXenonSchedule.lookbackMinutes) * 60_000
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
    const rejection = rollingCloseRejection(symbol, side, start, end)
    if (rejection !== undefined) return rejection
  }
  return undefined
}
