import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignalRowSymbolSchema,
  SignedMicrosSchema,
  UnsignedMicrosSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { BPS } from '../strategy/execution-model/model'

/**
 * 16 mega-cap / liquid ETF symbols admitted to `bayn.jev-short-liquidity-gate-policy.v2`
 * trade-tape & consolidated-ADV short liquidity gating and `bayn.jev-trade-anchored-entry-policy.v2`
 * active-tape wide-IEX spread recovery. Zero sparse mid-cap symbols are included.
 */
export const MEGA_CAP_ADV_TIER_SYMBOLS = Object.freeze([
  'AAPL',
  'AMD',
  'AMZN',
  'AVGO',
  'GOOGL',
  'INTC',
  'IWM',
  'META',
  'MRVL',
  'MSFT',
  'MU',
  'NFLX',
  'NVDA',
  'QQQ',
  'SMH',
  'TSLA',
] as const)

/**
 * Sparse single-venue IEX symbols explicitly excluded from both wide-IEX spread bypass
 * and mega-cap short liquidity relaxation; they retain strict legacy 90% IEX bid-depth gating.
 */
export const EXCLUDED_SPARSE_IEX_SYMBOLS = Object.freeze(['COHR', 'CRDO', 'LITE', 'WDC', 'SNDK'] as const)

/** Consolidated daily dollar ADV ($M) for the 16 admitted mega-cap / ETF symbols. */
export const DEFAULT_CONSOLIDATED_ADV_USD_M: Readonly<Record<(typeof MEGA_CAP_ADV_TIER_SYMBOLS)[number], number>> =
  Object.freeze({
    AAPL: 9306.5,
    AMD: 8292.1,
    AMZN: 7329.6,
    AVGO: 5073.4,
    GOOGL: 5657.8,
    INTC: 3790.6,
    IWM: 6811.9,
    META: 7648.5,
    MRVL: 1988.3,
    MSFT: 7804.0,
    MU: 9109.9,
    NFLX: 2730.5,
    NVDA: 28871.2,
    QQQ: 22247.4,
    SMH: 2700.6,
    TSLA: 22448.6,
  })

const usdMillionTenthsToMicros = (usdMillions: number): string =>
  (BigInt(Math.round(usdMillions * 10)) * 100_000_000_000n).toString()

/** Exact USD micros (`$1M = 1_000_000_000_000n`) consolidated ADV table for the 16 mega-cap symbols. */
export const DEFAULT_CONSOLIDATED_ADV_USD_MICROS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    MEGA_CAP_ADV_TIER_SYMBOLS.map((symbol) => [
      symbol,
      usdMillionTenthsToMicros(DEFAULT_CONSOLIDATED_ADV_USD_M[symbol]),
    ]),
  ),
)

export enum ShortLiquidityGateMode {
  NotApplicable = 'NOT_APPLICABLE',
  MegaCapTradeTapeParticipation = 'MEGA_CAP_TRADE_TAPE_PARTICIPATION',
  LegacyIexBidDepth90Pct = 'LEGACY_IEX_BID_DEPTH_90PCT',
}

export enum ShortLiquidityGateRejectionReason {
  Prior1mVolumeUnavailable = 'PRIOR_1M_VOLUME_UNAVAILABLE',
  Prior1mVolumeParticipationExceedsCap = 'PRIOR_1M_VOLUME_PARTICIPATION_EXCEEDS_CAP',
  ConsolidatedAdvUnavailable = 'CONSOLIDATED_ADV_UNAVAILABLE',
  ConsolidatedAdvNotionalExceedsCap = 'CONSOLIDATED_ADV_NOTIONAL_EXCEEDS_CAP',
  MissingFreshTradeAndTightQuote = 'MISSING_FRESH_TRADE_AND_TIGHT_QUOTE',
  InvalidTradePrice = 'INVALID_TRADE_PRICE',
  InvalidTradeProvenance = 'INVALID_TRADE_PROVENANCE',
  FutureTrade = 'FUTURE_TRADE',
  StaleTrade = 'STALE_TRADE',
  InvalidBarClosePrice = 'INVALID_BAR_CLOSE_PRICE',
  TradeToBarCloseDriftExceedsCap = 'TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP',
  DisplayedBidDepthBelowMinimum = 'DISPLAYED_BID_DEPTH_BELOW_MINIMUM',
}

const BpsCapSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(Number(BPS)))
const DriftBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(Number(BPS)))
const PositiveSafeAgeMsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))

export const ShortLiquidityGatePolicyV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-short-liquidity-gate-policy.v2'),
  megaCapAdvTierSymbols: Schema.Array(SignalRowSymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  excludedSparseSymbols: Schema.Array(SignalRowSymbolSchema).check(Schema.isUnique()),
  maxPrior1mVolumeParticipationBps: BpsCapSchema,
  maxConsolidatedAdvNotionalBps: BpsCapSchema,
  consolidatedAdvUsdMicrosBySymbol: Schema.Record(SignalRowSymbolSchema, PositiveMicrosSchema),
  maximumTradeAgeMs: PositiveSafeAgeMsSchema,
  maximumTradeToBarCloseDriftBps: DriftBpsSchema,
  tightQuoteFallbackMaxSpreadBps: BpsCapSchema,
  legacyMinimumShortBidDepthCoverageBps: BpsCapSchema,
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    const excluded = new Set(policy.excludedSparseSymbols)
    for (const symbol of policy.megaCapAdvTierSymbols) {
      if (excluded.has(symbol)) {
        issues.push({
          path: ['megaCapAdvTierSymbols'],
          issue: `${symbol} cannot appear in both megaCapAdvTierSymbols and excludedSparseSymbols`,
        })
      }
      if (policy.consolidatedAdvUsdMicrosBySymbol[symbol] === undefined) {
        issues.push({
          path: ['consolidatedAdvUsdMicrosBySymbol'],
          issue: `${symbol} is missing consolidatedAdvUsdMicrosBySymbol`,
        })
      }
    }
    return issues
  }),
)
export type ShortLiquidityGatePolicyV2 = typeof ShortLiquidityGatePolicyV2Schema.Type

/**
 * Empirically certified Wave 6 (`#17500`) short liquidity gate policy for `bayn.jev.protocol.v57`.
 * Fixes the live -$460.53/day IEX 90% displayed bid-depth starvation bug on 16 mega-cap / ETF symbols
 * by gating shorts on trade-tape freshness + prior-1m volume participation (<= 25%) + consolidated ADV
 * notional (<= 5 bp), while keeping strict legacy 90% IEX bid-depth gating for non-mega-cap and
 * excluded sparse symbols (`COHR`, `CRDO`, `LITE`, `WDC`, `SNDK`).
 */
export const defaultShortLiquidityGatePolicyV2: ShortLiquidityGatePolicyV2 = Object.freeze({
  schemaVersion: 'bayn.jev-short-liquidity-gate-policy.v2',
  megaCapAdvTierSymbols: MEGA_CAP_ADV_TIER_SYMBOLS,
  excludedSparseSymbols: EXCLUDED_SPARSE_IEX_SYMBOLS,
  maxPrior1mVolumeParticipationBps: 2_500,
  maxConsolidatedAdvNotionalBps: 5,
  consolidatedAdvUsdMicrosBySymbol: DEFAULT_CONSOLIDATED_ADV_USD_MICROS,
  maximumTradeAgeMs: 30_000,
  maximumTradeToBarCloseDriftBps: 25,
  tightQuoteFallbackMaxSpreadBps: 5,
  legacyMinimumShortBidDepthCoverageBps: 9_000,
})

export const defaultShortLiquidityGatePolicyV2Hash = Result.getOrThrow(
  canonicalHashV1Result(defaultShortLiquidityGatePolicyV2),
)

export const ShortLiquidityGateFreshTradeSchema = Schema.Struct({
  priceMicros: SignedMicrosSchema,
  eventAt: UtcSourceTimestampSchema,
  ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
})
export type ShortLiquidityGateFreshTrade = typeof ShortLiquidityGateFreshTradeSchema.Type

const ShortLiquidityGateDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-short-liquidity-gate-decision.v2'),
  policyHash: Sha256Schema,
  symbol: SignalRowSymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  mode: Schema.Enum(ShortLiquidityGateMode),
  admitted: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(ShortLiquidityGateRejectionReason)),
  plannedQuantityAtoms: PositiveMicrosSchema,
  plannedNotionalMicros: PositiveMicrosSchema,
  prior1mVolumeShares: Schema.NullOr(UnsignedMicrosSchema),
  consolidatedAdvUsdMicros: Schema.NullOr(PositiveMicrosSchema),
  displayedBidQuantityAtoms: Schema.NullOr(UnsignedMicrosSchema),
  usedTightQuoteFallback: Schema.Boolean,
})

export const ShortLiquidityGateDecisionSchema = Schema.Struct({
  ...ShortLiquidityGateDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const consistent = decision.admitted === (decision.rejectionReasons.length === 0)
    return consistent && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'short liquidity gate decision verdict, reasons, and decisionHash must agree' }]
  }),
)
export type ShortLiquidityGateDecision = typeof ShortLiquidityGateDecisionSchema.Type

const decodePolicySync = Schema.decodeUnknownSync(ShortLiquidityGatePolicyV2Schema, strictParseOptions)
const cachedPolicies = new WeakMap<
  object,
  { readonly policy: ShortLiquidityGatePolicyV2; readonly policyHash: string }
>()

const decodeCachedPolicySync = (
  input: unknown,
): { readonly policy: ShortLiquidityGatePolicyV2; readonly policyHash: string } => {
  if (typeof input === 'object' && input !== null && Object.isFrozen(input)) {
    const cached = cachedPolicies.get(input)
    if (cached !== undefined) return cached
  }
  const policy = decodePolicySync(input)
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const entry = { policy, policyHash }
  if (typeof input === 'object' && input !== null && Object.isFrozen(input)) {
    cachedPolicies.set(input, entry)
  }
  return entry
}

export const isMegaCapShortLiquidityTierSymbol = (
  symbol: string,
  policy: ShortLiquidityGatePolicyV2 = defaultShortLiquidityGatePolicyV2,
): boolean => policy.megaCapAdvTierSymbols.includes(symbol) && !policy.excludedSparseSymbols.includes(symbol)

export const consolidatedAdvUsdMicrosForSymbol = (
  symbol: string,
  policy: ShortLiquidityGatePolicyV2 = defaultShortLiquidityGatePolicyV2,
): bigint | null => {
  const raw = policy.consolidatedAdvUsdMicrosBySymbol[symbol]
  if (raw === undefined) return null
  const value = BigInt(raw)
  return value > 0n ? value : null
}

/** Exact BigInt floor of whole shares allowed by `maxConsolidatedAdvNotionalBps` of consolidated ADV. */
export const maxShortSharesForAdvCap = (
  symbol: string,
  entryPriceMicros: bigint,
  policy: ShortLiquidityGatePolicyV2 = defaultShortLiquidityGatePolicyV2,
): bigint | null => {
  if (entryPriceMicros <= 0n) return null
  const advMicros = consolidatedAdvUsdMicrosForSymbol(symbol, policy)
  if (advMicros === null) return null
  return (advMicros * BigInt(policy.maxConsolidatedAdvNotionalBps)) / (BPS * entryPriceMicros)
}

/** Exact BigInt floor of whole shares allowed by `maxPrior1mVolumeParticipationBps` of prior 1m bar volume. */
export const maxShortSharesForPrior1mVolumeCap = (
  prior1mVolumeShares: bigint,
  policy: ShortLiquidityGatePolicyV2 = defaultShortLiquidityGatePolicyV2,
): bigint => {
  if (prior1mVolumeShares <= 0n) return 0n
  return (prior1mVolumeShares * BigInt(policy.maxPrior1mVolumeParticipationBps)) / BPS
}

/** Exact BigInt floor of whole shares permitted under both consolidated ADV and prior-1m volume caps. */
export const maxShortSharesForMegaCapLiquidity = (input: {
  readonly symbol: string
  readonly entryPriceMicros: bigint
  readonly prior1mVolumeShares: bigint
  readonly policy?: ShortLiquidityGatePolicyV2
}): bigint => {
  const policy = input.policy ?? defaultShortLiquidityGatePolicyV2
  const advCap = maxShortSharesForAdvCap(input.symbol, input.entryPriceMicros, policy)
  if (advCap === null || advCap <= 0n) return 0n
  const volCap = maxShortSharesForPrior1mVolumeCap(input.prior1mVolumeShares, policy)
  if (volCap <= 0n) return 0n
  return advCap < volCap ? advCap : volCap
}

export interface ShortLiquidityGateCandidate {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly plannedQuantityAtoms: bigint
  readonly plannedNotionalMicros: bigint
  readonly prior1mVolumeShares?: bigint | null
  readonly displayedBidQuantityAtoms?: bigint | null
  readonly observedAt?: string
  readonly freshTrade?: ShortLiquidityGateFreshTrade | null
  readonly completedBarClosePriceMicros?: bigint | null
  /** True only when the caller verified a fresh two-sided quote within `tightQuoteFallbackMaxSpreadBps`. */
  readonly tightFreshQuoteConfirmed?: boolean
}

const finalizeDecision = (
  material: typeof ShortLiquidityGateDecisionMaterialSchema.Type,
): ShortLiquidityGateDecision => ({
  ...material,
  decisionHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

export const isStaleShortLiquidityRejection = (reasons: readonly ShortLiquidityGateRejectionReason[]): boolean =>
  reasons.includes(ShortLiquidityGateRejectionReason.StaleTrade) ||
  reasons.includes(ShortLiquidityGateRejectionReason.FutureTrade) ||
  reasons.includes(ShortLiquidityGateRejectionReason.InvalidTradeProvenance)

export const evaluateShortLiquidityGateV2 = (
  candidate: ShortLiquidityGateCandidate,
  policyInput: unknown = defaultShortLiquidityGatePolicyV2,
): ShortLiquidityGateDecision => {
  const { policy, policyHash } = decodeCachedPolicySync(policyInput)
  const prior1mVolumeShares =
    candidate.prior1mVolumeShares !== undefined &&
    candidate.prior1mVolumeShares !== null &&
    candidate.prior1mVolumeShares >= 0n
      ? candidate.prior1mVolumeShares
      : null
  const displayedBidQuantityAtoms =
    candidate.displayedBidQuantityAtoms !== undefined &&
    candidate.displayedBidQuantityAtoms !== null &&
    candidate.displayedBidQuantityAtoms >= 0n
      ? candidate.displayedBidQuantityAtoms
      : null
  const advMicros = consolidatedAdvUsdMicrosForSymbol(candidate.symbol, policy)

  const common = {
    schemaVersion: 'bayn.jev-short-liquidity-gate-decision.v2' as const,
    policyHash,
    symbol: candidate.symbol,
    side: candidate.side,
    plannedQuantityAtoms: candidate.plannedQuantityAtoms.toString(),
    plannedNotionalMicros: candidate.plannedNotionalMicros.toString(),
    prior1mVolumeShares: prior1mVolumeShares === null ? null : prior1mVolumeShares.toString(),
    consolidatedAdvUsdMicros: advMicros === null ? null : advMicros.toString(),
    displayedBidQuantityAtoms: displayedBidQuantityAtoms === null ? null : displayedBidQuantityAtoms.toString(),
  }

  if (candidate.side === 'LONG') {
    return finalizeDecision({
      ...common,
      mode: ShortLiquidityGateMode.NotApplicable,
      admitted: true,
      rejectionReasons: [],
      usedTightQuoteFallback: false,
    })
  }

  if (!isMegaCapShortLiquidityTierSymbol(candidate.symbol, policy)) {
    const passesLegacy =
      displayedBidQuantityAtoms !== null &&
      displayedBidQuantityAtoms * BPS >=
        candidate.plannedQuantityAtoms * BigInt(policy.legacyMinimumShortBidDepthCoverageBps)
    const rejectionReasons = passesLegacy ? [] : [ShortLiquidityGateRejectionReason.DisplayedBidDepthBelowMinimum]
    return finalizeDecision({
      ...common,
      mode: ShortLiquidityGateMode.LegacyIexBidDepth90Pct,
      admitted: rejectionReasons.length === 0,
      rejectionReasons,
      usedTightQuoteFallback: false,
    })
  }

  const rejectionReasons: ShortLiquidityGateRejectionReason[] = []
  let usedTightQuoteFallback = false

  // 1. Prior 1m volume participation <= 25% (2,500 bps)
  if (prior1mVolumeShares === null || prior1mVolumeShares <= 0n) {
    rejectionReasons.push(ShortLiquidityGateRejectionReason.Prior1mVolumeUnavailable)
  } else if (
    candidate.plannedQuantityAtoms * BPS >
    prior1mVolumeShares * quantityScale * BigInt(policy.maxPrior1mVolumeParticipationBps)
  ) {
    rejectionReasons.push(ShortLiquidityGateRejectionReason.Prior1mVolumeParticipationExceedsCap)
  }

  // 2. Consolidated ADV notional <= 5 bps (0.05%)
  if (advMicros === null) {
    rejectionReasons.push(ShortLiquidityGateRejectionReason.ConsolidatedAdvUnavailable)
  } else if (candidate.plannedNotionalMicros * BPS > advMicros * BigInt(policy.maxConsolidatedAdvNotionalBps)) {
    rejectionReasons.push(ShortLiquidityGateRejectionReason.ConsolidatedAdvNotionalExceedsCap)
  }

  // 3. Fresh trade confirmation (age <= 30s and |trade - barClose| <= 25bp),
  //    or graceful fallback only when a tight (<= 5bp) fresh quote is explicitly confirmed.
  const freshTrade = candidate.freshTrade
  if (freshTrade !== undefined && freshTrade !== null) {
    const tradePrice = BigInt(freshTrade.priceMicros)
    if (tradePrice <= 0n) {
      rejectionReasons.push(ShortLiquidityGateRejectionReason.InvalidTradePrice)
    } else if (candidate.observedAt === undefined) {
      rejectionReasons.push(ShortLiquidityGateRejectionReason.InvalidTradeProvenance)
    } else {
      const ageNanos = intradayAgeNanos(candidate.observedAt, freshTrade.eventAt)
      if (ageNanos < 0n) {
        rejectionReasons.push(ShortLiquidityGateRejectionReason.FutureTrade)
      } else if (
        freshTrade.ingestedAt !== undefined &&
        compareIntradayInstants(freshTrade.ingestedAt, candidate.observedAt) > 0
      ) {
        rejectionReasons.push(ShortLiquidityGateRejectionReason.FutureTrade)
      } else if (
        freshTrade.ingestedAt !== undefined &&
        compareIntradayInstants(freshTrade.ingestedAt, freshTrade.eventAt) < 0
      ) {
        rejectionReasons.push(ShortLiquidityGateRejectionReason.InvalidTradeProvenance)
      } else if (ageNanos > millisecondsAsNanos(policy.maximumTradeAgeMs)) {
        rejectionReasons.push(ShortLiquidityGateRejectionReason.StaleTrade)
      }
    }

    const barClose = candidate.completedBarClosePriceMicros
    if (barClose === undefined || barClose === null || barClose <= 0n) {
      rejectionReasons.push(ShortLiquidityGateRejectionReason.InvalidBarClosePrice)
    } else if (tradePrice > 0n) {
      const diff = tradePrice >= barClose ? tradePrice - barClose : barClose - tradePrice
      if (diff * BPS > BigInt(policy.maximumTradeToBarCloseDriftBps) * barClose) {
        rejectionReasons.push(ShortLiquidityGateRejectionReason.TradeToBarCloseDriftExceedsCap)
      }
    }
  } else if (candidate.tightFreshQuoteConfirmed === true) {
    usedTightQuoteFallback = true
  } else {
    rejectionReasons.push(ShortLiquidityGateRejectionReason.MissingFreshTradeAndTightQuote)
  }

  return finalizeDecision({
    ...common,
    mode: ShortLiquidityGateMode.MegaCapTradeTapeParticipation,
    admitted: rejectionReasons.length === 0,
    rejectionReasons,
    usedTightQuoteFallback,
  })
}

/**
 * WeakMap binding between a protocol's frozen execution sizingMode object and its
 * `ShortLiquidityGatePolicyV2` so `shadow-decision-contract.ts` reproduces exact `v57`
 * short sizing semantics without modifying `shadow-decision-contract.ts`.
 */
const sizingModeShortLiquidityGates = new WeakMap<object, ShortLiquidityGatePolicyV2>()

export const registerShortLiquidityGateForSizingMode = (
  sizingMode: object,
  policy: ShortLiquidityGatePolicyV2,
): void => {
  sizingModeShortLiquidityGates.set(sizingMode, policy)
}

export const shortLiquidityGateForSizingMode = (
  sizingMode: object | undefined,
): ShortLiquidityGatePolicyV2 | undefined =>
  sizingMode !== undefined ? sizingModeShortLiquidityGates.get(sizingMode) : undefined
