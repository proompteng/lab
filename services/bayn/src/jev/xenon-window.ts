import type { MarketCalendarSession } from '../broker/alpaca/model'
import { utcInstantFromEpochMillis } from '../time'
import { jevSignalDueAtMs, jevSignalWindowEndMs } from './observation-query'
import type { JevProtocol } from './protocol'
import { isXenonProtocol, usesXenonExecutionParityV2, type usesRollingXenon } from './protocol-features'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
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
  let lastRangeEndMs = startMs + grace * 60_000
  if (isV60PaperXenonProtocol(protocol)) {
    let lastValidMinute = origin
    for (let m = origin + 1; m <= origin + grace; m += 1) {
      if (originatingXenonDecisionMinute(m, grace, protocol, totalMinutes) === origin) {
        lastValidMinute = m
      }
    }
    lastRangeEndMs = openMs + (lastValidMinute + 1) * 60_000
  }
  return {
    startAt: utcInstantFromEpochMillis(startMs),
    endAt: rangeEndAt,
    lastRangeEndAt: utcInstantFromEpochMillis(Math.min(lastRangeEndMs, Date.parse(session.closeAt))),
  }
}

export const nextXenonEntryWindowDueAtMs = (
  session: MarketCalendarSession,
  protocol: Parameters<typeof usesRollingXenon>[0] & Pick<JevProtocol, 'decisionDelaySeconds'>,
  earliestMs: number,
): number | null => {
  if (!isXenonProtocol(protocol)) return null
  const openMs = Date.parse(session.openAt)
  const closeMs = Date.parse(session.closeAt)
  const totalMinutes = (closeMs - openMs) / 60_000
  if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return null
  const grace = usesXenonExecutionParityV2(protocol) ? 2 : 0
  const completedEndMs = jevSignalWindowEndMs(earliestMs, protocol)
  const startMinute = Math.max(0, Math.floor((completedEndMs - openMs) / 60_000) - 1)
  for (let minute = startMinute; minute < totalMinutes; minute += 1) {
    if (originatingXenonDecisionMinute(minute, grace, protocol, totalMinutes) !== null) {
      return jevSignalDueAtMs(openMs + (minute + 1) * 60_000, protocol)
    }
  }
  return null
}
