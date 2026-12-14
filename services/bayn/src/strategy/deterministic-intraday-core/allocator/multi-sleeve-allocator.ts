import { Result } from 'effect'
import {
  computeCausalPeakFavorablePriceMicros,
  planCausalBreakevenStopRatchet,
  type BreakevenRatchetPlanInput,
  type CompletedBarExtrema,
} from '../../../execution/breakeven-ratchet'
import { v45CandidateHold45Breakeven30Policy } from '../../../jev/profitability-policy'
import type { ScreenedCandidate } from './entry-evidence'
import { intradayJevPolicy } from '../jev/questions'
import type { IntradayDecision } from '../jev/jev-decision-improver'
import { canReserve, iexStreams, validIexStreams, type IexStreams } from './streams'
import {
  sleeveRiskMultipliers,
  trailingSleeveRisk,
  volatilityMultiplier,
  type SleeveReturn,
} from '../../intraday-alpha/portfolio-allocator'
import { intradayLimits, intradayRisk, priorSessions, sleeves } from '../model'

const equal = sleeves.map(() => 1 / sleeves.length)

const covariance40 = (window: readonly SleeveReturn[]) => {
  const centered = sleeves.map((_, i) => {
    const lane = window.map((row) => row.returns[i] ?? NaN)
    const mean = lane.reduce((s, x) => s + x, 0) / intradayRisk.lookback
    return lane.map((x) => x - mean)
  })
  return centered.map((a, i) =>
    centered.map(
      (b, j) =>
        (a.reduce((s, x, k) => s + x * b[k]!, 0) / (intradayRisk.lookback - 1)) *
        (i === j ? 1 : intradayRisk.offDiagonalMultiplier),
    ),
  )
}

export const intradaySleeveRisk = (
  history: readonly SleeveReturn[],
  session: string,
  lookback: 14 | 40 = intradayRisk.lookback,
) => {
  const prior = priorSessions(history, session, lookback)
  const complete =
    prior.length === lookback &&
    prior.every((row) => row.returns.length === sleeves.length && row.returns.every(Number.isFinite))
  const covariance = !complete
    ? sleeves.map(() => sleeves.map(() => 0))
    : lookback === 14
      ? trailingSleeveRisk(prior, session, sleeves.length).covariance.map((row) => row.map((value) => value ?? 0))
      : covariance40(prior)
  const neutral = !complete || covariance.some((row, i) => !(row[i]! > 0))
  const multipliers = sleeveRiskMultipliers(equal, covariance, intradayRisk.allocation)
  const weights = equal.map((weight, i) => weight * multipliers[i]!)
  const variance = covariance.reduce(
    (sum, row, i) => sum + weights[i]! * row.reduce((s, x, j) => s + x * weights[j]!, 0),
    0,
  )
  const annualForecast = Math.sqrt(Math.max(0, variance * intradayRisk.annualSessions))
  const scale = volatilityMultiplier(intradayRisk.annualVolatilityTarget, complete ? annualForecast : null)
  return { session, lookback, covariance, neutral, annualForecast, scale, weights: weights.map((w) => w * scale) }
}

export interface IntradayAccount {
  readonly session: string
  readonly decisionMinute: number
  /** Every held and working leg at absolute marked/worst funded weight, rounded up. */
  readonly exposure: readonly { readonly symbol: string; readonly weightBps: number }[]
  readonly reservedSymbols: readonly string[]
  readonly streams: readonly (IexStreams | null)[]
  readonly grossCapBps: number
  readonly availableSlots: number
}

export interface IntradayAllocation {
  readonly decision: IntradayDecision
  readonly weightBps: number
  readonly qqqWeightBps: number
}

const { perNameBps } = intradayLimits
const scaleDown = (bps: number, multiplier: number) => Number((BigInt(bps) * BigInt(multiplier)) / 10_000n)

const fundingBook = (risk: ReturnType<typeof intradaySleeveRisk>, account: IntradayAccount) => {
  if (
    risk.session !== account.session ||
    risk.weights.length !== sleeves.length ||
    !risk.weights.every((w) => Number.isFinite(w) && w >= 0) ||
    !Number.isInteger(account.decisionMinute) ||
    account.decisionMinute < 0 ||
    account.decisionMinute >= 390 ||
    !account.streams
      .slice(0, account.decisionMinute + 1)
      .every((stream) => stream === null || validIexStreams(stream)) ||
    !Number.isInteger(account.grossCapBps) ||
    account.grossCapBps < 0 ||
    account.grossCapBps > intradayLimits.grossCapBps ||
    !Number.isSafeInteger(account.availableSlots) ||
    account.availableSlots < 0
  )
    throw new RangeError('Invalid intraday account limits or risk session')
  let grossBps = 0
  const used = new Map<string, number>()
  const reserved = new Set(account.reservedSymbols)
  const add = (symbol: string, bps: number) => {
    if (!Number.isSafeInteger(bps) || bps < 0 || !Number.isSafeInteger(grossBps + bps))
      throw new RangeError('Expected absolute funded weight in bps')
    used.set(symbol, (used.get(symbol) ?? 0) + bps)
    grossBps += bps
    reserved.add(symbol)
  }
  for (const position of account.exposure) add(position.symbol, position.weightBps)
  const room = (symbol: string) => perNameBps - (used.get(symbol) ?? 0)
  const weight = (c: ScreenedCandidate, jevMultiplierBps: number) => {
    if (
      !Number.isInteger(jevMultiplierBps) ||
      jevMultiplierBps < intradayJevPolicy.minMultiplierBps ||
      jevMultiplierBps > intradayJevPolicy.maxMultiplierBps ||
      !Number.isInteger(c.spyMultiplierBps) ||
      c.spyMultiplierBps < 5_000 ||
      c.spyMultiplierBps > 10_000
    )
      throw new RangeError('Invalid entry multiplier')
    const lane = sleeves.indexOf(c.sleeve)
    if (
      lane < 0 ||
      !Number.isFinite(c.nativeWeight) ||
      c.nativeWeight <= 0 ||
      c.session !== account.session ||
      c.decisionMinute !== account.decisionMinute ||
      c.entryMinute >= c.exitByMinute ||
      c.exitByMinute > c.sessionFlatMinute ||
      !canReserve(reserved, c, account.streams)
    )
      return 0
    const hedge = c.qqqIntentShares !== 0
    const headroom = Math.min(
      room(c.symbol),
      hedge ? room('QQQ') : perNameBps,
      Math.floor((account.grossCapBps - grossBps) / (hedge ? 2 : 1)),
    )
    if (headroom <= 0) return 0
    const baseline = Math.min(headroom, Math.floor(c.nativeWeight * risk.weights[lane]! * 10_000))
    const tilted = Math.min(headroom, scaleDown(baseline, jevMultiplierBps))
    return scaleDown(tilted, c.spyMultiplierBps)
  }
  const snapshot = () => ({ grossBps, streams: iexStreams(reserved) })
  return { add, weight, snapshot }
}

// Do not spend one of six Jev slots on a candidate that cannot fit even at maximum conviction.
export const entryCapacity = (risk: ReturnType<typeof intradaySleeveRisk>, account: IntradayAccount) => {
  const book = fundingBook(risk, account)
  return {
    empty: { ...book.snapshot(), entries: [] as IntradayAllocation[] },
    fundable: (candidate: ScreenedCandidate) => account.availableSlots > 0 && book.weight(candidate, 12_500) > 0,
  }
}

export const allocateIntradayPortfolio = (
  risk: ReturnType<typeof intradaySleeveRisk>,
  decisions: readonly IntradayDecision[],
  account: IntradayAccount,
) => {
  const book = fundingBook(risk, account)
  if (
    new Set(decisions.map((decision) => decision.candidate.slot)).size !== decisions.length ||
    !decisions.every(
      (decision) =>
        Number.isFinite(decision.compositePriority) &&
        (decision.verdict !== 'neutral' || decision.jevMultiplierBps === 10_000),
    )
  )
    throw new RangeError('Invalid or duplicate intraday decisions')
  const entries: IntradayAllocation[] = []
  const sides = new Map<string, 'LONG' | 'SHORT'>()
  const priority = decisions.toSorted(
    (a, b) => b.compositePriority - a.compositePriority || a.candidate.slot - b.candidate.slot,
  )
  for (const decision of priority) {
    if (entries.length === account.availableSlots) break
    const { candidate: c, verdict, jevMultiplierBps } = decision
    if (verdict === 'veto' || verdict === 'abstain') continue
    if (verdict !== 'admit' && verdict !== 'neutral') throw new RangeError('Invalid intraday decision verdict')
    const hedge = c.qqqIntentShares !== 0
    if (
      (sides.get(c.symbol) !== undefined && sides.get(c.symbol) !== c.side) ||
      (hedge && sides.get('QQQ') !== undefined && sides.get('QQQ') !== 'SHORT')
    )
      continue
    const weightBps = book.weight(c, jevMultiplierBps)
    if (weightBps <= 0) continue
    book.add(c.symbol, weightBps)
    sides.set(c.symbol, c.side)
    if (hedge) {
      book.add('QQQ', weightBps)
      sides.set('QQQ', 'SHORT')
    }
    entries.push({ decision, weightBps, qqqWeightBps: hedge ? -weightBps : 0 })
  }
  return { entries, ...book.snapshot() }
}

/** Plan only. The execution controller still owns position lineage, quote checks and any replacement. */
export const planIntradayBreakeven = (
  input: Omit<BreakevenRatchetPlanInput, 'policy' | 'peakFavorablePriceMicros'> & {
    readonly entryOccurredAt: string
    readonly observedAt: string
    readonly completedBars: readonly CompletedBarExtrema[]
  },
) =>
  Result.gen(function* () {
    const peakFavorablePriceMicros = yield* computeCausalPeakFavorablePriceMicros(input)
    return yield* planCausalBreakevenStopRatchet({
      ...input,
      peakFavorablePriceMicros,
      policy: v45CandidateHold45Breakeven30Policy,
    })
  })
