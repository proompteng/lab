import { withShyCarry } from '@/src/strategy/macro-etf-core/planner'
import { asset, type Etf, parameters, universe } from '@/src/strategy/macro-etf-core/policy'
import { macroRiskRules } from '@/src/strategy/macro-portfolio/risk'
import { sum } from '@/tools/research-lib/statistics'

const pearson = (a: readonly number[], b: readonly number[]): number | null => {
  if (a.length < 2 || a.length !== b.length) return null
  const meanA = sum(a) / a.length
  const meanB = sum(b) / b.length
  let cross = 0
  let sqA = 0
  let sqB = 0
  for (let i = 0; i < a.length; i++) {
    const da = a[i] - meanA
    const db = b[i] - meanB
    cross += da * db
    sqA += da * da
    sqB += db * db
  }
  return sqA > 0 && sqB > 0 ? cross / Math.sqrt(sqA * sqB) : null
}

export const cashV3Rules = {
  reviewSessions: 42,
  firstO1OpenIndex: 128,
  driftBand: 0.12,
  trendSessions: [63, 126],
  fullTrendAt: 0.03,
  covarianceSessions: 126,
  targetVolatility: 0.07,
  maxO1Weight: 0.5,
  carry: parameters.carry,
  o1Budgets: { SPY: 0.35, GLD: 0.25, IEF: 0.15, DBC: 0.15, UUP: 0.1 },
} as const

export const cashV3Start = { f4: 35_000, o1: 25_000 } as const

export type CashV3Weights = readonly number[]
export type CashV3Marks = { readonly date: string; readonly prices: readonly (bigint | undefined)[] }
type Returns = readonly (number | undefined)[]

const carry = asset[cashV3Rules.carry]
const optional = new Set<Etf>(parameters.optionalCandidates)
const trendBudgets: Readonly<Partial<Record<Etf, number>>> = cashV3Rules.o1Budgets

export const cashV3PriceAt = (marks: CashV3Marks, i: number) => {
  const price = marks.prices[i]
  if (price === undefined) throw new Error(`Missing price: ${universe[i]} ${marks.date}`)
  return price
}

const returnAt = (row: Returns, i: number) => {
  const dailyReturn = row[i]
  if (dailyReturn === undefined) throw new Error(`Incomplete covariance for ${universe[i]}`)
  return dailyReturn
}

const projectedReturn = (weights: CashV3Weights, row: Returns) =>
  weights.reduce((total, weight, i) => total + (weight === 0 ? 0 : weight * returnAt(row, i)), 0)

const baseTargets = (frozen: CashV3Weights, closes: readonly CashV3Marks[]) => {
  const { covarianceSessions, trendSessions, fullTrendAt, maxO1Weight } = cashV3Rules
  const window = closes.slice(-covarianceSessions - 1)
  const current = window.at(-1)
  if (current === undefined || window.length !== covarianceSessions + 1)
    throw new Error('Incomplete cash v3 close history')

  // As in v2, a recently listed F4 candidate stays parked until it has a complete minimum risk window.
  const recent = window.slice(-macroRiskRules.lookback - 1)
  const f4 = withShyCarry(
    frozen.map((weight, i) =>
      optional.has(universe[i]) && recent.some(({ prices }) => prices[i] === undefined) ? 0 : weight,
    ),
  )
  const o1 = universe.map((symbol, i) => {
    const budget = trendBudgets[symbol]
    if (budget === undefined) return 0
    const relative = (row: CashV3Marks) => Number(cashV3PriceAt(row, i)) / Number(cashV3PriceAt(row, carry))
    const trends = trendSessions.map((horizon) => relative(current) / relative(window[window.length - 1 - horizon]) - 1)
    const conviction = 0.5 + sum(trends) / (2 * trendSessions.length * fullTrendAt)
    return budget * Math.min(1, Math.max(0, conviction))
  })

  const returns = window.slice(1).flatMap((close, t): Returns[] => {
    const before = window[t]
    const row = universe.map((symbol, i) => {
      if (optional.has(symbol) && (close.prices[i] === undefined || before.prices[i] === undefined)) return undefined
      return Number(cashV3PriceAt(close, i)) / Number(cashV3PriceAt(before, i)) - 1
    })
    // An optional F4 holding may have the 63-session minimum but not the full 126-session history.
    return f4.some((weight, i) => weight > 0 && row[i] === undefined) ? [] : [row]
  })
  if (returns.length < macroRiskRules.lookback) throw new Error(`Incomplete cash v3 covariance: ${current.date}`)

  const cash = returns.map((row) => returnAt(row, carry))
  const f4Excess = returns.map((row, i) => projectedReturn(f4, row) - cash[i])
  // Discount the fraction of each O1 asset's variance explained by positive F4 co-movement.
  // Restore the original trend budget across the independent exposures, subject to the single-ETF cap.
  const independent = o1.map((weight, i) => {
    if (weight === 0) return 0
    const excess = returns.map((row, t) => returnAt(row, i) - cash[t])
    // With no return dispersion the component has no measured overlap to discount.
    const overlap = Math.max(0, pearson(f4Excess, excess) ?? 0)
    return weight * Math.max(0, 1 - overlap ** 2)
  })
  const independentGross = sum(independent)
  const o1Gross = sum(o1)
  return {
    f4,
    o1: withShyCarry(
      independent.map((weight) =>
        independentGross === 0 ? 0 : Math.min(maxO1Weight, (weight * o1Gross) / independentGross),
      ),
    ),
    returns,
    cash,
    f4Excess,
  }
}

export const computeCashV3Targets = (frozen: CashV3Weights, closes: readonly CashV3Marks[], f4Share: number) => {
  const { f4, o1, returns, cash, f4Excess } = baseTargets(frozen, closes)
  // Under a zero-mean return forecast, solve E[(SHY + scale * excess)²] <= target².
  // Include SHY's risk and its cross term with the paired ETF baskets.
  let excessVariance = 0
  let twiceCross = 0
  let cashVariance = 0
  for (const [i, row] of returns.entries()) {
    const excess = f4Share * f4Excess[i] + (1 - f4Share) * (projectedReturn(o1, row) - cash[i])
    excessVariance += excess ** 2
    twiceCross += 2 * excess * cash[i]
    cashVariance += cash[i] ** 2
  }
  const budget = (cashV3Rules.targetVolatility ** 2 * returns.length) / macroRiskRules.annualSessions
  const offset = cashVariance - budget
  const scale =
    excessVariance + twiceCross + offset <= 0
      ? 1
      : offset > 0 || excessVariance === 0
        ? 0
        : (-twiceCross + Math.sqrt(twiceCross ** 2 - 4 * excessVariance * offset)) / (2 * excessVariance)
  const scaledF4 = withShyCarry(f4.map((weight) => weight * scale))
  const scaledO1 = withShyCarry(o1.map((weight) => weight * scale))
  const combined = withShyCarry(universe.map((_, i) => f4Share * scaledF4[i] + (1 - f4Share) * scaledO1[i]))
  return {
    f4: scaledF4,
    o1: scaledO1,
    combined,
    scale,
    covarianceSessionsUsed: returns.length,
  }
}
