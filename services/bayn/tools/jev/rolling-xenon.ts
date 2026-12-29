import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { quantizeInstrumentPriceMicros } from '../../src/broker/alpaca-price'
import { cryptoMaximumTakerFeeBps } from '../../src/broker/crypto-fees'
import { computeCausalSessionVwapFromHistory } from '../../src/jev/annotated-chart-renderer'
import { portfolioRiskClusterForSymbol, portfolioShortCollateralBps } from '../../src/jev/portfolio-risk-allocator'
import { candidateJevProtocolV59Document as protocol } from '../../src/jev/protocol'
import { evaluateShortLiquidityGateV2 } from '../../src/jev/short-liquidity-gate'
import {
  portfolioRiskPolicyForProtocol,
  protectiveStopLimitSlippageBps,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
} from '../../src/jev/v47-equity-policy'
import {
  defaultV59RollingOpportunityGatePolicy,
  evaluateV59RollingOpportunityGate,
} from '../../src/jev/v59-rolling-opportunity-gate'
import { evaluateXenonGraceAntiChaseGuard } from '../../src/jev/xenon-orders'
import { evaluateXenonPlanWithFullBasket } from '../../src/jev/xenon-signals'
import { quantityScale } from '../../src/quantity'
import { calculateSessionFees, type FeeInput } from '../../src/strategy/execution-model/fees'
import { priceNumberToMicros } from '../../src/strategy/execution-model/fixed-point'
import { intradayExecutionModel } from '../../src/strategy/intraday-market'
import {
  defaultXenonIntradayCorePolicy as policy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../../src/strategy/xenon-intraday-core/policy'
import { planXenonProtectiveBracket, usdToMicros } from '../../src/strategy/xenon-intraday-core/signals'
import { OpeningSessionSchema } from './opening-chart-study'

const risk = portfolioRiskPolicyForProtocol(protocol)
const quote = Schema.Tuple([
  Schema.FiniteFromString,
  Schema.FiniteFromString,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
])
const quoteRow = Schema.Tuple([Schema.String, Schema.FiniteFromString, Schema.String, quote, quote])
type QuoteRow = typeof quoteRow.Type
type Session = typeof OpeningSessionSchema.Type
type Bar = Session['bars'][number]

export const planWindows = (session: Session, quotes: readonly QuoteRow[] = []) => {
  const { calendar, sessionDate, xenonHistory, equityMicros } = session
  const today = calendar.providerSessions.find((day) => day.date === sessionDate)
  if (today === undefined) throw new Error('Missing regular session ' + sessionDate)
  if (!/^[1-9][0-9]*$/.test(equityMicros) || !Number.isSafeInteger(Number(equityMicros)))
    throw new Error('Invalid equity')
  const open = Date.parse(today.regularOpenAt)
  const flatten = (Date.parse(today.regularCloseAt) - open) / 60000 - policy.hardFlatBeforeCloseMinutes
  const at = (minute: number) => open + minute * 60000
  const tape = new Map<string, Map<number, Bar>>()
  const bars = session.bars.filter((b) => b.final).sort((a, b) => a.minute - b.minute)
  for (const b of bars) {
    const rows = tape.get(b.symbol) ?? new Map<number, Bar>()
    if (
      rows.has(b.minute) ||
      Date.parse(b.eventAt) !== at(b.minute) ||
      b.minute < 0 ||
      b.ingested < at(b.minute) ||
      b.low > Math.min(b.open, b.close) ||
      b.high < Math.max(b.open, b.close)
    )
      throw new Error('Invalid final bar for ' + b.symbol)
    rows.set(b.minute, b)
    tape.set(b.symbol, rows)
  }
  const book = new Map<string, QuoteRow>()
  for (const row of quotes) {
    if (row[0] !== sessionDate) continue
    const key = row[1] + '/' + row[2]
    if (book.has(key)) throw new Error('Duplicate quotes for ' + key)
    book.set(key, row)
  }
  const { firstMinute, intervalMinutes, minimumMinutesBeforeFlatten } = rollingXenonSchedule
  const windows = []
  for (let minute: number = firstMinute; minute < flatten - minimumMinutesBeforeFlatten; minute += intervalMinutes) {
    if (!isRollingXenonMinute(minute)) continue
    const end = at(minute + 1)
    const available = bars.filter((b) => b.minute <= minute && b.ingested <= end + protocol.decisionDelaySeconds * 1000)
    const manifest = {
      calendar,
      sessionDate,
      rangeStartAt: today.regularOpenAt,
      rangeEndAt: new Date(end).toISOString(),
    }
    const evaluated = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket({
        protocol,
        snapshot: { manifest, bars: available },
        xenonHistory,
        portfolio: { brokerState: { account: { equityMicros }, positions: [] } },
      }),
    )
    const contexts = evaluated.featureContexts
    const signals = contexts.map(({ order, atr10Bps, rqBps, originatingBarCloseMicros }) => {
      const { symbol, side, tag, bracketMicros, notionalUsd, maxHoldMinutes } = order
      const bracket = planXenonProtectiveBracket({
        symbol,
        side,
        refPriceMicros: originatingBarCloseMicros,
        stopBps: bracketMicros.stopDistanceBps,
        stopLimitSlippageBps: protectiveStopLimitSlippageBps(protocol),
        entryLimitSlippageBps: v59XenonTradeAnchoredEntryPolicy.maximumEntryLimitOffsetBps,
        safetyTakeProfitBps: v58SafetyTakeProfitBps,
      })
      if (bracket === null || bracket.safetyTakeProfitPriceMicros === null)
        throw new Error('Invalid Rolling Xenon bracket for ' + symbol)
      const history = available.filter((b) => b.symbol === symbol)
      const vwap = computeCausalSessionVwapFromHistory(history, 120)
      return {
        symbol,
        side,
        tag,
        atr10Bps,
        rqBps,
        notionalUsd,
        maxHoldMinutes,
        stop: Number(bracket.stopPriceMicros) / 1e6,
        stopLimit: Number(bracket.stopLimitPriceMicros) / 1e6,
        target: Number(bracket.safetyTakeProfitPriceMicros) / 1e6,
        reference: Number(originatingBarCloseMicros) / 1e6,
        chartBars: vwap.length,
        sessionVwap: vwap.at(-1),
        missing: minute + 1 - history.length,
      }
    })
    const benchmarkAtr10Bps: number | null = evaluated.rqBenchmarkAtr10Bps
    const benchmarkRqBps: number | null = evaluated.rqBps
    const countAt = (m: number) =>
      protocol.candidateSymbols.filter((symbol) => {
        const bar = tape.get(symbol)?.get(m)
        return bar !== undefined && bar.ingested <= end + protocol.decisionDelaySeconds * 1000
      }).length
    const present = countAt(minute)
    const lookbackPresent = countAt(minute - rollingXenonSchedule.lookbackMinutes)
    windows.push({
      minute,
      present,
      lookbackPresent,
      signals,
      benchmarkAtr10Bps: benchmarkAtr10Bps as number | null,
      benchmarkRqBps: benchmarkRqBps as number | null,
    })
  }
  const phaseClose = Math.min(policy.p2MidExitMinute, flatten - 5)
  return { sessionDate, equity: Number(equityMicros) / 1e6, windows, tape, book, at, phaseClose }
}

type Plan = ReturnType<typeof planWindows>
type Signal = Plan['windows'][number]['signals'][number]
type Mode = 'bars' | 'quotes' | 'long-only'
type Schedule =
  | 'off'
  | 'fixed'
  | 'rolling'
  | 'one-per-window'
  | 'first'
  | 'strong'
  | 'gated-rolling'
  | 'morning'
  | 'afternoon'
const noonMinute = 150

const validQuote = ([event, ingest, bid, ask, bidSize, askSize]: QuoteRow[3], end: number, deadline: number) =>
  end <= event && event <= ingest && ingest <= deadline && bid > 0 && ask >= bid && bidSize > 0 && askSize > 0

const entry = (plan: Plan, signal: Signal, minute: number, origin: number, mode: Mode) => {
  const { side, symbol, reference } = signal
  const long = side === 'LONG'
  const end = plan.at(minute + 1)
  const anchorAt = end + Math.max(2000, protocol.decisionDelaySeconds * 1000)
  let anchor = usdToMicros(reference)
  let quote: QuoteRow | null = null
  if (mode !== 'bars') {
    if (!long && mode === 'long-only') return 'short-unverified'
    const last = plan.tape.get(symbol)?.get(minute)
    if (last === undefined || last.ingested > anchorAt) return 'late-bar'
    const row = plan.book.get(minute + '/' + symbol)
    if (row === undefined) return 'missing-quote'
    if (!validQuote(row[3], end, anchorAt)) return 'late-quote'
    const bid = Result.getOrThrow(priceNumberToMicros(row[3][2], 'bid', 'DOWN'))
    const ask = Result.getOrThrow(priceNumberToMicros(row[3][3], 'ask', 'UP'))
    if ((ask - bid) * 20000n > 5n * (ask + bid)) return 'wide-quote'
    anchor = long ? ask : bid
    quote = row
  }
  const offset = BigInt(v59XenonTradeAnchoredEntryPolicy.maximumEntryLimitOffsetBps)
  const limit = long
    ? quantizeInstrumentPriceMicros(symbol, (anchor * (10000n + offset)) / 10000n, 'DOWN')
    : quantizeInstrumentPriceMicros(symbol, (anchor * (10000n - offset) + 9999n) / 10000n, 'UP')
  const stop = usdToMicros(signal.stop)
  const target = usdToMicros(signal.target)
  const minimum = BigInt(v59XenonTradeAnchoredEntryPolicy.minimumEffectiveStopDistanceBps)
  for (const level of [anchor, limit]) {
    const distance = long ? level - stop : stop - level
    if (level <= 0n || distance * 10000n < minimum * level || (long ? level >= target : level <= target))
      return 'invalid-bracket'
  }
  if (
    !evaluateXenonGraceAntiChaseGuard({
      side,
      minute,
      originatingMinute: origin,
      originatingBarCloseMicros: usdToMicros(reference),
      referencePriceMicros: anchor,
    }).admitted
  )
    return 'adverse-grace'
  const pendingPrice = Math.max(reference, Number(anchor) / 1e6, Number(limit) / 1e6)
  return { limit: Number(limit) / 1e6, pendingPrice, quote, anchorAt }
}

type Entry = Exclude<ReturnType<typeof entry>, string>

const cross = (plan: Plan, signal: Signal, minute: number, { limit, quote, anchorAt }: Entry) => {
  const long = signal.side === 'LONG'
  if (quote === null) {
    const next = plan.tape.get(signal.symbol)?.get(minute + 2)
    if (next === undefined || next.volume === 0) return 'missing-open'
    if (long ? next.open > limit : next.open < limit) return 'missed-limit'
    return { price: next.open, unwind: next.open, entryMinute: minute + 2, depth: Infinity }
  }
  const end = plan.at(minute + 1)
  const execution = quote[4]
  if (!validQuote(execution, end, end + 3000) || execution[0] <= anchorAt) return 'missing-execution-quote'
  const price = long ? execution[3] : execution[2]
  if (long ? price > limit : price < limit) return 'missed-limit'
  return {
    price,
    unwind: long ? execution[2] : execution[3],
    entryMinute: minute + 1,
    depth: Math.floor(long ? execution[5] : execution[4]),
  }
}

const mark = (plan: Plan, s: Signal, entryMinute: number, unwind: number, mode: Mode) => {
  if (entryMinute > plan.phaseClose) return { exitMinute: entryMinute, exit: unwind, stopped: false, gaps: 0 }
  const last = Math.min(plan.phaseClose, entryMinute + s.maxHoldMinutes - 1)
  const rows = plan.tape.get(s.symbol)
  const long = s.side === 'LONG'
  let gaps = 0
  for (let i = entryMinute; i <= last; i++) {
    const b = rows?.get(i)
    if (b === undefined || b.volume === 0) {
      gaps++
      continue
    }
    const stopped = long ? b.low <= s.stop : b.high >= s.stop
    const profit = long ? b.high >= s.target : b.low <= s.target
    if ((stopped && profit) || ((stopped || profit) && mode !== 'bars' && i === entryMinute)) return null
    if (profit) return { exitMinute: i, exit: s.target, stopped: false, gaps }
    if (stopped) {
      if (long ? b.open < s.stopLimit : b.open > s.stopLimit) return null
      return { exitMinute: i, exit: long ? Math.min(s.stop, b.open) : Math.max(s.stop, b.open), stopped, gaps }
    }
    if (i === last) return { exitMinute: i, exit: b.close, stopped, gaps }
  }
  return null
}

export const replayRollingXenon = (plan: Plan, schedule: Schedule, mode: Mode, feeDate = plan.sessionDate) => {
  const skips: Record<string, number> = {}
  const skip = (reason: string) => {
    skips[reason] = (skips[reason] ?? 0) + 1
  }
  const fills: FeeInput[] = []
  const trades = []
  const stoppedSides = new Set<string>()
  let lastExit = -1
  let gross = 0
  let turnover = 0
  let eligible = 0
  let completedP2Baskets = 0
  let incomplete = false
  let incompleteSignals = 0
  for (const {
    minute: origin,
    present,
    lookbackPresent,
    signals: candidates,
    benchmarkAtr10Bps,
    benchmarkRqBps,
  } of plan.windows) {
    if (schedule === 'off' || (schedule === 'fixed' && origin !== policy.p2MidEntryMinute)) continue
    if (schedule === 'first' && trades.length > 0) break
    if (schedule === 'morning' && origin >= noonMinute) break
    if (schedule === 'afternoon' && origin < noonMinute) continue
    if (origin < lastExit) {
      skip('held')
      continue
    }
    if (Math.min(present, lookbackPresent) < protocol.candidateSymbols.length) incompleteSignals++
    if (present === 0 || lookbackPresent === 0) {
      skip(present === 0 ? 'missing-window' : 'missing-lookback')
      continue
    }
    eligible++
    if (candidates.length === 0) {
      skip('no-signal')
      continue
    }
    if (schedule === 'gated-rolling') {
      const gateDecision = evaluateV59RollingOpportunityGate(
        { completedP2Baskets, rqBps: benchmarkRqBps, benchmarkAtr10Bps },
        defaultV59RollingOpportunityGatePolicy,
      )
      if (!gateDecision.admitted) {
        skip('gate-' + (gateDecision.reason ?? 'unknown').toLowerCase())
        continue
      }
    }
    const signals =
      schedule === 'strong'
        ? candidates.filter(({ rqBps, atr10Bps }) => {
            if (rqBps !== null && Math.abs(rqBps) >= atr10Bps / 10) return true
            skip('weak-signal')
            return false
          })
        : candidates
    if (signals.length === 0) continue
    const filled = new Set<string>()
    let firstExit = Infinity
    const clusters = new Map<string, number>()
    let buyingPower = plan.equity
    let availableRisk = (plan.equity * risk.maxAggregateOpenRiskBps) / 10000
    for (let minute = origin; minute <= origin + (mode === 'bars' ? 0 : 2); minute++) {
      if (firstExit <= minute) {
        skip('grace-leg-exited')
        break
      }
      // Freeze the full submission batch before any next-open or execution quote is visible.
      const pending = []
      let cash = buyingPower
      let riskLeft = availableRisk
      const reserved = new Map(clusters)
      for (const signal of signals) {
        const { symbol, side, stopLimit, notionalUsd } = signal
        const long = side === 'LONG'
        if (filled.has(symbol)) continue
        if (stoppedSides.has(symbol + side)) {
          skip('cooldown')
          continue
        }
        const cluster = portfolioRiskClusterForSymbol(symbol) + side
        const count = reserved.get(cluster) ?? 0
        if (count >= risk.maxSameDirectionPerCluster) {
          skip('cluster')
          continue
        }
        const order = entry(plan, signal, minute, origin, mode)
        if (typeof order === 'string') {
          skip(order)
          continue
        }
        const { limit, pendingPrice } = order
        const collateral = pendingPrice * (long ? 1 : portfolioShortCollateralBps / 10000)
        const requested = Math.floor(
          Math.min(notionalUsd / pendingPrice, cash / collateral, riskLeft / Math.abs(limit - stopLimit)),
        )
        if (requested < 1) {
          skip('funding')
          continue
        }
        if (
          !long &&
          mode !== 'bars' &&
          !evaluateShortLiquidityGateV2({
            symbol,
            side,
            plannedQuantityAtoms: BigInt(requested) * quantityScale,
            plannedNotionalMicros: usdToMicros(requested * pendingPrice),
            prior1mVolumeShares: BigInt(Math.floor(plan.tape.get(symbol)!.get(minute)!.volume)),
            displayedBidQuantityAtoms: BigInt(Math.floor(plan.book.get(minute + '/' + symbol)![3][4])) * quantityScale,
            tightFreshQuoteConfirmed: true,
            completedBarClosePriceMicros: usdToMicros(plan.tape.get(symbol)!.get(minute)!.close),
          }).admitted
        ) {
          skip('short-liquidity')
          continue
        }
        pending.push({ signal, order, requested, cluster })
        cash -= requested * collateral
        riskLeft -= requested * Math.abs(limit - stopLimit)
        reserved.set(cluster, count + 1)
        if (mode !== 'bars' || schedule === 'one-per-window') break
      }
      for (const { signal, order, requested, cluster } of pending) {
        const { symbol, side, stop, stopLimit } = signal
        const long = side === 'LONG'
        const { limit } = order
        const fill = cross(plan, signal, minute, order)
        if (typeof fill === 'string') {
          skip(fill)
          continue
        }
        const { price, entryMinute, depth } = fill
        const shares = Math.min(requested, depth)
        if (shares < 1) {
          skip('zero-depth')
          continue
        }
        if (
          (long ? price - stop : stop - price) * 10000 <
            v59XenonTradeAnchoredEntryPolicy.minimumEffectiveStopDistanceBps * price ||
          (long ? price >= signal.target : price <= signal.target)
        ) {
          // An order that crossed outside its usable bracket cannot be treated as a free rejection.
          skip('unpriced')
          incomplete = true
          break
        }
        const funded = shares * price * (long ? 1 : portfolioShortCollateralBps / 10000)
        if (funded > buyingPower) {
          skip('insufficient-collateral')
          incomplete = true
          break
        }
        const exit = mark(plan, signal, entryMinute, fill.unwind, mode)
        if (exit === null) {
          skip('unpriced')
          incomplete = true
          break
        }
        if (exit.stopped) stoppedSides.add(symbol + side)
        filled.add(symbol)
        clusters.set(cluster, (clusters.get(cluster) ?? 0) + 1)
        buyingPower -= funded
        availableRisk -= shares * Math.abs(limit - stopLimit)
        lastExit = Math.max(lastExit, exit.exitMinute)
        firstExit = Math.min(firstExit, exit.exitMinute)
        const pnl = (long ? 1 : -1) * (exit.exit - price) * shares
        gross += pnl
        turnover += (price + exit.exit) * shares
        const quantityAtoms = BigInt(shares) * quantityScale
        fills.push(
          { symbol, side: long ? 'buy' : 'sell', quantityAtoms, notionalMicros: usdToMicros(shares * price) },
          { symbol, side: long ? 'sell' : 'buy', quantityAtoms, notionalMicros: usdToMicros(shares * exit.exit) },
        )
        trades.push({
          symbol,
          side,
          minute: origin,
          entryMinute,
          price,
          limit,
          requested,
          shares,
          ...exit,
          gross: pnl,
          atr10Bps: signal.atr10Bps,
        })
      }
      if (incomplete || filled.size === signals.length || (schedule === 'one-per-window' && pending.length > 0)) break
    }
    if (filled.size > 0) completedP2Baskets++
    if (incomplete) break
  }
  const fees =
    Number(
      Result.getOrThrow(
        calculateSessionFees(fills, intradayExecutionModel, 1000000n, cryptoMaximumTakerFeeBps, feeDate),
      ).totalMicros,
    ) / 1e6
  const net = (bps: number) => (incomplete ? null : gross - fees - (turnover * bps) / 10000)
  const gaps = trades.reduce((sum, t) => sum + t.gaps, 0)
  const missingCoverage =
    gaps > 0 ||
    incompleteSignals > 0 ||
    ['missing-open', 'missing-quote', 'missing-execution-quote', 'late-bar', 'late-quote'].some(
      (reason) => skips[reason] !== undefined,
    )
  return {
    schedule,
    mode,
    eligible,
    incompleteSignals,
    skips,
    trades,
    gross,
    fees,
    turnover,
    gaps,
    netUsd: missingCoverage ? null : net(3),
    stressNetUsd: missingCoverage ? null : net(6),
    observedNetUsd: net(3),
    observedStressNetUsd: net(6),
  }
}

export interface RollingXenonCostStudyInput {
  readonly grossEdgeBps: number | null
  readonly uncertaintyBps: number | null
  readonly spreadBps: number | null
  readonly delayCostBps: number | null
  readonly feeBps: number | null
  readonly slippageBps: number | null
  readonly depthCoverageRatio?: number | null
}

const studyCostKeys = ['uncertaintyBps', 'spreadBps', 'delayCostBps', 'feeBps', 'slippageBps'] as const

export const evaluateRollingXenonStudyCost = (input: RollingXenonCostStudyInput) => {
  const missing: string[] = []
  const gross = input.grossEdgeBps
  if (gross === null || !Number.isFinite(gross)) missing.push('grossEdgeBps')
  let hurdleBps = 0
  for (const field of studyCostKeys) {
    const value = input[field]
    if (value === null || !Number.isFinite(value) || value < 0) missing.push(field)
    else hurdleBps += value
  }
  const depthCoverageRatio = input.depthCoverageRatio
  if (
    depthCoverageRatio !== undefined &&
    (depthCoverageRatio === null || !Number.isFinite(depthCoverageRatio) || depthCoverageRatio <= 0)
  ) {
    missing.push('depthCoverageRatio')
  }
  if (gross === null || missing.length > 0)
    return { status: 'INSUFFICIENT_EVIDENCE' as const, hurdleBps: null, netEdgeBps: null, missing }
  const netEdgeBps = gross - hurdleBps
  if (depthCoverageRatio !== undefined && depthCoverageRatio !== null && depthCoverageRatio < 1) {
    missing.push('displayedDepth')
    // Even with zero extra sweep impact beyond L1 top-of-book, non-positive net edge cannot become profitable.
    return {
      status: netEdgeBps <= 0 ? ('REJECT' as const) : ('INSUFFICIENT_EVIDENCE' as const),
      hurdleBps,
      netEdgeBps,
      missing,
    }
  }
  return { status: netEdgeBps > 0 ? ('ADMIT' as const) : ('REJECT' as const), hurdleBps, netEdgeBps, missing }
}

export interface RollingXenonSessionReturn {
  readonly sessionDate: string
  readonly grossBps: number
  readonly feeBps: number
  readonly exitSpreadBps?: number | null
}

const validStudyDate = (date: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date

export const estimateRollingXenonEdge = (history: readonly RollingXenonSessionReturn[], sessionDate: string) => {
  if (!validStudyDate(sessionDate)) throw new Error('Invalid Rolling Xenon observation date')
  const seen = new Set<string>()
  let grossEdgeBps = 0
  let feeBps = 0
  let m2 = 0
  let exitSpreadMean = 0
  let exitSpreadSampleSize = 0
  for (const row of history) {
    if (!validStudyDate(row.sessionDate)) throw new Error('Invalid Rolling Xenon history date')
    if (row.sessionDate >= sessionDate) continue
    if (seen.has(row.sessionDate) || !Number.isFinite(row.grossBps) || !Number.isFinite(row.feeBps) || row.feeBps < 0)
      throw new Error('Invalid or duplicate Rolling Xenon session return')
    if (row.exitSpreadBps !== undefined && row.exitSpreadBps !== null) {
      if (!Number.isFinite(row.exitSpreadBps) || row.exitSpreadBps < 0)
        throw new Error('Invalid or duplicate Rolling Xenon session return')
      exitSpreadSampleSize += 1
      exitSpreadMean += (row.exitSpreadBps - exitSpreadMean) / exitSpreadSampleSize
    }
    seen.add(row.sessionDate)
    const delta = row.grossBps - grossEdgeBps
    grossEdgeBps += delta / seen.size
    m2 += delta * (row.grossBps - grossEdgeBps)
    feeBps += (row.feeBps - feeBps) / seen.size
  }
  const sampleSize = seen.size
  if (sampleSize < 20)
    return {
      sampleSize,
      grossEdgeBps: null,
      uncertaintyBps: null,
      feeBps: null,
      exitSpreadBps: null,
      exitSpreadSampleSize,
    }
  const uncertaintyBps = 1.96 * Math.sqrt(m2 / (sampleSize - 1) / sampleSize)
  return {
    sampleSize,
    grossEdgeBps,
    uncertaintyBps,
    feeBps,
    exitSpreadBps: exitSpreadSampleSize > 0 ? exitSpreadMean : null,
    exitSpreadSampleSize,
  }
}

export const createRollingXenonStudy = (mode: Mode, valuationDate?: Session['sessionDate']) => {
  const history: RollingXenonSessionReturn[] = []
  let previous = ''
  return (plan: Plan) => {
    const { sessionDate } = plan
    if (sessionDate <= previous) throw new Error('Expected distinct ordered sessions')
    const forecast = estimateRollingXenonEdge(history, sessionDate)
    const costs = {
      ...forecast,
      delayCostBps: 0,
      spreadBps: 6,
      slippageBps: 6,
    }
    const cost = { ...costs, ...evaluateRollingXenonStudyCost(costs) }
    const feeDate = valuationDate ?? sessionDate
    const run = (schedule: Schedule) => replayRollingXenon(plan, schedule, mode, feeDate)
    const off = run('off')
    const rolling = run('rolling')
    const selected = cost.status === 'ADMIT' ? rolling : cost.status === 'REJECT' ? off : null
    const runs = {
      off,
      fixed: run('fixed'),
      rolling,
      onePerWindow: run('one-per-window'),
      first: run('first'),
      strong: run('strong'),
      gatedRolling: run('gated-rolling'),
      morning: run('morning'),
      afternoon: run('afternoon'),
      cost: selected === null ? null : { ...selected, schedule: 'cost' },
    }
    const notional = rolling.trades.reduce((sum, t) => sum + t.shares * t.price, 0)
    if (rolling.netUsd !== null && notional > 0) {
      history.push({
        sessionDate,
        grossBps: (10000 * rolling.gross) / notional,
        feeBps: (10000 * rolling.fees) / notional,
      })
    }
    previous = sessionDate
    return { sessionDate, mode, feeDate, runs, cost, jevFiltered: null }
  }
}

if (import.meta.main) {
  const lines = (path: string) =>
    readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown)
  const quotes = lines(process.argv[3]!).map((row) => Schema.decodeUnknownSync(quoteRow)(row))
  const studies = (['bars', 'quotes', 'long-only'] as const).map((mode) => createRollingXenonStudy(mode))
  for (const data of lines(process.argv[2]!)) {
    const plan = planWindows(Schema.decodeUnknownSync(OpeningSessionSchema)(data), quotes)
    for (const study of studies) console.log(JSON.stringify(study(plan)))
  }
}
