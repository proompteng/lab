import { equityClockSession } from '../../equity-hours'

const nanosPerMillisecond = 1_000_000n
interface ParsedSecond {
  readonly milliseconds: number
  nanos?: bigint
  canonical?: boolean
}
const parsedSeconds = new Map<string, ParsedSecond>()
const minuteNanos = new Map<string, bigint>()
const minuteSessions = new Map<string, ReturnType<typeof equityClockSession>>()

const remember = <A>(cache: Map<string, A>, key: string, value: A, limit: number): A => {
  if (cache.size === limit) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(key, value)
  return value
}

const parseSecond = (seconds: string): ParsedSecond => {
  // Only keep fixed-width UTC keys. Other spellings retain the original Date.parse behavior.
  if (seconds.length !== 19) return { milliseconds: Date.parse(`${seconds}.000Z`) }
  return (
    parsedSeconds.get(seconds) ??
    remember(parsedSeconds, seconds, { milliseconds: Date.parse(`${seconds}.000Z`) }, 4096)
  )
}

export const isCanonicalIntradaySecond = (value: string): boolean => {
  const second = parseSecond(value)
  return (second.canonical ??=
    Number.isFinite(second.milliseconds) && new Date(second.milliseconds).toISOString().slice(0, 19) === value)
}

export const intradayEquityClockSession = (value: string): ReturnType<typeof equityClockSession> => {
  // Memoize exact minute stamps shared by symbols, not the high-cardinality quote/trade clock.
  if (
    !(value.length === 30 && value.endsWith(':00.000000000Z')) &&
    !(value.length === 24 && value.endsWith(':00.000Z'))
  )
    return equityClockSession(value)
  const session = minuteSessions.get(value)
  return session === undefined ? remember(minuteSessions, value, equityClockSession(value), 2048) : session
}

export const intradayInstantNanos = (value: string): bigint => {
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
