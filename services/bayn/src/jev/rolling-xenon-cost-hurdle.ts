import { Schema } from 'effect'

export const ROLLING_XENON_COST_HURDLE_SCHEMA_VERSION = 'bayn.rolling-xenon-cost-hurdle.v1' as const

export const RollingXenonCostHurdleInputSchema = Schema.Struct({
  grossEdgeBps: Schema.NullOr(Schema.Finite),
  uncertaintyBps: Schema.NullOr(Schema.Finite),
  spreadBps: Schema.NullOr(Schema.Finite),
  delayCostBps: Schema.NullOr(Schema.Finite),
  feeBps: Schema.NullOr(Schema.Finite),
  slippageBps: Schema.NullOr(Schema.Finite),
  depthCoverageRatio: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
})
export type RollingXenonCostHurdleInput = typeof RollingXenonCostHurdleInputSchema.Type

export const RollingXenonCostHurdleStatusSchema = Schema.Literals(['ADMIT', 'REJECT', 'INSUFFICIENT_EVIDENCE'])
export type RollingXenonCostHurdleStatus = typeof RollingXenonCostHurdleStatusSchema.Type

export const RollingXenonCostHurdleDecisionSchema = Schema.Struct({
  status: RollingXenonCostHurdleStatusSchema,
  hurdleBps: Schema.NullOr(Schema.Finite),
  netEdgeBps: Schema.NullOr(Schema.Finite),
  missing: Schema.Array(Schema.String),
})
export type RollingXenonCostHurdleDecision = typeof RollingXenonCostHurdleDecisionSchema.Type

export const RollingXenonSessionReturnSchema = Schema.Struct({
  sessionDate: Schema.String,
  grossBps: Schema.Finite,
  feeBps: Schema.Finite,
  exitSpreadBps: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
})
export type RollingXenonSessionReturn = typeof RollingXenonSessionReturnSchema.Type

export const RollingXenonEdgeEstimateSchema = Schema.Struct({
  sampleSize: Schema.Int,
  grossEdgeBps: Schema.NullOr(Schema.Finite),
  uncertaintyBps: Schema.NullOr(Schema.Finite),
  feeBps: Schema.NullOr(Schema.Finite),
  exitSpreadBps: Schema.NullOr(Schema.Finite),
  exitSpreadSampleSize: Schema.Int,
})
export type RollingXenonEdgeEstimate = typeof RollingXenonEdgeEstimateSchema.Type

const costKeys = ['uncertaintyBps', 'spreadBps', 'delayCostBps', 'feeBps', 'slippageBps'] as const

/**
 * Fail-closed cost-hurdle admission gate for Rolling Xenon (`P2_MID_*`) entries.
 * Admits only when gross edge strictly exceeds uncertainty plus all round-trip execution costs
 * (`netEdgeBps > 0`) and displayed L1 depth covers at least 100% of the planned order (`depthCoverageRatio >= 1.0`).
 */
export const evaluateRollingXenonCostHurdle = (input: RollingXenonCostHurdleInput): RollingXenonCostHurdleDecision => {
  const missing: string[] = []
  const gross = input.grossEdgeBps
  if (gross === null || !Number.isFinite(gross)) missing.push('grossEdgeBps')
  let hurdleBps = 0
  for (const field of costKeys) {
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
  if (gross === null || missing.length > 0) {
    return { status: 'INSUFFICIENT_EVIDENCE', hurdleBps: null, netEdgeBps: null, missing }
  }
  const netEdgeBps = gross - hurdleBps
  if (depthCoverageRatio !== undefined && depthCoverageRatio !== null && depthCoverageRatio < 1) {
    missing.push('displayedDepth')
    // Even with zero extra sweep impact beyond L1 top-of-book, non-positive net edge cannot become profitable.
    return {
      status: netEdgeBps <= 0 ? 'REJECT' : 'INSUFFICIENT_EVIDENCE',
      hurdleBps,
      netEdgeBps,
      missing,
    }
  }
  return { status: netEdgeBps > 0 ? 'ADMIT' : 'REJECT', hurdleBps, netEdgeBps, missing }
}

const validDate = (date: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date

export const estimateRollingXenonEdge = (
  history: readonly RollingXenonSessionReturn[],
  sessionDate: string,
): RollingXenonEdgeEstimate => {
  if (!validDate(sessionDate)) throw new Error('Invalid Rolling Xenon observation date')
  const seen = new Set<string>()
  let grossEdgeBps = 0
  let feeBps = 0
  let m2 = 0
  let exitSpreadMean = 0
  let exitSpreadSampleSize = 0
  for (const row of history) {
    if (!validDate(row.sessionDate)) throw new Error('Invalid Rolling Xenon history date')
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
  if (sampleSize < 20) {
    return {
      sampleSize,
      grossEdgeBps: null,
      uncertaintyBps: null,
      feeBps: null,
      exitSpreadBps: null,
      exitSpreadSampleSize,
    }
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
