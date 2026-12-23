import type { MarketCalendarSession } from '../broker/alpaca/model'
import { utcInstantFromEpochMillis } from '../time'
import { isXenonProtocol, usesXenonExecutionParityV2, type usesRollingXenon } from './protocol-features'
import { originatingXenonDecisionMinute } from './xenon-signals'

// Range ends are completed bar closes. The decision delay applies after each close.
export const xenonEntryWindow = (
  session: MarketCalendarSession,
  protocol: Parameters<typeof usesRollingXenon>[0],
  rangeEndAt: string,
) => {
  if (!isXenonProtocol(protocol)) return null
  const openMs = Date.parse(session.openAt)
  const totalMinutes = (Date.parse(session.closeAt) - openMs) / 60_000
  if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return null
  const minute = (Date.parse(rangeEndAt) - openMs) / 60_000 - 1
  const grace = usesXenonExecutionParityV2(protocol) ? 2 : 0
  const origin = originatingXenonDecisionMinute(minute, grace, protocol, totalMinutes)
  if (origin === null) return null
  const startMs = openMs + (origin + 1) * 60_000
  return {
    startAt: utcInstantFromEpochMillis(startMs),
    endAt: rangeEndAt,
    lastRangeEndAt: utcInstantFromEpochMillis(Math.min(startMs + grace * 60_000, Date.parse(session.closeAt))),
  }
}
