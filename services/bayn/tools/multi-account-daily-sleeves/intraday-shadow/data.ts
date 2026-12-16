import type { QuoteRead } from './quotes'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { sha256 } from '@/src/hash'
import { intradayRisk, type IntradayTape, type Panel } from '@/src/strategy/deterministic-intraday-core/model'
import type { ShadowSession, ShadowBars } from './market'
import type { Quotes } from './book'

export type Closes = Readonly<Record<string, Readonly<Record<string, number>>>>
export interface Market {
  revision: string
  audit(names: readonly string[], after: number, through: number, signal: AbortSignal): Promise<Quotes>
  calendar(start: string, end: string, signal: AbortSignal): Promise<readonly ShadowSession[]>
  closes(start: string, end: string, signal: AbortSignal): Promise<Closes>
  bars(day: ShadowSession, after: number, through: number, signal: AbortSignal): Promise<ShadowBars>
  indications(names: readonly string[], signal: AbortSignal): Promise<Quotes>
  quotes(names: readonly string[], after: number, through: number, signal: AbortSignal, use: QuoteRead): Promise<Quotes>
}

export const minuteMs = 60_000
export const barDelayMs = 5_000
export const preOpenMs = 15 * minuteMs
export const quoteWindowMs = 10_000
export const closeTime = (day: ShadowSession) => day.openMs + day.minutes * minuteMs

// Minute bars through the opening window, then five-minute closes. Keep retrying unpriced exits into the close.
export const cutAt = (day: ShadowSession, now: number) => {
  const m = Math.min(day.minutes - 2, Math.floor((now - day.openMs - barDelayMs) / minuteMs) - 1)
  return m < 0 ? -1 : m < 120 || m >= day.minutes - 6 ? m : m - ((m + 1) % 5)
}

export const dueAfter = (day: ShadowSession, through: number) => {
  if (through >= day.minutes - 2) return closeTime(day)
  const next = through < 119 || through >= day.minutes - 6 ? through + 1 : through + 5
  return day.openMs + (next + 1) * minuteMs + barDelayMs
}

export interface Window {
  day: ShadowSession
  previous: readonly ShadowSession[]
}

export const nextWindow = (calendar: readonly ShadowSession[], now: number): Window => {
  const i = calendar.findIndex((day) => closeTime(day) > now)
  const count = intradayRisk.lookback + 1
  if (i < count) throw new RangeError('Missing prior calendar window')
  return { day: calendar[i]!, previous: calendar.slice(i - count, i) }
}

// Sparse names retain their own holes. An entire absent timeframe makes this check incomplete.
export const coverage = (batch: ShadowBars) => {
  let expected = 0,
    missing = 0,
    empty = false
  for (const panel of [batch.one, batch.five]) {
    let count = 0,
      holes = 0
    for (const series of Object.values(panel)) {
      if (series === undefined) throw new RangeError('Missing bar series')
      count += series.length
      for (const bar of series) if (bar === null) holes++
    }
    expected += count
    missing += holes
    if (count > 0 && count === holes) empty = true
  }
  return { expected, missing, empty }
}

const append = (prior: Panel, chunk: Panel, before: number, end: number): Panel => {
  const keys = new Set([...Object.keys(prior), ...Object.keys(chunk)])
  const panel: Record<string, NonNullable<Panel[string]>> = {}
  for (const name of keys) {
    const original = prior[name] ?? []
    const added = chunk[name] ?? []
    if (original.length !== before || added.length !== end - before) throw new RangeError('Broken shadow series')
    panel[name] = [...original, ...added]
  }
  if (end > 0 && keys.size === 0) throw new RangeError('Empty shadow panel')
  return panel
}

// An already observed minute cannot be replaced by a vendor correction on a later request.
export const extend = (prefix: ShadowBars, batch: ShadowBars, after: number, through: number): ShadowBars => ({
  one: append(prefix.one, batch.one, Math.min(120, after + 1), Math.min(120, through + 1)),
  five: append(prefix.five, batch.five, Math.floor((after + 1) / 5), Math.floor((through + 1) / 5)),
})

export const asTape = (
  day: ShadowSession,
  bars: ShadowBars,
  previousClose: IntradayTape['previousClose'],
): IntradayTape => ({
  session: day.session,
  minutes: day.minutes,
  previousClose,
  one: bars.one,
  core: bars.five,
  sectors: bars.five,
})

export const pack = (value: unknown) => deflateRawSync(JSON.stringify(value), { level: 2 }).toString('base64')
export const unpack = <A>(value: string): A => JSON.parse(inflateRawSync(Buffer.from(value, 'base64')).toString('utf8'))

// Each day has its own bounded state value. Store a five-minute series only once.
export const packDay = (day: ShadowSession, bars: ShadowBars, previousClose: IntradayTape['previousClose']) => {
  const { one, five } = extend({ one: {}, five: {} }, bars, -1, day.minutes - 1)
  if (one['QQQ']?.some(Boolean) !== true || five['QQQ']?.some(Boolean) !== true)
    throw new RangeError('Benchmark missing')
  return pack({ session: day.session, minutes: day.minutes, previousClose, one, five })
}

export const restoreDay = (value: string): IntradayTape => {
  const { five, ...fields } = unpack<Pick<IntradayTape, 'session' | 'minutes' | 'previousClose'> & ShadowBars>(value)
  return { ...fields, core: five, sectors: five }
}

export const historyHash = (days: readonly string[], previousClose: IntradayTape['previousClose']) =>
  sha256(JSON.stringify([days.map((day) => sha256(day)), previousClose]))

export const skippedCuts = (day: ShadowSession, after: number, through: number) => {
  let skipped = 0
  for (let prior = after; prior < through; ) {
    const next = cutAt(day, dueAfter(day, prior))
    if (next <= prior || next > through) throw new RangeError('Invalid shadow cut')
    prior = next
    if (prior < through) skipped++
  }
  return skipped
}
