import { Result } from 'effect'

import { regularEquitySessions, isContinuousMarket, type MarketHours } from '../market-hours'
import type { IntradayBar } from '../market-data/intraday/model'
import { intradayInstantNanos, isCanonicalIntradaySecond } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isUtcSourceTimestamp } from '../schemas'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { OBSERVED_P2_RANKING_CONFIG } from '../strategy/xenon-intraday-core/observed-ranking'
import { rollingXenonSchedule, xenonP2ExitMinute } from '../strategy/xenon-intraday-core/policy'
import { JevContractError } from './contract'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'

export const XENON_P2_CONTINUITY_EXIT_RULE = Object.freeze({
  schemaVersion: 'bayn.xenon-p2-continuity-exit.v1' as const,
  intervalMinutes: rollingXenonSchedule.intervalMinutes,
  firstEligibleMinute: rollingXenonSchedule.firstMinute + rollingXenonSchedule.intervalMinutes,
  minValidUniverseSymbols: OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols,
})

export interface XenonP2ContinuityCheckpoint {
  readonly previousMinute: number
  readonly minute: number
}

export interface XenonP2ContinuityExitDecision {
  readonly shouldExit: boolean
  readonly checkpoint: XenonP2ContinuityCheckpoint | null
  readonly side: 'LONG' | 'SHORT' | null
  readonly symbolReturnBps: number | null
  readonly broadEtfReturnBps: number | null
  readonly rvReturnBps: number | null
  readonly broadTapeMedianBps: number | null
  readonly validBroadEtfCount: number
  readonly validUniverseCount: number
}

const noExit = (
  checkpoint: XenonP2ContinuityCheckpoint | null = null,
  side: 'LONG' | 'SHORT' | null = null,
  validBroadEtfCount = 0,
  validUniverseCount = 0,
): XenonP2ContinuityExitDecision => ({
  shouldExit: false,
  checkpoint,
  side,
  symbolReturnBps: null,
  broadEtfReturnBps: null,
  rvReturnBps: null,
  broadTapeMedianBps: null,
  validBroadEtfCount,
  validUniverseCount,
})

const parseUtcNanos = (value: string): bigint | null => {
  if (!isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

const medianFinite = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const hi = sorted[mid]
  if (hi === undefined || !Number.isFinite(hi)) return null
  if (sorted.length % 2 === 1) return hi
  const lo = sorted[mid - 1]
  return lo !== undefined && Number.isFinite(lo) ? 0.5 * (lo + hi) : null
}

const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const isXenonP2ContinuityProtocol = (protocol: { readonly schemaVersion?: string } | undefined): boolean =>
  protocol?.schemaVersion !== undefined && isV60PaperXenonProtocol({ schemaVersion: protocol.schemaVersion })

export const xenonP2ContinuityCheckpoint = (
  protocol: { readonly schemaVersion?: string } | undefined,
  plan: FundedEntryExitPlan,
  calendar: MarketHours,
  sessionDate: string,
  observedAt: string,
): XenonP2ContinuityCheckpoint | undefined => {
  if (!isXenonP2ContinuityProtocol(protocol) || isContinuousMarket(calendar)) return undefined
  const source = plan.levels.source
  if (!('setup' in source) || source.setup !== 'XENON_V2D' || !source.tag.startsWith('P2_')) return undefined
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)
  if (session === undefined || observedAt >= session.closeAt) return undefined
  const openMs = Date.parse(session.openAt)
  const observedMs = Date.parse(observedAt)
  const sourceEndMs = Date.parse(plan.levels.sourceEndAt)
  const totalMinutes = (Date.parse(session.closeAt) - openMs) / 60_000
  if (
    !Number.isInteger(totalMinutes) ||
    totalMinutes <= 0 ||
    !Number.isFinite(observedMs) ||
    !Number.isFinite(sourceEndMs)
  ) {
    return undefined
  }
  const minute = Math.floor((observedMs - openMs) / 60_000) - 1
  const sourceMinute = (sourceEndMs - openMs) / 60_000 - 1
  if (!Number.isInteger(minute) || !Number.isInteger(sourceMinute)) return undefined
  const interval = XENON_P2_CONTINUITY_EXIT_RULE.intervalMinutes
  if (
    minute < XENON_P2_CONTINUITY_EXIT_RULE.firstEligibleMinute ||
    minute % interval !== 0 ||
    minute >= xenonP2ExitMinute(totalMinutes) ||
    minute <= sourceMinute
  ) {
    return undefined
  }
  return { previousMinute: minute - interval, minute }
}

type ContinuityBar = Pick<IntradayBar, 'symbol' | 'eventAt' | 'close' | 'volume' | 'final'> &
  Partial<Pick<IntradayBar, 'ingestedAt' | 'marketSession'>>

/**
 * Pure, zero-threshold, position-level Phase-2 relative-value continuity exit check.
 * Exits iff on the completed 15m rolling interval `[minute - 15, minute]`:
 *   sign * (r_held - mean(r_broadEtf)) < 0
 *   AND sign * mean(r_broadEtf) < 0
 *   AND sign * median(r_universe) < 0
 */
export const evaluateXenonP2ContinuityExit = (input: {
  readonly protocol: { readonly schemaVersion?: string; readonly candidateSymbols: readonly string[] }
  readonly plan: FundedEntryExitPlan
  readonly snapshot: {
    readonly manifest: Pick<StrategyMarketSnapshot['manifest'], 'calendar' | 'sessionDate' | 'observedAt'>
    readonly bars: readonly ContinuityBar[]
  }
}): Result.Result<XenonP2ContinuityExitDecision, JevContractError> => {
  const { protocol, plan, snapshot } = input
  const { manifest } = snapshot
  const checkpoint = xenonP2ContinuityCheckpoint(
    protocol,
    plan,
    manifest.calendar,
    manifest.sessionDate,
    manifest.observedAt,
  )
  if (checkpoint === undefined) return Result.succeed(noExit())

  if (isContinuousMarket(manifest.calendar)) return Result.succeed(noExit(checkpoint))
  const session = regularEquitySessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
  if (session === undefined) return Result.succeed(noExit(checkpoint))
  const openMs = Date.parse(session.openAt)
  const openNanos = BigInt(openMs) * 1_000_000n
  const cutoffNanos = parseUtcNanos(manifest.observedAt)
  if (cutoffNanos === null) return Result.succeed(noExit(checkpoint))

  const side: 'LONG' | 'SHORT' = isShortExitPlan(plan) ? 'SHORT' : 'LONG'
  const sign = side === 'SHORT' ? -1 : 1
  const allowedSymbols = new Set(protocol.candidateSymbols)
  const { previousMinute, minute } = checkpoint
  const prevNanos = openNanos + BigInt(previousMinute) * 60_000_000_000n
  const currNanos = openNanos + BigInt(minute) * 60_000_000_000n

  const prevCloses = new Map<string, number>()
  const currCloses = new Map<string, number>()
  const seenKeys = new Set<string>()

  for (const bar of snapshot.bars) {
    if (!allowedSymbols.has(bar.symbol) || !bar.final) continue
    if (bar.marketSession !== undefined && bar.marketSession !== 'regular') continue
    const barNanos = parseUtcNanos(bar.eventAt)
    if (barNanos === null || (barNanos !== prevNanos && barNanos !== currNanos)) continue
    if (bar.ingestedAt !== undefined) {
      const ingestedNanos = parseUtcNanos(bar.ingestedAt)
      if (ingestedNanos === null || ingestedNanos > cutoffNanos) continue
    }
    const key = `${bar.symbol}:${barNanos === prevNanos ? previousMinute : minute}`
    if (seenKeys.has(key)) {
      return invalid(
        `Duplicate P2 continuity bar for ${bar.symbol} at minute ${barNanos === prevNanos ? previousMinute : minute}`,
      )
    }
    seenKeys.add(key)
    if (!Number.isFinite(bar.close) || bar.close <= 0 || !Number.isFinite(bar.volume) || bar.volume <= 0) continue
    if (barNanos === prevNanos) {
      prevCloses.set(bar.symbol, bar.close)
    } else {
      currCloses.set(bar.symbol, bar.close)
    }
  }

  const returnBySymbol = new Map<string, number>()
  const broadEtfReturns: number[] = []
  const universeReturns: number[] = []
  for (const sym of protocol.candidateSymbols) {
    const c0 = prevCloses.get(sym)
    const c1 = currCloses.get(sym)
    if (c0 === undefined || c1 === undefined || c0 <= 0 || c1 <= 0) continue
    const retBps = (c1 / c0 - 1) * 10_000
    if (!Number.isFinite(retBps)) continue
    returnBySymbol.set(sym, retBps)
    universeReturns.push(retBps)
    if (portfolioRiskClusterForSymbol(sym) === 'BROAD_INDEX') {
      broadEtfReturns.push(retBps)
    }
  }

  const symbolReturnBps = returnBySymbol.get(plan.levels.symbol) ?? null
  if (
    symbolReturnBps === null ||
    broadEtfReturns.length < 1 ||
    universeReturns.length < XENON_P2_CONTINUITY_EXIT_RULE.minValidUniverseSymbols
  ) {
    return Result.succeed(noExit(checkpoint, side, broadEtfReturns.length, universeReturns.length))
  }

  const broadEtfReturnBps = broadEtfReturns.reduce((acc, value) => acc + value, 0) / broadEtfReturns.length
  const broadTapeMedianBps = medianFinite(universeReturns)
  if (!Number.isFinite(broadEtfReturnBps) || broadTapeMedianBps === null) {
    return Result.succeed(noExit(checkpoint, side, broadEtfReturns.length, universeReturns.length))
  }

  const rvReturnBps = symbolReturnBps - broadEtfReturnBps
  const shouldExit =
    Number.isFinite(rvReturnBps) &&
    sign * rvReturnBps < 0 &&
    sign * broadEtfReturnBps < 0 &&
    sign * broadTapeMedianBps < 0

  return Result.succeed({
    shouldExit,
    checkpoint,
    side,
    symbolReturnBps,
    broadEtfReturnBps,
    rvReturnBps,
    broadTapeMedianBps,
    validBroadEtfCount: broadEtfReturns.length,
    validUniverseCount: universeReturns.length,
  })
}
