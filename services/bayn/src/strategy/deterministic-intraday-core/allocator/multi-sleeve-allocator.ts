import {
  sleeveRiskMultipliers,
  trailingSleeveRisk,
  volatilityMultiplier,
  type SleeveReturn,
} from '../../intraday-alpha/portfolio-allocator'
import { priorSessions, sleeves } from '../model'

const equal = sleeves.map(() => 1 / sleeves.length)

const covariance40 = (window: readonly SleeveReturn[]) => {
  const centered = sleeves.map((_, i) => {
    const lane = window.map((row) => row.returns[i] ?? NaN)
    const mean = lane.reduce((s, x) => s + x, 0) / 40
    return lane.map((x) => x - mean)
  })
  return centered.map((a, i) =>
    centered.map((b, j) => (a.reduce((s, x, k) => s + x * b[k]!, 0) / 39) * (i === j ? 1 : 0.5)),
  )
}

export const intradaySleeveRisk = (history: readonly SleeveReturn[], session: string, lookback: 14 | 40 = 40) => {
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
  const multipliers = sleeveRiskMultipliers(equal, covariance, 'inverse-vol')
  const weights = equal.map((weight, i) => weight * multipliers[i]!)
  const variance = covariance.reduce(
    (sum, row, i) => sum + weights[i]! * row.reduce((s, x, j) => s + x * weights[j]!, 0),
    0,
  )
  const annualForecast = Math.sqrt(Math.max(0, variance * 252))
  const scale = volatilityMultiplier(0.1, complete ? annualForecast : null)
  return { session, lookback, covariance, neutral, annualForecast, scale, weights: weights.map((w) => w * scale) }
}
