import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { strictParseOptions } from '../../schemas'

export class MacroSwingGrowthError extends Data.TaggedError('MacroSwingGrowthError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const failure = (message: string, cause?: unknown) => Result.fail(new MacroSwingGrowthError({ message, cause }))

// Wave 4 Sleeve 7 panel.py column order, not the publisher's alphabetical order.
export const universe = Object.freeze([
  'SPY',
  'EFA',
  'EEM',
  'VNQ',
  'DBC',
  'GLD',
  'IEF',
  'TLT',
  'NVDA',
  'AVGO',
  'AMD',
  'MU',
  'MRVL',
  'COHR',
  'WDC',
  'LITE',
  'CRDO',
] as const)
export type Asset = (typeof universe)[number]
export const AssetSchema = Schema.Literals(universe)
export const asset = Object.freeze(
  Object.fromEntries(universe.map((symbol, i) => [symbol, i])) as Record<Asset, number>,
)

export const parameters = Object.freeze({
  freezeSha256: 'adfce96087411a22657a31acce4afe7025e8f2fcde37b3b6064b0527a571780c',
  modelSha256: 'fd734e89536ed55b069033c0ec80450838fffc93cf048061ca631caee712fd2b',
  spyShare: 0.7,
  growthShare: 0.65,
  etfCloses: 61,
  stockCloses: 201,
  horizons: Object.freeze([20, 60, 120, 200] as const),
  trendWeights: Object.freeze([0.1, 0.2, 0.35, 0.35] as const),
  annualSessions: 252,
  fastVarianceShare: 0.4,
  volatilityFloor: 0.04,
  volatilityCeiling: 10,
  convictionBase: 0.65,
  convictionSlope: 0.35,
  relativeSlope: 0.55,
  canaries: Object.freeze(['SPY', 'EEM'] as const),
  equityBudget: 0.75,
  commodityBudget: 0.075,
  defenseBase: 0.175,
  defenseBoost: 0.5,
  havenPriors: Object.freeze([0.55, 0.27, 0.18] as const),
  targetVolatility: 0.12,
  spyCap: 0.45,
  etfCap: 0.35,
  stockCap: 0.05,
  growthCap: 0.24,
  grossCap: 0.99,
  roundTripBps: Object.freeze([1, 5, 10, 2, 20] as const),
})

export const positionCap = (i: number) =>
  i === asset.SPY ? parameters.spyCap : i < asset.NVDA ? parameters.etfCap : parameters.stockCap

export const validAllocation = (weights: readonly number[]) =>
  weights.length === universe.length &&
  weights.every((w, i) => Number.isFinite(w) && w >= 0 && w <= positionCap(i)) &&
  weights.reduce((sum, w) => sum + w, 0) <= parameters.grossCap + 1e-14 &&
  weights.slice(asset.NVDA).reduce((sum, w) => sum + w, 0) <= parameters.growthCap + 1e-14

export const growthPolicy = Object.freeze({ schema: 'bayn.macro-swing-growth-policy.v1', profile: 'growth' } as const)
export const MacroSwingGrowthPolicySchema = Schema.Struct({
  schema: Schema.Literal(growthPolicy.schema),
  profile: Schema.Literal(growthPolicy.profile),
})

export const decodeMacroSwingGrowthPolicy = (input: unknown) => {
  const decoded = Schema.decodeUnknownResult(MacroSwingGrowthPolicySchema, strictParseOptions)(input)
  if (Result.isFailure(decoded)) return failure('Invalid macro swing growth policy', decoded.failure)
  const policy = { ...decoded.success, universe, parameters }
  const hash = canonicalHashV1Result(policy)
  if (Result.isFailure(hash)) return failure('Invalid canonical macro swing growth policy', hash.failure)
  return Result.succeed(Object.freeze({ ...policy, hash: hash.success }))
}
