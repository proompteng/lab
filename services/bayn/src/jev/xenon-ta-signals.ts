import { Result, Schema } from 'effect'

import type { MarketFeatureFailure } from '../market-data/features/feature-core'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import { parseUtcNanos } from './xenon-observed-market'

export const TA_SIGNALS_TOPIC = 'torghut.ta.signals.v1' as const
export const XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION = 'bayn.xenon-ta-signals-evidence.v1' as const
export const TA_SIGNALS_CONTEXT_MAX_BYTES = 450 as const
export const TA_SIGNALS_PT1S_MAX_AGE_MS = 60_000 as const

const PT1S_DURATION_NANOS = 1_000_000_000n
const PT1M_DURATION_NANOS = 60_000_000_000n
const PT1S_MAX_AGE_NANOS = BigInt(TA_SIGNALS_PT1S_MAX_AGE_MS) * 1_000_000n
const MAX_EPOCH_MS = 253_402_300_799_999
const SQRT_60 = Math.sqrt(60)
const CANONICAL_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const TimestampMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_EPOCH_MS))
const NonNegativeFiniteSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveFiniteSchema = Schema.Finite.check(Schema.isGreaterThan(0))

export const TaSignalRecordEnvelopeSchema = Schema.Struct({
  symbol: SymbolSchema,
  partition: NonNegativeIntegerSchema,
  offset: UnsignedMicrosSchema,
  sequence: PositiveIntegerSchema,
  availableAtMs: TimestampMsSchema,
  value: StrictNonEmptyStringSchema,
})
export type TaSignalRecordEnvelope = typeof TaSignalRecordEnvelopeSchema.Type

export const ManifestTaSignalsSchema = Schema.Struct({
  topic: StrictNonEmptyStringSchema,
  records: Schema.Array(TaSignalRecordEnvelopeSchema),
})
export type ManifestTaSignals = typeof ManifestTaSignalsSchema.Type

export interface TaSignalWindow {
  readonly size: 'PT1S' | 'PT1M'
  readonly step?: string | null
  readonly start?: string | null
  readonly end?: string | null
}

export interface TaSignalEma {
  readonly ema12: number
  readonly ema26: number
}

export interface TaSignalMacd {
  readonly macd: number
  readonly signal: number
  readonly hist: number
}

export interface TaSignalBollinger {
  readonly mid: number
  readonly upper: number
  readonly lower: number
}

export interface TaSignalVwap {
  readonly session: number
  readonly w5m?: number | null
}

export interface TaSignalVolRealized {
  readonly w60s: number
}

export interface TaSignalImbalance {
  readonly spread: number
  readonly bidPx: number
  readonly askPx: number
  readonly bidSz: number
  readonly askSz: number
}

/**
 * Contract matching sibling arm `wiredecode`
 * (`services/bayn/src/market-data/streaming/ta-signal.ts`).
 */
export interface TaSignal {
  readonly symbol: string
  readonly seq: number | bigint | string
  readonly eventTs: string
  readonly ingestTs: string
  readonly isFinal?: boolean | null
  readonly source?: string | null
  readonly window?: TaSignalWindow | null
  readonly ema?: TaSignalEma | null
  readonly macd?: TaSignalMacd | null
  readonly rsi14?: number | null
  readonly boll?: TaSignalBollinger | null
  readonly vwap?: TaSignalVwap | null
  readonly volRealized?: TaSignalVolRealized | null
  readonly imbalance?: TaSignalImbalance | null
}

export type TaSignalDecoder = (bytes: Buffer) => Result.Result<TaSignal, MarketFeatureFailure>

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
  lower: PositiveFiniteSchema,
})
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
})

const EnvelopeReceiptFields = {
  partition: NonNegativeIntegerSchema,
  offset: UnsignedMicrosSchema,
  sequence: PositiveIntegerSchema,
  availableAtMs: TimestampMsSchema,
  seq: Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)$/)),
  eventTs: UtcInstantSchema,
  ingestTs: UtcInstantSchema,
  windowStart: UtcInstantSchema,
  windowEnd: UtcInstantSchema,
} as const

export const ObservedTaSignalPt1sSchema = Schema.Struct({
  ...EnvelopeReceiptFields,
  ema: Schema.NullOr(TaSignalEmaSchema),
  macd: Schema.NullOr(TaSignalMacdSchema),
  rsi14: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  boll: Schema.NullOr(TaSignalBollingerSchema),
  vwap: Schema.NullOr(TaSignalVwapSchema),
  volRealized: Schema.NullOr(TaSignalVolRealizedSchema),
})
export type ObservedTaSignalPt1s = typeof ObservedTaSignalPt1sSchema.Type

export const ObservedTaSignalPt1mSchema = Schema.Struct({
  ...EnvelopeReceiptFields,
  imbalance: TaSignalImbalanceSchema,
})
export type ObservedTaSignalPt1m = typeof ObservedTaSignalPt1mSchema.Type

export const ObservedTaSignalEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION),
  topic: Schema.Literal(TA_SIGNALS_TOPIC),
  feed: Schema.Literal('iex'),
  symbol: SymbolSchema,
  cutoffAt: UtcInstantSchema,
  windowEndAt: UtcInstantSchema,
  pt1s: Schema.NullOr(ObservedTaSignalPt1sSchema),
  pt1m: Schema.NullOr(ObservedTaSignalPt1mSchema),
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
export const TaMinuteEndDepthBalanceSchema = Schema.Literals([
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
  minuteEndDepthBalance: TaMinuteEndDepthBalanceSchema,
})
export type XenonTaSignalsContext = typeof TaSignalsContextSchema.Type

export const UNAVAILABLE_TA_SIGNALS_CONTEXT: XenonTaSignalsContext = Object.freeze({
  secondFiveMinuteVwapPosture: 'UNAVAILABLE',
  secondSessionVwapPosture: 'UNAVAILABLE',
  secondTrendConfirmation: 'UNAVAILABLE',
  secondOscillatorPosture: 'UNAVAILABLE',
  secondVolatilityState: 'UNAVAILABLE',
  minuteEndDepthBalance: 'UNAVAILABLE',
})

const decodeManifestTaSignals = Schema.decodeUnknownResult(ManifestTaSignalsSchema, strictParseOptions)
const decodeEvidence = Schema.decodeUnknownResult(ObservedTaSignalEvidenceSchema, strictParseOptions)

const isCanonicalBase64 = (value: string): boolean => {
  if (value.length === 0 || !CANONICAL_BASE64_PATTERN.test(value)) return false
  return Buffer.from(value, 'base64').toString('base64') === value
}

const isPositiveFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const parseSeqBigInt = (raw: number | bigint | string): bigint | null => {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null
  if (typeof raw === 'string' && /^(?:0|[1-9][0-9]*)$/.test(raw)) {
    try {
      return BigInt(raw)
    } catch {
      return null
    }
  }
  return null
}

const validEma = (ema: TaSignalEma | null | undefined): TaSignalEma | null =>
  ema != null && isPositiveFinite(ema.ema12) && isPositiveFinite(ema.ema26)
    ? Object.freeze({ ema12: ema.ema12, ema26: ema.ema26 })
    : null

const validMacd = (macd: TaSignalMacd | null | undefined): TaSignalMacd | null =>
  macd != null && isFiniteNumber(macd.macd) && isFiniteNumber(macd.signal) && isFiniteNumber(macd.hist)
    ? Object.freeze({ macd: macd.macd, signal: macd.signal, hist: macd.hist })
    : null

const validRsi14 = (rsi14: number | null | undefined): number | null =>
  typeof rsi14 === 'number' && Number.isFinite(rsi14) && rsi14 >= 0 && rsi14 <= 100 ? rsi14 : null

const validBollinger = (boll: TaSignalBollinger | null | undefined): TaSignalBollinger | null =>
  boll != null &&
  isPositiveFinite(boll.mid) &&
  isPositiveFinite(boll.upper) &&
  isPositiveFinite(boll.lower) &&
  boll.lower <= boll.mid &&
  boll.mid <= boll.upper
    ? Object.freeze({ mid: boll.mid, upper: boll.upper, lower: boll.lower })
    : null

const validVwap = (
  vwap: TaSignalVwap | null | undefined,
): { readonly session: number; readonly w5m: number | null } | null => {
  if (vwap == null || !isPositiveFinite(vwap.session)) return null
  if (vwap.w5m !== undefined && vwap.w5m !== null && !isPositiveFinite(vwap.w5m)) return null
  return Object.freeze({ session: vwap.session, w5m: vwap.w5m ?? null })
}

const validVolRealized = (vol: TaSignalVolRealized | null | undefined): TaSignalVolRealized | null =>
  vol != null && isNonNegativeFinite(vol.w60s) ? Object.freeze({ w60s: vol.w60s }) : null

const validImbalance = (imb: TaSignalImbalance | null | undefined): TaSignalImbalance | null => {
  if (
    imb == null ||
    !isNonNegativeFinite(imb.spread) ||
    !isPositiveFinite(imb.bidPx) ||
    !isPositiveFinite(imb.askPx) ||
    imb.askPx < imb.bidPx ||
    !isPositiveFinite(imb.bidSz) ||
    !isPositiveFinite(imb.askSz)
  ) {
    return null
  }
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
  readonly seq: bigint
  readonly ingestNanos: bigint
  readonly availableAtMs: number
  readonly offset: bigint
  readonly sequence: number
  readonly partition: number
}

const isLaterSortKey = (candidate: SortKey, current: SortKey): boolean => {
  if (candidate.windowEndNanos !== current.windowEndNanos) return candidate.windowEndNanos > current.windowEndNanos
  if (candidate.seq !== current.seq) return candidate.seq > current.seq
  if (candidate.ingestNanos !== current.ingestNanos) return candidate.ingestNanos > current.ingestNanos
  if (candidate.availableAtMs !== current.availableAtMs) return candidate.availableAtMs > current.availableAtMs
  if (candidate.offset !== current.offset) return candidate.offset > current.offset
  if (candidate.sequence !== current.sequence) return candidate.sequence > current.sequence
  return candidate.partition > current.partition
}

const validateReceiptTiming = (
  receipt: {
    readonly availableAtMs: number
    readonly seq: number | bigint | string
    readonly eventTs: string
    readonly ingestTs: string
    readonly windowStart: string
    readonly windowEnd: string
  },
  size: 'PT1S' | 'PT1M',
  bounds: ParsedBounds,
):
  | {
      readonly ok: true
      readonly seq: bigint
      readonly ingestNanos: bigint
      readonly windowEndNanos: bigint
    }
  | { readonly ok: false } => {
  if (
    !Number.isSafeInteger(receipt.availableAtMs) ||
    receipt.availableAtMs < bounds.sessionOpenMs ||
    receipt.availableAtMs > bounds.sessionCloseMs ||
    receipt.availableAtMs > bounds.observedMs
  ) {
    return { ok: false }
  }
  const seq = parseSeqBigInt(receipt.seq)
  const eventNanos = parseUtcNanos(receipt.eventTs)
  const ingestNanos = parseUtcNanos(receipt.ingestTs)
  const windowStartNanos = parseUtcNanos(receipt.windowStart)
  const windowEndNanos = parseUtcNanos(receipt.windowEnd)
  if (
    seq === null ||
    eventNanos === null ||
    ingestNanos === null ||
    windowStartNanos === null ||
    windowEndNanos === null
  ) {
    return { ok: false }
  }
  const expectedDuration = size === 'PT1S' ? PT1S_DURATION_NANOS : PT1M_DURATION_NANOS
  if (
    windowEndNanos - windowStartNanos !== expectedDuration ||
    windowStartNanos < bounds.sessionOpenNanos ||
    windowEndNanos > bounds.sessionCloseNanos ||
    eventNanos > bounds.observedNanos ||
    ingestNanos > bounds.observedNanos ||
    windowEndNanos > bounds.observedNanos
  ) {
    return { ok: false }
  }
  if (size === 'PT1S') {
    if (
      windowEndNanos < bounds.windowEndNanos - PT1M_DURATION_NANOS ||
      bounds.observedNanos - windowEndNanos > PT1S_MAX_AGE_NANOS
    ) {
      return { ok: false }
    }
  } else if (windowEndNanos !== bounds.windowEndNanos) {
    return { ok: false }
  }
  return { ok: true, seq, ingestNanos, windowEndNanos }
}

/**
 * Extracts at most the latest causal, fresh `PT1S` and `PT1M` (imbalance-only) signal records
 * for one IEX equity symbol from `manifest.streaming.taSignals`.
 */
export const buildObservedTaSignalEvidenceFromManifest = (input: {
  readonly feed: string
  readonly symbol: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly windowEndAt: string
  readonly observedAt: string
  readonly manifestTaSignals: unknown
  readonly decodeTaSignal?: TaSignalDecoder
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
      topic: TA_SIGNALS_TOPIC,
      feed: 'iex' as const,
      symbol: input.symbol,
      cutoffAt: input.observedAt,
      windowEndAt: input.windowEndAt,
      pt1s: null,
      pt1m: null,
    })
    if (input.manifestTaSignals === undefined) return empty

    const manifest = yield* decodeManifestTaSignals(input.manifestTaSignals).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid manifest.streaming.taSignals', cause })),
    )
    if (manifest.topic !== TA_SIGNALS_TOPIC) {
      return yield* Result.fail(
        new JevContractError({
          message: `Unexpected TA signal topic ${manifest.topic}; expected ${TA_SIGNALS_TOPIC}`,
        }),
      )
    }
    if (manifest.records.length === 0) return empty
    if (input.decodeTaSignal === undefined) {
      return yield* Result.fail(
        new JevContractError({
          message: 'manifest.streaming.taSignals contains records but no decodeTaSignal decoder was provided',
        }),
      )
    }

    let bestPt1s: { readonly key: SortKey; readonly value: ObservedTaSignalPt1s } | undefined
    let bestPt1m: { readonly key: SortKey; readonly value: ObservedTaSignalPt1m } | undefined

    for (const record of manifest.records) {
      if (record.symbol !== input.symbol) continue
      if (!isCanonicalBase64(record.value)) {
        return yield* Result.fail(
          new JevContractError({ message: `Non-canonical base64 TA signal payload for ${input.symbol}` }),
        )
      }
      const bytes = Buffer.from(record.value, 'base64')
      const decoded = yield* input
        .decodeTaSignal(bytes)
        .pipe(
          Result.mapError(
            (cause) => new JevContractError({ message: `Failed to decode TA signal frame for ${input.symbol}`, cause }),
          ),
        )
      if (decoded.symbol !== record.symbol) {
        return yield* Result.fail(
          new JevContractError({
            message: `TA signal symbol mismatch: envelope=${record.symbol}, payload=${decoded.symbol}`,
          }),
        )
      }
      if (decoded.isFinal === false) continue
      const win = decoded.window
      if (win == null || (win.size !== 'PT1S' && win.size !== 'PT1M')) continue
      if (typeof win.start !== 'string' || typeof win.end !== 'string') continue

      const timing = validateReceiptTiming(
        {
          availableAtMs: record.availableAtMs,
          seq: decoded.seq,
          eventTs: decoded.eventTs,
          ingestTs: decoded.ingestTs,
          windowStart: win.start,
          windowEnd: win.end,
        },
        win.size,
        bounds,
      )
      if (!timing.ok) continue

      const key: SortKey = {
        windowEndNanos: timing.windowEndNanos,
        seq: timing.seq,
        ingestNanos: timing.ingestNanos,
        availableAtMs: record.availableAtMs,
        offset: BigInt(record.offset),
        sequence: record.sequence,
        partition: record.partition,
      }

      if (win.size === 'PT1S') {
        if (bestPt1s !== undefined && !isLaterSortKey(key, bestPt1s.key)) continue
        bestPt1s = {
          key,
          value: Object.freeze({
            partition: record.partition,
            offset: record.offset,
            sequence: record.sequence,
            availableAtMs: record.availableAtMs,
            seq: timing.seq.toString(),
            eventTs: decoded.eventTs,
            ingestTs: decoded.ingestTs,
            windowStart: win.start,
            windowEnd: win.end,
            ema: validEma(decoded.ema),
            macd: validMacd(decoded.macd),
            rsi14: validRsi14(decoded.rsi14),
            boll: validBollinger(decoded.boll),
            vwap: validVwap(decoded.vwap),
            volRealized: validVolRealized(decoded.volRealized),
          }),
        }
      } else {
        const imbalance = validImbalance(decoded.imbalance)
        if (imbalance === null) continue
        if (bestPt1m !== undefined && !isLaterSortKey(key, bestPt1m.key)) continue
        bestPt1m = {
          key,
          value: Object.freeze({
            partition: record.partition,
            offset: record.offset,
            sequence: record.sequence,
            availableAtMs: record.availableAtMs,
            seq: timing.seq.toString(),
            eventTs: decoded.eventTs,
            ingestTs: decoded.ingestTs,
            windowStart: win.start,
            windowEnd: win.end,
            imbalance,
          }),
        }
      }
    }

    return Object.freeze({
      ...empty,
      pt1s: bestPt1s?.value ?? null,
      pt1m: bestPt1m?.value ?? null,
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
  if (evidence.pt1s !== null) {
    if (!validateReceiptTiming(evidence.pt1s, 'PT1S', bounds).ok) return undefined
    if (evidence.pt1s.boll !== null && validBollinger(evidence.pt1s.boll) === null) return undefined
    if (evidence.pt1s.vwap !== null && validVwap(evidence.pt1s.vwap) === null) return undefined
  }
  if (evidence.pt1m !== null) {
    if (!validateReceiptTiming(evidence.pt1m, 'PT1M', bounds).ok) return undefined
    if (validImbalance(evidence.pt1m.imbalance) === null) return undefined
  }
  return evidence
}

const classifyVwapPosture = (
  referencePrice: number,
  vwap: number | null | undefined,
  side: 'LONG' | 'SHORT',
): XenonTaSignalsContext['secondSessionVwapPosture'] => {
  if (!isPositiveFinite(referencePrice) || !isPositiveFinite(vwap)) return 'UNAVAILABLE'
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
  if (pt1s.ema !== null && isPositiveFinite(pt1s.ema.ema12) && isPositiveFinite(pt1s.ema.ema26)) {
    votes.push(Math.sign(pt1s.ema.ema12 - pt1s.ema.ema26) * sign)
  }
  if (pt1s.macd !== null && isFiniteNumber(pt1s.macd.hist)) {
    votes.push(Math.sign(pt1s.macd.hist) * sign)
  }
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
  if (pt1s.rsi14 !== null && Number.isFinite(pt1s.rsi14) && pt1s.rsi14 >= 0 && pt1s.rsi14 <= 100) {
    const rsi = pt1s.rsi14
    if (side === 'LONG') {
      readings.push(rsi >= 80 ? 'OVEREXTENDED' : rsi >= 70 ? 'STRETCHED' : rsi <= 30 ? 'UNSTRETCHED' : 'NEUTRAL')
    } else {
      readings.push(rsi <= 20 ? 'OVEREXTENDED' : rsi <= 30 ? 'STRETCHED' : rsi >= 70 ? 'UNSTRETCHED' : 'NEUTRAL')
    }
  }
  const boll = pt1s.boll === null ? null : validBollinger(pt1s.boll)
  if (boll !== null && isPositiveFinite(referencePrice) && boll.upper > boll.lower) {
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
  if (pt1s === null || pt1s.volRealized === null || !isNonNegativeFinite(pt1s.volRealized.w60s)) {
    return 'UNAVAILABLE'
  }
  const scaledPpm = pt1s.volRealized.w60s * SQRT_60 * 1_000_000
  if (!Number.isFinite(scaledPpm)) return 'UNAVAILABLE'
  if (scaledPpm <= 1_000) return 'QUIET'
  if (scaledPpm <= 2_000) return 'NORMAL'
  if (scaledPpm <= 4_000) return 'ELEVATED'
  return 'HIGH'
}

const classifyMinuteEndDepthBalance = (
  pt1m: ObservedTaSignalPt1m | null,
  side: 'LONG' | 'SHORT',
): XenonTaSignalsContext['minuteEndDepthBalance'] => {
  const imb = pt1m === null ? null : validImbalance(pt1m.imbalance)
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
  return Object.freeze({
    secondFiveMinuteVwapPosture: classifyVwapPosture(referencePrice, evidence.pt1s?.vwap?.w5m, side),
    secondSessionVwapPosture: classifyVwapPosture(referencePrice, evidence.pt1s?.vwap?.session, side),
    secondTrendConfirmation: classifyTrendConfirmation(evidence.pt1s, side),
    secondOscillatorPosture: classifyOscillatorPosture(evidence.pt1s, side, referencePrice),
    secondVolatilityState: classifyVolatilityState(evidence.pt1s),
    minuteEndDepthBalance: classifyMinuteEndDepthBalance(evidence.pt1m, side),
  })
}
