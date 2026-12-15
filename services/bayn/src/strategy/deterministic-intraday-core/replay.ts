import type { SleeveReturn } from '../intraday-alpha/portfolio-allocator'
import { intradaySleeveRisk } from './allocator/multi-sleeve-allocator'
import { scheduleStreams } from './allocator/streams'
import { intradayRisk, priorSessions, sleeves, type IntradayTape, type Panel } from './model'
import { crossAssetCatchup } from './sleeves/cross-asset-catchup'
import { openingHourMomentum } from './sleeves/opening-hour-momentum'

const isPositiveFinite = (value: number) => Number.isFinite(value) && value > 0

const checkPanel = (panel: Panel, count: number) => {
  for (const bars of Object.values(panel)) {
    if (bars == null) continue
    for (let i = 0; i < Math.min(count, bars.length); i++) {
      const bar = bars[i]
      if (bar == null) continue
      const { open, high, low, close, volume, vwap } = bar
      if (
        !isPositiveFinite(open) ||
        !isPositiveFinite(high) ||
        !isPositiveFinite(low) ||
        !isPositiveFinite(close) ||
        !isPositiveFinite(volume) ||
        !isPositiveFinite(vwap) ||
        low > Math.min(open, close, vwap) ||
        high < Math.max(open, close, vwap)
      )
        throw new RangeError('Invalid intraday bar')
    }
  }
}

const checkTape = (day: IntradayTape, through: number) => {
  if (![210, 390].includes(day.minutes) || !Number.isInteger(through) || through < 0 || through >= day.minutes)
    throw new RangeError('Invalid equity session cut')
  checkPanel(day.one, Math.min(120, through + 1))
  checkPanel(day.core, Math.floor((through + 1) / 5))
  checkPanel(day.sectors, Math.floor((through + 1) / 5))
}

/** Standalone sleeve attempts and the W10-01 reference schedule. No account or broker authority. */
export const replayIntradayCore = (
  today: IntradayTape,
  history: readonly IntradayTape[],
  throughMinute: number,
  options?: { readonly requireReferenceLiquidation?: boolean },
) => {
  checkTape(today, throughMinute)
  const prior = priorSessions(history, today.session, intradayRisk.lookback)
  for (const day of prior) checkTape(day, day.minutes - 1)
  const requireReferenceLiquidation = options?.requireReferenceLiquidation ?? true
  const { orders, orbWatch, gapWatch, lastTailwindMinute } = openingHourMomentum(
    today,
    prior,
    throughMinute,
    requireReferenceLiquidation,
  )
  const five = crossAssetCatchup(today, prior, throughMinute, requireReferenceLiquidation)
  const native = [...orders, ...five]
  const { streams, attempts } = scheduleStreams(native, orbWatch, gapWatch, throughMinute)
  // The live policy ranks these before reserving, not after the reference schedule has spent the slots.
  const candidates = native
    .map((order) => order.candidate)
    .filter((c) => c.decisionMinute === throughMinute && c.nativeWeight > 0)
  return { attempts, streams, orbWatch, gapWatch, lastTailwindMinute, candidates }
}

/** Settle the reference schedule at session end, never on an unfinished prefix. */
export const settleIntradaySession = (
  today: IntradayTape,
  history: readonly IntradayTape[],
  returns: readonly SleeveReturn[],
) => {
  const replay = replayIntradayCore(today, history, today.minutes - 1)
  const risk = intradaySleeveRisk(returns, today.session)
  const trades = replay.attempts.filter((o) => o.admitted && o.entryFillMinute !== null)
  const minutePrints = new Set<string>()
  for (const trade of trades) {
    if (trade.candidate.intentUnits === 'signed_notional') continue
    for (const m of [trade.entryFillMinute, trade.scaleOutMinute, trade.exitFillMinute]) {
      if (m !== null) minutePrints.add(`${trade.candidate.symbol}:${m}`)
    }
  }

  // One common price per broker print. A concurrent 1m change takes precedence over the 5m codec.
  const fills: { slot: number; symbol: string; minute: number; price: number; shares: number }[] = []
  const flows = new Map<string, { symbol: string; minute: number; price: number; quantity: number[] }>()
  for (const trade of trades) {
    const { candidate, entryFillMinute, scaleOutMinute, exitFillMinute } = trade
    if (entryFillMinute === null || exitFillMinute === null) throw new RangeError('Incomplete shadow trade')
    const lane = sleeves.indexOf(candidate.sleeve)
    const price = (symbol: string, minute: number) => {
      const value =
        symbol === 'QQQ' || minutePrints.has(`${symbol}:${minute}`)
          ? today.one[symbol]?.[minute]?.open
          : (lane === 0 ? today.core : today.sectors)[symbol]?.[minute / 5]?.open
      if (value === undefined) throw new RangeError('Missing execution print')
      return value
    }
    const change = (symbol: string, minute: number, delta: number) => {
      const key = `${symbol}:${minute}`
      const flow = flows.get(key) ?? { symbol, minute, price: price(symbol, minute), quantity: sleeves.map(() => 0) }
      fills.push({ slot: candidate.slot, symbol, minute, price: flow.price, shares: delta })
      flow.quantity[lane] = flow.quantity[lane]! + delta
      flows.set(key, flow)
    }
    const { symbol, intent, qqqIntentShares } = candidate
    const quantity = candidate.intentUnits === 'shares' ? intent : intent / price(symbol, entryFillMinute)
    change(symbol, entryFillMinute, quantity)
    if (scaleOutMinute !== null) change(symbol, scaleOutMinute, -quantity / 2)
    change(symbol, exitFillMinute, scaleOutMinute === null ? -quantity : -quantity / 2)
    if (qqqIntentShares !== 0) {
      change('QQQ', entryFillMinute, qqqIntentShares)
      change('QQQ', exitFillMinute, -qqqIntentShares)
    }
  }
  const net = sleeves.map(() => 0)
  const positions = new Map<string, number>()
  let gross = 0,
    turnover = 0,
    roundTrips = 0
  for (const { symbol, minute, price, quantity } of [...flows.values()].sort((a, b) => a.minute - b.minute)) {
    if (minute > today.minutes - 5) throw new RangeError('Execution past hard flat')
    let shares = 0
    for (const [lane, delta] of quantity.entries()) {
      const cash = price * delta
      net[lane] = net[lane]! - cash - Math.abs(cash) / 10_000
      shares += delta * risk.weights[lane]!
    }
    gross -= price * shares
    turnover += Math.abs(price * shares)
    const prior = positions.get(symbol) ?? 0
    const next = prior + shares
    // W10 counts one broker episode per opening or reversal, not one per contributing sleeve.
    if (Math.abs(next) < 1e-14) positions.delete(symbol)
    else {
      if (Math.sign(next) !== Math.sign(prior)) roundTrips++
      positions.set(symbol, next)
    }
  }
  if (positions.size !== 0) throw new RangeError('Non-flat intraday settlement')
  return { ...replay, risk, shadow: { session: today.session, returns: net }, fills, roundTrips, gross, turnover }
}
