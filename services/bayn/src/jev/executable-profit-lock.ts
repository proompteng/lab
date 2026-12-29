import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { ceilDivSigned } from '../fixed-point'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import type { IntradayQuote } from '../market-data/intraday/model'
import { compareIntradayInstants, intradayInstantNanos as ns, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import { isUtcSourceTimestamp, NonNegativeIntegerSchema, PositiveIntegerSchema, strictParseOptions } from '../schemas'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'

const BPS_SCALE = 10_000n
const MIN_STOP_SEPARATION_MICROS = 10_000n
const DEFAULT_MAX_QUOTE_AGE_MS = 10_000
const DEFAULT_MAX_SUSTAINED_GAP_SECONDS = 10

export const XenonExecutableProfitLockPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.xenon-executable-profit-lock-policy.v1'),
  mode: Schema.Literal('MATURE_QUOTE_PROFIT_LOCK_RATCHET'),
  grantsLiveCapitalAuthority: Schema.Literal(false),
  armBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  minimumHoldMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  givebackBpsOfPeak: NonNegativeIntegerSchema.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(9_999),
  ),
  maximumSpreadBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_000)),
  minimumSustainedPeakSeconds: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(300)),
  minimumMarketSeparationBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_000)),
  preserveInitialStop: Schema.Literal(true),
})
export type XenonExecutableProfitLockPolicy = typeof XenonExecutableProfitLockPolicySchema.Type

export const decodeXenonExecutableProfitLockPolicy = Schema.decodeUnknownSync(
  XenonExecutableProfitLockPolicySchema,
  strictParseOptions,
)

export const xenonExecutableProfitLockPolicyId = 'xenon-executable-profit-lock.v1' as const

export const xenonExecutableProfitLockPolicy: XenonExecutableProfitLockPolicy = Object.freeze(
  decodeXenonExecutableProfitLockPolicy({
    schemaVersion: 'bayn.xenon-executable-profit-lock-policy.v1',
    mode: 'MATURE_QUOTE_PROFIT_LOCK_RATCHET',
    grantsLiveCapitalAuthority: false,
    armBps: 50,
    minimumHoldMinutes: 75,
    givebackBpsOfPeak: 5_000,
    maximumSpreadBps: 15,
    minimumSustainedPeakSeconds: 15,
    minimumMarketSeparationBps: 10,
    preserveInitialStop: true,
  }),
)

export const xenonExecutableProfitLockPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(xenonExecutableProfitLockPolicy),
)

export interface ExecutableProfitLockQuote {
  readonly tickAt: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly priceMicros: string
  readonly oppositePriceMicros?: string
  readonly displayedShares: number
  readonly stillDisplayed?: boolean
}

export interface ExecutableProfitLockInput {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly entryNotionalMicros: bigint
  readonly quantityAtoms: bigint
  readonly entryCompletedAt: string
  readonly firstExitAt: string
  readonly actualGrossMicros: bigint
  readonly cutoffAt?: string | null
  readonly initialStopPriceMicros?: bigint | null
  readonly maximumQuoteAgeMs?: number
  readonly maximumSustainedGapSeconds?: number
  readonly quotes: readonly ExecutableProfitLockQuote[]
}

export interface ExecutableProfitLockPeak {
  readonly tickAt: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly priceMicros: string
  readonly oppositePriceMicros: string | null
  readonly displayedShares: number
  readonly fullSizeConfirmed: boolean
  readonly grossMicros: string
}

export interface ExecutableProfitLockArmed {
  readonly tickAt: string
  readonly stopPriceMicros: string
  readonly sustainedPeakGrossMicros: string
  readonly observedPriceMicros: string
}

export interface ExecutableProfitLockTrigger {
  readonly tickAt: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly stopPriceMicros: string
  readonly observedPriceMicros: string
  readonly fillPriceMicros: string
  readonly displayedShares: number
  readonly fullSizeConfirmed: boolean
  readonly grossMicros: string
  readonly deltaMicros: string
  readonly deltaAfter2BpsMicros: string
  readonly deltaAfter5BpsMicros: string
}

export interface ExecutableProfitLockResult {
  readonly samples: number
  readonly tightSamples: number
  readonly rejectedWideSpreadSamples: number
  readonly missingSpreadSamples: number
  readonly sustainedPeak: ExecutableProfitLockPeak | null
  readonly armed: ExecutableProfitLockArmed | null
  readonly finalStopPriceMicros: string | null
  readonly ratchetUpdateCount: number
  readonly triggered: ExecutableProfitLockTrigger | null
}

/**
 * Exact BigInt check that a two-sided quote satisfies:
 * `(ask - bid) / mid <= maximumSpreadBps / 10_000`.
 * Rejects non-positive, crossed, or invalid-threshold inputs.
 */
export const isTightTwoSidedQuoteMicros = (bidMicros: bigint, askMicros: bigint, maximumSpreadBps: number): boolean => {
  if (bidMicros <= 0n || askMicros < bidMicros || !Number.isSafeInteger(maximumSpreadBps) || maximumSpreadBps < 0) {
    return false
  }
  return (askMicros - bidMicros) * 20_000n <= BigInt(maximumSpreadBps) * (askMicros + bidMicros)
}

const isPositiveDecimalMicros = (value: string): boolean => /^[1-9][0-9]*$/.test(value)

interface WindowSample {
  readonly tickNs: bigint
  readonly grossMicros: bigint
}

/**
 * Pure exact-BigInt, strictly causal simulator of a spread-guarded, sustained-peak,
 * mature resting stop-limit profit lock over received executable quotes.
 *
 * - Rejects wide two-sided stub quotes (> `maximumSpreadBps`) for BOTH peak tracking and stop triggers.
 * - Requires a sustained window spanning >= `minimumSustainedPeakSeconds` without gaps exceeding
 *   `maximumSustainedGapSeconds` so single-tick spikes never set peaks.
 * - Never loosens an initial or previously armed lock stop, and enforces both
 *   `minimumMarketSeparationBps` and Alpaca's `$0.01` minimum stop separation before arming/ratcheting.
 * - Evaluates resting-stop triggers conservatively (`min(price, stop)` for LONG, `max(price, stop)` for SHORT)
 *   and freezes all state on the first breach (independent of later highs or lows).
 * - Fails closed (`null`) on malformed, non-monotonic, stale, or out-of-window inputs.
 */
export const evaluateExecutableProfitLockQuoteTrace = (
  input: ExecutableProfitLockInput,
  rawPolicy: XenonExecutableProfitLockPolicy = xenonExecutableProfitLockPolicy,
): ExecutableProfitLockResult | null => {
  let policy: XenonExecutableProfitLockPolicy
  try {
    policy = decodeXenonExecutableProfitLockPolicy(rawPolicy)
  } catch {
    return null
  }
  if (
    instrumentMarket(input.symbol) !== MarketKind.Equity ||
    input.entryNotionalMicros <= 0n ||
    input.quantityAtoms <= 0n ||
    !isUtcSourceTimestamp(input.entryCompletedAt) ||
    !isUtcSourceTimestamp(input.firstExitAt) ||
    (input.cutoffAt != null && !isUtcSourceTimestamp(input.cutoffAt)) ||
    (input.initialStopPriceMicros != null && input.initialStopPriceMicros <= 0n)
  ) {
    return null
  }
  const maximumQuoteAgeMs = input.maximumQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS
  const maximumSustainedGapSeconds = input.maximumSustainedGapSeconds ?? DEFAULT_MAX_SUSTAINED_GAP_SECONDS
  if (
    !Number.isSafeInteger(maximumQuoteAgeMs) ||
    maximumQuoteAgeMs <= 0 ||
    !Number.isSafeInteger(maximumSustainedGapSeconds) ||
    maximumSustainedGapSeconds <= 0
  ) {
    return null
  }

  const startNs = ns(input.entryCompletedAt)
  const endNs = ns(input.firstExitAt)
  const cutoffNs = input.cutoffAt == null ? null : ns(input.cutoffAt)
  if (startNs >= endNs || (cutoffNs !== null && (cutoffNs < startNs || cutoffNs > endNs))) {
    return null
  }

  const long = input.side === 'LONG'
  const sign = long ? 1n : -1n
  const ageNs = millisecondsAsNanos(maximumQuoteAgeMs)
  const minHoldNs = millisecondsAsNanos(policy.minimumHoldMinutes * 60_000)
  const sustainedSpanNs = millisecondsAsNanos(policy.minimumSustainedPeakSeconds * 1_000)
  const maxGapNs = millisecondsAsNanos(maximumSustainedGapSeconds * 1_000)
  const minMarketSepBps = BigInt(policy.minimumMarketSeparationBps)
  const retainBps = BPS_SCALE - BigInt(policy.givebackBpsOfPeak)

  let previousTickNs = startNs
  let lastTightTickNs: bigint | null = null
  const window: WindowSample[] = []
  let tightSamples = 0
  let rejectedWideSpreadSamples = 0
  let missingSpreadSamples = 0
  let sustainedPeak: ExecutableProfitLockPeak | null = null
  let activeStopMicros: bigint | null = null
  let armed: ExecutableProfitLockArmed | null = null
  let ratchetUpdateCount = 0
  let triggered: ExecutableProfitLockTrigger | null = null

  for (const q of input.quotes) {
    if (
      !isUtcSourceTimestamp(q.tickAt) ||
      !isUtcSourceTimestamp(q.eventAt) ||
      !isUtcSourceTimestamp(q.ingestedAt) ||
      !isPositiveDecimalMicros(q.priceMicros) ||
      (q.oppositePriceMicros !== undefined && !isPositiveDecimalMicros(q.oppositePriceMicros)) ||
      !Number.isSafeInteger(q.displayedShares) ||
      q.displayedShares <= 0
    ) {
      return null
    }
    const tickNs = ns(q.tickAt)
    const eventNs = ns(q.eventAt)
    const ingestNs = ns(q.ingestedAt)
    if (
      tickNs <= previousTickNs ||
      tickNs >= endNs ||
      eventNs <= startNs ||
      eventNs > ingestNs ||
      ingestNs > tickNs ||
      tickNs - eventNs > ageNs
    ) {
      return null
    }
    previousTickNs = tickNs

    const priceMicros = BigInt(q.priceMicros)
    if (q.oppositePriceMicros === undefined) {
      missingSpreadSamples += 1
      continue
    }
    const oppMicros = BigInt(q.oppositePriceMicros)
    const bidMicros = long ? priceMicros : oppMicros
    const askMicros = long ? oppMicros : priceMicros
    if (bidMicros > askMicros) {
      return null
    }
    if (!isTightTwoSidedQuoteMicros(bidMicros, askMicros, policy.maximumSpreadBps)) {
      rejectedWideSpreadSamples += 1
      continue
    }

    tightSamples += 1
    if (cutoffNs !== null && tickNs >= cutoffNs) {
      continue
    }

    const fullSizeConfirmed =
      BigInt(q.displayedShares) * quantityScale >= input.quantityAtoms && q.stillDisplayed !== false

    // 1. Resting stop-limit check executes BEFORE any peak update or stop ratchet on this quote.
    if (activeStopMicros !== null && triggered === null) {
      const crossed = long ? priceMicros <= activeStopMicros : priceMicros >= activeStopMicros
      if (crossed) {
        const fillPriceMicros = long
          ? priceMicros < activeStopMicros
            ? priceMicros
            : activeStopMicros
          : priceMicros > activeStopMicros
            ? priceMicros
            : activeStopMicros
        const exitValue = (fillPriceMicros * input.quantityAtoms) / quantityScale
        const gross = sign * (exitValue - input.entryNotionalMicros)
        const delta = (dragBps: bigint) =>
          (gross - input.actualGrossMicros - ceilDivSigned(exitValue * dragBps, BPS_SCALE)).toString()
        triggered = {
          tickAt: q.tickAt,
          eventAt: q.eventAt,
          ingestedAt: q.ingestedAt,
          stopPriceMicros: activeStopMicros.toString(),
          observedPriceMicros: priceMicros.toString(),
          fillPriceMicros: fillPriceMicros.toString(),
          displayedShares: q.displayedShares,
          fullSizeConfirmed,
          grossMicros: gross.toString(),
          deltaMicros: delta(0n),
          deltaAfter2BpsMicros: delta(2n),
          deltaAfter5BpsMicros: delta(5n),
        }
        break
      }
    }

    // 2. Maintain causal contiguous sustained window on tight quotes.
    const exitValue = (priceMicros * input.quantityAtoms) / quantityScale
    const gross = sign * (exitValue - input.entryNotionalMicros)
    if (lastTightTickNs !== null && tickNs - lastTightTickNs > maxGapNs) {
      window.length = 0
    }
    lastTightTickNs = tickNs
    window.push({ tickNs, grossMicros: gross })
    while (window.length >= 2 && tickNs - window[1]!.tickNs >= sustainedSpanNs) {
      window.shift()
    }
    if (window.length >= 2 && tickNs - window[0]!.tickNs >= sustainedSpanNs) {
      let floorGross = window[0]!.grossMicros
      for (let i = 1; i < window.length; i += 1) {
        if (window[i]!.grossMicros < floorGross) floorGross = window[i]!.grossMicros
      }
      if (sustainedPeak === null || floorGross > BigInt(sustainedPeak.grossMicros)) {
        sustainedPeak = {
          tickAt: q.tickAt,
          eventAt: q.eventAt,
          ingestedAt: q.ingestedAt,
          priceMicros: priceMicros.toString(),
          oppositePriceMicros: q.oppositePriceMicros ?? null,
          displayedShares: q.displayedShares,
          fullSizeConfirmed,
          grossMicros: floorGross.toString(),
        }
      }
    }

    // 3. Arm or monotonically ratchet the resting stop-limit profit lock when mature & separated.
    if (sustainedPeak !== null && tickNs - startNs >= minHoldNs) {
      const peakGross = BigInt(sustainedPeak.grossMicros)
      if (peakGross > 0n && peakGross * BPS_SCALE >= input.entryNotionalMicros * BigInt(policy.armBps)) {
        const lockedGross = (peakGross * retainBps) / BPS_SCALE
        const targetNotional = input.entryNotionalMicros + sign * lockedGross
        if (targetNotional > 0n) {
          const rawStop = long
            ? (targetNotional * quantityScale) / input.quantityAtoms
            : ceilDivSigned(targetNotional * quantityScale, input.quantityAtoms)
          const candidateStop = quantizeInstrumentPriceMicros(input.symbol, rawStop, long ? 'DOWN' : 'UP')
          const beatsInitial =
            input.initialStopPriceMicros == null || sign * (candidateStop - input.initialStopPriceMicros) > 0n
          const beatsActive = activeStopMicros === null || sign * (candidateStop - activeStopMicros) > 0n
          const separationMicros = sign * (priceMicros - candidateStop)
          const separatedFromMarket =
            separationMicros >= MIN_STOP_SEPARATION_MICROS &&
            separationMicros * BPS_SCALE >= priceMicros * minMarketSepBps
          if (candidateStop > 0n && beatsInitial && beatsActive && separatedFromMarket) {
            activeStopMicros = candidateStop
            ratchetUpdateCount += 1
            if (armed === null) {
              armed = {
                tickAt: q.tickAt,
                stopPriceMicros: candidateStop.toString(),
                sustainedPeakGrossMicros: peakGross.toString(),
                observedPriceMicros: priceMicros.toString(),
              }
            }
          }
        }
      }
    }
  }

  return {
    samples: input.quotes.length,
    tightSamples,
    rejectedWideSpreadSamples,
    missingSpreadSamples,
    sustainedPeak,
    armed,
    finalStopPriceMicros: activeStopMicros === null ? null : activeStopMicros.toString(),
    ratchetUpdateCount,
    triggered,
  }
}

export type XenonExecutableProfitLockStopPlan =
  | {
      readonly shouldReplace: false
      readonly reason: 'FLAG_DISABLED' | 'INVALID_TRACE' | 'NOT_ARMED' | 'NO_TIGHTENING' | 'UNREPRESENTABLE_STOP_LIMIT'
      readonly trace: ExecutableProfitLockResult | null
    }
  | {
      readonly shouldReplace: true
      readonly reason: 'PROFIT_LOCK_RATCHET'
      readonly stopPriceMicros: bigint
      readonly stopLimitPriceMicros: bigint
      readonly trace: ExecutableProfitLockResult
    }

/**
 * Converts received intraday quotes for `symbol` into causal `ExecutableProfitLockQuote` samples.
 */
export const executableProfitLockQuotesFromIntradayQuotes = (
  quotes: readonly Pick<
    IntradayQuote,
    'symbol' | 'eventAt' | 'ingestedAt' | 'bidPrice' | 'askPrice' | 'bidSize' | 'askSize'
  >[],
  symbol: string,
  side: 'LONG' | 'SHORT',
): readonly ExecutableProfitLockQuote[] => {
  const long = side === 'LONG'
  const filtered = quotes
    .filter((quote) => quote.symbol === symbol)
    .toSorted((left, right) => {
      const leftTick = left.ingestedAt ?? left.eventAt
      const rightTick = right.ingestedAt ?? right.eventAt
      const byTick = compareIntradayInstants(leftTick, rightTick)
      return byTick !== 0 ? byTick : compareIntradayInstants(left.eventAt, right.eventAt)
    })
  const converted: ExecutableProfitLockQuote[] = []
  let previousTickAt: string | undefined
  for (const quote of filtered) {
    const tickAt = quote.ingestedAt ?? quote.eventAt
    if (previousTickAt !== undefined && compareIntradayInstants(tickAt, previousTickAt) <= 0) continue
    const bidRes = priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const askRes = priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    if (Result.isFailure(bidRes) || Result.isFailure(askRes)) continue
    const bid = bidRes.success
    const ask = askRes.success
    const displayedShares = Math.floor(long ? quote.bidSize : quote.askSize)
    if (bid <= 0n || ask < bid || !Number.isSafeInteger(displayedShares) || displayedShares <= 0) continue
    previousTickAt = tickAt
    converted.push({
      tickAt,
      eventAt: quote.eventAt,
      ingestedAt: tickAt,
      priceMicros: (long ? bid : ask).toString(),
      oppositePriceMicros: (long ? ask : bid).toString(),
      displayedShares,
    })
  }
  return converted
}

/**
 * Pure, flag-gated stop-limit replacement planner backed by `evaluateExecutableProfitLockQuoteTrace`.
 * Returns `shouldReplace: false` when `xenonExecutableProfitLock` is `false` or when no strictly
 * tighter, tick-aligned, separation-safe profit-lock stop exists; never loosens the initial or current stop.
 */
export const planXenonExecutableProfitLockStopReplacement = (input: {
  readonly featureFlags?: BaynFeatureFlags
  readonly quoteTrace: ExecutableProfitLockInput
  readonly currentStopPriceMicros: bigint
  readonly currentStopLimitPriceMicros: bigint
  readonly policy?: XenonExecutableProfitLockPolicy
}): XenonExecutableProfitLockStopPlan => {
  if (input.featureFlags?.xenonExecutableProfitLock !== true) {
    return { shouldReplace: false, reason: 'FLAG_DISABLED', trace: null }
  }
  const long = input.quoteTrace.side === 'LONG'
  const sign = long ? 1n : -1n
  const collarOffset = sign * (input.currentStopPriceMicros - input.currentStopLimitPriceMicros)
  if (input.currentStopPriceMicros <= 0n || input.currentStopLimitPriceMicros <= 0n || collarOffset < 0n) {
    return { shouldReplace: false, reason: 'UNREPRESENTABLE_STOP_LIMIT', trace: null }
  }
  const floorStop =
    input.quoteTrace.initialStopPriceMicros == null
      ? input.currentStopPriceMicros
      : sign * (input.currentStopPriceMicros - input.quoteTrace.initialStopPriceMicros) >= 0n
        ? input.currentStopPriceMicros
        : input.quoteTrace.initialStopPriceMicros
  const trace = evaluateExecutableProfitLockQuoteTrace(
    { ...input.quoteTrace, initialStopPriceMicros: floorStop },
    input.policy ?? xenonExecutableProfitLockPolicy,
  )
  if (trace === null) {
    return { shouldReplace: false, reason: 'INVALID_TRACE', trace: null }
  }
  if (trace.finalStopPriceMicros === null) {
    return { shouldReplace: false, reason: 'NOT_ARMED', trace }
  }
  const nextStopPriceMicros = BigInt(trace.finalStopPriceMicros)
  if (
    sign * (nextStopPriceMicros - input.currentStopPriceMicros) <= 0n ||
    sign * (nextStopPriceMicros - floorStop) <= 0n
  ) {
    return { shouldReplace: false, reason: 'NO_TIGHTENING', trace }
  }
  const rawStopLimit = nextStopPriceMicros - sign * collarOffset
  if (rawStopLimit <= 0n) {
    return { shouldReplace: false, reason: 'UNREPRESENTABLE_STOP_LIMIT', trace }
  }
  const nextStopLimitPriceMicros = quantizeInstrumentPriceMicros(
    input.quoteTrace.symbol,
    rawStopLimit,
    long ? 'DOWN' : 'UP',
  )
  if (
    nextStopLimitPriceMicros <= 0n ||
    quantizeInstrumentPriceMicros(input.quoteTrace.symbol, nextStopPriceMicros, 'DOWN') !== nextStopPriceMicros ||
    sign * (nextStopPriceMicros - nextStopLimitPriceMicros) < 0n
  ) {
    return { shouldReplace: false, reason: 'UNREPRESENTABLE_STOP_LIMIT', trace }
  }
  return {
    shouldReplace: true,
    reason: 'PROFIT_LOCK_RATCHET',
    stopPriceMicros: nextStopPriceMicros,
    stopLimitPriceMicros: nextStopLimitPriceMicros,
    trace,
  }
}
