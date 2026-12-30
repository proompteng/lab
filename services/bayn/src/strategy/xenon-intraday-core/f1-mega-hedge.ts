export const F1_MEGA_HEDGE_MIN_PRIOR_RETURNS = 5

export interface F1DirectionalBasketLeg {
  readonly si: number
  readonly notionalUsd: number
}

export interface F1MegaHedgeCandidate {
  readonly si: number
  readonly sym: string
  readonly px: number
  readonly spreadBps: number
  readonly sideTobUsd: number
  readonly pinned: boolean
}

export interface RankedF1MegaHedgeCandidate extends F1MegaHedgeCandidate {
  readonly score: number
  readonly holdVolReductionBps: number
  readonly roundTripCostBps: number
  readonly returnObservations: number
}

export interface RankF1MegaHedgeInput {
  readonly histCloses: readonly (readonly number[])[]
  readonly directionalLegs: readonly F1DirectionalBasketLeg[]
  readonly hedgeNotionalUsd: number
  readonly candidates: readonly F1MegaHedgeCandidate[]
  readonly holdMinutes: number
  readonly totalMinutes: number
}

const sampleStd = (values: readonly number[]): number => {
  const n = values.length
  if (n < 2) return 0
  let sum = 0
  for (let i = 0; i < n; i++) sum += values[i] ?? 0
  const mean = sum / n
  let sq = 0
  for (let i = 0; i < n; i++) {
    const diff = (values[i] ?? 0) - mean
    sq += diff * diff
  }
  const variance = sq / (n - 1)
  return variance > 0 ? Math.sqrt(variance) : 0
}

/**
 * Ranks eligible F1 megacap hedge candidates by strictly prior daily basket risk reduction
 * scaled to the F1 holding horizon minus executable round-trip hedge spread cost:
 *
 *   score = holdScale * (sigmaD - sigmaP) - k * spreadBps
 *
 * Uses Bessel-corrected sample standard deviation over consecutive prior regular-session closes
 * where every selected directional leg and the candidate hedge have finite positive closes.
 * Falls back to `holdVolReductionBps = 0` when fewer than `F1_MEGA_HEDGE_MIN_PRIOR_RETURNS`
 * valid return intervals exist or `sigmaD <= 0`.
 */
export const rankF1MegaHedgeCandidates = (input: RankF1MegaHedgeInput): RankedF1MegaHedgeCandidate[] => {
  const { histCloses, directionalLegs, hedgeNotionalUsd, candidates, holdMinutes, totalMinutes } = input
  if (candidates.length === 0) return []

  const validLegs: F1DirectionalBasketLeg[] = []
  let totalDirNotional = 0
  for (const leg of directionalLegs) {
    if (Number.isFinite(leg.notionalUsd) && leg.notionalUsd > 0) {
      validLegs.push(leg)
      totalDirNotional += leg.notionalUsd
    }
  }
  const hasWeights = totalDirNotional > 0 && Number.isFinite(hedgeNotionalUsd) && hedgeNotionalUsd > 0
  const weights = hasWeights ? validLegs.map((leg) => ({ si: leg.si, weight: leg.notionalUsd / totalDirNotional })) : []
  const k = hasWeights ? hedgeNotionalUsd / totalDirNotional : 0
  const safeTotalMinutes = Math.max(1, totalMinutes)
  const holdScale = Math.sqrt(Math.min(Math.max(0, holdMinutes), safeTotalMinutes) / safeTotalMinutes)
  const numSessions = histCloses.length

  const ranked: RankedF1MegaHedgeCandidate[] = []
  for (const candidate of candidates) {
    const roundTripCostBps = k * candidate.spreadBps
    const rDValues: number[] = []
    const rPValues: number[] = []

    if (hasWeights && numSessions >= 2) {
      const hSi = candidate.si
      for (let t = 1; t < numSessions; t++) {
        const prevRow = histCloses[t - 1]
        const currRow = histCloses[t]
        if (prevRow === undefined || currRow === undefined) continue
        const hp = prevRow[hSi]
        const hc = currRow[hSi]
        if (
          hp === undefined ||
          hc === undefined ||
          !Number.isFinite(hp) ||
          !Number.isFinite(hc) ||
          hp <= 0 ||
          hc <= 0
        ) {
          continue
        }
        const rH = (hc / hp - 1) * 1e4
        let rD = 0
        let validPair = true
        for (const { si, weight } of weights) {
          const dp = prevRow[si]
          const dc = currRow[si]
          if (
            dp === undefined ||
            dc === undefined ||
            !Number.isFinite(dp) ||
            !Number.isFinite(dc) ||
            dp <= 0 ||
            dc <= 0
          ) {
            validPair = false
            break
          }
          rD += weight * (dc / dp - 1) * 1e4
        }
        if (!validPair) continue
        rDValues.push(rD)
        rPValues.push(rD - k * rH)
      }
    }

    const returnObservations = rDValues.length
    let holdVolReductionBps = 0
    if (returnObservations >= F1_MEGA_HEDGE_MIN_PRIOR_RETURNS) {
      const sigmaD = sampleStd(rDValues)
      if (sigmaD > 0) {
        const sigmaP = sampleStd(rPValues)
        holdVolReductionBps = holdScale * (sigmaD - sigmaP)
      }
    }
    const score = holdVolReductionBps - roundTripCostBps
    ranked.push({
      ...candidate,
      score,
      holdVolReductionBps,
      roundTripCostBps,
      returnObservations,
    })
  }

  ranked.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
    if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
    return a.si - b.si
  })
  return ranked
}
