export interface F3PairLegCandidate {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: 'F3_W1A_L' | 'F3_W1A_S'
  readonly plannedNotionalMicros: bigint
  readonly entryPriceMicros: bigint
  readonly touchPriceMicros: bigint
  readonly maxExecutableShares: bigint
}

export const isExactF3W1aOrder = (order: { readonly tag: string; readonly side: 'LONG' | 'SHORT' }): boolean =>
  (order.tag === 'F3_W1A_L' && order.side === 'LONG') || (order.tag === 'F3_W1A_S' && order.side === 'SHORT')

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)

export const chooseMatchedWholeShares = (input: {
  readonly targetNotionalMicros: bigint
  readonly touchPriceMicros: bigint
  readonly maxExecutableShares: bigint
  readonly plannedNotionalMicros: bigint
  readonly minOrderNotionalMicros: bigint
}): bigint => {
  const { targetNotionalMicros, touchPriceMicros, maxExecutableShares, plannedNotionalMicros, minOrderNotionalMicros } =
    input
  const cappedTarget = minBigInt(targetNotionalMicros, plannedNotionalMicros)
  if (cappedTarget < minOrderNotionalMicros || touchPriceMicros <= 0n || maxExecutableShares <= 0n) {
    return 0n
  }
  const floorShares = minBigInt(maxExecutableShares, cappedTarget / touchPriceMicros)
  let chosen = floorShares
  const ceilShares = floorShares + 1n
  if (floorShares > 0n && ceilShares <= maxExecutableShares) {
    const floorNotional = floorShares * touchPriceMicros
    const ceilNotional = ceilShares * touchPriceMicros
    if (ceilNotional <= plannedNotionalMicros && ceilNotional - cappedTarget < cappedTarget - floorNotional) {
      chosen = ceilShares
    }
  }
  if (chosen <= 0n || chosen * touchPriceMicros < minOrderNotionalMicros) {
    return 0n
  }
  return chosen
}

const waterFillTargets = (capacities: readonly bigint[], totalTargetMicros: bigint): bigint[] => {
  const count = capacities.length
  const targets = Array.from({ length: count }, () => 0n)
  if (count === 0 || totalTargetMicros <= 0n) return targets
  const remainingIndices = Array.from({ length: count }, (_, idx) => idx)
  let remaining = totalTargetMicros
  while (remaining > 0n && remainingIndices.length > 0) {
    const share = remaining / BigInt(remainingIndices.length)
    let saturatedAny = false
    for (let i = remainingIndices.length - 1; i >= 0; i--) {
      const idx = remainingIndices[i]!
      const cap = capacities[idx]!
      const current = targets[idx]!
      const avail = cap - current
      if (avail <= 0n) {
        remainingIndices.splice(i, 1)
        saturatedAny = true
        continue
      }
      if (share > 0n && avail <= share) {
        targets[idx] = cap
        remaining -= avail
        remainingIndices.splice(i, 1)
        saturatedAny = true
      }
    }
    if (!saturatedAny) {
      const base = remaining / BigInt(remainingIndices.length)
      let rem = remaining % BigInt(remainingIndices.length)
      for (const idx of remainingIndices) {
        const cap = capacities[idx]!
        const add = minBigInt(cap - targets[idx]!, base + (rem > 0n ? 1n : 0n))
        targets[idx] = targets[idx]! + add
        remaining -= add
        if (rem > 0n) rem -= 1n
      }
      break
    }
  }
  return targets
}

const legCapacityMicros = (leg: F3PairLegCandidate): bigint =>
  leg.maxExecutableShares > 0n && leg.touchPriceMicros > 0n
    ? minBigInt(leg.plannedNotionalMicros, leg.maxExecutableShares * leg.touchPriceMicros)
    : 0n

export const planF3W1aPartnerShares = (input: {
  readonly heldLongExposureMicros: bigint
  readonly heldShortExposureMicros: bigint
  readonly unfilledLegs: readonly F3PairLegCandidate[]
  readonly minOrderNotionalMicros: bigint
  readonly totalCapMicros?: bigint | undefined
}): ReadonlyMap<string, bigint> | null => {
  const { heldLongExposureMicros, heldShortExposureMicros, unfilledLegs, minOrderNotionalMicros, totalCapMicros } =
    input
  if (unfilledLegs.length === 0) return null
  const unfilledSide = unfilledLegs[0]!.side
  if (!unfilledLegs.every((leg) => leg.side === unfilledSide && isExactF3W1aOrder(leg))) return null
  const residualMicros =
    unfilledSide === 'SHORT'
      ? heldLongExposureMicros - heldShortExposureMicros
      : heldShortExposureMicros - heldLongExposureMicros
  if (residualMicros <= 0n) return null
  const targetTotal = totalCapMicros !== undefined ? minBigInt(residualMicros, totalCapMicros) : residualMicros
  if (targetTotal < minOrderNotionalMicros) return null

  const result = new Map<string, bigint>()
  if (unfilledLegs.length === 1) {
    const leg = unfilledLegs[0]!
    const shares = chooseMatchedWholeShares({
      targetNotionalMicros: targetTotal,
      touchPriceMicros: leg.touchPriceMicros,
      maxExecutableShares: leg.maxExecutableShares,
      plannedNotionalMicros: leg.plannedNotionalMicros,
      minOrderNotionalMicros,
    })
    if (shares <= 0n) return null
    result.set(leg.symbol, shares)
    return result
  }

  const capacities = unfilledLegs.map(legCapacityMicros)
  const targets = waterFillTargets(capacities, targetTotal)
  for (let i = 0; i < unfilledLegs.length; i++) {
    const leg = unfilledLegs[i]!
    const shares = chooseMatchedWholeShares({
      targetNotionalMicros: targets[i]!,
      touchPriceMicros: leg.touchPriceMicros,
      maxExecutableShares: leg.maxExecutableShares,
      plannedNotionalMicros: leg.plannedNotionalMicros,
      minOrderNotionalMicros,
    })
    if (shares <= 0n) return null
    result.set(leg.symbol, shares)
  }
  return result
}

export const planF3W1aBalancedPairShares = (input: {
  readonly heldLongExposureMicros: bigint
  readonly heldShortExposureMicros: bigint
  readonly unfilledLongs: readonly F3PairLegCandidate[]
  readonly unfilledShorts: readonly F3PairLegCandidate[]
  readonly minOrderNotionalMicros: bigint
  readonly sideTargetCapMicros?: bigint | undefined
}): ReadonlyMap<string, bigint> | null => {
  const {
    heldLongExposureMicros,
    heldShortExposureMicros,
    unfilledLongs,
    unfilledShorts,
    minOrderNotionalMicros,
    sideTargetCapMicros,
  } = input
  if (unfilledLongs.length === 0 || unfilledLongs.length !== unfilledShorts.length) return null
  if (
    !unfilledLongs.every((leg) => leg.side === 'LONG' && isExactF3W1aOrder(leg)) ||
    !unfilledShorts.every((leg) => leg.side === 'SHORT' && isExactF3W1aOrder(leg))
  ) {
    return null
  }

  const result = new Map<string, bigint>()

  if (heldLongExposureMicros === 0n && heldShortExposureMicros === 0n) {
    const pairCount = unfilledLongs.length
    const pairCaps: bigint[] = []
    for (let r = 0; r < pairCount; r++) {
      const lCap = legCapacityMicros(unfilledLongs[r]!)
      const sCap = legCapacityMicros(unfilledShorts[r]!)
      const pairCap = minBigInt(lCap, sCap)
      if (pairCap < minOrderNotionalMicros) return null
      pairCaps.push(pairCap)
    }
    const maxTotal = pairCaps.reduce((sum, cap) => sum + cap, 0n)
    const totalTarget = sideTargetCapMicros !== undefined ? minBigInt(maxTotal, sideTargetCapMicros) : maxTotal
    if (totalTarget < minOrderNotionalMicros * BigInt(pairCount)) return null
    const pairBudgets = waterFillTargets(pairCaps, totalTarget)

    for (let r = 0; r < pairCount; r++) {
      const legL = unfilledLongs[r]!
      const legS = unfilledShorts[r]!
      const budget = pairBudgets[r]!
      if (budget < minOrderNotionalMicros || legL.touchPriceMicros <= 0n || legS.touchPriceMicros <= 0n) return null
      const sL0 = minBigInt(legL.maxExecutableShares, budget / legL.touchPriceMicros)
      const sS0 = minBigInt(legS.maxExecutableShares, budget / legS.touchPriceMicros)
      if (sL0 <= 0n || sS0 <= 0n) return null
      const nL0 = sL0 * legL.touchPriceMicros
      const nS0 = sS0 * legS.touchPriceMicros
      let sL = sL0
      let sS = sS0
      if (nL0 > nS0) {
        sL = chooseMatchedWholeShares({
          targetNotionalMicros: nS0,
          touchPriceMicros: legL.touchPriceMicros,
          maxExecutableShares: sL0,
          plannedNotionalMicros: legL.plannedNotionalMicros,
          minOrderNotionalMicros,
        })
      } else if (nS0 > nL0) {
        sS = chooseMatchedWholeShares({
          targetNotionalMicros: nL0,
          touchPriceMicros: legS.touchPriceMicros,
          maxExecutableShares: sS0,
          plannedNotionalMicros: legS.plannedNotionalMicros,
          minOrderNotionalMicros,
        })
      }
      if (
        sL <= 0n ||
        sS <= 0n ||
        sL * legL.touchPriceMicros < minOrderNotionalMicros ||
        sS * legS.touchPriceMicros < minOrderNotionalMicros
      ) {
        return null
      }
      result.set(legL.symbol, sL)
      result.set(legS.symbol, sS)
    }
    return result
  }

  const totalLongCap = heldLongExposureMicros + unfilledLongs.reduce((sum, leg) => sum + legCapacityMicros(leg), 0n)
  const totalShortCap = heldShortExposureMicros + unfilledShorts.reduce((sum, leg) => sum + legCapacityMicros(leg), 0n)
  const maxCommonTotal = minBigInt(totalLongCap, totalShortCap)
  const commonTotal =
    sideTargetCapMicros !== undefined ? minBigInt(maxCommonTotal, sideTargetCapMicros) : maxCommonTotal
  const longNeeded = commonTotal - heldLongExposureMicros
  const shortNeeded = commonTotal - heldShortExposureMicros
  if (longNeeded <= 0n || shortNeeded <= 0n) return null

  const longTargets = waterFillTargets(unfilledLongs.map(legCapacityMicros), longNeeded)
  const shortTargets = waterFillTargets(unfilledShorts.map(legCapacityMicros), shortNeeded)

  const longShares = unfilledLongs.map((leg, i) =>
    leg.touchPriceMicros > 0n
      ? minBigInt(leg.maxExecutableShares, minBigInt(longTargets[i]!, leg.plannedNotionalMicros) / leg.touchPriceMicros)
      : 0n,
  )
  const shortShares = unfilledShorts.map((leg, i) =>
    leg.touchPriceMicros > 0n
      ? minBigInt(
          leg.maxExecutableShares,
          minBigInt(shortTargets[i]!, leg.plannedNotionalMicros) / leg.touchPriceMicros,
        )
      : 0n,
  )
  if (longShares.some((s) => s <= 0n) || shortShares.some((s) => s <= 0n)) return null

  const realizedLong =
    heldLongExposureMicros + unfilledLongs.reduce((sum, leg, i) => sum + longShares[i]! * leg.touchPriceMicros, 0n)
  const realizedShort =
    heldShortExposureMicros + unfilledShorts.reduce((sum, leg, i) => sum + shortShares[i]! * leg.touchPriceMicros, 0n)

  const lastIdx = unfilledLongs.length - 1
  if (realizedLong > realizedShort) {
    const leg = unfilledLongs[lastIdx]!
    const otherLong = realizedLong - longShares[lastIdx]! * leg.touchPriceMicros
    const matched = chooseMatchedWholeShares({
      targetNotionalMicros: realizedShort - otherLong,
      touchPriceMicros: leg.touchPriceMicros,
      maxExecutableShares: longShares[lastIdx]!,
      plannedNotionalMicros: leg.plannedNotionalMicros,
      minOrderNotionalMicros,
    })
    if (matched <= 0n) return null
    longShares[lastIdx] = matched
  } else if (realizedShort > realizedLong) {
    const leg = unfilledShorts[lastIdx]!
    const otherShort = realizedShort - shortShares[lastIdx]! * leg.touchPriceMicros
    const matched = chooseMatchedWholeShares({
      targetNotionalMicros: realizedLong - otherShort,
      touchPriceMicros: leg.touchPriceMicros,
      maxExecutableShares: shortShares[lastIdx]!,
      plannedNotionalMicros: leg.plannedNotionalMicros,
      minOrderNotionalMicros,
    })
    if (matched <= 0n) return null
    shortShares[lastIdx] = matched
  }

  for (let i = 0; i < unfilledLongs.length; i++) {
    const legL = unfilledLongs[i]!
    const legS = unfilledShorts[i]!
    const sL = longShares[i]!
    const sS = shortShares[i]!
    if (
      sL <= 0n ||
      sS <= 0n ||
      sL * legL.touchPriceMicros < minOrderNotionalMicros ||
      sS * legS.touchPriceMicros < minOrderNotionalMicros
    ) {
      return null
    }
    result.set(legL.symbol, sL)
    result.set(legS.symbol, sS)
  }
  return result
}
