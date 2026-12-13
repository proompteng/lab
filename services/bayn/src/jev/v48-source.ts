import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
import {
  IsoDateSchema,
  PositiveFiniteSchema,
  Sha256Schema,
  SignalRowSymbolSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { intradaySession, settleIntradaySession, type IntradayTape } from '../strategy/deterministic-intraday-core'
import { JevContractError } from './contract'
import { v48DeterministicCoreIdentity as identity, v48DeterministicCoreProtocolDocument as protocol } from './protocol'

const nativeBar = Schema.Struct({
  barStartAt: UtcInstantSchema,
  receivedAt: UtcInstantSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  vwap: PositiveFiniteSchema,
  volume: PositiveFiniteSchema,
})
const panel = Schema.Record(SignalRowSymbolSchema, Schema.Array(Schema.NullOr(nativeBar)))
export const V48NativeSourceSchema = Schema.Struct({
  calendar: Schema.Struct({
    date: IsoDateSchema,
    sessionOpenAt: UtcInstantSchema,
    regularOpenAt: UtcInstantSchema,
    regularCloseAt: UtcInstantSchema,
    sessionCloseAt: UtcInstantSchema,
  }),
  feed: Schema.Literal('iex'),
  observedAt: UtcInstantSchema,
  previousClose: Schema.Record(SignalRowSymbolSchema, Schema.NullOr(PositiveFiniteSchema)),
  preOpen: Schema.optionalKey(panel),
  one: panel,
  five: panel,
})
export type V48NativeSource = typeof V48NativeSourceSchema.Type

export const v48Failure = (message: string, cause?: unknown) => new JevContractError({ message, cause })
export const v48Hash = (input: unknown) => Result.getOrThrow(canonicalHashV1Result(input))

const universe = new Set<string>(protocol.universe)
export const v48Tape = (source: V48NativeSource, decisionMinute?: number): IntradayTape => {
  const { calendar, previousClose, one, five } = source
  const session = intradaySession(calendar)
  const open = Date.parse(calendar.regularOpenAt)
  const sessionOpen = Date.parse(calendar.sessionOpenAt)
  const observed = Date.parse(source.observedAt)
  const count = decisionMinute === undefined ? session.minutes : decisionMinute + 1
  if (count < 1 || count > session.minutes || observed < open + count * 60_000)
    throw new RangeError('Expected a completed regular-session prefix')
  if (!Object.keys(previousClose).every((name) => universe.has(name)))
    throw new RangeError('Unknown previous-close symbol')
  const pre = protocol.native.preOpenMinutes
  const panels = [
    [1, source.preOpen ?? {}, -pre, pre],
    [1, one, 0, count],
    [5, five, 0, Math.floor(count / 5)],
  ] as const
  for (const [interval, bars, offset, expected] of panels) {
    for (const [name, series] of Object.entries(bars)) {
      const openingOnly =
        decisionMinute === undefined && bars === one && series.length === protocol.native.openingMinutes
      if (!universe.has(name) || (series.length !== expected && !openingOnly))
        throw new RangeError('Expected a dense native prefix with explicit nulls for missing prints')
      for (const [i, bar] of series.entries()) {
        if (bar === null) continue
        const start = open + (offset + i * interval) * 60_000
        const received = Date.parse(bar.receivedAt)
        if (
          start < sessionOpen ||
          Date.parse(bar.barStartAt) !== start ||
          received < start + interval * 60_000 ||
          received > observed ||
          bar.low > Math.min(bar.open, bar.close, bar.vwap) ||
          bar.high < Math.max(bar.open, bar.close, bar.vwap)
        )
          throw new RangeError('Invalid, shifted or unavailable native IEX bar')
      }
    }
  }
  // Both five-minute sleeves read the same native prints, never a resample of the one-minute panel.
  return { ...session, previousClose, one, core: five, sectors: five }
}

const historyDocument = Schema.Struct({
  protocolHash: Schema.Literal(identity.protocolHash),
  source: V48NativeSourceSchema,
  roundTripBps: Schema.Literal(protocol.risk.shadowRoundTripBps),
  returns: Schema.Array(Schema.Finite).check(
    Schema.isMinLength(protocol.sleeves.length),
    Schema.isMaxLength(protocol.sleeves.length),
  ),
  priorHashes: Schema.Array(Sha256Schema).check(Schema.isMaxLength(protocol.risk.lookback), Schema.isUnique()),
})

export type V48ShadowDay = {
  readonly hash: string
  readonly document: typeof historyDocument.Type
  readonly tape: IntradayTape
}

// Only verified, frozen evidence can supply both the risk observations and the native signal history.
const verifiedDays = new WeakSet<V48ShadowDay>()
const verified = (day: V48ShadowDay) => {
  verifiedDays.add(freezeEvidence(day))
  return day
}

export const readV48ShadowDay = (input: unknown, hash: string): V48ShadowDay => {
  const document = Schema.decodeUnknownSync(historyDocument, strictParseOptions)(input)
  if (v48Hash(document) !== hash) throw new RangeError('Shadow history digest mismatch')
  return verified({ hash, document, tape: v48Tape(document.source) })
}

export const v48Priors = (history: readonly V48ShadowDay[], source: V48NativeSource) => {
  if (history.length > protocol.risk.lookback) throw new RangeError('Too many shadow sessions')
  const returns = history.map((day, i) => {
    const { tape, document } = day
    if (
      !verifiedDays.has(day) ||
      tape.session >= source.calendar.date ||
      tape.session <= (history[i - 1]?.tape.session ?? '') ||
      Date.parse(document.source.observedAt) >= Date.parse(source.calendar.regularOpenAt)
    )
      throw new RangeError('Expected distinct prior shadow sessions available before the open')
    return { session: tape.session, returns: document.returns }
  })
  return { returns, tapes: history.map((day) => day.tape), hashes: history.map((day) => day.hash) }
}

/** Settle only the unscaled reference trades, never Jev-selected positions or intraday P&L. */
export const settleV48ShadowDay = (input: unknown, history: readonly V48ShadowDay[]) =>
  Result.try({
    try: (): V48ShadowDay => {
      const source = Schema.decodeUnknownSync(V48NativeSourceSchema, strictParseOptions)(input)
      const tape = v48Tape(source)
      const opening = [...protocol.openingStocks, ...protocol.marketProfiles[0].benchmarks]
      const catchup = protocol.catchupGroups.flatMap((group) => [...group.followers, ...group.leaders])
      if (
        opening.some((symbol) => tape.one[symbol] === undefined) ||
        catchup.some((symbol) => tape.core[symbol] === undefined) ||
        tape.one['QQQ']?.some(Boolean) !== true ||
        tape.core['QQQ']?.some(Boolean) !== true
      )
        throw new RangeError('Incomplete daily shadow panels')
      const prior = v48Priors(history, source)
      const { shadow } = settleIntradaySession(tape, prior.tapes, prior.returns)
      const document = {
        protocolHash: identity.protocolHash,
        source,
        roundTripBps: protocol.risk.shadowRoundTripBps,
        returns: shadow.returns,
        priorHashes: prior.hashes,
      }
      return verified({ hash: v48Hash(document), document, tape })
    },
    catch: (cause) => v48Failure('Cannot settle the v48 shadow session', cause),
  })
