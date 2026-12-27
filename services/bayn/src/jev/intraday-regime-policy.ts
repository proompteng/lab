import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const MAX_BPS = 10_000
const MIN_ALLOWED_MULTIPLIER_BPS = 1_000
const MAX_BAR_DURATION_MS = 3_600_000
const MAX_UNIVERSE_SYMBOLS = 100
const MAX_WARMUP_MINUTES = 120
const NANOS_PER_MINUTE = 60_000_000_000n
const NEUTRAL_UPPER_BPS = 4_500
const STRONG_TAILWIND_MIN_BPS = 7_000

export enum IntradayRegimeSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum IntradayMarketRegime {
  StrongTailwind = 'STRONG_TAILWIND',
  Aligned = 'ALIGNED',
  Neutral = 'NEUTRAL',
  AdverseHeadwind = 'ADVERSE_HEADWIND',
  SevereAdverseTrend = 'SEVERE_ADVERSE_TREND',
  InsufficientBreadthEvidence = 'INSUFFICIENT_BREADTH_EVIDENCE',
}

export enum IntradayRegimeMissingBehavior {
  FailClosed = 'FAIL_CLOSED',
  NeutralPassthrough = 'NEUTRAL_PASSTHROUGH',
}

export enum IntradayRegimeExitAdaptation {
  PreserveProtocol = 'PRESERVE_PROTOCOL',
  UnchokedAligned = 'UNCHOKED_ALIGNED',
}

export enum IntradayRegimeRejectionReason {
  InsufficientBreadthEvidence = 'INSUFFICIENT_BREADTH_EVIDENCE',
  AdverseBreadthRegime = 'ADVERSE_BREADTH_REGIME',
}

export enum IntradayRegimeFlipExitReason {
  RegimeFlipExit = 'REGIME_FLIP_EXIT',
}

const BpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BPS))
const BarDurationMsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BAR_DURATION_MS))
const UniverseSymbolsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_UNIVERSE_SYMBOLS))
const WarmupMinutesSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_WARMUP_MINUTES))
const SizeMultiplierBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BPS))
const DampenedMultiplierBpsSchema = PositiveIntegerSchema.check(
  Schema.isGreaterThanOrEqualTo(MIN_ALLOWED_MULTIPLIER_BPS),
  Schema.isLessThanOrEqualTo(MAX_BPS),
)

export const IntradayRegimeBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  barStartAt: UtcSourceTimestampSchema,
  openPriceMicros: PositiveMicrosSchema,
  highPriceMicros: PositiveMicrosSchema,
  lowPriceMicros: PositiveMicrosSchema,
  closePriceMicros: PositiveMicrosSchema,
  volumeAtoms: UnsignedMicrosSchema,
}).check(
  Schema.makeFilter((bar) => {
    const open = BigInt(bar.openPriceMicros)
    const high = BigInt(bar.highPriceMicros)
    const low = BigInt(bar.lowPriceMicros)
    const close = BigInt(bar.closePriceMicros)
    if (low > open || open > high || low > close || close > high) {
      return [{ path: [], issue: 'OHLC bar prices must satisfy low <= open, close <= high' }]
    }
    return []
  }),
)
export type IntradayRegimeBar = typeof IntradayRegimeBarSchema.Type

export const IntradayRegimePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-intraday-regime-policy.v1'),
  barDurationMs: BarDurationMsSchema,
  minimumUniverseSymbols: UniverseSymbolsSchema,
  minimumWarmupMinutes: WarmupMinutesSchema,
  openBreadthWeightBps: BpsSchema,
  vwapBreadthWeightBps: BpsSchema,
  minimumAlignedBreadthBps: BpsSchema,
  fullSizeAlignedBreadthBps: BpsSchema,
  dampenedSizeMultiplierBps: DampenedMultiplierBpsSchema,
  regimeFlipExitBreadthBps: BpsSchema,
  missingRegimeBehavior: Schema.Enum(IntradayRegimeMissingBehavior),
  exitAdaptation: Schema.Enum(IntradayRegimeExitAdaptation),
}).check(
  Schema.makeFilter((policy) => [
    ...(policy.openBreadthWeightBps + policy.vwapBreadthWeightBps === MAX_BPS
      ? []
      : [
          {
            path: ['openBreadthWeightBps'],
            issue: 'openBreadthWeightBps and vwapBreadthWeightBps must sum to 10000',
          },
        ]),
    ...(policy.fullSizeAlignedBreadthBps >= policy.minimumAlignedBreadthBps
      ? []
      : [
          {
            path: ['fullSizeAlignedBreadthBps'],
            issue: 'fullSizeAlignedBreadthBps must be greater than or equal to minimumAlignedBreadthBps',
          },
        ]),
    ...(policy.regimeFlipExitBreadthBps <= policy.minimumAlignedBreadthBps
      ? []
      : [
          {
            path: ['regimeFlipExitBreadthBps'],
            issue: 'regimeFlipExitBreadthBps must be less than or equal to minimumAlignedBreadthBps',
          },
        ]),
  ]),
)
export type IntradayRegimePolicy = typeof IntradayRegimePolicySchema.Type

const computeWeightedAlignedBreadthBps = (
  openCount: number,
  openDen: bigint,
  vwapCount: number,
  vwapDen: bigint,
  openWeightBps: number,
  vwapWeightBps: number,
): number => {
  if (openWeightBps === 0) {
    return Number((BigInt(vwapCount) * BPS_SCALE) / vwapDen)
  }
  if (vwapWeightBps === 0) {
    return Number((BigInt(openCount) * BPS_SCALE) / openDen)
  }
  const numerator =
    BigInt(openCount) * BigInt(openWeightBps) * vwapDen + BigInt(vwapCount) * BigInt(vwapWeightBps) * openDen
  return Number(numerator / (openDen * vwapDen))
}

const isSnapshotConsistentWithParams = (snapshot: {
  readonly elapsedCompletedMinutes: number
  readonly observedOpenSymbols: number
  readonly observedVwapSymbols: number
  readonly longOpenCount: number
  readonly shortOpenCount: number
  readonly longVwapCount: number
  readonly shortVwapCount: number
  readonly openBreadthWeightBps: number
  readonly vwapBreadthWeightBps: number
  readonly minimumUniverseSymbols: number
  readonly minimumWarmupMinutes: number
  readonly longAlignedBreadthBps: number | null
  readonly shortAlignedBreadthBps: number | null
  readonly sufficient: boolean
}): boolean => {
  if (snapshot.openBreadthWeightBps + snapshot.vwapBreadthWeightBps !== MAX_BPS) return false
  if (snapshot.longOpenCount + snapshot.shortOpenCount > snapshot.observedOpenSymbols) return false
  if (snapshot.longVwapCount + snapshot.shortVwapCount > snapshot.observedVwapSymbols) return false
  const expectedSufficient =
    snapshot.elapsedCompletedMinutes >= snapshot.minimumWarmupMinutes &&
    (snapshot.openBreadthWeightBps === 0 || snapshot.observedOpenSymbols >= snapshot.minimumUniverseSymbols) &&
    (snapshot.vwapBreadthWeightBps === 0 || snapshot.observedVwapSymbols >= snapshot.minimumUniverseSymbols)
  if (snapshot.sufficient !== expectedSufficient) return false
  if (!expectedSufficient) {
    return snapshot.longAlignedBreadthBps === null && snapshot.shortAlignedBreadthBps === null
  }
  const openDen = BigInt(snapshot.observedOpenSymbols)
  const vwapDen = BigInt(snapshot.observedVwapSymbols)
  const expectedLong = computeWeightedAlignedBreadthBps(
    snapshot.longOpenCount,
    openDen,
    snapshot.longVwapCount,
    vwapDen,
    snapshot.openBreadthWeightBps,
    snapshot.vwapBreadthWeightBps,
  )
  const expectedShort = computeWeightedAlignedBreadthBps(
    snapshot.shortOpenCount,
    openDen,
    snapshot.shortVwapCount,
    vwapDen,
    snapshot.openBreadthWeightBps,
    snapshot.vwapBreadthWeightBps,
  )
  return snapshot.longAlignedBreadthBps === expectedLong && snapshot.shortAlignedBreadthBps === expectedShort
}

export const IntradayBreadthSnapshotSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-intraday-breadth-snapshot.v1'),
  sessionOpenAt: UtcSourceTimestampSchema,
  observedAt: UtcSourceTimestampSchema,
  barDurationMs: BarDurationMsSchema,
  openBreadthWeightBps: BpsSchema,
  vwapBreadthWeightBps: BpsSchema,
  minimumUniverseSymbols: UniverseSymbolsSchema,
  minimumWarmupMinutes: WarmupMinutesSchema,
  elapsedCompletedMinutes: NonNegativeIntegerSchema,
  observedOpenSymbols: NonNegativeIntegerSchema,
  observedVwapSymbols: NonNegativeIntegerSchema,
  longOpenCount: NonNegativeIntegerSchema,
  shortOpenCount: NonNegativeIntegerSchema,
  longVwapCount: NonNegativeIntegerSchema,
  shortVwapCount: NonNegativeIntegerSchema,
  longAlignedBreadthBps: Schema.NullOr(BpsSchema),
  shortAlignedBreadthBps: Schema.NullOr(BpsSchema),
  sufficient: Schema.Boolean,
}).check(
  Schema.makeFilter((snapshot) =>
    isSnapshotConsistentWithParams(snapshot)
      ? []
      : [{ path: [], issue: 'intraday breadth snapshot counts, weights, sufficiency, and aligned bps must agree' }],
  ),
)
export type IntradayBreadthSnapshot = typeof IntradayBreadthSnapshotSchema.Type

const IntradayRegimeEntryDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-intraday-regime-entry-decision.v1'),
  policyHash: Sha256Schema,
  side: Schema.Enum(IntradayRegimeSide),
  snapshotSufficient: Schema.Boolean,
  alignedBreadthBps: Schema.NullOr(BpsSchema),
  regime: Schema.Enum(IntradayMarketRegime),
  admitted: Schema.Boolean,
  sizeMultiplierBps: SizeMultiplierBpsSchema,
  rejectionReason: Schema.NullOr(Schema.Enum(IntradayRegimeRejectionReason)),
  exitAdaptation: Schema.Enum(IntradayRegimeExitAdaptation),
})

export const IntradayRegimeEntryDecisionSchema = Schema.Struct({
  ...IntradayRegimeEntryDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const consistent = decision.admitted
      ? decision.rejectionReason === null && decision.sizeMultiplierBps > 0
      : decision.rejectionReason !== null && decision.sizeMultiplierBps === 0
    return consistent && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'intraday regime entry verdict, multiplier, and decisionHash must agree' }]
  }),
)
export type IntradayRegimeEntryDecision = typeof IntradayRegimeEntryDecisionSchema.Type

export const IntradayRegimeFlipExitDecisionSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-intraday-regime-flip-exit-decision.v1'),
  policyHash: Sha256Schema,
  side: Schema.Enum(IntradayRegimeSide),
  snapshotSufficient: Schema.Boolean,
  alignedBreadthBps: Schema.NullOr(BpsSchema),
  regime: Schema.Enum(IntradayMarketRegime),
  shouldExit: Schema.Boolean,
  reason: Schema.NullOr(Schema.Enum(IntradayRegimeFlipExitReason)),
})
export type IntradayRegimeFlipExitDecision = typeof IntradayRegimeFlipExitDecisionSchema.Type

const cachedRegimePolicies = new WeakMap<
  object,
  { readonly policy: IntradayRegimePolicy; readonly policyHash: string }
>()

export const decodeIntradayRegimePolicy = (input: unknown): Result.Result<IntradayRegimePolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    IntradayRegimePolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Intraday regime policy is invalid', cause })),
  )

const decodeCachedRegimePolicy = (
  input: unknown,
): Result.Result<{ readonly policy: IntradayRegimePolicy; readonly policyHash: string }, JevContractError> => {
  if (typeof input === 'object' && input !== null && Object.isFrozen(input)) {
    const cached = cachedRegimePolicies.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return decodeIntradayRegimePolicy(input).pipe(
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Unable to hash intraday regime policy', cause })),
        Result.map((policyHash) => {
          const entry = { policy, policyHash }
          if (typeof input === 'object' && input !== null && Object.isFrozen(input)) {
            cachedRegimePolicies.set(input, entry)
          }
          return entry
        }),
      ),
    ),
  )
}

export const intradayRegimePolicyHash = (policy: IntradayRegimePolicy): Result.Result<string, JevContractError> =>
  decodeCachedRegimePolicy(policy).pipe(Result.map(({ policyHash }) => policyHash))

/**
 * Empirically validated causal breadth regime overlay preset for Bayn Jev v52 (research candidate;
 * active production protocols are untouched). Vetoes entries when `<30%` of the liquid universe
 * agrees with trade direction (session open + cumulative VWAP) and triggers a protective exit at
 * the next bar open when completed-bar aligned breadth drops below `25%`.
 */
export const v52BreadthRegimeOverlayPolicy: IntradayRegimePolicy = Object.freeze({
  schemaVersion: 'bayn.jev-intraday-regime-policy.v1',
  barDurationMs: 60_000,
  minimumUniverseSymbols: 10,
  minimumWarmupMinutes: 5,
  openBreadthWeightBps: 5_000,
  vwapBreadthWeightBps: 5_000,
  minimumAlignedBreadthBps: 3_000,
  fullSizeAlignedBreadthBps: 3_000,
  dampenedSizeMultiplierBps: 10_000,
  regimeFlipExitBreadthBps: 2_500,
  missingRegimeBehavior: IntradayRegimeMissingBehavior.FailClosed,
  exitAdaptation: IntradayRegimeExitAdaptation.PreserveProtocol,
})

/**
 * Identical causal breadth thresholds paired with unchoked aligned exit adaptation (disabling
 * premature BE20 choking while protecting against adverse trend reversals via the 25% flip exit).
 */
export const v52BreadthRegimeUnchokedPolicy: IntradayRegimePolicy = Object.freeze({
  ...v52BreadthRegimeOverlayPolicy,
  exitAdaptation: IntradayRegimeExitAdaptation.UnchokedAligned,
})

/**
 * Soft-dampened variant: vetoes entries below 25% aligned breadth, scales size to 50% between
 * 25% and 40%, runs full size at >=40%, and exits on completed-bar flip below 25%.
 */
export const softDampenedBreadthRegimePolicy: IntradayRegimePolicy = Object.freeze({
  ...v52BreadthRegimeUnchokedPolicy,
  minimumAlignedBreadthBps: 2_500,
  fullSizeAlignedBreadthBps: 4_000,
  dampenedSizeMultiplierBps: 5_000,
})

const registerPreset = (id: string, policy: IntradayRegimePolicy) => {
  Result.getOrThrow(decodeIntradayRegimePolicy(policy))
  return Object.freeze({
    id,
    policy,
    policyHash: Result.getOrThrow(intradayRegimePolicyHash(policy)),
  })
}

export const intradayRegimePolicyPresets = Object.freeze({
  v52Overlay: registerPreset('v52-breadth-regime-overlay', v52BreadthRegimeOverlayPolicy),
  v52Unchoked: registerPreset('v52-breadth-regime-unchoked', v52BreadthRegimeUnchokedPolicy),
  softDampened: registerPreset('soft-dampened-breadth-regime', softDampenedBreadthRegimePolicy),
})

interface NormalizedCausalBar {
  readonly barStartNanos: bigint
  readonly openPriceMicros: bigint
  readonly highPriceMicros: bigint
  readonly lowPriceMicros: bigint
  readonly closePriceMicros: bigint
  readonly volumeAtoms: bigint
}

/**
 * Computes a strictly causal, tie-free exact-BigInt cross-sectional intraday breadth snapshot
 * using only completed bars (`sessionOpenAt <= barStartAt` and `barStartAt + barDurationMs <= observedAt`).
 * Future or still-forming bars are silently excluded so appending them never mutates the output.
 */
export const computeCausalIntradayBreadthSnapshot = (input: {
  readonly bars: readonly IntradayRegimeBar[]
  readonly sessionOpenAt: string
  readonly observedAt: string
  readonly policy?: IntradayRegimePolicy
  readonly barDurationMs?: number
  readonly openBreadthWeightBps?: number
  readonly vwapBreadthWeightBps?: number
  readonly minimumUniverseSymbols?: number
  readonly minimumWarmupMinutes?: number
}): Result.Result<IntradayBreadthSnapshot, JevContractError> =>
  Result.gen(function* () {
    const basePolicy = input.policy ?? v52BreadthRegimeOverlayPolicy
    const sessionOpenAt = yield* Schema.decodeUnknownResult(
      UtcSourceTimestampSchema,
      strictParseOptions,
    )(input.sessionOpenAt).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid sessionOpenAt timestamp', cause })),
    )
    const observedAt = yield* Schema.decodeUnknownResult(
      UtcSourceTimestampSchema,
      strictParseOptions,
    )(input.observedAt).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid observedAt timestamp', cause })),
    )

    const barDurationMs = input.barDurationMs ?? basePolicy.barDurationMs
    const openBreadthWeightBps = input.openBreadthWeightBps ?? basePolicy.openBreadthWeightBps
    const vwapBreadthWeightBps = input.vwapBreadthWeightBps ?? basePolicy.vwapBreadthWeightBps
    const minimumUniverseSymbols = input.minimumUniverseSymbols ?? basePolicy.minimumUniverseSymbols
    const minimumWarmupMinutes = input.minimumWarmupMinutes ?? basePolicy.minimumWarmupMinutes

    if (
      !Number.isSafeInteger(barDurationMs) ||
      barDurationMs <= 0 ||
      barDurationMs > MAX_BAR_DURATION_MS ||
      !Number.isSafeInteger(openBreadthWeightBps) ||
      openBreadthWeightBps < 0 ||
      !Number.isSafeInteger(vwapBreadthWeightBps) ||
      vwapBreadthWeightBps < 0 ||
      openBreadthWeightBps + vwapBreadthWeightBps !== MAX_BPS ||
      !Number.isSafeInteger(minimumUniverseSymbols) ||
      minimumUniverseSymbols <= 0 ||
      minimumUniverseSymbols > MAX_UNIVERSE_SYMBOLS ||
      !Number.isSafeInteger(minimumWarmupMinutes) ||
      minimumWarmupMinutes < 0 ||
      minimumWarmupMinutes > MAX_WARMUP_MINUTES
    ) {
      return yield* Result.fail(new JevContractError({ message: 'Invalid intraday breadth snapshot parameters' }))
    }

    const sessionOpenNanos = intradayInstantNanos(sessionOpenAt)
    const observedNanos = intradayInstantNanos(observedAt)
    if (observedNanos < sessionOpenNanos) {
      return yield* Result.fail(new JevContractError({ message: 'observedAt must not precede sessionOpenAt' }))
    }

    const barDurationNanos = millisecondsAsNanos(barDurationMs)
    const bySymbol = new Map<string, NormalizedCausalBar[]>()
    const seenKeys = new Set<string>()

    for (const rawBar of input.bars) {
      const bar = yield* Schema.decodeUnknownResult(
        IntradayRegimeBarSchema,
        strictParseOptions,
      )(rawBar).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Invalid intraday regime bar', cause })),
      )
      const barStartNanos = intradayInstantNanos(bar.barStartAt)
      // Strict causality: ignore bars before session open or not yet completed by observedAt.
      if (barStartNanos < sessionOpenNanos || barStartNanos + barDurationNanos > observedNanos) {
        continue
      }
      const dedupeKey = `${bar.symbol}\0${barStartNanos.toString()}`
      if (seenKeys.has(dedupeKey)) {
        return yield* Result.fail(
          new JevContractError({
            message: `Duplicate completed bar timestamp for symbol ${bar.symbol}`,
          }),
        )
      }
      seenKeys.add(dedupeKey)

      const volumeAtoms = BigInt(bar.volumeAtoms)
      if (volumeAtoms === 0n) {
        continue
      }
      const list = bySymbol.get(bar.symbol) ?? []
      list.push({
        barStartNanos,
        openPriceMicros: BigInt(bar.openPriceMicros),
        highPriceMicros: BigInt(bar.highPriceMicros),
        lowPriceMicros: BigInt(bar.lowPriceMicros),
        closePriceMicros: BigInt(bar.closePriceMicros),
        volumeAtoms,
      })
      if (!bySymbol.has(bar.symbol)) {
        bySymbol.set(bar.symbol, list)
      }
    }

    let observedOpenSymbols = 0
    let observedVwapSymbols = 0
    let longOpenCount = 0
    let shortOpenCount = 0
    let longVwapCount = 0
    let shortVwapCount = 0

    for (const bars of bySymbol.values()) {
      if (bars.length === 0) continue
      bars.sort((left, right) =>
        left.barStartNanos < right.barStartNanos ? -1 : left.barStartNanos > right.barStartNanos ? 1 : 0,
      )
      const firstBar = bars[0]
      const lastBar = bars[bars.length - 1]
      if (firstBar === undefined || lastBar === undefined) continue
      // Require authoritative session-opening evidence; never fabricate open/VWAP from late history.
      if (firstBar.barStartNanos !== sessionOpenNanos) continue

      let cumTypicalPriceVolume3 = 0n
      let cumVolume = 0n
      for (const bar of bars) {
        cumTypicalPriceVolume3 += (bar.highPriceMicros + bar.lowPriceMicros + bar.closePriceMicros) * bar.volumeAtoms
        cumVolume += bar.volumeAtoms
      }
      if (cumVolume === 0n) continue

      observedOpenSymbols += 1
      if (lastBar.closePriceMicros > firstBar.openPriceMicros) {
        longOpenCount += 1
      } else if (lastBar.closePriceMicros < firstBar.openPriceMicros) {
        shortOpenCount += 1
      }

      observedVwapSymbols += 1
      // Tie-free exact comparison: close vs sum((H+L+C)*V) / (3 * sum(V)).
      const lhs = 3n * lastBar.closePriceMicros * cumVolume
      if (lhs > cumTypicalPriceVolume3) {
        longVwapCount += 1
      } else if (lhs < cumTypicalPriceVolume3) {
        shortVwapCount += 1
      }
    }

    const elapsedCompletedMinutes = Number((observedNanos - sessionOpenNanos) / NANOS_PER_MINUTE)
    const sufficient =
      elapsedCompletedMinutes >= minimumWarmupMinutes &&
      (openBreadthWeightBps === 0 || observedOpenSymbols >= minimumUniverseSymbols) &&
      (vwapBreadthWeightBps === 0 || observedVwapSymbols >= minimumUniverseSymbols)

    if (!sufficient) {
      return {
        schemaVersion: 'bayn.jev-intraday-breadth-snapshot.v1' as const,
        sessionOpenAt,
        observedAt,
        barDurationMs,
        openBreadthWeightBps,
        vwapBreadthWeightBps,
        minimumUniverseSymbols,
        minimumWarmupMinutes,
        elapsedCompletedMinutes,
        observedOpenSymbols,
        observedVwapSymbols,
        longOpenCount,
        shortOpenCount,
        longVwapCount,
        shortVwapCount,
        longAlignedBreadthBps: null,
        shortAlignedBreadthBps: null,
        sufficient: false,
      }
    }

    const openDen = BigInt(observedOpenSymbols)
    const vwapDen = BigInt(observedVwapSymbols)
    const longAlignedBreadthBps = computeWeightedAlignedBreadthBps(
      longOpenCount,
      openDen,
      longVwapCount,
      vwapDen,
      openBreadthWeightBps,
      vwapBreadthWeightBps,
    )
    const shortAlignedBreadthBps = computeWeightedAlignedBreadthBps(
      shortOpenCount,
      openDen,
      shortVwapCount,
      vwapDen,
      openBreadthWeightBps,
      vwapBreadthWeightBps,
    )

    return {
      schemaVersion: 'bayn.jev-intraday-breadth-snapshot.v1' as const,
      sessionOpenAt,
      observedAt,
      barDurationMs,
      openBreadthWeightBps,
      vwapBreadthWeightBps,
      minimumUniverseSymbols,
      minimumWarmupMinutes,
      elapsedCompletedMinutes,
      observedOpenSymbols,
      observedVwapSymbols,
      longOpenCount,
      shortOpenCount,
      longVwapCount,
      shortVwapCount,
      longAlignedBreadthBps,
      shortAlignedBreadthBps,
      sufficient: true,
    }
  })

const snapshotMatchesPolicy = (snapshot: IntradayBreadthSnapshot, policy: IntradayRegimePolicy): boolean =>
  snapshot.barDurationMs === policy.barDurationMs &&
  snapshot.openBreadthWeightBps === policy.openBreadthWeightBps &&
  snapshot.vwapBreadthWeightBps === policy.vwapBreadthWeightBps &&
  snapshot.minimumUniverseSymbols === policy.minimumUniverseSymbols &&
  snapshot.minimumWarmupMinutes === policy.minimumWarmupMinutes

const alignedBreadthForSide = (side: IntradayRegimeSide, snapshot: IntradayBreadthSnapshot): number | null =>
  !snapshot.sufficient
    ? null
    : side === IntradayRegimeSide.Long
      ? snapshot.longAlignedBreadthBps
      : snapshot.shortAlignedBreadthBps

export const classifyIntradayMarketRegime = (
  alignedBreadthBps: number | null,
  policy: Pick<
    IntradayRegimePolicy,
    'regimeFlipExitBreadthBps' | 'minimumAlignedBreadthBps' | 'fullSizeAlignedBreadthBps'
  >,
): IntradayMarketRegime => {
  if (alignedBreadthBps === null) return IntradayMarketRegime.InsufficientBreadthEvidence
  if (alignedBreadthBps < policy.regimeFlipExitBreadthBps) return IntradayMarketRegime.SevereAdverseTrend
  if (alignedBreadthBps < policy.minimumAlignedBreadthBps) return IntradayMarketRegime.AdverseHeadwind
  if (alignedBreadthBps < Math.max(policy.fullSizeAlignedBreadthBps, NEUTRAL_UPPER_BPS)) {
    return IntradayMarketRegime.Neutral
  }
  if (alignedBreadthBps < STRONG_TAILWIND_MIN_BPS) return IntradayMarketRegime.Aligned
  return IntradayMarketRegime.StrongTailwind
}

/**
 * Evaluates entry admission and regime-conditional sizing multiplier from a causal breadth snapshot.
 * Produces a deterministic SHA-256 hash-bound decision artifact via `canonicalHashV1Result`.
 */
export const evaluateIntradayRegimeEntryGate = (input: {
  readonly side: IntradayRegimeSide
  readonly snapshot: IntradayBreadthSnapshot
  readonly policy?: IntradayRegimePolicy
}): Result.Result<IntradayRegimeEntryDecision, JevContractError> =>
  Result.gen(function* () {
    const { policy, policyHash } = yield* decodeCachedRegimePolicy(input.policy ?? v52BreadthRegimeOverlayPolicy)
    const snapshot = yield* Schema.decodeUnknownResult(
      IntradayBreadthSnapshotSchema,
      strictParseOptions,
    )(input.snapshot).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid intraday breadth snapshot', cause })),
    )
    if (!snapshotMatchesPolicy(snapshot, policy)) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Intraday breadth snapshot does not match evaluated regime policy parameters',
        }),
      )
    }

    const alignedBreadthBps = alignedBreadthForSide(input.side, snapshot)
    const regime = classifyIntradayMarketRegime(alignedBreadthBps, policy)

    let admitted: boolean
    let sizeMultiplierBps: number
    let rejectionReason: IntradayRegimeRejectionReason | null

    if (alignedBreadthBps === null) {
      if (policy.missingRegimeBehavior === IntradayRegimeMissingBehavior.NeutralPassthrough) {
        admitted = true
        sizeMultiplierBps = MAX_BPS
        rejectionReason = null
      } else {
        admitted = false
        sizeMultiplierBps = 0
        rejectionReason = IntradayRegimeRejectionReason.InsufficientBreadthEvidence
      }
    } else if (alignedBreadthBps < policy.minimumAlignedBreadthBps) {
      admitted = false
      sizeMultiplierBps = 0
      rejectionReason = IntradayRegimeRejectionReason.AdverseBreadthRegime
    } else if (alignedBreadthBps < policy.fullSizeAlignedBreadthBps) {
      admitted = true
      sizeMultiplierBps = policy.dampenedSizeMultiplierBps
      rejectionReason = null
    } else {
      admitted = true
      sizeMultiplierBps = MAX_BPS
      rejectionReason = null
    }

    const material = {
      schemaVersion: 'bayn.jev-intraday-regime-entry-decision.v1' as const,
      policyHash,
      side: input.side,
      snapshotSufficient: snapshot.sufficient,
      alignedBreadthBps,
      regime,
      admitted,
      sizeMultiplierBps,
      rejectionReason,
      exitAdaptation: policy.exitAdaptation,
    }
    const decisionHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash intraday regime entry decision', cause }),
      ),
    )

    return {
      ...material,
      decisionHash,
    }
  })

/**
 * Purely protective causal check evaluated on a completed bar (`m-1`); when triggered, the caller
 * schedules exit at the next bar open (`m`). Never forces liquidation on insufficient evidence.
 */
export const evaluateIntradayRegimeFlipExit = (input: {
  readonly side: IntradayRegimeSide
  readonly snapshot: IntradayBreadthSnapshot
  readonly policy?: IntradayRegimePolicy
}): Result.Result<IntradayRegimeFlipExitDecision, JevContractError> =>
  Result.gen(function* () {
    const { policy, policyHash } = yield* decodeCachedRegimePolicy(input.policy ?? v52BreadthRegimeOverlayPolicy)
    const snapshot = yield* Schema.decodeUnknownResult(
      IntradayBreadthSnapshotSchema,
      strictParseOptions,
    )(input.snapshot).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid intraday breadth snapshot', cause })),
    )
    if (!snapshotMatchesPolicy(snapshot, policy)) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Intraday breadth snapshot does not match evaluated regime policy parameters',
        }),
      )
    }

    const alignedBreadthBps = alignedBreadthForSide(input.side, snapshot)
    const regime = classifyIntradayMarketRegime(alignedBreadthBps, policy)
    const shouldExit = alignedBreadthBps !== null && alignedBreadthBps < policy.regimeFlipExitBreadthBps

    return {
      schemaVersion: 'bayn.jev-intraday-regime-flip-exit-decision.v1' as const,
      policyHash,
      side: input.side,
      snapshotSufficient: snapshot.sufficient,
      alignedBreadthBps,
      regime,
      shouldExit,
      reason: shouldExit ? IntradayRegimeFlipExitReason.RegimeFlipExit : null,
    }
  })

/**
 * Exact BigInt downward-quantized whole-increment share scaling for regime-conditional sizing.
 */
export const applyIntradayRegimeSizeMultiplier = (input: {
  readonly baseQuantityAtoms: bigint
  readonly quantityIncrementAtoms: bigint
  readonly multiplierBps: number
}): bigint => {
  if (
    input.baseQuantityAtoms < 0n ||
    input.quantityIncrementAtoms <= 0n ||
    !Number.isSafeInteger(input.multiplierBps) ||
    input.multiplierBps < 0 ||
    input.multiplierBps > MAX_BPS
  ) {
    throw new RangeError('Invalid intraday regime size multiplier inputs')
  }
  const scaled = (input.baseQuantityAtoms * BigInt(input.multiplierBps)) / BPS_SCALE
  return (scaled / input.quantityIncrementAtoms) * input.quantityIncrementAtoms
}
