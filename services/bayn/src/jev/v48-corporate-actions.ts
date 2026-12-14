import { Schema } from 'effect'

import {
  IsoDateSchema,
  PositiveIntegerSchema,
  SignalRowSymbolSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  isIsoDate,
  isUtcInstant,
} from '../schemas'
import type { IntradayBar, IntradayTape, Panel, Series } from '../strategy/deterministic-intraday-core/model'
import { v48EquityMarketProfile as market } from './markets'

export const V48SplitSchema = Schema.Struct({
  fromShares: PositiveIntegerSchema,
  toShares: PositiveIntegerSchema,
}).check(
  Schema.makeFilter(({ fromShares, toShares }) => fromShares !== toShares, {
    expected: 'a change in share units',
  }),
)
export type V48Split = typeof V48SplitSchema.Type

const V48SplitEventSchema = Schema.Struct({
  symbol: SignalRowSymbolSchema,
  session: IsoDateSchema,
  knownAt: UtcInstantSchema,
  kind: Schema.Literal('split'),
  split: V48SplitSchema,
})

const V48UnsupportedCorporateActionEventSchema = Schema.Struct({
  symbol: SignalRowSymbolSchema,
  session: IsoDateSchema,
  knownAt: UtcInstantSchema,
  kind: Schema.Literal('unsupported'),
  eventType: StrictNonEmptyStringSchema,
})

export const V48CorporateActionEventSchema = Schema.Union([
  V48SplitEventSchema,
  V48UnsupportedCorporateActionEventSchema,
])
export type V48CorporateActionEvent = typeof V48CorporateActionEventSchema.Type

const V48CoverageWindowSchema = Schema.Struct({
  from: IsoDateSchema,
  through: IsoDateSchema,
})

export const V48CorporateActionsSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.v48-corporate-actions.v1'),
  asOf: UtcInstantSchema,
  calendar: Schema.Array(IsoDateSchema).check(Schema.isMinLength(1)),
  coverage: Schema.Record(SignalRowSymbolSchema, V48CoverageWindowSchema),
  events: Schema.Array(V48CorporateActionEventSchema),
})
export type V48CorporateActions = typeof V48CorporateActionsSchema.Type

export interface V48AppliedSplit {
  readonly symbol: string
  readonly session: string
  readonly fromShares: number
  readonly toShares: number
}

export type V48CorporateActionReceipt =
  | {
      readonly status: 'verified'
      readonly asOf: string
      readonly calendarStart: string
      readonly calendarEnd: string
      readonly appliedSplits: readonly V48AppliedSplit[]
    }
  | {
      readonly status: 'unavailable' | 'incomplete' | 'unsupported'
      readonly asOf: string | null
      readonly reason:
        | 'unavailable_corporate_action_evidence'
        | 'missing_calendar_session'
        | 'missing_symbol_coverage'
        | 'unsupported_corporate_action'
    }

export type V48CorporateActionContinuity =
  | {
      readonly status: 'verified'
      readonly receipt: Extract<V48CorporateActionReceipt, { readonly status: 'verified' }>
      readonly adjust: (
        today: IntradayTape,
        prior: readonly IntradayTape[],
      ) => { readonly today: IntradayTape; readonly prior: readonly IntradayTape[] }
    }
  | {
      readonly status: 'unavailable' | 'incomplete' | 'unsupported'
      readonly receipt: Exclude<V48CorporateActionReceipt, { readonly status: 'verified' }>
    }

const universe = new Set<string>(market.universe)
const maxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER)

const isWeekdayIsoDate = (date: string) => {
  if (!isIsoDate(date)) return false
  const day = new Date(`${date}T12:00:00.000Z`).getUTCDay()
  return day !== 0 && day !== 6
}

const eventKey = (symbol: string, session: string) => `${symbol}/${session}`

const eventSignature = (event: V48CorporateActionEvent | undefined) =>
  event === undefined
    ? 'none'
    : event.kind === 'split'
      ? `split:${event.split.fromShares}:${event.split.toShares}`
      : `unsupported:${event.eventType}`

interface IndexedCorporateActions {
  readonly raw: V48CorporateActions
  readonly asOfMs: number
  readonly calendarIndex: ReadonlyMap<string, number>
  readonly eventsByKey: ReadonlyMap<string, V48CorporateActionEvent>
}

const indexCorporateActions = (
  ca: V48CorporateActions,
  todaySession: string,
  observedAt: string,
): IndexedCorporateActions => {
  if (ca.schemaVersion !== 'bayn.v48-corporate-actions.v1')
    throw new RangeError('Unsupported corporate-action schema version')
  if (!isIsoDate(todaySession) || !isUtcInstant(observedAt) || !isUtcInstant(ca.asOf))
    throw new RangeError('Invalid corporate-action timestamp or session')
  const asOfMs = Date.parse(ca.asOf)
  const observedMs = Date.parse(observedAt)
  if (!(asOfMs <= observedMs)) throw new RangeError('Future-known corporate-action evidence')
  if (ca.calendar.length === 0) throw new RangeError('Empty corporate-action calendar')
  const calendarIndex = new Map<string, number>()
  for (let i = 0; i < ca.calendar.length; i++) {
    const session = ca.calendar[i]!
    if (!isWeekdayIsoDate(session) || (i > 0 && ca.calendar[i - 1]! >= session))
      throw new RangeError('Corporate-action calendar must be strictly increasing regular weekday sessions')
    if (session > todaySession) throw new RangeError('Future-dated corporate-action calendar')
    calendarIndex.set(session, i)
  }
  for (const [symbol, window] of Object.entries(ca.coverage)) {
    if (
      !universe.has(symbol) ||
      !calendarIndex.has(window.from) ||
      !calendarIndex.has(window.through) ||
      window.from > window.through
    )
      throw new RangeError('Invalid corporate-action symbol coverage window')
  }
  const eventsByKey = new Map<string, V48CorporateActionEvent>()
  for (const event of ca.events) {
    if (!universe.has(event.symbol)) throw new RangeError('Unknown symbol in corporate-action evidence')
    if (!calendarIndex.has(event.session))
      throw new RangeError('Corporate-action event session outside verified calendar')
    if (!isUtcInstant(event.knownAt) || Date.parse(event.knownAt) > asOfMs)
      throw new RangeError('Future-known corporate-action event')
    if (
      event.kind === 'split' &&
      (!Number.isSafeInteger(event.split.fromShares) ||
        !Number.isSafeInteger(event.split.toShares) ||
        event.split.fromShares <= 0 ||
        event.split.toShares <= 0 ||
        event.split.fromShares === event.split.toShares)
    )
      throw new RangeError('Invalid stock split ratio')
    const key = eventKey(event.symbol, event.session)
    if (eventsByKey.has(key)) throw new RangeError('Contradictory or duplicate corporate-action event')
    eventsByKey.set(key, event)
  }
  return { raw: ca, asOfMs, calendarIndex, eventsByKey }
}

const isCovered = (ca: V48CorporateActions, symbol: string, session: string) => {
  const window = ca.coverage[symbol]
  return window !== undefined && session >= window.from && session <= window.through
}

const checkCompatibleIndexed = (left: IndexedCorporateActions, right: IndexedCorporateActions) => {
  const leftCal = left.raw.calendar
  const rightCal = right.raw.calendar
  const overlapStart = leftCal[0]! > rightCal[0]! ? leftCal[0]! : rightCal[0]!
  const overlapEnd =
    leftCal[leftCal.length - 1]! < rightCal[rightCal.length - 1]!
      ? leftCal[leftCal.length - 1]!
      : rightCal[rightCal.length - 1]!
  if (overlapStart <= overlapEnd) {
    let i = 0
    while (i < leftCal.length && leftCal[i]! < overlapStart) i++
    let j = 0
    while (j < rightCal.length && rightCal[j]! < overlapStart) j++
    while (i < leftCal.length && leftCal[i]! <= overlapEnd && j < rightCal.length && rightCal[j]! <= overlapEnd) {
      if (leftCal[i] !== rightCal[j]) throw new RangeError('Contradictory corporate-action calendar lineage')
      i++
      j++
    }
    if ((i < leftCal.length && leftCal[i]! <= overlapEnd) || (j < rightCal.length && rightCal[j]! <= overlapEnd))
      throw new RangeError('Contradictory corporate-action calendar lineage')
  }
  for (const [key, event] of left.eventsByKey) {
    const other = right.eventsByKey.get(key)
    if (other !== undefined || isCovered(right.raw, event.symbol, event.session)) {
      if (eventSignature(event) !== eventSignature(other))
        throw new RangeError('Contradictory corporate-action event lineage')
    }
  }
  for (const [key, event] of right.eventsByKey) {
    if (left.eventsByKey.has(key)) continue
    if (isCovered(left.raw, event.symbol, event.session))
      throw new RangeError('Contradictory corporate-action event lineage')
  }
}

export const validateV48SettledCorporateActions = (
  ca: V48CorporateActions | null,
  sessionDate: string,
  observedAt: string,
) => {
  if (ca === null) throw new RangeError('Settled shadow history requires verified corporate-action evidence')
  const indexed = indexCorporateActions(ca, sessionDate, observedAt)
  if (!indexed.calendarIndex.has(sessionDate))
    throw new RangeError('Settled corporate-action calendar omits session date')
  for (const symbol of market.universe) {
    const window = ca.coverage[symbol]
    if (window === undefined || window.from > sessionDate || window.through < sessionDate)
      throw new RangeError('Settled shadow history lacks full universe corporate-action coverage')
  }
  for (const event of ca.events) {
    if (event.kind === 'unsupported' && event.session === sessionDate)
      throw new RangeError('Settled shadow history contains unsupported corporate action')
  }
}

export const verifyV48CorporateActionsHistoryLineage = (
  days: readonly {
    readonly session: string
    readonly observedAt: string
    readonly corporateActions: V48CorporateActions | null
    readonly eligibleFirstSession: string
  }[],
) => {
  const indexed = days.map((day) => {
    if (day.corporateActions === null)
      throw new RangeError('Prior shadow history lacks verified corporate-action evidence')
    const item = indexCorporateActions(day.corporateActions, day.session, day.observedAt)
    if (!item.calendarIndex.has(day.session) || !item.calendarIndex.has(day.eligibleFirstSession))
      throw new RangeError('Prior shadow history corporate-action calendar omits required interval')
    for (const symbol of market.universe) {
      const window = day.corporateActions.coverage[symbol]
      if (window === undefined || window.from > day.eligibleFirstSession || window.through < day.session)
        throw new RangeError('Prior shadow history lacks full interval corporate-action coverage')
    }
    for (const event of day.corporateActions.events) {
      if (event.kind === 'unsupported' && event.session >= day.eligibleFirstSession && event.session <= day.session)
        throw new RangeError('Prior shadow history contains unsupported corporate action')
    }
    return item
  })
  for (let i = 1; i < indexed.length; i++) {
    for (let j = 0; j < i; j++) checkCompatibleIndexed(indexed[j]!, indexed[i]!)
  }
}

export const extendsV48CorporateActions = (
  current: V48CorporateActions | null,
  before: V48CorporateActions | null,
  sessionDate: string,
  observedAt: string,
  beforeObservedAt: string,
  options?: { readonly allowStaleAsOf?: boolean },
) => {
  if (before === null || current === null) return true
  try {
    const prev = indexCorporateActions(before, sessionDate, beforeObservedAt)
    const next = indexCorporateActions(current, sessionDate, observedAt)
    if (options?.allowStaleAsOf !== true && next.asOfMs < prev.asOfMs) return false
    checkCompatibleIndexed(prev, next)
    return true
  } catch {
    return false
  }
}

const gcd = (a: bigint, b: bigint): bigint => {
  let x = a
  let y = b
  while (y !== 0n) {
    const r = x % y
    x = y
    y = r
  }
  return x
}

interface Rational {
  readonly num: bigint
  readonly den: bigint
}

const oneRational: Rational = { num: 1n, den: 1n }

const multiplyRational = (acc: Rational, fromShares: number, toShares: number): Rational => {
  const f = BigInt(fromShares)
  const t = BigInt(toShares)
  const g1 = gcd(acc.num, t)
  const g2 = gcd(f, acc.den)
  const num = (acc.num / g1) * (f / g2)
  const den = (acc.den / g2) * (t / g1)
  if (num > maxSafeBigInt || den > maxSafeBigInt)
    throw new RangeError('Composed split ratio exceeds exact integer range')
  return { num, den }
}

const scalePositive = (value: number, num: bigint, den: bigint) => {
  if (num === den) return value
  const scaled = (value * Number(num)) / Number(den)
  if (!Number.isFinite(scaled) || scaled <= 0) throw new RangeError('Split-adjusted value out of positive finite range')
  return scaled
}

const scaleBar = (bar: IntradayBar | null, ratio: Rational): IntradayBar | null => {
  if (bar === null || ratio.num === ratio.den) return bar
  const open = scalePositive(bar.open, ratio.num, ratio.den)
  const high = scalePositive(bar.high, ratio.num, ratio.den)
  const low = scalePositive(bar.low, ratio.num, ratio.den)
  const close = scalePositive(bar.close, ratio.num, ratio.den)
  const vwap = scalePositive(bar.vwap, ratio.num, ratio.den)
  const volume = scalePositive(bar.volume, ratio.den, ratio.num)
  if (low > Math.min(open, close, vwap) || high < Math.max(open, close, vwap))
    throw new RangeError('Split-adjusted bar violates OHLC/VWAP envelope')
  return { open, high, low, close, vwap, volume }
}

const scalePanel = (panel: Panel, ratioFor: (symbol: string) => Rational): Panel => {
  let changed = false
  const next: Record<string, Series | undefined> = {}
  for (const [symbol, series] of Object.entries(panel)) {
    if (series === undefined) continue
    const ratio = ratioFor(symbol)
    if (ratio.num === ratio.den) {
      next[symbol] = series
    } else {
      changed = true
      next[symbol] = series.map((bar) => scaleBar(bar, ratio))
    }
  }
  return changed ? next : panel
}

export const resolveV48CorporateActionContinuity = (
  source: {
    readonly calendar: { readonly date: string }
    readonly observedAt: string
    readonly corporateActions: V48CorporateActions | null
  },
  history: readonly {
    readonly session: string
    readonly observedAt: string
    readonly corporateActions: V48CorporateActions | null
  }[],
): V48CorporateActionContinuity => {
  const todaySession = source.calendar.date
  const firstSession = history[0]?.session ?? todaySession
  if (source.corporateActions === null) {
    return {
      status: 'unavailable',
      receipt: {
        status: 'unavailable',
        asOf: null,
        reason: 'unavailable_corporate_action_evidence',
      },
    }
  }
  // Layer 1: structure, causality, and prior-lineage contradiction checks always fail closed.
  const current = indexCorporateActions(source.corporateActions, todaySession, source.observedAt)
  for (const priorDay of history) {
    if (priorDay.corporateActions === null)
      throw new RangeError('Prior shadow history lacks verified corporate-action evidence')
    const priorIndexed = indexCorporateActions(priorDay.corporateActions, priorDay.session, priorDay.observedAt)
    checkCompatibleIndexed(priorIndexed, current)
  }

  // Layer 2: full relevant calendar interval, full universe symbol coverage, and no unsupported actions.
  if (
    !current.calendarIndex.has(todaySession) ||
    !history.every((priorDay) => current.calendarIndex.has(priorDay.session))
  ) {
    return {
      status: 'incomplete',
      receipt: {
        status: 'incomplete',
        asOf: source.corporateActions.asOf,
        reason: 'missing_calendar_session',
      },
    }
  }
  const appliedSplits: V48AppliedSplit[] = []
  const splitsBySymbol = new Map<string, V48AppliedSplit[]>()
  for (const event of source.corporateActions.events) {
    if (event.session < firstSession || event.session > todaySession) continue
    if (event.kind === 'unsupported') {
      return {
        status: 'unsupported',
        receipt: {
          status: 'unsupported',
          asOf: source.corporateActions.asOf,
          reason: 'unsupported_corporate_action',
        },
      }
    }
    const split: V48AppliedSplit = {
      symbol: event.symbol,
      session: event.session,
      fromShares: event.split.fromShares,
      toShares: event.split.toShares,
    }
    appliedSplits.push(split)
    const list = splitsBySymbol.get(event.symbol)
    if (list === undefined) splitsBySymbol.set(event.symbol, [split])
    else list.push(split)
  }
  for (const symbol of market.universe) {
    const window = source.corporateActions.coverage[symbol]
    if (window === undefined || window.from > firstSession || window.through < todaySession) {
      return {
        status: 'incomplete',
        receipt: {
          status: 'incomplete',
          asOf: source.corporateActions.asOf,
          reason: 'missing_symbol_coverage',
        },
      }
    }
  }
  appliedSplits.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.session.localeCompare(b.session))
  for (const list of splitsBySymbol.values()) list.sort((a, b) => a.session.localeCompare(b.session))

  const cumulativeRatio = (symbol: string, session: string, inclusive: boolean): Rational => {
    const list = splitsBySymbol.get(symbol)
    if (list === undefined) return oneRational
    let acc = oneRational
    for (const split of list) {
      if (inclusive ? split.session >= session : split.session > session)
        acc = multiplyRational(acc, split.fromShares, split.toShares)
    }
    return acc
  }

  const adjustPreviousClose = (tape: IntradayTape): IntradayTape['previousClose'] => {
    let changed = false
    const next: Record<string, number | null | undefined> = {}
    for (const [symbol, value] of Object.entries(tape.previousClose)) {
      if (value === undefined || value === null) {
        next[symbol] = value
        continue
      }
      const ratio = cumulativeRatio(symbol, tape.session, true)
      if (ratio.num === ratio.den) {
        next[symbol] = value
      } else {
        changed = true
        next[symbol] = scalePositive(value, ratio.num, ratio.den)
      }
    }
    return changed ? next : tape.previousClose
  }

  const adjust = (today: IntradayTape, prior: readonly IntradayTape[]) => {
    if (appliedSplits.length === 0) return { today, prior }
    // Today's current raw bars stay completely raw; only today's previousClose anchor adjusts for splits effective at today's open.
    const adjustedPreviousToday = adjustPreviousClose(today)
    const adjustedToday =
      adjustedPreviousToday === today.previousClose ? today : { ...today, previousClose: adjustedPreviousToday }
    const adjustedPrior = prior.map((day) => {
      const barRatio = (symbol: string) => cumulativeRatio(symbol, day.session, false)
      const previousClose = adjustPreviousClose(day)
      const one = scalePanel(day.one, barRatio)
      const core = scalePanel(day.core, barRatio)
      const sectors = day.sectors === day.core ? core : scalePanel(day.sectors, barRatio)
      if (previousClose === day.previousClose && one === day.one && core === day.core && sectors === day.sectors)
        return day
      return { ...day, previousClose, one, core, sectors }
    })
    return { today: adjustedToday, prior: adjustedPrior }
  }

  return {
    status: 'verified',
    receipt: {
      status: 'verified',
      asOf: source.corporateActions.asOf,
      calendarStart: source.corporateActions.calendar[0]!,
      calendarEnd: source.corporateActions.calendar[source.corporateActions.calendar.length - 1]!,
      appliedSplits,
    },
    adjust,
  }
}
