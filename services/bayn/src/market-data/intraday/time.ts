import { equityClockSession } from '../../equity-hours'
import { isUtcSourceTimestamp } from '../../schemas'

const nanosPerMillisecond = 1_000_000n
const maxRelativeNanosMs = 6_048_000_000 // ±70 days keeps (secMs - baseMs) * 1e6 + subSec + 1d skew strictly safe.
const pow10Nanos = [1_000_000_000, 100_000_000, 10_000_000, 1_000_000, 100_000, 10_000, 1_000, 100, 10, 1] as const
const maxCachedDays = 512
const maxCachedSessionDays = 128

interface ParsedSecond {
  readonly milliseconds: number
  nanos?: bigint
  canonical?: boolean
  session?: ReturnType<typeof equityClockSession>
}
const parsedSeconds = new Map<string, ParsedSecond>()
const minuteNanos = new Map<string, bigint>()
const utcDayMillisCache = new Map<number, number>()
const sessionTableCache = new Map<number, Int8Array>()

let lastDateKey = -1
let lastDateMs = Number.NaN
let lastSessionDateKey = -1
let lastSessionTable: Int8Array | undefined

const remember = <K, A>(cache: Map<K, A>, key: K, value: A, limit: number): A => {
  if (cache.size === limit) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(key, value)
  return value
}

const daysInMonth = (year: number, month: number): number => {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
    case 4:
    case 6:
    case 9:
    case 11:
      return 30
    default:
      return 31
  }
}

const parse2Digits = (value: string, offset: number): number => {
  const tens = value.charCodeAt(offset) - 48
  const ones = value.charCodeAt(offset + 1) - 48
  return tens >= 0 && tens <= 9 && ones >= 0 && ones <= 9 ? tens * 10 + ones : -1
}

const parse4Digits = (value: string, offset: number): number => {
  const high = parse2Digits(value, offset)
  const low = parse2Digits(value, offset + 2)
  return high >= 0 && low >= 0 ? high * 100 + low : -1
}

const getUtcDayMs = (year: number, month: number, day: number): number => {
  const key = year * 512 + month * 32 + day
  if (key === lastDateKey) return lastDateMs
  let ms = utcDayMillisCache.get(key)
  if (ms === undefined) {
    if (year < 100) {
      const d = new Date(0)
      d.setUTCFullYear(year, month - 1, day)
      d.setUTCHours(0, 0, 0, 0)
      ms = d.getTime()
    } else {
      ms = Date.UTC(year, month - 1, day)
    }
    remember(utcDayMillisCache, key, ms, maxCachedDays)
  }
  lastDateKey = key
  lastDateMs = ms
  return ms
}

const parseCanonicalPrefixMs = (value: string): number => {
  if (
    value.length < 19 ||
    value.charCodeAt(4) !== 45 ||
    value.charCodeAt(7) !== 45 ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58
  )
    return Number.NaN
  const year = parse4Digits(value, 0)
  const month = parse2Digits(value, 5)
  const day = parse2Digits(value, 8)
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return Number.NaN
  const hour = parse2Digits(value, 11)
  const minute = parse2Digits(value, 14)
  const second = parse2Digits(value, 17)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return Number.NaN
  return getUtcDayMs(year, month, day) + (hour * 3600 + minute * 60 + second) * 1000
}

const parseCanonicalFractionNanos = (value: string): number => {
  const length = value.length
  if (length === 20) return 0
  if (length < 22 || length > 30 || value.charCodeAt(19) !== 46) return -1
  if (length === 24) {
    const d0 = value.charCodeAt(20) - 48
    const d1 = value.charCodeAt(21) - 48
    const d2 = value.charCodeAt(22) - 48
    return d0 >= 0 && d0 <= 9 && d1 >= 0 && d1 <= 9 && d2 >= 0 && d2 <= 9 ? (d0 * 100 + d1 * 10 + d2) * 1_000_000 : -1
  }
  const end = length - 1
  let result = 0
  for (let index = 20; index < end; index++) {
    const digit = value.charCodeAt(index) - 48
    if (digit < 0 || digit > 9) return -1
    result = result * 10 + digit
  }
  const digits = end - 20
  return digits === 9 ? result : result * pow10Nanos[digits]!
}

const parseSecond = (seconds: string): ParsedSecond => {
  // Only keep fixed-width UTC keys. Other spellings retain the original Date.parse behavior.
  if (seconds.length !== 19) return { milliseconds: Date.parse(`${seconds}.000Z`) }
  return (
    parsedSeconds.get(seconds) ??
    remember(parsedSeconds, seconds, { milliseconds: Date.parse(`${seconds}.000Z`) }, 4096)
  )
}

export const parseCanonicalUtcMillis = (value: string): number => {
  if (typeof value !== 'string' || value.length !== 24 || value.charCodeAt(19) !== 46 || value.charCodeAt(23) !== 90)
    return Number.NaN
  const secMs = parseCanonicalPrefixMs(value)
  if (!Number.isFinite(secMs)) return Number.NaN
  const d0 = value.charCodeAt(20) - 48
  const d1 = value.charCodeAt(21) - 48
  const d2 = value.charCodeAt(22) - 48
  return d0 >= 0 && d0 <= 9 && d1 >= 0 && d1 <= 9 && d2 >= 0 && d2 <= 9 ? secMs + d0 * 100 + d1 * 10 + d2 : Number.NaN
}

export const intradayInstantRelativeNanos = (value: string, baseMs: number): number => {
  const length = value.length
  if (length < 20 || length > 30 || value.charCodeAt(length - 1) !== 90) return Number.NaN
  const secMs = parseCanonicalPrefixMs(value)
  if (!Number.isFinite(secMs)) return Number.NaN
  const deltaMs = secMs - baseMs
  if (deltaMs < -maxRelativeNanosMs || deltaMs > maxRelativeNanosMs) return Number.NaN
  const fracNanos = parseCanonicalFractionNanos(value)
  if (fracNanos < 0) return Number.NaN
  return deltaMs * 1_000_000 + fracNanos
}

export const isCanonicalIntradaySecond = (value: string): boolean => {
  if (value.length === 19) return Number.isFinite(parseCanonicalPrefixMs(value))
  const second = parseSecond(value)
  return (second.canonical ??=
    Number.isFinite(second.milliseconds) && new Date(second.milliseconds).toISOString().slice(0, 19) === value)
}

const sessionFromCode = (code: number): ReturnType<typeof equityClockSession> =>
  code === 1 ? 'regular' : code === 0 ? 'pre' : code === 2 ? 'post' : null

const codeFromSession = (session: ReturnType<typeof equityClockSession>): number =>
  session === 'regular' ? 1 : session === 'pre' ? 0 : session === 'post' ? 2 : -1

export const intradayEquityClockSession = (value: string): ReturnType<typeof equityClockSession> => {
  const length = value.length
  if (length >= 20 && length <= 30 && value.charCodeAt(length - 1) === 90) {
    if (
      value.charCodeAt(4) === 45 &&
      value.charCodeAt(7) === 45 &&
      value.charCodeAt(10) === 84 &&
      value.charCodeAt(13) === 58 &&
      value.charCodeAt(16) === 58
    ) {
      const year = parse4Digits(value, 0)
      const month = parse2Digits(value, 5)
      const day = parse2Digits(value, 8)
      const hour = parse2Digits(value, 11)
      const minute = parse2Digits(value, 14)
      const second = parse2Digits(value, 17)
      if (
        year >= 1970 &&
        month >= 1 &&
        month <= 12 &&
        day >= 1 &&
        day <= daysInMonth(year, month) &&
        hour >= 0 &&
        hour <= 23 &&
        minute >= 0 &&
        minute <= 59 &&
        second >= 0 &&
        second <= 59 &&
        parseCanonicalFractionNanos(value) >= 0
      ) {
        const dateKey = year * 512 + month * 32 + day
        let table = dateKey === lastSessionDateKey ? lastSessionTable : undefined
        if (table === undefined) {
          table = sessionTableCache.get(dateKey)
          if (table === undefined) {
            table = new Int8Array(1440)
            table.fill(-2)
            remember(sessionTableCache, dateKey, table, maxCachedSessionDays)
          }
          lastSessionDateKey = dateKey
          lastSessionTable = table
        }
        const minuteOfDay = hour * 60 + minute
        const cached = table[minuteOfDay]!
        if (cached !== -2) return sessionFromCode(cached)
        const session = equityClockSession(value)
        table[minuteOfDay] = codeFromSession(session)
        return session
      }
    }
  }
  if (!isUtcSourceTimestamp(value)) return equityClockSession(value)
  const second = parseSecond(value.slice(0, 19))
  if (second.session === undefined) second.session = equityClockSession(value)
  return second.session
}

export const intradayInstantNanos = (value: string): bigint => {
  const length = value.length
  if (length >= 20 && length <= 30 && value.charCodeAt(length - 1) === 90) {
    const secMs = parseCanonicalPrefixMs(value)
    if (Number.isFinite(secMs)) {
      const fracNanos = parseCanonicalFractionNanos(value)
      if (fracNanos >= 0) {
        const epoch = BigInt(secMs) * nanosPerMillisecond
        return fracNanos === 0 ? epoch : epoch + BigInt(fracNanos)
      }
    }
  }
  const cachedMinute = minuteNanos.get(value)
  if (cachedMinute !== undefined) return cachedMinute
  const withoutZulu = value.slice(0, -1)
  const separator = withoutZulu.lastIndexOf('.')
  if (separator === -1) return BigInt(Date.parse(value)) * nanosPerMillisecond
  const utcSecond = value.slice(0, separator)
  const seconds = parseSecond(utcSecond)
  const epoch = (seconds.nanos ??= BigInt(seconds.milliseconds) * nanosPerMillisecond)
  const fractional = withoutZulu.slice(separator + 1)
  if (fractional === '000' || fractional === '000000000')
    return separator === 19 && utcSecond.endsWith(':00') ? remember(minuteNanos, value, epoch, 2048) : epoch
  return epoch + BigInt(fractional.padEnd(9, '0'))
}

export const compareIntradayInstants = (left: string, right: string): number => {
  // Validated UTC timestamps of equal precision already have chronological string order.
  if (left.length === right.length) return left < right ? -1 : left > right ? 1 : 0
  const leftNanos = intradayInstantNanos(left)
  const rightNanos = intradayInstantNanos(right)
  return leftNanos < rightNanos ? -1 : leftNanos > rightNanos ? 1 : 0
}

export const intradayAgeNanos = (later: string, earlier: string): bigint =>
  intradayInstantNanos(later) - intradayInstantNanos(earlier)

export const millisecondsAsNanos = (value: number): bigint => BigInt(value) * nanosPerMillisecond
