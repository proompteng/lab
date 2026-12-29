interface GroupedAmount {
  readonly group: string | undefined
  readonly amount: bigint
}

export interface PendingOrderAmount extends GroupedAmount {
  readonly symbol: string
  readonly side: 'BUY' | 'SELL'
  readonly remainingAtoms: bigint | undefined
}

export const sumGroupedWorstCase = (entries: readonly GroupedAmount[]): bigint => {
  const byGroup = new Map<string, bigint>()
  let ungrouped = 0n
  for (const { group, amount } of entries) {
    if (group === undefined) {
      ungrouped += amount
    } else {
      const current = byGroup.get(group) ?? 0n
      if (amount > current) byGroup.set(group, amount)
    }
  }
  let total = ungrouped
  for (const value of byGroup.values()) total += value
  return total
}

interface HeldPosition {
  readonly symbol: string
  readonly quantityAtoms: string
  readonly marketValueMicros?: string
}

const sideExposure = (orders: readonly PendingOrderAmount[], heldAtoms: bigint, heldMicros: bigint) => {
  const opening = () => {
    const amount = sumGroupedWorstCase(orders)
    return { amount, opening: amount }
  }
  if (heldAtoms <= 0n || heldMicros <= 0n) return opening()
  const quantities: GroupedAmount[] = []
  for (const { group, remainingAtoms } of orders) {
    if (group === undefined || remainingAtoms === undefined || remainingAtoms <= 0n) return opening()
    quantities.push({ group, amount: remainingAtoms })
  }
  const covered = sumGroupedWorstCase(quantities)
  if (covered > heldAtoms) return opening()
  // Exit proceeds are cash, not opposite-side inventory. Round the reduction outward for the adverse net bound.
  return { amount: (heldMicros * covered + heldAtoms - 1n) / heldAtoms, opening: 0n }
}

/** A covered exit can remove a position's marked value. It cannot fund another opening before it fills. */
export const pendingExposureBySymbol = (positions: readonly HeldPosition[], orders: readonly PendingOrderAmount[]) => {
  const bySymbol = new Map<string, { buys: PendingOrderAmount[]; sells: PendingOrderAmount[] }>()
  for (const order of orders) {
    const bucket = bySymbol.get(order.symbol) ?? { buys: [], sells: [] }
    if (order.side === 'BUY') bucket.buys.push(order)
    else bucket.sells.push(order)
    bySymbol.set(order.symbol, bucket)
  }
  const pending = new Map<
    string,
    { readonly buyMicros: bigint; readonly sellMicros: bigint; readonly openingGrossMicros: bigint }
  >()
  for (const [symbol, bucket] of bySymbol) {
    const held = positions.filter((position) => position.symbol === symbol)
    const position = held.length === 1 ? held[0] : undefined
    const atoms = BigInt(position?.quantityAtoms ?? '0')
    const mark = BigInt(position?.marketValueMicros ?? '0')
    const buy = sideExposure(bucket.buys, -atoms, -mark)
    const sell = sideExposure(bucket.sells, atoms, mark)
    pending.set(symbol, {
      buyMicros: buy.amount,
      sellMicros: sell.amount,
      openingGrossMicros: buy.opening + sell.opening,
    })
  }
  return pending
}
