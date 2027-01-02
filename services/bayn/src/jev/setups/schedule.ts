import type { MarketCalendarSession } from '../../broker/alpaca/model'
import { utcInstantFromEpochMillis } from '../../time'
import { isJevProtocolV62OrNewer, usesRollingXenon, usesXenonExecutionParityV2 } from '../protocol-features'
import { isPaperXenonV60OrNewerProtocol } from '../xenon-rolling-flags'
import type {
  AnySetupDefinition,
  CompiledServingPolicy,
  CompiledSessionSchedule,
  EntryWindowBounds,
  OriginatingMinuteMatch,
  RollingScheduleRule,
  ScheduledSessionWindow,
  SetupGraceMinutes,
  SetupProtocolIdentity,
} from './types'

const MINUTE_MS = 60_000
const POLICY_SCHEDULE_VARIANTS = Symbol('bayn.jev.policyScheduleVariants')

interface SessionBounds {
  readonly openAt: string
  readonly closeAt: string
  readonly openMs: number
  readonly closeMs: number
  readonly totalMinutes: number
}

interface SessionMinuteTable {
  readonly originByMinute: Int32Array
  readonly matchByMinute: readonly (OriginatingMinuteMatch | null)[]
  readonly lastValidMinuteByMinute: Int32Array
  readonly nextDueMinute: Int32Array
}

interface FixedMinuteCandidate {
  readonly minute: number
  readonly setup: AnySetupDefinition
}

interface PolicySchedulePair {
  readonly computeOriginatingMinuteAt: (
    minute: number,
    totalMinutes: number | undefined,
    grace: SetupGraceMinutes,
  ) => OriginatingMinuteMatch | null
  readonly lookupSessionTable: (totalMinutes: number, grace: SetupGraceMinutes) => SessionMinuteTable | undefined
}

interface PolicyScheduleState {
  readonly fixedCandidates: readonly FixedMinuteCandidate[]
  readonly rollingSetups: readonly AnySetupDefinition[]
  readonly hasRolling: boolean
  readonly pairs: (PolicySchedulePair | undefined)[]
  readonly variants: (CompiledSessionSchedule | undefined)[]
}

const isLeapYear = (year: number): boolean => (year & 3) === 0 && (year % 100 !== 0 || year % 400 === 0)

/**
 * Pure fast UTC ISO-8601 timestamp parser for canonical `YYYY-MM-DDTHH:MM:SS.sssZ`
 * and `YYYY-MM-DDTHH:MM:SSZ` strings, falling back to `Date.parse` for non-canonical inputs.
 */
const parseIsoUtcMillis = (value: string): number => {
  const len = value.length
  if (
    (len === 24 || len === 20) &&
    value.charCodeAt(4) === 45 &&
    value.charCodeAt(7) === 45 &&
    value.charCodeAt(10) === 84 &&
    value.charCodeAt(13) === 58 &&
    value.charCodeAt(16) === 58 &&
    (len === 24 ? value.charCodeAt(19) === 46 && value.charCodeAt(23) === 90 : value.charCodeAt(19) === 90)
  ) {
    const y0 = value.charCodeAt(0) - 48
    const y1 = value.charCodeAt(1) - 48
    const y2 = value.charCodeAt(2) - 48
    const y3 = value.charCodeAt(3) - 48
    const m0 = value.charCodeAt(5) - 48
    const m1 = value.charCodeAt(6) - 48
    const d0 = value.charCodeAt(8) - 48
    const d1 = value.charCodeAt(9) - 48
    const h0 = value.charCodeAt(11) - 48
    const h1 = value.charCodeAt(12) - 48
    const i0 = value.charCodeAt(14) - 48
    const i1 = value.charCodeAt(15) - 48
    const sc0 = value.charCodeAt(17) - 48
    const sc1 = value.charCodeAt(18) - 48
    const ms0 = len === 24 ? value.charCodeAt(20) - 48 : 0
    const ms1 = len === 24 ? value.charCodeAt(21) - 48 : 0
    const ms2 = len === 24 ? value.charCodeAt(22) - 48 : 0
    if (
      (y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1 | h0 | h1 | i0 | i1 | sc0 | sc1 | ms0 | ms1 | ms2) >= 0 &&
      y0 <= 9 &&
      y1 <= 9 &&
      y2 <= 9 &&
      y3 <= 9 &&
      m0 <= 9 &&
      m1 <= 9 &&
      d0 <= 9 &&
      d1 <= 9 &&
      h0 <= 9 &&
      h1 <= 9 &&
      i0 <= 9 &&
      i1 <= 9 &&
      sc0 <= 9 &&
      sc1 <= 9 &&
      ms0 <= 9 &&
      ms1 <= 9 &&
      ms2 <= 9
    ) {
      const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3
      const month = m0 * 10 + m1
      const day = d0 * 10 + d1
      const hour = h0 * 10 + h1
      const minute = i0 * 10 + i1
      const second = sc0 * 10 + sc1
      const maxDay =
        month === 2 ? (isLeapYear(year) ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
      if (month >= 1 && month <= 12 && day >= 1 && day <= maxDay && hour <= 23 && minute <= 59 && second <= 59) {
        // Howard Hinnant civil-from-days integer arithmetic (exact UTC epoch days).
        const y = year - (month <= 2 ? 1 : 0)
        const era = Math.floor(y / 400)
        const yoe = y - era * 400
        const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
        const doe = yoe * 365 + (yoe >> 2) - Math.floor(yoe / 100) + doy
        const days = era * 146097 + doe - 719468
        return (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + ms0 * 100 + ms1 * 10 + ms2
      }
    }
  }
  return Date.parse(value)
}

const maxRollingMinuteExclusive = (rolling: RollingScheduleRule, hardFlatBeforeClose: number, totalMinutes?: number) =>
  totalMinutes === undefined
    ? rolling.latestExitMinute
    : Math.min(rolling.latestExitMinute, totalMinutes - hardFlatBeforeClose - rolling.minimumMinutesBeforeFlatten)

const isRollingDueMinute = (
  rolling: RollingScheduleRule,
  hardFlatBeforeClose: number,
  minute: number,
  totalMinutes?: number,
): boolean =>
  minute >= rolling.firstMinute &&
  minute < maxRollingMinuteExclusive(rolling, hardFlatBeforeClose, totalMinutes) &&
  (minute - rolling.firstMinute) % rolling.intervalMinutes === 0

const effectiveP2ExitMinute = (rolling: RollingScheduleRule, flattenMin: number): number =>
  Math.min(rolling.latestExitMinute, flattenMin - 5)

const matchesSetupAtMinute = (
  setup: AnySetupDefinition,
  minute: number,
  graceMinutes: SetupGraceMinutes,
  totalMinutes: number | undefined,
  boundV60Session: boolean,
  rollingEnabled: boolean,
): number | null => {
  const { schedule } = setup
  const flattenMin =
    totalMinutes !== undefined && Number.isInteger(totalMinutes) && totalMinutes > 0
      ? totalMinutes - schedule.hardFlatBeforeCloseMinutes
      : undefined
  if (boundV60Session && flattenMin !== undefined && minute >= flattenMin - 1) return null

  const effectiveGrace = Math.min(graceMinutes, schedule.graceMinutes) as SetupGraceMinutes
  const rolling = schedule.rolling
  const rollingLimit =
    boundV60Session && rolling !== null && flattenMin !== undefined
      ? Math.min(
          maxRollingMinuteExclusive(rolling, schedule.hardFlatBeforeCloseMinutes, totalMinutes),
          effectiveP2ExitMinute(rolling, flattenMin),
        )
      : undefined

  if (rollingEnabled && rolling !== null) {
    const offsetFromFirst = minute - rolling.firstMinute
    if (offsetFromFirst >= 0) {
      const start = minute - (offsetFromFirst % rolling.intervalMinutes)
      if (
        isRollingDueMinute(rolling, schedule.hardFlatBeforeCloseMinutes, start, totalMinutes) &&
        minute - start <= effectiveGrace &&
        (rollingLimit === undefined || minute < rollingLimit)
      ) {
        return start
      }
    }
  }

  for (const fixed of schedule.fixedMinutes) {
    const decisionMinute = fixed.minute
    if (boundV60Session && flattenMin !== undefined) {
      if (
        fixed.requireOpenBeforeMax !== undefined &&
        decisionMinute >= Math.min(fixed.requireOpenBeforeMax, flattenMin - 10)
      ) {
        continue
      }
      if (
        fixed.requireFlattenMarginAtLeast !== undefined &&
        flattenMin - decisionMinute < fixed.requireFlattenMarginAtLeast
      ) {
        continue
      }
    }
    if (fixed.blockIfRollingPastLimit === true && rolling !== null) {
      if (rollingLimit !== undefined) {
        if (decisionMinute >= rollingLimit || minute >= rollingLimit) continue
      } else if (totalMinutes !== undefined) {
        const latestExclusive = totalMinutes - schedule.hardFlatBeforeCloseMinutes - rolling.minimumMinutesBeforeFlatten
        if (decisionMinute >= latestExclusive) continue
      }
    }
    if (minute >= decisionMinute && minute <= decisionMinute + effectiveGrace) {
      return decisionMinute
    }
  }
  return null
}

const isMinuteAllowedByRollingOnly = (setup: AnySetupDefinition, minute: number, totalMinutes: number): boolean => {
  const rolling = setup.schedule.rolling
  if (rolling === null) return false
  return isRollingDueMinute(rolling, setup.schedule.hardFlatBeforeCloseMinutes, minute, totalMinutes)
}

const protocolVariantIndex = (protocol: SetupProtocolIdentity | undefined): number => {
  if (protocol === undefined) return 0
  if (isJevProtocolV62OrNewer(protocol)) {
    return (protocol.entryMaxMinutesFromOpen === undefined ? 4 : 0) | 2 | 1
  }
  return (
    (usesRollingXenon(protocol) ? 4 : 0) |
    (isPaperXenonV60OrNewerProtocol(protocol) ? 2 : 0) |
    (usesXenonExecutionParityV2(protocol) ? 1 : 0)
  )
}

const collectFixedAndRolling = (
  policy: CompiledServingPolicy,
): {
  readonly fixedCandidates: readonly FixedMinuteCandidate[]
  readonly rollingSetups: readonly AnySetupDefinition[]
} => {
  // Preserve incumbent precedence: rolling matches first, then earliest matching fixed minute across active setups.
  const fixedCandidates: FixedMinuteCandidate[] = []
  for (const setup of policy.setups) {
    for (const fixed of setup.schedule.fixedMinutes) {
      fixedCandidates.push({ minute: fixed.minute, setup })
    }
  }
  fixedCandidates.sort((a, b) => a.minute - b.minute || b.setup.priority - a.setup.priority)
  const rollingSetups = policy.setups.filter((setup) => setup.schedule.rolling !== null)
  return { fixedCandidates, rollingSetups }
}

const buildPolicySchedulePair = (
  fixedCandidates: readonly FixedMinuteCandidate[],
  rollingSetups: readonly AnySetupDefinition[],
  rollingEnabled: boolean,
  v60Bound: boolean,
): PolicySchedulePair => {
  const computeOriginatingMinuteAt = (
    minute: number,
    totalMinutes: number | undefined,
    grace: SetupGraceMinutes,
  ): OriginatingMinuteMatch | null => {
    if (!Number.isInteger(minute) || minute < 0) return null
    if (totalMinutes !== undefined && minute >= totalMinutes) return null
    const boundV60Session = v60Bound && totalMinutes !== undefined
    if (boundV60Session && (!Number.isInteger(totalMinutes) || totalMinutes <= 0)) return null

    // 1. Determine chosenOrigin with incumbent precedence: rolling matches first,
    // then earliest matching fixed minute across active setups. Collect ALL due setups
    // independently of chosenOrigin so adding a rolling setup never drops an incumbent
    // fixed setup's grace-window retry (e.g., opening pair minute 29 retried at 30/31).
    let chosenOrigin: number | null = null
    const dueIds: string[] = []
    if (rollingEnabled) {
      for (const setup of rollingSetups) {
        const matched = matchesSetupAtMinute(setup, minute, grace, totalMinutes, boundV60Session, true)
        if (matched !== null) {
          if (chosenOrigin === null) chosenOrigin = matched
          if (!dueIds.includes(setup.ref.setupId)) dueIds.push(setup.ref.setupId)
        }
      }
    }

    for (const { setup, minute: fixedMinute } of fixedCandidates) {
      const matched = matchesSetupAtMinute(setup, minute, grace, totalMinutes, boundV60Session, false)
      if (matched === fixedMinute) {
        if (chosenOrigin === null) chosenOrigin = fixedMinute
        if (!dueIds.includes(setup.ref.setupId)) dueIds.push(setup.ref.setupId)
      }
    }
    return chosenOrigin === null
      ? null
      : Object.freeze({ originatingMinute: chosenOrigin, dueSetupIds: Object.freeze(dueIds) })
  }

  const buildSessionTable = (totalMinutes: number, grace: SetupGraceMinutes): SessionMinuteTable => {
    const originByMinute = new Int32Array(totalMinutes)
    originByMinute.fill(-1)
    const matchByMinute = Array.from<OriginatingMinuteMatch | null>({ length: totalMinutes })
    const lastValidMinuteByMinute = new Int32Array(totalMinutes)
    lastValidMinuteByMinute.fill(-1)
    const nextDueMinute = new Int32Array(totalMinutes)
    const frozenIdsCache = new Map<string, readonly string[]>()
    const frozenMatchCache = new Map<string, OriginatingMinuteMatch>()

    for (let minute = 0; minute < totalMinutes; minute += 1) {
      const matched = computeOriginatingMinuteAt(minute, totalMinutes, grace)
      if (matched === null) {
        matchByMinute[minute] = null
        continue
      }
      const idsKey = matched.dueSetupIds.join('\0')
      const matchKey = `${matched.originatingMinute}\0${idsKey}`
      let sharedMatch = frozenMatchCache.get(matchKey)
      if (sharedMatch === undefined) {
        let sharedIds = frozenIdsCache.get(idsKey)
        if (sharedIds === undefined) {
          sharedIds = matched.dueSetupIds
          frozenIdsCache.set(idsKey, sharedIds)
        }
        sharedMatch =
          sharedIds === matched.dueSetupIds
            ? matched
            : Object.freeze({ originatingMinute: matched.originatingMinute, dueSetupIds: sharedIds })
        frozenMatchCache.set(matchKey, sharedMatch)
      }
      originByMinute[minute] = matched.originatingMinute
      matchByMinute[minute] = sharedMatch
    }

    for (let minute = 0; minute < totalMinutes; minute += 1) {
      const origin = originByMinute[minute]!
      if (origin === -1) continue
      const upper = Math.min(origin + grace, totalMinutes - 1)
      if (v60Bound) {
        let lastValid = origin
        for (let k = origin + 1; k <= upper; k += 1) {
          if (originByMinute[k] === origin) lastValid = k
        }
        lastValidMinuteByMinute[minute] = lastValid
      } else {
        lastValidMinuteByMinute[minute] = upper
      }
    }

    let next = -1
    for (let minute = totalMinutes - 1; minute >= 0; minute -= 1) {
      if (originByMinute[minute] !== -1) next = minute
      nextDueMinute[minute] = next
    }

    return Object.freeze({
      originByMinute,
      matchByMinute: Object.freeze(matchByMinute),
      lastValidMinuteByMinute,
      nextDueMinute,
    })
  }

  // Lazily precompute immutable tables for standard US equity session lengths (390m regular, 210m early close).
  let table390Grace0: SessionMinuteTable | undefined
  let table390Grace2: SessionMinuteTable | undefined
  let table210Grace0: SessionMinuteTable | undefined
  let table210Grace2: SessionMinuteTable | undefined

  const lookupSessionTable = (totalMinutes: number, grace: SetupGraceMinutes): SessionMinuteTable | undefined => {
    if (totalMinutes === 390) {
      if (grace === 0) return (table390Grace0 ??= buildSessionTable(390, 0))
      if (grace === 2) return (table390Grace2 ??= buildSessionTable(390, 2))
      return undefined
    }
    if (totalMinutes === 210) {
      if (grace === 0) return (table210Grace0 ??= buildSessionTable(210, 0))
      if (grace === 2) return (table210Grace2 ??= buildSessionTable(210, 2))
      return undefined
    }
    return undefined
  }

  return { computeOriginatingMinuteAt, lookupSessionTable }
}

const createCompiledSessionSchedule = (
  policy: CompiledServingPolicy,
  pair: PolicySchedulePair,
  rollingEnabled: boolean,
  v60Bound: boolean,
  defaultGrace: SetupGraceMinutes,
): CompiledSessionSchedule => {
  const { computeOriginatingMinuteAt, lookupSessionTable } = pair
  // Instance-local 2-slot primitive bounds register (no WeakMap, no module-level state, no session object retention).
  let lastBounds0: SessionBounds | undefined
  let lastBounds1: SessionBounds | undefined

  const resolveSessionBounds = (session: MarketCalendarSession): SessionBounds => {
    const { openAt, closeAt } = session
    if (lastBounds0 !== undefined && lastBounds0.openAt === openAt && lastBounds0.closeAt === closeAt) {
      return lastBounds0
    }
    if (lastBounds1 !== undefined && lastBounds1.openAt === openAt && lastBounds1.closeAt === closeAt) {
      return lastBounds1
    }
    const openMs = parseIsoUtcMillis(openAt)
    const closeMs = parseIsoUtcMillis(closeAt)
    const bounds: SessionBounds = {
      openAt,
      closeAt,
      openMs,
      closeMs,
      totalMinutes: (closeMs - openMs) / MINUTE_MS,
    }
    lastBounds1 = lastBounds0
    lastBounds0 = bounds
    return bounds
  }

  const originatingMinuteFor = (
    minute: number,
    totalMinutes?: number,
    graceOverride?: SetupGraceMinutes,
  ): OriginatingMinuteMatch | null => {
    if (!Number.isInteger(minute) || minute < 0) return null
    const grace = graceOverride ?? defaultGrace
    if (totalMinutes !== undefined) {
      if (minute >= totalMinutes) return null
      const table = lookupSessionTable(totalMinutes, grace)
      if (table !== undefined) return table.matchByMinute[minute] ?? null
    }
    return computeOriginatingMinuteAt(minute, totalMinutes, grace)
  }

  const isDecisionOrGraceMinute = (
    minute: number,
    totalMinutes?: number,
    graceOverride?: SetupGraceMinutes,
  ): boolean => {
    if (!Number.isInteger(minute) || minute < 0) return false
    const grace = graceOverride ?? defaultGrace
    if (totalMinutes !== undefined) {
      if (minute >= totalMinutes) return false
      const table = lookupSessionTable(totalMinutes, grace)
      if (table !== undefined) return table.originByMinute[minute] !== -1
    }
    return computeOriginatingMinuteAt(minute, totalMinutes, grace) !== null
  }

  const entryWindowFor = (
    session: MarketCalendarSession,
    rangeEndAt: string,
    graceOverride?: SetupGraceMinutes,
  ): EntryWindowBounds | null => {
    const { openMs, closeMs, totalMinutes } = resolveSessionBounds(session)
    if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return null
    const rangeEndMs = parseIsoUtcMillis(rangeEndAt)
    const delta = rangeEndMs - openMs
    if (!Number.isFinite(delta) || delta % MINUTE_MS !== 0) return null
    const minute = delta / MINUTE_MS - 1
    if (minute < 0 || minute >= totalMinutes) return null
    const grace = graceOverride ?? defaultGrace
    const table = lookupSessionTable(totalMinutes, grace)
    if (table !== undefined) {
      const origin = table.originByMinute[minute]!
      if (origin === -1) return null
      const lastValidMinute = table.lastValidMinuteByMinute[minute]!
      const startMs = openMs + (origin + 1) * MINUTE_MS
      const lastRangeEndMs = openMs + (lastValidMinute + 1) * MINUTE_MS
      return {
        startAt: utcInstantFromEpochMillis(startMs),
        endAt: rangeEndAt,
        lastRangeEndAt: utcInstantFromEpochMillis(lastRangeEndMs < closeMs ? lastRangeEndMs : closeMs),
        originatingMinute: origin,
        dueSetupIds: table.matchByMinute[minute]!.dueSetupIds,
      }
    }
    const matched = computeOriginatingMinuteAt(minute, totalMinutes, grace)
    if (matched === null) return null
    const origin = matched.originatingMinute
    const startMs = openMs + (origin + 1) * MINUTE_MS
    const upper = Math.min(origin + grace, totalMinutes - 1)
    let lastValidMinute = upper
    if (v60Bound) {
      lastValidMinute = origin
      for (let m = origin + 1; m <= upper; m += 1) {
        if (computeOriginatingMinuteAt(m, totalMinutes, grace)?.originatingMinute === origin) {
          lastValidMinute = m
        }
      }
    }
    const lastRangeEndMs = openMs + (lastValidMinute + 1) * MINUTE_MS
    return {
      startAt: utcInstantFromEpochMillis(startMs),
      endAt: rangeEndAt,
      lastRangeEndAt: utcInstantFromEpochMillis(lastRangeEndMs < closeMs ? lastRangeEndMs : closeMs),
      originatingMinute: origin,
      dueSetupIds: matched.dueSetupIds,
    }
  }

  const nextDueAtMs = (
    session: MarketCalendarSession,
    decisionDelaySeconds: 1 | 2,
    earliestMs: number,
    graceOverride?: SetupGraceMinutes,
  ): number | null => {
    const { openMs, totalMinutes } = resolveSessionBounds(session)
    if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return null
    const delayMs = decisionDelaySeconds * 1000
    const completedEndMs = Math.floor((earliestMs - delayMs) / MINUTE_MS) * MINUTE_MS
    const startMinute = Math.max(0, Math.floor((completedEndMs - openMs) / MINUTE_MS) - 1)
    if (!Number.isFinite(startMinute) || startMinute >= totalMinutes) return null
    const grace = graceOverride ?? defaultGrace
    const table = lookupSessionTable(totalMinutes, grace)
    if (table !== undefined) {
      const dueMinute = table.nextDueMinute[startMinute]!
      return dueMinute === -1 ? null : openMs + (dueMinute + 1) * MINUTE_MS + delayMs
    }
    for (let minute = startMinute; minute < totalMinutes; minute += 1) {
      if (computeOriginatingMinuteAt(minute, totalMinutes, grace) !== null) {
        return openMs + (minute + 1) * MINUTE_MS + delayMs
      }
    }
    return null
  }

  const scheduledWindowsForSession = (
    session: MarketCalendarSession,
    decisionDelaySeconds: 1 | 2,
    graceOverride?: SetupGraceMinutes,
  ): readonly ScheduledSessionWindow[] => {
    const { openMs, totalMinutes } = resolveSessionBounds(session)
    if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return []
    const grace = graceOverride ?? defaultGrace
    const delayMs = decisionDelaySeconds * 1000
    const table = lookupSessionTable(totalMinutes, grace)
    const byOrigin = new Map<number, { readonly graceMinutes: number[]; readonly dueSetupIds: Set<string> }>()
    for (let minute = 0; minute < totalMinutes; minute += 1) {
      const matched =
        table !== undefined ? table.matchByMinute[minute]! : computeOriginatingMinuteAt(minute, totalMinutes, grace)
      if (matched === null) continue
      let entry = byOrigin.get(matched.originatingMinute)
      if (entry === undefined) {
        entry = { graceMinutes: [], dueSetupIds: new Set() }
        byOrigin.set(matched.originatingMinute, entry)
      }
      entry.graceMinutes.push(minute)
      for (const setupId of matched.dueSetupIds) entry.dueSetupIds.add(setupId)
    }
    const windows: ScheduledSessionWindow[] = []
    for (const [originatingMinute, entry] of [...byOrigin.entries()].toSorted(([a], [b]) => a - b)) {
      const rangeEndMs = openMs + (originatingMinute + 1) * MINUTE_MS
      windows.push(
        Object.freeze({
          originatingMinute,
          rangeStartAt: session.openAt,
          rangeEndAt: utcInstantFromEpochMillis(rangeEndMs),
          dueAtMs: rangeEndMs + delayMs,
          graceMinutes: Object.freeze(entry.graceMinutes),
          dueSetupIds: Object.freeze([...entry.dueSetupIds]),
        }),
      )
    }
    return Object.freeze(windows)
  }

  const allowsConcurrentWindow = (
    session: MarketCalendarSession,
    currentWindow: EntryWindowBounds,
    entryRangeEndAt: string,
    graceOverride?: SetupGraceMinutes,
  ): boolean => {
    const { totalMinutes } = resolveSessionBounds(session)
    if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return false
    const currentOriginMinute = currentWindow.originatingMinute
    const dueIds = currentWindow.dueSetupIds

    if (v60Bound && rollingEnabled) {
      for (let i = 0; i < dueIds.length; i += 1) {
        const setup = policy.setupById.get(dueIds[i]!)
        if (
          setup !== undefined &&
          setup.schedule.concurrentWindowRule === 'ALWAYS_ALLOW_ROLLING' &&
          isMinuteAllowedByRollingOnly(setup, currentOriginMinute, totalMinutes)
        ) {
          return true
        }
      }
    }

    let hasAllowPrior = false
    for (let i = 0; i < dueIds.length; i += 1) {
      const setup = policy.setupById.get(dueIds[i]!)
      if (
        setup !== undefined &&
        setup.schedule.concurrentWindowRule === 'ALLOW_PRIOR_OPENING_FOR_REBALANCE' &&
        (setup.schedule.allowConcurrentWhenOriginMinutes?.includes(currentOriginMinute) ?? false)
      ) {
        hasAllowPrior = true
        break
      }
    }
    if (hasAllowPrior) {
      const entryWindow = entryWindowFor(session, entryRangeEndAt, graceOverride)
      if (entryWindow === null) return false
      return entryWindow.originatingMinute === 1
    }

    return entryRangeEndAt >= currentWindow.startAt && entryRangeEndAt <= currentWindow.lastRangeEndAt
  }

  return Object.freeze({
    policyVersionHash: policy.policyVersionHash,
    requiredHistory: policy.requiredHistory,
    originatingMinuteFor,
    isDecisionOrGraceMinute,
    entryWindowFor,
    nextDueAtMs,
    scheduledWindowsForSession,
    allowsConcurrentWindow,
  })
}

interface PolicyWithScheduleVariants extends CompiledServingPolicy {
  readonly [POLICY_SCHEDULE_VARIANTS]?: PolicyScheduleState
}

/**
 * Attaches lazy per-policy schedule variant state directly to a compiled policy before freezing.
 * Internal to `src/jev/setups/`; keeps schedule lookup O(1) with zero WeakMaps or global caches.
 */
export const attachPolicyScheduleVariants = <T extends CompiledServingPolicy>(policy: T): T => {
  const { fixedCandidates, rollingSetups } = collectFixedAndRolling(policy)
  const state: PolicyScheduleState = {
    fixedCandidates,
    rollingSetups,
    hasRolling: rollingSetups.length > 0,
    pairs: Array.from<PolicySchedulePair | undefined>({ length: 4 }),
    variants: Array.from<CompiledSessionSchedule | undefined>({ length: 8 }),
  }
  Object.defineProperty(policy, POLICY_SCHEDULE_VARIANTS, {
    value: state,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return policy
}

export const originatingMinuteForSetup = (
  setup: AnySetupDefinition,
  minute: number,
  totalMinutes: number | undefined,
  protocol?: SetupProtocolIdentity,
  graceOverride?: SetupGraceMinutes,
): number | null => {
  if (!Number.isInteger(minute) || minute < 0) return null
  if (totalMinutes !== undefined && minute >= totalMinutes) return null
  const variant = protocolVariantIndex(protocol)
  const rollingEnabled = setup.schedule.rolling !== null && (variant & 4) !== 0
  const v60Bound = (variant & 2) !== 0
  const grace = graceOverride ?? ((variant & 1) !== 0 ? 2 : 0)
  const boundV60Session = v60Bound && totalMinutes !== undefined
  return matchesSetupAtMinute(setup, minute, grace, totalMinutes, boundV60Session, rollingEnabled)
}

export const compileSetupSchedule = (
  policy: CompiledServingPolicy,
  protocol?: SetupProtocolIdentity,
): CompiledSessionSchedule => {
  const variant = protocolVariantIndex(protocol)
  const state = (policy as PolicyWithScheduleVariants)[POLICY_SCHEDULE_VARIANTS]
  if (state !== undefined) {
    const slot = state.hasRolling ? variant : variant & 3
    const existing = state.variants[slot]
    if (existing !== undefined) return existing
    const rollingEnabled = state.hasRolling && (slot & 4) !== 0
    const v60Bound = (slot & 2) !== 0
    const defaultGrace: SetupGraceMinutes = (slot & 1) !== 0 ? 2 : 0
    const pairIndex = (rollingEnabled ? 2 : 0) | (v60Bound ? 1 : 0)
    const pair = (state.pairs[pairIndex] ??= buildPolicySchedulePair(
      state.fixedCandidates,
      state.rollingSetups,
      rollingEnabled,
      v60Bound,
    ))
    const compiled = createCompiledSessionSchedule(policy, pair, rollingEnabled, v60Bound, defaultGrace)
    state.variants[slot] = compiled
    return compiled
  }

  const rollingEnabled = (variant & 4) !== 0
  const v60Bound = (variant & 2) !== 0
  const defaultGrace: SetupGraceMinutes = (variant & 1) !== 0 ? 2 : 0
  const { fixedCandidates, rollingSetups } = collectFixedAndRolling(policy)
  const pair = buildPolicySchedulePair(fixedCandidates, rollingSetups, rollingEnabled, v60Bound)
  return createCompiledSessionSchedule(policy, pair, rollingEnabled, v60Bound, defaultGrace)
}
