import type { MarketCalendarSession } from '../broker/alpaca/model'
import type { JevProtocol } from './protocol'
import { isXenonProtocol, type usesRollingXenon } from './protocol-features'
import { incumbentXenonServingPolicy } from './setups/incumbent'
import { compileSetupSchedule } from './setups/schedule'
import type { CompiledSessionSchedule } from './setups/types'

// Range ends are completed bar closes. The decision delay applies after each close.
export const xenonEntryWindow = (
  session: MarketCalendarSession,
  protocol: Parameters<typeof usesRollingXenon>[0],
  rangeEndAt: string,
  schedule?: CompiledSessionSchedule,
) => {
  if (schedule === undefined && !isXenonProtocol(protocol)) return null
  const compiled = schedule ?? compileSetupSchedule(incumbentXenonServingPolicy, protocol)
  const bounds = compiled.entryWindowFor(session, rangeEndAt)
  if (bounds === null) return null
  return {
    startAt: bounds.startAt,
    endAt: bounds.endAt,
    lastRangeEndAt: bounds.lastRangeEndAt,
  }
}

export const nextXenonEntryWindowDueAtMs = (
  session: MarketCalendarSession,
  protocol: Parameters<typeof usesRollingXenon>[0] & Pick<JevProtocol, 'decisionDelaySeconds'>,
  earliestMs: number,
  schedule?: CompiledSessionSchedule,
): number | null => {
  if (schedule === undefined && !isXenonProtocol(protocol)) return null
  const compiled = schedule ?? compileSetupSchedule(incumbentXenonServingPolicy, protocol)
  return compiled.nextDueAtMs(session, protocol.decisionDelaySeconds, earliestMs)
}
