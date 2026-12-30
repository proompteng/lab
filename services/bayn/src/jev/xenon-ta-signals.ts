import { Result, Schema } from 'effect'

import { taSignalsTopic, type TaSignalImbalance } from '../market-data/streaming/ta-signal'
import {
  TaSignalReceiptSchema,
  TaSignalsSnapshotEvidenceSchema,
  taSignalPt1sMaximumAgeMs,
  verifyRecordedTaSignalReceipt,
  type TaSignalReceipt,
  type TaSignalsSnapshotEvidence,
} from '../market-data/streaming/ta-signals-projection'
import { SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { JevContractError } from './contract'
import { parseUtcNanos } from './xenon-observed-market'

export const TA_SIGNALS_TOPIC = taSignalsTopic
export const XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION = 'bayn.xenon-ta-signals-evidence.v2' as const
export const TA_SIGNALS_CONTEXT_MAX_BYTES = 450 as const
export const TA_SIGNALS_PT1S_MAX_AGE_MS = taSignalPt1sMaximumAgeMs

export { TaSignalReceiptSchema, TaSignalsSnapshotEvidenceSchema }
export type { TaSignalReceipt, TaSignalsSnapshotEvidence }

const PT1S_DURATION_NANOS = 1_000_000_000n
const PT1M_DURATION_NANOS = 60_000_000_000n
const PT1S_MAX_AGE_NANOS = BigInt(taSignalPt1sMaximumAgeMs) * 1_000_000n
const SQRT_60 = Math.sqrt(60)

const NonNegativeFiniteSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveFiniteSchema = Schema.Finite.check(Schema.isGreaterThan(0))

const TaSignalEmaSchema = Schema.Struct({
  ema12: PositiveFiniteSchema,
  ema26: PositiveFiniteSchema,
})
const TaSignalMacdSchema = Schema.Struct({
  macd: Schema.Finite,
  signal: Schema.Finite,
  hist: Schema.Finite,
})
const TaSignalBollingerSchema = Schema.Struct({
  mid: PositiveFiniteSchema,
  upper: PositiveFiniteSchema,
  lower: Schema.Finite,
}).check(
  Schema.makeFilter((b) => b.lower <= b.mid && b.mid <= b.upper, {
    expected: 'ordered Bollinger bands lower <= mid <= upper',
  }),
)
const TaSignalVwapSchema = Schema.Struct({
  session: PositiveFiniteSchema,
  w5m: Schema.NullOr(PositiveFiniteSchema),
})
const TaSignalVolRealizedSchema = Schema.Struct({
  w60s: NonNegativeFiniteSchema,
})
const TaSignalImbalanceSchema = Schema.Struct({
  spread: NonNegativeFiniteSchema,
  bidPx: PositiveFiniteSchema,
  askPx: PositiveFiniteSchema,
  bidSz: PositiveFiniteSchema,
  askSz: PositiveFiniteSchema,
}).check(
  Schema.makeFilter(
    (v) =>
      v.askPx >= v.bidPx &&
      Number.isFinite(v.bidPx * v.bidSz + v.askPx * v.askSz) &&
      v.bidPx * v.bidSz + v.askPx * v.askSz > 0,
    { expected: 'two-sided positive non-crossed top-of-book depth' },
  ),
)

const CanonicalTaInstantSchema = Schema.String.check(
  Schema.makeFilter((value) => parseUtcNanos(value) !== null, {
    expected: 'a canonical UTC instant with millisecond or nanosecond precision',
  }),
)

const EnvelopeReceiptFields = {
  partition: TaSignalReceiptSchema.fields.partition,
  offset: TaSignalReceiptSchema.fields.offset,
  sequence: TaSignalReceiptSchema.fields.sequence,
  availableAtMs: TaSignalReceiptSchema.fields.availableAtMs,
  seq: Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)$/)),
  eventTs: CanonicalTaInstantSchema,
  ingestTs: CanonicalTaInstantSchema,
  windowStart: CanonicalTaInstantSchema,
  windowEnd: CanonicalTaInstantSchema,
} as const

export const ObservedTaSignalPt1sSchema = Schema.Struct({
  ...EnvelopeReceiptFields,
  ema: Schema.NullOr(TaSignalEmaSchema),
  macd: Schema.NullOr(TaSignalMacdSchema),
  rsi14: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  boll: Schema.NullOr(TaSignalBollingerSchema),
  vwap: Schema.NullOr(TaSignalVwapSchema),
  volRealized: Schema.NullOr(TaSignalVolRealizedSchema),
  imbalance: Schema.NullOr(TaSignalImbalanceSchema),
})
export type ObservedTaSignalPt1s = typeof ObservedTaSignalPt1sSchema.Type

export const ObservedTaSignalPt1mSchema = Schema.Struct({
  ...EnvelopeReceiptFields,
  imbalance: TaSignalImbalanceSchema,
})
export type ObservedTaSignalPt1m = typeof ObservedTaSignalPt1mSchema.Type

export const TaEndDepthCadenceSchema = Schema.Literals(['SECOND', 'MINUTE', 'UNAVAILABLE'])
export type TaEndDepthCadence = typeof TaEndDepthCadenceSchema.Type

export const ObservedTaSignalEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION),
  topic: Schema.Literal(taSignalsTopic),
  feed: Schema.Literal('iex'),
  symbol: SymbolSchema,
  cutoffAt: UtcInstantSchema,
  windowEndAt: UtcInstantSchema,
  pt1s: Schema.NullOr(ObservedTaSignalPt1sSchema),
  pt1m: Schema.NullOr(ObservedTaSignalPt1mSchema),
  endDepthCadence: TaEndDepthCadenceSchema,
})
export type ObservedTaSignalEvidence = typeof ObservedTaSignalEvidenceSchema.Type

export const TaVwapPostureSchema = Schema.Literals([
  'FAVORABLE_FAR',
  'FAVORABLE',
  'FAVORABLE_SLIGHT',
  'AT',
  'ADVERSE_SLIGHT',
  'ADVERSE',
  'ADVERSE_FAR',
  'UNAVAILABLE',
])
export const TaTrendConfirmationSchema = Schema.Literals(['CONFIRMING', 'MIXED', 'OPPOSING', 'UNAVAILABLE'])
export const TaOscillatorPostureSchema = Schema.Literals([
  'OVEREXTENDED',
  'STRETCHED',
  'NEUTRAL',
  'MIXED',
  'UNSTRETCHED',
  'UNAVAILABLE',
])
export const TaVolatilityStateSchema = Schema.Literals(['QUIET', 'NORMAL', 'ELEVATED', 'HIGH', 'UNAVAILABLE'])
export const TaEndDepthBalanceSchema = Schema.Literals([
  'FAVORABLE_HEAVY',
  'FAVORABLE_LEAN',
  'BALANCED',
  'ADVERSE_LEAN',
  'ADVERSE_HEAVY',
  'UNAVAILABLE',
])

export const TaSignalsContextSchema = Schema.Struct({
  secondFiveMinuteVwapPosture: TaVwapPostureSchema,
  secondSessionVwapPosture: TaVwapPostureSchema,
  secondTrendConfirmation: TaTrendConfirmationSchema,
  secondOscillatorPosture: TaOscillatorPostureSchema,
  secondVolatilityState: TaVolatilityStateSchema,
  endDepthBalance: TaEndDepthBalanceSchema,
  endDepthCadence: TaEndDepthCadenceSchema,
}).check(
  Schema.makeFilter((ctx) => (ctx.endDepthBalance === 'UNAVAILABLE') === (ctx.endDepthCadence === 'UNAVAILABLE'), {
    expected: 'endDepthBalance and endDepthCadence must agree on availability',
  }),
)
export type XenonTaSignalsContext = typeof TaSignalsContextSchema.Type

export const UNAVAILABLE_TA_SIGNALS_CONTEXT: XenonTaSignalsContext = Object.freeze({
  secondFiveMinuteVwapPosture: 'UNAVAILABLE',
  secondSessionVwapPosture: 'UNAVAILABLE',
  secondTrendConfirmation: 'UNAVAILABLE',
  secondOscillatorPosture: 'UNAVAILABLE',
  secondVolatilityState: 'UNAVAILABLE',
  endDepthBalance: 'UNAVAILABLE',
  endDepthCadence: 'UNAVAILABLE',
})

const decodeManifestTaSignals = Schema.decodeUnknownResult(TaSignalsSnapshotEvidenceSchema, strictParseOptions)
const decodeEvidence = Schema.decodeUnknownResult(ObservedTaSignalEvidenceSchema, strictParseOptions)

/** `decodeTaSignal` allows one-sided / zero-size quotes; top-of-book depth balance requires positive two-sided quotes. */
const eligibleEndDepthImbalance = (imb: TaSignalImbalance | null): TaSignalImbalance | null => {
  if (imb === null || imb.bidPx <= 0 || imb.askPx <= 0 || imb.bidSz <= 0 || imb.askSz <= 0) return null
  const totalNotional = imb.bidPx * imb.bidSz + imb.askPx * imb.askSz
  if (!Number.isFinite(totalNotional) || totalNotional <= 0) return null
  return Object.freeze({
    spread: imb.spread,
    bidPx: imb.bidPx,
    askPx: imb.askPx,
    bidSz: imb.bidSz,
    askSz: imb.askSz,
  })
}

type SelectedEndDepth =
  | { readonly cadence: 'SECOND' | 'MINUTE'; readonly imbalance: TaSignalImbalance }
  | { readonly cadence: 'UNAVAILABLE'; readonly imbalance: null }

const selectEndDepth = (pt1s: ObservedTaSignalPt1s | null, pt1m: ObservedTaSignalPt1m | null): SelectedEndDepth => {
  const pt1sImbalance = pt1s?.imbalance ?? null
  const pt1mImbalance = pt1m?.imbalance ?? null
  if (pt1sImbalance === null && pt1mImbalance === null) return { cadence: 'UNAVAILABLE', imbalance: null }
  if (pt1sImbalance !== null && pt1mImbalance === null) return { cadence: 'SECOND', imbalance: pt1sImbalance }
  if (pt1sImbalance === null && pt1mImbalance !== null) return { cadence: 'MINUTE', imbalance: pt1mImbalance }
  // Compare bar-close event-time (windowEndNanos, when Flink snapshots top-of-book quote).
  // On exact windowEndNanos tie, prefer finer PT1S cadence deterministically.
  const pt1sEndNanos = parseUtcNanos(pt1s!.windowEnd)!
  const pt1mEndNanos = parseUtcNanos(pt1m!.windowEnd)!
  if (pt1sEndNanos >= pt1mEndNanos) return { cadence: 'SECOND', imbalance: pt1sImbalance! }
  return { cadence: 'MINUTE', imbalance: pt1mImbalance! }
}

interface ParsedBounds {
  readonly sessionOpenNanos: bigint
  readonly sessionCloseNanos: bigint
  readonly windowEndNanos: bigint
  readonly observedNanos: bigint
  readonly sessionOpenMs: number
  readonly sessionCloseMs: number
  readonly observedMs: number
}

const parseBounds = (input: {
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly windowEndAt: string
  readonly observedAt: string
}): ParsedBounds | undefined => {
  const sessionOpenNanos = parseUtcNanos(input.sessionOpenAt)
  const sessionCloseNanos = parseUtcNanos(input.sessionCloseAt)
  const windowEndNanos = parseUtcNanos(input.windowEndAt)
  const observedNanos = parseUtcNanos(input.observedAt)
  if (
    sessionOpenNanos === null ||
    sessionCloseNanos === null ||
    windowEndNanos === null ||
    observedNanos === null ||
    sessionOpenNanos >= sessionCloseNanos ||
    windowEndNanos <= sessionOpenNanos ||
    windowEndNanos > sessionCloseNanos ||
    observedNanos < windowEndNanos
  ) {
    return undefined
  }
  return {
    sessionOpenNanos,
    sessionCloseNanos,
    windowEndNanos,
    observedNanos,
    sessionOpenMs: Number(sessionOpenNanos / 1_000_000n),
    sessionCloseMs: Number(sessionCloseNanos / 1_000_000n),
    observedMs: Number(observedNanos / 1_000_000n),
  }
}

type SortKey = {
  readonly windowEndNanos: bigint
  readonly ingestNanos: bigint
  readonly partition: number
  readonly offset: bigint
  readonly seq: bigint
  readonly availableAtMs: number
  readonly sequence: number
}

/** Matches `compareTaSignalRevisions` in `ta-signals-projection.ts` for symmetric replay order. */
const isLaterSortKey = (candidate: SortKey, current: SortKey): boolean => {
  if (candidate.windowEndNanos !== current.windowEndNanos) return candidate.windowEndNanos > current.windowEndNanos
  if (candidate.ingestNanos !== current.ingestNanos) return candidate.ingestNanos > current.ingestNanos
  if (candidate.partition !== current.partition) return candidate.partition > current.partition
  if (candidate.offset !== current.offset) return candidate.offset > current.offset
  if (candidate.seq !== current.seq) return candidate.seq > current.seq
  if (candidate.availableAtMs !== current.availableAtMs) return candidate.availableAtMs > current.availableAtMs
  return candidate.sequence > current.sequence
}

const isWithinCausalCut = (
  availableAtMs: number,
  eventNanos: bigint,
  ingestNanos: bigint,
  windowStartNanos: bigint,
  windowEndNanos: bigint,
  size: 'PT1S' | 'PT1M',
  bounds: ParsedBounds,
): boolean => {
  if (
    availableAtMs < bounds.sessionOpenMs ||
    availableAtMs > bounds.sessionCloseMs ||
    availableAtMs > bounds.observedMs ||
    windowStartNanos < bounds.sessionOpenNanos ||
    windowEndNanos > bounds.sessionCloseNanos ||
    eventNanos > bounds.observedNanos ||
    ingestNanos > bounds.observedNanos ||
    windowEndNanos > bounds.observedNanos
  ) {
    return false
  }
  if (size === 'PT1S') {
    return bounds.observedNanos - windowEndNanos <= PT1S_MAX_AGE_NANOS
  }
  return windowEndNanos === bounds.windowEndNanos
}

/** Validates persisted JSON receipts (which bypass Avro decode) for alignment, duration, eventTs, and causal cut. */
const validatePersistedReceiptTiming = (
  receipt: {
    readonly availableAtMs: number
    readonly eventTs: string
    readonly ingestTs: string
    readonly windowStart: string
    readonly windowEnd: string
  },
  size: 'PT1S' | 'PT1M',
  bounds: ParsedBounds,
): boolean => {
  const eventNanos = parseUtcNanos(receipt.eventTs)
  const ingestNanos = parseUtcNanos(receipt.ingestTs)
  const windowStartNanos = parseUtcNanos(receipt.windowStart)
  const windowEndNanos = parseUtcNanos(receipt.windowEnd)
  if (eventNanos === null || ingestNanos === null || windowStartNanos === null || windowEndNanos === null) {
    return false
  }
  const expectedDuration = size === 'PT1S' ? PT1S_DURATION_NANOS : PT1M_DURATION_NANOS
  const expectedEventNanos = size === 'PT1S' ? windowEndNanos : windowStartNanos
  if (
    windowEndNanos - windowStartNanos !== expectedDuration ||
    windowStartNanos % expectedDuration !== 0n ||
    eventNanos !== expectedEventNanos
  ) {
    return false
  }
  return isWithinCausalCut(
    receipt.availableAtMs,
    eventNanos,
    ingestNanos,
    windowStartNanos,
    windowEndNanos,
    size,
    bounds,
  )
}

/**
 * Extracts at most the latest causal, fresh `PT1S` and `PT1M` (imbalance-only) signal records
 * for one IEX equity symbol from `manifest.streaming.taSignals` via `verifyRecordedTaSignalReceipt`.
 */
export const buildObservedTaSignalEvidenceFromManifest = (input: {
  readonly feed: string
  readonly symbol: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly windowEndAt: string
  readonly observedAt: string
  readonly manifestTaSignals: TaSignalsSnapshotEvidence | unknown
}): Result.Result<ObservedTaSignalEvidence, JevContractError> =>
  Result.gen(function* () {
    if (input.feed !== 'iex') {
      return yield* Result.fail(
        new JevContractError({ message: `TA signal evidence requires IEX equity feed, got ${input.feed}` }),
      )
    }
    const bounds = parseBounds(input)
    if (bounds === undefined) {
      return yield* Result.fail(
        new JevContractError({ message: `Invalid session bounds for TA signal evidence (${input.symbol})` }),
      )
    }
    const empty: ObservedTaSignalEvidence = Object.freeze({
      schemaVersion: XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION,
      topic: taSignalsTopic,
      feed: 'iex' as const,
      symbol: input.symbol,
      cutoffAt: input.observedAt,
      windowEndAt: input.windowEndAt,
      pt1s: null,
      pt1m: null,
      endDepthCadence: 'UNAVAILABLE',
    })
    if (input.manifestTaSignals === undefined) return empty

    const manifest = yield* decodeManifestTaSignals(input.manifestTaSignals).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid manifest.streaming.taSignals', cause })),
    )
    if (manifest.topic !== taSignalsTopic) {
      return yield* Result.fail(
        new JevContractError({
          message: `Unexpected TA signal topic ${manifest.topic}; expected ${taSignalsTopic}`,
        }),
      )
    }
    if (manifest.records.length === 0) return empty

    let bestPt1s: { readonly key: SortKey; readonly value: ObservedTaSignalPt1s } | undefined
    let bestPt1m: { readonly key: SortKey; readonly value: ObservedTaSignalPt1m | null } | undefined

    for (const record of manifest.records) {
      if (record.symbol !== input.symbol) continue
      const decoded = yield* verifyRecordedTaSignalReceipt(record).pipe(
        Result.mapError(
          (message) =>
            new JevContractError({ message: `Failed to verify TA signal receipt for ${input.symbol}: ${message}` }),
        ),
      )
      const eventNanos = parseUtcNanos(decoded.eventTs)!
      const ingestNanos = parseUtcNanos(decoded.ingestTs)!
      const windowStartNanos = parseUtcNanos(decoded.window.start)!
      const windowEndNanos = parseUtcNanos(decoded.window.end)!
      if (
        !isWithinCausalCut(
          record.availableAtMs,
          eventNanos,
          ingestNanos,
          windowStartNanos,
          windowEndNanos,
          decoded.window.size,
          bounds,
        )
      ) {
        continue
      }

      const key: SortKey = {
        windowEndNanos,
        ingestNanos,
        partition: record.partition,
        offset: BigInt(record.offset),
        seq: BigInt(decoded.seq),
        availableAtMs: record.availableAtMs,
        sequence: record.sequence,
      }

      if (decoded.window.size === 'PT1S') {
        if (bestPt1s !== undefined && !isLaterSortKey(key, bestPt1s.key)) continue
        bestPt1s = {
          key,
          value: Object.freeze({
            partition: record.partition,
            offset: record.offset,
            sequence: record.sequence,
            availableAtMs: record.availableAtMs,
            seq: decoded.seq,
            eventTs: decoded.eventTs,
            ingestTs: decoded.ingestTs,
            windowStart: decoded.window.start,
            windowEnd: decoded.window.end,
            ema: decoded.ema === null ? null : Object.freeze({ ema12: decoded.ema.ema12, ema26: decoded.ema.ema26 }),
            macd:
              decoded.macd === null
                ? null
                : Object.freeze({ macd: decoded.macd.macd, signal: decoded.macd.signal, hist: decoded.macd.hist }),
            rsi14: decoded.rsi14,
            boll:
              decoded.boll === null
                ? null
                : Object.freeze({ mid: decoded.boll.mid, upper: decoded.boll.upper, lower: decoded.boll.lower }),
            vwap:
              decoded.vwap === null ? null : Object.freeze({ session: decoded.vwap.session, w5m: decoded.vwap.w5m }),
            volRealized: decoded.volRealized === null ? null : Object.freeze({ w60s: decoded.volRealized.w60s }),
            imbalance: eligibleEndDepthImbalance(decoded.imbalance),
          }),
        }
      } else {
        if (bestPt1m !== undefined && !isLaterSortKey(key, bestPt1m.key)) continue
        const imbalance = eligibleEndDepthImbalance(decoded.imbalance)
        bestPt1m = {
          key,
          value:
            imbalance === null
              ? null
              : Object.freeze({
                  partition: record.partition,
                  offset: record.offset,
                  sequence: record.sequence,
                  availableAtMs: record.availableAtMs,
                  seq: decoded.seq,
                  eventTs: decoded.eventTs,
                  ingestTs: decoded.ingestTs,
                  windowStart: decoded.window.start,
                  windowEnd: decoded.window.end,
                  imbalance,
                }),
        }
      }
    }

    const pt1s = bestPt1s?.value ?? null
    const pt1m = bestPt1m?.value ?? null
    const endDepth = selectEndDepth(pt1s, pt1m)
    return Object.freeze({
      ...empty,
      pt1s,
      pt1m,
      endDepthCadence: endDepth.cadence,
    })
  })

/** Re-validates persisted TA signal evidence for sealed request replay and tamper rejection. */
export const verifyObservedTaSignalEvidence = (
  raw: unknown,
  expected: {
    readonly feed: string
    readonly symbol: string
    readonly sessionOpenAt: string
    readonly sessionCloseAt: string
    readonly windowEndAt: string
    readonly observedAt: string
  },
): ObservedTaSignalEvidence | undefined => {
  if (expected.feed !== 'iex') return undefined
  const bounds = parseBounds(expected)
  if (bounds === undefined) return undefined
  const decoded = decodeEvidence(raw)
  if (Result.isFailure(decoded)) return undefined
  const evidence = decoded.success
  if (
    evidence.feed !== expected.feed ||
    evidence.symbol !== expected.symbol ||
    evidence.cutoffAt !== expected.observedAt ||
    evidence.windowEndAt !== expected.windowEndAt
  ) {
    return undefined
  }
  if (evidence.pt1s !== null && !validatePersistedReceiptTiming(evidence.pt1s, 'PT1S', bounds)) return undefined
  if (evidence.pt1m !== null && !validatePersistedReceiptTiming(evidence.pt1m, 'PT1M', bounds)) return undefined
  const selected = selectEndDepth(evidence.pt1s, evidence.pt1m)
  if (evidence.endDepthCadence !== selected.cadence) return undefined
  return evidence
}

const classifyVwapPosture = (
  referencePrice: number,
  vwap: number | null | undefined,
  side: 'LONG' | 'SHORT',
): XenonTaSignalsContext['secondSessionVwapPosture'] => {
  if (!Number.isFinite(referencePrice) || referencePrice <= 0 || vwap === null || vwap === undefined) {
    return 'UNAVAILABLE'
  }
  const rawBps = ((referencePrice - vwap) / vwap) * 10_000
  if (!Number.isFinite(rawBps)) return 'UNAVAILABLE'
  const alignedBps = side === 'LONG' ? rawBps : -rawBps
  if (alignedBps === 0) return 'AT'
  if (alignedBps > 0) {
    return alignedBps < 15 ? 'FAVORABLE_SLIGHT' : alignedBps < 40 ? 'FAVORABLE' : 'FAVORABLE_FAR'
  }
  return alignedBps > -15 ? 'ADVERSE_SLIGHT' : alignedBps > -40 ? 'ADVERSE' : 'ADVERSE_FAR'
}

const classifyTrendConfirmation = (
  pt1s: ObservedTaSignalPt1s | null,
  side: 'LONG' | 'SHORT',
): XenonTaSignalsContext['secondTrendConfirmation'] => {
  if (pt1s === null) return 'UNAVAILABLE'
  const sign = side === 'LONG' ? 1 : -1
  const votes: number[] = []
  if (pt1s.ema !== null) votes.push(Math.sign(pt1s.ema.ema12 - pt1s.ema.ema26) * sign)
  if (pt1s.macd !== null) votes.push(Math.sign(pt1s.macd.hist) * sign)
  if (votes.length === 0) return 'UNAVAILABLE'
  const hasFav = votes.some((v) => v > 0)
  const hasAdv = votes.some((v) => v < 0)
  if (hasFav && hasAdv) return 'MIXED'
  if (hasFav) return 'CONFIRMING'
  if (hasAdv) return 'OPPOSING'
  return 'MIXED'
}

type OscillatorReading = 'OVEREXTENDED' | 'STRETCHED' | 'NEUTRAL' | 'UNSTRETCHED'

const classifyOscillatorPosture = (
  pt1s: ObservedTaSignalPt1s | null,
  side: 'LONG' | 'SHORT',
  referencePrice: number,
): XenonTaSignalsContext['secondOscillatorPosture'] => {
  if (pt1s === null) return 'UNAVAILABLE'
  const readings: OscillatorReading[] = []
  if (pt1s.rsi14 !== null) {
    const rsi = pt1s.rsi14
    if (side === 'LONG') {
      readings.push(rsi >= 80 ? 'OVEREXTENDED' : rsi >= 70 ? 'STRETCHED' : rsi <= 30 ? 'UNSTRETCHED' : 'NEUTRAL')
    } else {
      readings.push(rsi <= 20 ? 'OVEREXTENDED' : rsi <= 30 ? 'STRETCHED' : rsi >= 70 ? 'UNSTRETCHED' : 'NEUTRAL')
    }
  }
  const boll = pt1s.boll
  if (boll !== null && Number.isFinite(referencePrice) && referencePrice > 0 && boll.upper > boll.lower) {
    const pos = (referencePrice - boll.lower) / (boll.upper - boll.lower)
    const alignedPos = side === 'LONG' ? pos : 1 - pos
    readings.push(
      alignedPos > 1 ? 'OVEREXTENDED' : alignedPos >= 0.8 ? 'STRETCHED' : alignedPos <= 0.2 ? 'UNSTRETCHED' : 'NEUTRAL',
    )
  }
  if (readings.length === 0) return 'UNAVAILABLE'
  if (readings.length === 1) return readings[0]!
  return readings[0] === readings[1] ? readings[0]! : 'MIXED'
}

const classifyVolatilityState = (pt1s: ObservedTaSignalPt1s | null): XenonTaSignalsContext['secondVolatilityState'] => {
  if (pt1s === null || pt1s.volRealized === null) return 'UNAVAILABLE'
  const scaledPpm = pt1s.volRealized.w60s * SQRT_60 * 1_000_000
  if (!Number.isFinite(scaledPpm)) return 'UNAVAILABLE'
  if (scaledPpm <= 1_000) return 'QUIET'
  if (scaledPpm <= 2_000) return 'NORMAL'
  if (scaledPpm <= 4_000) return 'ELEVATED'
  return 'HIGH'
}

const classifyEndDepthBalance = (
  imb: TaSignalImbalance | null,
  side: 'LONG' | 'SHORT',
): XenonTaSignalsContext['endDepthBalance'] => {
  if (imb === null) return 'UNAVAILABLE'
  const bidNotional = imb.bidPx * imb.bidSz
  const askNotional = imb.askPx * imb.askSz
  const total = bidNotional + askNotional
  if (!Number.isFinite(total) || total <= 0) return 'UNAVAILABLE'
  const aligned = (side === 'LONG' ? 1 : -1) * ((bidNotional - askNotional) / total)
  if (!Number.isFinite(aligned)) return 'UNAVAILABLE'
  if (aligned >= 0.5) return 'FAVORABLE_HEAVY'
  if (aligned >= 0.15) return 'FAVORABLE_LEAN'
  if (aligned > -0.15) return 'BALANCED'
  if (aligned > -0.5) return 'ADVERSE_LEAN'
  return 'ADVERSE_HEAVY'
}

/**
 * Maps verified `PT1S` and `PT1M` (imbalance-only) TA evidence into compact directional
 * categorical context for `v60_order_flow`. Missing or null groups remain `'UNAVAILABLE'`.
 */
export const classifyTaSignalsContext = (input: {
  readonly evidence: ObservedTaSignalEvidence | undefined
  readonly side: 'LONG' | 'SHORT'
  readonly referencePrice: number
}): XenonTaSignalsContext => {
  const { evidence, side, referencePrice } = input
  if (evidence === undefined) return UNAVAILABLE_TA_SIGNALS_CONTEXT
  const endDepth = selectEndDepth(evidence.pt1s, evidence.pt1m)
  return Object.freeze({
    secondFiveMinuteVwapPosture: classifyVwapPosture(referencePrice, evidence.pt1s?.vwap?.w5m, side),
    secondSessionVwapPosture: classifyVwapPosture(referencePrice, evidence.pt1s?.vwap?.session, side),
    secondTrendConfirmation: classifyTrendConfirmation(evidence.pt1s, side),
    secondOscillatorPosture: classifyOscillatorPosture(evidence.pt1s, side, referencePrice),
    secondVolatilityState: classifyVolatilityState(evidence.pt1s),
    endDepthBalance: classifyEndDepthBalance(endDepth.imbalance, side),
    endDepthCadence: endDepth.cadence,
  })
}
