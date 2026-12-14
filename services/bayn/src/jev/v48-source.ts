import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
import {
  IsoDateSchema,
  PositiveFiniteSchema,
  Sha256Schema,
  SignalRowSymbolSchema,
  UtcInstantSchema,
  isUtcInstant,
  strictParseOptions,
} from '../schemas'
import { intradaySession, settleIntradaySession, type IntradayTape } from '../strategy/deterministic-intraday-core'
import { JevContractError } from './contract'
import { v48DeterministicCoreIdentity as identity, v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import {
  V48CorporateActionsSchema,
  resolveV48CorporateActionContinuity,
  validateV48SettledCorporateActions,
  verifyV48CorporateActionsHistoryLineage,
} from './v48-corporate-actions'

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
  corporateActions: Schema.NullOr(V48CorporateActionsSchema),
  previousClose: Schema.Record(SignalRowSymbolSchema, Schema.NullOr(PositiveFiniteSchema)),
  preOpen: Schema.optionalKey(panel),
  one: panel,
  five: panel,
})
export type V48NativeSource = typeof V48NativeSourceSchema.Type

export const v48Failure = (message: string, cause?: unknown) => new JevContractError({ message, cause })
export const v48Hash = (input: unknown) => Result.getOrThrow(canonicalHashV1Result(input))

const universe = new Set<string>(protocol.universe)
const openingSymbols = [...protocol.openingStocks, ...protocol.marketProfiles[0].benchmarks]
const catchupSymbols = protocol.catchupGroups.flatMap((group) => [...group.followers, ...group.leaders])
const isPositiveFinite = (value: number) => Number.isFinite(value) && value > 0

const checkDailyShadowPanels = (tape: IntradayTape) => {
  if (
    openingSymbols.some((symbol) => tape.one[symbol] === undefined) ||
    catchupSymbols.some((symbol) => tape.core[symbol] === undefined) ||
    tape.one['QQQ']?.some(Boolean) !== true ||
    tape.core['QQQ']?.some(Boolean) !== true
  )
    throw new RangeError('Incomplete daily shadow panels')
}

export const v48Tape = (source: V48NativeSource, decisionMinute?: number): IntradayTape => {
  const { calendar, previousClose, one, five } = source
  if (source.feed !== 'iex') throw new RangeError('Expected an IEX native source')
  const session = intradaySession(calendar)
  const open = Date.parse(calendar.regularOpenAt)
  const sessionOpen = Date.parse(calendar.sessionOpenAt)
  const observed = Date.parse(source.observedAt)
  const count = decisionMinute === undefined ? session.minutes : decisionMinute + 1
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > session.minutes ||
    !isUtcInstant(source.observedAt) ||
    !(observed >= open + count * 60_000)
  )
    throw new RangeError('Expected a completed regular-session prefix')
  if (
    !Object.entries(previousClose).every(
      ([name, close]) => universe.has(name) && (close === null || isPositiveFinite(close)),
    )
  )
    throw new RangeError('Unknown or invalid previous-close entry')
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
          !isUtcInstant(bar.barStartAt) ||
          !isUtcInstant(bar.receivedAt) ||
          Date.parse(bar.barStartAt) !== start ||
          !(received >= start + interval * 60_000 && received <= observed) ||
          !isPositiveFinite(bar.open) ||
          !isPositiveFinite(bar.high) ||
          !isPositiveFinite(bar.low) ||
          !isPositiveFinite(bar.close) ||
          !isPositiveFinite(bar.vwap) ||
          !isPositiveFinite(bar.volume) ||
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
  const tape = v48Tape(document.source)
  checkDailyShadowPanels(tape)
  validateV48SettledCorporateActions(document.source.corporateActions, tape.session, document.source.observedAt)
  // Opening sleeves require 14 prior sessions and catch-up sleeves require 40; warmup lanes cannot emit returns.
  if (
    (document.priorHashes.length < 14 && document.returns.some((value) => value !== 0)) ||
    (document.priorHashes.length < protocol.risk.lookback && (document.returns[0] !== 0 || document.returns[1] !== 0))
  )
    throw new RangeError('Shadow history warmup returns violate prior-only lookback')
  return verified({ hash, document, tape })
}

export const v48Priors = (history: readonly V48ShadowDay[], source: V48NativeSource) => {
  if (history.length > protocol.risk.lookback) throw new RangeError('Too many shadow sessions')
  const sourceOpen = Date.parse(source.calendar.regularOpenAt)
  if (!Number.isFinite(sourceOpen)) throw new RangeError('Invalid equity session open')
  const lineageCheck: {
    readonly session: string
    readonly observedAt: string
    readonly corporateActions: V48NativeSource['corporateActions']
    readonly eligibleFirstSession: string
  }[] = []
  const returns = history.map((day, i) => {
    const { tape, document } = day
    const dayObserved = Date.parse(document.source.observedAt)
    if (
      !verifiedDays.has(day) ||
      tape.session >= source.calendar.date ||
      tape.session <= (history[i - 1]?.tape.session ?? '') ||
      !(dayObserved < sourceOpen)
    )
      throw new RangeError('Expected distinct prior shadow sessions available before the open')
    const dayOpen = Date.parse(document.source.calendar.regularOpenAt)
    const eligible: string[] = []
    let eligibleFirstSession = tape.session
    const forbidden = new Set<string>()
    for (let j = 0; j < history.length; j++) {
      const other = history[j]!
      if (j < i && Date.parse(other.document.source.observedAt) < dayOpen) {
        if (eligible.length === 0) eligibleFirstSession = other.tape.session
        eligible.push(other.hash)
      } else forbidden.add(other.hash)
    }
    const { priorHashes } = document
    if (
      priorHashes.some((hash) => forbidden.has(hash)) ||
      priorHashes.length < eligible.length ||
      eligible.some((hash, offset) => priorHashes[priorHashes.length - eligible.length + offset] !== hash)
    )
      throw new RangeError('Inconsistent or noncausal shadow history lineage')
    lineageCheck.push({
      session: tape.session,
      observedAt: document.source.observedAt,
      corporateActions: document.source.corporateActions,
      eligibleFirstSession,
    })
    return { session: tape.session, returns: document.returns }
  })
  verifyV48CorporateActionsHistoryLineage(lineageCheck)
  return { returns, tapes: history.map((day) => day.tape), hashes: history.map((day) => day.hash) }
}

/** Settle only the unscaled reference trades, never Jev-selected positions or intraday P&L. */
export const settleV48ShadowDay = (input: unknown, history: readonly V48ShadowDay[]) =>
  Result.try({
    try: (): V48ShadowDay => {
      const source = Schema.decodeUnknownSync(V48NativeSourceSchema, strictParseOptions)(input)
      const tape = v48Tape(source)
      checkDailyShadowPanels(tape)
      const prior = v48Priors(history, source)
      const continuity = resolveV48CorporateActionContinuity(
        source,
        history.map((day) => ({
          session: day.tape.session,
          observedAt: day.document.source.observedAt,
          corporateActions: day.document.source.corporateActions,
        })),
      )
      if (continuity.status !== 'verified')
        throw new RangeError(`Unverified v48 corporate-action continuity: ${continuity.receipt.reason}`)
      const adjusted = continuity.adjust(tape, prior.tapes)
      const { shadow } = settleIntradaySession(adjusted.today, adjusted.prior, prior.returns)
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
