import { Data, Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { PositionSide, U128_MAX } from '../broker/alpaca/model'
import {
  deriveStopReplaceClientOrderId,
  exitOrderSideForPosition,
  microsToAlpacaDecimal,
  replaceOrderPath,
  type AtomicStopReplaceRequest,
} from '../broker/alpaca/replace-order'
import {
  AlpacaOrderStatusWireSchema,
  alpacaOrderStatusToContract,
  isAlpacaWorkingLegStatus,
} from '../broker/alpaca/wire-adapters'
import { OrderStatus } from './contracts'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  planXenonExecutableProfitLockStopReplacement,
  type ExecutableProfitLockInput,
  type XenonExecutableProfitLockPolicy,
  type XenonExecutableProfitLockStopPlan,
} from '../jev/executable-profit-lock'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'

const R_SCALE = 1_000n
const BPS_SCALE = 10_000n
const MINUTE_NS = millisecondsAsNanos(60_000)
const minuteBoundaryAtOrBefore = (at: bigint) => at - (((at % MINUTE_NS) + MINUTE_NS) % MINUTE_NS)
// Alpaca advanced orders require at least a cent between the stop and the applicable base price.
const MIN_STOP_SEPARATION_MICROS = 10_000n

const NonNegativeAtoms = Schema.BigInt.check(
  Schema.isGreaterThanOrEqualToBigInt(0n),
  Schema.isLessThanOrEqualToBigInt(U128_MAX),
)
const PositiveAtoms = NonNegativeAtoms.check(Schema.isGreaterThanBigInt(0n))
const Minutes = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_440))
const Side = Schema.Literals(['LONG', 'SHORT'])
const Status = AlpacaOrderStatusWireSchema
const OrderId = StrictNonEmptyStringSchema.check(Schema.isMaxLength(128))
const BrokerStopIdentity = Schema.Struct({
  brokerOrderId: OrderId.check(Schema.makeFilter((id) => id !== '.' && id !== '..')),
  currentClientOrderId: OrderId,
  existingClientOrderIds: Schema.optionalKey(Schema.Array(OrderId).check(Schema.isMaxLength(64))),
})

const Tier = Schema.Struct({
  triggerRMilliples: PositiveIntegerSchema,
  lockRMilliples: NonNegativeIntegerSchema,
})
const Ratchet = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('DISABLED'),
  }),
  Schema.Struct({
    kind: Schema.Literal('R_MULTIPLE'),
    tiers: Schema.Array(Tier).check(
      Schema.makeFilter(
        (tiers) =>
          tiers.every((tier, i) => {
            const prior = tiers[i - 1]
            return (
              tier.lockRMilliples < tier.triggerRMilliples &&
              (prior === undefined ||
                (prior.triggerRMilliples < tier.triggerRMilliples && prior.lockRMilliples < tier.lockRMilliples))
            )
          }),
        { expected: 'strictly increasing triggers and locks, with each lock below its trigger' },
      ),
    ),
  }),
  // The replay controls use the same safety checks, cost buffer and rounding as the R ladder.
  Schema.Struct({
    kind: Schema.Literal('FIXED_BPS'),
    triggerBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  }),
  // Close-anchored monotonic trailing stop: caller supplies cumulative completed-bar close MFE.
  Schema.Struct({
    kind: Schema.Literal('CLOSE_TRAIL_BPS'),
    triggerBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
    trailBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  }).check(
    Schema.makeFilter(({ triggerBps, trailBps }) => trailBps <= triggerBps, {
      expected: 'trailBps must not exceed triggerBps',
    }),
  ),
])
const stallFields = { stallThresholdMinutes: Minutes, minimumProgressRMilliples: PositiveIntegerSchema }
const Stall = Schema.Union([
  Schema.Struct({ ...stallFields, action: Schema.Literal('TIME_DECAY_EXIT') }),
  Schema.Struct({
    ...stallFields,
    action: Schema.Literal('STALL_TIGHTEN'),
    remainingRiskRMilliples: NonNegativeIntegerSchema.check(Schema.isLessThan(1_000)),
  }),
])

export const DynamicExitPolicySchema = Schema.Struct({
  maximumHoldingMinutes: Minutes,
  maximumEvidenceAgeMs: PositiveIntegerSchema.check(Schema.isLessThan(60_000)),
  ratchet: Ratchet,
  stall: Schema.NullOr(Stall),
}).check(
  Schema.makeFilter(
    (policy) => policy.stall === null || policy.stall.stallThresholdMinutes < policy.maximumHoldingMinutes,
    {
      expected: 'stall threshold strictly before the maximum hold',
    },
  ),
)
export type DynamicExitPolicy = typeof DynamicExitPolicySchema.Type

export const DynamicExitSnapshotSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Side,
  asOf: UtcSourceTimestampSchema,
  // Per-share cost budget, known as of the decision, separate from the stop-limit execution band.
  feeSlippageBufferMicros: NonNegativeAtoms,
  entry: Schema.Struct({
    filledAt: UtcSourceTimestampSchema,
    priceMicros: PositiveAtoms,
    status: Status,
    orderedQuantityAtoms: PositiveAtoms,
    filledQuantityAtoms: NonNegativeAtoms,
  }),
  // One reconciled position/protection read. The identity, when present, is that of this same active stop.
  protection: Schema.Struct({
    observedAt: UtcSourceTimestampSchema,
    openQuantityAtoms: NonNegativeAtoms,
    stopQuantityAtoms: PositiveAtoms,
    stopFilledQuantityAtoms: NonNegativeAtoms,
    stopStatus: Status,
    initialStopPriceMicros: PositiveAtoms,
    stopPriceMicros: PositiveAtoms,
    stopLimitPriceMicros: PositiveAtoms,
    takeProfit: Schema.optionalKey(
      Schema.Struct({
        priceMicros: PositiveAtoms,
        quantityAtoms: PositiveAtoms,
        filledQuantityAtoms: NonNegativeAtoms,
        status: Status,
      }),
    ),
    identity: Schema.optionalKey(BrokerStopIdentity),
  }),
  quote: Schema.Struct({
    symbol: SymbolSchema,
    observedAt: UtcSourceTimestampSchema,
    bidMicros: PositiveAtoms,
    askMicros: PositiveAtoms,
  }),
  // A cumulative extreme (seeded at entry) supplied by the caller's contiguous full post-fill bars.
  // throughAt is the close of the last completed bar, not the time of the extreme.
  completedBarMfe: Schema.NullOr(
    Schema.Struct({ throughAt: UtcSourceTimestampSchema, peakPriceMicros: PositiveAtoms }),
  ),
})
export type DynamicExitSnapshot = typeof DynamicExitSnapshotSchema.Type

type Tighten = {
  readonly kind: 'RATCHET' | 'STALL_TIGHTEN'
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
}
export type DynamicExitDecision = { readonly initialRiskMicros: bigint } & (
  | Tighten
  | { readonly kind: 'HOLD'; readonly reason: 'NO_TIGHTENING' | 'SEALED_TARGET' | 'UNREPRESENTABLE_STOP_LIMIT' }
  | { readonly kind: 'TIME_DECAY_EXIT'; readonly reason: 'STALL' | 'MAXIMUM_HOLD' }
  | { readonly kind: 'RETRACE_EXIT_CHECK'; readonly reason: 'ACTIVE_EXIT_AT_MARKET' | 'RATCHET_TOO_CLOSE_TO_MARKET' }
)

export class DynamicExitError extends Data.TaggedError('DynamicExitError')<{
  readonly reason:
    | 'INVALID_POLICY'
    | 'INVALID_SNAPSHOT'
    | 'INVALID_GEOMETRY'
    | 'AMBIGUOUS_FILL_OR_PROTECTION'
    | 'INVALID_QUOTE'
    | 'STALE_OR_FUTURE_EVIDENCE'
    | 'INVALID_COMPLETED_BAR_MFE'
    | 'REPLACE_REQUEST_REJECTED'
  readonly message: string
}> {}

const fail = (reason: DynamicExitError['reason'], message: string) =>
  Result.fail(new DynamicExitError({ reason, message }))

const decodePolicy = Schema.decodeUnknownResult(DynamicExitPolicySchema, strictParseOptions)
const decodeSnapshot = Schema.decodeUnknownResult(DynamicExitSnapshotSchema, strictParseOptions)
const working = isAlpacaWorkingLegStatus

const reachedLock = (
  ratchet: DynamicExitPolicy['ratchet'],
  entry: bigint,
  risk: bigint,
  mfe: bigint,
): bigint | null => {
  if (ratchet.kind === 'DISABLED' || ratchet.kind === 'CLOSE_TRAIL_BPS') return null
  if (ratchet.kind === 'FIXED_BPS') return mfe * BPS_SCALE >= entry * BigInt(ratchet.triggerBps) ? 0n : null
  let lock = null
  for (const tier of ratchet.tiers) {
    if (mfe * R_SCALE < risk * BigInt(tier.triggerRMilliples)) break
    // Round the required profit away from entry, so an odd number of micros cannot underfund the floor.
    lock = (risk * BigInt(tier.lockRMilliples) + R_SCALE - 1n) / R_SCALE
  }
  return lock
}

const evaluate = (
  policy: DynamicExitPolicy,
  snapshot: DynamicExitSnapshot,
): Result.Result<DynamicExitDecision, DynamicExitError> => {
  const { symbol, side, entry, protection, quote, completedBarMfe } = snapshot
  const { initialStopPriceMicros, stopPriceMicros, stopLimitPriceMicros, takeProfit } = protection
  const long = side === 'LONG'
  const direction = long ? 1n : -1n
  // The signed distance is |entry - initial stop| only for correctly oriented protection.
  const risk = direction * (entry.priceMicros - initialStopPriceMicros)
  const offset = direction * (stopPriceMicros - stopLimitPriceMicros)
  const onTick = (price: bigint) =>
    price > 0n && price <= U128_MAX && quantizeInstrumentPriceMicros(symbol, price, 'DOWN') === price
  if (
    instrumentMarket(symbol) !== MarketKind.Equity ||
    risk <= 0n ||
    direction * (stopPriceMicros - initialStopPriceMicros) < 0n ||
    offset < 0n ||
    ![initialStopPriceMicros, stopPriceMicros, stopLimitPriceMicros].every(onTick) ||
    (takeProfit !== undefined &&
      (!onTick(takeProfit.priceMicros) ||
        direction * (takeProfit.priceMicros - entry.priceMicros) <= 0n ||
        direction * (takeProfit.priceMicros - stopPriceMicros) <= 0n))
  ) {
    return fail(
      'INVALID_GEOMETRY',
      'expected tick-aligned equity protection with positive initial risk and no loosening',
    )
  }

  const qty = entry.orderedQuantityAtoms
  if (
    alpacaOrderStatusToContract(entry.status) !== OrderStatus.Filled ||
    entry.filledQuantityAtoms !== qty ||
    protection.openQuantityAtoms !== qty ||
    protection.stopQuantityAtoms !== qty ||
    protection.stopFilledQuantityAtoms !== 0n ||
    !working(protection.stopStatus) ||
    (takeProfit !== undefined &&
      (takeProfit.quantityAtoms !== qty || takeProfit.filledQuantityAtoms !== 0n || !working(takeProfit.status)))
  ) {
    return fail('AMBIGUOUS_FILL_OR_PROTECTION', 'need one fully filled position and untouched working protection')
  }
  if (quote.symbol !== symbol || quote.bidMicros > quote.askMicros) {
    return fail('INVALID_QUOTE', 'quote is crossed or for a different symbol')
  }

  const now = intradayInstantNanos(snapshot.asOf)
  const fillAt = intradayInstantNanos(entry.filledAt)
  const quoteAt = intradayInstantNanos(quote.observedAt)
  const protectionAt = intradayInstantNanos(protection.observedAt)
  const maximumAge = millisecondsAsNanos(policy.maximumEvidenceAgeMs)
  const fresh = (at: bigint) => at >= fillAt && at <= now && now - at <= maximumAge
  if (fillAt > now || !fresh(quoteAt) || !fresh(protectionAt)) {
    return fail('STALE_OR_FUTURE_EVIDENCE', 'need fresh post-fill quote and protection evidence at or before asOf')
  }

  const latestClose = minuteBoundaryAtOrBefore(now)
  const fillMinute = minuteBoundaryAtOrBefore(fillAt)
  const firstFullClose = fillMinute + (fillAt === fillMinute ? MINUTE_NS : 2n * MINUTE_NS)
  const mfe = completedBarMfe === null ? 0n : direction * (completedBarMfe.peakPriceMicros - entry.priceMicros)
  if (
    completedBarMfe === null
      ? latestClose >= firstFullClose
      : latestClose < firstFullClose || intradayInstantNanos(completedBarMfe.throughAt) !== latestClose || mfe < 0n
  ) {
    return fail(
      'INVALID_COMPLETED_BAR_MFE',
      'need the cumulative favorable extreme through the latest full post-fill bar',
    )
  }
  if (completedBarMfe !== null && (quoteAt < latestClose || protectionAt < latestClose)) {
    return fail('STALE_OR_FUTURE_EVIDENCE', 'quote and protection evidence must not predate the completed bar')
  }

  const metrics = { initialRiskMicros: risk }
  const market = long ? quote.bidMicros : quote.askMicros
  if (
    direction * (market - stopPriceMicros) <= 0n ||
    (takeProfit !== undefined && direction * (takeProfit.priceMicros - market) <= 0n)
  ) {
    return Result.succeed({ ...metrics, kind: 'RETRACE_EXIT_CHECK', reason: 'ACTIVE_EXIT_AT_MARKET' })
  }

  const age = now - fillAt
  if (age >= BigInt(policy.maximumHoldingMinutes) * MINUTE_NS) {
    return Result.succeed({ ...metrics, kind: 'TIME_DECAY_EXIT', reason: 'MAXIMUM_HOLD' })
  }
  if (completedBarMfe === null) return Result.succeed({ ...metrics, kind: 'HOLD', reason: 'NO_TIGHTENING' })

  const { stall } = policy
  const stalled =
    stall !== null &&
    age >= BigInt(stall.stallThresholdMinutes) * MINUTE_NS &&
    mfe * R_SCALE < risk * BigInt(stall.minimumProgressRMilliples)
  if (stalled && stall.action === 'TIME_DECAY_EXIT') {
    return Result.succeed({ ...metrics, kind: 'TIME_DECAY_EXIT', reason: 'STALL' })
  }

  const closeTrailStop =
    policy.ratchet.kind === 'CLOSE_TRAIL_BPS' &&
    mfe * BPS_SCALE >= entry.priceMicros * BigInt(policy.ratchet.triggerBps)
      ? (() => {
          const peakPriceMicros = entry.priceMicros + direction * mfe
          const trailOffset = (peakPriceMicros * BigInt(policy.ratchet.trailBps) + BPS_SCALE - 1n) / BPS_SCALE
          const rawStop = peakPriceMicros - direction * trailOffset
          return rawStop <= 0n ? null : quantizeInstrumentPriceMicros(symbol, rawStop, long ? 'DOWN' : 'UP')
        })()
      : null
  const lock = reachedLock(policy.ratchet, entry.priceMicros, risk, mfe)
  // A reached profit floor is tighter than any remaining-risk cap.
  const stallTighten = stalled && stall.action === 'STALL_TIGHTEN'
  let stop: bigint
  if (closeTrailStop !== null) {
    if (closeTrailStop <= 0n) {
      return Result.succeed({ ...metrics, kind: 'HOLD', reason: 'UNREPRESENTABLE_STOP_LIMIT' })
    }
    if (stallTighten) {
      const stallStop = quantizeInstrumentPriceMicros(
        symbol,
        entry.priceMicros - direction * ((risk * BigInt(stall.remainingRiskRMilliples)) / R_SCALE),
        long ? 'UP' : 'DOWN',
      )
      stop = direction * (closeTrailStop - stallStop) >= 0n ? closeTrailStop : stallStop
    } else {
      stop = closeTrailStop
    }
  } else {
    const displacement =
      lock !== null
        ? lock + snapshot.feeSlippageBufferMicros
        : stallTighten
          ? -((risk * BigInt(stall.remainingRiskRMilliples)) / R_SCALE)
          : null
    if (displacement === null) return Result.succeed({ ...metrics, kind: 'HOLD', reason: 'NO_TIGHTENING' })
    stop = quantizeInstrumentPriceMicros(symbol, entry.priceMicros + direction * displacement, long ? 'UP' : 'DOWN')
  }
  if (direction * (stop - stopPriceMicros) <= 0n) {
    return Result.succeed({ ...metrics, kind: 'HOLD', reason: 'NO_TIGHTENING' })
  }
  if (takeProfit !== undefined && direction * (takeProfit.priceMicros - stop) < MIN_STOP_SEPARATION_MICROS) {
    return Result.succeed({ ...metrics, kind: 'HOLD', reason: 'SEALED_TARGET' })
  }
  if (direction * (market - stop) < MIN_STOP_SEPARATION_MICROS) {
    return Result.succeed({ ...metrics, kind: 'RETRACE_EXIT_CHECK', reason: 'RATCHET_TOO_CLOSE_TO_MARKET' })
  }

  // Move both prices by exactly the same amount. A tick-regime change can make the band unrepresentable.
  const limit = stop - direction * offset
  if (!onTick(stop) || !onTick(limit)) {
    return Result.succeed({ ...metrics, kind: 'HOLD', reason: 'UNREPRESENTABLE_STOP_LIMIT' })
  }
  return Result.succeed({
    ...metrics,
    kind: stallTighten ? 'STALL_TIGHTEN' : 'RATCHET',
    stopPriceMicros: stop,
    stopLimitPriceMicros: limit,
  })
}

const plan = (rawPolicy: unknown, rawSnapshot: unknown) =>
  Result.gen(function* () {
    const policy = yield* decodePolicy(rawPolicy).pipe(
      Result.mapError(
        (error) =>
          new DynamicExitError({
            reason: 'INVALID_POLICY',
            message: error.message,
          }),
      ),
    )
    const snapshot = yield* decodeSnapshot(rawSnapshot).pipe(
      Result.mapError(
        (error) =>
          new DynamicExitError({
            reason: 'INVALID_SNAPSHOT',
            message: error.message,
          }),
      ),
    )
    const decision = yield* evaluate(policy, snapshot)
    return { snapshot, decision }
  })

export const evaluateDynamicExitPolicy = (rawPolicy: unknown, rawSnapshot: unknown) =>
  plan(rawPolicy, rawSnapshot).pipe(Result.map(({ decision }) => decision))

/**
 * Build the replace-order.ts wire/lineage contract without a lossy integer-bps conversion.
 * This is not a submitter. Broker authority, revalidation at submission, and post-PATCH protection
 * readback still belong to the execution path.
 */
export const planDynamicExitAlpacaReplacement = (rawPolicy: unknown, rawSnapshot: unknown) =>
  Result.gen(function* () {
    const { snapshot, decision } = yield* plan(rawPolicy, rawSnapshot)
    if (decision.kind !== 'RATCHET' && decision.kind !== 'STALL_TIGHTEN') return decision

    const { symbol, side, protection } = snapshot
    const identity = protection.identity
    if (identity === undefined) return yield* fail('REPLACE_REQUEST_REJECTED', 'active stop has no broker identity')
    const positionSide = side === 'LONG' ? PositionSide.Long : PositionSide.Short
    const { brokerOrderId, currentClientOrderId, existingClientOrderIds } = identity
    const { stopPriceMicros, stopLimitPriceMicros } = decision
    const clientOrderId = yield* deriveStopReplaceClientOrderId({
      brokerOrderId,
      symbol,
      side: positionSide,
      stopPriceMicros,
      stopLimitPriceMicros,
    }).pipe(
      Result.mapError(
        (error) =>
          new DynamicExitError({
            reason: 'REPLACE_REQUEST_REJECTED',
            message: error.message,
          }),
      ),
    )
    if (clientOrderId === currentClientOrderId || existingClientOrderIds?.includes(clientOrderId) === true) {
      return yield* fail('REPLACE_REQUEST_REJECTED', 'derived client order ID collides with an observed order')
    }
    const path = replaceOrderPath(brokerOrderId)
    const body = {
      stop_price: microsToAlpacaDecimal(stopPriceMicros),
      limit_price: microsToAlpacaDecimal(stopLimitPriceMicros),
      client_order_id: clientOrderId,
    }
    const wire = { method: 'PATCH' as const, path, body }
    const requestHash = yield* canonicalHashV1Result(wire).pipe(
      Result.mapError(
        () =>
          new DynamicExitError({
            reason: 'REPLACE_REQUEST_REJECTED',
            message: 'could not hash the replacement request',
          }),
      ),
    )
    const request: AtomicStopReplaceRequest = {
      ...wire,
      requestHash,
      brokerOrderId,
      symbol,
      positionSide,
      orderSide: exitOrderSideForPosition(positionSide),
      currentStopPriceMicros: protection.stopPriceMicros,
      stopPriceMicros,
      stopLimitPriceMicros,
      ...(protection.takeProfit === undefined ? {} : { takeProfitLimitPriceMicros: protection.takeProfit.priceMicros }),
      clientOrderId,
    }
    return { ...decision, request }
  })

const unchokedBase = {
  maximumEvidenceAgeMs: 10_000,
  ratchet: Object.freeze({ kind: 'DISABLED' as const }),
  stall: null,
} as const

export const unchokedHold45DynamicExitPolicy: DynamicExitPolicy = Object.freeze(
  Schema.decodeUnknownSync(
    DynamicExitPolicySchema,
    strictParseOptions,
  )({
    ...unchokedBase,
    maximumHoldingMinutes: 45,
  } satisfies DynamicExitPolicy),
)
export const unchokedHold45DynamicExitPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(unchokedHold45DynamicExitPolicy),
)

export const unchokedSessionHoldDynamicExitPolicy: DynamicExitPolicy = Object.freeze(
  Schema.decodeUnknownSync(
    DynamicExitPolicySchema,
    strictParseOptions,
  )({
    ...unchokedBase,
    maximumHoldingMinutes: 385,
  } satisfies DynamicExitPolicy),
)
export const unchokedSessionHoldDynamicExitPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(unchokedSessionHoldDynamicExitPolicy),
)

export const closeTrail50SessionHoldDynamicExitPolicy: DynamicExitPolicy = Object.freeze(
  Schema.decodeUnknownSync(
    DynamicExitPolicySchema,
    strictParseOptions,
  )({
    maximumHoldingMinutes: 385,
    maximumEvidenceAgeMs: 10_000,
    ratchet: Object.freeze({ kind: 'CLOSE_TRAIL_BPS' as const, triggerBps: 50, trailBps: 50 }),
    stall: null,
  } satisfies DynamicExitPolicy),
)
export const closeTrail50SessionHoldDynamicExitPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(closeTrail50SessionHoldDynamicExitPolicy),
)

export type XenonExecutableProfitLockAlpacaReplacement =
  | Extract<XenonExecutableProfitLockStopPlan, { readonly shouldReplace: false }>
  | (Extract<XenonExecutableProfitLockStopPlan, { readonly shouldReplace: true }> & {
      readonly request: AtomicStopReplaceRequest
    })

/**
 * Flag-gated (`xenonExecutableProfitLock`) resting stop-limit PATCH replacement builder for mature
 * directional Xenon positions. Preserves initial stop monotonicity and `$0.01` take-profit separation.
 */
export const planXenonExecutableProfitLockAlpacaReplacement = (input: {
  readonly featureFlags?: BaynFeatureFlags
  readonly quoteTrace: ExecutableProfitLockInput
  readonly protection: DynamicExitSnapshot['protection']
  readonly policy?: XenonExecutableProfitLockPolicy
}): Result.Result<XenonExecutableProfitLockAlpacaReplacement, DynamicExitError> =>
  Result.gen(function* () {
    const { protection, quoteTrace } = input
    const planned = planXenonExecutableProfitLockStopReplacement({
      ...(input.featureFlags === undefined ? {} : { featureFlags: input.featureFlags }),
      quoteTrace: {
        ...quoteTrace,
        initialStopPriceMicros: quoteTrace.initialStopPriceMicros ?? protection.initialStopPriceMicros,
      },
      currentStopPriceMicros: protection.stopPriceMicros,
      currentStopLimitPriceMicros: protection.stopLimitPriceMicros,
      ...(input.policy === undefined ? {} : { policy: input.policy }),
    })
    if (!planned.shouldReplace) return planned
    const long = quoteTrace.side === 'LONG'
    const direction = long ? 1n : -1n
    if (
      protection.takeProfit !== undefined &&
      direction * (protection.takeProfit.priceMicros - planned.stopPriceMicros) < MIN_STOP_SEPARATION_MICROS
    ) {
      return { shouldReplace: false, reason: 'NO_TIGHTENING', trace: planned.trace } as const
    }
    const identity = protection.identity
    if (identity === undefined) {
      return yield* fail('REPLACE_REQUEST_REJECTED', 'active stop has no broker identity')
    }
    const positionSide = long ? PositionSide.Long : PositionSide.Short
    const { brokerOrderId, currentClientOrderId, existingClientOrderIds } = identity
    const { stopPriceMicros, stopLimitPriceMicros } = planned
    const clientOrderId = yield* deriveStopReplaceClientOrderId({
      brokerOrderId,
      symbol: quoteTrace.symbol,
      side: positionSide,
      stopPriceMicros,
      stopLimitPriceMicros,
    }).pipe(
      Result.mapError(
        (error) =>
          new DynamicExitError({
            reason: 'REPLACE_REQUEST_REJECTED',
            message: error.message,
          }),
      ),
    )
    if (clientOrderId === currentClientOrderId || existingClientOrderIds?.includes(clientOrderId) === true) {
      return yield* fail('REPLACE_REQUEST_REJECTED', 'derived client order ID collides with an observed order')
    }
    const path = replaceOrderPath(brokerOrderId)
    const body = {
      stop_price: microsToAlpacaDecimal(stopPriceMicros),
      limit_price: microsToAlpacaDecimal(stopLimitPriceMicros),
      client_order_id: clientOrderId,
    }
    const wire = { method: 'PATCH' as const, path, body }
    const requestHash = yield* canonicalHashV1Result(wire).pipe(
      Result.mapError(
        () =>
          new DynamicExitError({
            reason: 'REPLACE_REQUEST_REJECTED',
            message: 'could not hash the profit-lock replacement request',
          }),
      ),
    )
    const request: AtomicStopReplaceRequest = {
      ...wire,
      requestHash,
      brokerOrderId,
      symbol: quoteTrace.symbol,
      positionSide,
      orderSide: exitOrderSideForPosition(positionSide),
      currentStopPriceMicros: protection.stopPriceMicros,
      stopPriceMicros,
      stopLimitPriceMicros,
      ...(protection.takeProfit === undefined ? {} : { takeProfitLimitPriceMicros: protection.takeProfit.priceMicros }),
      clientOrderId,
    }
    return { ...planned, request }
  })
