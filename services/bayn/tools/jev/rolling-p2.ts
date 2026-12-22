import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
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
import { evaluateXenonGraceAntiChaseGuard } from '../../src/jev/xenon-orders'
import { xenonEntryOrdersWithFeatures } from '../../src/jev/xenon-signals'
import { quantityScale } from '../../src/quantity'
import { calculateSessionFees, type FeeInput } from '../../src/strategy/execution-model/fees'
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
    const contexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures({
        protocol,
        snapshot: { manifest, bars: available },
        xenonHistory,
        portfolio: { brokerState: { account: { equityMicros }, positions: [] } },
      }),
    )
    const signals = contexts.map(({ order, atr10Bps, rqBps, originatingBarCloseMicros }) => {
      const { symbol, side, bracketMicros, notionalUsd, maxHoldMinutes } = order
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
        throw new Error('Invalid P2 bracket for ' + symbol)
      const history = available.filter((b) => b.symbol === symbol)
      const vwap = computeCausalSessionVwapFromHistory(history, 120)
      return {
        symbol,
        side,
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
    const present = available.filter((b) => b.minute === minute).length
    windows.push({ minute, present, signals })
  }
  const phaseClose = Math.min(policy.p2MidExitMinute, flatten - 5)
  return { sessionDate, equity: Number(equityMicros) / 1e6, windows, tape, book, at, phaseClose }
}

type Plan = ReturnType<typeof planWindows>
type Signal = Plan['windows'][number]['signals'][number]
type Mode = 'bars' | 'quotes' | 'long-only'

const entry = (plan: Plan, signal: Signal, minute: number, origin: number, mode: Mode) => {
  const { side, symbol, reference } = signal
  const long = side === 'LONG'
  if (mode === 'bars') {
    const next = plan.tape.get(symbol)?.get(minute + 2)
    if (next === undefined || next.volume === 0) return 'missing-open'
    return { price: next.open, unwind: next.open, entryMinute: minute + 2, depth: Infinity }
  }
  if (!long && mode === 'long-only') return 'short-unverified'
  const row = plan.book.get(minute + '/' + symbol)
  const end = plan.at(minute + 1)
  const last = plan.tape.get(symbol)?.get(minute)
  const anchorAt = Math.max(end + 2000, end + protocol.decisionDelaySeconds * 1000)
  if (last === undefined || last.ingested > anchorAt) return 'late-bar'
  if (row === undefined) return 'missing-quote'
  const valid = ([event, ingest, bid, ask, bidSize, askSize]: QuoteRow[3], deadline: number) =>
    end <= event && event <= ingest && ingest <= deadline && bid > 0 && ask >= bid && bidSize > 0 && askSize > 0
  if (!valid(row[3], anchorAt)) return 'late-quote'
  const [, , bid, ask] = row[3]
  if ((ask - bid) * 20000 > 5 * (ask + bid)) return 'wide-quote'
  const anchor = long ? ask : bid
  if (
    !evaluateXenonGraceAntiChaseGuard({
      side,
      minute,
      originatingMinute: origin,
      originatingBarCloseMicros: usdToMicros(reference),
      referencePriceMicros: usdToMicros(anchor),
    }).admitted
  )
    return 'adverse-grace'
  if (!valid(row[4], end + 3000) || row[4][0] <= anchorAt) return 'missing-execution-quote'
  const price = long ? row[4][3] : row[4][2]
  if ((long ? price - anchor : anchor - price) * 10000 > anchor * protocol.maximumEntryLimitSlippageBps)
    return 'missed-limit'
  return {
    price,
    unwind: long ? row[4][2] : row[4][3],
    entryMinute: minute + 1,
    depth: Math.floor(long ? row[4][5] : row[4][4]),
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

export const replayP2 = (plan: Plan, schedule: 'off' | 'fixed' | 'rolling' | 'before-close', mode: Mode) => {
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
  let incomplete = false
  for (const { minute: origin, present, signals } of plan.windows) {
    if (schedule === 'off' || (schedule === 'fixed' && origin !== policy.p2MidEntryMinute)) continue
    if (schedule === 'before-close' && origin >= plan.phaseClose) continue
    if (origin < lastExit) {
      skip('held')
      continue
    }
    if (present === 0) {
      skip('missing-window')
      continue
    }
    eligible++
    if (signals.length === 0) {
      skip('no-signal')
      continue
    }
    const filled = new Set<string>()
    const clusters = new Map<string, number>()
    let buyingPower = plan.equity
    let availableRisk = (plan.equity * risk.maxAggregateOpenRiskBps) / 10000
    for (let minute = origin; minute <= origin + (mode === 'bars' ? 0 : 2); minute++) {
      for (const signal of signals) {
        const { symbol, side, stop, stopLimit, notionalUsd } = signal
        const long = side === 'LONG'
        if (filled.has(symbol)) continue
        if (stoppedSides.has(symbol + side)) {
          skip('cooldown')
          continue
        }
        const cluster = portfolioRiskClusterForSymbol(symbol) + side
        const count = clusters.get(cluster) ?? 0
        if (count >= risk.maxSameDirectionPerCluster) {
          skip('cluster')
          continue
        }
        const fill = entry(plan, signal, minute, origin, mode)
        if (typeof fill === 'string') {
          skip(fill)
          continue
        }
        const { price, entryMinute, depth } = fill
        if (
          (long ? price - stop : stop - price) * 10000 < 15 * price ||
          (long ? price >= signal.target : price <= signal.target)
        ) {
          skip('invalid-bracket')
          continue
        }
        const collateral = price * (long ? 1 : portfolioShortCollateralBps / 10000)
        const requested = Math.floor(
          Math.min(notionalUsd / price, buyingPower / collateral, availableRisk / Math.abs(price - stopLimit)),
        )
        const shares = Math.min(requested, depth)
        if (shares < 1) {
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
            plannedNotionalMicros: usdToMicros(requested * price),
            prior1mVolumeShares: BigInt(Math.floor(plan.tape.get(symbol)!.get(minute)!.volume)),
            displayedBidQuantityAtoms: BigInt(depth) * quantityScale,
            tightFreshQuoteConfirmed: true,
            completedBarClosePriceMicros: usdToMicros(plan.tape.get(symbol)!.get(minute)!.close),
          }).admitted
        ) {
          skip('short-liquidity')
          continue
        }
        const exit = mark(plan, signal, entryMinute, fill.unwind, mode)
        if (exit === null) {
          skip('unpriced')
          incomplete = true
          break
        }
        if (exit.stopped) stoppedSides.add(symbol + side)
        filled.add(symbol)
        clusters.set(cluster, count + 1)
        buyingPower -= shares * collateral
        availableRisk -= shares * Math.abs(price - stopLimit)
        lastExit = Math.max(lastExit, exit.exitMinute)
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
          requested,
          shares,
          ...exit,
          gross: pnl,
          atr10Bps: signal.atr10Bps,
        })
        if (mode !== 'bars') break
      }
      if (incomplete || filled.size === signals.length || (filled.size > 0 && lastExit <= minute + 1)) break
    }
    if (incomplete) break
  }
  const fees =
    Number(
      Result.getOrThrow(
        calculateSessionFees(fills, intradayExecutionModel, 1000000n, cryptoMaximumTakerFeeBps, plan.sessionDate),
      ).totalMicros,
    ) / 1e6
  const net = (bps: number) => (incomplete ? null : gross - fees - (turnover * bps) / 10000)
  const gaps = trades.reduce((sum, t) => sum + t.gaps, 0)
  const missingCoverage =
    gaps > 0 ||
    ['missing-window', 'missing-open', 'missing-quote', 'missing-execution-quote', 'late-bar', 'late-quote'].some(
      (reason) => skips[reason] !== undefined,
    )
  return {
    schedule,
    mode,
    eligible,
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

if (import.meta.main) {
  const lines = (path: string) =>
    readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown)
  const quotes = lines(process.argv[3]!).map((row) => Schema.decodeUnknownSync(quoteRow)(row))
  let previous = ''
  for (const data of lines(process.argv[2]!)) {
    const plan = planWindows(Schema.decodeUnknownSync(OpeningSessionSchema)(data), quotes)
    if (plan.sessionDate <= previous) throw new Error('Expected distinct ordered sessions')
    previous = plan.sessionDate
    const runs = (['off', 'fixed', 'rolling', 'before-close'] as const).flatMap((schedule) =>
      (['bars', 'quotes', 'long-only'] as const).map((mode) => replayP2(plan, schedule, mode)),
    )
    console.log(JSON.stringify({ sessionDate: plan.sessionDate, windows: plan.windows, runs }))
  }
}
