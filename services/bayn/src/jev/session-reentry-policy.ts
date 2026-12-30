import { Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps, type CryptoTakerFeeBps } from '../broker/crypto-fees'
import { compareCodePoint } from '../compare'
import { type Fill, type Order, OrderSide } from '../execution/contracts'
import type { ExecutionModel } from '../execution-model-contract'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { rollingXenonReentryCooldownMinutes } from '../strategy/xenon-intraday-core/policy'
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
import { calculateSessionFees, type FeeInput } from '../strategy/execution-model/fees'
import { intradayExecutionModel } from '../strategy/intraday-market'
import { newYorkDateFromEpochMillis, parseUtcMillis } from '../time'
import { roundUnsignedHalfUp } from '../unsigned-round-half-up'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'

export type SessionReentryFeeModel = Pick<ExecutionModel, 'fees'>

export interface SessionReentrySourceOptions {
  readonly sessionFills?: readonly Fill[]
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
}

export const SESSION_REENTRY_POLICY_SCHEMA_VERSION = 'bayn.jev-session-reentry-policy.v1' as const

export type SessionReentrySide = 'LONG' | 'SHORT'

export type SessionReentryRejectionReason =
  | 'MAX_SYMBOL_ROUND_TRIPS_REACHED'
  | 'PRIOR_CLOSE_NON_POSITIVE'
  | 'OPPOSITE_SIDE_REENTRY_BLOCKED'
  | 'REENTRY_COOLDOWN_ACTIVE'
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
  minimumCooldownMinutes: Schema.optionalKey(PositiveIntegerSchema),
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

export const v60RollingSessionReentryPolicy: SessionReentryPolicy = Object.freeze({
  ...defaultSessionReentryPolicy,
  minimumCooldownMinutes: rollingXenonReentryCooldownMinutes,
})

export const sessionReentryPolicyForXenonTag = (
  protocol: { readonly schemaVersion: string } | undefined,
  isRollingP2: boolean,
): SessionReentryPolicy =>
  isRollingP2 && isV60PaperXenonProtocol(protocol) ? v60RollingSessionReentryPolicy : defaultSessionReentryPolicy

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
  isV60PaperXenonProtocol(protocol)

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
 * Returns true when any broker order records a positive (or unparseable) filled quantity,
 * so live V60 entry compilation fails closed rather than treating unloaded `sessionFills` as empty.
 */
export const hasPositiveFilledBrokerOrders = (
  orders: readonly Pick<Order, 'filledQuantityAtoms'>[] | undefined,
): boolean => {
  if (orders === undefined) return false
  for (const order of orders) {
    const filled = parseUnsignedBigIntStrict(order.filledQuantityAtoms)
    if (filled === null || filled > 0n) return true
  }
  return false
}

/**
 * Extract, validate, isolate, and canonically sort positive-quantity broker fills
 * for `sessionDate` (ET trading day). Fails closed on malformed timestamps, invalid
 * numeric fields, duplicate `fillId`s, cross-day cutoffs, or mixed accounts when
 * `accountId` is omitted.
 */
export const extractCanonicalSessionFills = (input: {
  readonly fills: readonly Fill[]
  readonly sessionDate: string
  readonly accountId?: string
  readonly asOf?: string
  readonly asOfInclusive?: boolean
}): Result.Result<readonly Fill[], SessionReentryError> => {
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

  const seenFillIds = new Set<string>()
  let seenSessionAccountId: string | undefined
  const selected: Fill[] = []

  for (const fill of input.fills) {
    if (fill.fillId.trim().length === 0) {
      return fail('Missing fillId in session fill extraction')
    }
    if (seenFillIds.has(fill.fillId)) {
      return fail(`Duplicate fillId in session round-trip derivation: ${fill.fillId}`)
    }
    seenFillIds.add(fill.fillId)

    if (fill.accountId.trim().length === 0) {
      return fail(`Missing accountId for fillId: ${fill.fillId}`)
    }
    if (fill.brokerOrderId.trim().length === 0) {
      return fail(`Missing brokerOrderId for fillId: ${fill.fillId}`)
    }

    const parsedOccurred = parseCausalInstant(fill.occurredAt)
    if (parsedOccurred === null) {
      return fail(`Invalid occurredAt UTC timestamp for fillId: ${fill.fillId}`)
    }

    const qty = parseUnsignedBigIntStrict(fill.quantityAtoms)
    const price = parseUnsignedBigIntStrict(fill.priceAtoms)
    const fee = parseUnsignedBigIntStrict(fill.feeMicros)
    if (qty === null || price === null || fee === null || price <= 0n) {
      return fail(`Invalid fill numeric fields for fillId: ${fill.fillId}`)
    }
    if (qty === 0n) continue
    if (parsedOccurred.tradingDate !== input.sessionDate) continue

    if (input.accountId !== undefined) {
      if (fill.accountId !== input.accountId) continue
    } else if (seenSessionAccountId === undefined) {
      seenSessionAccountId = fill.accountId
    } else if (fill.accountId !== seenSessionAccountId) {
      return fail(`Mixed accountIds in session fills without explicit accountId: ${fill.fillId}`)
    }

    if (input.asOf !== undefined) {
      const cmp = compareIntradayInstants(fill.occurredAt, input.asOf)
      if (input.asOfInclusive === true ? cmp > 0 : cmp >= 0) continue
    }

    selected.push(fill)
  }

  selected.sort(compareFillsCanonical)
  return Result.succeed(selected)
}

interface RoundTripFeeLeg {
  readonly brokerOrderId: string
  readonly symbol: string
  readonly side: 'buy' | 'sell'
  readonly quantityAtoms: bigint
  readonly notionalMicros: bigint
}

const buildRoundTripFeeInputs = (legs: readonly RoundTripFeeLeg[]): readonly FeeInput[] => {
  const equityByOrderSide = new Map<
    string,
    { symbol: string; side: 'buy' | 'sell'; quantityAtoms: bigint; notionalMicros: bigint }
  >()
  const feeInputs: FeeInput[] = []
  for (const leg of legs) {
    if (instrumentMarket(leg.symbol) === MarketKind.Equity) {
      const key = `${leg.brokerOrderId}\0${leg.side}`
      const existing = equityByOrderSide.get(key)
      if (existing === undefined) {
        equityByOrderSide.set(key, {
          symbol: leg.symbol,
          side: leg.side,
          quantityAtoms: leg.quantityAtoms,
          notionalMicros: leg.notionalMicros,
        })
      } else {
        existing.quantityAtoms += leg.quantityAtoms
        existing.notionalMicros += leg.notionalMicros
      }
    } else {
      feeInputs.push({
        symbol: leg.symbol,
        side: leg.side,
        quantityAtoms: leg.quantityAtoms,
        notionalMicros: leg.notionalMicros,
      })
    }
  }
  for (const aggregated of equityByOrderSide.values()) {
    feeInputs.push(aggregated)
  }
  return feeInputs
}

/**
 * Derive completed flat-to-flat round trips per symbol from reconciled broker fills
 * during `sessionDate` (optionally capped strictly before `asOf` for causal evaluation).
 *
 * Each fill's notional is rounded half-up to micros before summing signed cashflows
 * (matching `accounting/domain.ts`). Because broker `FILL` observations carry
 * `feeMicros: '0'` and equity `FEE` activities post session-aggregated next morning,
 * each closed round trip applies the repository-approved effective-dated execution fee
 * model (`calculateSessionFees`) with `max(explicitFeeMicros, modeledFeeMicros)`.
 * Equity partial fills sharing `(brokerOrderId, side)` are aggregated before fee
 * calculation so per-order TAF caps are applied once per order. Missing or unsupported
 * fee evidence fails closed. Partial fills accumulate until net position returns
 * strictly to `0n`; still-open positions and zero-quantity records are not emitted.
 * A fill sequence that flips directly across zero or repeats a `fillId` fails closed.
 */
export const deriveSessionClosedRoundTrips = (input: {
  readonly fills: readonly Fill[]
  readonly sessionDate: string
  readonly accountId?: string
  readonly asOf?: string
  readonly asOfInclusive?: boolean
  readonly feeModel?: SessionReentryFeeModel
  readonly cryptoTakerFeeBps?: CryptoTakerFeeBps
}): Result.Result<readonly SessionClosedRoundTrip[], SessionReentryError> => {
  const feeModel = input.feeModel ?? intradayExecutionModel
  const takerFeeBps = input.cryptoTakerFeeBps ?? cryptoMaximumTakerFeeBps
  const extracted = extractCanonicalSessionFills({
    fills: input.fills,
    sessionDate: input.sessionDate,
    ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
    ...(input.asOf === undefined ? {} : { asOf: input.asOf }),
    ...(input.asOfInclusive === undefined ? {} : { asOfInclusive: input.asOfInclusive }),
  })
  if (Result.isFailure(extracted)) return Result.fail(extracted.failure)

  const fillsBySymbol = new Map<string, Fill[]>()
  for (const fill of extracted.success) {
    const list = fillsBySymbol.get(fill.symbol)
    if (list === undefined) fillsBySymbol.set(fill.symbol, [fill])
    else list.push(fill)
  }

  const closedTrips: SessionClosedRoundTrip[] = []
  const orderedSymbols = [...fillsBySymbol.keys()].toSorted(compareCodePoint)

  for (const symbol of orderedSymbols) {
    const symbolFills = fillsBySymbol.get(symbol)!
    let groupStart = 0
    while (groupStart < symbolFills.length) {
      const groupFirst = symbolFills[groupStart]!
      let sawBuy = groupFirst.side === OrderSide.Buy
      let sawSell = groupFirst.side === OrderSide.Sell
      let groupEnd = groupStart + 1
      while (
        groupEnd < symbolFills.length &&
        compareIntradayInstants(symbolFills[groupEnd]!.occurredAt, groupFirst.occurredAt) === 0
      ) {
        const side = symbolFills[groupEnd]!.side
        if (side === OrderSide.Buy) sawBuy = true
        else sawSell = true
        groupEnd += 1
      }
      if (sawBuy && sawSell) {
        return fail(`Ambiguous same-instant opposite-side fills for ${symbol} at ${groupFirst.occurredAt}`)
      }
      groupStart = groupEnd
    }

    let positionAtoms = 0n
    let openingSide: SessionReentrySide | null = null
    let grossCashMicros = 0n
    let explicitFeeMicros = 0n
    let roundTripLegs: RoundTripFeeLeg[] = []

    for (const fill of symbolFills) {
      const qty = BigInt(fill.quantityAtoms)
      const price = BigInt(fill.priceAtoms)
      const fee = BigInt(fill.feeMicros)
      const notional = roundUnsignedHalfUp(qty * price, CASH_DENOMINATOR)
      if (Result.isFailure(notional)) {
        return fail(`Failed to round fill notional for fillId: ${fill.fillId}`)
      }
      const isBuy = fill.side === OrderSide.Buy
      const signedQty = isBuy ? qty : -qty
      const signedGrossCash = isBuy ? -notional.success : notional.success
      const feeLeg: RoundTripFeeLeg = {
        brokerOrderId: fill.brokerOrderId,
        symbol,
        side: isBuy ? 'buy' : 'sell',
        quantityAtoms: qty,
        notionalMicros: notional.success,
      }

      if (positionAtoms === 0n) {
        openingSide = isBuy ? 'LONG' : 'SHORT'
        positionAtoms = signedQty
        grossCashMicros = signedGrossCash
        explicitFeeMicros = fee
        roundTripLegs = [feeLeg]
        continue
      }

      const nextPosition = positionAtoms + signedQty
      if ((positionAtoms > 0n && nextPosition < 0n) || (positionAtoms < 0n && nextPosition > 0n)) {
        return fail(`Fill flips position across zero for ${symbol} at fillId: ${fill.fillId}`)
      }

      positionAtoms = nextPosition
      grossCashMicros += signedGrossCash
      explicitFeeMicros += fee
      roundTripLegs.push(feeLeg)

      if (positionAtoms === 0n) {
        if (openingSide === null) {
          return fail(`Missing opening side when closing position for ${symbol}`)
        }
        const modeled = calculateSessionFees(
          buildRoundTripFeeInputs(roundTripLegs),
          feeModel,
          1_000_000n,
          takerFeeBps,
          input.sessionDate,
        )
        if (Result.isFailure(modeled)) {
          return fail(`Failed to calculate session trading fees for ${symbol}: ${modeled.failure._tag}`)
        }
        const modeledFeeMicros = modeled.success.totalMicros
        if (explicitFeeMicros === 0n && modeledFeeMicros <= 0n) {
          return fail(`Missing trading fee evidence for closed round trip on ${symbol}`)
        }
        const effectiveFeeMicros = explicitFeeMicros > modeledFeeMicros ? explicitFeeMicros : modeledFeeMicros
        closedTrips.push({
          symbol,
          side: openingSide,
          netPnlMicros: (grossCashMicros - effectiveFeeMicros).toString(),
          closedAt: fill.occurredAt,
        })
        openingSide = null
        grossCashMicros = 0n
        explicitFeeMicros = 0n
        roundTripLegs = []
      }
    }
  }

  return Result.succeed(closedTrips)
}

/**
 * Resolve canonically sorted, strictly causal closed round trips for `sessionDate`.
 *
 * Precedence (fail-closed):
 * 1. If `sessionClosedRoundTripsError` is present, propagate it immediately (never swallow).
 * 2. Else if `sessionFills` is present, derive strictly before `cutoffAt` using broker `occurredAt`.
 * 3. Else if `sessionClosedRoundTrips` is present, validate every entry belongs to `sessionDate`
 *    and strictly precedes `cutoffAt` (or `<= cutoffMinute` for minute-only bar replay), then
 *    return canonically sorted trips.
 * 4. Else return `[]`.
 */
export const resolveCausalSessionClosedRoundTrips = (input: {
  readonly sessionDate: string
  readonly accountId?: string
  readonly cutoffAt?: string
  readonly cutoffInclusive?: boolean
  readonly cutoffMinute?: number
  readonly requireSource?: boolean
  readonly sessionFills?: readonly Fill[]
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
  readonly feeModel?: SessionReentryFeeModel
  readonly cryptoTakerFeeBps?: CryptoTakerFeeBps
}): Result.Result<readonly SessionClosedRoundTrip[], SessionReentryError> => {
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
  if (input.sessionFills !== undefined) {
    return deriveSessionClosedRoundTrips({
      fills: input.sessionFills,
      sessionDate: input.sessionDate,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.cutoffAt === undefined ? {} : { asOf: input.cutoffAt }),
      ...(input.cutoffInclusive === undefined ? {} : { asOfInclusive: input.cutoffInclusive }),
      ...(input.feeModel === undefined ? {} : { feeModel: input.feeModel }),
      ...(input.cryptoTakerFeeBps === undefined ? {} : { cryptoTakerFeeBps: input.cryptoTakerFeeBps }),
    }).pipe(Result.map(canonicalizeSessionClosedRoundTrips))
  }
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
    return Result.succeed(canonicalizeSessionClosedRoundTrips(input.sessionClosedRoundTrips))
  }
  if (input.requireSource === true) {
    return fail(`Missing causal session history for ${input.sessionDate}`)
  }
  return Result.succeed([])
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
  if (
    policy.minimumCooldownMinutes !== undefined &&
    (!Number.isInteger(policy.minimumCooldownMinutes) || policy.minimumCooldownMinutes < 1)
  ) {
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
  if (policy.minimumCooldownMinutes !== undefined) {
    if (input.evaluatedAt !== undefined && last.closedAt !== undefined) {
      if (
        intradayAgeNanos(input.evaluatedAt, last.closedAt) < millisecondsAsNanos(policy.minimumCooldownMinutes * 60_000)
      ) {
        return rejectDecision('REENTRY_COOLDOWN_ACTIVE', orderedTrips.length, last.side, last.netPnlMicros)
      }
    } else if (input.evaluatedMinute !== undefined && last.closedMinute !== undefined) {
      if (input.evaluatedMinute - last.closedMinute < policy.minimumCooldownMinutes) {
        return rejectDecision('REENTRY_COOLDOWN_ACTIVE', orderedTrips.length, last.side, last.netPnlMicros)
      }
    }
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
  readonly closedRoundTrips: readonly SessionClosedRoundTrip[]
  readonly symbol: string
  readonly side: SessionReentrySide
  readonly evaluatedAt?: string
  readonly allowEqualEvaluatedAt?: boolean
  readonly evaluatedMinute?: number
  readonly policy?: SessionReentryPolicy
}): SessionReentryGateDecision => {
  const symbolTrips = input.closedRoundTrips.filter((trip) => trip.symbol === input.symbol)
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
