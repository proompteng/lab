import { readFileSync } from 'node:fs'
import { DateTime, Result, Schema } from 'effect'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { intradayInstantNanos } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import {
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { anchors, sessionVwap, type IntradayBar, type Series } from '@/src/strategy/deterministic-intraday-core/model'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { calculateSessionFees, type FeeInput } from '@/src/strategy/execution-model/fees'
import { roundDiv, scaledNumber } from '@/src/strategy/execution-model/fixed-point'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'

const NY_TIME_ZONE = 'America/New_York'
const MINUTE_NANOS = 60_000_000_000n
const RTH_OPEN_MINUTE_OF_DAY = 9 * 60 + 30 // 09:30 ET
const RTH_CLOSE_MINUTE_OF_DAY = 16 * 60 // 16:00 ET
const SESSION_MINUTES = RTH_CLOSE_MINUTE_OF_DAY - RTH_OPEN_MINUTE_OF_DAY // 390
const HARD_FLAT_MINUTE = 385 // 15:55 ET
const EARLY_CLOSE_MAX_MINUTE_THRESHOLD = 215 // 13:05 ET

const BENCHMARK_ETFS: ReadonlySet<string> = new Set(['SPY', 'QQQ', 'SMH', 'IWM', 'TLT', 'XBI', 'SOXX', 'XLK'])
const NON_EQUITY_BENCHMARKS: ReadonlySet<string> = new Set(['TLT'])

const catchupFollowersByLeader = (leader: string): readonly string[] =>
  catchupGroups.filter((group) => group.leaders.some((item) => item === leader)).flatMap((group) => group.followers)

const SECTOR_GROUPS: readonly { readonly name: string; readonly members: readonly string[] }[] = Object.freeze([
  Object.freeze({
    name: 'SEMIS',
    members: Object.freeze([
      ...new Set(['SMH', 'NVDA', 'SOXX', ...catchupFollowersByLeader('SMH'), 'COHR', 'CRDO', 'LITE', 'SNDK', 'WDC']),
    ]),
  }),
  Object.freeze({
    name: 'MEGACAP_TECH',
    members: Object.freeze(['QQQ', 'XLK', 'AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'NFLX']),
  }),
  Object.freeze({
    name: 'GROWTH_BETA',
    members: Object.freeze([...new Set(['QQQ', ...catchupFollowersByLeader('QQQ')])]),
  }),
  Object.freeze({
    name: 'BIOTECH',
    members: Object.freeze([...new Set(['XBI', ...catchupFollowersByLeader('XBI')])]),
  }),
])

const SYMBOL_SECTOR = new Map<string, { readonly name: string; readonly members: readonly string[] }>()
for (const group of SECTOR_GROUPS) {
  for (const member of group.members) {
    if (!SYMBOL_SECTOR.has(member)) SYMBOL_SECTOR.set(member, group)
  }
}

export const PRECOMMITTED_RULES = Object.freeze({
  schemaVersion: 'bayn.jev-residual-reversion-rules.v1',
  strategyId: 'intraday-residual-reversion-proxy',
  residualLookbackMinutes: 15,
  minimumPeers: 3,
  warmupMinutes: 30,
  lastHourSkipMinutes: 60,
  firstDecisionMinute: 30, // 10:00 ET completed bar -> 10:01 ET entry
  lastDecisionMinute: 328, // 14:58 ET completed bar -> 14:59 ET entry (skips 15:00-16:00 ET)
  minimumVolatilityObservations: 15,
  minimumResidualVolatilityFloorBps: 15,
  minDislocationBps: 45,
  maxDislocationBps: 400,
  minDislocationZScore: 2.0,
  minVwapStretchBps: 20,
  minConfirmationResidualTurnBps: 5,
  minRemainingResidualBps: 25,
  minConfirmDollarVolumeUsd: 100_000,
  reversionCaptureFraction: 0.75,
  maxTargetDistanceBps: 150,
  minPlannedTargetDistanceBps: 25,
  atrLookbackMinutes: 14,
  minAtrObservations: 10,
  stopPivotBufferBps: 5,
  minStopDistanceBps: 20,
  atrStopMultiplier: 1.5,
  maxStopDistanceBps: 80,
  minPlannedRewardRisk: 1.1,
  minEffectiveStopDistanceBps: 15,
  minRemainingRewardBps: 15,
  maxOpenTrades: 1,
  maxLeverage: 1,
  maxNotionalUsd: 18_000,
  maxStopRiskUsd: 65,
  maxHoldMinutes: 45,
  hardFlatMinute: HARD_FLAT_MINUTE,
  symbolCooldownMinutes: 30,
  maxTradesPerSymbolPerSession: 2,
  sameSidePostStopSessionLockout: true,
  feeScheduleVersion: intradayExecutionModel.fees.scheduleVersion,
  stressBpsPerSide: Object.freeze([1, 2] as const),
  rankingOrder: 'abs(zExt) desc, abs(residualAtConfirm) desc, confirmDollarVolume desc, symbol asc',
  collisionRule: 'ADVERSE_FIRST_STOP_BEFORE_TARGET',
  gapThroughStopRule: 'WORSE_OPEN_FILL',
  targetGapBonusRule: 'CAPPED_AT_LIMIT_TARGET',
  vwapProxy: 'TYPICAL_PRICE_HLC_DIV_3',
})

const RULES_HASH = Result.getOrThrow(canonicalHashV1Result(PRECOMMITTED_RULES))
const MAX_NOTIONAL_MICROS = 18_000_000_000n
const MAX_STOP_RISK_MICROS = 65_000_000n
const FEE_COST_MULTIPLIER_MICROS = 1_000_000n
const CRYPTO_TAKER_FEE_BPS = 25 as const

const BarInputSchema = Schema.Struct({
  symbol: SymbolSchema,
  at: UtcSourceTimestampSchema,
  open: PositiveFiniteSchema,
  high: PositiveFiniteSchema,
  low: PositiveFiniteSchema,
  close: PositiveFiniteSchema,
  volume: NonNegativeIntegerSchema,
})

const BarsArraySchema = Schema.NonEmptyArray(BarInputSchema)

interface NormalizedBar extends IntradayBar {
  readonly symbol: string
  readonly at: string
  readonly atNanos: bigint
  readonly session: string
  readonly minute: number
  readonly openMicros: bigint
  readonly highMicros: bigint
  readonly lowMicros: bigint
  readonly closeMicros: bigint
}

type Side = 'LONG' | 'SHORT'
type BasketKind = 'SECTOR' | 'UNIVERSE'
type SessionStatus = 'ACTIVE' | 'SKIPPED_EARLY_CLOSE' | 'SKIPPED_INCOMPLETE_SESSION'
type SessionSkipReason =
  | 'KNOWN_US_EARLY_CLOSE_CALENDAR'
  | 'EXPLICIT_EARLY_CLOSE_OPTION'
  | 'OBSERVED_EARLY_CLOSE_TAPE'
  | 'SESSION_ENDED_BEFORE_1555_ET'
  | null
type ExitReason = 'STOP' | 'GAP_STOP' | 'TARGET' | 'TIME_STOP' | 'HARD_FLAT'

interface Candidate {
  readonly symbol: string
  readonly side: Side
  readonly decisionMinute: number
  readonly entryMinute: number
  readonly basketKind: BasketKind
  readonly peerCount: number
  readonly residualAtExt: number
  readonly residualVol: number
  readonly zExt: number
  readonly residualAtConfirm: number
  readonly bar1mResidual: number
  readonly vwapAtExt: number
  readonly vwapAtConfirm: number
  readonly confirmDollarVolume: number
  readonly entryRefPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly targetPriceMicros: bigint
  readonly plannedStopDistMicros: bigint
  readonly plannedTargetDistMicros: bigint
}

interface RawTrade {
  readonly session: string
  readonly symbol: string
  readonly side: Side
  readonly basketKind: BasketKind
  readonly peerCount: number
  readonly decisionMinute: number
  readonly decisionAt: string
  readonly entryMinute: number
  readonly entryAt: string
  readonly exitMinute: number
  readonly exitAt: string
  readonly holdMinutes: number
  readonly shares: bigint
  readonly entryRefPriceMicros: bigint
  readonly entryFillPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly targetPriceMicros: bigint
  readonly exitFillPriceMicros: bigint
  readonly plannedStopDistMicros: bigint
  readonly effectiveStopDistMicros: bigint
  readonly effectiveStopRiskMicros: bigint
  readonly entryNotionalMicros: bigint
  readonly exitNotionalMicros: bigint
  readonly turnoverMicros: bigint
  readonly grossMicros: bigint
  readonly stress1bpMicros: bigint
  readonly stress2bpMicros: bigint
  readonly exitReason: ExitReason
  readonly sameBarCollision: boolean
  readonly gapThroughStop: boolean
  readonly gapDelayedExit: boolean
  readonly missingBarsDuringHold: number
  readonly residualAtExtBps: number
  readonly zExt: number
  readonly residualAtConfirmBps: number
  readonly bar1mResidualBps: number
  readonly vwapAtConfirmUsd: number
}

export interface ResidualReversionOptions {
  readonly earlyCloseDates?: readonly string[]
}

const usd = (micros: bigint): number => {
  const num = Number(micros)
  if (!Number.isSafeInteger(num)) {
    throw new Error('Monetary total exceeds safe microdollar precision')
  }
  return num / 1_000_000
}

const round = (value: bigint, divisor: bigint): bigint => Result.getOrThrow(roundDiv(value, divisor))

const roundBps = (value: number): number => Math.round(value * 10_000 * 100) / 100

const logReturn = (close: number, base: number): number => {
  const ratio = close / base
  return ratio < 0.5 ? -Math.log1p(base / close - 1) : Math.log1p(ratio - 1)
}

const median = (values: readonly number[]): number => {
  if (values.length === 0) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const isKnownUsEarlyCloseDate = (isoDate: string): boolean => {
  const month = Number(isoDate.slice(5, 7))
  const day = Number(isoDate.slice(8, 10))
  const dow = new Date(`${isoDate}T12:00:00Z`).getUTCDay()
  if (dow === 0 || dow === 6) return false
  // Day after US Thanksgiving (Friday after the 4th Thursday of November)
  if (month === 11 && dow === 5 && day >= 23 && day <= 29) return true
  // Christmas Eve and July 3 when falling on a weekday
  if (month === 12 && day === 24) return true
  if (month === 7 && day === 3) return true
  return false
}

const computeMaxDrawdownMicros = (pnls: readonly bigint[]): bigint => {
  let cumulative = 0n
  let peak = 0n
  let maxDd = 0n
  for (const pnl of pnls) {
    cumulative += pnl
    if (cumulative > peak) peak = cumulative
    const dd = peak - cumulative
    if (dd > maxDd) maxDd = dd
  }
  return maxDd
}

const allocateSessionFees = (trades: readonly RawTrade[], totalFeesMicros: bigint): bigint[] => {
  if (trades.length === 0) return []
  const sessionTurnover = trades.reduce((sum, trade) => sum + trade.turnoverMicros, 0n)
  if (sessionTurnover <= 0n) {
    throw new Error('Cannot allocate session fees with zero turnover')
  }
  let allocated = 0n
  return trades.map((trade, index) => {
    if (index === trades.length - 1) {
      return totalFeesMicros - allocated
    }
    const share = round(totalFeesMicros * trade.turnoverMicros, sessionTurnover)
    allocated += share
    return share
  })
}

const normalizeInputs = (
  input: unknown,
): {
  readonly sessions: Map<string, Map<string, (NormalizedBar | null)[]>>
  readonly sessionMaxMinute: Map<string, number>
  readonly ignoredExtendedHoursBars: number
  readonly totalInputBars: number
} => {
  const rawBars = Schema.decodeUnknownSync(BarsArraySchema, strictParseOptions)(input)
  const seenKeys = new Set<string>()
  const normalized: NormalizedBar[] = []

  for (const bar of rawBars) {
    if (bar.symbol.includes('/')) {
      throw new Error(`Unsupported crypto symbol ${bar.symbol}; US equities only`)
    }
    const atNanos = intradayInstantNanos(bar.at)
    if (atNanos % MINUTE_NANOS !== 0n) {
      throw new Error(`Bar timestamp must be an exact UTC minute start: ${bar.symbol} ${bar.at}`)
    }
    const key = `${bar.symbol}:${atNanos}`
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate bar for ${bar.symbol} at ${bar.at}`)
    }
    seenKeys.add(key)

    const openMicros = Result.getOrThrow(scaledNumber(bar.open, 'open'))
    const highMicros = Result.getOrThrow(scaledNumber(bar.high, 'high'))
    const lowMicros = Result.getOrThrow(scaledNumber(bar.low, 'low'))
    const closeMicros = Result.getOrThrow(scaledNumber(bar.close, 'close'))
    if (lowMicros > openMicros || lowMicros > closeMicros || highMicros < openMicros || highMicros < closeMicros) {
      throw new Error(`Invalid OHLC range for ${bar.symbol} at ${bar.at}`)
    }

    const zoned = DateTime.makeZonedUnsafe(bar.at, { timeZone: NY_TIME_ZONE })
    const session = DateTime.formatIsoDate(zoned)
    const parts = DateTime.toParts(zoned)
    const minuteOfDay = parts.hour * 60 + parts.minute
    const minute = minuteOfDay - RTH_OPEN_MINUTE_OF_DAY

    normalized.push({
      symbol: bar.symbol,
      at: bar.at,
      atNanos,
      session,
      minute,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      vwap: (bar.high + bar.low + bar.close) / 3,
      volume: bar.volume,
      openMicros,
      highMicros,
      lowMicros,
      closeMicros,
    })
  }

  // Sort deterministically so results are invariant to input array order.
  normalized.sort((left, right) => {
    if (left.atNanos < right.atNanos) return -1
    if (left.atNanos > right.atNanos) return 1
    return left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0
  })

  const sessions = new Map<string, Map<string, (NormalizedBar | null)[]>>()
  const sessionMaxMinute = new Map<string, number>()
  let ignoredExtendedHoursBars = 0

  for (const bar of normalized) {
    if (bar.minute < 0 || bar.minute >= SESSION_MINUTES) {
      ignoredExtendedHoursBars++
      continue
    }
    const dow = new Date(`${bar.session}T12:00:00Z`).getUTCDay()
    if (dow === 0 || dow === 6) {
      throw new Error(`Weekend regular-hours bar rejected: ${bar.symbol} ${bar.at} (${bar.session})`)
    }
    let panel = sessions.get(bar.session)
    if (panel === undefined) {
      panel = new Map<string, (NormalizedBar | null)[]>()
      sessions.set(bar.session, panel)
    }
    let series = panel.get(bar.symbol)
    if (series === undefined) {
      series = Array.from<NormalizedBar | null>({ length: SESSION_MINUTES }).fill(null)
      panel.set(bar.symbol, series)
    }
    series[bar.minute] = bar
    const prevMax = sessionMaxMinute.get(bar.session)
    if (prevMax === undefined || bar.minute > prevMax) {
      sessionMaxMinute.set(bar.session, bar.minute)
    }
  }

  return { sessions, sessionMaxMinute, ignoredExtendedHoursBars, totalInputBars: rawBars.length }
}

const peerBasketReturn = (
  panel: Map<string, (NormalizedBar | null)[]>,
  equitySymbols: readonly string[],
  symbol: string,
  startMinute: number,
  endMinute: number,
): { readonly basketReturn: number; readonly basketKind: BasketKind; readonly peerCount: number } | null => {
  const sector = SYMBOL_SECTOR.get(symbol)
  if (sector !== undefined) {
    const sectorReturns: number[] = []
    for (const peer of sector.members) {
      if (peer === symbol) continue
      const peerSeries = panel.get(peer)
      if (peerSeries === undefined) continue
      const startBar = peerSeries[startMinute]
      const endBar = peerSeries[endMinute]
      if (startBar === undefined || startBar === null || endBar === undefined || endBar === null) continue
      sectorReturns.push(logReturn(endBar.close, startBar.close))
    }
    if (sectorReturns.length >= PRECOMMITTED_RULES.minimumPeers) {
      return {
        basketReturn: median(sectorReturns),
        basketKind: 'SECTOR',
        peerCount: sectorReturns.length,
      }
    }
  }

  const universeReturns: number[] = []
  for (const peer of equitySymbols) {
    if (peer === symbol) continue
    const peerSeries = panel.get(peer)
    if (peerSeries === undefined) continue
    const startBar = peerSeries[startMinute]
    const endBar = peerSeries[endMinute]
    if (startBar === undefined || startBar === null || endBar === undefined || endBar === null) continue
    universeReturns.push(logReturn(endBar.close, startBar.close))
  }
  if (universeReturns.length >= PRECOMMITTED_RULES.minimumPeers) {
    return {
      basketReturn: median(universeReturns),
      basketKind: 'UNIVERSE',
      peerCount: universeReturns.length,
    }
  }
  return null
}

const computeCausalAtrFraction = (series: readonly (NormalizedBar | null)[], decisionMinute: number): number | null => {
  const start = Math.max(1, decisionMinute - PRECOMMITTED_RULES.atrLookbackMinutes + 1)
  let sum = 0
  let count = 0
  for (let t = start; t <= decisionMinute; t++) {
    const prev = series[t - 1]
    const curr = series[t]
    if (prev === undefined || prev === null || curr === undefined || curr === null) continue
    const tr = Math.max(curr.high - curr.low, Math.abs(curr.high - prev.close), Math.abs(curr.low - prev.close))
    sum += tr / prev.close
    count++
  }
  return count >= PRECOMMITTED_RULES.minAtrObservations ? sum / count : null
}

const compareCandidates = (left: Candidate, right: Candidate): number => {
  const zDiff = Math.abs(right.zExt) - Math.abs(left.zExt)
  if (zDiff !== 0) return zDiff
  const resDiff = Math.abs(right.residualAtConfirm) - Math.abs(left.residualAtConfirm)
  if (resDiff !== 0) return resDiff
  const volDiff = right.confirmDollarVolume - left.confirmDollarVolume
  if (volDiff !== 0) return volDiff
  return left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0
}

const incrementCounter = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1)
}

const counterToSortedObject = (map: Map<string, number>): Record<string, number> => {
  const result: Record<string, number> = {}
  for (const key of [...map.keys()].sort()) {
    result[key] = map.get(key)!
  }
  return result
}

const simulateSession = (
  session: string,
  panel: Map<string, (NormalizedBar | null)[]>,
  maxMinute: number,
  explicitEarlyClose: ReadonlySet<string>,
) => {
  const skippedEarlyCloseByCalendar = isKnownUsEarlyCloseDate(session)
  const skippedEarlyCloseByOption = explicitEarlyClose.has(session)
  let status: SessionStatus = 'ACTIVE'
  let skipReason: SessionSkipReason = null

  if (skippedEarlyCloseByCalendar) {
    status = 'SKIPPED_EARLY_CLOSE'
    skipReason = 'KNOWN_US_EARLY_CLOSE_CALENDAR'
  } else if (skippedEarlyCloseByOption) {
    status = 'SKIPPED_EARLY_CLOSE'
    skipReason = 'EXPLICIT_EARLY_CLOSE_OPTION'
  } else if (maxMinute < EARLY_CLOSE_MAX_MINUTE_THRESHOLD) {
    status = 'SKIPPED_EARLY_CLOSE'
    skipReason = 'OBSERVED_EARLY_CLOSE_TAPE'
  } else if (maxMinute < HARD_FLAT_MINUTE) {
    status = 'SKIPPED_INCOMPLETE_SESSION'
    skipReason = 'SESSION_ENDED_BEFORE_1555_ET'
  }

  const equitySymbols = [...panel.keys()].filter((symbol) => !NON_EQUITY_BENCHMARKS.has(symbol)).sort()
  const tradableSymbols = equitySymbols.filter((symbol) => !BENCHMARK_ETFS.has(symbol))
  const skippedEntryReasons = new Map<string, number>()

  if (status !== 'ACTIVE') {
    return {
      session,
      status,
      skipReason,
      maxMinute,
      trades: [] as RawTrade[],
      skippedEntryReasons,
      feesMicros: 0n,
      allocatedFees: [] as bigint[],
    }
  }

  // Precompute causal 15m residuals for all tradable symbols indexed by completed bar minute.
  const residuals = new Map<string, (number | null)[]>()
  const basketMeta = new Map<string, ({ readonly basketKind: BasketKind; readonly peerCount: number } | null)[]>()
  const lookback = PRECOMMITTED_RULES.residualLookbackMinutes
  for (const symbol of tradableSymbols) {
    const series = panel.get(symbol)!
    const resArr = Array.from<number | null>({ length: SESSION_MINUTES }).fill(null)
    const metaArr = Array.from<{ readonly basketKind: BasketKind; readonly peerCount: number } | null>({
      length: SESSION_MINUTES,
    }).fill(null)
    for (let m = lookback; m <= PRECOMMITTED_RULES.lastDecisionMinute; m++) {
      const startBar = series[m - lookback]
      const endBar = series[m]
      if (startBar === undefined || startBar === null || endBar === undefined || endBar === null) continue
      const basket = peerBasketReturn(panel, equitySymbols, symbol, m - lookback, m)
      if (basket === null) continue
      resArr[m] = logReturn(endBar.close, startBar.close) - basket.basketReturn
      metaArr[m] = { basketKind: basket.basketKind, peerCount: basket.peerCount }
    }
    residuals.set(symbol, resArr)
    basketMeta.set(symbol, metaArr)
  }

  const trades: RawTrade[] = []
  const lastExitMinuteBySymbol = new Map<string, number>()
  const tradeCountBySymbol = new Map<string, number>()
  const stoppedSides = new Set<string>()
  let openUntilMinute = -1

  for (let m = PRECOMMITTED_RULES.firstDecisionMinute; m <= PRECOMMITTED_RULES.lastDecisionMinute; m++) {
    if (m < openUntilMinute) continue

    const candidates: Candidate[] = []
    for (const symbol of tradableSymbols) {
      const lastExit = lastExitMinuteBySymbol.get(symbol)
      if (lastExit !== undefined && m < lastExit + PRECOMMITTED_RULES.symbolCooldownMinutes) continue
      const symTrades = tradeCountBySymbol.get(symbol) ?? 0
      if (symTrades >= PRECOMMITTED_RULES.maxTradesPerSymbolPerSession) continue

      const series = panel.get(symbol)!
      const prevBar = series[m - 1]
      const confirmBar = series[m]
      if (prevBar === undefined || prevBar === null || confirmBar === undefined || confirmBar === null) continue
      if (confirmBar.volume <= 0) continue
      const confirmDollarVolume = confirmBar.close * confirmBar.volume
      if (confirmDollarVolume < PRECOMMITTED_RULES.minConfirmDollarVolumeUsd) continue

      const resArr = residuals.get(symbol)!
      const metaArr = basketMeta.get(symbol)!
      const ext = resArr[m - 1]
      const confirmRes = resArr[m]
      const confirmMeta = metaArr[m]
      if (ext === undefined || ext === null || confirmRes === undefined || confirmRes === null || confirmMeta == null) {
        continue
      }

      // Causal residual RMS over strictly earlier valid minutes [15 .. m - 2].
      let volSumSq = 0
      let volCount = 0
      for (let t = lookback; t <= m - 2; t++) {
        const val = resArr[t]
        if (val !== undefined && val !== null) {
          volSumSq += val * val
          volCount++
        }
      }
      if (volCount < PRECOMMITTED_RULES.minimumVolatilityObservations) continue
      const residualVol = Math.max(
        PRECOMMITTED_RULES.minimumResidualVolatilityFloorBps / 10_000,
        Math.sqrt(volSumSq / volCount),
      )
      const absExt = Math.abs(ext)
      const zExt = ext / residualVol
      if (
        absExt < PRECOMMITTED_RULES.minDislocationBps / 10_000 ||
        absExt > PRECOMMITTED_RULES.maxDislocationBps / 10_000 ||
        Math.abs(zExt) < PRECOMMITTED_RULES.minDislocationZScore
      ) {
        continue
      }

      const side: Side = ext < 0 ? 'LONG' : 'SHORT'
      if (stoppedSides.has(`${symbol}:${side}`)) continue

      const vwapSeries: Series = series
      const vwapAtExt = sessionVwap(vwapSeries, m - 1)
      const vwapAtConfirm = sessionVwap(vwapSeries, m)
      if (!Number.isFinite(vwapAtExt) || vwapAtExt <= 0 || !Number.isFinite(vwapAtConfirm) || vwapAtConfirm <= 0) {
        continue
      }

      const stretchFrac = PRECOMMITTED_RULES.minVwapStretchBps / 10_000
      if (side === 'LONG' && prevBar.close > vwapAtExt * (1 - stretchFrac)) continue
      if (side === 'SHORT' && prevBar.close < vwapAtExt * (1 + stretchFrac)) continue

      // 1-minute contemporaneous residual turn confirmation.
      const basket1m = peerBasketReturn(panel, equitySymbols, symbol, m - 1, m)
      if (basket1m === null) continue
      const bar1mResidual = logReturn(confirmBar.close, prevBar.close) - basket1m.basketReturn
      const minTurn = PRECOMMITTED_RULES.minConfirmationResidualTurnBps / 10_000
      const minRem = PRECOMMITTED_RULES.minRemainingResidualBps / 10_000

      if (side === 'LONG') {
        if (
          confirmBar.close <= confirmBar.open ||
          confirmBar.close <= prevBar.close ||
          bar1mResidual < minTurn ||
          confirmRes > -minRem ||
          confirmBar.close >= vwapAtConfirm
        ) {
          continue
        }
      } else {
        if (
          confirmBar.close >= confirmBar.open ||
          confirmBar.close >= prevBar.close ||
          bar1mResidual > -minTurn ||
          confirmRes < minRem ||
          confirmBar.close <= vwapAtConfirm
        ) {
          continue
        }
      }

      const refPrice = confirmBar.close
      const sectorTarget = refPrice * Math.exp(-PRECOMMITTED_RULES.reversionCaptureFraction * confirmRes)
      const maxTargetFrac = PRECOMMITTED_RULES.maxTargetDistanceBps / 10_000
      const rawTargetPrice =
        side === 'LONG'
          ? Math.min(Math.min(sectorTarget, vwapAtConfirm), refPrice * (1 + maxTargetFrac))
          : Math.max(Math.max(sectorTarget, vwapAtConfirm), refPrice * (1 - maxTargetFrac))

      const targetDistFrac =
        side === 'LONG' ? (rawTargetPrice - refPrice) / refPrice : (refPrice - rawTargetPrice) / refPrice
      if (targetDistFrac < PRECOMMITTED_RULES.minPlannedTargetDistanceBps / 10_000) continue

      const atr1m = computeCausalAtrFraction(series, m)
      if (atr1m === null) continue

      const pivotBuf = PRECOMMITTED_RULES.stopPivotBufferBps / 10_000
      const minStopFrac = Math.max(
        PRECOMMITTED_RULES.minStopDistanceBps / 10_000,
        PRECOMMITTED_RULES.atrStopMultiplier * atr1m,
      )
      const rawStopPrice =
        side === 'LONG'
          ? Math.min(Math.min(prevBar.low, confirmBar.low) * (1 - pivotBuf), refPrice * (1 - minStopFrac))
          : Math.max(Math.max(prevBar.high, confirmBar.high) * (1 + pivotBuf), refPrice * (1 + minStopFrac))

      const stopDistFrac = side === 'LONG' ? (refPrice - rawStopPrice) / refPrice : (rawStopPrice - refPrice) / refPrice
      if (stopDistFrac <= 0 || stopDistFrac > PRECOMMITTED_RULES.maxStopDistanceBps / 10_000) continue

      const priceAnchors = anchors(refPrice, rawStopPrice, rawTargetPrice)
      const plannedStopDistMicros =
        side === 'LONG'
          ? priceAnchors.entryPriceMicros - priceAnchors.stopPriceMicros
          : priceAnchors.stopPriceMicros - priceAnchors.entryPriceMicros
      const plannedTargetDistMicros =
        side === 'LONG'
          ? priceAnchors.targetPriceMicros - priceAnchors.entryPriceMicros
          : priceAnchors.entryPriceMicros - priceAnchors.targetPriceMicros

      if (plannedStopDistMicros <= 0n || plannedTargetDistMicros <= 0n) continue
      // Planned reward-to-risk >= 1.10 (exact integer comparison)
      if (plannedTargetDistMicros * 100n < plannedStopDistMicros * 110n) continue

      candidates.push({
        symbol,
        side,
        decisionMinute: m,
        entryMinute: m + 1,
        basketKind: confirmMeta.basketKind,
        peerCount: confirmMeta.peerCount,
        residualAtExt: ext,
        residualVol,
        zExt,
        residualAtConfirm: confirmRes,
        bar1mResidual,
        vwapAtExt,
        vwapAtConfirm,
        confirmDollarVolume,
        entryRefPriceMicros: priceAnchors.entryPriceMicros,
        stopPriceMicros: priceAnchors.stopPriceMicros,
        targetPriceMicros: priceAnchors.targetPriceMicros,
        plannedStopDistMicros,
        plannedTargetDistMicros,
      })
    }

    if (candidates.length === 0) continue
    candidates.sort(compareCandidates)
    const picked = candidates[0]!

    const series = panel.get(picked.symbol)!
    const decisionBar = series[picked.decisionMinute]!
    const entryMinute = picked.entryMinute
    const entryBar = series[entryMinute]
    if (entryBar === undefined || entryBar === null || entryBar.volume <= 0) {
      incrementCounter(skippedEntryReasons, 'MISSING_ENTRY_BAR')
      continue
    }

    const entryFillMicros = entryBar.openMicros
    const effectiveStopDistMicros =
      picked.side === 'LONG' ? entryFillMicros - picked.stopPriceMicros : picked.stopPriceMicros - entryFillMicros
    if (effectiveStopDistMicros <= 0n) {
      incrementCounter(skippedEntryReasons, 'ENTRY_GAPPED_THROUGH_STOP')
      continue
    }
    const remainingRewardMicros =
      picked.side === 'LONG' ? picked.targetPriceMicros - entryFillMicros : entryFillMicros - picked.targetPriceMicros
    if (remainingRewardMicros <= 0n) {
      incrementCounter(skippedEntryReasons, 'ENTRY_GAPPED_PAST_TARGET')
      continue
    }
    if (effectiveStopDistMicros * 10_000n < entryFillMicros * BigInt(PRECOMMITTED_RULES.minEffectiveStopDistanceBps)) {
      incrementCounter(skippedEntryReasons, 'EFFECTIVE_STOP_COLLAPSED')
      continue
    }
    if (remainingRewardMicros * 10_000n < entryFillMicros * BigInt(PRECOMMITTED_RULES.minRemainingRewardBps)) {
      incrementCounter(skippedEntryReasons, 'REMAINING_REWARD_TOO_SMALL')
      continue
    }

    // Whole-share sizing bounded by both <= $18,000 notional and <= $65 stop risk.
    const sizingStopDistMicros =
      picked.plannedStopDistMicros > effectiveStopDistMicros ? picked.plannedStopDistMicros : effectiveStopDistMicros
    const notionalShares = MAX_NOTIONAL_MICROS / entryFillMicros
    const riskShares = MAX_STOP_RISK_MICROS / sizingStopDistMicros
    const shares = notionalShares < riskShares ? notionalShares : riskShares
    if (shares <= 0n) {
      incrementCounter(skippedEntryReasons, 'ZERO_SHARES')
      continue
    }

    const timeStopExitMinute = Math.min(entryMinute + PRECOMMITTED_RULES.maxHoldMinutes, HARD_FLAT_MINUTE)
    let exitMinute = -1
    let exitAt = ''
    let exitFillMicros = 0n
    let exitReason: ExitReason = 'TIME_STOP'
    let sameBarCollision = false
    let gapThroughStop = false
    let gapDelayedExit = false
    let missingBarsDuringHold = 0

    for (let t = entryMinute; t < SESSION_MINUTES; t++) {
      const bar = series[t]
      if (bar === undefined || bar === null) {
        missingBarsDuringHold++
        continue
      }
      if (t >= timeStopExitMinute) {
        exitMinute = t
        exitAt = bar.at
        exitFillMicros = bar.openMicros
        exitReason =
          t >= HARD_FLAT_MINUTE && entryMinute + PRECOMMITTED_RULES.maxHoldMinutes > HARD_FLAT_MINUTE
            ? 'HARD_FLAT'
            : 'TIME_STOP'
        gapDelayedExit = t > timeStopExitMinute
        break
      }

      const targetTouched =
        picked.side === 'LONG' ? bar.highMicros >= picked.targetPriceMicros : bar.lowMicros <= picked.targetPriceMicros

      // 1. Gap-through-stop on subsequent bar opens fills at the worse open price.
      if (t > entryMinute) {
        const gappedStop =
          picked.side === 'LONG' ? bar.openMicros <= picked.stopPriceMicros : bar.openMicros >= picked.stopPriceMicros
        if (gappedStop) {
          exitMinute = t
          exitAt = bar.at
          exitFillMicros = bar.openMicros
          exitReason = 'GAP_STOP'
          gapThroughStop = true
          sameBarCollision = targetTouched
          break
        }
      }

      // 2. Adverse-first intra-bar stop check before target.
      const stopTouched =
        picked.side === 'LONG' ? bar.lowMicros <= picked.stopPriceMicros : bar.highMicros >= picked.stopPriceMicros
      if (stopTouched) {
        exitMinute = t
        exitAt = bar.at
        const worsePrice =
          picked.side === 'LONG'
            ? bar.openMicros < picked.stopPriceMicros
              ? bar.openMicros
              : picked.stopPriceMicros
            : bar.openMicros > picked.stopPriceMicros
              ? bar.openMicros
              : picked.stopPriceMicros
        exitFillMicros = worsePrice
        exitReason = 'STOP'
        sameBarCollision = targetTouched
        break
      }

      // 3. Conservative target fill capped at limit target (no favorable gap windfall).
      if (targetTouched) {
        exitMinute = t
        exitAt = bar.at
        exitFillMicros = picked.targetPriceMicros
        exitReason = 'TARGET'
        break
      }
    }

    if (exitMinute < 0) {
      throw new Error(
        `Unable to flatten intraday position for ${picked.symbol} on ${session}: missing exit bars through session close`,
      )
    }

    const entryNotionalMicros = shares * entryFillMicros
    const exitNotionalMicros = shares * exitFillMicros
    const turnoverMicros = entryNotionalMicros + exitNotionalMicros
    const grossMicros =
      picked.side === 'LONG' ? exitNotionalMicros - entryNotionalMicros : entryNotionalMicros - exitNotionalMicros
    const stress1bpMicros = round(turnoverMicros, 10_000n)
    const stress2bpMicros = round(turnoverMicros * 2n, 10_000n)

    trades.push({
      session,
      symbol: picked.symbol,
      side: picked.side,
      basketKind: picked.basketKind,
      peerCount: picked.peerCount,
      decisionMinute: picked.decisionMinute,
      decisionAt: decisionBar.at,
      entryMinute,
      entryAt: entryBar.at,
      exitMinute,
      exitAt,
      holdMinutes: exitMinute - entryMinute,
      shares,
      entryRefPriceMicros: picked.entryRefPriceMicros,
      entryFillPriceMicros: entryFillMicros,
      stopPriceMicros: picked.stopPriceMicros,
      targetPriceMicros: picked.targetPriceMicros,
      exitFillPriceMicros: exitFillMicros,
      plannedStopDistMicros: picked.plannedStopDistMicros,
      effectiveStopDistMicros,
      effectiveStopRiskMicros: shares * effectiveStopDistMicros,
      entryNotionalMicros,
      exitNotionalMicros,
      turnoverMicros,
      grossMicros,
      stress1bpMicros,
      stress2bpMicros,
      exitReason,
      sameBarCollision,
      gapThroughStop,
      gapDelayedExit,
      missingBarsDuringHold,
      residualAtExtBps: roundBps(picked.residualAtExt),
      zExt: Math.round(picked.zExt * 1000) / 1000,
      residualAtConfirmBps: roundBps(picked.residualAtConfirm),
      bar1mResidualBps: roundBps(picked.bar1mResidual),
      vwapAtConfirmUsd: Math.round(picked.vwapAtConfirm * 1_000_000) / 1_000_000,
    })

    openUntilMinute = exitMinute
    lastExitMinuteBySymbol.set(picked.symbol, exitMinute)
    tradeCountBySymbol.set(picked.symbol, (tradeCountBySymbol.get(picked.symbol) ?? 0) + 1)
    if (exitReason === 'STOP' || exitReason === 'GAP_STOP') {
      stoppedSides.add(`${picked.symbol}:${picked.side}`)
    }
  }

  let feesMicros = 0n
  if (trades.length > 0) {
    const fills: FeeInput[] = trades.flatMap((trade) => {
      const quantityAtoms = trade.shares * quantityScale
      return trade.side === 'LONG'
        ? [
            { symbol: trade.symbol, side: 'buy' as const, quantityAtoms, notionalMicros: trade.entryNotionalMicros },
            { symbol: trade.symbol, side: 'sell' as const, quantityAtoms, notionalMicros: trade.exitNotionalMicros },
          ]
        : [
            { symbol: trade.symbol, side: 'sell' as const, quantityAtoms, notionalMicros: trade.entryNotionalMicros },
            { symbol: trade.symbol, side: 'buy' as const, quantityAtoms, notionalMicros: trade.exitNotionalMicros },
          ]
    })
    const feeBreakdown = Result.getOrThrow(
      calculateSessionFees(fills, intradayExecutionModel, FEE_COST_MULTIPLIER_MICROS, CRYPTO_TAKER_FEE_BPS, session),
    )
    feesMicros = feeBreakdown.totalMicros
  }

  const allocatedFees = allocateSessionFees(trades, feesMicros)
  return { session, status, skipReason, maxMinute, trades, skippedEntryReasons, feesMicros, allocatedFees }
}

export const runJevResidualReversion = (input: unknown, options?: ResidualReversionOptions) => {
  const { sessions, sessionMaxMinute, ignoredExtendedHoursBars, totalInputBars } = normalizeInputs(input)
  const explicitEarlyClose = new Set(options?.earlyCloseDates ?? [])
  const sortedDates = [...sessions.keys()].sort()

  const allTrades: {
    readonly trade: RawTrade
    readonly allocatedFeeMicros: bigint
    readonly netMicros: bigint
    readonly net1bpMicros: bigint
    readonly net2bpMicros: bigint
  }[] = []
  const exitReasonCounts = new Map<string, number>()
  const skippedEntryReasons = new Map<string, number>()

  let activeSessions = 0
  let skippedEarlyCloseSessions = 0
  let skippedIncompleteSessions = 0
  let zeroTradeActiveSessions = 0
  let totalGrossMicros = 0n
  let totalTurnoverMicros = 0n
  let totalFeesMicros = 0n
  let totalStress1bpMicros = 0n
  let totalStress2bpMicros = 0n
  let sameBarStopTargetCollisions = 0
  let gapThroughStops = 0
  let gapDelayedExits = 0
  let maxEntryNotionalMicros = 0n
  let maxEffectiveStopRiskMicros = 0n
  let maxHoldMinutes = 0

  const sessionReports = sortedDates.map((date) => {
    const result = simulateSession(date, sessions.get(date)!, sessionMaxMinute.get(date)!, explicitEarlyClose)
    if (result.status === 'SKIPPED_EARLY_CLOSE') skippedEarlyCloseSessions++
    else if (result.status === 'SKIPPED_INCOMPLETE_SESSION') skippedIncompleteSessions++
    else {
      activeSessions++
      if (result.trades.length === 0) zeroTradeActiveSessions++
    }

    for (const [reason, count] of result.skippedEntryReasons.entries()) {
      skippedEntryReasons.set(reason, (skippedEntryReasons.get(reason) ?? 0) + count)
    }

    const sessionGross = result.trades.reduce((sum, t) => sum + t.grossMicros, 0n)
    const sessionTurnover = result.trades.reduce((sum, t) => sum + t.turnoverMicros, 0n)
    const sessionStress1 = result.trades.reduce((sum, t) => sum + t.stress1bpMicros, 0n)
    const sessionStress2 = result.trades.reduce((sum, t) => sum + t.stress2bpMicros, 0n)
    const sessionNet = sessionGross - result.feesMicros
    const sessionNet1 = sessionNet - sessionStress1
    const sessionNet2 = sessionNet - sessionStress2

    const sessionNetSeries: bigint[] = []
    const sessionNet1Series: bigint[] = []
    const sessionNet2Series: bigint[] = []

    result.trades.forEach((trade, index) => {
      const fee = result.allocatedFees[index]!
      const net = trade.grossMicros - fee
      const net1 = net - trade.stress1bpMicros
      const net2 = net - trade.stress2bpMicros
      sessionNetSeries.push(net)
      sessionNet1Series.push(net1)
      sessionNet2Series.push(net2)
      allTrades.push({ trade, allocatedFeeMicros: fee, netMicros: net, net1bpMicros: net1, net2bpMicros: net2 })
      incrementCounter(exitReasonCounts, trade.exitReason)
      if (trade.sameBarCollision) sameBarStopTargetCollisions++
      if (trade.gapThroughStop) gapThroughStops++
      if (trade.gapDelayedExit) gapDelayedExits++
      if (trade.entryNotionalMicros > maxEntryNotionalMicros) maxEntryNotionalMicros = trade.entryNotionalMicros
      if (trade.effectiveStopRiskMicros > maxEffectiveStopRiskMicros) {
        maxEffectiveStopRiskMicros = trade.effectiveStopRiskMicros
      }
      if (trade.holdMinutes > maxHoldMinutes) maxHoldMinutes = trade.holdMinutes
    })

    totalGrossMicros += sessionGross
    totalTurnoverMicros += sessionTurnover
    totalFeesMicros += result.feesMicros
    totalStress1bpMicros += sessionStress1
    totalStress2bpMicros += sessionStress2

    return {
      session: date,
      status: result.status,
      skipReason: result.skipReason,
      maxSessionMinute: result.maxMinute,
      trades: result.trades.length,
      wins: result.trades.filter((t) => t.grossMicros > 0n).length,
      losses: result.trades.filter((t) => t.grossMicros < 0n).length,
      grossMicros: sessionGross.toString(),
      grossUsd: usd(sessionGross),
      turnoverMicros: sessionTurnover.toString(),
      turnoverUsd: usd(sessionTurnover),
      feesMicros: result.feesMicros.toString(),
      feesUsd: usd(result.feesMicros),
      netMicros: sessionNet.toString(),
      netUsd: usd(sessionNet),
      net1bpPerSideMicros: sessionNet1.toString(),
      net1bpPerSideUsd: usd(sessionNet1),
      net2bpPerSideMicros: sessionNet2.toString(),
      net2bpPerSideUsd: usd(sessionNet2),
      maxDrawdownNetMicros: computeMaxDrawdownMicros(sessionNetSeries).toString(),
      maxDrawdownNetUsd: usd(computeMaxDrawdownMicros(sessionNetSeries)),
      maxDrawdown1bpMicros: computeMaxDrawdownMicros(sessionNet1Series).toString(),
      maxDrawdown1bpUsd: usd(computeMaxDrawdownMicros(sessionNet1Series)),
      maxDrawdown2bpMicros: computeMaxDrawdownMicros(sessionNet2Series).toString(),
      maxDrawdown2bpUsd: usd(computeMaxDrawdownMicros(sessionNet2Series)),
      skippedEntryReasons: counterToSortedObject(result.skippedEntryReasons),
    }
  })

  const totalNetMicros = totalGrossMicros - totalFeesMicros
  const totalNet1bpMicros = totalNetMicros - totalStress1bpMicros
  const totalNet2bpMicros = totalNetMicros - totalStress2bpMicros
  const maxDdNet = computeMaxDrawdownMicros(allTrades.map((row) => row.netMicros))
  const maxDd1bp = computeMaxDrawdownMicros(allTrades.map((row) => row.net1bpMicros))
  const maxDd2bp = computeMaxDrawdownMicros(allTrades.map((row) => row.net2bpMicros))

  return {
    schemaVersion: 'bayn.jev-residual-reversion-proxy.v1' as const,
    researchOnly: true as const,
    proxyLabel: 'DEVELOPMENT_PROXY_OHLCV_ONLY_RETEST_ACTUAL_QUOTES' as const,
    executionAssumption:
      'OHLCV development proxy only. Completed 1m bars form entries; next-minute open fill; adverse-first same-bar stop before target; gap-through-stop fills at worse open; target fills capped at limit target. Not actionable quote viability or broker execution evidence.',
    rulesHash: RULES_HASH,
    rules: PRECOMMITTED_RULES,
    inputStats: {
      totalInputBars,
      ignoredExtendedHoursBars,
      observedSessions: sortedDates.length,
      activeSessions,
      skippedEarlyCloseSessions,
      skippedIncompleteSessions,
      zeroTradeActiveSessions,
    },
    summary: {
      trades: allTrades.length,
      longs: allTrades.filter((row) => row.trade.side === 'LONG').length,
      shorts: allTrades.filter((row) => row.trade.side === 'SHORT').length,
      wins: allTrades.filter((row) => row.trade.grossMicros > 0n).length,
      losses: allTrades.filter((row) => row.trade.grossMicros < 0n).length,
      grossMicros: totalGrossMicros.toString(),
      grossUsd: usd(totalGrossMicros),
      turnoverMicros: totalTurnoverMicros.toString(),
      turnoverUsd: usd(totalTurnoverMicros),
      feesMicros: totalFeesMicros.toString(),
      feesUsd: usd(totalFeesMicros),
      netMicros: totalNetMicros.toString(),
      netUsd: usd(totalNetMicros),
      stress1bpPerSideMicros: totalStress1bpMicros.toString(),
      stress1bpPerSideUsd: usd(totalStress1bpMicros),
      net1bpPerSideMicros: totalNet1bpMicros.toString(),
      net1bpPerSideUsd: usd(totalNet1bpMicros),
      stress2bpPerSideMicros: totalStress2bpMicros.toString(),
      stress2bpPerSideUsd: usd(totalStress2bpMicros),
      net2bpPerSideMicros: totalNet2bpMicros.toString(),
      net2bpPerSideUsd: usd(totalNet2bpMicros),
      maxDrawdownNetMicros: maxDdNet.toString(),
      maxDrawdownNetUsd: usd(maxDdNet),
      maxDrawdown1bpMicros: maxDd1bp.toString(),
      maxDrawdown1bpUsd: usd(maxDd1bp),
      maxDrawdown2bpMicros: maxDd2bp.toString(),
      maxDrawdown2bpUsd: usd(maxDd2bp),
      maxEntryNotionalUsd: usd(maxEntryNotionalMicros),
      maxEffectiveStopRiskUsd: usd(maxEffectiveStopRiskMicros),
      maxHoldMinutes,
      sameBarStopTargetCollisions,
      gapThroughStops,
      gapDelayedExits,
      exitReasonCounts: counterToSortedObject(exitReasonCounts),
      skippedEntryReasons: counterToSortedObject(skippedEntryReasons),
    },
    sessions: sessionReports,
    trades: allTrades.map(({ trade, allocatedFeeMicros, netMicros, net1bpMicros, net2bpMicros }) => ({
      session: trade.session,
      symbol: trade.symbol,
      side: trade.side,
      basketKind: trade.basketKind,
      peerCount: trade.peerCount,
      decisionMinute: trade.decisionMinute,
      decisionAt: trade.decisionAt,
      entryMinute: trade.entryMinute,
      entryAt: trade.entryAt,
      exitMinute: trade.exitMinute,
      exitAt: trade.exitAt,
      holdMinutes: trade.holdMinutes,
      shares: Number(trade.shares),
      entryRefPriceUsd: usd(trade.entryRefPriceMicros),
      entryFillPriceUsd: usd(trade.entryFillPriceMicros),
      stopPriceUsd: usd(trade.stopPriceMicros),
      targetPriceUsd: usd(trade.targetPriceMicros),
      exitFillPriceUsd: usd(trade.exitFillPriceMicros),
      plannedStopDistUsd: usd(trade.plannedStopDistMicros),
      effectiveStopDistUsd: usd(trade.effectiveStopDistMicros),
      effectiveStopRiskUsd: usd(trade.effectiveStopRiskMicros),
      entryNotionalUsd: usd(trade.entryNotionalMicros),
      exitNotionalUsd: usd(trade.exitNotionalMicros),
      turnoverUsd: usd(trade.turnoverMicros),
      grossMicros: trade.grossMicros.toString(),
      grossUsd: usd(trade.grossMicros),
      allocatedFeeMicros: allocatedFeeMicros.toString(),
      allocatedFeeUsd: usd(allocatedFeeMicros),
      netMicros: netMicros.toString(),
      netUsd: usd(netMicros),
      net1bpPerSideMicros: net1bpMicros.toString(),
      net1bpPerSideUsd: usd(net1bpMicros),
      net2bpPerSideMicros: net2bpMicros.toString(),
      net2bpPerSideUsd: usd(net2bpMicros),
      exitReason: trade.exitReason,
      sameBarCollision: trade.sameBarCollision,
      gapThroughStop: trade.gapThroughStop,
      gapDelayedExit: trade.gapDelayedExit,
      missingBarsDuringHold: trade.missingBarsDuringHold,
      residualAtExtBps: trade.residualAtExtBps,
      zExt: trade.zExt,
      residualAtConfirmBps: trade.residualAtConfirmBps,
      bar1mResidualBps: trade.bar1mResidualBps,
      vwapAtConfirmUsd: trade.vwapAtConfirmUsd,
    })),
  }
}

if (import.meta.main) {
  const [, , path, ...rest] = process.argv
  const usage = `Usage: bun tools/research/execution/jev-residual-reversion.ts <ohlcv.json>
(From repo root: bun services/bayn/tools/research/execution/jev-residual-reversion.ts <ohlcv.json>)
Supply a JSON array of split-free 1-minute US equity bars:
  { symbol, at, open, high, low, close, volume }
Prices are in dollars, volume is integer shares, and at is ISO minute-start UTC ending in Z.
Regular US sessions 09:30-16:00 America/New_York are evaluated; extended hours are ignored;
early-close and incomplete sessions are skipped explicitly and reported with zeros.
Output is a DEVELOPMENT_PROXY diagnostic only — parent must retest actual quote viability.`
  if (path === '--help') {
    process.stdout.write(`${usage}\n`)
  } else {
    if (path === undefined || rest.length > 0) throw new Error(usage)
    const bytes = readFileSync(path)
    const report = runJevResidualReversion(JSON.parse(bytes.toString('utf8')))
    process.stdout.write(`${JSON.stringify({ inputSha256: sha256(bytes), ...report })}\n`)
  }
}
