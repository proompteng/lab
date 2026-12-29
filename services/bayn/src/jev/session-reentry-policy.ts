import { Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps, type CryptoTakerFeeBps } from '../broker/crypto-fees'
import { compareCodePoint } from '../compare'
import { type Fill, OrderSide } from '../execution/contracts'
import type { ExecutionModel } from '../execution-model-contract'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  SignedMicrosSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
} from '../schemas'
import { calculateSessionFees, type FeeInput } from '../strategy/execution-model/fees'
import { intradayExecutionModel } from '../strategy/intraday-market'
import { accountTradingDate } from '../time'
import { roundUnsignedHalfUp } from '../unsigned-round-half-up'
import { jevProtocolDescriptor } from './protocol-registry'

export type SessionReentryFeeModel = Pick<ExecutionModel, 'fees'>

export const SESSION_REENTRY_POLICY_SCHEMA_VERSION = 'bayn.jev-session-reentry-policy.v1' as const

export type SessionReentrySide = 'LONG' | 'SHORT'

export type SessionReentryRejectionReason =
  | 'MAX_SYMBOL_ROUND_TRIPS_REACHED'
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

export const isXenonSessionReentryGateEnabled = (flags: BaynFeatureFlags | undefined): boolean =>
  flags?.xenonSessionReentryGate === true

export const isXenonSessionReentryGateProtocol = (
  protocol: { readonly schemaVersion: string } | undefined,
): boolean => {
  if (protocol === undefined) return false
  const descriptor = jevProtocolDescriptor(protocol)
  return (
    descriptor !== undefined &&
    descriptor.sandboxOnly === true &&
    descriptor.capabilities.xenon === true &&
    descriptor.capabilities.xenonJevSystemOneFilter === true &&
    descriptor.versionNumber >= 59
  )
}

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

const parseBigIntStrict = (value: string): bigint | null => {
  if (!SIGNED_INT_PATTERN.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

const fail = (message: string): Result.Result<never, SessionReentryError> =>
  Result.fail({ _tag: 'SessionReentryError', message })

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
  readonly asOf?: string
  readonly feeModel?: SessionReentryFeeModel
  readonly cryptoTakerFeeBps?: CryptoTakerFeeBps
}): Result.Result<readonly SessionClosedRoundTrip[], SessionReentryError> => {
  const feeModel = input.feeModel ?? intradayExecutionModel
  const takerFeeBps = input.cryptoTakerFeeBps ?? cryptoMaximumTakerFeeBps
  const seenFillIds = new Set<string>()
  const fillsBySymbol = new Map<string, Fill[]>()

  for (const fill of input.fills) {
    if (seenFillIds.has(fill.fillId)) {
      return fail(`Duplicate fillId in session round-trip derivation: ${fill.fillId}`)
    }
    seenFillIds.add(fill.fillId)

    if (fill.brokerOrderId.trim().length === 0) {
      return fail(`Missing brokerOrderId for fillId: ${fill.fillId}`)
    }

    const qty = parseBigIntStrict(fill.quantityAtoms)
    const price = parseBigIntStrict(fill.priceAtoms)
    const fee = parseBigIntStrict(fill.feeMicros)
    if (qty === null || price === null || fee === null || qty < 0n || price <= 0n || fee < 0n) {
      return fail(`Invalid fill numeric fields for fillId: ${fill.fillId}`)
    }
    if (qty === 0n) continue
    if (accountTradingDate(fill.occurredAt) !== input.sessionDate) continue
    if (input.asOf !== undefined && compareIntradayInstants(fill.occurredAt, input.asOf) >= 0) continue

    const list = fillsBySymbol.get(fill.symbol)
    if (list === undefined) fillsBySymbol.set(fill.symbol, [fill])
    else list.push(fill)
  }

  const closedTrips: SessionClosedRoundTrip[] = []
  const orderedSymbols = [...fillsBySymbol.keys()].toSorted(compareCodePoint)

  for (const symbol of orderedSymbols) {
    const symbolFills = fillsBySymbol.get(symbol)!
    symbolFills.sort((left, right) => {
      const byTime = compareIntradayInstants(left.occurredAt, right.occurredAt)
      return byTime !== 0 ? byTime : compareCodePoint(left.fillId, right.fillId)
    })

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
  readonly cutoffAt?: string
  readonly cutoffMinute?: number
  readonly sessionFills?: readonly Fill[]
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
  readonly feeModel?: SessionReentryFeeModel
  readonly cryptoTakerFeeBps?: CryptoTakerFeeBps
}): Result.Result<readonly SessionClosedRoundTrip[], SessionReentryError> => {
  if (input.sessionClosedRoundTripsError !== undefined) {
    return Result.fail(input.sessionClosedRoundTripsError)
  }
  if (input.sessionFills !== undefined) {
    return deriveSessionClosedRoundTrips({
      fills: input.sessionFills,
      sessionDate: input.sessionDate,
      ...(input.cutoffAt === undefined ? {} : { asOf: input.cutoffAt }),
      ...(input.feeModel === undefined ? {} : { feeModel: input.feeModel }),
      ...(input.cryptoTakerFeeBps === undefined ? {} : { cryptoTakerFeeBps: input.cryptoTakerFeeBps }),
    }).pipe(Result.map(canonicalizeSessionClosedRoundTrips))
  }
  if (input.sessionClosedRoundTrips !== undefined) {
    for (const trip of input.sessionClosedRoundTrips) {
      if (parseBigIntStrict(trip.netPnlMicros) === null) {
        return fail(`Invalid netPnlMicros in session closed round trip for ${trip.symbol}`)
      }
      if (trip.closedAt !== undefined) {
        if (accountTradingDate(trip.closedAt) !== input.sessionDate) {
          return fail(`Session closed round trip for ${trip.symbol} is outside session ${input.sessionDate}`)
        }
        if (input.cutoffAt !== undefined && compareIntradayInstants(trip.closedAt, input.cutoffAt) >= 0) {
          return fail(`Non-causal session closed round trip for ${trip.symbol} at ${trip.closedAt}`)
        }
      } else if (trip.closedMinute !== undefined) {
        if (!Number.isInteger(trip.closedMinute) || trip.closedMinute < 0) {
          return fail(`Invalid closedMinute in session closed round trip for ${trip.symbol}`)
        }
        if (input.cutoffMinute !== undefined && trip.closedMinute > input.cutoffMinute) {
          return fail(`Non-causal session closed round trip for ${trip.symbol} at minute ${trip.closedMinute}`)
        }
      } else if (input.cutoffAt !== undefined || input.cutoffMinute !== undefined) {
        return fail(`Missing causal close timestamp in session closed round trip for ${trip.symbol}`)
      }
    }
    return Result.succeed(canonicalizeSessionClosedRoundTrips(input.sessionClosedRoundTrips))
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
  readonly evaluatedMinute?: number
  readonly closedRoundTrips: readonly SessionClosedRoundTrip[]
  readonly policy?: SessionReentryPolicy
}): SessionReentryGateDecision => {
  const policy = input.policy ?? defaultSessionReentryPolicy
  if (!Number.isInteger(policy.maxClosedRoundTripsPerSymbol) || policy.maxClosedRoundTripsPerSymbol < 1) {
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
    if (input.evaluatedAt !== undefined) {
      if (trip.closedAt === undefined) {
        return rejectDecision('NON_CAUSAL_PRIOR_CLOSE', symbolTrips.length, null, null)
      }
      if (compareIntradayInstants(trip.closedAt, input.evaluatedAt) >= 0) {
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

  const orderedTrips =
    input.evaluatedAt !== undefined
      ? symbolTrips.toSorted((left, right) => compareIntradayInstants(left.closedAt!, right.closedAt!))
      : input.evaluatedMinute !== undefined
        ? symbolTrips.toSorted((left, right) => left.closedMinute! - right.closedMinute!)
        : symbolTrips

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
