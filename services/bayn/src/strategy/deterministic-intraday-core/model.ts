import { Result } from 'effect'
import { equityDataSession, type EquityProviderSession } from '../../equity-hours'
import { isIsoDate, isUtcInstant } from '../../schemas'
import { compareCodePoint } from '../../compare'

export const sleeves = ['W81-01', 'W92-06', 'W8-2', 'W9-1'] as const
export const intradayLimits = {
  perNameBps: 2_000,
  grossCapBps: 20_000,
  maxSymbols: 10,
  channels: ['bars', 'quotes', 'trades'],
  benchmarks: ['QQQ', 'SMH', 'TLT'],
  extraLeaders: ['NVDA', 'XBI'],
} as const
export const intradayRisk = {
  allocation: 'inverse-vol',
  lookback: 40,
  shadowRoundTripBps: 2,
  offDiagonalMultiplier: 0.5,
  annualVolatilityTarget: 0.1,
  annualSessions: 252,
  scaleBounds: [0.5, 1.5],
  incompleteHistory: 'equal-unscaled',
} as const
export type Sleeve = (typeof sleeves)[number]
export type Direction = 'LONG' | 'SHORT'

export interface IntradayBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly vwap: number
  readonly volume: number
}

// Indexed by native bar start, never compacted. Null is a missing print.
export type Series = readonly (IntradayBar | null)[]
export type Panel = Readonly<Partial<Record<string, Series>>>

export interface IntradaySession {
  readonly session: string
  readonly minutes: 210 | 390
}

export interface IntradayTape extends IntradaySession {
  readonly previousClose: Readonly<Partial<Record<string, number | null>>>
  readonly one: Panel
  readonly core: Panel
  readonly sectors: Panel
}

const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
})

export const intradaySession = (provider: EquityProviderSession): IntradaySession => {
  const { date, regularOpenAt, regularCloseAt } = provider
  if (
    !isIsoDate(date) ||
    ![provider.sessionOpenAt, regularOpenAt, regularCloseAt, provider.sessionCloseAt].every(isUtcInstant) ||
    Result.isFailure(equityDataSession(provider))
  )
    throw new RangeError('Invalid broker equity session')
  const open = Date.parse(regularOpenAt)
  const minutes = (Date.parse(regularCloseAt) - open) / 60_000
  const parts = Object.fromEntries(eastern.formatToParts(open).map(({ type, value }) => [type, value]))
  if (
    open % 60_000 !== 0 ||
    [0, 6].includes(new Date(open).getUTCDay()) ||
    `${parts['year']}-${parts['month']}-${parts['day']}` !== date ||
    parts['hour'] !== '09' ||
    parts['minute'] !== '30' ||
    (minutes !== 210 && minutes !== 390)
  )
    throw new RangeError('Expected a regular or early-close US equity session')
  return { session: date, minutes }
}

interface Candidate {
  readonly session: string
  readonly slot: number
  readonly symbol: string
  /** Zero-based since 09:30 ET. A decision at the end of m can only enter at open m+1. */
  readonly decisionMinute: number
  readonly entryMinute: number
  readonly exitByMinute: number
  readonly sessionFlatMinute: number
  readonly entryPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly targetPriceMicros: bigint
  readonly deterministicEdgeBps: number
  readonly nativeWeight: number
  /** Signed dollars for 5m, shares for 1m, per dollar of session-start NAV. */
  readonly intent: number
  readonly openingDriveBps: number | null
  readonly vwapExtensionBps: number
  readonly relativeVolume: number
  readonly leaders: readonly string[]
}

interface CatchupCandidate extends Candidate {
  readonly sleeve: 'W81-01' | 'W92-06'
  readonly side: Direction
  readonly intentUnits: 'signed_notional'
  readonly expectedCatchupBps: number
  readonly qqqIntentShares: 0
}

export interface OpeningCandidate extends Candidate {
  readonly sleeve: 'W8-2' | 'W9-1'
  readonly side: 'LONG'
  readonly intentUnits: 'shares'
  readonly expectedCatchupBps: null
  readonly atrFraction: number
  readonly qqqIntentShares: number
}

export type DeterministicIntradayCandidate = CatchupCandidate | OpeningCandidate

// Execution observations stay separate: an IOC miss must not erase its earlier decision.
export interface NativeOrder {
  readonly candidate: DeterministicIntradayCandidate
  readonly entryFillMinute: number | null
  readonly scaleOutDecisionMinute: number | null
  readonly scaleOutMinute: number | null
  readonly exitDecisionMinute: number | null
  readonly exitFillMinute: number | null
  readonly reservedThrough: number
}

export const priorSessions = <T extends { readonly session: string }>(
  rows: readonly T[],
  session: string,
  count: number,
) => {
  if (!isIsoDate(session)) throw new RangeError('Invalid equity session date')
  const window = rows
    .filter((row) => row.session < session)
    .sort((a, b) => compareCodePoint(a.session, b.session))
    .slice(-count)
  if (
    !window.every((row) => isIsoDate(row.session)) ||
    new Set(window.map((row) => row.session)).size !== window.length
  )
    throw new RangeError('Expected distinct prior equity sessions')
  return window
}

export const micros = (price: number) => {
  const value = Math.round(price * 1_000_000)
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('Invalid intraday price')
  return BigInt(value)
}

export const anchors = (price: number, stop: number, target: number) => {
  const entryPriceMicros = micros(price)
  const stopPriceMicros = micros(stop)
  const targetPriceMicros = micros(target)
  if ((entryPriceMicros - stopPriceMicros) * (targetPriceMicros - entryPriceMicros) <= 0n)
    throw new RangeError('Intraday stop and target must bracket the entry')
  return { entryPriceMicros, stopPriceMicros, targetPriceMicros }
}

export const sessionVwap = (bars: Series, end: number) => {
  let dollars = 0
  let volume = 0
  for (let i = 0; i <= end; i++) {
    const bar = bars[i]
    if (bar != null) {
      dollars += bar.volume * bar.vwap
      volume += bar.volume
    }
  }
  return dollars / volume
}
