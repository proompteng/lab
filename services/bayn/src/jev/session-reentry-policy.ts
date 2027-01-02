import { Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps, type CryptoTakerFeeBps } from '../broker/crypto-fees'
import { compareCodePoint } from '../compare'
import { type Fill, type Order, OrderSide, OrderStatus, type Position } from '../execution/contracts'
import type { ExecutionModel } from '../execution-model-contract'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import {
  isIsoDate,
  isUtcSourceTimestamp,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  SignedMicrosSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
} from '../schemas'
import { sessionFeeBounds, type SessionEquityFee, type SessionFeeLeg } from './session-reentry-fees'
import { intradayExecutionModel } from '../strategy/intraday-market'
import { accountTradingDate, newYorkDateFromEpochMillis, parseUtcMillis } from '../time'
import { roundUnsignedHalfUp } from '../unsigned-round-half-up'
import { isJevProtocolV62OrNewer } from './protocol-features'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'

export type SessionReentryFeeModel = Pick<ExecutionModel, 'fees'>

export interface SessionFill extends Fill {
  readonly availableAt?: string
}

export interface SessionReentrySourceOptions extends Partial<SessionReentryHistory> {
  readonly sessionFills?: readonly SessionFill[]
  readonly sessionPriorFills?: readonly SessionFill[]
  readonly sessionEquityFees?: readonly SessionEquityFee[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
}

export const pickSessionReentrySourceOptions = (source?: SessionReentrySourceOptions): SessionReentrySourceOptions => ({
  ...(source?.sessionEquityFees === undefined ? {} : { sessionEquityFees: source.sessionEquityFees }),
  ...(source?.sessionFills === undefined ? {} : { sessionFills: source.sessionFills }),
  ...(source?.sessionPriorFills === undefined ? {} : { sessionPriorFills: source.sessionPriorFills }),
  ...(source?.sessionIncompleteSymbols === undefined
    ? {}
    : { sessionIncompleteSymbols: source.sessionIncompleteSymbols }),
  ...(source?.sessionClosedRoundTrips === undefined ? {} : { sessionClosedRoundTrips: source.sessionClosedRoundTrips }),
  ...(source?.sessionClosedRoundTripsError === undefined
    ? {}
    : { sessionClosedRoundTripsError: source.sessionClosedRoundTripsError }),
})

export type SessionReentryBrokerOrder = Pick<Order, 'brokerOrderId' | 'filledQuantityAtoms'> &
  Partial<Pick<Order, 'accountId' | 'status' | 'symbol' | 'side'>>

export type SessionReentryExpectedPosition = Pick<Position, 'symbol' | 'quantityAtoms'>

export const SESSION_REENTRY_POLICY_SCHEMA_VERSION = 'bayn.jev-session-reentry-policy.v1' as const

export type SessionReentrySide = 'LONG' | 'SHORT'

export type SessionReentryRejectionReason =
  | 'MAX_SYMBOL_ROUND_TRIPS_REACHED'
  | 'INCOMPLETE_POSITION_HISTORY'
  | 'PRIOR_CLOSE_NON_POSITIVE'
  | 'OPPOSITE_SIDE_REENTRY_BLOCKED'
  | 'NON_CAUSAL_PRIOR_CLOSE'
  | 'INVALID_REENTRY_INPUT'

export interface SessionReentryError {
  readonly _tag: 'SessionReentryError'
  readonly message: string
}

export const SessionReentryPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(SESSION_REENTRY_POLICY_SCHEMA_VERSION),
  maxClosedRoundTripsPerSymbol: PositiveIntegerSchema,
  requirePriorCloseNetPositive: Schema.Boolean,
  requireSameSideAfterClose: Schema.Boolean,
  ignoreZeroFillTerminalOrders: Schema.Literal(true),
})
export type SessionReentryPolicy = typeof SessionReentryPolicySchema.Type

/**
 * Empirically verified post-exit reentry policy (`POST_WIN_SAME_ONLY_AND_MAX_2`):
 * after a symbol closes a flat-to-flat round trip in the current ET session, admit
 * a subsequent entry on that symbol only when:
 * 1. fewer than 2 round trips have closed on that symbol in the session,
 * 2. the most recent closed round trip was strictly net-profitable (`> 0n` micros), and
 * 3. the new entry is on the same side as that most recent closed round trip.
 *
 * Zero-fill canceled/expired orders never open or close a round trip; partial fills
 * accumulate until signed position returns strictly to `0n`.
 */
export const defaultSessionReentryPolicy: SessionReentryPolicy = Object.freeze({
  schemaVersion: SESSION_REENTRY_POLICY_SCHEMA_VERSION,
  maxClosedRoundTripsPerSymbol: 2,
  requirePriorCloseNetPositive: true,
  requireSameSideAfterClose: true,
  ignoreZeroFillTerminalOrders: true,
})

const computedPolicyHash = canonicalHashV1Result(defaultSessionReentryPolicy)
if (Result.isFailure(computedPolicyHash)) {
  throw new Error('Failed to compute canonical session reentry policy hash')
}
export const defaultSessionReentryPolicyHash: string = computedPolicyHash.success

export const SessionClosedRoundTripSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  netPnlMicros: SignedMicrosSchema,
  closedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  closedMinute: Schema.optionalKey(NonNegativeIntegerSchema),
})
export type SessionClosedRoundTrip = typeof SessionClosedRoundTripSchema.Type

export const isXenonSessionReentryGateProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean =>
  isPaperXenonV60OrNewerProtocol(protocol) || (protocol !== undefined && isJevProtocolV62OrNewer(protocol))

export const compareSessionClosedRoundTrips = (left: SessionClosedRoundTrip, right: SessionClosedRoundTrip): number => {
  const bySymbol = compareCodePoint(left.symbol, right.symbol)
  if (bySymbol !== 0) return bySymbol
  if (left.closedAt !== undefined && right.closedAt !== undefined) {
    const byTime = compareIntradayInstants(left.closedAt, right.closedAt)
    if (byTime !== 0) return byTime
  } else if (left.closedAt !== undefined || right.closedAt !== undefined) {
    return left.closedAt !== undefined ? -1 : 1
  }
  if (left.closedMinute !== undefined && right.closedMinute !== undefined) {
    if (left.closedMinute !== right.closedMinute) return left.closedMinute - right.closedMinute
  } else if (left.closedMinute !== undefined || right.closedMinute !== undefined) {
    return left.closedMinute !== undefined ? -1 : 1
  }
  const bySide = compareCodePoint(left.side, right.side)
  if (bySide !== 0) return bySide
  return compareCodePoint(left.netPnlMicros, right.netPnlMicros)
}

export const canonicalizeSessionClosedRoundTrips = (
  trips: readonly SessionClosedRoundTrip[],
): readonly SessionClosedRoundTrip[] => trips.toSorted(compareSessionClosedRoundTrips)

const isCanonicalClosedRoundTrips = (trips: readonly SessionClosedRoundTrip[]): boolean => {
  for (let index = 1; index < trips.length; index += 1) {
    const previous = trips[index - 1]
    const current = trips[index]
    if (previous === undefined || current === undefined) return false
    if (compareSessionClosedRoundTrips(previous, current) > 0) return false
  }
  return true
}

export const SessionClosedRoundTripsSchema = Schema.Array(SessionClosedRoundTripSchema).check(
  Schema.makeFilter(isCanonicalClosedRoundTrips, {
    expected: 'canonically sorted session closed round trips',
  }),
)

export const SessionReentryHistorySchema = Schema.Struct({
  sessionClosedRoundTrips: SessionClosedRoundTripsSchema,
  sessionIncompleteSymbols: Schema.Array(SymbolSchema).check(
    Schema.makeFilter((symbols) => symbols.every((symbol, i) => i === 0 || symbol > symbols[i - 1]!), {
      expected: 'unique sorted symbols with unresolved fills',
    }),
  ),
})
export type SessionReentryHistory = typeof SessionReentryHistorySchema.Type

export interface SessionReentryGateDecision {
  readonly admitted: boolean
  readonly reason: SessionReentryRejectionReason | null
  readonly closedRoundTripCount: number
  readonly lastClosedSide: SessionReentrySide | null
  readonly lastClosedNetPnlMicros: string | null
}

const CASH_DENOMINATOR = quantityScale * 1_000n
const SIGNED_INT_PATTERN = /^-?(?:0|[1-9][0-9]*)$/
const UNSIGNED_INT_PATTERN = /^(?:0|[1-9][0-9]*)$/

const parseBigIntStrict = (value: string): bigint | null => {
  if (!SIGNED_INT_PATTERN.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

const parseUnsignedBigIntStrict = (value: string): bigint | null => {
  if (!UNSIGNED_INT_PATTERN.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

const parseCausalInstant = (value: string): { readonly millis: number; readonly tradingDate: string } | null => {
  if (!isUtcSourceTimestamp(value)) return null
  const millis = parseUtcMillis(value)
  if (millis === undefined) return null
  return { millis, tradingDate: newYorkDateFromEpochMillis(millis) }
}

const compareFillsCanonical = (left: Fill, right: Fill): number => {
  const byTime = compareIntradayInstants(left.occurredAt, right.occurredAt)
  return byTime !== 0 ? byTime : compareCodePoint(left.fillId, right.fillId)
}

const fail = (message: string): Result.Result<never, SessionReentryError> =>
  Result.fail({ _tag: 'SessionReentryError', message })

/**
 * Returns true when any broker order records a positive (or unparseable) filled quantity
 * or a filled/partially-filled status, so live V60 entry compilation fails closed rather
 * than treating unloaded `sessionFills` as empty.
 */
export const hasPositiveFilledBrokerOrders = (
  orders: readonly (Pick<Order, 'filledQuantityAtoms'> & { readonly status?: OrderStatus })[] | undefined,
): boolean => {
  if (orders === undefined) return false
  for (const order of orders) {
    if (order.status === OrderStatus.Filled || order.status === OrderStatus.PartiallyFilled) return true
    const filled = parseUnsignedBigIntStrict(order.filledQuantityAtoms)
    if (filled === null || filled > 0n) return true
  }
  return false
}

const validateBrokerOrders = (
  orders: readonly SessionReentryBrokerOrder[] | undefined,
  accountId: string | undefined,
) =>
  Result.gen(function* () {
    const byId = new Map<string, { order: SessionReentryBrokerOrder; filled: bigint }>()
    for (const order of orders ?? []) {
      if (accountId !== undefined && order.accountId !== undefined && order.accountId !== accountId) continue
      if (order.brokerOrderId.trim().length === 0 || byId.has(order.brokerOrderId)) {
        return yield* fail('Missing or duplicate broker order ID in session history')
      }
      const filled = parseUnsignedBigIntStrict(order.filledQuantityAtoms)
      if (filled === null) {
        return yield* fail(`Invalid filledQuantityAtoms for broker order: ${order.brokerOrderId}`)
      }
      if ((order.status === OrderStatus.Filled || order.status === OrderStatus.PartiallyFilled) && filled === 0n) {
        return yield* fail(`Stale terminal order status with zero filled quantity: ${order.brokerOrderId}`)
      }
      byId.set(order.brokerOrderId, { order, filled })
    }
    return byId
  })

interface PricedSessionFill {
  readonly fill: SessionFill
  readonly tradingDate: string
  readonly feeLeg: SessionFeeLeg
}

interface SessionFills {
  readonly sessionFills: readonly SessionFill[]
  readonly sessionPriorFills: readonly SessionFill[]
}

interface PreparedHistory {
  readonly sessionDate: string
  readonly accountId: string
  readonly asOf: string
  readonly entries: readonly PricedSessionFill[]
  readonly source: SessionFills
}

// Only frozen projections created here can populate the cache. A corrected
// accounting history has a new identity, even when the fill IDs are unchanged.
const snapshots = new WeakMap<readonly SessionFill[], PreparedHistory | null>()
const partitions = new WeakMap<readonly SessionFill[], PreparedHistory>()

export const projectSessionFills = (
  rows: readonly { readonly fill: Fill; readonly sourceTimestamp: string; readonly availableAt: string }[],
): readonly SessionFill[] => {
  const fills = Object.freeze(
    rows.map(({ fill, sourceTimestamp, availableAt }) =>
      Object.freeze({ ...fill, occurredAt: sourceTimestamp, availableAt }),
    ),
  )
  snapshots.set(fills, null)
  return fills
}

interface SessionFillCut {
  readonly fills: readonly SessionFill[]
  readonly sessionDate: string
  readonly accountId?: string
  readonly asOf?: string
  readonly asOfInclusive?: boolean
}

// A complete cut remains complete at later instants of the same account day.
// Inclusive and exclusive cuts can differ at exactly the last fill's source time.
// Broker orders, positions and fee postings are independent of this projection.
const preparedAtCut = (input: SessionFillCut, prior?: readonly SessionFill[]): PreparedHistory | undefined => {
  const saved = prior === undefined ? snapshots.get(input.fills) : partitions.get(input.fills)
  if (saved == null || (prior !== undefined && prior !== saved.source.sessionPriorFills)) return undefined
  if (saved.accountId !== input.accountId || saved.sessionDate !== input.sessionDate) return undefined
  if (input.asOf === undefined || compareIntradayInstants(input.asOf, saved.asOf) < 0) return undefined
  const last = saved.entries.at(-1)
  if (
    input.asOfInclusive !== true &&
    last !== undefined &&
    compareIntradayInstants(last.fill.occurredAt, input.asOf) >= 0
  )
    return undefined
  return saved
}

const extractValidatedFills = (
  input: SessionFillCut,
  priorSessionFills?: readonly SessionFill[],
): Result.Result<readonly PricedSessionFill[], SessionReentryError> => {
  if (!isIsoDate(input.sessionDate)) {
    return fail(`Invalid sessionDate for session fill extraction: ${input.sessionDate}`)
  }
  if (input.accountId !== undefined && input.accountId.trim().length === 0) {
    return fail('Invalid empty accountId for session fill extraction')
  }
  if (input.asOf !== undefined) {
    const parsedAsOf = parseCausalInstant(input.asOf)
    if (parsedAsOf === null) {
      return fail(`Invalid asOf UTC timestamp for session fill extraction: ${input.asOf}`)
    }
    if (parsedAsOf.tradingDate !== input.sessionDate) {
      return fail(`asOf timestamp ${input.asOf} is outside session ${input.sessionDate}`)
    }
  }

  const prepared = preparedAtCut(input, priorSessionFills)
  if (prepared !== undefined) return Result.succeed(prepared.entries)

  const seenFillIds = new Set<string>()
  let seenSessionAccountId: string | undefined
  const selected: PricedSessionFill[] = []
  // ET midnight falls on a UTC hour boundary. Share the timezone conversion within this scan only.
  const dateByHour = new Map<string, string>()

  const fills =
    priorSessionFills === undefined || priorSessionFills.length === 0
      ? input.fills
      : [...priorSessionFills, ...input.fills]
  for (const fill of fills) {
    if (fill.accountId.trim().length === 0) return fail('Missing accountId for session fill')
    if (input.accountId !== undefined && fill.accountId !== input.accountId) continue
    if (!isUtcSourceTimestamp(fill.occurredAt))
      return fail(`Invalid occurredAt UTC timestamp for fillId: ${fill.fillId}`)
    const hour = fill.occurredAt.slice(0, 13)
    let tradingDate = dateByHour.get(hour)
    if (tradingDate === undefined) {
      tradingDate = accountTradingDate(fill.occurredAt)
      dateByHour.set(hour, tradingDate)
    }
    if (tradingDate > input.sessionDate) continue
    if (input.asOf !== undefined && tradingDate === input.sessionDate) {
      const cmp = compareIntradayInstants(fill.occurredAt, input.asOf)
      if (input.asOfInclusive === true ? cmp > 0 : cmp >= 0) continue
    }
    if (fill.availableAt !== undefined) {
      if (!isUtcSourceTimestamp(fill.availableAt)) return fail('Invalid fill availability timestamp')
      if (input.asOf !== undefined && compareIntradayInstants(fill.availableAt, input.asOf) > 0) continue
    }
    if (fill.fillId.trim().length === 0) return fail('Missing fillId in session fill extraction')
    if (fill.brokerOrderId.trim().length === 0) return fail(`Missing brokerOrderId for fillId: ${fill.fillId}`)
    const qty = parseUnsignedBigIntStrict(fill.quantityAtoms)
    const price = parseUnsignedBigIntStrict(fill.priceAtoms)
    const fee = parseUnsignedBigIntStrict(fill.feeMicros)
    if (qty === null || price === null || fee === null || price <= 0n) {
      return fail(`Invalid fill numeric fields for fillId: ${fill.fillId}`)
    }
    if (qty === 0n) continue
    if (seenFillIds.has(fill.fillId)) return fail(`Duplicate fillId in session round-trip derivation: ${fill.fillId}`)
    seenFillIds.add(fill.fillId)
    if (seenSessionAccountId === undefined) seenSessionAccountId = fill.accountId
    else if (fill.accountId !== seenSessionAccountId) {
      return fail(`Mixed accountIds in session fills without explicit accountId: ${fill.fillId}`)
    }

    const notional = roundUnsignedHalfUp(qty * price, CASH_DENOMINATOR)
    if (Result.isFailure(notional)) return fail(`Missing or zero fill proceeds for fillId: ${fill.fillId}`)
    selected.push({
      fill,
      tradingDate,
      feeLeg: {
        tradingDate,
        brokerOrderId: fill.brokerOrderId,
        symbol: fill.symbol,
        side: fill.side === OrderSide.Buy ? 'buy' : 'sell',
        quantityAtoms: qty,
        notionalMicros: notional.success,
        explicitFeeMicros: fee,
      },
    })
  }

  selected.sort((left, right) => compareFillsCanonical(left.fill, right.fill))
  return Result.succeed(selected)
}

// Keep yesterday's executions for cumulative order quantities and daily fee attribution.
// Only a return to flat today contributes to today's closed-trip count.
export const extractSessionReentryFills = (input: SessionFillCut) =>
  extractValidatedFills(input).pipe(
    Result.map((entries): SessionFills => {
      const saved = snapshots.get(input.fills)
      if (saved?.entries === entries) return saved.source
      const sessionFills: SessionFill[] = []
      const sessionPriorFills: SessionFill[] = []
      for (const { fill, tradingDate } of entries) {
        if (tradingDate === input.sessionDate) sessionFills.push(fill)
        else sessionPriorFills.push(fill)
      }
      if (
        saved === undefined ||
        entries.length !== input.fills.length ||
        input.accountId === undefined ||
        input.asOf === undefined
      )
        return { sessionFills, sessionPriorFills }
      const source = Object.freeze({
        sessionFills: Object.freeze(sessionFills),
        sessionPriorFills: Object.freeze(sessionPriorFills),
      })
      const prepared = { source, entries, asOf: input.asOf, accountId: input.accountId, sessionDate: input.sessionDate }
      snapshots.set(input.fills, prepared)
      partitions.set(sessionFills, prepared)
      return source
    }),
  )

// A flat balance after a complete prior instant settles inventory regardless of execution
// order within it. Keep that activity in the order and fee checks, not today's lot replay.
const firstUnsettledFill = (fills: readonly PricedSessionFill[], sessionDate: string): number => {
  let balance = 0n
  let start = 0
  for (let i = 0; i < fills.length; i++) {
    const { fill, tradingDate, feeLeg } = fills[i]!
    if (tradingDate === sessionDate) break
    balance += fill.side === OrderSide.Buy ? feeLeg.quantityAtoms : -feeLeg.quantityAtoms
    const next = fills[i + 1]
    if (balance === 0n && (next === undefined || compareIntradayInstants(fill.occurredAt, next.fill.occurredAt) !== 0))
      start = i + 1
  }
  return start
}

const deriveSessionReentryHistory = (input: {
  readonly fills: readonly SessionFill[]
  readonly priorSessionFills?: readonly SessionFill[]
  readonly sessionEquityFees?: readonly SessionEquityFee[]
  readonly expectedPositions?: readonly SessionReentryExpectedPosition[]
  readonly requireCompletePositionCoverage?: boolean
  readonly brokerOrders?: readonly SessionReentryBrokerOrder[]
  readonly sessionDate: string
  readonly accountId?: string
  readonly asOf?: string
  readonly asOfInclusive?: boolean
  readonly feeModel?: SessionReentryFeeModel
  readonly cryptoTakerFeeBps?: CryptoTakerFeeBps
}): Result.Result<SessionReentryHistory, SessionReentryError> => {
  const feeModel = input.feeModel ?? intradayExecutionModel
  const takerFeeBps = input.cryptoTakerFeeBps ?? cryptoMaximumTakerFeeBps
  const orders = validateBrokerOrders(input.brokerOrders, input.accountId)
  if (Result.isFailure(orders)) return Result.fail(orders.failure)

  const extracted = extractValidatedFills(input, input.priorSessionFills)
  if (Result.isFailure(extracted)) return Result.fail(extracted.failure)

  const priced = extracted.success
  const incomplete = new Set<string>()
  const replayedQtyByOrder = new Map<string, bigint>()
  for (const { fill, feeLeg } of priced) {
    if (feeLeg.notionalMicros <= 0n) return fail(`Missing or zero fill proceeds for fillId: ${fill.fillId}`)
    const order = orders.success.get(fill.brokerOrderId)?.order
    if (order === undefined) continue
    if (
      (order.symbol !== undefined && order.symbol !== fill.symbol) ||
      (order.side !== undefined && order.side !== fill.side)
    ) {
      incomplete.add(order.symbol ?? fill.symbol)
      incomplete.add(fill.symbol)
    }
    replayedQtyByOrder.set(
      fill.brokerOrderId,
      (replayedQtyByOrder.get(fill.brokerOrderId) ?? 0n) + feeLeg.quantityAtoms,
    )
  }
  const fillsBySymbol = Map.groupBy(priced, ({ fill }) => fill.symbol)
  const bounds = sessionFeeBounds(
    priced.map(({ feeLeg }) => feeLeg),
    input.sessionEquityFees ?? [],
    input.accountId ?? priced[0]?.fill.accountId,
    input.asOf,
    feeModel,
    takerFeeBps,
  )
  if (Result.isFailure(bounds)) return Result.fail(bounds.failure)
  // An equal omission on both legs preserves a flat broker position. Check each order, not just net inventory.
  for (const [id, { order, filled }] of orders.success) {
    const quantity = replayedQtyByOrder.get(id) ?? 0n
    if (quantity > filled) return fail(`Causal fill quantity exceeds broker order filledQuantityAtoms for ${id}`)
    if (quantity < filled) {
      if (order.symbol === undefined) return fail(`Incomplete executions for unscoped order: ${id}`)
      incomplete.add(order.symbol)
    }
  }

  const closedTrips: SessionClosedRoundTrip[] = []
  const derivedPositionBySymbol = new Map<string, bigint>()
  const orderedSymbols = [...fillsBySymbol.keys()].toSorted(compareCodePoint)

  for (const symbol of orderedSymbols) {
    const symbolFills = fillsBySymbol.get(symbol)!
    // Legacy crypto inventory can settle via a coin debit, not a FILL. Do not infer a carried
    // position from that ledger when verifying the equity-only V60 session.
    if (instrumentMarket(symbol) === MarketKind.Crypto && symbolFills.at(-1)?.tradingDate !== input.sessionDate)
      continue
    let previous: SessionFill | undefined
    let positionAtoms = 0n
    let openingSide: SessionReentrySide | null = null
    let grossCashMicros = 0n
    let roundTripLegs: SessionFeeLeg[] = []

    for (let i = firstUnsettledFill(symbolFills, input.sessionDate); i < symbolFills.length; i++) {
      const { fill, tradingDate, feeLeg } = symbolFills[i]!
      if (
        previous !== undefined &&
        previous.side !== fill.side &&
        compareIntradayInstants(previous.occurredAt, fill.occurredAt) === 0
      ) {
        return fail(`Ambiguous same-instant opposite-side fills for ${symbol} at ${fill.occurredAt}`)
      }
      previous = fill
      const isBuy = fill.side === OrderSide.Buy
      const signedQty = isBuy ? feeLeg.quantityAtoms : -feeLeg.quantityAtoms
      const signedGrossCash = isBuy ? -feeLeg.notionalMicros : feeLeg.notionalMicros

      if (positionAtoms === 0n) {
        openingSide = isBuy ? 'LONG' : 'SHORT'
        positionAtoms = signedQty
        grossCashMicros = signedGrossCash
        roundTripLegs = [feeLeg]
        continue
      }

      const nextPosition = positionAtoms + signedQty
      if ((positionAtoms > 0n && nextPosition < 0n) || (positionAtoms < 0n && nextPosition > 0n)) {
        return fail(`Fill flips position across zero for ${symbol} at fillId: ${fill.fillId}`)
      }

      positionAtoms = nextPosition
      grossCashMicros += signedGrossCash
      roundTripLegs.push(feeLeg)

      if (positionAtoms === 0n) {
        if (openingSide === null) {
          return fail(`Missing opening side when closing position for ${symbol}`)
        }
        if (tradingDate === input.sessionDate) {
          const fees = bounds.success(roundTripLegs)
          if (Result.isFailure(fees)) return Result.fail(fees.failure)
          const net = grossCashMicros - fees.success.total
          if (net > 0n && net <= fees.success.unresolved) incomplete.add(symbol)
          closedTrips.push({
            symbol,
            side: openingSide,
            netPnlMicros: net.toString(),
            closedAt: fill.occurredAt,
          })
        }
        openingSide = null
        grossCashMicros = 0n
        roundTripLegs = []
      }
    }
    derivedPositionBySymbol.set(symbol, positionAtoms)
    if (positionAtoms !== 0n) incomplete.add(symbol)
  }

  if (input.expectedPositions !== undefined) {
    const expectedBySymbol = new Map<string, bigint>()
    for (const position of input.expectedPositions) {
      const qty = parseBigIntStrict(position.quantityAtoms)
      if (qty === null) {
        return fail(`Invalid expected position quantityAtoms for ${position.symbol}`)
      }
      expectedBySymbol.set(position.symbol, (expectedBySymbol.get(position.symbol) ?? 0n) + qty)
    }
    const allSymbols =
      input.requireCompletePositionCoverage === true
        ? new Set<string>([...derivedPositionBySymbol.keys(), ...expectedBySymbol.keys()])
        : new Set<string>(derivedPositionBySymbol.keys())
    for (const symbol of [...allSymbols].toSorted(compareCodePoint)) {
      const derived = derivedPositionBySymbol.get(symbol) ?? 0n
      const expected = expectedBySymbol.get(symbol) ?? 0n
      if (derived !== expected) {
        return fail(`Reconciled position for ${symbol} (${expected}) disagrees with causal session fills (${derived})`)
      }
    }
  }

  return Result.succeed({
    sessionClosedRoundTrips: closedTrips,
    sessionIncompleteSymbols: [...incomplete].sort(compareCodePoint),
  })
}

export const deriveSessionClosedRoundTrips = (input: Parameters<typeof deriveSessionReentryHistory>[0]) =>
  deriveSessionReentryHistory(input).pipe(Result.map((history) => history.sessionClosedRoundTrips))

export const resolveCausalSessionReentry = (
  input: SessionReentrySourceOptions & {
    readonly sessionDate: string
    readonly accountId?: string
    readonly cutoffAt?: string
    readonly cutoffInclusive?: boolean
    readonly cutoffMinute?: number
    readonly requireSource?: boolean
    readonly expectedPositions?: readonly SessionReentryExpectedPosition[]
    readonly requireCompletePositionCoverage?: boolean
    readonly brokerOrders?: readonly SessionReentryBrokerOrder[]
    readonly feeModel?: SessionReentryFeeModel
    readonly cryptoTakerFeeBps?: CryptoTakerFeeBps
  },
): Result.Result<SessionReentryHistory, SessionReentryError> => {
  if (!isIsoDate(input.sessionDate)) {
    return fail(`Invalid sessionDate for session round-trip resolution: ${input.sessionDate}`)
  }
  if (input.cutoffAt !== undefined) {
    const parsedCutoff = parseCausalInstant(input.cutoffAt)
    if (parsedCutoff === null) {
      return fail(`Invalid cutoffAt UTC timestamp for session round-trip resolution: ${input.cutoffAt}`)
    }
    if (parsedCutoff.tradingDate !== input.sessionDate) {
      return fail(`cutoffAt timestamp ${input.cutoffAt} is outside session ${input.sessionDate}`)
    }
  }
  if (input.cutoffMinute !== undefined && (!Number.isInteger(input.cutoffMinute) || input.cutoffMinute < 0)) {
    return fail(`Invalid cutoffMinute for session round-trip resolution: ${input.cutoffMinute}`)
  }
  if (input.sessionClosedRoundTripsError !== undefined) {
    return Result.fail(input.sessionClosedRoundTripsError)
  }
  if (input.sessionFills !== undefined || input.sessionPriorFills !== undefined) {
    if (input.sessionFills === undefined) {
      return fail(`Missing same-session fills alongside carry fills for ${input.sessionDate}`)
    }
    return deriveSessionReentryHistory({
      fills: input.sessionFills,
      ...(input.sessionEquityFees === undefined ? {} : { sessionEquityFees: input.sessionEquityFees }),
      sessionDate: input.sessionDate,
      ...(input.sessionPriorFills === undefined ? {} : { priorSessionFills: input.sessionPriorFills }),
      ...(input.expectedPositions === undefined ? {} : { expectedPositions: input.expectedPositions }),
      ...(input.requireCompletePositionCoverage === undefined
        ? {}
        : { requireCompletePositionCoverage: input.requireCompletePositionCoverage }),
      ...(input.brokerOrders === undefined ? {} : { brokerOrders: input.brokerOrders }),
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.cutoffAt === undefined ? {} : { asOf: input.cutoffAt }),
      ...(input.cutoffInclusive === undefined ? {} : { asOfInclusive: input.cutoffInclusive }),
      ...(input.feeModel === undefined ? {} : { feeModel: input.feeModel }),
      ...(input.cryptoTakerFeeBps === undefined ? {} : { cryptoTakerFeeBps: input.cryptoTakerFeeBps }),
    })
  }
  const orders = validateBrokerOrders(input.brokerOrders, input.accountId)
  if (Result.isFailure(orders)) return Result.fail(orders.failure)
  if (input.requireSource === true) return fail(`Missing causal session history for ${input.sessionDate}`)
  if (input.sessionClosedRoundTrips !== undefined) {
    const clockKindBySymbol = new Map<string, 'at' | 'minute'>()
    for (const trip of input.sessionClosedRoundTrips) {
      if (parseBigIntStrict(trip.netPnlMicros) === null) {
        return fail(`Invalid netPnlMicros in session closed round trip for ${trip.symbol}`)
      }
      const hasClosedAt = trip.closedAt !== undefined
      const hasClosedMinute = trip.closedMinute !== undefined
      if (hasClosedAt) {
        const parsedClosed = parseCausalInstant(trip.closedAt!)
        if (parsedClosed === null) {
          return fail(`Invalid closedAt UTC timestamp in session closed round trip for ${trip.symbol}`)
        }
        if (parsedClosed.tradingDate !== input.sessionDate) {
          return fail(`Session closed round trip for ${trip.symbol} is outside session ${input.sessionDate}`)
        }
        if (input.cutoffAt !== undefined) {
          const cmp = compareIntradayInstants(trip.closedAt!, input.cutoffAt)
          if (input.cutoffInclusive === true ? cmp > 0 : cmp >= 0) {
            return fail(`Non-causal session closed round trip for ${trip.symbol} at ${trip.closedAt}`)
          }
        }
      }
      if (hasClosedMinute) {
        if (!Number.isInteger(trip.closedMinute) || trip.closedMinute! < 0) {
          return fail(`Invalid closedMinute in session closed round trip for ${trip.symbol}`)
        }
        if (input.cutoffMinute !== undefined && trip.closedMinute! > input.cutoffMinute) {
          return fail(`Non-causal session closed round trip for ${trip.symbol} at minute ${trip.closedMinute}`)
        }
      }
      if (input.cutoffAt !== undefined && input.cutoffMinute === undefined && !hasClosedAt) {
        return fail(`Missing closedAt timestamp in session closed round trip for ${trip.symbol}`)
      }
      if (input.cutoffMinute !== undefined && input.cutoffAt === undefined && !hasClosedMinute) {
        return fail(`Missing closedMinute in session closed round trip for ${trip.symbol}`)
      }
      if ((input.cutoffAt !== undefined || input.cutoffMinute !== undefined) && !hasClosedAt && !hasClosedMinute) {
        return fail(`Missing causal close timestamp in session closed round trip for ${trip.symbol}`)
      }
      if (hasClosedAt || hasClosedMinute) {
        const clockKind: 'at' | 'minute' = hasClosedAt ? 'at' : 'minute'
        const priorKind = clockKindBySymbol.get(trip.symbol)
        if (priorKind !== undefined && priorKind !== clockKind) {
          return fail(`Mixed closedAt and closedMinute timestamps for ${trip.symbol}`)
        }
        clockKindBySymbol.set(trip.symbol, clockKind)
      }
    }
    return Result.succeed({
      sessionClosedRoundTrips: canonicalizeSessionClosedRoundTrips(input.sessionClosedRoundTrips),
      sessionIncompleteSymbols: input.sessionIncompleteSymbols ?? [],
    })
  }
  return Result.succeed({ sessionClosedRoundTrips: [], sessionIncompleteSymbols: input.sessionIncompleteSymbols ?? [] })
}

const rejectDecision = (
  reason: SessionReentryRejectionReason,
  closedRoundTripCount: number,
  lastClosedSide: SessionReentrySide | null,
  lastClosedNetPnlMicros: string | null,
): SessionReentryGateDecision => ({
  admitted: false,
  reason,
  closedRoundTripCount,
  lastClosedSide,
  lastClosedNetPnlMicros,
})

/**
 * Pure, fail-closed gate evaluating whether a new entry on `(symbol, side)` is admitted
 * given prior closed round trips in the current session.
 *
 * When `evaluatedAt` is supplied, every prior close for `symbol` must satisfy
 * `closedAt < evaluatedAt`. When `evaluatedMinute` is supplied, every prior close for
 * `symbol` must satisfy `closedMinute <= evaluatedMinute` (in Xenon bar replay, exits
 * at minute `m` settle before new entries at minute `m`).
 */
export const evaluateSessionReentryGate = (input: {
  readonly symbol: string
  readonly side: SessionReentrySide
  readonly evaluatedAt?: string
  readonly allowEqualEvaluatedAt?: boolean
  readonly evaluatedMinute?: number
  readonly closedRoundTrips: readonly SessionClosedRoundTrip[]
  readonly policy?: SessionReentryPolicy
}): SessionReentryGateDecision => {
  const policy = input.policy ?? defaultSessionReentryPolicy
  if (!Number.isInteger(policy.maxClosedRoundTripsPerSymbol) || policy.maxClosedRoundTripsPerSymbol < 1) {
    return rejectDecision('INVALID_REENTRY_INPUT', 0, null, null)
  }
  if (input.evaluatedAt !== undefined && parseCausalInstant(input.evaluatedAt) === null) {
    return rejectDecision('INVALID_REENTRY_INPUT', 0, null, null)
  }
  if (input.evaluatedMinute !== undefined && (!Number.isInteger(input.evaluatedMinute) || input.evaluatedMinute < 0)) {
    return rejectDecision('INVALID_REENTRY_INPUT', 0, null, null)
  }

  const symbolTrips = input.closedRoundTrips.filter((trip) => trip.symbol === input.symbol)

  for (const trip of symbolTrips) {
    if (parseBigIntStrict(trip.netPnlMicros) === null) {
      return rejectDecision('INVALID_REENTRY_INPUT', symbolTrips.length, null, null)
    }
    if (trip.closedAt !== undefined && parseCausalInstant(trip.closedAt) === null) {
      return rejectDecision('INVALID_REENTRY_INPUT', symbolTrips.length, null, null)
    }
    if (input.evaluatedAt !== undefined) {
      if (trip.closedAt === undefined) {
        return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
      }
      const cmp = compareIntradayInstants(trip.closedAt, input.evaluatedAt)
      if (input.allowEqualEvaluatedAt === true ? cmp > 0 : cmp >= 0) {
        return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
      }
    }
    if (input.evaluatedMinute !== undefined) {
      if (trip.closedMinute === undefined || !Number.isInteger(trip.closedMinute) || trip.closedMinute < 0) {
        return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
      }
      if (trip.closedMinute > input.evaluatedMinute) {
        return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
      }
    }
  }

  if (symbolTrips.length === 0) {
    return {
      admitted: true,
      reason: null,
      closedRoundTripCount: 0,
      lastClosedSide: null,
      lastClosedNetPnlMicros: null,
    }
  }

  const orderedTrips = symbolTrips.toSorted(compareSessionClosedRoundTrips)

  const last = orderedTrips.at(-1)!
  const lastNet = BigInt(last.netPnlMicros)

  if (orderedTrips.length >= policy.maxClosedRoundTripsPerSymbol) {
    return rejectDecision('MAX_SYMBOL_ROUND_TRIPS_REACHED', orderedTrips.length, last.side, last.netPnlMicros)
  }
  if (policy.requirePriorCloseNetPositive && lastNet <= 0n) {
    return rejectDecision('PRIOR_CLOSE_NON_POSITIVE', orderedTrips.length, last.side, last.netPnlMicros)
  }
  if (policy.requireSameSideAfterClose && last.side !== input.side) {
    return rejectDecision('OPPOSITE_SIDE_REENTRY_BLOCKED', orderedTrips.length, last.side, last.netPnlMicros)
  }

  return {
    admitted: true,
    reason: null,
    closedRoundTripCount: orderedTrips.length,
    lastClosedSide: last.side,
    lastClosedNetPnlMicros: last.netPnlMicros,
  }
}

/**
 * Shared reentry gate evaluator for callers holding already-resolved closed round trips
 * alongside an instant and/or minute cutoff. Enforces per-symbol clock homogeneity and
 * fails closed if no supplied cutoff matches the symbol's recorded close clock.
 */
export const evaluateResolvedSessionReentryGate = (input: {
  readonly history: SessionReentryHistory
  readonly symbol: string
  readonly side: SessionReentrySide
  readonly evaluatedAt?: string
  readonly allowEqualEvaluatedAt?: boolean
  readonly evaluatedMinute?: number
  readonly policy?: SessionReentryPolicy
}): SessionReentryGateDecision => {
  const symbolTrips = input.history.sessionClosedRoundTrips.filter((trip) => trip.symbol === input.symbol)
  if (input.history.sessionIncompleteSymbols.includes(input.symbol)) {
    return rejectDecision('INCOMPLETE_POSITION_HISTORY', symbolTrips.length, null, null)
  }
  if (symbolTrips.length === 0) {
    return {
      admitted: true,
      reason: null,
      closedRoundTripCount: 0,
      lastClosedSide: null,
      lastClosedNetPnlMicros: null,
    }
  }
  const hasClosedAt = symbolTrips.every((trip) => trip.closedAt !== undefined)
  const hasClosedMinute = symbolTrips.every((trip) => trip.closedMinute !== undefined)
  const hasMixedClocks = symbolTrips.some((trip) => trip.closedAt !== undefined) && !hasClosedAt
  if (hasMixedClocks) {
    return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
  }
  const useEvaluatedAt = hasClosedAt && input.evaluatedAt !== undefined
  const useEvaluatedMinute = !useEvaluatedAt && hasClosedMinute && input.evaluatedMinute !== undefined
  if (
    (input.evaluatedAt !== undefined || input.evaluatedMinute !== undefined) &&
    !useEvaluatedAt &&
    !useEvaluatedMinute
  ) {
    return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
  }
  return evaluateSessionReentryGate({
    symbol: input.symbol,
    side: input.side,
    closedRoundTrips: symbolTrips,
    ...(useEvaluatedAt ? { evaluatedAt: input.evaluatedAt } : {}),
    ...(useEvaluatedAt && input.allowEqualEvaluatedAt !== undefined
      ? { allowEqualEvaluatedAt: input.allowEqualEvaluatedAt }
      : {}),
    ...(useEvaluatedMinute ? { evaluatedMinute: input.evaluatedMinute } : {}),
    ...(input.policy === undefined ? {} : { policy: input.policy }),
  })
}
