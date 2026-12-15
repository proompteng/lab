import {
  anchors,
  sessionVwap,
  type IntradayTape,
  type NativeOrder,
  type Panel,
  type Series,
  type DeterministicIntradayCandidate,
} from '../model'

const semis = { leaders: ['SMH', 'NVDA'], coefficients: [1, 1], clock: (entry: number) => (entry >= 42 ? 0.4 : 1) }
const rates = { leaders: ['TLT', 'QQQ'], coefficients: [2, 1], clock: (entry: number) => (entry < 24 ? 0.4 : 1) }
const groups = [
  { ...semis, followers: ['AMD', 'AVGO', 'MU', 'INTC', 'SMCI'], panel: 'core', slot: 0 },
  { ...rates, followers: ['TSLA', 'PLTR', 'COIN', 'MSTR', 'HOOD'], panel: 'core', slot: 2 },
  { ...semis, followers: ['LRCX', 'KLAC', 'AMAT', 'MRVL', 'ANET', 'ON'], panel: 'sectors', slot: 4 },
  { ...rates, followers: ['SHOP', 'PANW', 'NOW', 'CRWD', 'NET', 'DDOG'], panel: 'sectors', slot: 6 },
  {
    leaders: ['XBI'],
    coefficients: [1],
    clock: () => 1,
    followers: ['VRTX', 'REGN', 'MRNA'],
    panel: 'sectors',
    slot: 8,
  },
] as const
type Group = (typeof groups)[number]

export const catchupGroups = groups.map(({ leaders, coefficients, followers, panel, slot }) => ({
  leaders,
  coefficients,
  followers,
  panel,
  slot,
}))

const catchupHorizonBars = (panel: Group['panel']) => (panel === 'core' ? 12 : 9)

/**
 * Authoritative exit deadline for catch-up slots (0..9), derived directly from `groups` horizons.
 * Aligns any mid-bar fill timestamp to its 5-minute entry bar so deadlines never extend past the strategy horizon.
 */
export const catchupExitDeadline = (
  slot: number,
  entryMinute: number,
  sessionMinutes: IntradayTape['minutes'],
): number | null => {
  const group = groups.find((item) => slot === item.slot || slot === item.slot + 1)
  if (group === undefined) return null
  const alignedEntry = Math.floor(entryMinute / 5) * 5
  return Math.min(sessionMinutes - 5, alignedEntry + catchupHorizonBars(group.panel) * 5)
}

export const matchesCatchupSlot = (c: DeterministicIntradayCandidate) =>
  groups.some(
    (group) =>
      (c.slot === group.slot || c.slot === group.slot + 1) &&
      c.sleeve === (group.panel === 'core' ? 'W81-01' : 'W92-06') &&
      group.followers.some((symbol) => symbol === c.symbol) &&
      group.leaders.length === c.leaders.length &&
      group.leaders.every((name, i) => name === c.leaders[i]),
  )

const logReturn = (close: number, open: number) => {
  const ratio = close / open
  return ratio < 0.5 ? -Math.log1p(open / close - 1) : Math.log1p(ratio - 1)
}

const impulse = (series: Series, b: number) => {
  const a = series[b - 2],
    middle = series[b - 1],
    last = series[b]
  if (a == null || middle == null || last == null) return null
  return {
    move: logReturn(last.close, a.open),
    volume: a.volume + middle.volume + last.volume,
    dollars: a.volume * a.vwap + middle.volume * middle.vwap + last.volume * last.vwap,
  }
}

const leader = (panel: Panel, group: Pick<Group, 'leaders' | 'coefficients'>, b: number) => {
  let weighted = 0,
    mass = 0,
    volume = 0,
    direction = 0
  for (const [i, name] of group.leaders.entries()) {
    const part = impulse(panel[name] ?? [], b)
    if (part == null) return null
    const weight = group.coefficients[i]!
    weighted += part.move * weight
    mass += weight
    direction += Math.sign(part.move)
    volume += Math.log1p(part.volume)
  }
  return {
    x: weighted / mass,
    logVolume: volume / group.leaders.length,
    aligned: Math.abs(direction) === group.leaders.length,
  }
}

type Lead = NonNullable<ReturnType<typeof leader>>
interface PastDay {
  readonly panel: Panel
  readonly last: number
  readonly leads: readonly (Lead | null)[]
}

// Undefined is insufficient evidence. Null is a measured rejection.
const leaderZ = (now: Lead, leads: readonly (Lead | null | undefined)[]) => {
  let n = 0,
    sum = 0,
    squares = 0,
    volume = 0
  for (const prior of leads) {
    if (prior == null) continue
    n++
    sum += prior.x
    squares += prior.x ** 2
    volume += prior.logVolume
  }
  if (n < 16) return undefined
  if (now.logVolume < volume / n + Math.log(1.2)) return null
  const mean = sum / n
  const z = (now.x - mean) / Math.sqrt((squares - n * mean ** 2) / (n - 1))
  if (!Number.isFinite(z)) return undefined
  return Math.abs(z) >= 1.5 && z * now.x > 0 ? z : null
}

// A missing leader can never prove that its followers were irrelevant.
export const catchupFollowersIdle = (
  group: (typeof catchupGroups)[number],
  today: IntradayTape,
  history: readonly IntradayTape[],
  b: number,
) => {
  const now = leader(today[group.panel], group, b)
  if (now === null) return false
  return (
    !now.aligned ||
    leaderZ(
      now,
      history.slice(-20).map((day) => (b < day.minutes / 5 ? leader(day[group.panel], group, b) : null)),
    ) === null
  )
}

// The regression pools all 76 overlapping impulses per full prior day, not just this clock.
const fit = (history: readonly PastDay[], symbol: string) => {
  let n = 0,
    sx = 0,
    sy = 0,
    xx = 0,
    xy = 0
  for (const { panel, leads } of history) {
    const series = panel[symbol]
    if (series == null) continue
    for (let i = 2; i < leads.length; i++) {
      const lead = leads[i],
        follow = impulse(series, i)
      if (lead == null || follow == null) continue
      n++
      sx += lead.x
      sy += follow.move
      xx += lead.x ** 2
      xy += lead.x * follow.move
    }
  }
  if (n < 0.8 * 40 * 76) return null
  const beta = (xy - (sx * sy) / n) / (xx - sx ** 2 / n)
  return beta > 0 && Number.isFinite(beta) ? { beta, alpha: sy / n - beta * (sx / n) } : null
}

const divergence = (recent: readonly PastDay[], symbol: string, b: number, beta: number, residual: number) => {
  let n = 0,
    sum = 0,
    squares = 0,
    count = 0,
    dollars = 0,
    volume = 0
  for (const day of recent) {
    const follow = impulse(day.panel[symbol] ?? [], b)
    if (follow == null) continue
    count++
    dollars += follow.dollars
    volume += follow.volume
    const lead = day.leads[b]
    if (lead == null) continue
    const difference = beta * lead.x - follow.move
    n++
    sum += difference
    squares += difference ** 2
  }
  if (n < 16 || count < 16) return null
  const sd = Math.sqrt((squares - sum ** 2 / n) / (n - 1))
  const z = (residual - sum / n) / sd
  return Number.isFinite(z) && Math.abs(z) >= 1.5 ? { z, dollars: dollars / count, volume: volume / count } : null
}

// Forward labels are legal only here, on completed sessions strictly before the decision day.
const horizonRms = (history: readonly PastDay[], symbol: string, entry: number, horizon: number) => {
  let n = 0,
    squares = 0
  for (const { panel, last } of history) {
    const expiry = Math.min(last, entry + horizon)
    const first = panel[symbol]?.[entry],
      end = panel[symbol]?.[expiry]
    if (expiry - entry < 3 || first == null || end == null) continue
    squares += (end.open / first.open - 1) ** 2
    n++
  }
  return n >= 20 ? Math.max(0.003, Math.sqrt(squares / n)) : null
}

const prepareGroup = (group: Group, prior: readonly IntradayTape[]) => {
  const history = prior.map((day) => ({
    panel: day[group.panel],
    last: day.minutes / 5 - 1,
    leads: Array.from({ length: day.minutes / 5 }, (_, b) => (b < 2 ? null : leader(day[group.panel], group, b))),
  }))
  const recent = history.slice(-20)
  const fits = new Map<string, ReturnType<typeof fit>>()
  const horizon = catchupHorizonBars(group.panel)
  return (today: IntradayTape, b: number, attempts: readonly NativeOrder[]) => {
    const entry = b + 1
    if (group.panel === 'sectors' && entry > 53) return null
    const previous = attempts.find(({ candidate }) => candidate.slot === group.slot)
    if (
      previous !== undefined &&
      (previous.reservedThrough > 5 * b || attempts.some(({ candidate }) => candidate.slot === group.slot + 1))
    )
      return null
    const panel = today[group.panel]
    const lead = leader(panel, group, b)
    if (lead?.aligned !== true) return null
    const z = leaderZ(
      lead,
      recent.map((day) => day.leads[b]),
    )
    if (z == null) return null
    let best: { score: number; candidate: DeterministicIntradayCandidate } | null = null
    for (const symbol of group.followers) {
      if (previous?.candidate.symbol === symbol) continue
      const bars = panel[symbol] ?? []
      const follower = impulse(bars, b)
      if (follower == null) continue
      if (!fits.has(symbol)) fits.set(symbol, fit(history, symbol))
      const model = fits.get(symbol)
      if (model == null) continue
      const forecast = model.alpha + model.beta * lead.x
      const gap = forecast - follower.move
      if (forecast * lead.x <= 0 || gap * lead.x <= 0 || Math.abs(gap) < 0.0015) continue
      const stats = divergence(recent, symbol, b, model.beta, model.beta * lead.x - follower.move)
      if (stats == null || stats.z * gap <= 0 || (best !== null && Math.abs(stats.z) <= best.score)) continue
      const sigma = horizonRms(history, symbol, entry, horizon)
      if (sigma === null) continue
      const risk =
        (0.125 / Math.sqrt(252) / sigma) *
        group.clock(entry) *
        Math.min(1, Math.abs(gap) / 0.005) *
        Math.min(1, (2.25 / z) ** 2)
      const nativeWeight = Math.min(0.85, stats.dollars * 1e-7, risk)
      if (!(nativeWeight > 0)) continue
      const price = bars[b]!.close
      const sign = Math.sign(gap)
      const expectedCatchupBps = Math.abs(gap) * 10_000
      best = {
        score: Math.abs(stats.z),
        candidate: {
          session: today.session,
          slot: group.slot + (previous !== undefined ? 1 : 0),
          symbol,
          side: sign > 0 ? 'LONG' : 'SHORT',
          sleeve: group.panel === 'core' ? 'W81-01' : 'W92-06',
          decisionMinute: entry * 5 - 1,
          entryMinute: entry * 5,
          exitByMinute: catchupExitDeadline(group.slot, entry * 5, today.minutes)!,
          sessionFlatMinute: today.minutes - 5,
          ...anchors(price, price * Math.exp(-sign * sigma), price * Math.exp(gap)),
          expectedCatchupBps,
          deterministicEdgeBps: expectedCatchupBps,
          nativeWeight,
          intentUnits: 'signed_notional',
          intent: sign * nativeWeight,
          qqqIntentShares: 0,
          leaders: group.leaders,
          openingDriveBps: bars[0] == null ? null : (price / bars[0].open - 1) * 10_000,
          vwapExtensionBps: (price / sessionVwap(bars, b) - 1) * 10_000,
          relativeVolume: follower.volume / stats.volume,
        },
      }
    }
    return best?.candidate ?? null
  }
}

const observeFiveMinuteOrder = (
  candidate: DeterministicIntradayCandidate,
  bars: Series,
  through: number,
  requireReferenceLiquidation = true,
): NativeOrder => {
  const { entryMinute, exitByMinute, sessionFlatMinute } = candidate
  const printed = (m: number) => {
    const open = bars[m / 5]?.open
    if (open === undefined) return false
    if (!Number.isFinite(open) || open <= 0) throw new RangeError('Invalid opening print')
    return true
  }
  const filled = candidate.intent !== 0 && entryMinute <= through && printed(entryMinute)
  let exitFillMinute = null
  if (filled) {
    for (let m = exitByMinute; m <= through; m += 5) {
      if (printed(m)) {
        exitFillMinute = m
        break
      }
    }
    if (
      requireReferenceLiquidation &&
      exitFillMinute === null &&
      (through >= sessionFlatMinute + 4 || (through >= sessionFlatMinute && bars.length > sessionFlatMinute / 5))
    )
      throw new RangeError('Unfilled catch-up liquidation at hard flat')
  }
  return {
    candidate,
    entryFillMinute: filled ? entryMinute : null,
    scaleOutDecisionMinute: null,
    scaleOutMinute: null,
    exitDecisionMinute: filled && through >= exitByMinute - 1 ? exitByMinute - 1 : null,
    exitFillMinute,
    reservedThrough: filled ? (exitFillMinute ?? sessionFlatMinute) : exitByMinute,
  }
}

export const crossAssetCatchup = (
  today: IntradayTape,
  prior: readonly IntradayTape[],
  through: number,
  requireReferenceLiquidation = true,
) => {
  const orders: NativeOrder[] = []
  if (prior.length < 40 || through < 14) return orders
  const selectors = groups.map((group) => prepareGroup(group, prior))
  for (let b = 2; 5 * b + 4 <= through && b + 4 <= today.minutes / 5 - 1; b++) {
    const selected = selectors.flatMap((select) => select(today, b, orders) ?? [])
    // Allocate simultaneous proposals together, without conditioning on their next opens.
    for (const sleeve of ['W81-01', 'W92-06'] as const) {
      const proposals = selected.filter((c) => c.sleeve === sleeve)
      if (proposals.length === 0) continue
      const used = orders.reduce(
        (sum, order) =>
          order.candidate.sleeve === sleeve &&
          order.entryFillMinute !== null &&
          order.entryFillMinute <= 5 * b &&
          (order.exitFillMinute === null || order.exitFillMinute > 5 * b)
            ? sum + order.candidate.nativeWeight
            : sum,
        0,
      )
      const scale = Math.min(1, Math.max(0, 1 - used) / proposals.reduce((sum, c) => sum + c.nativeWeight, 0))
      for (const proposal of proposals) {
        const weight = proposal.nativeWeight * scale
        const nativeWeight = sleeve === 'W92-06' && weight < 0.01 ? 0 : weight
        const bars = (sleeve === 'W81-01' ? today.core : today.sectors)[proposal.symbol]!
        orders.push(
          observeFiveMinuteOrder(
            { ...proposal, nativeWeight, intent: Math.sign(proposal.intent) * nativeWeight },
            bars,
            through,
            requireReferenceLiquidation,
          ),
        )
      }
    }
  }
  return orders
}
