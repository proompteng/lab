export interface RollingXenonCostShadowInput {
  readonly grossEdgeBps: number | null
  readonly uncertaintyBps: number | null
  readonly spreadBps: number | null
  readonly delayCostBps: number | null
  readonly feeBps: number | null
  readonly slippageBps: number | null
}

const costKeys = ['uncertaintyBps', 'spreadBps', 'delayCostBps', 'feeBps', 'slippageBps'] as const

export const evaluateRollingXenonCostShadow = (input: RollingXenonCostShadowInput) => {
  const missing: string[] = []
  const gross = input.grossEdgeBps
  if (gross === null || !Number.isFinite(gross)) missing.push('grossEdgeBps')
  let hurdleBps = 0
  for (const field of costKeys) {
    const value = input[field]
    if (value === null || !Number.isFinite(value) || value < 0) missing.push(field)
    else hurdleBps += value
  }
  if (gross === null || missing.length > 0)
    return { status: 'INSUFFICIENT_EVIDENCE' as const, hurdleBps: null, netEdgeBps: null, missing }
  const netEdgeBps = gross - hurdleBps
  return { status: netEdgeBps > 0 ? ('ADMIT' as const) : ('REJECT' as const), hurdleBps, netEdgeBps, missing }
}

export interface RollingXenonSessionReturn {
  readonly sessionDate: string
  readonly grossBps: number
  readonly feeBps: number
}

const validDate = (date: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date

export const estimateRollingXenonEdge = (history: readonly RollingXenonSessionReturn[], sessionDate: string) => {
  if (!validDate(sessionDate)) throw new Error('Invalid Rolling Xenon observation date')
  const seen = new Set<string>()
  let grossEdgeBps = 0
  let feeBps = 0
  let m2 = 0
  for (const row of history) {
    if (!validDate(row.sessionDate)) throw new Error('Invalid Rolling Xenon history date')
    if (row.sessionDate >= sessionDate) continue
    if (seen.has(row.sessionDate) || !Number.isFinite(row.grossBps) || !Number.isFinite(row.feeBps) || row.feeBps < 0)
      throw new Error('Invalid or duplicate Rolling Xenon session return')
    seen.add(row.sessionDate)
    const delta = row.grossBps - grossEdgeBps
    grossEdgeBps += delta / seen.size
    m2 += delta * (row.grossBps - grossEdgeBps)
    feeBps += (row.feeBps - feeBps) / seen.size
  }
  const sampleSize = seen.size
  if (sampleSize < 20) return { sampleSize, grossEdgeBps: null, uncertaintyBps: null, feeBps: null }
  const uncertaintyBps = 1.96 * Math.sqrt(m2 / (sampleSize - 1) / sampleSize)
  return { sampleSize, grossEdgeBps, uncertaintyBps, feeBps }
}
